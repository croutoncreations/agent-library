// Obsidian syntax per project (docs/obsidian-markup.md; src/markdown-flavor/*; migration 0019_markdown_flavor.sql).
// Runs last, after build-html-page-fixes.mjs. The renderer itself (wikilinks, embeds, callouts, highlights, comments,
// hidden frontmatter, behind an explicit opts.obsidian) lives in src/render/markdown.module.js (build-design-bundle.mjs).
// This step adds the owner setting (GET/PUT /api/projects/:p/markdown-settings), makes the browser preview use it,
// and adds the project toggle. Exact patches: each anchor matches exactly once and sits in its named module (browser
// patches inside APP_JS); every byte outside the patched spans is preserved (manifest hash). No config, credentials,
// database or network is used.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = JSON.parse(readFileSync('html-page-fixes-preservation.json', 'utf8')).integrated_sha256;
if (sha(input) !== base) throw Error('Run build-html-page-fixes.mjs before build-markdown-flavor.mjs');
const SOURCES = ['src/markdown-flavor/service.js', 'src/markdown-flavor/browser.js', 'src/markdown-flavor/browser.css'];
const src = Object.fromEntries(SOURCES.map((f) => [f, readFileSync(f, 'utf8').replace(/\n*$/, '\n')]));
if (/^(import|export)\s/m.test(src['src/markdown-flavor/service.js'])) throw Error('src/markdown-flavor/service.js must define nothing importable');
for (const f of ['src/markdown-flavor/browser.js', 'src/markdown-flavor/browser.css']) if (/[`]|\$\{/.test(src[f]) || (f.endsWith('.css') && src[f].includes('\\'))) throw Error(f + ' would break its template literal');
const moduleOf = (i) => { const m = input.lastIndexOf('\n// src/', i); return input.slice(m + 1, input.indexOf('\n', m + 1)); };
const SERVICE = '// src/service.ts', INDEX = '// src/index.ts', UI = '// src/ui.ts';
const PATCHES = [
  ['markdown flavor service', SERVICE, 'function requireAppConnect(ctx) {\n', src['src/markdown-flavor/service.js'] + 'function requireAppConnect(ctx) {\n'],
  ['preview: Obsidian syntax when the project uses it', INDEX,
    '      const media = await projectMedia(env, pid, imageRefs(src));\n      const html = renderMarkdown(src, (ref) => media(ref));',
    '      const ob = await mfFlavor(ctx, pid) === "obsidian" ? await mfObsidianResolver(env, pid, src) : null;\n' +
    '      const media = await projectMedia(env, pid, ob ? [...new Set([...imageRefs(src), ...ob.mediaRefs])] : imageRefs(src));\n' +
    '      const html = renderMarkdown(src, (ref) => media(ref), ob);'],
  ['routes: markdown settings (owner)', INDEX,
    '  if (rest[0] === "review-settings" && rest.length === 1 && m === "GET")',
    '  if (rest[0] === "markdown-settings" && rest.length === 1 && m === "GET") return json(await getMarkdownSettings(ctx, pid));\n' +
    '  if (rest[0] === "markdown-settings" && rest.length === 1 && m === "PUT") return json(await setMarkdownSettings(ctx, pid, await body(req)));\n' +
    '  if (rest[0] === "review-settings" && rest.length === 1 && m === "GET")'],
  ['ui: styles', UI, 'var APP_CSS = `', 'var APP_CSS = `' + src['src/markdown-flavor/browser.css']],
  ['ui: flavor toggle helper', UI, '// ---------- home: authorized', src['src/markdown-flavor/browser.js'] + '// ---------- home: authorized'],
  ['ui: project actions include the toggle', UI, '    actions = [newDocBtn, uploadBtn, keepBtn];', '    actions = [newDocBtn, uploadBtn, keepBtn, mfToggle(pid, msg)];'],
];
const jsStart = input.indexOf('var APP_JS = String.raw`'), jsEnd = input.indexOf('`;\n', jsStart);
const spans = PATCHES.map(([name, mod, find, replace]) => {
  const a = input.indexOf(find);
  if (a < 0 || input.indexOf(find, a + 1) >= 0) throw Error(`${name}: expected exactly one match`);
  if (moduleOf(a) !== mod) throw Error(`${name}: anchor is in ${moduleOf(a)}, expected ${mod}`);
  if (mod === UI && name !== 'ui: styles' && !(a > jsStart && a < jsEnd)) throw Error(`${name}: anchor is outside APP_JS`);
  return { name, a, b: a + find.length, find, replace };
}).sort((x, y) => x.a - y.a);
for (let k = 1; k < spans.length; k++) if (spans[k].a < spans[k - 1].b) throw Error('Overlapping patches: ' + spans[k - 1].name + ' / ' + spans[k].name);
let out = '', pos = 0;
const gaps = [];
for (const s of spans) { gaps.push(input.slice(pos, s.a)); out += input.slice(pos, s.a) + s.replace; pos = s.b; }
gaps.push(input.slice(pos)); out += input.slice(pos);
writeFileSync('src/index.js', out);
const meta = { base_html_page_fixes_sha256: base, integrated_sha256: sha(out), preserved_outside_patches_sha256: sha(gaps.join('\u0000')),
  sources_sha256: Object.fromEntries(SOURCES.map((f) => [f, sha(src[f])])),
  patches: spans.map((s) => ({ name: s.name, find_sha256: sha(s.find), replace_sha256: sha(s.replace) })), requires_migration: '0019_markdown_flavor.sql' };
writeFileSync('markdown-flavor-preservation.json', JSON.stringify(meta, null, 2) + '\n');
console.log('Markdown flavor bundle: ' + sha(out));
