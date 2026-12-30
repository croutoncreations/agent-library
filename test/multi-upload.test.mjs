// Multi-file upload, drag-and-drop and .md/.html upload recognition in the browser app.
// Real Chrome against local wrangler dev with synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const DESKTOP = { width: 1280, height: 900, deviceScaleFactor: 1 };

const upDir = join(tmpdir(), "al-multi-upload-tests");
mkdirSync(upDir, { recursive: true });
const upFile = (name, content) => { const f = join(upDir, name); writeFileSync(f, content); return f; };

// Minimal valid 1x1 PNG (67 bytes).
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de" +
  "0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex"
);

let h, owner, browser, subFolderId;
before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["multi-upload"] });
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "upproj", title: "Uploads" })).status, 201);
  const f = await owner.req("POST", "/api/projects/upproj/folders", { name: "Notes" });
  assert.equal(f.status, 201);
  subFolderId = f.body.id ?? f.body.folder?.id;
  assert.ok(subFolderId);
  if (haveChrome) browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await h?.stop(); });

async function openProject(hashPath = "/#/p/upproj") {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.setViewport(DESKTOP);
  const [cn, cv] = owner.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: h.appUi });
  await page.goto(`${h.appUi}${hashPath}`);
  await page.waitForSelector(".page-head, .titlebar");
  return { page, ctx, errors };
}

