// Pure frontmatter helpers. The plugin only ever adds, replaces or removes its own top-level
// `agent-library-*` keys, each on a single line, and leaves every other byte of the note alone.

export const KEY_PREFIX = "agent-library-";
export type LinkFields = Partial<Record<"project" | "id" | "revision" | "url" | "proposal", string | number | null>>;

interface Split { yaml: string[]; rest: string; eol: string }

function split(text: string): Split | null {
  const m = /^---(\r?\n)/.exec(text);
  if (!m) return null;
  const eol = m[1];
  const yaml: string[] = [];
  let pos = m[0].length;
  for (;;) {
    const nl = text.indexOf("\n", pos);
    let line = text.slice(pos, nl < 0 ? text.length : nl);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    const next = nl < 0 ? text.length : nl + 1;
    // The rest is sliced from the original text, so its bytes and line endings are untouched.
    if (line === "---" || line === "...") return { yaml, rest: text.slice(next), eol };
    if (nl < 0) return null; // unterminated: not frontmatter
    yaml.push(line);
    pos = next;
  }
}

const ours = (line: string) => line.startsWith(KEY_PREFIX) && /^[a-z-]+:/.test(line);

function encode(v: string | number): string {
  return typeof v === "number" ? String(v) : JSON.stringify(v); // a JSON string is a valid YAML double-quoted scalar
}

/** Set (or, with null, remove) agent-library-* keys. Creates a frontmatter block when there is none. */
export function setLinkFields(text: string, fields: LinkFields): string {
  const s = split(text);
  const eol = s?.eol ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const names = Object.keys(fields).map((k) => KEY_PREFIX + k);
  const kept = (s?.yaml ?? []).filter((l) => !names.some((n) => l.startsWith(n + ":")));
  const add = Object.entries(fields)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${KEY_PREFIX}${k}: ${encode(v as string | number)}`);
  const yaml = [...kept, ...add];
  const rest = s ? s.rest : text;
  if (!yaml.length) return rest;
  return `---${eol}${yaml.join(eol)}${eol}---${eol}${rest}`;
}

/** The note as it should be stored in the library: without the plugin's own keys. */
export function stripLinkFields(text: string): string {
  const s = split(text);
  if (!s || !s.yaml.some(ours)) return text;
  const yaml = s.yaml.filter((l) => !ours(l));
  if (!yaml.length || yaml.every((l) => !l.trim())) return s.rest;
  return `---${s.eol}${yaml.join(s.eol)}${s.eol}---${s.eol}${s.rest}`;
}

/** Read the plugin's keys back. Only single-line scalars, which is all the plugin writes. */
export function readLinkFields(text: string): Record<string, string | number> {
  const s = split(text);
  const out: Record<string, string | number> = {};
  if (!s) return out;
  for (const line of s.yaml) {
    const m = /^agent-library-([a-z-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2].trim();
    let v: string | number = raw;
    if (/^-?\d+$/.test(raw)) v = Number(raw);
    else if (raw.startsWith('"')) { try { v = JSON.parse(raw); } catch { v = raw.slice(1, -1); } }
    else if (raw.startsWith("'") && raw.endsWith("'")) v = raw.slice(1, -1).replace(/''/g, "'");
    out[m[1]] = v;
  }
  return out;
}
