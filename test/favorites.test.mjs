// Favorites kept per person on the server (/api/favorites for people, /v1/favorites for their API keys), shared by every
// client. Real local runtime (wrangler dev + D1) and real Chrome for the Home page; synthetic people and documents only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { startServer } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const PORT = SERVER_PORTS.favorites;
const API = `http://127.0.0.1:${PORT}`; // machine host (MCP_HOST)
const APP = `http://localhost:${PORT}`; // people's host (APP_HOST)
let s, alice, bob, WS;
const P = {}, D = {};

const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
async function v1(method, path, token) {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}` } });
  const t = await r.text();
  return { status: r.status, body: t ? JSON.parse(t) : null };
}
const ids = (list) => list.favorites.map((f) => f.artifact_id);
async function me(h) { return ok(await h.req("GET", "/api/me")).principal; }

before(async () => {
  s = await startServer("favorites", PORT, {
    vars: { MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`, RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000" },
    readyBase: APP,
  });
  [alice, bob] = [await s.loginAt(APP, "alice"), await s.loginAt(APP, "bob")];
  WS = ok(await alice.req("POST", "/api/workspaces", { name: "Favorites team" }), 201).id;
  P.team = ok(await alice.req("POST", "/api/projects", { title: "Team notes", workspace_id: WS }), 201).id;
  P.other = ok(await alice.req("POST", "/api/projects", { title: "Other team notes", workspace_id: WS }), 201).id;
  P.private = ok(await alice.req("POST", "/api/projects", { title: "Alice private" }), 201).id;
  for (const [k, pid, title] of [["a", P.team, "Roadmap"], ["b", P.team, "Meeting notes"], ["c", P.other, "Budget"], ["p", P.private, "Diary"]])
    D[k] = ok(await alice.req("POST", `/api/projects/${pid}/artifacts`, { title, body: `# ${title}\n\nsynthetic` }), 201).artifact_id;
  const inv = ok(await alice.req("POST", `/api/workspaces/${WS}/invites`, { email: "bob@example.test", role: "member" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
});
after(async () => { await s?.stop(); });

test("a person adds, lists and removes favorites; adding again keeps the first time; removing is idempotent", async () => {
  assert.deepEqual(ok(await alice.req("GET", "/api/favorites")), { favorites: [] });
  const a = ok(await alice.req("PUT", `/api/favorites/${P.team}/${D.a}`));
  assert.equal(a.artifact_id, D.a); assert.equal(a.project_id, P.team); assert.equal(a.title, "Roadmap"); assert.equal(a.kind, "markdown");
  assert.equal(a.project_title, "Team notes"); assert.equal(a.revision, 1); assert.equal(a.mime, "text/markdown");
  assert.match(a.web_url, new RegExp(`/a/${D.a}$`)); assert.match(a.preview_url, /\/preview$/);
  await new Promise((r) => setTimeout(r, 15));
  const again = ok(await alice.req("PUT", `/api/favorites/${P.team}/${D.a}`));
  assert.equal(again.favorited_at, a.favorited_at, "a repeated add keeps the original time");
  ok(await alice.req("PUT", `/api/favorites/${P.other}/${D.c}`));
  ok(await alice.req("PUT", `/api/favorites/${P.private}/${D.p}`));
  assert.deepEqual(ids(ok(await alice.req("GET", "/api/favorites"))), [D.p, D.c, D.a], "newest favorited first");
  assert.equal((await alice.req("DELETE", `/api/favorites/${P.other}/${D.c}`)).status, 204);
  assert.equal((await alice.req("DELETE", `/api/favorites/${P.other}/${D.c}`)).status, 204);
  assert.deepEqual(ids(ok(await alice.req("GET", "/api/favorites"))), [D.p, D.a]);
  // The browser API needs the CSRF token like any other change.
  assert.equal((await alice.req("PUT", `/api/favorites/${P.team}/${D.b}`, undefined, { noCsrf: true })).status, 403);
});

test("favorites are per person; nobody can favorite, or learn about, a document they can't read", async () => {
  assert.deepEqual(ok(await bob.req("GET", "/api/favorites")), { favorites: [] }, "Alice's favorites are hers");
  ok(await bob.req("PUT", `/api/favorites/${P.team}/${D.b}`));
  assert.deepEqual(ids(ok(await bob.req("GET", "/api/favorites"))), [D.b]);
  assert.ok(!ids(ok(await alice.req("GET", "/api/favorites"))).includes(D.b));
  // Bob isn't in Alice's private project: same 404 as an unknown document, nothing stored.
  const priv = await bob.req("PUT", `/api/favorites/${P.private}/${D.p}`);
  assert.equal(priv.status, 404); assert.equal(priv.body.error.code, "not_found");
  const unknown = await bob.req("PUT", `/api/favorites/${P.team}/art_doesnotexist`);
  assert.equal(unknown.status, 404); assert.deepEqual(unknown.body, priv.body);
  // A document id paired with the wrong project is not found either.
  assert.equal((await bob.req("PUT", `/api/favorites/${P.other}/${D.b}`)).status, 404);
  assert.equal((await bob.req("PUT", `/api/favorites/${P.team}/bad id`)).status, 400);
});

test("trashing or losing access hides a favorite; restoring access shows it again", async () => {
  ok(await bob.req("PUT", `/api/favorites/${P.other}/${D.c}`));
  const doc = ok(await alice.req("GET", `/api/projects/${P.other}/artifacts/${D.c}`)).artifact;
  ok(await alice.req("PATCH", `/api/projects/${P.other}/artifacts/${D.c}`, { expected_meta_version: doc.meta_version, trashed: true }));
  assert.ok(!ids(ok(await bob.req("GET", "/api/favorites"))).includes(D.c), "trashed documents drop out");
  assert.equal((await bob.req("PUT", `/api/favorites/${P.other}/${D.c}`)).status, 404, "a trashed document can't be favorited");
  const trashed = ok(await alice.req("GET", `/api/projects/${P.other}/artifacts?trashed=1`)).artifacts.find((a) => a.id === D.c);
  ok(await alice.req("PATCH", `/api/projects/${P.other}/artifacts/${D.c}`, { expected_meta_version: trashed.meta_version, trashed: false }));
  assert.ok(ids(ok(await bob.req("GET", "/api/favorites"))).includes(D.c), "untrashing brings it back");
  // Removed from the workspace: Bob's favorites in it are hidden (the rows stay, so rejoining restores them).
  const bobId = (await me(bob)).id;
  ok(await alice.req("DELETE", `/api/workspaces/${WS}/members/${bobId}`));
  assert.deepEqual(ok(await bob.req("GET", "/api/favorites")), { favorites: [] });
  assert.equal((await bob.req("PUT", `/api/favorites/${P.team}/${D.a}`)).status, 404);
  const inv = ok(await alice.req("POST", `/api/workspaces/${WS}/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
  assert.deepEqual(new Set(ids(ok(await bob.req("GET", "/api/favorites")))), new Set([D.b, D.c]));
  // A viewer may favorite (personal, not an edit).
  ok(await bob.req("PUT", `/api/favorites/${P.team}/${D.a}`));
});

test("API keys share their creator's favorites, limited to the key's projects; read-only keys may favorite", async () => {
  const key = ok(await alice.req("POST", "/api/api-keys", { label: "Raycast (synthetic)", lifetime_days: 1, projects: [{ project_id: P.team, access: "read" }] }), 201);
  const list = ok(await v1("GET", "/v1/favorites", key.secret));
  assert.deepEqual(ids(list), [D.a], "only favorites in the key's projects (not Alice's private one)");
  assert.match(list.favorites[0].web_url, /^http:\/\/localhost:/);
  // Read-only key adds; Alice's browser sees it immediately.
  assert.equal(ok(await v1("PUT", `/v1/favorites/${P.team}/${D.b}`, key.secret)).title, "Meeting notes");
  assert.ok(ids(ok(await alice.req("GET", "/api/favorites"))).includes(D.b), "shared with the person's browser");
  // Outside the key's projects: 404 for add; remove is a no-op (Alice's private favorite stays).
  assert.equal((await v1("PUT", `/v1/favorites/${P.private}/${D.p}`, key.secret)).status, 404);
  assert.equal((await v1("DELETE", `/v1/favorites/${P.private}/${D.p}`, key.secret)).status, 204);
  assert.ok(ids(ok(await alice.req("GET", "/api/favorites"))).includes(D.p));
  assert.equal((await v1("DELETE", `/v1/favorites/${P.team}/${D.b}`, key.secret)).status, 204);
  assert.ok(!ids(ok(await alice.req("GET", "/api/favorites"))).includes(D.b));
  assert.equal((await v1("POST", "/v1/favorites", key.secret)).status, 405);
  // A revoked key reaches nothing.
  ok(await alice.req("POST", `/api/api-keys/${key.id}/revoke`, {}));
  assert.equal((await v1("GET", "/v1/favorites", key.secret)).status, 401);
  assert.equal((await fetch(API + "/v1/favorites")).status, 401);
});

test("a key stops seeing favorites as soon as its creator loses the project", async () => {
  const key = ok(await bob.req("POST", "/api/api-keys", { label: "Bob key", lifetime_days: 1, projects: [{ project_id: P.team, access: "read" }] }), 201);
  assert.ok(ids(ok(await v1("GET", "/v1/favorites", key.secret))).includes(D.a));
  const bobId = (await me(bob)).id;
  ok(await alice.req("DELETE", `/api/workspaces/${WS}/members/${bobId}`));
  const r = await v1("GET", "/v1/favorites", key.secret);
  assert.ok(r.status === 401 || (r.status === 200 && r.body.favorites.length === 0), JSON.stringify(r));
});

test("each person keeps at most 500 favorites", async () => {
  const carol = await s.loginAt(APP, "carol");
  const pid = ok(await carol.req("POST", "/api/projects", { title: "Many" }), 201).id;
  const docs = [];
  for (let i = 0; i < 501; i += 1) docs.push(`art_syn${String(i).padStart(4, "0")}`);
  // Synthetic rows straight into D1 are the only practical way to reach the cap; access checks still run per row.
  const { execFileSync } = await import("node:child_process");
  const { ROOT, LOCAL_CONFIG } = await import("./helpers.mjs");
  const carolId = (await me(carol)).id, now = new Date().toISOString();
  const art = (id, n) => `INSERT INTO artifacts (id, project_id, kind, title, folder, tags, head_rev, meta_version, created_at, updated_at) VALUES ('${id}', '${pid}', 'markdown', 'Doc ${n}', '', '[]', 1, 1, '${now}', '${now}');`;
  const fav = (id) => `INSERT INTO favorites (principal_id, project_id, artifact_id, created_at) VALUES ('${carolId}', '${pid}', '${id}', '${now}');`;
  const sqlText = docs.map((id, n) => art(id, n)).join("\n") + "\n" + docs.slice(0, 500).map(fav).join("\n");
  const { writeFileSync } = await import("node:fs");
  const file = `${s.dir}/fav-cap.sql`;
  writeFileSync(file, sqlText);
  execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--file", file],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
  assert.equal(ok(await carol.req("GET", "/api/favorites")).favorites.length, 500);
  const over = await carol.req("PUT", `/api/favorites/${pid}/${docs[500]}`);
  assert.equal(over.status, 409); assert.equal(over.body.error.code, "favorites_limit");
  assert.equal(ok(await carol.req("PUT", `/api/favorites/${pid}/${docs[0]}`)).artifact_id, docs[0], "re-adding an existing favorite is fine at the cap");
  assert.equal((await carol.req("DELETE", `/api/favorites/${pid}/${docs[0]}`)).status, 204);
  ok(await carol.req("PUT", `/api/favorites/${pid}/${docs[500]}`));
});

test("Home: favorites saved in this browser move to the server once, then follow the person to a new browser", { skip: !haveChrome && "Chrome/puppeteer not installed" }, async () => {
  const puppeteer = require(PUPPETEER);
  const dave = await s.loginAt(APP, "dave");
  const pid = ok(await dave.req("POST", "/api/projects", { title: "Dave notes" }), 201).id;
  const doc1 = ok(await dave.req("POST", `/api/projects/${pid}/artifacts`, { title: "Kept from this browser", body: "# one" }), 201).artifact_id;
  const doc2 = ok(await dave.req("POST", `/api/projects/${pid}/artifacts`, { title: "Starred on Home", body: "# two" }), 201).artifact_id;
  const daveId = (await me(dave)).id;
  const signIn = async (page) => {
    await page.goto(APP + "/");
    await page.evaluate(async (passphrase) => fetch("/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase, user: "dave" }) }), s.passphrase());
  };
  const b1 = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  try {
    const page = await b1.newPage();
    await signIn(page);
    // A favorite from before the server kept them (plus one for a document that no longer exists).
    await page.evaluate((uid, pid, aid) => localStorage.setItem("al:home:" + encodeURIComponent(uid), JSON.stringify({ favorites: [{ pid, aid }, { pid, aid: "art_gone" }], tab: "favorites", sort: "newest", type: "all" })), daveId, pid, doc1);
    await page.goto(APP + "/#/"); await page.reload();
    await page.waitForFunction(() => document.body.innerText.includes("Kept from this browser"));
    assert.deepEqual(ids(ok(await dave.req("GET", "/api/favorites"))), [doc1], "moved to the server; the unknown one was dropped");
    const stored = await page.evaluate((uid) => JSON.parse(localStorage.getItem("al:home:" + encodeURIComponent(uid))), daveId);
    assert.deepEqual(stored.favorites, [], "the local copy is gone");
    assert.equal(stored.tab, "favorites", "view preferences stay in the browser");
    // Star another from Recently edited.
    await page.click("button[aria-pressed='false']:not(.favorite)"); // "Recently edited"
    await page.waitForSelector(`li[data-artifact-id="${doc2}"] button.favorite`);
    await page.click(`li[data-artifact-id="${doc2}"] button.favorite`);
    await page.waitForFunction((aid) => document.querySelector(`li[data-artifact-id="${aid}"] button.favorite`)?.getAttribute("aria-pressed") === "true", {}, doc2);
    for (let i = 0; i < 50 && ids(ok(await dave.req("GET", "/api/favorites"))).length < 2; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(new Set(ids(ok(await dave.req("GET", "/api/favorites")))), new Set([doc1, doc2]));
  } finally { await b1.close(); }
  // A fresh browser profile (another device): the favorites are there.
  const b2 = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  try {
    const page = await b2.newPage();
    await signIn(page);
    await page.goto(APP + "/#/"); await page.reload();
    await page.waitForFunction(() => [...document.querySelectorAll(".tabs button")].some((b) => b.textContent === "Favorites"));
    await page.evaluate(() => [...document.querySelectorAll(".tabs button")].find((b) => b.textContent === "Favorites").click());
    await page.waitForFunction(() => document.body.innerText.includes("Kept from this browser") && document.body.innerText.includes("Starred on Home"));
    const pressed = await page.$$eval("li button.favorite", (bs) => bs.map((b) => b.getAttribute("aria-pressed")));
    assert.deepEqual(pressed, ["true", "true"]);
  } finally { await b2.close(); }
});

test("a star toggled while the favorites list is still loading is kept (an older list doesn't undo it)", { skip: !haveChrome && "Chrome/puppeteer not installed" }, async () => {
  const puppeteer = require(PUPPETEER);
  const erin = await s.loginAt(APP, "erin");
  const pid = ok(await erin.req("POST", "/api/projects", { title: "Erin notes" }), 201).id;
  const doc = ok(await erin.req("POST", `/api/projects/${pid}/artifacts`, { title: "Starred mid-load", body: "# x" }), 201).artifact_id;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  try {
    const page = await browser.newPage();
    await page.goto(APP + "/");
    await page.evaluate(async (passphrase) => fetch("/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase, user: "erin" }) }), s.passphrase());
    // The first GET /api/favorites read the list before the star: answer it, late, with that older (empty) snapshot.
    await page.setRequestInterception(true);
    let release, held = 0;
    const gate = new Promise((r) => { release = r; });
    page.on("request", async (req) => {
      if (req.method() === "GET" && new URL(req.url()).pathname === "/api/favorites" && held++ === 0) {
        await gate;
        return req.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ favorites: [] }) });
      }
      req.continue();
    });
    await page.goto(`${APP}/#/p/${pid}/a/${doc}`); await page.reload();
    await page.waitForSelector("button.favorite");
    await page.click("button.favorite");
    for (let i = 0; i < 50 && ids(ok(await erin.req("GET", "/api/favorites"))).length < 1; i += 1) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(ids(ok(await erin.req("GET", "/api/favorites"))), [doc], "the PUT went through");
    const heldAnswered = page.waitForResponse((res) => res.request().method() === "GET" && new URL(res.url()).pathname === "/api/favorites");
    release();
    await heldAnswered;
    await new Promise((r) => setTimeout(r, 500)); // the app applies the list (or reads it again)
    assert.equal(await page.$eval("button.favorite", (b) => b.getAttribute("aria-pressed")), "true", "the held, older list didn't undo the star");
  } finally { await browser.close(); }
});
