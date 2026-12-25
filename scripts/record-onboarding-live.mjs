// Records the onboarding paths on a live installation (staging) at human speed, with real sign-up: the person creates
// an account with email + password, confirms it from the real confirmation email, and signs in on the real pages.
// The agent side is real too: Claude and ChatGPT go through the real OAuth consent page and MCP tools (the only stand-in
// is the agent's own app window after the redirect back), Instinct uses the JavaScript-off /agent-connect forms and the
// HTTP API. Emailed links are handed to this script in a file (LINK_FILE) by whoever reads the inbox.
//
//   APP=https://app.example.test MCP=https://mcp.example.test EMAIL_PREFIX=me+onbv PASSWORD_FILE=... node scripts/record-onboarding-live.mjs [path...]
//
// Writes JPEG frames + an ffconcat file per path to tmp/onb-video/<path>/. Not part of the test suite.
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const puppeteer = require(`${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`);
const APP = process.env.APP, MCP = process.env.MCP, PREFIX = process.env.EMAIL_PREFIX, DOMAIN = process.env.EMAIL_DOMAIN ?? "gmail.com";
const PASSWORD = readFileSync(process.env.PASSWORD_FILE, "utf8").trim();
const LINK_FILE = process.env.LINK_FILE ?? "/tmp/onbv-link.txt", WANT_FILE = LINK_FILE + ".want";
if (!APP || !MCP || !PREFIX || PASSWORD.length < 12) throw new Error("set APP, MCP, EMAIL_PREFIX and PASSWORD_FILE (12+ chars)");
const OUT = join(ROOT, "tmp", "onb-video");
const W = 1280, H = 800;
const only = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest("base64url");

/** Ask the inbox reader for the next emailed link (writes WANT_FILE with what's expected; waits for LINK_FILE). */
async function emailedLink(what, after) {
  rmSync(LINK_FILE, { force: true });
  writeFileSync(WANT_FILE, JSON.stringify({ what, after }));
  console.log("WAITING_FOR_LINK", what);
  for (let i = 0; i < 600 && !existsSync(LINK_FILE); i++) await sleep(500);
  rmSync(WANT_FILE, { force: true });
  if (!existsSync(LINK_FILE)) throw new Error("no link for " + what);
  const l = readFileSync(LINK_FILE, "utf8").trim(); rmSync(LINK_FILE, { force: true });
  return l;
}

// ---------- recorder (CDP screencast; one timeline across pages) ----------
class Recorder {
  constructor(name) { this.dir = join(OUT, name); rmSync(this.dir, { recursive: true, force: true }); mkdirSync(this.dir, { recursive: true }); this.n = 0; this.frames = []; this.cdp = null; this.paused = false; }
  async attach(page) {
    await this.detach();
    this.cdp = await page.createCDPSession();
    this.cdp.on("Page.screencastFrame", async (f) => {
      if (!this.paused) {
        const file = `f${String(++this.n).padStart(5, "0")}.jpg`;
        writeFileSync(join(this.dir, file), Buffer.from(f.data, "base64"));
        this.frames.push({ file, t: Date.now() });
      }
      try { await this.cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }); } catch {}
    });
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    await page.bringToFront();
    await page.mouse.move(W / 2 + Math.random(), H / 2);
  }
  async detach() { if (this.cdp) { try { await this.cdp.send("Page.stopScreencast"); await this.cdp.detach(); } catch {} this.cdp = null; } }
  // Time spent waiting for email is cut from the video (a caption says the email arrived).
  pause() { this.paused = true; this.pausedAt = Date.now(); }
  resume() { if (this.paused) { const gap = Date.now() - this.pausedAt; this.frames.forEach((f) => { f.t += gap; }); this.paused = false; } }
  async end() {
    await sleep(1200); await this.detach();
    const end = Date.now();
    const lines = this.frames.map((f, i) => `file '${f.file}'\nduration ${Math.max(0.001, ((this.frames[i + 1]?.t ?? end) - f.t) / 1000).toFixed(3)}`);
    writeFileSync(join(this.dir, "frames.txt"), "ffconcat version 1.0\n" + lines.join("\n") + `\nfile '${this.frames.at(-1).file}'\n`);
    console.log(`recorded ${this.dir}: ${this.frames.length} frames`);
  }
}

