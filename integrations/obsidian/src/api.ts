// Agent Library /v1 client. The transport is injected: Obsidian's requestUrl in the plugin,
// global fetch in tests. Nothing here imports "obsidian".

export interface HttpRequest { method: string; url: string; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; headers: Record<string, string>; text: () => Promise<string>; bytes: () => Promise<ArrayBuffer> }
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status; this.code = code; this.extra = extra;
  }
}

export interface Project { id: string; title: string; access: "read" | "read_write"; web_url?: string }
export interface FileItem {
  id: string; project_id: string; kind: string; title: string; folder: string; tags: string[];
  revision: number; meta_version: number; trashed: boolean; updated_at: string; web_url?: string;
}
export interface FileRead {
  file: FileItem;
  revision: { rev: number; sha256: string; mime: string; size: number };
  body?: string;
  content_path: string;
}
export interface ChangeEvent {
  event_id: string; type: string; project_id: string; artifact_id: string; occurred_at: string;
  tombstone?: boolean; revision?: number; sha256?: string; changed_fields?: string[]; connection_label?: string; web_url?: string;
}
export interface ChangesPage { changes: ChangeEvent[]; next_cursor: string; has_more: boolean; initialized?: boolean }
export interface WriteResult {
  status?: string; artifact_id: string; revision?: number; sha256?: string; web_url?: string; proposal_id?: string;
}

/** Cursor errors after which the only safe move is a fresh checkpoint plus a full reconcile. */
export const RESYNC_CODES = new Set(["cursor_expired", "cursor_scope_changed", "cursor_wrong_project", "invalid_cursor", "unsupported_cursor_version"]);
export const isResync = (e: unknown) => e instanceof ApiError && (RESYNC_CODES.has(e.code) || e.extra.resync_required === true);

/** Normalise what the user typed: the MCP host, with or without /v1 or /mcp. https only, except loopback. */
export function normalizeBase(input: string): string {
  let u: URL;
  try { u = new URL(String(input ?? "").trim()); } catch { throw new Error("Enter the library's MCP host URL, e.g. https://library-mcp.example.com"); }
  const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
  if (u.protocol !== "https:" && !(loopback && u.protocol === "http:")) throw new Error("The library URL must use https");
  if (u.username || u.password) throw new Error("Don't put credentials in the URL");
  return u.origin;
}

const RETRY_CAP_S = 60;

export class LibraryClient {
  readonly base: string;
  private readonly token: () => string | null;
  private readonly transport: Transport;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  constructor(base: string, token: () => string | null, transport: Transport,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), maxRetries = 3) {
    this.base = normalizeBase(base);
    this.token = token; this.transport = transport; this.sleep = sleep; this.maxRetries = maxRetries;
  }

  private async send(method: string, path: string, opts: { body?: unknown; idem?: string; query?: Record<string, string | undefined> } = {}): Promise<HttpResponse> {
    const token = this.token();
    if (!token) throw new ApiError(0, "no_api_key", "Add an Agent Library API key in the plugin settings");
    const url = new URL(this.base + "/v1" + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.idem) headers["idempotency-key"] = opts.idem;
    const req: HttpRequest = { method, url: url.toString(), headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) };
    for (let attempt = 0; ; attempt++) {
      let res: HttpResponse;
      try { res = await this.transport(req); } catch (e) { throw new ApiError(0, "network_error", `Can't reach the library: ${(e as Error)?.message ?? e}`); }
      if (res.status === 429 && attempt < this.maxRetries) {
        // Same request, same idempotency key: a replay can never apply a write twice.
        const ra = Number(res.headers["retry-after"] ?? res.headers["Retry-After"]);
        await this.sleep(Math.min(RETRY_CAP_S, Number.isFinite(ra) && ra > 0 ? ra : 30) * 1000);
        continue;
      }
      if (res.status >= 400) throw await toError(res);
      return res;
    }
  }

  private async json<T>(method: string, path: string, opts: Parameters<LibraryClient["send"]>[2] = {}): Promise<T> {
    const res = await this.send(method, path, opts);
    const text = await res.text();
    try { return JSON.parse(text) as T; } catch { throw new ApiError(res.status, "bad_response", "The library returned something that isn't JSON (check the URL: use the MCP host, not the app host)"); }
  }

  projects() { return this.json<{ projects: Project[] }>("GET", "/projects").then((r) => r.projects); }
  changes(pid: string, cursor?: string) { return this.json<ChangesPage>("GET", `/projects/${enc(pid)}/changes`, { query: { cursor, limit: "50" } }); }
  listFiles(pid: string, cursor?: string) {
    return this.json<{ files: FileItem[]; next_cursor: string | null }>("GET", `/projects/${enc(pid)}/files`, { query: { cursor } });
  }
  getFile(pid: string, fid: string) { return this.json<FileRead>("GET", `/projects/${enc(pid)}/files/${enc(fid)}`); }
  async content(pid: string, fid: string, rev: number): Promise<ArrayBuffer> {
    return (await this.send("GET", `/projects/${enc(pid)}/files/${enc(fid)}/content`, { query: { revision: String(rev) } })).bytes();
  }
  create(pid: string, input: { title: string; body: string; folder?: string; change_note?: string }, idem: string) {
    return this.json<WriteResult>("POST", `/projects/${enc(pid)}/files`, { body: { kind: "markdown", ...input }, idem });
  }
  save(pid: string, fid: string, input: { expected_revision: number; body: string; change_note?: string }, idem: string) {
    return this.json<WriteResult>("PUT", `/projects/${enc(pid)}/files/${enc(fid)}`, { body: input, idem });
  }
}

const enc = encodeURIComponent;

async function toError(res: HttpResponse): Promise<ApiError> {
  let body: any = null;
  try { body = JSON.parse(await res.text()); } catch {}
  const e = body?.error ?? {};
  const { code, message, ...extra } = e;
  const fallback = res.status === 401 ? "The API key was rejected (expired, revoked or mistyped)"
    : res.status === 404 ? "Not found (or this API key can't use that project)" : `Request failed (HTTP ${res.status})`;
  return new ApiError(res.status, typeof code === "string" ? code : `http_${res.status}`, typeof message === "string" ? message : fallback, extra);
}

/** A deterministic idempotency key: the same intended write always replays instead of applying twice. */
export async function idemKeyFor(parts: unknown[]): Promise<string> {
  return "obs-" + (await sha256Hex(JSON.stringify(parts))).slice(0, 48);
}

export async function sha256Hex(data: string | ArrayBuffer): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
