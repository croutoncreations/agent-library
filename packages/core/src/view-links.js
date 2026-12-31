// The user-content host (CONTENT_HOST / CONTENT_WILDCARD_DOMAIN; docs/architecture.md#user-content-host).
// Rendered HTML pages and assets opened directly in the browser are served there, on a separate site with no cookies,
// instead of on the app's origin.
//
// Two isolation levels:
//  - CONTENT_HOST only (single host): HTML is sanitized on the server (1 MiB cap, script-src 'none') and PDFs/files
//    open there with no cookies.
//  - CONTENT_WILDCARD_DOMAIN (per-project subdomains, e.g. p-<hash>.example-usercontent.test): each project gets its own
//    cookie-less browser origin. HTML is streamed verbatim from R2 up to TEXT_MAX_BYTES (10 MiB), inline scripts and
//    SVG work within a strict CSP (connect-src/img-src/media-src/font-src limited to 'self' data: blob:, worker-src
//    'none', form-action 'none', frame-ancestors <APP_HOST>), and relative links (./img.png, ../other.html, art_...)
//    resolve natively against non-trashed artifacts in that same project.
import { authorizeProject, enforceRate, limitsFor, rateLimit } from "./auth.js";
import { getText, readBlob } from "./content-store.js";
import { RENDER_CSP, htmlRefs, renderHtmlDocument } from "./html.js";
import { originFor } from "./oauth/server.js";
import { getRenderSource } from "./render-source.js";
import { IMAGE_TYPES, VIDEO_TYPES, db, loadArtifact } from "./service.js";
import { serveContent } from "./uploads.js";
import { HttpError, errorLogFields, int, nowIso, nowMs, randomId, sha256Hex } from "./util.js";

// A link works for whoever holds it until it expires (like a signed URL), so it is short: a page frame asks for a new
// one each time it opens; direct tabs (/open) and PDF tabs keep their link longer for reading and range requests.
export const VIEW_LINK_TTL_MS = { render: 5 * 60e3, open_render: 10 * 60e3, file: 30 * 60e3 };
const LINK = /^\/c\/(vl_[A-Za-z0-9_-]{20,64})(?:\/(.*))?$/;
const LEGACY_MEDIA = /^m\/(art_[A-Za-z0-9_-]{1,64})$/;
const ART_ID_RE = /^art_[A-Za-z0-9_-]{1,64}$/;
const PROJECT_SUB_RE = /^p-[0-9a-f]{24}$/;
const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;
const MAX_REL_SEGMENTS = 16;
const MAX_REL_PATH_LEN = 512;

const hostOnly = (h) => String(h ?? "").toLowerCase().replace(/:\d+$/, "");
const isLoopbackHost = (h) => /^(127\.0\.0\.1|([a-z0-9-]+\.)*localhost)(:\d+)?$/.test(h);
const schemeOrigin = (h) => `${isLoopbackHost(h) ? "http" : "https"}://${h}`;

// Off unless set to its own host (the same host as the app or agents would give no isolation).
const contentHost = (env) => {
  const c = env?.CONTENT_HOST?.toLowerCase();
  if (!c || !VALID_HOST_RE.test(c)) return null;
  return c !== env.APP_HOST?.toLowerCase() && c !== env.MCP_HOST?.toLowerCase() ? c : null;
};

