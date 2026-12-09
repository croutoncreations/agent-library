// Production QA pass (2026-12-08) UI findings, in real Chrome against the real local runtime (App Connect harness with a
// stand-in OIDC owner): every Connections tab reachable on a phone, honest upload help, a "Page not found" state for
// unknown in-app addresses, invitation email wording, readable text and 44px touch targets on a phone, and in-page
// confirmations instead of the browser's confirm(). Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);
const skip = !haveChrome && "Chrome not installed";
const DESKTOP = { width: 1440, height: 900 };
const PHONE_390 = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const PHONE_320 = { width: 320, height: 658, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
let h, owner, browser, page, APP, DOC;
const nativeDialogs = [], pageErrors = [];

before(async () => {
  h = await startAppConnectServer({ port: SERVER_PORTS["prod-pass-ui"] });
  APP = h.appUi;
  owner = await h.owner();
  assert.equal((await owner.req("POST", "/api/projects", { id: "ppq", title: "Prod pass" })).status, 201);
  DOC = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Notes", body: "# Notes\n\nalpha\n" })).body.artifact_id;
  if (!haveChrome) return;
  browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  page = await browser.newPage();
  await page.setViewport(DESKTOP);
  page.on("dialog", (d) => { nativeDialogs.push(d.message()); d.dismiss(); });
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  const [cn, cv] = owner.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: APP });
  await page.goto(APP + "/#/"); await page.waitForSelector("#nav a");
});
after(async () => { await browser?.close(); await h?.stop(); });

// Every tab of a tab row is inside the viewport and inside its row's box (nothing clipped or scrolled out of view), and
// the page itself doesn't scroll sideways.
const tabRowFits = (sel) => page.evaluate((s) => {
  const row = document.querySelector(s), r = row.getBoundingClientRect();
  const tabs = [...row.querySelectorAll("a, button")].map((t) => { const b = t.getBoundingClientRect(); return { text: t.textContent, left: b.left, right: b.right, top: b.top }; });
  return {
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
    rowScrolls: row.scrollWidth > row.clientWidth + 1,
    outside: tabs.filter((t) => t.left < Math.max(0, r.left) - 0.5 || t.right > Math.min(innerWidth, r.right) + 0.5).map((t) => t.text),
    rows: new Set(tabs.map((t) => Math.round(t.top))).size, count: tabs.length,
  };
}, sel);

test("Connections tabs: every tab is visible without sideways scrolling at 390 and 320 (opened on the last tab directly); document, project and Settings tab rows unchanged", { skip }, async () => {
  for (const vp of [PHONE_390, PHONE_320]) {
    await page.setViewport(vp);
    for (const hash of ["#/settings/tokens", "#/settings/apps"]) {
      await page.goto(`${APP}/${hash}`);
      await page.waitForSelector('nav.tabs[aria-label="Connection types"] a[aria-current=page]');
      const m = await tabRowFits('nav.tabs[aria-label="Connection types"]');
      assert.equal(m.count, 4);
      assert.deepEqual(m.outside, [], `${vp.width} ${hash}: tabs outside the visible row`);
      assert.equal(m.rowScrolls, false, `${vp.width} ${hash}: the row hides tabs behind a scroll`);
      assert.ok(m.pageOverflow <= 0, `${vp.width} ${hash}: page overflows by ${m.pageOverflow}px`);
    }
    // The other rows: Settings and project tabs are fully visible; the document views keep their selected tab in view
    // and the page doesn't scroll sideways.
    await page.goto(`${APP}/#/settings/account`);
    await page.waitForSelector('nav.tabs[aria-label="Settings sections"] a[aria-current=page]');
    const settings = await tabRowFits('nav.tabs[aria-label="Settings sections"]');
    assert.deepEqual([settings.outside, settings.pageOverflow <= 0], [[], true], `${vp.width} Settings`);
    await page.goto(`${APP}/#/p/ppq`);
    await page.waitForSelector('nav.tabs[aria-label="Project views"] a[aria-current=page]');
    const proj = await tabRowFits('nav.tabs[aria-label="Project views"]');
    assert.deepEqual([proj.outside, proj.pageOverflow <= 0], [[], true], `${vp.width} project tabs`);
    await page.goto(`${APP}/#/p/ppq/a/${DOC}`);
    await page.waitForSelector('[role=tablist][aria-label="Document views"] [aria-selected=true]');
    const doc = await page.evaluate(() => {
      const row = document.querySelector('[role=tablist][aria-label="Document views"]'), r = row.getBoundingClientRect(), b = row.querySelector("[aria-selected=true]").getBoundingClientRect();
      return { selectedInView: b.left >= r.left - 0.5 && b.right <= r.right + 0.5, pageOverflow: Math.max(0, document.documentElement.scrollWidth - innerWidth), wraps: getComputedStyle(row).flexWrap };
    });
    assert.deepEqual(doc, { selectedInView: true, pageOverflow: 0, wraps: "nowrap" }, `${vp.width} document tabs`);
  }
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/settings/tokens`);
  await page.waitForSelector('nav.tabs[aria-label="Connection types"] a[aria-current=page]');
  const wide = await tabRowFits('nav.tabs[aria-label="Connection types"]');
  assert.deepEqual([wide.outside, wide.rows], [[], 1], "one row on a desktop");
});

test("upload help is true: other file types are kept as downloads; the picker doesn't filter them out, and one uploads", { skip }, async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = join(tmpdir(), "al-prod-pass-ui"); mkdirSync(dir, { recursive: true });
  const exe = join(dir, "qa-note.exe"); writeFileSync(exe, "synthetic qa note\n");
  await page.setViewport(DESKTOP);
  // A direct load (as from a link or a reload): the project page is the first view to need the project's workspace,
  // so the size limit must still be fetched once its access is known.
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq`); await page.waitForSelector(".list li");
  await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Upload file").click());
  const input = await page.waitForSelector('input[type=file][aria-label="File to upload"]', { visible: true });
  const help = () => page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest(".card").querySelector("p").textContent);
  // The size limit is the workspace plan's (25 MB by default here), shown once the usage endpoint answers.
  await page.waitForFunction(() => /up to 25 MB\./.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest(".card").querySelector("p").textContent));
  const text = await help();
  assert.match(text, /^Images \(PNG, JPEG, WebP, GIF\), videos \(MP4, WebM\), PDF or other files, up to 25 MB\./);
  assert.match(text, /Other file types are kept as downloads \(not previewed\)\./);
  assert.match(text, /CSV or JSON data files \(UTF-8\), up to 10 MB\./);
  assert.equal(await input.evaluate((i) => i.accept), "", "no type filter on a new upload");
  await input.uploadFile(exe);
  await page.evaluate(() => document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").querySelector("button[type=submit]").click());
  await page.waitForFunction(() => /Uploaded revision 1/.test(document.querySelector('input[type=file][aria-label="File to upload"]').closest("form").nextElementSibling.textContent));
  const list = (await owner.req("GET", "/api/projects/ppq/artifacts")).body.artifacts;
  const up = list.find((a) => a.title === "qa-note.exe");
  assert.ok(up, "uploaded as a document");
  const raw = await owner.req("GET", `/api/projects/ppq/artifacts/${up.id}/content`, undefined, { binary: true });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-type"), "application/octet-stream", "kept as a download");
  assert.match(raw.headers.get("content-disposition") ?? "", /^attachment/, "served as an attachment");
});

