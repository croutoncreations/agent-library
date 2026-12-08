// Test entry for the Account page (test/account.test.mjs): core with the PLAN_LIMITS entitlements plus a synthetic
// billing adapter, shaped like the hosted Stripe adapter's summary, whose actions answer { url } on a same-origin stand-in
// page instead of a payment provider. Synthetic data only. Never deploy.
import { createWorker, json, planEntitlements, requireWorkspaceRole } from "../../packages/core/src/index.js";

export default createWorker({
  entitlements: {
    ...planEntitlements,
    async plans(env) { return (await planEntitlements.plans(env)).map((p) => ({ ...p, price: p.id === "pro" ? "$8 / month" : "Free" })); },
    // workspaces.plan is the plan; workspace_billing.subscription_status (set by the test) picks the billing state:
    // "cancelling" (ends at period end), "past_due", "unpaid" (suspended by billing), else renewing. Free gets an upgrade.
    // Shapes follow the hosted Stripe adapter.
    async billing(env, { workspaceId }) {
      const plan = await env.DB.prepare("SELECT plan FROM workspaces WHERE id = ?").bind(workspaceId).first("plan") ?? "free";
      const st = await env.DB.prepare("SELECT subscription_status FROM workspace_billing WHERE workspace_id = ?").bind(workspaceId).first("subscription_status");
      const base = `/api/test-billing/${encodeURIComponent(workspaceId)}`;
      const portal = (label = "Manage billing", primary = false) => ({ id: "portal", label, path: `${base}/portal`, primary });
      if (plan === "free") return { plan, status: null, period_end: null, ends_at: null, notice: null, actions: [{ id: "checkout:pro", label: "Upgrade to Pro", path: `${base}/checkout`, body: { plan: "pro" }, primary: true }] };
      if (st === "cancelling") return { plan, status: null, period_end: null, ends_at: "2030-02-20T12:00:00.000Z",
        notice: "Cancelled: Pro stays on until the end date above, then this workspace moves to Free. Nothing is deleted.", notice_tone: "info", actions: [portal()] };
      if (st === "past_due") return { plan, status: "payment overdue", period_end: null, ends_at: null,
        notice: "The last payment failed; the card will be retried. Update it in Manage billing.", notice_tone: "warning", actions: [portal()] };
      if (st === "unpaid") return { plan, status: "payment failed", period_end: null, ends_at: null, notice: null,
        suspended_reason: "A payment failed. Pay the bill to make it editable again; nothing has been deleted.", actions: [portal("Pay now", true)] };
      return { plan, status: null, period_end: "2030-01-15T12:00:00.000Z", ends_at: null, notice: null, actions: [portal()] };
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
