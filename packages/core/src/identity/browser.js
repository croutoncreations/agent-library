// Browser sign-in on the app host through the identity adapter's upstream (hosted: Supabase or any OIDC provider).
//   GET /auth/signin?choice=&next=   -> 302 to the provider (PKCE S256 + nonce + state)
//   POST /auth/signin (choice, email, next; same-origin form) -> e.g. email link sent -> /auth/check-email
//   GET /auth/callback?code&state    -> verify, map to a person (identity/accounts.js), new app session, 302 to the app
//   GET /auth/check-email            -> "check your email" (served on both hosts)
// The transaction (state, verifier, nonce, next) is kept in KV under a hash of state for 10 minutes, single use, and
// bound to this browser by an HttpOnly cookie holding a second random value. Starting a sign-in is rate limited per
// IP, and sending an email link also per address.
import { adapters } from "../adapters.js";
import { rateLimit, sessionCookie } from "../auth.js";
import { setPasswordPage, statusPage } from "../oauth/server.js";
import { HttpError, nowMs, randomId, sha256Hex } from "../util.js";
import { mayCreateAccount, principalForIdentity } from "./accounts.js";
import { parseSignupSource, recordSignup } from "./signup-source.js";
import { randomToken } from "./jwt.js";
import { requireHuman } from "./turnstile.js";
import { EMAIL_RE, PASSWORD_MAX, PASSWORD_MIN, checkPasswordHold, limitPassword, limitPasswordAddress, passwordFailure, readCredentials, releasePasswordSignIn, retryPasswordRotation } from "./password.js";
import { clearSignupCookie, signupLinkLanded, signupRoute, startSignup } from "./signup-wait.js";
import { ALMOST_DONE, finishTokenHashLink, tokenHashLink } from "./email-link.js";

const TX_COOKIE = "al_signin";
const TX_TTL = 600;
// Sign-up confirmation and password recovery emails can take a while to be opened: their transactions last an hour.
const EMAIL_TX_TTL = 3600;
// The "Set a new password" form, after a recovery link was opened.
const SET_TTL = 900;
const SESSION_MS = 30 * 864e5;
export { EMAIL_RE };

function cookie(req, name) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
const secure = (url) => url.protocol === "https:" ? "; Secure" : "";
/** Only same-app hash routes are allowed as the return target (no open redirect). */
const safeNext = (v) => typeof v === "string" && /^#\/[A-Za-z0-9/_\-.~%?=&]{0,300}$/.test(v) ? v : "#/";
const back = (next) => "/" + (next && next !== "#/" ? next : "");

export function browserSignInEnabled(env) {
  const id = adapters(env).identity;
  return !!id.browserSignIn(env) && !!id.upstream(env);
}

/**
 * A sign-in status page; the primary action returns to the app's sign-in card (keeping where the person was going).
 * Clears this browser's sign-in binding cookie unless keepSignin: a request that matched none of this browser's own
 * transactions (anyone can link to the callback) must not end a sign-in or "Set a new password" form in flight here.
 */
function page(status, title, msg, url, { next, icon, actions, keepSignin = false } = {}) {
  const h = new Headers({ "cache-control": "no-store" });
  if (!keepSignin) h.append("set-cookie", `${TX_COOKIE}=; HttpOnly; SameSite=Lax; Path=/auth/; Max-Age=0${secure(url)}`);
  return statusPage(title, msg, { status, icon, headers: h, actions: actions ?? [{ href: back(next), label: "Back to sign in", primary: true }] });
}

/**
 * The sign-in options the app shows ({ id, label, email?, password?, signup?, reset? }); [] = one "Continue" button.
 * A password choice is listed only when the upstream implements passwordSignIn (identity/password.js).
 */
export function signinChoices(env) {
  if (!browserSignInEnabled(env)) return [];
  const up = adapters(env).identity.upstream(env);
  const c = up.choices?.() ?? [];
  return c.filter((x) => typeof x?.id === "string" && /^[a-z0-9_-]{1,32}$/.test(x.id) && typeof x.label === "string")
    .filter((x) => x.password !== true || typeof up.passwordSignIn === "function")
    .map((x) => x.password === true
      ? { id: x.id, label: x.label.slice(0, 60), password: true, signup: typeof up.passwordSignUp === "function", reset: typeof up.passwordResetStart === "function" }
      : { id: x.id, label: x.label.slice(0, 60), email: !!x.email });
}