test("an unknown in-app address shows 'Page not found' with a link Home; no sidebar item is current; every known route still opens", { skip }, async () => {
  await page.setViewport(DESKTOP);
  for (const hash of ["#/no-such-page", "#/settings/no-such-section", "#/no-such-page/deeper"]) {
    // A fresh load each time, so a hash-only navigation can't be read before the app routes it.
    await page.goto("about:blank"); await page.goto(`${APP}/${hash}`);
    await page.waitForFunction(() => document.querySelector("main .state h3")?.textContent === "Page not found");
    const s = await page.evaluate(() => ({
      text: document.querySelector("main .state").innerText,
      home: document.querySelector("main .state a")?.getAttribute("href"),
      crumb: document.querySelector("#crumbs [aria-current=page]")?.textContent,
      current: [...document.querySelectorAll("#nav a[aria-current]")].map((a) => a.dataset.nav),
      homeList: !!document.querySelector(".home-list"),
    }));
    assert.match(s.text, /There's nothing at this address in your library/, hash);
    assert.equal(s.home, "#/", hash);
    assert.equal(s.crumb, "Page not found", hash);
    assert.deepEqual(s.current, [], `${hash}: no sidebar item is current`);
    assert.equal(s.homeList, false, `${hash}: Home isn't shown`);
  }
  // The link goes Home, which marks Home current again.
  await page.evaluate(() => document.querySelector("main .state a").click());
  await page.waitForFunction(() => document.querySelector("#nav a[aria-current=page]")?.dataset.nav === "home");
  // "#/" and "" are Home; every existing route opens its own page (never "Page not found").
  const routes = [["#/", "Home"], ["", "Home"], ["#/welcome", null], ["#/cli", null], ["#/settings", null], ["#/settings/account", null], ["#/settings/device", null],
    ["#/settings/apps", null], ["#/apps", null], ["#/settings/publishing", null], ["#/settings/tokens", null], ["#/settings/api-keys", null],
    ["#/p/ppq", null], [`#/p/ppq/a/${DOC}`, null], ["#/p/ppq/trash", null], ["#/p/ppq/review", null], ["#/search", null], ["#/projects", null],
    ["#/workspaces", null], ["#/invite/inv_synthetic", null],
    // Signed in, the sign-up and reset-password links and a non-route fragment (the skip link's "#app") show Home; a
    // query string is part of the route's address, not a different route.
    ["#/signup", "Home"], ["#/reset-password", "Home"], ["#app", "Home"], [`#/p/ppq/a/${DOC}?tab=history`, "Notes"]];
  for (const [hash, crumb] of routes) {
    await page.goto("about:blank"); await page.goto(`${APP}/${hash}`); await page.waitForSelector("#nav a");
    await page.waitForFunction(() => document.querySelector("#crumbs [aria-current=page]") && !/Loading|Opening/.test(document.querySelector("#crumbs").textContent));
    const got = await page.evaluate(() => ({ crumb: document.querySelector("#crumbs [aria-current=page]").textContent, notFound: /Page not found/.test(document.querySelector("main").innerText) }));
    assert.equal(got.notFound, false, `${hash || "(empty)"} still opens its page`);
    if (crumb) assert.equal(got.crumb, crumb, hash || "(empty)");
  }
  // The query-string variant opens the document on its History tab.
  await page.waitForFunction(() => document.querySelector('[role=tablist][aria-label="Document views"] [aria-selected=true]')?.textContent.trim() === "History");
});

// A shared workspace (invitations exist only there), created once for the tests that need one.
let WS = null;
async function sharedWorkspace() {
  if (WS) return WS;
  const r = await owner.req("POST", "/api/workspaces", { name: "Prod pass team" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return (WS = r.body.id);
}

test("an invitation that couldn't be emailed says so, naming a per-address daily limit only as a possibility, still as a warning alert", { skip }, async () => {
  const ws = await sharedWorkspace();
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/workspaces/${ws}`);
  await page.waitForSelector("#invite-email");
  // The API reports only email_failed (no reason). This local server has no mail adapter, so answer this one request
  // as the hosted service does when it didn't email the invitation.
  const answer = (r) => {
    if (r.isInterceptResolutionHandled()) return;
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/workspaces/${ws}/invites`) return r.respond({ status: 201, contentType: "application/json",
      body: JSON.stringify({ id: "inv_synthetic", email: "guest@example.test", role: "member", expires_at: new Date(Date.now() + 864e5).toISOString(), accept_url: `${APP}/invite/inv_synthetictoken`, emailed: false, email_failed: true }) });
    r.continue();
  };
  await page.setRequestInterception(true); page.on("request", answer);
  try {
    await page.type("#invite-email", "guest@example.test");
    await page.evaluate(() => document.querySelector("form.invite-form button[type=submit]").click());
    await page.waitForSelector(".callout.warn[role=alert]");
    const text = await page.$eval(".callout.warn[role=alert]", (e) => e.textContent);
    assert.equal(text, "This invitation couldn't be emailed (some services limit how many invitations go to one address per day). Copy the link below and send it yourself.");
    assert.doesNotMatch(await page.evaluate(() => document.querySelector("main").innerText), /We couldn't email/);
  } finally { page.off("request", answer); await page.setRequestInterception(false); }
});

test("phone (390x844, touch): text is at least 12px and the star, checkboxes and breadcrumb links have 44x44 hit areas", { skip }, async () => {
  const key = await owner.req("POST", "/api/api-keys", { label: "Phone check", lifetime_days: 7, projects: [{ project_id: "ppq", access: "read" }] });
  assert.equal(key.status, 201);
  // Revoked however the test ends; checked after the finally (an assert inside it would hide the test's own failure).
  let revoked = null;
  await page.setViewport(PHONE_390);
  const size = (r) => [Math.round(r.width), Math.round(r.height)];
  const big = ([w, hgt]) => w >= 44 && hgt >= 44;
  try {
    // Home: bottom navigation labels and the row's favorite star.
    await page.goto(`${APP}/#/`);
    await page.waitForSelector(".home-list li[data-artifact-id] button.favorite");
    assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true, "touch emulation gives a coarse pointer");
    const home = await page.evaluate(() => ({
      nav: [...document.querySelectorAll("#nav a span")].filter((s) => s.getClientRects().length).map((s) => [s.textContent, parseFloat(getComputedStyle(s).fontSize)]),
      star: document.querySelector(".home-list li[data-artifact-id] button.favorite").getBoundingClientRect().toJSON(),
      overflow: document.documentElement.scrollWidth - innerWidth,
    }));
    assert.ok(home.nav.length >= 4 && home.nav.every(([, px]) => px >= 12), JSON.stringify(home.nav));
    assert.ok(big(size(home.star)), `star ${size(home.star)}`);
    assert.ok(home.overflow <= 0);
    // API keys: the lifetime hint's computed text size (it is shown only when a plan sets a maximum) and every visible checkbox's hit area
    // (the label around it, which toggles it, or the box itself).
    const checkboxes = () => page.evaluate(() => [...document.querySelectorAll("main input[type=checkbox]")].filter((c) => c.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })).map((c) => {
      const r = (c.closest("label") || c).getBoundingClientRect();
      return [(c.closest("label") || c).textContent.trim().slice(0, 40), Math.round(r.width), Math.round(r.height)];
    }));
    await page.goto(`${APP}/#/settings/api-keys`);
    await page.waitForFunction(() => [...document.querySelectorAll(".list li strong")].some((s) => s.textContent === "Phone check"));
    assert.ok(await page.$eval("small.life-hint", (s) => parseFloat(getComputedStyle(s).fontSize)) >= 12, "API key lifetime hint is at least 12px");
    const keyBoxes = await checkboxes();
    assert.ok(keyBoxes.length >= 1 && keyBoxes.every(([, w, hgt]) => w >= 44 && hgt >= 44), JSON.stringify(keyBoxes));
    await page.goto(`${APP}/#/settings/tokens`);
    await page.waitForSelector('nav.tabs a[aria-current=page][href="#/settings/tokens"]');
    await page.waitForFunction(() => document.querySelectorAll("main input[type=checkbox]").length >= 2);
    const tokenBoxes = await checkboxes();
    assert.ok(tokenBoxes.length >= 1 && tokenBoxes.every(([, w, hgt]) => w >= 44 && hgt >= 44), JSON.stringify(tokenBoxes));
    // Breadcrumb links on a document page.
    await page.goto(`${APP}/#/p/ppq/a/${DOC}`);
    await page.waitForFunction(() => document.querySelector("#crumbs a")?.textContent === "Prod pass");
    const crumbs = await page.evaluate(() => [...document.querySelectorAll("#crumbs a")].filter((a) => a.getClientRects().length).map((a) => { const r = a.getBoundingClientRect(); return [a.textContent, Math.round(r.width), Math.round(r.height)]; }));
    assert.ok(crumbs.length >= 1 && crumbs.every(([, w, hgt]) => w >= 44 && hgt >= 44), JSON.stringify(crumbs));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll");
  } finally {
    await page.setViewport(DESKTOP);
    revoked = await owner.req("POST", `/api/api-keys/${key.body.id}/revoke`, {}).catch((e) => ({ status: String(e) }));
  }
  assert.equal(revoked.status, 200, "the phone check's key is revoked");
});

