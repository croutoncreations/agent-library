// Onboarding (docs/onboarding.md): derived setup progress, the starter project and self-ticking welcome document,
// guided setup in the app, the agent-side getting-started hint and the installation cron hook. Real local Worker and
// D1, synthetic people and agents, Chrome for the app flow.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildWorker } from '../scripts/build.mjs';
import { startServer, agentHttp } from './helpers.mjs';
import { SERVER_PORTS } from './ports.mjs';

const port = SERVER_PORTS.onboarding, API = `http://127.0.0.1:${port}`, APP = `http://localhost:${port}`;
let s;
const sql = (q) => JSON.parse(execFileSync('wrangler', ['d1', '--config', 'wrangler.local.toml', 'execute', 'DB', '--local', '--persist-to', s.dir, '--json', '--command', q], { env: { ...process.env, CI: '1', NO_COLOR: '1' } }))[0].results;
// A direct sign-up, as the identity layer records it (dev-login doesn't write signup_sources).
async function directSignup(user) {
  const h = await s.loginAt(APP, user);
  const me = (await h.req('GET', '/api/me')).body;
  const id = me.id ?? me.principal?.id ?? me.me?.id;
  assert.ok(id, JSON.stringify(me));
  sql(`INSERT INTO signup_sources (principal_id, created_at, method, surface, invited) VALUES ('${id}', '${new Date().toISOString()}', 'email', 'app', 0)`);
  return { h, id };
}
async function keyFor(h, pid, label) {
  const r = await h.req('POST', '/api/api-keys', { label, projects: [{ project_id: pid, access: 'read_write' }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.secret;
}

before(async () => {
  mkdirSync('tmp/test-evidence', { recursive: true });
  const worker = join(process.cwd(), 'tmp', 'test-worker-onboarding', 'index.js');
  await buildWorker({ entry: join(process.cwd(), 'test/fixtures/onboarding-worker.js'), outfile: worker });
  s = await startServer('onboarding', port, { worker, vars: { APP_HOST: `localhost:${port}`, MCP_HOST: `127.0.0.1:${port}`, RATE_READS_PER_MIN: '100000', RATE_WRITES_PER_MIN: '100000',
    CONNECTOR_DIRECTORY_LINKS: JSON.stringify({ claude: 'https://claude.example.test/directory/agent-library', bad: 'javascript:alert(1)' }) }, readyBase: APP, extraArgs: ['--test-scheduled'] });
});
after(async () => { await s?.stop(); });

test('progress is derived from real data; the welcome document ticks itself and stops once edited', async () => {
  const { h } = await directSignup('ada');
  let st = (await h.req('GET', '/api/onboarding')).body;
  assert.deepEqual(st.steps, { project: false, agent: false, first_save: false, second_agent: false });
  assert.equal(st.guided, true, 'a new direct sign-up gets guided setup');
  assert.equal(st.catalog[0].key, 'chatgpt');
  assert.deepEqual(st.catalog.map((a) => a.key).slice(-2), ['other', 'script']);
  const claude = st.catalog.find((a) => a.key === 'claude');
  assert.equal(claude.directory_url, 'https://claude.example.test/directory/agent-library', 'the configured listing is used');
  assert.equal(st.catalog.find((a) => a.key === 'chatgpt').directory_url, null, 'no listing configured: custom connector steps');
  assert.ok(st.catalog.find((a) => a.key === 'chatgpt').steps.join(' ').includes(`${API}/mcp`));
  assert.ok(st.catalog.find((a) => a.key === 'chatgpt').steps[0].includes('Settings → Plugins (called Apps in some versions), turn on developer mode, then'), 'ChatGPT names its current settings section');
  assert.ok(!JSON.stringify(st).includes('javascript:'), 'a bad directory link is dropped');
  assert.ok(st.catalog.find((a) => a.key === 'instinct').message.includes(`${API}/agent-connect`));
  const hermes = st.catalog.find((a) => a.key === 'hermes'), cursor = st.catalog.find((a) => a.key === 'cursor');
  assert.equal(hermes.command, `hermes mcp add agent-library --url ${API}/mcp --auth oauth`, 'Hermes: its CLI with OAuth');
  assert.equal(hermes.command_label, 'Command');
  assert.deepEqual(JSON.parse(cursor.command), { mcpServers: { 'agent-library': { url: `${API}/mcp` } } }, 'Cursor: an mcp.json entry');
  assert.equal(cursor.command_label, 'mcp.json');
  assert.equal(st.catalog.find((a) => a.key === 'claude').command_label, null);
  assert.match(st.catalog.find((a) => a.key === 'grok-bot').steps[0], /grok\.com\/connectors/);

  // Start: "Agent Artifacts" and the welcome document, once.
  const a = await h.req('POST', '/api/onboarding/start', {});
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const again = await h.req('POST', '/api/onboarding/start', {});
  assert.deepEqual([again.body.project_id, again.body.artifact_id], [a.body.project_id, a.body.artifact_id], 'start is idempotent');
  assert.equal(a.body.status.steps.project, true, 'start returns the updated status, so the page needs no second load');
  assert.ok(a.body.status.catalog.length > 0);
  const projects = (await h.req('GET', '/api/projects')).body.projects;
  assert.deepEqual(projects.map((p) => p.title), ['Agent Artifacts']);
  const pid = a.body.project_id, wid = a.body.artifact_id;
  const doc = async () => (await h.req('GET', `/api/projects/${pid}/artifacts/${wid}`)).body;
  const first = await doc();
  assert.match(first.body ?? first.content ?? JSON.stringify(first), /\[x\] Create your first project/);
  assert.match(JSON.stringify(first), /\[ \] Connect your first agent/);
  st = (await h.req('GET', '/api/onboarding')).body;
  assert.equal(st.steps.project, true);
  assert.equal(st.steps.first_save, false, 'the welcome document is not a first save');
  assert.equal(st.guided, false, 'guided setup opens only once: starting it ends the automatic redirect');

  // An agent connects and saves: the checklist ticks.
  const k1 = await keyFor(h, pid, 'Synthetic agent one');
  const agent = agentHttp(API, k1);
  // A create with its text under an unknown field is refused, not saved empty.
  const empty = await agent('POST', `/v1/projects/${pid}/files`, { title: 'No text', text: 'wrong field' });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.match(empty.body.error.message, /Unknown field "text": send the document text as body/);
  // While the library is new, connection info carries a getting-started hint.
  const info = await agent('GET', '/v1/connection-info');
  assert.match(info.body.getting_started ?? '', /no agent has saved anything here yet/);
  const saved = await agent('POST', `/v1/projects/${pid}/files`, { title: 'Hello', body: '# Hello\n', change_note: 'First save' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.equal((await agent('GET', '/v1/connection-info')).body.getting_started, undefined, 'the hint goes once there is content');
  st = (await h.req('GET', '/api/onboarding')).body;
  assert.deepEqual(st.steps, { project: true, agent: true, first_save: true, second_agent: false });
  assert.equal(st.last_save.title, 'Hello');
  assert.equal(st.last_save.agent, 'Synthetic agent one');
  // The checklist is updated after the response (waitUntil), so give it a moment.
  for (let i = 0; i < 50 && !/\[x\] Have an agent save its first document/.test(JSON.stringify(await doc())); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(JSON.stringify(await doc()), /\[x\] Have an agent save its first document/);

  // The person edits the document: it's theirs now and is never rewritten.
  const cur = await doc();
  const rev = cur.revision?.rev ?? cur.rev ?? cur.revision;
  const edited = await h.req('PUT', `/api/projects/${pid}/artifacts/${wid}`, { body: '# My own notes\n', expected_revision: rev, change_note: 'mine' });
  assert.ok([200, 201].includes(edited.status), JSON.stringify(edited.body));
  await keyFor(h, pid, 'Synthetic agent two');
  st = (await h.req('GET', '/api/onboarding')).body;
  assert.equal(st.steps.second_agent, true);
  assert.equal(st.done, true);
  assert.match(JSON.stringify(await doc()), /My own notes/, 'an edited welcome document is left alone');
});

test('guided setup is for direct sign-ups only; choices are validated', async () => {
  const invited = await s.loginAt(APP, 'invitee');
  assert.equal((await invited.req('GET', '/api/onboarding')).body.guided, false, 'no signup_sources row: no guided setup');
  const { h } = await directSignup('bea');
  assert.equal((await h.req('PATCH', '/api/onboarding', { agents: ['<script>'] })).status, 400);
  assert.equal((await h.req('PATCH', '/api/onboarding', { agents: Array.from({ length: 13 }, (_, i) => 'a' + i) })).status, 400);
  const r = await h.req('PATCH', '/api/onboarding', { agents: ['claude', 'claude'], dismissed: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.agents, ['claude']);
  assert.equal(r.body.guided, false, 'dismissed: no longer guided');
});

test('concurrent starts make one starter project; progress works with more than 100 projects', async () => {
  const { h } = await directSignup('dee');
  const rs = await Promise.all(Array.from({ length: 4 }, () => h.req('POST', '/api/onboarding/start', {})));
  assert.ok(rs.every((r) => r.status === 201), rs.map((r) => r.status + JSON.stringify(r.body)).join(' '));
  assert.equal(new Set(rs.map((r) => r.body.project_id)).size, 1);
  assert.equal((await h.req('GET', '/api/projects')).body.projects.filter((p) => p.title === 'Agent Artifacts').length, 1);
  for (let i = 0; i < 105; i++) assert.equal((await h.req('POST', '/api/projects', { title: 'Synthetic ' + i })).status, 201);
  const st = await h.req('GET', '/api/onboarding');
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.steps.project, true);
});

test('cron hands the installation onboarding email candidates with their progress', async () => {
  const r = await fetch(`${API}/cdn-cgi/handler/scheduled?cron=*/15+*+*+*+*`);
  assert.equal(r.status, 200);
  const deadline = Date.now() + 10_000;
  let line;
  while (Date.now() < deadline && !(line = readFileSync(s.logPath, 'utf8').split('\n').reverse().find((l) => l.includes('synthetic_onboarding_cron ')))) await new Promise((res) => setTimeout(res, 250));
  assert.ok(line, 'the cron hook ran');
  const c = JSON.parse(line.slice(line.indexOf('synthetic_onboarding_cron ') + 26));
  assert.ok(c.length >= 2);
  assert.ok(c.some((x) => x.steps.first_save) && c.some((x) => !x.steps.agent));
});

const CHROME = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome');
const PUPPETEER = process.env.HOME + '/.npm-packages/lib/node_modules/puppeteer';
const noBrowser = !existsSync(CHROME) || !existsSync(PUPPETEER) ? 'Chrome/Puppeteer unavailable' : false;

test('browser: a new direct sign-up lands in guided setup, connects an agent and sees its first save', { skip: noBrowser }, async () => {
  const { h, id } = await directSignup('cy');
  const { createRequire } = await import('node:module');
  const browser = await createRequire(import.meta.url)(PUPPETEER).launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1100, height: 900 });
    await page.setCookie({ name: h.cookie.split('=')[0], value: h.cookie.slice(h.cookie.indexOf('=') + 1), domain: 'localhost', path: '/' });
    await page.goto(APP + '/#/');
    await page.waitForFunction(() => location.hash === '#/welcome' && document.querySelector('.onb-grid'));
    // The picker shows at once; the starter project is made behind it and step 1 ticks when it's ready.
    await page.waitForFunction(() => document.querySelector('.onb-progress li.done'), { timeout: 15000 });
    assert.match(await page.$eval('.page-head .eyebrow', (x) => x.textContent), /Step 2 of 4/, 'the heading follows the progress bar');
    const names = await page.$$eval('.onb-agent strong', (x) => x.map((e) => e.textContent));
    assert.deepEqual(names.slice(0, 3), ['ChatGPT', 'Claude', 'Claude Code']);
    assert.ok(names.includes('Instinct'));
    // Logos load from the app origin (no CSP change).
    await page.waitForFunction(() => [...document.querySelectorAll('img.onb-logo')].every((i) => i.complete && i.naturalWidth > 0));
    await page.screenshot({ path: 'tmp/test-evidence/onboarding-picker.png', fullPage: true });
    assert.equal(sql(`SELECT COUNT(*) AS n FROM onboarding WHERE principal_id = '${id}' AND welcome_artifact_id IS NOT NULL`)[0].n, 1, 'the starter project and welcome document were made');

    await page.click('a.onb-agent[href="#/welcome/instinct"]');
    await page.waitForFunction(() => /Connect Instinct/.test(document.body.textContent));
    const msg = await page.$eval('.onb-copy-text', (x) => x.textContent);
    assert.equal(msg, `Connect to Agent Library at ${API}/agent-connect.`);
    assert.equal(await page.$eval('.onb-copy button', (b) => b.getAttribute('aria-label')), 'Copy message for Instinct', 'copy labels read as a phrase');
    await page.screenshot({ path: 'tmp/test-evidence/onboarding-instinct.png', fullPage: true });

    // The agent connects (an API key stands in): the page notices by itself and moves to "Try it".
    const pid = sql(`SELECT welcome_project_id AS p FROM onboarding WHERE principal_id = '${id}'`)[0].p;
    const k = await keyFor(h, pid, 'Synthetic Instinct');
    await page.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 15000 });
    assert.equal(await page.$eval('.onb-copy button', (b) => b.getAttribute('aria-label')), 'Copy prompt');
    await agentHttp(API, k)('POST', `/v1/projects/${pid}/files`, { title: 'Hello from Instinct', body: '# Hello\n', change_note: 'First save' });
    await page.waitForFunction(() => /It worked/.test(document.body.textContent), { timeout: 15000 });
    assert.ok((await page.evaluate(() => document.body.textContent)).includes('Hello from Instinct'));
    await page.screenshot({ path: 'tmp/test-evidence/onboarding-saved.png', fullPage: true });

    // Home shows the setup card (one step left) and no longer redirects.
    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForSelector('.onb-home');
    assert.match(await page.$eval('.onb-home', (x) => x.textContent), /3 of 4/);
    await page.setViewport({ width: 390, height: 844, isMobile: true });
    await page.screenshot({ path: 'tmp/test-evidence/onboarding-home-mobile.png', fullPage: true });
  } finally { await browser.close(); }
});
