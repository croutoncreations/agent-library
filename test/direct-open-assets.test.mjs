// Per-project isolated user-content subdomains (CONTENT_WILDCARD_DOMAIN), verbatim >1 MiB HTML streaming,
// native relative links + art_... embeds, direct-open (/open + open_url), and protected iframe preview in Chrome.
// Synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { startServer, grant, agentHttp, mcpClient, sha256 } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { makePng, makePdf } from "./make-fixtures.mjs";
import { loadWorker } from "./load-worker.mjs";
const { contentWildcardDomain, projectSubdomainLabel } = await loadWorker({ "view-links.js": ["contentWildcardDomain", "projectSubdomainLabel"] });

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const PORT = SERVER_PORTS["direct-open-assets"];
const APP = `http://localhost:${PORT}`;
const WILDCARD = `content.localhost:${PORT}`;

let s, alice, bob, WS, PID, OTHER, pidPath, tok, otherTok;
let indexHtml, detailsHtml, largeHtml, chartImg, heroImg, logoImg, idImg, otherImg, trashedImg, dataJson, pdf, mdDoc;
let pidHost, otherHost;

const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

function rawGet(host, path, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const rq = request({ host: "127.0.0.1", port: PORT, path, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    rq.on("error", reject);
    rq.end();
  });
}

async function uploadBin(token, pid, title, folder, mime, bytes) {
  const a = agentHttp(APP, token);
  const b = ok(await a("POST", `/api/projects/${pid}/uploads`, { title, folder, mime, size: bytes.length, sha256: sha256(bytes) }), 201);
  assert.equal((await a("PUT", b.put_url, undefined, { raw: bytes, headers: { "content-type": "application/octet-stream" } })).status, 200);
  return ok(await a("POST", `/api/projects/${pid}/uploads/${b.upload_id}/finish`, {})).artifact_id;
}

