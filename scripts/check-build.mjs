#!/usr/bin/env node
// CI: the Worker builds from packages/core/src/ reproducibly (two builds in fresh temp dirs are byte-identical), loads as an
// ES module exporting fetch and scheduled handlers, contains only installation-neutral values, and stays deployable on the
// Workers Free plan (compressed script at most 3 MB; we keep a margin so growth is caught before it breaks self-hosts).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildWorker } from './build.mjs';

const problems = [];
const GZIP_BUDGET = 2.5 * 1024 * 1024; // Free plan limit is 3 MiB compressed; this leaves headroom for gzip variance.
const dirs = [mkdtempSync(join(tmpdir(), 'al-build-a-')), mkdtempSync(join(tmpdir(), 'al-build-b-'))];
try {
  const [a, b] = [await buildWorker({ outfile: join(dirs[0], 'index.js') }), await buildWorker({ outfile: join(dirs[1], 'index.js') })];
  if (a.sha256 !== b.sha256) problems.push(`non-deterministic build: ${a.sha256} != ${b.sha256}`);
  const text = readFileSync(a.outfile, 'utf8');
  const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  if (JSON.stringify(imports) !== JSON.stringify(['cloudflare:workers'])) problems.push(`unexpected runtime imports: ${imports.join(', ')}`);
  // It loads as an ES module (cloudflare:workers stubbed) and exports the Worker handlers.
  const probe = join(dirs[0], 'probe.mjs');
  writeFileSync(probe, text.replace('import { WorkerEntrypoint } from "cloudflare:workers";', 'class WorkerEntrypoint {}'));
  const mod = await import(pathToFileURL(probe).href);
  if (typeof mod.default?.fetch !== 'function' || typeof mod.default?.scheduled !== 'function') problems.push('default export lacks fetch/scheduled handlers');
  // No operator hostnames, gateways or owner identities are compiled in; they all come from config.
  if (/cc-hosted-mcp-gateway|workers\.dev\/upstream|cloudflareaccess\.com\/cdn-cgi|@gmail\.com|artifacts\.croutoncreations\.com/.test(text)) problems.push('installation-specific value in the build');
  const gz = gzipSync(text, { level: 9 }).length;
  if (gz > GZIP_BUDGET) problems.push(`Worker is ${gz} bytes gzipped, over the ${GZIP_BUDGET}-byte budget (Workers Free plan allows 3 MiB compressed); shrink it or raise the budget deliberately`);
  if (!problems.length) console.log(`build OK: reproducible (sha256 ${a.sha256}, ${a.bytes} bytes, ${gz} gzipped)`);
} finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
if (problems.length) { console.error(problems.map((p) => `::error::${p}`).join('\n')); process.exit(1); }
