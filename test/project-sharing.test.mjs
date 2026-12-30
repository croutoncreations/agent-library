// Project-level sharing / guest access from a Personal workspace (Priority 4A).
// Covers: inviting a collaborator to a single Personal project without exposing the rest of the workspace,
// email-matched acceptance, role changes (member <-> viewer), immediate revocation (human + delegated agent),
// guest self-leave, plan limits (members / pending_invites), and real Chrome UI flow. Synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildWorker } from "../scripts/build.mjs";
import { ROOT, startServer } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);

const PORT = SERVER_PORTS["project-sharing"];
const APP = `http://localhost:${PORT}`, API = `http://127.0.0.1:${PORT}`;
const PLANS = {
  // Mirrors hosted Free plan: Personal workspace has owner (1) + room for 1 guest (members: 2).
  free: { storage_bytes: 500000, projects: 10, members: 2, pending_invites: 2, agents: 5, owned_workspaces: 1, items_per_project: 100, file_bytes: 1000000, max_key_lifetime_days: 90 }
};

let s, alice, bob, carol, browser;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };

let aliceWs, pPrivate, pShared1, pShared2;

before(async () => {
  const out = join(ROOT, "tmp", "test-worker-project-sharing", "index.js");
  await buildWorker({ entry: join(ROOT, "test/fixtures/limits-worker.js"), outfile: out });
  s = await startServer("project-sharing", PORT, {
    worker: out,
    readyBase: APP,
    vars: {
      APP_HOST: `localhost:${PORT}`,
      MCP_HOST: `127.0.0.1:${PORT}`,
      APP_CONNECT_ENABLED: "1",
      PLAN_LIMITS: JSON.stringify(PLANS),
      PROJECT_BINARY_BYTES: "0",
      RATE_AUTHFAIL_PER_MIN: "100000"
    }
  });
  alice = await s.loginAt(APP, "alice", "alice@example.test");
  bob = await s.loginAt(APP, "bob", "bob@example.test");
  carol = await s.loginAt(APP, "carol", "carol@example.test");

  aliceWs = ok(await alice.req("GET", "/api/workspaces")).workspaces.find((w) => w.personal).id;
  pPrivate = ok(await alice.req("POST", "/api/projects", { title: "Alice Private" }), 201).id;
  pShared1 = ok(await alice.req("POST", "/api/projects", { title: "Family Plans" }), 201).id;
  pShared2 = ok(await alice.req("POST", "/api/projects", { title: "Home Recipes" }), 201).id;
  ok(await alice.req("POST", `/api/projects/${pPrivate}/artifacts`, { title: "Secret", body: "Private only" }), 201);
  ok(await alice.req("POST", `/api/projects/${pShared1}/artifacts`, { title: "Itinerary", body: "# Day 1\n" }), 201);

  if (haveChrome) browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await s?.stop(); });

