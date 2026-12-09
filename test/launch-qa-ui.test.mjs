// Hosted launch QA (2026-12-08) UI findings, in real Chrome against the real local runtime (App Connect harness with a
// stand-in OIDC owner). One test per finding: document header "updated" time, the in-page restore confirmation, the
// empty document list next to folders, the labelled project address, the Folder actions label, the sidebar on Search,
// accessible names on the document page, and labelled publishing connections. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const skip = !haveChrome && "Chrome not installed";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let h, owner, browser, page, APP, DOC;
const nativeDialogs = [];
const docUrl = (id) => `/api/projects/lqa/artifacts/${id}`;

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["launch-qa-ui"] });
  APP = h.appUi;
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "lqa", title: "Launch QA" })).status, 201);
  assert.equal((await owner.req("POST", "/api/projects", { id: "lq-folders", title: "Only folders" })).status, 201);
  assert.equal((await owner.req("POST", "/api/projects/lq-folders/folders", { path: "Reports/2026" })).status, 201);
  DOC = (await owner.req("POST", "/api/projects/lqa/artifacts", { title: "Plan", body: "# Plan\n\nalpha\n\n```\ncode\n```\n" })).body.artifact_id;
  // One publishing app connected twice to the same project: two connections (two publisher IDs).
  const app = await h.registerApp({ display_name: "Twice Connected", redirect_uris: ["http://localhost:5173/cb"], origins: ["http://localhost:5173"] });
  await h.connectPublisher(app, { project_id: "lqa", destination: "new", new_folder_name: "Exports" });
  await h.connectPublisher(app, { project_id: "lqa", destination: "root", resume: "new" });
  // A third connection, revoked: listed, but not counted as a connection in use.
  const gone = await h.connectPublisher(app, { project_id: "lqa", destination: "root", resume: "new" });
  assert.equal((await owner.req("POST", `/api/publishers/${gone.publisher_id}/revoke`, {})).status, 200);
  if (!haveChrome) return;
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on("dialog", (d) => { nativeDialogs.push(d.message()); d.dismiss(); });
  const [cn, cv] = owner.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: APP });
  await page.goto(APP + "/#/"); await page.waitForSelector("#nav a");
});
after(async () => { await browser?.close(); await h?.stop(); });

// A document with versions 1-3 (synthetic text), so version 2 opens compared with version 1 (and has a caption).
async function threeVersions(title) {
  const id = (await owner.req("POST", "/api/projects/lqa/artifacts", { title, body: "one" })).body.artifact_id;
  assert.equal((await owner.req("PUT", docUrl(id), { expected_revision: 1, body: "one\ntwo" })).status, 200);
  assert.equal((await owner.req("PUT", docUrl(id), { expected_revision: 2, body: "one\ntwo\nthree" })).status, 200);
  return id;
}
const tab = (label) => page.evaluate((l) => [...document.querySelectorAll("[role=tab]")].find((t) => t.textContent.trim() === l).click(), label);
const docMetaTime = () => page.$eval(".doc-meta time", (t) => Date.parse(t.dateTime));

test("document header: 'updated' follows each autosave and restore without a reload", { skip }, async () => {
  await page.goto(`${APP}/#/p/lqa/a/${DOC}/edit`);
  await page.waitForSelector(".cm-content", { visible: true });
  const created = Date.parse((await owner.req("GET", docUrl(DOC))).body.artifact.updated_at);
  assert.equal(await docMetaTime(), created, "header starts at the stored time");
  await sleep(1500);
  await page.click(".cm-content"); await page.keyboard.type(" more");
  await page.waitForFunction(() => document.querySelector(".status")?.textContent === "Saved - rev 2");
  // The header shows the server's time (read once more after the save), never the browser clock.
  const afterSave = Date.parse((await owner.req("GET", docUrl(DOC))).body.artifact.updated_at);
  assert.ok(afterSave > created + 1000, `the server's updated_at moved forward (${afterSave} vs ${created})`);
  await page.waitForFunction((t) => Date.parse(document.querySelector(".doc-meta time").dateTime) === t, {}, afterSave);
  assert.match(await page.$eval(".doc-meta", (e) => e.textContent), / · updated /);
  // Restore version 1 from History: the header shows the restore's time.
  await sleep(1500);
  await tab("History");
  await page.waitForSelector('.vh-row[data-rev="1"] button');
  await page.click('.vh-row[data-rev="1"] button');
  await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
  await page.waitForSelector(".vh-body .muted.small");
  await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /Restored version 1 as version 3/.test(document.querySelector(".vh .msg").textContent));
  const server = Date.parse((await owner.req("GET", docUrl(DOC))).body.artifact.updated_at);
  await page.waitForFunction((t) => Date.parse(document.querySelector(".doc-meta time").dateTime) === t, {}, server);
  assert.ok(server > afterSave);
});

