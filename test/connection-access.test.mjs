// Owner-approved project access for connected apps (docs/connection-access.md): real local Wrangler, D1 and OAuth
// consent, synthetic data. The browser flow is in connection-access-ui.test.mjs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { LOCAL_CONFIG, ROOT } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";
let h, owner;
before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["connection-access"] }); owner = await h.owner();
  for (const [id, title] of [["acc-a", "Shared notes"], ["acc-b", "Launch plan"], ["acc-c", "Private journal"]])
    assert.equal((await owner.req("POST", "/api/projects", { id, title })).status, 201);
});
after(async () => { await h?.stop(); });
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", h.dir, "--command", q, "--json"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] }))[0].results;
const idOf = async (agent) => (await agent.call("connection_info", {})).data.connection.id;
const projectsOf = async (agent) => (await agent.call("list_projects", {})).data.projects.map((p) => [p.id, p.can_write]);
const change = (id, changes, more = {}) => owner.req("PATCH", `/api/connections/${id}/projects`, { changes, ...more });

test("owner adds a project to a live connection and the agent's next call can use it, without reconnecting", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write" });
  const id = await idOf(agent);
  assert.equal((await agent.call("list_artifacts", { project_id: "acc-b" })).isError, true);
  const r = await change(id, [{ project_id: "acc-b", access: "read" }], { confirm_new_access: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await agent.call("list_artifacts", { project_id: "acc-b" })).isError, false);
  assert.deepEqual(await projectsOf(agent), [["acc-a", true], ["acc-b", false]]);
});

test("new access needs explicit confirmation; reducing access does not", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write", "acc-b": "read" });
  const id = await idOf(agent);
  for (const c of [{ project_id: "acc-c", access: "read" }, { project_id: "acc-b", access: "read_write" }]) {
    const r = await change(id, [c]);
    assert.equal(r.status, 409); assert.equal(r.body.error.code, "confirmation_required");
    assert.deepEqual(r.body.error.new_access, [c]);
  }
  assert.deepEqual(await projectsOf(agent), [["acc-a", true], ["acc-b", false]]);
  assert.equal((await change(id, [{ project_id: "acc-a", access: "read" }])).status, 200);
  assert.deepEqual(await projectsOf(agent), [["acc-a", false], ["acc-b", false]]);
  assert.equal((await change(id, [{ project_id: "acc-a", access: "read_write" }], { confirm_new_access: true })).status, 200);
  assert.deepEqual(await projectsOf(agent), [["acc-a", true], ["acc-b", false]]);
});

