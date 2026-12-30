import { accountSummary } from "./account.js";
import { cleanupDeviceRequests, deviceAction } from "./cli/device.js";
import { handleAgentConnectPage } from "./cli/agent-connect.js";
import { agentCatalog } from "./onboarding/agents.js";
import { directoryLinks, onboardingStatus, refreshWelcome, startOnboarding, updateOnboarding } from "./onboarding/service.js";
import { TEXT_WRITE_BODY_BYTES } from "./text-limits.js";
import { adapters, afterResponse, notify, resolveAdapters, withAdapters, withWaitUntil } from "./adapters.js";
import { PASSWORD_MIN } from "./identity/password.js";
import { principalForIdentity } from "./identity/accounts.js";
import { UTM, parseSignupSource, recordSignup } from "./identity/signup-source.js";
import { appSignupRoute, browserSignInEnabled, checkEmailPage, consentSession, passwordStart, signinCallback, signinChoices, signinStart } from "./identity/browser.js";
import { TURNSTILE_ORIGIN, turnstileSiteKey } from "./identity/turnstile.js";
import { disableAppClient, listAppClients, registerAppClient, revokePublisher, setPublisherSharing, updateAppClient } from "./api/app-clients.js";
import { createApiKey, listApiKeys, replaceApiKey, revokeApiKey, setApiKeyScope } from "./api/credentials.js";
import { handleV1, isV1Path } from "./api/v1.js";
import { HOST_SESSION_COOKIE, SESSION_COOKIE, authenticate, enforceRate, rateLimit, requireCsrf, requireHuman, sessionCookie } from "./auth.js";
import { exportBackup, importBackup, restoreBackup } from "./backup.js";
import { pruneExpiredRows, reconcileUploads, recordDbSize } from "./cleanup.js";
import { rebuildSearchIndex } from "./search/indexing.js";
import { EDITOR_JS, EDITOR_JS_SHA256 } from "./editor-bundle.js";
import { DIAGRAM_JS, DIAGRAM_JS_SHA256 } from "./diagram-bundle.js";
import { RENDER_CSP, htmlRefs, renderHtmlDocument } from "./html.js";
import { WEB_ROUTE } from "./links.js";
import { requireWorkspaceRole, visibleProjects } from "./tenancy.js";
import { withRequestMemo, workspaceUsage } from "./limits.js";
import { RESERVED_HANDLES, addressLinksResponse, resolveProjectRef } from "./paths.js";
import { imageRefs, renderMarkdown } from "./markdown.js";
import { getRenderSource } from "./render-source.js";
import { handleMcp } from "./mcp.js";
import { listAccess, listConnections, renameConnection, revokeConnection, revokeConnectionById, setConnectionProjects } from "./oauth/connections.js";
import { handleFileTransfer } from "./oauth/mcp.js";
import { handleOAuthHost, originFor, statusPage } from "./oauth/server.js";
import { serveIcon, servePwa, serveShellVersion, shellVersion } from "./pwa.js";
import { VIEW_LINK_TTL_MS, contentFrameSources, contentOrigin, createViewLink, handleContentHost, hasContentHost, hasContentWildcard, isContentHost, projectMedia, resolveOpenTarget, viewLinkRedirect, wantsContentHost } from "./view-links.js";
import { deleteProject, listDeletedProjects, purgeDueProjects, purgeProjectNow, restoreProject } from "./project-deletion.js";
import { createProjectInvite, listProjectShares, removeProjectMember, revokeProjectInvite, setProjectMemberRole } from "./project-sharing.js";
import { createDocumentShare, listDocumentShares, revokeDocumentShare, serveDocumentShareContent, serveDocumentSharePage } from "./document-shares.js";
import { purgeDeletingWorkspaces } from "./workspace-purge.js";
import { acceptInvite, createInvite, createWorkspace, deleteWorkspace, listMembers, listWorkspaces, multiUser, previewInvite, removeMember, revokeInvite, setMemberRole, updateWorkspace } from "./workspaces.js";
import { __name } from "./runtime.js";
import { IMAGE_TYPES, VIDEO_TYPES, addComment, appConnectEnabled, chQuery, cleanupChanges, createFile, createFolder, createFromTemplate, createGrant, createMarkdown, createProject, updateProject, diffRevisions, getArtifact, history, listArtifacts, listAudit, listChanges, listComments, listFolders, listGrants, listProjects, listTemplates, metaHistory, previewTemplate, readRecords, readTextChunk, requireAppConnect, restoreMetadata, restoreRevision, rsQuery, rsReady, rtQuery, saveAsTemplate, saveFile, saveMarkdown, searchArtifacts, updateGrant, updateMetadata } from "./service.js";
import { APP_CSS, APP_HTML, APP_JS } from "./ui.js";
import { applyReviewSettings, getReviewSettings, listProposals, listReviewGrants, readProposal, reviewProposal, reviewQueue, reviewRevision, serveProposalContent, setReviewGrant, setReviewMode, setReviewSettings, withdrawProposal } from "./review/service.js";
import { serveContent, uploadBegin, uploadFinish, uploadPut } from "./uploads.js";
import { transferArtifact } from "./transfer.js";
import { addFavorite, listFavorites, removeFavorite } from "./favorites/service.js";
import { HttpError, errorBody, errorLogFields, idemKey, json, nowIso, nowMs, randomId, readTextCapped, sha256Hex, str } from "./util.js";
import { fdDelete, fdUpdate } from "./folders.js";

var SEC_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; manifest-src 'self'; worker-src 'self'"
};
const appMedia = (env, pid, refs) => projectMedia(env, pid, refs, (ref) => `/api/projects/${encodeURIComponent(pid)}/artifacts/${encodeURIComponent(ref)}/content`);
/**
 * The app shell's CSP. With the email-link human check on (TURNSTILE_SITE_KEY) and browser sign-in, Cloudflare's
 * Turnstile script and frame are allowed on the shell only; every other response keeps the strict default.
 */
