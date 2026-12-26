// Diagrams in Markdown (docs/diagrams.md; src/diagrams/*). Runs after build-app-connect-files.mjs and before
// build-html-page-fixes.mjs. No migration, config, credentials, database or network.
//   - New module "// src/diagrams.ts", inserted before "// src/ui.ts" (APP_JS reads its hash while the module
//     loads, like EDITOR_JS_SHA256 from the editor bundle just before it): DIAGRAM_JS is the pinned Mermaid browser
//     bundle (node_modules/mermaid/dist/mermaid.min.js, version and SHA-256 checked below) followed by
//     src/diagrams/worker.js, and DIAGRAM_JS_SHA256 its hash. It is embedded as a JSON string literal (exact bytes).
//   - route3 serves it at /diagram.<sha16>.js (immutable, same-origin); the app starts it as a Web Worker.
//   - UI: src/diagrams/browser.js (enhanceDiagrams) and browser.css; the app CSP gains nothing: diagrams are images.
//   - MCP server instructions mention that ```mermaid blocks render as diagrams.
// The Markdown renderer marks the fences itself (src/render/markdown.module.js, build-design-bundle.mjs).
// Exact patches, each anchor matching once and checked to sit in its named module; every other byte is preserved.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = JSON.parse(readFileSync('app-connect-files-preservation.json', 'utf8')).integrated_sha256;
if (sha(input) !== base) throw Error('Run build-app-connect-files.mjs before build-diagrams.mjs');

// Pinned renderer. Upgrading Mermaid is deliberate: review the release (security level "strict" behaviour, licences
// in the bundle's header, size), update both pins and THIRD_PARTY_NOTICES.md, then rebuild.
const MERMAID_VERSION = '13.0.0';
const MERMAID_SHA256 = 'bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5';
// check:bundle rebuilds in a temp copy without node_modules and points HB_MERMAID_DIR at the real install.
const MDIR = process.env.HB_MERMAID_DIR || 'node_modules/mermaid';
const pkg = JSON.parse(readFileSync(MDIR + '/package.json', 'utf8'));
if (pkg.version !== MERMAID_VERSION || pkg.license !== 'MIT') throw Error(`mermaid ${MERMAID_VERSION} (MIT) required, found ${pkg.version} (${pkg.license}); run npm ci`);
const mermaid = readFileSync(MDIR + '/dist/mermaid.min.js', 'utf8');
if (sha(mermaid) !== MERMAID_SHA256) throw Error('node_modules/mermaid/dist/mermaid.min.js does not match the reviewed pin: ' + sha(mermaid));
if (!mermaid.startsWith('/*!\nThird-party notices for mermaid')) throw Error('Mermaid bundle must keep its licence header');

