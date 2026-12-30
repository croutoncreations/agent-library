// Cross-project and cross-workspace document/file move and copy (Priority 3).
// Covers: latest-only default, include_history, binary R2 ownership & dedup across project purge,
// permissions (viewer/member/non-member/suspended/agent), plan limits (items_per_project, storage_bytes, file_bytes),
// concurrency/idempotency, and real Chrome UI (collapsed Advanced toggle). Synthetic fixtures only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildWorker } from "../scripts/build.mjs";
import { LOCAL_CONFIG, ROOT, startServer } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PUPPETEER = `${process.env.HOME}/.npm-packages/lib/node_modules/puppeteer`;
const haveChrome = existsSync(CHROME) && existsSync(PUPPETEER);

const PORT = SERVER_PORTS["transfer-artifact"];
const APP = `http://localhost:${PORT}`;
const PLANS = {
  free: { storage_bytes: 6000, projects: 10, members: 5, pending_invites: 5, agents: 5, owned_workspaces: 3, items_per_project: 10, file_bytes: 2000, max_key_lifetime_days: 90 },
  pro: { storage_bytes: 200000, projects: 50, members: 20, pending_invites: 20, agents: 20, owned_workspaces: 10, items_per_project: 100, file_bytes: 20000, rate_multiplier: 2 },
  tiny: { storage_bytes: 1500, projects: 5, members: 5, pending_invites: 5, agents: 5, owned_workspaces: 3, items_per_project: 2, file_bytes: 500, max_key_lifetime_days: 90 }
};

let s, alice, bob, browser;
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", s.dir, "--json", "--command", q], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))[0].results;
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function uploadBin(user, pid, title, bytes, mime = "application/octet-stream", existing = null) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const sha = sha256(buf);
  const begin = existing
    ? { artifact_id: existing.id, expected_revision: existing.rev, mime, size: buf.length, sha256: sha }
    : { title, mime, size: buf.length, sha256: sha };
  const b = ok(await user.req("POST", `/api/projects/${pid}/uploads`, begin), 201);
  const putRes = await fetch(`${APP}${b.put_url}`, {
    method: "PUT",
    headers: { cookie: user.cookie, "x-csrf-token": user.csrf, "content-type": "application/octet-stream" },
    body: buf
  });
  assert.equal(putRes.status, 200);
  return ok(await user.req("POST", `/api/projects/${pid}/uploads/${b.upload_id}/finish`, {}), 200);
}

let pPersonal, wsShared, pShared, fShared, wsTiny, pTiny, pPurgeSrc;

before(async () => {
  const out = join(ROOT, "tmp", "test-worker-transfer", "index.js");
  await buildWorker({ entry: join(ROOT, "test/fixtures/limits-worker.js"), outfile: out });
  s = await startServer("transfer-artifact", PORT, {
    worker: out,
    readyBase: APP,
    vars: {
      APP_HOST: `localhost:${PORT}`,
      MCP_HOST: `127.0.0.1:${PORT}`,
      APP_CONNECT_ENABLED: "1",
      PLAN_LIMITS: JSON.stringify(PLANS),
      // Positive per-project binary quota (like default self-host) so quotaUsedSql binding in transfer.js is exercised.
      PROJECT_BINARY_BYTES: "4000",
      RATE_AUTHFAIL_PER_MIN: "100000"
    }
  });
  alice = await s.loginAt(APP, "alice", "alice@example.test");
  bob = await s.loginAt(APP, "bob", "bob@example.test");

  // Give Alice's personal workspace Pro plan so we can create larger files to test destination file_bytes limits.
  const aliceWs = ok(await alice.req("GET", "/api/workspaces")).workspaces.find((w) => w.personal);
  sql(`UPDATE workspaces SET plan = 'pro' WHERE id = '${aliceWs.id}'`);

  pPersonal = ok(await alice.req("POST", "/api/projects", { title: "Alice Personal" }), 201).id;
  pPurgeSrc = ok(await alice.req("POST", "/api/projects", { title: "Temp Source" }), 201).id;

  wsShared = ok(await alice.req("POST", "/api/workspaces", { name: "Shared Team" }), 201).id;
  sql(`UPDATE workspaces SET plan = 'pro' WHERE id = '${wsShared}'`);
  pShared = ok(await alice.req("POST", "/api/projects", { title: "Team Docs", workspace_id: wsShared }), 201).id;
  fShared = ok(await alice.req("POST", `/api/projects/${pShared}/folders`, { name: "Imported" }), 201).id;

  // Invite Bob as viewer to Shared Team.
  const inv = ok(await alice.req("POST", `/api/workspaces/${wsShared}/invites`, { email: "bob@example.test", role: "viewer" }), 201);
  const tok = inv.accept_url.split("/invite/")[1];
  ok(await bob.req("POST", "/api/invites/accept", { token: tok }));

  // Tiny-plan workspace owned by Alice for limit tests.
  wsTiny = ok(await alice.req("POST", "/api/workspaces", { name: "Tiny Plan" }), 201).id;
  sql(`UPDATE workspaces SET plan = 'tiny' WHERE id = '${wsTiny}'`);
  pTiny = ok(await alice.req("POST", "/api/projects", { title: "Tiny Project", workspace_id: wsTiny }), 201).id;

  if (haveChrome) browser = await require(PUPPETEER).launch({ executablePath: CHROME, headless: true, args: ["--no-first-run"] });
});
after(async () => { await browser?.close(); await s?.stop(); });

