// Agent connect (docs/agent-setup.md#agents-without-mcp): an agent without MCP gets an API key that works only after a
// person approves it in the app. Real local Worker, D1, synthetic people and agents; Chrome drives the plain HTML
// forms with JavaScript off (as a computer-use agent would) and the app's approval page.
import { existsSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildWorker } from '../scripts/build.mjs';
import { startServer } from './helpers.mjs';
import { SERVER_PORTS } from './ports.mjs';

const port = SERVER_PORTS['agent-connect'], API = `http://127.0.0.1:${port}`, APP = `http://localhost:${port}`;
const P = 'synthetic-agent-connect';
const sha = (v) => createHash('sha256').update(v).digest('hex');
let s, o;
async function call(path, { method = 'POST', body, token, headers = {} } = {}) {
  const r = await fetch(API + path, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed, headers: r.headers };
}
const start = (body) => call('/v1/agent-connect', { body });
const status = (key) => call('/v1/agent-connect/status', { method: 'GET', token: key });
const sql = (q) => JSON.parse(execFileSync('wrangler', ['d1', '--config', 'wrangler.local.toml', 'execute', 'DB', '--local', '--persist-to', s.dir, '--json', '--command', q], { env: { ...process.env, CI: '1', NO_COLOR: '1' } }))[0].results;

before(async () => {
  mkdirSync('tmp/test-evidence', { recursive: true });
  // Deliberately the hosted-style entry with plan limits (test/fixtures/limits-worker.js), as on the hosted service where
  // agent connect matters most: the 30-day key cap is checked by the new-project test and is harmless to the others.
  const worker = join(process.cwd(), 'tmp', 'test-worker-agent-connect', 'index.js');
  await buildWorker({ entry: join(process.cwd(), 'test/fixtures/limits-worker.js'), outfile: worker });
  s = await startServer('agent-connect', port, { worker, vars: { APP_HOST: `localhost:${port}`, MCP_HOST: `127.0.0.1:${port}`, RATE_READS_PER_MIN: '100000', RATE_WRITES_PER_MIN: '100000', RATE_CLI_STARTS_PER_MIN: '1000', PLAN_LIMITS: JSON.stringify({ free: { max_key_lifetime_days: 30, agents: 50, projects: 50 } }) }, readyBase: APP });
  o = await s.loginAt(APP);
  assert.equal((await o.req('POST', '/api/projects', { id: P, title: 'Agent connect synthetic' })).status, 201);
});
after(async () => { await s?.stop(); });

