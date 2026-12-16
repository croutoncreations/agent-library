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
function setup({ withTokenHash = true, rotationFails = false, rotate = null, duringPassword = null, duringVerify = null, confirmedAs = (email) => email } = {}) {
  const world = W.mkWorld();
  const links = new Map(), calls = [];
  let lastState = null;
  const ident = (email) => ({ issuer: "https://idp.example.test", subject: "synthetic-" + email, email, emailVerified: true, ...rotate ? { rotatePassword: () => rotate(email) } : {} });
  const upstream = {
    origins: () => [],
    choices: () => [{ id: "password", label: "Sign in", password: true }, { id: "email", label: "Email me a sign-in link", email: true }],
    // Any password works; duringPassword runs while the grant is in flight (a hold placed meanwhile).
    async passwordSignIn({ email }) { await duringPassword?.(email); return ident(email); },
    async start({ choice, email, state }) {
      if (choice !== "email") throw new lib.HttpError(400, "bad_choice", "Unknown sign-in option");
      lastState = state;
      links.set("pkce_" + email.replace(/[^a-z0-9]/g, ""), email);
      return "/auth/check-email";
    },
    // A PKCE code link: "code-<email>" signs in as that address (an ordinary magic link, Google, ...).
    async finish({ url }) {
      const code = url.searchParams.get("code") ?? "";
      if (!code.startsWith("code-")) throw new lib.HttpError(401, "upstream_denied", "Unknown code");
      return ident(code.slice(5));
    },
    async passwordResetStart({ email, state }) { lastState = state; links.set("rec_" + email.replace(/[^a-z0-9]/g, ""), email); },
    async passwordRecoveryFinish({ url }) {
      const code = url.searchParams.get("code") ?? "", email = links.get(code);
      if (!email) throw new lib.HttpError(401, "upstream_denied", "This link has expired or was already used.");
      links.delete(code);
      return { ident: ident(email), token: "synthetic-recovery-" + code };
    },
    async passwordSet() {},
    ...(withTokenHash ? {
      async finishTokenHash({ tokenHash, type }) {
        calls.push({ tokenHash, type });
        await duringVerify?.(type);
        const email = links.get(tokenHash);
        if (!email) throw new lib.HttpError(401, "upstream_denied", "This sign-in link has expired or was already used.");
        links.delete(tokenHash);
        if (type === "signup" && rotationFails) throw Object.assign(new lib.HttpError(502, "password_not_set", "Finishing your account isn't available right now."), { confirmedEmail: confirmedAs(email) });
        return ident(email);
      }
    } : {})
  };
  const worker = lib.createWorker({ identity: { name: "synthetic-link", multiUser: () => true, upstream: () => upstream, browserSignIn: () => true, createAccounts: () => true, linkVerifiedEmail: () => true } });
  const env = { DB: world.DB, OAUTH_KV: new KV(), APP_HOST: "localhost", MCP_HOST: "127.0.0.1", RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000", OAUTH_RATE_MULTIPLIER: "100" };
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
  const mcp = async (path, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    if (mjar.size) headers.cookie = [...mjar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await worker.fetch(new Request("http://127.0.0.1" + path, { ...init, headers, redirect: "manual" }), env, { waitUntil() {} });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(";"); const i = kv.indexOf("="); if (/max-age=0/i.test(sc)) mjar.delete(kv.slice(0, i)); else mjar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  };
  const mjar = new Map();
  const holds = () => W.all(world, "SELECT k, win FROM rate_counters WHERE k LIKE 'pwhold:%'");
  /** A reader consent page on the OAuth host for a fresh client: its handle (app-session hop skipped: no app cookie). */
  const consent = async (redirect = "http://127.0.0.1:5995/cb") => {
    const reg = await (await mcp("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Synthetic Agent", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) })).json();
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, scope: "agentlib:read", state: "s1", resource: "http://127.0.0.1/mcp", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" });
    let r = await mcp(`/authorize?${q}`);
    // Not signed in: the hop to the app host comes straight back with no code.
    if (r.status === 302 && /consent-session/.test(r.headers.get("location"))) r = await mcp(`/authorize/resume?h=${new URL(r.headers.get("location")).searchParams.get("h")}`);
    const html = await r.text();
    assert.equal(r.status, 200, html.slice(0, 200));
    return html.match(/name="handle" value="([^"]+)"/)[1];
  };
  /** Consent page sign-in by email link: the state the link carries back to /callback. */
  const consentLink = async (email, redirect) => {
    const handle = await consent(redirect);
    const r = await mcp("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, step: "signin", decision: "approve", choice: "email", email }).toString() });
    assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "http://127.0.0.1/auth/check-email");
    return lastState;
  };
  return { world, env, worker, upstream, go, mcp, jar, mjar, askLink, me, calls, links, holds, consent, consentLink, lastState: () => lastState };
}

