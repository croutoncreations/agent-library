// Diagrams in Markdown (docs/diagrams.md). Three layers:
//  1. Renderer unit tests on the exact module spliced into the runtime: ```mermaid fences are marked, escaped and
//     never carry the info string; every other fence is byte-identical to before.
//  2. The built Worker: the pinned diagram script is served same-origin, hash-named and immutable, and the app CSP
//     is unchanged (no inline styles, no new sources). The worker script, run headless, draws in strict mode.
//  3. Real Chrome against the real local runtime: diagrams draw as transparent images in light and dark mode
//     (no white box), follow a scheme change, fall back to source on errors, hostile labels never run, and the
//     source toggle and full-size view work. Screenshots go to tmp/test-evidence/.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import vm from "node:vm";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const DESKTOP = { width: 1280, height: 900, deviceScaleFactor: 1 };
const PIXEL9 = { width: 412, height: 923, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true };

const moduleSrc = readFileSync(new URL("../src/render/markdown.module.js", import.meta.url), "utf8");
const { renderMarkdown } = new Function("__name", moduleSrc + "; return { renderMarkdown };")((f) => f);
const FIXTURE = readFileSync(new URL("./fixtures/diagrams.md", import.meta.url), "utf8");
const WORKER = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");

test("renderer: ```mermaid fences are marked for the browser and stay escaped source", () => {
  assert.equal(renderMarkdown("```mermaid\nflowchart LR\n  A[\"<b>x</b>\"] --> B\n```"),
    '<pre data-diagram="mermaid"><code>flowchart LR\n  A[&quot;&lt;b&gt;x&lt;/b&gt;&quot;] --&gt; B</code></pre>');
  // Case-insensitive first word; anything after it (titles, attributes) is ignored and never copied out.
  assert.equal(renderMarkdown("```Mermaid {title=x}\nq\n```"), '<pre data-diagram="mermaid"><code>q</code></pre>');
  assert.equal(renderMarkdown("```  mermaid\" onload=alert(1)\nq\n```"), "<pre><code>q</code></pre>", "quote glued to the word: not mermaid");
  assert.equal(renderMarkdown("```mermaid onload=alert(1)\nq\n```"), '<pre data-diagram="mermaid"><code>q</code></pre>');
  assert.doesNotMatch(renderMarkdown("```mermaid onload=alert(1)\nq\n```"), /onload/);
});

test("renderer: every other fence renders exactly as before", () => {
  for (const info of ["", "js", "mermaidx", "mmd", "graphviz", "dot", "plantuml", "<script>"])
    assert.equal(renderMarkdown("```" + info + "\nline <1>\n```"), "<pre><code>line &lt;1&gt;</code></pre>", info || "(none)");
  // An unterminated fence still runs to the end of the document.
  assert.equal(renderMarkdown("```mermaid\nA-->B"), '<pre data-diagram="mermaid"><code>A--&gt;B</code></pre>');
});

