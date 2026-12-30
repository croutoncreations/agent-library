// Design pass (reader/editor, conflict, connections, settings): real Chrome against the real local runtime
// (loopback, synthetic data, App Connect harness with a stand-in OIDC owner). Verifies behaviour, not CSS:
// - reader opens rendered-first with readable line length and a quiet metadata line; missing docs show a state
// - a real 409 conflict keeps the local draft, announces itself, focuses "Your text" and offers only existing actions
// - Connections separates reader apps from publishing apps and shows the SERVER's saved access (incl. revoked state)
// - a registered-but-unconnected publisher is not shown as having access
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
let h, owner, browser, page, docId, APP, PUB;

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["design-reader"], vars: {
    CONNECTOR_DIRECTORY_LINKS: JSON.stringify({ claude: "https://claude.example.test/directory/agent-library" })
  } });
  APP = h.appUi;
  owner = await h.owner();
  for (const [id, title] of [["read-a", "Reading A"], ["read-b", "Reading B"], ["solo", "Solo"]]) assert.equal((await owner.req("POST", "/api/projects", { id, title })).status, 201);
  docId = (await owner.req("POST", "/api/projects/read-a/artifacts", { title: "Long read", body: "# Long read\n\n" + "word ".repeat(400) + "\n" })).body.artifact_id;
  await h.connectMcpAgent({ "read-a": "write", "read-b": "read" });
  const app = await h.registerApp({ display_name: "Publisher Connected", redirect_uris: ["http://localhost:5173/cb"], origins: ["http://localhost:5173"] });
  PUB = await h.connectPublisher(app, { project_id: "solo", destination: "new", new_folder_name: "Exports" });
  const put = await fetch(`${h.api}/app/files/summary/day.json`, { method: "PUT", body: '{"steps":1}',
    headers: { authorization: `Bearer ${PUB.access_token}`, "content-type": "application/json", "idempotency-key": "design-folder-put-1", "if-none-match": "*" } });
  assert.equal(put.status, 201);
  assert.equal((await owner.req("POST", "/api/projects/solo/artifacts", { title: "Loose note", body: "# Loose\n" })).status, 201);
  await h.registerApp({ display_name: "Publisher Unconnected", redirect_uris: ["http://localhost:5174/cb"], origins: [] });
  if (!haveChrome) return;
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const [cn, cv] = owner.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: APP });
  await page.goto(APP + "/#/"); await page.waitForSelector("#nav a");
});
after(async () => { await browser?.close(); await h?.stop(); });

test("reader: a document opened before project titles load shows the title once they arrive", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const ctx = await browser.createBrowserContext(); const p = await ctx.newPage();
  try {
    const [cn, cv] = owner.cookie.split("=");
    await p.setCookie({ name: cn, value: cv, url: APP });
    let holding = true; const held = [];
    await p.setRequestInterception(true);
    const hold = (r) => { if (r.isInterceptResolutionHandled()) return; if (holding && new URL(r.url()).pathname === "/api/projects") held.push(r); else r.continue(); };
    p.on("request", hold);
    await p.goto(`${APP}/#/p/read-a/a/${docId}`); await p.waitForSelector(".preview p");
    assert.match(await p.$eval(".doc-meta", (e) => e.textContent), /^Doc · read-a · updated /, "project id while titles are unknown");
    assert.ok(held.length >= 1);
    holding = false; held.forEach((r) => r.continue());
    await p.waitForFunction(() => /^Doc · Reading A · updated /.test(document.querySelector(".doc-meta").textContent));
    p.off("request", hold); await p.setRequestInterception(false);
  } finally { await ctx.close(); }
});