test("a new address's confirm-sign-up link (token_hash, no code) lands signed in, once, as type signup by default", async () => {
  const t = setup();
  const state = await t.askLink("newbie@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_newbieexampletest`);
  assert.equal(r.status, 302, await r.clone().text());
  assert.equal(r.headers.get("location"), `${APP}/#/projects`);
  assert.equal((await t.me())?.kind, "human");
  assert.deepEqual(t.calls, [{ tokenHash: "pkce_newbieexampletest", type: "signup" }]);
  // The sign-in transaction is used up: loading the link again, with no cookies (an installed app capturing it) or in
  // this browser, only goes back to that sign-in's destination; nobody is signed in and the upstream isn't asked.
  const saved = new Map(t.jar); t.jar.clear();
  const bare = await t.go(`/auth/callback?state=${state}&token_hash=pkce_newbieexampletest`);
  assert.equal(bare.status, 302); assert.equal(bare.headers.get("location"), `${APP}/#/projects`);
  assert.equal(await t.me(), null);
  for (const [k, v] of saved) t.jar.set(k, v);
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_newbieexampletest`)).headers.get("location"), `${APP}/#/projects`);
  assert.equal(t.calls.length, 1);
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
  assert.equal(hold.length, 1, "the lasting hold is on");
  assert.doesNotMatch(hold[0].k, /:h/, "and no attempt hold is left");
});

test("an upstream without finishTokenHash: the token_hash link is refused as before", async () => {
  const t = setup({ withTokenHash: false });
  const state = await t.askLink("old@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_oldexampletest`);
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Sign-in didn(&#39;|')t complete/);
});

test("the hold after a failed password replacement doesn't expire; a later sign-in retries the replacement and lifts it only on success", async () => {
  const rotations = [];
  let rotationWorks = false;
  const t = setup({ rotationFails: true, rotate: async (email) => { rotations.push(email); if (!rotationWorks) throw new lib.HttpError(502, "password_not_set", "no"); } });
  let state = await t.askLink("stuck@example.test");
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_stuckexampletest`)).status, 502);
  const [hold] = t.holds();
  // No expiry: far past any day's worth of minutes (cleanup removes only windows in the past).
  assert.ok(hold.win > Math.floor(Date.now() / 6e4) + 100 * 365 * 24 * 60, "no time limit");
  // A later sign-in by an ordinary code link: let through, the replacement is retried; it fails, the hold stays.
  state = await t.askLink("stuck@example.test");
  let r = await t.go(`/auth/callback?state=${state}&code=code-stuck@example.test`);
  assert.equal(r.status, 302); assert.equal((await t.me())?.kind, "human");
  assert.deepEqual(rotations, ["stuck@example.test"]);
  assert.equal(t.holds().length, 1, "still held after a failed retry");
  // The next sign-in's retry works: the hold is lifted.
  rotationWorks = true;
  state = await t.askLink("stuck@example.test");
  r = await t.go(`/auth/callback?state=${state}&code=code-stuck@example.test`);
  assert.equal(r.status, 302);
  assert.equal(rotations.length, 2);
  assert.equal(t.holds().length, 0, "lifted");
  // No hold: nothing to retry.
  state = await t.askLink("stuck@example.test");
  await t.go(`/auth/callback?state=${state}&code=code-stuck@example.test`);
  assert.equal(rotations.length, 2);
});

test("reversed roles: someone else's token on a link asked for victim@ whose replacement fails holds only the address it confirmed (never shown); victim@'s password and later sign-ins are untouched", async () => {
  const rotations = [];
  const t = setup({ rotationFails: true, rotate: async (email) => { rotations.push(email); } });
  // The attacker asks for a link for the victim (unproven), then opens the callback with their own sign-up token.
  const state = await t.askLink("victim2@example.test");
  t.links.set("pkce_attacker", "attacker2@example.test");
  const r = await t.go(`/auth/callback?state=${state}&token_hash=pkce_attacker`);
  assert.equal(r.status, 502);
  assert.doesNotMatch(await r.text(), /attacker2@example|victim2@example/);
  const sha = async (v) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))).toString("hex");
  assert.deepEqual(t.holds().map((h) => h.k), [`pwhold:${await sha("attacker2@example.test")}`], "only the address that was verified");
  // The victim's own password still signs in.
  t.jar.clear();
  const pw = await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "signin", email: "victim2@example.test", password: "victim's own passphrase" }).toString() });
  assert.equal(pw.status, 302);
  // The victim's next link sign-in doesn't touch their password (no hold of theirs: no retry).
  t.jar.clear();
  const s2 = await t.askLink("victim2@example.test");
  assert.equal((await t.go(`/auth/callback?state=${s2}&code=code-victim2@example.test`)).status, 302);
  assert.deepEqual(rotations, []);
  // The confirmed address's own next sign-in is the one that retries (its hold came from its own confirmation).
  t.jar.clear();
  const s3 = await t.askLink("attacker2@example.test");
  assert.equal((await t.go(`/auth/callback?state=${s3}&code=code-attacker2@example.test`)).status, 302);
  assert.deepEqual(rotations, ["attacker2@example.test"]);
  assert.equal(t.holds().length, 0);
});

test("a password sign-in whose grant succeeded while a hold was placed gets no session (app host and consent page)", async () => {
  let t;
  t = setup({ duringPassword: async (email) => { t.world.sql.prepare("INSERT INTO rate_counters (k, win, n) VALUES (?, ?, 1)").run(`pwhold:${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email))).toString("hex")}`, 2147483647); } });
  const r = await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "signin", email: "race@example.test", password: "any synthetic passphrase" }).toString() });
  assert.equal(r.status, 401);
  assert.equal(await t.me(), null);
  t.world.sql.prepare("DELETE FROM rate_counters WHERE k LIKE 'pwhold:%'").run();
  const handle = await t.consent();
  const c = await t.mcp("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, step: "password", decision: "approve", choice: "password", email: "race2@example.test", password: "any synthetic passphrase" }).toString() });
  const html = await c.text();
  assert.equal(c.status, 401, html.slice(0, 200));
  assert.doesNotMatch(html, /name="step" value="grant"/);
});

test("consent page: a new address's token_hash link continues to the grant page; error= with token_hash stays access_denied", async () => {
  const t = setup();
  let state = await t.consentLink("cxnew@example.test");
  let r = await t.mcp(`/callback?state=${state}&token_hash=pkce_cxnewexampletest`);
  const html = await r.text();
  assert.equal(r.status, 200, html.slice(0, 200)); assert.match(html, /name="step" value="grant"/);
  // A provider error alongside a token hash: access_denied back to the client, the upstream not asked.
  const n = t.calls.length;
  state = await t.consentLink("cxerr@example.test");
  r = await t.mcp(`/callback?state=${state}&token_hash=pkce_cxerrexampletest&error=access_denied`);
  assert.equal(r.status, 302); assert.match(r.headers.get("location"), /^http:\/\/127\.0\.0\.1:5995\/cb\?.*error=access_denied/);
  assert.equal(t.calls.length, n);
});

test("consent page: when the replacement fails, 'Almost done' says the connection wasn't completed and links to the app's reset", async () => {
  const t = setup({ rotationFails: true });
  const state = await t.consentLink("cxstuck@example.test");
  const r = await t.mcp(`/callback?state=${state}&token_hash=pkce_cxstuckexampletest`);
  assert.equal(r.status, 502);
  const html = await r.text();
  assert.match(html, /Almost done/);
  assert.match(html, /connection wasn(&#39;|')t completed/);
  assert.match(html, /Start connecting again from/);
  assert.match(html, /href="http:\/\/localhost\/#\/reset-password"/);
  assert.equal(t.holds().length, 1);
});

test("invite and email_change token types are refused without asking the upstream", async () => {
  for (const type of ["invite", "email_change"]) {
    const t = setup();
    const state = await t.askLink("types@example.test");
    assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_typesexampletest&type=${type}`)).status, 401, type);
    assert.equal(t.calls.length, 0, type);
  }
});

