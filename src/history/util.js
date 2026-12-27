// Version history: shared input schema and the MCP client name reader (docs/version-history.md).
var CHANGE_NOTE_MAX = 280;
var CHANGE_NOTE_SCHEMA = { type: "string", maxLength: 280, description: "Always include: why you made this change, in one line (e.g. \"Fixed the broken table in Results\"). The owner sees it in the document's history next to who made it. Optional only for old clients." };
// MCP clientInfo is self-reported by the client; never treated as identity. Standard MCP only, nothing custom:
// MCP 2026-07-28 clients send it on every request (params._meta["io.modelcontextprotocol/clientInfo"]); older
// clients send it once, in initialize params.clientInfo, which the endpoints remember on the connection/grant
// (rememberClientInfo) and use when a request carries none. Returns "name version" (<= 120 printable chars) or null.
function mcpClientInfo(params, fallback) {
  const m = params && typeof params === "object" ? params._meta : null;
  const ci = m && typeof m === "object" && m["io.modelcontextprotocol/clientInfo"] || params && params.clientInfo;
  let s = null;
  if (ci && typeof ci === "object" && typeof ci.name === "string") s = ci.name + (typeof ci.version === "string" ? " " + ci.version : "");
  if (typeof s !== "string") s = typeof fallback === "string" ? fallback : null;
  if (s === null) return null;
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
  return s || null;
}
// Remember the initialize clientInfo for clients that do not repeat it per request. Best effort, never fails a call.
async function rememberClientInfo(env, table, id, params) {
  const s = mcpClientInfo(params, null);
  if (!s || !id || (table !== "oauth_connections" && table !== "grants")) return;
  await env.DB.prepare(`UPDATE ${table} SET client_info = ? WHERE id = ? AND (client_info IS NULL OR client_info <> ?)`).bind(s, id, s).run().catch(() => {});
}

// Shared by OAuth and legacy MCP. The metadata service also accepts owner-only fields,
// so forward only the three details advertised to agents.
var UPDATE_METADATA_DESCRIPTION = 'Rename a document, move it to a folder or replace its tags without changing the content. Supply at least one of title, folder or tags. Omitted fields stay unchanged. Use artifact.meta_version from read_artifact as expected_meta_version. On metadata_conflict re-read before retrying. On an existing document requiring review this replaces your pending proposal and returns pending_review. Set change_note to why.';
var UPDATE_METADATA_FIELDS = {
  expected_meta_version: { type: "integer", minimum: 1 },
  title: { type: "string", minLength: 1, maxLength: 200 },
  folder: { type: "string", maxLength: 200, description: 'Project-relative path, e.g. "Work/Plans". Missing folders are created. Use "" for the project root.' },
  tags: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 40 }, description: "Full replacement list. Use [] to clear tags." },
  change_note: CHANGE_NOTE_SCHEMA
};
function updateMetadataTool(ctx, projectId, args) {
  const { artifact_id, expected_meta_version, title, folder, tags, change_note, idempotency_key } = args;
  str(artifact_id, "artifact_id", 64, { min: 1 });
  if (change_note !== undefined) str(change_note, "change_note", CHANGE_NOTE_MAX);
  if (title === undefined && folder === undefined && tags === undefined)
    throw new HttpError(400, "invalid_input", "Supply at least one of title, folder or tags");
  if (title !== undefined && !str(title, "title", 200).trim())
    throw new HttpError(400, "invalid_input", "title cannot be blank");
  if (folder !== undefined) str(folder, "folder", 200);
  return updateMetadata(ctx, projectId, artifact_id, { expected_meta_version, title, folder, tags, change_note }, idemKey(idempotency_key), { detailsOnly: true });
}