test("reader: rendered first, readable measure, quiet metadata; missing document shows a recoverable state", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/p/read-a/a/${docId}`); await page.waitForSelector(".preview p");
  const m = await page.evaluate(() => {
    const p = document.querySelector(".preview p"), cs = getComputedStyle(p);
    const ch = (() => { const s = document.createElement("span"); s.textContent = "0".repeat(100); s.style.font = cs.font; s.style.position = "absolute"; document.body.append(s); const w = s.getBoundingClientRect().width / 100; s.remove(); return w; })();
    return { chars: p.getBoundingClientRect().width / ch, tab: document.querySelector(".tabs button[aria-selected=true]").textContent, meta: document.querySelector(".doc-meta")?.textContent };
  });
  assert.equal(m.tab, "Preview");
  assert.ok(m.chars <= 80, `line length ~${Math.round(m.chars)}ch`);
  // The project title may arrive after the document (fetched in the background); the line must then show it.
  await page.waitForFunction(() => /^Doc · Reading A · updated /.test(document.querySelector(".doc-meta")?.textContent ?? ""), { timeout: 5000 })
    .catch(() => assert.fail(`metadata line: ${m.meta}`));
  await page.goto(`${APP}/#/p/read-a/a/art_doesnotexist000`);
  await page.waitForFunction(() => document.body.innerText.includes("This item isn't available"));
  assert.equal(await page.$eval(".state.error", (e) => e.getAttribute("role")), "alert");
  assert.ok(await page.evaluate(() => [...document.querySelectorAll("main a")].some((a) => a.textContent === "Back to project")));
});

test("conflict: real 409 keeps the local draft, announces, focuses 'Your text', no automatic merge", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/p/read-a/a/${docId}/edit`);
  await page.waitForFunction(() => window.__alActiveEditor && window.__alActiveEditor());
  const before = await owner.req("GET", `/api/projects/read-a/artifacts/${docId}`);
  // Someone else saves first.
  assert.equal((await owner.req("PUT", `/api/projects/read-a/artifacts/${docId}`, { expected_revision: before.body.revision.rev, body: before.body.body + "\nElsewhere.\n" })).status, 200);
  await page.evaluate(() => { const ed = window.__alActiveEditor(); ed.focus(); try { ed.setSelectionRange(ed.value.length, ed.value.length); } catch {} });
  await page.keyboard.type(" Mine-local-change");
  await page.waitForFunction(() => document.querySelector(".status")?.dataset.state === "conflict", { timeout: 15000 });
  const st = await page.evaluate(() => ({
    status: document.querySelector(".status").textContent, live: document.querySelector(".status").getAttribute("aria-live"),
    region: document.querySelector(".conflict")?.getAttribute("role"), heading: document.querySelector("#conflict-title")?.textContent,
    mine: document.querySelector("#conflict-mine")?.value, theirs: document.querySelector("#conflict-theirs")?.value,
    focused: document.activeElement?.id, buttons: [...document.querySelectorAll(".conflict button")].map((b) => b.textContent),
  }));
  assert.equal(st.status, "Conflict - not saved"); assert.equal(st.live, "polite"); assert.equal(st.region, "region");
  assert.match(st.heading, /Not saved/);
  assert.match(st.mine, /Mine-local-change/, "local draft kept");
  await page.waitForFunction(() => /Elsewhere\./.test(document.querySelector("#conflict-theirs").value));
  assert.doesNotMatch(await page.$eval("#conflict-theirs", (t) => t.value), /Mine-local-change/, "no automatic merge");
  assert.equal(st.focused, "conflict-mine");
  assert.deepEqual(st.buttons, ["Copy my text", "Load latest (discard mine)", "Save mine over latest"]);
  // Nothing was saved by the conflict itself.
  const after = await owner.req("GET", `/api/projects/read-a/artifacts/${docId}`);
  assert.equal(after.body.revision.rev, before.body.revision.rev + 1);
  assert.doesNotMatch(after.body.body, /Mine-local-change/);
  await page.evaluate(() => { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k.startsWith("al:draft:")) localStorage.removeItem(k); } });
});

test("connections: reader apps show the server's saved per-project access; revoking updates from the server", { skip: !haveChrome && "Chrome not installed" }, async () => {
  page.on("dialog", (d) => d.accept());
  await page.goto(`${APP}/#/settings/apps`); await page.waitForSelector("article.conn");
  const card = await page.$eval("article.conn", (c) => ({ name: c.getAttribute("aria-label"), access: [...c.querySelectorAll(".conn-access li")].map((l) => l.textContent), badge: c.querySelector(".badge").textContent }));
  assert.equal(card.name, "synthetic agent");
  assert.deepEqual(card.access.sort(), ["Reading A read & edit", "Reading B read"]);
  assert.equal(card.badge, "Active");
  assert.equal(await page.$eval("#nav a[aria-current=page]", (a) => a.dataset.nav), "connections");
  await page.evaluate(() => [...document.querySelectorAll("article.conn button")].find((b) => b.textContent === "Disconnect").click());
  await page.waitForFunction(() => document.body.innerText.includes("No active reader apps"));
  const api = await owner.req("GET", "/api/access");
  assert.equal(api.body.connections[0].status, "revoked");
  await page.evaluate(() => document.querySelector("input[type=checkbox]").click());
  await page.waitForFunction(() => document.querySelector("article.conn .badge")?.textContent === "Revoked");
  assert.match(await page.$eval("article.conn", (c) => c.innerText), /Had access to \(no longer active\)/);
});

