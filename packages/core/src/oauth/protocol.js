// MCP 2026-07-28 is per-request. Never negotiate it via legacy initialize.
export const MODERN = "2026-07-28";
export const HANDSHAKE = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const VERSIONS = [MODERN, ...HANDSHAKE];
const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function headerName(value) {
  if (!value?.startsWith("=?base64?") || !value.endsWith("?=")) return value;
  try {
    const binary = atob(value.slice(9, -2));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

// Run after authentication and body limits, before dispatch (including notifications).
export function protocolError(headers, msg) {
  const pv = headers.get("mcp-protocol-version");
  const meta = msg.params?._meta;
  const version = meta?.[VERSION];
  const method = headers.get("mcp-method");
  const name = headers.get("mcp-name");
  const mismatch = { code: -32020, message: "MCP header mismatch" };
  if (pv && !VERSIONS.includes(pv)) {
    return { code: -32022, message: "Unsupported protocol version", data: { supported: VERSIONS, requested: pv } };
  }
  if (version !== undefined && pv !== version) return mismatch;
  if (method !== null && method !== msg.method) return mismatch;
  const field = msg.method === "resources/read" ? "uri" :
    ["tools/call", "prompts/get"].includes(msg.method) ? "name" : null;
  if (name !== null && (!field || typeof msg.params?.[field] !== "string" || headerName(name) !== msg.params[field])) return mismatch;
  if (pv !== MODERN) return msg.method === "server/discover" ? mismatch : null;
  if (!method || (field && !name)) return mismatch;
  if (!object(meta) || !version || !object(meta[CAPABILITIES])) {
    return { code: -32602, message: "Missing or invalid MCP request metadata" };
  }
  return null;
}

// Only fixed labels and protocol codes. Never log client-provided strings, IDs or contents.
const METHODS = new Set(["server/discover", "initialize", "notifications/initialized", "tools/list", "tools/call", "ping"]);
export function diagnostic(method, version, status, error, toolError) {
  return {
    method: METHODS.has(method) ? method : "other",
    version: VERSIONS.includes(version) ? version : version === null ? "absent" : "other",
    status, rpc_error: Number.isInteger(error) ? error : null, tool_error: !!toolError
  };
}
