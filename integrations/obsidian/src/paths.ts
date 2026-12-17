// Pure path helpers: map library titles and folder paths to safe vault paths.

// Characters Obsidian rejects in file names or that break links: \ / : * ? " < > | # ^ [ ]
const UNSAFE = /[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g;
const MAX_NAME = 120;

/** One safe path segment. Never empty, never "." or "..", no separators. */
export function safeSegment(s: string, fallback = "Untitled"): string {
  let out = String(s ?? "").replace(UNSAFE, "-").replace(/\s+/g, " ").trim();
  out = out.replace(/^[.\s]+|[.\s]+$/g, "");
  if (out.length > MAX_NAME) out = out.slice(0, MAX_NAME).trim();
  return out || fallback;
}

export function joinPath(...parts: string[]): string {
  return parts.flatMap((p) => p.split("/")).map((p) => p.trim()).filter(Boolean).join("/");
}

/** A vault folder path from user settings: each segment made safe. */
export function safeFolderPath(p: string): string {
  return joinPath(...String(p ?? "").split("/").filter((s) => s.trim()).map((s) => safeSegment(s)));
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

const MIME_EXT: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "application/pdf": "pdf", "video/mp4": "mp4", "video/webm": "webm",
};

export function extensionFor(kind: string, mime?: string | null): string | null {
  if (kind === "markdown") return "md";
  if (kind === "binary") return (mime && MIME_EXT[mime.split(";")[0].trim().toLowerCase()]) || null;
  return null;
}

/** File name for a library item: the title made safe, with the right extension. */
export function fileNameFor(title: string, kind: string, mime?: string | null): string | null {
  const ext = extensionFor(kind, mime);
  if (!ext) return null;
  let base = safeSegment(title);
  // Uploads are often titled "shot.png"; "notes.md" documents too. Don't double the extension.
  const lower = base.toLowerCase();
  if (lower.endsWith("." + ext) || (ext === "jpg" && lower.endsWith(".jpeg"))) return base;
  return `${base}.${ext}`;
}

/** Where a library item lives under the inbox root: root/<folder path>/<file name>. */
export function vaultPathFor(root: string, folder: string, name: string): string {
  const segs = String(folder ?? "").split("/").map((s) => s.trim()).filter((s) => s && s !== "." && s !== "..").map((s) => safeSegment(s));
  return joinPath(root, ...segs, name);
}

/** Insert a suffix before the extension: "a/b.md" + "x" -> "a/b (x).md". */
export function withSuffix(path: string, suffix: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot > slash + 1) return `${path.slice(0, dot)} (${suffix})${path.slice(dot)}`;
  return `${path} (${suffix})`;
}
