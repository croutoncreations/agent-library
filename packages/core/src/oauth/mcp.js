import { UPDATE_METADATA_DESCRIPTION, UPDATE_METADATA_FIELDS, updateMetadataTool } from "../metadata-tool.js";
import { MODERN, HANDSHAKE, VERSIONS, protocolError, diagnostic } from "./protocol.js";
import { readBlobBytes } from "../content-store.js";
import { mcpIcons } from "../pwa.js";
import { insufficientScope } from "@cloudflare/workers-oauth-provider";
import { agentRate, limitsFor, rateLimit } from "../auth.js";
import { byteLength } from "../formats.js";
import { WEB_URL_OUTPUT_SCHEMAS, WEB_URL_TOOL_NOTE, accessHelp, appOrigin, artifactWebUrl, manageAccessUrl, openWebUrl, withWebUrls } from "../links.js";
import { addressLinks, projectPaths, resolveProjectRef } from "../paths.js";
import { SCOPES, liveConnection } from "./server.js";
import { __name } from "../runtime.js";
import { FILE_BYTES_CEILING } from "../limits.js";
import { gettingStarted } from "../onboarding/service.js";
import { BINARY_TYPES, IMAGE_TYPES, RS_SCHEMA, RT_ID_TOO_LONG, RT_KINDS_ALL, RT_KINDS_DOCS, appConnectEnabled, connectionInfo, createMarkdown, db, diffRevisions, getArtifact, history, listArtifacts, listChanges, loadArtifact, provenance, readRecords, readTextChunk, restoreMetadata, restoreRevision, rsToolReady, rtChunkLimit, rtFit, rtIdBytes, saveMarkdown, searchArtifacts, tplTools } from "../service.js";
import { RV_REVIEWED_ARG, rvReviewedArgs, rvTools } from "../review/tools.js";
import { FD_FOLDER_PROP, FD_LIST_PROPS, fdTools } from "../folders.js";
import { rvAnyReview, rvGatedActor, serveProposalContent } from "../review/service.js";
import { TEXT_UPLOAD_KINDS, UPLOAD_BEGIN_DESCRIPTION, UPLOAD_FINISH_DESCRIPTION, serveContent, uploadBegin, uploadBeginFields, uploadFinish, uploadPut } from "../uploads.js";
import { CHANGE_NOTE_SCHEMA, HttpError, errorBody, errorLogFields, idemKey, json, mcpClientInfo, nowIso, nowMs, randomId, readTextCapped, rememberClientInfo, sha256Hex, str } from "../util.js";

function truncateUtf8(s, max) {
  if (byteLength(s) <= max) return { text: s, truncated: false };
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = lo + hi + 1 >> 1;
    if (byteLength(s.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--;
  return { text: s.slice(0, lo), truncated: true };
}
function toolsFor(env) {
  if (!appConnectEnabled(env)) return TOOLS;
  return [...TOOLS.map((t) => t.name === "list_artifacts" ? {
    ...t,
    description: "List documents and data files (Markdown, JSON, CSV) in a connected project; optional query filters by title. Paginated. To search document text, use search_artifacts if it is listed.",
    inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, ...AC_LIST_PROPS } }
  } : t), READ_RECORDS];
}
async function handleOAuthMcp(req, env, ctx) {
  const trace = {};
  let response;
  try {
    response = await dispatchMcp(req, env, ctx, trace);
    return response;
  } finally {
    if (env.MCP_DIAGNOSTICS === "1") {
      console.log("oauth_mcp " + JSON.stringify(diagnostic(trace.method, req.headers.get("mcp-protocol-version"),
        response?.status ?? 500, trace.code, trace.toolError)));
    }
  }
}

