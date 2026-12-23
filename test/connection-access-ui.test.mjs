// Owner UI for app access (docs/connection-access.md): real Chrome, local Wrangler, D1 and OAuth consent, synthetic data.
// The agent's link opens its own card with the project it asked for; nothing changes until the owner saves.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const skip = !(existsSync(CHROME) && existsSync(PUPPETEER)) && "Chrome not installed";
const OUT = "tmp/test-evidence/connection-access";
let h, owner, browser, page;
before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["connection-access-ui"] }); owner = await h.owner();
  for (const [id, title] of [["ui-notes", "Shared notes"], ["ui-launch", "Launch plan"], ["ui-recipes", "Recipes"]])
    assert.equal((await owner.req("POST", "/api/projects", { id, title })).status, 201);
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  page = await newPage();
});
after(async () => { await browser?.close(); await h?.stop(); });
async function newPage(ctx = browser) {
  const p = await ctx.newPage(); await p.setViewport({ width: 1280, height: 900 });
  const [name, value] = owner.cookie.split("="); await p.setCookie({ name, value, url: h.appUi });
  return p;
}
const shot = async (p, name) => {
  await p.screenshot({ path: `${OUT}/${name}-desktop.png` });
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: no sideways scrolling on a phone`);
  await p.evaluate(() => document.querySelector(".access-edit, .share-new")?.scrollIntoView({ block: "center" }));
  assert.deepEqual(await p.$$eval(".scope-row", (rs) => rs.filter((r) => r.scrollHeight > r.clientHeight + 1 || r.querySelector(".scope-name").offsetHeight > r.clientHeight).map((r) => r.textContent)), [], `${name}: text fits its row on a phone`);
  await p.screenshot({ path: `${OUT}/${name}-mobile.png` });
  await p.setViewport({ width: 1280, height: 900 });
};
const button = (p, scope, text) => p.evaluateHandle((s, t) => [...document.querySelectorAll(s + " button")].find((b) => b.textContent.trim() === t), scope, text);
const projectsOf = async (a) => (await a.call("list_projects", {})).data.projects.map((p) => [p.id, p.can_write]);

test("the link a blocked agent gives opens its card with that project first; saving unblocks the agent", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Claude" });
  await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Claude" });
  const id = (await agent.call("connection_info", {})).data.connection.id;
  const link = (await agent.call("list_artifacts", { project_id: "ui-launch" })).data.error.manage_access_url;
  await page.goto(link); await page.waitForSelector(".access-edit .scope-row");
  assert.equal(await page.$$eval(".access-edit", (e) => e.length), 1, "only the linked connection's editor opens");
  assert.ok(await page.$eval(".access-edit", (e, id) => e.closest("article").textContent.includes(id), id));
  assert.equal(await page.$eval(".access-edit .scope-row", (e) => e.querySelector(".scope-name").firstChild.textContent), "Launch plan");
  assert.equal(await page.$eval(".access-edit .scope-row.asked select", (e) => e.value), "", "the link never preselects access");
  assert.ok(await page.$eval(".access-edit .access-save", (e) => e.disabled), "nothing to save yet");
  assert.deepEqual(await projectsOf(agent), [["ui-notes", true]], "opening the link changes nothing");
  assert.equal(await page.$eval('#nav a[aria-current="page"]', (e) => e.dataset.nav), "connections");
  assert.ok(await page.$$eval(".access-host", (ds) => ds.every((d) => d.childElementCount || getComputedStyle(d).display === "none")), "closed editors leave no empty gap");
  await shot(page, "1-agent-link");
  await page.select(".access-edit .scope-row.asked select", "read");
  assert.match(await page.$eval(".access-edit .access-changes", (e) => e.textContent), /New access: Launch plan \(read\)/);
  await shot(page, "2-ready-to-save");
  await page.click(".access-edit .access-save");
  await page.waitForFunction(() => !document.querySelector(".access-edit") && /Access updated/.test(document.querySelector(".toast")?.textContent));
  assert.deepEqual(await projectsOf(agent), [["ui-notes", true], ["ui-launch", false]]);
  assert.equal((await agent.call("list_artifacts", { project_id: "ui-launch" })).isError, false);
  await shot(page, "3-saved");
});

test("a link to a project or connection that isn't there says so and offers no false choice", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Cursor" });
  const link = (await agent.call("list_artifacts", { project_id: "ui-typo" })).data.error.manage_access_url;
  await page.goto(link); await page.waitForSelector(".access-edit .scope-row");
  assert.equal(await page.$(".access-edit .asked"), null);
  assert.match(await page.$eval(".access-edit", (e) => e.textContent), /isn't in your library/);
  await shot(page, "4-unknown-project");
  await page.goto(h.appUi + "/connections/oac_missingmissing?project=ui-launch");
  await page.waitForFunction(() => /That connection isn't active/.test(document.querySelector("main").textContent));
  assert.equal(await page.$(".access-edit"), null);
});

test("a read-only app can't be offered editing", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "read" }, { clientName: "Reader" });
  await page.goto((await agent.call("list_projects", {})).data.manage_access_url); await page.waitForSelector(".access-edit .scope-row");
  assert.deepEqual(await page.$$eval(".access-edit select", (ss) => [...new Set(ss.flatMap((s) => [...s.options].map((o) => o.value)))]), ["", "read"]);
  assert.match(await page.$eval(".access-edit", (e) => e.textContent), /approved for reading only/);
  await shot(page, "5-read-only-app");
});

test("a refused save keeps the owner's choices and explains why", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Refused" });
  const url = (await agent.call("list_projects", {})).data.manage_access_url;
  await page.goto(url); await page.waitForSelector(".access-edit .scope-row");
  await page.select(".access-edit select[data-pid=ui-notes]", "");
  await page.click(".access-edit .access-save");
  await page.waitForFunction(() => /at least one project/.test(document.querySelector(".access-edit [role=alert]")?.textContent));
  assert.equal(await page.$eval(".access-edit select[data-pid=ui-notes]", (e) => e.value), "");
  assert.deepEqual(await projectsOf(agent), [["ui-notes", true]]);
});

test("creating a project offers to share it with connected apps, and skipping shares nothing", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "ChatGPT" });
  const id = (await agent.call("connection_info", {})).data.connection.id;
  const create = async (title) => {
    await page.goto(h.appUi + "/#/"); await page.goto(h.appUi + "/#/projects");
    await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "New project"));
    await (await button(page, "main", "New project")).click();
    await page.type('input[placeholder="Project name"]', title);
    await (await button(page, "form", "Create project")).click();
    await page.waitForSelector(".share-new .scope-row");
  };
  await create("Q3 planning");
  assert.match(await page.$eval(".share-new h2", (e) => e.innerText), /Q3 planning/, "the project name is shown as typed");
  assert.ok(await page.$$eval(".share-new select", (ss) => ss.every((s) => s.value === "")), "no app is preselected");
  await page.select(`.share-new select[data-cid="${id}"]`, "read_write");
  await shot(page, "6-share-new-project");
  await (await button(page, ".share-new", "Give access")).click();
  await page.waitForFunction(() => location.hash.startsWith("#/p/") && document.querySelector(".toast:not([hidden])")?.textContent === "Shared with 1 app");
  const pid = await page.evaluate(() => location.hash.slice(4));
  assert.deepEqual((await projectsOf(agent)).find(([p]) => p === pid), [pid, true]);
  await create("Kept private");
  await (await button(page, ".share-new", "Not now")).click();
  await page.waitForFunction(() => location.hash.startsWith("#/p/"));
  assert.equal((await projectsOf(agent)).length, 2);
});

test("sharing with several apps: a failure says which one, keeps what worked, and nothing can change mid-save", { skip }, async () => {
  const a = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "First app" }), b = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Second app" });
  const [ida, idb] = await Promise.all([a, b].map(async (x) => (await x.call("connection_info", {})).data.connection.id));
  const p = await newPage();
  await p.goto(h.appUi + "/#/projects");
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "New project"));
  await (await button(p, "main", "New project")).click();
  await p.type('input[placeholder="Project name"]', "Partly shared");
  await (await button(p, "form", "Create project")).click();
  await p.waitForSelector(".share-new .scope-row");
  assert.match(await p.$eval(".share-new .scope-row", (e) => e.textContent), /127\.0\.0\.1:5998/, "shows where the app returns to, not only its self-reported name");
  // The second app is disconnected elsewhere; the first request is held to look at the page mid-save.
  assert.equal((await owner.req("POST", `/api/connections/${idb}/revoke`, {})).status, 200);
  let release; const held = new Promise((r) => { release = r; });
  await p.setRequestInterception(true);
  p.on("request", async (r) => { if (r.method() === "PATCH") await held; r.continue(); });
  await p.select(`.share-new select[data-cid="${ida}"]`, "read"); await p.select(`.share-new select[data-cid="${idb}"]`, "read");
  await (await button(p, ".share-new", "Give access")).click();
  assert.ok(await p.$$eval(".share-new select, .share-new button", (es) => es.every((e) => e.disabled)), "everything waits while saving");
  release();
  await p.waitForFunction(() => /Second app/.test(document.querySelector(".share-new [role=alert]")?.textContent));
  assert.equal((await projectsOf(a)).length, 2);
  // Whichever order they were saved in, the page says what is shared and no longer offers "Not now".
  assert.match(await p.$eval(`.share-new select[data-cid="${ida}"]`, (e) => e.closest(".scope-row").textContent), /Shared/);
  assert.ok(await p.$eval(`.share-new select[data-cid="${ida}"]`, (e) => e.disabled));
  await (await button(p, ".share-new", "Open project")).click();
  await p.waitForFunction(() => location.hash.startsWith("#/p/"));
  await p.close();
});

test("a session that ends while sharing stops there and keeps the sign-in explanation", { skip }, async () => {
  await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "One" }); await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Two" });
  const p = await newPage(); let patches = 0;
  await p.goto(h.appUi + "/#/projects");
  await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent === "New project"));
  await (await button(p, "main", "New project")).click();
  await p.type('input[placeholder="Project name"]', "Session ends");
  await (await button(p, "form", "Create project")).click();
  await p.waitForSelector(".share-new .scope-row");
  await p.setRequestInterception(true);
  p.on("request", (r) => {
    if (r.method() !== "PATCH") return r.continue();
    patches++; r.respond({ status: 401, contentType: "application/json", body: '{"error":{"code":"unauthenticated","message":"Login required"}}' });
  });
  for (const cid of (await p.$$eval(".share-new select", (ss) => ss.map((s) => s.dataset.cid))).slice(0, 2)) await p.select(`.share-new select[data-cid="${cid}"]`, "read");
  await (await button(p, ".share-new", "Give access")).click();
  await p.waitForSelector('input[name="passphrase"]'); await new Promise((r) => setTimeout(r, 300));
  assert.equal(patches, 1); assert.match(await p.$eval("main", (e) => e.textContent), /session ended/i);
  await p.close();
});

test("projects with the same name are told apart by ID", { skip }, async () => {
  for (const id of ["ui-twin-one", "ui-twin-two"]) assert.equal((await owner.req("POST", "/api/projects", { id, title: "Twin" })).status, 201);
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Twins" });
  const p = await newPage();
  await p.goto((await agent.call("list_artifacts", { project_id: "ui-twin-two" })).data.error.manage_access_url);
  await p.waitForSelector(".access-edit .asked");
  assert.match(await p.$eval(".access-edit .callout", (e) => e.textContent), /Twin \(ui-twin-two\)/);
  assert.match(await p.$eval(".access-edit select[data-pid=ui-twin-one]", (e) => e.closest(".scope-row").textContent), /ui-twin-one/);
  await p.select(".access-edit .asked select", "read");
  assert.match(await p.$eval(".access-edit .access-changes", (e) => e.textContent), /Twin \(ui-twin-two\) \(read\)/);
  await p.close();
});

test("a hand-made link can't put its own text on the page or break it", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Crafty" });
  const id = (await agent.call("connection_info", {})).data.connection.id;
  for (const bad of ["ACTION%20REQUIRED%3A%20allow%20everything", "%ZZ"]) {
    const p = await newPage();
    await p.goto(`${h.appUi}/#/settings/apps?connection=${id}&project=${bad}`);
    await p.waitForSelector(".access-edit .scope-row");
    assert.equal(await p.$(".access-edit .callout"), null, "the bad project part is ignored; nothing from it is shown");
    assert.doesNotMatch(await p.$eval(".access-edit", (e) => e.textContent), /ACTION REQUIRED|%ZZ/);
    await p.close();
  }
});