/**
 * Map a sign-in to a person (identity/accounts.js); when that created the account, record where it came from.
 * method: the sign-in choice ("google", "github", "email", "password", or null for a single redirect provider);
 * source: the transaction's parsed `src` (signup-source.js).
 */
async function personFor(env, ident, method, source) {
  const who = await principalForIdentity(env, ident);
  if (who.created) await recordSignup(env, who.principalId, ident.email, { method, surface: "app", source });
  return who;
}

/** New app session for a person: the redirect that sets its cookies (shared by the callback and password sign-in). */
async function sessionRedirect(env, url, principalId, next) {
  const sid = randomId("ses", 32), csrf = randomId("csrf", 18);
  await env.DB.prepare("INSERT INTO sessions (id_hash, principal_id, csrf, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(sid), principalId, csrf, nowMs() + SESSION_MS).run();
  const h = new Headers({ location: `${url.origin}/${next}`, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  h.append("set-cookie", `${TX_COOKIE}=; HttpOnly; SameSite=Lax; Path=/auth/; Max-Age=0${secure(url)}`);
  for (const c of sessionCookie(url, sid, SESSION_MS / 1e3)) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
}

/** A same-origin form post to an /auth/ route (Origin, or Sec-Fetch-Site when browsers send "Origin: null"). */
async function sameOriginForm(req, url) {
  const o = req.headers.get("origin"), sfs = req.headers.get("sec-fetch-site");
  if (!(o === url.origin || (sfs === "same-origin" && (o === null || o === "null" || o === url.origin))))
    throw new HttpError(403, "bad_origin", "Cross-origin requests are not allowed");
  if (Number(req.headers.get("content-length") ?? 0) > 4096) throw new HttpError(413, "too_large", "Request body too large");
  return new URLSearchParams(await req.text());
}

/**
 * POST /auth/password (same-origin form). Modes:
 *   signin  email, password -> app session.
 *   signup  email, password -> the upstream creates the user and emails a confirmation link, which returns through
 *           /auth/callback (bound to this browser, like a magic link) and signs in.
 *   reset   email -> the upstream emails a recovery link, also through /auth/callback, which then shows the
 *           "Set a new password" form (oauth/server.js setPasswordPage).
 *   set     handle, password -> saves the new password with the recovery session kept server-side, then signs in.
 * The answers to signup and reset are the same whether or not the address has an account.
 */
export async function passwordStart(req, env, url) {
  const choice = signinChoices(env).find((c) => c.password);
  if (!choice) throw new HttpError(404, "not_found", "Not found");
  const up = adapters(env).identity.upstream(env);
  const params = await sameOriginForm(req, url);
  const next = safeNext(params.get("next"));
  const source = parseSignupSource(params.get("src"));
  const mode = params.get("mode");
  if (!(mode === "signin" || (mode === "signup" && choice.signup) || ((mode === "reset" || mode === "set") && choice.reset)))
    return page(400, "Can't continue", "Choose sign in, create an account or reset your password.", url, { next });
  try {
    if (mode === "set") return await passwordSet(req, env, url, up, params);
    if (mode === "reset") {
      const email = String(params.get("email") ?? "").trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, "invalid_email", "That doesn't look like an email address, for example you@example.com.");
      await requireHuman(env, params.get("cf-turnstile-response"), req.headers.get("cf-connecting-ip"), url.hostname, email);
      await limitSigninStart(env, req, email);
      const tx = await emailTransaction(env, url, next, "recovery", { method: choice.id, source });
      await up.passwordResetStart({ email, redirectUri: `${url.origin}/auth/callback`, state: tx.state, verifier: tx.verifier });
      return tx.respond(`${url.origin}/auth/check-email?reset=1`);
    }
    const { email, password } = readCredentials(params, mode);
    await limitPassword(env, req, url.hostname, email, params.get("cf-turnstile-response"));
    if (mode === "signup") {
      // The tab waits for the confirmation (identity/signup-wait.js): the link in this browser, or the emailed code.
      const s = await startSignup(env, url, { email, password, callbackPath: "/auth/callback" });
      return await s.save({ host: "app", next, method: choice.id, source });
    }
    await checkPasswordHold(env, email);
    const ident = await up.passwordSignIn({ email, password });
    // Again after the grant: a hold placed while it ran (a confirmation replacing the password) wins.
    await checkPasswordHold(env, email);
    const who = await personFor(env, ident, choice.id, source);
    return await sessionRedirect(env, url, who.principalId, next);
  } catch (e) {
    if (e instanceof HttpError && (e.code === "signup_closed" || e.code === "no_account")) return page(403, "No account for this sign-in", e.message, url, { next });
    if (e instanceof HttpError && e.code === "email_unverified") return page(403, "Confirm your email first", "Open the confirmation link we sent when you created your account, then sign in.", url, { next });
    const f = passwordFailure(e);
    return page(f.status, f.title, f.msg, url, { next });
  }
}

/**
 * A sign-in transaction for a link sent by email (sign-up confirmation, password recovery): like a magic link's, bound to
 * this browser by the al_signin cookie, kept an hour because such emails can be opened later.
 */
async function emailTransaction(env, url, next, kind, { method = null, source = null } = {}) {
  const state = randomToken(32), bind = randomToken(32), verifier = randomToken(64), nonce = randomToken(32);
  await env.OAUTH_KV.put(`signin:${await sha256Hex(state)}`, JSON.stringify({ bind: await sha256Hex(bind), verifier, nonce, next, kind, method, source }), { expirationTtl: EMAIL_TX_TTL });
  return { state, verifier, respond: (location) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer",
    "set-cookie": `${TX_COOKIE}=${bind}; HttpOnly; SameSite=Lax; Path=/auth/; Max-Age=${EMAIL_TX_TTL}${secure(url)}` } }) };
}

