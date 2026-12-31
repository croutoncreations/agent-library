import { CLAUDE_CALLBACK } from "./callbacks.js";
import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer, OAuthError, OAuthResourceServer, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { handleAppApi } from "../api/app.js";
import { rateLimit } from "../auth.js";
import { handleOAuthMcp } from "./mcp.js";
import { adapters } from "../adapters.js";
import { mayCreateAccount, principalForIdentity } from "../identity/accounts.js";
import { callbackHost, recordSignup } from "../identity/signup-source.js";
import { randomToken } from "../identity/jwt.js";
import { EMAIL_RE, checkEmailPage, consentHopKey, limitSigninStart, startFailure } from "../identity/browser.js";
import { TURNSTILE_ORIGIN, requireHuman, turnstileSiteKey } from "../identity/turnstile.js";
import { PASSWORD_MIN, checkPasswordHold, limitPassword, passwordFailure, readCredentials, retryPasswordRotation } from "../identity/password.js";
import { clearSignupCookie, signupLinkLanded, signupRoute, startSignup } from "../identity/signup-wait.js";
import { ALMOST_DONE, finishTokenHashLink, tokenHashLink } from "../identity/email-link.js";
import { limitGuard, oauthInWorkspaceSql, usageSql, workspaceLimits } from "../limits.js";
import { HttpError } from "../util.js";
import { __name } from "../runtime.js";
import { FOLDERS_PER_PROJECT, FOLDER_ROOM_SQL, folderName } from "../service.js";
import { ROLE_RANK, memberRoleSql, personalWorkspaceId, visibleProjects, workspaceRoleSql } from "../tenancy.js";
import { NEVER_EXPIRES_AT, nowIso, nowMs, randomId } from "../util.js";

function originFor(host) {
  // Loopback (local dev and tests; *.localhost names a second local site, e.g. the user-content host) is plain http.
  return /^(127\.0\.0\.1|([a-z0-9-]+\.)?localhost)(:\d+)?$/.test(host) ? `http://${host}` : `https://${host}`;
}
/** N-A2: the OAuth error_description when a disabled app refreshes or exchanges a code. */
const APP_DISABLED_GRANT = "App disabled by the owner";
function servers(origin, appConnect = false) {
  const cacheKey = origin + (appConnect ? "#ac" : "");
  let s = cache.get(cacheKey);
  if (s) return s;
  const resource = `${origin}/mcp`;
  const v1Resource = `${origin}/v1`;
  const as = new OAuthAuthorizationServer({
    issuer: origin,
    resources: appConnect ? [resource, v1Resource] : [resource],
    ...appConnect ? { defaultResource: resource } : {},
    scopesSupported: appConnect ? AC_CATALOGUE : CATALOGUE,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 15 * 60,
    refreshTokenTTL: 10 * 365 * 24 * 3600,
    refreshTokenIdleTTL: 10 * 365 * 24 * 3600,
    clientRegistrationTTL: 10 * 365 * 24 * 3600,
    // Every refresh rechecks the D1 connection; revoked or expired connections cannot refresh.
    tokenExchangeCallback: async ({ grantType, props, env }) => {
  if (grantType === "authorization_code") {
    if (!props?.publisher_id) return;
    // A code minted before the app was disabled must not mint a grant afterwards. A storage error issues the
    // tokens as before: every request they make still passes the disabled gate.
    const publisher = await livePublisher(env, props).catch(() => null);
    if (publisher?.disabled) throw new OAuthError("invalid_grant", { description: APP_DISABLED_GRANT });
    return;
  }
  if (grantType !== "refresh_token") return;
  const retry = () => new OAuthError("temporarily_unavailable", {
    description: "Token renewal is temporarily unavailable. Retry shortly.",
    statusCode: 503, headers: { "retry-after": "300" }
  });
  try {
    if (props?.publisher_id) {
      const publisher = await livePublisher(env, props);
      if (!publisher || publisher.revoked) throw new OAuthError("invalid_grant", { description: "Publisher revoked or token superseded" });
      if (publisher.disabled) throw new OAuthError("invalid_grant", { description: APP_DISABLED_GRANT });
      if (env.__oauthRefreshClaimBusy) throw retry();
      return;
    }
    const connection = await liveConnection(env, props?.connection_id);
    // Suspended workspaces stay readable (read-only), so their connections and publishers keep refreshing;
    // revoked/expired connections, removed creators and deleting workspaces are invalid_grant.
    if (!connection) throw new OAuthError("invalid_grant", { description: "Connection revoked or expired" });
    if (env.__oauthRefreshClaimBusy) throw retry();
    // Preserve only currently valid connections. Never revive an expired/revoked grant or widen its projects.
    const renewed = await env.DB.prepare("UPDATE oauth_connections SET expires_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ? RETURNING id")
      .bind(Date.UTC(9999, 0, 1), connection.id, nowMs()).first();
    if (!renewed) throw new OAuthError("invalid_grant", { description: "Connection revoked or expired" });
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    // The provider revokes grants on invalid_grant. A storage outage is retryable and must leave tokens intact.
    throw retry();
  }
},
    // Registration is rate-limited in the dispatcher (per IP, 10/min) before this runs.
    clientRegistrationCallback: async ({ clientMetadata }) => {
      if (typeof clientMetadata.scope === "string" && clientMetadata.scope.split(/\s+/).includes(SCOPES.publish))
        return { description: "agentlib:publish is only available to owner-registered apps" };
      const uris = Array.isArray(clientMetadata.redirect_uris) ? clientMetadata.redirect_uris : [];
      const ok2 = registrableRedirects(uris);
      logRegistration(ok2 ? "accepted" : "rejected", clientMetadata);
      if (!ok2) return { description: "redirect_uris must be https URLs on a domain name, or loopback (http://127.0.0.1 or localhost) for local clients" };
      return;
    },
    onError: ({ code, internal }) => {
      console.log("oauth_error", code, internal?.reason ?? "");
    }
  });
  const rs = new OAuthResourceServer({
    resourceMetadata: { resource, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Agent Library" },
    // Advertised as the resource's scopes_supported and in the 401 challenge, so RFC 9728 clients (the MCP SDK) ask
    // for only agentlib:read. That is enough: consent approves read, write and offline_access whatever was asked, and
    // the owner's per-project Read/Edit choice is the gate (docs/agent-setup.md#scopes).
    requiredScopes: [SCOPES.read],
    validateToken: (env) => (res, token) => as.validateToken(res, token, env),
    handler: { fetch: (req, env, ctx) => handleOAuthMcp(req, env, ctx) }
  });
  s = { as, rs };
  if (appConnect) {
    s.v1 = new OAuthResourceServer({
      resourceMetadata: { resource: v1Resource, authorization_servers: [origin], bearer_methods_supported: ["header"], resource_name: "Agent Library publisher API" },
      requiredScopes: [SCOPES.publish],
      validateToken: (env) => (res, token) => as.validateToken(res, token, env),
      handler: { fetch: (req, env, ctx) => handleAppApi(req, env, ctx) }
    });
  }
  cache.set(cacheKey, s);
  return s;
}
/**
 * The publisher row for token props, or null (unknown publisher, creator not a member, superseded epoch).
 * A row may carry `revoked: true` or `disabled: true`: callers must check `revoked` and `disabled`.
 */
async function livePublisher(env, p) {
  if (!p || typeof p.publisher_id !== "string" || !/^pub_[A-Za-z0-9_-]{10,64}$/.test(p.publisher_id)) return null;
  const row = await env.DB.prepare(
    `SELECT pb.*, ac.client_id, ac.disabled_at AS client_disabled, ac.id AS apc_id FROM publishers pb JOIN app_clients ac ON ac.id = pb.app_client_id
     JOIN projects pj ON pj.id = pb.project_id WHERE pb.id = ?
       AND ${memberRoleSql("pj.id", "member", "COALESCE(pb.created_by, pb.owner_principal_id)", true)}`
  ).bind(p.publisher_id).first();
  if (!row) return null;
  if (row.revoked_at !== null) return { ...row, revoked: true };
  if (row.token_epoch !== p.epoch) return null;
  if (row.client_disabled !== null) return { ...row, disabled: true };
  return row;
}
// denied: whether this is the Cancel answer (never read from the URL: a callback may carry its own query).
// noAuto: don't send the browser on automatically (Cancel on a flagged app): show the result and a link only.
function toClient(location, headers, clientHost, denied = false, noAuto = false) {
  const u = new URL(location);
  if (!/^https?:$/.test(u.protocol)) return errorPage("This app's callback address is not allowed to connect.");
  const href = esc(location);
  if (noAuto) return page("Cancelled", cxShell(`<div class="state neutral"><span class="big" aria-hidden="true">${cxIcon("x")}</span>
<h1>Cancelled</h1><p class="lede">Nothing was shared. You can close this tab.</p>
<p class="fine">This app may not be what it says, so you weren't sent back to <strong>${esc(clientHost)}</strong> automatically.</p></div>`, false), headers, 200);
  return page(denied ? "Cancelled" : "Connected", `<meta http-equiv="refresh" content="0;url=${href}">
${cxShell(`<div class="state ${denied ? "neutral" : "on"}"><span class="big" aria-hidden="true">${cxIcon(denied ? "x" : "check")}</span>
<h1>${denied ? "Cancelled" : "Connected"}</h1><p class="lede">${denied ? "Nothing was shared. " : ""}Taking you back to <strong>${esc(clientHost)}</strong>\u2026</p>
<p class="fine"><a href="${href}">Continue to ${esc(clientHost)}</a> if nothing happens.</p></div>`, !denied)}`, headers, 200);
}
// Module-level is safe: vars belong to a Worker version and an isolate runs exactly one version, so every request
// in an isolate sees the same value. (The OAuth library does not pass env to clientRegistrationCallback.)
var EXTRA_CALLBACKS = /* @__PURE__ */ new Set(), extraCallbacksRaw = "";
function configureExtraCallbacks(env) {
  const raw = typeof env?.OAUTH_EXTRA_REDIRECT_URIS === "string" ? env.OAUTH_EXTRA_REDIRECT_URIS : "";
  if (raw === extraCallbacksRaw) return;
  extraCallbacksRaw = raw;
  EXTRA_CALLBACKS = new Set(raw.split(/[\s,]+/).filter((u) => /^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9\/_.~-]*$/.test(u)));
}
// Callbacks Agent Library knows: the built-in hosted ones (ChatGPT, Claude, Cursor) and the operator's exact extras.
function knownRedirect(u) {
  return HOSTED_CALLBACKS.has(u) || EXTRA_CALLBACKS.has(u) || /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(u);
}
// Any agent may connect (docs/architecture.md#agent-callbacks): a known callback, loopback for local clients, or any
// plain https URL on a public DNS name. The consent page says how far the app can be trusted (cxTrust) and puts a strong
// warning in front of an app that claims a watched brand it doesn't come from. Still refused: http to anything but
// loopback, IP literals, special-use names, credentials in the URL, fragments, OAuth response parameters in the query,
// and anything a URL parser would rewrite.
const SPECIAL_USE = /\.(localhost|local|internal|localdomain|home\.arpa|lan|corp|onion|test|invalid|example)$/;
function openRedirect(u) {
  if (typeof u !== "string" || u.length > 512 || !u.startsWith("https://")) return false;
  let p;
  try { p = new URL(u); } catch { return false; }
  return p.href === u && !p.username && !p.password && !p.hash && !u.includes("#") && p.port !== "0" && p.hostname.length <= 253
    && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(p.hostname) && !/\.[0-9]+$/.test(p.hostname)
    && !SPECIAL_USE.test(p.hostname) && ![...p.searchParams.keys()].some((k) => /^(code|state|iss|error|error_description|error_uri|access_token|id_token)$/i.test(k));
}
function allowedRedirect(u) {
  return knownRedirect(u) || isLoopbackRedirect(u) || openRedirect(u);
}
// Brands people would expect to be the real thing. An app whose (self-reported) name, or the host its access goes to,
// says one of these but which isn't on one of the brand's own hosts gets the strong warning. Self-hosted agents
// (OpenClaw, Hermes, …) have no fixed domain, so they are not listed. "agentlibrary" catches an app posing as this
// service. hosts: exact hosts (or a ".domain" suffix where every subdomain is the company's own; user-content hosts
// such as script.google.com or gist.github.com are deliberately not covered). Short words match only as whole words.
const WATCHED_APPS = [
  { brand: "Claude", words: ["claude", "anthropic"], hosts: [".claude.ai", ".claude.com", ".anthropic.com"] },
  { brand: "ChatGPT", words: ["chatgpt", "openai", "codex"], hosts: [".chatgpt.com", ".openai.com"] },
  { brand: "Cursor", words: ["cursor"], hosts: [".cursor.com", ".cursor.sh"] },
  { brand: "Grok", words: ["grok", "xai"], hosts: [".grok.com", ".x.ai", "x.com"] },
  { brand: "Google", words: ["gemini", "google", "bard"], hosts: ["gemini.google.com", "accounts.google.com", "google.com"] },
  { brand: "GitHub", words: ["github", "copilot"], hosts: ["github.com", "githubcopilot.com"] },
  { brand: "Microsoft", words: ["microsoft", "copilot"], hosts: ["copilot.microsoft.com", "microsoft.com", "login.microsoftonline.com"] },
  { brand: "Perplexity", words: ["perplexity"], hosts: [".perplexity.ai"] },
  { brand: "Mistral", words: ["mistral", "lechat"], hosts: [".mistral.ai"] },
  { brand: "Agent Library", words: ["agentlibrary"], hosts: [] }
];
const WHOLE_WORD = new Set(["bard", "codex", "grok", "xai", "cursor", "lechat"]);
// Look-alike letters folded to one form before matching (applied before and after lowercasing): Cyrillic and Greek
// homoglyphs, digits and symbols used as letters, and i/l/1/| (which look alike in sans-serif: "CIaude"). Invisible
// format characters (zero-width, bidi overrides) are removed first. The name is never trusted; this only decides when
// to warn, so over-matching is preferred to under-matching.
const CONFUSABLE = { "0": "o", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i", "|": "i", "1": "i", "l": "i",
  "\u0430": "a", "\u0410": "a", "\u0432": "b", "\u0412": "b", "\u0441": "c", "\u0421": "c", "\u0435": "e", "\u0415": "e", "\u043D": "h", "\u041D": "h", "\u0456": "i", "\u0406": "i",
  "\u0458": "j", "\u0408": "j", "\u043A": "k", "\u041A": "k", "\u04CF": "i", "\u043C": "m", "\u041C": "m", "\u043E": "o", "\u041E": "o", "\u0440": "p", "\u0420": "p", "\u0455": "s", "\u0405": "s",
  "\u0442": "t", "\u0422": "t", "\u0443": "y", "\u0423": "y", "\u0445": "x", "\u0425": "x", "\u0501": "d", "\u051B": "q", "\u051D": "w",
  "\u03B1": "a", "\u0391": "a", "\u03B2": "b", "\u0392": "b", "\u03B5": "e", "\u0395": "e", "\u0397": "h", "\u03B9": "i", "\u0399": "i", "\u03BA": "k", "\u039A": "k", "\u039C": "m", "\u039D": "n",
  "\u03BF": "o", "\u039F": "o", "\u03C1": "p", "\u03A1": "p", "\u03C4": "t", "\u03A4": "t", "\u03C5": "u", "\u03A5": "y", "\u03C7": "x", "\u03A7": "x", "\u0396": "z",
  "\u0251": "a", "\u0261": "g", "\u026A": "i", "\u0131": "i", "\u1D00": "a", "\u0280": "r" };
const foldChars = (t) => t.replace(/./gu, (c) => CONFUSABLE[c] ?? c);
/** The text a person sees, without invisible format characters (zero-width, bidi controls) and with spaces collapsed. */
function visibleText(v) {
  return String(v ?? "").replace(/[\p{Cf}\p{Cc}\u3164\u115F\u1160\uFFA0\u2800]/gu, "").replace(/\s+/gu, " ").trim();
}
// Words of a name or host, folded, in two readings: digits as look-alike letters ("Cl4ude") and digits as separators
// ("Grok4", "ChatGPT5"). Combining marks (accents, variation selectors) are dropped after NFKD.
function brandTokens(text, max = 260) {
  const t = visibleText(text).slice(0, max).normalize("NFKD").replace(/\p{M}/gu, "").replace(/([a-z])([A-Z])/g, "$1 $2");
  const asLetters = foldChars(foldChars(t).toLowerCase()).split(/[^a-z]+/).filter(Boolean);
  const asBreaks = foldChars(foldChars(t.replace(/[0-9]+/g, " ")).toLowerCase()).split(/[^a-z]+/).filter(Boolean);
  return [asLetters, asBreaks];
}
const foldWord = (w) => foldChars(w);
/** Every watched brand the text claims (empty when none). */
function watchedBrands(text) {
  const readings = brandTokens(text);
  const hitIn = (tokens, word) => {
    const x = foldWord(word);
    // A whole word; for longer words also a word that starts with it ("claudebot"); or spelled out over consecutive
    // words that end exactly at the brand ("c l a u d e", "open ai", "x ai", "le chat"), never into a longer word.
    if (WHOLE_WORD.has(word) ? tokens.includes(x) : tokens.some((t) => t.startsWith(x))) return true;
    for (let i = 0; i < tokens.length; i++) {
      let acc = "";
      for (let j = i; j < tokens.length && acc.length < x.length; j++) { acc += tokens[j]; if (acc === x && j > i) return true; }
    }
    return false;
  };
  return WATCHED_APPS.filter((w) => w.words.some((word) => readings.some((tokens) => hitIn(tokens, word))));
}
const onHost = (host, h) => h.startsWith(".") ? host === h.slice(1) || host.endsWith(h) : host === h;
/**
 * How far the consent page can vouch for an app (d: describeConsent details):
 *   local         loopback callback (an app on this computer)
 *   impersonation the name or the callback host claims a watched brand, and the callback is neither on one of those
 *                 brands' hosts nor a known callback
 *   verified      the client id is a metadata document on the same host the callback returns to
 *   known         a built-in or operator-listed callback
 *   unverified    anything else (any other https callback)
 */