// ---------- cursor + caption overlay (DOM only, works under the app's CSP) ----------
const OVERLAY = () => {
  const mk = () => {
    if (document.getElementById("__rec_cursor") || !document.body) return;
    const c = document.createElement("div"); c.id = "__rec_cursor";
    Object.assign(c.style, { position: "fixed", left: "0px", top: "0px", width: "22px", height: "22px", borderRadius: "50%", background: "rgba(37,99,235,.35)", border: "2px solid #2563eb", zIndex: 2147483647, pointerEvents: "none", transform: "translate(-50%,-50%)", transition: "width .12s,height .12s" });
    const cap = document.createElement("div"); cap.id = "__rec_caption";
    Object.assign(cap.style, { position: "fixed", left: "50%", bottom: "22px", transform: "translateX(-50%)", maxWidth: "860px", padding: "10px 18px", borderRadius: "10px", background: "rgba(17,17,20,.9)", color: "#fff", font: "600 16px/1.45 Inter,system-ui,sans-serif", zIndex: 2147483646, pointerEvents: "none", textAlign: "center", display: "none", boxShadow: "0 6px 24px rgba(0,0,0,.25)" });
    document.body.append(c, cap);
    addEventListener("mousemove", (e) => { c.style.left = e.clientX + "px"; c.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { c.style.width = c.style.height = "14px"; }, true);
    addEventListener("mouseup", () => { c.style.width = c.style.height = "22px"; }, true);
    try { const t = sessionStorage.getItem("__rec_caption_text"); if (t) { cap.textContent = t; cap.style.display = "block"; } } catch {}
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mk); else mk();
  new MutationObserver(mk).observe(document.documentElement, { childList: true, subtree: true });
};
async function newPage(ctx, { js = true } = {}) {
  const p = await ctx.newPage();
  await p.setViewport({ width: W, height: H });
  await p.evaluateOnNewDocument(OVERLAY);
  if (!js) await p.setJavaScriptEnabled(false);
  return p;
}
async function caption(page, text, hold = 0) {
  const js = await page.evaluate(() => true).catch(() => false);
  const expr = `(${OVERLAY.toString()})(); try{${text ? `sessionStorage.setItem("__rec_caption_text", ${JSON.stringify(text)})` : `sessionStorage.removeItem("__rec_caption_text")`}}catch(e){}; (function(){var c=document.getElementById("__rec_caption"); if(c){c.textContent=${JSON.stringify(text || "")}; c.style.display=${JSON.stringify(text ? "block" : "none")};}})()`;
  if (js) await page.evaluate(expr).catch(() => {});
  else { const s = await page.target().createCDPSession(); await s.send("Runtime.evaluate", { expression: expr }).catch(() => {}); await s.detach(); }
  if (hold) await sleep(hold);
}
async function moveTo(page, sel) {
  const el = typeof sel === "string" ? await page.waitForSelector(sel, { visible: true, timeout: 30000 }) : sel;
  await el.evaluate((e) => e.scrollIntoView({ block: "center", behavior: "instant" }));
  await sleep(250);
  const b = await el.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 28 });
  await sleep(350);
  return el;
}
async function click(page, sel) { await moveTo(page, sel); await page.mouse.down(); await sleep(90); await page.mouse.up(); await sleep(500); }
async function typeIn(page, sel, text) { await click(page, sel); await page.keyboard.type(text, { delay: 45 }); await sleep(300); }
async function scrollSlowly(page, px) { for (let i = 0; i < Math.abs(px) / 20; i++) { await page.mouse.wheel({ deltaY: Math.sign(px) * 20 }); await sleep(30); } await sleep(400); }