test("renderer: the fixture has four diagram blocks and one ordinary code block", () => {
  const html = renderMarkdown(FIXTURE);
  assert.equal((html.match(/<pre data-diagram="mermaid">/g) || []).length, 4);
  assert.equal((html.match(/<pre><code>/g) || []).length, 1);
  assert.doesNotMatch(html, /<img|<script|<a /i, "hostile labels are escaped text");
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+=/i, "no event-handler attribute on any real tag");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

// The diagram module, evaluated alone (string constants only; no I/O).
const dgModule = (() => {
  const a = WORKER.indexOf("// src/diagrams.ts\n"), b = WORKER.indexOf("\n// src/ui.ts\n", a);
  assert.ok(a > 0 && b > a, "diagram module present before src/ui.ts (APP_JS reads its hash at load)");
  return vm.runInNewContext(WORKER.slice(a, b) + "\n({ js: DIAGRAM_JS, sha: DIAGRAM_JS_SHA256 })", {}, { timeout: 5000 });
})();

test("worker script: pinned Mermaid plus our glue, hash matches, licences kept", async () => {
  const { createHash } = await import("node:crypto");
  assert.equal(createHash("sha256").update(dgModule.js).digest("hex"), dgModule.sha);
  assert.ok(dgModule.js.startsWith("/*!\nThird-party notices for mermaid"), "Mermaid's bundled notices are kept");
  assert.match(dgModule.js, /data-mermaid-version|13\.0\.0/);
  assert.match(dgModule.js, /securityLevel: "strict"/);
});

test("worker script, run headless: strict mode drops HTML, scripts and javascript: links; errors are messages", async () => {
  const posted = [];
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, queueMicrotask, TextEncoder, TextDecoder, URL, performance });
  ctx.self = ctx; ctx.globalThis = ctx; ctx.postMessage = (m) => posted.push(m);
  vm.runInContext(dgModule.js, ctx, { timeout: 20000 });
  const ask = async (id, source, theme) => {
    ctx.onmessage({ data: { id, source, theme } });
    for (let i = 0; i < 200 && !posted.find((m) => m.id === id); i++) await new Promise((r) => setTimeout(r, 10));
    return posted.find((m) => m.id === id);
  };
  const hostile = await ask(1, 'flowchart LR\n X["<img src=x onerror=alert(1)> <script>alert(2)</script>"] --> Y\n click X "javascript:alert(3)"', "dark");
  assert.equal(hostile.ok, true);
  assert.doesNotMatch(hostile.svg, /<script|<img|<foreignObject|javascript:|<style/i);
  assert.doesNotMatch(hostile.svg, /<[^>]+\son[a-z]+=/i, "no event-handler attributes on any element");
  assert.match(hostile.svg, /^<svg [^>]*width="\d+(\.\d+)?" height="\d+(\.\d+)?"/, "root sized for use as an image");
  assert.doesNotMatch(hostile.svg.slice(0, 300), /width="100%"/);
  const dark = await ask(2, "flowchart LR\n A --> B", "dark"), light = await ask(3, "flowchart LR\n A --> B", "light");
  assert.match(dark.svg, /--mermaid-mainBkg,#18223a/, "dark palette"); assert.match(light.svg, /--mermaid-mainBkg,#eef3fe/, "light palette");
  assert.doesNotMatch(dark.svg, /<rect[^>]*width="100%"[^>]*fill="#fff/i, "no full-size white background");
  const bad = await ask(4, "flowchart LR\n A -->", "light");
  assert.equal(bad.ok, false); assert.equal(bad.code, "SYNTAX"); assert.match(bad.message, /line 2/);
  // useMaxWidth: false gives Mermaid's own numeric root size; it is replaced, never duplicated (valid XML).
  for (const [id, src] of [[8, "---\nconfig:\n  flowchart:\n    useMaxWidth: false\n---\nflowchart LR\n A --> B"], [9, '%%{init: {"sequence":{"useMaxWidth":false}}}%%\nsequenceDiagram\n A->>B: x']]) {
    const r = await ask(id, src, "light"), head = r.svg.slice(0, r.svg.indexOf(">"));
    assert.equal((head.match(/\swidth=/g) || []).length, 1, `case ${id}: one root width`);
    assert.equal((head.match(/\sheight=/g) || []).length, 1, `case ${id}: one root height`);
  }
  const huge = await ask(5, "x".repeat(60000), "light");
  assert.equal(huge.ok, false); assert.equal(huge.code, "LIMIT");
  // A diagram can't lower the security level or turn on HTML labels (init directive or front matter).
  for (const [id, src] of [[6, '%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%\nflowchart LR\n A["<b>x</b><img src=x onerror=alert(1)>"] --> B\n click A call alert()\n click B href "javascript:alert(1)"'],
    [7, "---\nconfig:\n  securityLevel: loose\n  flowchart:\n    htmlLabels: true\n---\nflowchart LR\n A[\"<b>x</b>\"] --> B\n click B href \"javascript:alert(1)\""]]) {
    const r = await ask(id, src, "light");
    assert.equal(r.ok, true, `case ${id}`);
    assert.doesNotMatch(r.svg, /<script|<img|<foreignObject|javascript:/i, `case ${id}: still strict`);
    assert.doesNotMatch(r.svg, /<[^>]+\son[a-z]+=/i, `case ${id}: no handler attributes`);
  }
});

let h, owner, browser, docId;
before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS.diagrams });
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "diagrams", title: "Diagrams" })).status, 201);
  docId = (await owner.req("POST", "/api/projects/diagrams/artifacts", { title: "Synthetic diagram shapes", body: FIXTURE })).body.artifact_id;
  if (haveChrome) browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await h?.stop(); });