function cxTrust(d) {
  const host = String(d.redirectHost ?? "").toLowerCase(), hostname = host.replace(/:\d+$/, "");
  if (d.redirectIsLoopback) return { kind: "local", host };
  const known = knownRedirect(d.redirectUri);
  const brands = [...new Set([...watchedBrands(d.clientName), ...watchedBrands(hostname.replace(/\./g, " ")), ...d.clientDomain ? watchedBrands(String(d.clientDomain).replace(/\./g, " ")) : []])];
  if (brands.length && !known && !brands.some((w) => w.hosts.some((h) => onHost(hostname, h)))) {
    const w = brands[0];
    return { kind: "impersonation", host, brand: w.brand, official: w.hosts[0]?.replace(/^\./, "") ?? null };
  }
  if (d.clientDomain && d.clientDomain.toLowerCase() === hostname) return { kind: "verified", host };
  if (known) return { kind: "known", host };
  return { kind: "unverified", host };
}
function registrableRedirects(uris) {
  if (!uris.length || uris.length > 5 || !uris.every((u) => typeof u === "string")) return false;
  const list2 = uris;
  return list2.every((u) => allowedRedirect(u) || LISTED_ONLY.has(u)) && list2.some(allowedRedirect);
}
function logRegistration(outcome, m) {
  const s = (v, n) => typeof v === "string" ? v.slice(0, n) : void 0;
  const arr = (v) => Array.isArray(v) ? v.slice(0, 8).map((x) => String(x).slice(0, 200)) : void 0;
  console.log("oauth_register " + JSON.stringify({
    outcome,
    redirect_uris: arr(m.redirect_uris),
    client_name: s(m.client_name, 100),
    client_uri: s(m.client_uri, 200),
    grant_types: arr(m.grant_types),
    response_types: arr(m.response_types),
    token_endpoint_auth_method: s(m.token_endpoint_auth_method, 40),
    scope: s(m.scope, 200),
    software_id: s(m.software_id, 100),
    software_version: s(m.software_version, 40)
  }));
}
// Projects a person can connect an agent to: every visible project (the first CONSENT_PROJECTS_MAX; list.truncated
// says more exist), with whether they may grant edit access.
const CONSENT_PROJECTS_MAX = 500;
const consentProjectsNote = (projects) => projects.truncated ? `<p class="fine">Showing the first ${CONSENT_PROJECTS_MAX} projects.</p>` : "";
// The projects a publisher may write to, keeping the list's truncated flag.
const writableConsentProjects = (list) => Object.assign(list.filter((p) => p.can_write), { truncated: list.truncated });
async function consentProjects(env, principalId) {
  const visible = await visibleProjects(env, principalId);
  const list = visible.slice(0, CONSENT_PROJECTS_MAX).map((p) => ({ id: p.id, title: p.title, workspace_id: p.workspace_id,
    group_id: p.shared_guest ? "shared" : p.workspace_id,
    workspace_name: p.shared_guest ? "Shared with me" : p.personal ? null : p.workspace_name, can_write: ROLE_RANK[p.role] >= ROLE_RANK.member && p.workspace_status === "active" }));
  // Active workspaces where the signer may create projects (admin+), including ones with no projects yet.
  const admin = (await env.DB.prepare(`SELECT w.id, w.name, w.personal FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.principal_id = ? AND w.status = 'active' AND m.role IN ('owner','admin') ORDER BY w.personal DESC, w.created_at LIMIT 51`).bind(principalId).all()).results;
  list.adminWorkspaces = admin.slice(0, 50).map((w) => ({ id: w.id, name: w.personal ? null : w.name }));
  list.adminWorkspaces.truncated = admin.length > 50;
  // Active workspaces where the signer is at least a member: where a connection with no projects yet may live.
  const member = (await env.DB.prepare(`SELECT w.id, w.name, w.personal FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.principal_id = ? AND w.status = 'active' AND m.role IN ('owner','admin','member') ORDER BY w.personal DESC, w.created_at LIMIT 51`).bind(principalId).all()).results;
  list.memberWorkspaces = member.slice(0, 50).map((w) => ({ id: w.id, name: w.personal ? null : w.name, personal: !!w.personal }));
  list.memberWorkspaces.truncated = member.length > 50;
  list.truncated = visible.length > CONSENT_PROJECTS_MAX || visible.truncated;
  return list;
}
async function liveConnection(env, id) {
  if (typeof id !== "string" || !/^oac_[A-Za-z0-9_-]{10,64}$/.test(id)) return null;
  const row = await env.DB.prepare("SELECT * FROM oauth_connections WHERE id = ?").bind(id).first();
  if (!row || row.revoked_at !== null || row.expires_at <= nowMs()) return null;
  const ps = await env.DB.prepare(
    `SELECT p.id, p.title, COALESCE(p.workspace_id, 'wsp_' || p.owner_id) AS workspace_id,
       cp.can_write AND ${memberRoleSql("p.id", "member")} AS can_write,
       cp.can_write AND ${memberRoleSql("p.id", "member", "?", true)} AND NOT ${memberRoleSql("p.id", "member")} AS read_only
     FROM oauth_connection_projects cp JOIN projects p ON p.id = cp.project_id
     WHERE cp.connection_id = ? AND ${memberRoleSql("p.id", "viewer")} ORDER BY p.created_at LIMIT ${MAX_CONN_PROJECTS}`
  ).bind(...Array(3).fill(row.created_by ?? row.owner_principal_id), id, row.created_by ?? row.owner_principal_id).all();
  // No live projects is not revoked: the owner may not have shared any yet, or removed them all (Connections). Every
  // project-scoped call then fails its own live check. What still ends a connection with no projects is what always did:
  // its creator is no longer a member of its workspace (removed, or the workspace is being deleted). Suspended workspaces
  // stay readable. (With projects, the project query above already proves the creator's membership.)
  if (!ps.results.length) {
    const creator = row.created_by ?? row.owner_principal_id;
    const member = await env.DB.prepare(`SELECT ${workspaceRoleSql("?", "viewer", "?", true)} AS ok`).bind(creator, row.workspace_id ?? `wsp_${row.owner_principal_id}`).first("ok");
    if (!member) return null;
  }
  return { ...row, display_name: row.label ?? row.client_name, projects: ps.results };
}
/**
 * The owner's name for a connection: trimmed, 1-80 characters, no control characters. Throws a 400 HttpError.
 * (The app's own client_name is self-asserted and only ever shown next to this name.)
 */
