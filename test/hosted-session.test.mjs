// Hosted sign-in lifetime (build-session-fixes.mjs): real Chrome on a non-loopback hostname, in front of the real
// local Worker through a stand-in for Cloudflare Access. The stand-in signs an owner Access JWT onto every
// request (RS256, local JWKS) or, when "Access has expired", answers API requests that carry
// X-Requested-With with 401 and page loads with its own sign-in page, as Access does. It also strips the
// cookie Secure flag because this test runs on plain HTTP (in production Access/Cloudflare terminates HTTPS).
// Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { generateKeyPairSync, createSign, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { startServer, ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { SERVER_PORTS, AUX_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const skip = !haveChrome && "Chrome not installed";

const TEAM = "test-team.cloudflareaccess.com", AUD = "test-aud-" + randomBytes(4).toString("hex"), OWNER = "owner@example.invalid";
const WORKER_PORT = SERVER_PORTS["hosted-session"], JWKS_PORT = AUX_PORTS.hostedSessionJwks, ACCESS_PORT = AUX_PORTS.hostedSessionAccess;
const HOST = "library.test", APP = `http://${HOST}:${ACCESS_PORT}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function jwt(claims) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: `https://${TEAM}`, aud: [AUD], iat: now, nbf: now - 5, exp: now + 600, ...claims };
  const head = b64u({ alg: "RS256", kid: "k1", typ: "JWT" }) + "." + b64u(body);
  return head + "." + createSign("RSA-SHA256").update(head).sign(privateKey).toString("base64url");
}

let jwks, access, s, browser, page;
// unreachable: every connection is dropped, like a phone with no signal that still thinks it is online.
// hold: a path whose requests wait until release() is called (held counts them), for a forced order of events.
const accessState = { expired: false, unreachable: false, sub: "user-owner-1", xhr401: 0, logoutDelayMs: 0, delayMs: {}, hold: null, held: 0, release: null };
// Stop holding and forward what was held, once (safe to call again).
function releaseHeld() { const go = accessState.release; accessState.hold = null; accessState.release = null; go?.(); }
const SIGNIN_TITLE = "Stand-in Cloudflare Access sign-in";

function startAccess() {
  return createServer((req, res) => {
    if (accessState.unreachable) { req.socket.destroy(); return; }
    if (accessState.expired) {
      if ((req.headers["x-requested-with"] || "").toLowerCase() === "xmlhttprequest") { accessState.xhr401++; res.writeHead(401); return res.end(); }
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<!doctype html><title>${SIGNIN_TITLE}</title><h1>${SIGNIN_TITLE}</h1>`);
    }
    const headers = { ...req.headers, "cf-access-jwt-assertion": jwt({ sub: accessState.sub, email: OWNER }) };
    if (accessState.hold === req.url) { accessState.held++; const prev = accessState.release; accessState.release = () => { prev?.(); forward(req, res, headers); }; return; }
    const delay = req.url === "/api/logout" ? accessState.logoutDelayMs : (accessState.delayMs[req.url] ?? 0);
    setTimeout(() => forward(req, res, headers), delay);
  }).listen(ACCESS_PORT, "127.0.0.1");
}
function forward(req, res, headers) {
  {
    const up = httpRequest({ host: "127.0.0.1", port: WORKER_PORT, method: req.method, path: req.url, headers }, (r) => {
      const h = { ...r.headers };
      if (h["set-cookie"]) h["set-cookie"] = h["set-cookie"].map((c) => c.replace(/; Secure/i, ""));
      res.writeHead(r.statusCode, h); r.pipe(res);
    });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  }
}
const d1 = (sql) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--json", "--command", sql], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] }).toString())[0].results;
const endAppSessions = () => d1("UPDATE sessions SET expires_at = 0");
const liveSessions = () => d1(`SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ${Date.now()}`)[0].n;
async function openHome() {
  accessState.expired = false;
  await page.goto("about:blank"); // a hash-only goto would not reload the page
  await page.goto(APP + "/#/");
  await page.waitForSelector("#nav a");
  await page.evaluate(() => { window.__sameDocument = true; });
}

before(async () => {
  jwks = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
  }).listen(JWKS_PORT, "127.0.0.1");
  s = await startServer("hosted-session", WORKER_PORT, {
    vars: { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER, ACCESS_CERTS_URL: `http://127.0.0.1:${JWKS_PORT}/certs`,
      RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000" },
    readyHeaders: { "cf-access-jwt-assertion": "x" },
  });
  access = startAccess();
  if (!haveChrome) return;
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true,
    // Treat the plain-HTTP test host as secure so the service worker (cached shell) runs, as it does in production.
    args: ["--no-first-run", `--host-resolver-rules=MAP ${HOST} 127.0.0.1`, `--unsafely-treat-insecure-origin-as-secure=${APP}`] });
  page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900 });
});
after(async () => { await browser?.close(); access?.close(); await s?.stop(); jwks?.close(); });

