// Project-level sharing / guest access (Priority 4A): share a single project (including from a Personal workspace)
// without granting access to the rest of the workspace. Human-only.
// Guests get a project_members row (role 'member' or 'viewer') with no workspace_members row.
// tenancy.js enforces that a guest's effective role never exceeds 'member' (never 'admin' or 'owner').
import { adapters, notify } from "./adapters.js";
import { requireHuman } from "./auth.js";
import { explainLimit, guardSql, limitGuard, usageOf } from "./limits.js";
import { multiUserInstall, projectWorkspaceSql, requireProjectRole, ROLE_RANK, memberRoleSql } from "./tenancy.js";
import { HttpError, cutLists, nowIso, nowMs, randomId, sha256Hex, str } from "./util.js";
import { INVITE_DAYS, INVITES_LIST_MAX, MEMBERS_LIST_MAX } from "./workspaces.js";

const EMAIL = /^[^\s@<>"',;]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const GUEST_ROLES = ["member", "viewer"];

function guestRole(v) {
  const r = String(v ?? "");
  if (!GUEST_ROLES.includes(r)) throw new HttpError(400, "invalid_input", "role must be member or viewer");
  return r;
}

function projAudit(env, ctx, projectId, workspaceId, action, objectId, result, gate = "", gateParams = []) {
  return env.DB.prepare(
    `INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id, workspace_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?${gate ? ` WHERE ${gate}` : ""}`
  ).bind(nowIso(), ctx.principal.id, projectId, action, objectId, result, ctx.requestId, workspaceId, ...gateParams);
}

async function projectMeta(env, projectId) {
  return env.DB.prepare(
    `SELECT p.id, p.title, ${projectWorkspaceSql("p")} AS workspace_id, w.name AS workspace_name, w.personal, w.status
     FROM projects p JOIN workspaces w ON w.id = ${projectWorkspaceSql("p")}
     WHERE p.id = ? AND p.deleted_at IS NULL`
  ).bind(projectId).first();
}

/** GET /api/projects/:pid/shares: list project guests and pending project invitations (project admin/owner only). */
export async function listProjectShares(ctx, projectId) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "admin", true);
  const meta = await projectMeta(ctx.env, projectId);
  if (!meta) throw new HttpError(404, "not_found", "Project not found");
  const guests = await ctx.env.DB.prepare(
    `SELECT pm.principal_id, pm.role, p.label, p.email
     FROM project_members pm
     JOIN principals p ON p.id = pm.principal_id
     LEFT JOIN workspace_members wm ON wm.workspace_id = ? AND wm.principal_id = pm.principal_id
     WHERE pm.project_id = ? AND wm.principal_id IS NULL AND pm.role IN ('member','viewer')
     ORDER BY CASE pm.role WHEN 'member' THEN 0 ELSE 1 END, p.label
     LIMIT ${MEMBERS_LIST_MAX + 1}`
  ).bind(meta.workspace_id, projectId).all();
  const invites = await ctx.env.DB.prepare(
    `SELECT id, email, role, created_at, expires_at FROM project_invites
     WHERE project_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC LIMIT ${INVITES_LIST_MAX + 1}`
  ).bind(projectId, nowMs()).all();
  return {
    project: { id: meta.id, title: meta.title, workspace_id: meta.workspace_id, personal: !!meta.personal, status: meta.status },
    guests: guests.results.slice(0, MEMBERS_LIST_MAX).map((g) => ({
      principal_id: g.principal_id, label: g.label, email: g.email ?? null, role: g.role, me: g.principal_id === ctx.principal.id
    })),
    invites: invites.results.slice(0, INVITES_LIST_MAX).map((i) => ({ ...i, expires_at: new Date(i.expires_at).toISOString() })),
    truncated: cutLists({ guests: guests.results.length > MEMBERS_LIST_MAX, invites: invites.results.length > INVITES_LIST_MAX })
  };
}