test("Personal project invite: verified email match, isolated access (no workspace leak), role downgrade, immediate revocation including agent grant", async () => {
  const inv = ok(await alice.req("POST", `/api/projects/${pShared1}/shares/invites`, { email: "bob@example.test", role: "member" }), 201);
  const tok = inv.accept_url.split("/invite/")[1];
  assert.ok(tok.startsWith("pinv_"));

  // Carol (wrong email) cannot accept.
  const carolPreview = ok(await carol.req("POST", "/api/invites/preview", { token: tok }));
  assert.equal(carolPreview.kind, "project");
  assert.equal(carolPreview.project_title, "Family Plans");
  assert.equal(carolPreview.email_matches, false);
  assert.equal((await carol.req("POST", "/api/invites/accept", { token: tok })).status, 403);

  // Bob accepts.
  const bobPreview = ok(await bob.req("POST", "/api/invites/preview", { token: tok }));
  assert.equal(bobPreview.email_matches, true);
  const acc = ok(await bob.req("POST", "/api/invites/accept", { token: tok }));
  assert.equal(acc.kind, "project");
  assert.equal(acc.project_id, pShared1);

  // Bob sees pShared1 as a shared project, does NOT see Alice's private project or Alice's Personal workspace.
  const bobProjects = ok(await bob.req("GET", "/api/projects")).projects;
  const sharedEntry = bobProjects.find((p) => p.id === pShared1);
  assert.ok(sharedEntry && sharedEntry.shared_project === true && sharedEntry.role === "member" && sharedEntry.can_write === true);
  assert.equal(bobProjects.find((p) => p.id === pPrivate), undefined, "private Personal project stays hidden");
  assert.equal((await bob.req("GET", `/api/projects/${pPrivate}/artifacts`)).status, 404);
  assert.equal((await bob.req("GET", `/api/workspaces/${aliceWs}/members`)).status, 404, "guest is not a workspace member");

  // Bob can write in pShared1, cannot manage shares or delete the project.
  const created = ok(await bob.req("POST", `/api/projects/${pShared1}/artifacts`, { title: "Bob Note", body: "Hello" }), 201);
  assert.equal((await bob.req("GET", `/api/projects/${pShared1}/shares`)).status, 403);
  assert.equal((await bob.req("DELETE", `/api/projects/${pShared1}`, { confirm_title: "Family Plans" })).status, 404, "non-workspace guest cannot delete project");

  // Bob creates an API key scoped to the shared project; it works while Bob has access.
  const apiKey = ok(await bob.req("POST", "/api/api-keys", {
    label: "Bob Key",
    projects: [{ project_id: pShared1, access: "read_write" }]
  }), 201).secret;
  const keyCheck1 = await fetch(`${API}/v1/projects/${pShared1}/files`, { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(keyCheck1.status, 200);

  // Plan limit check: Personal workspace (Free, members: 2) now has Alice + Bob = 2.
  // Inviting Carol (3rd distinct person) fails with 402 limit_reached (members).
  const carolLimit = await alice.req("POST", `/api/projects/${pShared1}/shares/invites`, { email: "carol@example.test", role: "viewer" });
  assert.equal(carolLimit.status, 402);
  assert.equal(carolLimit.body.error.limit, "members");

  // Inviting Bob (already a guest in Alice's workspace!) to a SECOND Personal project does NOT take a new member slot.
  const inv2 = ok(await alice.req("POST", `/api/projects/${pShared2}/shares/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: inv2.accept_url.split("/invite/")[1] }));
  assert.equal((await bob.req("GET", `/api/projects/${pShared2}/artifacts`)).status, 200);

  // Bob leaves pShared2 on his own.
  const bobMe = ok(await bob.req("GET", "/api/me")).principal.id;
  ok(await bob.req("DELETE", `/api/projects/${pShared2}/shares/members/${bobMe}`));
  assert.equal((await bob.req("GET", `/api/projects/${pShared2}/artifacts`)).status, 404);

  // Alice downgrades Bob on pShared1 from member -> viewer; writes stop immediately.
  ok(await alice.req("PATCH", `/api/projects/${pShared1}/shares/members/${bobMe}`, { role: "viewer" }));
  assert.equal((await bob.req("PUT", `/api/projects/${pShared1}/artifacts/${created.artifact_id}`, { expected_revision: 1, body: "nope" })).status, 403);
  assert.equal((await bob.req("GET", `/api/projects/${pShared1}/artifacts/${created.artifact_id}`)).status, 200);

  // Alice removes Bob from pShared1; both Bob and Bob's API key lose access immediately.
  ok(await alice.req("DELETE", `/api/projects/${pShared1}/shares/members/${bobMe}`));
  assert.equal((await bob.req("GET", `/api/projects/${pShared1}/artifacts`)).status, 404);
  const keyCheck2 = await fetch(`${API}/v1/projects/${pShared1}/files`, { headers: { authorization: `Bearer ${apiKey}` } });
  assert.notEqual(keyCheck2.status, 200, "delegated API key loses access immediately on guest removal");
});

test("promoting a project guest to a full shared workspace clears the guest role cap and respects member/restore limits", async () => {
  // Create a shared workspace (members limit: 2 -> Alice + 1 more).
  const ws = ok(await alice.req("POST", "/api/workspaces", { name: "Shared Studio" }), 201).id;
  const pWs = ok(await alice.req("POST", "/api/projects", { title: "Studio Spec", workspace_id: ws }), 201).id;

  // Invite Bob as a project-only viewer on pWs (occupies the 2nd member slot in ws).
  const pInv = ok(await alice.req("POST", `/api/projects/${pWs}/shares/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: pInv.accept_url.split("/invite/")[1] }));
  assert.equal((await bob.req("POST", `/api/projects/${pWs}/artifacts`, { title: "Nope", body: "x" })).status, 403);

  // Even though ws is now at its members limit (2/2), inviting existing guest Bob to join the workspace succeeds.
  const wsInv = ok(await alice.req("POST", `/api/workspaces/${ws}/invites`, { email: "bob@example.test", role: "admin" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: wsInv.accept_url.split("/invite/")[1] }));

  // Bob's prior viewer guest row was cleared on promotion, so he now has full admin access on pWs (can write + list shares).
  ok(await bob.req("POST", `/api/projects/${pWs}/artifacts`, { title: "Admin Note", body: "Promoted!" }), 201);
  ok(await bob.req("GET", `/api/projects/${pWs}/shares`));

  // Restore limit check on Personal workspace (members: 2 -> Alice + 1 guest).
  const pTemp = ok(await alice.req("POST", "/api/projects", { title: "Temp Shared" }), 201).id;
  const bobInv = ok(await alice.req("POST", `/api/projects/${pTemp}/shares/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  ok(await bob.req("POST", "/api/invites/accept", { token: bobInv.accept_url.split("/invite/")[1] }));
  // Delete pTemp -> frees Bob's guest member slot; invite & accept Carol on pShared2 to fill the slot.
  ok(await alice.req("DELETE", `/api/projects/${pTemp}`, { confirm_title: "Temp Shared" }));
  const carolInv = ok(await alice.req("POST", `/api/projects/${pShared2}/shares/invites`, { email: "carol@example.test", role: "viewer" }), 201);
  ok(await carol.req("POST", "/api/invites/accept", { token: carolInv.accept_url.split("/invite/")[1] }));
  // Restoring pTemp would reinstate Bob as a 3rd member (Alice + Carol + Bob > 2) -> refused with 402 limit_reached.
  const restoreBlocked = await alice.req("POST", `/api/projects/${pTemp}/restore`);
  assert.equal(restoreBlocked.status, 402, JSON.stringify(restoreBlocked.body));
  assert.equal(restoreBlocked.body.error.limit, "members");
  // Remove Carol to free the slot -> restore now succeeds!
  const carolMe = ok(await carol.req("GET", "/api/me")).principal.id;
  ok(await alice.req("DELETE", `/api/projects/${pShared2}/shares/members/${carolMe}`));
  ok(await alice.req("POST", `/api/projects/${pTemp}/restore`));
  // Clean up Bob's guest access on pTemp so the browser test starts with a free guest slot.
  const bobMe = ok(await bob.req("GET", "/api/me")).principal.id;
  ok(await alice.req("DELETE", `/api/projects/${pTemp}/shares/members/${bobMe}`));
});

test("browser UI: Alice shares a Personal project via Share button; Bob accepts and sees it under Shared with me", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const ctxA = await browser.createBrowserContext();
  const ctxB = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const errors = [];
  for (const p of [pageA, pageB]) {
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  }
  const [acn, acv] = alice.cookie.split("=");
  const [bcn, bcv] = bob.cookie.split("=");
  await pageA.setCookie({ name: acn, value: acv, url: APP });
  await pageB.setCookie({ name: bcn, value: bcv, url: APP });
  try {
    await pageA.goto(`${APP}/#/p/${pShared1}`);
    await pageA.waitForSelector(".page-head");
    await pageA.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Share" && !b.hidden));
    await pageA.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Share").click());

    await pageA.waitForSelector('.share-panel input[type="email"]', { visible: true });
    await pageA.type('.share-panel input[type="email"]', "bob@example.test");
    await pageA.select('.share-panel select[aria-label="Access level"]', "member");
    await pageA.click('.share-panel form button[type="submit"]');
    await pageA.waitForSelector('.share-panel input[aria-label="Invitation link"]', { visible: true });
    const inviteUrl = await pageA.$eval('.share-panel input[aria-label="Invitation link"]', (i) => i.value);
    assert.match(inviteUrl, /\/invite\/pinv_/);

    // Bob opens the invite URL, accepts, lands in Family Plans, then checks Projects -> Shared with me.
    await pageB.goto(inviteUrl);
    await pageB.waitForFunction(() => /Join project Family Plans/.test(document.querySelector("h1")?.textContent || ""));
    await pageB.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Accept & open/.test(b.textContent)).click());
    await pageB.waitForFunction((pid) => location.hash.startsWith(`#/p/${pid}`), {}, pShared1);
    await pageB.waitForSelector(".list li");

    await pageB.goto(`${APP}/#/projects`);
    await pageB.waitForFunction(() => [...document.querySelectorAll(".ws-group h2")].some((h) => h.textContent.trim() === "Shared with me"));
    const sharedText = await pageB.evaluate(() => [...document.querySelectorAll(".ws-group")].find((s) => s.querySelector("h2")?.textContent.trim() === "Shared with me")?.textContent || "");
    assert.match(sharedText, /Family Plans/);
    assert.deepEqual(errors, []);
  } finally { await ctxA.close(); await ctxB.close(); }
});
