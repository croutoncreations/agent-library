// App Files API (/v1/app/files): an app's own files, addressed by path, in its approved destination. Text (Markdown,
// HTML, JSON, CSV) and binary files (images, PDF, video, octet-stream) share one path model, one precondition model and
// one idempotency model. A file's path is artifacts.export_name (unique per publisher); its folder segments are real
// subfolders of the destination, created on first write and marked as the app's (folders.publisher_id). Every request
// re-checks the publisher's current authorization (assertStillAuthorized, and the BASE_SQL fence inside every write).
// Handlers take a database handle (`db`) for their own queries; nothing here keeps state between requests.
import { authzSql } from "../auth.js";
import { blobPrefix, blobWriteFence, dropBlobWrite, isBlobWriteError, stageBlobWrite, textWriteComplete, writeUploadBlob } from "../content-store.js";
import { MIME, checkFile } from "../formats.js";
import { APP_TEXT_MAX_BYTES } from "../text-limits.js";
import { fdEnsure, fdPathOf } from "../folders.js";
import { BINARY_TYPES, audit, createMarkdown, idemInsert, idemLookup, mdBody, publishRevision, runBatch, servedContentType } from "../service.js";
import { getText } from "../content-store.js";
import { HISTORY_PAGE, diffRevisions, historyPage, metaBaselineInsert, metaHistory, metaVersionInsert, provenance } from "../history/service.js";
import { explainLimit, fileTooLarge, projectLimitGuard } from "../limits.js";
import { headIndexInput, indexDocument, unindexDocument } from "../search/indexing.js";
import { appOrigin, artifactWebUrl, previewWebUrl } from "../links.js";
import { serveContent } from "../uploads.js";
import { CHANGE_NOTE_MAX, HttpError, appAuthorLabel, b64url, idemKey, int, json, nowIso, randomId, sha256Hex, str } from "../util.js";
import { assertStillAuthorized, pubCtx, testPause } from "./app-auth.js";

/**
 * SQL fence: the publisher is live, its app client enabled and its destination still valid. Params, in order:
 * publisher id, token epoch, project id, folder id (or null).
 */
export const BASE_SQL = `EXISTS (SELECT 1 FROM publishers pb JOIN app_clients ac ON ac.id = pb.app_client_id
  WHERE pb.id = ? AND pb.token_epoch = ? AND pb.revoked_at IS NULL AND ac.disabled_at IS NULL
    AND pb.project_id = ? AND pb.folder_id IS ?
    AND (pb.folder_id IS NULL OR EXISTS (SELECT 1 FROM folders f WHERE f.id = pb.folder_id AND f.project_id = pb.project_id)))`;
/** Params for BASE_SQL, for the publisher row `p`. */
export const baseParams = (p) => [p.id, p.token_epoch, p.project_id, p.folder_id ?? null];

export const APP_PATH_MAX_CHARS = 200;
export const APP_PATH_MAX_SEGMENTS = 8;
export const APP_FILES_PAGE_MAX = 100;
/** A text file sent to App Files: at most 1 MiB, declared by Content-Length and refused before any byte is read. */
export const APP_FILE_MAX_BYTES = APP_TEXT_MAX_BYTES;
/** A binary file: at most the workspace plan's file_bytes (limits.js, default 25 MiB, never above 90 MiB). */

const ROOT = "/v1/app/files";
// Lowercase only, so a path is unique by name alone (no case-folding rules needed); the last segment's extension
// chooses the kind. A folder segment may contain '.' ("v1.0") but never ends in a text extension (as before).
const SEGMENT = /^[a-z0-9_-][a-z0-9._-]*$/;
const TEXT_EXT_RE = /\.(md|html|json|csv)$/;
const TEXT_EXT = new Map([["md", "markdown"], ["html", "html"], ["json", "json"], ["csv", "csv"]]);
/** Binary extensions with a fixed type; any other 1-10 character [a-z0-9] extension is application/octet-stream. */
const BINARY_EXT = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["webp", "image/webp"], ["gif", "image/gif"],
  ["pdf", "application/pdf"], ["mp4", "video/mp4"], ["webm", "video/webm"]]);
// Extensions that are never stored as octet-stream: they name a text kind or a format the library refuses (SVG,
// which is active content on any origin that renders it).
const REFUSED_EXT = new Set(["svg", "svgz", "htm", "xhtml", "txt", "markdown"]);
const invalidPath = () => new HttpError(400, "invalid_path", "File path must be 1-8 segments of lowercase letters, digits, '.', '_' or '-' (not starting with '.'), at most 200 characters; the last segment ends in a file extension (e.g. .md, .json, .png, .pdf) and no folder segment ends in .md, .html, .json or .csv");
const tooLargeText = () => new HttpError(413, "file_too_large", "A text file sent to this API can be at most 1 MiB (1,048,576 bytes)", { limit_bytes: APP_FILE_MAX_BYTES });

/**
 * What this server lets an app do with its own files (GET /v1/app and /v1/app/connection-info, `capabilities`). An app
 * checks for an operation here before using it: a server without `capabilities`, or without an operation in it, is an
 * older server that doesn't offer it (not an empty history). `can_write` is the live write gate (false while the
 * workspace is suspended or the destination is unavailable); `limits` is the same object as GET /v1/app's.
 */
export function appCapabilities(limits, canWrite) {
  return {
    version: 1,
    operations: ["list", "current_read", "create", "replace", "delete", "history", "meta_history", "revision_read", "diff", "restore"],
    preconditions: ["if_match", "if_none_match", "expected_revision", "expected_file_id"],
    can_write: canWrite,
    history_page_size: HISTORY_PAGE,
    formats: { text: Object.fromEntries([...TEXT_EXT].map(([ext, kind]) => [ext, kind === "markdown" ? "text/markdown" : kind === "html" ? "text/html" : MIME[kind]])),
      binary: Object.fromEntries(BINARY_EXT), other_binary: "application/octet-stream" },
    limits
  };
}

/**
 * Headers every App Files content answer carries, 304 included. A copy of serveContent's fixed set
 * (uploads.js, the non-spreadsheet branch); test/app-files.test.mjs checks a 304 and a 200 agree.
 */
export const APP_FILE_RESPONSE_HEADERS = Object.freeze({
  "x-content-type-options": "nosniff",
  "cache-control": "private, no-store, no-transform",
  "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox",
  "cross-origin-resource-policy": "same-origin"
});

/** Is this an App Files request (list or file)? Matched on the parsed pathname; the raw path is checked later. */
export const isAppFilesPath = (pathname) => /^\/v1\/app\/files(\/|$)/.test(pathname);
/**
 * The operations below a file path: /v1/app/files/{path}/{op}. A file path's last segment always ends in an extension
 * (parseAppPath), so a last segment without one ("history") can never be a file and these never shadow a path.
 */
export const FILE_OPS = Object.freeze(["history", "meta-versions", "diff", "restore"]);
const OP_RE = new RegExp(`/(${FILE_OPS.join("|")})$`);
/**
 * Is this an App Files file content request (GET/HEAD/PUT/DELETE of a file's bytes)? Its answers carry stored bytes and
 * are never link-rewritten. A file operation (history, meta-versions, diff, restore) answers JSON and is not content.
 */
export const isAppFileContentPath = (pathname) => pathname.startsWith(`${ROOT}/`) && !OP_RE.test(pathname);
/** Split a raw path below the root into { file, op }: op is one of FILE_OPS when the last segment names one. */
export function splitAppFileOp(rest) {
  const m = OP_RE.exec(rest);
  if (!m || m.index === 0) return { file: rest, op: null };
  return { file: rest.slice(0, m.index), op: m[1] };
}

/**
 * The request path exactly as sent: it must equal the parsed pathname (no dot segments, no '\', nothing the URL
 * parser would change) and be the list or a file below it. Returns "" for the list, else the path after the root.
 */