/** POST /api/projects/:pid/shares/invites: invite someone by email to this single project as member or viewer. */
export async function createProjectInvite(ctx, projectId, input, origin) {
  requireHuman(ctx);
  if (!multiUserInstall(ctx.env)) throw new HttpError(403, "single_user", "This installation has a single user; sharing isn't available");
  await requireProjectRole(ctx, projectId, "admin", false);
  const meta = await projectMeta(ctx.env, projectId);
  if (!meta) throw new HttpError(404, "not_found", "Project not found");
  const email = str(input?.email, "email", 254, { min: 3 }).trim().toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(400, "invalid_input", "Enter a valid email address");
  const r = guestRole(input?.role ?? "viewer");

  // Already a workspace member?
  const wsMem = await ctx.env.DB.prepare(
    "SELECT 1 FROM workspace_members m JOIN principals p ON p.id = m.principal_id WHERE m.workspace_id = ? AND lower(p.email) = ?"
  ).bind(meta.workspace_id, email).first();
  if (wsMem) throw new HttpError(409, "already_member", "That person already has access through this workspace");

  // Already a guest on this project?
  const projMem = await ctx.env.DB.prepare(
    "SELECT 1 FROM project_members pm JOIN principals p ON p.id = pm.principal_id WHERE pm.project_id = ? AND lower(p.email) = ? AND pm.role IN ('member','viewer')"
  ).bind(projectId, email).first();
  if (projMem) throw new HttpError(409, "already_member", "That person already has access to this project");

  await adapters(ctx.env).entitlements.check(ctx.env, "invite.create", { principalId: ctx.principal.id, workspaceId: meta.workspace_id });

  // Is this email already a guest on another project in the same workspace? If so, they already occupy a member slot.
  const existingGuestInWs = await ctx.env.DB.prepare(
    `SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id AND p.deleted_at IS NULL
     JOIN principals pr ON pr.id = pm.principal_id
     WHERE ${projectWorkspaceSql("p")} = ? AND lower(pr.email) = ? AND pm.role IN ('member','viewer') LIMIT 1`
  ).bind(meta.workspace_id, email).first();

  const token = randomId("pinv", 32), inviteId = randomId("pinv", 12), expires = nowMs() + INVITE_DAYS * 864e5;
  const adds = existingGuestInWs ? { pending_invites: 1 } : { pending_invites: 1, members: 1 };
  const lg = await limitGuard(ctx.env, meta.workspace_id, adds);
  const lg0 = guardSql(lg.limits, meta.workspace_id, existingGuestInWs ? { pending_invites: 0 } : { pending_invites: 0, members: 1 });
  const adminGate = memberRoleSql("?", "admin", "?", false);

  const [, ins] = await ctx.env.DB.batch([
    // Replace any pending invite for the same address on this project only if the new invite fits.
    ctx.env.DB.prepare(`UPDATE project_invites AS pi SET revoked_at = ? WHERE pi.project_id = ? AND pi.email = ? AND pi.accepted_at IS NULL AND pi.revoked_at IS NULL
      AND ${adminGate} AND ${lg0.sql}`).bind(nowMs(), projectId, email, ctx.principal.id, projectId, ...lg0.params),
    ctx.env.DB.prepare(`INSERT INTO project_invites (id, project_id, email, role, token_hash, invited_by, created_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${adminGate} AND ${lg.sql}`)
      .bind(inviteId, projectId, email, r, await sha256Hex(token), ctx.principal.id, nowIso(), expires, ctx.principal.id, projectId, ...lg.params),
    projAudit(ctx.env, ctx, projectId, meta.workspace_id, "project_invite.create", inviteId, `ok:${r}`, "changes() = 1")
  ]);
  if (!ins.meta.changes) {
    await explainLimit(ctx.env, meta.workspace_id, adds, lg.limits);
    throw new HttpError(403, "forbidden", "Needs the admin role on this project");
  }

  const accept_url = `${origin}/invite/${token}`;
  const sent = await notify(ctx.env, "inviteCreated", {
    id: inviteId, workspaceId: meta.workspace_id, projectId, projectTitle: meta.title,
    email, role: r, acceptUrl: accept_url, by: ctx.principal.id, expiresAt: expires
  });
  const emailed = sent?.emailed === true;
  return {
    id: inviteId, project_id: projectId, email, role: r,
    expires_at: new Date(expires).toISOString(), accept_url, emailed,
    email_failed: !emailed && (sent?.failed === true || sent?.hookFailed === true)
  };
}

/** DELETE /api/projects/:pid/shares/invites/:inviteId: cancel a pending project invitation. */
export async function revokeProjectInvite(ctx, projectId, inviteId) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "admin", true);
  const meta = await projectMeta(ctx.env, projectId);
  if (!meta) throw new HttpError(404, "not_found", "Project not found");
  const adminGate = memberRoleSql("?", "admin", "?", true);
  const [r] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(`UPDATE project_invites SET revoked_at = ? WHERE id = ? AND project_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND ${adminGate}`)
      .bind(nowMs(), inviteId, projectId, ctx.principal.id, projectId),
    projAudit(ctx.env, ctx, projectId, meta.workspace_id, "project_invite.revoke", inviteId, "ok", "changes() = 1")
  ]);
  if (!r.meta.changes) throw new HttpError(404, "not_found", "Invite not found or no longer pending");
  return { ok: true };
}

