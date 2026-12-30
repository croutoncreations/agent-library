// One-off / limited document-level read-only share links (Priority 4B).
// Management is human-only (member+ on the project). Public read access at /s/<token> and /s/<token>/content
// checks live revocation, expiration, artifact/project liveness, and creator's live access on every request.
// Uploaded HTML/SVG is NEVER executed on the app origin: HTML pages render only inside a strict <iframe sandbox="">
// (opaque origin, no scripts) and /content serves HTML/unknown binaries as attachment + sandbox CSP + nosniff.
import { rateLimit, requireHuman } from "./auth.js";
import { getText, getTextRange, readBlob } from "./content-store.js";
import { renderMarkdown } from "./markdown.js";
import { IMAGE_TYPES, VIDEO_TYPES, audit, db, loadArtifact, servedContentType } from "./service.js";
import { memberRoleSql, requireProjectRole } from "./tenancy.js";
import { HttpError, int, nowIso, nowMs, randomId, sha256Hex, str } from "./util.js";

export const MAX_SHARES_PER_ARTIFACT = 20;
const DAY_MS = 864e5;
const PREVIEW_TEXT_LIMIT = 256 * 1024;
const TOKEN_RE = /^shr_[A-Za-z0-9_-]{20,80}$/;

function escHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtBytes(n) {
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
  if (n >= 1048576) return (n / 1048576).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " bytes";
}

function shareLabel(v) {
  if (v === undefined || v === null || v === "") return "";
  const s = str(v, "label", 80).trim();
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new HttpError(400, "invalid_input", "label contains invalid characters");
  return s;
}

/** GET /api/projects/:pid/artifacts/:aid/shares */
export async function listDocumentShares(ctx, projectId, artifactId) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "member", true);
  await loadArtifact(ctx, projectId, artifactId, { allowTrashed: true });
  const now = nowMs();
  const rows = (await db(ctx).prepare(
    `SELECT s.id, s.label, s.created_at, s.expires_at, s.last_accessed_at, p.label AS created_by_label
     FROM document_shares s LEFT JOIN principals p ON p.id = s.created_by
     WHERE s.project_id = ? AND s.artifact_id = ? AND s.revoked_at IS NULL
     ORDER BY s.created_at DESC LIMIT 50`
  ).bind(projectId, artifactId).all()).results;
  return {
    shares: rows.map((r) => ({
      id: r.id,
      label: r.label,
      created_by: r.created_by_label ?? null,
      created_at: r.created_at,
      expires_at: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      expired: r.expires_at !== null && r.expires_at <= now,
      last_accessed_at: r.last_accessed_at ? new Date(r.last_accessed_at).toISOString() : null
    }))
  };
}

/** POST /api/projects/:pid/artifacts/:aid/shares */
export async function createDocumentShare(ctx, projectId, artifactId, input, origin) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "member", false);
  await loadArtifact(ctx, projectId, artifactId);
  const label = shareLabel(input?.label);
  let expiresAt = null;
  if (input?.expires_in_days === undefined) {
    expiresAt = nowMs() + 7 * DAY_MS;
  } else if (input.expires_in_days !== null) {
    const days = int(input.expires_in_days, "expires_in_days", 1, 365);
    expiresAt = nowMs() + days * DAY_MS;
  }
  const shareId = randomId("dsh", 12);
  const token = randomId("shr", 32);
  const tokenHash = await sha256Hex(token);
  const now = nowIso(), ms = nowMs();
  const writeGate = memberRoleSql("?", "member", "?", false);
  const activeCountSql = `(SELECT COUNT(*) FROM document_shares WHERE project_id = ? AND artifact_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) < ?`;
  const artLiveSql = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND project_id = ? AND trashed_at IS NULL AND head_rev > 0 AND pending_review = 0)";

  const [ins] = await db(ctx).batch([
    db(ctx).prepare(`INSERT INTO document_shares (id, project_id, artifact_id, token_hash, label, created_by, created_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${writeGate} AND ${artLiveSql} AND ${activeCountSql}`)
      .bind(shareId, projectId, artifactId, tokenHash, label, ctx.principal.id, now, expiresAt,
        ctx.principal.id, projectId, artifactId, projectId, projectId, artifactId, ms, MAX_SHARES_PER_ARTIFACT),
    audit(ctx, projectId, "document_share.create", artifactId, null, "ok", "EXISTS (SELECT 1 FROM document_shares WHERE id = ?)", [shareId])
  ]);
  if (!ins.meta.changes) {
    const count = await db(ctx).prepare(
      "SELECT COUNT(*) AS n FROM document_shares WHERE project_id = ? AND artifact_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)"
    ).bind(projectId, artifactId, nowMs()).first("n");
    if ((count ?? 0) >= MAX_SHARES_PER_ARTIFACT) {
      throw new HttpError(409, "limit_reached", `A document can have at most ${MAX_SHARES_PER_ARTIFACT} active share links. Revoke an unused link first.`);
    }
    throw new HttpError(403, "forbidden", "Cannot create share link for this document");
  }
  return {
    id: shareId,
    label,
    share_url: `${origin}/s/${token}`,
    created_at: now,
    expires_at: expiresAt ? new Date(expiresAt).toISOString() : null
  };
}

