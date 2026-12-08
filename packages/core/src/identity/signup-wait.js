// Email + password sign-up that finishes in the tab where it started (docs/onboarding.md#one-tab-sign-up), on the app
// host (#/signup) and on the consent page (connecting an assistant). After "Create account" the tab waits on "Check
// your email" and continues by itself:
//   - the emailed link, opened in the same browser, confirms the address; the waiting tab notices (it polls
//     /auth/signup/status) and continues to /auth/signup/continue. The link's own tab offers to continue there instead.
//   - the emailed code (when the upstream implements passwordSignUpVerify), typed into the waiting tab, from any device.
//   - after confirming with the link on another device: the password again, in the waiting tab.
// A link opened in another browser never signs anyone in (someone could start a sign-up with another person's address);
// it only confirms the address. Every step needs this browser's binding cookie, so the wait id in the URL alone does
// nothing. The record (KV, an hour) keeps the PKCE verifier and, on the consent page, the approved authorization
// request, so a slow email doesn't run into the OAuth library's 10-minute consent transaction.
//
//   GET  /auth/signup/wait?t=         the waiting page (code box; a small same-origin script polls)
//   GET  /auth/signup/status?t=       {"done": true} once the link was opened in this browser
//   GET  /auth/signup/continue?t=     finish: app session (app host) or the consent grant page (OAuth host)
//   POST /auth/signup/code            t, code      -> finish
//   POST /auth/signup/password        t, password  -> finish (address confirmed elsewhere)
//   GET  /auth/signup-wait.js         the polling script
import { adapters } from "../adapters.js";
import { cxErr, cxPage, cxShell, esc, statusPage } from "../oauth/server.js";
import { HttpError, sha256Hex } from "../util.js";
import { mayCreateAccount } from "./accounts.js";
import { randomToken } from "./jwt.js";
import { limitPasswordAddress, passwordFailure } from "./password.js";

const TTL = 3600;
const key = async (t) => `sgn:${await sha256Hex(t)}`;
const validT = (t) => typeof t === "string" && /^[A-Za-z0-9_-]{20,100}$/.test(t);
const cookieName = (url) => url.protocol === "https:" ? "__Host-al_signup" : "al_signup";
function readCookie(req, name) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
const bindCookie = (url, v, maxAge) => `${cookieName(url)}=${v}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${url.protocol === "https:" ? "; Secure" : ""}`;

/** Whether the upstream can check the emailed code (then the waiting page has a code box). */
export const signupCodeSupported = (env) => typeof adapters(env).identity.upstream(env)?.passwordSignUpVerify === "function";

/**
 * Start: the upstream creates the user and emails the link (back to this host's callback with state = the wait id) and
 * the code. Returns { t, verifier, save(extra) }; save stores the record and answers with the redirect to the waiting
 * page and the binding cookie. Split so the consent page can approve its consent between the two.
 */