/** PATCH /api/projects/:pid/shares/members/:principalId: change a project guest's role (member <-> viewer). */
export async function setProjectMemberRole(ctx, projectId, principalId, input) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "admin", false);
  const meta = await projectMeta(ctx.env, projectId);
  if (!meta) throw new HttpError(404, "not_found", "Project not found");
  const next = guestRole(input?.role);
  const cur = await ctx.env.DB.prepare(
    `SELECT pm.role FROM project_members pm
     LEFT JOIN workspace_members wm ON wm.workspace_id = ? AND wm.principal_id = pm.principal_id
     WHERE pm.project_id = ? AND pm.principal_id = ? AND wm.principal_id IS NULL AND pm.role IN ('member','viewer')`
  ).bind(meta.workspace_id, projectId, principalId).first("role");
  if (!cur) throw new HttpError(404, "not_found", "Guest not found on this project");
  const adminGate = memberRoleSql("?", "admin", "?", false);
  const [r] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(`UPDATE project_members SET role = ? WHERE project_id = ? AND principal_id = ? AND role = ?
      AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND principal_id = ?)
      AND ${adminGate}`)
      .bind(next, projectId, principalId, cur, meta.workspace_id, principalId, ctx.principal.id, projectId),
    projAudit(ctx.env, ctx, projectId, meta.workspace_id, "project_member.role", principalId, `ok:${cur}->${next}`, "changes() = 1")
  ]);
  if (!r.meta.changes) throw new HttpError(409, "conflict", "Guest role changed meanwhile. Reload and try again.");
  return { ok: true, principal_id: principalId, role: next };
}

/** DELETE /api/projects/:pid/shares/members/:principalId: remove a guest (admin), or leave a shared project (self). */
export async function removeProjectMember(ctx, projectId, principalId) {
  requireHuman(ctx);
  const self = principalId === ctx.principal.id;
  const meta = await projectMeta(ctx.env, projectId);
  if (!meta || meta.status === "deleting") throw new HttpError(404, "not_found", "Project not found");
  if (!self) await requireProjectRole(ctx, projectId, "admin", true);
  const cur = await ctx.env.DB.prepare(
    `SELECT pm.role FROM project_members pm
     LEFT JOIN workspace_members wm ON wm.workspace_id = ? AND wm.principal_id = pm.principal_id
     WHERE pm.project_id = ? AND pm.principal_id = ? AND wm.principal_id IS NULL AND pm.role IN ('member','viewer')`
  ).bind(meta.workspace_id, projectId, principalId).first("role");
  if (!cur) throw new HttpError(404, "not_found", "Guest not found on this project");
  const gate = self ? "1" : memberRoleSql("?", "admin", "?", true);
  const gateParams = self ? [] : [ctx.principal.id, projectId];
  const [r] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(`DELETE FROM project_members WHERE project_id = ? AND principal_id = ? AND role = ?
      AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND principal_id = ?) AND ${gate}`)
      .bind(projectId, principalId, cur, meta.workspace_id, principalId, ...gateParams),
    projAudit(ctx.env, ctx, projectId, meta.workspace_id, self ? "project_member.leave" : "project_member.remove", principalId, `ok:${cur}`, "changes() = 1")
  ]);
  if (!r.meta.changes) throw new HttpError(409, "conflict", "Guest access changed meanwhile. Reload and try again.");
  return { ok: true };
}

/** Find a live project invite by its token hash, or null if no row has that hash. */
async function findProjectInviteByHash(ctx, tokenHash) {
  const inv = await ctx.env.DB.prepare(
    `SELECT i.*, p.title AS project_title, p.deleted_at, ${projectWorkspaceSql("p")} AS workspace_id,
            w.name AS workspace_name, w.personal, w.status
     FROM project_invites i
     JOIN projects p ON p.id = i.project_id
     JOIN workspaces w ON w.id = ${projectWorkspaceSql("p")}
     WHERE i.token_hash = ?`
  ).bind(tokenHash).first();
  if (!inv) return null;
  if (inv.deleted_at !== null || inv.status !== "active") {
    throw new HttpError(410, "workspace_unavailable", "This project is no longer available");
  }
  if (inv.revoked_at !== null || inv.accepted_at !== null || inv.expires_at <= nowMs()) {
    throw new HttpError(410, "invite_used", "This invitation was already used, revoked or has expired");
  }
  return inv;
}