async function dispatchMcp(req, env, ctx, trace) {
  let rtLim = null, rateBudget = 0;
  const pv = req.headers.get("mcp-protocol-version");
  const modern = pv === MODERN;
  const reply = (body, status = 200, headers = HDR) => {
    if (modern && body.result) body.result.resultType = "complete";
    trace.code = body.error?.code;
    trace.toolError = body.result?.isError;
    return new Response(rtFit(body, rtLim), { status, headers });
  };
  const o = req.headers.get("origin");
  if (o && o !== new URL(req.url).origin && o !== "https://chatgpt.com") return reply(rpcErr(null, -32600, "Origin not allowed"), 403);
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (new URL(req.url).pathname !== "/mcp") return reply({ error: "not_found" }, 404);
  let conn;
  try {
    conn = await liveConnection(env, ctx.props?.connection_id);
  } catch {
    conn = null;
  }
  const invalid2 = /* @__PURE__ */ __name(() => new Response(JSON.stringify(rpcErr(null, -32001, "Connection revoked or expired")), {
    status: 401,
    headers: { ...HDR, "www-authenticate": `Bearer error="invalid_token", error_description="connection revoked or expired", resource_metadata="${new URL(req.url).origin}/.well-known/oauth-protected-resource/mcp"` }
  }), "invalid");
  if (!conn || conn.client_id !== ctx.auth.clientId || conn.resource !== ctx.auth.audience) return invalid2();
  const tokenScopes = new Set(ctx.auth.scope);
  const canRead = tokenScopes.has(SCOPES.read) && conn.can_read === 1;
  const tokenWrite = canRead && tokenScopes.has(SCOPES.write) && conn.can_write === 1;
  const projectWrite = (p) => tokenWrite && p.can_write === 1;
  const anyWrite = conn.projects.some(projectWrite);
  if (!canRead) return insufficientScope(ctx.auth, [SCOPES.read]);
  // readTextCapped refuses a Content-Length over the cap and counts the stream; an over-cap body is read and discarded
  // (up to its DRAIN_BYTES) before the 413, so a client that writes the whole body first still gets the answer.
  const text = await readTextCapped(req, ftMcpBodyMax(conn));
  if (text === null) return reply(rpcErr(null, -32600, ftTooLarge(conn)), 413);
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return reply(rpcErr(null, -32700, "Parse error"), 400);
  }
  if (Array.isArray(msg) || msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return reply(rpcErr(msg?.id, -32600, "Invalid request"), 400);
  trace.method = msg.method;
  rtLim = rtChunkLimit(msg);
  if (rtLim?.idTooLong) return reply(RT_ID_TOO_LONG, 400);
  const error = protocolError(req.headers, msg);
  if (error) return reply({ jsonrpc: "2.0", id: msg.id ?? null, error }, 400);
  if (msg.id === void 0) return new Response(null, { status: 202 });
  const rvListReview = msg.method === "tools/list" && await rvAnyReview(env, "oauth", conn.id);
  const searchReady = await rsToolReady(env,msg);
  const tool = msg.method === "tools/call" ? ftToolsFor(env, conn).filter(t => t.name !== "search_artifacts" || searchReady).find((t) => t.name === msg.params?.name) : void 0;
  if (tool?.write && !tokenScopes.has(SCOPES.write)) return insufficientScope(ctx.auth, [SCOPES.read, SCOPES.write]);
  let resolvedProjectId = void 0;
  try {
    // Reviews use the write bucket too. Rate multiplier follows the targeted project's workspace when known
    // (resolving workspace/project paths before selecting the budget), otherwise the highest tier among the
    // workspaces this connection covers.
    const isWrite = !!(tool?.write || tool?.review);
    const askedId = msg.method === "tools/call" && typeof msg.params?.arguments?.project_id === "string" ? msg.params.arguments.project_id : null;
    if (askedId !== null) resolvedProjectId = askedId.includes("/") ? await resolveProjectRef(env, askedId) : askedId;
    const hitProj = resolvedProjectId !== void 0 ? conn.projects.find((p) => p.id === resolvedProjectId) : conn.projects.length === 1 ? conn.projects[0] : null;
    const rateWs = hitProj ? [hitProj.workspace_id] : [...new Set(conn.projects.map((p) => p.workspace_id))];
    const wsList = rateWs.length ? rateWs : [conn.workspace_id ?? `wsp_${conn.owner_principal_id}`];
    rateBudget = Math.max(...await Promise.all(wsList.map((w) => agentRate(env, w, isWrite))));
    await rateLimit(env, `${isWrite ? "w" : "r"}:oauth:${conn.id}`, rateBudget);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 429) throw e;
    return ftRateLimited(msg, tool, !!tool?.write, e, reply, rateBudget);
  }
  if (modern && msg.method === "initialize") return reply(rpcErr(msg.id, -32601, "Method not found"), 404);
  // Request telemetry only. Account for discovery even when no project tool runs.
  // Coalesce frequent polling and never let a late write move the timestamp back.
  if (["server/discover", "initialize", "tools/list"].includes(msg.method) || tool) {
    const at = nowMs();
    if (!conn.last_used_at || at - conn.last_used_at >= 60000) {
      await env.DB.prepare("UPDATE oauth_connections SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?)")
        .bind(at, conn.id, at).run().catch(() => {});
    }
  }
  switch (msg.method) {
    case "server/discover":
    case "initialize": {
      const want = msg.params?.protocolVersion;
      const serverInfo = { name: "agent-library", title: "Agent Library", version: "0.3.0", icons: mcpIcons(new URL(req.url).origin) };
      await rememberClientInfo(env, "oauth_connections", conn.id, msg.params);
      // While nothing an agent saved is in this connection's projects, the instructions end with a getting-started
      // note (docs/onboarding.md#agent-side-hint): the agent offers a first save; it never saves on its own.
      // Without project titles: the instructions are server guidance, and a title is text anyone in the workspace chose.
      const gsInit = await gettingStarted(env, conn.projects.map((p) => ({ ...p, can_write: projectWrite(p) })), { titles: false }).catch(() => null);
      return reply(rpc(msg.id, {
        ...(modern ? {
          supportedVersions: VERSIONS, capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
          ttlMs: 0, cacheScope: "private"
        } : {
          protocolVersion: HANDSHAKE.includes(want) ? want : HANDSHAKE[0],
          capabilities: { tools: { listChanged: false } }, serverInfo
        }),
        instructions: (conn.file_access === 1 ? FT_INSTRUCTIONS : "Agent Library: Markdown documents in owner-approved projects. list_projects shows the connected projects (each with its workspace/project path); this connection can only reach projects its owner shared, never others; project_id is needed when more than one is connected. Saves need the expected_revision that was read and a fresh idempotency_key. Every change is kept as a version the owner reviews in History; a change_note field holds one line on why the change was made. In Markdown, a ```mermaid fenced block is shown to readers as a diagram (Mermaid syntax; the source stays readable if it fails).") + (gsInit ? " Getting started: " + gsInit : "")
      }));
    }
    case "ping":
      return reply(rpc(msg.id, {}));
    case "tools/list":
      return reply(rpc(msg.id, { ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}), tools: ftToolsFor(env, conn).filter((t) => (t.name !== "search_artifacts" || searchReady) && (anyWrite || !t.write) && (!t.review || rvListReview)).map(({ name, title, description, inputSchema, annotations }) => ({
        name,
        title,
        description: WEB_URL_OUTPUT_SCHEMAS[name] ? description + WEB_URL_TOOL_NOTE : description,
        inputSchema,
        // annotations.title too: the Claude directory reads the display name there (MCP ToolAnnotations).
        annotations: { title, ...annotations },
        ...WEB_URL_OUTPUT_SCHEMAS[name] ? { outputSchema: WEB_URL_OUTPUT_SCHEMAS[name] } : {}
      })) }));
    case "tools/call": {
      if (!tool) return reply(rpcErr(msg.id, -32602, "Unknown tool"));
      const args = msg.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return reply(rpcErr(msg.id, -32602, "arguments must be an object"));
      const allowed = new Set(Object.keys(tool.inputSchema.properties));
      for (const k of Object.keys(args)) if (!allowed.has(k)) return reply(rpcErr(msg.id, -32602, `Unknown argument ${k}`));
      if (tool.name === "connection_info") {
        const ps = conn.projects.map((p) => ({ ...p, can_write: projectWrite(p) }));
        const gs = await gettingStarted(env, ps).catch(() => null);
        const result = connectionInfo("oauth", conn.id, conn.display_name, ps, conn.expires_at, conn.last_used_at, { files: conn.file_access === 1, owner_named: conn.label != null, ...manageAccessUrl(env, conn.id) ? { manage_access_url: manageAccessUrl(env, conn.id), next_action: "Compare this connection ID in Connections. If a project is missing or read-only, give the user manage_access_url: whoever manages this connection can change its projects there, without reconnecting." } : {}, ...gs ? { getting_started: gs } : {} });
        return reply(rpc(msg.id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }));
      }
      // A project may be named by its address (<handle>/<slug>) as well as its id.
      // Links back to the owner repeat the reference as it was sent (manageAccessUrl), not the id it names.
      const askedRef = args.project_id, askedRefs = args.project_ids;
      if (resolvedProjectId !== void 0) args.project_id = resolvedProjectId;
      else if (typeof args.project_id === "string" && args.project_id.includes("/")) args.project_id = await resolveProjectRef(env, args.project_id);
      if (Array.isArray(args.project_ids) && args.project_ids.length <= 20) args.project_ids = await Promise.all(args.project_ids.map((x) => resolveProjectRef(env, x)));
      const connIds = conn.projects.map((p) => p.id);
      if (tool.name === "list_projects") {
        const paths = await projectPaths(env, conn.projects.map((p) => p.id));
        const result = await addressLinks(env, withWebUrls("list_projects", args, void 0, { projects: conn.projects.map((p) => ({ id: p.id, title: p.title, ...paths.has(p.id) ? { path: paths.get(p.id) } : {}, can_write: projectWrite(p) })), ...manageAccessUrl(env, conn.id) ? { manage_access_url: manageAccessUrl(env, conn.id) } : {}, ...conn.projects.length ? {} : { note: NO_PROJECTS_NOTE } }, appOrigin(env.APP_HOST)), connIds);
        return reply(rpc(msg.id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }));
      }
      if (tool.name === "search_artifacts") {
        try {
          const result = await searchArtifacts({ env, requestId: randomId("req",9), principal: { id: conn.owner_principal_id, kind: "agent" }, grant: { id: conn.id }, oauthConnection: true, ftConn: conn, rpcIdBytes: rtIdBytes(msg.id) + (modern ? byteLength(',"resultType":"complete"') : 0) }, args, "mcp");
          return reply(rpc(msg.id, { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }));
        } catch(e) {
          if (!(e instanceof HttpError)) throw e;
          return reply(rpc(msg.id, toolError({ status: e.status, code: e.code, message: e.message, ...e.code === "not_found" ? accessHelp(env, conn.id, askedRefs?.length === 1 ? askedRefs[0] : void 0) : {} })));
        }
      }
      if (tool.name === "list_changes" && !args.project_id) return reply(rpc(msg.id, toolError({ status: 400, code: "project_required", message: "Pass one explicit project_id" })));
      let proj = conn.projects.length === 1 && args.project_id === void 0 ? conn.projects[0] : void 0;
      if (args.project_id !== void 0) proj = conn.projects.find((p) => p.id === args.project_id);
      if (!proj) {
        const choices = conn.projects.map((p) => ({ id: p.id, title: p.title }));
        const err2 = !choices.length ? { status: 404, code: "not_found", message: NO_PROJECTS_NOTE, projects: choices, ...accessHelp(env, conn.id, askedRef) } : args.project_id === void 0 ? { status: 400, code: "project_required", message: `This connection has ${choices.length} projects; pass project_id (one of: ${choices.map((c) => c.id).join(", ")}). If your tool schema has no project_id argument, refresh this app's tools in the client.`, projects: choices } : { status: 404, code: "not_found", message: "Project not found in this connection", projects: choices, ...accessHelp(env, conn.id, askedRef) };
        return reply(rpc(msg.id, toolError(err2)));
      }
      const canWrite = projectWrite(proj);
      if (tool.write && !canWrite && proj.read_only) return reply(rpc(msg.id, toolError({ status: 403, code: "workspace_read_only", message: "This workspace is suspended and read-only. Reading still works." })));
      if (tool.write && !canWrite) return reply(rpc(msg.id, toolError({ status: 403, code: "forbidden", message: "This connection is read-only for this project", ...accessHelp(env, conn.id, askedRef ?? proj.id) })));
      const { project_id: _omit, ...toolArgs } = args;
      const sctx = {
        env,
        requestId: randomId("req", 9),
        principal: { id: conn.owner_principal_id, kind: "agent", label: `oauth:${conn.display_name}` },
        grant: { id: conn.id, project_id: proj.id, can_write: canWrite ? 1 : 0 },
        oauthConnection: true,
        ftConn: conn,
        ftOrigin: new URL(req.url).origin,
        via: { kind: "oauth", id: conn.id, label: conn.display_name },
        clientInfo: mcpClientInfo(msg.params, conn.client_info),
        rpcIdBytes: rtIdBytes(msg.id) + (modern ? byteLength(',"resultType":"complete"') : 0)
      };
      try {
        const result = await addressLinks(env, withWebUrls(tool.name, toolArgs, proj.id, await tool.run(sctx, proj.id, toolArgs), appOrigin(env.APP_HOST)), connIds);
        return reply(rpc(msg.id, { content: ftContent(result, pv), structuredContent: result, isError: false }));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        if (e.status === 401) return invalid2();
        return reply(rpc(msg.id, toolError({ status: e.status, code: e.code, message: e.message, ...e.extra ?? {} })));
      }
    }
    default:
      return reply(rpcErr(msg.id, -32601, "Method not found"), modern ? 404 : 200);
  }
}
var NO_PROJECTS_NOTE = "The owner hasn't shared any projects with this connection yet. They can share projects in Agent Library \u2192 Connections; no need to reconnect.";
var MCP_TEXT_MAX, S, A, P, K, NOTE, RT_CURSOR, RT_MAXB, unwrap, RO, RW, RWD, TOOLS, AC_LIST_PROPS, READ_RECORDS, rpc, rpcErr, HDR, toolError;
MCP_TEXT_MAX = 64 * 1024;
S = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });
A = { type: "string", description: "Artifact ID" };
P = { type: "string", maxLength: 110, description: "Project ID or path (workspace/project, as shown in list_projects). Optional when the connection has exactly one project." };
K = { type: "string", description: "Unique key for this change (8-128 chars, e.g. a UUID). Reuse it only when retrying the same change." };
unwrap = (r) => r && typeof r.status === "number" && "body" in r ? r.body : r;
RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
NOTE = CHANGE_NOTE_SCHEMA;
RT_CURSOR = { type: "string", maxLength: 512, description: "next_cursor from the previous chunk" };
RT_MAXB = { type: "integer", minimum: 4096, maximum: 524288, description: "Upper bound in bytes for this whole tool result as encoded (default 65536)" };
// Annotations (MCP ToolAnnotations; Claude and ChatGPT directory rules): every tool sets all three hints explicitly.
// RW: additive writes only (a new document, folder or file). RWD: writes that replace what readers see (a new current
// version, restored content or metadata, a published or rejected proposal) or cancel something. Undo via history does
// not make a write non-destructive (OpenAI plugin guidelines 6.3).
RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
RWD = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
TOOLS = [
  { name: "connection_info", title: "Check connection access", description: "Show which connection this is and which projects it can currently read or edit. Reads no documents and changes nothing. The connection ID matches the one listed under Connections in Agent Library.", inputSchema: S({}, []), annotations: RO, write: false },
  ...tplTools(true),
  ...fdTools(true),
  ...rvTools(true, () => ({ ttlMs: FT_DOWNLOAD_TTL_MS, inlineBytes: FT_INLINE_IMAGE_BYTES, base64: ftBase64, blocksKey: FT_BLOCKS })),
  { name: "list_changes", title: "List project changes", description: "List changes published in one project since a saved position. The first call (no cursor) only records the current position: it returns no past changes (initialized=true) and a next_cursor to keep. Later calls with that cursor return what changed since; follow has_more, then call again later. An event can repeat, so skip any event_id already handled. Cursors expire after 30 days. Changes made before the first call are never returned, so content listed before taking the first cursor can miss edits made in between. Returns change summaries, not document text; nothing is pushed.", inputSchema: S({ project_id: { type: "string", maxLength: 110, description: "Project ID or path (workspace/project)" }, cursor: { type: "string", maxLength: 2048 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, ["project_id"]), annotations: RO, write: false, run: (c,p,a) => listChanges(c,p,a) },
  { name: "search_artifacts", title: "Search library", description: "Ranked keyword search across currently readable projects. Matches word forms and word starts (plan, plans, planning); documents with every word rank first, then title and exact-phrase matches. If no document has every word, returns ones with some of them (match: \"some\"); punctuation separates words. Returns bounded plain-text excerpts and revision-pinned links. Live pagination expires after 15 minutes.", inputSchema: RS_SCHEMA, annotations: RO, write: false, run: (c, p, a) => searchArtifacts(c,a,"mcp") },
  {
    name: "list_projects",
    title: "List projects",
    description: "List the projects this connection can access, with whether each allows editing. A connection can only see projects its owner shared; it cannot see or switch to any unshared project or another account.",
    inputSchema: S({}, []),
    annotations: RO,
    write: false,
    run: async () => {
      throw new Error("handled inline");
    }
  },
  {
    name: "list_artifacts",
    title: "List documents",
    description: "List documents (Markdown and HTML) in a connected project; optional query filters by title. Paginated. To search document text, use search_artifacts if it is listed.",
    inputSchema: S({ project_id: P, query: { type: "string", maxLength: 200 }, cursor: { type: "string", maxLength: 12 }, ...FD_LIST_PROPS }, []),
    annotations: RO,
    write: false,
    run: async (c, p, a) => {
      const fd = { folderId: a.folder_id, folder: a.folder, recursive: a.recursive };
      if (appConnectEnabled(c.env)) {
        const r2 = await listArtifacts(c, p, { query: a.query, cursor: a.cursor, kind: a.kind, appPath: a.app_path, ...fd });
        return { ...r2, artifacts: r2.artifacts.filter((x) => x.kind !== "binary") };
      }
      if (a.kind !== void 0) throw new HttpError(400, "invalid_input", "kind filter is not available");
      const r = await listArtifacts(c, p, { query: a.query, cursor: a.cursor, ...fd });
      return { ...r, artifacts: r.artifacts.filter((x) => x.kind === "markdown" || x.kind === "html") };
    }
  },
  {
    name: "read_artifact",
    title: "Read document",
    description: "Read a Markdown or HTML document (current or a given revision). Returns body (source text), kind, revision and sha256. For long documents pass max_bytes (4096-524288) to get one bounded chunk, then pass next_cursor until eof: every chunk comes from the same version (revision + sha256), so concurrent edits never mix in; a revision_changed error means start again. Chunks return text, offset, content_bytes, eof and next_cursor.",
    inputSchema: S({ project_id: P, artifact_id: A, revision: { type: "integer", minimum: 1 }, reviewed: RV_REVIEWED_ARG, cursor: RT_CURSOR, max_bytes: RT_MAXB }, ["artifact_id"]),
    annotations: RO,
    write: false,
    run: async (c, p, a) => {
      a = await rvReviewedArgs(c, p, a);
      if (a.cursor != null || a.max_bytes != null) return readTextChunk(c, p, a.artifact_id, { revision: a.revision, cursor: a.cursor, maxBytes: a.max_bytes, encoding: "mcp", kinds: appConnectEnabled(c.env) ? RT_KINDS_ALL : RT_KINDS_DOCS });
      const r = await getArtifact(c, p, a.artifact_id, a.revision);
      if ((r.artifact.kind === "json" || r.artifact.kind === "csv") && appConnectEnabled(c.env)) {
        const { content_url: _u, content, ...rest } = r;
        const t = truncateUtf8(content ?? "", MCP_TEXT_MAX);
        return {
          ...rest,
          content: t.text,
          truncated: t.truncated,
          ...r.artifact.schema && r.artifact.kind === "json" ? { records_hint: "Use read_records for filtered, paginated records." } : {}
        };
      }
      if (r.artifact.kind !== "markdown" && r.artifact.kind !== "html") throw new HttpError(415, "unsupported_kind", "Only Markdown and HTML documents are available to this connection");
      return r;
    }
  },
  {
    name: "artifact_history",
    title: "Document history",
    description: "List a document's immutable versions, newest first (50 per page; pass next_cursor for older ones). Each version says who made it (via: the connection, API key or app; client_info and change_note are self-reported) and why. Title/folder/tag changes are listed under meta_versions.",
    inputSchema: S({ project_id: P, artifact_id: A, cursor: { type: "string", maxLength: 12 } }, ["artifact_id"]),
    annotations: RO,
    write: false,
    run: (c, p, a) => history(c, p, a.artifact_id, { cursor: a.cursor })
  },
  {
    name: "diff_revisions",
    title: "Compare versions",
    description: "Compare two versions (default: current against previous). Text diffs return unified hunks and added/removed counts when bounded; non-identical inputs over 1 MiB or 20,000 lines return no hunks and null counts. Identical hashes still report identical.",
    inputSchema: S({ project_id: P, artifact_id: A, from: { type: "integer", minimum: 1 }, to: { type: "integer", minimum: 1 } }, ["artifact_id"]),
    annotations: RO,
    write: false,
    run: (c, p, a) => diffRevisions(c, p, a.artifact_id, a.from, a.to)
  },
  {
    name: "restore_revision",
    title: "Restore a version",
    description: "Replace a document's current content with an earlier version's (on a document whose review is required, this creates a proposal instead). The restored content becomes a new version; earlier versions are kept, so a restore can itself be undone. expected_revision must be the current revision; on revision_conflict re-read first. artifact_history and diff_revisions help pick the version. change_note records why, for the owner's History.",
    inputSchema: S({ project_id: P, artifact_id: A, expected_revision: { type: "integer", minimum: 1 }, from_revision: { type: "integer", minimum: 1 }, change_note: NOTE, idempotency_key: K }, ["artifact_id", "expected_revision", "from_revision", "idempotency_key"]),
    annotations: RWD,
    write: true,
    run: async (c, p, a) => unwrap(await restoreRevision(c, p, a.artifact_id, { expected_revision: a.expected_revision, from_revision: a.from_revision, change_note: a.change_note }, idemKey(a.idempotency_key)))
  },
  {
    name: "update_metadata",
    title: "Edit title, folder and tags",
    description: UPDATE_METADATA_DESCRIPTION,
    inputSchema: S({ project_id: P, artifact_id: A, ...UPDATE_METADATA_FIELDS, idempotency_key: K }, ["artifact_id", "expected_meta_version", "idempotency_key"]),
    annotations: RWD,
    write: true,
    run: (c, p, a) => updateMetadataTool(c, p, a).then(unwrap)
  },
  {
    name: "restore_metadata",
    title: "Restore title and tags",
    description: "Replace a document's current title, folder and tags with an earlier set (listed under meta_versions in artifact_history). Creates a new metadata version; earlier ones are kept. expected_meta_version must be the document's current meta_version. change_note records why, for the owner's History.",
    inputSchema: S({ project_id: P, artifact_id: A, expected_meta_version: { type: "integer", minimum: 1 }, from_version: { type: "integer", minimum: 1 }, change_note: NOTE, idempotency_key: K }, ["artifact_id", "expected_meta_version", "from_version", "idempotency_key"]),
    annotations: RWD,
    write: true,
    run: async (c, p, a) => unwrap(await restoreMetadata(c, p, a.artifact_id, { expected_meta_version: a.expected_meta_version, from_version: a.from_version, change_note: a.change_note }, idemKey(a.idempotency_key)))
  },

  {
    name: "create_markdown",
    title: "Create document",
    description: 'Create a new document in a connected project that allows editing. Markdown by default; set format "html" for an HTML page (static HTML/CSS: scripts and external resources are removed when shown; embed same-project images/videos with src="art_\u2026"). For large text, use upload_begin \u2192 HTTP PUT \u2192 upload_finish when available.',
    inputSchema: S({ project_id: P, title: { type: "string", minLength: 1, maxLength: 200 }, body: { type: "string" }, format: { type: "string", enum: ["markdown", "html"], description: "Document format (default markdown)" }, folder: FD_FOLDER_PROP, change_note: NOTE, idempotency_key: K }, ["title", "idempotency_key"]),
    annotations: RW,
    write: true,
    run: async (c, p, a) => unwrap(await createMarkdown(c, p, { title: a.title, body: a.body ?? "", folder: a.folder, change_note: a.change_note }, idemKey(a.idempotency_key), a.format === "html" ? "html" : "markdown"))
  },
  {
    name: "save_markdown",
    title: "Edit document",
    description: "Replace the content of a Markdown or HTML document with a new version (the format is kept; on a document whose review is required, this creates a proposal instead). expected_revision must be the revision you read; on revision_conflict re-read and merge. Earlier versions are kept, so the owner can compare and restore them. change_note is one line on why the change was made, shown to the owner in History. Markdown or HTML too large for one tool request can go through upload_begin \u2192 HTTP PUT raw UTF-8 \u2192 upload_finish, when those tools are listed and the client can make HTTP requests.",
    inputSchema: S({ project_id: P, artifact_id: A, expected_revision: { type: "integer", minimum: 0, description: "The revision you read (0 to revise your own new document while it waits for review)" }, body: { type: "string" }, change_note: NOTE, idempotency_key: K }, ["artifact_id", "expected_revision", "body", "idempotency_key"]),
    annotations: RWD,
    write: true,
    run: async (c, p, a) => {
      const cur = { artifact: await loadArtifact(c, p, a.artifact_id, { pendingOk: rvGatedActor(c) }) };
      if (cur.artifact.kind !== "markdown" && cur.artifact.kind !== "html") throw new HttpError(415, "unsupported_kind", "Only Markdown and HTML documents can be edited");
      return unwrap(await saveMarkdown(c, p, a.artifact_id, { expected_revision: a.expected_revision, body: a.body, change_note: a.change_note }, idemKey(a.idempotency_key)));
    }
  }
];
AC_LIST_PROPS = {
  kind: { type: "string", enum: ["markdown", "json", "csv"], description: "Only files of this kind" },
  app_path: { type: "string", maxLength: 200, description: 'Only the file a connected app wrote at this path, e.g. "index.json" (each item\'s app_path says which app path it is)' }
};
READ_RECORDS = {
  name: "read_records",
  title: "Read time-series records",
  description: "Read dated records (metric, value, unit) from a JSON data file that uses the agentlib.measurements/1 time-series schema (current revision, source order). recorded_at is the source's original timestamp, returned verbatim; date is present only when the source provided it. from/to (YYYY-MM-DD, inclusive) match only that source date; records without one are excluded from ranged queries and counted in undated_excluded.",
  inputSchema: S({
    project_id: P,
    artifact_id: A,
    from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    metric: { type: "string", maxLength: 40 },
    limit: { type: "integer", minimum: 1, maximum: 500 },
    cursor: { type: "string", maxLength: 12 }
  }, ["artifact_id"]),
  annotations: RO,
  write: false,
  run: (c, p, a) => readRecords(c, p, a.artifact_id, { from: a.from, to: a.to, metric: a.metric, limit: a.limit, cursor: a.cursor })
};
rpc = (id, result) => ({ jsonrpc: "2.0", id, result });
rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
HDR = { "content-type": "application/json", "cache-control": "no-store" };
toolError = (err2) => ({ content: [{ type: "text", text: JSON.stringify({ error: err2 }) }], structuredContent: { error: err2 }, isError: true });

// Files for OAuth (MCP) connections: list, read (inline image + short-lived download link) and upload new files or
// versions (begin -> HTTP PUT to a single-upload link -> finish). See docs/agent-setup.md#files-and-large-text-uploads. Needs migration
// 0013_oauth_file_access.sql.
//  - Only connections approved on a consent page that offered files (oauth_connections.file_access = 1) get these
//    tools. Older connections keep exactly what they were shown (documents and history) until the owner reconnects.
//  - Uploads reuse uploadBegin/uploadPut/uploadFinish (quota, BINARY_TYPES, file_bytes limit, finalize lease).
//    They run as a per-connection agent principal, so "one active upload per identity" applies per connection and
//    an agent's upload never blocks the owner's own uploads. Authorship in History is the connection (via oauth).
//  - Transfer links are capabilities for one revision (download) or one upload (PUT). Only their SHA-256 is stored.
//    Every request re-checks the live connection, the project and (for PUT) edit permission, so revoking a
//    connection stops links minted before the revoke. Never log or print link URLs.
var FT_DOWNLOAD_TTL_MS = 10 * 60 * 1e3;
var FT_INLINE_IMAGE_BYTES = 1024 * 1024;
// upload_file: bytes inline as base64 in the tool call, for agents that cannot make HTTP requests (owner-approved
// 2026-10-27). Same upload machinery as begin/PUT/finish. MCP request bodies of connections with files may be up to
// FT_MCP_BODY_MAX so a full-size inline upload fits (base64 is 4/3 the size, plus JSON).
var FT_INLINE_UPLOAD_BYTES = 2 * 1024 * 1024;
var FT_INLINE_B64_MAX = Math.ceil(FT_INLINE_UPLOAD_BYTES / 3) * 4;
var FT_MCP_BODY_MAX = 3 * 1024 * 1024;
// Over-cap advice names upload tools only to connections that have them (file access).
function ftTooLarge(conn) {
  return conn?.file_access === 1
    ? "Payload too large. For document content, use upload_begin, HTTP PUT raw UTF-8 bytes to put_url, then upload_finish (text up to 10 MiB). This requires an HTTP-capable client; otherwise send a smaller document."
    : "Payload too large. This connection has no upload tools. Send a smaller document, or ask the owner to reconnect with file access and use upload_begin \u2192 HTTP PUT \u2192 upload_finish from an HTTP-capable client.";
}
function ftMcpBodyMax(conn) {
  return conn?.file_access === 1 ? FT_MCP_BODY_MAX : 1024 * 1024;
}
// Rate limits answered as a tool result the model can read (limit, budget, seconds to wait), not a bare HTTP 429.
function ftRateLimited(msg, tool, write, e, reply, limit) {
  const wait = Math.max(1, Math.min(60, Number(e?.extra?.retry_after_seconds) || 60));
  const what = write ? "changes (create, save, upload, restore)" : "reads";
  const err2 = { status: 429, code: "rate_limited", message: `Rate limit: this connection allows ${limit} ${what} per minute. Wait ${wait} seconds, then retry the same call (reuse its idempotency_key).`, retry_after_seconds: wait, limit_per_minute: limit, budget: write ? "write" : "read" };
  const headers = { ...HDR, "retry-after": String(wait) };
  if (msg.method === "tools/call" && tool) return reply(rpc(msg.id, toolError(err2)), 200, headers);
  return reply(rpcErr(msg.id, -32002, err2.message), 429, headers);
}
var FT_LINK = /^\/files\/([du])\/(ft_[A-Za-z0-9_-]{40,60})$/;
function ftUploadPrincipal(conn) {
  return { id: "oap_" + conn.id.slice(4), kind: "agent", label: `oauth:${conn.display_name}`.slice(0, 200) };
}
async function ftUploadCtx(c, create) {
  const principal = ftUploadPrincipal(c.ftConn);
  if (create) await c.env.DB.prepare("INSERT OR IGNORE INTO principals (id, kind, issuer, subject, label, created_at) VALUES (?, 'agent', 'agent-library-oauth', ?, ?, ?)").bind(principal.id, c.ftConn.id, principal.label, nowIso()).run();
  return { ...c, principal };
}
async function ftMint(c, kind, projectId, artifactId, revNo, uploadId, expiresAt) {
  const token = randomId("ft", 32);
  await c.env.DB.prepare("INSERT INTO transfer_links (token_hash, kind, connection_id, project_id, artifact_id, rev_no, upload_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(await sha256Hex(token), kind, c.ftConn.id, projectId, artifactId, revNo, uploadId, expiresAt, nowIso()).run();
  return `${c.ftOrigin}/files/${kind === "download" ? "d" : "u"}/${token}`;
}
function ftBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
function ftWebUrl(c, projectId, artifactId, kind) {
  const o = appOrigin(c.env.APP_HOST);
  if (!o) return {};
  const openable = kind === void 0 || kind === "binary" || kind === "html";
  return { web_url: artifactWebUrl(o, projectId, artifactId), ...openable ? { open_url: openWebUrl(o, projectId, artifactId) } : {} };
}
// Extra MCP content blocks (image, resource_link) ride on a symbol key: never part of structuredContent or its text.
var FT_BLOCKS = Symbol("ftBlocks");
function ftContent(result, protocolVersion) {
  // resource_link exists from MCP 2025-06-18. A missing MCP-Protocol-Version header means 2025-03-26 (spec), so those
  // clients get the image only; download_url is always in the text.
  const v = protocolVersion || "2025-03-26";
  const blocks = (result?.[FT_BLOCKS] ?? []).filter((b) => b.type !== "resource_link" || v !== "2025-03-26");
  return [{ type: "text", text: JSON.stringify(result) }, ...blocks];
}
async function ftReadFile(c, p, a) {
  const r = await getArtifact(c, p, a.artifact_id, a.revision);
  if (r.artifact.kind !== "binary") throw new HttpError(415, "unsupported_kind", "Not a file; use read_artifact for documents");
  const rev = r.revision;
  const expires = nowMs() + FT_DOWNLOAD_TTL_MS;
  const url = await ftMint(c, "download", p, a.artifact_id, rev.rev, null, expires);
  const canInline = IMAGE_TYPES.includes(rev.mime) && rev.size <= FT_INLINE_IMAGE_BYTES;
  const wantInline = canInline && a.include_image !== false;
  const blocks = [];
  if (wantInline) {
    const row = await db(c).prepare("SELECT blob_key FROM revisions WHERE id = ? AND project_id = ?").bind(rev.id, p).first();
    if (!row?.blob_key) throw new HttpError(500, "blob_missing", "Stored bytes missing");
    // Buffered: at most FT_INLINE_IMAGE_BYTES.
    const bytes = await readBlobBytes(c.env, row.blob_key);
    blocks.push({ type: "image", data: ftBase64(bytes), mimeType: rev.mime });
  }
  blocks.push({ type: "resource_link", uri: url, name: r.artifact.title, mimeType: rev.mime, size: rev.size, description: "Short-lived download link for this version (expires in minutes; not a share link)" });
  const result = {
    artifact: { ...r.artifact, ...ftWebUrl(c, p, a.artifact_id) },
    revision: rev,
    image_inline: wantInline,
    ...!wantInline && IMAGE_TYPES.includes(rev.mime) ? { image_note: canInline ? "include_image was false" : `Image is over ${FT_INLINE_IMAGE_BYTES} bytes; fetch download_url` } : {},
    download_url: url,
    download_expires_at: new Date(expires).toISOString(),
    web_url_opens: "current_document"
  };
  Object.defineProperty(result, FT_BLOCKS, { value: blocks, enumerable: true });
  return result;
}
async function ftUploadBegin(c, p, a, opts = {}) {
  const note = provenance(c, a)[4];
  if (!note) throw new HttpError(400, "change_note_required", "change_note is required: one line on why you are adding or changing this file");
  const isNew = a.artifact_id === void 0;
  // upload_file (binaryOnly) never reads mime here: its getter checks it later, preserving its error precedence.
  const textKind = !opts.binaryOnly && typeof a.mime === "string" && Object.hasOwn(TEXT_UPLOAD_KINDS, a.mime) ? TEXT_UPLOAD_KINDS[a.mime] : null;
  if (isNew ? a.title === void 0 || a.expected_revision !== void 0 : a.title !== void 0 || a.expected_revision === void 0)
    throw new HttpError(400, "invalid_input", textKind ? "Pass title and optional create metadata for a new document, or artifact_id and expected_revision for a new version" : "Pass title for a new file, or artifact_id and expected_revision for a new version");
  const uc = await ftUploadCtx(c, true);
  const key = idemKey(a.idempotency_key);
  if (!isNew) {
    const cur = await loadArtifact(c, p, str(a.artifact_id, "artifact_id", 64), { pendingOk: rvGatedActor(c) });
    // Text versions go to documents of the same kind (checked by uploadBegin); everything else to files only.
    if (!textKind && cur.kind !== "binary") throw new HttpError(415, "unsupported_kind", "Not a file; use save_markdown for documents");
    // Fail early on a stale revision, except when retrying a begin that already succeeded (it replays below).
    const retry = await db(c).prepare("SELECT 1 AS x FROM idempotency WHERE principal_id = ? AND project_id = ? AND op = 'upload.begin' AND key = ?").bind(uc.principal.id, p, key).first("x");
    if (!retry && cur.head_rev !== a.expected_revision) throw new HttpError(409, "revision_conflict", "Expected revision is stale", { current_revision: cur.head_rev, expected_revision: a.expected_revision });
  }
  const r = unwrap(await uploadBegin(uc, p, textKind
    ? { title: a.title, folder: a.folder, folder_id: a.folder_id, schema: a.schema, artifact_id: a.artifact_id, expected_revision: a.expected_revision, mime: a.mime, size: a.size, sha256: a.sha256, change_note: a.change_note }
    : { title: a.title, folder: a.folder, folder_id: a.folder_id, artifact_id: a.artifact_id, expected_revision: a.expected_revision, mime: a.mime, size: a.size, sha256: a.sha256 }, key, { allowText: !opts.binaryOnly }));
  const u = await db(c).prepare("SELECT state, expires_at FROM uploads WHERE id = ? AND principal_id = ?").bind(r.upload_id, uc.principal.id).first();
  if (!u) throw new HttpError(404, "not_found", "Upload not found");
  const open = u.state === "pending" && u.expires_at > nowMs();
  if (open) await db(c).prepare("UPDATE uploads SET change_note = ? WHERE id = ? AND state = 'pending' AND change_note IS NULL").bind(note, r.upload_id).run();
  const { put_url: _apiPath, instructions: _i, ...rest } = r;
  return {
    ...rest,
    state: u.state,
    ...open && opts.link === false ? {} : open ? {
      put_url: await ftMint(c, "upload", p, r.artifact_id, null, r.upload_id, u.expires_at),
      method: "PUT",
      // Binary answers keep their earlier wording byte for byte.
      instructions: textKind ? "HTTP PUT exactly size raw bytes to put_url; no Authorization header is needed. Text must be UTF-8. Then call upload_finish with upload_id. This link is only for this upload and expires at expires_at." : "HTTP PUT the raw file bytes (exactly size bytes) to put_url; no Authorization header is needed. Then call upload_finish with upload_id. put_url works for this one upload only and expires at expires_at."
    } : { instructions: "This upload is no longer accepting bytes; call upload_finish with upload_id to get its outcome." }
  };
}
async function ftUploadFinish(c, p, a) {
  const uc = await ftUploadCtx(c, false);
  const r = unwrap(await uploadFinish(uc, p, str(a.upload_id, "upload_id", 64), idemKey(a.idempotency_key)));
  await db(c).prepare("DELETE FROM transfer_links WHERE upload_id = ?").bind(a.upload_id).run().catch(() => {
  });
  return { ...r, ...r.artifact_id ? ftWebUrl(c, p, r.artifact_id, r.kind) : {} };
}
function ftDecodeBase64(v) {
  const s = str(v, "content_base64", FT_INLINE_B64_MAX + 4096).replace(/\s+/g, "");
  const tooBig = () => new HttpError(413, "too_large", `upload_file takes up to ${FT_INLINE_UPLOAD_BYTES} bytes; use upload_begin + HTTP PUT for larger files (up to this plan's file size limit)`);
  if (s.length > FT_INLINE_B64_MAX + 4) throw tooBig();
  if (!s || s.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new HttpError(400, "invalid_input", "content_base64 must be non-empty standard base64");
  let out2;
  try {
    if (typeof Uint8Array.fromBase64 === "function") out2 = Uint8Array.fromBase64(s);
    else {
      const bin = atob(s);
      out2 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out2[i] = bin.charCodeAt(i);
    }
  } catch {
    throw new HttpError(400, "invalid_input", "content_base64 must be standard base64");
  }
  if (out2.length > FT_INLINE_UPLOAD_BYTES) throw tooBig();
  return out2;
}
// One call: begin (idempotent), the same PUT handler with the decoded bytes, then finish (idempotent). A retry with
// the same idempotency_key resumes wherever the first attempt stopped and never publishes twice.
async function ftUploadInline(c, p, a) {
  const bytes = ftDecodeBase64(a.content_base64);
  const { content_base64: _b, ...rest } = a;
  const begun = await ftUploadBegin(c, p, {
    ...rest, size: bytes.length, sha256: await sha256Hex(bytes),
    // Evaluate at ftUploadBegin's shared-begin call, after its note/target/access checks, preserving error precedence.
    get mime() {
      const mime = str(rest.mime, "mime", 100);
      if (!Object.hasOwn(BINARY_TYPES, mime)) throw new HttpError(415, "unsupported_type", "Allowed: " + Object.keys(BINARY_TYPES).join(", "));
      return mime;
    }
  }, { link: false, binaryOnly: true });
  if (begun.state === "pending") {
    const uc = await ftUploadCtx(c, false);
    await uploadPut(new Request("https://upload.invalid/inline", { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } }), c.env, c.requestId, begun.upload_id, uc);
  }
  return ftUploadFinish(c, p, { upload_id: begun.upload_id, idempotency_key: a.idempotency_key });
}
async function ftList(c, p, a) {
  const prefix = a.mime_prefix === void 0 ? "" : str(a.mime_prefix, "mime_prefix", 100).toLowerCase();
  const r = await listArtifacts(c, p, { query: a.query, cursor: a.cursor, kind: a.kind, folderId: a.folder_id, folder: a.folder, recursive: a.recursive, appPath: appConnectEnabled(c.env) ? a.app_path : void 0 });
  const ids = r.artifacts.map((x) => x.id);
  const info = /* @__PURE__ */ new Map();
  if (ids.length) {
    const rows = await db(c).prepare(`SELECT a.id, r.mime, r.size FROM artifacts a JOIN revisions r ON r.artifact_id = a.id AND r.project_id = a.project_id AND r.rev_no = a.head_rev
      WHERE a.project_id = ? AND a.id IN (${ids.map(() => "?").join(",")})`).bind(p, ...ids).all();
    for (const x of rows.results) info.set(x.id, x);
  }
  // JSON/CSV data files are App Connect features; without it they stay hidden from connections, as before.
  const shown = appConnectEnabled(c.env) ? r.artifacts : r.artifacts.filter((x) => x.kind !== "json" && x.kind !== "csv");
  const artifacts = shown.map((x) => ({ ...x, mime: info.get(x.id)?.mime ?? null, size: info.get(x.id)?.size ?? null })).filter((x) => !prefix || (x.mime ?? "").startsWith(prefix));
  return { ...r, artifacts };
}
// upload_begin: text documents (Markdown and HTML; JSON and CSV with App Connect) or binary files.
var ftUploadBeginCache = /* @__PURE__ */ new Map();
function ftUploadBeginTool(appConnect) {
  let t = ftUploadBeginCache.get(appConnect);
  if (t) return t;
  const f = uploadBeginFields(appConnect);
  t = {
    name: "upload_begin",
    title: "Start upload",
    description: UPLOAD_BEGIN_DESCRIPTION + ` The returned upload link needs no Authorization header. Binary-only upload_file is available up to ${FT_INLINE_UPLOAD_BYTES / 1048576} MiB if HTTP PUT is unavailable.`,
    inputSchema: S({
      project_id: P,
      title: { type: "string", minLength: 1, maxLength: 200, description: f.title },
      folder: { ...FD_FOLDER_PROP, description: f.folder },
      folder_id: f.folder_id,
      ...f.appConnect,
      artifact_id: { ...A, description: f.artifact_id },
      expected_revision: { type: "integer", minimum: 0, description: "Current revision of artifact_id (0 for your own new file while it waits for review)" },
      mime: { ...f.mime, enum: f.mimeTypes },
      size: f.size,
      sha256: { type: "string", pattern: "^[0-9a-f]{64}$", description: "SHA-256 of the bytes, lowercase hex" },
      change_note: NOTE,
      idempotency_key: K
    }, ["mime", "size", "sha256", "change_note", "idempotency_key"]),
    annotations: RWD,
    write: true,
    run: (c, p, a) => ftUploadBegin(c, p, a)
  };
  ftUploadBeginCache.set(appConnect, t);
  return t;
}
// Tool definitions are built lazily: S, P, A, K, NOTE, RO and RW are set when the OAuth MCP module initialises.
var ftDefs = null;
// Documents-only connections (approved before files were offered): every tool that names an artifact refuses files,
// as if they were not there (history, diff, restores included), so they get exactly what their consent page said.
var ftDocsOnlyCache = /* @__PURE__ */ new WeakMap();
function ftDocsOnly(base) {
  let out2 = ftDocsOnlyCache.get(base);
  if (out2) return out2;
  out2 = base.map((t) => !t.inputSchema.properties.artifact_id ? t : { ...t, run: async (c, p, a) => {
    const k = await db(c).prepare("SELECT kind FROM artifacts WHERE id = ? AND project_id = ?").bind(String(a.artifact_id ?? ""), p).first("kind");
    if (k === "binary") throw new HttpError(404, "not_found", "Artifact not found");
    return t.run(c, p, a);
  } });
  ftDocsOnlyCache.set(base, out2);
  return out2;
}
function ftToolsFor(env, conn) {
  const base = toolsFor(env);
  if (!conn || conn.file_access !== 1) return ftDocsOnly(base);
  ftDefs ??= {
    read_file: {
      name: "read_file",
      title: "Read file",
      description: `Read a file (image, PDF, video or other upload), current or a given revision. Returns metadata (mime, size, sha256, revision), a download_url and a resource_link. Images (PNG, JPEG, WebP, GIF) up to ${FT_INLINE_IMAGE_BYTES / 1048576} MiB are also returned inline so you can see them. download_url is a short-lived link to this one version (about 10 minutes; plain GET, supports Range) for fetching the bytes: anyone holding it can download this version without signing in until it expires, so it is not a share link. web_url is the link that opens the file in the user's browser.`,
      inputSchema: S({ project_id: P, artifact_id: A, revision: { type: "integer", minimum: 1 }, include_image: { type: "boolean", description: "Return images inline (default true)" } }, ["artifact_id"]),
      annotations: RO,
      write: false,
      run: (c, p, a) => ftReadFile(c, p, a)
    },
    // Replaced per request by ftUploadBeginTool (its fields depend on App Connect).
    upload_begin: null,
    upload_file: {
      name: "upload_file",
      title: "Upload a small file",
      description: `Upload a file in one call, bytes as content_base64 (up to ${FT_INLINE_UPLOAD_BYTES / 1048576} MiB decoded). New file: pass title. New version of an existing file (replaces what readers see; earlier versions are kept): pass artifact_id and expected_revision (revision_conflict if stale). Allowed: PNG, JPEG, WebP, GIF, PDF, MP4, WebM or application/octet-stream. Larger files (up to the plan's file size limit) go through upload_begin + HTTP PUT + upload_finish. Safe to retry with the same idempotency_key. Returns artifact_id, revision and web_url (for the user's browser). change_note records why, for the owner's History.`,
      inputSchema: S({
        project_id: P,
        title: { type: "string", minLength: 1, maxLength: 200, description: "Title of a new file" },
        folder: FD_FOLDER_PROP,
        folder_id: FD_LIST_PROPS.folder_id,
        artifact_id: { ...A, description: "File to add a new version to" },
        expected_revision: { type: "integer", minimum: 0, description: "Current revision of artifact_id (0 for your own new file while it waits for review)" },
        mime: { type: "string", enum: Object.keys(BINARY_TYPES) },
        content_base64: { type: "string", maxLength: FT_INLINE_B64_MAX + 4, contentEncoding: "base64", description: "The file's bytes, standard base64" },
        change_note: NOTE,
        idempotency_key: K
      }, ["mime", "content_base64", "change_note", "idempotency_key"]),
      annotations: RWD,
      write: true,
      run: (c, p, a) => ftUploadInline(c, p, a)
    },
    upload_finish: {
      name: "upload_finish",
      title: "Finish upload",
      description: UPLOAD_FINISH_DESCRIPTION,
      inputSchema: S({ project_id: P, upload_id: { type: "string", maxLength: 64 }, idempotency_key: K }, ["upload_id", "idempotency_key"]),
      annotations: RWD,
      write: true,
      run: (c, p, a) => ftUploadFinish(c, p, a)
    }
  };
  const out2 = [];
  for (const t of base) {
    if (t.name === "list_artifacts") {
      out2.push({
        ...t,
        title: "List documents and files",
        description: 'List documents (Markdown, HTML, JSON, CSV) and files (images, PDFs, video: kind "binary") in a connected project; optional query filters by title. Each item has kind, mime, size and revision. Paginated (50 per page; pass next_cursor). To search document text, use search_artifacts if it is listed.',
        inputSchema: S({
          project_id: P,
          query: { type: "string", maxLength: 200 },
          cursor: { type: "string", maxLength: 12 },
          kind: { type: "string", enum: ["markdown", "html", "json", "csv", "binary"], description: 'Only this kind; "binary" means files (images, PDFs, video)' },
          mime_prefix: { type: "string", maxLength: 100, description: 'Only items whose MIME type starts with this, e.g. "image/" or "application/pdf". A page can then hold fewer than 50 items; keep following next_cursor.' },
          ...FD_LIST_PROPS,
          ...appConnectEnabled(env) ? { app_path: AC_LIST_PROPS.app_path } : {}
        }, []),
        run: (c, p, a) => ftList(c, p, a)
      });
    } else if (t.name === "read_artifact") {
      out2.push({
        ...t,
        title: "Read document or file",
        description: "Read a document (Markdown, HTML, JSON, CSV: returns its text, revision and sha256) or a file (image, PDF, video: same result as read_file), current or a given revision.",
        inputSchema: S({ ...t.inputSchema.properties, include_image: { type: "boolean", description: "For images: return them inline (default true)" } }, t.inputSchema.required),
        run: async (c, p, a) => {
          a = await rvReviewedArgs(c, p, a);
          const { include_image: _x, ...rest } = a;
          try {
            return await t.run(c, p, rest);
          } catch (e) {
            // A chunked read (cursor/max_bytes) of a file returns the link only: an inline image could never fit max_bytes.
            if (e instanceof HttpError && e.code === "unsupported_kind") return ftReadFile(c, p, a.cursor != null || a.max_bytes != null ? { ...a, include_image: false } : a);
            throw e;
          }
        }
      }, ftDefs.read_file);
    } else out2.push(t);
    if (t.name === "save_markdown") out2.push(ftDefs.upload_file, ftUploadBeginTool(appConnectEnabled(env)), ftDefs.upload_finish);
  }
  return out2;
}
var FT_INSTRUCTIONS = "Agent Library: documents (Markdown, HTML, JSON, CSV) and files (images, PDFs, video) in owner-approved projects. list_projects shows the connected projects (each with its workspace/project path); this connection can only reach projects its owner shared, never others; project_id is needed when more than one is connected. Saves need the expected_revision that was read and a fresh idempotency_key. read_file returns images inline and a short-lived download_url for any file. Large text (up to 10 MiB) goes through upload_begin, an HTTP PUT of the raw UTF-8 bytes to put_url, then upload_finish. Binary files use the same flow, or binary-only upload_file for up to 2 MiB inline. Every change is kept as a version the owner reviews in History; a change_note field holds one line on why the change was made. In Markdown, a ```mermaid fenced block is shown to readers as a diagram (Mermaid syntax; the source stays readable if it fails).";
// GET/HEAD /files/d/<token> (download one revision) and PUT /files/u/<token> (bytes of one upload), on the MCP host.
async function handleFileTransfer(req, env, url) {
  const requestId = randomId("req", 9);
  try {
    const m = FT_LINK.exec(url.pathname);
    if (!m) throw new HttpError(404, "not_found", "Not found");
    const kind = m[1] === "d" ? "download" : "upload";
    if (kind === "download" ? req.method !== "GET" && req.method !== "HEAD" : req.method !== "PUT")
      return new Response(null, { status: 405, headers: { allow: kind === "download" ? "GET, HEAD" : "PUT" } });
    const row = await env.DB.prepare("SELECT * FROM transfer_links WHERE token_hash = ? AND kind = ?").bind(await sha256Hex(m[2]), kind).first();
    if (!row || row.expires_at <= nowMs()) {
      await rateLimit(env, "authfail:" + (req.headers.get("cf-connecting-ip") ?? "local"), limitsFor(env).authFailPerMin);
      throw new HttpError(401, "link_expired", kind === "download" ? "Link expired or unknown; call read_file again for a fresh one" : "Upload link expired or unknown; start again with upload_begin");
    }
    const conn = await liveConnection(env, row.connection_id);
    if (!conn || conn.can_read !== 1 || conn.file_access !== 1) throw new HttpError(401, "connection_revoked", "Connection revoked or expired");
    const proj = conn.projects.find((x) => x.id === row.project_id);
    if (!proj) throw new HttpError(403, "forbidden", "This connection no longer has access to this project");
    const canWrite = conn.can_write === 1 && proj.can_write === 1;
    const ctx = {
      env,
      requestId,
      principal: { id: conn.owner_principal_id, kind: "agent", label: `oauth:${conn.display_name}` },
      grant: { id: conn.id, project_id: proj.id, can_write: canWrite ? 1 : 0 },
      oauthConnection: true,
      via: { kind: "oauth", id: conn.id, label: conn.display_name }
    };
    if (kind === "download") {
      await rateLimit(env, `dl:oauth:${conn.id}`, 300);
      if (row.proposal_id) return await serveProposalContent({ ...ctx, ftConn: conn }, req, row.project_id, row.proposal_id);
      return await serveContent(ctx, req, row.project_id, row.artifact_id, String(row.rev_no));
    }
    if (!canWrite) throw new HttpError(403, "forbidden", "This connection is read-only for this project");
    return await uploadPut(req, env, requestId, row.upload_id, { ...ctx, principal: ftUploadPrincipal(conn) });
  } catch (e) {
    if (e instanceof HttpError) return json(errorBody(e), e.status, { "x-request-id": requestId });
    console.error("file_transfer_error", requestId, ...errorLogFields(e));
    return json({ error: { code: "internal", message: "Internal error", request_id: requestId } }, 500);
  }
}

export { handleFileTransfer, handleOAuthMcp };