test('JSON: the key is returned once, stored only as a hash, and works only after approval with the chosen scope', async () => {
  const r = await start({ name: '  Synthetic   Agent ', email: 'owner@example.test' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const { api_key: key, user_code: code, approve_url: approveUrl, status_url: statusUrl } = r.body;
  assert.match(key, /^alk_[A-Za-z0-9_-]{43}$/);
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(approveUrl, `${APP}/#/cli/${code}`);
  assert.equal(statusUrl, `${API}/v1/agent-connect/status`);
  assert.ok(!approveUrl.includes(key) && !statusUrl.includes(key), 'the key is never in a URL');
  assert.ok(Date.parse(r.body.expires_at) - Date.now() > 25 * 60e3, 'agents get 30 minutes');
  // Nothing works before approval.
  assert.equal((await call('/v1/connection-info', { method: 'GET', token: key })).status, 401);
  const pending = await status(key);
  assert.equal(pending.status, 200);
  assert.equal(pending.body.status, 'pending');
  assert.equal(pending.body.name, 'Synthetic Agent');
  // The person sees the agent's name on the request (the app's approval page reads this).
  const read = await o.req('GET', '/api/cli/device/' + code);
  assert.equal(read.status, 200);
  assert.equal(read.body.client_name, 'Synthetic Agent');
  // Approve read-only on one project.
  const a = await o.req('POST', `/api/cli/device/${code}/approve`, { confirm_code: true, lifetime_days: 30, projects: [{ project_id: P, access: 'read' }] });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.label, 'Synthetic Agent', 'the key is labelled with the agent name');
  assert.equal(a.body.secret, undefined, 'the browser never sees the key');
  const ok = await status(key);
  assert.equal(ok.body.status, 'approved');
  assert.equal(ok.body.projects, 1);
  assert.ok(ok.body.next.connection_info.endsWith('/v1/connection-info'));
  const info = await call('/v1/connection-info', { method: 'GET', token: key });
  assert.equal(info.status, 200, JSON.stringify(info.body));
  // Scope is what the person chose: read only.
  const w = await call(`/v1/projects/${P}/files`, { body: { title: 'x.md', kind: 'markdown', content: 'x', change_note: 'should fail' }, token: key, headers: { 'idempotency-key': 'ac-' + Date.now() } });
  assert.ok([403, 404].includes(w.status), `write must be refused on a read-only grant (got ${w.status})`);
  // Only the hash is stored.
  const rows = sql("SELECT * FROM cli_device_requests WHERE client_name IS NOT NULL");
  assert.ok(rows.length >= 1);
  assert.ok(!JSON.stringify(rows).includes(key));
  assert.ok(rows.some((x) => x.token_hash === sha(key)));
  // The key appears in the person's API keys with the agent's name; revoking it ends the connection.
  const list = await o.req('GET', '/api/api-keys');
  const k = list.body.keys.find((x) => x.label === 'Synthetic Agent');
  assert.ok(k, 'listed under API keys');
  assert.equal((await o.req('POST', `/api/api-keys/${k.id}/revoke`, {})).status, 200);
  assert.equal((await status(key)).body.status, 'revoked');
  assert.equal((await call('/v1/connection-info', { method: 'GET', token: key })).status, 401);
});

test('JSON: wrong account, decline, expiry, bad names and unknown keys fail closed', async () => {
  // An email pins the approving account.
  const pinned = await start({ name: 'Pinned', email: 'someone-else@example.test' });
  assert.equal((await o.req('POST', `/api/cli/device/${pinned.body.user_code}/approve`, { confirm_code: true, projects: [{ project_id: P, access: 'read' }] })).status, 409);
  // Declined.
  const d = await start({ name: 'Declined agent' });
  assert.equal((await o.req('POST', `/api/cli/device/${d.body.user_code}/deny`, {})).status, 200);
  assert.equal((await status(d.body.api_key)).body.status, 'denied');
  assert.equal((await call('/v1/connection-info', { method: 'GET', token: d.body.api_key })).status, 401);
  // Expired before approval.
  const e = await start({ name: 'Slow agent' });
  sql(`UPDATE cli_device_requests SET expires_at=0 WHERE token_hash='${sha(e.body.api_key)}'`);
  assert.equal((await status(e.body.api_key)).body.status, 'expired');
  assert.equal((await o.req('POST', `/api/cli/device/${e.body.user_code}/approve`, { confirm_code: true, projects: [{ project_id: P, access: 'read' }] })).status, 410);
  // Names: required, bounded, no control or bidi/format characters.
  for (const name of [undefined, '', '   ', 'x'.repeat(61), 'bad\u0007name', 'right\u202Eleft', 42]) assert.equal((await start({ name })).status, 400, JSON.stringify(name));
  assert.equal((await start({ name: 'Ok', email: 'not-an-email' })).status, 400);
  // Unknown or malformed keys, and keys from the CLI flow, have no agent connect status.
  assert.equal((await status('alk_' + 'a'.repeat(43))).status, 404);
  assert.equal((await status('nope')).status, 404);
  assert.equal((await call('/v1/agent-connect/status', { method: 'GET' })).status, 404);
  const cliKey = 'alk_' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  assert.equal((await call('/v1/auth/device', { body: { token_hash: sha(cliKey) } })).status, 201);
  assert.equal((await status(cliKey)).status, 404, 'CLI requests are not agent connect requests');
  // A browser can't use the JSON endpoint with cookies, and only JSON is accepted.
  assert.equal((await call('/v1/agent-connect', { body: { name: 'x' }, headers: { cookie: o.cookie } })).status, 400);
  const form = await fetch(API + '/v1/agent-connect', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
  assert.equal(form.status, 415);
});

test('the CLI flow is unchanged: no name, fixed label', async () => {
  const key = 'alk_' + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const d = await call('/v1/auth/device', { body: { token_hash: sha(key) } });
  assert.equal(d.status, 201);
  const read = await o.req('GET', '/api/cli/device/' + d.body.user_code);
  assert.equal(read.body.client_name, null);
  const a = await o.req('POST', `/api/cli/device/${d.body.user_code}/approve`, { confirm_code: true, lifetime_days: 1, projects: [{ project_id: P, access: 'read' }] });
  assert.equal(a.status, 201);
  assert.equal(a.body.label, 'Agent Library CLI');
});

test('HTML forms: the start page posts same-origin only, shows the key once, and never puts it in a URL', async () => {
  const page = await fetch(API + '/agent-connect');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(page.headers.get('content-security-policy'), /form-action 'self'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.ok(html.includes('<label for="ac1-name">') && !html.includes('<script'), 'labelled controls, no script');
  // Cross-site form posts are refused.
  const cross = await fetch(API + '/agent-connect', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }, body: 'name=Evil' });
  assert.equal(cross.status, 403);
  // A bad name re-renders the form with the error (and the typed values, escaped).
  const bad = await fetch(API + '/agent-connect', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: API }, body: 'name=&email=%3Cb%3E' });
  assert.equal(bad.status, 400);
  const badHtml = await bad.text();
  assert.ok(badHtml.includes('id="ac1-error"') && badHtml.includes('&#60;b&#62;') && !badHtml.includes('<b>'));
  // Status form with an unknown key.
  const st = await fetch(API + '/agent-connect/status', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: API }, body: 'api_key=alk_' + 'b'.repeat(43) });
  assert.equal(st.status, 400);
});


