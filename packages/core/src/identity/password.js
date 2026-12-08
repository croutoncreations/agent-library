// Email + password sign-in, for identity adapters whose upstream offers it (hosted: Supabase). Off unless the upstream's
// choices() include one with { password: true } and it implements passwordSignIn (and, for new accounts,
// passwordSignUp). Core never sees, stores or logs a password beyond passing it to the upstream in the same request.
//
//   POST /auth/password  (app host; same-origin form: mode=signin|signup, email, password, next, cf-turnstile-response)
//     signin -> the upstream verifies the password and returns a verified identity -> accounts.js -> app session
//     signup -> the upstream creates the user and emails a confirmation link (the same email-link callback as magic
//               links) -> "check your email". The answer is the same whether or not the address already has an account.
//   The consent page on the OAuth host posts step=password with the same fields (oauth/server.js).
//
// Abuse limits: per IP (shared with other sign-in starts), per address (failed and successful attempts alike, so
// guessing one account's password is slow from any number of IPs), and the installation's human check (Turnstile) on
// every password request when it is on. Messages never say whether an address has an account.
import { rateLimit } from "../auth.js";
import { HttpError, randomId, sha256Hex } from "../util.js";
import { requireHuman } from "./turnstile.js";

export const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{2,}$/;

/** Minimum length checked here first (the upstream enforces its own policy too). */
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

const mult = (env) => env.OAUTH_RATE_MULTIPLIER && /^\d{1,6}$/.test(env.OAUTH_RATE_MULTIPLIER) ? Number(env.OAUTH_RATE_MULTIPLIER) : 1;
const n = (env, v, d) => (v && /^\d{1,6}$/.test(v) ? Number(v) : d) * mult(env);

/** Validate the form's email and password (shape only). Throws HttpError 400 with a message the person can act on. */
export function readCredentials(params, mode) {
  const email = String(params.get("email") ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, "invalid_email", "That doesn't look like an email address, for example you@example.com.");
  const password = String(params.get("password") ?? "");
  if (!password) throw new HttpError(400, "password_required", "Enter your password.");
  if (password.length > PASSWORD_MAX) throw new HttpError(400, "password_too_long", `Use at most ${PASSWORD_MAX} characters.`);
  if (mode === "signup" && password.length < PASSWORD_MIN) throw new HttpError(400, "password_too_short", `Use at least ${PASSWORD_MIN} characters.`);
  return { email, password };
}

/**
 * Human check and rate limits for one password request. Per IP: the shared sign-in start budget plus a password
 * budget per minute. Per address: RATE_PASSWORD_PER_ADDRESS_PER_HOUR (default 10) attempts per clock hour.
 */
export async function limitPassword(env, req, hostname, email, token) {
  await requireHuman(env, token, req.headers.get("cf-connecting-ip"), hostname, email);
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  await rateLimit(env, "signin:" + ip, n(env, env.RATE_SIGNIN_PER_MIN, 20));
  await rateLimit(env, "signinpw:" + ip, n(env, env.RATE_PASSWORD_PER_MIN, 10));
  await limitPasswordAddress(env, email);
}

/**
 * Per address, per clock hour (failed and successful attempts alike). rate_counters.win is a minute number and only
 * past windows are cleaned up, so the window is the minute this hour ends (as the hosted daily email caps do). 429.
 */
export async function limitPasswordAddress(env, email) {
  const hourEnd = (Math.floor(Date.now() / 36e5) + 1) * 60;
  const count = await env.DB.prepare("INSERT INTO rate_counters (k, win, n) VALUES (?, ?, 1) ON CONFLICT (k, win) DO UPDATE SET n = n + 1 RETURNING n")
    .bind(`signinpw:${await sha256Hex(String(email ?? ""))}`, hourEnd).first("n");
  if ((count ?? 0) > n(env, env.RATE_PASSWORD_PER_ADDRESS_PER_HOUR, 10))
    throw new HttpError(429, "rate_limited", "Too many attempts for this address; try again later");
}