test("connections: 'Connect an agent' is open on Reader apps with the MCP address, a copy button, per-client steps and guided setup; troubleshooting is collapsed and plain", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/settings/apps`); await page.waitForSelector(".connection-help");
  await page.evaluate(() => { window.copied = null; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s) => { window.copied = s; } } }); });
  const help = await page.$eval(".connection-help", (d) => ({ open: d.open, summary: d.querySelector(":scope > summary").textContent, text: d.innerText,
    url: d.querySelector(".onb-copy-text")?.textContent, codeLabel: d.querySelector(".onb-copy-text")?.getAttribute("aria-label") ?? null,
    copyLabel: d.querySelector(".onb-copy button")?.getAttribute("aria-label"), guided: !!d.querySelector('a[href="#/welcome"]'),
    trouble: [...d.querySelectorAll("details")].map((t) => ({ open: t.open, summary: t.querySelector("summary").textContent })) }));
  assert.equal(help.open, true, "open by default");
  assert.equal(help.summary, "Connect an agent");
  assert.equal(await page.$eval('.connection-help a[target="_blank"]', (a) => a.href), "https://claude.example.test/directory/agent-library");
  assert.equal(help.url, `${h.issuer}/mcp`);
  assert.equal(help.copyLabel, "Copy MCP address", "the button names what it copies");
  assert.equal(help.codeLabel, null, "the address itself is read as text, not relabelled");
  for (const step of ["Customize → Connectors → Add → Custom → Web", "Settings → Plugins (called Apps in some versions)", "developer mode",
    `Codex: Run codex mcp add agent-library --url ${h.issuer}/mcp, then codex mcp login agent-library.`, "Cursor", "remote MCP server"]) assert.ok(help.text.includes(step), step);
  assert.deepEqual(await page.$$eval(".connection-help .connect-steps code", (c) => c.map((e) => e.textContent)),
    [`codex mcp add agent-library --url ${h.issuer}/mcp`, "codex mcp login agent-library"], "each Codex command is its own code element, punctuation outside");
  assert.ok(help.guided, "links to guided setup");
  assert.deepEqual(help.trouble, [{ open: false, summary: "Troubleshooting" }]);
  await page.evaluate(() => document.querySelector(".connection-help .onb-copy button").click());
  await page.waitForFunction(() => window.copied !== null);
  assert.equal(await page.evaluate(() => window.copied), `${h.issuer}/mcp`);
  const trouble = await page.evaluate(() => { const t = document.querySelector(".connection-help details"); t.open = true; return t.innerText; });
  assert.match(trouble, /connection_info/);
  assert.match(trouble, /Edit projects/);
  for (const jargon of [/None proves/, /own destination only/, /external client's state/]) assert.doesNotMatch(help.text + trouble, jargon);
  // The other Connections tabs keep the panel collapsed.
  for (const tab of ["publishing", "api-keys", "tokens"]) {
    await page.goto(`${APP}/#/settings/${tab}`);
    await page.waitForFunction((tab) => document.querySelector('.tabs a[aria-current="page"]')?.getAttribute("href") === "#/settings/" + tab, {}, tab);
    assert.equal(await page.$eval(".connection-help", (d) => d.open), false, tab);
  }
});

