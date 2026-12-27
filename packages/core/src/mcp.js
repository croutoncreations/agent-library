import { UPDATE_METADATA_DESCRIPTION, UPDATE_METADATA_FIELDS, updateMetadataTool } from "./metadata-tool.js";
import { authenticate, authorizeProject, enforceRate } from "./auth.js";
import { WEB_URL_OUTPUT_SCHEMAS, WEB_URL_TOOL_NOTE, appOrigin, withWebUrls } from "./links.js";
import { addressLinks, resolveProjectRef } from "./paths.js";
import { __name } from "./runtime.js";
import { RS_SCHEMA, RT_ID_TOO_LONG, addComment, appConnectEnabled, auditDenied, createMarkdown, diffRevisions, getArtifact, history, legacyConnectionInfo, listArtifacts, listChanges, listComments, listProjects, provenance, readTextChunk, restoreMetadata, restoreRevision, rsToolReady, rtChunkLimit, rtFit, rtIdBytes, saveMarkdown, searchArtifacts, tplTools, updateMetadata } from "./service.js";
import { FD_FOLDER_PROP, FD_LIST_PROPS, fdTools } from "./folders.js";
import { TEXT_UPLOAD_KINDS, UPLOAD_BEGIN_DESCRIPTION, UPLOAD_FINISH_DESCRIPTION, uploadBegin, uploadBeginFields, uploadFinish } from "./uploads.js";
import { RV_REVIEWED_ARG, rvReviewedArgs, rvTools } from "./review/tools.js";
import { rvAnyReview } from "./review/service.js";
import { CHANGE_NOTE_SCHEMA, HttpError, idemKey, mcpClientInfo, readTextCapped, rememberClientInfo } from "./util.js";