test("touch, 390/600/760 wide: a document 8 folders deep keeps its breadcrumb clear of the account button, the page doesn't scroll sideways, and the document's name shows", { skip }, async () => {
  const folder = Array.from({ length: 8 }, (_, i) => `Level ${i + 1} folder`).join("/");
  const r = await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Deep document", body: "deep", folder });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  try {
    for (const width of [390, 600, 760]) {
      await page.setViewport({ ...PHONE_390, width });
      await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${r.body.artifact_id}`);
      // The folder path is filled in once the folders load.
      await page.waitForFunction(() => document.querySelectorAll("#crumbs a").length >= 9 && document.querySelector("#crumbs a")?.textContent === "Prod pass" && document.querySelector("#crumbs [aria-current=page]")?.textContent === "Deep document");
      const m = await page.evaluate(() => {
        const c = document.getElementById("crumbs"), cr = c.getBoundingClientRect(), acct = document.querySelector(".acct").getBoundingClientRect();
        const cur = c.querySelector("[aria-current=page]").getBoundingClientRect();
        // What of the crumbs' boxes is painted: clipped by the crumbs row when it clips, else the box itself.
        const clips = getComputedStyle(c).overflowX !== "visible";
        const painted = [...c.children].map((e) => e.getBoundingClientRect()).map((b) => clips ? { left: Math.max(b.left, cr.left), right: Math.min(b.right, cr.right) } : b).filter((b) => b.right > b.left);
        return {
          pageOverflow: document.documentElement.scrollWidth - innerWidth,
          intoAccount: painted.some((b) => b.right > acct.left + 0.5),
          currentVisible: Math.round(Math.min(cur.right, cr.right, acct.left) - Math.max(cur.left, cr.left)),
        };
      });
      assert.ok(m.pageOverflow <= 0, `${width}: page overflows by ${m.pageOverflow}px`);
      assert.equal(m.intoAccount, false, `${width}: the breadcrumb runs into the account button`);
      assert.ok(m.currentVisible >= 40, `${width}: only ${m.currentVisible}px of the document's name is visible`);
      // What is drawn, in order (each rendered crumb, separator and "…"): one separator between crumbs, never two.
      const shown = await page.evaluate(() => [...document.getElementById("crumbs").children].filter((e) => e.getClientRects().length).map((e) => e.textContent.trim()));
      assert.ok(!shown.some((t, i) => t === "/" && shown[i + 1] === "/"), `${width}: two separators in a row: ${JSON.stringify(shown)}`);
      const want = width <= 480 ? "Prod pass / … / Level 8 folder / Deep document" : "Prod pass / … / Level 7 folder / Level 8 folder / Deep document";
      assert.equal(shown.join(" "), want, `${width}: the breadcrumb reads as expected`);
      // The "…" goes up to the nearest folder it hides.
      const up = width <= 480 ? "Level 7 folder" : "Level 6 folder";
      const gap = await page.evaluate(() => { const a = [...document.querySelectorAll("#crumbs a")].find((x) => x.getClientRects().length && x.textContent === "…"); return a && { label: a.getAttribute("aria-label"), w: a.getBoundingClientRect().width, h: a.getBoundingClientRect().height }; });
      assert.ok(gap, `${width}: the "…" is a link`);
      assert.equal(gap.label, `Up to ${up}`);
      assert.ok(gap.w >= 44 && gap.h >= 44, `${width}: the "…" link is ${gap.w}x${gap.h}`);
      if (width === 390) {
        await page.evaluate(() => [...document.querySelectorAll("#crumbs a")].find((x) => x.getClientRects().length && x.textContent === "…").click());
        await page.waitForFunction((t) => document.querySelector("#crumbs [aria-current=page]")?.textContent === t, {}, up);
      }
    }
  } finally { await page.setViewport(DESKTOP); }
});

// In-page confirmation contract for one action (inlineConfirm): opening it fires no native dialog; the box names the
// action, focus moves to its confirm button; Cancel (and Escape) close it, return focus to the opener and change
// nothing; confirming performs the action. opener: in-page function returning the button that asks.
async function confirmsInPage(opener, { title, text, go, unchanged, performed }) {
  const before = nativeDialogs.length;
  const open = async () => {
    const b = await page.evaluateHandle(opener);
    assert.ok(await b.evaluate((x) => x instanceof HTMLElement), "the opener exists");
    await b.evaluate((x) => { window.__opener = x; x.click(); });
    await page.waitForSelector(".inline-confirm button.confirm-go");
    return page.$eval(".inline-confirm", (box) => ({
      title: document.getElementById(box.getAttribute("aria-labelledby"))?.textContent,
      text: document.getElementById(box.getAttribute("aria-describedby"))?.textContent,
      buttons: [...box.querySelectorAll("button")].map((x) => x.textContent),
      focused: document.activeElement === box.querySelector("button.confirm-go"),
    }));
  };
  const closed = async () => {
    await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
    assert.equal(await page.evaluate(() => document.activeElement === window.__opener), true, "focus returns to the opener");
    await unchanged();
  };
  const box = await open();
  assert.equal(box.title, title); assert.equal(box.text, text);
  assert.deepEqual(box.buttons, [go, "Cancel"]);
  assert.equal(box.focused, true, "focus moves to the confirm button");
  await page.evaluate(() => [...document.querySelectorAll(".inline-confirm button")].find((x) => x.textContent === "Cancel").click());
  await closed();
  await open();
  await page.keyboard.press("Escape");
  await closed();
  await open();
  await page.click(".inline-confirm button.confirm-go");
  await performed();
  assert.deepEqual(nativeDialogs.slice(before), [], "no native dialog");
}

