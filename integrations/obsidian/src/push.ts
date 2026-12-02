// "Send to Agent Library": create a library document from a note, or save a new revision of the one it's
// linked to. The link lives in the note's own frontmatter (agent-library-project/id/revision/url); those
// keys are stripped before sending, so the library copy is the note as written.

import { ApiError, idemKeyFor, sha256Hex, type LibraryClient, type WriteResult } from "./api.ts";
import { readLinkFields, setLinkFields, stripLinkFields } from "./frontmatter.ts";

export interface PushTarget { projectId: string; folder: string }
export type PushOutcome =
  | { kind: "created" | "updated" | "unchanged"; id: string; revision: number; url?: string }
  | { kind: "pending_review"; id: string; proposal: string; url?: string }
  | { kind: "cancelled" };

export interface PushDeps {
  api: LibraryClient;
  /** Ask before replacing a library copy that changed since this note was last pushed. */
  confirmOverwrite: (info: { title: string; yourRevision: number; libraryRevision: number }) => Promise<boolean>;
  /** Ask before creating a fresh copy when the linked one is gone (trashed, or the key lost access). */
  confirmRecreate: (info: { title: string }) => Promise<boolean>;
}

const NOTE = "Sent from Obsidian";

/**
 * Push one note. `text` is the note as it is now; the returned `linkFields` must be written back with
 * setLinkFields (via a read-modify-write, so edits made meanwhile survive).
 */
export async function pushNote(deps: PushDeps, note: { title: string; text: string; path: string; created: number }, target: PushTarget): Promise<PushOutcome> {
  const { api } = deps;
  const link = readLinkFields(note.text);
  const body = stripLinkFields(note.text);
  const bodyHash = await sha256Hex(body);
  const linked = typeof link.id === "string" && link.project === target.projectId && typeof link.revision === "number";

  if (linked) {
    const id = link.id as string;
    let expected = link.revision as number;
    for (;;) {
      try {
        const r = await api.save(target.projectId, id, { expected_revision: expected, body, change_note: NOTE },
          await idemKeyFor(["save", target.projectId, id, expected, bodyHash]));
        return outcome(r, "updated", id);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        if (e.code === "revision_conflict") {
          const current = Number(e.extra.current_revision);
          // Already identical (e.g. pushed from another device)? Then just relink, don't make a new version.
          const cur = await api.getFile(target.projectId, id);
          if (cur.body !== undefined && (await sha256Hex(cur.body)) === bodyHash)
            return { kind: "unchanged", id, revision: cur.revision.rev, url: cur.file.web_url };
          if (!Number.isInteger(current) || current === expected) throw e;
          if (!(await deps.confirmOverwrite({ title: note.title, yourRevision: expected, libraryRevision: current }))) return { kind: "cancelled" };
          expected = current;
          continue;
        }
        if (e.status === 404) {
          if (!(await deps.confirmRecreate({ title: note.title }))) return { kind: "cancelled" };
          break;
        }
        throw e;
      }
    }
  }

  const title = note.title.trim().slice(0, 200) || "Untitled";
  const r = await api.create(target.projectId, { title, body, folder: target.folder, change_note: NOTE },
    // The note's identity (vault path + creation time) is in the key: two different notes with the same
    // title and text create two documents, while a retry of this same send replays.
    await idemKeyFor(["create", target.projectId, target.folder, title, bodyHash, note.path, note.created, linked ? link.id : null]));
  return outcome(r, "created", r.artifact_id);
}

function outcome(r: WriteResult, kind: "created" | "updated", id: string): PushOutcome {
  if (r.status === "pending_review" && r.proposal_id) return { kind: "pending_review", id: r.artifact_id ?? id, proposal: r.proposal_id, url: r.web_url };
  return { kind, id: r.artifact_id ?? id, revision: Number(r.revision), url: r.web_url };
}

/** Frontmatter to write back after a push. A pending proposal keeps the last published revision. */
export function linkUpdate(projectId: string, o: PushOutcome, previousRevision?: number) {
  if (o.kind === "cancelled") return null;
  if (o.kind === "pending_review")
    return { project: projectId, id: o.id, url: o.url ?? null, proposal: o.proposal, revision: previousRevision ?? 0 };
  return { project: projectId, id: o.id, revision: o.revision, url: o.url ?? null, proposal: null };
}

export const applyLink = (text: string, fields: ReturnType<typeof linkUpdate>) => (fields ? setLinkFields(text, fields) : text);

/** A note already linked to a document goes back to that document's project, whatever the default is. */
export function targetProjectFor(text: string, writable: string[], fallback: string): string {
  const p = readLinkFields(text).project;
  return typeof p === "string" && writable.includes(p) ? p : fallback;
}

/** Library folder path for a vault folder push: base + the note's subfolders, each a valid library segment. */
export function libraryFolder(base: string, relDir: string): string {
  const segs = [...base.split("/"), ...relDir.split("/")]
    .map((s) => s.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80))
    .filter((s) => s && s !== "." && s !== "..");
  let out = segs.slice(0, 8).join("/");
  while (out.length > 200) out = out.slice(0, out.lastIndexOf("/") > 0 ? out.lastIndexOf("/") : 200);
  return out;
}