const SECOND_LEVEL_TLDS = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "mil", "ne", "or", "go", "sch"]);
function registrableSite(host) {
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const sld = parts[parts.length - 2], tld = parts[parts.length - 1];
  if (tld.length === 2 && SECOND_LEVEL_TLDS.has(sld) && parts.length >= 3) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

// Per-project wildcard base domain (e.g. "example-usercontent.test", or "content.localhost:8787" in local tests).
// Must never equal, be an ancestor/descendant of, or share a registrable site with APP_HOST or MCP_HOST, so user
// content never shares cookies or a browser site with the app or agent host (loopback *.localhost uses distinct
// subdomains like content.localhost vs localhost).
export function contentWildcardDomain(env) {
  const d = env?.CONTENT_WILDCARD_DOMAIN?.toLowerCase();
  if (!d || !VALID_HOST_RE.test(d)) return null;
  const dh = hostOnly(d), ah = hostOnly(env.APP_HOST), mh = hostOnly(env.MCP_HOST);
  const loopback = isLoopbackHost(d);
  for (const other of [ah, mh]) {
    if (!other) continue;
    if (dh === other || other.endsWith("." + dh)) return null;
    if (!loopback && (dh.endsWith("." + other) || registrableSite(dh) === registrableSite(other))) return null;
  }
  return d;
}

export const hasContentWildcard = (env) => !!contentWildcardDomain(env);
export const hasContentHost = (env) => !!(contentHost(env) || contentWildcardDomain(env));
export const contentOrigin = (env) => contentHost(env) ? originFor(contentHost(env)) : null;

/** Origins allowed in APP_HOST's `frame-src` CSP directive for user-content iframes. */
export function contentFrameSources(env) {
  const out = [];
  const c = contentHost(env);
  if (c) out.push(originFor(c));
  const d = contentWildcardDomain(env);
  if (d) out.push(`${isLoopbackHost(d) ? "http" : "https"}://*.${d}`);
  return out;
}

/** Deterministic, DNS-safe per-project subdomain label (does not reveal project_id in DNS/SNI). */
export async function projectSubdomainLabel(projectId) {
  return "p-" + (await sha256Hex("project:" + projectId)).slice(0, 24);
}

/** The exact host that serves content for `projectId`, or null when no content host is configured. */
export async function projectContentHost(env, projectId) {
  const d = contentWildcardDomain(env);
  if (d) return `${await projectSubdomainLabel(projectId)}.${d}`;
  return contentHost(env);
}

export function isContentHost(env, host) {
  const h = String(host ?? "").toLowerCase();
  const c = contentHost(env);
  if (c && h === c) return true;
  const d = contentWildcardDomain(env);
  if (d && h.endsWith("." + d)) {
    const sub = h.slice(0, h.length - d.length - 1);
    if (PROJECT_SUB_RE.test(sub)) return true;
  }
  return false;
}

const appOrigin = (env) => env.APP_HOST ? originFor(env.APP_HOST) : "'none'";

/** Image and video files of this project referenced by a document, mapped to the URL that serves them. */
export async function projectMedia(env, pid, refs, urlFor) {
  const ok = new Map();
  if (refs.length) {
    const types = [...IMAGE_TYPES, ...VIDEO_TYPES];
    const q = await env.DB.prepare(
      `SELECT a.id, v.mime FROM artifacts a JOIN revisions v ON v.id = a.head_revision_id
       WHERE a.project_id = ? AND a.trashed_at IS NULL AND v.mime IN (${types.map(() => "?").join(",")}) AND a.id IN (${refs.map(() => "?").join(",")})`
    ).bind(pid, ...types, ...refs).all();
    for (const row of q.results) ok.set(row.id, row.mime);
  }
  return (ref) => { const mime = ok.get(ref); return mime ? { url: urlFor(ref), mime } : null; };
}

/**
 * True when this request is a browser navigation (an iframe or a tab) by a signed-in person and a content host is
 * configured. fetch() calls (the offline copy) and agents keep the app-host response. Browsers that don't send
 * Sec-Fetch-Dest keep today's sandboxed app-host rendering.
 */
export function wantsContentHost(env, req, ctx) {
  if (!hasContentHost(env) || ctx.principal.kind !== "human" || !ctx.sessionHash) return false;
  return ["iframe", "frame", "document"].includes(req.headers.get("sec-fetch-dest") ?? "");
}

const safeSegment = (s) => typeof s === "string" && s.length > 0 && s !== "." && s !== ".." && !/[\/\\\u0000-\u001f\u007f]/.test(s);

/** Virtual relative path segments for an artifact inside /c/<token>/ (folder segments + title or id). */
export function artifactViewSegments(artifact) {
  const folderSegs = typeof artifact?.folder === "string" && artifact.folder
    ? artifact.folder.split("/").filter(safeSegment)
    : [];
  const leaf = safeSegment(artifact?.title) ? artifact.title : String(artifact?.id ?? "file");
  return [...folderSegs, leaf];
}

export function artifactViewPath(artifact) {
  return artifactViewSegments(artifact).map(encodeURIComponent).join("/");
}

/** Parse and validate a subpath after /c/<token>/ into decoded segments; null if invalid/unsafe. */
function parseRelativeSegments(rawSubpath) {
  if (!rawSubpath || rawSubpath.length > MAX_REL_PATH_LEN) return null;
  const parts = rawSubpath.split("/");
  if (parts.length > MAX_REL_SEGMENTS) return null;
  const decoded = [];
  for (const part of parts) {
    if (!part) return null;
    let seg;
    try { seg = decodeURIComponent(part); } catch { return null; }
    if (!safeSegment(seg)) return null;
    decoded.push(seg);
  }
  return decoded;
}

function sameSegments(a, b) {
  return a && b && a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Confine relative links to the entry document's folder subtree (root "" allows any folder in the project). */
function inEntrySubtree(entryFolder, targetFolder) {
  const base = String(entryFolder ?? "");
  if (!base) return true;
  const tf = String(targetFolder ?? "");
  return tf === base || tf.startsWith(base + "/");
}

/** Mint a fresh content-host URL for one revision ("render": HTML page; "file": direct asset/PDF). */
export async function createViewLink(ctx, projectId, artifactId, revNo, purpose, opts = {}) {
  const host = await projectContentHost(ctx.env, projectId);
  if (!host) throw new HttpError(500, "content_host_unconfigured", "Content host is not configured");
  const token = randomId("vl", 24);
  const ttl = typeof opts.ttlMs === "number" && opts.ttlMs > 0 ? opts.ttlMs : VIEW_LINK_TTL_MS[purpose];
  await ctx.env.DB.prepare(`INSERT INTO view_links (token_hash, session_hash, principal_id, project_id, artifact_id, rev_no, purpose, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(await sha256Hex(token), ctx.sessionHash, ctx.principal.id, projectId, artifactId, revNo, purpose, nowMs() + ttl, nowIso()).run();
  let suffix = "";
  if (hasContentWildcard(ctx.env)) {
    const art = opts.artifact ?? await ctx.env.DB.prepare("SELECT id, folder, title FROM artifacts WHERE id = ? AND project_id = ?").bind(artifactId, projectId).first();
    if (art) suffix = "/" + artifactViewPath(art);
  }
  return { url: `${schemeOrigin(host)}/c/${token}${suffix}`, host, token, suffix };
}

/**
 * 302 to a fresh content-host link for one revision ("render": an HTML page; "file": a direct asset/PDF).
 * Caller has already authorized the person for `projectId`.
 */
export async function viewLinkRedirect(ctx, projectId, artifactId, revNo, purpose, opts = {}) {
  const { url } = await createViewLink(ctx, projectId, artifactId, revNo, purpose, opts);
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

function textPage(env, status, text) {
  return new Response(text, { status, headers: {
    "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin",
    "content-security-policy": `default-src 'none'; frame-ancestors ${appOrigin(env)}; sandbox`
  } });
}

// Only the Range header goes to serveContent (it reads ?open from the URL it is given).
const inner = (req, url, query = "") => new Request(url.origin + url.pathname + query, { method: req.method, headers: req.headers.get("range") ? { range: req.headers.get("range") } : {} });

function isolatedHtmlCsp(env) {
  return `default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; frame-src 'self' blob:; object-src 'none'; form-action 'none'; base-uri 'self'; worker-src 'none'; manifest-src 'none'; frame-ancestors ${appOrigin(env)}`;
}

/** Stream raw HTML from R2 (or legacy inline D1 body) on an isolated per-project origin. */
async function serveIsolatedHtml(ctx, req, env, artifact, revNo) {
  const r = await db(ctx).prepare("SELECT id, rev_no, size, sha256, mime, body_key FROM revisions WHERE artifact_id = ? AND project_id = ? AND rev_no = ?")
    .bind(artifact.id, artifact.project_id, revNo).first();
  if (!r) throw new HttpError(404, "not_found", "Revision not found");
  await authorizeProject(ctx, artifact.project_id, false);
  await loadArtifact(ctx, artifact.project_id, artifact.id);
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": isolatedHtmlCsp(env),
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    etag: `"${r.sha256}"`,
    "content-length": String(r.size),
    "x-revision": String(r.rev_no)
  };
  if (req.headers.get("sec-fetch-dest") === "document") headers["cross-origin-opener-policy"] = "same-origin";
  if (req.method === "HEAD") return new Response(null, { status: 200, headers });
  if (r.body_key) {
    const stream = await readBlob(env, r.body_key, null);
    return new Response(stream, { status: 200, headers });
  }
  const inlineRow = await db(ctx).prepare("SELECT body FROM revisions WHERE id = ?").bind(r.id).first();
  const body = await getText(env, { id: r.id, body: inlineRow?.body ?? null, body_key: null });
  return new Response(body, { status: 200, headers });
}

/** Serve a non-HTML file on CONTENT_HOST with app-only framing and same-origin CORP. */
async function serveContentHostFile(ctx, req, url, env, projectId, artifactId, revNo) {
  const res = await serveContent(ctx, inner(req, url, "?open=1"), projectId, artifactId, revNo == null ? null : String(revNo));
  const out = new Response(res.body, res);
  const csp = out.headers.get("content-security-policy");
  if (csp) out.headers.set("content-security-policy", csp.replace("frame-ancestors 'self'", `frame-ancestors ${appOrigin(env)}`));
  out.headers.set("referrer-policy", "no-referrer");
  out.headers.set("cross-origin-resource-policy", "same-origin");
  if (req.headers.get("sec-fetch-dest") === "document") out.headers.set("cross-origin-opener-policy", "same-origin");
  return out;
}

/** Resolve a relative path (folder + filename, or art_... id) to a non-trashed published artifact in `projectId`. */
async function resolveRelativeArtifact(ctx, projectId, segs) {
  const dir = segs.slice(0, -1).join("/");
  const name = segs[segs.length - 1];
  const baseWhere = "project_id = ? AND trashed_at IS NULL AND head_rev > 0 AND pending_review = 0";
  let row = await db(ctx).prepare(
    `SELECT id, project_id, kind, title, folder, head_rev FROM artifacts WHERE ${baseWhere} AND folder = ? AND title = ? ORDER BY updated_at DESC, id DESC LIMIT 1`
  ).bind(projectId, dir, name).first();
  if (!row) {
    row = await db(ctx).prepare(
      `SELECT id, project_id, kind, title, folder, head_rev FROM artifacts WHERE ${baseWhere} AND lower(folder) = lower(?) AND lower(title) = lower(?) ORDER BY updated_at DESC, id DESC LIMIT 1`
    ).bind(projectId, dir, name).first();
  }
  if (!row && ART_ID_RE.test(name)) {
    row = await db(ctx).prepare(
      `SELECT id, project_id, kind, title, folder, head_rev FROM artifacts WHERE ${baseWhere} AND id = ? LIMIT 1`
    ).bind(projectId, name).first();
  }
  return row ?? null;
}

/**
 * Look up an artifact's target revision for /render or /open (verifying live project read access).
 * When `allowLargeHtml` is true (per-project isolated origin), skips the 1 MiB server-sanitizer cap.
 */
export async function resolveOpenTarget(ctx, projectId, artifactId, revParam, { allowLargeHtml = false } = {}) {
  await authorizeProject(ctx, projectId, false);
  const artifact = await loadArtifact(ctx, projectId, artifactId);
  const revNo = revParam ? int(Number(revParam), "rev", 1) : artifact.head_rev;
  const rev = await db(ctx).prepare("SELECT id, rev_no, size, mime FROM revisions WHERE artifact_id = ? AND project_id = ? AND rev_no = ?")
    .bind(artifactId, projectId, revNo).first();
  if (!rev) throw new HttpError(404, "not_found", "Revision not found");
  if (artifact.kind === "html" && !allowLargeHtml) {
    await getRenderSource(ctx, projectId, artifactId, revNo, "html");
  }
  return { artifact, revision: rev };
}

/** Every request to CONTENT_HOST or *.<CONTENT_WILDCARD_DOMAIN>. Nothing here reads or sets cookies. */
export async function handleContentHost(req, env, url) {
  const requestId = randomId("req", 9);
  try {
    if (url.pathname === "/robots.txt") return textPage(env, 200, "User-agent: *\nDisallow: /\n");
    const m = LINK.exec(url.pathname);
    if (!m) return textPage(env, 404, "Not found");
    if (req.method !== "GET" && req.method !== "HEAD") { const r = textPage(env, 405, "Method not allowed"); r.headers.set("allow", "GET, HEAD"); return r; }
    // Block cross-site subresource hotlinking (e.g. <img src=...> on a third-party site).
    // Browser navigations (top-level tabs and APP_HOST iframes, guarded by frame-ancestors) use mode "navigate".
    const fetchSite = req.headers.get("sec-fetch-site");
    const fetchMode = req.headers.get("sec-fetch-mode");
    if (fetchSite === "cross-site" && fetchMode && fetchMode !== "navigate") {
      return textPage(env, 403, "Forbidden");
    }
    const now = nowMs();
    const row = await env.DB.prepare(`SELECT v.*, s.revoked_at AS s_revoked, s.expires_at AS s_expires FROM view_links v
      LEFT JOIN sessions s ON s.id_hash = v.session_hash WHERE v.token_hash = ?`).bind(await sha256Hex(m[1])).first();
    if (!row || row.expires_at <= now || row.s_revoked !== null || !(row.s_expires > now)) {
      await rateLimit(env, "authfail:" + (req.headers.get("cf-connecting-ip") ?? "local"), limitsFor(env).authFailPerMin);
      return textPage(env, 401, "This link has expired, or you signed out. Open the page again from Agent Library.");
    }
    // Strict host binding: a link for Project A only answers on Project A's exact host (never on another project's
    // subdomain, and never on the bare single CONTENT_HOST once per-project wildcard isolation is enabled).
    const expectedHost = await projectContentHost(env, row.project_id);
    if (!expectedHost || url.host.toLowerCase() !== expectedHost) return textPage(env, 404, "Not found");

    // The person behind the session, checked live on every request (role, workspace, deleted project).
    const ctx = { env, requestId, principal: { id: row.principal_id, kind: "human", label: "" } };
    await enforceRate(ctx, false);

    const rawSub = m[2] ?? "";
    const isolated = hasContentWildcard(env);

    // ---- Per-project isolated origin mode (CONTENT_WILDCARD_DOMAIN) ----
    if (isolated) {
      await authorizeProject(ctx, row.project_id, false);
      const entry = await loadArtifact(ctx, row.project_id, row.artifact_id);
      const entrySegs = artifactViewSegments(entry);
      const reqSegs = rawSub ? parseRelativeSegments(rawSub) : [];
      if (rawSub && !reqSegs) return textPage(env, 404, "Not found");
      const isEntry = rawSub === "" || sameSegments(reqSegs, entrySegs);

      if (row.purpose === "file") {
        if (!isEntry) return textPage(env, 404, "Not found");
        return await serveContentHostFile(ctx, req, url, env, row.project_id, row.artifact_id, row.rev_no);
      }

      if (isEntry) {
        if (entry.kind === "html") return await serveIsolatedHtml(ctx, req, env, entry, row.rev_no);
        return await serveContentHostFile(ctx, req, url, env, row.project_id, row.artifact_id, row.rev_no);
      }

      // Relative links & legacy /m/art_... embeds inside the entry document's folder subtree (never climbing above
      // entry.folder so folder-scoped publishers cannot read sibling folders, and never exposing Markdown notes).
      let target = null;
      const legacy = LEGACY_MEDIA.exec(rawSub);
      if (legacy) {
        target = await db(ctx).prepare(
          "SELECT id, project_id, kind, title, folder, head_rev FROM artifacts WHERE project_id = ? AND id = ? AND trashed_at IS NULL AND head_rev > 0 AND pending_review = 0 LIMIT 1"
        ).bind(row.project_id, legacy[1]).first();
      } else {
        target = await resolveRelativeArtifact(ctx, row.project_id, reqSegs);
      }
      if (!target || target.kind === "markdown" || !inEntrySubtree(entry.folder, target.folder)) return textPage(env, 404, "Not found");
      if (target.kind === "html") return await serveIsolatedHtml(ctx, req, env, target, target.head_rev);
      return await serveContentHostFile(ctx, req, url, env, row.project_id, target.id, target.head_rev);
    }

    // ---- Single CONTENT_HOST mode (no wildcard): sanitized HTML (1 MiB, script-src 'none') + direct files ----
    if (row.purpose === "file") {
      if (rawSub) return textPage(env, 404, "Not found");
      return await serveContentHostFile(ctx, req, url, env, row.project_id, row.artifact_id, row.rev_no);
    }
    const legacy = rawSub ? LEGACY_MEDIA.exec(rawSub) : null;
    if (rawSub && !legacy) return textPage(env, 404, "Not found");
    const r = await getRenderSource(ctx, row.project_id, row.artifact_id, row.rev_no, "html");
    if (legacy) {
      // An image or video this revision of the page shows (same project; the file's current version, as in the app).
      if (!htmlRefs(r.body).includes(legacy[1])) return textPage(env, 404, "Not found");
      const media = await projectMedia(env, row.project_id, [legacy[1]], () => "");
      if (!media(legacy[1])) return textPage(env, 404, "Not found");
      return await serveContentHostFile(ctx, req, url, env, row.project_id, legacy[1], null);
    }
    const media = await projectMedia(env, row.project_id, htmlRefs(r.body), (ref) => `/c/${m[1]}/m/${encodeURIComponent(ref)}`);
    const page = renderHtmlDocument(r.body, media, r.artifact.title);
    return new Response(req.method === "HEAD" ? null : page, { status: 200, headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      // Same policy as the app-host render (no scripts, sandbox), framed only by the app.
      "content-security-policy": RENDER_CSP.replace("frame-ancestors 'self'", `frame-ancestors ${appOrigin(env)}`),
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "x-revision": String(r.revision.rev_no)
    } });
  } catch (e) {
    if (e instanceof HttpError && e.code === "render_too_large") return textPage(env, 413, e.message + " Open it in Agent Library to see its source.");
    if (e instanceof HttpError) return textPage(env, e.status === 429 ? 429 : 404, e.status === 429 ? "Too many requests" : "Not found");
    console.error("content_host_error", requestId, ...errorLogFields(e));
    return textPage(env, 500, "Internal error");
  }
}