test("Move to trash (document Details) asks in the page", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Trash me", body: "x" })).body.artifact_id;
  const trashed = async () => (await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).status === 404;
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".preview");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  await confirmsInPage(() => [...document.querySelectorAll(".below button")].find((x) => x.textContent === "Move to trash"), {
    title: "Move \u201CTrash me\u201D to trash?", text: "History is kept and it can be restored.", go: "Move to trash",
    unchanged: async () => assert.equal(await trashed(), false, "not trashed"),
    performed: async () => { await page.waitForFunction(() => /\/trash$/.test(location.hash)); assert.equal(await trashed(), true); },
  });
});

// A held key can't open AND confirm: focus the opener, hold `key` (puppeteer's keyboard.down of a key already down
// sends Input.dispatchKeyEvent with autoRepeat: true, as a real key-repeat), release. No write request may have been
// sent (the assertion a held key that confirms fails on) and the box is still open; a fresh Enter then confirms.
// `writes(request)` picks out the action's request.
async function heldKeyOnlyOpens(opener, key, writes, { unchanged, performed }) {
  const sent = [];
  const seen = (r) => { if (writes(r)) sent.push(r.method() + " " + new URL(r.url()).pathname); };
  page.on("request", seen);
  try {
    await (await page.evaluateHandle(opener)).evaluate((b) => b.focus());
    await page.keyboard.down(key);
    // Enter opens the box on keydown (focus moves to its confirm button); Space opens it on keyup.
    // (So the Space half passes with or without the repeat guard: kept as a regression check, not a red test.)
    if (key === "Enter") await page.waitForSelector(".inline-confirm button.confirm-go");
    await page.keyboard.down(key); await page.keyboard.down(key); // repeats
    await page.keyboard.up(key);
    // A confirm caused by the keys above starts its request within a few ms (the click handler calls fetch).
    await new Promise((r) => setTimeout(r, 500));
  } finally { page.off("request", seen); }
  assert.deepEqual(sent, [], `holding ${JSON.stringify(key)} confirmed the action`);
  await unchanged();
  assert.ok(await page.$(".inline-confirm button.confirm-go"), `${JSON.stringify(key)}: the box is open`);
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector(".inline-confirm button.confirm-go")), true, "focus is on the confirm button");
  await page.keyboard.press("Enter");
  await performed();
}

test("holding Enter or Space on Move to trash or History's Restore opens the confirmation but doesn't confirm it; a fresh Enter does", { skip }, async () => {
  await page.setViewport(DESKTOP);
  for (const key of ["Enter", " "]) {
    const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Held key trash", body: "x" })).body.artifact_id;
    const trashed = async () => (await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).status === 404;
    await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${id}`);
    await page.waitForSelector(".preview");
    await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
    await heldKeyOnlyOpens(() => [...document.querySelectorAll(".below button")].find((x) => x.textContent === "Move to trash"), key,
      (r) => r.method() === "PATCH" && new URL(r.url()).pathname === `/api/projects/ppq/artifacts/${id}`, {
      unchanged: async () => assert.equal(await trashed(), false, "not trashed by the held key"),
      performed: async () => { await page.waitForFunction(() => /\/trash$/.test(location.hash)); assert.equal(await trashed(), true); },
    });
    const v = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Held key restore", body: "one" })).body.artifact_id;
    assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${v}`, { expected_revision: 1, body: "one\ntwo" })).status, 200);
    assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${v}`, { expected_revision: 2, body: "one\ntwo\nthree" })).status, 200);
    const rev = async () => (await owner.req("GET", `/api/projects/ppq/artifacts/${v}`)).body.revision.rev;
    // Version 2 opens compared with version 1 (its caption shows once the comparison has loaded).
    await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${v}?v=2`);
    await page.waitForFunction(() => [...document.querySelectorAll(".vh-detail button")].some((b) => b.textContent === "Restore this version"));
    await page.waitForSelector(".vh-body .muted.small");
    await page.waitForSelector(".vh-list:not([aria-busy=true]) .vh-row[data-rev=\"3\"]");
    await heldKeyOnlyOpens(() => [...document.querySelectorAll(".vh-detail button")].find((b) => b.textContent === "Restore this version"), key,
      (r) => r.method() === "POST" && new URL(r.url()).pathname === `/api/projects/ppq/artifacts/${v}/restore`, {
      unchanged: async () => assert.equal(await rev(), 3, "not restored by the held key"),
      performed: async () => { await page.waitForFunction(() => /Restored version 2 as version 4/.test(document.querySelector(".vh .msg")?.textContent || "")); assert.equal(await rev(), 4); },
    });
  }
});

test("Revoke an API key and an agent token ask in the page", { skip }, async () => {
  const k = (await owner.req("POST", "/api/api-keys", { label: "Revoke me", lifetime_days: 7, projects: [{ project_id: "ppq", access: "read" }] })).body;
  const keyStatus = async () => (await owner.req("GET", "/api/api-keys")).body.keys.find((x) => x.id === k.id).status;
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/settings/api-keys`);
  await page.waitForFunction(() => [...document.querySelectorAll(".list li strong")].some((s) => s.textContent === "Revoke me"));
  await confirmsInPage(() => [...[...document.querySelectorAll(".list li")].find((l) => l.querySelector("strong")?.textContent === "Revoke me").querySelectorAll("button")].find((x) => x.textContent === "Revoke"), {
    title: "Revoke \u201CRevoke me\u201D?", text: "Anything using it loses access immediately.", go: "Revoke",
    unchanged: async () => assert.equal(await keyStatus(), "active"),
    performed: async () => { await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Revoked Revoke me")); assert.equal(await keyStatus(), "revoked"); },
  });
  const g = await owner.req("POST", "/api/projects/ppq/grants", { label: "Token me", can_write: false, ttl_hours: 24 });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const grantStatus = async () => (await owner.req("GET", "/api/access")).body.grants.find((x) => x.label === "Token me").status;
  await page.goto(`${APP}/#/settings/tokens`);
  await page.waitForFunction(() => [...document.querySelectorAll(".list li strong")].some((s) => s.textContent === "Token me"));
  await confirmsInPage(() => [...document.querySelectorAll(".list li")].find((l) => l.querySelector("strong")?.textContent === "Token me").querySelector("button.danger"), {
    title: "Revoke \u201CToken me\u201D?", text: "Anything using it loses access immediately.", go: "Revoke",
    unchanged: async () => assert.equal(await grantStatus(), "active"),
    performed: async () => { await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Revoked Token me")); assert.equal(await grantStatus(), "revoked"); },
  });
});

test("Cancel invitation asks in the page", { skip }, async () => {
  const ws = await sharedWorkspace();
  assert.equal((await owner.req("POST", `/api/workspaces/${ws}/invites`, { email: "pending@example.test", role: "viewer" })).status, 201);
  const pending = async () => (await owner.req("GET", `/api/workspaces/${ws}/members`)).body.invites.some((i) => i.email === "pending@example.test");
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/workspaces/${ws}`);
  await page.waitForFunction(() => [...document.querySelectorAll('ul[aria-label="Pending invitations"] li strong')].some((s) => s.textContent === "pending@example.test"));
  await confirmsInPage(() => [...document.querySelectorAll('ul[aria-label="Pending invitations"] li')].find((l) => l.querySelector("strong")?.textContent === "pending@example.test").querySelector("button"), {
    title: "Cancel the invitation for pending@example.test?", text: "The link you sent stops working.", go: "Cancel invitation",
    unchanged: async () => assert.equal(await pending(), true),
    performed: async () => { await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Invitation cancelled")); assert.equal(await pending(), false); },
  });
});

test("Require review, Stop requiring review and Reject a proposal ask in the page", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Reviewed", body: "# Reviewed\n\none\n" })).body.artifact_id;
  const mode = async () => (await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).body.artifact.review?.mode ?? "off";
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".rv-docmode:not([hidden])");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  await pickReviewMode("required");
  await confirmsInPage(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting"), {
    title: "Require review?", text: "Version 1 counts as reviewed; later edits by apps and agents wait for approval.", go: "Require review",
    unchanged: async () => assert.equal(await mode(), "off"),
    performed: async () => { await page.waitForFunction(() => /Review is now required/i.test(document.querySelector(".rv-docmode").textContent)); assert.equal(await mode(), "required"); },
  });
  // An agent proposes an edit (review is required): reject it from the review screen.
  const agent = await h.connectMcpAgent({ ppq: "write" }, { clientName: "Prod pass agent" });
  const s = await agent.call("save_markdown", { project_id: "ppq", artifact_id: id, expected_revision: 1, body: "# Reviewed\n\none\ntwo\n", change_note: "Second line", idempotency_key: "pp-" + Date.now() });
  assert.equal(s.data.status, "pending_review", JSON.stringify(s.data));
  const status = async () => (await owner.req("GET", `/api/projects/ppq/proposals/${s.data.proposal_id}`)).body.proposal.status;
  await page.goto(`${APP}/#/p/ppq/review/${s.data.proposal_id}`);
  await page.waitForSelector(".rv-decide");
  await confirmsInPage(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject"), {
    title: "Reject this proposal?", text: "You can add a note for Prod pass agent first.", go: "Reject",
    unchanged: async () => assert.equal(await status(), "pending"),
    performed: async () => { await page.waitForFunction(() => /\/review$/.test(location.hash)); assert.equal(await status(), "rejected"); },
  });
  // Turning review off again asks too.
  await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".rv-docmode:not([hidden])");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  await pickReviewMode("off");
  await confirmsInPage(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting"), {
    title: "Stop requiring review?", text: "Edits by apps and agents will go live without approval; edits already waiting stay pending.", go: "Stop requiring review",
    unchanged: async () => assert.equal(await mode(), "required"),
    performed: async () => { await page.waitForFunction(() => /Review is now off/i.test(document.querySelector(".rv-docmode").textContent)); assert.equal(await mode(), "off"); },
  });
});

