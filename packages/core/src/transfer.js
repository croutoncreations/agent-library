// Cross-project and cross-workspace document/file copy and move (human-only).
// Defaults to copying/moving the latest version only (include_history: false). Every destination revision gets its own
// R2 object under the destination project's prefix (blobs/<destPid>/... or text/<destPid>/...) so project purges never
// break another project's bytes; within one binary artifact, multiple revisions sharing a source blob_key copy it once.
import { authzSql, limitsFor, requireHuman } from "./auth.js";
import { blobKeyFits, blobPrefix, commitTextWrites, copyBlob, getText, mapContent, stageTextWrite, textKey, textWriteComplete } from "./content-store.js";
import { fdResolve } from "./folders.js";
import { explainLimit, fileTooLarge, projectLimitGuard } from "./limits.js";
import { resolveProjectRef } from "./paths.js";
import { indexDocument, unindexDocument } from "./search/indexing.js";
import { appConnectEnabled, audit, db, idemInsert, idemLookup, loadArtifact, requireAppConnect, runBatch } from "./service.js";
import { memberRoleSql, requireProjectRole } from "./tenancy.js";
import { quotaUsedSql } from "./uploads.js";
import { HttpError, int, nowIso, nowMs, randomId, sha256Hex, str } from "./util.js";

/** Maximum revisions and aggregate text bytes transferred with include_history=true in one request. */
export const TRANSFER_MAX_REVISIONS = 200;
export const TRANSFER_MAX_TEXT_BYTES = 32 * 1024 * 1024;

/**
 * POST /api/projects/:pid/artifacts/:aid/transfer
 * Body: { mode: "copy"|"move", destination_project_id, destination_folder_id?, destination_folder?,
 *         title?, include_history?: boolean, expected_revision?, expected_meta_version? }
 */