test("only the signed-in owner can change access, only for their own live connections and projects", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write" });
  const id = await idOf(agent), add = [{ project_id: "acc-b", access: "read" }], yes = { confirm_new_access: true };
  // The agent's own token, on both hosts, and an owner cookie without the CSRF token.
  for (const host of [h.issuer, h.appUi]) {
    const r = await fetch(`${host}/api/connections/${id}/projects`, { method: "PATCH", headers: { authorization: `Bearer ${agent.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ changes: add, ...yes }) });
    assert.ok([401, 403, 404].includes(r.status), `${host} ${r.status}`);
  }
  const g = (await owner.req("POST", "/api/projects/acc-a/grants", { label: "legacy", can_write: true })).body;
  const lg = await fetch(`${h.appUi}/api/connections/${id}/projects`, { method: "PATCH", headers: { authorization: `Bearer ${g.token}`, "content-type": "application/json" }, body: JSON.stringify({ changes: add, ...yes }) });
  assert.equal(lg.status, 403);
  assert.equal((await owner.req("PATCH", `/api/connections/${id}/projects`, { changes: add, ...yes }, { noCsrf: true })).status, 403);
  // Someone else's project and connection look exactly like ones that don't exist.
  sql(`INSERT INTO principals (id, kind, issuer, subject, label, created_at) VALUES ('hum_other', 'human', 'other', 'other', 'Other', '2026-01-01'); INSERT INTO projects (id, owner_id, title, created_at) VALUES ('acc-foreign', 'hum_other', 'Foreign secret', '2026-01-01'); INSERT INTO oauth_connections (id, owner_principal_id, project_id, client_id, client_name, redirect_uri, resource, can_read, can_write, created_at, expires_at) VALUES ('oac_foreignforeign', 'hum_other', 'acc-foreign', 'x', 'x', 'http://127.0.0.1/cb', 'x', 1, 1, '2026-01-01', 9999999999999)`);
  const foreign = await change(id, [{ project_id: "acc-foreign", access: "read" }], yes), missing = await change(id, [{ project_id: "acc-nothing", access: "read" }], yes);
  assert.equal(foreign.status, 404); assert.deepEqual(foreign.body, missing.body);
  const fc = await change("oac_foreignforeign", add, yes), mc = await change("oac_missingmissing", add, yes);
  assert.equal(fc.status, 404); assert.deepEqual(fc.body, mc.body);
  assert.deepEqual(await projectsOf(agent), [["acc-a", true]]);
  assert.equal((await owner.req("POST", `/api/connections/${id}/revoke`, {})).status, 200);
  const r = await change(id, add, yes);
  assert.equal(r.status, 409); assert.equal(r.body.error.code, "inactive");
  assert.deepEqual(sql(`SELECT project_id FROM oauth_connection_projects WHERE connection_id = '${id}'`), [{ project_id: "acc-a" }]);
});

test("API keys can't change a connection, and an expired connection can't be changed", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write" });
  const id = await idOf(agent), body = { changes: [{ project_id: "acc-b", access: "read" }], confirm_new_access: true };
  const k = (await owner.req("POST", "/api/api-keys", { label: "k", lifetime_days: 1, projects: [{ project_id: "acc-b", access: "read_write" }] })).body;
  for (const url of [`${h.appUi}/api/connections/${id}/projects`, `${h.api}/connections/${id}/projects`]) {
    const r = await fetch(url, { method: "PATCH", headers: { authorization: `Bearer ${k.secret}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok([401, 403, 404].includes(r.status), `${url} ${r.status}`);
  }
  sql(`UPDATE oauth_connections SET expires_at = 1 WHERE id = '${id}'`);
  const r = await change(id, body.changes, { confirm_new_access: true });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, "inactive");
  assert.deepEqual(sql(`SELECT project_id FROM oauth_connection_projects WHERE connection_id = '${id}'`), [{ project_id: "acc-a" }]);
});

test("simultaneous saves audit only what really changed", async () => {
  const id = await idOf(await h.connectMcpAgent({ "acc-a": "write", "acc-b": "write" }));
  const rs = await Promise.all(Array.from({ length: 12 }, () => change(id, [{ project_id: "acc-b", access: "none" }])));
  assert.ok(rs.every((r) => r.status === 200));
  assert.equal(rs.filter((r) => r.body.changed.length).length, 1, "one request made the change");
  assert.deepEqual(sql(`SELECT result FROM audits WHERE object_id = '${id}' AND action = 'oauth.scope'`), [{ result: "ok:none" }]);
});

test("a project another tab removed first is neither audited nor reported as changed", async () => {
  const id = await idOf(await h.connectMcpAgent({ "acc-a": "write", "acc-b": "write", "acc-c": "write" }));
  // Stands in for the other tab: acc-b disappears after this request read the current access, before its own write.
  sql(`CREATE TRIGGER test_other_tab AFTER DELETE ON oauth_connection_projects WHEN OLD.connection_id = '${id}' AND OLD.project_id = 'acc-a' BEGIN DELETE FROM oauth_connection_projects WHERE connection_id = OLD.connection_id AND project_id = 'acc-b'; END`);
  try {
    const r = await change(id, [{ project_id: "acc-a", access: "none" }, { project_id: "acc-b", access: "read" }]);
    assert.equal(r.status, 200); assert.deepEqual(r.body.changed, [{ project_id: "acc-a", access: "none" }]);
    assert.deepEqual(sql(`SELECT project_id, result FROM audits WHERE object_id = '${id}' AND action = 'oauth.scope'`), [{ project_id: "acc-a", result: "ok:none" }]);
  } finally { sql("DROP TRIGGER test_other_tab"); }
});

test("a save undone by someone else's change says to reload, not a wrong reason", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write", "acc-b": "write", "acc-c": "write" });
  const id = await idOf(agent);
  // The other projects vanish during the save only, so its own change can't explain the refusal afterwards.
  sql(`CREATE TRIGGER test_all_gone AFTER DELETE ON oauth_connection_projects WHEN OLD.connection_id = '${id}' AND OLD.project_id = 'acc-a' BEGIN DELETE FROM oauth_connection_projects WHERE connection_id = OLD.connection_id; END`);
  try {
    const r = await change(id, [{ project_id: "acc-a", access: "none" }]);
    assert.equal(r.status, 409); assert.equal(r.body.error.code, "access_changed");
    assert.equal((await projectsOf(agent)).length, 3, "nothing was saved");
  } finally { sql("DROP TRIGGER test_all_gone"); }
});

