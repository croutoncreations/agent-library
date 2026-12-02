// Agent inbox: a one-way, read-only mirror of library projects into a vault folder.
//
// Protocol (docs/project-changes.md "Race-safe resync"): take a changes checkpoint FIRST, then list and
// reconcile current content, then consume changes after the checkpoint. Events are only hints: every
// change is applied by re-reading the item's current state, so duplicates and reordering are harmless.
// The cursor is saved only after its page has been applied (at-least-once).
//
// Local edits are never destroyed: if a mirrored file was changed in the vault, it is kept as a
// "(local edit)" copy before the library version replaces or removes it.

import { ApiError, isResync, sha256Hex, type FileItem, type LibraryClient } from "./api.ts";
import { readLinkFields, setLinkFields, stripLinkFields } from "./frontmatter.ts";
import { fileNameFor, joinPath, safeSegment, vaultPathFor, withSuffix } from "./paths.ts";
import type { VaultLike } from "./vault.ts";

export interface MirrorItem { path: string; rev: number; hash: string; title: string; folder: string }
export interface MirrorState { cursor: string | null; items: Record<string, MirrorItem> }
export interface SyncReport { written: number; moved: number; removed: number; keptLocal: string[]; skipped: number; resynced: boolean }

const MIRRORED_KINDS = new Set(["markdown", "binary"]);

export class InboxMirror {
  private readonly api: LibraryClient;
  private readonly vault: VaultLike;
  readonly projectId: string;
  /** Vault folder for this project, e.g. "Agent Library/Launch plan". */
  readonly root: string;
  readonly state: MirrorState;
  /** Persist state; called after each applied page and at the end of a sync. */
  private readonly persist: () => Promise<void>;
  constructor(api: LibraryClient, vault: VaultLike, projectId: string, root: string, state: MirrorState, persist: () => Promise<void>) {
    this.api = api; this.vault = vault; this.projectId = projectId; this.root = root; this.state = state; this.persist = persist;
  }

  /** Bring the mirror up to date. Falls back to a full reconcile when there's no usable cursor. */
  async sync(): Promise<SyncReport> {
    const report: SyncReport = { written: 0, moved: 0, removed: 0, keptLocal: [], skipped: 0, resynced: false };
    if (!this.state.cursor) { await this.fullReconcile(report); return report; }
    try { await this.poll(report); }
    catch (e) {
      if (!isResync(e)) throw e;
      this.state.cursor = null;
      await this.fullReconcile(report);
    }
    return report;
  }

  private async poll(report: SyncReport) {
    for (;;) {
      const page = await this.api.changes(this.projectId, this.state.cursor ?? undefined);
      // The last event per artifact on the page decides; the current state is re-read anyway.
      const last = new Map<string, boolean>();
      for (const e of page.changes) { last.delete(e.artifact_id); last.set(e.artifact_id, !!e.tombstone); }
      for (const [id, tomb] of last) {
        if (tomb) await this.removeLocal(id, report);
        else await this.reconcileById(id, report);
      }
      this.state.cursor = page.next_cursor;
      await this.persist();
      if (!page.has_more) return;
    }
  }