var SUPPORTED2 = ["2025-11-25", "2025-06-18", "2025-03-26"];
var S2 = /* @__PURE__ */ __name((props, required) => ({ type: "object", properties: props, required, additionalProperties: false }), "S");
var P2 = { type: "string", description: "Project ID or path (workspace/project)" };
var A2 = { type: "string", description: "Artifact ID" };
var K2 = { type: "string", description: "Idempotency key (8-128 chars); reuse it when retrying the same request" };
var unwrap2 = /* @__PURE__ */ __name((r) => r && typeof r.status === "number" && "body" in r ? r.body : r, "unwrap");
var TOOLS2 = [
  { name: "connection_info", description: "Identify this authenticated grant and current project access. Read-only; compare the safe ID in Connections.", inputSchema: S2({}, []), annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, run: (c) => legacyConnectionInfo(c) },
  ...tplTools(false),
  ...fdTools(false),
  ...rvTools(false),
  { name: "list_changes", description: "Poll published changes in one explicit project. WITHOUT cursor establishes a current checkpoint and returns NO history (initialized=true). Store next_cursor; follow has_more, then poll again. At-least-once: deduplicate by event_id. Cursors expire after 30 days; checkpoint BEFORE reconciling current content. Publishers excluded. No bodies or push notifications.", inputSchema: S2({ project_id: { type: "string", maxLength: 110, description: "Project ID or path (workspace/project)" }, cursor: { type: "string", maxLength: 2048 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["project_id"]), run: (c,a) => listChanges(c,a.project_id,a) },
  { name: "search_artifacts", description: "Ranked keyword search of currently readable projects, with excerpts and revision-pinned links. Word forms and word starts match; documents with every word first, else some of them (match: \"some\"). Live pagination.", inputSchema: RS_SCHEMA, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, run: (c,a) => searchArtifacts(c,a,"mcp") },
  { name: "list_projects", description: "List projects this identity may access.", inputSchema: S2({}, []), run: (c) => listProjects(c) },
  {
    name: "list_artifacts",
    description: "List artifacts; optional query filters by title. Paginated (50). To search document text, use search_artifacts if it is listed.",
    inputSchema: S2({ project_id: P2, query: { type: "string" }, cursor: { type: "string" }, ...FD_LIST_PROPS }, ["project_id"]),
    run: (c, a) => listArtifacts(c, a.project_id, { query: a.query, cursor: a.cursor, folderId: a.folder_id, folder: a.folder, recursive: a.recursive })
  },
  {
    name: "read_artifact",
    description: "Read an artifact's current (or given) revision. Markdown returns body; binaries return metadata and an authenticated content_url. For long documents pass max_bytes (4096-524288) to get one bounded chunk, then pass next_cursor until eof: every chunk comes from the same version (revision + sha256), so concurrent edits never mix in; a revision_changed error means start again.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, revision: { type: "integer" }, reviewed: RV_REVIEWED_ARG, cursor: { type: "string", maxLength: 512 }, max_bytes: { type: "integer", minimum: 4096, maximum: 524288 } }, ["project_id", "artifact_id"]),
    run: async (c, a0) => { const a = await rvReviewedArgs(c, a0.project_id, a0); return a.cursor != null || a.max_bytes != null ? readTextChunk(c, a.project_id, a.artifact_id, { revision: a.revision, cursor: a.cursor, maxBytes: a.max_bytes, encoding: "mcp" }) : getArtifact(c, a.project_id, a.artifact_id, a.revision); }
  },
  {
    name: "artifact_history",
    description: "List immutable versions, newest first (50 per page; pass next_cursor for older ones), with who made each (via, self-reported client_info) and why (change_note). Title/folder/tag changes are listed under meta_versions.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, cursor: { type: "string" } }, ["project_id", "artifact_id"]),
    run: (c, a) => history(c, a.project_id, a.artifact_id, { cursor: a.cursor })
  },
  {
    name: "diff_revisions",
    description: "Compare two versions (default: current against previous). Text diffs return unified hunks and added/removed counts when bounded; non-identical inputs over 1 MiB or 20,000 lines return no hunks and null counts. Identical hashes still report identical.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, from: { type: "integer" }, to: { type: "integer" } }, ["project_id", "artifact_id"]),
    run: (c, a) => diffRevisions(c, a.project_id, a.artifact_id, a.from, a.to)
  },
  {
    name: "restore_revision",
    description: "Restore an earlier version's content as a new version (nothing is deleted). expected_revision must be the current revision. Set change_note to why.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, expected_revision: { type: "integer" }, from_revision: { type: "integer" }, change_note: CHANGE_NOTE_SCHEMA, idempotency_key: K2 }, ["project_id", "artifact_id", "expected_revision", "from_revision", "idempotency_key"]),
    run: async (c, a) => unwrap2(await restoreRevision(c, a.project_id, a.artifact_id, { expected_revision: a.expected_revision, from_revision: a.from_revision, change_note: a.change_note }, idemKey(a.idempotency_key)))
  },
  {
    name: "update_metadata",
    description: UPDATE_METADATA_DESCRIPTION + " Set change_note to why.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, ...UPDATE_METADATA_FIELDS, idempotency_key: K2 }, ["project_id", "artifact_id", "expected_meta_version", "idempotency_key"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    write: true,
    run: (c, a) => updateMetadataTool(c, a.project_id, a).then(unwrap2)
  },
  {
    name: "restore_metadata",
    description: "Restore an earlier title, folder and tags (see meta_versions in artifact_history) as a new metadata version. expected_meta_version must be current. Set change_note to why.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, expected_meta_version: { type: "integer" }, from_version: { type: "integer" }, change_note: CHANGE_NOTE_SCHEMA, idempotency_key: K2 }, ["project_id", "artifact_id", "expected_meta_version", "from_version", "idempotency_key"]),
    run: async (c, a) => unwrap2(await restoreMetadata(c, a.project_id, a.artifact_id, { expected_meta_version: a.expected_meta_version, from_version: a.from_version, change_note: a.change_note }, idemKey(a.idempotency_key)))
  },

  {
    name: "create_markdown",
    description: 'Create a document: Markdown by default, or format "html" for a static HTML page (scripts/external resources removed when shown; embed same-project media with src="art_\u2026"). For large text, use upload_begin \u2192 HTTP PUT \u2192 upload_finish when available.',
    inputSchema: S2({ project_id: P2, title: { type: "string" }, body: { type: "string" }, folder: FD_FOLDER_PROP, format: { type: "string", enum: ["markdown", "html"] }, change_note: CHANGE_NOTE_SCHEMA, idempotency_key: K2 }, ["project_id", "title", "idempotency_key"]),
    run: async (c, a) => unwrap2(await createMarkdown(c, a.project_id, a, idemKey(a.idempotency_key), a.format === "html" ? "html" : "markdown"))
  },
  {
    name: "save_markdown",
    description: "Save a new revision of a Markdown or HTML document. Fails with revision_conflict if expected_revision is not the current head; your text is not discarded \u2014 re-read and merge explicitly. Every save is kept as an immutable version. Always set change_note to one line on why you made the change; the owner reads it in History. For large Markdown or HTML that will not fit a tool request, use upload_begin \u2192 HTTP PUT raw UTF-8 \u2192 upload_finish, if those tools are available and you can make HTTP requests.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, expected_revision: { type: "integer" }, body: { type: "string" }, change_note: CHANGE_NOTE_SCHEMA, idempotency_key: K2 }, ["project_id", "artifact_id", "expected_revision", "body", "idempotency_key"]),
    run: async (c, a) => unwrap2(await saveMarkdown(c, a.project_id, a.artifact_id, a, idemKey(a.idempotency_key)))
  },
  {
    name: "add_comment",
    description: "Comment on a specific revision.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, revision: { type: "integer" }, body: { type: "string" }, idempotency_key: K2 }, ["project_id", "artifact_id", "revision", "body", "idempotency_key"]),
    run: async (c, a) => unwrap2(await addComment(c, a.project_id, a.artifact_id, a, idemKey(a.idempotency_key)))
  },
  {
    name: "list_comments",
    description: "List comments, oldest first: the newest 200, then pass next_cursor for the 200 before them.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, cursor: { type: "string", maxLength: 512 } }, ["project_id", "artifact_id"]),
    run: (c, a) => listComments(c, a.project_id, a.artifact_id, a.cursor)
  },
  // Replaced per request by legacyUploadBegin (its fields depend on App Connect).
  { name: "upload_begin" },
  {
    name: "upload_finish",
    description: UPLOAD_FINISH_DESCRIPTION,
    inputSchema: S2({ project_id: P2, upload_id: { type: "string" }, idempotency_key: K2 }, ["project_id", "upload_id", "idempotency_key"]),
    run: async (c, a) => unwrap2(await uploadFinish(c, a.project_id, a.upload_id, idemKey(a.idempotency_key)))
  },
  {
    name: "trash_artifact",
    description: "Move to trash (recoverable by the owner). There is no permanent delete.",
    inputSchema: S2({ project_id: P2, artifact_id: A2, expected_meta_version: { type: "integer" }, idempotency_key: K2 }, ["project_id", "artifact_id", "expected_meta_version", "idempotency_key"]),
    run: async (c, a) => unwrap2(await updateMetadata(c, a.project_id, a.artifact_id, { expected_meta_version: a.expected_meta_version, trashed: true }, idemKey(a.idempotency_key)))
  }
];
// Text (Markdown and HTML; JSON and CSV with App Connect) or binary; text acceptance is this transport's option.
var legacyUploadBeginCache = /* @__PURE__ */ new Map();
function legacyUploadBegin(appConnect) {
  let t = legacyUploadBeginCache.get(appConnect);
  if (t) return t;
  const f = uploadBeginFields(appConnect);
  t = {
    name: "upload_begin",
    description: UPLOAD_BEGIN_DESCRIPTION + " Resolve a relative put_url against this server and use the same bearer credential.",
    inputSchema: S2(
      { project_id: P2, title: { type: "string", description: f.title }, folder: { ...FD_FOLDER_PROP, description: f.folder }, folder_id: f.folder_id, ...f.appConnect, artifact_id: { ...A2, description: f.artifact_id }, expected_revision: { type: "integer" }, mime: f.mime, size: f.size, sha256: { type: "string" }, change_note: CHANGE_NOTE_SCHEMA, idempotency_key: K2 },
      ["project_id", "mime", "size", "sha256", "idempotency_key"]
    ),
    run: async (c, a) => {
      // Text uploads record change_note at begin; a binary upload records it here, as OAuth upload_begin does. Its
      // note is checked after authorization (a read-only grant gets 403, not a change_note error); uploadBegin re-checks.
      const text = typeof a.mime === "string" && Object.hasOwn(TEXT_UPLOAD_KINDS, a.mime);
      let note = null;
      if (!text) {
        await authorizeProject(c, a.project_id, true);
        note = provenance(c, a)[4];
      }
      const r = unwrap2(await uploadBegin(c, a.project_id, a, idemKey(a.idempotency_key), { allowText: true }));
      if (note && r?.upload_id && !text) await c.env.DB.prepare("UPDATE uploads SET change_note = ? WHERE id = ? AND principal_id = ? AND state = 'pending' AND change_note IS NULL").bind(note, r.upload_id, c.principal.id).run();
      return r;
    }
  };
  legacyUploadBeginCache.set(appConnect, t);
  return t;
}
var legacyTools = (env) => TOOLS2.map((t) => t.name === "upload_begin" ? legacyUploadBegin(appConnectEnabled(env)) : t);
var rpc2 = /* @__PURE__ */ __name((id, result) => ({ jsonrpc: "2.0", id, result }), "rpc");
var rpcErr2 = /* @__PURE__ */ __name((id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), "rpcErr");
async function handleMcp(req, env, requestId, origin) {
  const hdr = { "content-type": "application/json", "cache-control": "no-store" };
  const o = req.headers.get("origin");
  if (o && o !== origin) return new Response(JSON.stringify(rpcErr2(null, -32600, "Origin not allowed")), { status: 403, headers: hdr });
  const unauth = (code = "unauthenticated", msg2 = "Bearer token required") => new Response(JSON.stringify(rpcErr2(null, -32001, msg2)), {
    status: 401,
    headers: { ...hdr, "www-authenticate": `Bearer realm="agent-library", error="invalid_token", error_description="${code}", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }
  });
  const limited = (e) => new Response(JSON.stringify(rpcErr2(null, -32002, e.message)), { status: 429, headers: { ...hdr, "retry-after": String(e.extra?.retry_after_seconds ?? 60) } });
  if (req.method === "GET") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (req.method === "DELETE") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!req.headers.get("authorization")) return unauth();
  let ctx;
  try {
    ctx = await authenticate(req, env, requestId);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) return limited(e);
    if (e instanceof HttpError) return unauth(e.code, e.message);
    throw e;
  }
  if (ctx.principal.kind !== "agent") return unauth();
  const pv = req.headers.get("mcp-protocol-version");
  if (pv && !SUPPORTED2.includes(pv)) return new Response(JSON.stringify(rpcErr2(null, -32600, "Unsupported protocol version")), { status: 400, headers: hdr });
  // At most 2 MiB of UTF-8 bytes.
  const text = await readTextCapped(req, 2 * 1024 * 1024);
  if (text === null) return new Response(JSON.stringify(rpcErr2(null, -32600, "Payload too large. For document content, use upload_begin, HTTP PUT raw UTF-8 bytes to put_url with your bearer credential, then upload_finish (text up to 10 MiB). This requires an HTTP-capable client; otherwise send a smaller document.")), { status: 413, headers: hdr });
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return new Response(JSON.stringify(rpcErr2(null, -32700, "Parse error")), { status: 400, headers: hdr });
  }
  if (Array.isArray(msg) || msg?.jsonrpc !== "2.0" || typeof msg.method !== "string")
    return new Response(JSON.stringify(rpcErr2(msg?.id, -32600, "Invalid request")), { status: 400, headers: hdr });
  if (msg.id === void 0) return new Response(null, { status: 202 });
  const rtLim = rtChunkLimit(msg);
  if (rtLim?.idTooLong) return new Response(JSON.stringify(RT_ID_TOO_LONG), { status: 400, headers: hdr });
  const MUTATING = /* @__PURE__ */ new Set(["create_markdown", "save_markdown", "add_comment", "upload_begin", "upload_finish", "trash_artifact", "update_metadata", "restore_revision", "restore_metadata", "create_from_template", "withdraw_proposal", "review_proposal", "review_revision"]);
  try {
    await enforceRate(ctx, msg.method === "tools/call" && MUTATING.has(msg.params?.name));
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) return limited(e);
    throw e;
  }
  const reply = (body2) => new Response(rtFit(body2, rtLim), { status: 200, headers: hdr });
  const searchReady = await rsToolReady(env,msg);
  // Review tools are listed only to a connection that was allowed to review.
  const rvListReview = msg.method === "tools/list" && !!ctx.grant?.id && await rvAnyReview(env, "grant", ctx.grant.id);
  switch (msg.method) {
    case "initialize": {
      const want = msg.params?.protocolVersion;
      if (ctx.grant?.id) await rememberClientInfo(env, "grants", ctx.grant.id, msg.params);
      return reply(rpc2(msg.id, {
        protocolVersion: SUPPORTED2.includes(want) ? want : SUPPORTED2[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "agent-library", version: "0.1.0" },
        instructions: `Agent Library: project-scoped ${appConnectEnabled(env) ? "Markdown, HTML and supported data documents" : "Markdown and HTML documents"}, plus binary artifacts. Saves require expected_revision; mutations require idempotency_key. When saving, creating or restoring a document (tools with a change_note field), always set change_note to one line on why; the owner reads it in History. Large text uses upload_begin \u2192 HTTP PUT raw UTF-8 \u2192 upload_finish; this needs an HTTP-capable client. In Markdown, a \`\`\`mermaid fenced block is shown to readers as a diagram (Mermaid syntax; the source stays readable if it fails).`
      }));
    }
    case "ping":
      return reply(rpc2(msg.id, {}));
    case "tools/list":
      return reply(rpc2(msg.id, { tools: legacyTools(env).filter(t => (t.name !== "search_artifacts" || searchReady) && (!t.write || !!ctx.grant?.can_write) && (!t.review || rvListReview)).map(({ name, description, inputSchema, annotations }) => ({
        annotations,
        name,
        description: WEB_URL_OUTPUT_SCHEMAS[name] ? description + WEB_URL_TOOL_NOTE : description,
        inputSchema,
        ...WEB_URL_OUTPUT_SCHEMAS[name] ? { outputSchema: WEB_URL_OUTPUT_SCHEMAS[name] } : {}
      })) }));
    case "tools/call": {
      const tool = legacyTools(env).filter(t => t.name !== "search_artifacts" || searchReady).find((t) => t.name === msg.params?.name);
      if (!tool) return reply(rpcErr2(msg.id, -32602, "Unknown tool"));
      const args = msg.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return reply(rpcErr2(msg.id, -32602, "arguments must be an object"));
      const allowed = new Set(Object.keys(tool.inputSchema.properties));
      for (const k of Object.keys(args)) if (!allowed.has(k)) return reply(rpcErr2(msg.id, -32602, `Unknown argument ${k}`));
      // A missing required argument is the caller's mistake (it used to reach the database as undefined: a 500).
      const missing = (tool.inputSchema.required ?? []).find((k) => args[k] === undefined || args[k] === null);
      if (missing) return reply(rpcErr2(msg.id, -32602, `Missing argument ${missing}`));
      if (typeof args.project_id === "string" && args.project_id.includes("/")) args.project_id = await resolveProjectRef(env, args.project_id);
      if (Array.isArray(args.project_ids) && args.project_ids.length <= 20) args.project_ids = await Promise.all(args.project_ids.map((x) => resolveProjectRef(env, x)));
      try {
        const result = await addressLinks(env, withWebUrls(tool.name, args, args.project_id, await tool.run({ ...ctx, clientInfo: mcpClientInfo(msg.params, ctx.grantClientInfo), rpcIdBytes: rtIdBytes(msg.id) }, args), appOrigin(env.APP_HOST) ?? origin), [ctx.grant?.project_id]);
        return reply(rpc2(msg.id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        if (e.status === 401 || e.status === 403) await auditDenied(ctx, args.project_id ?? null, "mcp." + tool.name, e.code);
        if (e.status === 401) return unauth(e.code, e.message);
        const err2 = { status: e.status, code: e.code, message: e.message, ...e.extra ?? {} };
        return reply(rpc2(msg.id, { content: [{ type: "text", text: JSON.stringify({ error: err2 }) }], structuredContent: { error: err2 }, isError: true }));
      }
    }
    default:
      return reply(rpcErr2(msg.id, -32601, "Method not found"));
  }
}

export { handleMcp };