test("server: Access sign-in gives a 30-day app session", async () => {
  const r = await fetch(`http://127.0.0.1:${ACCESS_PORT}/auth/access-login`, { method: "POST", headers: { host: `${HOST}:${ACCESS_PORT}` } });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(r.headers.get("set-cookie"), /al_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);
  const exp = d1("SELECT MAX(expires_at) AS e FROM sessions")[0].e;
  assert.ok(Math.abs(exp - (Date.now() + 30 * 864e5)) < 120000, "session row expires in 30 days");
});

test("hosted boot signs in through Access, never with the loopback passphrase form", { skip }, async () => {
  await openHome();
  assert.equal(await page.$('input[name="passphrase"]'), null);
});

test("single-owner installation behind Access: no Workspaces section, and the API refuses shared workspaces", { skip }, async () => {
  await openHome();
  assert.deepEqual(await page.$$eval("#nav a", (as) => as.map((a) => a.dataset.nav)), ["home", "projects", "connections", "settings"]);
  const r = await page.evaluate(async () => {
    const me = await (await fetch("/api/me")).json();
    const c = await fetch("/api/workspaces", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": me.csrf }, body: JSON.stringify({ name: "Team" }) });
    return { multi: me.multi_user, status: c.status, code: (await c.json()).error.code };
  });
  assert.deepEqual(r, { multi: false, status: 403, code: "single_user" });
});

test("app session ended, Access still signed in: requests renew it in place (no reload, no sign-in screen)", { skip }, async () => {
  await openHome();
  endAppSessions();
  assert.equal(liveSessions(), 0);
  // The projects page renders its New project button before its API read finishes. Wait for the actual renewal,
  // not that optimistic DOM, before asserting the server-side session exists.
  const renewed = page.waitForResponse((r) => new URL(r.url()).pathname === "/auth/access-login" && r.request().method() === "POST" && r.status() === 200);
  await page.evaluate(() => { location.hash = "#/projects"; });
  await renewed;
  await page.waitForFunction(() => /New project/.test(document.body.innerText));
  assert.equal(await page.evaluate(() => window.__sameDocument), true, "same page, not reloaded");
  assert.equal(await page.$('input[name="passphrase"]'), null);
  assert.equal(liveSessions(), 1, "a fresh session was issued");
});

test("a write after the app session ended is renewed and retried once with the new CSRF token", { skip }, async () => {
  await openHome();
  await page.evaluate(() => { location.hash = "#/projects"; });
  // Wait for the page's own reads to finish, not the New project button it draws first: a read still on its way
  // through the Access stand-in (this process, which endAppSessions blocks) would arrive after the session ended, get
  // 401 and start a renewal before the write below, which is the next test's case, not this one's.
  await page.waitForFunction(() => { const l = document.querySelector('ul[aria-label="Projects"]'); return l && !l.hasAttribute("aria-busy") && /New project/.test(document.body.innerText); });
  endAppSessions();
  const before = d1("SELECT COUNT(*) AS n FROM projects")[0].n;
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /New project/.test(b.textContent)).click());
  await page.type('input[placeholder="Project name"]', "Renewed write");
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project").click());
  await page.waitForFunction(() => /Renewed write/.test(document.body.innerText));
  assert.equal(d1("SELECT COUNT(*) AS n FROM projects")[0].n, before + 1, "created exactly once");
  assert.equal(await page.evaluate(() => window.__sameDocument), true);
});