export function appFilesRawPath(req) {
  const raw = req.url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/, "").split(/[?#]/, 1)[0];
  if (raw !== new URL(req.url).pathname || raw.includes("\\")) throw invalidPath();
  if (raw === ROOT) return "";
  if (!raw.startsWith(`${ROOT}/`) || raw.length === ROOT.length + 1) throw invalidPath();
  return raw.slice(ROOT.length + 1);
}

/**
 * Validate an App Files path. Returns { path, kind, mime, folders, name }: kind is markdown/html/json/csv or binary;
 * mime the one Content-Type a PUT must declare; folders the folder segments (subfolders of the destination).
 */
export function parseAppPath(rest) {
  if (typeof rest !== "string" || rest.length > APP_PATH_MAX_CHARS) throw invalidPath();
  const segments = rest.split("/");
  if (segments.length > APP_PATH_MAX_SEGMENTS) throw invalidPath();
  const name = segments.at(-1), folders = segments.slice(0, -1);
  // Folder segments become folder names (1-80 characters, docs/folders.md).
  if (!SEGMENT.test(name) || !folders.every((s) => SEGMENT.test(s) && s.length <= 80 && !TEXT_EXT_RE.test(s))) throw invalidPath();
  const ext = /\.([a-z0-9]{1,10})$/.exec(name)?.[1];
  if (!ext || name === "." + ext || REFUSED_EXT.has(ext)) throw invalidPath();
  const kind = TEXT_EXT.get(ext);
  if (kind) return { path: rest, kind, mime: kind === "markdown" ? "text/markdown" : kind === "html" ? "text/html" : MIME[kind], folders, name };
  return { path: rest, kind: "binary", mime: BINARY_EXT.get(ext) ?? "application/octet-stream", folders, name };
}

/** Every artifact lookup is confined to this publisher's live files (in its destination or the app's subfolders). */
const OWN = "a.publisher_id = ? AND a.project_id = ? AND a.export_name IS NOT NULL AND a.head_rev > 0 AND a.trashed_at IS NULL";
const ownParams = (p) => [p.id, p.project_id];

/**
 * A query parameter that is an exact positive integer (no sign, no leading zero, at most 9 digits), or null when absent.
 * Sent twice, empty or anything else is 400: an app never gets a different version than the one it asked for.
 */
export function revParam(sp, name) {
  const all = sp.getAll(name);
  if (!all.length) return null;
  if (all.length > 1 || !/^[1-9][0-9]{0,8}$/.test(all[0])) throw new HttpError(400, "invalid_input", `${name} must be given once, as a whole number from 1 to 999999999`);
  return Number(all[0]);
}

/**
 * The optional strict preconditions of a write (PUT, DELETE, restore): X-Agentlib-Expected-Revision (the file's
 * current revision number) and X-Agentlib-Expected-File-Id (the file's id, art_…). Checked against the row and again
 * inside the write's own statement, so an A-B-A of the same bytes or a deleted and re-created file at the same path is
 * refused even though its ETag matches. Not allowed on a create (there is no file yet). Returns { rev, fileId, digest }.
 */
export function parseStrict(req) {
  const r = req.headers.get("x-agentlib-expected-revision"), f = req.headers.get("x-agentlib-expected-file-id");
  if (r !== null && !/^[1-9][0-9]{0,8}$/.test(r.trim())) throw new HttpError(400, "invalid_input", "X-Agentlib-Expected-Revision must be a whole number from 1 to 999999999");
  if (f !== null && !/^art_[A-Za-z0-9_-]{8,64}$/.test(f.trim())) throw new HttpError(400, "invalid_input", "X-Agentlib-Expected-File-Id must be a file id (art_…)");
  const rev = r === null ? null : Number(r.trim()), fileId = f === null ? null : f.trim();
  // Fingerprint part: absent when neither header is sent, so retries from before these headers existed still replay.
  return { rev, fileId, digest: rev === null && fileId === null ? [] : [["strict", rev, fileId]] };
}
const strictRefused = () => new HttpError(400, "invalid_input", "X-Agentlib-Expected-Revision and X-Agentlib-Expected-File-Id apply to an existing file (If-Match), not a create");
/** The strict fence, inside the write's statement: the row is still exactly that revision of that file. */
const strictFence = (strict, cur) => strict.rev === null ? { sql: "1", params: [] }
  : { sql: "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND head_rev = ?)", params: [cur.id, strict.rev] };

function fileItem(env, a) {
  const o = appOrigin(env.APP_HOST);
  const linkable = a.kind !== "binary";
  return {
    path: a.export_name,
    file_id: a.id,
    kind: a.kind,
    mime: a.mime,
    content_type: servedContentType(a.mime),
    title: a.title,
    folder: a.folder_id ? { id: a.folder_id, path: a.folder_path } : null,
    revision: a.head_rev,
    etag: `"${a.sha256}"`,
    sha256: a.sha256,
    size: a.size,
    created_at: a.created_at,
    updated_at: a.updated_at,
    ...o ? { web_url: artifactWebUrl(o, a.project_id, a.id), ...linkable ? { preview_url: previewWebUrl(o, a.project_id, a.id) } : {} } : {}
  };
}

function listParams(url) {
  const sp = url.searchParams;
  const prefix = sp.get("prefix") ?? "";
  if (!/^[a-z0-9._/-]{0,200}$/.test(prefix)) throw new HttpError(400, "invalid_input", "prefix must be at most 200 characters of lowercase letters, digits, '.', '_', '-' or '/'");
  let after = "";
  const cursor = sp.get("cursor");
  if (cursor !== null) {
    const bad = () => new HttpError(400, "invalid_input", "cursor is not valid");
    if (!/^[A-Za-z0-9_-]{1,268}$/.test(cursor)) throw bad();
    try { after = atob(cursor.replace(/-/g, "+").replace(/_/g, "/")); } catch { throw bad(); }
    if (!/^[a-z0-9._/-]{1,200}$/.test(after)) throw bad();
  }
  const limit = sp.get("limit") === null ? APP_FILES_PAGE_MAX : int(Number(sp.get("limit")), "limit", 1, APP_FILES_PAGE_MAX);
  return { prefix, after, limit };
}

/** The list: keyset pagination on (publisher_id, export_name), the artifacts_publisher_name index; '~' sorts after every path character. */
export const LIST_SQL = `SELECT a.id, a.project_id, a.export_name, a.kind, a.title, a.folder_id, a.head_rev, a.created_at, a.updated_at, r.sha256, r.size, r.mime,
    (SELECT COALESCE(f.path, f.name) FROM folders f WHERE f.id = a.folder_id) AS folder_path
    FROM artifacts a JOIN revisions r ON r.id = a.head_revision_id
    WHERE ${OWN} AND a.export_name >= ? AND a.export_name < ? AND a.export_name > ?
    ORDER BY a.export_name LIMIT ?`;
async function list({ env, db, p, req }) {
  const { prefix, after, limit } = listParams(new URL(req.url));
  const rows = (await db.prepare(LIST_SQL).bind(...ownParams(p), prefix, prefix + "~", after, limit + 1).all()).results;
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? b64url(new TextEncoder().encode(page.at(-1).export_name)) : null;
  return json({ files: page.map((a) => fileItem(env, a)), next_cursor: next });
}

/** If-None-Match against a strong etag: '*', or any listed tag under weak comparison (W/ ignored). */
export function etagMatches(header, etag) {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

/** This publisher's live file at `path` (its head revision), or a 404. Every history route resolves through it. */
async function ownFile(db, p, path) {
  const a = await db.prepare(`SELECT a.id, a.head_rev, r.sha256 FROM artifacts a JOIN revisions r ON r.id = a.head_revision_id WHERE ${OWN} AND a.export_name = ?`)
    .bind(...ownParams(p), path).first();
  if (!a) throw new HttpError(404, "not_found", "File not found");
  return a;
}

/**
 * GET/HEAD a file's bytes: the head, or `?revision=N` (that version, immutable). Each answer says which version it is
 * (ETag, X-Agentlib-Revision, X-Agentlib-File-Id); If-None-Match and Range apply to the version asked for.
 */
async function read({ req, env, db, p, requestId }, rest) {
  const { path } = parseAppPath(rest);
  const want = revParam(new URL(req.url).searchParams, "revision");
  const a = await ownFile(db, p, path);
  let rev = a.head_rev, sha = a.sha256;
  if (want !== null && want !== a.head_rev) {
    // Only this artifact's versions: a file deleted and re-created at the path is a new artifact with its own versions.
    const r = await db.prepare("SELECT sha256 FROM revisions WHERE artifact_id = ? AND project_id = ? AND rev_no = ?").bind(a.id, p.project_id, want).first();
    if (!r) throw new HttpError(404, "not_found", "Revision not found");
    rev = want; sha = r.sha256;
  }
  const etag = `"${sha}"`;
  const which = { "x-agentlib-revision": String(rev), "x-agentlib-file-id": a.id };
  if (etagMatches(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers: { ...APP_FILE_RESPONSE_HEADERS, etag, ...which } });
  // Only Range reaches serveContent: format, download and rev never apply here. serveContent decides inline vs
  // attachment (images, video and Markdown inline; PDF, HTML, JSON, CSV and octet-stream as attachments).
  const range = req.headers.get("range");
  const clean = new Request(new URL(req.url).origin + "/content", { method: req.method, headers: range === null ? {} : { range } });
  const res = await serveContent(pubCtx(env, p, requestId), clean, p.project_id, a.id, String(rev));
  // no-transform: an edge that compresses the body (text) would otherwise weaken the ETag to W/"…", which the app
  // then can't send back as If-Match. The bytes and the strong ETag stay exactly what was stored.
  const headers = new Headers(res.headers);
  headers.set("cache-control", APP_FILE_RESPONSE_HEADERS["cache-control"]);
  for (const [k, v] of Object.entries(which)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

/** Only the query parameters a route reads; anything else is ignored (as on every other App Files route). */
function cursorParam(sp) { return revParam(sp, "cursor"); }
const via = (v) => v ? { kind: v.kind, label: v.label } : null;
// A version recorded before provenance (0010) has no via, and the shared label then falls back to the author's own
// label or id (for a person, possibly their sign-in name). An app is shown a neutral label for it, never a person's.
const EARLIER = "Before history was recorded";
/**
 * The app's view of a content version. Only what the app may see: no internal ids (author, revision row, connection),
 * no client_info (another writer's self-reported client) and no storage keys.
 */
const revView = (v) => ({ rev: v.rev, sha256: v.sha256, etag: `"${v.sha256}"`, size: v.size, mime: v.mime, created_at: v.created_at,
  who: v.via ? v.who : EARLIER, via: via(v.via), change_note: v.change_note, on_behalf_of: v.on_behalf_of, restored_from: v.restored_from });
// No folder or tags: those are the owner's organisation of the library (a folder outside the app's destination, the
// owner's own tags), which App Files never shows an app. The app's paths say where its files are.
const metaView = (m) => ({ version: m.version, title: m.title, trashed: m.trashed, created_at: m.created_at, baseline: m.baseline,
  who: m.via || m.baseline ? m.who : EARLIER, via: via(m.via), change_note: m.change_note, on_behalf_of: m.on_behalf_of, restored_from: m.restored_from });

/**
 * GET {path}/history?cursor=N: content versions newest first, 50 a page, below revision N; on the first page also the
 * file's details versions (title, folder, tags, trash). The file is resolved through this app's own live files first:
 * the shared history service alone only checks the project.
 */
async function fileHistory({ req, env, db, p, requestId }, path) {
  const before = cursorParam(new URL(req.url).searchParams);
  const a = await ownFile(db, p, path);
  const page = await historyPage(pubCtx(env, p, requestId), p.project_id, a.id, { cursor: before === null ? void 0 : before });
  return json({
    file: { path, file_id: a.id, revision: a.head_rev, etag: `"${a.sha256}"` },
    revisions: page.revisions.map(revView), next_cursor: page.next_cursor,
    ...before === null ? { meta_versions: page.meta_versions.map(metaView), meta_next_cursor: page.meta_next_cursor } : {}
  });
}
/** GET {path}/meta-versions?cursor=N: the details versions, 50 a page (history's first page carries the newest 50). */
async function fileMetaHistory({ req, env, db, p, requestId }, path) {
  const before = cursorParam(new URL(req.url).searchParams);
  const a = await ownFile(db, p, path);
  const page = await metaHistory(pubCtx(env, p, requestId), p.project_id, a.id, true, before === null ? void 0 : before);
  return json({ file: { path, file_id: a.id, revision: a.head_rev, etag: `"${a.sha256}"` }, meta_versions: page.meta_versions.map(metaView), next_cursor: page.next_cursor });
}
/**
 * GET {path}/diff?from=N&to=M: the shared bounded line diff (docs/version-history.md): text over 1 MiB, more than 20,000
 * lines or too costly comes back as a summary (truncated); binary versions as metadata only. Defaults: to = head,
 * from = to - 1 (or to itself for a file with one version).
 */
async function fileDiff({ req, env, db, p, requestId }, path) {
  const sp = new URL(req.url).searchParams;
  const fromQ = revParam(sp, "from"), toQ = revParam(sp, "to");
  const a = await ownFile(db, p, path);
  const to = toQ ?? a.head_rev;
  const from = fromQ ?? Math.max(1, to - 1);
  return json(await diffRevisions(pubCtx(env, p, requestId), p.project_id, a.id, from, to));
}

/** /v1/app/files and /v1/app/files/{path}[/op]. route() has already checked the token (livePublisher) and the rate limit. */
export async function routeAppFiles(a) {
  const rest = appFilesRawPath(a.req);
  const m = a.req.method;
  const { file, op } = splitAppFileOp(rest);
  if (op !== null) {
    if (op === "restore") {
      if (m !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed");
      return restoreFile(a, file);
    }
    if (m !== "GET" && m !== "HEAD") throw new HttpError(405, "method_not_allowed", "Method not allowed");
    const { path } = parseAppPath(file);
    await assertStillAuthorized(a.db, a.p, { read: true });
    return op === "history" ? fileHistory(a, path) : op === "meta-versions" ? fileMetaHistory(a, path) : fileDiff(a, path);
  }
  if (m === "PUT" && rest !== "") return put(a, rest);
  if (m === "DELETE" && rest !== "") return remove(a, rest);
  if (m !== "GET" && m !== "HEAD") throw new HttpError(405, "method_not_allowed", "Method not allowed");
  await assertStillAuthorized(a.db, a.p, { read: true });
  return rest === "" ? list(a) : read(a, rest);
}

const TEXT_TYPES = new Map([["text/markdown", "markdown"], ["text/html", "html"], ["application/json", "json"], ["text/csv", "csv"]]);
const ALLOWED_TYPES = [...TEXT_TYPES.keys(), ...Object.keys(BINARY_TYPES)];
const unsupportedType = () => new HttpError(415, "unsupported_type", "Allowed: " + ALLOWED_TYPES.join(", "));
const trashedErr = (path, id) => new HttpError(409, "destination_file_trashed", "The owner moved this app's file to trash; ask the owner to restore it", { name: path, file_id: id });
const exists = () => new HttpError(412, "precondition_failed", "A file already exists at this path");
const missing = () => new HttpError(412, "precondition_failed", "No file exists at this path");
const stale = (row, msg = "If-Match does not match the file's current version") =>
  new HttpError(412, "precondition_failed", msg, { current_revision: row.head_rev, current_etag: `"${row.sha256}"`, current_file_id: row.id });
const strictStale = (row) => stale(row, "The file's current revision or file id is not the one expected");

/** Content-Type of a create or replace: exactly the path's type (text: charset only utf-8; binaries: no parameters). */
function contentType(req, parsed) {
  const [type, ...params] = (req.headers.get("content-type") ?? "").split(";").map((x) => x.trim().toLowerCase());
  if (!TEXT_TYPES.has(type) && !Object.hasOwn(BINARY_TYPES, type)) throw unsupportedType();
  for (const param of params) {
    const [k, v] = param.split("=").map((x) => x?.trim());
    if (parsed.kind === "binary" || k !== "charset" || v?.replace(/^"|"$/g, "") !== "utf-8") throw unsupportedType();
  }
  if (type !== parsed.mime) throw new HttpError(415, "unsupported_type", `Content-Type does not match the file extension (expected ${parsed.mime})`, { expected: parsed.mime });
}
/** If-Match "<sha256>" (replace, delete) or If-None-Match: * (create, only when `allowCreate`). Returns { create, etag?, cond }. */
function parsePrecondition(req, allowCreate, label = "DELETE") {
  const im = req.headers.get("if-match"), inm = req.headers.get("if-none-match");
  const what = allowCreate ? "PUT needs If-Match (a quoted SHA-256 ETag) or If-None-Match: * to create" : `${label} needs If-Match (a quoted SHA-256 ETag)`;
  if (im === null && inm === null) throw new HttpError(428, "precondition_required", what);
  const bad = () => new HttpError(400, "invalid_input", allowCreate ? "If-Match must be one quoted SHA-256 ETag; If-None-Match must be *; not both" : "If-Match must be one quoted SHA-256 ETag");
  if (im !== null && inm !== null) throw bad();
  if (inm !== null) { if (!allowCreate || inm.trim() !== "*") throw bad(); return { create: true, cond: "*" }; }
  // A W/ prefix is accepted: an edge that compressed a read may have weakened the ETag the app received. The tag is
  // the content's SHA-256 either way, and the match below is on those bytes.
  const m = /^(?:W\/)?"([0-9a-f]{64})"$/.exec(im.trim());
  if (!m) throw bad();
  return { create: false, etag: m[1], cond: im.trim().replace(/^W\//, "") };
}
const fileView = (path, id, kind, mime, revision, sha256, size, folder, title) => ({ path, file_id: id, kind, mime, revision, etag: `"${sha256}"`, sha256, size, folder, title });
/** A stored or fresh answer as App Files sends it (publishRevision stores its own shape; map it). */
function answer(res, view) {
  const b = res.body;
  const body = b.file ? b : { file: view(b), ...b.idempotent_replay ? { idempotent_replay: true } : {} };
  return json(body, res.status, { etag: body.file.etag });
}
/** A replayed answer: a replace stored publishRevision's shape, so its title and folder are the file's as it is now. */
async function replayAnswer(db, p, prior, view) {
  if (prior.body.file) return answer(prior, null);
  const a = await db.prepare(`SELECT a.title, a.folder_id, (SELECT COALESCE(f.path, f.name) FROM folders f WHERE f.id = a.folder_id) AS folder_path
    FROM artifacts a WHERE a.id = ? AND a.project_id = ?`).bind(prior.body.artifact_id, p.project_id).first();
  return answer(prior, (b) => view(b, a?.folder_id ? { id: a.folder_id, path: a.folder_path } : null, a?.title ?? null));
}

/**
 * Optional display headers of a PUT (docs/app-connect.md#title-author-and-change-note). Each is ASCII on the wire: UTF-8
 * percent-encoded, either plain or as an RFC 8187 ext-value (UTF-8''…). None of them affects paths, ETags, idempotency
 * keys or authorization; all three are part of the request's idempotency fingerprint.
 */
// Characters a title from an app header may not contain: controls and invisible format characters (bidi overrides,
// zero-width), which an owner's own title field never produces. Length and the rest are the document title rule.
const TITLE_BAD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
function headerText(req, name) {
  const raw = req.headers.get(name);
  if (raw === null) return null;
  const bad = (why) => new HttpError(400, "invalid_input", `${name} ${why}`);
  const v = raw.trim();
  const ext = /^utf-8'[A-Za-z0-9-]*'(.*)$/i.exec(v);
  const enc = ext ? ext[1] : v;
  if (/[^\x20-\x7e]/.test(enc)) throw bad("must be ASCII: percent-encode its UTF-8 bytes (or send UTF-8''<percent-encoded>, RFC 8187)");
  try { return decodeURIComponent(enc); } catch { throw bad("is not valid percent-encoded UTF-8 (send '%' as %25)"); }
}
export function parseWriteMeta(req) {
  const t = headerText(req, "X-Agentlib-Title");
  let title = null;
  if (t !== null) {
    if (TITLE_BAD.test(t)) throw new HttpError(400, "invalid_input", "X-Agentlib-Title must not contain control or invisible formatting characters");
    title = str(t.normalize("NFC").trim(), "X-Agentlib-Title", 200, { min: 1 });
  }
  const a = headerText(req, "X-Agentlib-Author");
  const author = a === null ? null : appAuthorLabel(a);
  const n = headerText(req, "X-Agentlib-Change-Note");
  if (n !== null && TITLE_BAD.test(n)) throw new HttpError(400, "invalid_input", "X-Agentlib-Change-Note must not contain control or invisible formatting characters");
  // An empty note is the same as none (stored as no note, and the same fingerprint).
  const note = n === null || !n.trim() ? null : str(n.normalize("NFC").trim(), "X-Agentlib-Change-Note", CHANGE_NOTE_MAX);
  const sent = title !== null || author !== null || note !== null;
  // Fingerprint part: absent when no header is sent, so retries from before these headers existed still replay.
  return { title, author, note, digest: sent ? [["meta", title, author, note]] : [] };
}

/** Read exactly `declared` bytes (already known to be within the limit); a body that differs in length is refused. */
async function readBody(req, declared) {
  const incomplete = () => new HttpError(400, "incomplete_body", "Body does not match Content-Length; PUT the whole file again");
  const reader = req.body?.getReader();
  const chunks = [];
  let n = 0;
  if (reader) for (;;) {
    const r = await reader.read().catch(() => { throw incomplete(); });
    if (r.done) break;
    n += r.value.byteLength;
    if (n > declared) { reader.cancel().catch(() => {}); throw incomplete(); }
    chunks.push(r.value);
  }
  if (n !== declared) throw incomplete();
  const bytes = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { bytes.set(c, o); o += c.byteLength; }
  return bytes;
}

/**
 * The folder a file at `parsed` lives in: the destination itself, or the subfolders of its path below it (created
 * now, marked as this app's, fenced on the app still being live). Returns { id, path } (id null = project root).
 */
async function folderFor(ctx, p, parsed, create) {
  const base = p.folder_id ? await ctx.env.DB.prepare("SELECT * FROM folders WHERE id = ? AND project_id = ?").bind(p.folder_id, p.project_id).first() : null;
  if (p.folder_id && !base) throw new HttpError(403, "scope_mismatch", "Publisher destination unavailable or changed");
  if (!parsed.folders.length) return { id: base?.id ?? null, path: fdPathOf(base) };
  if (!create) return null;
  try {
    const f = await fdEnsure(ctx, p.project_id, parsed.folders, { base, publisherId: p.id, fence: { sql: BASE_SQL, params: baseParams(p) } });
    return { id: f.id, path: fdPathOf(f) };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 400 || e.status === 413)) throw new HttpError(400, "invalid_path", `This path's folders would not fit under the destination: ${e.message}`);
    throw e;
  }
}

/** The SHA-256 a binary PUT declares (X-Content-SHA256, 64 lowercase hex), checked by R2 as the bytes are stored. */
function declaredSha(req) {
  const v = req.headers.get("x-content-sha256");
  if (v === null) throw new HttpError(428, "precondition_required", "A binary PUT needs X-Content-SHA256 (the body's SHA-256, 64 lowercase hex)");
  if (!/^[0-9a-f]{64}$/.test(v.trim())) throw new HttpError(400, "invalid_input", "X-Content-SHA256 must be 64 lowercase hex characters");
  return v.trim();
}

/**
 * PUT: create (If-None-Match: *) or replace (If-Match: "<sha256>") one file. Nothing is read before the headers pass.
 * Text is read into memory (1 MiB) and validated; a binary streams straight to storage (R2 checks length and the
 * declared SHA-256) and its first bytes must carry the type's signature.
 */
async function put({ req, env, db, p, requestId }, rest) {
  await assertStillAuthorized(db, p);
  const parsed = parseAppPath(rest);
  const { path, kind } = parsed;
  contentType(req, parsed);
  const key = idemKey(req.headers.get("idempotency-key"));
  const pre = parsePrecondition(req, true);
  const cl = req.headers.get("content-length");
  if (cl === null) throw new HttpError(411, "length_required", "Content-Length is required");
  if (!/^\d+$/.test(cl)) throw new HttpError(400, "invalid_input", "Content-Length must be a non-negative integer");
  const declared = Number(cl);
  const meta = parseWriteMeta(req);
  const strict = parseStrict(req);
  if (pre.create && strict.digest.length) throw strictRefused();
  // Display only: stored on the version as "<label> via <app>"; the app stays the actor (via_*, author_id, the fences).
  const ctx = { ...pubCtx(env, p, requestId), onBehalfOf: meta.author };
  if (kind !== "binary") {
    if (req.headers.get("x-content-sha256") !== null) throw new HttpError(400, "invalid_input", "X-Content-SHA256 is for binary files only");
    if (declared > APP_FILE_MAX_BYTES) throw tooLargeText();
    return putText({ req, env, db, p, ctx, key, pre, parsed, declared, meta, strict });
  }
  const sha = declaredSha(req);
  if (declared === 0) throw new HttpError(422, "signature_mismatch", `An empty body is not a valid ${parsed.mime}`);
  const lg = await projectLimitGuard(env, p.project_id, { storage_bytes: declared });
  if (declared > lg.limits.file_bytes) throw fileTooLarge(lg.limits.file_bytes);
  return putBinary({ req, env, db, p, ctx, key, pre, parsed, declared, sha, lg, meta, strict });
}

const NO_STRICT = Object.freeze({ rev: null, fileId: null, digest: [] });
/**
 * The row and precondition checks shared by text and binary PUT and restore. Returns the row to replace, or null to
 * create. `strict` (parseStrict) adds the exact revision and file id; the ETag is checked first, so an app with a
 * stale ETag gets the same answer as before.
 */
async function rowChecks(db, p, path, pre, strict = NO_STRICT) {
  const row = await db.prepare(`SELECT a.id, a.project_id, a.kind, a.title, a.folder, a.tags, a.template_description, a.meta_version, a.updated_at, a.head_rev,
      a.trashed_at, a.folder_id, r.sha256, r.size, r.mime FROM artifacts a
    LEFT JOIN revisions r ON r.id = a.head_revision_id
    WHERE a.publisher_id = ? AND a.project_id = ? AND a.export_name = ? AND a.head_rev > 0`).bind(...ownParams(p), path).first();
  if (row?.trashed_at) throw trashedErr(path, row.id);
  if (pre.create) {
    if (row) throw exists();
    return null;
  }
  if (!row) throw missing();
  if (pre.etag !== row.sha256) throw stale(row);
  if ((strict.rev !== null && strict.rev !== row.head_rev) || (strict.fileId !== null && strict.fileId !== row.id)) throw strictStale(row);
  return row;
}
/** The fence of a replace: the publisher is still live and the row is still the one checked. */
const rowFence = (p, cur, path) => ({ sql: `${BASE_SQL} AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND publisher_id = ? AND project_id = ? AND export_name = ? AND trashed_at IS NULL)`,
  params: [...baseParams(p), cur.id, ...ownParams(p), path] });
const folderOf = (row) => row?.folder_id ? { id: row.folder_id } : null;
const folderView = (f) => f?.id ? { id: f.id, path: f.path } : null;
/**
 * A replace also files the app's file into its path's folder (files written before paths became folders sit in the
 * destination itself). Gated on the new revision, like every extra statement of publishRevision.
 */
function refileStatement(db, cur, folder, revId) {
  return db.prepare("UPDATE artifacts SET folder_id = ?, folder = ? WHERE id = ? AND folder_id IS NOT ? AND EXISTS (SELECT 1 FROM revisions WHERE id = ?)")
    .bind(folder.id, folder.path, cur.id, folder.id, revId);
}

/**
 * An unchanged write (same bytes, nothing to retitle). Without display headers nothing is stored, as before. With them,
 * the answer is recorded under the key (fenced on the live publisher and the grant): otherwise a retry after the owner
 * renamed the file would see a title that differs and retitle it, changing state on the retry of a no-op.
 */
/** @param {{ req?: Request, pre?: any, strict?: any }} [race] the request (test pause) and its preconditions, to answer a lost race as the file is now */
async function unchanged(ctx, p, path, cur, idem, meta, race = {}) {
  const { req, pre, strict = NO_STRICT } = race;
  const body = { file: fileView(path, cur.id, cur.kind, cur.mime, cur.head_rev, cur.sha256, cur.size, folderOf(cur), cur.title), unchanged: true };
  if (meta.digest.length) {
    if (req) await testPause(ctx.env, req);
    const az = authzSql(ctx, p.project_id);
    // Recorded only while the file is still exactly the version answered (a retry must never replay a stale "unchanged").
    const row = { sql: "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND publisher_id = ? AND project_id = ? AND export_name = ? AND trashed_at IS NULL AND head_rev = ?)", params: [cur.id, ...ownParams(p), path, cur.head_rev] };
    const out = await runBatch(ctx, [idemInsert(ctx, idem, 200, body, `${BASE_SQL} AND ${az.sql} AND ${row.sql}`, [...baseParams(p), ...az.params, ...row.params])], idem);
    if (!Array.isArray(out)) return answer(out, null);
    if (!out[0].meta.changes) {
      const again = await idemLookup(ctx, idem);
      if (again) return answer(again, null);
      await assertStillAuthorized(ctx.env.DB, p);
      // The file changed meanwhile: answer as for the file as it is now (412 when a precondition no longer holds).
      if (pre) await rowChecks(ctx.env.DB, p, path, pre, strict);
      throw new HttpError(409, "conflict", "Concurrent modification");
    }
  }
  return json(body, 200, { etag: `"${cur.sha256}"` });
}
/** The new title of a replace, or null to keep it: only a sent X-Agentlib-Title that differs changes it. */
const newTitle = (cur, meta) => meta.title !== null && meta.title !== cur.title ? meta.title : null;
/** A replace's title change as a new details version, in the same batch as (and gated on) the content revision. */
function titleStatements(ctx, cur, title, folderPath, gate, gateParams, note = null) {
  const db = ctx.env.DB, next = cur.meta_version + 1;
  const mGate = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND meta_version = ? AND meta_request_id = ?)";
  const gp = [cur.id, next, ctx.requestId];
  return [
    db.prepare(`UPDATE artifacts SET title = ?, meta_version = ?, meta_request_id = ?, updated_at = ? WHERE id = ? AND meta_version = ? AND ${gate}`)
      .bind(title, next, ctx.requestId, nowIso(), cur.id, cur.meta_version, ...gateParams),
    metaBaselineInsert(ctx, cur, mGate, gp),
    metaVersionInsert(ctx, cur, next, { title, folder: folderPath, tags: cur.tags, trashed: false, description: cur.template_description, restoredFrom: null }, { change_note: note }, mGate, gp),
    audit(ctx, cur.project_id, "artifact.meta", cur.id, null, "ok", mGate, gp)
  ];
}
/**
 * The replace's fence, plus (when the title changes) the details version it was read at: a concurrent change is a 409.
 * With a strict expected revision the head must still be that revision inside the same statement (publishRevision
 * already requires head_rev = the revision read; this makes the app's own expectation part of the same fence).
 */
function replaceFence(p, cur, path, title, strict = NO_STRICT) {
  const f = rowFence(p, cur, path);
  const s = strictFence(strict, cur);
  const out = { sql: `${f.sql} AND ${s.sql}`, params: [...f.params, ...s.params] };
  return title === null ? out : { sql: `${out.sql} AND EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND meta_version = ?)`, params: [...out.params, cur.id, cur.meta_version] };
}
/**
 * The same bytes with a new title: only a details version (no content version), fenced like a delete on the live
 * publisher, the row as checked and the grant. The search index follows the title.
 */
/** @param {{ req?: Request, pre?: any, strict?: any }} [race] the request (test pause) and its preconditions, to answer a lost race as the file is now */
async function retitle(ctx, db, p, path, cur, idem, title, note, race = {}) {
  const { req, pre, strict = NO_STRICT } = race;
  if (req) await testPause(ctx.env, req);
  const az = authzSql(ctx, p.project_id);
  const body = { file: fileView(path, cur.id, cur.kind, cur.mime, cur.head_rev, cur.sha256, cur.size, folderOf(cur), title) };
  const head = await headIndexInput(ctx.env, cur.id);
  const gate = `publisher_id = ? AND project_id = ? AND export_name = ? AND trashed_at IS NULL AND head_rev = ? AND ${BASE_SQL} AND ${az.sql}`;
  // No content version here, so the change note goes on the details version.
  const [upd, ...rest] = titleStatements(ctx, cur, title, cur.folder, gate, [...ownParams(p), path, cur.head_rev, ...baseParams(p), ...az.params], note);
  const mGate = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND meta_version = ? AND meta_request_id = ?)";
  const out = await runBatch(ctx, [upd, ...rest, idemInsert(ctx, idem, 200, body, mGate, [cur.id, cur.meta_version + 1, ctx.requestId]),
    ...head ? indexDocument(db, { artifactId: cur.id, revisionId: head.revisionId, sha256: head.sha256, text: head.text }) : []], idem);
  if (!Array.isArray(out)) return answer(out, null);
  if (!out[0].meta.changes) {
    // A same-key request that committed meanwhile wins over a state refusal.
    const again = await idemLookup(ctx, idem);
    if (again) return answer(again, null);
    await assertStillAuthorized(db, p);
    await rowChecks(db, p, path, pre ?? { create: false, etag: cur.sha256 }, strict);
    throw new HttpError(409, "conflict", "Concurrent modification");
  }
  return json(body, 200, { etag: body.file.etag });
}

async function putText({ req, env, db, p, ctx, key, pre, parsed, declared, meta, strict }) {
  const { path, kind, mime } = parsed;
  const bytes = await readBody(req, declared);
  const sha256 = await sha256Hex(bytes);
  const op = "app.put";
  const idem = { op, key, projectId: p.project_id, digest: await sha256Hex(JSON.stringify([op, path, pre.cond, kind, sha256, ...meta.digest, ...strict.digest])) };
  const prior = await idemLookup(ctx, idem);
  if (prior) return replayAnswer(db, p, prior, (b, folder, title) => fileView(path, b.artifact_id, kind, mime, b.revision, b.sha256, bytes.byteLength, folder, title));
  const cur = await rowChecks(db, p, path, pre, strict);
  const title = cur ? newTitle(cur, meta) : null;
  if (cur && cur.sha256 === sha256) {
    if (title !== null) return retitle(ctx, db, p, path, cur, idem, title, meta.note, { req, pre, strict });
    return unchanged(ctx, p, path, cur, idem, meta, { req, pre, strict });
  }

  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new HttpError(422, "invalid_content", `Invalid ${kind}: bytes are not valid UTF-8`, { format: kind, detail: "bytes are not valid UTF-8" }); }
  if (kind === "markdown" || kind === "html") mdBody(text, kind);
  else checkFile(kind, text, null, path);
  await testPause(env, req);

  const fence = { sql: BASE_SQL, params: baseParams(p) };
  try {
    if (!cur) {
      const folder = await folderFor(ctx, p, parsed, true);
      const createTitle = meta.title ?? parsed.name;
      const res = await createMarkdown(ctx, p.project_id,
        { title: createTitle, folder_id: folder.id, [kind === "markdown" || kind === "html" ? "body" : "content"]: text, schema: null, change_note: meta.note }, key, kind,
        { publisherId: p.id, exportName: path, idem, revId: randomId("rev"), extra: [], fence,
          body: (x) => ({ file: fileView(path, x.artId, kind, mime, 1, x.sha256, x.size, folder.id ? { id: folder.id, path: folder.path } : null, createTitle) }) });
      return answer(res, (b) => fileView(path, b.artifact_id, kind, mime, b.revision, b.sha256, bytes.byteLength, null, createTitle));
    }
    const folder = await folderFor(ctx, p, parsed, true);
    const revId = randomId("rev");
    const revGate = "EXISTS (SELECT 1 FROM revisions WHERE id = ?)";
    const res = await publishRevision(ctx, p.project_id, cur.id, cur.head_rev, idem,
      { revId, body: text, size: bytes.byteLength, sha256, mime, change_note: meta.note, fence: replaceFence(p, cur, path, title, strict) },
      [refileStatement(db, cur, folder, revId), ...title === null ? [] : titleStatements(ctx, cur, title, folder.path, revGate, [revId])]);
    return answer(res, (b) => fileView(path, b.artifact_id, kind, mime, b.revision, b.sha256, bytes.byteLength, folderView(folder), title ?? cur.title));
  } catch (e) {
    if (!(e instanceof HttpError) || [400, 402, 413, 422, 500, 503].includes(e.status)) throw e;
    // A refused publish: an authorization change answers first, then the row as it is now (another writer won).
    await assertStillAuthorized(db, p);
    await rowChecks(db, p, path, pre, strict);
    throw e.status === 409 ? e : new HttpError(409, "conflict", "Concurrent modification");
  }
}

/**
 * A stream that passes `body` through unchanged and keeps its first 16 bytes (the type signature). Length is R2's
 * check (FixedLengthStream refuses any other length; writeUploadBlob classifies it).
 */
function signatureTap(body) {
  const head = new Uint8Array(16);
  let seen = 0;
  const stream = body.pipeThrough(new TransformStream({
    transform(chunk, out) {
      if (seen < head.length) head.set(chunk.subarray(0, head.length - seen), seen);
      seen += chunk.byteLength;
      out.enqueue(chunk);
    }
  }));
  return { stream, head: () => head.subarray(0, Math.min(seen, head.length)) };
}

async function putBinary({ req, env, db, p, ctx, key, pre, parsed, declared, sha, lg, meta, strict }) {
  const { path, mime } = parsed;
  const op = "app.put";
  // The declared SHA-256 is part of the request: a same-key retry with the same bytes replays before any byte is read.
  const idem = { op, key, projectId: p.project_id, digest: await sha256Hex(JSON.stringify([op, path, pre.cond, "binary", mime, sha, declared, ...meta.digest, ...strict.digest])) };
  const view = (folder, title) => (b) => fileView(path, b.artifact_id, "binary", mime, b.revision, b.sha256, b.size ?? declared, folder, title);
  const prior = await idemLookup(ctx, idem);
  if (prior) return replayAnswer(db, p, prior, (b, folder, title) => view(folder, title)(b));
  const cur = await rowChecks(db, p, path, pre, strict);
  const title = cur ? newTitle(cur, meta) : null;
  if (cur && cur.sha256 === sha && cur.size === declared) {
    if (title !== null) return retitle(ctx, db, p, path, cur, idem, title, meta.note, { req, pre, strict });
    return unchanged(ctx, p, path, cur, idem, meta, { req, pre, strict });
  }
  if (cur && cur.kind !== "binary") throw new HttpError(409, "conflict", "A text file exists at this path");
  // Storage is checked before any byte is read (and again inside the publish statement), but after a replay or an
  // unchanged-bytes answer: neither adds anything, so a full workspace can still recover a write whose answer was lost.
  if (lg.workspaceId && !(await db.prepare(`SELECT ${lg.sql} AS ok`).bind(...lg.params).first("ok"))) {
    await explainLimit(env, lg.workspaceId, { storage_bytes: declared }, lg.limits, p.project_id);
    throw new HttpError(402, "limit_reached", "This workspace has reached its storage limit");
  }
  if (!req.body) throw new HttpError(400, "incomplete_body", "Body does not match Content-Length; PUT the whole file again");

  const artId = cur?.id ?? randomId("art");
  const revId = randomId("rev");
  const blobKey = blobPrefix(p.project_id, artId) + revId;
  // Intent first: a request that dies after this leaves the object for the sweep (cleanup.js sweepContentWrites).
  if (!(await stageBlobWrite(env, p.project_id, blobKey)))
    throw new HttpError(429, "rate_limited", "Too many file writes in progress in this project; retry shortly", { retry_after_seconds: 5 });
  let stored, replaceFolder = null;
  const tap = signatureTap(req.body);
  try {
    stored = await writeUploadBlob(env, { key: blobKey, body: tap.stream, size: declared, sha256: sha, contentType: mime });
  } catch (e) {
    await dropBlobWrite(env, blobKey);
    if (e instanceof HttpError) throw e;
    const k = isBlobWriteError(e);
    if (k === "digest") throw new HttpError(422, "integrity_mismatch", "The body's SHA-256 does not match X-Content-SHA256");
    if (k === "too_long" || k === "too_short") throw new HttpError(400, "incomplete_body", "Body does not match Content-Length; PUT the whole file again");
    throw e;
  }
  const published = await (async () => {
    if (stored.sha256 !== sha || stored.size !== declared) throw new HttpError(422, "integrity_mismatch", "The stored bytes do not match the declared size and SHA-256");
    if (!BINARY_TYPES[mime](tap.head())) throw new HttpError(422, "signature_mismatch", `Bytes are not a valid ${mime}`, { expected: mime });
    await testPause(env, req);
    const wf = blobWriteFence(blobKey);
    if (cur) {
      // A new version of the app's own file: fenced on the live publisher, the row as checked and the intent.
      const fence = replaceFence(p, cur, path, title, strict);
      replaceFolder = await folderFor(ctx, p, parsed, true);
      return publishRevision(ctx, p.project_id, cur.id, cur.head_rev, idem,
        { revId, blobKey, size: declared, sha256: sha, mime, chargeBlob: true, change_note: meta.note, fence: { sql: `${fence.sql} AND ${wf.sql}`, params: [...fence.params, ...wf.params] } },
        [refileStatement(db, cur, replaceFolder, revId), ...title === null ? [] : titleStatements(ctx, cur, title, replaceFolder.path, "EXISTS (SELECT 1 FROM revisions WHERE id = ?)", [revId]),
          textWriteComplete(env, blobKey)]);
    }
    return createBinary(ctx, p, parsed, { artId, revId, blobKey, size: declared, sha256: sha, idem, wf, title: meta.title ?? parsed.name, note: meta.note });
  })().catch(async (e) => {
    // Only a definite refusal drops the object; an unknown failure (a lost acknowledgement may hide a commit) is left
    // to the sweep, which deletes it only if no revision references it.
    if (!(e instanceof HttpError)) throw e;
    await dropBlobWrite(env, blobKey);
    if ([400, 402, 413, 422, 500, 503].includes(e.status)) throw e;
    const replay = await idemLookup(ctx, idem);
    if (replay) return replay;
    await assertStillAuthorized(db, p);
    await rowChecks(db, p, path, pre, strict);
    throw e.status === 409 ? e : new HttpError(409, "conflict", "Concurrent modification");
  });
  return answer(published, view(folderView(replaceFolder), cur ? title ?? cur.title : meta.title ?? parsed.name));
}

/** A new binary file of the app: its folder (created as needed), artifact and first revision in one fenced batch. */
async function createBinary(ctx, p, parsed, { artId, revId, blobKey, size, sha256, idem, wf, title, note }) {
  const { path, mime } = parsed;
  const folder = await folderFor(ctx, p, parsed, true);
  const adds = { storage_bytes: size };
  const lg = await projectLimitGuard(ctx.env, p.project_id, adds);
  const az0 = authzSql(ctx, p.project_id);
  const az = { sql: `${az0.sql} AND ${lg.sql} AND ${BASE_SQL} AND ${wf.sql}`, params: [...az0.params, ...lg.params, ...baseParams(p), ...wf.params] };
  const now = nowIso();
  const body = { file: fileView(path, artId, "binary", mime, 1, sha256, size, folder.id ? { id: folder.id, path: folder.path } : null, title) };
  const db = ctx.env.DB;
  const created = "EXISTS (SELECT 1 FROM artifacts WHERE id = ?)";
  const out = await runBatch(ctx, [
    idemInsert(ctx, idem, 201, body, az.sql, az.params),
    db.prepare(`INSERT INTO artifacts (id, project_id, kind, title, folder, folder_id, schema_id, publisher_id, export_name, head_rev, head_revision_id, created_at, updated_at)
      SELECT ?, ?, 'binary', ?, ?, ?, NULL, ?, ?, 1, ?, ?, ? WHERE ${az.sql}
        AND (? IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ? AND project_id = ?))`)
      .bind(artId, p.project_id, title, folder.path, folder.id, p.id, path, revId, now, now, ...az.params, folder.id, folder.id, p.project_id),
    db.prepare(`INSERT INTO revisions (id, artifact_id, project_id, rev_no, author_id, body, body_key, blob_key, size, sha256, mime, created_at, via_kind, via_id, via_label, client_info, change_note, on_behalf_of)
      SELECT ?, ?, ?, 1, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${created}`)
      .bind(revId, artId, p.project_id, ctx.principal.id, blobKey, size, sha256, mime, now, ...provenance(ctx, { change_note: note }), ctx.onBehalfOf ?? null, artId),
    audit(ctx, p.project_id, "artifact.create", artId, 1, "ok", created, [artId]),
    // A file is indexed by its title only.
    ...indexDocument(db, { artifactId: artId, revisionId: revId, sha256, text: "" }),
    textWriteComplete(ctx.env, blobKey)
  ], idem);
  if (!Array.isArray(out)) return out;
  if (!out[1].meta.changes) {
    if (lg.workspaceId) await explainLimit(ctx.env, lg.workspaceId, adds, lg.limits, p.project_id);
    throw new HttpError(403, "forbidden", "Grant no longer valid");
  }
  return { status: 201, body };
}

const RESTORE_BODY_MAX = 1024;
/** The body of a restore: exactly { "from_revision": N } as application/json (charset utf-8 if given). */
async function restoreBody(req) {
  const [type, ...params] = (req.headers.get("content-type") ?? "").split(";").map((x) => x.trim().toLowerCase());
  if (type !== "application/json" || params.some((x) => x.replace(/\s/g, "") !== "charset=utf-8")) throw new HttpError(415, "unsupported_type", "A restore's body is application/json: { \"from_revision\": <number> }");
  const bad = () => new HttpError(400, "invalid_input", "Body must be exactly { \"from_revision\": <whole number from 1 to 999999999> }");
  // Content-Length is required (as on PUT), so an oversized or streamed body is refused from the headers alone.
  const cl = req.headers.get("content-length");
  if (cl === null) throw new HttpError(411, "length_required", "Content-Length is required");
  if (!/^\d+$/.test(cl) || Number(cl) > RESTORE_BODY_MAX) throw bad();
  // Still read at most RESTORE_BODY_MAX bytes (the runtime holds the body to its Content-Length).
  const reader = req.body?.getReader();
  const chunks = [];
  let n = 0;
  if (reader) for (;;) {
    const r = await reader.read().catch(() => { throw bad(); });
    if (r.done) break;
    n += r.value.byteLength;
    if (n > RESTORE_BODY_MAX) { reader.cancel().catch(() => {}); throw bad(); }
    chunks.push(r.value);
  }
  const buf = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.byteLength; }
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf); } catch { throw bad(); }
  let v;
  try { v = JSON.parse(text); } catch { throw bad(); }
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).join() !== "from_revision") throw bad();
  const from = v.from_revision;
  if (!Number.isInteger(from) || from < 1 || from > 999999999) throw bad();
  return from;
}