test("Stop keeping a project offline asks in the page", { skip }, async () => {
  await page.setViewport(DESKTOP);
  await page.goto(`${APP}/#/p/ppq`); await page.waitForSelector(".list li");
  const keepBtn = () => [...document.querySelectorAll(".page-head button")].find((x) => /Keep offline|Kept offline/.test(x.textContent));
  await (await page.evaluateHandle(keepBtn)).evaluate((b) => b.click());
  // The finished state, not the interim "Saving this project for offline use…": the button stays disabled (clicks do
  // nothing) until the copies are saved.
  await page.waitForFunction(() => [...document.querySelectorAll("main .msg")].some((m) => /^Saved \d+ items? for offline use/.test(m.textContent))
    && [...document.querySelectorAll(".page-head button")].some((x) => /Kept offline/.test(x.textContent) && !x.disabled));
  // Whether the project is kept offline on this device, read from the app's IndexedDB store.
  const kept = () => page.evaluate(() => new Promise((res, rej) => {
    const r = indexedDB.open("al-offline", 1);
    r.onsuccess = () => { const g = r.result.transaction("projects").objectStore("projects").get("ppq"); g.onsuccess = () => { r.result.close(); res(!!g.result); }; g.onerror = () => rej(g.error); };
    r.onerror = () => rej(r.error);
  }));
  assert.equal(await kept(), true);
  await confirmsInPage(keepBtn, {
    title: "Stop keeping this project offline?", text: "Saved copies stay on this device until removed or expired (Settings → Offline).", go: "Stop keeping offline",
    unchanged: async () => { assert.equal(await kept(), true); assert.match(await page.evaluate(() => [...document.querySelectorAll(".page-head button")].find((x) => /Kept offline/.test(x.textContent))?.textContent || ""), /Kept offline/); },
    performed: async () => { await page.waitForFunction(() => [...document.querySelectorAll("main .msg")].some((m) => /No longer kept offline/.test(m.textContent))); assert.equal(await kept(), false); },
  });
});

test("Search counts results in the singular for one ('1 result shown') and the plural otherwise, with and without the some-words prefix", { skip }, async () => {
  for (const [title, body] of [["Zephyrine one", "quillwort marmalade"], ["Zephyrine two", "quillwort"], ["Zephyrine three", "quillwort"]])
    assert.equal((await owner.req("POST", "/api/projects/ppq/artifacts", { title, body })).status, 201);
  await page.setViewport(DESKTOP);
  const search = async (q) => {
    await page.goto("about:blank"); await page.goto(`${APP}/#/search`);
    await page.waitForSelector("input[name=query]");
    await page.type("input[name=query]", q); await page.keyboard.press("Enter");
    await page.waitForFunction(() => /shown|No matches/.test(document.querySelector("[role=status]")?.textContent || ""));
    return page.$eval("[role=status]", (s) => s.textContent);
  };
  // The search index may take a moment after the writes: wait on the condition, not a fixed sleep.
  const until = async (q, re) => { for (const end = Date.now() + 20000; ;) { const t = await search(q); if (re.test(t) || Date.now() > end) return t; } };
  assert.equal(await until("marmalade", /1 result/), "1 result shown");
  assert.equal(await until("quillwort", /3 results/), "3 results shown");
  assert.equal(await until("marmalade nonexistentwordzz", /some of them/), "Nothing has all of those words. Showing documents with some of them: 1 result shown");
});

// Status pages (oauth/server.js statusPage): the centered action link keeps the card's bottom padding under it; the
// consent page's sticky footer bar still reaches the card's bottom edge.
test("status pages: space under the centered action (Page not found, and a sign-in status page); the consent page's sticky bar still meets the card's bottom", { skip }, async () => {
  const { loadWorker } = await import("./load-worker.mjs");
  const { statusPage } = await loadWorker({ "oauth/server.js": ["statusPage"] });
  // A second status page with an action, rendered by the real code (the same one sign-in uses for "Check your email").
  const otherHtml = await statusPage("Check your email", "If there's an account for that address, we've sent a link.", { icon: "check", actions: [{ href: "/", label: "Back to sign in", primary: true }] }).text();
  const app = await h.registerApp({ display_name: "Bar check", redirect_uris: ["http://localhost:5173/cb"], origins: ["http://localhost:5173"] });
  const { consentHtml } = await h.authorize(app, {}, { stopAtConsent: true });
  assert.match(consentHtml, /<div class="bar">/, "the consent page has the sticky bar");
  const gap = () => page.evaluate(() => {
    const card = document.querySelector("main.card").getBoundingClientRect(), a = document.querySelector(".bar.center a").getBoundingClientRect();
    return Math.round(card.bottom - a.bottom);
  });
  const p2 = await browser.newPage();
  try {
    for (const vp of [{ width: 1280, height: 900 }, PHONE_390]) {
      await page.setViewport(vp); await p2.setViewport(vp);
      const r = await page.goto(`${APP}/definitely-not-here`, { waitUntil: "load" });
      assert.equal(r.status(), 404);
      assert.equal(await page.$eval(".bar.center a", (a) => a.textContent), "Go to Agent Library");
      const g1 = await gap(); assert.ok(g1 >= 16, `${vp.width}: Page not found link is ${g1}px above the card's bottom`);
      await page.setContent(otherHtml, { waitUntil: "load" });
      const g2 = await gap(); assert.ok(g2 >= 16, `${vp.width}: status page link is ${g2}px above the card's bottom`);
      await p2.setContent(consentHtml, { waitUntil: "load" });
      const sticky = await p2.evaluate(() => {
        // Scrolled to the end, so a card taller than the viewport shows its real bottom edge.
        window.scrollTo(0, document.documentElement.scrollHeight);
        const bar = [...document.querySelectorAll(".bar")].find((b) => !b.classList.contains("center")), card = bar.closest(".card").getBoundingClientRect(), b = bar.getBoundingClientRect();
        return { pos: getComputedStyle(bar).position, cardPad: getComputedStyle(bar.closest(".card")).paddingBottom, gap: Math.round(card.bottom - b.bottom) };
      });
      assert.equal(sticky.pos, "sticky"); assert.equal(sticky.cardPad, "0px");
      assert.ok(sticky.gap <= 1, `${vp.width}: the sticky bar is ${sticky.gap}px above the card's bottom`);
    }
  } finally { await p2.close(); await page.setViewport(DESKTOP); }
});