test("a write sent while a renewal is still reading the new CSRF token waits for it (no 403 csrf)", { skip }, async () => {
  await openHome();
  await page.evaluate(() => { location.hash = "#/projects"; });
  // Wait for the list load itself to finish (doneLoading drops aria-busy), not the optimistic New project button.
  await page.waitForFunction(() => { const l = document.querySelector('ul[aria-label="Projects"]'); return l && !l.hasAttribute("aria-busy"); });
  const before = d1("SELECT COUNT(*) AS n FROM projects")[0].n;
  endAppSessions(); // d1 blocks Node: both calls stay outside the delay window
  // Forced order: the reload's 401 starts a renewal; access-login sets the new cookie at once; /api/me (which gives the
  // new CSRF token) is held by the stand-in until the write has been submitted, then released.
  accessState.hold = "/api/me"; accessState.held = 0; accessState.release = null;
  let writes = 0;
  const countWrite = (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/projects") writes++; };
  page.on("request", countWrite);
  try {
    const renewed = page.waitForResponse((r) => new URL(r.url()).pathname === "/auth/access-login" && r.request().method() === "POST" && r.status() === 200);
    await page.evaluate(() => { location.hash = "#/projects?reload=1"; });
    await renewed;
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /New project/.test(b.textContent)).click());
    await page.type('input[placeholder="Project name"]', "Write during renewal");
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Create project").click());
    // The submit happened inside the gap: the renewal's /api/me is still held. Give a write that doesn't wait time to
    // go out (it would be answered 403 csrf at once), then let the renewal finish.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(accessState.held, 1, "the renewal's /api/me was still held when the form was submitted");
    assert.equal(writes, 0, "the write waited for the renewal instead of going out with the old token");
    releaseHeld();
    await page.waitForFunction(() => /Write during renewal|CSRF/.test(document.body.innerText), { timeout: 10000 });
  } finally { page.off("request", countWrite); releaseHeld(); }
  assert.equal(writes, 1, "sent once, after the renewal");
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /CSRF/, "the write was not sent with the old token");
  assert.equal(d1("SELECT COUNT(*) AS n FROM projects")[0].n, before + 1, "created exactly once");
  assert.equal(await page.evaluate(() => window.__sameDocument), true);
});

test("Access itself expired: the app reloads into Access sign-in instead of a dead login form", { skip }, async () => {
  await openHome();
  await page.evaluate(() => sessionStorage.removeItem("al:signin-reload"));
  endAppSessions();
  accessState.expired = true; accessState.xhr401 = 0;
  await page.evaluate(() => { location.hash = "#/projects"; });
  await page.waitForFunction((t) => document.title === t, {}, SIGNIN_TITLE);
  assert.ok(accessState.xhr401 >= 1, "API requests got Access's 401, not a redirect");
});

test("a second expiry within a minute shows a hosted Sign in button (no reload loop, no passphrase form)", { skip }, async () => {
  await openHome(); // the reload stamp from the previous test is still recent
  endAppSessions();
  accessState.expired = true;
  await page.evaluate(() => { location.hash = "#/projects"; });
  await page.waitForFunction(() => /Sign in with your Cloudflare Access account/.test(document.body.innerText));
  assert.equal(await page.evaluate(() => window.__sameDocument), true);
  assert.equal(await page.$('input[name="passphrase"]'), null);
  accessState.expired = false;
  await Promise.all([page.waitForNavigation(), page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Sign in").click())]);
  await page.waitForSelector("#nav a");
});

test("sign-out during a session renewal leaves no live session behind", { skip }, async () => {
  await openHome();
  endAppSessions();
  // Start a request that triggers renewal, then sign out at once while the renewal is in flight.
  await page.evaluate(() => { location.hash = "#/projects"; });
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Sign out/.test(b.textContent))?.click());
  await page.waitForFunction(() => /Signed out/.test(document.body.innerText), { timeout: 20000 });
  assert.equal(liveSessions(), 0, "no session survives sign-out");
});

test("sign-out with an expired session and a request in flight finishes clearing local data (no reload)", { skip }, async () => {
  await openHome();
  await page.evaluate(() => { sessionStorage.removeItem("al:signin-reload"); localStorage.setItem("al:draft:" + "x:p:a", "{}"); });
  endAppSessions();
  accessState.logoutDelayMs = 1500; // the in-flight request's 401 arrives while logout() is still waiting
  try {
    await page.evaluate(() => {
      [...document.querySelectorAll("button")].find((b) => /Sign out/.test(b.textContent)).click();
      location.hash = "#/projects";
    });
    await page.waitForFunction(() => /Signed out/.test(document.body.innerText), { timeout: 20000 });
  } finally { accessState.logoutDelayMs = 0; }
  assert.equal(await page.evaluate(() => window.__sameDocument), true, "no reload cut sign-out short");
  assert.equal(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("al:draft:")).length), 0, "drafts cleared");
  assert.equal(liveSessions(), 0);
});