test("a magic-link token_hash verify runs under the per-attempt hold too; success doesn't lift a lasting hold", async () => {
  let t;
  const seen = [];
  t = setup({ duringVerify: async () => { seen.push(t.holds().map((h) => h.k)); } });
  const sha = async (v) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))).toString("hex");
  const base = `pwhold:${await sha("mlhold@example.test")}`;
  // A lasting hold from an earlier failed replacement.
  t.world.sql.prepare("INSERT INTO rate_counters (k, win, n) VALUES (?, ?, 1)").run(base, 2147483647);
  const state = await t.askLink("mlhold@example.test");
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_mlholdexampletest&type=magiclink`)).status, 302);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].some((k) => k.startsWith(base + ":")), "an attempt hold while the verify ran");
  // Afterwards: the attempt hold is gone, the lasting one stays (nothing replaced the password; no rotatePassword here).
  assert.deepEqual(t.holds().map((h) => h.k), [base]);
});

test("consent page 'Almost done' for an unverified app says 'from your app' instead of naming its host", async () => {
  const t = setup({ rotationFails: true });
  const state = await t.consentLink("cxflag@example.test", "https://agent-unverified.example.com/cb");
  const r = await t.mcp(`/callback?state=${state}&token_hash=pkce_cxflagexampletest`);
  assert.equal(r.status, 502);
  const html = await r.text();
  assert.match(html, /Start connecting again from your app/);
  assert.doesNotMatch(html, /agent-unverified\.example\.com/);
});

test("an upstream that verified a token but can't say for which address (confirmedEmail null) gets no hold on the typed address", async () => {
  const t = setup({ rotationFails: true, confirmedAs: () => null });
  const state = await t.askLink("victim3@example.test");
  t.links.set("pkce_unknown", "someone-else@example.test");
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_unknown`)).status, 502);
  assert.deepEqual(t.holds(), [], "nothing held for the typed address");
  t.jar.clear();
  const pw = await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "signin", email: "victim3@example.test", password: "victim's own passphrase" }).toString() });
  assert.equal(pw.status, 302);
  // An upstream that never says (confirmedEmail undefined): the typed address is held, as documented.
  const u = setup({ rotationFails: true, confirmedAs: () => undefined });
  const s2 = await u.askLink("legacy3@example.test");
  assert.equal((await u.go(`/auth/callback?state=${s2}&token_hash=pkce_legacy3exampletest`)).status, 502);
  assert.equal(u.holds().length, 1);
});

