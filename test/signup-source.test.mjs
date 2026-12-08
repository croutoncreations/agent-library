// Sign-up sources (docs/architecture.md#sign-up-source): when a first sign-in creates an account, core stores where it
// came from in signup_sources (method, surface, assistant client, invitation, UTM tags, referring host, first route) and
// calls lifecycle.accountCreated once. Real local runtime (wrangler dev) on the self-host Worker with a stand-in OIDC
// provider on loopback, plus a fixture hook that logs its payload (test/fixtures/signup-source-worker.js), and real
// Chrome for the browser's first-touch capture. Synthetic people and data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, createSign, createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startServer, ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { SERVER_PORTS, OIDC_OFFSET } from "./ports.mjs";
import { browser, consentGet } from "./fixtures/app-connect-harness.mjs";
import { buildWorker } from "../scripts/build.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const PORT = SERVER_PORTS["signup-source"], IDP_PORT = PORT + OIDC_OFFSET;
const APP = `http://localhost:${PORT}`, MCP = `http://127.0.0.1:${PORT}`, IDP = `http://127.0.0.1:${IDP_PORT}`;
const CLIENT = "synthapp", SECRET = "synth-" + randomBytes(10).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const b64u = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest("base64url");
let next = null;
const codes = new Map();
let idp, s, chrome;

