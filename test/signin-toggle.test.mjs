// Email sign-in as one form when an installation offers both email + password and email links: one email field, one
// human check (Turnstile) and a Password / "Email me a link" switch, on the consent page (oauth/server.js cxStart, no
// script) and on the app's sign-in card (web/app.js.txt emailSignInForm). Each mode posts where it did before
// (step=password / step=signin on the consent page; /auth/password / /auth/signin in the app), and an installation
// with one email method shows no switch. Real local runtime with a synthetic identity adapter
// (test/fixtures/signin-methods-worker.js), a loopback stand-in for Turnstile's siteverify (Cloudflare's published test
// secret, local dev only) and real Chrome with Cloudflare's widget script replaced by a stand-in. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { startServer, ROOT } from "./helpers.mjs";
import { SERVER_PORTS, AUX_PORTS } from "./ports.mjs";
import { browser as cookieBrowser, consentGet } from "./fixtures/app-connect-harness.mjs";
import { loadWorker } from "./load-worker.mjs";
import { buildWorker } from "../scripts/build.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const PORT = SERVER_PORTS["signin-toggle"], VERIFY_PORT = AUX_PORTS.signinToggleVerify;
const APP = `http://localhost:${PORT}`, MCP = `http://127.0.0.1:${PORT}`;
const EV = join(ROOT, "tmp", "test-evidence");
const SITE_KEY = "0x4AAAAAAAsyntheticKey";
// Synthetic account known to the fixture's upstream.
const EMAIL = "ada@example.test", PASSWORD = "synthetic-pass-phrase-1";
// The token the Turnstile stand-ins hand out; the siteverify stand-in accepts only it.
const HUMAN = "synthetic-human-token";
const VIEW = { desktop: { width: 1280, height: 900 }, wide: { width: 1440, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } };
// Replaces https://challenges.cloudflare.com/turnstile/v0/api.js in Chrome: renders a visible box and the hidden
// cf-turnstile-response field, for explicit (app) and implicit (.cf-turnstile on the consent page) rendering. The box
// is shaped like the real flexible widget: 65px tall, full width, inline (an iframe), so it sits on a text line the way
// the real one does.
const TURNSTILE_STUB = `(function () {
  function put(el) {
    el.dataset.stubRenders = String(Number(el.dataset.stubRenders || 0) + 1);
    var box = document.createElement("div"); box.textContent = "Human check (test stand-in)";
    box.style.cssText = "height:65px;width:100%;box-sizing:border-box;border:1px solid #8888;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font:13px system-ui;vertical-align:baseline";
    var i = document.createElement("input"); i.type = "hidden"; i.name = "cf-turnstile-response"; i.value = ${JSON.stringify(HUMAN)};
    el.append(box, i);
  }
  window.turnstile = { render: function (el) { put(el); return "w1"; } };
  document.querySelectorAll(".cf-turnstile").forEach(put);
})();`;
const b64u = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => createHash("sha256").update(v).digest("base64url");
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const count = (html, re) => (html.match(re) ?? []).length;
let s, verify, chrome;

