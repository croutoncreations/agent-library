// Records each onboarding path at human speed for review (docs/onboarding.md): a local Worker with a stand-in sign-in
// provider, real Chrome, and the agent side played for real (OAuth + MCP for ChatGPT and Claude, the JavaScript-off
// agent-connect forms and the HTTP API for Instinct). Writes JPEG frames with timestamps to tmp/onb-video/<path>/;
// assemble them into MP4s with ffmpeg afterwards. Synthetic people only. Not part of the test suite.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { generateKeyPairSync, createSign, createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { startServer, ROOT } from "../test/helpers.mjs";
import { SERVER_PORTS, OIDC_OFFSET } from "../test/ports.mjs";
import { buildWorker } from "./build.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const puppeteer = require(`${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`);
const PORT = SERVER_PORTS.onboarding, IDP_PORT = PORT + OIDC_OFFSET;
const APP = `http://localhost:${PORT}`, MCP = `http://127.0.0.1:${PORT}`, IDP = `http://127.0.0.1:${IDP_PORT}`;
const CLIENT = "synthapp", SECRET = "synth-" + randomBytes(10).toString("hex");
const OUT = join(ROOT, "tmp", "onb-video");
const W = 1280, H = 800;
const only = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest("base64url");

// ---------- stand-in OIDC provider (the person's sign-in) ----------
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
let nextPerson = null;
const codes = new Map();
function idToken(claims) {
  const h = b64u(JSON.stringify({ alg: "ES256", kid: "ec1", typ: "JWT" })) + "." + b64u(JSON.stringify(claims));
  return h + "." + createSign("SHA256").update(h).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}
const idp = createServer(async (req, res) => {
  const u = new URL(req.url, IDP);
  const send = (st, b) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (u.pathname === "/jwks") return send(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "ec1", alg: "ES256", use: "sig" }] });
  if (u.pathname === "/authorize") {
    const q = Object.fromEntries(u.searchParams);
    const code = "c" + randomBytes(12).toString("hex");
    codes.set(code, { ...q, who: nextPerson });
    // A visible (brief) provider page, so the video shows where sign-in happens.
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<!doctype html><meta charset="utf-8"><meta name=viewport content="width=device-width"><title>Sign in</title><body style="font:16px system-ui;display:grid;place-items:center;height:90vh;background:#f6f6f8;margin:0">
<div style="background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px 32px;text-align:center;min-width:320px"><div style="color:#71717a;font-size:13px">Your sign-in provider (stand-in)</div>
<h2 style="margin:8px 0 4px">Continue as ${nextPerson?.email}</h2><p style="color:#52525b;margin:0 0 16px">Signing in to Agent Library</p>
<a id="go" href="${q.redirect_uri}?code=${code}&state=${encodeURIComponent(q.state)}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Continue</a></div></body>`);
  }
  if (u.pathname === "/token" && req.method === "POST") {
    let body = ""; for await (const c of req) body += c;
    const p = Object.fromEntries(new URLSearchParams(body));
    const c = codes.get(p.code); codes.delete(p.code);
    if (!c || s256(p.code_verifier ?? "") !== c.code_challenge) return send(400, { error: "invalid_grant" });
    const now = Math.floor(Date.now() / 1000);
    return send(200, { access_token: "synthetic", id_token: idToken({ iss: IDP, aud: CLIENT, iat: now, exp: now + 300, nonce: c.nonce, ...c.who }) });
  }
  send(404, {});
}).listen(IDP_PORT, "127.0.0.1");