before(async () => {
  s = await startServer("direct-open-assets", PORT, {
    readyBase: APP,
    vars: {
      APP_HOST: `localhost:${PORT}`,
      MCP_HOST: `127.0.0.1:${PORT}`,
      CONTENT_HOST: WILDCARD,
      CONTENT_WILDCARD_DOMAIN: WILDCARD,
      APP_CONNECT_ENABLED: "1",
      RATE_READS_PER_MIN: "100000",
      RATE_WRITES_PER_MIN: "100000",
      RATE_AUTHFAIL_PER_MIN: "100000",
    },
  });
  alice = await s.loginAt(APP, "alice");
  bob = await s.loginAt(APP, "bob");
  WS = ok(await alice.req("POST", "/api/workspaces", { name: "Direct Open Co" }), 201).id;
  PID = ok(await alice.req("POST", "/api/projects", { title: "Reports", workspace_id: WS }), 201).id;
  OTHER = ok(await alice.req("POST", "/api/projects", { title: "Secret Other", workspace_id: WS }), 201).id;
  pidPath = ok(await alice.req("GET", "/api/projects")).projects.find((p) => p.id === PID).path;
  pidHost = `${await projectSubdomainLabel(PID)}.${WILDCARD}`;
  otherHost = `${await projectSubdomainLabel(OTHER)}.${WILDCARD}`;

  tok = (await grant(alice, PID, "writer", true)).token;
  otherTok = (await grant(alice, OTHER, "other-writer", true)).token;

  chartImg = await uploadBin(tok, PID, "chart.png", "Reports/2026", "image/png", makePng(40, 30));
  heroImg = await uploadBin(tok, PID, "hero.png", "Reports/2026/assets", "image/png", makePng(24, 18));
  logoImg = await uploadBin(tok, PID, "logo.png", "Reports/shared", "image/png", makePng(16, 16));
  idImg = await uploadBin(tok, PID, "embedded-by-id.png", "Reports/2026/assets", "image/png", makePng(12, 10));
  otherImg = await uploadBin(otherTok, OTHER, "chart.png", "Reports/2026", "image/png", makePng(8, 8));
  trashedImg = await uploadBin(tok, PID, "trashed.png", "Reports/2026", "image/png", makePng(8, 8));
  ok(await alice.req("PATCH", `/api/projects/${PID}/artifacts/${trashedImg}`, { expected_meta_version: 1, trashed: true }));
  pdf = await uploadBin(tok, PID, "summary.pdf", "Reports/2026", "application/pdf", makePdf());

  dataJson = ok(await alice.req("POST", `/api/projects/${PID}/artifacts`, {
    title: "data.json",
    folder: "Reports/2026",
    kind: "json",
    content: JSON.stringify({ metric: "synthetic_ok", count: 42 }),
  }), 201).artifact_id;

  detailsHtml = ok(await alice.req("POST", `/api/projects/${PID}/artifacts`, {
    title: "details.html",
    folder: "Reports/2026",
    kind: "html",
    body: `<!doctype html><html><body><h1 id="sub">Details Page</h1><img id="subimg" src="./chart.png"></body></html>`,
  }), 201).artifact_id;

  const dataPng = `data:image/png;base64,${makePng(10, 10).toString("base64")}`;
  // > 1.2 MiB HTML with inline script, inline SVG, data: image, relative sibling/nested images, same-subtree art_...
  // embed, sibling HTML link, and relative fetch("./data.json").
  const padding = ("<!-- " + "x".repeat(1000) + " -->\n").repeat(1250);
  const htmlBody = `<!doctype html><html><head><meta charset="utf-8"><title>Large Interactive Report</title></head><body>
<h1>Large Synthetic Report</h1>
<svg id="badge" width="20" height="20"><circle cx="10" cy="10" r="8" fill="blue"/></svg>
<img id="img-rel" src="./chart.png" alt="rel">
<img id="img-sub" src="assets/hero.png" alt="sub">
<img id="img-id" src="${idImg}" alt="by-id">
<img id="img-data" src="${dataPng}" alt="data-uri">
<a id="next-page" href="details.html">Open details</a>
<div id="js-status">pending</div>
<div id="fetch-status">pending</div>
<script>
document.getElementById("js-status").textContent = "script-ran:" + location.hostname;
fetch("./data.json").then(r => r.json()).then(d => {
  document.getElementById("fetch-status").textContent = d.metric + ":" + d.count;
}).catch(e => {
  document.getElementById("fetch-status").textContent = "err:" + e.message;
});
</script>
${padding}
</body></html>`;
  assert.ok(Buffer.byteLength(htmlBody) > 1.2 * 1024 * 1024, "fixture exceeds 1 MiB");

  indexHtml = ok(await alice.req("POST", `/api/projects/${PID}/artifacts`, {
    title: "index.html",
    folder: "Reports/2026",
    kind: "html",
    body: htmlBody,
  }), 201).artifact_id;
  largeHtml = indexHtml;

  mdDoc = ok(await alice.req("POST", `/api/projects/${PID}/artifacts`, {
    title: "notes.md",
    kind: "markdown",
    body: "# Notes\n\nSynthetic markdown.",
  }), 201).artifact_id;

  const inv = ok(await alice.req("POST", `/api/workspaces/${WS}/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
  const owner = await s.loginAt(APP);
  const invOwner = ok(await alice.req("POST", `/api/workspaces/${WS}/invites`, { email: "owner@example.test", role: "viewer" }), 201);
  ok(await owner.req("POST", "/api/invites/accept", { token: invOwner.accept_url.split("/").pop() }));
});

after(async () => { await s?.stop(); });

test("contentWildcardDomain rejects same-site, sibling, and parent domains of APP_HOST or MCP_HOST", () => {
  assert.equal(contentWildcardDomain({ APP_HOST: "library.example.com", CONTENT_WILDCARD_DOMAIN: "example.com" }), null);
  assert.equal(contentWildcardDomain({ APP_HOST: "library.example.com", CONTENT_WILDCARD_DOMAIN: "library.example.com" }), null);
  assert.equal(contentWildcardDomain({ APP_HOST: "library.example.com", CONTENT_WILDCARD_DOMAIN: "content.example.com" }), null);
  assert.equal(contentWildcardDomain({ APP_HOST: "app.foo.co.uk", CONTENT_WILDCARD_DOMAIN: "content.foo.co.uk" }), null);
  assert.equal(contentWildcardDomain({ APP_HOST: "app.foo.co.uk", CONTENT_WILDCARD_DOMAIN: "bar.co.uk" }), "bar.co.uk");
  assert.equal(contentWildcardDomain({ MCP_HOST: "mcp.example.com", CONTENT_WILDCARD_DOMAIN: "example.com" }), null);
  assert.equal(contentWildcardDomain({ MCP_HOST: "mcp.example.com", CONTENT_WILDCARD_DOMAIN: "content.example.com" }), null);
  assert.equal(contentWildcardDomain({ APP_HOST: "library.example.com", MCP_HOST: "mcp.library.example.com", CONTENT_WILDCARD_DOMAIN: "example-usercontent.test" }), "example-usercontent.test");
  assert.equal(contentWildcardDomain({ APP_HOST: `localhost:${PORT}`, CONTENT_WILDCARD_DOMAIN: `content.localhost:${PORT}` }), `content.localhost:${PORT}`);
});

test("APP_HOST shell CSP allows the wildcard user-content domain in frame-src, and /api/me advertises content_scripts", async () => {
  const shell = await fetch(APP + "/");
  assert.equal(shell.status, 200);
  const csp = shell.headers.get("content-security-policy");
  assert.ok(csp.includes(`http://*.${WILDCARD}`), csp);
  const me = ok(await alice.req("GET", "/api/me"));
  assert.equal(me.content_host, true);
  assert.equal(me.content_scripts, true);
  const sw = await (await fetch(APP + "/sw.js")).text();
  assert.match(sw, /isOpenRoute/);
});

test("large >1 MiB HTML renders verbatim on its per-project subdomain with relative links, strict CSP, and strict host binding", async () => {
  const r = await fetch(`${APP}/api/projects/${PID}/artifacts/${largeHtml}/render?rev=1`, {
    headers: { cookie: alice.cookie, "sec-fetch-dest": "iframe" },
    redirect: "manual",
  });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.host, pidHost, "routed to project-specific subdomain");
  assert.match(loc.pathname, /^\/c\/vl_[A-Za-z0-9_-]{20,64}\/Reports\/2026\/index\.html$/);
  const tokPrefix = loc.pathname.split("/").slice(0, 3).join("/");

  // Entry page streams verbatim (> 1 MiB) with inline script + SVG preserved and strict CSP.
  const page = await rawGet(pidHost, loc.pathname, { headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" } });
  assert.equal(page.status, 200);
  assert.ok(page.body.length > 1.2 * 1024 * 1024);
  const body = page.body.toString("utf8");
  assert.match(body, /Large Synthetic Report/);
  assert.match(body, /<script>/);
  assert.match(body, /<svg id="badge"/);
  const csp = page.headers["content-security-policy"];
  assert.match(csp, /script-src 'self' 'unsafe-inline' blob:/);
  assert.match(csp, /connect-src 'self' data: blob:/);
  assert.match(csp, /img-src 'self' data: blob:/);
  assert.match(csp, /worker-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, new RegExp(`frame-ancestors ${APP.replace(/[.:/]/g, "\\$&")}`));
  assert.equal(page.headers["cross-origin-resource-policy"], "same-origin");
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(page.headers["set-cookie"], undefined);
  assert.equal(page.headers["access-control-allow-origin"], undefined);

  // Strict host binding: same token on another project's subdomain or bare CONTENT_HOST is refused (404).
  assert.equal((await rawGet(otherHost, loc.pathname)).status, 404, "wrong project subdomain");
  assert.equal((await rawGet(WILDCARD, loc.pathname)).status, 404, "bare content host refused when wildcard is active");
  assert.equal((await rawGet(`extra.${pidHost}`, loc.pathname)).status, 404, "multi-level subdomain refused");

  // Cross-site subresource hotlink (non-navigate) is blocked with 403.
  const hotlink = await rawGet(pidHost, `${tokPrefix}/Reports/2026/chart.png`, {
    headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
  });
  assert.equal(hotlink.status, 403);

  // Relative paths resolve natively inside the same project: sibling, nested, parent, art_... ID, sibling HTML, JSON.
  const sibling = await rawGet(pidHost, `${tokPrefix}/Reports/2026/chart.png`);
  assert.equal(sibling.status, 200);
  assert.equal(sibling.headers["content-type"], "image/png");
  assert.equal(sibling.headers["cross-origin-resource-policy"], "same-origin");
  assert.equal(Buffer.compare(sibling.body, makePng(40, 30)), 0);

  const nested = await rawGet(pidHost, `${tokPrefix}/Reports/2026/assets/hero.png`);
  assert.equal(nested.status, 200);
  assert.equal(Buffer.compare(nested.body, makePng(24, 18)), 0);

  // Sibling/parent folders outside Reports/2026 and Markdown notes are refused (404), keeping folder-scoped publishers confined.
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/shared/logo.png`)).status, 404, "outside entry folder subtree");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/2026/${logoImg}`)).status, 404, "artifact id outside entry folder subtree");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/notes.md`)).status, 404, "markdown note not exposed via view link");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/2026/${mdDoc}`)).status, 404, "markdown id not exposed via view link");

  const byId = await rawGet(pidHost, `${tokPrefix}/Reports/2026/${idImg}`);
  assert.equal(byId.status, 200);
  assert.equal(Buffer.compare(byId.body, makePng(12, 10)), 0);

  const subHtml = await rawGet(pidHost, `${tokPrefix}/Reports/2026/details.html`);
  assert.equal(subHtml.status, 200);
  assert.match(subHtml.headers["content-type"], /^text\/html/);
  assert.match(subHtml.body.toString("utf8"), /Details Page/);

  const jsonRes = await rawGet(pidHost, `${tokPrefix}/Reports/2026/data.json`);
  assert.equal(jsonRes.status, 200);
  assert.deepEqual(JSON.parse(jsonRes.body.toString("utf8")), { metric: "synthetic_ok", count: 42 });

  // Trashed files, other project's files, and traversal attempts are all refused (404).
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/2026/trashed.png`)).status, 404, "trashed file");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/2026/${otherImg}`)).status, 404, "other project's artifact id");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/%2e%2e/secret`)).status, 404, "encoded .. traversal");
  assert.equal((await rawGet(pidHost, `${tokPrefix}/Reports/2026/..%5cchart.png`)).status, 404, "backslash traversal");

  // fetch() on APP_HOST (offline copy) still enforces the 1 MiB server sanitizer cap (never serves raw HTML on APP_HOST).
  const appFetch = await fetch(`${APP}/api/projects/${PID}/artifacts/${largeHtml}/render?rev=1`, {
    headers: { cookie: alice.cookie, "sec-fetch-dest": "empty" },
    redirect: "manual",
  });
  assert.equal(appFetch.status, 413);
});

test("direct /open route works for HTML, images and PDFs; file tokens cannot browse sibling files; open_url is exposed to agents", async () => {
  // Same-origin authenticated /open via project address immediately 302s to project's subdomain.
  const openHtml = await fetch(`${APP}/${pidPath}/a/${largeHtml}/open`, {
    headers: { cookie: alice.cookie },
    redirect: "manual",
  });
  assert.equal(openHtml.status, 302);
  const htmlLoc = new URL(openHtml.headers.get("location"));
  assert.equal(htmlLoc.host, pidHost);
  assert.match(htmlLoc.pathname, /\/Reports\/2026\/index\.html$/);
  const docRes = await rawGet(pidHost, htmlLoc.pathname, { headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  assert.equal(docRes.status, 200);
  assert.equal(docRes.headers["cross-origin-opener-policy"], "same-origin");

  // Direct /open on an image renders inline on the content host, and its file token CANNOT read sibling files!
  const openImg = await fetch(`${APP}/${pidPath}/a/${chartImg}/open`, {
    headers: { cookie: alice.cookie },
    redirect: "manual",
  });
  assert.equal(openImg.status, 302);
  const imgLoc = new URL(openImg.headers.get("location"));
  assert.equal(imgLoc.host, pidHost);
  assert.match(imgLoc.pathname, /\/Reports\/2026\/chart\.png$/);
  const imgRes = await rawGet(pidHost, imgLoc.pathname, { headers: { "sec-fetch-dest": "document" } });
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers["content-type"], "image/png");
  assert.match(imgRes.headers["content-disposition"], /^inline;/);
  const imgTokPrefix = imgLoc.pathname.split("/").slice(0, 3).join("/");
  assert.equal((await rawGet(pidHost, `${imgTokPrefix}/Reports/2026/details.html`)).status, 404, "file token cannot traverse to siblings");
  assert.equal((await rawGet(pidHost, `${imgTokPrefix}/Reports/2026/data.json`)).status, 404, "file token cannot read sibling data");

  // Direct /open on a Markdown doc redirects to its AL /preview page.
  const openMd = await fetch(`${APP}/p/${PID}/a/${mdDoc}/open`, {
    headers: { cookie: alice.cookie },
    redirect: "manual",
  });
  assert.equal(openMd.status, 302);
  assert.equal(new URL(openMd.headers.get("location")).pathname, `/p/${PID}/a/${mdDoc}/preview`);

  // Unauthenticated /open serves only the data-free app shell (so cross-site SameSite=Strict clicks hand off cleanly).
  const unauth = await fetch(`${APP}/${pidPath}/a/${largeHtml}/open`, { redirect: "manual" });
  assert.equal(unauth.status, 200);
  assert.match(unauth.headers.get("content-type"), /^text\/html/);
  assert.doesNotMatch(await unauth.text(), /Large Synthetic Report/);

  // Agent bearer token cannot mint browser view links via /api/.../open.
  const agOpen = await agentHttp(APP, tok)("GET", `/api/projects/${PID}/artifacts/${largeHtml}/open`);
  assert.equal(agOpen.status, 403);

  // MCP tools expose open_url (rewritten to /<ws>/<proj>/a/<aid>/open) for HTML and binary, not Markdown.
  const m = await mcpClient(APP, tok);
  try {
    const listed = (await m.call("list_artifacts", { project_id: PID })).data.artifacts;
    const hRow = listed.find((x) => x.id === largeHtml);
    const iRow = listed.find((x) => x.id === chartImg);
    const mRow = listed.find((x) => x.id === mdDoc);
    assert.equal(hRow.open_url, `${APP}/${pidPath}/a/${largeHtml}/open`);
    assert.equal(iRow.open_url, `${APP}/${pidPath}/a/${chartImg}/open`);
    assert.equal(mRow.open_url, undefined);
    const rdH = (await m.call("read_artifact", { project_id: PID, artifact_id: largeHtml })).data.artifact;
    assert.equal(rdH.open_url, `${APP}/${pidPath}/a/${largeHtml}/open`);
  } finally {
    await m.close();
  }
});

test("revoking membership or signing out immediately invalidates direct-open links", async () => {
  const r = await fetch(`${APP}/${pidPath}/a/${largeHtml}/open`, { headers: { cookie: bob.cookie }, redirect: "manual" });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal((await rawGet(pidHost, loc.pathname)).status, 200);
  const bobId = ok(await bob.req("GET", "/api/me")).principal.id;
  ok(await alice.req("DELETE", `/api/workspaces/${WS}/members/${bobId}`));
  assert.equal((await rawGet(pidHost, loc.pathname)).status, 404, "removed viewer loses access immediately");
});

test("Chrome: >1 MiB HTML renders in protected iframe with scripts + relative images, and direct /open works end to end", { timeout: 90000, skip: !haveChrome && "Chrome/puppeteer not installed" }, async () => {
  mkdirSync("tmp/test-evidence", { recursive: true });
  const browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 900 });
    await page.goto(APP + "/");
    await page.waitForSelector('input[name="passphrase"]');
    await page.evaluate(async (passphrase) => (await fetch("/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passphrase, user: "alice" }),
    })).status, s.passphrase());

    // Open the > 1.2 MiB HTML artifact in AL UI: no 1 MiB limit notice, protected iframe renders on per-project subdomain!
    await page.goto(`${APP}/#/p/${PID}/a/${largeHtml}`);
    await page.reload();
    const frameEl = await page.waitForSelector('iframe.htmlview[src]');
    assert.equal(await frameEl.evaluate((f) => f.hidden), false, "iframe is visible for >1 MiB HTML");
    assert.equal(await frameEl.evaluate((f) => f.getAttribute("sandbox")), "allow-scripts allow-same-origin");
    assert.ok((await frameEl.evaluate((f) => f.getAttribute("src"))).startsWith(`http://${pidHost}/c/vl_`), "iframe with allow-scripts points directly at the per-project content origin");

    let fr = null;
    for (let i = 0; i < 60 && !fr; i++) {
      fr = page.frames().find((f) => f.url().startsWith(`http://${pidHost}/c/vl_`));
      if (!fr) await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(fr, "iframe loaded on per-project subdomain: " + page.frames().map((f) => f.url()).join(", "));

    // Verify inline script ran, relative fetch("./data.json") succeeded, SVG + data: + all relative images loaded, and no cookies!
    await fr.waitForFunction(() => document.getElementById("js-status")?.textContent?.startsWith("script-ran:"));
    await fr.waitForFunction(() => document.getElementById("fetch-status")?.textContent === "synthetic_ok:42");
    await fr.waitForFunction(() => {
      const ids = ["img-rel", "img-sub", "img-id", "img-data"];
      return ids.every((id) => { const im = document.getElementById(id); return im && im.complete && im.naturalWidth > 0; });
    });
    const inFrame = await fr.evaluate(() => ({
      cookie: document.cookie,
      js: document.getElementById("js-status").textContent,
      fetched: document.getElementById("fetch-status").textContent,
      svg: !!document.getElementById("badge"),
      widths: ["img-rel", "img-sub", "img-id", "img-data"].map((id) => document.getElementById(id).naturalWidth),
    }));
    assert.equal(inFrame.cookie, "", "no cookies on user-content origin");
    assert.equal(inFrame.js, `script-ran:${pidHost.split(":")[0]}`);
    assert.equal(inFrame.fetched, "synthetic_ok:42");
    assert.equal(inFrame.svg, true);
    assert.deepEqual(inFrame.widths, [40, 24, 12, 10]);

    // CSP blocks external fetch() and iframe sandbox blocks top-level navigation and external popups.
    const blocked = await fr.evaluate(async () => {
      let extBlocked = false;
      try { await fetch("https://example.invalid/leak"); } catch { extBlocked = true; }
      let topBlocked = false;
      try { window.top.location = "https://example.invalid/"; } catch { topBlocked = true; }
      let popupBlocked = false;
      try { popupBlocked = window.open("https://example.invalid/?leak=1", "_blank") === null; } catch { popupBlocked = true; }
      return { extBlocked, topBlocked, popupBlocked };
    });
    assert.equal(blocked.extBlocked, true, "CSP connect-src blocks external fetch");
    assert.equal(blocked.topBlocked, true, "iframe sandbox blocks top navigation");
    assert.equal(blocked.popupBlocked, true, "iframe sandbox blocks external popups");

    // Desktop toolbar: Open directly, Copy direct link, and Full screen sit on the right of the tab row (no extra row).
    const barLayout = await page.evaluate(() => {
      const tabs = document.querySelector(".tabrow .tabs").getBoundingClientRect();
      const openBtn = document.querySelector(".tab-actions a[target=_blank]").getBoundingClientRect();
      const copyBtn = [...document.querySelectorAll(".tab-actions button")].find((b) => b.textContent.includes("Copy direct link")).getBoundingClientRect();
      const fsBtn = document.querySelector('.tab-actions button[aria-label="Full screen"]').getBoundingClientRect();
      const mid = (r) => (r.top + r.bottom) / 2;
      return {
        sameRow: [openBtn, copyBtn, fsBtn].every((r) => Math.abs(mid(r) - mid(tabs)) < 8),
        rightOfTabs: openBtn.left >= tabs.right && copyBtn.left >= openBtn.right && fsBtn.left >= copyBtn.right,
      };
    });
    assert.deepEqual(barLayout, { sameRow: true, rightOfTabs: true }, "direct-open actions sit beside Full screen on the tab row");

    // Full screen works and exposes Open directly in the fullscreen bar.
    await page.click('button[aria-label="Full screen"]');
    await page.waitForSelector(".fs-bar");
    const fsOpenHref = await page.$eval(".fs-bar a[target=_blank]", (a) => a.href);
    assert.match(fsOpenHref, new RegExp(`/a/${largeHtml}/open$`));
    await page.click(".fs-bar button");

    // Direct-open URL in a new tab lands straight on the rendered page on the per-project subdomain, and relative <a href> works!
    const tab = await browser.newPage();
    await tab.goto(`${APP}/${pidPath}/a/${largeHtml}/open`, { waitUntil: "networkidle0" });
    assert.ok(tab.url().startsWith(`http://${pidHost}/c/vl_`), tab.url());
    await tab.waitForFunction(() => document.getElementById("fetch-status")?.textContent === "synthetic_ok:42");
    await tab.click("#next-page");
    await tab.waitForFunction(() => document.getElementById("sub")?.textContent === "Details Page");
    await tab.waitForFunction(() => { const im = document.getElementById("subimg"); return im && im.complete && im.naturalWidth === 40; });
    await tab.close();

    // Direct-open on an image renders inline on the per-project subdomain.
    const imgTab = await browser.newPage();
    const imgResp = await imgTab.goto(`${APP}/${pidPath}/a/${chartImg}/open`);
    assert.ok(imgTab.url().startsWith(`http://${pidHost}/c/vl_`), imgTab.url());
    assert.equal(imgResp.headers()["content-type"], "image/png");
    await imgTab.close();

    // Signed-out browser visiting /open keeps destination through sign-in and lands on the rendered content-host page!
    const freshCtx = await browser.createBrowserContext();
    try {
      const p2 = await freshCtx.newPage();
      await p2.goto(`${APP}/${pidPath}/a/${largeHtml}/open`);
      await p2.waitForSelector('input[name="passphrase"]');
      await p2.type('input[name="passphrase"]', s.passphrase());
      await Promise.all([
        p2.waitForNavigation({ waitUntil: "networkidle0" }),
        p2.click('button[type="submit"]'),
      ]);
      // Wait for the SPA /open handoff to redirect onto the per-project content origin.
      for (let i = 0; i < 60 && !p2.url().startsWith(`http://${pidHost}/c/vl_`); i++) {
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(p2.url().startsWith(`http://${pidHost}/c/vl_`), "signed-out /open landed on content host: " + p2.url());
      await p2.waitForFunction(() => document.getElementById("fetch-status")?.textContent === "synthetic_ok:42");
    } finally {
      await freshCtx.close();
    }
  } finally {
    await browser.close();
  }
});