// Picks a review mode in the page and checks it took (a coordinate click can miss while the preview above still renders).
const pickReviewMode = async (mode) => assert.equal(await page.evaluate((m) => { const r = document.querySelector(`.rv-docmode input[value="${m}"]`); r.click(); return r.checked; }, mode), true, `${mode} is chosen`);
// Opens a document with Details open and its review Save confirmation open for `mode` (the box names the version).
async function openReviewConfirm(id, mode) {
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".rv-docmode:not([hidden])");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  // Evidence for a miss: the review box is stamped before the click, so a rebuilt view shows up as a lost stamp.
  await page.evaluate(() => { document.querySelector(".rv-docmode").dataset.stamp = "before-click"; });
  await pickReviewMode(mode);
  await page.evaluate(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting").click());
  await page.waitForSelector(".rv-docmode .inline-confirm button.confirm-go").catch(async (e) => {
    const state = await page.evaluate(() => {
      const box = document.querySelector(".rv-docmode"), save = [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting");
      return { hash: location.hash, checked: document.querySelector(".rv-docmode input:checked")?.value, saveHidden: save?.hidden, saveDisabled: save?.disabled,
        sameBox: box?.dataset.stamp === "before-click", message: document.querySelector(".rv-docmode .msg")?.textContent };
    }).catch((x) => String(x));
    throw new Error(`review confirm for ${mode} never opened: ${e.message}; page=${JSON.stringify(state)} pageerrors=${JSON.stringify(pageErrors)}`);
  });
}
// Another writer saves the next version; the page picks it up through its own refresh (window focus).
async function anotherWriterSaves(id, rev, body) {
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}`, { expected_revision: rev, body })).status, 200);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction((n) => document.querySelector(".status")?.textContent === `Saved - rev ${n}`, {}, rev + 1);
}

test("Require review confirmed after the document changed underneath vouches for nothing: 'document changed', mode unchanged", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Underneath review", body: "one" })).body.artifact_id;
  await openReviewConfirm(id, "required");
  assert.match(await page.$eval(".rv-docmode .inline-confirm", (b) => b.textContent), /Version 1 counts as reviewed/);
  await anotherWriterSaves(id, 1, "one\ntwo");
  assert.equal(await page.evaluate(() => !!document.querySelector(".rv-docmode .inline-confirm")), true, "the box is still open");
  await page.click(".rv-docmode .inline-confirm button.confirm-go");
  await page.waitForFunction(() => /The document changed \(now v2\)/.test(document.querySelector(".rv-docmode .msg")?.textContent || ""));
  const a = (await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).body.artifact;
  assert.equal(a.review, undefined, "review stays off; no version was marked reviewed");
});

test("review Save on a page that still shows Off, after review was made required elsewhere, is refused: still required, the page shows Required", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Required elsewhere", body: "one" })).body.artifact_id;
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".rv-docmode:not([hidden])");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  // Made required elsewhere; this page still shows Off (same revision).
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}/review-mode`, { mode: "required", expected_revision: 1 })).status, 200);
  await pickReviewMode("advisory");
  await page.evaluate(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting").click());
  await page.waitForFunction(() => /Review was changed elsewhere \(now required\)/.test(document.querySelector(".rv-docmode .msg")?.textContent || ""));
  assert.equal((await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).body.artifact.review.mode, "required", "required review was not stopped");
  assert.equal(await page.$eval(".rv-docmode input:checked", (r) => r.value), "required", "the page shows the mode as it is now");
  // From here, leaving required asks first.
  await pickReviewMode("off");
  await page.evaluate(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting").click());
  await page.waitForFunction(() => /Stop requiring review\?/.test(document.querySelector(".rv-docmode .inline-confirm")?.textContent || ""));
  await page.keyboard.press("Escape");
});

test("review Save refused because review changed elsewhere names the mode from the refusal even when the reload after it fails", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Reload fails", body: "one" })).body.artifact_id;
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".rv-docmode:not([hidden])");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}/review-mode`, { mode: "required", expected_revision: 1 })).status, 200);
  // Every read of the document fails from here (the page's reload after the 409); the save itself reaches the server.
  const docPath = `/api/projects/ppq/artifacts/${id}`;
  const fail = (r) => {
    if (r.isInterceptResolutionHandled()) return;
    if (r.method() === "GET" && new URL(r.url()).pathname === docPath) return r.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "unavailable", message: "Synthetic outage" } }) });
    r.continue();
  };
  await page.setRequestInterception(true); page.on("request", fail);
  try {
    await pickReviewMode("advisory");
    await page.evaluate(() => [...document.querySelectorAll(".rv-docmode button")].find((x) => x.textContent === "Save review setting").click());
    await page.waitForFunction(() => /Review was changed elsewhere/.test(document.querySelector(".rv-docmode .msg")?.textContent || ""));
  } finally { page.off("request", fail); await page.setRequestInterception(false); }
  assert.match(await page.$eval(".rv-docmode .msg", (m) => m.textContent), /\(now required\)/, "names the mode the server reported");
  assert.equal(await page.$eval(".rv-docmode input:checked", (r) => r.value), "required");
  assert.equal((await owner.req("GET", docPath)).body.artifact.review.mode, "required");
});

test("Move to trash confirmed after the details changed elsewhere is refused with 'changed elsewhere'; not trashed", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Trash underneath", body: "x" })).body.artifact_id;
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${id}`);
  await page.waitForSelector(".preview");
  await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
  await page.evaluate(() => [...document.querySelectorAll(".below button")].find((x) => x.textContent === "Move to trash").click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  const mv = (await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).body.artifact.meta_version;
  assert.equal((await owner.req("PATCH", `/api/projects/ppq/artifacts/${id}`, { expected_meta_version: mv, title: "Renamed elsewhere" })).status, 200);
  // The page picks up the rename through its own refresh while the box stays open.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => document.querySelector(".titlebar h1")?.textContent === "Renamed elsewhere");
  await page.click(".inline-confirm button.confirm-go");
  await page.waitForFunction(() => [...document.querySelectorAll(".below .msg")].some((m) => /Details were changed elsewhere/.test(m.textContent)));
  const a = await owner.req("GET", `/api/projects/ppq/artifacts/${id}`);
  assert.equal(a.status, 200, "not trashed");
  assert.equal(a.body.artifact.trashed, false);
});