// ---------- recorder: CDP screencast frames with timestamps; one continuous timeline across pages ----------
class Recorder {
  constructor(name) { this.dir = join(OUT, name); rmSync(this.dir, { recursive: true, force: true }); mkdirSync(this.dir, { recursive: true }); this.n = 0; this.frames = []; this.cdp = null; }
  async attach(page) {
    await this.detach();
    this.page = page;
    this.cdp = await page.createCDPSession();
    this.cdp.on("Page.screencastFrame", async (f) => {
      const file = `f${String(++this.n).padStart(5, "0")}.jpg`;
      writeFileSync(join(this.dir, file), Buffer.from(f.data, "base64"));
      this.frames.push({ file, t: Date.now() });
      try { await this.cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }); } catch {}
    });
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    await page.bringToFront();
    await page.mouse.move(W / 2 + Math.random(), H / 2);
  }
  async detach() { if (this.cdp) { try { await this.cdp.send("Page.stopScreencast"); await this.cdp.detach(); } catch {} this.cdp = null; } }
  async end() {
    await sleep(1200); await this.detach();
    const end = Date.now();
    const lines = this.frames.map((f, i) => `file '${f.file}'\nduration ${(((this.frames[i + 1]?.t ?? end) - f.t) / 1000).toFixed(3)}`);
    writeFileSync(join(this.dir, "frames.txt"), "ffconcat version 1.0\n" + lines.join("\n") + `\nfile '${this.frames.at(-1).file}'\n`);
    console.log(`recorded ${this.dir}: ${this.frames.length} frames, ${((end - this.frames[0].t) / 1000).toFixed(1)} s`);
  }
}