// ---------- the person: real sign-up and sign-in ----------
async function signUp(page, rec, email) {
  await page.goto(`${APP}/#/signup`);
  await page.waitForSelector("#signin-pw-email");
  await caption(page, "A new person opens Agent Library and creates an account", 2200);
  await typeIn(page, "#signin-pw-email", email);
  await typeIn(page, "#signin-pw", PASSWORD);
  const after = Date.now();
  await click(page, "form.signin-password button[type=submit]");
  await page.waitForSelector("#cx-codebox", { timeout: 30000 });
  await caption(page, "This tab waits: Agent Library emails a link (real email)", 2600);
  rec.pause();
  const link = await emailedLink("confirm " + email, after);
  rec.resume();
  // They open the email's link: it opens in a new tab of the same browser (as a mail app would).
  const mailTab = await newPage(page.browserContext());
  await rec.attach(mailTab);
  await mailTab.goto(link, { waitUntil: "domcontentloaded" }).catch(() => {});
  await mailTab.waitForFunction(() => /other tab is continuing/.test(document.body.innerText), { timeout: 30000 });
  await caption(mailTab, "The link confirms the address. This tab closes itself; the first one carries on", 2600);
  await mailTab.close().catch(() => {});
  await rec.attach(page);
  await page.waitForFunction(() => location.hostname.startsWith("agentlibrary") && location.pathname === "/", { timeout: 30000 });
  await caption(page, "Back in the first tab: it noticed and signed them in by itself", 0);
}
async function signInOnConsent(page, rec, email) {
  // The connect page's own sign-in: email + password (the Password mode is the default).
  await page.waitForSelector("#cx-email, #cx-pw-email", { timeout: 30000 });
  await caption(page, "Agent Library's connect page: they sign in", 1500);
  const em = (await page.$("#cx-email")) ? "#cx-email" : "#cx-pw-email";
  await typeIn(page, em, email);
  await typeIn(page, "#cx-pw", PASSWORD);
  await click(page, "form.email-signin button.primary, form.cx-signin button.primary");
}
async function signInApp(page, rec, email) {
  await page.waitForSelector(".card.signin", { timeout: 30000 });
  if (await page.$(".signin-modes button")) await click(page, ".signin-modes button:nth-child(1)");
  await typeIn(page, "#signin-email", email);
  await typeIn(page, "#signin-pw", PASSWORD);
  await click(page, "form.signin-password button[type=submit]");
}

