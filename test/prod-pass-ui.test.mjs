// Production QA pass (2026-12-08) UI findings, in real Chrome against the real local runtime (App Connect harness with a
// stand-in OIDC owner): every Connections tab reachable on a phone, honest upload help, a "Page not found" state for
// unknown in-app addresses, invitation email wording, readable text and 44px touch targets on a phone, and in-page
// confirmations instead of the browser's confirm(). Synthetic data only.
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
const DESKTOP = { width: 1440, height: 900 };
const PHONE_390 = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const PHONE_320 = { width: 320, height: 658, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
let h, owner, browser, page, APP, DOC;
const nativeDialogs = [];

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["prod-pass-ui"] });
  APP = h.appUi;
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "ppq", title: "Prod pass" })).status, 201);
  DOC = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Notes", body: "# Notes\n\nalpha\n" })).body.artifact_id;
  if (!haveChrome) return;
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  page = await browser.newPage();
  await page.setViewport(DESKTOP);
  page.on("dialog", (d) => { nativeDialogs.push(d.message()); d.dismiss(); });
  const [cn, cv] = owner.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: APP });
  await page.goto(APP + "/#/"); await page.waitForSelector("#nav a");
});
after(async () => { await browser?.close(); await h?.stop(); });

// Every tab of a tab row is inside the viewport and inside its row's box (nothing clipped or scrolled out of view), and
// the page itself doesn't scroll sideways.
const tabRowFits = (sel) => page.evaluate((s) => {
  const row = document.querySelector(s), r = row.getBoundingClientRect();
  const tabs = [...row.querySelectorAll("a, button")].map((t) => { const b = t.getBoundingClientRect(); return { text: t.textContent, left: b.left, right: b.right, top: b.top }; });
  return {
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
    rowScrolls: row.scrollWidth > row.clientWidth + 1,
    outside: tabs.filter((t) => t.left < Math.max(0, r.left) - 0.5 || t.right > Math.min(innerWidth, r.right) + 0.5).map((t) => t.text),
    rows: new Set(tabs.map((t) => Math.round(t.top))).size, count: tabs.length,
  };
}, sel);

test("Connections tabs: every tab is visible without sideways scrolling at 390 and 320 (opened on the last tab directly); document, project and Settings tab rows unchanged", { skip }, async () => {
  for (const vp of [PHONE_390, PHONE_320]) {
    await page.setViewport(vp);
    for (const hash of ["#/settings/tokens", "#/settings/apps"]) {
      await page.goto(`${APP}/${hash}`);
      await page.waitForSelector('nav.tabs[aria-label="Connection types"] a[aria-current=page]');
      const m = await tabRowFits('nav.tabs[aria-label="Connection types"]');
      assert.equal(m.count, 4);
      assert.deepEqual(m.outside, [], `${vp.width} ${hash}: tabs outside the visible row`);
      assert.equal(m.rowScrolls, false, `${vp.width} ${hash}: the row hides tabs behind a scroll`);
      assert.ok(m.pageOverflow <= 0, `${vp.width} ${hash}: page overflows by ${m.pageOverflow}px`);
    }
    // The other rows: Settings and project tabs are fully visible; the document views keep their selected tab in view
    // and the page doesn't scroll sideways.
    await page.goto(`${APP}/#/settings/account`);
    await page.waitForSelector('nav.tabs[aria-label="Settings sections"] a[aria-current=page]');
    const settings = await tabRowFits('nav.tabs[aria-label="Settings sections"]');
    assert.deepEqual([settings.outside, settings.pageOverflow <= 0], [[], true], `${vp.width} Settings`);
    await page.goto(`${APP}/#/p/ppq`);
    await page.waitForSelector('nav.tabs[aria-label="Project views"] a[aria-current=page]');
    const proj = await tabRowFits('nav.tabs[aria-label="Project views"]');
    assert.deepEqual([proj.outside, proj.pageOverflow <= 0], [[], true], `${vp.width} project tabs`);
    await page.goto(`${APP}/#/p/ppq/a/${DOC}`);
    await page.waitForSelector('[role=tablist][aria-label="Document views"] [aria-selected=true]');
    const doc = await page.evaluate(() => {
      const row = document.querySelector('[role=tablist][aria-label="Document views"]'), r = row.getBoundingClientRect(), b = row.querySelector("[aria-selected=true]").getBoundingClientRect();
      return { selectedInView: b.left >= r.left - 0.5 && b.right <= r.right + 0.5, pageOverflow: Math.max(0, document.documentElement.scrollWidth - innerWidth), wraps: getComputedStyle(row).flexWrap };
    });
    assert.deepEqual(doc, { selectedInView: true, pageOverflow: 0, wraps: "nowrap" }, `${vp.width} document tabs`);
  }
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/settings/tokens`);
  await page.waitForSelector('nav.tabs[aria-label="Connection types"] a[aria-current=page]');
  const wide = await tabRowFits('nav.tabs[aria-label="Connection types"]');
  assert.deepEqual([wide.outside, wide.rows], [[], 1], "one row on a desktop");
});

test("upload help is true: other file types are kept as downloads; the picker doesn't filter them out, and one uploads", { skip }, async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = join(tmpdir(), "al-prod-pass-ui"); mkdirSync(dir, { recursive: true });
  const exe = join(dir, "qa-note.exe"); writeFileSync(exe, "synthetic qa note\n");
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/p/ppq`); await page.waitForSelector(".list li");
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Upload file").click());
  const input = await page.waitForSelector('input[type=file][aria-label="File to upload"]', { visible: true });
  const help = () => page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest(".card").querySelector("p").textContent);
  // The size limit is the workspace plan's (25 MB by default here), shown once the usage endpoint answers.
  await page.waitForFunction(() => /up to 25 MB\./.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest(".card").querySelector("p").textContent));
  const text = await help();
  assert.match(text, /^Images \(PNG, JPEG, WebP, GIF\), videos \(MP4, WebM\), PDF or other files, up to 25 MB\./);
  assert.match(text, /Other file types are kept as downloads \(not previewed\)\./);
  assert.match(text, /CSV or JSON data files \(UTF-8\), up to 10 MB\./);
  assert.equal(await input.evaluate((i) => i.accept), "", "no type filter on a new upload");
  await input.uploadFile(exe);
  await page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").querySelector("button[type=submit]").click());
  await page.waitForFunction(() => /Uploaded revision 1/.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").nextElementSibling.textContent));
  const list = (await owner.req("GET", "/api/projects/ppq/artifacts")).body.artifacts;
  const up = list.find((a) => a.title === "qa-note.exe");
  assert.ok(up, "uploaded as a document");
  const raw = await owner.req("GET", `/api/projects/ppq/artifacts/${up.id}/content`, undefined, { binary: true });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/octet-stream", "kept as a download");
});