test("server: preview marks diagrams; the diagram script is same-origin, immutable and the app CSP is unchanged", async () => {
  const pv = await owner.req("GET", `/api/projects/diagrams/artifacts/${docId}/preview`);
  assert.equal(pv.status, 200);
  assert.equal((pv.body.html.match(/<pre data-diagram="mermaid">/g) || []).length, 4);
  const url = `/diagram.${dgModule.sha.slice(0, 16)}.js`;
  const r = await fetch(h.appUi + url);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/javascript/);
  assert.match(r.headers.get("cache-control"), /immutable/);
  assert.equal(await r.text(), dgModule.js);
  const csp = r.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self';/); assert.match(csp, /style-src 'self';/); assert.match(csp, /worker-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal((await fetch(h.appUi + "/diagram.0000000000000000.js")).status === 200, false, "only the current hash is served");
  const app = await (await fetch(h.appUi + "/app.js")).text();
  assert.ok(app.includes(`var DIAGRAM_URL = "${url}";`));
});

async function open(vp, scheme) {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage();
  const errors = [], dialogs = [], requests = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  page.on("dialog", (d) => { dialogs.push(d.message()); d.dismiss(); });
  page.on("request", (r) => requests.push(r.url()));
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]);
  await page.setViewport(vp);
  const [cn, cv] = owner.cookie.split("="); await page.setCookie({ name: cn, value: cv, url: h.appUi });
  await page.goto(`${h.appUi}/#/p/diagrams/a/${docId}`);
  await page.waitForFunction(() => { const f = document.querySelectorAll(".preview figure.diagram"); return f.length === 4 && [...f].every((x) => x.dataset.state === "ok" || x.dataset.state === "error"); }, { timeout: 30000 });
  return { page, ctx, errors, dialogs, requests };
}
const state = (page) => page.evaluate(() => [...document.querySelectorAll(".preview figure.diagram")].map((f) => {
  const img = f.querySelector("img.diagram-img"), view = f.querySelector(".diagram-view"), r = img.getBoundingClientRect();
  return { state: f.dataset.state, alt: img.alt, src: img.getAttribute("src") || "", natural: [img.naturalWidth, img.naturalHeight], shown: !view.hidden && r.width > 0,
    sourceShown: !f.querySelector(".code-block, pre").closest("[hidden]") && !f.querySelector(".code-block").hidden,
    error: f.querySelector(".diagram-error").hidden ? "" : f.querySelector(".diagram-error").textContent, bg: getComputedStyle(img).backgroundColor,
    within: r.right <= document.querySelector(".preview").getBoundingClientRect().right + 0.5 };
}));
// Average colour of the rendered diagram area, from a screenshot (to prove there is no bright box in dark mode).
// Decoded in a blank page: the app's CSP (img-src 'self' blob:) rightly refuses data: images.
async function luminance(page, i) {
  const el = (await page.$$(".preview figure.diagram img.diagram-img"))[i];
  await el.scrollIntoView();
  const b64 = await el.screenshot({ encoding: "base64" });
  const blank = await page.browserContext().newPage();
  try { return await blank.evaluate(async (b64) => {
    const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
    const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const g = c.getContext("2d"); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data; let sum = 0, bright = 0;
    for (let k = 0; k < d.length; k += 4) { const l = 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2]; sum += l; if (l > 200) bright++; }
    return { mean: sum / (d.length / 4), brightShare: bright / (d.length / 4) };
  }, b64); } finally { await blank.close(); }
}