test("sign-out while a renewal is in flight and a second request's 401 arrives revokes the renewed session", { skip }, async () => {
  await openHome();
  endAppSessions();
  // Forced order: /api/projects answers 401 at once and starts a renewal; Sign out is clicked while the renewal's
  // access-login is held; /api/workspaces' 401 then arrives (signing out: no renewal, the page drops its CSRF token);
  // only then does access-login reach the Worker and set a new session cookie.
  accessState.delayMs = { "/api/workspaces": 1500, "/auth/access-login": 3000 };
  const logoutStatuses = [];
  const onLogout = (r) => { if (new URL(r.url()).pathname === "/api/logout") logoutStatuses.push(r.status()); };
  page.on("response", onLogout);
  try {
    const renewal = page.waitForRequest((r) => new URL(r.url()).pathname === "/auth/access-login");
    await page.evaluate(() => { location.hash = "#/projects"; });
    await renewal;
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Sign out/.test(b.textContent)).click());
    await page.waitForFunction(() => /Signed out/.test(document.body.innerText), { timeout: 20000 });
  } finally { accessState.delayMs = {}; page.off("response", onLogout); }
  assert.equal(await page.evaluate(() => window.__sameDocument), true, "no reload");
  assert.equal(liveSessions(), 0, "no session survives sign-out");
  assert.deepEqual(logoutStatuses, [403, 200], "the stale-token order was reproduced and sign-out was sent again");
});

test("sign-out after another tab renewed the session (this page's CSRF token is stale) revokes it", { skip }, async () => {
  await openHome();
  // Another tab of the same browser signs in again: the shared cookie now names a session this page has no token for.
  assert.equal(await page.evaluate(async () => (await fetch("/auth/access-login", { method: "POST", headers: { "x-requested-with": "XMLHttpRequest" } })).status), 200);
  const before = liveSessions();
  assert.ok(before >= 2, "this page's session and the other tab's are live");
  const logoutStatuses = [];
  const onLogout = (r) => { if (new URL(r.url()).pathname === "/api/logout") logoutStatuses.push(r.status()); };
  page.on("response", onLogout);
  try {
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Sign out/.test(b.textContent)).click());
    await page.waitForFunction(() => /Signed out/.test(document.body.innerText), { timeout: 20000 });
  } finally { page.off("response", onLogout); }
  // Sign-out ends only the session the cookie names (the other tab's). The page's earlier session is no longer named
  // by any cookie in this browser (the renewal replaced it), so it stays live in the table until it expires.
  assert.equal(liveSessions(), before - 1, "the session the cookie named was revoked");
  assert.equal(await page.evaluate(async () => (await fetch("/api/me", { headers: { "x-requested-with": "XMLHttpRequest" } })).status), 401, "this browser is signed out");
  assert.deepEqual(logoutStatuses, [403, 200], "sign-out was refused for the stale token and sent again");
});

