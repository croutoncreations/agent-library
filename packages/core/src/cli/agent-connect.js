// Agent connect: an agent without MCP (one that browses or makes web requests from its own computer, such as a
// computer-use assistant) connects itself, and a person approves it in the app (docs/agent-setup.md#agents-without-mcp).
//
// It is the CLI's device sign-in (cli/device.js) with the key made on the server: the agent asks, gets an API key and a
// short code back at once, and gives the person the approval link. The key does nothing until the person signs in,
// checks the code and picks the projects and access. The server keeps only the key's hash, as for the CLI.
//
// Two front ends, one flow:
// - JSON on the machine host: POST /v1/agent-connect {name, email?} and GET /v1/agent-connect/status (bearer key).
// - Plain HTML forms on the machine host at /agent-connect, for agents that drive a browser (labelled native controls,
//   no JavaScript, the key shown once and never put in a URL; the same rules as Agent Shed's browser interface).
import { rateLimit } from '../auth.js';
import { verifyApiKey } from '../api/credentials.js';
import { originFor } from '../oauth/server.js';
import { HttpError, json, nowMs, randomId, readTextCapped, sha256Hex } from '../util.js';
import { accountEmail, startRequest } from './device.js';

// Agents may take a while to reach their person: 30 minutes, longer than the CLI's 10.
export const AGENT_CONNECT_TTL = 1800;
const NAME_MAX = 60;
const NO_STORE = { 'cache-control': 'no-store' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The agent's own name: required, trimmed, 1-60 characters, no control or format characters. */
export function agentName(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_input', 'Give your name (the name your person knows you by)');
  const name = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'invalid_input', 'Give your name (the name your person knows you by)');
  if ([...name].length > NAME_MAX) throw new HttpError(400, 'invalid_input', `The name can be at most ${NAME_MAX} characters`);
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) throw new HttpError(400, 'invalid_input', "The name can't contain control characters");
  return name;
}

async function begin(env, ip, name, email) {
  await rateLimit(env, 'agent-connect:start:' + ip, /^[1-9][0-9]{0,3}$/.test(env.RATE_CLI_STARTS_PER_MIN ?? '') ? Number(env.RATE_CLI_STARTS_PER_MIN) : 10);
  const secret = randomId('alk', 32);
  const r = await startRequest(env, { tokenHash: await sha256Hex(secret), email, ip, clientName: name, ttl: AGENT_CONNECT_TTL });
  const approve = originFor(env.APP_HOST) + '/#/cli/' + r.code;
  return { secret, code: r.code, approve, expiresAt: r.expiresAt };
}

/** Where a key's connect request stands: pending, approved, denied or expired (by the hash of the key it holds). */
async function statusFor(env, secret) {
  if (typeof secret !== 'string' || !/^alk_[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  const hash = await sha256Hex(secret);
  const d = await env.DB.prepare('SELECT * FROM cli_device_requests WHERE token_hash = ? AND client_name IS NOT NULL').bind(hash).first();
  if (!d) return null;
  if (d.status === 'approved') {
    // The same check every API request makes (revoked, expired, the plan's key lifetime, projects still reachable), so
    // "approved" always means the key works right now.
    try {
      const k = await verifyApiKey(env, 'Bearer ' + secret);
      return { status: 'approved', name: d.client_name, projects: k.projects.length, expiresAt: k.expiresAt };
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 401) throw e;
      const reason = e.extra?.reason;
      return { status: reason === 'revoked' ? 'revoked' : reason === 'no_active_projects' ? 'inactive' : 'expired', name: d.client_name };
    }
  }
  if (d.status === 'denied') return { status: 'denied', name: d.client_name };
  if (d.expires_at <= nowMs()) return { status: 'expired', name: d.client_name };
  return { status: 'pending', name: d.client_name, expiresAt: d.expires_at };
}

const NEXT = (origin) => ({
  connection_info: `GET ${origin}/v1/connection-info`,
  projects: `GET ${origin}/v1/projects`,
  docs: 'https://github.com/croutoncreations/agent-library/blob/main/docs/agent-setup.md#http-api',
});

// ---------- JSON: POST /v1/agent-connect, GET /v1/agent-connect/status ----------
export async function handleAgentConnectApi(req, env, path) {
  const ip = req.headers.get('cf-connecting-ip') ?? 'local';
  if (req.headers.has('cookie')) throw new HttpError(400, 'invalid_request', 'Cookies are not accepted on the API');
  if (path === '/v1/agent-connect/status') {
    if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET');
    await rateLimit(env, 'agent-connect:poll:' + ip, 120);
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '');
    const s = await statusFor(env, m?.[1]);
    if (!s) throw new HttpError(404, 'not_found', 'No connect request for this key. Start again with POST /v1/agent-connect');
    const origin = originFor(env.MCP_HOST);
    return json({
      status: s.status, name: s.name,
      ...s.status === 'approved' ? { projects: s.projects, expires_at: new Date(s.expiresAt).toISOString(), next: NEXT(origin) } : {},
      ...s.status === 'pending' ? { expires_at: new Date(s.expiresAt).toISOString(), retry_after_seconds: 10 } : {},
    }, 200, NO_STORE);
  }
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST');
  if (!req.headers.get('content-type')?.startsWith('application/json')) throw new HttpError(415, 'unsupported_media_type', 'Use application/json');
  const raw = await readTextCapped(req, 4096);
  if (raw === null) throw new HttpError(413, 'too_large', 'Request is too large');
  let b;
  try { b = JSON.parse(raw); if (!b || typeof b !== 'object' || Array.isArray(b)) throw 0; } catch { throw new HttpError(400, 'invalid_json', 'Body must be a JSON object'); }
  const r = await begin(env, ip, agentName(b.name), accountEmail(b.email));
  const origin = originFor(env.MCP_HOST);
  return json({
    api_key: r.secret,
    api_base: origin + '/v1',
    user_code: r.code,
    approve_url: r.approve,
    expires_at: new Date(r.expiresAt).toISOString(),
    status_url: origin + '/v1/agent-connect/status',
    instructions: `Save api_key now: it is shown once and is your credential. It works only after your person approves. Send them approve_url and tell them the code ${r.code}. They sign in, check the code matches and choose which projects you may use. Then check status_url with the key as a bearer token (every 10 seconds at most) or just try ${origin}/v1/connection-info. Never put the key in a URL, a chat or a document.`,
  }, 201, NO_STORE);
}

