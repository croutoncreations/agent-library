// ---------- Markdown flavor per project (docs/obsidian-markup.md) ----------
// Owner-only setting: "standard" (default) or "obsidian". It changes only how Markdown is shown in the browser
// preview (and offline copies made from it); stored text, the API, MCP and search are unchanged.
var MF_FLAVORS = ["standard", "obsidian"];
async function mfFlavor(ctx, projectId) {
  try {
    const r = await db(ctx).prepare("SELECT flavor FROM project_markdown_settings WHERE project_id = ?").bind(projectId).first();
    return r && r.flavor === "obsidian" ? "obsidian" : "standard";
  } catch (e) {
    // Before migration 0019 is applied the table is missing: render as standard Markdown rather than fail.
    if (/no such table/i.test(String(e && e.message))) return "standard";
    throw e;
  }
}
async function getMarkdownSettings(ctx, projectId) {
  requireHuman(ctx);
  await authorizeProject(ctx, projectId, false);
  return { flavor: await mfFlavor(ctx, projectId) };
}
async function setMarkdownSettings(ctx, projectId, input) {
  requireHuman(ctx);
  await authorizeProject(ctx, projectId, true);
  const flavor = input && input.flavor;
  if (!MF_FLAVORS.includes(flavor)) throw new HttpError(400, "invalid_input", "flavor must be standard or obsidian");
  await db(ctx).batch([
    db(ctx).prepare(`INSERT INTO project_markdown_settings (project_id, flavor, updated_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ? AND owner_id = ?)
      ON CONFLICT (project_id) DO UPDATE SET flavor = excluded.flavor, updated_at = excluded.updated_at`).bind(projectId, flavor, nowIso(), projectId, ctx.principal.id),
    audit(ctx, projectId, "project.markdown_flavor", projectId, null, flavor, "EXISTS (SELECT 1 FROM projects WHERE id = ? AND owner_id = ?)", [projectId, ctx.principal.id]),
  ]);
  return getMarkdownSettings(ctx, projectId);
}
// Resolve wikilink/embed targets of one document with two bounded queries: documents by title (case-insensitive,
// with or without ".md"), media by title. Same project, live (not trashed, published) items only. D1 allows 100 bound
// parameters per statement, so at most MF_MAX_KEYS titles are looked up; later targets show as unresolved.
var MF_MAX_KEYS = 80;
async function mfObsidianResolver(env, projectId, src) {
  const refs = obsidianRefs(src);
  const docs = new Map(), media = new Map();
  if (refs.length) {
    const keys = [...new Set(refs.flatMap((t) => { const k = t.toLowerCase(); return k.endsWith(".md") ? [k, k.slice(0, -3)] : [k]; }))].slice(0, MF_MAX_KEYS);
    const marks = keys.map(() => "?").join(",");
    const d = await env.DB.prepare(
      `SELECT id, lower(title) AS k FROM artifacts WHERE project_id = ? AND kind = 'markdown' AND trashed_at IS NULL AND head_rev > 0 AND lower(title) IN (${marks}) ORDER BY updated_at DESC`
    ).bind(projectId, ...keys).all();
    for (const r of d.results) if (!docs.has(r.k)) docs.set(r.k, r.id);
    const types = [...IMAGE_TYPES, ...VIDEO_TYPES];
    const m = await env.DB.prepare(
      `SELECT a.id, lower(a.title) AS k FROM artifacts a JOIN revisions v ON v.id = a.head_revision_id
       WHERE a.project_id = ? AND a.trashed_at IS NULL AND v.mime IN (${types.map(() => "?").join(",")}) AND lower(a.title) IN (${marks}) ORDER BY a.updated_at DESC`
    ).bind(projectId, ...types, ...keys).all();
    for (const r of m.results) if (!media.has(r.k)) media.set(r.k, r.id);
  }
  const find = (map, t) => { const k = t.toLowerCase(); return map.get(k) ?? (k.endsWith(".md") ? map.get(k.slice(0, -3)) : void 0); };
  return {
    obsidian: true,
    mediaRefs: [...media.values()],
    link: (t) => { const id = find(docs, t); return id ? `#/p/${encodeURIComponent(projectId)}/a/${encodeURIComponent(id)}` : null; },
    media: (t) => { const id = find(media, t); return id ? { ref: id } : null; },
  };
}
