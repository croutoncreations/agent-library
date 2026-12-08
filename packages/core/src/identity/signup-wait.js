// Email + password sign-up that finishes in the tab where it started (docs/onboarding.md#one-tab-sign-up), on the app
// host (#/signup) and on the consent page (connecting an assistant). After "Create account" the tab waits on "Check
// your email" and continues by itself:
//   - the emailed link, opened in the same browser, confirms the address; the waiting tab notices (it polls
//     /auth/signup/status) and continues to /auth/signup/continue. The link's own tab offers to continue there instead.
//   - the emailed code (when the upstream implements passwordSignUpVerify), typed into the waiting tab, from any device.
// A link opened in another browser confirms nothing and signs nobody in: someone could start a sign-up with another
// person's address, and mail scanners open links. With an upstream that implements passwordSignUpConfirm, the link
// comes to our callback first (?token_hash=, see the hosted email template) and the address is confirmed only here, in
// the browser holding the binding cookie. Every step needs that cookie, so the wait id in the URL alone does nothing.
// The record (KV, an hour from the start, never extended) keeps the PKCE verifier and, on the consent page, the
// approved authorization request, so a slow email doesn't run into the OAuth library's 10-minute consent transaction.
//
//   GET  /auth/signup/wait?t=         the waiting page (code box; a small same-origin script polls)
//   GET  /auth/signup/status?t=       {"done": true} once the link was opened in this browser
//   GET  /auth/signup/continue?t=     finish: app session (app host) or the consent grant page (OAuth host)
//   POST /auth/signup/code            t, code      -> finish (a sign-up allows CODE_TRIES wrong codes)
//   GET  /auth/signup-wait.js         the polling script
import { adapters, keepRunning } from "../adapters.js";
import { cxErr, cxPage, cxShell, esc, statusPage } from "../oauth/server.js";
import { HttpError, sha256Hex } from "../util.js";
import { mayCreateAccount } from "./accounts.js";
import { randomToken } from "./jwt.js";
import { holdPasswordAttempt, holdPasswordSignIn, limitPasswordAddress, passwordFailure, releasePasswordAttempt, releasePasswordSignIn } from "./password.js";

const TTL = 3600, CODE_TRIES = 5;
const te = new TextEncoder();
// The sign-up password waits in the record encrypted under a key only the starting browser holds (derived from its
// binding cookie; the record keeps only that cookie's hash), so the record alone reveals nothing.
async function pwKey(bind) {
  const raw = await crypto.subtle.digest("SHA-256", te.encode("agent-library signup password\0" + bind));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sealPassword(bind, password) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await pwKey(bind), te.encode(password)));
  return `${b64(iv)}.${b64(ct)}`;
}
async function openPassword(bind, sealed) {
  try {
    const [iv, ct] = String(sealed ?? "").split(".");
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await pwKey(bind), unb64(ct)));
  } catch { return null; }
}
// KV keeps a record until its original deadline (an update never extends it).
const putRec = async (env, k, rec) => env.OAUTH_KV.put(k, JSON.stringify(rec), { expiration: Math.max(rec.exp ?? Math.floor(Date.now() / 1000) + TTL, Math.floor(Date.now() / 1000) + 60) });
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

/** Digits in the emailed code: SIGNUP_CODE_LENGTH (6-10, default 6), the upstream's setting (hosted: Supabase's Email OTP length). */
export const signupCodeLength = (env) => { const n = Number(env.SIGNUP_CODE_LENGTH); return Number.isInteger(n) && n >= 6 && n <= 10 ? n : 6; };
// The waiting tab says it's open (status polls); the link's tab then closes itself instead of finishing there. A key of
// its own (never the record), so a poll can't overwrite a confirmation written at the same moment.
const seenKey = async (t) => `sgnseen:${await sha256Hex(t)}`;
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
      await putRec(env, await key(t), { bind: await sha256Hex(bind), pw: await sealPassword(bind, password), verifier, email, status: "pending", tries: 0, exp: Math.floor(Date.now() / 1000) + TTL, ...extra });
      return new Response(null, { status: 302, headers: { location: `${url.origin}/auth/signup/wait?t=${t}`, "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": bindCookie(url, bind, TTL) } });
    }
  };
}