// Password sign-in held for an address while a sign-up confirmation sets the confirming browser's password
// (identity/signup-wait.js): confirming and setting the password are two upstream requests, and in between (or if the
// second fails) an earlier unconfirmed sign-up's password could still be on the user. Kept in rate_counters with the
// minute the hold ends as its window (cleanup only removes past windows), so no new table. Two kinds:
//  - per attempt (`pwhold:<sha>:<nonce>`, 2 minutes): while one confirmation runs; only that attempt releases it, so
//    another sign-up's wrong code can't lift it mid-way;
//  - after a failed password change (`pwhold:<sha>`, 24 hours): cleared only by a confirmation that set the password,
//    or a password reset. Never by a failed attempt.
// address: the email, or { sha256 } (its hash, lowercased first) when only that is kept (identity/email-link.js).
const holdBase = async (address) => `pwhold:${typeof address === "object" && address ? address.sha256 : await sha256Hex(String(address ?? "").toLowerCase())}`;
const STUCK_MINUTES = 24 * 60, ATTEMPT_MINUTES = 2;
const minute = () => Math.floor(Date.now() / 6e4);
/** Holds for one confirmation attempt; returns its key (for releasePasswordAttempt). */
export async function holdPasswordAttempt(env, email) {
  const k = `${await holdBase(email)}:${randomId("h", 9)}`;
  await env.DB.prepare("INSERT INTO rate_counters (k, win, n) VALUES (?, ?, 1) ON CONFLICT (k, win) DO NOTHING").bind(k, minute() + ATTEMPT_MINUTES).run();
  return k;
}
export async function releasePasswordAttempt(env, k) {
  await env.DB.prepare("DELETE FROM rate_counters WHERE k = ?").bind(k).run();
}
/** The address was confirmed but its password couldn't be set: hold until a confirmation sets it or a reset. */
export async function holdPasswordSignIn(env, email) {
  const k = await holdBase(email), win = minute() + STUCK_MINUTES;
  // One batch (a transaction), and the insert is an upsert: two holds in the same minute can't collide.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM rate_counters WHERE k = ? AND win <> ?").bind(k, win),
    env.DB.prepare("INSERT INTO rate_counters (k, win, n) VALUES (?, ?, 1) ON CONFLICT (k, win) DO NOTHING").bind(k, win),
  ]);
}
/** The password is now the person's own (set by a confirmation, or a reset): lift the 24-hour hold. */
export async function releasePasswordSignIn(env, email) {
  await env.DB.prepare("DELETE FROM rate_counters WHERE k = ?").bind(await holdBase(email)).run();
}
/** Throws the ordinary "can't sign you in" while any hold is on (no hint that a sign-up is in progress). */
export async function checkPasswordHold(env, email) {
  const k = await holdBase(email);
  // The 24-hour hold (k) or any attempt's (k:…; ';' sorts right after ':').
  const held = await env.DB.prepare("SELECT 1 FROM rate_counters WHERE (k = ? OR (k > ? AND k < ?)) AND win >= ? LIMIT 1").bind(k, k + ":", k + ";", minute()).first();
  if (held) throw new HttpError(401, "invalid_credentials", "Sign-in failed");
}

/** Errors from a password request as { status, title, msg } (never revealing whether the address has an account). */
export function passwordFailure(e) {
  if (e instanceof HttpError && e.status === 429) return { status: 429, title: "Too many attempts", msg: "Wait a while, then try again, or use a different way to sign in." };
  if (e instanceof HttpError && /^human_check|^turnstile/.test(e.code ?? "")) return { status: e.status, title: "Human check", msg: e.message };
  if (e instanceof HttpError && e.code === "invalid_credentials") return { status: 401, title: "Can't sign you in", msg: "That email and password don't match an account, or the email address isn't confirmed yet. Try again, reset your password, or use another way to sign in." };
  if (e instanceof HttpError && e.status < 500) return { status: e.status, title: "Can't continue", msg: e.message };
  console.error("password_signin_failed", e?.code ?? e?.name ?? "error");
  return { status: 502, title: "Sign-in is unavailable", msg: "We couldn't reach the sign-in service. Try again in a minute." };
}