test("restore asks in the page (not window.confirm): labelled buttons, focus moves in, Escape cancels and returns focus", { skip }, async () => {
  const id = await threeVersions("Confirm");
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
  await page.waitForSelector(".vh-body .muted.small");
  const clickRestore = () => page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await clickRestore();
  await page.waitForSelector(".inline-confirm[role=group]");
  const box = await page.$eval(".inline-confirm", (b) => ({
    label: document.getElementById(b.getAttribute("aria-labelledby"))?.textContent,
    desc: document.getElementById(b.getAttribute("aria-describedby"))?.textContent,
    buttons: [...b.querySelectorAll("button")].map((x) => x.textContent),
    focused: document.activeElement.textContent,
  }));
  assert.match(box.label, /Restore version 2\?/);
  assert.match(box.desc, /adds a new version/);
  assert.deepEqual(box.buttons, ["Restore version 2", "Cancel"]);
  assert.equal(box.focused, "Restore version 2", "focus moves to the confirm button");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Restore this version", "Escape returns focus to Restore");
  assert.equal((await owner.req("GET", docUrl(id))).body.revision.rev, 3, "nothing restored on cancel");
  // Cancel button does the same; confirming restores.
  await clickRestore(); await page.waitForSelector(".inline-confirm");
  await page.evaluate(() => [...document.querySelectorAll(".inline-confirm button")].find((b) => b.textContent === "Cancel").click());
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  await clickRestore(); await page.waitForSelector(".inline-confirm button.confirm-go");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /Restored version 2 as version 4/.test(document.querySelector(".vh .msg").textContent));
  assert.deepEqual(nativeDialogs, [], "no native dialogs");
});

// Holds matching requests (request interception) until release(), which also lets later ones through.
async function holdRequests(match) {
  const held = []; let holding = true;
  const on = (r) => { if (r.isInterceptResolutionHandled()) return; if (holding && match(r)) held.push(r); else r.continue(); };
  await page.setRequestInterception(true); page.on("request", on);
  return {
    held,
    async release() { holding = false; held.splice(0).forEach((r) => r.continue()); },
    // Answers the held requests with a given JSON body (e.g. the list as it was earlier), then lets later ones through.
    async respondWith(json) { holding = false; held.splice(0).forEach((r) => r.respond({ status: 200, contentType: "application/json", body: JSON.stringify(json) })); },
    async stop() { held.splice(0).forEach((r) => r.continue()); page.off("request", on); await page.setRequestInterception(false); },
  };
}