test("copy across workspaces defaults to latest version only; move with include_history preserves all versions and trashes source", async () => {
  const c = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts`, { title: "Trip Plan", body: "# Version 1\nalpha\n" }), 201);
  const aid = c.artifact_id;
  ok(await alice.req("PUT", `/api/projects/${pPersonal}/artifacts/${aid}`, { expected_revision: 1, body: "# Version 2\nbeta\n" }));
  ok(await alice.req("PUT", `/api/projects/${pPersonal}/artifacts/${aid}`, { expected_revision: 2, body: "# Version 3\ngamma unique_transfer_token\n" }));

  // Default copy: latest version only (include_history omitted -> false).
  const copy = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${aid}/transfer`, {
    mode: "copy",
    destination_project_id: pShared,
    destination_folder_id: fShared
  }), 201);
  assert.equal(copy.mode, "copy");
  assert.equal(copy.project_id, pShared);
  assert.equal(copy.folder_id, fShared);
  assert.equal(copy.versions_copied, 1);
  assert.equal(copy.include_history, false);
  assert.equal(copy.source_trashed, false);

  const copiedDoc = ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${copy.artifact_id}`));
  assert.equal(copiedDoc.body, "# Version 3\ngamma unique_transfer_token\n");
  assert.equal(copiedDoc.revision.rev, 1);
  const copiedHist = ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${copy.artifact_id}/history`));
  assert.equal(copiedHist.revisions.length, 1);

  // Source is still live and untouched.
  const srcCheck = ok(await alice.req("GET", `/api/projects/${pPersonal}/artifacts/${aid}`));
  assert.equal(srcCheck.artifact.trashed, false);
  assert.equal(srcCheck.revision.rev, 3);

  // Move with include_history: true (idempotent retry check too).
  const idem = "transfer-move-hist-1";
  const moveReq = {
    mode: "move",
    destination_project_id: pShared,
    destination_folder_id: fShared,
    title: "Trip Plan (Moved)",
    include_history: true,
    expected_revision: 3,
    expected_meta_version: 1
  };
  const moved = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${aid}/transfer`, moveReq, { headers: { "idempotency-key": idem } }), 201);
  const replay = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${aid}/transfer`, moveReq, { headers: { "idempotency-key": idem } }), 201);
  assert.equal(replay.artifact_id, moved.artifact_id, "idempotent replay returns same artifact");
  assert.equal(moved.versions_copied, 3);
  assert.equal(moved.include_history, true);
  assert.equal(moved.source_trashed, true);

  const movedHist = ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${moved.artifact_id}/history`));
  assert.equal(movedHist.revisions.length, 3);
  assert.equal(ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${moved.artifact_id}?rev=1`)).body, "# Version 1\nalpha\n");
  assert.equal(ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${moved.artifact_id}?rev=3`)).body, "# Version 3\ngamma unique_transfer_token\n");

  // Source is now trashed and removed from source active list.
  const srcList = ok(await alice.req("GET", `/api/projects/${pPersonal}/artifacts`));
  assert.equal(srcList.artifacts.find((a) => a.id === aid), undefined);
  const srcTrash = ok(await alice.req("GET", `/api/projects/${pPersonal}/artifacts?trashed=1`));
  assert.ok(srcTrash.artifacts.find((a) => a.id === aid));

  // Destination is searchable and moved-out source is unindexed from source project search.
  const search = ok(await alice.req("GET", `/api/search?query=unique_transfer_token&project_ids=${pShared}`));
  assert.ok(search.results.some((r) => r.artifact_id === moved.artifact_id));
  const srcSearch = ok(await alice.req("GET", `/api/search?query=unique_transfer_token&project_ids=${pPersonal}`));
  assert.equal(srcSearch.results.some((r) => r.artifact_id === aid), false, "trashed source removed from search");
});

test("binary transfer copies R2 blobs under destination prefix, dedups shared revision blobs, and survives source project purge", async () => {
  const bytes1 = Buffer.from("synthetic-binary-v1-" + "A".repeat(400));
  const bytes2 = Buffer.from("synthetic-binary-v2-" + "B".repeat(450));
  const u1 = await uploadBin(alice, pPurgeSrc, "asset.bin", bytes1);
  await uploadBin(alice, pPurgeSrc, "asset.bin", bytes2, "application/octet-stream", { id: u1.artifact_id, rev: 1 });
  // Restore v1 as v3 so rev 1 and rev 3 share one blob_key in the source project.
  ok(await alice.req("POST", `/api/projects/${pPurgeSrc}/artifacts/${u1.artifact_id}/restore`, { expected_revision: 2, from_revision: 1 }));

  const copied = ok(await alice.req("POST", `/api/projects/${pPurgeSrc}/artifacts/${u1.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pShared,
    include_history: true
  }), 201);
  assert.equal(copied.versions_copied, 3);

  const destRevs = sql(`SELECT rev_no, blob_key FROM revisions WHERE artifact_id = '${copied.artifact_id}' ORDER BY rev_no`);
  assert.equal(destRevs.length, 3);
  for (const r of destRevs) assert.ok(r.blob_key.startsWith(`blobs/${pShared}/${copied.artifact_id}/`), `destination owns its R2 key: ${r.blob_key}`);
  assert.equal(destRevs[0].blob_key, destRevs[2].blob_key, "restored rev 3 deduplicates to rev 1's destination blob_key");
  assert.notEqual(destRevs[0].blob_key, destRevs[1].blob_key, "distinct v2 gets its own destination blob_key");

  // Delete and immediately purge the source project, then verify destination bytes still download intact.
  ok(await alice.req("DELETE", `/api/projects/${pPurgeSrc}`, { confirm_title: "Temp Source" }));
  ok(await alice.req("POST", `/api/projects/${pPurgeSrc}/purge`, { confirm_title: "Temp Source" }));
  assert.equal(sql(`SELECT purged_at FROM projects WHERE id = '${pPurgeSrc}'`)[0].purged_at != null, true, "source project purged");

  for (const [rev, expected] of [[1, bytes1], [2, bytes2], [3, bytes1]]) {
    const res = await fetch(`${APP}/api/projects/${pShared}/artifacts/${copied.artifact_id}/content?rev=${rev}`, { headers: { cookie: alice.cookie } });
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(got, expected, `rev ${rev} bytes survive source project purge`);
  }
});