  private async fullReconcile(report: SyncReport) {
    report.resynced = true;
    const checkpoint = await this.api.changes(this.projectId); // checkpoint before listing, never after
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.api.listFiles(this.projectId, cursor);
      for (const f of page.files) {
        if (seen.has(f.id)) continue; // offset paging can repeat a row while things change
        seen.add(f.id);
        if (!MIRRORED_KINDS.has(f.kind)) { report.skipped++; continue; }
        await this.reconcileListed(f, report);
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    // Mirrored before but not listed now: usually trashed, but offset paging can also skip a live row while
    // other rows move. Ask about each one directly; only a 404 removes it.
    for (const id of Object.keys(this.state.items)) if (!seen.has(id)) await this.reconcileById(id, report);
    this.state.cursor = checkpoint.next_cursor;
    await this.persist();
  }

  /** Cheap path for listing: skip the read when nothing about the item changed and the file is intact. */
  private async reconcileListed(f: FileItem, report: SyncReport) {
    const rec = this.state.items[f.id];
    if (rec && rec.rev === f.revision && rec.title === f.title && rec.folder === f.folder && (await this.intact(rec))) return;
    await this.reconcileById(f.id, report);
  }

  private async reconcileById(id: string, report: SyncReport) {
    let read;
    try { read = await this.api.getFile(this.projectId, id); }
    catch (e) {
      if (e instanceof ApiError && e.status === 404) { await this.removeLocal(id, report); return; }
      throw e;
    }
    const { file, revision } = read;
    const name = MIRRORED_KINDS.has(file.kind) ? fileNameFor(file.title, file.kind, revision.mime) : null;
    if (!name) { report.skipped++; return; }

    let rec = this.state.items[id];
    const base = vaultPathFor(this.root, file.folder, name);
    const candidates = [base, withSuffix(base, id.slice(-6)), withSuffix(base, id)];
    // A file left behind by an earlier mirror of this project (turned off and on, another device, lost state):
    // take it over so it's updated in place instead of duplicated. If it was edited since, it's adopted as
    // "not intact", so the normal path below keeps it as a "(local edit)" copy before writing.
    if (!rec) {
      for (const p of candidates.slice(0, 2)) {
        if (!(await this.vault.exists(p)) || this.trackedBy(p, id)) continue;
        const adopted = await this.adoptable(p, id, file.kind, revision.sha256);
        if (adopted !== null) { rec = { path: p, rev: -1, hash: adopted, title: file.title, folder: file.folder }; break; }
      }
    }
    // Never write over a file the mirror doesn't own: the target is either our own file or a free path.
    let path = "";
    for (let i = 0; !path; i++) {
      const p = i < candidates.length ? candidates[i] : withSuffix(base, `${id} ${i - 1}`);
      if (p === rec?.path || (!(await this.vault.exists(p)) && !this.trackedBy(p, id))) path = p;
    }

    // Content first, so a failed download leaves the old file untouched.
    let data: string | ArrayBuffer;
    if (file.kind === "markdown") {
      data = setLinkFields(read.body ?? "", { project: this.projectId, id, revision: revision.rev, url: file.web_url ?? null });
    } else {
      data = await this.api.content(this.projectId, id, revision.rev);
      if ((await sha256Hex(data)) !== revision.sha256) throw new Error(`Download of "${file.title}" didn't match its checksum; try again`);
    }
    const hash = await sha256Hex(data);

    let current = rec?.path;
    if (rec && rec.path !== path && (await this.vault.exists(rec.path))) {
      if (await this.intact(rec)) { await this.vault.rename(rec.path, path); report.moved++; current = path; }
      else await this.keepLocal(rec.path, report);
    } else if (rec && (await this.vault.exists(path)) && !(await this.intact({ ...rec, path }))) {
      await this.keepLocal(path, report);
    }
    if (rec && rec.hash === hash && current === path && (await this.vault.exists(path))) {
      this.state.items[id] = { ...rec, path, rev: revision.rev, title: file.title, folder: file.folder };
      return;
    }
    if (typeof data === "string") await this.vault.writeText(path, data);
    else await this.vault.writeBinary(path, data);
    this.state.items[id] = { path, rev: revision.rev, hash, title: file.title, folder: file.folder };
    report.written++;
  }

  /**
   * If the untracked file at `path` is this item's mirror copy, return the hash to record for it: its own
   * hash when it's exactly what a mirror wrote (so it counts as intact), or "" when it was edited since.
   * Returns null when the file isn't ours at all.
   */
  private async adoptable(path: string, id: string, kind: string, currentSha: string): Promise<string | null> {
    if (kind !== "markdown") {
      const h = await sha256Hex(await this.vault.readBinary(path));
      return h === currentSha ? h : null; // an unknown binary with our name isn't provably ours
    }
    const local = await this.vault.readText(path);
    const link = readLinkFields(local);
    if (link.id !== id || link.project !== this.projectId) return null;
    const bodyHash = await sha256Hex(stripLinkFields(local));
    if (bodyHash === currentSha) return sha256Hex(local); // already the current text
    const rev = Number(link.revision);
    if (!Number.isInteger(rev) || rev < 1) return "";
    let original: ArrayBuffer;
    try { original = await this.api.content(this.projectId, id, rev); } catch (e) { if (e instanceof ApiError && e.status === 404) return ""; throw e; }
    return bodyHash === (await sha256Hex(original)) ? sha256Hex(local) : "";
  }

  private async removeLocal(id: string, report: SyncReport) {
    const rec = this.state.items[id];
    if (!rec) return;
    delete this.state.items[id];
    if (!(await this.vault.exists(rec.path))) return;
    if (await this.intact(rec)) { await this.vault.trash(rec.path); report.removed++; }
    else await this.keepLocal(rec.path, report);
  }

  /** Is the vault file exactly what the mirror last wrote? */
  private async intact(rec: MirrorItem): Promise<boolean> {
    if (!(await this.vault.exists(rec.path))) return false;
    const isText = rec.path.endsWith(".md");
    const local = isText ? await this.vault.readText(rec.path) : await this.vault.readBinary(rec.path);
    return (await sha256Hex(local)) === rec.hash;
  }

  private async keepLocal(path: string, report: SyncReport) {
    let target = withSuffix(path, "local edit");
    for (let n = 2; await this.vault.exists(target); n++) target = withSuffix(path, `local edit ${n}`);
    await this.vault.rename(path, target);
    report.keptLocal.push(target);
  }

  private trackedBy(path: string, except: string) {
    return Object.entries(this.state.items).some(([id, r]) => id !== except && r.path === path);
  }

  /**
   * The user pushed a mirrored note and it was published as `revision` with body hash `bodyHash`. Record the
   * note as the mirror's own only if it still holds exactly that body; text typed during the push stays a
   * local edit.
   */
  async notePushed(id: string, revision: number, bodyHash: string) {
    const rec = this.state.items[id];
    if (!rec || !(await this.vault.exists(rec.path))) return;
    const text = await this.vault.readText(rec.path);
    if ((await sha256Hex(stripLinkFields(text))) !== bodyHash) return;
    this.state.items[id] = { ...rec, rev: revision, hash: await sha256Hex(text) };
    await this.persist();
  }
}

export function projectRoot(inboxRoot: string, title: string): string {
  return joinPath(inboxRoot, safeSegment(title));
}