/** Recovery link opened (from signinCallback): keep the recovery session server-side, show "Set a new password". */
async function recoveryLanded(env, url, up, tx) {
  const rec = await up.passwordRecoveryFinish({ url, verifier: tx.verifier });   // { ident, token }
  const handle = randomToken(32), bind = randomToken(32);
  await env.OAUTH_KV.put(`pwset:${await sha256Hex(handle)}`, JSON.stringify({ bind: await sha256Hex(bind), token: rec.token, ident: rec.ident, next: tx.next, method: tx.method ?? null, source: tx.source ?? null }), { expirationTtl: SET_TTL });
  const h = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
  h.append("set-cookie", `${TX_COOKIE}=${bind}; HttpOnly; SameSite=Lax; Path=/auth/; Max-Age=${SET_TTL}${secure(url)}`);
  return setPasswordPage({ handle, email: rec.ident.email, min: PASSWORD_MIN, headers: h });
}

async function passwordSet(req, env, url, up, params) {
  const handle = String(params.get("handle") ?? "");
  const key = /^[A-Za-z0-9_-]{20,100}$/.test(handle) ? `pwset:${await sha256Hex(handle)}` : null;
  const rec = key ? await env.OAUTH_KV.get(key, "json") : null;
  const bind = cookie(req, TX_COOKIE);
  if (!rec || !bind || await sha256Hex(bind) !== rec.bind)
    return page(400, "This reset link expired", "Ask for a new password reset email and open it in this browser.", url);
  const password = String(params.get("password") ?? "");
  const retry = (msg) => setPasswordPage({ handle, email: rec.ident.email, min: PASSWORD_MIN, error: msg, status: 400 });
  if (password.length < PASSWORD_MIN) return retry(`Use at least ${PASSWORD_MIN} characters.`);
  if (password.length > PASSWORD_MAX) return retry(`Use at most ${PASSWORD_MAX} characters.`);
  // Each attempt counts against the address, like a sign-in.
  await limitPasswordAddress(env, rec.ident.email);
  try { await up.passwordSet({ token: rec.token, password }); await releasePasswordSignIn(env, rec.ident.email); }
  catch (e) {
    // The upstream refused the password itself (too weak, found in a breach): fixable on the same form.
    if (e instanceof HttpError && e.code === "weak_password") return retry(e.message);
    throw e;
  }
  await env.OAUTH_KV.delete(key);
  const who = await personFor(env, rec.ident, rec.method ?? null, rec.source ?? null);
  // A new password ends every other browser session of this person (a lost device, a stolen cookie): sign-out only ends
  // the browser it's pressed in. Agent connections and API keys are separate; they're ended in Connections.
  await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL").bind(nowMs(), who.principalId).run();
  return sessionRedirect(env, url, who.principalId, rec.next);
}