test("an open restore confirmation (details and version) survives a background reload of History, still works, and Cancel returns focus after the deferred redraw", { skip }, async () => {
  const id = await threeVersions("Survives");
  const mv = (await owner.req("GET", docUrl(id))).body.artifact.meta_version;
  assert.equal((await owner.req("PATCH", docUrl(id), { expected_meta_version: mv, title: "Survives renamed" })).status, 200);
  // Background redraw triggers: showing History again reloads its list; window focus refreshes the document.
  const backgroundReload = async () => { await tab("History"); await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await page.waitForNetworkIdle({ idleTime: 500 }); };
  const stillOpen = () => page.evaluate(() => window.__box.isConnected && document.querySelector(".inline-confirm") === window.__box);
  await page.goto(`${APP}/#/p/lqa/a/${id}?tab=history`);
  await page.waitForSelector(`.vh-row[data-meta="${mv}"] button`);
  await page.waitForNetworkIdle({ idleTime: 300 });
  const openMeta = async () => {
    await page.evaluate((n) => document.querySelector(`.vh-row[data-meta="${n}"] button`).click(), mv);
    await page.waitForSelector(".inline-confirm button.confirm-go");
    await page.evaluate(() => { window.__box = document.querySelector(".inline-confirm"); });
  };
  // Details restore: Cancel after a deferred reload returns focus to the (redrawn) Restore button of that row.
  await openMeta();
  await backgroundReload();
  assert.equal(await stillOpen(), true, "the details confirmation is still open");
  await page.evaluate(() => [...document.querySelectorAll(".inline-confirm button")].find((b) => b.textContent === "Cancel").click());
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  await page.waitForNetworkIdle({ idleTime: 500 });
  assert.equal(await page.evaluate((n) => document.activeElement === document.querySelector(`.vh-row[data-meta="${n}"] .vh-side button`), mv), true, "focus is on the row's Restore button");
  // Again, and this time confirm it: it still works after the background reload.
  await openMeta();
  await backgroundReload();
  assert.equal(await stillOpen(), true);
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForSelector(`.vh-row[data-meta="${mv + 2}"]`);
  assert.equal((await owner.req("GET", docUrl(id))).body.artifact.title, "Survives");
  // Version restore: the same for the box in the open version.
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForSelector(".vh-body .muted.small");
  await page.waitForNetworkIdle({ idleTime: 300 });
  const openRev = async () => {
    await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
    await page.waitForSelector(".inline-confirm button.confirm-go");
    await page.evaluate(() => { window.__box = document.querySelector(".inline-confirm"); });
  };
  await openRev();
  await backgroundReload();
  assert.equal(await stillOpen(), true, "the version confirmation is still open");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  await page.waitForNetworkIdle({ idleTime: 500 });
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Restore this version", "focus is on the redrawn Restore button");
  await openRev();
  await backgroundReload();
  assert.equal(await stillOpen(), true);
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /Restored version 2 as version 4/.test(document.querySelector(".vh .msg").textContent));
  assert.equal((await owner.req("GET", docUrl(id))).body.body, "one\ntwo");
});

test("History shown twice in quick succession (first list still loading) ends with the list drawn", { skip }, async () => {
  const id = await threeVersions("Twice");
  const historyGet = (r) => r.method() === "GET" && new URL(r.url()).pathname === docUrl(id) + "/history" && !new URL(r.url()).search;
  await page.goto(`${APP}/#/p/lqa`); await page.waitForSelector("main h1");
  const held = await holdRequests(historyGet);
  try {
    await page.goto(`${APP}/#/p/lqa/a/${id}?tab=history`);
    for (let i = 0; i < 200 && !held.held.length; i++) await sleep(25);
    assert.equal(held.held.length, 1, "the first History load is in flight");
    await tab("History"); // a second load is asked for while the first runs
    await held.release();
  } finally { await held.stop(); }
  await page.waitForSelector('.vh-list .vh-row[data-rev="3"]', { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector(".vh-list").getAttribute("aria-busy") !== "true");
});

test("History shown twice quickly, the second list request failing: the error shows above the list the first request loaded (not an empty list)", { skip }, async () => {
  const id = await threeVersions("Twice failing");
  const historyGet = (r) => r.method() === "GET" && new URL(r.url()).pathname === docUrl(id) + "/history" && !new URL(r.url()).search;
  await page.goto(`${APP}/#/p/lqa`); await page.waitForSelector("main h1");
  // The first list request is held; once it is let through, the next one is answered with a server error.
  const held = []; let mode = "hold";
  const on = (r) => {
    if (r.isInterceptResolutionHandled()) return;
    if (!historyGet(r)) return r.continue();
    if (mode === "hold") return held.push(r);
    if (mode === "fail") { mode = "pass"; return r.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "Synthetic failure" } }) }); }
    r.continue();
  };
  await page.setRequestInterception(true); page.on("request", on);
  try {
    await page.goto(`${APP}/#/p/lqa/a/${id}?tab=history`);
    for (let i = 0; i < 200 && !held.length; i++) await sleep(25);
    assert.equal(held.length, 1, "the first History load is in flight");
    await tab("History"); // a second load is asked for while the first runs
    mode = "fail"; held.splice(0).forEach((r) => r.continue());
    await page.waitForFunction(() => /Synthetic failure/.test(document.querySelector(".vh .msg")?.textContent || ""), { timeout: 10000 });
  } finally { page.off("request", on); await page.setRequestInterception(false); }
  assert.equal(mode, "pass", "the second request was the one that failed");
  const shown = await page.evaluate(() => ({ rows: [...document.querySelectorAll(".vh-list .vh-row[data-rev]")].map((r) => r.dataset.rev), skeleton: !!document.querySelector(".vh-list .skel") }));
  assert.deepEqual(shown, { rows: ["3", "2", "1"], skeleton: false }, "the loaded versions are listed under the error");
});

