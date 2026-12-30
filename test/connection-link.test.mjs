// The access link (docs/architecture.md#agent-access): an agent that can't use a project gets a link to its own
// connection's page, where a person who manages the connection chooses the access. Real local runtime, DCR + consent,
// the MCP endpoint and Chrome. Synthetic people and documents only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const skip = !(existsSync(CHROME) && existsSync(PUPPETEER)) && "Chrome not installed";
const OUT = new URL("../tmp/test-evidence/connection-link", import.meta.url).pathname;

let h, owner, bob, WS, TEAMP, BOBS, browser;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", h.dir, "--json", "--command", q],
  { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1", NO_COLOR: "1" } }))[0].results;
const connect = async (grants, name) => {
  const agent = await h.connectMcpAgent(grants, { clientName: name });
  return { agent, id: (await agent.call("connection_info", {})).data.connection.id };
};
const projectsOf = async (agent) => (await agent.call("list_projects", {})).data.projects.map((p) => [p.id, p.can_write]);
const blocked = async (agent, project_id) => (await agent.call("list_artifacts", { project_id })).data.error;
const add = (id, list, who = owner) => who.req("PATCH", `/api/connections/${id}/projects`, { add: list });

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["connection-link"] });
  owner = await h.owner();
  for (const [id, title] of [["lnk-notes", "Shared notes"], ["lnk-plan", "Launch plan"], ["lnk-recipes", "Recipes"]]) ok(await owner.req("POST", "/api/projects", { id, title }), 201);
  await h.connectMcpAgent({ "lnk-notes": "read" }, { clientName: "link" }); // first-connection rule: the sign-in is the owner's
  bob = await h.person("bob");
  WS = ok(await bob.req("POST", "/api/workspaces", { name: "Team" }), 201).id;
  TEAMP = ok(await bob.req("POST", "/api/projects", { title: "Team plan", workspace_id: WS }), 201).id;
  BOBS = ok(await bob.req("POST", "/api/projects", { title: "Bob's secret" }), 201);
  const inv = ok(await bob.req("POST", `/api/workspaces/${WS}/invites`, { email: "owner@example.test", role: "admin" }), 201);
  ok(await owner.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
  if (skip) return;
  mkdirSync(OUT, { recursive: true });
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await h?.stop(); });

test("a blocked agent gets the link to its own access page; hidden, foreign and nonexistent projects look the same", async () => {
  const { agent, id } = await connect({ "lnk-notes": "write" }, "Blocked");
  const page = `${h.appUi}/connections/${id}`;
  for (const tool of ["list_projects", "connection_info"]) assert.equal((await agent.call(tool, {})).data.manage_access_url, page, tool);
  const hidden = await blocked(agent, "lnk-plan");
  assert.equal(hidden.code, "not_found"); assert.equal(hidden.manage_access_url, `${page}?project=lnk-plan`);
  assert.match(hidden.next_action, /same call/); assert.doesNotMatch(JSON.stringify(hidden), /Launch plan/);
  const as = (e, from) => JSON.parse(JSON.stringify(e).replaceAll(from, "lnk-plan"));
  assert.deepEqual(as(await blocked(agent, "lnk-nope"), "lnk-nope"), hidden);
  assert.deepEqual(as(await blocked(agent, BOBS.id), BOBS.id), hidden, "someone else's project");
  // By address: the link repeats what the agent sent, never the id it resolves to, which would confirm the project.
  const real = await blocked(agent, BOBS.path), fake = await blocked(agent, "no-such/project");
  assert.equal(real.manage_access_url, `${page}?project=${encodeURIComponent(BOBS.path)}`);
  assert.doesNotMatch(JSON.stringify(real), new RegExp(BOBS.id));
  assert.deepEqual(JSON.parse(JSON.stringify(real).replaceAll(encodeURIComponent(BOBS.path), "X")), JSON.parse(JSON.stringify(fake).replaceAll(encodeURIComponent("no-such/project"), "X")));
  assert.equal((await blocked(agent, "x&project=lnk-plan#\"><b>")).manage_access_url, page, "text that can't name a project stays out of the link");
  for (const ref of ["lnk-plan", BOBS.path]) {
    const e = (await agent.call("search_artifacts", { query: "plan", project_ids: [ref] })).data.error;
    assert.equal(e.code, "not_found"); assert.equal(e.manage_access_url, `${page}?project=${encodeURIComponent(ref)}`);
    assert.doesNotMatch(JSON.stringify(e), new RegExp(BOBS.id));
  }
});

