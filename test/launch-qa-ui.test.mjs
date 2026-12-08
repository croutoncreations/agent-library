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
const docUrl = (id) => `/api/projects/lq/artifacts/${id}`;

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["launch-qa-ui"] });
  APP = h.appUi;
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "lq", title: "Launch QA" })).status, 201);
  assert.equal((await owner.req("POST", "/api/projects", { id: "lq-folders", title: "Only folders" })).status, 201);
  assert.equal((await owner.req("POST", "/api/projects/lq-folders/folders", { path: "Reports/2026" })).status, 201);
  DOC = (await owner.req("POST", "/api/projects/lq/artifacts", { title: "Plan", body: "# Plan\n\nalpha\n\n```\ncode\n```\n" })).body.artifact_id;
  // One publishing app connected twice to the same project: two connections (two publisher IDs).
  const app = await h.registerApp({ display_name: "Twice Connected", redirect_uris: ["http://localhost:5173/cb"], origins: ["http://localhost:5173"] });
  await h.connectPublisher(app, { project_id: "lq", destination: "new", new_folder_name: "Exports" });
  await h.connectPublisher(app, { project_id: "lq", destination: "root", resume: "new" });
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

const tab = (label) => page.evaluate((l) => [...document.querySelectorAll("[role=tab]")].find((t) => t.textContent.trim() === l).click(), label);
const docMetaTime = () => page.$eval(".doc-meta time", (t) => Date.parse(t.dateTime));

test("document header: 'updated' follows each autosave and restore without a reload", { skip }, async () => {
  await page.goto(`${APP}/#/p/lq/a/${DOC}/edit`);
  await page.waitForSelector(".cm-content", { visible: true });
  const created = Date.parse((await owner.req("GET", docUrl(DOC))).body.artifact.updated_at);
  assert.equal(await docMetaTime(), created, "header starts at the stored time");
  await sleep(1500);
  await page.click(".cm-content"); await page.keyboard.type(" more");
  await page.waitForFunction(() => document.querySelector(".status")?.textContent === "Saved - rev 2");
  const afterSave = await docMetaTime();
  assert.ok(afterSave > created + 1000, `updated moved forward after autosave (${afterSave} vs ${created})`);
  assert.match(await page.$eval(".doc-meta", (e) => e.textContent), / · updated /);
  // Restore version 1 from History: the header shows the restore's time.
  await sleep(1500);
  await tab("History");
  await page.waitForSelector('.vh-row[data-rev="1"] button');
  await page.click('.vh-row[data-rev="1"] button');
  await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
  await page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /Restored version 1 as version 3/.test(document.querySelector(".vh .msg").textContent));
  const server = Date.parse((await owner.req("GET", docUrl(DOC))).body.artifact.updated_at);
  await page.waitForFunction((t) => Date.parse(document.querySelector(".doc-meta time").dateTime) === t, {}, server);
  assert.ok(server > afterSave);
});

test("restore asks in the page (not window.confirm): labelled buttons, focus moves in, Escape cancels and returns focus", { skip }, async () => {
  await page.goto(`${APP}/#/p/lq/a/${DOC}?v=2`);
  await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
  const clickRestore = () => page.evaluate(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version").click());
  await clickRestore();
  await page.waitForSelector(".inline-confirm[role=alertdialog]");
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
  assert.equal((await owner.req("GET", docUrl(DOC))).body.revision.rev, 3, "nothing restored on cancel");
  // Cancel button does the same; confirming restores.
  await clickRestore(); await page.waitForSelector(".inline-confirm");
  await page.evaluate(() => [...document.querySelectorAll(".inline-confirm button")].find((b) => b.textContent === "Cancel").click());
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
  await clickRestore(); await page.waitForSelector(".inline-confirm button.confirm-go");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => /Restored version 2 as version 4/.test(document.querySelector(".vh .msg").textContent));
  assert.deepEqual(nativeDialogs, [], "no native dialogs");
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
  await page.goto(`${APP}/#/p/lq`);
  await page.waitForSelector(".proj-addr:not([hidden]) code");
  const a = await page.$eval(".proj-addr", (p) => ({ text: p.innerText, title: p.querySelector("code").title, label: p.querySelector(".proj-addr-label")?.textContent }));
  assert.equal(a.label, "Address");
  assert.match(a.text, /Address\s*\/[a-z0-9-]+\/launch-qa/);
  assert.match(a.title, /link/i);
  assert.match(a.title, /agents/i);
});

test("'Folder actions' is a plain toolbar label, not a bordered box that looks like a button", { skip }, async () => {
  await page.goto(`${APP}/#/p/lq`);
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

test("document page: every button and field has an accessible name (Preview, Edit, History, Details)", { skip }, async () => {
  await page.goto(`${APP}/#/p/lq/a/${DOC}`);
  await page.waitForSelector(".preview pre");
  await page.evaluate(() => { document.querySelector(".below details").open = true; });
  const unnamed = async () => {
    const tree = await page.accessibility.snapshot({ interestingOnly: false });
    const out = [];
    (function walk(n) {
      if (["button", "textbox", "combobox", "searchbox", "checkbox", "radio", "link"].includes(n.role) && !(n.name || "").trim()) out.push(n.role);
      (n.children || []).forEach(walk);
    })(tree);
    return out;
  };
  assert.deepEqual(await unnamed(), [], "preview with Details open");
  await tab("Edit"); await page.waitForSelector(".cm-content", { visible: true });
  assert.deepEqual(await unnamed(), [], "edit tab");
  await tab("History"); await page.waitForSelector(".vh-list .vh-row");
  assert.deepEqual(await unnamed(), [], "history tab");
  const names = await page.$eval(".below details", (d) => [...d.querySelectorAll("input")].map((i) => i.labels[0]?.textContent.trim() || i.getAttribute("aria-label")));
  assert.ok(names.every(Boolean), JSON.stringify(names));
});

test("Publishing apps: several connections of one app are counted and each names its project and date", { skip }, async () => {
  await page.goto(`${APP}/#/settings/publishing`);
  await page.waitForSelector('article.conn[aria-label="Twice Connected"] .connection-summary');
  const c = await page.$eval('article.conn[aria-label="Twice Connected"]', (a) => ({
    count: a.querySelector(".connection-count")?.textContent,
    rows: [...a.querySelectorAll(".connection-summary > summary")].map((s) => s.textContent),
  }));
  assert.equal(c.count, "2 connections");
  assert.equal(c.rows.length, 2);
  for (const r of c.rows) assert.match(r, /^Launch QA · (own folder|project root) · connected .+ · ID pub_/, r);
  assert.notEqual(c.rows[0], c.rows[1]);
});
