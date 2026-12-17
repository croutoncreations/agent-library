// Idempotency keys are scoped per OAuth connection. Every OAuth connection runs as the owner's principal, so before
// this fix two connections (and the owner's browser) shared one key namespace: an agent reusing a key that another
// connection had used got 422 idempotency_key_reused for an unrelated write, and an identical request replayed the
// other connection's result. Real Worker (wrangler dev, local D1/R2) and real OAuth consent; synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { key, sha256 } from "./helpers.mjs";
import { makePng } from "./make-fixtures.mjs";

const P = "idem-scope";
let h, owner, a, b;
const ok = (r, msg) => { assert.equal(r.isError, false, (msg ? msg + ": " : "") + JSON.stringify(r.data)); return r.data; };

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["oauth-idem-scope"] });
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: P, title: "Idempotency scope" })).status, 201);
  a = await h.connectMcpAgent({ [P]: "write" }, { clientName: "Agent A" });
  b = await h.connectMcpAgent({ [P]: "write" }, { clientName: "Agent B" });
});
after(async () => { await h?.stop(); });

test("two connections can use the same key for different documents", async () => {
  const k = key("same");
  const ra = ok(await a.call("create_markdown", { project_id: P, title: "From A", body: "a", idempotency_key: k }));
  const rb = ok(await b.call("create_markdown", { project_id: P, title: "From B", body: "b", idempotency_key: k }), "B's unrelated create");
  assert.notEqual(rb.artifact_id, ra.artifact_id);
  assert.notEqual(rb.idempotent_replay, true);
});

test("an identical request from another connection is a new write, not the first connection's replay", async () => {
  const k = key("twin");
  const input = { project_id: P, title: "Same input", body: "same", idempotency_key: k };
  const ra = ok(await a.call("create_markdown", input));
  const rb = ok(await b.call("create_markdown", input));
  assert.notEqual(rb.artifact_id, ra.artifact_id, "B must not receive A's document");
  assert.notEqual(rb.idempotent_replay, true);
});

test("a retry by the same connection still replays, and a different request with its key is still refused", async () => {
  const k = key("retry");
  const input = { project_id: P, title: "Retried", body: "r", idempotency_key: k };
  const first = ok(await a.call("create_markdown", input));
  const again = ok(await a.call("create_markdown", input));
  assert.equal(again.artifact_id, first.artifact_id);
  assert.equal(again.idempotent_replay, true);
  const reused = await a.call("create_markdown", { ...input, title: "Something else" });
  assert.equal(reused.isError, true);
  assert.equal((reused.data?.error ?? reused.data).code, "idempotency_key_reused");
});

test("the owner's browser and a connection do not share keys", async () => {
  const k = key("owner");
  const o = await owner.req("POST", `/api/projects/${P}/artifacts`, { title: "Owner doc", body: "o" }, { idem: k });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const r = ok(await a.call("create_markdown", { project_id: P, title: "Agent doc", body: "x", idempotency_key: k }));
  assert.notEqual(r.artifact_id, o.body.artifact_id);
});

// The template half is regression coverage (its ownership gate re-reads the stored key). The upload half was already
// per-connection before this fix; it guards that retries still replay through the shared scope helper.
test("templates and uploads use the per-connection scope too", async () => {
  const src = (await owner.req("POST", `/api/projects/${P}/artifacts`, { title: "Template source", body: "# {{title}}" })).body.artifact_id;
  const t = await owner.req("POST", `/api/projects/${P}/templates`, { source_artifact_id: src, source_revision: 1, title: "Weekly", description: "d" });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const k = key("tpl");
  const args = { project_id: P, template_id: t.body.artifact_id, template_revision: 1, title: "Week 1", idempotency_key: k };
  const ta = ok(await a.call("create_from_template", args));
  const tb = ok(await b.call("create_from_template", args), "B's template copy with A's key");
  assert.notEqual(tb.artifact_id, ta.artifact_id);
  assert.equal(ok(await a.call("create_from_template", args)).artifact_id, ta.artifact_id, "A's retry replays");

  const png = makePng(8, 8);
  const ku = key("up");
  const up = { project_id: P, title: "shot.png", mime: "image/png", size: png.length, sha256: sha256(png), change_note: "scope test", idempotency_key: ku };
  const ua = ok(await a.call("upload_begin", up));
  assert.equal(ok(await a.call("upload_begin", up)).upload_id, ua.upload_id, "A's retry of upload_begin replays");
  const ub = ok(await b.call("upload_begin", { ...up, title: "other.png" }), "B's upload_begin with A's key");
  assert.notEqual(ub.upload_id, ua.upload_id);
});