/** Preview a project invitation (called from workspaces.js previewInvite when not a workspace invite). */
export async function previewProjectInvite(ctx, tokenHash, myEmail) {
  const inv = await findProjectInviteByHash(ctx, tokenHash);
  if (!inv) return null;
  const [inviter, wsRole, pmRole] = await Promise.all([
    ctx.env.DB.prepare("SELECT label FROM principals WHERE id = ?").bind(inv.invited_by).first("label"),
    ctx.env.DB.prepare("SELECT role FROM workspace_members WHERE workspace_id = ? AND principal_id = ?").bind(inv.workspace_id, ctx.principal.id).first("role"),
    ctx.env.DB.prepare("SELECT role FROM project_members WHERE project_id = ? AND principal_id = ?").bind(inv.project_id, ctx.principal.id).first("role")
  ]);
  let alreadyRole = null;
  if (wsRole) {
    if (pmRole === "none") alreadyRole = null;
    else alreadyRole = pmRole && ROLE_RANK[pmRole] < ROLE_RANK[wsRole] ? pmRole : wsRole;
  } else if (pmRole === "member" || pmRole === "viewer") {
    alreadyRole = pmRole;
  }
  return {
    kind: "project",
    project_id: inv.project_id,
    project_title: inv.project_title,
    workspace_id: inv.workspace_id,
    workspace_name: inv.personal ? inv.project_title : inv.workspace_name,
    personal: !!inv.personal,
    inviter: inviter ?? null,
    role: inv.role,
    already_role: alreadyRole,
    email_matches: !!myEmail && myEmail === inv.email,
    signed_in_email: myEmail
  };
}

/** Accept a project invitation (called from workspaces.js acceptInvite when not a workspace invite). */
export async function acceptProjectInvite(ctx, tokenHash, myEmail) {
  const inv = await findProjectInviteByHash(ctx, tokenHash);
  if (!inv) return null;
  if (!myEmail || myEmail !== inv.email) {
    throw new HttpError(403, "email_mismatch", "This invitation was sent to a different email address. Sign in with that address.");
  }
  const at = nowIso(), ms = nowMs();
  const lg = await limitGuard(ctx.env, inv.workspace_id, { members: 1 });
  // Someone already counted in this workspace (workspace_member OR guest on another live project in this workspace) takes no new slot.
  const alreadyCounted = `(EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND principal_id = ?)
    OR EXISTS (SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id AND p.deleted_at IS NULL
      WHERE ${projectWorkspaceSql("p")} = ? AND pm.principal_id = ? AND pm.role IN ('member','viewer')))`;
  const [claim] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(`UPDATE project_invites AS pi SET accepted_at = ?, accepted_by = ?
      WHERE pi.id = ? AND pi.accepted_at IS NULL AND pi.revoked_at IS NULL AND pi.expires_at > ?
      AND EXISTS (SELECT 1 FROM projects p JOIN workspaces w ON w.id = ${projectWorkspaceSql("p")}
        WHERE p.id = pi.project_id AND p.deleted_at IS NULL AND w.status = 'active')
      AND (${alreadyCounted} OR ${lg.sql})`)
      .bind(ms, ctx.principal.id, inv.id, ms, inv.workspace_id, ctx.principal.id, inv.workspace_id, ctx.principal.id, ...lg.params),
    // Only add a guest row if not already a workspace member; never downgrade an existing 'member' to 'viewer'.
    ctx.env.DB.prepare(`INSERT INTO project_members (project_id, principal_id, role)
      SELECT ?, ?, ? WHERE changes() = 1 AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND principal_id = ?)
      ON CONFLICT (project_id, principal_id) DO UPDATE SET role = CASE
        WHEN project_members.role = 'member' THEN 'member' ELSE excluded.role END`)
      .bind(inv.project_id, ctx.principal.id, inv.role, inv.workspace_id, ctx.principal.id),
    ctx.env.DB.prepare(`INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id, workspace_id)
      SELECT ?, ?, ?, 'project_invite.accept', ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM project_invites WHERE id = ? AND accepted_by = ? AND accepted_at = ?)`)
      .bind(at, ctx.principal.id, inv.project_id, inv.id, `ok:${inv.role}`, ctx.requestId, inv.workspace_id, inv.id, ctx.principal.id, ms)
  ]);
  if (!claim.meta.changes) {
    const still = await ctx.env.DB.prepare("SELECT 1 FROM project_invites WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?").bind(inv.id, nowMs()).first();
    if (still && lg.limits.members !== undefined) {
      const used = await usageOf(ctx.env, "members", inv.workspace_id);
      if (used + 1 > lg.limits.members) {
        throw new HttpError(402, "limit_reached",
          `This workspace is full: its plan allows ${lg.limits.members} member${lg.limits.members === 1 ? "" : "s"}. Ask the person who invited you to free up a spot or upgrade the plan, then open this invitation again.`,
          { limit: "members", used, allowed: lg.limits.members });
      }
    }
    throw new HttpError(410, "invite_used", "This invitation was already used, revoked or has expired");
  }
  return { ok: true, kind: "project", project_id: inv.project_id, workspace_id: inv.workspace_id };
}