/**
 * Rate limits for starting a sign-in (shared with the consent sign-in on the OAuth host): per IP, and per address for
 * email links. Throws HttpError 429.
 */
export async function limitSigninStart(env, req, email) {
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  // OAUTH_RATE_MULTIPLIER scales these like the other OAuth-host limits (tests and busy shared egress IPs).
  const mult = env.OAUTH_RATE_MULTIPLIER && /^\d{1,6}$/.test(env.OAUTH_RATE_MULTIPLIER) ? Number(env.OAUTH_RATE_MULTIPLIER) : 1;
  const n = (v, d) => (v && /^\d{1,6}$/.test(v) ? Number(v) : d) * mult;
  await rateLimit(env, "signin:" + ip, n(env.RATE_SIGNIN_PER_MIN, 20));
  if (email) {
    await rateLimit(env, "signinmail:" + ip, n(env.RATE_SIGNIN_EMAIL_PER_MIN, 5));
    await rateLimit(env, "signinmail:" + await sha256Hex(email), n(env.RATE_SIGNIN_EMAIL_PER_ADDRESS_PER_MIN, 2));
  }
}

/** Errors from the adapter's start(): a page the person can act on (never raw JSON). */
export function startFailure(e) {
  if (e instanceof HttpError && e.status === 429) return { status: 429, title: "Too many sign-in attempts", msg: "Wait a minute, then try again." };
  if (e instanceof HttpError && /^human_check|^turnstile/.test(e.code ?? "")) return { status: e.status, title: "Human check", msg: e.message };
  if (e instanceof HttpError && e.status < 500) return { status: e.status, title: "Can't start sign-in", msg: e.message };
  console.error("signin_start_failed", e?.code ?? e?.name ?? "error");
  return { status: 502, title: "Sign-in is unavailable", msg: "We couldn't reach the sign-in service. Try again in a minute." };
}

/** GET /auth/signin?choice=&next=  or  POST /auth/signin (form: choice, email, next; same-origin only). */
export async function signinStart(req, env, url) {
  if (!browserSignInEnabled(env)) throw new HttpError(404, "not_found", "Not found");
  const up = adapters(env).identity.upstream(env);
  let params = url.searchParams;
  if (req.method === "POST") {
    // A same-origin form post. With Referrer-Policy: no-referrer, browsers send "Origin: null" on form posts, so
    // Sec-Fetch-Site (set by the browser, not settable by pages) is the signal; a matching Origin also counts.
    params = await sameOriginForm(req, url);
  }
  const next = safeNext(params.get("next"));
  const source = parseSignupSource(params.get("src"));
  const choices = signinChoices(env);
  const choice = params.get("choice") ?? (choices.length === 1 ? choices[0].id : null);
  // The password choice signs in at POST /auth/password, never by redirect.
  const picked = choices.find((c) => c.id === choice && !c.password);
  if (choices.length && !picked) return page(400, "Choose how to sign in", "Pick one of the sign-in options.", url, { next });
  let email = null;
  if (picked?.email) {
    if (req.method !== "POST") return page(400, "Enter your email", "Enter your email address to get a sign-in link.", url, { next });
    email = String(params.get("email") ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) return page(400, "Check your email address", "That doesn't look like an email address, for example you@example.com.", url, { next });
  }
  let target;
  const state = randomToken(32), bind = randomToken(32), verifier = randomToken(64), nonce = randomToken(32);
  try {
    // Email links only: the human check runs before anything is counted, stored or sent.
    if (email) await requireHuman(env, params.get("cf-turnstile-response"), req.headers.get("cf-connecting-ip"), url.hostname, email);
    await limitSigninStart(env, req, email);
    await env.OAUTH_KV.put(`signin:${await sha256Hex(state)}`, JSON.stringify({ bind: await sha256Hex(bind), verifier, nonce, next, method: picked?.id ?? null, source, ...email ? { emailSha256: await sha256Hex(email) } : {} }), { expirationTtl: TX_TTL });
    target = await up.start({ redirectUri: `${url.origin}/auth/callback`, state, verifier, nonce, choice: picked?.id ?? null, email, mayCreateAccount: (e) => mayCreateAccount(env, e) });
  } catch (e) {
    const f = startFailure(e);
    return page(f.status, f.title, f.msg, url, { next });
  }
  // A same-origin path (e.g. the "check your email" page) or the provider's absolute URL.
  const location = target.startsWith("/") && !target.startsWith("//") ? url.origin + target : target;
  // SameSite=Lax: the provider's redirect back is a top-level GET from another site.
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer",
    "set-cookie": `${TX_COOKIE}=${bind}; HttpOnly; SameSite=Lax; Path=/auth/; Max-Age=${TX_TTL}${secure(url)}` } });
}