test("permissions: viewer can copy out but cannot move; non-member/viewer destination and agents are refused; stale versions 409", async () => {
  const bobPersonal = ok(await bob.req("POST", "/api/projects", { title: "Bob Personal" }), 201).id;
  const teamDoc = ok(await alice.req("POST", `/api/projects/${pShared}/artifacts`, { title: "Shared Read", body: "Readable by Bob" }), 201).artifact_id;

  // Bob is a viewer on pShared and owner of bobPersonal: can copy, cannot move.
  const bobCopy = ok(await bob.req("POST", `/api/projects/${pShared}/artifacts/${teamDoc}/transfer`, {
    mode: "copy",
    destination_project_id: bobPersonal
  }), 201);
  assert.equal(ok(await bob.req("GET", `/api/projects/${bobPersonal}/artifacts/${bobCopy.artifact_id}`)).body, "Readable by Bob");

  const bobMove = await bob.req("POST", `/api/projects/${pShared}/artifacts/${teamDoc}/transfer`, {
    mode: "move",
    destination_project_id: bobPersonal,
    expected_revision: 1,
    expected_meta_version: 1
  });
  assert.equal(bobMove.status, 403);

  // Bob cannot copy into pShared (viewer on destination).
  const bobIntoShared = await bob.req("POST", `/api/projects/${bobPersonal}/artifacts/${bobCopy.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pShared
  });
  assert.equal(bobIntoShared.status, 403);

  // Bob cannot copy into Alice's personal project (non-member -> 404).
  const bobIntoAlice = await bob.req("POST", `/api/projects/${bobPersonal}/artifacts/${bobCopy.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pPersonal
  });
  assert.equal(bobIntoAlice.status, 404);

  // Stale expected_revision on move returns 409 and leaves source intact.
  const stale = await alice.req("POST", `/api/projects/${pShared}/artifacts/${teamDoc}/transfer`, {
    mode: "move",
    destination_project_id: pPersonal,
    expected_revision: 99,
    expected_meta_version: 1
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "revision_conflict");

  // Agents (legacy bearer token) cannot call /transfer (human-only).
  const g = ok(await alice.req("POST", `/api/projects/${pShared}/grants`, { label: "Bot", can_write: true }), 201);
  const agentRes = await fetch(`${APP}/api/projects/${pShared}/artifacts/${teamDoc}/transfer`, {
    method: "POST",
    headers: { authorization: `Bearer ${g.token}`, "content-type": "application/json", "idempotency-key": "agent-xfer-1" },
    body: JSON.stringify({ mode: "copy", destination_project_id: pPersonal })
  });
  assert.equal(agentRes.status, 403);
});

test("destination plan limits: enforces file_bytes, storage_bytes (including history delta), and items_per_project", async () => {
  // 1. file_bytes (tiny plan allows 500 bytes; source has 800-byte file).
  const bigBin = await uploadBin(alice, pPersonal, "too-big.bin", Buffer.alloc(800, 0x41));
  const rFile = await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${bigBin.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pTiny
  });
  assert.equal(rFile.status, 413);
  assert.equal(rFile.body.error.limit, "file_bytes");

  // 2. storage_bytes (tiny plan allows 1500 bytes): 3 revisions x 700 bytes = 2100 bytes fails with history,
  //    but succeeds with latest-only (700 bytes)!
  const d = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts`, { title: "MultiVer", body: "x".repeat(700) }), 201).artifact_id;
  ok(await alice.req("PUT", `/api/projects/${pPersonal}/artifacts/${d}`, { expected_revision: 1, body: "y".repeat(700) }));
  ok(await alice.req("PUT", `/api/projects/${pPersonal}/artifacts/${d}`, { expected_revision: 2, body: "z".repeat(700) }));

  const rHist = await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${d}/transfer`, {
    mode: "copy",
    destination_project_id: pTiny,
    include_history: true
  });
  assert.equal(rHist.status, 402);
  assert.equal(rHist.body.error.limit, "storage_bytes");

  // Latest-only (700 bytes) fits in tiny workspace!
  ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${d}/transfer`, {
    mode: "copy",
    destination_project_id: pTiny
  }), 201);

  // 3. items_per_project (tiny plan allows 2 items; fill slot 2, then 3rd transfer is refused with 402).
  ok(await alice.req("POST", `/api/projects/${pTiny}/artifacts`, { title: "Slot 2", body: "ok" }), 201);
  const rItems = await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${d}/transfer`, {
    mode: "copy",
    destination_project_id: pTiny
  });
  assert.equal(rItems.status, 402);
  assert.equal(rItems.body.error.limit, "items_per_project");

  // 4. PROJECT_BINARY_BYTES (4000 bytes per project): a 2500-byte binary fits into a fresh project, then a second 2500-byte copy fails with 413 quota_exceeded.
  const pQuota = ok(await alice.req("POST", "/api/projects", { title: "Quota Target", workspace_id: wsShared }), 201).id;
  const bin2500 = await uploadBin(alice, pPersonal, "chunk.bin", Buffer.alloc(2500, 0x42));
  ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${bin2500.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pQuota
  }), 201);
  const rOverQuota = await alice.req("POST", `/api/projects/${pPersonal}/artifacts/${bin2500.artifact_id}/transfer`, {
    mode: "copy",
    destination_project_id: pQuota
  });
  assert.equal(rOverQuota.status, 413);
  assert.equal(rOverQuota.body.error.code, "quota_exceeded");
});