test("a live connection stays listed however many newer ones were disconnected", async () => {
  const id = await idOf(await h.connectMcpAgent({ "acc-a": "write" }));
  sql(`INSERT INTO oauth_connections (id, owner_principal_id, project_id, client_id, client_name, redirect_uri, resource, can_read, can_write, created_at, expires_at, revoked_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<201) SELECT 'oac_oldrevoked' || i, owner_principal_id, project_id, client_id, 'Old', redirect_uri, resource, 1, 1, '2099-01-01', expires_at, 1 FROM n, oauth_connections WHERE oauth_connections.id = '${id}'`);
  try {
    const list = (await owner.req("GET", "/api/access")).body.connections;
    assert.equal(list.find((c) => c.id === id)?.status, "active");
    sql("UPDATE oauth_connections SET revoked_at = NULL, expires_at = 1 WHERE id LIKE 'oac_oldrevoked%'");
    assert.equal((await owner.req("GET", "/api/access")).body.connections.find((c) => c.id === id)?.status, "active", "nor however many expired");
  } finally { sql("DELETE FROM oauth_connections WHERE id LIKE 'oac_oldrevoked%'"); }
});

test("malformed changes are refused", async () => {
  const id = await idOf(await h.connectMcpAgent({ "acc-a": "write" }));
  for (const changes of [undefined, [], {}, [null], [{ project_id: "acc-b" }], [{ project_id: "acc-b", access: "write" }], [{ project_id: "acc-b", access: "read" }, { project_id: "acc-b", access: "none" }], Array.from({ length: 101 }, (_, i) => ({ project_id: "p" + i, access: "none" }))]) {
    const r = await change(id, changes, { confirm_new_access: true });
    assert.equal(r.status, 400, String(JSON.stringify(changes)).slice(0, 80)); assert.equal(r.body.error.code, "invalid_input");
  }
});

test("a connection approved as read-only cannot be raised to edit without reconnecting", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "read" });
  const id = await idOf(agent);
  const r = await change(id, [{ project_id: "acc-b", access: "read_write" }], { confirm_new_access: true });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, "reconnect_required");
  assert.equal((await change(id, [{ project_id: "acc-b", access: "read" }], { confirm_new_access: true })).status, 200);
  const editable = await idOf(await h.connectMcpAgent({ "acc-a": "write" }));
  const by = Object.fromEntries((await owner.req("GET", "/api/access")).body.connections.map((c) => [c.id, c.can_edit]));
  assert.equal(by[id], false);
  assert.equal(by[editable], true);
});

test("a live connection always keeps 1 to 50 projects, even when two tabs save at once", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write", "acc-b": "read" });
  const id = await idOf(agent);
  const both = await change(id, [{ project_id: "acc-a", access: "none" }, { project_id: "acc-b", access: "none" }]);
  assert.equal(both.status, 409); assert.equal(both.body.error.code, "last_project");
  assert.equal((await projectsOf(agent)).length, 2, "a refused save changes nothing");
  const race = await Promise.all(["acc-a", "acc-b"].map((p) => change(id, [{ project_id: p, access: "none" }])));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await projectsOf(agent)).length, 1);
  sql("INSERT INTO projects (id, owner_id, title, created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50) SELECT 'bulk-' || i, (SELECT owner_id FROM projects WHERE id='acc-a'), 'Bulk ' || i, '2026-01-02' FROM n");
  const r = await change(id, Array.from({ length: 50 }, (_, i) => ({ project_id: `bulk-${i + 1}`, access: "read" })), { confirm_new_access: true });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, "too_many_projects");
  assert.equal((await projectsOf(agent)).length, 1);
});