// A document that requires review and an agent's pending edit of it; returns the proposal id.
let reviewAgent = null;
async function pendingProposal(title) {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title, body: "one\n" })).body.artifact_id;
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}/review-mode`, { mode: "required", expected_revision: 1 })).status, 200);
  reviewAgent ??= await h.connectMcpAgent({ ppq: "write" }, { clientName: "Guard agent" });
  const s = await reviewAgent.call("save_markdown", { project_id: "ppq", artifact_id: id, expected_revision: 1, body: "one\ntwo\n", change_note: "More", idempotency_key: "pg-" + id });
  assert.equal(s.data.status, "pending_review", JSON.stringify(s.data));
  return s.data.proposal_id;
}

// A second tap where the opener was can't confirm: the opener's rectangle (before the box opens) and the confirm
// button's rectangle (after) don't overlap. opener: in-page function returning the button that asks (measured where it
// is, without scrolling).
async function confirmNotUnderOpener(opener, where) {
  const handle = await page.evaluateHandle(opener);
  const was = await handle.evaluate((b) => b.getBoundingClientRect().toJSON());
  await handle.evaluate((b) => b.click());
  await page.waitForSelector(".inline-confirm button.confirm-go");
  const go = await page.$eval(".inline-confirm button.confirm-go", (b) => b.getBoundingClientRect().toJSON());
  const overlap = was.left < go.right && go.left < was.right && was.top < go.bottom && go.top < was.bottom;
  assert.equal(overlap, false, `${where}: confirm ${JSON.stringify(go)} lies under the opener's old place ${JSON.stringify(was)}`);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".inline-confirm"));
}

test("phone (390x844): a second tap where Reject, Move to trash or Revoke was can't confirm (the confirm button isn't there)", { skip }, async () => {
  // A long proposal, so the sticky decision card is stuck to the bottom of the screen (where growing moves its top up).
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Long review", body: "one\n" })).body.artifact_id;
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}/review-mode`, { mode: "required", expected_revision: 1 })).status, 200);
  reviewAgent ??= await h.connectMcpAgent({ ppq: "write" }, { clientName: "Guard agent" });
  const long = Array.from({ length: 120 }, (_, i) => `line ${i + 1} of a synthetic proposal`).join("\n") + "\n";
  const s = await reviewAgent.call("save_markdown", { project_id: "ppq", artifact_id: id, expected_revision: 1, body: long, change_note: "Long", idempotency_key: "long-" + id });
  assert.equal(s.data.status, "pending_review", JSON.stringify(s.data));
  const k = (await owner.req("POST", "/api/api-keys", { label: "Phone revoke", lifetime_days: 7, projects: [{ project_id: "ppq", access: "read" }] })).body;
  await page.setViewport(PHONE_390);
  try {
    await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/review/${s.data.proposal_id}`);
    await page.waitForSelector(".rv-decide");
    await page.evaluate(() => window.scrollTo(0, 0));
    const stuck = await page.$eval(".rv-decide", (c) => c.getBoundingClientRect().bottom < innerHeight && document.documentElement.scrollHeight - scrollY - innerHeight > 200);
    assert.equal(stuck, true, "the decision card is stuck to the bottom with content below it");
    await confirmNotUnderOpener(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject"), "Reject");

    const t = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Phone trash", body: "x" })).body.artifact_id;
    await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/a/${t}`);
    await page.waitForSelector(".preview");
    await page.evaluate(() => document.querySelectorAll(".below details").forEach((d) => { d.open = true; }));
    const trashBtn = () => [...document.querySelectorAll(".below button")].find((x) => x.textContent === "Move to trash");
    await (await page.evaluateHandle(trashBtn)).evaluate((b) => b.scrollIntoView({ block: "center" }));
    await confirmNotUnderOpener(trashBtn, "Move to trash");

    await page.goto("about:blank"); await page.goto(`${APP}/#/settings/api-keys`);
    await page.waitForFunction(() => [...document.querySelectorAll(".list li strong")].some((x) => x.textContent === "Phone revoke"));
    const revokeBtn = () => [...[...document.querySelectorAll(".list li")].find((l) => l.querySelector("strong")?.textContent === "Phone revoke").querySelectorAll("button")].find((x) => x.textContent === "Revoke");
    await (await page.evaluateHandle(revokeBtn)).evaluate((b) => b.scrollIntoView({ block: "center" }));
    await confirmNotUnderOpener(revokeBtn, "Revoke key");
  } finally {
    await page.setViewport(DESKTOP);
    await owner.req("POST", `/api/api-keys/${k.id}/revoke`, {});
  }
});

test("phone (390x844): when no button order keeps the confirm button off the opener's place (a full-width Reject), the buttons stack and a second tap there confirms nothing", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Stacked review", body: "one\n" })).body.artifact_id;
  assert.equal((await owner.req("PUT", `/api/projects/ppq/artifacts/${id}/review-mode`, { mode: "required", expected_revision: 1 })).status, 200);
  reviewAgent ??= await h.connectMcpAgent({ ppq: "write" }, { clientName: "Guard agent" });
  const long = Array.from({ length: 120 }, (_, i) => `line ${i + 1} of a synthetic proposal`).join("\n") + "\n";
  const s = await reviewAgent.call("save_markdown", { project_id: "ppq", artifact_id: id, expected_revision: 1, body: long, change_note: "Long", idempotency_key: "stack-" + id });
  assert.equal(s.data.status, "pending_review", JSON.stringify(s.data));
  await page.setViewport(PHONE_390);
  try {
    await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/review/${s.data.proposal_id}`);
    await page.waitForSelector(".rv-decide");
    await page.evaluate(() => window.scrollTo(0, 0));
    // Test-only style: Reject as wide as its row, so neither reordering nor moving right can clear its place (the
    // case the stacked fallback exists for).
    // Set on the element (the app's content security policy refuses an added <style> tag: "Could not load style").
    const rejectBtn = () => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject");
    await (await page.evaluateHandle(rejectBtn)).evaluate((b) => { b.style.flex = "1 1 100%"; });
    const was = await (await page.evaluateHandle(rejectBtn)).evaluate((b) => b.getBoundingClientRect().toJSON());
    assert.ok(was.width > 300, `Reject is full width (${was.width}px)`);
    await (await page.evaluateHandle(rejectBtn)).evaluate((b) => b.click());
    await page.waitForSelector(".rv-decide .inline-confirm button.confirm-go");
    const m = await page.$eval(".rv-decide .inline-confirm", (box) => ({ stacked: box.classList.contains("go-stack"), go: box.querySelector("button.confirm-go").getBoundingClientRect().toJSON(), order: [...box.querySelectorAll("button")].map((b) => b.textContent) }));
    assert.equal(m.stacked, true, "the stacked fallback was used");
    assert.deepEqual(m.order, ["Cancel", "Reject"], "Cancel first");
    const pad = 8, near = was.left - pad < m.go.right && m.go.left < was.right + pad && was.top - pad < m.go.bottom && m.go.top < was.bottom + pad;
    assert.equal(near, false, `confirm ${JSON.stringify(m.go)} is within ${pad}px of Reject's old place ${JSON.stringify(was)}`);
    // A second tap at Reject's old place: never a rejection.
    await page.touchscreen.tap(was.left + was.width / 2, was.top + was.height / 2);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await owner.req("GET", `/api/projects/ppq/proposals/${s.data.proposal_id}`)).body.proposal.status, "pending", "the second tap rejected nothing");
  } finally { await page.setViewport(DESKTOP); }
});