/** /auth/signup/* on the app host: the waiting sign-up tab, finishing with an app session. Null for other paths. */
export async function appSignupRoute(req, env, url) {
  if (!browserSignInEnabled(env) || !signinChoices(env).some((c) => c.password && c.signup)) return null;
  return signupRoute(req, env, url, "app", async (rec, ident) => {
    const who = await personFor(env, ident, rec.method ?? null, rec.source ?? null);
    const res = await sessionRedirect(env, url, who.principalId, safeNext(rec.next));
    res.headers.append("set-cookie", clearSignupCookie(url));
    return res;
  });
}

// Signed in to the app already when an assistant's connect page opens (oauth/server.js authorizeGet): the consent page
// on the OAuth host can't read the app's session cookie, so it sends the browser here once. A signed-in person gets a
// single-use code (2 minutes) bound to that consent's handle; either way the browser goes straight back to
// MCP_HOST/authorize/resume. The code only works in the browser holding the consent's own binding cookie, and the
// person still chooses what to share and clicks Connect.
const HOP_TTL = 120;

/** The person signed in to the app in this browser (a live, unrevoked session of a human), or null. Reads only. */
async function signedInPerson(req, env, url) {
  const sid = (url.protocol === "https:" ? cookie(req, "__Host-al_session") : null) ?? cookie(req, "al_session");
  if (!sid) return null;
  return await env.DB.prepare(`SELECT p.id, p.email FROM sessions s JOIN principals p ON p.id = s.principal_id
    WHERE s.id_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND p.kind = 'human'`).bind(await sha256Hex(sid), nowMs()).first();
}
export const consentHopKey = async (code) => `cxhop:${await sha256Hex(code)}`;
export async function consentSession(req, env, url) {
  const handle = url.searchParams.get("h") ?? "";
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(handle) || !env.MCP_HOST) return page(400, "Can't continue", "Start connecting again from the app.", url);
  const back = new URL(`${/^(127\.0\.0\.1|([a-z0-9-]+\.)?localhost)(:\d+)?$/.test(env.MCP_HOST) ? "http" : "https"}://${env.MCP_HOST}/authorize/resume`);
  back.searchParams.set("h", handle);
  // The app's session cookie is SameSite=Strict, and this request comes from a chain started on another site (the
  // assistant opened the consent page), so the browser leaves it out. One instant refresh from this page makes the
  // next request same-site, and then it's sent.
  if (url.searchParams.get("go") !== "1") {
    const again = `/auth/consent-session?h=${encodeURIComponent(handle)}&go=1`;
    return statusPage("Checking your sign-in\u2026", "One moment.", { icon: "check", headers: new Headers({ refresh: `0;url=${again}` }), actions: [{ href: again, label: "Continue" }] });
  }
  const hasSession = !!((url.protocol === "https:" ? cookie(req, "__Host-al_session") : null) ?? cookie(req, "al_session"));
  // Only for a live, unflagged reader consent (its record in the shared KV, written by authorizeGet); same budget as sign-in.
  const risk = hasSession ? await env.OAUTH_KV.get(`cxrisk:${await sha256Hex(handle)}`, "json") : null;
  if (hasSession && risk?.state === "clear" && risk.view) {
    // Over the limit: no code, so the connect page just shows its sign-in options.
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    const allowed = await rateLimit(env, "cxhop:" + ip, 30).then(() => true, () => false);
    const row = await signedInPerson(req, env, url);
    // Self-host providers that check every request (Access) never use this hop: browserSignIn is off there.
    if (allowed && row && browserSignInEnabled(env)) {
      const code = randomToken(32);
      await env.OAUTH_KV.put(await consentHopKey(code), JSON.stringify({ principal_id: row.id, email: row.email ?? null, h: await sha256Hex(handle) }), { expirationTtl: HOP_TTL });
      back.searchParams.set("c", code);
    }
  }
  return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