// The same sign-in link opened again (second tab, the email clicked twice, a double click whose first answer never
// reached the browser, an installed app capturing the return URL): the transaction is gone. Within 10 minutes of the
// sign-in that used it, the repeat goes to that sign-in's own stored destination (here #/projects), signed in or not,
// with nothing verified, spent or created (the signin-done record, identity/browser.js). Once that record has expired,
// a browser with a valid app session goes into the app as itself at the fixed #/; one without gets a true page.
const sessions = (t) => W.one(t.world, "SELECT COUNT(*) AS n FROM sessions").n;
/** signin-done records last 10 minutes: drop them, as if that much time had passed. */
const doneExpired = (t) => { for (const k of [...t.env.OAUTH_KV.rows.keys()]) if (k.startsWith("signin-done:")) t.env.OAUTH_KV.rows.delete(k); };

test("a used sign-in link opened again in a signed-in browser lands in the app, still signed in, with nothing spent or created", async () => {
  const t = setup();
  const state = await t.askLink("again@example.test");
  t.links.set("pkce_againspare", "again@example.test");   // an unspent token on the reopened URL: never used here
  const link = `/auth/callback?state=${state}&token_hash=pkce_againexampletest`;
  assert.equal((await t.go(link)).status, 302);
  const who = await t.me(), n = sessions(t), calls = t.calls.length;
  const reopens = [link, `/auth/callback?state=${state}&token_hash=pkce_againspare`, `/auth/callback?state=${state}&code=code-again@example.test&next=%23%2Fsettings`];
  for (const reopen of reopens) {
    const r = await t.go(reopen);
    assert.equal(r.status, 302, reopen);
    assert.equal(r.headers.get("location"), `${APP}/#/projects`, "the sign-in's stored destination, nothing from the request");
    assert.deepEqual(r.headers.getSetCookie(), [], "no cookie set or cleared");
  }
  // Once the record has expired: the signed-in shortcut, at the default route (a fixed fragment, so the URL's own isn't carried over).
  doneExpired(t);
  for (const reopen of reopens) {
    const r = await t.go(reopen);
    assert.equal(r.status, 302, reopen);
    assert.equal(r.headers.get("location"), `${APP}/#/`);
    assert.equal(r.headers.getSetCookie().some((c) => /al_session=/.test(c)), false, "no new session cookie");
  }
  assert.equal((await t.me())?.id, who.id, "still signed in as the same person");
  assert.equal(sessions(t), n, "no session created");
  assert.equal(t.calls.length, calls, "the upstream was not asked");
  assert.ok(t.links.has("pkce_againspare"), "the unspent token was not used");
});

