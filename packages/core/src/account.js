// The signed-in person's account summary (GET /api/account): who they are, when they joined, their personal
// workspace and the plans they can compare. People only. Usage and billing stay per workspace
// (GET /api/workspaces/:id/usage), because plans belong to workspaces.
import { requireHuman } from "./auth.js";
import { personLimits, planCatalog, usageOf } from "./limits.js";
import { multiUserInstall, personalWorkspaceId } from "./tenancy.js";

export async function accountSummary(ctx) {
  requireHuman(ctx);
  const env = ctx.env, id = ctx.principal.id;
  const [p, lim, plans] = await Promise.all([
    env.DB.prepare("SELECT label, email, created_at FROM principals WHERE id = ?").bind(id).first(),
    // A failing entitlements adapter hides only the owned-workspaces figure, not the account.
    personLimits(env, id).catch(() => { console.error(JSON.stringify({ event: "person_limits_unavailable" })); return {}; }),
    planCatalog(env)]);
  const multi = multiUserInstall(env);
  return {
    id, label: p?.label ?? ctx.principal.label ?? "", email: p?.email ?? null, created_at: p?.created_at ?? null,
    personal_workspace_id: personalWorkspaceId(id),
    // Shared workspaces this person created (a per-person limit, set by their personal workspace's plan).
    owned_workspaces: multi ? { used: await usageOf(env, "owned_workspaces", id), limit: lim.owned_workspaces ?? null } : null,
    plans
  };
}