// A signed-in page whose /api/me reports apiBase as the installation's API base (null: MCP_HOST unset).
async function pageWithApiBase(ctx, apiBase) {
  const p = await ctx.newPage();
  const [cn, cv] = owner.cookie.split("=");
  await p.setCookie({ name: cn, value: cv, url: APP });
  await p.evaluateOnNewDocument((apiBase) => {
    const real = window.fetch;
    window.fetch = async (...a) => {
      const r = await real(...a);
      if (new URL(String(a[0] instanceof Request ? a[0].url : a[0]), location.href).pathname !== "/api/me" || !r.ok) return r;
      const j = await r.json(); j.api_base = apiBase;
      return new Response(JSON.stringify(j), { status: r.status, headers: r.headers });
    };
  }, apiBase);
  return p;
}

test("connections: without an MCP address (MCP_HOST unset) the panel says so and who to ask, with no steps that need the address", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const ctx = await browser.createBrowserContext();
  try {
    const p = await pageWithApiBase(ctx, null);
    await p.goto(`${APP}/#/settings/apps`); await p.waitForSelector(".connection-help");
    const text = await p.$eval(".connection-help", (d) => d.innerText);
    assert.ok(text.includes("This installation hasn't set its MCP address (MCP_HOST). Ask whoever runs it."), text.slice(0, 300));
    assert.equal(await p.$(".connection-help .onb-copy"), null, "nothing to copy");
    assert.equal(await p.$(".connection-help .connect-steps"), null, "no per-client steps without an address");
    assert.doesNotMatch(text, /this address|paste the address/i);
  } finally { await ctx.close(); }
});

test("connections: at phone width (390x844) a long MCP address wraps in the copy box, the Codex commands and troubleshooting; nothing scrolls sideways", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const host = "mcp." + "synthetic".repeat(8) + ".example.test";
  const ctx = await browser.createBrowserContext();
  try {
    const p = await pageWithApiBase(ctx, `https://${host}/v1`);
    await p.setViewport({ width: 390, height: 844 });
    await p.goto(`${APP}/#/settings/apps`); await p.waitForSelector(".connection-help .onb-copy-text");
    await p.evaluate(() => { document.querySelector(".connection-help .connect-trouble").open = true; });
    assert.deepEqual(await p.$$eval(".connection-help .connect-trouble code", (c) => c.map((e) => e.textContent)), [`GET https://${host}/v1/connection-info`], "the API route is code, so it wraps");
    const m = await p.evaluate(() => {
      const box = document.querySelector(".connection-help .onb-copy-text");
      // Rendered lines of the text itself: one client rect per line box of a Range over the text node (padding-free).
      const r = document.createRange(); r.selectNodeContents(box);
      const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
      return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, text: box.textContent, boxLines: tops.size,
        boxFits: box.scrollWidth <= box.clientWidth };
    });
    assert.equal(m.text, `https://${host}/mcp`);
    assert.ok(m.scrollWidth <= m.innerWidth, `page scrolls sideways: ${m.scrollWidth} > ${m.innerWidth}`);
    assert.ok(m.boxLines > 1, `the address wraps (${m.boxLines} line)`);
    assert.ok(m.boxFits, "the address stays inside its box");
  } finally { await ctx.close(); }
});

