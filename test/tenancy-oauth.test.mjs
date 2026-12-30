// OAuth (MCP) connections and App Connect publishers follow the live role of the person who connected them
// (docs/workspaces.md rule 2). Real local runtime, real DCR + consent + token flow, synthetic people only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { execFileSync } from "node:child_process";
import { ROOT, LOCAL_CONFIG } from "./helpers.mjs";

let h, owner, bob, WS, ownerId, agent, pubApp, pub, OWN, BOBP;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["tenancy-oauth"] });
  owner = await h.owner();
  OWN = ok(await owner.req("POST", "/api/projects", { title: "Own project" }), 201).id;
  // Link the upstream sign-in to the owner while they are the only person (first-connection rule), then add Bob.
  await h.connectMcpAgent({ [OWN]: "read" }, { clientName: "link" });
  bob = await h.person("bob");
  ownerId = (await owner.req("GET", "/api/me")).body.principal.id;
  WS = ok(await bob.req("POST", "/api/workspaces", { name: "Bob's team" }), 201).id;
  BOBP = ok(await bob.req("POST", "/api/projects", { title: "Bob project", workspace_id: WS }), 201).id;
  const doc = ok(await bob.req("POST", `/api/projects/${BOBP}/artifacts`, { title: "Shared", body: "synthetic shared" }), 201);
  h.doc = doc.artifact_id;
  // Bob invites the owner (owner@example.invalid is their verified sign-in email at Access login; dev login uses
  // owner@example.test).
  const inv = ok(await bob.req("POST", `/api/workspaces/${WS}/invites`, { email: "owner@example.test", role: "member" }), 201);
  ok(await owner.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
});
after(async () => { await h?.stop(); });