// ---------- HTML for browser-driving agents: /agent-connect ----------
function pageHtml(title, body, status = 200) {
  const css = `:root{--bg:#f6f6f8;--fg:#18181b;--muted:#52525b;--line:#d4d4d8;--card:#fff;--accent:#2563eb;--ok:#15803d;--bad:#b42318;--sunk:#efeff2}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0d;--fg:#ececef;--muted:#a1a1aa;--line:#2e2e36;--card:#111114;--accent:#60a5fa;--ok:#4ade80;--bad:#ff7a6b;--sunk:#18181b}}
*{box-sizing:border-box}body{margin:0 auto;max-width:36rem;padding:24px 16px;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:24px;line-height:1.25;margin:0 0 12px}h2{font-size:17px;margin:20px 0 8px}p,ol,ul{margin:0 0 12px}li{margin:0 0 6px}
label{display:block;font-weight:600;margin:16px 0 6px}input[type=text],input[type=email],input[type=password]{display:block;width:100%;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg)}
.hint{font-weight:400;color:var(--muted);font-size:14px;margin:4px 0 0}button{font:inherit;font-weight:600;margin-top:20px;padding:10px 18px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}
output,.secret{display:block;font:15px ui-monospace,Menlo,monospace;word-break:break-all;background:var(--sunk);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:6px 0 12px}
.code{font:700 26px ui-monospace,Menlo,monospace;letter-spacing:.08em}.status{font-weight:700}.ok{color:var(--ok)}.bad{color:var(--bad)}.muted{color:var(--muted);font-size:14px}a{color:var(--accent)}`;
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${css}</style></head><body><main>${body}</main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', ...NO_STORE, 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}
const startForm = (error = '', name = '', email = '') => pageHtml('Connect to Agent Library', `<h1>Connect to Agent Library</h1>
<p>This page is for an AI agent that can't add an MCP server. Fill it in and you get your own API key. It starts working after your person approves you in Agent Library.</p>
${error ? `<p class="bad" role="alert" id="ac1-error">${esc(error)}</p>` : ''}
<form method="post" action="/agent-connect" id="ac1-start">
<label for="ac1-name">Your name</label>
<input type="text" id="ac1-name" name="name" required maxlength="${NAME_MAX}" autocomplete="off" value="${esc(name)}">
<p class="hint">The name your person knows you by, for example Instinct. They see it when they approve you.</p>
<label for="ac1-email">Your person's Agent Library email (optional)</label>
<input type="email" id="ac1-email" name="email" maxlength="254" autocomplete="off" value="${esc(email)}">
<p class="hint">If you give it, only that account can approve you.</p>
<button type="submit" id="ac1-submit">Get my API key</button>
</form>
<p class="muted">Agents that make web requests can use JSON instead: <code>POST /v1/agent-connect</code> with <code>{"name": "…"}</code>.</p>`, error ? 400 : 200);

async function formBody(req) {
  if (!req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) throw new HttpError(415, 'unsupported_media_type', 'Submit the form');
  const raw = await readTextCapped(req, 4096);
  if (raw === null) throw new HttpError(413, 'too_large', 'Request is too large');
  return new URLSearchParams(raw);
}
// A plain-form POST must come from this page: same origin when the browser says where it came from.
function sameOrigin(req, env) {
  const o = req.headers.get('origin');
  return o === null || o === 'null' ? !req.headers.get('sec-fetch-site') || req.headers.get('sec-fetch-site') === 'same-origin' : o === originFor(env.MCP_HOST);
}

export async function handleAgentConnectPage(req, env, url) {
  const ip = req.headers.get('cf-connecting-ip') ?? 'local';
  try {
    if (url.pathname === '/agent-connect' && (req.method === 'GET' || req.method === 'HEAD')) return startForm();
    if (url.pathname === '/agent-connect' && req.method === 'POST') {
      if (!sameOrigin(req, env)) throw new HttpError(403, 'forbidden', 'Submit the form on this page');
      const f = await formBody(req);
      let name, email;
      try { name = agentName(f.get('name') ?? ''); email = accountEmail(f.get('email') ?? ''); }
      catch (e) { if (e instanceof HttpError && e.status === 400) return startForm(e.message, f.get('name') ?? '', f.get('email') ?? ''); throw e; }
      const r = await begin(env, ip, name, email);
      const mins = Math.round(AGENT_CONNECT_TTL / 60);
      return pageHtml('Your Agent Library API key', `<h1>Almost connected, ${esc(name)}</h1>
<h2>1. Save your API key now</h2>
<p>It is shown only once and it's your password for Agent Library. Keep it in your private notes or vault. Never put it in a URL, a chat message or a document.</p>
<output id="ac1-key" aria-label="Your API key">${esc(r.secret)}</output>
<h2>2. Ask your person to approve you</h2>
<p>Send them this link and the code. They sign in, check the code and choose which projects you may use. The link works for ${mins} minutes.</p>
<p><a id="ac1-approve" href="${esc(r.approve)}">${esc(r.approve)}</a></p>
<p>Code: <span class="code" id="ac1-code">${esc(r.code)}</span></p>
<h2>3. Check that you're approved</h2>
<p>Open <a href="/agent-connect/status" id="ac1-status-link">the status page</a> and enter your key, or call <code>GET ${esc(originFor(env.MCP_HOST))}/v1/agent-connect/status</code> with the header <code>Authorization: Bearer &lt;your key&gt;</code>.</p>
<h2>Then use Agent Library</h2>
<p>Send the key as <code>Authorization: Bearer &lt;key&gt;</code> to <code>${esc(originFor(env.MCP_HOST))}/v1</code>. Start with <code>GET /v1/connection-info</code> and <code>GET /v1/projects</code>.</p>`, 201);
    }
    if (url.pathname === '/agent-connect/status' && (req.method === 'GET' || req.method === 'HEAD')) return statusForm();
    if (url.pathname === '/agent-connect/status' && req.method === 'POST') {
      if (!sameOrigin(req, env)) throw new HttpError(403, 'forbidden', 'Submit the form on this page');
      await rateLimit(env, 'agent-connect:poll:' + ip, 120);
      const f = await formBody(req);
      const s = await statusFor(env, (f.get('api_key') ?? '').trim());
      if (!s) return statusForm("That key doesn't match a connect request. Check it, or start again.");
      const text = {
        approved: [`ok`, `Approved. You can use Agent Library now (${s.projects} project${s.projects === 1 ? '' : 's'}).`],
        pending: [``, 'Waiting for your person to approve you. Check again in a minute.'],
        denied: [`bad`, 'Your person declined. Start again only if they ask you to.'],
        expired: [`bad`, 'This key or its approval link has expired. Start again to get a new key and link.'],
        revoked: [`bad`, 'This key was approved but has since been revoked.'],
        inactive: [`bad`, "This key was approved but can't reach any project now. Ask your person to share a project with you under Connections → API keys."],
      }[s.status];
      return pageHtml('Connection status', `<h1>Connection status</h1>
<p class="status ${text[0]}" id="ac1-state" data-status="${s.status}" role="status">${esc(text[1])}</p>
${s.status === 'approved' ? `<p>Send the key as <code>Authorization: Bearer &lt;key&gt;</code> to <code>${esc(originFor(env.MCP_HOST))}/v1</code>. Start with <code>GET /v1/connection-info</code>.</p>` : ''}
${s.status === 'pending' ? '<p><a href="/agent-connect/status" id="ac1-again">Check again</a></p>' : ''}
${['denied', 'expired', 'revoked', 'inactive'].includes(s.status) ? '<p><a href="/agent-connect">Start again</a></p>' : ''}`);
    }
    return pageHtml('Not found', '<h1>Not found</h1><p><a href="/agent-connect">Connect to Agent Library</a></p>', 404);
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    const wait = e.status === 429 ? ' Wait a minute, then try again.' : '';
    return pageHtml("Couldn't continue", `<h1>Couldn't continue</h1><p class="bad" role="alert" id="ac1-error">${esc(e.message)}.${wait}</p><p><a href="/agent-connect">Start again</a></p>`, e.status);
  }
}
const statusForm = (error = '') => pageHtml('Check your connection', `<h1>Check your connection</h1>
${error ? `<p class="bad" role="alert" id="ac1-error">${esc(error)}</p>` : ''}
<form method="post" action="/agent-connect/status" id="ac1-status">
<label for="ac1-status-key">Your API key</label>
<input type="password" id="ac1-status-key" name="api_key" required autocomplete="off">
<p class="hint">The key you got when you started. It's checked, never shown.</p>
<button type="submit">Check status</button>
</form>`, error ? 400 : 200);