test("an agent with no projects, and one with a read-only project, get the link too", async () => {
  const none = await connect({}, "Empty");
  assert.equal((await none.agent.call("list_projects", {})).data.manage_access_url, `${h.appUi}/connections/${none.id}`);
  assert.equal((await blocked(none.agent, "lnk-plan")).manage_access_url, `${h.appUi}/connections/${none.id}?project=lnk-plan`);
  const ro = await connect({ "lnk-notes": "write", "lnk-plan": "read" }, "Read only here");
  const e = (await ro.agent.call("create_markdown", { project_id: "lnk-plan", title: "T", body: "x", idempotency_key: "k-12345678", change_note: "n" })).data.error;
  assert.equal(e.code, "forbidden"); assert.equal(e.manage_access_url, `${h.appUi}/connections/${ro.id}?project=lnk-plan`);
});

test("adding projects leaves the others alone, whatever changed meanwhile, and obeys the same rules as editing", async () => {
  const { agent, id } = await connect({ "lnk-notes": "write" }, "Adder");
  const cursor = (await agent.call("list_changes", { project_id: "lnk-notes" })).data.next_cursor;
  // Two people add at the same moment: both stay.
  const both = await Promise.all([add(id, [{ project_id: "lnk-plan", access: "read" }]), add(id, [{ project_id: "lnk-recipes", access: "read_write" }])]);
  assert.deepEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both.map((r) => r.body)));
  assert.deepEqual((await projectsOf(agent)).sort(), [["lnk-notes", true], ["lnk-plan", false], ["lnk-recipes", true]]);
  assert.equal((await agent.call("list_changes", { project_id: "lnk-notes", cursor })).isError, false, "untouched projects keep their checkpoint");
  // Adding never lowers access that is already there.
  ok(await add(id, [{ project_id: "lnk-recipes", access: "read" }]));
  assert.deepEqual((await projectsOf(agent)).find(([p]) => p === "lnk-recipes"), ["lnk-recipes", true]);
  // The creator can add a project from another workspace they belong to; Bob (admin of WS only) cannot add Personal projects.
  ok(await add(id, [{ project_id: TEAMP, access: "read" }]));
  assert.deepEqual((await projectsOf(agent)).find(([p]) => p === TEAMP), [TEAMP, false]);
  assert.equal((await add(id, [{ project_id: "lnk-plan", access: "read_write" }], bob)).status, 404, "Bob can't add Owner's Personal project");
  // Remove TEAMP so the 50-project bulk check below starts from 3 projects.
  ok(await owner.req("PUT", `/api/connections/${id}/projects`, { projects: [{ project_id: "lnk-notes", access: "read_write" }, { project_id: "lnk-plan", access: "read" }, { project_id: "lnk-recipes", access: "read_write" }] }));
  assert.equal((await add(id, [{ project_id: BOBS.id, access: "read" }])).status, 404);
  assert.equal((await add(id, [{ project_id: "lnk-plan", access: "read" }], bob)).status, 404, "not Bob's connection");
  for (const bad of [undefined, [], "all", [{ project_id: "lnk-plan" }], [{ project_id: "lnk-plan", access: "none" }]]) assert.equal((await add(id, bad)).status, 400, JSON.stringify(bad));
  const asAgent = await fetch(`${h.appUi}/api/connections/${id}/projects`, { method: "PATCH", headers: { authorization: `Bearer ${agent.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ add: [{ project_id: "lnk-plan", access: "read_write" }] }) });
  assert.ok([401, 403, 404].includes(asAgent.status));
  // 50 projects at most, also when added one at a time.
  sql(`INSERT INTO projects (id, owner_id, title, created_at, workspace_id) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<48) SELECT 'lnk-bulk-' || i, owner_id, 'Bulk ' || i, '2026-01-02', workspace_id FROM n, projects WHERE projects.id = 'lnk-notes'`);
  try {
    ok(await add(id, Array.from({ length: 47 }, (_, i) => ({ project_id: `lnk-bulk-${i + 1}`, access: "read" }))));
    assert.equal((await add(id, [{ project_id: "lnk-bulk-48", access: "read" }])).status, 400);
    assert.equal((await projectsOf(agent)).length, 50);
  } finally { sql("DELETE FROM oauth_connection_projects WHERE project_id LIKE 'lnk-bulk-%'"); sql("DELETE FROM projects WHERE id LIKE 'lnk-bulk-%'"); }
});

test("adding: upgrades, roles, suspension, ended connections, audits, and a workspace admin managing someone else's app", async () => {
  const { agent, id } = await connect({ "lnk-notes": "read" }, "Upgrader");
  ok(await add(id, [{ project_id: "lnk-notes", access: "read_write" }]));
  assert.deepEqual(await projectsOf(agent), [["lnk-notes", true]], "the connection-level switch follows");
  assert.deepEqual(ok(await add(id, [{ project_id: "lnk-notes", access: "read" }])).added, []);
  assert.deepEqual(sql(`SELECT project_id, result FROM audits WHERE action = 'oauth.scope' AND object_id = '${id}'`), [{ project_id: "lnk-notes", result: "ok:changed:read_write" }]);
  const team = await connect({ [TEAMP]: "read" }, "Owner's team app");
  const P2 = ok(await bob.req("POST", "/api/projects", { title: "Second", workspace_id: WS }), 201).id;
  ok(await add(team.id, [{ project_id: P2, access: "read" }], bob));
  const me = ok(await owner.req("GET", "/api/me")).principal.id;
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${me}`, { role: "viewer" }));
  try {
    const r = await add(team.id, [{ project_id: P2, access: "read_write" }], bob);
    assert.equal(r.status, 403); assert.match(r.body.error.message, /person who connected this app/, "Bob is told whose role it is");
  } finally { ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${me}`, { role: "admin" })); }
  sql(`UPDATE workspaces SET status = 'suspended' WHERE id = '${WS}'`);
  try { assert.equal((await add(team.id, [{ project_id: P2, access: "read_write" }])).status, 403); }
  finally { sql(`UPDATE workspaces SET status = 'active' WHERE id = '${WS}'`); }
  const g = ok(await owner.req("POST", "/api/projects/lnk-notes/grants", { label: "g", can_write: true }), 201);
  const asGrant = await fetch(`${h.appUi}/api/connections/${id}/projects`, { method: "PATCH", headers: { authorization: `Bearer ${g.token}`, "content-type": "application/json" }, body: JSON.stringify({ add: [{ project_id: "lnk-plan", access: "read" }] }) });
  assert.equal(asGrant.status, 403);
  assert.equal((await owner.req("PATCH", `/api/connections/${id}/projects`, { add: [{ project_id: "lnk-plan", access: "read" }] }, { noCsrf: true })).status, 403);
  ok(await owner.req("POST", `/api/connections/${id}/revoke`, {}));
  assert.equal((await add(id, [{ project_id: "lnk-plan", access: "read" }])).status, 409);
});

test("adding a project keeps edit access to one in Recently deleted, for when it is restored", async () => {
  const gone = ok(await owner.req("POST", "/api/projects", { title: "Back soon" }), 201).id;
  const { agent, id } = await connect({ [gone]: "write" }, "Restorer");
  ok(await owner.req("DELETE", `/api/projects/${gone}`, { confirm_title: "Back soon" }));
  ok(await add(id, [{ project_id: "lnk-plan", access: "read" }]));
  ok(await owner.req("POST", `/api/projects/${gone}/restore`, {}));
  assert.deepEqual((await projectsOf(agent)).find(([p]) => p === gone), [gone, true]);
});

test("adding access that someone removes at the same moment is a conflict, never a false success", async () => {
  const { id } = await connect({ "lnk-notes": "write", "lnk-plan": "read" }, "Racer");
  // Stands in for the other person: lnk-notes goes away after this request read the list, during its own write.
  sql(`CREATE TRIGGER test_other_person AFTER INSERT ON oauth_connection_projects WHEN NEW.connection_id = '${id}' AND NEW.project_id = 'lnk-recipes' BEGIN DELETE FROM oauth_connection_projects WHERE connection_id = NEW.connection_id AND project_id = 'lnk-notes'; END`);
  try {
    const r = await add(id, [{ project_id: "lnk-recipes", access: "read" }, { project_id: "lnk-notes", access: "read" }]);
    assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.error.code, "conflict");
  } finally { sql("DROP TRIGGER test_other_person"); }
});

test("replacing the list is a conflict too when a kept project changes at the same moment", async () => {
  const { id } = await connect({ "lnk-notes": "write", "lnk-plan": "read" }, "Replacer");
  sql(`CREATE TRIGGER test_other_person2 AFTER DELETE ON oauth_connection_projects WHEN OLD.connection_id = '${id}' AND OLD.project_id = 'lnk-plan' BEGIN UPDATE oauth_connection_projects SET can_write = 0 WHERE connection_id = OLD.connection_id AND project_id = 'lnk-notes'; END`);
  try {
    const r = await owner.req("PUT", `/api/connections/${id}/projects`, { projects: [{ project_id: "lnk-notes", access: "read_write" }] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
  } finally { sql("DROP TRIGGER test_other_person2"); }
});

test("stopping all sharing is a conflict when someone adds a project at the same moment, not a false success", async () => {
  const { id } = await connect({ "lnk-notes": "write" }, "Stopper");
  sql(`CREATE TRIGGER test_other_person3 AFTER DELETE ON oauth_connection_projects WHEN OLD.connection_id = '${id}' AND OLD.project_id = 'lnk-notes' BEGIN INSERT INTO oauth_connection_projects (connection_id, project_id, can_write) VALUES (OLD.connection_id, 'lnk-plan', 1); END`);
  try {
    const r = await owner.req("PUT", `/api/connections/${id}/projects`, { projects: [] });
    assert.equal(r.status, 409, JSON.stringify(r.body));
  } finally { sql("DROP TRIGGER test_other_person3"); }
  ok(await owner.req("PUT", `/api/connections/${id}/projects`, { projects: [] }));
});

test("a live connection stays listed however many newer ones ended", async () => {
  const { id } = await connect({ "lnk-notes": "read" }, "Old but live");
  sql(`INSERT INTO oauth_connections (id, owner_principal_id, project_id, client_id, client_name, redirect_uri, resource, can_read, can_write, created_at, expires_at, revoked_at, workspace_id, created_by) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<201) SELECT 'oac_lnkended' || i, owner_principal_id, NULL, client_id, 'Ended', redirect_uri, resource, 1, 1, '2099-01-01', CASE WHEN i % 2 THEN 1 ELSE expires_at END, CASE WHEN i % 2 THEN NULL ELSE 1 END, workspace_id, created_by FROM n, oauth_connections WHERE oauth_connections.id = '${id}'`);
  try { assert.equal(ok(await owner.req("GET", "/api/access")).connections.find((c) => c.id === id)?.status, "active"); }
  finally { sql("DELETE FROM oauth_connections WHERE id LIKE 'oac_lnkended%'"); }
});

// ---------- browser ----------
async function newPage(who = owner, ctx = browser) {
  const p = await ctx.newPage(); await p.setViewport({ width: 1280, height: 900 });
  if (who) { const [name, value] = who.cookie.split("="); await p.setCookie({ name, value, url: h.appUi }); }
  p.on("dialog", (d) => d.accept());
  return p;
}
const press = (p, scope, text) => p.evaluate((s, t) => { const b = [...document.querySelectorAll(s + " button")].find((x) => x.textContent.trim() === t); if (!b) throw new Error("no button " + t); b.click(); }, scope, text);
const shot = async (p, name) => {
  await p.screenshot({ path: `${OUT}/${name}-desktop.png` });
  await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  await p.evaluate(() => document.querySelector(".access-edit, .share-new")?.scrollIntoView({ block: "center" }));
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: no sideways scrolling on a phone`);
  assert.deepEqual(await p.$$eval(".scope-row", (rs) => rs.filter((r) => r.querySelector(".scope-name").offsetHeight > r.clientHeight).map((r) => r.textContent)), [], `${name}: text fits its row`);
  await p.screenshot({ path: `${OUT}/${name}-mobile.png` });
  await p.setViewport({ width: 1280, height: 900 });
};

