import { updateMetadata } from "./service.js";
import { CHANGE_NOTE_MAX, CHANGE_NOTE_SCHEMA, HttpError, idemKey, str } from "./util.js";

// Shared by OAuth and legacy MCP. The metadata service also accepts owner-only fields,
// so forward only the three details advertised to agents.
export const UPDATE_METADATA_DESCRIPTION = 'Rename a document, move it to a folder or replace its tags without changing the content. Supply at least one of title, folder or tags. Omitted fields stay unchanged. Use artifact.meta_version from read_artifact as expected_meta_version. On metadata_conflict re-read before retrying. On an existing document requiring review this replaces your pending proposal and returns pending_review. change_note records why in History.';
export const UPDATE_METADATA_FIELDS = {
  expected_meta_version: { type: "integer", minimum: 1 },
  title: { type: "string", minLength: 1, maxLength: 200 },
  folder: { type: "string", maxLength: 200, description: 'Project-relative path, e.g. "Work/Plans". Missing folders are created. Files owned by connected apps have fixed paths. Use "" for the project root.' },
  tags: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 50 }, description: "Full replacement list. Use [] to clear tags." },
  change_note: CHANGE_NOTE_SCHEMA
};
export function updateMetadataTool(ctx, projectId, args) {
  const { artifact_id, expected_meta_version, title, folder, tags, change_note, idempotency_key } = args;
  str(artifact_id, "artifact_id", 64, { min: 1 });
  if (change_note !== undefined) str(change_note, "change_note", CHANGE_NOTE_MAX);
  if (title === undefined && folder === undefined && tags === undefined)
    throw new HttpError(400, "invalid_input", "Supply at least one of title, folder or tags");
  if (title !== undefined && !str(title, "title", 200).trim())
    throw new HttpError(400, "invalid_input", "title cannot be blank");
  if (folder !== undefined) str(folder, "folder", 200);
  return updateMetadata(ctx, projectId, artifact_id, { expected_meta_version, title, folder, tags, change_note }, idemKey(idempotency_key), { detailsOnly: true });
}