/**
 * Confirming and setting the password are two upstream requests. Password sign-in for the address is held while they
 * run (this attempt's own hold, which only this attempt lifts). When the password was set for this sign-up's address,
 * the address's lasting hold from an earlier failed attempt is lifted too: the password is now the person's. When the
 * address got confirmed but the password couldn't be set (password_not_set), the lasting hold goes on (a reset, or a
 * later replacement of the password, clears it). Any other outcome (wrong code, spent link, another sign-up's token) lifts only this attempt's hold, so bad
 * codes can neither lock anyone out nor lift an existing hold.
 * The whole sequence runs under waitUntil, so a closed tab or dropped connection can't stop it between confirming and
 * setting the password (which would leave the address confirmed with an earlier password and no hold).
 * email: the address, or { sha256 } of it (the email link's sign-in transaction keeps only the hash).
 */
export function heldWhile(env, email, confirm, { liftOnSuccess = true } = {}) {
  return keepRunning(env, (async () => {
    const mine = await holdPasswordAttempt(env, email);
    let settled = false;
    try {
      const ident = await confirm();
      // Only a confirmation of this sign-up's own address may lift the address's hold.
      const same = typeof email === "object" ? !!ident?.email && await sha256Hex(ident.email) === email.sha256 : ident?.email === email;
      if (!ident?.emailVerified || !same) throw new HttpError(400, "invalid_code", "That code didn't work. Check the digits, or open the link in the email.");
      // liftOnSuccess false: a sign-in that may not have replaced the password (a magic link for a user confirmed
      // earlier) keeps any lasting hold; retryPasswordRotation decides about it afterwards.
      if (liftOnSuccess) await releasePasswordSignIn(env, email);
      settled = true;
      return ident;
    } catch (e) {
      if (e instanceof HttpError && e.code === "password_not_set") await holdStuck(env, email, e.confirmedEmail);
      settled = true;
      throw e;
    } finally {
      // The attempt's hold goes only once the outcome is recorded (if recording the lasting hold failed, it stays
      // until it expires rather than leaving the address open).
      if (settled) await releasePasswordAttempt(env, mine);
    }
  })());
}

/**
 * The lasting hold after password_not_set, only ever on an address this request verified. confirmedEmail (from the
 * error; hosted: the /verify response's user) is the address the upstream actually confirmed: it alone is held, even
 * when it differs from the attempt's address, which may be whatever someone typed (an email link asked for another
 * person's address and opened with a token of one's own must not lock that person out, nor later replace their real
 * password through retryPasswordRotation). confirmedEmail null (or any non-address value): the upstream verified a
 * token but can't name the address, so nothing is held (never the typed one). Only an upstream that never says
 * (confirmedEmail absent, undefined) gets the attempt's address held instead. Never shown. (Carried as a property of
 * its own, not HttpError's `extra`, which error responses include.)
 */
export async function holdStuck(env, email, confirmedEmail) {
  if (confirmedEmail === undefined) return holdPasswordSignIn(env, email);
  if (typeof confirmedEmail === "string" && confirmedEmail) await holdPasswordSignIn(env, confirmedEmail.toLowerCase());
}

