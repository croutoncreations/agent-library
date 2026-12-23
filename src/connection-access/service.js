// Owner-approved project access for a live OAuth (MCP) connection (docs/connection-access.md).
// Changes are a delta, not a replacement list: projects the owner did not touch keep their rows (and their
// list_changes cursors), and two open tabs cannot undo each other.
const CA_MAX_CHANGES = 100;
// The owner's page for one connection. It grants nothing: the owner signs in, chooses and confirms. A project ID the
// caller sent is echoed only if it could be one, whether or not it exists, so the link never confirms a hidden project.
function manageAccessUrl(env, connectionId, projectId) {
  const origin = appOrigin(env.APP_HOST);
  if (!origin) return null;
  const hint = typeof projectId === "string" && /^[A-Za-z0-9_-]{3,64}$/.test(projectId) ? "?project=" + projectId : "";
  return `${origin}/connections/${encodeURIComponent(connectionId)}${hint}`;
}
function accessHelp(env, connectionId, projectId) {
  const url = manageAccessUrl(env, connectionId, projectId);
  return url ? { manage_access_url: url, next_action: "If the user expects you to have this access, give them manage_access_url. Only the library owner can allow it there, after signing in; the link itself grants nothing. Once they say it is done, retry the same call; no reconnect is needed unless that page says so. The project may also not exist: check the ID with the user." } : {};
}
const caAccess = (canWrite) => canWrite ? "read_write" : "read";
function caChanges(raw) {
  const bad = (m) => new HttpError(400, "invalid_input", m);
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > CA_MAX_CHANGES) throw bad(`changes must list 1-${CA_MAX_CHANGES} projects`);
  const seen = new Set();
  return raw.map((c) => {
    const project_id = str(c?.project_id, "project_id", 64);
    if (seen.has(project_id)) throw bad("Duplicate project in changes");
    seen.add(project_id);
    if (!["none", "read", "read_write"].includes(c.access)) throw bad("access must be none, read or read_write");
    return { project_id, access: c.access };
  });
}
// Runs inside the write batch: malformed JSON fails the statement, which rolls the whole batch back. So a save can
// never leave a connection with no projects (or too many), and never lands on one that was just disconnected.
const CA_GUARD_SQL = `SELECT json(CASE WHEN (SELECT COUNT(*) FROM oauth_connection_projects WHERE connection_id = ?1) BETWEEN 1 AND ?2
  AND EXISTS (SELECT 1 FROM oauth_connections WHERE id = ?1 AND revoked_at IS NULL AND expires_at > ?3) THEN '1' ELSE 'connection_access_guard' END)`;
async function changeConnectionProjects(ctx, connectionId, input) {
  requireHuman(ctx);
  const env = ctx.env, me = ctx.principal.id;
  const changes = caChanges(input?.changes);
  const conn = await env.DB.prepare("SELECT can_write, expires_at, revoked_at FROM oauth_connections WHERE id = ? AND owner_principal_id = ?").bind(connectionId, me).first();
  if (!conn) throw new HttpError(404, "not_found", "Connection not found");
  if (conn.revoked_at !== null || conn.expires_at <= nowMs()) throw new HttpError(409, "inactive", "This connection is disconnected or expired; reconnect from the app");
  const owned = await env.DB.prepare("SELECT id FROM projects WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))").bind(me, JSON.stringify(changes.map((c) => c.project_id))).all();
  if (owned.results.length !== changes.length) throw new HttpError(404, "not_found", "Project not found");
  // The app's own token has no write scope when nothing was approved for editing, so a saved "edit" could never work.
  if (!conn.can_write && changes.some((c) => c.access === "read_write"))
    throw new HttpError(409, "reconnect_required", "This app was approved for reading only. Reconnect it from the app and choose Edit to let it make changes");
  const current = new Map((await env.DB.prepare("SELECT project_id, can_write FROM oauth_connection_projects WHERE connection_id = ?").bind(connectionId).all()).results.map((r) => [r.project_id, caAccess(r.can_write)]));
  const changed = changes.filter((c) => (current.get(c.project_id) ?? "none") !== c.access);
  const added = changed.filter((c) => c.access !== "none" && current.get(c.project_id) !== "read_write");
  if (added.length && input.confirm_new_access !== true)
    throw new HttpError(409, "confirmation_required", "This change gives the app new access; confirm it explicitly", { new_access: added });
  if (!changed.length) return { ok: true, changed: [] };
  const at = nowIso();
  const write = (c) => {
    if (c.access === "none") return env.DB.prepare("DELETE FROM oauth_connection_projects WHERE connection_id = ? AND project_id = ?").bind(connectionId, c.project_id);
    // Only confirmed new access may add a row; lowering access must not re-add a project another tab just removed.
    if (added.includes(c)) return env.DB.prepare(`INSERT INTO oauth_connection_projects (connection_id, project_id, can_write) VALUES (?, ?, ?)
      ON CONFLICT (connection_id, project_id) DO UPDATE SET can_write = excluded.can_write WHERE can_write <> excluded.can_write`).bind(connectionId, c.project_id, c.access === "read_write" ? 1 : 0);
    return env.DB.prepare("UPDATE oauth_connection_projects SET can_write = 0 WHERE connection_id = ? AND project_id = ? AND can_write = 1").bind(connectionId, c.project_id);
  };
  // Another tab may have changed a row since it was read above. changes() is about the write just before it, so only
  // changes this request really made are audited (and reported: the audit row count says which).
  const audit = (c) => env.DB.prepare(`INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id)
    SELECT ?, ?, ?, 'oauth.scope', ?, ?, ? WHERE changes() = 1`).bind(at, me, c.project_id, connectionId, "ok:" + c.access, ctx.requestId);
  const removed = changed.filter((c) => c.access === "none").map((c) => c.project_id);
  let res;
  try {
    res = await env.DB.batch([
      ...changed.flatMap((c) => [write(c), audit(c)]),
      env.DB.prepare("DELETE FROM review_grants WHERE path_kind = 'oauth' AND path_id = ? AND project_id IN (SELECT value FROM json_each(?))").bind(connectionId, JSON.stringify(removed)),
      env.DB.prepare(CA_GUARD_SQL).bind(connectionId, MAX_CONN_PROJECTS, nowMs())
    ]);
  } catch (e) {
    // Nothing was saved. Say which rule stopped it, from the current rows (not from the database's error text).
    const now = await env.DB.prepare("SELECT revoked_at, expires_at, (SELECT json_group_array(project_id) FROM oauth_connection_projects WHERE connection_id = oc.id) AS ids FROM oauth_connections oc WHERE id = ?").bind(connectionId).first();
    if (!now) throw e;
    if (now.revoked_at !== null || now.expires_at <= nowMs()) throw new HttpError(409, "inactive", "This connection is disconnected or expired; reconnect from the app");
    const ids = new Set(JSON.parse(now.ids));
    for (const c of changed) if (c.access === "none") ids.delete(c.project_id); else if (added.includes(c)) ids.add(c.project_id);
    if (ids.size > MAX_CONN_PROJECTS) throw new HttpError(409, "too_many_projects", `An app can use at most ${MAX_CONN_PROJECTS} projects`);
    if (!ids.size) throw new HttpError(409, "last_project", "An app needs at least one project. Disconnect it instead to remove all access");
    // No rule explains it now: the guard saw another change that has moved on since, or the database failed.
    if (/malformed JSON/i.test(String(e))) throw new HttpError(409, "access_changed", "This app's access changed at the same time. Reload and try again");
    throw e;
  }
  return { ok: true, changed: changed.filter((_, i) => res[2 * i + 1].meta.changes) };
}