function cleanConnectionName(raw) {
  if (typeof raw !== "string") throw new HttpError(400, "invalid_input", "A name is required");
  const name = raw.trim();
  if (!name) throw new HttpError(400, "invalid_input", "A name is required");
  if (name.length > CONNECTION_NAME_MAX) throw new HttpError(400, "invalid_input", `The name can be at most ${CONNECTION_NAME_MAX} characters`);
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) throw new HttpError(400, "invalid_input", "The name can't contain control characters");
  return name;
}
// ---- connect page building blocks ----
function cxIcon(name) {
  const P = {
    check: "M20 6 9 17l-5-5",
    x: "M18 6 6 18M6 6l12 12",
    alert: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
    back: "M9 10l-5 5 5 5M20 4v7a4 4 0 0 1-4 4H4",
    plus: "M12 5v14M5 12h14",
    chev: "M9 6l6 6-6 6",
    next: "M5 12h14M13 6l6 6-6 6",
    redo: "M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5",
    lock: "M7 11V7a5 5 0 0 1 10 0v4M5 11h14v10H5z"
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${P[name]}"/></svg>`;
}
function cxShell(inner, foot = true) {
  return `<header class="top"><span class="mark" aria-hidden="true"></span><span>Agent Library</span></header>
<main class="card">${inner}</main>${foot ? `
<p class="foot">${cxIcon("lock")}You can disconnect apps any time in Agent Library settings.</p>` : ""}`;
}
// A fixable mistake, shown above the form it belongs to.
function cxErr(msg) {
  return msg ? `<div class="callout bad" role="alert">${cxIcon("alert")}<div>${esc(msg)}</div></div>` : "";
}
// The app's initial on a tile coloured from its name, joined to the Library mark.
function cxPair(name) {
  const s = String(name ?? "").trim();
  const ch = (s.match(/[A-Za-z0-9]/) ?? ["?"])[0].toUpperCase();
  let hue = 0;
  for (const c of s) hue = (hue * 31 + c.codePointAt(0)) % 360;
  return `<div class="pair" aria-hidden="true"><span class="av" style="--h:${hue}">${esc(ch)}</span><span class="link"><i></i><i></i><i></i></span><span class="mark lg"></span></div>`;
}
// wrap: the chip shows a host, which is never cut off (an ellipsis could hide the real domain at the end).
// title: plain text for the tooltip (escaped here).
function cxChip(kind, icon, text, wrap = false, title = "") {
  return `<span class="chip${kind ? " " + kind : ""}${wrap ? " host" : ""}"${title ? ` title="${esc(title)}"` : ""}>${cxIcon(icon)}<span>${text}</span></span>`;
}
function cxDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const opts = { month: "short", day: "numeric", timeZone: "UTC" };
  if (d.getUTCFullYear() !== new Date().getUTCFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-US", opts);
}
// Projects whose titles collide also show their id.
function cxDupes(list) {
  const n = /* @__PURE__ */ new Map();
  for (const p of list) n.set(p.title.trim().toLowerCase(), (n.get(p.title.trim().toLowerCase()) ?? 0) + 1);
  return (p) => n.get(p.title.trim().toLowerCase()) > 1;
}
// Enter in a text field submits with the form's first submit button. This off-screen copy of Connect comes first, so
// Enter connects (not cancels) while the visible buttons keep their on-screen order for Tab.
var CX_ENTER = '<button name="decision" value="approve" class="enter" tabindex="-1" aria-hidden="true">Connect</button>';
function cxBar(lead) {
  return `<div class="bar">${lead}<button name="decision" value="deny" formnovalidate>Cancel</button><button name="decision" value="approve" class="primary">Connect</button></div>`;
}
// Sign-in provider marks (brand colours), inline SVG like the app's sign-in card (web/app.js.txt PROVIDER_MARKS).
const CX_PROVIDER_MARKS = {
  google: `<svg class="pmark" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`,
  github: `<svg class="pmark" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-1.97c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"/></svg>`
};
// gated: an impersonation warning. The page offers no way to sign in, only Cancel (primary) and a "continue anyway"
// POST (step=risk); the server records that choice on the consent and only then shows the sign-in options. Nothing in
// the link (a fragment, a text directive) can reveal them, and step=signin is refused until the choice is recorded.
function cxStart(handle, choices = [], siteKey = null, gated = false, appOrigin = null) {
  if (gated) return `<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="risk">
<div class="bar"><button name="decision" value="approve" class="risk-go" formnovalidate>I understand the risk, continue anyway</button><button name="decision" value="deny" class="primary">Cancel</button></div></form>`;
  const head = `<form method="post" action="/authorize" class="cx-signin"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signin"><input type="hidden" name="decision" value="approve">`;
  if (!choices.length) return `<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signin">
<div class="bar"><button name="decision" value="deny">Cancel</button><button name="decision" value="approve" class="primary">Continue${cxIcon("next")}</button></div></form>`;
  // Several ways to sign in (hosted): provider buttons (secondary), then "or" and the email link (primary), plus Cancel.
  // Same hierarchy as the app's sign-in card. A password choice is a sign-in form here (step=password); creating an
  // account or resetting a password happens in the app (links to appOrigin), then the person comes back to connect.
  const ts = siteKey ? `<div class="cf-turnstile" data-sitekey="${esc(siteKey)}" data-size="flexible"></div>` : "";
  const pwc = choices.find((c) => c.password), emc = choices.find((c) => c.email);
  const opts = choices.map((c, i) => pwc && emc && (c === pwc || c === emc)
    ? (c === (choices.indexOf(pwc) < choices.indexOf(emc) ? pwc : emc) ? `${i ? '<div class="or" aria-hidden="true">or</div>' : ""}${cxEmailSignIn(handle, pwc, emc, ts, appOrigin)}` : "")
    : c.password
    ? `${i ? '<div class="or" aria-hidden="true">or</div>' : ""}<form method="post" action="/authorize" class="cx-signin"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="password"><input type="hidden" name="decision" value="approve"><input type="hidden" name="choice" value="${esc(c.id)}"><div class="fld"><label class="fine" for="cx-pw-email">Email</label><input id="cx-pw-email" name="email" type="email" required autocomplete="username" placeholder="you@example.com"></div><div class="fld"><label class="fine" for="cx-pw">Password</label><input id="cx-pw" name="password" type="password" required autocomplete="current-password" maxlength="128"></div>${ts}<button class="primary">${esc(c.label)}</button>${cxPasswordLinks(c, appOrigin, handle)}</form>`
    : c.email
    ? `${i ? '<div class="or" aria-hidden="true">or</div>' : ""}${head}<input type="hidden" name="choice" value="${esc(c.id)}"><div class="fld"><label class="fine" for="cx-email">Email</label><input id="cx-email" name="email" type="email" required autocomplete="email" placeholder="you@example.com" pattern="[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}" title="Enter an address like you@example.com"></div>${ts}<button class="primary">${esc(c.label)}</button></form>`
    : `${head}<input type="hidden" name="choice" value="${esc(c.id)}"><button>${CX_PROVIDER_MARKS[c.id] ?? ""}${esc(c.label)}</button></form>`).join("\n");
  return `${opts}
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signin"><div class="bar"><button name="decision" value="deny">Cancel</button></div></form>`;
}
// Create an account stays on this page (authorize/signup, same tab); resetting a password still happens in the app.
// "Create an account" submits the sign-in form to /authorize/signup (POST; only handle and email are read there), so the
// email already typed is filled in; the page runs no script.
const cxPasswordLinks = (c, appOrigin, handle) => (c.signup && handle) || (appOrigin && c.reset) ? `<p class="fine cx-links">${c.signup && handle ? `<button class="linkbtn" formaction="/authorize/signup" formmethod="post" formnovalidate>Create an account</button>` : ""}${c.signup && handle && appOrigin && c.reset ? " · " : ""}${appOrigin && c.reset ? `<a href="${esc(appOrigin)}/#/reset-password" target="_blank" rel="noopener">Forgot password?</a>` : ""}</p>` : "";
// Password and email link both offered: one form, one email field and one human check, with a Password / Email me a
// link switch. The page runs no script, so the switch is a pair of radios named step (password -> step=password,
// link -> step=signin with the email choice; step=password ignores choice) and CSS shows the picked mode's fields.
// One submit button whose label follows the mode, so Enter never lands on a hidden button. The password field can't
// be required (it is hidden in link mode), so an empty one gets the server's "Enter your password".
function cxEmailSignIn(handle, pwc, emc, ts, appOrigin) {
  const mode = (step, label) => `<label><input type="radio" name="step" value="${step}"${step === "password" ? " checked" : ""}><span>${label}</span></label>`;
  return `<form method="post" action="/authorize" class="email-signin"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="decision" value="approve"><input type="hidden" name="choice" value="${esc(emc.id)}">
<span class="seg modes" role="radiogroup" aria-label="How to sign in with email">${mode("password", "Password")}${mode("signin", "Email me a link")}</span>
<div class="fld"><label class="fine" for="cx-email">Email</label><input id="cx-email" name="email" type="email" required autocomplete="username" placeholder="you@example.com" pattern="[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}" title="Enter an address like you@example.com"></div>
<div class="fld pw-only"><label class="fine" for="cx-pw">Password</label><input id="cx-pw" name="password" type="password" autocomplete="current-password" maxlength="128"></div>${ts}<button class="primary"><span class="pw-only">${esc(pwc.label)}</span><span class="link-only">${esc(emc.label)}</span></button><div class="pw-only">${cxPasswordLinks(pwc, appOrigin, handle)}</div></form>`;
}
/** Turnstile site key for the consent page's email-link or password form (only when one of those is offered). */
function cxTurnstile(env) {
  return cxChoices(env).some((c) => c.email || c.password) ? turnstileSiteKey(env) : null;
}
const cxTurnstileScript = (env) => cxTurnstile(env) ? `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>` : "";
/** Sign-in options of the consent sign-in ([] = one Continue button). Password only when the upstream implements it. */
function cxChoices(env) {
  const up = upstreamFor(env);
  return (up.choices?.() ?? []).filter((x) => typeof x?.id === "string" && /^[a-z0-9_-]{1,32}$/.test(x.id) && typeof x.label === "string")
    .filter((x) => x.password !== true || typeof up.passwordSignIn === "function")
    .map((x) => x.password === true
      ? { id: x.id, label: x.label.slice(0, 60), password: true, signup: typeof up.passwordSignUp === "function", reset: typeof up.passwordResetStart === "function" }
      : { id: x.id, label: x.label.slice(0, 60), email: !!x.email });
}
/** The app host's origin (https://APP_HOST), for links from the consent page to sign-up and password reset. */
const cxAppOrigin = (env) => env.APP_HOST ? `${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.APP_HOST) ? "http" : "https"}://${env.APP_HOST}` : null;
// describeConsent details made safe to show: the name without invisible characters (a bidi override can make
// "\u202EedualC" render as "Claude"), the redirect host with its port, so the page names exactly where access goes.
async function cxDescribe(oauth, request) {
  const d = await oauth.describeConsent(request);
  let host = d.redirectHost;
  try { host = new URL(d.redirectUri).host || host; } catch {}
  return { ...d, clientName: visibleText(d.clientName).slice(0, 120) || d.clientId, redirectHost: host };
}
function clientFacts(d) {
  const t = cxTrust(d), host = esc(t.host);
  const chips = [
    t.kind === "impersonation" ? cxChip("bad", "alert", `Not verified as ${esc(t.brand)}`)
      : t.kind === "verified" ? cxChip("ok", "check", `Verified \u00B7 ${host}`, true)
      : t.kind === "known" ? cxChip("ok", "check", `Known app \u00B7 ${host}`, true)
      : cxChip("warn", "alert", "Name not verified"),
    cxChip("", "back", `Returns to ${esc(d.redirectHost)}`, true, d.redirectUri ?? "")
  ];
  // The return address is said once, in the chip; its tooltip has the full callback URL. For an app Agent Library can't
  // vouch for (local, unverified, impersonating) the full URL also stays on the page, since it is what to check.
  const fullUrl = d.redirectUri && t.kind !== "verified" && t.kind !== "known" ? `<p class="note">Full address <code class="url">${esc(d.redirectUri)}</code></p>` : "";
  const callout = t.kind === "local" ? `<div class="callout warn">${cxIcon("alert")}<div><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from it.</div></div>`
    : t.kind === "impersonation" ? `<div class="callout bad risk" role="alert">${cxIcon("alert")}<div><strong>This may not be ${esc(t.brand)}.</strong> It calls itself \u201C${esc(d.clientName)}\u201D, but it would send access to <strong>${host}</strong>, which isn't ${esc(t.brand)}'s.${t.official ? ` The real ${esc(t.brand)} connects from ${esc(t.official)}.` : ""} Don't continue unless you set up this app yourself.</div></div>`
    : t.kind === "unverified" ? `<div class="callout warn">${cxIcon("alert")}<div><strong>Agent Library can't verify this app.</strong> It would send access to <strong>${host}</strong>. Continue only if you just started connecting from ${host} and trust it.</div></div>`
    : "";
  return `<div class="chips">${chips.join("")}</div>${fullUrl}${callout}`;
}
// The owner's most recent live connection for this exact client_id. Never matched by name: client names are
// self-asserted, so a look-alike registration must not inherit another app's access or be offered its replacement.
async function cxPreviousConnection(env, principalId, request) {
  const row = await env.DB.prepare(
    `SELECT id FROM oauth_connections WHERE owner_principal_id = ? AND client_id = ? AND revoked_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC LIMIT 1`
  ).bind(principalId, request.clientId, nowMs()).first();
  return row ? await liveConnection(env, row.id) : null;
}
function cxSeg(name, label, value, withNone, readOnly = false) {
  const opts = (withNone ? [["none", "Off"]] : []).concat(readOnly ? [["read", "Read"]] : [["read", "Read"], ["write", "Edit"]]);
  return `<span class="seg" role="radiogroup" aria-label="${esc(label)}">${opts.map(([v, t]) => `<label><input type="radio" name="${esc(name)}" value="${v}"${v === value ? " checked" : ""}><span>${t}</span></label>`).join("")}</span>`;
}
// values: the submitted form when re-rendering after a fixable mistake (choices kept), else null.
function cxGrantPage(d, email, projects, prev, consent, values = null, error = "", status = 200) {
  // An earlier Edit grant on a project that is now view-only pre-selects Read (there is no Edit option to select).
  const viewOnly = new Set(projects.filter((p) => p.can_write === false).map((p) => p.id));
  const was = new Map((prev?.projects ?? []).map((p) => [p.id, p.can_write && !viewOnly.has(p.id) ? "write" : "read"]));
  const pick = (name, fallback) => values ? String(values.get(name) ?? fallback) : fallback;
  const dupe = cxDupes(projects);
  const row = (p) => `<li class="proj"><span class="pname">${esc(p.title)}${dupe(p) ? ` <small>${esc(p.id)}</small>` : ""}${p.can_write === false ? ` <span class="ro-badge">View only</span>` : ""}</span>${cxSeg(`access:${p.id}`, `Access to ${p.title}`, pick(`access:${p.id}`, values ? "none" : was.get(p.id) ?? "none"), true, p.can_write === false)}</li>`;
  // Projects grouped by workspace (a connection may span multiple workspaces). A single workspace renders as before.
  const groups = [];
  for (const p of projects) { const gid = p.group_id ?? p.workspace_id ?? ""; const g = groups.find((x) => x.id === gid); if (g) g.items.push(p); else groups.push({ id: gid, name: p.workspace_name, items: [p] }); }
  // One group per workspace, each with its own heading, whenever any shared workspace is involved.
  const named = groups.length > 1 || groups.some((g) => g.name);
  // "Set all" for a workspace's projects. The page runs no script, so each button re-renders the form with the
  // choices filled in (nothing is granted until Connect) and returns to the same group.
  const bulk = (g, i) => g.items.length > 1 ? `<span class="bulk" role="group" aria-label="Set all in ${esc(g.name ?? "Personal")}">Set all:${[["none", "Off"], ["read", "Read"], ["write", "Edit"]].map(([v, t]) =>
    `<button name="bulk" value="${v}:${esc(g.id)}" formaction="/authorize#wsh-${i}" formnovalidate>${t}</button>`).join("")}</span>` : "";
  const rows = projects.length ? (named
    ? groups.map((g, i) => `<div class="wsg" role="group" aria-labelledby="wsh-${i}"><div class="wsrow"><h3 class="wsh" id="wsh-${i}">${esc(g.name ?? "Personal")}</h3>${bulk(g, i)}</div><ul class="list">${g.items.map(row).join("")}</ul></div>`).join("")
    : `<div class="wsrow" id="wsh-0">${bulk(groups[0], 0)}</div><ul class="list">${projects.map(row).join("")}</ul>`) + consentProjectsNote(projects) : "";
  // New projects: any active workspace where the signer is an admin can be chosen, including ones without projects yet.
  // Default explicitly to Personal (first in adminWorkspaces) so multi-workspace picks never silently target Personal.
  const admin = projects.adminWorkspaces ?? [];
  const defaultNewWs = admin[0]?.id ?? "";
  const wsPick = admin.length > 1
    ? `<label class="field"><span>New projects go in</span><select name="new_workspace">${admin.map((w) => `<option value="${esc(w.id)}"${pick("new_workspace", defaultNewWs) === w.id ? " selected" : ""}>${esc(w.name ?? "Personal")}</option>`).join("")}</select></label>${admin.truncated ? '<p class="fine">Showing the first 50 workspaces.</p>' : ""}`
    : (admin.length === 1 && named ? `<p class="fine">New projects are created in ${esc(admin[0].name ?? "Personal")}.</p>` : "");
  // Rows reveal one at a time: every filled row stays visible, plus exactly one empty row (CSS). With no projects yet,
  // the first row is filled in with the neutral starter name (docs/onboarding.md), which the person can change.
  const fresh = Array.from({ length: NEW_PROJECT_SLOTS }, (_, k) => {
    const sfx = k === 0 ? "" : `_${k + 1}`;
    return `<div class="newp"><input type="text" name="new_title${sfx}" maxlength="200" pattern=".*\\S.*" value="${esc(pick(`new_title${sfx}`, k === 0 && !rows ? "Agent Artifacts" : ""))}" placeholder="${rows ? "New project (optional)" : "Project name"}" aria-label="New project ${k + 1} name">${cxSeg(`new_access${sfx}`, `Access to new project ${k + 1}`, pick(`new_access${sfx}`, "read"), false)}</div>`;
  }).join("");
  // The owner's name for the connection (the app's own name is only a suggestion).
  const nameValue = pick("label", (prev?.label ?? d.clientName).slice(0, CONNECTION_NAME_MAX));
  const nameField = `<section class="sec"><h2>Name</h2><label class="field"><span>Name in Agent Library</span><input type="text" name="label" required maxlength="${CONNECTION_NAME_MAX}" pattern=".*\\S.*" value="${esc(nameValue)}" autocomplete="off"></label>
<p class="note">The app reports itself as \u201C${esc(d.clientName)}\u201D. That name comes from the app, not from Agent Library.</p></section>`;
  const welcome = prev && !values ? `<div class="callout info">${cxIcon("redo")}<div><strong>Welcome back.</strong> Your earlier connection${prev.label ? ` \u201C${esc(prev.label)}\u201D` : ""} (${esc(cxDate(prev.created_at))}) ${prev.projects.length ? "has its name and access already picked" : "has its name already filled in"}. Adjust anything below.</div></div>` : "";
  const replaceOn = values ? values.get("replace") === prev?.id : true;
  const replace = prev ? `<label class="check"><input type="checkbox" name="replace" value="${esc(prev.id)}"${replaceOn ? " checked" : ""}><span><strong>Replace the earlier connection</strong><small>Its old sign-in stops working as soon as you click Connect, so you don't end up with duplicates.</small></span></label>` : "";
  return page("Choose what to share", cxShell(`${cxPair(d.clientName)}
<h1>Choose what ${esc(d.clientName)} can use</h1><p class="lede">Signed in as ${esc(email)}</p>
${clientFacts(d)}${welcome}${cxErr(error)}
<form method="post" action="/authorize" class="grant"><input type="hidden" name="handle" value="${esc(consent.handle)}"><input type="hidden" name="step" value="grant">${CX_ENTER}
${nameField}
<section class="sec"><h2>Projects</h2><p class="note">Optional. You can connect now and share projects later in Connections.</p>${rows}
<h3 class="sub">${cxIcon("plus")}${rows ? "Or create a project" : "Create a project to share"}</h3>${wsPick}${fresh}</section>
${replace}
<p class="fine"><strong>Read</strong>: view documents and files (images, PDFs, videos) and their history, and download files. <strong>Edit</strong>: also create and change documents, and upload new files and new versions of files. Comments, trash and settings are never shared.</p>
${cxBar(`<span class="count"><span class="some"><b class="n"></b> selected</span><span class="none">${projects.length ? "No projects selected" : "No projects yet"} \u2014 you can share projects later in Connections</span></span>`)}</form>`), consent.headers, status);
}
async function appClientFor(env, clientId) {
  if (!acOn(env)) return null;
  return env.DB.prepare("SELECT * FROM app_clients WHERE client_id = ?").bind(clientId).first();
}
async function checkPublisherRequest(env, parsed, origin) {
  const app = await appClientFor(env, parsed.clientId);
  const wantsV1 = parsed.resource === `${origin}/v1`;
  if (!app) return wantsV1 ? { error: "This app is not registered for publishing. The owner must register it in Agent Library first." } : null;
  if (app.disabled_at !== null) return { error: "This app has been disabled by the owner." };
  if (!wantsV1) return { error: "This app can only connect as a publisher (resource " + origin + "/v1)." };
  if (!JSON.parse(app.redirect_uris).includes(parsed.redirectUri)) return { error: "This app's callback address is not registered." };
  const scopes = new Set(parsed.scope);
  if (!scopes.has(SCOPES.publish) || [...scopes].some((x) => x !== SCOPES.publish && x !== SCOPES.offline)) return { error: "Publishers may request only agentlib:publish and offline_access." };
  return { app };
}
// Already signed in to the app? Reader consents with browser sign-in check once, before showing sign-in options: the
// browser goes to APP_HOST/auth/consent-session (identity/browser.js consentSession) and straight back here with a
// single-use code when it has an app session. The consent's handle and its binding cookie (set on this redirect) are
// what tie the answer to this tab; the code is useless without them.
async function cxHop(env, consent, origin) {
  const app = cxAppOrigin(env);
  if (!app || !adapters(env).identity.browserSignIn(env) || new URL(app).host === new URL(origin).host) return null;
  const h = consent.headers;
  h.set("location", `${app}/auth/consent-session?h=${encodeURIComponent(consent.handle)}`);
  h.set("cache-control", "no-store"); h.set("referrer-policy", "no-referrer");
  return new Response(null, { status: 302, headers: h });
}
/** External central account sign-in block for the consent page (e.g. a shared parent-domain account service). */
function cxExternalSignIn(ext, handle, origin) {
  const resume = `${origin}/authorize/resume?h=${encodeURIComponent(handle)}`;
  const sep = ext.signInUrl.includes("?") ? "&" : "?";
  const signInHref = `${ext.signInUrl}${sep}next=${encodeURIComponent(resume)}`;
  const brand = ext.brandName || "your account";
  const signUp = ext.signUpUrl
    ? `<p class="fine cx-links">New here? <a href="${esc(`${ext.signUpUrl}${ext.signUpUrl.includes("?") ? "&" : "?"}next=${encodeURIComponent(resume)}`)}">Create a ${esc(brand)} account</a></p>`
    : "";
  const tagline = ext.brandTagline ? `<p class="fine cx-links">${esc(ext.brandTagline)}</p>` : "";
  return `<div class="cx-signin"><a class="btn primary" href="${esc(signInHref)}" style="display:block;text-align:center;text-decoration:none">Continue to sign in</a>${signUp}${tagline}</div>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signin"><div class="bar"><button name="decision" value="deny">Cancel</button></div></form>`;
}
function externalAccountFor(env) {
  const id = adapters(env).identity;
  return id.enabled(env) ? (id.externalAccount?.(env) ?? null) : null;
}
function upstreamOrigins(env) {
  const u = adapters(env).identity.upstream(env);
  return u ? u.origins() : [];
}
/** Back from the app host (cxHop) or external central sign-in: signed in -> the grant page; otherwise sign-in options. */
async function authorizeResume(req, env, as, origin, url) {
  const oauth = as.getOAuthApi(env);
  const handle = url.searchParams.get("h") ?? "";
  const risk = /^[A-Za-z0-9_-]{20,200}$/.test(handle) ? await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json") : null;
  if ((risk?.state !== "clear" && risk?.state !== "accepted") || (!risk.view && !risk.pubName)) return errorPage("This consent page expired. Start connecting again from the app.");
  const ext = externalAccountFor(env);
  if (ext) {
    const id = await adapters(env).identity.session(req, env);
    if (id) {
      const approved = await oauth.approveConsent(req, handle, { scope: [risk.isPub ? SCOPES.publish : SCOPES.read] });
      return signedInConsent(env, oauth, { request: approved.request, data: { risk_accepted: risk.state === "accepted", method: "account" }, headers: approved.headers }, id, origin);
    }
    if (risk.isPub) {
      return page("Connect an app to Agent Library", cxShell(`${cxPair(risk.pubName)}
<h1>Connect ${esc(risk.pubName)}</h1><p class="lede">It wants to publish its own files to your library. Sign in to choose where they go. Nothing is shared yet.</p>
<div class="chips">${cxChip("ok", "check", "Registered by you")}${risk.pubRedirectHost ? cxChip("", "back", `Returns to ${esc(risk.pubRedirectHost)}`) : ""}</div>
${cxExternalSignIn(ext, handle, origin)}`), new Headers({ "cache-control": "no-store" }), 200);
    }
    const d = risk.view;
    return page("Connect an app to Agent Library", cxShell(`${cxPair(d.clientName)}
<h1>Connect ${esc(d.clientName)}</h1><p class="lede">It wants to use documents in your library. Sign in to pick which projects. Nothing is shared yet.</p>
${clientFacts(d)}
${cxExternalSignIn(ext, handle, origin)}`), new Headers({ "cache-control": "no-store" }), 200);
  }
  const code = url.searchParams.get("c") ?? "";
  // Only an unflagged app skips sign-in (a flagged one never hops; "accepted" arrives here only from Sign in links).
  if (risk.state === "clear" && /^[A-Za-z0-9_-]{20,100}$/.test(code)) {
    const k = await consentHopKey(code), hop = await env.OAUTH_KV.get(k, "json");
    if (hop) await env.OAUTH_KV.delete(k);
    if (hop && hop.h === await sha(handle)) {
      // approveConsent checks this browser's binding cookie for the handle, so a code copied into another browser fails here.
      const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.read] });
      return signedInConsent(env, oauth, { request: approved.request, data: { risk_accepted: false, method: "session" }, headers: approved.headers }, null, origin, { principalId: hop.principal_id, email: hop.email });
    }
  }
  const d = risk.view;
  return page("Connect an app to Agent Library", cxShell(`${cxPair(d.clientName)}
<h1>Connect ${esc(d.clientName)}</h1><p class="lede">It wants to use documents in your library. Sign in to pick which projects. Nothing is shared yet.</p>
${clientFacts(d)}
${cxStart(handle, cxChoices(env), cxTurnstile(env), false, cxAppOrigin(env))}${cxTurnstileScript(env)}`), new Headers({ "cache-control": "no-store" }), 200, upstreamOrigins(env), { turnstile: !!cxTurnstile(env) });
}
// Create an account without leaving the consent page (Create an account under the password form; the page runs no
// script, so it's a plain page of its own). It posts step=signup to /authorize.
function cxSignupPage(env, handle, d, { error = "", status = 200, headers, email = "" } = {}) {
  const ts = cxTurnstile(env) ? `<div class="cf-turnstile" data-sitekey="${esc(cxTurnstile(env))}" data-size="flexible"></div>` : "";
  const min = PASSWORD_MIN;
  return page("Create your account", cxShell(`${cxPair(d.clientName)}
<h1>Create your account</h1><p class="lede">Then choose what ${esc(d.clientName)} can use. Nothing is shared yet.</p>
${clientFacts(d)}${cxErr(error)}
<form method="post" action="/authorize" class="cx-signin"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signup"><input type="hidden" name="decision" value="approve">
<div class="fld"><label class="fine" for="cx-email">Email</label><input id="cx-email" name="email" type="email" required autocomplete="username" value="${esc(email)}" placeholder="you@example.com" pattern="[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}" title="Enter an address like you@example.com"></div>
<div class="fld"><label class="fine" for="cx-pw">Password (at least ${min} characters)</label><input id="cx-pw" name="password" type="password" required minlength="${min}" maxlength="128" autocomplete="new-password"></div>${ts}<button class="primary">Create account</button>
<p class="fine cx-links">We'll email you a link and a code to confirm your address. Already have an account? <a href="/authorize/resume?h=${esc(encodeURIComponent(handle))}">Sign in</a></p></form>
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="step" value="signin"><div class="bar"><button name="decision" value="deny">Cancel</button></div></form>${cxTurnstileScript(env)}`),
    headers ?? new Headers({ "cache-control": "no-store" }), status, [], { turnstile: !!cxTurnstile(env) });
}
async function authorizeSignupGet(env, url, req) {
  let handle = url.searchParams.get("h") ?? "", email = "";
  // From the sign-in form's Create an account button: the form's handle and the email typed so far (nothing else).
  if (req?.method === "POST") {
    if (Number(req.headers.get("content-length") ?? 0) > 16 * 1024) return errorPage("Request too large.", 413);
    const f = new URLSearchParams(await req.text());
    handle = String(f.get("handle") ?? "");
    const e = String(f.get("email") ?? "").trim().toLowerCase();
    if (EMAIL_RE.test(e) && e.length <= 254) email = e;
  }
  const risk = /^[A-Za-z0-9_-]{20,200}$/.test(handle) ? await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json") : null;
  if ((risk?.state !== "clear" && risk?.state !== "accepted") || !risk.view || !cxChoices(env).some((c) => c.password && c.signup)) return errorPage("This consent page expired. Start connecting again from the app.");
  return cxSignupPage(env, handle, risk.view, { email });
}
/** The person confirmed their address (identity/signup-wait.js): on to choosing what to share, as after any sign-in. */
function consentSignupDone(env, as, origin, url, rec, ident) {
  const headers = new Headers({ "cache-control": "no-store" });
  headers.append("set-cookie", clearSignupCookie(url));
  return signedInConsent(env, as.getOAuthApi(env), { request: rec.request, data: { risk_accepted: !!rec.risk_accepted, method: rec.method ?? "password" }, headers }, ident, origin);
}
async function authorizeGet(req, env, as, origin) {
  // Fetch metadata selects only this static response, never an authorization
  // decision. An empty href resolves to this URL with its original query.
  // Never interpolate request data or include account-specific content here.
  // Explicit frame-ancestors takes precedence over the global legacy DENY in
  // modern browsers. Only the static handoff can be framed by claude.ai and the
  // Claude in Chrome extension. Keep both exact origins in the browser test.
  if (req.headers.get("Sec-Fetch-Dest") === "iframe") {
    return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Agent Library</title>
<style>
  body { color-scheme:light dark; font:16px/1.5 system-ui,sans-serif; margin:2rem auto; padding:0 1rem; max-width:26rem }
  h1 { font-size:1.25rem } a { display:inline-block; padding:.7rem 1rem; border-radius:.5rem; background:#1d4ed8; color:white; font-weight:600; text-decoration:none }
</style>
<main><h1>Connect to Agent Library</h1>
<p>Open a new tab to sign in and review what the app can access. Nothing is shared until you approve.</p>
<a href="" target="_blank" rel="noopener noreferrer">Continue in browser ↗</a>
<footer hidden><p>After reviewing access, <a href="https://claude.ai/cic/new">return to Claude</a> if the panel stays here.</p></footer>
<script>document.querySelector("a").addEventListener("click", event => {
  if (!event.isTrusted || event.button !== 0 || window === window.top) return;
  document.querySelector("footer").hidden = false;
  // Returning to the panel says nothing about approval. Claude checks its own connection.
  let away = false;
  function resume() {
    if (away && !document.hidden) location.replace("https://claude.ai/cic/new");
  }
  window.addEventListener("blur", () => { away = true; });
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) away = true;
    else resume();
  });
}, { once: true });</script>
</main></html>`, { headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; script-src 'sha256-B2a+Rl3dgsndML2+TcvvHPG3JviCXup+Vnvjsn7XxKc='; frame-ancestors https://claude.ai chrome-extension://fcoeoabgfenejglbffodgkkbkcdhcgfn",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "vary": "Sec-Fetch-Dest"
    } });
  }
  const oauth = as.getOAuthApi(env);
  const parsed = await oauth.parseAuthRequest(req);
  if (!parsed.codeChallenge || parsed.codeChallengeMethod !== "S256")
    throw new AuthorizationError("invalid_request", { description: "PKCE S256 is required", redirectUri: parsed.redirectUri, state: parsed.state, issuer: parsed.issuer });
  const pubCheck = await checkPublisherRequest(env, parsed, origin);
  if (pubCheck?.error) return errorPage(pubCheck.error);
  const ext = externalAccountFor(env);
  if (pubCheck?.app) {
    if (!parsed.state) return errorPage("state is required.");
    // Optional destination hint from the app (agentlib_project / agentlib_folder). It only pre-fills the owner's
    // choices; keyed by the request's unique PKCE challenge so it survives the owner sign-in round trip.
    const hint = cxPublishHint(new URL(req.url).searchParams);
    if (hint) await env.OAUTH_KV.put(`pubhint:${await sha(parsed.clientId + " " + parsed.codeChallenge)}`, JSON.stringify(hint), { expirationTtl: 900 });
    const app = pubCheck.app;
    if (ext) {
      const id = await adapters(env).identity.session(req, env);
      if (id) return signedInConsent(env, oauth, { request: parsed, data: { risk_accepted: false, method: "account" }, headers: new Headers({ "cache-control": "no-store" }) }, id, origin);
      const consent2 = await oauth.beginConsent(parsed);
      await env.OAUTH_KV.put(`cxrisk:${await sha(consent2.handle)}`, JSON.stringify({ state: "clear", isPub: true, pubName: app.display_name, pubRedirectHost: new URL(parsed.redirectUri).host }), { expirationTtl: 600 });
      return page("Connect an app to Agent Library", cxShell(`${cxPair(app.display_name)}