var ADDRESS_ROUTE = /^\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9-]{0,63}(?:\/a\/[A-Za-z0-9_-]{1,64}(?:\/(?:preview|edit|open))?)?\/?$/;
var DIRECT_OPEN_P_ROUTE = /^\/p\/([^/]+)\/a\/([^/]+)\/open\/?$/;
var DIRECT_OPEN_ADDR_ROUTE = /^\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9-]{0,63})\/a\/([A-Za-z0-9_-]{1,64})\/open\/?$/;
/** The site key the app's sign-in card renders, only when an email-link option exists (else no widget, no CSP change). */
function emailTurnstile(env) {
  return browserSignInEnabled(env) && signinChoices(env).some((c) => c.email || c.password) ? turnstileSiteKey(env) : null;
}
function appShellCsp(env) {
  const ts = emailTurnstile(env), frames = contentFrameSources(env);
  if (!ts && !frames.length) return {};
  let csp = SEC_HEADERS["content-security-policy"];
  if (ts) csp = csp.replace("script-src 'self'", `script-src 'self' ${TURNSTILE_ORIGIN}`);
  // Frames: Turnstile's widget, and rendered pages on the user-content host(s).
  return { "content-security-policy": csp.replace("frame-src 'self'", ["frame-src 'self'", ts ? TURNSTILE_ORIGIN : "", ...frames].filter(Boolean).join(" ")) };
}
function hasSessionCookie(req) {
  const h = req.headers.get("cookie") ?? "";
  return h.includes(`${HOST_SESSION_COOKIE}=`) || h.includes(`${SESSION_COOKIE}=`);
}
async function openArtifactRedirect(ctx, env, url, pid, aid, revParam) {
  if (ctx.principal.kind !== "human" || !ctx.sessionHash) throw new HttpError(403, "forbidden", "Direct browser view requires a signed-in browser session");
  const { artifact, revision } = await resolveOpenTarget(ctx, pid, aid, revParam, { allowLargeHtml: hasContentWildcard(env) });
  if (hasContentHost(env)) {
    if (artifact.kind === "html") return viewLinkRedirect(ctx, pid, aid, revision.rev_no, "render", { artifact, ttlMs: VIEW_LINK_TTL_MS.open_render });
    if (artifact.kind === "binary") return viewLinkRedirect(ctx, pid, aid, revision.rev_no, "file", { artifact, ttlMs: VIEW_LINK_TTL_MS.file });
  } else if (artifact.kind === "binary") {
    const revPart = revParam ? `&rev=${encodeURIComponent(revision.rev_no)}` : "";
    return new Response(null, { status: 302, headers: { location: `${url.origin}/api/projects/${encodeURIComponent(pid)}/artifacts/${encodeURIComponent(aid)}/content?open=1${revPart}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  const vPart = revParam ? `?v=${encodeURIComponent(revision.rev_no)}` : "";
  return new Response(null, { status: 302, headers: { location: `${url.origin}/p/${encodeURIComponent(pid)}/a/${encodeURIComponent(aid)}/preview${vPart}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
async function tryBrowserOpen(req, env, url, requestId, projectRef, aid) {
  if (!hasSessionCookie(req)) return null;
  let ctx;
  try { ctx = await authenticate(req, env, requestId); }
  catch (e) { if (e instanceof HttpError && e.status === 401) return null; throw e; }
  await enforceRate(ctx, false);
  const pid = await resolveProjectRef(env, projectRef);
  try {
    return await openArtifactRedirect(ctx, env, url, pid, aid, url.searchParams.get("v") ?? url.searchParams.get("rev"));
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 403)) {
      return statusPage("This item isn't available", "It may have been moved to trash or removed, or this account can't open it.", { status: e.status, actions: [{ href: "/", label: "Go to Agent Library", primary: true }] });
    }
    if (e instanceof HttpError && e.code === "render_too_large") {
      return statusPage("Page too large to show here", e.message, { status: 413, actions: [{ href: `/p/${encodeURIComponent(pid)}/a/${encodeURIComponent(aid)}`, label: "Open in Agent Library", primary: true }] });
    }
    throw e;
  }
}
/** The shell files the installed app caches (docs/offline.md) answer with the shell version, so a download is never a mix of deploys. */
function shellResponse(body, type, extra = {}) {
  return new Response(body, { headers: { "content-type": type, "cache-control": "no-store", "x-shell-version": shellVersion(), ...extra } });
}
const appPage = (env) => shellResponse(APP_HTML, "text/html; charset=utf-8", appShellCsp(env));
function withCookies(res, cookies) {
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}
var htmlEscape = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** The MCP host's root page: static, no cookies or owner content; it names the server, links its icons and the app. */
function mcpHostPage(env, origin, head) {
  const app = env.APP_HOST ? originFor(env.APP_HOST) : null;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Library MCP server</title>
<link rel="icon" type="image/png" sizes="192x192" href="/icons/app-icon-192.png">
<link rel="icon" type="image/png" sizes="512x512" href="/icons/app-icon-512.png">
<link rel="apple-touch-icon" href="/icons/app-apple-180.png">
</head><body>
<h1>Agent Library</h1>
<p>This is the Agent Library MCP server. Connect an MCP client to <code>${htmlEscape(origin)}/mcp</code>.</p>
${app ? `<p><a href="${htmlEscape(app)}/">Open Agent Library</a></p>\n` : ""}</body></html>
`;
  return new Response(head ? null : html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
}
function withSec(res) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SEC_HEADERS)) if (!r.headers.has(k)) r.headers.set(k, v);
  return r;
}
// App JSON request bodies: 2 MiB except document/data create and save (11 MiB).
var APP_BODY_BYTES = 2 * 1024 * 1024;
// Backup import request bodies: also 2 MiB of UTF-8 bytes (refused with backup_too_large).
var BACKUP_IMPORT_BYTES = 2 * 1024 * 1024;
async function body(req, maxBytes = APP_BODY_BYTES) {
  const t = await readTextCapped(req, maxBytes);
  if (t === null) throw new HttpError(413, "too_large", `Request body exceeds ${maxBytes / 1048576} MiB request-size limit`);
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    throw new HttpError(400, "invalid_json", "Malformed JSON");
  }
}
var out = (r, dflt = 200) => r && typeof r.status === "number" && "body" in r ? json(r.body, r.status) : json(r, dflt);
async function devLogin(req, env, url) {
  if (!env.LOCAL_DEV_LOGIN || !["localhost", "127.0.0.1"].includes(url.hostname)) throw new HttpError(404, "not_found", "Not found");
  const b = await body(req);
  const supplied = await sha256Hex(String(b.passphrase ?? ""));
  if (supplied !== await sha256Hex(env.LOCAL_DEV_LOGIN)) throw new HttpError(401, "unauthenticated", "Bad passphrase");
  // Local development only: `user` picks a synthetic person (default "owner"), so multi-user flows can be tested.
  // Each gets the email <user>@example.test (used to match invitations) and a personal workspace (migration trigger).
  const user = b.user === void 0 ? "owner" : str(b.user, "user", 32);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(user)) throw new HttpError(400, "invalid_input", "user must be lower-case letters, digits or -");
  let p = await env.DB.prepare("SELECT id FROM principals WHERE issuer = 'local-dev' AND subject = ?").bind(user).first("id");
  if (!p) {
    p = randomId("hum");
    const label = user === "owner" ? "Owner" : user.charAt(0).toUpperCase() + user.slice(1);
    await env.DB.prepare("INSERT INTO principals (id, kind, issuer, subject, label, created_at, email) VALUES (?, 'human', 'local-dev', ?, ?, ?, ?)").bind(p, user, label, nowIso(), `${user}@example.test`).run();
  }
  const sid = randomId("ses", 32);
  const csrf = randomId("csrf", 18);
  await env.DB.prepare("INSERT INTO sessions (id_hash, principal_id, csrf, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(sid), p, csrf, nowMs() + 8 * 36e5).run();
  return withCookies(json({ ok: true, csrf }), sessionCookie(url, sid, 28800));
}
async function accessLogin(req, env, url) {
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "bad_origin", "Cross-origin requests are not allowed");
  const identity = adapters(env).identity;
  const id = await identity.login(req, env);
  if (!id) throw new HttpError(401, "access_not_configured", "Hosted identity is not configured");
  let p;
  if (identity.multiUser?.(env) && id.emailVerified !== undefined) {
    let source = null;
    try {
      const b = await body(req);
      source = parseSignupSource(b?.src);
    } catch {}
    const who = await principalForIdentity(env, id);
    if (who.created) await recordSignup(env, who.principalId, id.email, { method: "account", surface: "app", source });
    p = { id: who.principalId };
  } else {
    p = await env.DB.prepare("SELECT id, kind FROM principals WHERE issuer = ? AND subject = ?").bind(id.issuer, id.subject).first();
    if (p && p.kind !== "human") throw new HttpError(403, "forbidden", "Not a human principal");
    if (!p) {
      const owners = (await env.DB.prepare("SELECT id FROM principals WHERE kind = 'human' AND issuer = ?").bind(id.issuer).all()).results;
      if (owners.length > 1) throw new HttpError(409, "identity_changed", "This sign-in has a new Access user ID and the owner account is ambiguous. No account was created.");
      if (owners.length === 1) {
        await env.DB.prepare("UPDATE principals SET subject = ? WHERE id = ?").bind(id.subject, owners[0].id).run();
        console.log("owner_subject_relinked", owners[0].id);
        p = { id: owners[0].id };
      }
    }
    if (!p) {
      p = { id: randomId("hum") };
      await env.DB.prepare("INSERT INTO principals (id, kind, issuer, subject, label, created_at) VALUES (?, 'human', ?, ?, 'Owner', ?)").bind(p.id, id.issuer, id.subject, nowIso()).run();
    }
    // Keep the verified sign-in email current (matches workspace invitations). Never used for authorization.
    if (id.email) await env.DB.prepare("UPDATE principals SET email = ? WHERE id = ? AND email IS NOT ?").bind(String(id.email).toLowerCase(), p.id, String(id.email).toLowerCase()).run();
  }
  const sid = randomId("ses", 32);
  const csrf = randomId("csrf", 18);
  await env.DB.prepare("INSERT INTO sessions (id_hash, principal_id, csrf, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(sid), p.id, csrf, nowMs() + 30 * 864e5).run();
  return withCookies(json({ ok: true, csrf }), sessionCookie(url, sid, 2592000));
}
/** Project ids the authenticated caller can open (people: every visible project; agents: their grant's project). */
async function openableProjects(ctx) {
  if (ctx.principal.kind !== "human") return ctx.grant?.project_id ? [ctx.grant.project_id] : [];
  return (await visibleProjects(ctx.env, ctx.principal.id)).map((p) => p.id);
}
// Per-IP limit for the app host's sign-in callback and sign-up routes (30 a minute, OAUTH_RATE_MULTIPLIER scales it as on
// the OAuth host).
async function authRate(env, req, k, times = 1) {
  const mult = env.OAUTH_RATE_MULTIPLIER && /^\d{1,6}$/.test(env.OAUTH_RATE_MULTIPLIER) ? Number(env.OAUTH_RATE_MULTIPLIER) : 1;
  await rateLimit(env, `${k}:${req.headers.get("cf-connecting-ip") ?? "local"}`, 30 * times * mult);
}
async function route3(req, env, url, requestId, seen = {}) {
  const path = url.pathname;
  const m = req.method;
  if (m === "GET") {
    const om = DIRECT_OPEN_P_ROUTE.exec(path);
    if (om) {
      let pidRef = om[1], aidRef = om[2];
      try { pidRef = decodeURIComponent(pidRef); aidRef = decodeURIComponent(aidRef); } catch {}
      const direct = await tryBrowserOpen(req, env, url, requestId, pidRef, aidRef);
      if (direct) return direct;
      return appPage(env);
    }
  }
  if (m === "GET" && (path === "/" || path === "/index.html" || WEB_ROUTE.test(path) || /^\/invite\/p?inv_[A-Za-z0-9_-]{20,80}$/.test(path))) return appPage(env);
  const dshPage = /^\/s\/(shr_[A-Za-z0-9_-]{20,80})$/.exec(path);
  if (dshPage && m === "GET") return serveDocumentSharePage(req, env, url, dshPage[1]);
  const dshContent = /^\/s\/(shr_[A-Za-z0-9_-]{20,80})\/content$/.exec(path);
  if (dshContent && (m === "GET" || m === "HEAD")) return serveDocumentShareContent(req, env, url, dshContent[1]);
  if (m === "GET" && path === "/shell-version") return serveShellVersion();
  if (m === "GET" && path === "/app.js") return shellResponse(APP_JS, "text/javascript; charset=utf-8");
  if (m === "GET" && (path === "/manifest.webmanifest" || path === "/sw.js" || path.startsWith("/icons/"))) {
    const r = servePwa(path);
    if (r) return r;
  }
  if (m === "GET" && path === "/favicon.ico") return serveIcon(path);
  if (m === "GET" && path === "/app.css") return shellResponse(APP_CSS, "text/css; charset=utf-8");
  if (m === "GET" && path === `/editor.${EDITOR_JS_SHA256.slice(0, 16)}.js`)
    return new Response(EDITOR_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } });
  if (m === "GET" && path === `/diagram.${DIAGRAM_JS_SHA256.slice(0, 16)}.js`)
    return new Response(DIAGRAM_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } });
  if (path === "/mcp") return handleMcp(req, env, requestId, url.origin);
  if (m === "GET" && path.startsWith("/.well-known/oauth-protected-resource"))
    return json({
      resource: url.origin + "/mcp",
      authorization_servers: [],
      bearer_methods_supported: ["header"],
      resource_documentation: "Prototype: project-scoped bearer grants issued by the owner. OAuth authorization server not yet configured."
    });
  if (m === "POST" && path === "/auth/dev-login") return devLogin(req, env, url);
  if (m === "POST" && path === "/auth/access-login") return accessLogin(req, env, url);
  // Optional policy links on the sign-in page (PRIVACY_URL, TERMS_URL): an https URL or a same-origin path; anything
// else is ignored.
const legalUrl = (v) => typeof v === "string" && v.length <= 300 && (/^https:\/\/[^\s"'<>]+$/.test(v) || /^\/[A-Za-z0-9._~\/-]*$/.test(v) && !v.startsWith("//")) ? v : null;
function legalLinks(env) {
  const privacy = legalUrl(env.PRIVACY_URL), terms = legalUrl(env.TERMS_URL);
  return privacy || terms ? { privacy, terms } : null;
}
// How this installation signs people in (public; the browser app picks its sign-in screen from it).
  if (m === "GET" && path === "/auth/methods") return json({ redirect: browserSignInEnabled(env), choices: signinChoices(env), password_min: PASSWORD_MIN, turnstile_site_key: emailTurnstile(env), legal: legalLinks(env), access: adapters(env).identity.enabled(env), external_account: adapters(env).identity.externalAccount?.(env) ?? null, local: !!env.LOCAL_DEV_LOGIN && ["localhost", "127.0.0.1"].includes(url.hostname) }, 200, { "cache-control": "no-store" });
  if ((m === "GET" || m === "POST") && path === "/auth/signin") return signinStart(req, env, url);
  if (m === "GET" && path === "/auth/callback") { await authRate(env, req, "authcb"); return signinCallback(req, env, url); }
  if (m === "POST" && path === "/auth/password") return passwordStart(req, env, url);
  if (m === "GET" && path === "/auth/check-email" && browserSignInEnabled(env)) return checkEmailPage(url);
  if (m === "GET" && path === "/auth/consent-session" && browserSignInEnabled(env)) return consentSession(req, env, url);
  if (path === "/auth/signup-wait.js" || path.startsWith("/auth/signup/")) {
    // Per IP, like the OAuth host: status polls on their own counter, so a waiting tab never uses up the rest.
    if (path.startsWith("/auth/signup/")) await authRate(env, req, path === "/auth/signup/status" ? "authsgnst" : "authsgn", path === "/auth/signup/status" ? 10 : 1);
    const r = await appSignupRoute(req, env, url); if (r) return r;
  }
  const origin = req.headers.get("origin");
  // A plain form on one of the installation's own pages posts `Origin: null` (the app sends no-referrer), so outside
  // /api/ that counts as same-origin when the browser says so (Sec-Fetch-Site can't be set by a page), as sign-in does.
  const nullSameOrigin = origin === "null" && !path.startsWith("/api/") && req.headers.get("sec-fetch-site") === "same-origin";
  if (origin && origin !== url.origin && !nullSameOrigin) throw new HttpError(403, "bad_origin", "Cross-origin requests are not allowed");
  const tm = /^\/api\/transfers\/([A-Za-z0-9_-]+)$/.exec(path);
  if (tm && m === "PUT") return uploadPut(req, env, requestId, tm[1]);
  if (!path.startsWith("/api/")) return extraRoute(req, env, url, requestId, null).catch(async (e) => {
    // Project addresses (/<handle>/<slug>[/a/<doc>[/preview|edit|open]]) open the app (or redirect straight to
    // CONTENT_HOST for /open when already signed in), unless an installation route claimed the path first.
    if (e instanceof HttpError && e.status === 404 && m === "GET" && ADDRESS_ROUTE.test(path) && !RESERVED_HANDLES.has(path.split("/")[1])) {
      const am = DIRECT_OPEN_ADDR_ROUTE.exec(path);
      if (am) {
        const direct = await tryBrowserOpen(req, env, url, requestId, `${am[1]}/${am[2]}`, am[3]);
        if (direct) return direct;
      }
      return appPage(env);
    }
    const notFoundPage = e instanceof HttpError && e.status === 404 ? pageNotFound(req, url) : null;
    if (notFoundPage) return notFoundPage;
    throw e;
  });
  const ctx = await authenticate(req, env, requestId);
  seen.ctx = ctx;
  if (m !== "GET" && m !== "HEAD") requireCsrf(ctx, req);
  await enforceRate(ctx, m !== "GET" && m !== "HEAD");
  const key = () => idemKey(req.headers.get("idempotency-key"));
  const seg = path.split("/").slice(2);
  if (seg[0] === "cli" && seg[1] === "device" && seg[2] && seg.length <= 4) {
    requireHuman(ctx);
    if (seg.length === 3 && m === "GET") return json(await deviceAction(ctx, seg[2], "read"));
    if (seg.length === 4 && m === "POST" && ["approve", "deny"].includes(seg[3]))
      return json(await deviceAction(ctx, seg[2], seg[3], await body(req, 4096)), seg[3] === "approve" ? 201 : 200);
    throw new HttpError(405, "method_not_allowed", "Method not allowed");
  }
  if (seg[0] === "search" && seg[1] === "status" && seg.length === 2 && m === "GET") { requireHuman(ctx); return json({ready: await rsReady(env)}); }
  if (seg[0] === "search" && seg.length === 1 && m === "GET") { requireHuman(ctx); return json(await searchArtifacts(ctx, rsQuery(url.searchParams))); }
  if (seg[0] === "me" && m === "GET") return json({ principal: ctx.principal, csrf: ctx.csrf ?? null, directory: directoryLinks(ctx.env), api_base: ctx.env.MCP_HOST ? originFor(ctx.env.MCP_HOST) + "/v1" : null, multi_user: multiUser(ctx.env), content_host: hasContentHost(ctx.env), content_scripts: hasContentWildcard(ctx.env) });
  if (seg[0] === "account" && seg.length === 1 && m === "GET") return json(await accountSummary(ctx));
  if (seg[0] === "logout" && m === "POST") {
    requireHuman(ctx);
    // Only this browser's session: the person's other devices stay signed in.
    await env.DB.prepare("UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL").bind(nowMs(), ctx.sessionHash).run();
    let extraCookies = [];
    try { extraCookies = (await adapters(env).identity.logout?.(req, env)) ?? []; }
    catch (err) { console.error("identity_logout_failed", err?.message ?? String(err)); }
    return withCookies(json({ ok: true }), [...sessionCookie(url, "", 0), "al_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0", ...extraCookies]);
  }
  if (seg[0] === "workspaces") {
    if (seg.length === 1 && m === "GET") return json(await listWorkspaces(ctx));
    if (seg.length === 1 && m === "POST") return json(await createWorkspace(ctx, await body(req)), 201);
    const wid = str(seg[1], "workspace", 80);
    if (seg.length === 2 && m === "PATCH") return json(await updateWorkspace(ctx, wid, await body(req)));
    if (seg.length === 2 && m === "DELETE") return json(await deleteWorkspace(ctx, wid, await body(req)));
    if (seg[2] === "members" && seg.length === 3 && m === "GET") return json(await listMembers(ctx, wid));
    if (seg[2] === "members" && seg.length === 4 && m === "PATCH") return json(await setMemberRole(ctx, wid, str(seg[3], "member", 80), await body(req)));
    if (seg[2] === "members" && seg.length === 4 && m === "DELETE") return json(await removeMember(ctx, wid, str(seg[3], "member", 80)));
    if (seg[2] === "import" && seg.length === 3 && m === "POST") {
      // Backups embed files as base64; the request cap is 2 MiB (about 1.5 MB of files). Larger projects need a
      // streamed import (later); say so clearly instead of a generic 413. readTextCapped counts bytes and never buffers
      // past the cap; it drains the rest (bounded) so HTTP/1 clients receive the error rather than a reset.
      const raw = await readTextCapped(req, BACKUP_IMPORT_BYTES);
      if (raw === null) throw new HttpError(413, "backup_too_large", "This backup is larger than 2 MB, the import limit for now. Split the project or remove large files first.");
      let parsed; try { parsed = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, "invalid_json", "Malformed JSON"); }
      const k = req.headers.get("idempotency-key");
      return json(await importBackup(ctx, wid, parsed, k ? idemKey(k) : null, k ? await sha256Hex(raw) : ""), 201);
    }
    if (seg[2] === "invites" && seg.length === 3 && m === "POST") return json(await createInvite(ctx, wid, await body(req), url.origin), 201);
    if (seg[2] === "deleted-projects" && seg.length === 3 && m === "GET") return json(await listDeletedProjects(ctx, wid));
    if (seg[2] === "usage" && seg.length === 3 && m === "GET") { const w = await requireWorkspaceRole(ctx, wid, "viewer", true); return json(await workspaceUsage(env, wid, w.role)); }
    if (seg[2] === "invites" && seg.length === 5 && seg[4] === "revoke" && m === "POST") return json(await revokeInvite(ctx, wid, str(seg[3], "invite", 80)));
    throw new HttpError(404, "not_found", "Not found");
  }
  if (seg[0] === "invites" && seg.length === 2 && seg[1] === "preview" && m === "POST") return json(await previewInvite(ctx, await body(req)));
  if (seg[0] === "invites" && seg.length === 2 && seg[1] === "accept" && m === "POST") return json(await acceptInvite(ctx, await body(req)));
  if (seg[0] === "restore" && m === "POST") return json(await restoreBackup(ctx, await body(req)), 201);
  if (seg[0] === "access" && seg.length === 1 && m === "GET") return json(await listAccess(ctx));
  // Onboarding (docs/onboarding.md): progress is derived; POST start makes the starter project and welcome document.
  if (seg[0] === "onboarding") {
    const links = { appUrl: env.APP_HOST ? originFor(env.APP_HOST) : "", mcpUrl: env.MCP_HOST ? originFor(env.MCP_HOST) : "" };
    // The welcome document's checklist is brought up to date after the response (it doesn't change the answer).
    if (seg.length === 1 && m === "GET") { const st = await onboardingStatus(ctx); await afterResponse(env, refreshWelcome(ctx, links, st).catch((e) => console.error("onboarding_refresh_failed", e?.name ?? "Error"))); return json({ ...st, catalog: agentCatalog({ mcpUrl: links.mcpUrl, directory: st.directory }) }); }
    if (seg.length === 1 && m === "PATCH") return json(await updateOnboarding(ctx, await body(req, 4096)));
    // Also returns the updated status (as GET), so the page doesn't need another round trip.
    if (seg.length === 2 && seg[1] === "start" && m === "POST") { const made = await startOnboarding(ctx, links); const st = await onboardingStatus(ctx); return json({ ...made, status: { ...st, catalog: agentCatalog({ mcpUrl: links.mcpUrl, directory: st.directory }) } }, 201); }
    throw new HttpError(404, "not_found", "Not found");
  }
  if (seg[0] === "connections" && seg.length === 3 && seg[2] === "revoke" && m === "POST") return json(await revokeConnectionById(ctx, str(seg[1], "connection", 80), await body(req)));
  if (seg[0] === "connections" && seg.length === 3 && seg[2] === "projects" && m === "PUT") return json(await setConnectionProjects(ctx, str(seg[1], "connection", 80), await body(req)));
  if (seg[0] === "connections" && seg.length === 3 && seg[2] === "projects" && m === "PATCH") return json(await setConnectionProjects(ctx, str(seg[1], "connection", 80), await body(req), true));
  if (seg[0] === "connections" && seg.length === 2 && m === "PATCH") return json(await renameConnection(ctx, str(seg[1], "connection", 80), await body(req)));
  if (seg[0] === "api-keys") {
    if (seg.length === 1 && m === "GET") return json(await listApiKeys(ctx));
    if (seg.length === 1 && m === "POST") return json(await createApiKey(ctx, await body(req)), 201);
    const kid = str(seg[1], "key", 64);
    if (seg.length === 3 && seg[2] === "replace" && m === "POST") return json(await replaceApiKey(ctx, kid, await body(req)), 201);
    if (seg.length === 3 && seg[2] === "scope" && m === "PUT") return json(await setApiKeyScope(ctx, kid, await body(req)));
    if (seg.length === 3 && seg[2] === "revoke" && m === "POST") return json(await revokeApiKey(ctx, kid));
    throw new HttpError(404, "not_found", "Not found");
  }
  if (seg[0] === "app-clients") {
    if (seg.length === 1 && m === "GET") return json(await listAppClients(ctx));
    if (seg.length === 1 && m === "POST") return json(await registerAppClient(ctx, await body(req)), 201);
    if (seg.length === 3 && seg[2] === "disable" && m === "POST") return json(await disableAppClient(ctx, str(seg[1], "app", 64)));
    if (seg.length === 2 && m === "PUT") return json(await updateAppClient(ctx, str(seg[1], "app", 64), await body(req)));
    throw new HttpError(404, "not_found", "Not found");
  }
  if (seg[0] === "favorites") {
    // A person's favorites, shared by every client they use (favorites/service.js).
    requireHuman(ctx);
    if (seg.length === 1 && m === "GET") return json(await listFavorites(ctx), 200, { "cache-control": "no-store" });
    if (seg.length === 3 && m === "PUT") return json(await addFavorite(ctx, seg[1], seg[2]));
    if (seg.length === 3 && m === "DELETE") { await removeFavorite(ctx, seg[1], seg[2]); return new Response(null, { status: 204 }); }
    throw new HttpError(seg.length === 1 || seg.length === 3 ? 405 : 404, seg.length === 1 || seg.length === 3 ? "method_not_allowed" : "not_found", seg.length === 1 || seg.length === 3 ? "Method not allowed" : "Not found");
  }
  if (seg[0] === "review-queue" && seg.length === 1 && m === "GET") return json(await reviewQueue(ctx));
  if (seg[0] === "review-grants" && seg.length === 1 && m === "GET") return json(await listReviewGrants(ctx));
  if (seg[0] === "review-grants" && seg.length === 1 && m === "PUT") return json(await setReviewGrant(ctx, await body(req)));
  if (seg[0] === "publishers" && seg.length === 3 && seg[2] === "revoke" && m === "POST") return json(await revokePublisher(ctx, str(seg[1], "publisher", 64)));
  if (seg[0] === "publishers" && seg.length === 3 && seg[2] === "sharing" && m === "PUT") return json(await setPublisherSharing(ctx, str(seg[1], "publisher", 64), await body(req)));
  if (seg[0] !== "projects") return extraRoute(req, env, url, requestId, ctx);
  if (seg.length === 1) {
    if (m === "GET") return json(await listProjects(ctx));
    if (m === "POST") return json(await createProject(ctx, await body(req)), 201);
  }
  // A project id, or its address <handle>/<slug> sent as one segment (handle%2Fslug).
  const pid = await resolveProjectRef(env, str(seg[1], "project", 110));
  const rest = seg.slice(2);
  if (rest.length === 0 && m === "PATCH") return json(await updateProject(ctx, pid, await body(req)));
  if (rest.length === 0 && m === "DELETE") return json(await deleteProject(ctx, pid, await body(req)));
  if (rest.length === 1 && rest[0] === "restore" && m === "POST") return json(await restoreProject(ctx, pid));
  if (rest.length === 1 && rest[0] === "purge" && m === "POST") return json(await purgeProjectNow(ctx, pid, await body(req)));
  if (rest[0] === "grants") {
    if (rest.length === 1 && m === "GET") return json(await listGrants(ctx, pid));
    if (rest.length === 1 && m === "POST") return json(await createGrant(ctx, pid, await body(req)), 201);
    if (rest.length === 2 && m === "PATCH") return json(await updateGrant(ctx, pid, rest[1], await body(req)));
  }
  if (rest[0] === "shares") {
    if (rest.length === 1 && m === "GET") return json(await listProjectShares(ctx, pid));
    if (rest.length === 2 && rest[1] === "invites" && m === "POST") return json(await createProjectInvite(ctx, pid, await body(req), url.origin), 201);
    if (rest.length === 3 && rest[1] === "invites" && m === "DELETE") return json(await revokeProjectInvite(ctx, pid, str(rest[2], "invite", 64)));
    if (rest.length === 3 && rest[1] === "members" && m === "PATCH") return json(await setProjectMemberRole(ctx, pid, str(rest[2], "member", 64), await body(req)));
    if (rest.length === 3 && rest[1] === "members" && m === "DELETE") return json(await removeProjectMember(ctx, pid, str(rest[2], "member", 64)));
  }
  if (rest[0] === "changes" && rest.length === 1 && m === "GET") return json(await listChanges(ctx,pid,chQuery(url.searchParams)));
  if (rest[0] === "audit" && m === "GET") return json(await listAudit(ctx, pid));
  if (rest[0] === "folders" && rest.length === 1) {
    if (m === "GET") return json(await listFolders(ctx, pid, { parent: url.searchParams.get("parent") ?? void 0, parent_id: url.searchParams.get("parent_id") ?? void 0 }));
    if (m === "POST") return out(await createFolder(ctx, pid, await body(req), key()));
  }
  if (rest[0] === "folders" && rest.length === 2) {
    const fid = str(rest[1], "folder", 64);
    if (m === "PATCH") return out(await fdUpdate(ctx, pid, fid, await body(req), key()));
    if (m === "DELETE") return out(await fdDelete(ctx, pid, fid));
  }
  if (rest[0] === "connections" && rest.length === 1 && m === "GET") return json(await listConnections(ctx, pid));
  if (rest[0] === "connections" && rest.length === 3 && rest[2] === "revoke" && m === "POST") return json(await revokeConnection(ctx, pid, str(rest[1], "connection", 80)));
  if (rest[0] === "maintenance" && rest[1] === "reconcile-uploads" && m === "POST") {
    requireHuman(ctx);
    await listGrants(ctx, pid);
    return json(await reconcileUploads(env, { projectId: pid, limit: 100 }));
  }
  if (rest[0] === "proposals" && rest.length === 1 && m === "GET") return json(await listProposals(ctx, pid, { artifact_id: url.searchParams.get("artifact_id"), status: url.searchParams.get("status"), cursor: url.searchParams.get("cursor") }));
  if (rest[0] === "proposals" && rest.length === 2 && m === "GET") return json(await readProposal(ctx, pid, rest[1], { contentPath: `/api/projects/${pid}/proposals/${rest[1]}/content` }));
  if (rest[0] === "proposals" && rest.length === 3 && rest[2] === "content" && (m === "GET" || m === "HEAD")) return serveProposalContent(ctx, req, pid, rest[1]);
  if (rest[0] === "proposals" && rest.length === 3 && rest[2] === "withdraw" && m === "POST") return out(await withdrawProposal(ctx, pid, rest[1], key()));
  if (rest[0] === "proposals" && rest.length === 3 && rest[2] === "review" && m === "POST") return out(await reviewProposal(ctx, pid, rest[1], await body(req), key()));
  if (rest[0] === "review-settings" && rest.length === 1 && m === "GET") return json(await getReviewSettings(ctx, pid));
  if (rest[0] === "review-settings" && rest.length === 1 && m === "PUT") return json(await setReviewSettings(ctx, pid, await body(req)));
  if (rest[0] === "review-settings" && rest[1] === "apply" && rest.length === 2 && m === "POST") return json(await applyReviewSettings(ctx, pid, await body(req)));
  if (rest[0] === "templates" && rest.length === 1) {
    if (m === "GET") return json(await listTemplates(ctx, pid, { cursor: url.searchParams.get("cursor"), limit: url.searchParams.get("limit") }));
    if (m === "POST") return out(await saveAsTemplate(ctx, pid, await body(req), key()));
  }
  if (rest[0] === "templates" && rest[1] === "preview" && rest.length === 2 && m === "POST") return json(await previewTemplate(ctx, pid, await body(req)));
  if (rest[0] === "artifacts" && rest[1] === "from-template" && rest.length === 2 && m === "POST") return out(await createFromTemplate(ctx, pid, await body(req), key()));
  if (rest[0] === "backup" && m === "GET") return json(await exportBackup(ctx, pid));
  if (rest[0] === "uploads") {
    if (rest.length === 1 && m === "POST") return out(await uploadBegin(ctx, pid, await body(req), key(), { allowText: true }));
    if (rest.length === 3 && rest[2] === "finish" && m === "POST") return out(await uploadFinish(ctx, pid, rest[1], key()));
  }
  if (rest[0] === "artifacts") {
    if (rest.length === 1 && m === "GET") {
      const kind = url.searchParams.get("kind") ?? void 0, folderId = url.searchParams.get("folder_id") ?? void 0;
      if (kind !== void 0) requireAppConnect(ctx);
      return json(await listArtifacts(ctx, pid, { query: url.searchParams.get("q") ?? void 0, cursor: url.searchParams.get("cursor") ?? void 0, trashed: url.searchParams.get("trashed") === "1", kind, folderId, folder: url.searchParams.get("folder") ?? void 0, recursive: url.searchParams.get("recursive") ?? void 0, withMime: ctx.principal.kind === "human" && url.searchParams.get("include") === "mime" }));
    }
    if (rest.length === 1 && m === "POST") {
      const b = await body(req, TEXT_WRITE_BODY_BYTES);
      if (appConnectEnabled(env)) return out(await createFile(ctx, pid, b, key()));
      if (b?.kind !== void 0 && b.kind !== "markdown" && b.kind !== "html") throw new HttpError(422, "unsupported_kind", "kind must be markdown or html");
      return out(await createMarkdown(ctx, pid, b, key(), b?.kind === "html" ? "html" : "markdown"));
    }
    const aid = str(rest[1], "artifact", 64);
    const sub = rest[2];
    const revQ = url.searchParams.get("rev");
    if (!sub && m === "GET") {
      const r = await getArtifact(ctx, pid, aid, revQ === "reviewed" ? "reviewed" : revQ ? Number(revQ) : void 0);
      return json(r, 200, { etag: `"${r.revision.sha256}"` });
    }
    if (!sub && m === "PUT") return out(appConnectEnabled(env) ? await saveFile(ctx, pid, aid, await body(req, TEXT_WRITE_BODY_BYTES), key()) : await saveMarkdown(ctx, pid, aid, await body(req, TEXT_WRITE_BODY_BYTES), key()));
    if (sub === "records" && m === "GET") {
      const sp = url.searchParams;
      return json(await readRecords(ctx, pid, aid, { from: sp.get("from"), to: sp.get("to"), metric: sp.get("metric"), limit: sp.get("limit"), cursor: sp.get("cursor") }));
    }
    if (!sub && m === "PATCH") return out(await updateMetadata(ctx, pid, aid, await body(req), key()));
    if (sub === "preview" && m === "GET") {
      const r = await getRenderSource(ctx, pid, aid, revQ ? Number(revQ) : void 0, "markdown");
      const src = r.body;
      const media = await appMedia(env, pid, imageRefs(src));
      const html = renderMarkdown(src, (ref) => media(ref));
      return json({ revision: r.revision.rev_no, html, truncated: r.truncated });
    }
    if (sub === "render" && m === "GET") {
      // On a per-project wildcard content domain, HTML streams verbatim from R2 up to TEXT_MAX_BYTES (10 MiB) on
      // its own cookie-less project origin without running the 1 MiB server sanitizer.
      // ?format=url lets the app shell obtain the cross-origin iframe URL before granting allow-scripts, so an
      // allow-scripts iframe never points at APP_HOST.
      if (url.searchParams.get("format") === "url") {
        if (!hasContentWildcard(env) || ctx.principal.kind !== "human" || !ctx.sessionHash) throw new HttpError(400, "invalid_input", "Direct render link requires a signed-in browser session and isolated content domain");
        const r = await resolveOpenTarget(ctx, pid, aid, revQ, { allowLargeHtml: true });
        if (r.artifact.kind !== "html") throw new HttpError(400, "invalid_input", "Not an HTML document");
        const link = await createViewLink(ctx, pid, aid, r.revision.rev_no, "render", { artifact: r.artifact });
        return json({ url: link.url, revision: r.revision.rev_no }, 200, { "cache-control": "no-store" });
      }
      if (wantsContentHost(env, req, ctx) && hasContentWildcard(env)) {
        const r = await resolveOpenTarget(ctx, pid, aid, revQ, { allowLargeHtml: true });
        if (r.artifact.kind !== "html") throw new HttpError(400, "invalid_input", "Not an HTML document");
        return viewLinkRedirect(ctx, pid, aid, r.revision.rev_no, "render", { artifact: r.artifact });
      }
      const r = await getRenderSource(ctx, pid, aid, revQ ? Number(revQ) : void 0, "html");
      // A person's browser opens the page on the user-content host (another site), never on this origin.
      if (wantsContentHost(env, req, ctx)) return viewLinkRedirect(ctx, pid, aid, r.revision.rev_no, "render", { artifact: r.artifact });
      const src = r.body;
      const media = await appMedia(env, pid, htmlRefs(src));
      const page2 = renderHtmlDocument(src, (ref) => media(ref), r.artifact.title);
      return new Response(page2, { status: 200, headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": RENDER_CSP,
        "referrer-policy": "no-referrer",
        "cross-origin-resource-policy": "same-origin",
        "x-frame-options": "SAMEORIGIN",
        "x-revision": String(r.revision.rev_no)
      } });
    }
    if (sub === "open" && m === "GET") {
      try {
        return await openArtifactRedirect(ctx, env, url, pid, aid, revQ ?? url.searchParams.get("v"));
      } catch (e) {
        if (e instanceof HttpError && /text\/html/i.test(req.headers.get("accept") ?? "")) {
          if (e.status === 404 || e.status === 403) return statusPage("This item isn't available", "It may have been moved to trash or removed, or this account can't open it.", { status: e.status, actions: [{ href: "/", label: "Go to Agent Library", primary: true }] });
          if (e.code === "render_too_large") return statusPage("Page too large to show here", e.message, { status: 413, actions: [{ href: `/p/${encodeURIComponent(pid)}/a/${encodeURIComponent(aid)}`, label: "Open in Agent Library", primary: true }] });
        }
        throw e;
      }
    }
    if (sub === "content" && m === "GET" && url.searchParams.get("open") === "1" && url.searchParams.get("download") !== "1" && wantsContentHost(env, req, ctx)) {
      // A PDF opened in a tab: the browser's viewer shows it from the user-content host.
      const r = await getArtifact(ctx, pid, aid, revQ ? Number(revQ) : void 0);
      if (r.revision.mime === "application/pdf") return viewLinkRedirect(ctx, pid, aid, r.revision.rev, "file");
    }
    if (sub === "content" && (m === "GET" || m === "HEAD")) return serveContent(ctx, req, pid, aid, revQ);
    if (sub === "history" && m === "GET") return json(await history(ctx, pid, aid, { cursor: url.searchParams.get("cursor") ?? void 0 }));
    if (sub === "text" && m === "GET") return json(await readTextChunk(ctx, pid, aid, rtQuery(url.searchParams)));
    if (sub === "diff" && m === "GET") return json(await diffRevisions(ctx, pid, aid, url.searchParams.get("from"), url.searchParams.get("to")));
    if (sub === "meta-history" && m === "GET") return json(await metaHistory(ctx, pid, aid, false, url.searchParams.get("cursor") ?? void 0));
    if (sub === "meta-restore" && m === "POST") return out(await restoreMetadata(ctx, pid, aid, await body(req), key()));
    if (sub === "restore" && m === "POST") return out(await restoreRevision(ctx, pid, aid, await body(req), key()));
    if (sub === "transfer" && m === "POST") return out(await transferArtifact(ctx, pid, aid, await body(req), key()));
    if (sub === "review-mode" && rest.length === 3 && m === "PUT") return json(await setReviewMode(ctx, pid, aid, await body(req)));
    if (sub === "revisions" && rest.length === 5 && rest[4] === "review" && m === "POST") return out(await reviewRevision(ctx, pid, aid, Number(rest[3]), await body(req), key()));
    if (sub === "comments" && m === "GET") return json(await listComments(ctx, pid, aid, url.searchParams.get("cursor") ?? void 0));
    if (sub === "comments" && m === "POST") return out(await addComment(ctx, pid, aid, await body(req), key()));
    if (sub === "shares") {
      if (rest.length === 3 && m === "GET") return json(await listDocumentShares(ctx, pid, aid));
      if (rest.length === 3 && m === "POST") return json(await createDocumentShare(ctx, pid, aid, await body(req), url.origin), 201);
      if (rest.length === 4 && m === "DELETE") return json(await revokeDocumentShare(ctx, pid, aid, str(rest[3], "share", 64)));
    }
  }
  return extraRoute(req, env, url, requestId, ctx);
}
__name(route3, "route");
/**
 * Routes an installation adds (hosted: billing, sign-up). Only reached when no core route matched, so they can't
 * shadow or bypass core routes. Under /api/ they get the authenticated ctx (CSRF and rate limits already applied).
 */
async function extraRoute(req, env, url, requestId, ctx) {
  for (const r of adapters(env).routes) {
    if (r.method && r.method !== req.method) continue;
    const hit = typeof r.path === "string" ? r.path === url.pathname : r.path.exec(url.pathname);
    if (!hit) continue;
    if (url.pathname.startsWith("/api/") !== !!ctx) continue;
    // /api/ adapter routes are for people unless the route opts in to agent credentials.
    if (ctx && ctx.principal.kind !== "human" && r.agents !== true) throw new HttpError(403, "forbidden", "People only");
    const res = await r.handler(req, env, { url, requestId, ctx, match: hit === true ? null : hit });
    // Adapter responses can't weaken framing or sniffing protection on the app origin.
    const out = new Response(res.body, res);
    for (const k of ["x-content-type-options", "x-frame-options", "referrer-policy"]) out.headers.set(k, SEC_HEADERS[k]);
    if (!/frame-ancestors 'none'/.test(out.headers.get("content-security-policy") ?? "")) out.headers.set("content-security-policy", SEC_HEADERS["content-security-policy"]);
    return out;
  }
  throw new HttpError(404, "not_found", "Not found");
}
// Paths that are never browser pages: API, MCP, OAuth, well-known, asset and icon paths (anything with a file extension).
var NOT_A_PAGE = /^\/(?:api|v1|mcp|oauth|authorize|\.well-known|assets|icons|files)(?:\/|$)|^\/favicon(?:\.|$)|\.[A-Za-z0-9]{1,8}$/;
/**
 * A browser navigation (GET or HEAD accepting text/html) to an app-host path nothing claimed: /signup and /login go into
 * the app (keeping only the campaign tags, which the app records with sign-up), anything else gets a "Page not found"
 * page. Null otherwise, so API clients keep the JSON 404.
 */
function pageNotFound(req, url) {
  const path = url.pathname;
  if (req.method !== "GET" && req.method !== "HEAD" || !/text\/html/i.test(req.headers.get("accept") ?? "") || NOT_A_PAGE.test(path)) return null;
  const hash = /^\/signup\/?$/.test(path) ? "#/signup" : /^\/login\/?$/.test(path) ? "" : null;
  if (hash !== null) {
    const utm = new URLSearchParams();
    for (const k of UTM) { const v = url.searchParams.get(k); if (v !== null) utm.set(k, v); }
    const q = utm.toString();
    return new Response(null, { status: 302, headers: { location: "/" + (q ? "?" + q : "") + hash, "cache-control": "no-store", vary: "accept" } });
  }
  const res = statusPage("Page not found", "There's nothing at this address. Check the link, or go to your library.", { status: 404, headers: new Headers({ vary: "accept" }), actions: [{ href: "/", label: "Go to Agent Library", primary: true }] });
  return req.method === "HEAD" ? new Response(null, res) : res;
}
/** The Worker for one installation: core plus its adapters (packages/self-host, or the hosted repo). */
function createWorker(adapterConfig = {}) {
  const A = resolveAdapters(adapterConfig);
  // Fail closed: Cloudflare Access is configured but this entry has no sign-in provider, so it would not be enforced.
  const misconfigured = (env) => A.identity.name === "none" && !!(env?.ACCESS_TEAM_DOMAIN || env?.ACCESS_AUD);
  const refuse = () => new Response(JSON.stringify({ error: { code: "misconfigured", message: "This build has no sign-in provider but Access is configured" } }), { status: 500, headers: { "content-type": "application/json" } });
  return {
    scheduled: (ev, env, ctx) => coreWorker.scheduled(ev, withAdapters(env, A), ctx),
    fetch: async (req, env, ctx) => {
      if (misconfigured(env)) return refuse();
      return coreWorker.fetch(req, withWaitUntil(withRequestMemo(withAdapters(env, A)), ctx), ctx);
    }
  };
}
var coreWorker = {
  // Cron: expire abandoned uploads and delete their R2 objects (bounded, idempotent).
  async scheduled(_ev, env, ctx) {
    ctx.waitUntil(cleanupChanges(env));
    ctx.waitUntil(reconcileUploads(env, { limit: 100 }).then((r) => console.log("reconcile", JSON.stringify(r))));
    // Expired sessions, idempotency records past 30 days, audits past AUDIT_RETENTION_DAYS (bounded per run).
    ctx.waitUntil(pruneExpiredRows(env).then((r) => { if (r.sessions || r.idempotency || r.audits) console.log("retention", JSON.stringify(r)); },
      (e) => console.error(JSON.stringify({ event: "retention_failed", message: String(e?.message ?? e).slice(0, 200) }))));
    // Deleted projects past their 30 days (D21): bounded per run, finished by later runs.
    ctx.waitUntil(purgeDueProjects(env).then((r) => { if (r.projects || r.rows || r.files) console.log("project_purge", JSON.stringify({ projects: r.projects, rows: r.rows, files: r.files })); }));
    // Deleted workspaces past their 30 days: their projects are marked due for the purge above (workspace-purge.js).
    ctx.waitUntil(purgeDeletingWorkspaces(env));
    // Search index bootstrap and repair: re-indexes what the completeness probe reports missing (migration 0031 empties the index).
    ctx.waitUntil(rebuildSearchIndex(env).then((r) => { if (r.processed) console.log("search_rebuild", JSON.stringify(r)); },
      (e) => console.error(JSON.stringify({ event: "search_rebuild_failed", message: String(e?.message ?? e).slice(0, 200) }))));
    // CLI sign-in requests expire independently of the long-lived credentials they approved.
    ctx.waitUntil(cleanupDeviceRequests(env));
    // Database size: one log line per run, optional warning at DB_SIZE_WARN_BYTES (cleanup.js recordDbSize never throws).
    ctx.waitUntil(recordDbSize(env));
    // The installation's own periodic work (lifecycle.cron, e.g. hosted onboarding emails). A failure is only logged.
    ctx.waitUntil(Promise.resolve().then(() => adapters(env).lifecycle.cron(env)).catch((e) => console.error("lifecycle_cron_failed", e?.name ?? "Error")));
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const requestId = randomId("req", 9);
    const host = url.host.toLowerCase();
    const e2 = env;
    // The user-content host serves view links only (no cookies, no app or API routes).
    // Not withSec: its X-Frame-Options DENY would stop the app from framing rendered pages (they set frame-ancestors).
    if (isContentHost(env, host)) return handleContentHost(req, env, url);
    if (e2.MCP_HOST && host === e2.MCP_HOST.toLowerCase()) {
      const publisherRoute = env.APP_CONNECT_ENABLED === "1" && /^\/v1\/(publisher|app)(\/|$)/.test(url.pathname);
      if (url.pathname.startsWith("/files/")) return withSec(await handleFileTransfer(req, env, url));
      // The app icon, so connector lists that show a favicon (or serverInfo.icons) find the Agent Library mark here too.
      // HEAD too: favicon fetchers often probe with HEAD before they GET.
      const readOnly = req.method === "GET" || req.method === "HEAD";
      const icon = readOnly && (url.pathname === "/favicon.ico" || url.pathname.startsWith("/icons/")) ? serveIcon(url.pathname) : null;
      if (icon) return withSec(req.method === "HEAD" ? new Response(null, icon) : icon);
      // A static page at the root that names the server and links the icon, for crawlers that read a site's <link rel="icon">.
      if (readOnly && url.pathname === "/") return withSec(mcpHostPage(env, url.origin, req.method === "HEAD"));
      // Plain HTML forms for agents that drive a browser instead of adding an MCP server (cli/agent-connect.js).
      if (url.pathname === "/agent-connect" || url.pathname.startsWith("/agent-connect/")) return withSec(await handleAgentConnectPage(req, env, url));
      if (isV1Path(url.pathname) && !publisherRoute) return withSec(await handleV1(req, env));
      return withSec(await handleOAuthHost(req, e2, ctx, host));
    }
    if (e2.APP_HOST && host !== e2.APP_HOST.toLowerCase())
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    try {
      const seen = {};
      let res = await route3(req, env, url, requestId, seen);
      // Links in API results use project addresses, only for projects this caller can open.
      if (url.pathname.startsWith("/api/") && seen.ctx) res = await addressLinksResponse(env, res, url.pathname, () => openableProjects(seen.ctx));
      res.headers.set?.("x-request-id", requestId);
      return withSec(res);
    } catch (e) {
      if (e instanceof HttpError) {
        const h = { "x-request-id": requestId };
        if (e.status === 429 && e.extra?.retry_after_seconds) h["retry-after"] = String(e.extra.retry_after_seconds);
        return withSec(json(errorBody(e), e.status, h));
      }
      console.error("unhandled", requestId, ...errorLogFields(e));
      return withSec(json({ error: { code: "internal", message: "Internal error", request_id: requestId } }, 500));
    }
  }
};
export { createWorker, notify };
export { directoryLinks, markOnboardingEmail, onboardingEmailCandidates, onboardingEmailToken, onboardingEmailsOff, welcomeMarkdown } from "./onboarding/service.js";
export { planEntitlements, workspaceUsage } from "./limits.js";
export { applyBillingChange, linkBillingCustomer, workspaceBilling } from "./billing.js";
export { requireWorkspaceRole } from "./tenancy.js";
export { HttpError, json } from "./util.js";