test("a restore confirmed while History is still loading shows the restored version once that load ends (stale list answered last)", { skip }, async () => {
  const id = await threeVersions("Mid-load");
  const mv = (await owner.req("GET", docUrl(id))).body.artifact.meta_version;
  assert.equal((await owner.req("PATCH", docUrl(id), { expected_meta_version: mv, title: "Mid-load renamed" })).status, 200);
  const path = (r) => new URL(r.url()).pathname;
  const historyGet = (r) => r.method() === "GET" && path(r) === docUrl(id) + "/history" && !new URL(r.url()).search;
  const diffGet = (r) => r.method() === "GET" && path(r) === docUrl(id) + "/diff";
  // The page's own first-page list request is GET <doc>/history (no query); the owner's read of it is the same JSON.
  const latest = async () => (await owner.req("GET", docUrl(id) + "/history")).body;
  // The page has handled the restore's answer and asked History to reload (restoreMeta: fillMeta() shows the restored
  // title just before its load(); restoreRev: A.reload() shows "Saved - rev N" just before its load()).
  const restoredTitle = () => page.waitForFunction(() => document.querySelector("main h1")?.textContent === "Mid-load");
  const restoredRev = (n) => page.waitForFunction((n) => document.querySelector(".status")?.textContent === "Saved - rev " + n, {}, n);
  const waitHeld = async (h) => { for (let i = 0; i < 200 && !h.held.length; i++) await sleep(25); assert.equal(h.held.length, 1, "the load's request is held"); };
  const confirm = async () => { await page.waitForSelector(".inline-confirm button.confirm-go"); await page.evaluate(() => document.querySelector(".inline-confirm button.confirm-go").click()); };
  // A fresh document view each time (going to the same URL again would only be a same-document fragment change).
  const openFresh = async () => { await page.goto(`${APP}/#/p/lqa`); await page.waitForSelector("main h1"); await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`); };
  // What a person sees after a version restore: the restored version open as current, focused (as after any restore),
  // and no "doesn't exist" alert.
  const showsRestored = async (n) => {
    await page.waitForFunction((n) => { const h = document.querySelector(".vh-detail h2"); return h && h.textContent === "Version " + n + " (current)" && document.activeElement === h; }, { timeout: 10000 }, n);
    assert.equal(await page.$(".vh-detail .msg.error"), null, "no error in the version panel");
    assert.doesNotMatch(await page.$eval(".vh-detail", (d) => d.textContent), /doesn't exist/);
  };
  const clickRestoreVersion = () => page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());

  // 1-2. History shown again (a second load) while the person restores details, then a version: that load's list
  // is answered with the list as it was BEFORE the restore, after the restore is done, so it is drawn last.
  for (const kind of ["details", "version"]) {
    await openFresh();
    await page.waitForSelector(".vh-body .muted.small");
    await page.waitForSelector(`.vh-row[data-meta="${mv}"] button`);
    await page.waitForNetworkIdle({ idleTime: 300 });
    const before = await latest();
    const want = kind === "details" ? `.vh-row[data-meta="${before.meta_versions[0].version + 1}"]` : `.vh-row[data-rev="${before.revisions[0].rev + 1}"]`;
    const held = await holdRequests(historyGet);
    try {
      await tab("History");
      await waitHeld(held);
      if (kind === "details") await page.evaluate((n) => document.querySelector(`.vh-row[data-meta="${n}"] button`).click(), mv);
      else await clickRestoreVersion();
      await confirm();
      if (kind === "details") await restoredTitle(); else await restoredRev(before.revisions[0].rev + 1);
      await held.respondWith(before);
    } finally { await held.stop(); }
    await page.waitForSelector(want, { timeout: 10000 });
    if (kind === "version") await showsRestored(before.revisions[0].rev + 1);
  }
  // 3. The first load after opening the document: the list is drawn and version 2 opened, but the load still waits
  // for version 2's comparison; a restore confirmed then must still show up.
  {
    const before = await latest();
    const held = await holdRequests(diffGet);
    try {
      await openFresh();
      await waitHeld(held);
      await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
      await clickRestoreVersion();
      await confirm();
      await restoredRev(before.revisions[0].rev + 1);
      await held.release();
    } finally { await held.stop(); }
    await page.waitForSelector(`.vh-row[data-rev="${before.revisions[0].rev + 1}"]`, { timeout: 10000 });
    await showsRestored(before.revisions[0].rev + 1);
  }
  const end = await latest();
  assert.equal(end.meta_versions[0].title, "Mid-load");
});

test("a restore confirmed after the document changed underneath (another writer, picked up by a refresh) is refused", { skip }, async () => {
  const id = await threeVersions("Underneath");
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForSelector(".vh-body .muted.small");
  await page.waitForNetworkIdle({ idleTime: 300 });
  await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  // Another writer saves version 4; the page's refresh (window focus, as the 10s poll would) picks it up.
  assert.equal((await owner.req("PUT", docUrl(id), { expected_revision: 3, body: "one\ntwo\nthree\nfour" })).status, 200);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector(".status")?.textContent === "Saved - rev 4");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /The document changed \(now version 4\)\. The list is refreshed; try again\./.test(document.querySelector(".vh .msg")?.textContent || ""));
  const cur = (await owner.req("GET", docUrl(id))).body;
  assert.deepEqual([cur.revision.rev, cur.body], [4, "one\ntwo\nthree\nfour"], "no restore happened");
});

test("restore never discards text typed while its confirmation is open: it refuses and keeps the edit", { skip }, async () => {
  const id = await threeVersions("Busy");
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForSelector(".vh-body .muted.small");
  await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  // Autosave is held, so the typed text stays unsaved however long the steps below take.
  const saves = await holdRequests((r) => r.method() === "PUT" && new URL(r.url()).pathname === docUrl(id));
  try {
    // Without closing the confirmation: switch to Edit, type, then confirm the restore.
    await page.evaluate(() => { window.__go = document.querySelector(".inline-confirm button.confirm-go"); });
    await tab("Edit"); await page.waitForSelector(".cm-content", { visible: true });
    await page.click(".cm-content"); await page.keyboard.type("UNSAVED");
    assert.equal(await page.evaluate(() => window.__go.isConnected), true, "the confirmation is still open");
    await page.evaluate(() => window.__go.click());
    await page.waitForFunction(() => /Save or discard your local edits before restoring an older version/.test(document.querySelector(".vh .msg")?.textContent || ""));
    assert.equal((await owner.req("GET", docUrl(id))).body.revision.rev, 3, "nothing restored");
    assert.match(await page.$eval(".cm-content", (e) => e.textContent), /UNSAVED/);
    // Let the held save through: the text becomes version 4.
    await saves.release();
    await page.waitForFunction(() => document.querySelector(".status")?.textContent === "Saved - rev 4");
  } finally { await saves.stop(); }
  assert.match((await owner.req("GET", docUrl(id))).body.body, /UNSAVED/);
});

test("text typed while a restore is being saved is kept (not replaced by the restored version)", { skip }, async () => {
  const id = await threeVersions("In flight");
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForSelector(".vh-body .muted.small");
  // Hold the restore request (and autosave) so typing happens while the restore is in flight.
  const reqs = await holdRequests((r) => new URL(r.url()).pathname.startsWith(docUrl(id)) && (r.method() === "PUT" || (r.method() === "POST" && r.url().includes("/restore"))));
  try {
    await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
    await page.waitForSelector(".inline-confirm button.confirm-go");
    await page.click(".inline-confirm button.confirm-go");
    for (let i = 0; i < 50 && !reqs.held.some((r) => r.method() === "POST"); i++) await sleep(100);
    assert.ok(reqs.held.some((r) => r.method() === "POST"), "the restore request is held");
    await tab("Edit"); await page.waitForSelector(".cm-content", { visible: true });
    await page.click(".cm-content"); await page.keyboard.type("TYPED");
    // Release only the restore: it succeeds as version 4, and the page reloads the document.
    reqs.held.filter((r) => r.method() === "POST").forEach((r) => { reqs.held.splice(reqs.held.indexOf(r), 1); r.continue(); });
    await page.waitForFunction(() => /A newer revision \(rev 4\) exists on the server\. Your edits are kept/.test(document.body.innerText));
    assert.match(await page.$eval(".cm-content", (e) => e.textContent), /TYPED/, "typed text is still in the editor");
    assert.equal((await owner.req("GET", docUrl(id))).body.revision.rev, 4);
    // The held autosave (based on version 3) now meets version 4: the conflict view keeps the text.
    await reqs.release();
    await page.waitForSelector("#conflict-mine");
    assert.match(await page.$eval("#conflict-mine", (t) => t.value), /TYPED/);
  } finally { await reqs.stop(); }
});

test("after a reload, restoring the saved scroll position stops once something else scrolls the page (it doesn't pull the page back)", { skip }, async () => {
  const uid = (await owner.req("GET", "/api/me")).body.principal.id;
  const p2 = await browser.newPage();
  try {
    await p2.setViewport({ width: 1280, height: 700 });
    // As after a reload: a saved scroll position the page can't reach yet, so the app keeps retrying it for ~2s.
    // (The page is made tall so the retries really move it.)
    await p2.evaluateOnNewDocument((key) => {
      try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), hash: location.hash, y: 100000 })); } catch (e) {}
      document.addEventListener("DOMContentLoaded", () => { document.documentElement.style.minHeight = "20000px"; });
    }, "al:resume:" + uid);
    await p2.goto(`${APP}/#/p/lqa/a/${DOC}`);
    await p2.waitForSelector(".doc-meta");
    await p2.waitForFunction(() => window.scrollY > 1000, { timeout: 1500 });
    // Something else scrolls the page (the person, or a control scrolled into view): it must stay where it was put.
    await p2.evaluate(() => window.scrollTo(0, 0));
    await sleep(500);
    assert.ok(await p2.evaluate(() => window.scrollY) < 10, "the page was not pulled back to the saved position");
  } finally { await p2.close(); }
});

