// Project access for connected apps (docs/connection-access.md). Runs last, after build-html-page-fixes.mjs; no
// migration, config, credentials, database or network. Exact, once-matching, module-checked patches; every other
// byte stays unchanged. The browser UI for it is maintained in src/web/app.js.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = JSON.parse(readFileSync('html-page-fixes-preservation.json', 'utf8')).integrated_sha256;
if (sha(input) !== base) throw Error('Run build-html-page-fixes.mjs before build-connection-access.mjs');
const mod = readFileSync('src/connection-access/service.js', 'utf8');
const once = (needle, what) => { const i = input.indexOf(needle); if (i < 0 || input.indexOf(needle, i + 1) >= 0) throw Error('Expected exactly one ' + what); return i; };
const moduleOf = (i) => { const m = input.lastIndexOf('\n// src/', i); return input.slice(m + 1, input.indexOf('\n', m + 1)); };
const OMCP = '// src/oauth/mcp.ts';
const HINT = ' If a project is missing or read-only, give the user manage_access_url from the error or from list_projects: the owner can allow it there, then you retry.';
const CONNS = '// src/oauth/connections.ts', INDEX = '// src/index.ts';
const before = (anchor, text) => [anchor, text + anchor];
const PATCHES = [
  ['connections: change project access', CONNS, ...before('async function revokeConnectionById(ctx, connectionId) {\n', mod)],
  ['access list: read whether the app was approved for editing', CONNS,
    '    `SELECT id, client_name, client_id, redirect_uri, created_at, expires_at, revoked_at, last_used_at, file_access\n',
    '    `SELECT id, client_name, client_id, redirect_uri, can_write, created_at, expires_at, revoked_at, last_used_at, file_access\n'],
  ['access list: live connections are never cut off by disconnected ones', CONNS, '     FROM oauth_connections WHERE owner_principal_id = ? ORDER BY created_at DESC LIMIT 200`\n  ).bind(me2).all();\n  const cps =',
    '     FROM oauth_connections WHERE owner_principal_id = ? ORDER BY (revoked_at IS NULL AND expires_at > ?) DESC, created_at DESC LIMIT 200`\n  ).bind(me2, nowMs()).all();\n  const cps ='],
  ['access list: say whether the app was approved for editing', CONNS,
    '      files: c.file_access === 1,\n', '      files: c.file_access === 1,\n      can_edit: c.can_write === 1,\n'],
  ['mcp: list_projects links the access page', OMCP, 'can_write: projectWrite(p) })) }, appOrigin(env.APP_HOST));\n',
    'can_write: projectWrite(p) })), manage_access_url: manageAccessUrl(env, conn.id) }, appOrigin(env.APP_HOST));\n'],
  ['mcp: list_projects describes the access page', OMCP, 'description: "List the Agent Library projects this connection can access, with whether each allows editing.",',
    'description: "List the Agent Library projects this connection can access, with whether each allows editing. manage_access_url is where the owner can add projects or allow editing.",'],
  ['mcp: connection_info links the access page', OMCP, '{ files: conn.file_access === 1 });\n',
    '{ files: conn.file_access === 1, manage_access_url: manageAccessUrl(env, conn.id), next_action: "Compare this connection ID in Connections. If a project is missing or read-only, give the user manage_access_url: the owner can change access there without reconnecting, unless that page says so." });\n'],
  ['mcp: an unavailable project says how to ask for it', OMCP, 'message: "Project not found in this connection", projects: choices };\n',
    'message: "Project not found in this connection", projects: choices, ...accessHelp(env, conn.id, args.project_id) };\n'],
  ['mcp: a read-only project says how to ask for editing', OMCP, 'message: "This connection is read-only for this project" })));\n',
    'message: "This connection is read-only for this project", ...accessHelp(env, conn.id, proj.id) })));\n'],
  ['mcp: search in an unavailable project says how to ask for it', OMCP,
    '          return reply(rpc(msg.id, toolError({ status: e.status, code: e.code, message: e.message })));\n',
    '          return reply(rpc(msg.id, toolError({ status: e.status, code: e.code, message: e.message, ...e.code === "not_found" ? accessHelp(env, conn.id, args.project_ids?.length === 1 ? args.project_ids[0] : void 0) : {} })));\n'],
  ['mcp: instructions mention the access page', OMCP, '"Agent Library: Markdown documents in owner-approved projects. Call list_projects first;', '"Agent Library: Markdown documents in owner-approved projects.' + HINT + ' Call list_projects first;'],
  ['mcp: instructions with files mention the access page', OMCP, 'var FT_INSTRUCTIONS = "Agent Library: documents (Markdown, HTML, JSON, CSV) and files (images, PDFs, video) in owner-approved projects. Call list_projects first;',
    'var FT_INSTRUCTIONS = "Agent Library: documents (Markdown, HTML, JSON, CSV) and files (images, PDFs, video) in owner-approved projects.' + HINT + ' Call list_projects first;'],
  ['routing: the access page opens the app', '// src/links.ts', '    WEB_ROUTE = /^\\/p\\/([^/]+)(?:\\/a\\/([^/]+)(?:\\/(preview|edit))?)?\\/?$/;\n',
    '    WEB_ROUTE = /^\\/(?:p\\/([^/]+)(?:\\/a\\/([^/]+)(?:\\/(preview|edit))?)?|connections\\/[A-Za-z0-9_-]+)\\/?$/;\n'],
  ['routing: change project access', INDEX, ...before('  if (seg[0] === "api-keys") {\n',
    '  if (seg[0] === "connections" && seg.length === 3 && seg[2] === "projects" && m === "PATCH") return json(await changeConnectionProjects(ctx, str(seg[1], "connection", 80), await body(req)));\n')],
];
const spans = PATCHES.map(([name, module, find, replace]) => {
  const a = once(find, name);
  if (moduleOf(a) !== module) throw Error(`${name}: anchor is in ${moduleOf(a)}, expected ${module}`);
  return { name, module, a, b: a + find.length, find, replace };
}).sort((x, y) => x.a - y.a);
for (let k = 1; k < spans.length; k++) if (spans[k].a < spans[k - 1].b) throw Error('Overlapping patches');
let out = '', pos = 0;
const gaps = [];
for (const s of spans) { gaps.push(input.slice(pos, s.a)); out += input.slice(pos, s.a) + s.replace; pos = s.b; }
gaps.push(input.slice(pos)); out += input.slice(pos);
writeFileSync('src/index.js', out);
const meta = { base_html_page_fixes_sha256: base, integrated_sha256: sha(out), preserved_outside_patches_sha256: sha(gaps.join('\u0000')), module_sha256: sha(mod),
  patches: spans.map((s) => ({ name: s.name, module: s.module, find_sha256: sha(s.find), replace_sha256: sha(s.replace) })) };
writeFileSync('connection-access-preservation.json', JSON.stringify(meta, null, 2) + '\n');
console.log('Connection access bundle: ' + sha(out));
