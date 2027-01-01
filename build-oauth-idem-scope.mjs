// OAuth idempotency scope (runs last, after build-connection-access.mjs; no migration).
// Idempotency records are keyed (principal_id, project_id, op, key). OAuth MCP requests run as the owner's principal
// (authorship, audit and owner checks rely on that), so every OAuth connection and the owner's browser shared one
// key namespace: an agent reusing a key another connection had used got 422 idempotency_key_reused for an unrelated
// write, and an identical request would have replayed the other connection's result. Keys are now scoped per OAuth
// connection, using the per-connection principal id that file uploads already use (ftUploadPrincipal: "oap_" + the
// connection id), so a retry by the same connection still replays. Every other caller keeps its principal id.
// Patched sites: idemLookup and idemInsert (// src/service.ts), the template-copy ownership gate that re-reads the
// row idemInsert wrote in the same batch (// src/service.ts, spliced from src/templates/service.js), and the
// upload-begin idempotency insert (// src/uploads.ts), and the folder-rename response rewrite (owner-only today, kept
// consistent with its insert). The maintained sources (src/templates/service.js, src/folders/service.js) still say
// ctx.principal.id at those lines; the pinned anchors make the build fail if they change. Exact, once-matching patches; every other byte is unchanged.
// Also here: what a retry replays. A JSON/CSV save answered with kind, folder_id and schema but stored its result
// without them, so a same-key retry returned less than the original. Those fields are now part of the stored result,
// for direct saves (publishRevision) and for saves that become proposals (rvPropose). Results stored by an older
// Worker still replay as they were stored.
// No config, credentials, database or network is used.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = JSON.parse(readFileSync('connection-access-preservation.json', 'utf8')).integrated_sha256;
if (sha(input) !== base) throw Error('Run build-connection-access.mjs before build-oauth-idem-scope.mjs');
const once = (needle, what) => { const i = input.indexOf(needle); if (i < 0 || input.indexOf(needle, i + 1) >= 0) throw Error('Expected exactly one ' + what); return i; };
const moduleOf = (i) => { const m = input.lastIndexOf('\n// src/', i); return input.slice(m + 1, input.indexOf('\n', m + 1)); };
const PATCHES = [
  ['service: isolate OAuth retries and recognize pre-upgrade writes', '// src/service.ts',
    `async function idemLookup(ctx, i) {
  const row = await db(ctx).prepare(
    "SELECT digest, status, response FROM idempotency WHERE principal_id = ? AND project_id = ? AND op = ? AND key = ?"
  ).bind(ctx.principal.id, i.projectId, i.op, i.key).first();
  if (!row) return null;
  if (row.digest !== i.digest)
`,
    `// Only the retry namespace changes. Authorship and authorization still use the owner.
function idemScope(ctx) {
  if (!ctx.oauthConnection) return ctx.principal.id;
  if (typeof ctx.grant?.id !== "string" || !ctx.grant.id.startsWith("oac_")) throw new Error("OAuth context without its connection id");
  return "oap_" + ctx.grant.id.slice(4);
}
// The old owner namespace also contains browser writes. Only treat a matching record as
// independent when server-recorded provenance identifies a browser revision. Never replay
// an owner response to an OAuth caller, even if the revision has since been removed.
async function ambiguousOwnerWrite(ctx, i) {
  const prior = await db(ctx).prepare(
    "SELECT json_extract(response, '$.artifact_id') AS artifact, json_extract(response, '$.revision_id') AS revision, json_extract(response, '$.meta_version') AS meta FROM idempotency WHERE principal_id = ? AND project_id = ? AND op = ? AND key = ? AND digest = ?"
  ).bind(ctx.principal.id, i.projectId, i.op, i.key, i.digest).first();
  if (!prior) return false;
  if (prior.artifact && prior.revision) {
    return !await db(ctx).prepare(
      "SELECT 1 AS ok FROM revisions WHERE project_id = ? AND artifact_id = ? AND id = ? AND via_kind = 'browser'"
    ).bind(i.projectId, prior.artifact, prior.revision).first();
  }
  if (prior.artifact && prior.meta) {
    return !await db(ctx).prepare(
      "SELECT 1 AS ok FROM meta_versions WHERE project_id = ? AND artifact_id = ? AND version = ? AND via_kind = 'browser'"
    ).bind(i.projectId, prior.artifact, prior.meta).first();
  }
  return true;
}
async function idemLookup(ctx, i) {
  const scope = idemScope(ctx);
  const row = await db(ctx).prepare(
    "SELECT digest, status, response FROM idempotency WHERE principal_id = ? AND project_id = ? AND op = ? AND key = ?"
  ).bind(scope, i.projectId, i.op, i.key).first();
  if (!row) {
    if (ctx.oauthConnection && scope !== ctx.principal.id && await ambiguousOwnerWrite(ctx, i))
      throw new HttpError(409, "idempotency_scope_changed", "This request may have completed before an upgrade. Check the result before trying a new key.");
    return null;
  }
  if (row.digest !== i.digest)
`],
  ['service: idemInsert writes the caller\'s scope', '// src/service.ts',
    '  ).bind(ctx.principal.id, i.projectId, i.op, i.key, i.digest, status, JSON.stringify(body2), nowIso(), ...gateParams);',
    '  ).bind(idemScope(ctx), i.projectId, i.op, i.key, i.digest, status, JSON.stringify(body2), nowIso(), ...gateParams);'],
  ['templates: ownership gate reads the row idemInsert wrote', '// src/service.ts',
    '  const ownParams = [ctx.principal.id, projectId, i.op, key, JSON.stringify(result.body)];',
    '  const ownParams = [idemScope(ctx), projectId, i.op, key, JSON.stringify(result.body)];'],
  ['uploads: upload begin records its key in the caller\'s scope', '// src/uploads.ts',
    '      SELECT ?, ?, ?, ?, ?, 201, ?, ? WHERE ${gate}`).bind(ctx.principal.id, projectId, i.op, i.key, i.digest, JSON.stringify(body2), nowIso(), uploadId),',
    '      SELECT ?, ?, ?, ?, ?, 201, ?, ? WHERE ${gate}`).bind(idemScope(ctx), projectId, i.op, i.key, i.digest, JSON.stringify(body2), nowIso(), uploadId),'],
  ['folders: rename rewrites its stored response in the scope it was inserted under', '// src/service.ts',
    '  await db(ctx).prepare("UPDATE idempotency SET response = ? WHERE principal_id = ? AND project_id = ? AND op = ? AND key = ?").bind(JSON.stringify(body2), ctx.principal.id, projectId, i.op, key).run();',
    '  await db(ctx).prepare("UPDATE idempotency SET response = ? WHERE principal_id = ? AND project_id = ? AND op = ? AND key = ?").bind(JSON.stringify(body2), idemScope(ctx), projectId, i.op, key).run();'],
  ['saves: store the caller\'s extra result fields for replay', '// src/service.ts',
    '  const body2 = { artifact_id: artifactId, revision: next, revision_id: revId, sha256: rev.sha256 };\n',
    '  const body2 = { artifact_id: artifactId, revision: next, revision_id: revId, sha256: rev.sha256, ...rev.resultExtra };\n'],
  ['proposals: store the caller\'s extra result fields for replay', '// src/service.ts',
    '  const result = rvResult(p, s.status ?? 200);\n',
    '  const result = rvResult(p, s.status ?? 200);\n  Object.assign(result.body, s.content?.resultExtra);\n'],
  ['data-file save: kind, folder and schema are part of the stored result', '// src/service.ts',
    `  const r = await publishRevision(
    ctx,
    projectId,
    artifactId,
    expected,
    i,
    { body: body2, size: new TextEncoder().encode(body2).length, sha256: await sha256Hex(body2), mime: MIME[a.kind], change_note: input.change_note }
  );
  return r.body?.idempotent_replay ? r : { status: r.status, body: { ...r.body, kind: a.kind, folder_id: a.folder_id ?? null, schema: c.schema } };
`,
    `  return publishRevision(
    ctx,
    projectId,
    artifactId,
    expected,
    i,
    { body: body2, size: new TextEncoder().encode(body2).length, sha256: await sha256Hex(body2), mime: MIME[a.kind], change_note: input.change_note, resultExtra: { kind: a.kind, folder_id: a.folder_id ?? null, schema: c.schema } }
  );
`],
];
const spans = PATCHES.map(([name, module, find, replace]) => {
  const a = once(find, name);
  if (moduleOf(a) !== module) throw Error(`${name}: anchor is in ${moduleOf(a)}, expected ${module}`);
  return { name, module, a, b: a + find.length, find, replace };
}).sort((x, y) => x.a - y.a);
for (let k = 1; k < spans.length; k++) if (spans[k].a < spans[k - 1].b) throw Error('Overlapping patches: ' + spans[k - 1].name + ' / ' + spans[k].name);
let out = '', pos = 0;
const gaps = [];
for (const s of spans) { gaps.push(input.slice(pos, s.a)); out += input.slice(pos, s.a) + s.replace; pos = s.b; }
gaps.push(input.slice(pos)); out += input.slice(pos);
writeFileSync('src/index.js', out);
const meta = { base_connection_access_sha256: base, integrated_sha256: sha(out), preserved_outside_patches_sha256: sha(gaps.join('\u0000')),
  patches: spans.map((s) => ({ name: s.name, module: s.module, find_sha256: sha(s.find), replace_sha256: sha(s.replace) })) };
writeFileSync('oauth-idem-scope-preservation.json', JSON.stringify(meta, null, 2) + '\n');
console.log('OAuth idempotency scope bundle: ' + sha(out));