test('status survives cleanup after approval; revoked keys are then cleaned up; names claiming a brand are flagged', async () => {
  const r = await start({ name: 'Cleanup agent' });
  assert.equal((await o.req('POST', `/api/cli/device/${r.body.user_code}/approve`, { confirm_code: true, lifetime_days: 7, projects: [{ project_id: P, access: 'read' }] })).status, 201);
  const pendingOld = await start({ name: 'Never approved' });
  // Past the request's 30 minutes: run the same cleanup the cron runs.
  sql(`UPDATE cli_device_requests SET expires_at=1 WHERE token_hash IN ('${sha(r.body.api_key)}','${sha(pendingOld.body.api_key)}')`);
  // The cron's own cleanup function (loaded from the built Worker), run against this server's database.
  const { loadWorker } = await import('./load-worker.mjs');
  const { cleanupDeviceRequests } = await loadWorker({ 'cli/device.js': ['cleanupDeviceRequests'] });
  const db = { prepare: (q) => ({ bind: (...a) => ({ run: async () => { let i = 0; sql(q.replace(/\?/g, () => String(a[i++]))); return {}; } }) }) };
  await cleanupDeviceRequests({ DB: db });
  assert.equal((await status(r.body.api_key)).body.status, 'approved', 'an approved, live key keeps its status');
  assert.equal((await status(pendingOld.body.api_key)).status, 404, 'an expired pending request is cleaned up');
  const k = (await o.req('GET', '/api/api-keys')).body.keys.find((x) => x.label === 'Cleanup agent');
  await o.req('POST', `/api/api-keys/${k.id}/revoke`, {});
  assert.equal((await status(r.body.api_key)).body.status, 'revoked');
  await cleanupDeviceRequests({ DB: db });
  assert.equal((await status(r.body.api_key)).status, 404, "a revoked key's request is cleaned up");
  // "approved" means the key works now: a key whose only project is gone reports inactive, like the API's 401.
  const lone = (await o.req('POST', '/api/projects', { title: 'Short-lived synthetic' })).body.id;
  const gone = await start({ name: 'Orphaned agent' });
  assert.equal((await o.req('POST', `/api/cli/device/${gone.body.user_code}/approve`, { confirm_code: true, lifetime_days: 7, projects: [{ project_id: lone, access: 'read' }] })).status, 201);
  assert.equal((await status(gone.body.api_key)).body.status, 'approved');
  assert.equal((await o.req('DELETE', `/api/projects/${lone}`, { confirm_title: 'Short-lived synthetic' })).status < 300, true);
  const after = await status(gone.body.api_key);
  assert.equal((await call('/v1/connection-info', { method: 'GET', token: gone.body.api_key })).status, 401);
  assert.equal(after.body.status, 'inactive', JSON.stringify(after.body));
  // Brand claims are reported to the approval page (the same matcher as OAuth consent).
  const fake = await start({ name: 'Cl4ude Assistant' });
  assert.deepEqual((await o.req('GET', '/api/cli/device/' + fake.body.user_code)).body.claims_brands, ['Claude']);
  const plain = await start({ name: 'Instinct' });
  assert.deepEqual((await o.req('GET', '/api/cli/device/' + plain.body.user_code)).body.claims_brands, []);
  // The pending status page doesn't write the key back into the page.
  const p = await start({ name: 'Echo check' });
  const st = await fetch(API + '/agent-connect/status', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: API }, body: 'api_key=' + p.body.api_key });
  const html = await st.text();
  assert.ok(html.includes('data-status="pending"'));
  assert.ok(!html.includes(p.body.api_key));
});