test("a used sign-in link opened in a browser with no session: the stored destination; once that expired, 400 that says what may have happened and links to the app root", async () => {
  const t = setup();
  const state = await t.askLink("nosess@example.test");
  const link = `/auth/callback?state=${state}&token_hash=pkce_nosessexampletest`;
  assert.equal((await t.go(link)).status, 302);
  const sid = t.jar.get("al_session");
  t.jar.clear();
  const repeat = await t.go(link + "&next=%2F%2Fevil.example");
  assert.equal(repeat.status, 302); assert.equal(repeat.headers.get("location"), `${APP}/#/projects`);
  assert.deepEqual(repeat.headers.getSetCookie(), []);
  assert.equal(await t.me(), null, "the repeat signs nobody in");
  doneExpired(t);
  const r = await t.go(link + "&next=%2F%2Fevil.example");
  assert.equal(r.status, 400);
  const html = (await r.text()).replace(/&#39;/g, "'");
  assert.doesNotMatch(html, /started in another browser/);
  assert.match(html, /different browser/); assert.match(html, /expired/); assert.match(html, /already used/);
  assert.match(html, /new link/);
  const hrefs = [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(hrefs, ["/"], "one action: the fixed app root");
  assert.match(html, /<a [^>]*href="\/"[^>]*>Go to Agent Library</);
  // Following it with the session cookie (a same-site click, so a SameSite=Strict cookie is sent) is the signed-in app.
  t.jar.set("al_session", sid);
  const app = await t.go("/");
  assert.equal(app.status, 200);
  assert.equal((await t.me())?.kind, "human");
  // An expired or revoked session counts as none.
  W.run(t.world, "UPDATE sessions SET revoked_at = ?", Date.now());
  assert.equal((await t.go(link)).status, 400);
});

test("someone else's used link opened in a signed-in browser lands in that browser's own app, as itself (no switch, nothing about the link)", async () => {
  const alice = setup();
  const state = await alice.askLink("alice@example.test");
  const link = `/auth/callback?state=${state}&token_hash=pkce_aliceexampletest`;
  assert.equal((await alice.go(link)).status, 302);
  // Bob, in the same installation, signed in on his own browser (the same jar, emptied of Alice's cookies).
  const saved = new Map(alice.jar);
  alice.jar.clear();
  const bs = await alice.askLink("bob@example.test");
  assert.equal((await alice.go(`/auth/callback?state=${bs}&token_hash=pkce_bobexampletest`)).status, 302);
  const bobMe = await alice.me(), n = sessions(alice);
  // Within 10 minutes: Alice's sign-in's destination, a hash route only (no cookie; nothing of hers reaches Bob's browser).
  const early = await alice.go(link);
  assert.equal(early.status, 302); assert.equal(early.headers.get("location"), `${APP}/#/projects`);
  assert.deepEqual(early.headers.getSetCookie(), []);
  doneExpired(alice);
  const r = await alice.go(link);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `${APP}/#/`);
  assert.equal((await alice.me())?.id, bobMe.id, "still Bob");
  assert.equal(sessions(alice), n);
  for (const [k, v] of saved) assert.notEqual(alice.jar.get(k), v, "Alice's session cookie never reaches Bob's browser");
});

test("a signed-in person's new sign-in attempt whose provider callback carries an error still sees that error", async () => {
  const t = setup();
  let state = await t.askLink("err@example.test");
  assert.equal((await t.go(`/auth/callback?state=${state}&token_hash=pkce_errexampletest`)).status, 302);
  assert.equal((await t.me())?.kind, "human");
  state = await t.askLink("err@example.test");
  const r = await t.go(`/auth/callback?state=${state}&error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`);
  assert.equal(r.status, 401);
  assert.match(await r.text(), /This sign-in link has expired/);
});

test("consent page: a used or foreign sign-in link gets the same true page (no 'not started in this browser'), and no signed-in shortcut", async () => {
  const t = setup();
  const state = await t.consentLink("cxtwice@example.test");
  const link = `/callback?state=${state}&token_hash=pkce_cxtwiceexampletest`;
  assert.equal((await t.mcp(link)).status, 200);
  for (const jar of ["same", "other"]) {
    if (jar === "other") t.mjar.clear();
    const r = await t.mcp(link);
    assert.equal(r.status, 400, jar);
    const html = (await r.text()).replace(/&#39;/g, "'");
    assert.doesNotMatch(html, /not started in this browser|different browser session/, jar);
    assert.match(html, /different browser, may have expired, or was already used/, jar);
  }
  assert.equal(t.calls.length, 1);
});

test("a callback with someone else's or an unknown state leaves this browser's own sign-in in flight (al_signin kept)", async () => {
  const t = setup();
  const own = await t.askLink("inflight@example.test");
  assert.ok(t.jar.has("al_signin"));
  // A cross-site link, or a double-clicked older email, with a state this browser has no transaction for.
  const r = await t.go(`/auth/callback?state=${"B".repeat(43)}&token_hash=pkce_whatever`);
  assert.equal(r.status, 400);
  assert.equal(r.headers.getSetCookie().some((c) => c.startsWith("al_signin=")), false, "no Set-Cookie touching al_signin");
  // Another browser's live transaction: same.
  const other = setup();
  const theirs = await other.askLink("theirs@example.test");
  assert.equal((await t.go(`/auth/callback?state=${theirs}&token_hash=pkce_theirsexampletest`)).headers.getSetCookie().some((c) => c.startsWith("al_signin=")), false);
  // This browser's own link still completes.
  const done = await t.go(`/auth/callback?state=${own}&token_hash=pkce_inflightexampletest`);
  assert.equal(done.status, 302, await done.clone().text());
  assert.equal(done.headers.get("location"), `${APP}/#/projects`);
  // A real failure of the browser's own transaction still clears the cookie.
  const bad = await t.go(`/auth/callback?state=${await t.askLink("inflight2@example.test")}&code=not-a-code`);
  assert.equal(bad.status, 401);
  assert.ok(bad.headers.getSetCookie().some((c) => c.startsWith("al_signin=;") && /max-age=0/i.test(c)), "own transaction failed: cleared");
});

/** Run fn as another browser on the same Worker (t.go uses t.jar): swap in `jar`, then put this browser's cookies back. */
const asBrowser = async (t, jar, fn) => {
  const mine = new Map(t.jar); t.jar.clear(); for (const [k, v] of jar) t.jar.set(k, v);
  try { return await fn(); } finally { jar.clear(); for (const [k, v] of t.jar) jar.set(k, v); t.jar.clear(); for (const [k, v] of mine) t.jar.set(k, v); }
};

test("the shortcut never shadows a real sign-in: signed in as A, B's own link in this browser signs in B with a new session", async () => {
  const t = setup();
  const a = await t.askLink("person-a@example.test");
  assert.equal((await t.go(`/auth/callback?state=${a}&token_hash=pkce_personaexampletest`)).status, 302);
  const sessionA = t.jar.get("al_session"), meA = await t.me();
  const b = await t.askLink("person-b@example.test");
  const r = await t.go(`/auth/callback?state=${b}&token_hash=pkce_personbexampletest`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `${APP}/#/projects`, "the sign-in's own landing, not the shortcut's /#/");
  assert.ok(r.headers.getSetCookie().some((c) => c.startsWith("al_session=ses_")), "a new session cookie");
  assert.notEqual(t.jar.get("al_session"), sessionA);
  const meB = await t.me();
  assert.notEqual(meB.id, meA.id, "now B, not A");
  assert.equal(W.one(t.world, "SELECT email FROM principals WHERE id = ?", meB.id).email, "person-b@example.test");
});

test("a signed-in browser opening another browser's live link gets the shortcut and leaves the link to its rightful browser", async () => {
  const t = setup();
  const s = await t.askLink("signedin@example.test");
  assert.equal((await t.go(`/auth/callback?state=${s}&token_hash=pkce_signedinexampletest`)).status, 302);
  const rightful = new Map();
  const live = await asBrowser(t, rightful, () => t.askLink("rightful@example.test"));
  const link = `/auth/callback?state=${live}&token_hash=pkce_rightfulexampletest`;
  const calls = t.calls.length;
  const r = await t.go(link);
  assert.equal(r.status, 302); assert.equal(r.headers.get("location"), `${APP}/#/`);
  assert.equal(t.calls.length, calls, "the token was not used");
  const done = await asBrowser(t, rightful, () => t.go(link));
  assert.equal(done.status, 302, await done.clone().text());
  assert.equal(done.headers.get("location"), `${APP}/#/projects`);
  assert.ok(done.headers.getSetCookie().some((c) => c.startsWith("al_session=ses_")));
});

test("an expired app session counts as none: the used link gets the 400 page", async () => {
  const t = setup();
  const s = await t.askLink("expired@example.test");
  const link = `/auth/callback?state=${s}&token_hash=pkce_expiredexampletest`;
  assert.equal((await t.go(link)).status, 302);
  W.run(t.world, "UPDATE sessions SET expires_at = ?", Date.now() - 1000);
  doneExpired(t);
  const r = await t.go(link);
  assert.equal(r.status, 400);
  assert.match(await r.text(), /Go to Agent Library/);
});

// KV is eventually consistent: a second load of the return URL may still see the transaction (its delete not yet
// visible) and fail at the upstream because the code or token was already redeemed. Local KV is consistent, so the
// lag is reproduced here by putting the transaction (and the binding cookie) back after the first load.
test("KV lag: a second load that still sees the used transaction and is refused upstream goes to the stored destination", async () => {
  const t = setup();
  const state = await t.askLink("lag@example.test");
  const txKey = [...t.env.OAUTH_KV.rows.keys()].find((k) => k.startsWith("signin:"));
  const txRow = t.env.OAUTH_KV.rows.get(txKey), bind = t.jar.get("al_signin");
  const link = `/auth/callback?state=${state}&token_hash=pkce_lagexampletest`;
  assert.equal((await t.go(link)).status, 302);
  const n = sessions(t), calls = t.calls.length;
  t.jar.clear();
  for (const [label, path] of [["spent token", link], ["error params", `/auth/callback?state=${state}&error=access_denied&error_code=otp_expired`]]) {
    t.env.OAUTH_KV.rows.set(txKey, txRow); t.jar.set("al_signin", bind);
    const r = await t.go(path);
    assert.equal(r.status, 302, label);
    assert.equal(r.headers.get("location"), `${APP}/#/projects`, label);
    assert.equal(r.headers.getSetCookie().some((c) => /al_session=/.test(c)), false, `${label}: no session cookie`);
  }
  assert.equal(sessions(t), n, "no session created");
  assert.equal(t.calls.length, calls + 1, "the stale transaction reached the upstream once (spent token, refused)");
});

test("a first attempt that fails still shows its error, and loading it again isn't sent into the app", async () => {
  const t = setup();
  const state = await t.askLink("fails@example.test");
  const link = `/auth/callback?state=${state}&code=not-a-code`;
  const r = await t.go(link);
  assert.equal(r.status, 401); assert.match(await r.text(), /Can(&#39;|')t sign you in/);
  assert.equal((await t.go(link)).status, 400);
  // Cancelled at the provider: the same.
  const s2 = await t.askLink("fails@example.test");
  assert.equal((await t.go(`/auth/callback?state=${s2}&error=access_denied`)).status, 401);
  assert.equal((await t.go(`/auth/callback?state=${s2}&error=access_denied`)).status, 400);
  assert.equal(sessions(t), 0);
});

test("a password recovery link loaded again never skips 'Set a new password' or reaches the app", async () => {
  const t = setup();
  const r0 = await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "reset", email: "reset@example.test", next: "#/projects" }).toString() });
  assert.equal(r0.status, 302, await r0.clone().text());
  const txKey = [...t.env.OAUTH_KV.rows.keys()].find((k) => k.startsWith("signin:"));
  const txRow = t.env.OAUTH_KV.rows.get(txKey), bind = t.jar.get("al_signin");
  // The recovery email's link: the state passed to passwordResetStart, and the upstream's recovery code.
  const link = `/auth/callback?state=${t.lastState()}&code=rec_resetexampletest`;
  const first = await t.go(link);
  assert.equal(first.status, 200); assert.match(await first.text(), /name="handle"/);
  for (const [label, restore] of [["used", false], ["KV lag", true]]) {
    if (restore) { t.env.OAUTH_KV.rows.set(txKey, txRow); t.jar.set("al_signin", bind); }
    const r = await t.go(link);
    assert.notEqual(r.status, 302, label);
    assert.equal(r.headers.getSetCookie().some((c) => /al_session=/.test(c)), false, label);
  }
  assert.equal(sessions(t), 0, "nobody signed in");
});