<h1>Connect ${esc(app.display_name)}</h1><p class="lede">It wants to publish its own files to your library. Sign in to choose where they go. Nothing is shared yet.</p>
<div class="chips">${cxChip("ok", "check", "Registered by you")}${cxChip("", "back", `Returns to ${esc(new URL(parsed.redirectUri).host)}`)}</div>
${cxExternalSignIn(ext, consent2.handle, origin)}`), consent2.headers, 200);
    }
    const consent2 = await oauth.beginConsent(parsed);
    // Owner-registered publisher: never gated (its name and callbacks were set by the owner).
    await env.OAUTH_KV.put(`cxrisk:${await sha(consent2.handle)}`, JSON.stringify({ state: "clear" }), { expirationTtl: 600 });
    const targets2 = upstreamFor(env).origins();
    return page("Connect an app to Agent Library", cxShell(`${cxPair(app.display_name)}
<h1>Connect ${esc(app.display_name)}</h1><p class="lede">It wants to publish its own files to your library. Sign in to choose where they go. Nothing is shared yet.</p>
<div class="chips">${cxChip("ok", "check", "Registered by you")}${cxChip("", "back", `Returns to ${esc(new URL(parsed.redirectUri).host)}`)}</div>
${cxStart(consent2.handle, cxChoices(env), cxTurnstile(env), false, cxAppOrigin(env))}${cxTurnstileScript(env)}`), consent2.headers, 200, targets2, { turnstile: !!cxTurnstile(env) });
  }
  if (!allowedRedirect(parsed.redirectUri)) return errorPage("This app's callback address is not allowed to connect.");
  const details = await cxDescribe(oauth, parsed);
  const gated = cxTrust(details).kind === "impersonation";
  if (ext && !gated) {
    const id = await adapters(env).identity.session(req, env);
    if (id) return signedInConsent(env, oauth, { request: parsed, data: { risk_accepted: false, method: "account" }, headers: new Headers({ "cache-control": "no-store" }) }, id, origin);
  }
  const consent = await oauth.beginConsent(parsed);
  const targets = ext ? [] : upstreamFor(env).origins();
  // Every reader consent gets a record: "gated" (sign-in refused until "continue anyway", step=risk) or "clear". A
  // missing record refuses sign-in, so a lost write fails closed.
  const view = { clientName: details.clientName, clientDomain: details.clientDomain ?? null, redirectHost: details.redirectHost, redirectUri: details.redirectUri, redirectIsLoopback: details.redirectIsLoopback };
  await env.OAUTH_KV.put(`cxrisk:${await sha(consent.handle)}`, JSON.stringify({ state: gated ? "gated" : "clear", view }), { expirationTtl: 600 });
  if (gated) console.log("oauth_impersonation_warning " + JSON.stringify({ shown: true, client_name: String(details.clientName).slice(0, 100), redirect_host: details.redirectHost }));
  if (ext) {
    return page("Connect an app to Agent Library", cxShell(`${cxPair(details.clientName)}
<h1>Connect ${esc(details.clientName)}</h1><p class="lede">It wants to use documents in your library. Sign in to pick which projects. Nothing is shared yet.</p>
${clientFacts(details)}
${gated ? cxStart(consent.handle, [], null, true, cxAppOrigin(env)) : cxExternalSignIn(ext, consent.handle, origin)}`), consent.headers, 200);
  }
  // Not flagged: check for an app session first (cxHop). A flagged app always shows its warning and the sign-in options.
  const hop = gated ? null : await cxHop(env, consent, origin);
  if (hop) return hop;
  return page("Connect an app to Agent Library", cxShell(`${cxPair(details.clientName)}
<h1>Connect ${esc(details.clientName)}</h1><p class="lede">It wants to use documents in your library. Sign in to pick which projects. Nothing is shared yet.</p>
${clientFacts(details)}
${cxStart(consent.handle, cxChoices(env), cxTurnstile(env), gated, cxAppOrigin(env))}${cxTurnstileScript(env)}`), consent.headers, 200, targets, { turnstile: !!cxTurnstile(env) });
}
async function authorizePost(req, env, as, origin) {
  const oauth = as.getOAuthApi(env);
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > 16 * 1024) return errorPage("Request too large.", 413);
  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");
  const step = String(form.get("step") ?? "");
  // A "Set all" button on the grant page re-renders the form (handled below); it is neither approve nor deny.
  if (form.get("decision") !== "approve" && !(step === "grant" && form.has("bulk"))) {
    const flaggedState = (await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json"))?.state;
    // The grant page's consent has no cxrisk record; its saved view says whether the app was flagged.
    const grantView = step === "grant" ? (await env.OAUTH_KV.get(`consentctx:${await sha(handle)}`, "json"))?.view?.d : null;
    const flagged = flaggedState === "gated" || flaggedState === "accepted" || (grantView ? cxTrust(grantView).kind === "impersonation" : false);
    const denied = await oauth.denyConsent(req, handle);
    const loc = denied.headers.get("location");
    denied.headers.delete("location");
    return toClient(loc, denied.headers, new URL(loc).host, true, flagged);
  }
  if (step === "risk") {
    // "I understand the risk, continue anyway" on an impersonation warning: record it, then show the sign-in options
    // (still with the warning). The consent itself is not used yet.
    const key = `cxrisk:${await sha(handle)}`;
    const risk = await env.OAUTH_KV.get(key, "json");
    if (risk?.state !== "gated") return errorPage("This consent page expired. Start connecting again from the app.");
    await env.OAUTH_KV.put(key, JSON.stringify({ ...risk, state: "accepted" }), { expirationTtl: 600 });
    const d = risk.view;
    console.log("oauth_impersonation_warning " + JSON.stringify({ accepted: true, client_name: d ? String(d.clientName).slice(0, 100) : null, redirect_host: d?.redirectHost ?? null }));
    const ext = externalAccountFor(env);
    if (ext) {
      const id = await adapters(env).identity.session(req, env);
      if (id) {
        const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.read] });
        return signedInConsent(env, oauth, { request: approved.request, data: { risk_accepted: true, method: "account" }, headers: approved.headers }, id, origin);
      }
      return page("Connect an app to Agent Library", cxShell(`${d ? cxPair(d.clientName) : ""}
<h1>${d ? `Connect ${esc(d.clientName)}` : "Connect an app"}</h1><p class="lede">You chose to continue. Sign in to pick which projects. Nothing is shared yet.</p>
${d ? clientFacts(d) : ""}
${cxExternalSignIn(ext, handle, origin)}`), new Headers({ "cache-control": "no-store" }), 200);
    }
    return page("Connect an app to Agent Library", cxShell(`${d ? cxPair(d.clientName) : ""}
