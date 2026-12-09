// The Account page (Settings > Account) against a real local server built with PLAN_LIMITS and a synthetic billing
// adapter: GET /api/account (people only; the plans to compare), the usage endpoint's plan, and the page in Chrome
// (account details, usage against the limits, plan comparison, the billing actions for owners and admins only, a
// self-host installation with no plans). Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { startServer, agentHttp, grant, ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { buildWorker } from "../scripts/build.mjs";

const PORT = SERVER_PORTS.account;
const APP = `http://localhost:${PORT}`;
const PLANS = {
  free: { storage_bytes: 5000, projects: 3, members: 2, pending_invites: 2, agents: 2, owned_workspaces: 1, items_per_project: 50, file_bytes: 3000, max_key_lifetime_days: 90 },
  pro: { storage_bytes: 1000000, projects: 50, members: 5, pending_invites: 20, agents: 20, owned_workspaces: 5, items_per_project: 500, file_bytes: 90 * 1024 * 1024, rate_multiplier: 2 }
};
let s, alice, bob, team;
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--json", "--command", q], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))[0].results;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

before(async () => {
  const out = join(ROOT, "tmp", "test-worker-account", "index.js");
  await buildWorker({ entry: join(ROOT, "test/fixtures/account-worker.js"), outfile: out });
  s = await startServer("account", PORT, { worker: out, readyBase: APP, vars: {
    MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`, PLAN_LIMITS: JSON.stringify(PLANS), RATE_AUTHFAIL_PER_MIN: "100000" } });
  alice = await s.loginAt(APP, "alice"); bob = await s.loginAt(APP, "bob");
  team = ok(await alice.req("POST", "/api/workspaces", { name: "Synthetic Team" }), 201).id;
  notes = ok(await alice.req("POST", "/api/projects", { title: "Notes", workspace_id: `wsp_${await me(alice)}` }), 201).id;
  // Bob joins the team as a member (not an admin).
  const inv = ok(await alice.req("POST", `/api/workspaces/${team}/invites`, { email: "bob@example.test", role: "member" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv.accept_url.split("/").pop() }));
});
after(async () => { await s?.stop(); });
let notes;
async function me(h) { return ok(await h.req("GET", "/api/me")).principal.id; }

test("GET /api/account: the person, their personal workspace and the plans to compare (limits as core enforces them)", async () => {
  const a = ok(await alice.req("GET", "/api/account"));
  assert.equal(a.label, "Alice"); assert.equal(a.email, "alice@example.test");
  assert.ok(!Number.isNaN(Date.parse(a.created_at)));
  assert.equal(a.personal_workspace_id, `wsp_${a.id}`);
  assert.deepEqual(a.owned_workspaces, { used: 1, limit: 1 });
  assert.deepEqual(a.plans.map((p) => [p.id, p.name, p.price]), [["free", "Free", "Free"], ["pro", "Pro", "$8 / month"]]);
  assert.equal(a.plans[0].limits.items_per_project, 50);
  assert.equal(a.plans[1].limits.max_key_lifetime_days, null, "missing = unlimited");
  assert.equal(a.plans[1].limits.file_bytes, 90 * 1024 * 1024);
  // People only: an agent's API key gets no account.
  // People only, on the app host itself: a legacy project grant (an agent principal) is refused by requireHuman (403);
  // an API key isn't a credential there at all (401). Neither sees the account.
  const g = await grant(alice, notes, "synthetic grant", false);
  const viaGrant = await agentHttp(APP, g.token)("GET", "/api/account");
  assert.equal(viaGrant.status, 403, JSON.stringify(viaGrant.body));
  const k = ok(await alice.req("POST", "/api/api-keys", { label: "synthetic", projects: [{ project_id: notes, access: "read" }] }), 201);
  const viaKey = await agentHttp(APP, k.secret)("GET", "/api/account");
  assert.equal(viaKey.status, 401, JSON.stringify(viaKey.body));
  for (const r of [viaGrant, viaKey]) assert.ok(!JSON.stringify(r.body).includes("alice@example.test"));
  ok(await alice.req("POST", `/api/api-keys/${k.id}/revoke`, {}));
});

test("usage names the plan in force and the per-project limit, for every member; billing only for admins", async () => {
  const u = ok(await alice.req("GET", `/api/workspaces/${team}/usage`));
  assert.equal(u.plan, "free"); assert.deepEqual(u.items_per_project, { limit: 50 });
  assert.deepEqual(u.billing.actions.map((a) => a.label), ["Upgrade to Pro"]);
  const ub = ok(await bob.req("GET", `/api/workspaces/${team}/usage`));
  assert.equal(ub.plan, "free"); assert.equal(ub.billing, undefined);
});

async function withBrowser(t, fn) {
  const { createRequire } = await import("node:module");
  const { existsSync, mkdirSync } = await import("node:fs");
  const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const PUP = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
  if (!existsSync(CHROME) || !existsSync(PUP)) return t.skip("Chrome/puppeteer not installed");
  mkdirSync("tmp/test-evidence", { recursive: true });
  const browser = await createRequire(import.meta.url)(PUP).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
  try { await fn(browser); } finally { await browser.close(); }
}
async function signedIn(browser, user, width, hash) {
  const page = await browser.newPage();
  await page.setViewport({ width, height: 1000 });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.goto(APP + "/");
  await page.evaluate(async (passphrase, user) => fetch("/auth/dev-login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passphrase, user }) }), s.passphrase(), user);
  await page.goto(APP + "/" + hash); await page.reload();
  return page;
}
const text = (page, sel) => page.$eval(sel, (e) => e.innerText);

test("browser: Settings opens on Account: details, usage against the plan, plans compared, Upgrade goes to the provider", async (t) => {
  sql(`UPDATE workspaces SET plan = 'free' WHERE id = '${team}'`);
  await withBrowser(t, async (browser) => {
    for (const [w, name] of [[1280, "account"], [390, "account-mobile"]]) {
      const page = await signedIn(browser, "alice", w, "#/");
      if (w === 1280) { await (await page.waitForSelector('#nav a[data-nav="settings"]')).click(); await page.waitForFunction(() => location.hash === "#/settings/account"); }
      else await page.goto(APP + "/#/settings/account");
      await page.waitForSelector("#acct-plan-h");
      assert.equal(await page.$eval("#nav a[aria-current=page]", (a) => a.dataset.nav), "settings");
      assert.equal(await page.$eval("nav.tabs a[aria-current=page]", (a) => a.textContent), "Account");
      const info = await text(page, "section[aria-labelledby=acct-info-h]");
      assert.match(info, /Alice/); assert.match(info, /alice@example\.test/); assert.match(info, /Member since/);
      // Personal workspace: projects 1 / 3, no members row, the shared-workspaces count from the personal plan.
      const plan = await text(page, "section[aria-labelledby=acct-plan-h]");
      assert.match(plan, /Free plan/); assert.match(plan, /Projects\s+1 \/ 3/); assert.match(plan, /Your account\s+Shared workspaces\s+1 \/ 1\s+Limit reached/);
      assert.match(plan, /Usage in your personal workspace/); assert.equal(await page.$eval(".acct-yours [role=meter]", (m) => document.getElementById(m.getAttribute("aria-labelledby")).getAttribute("aria-label")), "Shared workspaces you own"); assert.match(plan, /Members and invitations belong to shared workspaces/);
      // No usage label wraps: every meter head is one line (the long label is shortened, full text for screen readers).
      assert.deepEqual(await page.$$eval(".acct-meter-head > span", (xs) => xs.filter((x) => x.getBoundingClientRect().height > 24).map((x) => x.textContent)), []); assert.doesNotMatch(plan, /Room to add more/);
      assert.equal(await page.$$eval(".acct-meter-head > span", (xs) => xs.some((x) => /Members|invitations/.test(x.textContent))), false, "no member meters on Personal");
      assert.match(plan, /files up to 2\.9 KB and 50 documents and files per project/);
      assert.equal(await page.$eval(".acct-meter [role=meter]", (m) => m.getAttribute("aria-valuetext")), await page.$eval(".acct-meter strong", (e) => e.textContent.replace(" / ", " of ")));
      // Compare plans starts collapsed; its summary names the plans; opening it shows the table.
      assert.equal(await page.$eval("#acct-compare", (d) => d.open), false);
      assert.equal(await page.$eval("#acct-compare table", (t) => t.checkVisibility()), false, "table hidden while collapsed");
      assert.match(await text(page, "#acct-compare summary"), /Compare plans\s+Free, Pro \(\$8 \/ month\)/);
      await page.click("#acct-compare summary");
      assert.equal(await page.$eval("#acct-compare table", (t) => t.checkVisibility()), true, "shown once opened");
      const cmp = await text(page, "section[aria-labelledby=acct-compare-h]");
      assert.match(cmp, /\$8 \/ month/); assert.match(cmp, /Largest file\s+2\.9 KB\s+90\.0 MB/); assert.match(cmp, /API key lifetime\s+Up to 90 days\s+Any, including never/);
      assert.equal(await page.$eval("thead th.current", (e) => e.innerText.includes("Current") && e.innerText.includes("Free")), true);
      await page.screenshot({ path: `tmp/test-evidence/${name}-personal.png`, fullPage: true });
      // Workspace switcher: the team's usage shows members.
      await page.select("#acct-ws", team);
      await page.waitForFunction(() => /Members\s+2 \/ 2/.test(document.querySelector("section[aria-labelledby=acct-plan-h]")?.innerText ?? ""));
      assert.equal(await page.evaluate(() => document.activeElement?.id), "acct-ws", "focus stays on the picker after switching");
      assert.doesNotMatch(await page.evaluate(() => document.querySelector("main").innerText), /\bnull\b|undefined/, "no stray null or undefined text");
      assert.match(await page.evaluate(() => location.hash), /^#\/settings\/account\?ws=wsp_/);
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: `tmp/test-evidence/${name}.png`, fullPage: true });
      if (w === 1280) {
        const [up] = await page.$$("xpath/.//button[normalize-space()='Upgrade to Pro']");
        await up.click();
        await page.waitForFunction(() => location.pathname === "/test-provider-checkout", { timeout: 10000 });
        assert.match(await page.evaluate(() => document.body.innerText), /synthetic checkout page/, "sent to the provider's page");
      }
      await page.close();
    }
  });
});

test("browser: a paid workspace shows its renewal and Manage billing; a member sees no billing actions", async (t) => {
  sql(`UPDATE workspaces SET plan = 'pro' WHERE id = '${team}'`);
  await withBrowser(t, async (browser) => {
    let page = await signedIn(browser, "alice", 1280, `#/settings/account?ws=${team}`);
    await page.waitForFunction(() => /Pro plan/.test(document.querySelector("section[aria-labelledby=acct-plan-h]")?.innerText ?? ""));
    const plan = await text(page, "section[aria-labelledby=acct-plan-h]");
    assert.match(plan, /Renews on January 15, 2030/); assert.match(plan, /Members\s+2 \/ 5/);
    assert.equal(await page.$$eval("button", (bs) => bs.filter((b) => b.textContent === "Manage billing").length), 1);
    assert.equal(await page.$$eval("button", (bs) => bs.filter((b) => /Upgrade/.test(b.textContent)).length), 0, "already subscribed");
    await page.click("#acct-compare summary");
    assert.equal(await page.$eval("thead th.current", (e) => e.innerText.includes("Pro")), true);
    await page.screenshot({ path: "tmp/test-evidence/account-pro.png", fullPage: true });
    await page.close();
    page = await signedIn(browser, "bob", 1280, `#/settings/account?ws=${team}`);
    await page.waitForSelector("#acct-plan-h");
    const bobPlan = await text(page, "section[aria-labelledby=acct-plan-h]");
    assert.match(bobPlan, /Pro plan/); assert.match(bobPlan, /Only this workspace's owners and admins can change its plan or billing/);
    assert.equal(await page.$$eval("button", (bs) => bs.filter((b) => /Upgrade|Manage billing|Pay now/.test(b.textContent)).length), 0);
    await page.close();
  });
});

test("browser: cancelling, past-due and unpaid states say so next to the plan, with the provider's action", async (t) => {
  await withBrowser(t, async (browser) => {
    const cases = [
      ["cancelling", /Ends on February 20, 2030/, /Cancelled: Pro stays on/, "Manage billing", "Active", true],
      ["past_due", /Pro plan/, /The last payment failed/, "Manage billing", "Payment overdue", false],
      ["unpaid", /Pro plan/, /A payment failed\. Pay the bill/, "Pay now", "Payment failed", false]];
    for (const [state, planLine, notice, button, badge, info] of cases) {
      sql(`UPDATE workspaces SET plan = 'pro' WHERE id = '${team}'`);
      sql(`INSERT INTO workspace_billing (workspace_id, provider, subscription_status, updated_at) VALUES ('${team}', 'synthetic', '${state}', 'x') ON CONFLICT (workspace_id) DO UPDATE SET subscription_status = excluded.subscription_status`);
      const page = await signedIn(browser, "alice", 1280, `#/settings/account?ws=${team}`);
      await page.waitForSelector(".acct-notice");
      const plan = await text(page, "section[aria-labelledby=acct-plan-h]");
      assert.match(plan, planLine, state); assert.match(plan, notice, state);
      assert.doesNotMatch(plan, /Renews on/, state + ": no renewal date");
      assert.equal(await page.$eval(".acct-plan .badge", (e) => e.textContent), badge, state);
      assert.equal(await page.$eval(".acct-notice", (e) => e.classList.contains("info")), info, state + ": tone");
      assert.equal(await page.$$eval("button", (bs, l) => bs.filter((b) => b.textContent === l).length, button), 1, state);
      // Payment trouble puts the provider's button inside the notice, as the main action; a scheduled end doesn't.
      assert.equal(await page.$$eval(".acct-notice button", (bs) => bs.length), info ? 0 : 1, state + ": action next to the message");
      assert.match(plan, /Storage\s+[\d.]+ (B|KB) \/ 976\.6 KB/, state + ": the plan's own limits");
      if (state === "past_due") await page.screenshot({ path: "tmp/test-evidence/account-past-due.png", fullPage: true });
      await page.close();
    }
  });
  sql(`DELETE FROM workspace_billing WHERE workspace_id = '${team}'`);
  sql(`UPDATE workspaces SET plan = 'free' WHERE id = '${team}'`);
});

test("browser: an unknown ?ws= falls back to Personal; usage that can't load says so and the account still shows", async (t) => {
  await withBrowser(t, async (browser) => {
    let page = await signedIn(browser, "alice", 1280, "#/settings/account?ws=wsp_notmine0000000000");
    await page.waitForSelector("#acct-plan-h");
    assert.equal(await page.$eval("#acct-ws", (s) => s.options[s.selectedIndex].textContent), "Personal");
    await page.close();
    page = await signedIn(browser, "alice", 1280, "#/settings/account?ws=%E0");
    await page.waitForSelector("#acct-plan-h");
    assert.equal(await page.$eval("#acct-ws", (s) => s.options[s.selectedIndex].textContent), "Personal", "a malformed ?ws= falls back too");
    await page.close();
    page = await signedIn(browser, "alice", 1280, "#/");
    await page.setRequestInterception(true);
    page.on("request", (r) => { if (r.isInterceptResolutionHandled()) return; if (/\/usage$/.test(new URL(r.url()).pathname)) r.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "Synthetic failure" } }) }); else r.continue(); });
    await page.evaluate(() => { location.hash = "#/settings/account"; });
    await page.waitForFunction(() => /Plan and usage couldn't load/.test(document.body.innerText));
    assert.match(await text(page, "section[aria-labelledby=acct-info-h]"), /alice@example\.test/, "account details still shown");
    assert.equal(await page.$("#acct-plan-h"), null);
    await page.close();
  });
});