test("setting a new password from a recovery link ends the person's other sessions (a stolen or forgotten session stops working)", async () => {
  const t = setup();
  // Signed in elsewhere first (another device, or a stolen cookie).
  await t.askLink("victim@example.test");
  assert.equal((await t.go(`/auth/callback?state=${t.lastState()}&code=code-victim@example.test`)).status, 302);
  const other = t.jar.get("al_session");
  assert.ok(other, "the other device has a session");
  t.jar.clear();
  // This browser resets the password.
  await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "reset", email: "victim@example.test", next: "#/projects" }).toString() });
  const page = await t.go(`/auth/callback?state=${t.lastState()}&code=rec_victimexampletest`);
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)[1];
  const set = await t.go("/auth/password", { method: "POST", headers: { origin: APP, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ mode: "set", handle, password: "a long synthetic passphrase" }).toString() });
  assert.equal(set.status, 302, await set.clone().text());
  assert.equal((await t.me())?.kind, "human", "this browser is signed in with its new session");
  const elsewhere = await t.worker.fetch(new Request(APP + "/api/me", { headers: { cookie: `al_session=${other}` } }), t.env, { waitUntil() {} });
  assert.equal(elsewhere.status, 401, "the other session no longer works");
});

test("a repeat load of a sign-in that failed at the session step still gets the error page, not a redirect into the app", async () => {
  const t = setup();
  const state = await t.askLink("dbfail@example.test");
  const real = t.world.DB.prepare.bind(t.world.DB);
  t.world.DB.prepare = (q) => { if (/^INSERT INTO sessions/.test(q)) throw new Error("synthetic D1 failure"); return real(q); };
  assert.equal((await t.go(`/auth/callback?state=${state}&code=code-dbfail@example.test`)).status, 500);
  t.world.DB.prepare = real;
  t.jar.clear();
  const again = await t.go(`/auth/callback?state=${state}&code=code-dbfail@example.test`);
  assert.equal(again.status, 400, "no stale record sends this browser into the app as if it had signed in");
});