function idToken(claims) {
  const h = b64u(JSON.stringify({ alg: "ES256", kid: "ec1", typ: "JWT" })) + "." + b64u(JSON.stringify(claims));
  return h + "." + createSign("SHA256").update(h).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--json", "--command", q], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }).toString())[0].results;
const sourceOf = (email) => sql(`SELECT s.* FROM signup_sources s JOIN principals p ON p.id = s.principal_id WHERE p.email = '${email}'`);
/** The accountCreated payloads the fixture logged for this address. */
// The harness appends to the server log across runs: read only what this run wrote.
let logStart = 0;
const hookCalls = (email) => readFileSync(s.logPath, "utf8").slice(logStart).split("\n").filter((l) => l.includes("synthetic_account_created "))
  .map((l) => JSON.parse(l.slice(l.indexOf("synthetic_account_created ") + 26))).filter((a) => a.email === email);
async function waitForHook(email, n = 1) {
  for (let i = 0; i < 60 && hookCalls(email).length < n; i++) await new Promise((r) => setTimeout(r, 50));
  return hookCalls(email);
}

before(async () => {
  idp = createServer(async (req, res) => {
    const u = new URL(req.url, IDP);
    const send = (st, b) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (u.pathname === "/jwks") return send(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "ec1", alg: "ES256", use: "sig" }] });
    if (u.pathname === "/authorize") {
      const q = Object.fromEntries(u.searchParams);
      const code = "c" + randomBytes(12).toString("hex");
      codes.set(code, { ...q, who: next });
      res.writeHead(302, { location: `${q.redirect_uri}?code=${code}&state=${encodeURIComponent(q.state)}` }); return res.end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      let body = ""; for await (const c of req) body += c;
      const p = Object.fromEntries(new URLSearchParams(body));
      const c = codes.get(p.code); codes.delete(p.code);
      if (!c || s256(p.code_verifier ?? "") !== c.code_challenge) return send(400, { error: "invalid_grant" });
      const now = Math.floor(Date.now() / 1000);
      return send(200, { access_token: "synthetic", id_token: idToken({ iss: IDP, aud: CLIENT, iat: now, exp: now + 300, nonce: c.nonce, ...c.who }) });
    }
    send(404, {});
  }).listen(IDP_PORT, "127.0.0.1");
  const worker = join(ROOT, "tmp", "test-worker-signup-source", "index.js");
  await buildWorker({ entry: join(ROOT, "test/fixtures/signup-source-worker.js"), outfile: worker });
  s = await startServer("signup-source", PORT, { worker, readyBase: APP, vars: {
    MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`,
    OIDC_ISSUER: IDP, OIDC_CLIENT_ID: CLIENT, OIDC_CLIENT_SECRET: SECRET,
    OIDC_AUTHORIZATION_URL: `${IDP}/authorize`, OIDC_TOKEN_URL: `${IDP}/token`, OIDC_JWKS_URL: `${IDP}/jwks`,
    SIGNUP_ALLOWLIST: "@example.test", RATE_SIGNIN_PER_MIN: "1000",
    RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000", OAUTH_RATE_MULTIPLIER: "100" } });
  logStart = readFileSync(s.logPath, "utf8").length;
  if (haveChrome) chrome = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await chrome?.close(); await s?.stop(); idp?.close(); });

/** Browser sign-in through /auth/signin with optional query params (src, next); returns { b, res, me }. */
async function signIn(who, params = {}) {
  next = who;
  const b = browser();
  const q = new URLSearchParams(params).toString();
  let r = await b.go(`${APP}/auth/signin${q ? "?" + q : ""}`);
  assert.equal(r.status, 302);
  r = await b.go((await fetch(r.headers.get("location"), { redirect: "manual" })).headers.get("location"));
  assert.equal(r.status, 302, "signed in");
  const me = await (await b.go(`${APP}/api/me`)).json();
  return { b, res: r, me };
}

test("app sign-up: the account's source (campaign tags, referring host, first route) is stored and the hook runs once", async () => {
  const src = JSON.stringify({ utm_source: "newsletter", utm_medium: "email", utm_campaign: "agent-artifact-sprawl", ref: "news.example.com", landing: "#/signup" });
  await signIn({ sub: "u-ada", email: "ada@example.test", email_verified: true }, { src });
  const [row] = sourceOf("ada@example.test");
  assert.deepEqual({ ...row, principal_id: undefined, created_at: undefined }, { principal_id: undefined, created_at: undefined,
    method: null, surface: "app", client_name: null, client_host: null, invited: 0,
    utm_source: "newsletter", utm_medium: "email", utm_campaign: "agent-artifact-sprawl", utm_term: null, utm_content: null,
    referrer_host: "news.example.com", landing_path: "#/signup" });
  const calls = await waitForHook("ada@example.test");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].principal_id, row.principal_id);
  assert.equal(calls[0].utm_campaign, "agent-artifact-sprawl");
  assert.equal(calls[0].surface, "app");
  assert.equal(calls[0].stored, true);
  // Signing in again, with other tags, changes nothing and doesn't call the hook again.
  await signIn({ sub: "u-ada", email: "ada@example.test", email_verified: true }, { src: JSON.stringify({ utm_source: "twitter" }) });
  assert.equal(sourceOf("ada@example.test")[0].utm_source, "newsletter");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(hookCalls("ada@example.test").length, 1);
});

test("no source: the row is still written (surface only)", async () => {
  await signIn({ sub: "u-bo", email: "bo@example.test", email_verified: true });
  const [row] = sourceOf("bo@example.test");
  assert.equal(row.surface, "app");
  assert.equal(row.utm_source, null); assert.equal(row.referrer_host, null);
  assert.equal((await waitForHook("bo@example.test")).length, 1);
});

test("untrusted src is bounded: no URLs, paths or markup survive; junk is ignored; sign-in never fails because of it", async () => {
  const src = JSON.stringify({ utm_source: "<script>alert(1)</script>", utm_campaign: "x".repeat(300), utm_medium: 42,
    utm_term: "https://evil.example/login", utm_content: "javascript:alert(1) //evil.example",
    ref: "https://evil.example/path?q=1", landing: "#/p/prj_secret/a/art_secret", extra: "ignored" });
  await signIn({ sub: "u-cy", email: "cy@example.test", email_verified: true }, { src });
  const [row] = sourceOf("cy@example.test");
  assert.doesNotMatch(row.utm_source, /[<>()]/);
  for (const v of [row.utm_term, row.utm_content]) assert.doesNotMatch(v, /:|\/\//, `no URL survives: ${v}`);
  assert.equal(row.utm_campaign.length, 80);
  assert.equal(row.utm_medium, null, "non-string values are dropped");
  assert.equal(row.referrer_host, null, "a URL is not a host");
  assert.equal(row.landing_path, null, "a document route is never kept");
  for (const bad of ["not json", "[1,2]", "x".repeat(700)]) {
    const who = "dd" + randomBytes(3).toString("hex");
    await signIn({ sub: "u-" + who, email: `${who}@example.test`, email_verified: true }, { src: bad });
    assert.equal(sourceOf(`${who}@example.test`)[0].utm_source, null);
  }
});

test("invited sign-up is flagged as invited", async () => {
  const ada = await signIn({ sub: "u-ada", email: "ada@example.test", email_verified: true });
  const post = (path, body) => ada.b.go(`${APP}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": ada.me.csrf, "idempotency-key": "k-" + randomBytes(6).toString("hex") }, body: JSON.stringify(body) });
  const ws = await (await post("/api/workspaces", { name: "Ada's team" })).json();
  await post(`/api/workspaces/${ws.id}/invites`, { email: "eve@example.test", role: "member" });
  await signIn({ sub: "u-eve", email: "eve@example.test", email_verified: true });
  assert.equal(sourceOf("eve@example.test")[0].invited, 1);
});

test("assistant sign-up: an account created on the connect page records the assistant's name and return host", async () => {
  next = { sub: "u-fay", email: "fay@example.test", email_verified: true };
  const reg = await (await fetch(`${MCP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic Assistant", redirect_uris: ["https://assistant.example.com/cb"], token_endpoint_auth_method: "none" }) })).json();
  const b = browser();
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://assistant.example.com/cb", scope: "agentlib:read", state: "st1",
    resource: `${MCP}/mcp`, code_challenge: s256(b64u(randomBytes(32))), code_challenge_method: "S256" });
  let r = await consentGet(b, `${MCP}/authorize?${q}`);
  const page = await r.text();
  const handle = page.match(/name="handle" value="([^"]+)"/)[1];
  // An unverified app's consent page asks to continue past the warning first.
  if (/name="step" value="risk"/.test(page)) r = await b.go(`${MCP}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, step: "risk", decision: "approve" }).toString() });
  r = await b.go(`${MCP}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, step: "signin", decision: "approve" }).toString() });
  r = await b.go((await fetch(r.headers.get("location"), { redirect: "manual" })).headers.get("location"));
  assert.equal(r.status, 200, (await r.text()).slice(0, 300));
  const [row] = sourceOf("fay@example.test");
  assert.equal(row.surface, "assistant");
  assert.equal(row.client_name, "Synthetic Assistant");
  assert.equal(row.client_host, "assistant.example.com");
  const [call] = await waitForHook("fay@example.test");
  assert.equal(call.client_name, "Synthetic Assistant");
});

test("Chrome: the app keeps the arrival's campaign tags and referring host for the visit, cleans the address bar, and sends them with sign-in", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 60000 }, async () => {
  const ctx = await chrome.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  // Arrive from another site with campaign tags (a link on a referring page, so document.referrer is that page).
  await page.setRequestInterception(true);
  page.on("request", (req) => req.url().startsWith("http://referrer.example.test/") ? req.respond({ status: 200, contentType: "text/html",
    headers: { "referrer-policy": "strict-origin-when-cross-origin" },
    body: `<a id="go" href="${APP}/?utm_source=launch-post&utm_medium=social&utm_campaign=hosted-launch#/signup">Agent Library</a>` }) : req.continue());
  await page.goto("http://referrer.example.test/post");
  await Promise.all([page.waitForNavigation(), page.click("#go")]);
  await page.waitForSelector(".card.signin");
  const kept = JSON.parse(await page.evaluate(() => sessionStorage.getItem("al:signup-src")));
  assert.deepEqual(kept, { utm_source: "launch-post", utm_medium: "social", utm_campaign: "hosted-launch", ref: "referrer.example.test", landing: "#/signup" });
  assert.equal(new URL(page.url()).search, "", "the tags are removed from the address bar");
  // Moving around the app keeps the first touch; the sign-in link carries it.
  await page.evaluate(() => { location.hash = "#/"; });
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Sign in to Agent Library");
  const href = await page.$eval("a.btn", (a) => a.getAttribute("href"));
  const src = new URL(href, APP).searchParams.get("src");
  assert.deepEqual(JSON.parse(src), kept);
  // Following it creates the account with that source.
  next = { sub: "u-gus", email: "gus@example.test", email_verified: true };
  await Promise.all([page.waitForNavigation(), page.click("a.btn")]);
  await page.waitForFunction(() => !document.body.classList.contains("signed-out"), { timeout: 10000 });
  const [row] = sourceOf("gus@example.test");
  assert.deepEqual([row.utm_source, row.utm_medium, row.utm_campaign, row.referrer_host, row.landing_path], ["launch-post", "social", "hosted-launch", "referrer.example.test", "#/signup"]);
  await ctx.close();
});

test("Chrome: the longest non-ASCII campaign tags stay inside the sign-in form's 4 KB limit, so sign-in still works", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 60000 }, async () => {
  const ctx = await chrome.createBrowserContext();
  const page = await ctx.newPage();
  // Five 300-character CJK tags (9 encoded bytes each) and a long Cyrillic one: far past the server's form limit if sent whole.
  const long = "数据".repeat(150), cyr = "кампания".repeat(40);
  const q = new URLSearchParams({ utm_source: long, utm_medium: long, utm_campaign: long, utm_term: cyr, utm_content: long });
  await page.goto(`${APP}/?${q}#/signup`);
  await page.waitForSelector(".card.signin");
  const kept = await page.evaluate(() => sessionStorage.getItem("al:signup-src"));
  for (const [k, v] of Object.entries(JSON.parse(kept))) if (k.startsWith("utm_")) assert.ok(encodeURIComponent(v).length <= 120, `${k} bounded`);
  const href = await page.$eval("a.btn", (a) => a.getAttribute("href"));
  const src = new URL(href, APP).searchParams.get("src") ?? "";
  assert.ok(encodeURIComponent(src).length <= 900, "src stays under its budget");
  next = { sub: "u-hal", email: "hal@example.test", email_verified: true };
  await Promise.all([page.waitForNavigation(), page.click("a.btn")]);
  await page.waitForFunction(() => !document.body.classList.contains("signed-out"), { timeout: 10000 });
  const [row] = sourceOf("hal@example.test");
  assert.ok(row.utm_source?.startsWith("数据"), "kept, shortened");
  // Signed in: the stored source is cleared for the rest of the tab.
  assert.equal(await page.evaluate(() => sessionStorage.getItem("al:signup-src")), "{}");
  await ctx.close();
});