test("connections: publishing apps are separate; only a connected publisher shows a destination", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/settings/publishing`);
  await page.waitForFunction(() => document.querySelectorAll("article.conn").length === 2);
  const cards = await page.$$eval("article.conn", (cs) => Object.fromEntries(cs.map((c) => [c.getAttribute("aria-label"), { badge: c.querySelector(".badge").textContent, access: [...c.querySelectorAll(".conn-access li")].map((l) => l.textContent), text: c.innerText }])));
  assert.equal(cards["Publisher Connected"].badge, "Active");
  assert.deepEqual(cards["Publisher Connected"].access, ["Solo own folder"]);
  assert.equal(cards["Publisher Unconnected"].badge, "Registered");
  assert.deepEqual(cards["Publisher Unconnected"].access, []);
  assert.match(cards["Publisher Unconnected"].text, /Not connected to any project yet/);
  assert.equal(await page.$eval(".tabs a[aria-current=page]", (b) => b.textContent), "Publishing apps");
});

test("project list: an app's folder is a subfolder row; opening it lists the app's files; search shows each item's folder", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/p/solo`);
  // The root lists the folder (above the documents) and only the root's own items.
  await page.waitForFunction(() => [...document.querySelectorAll(".fd-sub a")].some((a) => a.textContent === "Exports"));
  await page.waitForFunction(() => [...document.querySelectorAll("ul.list:not(.fd-sub) a")].some((a) => a.textContent === "Loose note"));
  assert.equal(await page.evaluate(() => [...document.querySelectorAll("ul.list:not(.fd-sub) li")].some((l) => l.textContent.includes("day.json"))), false);
  // The app's path summary/day.json is Exports/summary/day.json.
  await page.evaluate(() => [...document.querySelectorAll(".fd-sub a")].find((a) => a.textContent === "Exports").click());
  await page.waitForFunction(() => [...document.querySelectorAll(".fd-sub a")].some((a) => a.textContent === "summary"));
  await page.evaluate(() => [...document.querySelectorAll(".fd-sub a")].find((a) => a.textContent === "summary").click());
  await page.waitForFunction(() => [...document.querySelectorAll("ul.list:not(.fd-sub) li")].some((l) => l.textContent.includes("day.json")));
  // Project-wide search shows where each match lives.
  await page.goto(`${APP}/#/p/solo`);
  await page.waitForSelector(".toolbar input[type=search]");
  await page.type(".toolbar input[type=search]", "day");
  await page.waitForFunction(() => [...document.querySelectorAll("ul.list:not(.fd-sub) .meta")].some((m) => / · in Exports\/summary/.test(m.textContent)));
  // A project without folders shows no folder rows.
  await page.goto(`${APP}/#/p/read-b`);
  // read-b's view is drawn (its heading) and its list load has finished: viewList's load() renders the folder rows
  // first, then fetches the documents and only then clears aria-busy on the documents list. (The heading check keeps
  // the previous project's finished list from counting.) Then check the folder rows, so stray ones still fail.
  await page.waitForFunction(() => document.querySelector('h1[data-project-title="read-b"]')
    && !document.querySelector('ul.list[aria-label="Documents and files"]').hasAttribute("aria-busy"));
  assert.equal(await page.$eval(".fd-sub", (s) => s.hidden), true);
});