// ---------- page helpers: a visible cursor and a caption bar (DOM + CSSOM only, so the app's CSP allows them) ----------
const OVERLAY = () => {
  const mk = () => {
    if (document.getElementById("__rec_cursor") || !document.body) return;
    const c = document.createElement("div"); c.id = "__rec_cursor";
    Object.assign(c.style, { position: "fixed", left: "0px", top: "0px", width: "22px", height: "22px", borderRadius: "50%", background: "rgba(37,99,235,.35)", border: "2px solid #2563eb", zIndex: 2147483647, pointerEvents: "none", transform: "translate(-50%,-50%)", transition: "width .12s,height .12s" });
    const cap = document.createElement("div"); cap.id = "__rec_caption";
    Object.assign(cap.style, { position: "fixed", left: "50%", bottom: "22px", transform: "translateX(-50%)", maxWidth: "860px", padding: "10px 18px", borderRadius: "10px", background: "rgba(17,17,20,.88)", color: "#fff", font: "600 16px/1.45 Inter,system-ui,sans-serif", zIndex: 2147483646, pointerEvents: "none", textAlign: "center", display: "none", boxShadow: "0 6px 24px rgba(0,0,0,.25)" });
    document.body.append(c, cap);
    addEventListener("mousemove", (e) => { c.style.left = e.clientX + "px"; c.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { c.style.width = c.style.height = "14px"; }, true);
    addEventListener("mouseup", () => { c.style.width = c.style.height = "22px"; }, true);
    const t = sessionStorage.getItem("__rec_caption_text");
    if (t) { cap.textContent = t; cap.style.display = "block"; }
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mk); else mk();
  new MutationObserver(mk).observe(document.documentElement, { childList: true, subtree: true });
};
async function newPage(ctx, { js = true } = {}) {
  const p = await ctx.newPage();
  await p.setViewport({ width: W, height: H });
  await p.setJavaScriptEnabled(true);
  await p.evaluateOnNewDocument(OVERLAY);
  if (!js) await p.setJavaScriptEnabled(false);
  p.__pos = { x: W / 2, y: H / 2 };
  return p;
}
async function caption(page, text, hold = 0) {
  if (await page.evaluate(() => typeof sessionStorage !== "undefined").catch(() => false)) {
    await page.evaluate((t) => {
      try { t ? sessionStorage.setItem("__rec_caption_text", t) : sessionStorage.removeItem("__rec_caption_text"); } catch {}
      const c = document.getElementById("__rec_caption"); if (!c) return;
      c.textContent = t || ""; c.style.display = t ? "block" : "none";
    }, text).catch(() => {});
  }
  if (hold) await sleep(hold);
}
// JS-off pages (the agent's browser) get the caption through CDP-injected DOM.
async function captionStatic(page, text, hold = 0) {
  const s = await page.target().createCDPSession();
  await s.send("Runtime.evaluate", { expression: `(${OVERLAY.toString()})(); (function(){var c=document.getElementById("__rec_caption"); if(c){c.textContent=${JSON.stringify(text)}; c.style.display=${JSON.stringify(text ? "block" : "none")};}})()` });
  await s.detach();
  if (hold) await sleep(hold);
}
async function moveTo(page, sel, { offset } = {}) {
  const el = typeof sel === "string" ? await page.waitForSelector(sel, { visible: true, timeout: 20000 }) : sel;
  await el.evaluate((e) => e.scrollIntoView({ block: "center", behavior: "instant" }));
  await sleep(250);
  const b = await el.boundingBox();
  const x = b.x + (offset?.x ?? b.width / 2), y = b.y + (offset?.y ?? b.height / 2);
  await page.mouse.move(x, y, { steps: 28 });
  page.__pos = { x, y };
  await sleep(350);
  return el;
}
async function click(page, sel, opts) { await moveTo(page, sel, opts); await page.mouse.down(); await sleep(90); await page.mouse.up(); await sleep(500); }
async function typeIn(page, sel, text) { await click(page, sel); await page.keyboard.type(text, { delay: 55 }); await sleep(400); }
async function labelOf(page, inputSel) { const h = await page.$(inputSel); return (await h.evaluateHandle((i) => i.closest("label") || i)).asElement(); }
async function scrollSlowly(page, px) { for (let i = 0; i < Math.abs(px) / 20; i++) { await page.mouse.wheel({ deltaY: Math.sign(px) * 20 }); await sleep(30); } await sleep(400); }

// ---------- agent side ----------
/** An OAuth client like ChatGPT or Claude: registers, opens the consent page in `page`, captures the callback. */
async function oauthConnect(page, { name, callback, beforeConsent, onConsent }) {
  const reg = await (await fetch(`${MCP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [callback], token_endpoint_auth_method: "none" }) })).json();
  const v = b64u(randomBytes(48));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: callback, scope: "agentlib:read agentlib:write", state: "s" + randomBytes(4).toString("hex"), resource: `${MCP}/mcp`, code_challenge: s256(v), code_challenge_method: "S256" });
  let code = null;
  await page.setRequestInterception(true);
  const handler = (r) => {
    if (r.url().startsWith(callback)) {
      code = new URL(r.url()).searchParams.get("code");
      return r.respond({ status: 200, contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><title>${name}</title><body style="font:18px system-ui;display:grid;place-items:center;height:90vh;background:#fafafa;margin:0"><div style="text-align:center"><div style="font-size:42px">✓</div><h2 style="margin:6px 0">Agent Library connected</h2><p style="color:#555">Back in ${name}. (Stand-in for ${name}'s own page.)</p></div></body>` });
    }
    r.continue();
  };
  page.on("request", handler);
  await page.goto(`${MCP}/authorize?${q}`);
  await sleep(1500);
  if (beforeConsent) await beforeConsent(page);
  await page.waitForFunction(() => /Choose what to share/.test(document.title + document.body.innerText), { timeout: 30000 });
  await onConsent(page);
  for (let i = 0; i < 100 && !code; i++) await sleep(100);
  page.off("request", handler); await page.setRequestInterception(false);
  if (!code) throw new Error("no OAuth code for " + name);
  const t = await (await fetch(`${MCP}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callback, client_id: reg.client_id, code_verifier: v, resource: `${MCP}/mcp` }) })).json();
  if (!t.access_token) throw new Error("token " + JSON.stringify(t));
  return t.access_token;
}
let rpcId = 0;
async function mcp(token, name, args) {
  const r = await (await fetch(`${MCP}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }) })).text();
  const j = JSON.parse(r.startsWith("{") ? r : r.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (j.result?.isError) throw new Error(name + " " + JSON.stringify(j.result));
  return j.result.structuredContent;
}
async function agentSave(token, title, body) {
  const ps = (await mcp(token, "list_projects", {})).projects;
  const p = ps.find((x) => x.can_write) ?? ps[0];
  await mcp(token, "create_markdown", { project_id: p.id, title, body, change_note: "First save", idempotency_key: "rec-" + randomBytes(6).toString("hex") });
}

