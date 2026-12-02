// Favorites stored per person (migration 0039, docs/architecture.md#favorites). Every client a person uses shares
// them: the browser app on any device (/api/favorites) and apps holding one of their API keys (/v1/favorites).
//
// A favorite always belongs to a human: the signed-in person, or the person who created the API key. A key sees and
// changes only favorites in its own projects. Favorites are personal, so read access is enough (read-only keys may
// favorite) and nothing is audited (project audit logs are visible to admins).
//
// Access is never stored. Every list and add checks it live in the same statement (current membership, the key's
// scope and validity, the document not trashed, its head published), so a favorite whose document became unreadable
// is hidden, not leaked, and a favorite can't confirm that an unreadable document exists (same 404 as an unknown one).
import { appOrigin, artifactWebUrl, previewWebUrl } from "../links.js";
import { memberRoleSql } from "../tenancy.js";
import { HttpError, nowIso, nowMs, str } from "../util.js";

/** Most favorites one person keeps (adding beyond it answers 409 favorites_limit). */
export const FAVORITES_MAX = 500;

const ID = /^[A-Za-z0-9_-]{1,64}$/;
function id(v, name) {
  const s = str(v, name, 64);
  if (!ID.test(s)) throw new HttpError(400, "invalid_input", `${name} is not a valid id`);
  return s;
}

/**
 * Whose favorites and which projects they may reach. People: their own, every project they can view. API keys: the
 * key's creator, limited to the key's projects that the key can still read (credentialGate, checked per row).
 */
function owner(ctx) {
  if (ctx.principal.kind === "human") return { principalId: ctx.principal.id, key: null };
  if (ctx.apiKey) return { principalId: ctx.apiKey.creatorId, key: ctx.apiKey };
  throw new HttpError(403, "forbidden", "Favorites need a signed-in person or an API key");
}

/** SQL (alias f/a) that is true while the caller may read favorite f's document a. */
function readableSql(ctx, who) {
  // Published, not trashed, not a hidden first draft waiting for review.
  const doc = "a.head_rev > 0 AND a.trashed_at IS NULL AND COALESCE(a.pending_review, 0) = 0";
  if (!who.key) return { sql: `${doc} AND ${memberRoleSql("f.project_id", "viewer", "?")}`, params: [who.principalId] };
  // The same conditions as credentialGate(…, "read") for an API key, with the project taken from the row.
  return {
    sql: `${doc} AND EXISTS (SELECT 1 FROM api_credentials ac
            JOIN api_credential_projects acp ON acp.credential_id = ac.id
            JOIN projects pj ON pj.id = acp.project_id
            WHERE ac.id = ? AND acp.project_id = f.project_id AND ac.revoked_at IS NULL AND ac.expires_at > ?
              AND ${memberRoleSql("pj.id", "viewer", "COALESCE(ac.created_by, ac.owner_principal_id)")})`,
    params: [who.key.credentialId, nowMs()]
  };
}

function view(ctx, r) {
  const origin = appOrigin(ctx.env.APP_HOST);
  const text = r.kind === "markdown" || r.kind === "html";
  return {
    project_id: r.project_id,
    project_title: r.project_title,
    artifact_id: r.artifact_id,
    title: r.title,
    kind: r.kind,
    mime: r.mime ?? null,
    revision: r.head_rev,
    updated_at: r.updated_at,
    favorited_at: r.favorited_at,
    ...origin ? { web_url: artifactWebUrl(origin, r.project_id, r.artifact_id), ...text ? { preview_url: previewWebUrl(origin, r.project_id, r.artifact_id) } : {} } : {}
  };
}

const COLS = `f.project_id, f.artifact_id, f.created_at AS favorited_at, a.title, a.kind, a.head_rev, a.updated_at,
  p.title AS project_title, (SELECT r.mime FROM revisions r WHERE r.id = a.head_revision_id) AS mime`;
const FROM = "favorites f JOIN artifacts a ON a.id = f.artifact_id AND a.project_id = f.project_id JOIN projects p ON p.id = f.project_id";

/** The caller's favorites that are readable right now, newest favorited first. */
export async function listFavorites(ctx) {
  const who = owner(ctx);
  const gate = readableSql(ctx, who);
  const r = await ctx.env.DB.prepare(
    `SELECT ${COLS} FROM ${FROM} WHERE f.principal_id = ? AND ${gate.sql} ORDER BY f.created_at DESC, f.artifact_id LIMIT ${FAVORITES_MAX}`
  ).bind(who.principalId, ...gate.params).all();
  return { favorites: r.results.map((x) => view(ctx, x)) };
}

/**
 * Adds one favorite (idempotent: adding it again keeps the first favorited_at). One statement inserts only if the
 * document is readable and the person is under the limit; a second read tells which condition failed.
 */
export async function addFavorite(ctx, projectId, artifactId) {
  const who = owner(ctx);
  const pid = id(projectId, "project_id"), aid = id(artifactId, "artifact_id");
  const gate = readableSql(ctx, who);
  const one = `SELECT ${COLS} FROM ${FROM} WHERE f.principal_id = ? AND f.artifact_id = ? AND f.project_id = ? AND ${gate.sql}`;
  await ctx.env.DB.prepare(
    `INSERT INTO favorites (principal_id, project_id, artifact_id, created_at)
     SELECT ?, ?, ?, ? FROM (SELECT ? AS project_id, ? AS artifact_id) f JOIN artifacts a ON a.id = f.artifact_id AND a.project_id = f.project_id
     WHERE ${gate.sql} AND (SELECT COUNT(*) FROM favorites WHERE principal_id = ?) < ${FAVORITES_MAX}
     ON CONFLICT (principal_id, artifact_id) DO NOTHING`
  ).bind(who.principalId, pid, aid, nowIso(), pid, aid, ...gate.params, who.principalId).run();
  const row = await ctx.env.DB.prepare(one).bind(who.principalId, aid, pid, ...gate.params).first();
  if (row) return view(ctx, row);
  const readable = await ctx.env.DB.prepare(`SELECT 1 AS ok FROM (SELECT ? AS project_id, ? AS artifact_id) f JOIN artifacts a ON a.id = f.artifact_id AND a.project_id = f.project_id WHERE ${gate.sql}`)
    .bind(pid, aid, ...gate.params).first("ok");
  if (!readable) throw new HttpError(404, "not_found", "Artifact not found");
  throw new HttpError(409, "favorites_limit", `You can keep up to ${FAVORITES_MAX} favorites. Remove some to add more.`);
}

/**
 * Removes one favorite (idempotent). A key removes only favorites in its own projects; a person removes any of theirs,
 * including ones whose document they can no longer open.
 */
export async function removeFavorite(ctx, projectId, artifactId) {
  const who = owner(ctx);
  const pid = id(projectId, "project_id"), aid = id(artifactId, "artifact_id");
  if (who.key && !who.key.projects.some((p) => p.id === pid)) return;
  await ctx.env.DB.prepare("DELETE FROM favorites WHERE principal_id = ? AND project_id = ? AND artifact_id = ?").bind(who.principalId, pid, aid).run();
}