/**
 * POST {path}/restore { from_revision }: an earlier version of this app's file becomes a new version (restored_from
 * recorded; the old versions never change). Needs If-Match (the current ETag) and an Idempotency-Key, and takes the
 * strict X-Agentlib-Expected-Revision / -File-Id and the X-Agentlib-Author / -Change-Note display headers (no title:
 * a restore is content only). Restoring the bytes the file already has writes nothing ({ unchanged: true }). Reuses
 * publishRevision with the same fences as a replace: the live publisher, the row as checked, the strict expectation and
 * storage (a restored version counts toward it).
 */
async function restoreFile({ req, env, db, p, requestId }, file) {
  await assertStillAuthorized(db, p);
  const { path } = parseAppPath(file);
  const key = idemKey(req.headers.get("idempotency-key"));
  const pre = parsePrecondition(req, false, "A restore");
  const strict = parseStrict(req);
  if (req.headers.get("x-agentlib-title") !== null) throw new HttpError(400, "invalid_input", "A restore takes no X-Agentlib-Title (it restores content only)");
  const meta = parseWriteMeta(req);
  const from = await restoreBody(req);
  const ctx = { ...pubCtx(env, p, requestId), onBehalfOf: meta.author };
  const op = "app.restore";
  const idem = { op, key, projectId: p.project_id, digest: await sha256Hex(JSON.stringify([op, path, pre.cond, from, ...meta.digest, ...strict.digest])) };
  const view = (b, cur, folder) => fileView(path, b.artifact_id, cur.kind, cur.mime, b.revision, b.sha256, b.size ?? cur.size, folder, cur.title);
  const restored = (res, cur, folder) => {
    const body = { file: view(res.body, cur, folder), restored_from: from, ...res.body.idempotent_replay ? { idempotent_replay: true } : {} };
    return json(body, res.status, { etag: body.file.etag });
  };
  const folderOfRow = async (row) => row?.folder_id
    ? { id: row.folder_id, path: await db.prepare("SELECT COALESCE(path, name) AS path FROM folders WHERE id = ?").bind(row.folder_id).first("path") }
    : null;
  const prior = await idemLookup(ctx, idem);
  if (prior) {
    // An unchanged answer (recorded because display headers were sent) is stored in App Files' own shape.
    if (prior.body.file) return json(prior.body, prior.status, { etag: prior.body.file.etag });
    // A restore stored publishRevision's shape: the file's kind, type and size come from the version it wrote.
    const row = await db.prepare("SELECT a.kind, a.title, a.folder_id, r.mime, r.size FROM artifacts a JOIN revisions r ON r.artifact_id = a.id AND r.rev_no = ? WHERE a.id = ? AND a.project_id = ?")
      .bind(prior.body.revision, prior.body.artifact_id, p.project_id).first();
    return restored(prior, { kind: row?.kind ?? null, mime: row?.mime ?? null, size: row?.size, title: row?.title ?? null }, await folderOfRow(row));
  }
  const cur = await rowChecks(db, p, path, pre, strict);
  const old = await db.prepare("SELECT * FROM revisions WHERE artifact_id = ? AND project_id = ? AND rev_no = ?").bind(cur.id, p.project_id, from).first();
  if (!old) throw new HttpError(404, "not_found", "Revision not found");
  if (old.sha256 === cur.sha256 && old.size === cur.size) return unchanged(ctx, p, path, cur, idem, meta, { req, pre, strict });
  // A version of another type (never written by App Files) can't come back at this path.
  if (old.mime !== cur.mime) throw new HttpError(409, "conflict", "That version has a different type than this path", { expected: cur.mime, found: old.mime });
  if (!old.blob_key && old.size > APP_FILE_MAX_BYTES) throw tooLargeText();
  const text = old.blob_key ? null : await getText(env, old);
  await testPause(env, req);
  try {
    const res = await publishRevision(ctx, p.project_id, cur.id, cur.head_rev, idem,
      { ...text === null ? { blobKey: old.blob_key } : { body: text }, size: old.size, sha256: old.sha256, mime: old.mime, restoredFrom: from,
        change_note: meta.note ?? "Restored version " + from, fence: replaceFence(p, cur, path, null, strict) },
      [], "artifact.restore_revision");
    if (res.body.idempotent_replay && res.body.file) return json(res.body, res.status, { etag: res.body.file.etag });
    return restored(res, { ...cur, size: old.size }, await folderOfRow(cur));
  } catch (e) {
    if (!(e instanceof HttpError) || [400, 402, 413, 422, 500, 503].includes(e.status)) throw e;
    // As a refused replace: an authorization change answers first, then the row as it is now (another writer won).
    await assertStillAuthorized(db, p);
    await rowChecks(db, p, path, pre, strict);
    throw e.status === 409 ? e : new HttpError(409, "conflict", "Concurrent modification");
  }
}

