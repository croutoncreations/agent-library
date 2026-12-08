// "Email me a link" for an address with no account: the upstream (hosted: Supabase /otp with create_user) sends its
// "Confirm sign up" email, whose link comes back to our callback with ?token_hash= (no PKCE code). The app host's
// /auth/callback finishes it through the upstream's finishTokenHash, only in the browser holding the sign-in
// transaction's binding cookie, once, and only for the address the link was asked for. The real Worker (createWorker)
// in-process over node:sqlite and an in-memory KV, with a synthetic upstream. No listener; synthetic people only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadWorker } from "./load-worker.mjs";
import * as W from "./sqlite-world.mjs";

const lib = await loadWorker({ "index.js": ["createWorker"], "util.js": ["HttpError"] });
const APP = "http://localhost";

class KV {
  rows = new Map();
  async get(k, o) { const r = this.rows.get(k); if (!r || (r.exp && r.exp <= Date.now())) return null; return o === "json" || o?.type === "json" ? JSON.parse(r.v) : r.v; }
  async put(k, v, o = {}) { this.rows.set(k, { v, exp: o.expiration ? o.expiration * 1000 : o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : 0 }); }
  async delete(k) { this.rows.delete(k); }
  async list({ prefix = "" } = {}) { return { keys: [...this.rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; }
}

/** A Worker whose upstream sends email links; finishTokenHash answers from `links` (token -> email). */
function setup({ withTokenHash = true, rotationFails = false } = {}) {
  const world = W.mkWorld();
  const links = new Map(), calls = [];
  let lastState = null;
  const ident = (email) => ({ issuer: "https://idp.example.test", subject: "synthetic-" + email, email, emailVerified: true });
  const upstream = {
    origins: () => [],
    choices: () => [{ id: "email", label: "Email me a sign-in link", email: true }],
    async start({ choice, email, state }) {
      if (choice !== "email") throw new lib.HttpError(400, "bad_choice", "Unknown sign-in option");
      lastState = state;
      links.set("pkce_" + email.replace(/[^a-z0-9]/g, ""), email);
      return "/auth/check-email";
    },
    async finish() { throw new lib.HttpError(401, "upstream_denied", "No PKCE code in this test"); },
    ...(withTokenHash ? {
      async finishTokenHash({ tokenHash, type }) {
        calls.push({ tokenHash, type });
        const email = links.get(tokenHash);
        if (!email) throw new lib.HttpError(401, "upstream_denied", "This sign-in link has expired or was already used.");
        links.delete(tokenHash);
        if (type === "signup" && rotationFails) throw new lib.HttpError(502, "password_not_set", "Finishing your account isn't available right now.");
        return ident(email);
      }
    } : {})
  };
  const worker = lib.createWorker({ identity: { name: "synthetic-link", multiUser: () => true, upstream: () => upstream, browserSignIn: () => true, createAccounts: () => true, linkVerifiedEmail: () => true } });
  const env = { DB: world.DB, OAUTH_KV: new KV(), APP_HOST: "localhost", RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000", OAUTH_RATE_MULTIPLIER: "100" };
  const jar = new Map();
  const go = async (path, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await worker.fetch(new Request(APP + path, { ...init, headers, redirect: "manual" }), env, { waitUntil() {} });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); if (/max-age=0/i.test(sc)) jar.delete(kv.slice(0, i)); else jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  };
  const askLink = async (email) => {
    const r = await go("/auth/signin", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ choice: "email", email, next: "#/projects" }).toString() });
    assert.equal(r.status, 302); assert.equal(r.headers.get("location"), `${APP}/auth/check-email`);
    return lastState;
  };
  const me = async () => { const r = await go("/api/me"); return r.status === 200 ? (await r.json()).principal : null; };
  return { world, env, go, jar, askLink, me, calls, links };
}

test("a new address's confirm-sign-up link (token_hash, no code) lands signed in, once, as type signup by default", async () => {
  const t = setup();
  const state = await t.askLink("newbie@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_newbieexampletest`);
  assert.equal(r.status, 302, await r.clone().text());
  assert.equal(r.headers.get("location"), `${APP}/#/projects`);
  assert.equal((await t.me())?.kind, "human");
  assert.deepEqual(t.calls, [{ tokenHash: "pkce_newbieexampletest", type: "signup" }]);
  // The sign-in transaction is used up.
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_newbieexampletest`)).status, 400);
});

test("&type=magiclink is passed on; other types are refused without asking the upstream", async () => {
  const t = setup();
  let state = await t.askLink("ml@example.test");
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_mlexampletest&type=magiclink`)).status, 302);
  assert.deepEqual(t.calls.at(-1), { tokenHash: "pkce_mlexampletest", type: "magiclink" });
  const u = setup();
  state = await u.askLink("rec@example.test");
  assert.equal((await u.go(`/auth/callback?state=${state}&token_hash=pkce_recexampletest&type=recovery`)).status, 401);
  assert.equal(u.calls.length, 0);
});

test("another browser, or a link for a different address, signs nobody in (one generic page)", async () => {
  const t = setup();
  const state = await t.askLink("victim@example.test");
  // Same state, no binding cookie: refused before the upstream is asked.
  const saved = new Map(t.jar); t.jar.clear();
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_victimexampletest`)).status, 400);
  assert.equal(t.calls.length, 0);
  for (const [k, v] of saved) t.jar.set(k, v);
  // The bound transaction is for victim@, the token confirms someone else.
  t.links.set("pkce_other", "other@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_other`);
  assert.equal(r.status, 401);
  const html = await r.text();
  assert.match(html, /Can(&#39;|')t sign you in/); assert.doesNotMatch(html, /other@example|victim@example/);
  assert.equal(await t.me(), null);
  assert.equal(W.one(t.world, "SELECT COUNT(*) AS n FROM principals WHERE kind = 'human'").n, 0);
});

test("if the upstream couldn't replace the password after confirming: 'Almost done', no session, password sign-in held", async () => {
  const t = setup({ rotationFails: true });
  const state = await t.askLink("held@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_heldexampletest`);
  assert.equal(r.status, 502);
  assert.match(await r.text(), /Almost done[^]*Forgot password/);
  assert.equal(await t.me(), null);
  const hold = W.all(t.world, "SELECT k FROM rate_counters WHERE k LIKE 'pwhold:%'");
  assert.equal(hold.length, 1, "the 24-hour hold is on");
  assert.doesNotMatch(hold[0].k, /:h/, "and no attempt hold is left");
});

test("an upstream without finishTokenHash: the token_hash link is refused as before", async () => {
  const t = setup({ withTokenHash: false });
  const state = await t.askLink("old@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_oldexampletest`);
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Sign-in didn(&#39;|')t complete/);
});