<h1>${d ? `Connect ${esc(d.clientName)}` : "Connect an app"}</h1><p class="lede">You chose to continue. Sign in to pick which projects. Nothing is shared yet.</p>
${d ? clientFacts(d) : ""}
${cxStart(handle, cxChoices(env), cxTurnstile(env), false, cxAppOrigin(env))}${cxTurnstileScript(env)}`), new Headers({ "cache-control": "no-store" }), 200, upstreamOrigins(env), { turnstile: !!cxTurnstile(env) });
  }
  if (step === "signin") {
    // An impersonation warning must be passed (step=risk) before signing in; no record (expired, lost) refuses too.
    const risk = await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json");
    if (risk?.state === "gated") return errorPage("Read the warning first: this app may not be what it says. Start connecting again from the app.", 400);
    if (risk?.state !== "clear" && risk?.state !== "accepted") return errorPage("This consent page expired. Start connecting again from the app.", 400);
    // Validate the sign-in choice before the consent handle is used, so a typo can be fixed with Back.
    const choices = cxChoices(env);
    const picked = choices.find((c) => c.id === String(form.get("choice") ?? "")) ?? (choices.length ? null : undefined);
    if (picked === null) return errorPage("Pick one of the sign-in options.");
    let email = null;
    if (picked?.email) {
      email = String(form.get("email") ?? "").trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) return errorPage("That doesn't look like an email address. Go back and check it.");
    }
    try {
      if (email) await requireHuman(env, String(form.get("cf-turnstile-response") ?? ""), req.headers.get("cf-connecting-ip"), new URL(req.url).hostname, email);
      await limitSigninStart(env, req, email);
    }
    catch (e) { const f = startFailure(e); return errorPage(`${f.title}. ${f.msg}`, f.status); }
    const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.read] });
    // emailSha256: an email link that comes back with a token hash must be for this address (identity/email-link.js).
    const secrets = { verifier: randomToken(64), nonce: randomToken(32), risk_accepted: risk.state === "accepted", method: picked?.id ?? null, ...email ? { emailSha256: await sha(email) } : {} };
    const { state, headers } = await oauth.beginUpstream(approved.request, { data: secrets, headers: approved.headers });
    let target;
    try { target = await upstreamFor(env).start({ redirectUri: `${origin}/callback`, state, nonce: secrets.nonce, verifier: secrets.verifier, choice: picked?.id ?? null, email, mayCreateAccount: (e) => mayCreateAccount(env, e) }); }
    catch (e) { const f = startFailure(e); return errorPage(`${f.title}. ${f.msg}`, f.status); }
    headers.set("location", target.startsWith("/") && !target.startsWith("//") ? origin + target : target);
    return new Response(null, { status: 302, headers });
  }
  if (step === "password") {
    const risk = await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json");
    if (risk?.state === "gated") return errorPage("Read the warning first: this app may not be what it says. Start connecting again from the app.", 400);
    if (risk?.state !== "clear" && risk?.state !== "accepted") return errorPage("This consent page expired. Start connecting again from the app.", 400);
    const up = upstreamFor(env);
    if (!cxChoices(env).some((c) => c.password)) return errorPage("Pick one of the sign-in options.");
    // The password is checked before the consent handle is used, so a typo can be fixed with Back.
    let ident;
    try {
      const { email, password } = readCredentials(new URLSearchParams([["email", String(form.get("email") ?? "")], ["password", String(form.get("password") ?? "")]]), "signin");
      await limitPassword(env, req, new URL(req.url).hostname, email, String(form.get("cf-turnstile-response") ?? ""));
      await checkPasswordHold(env, email);
      ident = await up.passwordSignIn({ email, password });
      // Again after the grant: a hold placed while it ran (a confirmation replacing the password) wins.
      await checkPasswordHold(env, email);
    } catch (e) {
      if (e instanceof HttpError && e.code === "email_unverified") return errorPage("Confirm your email first: open the confirmation link we sent when you created your account, then try again.", 403);
      const f = passwordFailure(e); return errorPage(`${f.title}. ${f.msg} Go back to try again.`, f.status);
    }
    const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.read] });
    const pwc = cxChoices(env).find((c) => c.password);
    return signedInConsent(env, oauth, { request: approved.request, data: { risk_accepted: risk.state === "accepted", method: pwc?.id ?? "password" }, headers: approved.headers }, ident, origin);
  }
  if (step === "signup") {
    const risk = await env.OAUTH_KV.get(`cxrisk:${await sha(handle)}`, "json");
    if ((risk?.state !== "clear" && risk?.state !== "accepted") || !risk.view) return errorPage("This consent page expired. Start connecting again from the app.", 400);
    const pwc = cxChoices(env).find((c) => c.password && c.signup);
    if (!pwc) return errorPage("Pick one of the sign-in options.");
    const again = (msg, status = 400) => cxSignupPage(env, handle, risk.view, { error: msg, status });
    // Checked before the consent handle is used, so a mistake is fixed on the same page.
    let email, password;
    try {
      ({ email, password } = readCredentials(new URLSearchParams([["email", String(form.get("email") ?? "")], ["password", String(form.get("password") ?? "")]]), "signup"));
      await limitPassword(env, req, new URL(req.url).hostname, email, String(form.get("cf-turnstile-response") ?? ""));
    } catch (e) { const f = passwordFailure(e); return again(f.msg, f.status); }
    // The consent is used first (it checks this browser's binding cookie and that the transaction is still live), so
    // nothing is created or emailed for a consent that can't finish. Its request then waits with the sign-up (an hour),
    // not the library's 10-minute transaction. A fixable mistake gets a fresh consent for the same request.
    const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.read] });
    let s;
    try { s = await startSignup(env, new URL(req.url), { email, password, callbackPath: "/callback" }); }
    catch (e) {
      const msg = e instanceof HttpError && e.code === "weak_password" ? { msg: e.message, status: 400 } : passwordFailure(e);
      const consent = await oauth.beginConsent(approved.request);
      await env.OAUTH_KV.put(`cxrisk:${await sha(consent.handle)}`, JSON.stringify(risk), { expirationTtl: 600 });
      const headers = new Headers({ "cache-control": "no-store" });
      for (const [k, v] of approved.headers) if (k.toLowerCase() === "set-cookie") headers.append("set-cookie", v);
      for (const [k, v] of consent.headers) if (k.toLowerCase() === "set-cookie") headers.append("set-cookie", v);
      return cxSignupPage(env, consent.handle, risk.view, { error: msg.msg, status: msg.status, headers });
    }
    const res = await s.save({ host: "consent", request: approved.request, risk_accepted: risk.state === "accepted", method: pwc.id });
    for (const [k, v] of approved.headers) if (k.toLowerCase() === "set-cookie") res.headers.append("set-cookie", v);
    return res;
  }
  if (step === "publish") return publishConsentPost(req, env, oauth, form, handle, origin);
  if (step === "grant") {
    const sess = await env.OAUTH_KV.get(`consentctx:${await sha(handle)}`, "json");
    if (!sess) return errorPage("This consent page expired. Start connecting again from the app.");
    if (sess.app_client_id) return errorPage("This app connects as a publisher. Start connecting again from the app.");
    const owned = { results: await consentProjects(env, sess.principal_id) };
    // A fixable mistake re-renders the page with the owner's choices kept: the consent handle is still unused, and
    // the browser's Back button can't help (the sign-in callback that rendered the page is single-use).
    const retry = (msg) => sess.view ? cxGrantPage(sess.view.d, sess.view.email, owned.results, sess.view.prev, { handle, headers: new Headers() }, form, msg, 400) : errorPage(msg);
    // "Set all" in one workspace: show the form again with that choice applied, keeping other workspaces' choices
    // intact. Edit falls back to Read where your role is read-only. Nothing is granted yet.
    const bulk = /^(none|read|write):(.+)$/.exec(String(form.get("bulk") ?? ""));
    if (bulk && sess.view) {
      const values = new FormData();
      for (const [k, v] of form) if (k !== "bulk" && k !== "decision") values.append(k, v);
      for (const p of owned.results) {
        if ((p.group_id ?? p.workspace_id ?? "") === bulk[2]) values.set(`access:${p.id}`, bulk[1] === "write" && !p.can_write ? "read" : bulk[1]);
      }
      return cxGrantPage(sess.view.d, sess.view.email, owned.results, sess.view.prev, { handle, headers: new Headers() }, values);
    }
    let label;
    // The page always sends the name field (required, prefilled). A form without the field at all (a page rendered before
    // this field existed and submitted after an upgrade) takes the app's own name; a blank or invalid name is refused.
    try { label = cleanConnectionName(form.has("label") ? form.get("label") : String(sess.view?.d?.clientName ?? "").trim().slice(0, CONNECTION_NAME_MAX)); } catch (e) { return retry(e.message); }
    const chosen = [];
    for (const p of owned.results) {
      const a = String(form.get(`access:${p.id}`) ?? "none");
      if (a === "read" || a === "write") chosen.push({ id: p.id, write: a === "write", workspace_id: p.workspace_id });
      else if (a !== "none") return retry("Unexpected access choice. Pick Off, Read or Edit for each project.");
      if (a === "write" && !p.can_write) return retry(`Your role in \u201C${p.title.slice(0, 60)}\u201D is read-only. Choose Read or Off.`);
    }
    // A connection may span multiple workspaces. New projects go into the chosen new_workspace, else the sole picked
    // workspace if the signer can create projects there, else Personal (so a non-admin member of a shared workspace
    // doesn't hit a dead end when Personal is their only admin workspace).
    const wsIds = [...new Set(chosen.map((c) => c.workspace_id))];
    const pickedWs = String(form.get("new_workspace") ?? "");
    const homeWs = String(form.get("connect_workspace") ?? "");
    const newTitled = [...Array(NEW_PROJECT_SLOTS).keys()].some((i) => String(form.get(`new_title${i ? `_${i + 1}` : ""}`) ?? "").trim());
    if (!wsIds.length && !newTitled && homeWs && !owned.results.memberWorkspaces.some((w) => w.id === homeWs)) return retry("Pick a workspace you belong to for this connection.");
    const canAdminSoleWs = wsIds.length === 1 && owned.results.adminWorkspaces.some((w) => w.id === wsIds[0]);
    const newWs = pickedWs || (canAdminSoleWs ? wsIds[0] : personalWorkspaceId(sess.principal_id));
    const seenTitles = /* @__PURE__ */ new Set();
    for (let i = 1; i <= NEW_PROJECT_SLOTS; i++) {
      const sfx = i === 1 ? "" : `_${i}`;
      const newTitle = String(form.get(`new_title${sfx}`) ?? "").trim();
      const newAccess = String(form.get(`new_access${sfx}`) ?? "");
      if (!newTitle) continue;
      if (newTitle.length > 200) return retry("A new project name is too long (200 characters max).");
      if (newAccess !== "read" && newAccess !== "write") return retry(`Choose Read or Edit for new project \u201C${newTitle.slice(0, 60)}\u201D.`);
      if (seenTitles.has(newTitle.toLowerCase())) return retry(`\u201C${newTitle.slice(0, 60)}\u201D is listed twice. Remove the duplicate.`);
      seenTitles.add(newTitle.toLowerCase());
      chosen.push({ id: randomId("prj"), write: newAccess === "write", isNew: newTitle, workspace_id: newWs });
    }
    const touchedWs = [...new Set(chosen.map((c) => c.workspace_id))];
    // Home workspace: the sole workspace if all projects share one, otherwise Personal (or legacy connect_workspace when empty).
    const connWs = touchedWs.length === 1 ? touchedWs[0] : (touchedWs.length === 0 && homeWs ? homeWs : personalWorkspaceId(sess.principal_id));
    // No projects is fine: the connection is made now and the owner shares projects later in Connections.
    const homeGuard = chosen.length ? { sql: "1", params: [] } : { sql: workspaceRoleSql("?", "member"), params: [sess.principal_id, connWs] };
    if (!chosen.length && !await env.DB.prepare(`SELECT ${homeGuard.sql} AS ok`).bind(...homeGuard.params).first("ok"))
      return retry("You can't connect an app to that workspace. Choose a workspace you belong to.");
    if (chosen.some((c) => c.isNew)) {
      // Admin of an ACTIVE workspace (checked again inside the INSERT below).
      const ok = await env.DB.prepare(`SELECT ${workspaceRoleSql("?", "admin")} AS ok`).bind(sess.principal_id, newWs).first("ok");
      if (!ok) return retry("Only workspace admins can create projects here. Pick existing projects.");
    }
    const newWsOwner = chosen.some((c) => c.isNew) ? await env.DB.prepare("SELECT created_by FROM workspaces WHERE id = ?").bind(newWs).first("created_by") : null;
    if (chosen.length > MAX_CONN_PROJECTS) return retry(`Pick at most ${MAX_CONN_PROJECTS} projects.`);
    const anyWrite = chosen.some((c) => c.write);
    // Always read, write and offline: the connection's can_write and each project's can_write are the real gate, so
    // a read-only connection can be granted edit access later (Connections) without reconnecting.
    const scope = [SCOPES.read, SCOPES.write, SCOPES.offline];
    // Replacing is offered only for the connection the consent page showed (stored server-side with the handle).
    // The predecessor must still be live: if another tab already replaced it, connecting here would leave two.
    const replaceId = String(form.get("replace") ?? "");
    let replaced = null;
    if (replaceId) {
      if (replaceId !== sess.replace_candidate) return retry("That earlier connection can't be replaced.");
      replaced = await env.DB.prepare("SELECT id, project_id, expires_at, COALESCE(workspace_id, 'wsp_' || owner_principal_id) AS ws FROM oauth_connections WHERE id = ? AND owner_principal_id = ? AND revoked_at IS NULL").bind(replaceId, sess.principal_id).first();
      // Audit the revoke in every project it covered, like revoking from settings shows per project.
      if (replaced) {
        const rps = (await env.DB.prepare("SELECT cp.project_id, p.deleted_at IS NULL AS live, COALESCE(p.workspace_id, 'wsp_' || p.owner_id) AS ws FROM oauth_connection_projects cp JOIN projects p ON p.id = cp.project_id WHERE cp.connection_id = ?").bind(replaced.id).all()).results;
        replaced.projects = rps.map((r) => r.project_id);
        const liveWs = rps.filter((r) => r.live).map((r) => r.ws);
        replaced.workspaces = new Set(liveWs.length ? liveWs : [replaced.ws]);
      }
      if (!replaced) return errorPage("That earlier connection was already replaced, perhaps in another tab. Start connecting again from the app.");
    }
    // Workspace limits (Phase 4), checked for every workspace touched before consent is used up so the person can go
    // back and fix it. The same conditions are repeated inside the batch below, so a concurrent request can't slip past.
    const newProjects = chosen.filter((c) => c.isNew).length;
    const limitWs = touchedWs.length ? touchedWs : [connWs];
    const projGuard = newProjects ? await limitGuard(env, newWs, { projects: 1 }) : null;
    const now = nowMs();
    for (const w of limitWs) {
      const swap = !!replaced && replaced.expires_at > now && replaced.workspaces.has(w);
      const addNew = w === newWs ? newProjects : 0;
      const preGuard = await limitGuard(env, w, { ...swap ? {} : { agents: 1 }, ...addNew ? { projects: addNew } : {} });
      if (preGuard.sql !== "1" && !await env.DB.prepare(`SELECT ${preGuard.sql} AS ok`).bind(...preGuard.params).first("ok"))
        return retry(addNew && preGuard.limits.projects !== undefined ? "This workspace can't take more projects or connected apps on its plan. Pick existing projects, or disconnect an app you no longer use (Connections), then try again." : "This workspace has reached its limit of connected apps and API keys. Disconnect one you no longer use (Connections), then try again.");
    }
    // Transactional agent limit guards run BEFORE `claim` so a genuine same-workspace replacement (where `replaced` is
    // still live, unexpired, and counted in `w`) is allowed even after a plan downgrade, while any newly-entered
    // workspace (or non-swap) enforces `usage + 1 <= limit`.
    const preAgentGuards = [];
    for (const w of limitWs) {
      const lim = await workspaceLimits(env, w);
      if (lim.agents === undefined) continue;
      const used = usageSql.agents("?");
      const nUsed = (used.match(/\?/g) ?? []).length;
      if (replaced) {
        const inWs = oauthInWorkspaceSql("c_r", "?");
        const nIn = (inWs.match(/\?/g) ?? []).length;
        preAgentGuards.push(env.DB.prepare(
          `SELECT json('!') WHERE NOT (EXISTS (SELECT 1 FROM oauth_connections c_r WHERE c_r.id = ? AND c_r.owner_principal_id = ? AND c_r.revoked_at IS NULL AND c_r.expires_at > ? AND ${inWs}) OR ${used} + 1 <= ?)`
        ).bind(replaced.id, sess.principal_id, now, ...Array(nIn).fill(w), ...Array(nUsed).fill(w), lim.agents));
      } else {
        preAgentGuards.push(env.DB.prepare(`SELECT json('!') WHERE NOT (${used} + 1 <= ?)`).bind(...Array(nUsed).fill(w), lim.agents));
      }
    }
    const approved = await oauth.approveConsent(req, handle, { scope });
    await env.OAUTH_KV.delete(`consentctx:${await sha(handle)}`);
    const ar = approved.request;
    const client = await oauth.lookupClient(ar.clientId);
    const connectionId = randomId("oac", 18);
    const at = nowIso(), rid = randomId("req", 9);
    const audit2 = /* @__PURE__ */ __name((projectId, action, object, result, wsId = connWs) => env.DB.prepare("INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(at, sess.principal_id, projectId, action, object, result, rid, wsId), "audit");
    // Replacing claims the predecessor first, in the same transaction as the new rows. Revoking before the app
    // redeems its code is deliberate (fails closed): if the app never finishes, the new connection still exists, so
    // connecting again from the same app prefills it and offers to replace it.
    const claim = replaced ? env.DB.prepare("UPDATE oauth_connections SET revoked_at = ? WHERE id = ? AND owner_principal_id = ? AND revoked_at IS NULL").bind(nowMs(), replaced.id, sess.principal_id) : null;
    // Audited only if this request's claim won. The batch runs in order in one transaction, so changes() is 1 right
    // after a winning claim and stays 1 through each audit insert; a losing tab's claim changes 0 rows, so it
    // writes no "replaced" rows (no audits scan needed).
    const auditReplaced = (pid) => env.DB.prepare(`INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id, workspace_id)
      SELECT ?, ?, ?, 'oauth.revoke', ?, 'ok:replaced', ?, (SELECT COALESCE(workspace_id, 'wsp_' || owner_id) FROM projects WHERE id = ?) WHERE changes() = 1`).bind(at, sess.principal_id, pid, replaced.id, rid, pid);
    let res;
    try { res = await env.DB.batch([
      ...preAgentGuards,
      ...claim ? [claim, ...(replaced.projects.length ? replaced.projects : [replaced.project_id ?? null]).map(auditReplaced)] : [],
      ...chosen.filter((c) => c.isNew).flatMap((c) => [
        // Gated in-statement: if the signer lost admin or the workspace closed since the check, no row is written and
        // the connection rows below fail their project foreign key, so the whole batch rolls back.
        env.DB.prepare(`INSERT INTO projects (id, owner_id, title, created_at, workspace_id) SELECT ?, ?, ?, ?, ? WHERE ${workspaceRoleSql("?", "admin")} AND ${projGuard.sql}`).bind(c.id, newWsOwner ?? sess.principal_id, c.isNew, at, c.workspace_id, sess.principal_id, c.workspace_id, ...projGuard.params),
        audit2(c.id, "project.create", c.id, "ok:oauth-consent", c.workspace_id)
      ]),
      // file_access = 1 only when the page the owner saw offered files (offered: "files", set when it was shown). A page
      // opened before files were offered keeps documents only (migration 0013; build-file-tools-fixes.mjs).
      env.DB.prepare(`INSERT INTO oauth_connections (id, owner_principal_id, project_id, client_id, client_name, redirect_uri, resource, can_read, can_write, file_access, created_at, expires_at, workspace_id, created_by, label)
        SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ? WHERE ${homeGuard.sql}`).bind(connectionId, sess.principal_id, chosen[0]?.id ?? null, ar.clientId, (visibleText(sess.view?.d?.clientName ?? client?.clientName ?? "") || ar.clientId).slice(0, 200), ar.redirectUri, `${origin}/mcp`, anyWrite ? 1 : 0, sess.offered === "files" ? 1 : 0, at, CONNECTION_EXPIRES_AT, connWs, sess.principal_id, label, ...homeGuard.params),
      ...chosen.flatMap((c) => [
        env.DB.prepare("INSERT INTO oauth_connection_projects (connection_id, project_id, can_write) VALUES (?, ?, ?)").bind(connectionId, c.id, c.write ? 1 : 0),
        audit2(c.id, "oauth.connect", connectionId, c.write ? "ok:read+write" : "ok:read", c.workspace_id)
      ]),
      // No project rows exist to trip a foreign key, so a connection row refused by its guards (limit, lost membership)
      // fails this statement instead (json() of a malformed value raises), which rolls the whole batch back.
      ...chosen.length ? [] : [
        env.DB.prepare("SELECT json('!') WHERE NOT EXISTS (SELECT 1 FROM oauth_connections WHERE id = ?)").bind(connectionId),
        audit2(null, "oauth.connect", connectionId, "ok:no-projects", connWs)
      ]
    ]); } catch (e) {
      // The in-statement admin check lost a race (demoted, or the workspace closed): nothing was written.
      if (/FOREIGN KEY|malformed JSON/i.test(String(e?.message ?? e))) return errorPage("Your access to that workspace, or its plan limits, changed. Start connecting again from the app.", 403);
      throw e;
    }
    // Lost a race with another tab replacing the same connection: withdraw this one before any code is issued, so
    // exactly one live successor remains. (New projects made here stay; they are the owner's and empty.)
    if (claim && !res[preAgentGuards.length].meta.changes) {
      await env.DB.batch([
        env.DB.prepare("UPDATE oauth_connections SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowMs(), connectionId),
        audit2(chosen[0]?.id ?? null, "oauth.revoke", connectionId, "ok:lost-replace-race")
      ]);
      return errorPage("That earlier connection was just replaced in another tab. Use that connection, or start again from the app.");
    }
    if (replaced) {
      try {
        const old = await oauth.listUserGrants(replaced.id);
        for (const g of old.items) await oauth.revokeGrant(g.id, replaced.id);
      } catch {
        console.log("oauth_replace_grant_pending");
      }
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: ar,
      userId: connectionId,
      // one grant per connection: re-authorizing never broadens/revokes another connection
      metadata: { projects: chosen.length },
      scope: ar.scope,
      props: { connection_id: connectionId },
      revokeExistingGrants: false
    });
    return toClient(redirectTo, approved.headers, new URL(redirectTo).host);
  }
  return errorPage("Unexpected form.");
}
async function singleUseGate(req, env) {
  const raw = await req.text(), p = new URLSearchParams(raw), gt = p.get("grant_type");
  const secret = gt === "authorization_code" ? p.get("code") : gt === "refresh_token" ? p.get("refresh_token") : null;
  const retry = () => new Response(JSON.stringify({ error: "temporarily_unavailable", error_description: "Token renewal is in progress. Retry shortly." }), {
    status: 503, headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "300" }
  });
  if (secret) {
    const h = await sha(`${gt}:${secret}`), at = nowMs();
    try {
      if (gt === "refresh_token") {
        // Only the CURRENT provider token may enter the gate. The provider also accepts its predecessor;
        // refusing it here prevents replay even after the 31-day redemption-history cleanup.
        const parts = secret.split(":");
        const grant = parts.length === 3 && secret.length <= 512 ? await env.OAUTH_KV.get(`grant:${parts[0]}:${parts[1]}`, { type: "json" }) : null;
        if (!grant || grant.refreshTokenId !== await sha(secret)) return oauthJson(400, { error: "invalid_grant", error_description: "Refresh token is no longer current" });
      }
      const inserted = await env.DB.prepare("INSERT INTO oauth_code_redemptions (code_hash, redeemed_at) VALUES (?, ?) ON CONFLICT (code_hash) DO NOTHING").bind(h, at).run();
      if (!(inserted.meta.changes ?? 0)) {
        if (gt !== "refresh_token") return oauthJson(400, { error: "invalid_grant", error_description: "Authorization code already used" });
        // A callback may have failed AFTER claiming this token. Do not burn a still-current token forever.
        // Wait five minutes (beyond KV's normal propagation/cache interval), then atomically reclaim only the
        // old attempt. Concurrent retries cannot both win. Used tokens fail the current-token check above.
        const reclaimed = await env.DB.prepare("UPDATE oauth_code_redemptions SET redeemed_at = ? WHERE code_hash = ? AND redeemed_at <= ? RETURNING code_hash").bind(at, h, at - 300000).first();
        if (!reclaimed) return { request: new Request(req, { body: raw }), refreshBusy: true };
      }
    } catch { return retry(); }
  }
  return new Request(req, { body: raw });
}
async function readCapped(req, max) {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts = [];
  let n = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {
      });
      return null;
    }
    parts.push(value);
  }
  const out2 = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out2.set(p, o);
    o += p.byteLength;
  }
  return out2;
}
async function sha(v) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function callback(req, env, as, origin) {
  const oauth = as.getOAuthApi(env);
  let resumed;
  // No transaction for this browser (the library says "not started in this browser", which is untrue for a link opened
  // again after it worked here): the same plain answer as the app host. A used-up consent can't be resumed, so there is
  // no signed-in shortcut here.
  try { resumed = await oauth.finishUpstream(req); }
  catch (e) {
    if (e instanceof AuthorizationError) return errorPage("This sign-in link may have been opened in a different browser, may have expired, or was already used.");
    throw e;
  }
  const url = new URL(req.url);
  // An email link with a token hash instead of a code (identity/email-link.js); finishUpstream above already checked
  // the state, this browser's binding cookie, and used the transaction up.
  const viaTokenHash = tokenHashLink(env, url);
  if (!viaTokenHash && (url.searchParams.get("error") || !url.searchParams.get("code"))) {
    resumed.headers.set("location", authorizationErrorRedirect(resumed.request, "access_denied"));
    return new Response(null, { status: 302, headers: resumed.headers });
  }
  let ident;
  try {
    ident = viaTokenHash ? await finishTokenHashLink(env, url, resumed.data?.emailSha256)
      : await upstreamFor(env).finish({ url, redirectUri: `${origin}/callback`, verifier: resumed.data.verifier, nonce: resumed.data.nonce });
    await retryPasswordRotation(env, ident);
  } catch (e) {
    if (e instanceof HttpError && e.code === "password_not_set") {
      // The authorization ends here (finishUpstream used it up): say so, and offer the way on (reset in the app).
      const app = cxAppOrigin(env);
      return page(ALMOST_DONE.title, cxShell(`<div class="state off"><span class="big" aria-hidden="true">${cxIcon("alert")}</span><h1>${esc(ALMOST_DONE.title)}</h1>