test("single .md (with BOM) and .html uploads become Markdown and HTML artifacts, not binary blobs", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await openProject();
  try {
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Upload file").click());
    const input = await page.waitForSelector('input[type=file][aria-label="File to upload"]', { visible: true });
    assert.equal(await input.evaluate((i) => i.multiple), true, "new-item picker allows multiple files");

    // Upload a .md file with UTF-8 BOM.
    await input.uploadFile(upFile("meeting-notes.md", "\ufeff# Meeting Notes\n\n- Action one\n"));
    await page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").querySelector("button[type=submit]").click());
    await page.waitForFunction(() => /Uploaded revision 1/.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").nextElementSibling.textContent));

    // Upload an .html file.
    await input.uploadFile(upFile("summary.html", "<h1>Summary</h1><p>Hello world</p>"));
    await page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").querySelector("button[type=submit]").click());
    await page.waitForFunction(() => /Uploaded revision 1/.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").nextElementSibling.textContent));

    const list = (await owner.req("GET", "/api/projects/upproj/artifacts")).body.artifacts;
    const md = list.find((a) => a.title === "meeting-notes.md");
    const html = list.find((a) => a.title === "summary.html");
    assert.equal(md?.kind, "markdown", ".md recognized as markdown artifact");
    assert.equal(html?.kind, "html", ".html recognized as html artifact");

    const mdDoc = await owner.req("GET", `/api/projects/upproj/artifacts/${md.id}`);
    assert.equal(mdDoc.body.body, "# Meeting Notes\n\n- Action one\n", "BOM stripped from Markdown upload");
    const htmlDoc = await owner.req("GET", `/api/projects/upproj/artifacts/${html.id}`);
    assert.equal(htmlDoc.body.body, "<h1>Summary</h1><p>Hello world</p>");

    // Open the uploaded Markdown doc and verify it renders as a Markdown preview.
    await page.goto(`${h.appUi}/#/p/upproj/a/${md.id}`);
    await page.waitForSelector(".preview h1");
    assert.equal(await page.$eval(".preview h1", (el) => el.textContent), "Meeting Notes");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("multi-file picker uploads sequentially with per-file results and preserves succeeded items on partial failure", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await openProject();
  try {
    await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Upload file").click());
    const input = await page.waitForSelector('input[type=file][aria-label="File to upload"]', { visible: true });

    const f1 = upFile("batch-doc.md", "# Batch Doc\n");
    const f2 = upFile("batch-bad.csv", "a,b\n1,2,3\n");
    const f3 = upFile("batch-latin1.md", Buffer.from([0x23, 0x20, 0xe9, 0x0a]));
    const f4 = upFile("batch-page.html", "<p>Batch page</p>");
    const f5 = upFile("batch-pic.png", TINY_PNG);

    await input.uploadFile(f1, f2, f3, f4, f5);
    assert.equal(await page.$eval('input[aria-label="Title"]', (el) => el.disabled), true, "single-file title disabled for multi-file selection");
    await page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").querySelector("button[type=submit]").click());

    await page.waitForFunction(() => /Uploaded 3 of 5 files; 2 failed\./.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").nextElementSibling.textContent), { timeout: 15000 });

    const rows = await page.$$eval(".upload-queue .uq-item", (els) => els.map((li) => ({
      cls: li.className,
      status: li.querySelector(".uq-status")?.textContent?.trim(),
      kind: li.querySelector(".uq-kind")?.textContent?.trim(),
      link: li.querySelector("a")?.getAttribute("href") || null,
      text: li.textContent,
    })));
    assert.equal(rows.length, 5);
    assert.equal(rows.filter((r) => r.status === "Uploaded").length, 3);
    assert.equal(rows.filter((r) => r.status === "Failed").length, 2);
    assert.ok(rows.every((r) => !/\bnull\b/.test(r.text)), "no stringified null text in upload queue rows");
    assert.ok(rows.filter((r) => r.status === "Uploaded").every((r) => r.link && r.link.startsWith("#/p/upproj/a/")), "succeeded items link to their new artifacts");
    assert.match(rows[1].text, /Invalid CSV/);
    assert.match(rows[2].text, /UTF-8/);

    const list = (await owner.req("GET", "/api/projects/upproj/artifacts")).body.artifacts;
    assert.equal(list.find((a) => a.title === "batch-doc.md")?.kind, "markdown");
    assert.equal(list.find((a) => a.title === "batch-page.html")?.kind, "html");
    assert.equal(list.find((a) => a.title === "batch-pic.png")?.kind, "binary");
    assert.equal(list.find((a) => a.title === "batch-bad.csv"), undefined, "failed CSV not created");
    assert.equal(list.find((a) => a.title === "batch-latin1.md"), undefined, "failed non-UTF-8 Markdown not created");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("drag-and-drop multiple files onto a folder uploads them into that folder automatically", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await openProject(`/#/p/upproj/f/${subFolderId}`);
  try {
    // Upload card starts closed; dropping files on the folder view should open it and upload into subFolderId.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["# Dropped note\n"], "dropped-note.md", { type: "text/markdown" }));
      dt.items.add(new File(["<p>Dropped page</p>"], "dropped-page.html", { type: "text/html" }));
      dt.items.add(new File(['{"dropped":true}'], "dropped-data.json", { type: "application/json" }));
      const main = document.querySelector("main");
      main.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
      main.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
      main.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    });

    await page.waitForFunction(() => /Uploaded 3 files\./.test(document.querySelector(".upload-wrap .msg")?.textContent || ""), { timeout: 15000 });
    assert.equal(await page.$eval("main", (m) => m.classList.contains("drop-active")), false, "drop highlight cleared after drop");

    const list = (await owner.req("GET", `/api/projects/upproj/artifacts?folder_id=${subFolderId}`)).body.artifacts;
    const byTitle = Object.fromEntries(list.map((a) => [a.title, a]));
    assert.equal(byTitle["dropped-note.md"]?.kind, "markdown");
    assert.equal(byTitle["dropped-page.html"]?.kind, "html");
    assert.equal(byTitle["dropped-data.json"]?.kind, "json");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("replacing a binary file refuses .md and .html locally without altering the binary item", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const list = (await owner.req("GET", "/api/projects/upproj/artifacts")).body.artifacts;
  const png = list.find((a) => a.title === "batch-pic.png");
  assert.ok(png);
  const { page, ctx, errors } = await openProject(`/#/p/upproj/a/${png.id}`);
  try {
    await page.waitForSelector("details");
    await page.evaluate(() => { const d = [...document.querySelectorAll("details")].find((x) => /Replace with a new version/.test(x.textContent)); d.open = true; });
    const input = await page.$("details input[type=file]");
    assert.equal(await input.evaluate((i) => i.multiple), false, "replace form stays single-file");
    await input.uploadFile(upFile("wrong.md", "# Not an image"));
    await page.evaluate(() => [...document.querySelectorAll("details button[type=submit]")].find((b) => /Upload new version/.test(b.textContent)).click());
    await page.waitForFunction(() => /Markdown file; upload it as a new item instead/.test(document.querySelector("details .msg")?.textContent || ""));
    assert.equal((await owner.req("GET", `/api/projects/upproj/artifacts/${png.id}`)).body.revision.rev, 1, "binary artifact unchanged");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