test("a project root with only folders says there are no documents here (not a blank area, not 'project is empty')", { skip }, async () => {
  await page.goto(`${APP}/#/p/lq-folders`);
  await page.waitForFunction(() => [...document.querySelectorAll(".fd-sub a")].some((a) => a.textContent === "Reports"));
  await page.waitForFunction(() => /No documents here yet\. Open a folder above, or create a document\./.test(document.querySelector("main, #app, body").innerText));
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /This project is empty/);
  // A folder that has only a subfolder says the same.
  await page.evaluate(() => [...document.querySelectorAll(".fd-sub a")].find((a) => a.textContent === "Reports").click());
  await page.waitForFunction(() => [...document.querySelectorAll(".fd-sub a")].some((a) => a.textContent === "2026"));
  await page.waitForFunction(() => /No documents here yet/.test(document.body.innerText));
});

test("the project address is labelled and explained, next to its copy-link button", { skip }, async () => {
  await page.goto(`${APP}/#/p/lqa`);
  await page.waitForSelector(".proj-addr:not([hidden]) code");
  const a = await page.$eval(".proj-addr", (p) => {
    const code = p.querySelector("code"), hint = document.getElementById(code.getAttribute("aria-describedby") || "-");
    return { text: p.innerText, label: p.querySelector(".proj-addr-label")?.textContent, hint: hint?.textContent, hintVisible: !!hint && hint.getClientRects().length > 0 };
  });
  assert.equal(a.label, "Address");
  assert.match(a.text, /Address\s*\/[a-z0-9-]+\/launch-qa/);
  // The explanation is visible text the address points to (not only a hover title).
  assert.equal(a.hintVisible, true);
  assert.match(a.hint, /link/i);
  assert.match(a.hint, /agents/i);
});