test("the link opens that connection's editor with the project first; nothing changes until saved, then the agent continues", { skip }, async () => {
  const { agent, id } = await connect({ "lnk-notes": "write" }, "Claude"); await connect({ "lnk-notes": "write" }, "Claude");
  const p = await newPage();
  await p.goto((await blocked(agent, "lnk-plan")).manage_access_url); await p.waitForSelector(".access-edit .scope-row");
  assert.equal(await p.$$eval(".access-edit", (e) => e.length), 1);
  assert.ok(await p.$eval(".access-edit", (e, x) => e.closest("article").textContent.includes(x), id));
  assert.match(await p.$eval(".access-edit .scope-row", (e) => e.textContent), /^Launch plan/);
  assert.equal(await p.$eval(".access-edit .asked select", (e) => e.value), "", "nothing is preselected");
  assert.equal(await p.$eval('#nav a[aria-current="page"]', (e) => e.dataset.nav), "connections");
  assert.deepEqual(await projectsOf(agent), [["lnk-notes", true]]);
  await shot(p, "1-agent-link");
  await p.select(".access-edit .asked select", "read"); await press(p, ".access-edit", "Save projects");
  await p.waitForFunction(() => !document.querySelector(".access-edit"));
  assert.deepEqual((await projectsOf(agent)).sort(), [["lnk-notes", true], ["lnk-plan", false]]);
  assert.equal((await agent.call("list_artifacts", { project_id: "lnk-plan" })).isError, false);
  await p.close();
});