// ---------- agent side ----------
async function oauthConnect(page, { name, callback, onSignIn, onConsent }) {
  const reg = await (await fetch(`${MCP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [callback], token_endpoint_auth_method: "none" }) })).json();
  if (!reg.client_id) throw new Error("register " + JSON.stringify(reg));
  const v = b64u(randomBytes(48));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: callback, scope: "agentlib:read agentlib:write", state: "s" + randomBytes(4).toString("hex"), resource: `${MCP}/mcp`, code_challenge: s256(v), code_challenge_method: "S256" });
  let code = null;
  await page.setRequestInterception(true);
  const handler = (r) => {
    if (r.isInterceptResolutionHandled()) return;
    if (r.url().startsWith(callback)) {
      code = new URL(r.url()).searchParams.get("code");
      return r.respond({ status: 200, contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset="utf-8"><title>${name}</title><body style="font:18px system-ui;display:grid;place-items:center;height:90vh;background:#fafafa;margin:0"><div style="text-align:center"><div style="font-size:42px">✓</div><h2 style="margin:6px 0">Connected to Agent Library</h2><p style="color:#555">Back in ${name}. (This page stands in for ${name}'s own window.)</p></div></body>` });
    }
    r.continue();
  };
  page.on("request", handler);
  await page.goto(`${MCP}/authorize?${q}`);
  // The connect page checks with the app host for a session first (a redirect, a one-step refresh, and back).
  await page.waitForFunction(() => location.pathname === "/authorize/resume" || /Choose what/.test(document.body?.innerText ?? ""), { timeout: 30000, polling: 200 }).catch(() => {});
  await sleep(1200);
  await onSignIn(page);
  await page.waitForFunction(() => /Choose what/.test(document.body.innerText), { timeout: 60000 });
  await onConsent(page);
  for (let i = 0; i < 100 && !code; i++) await sleep(100);
  page.off("request", handler);   // interception stays on for this tab (it's closed next); turning it off can hang
  if (!code) throw new Error("no OAuth code for " + name);
  const t = await (await fetch(`${MCP}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callback, client_id: reg.client_id, code_verifier: v, resource: `${MCP}/mcp` }) })).json();
  if (!t.access_token) throw new Error("token " + JSON.stringify(t));
  return t.access_token;
}
let rpcId = 0;
async function mcp(token, method, params) {
  const r = await (await fetch(`${MCP}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) })).text();
  const j = JSON.parse(r.startsWith("{") ? r : r.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (j.error || j.result?.isError) throw new Error(method + " " + JSON.stringify(j.error ?? j.result));
  return j.result;
}
const tool = async (token, name, args) => (await mcp(token, "tools/call", { name, arguments: args })).structuredContent;
async function agentSave(token, title, body) {
  const ps = (await tool(token, "list_projects", {})).projects;
  const p = ps.find((x) => x.can_write) ?? ps[0];
  await tool(token, "create_markdown", { project_id: p.id, title, body, change_note: "First save", idempotency_key: "rec-" + randomBytes(6).toString("hex") });
}
async function pickAccess(page, value) {
  const radio = await page.$(`input[name^="access:"][value="${value}"]`);
  if (radio) { const label = (await radio.evaluateHandle((i) => i.closest("label"))).asElement(); await click(page, label); return; }
  const fresh = await page.$(`input[name="new_access"][value="${value}"]`);
  if (fresh) { const label = (await fresh.evaluateHandle((i) => i.closest("label"))).asElement(); await click(page, label); }
}

