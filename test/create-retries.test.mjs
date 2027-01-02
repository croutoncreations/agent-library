// Retry contract (docs/agent-setup.md#security-and-conflicts, docs/templates.md): retrying a create with the same
// Idempotency-Key returns the original result, also when the destination folder was renamed, moved or deleted
// between the two attempts, and the retry creates no folders. Real wrangler dev; synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { startServer, key, sha256, ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const PORT = SERVER_PORTS["create-retries"];
const API = `http://127.0.0.1:${PORT}`; // machine host (MCP_HOST)
const APP = `http://localhost:${PORT}`; // owner host (APP_HOST)
const P = "syn-retry", base = `/api/projects/${P}`;
let s, owner, secret, templateId;

before(async () => {
  s = await startServer("create-retries", PORT, {
    vars: { MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`, APP_CONNECT_ENABLED: "1",
      RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000" },
    readyBase: APP,
  });
  owner = await s.loginAt(APP);
  assert.equal((await owner.req("POST", "/api/projects", { id: P, title: "Synthetic retries" })).status, 201);
  const k = await owner.req("POST", "/api/api-keys", { label: "retry test", lifetime_days: 1, projects: [{ project_id: P, access: "read_write" }] });
  assert.equal(k.status, 201, JSON.stringify(k.body));
  secret = k.body.secret;
  const src = await owner.req("POST", base + "/artifacts", { title: "Source", body: "# {{title}}" });
  assert.equal(src.status, 201, JSON.stringify(src.body));
  const tpl = await owner.req("POST", base + "/templates", { source_artifact_id: src.body.artifact_id, source_revision: 1, title: "Template" });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
  templateId = tpl.body.artifact_id;
});
after(async () => { await s?.stop(); });

async function v1(path, body, idem) {
  const r = await fetch(`${API}/v1/projects/${P}${path}`, { method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "idempotency-key": idem }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const folders = async () => (await owner.req("GET", base + "/folders")).body.folders;
const paths = async () => (await folders()).map((f) => f.path).sort();
const idOf = async (path) => (await folders()).find((f) => f.path === path).id;
const rename = async (path, name) => {
  const r = await owner.req("PATCH", `${base}/folders/${await idOf(path)}`, { name });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const count = async () => (await owner.req("GET", base + "/artifacts")).body.artifacts.length;

// The owner changes the destination after the first attempt; the caller, who lost the response, sends it again.
async function retried(path, body, change) {
  const idem = key("retry");
  const first = await v1(path, body, idem);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  await change(first.body);
  const before = { folders: await paths(), count: await count() };
  const again = await v1(path, body, idem);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.artifact_id, first.body.artifact_id);
  assert.equal(again.body.idempotent_replay, true);
  assert.deepEqual({ folders: await paths(), count: await count() }, before, "a replay creates nothing");
  return idem;
}

const creates = {
  markdown: (to) => ["/files", { title: "Report", body: "# report", ...to }],
  json: (to) => ["/files", { kind: "json", title: "data.json", content: "{}", ...to }],
  template: (to) => ["/files/from-template", { template_id: templateId, template_revision: 1, title: "Copy", ...to }],
};

for (const [name, make] of Object.entries(creates)) {
  test(`${name}: a retry by folder path replays after the folder is renamed`, async () => {
    await retried(...make({ folder: `${name}-path` }), () => rename(`${name}-path`, `${name}-path-renamed`));
  });

  test(`${name}: a retry by folder_id replays after the folder is renamed`, async () => {
    const made = await owner.req("POST", base + "/folders", { path: `${name}-id` });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    await retried(...make({ folder_id: made.body.id }), () => rename(`${name}-id`, `${name}-id-renamed`));
  });
}

test("a retry replays after the document is moved out and the folder deleted", async () => {
  const made = await owner.req("POST", base + "/folders", { path: "gone" });
  await retried(...creates.markdown({ folder_id: made.body.id }), async (first) => {
    const moved = await owner.req("PATCH", `${base}/artifacts/${first.artifact_id}`, { expected_meta_version: 1, folder: "" });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const del = await owner.req("DELETE", `${base}/folders/${made.body.id}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
  });
});

test("reusing a key for a different destination is still refused, without creating the folder", async () => {
  const idem = await retried(...creates.markdown({ folder: "Kept" }), async () => {});
  const before = { folders: await paths(), count: await count() };
  for (const to of [{ folder: "elsewhere" }, { folder: "" }, {}, { folder_id: await idOf("Kept") + "x" }]) {
    const r = await v1(...creates.markdown(to), idem);
    assert.ok([404, 422].includes(r.status), `${JSON.stringify(to)}: ${r.status} ${JSON.stringify(r.body)}`);
  }
  assert.deepEqual({ folders: await paths(), count: await count() }, before);
  // Folder names are case-insensitive, so this is the same request.
  assert.equal((await v1(...creates.markdown({ folder: "kept" }), idem)).body.idempotent_replay, true);
});

// Earlier Workers hashed the resolved folder (path and id) instead of the folder as named.
test("a record written before the upgrade still replays", async () => {
  const idem = key("retry");
  const [path, body] = creates.markdown({ folder: "Upgrade" });
  const first = await v1(path, body, idem);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const earlier = sha256(JSON.stringify(["markdown", body.title, body.body, "Upgrade", await idOf("Upgrade"), null]));
  execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir,
    "--command", `UPDATE idempotency SET digest = '${earlier}' WHERE key = '${idem}'`], { cwd: ROOT, stdio: "ignore", env: { ...process.env, CI: "1" } });
  const again = await v1(path, body, idem);
  assert.equal(again.body.artifact_id, first.body.artifact_id, JSON.stringify(again.body));
  assert.equal(again.body.idempotent_replay, true);
});
