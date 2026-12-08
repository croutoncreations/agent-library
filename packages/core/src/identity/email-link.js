// An email sign-in link that comes back with ?token_hash= instead of a PKCE code. Hosted: "Email me a link" for an
// address with no account makes Supabase send its "Confirm sign up" email, whose link (our template) is
// {{ .RedirectTo }}&token_hash={{ .TokenHash }} with no type; a token_hash Magic Link template adds &type=magiclink.
// Used by both callbacks (identity/browser.js signinCallback on the app host, oauth/server.js callback on the OAuth
// host), only after they found the sign-in transaction for the state in the browser holding its binding cookie and
// used it up, and only when the upstream implements finishTokenHash({ tokenHash, type }) (it is never chosen from the
// URL). The transaction keeps sha256 of the address the link was asked for; the confirmed identity must match it.
//
// type=signup (also the default): confirming a sign-up may confirm a user someone else created earlier with a password
// of their choosing, so the upstream replaces that password with a random one before answering (or throws
// password_not_set). Password sign-in for the address is held meanwhile, and with no expiry if replacing it failed
// (signup-wait.js heldWhile; lifted by a later successful replacement or a reset, password.js), so an earlier sign-up's
// password can never be used.
import { adapters } from "../adapters.js";
import { HttpError, sha256Hex } from "../util.js";
import { heldWhile } from "./signup-wait.js";

const TYPES = new Set(["signup", "magiclink"]);
const refused = () => new HttpError(401, "upstream_denied", "Sign-in failed");

/** Whether this callback is a token_hash link this installation's upstream can finish (else the usual code path). */
export function tokenHashLink(env, url) {
  const up = adapters(env).identity.upstream(env);
  return typeof up?.finishTokenHash === "function" && !!url.searchParams.get("token_hash") && !url.searchParams.get("code") && !url.searchParams.get("error");
}

/**
 * Finish a token_hash link for the transaction's address (emailSha256). Returns the verified identity. Throws HttpError:
 * 401 upstream_denied (malformed, other type, spent token, different address: one answer, no account probing), or
 * 502 password_not_set (confirmed, but the earlier password couldn't be replaced: show "Almost done", no session).
 */
export async function finishTokenHashLink(env, url, emailSha256) {
  const up = adapters(env).identity.upstream(env);
  const tokenHash = url.searchParams.get("token_hash") ?? "";
  const type = url.searchParams.get("type") ?? "signup";
  if (typeof emailSha256 !== "string" || !emailSha256 || !/^[A-Za-z0-9_-]{8,200}$/.test(tokenHash) || !TYPES.has(type)) throw refused();
  const run = () => up.finishTokenHash({ tokenHash, type });
  let ident;
  // Both types run under the per-attempt hold: a magic-link token can confirm an unconfirmed user too (the upstream
  // then replaces the password as for a sign-up), and the earlier password must not work in between. Only a sign-up
  // confirmation (which always replaced the password) lifts a lasting hold on success; a magic link leaves that to
  // retryPasswordRotation. A failure to replace places the lasting hold (heldWhile, holdStuck) either way.
  try { ident = await heldWhile(env, { sha256: emailSha256 }, run, { liftOnSuccess: type === "signup" }); }
  catch (e) {
    if (e instanceof HttpError && e.code === "password_not_set") throw e;
    if (e instanceof HttpError && e.status < 500) throw refused();
    throw e;
  }
  if (!ident?.emailVerified || !ident.email || await sha256Hex(ident.email) !== emailSha256) throw refused();
  return ident;
}

/** The answer when the address was confirmed but its earlier password couldn't be replaced (same as signup-wait.js). */
export const ALMOST_DONE = { title: "Almost done", msg: "Your email is confirmed, but we couldn't finish setting your password. Use Forgot password? on the sign-in page to set it." };