/** The record for this wait id, only in the browser that started it and on the host that started it (else null). */
async function bound(req, env, url, t, host) {
  if (!validT(t)) return null;
  const rec = await env.OAUTH_KV.get(await key(t), "json");
  const b = readCookie(req, cookieName(url));
  if (!rec || !b || await sha256Hex(b) !== rec.bind || rec.host !== host) return null;
  return { rec, b };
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
  const failed = () => statusPage("This link didn't work", "Enter the code from the email on the page where you signed up, or start again.", { status: 400 });
  // Another browser or device: nothing is confirmed and nobody is signed in.
  if (!here) return statusPage("Open this link where you signed up", "Nothing was confirmed here. Open the link in the browser where you created the account, or enter the code from the email on that page.", { status: 400 });
  if (url.searchParams.get("error")) return failed();
  if (rec.status !== "confirmed") {
    const up = adapters(env).identity.upstream(env);
    const tokenHash = url.searchParams.get("token_hash");
    const confirmHere = typeof up.passwordSignUpConfirm === "function";
    let ident;
    try {
      if (tokenHash && confirmHere) {
        // Our link: the address is confirmed now, by us, in this browser, and the password typed here is set again
        // (an earlier unconfirmed sign-up for this address, by anyone, may have left another password on the user).
        const password = await openPassword(b, rec.pw);
        if (!password) return failed();
        ident = await heldWhile(env, rec.email, () => up.passwordSignUpConfirm({ tokenHash, password, email: rec.email }));
      } else if (url.searchParams.get("code") && !confirmHere) {
        // Upstreams that confirm on their own page first, then come back with a PKCE code.
        ident = await up.finish({ url, redirectUri: `${url.origin}${callbackPath}`, verifier: rec.verifier, nonce: null });
      } else {
        // A link in the upstream's default form when this one confirms here: the email template is out of date.
        if (url.searchParams.get("code")) console.error("signup_link_wrong_template");
        return failed();
      }
      if (!ident?.emailVerified || ident.email !== rec.email) return failed();
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) {
        // A wrong or spent token counts like a wrong code (re-read: a parallel open may have finished meanwhile).
        const now = await env.OAUTH_KV.get(k, "json");
        if (now?.status === "pending") {
          const tries = (now.tries ?? 0) + 1;
          if (tries >= CODE_TRIES) await env.OAUTH_KV.delete(k); else await putRec(env, k, { ...now, tries });
        }
        return failed();
      }
      // Confirmed upstream but the password couldn't be set: password sign-in for the address stays held (a reset
      // clears it), so an earlier sign-up's password can't be used.
      if (e instanceof HttpError && e.code === "password_not_set") return statusPage("Almost done", "Your email is confirmed, but we couldn't finish setting your password. Use Forgot password? on the sign-in page to set it.", { status: 502 });
      throw e;
    }
    const { pw: _pw, ...kept } = rec;
    await putRec(env, k, { ...kept, status: "confirmed", ident });
  }
  // The waiting tab polled in the last half minute: it carries on, and this tab closes itself. Otherwise (closed,
  // asleep) continue here.
  const seen = Number(await env.OAUTH_KV.get(await seenKey(t)) ?? 0);
  if (Date.now() - seen > 30000) return new Response(null, { status: 302, headers: { location: `${url.origin}/auth/signup/continue?t=${t}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  const body = `<div class="state on"><span class="big" aria-hidden="true">${CHECK_SVG}</span><h1>Email confirmed</h1>
<p class="lede" id="cx-done-msg" data-close="1">You're all set. Your other tab is continuing, and this one will close itself.</p></div>
<p class="cx-center"><a class="btnlink" href="/auth/signup/continue?t=${esc(t)}">Continue in this tab instead</a></p>
<script src="/auth/signup-wait.js"></script>`;
  return cxPage("Email confirmed", cxShell(body, false), new Headers({ "cache-control": "no-store" }), 200, [], { script: true });
}
const CHECK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function waitPage(url, t, rec, { error = "", status = 200, len = 6 } = {}) {
  const code = rec.code !== false;
  // The code is for reading the email on another device: it shows after a few seconds (the script), straight away
  // after a wrong code or without script. One box per digit; the script moves along and sends the last one.
  const boxes = Array.from({ length: len }, (_, i) => `<input class="cx-digit" name="d${i}"${i === 0 ? ' id="cx-code"' : ""} inputmode="numeric" pattern="[0-9]" maxlength="1" autocomplete="${i === 0 ? "one-time-code" : "off"}" aria-label="Digit ${i + 1} of ${len}" required>`).join("");
  const body = `<div class="state on"><span class="big" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16v12H4zM4 7l8 6 8-6"/></svg></span><h1>Check your email</h1>
<p class="lede">We sent a link to <strong>${esc(rec.email)}</strong>. Open it in this browser and this page continues by itself.</p></div>
${cxErr(error)}
${code ? `<section class="cx-codebox" id="cx-codebox"${error ? ' data-open="1"' : ""}><p class="cx-codehint">Opened the email on another device? Enter the code from it here.</p>
<form method="post" action="/auth/signup/code" class="cx-codeform"><input type="hidden" name="t" value="${esc(t)}"><div class="cx-digits" role="group" aria-label="Code from the email">${boxes}</div><button class="primary">Continue</button></form></section>` : ""}
<p class="fine cx-wait" data-wait-status="/auth/signup/status?t=${esc(t)}" data-wait-continue="/auth/signup/continue?t=${esc(t)}">Nothing arrived? Check your spam folder. The link${code ? " and code work" : " works"} for an hour.</p>
<script src="/auth/signup-wait.js"></script>`;
  return cxPage("Check your email", cxShell(body, false), new Headers({ "cache-control": "no-store" }), status, [], { script: true });
}

const WAIT_JS = `(function () {
  // "Email confirmed" in the link's tab: close it (browsers allow that for a tab a mail app opened); if it stays open,
  // say so instead.
  var done = document.getElementById("cx-done-msg");
  if (done) {
    setTimeout(function () { window.close(); setTimeout(function () { done.textContent = "You're all set. Your other tab is continuing; you can close this one."; }, 400); }, 2500);
    return;
  }
  // The code boxes: hidden at first (the link in this browser is the usual way), shown after 3 seconds.
  var box = document.getElementById("cx-codebox");
  if (box && !box.hasAttribute("data-open")) { box.hidden = true; setTimeout(function () { box.hidden = false; box.classList.add("in"); }, 3000); }
  var digits = [].slice.call(document.querySelectorAll(".cx-digit")), form = box && box.querySelector("form");
  function fill(from, text) {
    var chars = String(text).replace(/\\D/g, "").split("");
    for (var i = from; i < digits.length && chars.length; i++) digits[i].value = chars.shift();
    var next = digits.find(function (d) { return !d.value; });
    if (next) next.focus(); else { digits[digits.length - 1].focus(); if (form && !form.dataset.sent) { form.dataset.sent = "1"; form.requestSubmit ? form.requestSubmit() : form.submit(); } }
  }
  digits.forEach(function (d, i) {
    d.addEventListener("input", function () { var v = d.value; d.value = ""; if (v) fill(i, v); });
    d.addEventListener("keydown", function (e) {
      if (e.key === "Backspace" && !d.value && i > 0) { digits[i - 1].value = ""; digits[i - 1].focus(); e.preventDefault(); }
      else if (e.key === "ArrowLeft" && i > 0) digits[i - 1].focus();
      else if (e.key === "ArrowRight" && i < digits.length - 1) digits[i + 1].focus();
    });
    d.addEventListener("paste", function (e) { var v = (e.clipboardData || window.clipboardData).getData("text"); if (v) { e.preventDefault(); fill(i, v); } });
    d.addEventListener("focus", function () { d.select(); });
  });
  if (form) form.addEventListener("submit", function () { form.dataset.sent = "1"; });
  // Polling for the link opened in this browser.
  var el = document.querySelector("[data-wait-status]"); if (!el || !window.fetch) return;
  var status = el.getAttribute("data-wait-status"), next = el.getAttribute("data-wait-continue"), until = Date.now() + 60 * 60 * 1000;
  function tick() {
    if (Date.now() > until) return;
    fetch(status, { credentials: "same-origin", cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      if (j && j.done) location.replace(next); else setTimeout(tick, 3000);
    }, function () { setTimeout(tick, 6000); });
  }
  setTimeout(tick, 1500);
})();
`;

/**
 * The /auth/signup/* routes on either host. finish(rec, ident) answers once the person is known (the record is already
 * deleted). Returns null for paths that aren't these.
 */
export async function signupRoute(req, env, url, host, finish) {
  const p = url.pathname, m = req.method;
  if (p === "/auth/signup-wait.js" && m === "GET")
    return new Response(WAIT_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
  if (!p.startsWith("/auth/signup/")) return null;
  const expired = () => statusPage("This sign-up page expired", "Sign in with your email and password, or start again.", { status: 400 });
  const take = async (t) => { await env.OAUTH_KV.delete(await key(t)); };
  if (m === "GET") {
    const t = url.searchParams.get("t") ?? "";
    const rec = (await bound(req, env, url, t, host))?.rec;
    // The waiting tab is open (served or polling): the link's tab then hands over to it instead of finishing itself.
    if ((p === "/auth/signup/status" || p === "/auth/signup/wait") && rec) {
      const sk = await seenKey(t), last = Number(await env.OAUTH_KV.get(sk) ?? 0);
      if (Date.now() - last > 15000) await env.OAUTH_KV.put(sk, String(Date.now()), { expirationTtl: 120 });
    }
    if (p === "/auth/signup/status") return new Response(JSON.stringify({ done: rec?.status === "confirmed" }), { status: rec ? 200 : 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    if (!rec) return expired();
    if (p === "/auth/signup/wait") return waitPage(url, t, { ...rec, code: signupCodeSupported(env) }, { len: signupCodeLength(env) });
    if (p === "/auth/signup/continue") {
      if (rec.status !== "confirmed") return waitPage(url, t, { ...rec, code: signupCodeSupported(env) }, { error: "Your email isn't confirmed yet. Open the link in the email, or enter the code.", status: 400, len: signupCodeLength(env) });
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
  const got = await bound(req, env, url, t, host);
  if (!got) return expired();
  const { rec, b } = got;
  const again = (msg, status = 400) => waitPage(url, t, { ...rec, code: signupCodeSupported(env) }, { error: msg, status, len: signupCodeLength(env) });
  const up = adapters(env).identity.upstream(env);
  if (p !== "/auth/signup/code" || !signupCodeSupported(env)) return null;
  const len = signupCodeLength(env);
  const code = (form.has("code") ? String(form.get("code")) : Array.from({ length: len }, (_, i) => String(form.get(`d${i}`) ?? "")).join("")).replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${len}}$`).test(code)) return again(`Enter the ${len} digits from the email.`);
  let ident;
  try {
    // Each try counts against the address, like a password attempt (D1, atomic), and against this sign-up: after
    // CODE_TRIES wrong codes it's gone, so guessing can't go on for the whole hour.
    await limitPasswordAddress(env, rec.email);
    // As with the link: the password typed in this browser is set again once the address is confirmed.
    const password = await openPassword(b, rec.pw);
    if (!password) return expired();
    ident = await heldWhile(env, rec.email, () => up.passwordSignUpVerify({ email: rec.email, token: code, password }));
    if (!ident?.emailVerified || ident.email !== rec.email) throw new HttpError(400, "invalid_code", "That code didn't work. Check the digits, or open the link in the email.");
  } catch (e) {
    if (e instanceof HttpError && e.code === "invalid_code") {
      const tries = (rec.tries ?? 0) + 1;
      if (tries >= CODE_TRIES) {
        await take(t);
        return statusPage("Too many wrong codes", "This sign-up was stopped. Open the link in the email in this browser, or start again.", { status: 400 });
      }
      await putRec(env, await key(t), { ...rec, tries });
      return again(e.message);
    }
    if (e instanceof HttpError && e.code === "password_not_set") { await take(t); return statusPage("Almost done", "Your email is confirmed, but we couldn't finish setting your password. Use Forgot password? on the sign-in page to set it.", { status: 502 }); }
    const f = passwordFailure(e);
    return again(f.msg, f.status);
  }
  await take(t);
  return finish(rec, ident);
}

/** Clears the binding cookie (on the response that finishes). */
export const clearSignupCookie = (url) => bindCookie(url, "", 0);