// ---------- the person ----------
async function signUp(page, who) {
  nextPerson = who;
  await page.goto(`${APP}/#/signup`);
  await page.waitForSelector(".card.signin");
  await caption(page, "A new person opens Agent Library and creates an account", 2200);
  await click(page, ".card.signin a.btn");
  await page.waitForSelector("#go", { timeout: 15000 });
  await caption(page, "They sign in with their provider (a stand-in here)", 1500);
  await click(page, "#go");
}
async function consentSignIn(page) {
  // The connect page's sign-in: one provider button here (self-host OIDC), then the provider page.
  await page.waitForSelector("form.cx-signin button, form button.primary", { timeout: 15000 });
  await sleep(1400);
  await click(page, "form.cx-signin button, form button.primary");
  await page.waitForSelector("#go", { timeout: 15000 });
  await sleep(900);
  await click(page, "#go");
}

const paths = {
  // A1: direct sign-up, guided setup, Claude (directory listing), first save, add another, the welcome document.
  async "1-direct-claude"(browser) {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    const rec = new Recorder("1-direct-claude"); await rec.attach(page);
    await signUp(page, { sub: "u-ada", email: "ada@example.test", email_verified: true });
    await page.waitForFunction(() => location.hash === "#/welcome" && document.querySelector(".onb-grid img"), { timeout: 20000 });
    await sleep(800);
    await caption(page, "New direct sign-ups land in guided setup. Agent Artifacts and a welcome checklist were just created", 3500);
    await moveTo(page, 'a.onb-agent[href="#/welcome/codex"]'); await sleep(500);
    await moveTo(page, 'a.onb-agent[href="#/welcome/instinct"]'); await sleep(500);
    await caption(page, "They pick the agent they use most: Claude", 1200);
    await click(page, 'a.onb-agent[href="#/welcome/claude"]');
    await page.waitForFunction(() => /Connect Claude/.test(document.body.textContent));
    await caption(page, "Steps for Claude, using its connector directory listing. The page waits for the connection", 3500);
    await moveTo(page, ".onb-steps .btn"); await sleep(1200);
    await caption(page, "In Claude they click Connect on the listing; Claude opens Agent Library's connect page", 2500);
    // Claude's connect flow in a new tab, as Claude opens it.
    const tab = await newPage(ctx);
    await rec.attach(tab);
    const token = await oauthConnect(tab, { name: "Claude", callback: "https://claude.ai/api/mcp/auth_callback",
      beforeConsent: async (p) => { await caption(p, "Agent Library's connect page: sign in, then choose what Claude can see", 2200); await consentSignIn(p); },
      onConsent: async (p) => {
        await caption(p, "They give Claude Read & edit on Agent Artifacts", 1600);
        const w = await p.$('input[name^="access:"][value="write"]');
        await click(p, await labelOf(p, 'input[name^="access:"][value="write"]'));
        void w;
        await sleep(600);
        await click(p, 'button[name="decision"][value="approve"].primary');
      } });
    await mcp(token, "list_projects", {}); // Claude contacts the server after consent.
    await sleep(1800);
    await tab.close();
    await rec.attach(page);
    await page.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 20000 });
    await caption(page, "Back in Agent Library, setup noticed the connection by itself", 3000);
    await moveTo(page, ".onb-copy button"); await sleep(600);
    await caption(page, "Now they ask Claude to save something…", 2000);
    await agentSave(token, "Hello from Claude", "# Hello from Claude\n\nThis note was saved by Claude through Agent Library.\n");
    await page.waitForFunction(() => /It worked/.test(document.body.textContent), { timeout: 20000 });
    await caption(page, "…and the first save shows up, with the agent's name on it", 3000);
    await click(page, ".onb-card button.secondary");
    await page.waitForFunction(() => /Add another agent/.test(document.querySelector("h1")?.textContent || ""));
    await caption(page, "Agents share one library, so the next step is adding another", 3000);
    await click(page, ".onb-foot button");
    await page.waitForFunction(() => /Welcome to Agent Library/.test(document.body.textContent), { timeout: 20000 });
    await sleep(800);
    await caption(page, "Finish opens the welcome document: its checklist ticked itself off as they went", 3500);
    await scrollSlowly(page, 300);
    await sleep(2000);
    await page.evaluate(() => { location.hash = "#/"; });
    await page.waitForSelector(".onb-home", { timeout: 20000 });
    await caption(page, "Home keeps a small setup card until the last step (a second agent) is done", 3500);
    await caption(page, "");
    await rec.end(); await ctx.close();
  },

  // A2 + Instinct: direct sign-up, Instinct connects itself through the agent-connect forms, the person approves.
  async "2-direct-instinct"(browser) {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    const rec = new Recorder("2-direct-instinct"); await rec.attach(page);
    await signUp(page, { sub: "u-bo", email: "bo@example.test", email_verified: true });
    await page.waitForFunction(() => location.hash === "#/welcome" && document.querySelector(".onb-grid img"), { timeout: 20000 });
    await caption(page, "Guided setup again. This time they use Instinct, which has no MCP settings", 2500);
    await click(page, 'a.onb-agent[href="#/welcome/instinct"]');
    await page.waitForFunction(() => /Connect Instinct/.test(document.body.textContent));
    await caption(page, "Instinct connects itself: they just send it this message", 2800);
    await click(page, ".onb-copy button");
    await sleep(1500);
    // Instinct's own browser: JavaScript off, filling the plain form.
    const actx = await browser.createBrowserContext();
    const agent = await newPage(actx, { js: false });
    await rec.attach(agent);
    await agent.goto(`${MCP}/agent-connect`);
    await captionStatic(agent, "Instinct opens the link in its browser and registers (this is the agent's view)", 2200);
    await typeIn(agent, "#ac1-name", "Instinct");
    await click(agent, "#ac1-submit");
    await agent.waitForSelector("#ac1-code");
    await captionStatic(agent, "It gets its own key (inactive until approved), a code and an approval link to text the person", 4000);
    const approve = await agent.$eval("#ac1-approve", (x) => x.getAttribute("href"));
    const key = await agent.$eval("#ac1-key", (x) => x.textContent.trim());
    // The person opens the link Instinct texted them.
    const tab = await newPage(ctx);
    await rec.attach(tab);
    await tab.goto(approve);
    await tab.waitForFunction(() => document.querySelector('[aria-label="Code matches the one my agent gave me"]'), { timeout: 20000 });
    await caption(tab, "The person opens the link, checks the code matches, and picks the projects", 3000);
    await click(tab, '[aria-label="Code matches the one my agent gave me"]');
    const sel = await tab.$("select[data-pid]");
    await moveTo(tab, sel); await sel.select("read_write"); await sleep(800);
    await click(tab, 'form button[type="submit"]');
    await tab.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 20000 });
    await caption(tab, "Instinct is connected", 2000);
    await tab.close();
    await rec.attach(page);
    await page.waitForFunction(() => /is connected/.test(document.querySelector("h1")?.textContent || ""), { timeout: 20000 });
    await caption(page, "Setup moves on by itself", 2200);
    const pid = (await (await fetch(`${MCP}/v1/projects`, { headers: { authorization: `Bearer ${key}` } })).json()).projects[0].id;
    await caption(page, "They ask Instinct to save a note…", 1800);
    const r = await fetch(`${MCP}/v1/projects/${pid}/files`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": "rec-" + randomBytes(5).toString("hex") }, body: JSON.stringify({ title: "Hello from Instinct", body: "# Hello from Instinct\n\nSaved over the HTTP API.\n", change_note: "First save" }) });
    if (r.status !== 201) throw new Error("instinct save " + r.status);
    await page.waitForFunction(() => /It worked/.test(document.body.textContent), { timeout: 20000 });
    await caption(page, "…and it arrives", 2000);
    await click(page, ".onb-card a.btn");
    await page.waitForFunction(() => /Hello from Instinct/.test(document.querySelector("h1")?.textContent || document.body.textContent), { timeout: 20000 });
    await caption(page, "The document, saved by Instinct", 3000);
    await caption(page, "");
    await rec.end(); await actx.close(); await ctx.close();
  },

  // B: sign-up while connecting ChatGPT. No guided setup; the consent page suggests Agent Artifacts; Home shows the card.
  async "3-assistant-chatgpt"(browser) {
    const ctx = await browser.createBrowserContext();
    const tab = await newPage(ctx);
    const rec = new Recorder("3-assistant-chatgpt"); await rec.attach(tab);
    nextPerson = { sub: "u-cy", email: "cy@example.test", email_verified: true };
    const token = await oauthConnect(tab, { name: "ChatGPT", callback: "https://chatgpt.com/connector_platform_oauth_redirect",
      beforeConsent: async (p) => { await caption(p, "Someone without an account adds Agent Library in ChatGPT. ChatGPT opens this page", 3000); await consentSignIn(p); },
      onConsent: async (p) => {
        await caption(p, "Their account is created as they sign in. With no projects yet, the new project is named Agent Artifacts", 3800);
        await moveTo(p, 'input[name="new_title"]'); await sleep(800);
        await click(p, await labelOf(p, 'input[name="new_access"][value="write"]'));
        await sleep(600);
        await click(p, 'button[name="decision"][value="approve"].primary');
      } });
    await sleep(1800);
    await caption(tab, "ChatGPT saves its first document…", 1500);
    await agentSave(token, "Trip plan", "# Trip plan\n\nDrafted in ChatGPT.\n");
    await tab.goto(`${APP}/#/`);
    // The app on its own host needs its own sign-in.
    await tab.waitForSelector(".card.signin", { timeout: 20000 }).catch(() => {});
    if (await tab.$(".card.signin")) {
      await caption(tab, "Later they open Agent Library and sign in", 1500);
      await click(tab, ".card.signin a.btn");
      await tab.waitForSelector("#go", { timeout: 15000 }); await sleep(700); await click(tab, "#go");
    }
    await tab.waitForSelector(".onb-home", { timeout: 20000 });
    await sleep(800);
    await caption(tab, "No guided setup for this path: Home shows a setup card with what's left (3 of 4 done)", 3800);
    await click(tab, ".onb-home a.btn");
    await tab.waitForFunction(() => /Add another agent/.test(document.querySelector("h1")?.textContent || ""), { timeout: 20000 });
    await caption(tab, "Its button goes straight to adding another agent", 3000);
    await caption(tab, "");
    await rec.end(); await ctx.close();
  },
};