test("Reject's confirmation closes when 'Edit and approve…' opens the editor", { skip }, async () => {
  const prp = await pendingProposal("Editor closes reject");
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/review/${prp}`);
  await page.waitForSelector(".rv-decide");
  await page.evaluate(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject").click());
  await page.waitForSelector(".rv-decide .inline-confirm");
  await page.evaluate(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Edit and approve…").click());
  await page.waitForSelector(".rv-edit:not([hidden])");
  assert.equal(await page.$(".inline-confirm"), null, "no Reject box beside the editor");
  assert.equal((await owner.req("GET", `/api/projects/ppq/proposals/${prp}`)).body.proposal.status, "pending");
});

test("Reject's sentence about the note follows the note while the box is open (true when confirmed)", { skip }, async () => {
  const prp = await pendingProposal("Note follows");
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/review/${prp}`);
  await page.waitForSelector(".rv-decide");
  await page.evaluate(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject").click());
  await page.waitForSelector(".rv-decide .inline-confirm button.confirm-go");
  const desc = () => page.$eval(".rv-decide .inline-confirm", (b) => document.getElementById(b.getAttribute("aria-describedby")).textContent);
  assert.equal(await desc(), "You can add a note for Guard agent first.");
  await page.type('.rv-decide input[aria-label="Review note"]', "Synthetic reason");
  assert.equal(await desc(), "Guard agent will see your note.");
  await page.$eval('.rv-decide input[aria-label="Review note"]', (i) => { i.select(); });
  await page.keyboard.press("Backspace");
  assert.equal(await desc(), "You can add a note for Guard agent first.");
  await page.type('.rv-decide input[aria-label="Review note"]', "Kept note");
  assert.equal(await desc(), "Guard agent will see your note.");
  // The decision request as sent (observed, not intercepted).
  const sent = [];
  const seen = (r) => { if (r.method() === "POST" && new URL(r.url()).pathname.endsWith(`/proposals/${prp}/review`)) sent.push(JSON.parse(r.postData())); };
  page.on("request", seen);
  try {
    await page.click(".rv-decide .inline-confirm button.confirm-go");
    await page.waitForFunction((id) => location.hash.indexOf(id) < 0, {}, prp);
  } finally { page.off("request", seen); }
  assert.equal((await owner.req("GET", `/api/projects/ppq/proposals/${prp}`)).body.proposal.status, "rejected");
  assert.deepEqual(sent.map((x) => [x.decision, x.note]), [["reject", "Kept note"]], "the note that was described is the one sent");
});

test("a Reject confirmed while Approve is already being sent sends nothing more (one decision)", { skip }, async () => {
  const prp = await pendingProposal("One decision");
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/p/ppq/review/${prp}`);
  await page.waitForSelector(".rv-decide");
  const sent = [], continued = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  // A held request is continued (exactly once) before interception is switched off, so nothing is left in flight.
  const on = (r) => {
    if (r.isInterceptResolutionHandled()) return;
    if (r.method() === "POST" && new URL(r.url()).pathname.endsWith(`/proposals/${prp}/review`)) {
      sent.push(JSON.parse(r.postData()).decision);
      continued.push(gate.then(() => r.continue()));
      return;
    }
    r.continue();
  };
  await page.setRequestInterception(true); page.on("request", on);
  try {
    await page.evaluate(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Reject").click());
    await page.waitForSelector(".rv-decide .inline-confirm button.confirm-go");
    // Approve is sent (and held) while the Reject box is open; then Reject is confirmed.
    await page.evaluate(() => [...document.querySelectorAll(".rv-decide button")].find((x) => x.textContent.trim() === "Approve").click());
    for (const end = Date.now() + 10000; !sent.length;) {
      if (Date.now() > end) throw new Error("the Approve request was never sent");
      await new Promise((r) => setTimeout(r, 25));
    }
    await page.evaluate(() => document.querySelector(".rv-decide .inline-confirm button.confirm-go").click());
    release();
    // After a decision the page moves on (to the next waiting edit in the project, or the Review list): it no longer
    // shows this proposal.
    await page.waitForFunction((id) => location.hash.indexOf(id) < 0, {}, prp);
  } finally {
    release(); await Promise.all(continued);
    page.off("request", on); await page.setRequestInterception(false);
  }
  assert.deepEqual(sent, ["approve"], "only the Approve was sent");
  assert.equal((await owner.req("GET", `/api/projects/ppq/proposals/${prp}`)).body.proposal.status, "approved");
});

test("review Save saves only what was confirmed: changing the choice while the box is open saves nothing", { skip }, async () => {
  const id = (await owner.req("POST", "/api/projects/ppq/artifacts", { title: "Choice changed", body: "one" })).body.artifact_id;
  await openReviewConfirm(id, "required");
  await pickReviewMode("advisory");
  assert.equal(await page.evaluate(() => !!document.querySelector(".rv-docmode .inline-confirm")), true, "the box is still open");
  // Confirm, then read which review-mode PUTs the page started. Without the guard the PUT starts in the same chain of
  // microtasks as the confirm click (inlineConfirm resolves, Save goes on and calls fetch), so one macrotask later every
  // request the click caused has been started: no idle-network wait needed.
  const puts = await page.evaluate(async () => {
    const puts = [], f = window.fetch;
    window.fetch = function (u, o) { if (o && o.method === "PUT" && /\/review-mode$/.test(String(u))) puts.push(String(u)); return f.apply(this, arguments); };
    try {
      document.querySelector(".rv-docmode .inline-confirm button.confirm-go").click();
      await new Promise((r) => setTimeout(r, 0));
    } finally { window.fetch = f; }
    return puts;
  });
  assert.equal(await page.$(".rv-docmode .inline-confirm"), null, "the box closed");
  assert.deepEqual(puts, [], "nothing saved");
  assert.equal((await owner.req("GET", `/api/projects/ppq/artifacts/${id}`)).body.artifact.review, undefined);
});

test("a 'Page not found' address is never saved as the place to resume: a bare launch returns to the last real page", { skip }, async () => {
  await page.setViewport(DESKTOP);
  await page.goto("about:blank"); await page.goto(`${APP}/#/projects`);
  await page.waitForFunction(() => document.querySelector("#nav a[aria-current=page]")?.dataset.nav === "projects");
  // Start from no saved place: earlier tests leave resume records behind (one per signed-in user, plus one written
  // before sign-in is known), and this test must read the one it causes, not whichever is listed first.
  await page.evaluate(() => Object.keys(localStorage).filter((x) => x.startsWith("al:resume")).forEach((x) => localStorage.removeItem(x)));
  // The resume point is saved when the page is hidden (pagehide/visibilitychange); fire that as the browser would.
  const saved = () => page.evaluate(() => { window.dispatchEvent(new Event("pagehide")); const k = Object.keys(localStorage).find((x) => x.startsWith("al:resume:")); return k && JSON.parse(localStorage.getItem(k)).hash; });
  assert.equal(await saved(), "#/projects");
  await page.goto(`${APP}/#/no-such-page`);
  await page.waitForFunction(() => document.querySelector("main .state h3")?.textContent === "Page not found");
  assert.equal(await saved(), "#/projects", "the mistyped address isn't saved");
  // A bare launch (installed app start URL) reopens the last real page.
  await page.goto("about:blank"); await page.goto(`${APP}/`);
  await page.waitForFunction(() => location.hash === "#/projects" && document.querySelector("#nav a[aria-current=page]")?.dataset.nav === "projects");
});