test("a parallel load that fails because the first one spent the code doesn't remove the record the first one wrote", async () => {
  const t = setup();
  const state = await t.askLink("race@example.test");
  const txKey = [...t.env.OAUTH_KV.rows.keys()].find((k) => k.startsWith("signin:"));
  const txRow = t.env.OAUTH_KV.rows.get(txKey), bind = t.jar.get("al_signin");
  const doneKeys = () => [...t.env.OAUTH_KV.rows.keys()].filter((k) => k.startsWith("signin-done:"));
  // Load B sees the transaction too (KV lag) but no record yet: simulate by hiding A's record while B starts.
  const real = t.env.OAUTH_KV.get.bind(t.env.OAUTH_KV);
  assert.equal((await t.go(`/auth/callback?state=${state}&code=code-race@example.test`)).status, 302, "A signs in");
  const [doneKey] = doneKeys(), doneRow = t.env.OAUTH_KV.rows.get(doneKey);
  t.env.OAUTH_KV.rows.set(txKey, txRow); t.jar.clear(); t.jar.set("al_signin", bind);
  let hidden = true;
  t.env.OAUTH_KV.get = async (k, o) => (hidden && k === doneKey ? (hidden = false, null) : real(k, o));
  t.env.OAUTH_KV.rows.delete(doneKey);
  // B's write lands on A's key; restore A's record as it would be, then B's upstream refuses (spent code).
  const put = t.env.OAUTH_KV.put.bind(t.env.OAUTH_KV);
  t.env.OAUTH_KV.put = async (k, v, o) => { await put(k, v, o); if (k === doneKey) t.env.OAUTH_KV.rows.set(doneKey, doneRow); };
  const b = await t.go(`/auth/callback?state=${state}&code=spent`);
  assert.notEqual(b.status, 302);
  t.env.OAUTH_KV.get = real; t.env.OAUTH_KV.put = put; t.jar.clear();
  const c = await t.go(`/auth/callback?state=${state}&code=code-race@example.test`);
  assert.equal(c.status, 302, "a third load still goes to the destination"); assert.equal(c.headers.get("location"), `${APP}/#/projects`);
});