test("consent lists projects from every workspace; one connection can cover multiple workspaces", async () => {
  let page = "";
  agent = await h.connectMcpAgent({ [BOBP]: "write" }, { clientName: "Team agent", onConsent: (html) => { page = html; } });
  assert.match(page, /Bob project/); assert.match(page, /Own project/);
  const r = await agent.call("read_artifact", { project_id: BOBP, artifact_id: h.doc });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  const w = await agent.call("save_markdown", { project_id: BOBP, artifact_id: h.doc, expected_revision: 1, body: "agent v2", idempotency_key: "ten-oa-1" });
  assert.equal(w.isError, false, JSON.stringify(w.data));
  // Project paths (workspace/project) work as project_id, list_projects shows them, and links use them.
  const lp = await agent.call("list_projects", {});
  const path = lp.data.projects.find((p) => p.id === BOBP).path;
  assert.match(path, /^bob-s-team\/bob-project$|^bobs-team\/bob-project$|^[a-z0-9-]+\/bob-project$/);
  assert.ok(lp.data.projects.find((p) => p.id === BOBP).web_url.endsWith("/" + path));
  const byPath = await agent.call("read_artifact", { project_id: path, artifact_id: h.doc });
  assert.equal(byPath.isError, false, JSON.stringify(byPath.data));
  assert.ok(byPath.data.artifact.web_url.endsWith(`/${path}/a/${h.doc}`));
  // A path outside the connection answers like an unknown project.
  const own = (await owner.req("GET", "/api/projects")).body.projects.find((p) => p.id === OWN).path;
  const outside = await agent.call("read_artifact", { project_id: own, artifact_id: h.doc });
  const unknown = await agent.call("read_artifact", { project_id: "nope/nope", artifact_id: h.doc });
  // (The access link repeats the address the agent sent, and nothing else differs.)
  const sent = (r, ref) => { const t = JSON.stringify(r.data), q = encodeURIComponent(ref); assert.equal(t.split(q).length, 2, "the address appears once, in the link"); return JSON.parse(t.replace(q, "ADDRESS")); };
  assert.equal(outside.isError, true); assert.deepEqual(sent(outside, own), sent(unknown, "nope/nope"));
  // Mixed workspaces in one connection succeed on consent and work across both workspaces.
  const ownDoc = ok(await owner.req("POST", `/api/projects/${OWN}/artifacts`, { title: "Private note", body: "personal only" }), 201).artifact_id;
  const mixed = await h.connectMcpAgent({ [BOBP]: "write", [OWN]: "read" }, { clientName: "Mixed" });
  const mlp = await mixed.call("list_projects", {});
  assert.deepEqual(mlp.data.projects.map((p) => [p.id, p.can_write]).sort(), [[BOBP, true], [OWN, false]].sort());
  assert.equal((await mixed.call("read_artifact", { project_id: BOBP, artifact_id: h.doc })).isError, false);
  assert.equal((await mixed.call("read_artifact", { project_id: OWN, artifact_id: ownDoc })).isError, false);
  // Bob (admin of Bob's team) sees the mixed connection with ONLY Bob's team project: Personal is never revealed,
  // cannot be renamed or globally revoked by Bob, and removing Bob's scope leaves Owner's Personal access intact.
  const bobView = ok(await bob.req("GET", "/api/access")).connections.find((c) => c.client_name === "Mixed");
  assert.ok(bobView, "Bob sees the connection because it touches his workspace");
  assert.deepEqual(bobView.projects.map((p) => p.id), [BOBP], "Personal projects are never leaked to workspace admins");
  assert.equal(bobView.can_disconnect, false);
  const bobProjConns = ok(await bob.req("GET", `/api/projects/${BOBP}/connections`)).connections.find((c) => c.id === bobView.id);
  assert.equal(bobProjConns.project_count, 1, "project_count excludes other workspaces Bob doesn't administer");
  assert.equal((await bob.req("PATCH", `/api/connections/${bobView.id}`, { label: "Bob hijack" })).status, 403);
  assert.equal((await bob.req("PUT", `/api/connections/${bobView.id}/projects`, { projects: [{ project_id: OWN, access: "read" }] })).status, 404);
  const rev = ok(await bob.req("POST", `/api/connections/${bobView.id}/revoke`, {}));
  assert.deepEqual([rev.scope_removed, rev.connection_revoked], [true, false]);
  assert.equal((await mixed.call("read_artifact", { project_id: BOBP, artifact_id: h.doc })).isError, true, "Bob's team project removed immediately");
  assert.equal((await mixed.call("read_artifact", { project_id: OWN, artifact_id: ownDoc })).isError, false, "Owner's Personal project stays working");
  // Re-add Bob's team project to Mixed for removal test below.
  ok(await owner.req("PATCH", `/api/connections/${bobView.id}/projects`, { add: [{ project_id: BOBP, access: "read" }] }));
  h.mixed = mixed; h.ownDoc = ownDoc;
  // Single-workspace connections still work as before.
  await h.connectMcpAgent({ [OWN]: "read" }, { clientName: "Own only" });
});