/** After an email link was requested (served on both hosts, so the consent sign-in can use it too). */
export function checkEmailPage(url) {
  if (url?.searchParams.get("reset") === "1")
    return statusPage("Check your email", "If there's an account for that address, we've sent a link to set a new password. Open it in this browser within an hour. Nothing arrived? Check your spam folder.", { icon: "check", actions: [{ href: "/", label: "Back to sign in" }] });
  if (url?.searchParams.get("signup") === "1")
    return statusPage("Confirm your email", "If you can create an account with that address, we've sent a link to confirm it. Open it in this browser to finish signing in. Already have an account? Go back and sign in instead, or reset your password.", { icon: "check" });
  return statusPage("Check your email", "We've sent a link to your email address. Open it in this browser within 10 minutes to sign in, or to confirm your address if you're new. Nothing arrived? Check your spam folder, or go back and request a new link.",
    { icon: "check" });
}

/** Provider error on return: cancelled vs an expired/used email link vs anything else. */
export function callbackError(url) {
  const err = url.searchParams.get("error") ?? "", code = url.searchParams.get("error_code") ?? "";
  console.log("signin_callback_error", (code || err).slice(0, 40));
  if (/otp_expired|expired|already|used/i.test(code + " " + (url.searchParams.get("error_description") ?? "")))
    return { title: "This sign-in link has expired", msg: "Sign-in links work once, for a short time (some email scanners open them first). Request a new link." };
  if (err === "access_denied" && !code) return { title: "Sign-in cancelled", msg: "Nothing changed. You can sign in again." };
  return { title: "Sign-in didn't complete", msg: "The sign-in service couldn't finish signing you in. Try again." };
}

/**
 * The same return URL loaded again after its sign-in claimed the transaction (an installed app capturing the provider's
 * redirect, back, reload): back to where that sign-in was going. The record (signin-done:<sha256(state)>, 10 minutes)
 * holds only that already-validated hash route; this response sets and clears no cookie and signs nobody in. Whoever
 * holds the used URL (its state is 32 random bytes, only in the person's own callback URL or email) learns that route
 * (it can be an invitation link, #/invite/<token>; accepting one still needs the invited address).
 * Each record carries the id of the attempt that wrote it, so a failed parallel attempt removes only its own record.
 */