/** DELETE /api/projects/:pid/artifacts/:aid/shares/:shareId */
export async function revokeDocumentShare(ctx, projectId, artifactId, shareId) {
  requireHuman(ctx);
  await requireProjectRole(ctx, projectId, "member", true);
  const gate = memberRoleSql("?", "member", "?", true);
  const [upd] = await db(ctx).batch([
    db(ctx).prepare(`UPDATE document_shares SET revoked_at = ? WHERE id = ? AND project_id = ? AND artifact_id = ? AND revoked_at IS NULL AND ${gate}`)
      .bind(nowMs(), shareId, projectId, artifactId, ctx.principal.id, projectId),
    audit(ctx, projectId, "document_share.revoke", artifactId, null, "ok", "changes() = 1", [])
  ]);
  if (!upd.meta.changes) throw new HttpError(404, "not_found", "Share link not found");
  return { ok: true };
}

/** Resolve a live share token, enforcing revocation, expiry, artifact/project liveness and creator's live access. */
async function resolveLiveShare(req, env, token) {
  if (!TOKEN_RE.test(token)) return null;
  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  await rateLimit(env, "docshare:" + ip, 120);
  const now = nowMs();
  const row = await env.DB.prepare(
    `SELECT ds.id AS share_id, ds.project_id, ds.artifact_id, ds.label AS share_label, ds.expires_at, ds.last_accessed_at,
            a.kind, a.title, a.head_rev, a.updated_at,
            r.id AS rev_id, r.rev_no, r.body, r.body_key, r.blob_key, r.size, r.sha256, r.mime, r.created_at AS rev_created_at
     FROM document_shares ds
     JOIN artifacts a ON a.id = ds.artifact_id AND a.project_id = ds.project_id
     JOIN revisions r ON r.id = a.head_revision_id AND r.artifact_id = a.id AND r.project_id = a.project_id
     JOIN projects p ON p.id = ds.project_id
     WHERE ds.token_hash = ?
       AND ds.revoked_at IS NULL
       AND (ds.expires_at IS NULL OR ds.expires_at > ?)
       AND a.trashed_at IS NULL AND a.head_rev > 0 AND a.pending_review = 0
       AND p.deleted_at IS NULL
       AND ${memberRoleSql("ds.project_id", "member", "ds.created_by", true)}`
  ).bind(await sha256Hex(token), now).first();
  if (!row) return null;
  // Throttle last_accessed_at writes to at most once per 60s.
  if (!row.last_accessed_at || now - row.last_accessed_at >= 60_000) {
    await env.DB.prepare("UPDATE document_shares SET last_accessed_at = ? WHERE id = ?").bind(now, row.share_id).run().catch(() => {});
  }
  return row;
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; frame-ancestors 'none'; base-uri 'none'"
};