test("demoting the person who connected an agent removes its write access on the next call; removal removes all", async () => {
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${ownerId}`, { role: "viewer" }));
  const w = await agent.call("save_markdown", { project_id: BOBP, artifact_id: h.doc, expected_revision: 2, body: "agent v3", idempotency_key: "ten-oa-2" });
  assert.equal(w.isError, true);
  const r = await agent.call("read_artifact", { project_id: BOBP, artifact_id: h.doc });
  assert.equal(r.isError, false);
  // A viewer can't grant edit access on the consent page.
  await assert.rejects(h.connectMcpAgent({ [BOBP]: "write" }, { clientName: "Viewer edit" }), /no interstitial redirect/);
  const viewerRead = await h.connectMcpAgent({ [BOBP]: "read" }, { clientName: "Viewer read" });
  assert.equal((await viewerRead.call("read_artifact", { project_id: BOBP, artifact_id: h.doc })).isError, false);
  assert.equal(ok(await owner.req("GET", "/api/access")).connections.some((c) => c.client_name === "Viewer edit"), false);
  ok(await bob.req("DELETE", `/api/workspaces/${WS}/members/${ownerId}`));
  const gone = await agent.call("read_artifact", { project_id: BOBP, artifact_id: h.doc });
  assert.equal(gone.isError, true);
  // On the multi-workspace connection, Bob's team project stops working immediately while Owner's Personal project keeps working.
  assert.equal((await h.mixed.call("read_artifact", { project_id: BOBP, artifact_id: h.doc })).isError, true);
  assert.equal((await h.mixed.call("read_artifact", { project_id: OWN, artifact_id: h.ownDoc })).isError, false);
  // Bob, a workspace admin, sees the connection the owner made into his workspace and can revoke it.
  const access = ok(await bob.req("GET", "/api/access")).connections;
  assert.ok(access.some((c) => c.client_name === "Team agent" && c.workspace_id === WS));
  assert.equal(access.some((c) => c.client_name === "link"), false, "personal-workspace connections stay private");
});

test("App Connect publisher follows its creator's role", async () => {
  // Re-add the owner as member so they can connect a publisher into Bob's project.
  const members = ok(await bob.req("GET", `/api/workspaces/${WS}/members`)).members;
  if (members.some((m) => m.principal_id === ownerId)) ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${ownerId}`, { role: "member" }));
  else {
    const inv = ok(await bob.req("POST", `/api/workspaces/${WS}/invites`, { email: "owner@example.test", role: "member" }), 201);
    ok(await owner.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
  }
  pubApp = await h.registerApp({ display_name: "Synthetic Publisher", redirect_uris: ["http://127.0.0.1:5997/cb"] });
  pub = await h.connectPublisher(pubApp, { project_id: BOBP, destination: "root" });
  assert.equal((await h.pub(pub.access_token, "GET", "/app")).status, 200);
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${ownerId}`, { role: "viewer" }));
  const me = await h.pub(pub.access_token, "GET", "/app");
  assert.ok(me.status === 401 || me.status === 403, `publisher must stop when its creator can no longer write (got ${me.status})`);
});

test("consent: a new project goes only into an active workspace where the signer is admin", async () => {
  // Make the owner an admin of Bob's workspace, so it is offered under "New projects go in".
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${ownerId}`, { role: "admin" }));
  let page = "";
  const made = await h.connectMcpAgent({}, { clientName: "New in team", extra: { new_workspace: WS, new_title: "Made at consent", new_access: "write" }, onConsent: (html) => { page = html; } });
  assert.match(page, /New projects go in/);
  assert.match(page, /<h3 class="wsh" id="wsh-\d+">Bob&#39;s team|<h3 class="wsh" id="wsh-\d+">Bob's team/);
  const created = ok(await bob.req("GET", "/api/projects")).projects.find((p) => p.title === "Made at consent");
  assert.ok(created && created.workspace_id === WS, "created in the chosen workspace");
  assert.equal((await made.call("list_projects", {})).isError, false);
  // Suspended: the same choice is refused and nothing is created.
  const sqlRun = (q) => execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", h.dir, "--command", q], { cwd: ROOT, stdio: "ignore" });
  sqlRun(`UPDATE workspaces SET status = 'suspended' WHERE id = '${WS}'`);
  try {
    await assert.rejects(h.connectMcpAgent({}, { clientName: "Into suspended", extra: { new_workspace: WS, new_title: "Should not exist", new_access: "read" } }), /no interstitial redirect/);
  } finally { sqlRun(`UPDATE workspaces SET status = 'active' WHERE id = '${WS}'`); }
  assert.equal(ok(await bob.req("GET", "/api/projects")).projects.some((p) => p.title === "Should not exist"), false);
  // A plain member can't explicitly target the shared workspace for a new project.
  ok(await bob.req("PATCH", `/api/workspaces/${WS}/members/${ownerId}`, { role: "member" }));
  await assert.rejects(h.connectMcpAgent({}, { clientName: "Member new", extra: { new_workspace: WS, new_title: "Member made", new_access: "read" } }), /no interstitial redirect/);
  assert.equal(ok(await bob.req("GET", "/api/projects")).projects.some((p) => p.title === "Member made"), false);
  // Picking a shared project where you're only a member and typing a new project (with no new_workspace picker)
  // creates the new project in Personal rather than hitting an admin dead end.
  const memberMulti = await h.connectMcpAgent({ [BOBP]: "read" }, { clientName: "Member multi", extra: { new_title: "Member personal fallback", new_access: "write" } });
  const fallbackProj = ok(await owner.req("GET", "/api/projects")).projects.find((p) => p.title === "Member personal fallback");
  assert.ok(fallbackProj && fallbackProj.workspace_id !== WS, "new project fell back to Personal");
  assert.equal((await memberMulti.call("list_projects", {})).data.projects.length, 2);
});