<p class="lede">Your email is confirmed, but we couldn't finish setting your password, and the connection wasn't completed. Nothing was shared.</p>
<p class="fine">Start connecting again from ${esc(await almostDoneFrom(oauth, resumed.request))}, and sign in with an email link there. To use a password, set one with Forgot password? first.</p></div>
${app ? `<div class="bar center"><a class="btnlink primary" href="${esc(app)}/#/reset-password">Set a password</a></div>` : ""}`, false), resumed.headers, 502);
    }
    console.log("upstream_signin_failed", e?.code ?? "error");
    resumed.headers.set("location", authorizationErrorRedirect(resumed.request, "access_denied", "Sign-in failed"));
    return new Response(null, { status: 302, headers: resumed.headers });
  }
  return signedInConsent(env, oauth, resumed, ident, origin);
}
/**
 * Where "Almost done" sends the person to start connecting again: the app's own host only when the consent page could
 * vouch for it (verified, known, or a local app); "your app" for an unverified or impersonating one, so the page never
 * points at a host the person was warned about (or that was never checked).
 */
async function almostDoneFrom(oauth, request) {
  try {
    const d = await cxDescribe(oauth, request), t = cxTrust(d);
    return t.kind === "verified" || t.kind === "known" || t.kind === "local" ? d.redirectHost : "your app";
  } catch { return "your app"; }
}
/**
 * After the person signed in on the consent flow (upstream callback, or a password checked in place): map the identity
 * to a person and show the grant (or publish) page. resumed: { request, data, headers } from finishUpstream.
 */
async function signedInConsent(env, oauth, resumed, ident, origin, known = null) {
  // The same account rules as browser sign-in (identity/accounts.js): an existing link, the single-user fallback, or
  // (hosted) a new account. Messages are fixable by the person; no account details are revealed.
  // known: { principalId, email } when the person is already signed in to the app (authorizeResume), not a new sign-in.
  let principalId, created = false;
  if (known) { principalId = known.principalId; ident = { email: known.email }; }
  else {
    try { ({ principalId, created } = await principalForIdentity(env, ident)); }
    catch (e) {
      if (e instanceof HttpError && e.status === 403) return errorPage(e.message, 403);
      throw e;
    }
  }
  const pubApp = await appClientFor(env, resumed.request.clientId);
  const isPub = !!pubApp && resumed.request.resource === `${origin}/v1`;
  let details = null;
  if (!isPub) details = await cxDescribe(oauth, resumed.request);
  // A new account made while connecting an assistant or an App Connect app: record which one (sign-up source), first.
  if (created) await recordSignup(env, principalId, ident.email, { method: resumed.data?.method ?? null, surface: isPub ? "app_connect" : "assistant",
    client_name: isPub ? pubApp.display_name : details?.clientName ?? null, client_host: callbackHost(resumed.request.redirectUri) });
  const projects = { results: await consentProjects(env, principalId) };
  if (isPub) {
    if (pubApp.owner_principal_id !== principalId) return errorPage("This app is registered to a different owner.", 403);
    return publishConsentPage(env, oauth, resumed, pubApp, principalId, ident.email, writableConsentProjects(projects.results));
  }
  // Trust is decided again with what the app reports now (a metadata document can change its name between pages):
  // an impersonation the person didn't choose to continue past stops here.
  if (cxTrust(details).kind === "impersonation" && !resumed.data.risk_accepted) {
    console.log("oauth_impersonation_warning " + JSON.stringify({ changed: true, client_name: String(details.clientName).slice(0, 100), redirect_host: details.redirectHost }));
    return errorPage("This app changed how it describes itself during sign-in, and it may not be what it says. Nothing was shared. Start connecting again from the app.", 400);
  }
  const consent = await oauth.beginConsent(resumed.request);
  const prev = await cxPreviousConnection(env, principalId, resumed.request);
  // view: what the page needs to re-render itself after a fixable mistake (owner-only data, same 10-minute TTL).
  const view = { email: ident.email, d: { clientName: details.clientName, clientDomain: details.clientDomain, redirectHost: details.redirectHost, redirectUri: details.redirectUri, redirectIsLoopback: details.redirectIsLoopback },
    prev: prev ? { id: prev.id, created_at: prev.created_at, label: prev.label ?? null, projects: prev.projects.map((p) => ({ id: p.id, can_write: p.can_write })) } : null };
  await env.OAUTH_KV.put(`consentctx:${await sha(consent.handle)}`, JSON.stringify({ principal_id: principalId, view, offered: "files", ...prev ? { replace_candidate: prev.id } : {} }), { expirationTtl: 600 });
  for (const [k, v] of resumed.headers) if (k.toLowerCase() === "set-cookie") consent.headers.append("set-cookie", v);
  return cxGrantPage(details, ident.email, projects.results, prev, consent);
}
async function readerAudience(env, ownerId, projectId) {
  const conns = await env.DB.prepare(
    `SELECT COALESCE(oc.label, oc.client_name) AS name, cp.can_write FROM oauth_connections oc JOIN oauth_connection_projects cp ON cp.connection_id = oc.id
     WHERE cp.project_id = ? AND ? IS NOT NULL AND oc.revoked_at IS NULL AND oc.expires_at > ? ORDER BY oc.created_at`
  ).bind(projectId, ownerId, nowMs()).all();
  const keys = await env.DB.prepare(
    `SELECT ac.label AS name, acp.can_write FROM api_credentials ac JOIN api_credential_projects acp ON acp.credential_id = ac.id
     WHERE acp.project_id = ? AND ? IS NOT NULL AND ac.revoked_at IS NULL AND ac.expires_at > ? ORDER BY ac.created_at`
  ).bind(projectId, ownerId, nowMs()).all();
  return [...conns.results.map((c) => ({ kind: "Connected app", ...c })), ...keys.results.map((k) => ({ kind: "API key", ...k }))];
}
async function publishConsentPage(env, oauth, resumed, app, principalId, email, projects) {
  const consent = await oauth.beginConsent(resumed.request);
  // Suggested destination: the app's own hint for this request wins over the owner-set registration default.
  const hintKey = `pubhint:${await sha(resumed.request.clientId + " " + resumed.request.codeChallenge)}`;
  const reqHint = resumed.request.codeChallenge ? await env.OAUTH_KV.get(hintKey, "json") : null;
  if (reqHint) await env.OAUTH_KV.delete(hintKey);
  const suggest = { project: reqHint?.project ?? app.suggested_project ?? null, folder: reqHint?.folder ?? app.suggested_folder ?? null };
  await env.OAUTH_KV.put(`consentctx:${await sha(consent.handle)}`, JSON.stringify({ principal_id: principalId, app_client_id: app.id, email, suggest }), { expirationTtl: 600 });
  for (const [k, v] of resumed.headers) if (k.toLowerCase() === "set-cookie") consent.headers.append("set-cookie", v);
  return cxPublishPage(env, app, principalId, email, projects, consent, null, "", 200, suggest);
}
// App-supplied destination hint: bounded, plain strings only; anything invalid is ignored (never an error).
function cxPublishHint(params) {
  const clean = (v, max) => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    return t && t.length <= max && !/[\/\u0000-\u001f\u007f]/.test(t) ? t : null;
  };
  const project = clean(params.get("agentlib_project"), 80), folder = clean(params.get("agentlib_folder"), 80);
  return project || folder ? { project, folder } : null;
}
// A suggested project matches by id, else by title (case-insensitive); otherwise the first project.
function cxSuggestedProject(projects, hint) {
  if (!hint) return null;
  const k = hint.trim().toLowerCase();
  return projects.find((p) => p.id === hint) ?? projects.find((p) => p.title.trim().toLowerCase() === k) ?? null;
}
// values/error: the submitted form and the mistake to show when re-rendering (choices kept).
async function cxPublishPage(env, app, principalId, email, projects, consent, values = null, error = "", status = 200, suggest = null) {
  const pick = (n, fallback) => values ? String(values.get(n) ?? fallback) : fallback;
  const name = app.display_name;
  if (!projects.length) return page("Choose where this app publishes", cxShell(`${cxPair(name)}<div class="state neutral"><h1>Create a project first</h1>
<p class="lede">${esc(name)} publishes into one of your projects, and you don't have any yet. Create one in Agent Library, then connect again from the app.</p></div>`), consent.headers, status);
  const chosenProject = pick("project_id", (cxSuggestedProject(projects, suggest?.project) ?? projects[0]).id);
  const dupe = cxDupes(projects);
  const projOpts = projects.map((p) => `<option value="${esc(p.id)}"${p.id === chosenProject ? " selected" : ""}>${esc(p.title)}${dupe(p) ? ` (${esc(p.id)})` : ""}</option>`).join("");
  // Up to FOLDERS_PER_PROJECT folders for each listed project (a project at its cap shows all of its folders).
  const folders = await env.DB.prepare(`SELECT id, name, project_id FROM (SELECT f.id, COALESCE(f.path, f.name) AS name, f.project_id, f.name_key,
      ROW_NUMBER() OVER (PARTITION BY f.project_id ORDER BY f.name_key) AS n
    FROM folders f JOIN projects p ON p.id = f.project_id WHERE p.id IN (SELECT value FROM json_each(?)) AND ${memberRoleSql("p.id", "member")}) WHERE n <= ? ORDER BY name_key`).bind(JSON.stringify(projects.map((p) => p.id)), principalId, FOLDERS_PER_PROJECT).all();
  const byProject = /* @__PURE__ */ new Map();
  for (const f of folders.results) byProject.set(f.project_id, [...byProject.get(f.project_id) ?? [], f]);
  // One folder field for all projects (a hidden control still submits, and /authorize caps bodies at 16 KiB), with
  // one labelled group per project; CSS shows only the chosen project's group. The server re-checks the pairing.
  // A suggested folder that already exists in the suggested project is pre-selected instead of "New folder".
  const suggestedFolder = suggest?.folder ? (byProject.get(chosenProject) ?? []).find((f) => f.name.trim().toLowerCase() === suggest.folder.toLowerCase()) : null;
  const cur = pick("destination", suggestedFolder ? `folder:${suggestedFolder.id}` : "new");
  const opt = (v, t) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(t)}</option>`;
  const folderGroups = projects.map((p, i) => byProject.has(p.id) ? `<optgroup label="Folders in ${esc(p.title)}" data-i="${i}">${byProject.get(p.id).map((f) => opt(`folder:${f.id}`, f.name)).join("")}</optgroup>` : "").join("");
  const folderSelect = `<select name="destination" aria-label="Folder">${opt("new", "New folder")}${opt("root", "No folder (project root)")}${folderGroups}</select>`;
  const prev = await env.DB.prepare(
    `SELECT pb.id, pb.created_at, pb.resumed_at, pb.revoked_at, p.title AS project_title, COALESCE(f.path, f.name) AS folder_name FROM publishers pb
     JOIN projects p ON p.id = pb.project_id AND p.deleted_at IS NULL LEFT JOIN folders f ON f.id = pb.folder_id WHERE pb.app_client_id = ? AND pb.owner_principal_id = ? ORDER BY pb.created_at DESC LIMIT 20`
  ).bind(app.id, principalId).all();
  // Most recently used first. Nothing is resumed unless the owner picks it: resuming signs out the app's older session.
  const active = prev.results.filter((r) => r.revoked_at === null).sort((a, b) => String(b.resumed_at ?? b.created_at).localeCompare(String(a.resumed_at ?? a.created_at)));
  const resume = pick("resume", "new");
  const cards = active.map((r) => `<label class="choice"><input type="radio" name="resume" value="${esc(r.id)}"${resume === r.id ? " checked" : ""}><span><strong>Keep publishing to ${esc(r.project_title)} / ${r.folder_name ? esc(r.folder_name) : "project root"}</strong>
<small>Connected ${esc(cxDate(r.created_at))}${active.length > 1 ? ` \u00B7 <code>${esc(r.id)}</code>` : ""}</small></span></label>`).join("");
  const audiences = await Promise.all(projects.map(async (p) => [p.id, await readerAudience(env, principalId, p.id)]));
  const audienceHtml = audiences.map(([pid, a], i) => `<p class="aud" data-i="${i}"><strong>${esc(projects.find((p) => p.id === pid).title)}</strong>: ${a.length ? a.map((x) => `${esc(x.kind)} \u201C${esc(x.name)}\u201D (${x.can_write ? "read & edit" : "read"})`).join(", ") : "no connected apps or API keys yet"}</p>`).join("");
  // Show only the chosen project's folder list and readers (CSS).
  const projectCss = projects.map((_, i) => `.fresh:has(select[name=project_id] option:nth-child(${i + 1}):checked) :is(.aud,optgroup)[data-i="${i}"]{display:block}`).join("");
  const defaultFolder = suggest?.folder || name.replace(/\s*\(.*\)\s*$/, "").trim() || name;
  return page("Choose where this app publishes", cxShell(`${cxPair(name)}