test("browser: a plan with no limits (not in PLAN_LIMITS) still shows the plan card to a member, not 'no plan limits'", async (t) => {
  sql(`UPDATE workspaces SET plan = 'enterprise' WHERE id = '${team}'`);
  await withBrowser(t, async (browser) => {
    const page = await signedIn(browser, "bob", 1280, `#/settings/account?ws=${team}`);
    await page.waitForSelector("#acct-plan-h");
    const plan = await text(page, "section[aria-labelledby=acct-plan-h]");
    assert.match(plan, /Enterprise plan/); assert.match(plan, /Projects\s+0 · no limit/);
    assert.doesNotMatch(await page.evaluate(() => document.querySelector("main").innerText), /no plan limits/);
    assert.equal(await page.$$eval(".acct-meter [role=meter]", (m) => m.length), 0, "no bars without a limit");
    await page.close();
  });
  sql(`UPDATE workspaces SET plan = 'free' WHERE id = '${team}'`);
});

test("browser: the upgrade confirmation shows once after paying, then the Account page takes over", async (t) => {
  sql(`UPDATE workspaces SET plan = 'pro' WHERE id = '${team}'`);
  await withBrowser(t, async (browser) => {
    for (const [w, name] of [[1280, "account-upgraded"], [390, "account-upgraded-mobile"]]) {
      const page = await signedIn(browser, "alice", w, "#/");
      await page.evaluate(() => localStorage.removeItem("al:upgraded-seen"));
      await page.evaluate((ws) => { location.hash = "#/settings/upgraded?ws=" + ws + "&session=cs_test_" + "a".repeat(12); }, team);
      await page.waitForSelector("#upg-h");
      const card = await text(page, "section[aria-labelledby=upg-h]");
      assert.match(card, /You're on Pro!/); assert.match(card, /Synthetic Team now has Pro's higher limits\.\s+Renews on January 15, 2030\./);
      // The new plan's limits (not usage), each with the Free number it replaces.
      assert.match(card, /Your new limits/i);
      assert.match(card, /976\.6 KB\s+of storage\s+up from 4\.9 KB/); assert.match(card, /50\s+projects\s+up from 3/); assert.match(card, /5\s+members\s+up from 2/);
      assert.match(card, /90\.0 MB\s+largest file\s+up from 2\.9 KB/); assert.match(card, /2×\s+agent request rate/);
      assert.equal(await page.$eval(".upg-when", (e) => e.offsetTop > e.previousElementSibling.offsetTop), true, "renewal on its own line");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "upg-h", "focus on the heading");
      assert.match(await page.evaluate(() => location.hash), /^#\/settings\/account\?ws=wsp_/, "its history entry is now the Account page");
      await new Promise((r) => setTimeout(r, 300));
      await page.screenshot({ path: `tmp/test-evidence/${name}.png`, fullPage: true });
      if (w === 1280) {
        // "Go to Account" opens Account even though the address already reads Account (no hashchange).
        await page.click(".upg-actions a.btn:not(.secondary)");
        await page.waitForSelector("#acct-plan-h");
        assert.equal(await page.$("#upg-h"), null);
      }
      // Same return link again (Back, reload, a second tab): straight to Account, no second celebration.
      await page.evaluate((ws) => { location.hash = "#/settings/upgraded?ws=" + ws + "&session=cs_test_" + "a".repeat(12); }, team);
      await page.waitForFunction(() => location.hash.startsWith("#/settings/account"));
      await page.waitForSelector("#acct-plan-h");
      assert.equal(await page.$("#upg-h"), null);
      await page.close();
    }
  });
  // Not paid yet (the provider's confirmation hasn't arrived): says it's confirming, never claims the upgrade.
  sql(`UPDATE workspaces SET plan = 'free' WHERE id = '${team}'`);
  await withBrowser(t, async (browser) => {
    const page = await signedIn(browser, "alice", 1280, "#/");
    await page.evaluate((ws) => { localStorage.removeItem("al:upgraded-seen"); location.hash = "#/settings/upgraded?ws=" + ws + "&session=cs_test_" + "b".repeat(12); }, team);
    await page.waitForSelector("#upg-h", { timeout: 40000 });
    const card = await text(page, "section[aria-labelledby=upg-h]");
    assert.match(card, /We're confirming your payment/); assert.doesNotMatch(card, /You're on/);
    await page.screenshot({ path: "tmp/test-evidence/account-upgraded-pending.png", fullPage: true });
    await page.close();
  });
  // Leaving while it waits: the stale view never rewrites the new page's address or marks the checkout seen.
  await withBrowser(t, async (browser) => {
    const page = await signedIn(browser, "alice", 1280, "#/");
    await page.evaluate((ws) => { localStorage.removeItem("al:upgraded-seen"); location.hash = "#/settings/upgraded?ws=" + ws + "&session=cs_test_" + "c".repeat(12); }, team);
    await new Promise((r) => setTimeout(r, 800));
    await page.evaluate(() => { location.hash = "#/workspaces"; });
    await new Promise((r) => setTimeout(r, 22000));
    assert.equal(await page.evaluate(() => location.hash), "#/workspaces", "address left alone");
    assert.equal(await page.evaluate(() => localStorage.getItem("al:upgraded-seen")), null, "not marked seen");
    await page.close();
  });
});

test("browser: the account menu links to Account and plan; Offline on this device is the other Settings tab", async (t) => {
  await withBrowser(t, async (browser) => {
    const page = await signedIn(browser, "alice", 1280, "#/settings/device");
    await page.waitForFunction(() => document.body.innerText.includes("Storage limit"));
    assert.equal(await page.$eval("nav.tabs a[aria-current=page]", (a) => a.textContent), "Offline on this device");
    await page.click("button.acct");
    const items = await page.$$eval(".menu [role=menuitem]", (xs) => xs.map((x) => x.textContent.trim()));
    assert.equal(items[0], "Account and plan");
    await page.close();
  });
});