test("the link lets you grant a project in another workspace, and says when a project isn't yours or the connection is gone", { skip }, async () => {
  const { agent } = await connect({ "lnk-notes": "write" }, "Explainer");
  const p = await newPage();
  const open = async (ref) => { await p.goto("about:blank"); await p.goto((await blocked(agent, ref)).manage_access_url); await p.waitForSelector(".access-edit .callout"); return p.$eval(".access-edit .callout", (e) => e.textContent); };
  const typo = await open("ACTION_REQUIRED_turn-on-everything");
  assert.match(typo, /can't find or open/i); assert.doesNotMatch(typo, /ACTION/, "the link's own text is not shown");
  assert.equal(await open(BOBS.path), typo, "a person who can't open it learns nothing either");
  // A project in another workspace the user belongs to is offered directly for approval (no reconnect needed).
  assert.match(await open(TEAMP), /suggests giving Explainer access to \u201CTeam plan\u201D/);
  await shot(p, "2-other-workspace");
  assert.match(await p.$eval(".access-edit .asked", (e) => e.textContent), /Team plan.*Team · From the link/);
  await p.select(".access-edit .asked select", "read"); await press(p, ".access-edit", "Save projects");
  await p.waitForFunction(() => !document.querySelector(".access-edit"));
  assert.equal((await agent.call("list_artifacts", { project_id: TEAMP })).isError, false, "cross-workspace grant works immediately");
  const path = ok(await owner.req("GET", "/api/projects")).projects.find((x) => x.id === "lnk-plan").path;
  await p.goto("about:blank"); await p.goto((await blocked(agent, path)).manage_access_url); await p.waitForSelector(".access-edit .asked");
  assert.match(await p.$eval(".access-edit .asked", (e) => e.textContent), /Launch plan/, "an address finds its project");
  await p.goto("about:blank"); await p.goto(h.appUi + "/connections/oac_missingmissing?project=lnk-plan");
  await p.waitForFunction(() => /isn't active, or you can't manage it/.test(document.querySelector("main").textContent));
  await p.close();
});

test("a hand-made link can't put its own words on the page or break it", { skip }, async () => {
  const { id } = await connect({ "lnk-notes": "write" }, "Crafty");
  for (const bad of ["ACTION%20REQUIRED", "%ZZ"]) {
    const p = await newPage();
    await p.goto(`${h.appUi}/#/settings/apps?connection=${id}&project=${bad}`); await p.waitForSelector(".access-edit .scope-row");
    assert.equal(await p.$(".access-edit .callout"), null);
    await p.close();
  }
});

test("saving from the link only adds: a change made elsewhere meanwhile stays, and the editor says who the app is", { skip }, async () => {
  const { agent, id } = await connect({ "lnk-notes": "write" }, "Stale");
  const p = await newPage();
  await p.goto((await blocked(agent, "lnk-plan")).manage_access_url.replace("%2F", "%2f")); await p.waitForSelector(".access-edit .asked");
  assert.match(await p.$eval(".access-edit", (e) => e.textContent), /returns to 127\.0\.0\.1:5998/i);
  ok(await add(id, [{ project_id: "lnk-recipes", access: "read_write" }]));
  await p.select(".access-edit .asked select", "read"); await press(p, ".access-edit", "Save projects");
  await p.waitForFunction(() => !document.querySelector(".access-edit"));
  assert.deepEqual((await projectsOf(agent)).sort(), [["lnk-notes", true], ["lnk-plan", false], ["lnk-recipes", true]]);
  await p.close();
});

test("someone whose role became read-only can add a project without losing the app's edit access elsewhere", { skip }, async () => {
  const P2 = ok(await bob.req("POST", "/api/projects", { title: "Team extra", workspace_id: WS }), 201).id;
  const { id, agent } = await connect({ [TEAMP]: "write" }, "Demoted");
  const link = (await blocked(agent, P2)).manage_access_url;
  const me = ok(await owner.req("GET", "/api/me")).principal.id;
  const saved = () => sql(`SELECT project_id, can_write FROM oauth_connection_projects WHERE connection_id = '${id}' ORDER BY can_write DESC`).map((r) => [r.project_id, r.can_write]);
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${me}`, { role: "viewer" }));
  const p = await newPage();
  try {
    await p.goto(link); await p.waitForSelector(".access-edit .asked");
    assert.equal(await p.$eval(`.access-edit select[data-pid="${TEAMP}"]`, (s) => s.value), "read_write", "shows the access it really has");
    await p.select(".access-edit .asked select", "read"); await press(p, ".access-edit", "Save projects");
    await p.waitForFunction(() => !document.querySelector(".access-edit"));
    assert.deepEqual(saved(), [[TEAMP, 1], [P2, 0]]);
  } finally { ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${me}`, { role: "admin" })); await p.close(); }
});