test("connections: API key project picker is one aligned list with a live selected count", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/settings/api-keys`); await page.waitForSelector(".scope-row");
  await page.evaluate(() => {
    [...document.querySelectorAll("details")].find((d) => d.querySelector("summary")?.textContent === "Create an API key").open = true;
  });
  const info = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll(".scope-row")];
    return { count: document.querySelector(".scope-count").textContent, on: rows.filter((r) => r.classList.contains("on")).length,
      selectLefts: new Set(rows.map((r) => Math.round(r.querySelector("select").getBoundingClientRect().left))).size,
      visibleRows: rows.filter((r) => { const b = r.querySelector("select").getBoundingClientRect(); return b.width > 0 && b.height > 0; }).length, n: rows.length };
  });
  const a = await info();
  assert.ok(a.n >= 2); assert.equal(a.count, "None selected"); assert.equal(a.on, 0);
  assert.equal(a.visibleRows, a.n, "measure the open, visible project picker rather than hidden zero-width controls");
  assert.equal(a.selectLefts, 1, "access selects share one column");
  await page.evaluate(() => { const s = document.querySelector(".scope-row select"); s.value = "read_write"; s.dispatchEvent(new Event("change")); });
  const b = await info();
  assert.equal(b.count, `1 of ${b.n} selected`); assert.equal(b.on, 1);
});

test("settings: own section; loading/error state for connections keeps nothing optimistic", { skip: !haveChrome && "Chrome not installed" }, async () => {
  await page.goto(`${APP}/#/settings/device`); await page.waitForFunction(() => document.body.innerText.includes("Storage limit"));
  assert.equal(await page.$eval("#nav a[aria-current=page]", (a) => a.dataset.nav), "settings");
  assert.equal(await page.$eval("main h1", (e) => e.textContent), "Settings");
  await page.setRequestInterception(true);
  const fail = (r) => (new URL(r.url()).pathname === "/api/access" ? r.respond({ status: 503, contentType: "application/json", body: '{"error":{"code":"unavailable","message":"Synthetic outage"}}' }) : r.continue());
  page.on("request", fail);
  await page.goto(`${APP}/#/settings/apps`);
  await page.waitForFunction(() => document.body.innerText.includes("Connections couldn't load"));
  assert.match(await page.$eval(".state.error", (e) => e.innerText), /No access was changed/);
  assert.equal(await page.$("article.conn"), null, "no cards rendered from a failed load");
  page.off("request", fail); await page.setRequestInterception(false);
});

test("Claude setup verifies authenticated MCP use before closing a dedicated popup", { skip: !haveChrome }, async () => {
  await h.connectMcpAgent({ "read-a": "read" }, { clientName: "Other reader" });
  await page.goto(APP + "/#/settings/device");
  await page.waitForSelector("#nav [data-nav=settings][aria-current]");
  await page.goto(APP + "/#/settings/apps");
  await page.waitForSelector('article.conn[aria-label="Other reader"]');
  await page.evaluate(() => [...document.querySelectorAll('article.conn[aria-label="Other reader"] button')].find((b) => b.textContent === "Rename").click());
  await page.keyboard.type("Work in progress");
  const link = await page.waitForSelector('.connection-help a[href="#/welcome/claude"]');
  const popup = new Promise((resolve) => page.once("popup", resolve));
  await link.click();
  const setup = await popup;
  try {
    await setup.waitForSelector(".onb-steps a");
    assert.equal(await setup.$eval(".onb-steps a", (a) => a.href), "https://claude.example.test/directory/agent-library");
    const agent = await h.connectMcpAgent({ "read-a": "read" }, { clientName: "Claude", redirect: "https://claude.ai/api/mcp/auth_callback" });
    await setup.click(".onb-wait-row button");
    await setup.waitForFunction(() => document.body.textContent.includes("No new connection from Claude"));
    assert.equal((await agent.call("list_projects", {})).isError, false);
    await setup.waitForFunction(() => document.querySelector("h1")?.textContent === "Claude is connected", { timeout: 10000 });
    await setup.waitForFunction(() => !document.body.textContent.includes("No new connection from Claude"));
    const closed = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      setup.once("close", () => { clearTimeout(timer); resolve(true); });
    });
    assert.ok(closed, "the verified setup popup closed");
    assert.equal(page.isClosed(), false);
    assert.equal(await page.$eval(".conn-editor input", (el) => el.value), "Work in progress");
    await page.evaluate(() => [...document.querySelectorAll(".conn-editor button")].find((b) => b.textContent === "Cancel").click());
    await page.waitForSelector('article.conn[aria-label="Claude"]', { timeout: 5000 });
  } finally { if (!setup.isClosed()) await setup.close(); }
});