/** DELETE: move the file to the owner's trash. It keeps publisher_id (still the app's file), loses export_name (the path is free again). */
async function remove({ req, env, db, p, requestId }, rest) {
  await assertStillAuthorized(db, p);
  const { path } = parseAppPath(rest);
  const key = idemKey(req.headers.get("idempotency-key"));
  const pre = parsePrecondition(req, false);
  const strict = parseStrict(req);
  const ctx = pubCtx(env, p, requestId);
  const i = { op: "app.delete", key, projectId: p.project_id, digest: await sha256Hex(JSON.stringify(["app.delete", path, pre.cond, ...strict.digest])) };
  const prior = await idemLookup(ctx, i);
  if (prior) return json(prior.body, prior.status);
  // A same-key request that committed meanwhile wins over a state refusal.
  const refuse = async (err) => {
    const again = await idemLookup(ctx, i);
    if (again) return json(again.body, again.status);
    throw err;
  };
  const load = () => db.prepare(`SELECT a.*, r.sha256 FROM artifacts a LEFT JOIN revisions r ON r.id = a.head_revision_id
    WHERE a.publisher_id = ? AND a.project_id = ? AND a.export_name = ? AND a.head_rev > 0`).bind(...ownParams(p), path).first();
  // The delete's statement below is fenced on this row's id and head revision, so the strict check here is exact.
  const check = (row) => {
    if (!row) return missing();
    if (row.trashed_at) return trashedErr(path, row.id);
    if (pre.etag !== row.sha256) return stale(row);
    if ((strict.rev !== null && strict.rev !== row.head_rev) || (strict.fileId !== null && strict.fileId !== row.id)) return strictStale(row);
    return null;
  };
  const a = await load();
  const bad = check(a);
  if (bad) return refuse(bad);
  await testPause(env, req);
  const az = authzSql(ctx, p.project_id);
  const next = a.meta_version + 1;
  const now = nowIso();
  const gate = "EXISTS (SELECT 1 FROM artifacts WHERE id = ? AND meta_version = ? AND meta_request_id = ?)";
  const gp = [a.id, next, requestId];
  const body = { file: { path, file_id: a.id, trashed: true, revision: a.head_rev } };
  const out = await runBatch(ctx, [
    db.prepare(`UPDATE artifacts SET trashed_at = ?, export_name = NULL, meta_version = ?, meta_request_id = ?, updated_at = ?
      WHERE id = ? AND publisher_id = ? AND project_id = ? AND export_name = ? AND trashed_at IS NULL
        AND head_rev = ? AND meta_version = ? AND ${BASE_SQL} AND ${az.sql}`)
      .bind(now, next, requestId, now, a.id, ...ownParams(p), path, a.head_rev, a.meta_version, ...baseParams(p), ...az.params),
    metaBaselineInsert(ctx, a, gate, gp),
    metaVersionInsert(ctx, a, next, { title: a.title, folder: a.folder, tags: a.tags, trashed: true, description: a.template_description, restoredFrom: null }, {}, gate, gp),
    idemInsert(ctx, i, 200, body, gate, gp),
    audit(ctx, p.project_id, "artifact.trash", a.id, null, "ok", gate, gp),
    ...unindexDocument(db, a.id)
  ], i);
  if (!Array.isArray(out)) return json(out.body, out.status);
  if (!out[0].meta.changes) {
    // Authorization first, then the row as it is now.
    await assertStillAuthorized(db, p);
    return refuse(check(await load()) ?? new HttpError(409, "conflict", "Concurrent modification"));
  }
  return json(body, 200);
}