test("leaving while connections load doesn't change the address of the next page", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Slow" });
  const p = await newPage(); let release; const held = new Promise((r) => { release = r; });
  await p.setRequestInterception(true);
  p.on("request", async (r) => { if (new URL(r.url()).pathname === "/api/access") await held; r.continue(); });
  await p.goto((await agent.call("list_projects", {})).data.manage_access_url);
  await p.waitForFunction(() => /Loading connections/.test(document.querySelector("main").textContent));
  await p.evaluate(() => { location.hash = "#/projects"; });
  await p.waitForFunction(() => document.querySelector("h1")?.textContent === "Projects");
  const done = p.waitForResponse((r) => new URL(r.url()).pathname === "/api/access");
  release(); await done; await new Promise((r) => setTimeout(r, 200));
  assert.equal(await p.evaluate(() => location.hash), "#/projects");
  await p.close();
});

test("with the installed app's service worker, the link still goes to the network so Cloudflare Access can keep it", { skip }, async () => {
  // A cached shell would move the link into the #fragment before Access asks for sign-in, and Access never sees that.
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Installed" });
  const link = (await agent.call("list_projects", {})).data.manage_access_url;
  const ctx = await browser.createBrowserContext(), p = await newPage(ctx);
  try {
    await p.goto(h.appUi + "/#/"); await p.evaluate(() => navigator.serviceWorker.ready.then(() => 1));
    await p.waitForFunction(() => !!navigator.serviceWorker.controller);
    await p.evaluate(async () => { for (const k of await caches.keys()) {
      const c = await caches.open(k);
      await c.put("/", new Response("<title>cached shell</title>", { headers: { "content-type": "text/html" } }));
      await c.put("/app.js", new Response("document.title = 'cached script'", { headers: { "content-type": "text/javascript" } }));
    } });
    await p.goto(link);
    assert.doesNotMatch(await p.title(), /cached/, "page and script both come from the network, so they are the same version");
    await p.waitForSelector(".access-edit .scope-row");
  } finally { await ctx.close(); }
});

test("the agent's link survives signing in", { skip }, async () => {
  const agent = await h.connectMcpAgent({ "ui-notes": "write" }, { clientName: "Signed out" });
  const link = (await agent.call("list_artifacts", { project_id: "ui-recipes" })).data.error.manage_access_url;
  const ctx = await browser.createBrowserContext(), p = await ctx.newPage();
  try {
    await p.goto(link); await p.waitForSelector('input[name="passphrase"]');
    await p.type('input[name="passphrase"]', h.passphrase()); await p.click("form button[type=submit]");
    await p.waitForSelector(".access-edit .scope-row.asked");
    assert.match(await p.$eval(".access-edit .asked", (e) => e.textContent), /Recipes/);
  } finally { await ctx.close(); }
});