const doneKey = async (state) => `signin-done:${await sha256Hex(state)}`;
const repeatRedirect = (url, done) => new Response(null, { status: 302,
  headers: { location: `${url.origin}/${safeNext(done.next)}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

export async function signinCallback(req, env, url) {
  if (!browserSignInEnabled(env)) throw new HttpError(404, "not_found", "Not found");
  const state = url.searchParams.get("state") ?? "";
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(state)) return page(400, "Sign-in didn't complete", "The sign-in link is incomplete. Start again.", url);
  // A sign-up confirmation link (identity/signup-wait.js) carries the waiting tab's id as its state.
  const landed = await signupLinkLanded(req, env, url, "/auth/callback");
  if (landed) return landed;
  const key = `signin:${await sha256Hex(state)}`, done = await doneKey(state);
  const tx = await env.OAUTH_KV.get(key, "json");
  const bind = cookie(req, TX_COOKIE);
  if (!tx || !bind || await sha256Hex(bind) !== tx.bind) {
    // A sign-in already claimed this state: its destination (this request can come with no cookies at all: the app
    // session cookie is SameSite=Strict and the provider's redirect is cross-site).
    const repeat = await env.OAUTH_KV.get(done, "json");
    if (repeat) return repeatRedirect(url, repeat);
    // No transaction for this browser: the link was used (a second tab, the email clicked again, a double click whose
    // first answer never arrived), expired, or belongs to another browser. A browser signed in to the app goes into the
    // app as itself: nothing is verified, spent or created, and the destination is fixed: the default route
    // #/, whose explicit fragment also stops a browser carrying over the callback URL's own fragment.
    // Reached only when the session cookie was sent: it's SameSite=Strict, so a click from webmail (cross-site) gets
    // the page below, whose link to the app root is same-site and lands a signed-in person in the app.
    if (await signedInPerson(req, env, url))
      return new Response(null, { status: 302, headers: { location: `${url.origin}/#/`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    return page(400, "This sign-in link can't be used here", "It may have been opened in a different browser, may have expired, or was already used. If you're already signed in, go to your library; if not, ask for a new link from the sign-in page.", url,
      { actions: [{ href: "/", label: "Go to Agent Library", primary: true }], keepSignin: true });
  }
  // KV is eventually consistent: a repeat load may still see the transaction (its delete not yet visible). Read before
  // this request writes its own record, so a record seen here means an earlier load claimed the transaction; that
  // load's provider code or token is spent, so a refusal below means "already signed in", not a failed sign-in.
  // Recovery links keep no record: "Set a new password" is never skipped.
  const recovery = tx.kind === "recovery";
  const earlier = recovery ? null : await env.OAUTH_KV.get(done, "json");
  await env.OAUTH_KV.delete(key);
  // An email link with a token hash instead of a code (identity/email-link.js), for the address it was asked for.
  const viaTokenHash = !recovery && tokenHashLink(env, url);
  if (!viaTokenHash && (url.searchParams.get("error") || !url.searchParams.get("code"))) {
    if (earlier) return repeatRedirect(url, earlier);
    const f = callbackError(url);
    return page(401, f.title, f.msg, url, { next: tx.next });
  }
  // Written before the upstream is asked, so a near-simultaneous second load sees it; removed again if this first
  // attempt fails, so a failed sign-in loaded again still gets the error page rather than the app.
  const attempt = randomToken(16);
  if (!recovery && !earlier) await env.OAUTH_KV.put(done, JSON.stringify({ next: safeNext(tx.next), attempt }), { expirationTtl: TX_TTL });
  // Best effort (KV has no compare-and-swap): remove the record only while it is still this attempt's, so a parallel
  // load that lost the race (its code already spent) doesn't take away the record of the one that signed in.
  const failed = async () => {
    if (recovery || earlier) return;
    const cur = await env.OAUTH_KV.get(done, "json");
    if (cur?.attempt === attempt) await env.OAUTH_KV.delete(done);
  };
  let ident, who;
  try {
    if (tx.kind === "recovery") return await recoveryLanded(env, url, adapters(env).identity.upstream(env), tx);
    ident = viaTokenHash ? await finishTokenHashLink(env, url, tx.emailSha256)
      : await adapters(env).identity.upstream(env).finish({ url, redirectUri: `${url.origin}/auth/callback`, verifier: tx.verifier, nonce: tx.nonce });
    await retryPasswordRotation(env, ident);
    who = await personFor(env, ident, tx.method ?? null, tx.source ?? null);
  } catch (e) {
    if (earlier && e instanceof HttpError && e.status < 500) return repeatRedirect(url, earlier);
    await failed();
    if (e instanceof HttpError && e.code === "password_not_set") return page(502, ALMOST_DONE.title, ALMOST_DONE.msg, url, { next: tx.next });
    if (e instanceof HttpError && e.status < 500) {
      console.log("browser_signin_refused", e.code);
      if (e.code === "signup_closed" || e.code === "no_account") return page(403, "No account for this sign-in", e.message, url, { actions: [{ href: "/", label: "Use a different account", primary: true }] });
      return page(e.status === 403 ? 403 : 401, "Can't sign you in", e.status === 403 ? e.message : "Your sign-in couldn't be verified. Start again.", url, { next: tx.next });
    }
    throw e;
  }
  let res;
  try { res = await sessionRedirect(env, url, who.principalId, tx.next); }
  catch (e) { await failed(); throw e; }
  // Signed in: if a parallel load that lost the race removed the record (it carried that load's id), write it back so
  // later loads of this URL still go to the destination. Usually the record is there and nothing is written. Best
  // effort (KV limits writes to one key to about one a second): a KV error must not lose the session this response sets.
  try { if (!await env.OAUTH_KV.get(done, "json")) await env.OAUTH_KV.put(done, JSON.stringify({ next: safeNext(tx.next), attempt }), { expirationTtl: TX_TTL }); }
  catch (e) { console.log("signin_done_rewrite_failed", e?.name ?? "error"); }
  return res;
}