const SOURCES = ['src/diagrams/worker.js', 'src/diagrams/browser.js', 'src/diagrams/browser.css'];
const src = Object.fromEntries(SOURCES.map((f) => [f, readFileSync(f, 'utf8').replace(/\n*$/, '\n')]));
for (const f of ['src/diagrams/browser.js', 'src/diagrams/browser.css']) if (/[`]|\$\{/.test(src[f]) || (f.endsWith('.css') && src[f].includes('\\'))) throw Error(f + ' would break its template literal');
const diagramJs = mermaid.replace(/\n*$/, '\n') + src['src/diagrams/worker.js'];
const diagramSha = sha(diagramJs);
const MODULE = '// src/diagrams.ts\n// Pinned Mermaid ' + MERMAID_VERSION + ' (MIT; its notices are in the bundle header and THIRD_PARTY_NOTICES.md)\n' +
  '// plus src/diagrams/worker.js. Served at /diagram.<sha16>.js and run only as a Web Worker in the browser.\n' +
  'var DIAGRAM_JS_SHA256 = ' + JSON.stringify(diagramSha) + ';\nvar DIAGRAM_JS = ' + JSON.stringify(diagramJs) + ';\n\n';

const moduleOf = (i) => { const m = input.lastIndexOf('\n// src/', i); return input.slice(m + 1, input.indexOf('\n', m + 1)); };
const INDEX = '// src/index.ts', UI = '// src/ui.ts', OMCP = '// src/oauth/mcp.ts', LMCP = '// src/mcp.ts';
const MCP_NOTE = ' In Markdown, a ```mermaid fenced block is shown to readers as a diagram (Mermaid syntax; the source stays readable if it fails).';
const PATCHES = [
  ['diagram module (before src/ui.ts)', '// src/diagrams.ts', '\n// src/ui.ts\nvar APP_HTML = `', '\n' + MODULE + '// src/ui.ts\nvar APP_HTML = `', 'module'],
  ['route: the diagram worker script (immutable, hash-named)', INDEX,
    '  if (path === "/mcp") return handleMcp(req, env, requestId, url.origin);\n',
    '  if (m === "GET" && path === `/diagram.${DIAGRAM_JS_SHA256.slice(0, 16)}.js`)\n    return new Response(DIAGRAM_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } });\n  if (path === "/mcp") return handleMcp(req, env, requestId, url.origin);\n'],
  ['ui: the diagram worker URL', UI, 'var FRAME_SANDBOX = ${JSON.stringify(FRAME_SANDBOX)};\n',
    'var FRAME_SANDBOX = ${JSON.stringify(FRAME_SANDBOX)};\nvar DIAGRAM_URL = "/diagram.${DIAGRAM_JS_SHA256.slice(0, 16)}.js";\n'],
  ['ui: diagram helpers', UI, '\nfunction enhanceTables(root) {\n', '\n' + src['src/diagrams/browser.js'] + 'function enhanceTables(root) {\n'],
  ['ui: diagram styles', UI, 'var APP_CSS = `', 'var APP_CSS = `' + src['src/diagrams/browser.css']],
  ['mcp (files): instructions mention diagrams', OMCP,
    ' Every change is kept as a version the owner reviews in History: whenever a tool has a change_note field, always set it to one line on why.";\n',
    ' Every change is kept as a version the owner reviews in History: whenever a tool has a change_note field, always set it to one line on why.' + MCP_NOTE + '";\n'],
  ['mcp (documents): instructions mention diagrams', OMCP,
    'Read before editing; saves need expected_revision and a fresh idempotency_key. Every change is kept as a version the owner reviews in History: whenever a tool has a change_note field, always set it to one line on why."\n',
    'Read before editing; saves need expected_revision and a fresh idempotency_key. Every change is kept as a version the owner reviews in History: whenever a tool has a change_note field, always set it to one line on why.' + MCP_NOTE + '"\n'],
  ['legacy mcp: instructions mention diagrams', LMCP,
    'always set change_note to one line on why; the owner reads it in History."',
    'always set change_note to one line on why; the owner reads it in History.' + MCP_NOTE + '"'],
];
const once = (needle, what) => { const i = input.indexOf(needle); if (i < 0 || input.indexOf(needle, i + 1) >= 0) throw Error('Expected exactly one ' + what); return i; };
const spans = PATCHES.map(([name, module, find, replace, where]) => {
  const a = once(find, name);
  // The module insert sits at a module boundary; others must be inside their module.
  if (where !== 'module' && moduleOf(a + 1) !== module) throw Error(`${name}: anchor is in ${moduleOf(a + 1)}, expected ${module}`);
  if (where === 'module' && moduleOf(a + 2) !== UI) throw Error(`${name}: not at the src/ui.ts boundary`);
  return { name, module, a, b: a + find.length, find, replace };
}).sort((x, y) => x.a - y.a);
for (let k = 1; k < spans.length; k++) if (spans[k].a < spans[k - 1].b) throw Error('Overlapping patches: ' + spans[k].name);
let out = '', pos = 0;
const gaps = [];
for (const s of spans) { gaps.push(input.slice(pos, s.a)); out += input.slice(pos, s.a) + s.replace; pos = s.b; }
gaps.push(input.slice(pos)); out += input.slice(pos);
writeFileSync('src/index.js', out);
const meta = { base_app_connect_files_sha256: base, integrated_sha256: sha(out), preserved_outside_patches_sha256: sha(gaps.join('\u0000')),
  mermaid: { version: MERMAID_VERSION, file: 'node_modules/mermaid/dist/mermaid.min.js', sha256: MERMAID_SHA256 },
  diagram_js_sha256: diagramSha,
  sources_sha256: Object.fromEntries(SOURCES.map((f) => [f, sha(src[f])])),
  patches: spans.map((s) => ({ name: s.name, module: s.module, find_sha256: sha(s.find), replace_sha256: sha(s.replace) })) };
writeFileSync('diagrams-preservation.json', JSON.stringify(meta, null, 2) + '\n');
console.log('Diagrams bundle: ' + sha(out) + ' (diagram worker ' + diagramSha.slice(0, 16) + ', ' + Buffer.byteLength(diagramJs) + ' bytes)');
