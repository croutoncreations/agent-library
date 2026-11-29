
function randomId(prefix, bytes = 12) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + "_" + b64url(b);
}
function b64url(b) {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function hex(buf) {
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store", ...headers }
  });
}
function errorBody(e) {
  return { error: { code: e.code, message: e.message, ...e.extra ?? {} } };
}
function str(v, name, max, opts = {}) {
  if (v === void 0 || v === null) {
    if (opts.optional) return "";
    throw new HttpError(400, "invalid_input", `${name} is required`);
  }
  if (typeof v !== "string") throw new HttpError(400, "invalid_input", `${name} must be a string`);
  if (v.length < (opts.min ?? 0)) throw new HttpError(400, "invalid_input", `${name} too short`);
  if (v.length > max) throw new HttpError(413, "too_large", `${name} exceeds ${max} characters`);
  return v;
}
function int(v, name, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
    throw new HttpError(400, "invalid_input", `${name} must be an integer in [${min}, ${max}]`);
  return v;
}
// An app's per-write author label (App Files X-Agentlib-Author, docs/app-connect.md), shown as "<label> via <app>". Shared
// by the API and backup restore/import. NFC; no control, format (bidi, zero-width), separator, private-use or unassigned
// characters and no blank fillers, so a label can't hide or reorder the app's name; at least one letter or digit; not
// a name the UI uses for people ("You", "Owner", "Unknown") and no " via " of its own. Returns the clean label or throws.
var APP_AUTHOR_MAX = 80;
var AUTHOR_BAD = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\u115F\u1160\u3164\uFFA0]/u;
var AUTHOR_RESERVED = new Set(["you", "owner", "unknown"]);
function appAuthorLabel(v, name = "X-Agentlib-Author") {
  if (typeof v !== "string") throw new HttpError(400, "invalid_input", `${name} must be a string`);
  const s = v.normalize("NFC");
  if (AUTHOR_BAD.test(s)) throw new HttpError(400, "invalid_input", `${name} must not contain control, formatting or invisible characters`);
  const label = s.replace(/\s+/gu, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(label)) throw new HttpError(400, "invalid_input", `${name} needs at least one letter or digit`);
  if (label.length > APP_AUTHOR_MAX) throw new HttpError(413, "too_large", `${name} exceeds ${APP_AUTHOR_MAX} characters`);
  if (AUTHOR_RESERVED.has(label.toLowerCase()) || / via /i.test(label)) throw new HttpError(400, "invalid_input", `${name} can't be "You", "Owner" or "Unknown", or contain " via "`);
  return label;
}
// Version history: shared input schema and the MCP client name reader (docs/version-history.md).
var CHANGE_NOTE_MAX = 280;
var CHANGE_NOTE_SCHEMA = { type: "string", maxLength: 280, description: "Why this change was made, in one line (e.g. \"Fixed the broken table in Results\"). The owner sees it in the document's history next to who made it. Expected on every change; optional only for old clients." };
// MCP clientInfo is self-reported by the client; never treated as identity. Standard MCP only, nothing custom:
// MCP 2026-07-28 clients send it on every request (params._meta["io.modelcontextprotocol/clientInfo"]); older
// clients send it once, in initialize params.clientInfo, which the endpoints remember on the connection/grant
// (rememberClientInfo) and use when a request carries none. Returns "name version" (<= 120 printable chars) or null.
function mcpClientInfo(params, fallback) {
  const m = params && typeof params === "object" ? params._meta : null;
  const ci = m && typeof m === "object" && m["io.modelcontextprotocol/clientInfo"] || params && params.clientInfo;
  let s = null;
  if (ci && typeof ci === "object" && typeof ci.name === "string") s = ci.name + (typeof ci.version === "string" ? " " + ci.version : "");
  if (typeof s !== "string") s = typeof fallback === "string" ? fallback : null;
  if (s === null) return null;
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
  return s || null;
}
// Remember the initialize clientInfo for clients that do not repeat it per request. Best effort, never fails a call.
async function rememberClientInfo(env, table, id, params) {
  const s = mcpClientInfo(params, null);
  if (!s || !id || (table !== "oauth_connections" && table !== "grants")) return;
  await env.DB.prepare(`UPDATE ${table} SET client_info = ? WHERE id = ? AND (client_info IS NULL OR client_info <> ?)`).bind(s, id, s).run().catch(() => {});
}
function idemKey(v) {
  if (typeof v !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(v))
    throw new HttpError(400, "idempotency_key_required", "Idempotency key (8-128 chars [A-Za-z0-9._:-]) is required");
  return v;
}
var HttpError, nowIso, nowMs;
HttpError = class extends Error {
  constructor(status, code, message, extra) {
    super(message ?? code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
};
nowIso = () => (/* @__PURE__ */ new Date()).toISOString();
nowMs = () => Date.now();

/**
 * A request body as UTF-8 text, refused once it passes maxBytes (UTF-8 bytes, not characters): a Content-Length over the
 * cap is refused before reading, and the stream is counted as it arrives (a missing or understated length can't pass).
 * Returns null when the body is too large (the caller answers in its own error format).
 */
// An over-cap body is still read (and discarded, never buffered) up to DRAIN_BYTES before the 413 is sent: a client
// that writes the whole body before reading the response would otherwise see a reset connection instead of the 413.
var DRAIN_BYTES = 16 * 1024 * 1024;
async function drainOrCancel(reader, seen) {
  let n = seen;
  for (;;) {
    const { done, value } = await reader.read().catch(() => ({ done: true }));
    if (done) return;
    n += value.byteLength;
    if (n > DRAIN_BYTES) { await reader.cancel().catch(() => {}); return; }
  }
}
async function readTextCapped(req, maxBytes) {
  const declared = req.headers.get("content-length");
  const reader = req.body?.getReader();
  if (declared !== null && !(Number(declared) <= maxBytes)) {
    if (reader) await drainOrCancel(reader, 0);
    return null;
  }
  if (!reader) return "";
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) {
      parts.length = 0; // nothing read so far is kept while the rest is discarded
      await drainOrCancel(reader, n);
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder().decode(all);
}

/**
 * The `truncated` field of a capped list response: the names of the lists that hit their cap (each query fetches cap+1
 * rows and returns cap). An empty array means every list is complete. { members: true, invites: false } -> ["members"].
 */
const cutLists = (flags) => Object.keys(flags).filter((k) => flags[k]);

/** expires_at for credentials that never expire (OAuth connections, "never" API keys): 9999-01-01. */
const NEVER_EXPIRES_AT = Date.UTC(9999, 0, 1);
/** An error's fields for a server log line: its name (or type) and message, except a SyntaxError's message, which
 *  quotes the input it failed to parse (content). Used by the catch-all loggers `unhandled` (index.js),
 *  `file_transfer_error` (oauth/mcp.js) and `content_host_error` (view-links.js). */
function errorLogFields(e) {
  return [e?.name ?? typeof e, e?.name === "SyntaxError" ? "" : e?.message];
}
const b64 = (b) => {
  let s = "";
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export { b64, unb64, NEVER_EXPIRES_AT, APP_AUTHOR_MAX, appAuthorLabel, CHANGE_NOTE_MAX, CHANGE_NOTE_SCHEMA, DRAIN_BYTES, HttpError, b64url, cutLists, errorBody, errorLogFields, hex, idemKey, int, json, mcpClientInfo, nowIso, nowMs, randomId, readTextCapped, rememberClientInfo, sha256Hex, str };