test("parallel loads where the losing load wrote last: the successful sign-in still leaves its record for later loads", async () => {
  const t = setup();
  const state = await t.askLink("race2@example.test");
  const txKey = [...t.env.OAUTH_KV.rows.keys()].find((k) => k.startsWith("signin:"));
  const txRow = t.env.OAUTH_KV.rows.get(txKey), bind = t.jar.get("al_signin");
  // A and B both claim the transaction before either writes (neither sees a record); B writes after A; then A finishes
  // its sign-in and B's upstream refuses the spent code.
  let releaseA, aWaiting; const aHold = new Promise((r) => { releaseA = r; }), aReached = new Promise((r) => { aWaiting = r; });
  const realFinish = t.upstream.finish.bind(t.upstream);
  let calls = 0;
  t.upstream.finish = async (o) => { if (++calls === 1) { aWaiting(); await aHold; } return realFinish(o); };
  const cookie = `al_signin=${bind}`;
  const call = (code) => t.worker.fetch(new Request(`${APP}/auth/callback?state=${state}&code=${code}`, { headers: { cookie }, redirect: "manual" }), t.env, { waitUntil() {} });
  const a = call("code-race2@example.test");
  await aReached; // A has claimed the transaction, written its record and is waiting at the provider
  assert.equal(calls, 1, "A is waiting at the provider");
  t.env.OAUTH_KV.rows.set(txKey, txRow); // KV lag: B still sees the transaction
  const doneKey = [...t.env.OAUTH_KV.rows.keys()].find((k) => k.startsWith("signin-done:"));
  t.env.OAUTH_KV.rows.delete(doneKey); // ...and no record yet
  const b = await call("spent");
  assert.notEqual(b.status, 302);
  releaseA();
  assert.equal((await a).status, 302, "A signs in");
  t.jar.clear();
  const c = await t.go(`/auth/callback?state=${state}&code=code-race2@example.test`);
  assert.equal(c.status, 302, "a third load goes to the destination"); assert.equal(c.headers.get("location"), `${APP}/#/projects`);
});
