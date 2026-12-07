// Test entry for the Account page (test/account.test.mjs): core with the PLAN_LIMITS entitlements plus a synthetic
// billing adapter, shaped like the hosted Stripe adapter's summary, whose actions answer { url } on a same-origin stand-in
// page instead of a payment provider. Synthetic data only. Never deploy.
import { createWorker, json, planEntitlements, requireWorkspaceRole } from "../../packages/core/src/index.js";

export default createWorker({
  entitlements: {
    ...planEntitlements,
    async plans(env) { return (await planEntitlements.plans(env)).map((p) => ({ ...p, price: p.id === "pro" ? "$8 / month" : "Free" })); },
    async billing(env, { workspaceId }) {
      const plan = await env.DB.prepare("SELECT plan FROM workspaces WHERE id = ?").bind(workspaceId).first("plan") ?? "free";
      const base = `/api/test-billing/${encodeURIComponent(workspaceId)}`;
      return plan === "pro"
        ? { plan, status: null, period_end: "2030-01-15T12:00:00.000Z", ends_at: null, notice: null, actions: [{ id: "portal", label: "Manage billing", path: `${base}/portal` }] }
        : { plan, status: null, period_end: null, ends_at: null, notice: null, actions: [{ id: "checkout:pro", label: "Upgrade to Pro", path: `${base}/checkout`, body: { plan: "pro" }, primary: true }] };
    }
  },
  routes: [
    { method: "POST", path: /^\/api\/test-billing\/(wsp_[A-Za-z0-9_-]{1,80})\/(checkout|portal)$/, handler: async (_req, env, { ctx, match, url }) => {
      await requireWorkspaceRole(ctx, match[1], "admin", true);
      return json({ url: `${url.origin}/test-provider-${match[2]}` });
    } },
    { method: "GET", path: /^\/test-provider-(checkout|portal)$/, handler: async (_req, _env, { match }) => new Response(`synthetic ${match[1]} page`, { headers: { "content-type": "text/plain" } }) }
  ]
});