function unavailablePage() {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Link unavailable — Agent Library</title>
<style>body{margin:0;background:#f6f6f8;color:#18181b;font:15px/1.6 system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px}
.card{max-width:440px;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px;text-align:center}
h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#52525b}</style></head>
<body><div class="card"><h1>This share link is unavailable</h1><p>It may have expired, been revoked, or the document was removed.</p></div></body></html>`;
  return new Response(html, { status: 404, headers: PAGE_HEADERS });
}

/** GET /s/:token — standalone read-only page for one shared document or file. */
export async function serveDocumentSharePage(req, env, url, token) {
  const row = await resolveLiveShare(req, env, token);
  if (!row) return unavailablePage();
  const contentUrl = `/s/${encodeURIComponent(token)}/content`;
  const downloadUrl = `${contentUrl}?download=1`;
  let bodyHtml = "";
  let kindBadge = row.kind === "markdown" ? "Markdown" : row.kind === "html" ? "HTML page" : row.kind === "csv" ? "CSV" : row.kind === "json" ? "JSON" : row.mime;

  if (row.kind === "markdown") {
    const truncated = row.size > PREVIEW_TEXT_LIMIT;
    const shown = truncated ? new TextDecoder().decode(await getTextRange(env, row, 0, PREVIEW_TEXT_LIMIT)) : await getText(env, row);
    // Never resolve references to other project artifacts on a single-document share link.
    bodyHtml = `<article class="prose">${renderMarkdown(shown, () => null)}</article>` +
      (truncated ? `<p class="note">Preview shows the first 256 KB. <a href="${escHtml(downloadUrl)}">Download for the full document</a>.</p>` : "");
  } else if (row.kind === "html") {
    if (row.size <= 1024 * 1024) {
      const raw = await getText(env, row);
      // Strictly sandboxed iframe (empty sandbox = opaque origin, no scripts, no forms, no same-origin access).
      bodyHtml = `<iframe class="htmlframe" sandbox="" referrerpolicy="no-referrer" title="${escHtml(row.title)}" srcdoc="${escHtml(raw)}"></iframe>`;
    } else {
      bodyHtml = `<div class="filebox"><p>This HTML page is larger than 1 MB.</p><a class="btn" href="${escHtml(downloadUrl)}">Download HTML</a></div>`;
    }
  } else if (row.kind === "csv" || row.kind === "json") {
    const truncated = row.size > PREVIEW_TEXT_LIMIT;
    const shown = truncated ? new TextDecoder().decode(await getTextRange(env, row, 0, PREVIEW_TEXT_LIMIT)) : await getText(env, row);
    bodyHtml = `<pre class="raw">${escHtml(shown)}</pre>` +
      (truncated ? `<p class="note">Showing the first 256 KB. <a href="${escHtml(downloadUrl)}">Download for the full file</a>.</p>` : "");
  } else if (IMAGE_TYPES.includes(row.mime)) {
    bodyHtml = `<div class="media"><img src="${escHtml(contentUrl)}" alt="${escHtml(row.title)}"></div>`;
  } else if (VIDEO_TYPES.includes(row.mime)) {
    bodyHtml = `<div class="media"><video controls src="${escHtml(contentUrl)}"></video></div>`;
  } else {
    const openPdf = row.mime === "application/pdf" ? ` <a class="btn secondary" href="${escHtml(contentUrl + "?open=1")}" target="_blank" rel="noopener noreferrer">Open PDF</a>` : "";
    bodyHtml = `<div class="filebox"><p><strong>${escHtml(row.title)}</strong> (${escHtml(fmtBytes(row.size))})</p><p><a class="btn" href="${escHtml(downloadUrl)}">Download file</a>${openPdf}</p></div>`;
  }

  const expiryText = row.expires_at ? ` · Expires ${new Date(row.expires_at).toISOString().slice(0, 10)}` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(row.title)} — Shared via Agent Library</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f8;--card:#fff;--fg:#18181b;--muted:#52525b;--line:#e4e4e7;--accent:#2563eb;--sunk:#efeff2}
@media(prefers-color-scheme:dark){:root{--bg:#0a0a0d;--card:#111114;--fg:#ececef;--muted:#a1a1aa;--line:#1f1f25;--accent:#60a5fa;--sunk:#18181b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,sans-serif}
header{border-bottom:1px solid var(--line);background:var(--card);padding:14px 20px}
.bar{max-width:860px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.title{margin:0;font-size:20px;line-height:1.25;overflow-wrap:anywhere}
.meta{margin:4px 0 0;font-size:13px;color:var(--muted)}
main{max-width:860px;margin:20px auto;padding:0 20px 48px}
.prose{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;overflow-wrap:anywhere}
.prose pre,pre.raw{background:var(--sunk);border:1px solid var(--line);border-radius:8px;padding:14px;overflow-x:auto;font-size:13.5px;white-space:pre-wrap;overflow-wrap:anywhere}
.prose table{border-collapse:collapse;width:100%;margin:12px 0}.prose th,.prose td{border:1px solid var(--line);padding:6px 10px;text-align:left}
.media img,.media video{max-width:100%;height:auto;border-radius:12px;border:1px solid var(--line);display:block;margin:0 auto}
.htmlframe{width:100%;min-height:70vh;border:1px solid var(--line);border-radius:12px;background:#fff}
.filebox{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px;text-align:center}
.btn{display:inline-block;padding:8px 16px;border-radius:8px;background:var(--accent);color:#fff;text-decoration:none;font-weight:600;font-size:14px}
.btn.secondary{background:var(--card);color:var(--fg);border:1px solid var(--line)}
.note{font-size:13px;color:var(--muted);margin-top:10px}
</style></head>
<body>
<header><div class="bar">
  <div><h1 class="title">${escHtml(row.title)}</h1><p class="meta">Read-only shared document · ${escHtml(kindBadge)} · ${escHtml(fmtBytes(row.size))}${escHtml(expiryText)}</p></div>
  <a class="btn secondary" href="${escHtml(downloadUrl)}">Download</a>
</div></header>
<main>${bodyHtml}</main>
</body></html>`;
  return new Response(html, { status: 200, headers: PAGE_HEADERS });
}

/** GET|HEAD /s/:token/content — streams raw bytes of the single shared artifact (with Range support and safe headers). */
export async function serveDocumentShareContent(req, env, url, token) {
  const row = await resolveLiveShare(req, env, token);
  if (!row) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" } });

  const sp = url.searchParams;
  const forceDownload = sp.get("download") === "1";
  const openPdf = row.mime === "application/pdf" && sp.get("open") === "1";
  // HTML and unknown binaries are ALWAYS attachment (never executed inline on app origin).
  const inline = !forceDownload && (openPdf || IMAGE_TYPES.includes(row.mime) || VIDEO_TYPES.includes(row.mime) || row.mime === "text/markdown");
  const ext = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
    "application/pdf": ".pdf", "video/mp4": ".mp4", "video/webm": ".webm",
    "text/markdown": ".md", "text/html": ".html", "application/json": ".json", "text/csv": ".csv"
  };
  let safeName = row.title.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 100) || "download";
  if (Object.hasOwn(ext, row.mime) && !safeName.toLowerCase().endsWith(ext[row.mime])) safeName += ext[row.mime];

  const headers = {
    "content-type": servedContentType(row.mime),
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
    "cross-origin-resource-policy": "same-origin",
    etag: `"${row.sha256}"`,
    "accept-ranges": "bytes",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`
  };

  const total = row.size;
  const range = req.headers.get("range");
  let start = 0, end = total - 1, partial = false;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === "" && m[2] === "")) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${total}` } });
    if (m[1] === "") start = Math.max(0, total - Number(m[2]));
    else { start = Number(m[1]); if (m[2] !== "") end = Math.min(Number(m[2]), total - 1); }
    if (start >= total || start > end) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${total}` } });
    partial = true;
    headers["content-range"] = `bytes ${start}-${end}/${total}`;
  }
  headers["content-length"] = String(Math.max(0, end - start + 1));
  const status = partial ? 206 : 200;
  if (req.method === "HEAD") return new Response(null, { status, headers });
  if (row.blob_key === null) {
    const b = await getTextRange(env, row, start, Math.max(0, end - start + 1));
    return new Response(b, { status, headers });
  }
  const body = await readBlob(env, row.blob_key, partial ? { start, end } : null);
  if (!body) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" } });
  return new Response(body, { status, headers });
}
