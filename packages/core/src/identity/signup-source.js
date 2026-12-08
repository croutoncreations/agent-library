// Where a new account came from (docs/architecture.md#sign-up-source). The browser keeps the first-touch campaign tags
// and referring site of this visit (web/app.js.txt signupSource) and sends them with the sign-in form or link as one
// compact parameter, `src`. Core keeps it in the sign-in transaction (KV, server-side) across the provider round trip
// or email confirmation, and when that sign-in creates an account it stores one signup_sources row (best effort) and
// tells the installation after the response (lifecycle.accountCreated). Everything here is untrusted and only ever
// recorded, never used to decide access: values are cut short, limited to a safe character set with anything shaped
// like a URL removed, and a referrer is reduced to its host.
import { notifyLater } from "../adapters.js";
import { nowIso } from "../util.js";
import { invitedEmail } from "./accounts.js";

export const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
// Bigger than anything the app sends (web/app.js.txt keeps src under 900 form-encoded bytes); over it, src is ignored.
const MAX_SRC = 1000;
/** At most max code points (never half a surrogate pair). */
const cut = (s, max) => [...s].slice(0, max).join("");
// Campaign tags: letters, digits and a few separators; a scheme ("x:") or "//" is removed so no URL survives.
const tag = (v, max = 80) => {
  if (typeof v !== "string") return null;
  let s = v.normalize("NFKC").replace(/[a-z][a-z0-9+.-]*:\/*|\/\//gi, " ");
  s = s.replace(/[^\p{L}\p{N} ._\-+@]/gu, "_").replace(/\s+/g, " ").trim();
  s = cut(s, max).trim();
  return s || null;
};
// A host name only (no scheme, path, port or credentials), lower case.
const host = (v) => {
  if (typeof v !== "string" || v.length > 255) return null;
  const s = v.trim().toLowerCase();
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s) ? s : null;
};
// The first in-app route segment only (such as "#/signup"), never anything after it (no document ids).
const landing = (v) => typeof v === "string" && /^#\/[a-z-]{0,30}$/.test(v) ? v : null;

/** The browser's `src` parameter (JSON, from a same-origin form or link) -> a bounded attribution object, or null. */
export function parseSignupSource(raw) {
  if (typeof raw !== "string" || !raw || raw.length > MAX_SRC) return null;
  let o;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const out = {};
  for (const k of UTM) { const t = tag(o[k]); if (t) out[k] = t; }
  const r = host(o.ref); if (r) out.referrer_host = r;
  const l = landing(o.landing); if (l) out.landing_path = l;
  return Object.keys(out).length ? out : null;
}

/** The host part of a callback URL (null for none), for an assistant sign-up's client_host. */
export function callbackHost(uri) {
  try { return host(new URL(uri).hostname); } catch { return null; }
}

/**
 * After core created a person (principalForIdentity returned created: true): store where they came from and tell the
 * installation after the response. ctx: { method, surface: "app" | "assistant" | "app_connect", client_name?,
 * client_host?, source? (parseSignupSource) }. Never throws: the account exists either way, and the sign-in must
 * finish; a failure here is only logged (so the row is best effort).
 */
export async function recordSignup(env, principalId, email, ctx) {
  let row = null, stored = false, invited = 0;
  try { invited = await invitedEmail(env, email) ? 1 : 0; } catch (e) { console.error("signup_source_invite_lookup_failed", e?.name ?? "Error"); }
  try {
    const s = ctx.source ?? {};
    row = {
      principal_id: principalId, created_at: nowIso(),
      method: tag(ctx.method, 32), surface: ctx.surface, client_name: tag(ctx.client_name, 120), client_host: host(ctx.client_host),
      invited,
      utm_source: s.utm_source ?? null, utm_medium: s.utm_medium ?? null, utm_campaign: s.utm_campaign ?? null,
      utm_term: s.utm_term ?? null, utm_content: s.utm_content ?? null, referrer_host: s.referrer_host ?? null, landing_path: s.landing_path ?? null
    };
    const cols = Object.keys(row);
    await env.DB.prepare(`INSERT OR IGNORE INTO signup_sources (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => row[c])).run();
    stored = true;
  } catch (e) { console.error("signup_source_failed", e?.name ?? "Error"); }
  if (!row) return;
  // The installation's own notification (core sends nothing); it runs after the response, so it never slows sign-in.
  try { await notifyLater(env, "accountCreated", { ...row, email, stored }); } catch {}
}
