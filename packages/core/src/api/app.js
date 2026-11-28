// App Connect's HTTP surface (/v1/app/*): the token and authorization shell around App Files, plus "who am I".
// Routes: GET /v1/app, GET /v1/app/connection-info, and /v1/app/files* (api/app-files.js). Every request re-reads the
// publisher's current authorization (assertStillAuthorized); nothing here is cached between requests.
import { agentRate, rateLimit } from "../auth.js";
import { addressLinksResponse } from "../paths.js";
import { projectLimitGuard, projectWorkspaceId } from "../limits.js";
import { SCOPES, livePublisher } from "../oauth/server.js";
import { APP_FILE_MAX_BYTES, APP_PATH_MAX_CHARS, APP_PATH_MAX_SEGMENTS, appCapabilities, isAppFileContentPath, isAppFilesPath, routeAppFiles } from "./app-files.js";
import { connectionInfo } from "../service.js";
import { APP_DISABLED, assertStillAuthorized } from "./app-auth.js";
import { HttpError, errorBody, json, randomId } from "../util.js";

const appLimits = async (env, p) => ({ max_file_bytes: APP_FILE_MAX_BYTES, max_text_bytes: APP_FILE_MAX_BYTES, max_binary_bytes: (await projectLimitGuard(env, p.project_id, {})).limits.file_bytes, max_path_chars: APP_PATH_MAX_CHARS, max_path_segments: APP_PATH_MAX_SEGMENTS });

/** The actual write gate, as a diagnostic: { canWrite, reasons }. Reads stay available when writes are blocked. */
async function writeState(db, p) {
  try { await assertStillAuthorized(db, p); return { canWrite: true, reasons: [] }; }
  catch (e) {
    if (!(e instanceof HttpError) || ![401, 403].includes(e.status)) throw e;
    return { canWrite: false, reasons: ["Writes blocked: " + e.message] };
  }
}

async function me(env, db, p) {
  const proj = await db.prepare("SELECT id, title FROM projects WHERE id = ?").bind(p.project_id).first();
  const f = p.folder_id ? await db.prepare("SELECT id, name, COALESCE(path, name) AS path FROM folders WHERE id = ?").bind(p.folder_id).first() : null;
  const limits = await appLimits(env, p);
  return {
    app_id: p.app_client_id,
    publisher_id: p.id,
    display_name: p.display_name,
    project: { id: proj.id, title: proj.title },
    folder: f ? { id: f.id, name: f.name, path: f.path } : null,
    // true: the owner lets people and agents edit this app's files too; expect 412 on If-Match and re-read.
    shared_edit: p.shared_edit === 1,
    // max_file_bytes: text files (kept for older apps); max_binary_bytes: binary files, the workspace plan's file limit.
    limits,
    // What this server offers for the app's own files (history, versions, diff, restore, strict preconditions).
    capabilities: appCapabilities(limits, (await writeState(db, p)).canWrite)
  };
}

async function connectionDiagnostic(env, db, p, url) {
  if (url.search) throw new HttpError(400, "invalid_input", "This diagnostic accepts no parameters");
  const project = await db.prepare("SELECT id, title FROM projects WHERE id = ?").bind(p.project_id).first();
  // Reuse the actual write gate; metadata reads remain available when writes are blocked.
  const { canWrite, reasons } = await writeState(db, p);
  return json(connectionInfo("publisher", p.id, p.display_name, [], null, null, {
    destination: { project_id: project.id, title: project.title, folder_id: p.folder_id, can_read_own_files: true, can_write_own_files: canWrite },
    capabilities: appCapabilities(await appLimits(env, p), canWrite),
    restrictions: ["Only this app's own files in its approved destination; no general project browsing.", "File rules, limits and revisions still apply. No rendering, transfer or write was tested."].concat(reasons)
  }), 200, { "cache-control": "no-store" });
}

async function route(req, env, p, requestId) {
  const url = new URL(req.url);
  const m = req.method;
  const write = m !== "GET" && m !== "HEAD";
  const db = env.DB;
  const wsId = p.workspace_id ?? await projectWorkspaceId(env, p.project_id);
  await rateLimit(env, `${write ? "w" : "r"}:${p.principal_id}`, await agentRate(env, wsId, write));
  if (isAppFilesPath(url.pathname)) return routeAppFiles({ req, env, db, p, requestId });
  if (url.pathname !== "/v1/app" && url.pathname !== "/v1/app/connection-info") throw new HttpError(404, "not_found", "Not found");
  if (m !== "GET" && m !== "HEAD") throw new HttpError(405, "method_not_allowed", "Method not allowed");
  if (url.pathname === "/v1/app") return json(await me(env, db, p));
  return connectionDiagnostic(env, db, p, url);
}

/** The /v1/app handler behind the OAuth resource server (scope agentlib:publish). */
export async function handleAppApi(req, env, ctx) {
  const requestId = randomId("req", 9);
  const fail = (e) => {
    const h = { "x-request-id": requestId };
    if (e.status === 401) h["www-authenticate"] = `Bearer error="invalid_token"${e.code === "publisher_revoked" ? ', error_description="revoked"' : ""}`;
    if (e.status === 403 && e.code === "insufficient_scope") h["www-authenticate"] = `Bearer error="insufficient_scope", scope="${SCOPES.publish}"`;
    if ((e.status === 429 || e.status === 503) && e.extra?.retry_after_seconds) h["retry-after"] = String(e.extra.retry_after_seconds);
    const b = errorBody(e);
    b.error.request_id = requestId;
    return json(b, e.status, h);
  };
  try {
    if (req.headers.get("cookie")) throw new HttpError(400, "invalid_request", "Cookies are not accepted on the API");
    if (!ctx.auth.scope.includes(SCOPES.publish)) throw new HttpError(403, "insufficient_scope", "Token lacks agentlib:publish");
    const p = await livePublisher(env, ctx.props).catch(() => null);
    if (!p) throw new HttpError(401, "unauthenticated", "Token is no longer valid; reconnect the app");
    if (p.revoked) throw new HttpError(401, "publisher_revoked", "This publisher has been revoked by the owner");
    if (p.disabled) throw new HttpError(401, "unauthenticated", APP_DISABLED);
    const pathname = new URL(req.url).pathname;
    const routed = await route(req, env, p, requestId);
    // App Files content carries stored bytes: never rewritten (lists are, like every other JSON answer).
    const res = isAppFileContentPath(pathname) ? routed : await addressLinksResponse(env, routed, pathname, [p.project_id]);
    const r = new Response(res.body, res);
    r.headers.set("x-request-id", requestId);
    return r;
  } catch (e) {
    if (e instanceof HttpError) return fail(e);
    console.error("app_api_unhandled", requestId, e?.name ?? "error");
    return json({ error: { code: "internal", message: "Internal error", request_id: requestId } }, 500, { "x-request-id": requestId });
  }
}