before(async () => {
  mkdirSync(EV, { recursive: true });
  verify = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const ok = new URLSearchParams(body).get("response") === HUMAN;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { success: true, hostname: "example.com" } : { success: false, "error-codes": ["invalid-input-response"] }));
  }).listen(VERIFY_PORT, "127.0.0.1");
  const worker = join(ROOT, "tmp", "test-worker-signin-toggle", "index.js");
  await buildWorker({ entry: join(ROOT, "test/fixtures/signin-methods-worker.js"), outfile: worker });
  s = await startServer("signin-toggle", PORT, { worker, readyBase: APP, vars: {
    MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`,
    // Cloudflare's published "always passes" test secret: accepted only with LOCAL_DEV_LOGIN and a test hostname.
    TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA", TURNSTILE_VERIFY_URL: `http://127.0.0.1:${VERIFY_PORT}/siteverify`,
    RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000", OAUTH_RATE_MULTIPLIER: "100" } });
  if (haveChrome) chrome = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await chrome?.close(); await s?.stop(); verify?.close(); });

/** A fresh reader authorization request: the consent page URL. */
async function authorizeUrl() {
  const redirect = "http://127.0.0.1:5998/cb";
  const reg = await (await fetch(`${MCP}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Synthetic Agent", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) })).json();
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, scope: "agentlib:read", state: "s" + randomBytes(4).toString("hex"),
    resource: `${MCP}/mcp`, code_challenge: s256(b64u(randomBytes(32))), code_challenge_method: "S256" });
  return `${MCP}/authorize?${q}`;
}
async function consentPage() {
  const b = cookieBrowser();
  const r = await consentGet(b, await authorizeUrl());
  const html = await r.text();
  assert.equal(r.status, 200, html.slice(0, 300));
  return { b, html, handle: html.match(/name="handle" value="([^"]+)"/)[1] };
}

test("cxStart: both email methods share one form, one email field and one Turnstile widget; one method has no switch", async () => {
  const W = await loadWorker({ "oauth/server.js": ["cxStart"] });
  const pw = { id: "password", label: "Sign in", password: true, signup: true, reset: true }, em = { id: "email", label: "Email me a sign-in link", email: true };
  const google = { id: "google", label: "Continue with Google" };
  const both = W.cxStart("h1", [google, pw, em], SITE_KEY, false, "https://app.example.test");
  assert.equal(count(both, /name="email"/g), 1, "one email field");
  assert.equal(count(both, /class="cf-turnstile"/g), 1, "one human check");
  assert.equal(count(both, /name="password"/g), 1);
  assert.match(both, /<input type="radio" name="step" value="password" checked>/, "password mode is the default");
  assert.match(both, /<input type="radio" name="step" value="signin">/);
  assert.equal(count(both, /name="choice" value="email"/g), 1, "link mode sends the email choice");
  assert.equal(count(both, /class="or"/g), 1, "one separator, after the provider button");
  const form = both.match(/<form[^>]*class="email-signin"[\s\S]*?<\/form>/)[0];
  // Enter submits with the first button: the sign-in one. "Create an account" comes after it (it submits the same
  // form to /authorize/signup so the email typed carries over).
  assert.match(form.match(/<button[^>]*>/)[0], /class="primary"/, "Enter lands on the sign-in button");
  assert.equal(count(form, /<button/g), 2);
  assert.match(form, /formaction="\/authorize\/signup"[\s\S]*#\/reset-password/, "Create an account (same tab) and Forgot password? links");
  assert.doesNotMatch(form, /name="password"[^>]*required/, "the password can't be required: it is hidden in link mode");
  // Either order in choices() gives one combined form.
  assert.equal(count(W.cxStart("h1", [em, pw], SITE_KEY), /name="email"/g), 1);
  for (const one of [[pw], [em], [google, em]]) {
    const html = W.cxStart("h1", one, SITE_KEY, false, "https://app.example.test");
    assert.doesNotMatch(html, /name="step" value="password" checked|class="seg modes"|email-signin/, `no switch for ${one.map((c) => c.id)}`);
    assert.equal(count(html, /name="email"/g), 1);
    assert.equal(count(html, /class="cf-turnstile"/g), 1);
  }
  assert.match(W.cxStart("h1", [pw], SITE_KEY), /name="step" value="password"/, "password alone still posts step=password");
});

test("consent page: the combined form posts step=password with the email choice, step=signin sends the link", async () => {
  const { b, html, handle } = await consentPage();
  assert.equal(count(html, /name="email"/g), 1);
  assert.equal(count(html, /class="cf-turnstile"/g), 1);
  const post = (fields) => b.go(`${MCP}/authorize`, form({ handle, decision: "approve", choice: "email", ...fields }));
  // Empty password (the field isn't required, so this is reachable): a clear message, not a crash.
  let r = await post({ step: "password", email: EMAIL, password: "", "cf-turnstile-response": HUMAN });
  assert.equal(r.status, 400); assert.match(await r.text(), /Enter your password/);
  r = await post({ step: "password", email: EMAIL, password: PASSWORD });
  assert.equal(r.status, 400, "the human check still applies to passwords"); assert.match(await r.text(), /Complete the human check/);
  r = await post({ step: "password", email: EMAIL, password: "wrong-" + PASSWORD, "cf-turnstile-response": HUMAN });
  assert.equal(r.status, 401); assert.match(await r.text(), /don(&#39;|')t match an account/);
  r = await post({ step: "signin", email: EMAIL });
  assert.equal(r.status, 400, "the link needs the human check too"); assert.match(await r.text(), /Complete the human check/);
  // Link mode: the magic link is sent (the fixture logs it) and the page says to check email.
  const sent = () => count(readFileSync(s.logPath, "utf8"), /synthetic_link_sent/g);
  const before = sent();
  r = await post({ step: "signin", email: EMAIL, password: "", "cf-turnstile-response": HUMAN });
  assert.equal(r.status, 302); assert.equal(r.headers.get("location"), `${MCP}/auth/check-email`);
  for (let i = 0; i < 50 && sent() === before; i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(sent(), before + 1);
  // Password mode on a fresh consent: signed in, on to choosing projects.
  const c2 = await consentPage();
  r = await c2.b.go(`${MCP}/authorize`, form({ handle: c2.handle, decision: "approve", choice: "email", step: "password", email: EMAIL, password: PASSWORD, "cf-turnstile-response": HUMAN }));
  const page = await r.text();
  assert.equal(r.status, 200, page.slice(0, 300)); assert.match(page, /Choose what Synthetic Agent can use/); assert.match(page, /Signed in as ada@example\.test/);
});

/** A page with Cloudflare's widget script answered by the stand-in (and, optionally, /auth/methods rewritten). */
async function chromePage(view, { methods, holdWidget = false, blockWidget = false } = {}) {
  const ctx = await chrome.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport(VIEW[view]);
  // Screenshots are dark unless a step asks for light (shotLight), whatever the host's own setting.
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  // holdWidget: the widget script is answered only when the test calls releaseWidget(), so the loading state can be
  // measured before the widget renders (the consent page's deferred script then holds its load event: goto with
  // waitUntil "domcontentloaded"). blockWidget: the script fails to load, as when Cloudflare is unreachable.
  let releaseWidget = () => {};
  const held = holdWidget ? new Promise((res) => { releaseWidget = res; }) : null;
  page.on("request", async (req) => {
    const u = new URL(req.url());
    if (u.origin === "https://challenges.cloudflare.com") {
      if (blockWidget) return req.abort();
      if (held) await held;
      return req.respond({ status: 200, contentType: "application/javascript", body: TURNSTILE_STUB });
    }
    if (methods && u.pathname === "/auth/methods") return req.respond({ status: 200, contentType: "application/json", headers: { "cache-control": "no-store" }, body: JSON.stringify(methods) });
    return req.continue();
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) errors.push(m.text()); });
  return { page, errors, releaseWidget: () => releaseWidget(), close: () => ctx.close() };
}
const visible = (page, sel) => page.$$eval(sel, (els) => els.filter((e) => e.offsetParent !== null || getComputedStyle(e).position === "fixed").length);
const shot = (page, name) => page.screenshot({ path: join(EV, `signin-toggle-${name}.png`), fullPage: true });
/** The same state in the light theme (both surfaces follow prefers-color-scheme), then back to dark. */
async function shotLight(page, name) {
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await new Promise((res) => setTimeout(res, 400)); // colour transitions (.15s) settle first
  await shot(page, `${name}-light`);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await new Promise((res) => setTimeout(res, 400));
}

test("Chrome, consent page: one widget, the switch shows each mode's fields, and each mode submits to its step", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  for (const view of ["desktop", "mobile"]) {
    const { page, errors, close } = await chromePage(view);
    await page.goto(await authorizeUrl());
    await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
    assert.equal(await page.$$eval(".cf-turnstile", (els) => els.map((e) => e.dataset.stubRenders).join()), "1", "one widget, rendered once");
    assert.equal(await page.$$eval("input[name=email]", (els) => els.length), 1);
    // Password mode (default): password, Sign in, account links.
    assert.equal(await visible(page, "#cx-pw"), 1);
    assert.equal(await page.$eval("form.email-signin button.primary", (b) => b.innerText.trim()), "Sign in");
    assert.equal(await visible(page, "form.email-signin a[href^='/authorize/signup']"), 1);
    await page.type("#cx-email", EMAIL);
    await shot(page, `consent-password-${view}`);
    if (view === "mobile") await shotLight(page, `consent-password-${view}`);
    // Link mode: no password, "Email me a sign-in link"; the typed email stays.
    await page.click("form.email-signin .modes label:nth-child(2)");
    assert.equal(await visible(page, "#cx-pw"), 0);
    assert.equal(await visible(page, "form.email-signin a[href^='/authorize/signup']"), 0);
    assert.equal(await page.$eval("form.email-signin button.primary", (b) => b.innerText.trim()), "Email me a sign-in link");
    assert.equal(await page.$eval("#cx-email", (e) => e.value), EMAIL);
    await shot(page, `consent-link-${view}`);
    if (view === "desktop") {
      // Enter in the email field submits link mode: a link is sent.
      await page.focus("#cx-email");
      await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
      assert.equal(new URL(page.url()).pathname, "/auth/check-email");
      // Back to password mode on a fresh consent page, then sign in.
      await page.goto(await authorizeUrl());
      await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
      await page.click("form.email-signin .modes label:nth-child(2)");
      await page.click("form.email-signin .modes label:nth-child(1)");
      assert.equal(await visible(page, "#cx-pw"), 1);
      await page.type("#cx-email", EMAIL); await page.type("#cx-pw", PASSWORD);
      await Promise.all([page.waitForNavigation(), page.click("form.email-signin button.primary")]);
      assert.match(await page.content(), /Choose what Synthetic Agent can use/);
    }
    assert.deepEqual(errors, []);
    await close();
  }
});

test("Chrome, app sign-in card: one form with a Password / Email me a link switch; each mode posts to its endpoint", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  for (const view of ["desktop", "mobile"]) {
    const { page, errors, close } = await chromePage(view);
    await page.goto(APP + "/");
    await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
    assert.equal(await page.$$eval(".signin-human", (els) => els.map((e) => e.dataset.stubRenders).join()), "1", "one widget, rendered once");
    assert.equal(await page.$$eval("input[type=email]", (els) => els.length), 1);
    assert.equal(await page.$$eval("form", (els) => els.length), 1);
    const pressed = () => page.$$eval(".signin-modes button", (bs) => bs.map((b) => b.textContent + "=" + b.getAttribute("aria-pressed")));
    assert.deepEqual(await pressed(), ["Password=true", "Email me a link=false"]);
    assert.equal(await page.$eval("form.signin-email", (f) => f.getAttribute("action")), "/auth/password");
    assert.equal(await visible(page, "#signin-pw"), 1);
    assert.equal(await visible(page, ".signin-pw-links a"), 1, "Forgot password? sits with the password field");
    assert.equal(await visible(page, ".signin-foot a[href='#/signup']"), 1, "Create an account is in the footer");
    assert.equal(await page.$eval("form.signin-email button[type=submit]", (b) => b.textContent), "Sign in");
    await page.type("#signin-email", EMAIL);
    await shot(page, `app-password-${view}`);
    if (view === "desktop") await shotLight(page, `app-password-${view}`);
    await page.click(".signin-modes button:nth-child(2)");
    assert.deepEqual(await pressed(), ["Password=false", "Email me a link=true"]);
    assert.equal(await page.$eval("form.signin-email", (f) => f.getAttribute("action")), "/auth/signin");
    assert.equal(await visible(page, "#signin-pw"), 0);
    assert.equal(await visible(page, ".signin-pw-links a"), 0);
    assert.equal(await visible(page, ".signin-foot a[href='#/signup']"), 1, "Create an account stays reachable in link mode");
    assert.equal(await page.$eval("form.signin-email button[type=submit]", (b) => b.textContent), "Email me a sign-in link");
    assert.equal(await page.$eval("#signin-email", (e) => e.value), EMAIL, "the email typed stays");
    // What link mode submits: the email choice, never the password or the password form's mode.
    assert.deepEqual(await page.$eval("form.signin-email", (f) => [...new FormData(f).keys()].sort()), ["cf-turnstile-response", "choice", "email", "next"]);
    await shot(page, `app-link-${view}`);
    if (view === "desktop") {
      await Promise.all([page.waitForNavigation(), page.click("form.signin-email button[type=submit]")]);
      assert.equal(new URL(page.url()).pathname, "/auth/check-email");
      await page.goto(APP + "/");
      await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
      await page.click(".signin-modes button:nth-child(2)");
      await page.click(".signin-modes button:nth-child(1)");
      assert.deepEqual(await page.$eval("form.signin-email", (f) => [...new FormData(f).keys()].sort()), ["cf-turnstile-response", "email", "mode", "next", "password"]);
      await page.type("#signin-email", EMAIL); await page.type("#signin-pw", PASSWORD);
      await Promise.all([page.waitForNavigation(), page.click("form.signin-email button[type=submit]")]);
      await page.waitForFunction(() => !document.body.classList.contains("signed-out"), { timeout: 10000 });
      assert.equal(await page.evaluate(async () => (await (await fetch("/api/me")).json()).principal.kind), "human", "signed in with the password");
    }
    assert.deepEqual(errors, []);
    await close();
  }
});

test("Chrome, app sign-in card: with one email method there is no switch", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 60000 }, async () => {
  const real = await (await fetch(`${APP}/auth/methods`)).json();
  for (const keep of ["password", "email"]) {
    const { page, errors, close } = await chromePage("desktop", { methods: { ...real, choices: real.choices.filter((c) => c.id === keep) } });
    await page.goto(APP + "/");
    await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
    assert.equal(await page.$$eval(".signin-modes", (els) => els.length), 0, `no switch with only ${keep}`);
    assert.equal(await page.$$eval("input[type=email]", (els) => els.length), 1);
    assert.equal(await page.$$eval(".signin-human", (els) => els.length), 1);
    assert.equal(await page.$eval("form.signin-email", (f) => f.getAttribute("action")), keep === "password" ? "/auth/password" : "/auth/signin");
    assert.equal(await page.$$eval("input[type=password]", (els) => els.length), keep === "password" ? 1 : 0);
    await shot(page, `app-only-${keep}-desktop`);
    assert.deepEqual(errors, []);
    await close();
  }
});

test("Chrome, app sign-up page: offers the installation's providers above the email form, and none when it has none", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 60000 }, async () => {
  const real = await (await fetch(`${APP}/auth/methods`)).json();
  const withProviders = { ...real, choices: [{ id: "google", label: "Continue with Google" }, { id: "github", label: "Continue with GitHub" }, ...real.choices] };
  for (const view of ["desktop", "mobile"]) {
    const { page, errors, close } = await chromePage(view, { methods: withProviders });
    await page.goto(APP + "/#/signup");
    await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
    assert.equal(await page.$eval("h1", (e) => e.textContent), "Create your account");
    // Provider buttons first, in the installation's order, each a plain link to /auth/signin with no next.
    // Each link carries the visit's sign-up source (here only the first route: no campaign tags or referrer).
    const src = "&src=" + encodeURIComponent(JSON.stringify({ landing: "#/signup" }));
    assert.deepEqual(await page.$$eval(".signin-body > a.signin-choice", (as) => as.map((a) => [a.textContent, a.getAttribute("href")])),
      [["Continue with Google", "/auth/signin?choice=google" + src], ["Continue with GitHub", "/auth/signin?choice=github" + src]]);
    assert.equal(await page.$$eval(".signin-body > *", (els) => els.map((e) => e.className).join("|")),
      "btn secondary signin-choice|btn secondary signin-choice|signin-or|row signin-email signin-password|small muted signin-email-note");
    // The email form is unchanged: sign-up mode with the password minimum; the confirmation note is about it.
    assert.equal(await page.$eval("form.signin-email input[name=mode]", (e) => e.value), "signup");
    assert.equal(await page.$eval("#signin-pw", (e) => e.getAttribute("minlength")), "12");
    assert.equal(await page.$eval("form.signin-email button[type=submit]", (b) => b.textContent), "Create account");
    assert.equal(await page.$eval(".signin-email-note", (e) => e.textContent), "We'll email you a link to confirm your address.");
    assert.doesNotMatch(await page.$eval(".signin-sub", (e) => e.textContent), /email/);
    await shot(page, `app-signup-providers-${view}`);
    if (view === "desktop") await shotLight(page, `app-signup-providers-${view}`);
    // Reset stays a single form: no providers.
    await page.goto(APP + "/#/reset-password");
    await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Reset your password");
    assert.equal(await page.$$eval("a.signin-choice", (as) => as.length), 0);
    assert.deepEqual(errors, []);
    await close();
  }
  // An installation with no providers: the page is as before.
  const { page, errors, close } = await chromePage("desktop");
  await page.goto(APP + "/#/signup");
  await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
  assert.equal(await page.$$eval("a.signin-choice, .signin-or", (els) => els.length), 0);
  assert.equal(await page.$eval(".signin-sub", (e) => e.textContent), "We'll email you a link to confirm your address.");
  assert.equal(await page.$$eval(".signin-body > *", (els) => els.length), 1);
  await shot(page, "app-signup-only-password-desktop");
  assert.deepEqual(errors, []);
  await close();
});

/** Card height, human-check box height and the footer link's top, after the card's entrance animations settle
 *  (infinite ones, such as the consent page's pulse, never do and don't move layout). */
const settled = () => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().endTime === Infinity);
async function layout(page, { card, box, link }) {
  await page.waitForFunction(settled);
  return page.evaluate((card, box, link) => {
    const r = (el) => el.getBoundingClientRect();
    const l = [...document.querySelectorAll(link.sel)].find((a) => a.textContent === link.text);
    return { card: r(document.querySelector(card)).height, box: r(document.querySelector(box)).height, linkTop: r(l).top + scrollY };
  }, card, box, link);
}
const APP_CARD = { card: ".card.signin", box: ".signin-human" };
// Like production: provider buttons above the email form (core #59), which puts the footer near the fold at 1440x900.
const withProviders = async () => {
  const real = await (await fetch(`${APP}/auth/methods`)).json();
  return { ...real, choices: [{ id: "google", label: "Continue with Google" }, { id: "github", label: "Continue with GitHub" }, ...real.choices] };
};

test("Chrome: the human check keeps one height from first render, so nothing below it moves (sign-in, sign-up, couldn't load)", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 120000 }, async () => {
  const methods = await withProviders();
  const pages = [["#/", { sel: ".signin-foot a", text: "Create an account" }], ["#/signup", { sel: ".signin-foot a", text: "Sign in" }]];
  for (const view of ["wide", "mobile"]) for (const [hash, link] of pages) {
    const at = `${hash} ${view}`;
    // Loading: the widget script is held, so the "Checking that you're human…" note is what's showing.
    const { page, errors, releaseWidget, close } = await chromePage(view, { methods, holdWidget: true });
    await page.goto(APP + "/" + hash, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => /Checking that you're human/.test(document.querySelector(".signin-human [role=status]")?.textContent ?? ""));
    const loading = await layout(page, { ...APP_CARD, link });
    assert.equal(loading.box, 65, `${at}: the box is the widget's height while loading`);
    // Rendered: the 65px stand-in, inline like the real widget's iframe.
    releaseWidget();
    await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
    assert.equal(await page.$$eval(".signin-human [role=status]", (els) => els.length), 0, "the loading note is gone");
    assert.deepEqual(await layout(page, { ...APP_CARD, link }), loading, `${at}: card height and ${link.text} position unchanged after the widget renders`);
    if (hash === "#/" && view === "wide") await shot(page, "human-check-steady-wide");
    assert.deepEqual(errors, []);
    await close();
    // Couldn't load (script blocked): the message replaces the note in the same box, still announced, nothing moves.
    const failed = await chromePage(view, { methods, blockWidget: true });
    await failed.page.goto(APP + "/" + hash);
    await failed.page.waitForFunction(() => document.querySelector(".signin-human [role=alert]")?.textContent.startsWith("The human check couldn't load."));
    assert.deepEqual(await layout(failed.page, { ...APP_CARD, link }), loading, `${at}: the couldn't-load message fits the same box`);
    assert.equal(await failed.page.$eval("form.signin-email button[type=submit]", (b) => b.disabled), false, "submit stays enabled; the server decides");
    if (view === "mobile" && hash === "#/") await shot(failed.page, "human-check-failed-mobile");
    await failed.close();
  }
});

test("Chrome: Create an account is clicked where it was before the widget rendered (no shift under the pointer)", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 60000 }, async () => {
  const { page, errors, releaseWidget, close } = await chromePage("wide", { methods: await withProviders(), holdWidget: true });
  await page.goto(APP + "/#/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => /Checking that you're human/.test(document.querySelector(".signin-human")?.textContent ?? ""));
  // Where an automated scroll-and-click (or a person) aims while the page is still loading.
  const link = await page.waitForSelector("::-p-aria([name=\"Create an account\"][role=\"link\"])");
  await link.scrollIntoView();
  await page.waitForFunction(settled);
  const aim = await link.evaluate((a) => { const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  releaseWidget();
  await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
  await page.mouse.click(aim.x, aim.y);
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Create your account", { timeout: 5000 });
  // And by role, as the brief's automation does.
  await page.goto(APP + "/#/"); await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
  await page.locator("::-p-aria([name=\"Create an account\"][role=\"link\"])").click();
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "Create your account", { timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

test("Chrome, consent page: the human check keeps its height, so the form below it doesn't move", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  for (const view of ["wide", "mobile"]) {
    const { page, errors, releaseWidget, close } = await chromePage(view, { holdWidget: true });
    await page.goto(await authorizeUrl(), { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".cf-turnstile");
    const link = { sel: "form.email-signin a", text: "Create an account" };
    const before = await layout(page, { card: "main", box: ".cf-turnstile", link });
    assert.equal(before.box, 65, `${view}: room for the widget before it renders`);
    releaseWidget();
    await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
    assert.deepEqual(await layout(page, { card: "main", box: ".cf-turnstile", link }), before, `${view}: nothing moves when the widget renders`);
    assert.deepEqual(errors, []);
    await close();
  }
});

/** The newest synthetic sign-up for an address in the server log: { code, link }. */
async function signupMail(email) {
  for (let i = 0; i < 60; i++) {
    const lines = readFileSync(s.logPath, "utf8").split("\n").filter((l) => l.includes(`synthetic_signup ${email} `));
    if (lines.length) { const [, , code, link] = lines.at(-1).trim().split(/\s+/).slice(-4); return { code, link }; }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("no sign-up logged for " + email);
}

/** Starts a sign-up on the consent page (step=signup) in cookie browser b: { b, t, email, handle }. */
async function consentSignup(email) {
  const { b, handle } = await consentPage();
  const r = await b.go(`${MCP}/authorize`, { ...form({ handle, step: "signup", decision: "approve", email, password: "a long synthetic passphrase", "cf-turnstile-response": HUMAN }), headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP } });
  assert.equal(r.status, 302, await r.clone().text().then((x) => x.slice(0, 300)));
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.pathname, "/auth/signup/wait");
  return { b, t: loc.searchParams.get("t"), handle };
}
const codePost = (b, t, code, base = MCP) => b.go(`${base}/auth/signup/code`, { ...form({ t, code }), headers: { "content-type": "application/x-www-form-urlencoded", origin: base } });

test("sign-up link opened in another browser (or by a mail scanner) confirms nothing; the waiting tab still finishes with the code", async () => {
  const email = `scan-${randomBytes(3).toString("hex")}@example.test`;
  const { b, t } = await consentSignup(email);
  const { link, code } = await signupMail(email);
  assert.match(link, /token_hash=/);
  const other = cookieBrowser();
  let r = await other.go(link);
  assert.equal(r.status, 400); assert.match(await r.text(), /Open this link where you signed up/);
  assert.equal((await (await b.go(`${MCP}/auth/signup/status?t=${t}`)).json()).done, false, "not confirmed by the other browser");
  // No password fallback any more.
  r = await b.go(`${MCP}/auth/signup/password`, { ...form({ t, password: "a long synthetic passphrase" }), headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP } });
  assert.notEqual(r.status, 302);
  r = await codePost(b, t, code);
  assert.equal(r.status, 200, "the code finishes on the consent page"); assert.match(await r.text(), /Choose what Synthetic Agent can use/);
  // The code also spent the link.
  assert.equal((await b.go(link)).status, 400);
});

test("confirming hands the upstream the password typed in the waiting browser (link and code)", async () => {
  for (const how of ["link", "code"]) {
    const email = `pw-${how}-${randomBytes(3).toString("hex")}@example.test`;
    const { b, t } = await consentSignup(email);
    const { link, code } = await signupMail(email);
    // No waiting tab polling here: the link's tab finishes itself (redirect to continue).
    if (how === "link") { const l = await b.go(link); assert.equal(l.status, 302); assert.equal((await b.go(l.headers.get("location"))).status, 200); }
    else assert.equal((await codePost(b, t, code)).status, 200);
    // The fixture's upstream stores whatever password confirmation gave it: the consent-page password form now works with it.
    const { b: b2, handle } = await consentPage();
    const r = await b2.go(`${MCP}/authorize`, { ...form({ handle, step: "password", decision: "approve", email, password: "a long synthetic passphrase", "cf-turnstile-response": HUMAN }), headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP } });
    assert.equal(r.status, 200, `${how}`); assert.match(await r.text(), /Choose what Synthetic Agent can use/);
  }
});

test("sign-up: five wrong codes stop it, even for the right code afterwards", async () => {
  const email = `guess-${randomBytes(3).toString("hex")}@example.test`;
  const { b, t } = await consentSignup(email);
  const { code } = await signupMail(email);
  const wrong = code === "111111" ? "222222" : "111111";
  for (let i = 0; i < 4; i++) assert.match(await (await codePost(b, t, wrong)).text(), /didn(&#39;|')t work/);
  const fifth = await codePost(b, t, wrong);
  assert.equal(fifth.status, 400); assert.match(await fifth.text(), /Too many wrong codes/);
  assert.equal((await codePost(b, t, code)).status, 400);
});

test("consent sign-up uses the consent first: an expired or foreign consent creates and emails nothing", async () => {
  const { handle } = await consentPage();
  // Another browser (no consent binding cookie) posting this handle: refused before any account is made.
  const email = `nocookie-${randomBytes(3).toString("hex")}@example.test`;
  const r = await cookieBrowser().go(`${MCP}/authorize`, { ...form({ handle, step: "signup", decision: "approve", email, password: "a long synthetic passphrase", "cf-turnstile-response": HUMAN }), headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP } });
  assert.notEqual(r.status, 302);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(readFileSync(s.logPath, "utf8").includes(`synthetic_signup ${email} `), false, "no sign-up started");
});

test("the sign-up page shows the app's trust facts like the sign-in page", async () => {
  const { b, handle } = await consentPage();
  const html = await (await b.go(`${MCP}/authorize/signup?h=${encodeURIComponent(handle)}`)).text();
  assert.match(html, /Create your account/);
  assert.match(html, /class="chips"|Returns to/);
});

test("Chrome, consent page: create an account in the same tab; the link opened in another tab lets the first continue by itself", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  const { page, errors, close } = await chromePage("desktop");
  try {
    await page.goto(await authorizeUrl());
    await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
    // Not signed in to the app: after the quick check the sign-in options show, in this same tab.
    assert.equal(new URL(page.url()).pathname, "/authorize/resume");
    // The email typed on the sign-in form carries over to Create an account.
    const email = `new-${randomBytes(3).toString("hex")}@example.test`;
    await page.type("form.email-signin #cx-email", email);
    await Promise.all([page.waitForNavigation(), page.click("form.email-signin button.linkbtn")]);
    assert.equal(new URL(page.url()).origin, MCP, "Create an account stays on the connect page's host and tab");
    await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
    assert.equal(await page.$eval("#cx-email", (e) => e.value), email);
    await page.type("#cx-pw", "a long synthetic passphrase");
    await shot(page, "consent-signup");
    await Promise.all([page.waitForNavigation(), page.click("form.cx-signin button.primary")]);
    assert.equal(new URL(page.url()).pathname, "/auth/signup/wait");
    // The code boxes stay hidden for a moment (the link is the usual way), then show.
    assert.equal(await page.$eval("#cx-codebox", (e) => e.hidden), true);
    await shot(page, "consent-signup-wait");
    await page.waitForSelector("#cx-codebox:not([hidden])", { timeout: 6000 });
    assert.equal(await page.$$eval(".cx-digit", (e) => e.length), 6);
    await shot(page, "consent-signup-wait-code");
    // The email's link, opened in another tab of the same browser: it says the other tab carries on and closes itself.
    const { link } = await signupMail(email);
    const other = await page.browserContext().newPage();
    await other.goto(link);
    assert.match(await other.evaluate(() => document.body.innerText), /Your other tab is continuing/);
    await shot(other, "consent-signup-confirmed");
    await other.close();
    // The waiting tab continues on its own to choosing what to share.
    await page.waitForFunction(() => /Choose what Synthetic Agent can use/.test(document.body.innerText), { timeout: 15000 });
    assert.match(await page.evaluate(() => document.body.innerText), new RegExp(`Signed in as ${email.replace(".", "\\.")}`));
    await shot(page, "consent-signup-done");
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test("Chrome, consent page: the emailed code finishes in the waiting tab", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  const { page, errors, close } = await chromePage("mobile");
  try {
    await page.goto(await authorizeUrl());
    await page.waitForSelector("form.email-signin button.linkbtn");
    await Promise.all([page.waitForNavigation(), page.click("form.email-signin button.linkbtn")]);
    await page.waitForSelector(".cf-turnstile input[name=cf-turnstile-response]");
    const email = `code-${randomBytes(3).toString("hex")}@example.test`;
    await page.type("#cx-email", email); await page.type("#cx-pw", "a long synthetic passphrase");
    await Promise.all([page.waitForNavigation(), page.click("form.cx-signin button.primary")]);
    await page.waitForSelector("#cx-codebox:not([hidden])", { timeout: 6000 });
    const { code } = await signupMail(email);
    // Typing moves box to box and the last digit sends the form (no button press).
    await page.focus("#cx-code");
    await Promise.all([page.waitForNavigation(), page.keyboard.type("000000" === code ? "111111" : "000000", { delay: 30 })]);
    assert.match(await page.evaluate(() => document.body.innerText), /didn.t work/);
    assert.equal(await page.$eval("#cx-codebox", (e) => e.hidden), false, "after a wrong code the boxes show straight away");
    await page.focus("#cx-code");
    await Promise.all([page.waitForNavigation(), page.keyboard.type(code, { delay: 30 })]);
    await page.waitForFunction(() => /Choose what Synthetic Agent can use/.test(document.body.innerText), { timeout: 15000 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false, "no sideways scroll on a phone");
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test("Chrome, app: #/signup waits in the same tab and the link continues it to the app", { skip: !haveChrome && "Chrome/puppeteer not installed", timeout: 90000 }, async () => {
  const { page, errors, close } = await chromePage("desktop");
  try {
    await page.goto(APP + "/#/signup");
    await page.waitForSelector(".signin-human input[name=cf-turnstile-response]");
    const email = `app-${randomBytes(3).toString("hex")}@example.test`;
    await page.type("#signin-pw-email", email); await page.type("#signin-pw", "a long synthetic passphrase");
    await Promise.all([page.waitForNavigation(), page.click("form.signin-password button[type=submit]")]);
    assert.equal(new URL(page.url()).pathname, "/auth/signup/wait");
    await shot(page, "app-signup-wait");
    const { link } = await signupMail(email);
    const other = await page.browserContext().newPage();
    await other.goto(link); await other.close();
    await page.waitForFunction(() => location.pathname === "/" && document.querySelector("#nav, nav, main"), { timeout: 15000 });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
