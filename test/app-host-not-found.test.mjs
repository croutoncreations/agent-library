// Unknown paths on the app host (index.js): a browser navigation gets an HTML "Page not found" page linking home, and
// /signup and /login redirect into the app; API clients, other methods and non-page paths keep the JSON 404, and the
// MCP host's answers don't change. Installation routes are tried first, so they are never shadowed.
// Loaded from the real sources (test/load-worker.mjs); no network, synthetic values only.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadWorker } from "./load-worker.mjs";

let W;
before(async () => { W = await loadWorker({ "index.js": ["createWorker"] }); });
const APP = "https://app.example.test", MCP = "https://mcp.example.test";
const HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const kv = { async get() { return null; }, async put() {}, async delete() {} };
// No session or bearer: /api/ authentication fails (401) before any lookup needs data.
const stmt = { bind() { return stmt; }, async first() { return null; }, async run() { return { meta: { changes: 0 } }; } };
const env = { APP_HOST: "app.example.test", MCP_HOST: "mcp.example.test", OAUTH_KV: kv, DB: { prepare: () => stmt } };
const call = (w, url, init = {}) => w.fetch(new Request(url, init), env, { waitUntil() {} });
const browser = (method = "GET") => ({ method, headers: { accept: HTML }, redirect: "manual" });

test("a browser opening an unknown app path gets an HTML 404 page linking to the library", async () => {
  const w = W.createWorker({});
  for (const path of ["/anything", "/auth/signup", "/some/deep/path", "/faviconography", "/favicon/x"]) {
    const r = await call(w, APP + path, browser());
    assert.equal(r.status, 404, path);
    assert.match(r.headers.get("content-type"), /^text\/html/, path);
    assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("cache-control"), "no-store"); assert.equal(r.headers.get("vary"), "accept");
    const body = await r.text();
    assert.match(body, /<h1>Page not found<\/h1>/, path);
    assert.match(body, /<a class="btnlink primary" href="\/">Go to Agent Library<\/a>/, path);
  }
  // The requested path is never echoed into the page.
  const hostile = await (await call(w, APP + '/"><script>x</script>', browser())).text();
  assert.doesNotMatch(hostile, /<script|script>|%3Cscript/i);
  const head = await call(w, APP + "/anything", browser("HEAD"));
  assert.equal(head.headers.get("vary"), "accept");
  assert.equal(head.status, 404); assert.match(head.headers.get("content-type"), /^text\/html/);
  assert.equal(await head.text(), "");
});

test("/signup and /login redirect a browser into the app", async () => {
  const w = W.createWorker({});
  for (const [path, to] of [["/signup", "/#/signup"], ["/login", "/"], ["/signup/", "/#/signup"], ["/login?x=1", "/"],
    // Only the five utm_* campaign tags carry over (re-encoded); any other key, and the path, are dropped.
    ["/signup?utm_source=news&utm_medium=email&utm_campaign=launch%20day&utm_term=a%26b&utm_content=hero&x=1&next=%2F%2Fevil.example",
      "/?utm_source=news&utm_medium=email&utm_campaign=launch+day&utm_term=a%26b&utm_content=hero#/signup"],
    ["/login?x=1&utm_source=%22%3E%3Cscript%3E", "/?utm_source=%22%3E%3Cscript%3E"],
    ["/login/?utm_campaign=c&utm_bogus=1", "/?utm_campaign=c"]]) {
    const r = await call(w, APP + path, browser());
    assert.equal(r.status, 302, path); assert.equal(r.headers.get("location"), to, path);
    assert.equal(r.headers.get("cache-control"), "no-store", path); assert.equal(r.headers.get("vary"), "accept", path);
  }
  assert.equal((await call(w, APP + "/signup", browser("HEAD"))).status, 302);
});

test("API clients, other methods and non-page paths keep the JSON 404", async () => {
  const w = W.createWorker({});
  const jsonOnly = [
    [APP + "/anything", {}],
    [APP + "/anything", { headers: { accept: "application/json" } }],
    [APP + "/anything", { headers: { accept: "*/*" } }],
    [APP + "/signup", { headers: { accept: "application/json" } }],
    [APP + "/anything", { method: "POST", headers: { accept: HTML } }],
    [APP + "/login", { method: "POST", headers: { accept: HTML } }],
    ...["/api/nope", "/v1/nope", "/oauth/nope", "/authorize/nope", "/.well-known/nope", "/icons/nope.png", "/favicon.svg", "/favicon",
      "/assets/app.js", "/nope.css", "/mcp/nope", "/files/nope"].map((p) => [APP + p, { headers: { accept: HTML } }])
  ];
  for (const [url, init] of jsonOnly) {
    const r = await call(w, url, { redirect: "manual", ...init });
    assert.equal(r.status, url.endsWith("/api/nope") ? 401 : 404, url);
    assert.match(r.headers.get("content-type") ?? "", /^application\/json/, `${init.method ?? "GET"} ${url} ${init.headers?.accept ?? ""}`);
  }
});

test("installation routes and core pages are not shadowed by the HTML 404 or the redirects", async () => {
  const w = W.createWorker({ routes: [
    { method: "GET", path: "/signup", handler: async () => new Response("installation signup") },
    { method: "GET", path: /^\/privacy\/?$/, handler: async () => new Response("privacy") }
  ] });
  assert.equal(await (await call(w, APP + "/signup", browser())).text(), "installation signup");
  assert.equal(await (await call(w, APP + "/privacy", browser())).text(), "privacy");
  // A project address still opens the app.
  const addr = await call(w, APP + "/someone/a-project", browser());
  assert.equal(addr.status, 200); assert.match(await addr.text(), /<main id="app"/);
});

test("the MCP host's unknown paths answer as before", async () => {
  const w = W.createWorker({});
  for (const path of ["/anything", "/signup", "/login"]) {
    const r = await call(w, MCP + path, browser());
    assert.equal(r.status, 404, path);
    assert.match(r.headers.get("content-type"), /^application\/json/, path);
    assert.deepEqual(await r.json(), { error: "not_found" });
  }
});