export async function startSignup(env, url, { email, password, callbackPath }) {
  const up = adapters(env).identity.upstream(env);
  const t = randomToken(32), verifier = randomToken(64);
  await up.passwordSignUp({ email, password, redirectUri: `${url.origin}${callbackPath}`, state: t, verifier, mayCreateAccount: (e) => mayCreateAccount(env, e) });
  return {
    t,
    async save(extra) {
      const bind = randomToken(32);
      await env.OAUTH_KV.put(await key(t), JSON.stringify({ bind: await sha256Hex(bind), verifier, email, status: "pending", ...extra }), { expirationTtl: TTL });
      return new Response(null, { status: 302, headers: { location: `${url.origin}/auth/signup/wait?t=${t}`, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": bindCookie(url, bind, TTL) } });
    }
  };
}

/** The record for this wait id, only in the browser that started it (else null). */
async function bound(req, env, url, t) {
  if (!validT(t)) return null;
  const rec = await env.OAUTH_KV.get(await key(t), "json");
  const b = readCookie(req, cookieName(url));
  if (!rec || !b || await sha256Hex(b) !== rec.bind) return null;
  return rec;
}

/** The callback for a sign-up link, when its state is a wait id (else null: not ours). */
export async function signupLinkLanded(req, env, url, callbackPath) {
  const t = url.searchParams.get("state") ?? "";
  if (!validT(t)) return null;
  const k = await key(t);
  const rec = await env.OAUTH_KV.get(k, "json");
  if (!rec) return null;
  const b = readCookie(req, cookieName(url));
  const here = !!b && await sha256Hex(b) === rec.bind;
  if (!here) {
    // Another browser or device: the address is confirmed (the upstream did that before redirecting), nobody is signed in.
    return statusPage("Email confirmed", "Go back to where you started: that page continues with the code from the email, or with your password.", { icon: "check" });
  }
  if (url.searchParams.get("error") || !url.searchParams.get("code"))
    return statusPage("This link didn't work", "Use the code from the email on the page where you signed up, or sign in with your password.", { status: 400 });
  if (rec.status !== "confirmed") {
    let ident;
    try { ident = await adapters(env).identity.upstream(env).finish({ url, redirectUri: `${url.origin}${callbackPath}`, verifier: rec.verifier, nonce: null }); }
    catch (e) {
      if (e instanceof HttpError && e.status < 500) return statusPage("This link didn't work", "Use the code from the email on the page where you signed up, or sign in with your password.", { status: 400 });
      throw e;
    }
    await env.OAUTH_KV.put(k, JSON.stringify({ ...rec, status: "confirmed", ident }), { expirationTtl: TTL });
  }
  return statusPage("Email confirmed", "Your other tab continues by itself. You can close this one.", { icon: "check", actions: [{ href: `/auth/signup/continue?t=${t}`, label: "Continue here instead" }] });
}

function waitPage(url, t, rec, { error = "", status = 200 } = {}) {
  const code = rec.code !== false;
  const body = `<div class="state on"><span class="big" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v12H4zM4 7l8 6 8-6"/></svg></span><h1>Check your email</h1>
<p class="lede">We sent ${code ? "a link and a code" : "a link"} to <strong>${esc(rec.email)}</strong>. Open the link in this browser and this page continues by itself${code ? ", or enter the code here" : ""}.</p></div>
${cxErr(error)}
${code ? `<form method="post" action="/auth/signup/code" class="cx-signin"><input type="hidden" name="t" value="${esc(t)}"><div class="fld"><label class="fine" for="cx-code">Code from the email</label><input id="cx-code" name="code" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,12}" maxlength="14" title="The digits from the email"></div><button class="primary">Continue</button></form>` : ""}
<details class="cx-alt"><summary>Opened the link on another device?</summary><form method="post" action="/auth/signup/password" class="cx-signin"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="email" value="${esc(rec.email)}" autocomplete="username"><div class="fld"><label class="fine" for="cx-pw">Your password</label><input id="cx-pw" name="password" type="password" required maxlength="128" autocomplete="current-password"></div><button>Continue with your password</button></form></details>
<p class="fine cx-wait" data-wait-status="/auth/signup/status?t=${esc(t)}" data-wait-continue="/auth/signup/continue?t=${esc(t)}">Nothing arrived? Check your spam folder. The link and code work for an hour.</p>
<script src="/auth/signup-wait.js"></script>`;
  return cxPage("Check your email", cxShell(body, false), new Headers({ "cache-control": "no-store" }), status, [], { script: true });
}

const WAIT_JS = `(function () {
  var el = document.querySelector("[data-wait-status]"); if (!el || !window.fetch) return;
  var status = el.getAttribute("data-wait-status"), next = el.getAttribute("data-wait-continue"), until = Date.now() + 60 * 60 * 1000;
  function tick() {
    if (Date.now() > until) return;
    fetch(status, { credentials: "same-origin", cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (j && j.done) location.replace(next); else setTimeout(tick, 3000);
    }, function () { setTimeout(tick, 6000); });
  }
  setTimeout(tick, 3000);
})();
`;

/**
 * The /auth/signup/* routes on either host. finish(rec, ident) answers once the person is known (the record is already
 * deleted). Returns null for paths that aren't these.
 */
export async function signupRoute(req, env, url, finish) {
  const p = url.pathname, m = req.method;
  if (p === "/auth/signup-wait.js" && m === "GET")
    return new Response(WAIT_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
  if (!p.startsWith("/auth/signup/")) return null;
  const expired = () => statusPage("This sign-up page expired", "Sign in with your email and password, or start again.", { status: 400 });
  const take = async (t) => { await env.OAUTH_KV.delete(await key(t)); };
  if (m === "GET") {
    const t = url.searchParams.get("t") ?? "";
    const rec = await bound(req, env, url, t);
    if (p === "/auth/signup/status") return new Response(JSON.stringify({ done: rec?.status === "confirmed" }), { status: rec ? 200 : 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    if (!rec) return expired();
    if (p === "/auth/signup/wait") return waitPage(url, t, { ...rec, code: signupCodeSupported(env) });
    if (p === "/auth/signup/continue") {
      if (rec.status !== "confirmed") return waitPage(url, t, { ...rec, code: signupCodeSupported(env) }, { error: "Your email isn't confirmed yet. Open the link in the email, or enter the code.", status: 400 });
      await take(t);
      return finish(rec, rec.ident);
    }
    return null;
  }
  if (m !== "POST") return null;
  // Same-origin form posts only (the pages send no referrer, so browsers say "Origin: null"; Sec-Fetch-Site can't be faked by a page).
  const o = req.headers.get("origin"), sfs = req.headers.get("sec-fetch-site");
  // Answered here (not thrown) so both hosts give the same plain refusal.
  if (!(o === url.origin || (sfs === "same-origin" && (o === null || o === "null")))) return statusPage("Can't continue", "This form has to be sent from its own page.", { status: 403 });
  if (Number(req.headers.get("content-length") ?? 0) > 4096) return statusPage("Can't continue", "That was too much to send.", { status: 413 });
  const form = new URLSearchParams(await req.text());
  const t = String(form.get("t") ?? "");
  const rec = await bound(req, env, url, t);
  if (!rec) return expired();
  const again = (msg, status = 400) => waitPage(url, t, { ...rec, code: signupCodeSupported(env) }, { error: msg, status });
  const up = adapters(env).identity.upstream(env);
  let ident;
  try {
    if (p === "/auth/signup/code") {
      if (!signupCodeSupported(env)) return null;
      const code = String(form.get("code") ?? "").replace(/\s+/g, "");
      if (!/^\d{6,12}$/.test(code)) return again("Enter the digits from the email.");
      // Each try counts against the address, like a password attempt (D1, atomic).
      await limitPasswordAddress(env, rec.email);
      ident = await up.passwordSignUpVerify({ email: rec.email, token: code });
    } else if (p === "/auth/signup/password") {
      const password = String(form.get("password") ?? "");
      if (!password || password.length > 128) return again("Enter your password.");
      await limitPasswordAddress(env, rec.email);
      ident = await up.passwordSignIn({ email: rec.email, password });
    } else return null;
  } catch (e) {
    if (e instanceof HttpError && e.code === "invalid_code") return again(e.message);
    if (e instanceof HttpError && e.code === "email_unverified") return again("Your email isn't confirmed yet. Open the link in the email first.");
    const f = passwordFailure(e);
    return again(f.msg, f.status);
  }
  await take(t);
  return finish(rec, ident);
}

/** Clears the binding cookie (on the response that finishes). */
export const clearSignupCookie = (url) => bindCookie(url, "", 0);