test("'Folder actions' is a plain toolbar label, not a bordered box that looks like a button", { skip }, async () => {
  await page.goto(`${APP}/#/p/lqa`);
  await page.waitForSelector(".fd-group .fd-label");
  const s = await page.$eval(".fd-group", (g) => { const c = getComputedStyle(g); return { border: c.borderTopWidth, bg: c.backgroundColor }; });
  assert.equal(s.border, "0px");
  assert.equal(s.bg, "rgba(0, 0, 0, 0)");
  // The narrow-screen menu keeps its popup box.
  await page.setViewport({ width: 390, height: 844 });
  await page.click(".fd-menu-btn");
  assert.notEqual(await page.$eval(".fd-group", (g) => getComputedStyle(g).borderTopWidth), "0px");
  await page.setViewport({ width: 1280, height: 900 });
});

test("on Search, no sidebar item claims to be the current page; the breadcrumb marks Search", { skip }, async () => {
  await page.goto(`${APP}/#/search`);
  await page.waitForFunction(() => document.querySelector("#crumbs [aria-current=page]")?.textContent === "Search");
  assert.equal(await page.$("#nav a[aria-current]"), null);
  await page.goto(`${APP}/#/`);
  await page.waitForFunction(() => document.querySelector("#nav a[aria-current=page]")?.dataset.nav === "home");
});

