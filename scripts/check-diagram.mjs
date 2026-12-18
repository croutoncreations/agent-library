#!/usr/bin/env node
// CI: the diagram renderer served at /diagram.<sha16>.js (docs/diagrams.md) is exactly the reviewed Mermaid release plus
// packages/core/src/web/diagram-worker.js.txt, and its pinned hash matches. Upgrading Mermaid is deliberate: review the
// release (securityLevel "strict", licence header, size), then update the version and both pins.
//   node scripts/check-diagram.mjs          verify
//   node scripts/check-diagram.mjs --print  print the hash to pin in packages/core/src/diagram-bundle.js
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const mod = readFileSync(join(root, 'packages/core/src/diagram-bundle.js'), 'utf8');
const pin = (name) => new RegExp(`${name} = "([^"]+)"`).exec(mod)?.[1];
const problems = [];
const pkg = JSON.parse(readFileSync(join(root, 'node_modules/mermaid/package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages?.['node_modules/mermaid'];
if (pkg.version !== pin('MERMAID_VERSION') || pkg.license !== 'MIT') problems.push(`installed mermaid ${pkg.version} (${pkg.license}) is not the pinned ${pin('MERMAID_VERSION')} (MIT); run npm ci`);
if (lock?.version !== pin('MERMAID_VERSION')) problems.push(`package-lock.json pins mermaid ${lock?.version}, expected ${pin('MERMAID_VERSION')}`);
const mermaid = readFileSync(join(root, 'node_modules/mermaid/dist/mermaid.min.js'), 'utf8');
if (sha(mermaid) !== pin('MERMAID_SHA256')) problems.push(`mermaid.min.js sha256 ${sha(mermaid)} is not the reviewed ${pin('MERMAID_SHA256')}`);
if (!mermaid.startsWith('/*!\nThird-party notices for mermaid')) problems.push('mermaid.min.js lost its licence header');
// Same composition as diagram-bundle.js.
const js = mermaid.replace(/\n*$/, '\n') + readFileSync(join(root, 'packages/core/src/web/diagram-worker.js.txt'), 'utf8');
if (process.argv.includes('--print')) { console.log(sha(js)); process.exit(0); }
if (sha(js) !== pin('DIAGRAM_JS_SHA256')) problems.push(`DIAGRAM_JS_SHA256 pin ${pin('DIAGRAM_JS_SHA256')} != actual ${sha(js)} (run with --print and update the pin)`);
if (problems.length) { console.error(problems.map((p) => `::error::${p}`).join('\n')); process.exit(1); }
console.log(`diagram renderer OK: mermaid ${pkg.version}, sha256 ${sha(js)} (${Buffer.byteLength(js)} bytes)`);