const CHROME = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const PUPPETEER = process.env.HOME + '/.npm-packages/lib/node_modules/puppeteer';
const noBrowser = !existsSync(CHROME) || !existsSync(PUPPETEER) ? 'Chrome/Puppeteer unavailable' : false;

test('browser: an agent with JavaScript off connects through the forms; a person approves in the app', { skip: noBrowser }, async () => {
  const { createRequire } = await import('node:module');
  const browser = await createRequire(import.meta.url)(PUPPETEER).launch({ executablePath: CHROME, headless: true });
  try {
    // The agent's browser: JavaScript off, like a computer-use agent filling forms.
    const agent = await (await browser.createBrowserContext()).newPage();
    await agent.setJavaScriptEnabled(false);
    await agent.setViewport({ width: 900, height: 1000 });
    await agent.goto(API + '/agent-connect');
    await agent.type('#ac1-name', 'Synthetic Instinct');
    await Promise.all([agent.waitForNavigation(), agent.click('#ac1-submit')]);
    const key = await agent.$eval('#ac1-key', (x) => x.textContent.trim());
    const code = await agent.$eval('#ac1-code', (x) => x.textContent.trim());
    const approve = await agent.$eval('#ac1-approve', (x) => x.getAttribute('href'));
    assert.match(key, /^alk_/);
    assert.ok(!agent.url().includes(key));
    await agent.screenshot({ path: 'tmp/test-evidence/agent-connect-key.png', fullPage: true });
    // Status before approval, through the form.
    await agent.goto(API + '/agent-connect/status');
    await agent.type('#ac1-status-key', key);
    await Promise.all([agent.waitForNavigation(), agent.click('button[type=submit]')]);
    assert.equal(await agent.$eval('#ac1-state', (x) => x.dataset.status), 'pending');
    assert.ok(!agent.url().includes(key));

    // The person: signs in and approves on the app's page, which names the agent.
    const person = await (await browser.createBrowserContext()).newPage();
    await person.setViewport({ width: 1100, height: 1000 });
    await person.goto(approve);
    await person.waitForSelector('input[name="passphrase"]');
    await person.type('input[name="passphrase"]', s.passphrase());
    await Promise.all([person.waitForFunction(() => document.querySelector('[aria-label="Code matches the one my agent gave me"]')), person.click('button[type="submit"]')]);
    const text = await person.evaluate(() => document.body.innerText);
    assert.ok(text.includes('Connect Synthetic Instinct'), text);
    assert.ok(text.includes(code));
    assert.ok(text.includes("isn't verified"));
    await person.click('[aria-label="Code matches the one my agent gave me"]');
    await person.select(`select[data-pid="${P}"]`, 'read_write');
    await person.screenshot({ path: 'tmp/test-evidence/agent-connect-approve.png', fullPage: true });
    await person.click('form button[type="submit"]');
    await person.waitForFunction(() => /is connected/.test(document.body.textContent) || document.querySelector('form .msg')?.textContent);
    assert.ok((await person.evaluate(() => document.body.textContent)).includes('Synthetic Instinct is connected'));

    // Back on the agent's page: approved, and the key works with Read & edit.
    await Promise.all([agent.waitForNavigation(), agent.goBack()]).catch(() => {});
    await agent.goto(API + '/agent-connect/status');
    await agent.type('#ac1-status-key', key);
    await Promise.all([agent.waitForNavigation(), agent.click('button[type=submit]')]);
    assert.equal(await agent.$eval('#ac1-state', (x) => x.dataset.status), 'approved');
    await agent.screenshot({ path: 'tmp/test-evidence/agent-connect-approved.png', fullPage: true });
    const info = await call('/v1/connection-info', { method: 'GET', token: key });
    assert.equal(info.status, 200);
    assert.equal(JSON.stringify(info.body).includes('"can_write":true'), true, JSON.stringify(info.body));
  } finally { await browser.close(); }
});