test("browser UI: Move/Copy box defaults to latest-only with Advanced collapsed, and moves across workspaces", { skip: !haveChrome && "Chrome not installed" }, async () => {
  const doc = ok(await alice.req("POST", `/api/projects/${pPersonal}/artifacts`, { title: "UI Move Doc", body: "# V1\n" }), 201).artifact_id;
  ok(await alice.req("PUT", `/api/projects/${pPersonal}/artifacts/${doc}`, { expected_revision: 1, body: "# V2 Latest\n" }));

  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
  const [cn, cv] = alice.cookie.split("=");
  await page.setCookie({ name: cn, value: cv, url: APP });
  try {
    await page.goto(`${APP}/#/p/${pPersonal}/a/${doc}`);
    await page.waitForSelector(".transfer-box summary");

    // Open Move or copy box and wait for the workspace -> project -> folder tree to load.
    await page.click(".transfer-box > summary");
    await page.waitForSelector(`.xfer-tree button[data-project-id="${pShared}"]`, { visible: true });

    // Verify agreed default: Advanced is collapsed, Include full version history is unchecked, and workspace groups appear in the tree.
    const advState = await page.evaluate(() => ({
      advOpen: document.querySelector(".xfer-adv").open,
      includeHistory: document.querySelector(".xfer-adv input[type=checkbox]").checked,
      workspaces: [...document.querySelectorAll(".xfer-tree .xfer-ws .xfer-pick-name")].map((el) => el.textContent.trim())
    }));
    assert.equal(advState.advOpen, false, "Advanced toggle is collapsed by default");
    assert.equal(advState.includeHistory, false, "latest-only is default");
    assert.ok(advState.workspaces.includes("Shared Team"), "destination projects grouped by workspace in tree");

    // Pressing Enter inside the tree filter input never accidentally submits the Move form.
    await page.type('.xfer-search input[type=search]', "Imported");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => location.hash), `#/p/${pPersonal}/a/${doc}`, "Enter in tree search does not submit move");
    await page.evaluate(() => { const i = document.querySelector('.xfer-search input[type=search]'); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); });

    // Copy latest version into Shared Team -> Team Docs -> Imported folder via the tree picker.
    await page.evaluate(() => [...document.querySelectorAll(".xfer-mode button")].find((b) => b.textContent.trim() === "Copy").click());
    await page.click(`.xfer-tree button[data-expand-project="${pShared}"]`);
    await page.waitForSelector(`.xfer-tree button[data-folder-id="${fShared}"]`, { visible: true });
    await page.click(`.xfer-tree button[data-folder-id="${fShared}"]`);
    const pathSummary = await page.$eval(".xfer-path", (el) => el.textContent);
    assert.match(pathSummary, /Shared Team/);
    assert.match(pathSummary, /Team Docs/);
    assert.match(pathSummary, /Imported/);
    await page.click(".xfer-form button[type=submit]");
    await page.waitForFunction(() => /Copied to Team Docs \(1 version\)/.test(document.querySelector(".xfer-form .msg")?.textContent || ""));

    // Now expand Advanced, check Include full version history, switch to Move, pick Team Docs root, and move to Shared Team.
    await page.evaluate(() => [...document.querySelectorAll(".xfer-mode button")].find((b) => b.textContent.trim() === "Move").click());
    await page.click(`.xfer-tree button[data-project-id="${pShared}"]:not([data-folder-id])`);
    await page.click(".xfer-adv > summary");
    await page.click(".xfer-adv input[type=checkbox]");
    await page.click(".xfer-form button[type=submit]");

    // Navigates straight to the moved artifact in pShared.
    await page.waitForFunction((dest) => location.hash.startsWith(`#/p/${dest}/a/`), {}, pShared);
    const movedId = await page.evaluate(() => location.hash.split("/a/")[1].split("/")[0]);
    const movedHist = ok(await alice.req("GET", `/api/projects/${pShared}/artifacts/${movedId}/history`));
    assert.equal(movedHist.revisions.length, 2, "full history moved when Advanced checkbox enabled");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
