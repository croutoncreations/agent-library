// Contract check: the /v1 route table in docs/agent-setup.md against the shipped bundle (src/index.js), and
// the doc's pointer for request/response shapes. Static only; starts no server and touches no data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const doc = readFileSync(new URL('../docs/agent-setup.md', import.meta.url), 'utf8');
const bundle = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const section = doc.slice(doc.indexOf('## HTTP API'), doc.indexOf('## Review'));

function shippedRoutes() {
  const start = bundle.indexOf('var R2 = {');
  const body = bundle.slice(start, bundle.indexOf('\n};', start) + 3);
  return new Function('SEG', body.replace('var R2 =', 'return'))('([A-Za-z0-9_-]{1,64})');
}

test('every route in the /v1 table of agent-setup.md is served by the shipped bundle', () => {
  const R2 = shippedRoutes();
  const rows = [...section.matchAll(/^\| (`[^|]+`) \| ([A-Z, ]+) \|/gm)];
  assert.ok(rows.length >= 8, 'route table parsed');
  const prefix = '/v1/projects/{project}/files/{file}';
  for (const [, cell] of rows) {
    for (const route of cell.split('`, `').map((x) => x.replace(/`/g, ''))) {
      // "…/x" abbreviates the project prefix; "…/diff" continues the previous row's file path.
      const alt = route.startsWith('…/files/') ? '/v1/projects/{project}' + route.slice(1)
        : route.startsWith('…') ? prefix + route.slice(1) : route;
      const sample = alt.replace(/\{project\}/g, 'prj_example').replace(/\{file\}/g, 'art_example').replace(/\{n\}/g, '3');
      assert.ok(Object.values(R2).some((re) => re.test(sample)), `no shipped /v1 route matches ${alt}`);
    }
  }
});

test('the doc points to shapes that exist, not to src/api/v1.ts as the shape source', () => {
  for (const [, file] of section.matchAll(/`((?:src|test|docs)\/[A-Za-z0-9_./-]+)`/g)) {
    assert.ok(existsSync(new URL('../' + file, import.meta.url)), `${file} does not exist`);
  }
  assert.ok(!section.includes('src/api/v1.ts') || /older snapshot/.test(section), 'src/api/v1.ts is an older snapshot (AGENTS.md); it omits shipped behaviour such as html documents');
});