const worker = join(ROOT, "tmp", "test-worker-onboarding", "index.js");
await buildWorker({ entry: join(ROOT, "test/fixtures/onboarding-worker.js"), outfile: worker });
const s = await startServer("onboarding", PORT, { worker, readyBase: APP, vars: {
  MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`,
  OIDC_ISSUER: IDP, OIDC_CLIENT_ID: CLIENT, OIDC_CLIENT_SECRET: SECRET,
  OIDC_AUTHORIZATION_URL: `${IDP}/authorize`, OIDC_TOKEN_URL: `${IDP}/token`, OIDC_JWKS_URL: `${IDP}/jwks`,
  SIGNUP_ALLOWLIST: "@example.test", RATE_SIGNIN_PER_MIN: "1000", RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000", OAUTH_RATE_MULTIPLIER: "100",
  CONNECTOR_DIRECTORY_LINKS: JSON.stringify({ claude: "https://claude.ai/directory/connectors/agent-library" }) } });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-first-run", `--window-size=${W},${H}`] });
let failed = 0;
try {
  for (const [name, run] of Object.entries(paths)) {
    if (only.length && !only.includes(name)) continue;
    try { await run(browser); } catch (e) { failed++; console.error("FAILED", name, e.stack); for (const p of await browser.pages()) await p.screenshot({ path: join(OUT, `${name}-fail-${Math.random().toString(36).slice(2, 6)}.png`) }).catch(() => {}); }
  }
} finally { await browser.close(); await s.stop(); idp.close(); }
console.log(existsSync(OUT) ? readdirSync(OUT).join(" ") : "no output");
process.exit(failed ? 1 : 0);