test("removing a project cuts access at once, takes the review permission with it, and is audited", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write", "acc-b": "write" });
  const id = await idOf(agent);
  assert.equal((await owner.req("PUT", "/api/review-grants", { path_kind: "oauth", path_id: id, project_id: "acc-b", can_review: true })).status, 200);
  assert.equal((await change(id, [{ project_id: "acc-b", access: "none" }])).status, 200);
  assert.equal((await agent.call("list_artifacts", { project_id: "acc-b" })).isError, true);
  await change(id, [{ project_id: "acc-b", access: "read" }], { confirm_new_access: true });
  assert.deepEqual(sql(`SELECT * FROM review_grants WHERE path_id = '${id}'`), [], "re-adding a project does not restore review permission");
  assert.deepEqual(sql(`SELECT project_id, result FROM audits WHERE object_id = '${id}' AND action = 'oauth.scope' ORDER BY rowid`), [{ project_id: "acc-b", result: "ok:none" }, { project_id: "acc-b", result: "ok:read" }]);
});

test("a blocked agent gets a link to its own access page, the same for hidden and nonexistent projects", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write" });
  const id = await idOf(agent), page = `${h.appUi}/connections/${id}`;
  for (const tool of ["list_projects", "connection_info"]) assert.equal((await agent.call(tool, {})).data.manage_access_url, page, tool);
  const blocked = async (project_id) => (await agent.call("list_artifacts", { project_id })).data.error;
  const hidden = await blocked("acc-c");
  assert.equal(hidden.code, "not_found");
  assert.equal(hidden.manage_access_url, `${page}?project=acc-c`);
  assert.match(hidden.next_action, /owner/); assert.match(hidden.next_action, /same call/);
  assert.doesNotMatch(JSON.stringify(hidden), /Private journal/);
  const missing = await blocked("acc-z");
  assert.deepEqual(JSON.parse(JSON.stringify(missing).replaceAll("acc-z", "acc-c")), hidden);
  // Text that can't be a project ID is never placed in the link.
  assert.equal((await blocked("x&project=acc-c#\"><b>")).manage_access_url, page);
  const search = (await agent.call("search_artifacts", { query: "plan", project_ids: ["acc-c"] })).data.error;
  assert.equal(search.code, "not_found"); assert.equal(search.manage_access_url, `${page}?project=acc-c`);
  // The way out: the owner approves, and the very same call works.
  await change(id, [{ project_id: "acc-c", access: "read" }], { confirm_new_access: true });
  assert.equal((await agent.call("list_artifacts", { project_id: "acc-c" })).isError, false);
});

test("a read-only project tells the agent where editing can be allowed", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write", "acc-b": "read" });
  const id = await idOf(agent);
  const e = (await agent.call("create_markdown", { project_id: "acc-b", title: "T", body: "x", idempotency_key: "k-12345678" })).data.error;
  assert.equal(e.code, "forbidden"); assert.equal(e.manage_access_url, `${h.appUi}/connections/${id}?project=acc-b`);
});

test("projects that don't change keep their list_changes checkpoint", async () => {
  const agent = await h.connectMcpAgent({ "acc-a": "write" });
  const id = await idOf(agent);
  const cursor = (await agent.call("list_changes", { project_id: "acc-a" })).data.next_cursor;
  assert.ok(cursor);
  // Re-sending the access a project already has is not a change either.
  assert.equal((await change(id, [{ project_id: "acc-a", access: "read_write" }, { project_id: "acc-b", access: "read" }], { confirm_new_access: true })).status, 200);
  assert.equal((await agent.call("list_changes", { project_id: "acc-a", cursor })).isError, false);
});