test('browser: a brand-new account with no projects creates one while approving', { skip: noBrowser }, async () => {
  const fresh = await s.loginAt(APP, 'newcomer');
  assert.equal((await fresh.req('GET', '/api/projects')).body.projects.length, 0);
  const r = await start({ name: 'First agent' });
  // The first approval attempt fails after the project is made (the request is used up meanwhile by a deny, then a
  // retry hits 409): the retry must not create a second project.
  const retry = await start({ name: 'Retry agent' });
  const { createRequire } = await import('node:module');
  const browser = await createRequire(import.meta.url)(PUPPETEER).launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1100, height: 1000 });
    const [name, value] = fresh.cookie.split('=');
    await page.setCookie({ name, value, url: APP });
    await page.goto(r.body.approve_url);
    await page.waitForSelector('[aria-label="New project name"]');
    assert.equal(await page.$eval('[aria-label="New project name"]', (x) => x.value), 'Agent Artifacts');
    // The personal workspace's plan caps the key lifetime (30 days here): longer choices aren't offered.
    await page.waitForFunction(() => !Array.from(document.querySelector('[aria-label="Connection lifetime"]').options).some((o) => o.value === '90'));
    assert.equal(await page.$eval('[aria-label="Connection lifetime"]', (x) => Array.from(x.options).map((o) => o.value).join(',')), '1,7,30');
    assert.equal(await page.$eval('[aria-label="Connection lifetime"]', (x) => x.value), '30', 'the longest allowed choice up to the 90-day default');
    assert.equal(await page.$('[aria-label="Workspace"]'), null, 'no empty workspace picker');
    await page.click('[aria-label="Code matches the one my agent gave me"]');
    await page.screenshot({ path: 'tmp/test-evidence/agent-connect-new-project.png', fullPage: true });
    await page.click('form button[type="submit"]');
    await page.waitForFunction(() => /is connected/.test(document.body.textContent) || document.querySelector('form .msg')?.textContent);
    assert.ok((await page.evaluate(() => document.body.textContent)).includes('First agent is connected'), await page.evaluate(() => document.body.innerText));
  } finally { await browser.close(); }
  const projects = (await fresh.req('GET', '/api/projects')).body.projects;
  assert.deepEqual(projects.map((p) => p.title), ['Agent Artifacts']);
  // Retry path: a failed approval (the request was declined elsewhere) after the project exists keeps one project.
  const browser2 = await (await import('node:module')).createRequire(import.meta.url)(PUPPETEER).launch({ executablePath: CHROME, headless: true });
  try {
    const fresh2 = await s.loginAt(APP, 'newcomer-two');
    const page = await browser2.newPage();
    const [n2, v2] = fresh2.cookie.split('=');
    await page.setCookie({ name: n2, value: v2, url: APP });
    await page.goto(retry.body.approve_url);
    await page.waitForSelector('[aria-label="New project name"]');
    // Decline from another tab first, so this page's approval fails after it creates the project.
    assert.equal((await fresh2.req('POST', `/api/cli/device/${retry.body.user_code}/deny`, {})).status, 200);
    await page.click('[aria-label="Code matches the one my agent gave me"]');
    await page.click('form button[type="submit"]');
    await page.waitForFunction(() => document.querySelector('form .msg')?.textContent);
    await page.click('form button[type="submit"]');
    await page.waitForFunction(() => document.querySelector('form button[type="submit"]') && !document.querySelector('form button[type="submit"]').disabled);
    assert.deepEqual((await fresh2.req('GET', '/api/projects')).body.projects.map((p) => p.title), ['Agent Artifacts'], 'the retry reused the project');
  } finally { await browser2.close(); }
  const info = await call('/v1/connection-info', { method: 'GET', token: r.body.api_key });
  assert.equal(info.status, 200);
  assert.ok(JSON.stringify(info.body).includes('Agent Artifacts'));
});