<h1>${active.length ? `Connect ${esc(name)} again` : `Where should ${esc(name)} publish?`}</h1>
<p class="lede">It can create files and update only the ones it made. Nothing else in your library is visible to it. Signed in as ${esc(email)}.</p>${cxErr(error)}
<form method="post" action="/authorize" class="${active.length ? "has-prev" : ""}"><input type="hidden" name="handle" value="${esc(consent.handle)}"><input type="hidden" name="step" value="publish">${CX_ENTER}
${active.length ? `<section class="sec"><h2>Destination</h2>${cards}<label class="choice"><input type="radio" name="resume" value="new"${resume === "new" ? " checked" : ""}><span><strong>Somewhere new</strong><small>Start a separate set of files.</small></span></label>
<p class="fine">Continuing an earlier destination keeps its files and signs out the app's older session.</p></section>` : '<input type="hidden" name="resume" value="new">'}
<section class="sec fresh">${active.length ? "<h2>New destination</h2>" : ""}<style>${projectCss}</style>
<label class="field"><span>Project</span><select name="project_id" aria-label="Project">${projOpts}</select></label>${consentProjectsNote(projects)}
<label class="field"><span>Folder</span>${folderSelect}</label>
<label class="field newname"><span>Folder name</span><input type="text" name="new_folder_name" maxlength="80" value="${esc(pick("new_folder_name", defaultFolder))}" aria-label="New folder name"></label>
<label class="check"><input type="checkbox" name="shared_edit" value="1"${pick("shared_edit", "") === "1" ? " checked" : ""}><span><strong>Let people and agents edit these files too</strong><small>Anyone with edit access to this project, including connected agents (MCP), can change, rename and trash the app's files. Their edits are saved directly, even where this project requires review. Otherwise only ${esc(name)} can. You can change this later in Settings.</small></span></label>
<details class="more"><summary>${cxIcon("chev")}Who else can read this project</summary><div class="inner"><p class="fine">They will be able to read this app's files, <strong>including future exports</strong>, and <strong>cannot edit them</strong> unless you tick the box above. Nothing new is granted to them.</p>${audienceHtml}</div></details>
</section>
${cxBar("")}</form>`), consent.headers, status);
}
async function publishConsentPost(req, env, oauth, form, handle, origin) {
  const sess = await env.OAUTH_KV.get(`consentctx:${await sha(handle)}`, "json");
  if (!sess?.app_client_id) return errorPage("This consent page expired. Start connecting again from the app.");
  const app = await env.DB.prepare("SELECT * FROM app_clients WHERE id = ? AND owner_principal_id = ? AND disabled_at IS NULL").bind(sess.app_client_id, sess.principal_id).first();
  if (!app) return errorPage("This app is no longer registered or has been disabled.");
  // A fixable mistake re-renders the page with the owner's choices kept (the consent handle is still unused).
  const retry = async (msg) => {
    if (!sess.email) return errorPage(msg);
    const owned = { results: await consentProjects(env, sess.principal_id) };
    return cxPublishPage(env, app, sess.principal_id, sess.email, writableConsentProjects(owned.results), { handle, headers: new Headers() }, form, msg, 400, sess.suggest ?? null);
  };
  const resume = String(form.get("resume") ?? "new");
  const at = nowIso(), rid = randomId("req", 9);
  const audit2 = /* @__PURE__ */ __name((projectId, action, object, result) => env.DB.prepare("INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(at, sess.principal_id, projectId, action, object, result, rid), "audit");
  let publisherId, epoch, newFolder = null;
  const stmts = [];
  if (resume !== "new") {
    const prev = await env.DB.prepare("SELECT * FROM publishers WHERE id = ? AND app_client_id = ? AND owner_principal_id = ? AND revoked_at IS NULL").bind(resume, app.id, sess.principal_id).first();
    if (!prev) return retry("That earlier connection can't be resumed. Choose again.");
    publisherId = prev.id;
    epoch = prev.token_epoch + 1;
    stmts.push(
      env.DB.prepare("UPDATE publishers SET token_epoch = ?, resumed_at = ? WHERE id = ? AND token_epoch = ? AND revoked_at IS NULL").bind(epoch, at, publisherId, prev.token_epoch),
      audit2(prev.project_id, "publisher.resume", publisherId, "ok")
    );
  } else {
    const projectId = String(form.get("project_id") ?? "");
    const proj = await env.DB.prepare(`SELECT p.id, COALESCE(p.workspace_id, 'wsp_' || p.owner_id) AS workspace_id FROM projects p WHERE p.id = ? AND ${memberRoleSql("p.id", "member")}`).bind(projectId, sess.principal_id).first();
    if (!proj) return retry("Choose one of your projects.");
    const dest = String(form.get("destination") ?? "");
    // Shared editing: only an explicit tick (an unchecked box submits nothing). A resumed connection keeps its setting.
    const sharedEdit = form.get("shared_edit") === "1" ? 1 : 0;
    let folderId = null;
    publisherId = randomId("pub", 15);
    epoch = 1;
    const principalId = randomId("agt");
    if (dest === "root") folderId = null;
    else if (dest.startsWith("folder:")) {
      const f = await env.DB.prepare("SELECT id FROM folders WHERE id = ? AND project_id = ?").bind(dest.slice(7), projectId).first("id");
      if (!f) return retry("That folder is in a different project. Pick one of this project's folders, or a new folder.");
      folderId = f;
    } else if (dest === "new") {
      let nm;
      try {
        nm = folderName(form.get("new_folder_name"));
      } catch (e) {
        return retry(`${e.message}. Fix the folder name.`);
      }
      const ex = await env.DB.prepare("SELECT id FROM folders WHERE project_id = ? AND name_key = ?").bind(projectId, nm.key).first("id");
      if (ex) return retry(`A folder named \u201C${nm.name}\u201D already exists in this project. Pick it from the folder list, or choose another name.`);
      const FULL = `This project already has ${FOLDERS_PER_PROJECT.toLocaleString("en-US")} folders, the most a project can have. Pick one of its folders, or publish to the project root.`;
      if (await env.DB.prepare("SELECT COUNT(*) AS n FROM folders WHERE project_id = ?").bind(projectId).first("n") >= FOLDERS_PER_PROJECT) return retry(FULL);
      folderId = randomId("fld");
      // Checked again inside the INSERT (concurrent creates). A refused folder refuses the principal insert below too,
      // so the publisher row's foreign key fails and the batch rolls back.
      newFolder = folderId;
      stmts.push(env.DB.prepare(`INSERT INTO folders (id, project_id, name, name_key, created_at, created_by, publisher_id) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${FOLDER_ROOM_SQL}`).bind(folderId, projectId, nm.name, nm.key, at, sess.principal_id, publisherId, projectId, FOLDERS_PER_PROJECT), audit2(projectId, "folder.create", folderId, "ok:publisher-consent"));
    } else return retry("Choose a folder option.");
    // Connected-agents limit (Phase 4): checked now (the person can go back), and again in the principal insert; a
    // refused principal makes the publisher row's foreign key fail, rolling the batch back.
    const pg = await limitGuard(env, proj.workspace_id, { agents: 1 });
    if (pg.sql !== "1" && !await env.DB.prepare(`SELECT ${pg.sql} AS ok`).bind(...pg.params).first("ok"))
      return retry("This workspace has reached its limit of connected apps and API keys. Disconnect one you no longer use (Connections), then try again.");
    stmts.push(
      env.DB.prepare(`INSERT INTO principals (id, kind, issuer, subject, label, created_at) SELECT ?, 'agent', 'agent-library-publisher', ?, ?, ? WHERE ${pg.sql}${newFolder ? " AND EXISTS (SELECT 1 FROM folders WHERE id = ?)" : ""}`)
        .bind(principalId, publisherId, `publisher:${app.display_name}`.slice(0, 200), at, ...pg.params, ...newFolder ? [newFolder] : []),
      env.DB.prepare(`INSERT INTO publishers (id, owner_principal_id, principal_id, app_client_id, display_name, project_id, folder_id, created_at, workspace_id, created_by, shared_edit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(publisherId, sess.principal_id, principalId, app.id, app.display_name, projectId, folderId, at, proj.workspace_id, sess.principal_id, sharedEdit),
      audit2(projectId, "publisher.connect", publisherId, (folderId ? "ok:folder" : "ok:root") + (sharedEdit ? ":shared-edit" : ""))
    );
  }
  const approved = await oauth.approveConsent(req, handle, { scope: [SCOPES.publish, SCOPES.offline] });
  await env.OAUTH_KV.delete(`consentctx:${await sha(handle)}`);
  let res;
  try {
    res = await env.DB.batch(stmts);
  } catch (e) {
    if (/FOREIGN KEY/i.test(String(e?.message)) && newFolder && await env.DB.prepare("SELECT COUNT(*) AS n FROM folders WHERE project_id = ?").bind(form.get("project_id")).first("n") >= FOLDERS_PER_PROJECT)
      return errorPage(`This project reached ${FOLDERS_PER_PROJECT.toLocaleString("en-US")} folders, the most a project can have, while you were deciding. Start connecting again from the app and pick an existing folder or the project root.`, 409);
    if (/FOREIGN KEY/i.test(String(e?.message))) return errorPage("Your access to that project, or its workspace's plan limits, changed. Start connecting again from the app.", 403);
    if (/UNIQUE/i.test(String(e?.message))) return errorPage("A folder with that name was just created in this project. Start connecting again from the app and choose it as an existing folder, or pick another name.");
    throw e;
  }
  if (resume !== "new" && !res[0].meta.changes) return errorPage("That connection changed while you were deciding. Start again from the app.");
  const ar = approved.request;
  const { redirectTo } = await oauth.completeAuthorization({
    request: ar,
    userId: `${publisherId}.e${epoch}`,
    metadata: { publisher: publisherId },
    scope: [SCOPES.publish, SCOPES.offline],
    props: { publisher_id: publisherId, epoch },
    revokeExistingGrants: false
  });
  return toClient(redirectTo, approved.headers, new URL(redirectTo).host);
}
// The Agent Library mark as logo_uri in the MCP resource's and the authorization server's metadata (both IANA-registered,
// OpenID Federation 1.0 section 5.2.2), so a client can show it before anyone signs in. The provider emits a fixed set of
// fields, so it is added to its answer here.
async function withLogoUri(res, origin) {
  if (res.status !== 200 || !/^application\/json/i.test(res.headers.get("content-type") ?? "")) return res;
  const body = await res.json(), headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...body, logo_uri: `${origin}/icons/app-icon-192.png` }), { status: 200, headers });
}
async function handleOAuthHost(req, env, ctx, host) {
  configureExtraCallbacks(env);
  const origin = originFor(host);
  const url = new URL(req.url);
  const { as, rs, v1 } = servers(origin, acOn(env));
  const json404 = () => new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (url.pathname === OPENAI_APPS_CHALLENGE_PATH) return openaiAppsChallenge(req, env) ?? json404();
  if (!env.OAUTH_KV) return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
  try {
    const ip = req.headers.get("cf-connecting-ip") ?? "local";
    if (req.method === "GET" && (url.pathname === RS_META || url.pathname === "/.well-known/oauth-authorization-server"))
      return withLogoUri(await (url.pathname === RS_META ? rs : as).fetch(req, env, ctx), origin);
    if (url.pathname === "/authorize") {
      await rateLimit(env, "oauthauthz:" + ip, lim(env, "authorize"));
      if (req.method === "GET") return await authorizeGet(req, env, as, origin);
      if (req.method === "POST") return await authorizePost(req, env, as, origin);
      return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    }
    if (url.pathname === "/authorize/signup" && (req.method === "GET" || req.method === "POST")) {
      await rateLimit(env, "oauthauthz:" + ip, lim(env, "authorize"));
      return await authorizeSignupGet(env, url, req);
    }
    if (url.pathname === "/authorize/resume" && req.method === "GET") {
      await rateLimit(env, "oauthauthz:" + ip, lim(env, "authorize"));
      return await authorizeResume(req, env, as, origin, url);
    }
    // Creating an account from the consent page, without leaving it (identity/signup-wait.js).
    if (url.pathname.startsWith("/auth/signup")) {
      // The waiting tab polls status every few seconds: its own counter, so polling never uses up /authorize's.
      if (url.pathname === "/auth/signup/status") await rateLimit(env, "oauthsgnst:" + ip, lim(env, "authorize") * 10);
      else await rateLimit(env, "oauthauthz:" + ip, lim(env, "authorize"));
      const r = await signupRoute(req, env, url, "consent", (rec, ident) => consentSignupDone(env, as, origin, url, rec, ident));
      if (r) return r;
    }
    // "Check your email" after asking for a sign-in link from the consent page (same page as on the app host).
    if (url.pathname === "/auth/check-email" && req.method === "GET") return checkEmailPage(url);
    if (url.pathname === "/callback" && req.method === "GET") {
      await rateLimit(env, "oauthauthz:" + ip, lim(env, "authorize"));
      // A sign-up confirmation link started on the consent page carries its waiting tab's id as state.
      const landed = await signupLinkLanded(req, env, url, "/callback");
      if (landed) return landed;
      return await callback(req, env, as, origin);
    }
    if (AS_PATHS.has(url.pathname)) {
      if (url.pathname === "/oauth/token" && req.method === "OPTIONS" && acOn(env)) return await publisherPreflight(req, env);
      if (req.method === "POST") {
        const declared = req.headers.get("content-length");
        const tooLarge = () => new Response(JSON.stringify({ error: "invalid_request", error_description: "Body too large" }), { status: 413, headers: { "content-type": "application/json" } });
        if (declared !== null && !(Number(declared) <= 16 * 1024)) return tooLarge();
        const buf = await readCapped(req, 16 * 1024);
        if (!buf) return tooLarge();
        console.log("oauth_post " + JSON.stringify({ path: url.pathname, length: buf.byteLength, has_length: declared !== null, ct: (req.headers.get("content-type") ?? "").slice(0, 60), ua: (req.headers.get("user-agent") ?? "").slice(0, 80) }));
        req = new Request(req, { body: buf });
        if (url.pathname === "/oauth/token") await rateLimit(env, "oauthtok:" + ip, lim(env, "token"));
        if (url.pathname === "/oauth/register") await rateLimit(env, "oauthreg:" + ip, lim(env, "register"));
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const gated = await singleUseGate(req, env);
        const res = gated instanceof Response ? gated : await as.fetch(gated.request ?? gated, { ...env, __oauthRefreshClaimBusy: gated.refreshBusy === true }, ctx);
        return acOn(env) ? await withPublisherCors(req, env, res) : res;
      }
      return await as.fetch(req, env, ctx);
    }
    if (url.pathname === RS_META || url.pathname === "/mcp") return await rs.fetch(req, env, ctx);
    if (v1 && (url.pathname === "/.well-known/oauth-protected-resource/v1" || url.pathname.startsWith("/v1/app/") || url.pathname === "/v1/app")) {
      if (req.method === "OPTIONS") return await publisherPreflight(req, env);
      return await withPublisherCors(req, env, await v1.fetch(req, env, ctx));
    }
    return json404();
  } catch (e) {
    if (e instanceof AuthorizationError) {
      // Only to a callback we'd send people to without asking (known or loopback); any other https callback gets the
      // error on this page, so /authorize can't be used as a zero-click redirect to an arbitrary site.
      if (e.redirectTo && (knownRedirect(e.redirectUri ?? "") || isLoopbackRedirect(e.redirectUri ?? ""))) return Response.redirect(e.redirectTo, 302);
      return errorPage(e.description);
    }
    if (e instanceof CimdFetchError) return errorPage("This app could not be verified.");
    if (e?.status === 429) return new Response(JSON.stringify({ error: "temporarily_unavailable" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } });
    console.log("oauth_host_error", e?.code ?? e?.name ?? "error", env.APP_CONNECT_ENABLED === "1" && /^(127\.0\.0\.1|localhost)/.test(host) ? String(e?.stack ?? "").slice(0, 600) : "");
    return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "content-type": "application/json" } });
  }
}
function _servers(origin, appConnect = false) {
  return servers(origin, appConnect);
}
async function registeredOrigin(env, origin) {
  if (!origin || !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(origin)) return false;
  const rows = await env.DB.prepare(`SELECT origins FROM app_clients ac WHERE ac.disabled_at IS NULL
      OR EXISTS (SELECT 1 FROM publishers pb WHERE pb.app_client_id = ac.id AND pb.revoked_at IS NULL)`).all();
  return rows.results.some((r) => JSON.parse(r.origins).includes(origin));
}
async function publisherPreflight(req, env) {
  const origin = req.headers.get("origin");
  if (!await registeredOrigin(env, origin)) return new Response(null, { status: 403, headers: { vary: "Origin" } });
  return new Response(null, { status: 204, headers: {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, HEAD, PUT, DELETE, POST",
    "access-control-allow-headers": "Authorization, Content-Type, Idempotency-Key, If-Match, If-None-Match, Range, X-Content-SHA256, X-Agentlib-Title, X-Agentlib-Author, X-Agentlib-Change-Note, X-Agentlib-Expected-Revision, X-Agentlib-Expected-File-Id",
    "access-control-max-age": "600",
    vary: "Origin"
  } });
}
async function withPublisherCors(req, env, res) {
  const r = new Response(res.body, res);
  for (const h of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age", "access-control-allow-credentials"]) r.headers.delete(h);
  const origin = req.headers.get("origin");
  if (await registeredOrigin(env, origin)) {
    r.headers.set("access-control-allow-origin", origin);
    r.headers.set("access-control-expose-headers", "WWW-Authenticate, Retry-After, X-Request-Id, ETag, Content-Range, Content-Length, Accept-Ranges, X-Agentlib-Revision, X-Agentlib-File-Id");
  }
  r.headers.set("vary", "Origin");
  return r;
}
/** The installation's consent sign-in (identity adapter); 503 when not configured. */
function upstreamFor(env) {
  const u = adapters(env).identity.upstream(env);
  if (!u) throw new HttpError(503, "oidc_not_configured", "Upstream sign-in is not configured");
  return u;
}
var acOn, LIM, lim, SCOPES, CATALOGUE, AC_CATALOGUE, CONNECTION_EXPIRES_AT, cache, HOSTED_CALLBACKS, LISTED_ONLY, isLoopbackRedirect, MAX_CONN_PROJECTS, CONNECTION_NAME_MAX, NEW_PROJECT_SLOTS, esc, page, errorPage, oauthJson, AS_PATHS, RS_META;
acOn = (env) => env.APP_CONNECT_ENABLED === "1";
LIM = { authorize: 30, token: 60, register: 10 };
lim = (env, k) => LIM[k] * (env.OAUTH_RATE_MULTIPLIER && /^\d{1,6}$/.test(env.OAUTH_RATE_MULTIPLIER) ? Number(env.OAUTH_RATE_MULTIPLIER) : 1);
SCOPES = { read: "agentlib:read", write: "agentlib:write", offline: "offline_access", publish: "agentlib:publish" };
CATALOGUE = [SCOPES.read, SCOPES.write, SCOPES.offline];
AC_CATALOGUE = [SCOPES.read, SCOPES.write, SCOPES.offline, SCOPES.publish];
CONNECTION_EXPIRES_AT = NEVER_EXPIRES_AT;
cache = /* @__PURE__ */ new Map();
HOSTED_CALLBACKS = /* @__PURE__ */ new Set([
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  CLAUDE_CALLBACK
]);
LISTED_ONLY = /* @__PURE__ */ new Set(["cursor://anysphere.cursor-mcp/oauth/callback"]);
isLoopbackRedirect = (u) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/[A-Za-z0-9/_.-]*$/.test(u);
MAX_CONN_PROJECTS = 50;
CONNECTION_NAME_MAX = 80;
NEW_PROJECT_SLOTS = 5;
esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const submitGuard = `// Keep the submitter enabled so its name and value travel with the first POST.
(() => {
  let pending;
  function reset() {
    pending?.removeAttribute("aria-busy");
    pending = null;
  }
  window.addEventListener("pageshow", reset);
  window.addEventListener("submit", event => {
    if (event.defaultPrevented || event.target.method !== "post") return;
    if (pending) {
      event.preventDefault();
      return;
    }
    pending = event.target;
    pending.setAttribute("aria-busy", "true");
    // Allow recovery if navigation was stopped without leaving the page.
    setTimeout(reset, 10000);
  });
})();`;

page = (title, body2, headers, status = 200, formTargets = [], opts = {}) => {
  const h = headers ?? new Headers();
  h.set("content-type", "text/html; charset=utf-8");
  const targets = ["'self'", ...formTargets.filter((o) => /^https:\/\/[a-z0-9.-]+$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o))].join(" ");
  // The consent guard needs no external script or network access.
  const nonce = body2.includes('<form method="post" action="/authorize"') ? crypto.randomUUID() : "";
  const guard = nonce ? `<script nonce="${nonce}">${submitGuard}</script>` : "";
  const sources = [opts.turnstile ? TURNSTILE_ORIGIN : opts.script && "'self'", nonce && `'nonce-${nonce}'`].filter(Boolean);
  const scripts = sources.length ? `; script-src ${sources.join(" ")}` : "";
  const ts = opts.turnstile ? `; frame-src ${TURNSTILE_ORIGIN}` : opts.script ? `; connect-src 'self'` : "";
  h.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${targets}; frame-ancestors 'none'; base-uri 'none'${scripts}${ts}`);
  h.set("x-frame-options", "DENY");
  h.set("cache-control", "no-store");
  h.set("referrer-policy", "no-referrer");
  h.set("x-content-type-options", "nosniff");
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--bg:#f6f6f8;--fg:#18181b;--muted:#52525b;--faint:#6b6b76;--line:#e4e4e7;--line2:#d4d4d8;--card:#fff;--field:#fff;--sunk:#efeff2;--hover:rgba(24,24,27,.05);--accent:#2563eb;--accent-soft:rgba(37,99,235,.09);--accent-line:rgba(37,99,235,.35);--on-accent:#fff;--ok:#15703f;--warn:#8a5a00;--bad:#b42318;--banner-bg:#fff8e6;--banner-line:#efd28a;--shadow:0 1px 2px rgba(16,16,24,.04),0 4px 16px rgba(16,16,24,.06);--r1:4px;--r2:8px;--r3:12px;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0d;--fg:#ececef;--muted:#a1a1aa;--faint:#8b8b95;--line:#1f1f25;--line2:#2e2e36;--card:#111114;--field:#0e0e11;--sunk:#18181b;--hover:rgba(255,255,255,.05);--accent:#60a5fa;--accent-soft:rgba(96,165,250,.12);--accent-line:rgba(96,165,250,.38);--on-accent:#08111e;--ok:#4ade80;--warn:#f0b54a;--bad:#ff7a6b;--banner-bg:#1f1a0e;--banner-line:#4a3c17;--shadow:none;color-scheme:dark}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0 auto;max-width:31rem;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;justify-content:center;padding:max(24px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));font:15px/1.55 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
svg{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.top{display:flex;align-items:center;justify-content:center;gap:8px;margin:0 0 16px;font-weight:700;font-size:14px;letter-spacing:-.01em;color:var(--muted)}
.mark{flex:none;width:22px;height:22px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;background:var(--accent);color:var(--on-accent);font:800 12px/1 Inter,system-ui,sans-serif;letter-spacing:-.04em}
.mark::before{content:"A"}
.mark.lg{width:44px;height:44px;border-radius:var(--r3);font-size:21px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r3);padding:28px;box-shadow:var(--shadow);animation:rise .28s cubic-bezier(.2,.8,.2,1) both}
.card:has(.bar){padding-bottom:0;overflow:clip}
/* A centered action bar (status pages) is not a sticky footer: the card keeps its normal bottom padding under it. */
.card:has(.bar.center){padding-bottom:28px}
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
.foot{margin:16px 0 0;font-size:12.5px;color:var(--faint);text-align:center;text-wrap:balance}
.foot svg{width:13px;height:13px;margin-right:5px;vertical-align:-2px}
.pair{display:flex;align-items:center;justify-content:center;gap:10px;margin:0 0 18px}
.av{width:44px;height:44px;border-radius:var(--r3);display:inline-flex;align-items:center;justify-content:center;font:700 20px/1 Inter,system-ui,sans-serif;color:#fff;background:linear-gradient(135deg,hsl(var(--h) 62% 52%),hsl(calc(var(--h) + 40) 62% 42%))}
.link{display:inline-flex;gap:4px}
.link i{width:4px;height:4px;border-radius:50%;background:var(--line2);animation:pulse 1.4s ease-in-out infinite}
.link i:nth-child(2){animation-delay:.18s}.link i:nth-child(3){animation-delay:.36s}
@keyframes pulse{50%{background:var(--accent)}}
h1{margin:0;font-size:22px;line-height:1.25;font-weight:700;letter-spacing:-.02em;text-align:center;overflow-wrap:anywhere}
h2{margin:0 0 8px;font-size:12.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.sub{display:flex;align-items:center;gap:6px;margin:14px 0 0;font-size:14px;font-weight:600;color:var(--muted)}
p{margin:0 0 12px;overflow-wrap:anywhere}
.lede{margin:6px 0 16px;color:var(--muted);text-align:center;font-size:14.5px}
.fine,.note{font-size:13px;color:var(--faint)}
.note{margin:6px 0 0}
strong{font-weight:650}
small{display:block;color:var(--muted);font-size:13px;font-weight:400}
code{font:12px ui-monospace,Menlo,monospace;background:var(--sunk);padding:1px 5px;border-radius:var(--r1)}
.chips{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin:0 0 16px}
.chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:3px 10px;border-radius:999px;font-size:12.5px;font-weight:550;color:var(--muted);background:var(--sunk)}
.chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chip svg{width:13px;height:13px}
.chip.host span{white-space:normal;overflow-wrap:anywhere;text-overflow:clip}
.chip.ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,transparent)}
.chip.warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 13%,transparent)}
.chip.bad{color:var(--bad);background:color-mix(in srgb,var(--bad) 13%,transparent)}
.callout.risk{border-width:2px}
.bar .risk-go{border:0;background:none;color:var(--muted);font-size:13px;text-decoration:underline;padding:6px 4px;white-space:normal;text-align:left}
.callout{display:flex;gap:10px;align-items:flex-start;margin:0 0 16px;padding:10px 12px;border-radius:var(--r2);font-size:13.5px;border:1px solid var(--line)}
.callout svg{margin-top:2px}
.callout.warn{background:var(--banner-bg);border-color:var(--banner-line)}.callout.warn svg{color:var(--warn)}
.callout.bad{background:color-mix(in srgb,var(--bad) 8%,var(--card));border-color:color-mix(in srgb,var(--bad) 35%,transparent)}.callout.bad svg{color:var(--bad)}
.callout.info{background:var(--accent-soft);border-color:var(--accent-line)}.callout.info svg{color:var(--accent)}
form{margin:0}
.sec{margin:20px 0 0}
.list{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:var(--r3);overflow:hidden}
.proj{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 8px 8px 14px;border-top:1px solid var(--line);transition:background .15s}
.proj:first-child{border-top:0}
.wsg+.wsg{margin-top:14px}.sec .note+.wsg,.sec .note+.wsrow{margin-top:10px}.wsh{margin:0;font-size:13px;font-weight:650;letter-spacing:.02em;text-transform:uppercase;color:var(--muted);overflow-wrap:anywhere}
.wsrow{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:0 0 6px;scroll-margin-top:16px}
.bulk{display:inline-flex;align-items:center;gap:4px;margin-left:auto;font-size:12.5px;color:var(--muted)}
.bulk button{min-height:28px;padding:2px 10px;font-size:12.5px}
.ro-badge{display:inline-block;margin-left:6px;padding:1px 7px;border-radius:999px;font-size:11.5px;font-weight:600;color:var(--muted);background:var(--sunk);vertical-align:1px}
.sec .field{display:flex;flex-direction:column;gap:6px;margin:10px 0;font-size:14px;font-weight:600}
.proj:has(input:is([value=read],[value=write]):checked){background:var(--accent-soft)}
.pname{min-width:0;font-weight:550;overflow-wrap:anywhere}
.pname small{display:inline;font:11.5px ui-monospace,Menlo,monospace;color:var(--faint)}
.seg{flex:none;display:inline-flex;padding:3px;gap:2px;background:var(--sunk);border-radius:var(--r2)}
.seg label{position:relative;display:block;cursor:pointer}
.seg input{position:absolute;inset:0;opacity:0;margin:0;cursor:pointer}
.seg span{display:block;min-width:46px;padding:5px 10px;border-radius:6px;font-size:13px;font-weight:550;text-align:center;color:var(--muted);transition:background .15s,color .15s}
.seg label:hover span{color:var(--fg)}
.seg input:checked+span{background:var(--card);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.12)}
.seg input[value=write]:checked+span,.seg input[value=read]:checked+span{color:var(--fg);background:color-mix(in srgb,var(--accent) 12%,var(--card));box-shadow:inset 0 0 0 1.5px var(--accent)}
.seg input[value=none]:checked+span{box-shadow:inset 0 0 0 1px var(--line2)}
.seg input:focus-visible+span{outline:2px solid var(--accent);outline-offset:1px}
.more{margin:10px 0 0}
.more summary{display:inline-flex;align-items:center;gap:6px;min-height:40px;cursor:pointer;list-style:none;color:var(--accent);font-weight:550;font-size:14px}
.more summary::-webkit-details-marker{display:none}
.more[open] summary svg{transform:rotate(90deg)}
.more summary svg{transition:transform .15s}
.more .inner{padding:6px 0 0}
.newp{display:flex;gap:8px;align-items:center;margin:8px 0 0}
.newp:has(input[type=text]:placeholder-shown)~.newp:has(input[type=text]:placeholder-shown){display:none}
.newp:has(input[type=text]:placeholder-shown) .seg{opacity:.45}
input[type=text],input[type=email],input[type=password],select{font:inherit;font-size:16px;width:100%;min-width:0;min-height:42px;padding:8px 12px;border:1px solid var(--line2);border-radius:var(--r2);background:var(--field);color:var(--fg);outline:none}
/* Dropdowns draw their own chevron, inset like the text (the native arrow sat flush right); no image (CSP). The native
   arrow comes back in Windows high contrast, which drops background images. */
@media(forced-colors:active){select{appearance:auto!important;-webkit-appearance:auto!important;background-image:none!important;padding-right:12px!important}}
select{appearance:none;-webkit-appearance:none;padding-right:38px;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 19px) 50%,calc(100% - 14px) 50%;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
input::placeholder{color:var(--faint);opacity:1}
input[type=text]:focus,input[type=email]:focus,input[type=password]:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.newp input[type=text]{flex:1}
.field{display:block;margin:0 0 12px}
.field>span{display:block;margin:0 0 4px;font-size:13px;font-weight:600;color:var(--muted)}
.fresh optgroup[data-i]{display:none}
.fresh:not(:has(select[name=destination] option[value=new]:checked)) .newname{display:none}
.has-prev:not(:has(input[name=resume][value=new]:checked)) .fresh{display:none}
.aud{display:none;margin:0;font-size:13.5px}
.choice,.check{position:relative;display:flex;gap:12px;align-items:flex-start;margin:0 0 8px;padding:12px 14px;border:1px solid var(--line);border-radius:var(--r3);cursor:pointer;transition:border-color .15s,background .15s}
.choice:hover,.check:hover{border-color:var(--line2)}
.choice:has(input:checked){border-color:var(--accent);background:var(--accent-soft)}
.check{margin:20px 0 0}
.choice input,.check input{flex:none;width:18px;height:18px;margin:2px 0 0;accent-color:var(--accent)}
.choice span,.check span{min-width:0;overflow-wrap:anywhere}
.grant{counter-reset:sel}
.proj input:is([value=read],[value=write]):checked,.newp:has(input[type=text]:not(:placeholder-shown):valid) input:checked{counter-increment:sel}
.n::before{content:counter(sel)}
.count{flex:1;font-size:13px;color:var(--faint)}
.count .some{display:none}
.enter{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
.grant:has(.proj input:is([value=read],[value=write]):checked,.newp input[type=text]:not(:placeholder-shown):valid) .count .some{display:inline}
.grant:has(.proj input:is([value=read],[value=write]):checked,.newp input[type=text]:not(:placeholder-shown):valid) .count .none{display:none}
code.url{overflow-wrap:anywhere;word-break:break-all}
.n{color:var(--fg);font-weight:650}
.bar{position:sticky;bottom:0;z-index:1;display:flex;align-items:center;justify-content:flex-end;gap:8px;margin:20px -28px 0;padding:14px 28px;border-top:1px solid var(--line);background:color-mix(in srgb,var(--sunk) 50%,var(--card));border-radius:0 0 var(--r3) var(--r3)}
button{font:inherit;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:6px 16px;border-radius:var(--r2);border:1px solid var(--line2);background:var(--card);color:var(--fg);font-size:14.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:filter .15s,background .15s,transform .05s}
button:hover{background:var(--sunk)}
button:active{transform:translateY(1px)}
button .pmark{width:18px;height:18px;flex:none}
button.primary{border-color:var(--accent);background:var(--accent);color:var(--on-accent);font-weight:600}
button.primary:hover{background:var(--accent);filter:brightness(1.08)}
a.btnlink{font:inherit;display:inline-flex;align-items:center;justify-content:center;min-height:40px;padding:6px 16px;border-radius:var(--r2);border:1px solid var(--line2);background:var(--card);color:var(--fg);text-decoration:none}
a.btnlink.primary{border-color:var(--accent);background:var(--accent);color:var(--on-accent);font-weight:600}
.or{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:13px;margin:14px 0 4px}.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--line)}
.note+.callout{margin-top:14px}
/* Sign-in forms: one column, 16px between groups, 6px from a label to its field, one 10px radius for fields and buttons. */
.cx-signin,.email-signin{display:flex;flex-direction:column;gap:16px}
.cf-turnstile{min-height:65px;line-height:0}
.cx-signin+.cx-signin{margin-top:8px}
.fld{display:flex;flex-direction:column;gap:6px}.fld label{color:var(--muted);font-weight:550}
.cx-signin :is(input[type=email],input[type=password]),.email-signin :is(input[type=email],input[type=password]){min-height:44px;border-radius:10px}
.cx-signin button,.email-signin button{width:100%;min-height:44px;border-radius:10px}
.cx-links{margin:-4px 0 0;text-align:center}
.cx-signin button.linkbtn,.email-signin button.linkbtn,button.linkbtn{display:inline;width:auto;min-height:0;padding:0;border:0;background:none;color:var(--accent);font:inherit;font-weight:inherit;cursor:pointer}
button.linkbtn:hover{background:none;text-decoration:underline}
:is(.cx-signin,.email-signin)~form .bar{margin-top:24px}
/* The Password / Email me a link switch: a soft track with the picked mode raised, no outline. */
.email-signin .modes{--seg-on:var(--card);display:flex;padding:4px;gap:4px;border-radius:12px}.email-signin .modes label{flex:1}
.email-signin .modes span{padding:8px 10px;border-radius:8px;font-size:14px}
.email-signin .modes input:checked+span{background:var(--seg-on);color:var(--fg);font-weight:600;box-shadow:0 1px 2px rgba(16,16,24,.08),0 1px 6px rgba(16,16,24,.06)}
@media (prefers-color-scheme:dark){.email-signin .modes{--seg-on:#26262c}.email-signin .modes input:checked+span{box-shadow:0 1px 2px rgba(0,0,0,.4)}}
.email-signin:has(input[name=step][value=password]:checked) .link-only,.email-signin:has(input[name=step][value=signin]:checked) .pw-only{display:none}
.state{text-align:center;padding:8px 0}
.state .big{display:inline-flex;align-items:center;justify-content:center;width:52px;height:52px;margin:0 0 14px;border-radius:50%}
.state .big svg{width:26px;height:26px;stroke-width:2.2}
.state.on .big{color:var(--ok);background:color-mix(in srgb,var(--ok) 14%,transparent);animation:pop .35s cubic-bezier(.2,1.4,.4,1) both}
.state.neutral .big{color:var(--muted);background:var(--sunk)}
.state.off .big{color:var(--bad);background:color-mix(in srgb,var(--bad) 12%,transparent)}
.state .lede{margin-bottom:8px}
/* Status pages: actions sit centred under the message, no footer strip. */
.bar.center{position:static;justify-content:center;border-top:0;background:none;margin:8px 0 0;padding:0}
.cx-center{text-align:center;margin:16px 0 0}
/* "Check your email": the code from the email, one box per digit, revealed after a moment. */
.cx-codebox{margin:20px 0 4px;padding:18px 0 0;border-top:1px solid var(--line)}
.cx-codebox.in{animation:cx-fade .25s ease-out both}
@keyframes cx-fade{from{opacity:0;transform:translateY(4px)}}
.cx-codehint{margin:0 0 12px;text-align:center;color:var(--muted);font-size:14px}
.cx-codeform{display:flex;flex-direction:column;align-items:stretch;gap:16px}
.cx-digits{display:flex;justify-content:center;gap:8px}
.cx-digits input.cx-digit{width:46px;min-width:0;height:54px;padding:0;text-align:center;font-size:24px;font-weight:650;font-variant-numeric:tabular-nums;border:1px solid var(--line2);border-radius:10px;background:var(--field);color:var(--fg);outline:none}
.cx-digits input.cx-digit:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.cx-codeform button{min-height:44px;border-radius:10px}
.cx-wait{margin:18px 0 0;text-align:center}
@media (max-width:400px){.cx-digits{gap:6px}.cx-digits input.cx-digit{width:40px;height:50px;font-size:22px}}
@keyframes pop{from{transform:scale(.6);opacity:0}}
@media (max-width:480px){body{justify-content:flex-start;padding-top:max(16px,env(safe-area-inset-top))}.card{padding:22px 18px}.card:has(.bar.center){padding-bottom:22px}.bar{margin:20px -18px 0;padding:12px 18px;flex-wrap:wrap}.count{flex-basis:100%}.bar button{flex:1}h1{font-size:20px}.proj{flex-wrap:wrap}}
@media (pointer:coarse){.seg span{min-height:40px;display:flex;align-items:center;justify-content:center;padding:0 12px}.more summary,button,input[type=text],select{min-height:44px}}
@supports not selector(:has(*)){.fresh optgroup[data-i]{display:block}.newp .seg{opacity:1}.has-prev .fresh h2::after{content:" (used only for Somewhere new)";text-transform:none;letter-spacing:0}.aud{display:block}.count{visibility:hidden}}
form[aria-busy="true"] button{opacity:.6;cursor:wait}</style>${guard}${body2}`, { status, headers: h });
};
errorPage = (msg, status = 400) => page("Cannot connect", cxShell(`<div class="state off"><span class="big" aria-hidden="true">${cxIcon("alert")}</span><h1>Couldn't connect</h1><p class="lede">${esc(msg)}</p><p class="fine">You can close this tab and start again from the app.</p></div>`, false), void 0, status);
oauthJson = (status, body2) => new Response(JSON.stringify(body2), { status, headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" } });
AS_PATHS = /* @__PURE__ */ new Set(["/.well-known/oauth-authorization-server", "/oauth/token", "/oauth/register"]);
RS_META = "/.well-known/oauth-protected-resource/mcp";

// ChatGPT plugin directory domain verification (developers.openai.com/plugins/deploy/submission): the MCP host serves
// the exact token from the OpenAI dashboard as plain text. OPENAI_APPS_CHALLENGE is the installation's own value (a
// Worker var, never in code); unset or not a plain token answers 404, as before. The token is public by design.
const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";
function openaiAppsChallenge(req, env) {
  const v = typeof env?.OPENAI_APPS_CHALLENGE === "string" ? env.OPENAI_APPS_CHALLENGE.trim() : "";
  if (!/^[A-Za-z0-9._~+\/=-]{8,512}$/.test(v)) {
    // Set but unusable: say so (never the value itself), so a failed dashboard verification has a visible cause.
    if (v) console.error("openai_apps_challenge_invalid " + JSON.stringify({ length: v.length }));
    return null;
  }
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  return new Response(req.method === "HEAD" ? null : v, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

/**
 * A branded status page (sign-in errors, "check your email") in the consent pages' look: mark, card, icon, heading,
 * message and link-style actions [{ href, label, primary? }]. Same-origin hrefs only.
 */
function statusPage(title, msg, { status = 200, icon = "alert", actions = [], headers } = {}) {
  const links = actions.filter((a) => typeof a.href === "string" && a.href.startsWith("/") && !a.href.startsWith("//"))
    .map((a) => `<a class="btnlink${a.primary ? " primary" : ""}" href="${esc(a.href)}">${esc(a.label)}</a>`).join("");
  return page(title, cxShell(`<div class="state${icon === "alert" ? " off" : icon === "check" ? " on" : " neutral"}"><span class="big" aria-hidden="true">${cxIcon(icon)}</span><h1>${esc(title)}</h1><p class="lede">${esc(msg)}</p></div>${links ? `<div class="bar center">${links}</div>` : ""}`, false), headers, status);
}
/** "Set a new password" form (app host, after a reset link): posts mode=set with the single-use handle. */
function setPasswordPage({ handle, email, min, error = null, status = 200, headers }) {
  return page("Set a new password", cxShell(`<h1>Set a new password</h1><p class="lede">For ${esc(email ?? "your account")}. Use at least ${Number(min)} characters; a long passphrase is easiest.</p>${cxErr(error)}
<form method="post" action="/auth/password"><input type="hidden" name="mode" value="set"><input type="hidden" name="handle" value="${esc(handle)}"><input type="hidden" name="email" value="${esc(email ?? "")}" autocomplete="username"><label class="fine" for="cx-newpw">New password</label><input id="cx-newpw" name="password" type="password" required minlength="${Number(min)}" maxlength="128" autocomplete="new-password" style="width:100%;min-height:44px;margin:4px 0 12px"><button class="primary" style="width:100%">Save password and sign in</button></form>`, false), headers, status);
}
const cxPage = (...a) => page(...a);
export { MAX_CONN_PROJECTS, SCOPES, _servers, clientFacts, cxErr, cxGrantPage, cxPage, cxShell, cxStart, esc, watchedBrands, setPasswordPage, cleanConnectionName, handleOAuthHost, liveConnection, livePublisher, originFor, servers, statusPage };