export async function transferArtifact(ctx, projectId, artifactId, input, key) {
  requireHuman(ctx);
  const mode = input?.mode;
  if (mode !== "copy" && mode !== "move") throw new HttpError(400, "invalid_input", "mode must be 'copy' or 'move'");
  const destRef = str(input?.destination_project_id, "destination_project_id", 110, { min: 1 });
  const destProjectId = await resolveProjectRef(ctx.env, destRef);
  if (mode === "move" && destProjectId === projectId) {
    throw new HttpError(400, "invalid_input", "Already in this project; change the folder in Details to move within the same project");
  }
  const includeHistory = input?.include_history === true;
  if (input?.include_history !== undefined && typeof input.include_history !== "boolean") {
    throw new HttpError(400, "invalid_input", "include_history must be a boolean");
  }
  const expectedRev = input?.expected_revision === undefined || input?.expected_revision === null
    ? (mode === "move" ? int(input?.expected_revision, "expected_revision", 1) : null)
    : int(input.expected_revision, "expected_revision", 1);
  const expectedMeta = input?.expected_meta_version === undefined || input?.expected_meta_version === null
    ? (mode === "move" ? int(input?.expected_meta_version, "expected_meta_version", 1) : null)
    : int(input.expected_meta_version, "expected_meta_version", 1);
  const titleOverride = input?.title === undefined || input?.title === null ? null : str(input.title, "title", 200, { min: 1 }).trim();
  if (titleOverride !== null && !titleOverride) throw new HttpError(400, "invalid_input", "title must not be empty");
  const destFolderIdIn = input?.destination_folder_id === undefined || input?.destination_folder_id === null || input?.destination_folder_id === ""
    ? null : str(input.destination_folder_id, "destination_folder_id", 64, { min: 1 });
  const destFolderPathIn = input?.destination_folder === undefined || input?.destination_folder === null || input?.destination_folder === ""
    ? null : str(input.destination_folder, "destination_folder", 200);
  if (destFolderIdIn && destFolderPathIn) {
    throw new HttpError(400, "invalid_input", "Pass either destination_folder_id or destination_folder, not both");
  }

  // Permissions: copy reads source (viewer, even suspended) and writes destination (member, active);
  // move writes BOTH source (member, active) and destination (member, active).
  await requireProjectRole(ctx, projectId, mode === "move" ? "member" : "viewer", mode === "copy");
  await requireProjectRole(ctx, destProjectId, "member", false);

  const i = {
    op: "artifact.transfer:" + artifactId,
    key,
    projectId,
    digest: await sha256Hex(JSON.stringify([mode, destProjectId, destFolderIdIn, destFolderPathIn, titleOverride, includeHistory, expectedRev, expectedMeta]))
  };
  const prior = await idemLookup(ctx, i);
  if (prior) return prior;

  const src = await loadArtifact(ctx, projectId, artifactId);
  if (src.kind === "csv" || src.kind === "json") requireAppConnect(ctx);
  if (mode === "move" && src.publisher_id) {
    throw new HttpError(403, "protected_source", "Files from a connected publishing app can be copied to another project, not moved");
  }
  if (expectedRev !== null && src.head_rev !== expectedRev) {
    throw new HttpError(409, "revision_conflict", "Expected revision is stale", { current_revision: src.head_rev });
  }
  if (expectedMeta !== null && src.meta_version !== expectedMeta) {
    throw new HttpError(409, "metadata_conflict", "Expected metadata version is stale", { current_meta_version: src.meta_version });
  }

  // Load the project titles (for provenance notes) and the source revisions to transfer.
  const [srcProj, destProj, revRows] = await Promise.all([
    db(ctx).prepare("SELECT title FROM projects WHERE id = ?").bind(projectId).first(),
    db(ctx).prepare("SELECT title FROM projects WHERE id = ?").bind(destProjectId).first(),
    includeHistory
      ? db(ctx).prepare("SELECT * FROM revisions WHERE artifact_id = ? AND project_id = ? ORDER BY rev_no ASC LIMIT ?").bind(artifactId, projectId, TRANSFER_MAX_REVISIONS + 1).all()
      : db(ctx).prepare("SELECT * FROM revisions WHERE artifact_id = ? AND project_id = ? AND rev_no = ?").bind(artifactId, projectId, src.head_rev).all()
  ]);
  const srcRevs = revRows.results;
  if (!srcRevs.length) throw new HttpError(404, "not_found", "Revision not found");
  if (includeHistory && srcRevs.length > TRANSFER_MAX_REVISIONS) {
    throw new HttpError(413, "too_large", `This item has more than ${TRANSFER_MAX_REVISIONS} versions; transfer the latest version instead`);
  }

  // Enforce destination limits before touching destination folders or R2 (re-checked atomically in SQL below).
  const totalStorageBytes = srcRevs.reduce((sum, r) => sum + (r.size ?? 0), 0);
  const totalTextBytes = srcRevs.reduce((sum, r) => r.blob_key === null ? sum + (r.size ?? 0) : sum, 0);
  if (includeHistory && totalTextBytes > TRANSFER_MAX_TEXT_BYTES) {
    throw new HttpError(413, "too_large", "This document's full history exceeds 32 MiB; transfer the latest version instead");
  }
  const maxBinarySize = srcRevs.reduce((m, r) => r.blob_key ? Math.max(m, r.size ?? 0) : m, 0);
  const adds = { items_per_project: 1, storage_bytes: totalStorageBytes };
  const destLg = await projectLimitGuard(ctx.env, destProjectId, adds);
  if (maxBinarySize > destLg.limits.file_bytes) throw fileTooLarge(destLg.limits.file_bytes);
  if (destLg.workspaceId) await explainLimit(ctx.env, destLg.workspaceId, adds, destLg.limits, destProjectId);

  const limits = limitsFor(ctx.env);
  const isBinary = src.kind === "binary";
  const binCap = isBinary ? limits.projectBinaryBytes : 0;
  if (binCap > 0) {
    const usedBin = await db(ctx).prepare(`SELECT ${quotaUsedSql(nowMs())} AS n`).bind(destProjectId).first("n");
    if ((usedBin ?? 0) + totalStorageBytes > binCap) {
      throw new HttpError(413, "quota_exceeded", "Project binary storage quota exceeded", { used_bytes: usedBin, limit_bytes: binCap });
    }
  }

  // Resolve (or create) destination folder in the destination project.
  const destFolder = await fdResolve(ctx, destProjectId, {
    folder_id: destFolderIdIn ?? undefined,
    folder: destFolderPathIn ?? undefined
  });
  const destFolderPath = destFolder ? destFolder.path : "";
  const destFolderId = destFolder ? destFolder.folderId : null;

  const newArtId = randomId("art");
  const title = titleOverride ?? src.title;
  const now = nowIso();
  const isTemplate = src.kind === "markdown" && src.is_template ? 1 : 0;
  const templateDesc = isTemplate ? (src.template_description ?? "") : "";
  const srcProjTitle = srcProj?.title ?? projectId;
  const destProjTitle = destProj?.title ?? destProjectId;

  // Prepare destination revision IDs and stage R2 objects under destination project's prefix.
  const planned = srcRevs.map((r, idx) => ({
    src: r,
    revId: randomId("rev"),
    revNo: idx + 1,
    bodyKey: null,
    blobKey: null
  }));

  const textPlan = [];
  const uniqueBlobs = new Map(); // src.blob_key -> { srcKey, destKey, size, sha256, contentType }
  for (const p of planned) {
    if (p.src.blob_key === null) {
      p.bodyKey = textKey(destProjectId, newArtId, p.revId);
      textPlan.push(p);
    } else {
      let entry = uniqueBlobs.get(p.src.blob_key);
      if (!entry) {
        const destKey = blobPrefix(destProjectId, newArtId) + p.revId;
        if (!blobKeyFits(destKey)) throw new HttpError(400, "invalid_input", "Destination blob key exceeds storage limit");
        entry = { srcKey: p.src.blob_key, destKey, size: p.src.size, sha256: p.src.sha256, contentType: p.src.mime };
        uniqueBlobs.set(p.src.blob_key, entry);
      }
      p.blobKey = entry.destKey;
    }
  }

  // Stage text objects with bounded concurrency, retaining only the head text needed for search indexing.
  const headPlan = planned[planned.length - 1];
  let headText = null;
  const stagedTextKeys = textPlan.length ? await mapContent(textPlan, async (p) => {
    const text = await getText(ctx.env, p.src);
    if (p === headPlan) headText = text;
    return stageTextWrite(ctx.env, destProjectId, newArtId, p.revId, text);
  }) : [];
  const blobEntries = [...uniqueBlobs.values()];
  const stagedBlobKeys = [];
  if (blobEntries.length) {
    const intentNow = Date.now();
    await db(ctx).batch(blobEntries.map((b) =>
      db(ctx).prepare("INSERT INTO content_writes (key, project_id, created_at) VALUES (?, ?, ?)").bind(b.destKey, destProjectId, intentNow)
    ));
    for (const b of blobEntries) stagedBlobKeys.push(b.destKey);
    await mapContent(blobEntries, (b) => copyBlob(ctx.env, b.srcKey, b.destKey, { size: b.size, sha256: b.sha256, contentType: b.contentType }));
  }
  const allStagedKeys = [...stagedTextKeys, ...stagedBlobKeys];

  const destAuthz = authzSql(ctx, destProjectId);
  const srcNeed = mode === "move" ? "member" : "viewer";
  const srcAuthz = { sql: memberRoleSql("?", srcNeed, "?", mode === "copy"), params: [ctx.principal.id, projectId] };
  // Use anonymous '?' placeholders (never ?1) so embedding inside statements with earlier bindings stays aligned.
  let binQuotaGate = { sql: "1", params: [] };
  if (binCap > 0) {
    const qSql = quotaUsedSql(nowMs(), "?");
    const qCount = (qSql.match(/\?/g) ?? []).length;
    binQuotaGate = { sql: `(${qSql} + ? <= ?)`, params: [...Array(qCount).fill(destProjectId), totalStorageBytes, binCap] };
  }
  // Re-check source freshness in the atomic batch (prevents concurrent edits/moves/trashes racing R2 copy).
  const srcFreshSql = mode === "move"
    ? "EXISTS (SELECT 1 FROM artifacts sa WHERE sa.id = ? AND sa.project_id = ? AND sa.trashed_at IS NULL AND sa.pending_review = 0 AND sa.publisher_id IS NULL AND sa.head_rev = ? AND sa.meta_version = ?)"
    : `EXISTS (SELECT 1 FROM artifacts sa WHERE sa.id = ? AND sa.project_id = ? AND sa.trashed_at IS NULL AND sa.pending_review = 0${expectedRev !== null ? " AND sa.head_rev = ?" : ""}${expectedMeta !== null ? " AND sa.meta_version = ?" : ""})`;
  const srcFreshParams = mode === "move"
    ? [artifactId, projectId, src.head_rev, src.meta_version]
    : [artifactId, projectId, ...expectedRev !== null ? [expectedRev] : [], ...expectedMeta !== null ? [expectedMeta] : []];
  const folderGateSql = "(? IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ? AND project_id = ?))";
  const folderGateParams = [destFolderId, destFolderId, destProjectId];

  const combinedGateSql = `${destAuthz.sql} AND ${srcAuthz.sql} AND ${destLg.sql} AND ${binQuotaGate.sql} AND ${srcFreshSql} AND ${folderGateSql}`;
  const combinedGateParams = [...destAuthz.params, ...srcAuthz.params, ...destLg.params, ...binQuotaGate.params, ...srcFreshParams, ...folderGateParams];

  const resultBody = {
    mode,
    artifact_id: newArtId,
    project_id: destProjectId,
    folder_id: destFolderId,
    folder: destFolderPath,
    title,
    kind: src.kind,
    revision: planned.length,
    versions_copied: planned.length,
    include_history: includeHistory,
    source_artifact_id: artifactId,
    source_project_id: projectId,
    source_trashed: mode === "move"
  };

  const destExists = "EXISTS (SELECT 1 FROM artifacts WHERE id = ?)";
  const transferNote = (mode === "move" ? "Moved from " : "Copied from ") + srcProjTitle + (!includeHistory && src.head_rev > 1 ? ` (v${src.head_rev})` : "");
  const stmts = [
    idemInsert(ctx, i, 201, resultBody, combinedGateSql, combinedGateParams),
    db(ctx).prepare(`INSERT INTO artifacts (id, project_id, kind, title, folder, folder_id, tags, schema_id, head_rev, head_revision_id, created_at, updated_at, is_template, template_description)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${combinedGateSql}`)
      .bind(newArtId, destProjectId, src.kind, title, destFolderPath, destFolderId, src.tags ?? "[]", src.schema_id ?? null, planned.length, headPlan.revId, now, now, isTemplate, templateDesc, ...combinedGateParams)
  ];

  // Insert copied revisions (body is always NULL; text lives at body_key in R2).
  for (const p of planned) {
    const r = p.src;
    const revAuthor = includeHistory ? r.author_id : ctx.principal.id;
    const revCreatedAt = includeHistory ? r.created_at : now;
    const revViaKind = includeHistory ? r.via_kind : "web";
    const revViaId = includeHistory ? r.via_id : null;
    const revViaLabel = includeHistory ? r.via_label : null;
    const revClientInfo = includeHistory ? r.client_info : null;
    const revChangeNote = includeHistory ? r.change_note : transferNote;
    const revOnBehalfOf = includeHistory ? r.on_behalf_of : null;
    const revRestoredFrom = includeHistory ? r.restored_from : null;
    stmts.push(
      db(ctx).prepare(`INSERT INTO revisions (id, artifact_id, project_id, rev_no, author_id, body, body_key, blob_key, size, sha256, mime, restored_from, created_at, via_kind, via_id, via_label, client_info, change_note, on_behalf_of)
        SELECT ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${destExists}`)
        .bind(p.revId, newArtId, destProjectId, p.revNo, revAuthor, p.bodyKey, p.blobKey, r.size, r.sha256, r.mime, revRestoredFrom, revCreatedAt, revViaKind, revViaId, revViaLabel, revClientInfo, revChangeNote, revOnBehalfOf, newArtId)
    );
  }

  // Search index for the transferred document/file in destination project (files index by title with empty body).
  for (const s of indexDocument(db(ctx), { artifactId: newArtId, revisionId: headPlan.revId, sha256: headPlan.src.sha256, text: headText ?? "" })) {
    stmts.push(s);
  }

  // Release content_writes intents atomically once revisions reference them.
  for (const k of allStagedKeys) stmts.push(textWriteComplete(ctx.env, k));

  // If moving, atomically trash the source artifact, record its Details history, and unindex it from source search.
  if (mode === "move") {
    const nextMeta = src.meta_version + 1;
    const moveOutNote = ("Moved to " + destProjTitle).slice(0, 280);
    stmts.push(
      db(ctx).prepare(`UPDATE artifacts SET trashed_at = ?, meta_version = ?, meta_request_id = ?, updated_at = ?
        WHERE id = ? AND project_id = ? AND meta_version = ? AND trashed_at IS NULL AND ${destExists}`)
        .bind(now, nextMeta, ctx.requestId, now, artifactId, projectId, src.meta_version, newArtId),
      db(ctx).prepare(`INSERT OR IGNORE INTO meta_versions (id, artifact_id, project_id, version, title, folder, tags, trashed, author_id, via_kind, via_id, via_label, client_info, change_note, restored_from, created_at, template_description)
        SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?, 'web', NULL, NULL, NULL, NULL, NULL, ?, ? WHERE ? = 1 AND ${destExists}`)
        .bind(randomId("mv"), artifactId, projectId, src.title, src.folder, src.tags ?? "[]", 0, ctx.principal.id, src.created_at, src.template_description ?? "", src.meta_version, newArtId),
      db(ctx).prepare(`INSERT INTO meta_versions (id, artifact_id, project_id, version, title, folder, tags, trashed, author_id, via_kind, via_id, via_label, client_info, change_note, restored_from, created_at, template_description, on_behalf_of)
        SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, 'web', NULL, NULL, NULL, ?, NULL, ?, ?, NULL WHERE ${destExists}`)
        .bind(randomId("mv"), artifactId, projectId, nextMeta, src.title, src.folder, src.tags ?? "[]", ctx.principal.id, moveOutNote, now, src.template_description ?? "", newArtId),
      ...unindexDocument(db(ctx), artifactId)
    );
  }

  stmts.push(
    audit(ctx, destProjectId, mode === "move" ? "artifact.move_in" : "artifact.copy_in", newArtId, planned.length, "ok", destExists, [newArtId]),
    audit(ctx, projectId, mode === "move" ? "artifact.move_out" : "artifact.copy_out", artifactId, src.head_rev, "ok", destExists, [newArtId])
  );

  const out = await commitTextWrites(ctx.env, allStagedKeys, (guarded) => runBatch(ctx, guarded(stmts), i));
  if (!Array.isArray(out)) return out;
  if (!out[1].meta.changes) {
    const replay = await idemLookup(ctx, i);
    if (replay) return replay;
    const cur = await db(ctx).prepare("SELECT head_rev, meta_version, trashed_at, pending_review FROM artifacts WHERE id = ? AND project_id = ?").bind(artifactId, projectId).first();
    if (!cur || cur.trashed_at || cur.pending_review) throw new HttpError(404, "not_found", "Artifact not found");
    if ((mode === "move" || expectedRev !== null) && cur.head_rev !== (expectedRev ?? src.head_rev)) throw new HttpError(409, "revision_conflict", "Expected revision is stale", { current_revision: cur.head_rev });
    if ((mode === "move" || expectedMeta !== null) && cur.meta_version !== (expectedMeta ?? src.meta_version)) throw new HttpError(409, "metadata_conflict", "Expected metadata version is stale", { current_meta_version: cur.meta_version });
    if (destFolderId && !(await db(ctx).prepare("SELECT 1 AS x FROM folders WHERE id = ? AND project_id = ?").bind(destFolderId, destProjectId).first("x"))) {
      throw new HttpError(409, "folder_conflict", "The destination folder was deleted meanwhile; choose another and retry");
    }
    if (binCap > 0) {
      const usedBin = await db(ctx).prepare(`SELECT ${quotaUsedSql(nowMs())} AS n`).bind(destProjectId).first("n");
      if ((usedBin ?? 0) + totalStorageBytes > binCap) {
        throw new HttpError(413, "quota_exceeded", "Project binary storage quota exceeded", { used_bytes: usedBin, limit_bytes: binCap });
      }
    }
    if (destLg.workspaceId) await explainLimit(ctx.env, destLg.workspaceId, adds, destLg.limits, destProjectId);
    throw new HttpError(403, "forbidden", "Grant no longer valid");
  }
  return { status: 201, body: resultBody };
}