for (const scheme of ["light", "dark"]) {
  test(`desktop ${scheme}: diagrams draw as transparent images in the app palette; errors and hostile input are safe`, { skip: !haveChrome && "Chrome not installed" }, async () => {
    const { page, ctx, errors, dialogs, requests } = await open(DESKTOP, scheme);
    const s = await state(page);
    assert.deepEqual(s.map((x) => x.state), ["ok", "ok", "error", "ok"]);
    for (const i of [0, 1, 3]) {
      assert.ok(s[i].shown, `diagram ${i} visible`); assert.ok(!s[i].sourceShown, `diagram ${i} source hidden`);
      assert.match(s[i].src, /^blob:/); assert.ok(s[i].natural[0] > 50 && s[i].natural[1] > 20, `diagram ${i} has its own size ${s[i].natural}`);
      assert.equal(s[i].bg, "rgba(0, 0, 0, 0)", "image background is transparent"); assert.ok(s[i].within, "inside the reader column");
    }
    assert.equal(s[0].alt, "Diagram: Request path", "accTitle names the image");
    assert.match(s[1].alt, /^Diagram \(sequence/);
    assert.ok(s[2].sourceShown && /couldn't be drawn/.test(s[2].error) && /line 2/.test(s[2].error), "broken diagram: message + source");
    const lum = await luminance(page, 0);
    if (scheme === "dark") assert.ok(lum.mean < 80 && lum.brightShare < 0.12, `dark mode: no bright box (mean ${lum.mean.toFixed(0)}, bright ${(lum.brightShare * 100).toFixed(1)}%)`);
    else assert.ok(lum.mean > 170, `light mode: light canvas (mean ${lum.mean.toFixed(0)})`);
    await page.screenshot({ path: `tmp/test-evidence/diagrams-desktop-${scheme}.png`, fullPage: true });
    assert.deepEqual(dialogs, [], "nothing in a diagram ran");
    const origin = new URL(h.appUi).origin;
    assert.deepEqual(requests.filter((u) => /^https?:/.test(u) && new URL(u).origin !== origin), [], "no requests leave the app origin");
    assert.equal(requests.filter((u) => /\/diagram\.[0-9a-f]{16}\.js$/.test(u)).length, 1, "the renderer loads once per page");
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test("toggle, full size and a live scheme change", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await open(DESKTOP, "light");
  const toggle = await page.$(".preview figure.diagram .diagram-toggle");
  assert.equal(await toggle.evaluate((b) => b.textContent), "Show source");
  await toggle.click();
  let s = (await state(page))[0];
  assert.ok(!s.shown && s.sourceShown, "source shown");
  assert.equal(await toggle.evaluate((b) => b.textContent), "Show diagram");
  await toggle.click();
  assert.ok((await state(page))[0].shown);
  // Full size opens the media overlay with the same image; no "open original" for a page-made blob.
  await page.click(".preview figure.diagram .diagram-full-btn");
  await page.waitForSelector(".lightbox img.diagram-full");
  assert.equal(await page.$eval(".lightbox a[aria-label='Open original']", (a) => a.hidden), true);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".lightbox"));
  const before = (await state(page))[0].src;
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.waitForFunction((b) => { const i = document.querySelector(".preview figure.diagram img.diagram-img"); return i.getAttribute("src") !== b && i.complete && i.naturalWidth > 0; }, { timeout: 15000 }, before);
  const lum = await luminance(page, 0);
  assert.ok(lum.mean < 80, `redrawn dark (mean ${lum.mean.toFixed(0)})`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("browser clean-up keeps plain drawing and drops anything runnable or loading (defence in depth)", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const src = readFileSync(new URL("../src/diagrams/browser.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("var DG_DROP"), src.indexOf("function dgSetUrl"));
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage();
  const out = await page.evaluate((fn) => {
    const dgClean = new Function(fn + "; return dgClean;")();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="x()"><style>@import url(https://e.invalid/a.css)</style>' +
      '<script>alert(1)</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">h</div></foreignObject><set attributeName="href" to="javascript:alert(3)"/>' +
      '<a href=" jav&#x09;ascript:alert(2)"><text onclick="y">t</text></a><a xlink:href="data:text/html,x">d</a><rect fill="url(https://e.invalid/p)" filter="url(#f)"/>' +
      '<path marker-end="url(#m)" d="M0 0"/><a href="https://e.invalid/">ok</a><use href="#m"/></svg>';
    let bad = null; try { dgClean("<svg><unclosed"); } catch (e) { bad = e.message; }
    return { out: dgClean(svg), bad };
  }, fn);
  assert.doesNotMatch(out.out, /<script|foreignObject|<style|<set|onload|onclick|javascript|data:text|e\.invalid\/p|@import/i);
  assert.match(out.out, /<text>t<\/text>/); assert.match(out.out, /href="https:\/\/e\.invalid\/"/);
  assert.match(out.out, /marker-end="url\(#m\)"/); assert.match(out.out, /filter="url\(#f\)"/); assert.match(out.out, /<use href="#m"/);
  assert.match(out.bad || "", /couldn't be read/, "unparsable SVG fails instead of being shown");
  await ctx.close();
});

test("editor preview: refreshing in place releases the previous diagrams", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await open(DESKTOP, "light");
  const first = await page.$$eval(".preview figure.diagram img.diagram-img", (is) => is.map((i) => i.getAttribute("src")).filter(Boolean));
  assert.equal(first.length, 3);
  // Edit, then back to Preview: the preview is rebuilt in place; the old images' blob: URLs are revoked.
  await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Edit").click());
  await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Preview").click());
  await page.waitForFunction((old) => { const is = [...document.querySelectorAll(".preview figure.diagram img.diagram-img")].map((i) => i.getAttribute("src")).filter(Boolean); return is.length === 3 && is.every((s) => !old.includes(s)); }, { timeout: 15000 }, first);
  // A revoked blob: URL no longer loads as an image (img-src allows blob:; fetch would be refused by connect-src).
  const revoked = await page.evaluate(async (urls) => Promise.all(urls.map((u) => new Promise((res) => { const i = new Image(); i.onload = () => res(false); i.onerror = () => res(true); i.src = u; }))), first);
  assert.deepEqual(revoked, [true, true, true], "previous preview's images were released");
  assert.equal(await page.$$eval("figure.diagram", (f) => f.length), 4, "only the current preview's figures exist");
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("editor preview: refreshing while diagrams are still queued draws them all (no stuck figures)", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewport(DESKTOP);
  // Hold the renderer download so every diagram is still queued when the preview is rebuilt.
  let release; const held = new Promise((r) => { release = r; });
  await page.setRequestInterception(true);
  page.on("request", async (r) => { if (/\/diagram\.[0-9a-f]{16}\.js$/.test(r.url())) { await held; } r.continue(); });
  const [cn, cv] = owner.cookie.split("="); await page.setCookie({ name: cn, value: cv, url: h.appUi });
  await page.goto(`${h.appUi}/#/p/diagrams/a/${docId}`);
  await page.waitForFunction(() => document.querySelectorAll(".preview figure.diagram[data-state=loading]").length === 4);
  await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Edit").click());
  await page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Preview").click());
  await page.waitForFunction(() => document.querySelectorAll(".preview figure.diagram").length === 4);
  release();
  await page.waitForFunction(() => { const f = [...document.querySelectorAll(".preview figure.diagram")]; return f.length === 4 && f.every((x) => x.dataset.state === "ok" || x.dataset.state === "error"); }, { timeout: 30000 });
  assert.deepEqual(await page.$$eval(".preview figure.diagram", (f) => f.map((x) => x.dataset.state)), ["ok", "ok", "error", "ok"]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("offline copy: a saved document still draws its diagrams with the API unreachable", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page: first, ctx, errors } = await open(DESKTOP, "dark");
  await first.click('[aria-label="Make available offline"]');
  await first.waitForSelector('[aria-label^="Available offline"]');
  await first.close();
  // The renderer was fetched while saving; a new tab in the same profile now finds the app's API unreachable (the
  // page itself still loads). Interception is set before the tab loads anything (a tab that already runs the
  // diagram worker can't switch it on).
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.setViewport(DESKTOP);
  await page.setRequestInterception(true);
  page.on("request", (r) => (/\/api\/|\/auth\//.test(r.url()) ? r.abort("internetdisconnected") : r.continue()));
  await page.goto(`${h.appUi}/#/p/diagrams/a/${docId}`);
  await page.waitForFunction(() => /offline/i.test(document.querySelector("main")?.innerText || ""), { timeout: 20000 });
  await page.waitForFunction(() => { const f = document.querySelectorAll(".preview figure.diagram"); return f.length === 4 && [...f].every((x) => x.dataset.state === "ok" || x.dataset.state === "error"); }, { timeout: 30000 });
  const s = await state(page);
  assert.deepEqual(s.map((x) => x.state), ["ok", "ok", "error", "ok"]);
  assert.ok(s[0].shown && s[0].natural[0] > 50, "saved copy shows the drawn diagram");
  assert.equal(await page.$$eval(".preview figure.diagram", (fs) => fs.filter((f) => /not saved offline/.test(f.textContent)).length), 0, "diagram images are not treated as saved images");
  await page.screenshot({ path: "tmp/test-evidence/diagrams-offline-dark.png", fullPage: true });
  assert.deepEqual(errors.filter((e) => !/internetdisconnected|net::ERR/i.test(e)), []);
  await ctx.close();
});

test("Pixel 9 dark: wide diagrams stay readable and the page never scrolls sideways", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const { page, ctx, errors } = await open(PIXEL9, "dark");
  const m = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    views: [...document.querySelectorAll(".preview .diagram-view:not([hidden])")].map((v) => { const r = v.getBoundingClientRect(), p = document.querySelector(".preview").getBoundingClientRect(); return { contained: r.left >= p.left - 0.5 && r.right <= p.right + 0.5 }; }) }));
  assert.equal(m.overflow, 0);
  assert.ok(m.views.length === 3 && m.views.every((v) => v.contained));
  await page.screenshot({ path: "tmp/test-evidence/diagrams-pixel9-dark.png", fullPage: true });
  assert.deepEqual(errors, []);
  await ctx.close();
});