test("cached shell with saved copies: Access expired opens the copies with a sign-in link that reaches Access", { skip }, async () => {
  await openHome();
  // The app registers its worker on https (and loopback) only; this plain-HTTP test host registers it directly.
  await page.evaluate(async () => { await navigator.serviceWorker.register("/sw.js", { scope: "/" }); await navigator.serviceWorker.ready; });
  await openHome();
  const pid = "offline-trip";
  const r = await page.evaluate(async (p) => {
    const csrf = (await (await fetch("/api/me", { headers: { "x-requested-with": "XMLHttpRequest" } })).json()).csrf;
    const post = (u, b) => fetch(u, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf, "idempotency-key": "off-" + Math.random() }, body: JSON.stringify(b) });
    await post("/api/projects", { id: p, title: "Offline trip" });
    return (await fetch("/api/projects/" + p + "/artifacts", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf, "idempotency-key": "off-" + Date.now() }, body: JSON.stringify({ title: "Saved note", body: "# Saved\n\nReadable offline.\n" }) })).json();
  }, pid);
  await page.goto(APP + "/#/p/" + pid + "/a/" + r.artifact_id); await page.waitForFunction(() => /Readable offline/.test(document.body.innerText));
  await page.click('button[aria-label="Make available offline"]');
  await page.waitForFunction(() => /Available offline/.test(document.body.innerText));
  await page.evaluate(() => sessionStorage.removeItem("al:signin-reload"));
  endAppSessions();
  accessState.expired = true;
  try {
    await page.goto("about:blank");
    const nav = await page.goto(APP + "/");
    assert.equal(nav.fromServiceWorker(), true, "the shell came from the cache");
    await page.waitForFunction(() => /Saved note/.test(document.body.innerText) && /Sign in to open the live library/.test(document.body.innerText), { timeout: 10000 });
    assert.notEqual(await page.title(), SIGNIN_TITLE, "no navigation away from the saved copies");
    await Promise.all([page.waitForNavigation(), page.evaluate(() => [...document.querySelectorAll("a")].find((a) => a.textContent === "Sign in to open the live library").click())]);
    assert.equal(await page.title(), SIGNIN_TITLE, "the sign-in link reaches Access, not the cached shell");
  } finally { accessState.expired = false; }
  // The background shell refresh ran while Access was signed out: its sign-in page must not have replaced the
  // cached shell, so the next launch is still the app.
  await page.goto(APP + "/#/"); await page.waitForSelector("#nav a");
  assert.notEqual(await page.title(), SIGNIN_TITLE);
});

test("cached shell, unreachable network, nothing saved: the offline page, never the Sign in screen", { skip }, async () => {
  await openHome();
  await page.evaluate(async () => { await navigator.serviceWorker.register("/sw.js", { scope: "/" }); await navigator.serviceWorker.ready; });
  await openHome();
  await page.evaluate(async () => { await new Promise((res) => { const r = indexedDB.open("al-offline", 1); r.onsuccess = () => { const d = r.result; const t = d.transaction(["items", "projects"], "readwrite"); t.objectStore("items").clear(); t.objectStore("projects").clear(); t.oncomplete = () => res(); }; }); });
  await page.evaluate(() => sessionStorage.removeItem("al:signin-reload"));
  accessState.unreachable = true;
  try {
    await page.goto("about:blank");
    const nav = await page.goto(APP + "/?source=pwa");
    assert.equal(nav.fromServiceWorker(), true, "the shell came from the cache");
    assert.equal(await page.evaluate(() => navigator.onLine), true, "the browser still thinks it is online");
    await page.waitForFunction(() => /Nothing is saved on this device yet/.test(document.body.innerText), { timeout: 15000 });
    const text = await page.evaluate(() => document.body.innerText);
    assert.match(text, /Offline: showing copies saved on this device/);
    assert.doesNotMatch(text, /Sign in with your Cloudflare Access account/);
    assert.notEqual(await page.title(), SIGNIN_TITLE);
  } finally { accessState.unreachable = false; }
  // Back online: the next launch opens the live library as before.
  await openHome();
});

test("server: a new Access user ID for the owner email keeps the same owner account and library", async () => {
  const humans = () => d1("SELECT id FROM principals WHERE kind = 'human'");
  const [owner] = humans();
  assert.ok(owner, "owner exists from earlier sign-ins");
  accessState.sub = "user-owner-reissued";
  try {
    const r = await fetch(`http://127.0.0.1:${ACCESS_PORT}/auth/access-login`, { method: "POST" });
    assert.equal(r.status, 200, await r.clone().text());
    const cookie = r.headers.get("set-cookie").split(";")[0];
    const me = await (await fetch(`http://127.0.0.1:${ACCESS_PORT}/api/me`, { headers: { cookie } })).json();
    assert.equal(me.principal.id, owner.id);
    assert.deepEqual(humans(), [owner], "no second owner account");
    const projects = await (await fetch(`http://127.0.0.1:${ACCESS_PORT}/api/projects`, { headers: { cookie } })).json();
    assert.ok(projects.projects.some((p) => p.title === "Renewed write") || !haveChrome, "existing library is visible");
  } finally { accessState.sub = "user-owner-1"; }
});