test("document page: every button, field and link has a computed accessible name (Preview, Edit, History with a version and its confirmation open, Comments, Details)", { skip }, async () => {
  const id = await threeVersions("Names");
  await page.goto(`${APP}/#/p/lqa/a/${id}`);
  await page.waitForSelector(".preview");
  await page.evaluate(() => { document.querySelector(".below details").open = true; });
  // Every visible control on the page (header, toolbar, tabs, panels, Details), named by Chrome's computed name.
  // A control the accessibility tree can't resolve counts as a failure, so the walk can't pass by checking nothing.
  const walk = async (where) => {
    const els = await page.$$("button, input:not([type=hidden]), textarea, select, a[href], [role=button], [role=tab], [contenteditable=true]");
    const bad = []; let checked = 0;
    for (const el of els) {
      // Rendered to the person: checkVisibility() also excludes the contents of a closed <details> (content-visibility),
      // which have layout boxes but no accessibility node.
      if (!(await el.evaluate((e) => e.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true }) && !e.closest("[inert]")))) continue;
      checked++;
      const node = await page.accessibility.snapshot({ root: el, interestingOnly: false });
      if (!node || !(node.name || "").trim()) bad.push(where + ": " + (node ? "" : "(no accessibility node) ") + (await el.evaluate((e) => e.outerHTML.slice(0, 160))));
    }
    return { bad, checked };
  };
  // Positive control: a nameless button is reported.
  await page.evaluate(() => { const b = Object.assign(document.createElement("button"), { id: "nameless-probe", type: "button" }); b.style.minWidth = b.style.minHeight = "24px"; document.querySelector(".titlebar").append(b); });
  const probe = await walk("probe");
  assert.ok(probe.bad.some((b) => b.includes("nameless-probe")), "the walk reports a nameless button");
  await page.evaluate(() => document.getElementById("nameless-probe").remove());
  const bad = [], counts = {};
  const run = async (where, min) => {
    assert.equal(await page.evaluate(() => document.querySelector(".below details").open), true, `${where}: Details is open`);
    const r = await walk(where); bad.push(...r.bad); counts[where] = r.checked;
    assert.ok(r.checked >= min, `${where}: checked ${r.checked} controls, expected at least ${min}`);
  };
  await run("preview + details", 10);
  await tab("Edit"); await page.waitForSelector(".cm-content", { visible: true });
  await run("edit", 8);
  // History with version 2 open (Restore, Compare with, Show full text, copy link) and its restore confirmation open.
  await page.goto(`${APP}/#/p/lqa/a/${id}?v=2`);
  await page.waitForSelector(".vh-body .muted.small");
  // Navigating redraws the page: open Details again so its fields are walked on this tab too.
  await page.evaluate(() => { document.querySelector(".below details").open = true; });
  await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  const shown = await page.evaluate(() => ({
    restore: [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"),
    compare: !!document.querySelector(".vh-detail select.vh-compare"),
    fullText: [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Show full text"),
    copyLink: !!document.querySelector(".vh-detail .vh-head button.icon"),
    confirm: document.querySelectorAll(".inline-confirm button").length === 2,
  }));
  assert.deepEqual(shown, { restore: true, compare: true, fullText: true, copyLink: true, confirm: true });
  await run("history", 12);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  await tab("Comments"); await page.waitForSelector(".com-text", { visible: true });
  await run("comments", 8);
  assert.deepEqual(bad, [], JSON.stringify(counts));
});

test("Publishing apps: several connections of one app are counted (active ones said apart) and each names its project and date", { skip }, async () => {
  await page.goto(`${APP}/#/settings/publishing`);
  await page.waitForSelector('article.conn[aria-label="Twice Connected"] .connection-summary');
  const c = await page.$eval('article.conn[aria-label="Twice Connected"]', (a) => ({
    count: a.querySelector(".connection-count")?.textContent,
    rows: [...a.querySelectorAll(".connection-summary > summary")].map((s) => s.textContent),
  }));
  assert.equal(c.count, "3 connections (2 active)");
  assert.equal(c.rows.length, 3);
  for (const r of c.rows) assert.match(r, /^Launch QA · (own folder|project root) · connected .+ · ID pub_/, r);
  assert.equal(c.rows.filter((r) => /\(revoked\)/.test(r)).length, 1);
  assert.equal(new Set(c.rows).size, 3);
});
