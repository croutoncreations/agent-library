// One-off / expiring read-only document share links (Priority 4B).
// Covers: Markdown, HTML (strictly sandboxed iframe, never executed on app origin), binary download + Range,
// expiration, instant revocation, trash/project-delete invalidation, viewer refusal to create links,
// and real Chrome UI flow. Synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CONFIG, ROOT, startServer } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);

const PORT = SERVER_PORTS["document-shares"];
const APP = `http://localhost:${PORT}`;

let s, alice, bob, browser, pid, mdId, htmlId, binId;
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--json", "--command", q], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))[0].results;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

before(async () => {
  s = await startServer("document-shares", PORT, {
    readyBase: APP,
    vars: { APP_HOST: `localhost:${PORT}`, MCP_HOST: `127.0.0.1:${PORT}`, APP_CONNECT_ENABLED: "1" }
  });
  alice = await s.loginAt(APP, "alice", "alice@example.test");
  bob = await s.loginAt(APP, "bob", "bob@example.test");
  pid = ok(await alice.req("POST", "/api/projects", { title: "Alice Docs" }), 201).id;
  mdId = ok(await alice.req("POST", `/api/projects/${pid}/artifacts`, { title: "Party Info", body: "# Party\n\nBring **snacks**!\n" }), 201).artifact_id;
  htmlId = ok(await alice.req("POST", `/api/projects/${pid}/artifacts`, { kind: "html", title: "Invite Card", body: "<h1>Hello</h1><script>window.__xss=1</script>" }), 201).artifact_id;

  const binBytes = Buffer.from("0123456789abcdef-synthetic-file");
  const ub = ok(await alice.req("POST", `/api/projects/${pid}/uploads`, { title: "data.bin", mime: "application/octet-stream", size: binBytes.length, sha256: sha256(binBytes) }), 201);
  const putRes = await fetch(`${APP}${ub.put_url}`, { method: "PUT", headers: { cookie: alice.cookie, "x-csrf-token": alice.csrf, "content-type": "application/octet-stream" }, body: binBytes });
  assert.equal(putRes.status, 200);
  binId = ok(await alice.req("POST", `/api/projects/${pid}/uploads/${ub.upload_id}/finish`, {})).artifact_id;

  // Share project with Bob as viewer (read-only) to verify viewers cannot mint share links.
  const inv = ok(await alice.req("POST", `/api/projects/${pid}/shares/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/invite/")[1] }));

  if (haveChrome) browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await s?.stop(); });

test("Markdown, HTML (sandboxed), and binary read-only share links enforce headers, Range, expiry, revocation, and trash", async () => {
  // Viewer (Bob) cannot create or list share links.
  assert.equal((await bob.req("POST", `/api/projects/${pid}/artifacts/${mdId}/shares`, { label: "nope" })).status, 403);
  assert.equal((await bob.req("GET", `/api/projects/${pid}/artifacts/${mdId}/shares`)).status, 403);

  // 1. Markdown share link (unauthenticated reader).
  const mdShare = ok(await alice.req("POST", `/api/projects/${pid}/artifacts/${mdId}/shares`, { label: "For Jon", expires_in_days: 7 }), 201);
  assert.match(mdShare.share_url, /\/s\/shr_/);
  const mdPage = await fetch(mdShare.share_url);
  assert.equal(mdPage.status, 200);
  assert.match(mdPage.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(mdPage.headers.get("x-content-type-options"), "nosniff");
  assert.match(mdPage.headers.get("x-robots-tag") ?? "", /noindex/);
  const mdHtml = await mdPage.text();
  assert.match(mdHtml, /Party Info/);
  assert.match(mdHtml, /<strong>snacks<\/strong>/);

  // 2. HTML share link: strictly sandboxed iframe (sandbox="") and /content served as attachment + sandbox CSP.
  const htmlShare = ok(await alice.req("POST", `/api/projects/${pid}/artifacts/${htmlId}/shares`, { expires_in_days: 1 }), 201);
  const htmlPage = await fetch(htmlShare.share_url);
  assert.equal(htmlPage.status, 200);
  const htmlBody = await htmlPage.text();
  assert.match(htmlBody, /<iframe[^>]*sandbox=""/);
  const htmlRaw = await fetch(`${htmlShare.share_url}/content`);
  assert.equal(htmlRaw.status, 200);
  assert.match(htmlRaw.headers.get("content-disposition") ?? "", /^attachment/);
  assert.match(htmlRaw.headers.get("content-security-policy") ?? "", /sandbox/);

  // 3. Binary share link + Range request.
  const binShare = ok(await alice.req("POST", `/api/projects/${pid}/artifacts/${binId}/shares`, { expires_in_days: null }), 201);
  assert.equal(binShare.expires_at, null);
  const rangeRes = await fetch(`${binShare.share_url}/content`, { headers: { range: "bytes=0-9" } });
  assert.equal(rangeRes.status, 206);
  assert.equal(await rangeRes.text(), "0123456789");

  // 4. Expiration stops access immediately.
  sql(`UPDATE document_shares SET expires_at = ${Date.now() - 1000} WHERE id = '${htmlShare.id}'`);
  assert.equal((await fetch(htmlShare.share_url)).status, 404);
  assert.equal((await fetch(`${htmlShare.share_url}/content`)).status, 404);

  // 5. Revocation stops access immediately.
  ok(await alice.req("DELETE", `/api/projects/${pid}/artifacts/${mdId}/shares/${mdShare.id}`));
  assert.equal((await fetch(mdShare.share_url)).status, 404);

  // 6. Trashing the document invalidates even non-expiring share links.
  ok(await alice.req("PATCH", `/api/projects/${pid}/artifacts/${binId}`, { expected_meta_version: 1, trashed: true }));
  assert.equal((await fetch(binShare.share_url)).status, 404);
  // Restoring brings it back (still not revoked).
  ok(await alice.req("PATCH", `/api/projects/${pid}/artifacts/${binId}`, { expected_meta_version: 2, trashed: false }));
  assert.equal((await fetch(binShare.share_url)).status, 200);

  // 7. Demoting the link creator from member -> viewer immediately invalidates their public share links.
  const bobId = ok(await bob.req("GET", "/api/me")).principal.id;
  ok(await alice.req("PATCH", `/api/projects/${pid}/shares/members/${bobId}`, { role: "member" }));
  const bobShare = ok(await bob.req("POST", `/api/projects/${pid}/artifacts/${mdId}/shares`, { label: "Bob link", expires_in_days: 7 }), 201);
  assert.equal((await fetch(bobShare.share_url)).status, 200);
  ok(await alice.req("PATCH", `/api/projects/${pid}/shares/members/${bobId}`, { role: "viewer" }));
  assert.equal((await fetch(bobShare.share_url)).status, 404);
  assert.equal((await fetch(`${bobShare.share_url}/content`)).status, 404);

  // 8. Purging a deleted project (and cascading an artifact delete, as on rollback) succeeds cleanly with active share links.
  const pPurge = ok(await alice.req("POST", "/api/projects", { title: "Purge Share Test" }), 201).id;
  const aPurge1 = ok(await alice.req("POST", `/api/projects/${pPurge}/artifacts`, { title: "Cascade Me", body: "bye" }), 201).artifact_id;
  const aPurge2 = ok(await alice.req("POST", `/api/projects/${pPurge}/artifacts`, { title: "Project Purge", body: "bye2" }), 201).artifact_id;
  const sh1 = ok(await alice.req("POST", `/api/projects/${pPurge}/artifacts/${aPurge1}/shares`, { label: "tmp1" }), 201);
  const sh2 = ok(await alice.req("POST", `/api/projects/${pPurge}/artifacts/${aPurge2}/shares`, { label: "tmp2" }), 201);
  // Direct artifact delete with foreign keys enabled (mirrors rollback to a Worker unaware of document_shares):
  sql(`PRAGMA foreign_keys = ON; DELETE FROM revisions WHERE artifact_id = '${aPurge1}'; DELETE FROM meta_versions WHERE artifact_id = '${aPurge1}'; DELETE FROM artifacts WHERE id = '${aPurge1}';`);
  assert.equal((await fetch(sh1.share_url)).status, 404);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM document_shares WHERE id = '${sh1.id}'`)[0].n, 0);
  // Project delete + immediate permanent purge:
  ok(await alice.req("DELETE", `/api/projects/${pPurge}`, { confirm_title: "Purge Share Test" }));
  ok(await alice.req("POST", `/api/projects/${pPurge}/purge`, { confirm_title: "Purge Share Test" }));
  assert.equal((await fetch(sh2.share_url)).status, 404);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM document_shares WHERE project_id = '${pPurge}'`)[0].n, 0);
});

test("browser UI: Alice creates and revokes a read-only share link; unauthenticated browser reads it without scripts running", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const ctxA = await browser.createBrowserContext();
  const ctxPub = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();
  const pagePub = await ctxPub.newPage();
  const errorsA = [], errorsPub = [];
  pageA.on("pageerror", (e) => errorsA.push(e.message));
  pageA.on("console", (m) => m.type() === "error" && errorsA.push(m.text()));
  pagePub.on("pageerror", (e) => errorsPub.push(e.message));
  pagePub.on("console", (m) => m.type() === "error" && errorsPub.push(m.text()));
  for (const p of [pageA, pagePub]) await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  const [acn, acv] = alice.cookie.split("=");
  await pageA.setCookie({ name: acn, value: acv, url: APP });
  try {
    await pageA.goto(`${APP}/#/p/${pid}/a/${htmlId}`);
    await pageA.waitForSelector(".doc-share-box > summary");
    await pageA.click(".doc-share-box > summary");
    await pageA.waitForSelector('.doc-share-box input[aria-label="Share link label"]', { visible: true });
    await pageA.type('.doc-share-box input[aria-label="Share link label"]', "Public preview");
    await pageA.click('.doc-share-box form button[type="submit"]');
    await pageA.waitForSelector('.doc-share-box input[aria-label="Share link URL"]', { visible: true });
    const shareUrl = await pageA.$eval('.doc-share-box input[aria-label="Share link URL"]', (i) => i.value);

    // Unauthenticated browser opens the shared HTML page: renders inside sandboxed iframe, NO script runs on app origin!
    await pagePub.goto(shareUrl);
    await pagePub.waitForSelector("iframe.htmlframe");
    assert.equal(await pagePub.evaluate(() => window.__xss), undefined, "uploaded HTML script never executes on app origin");
    assert.equal(await pagePub.$eval("iframe.htmlframe", (f) => f.getAttribute("sandbox")), "");

    // Alice revokes the link in UI.
    await pageA.evaluate(() => [...document.querySelectorAll(".doc-share-box button")].find((b) => b.textContent.trim() === "Revoke").click());
    await pageA.waitForSelector(".inline-confirm");
    await pageA.evaluate(() => [...document.querySelectorAll(".inline-confirm button")].find((b) => b.textContent.trim() === "Revoke").click());
    await pageA.waitForFunction(() => /Share link revoked\./.test(document.querySelector(".doc-share-box .msg")?.textContent || ""));

    // Link now returns 404.
    const res = await fetch(shareUrl);
    assert.equal(res.status, 404);
    assert.deepEqual(errorsA, []);
    assert.ok(errorsPub.every((m) => /Blocked script execution.*sandboxed/.test(m)), `unexpected public errors: ${errorsPub.join("; ")}`);
  } finally { await ctxA.close(); await ctxPub.close(); }
});