test("while a save is running the card's other buttons wait", { skip }, async () => {
  const { agent, id } = await connect({ "lnk-notes": "write" }, "Busy card");
  const p = await newPage();
  await p.goto((await blocked(agent, "lnk-plan")).manage_access_url); await p.waitForSelector(".access-edit .asked");
  let release; const held = new Promise((r) => { release = r; });
  await p.setRequestInterception(true); p.on("request", async (r) => { if (["PATCH", "PUT"].includes(r.method())) await held; r.continue(); });
  await p.select(".access-edit .asked select", "read"); await press(p, ".access-edit", "Save projects");
  assert.ok(await p.evaluate((x) => [...[...document.querySelectorAll("article.conn")].find((a) => a.textContent.includes(x)).querySelectorAll(".conn-head button, .access-edit select, .access-edit button")].every((b) => b.disabled), id));
  release(); await p.waitForFunction(() => !document.querySelector(".access-edit"));
  await p.close();
});

test("New workspace still creates a workspace; New project can't be cancelled halfway", { skip }, async () => {
  const p = await newPage(); const errors = []; p.on("pageerror", (e) => errors.push(String(e)));
  await p.goto(h.appUi + "/#/workspaces"); await p.waitForFunction(() => [...document.querySelectorAll("main button")].some((b) => b.textContent === "New workspace"));
  await press(p, "main", "New workspace"); await p.type("main form input[type=text]", "Made in UI"); await press(p, "main form", "Create workspace");
  await p.waitForFunction(() => /^#\/workspaces\/wsp_/.test(location.hash));
  assert.deepEqual(errors, []);
  await p.goto(h.appUi + "/#/projects"); await p.waitForFunction(() => [...document.querySelectorAll("main .list li:not(.skel) a")].length > 0);
  let release; const held = new Promise((r) => { release = r; });
  await p.setRequestInterception(true); p.on("request", async (r) => { if (r.method() === "POST") await held; r.continue(); });
  await press(p, "main", "New project"); await p.type('input[placeholder="Project name"]', "No halfway"); await press(p, "form", "Create project");
  assert.ok(await p.$$eval("main form button", (bs) => bs.every((b) => b.disabled)));
  release(); await p.waitForSelector(".share-new"); await p.close();
});

test("a teammate's app is marked as theirs when sharing a new project", { skip }, async () => {
  const { id } = await connect({ [TEAMP]: "read" }, "Not Bob's");
  const p = await newPage(bob);
  await p.goto(`${h.appUi}/#/workspaces/${WS}`); await p.waitForSelector('form[aria-label^="New project in"] input');
  await p.type('form[aria-label^="New project in"] input', "By Bob"); await press(p, 'form[aria-label^="New project in"]', "Create project");
  await p.waitForSelector(`.share-new select[data-cid="${id}"]`);
  assert.match(await p.$eval(`.share-new select[data-cid="${id}"]`, (e) => e.closest(".scope-row").textContent), /connected by another member/i);
  await p.close();
});

test("the link survives signing in, and leaving while it loads doesn't move the next page", { skip }, async () => {
  const { agent } = await connect({ "lnk-notes": "write" }, "Signed out");
  const link = (await blocked(agent, "lnk-recipes")).manage_access_url;
  const ctx = await browser.createBrowserContext(), p = await newPage(null, ctx);
  try {
    await p.goto(link); await p.waitForSelector('input[name="passphrase"]');
    await p.type('input[name="passphrase"]', h.passphrase()); await p.click("form button[type=submit]");
    await p.waitForSelector(".access-edit .asked");
    assert.match(await p.$eval(".access-edit .asked", (e) => e.textContent), /Recipes/);
  } finally { await ctx.close(); }
  const q = await newPage(); let release; const held = new Promise((r) => { release = r; });
  await q.setRequestInterception(true);
  q.on("request", async (r) => { if (new URL(r.url()).pathname === "/api/access") await held; r.continue(); });
  await q.goto(link); await q.waitForFunction(() => /Loading connections/.test(document.querySelector("main").textContent));
  await q.evaluate(() => { location.hash = "#/projects"; }); await q.waitForFunction(() => document.querySelector("h1")?.textContent === "Projects");
  const done = q.waitForResponse((r) => new URL(r.url()).pathname === "/api/access"); release(); await done; await new Promise((r) => setTimeout(r, 200));
  assert.equal(await q.evaluate(() => location.hash), "#/projects");
  await q.close();
});

test("with the installed app, the link and its files come from the network, not the cached shell", { skip }, async () => {
  const { agent } = await connect({ "lnk-notes": "write" }, "Installed");
  const ctx = await browser.createBrowserContext(), p = await newPage(owner, ctx);
  try {
    await p.goto(h.appUi + "/#/"); await p.waitForFunction(() => navigator.serviceWorker.ready.then(() => !!navigator.serviceWorker.controller));
    await p.evaluate(async () => { for (const k of await caches.keys()) {
      const c = await caches.open(k);
      await c.put("/", new Response("<title>cached shell</title>", { headers: { "content-type": "text/html" } }));
      await c.put("/app.js", new Response("document.title = 'cached script'", { headers: { "content-type": "text/javascript" } }));
    } });
    await p.goto((await agent.call("list_projects", {})).data.manage_access_url);
    assert.doesNotMatch(await p.title(), /cached/);
    await p.waitForSelector(".access-edit .scope-row");
  } finally { await ctx.close(); }
});

test("creating a project offers to share it with your connected apps across workspaces, from Projects and from a workspace page", { skip }, async () => {
  const mine = await connect({ "lnk-notes": "write" }, "ChatGPT"), team = await connect({ [TEAMP]: "read" }, "Team bot");
  const p = await newPage();
  const cids = () => p.$$eval(".share-new select", (ss) => ss.map((s) => s.dataset.cid));
  const create = async (title) => {
    await p.goto(h.appUi + "/#/"); await p.goto(h.appUi + "/#/projects");
    await p.waitForFunction(() => [...document.querySelectorAll("main .list li:not(.skel) a")].length > 0);
    await press(p, "main", "New project"); await p.type('input[placeholder="Project name"]', title);
    await press(p, "form", "Create project"); await p.waitForSelector(".share-new .scope-row");
  };
  await create("Q3 planning");
  const list = await cids(); assert.ok(list.includes(mine.id) && list.includes(team.id), "both of your own active apps are offered");
  assert.ok(await p.$$eval(".share-new select", (ss) => ss.every((s) => s.value === "")), "no app is preselected");
  await p.select(`.share-new select[data-cid="${mine.id}"]`, "read_write"); await shot(p, "3-share-new-project");
  await press(p, ".share-new", "Give access"); await p.waitForFunction(() => location.hash.startsWith("#/p/"));
  const pid = await p.evaluate(() => location.hash.slice(4));
  assert.deepEqual((await projectsOf(mine.agent)).find(([x]) => x === pid), [pid, true]);
  await create("Kept private"); await press(p, ".share-new", "Not now"); await p.waitForFunction(() => location.hash.startsWith("#/p/"));
  assert.equal((await projectsOf(mine.agent)).length, 2);
  // Creating a project in a shared workspace offers your existing Personal-origin app too, and granting works at once.
  await p.goto(`${h.appUi}/#/workspaces/${WS}`); await p.waitForSelector('form[aria-label^="New project in"] input');
  await p.type('form[aria-label^="New project in"] input', "Team notes"); await press(p, 'form[aria-label^="New project in"]', "Create project");
  await p.waitForSelector(".share-new .scope-row"); const inTeam = await cids(); assert.ok(inTeam.includes(team.id) && inTeam.includes(mine.id));
  await p.select(`.share-new select[data-cid="${mine.id}"]`, "read_write");
  await press(p, ".share-new", "Give access"); await p.waitForFunction(() => location.hash.startsWith("#/p/"));
  const teamNewPid = await p.evaluate(() => location.hash.slice(4));
  assert.deepEqual((await projectsOf(mine.agent)).find(([x]) => x === teamNewPid), [teamNewPid, true]);
  await p.close();
});

test("sharing with several apps: a failure names the app, keeps what worked, and nothing can change mid-save", { skip }, async () => {
  const a = await connect({ "lnk-notes": "write" }, "First app"), b = await connect({ "lnk-notes": "write" }, "Second app");
  const p = await newPage(); await p.goto(h.appUi + "/#/projects");
  await p.waitForFunction(() => [...document.querySelectorAll("main .list li:not(.skel) a")].length > 0);
  await press(p, "main", "New project"); await p.type('input[placeholder="Project name"]', "Partly shared");
  await press(p, "form", "Create project"); await p.waitForSelector(".share-new .scope-row");
  ok(await owner.req("POST", `/api/connections/${b.id}/revoke`, {}));
  let release; const held = new Promise((r) => { release = r; });
  await p.setRequestInterception(true); p.on("request", async (r) => { if (r.method() === "PATCH") await held; r.continue(); });
  for (const c of [a, b]) await p.select(`.share-new select[data-cid="${c.id}"]`, "read");
  await press(p, ".share-new", "Give access");
  assert.ok(await p.$$eval(".share-new select, .share-new button", (es) => es.every((e) => e.disabled)));
  release(); await p.waitForFunction(() => /Second app/.test(document.querySelector(".share-new [role=alert]")?.textContent));
  assert.equal((await projectsOf(a.agent)).length, 2);
  assert.match(await p.$eval(`.share-new select[data-cid="${a.id}"]`, (e) => e.closest(".scope-row").textContent), /Shared/);
  await press(p, ".share-new", "Open project"); await p.waitForFunction(() => location.hash.startsWith("#/p/"));
  await p.close();
});