const stamp = new Date().toISOString().slice(5, 16).replace(/[-:T]/g, "");
const paths = {
  async "1-direct-claude"(browser) {
    const email = process.env.CLAUDE_EMAIL ?? `${PREFIX}-claude@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    const rec = new Recorder("1-direct-claude"); await rec.attach(page);
    await signUp(page, rec, email);
    await page.waitForFunction(() => location.hash.startsWith("#/welcome") && document.querySelector(".onb-grid img"), { timeout: 30000 });
    await sleep(800);
    await caption(page, "New sign-ups land in guided setup: a numbered sequence. Agent Artifacts and a welcome checklist are ready", 4000);
    await moveTo(page, 'a.onb-agent[href="#/welcome/codex"]'); await sleep(400);
    await caption(page, "They pick the agent they use most: Claude", 1200);
    await click(page, 'a.onb-agent[href="#/welcome/claude"]');
    await page.waitForFunction(() => /Connect Claude/.test(document.body.textContent));
    await caption(page, "Steps for Claude. The page waits for the connection by itself", 3500);
    await moveTo(page, ".onb-steps li"); await sleep(1500);
    await caption(page, "In Claude they add Agent Library; Claude opens Agent Library's real connect page", 2500);
    const tab = await newPage(ctx);
    await rec.attach(tab);
    const token = await oauthConnect(tab, { name: "Claude", callback: "https://claude.ai/api/mcp/auth_callback",
      onSignIn: async (p) => {
        // Already signed in to the app in this browser: the connect page checks once and skips its sign-in.
        if (await p.$("#cx-pw-email, #cx-email")) throw new Error("connect page asked to sign in again");
        await caption(p, "Already signed in to Agent Library, so the connect page skips signing in", 2400);
      },
      onConsent: async (p) => {
        await caption(p, "They give Claude Read & edit on Agent Artifacts and connect", 2200);
        await pickAccess(p, "write"); await sleep(600);
        await click(p, 'button[name="decision"][value="approve"].primary');
      } });
    await tool(token, "list_projects", {}); // Claude contacts the server after consent.
    await sleep(1800);
    await tab.close();
    await rec.attach(page);
    await page.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 30000 });
    await caption(page, "Back in Agent Library, setup noticed the connection: step 3 of 4", 3200);
    await caption(page, "They ask Claude to save something. (Claude's instructions also suggest offering a first save.)", 2500);
    await agentSave(token, "Hello from Claude", "# Hello from Claude\n\nSaved by Claude through Agent Library.\n");
    await page.waitForFunction(() => /It worked/.test(document.body.textContent), { timeout: 30000 });
    await caption(page, "The first save shows up with the agent's name on it", 3200);
    await click(page, ".onb-card button.secondary");
    await page.waitForFunction(() => /Add another agent/.test(document.querySelector("h1")?.textContent || ""));
    await caption(page, "Last step: add another agent, so they can build on each other's work", 3200);
    await click(page, ".onb-foot button");
    await page.waitForFunction(() => /Welcome to Agent Library/.test(document.body.textContent), { timeout: 30000 });
    await sleep(800);
    await caption(page, "Finish opens the welcome document: its checklist ticked itself off", 3500);
    await scrollSlowly(page, 300); await sleep(1500);
    await caption(page, "");
    await rec.end(); await ctx.close();
  },

  async "2-direct-instinct"(browser) {
    const email = process.env.INSTINCT_EMAIL ?? `${PREFIX}-instinct@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    const rec = new Recorder("2-direct-instinct"); await rec.attach(page);
    await signUp(page, rec, email);
    await page.waitForFunction(() => location.hash.startsWith("#/welcome") && document.querySelector(".onb-grid img"), { timeout: 30000 });
    await caption(page, "Guided setup. This person uses Instinct, which has no MCP settings", 2500);
    await click(page, 'a.onb-agent[href="#/welcome/instinct"]');
    await page.waitForFunction(() => /Connect Instinct/.test(document.body.textContent));
    await caption(page, "Instinct connects itself: they just send it this message", 2800);
    await click(page, ".onb-copy button"); await sleep(1200);
    // Instinct's own browser (only Instinct sees these pages): JavaScript off, filling the plain form.
    const actx = await browser.createBrowserContext();
    const agent = await newPage(actx, { js: false });
    await rec.attach(agent);
    await agent.goto(`${MCP}/agent-connect`);
    await caption(agent, "Only Instinct sees this page: it registers itself in its own browser", 2500);
    await typeIn(agent, "#ac1-name", "Instinct");
    await click(agent, "#ac1-submit");
    await agent.waitForSelector("#ac1-code");
    await caption(agent, "Instinct gets a key (inactive until approved), a code and a link, which it texts the person", 3800);
    const approve = await agent.$eval("#ac1-approve", (x) => x.getAttribute("href"));
    const key = await agent.$eval("#ac1-key", (x) => x.textContent.trim());
    const tab = await newPage(ctx);
    await rec.attach(tab);
    await tab.goto(approve);
    await tab.waitForSelector("button.cx-yes", { timeout: 30000 });
    await caption(tab, "The person opens the link: one question, does the code match?", 3200);
    await click(tab, "button.cx-yes");
    await tab.waitForFunction(() => !document.querySelector(".cx-step2").hidden);
    await caption(tab, "Recognized. Their one project is already selected with Read & edit", 3000);
    await click(tab, "button.cx-go");
    await tab.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 30000 });
    await caption(tab, "Instinct is connected", 2200);
    await tab.close();
    await rec.attach(page);
    await page.waitForFunction(() => /is connected/.test(document.querySelector("h1")?.textContent || ""), { timeout: 30000 });
    await caption(page, "Setup moved on by itself", 2200);
    const pid = (await (await fetch(`${MCP}/v1/projects`, { headers: { authorization: `Bearer ${key}` } })).json()).projects[0].id;
    await caption(page, "They ask Instinct to save a note…", 1800);
    const r = await fetch(`${MCP}/v1/projects/${pid}/files`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": "rec-" + randomBytes(5).toString("hex") }, body: JSON.stringify({ title: "Hello from Instinct", body: "# Hello from Instinct\n\nSaved over the HTTP API.\n", change_note: "First save" }) });
    if (r.status !== 201) throw new Error("instinct save " + r.status);
    await page.waitForFunction(() => /It worked/.test(document.body.textContent), { timeout: 30000 });
    await caption(page, "…and it arrives", 2000);
    await click(page, ".onb-card a.btn");
    await page.waitForFunction(() => /Hello from Instinct/.test(document.body.textContent), { timeout: 30000 });
    await caption(page, "The document, saved by Instinct", 3000);
    await caption(page, "");
    await rec.end(); await actx.close(); await ctx.close();
  },

  async "3-assistant-chatgpt"(browser) {
    const email = process.env.CHATGPT_EMAIL ?? `${PREFIX}-chatgpt@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const tab = await newPage(ctx);
    const rec = new Recorder("3-assistant-chatgpt"); await rec.attach(tab);
    const token = await oauthConnect(tab, { name: "ChatGPT", callback: "https://chatgpt.com/connector_platform_oauth_redirect",
      onSignIn: async (p) => {
        await caption(p, "Someone without an account adds Agent Library in ChatGPT. ChatGPT opens this page", 3200);
        if (await p.$("form button.primary") && !(await p.$("#cx-email, #cx-pw-email"))) await click(p, "form button.primary");
        await p.waitForSelector(".cx-links button.linkbtn", { timeout: 30000 });
        await caption(p, "No account yet: they type their email, then choose Create an account, right here", 2600);
        await typeIn(p, "form.email-signin #cx-email", email);
        await click(p, ".cx-links button.linkbtn");
        await p.waitForSelector("#cx-email", { timeout: 30000 });
        await caption(p, "Same tab, email carried over: they add a password", 1200);
        await typeIn(p, "#cx-pw", PASSWORD);
        const after = Date.now();
        await click(p, "form.cx-signin button.primary");
        await p.waitForSelector("#cx-codebox", { timeout: 30000 });
        await caption(p, "The page waits for the link in the email (real email)", 2600);
        await p.waitForSelector("#cx-codebox:not([hidden])", { timeout: 10000 });
        await caption(p, "After a moment: a code box, for reading the email on another device", 2200);
        rec.pause();
        const code = await emailedLink("code " + email, after);
        rec.resume();
        await caption(p, "They type the 6-digit code; the last digit sends it", 1500);
        await p.focus("#cx-code");
        await Promise.all([p.waitForNavigation({ timeout: 30000 }).catch(() => {}), p.keyboard.type(code, { delay: 180 })]);
      },
      onConsent: async (p) => {
        await caption(p, "Choose what ChatGPT can use. With no projects yet, the new one is named Agent Artifacts", 3800);
        await moveTo(p, 'input[name="new_title"]'); await sleep(700);
        await pickAccess(p, "write"); await sleep(600);
        await click(p, 'button[name="decision"][value="approve"].primary');
      } });
    await sleep(1800);
    await caption(tab, "Connected. ChatGPT's instructions tell it to offer a first save; here the person accepts", 3000);
    await agentSave(token, "Trip plan", "# Trip plan\n\nDrafted in ChatGPT.\n");
    // The app in a fresh tab (the connect tab keeps request interception on, which the app's offline check notices).
    await tab.close();
    const home = await newPage(ctx);
    await rec.attach(home);
    const tab2 = home;
    await tab2.goto(`${APP}/#/`);
    if (await tab2.waitForSelector(".card.signin", { timeout: 6000 }).catch(() => null)) { await caption(tab2, "Later they open Agent Library and sign in", 1500); await signInApp(tab2, rec, email); }
    await tab2.waitForSelector(".onb-home", { timeout: 30000 });
    await sleep(800);
    await caption(tab2, "No guided setup on this path: Home shows a setup card with what's left (3 of 4)", 3800);
    await click(tab2, ".onb-home a.btn");
    await tab2.waitForFunction(() => /Add another agent/.test(document.querySelector("h1")?.textContent || ""), { timeout: 30000 });
    await caption(tab2, "Its button goes straight to the last step", 3000);
    await caption(tab2, "");
    await rec.end(); await ctx.close();
  },
  // Round 4 (UI fixes only): app sign-up's wait page, the link tab closing itself, guided setup's waiting row and the
  // approval page's Yes / No.
  async "4a-signup-link-and-approve"(browser) {
    const email = process.env.R4A_EMAIL ?? `${PREFIX}-r4a@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    const rec = new Recorder("4a-signup-link-and-approve"); await rec.attach(page);
    await page.goto(`${APP}/#/signup`);
    await page.waitForSelector("#signin-pw-email");
    await caption(page, "Creating an account in the app", 1500);
    await typeIn(page, "#signin-pw-email", email);
    await typeIn(page, "#signin-pw", PASSWORD);
    const after = Date.now();
    await click(page, "form.signin-password button[type=submit]");
    await page.waitForSelector("#cx-codebox", { timeout: 30000 });
    await caption(page, "Check your email: just \"open the link in this browser\"", 2200);
    await page.waitForSelector("#cx-codebox:not([hidden])", { timeout: 10000 });
    await caption(page, "After 3 seconds the code boxes fade in, for an email opened on another device", 3500);
    await moveTo(page, "#cx-code"); await sleep(800);
    rec.pause();
    const link = await emailedLink("confirm " + email, after);
    rec.resume();
    await caption(page, "They open the email's link in this browser…", 1200);
    const mailTab = await newPage(ctx);
    await rec.attach(mailTab);
    await mailTab.goto(link, { waitUntil: "domcontentloaded" }).catch(() => {});
    await mailTab.waitForFunction(() => /other tab is continuing/.test(document.body.innerText), { timeout: 30000 });
    await caption(mailTab, "The link's tab: confirmed, centered button, and it closes itself", 0);
    for (let i = 0; i < 40 && !mailTab.isClosed(); i++) await sleep(100);
    console.log("link tab closed itself:", mailTab.isClosed());
    if (!mailTab.isClosed()) { await sleep(800); await mailTab.close().catch(() => {}); }
    await rec.attach(page);
    await page.waitForFunction(() => location.hash.startsWith("#/welcome") && document.querySelector(".onb-grid img"), { timeout: 30000 });
    await caption(page, "The first tab carried on by itself into guided setup", 2200);
    await click(page, 'a.onb-agent[href="#/welcome/instinct"]');
    await page.waitForFunction(() => /Connect Instinct/.test(document.body.textContent));
    await moveTo(page, ".onb-wait-row");
    await caption(page, "\"Check connection\" now sits next to the waiting status", 3200);
    const actx = await browser.createBrowserContext();
    const agent = await newPage(actx, { js: false });
    await agent.goto(`${MCP}/agent-connect`);
    await agent.type("#ac1-name", "Instinct");
    await Promise.all([agent.waitForNavigation(), agent.click("#ac1-submit")]);
    const approve = await agent.$eval("#ac1-approve", (x) => x.getAttribute("href"));
    await actx.close();
    const tab = await newPage(ctx);
    await rec.attach(tab);
    await tab.goto(approve);
    await tab.waitForSelector("button.cx-yes", { timeout: 30000 });
    await moveTo(tab, "button.cx-yes");
    await caption(tab, "Approving an agent: Yes / No are centered under the code", 3200);
    await click(tab, "button.cx-yes");
    await tab.waitForFunction(() => !document.querySelector(".cx-step2").hidden);
    await sleep(1200);
    await click(tab, "button.cx-go");
    await tab.waitForFunction(() => /is connected/.test(document.body.textContent), { timeout: 30000 });
    await caption(tab, "Connected", 1500);
    await caption(tab, "");
    await rec.end(); await ctx.close();
  },
  // Round 4: the connect page's Create an account keeps the typed email; the code boxes advance and send themselves.
  async "4b-connect-signup-code"(browser) {
    const email = process.env.R4B_EMAIL ?? `${PREFIX}-r4b@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const tab = await newPage(ctx);
    const rec = new Recorder("4b-connect-signup-code"); await rec.attach(tab);
    await oauthConnect(tab, { name: "ChatGPT", callback: "https://chatgpt.com/connector_platform_oauth_redirect",
      onSignIn: async (p) => {
        if (await p.$("form button.primary") && !(await p.$("#cx-email, #cx-pw-email"))) await click(p, "form button.primary");
        await p.waitForSelector(".cx-links button.linkbtn", { timeout: 30000 });
        await caption(p, "A new person on the connect page types their email, then chooses Create an account", 2200);
        await typeIn(p, "form.email-signin #cx-email", email);
        await click(p, ".cx-links button.linkbtn");
        await p.waitForSelector("#cx-email", { timeout: 30000 });
        await moveTo(p, "#cx-email");
        await caption(p, "The email came along to the sign-up form", 2400);
        await typeIn(p, "#cx-pw", PASSWORD);
        const after = Date.now();
        await click(p, "form.cx-signin button.primary");
        await p.waitForSelector("#cx-codebox", { timeout: 30000 });
        await caption(p, "They read the email on their phone, so they'll use the code", 1500);
        await p.waitForSelector("#cx-codebox:not([hidden])", { timeout: 10000 });
        await sleep(800);
        rec.pause();
        const code = await emailedLink("code " + email, after);
        rec.resume();
        await caption(p, "Six boxes: each digit moves to the next box, and the last one sends it", 1200);
        await click(p, "#cx-code");
        await Promise.all([p.waitForNavigation({ timeout: 30000 }).catch(() => {}), p.keyboard.type(code, { delay: 350 })]);
      },
      onConsent: async (p) => {
        await caption(p, "Signed up and straight on to choosing what ChatGPT can use", 3000);
        await click(p, 'button[name="decision"][value="approve"].primary');
        await caption(p, "");
      } });
    await rec.end(); await ctx.close();
  },
  // The end of path 3 on its own (the account already exists): open the app later, sign in, see the Home card.
  async "3b-assistant-chatgpt-home"(browser) {
    const email = process.env.CHATGPT_EMAIL ?? `${PREFIX}-chatgpt@${DOMAIN}`;
    const ctx = await browser.createBrowserContext();
    const tab2 = await newPage(ctx);
    const rec = new Recorder("3b-assistant-chatgpt-home"); await rec.attach(tab2);
    await tab2.goto(`${APP}/#/`);
    await tab2.waitForSelector(".card.signin", { timeout: 30000 });
    await caption(tab2, "Later they open Agent Library and sign in", 1500);
    await signInApp(tab2, rec, email);
    await tab2.waitForSelector(".onb-home", { timeout: 30000 });
    await sleep(800);
    await caption(tab2, "No guided setup on this path: Home shows a setup card with what's left (3 of 4)", 3800);
    await click(tab2, ".onb-home a.btn");
    await tab2.waitForFunction(() => /Add another agent/.test(document.querySelector("h1")?.textContent || ""), { timeout: 30000 });
    await caption(tab2, "Its button goes straight to the last step", 3000);
    await caption(tab2, "");
    await rec.end(); await ctx.close();
  },
};


const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, protocolTimeout: 120000, args: ["--no-first-run", `--window-size=${W},${H}`] });
let failed = 0;
try {
  for (const [name, run] of Object.entries(paths)) {
    if (only.length && !only.includes(name)) continue;
    try { await run(browser); } catch (e) { failed++; console.error("FAILED", name, e.stack); for (const p of await browser.pages()) await p.screenshot({ path: join(OUT, `${name}-fail-${Math.random().toString(36).slice(2, 6)}.png`) }).catch(() => {}); }
  }
} finally { await browser.close(); }
process.exit(failed ? 1 : 0);
