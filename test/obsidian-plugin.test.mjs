// Obsidian plugin (integrations/obsidian): the inbox mirror and "Send to Agent Library" engines against the real
// Worker (local wrangler dev, /v1 with API keys). The vault is an in-memory stand-in for Obsidian's; the Obsidian
// UI glue (main.ts) is not exercised here. Synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, key, sha256 } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";
import { makePng } from "./make-fixtures.mjs";
import { LibraryClient, ApiError } from "../integrations/obsidian/src/api.ts";
import { InboxMirror } from "../integrations/obsidian/src/inbox.ts";
import { pushNote, linkUpdate, applyLink } from "../integrations/obsidian/src/push.ts";
import { readLinkFields, stripLinkFields as stripped } from "../integrations/obsidian/src/frontmatter.ts";
import { MemoryVault } from "../integrations/obsidian/src/vault.ts";

const PORT = SERVER_PORTS["obsidian-plugin"];
const API = `http://127.0.0.1:${PORT}`, APP = `http://localhost:${PORT}`;
const P = "obs-inbox", W = "obs-push";
const ROOT = "Agent Library/Inbox";
let s, owner, readKey, rwKey;

const fetchTransport = async (req) => {
  const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  const buf = await r.arrayBuffer();
  return { status: r.status, headers: Object.fromEntries(r.headers), text: async () => new TextDecoder().decode(buf), bytes: async () => buf };
};
const client = (secret, opts = {}) => new LibraryClient(API, () => secret, opts.transport ?? fetchTransport, opts.sleep, opts.maxRetries);
const art = (pid, id) => `/api/projects/${pid}/artifacts/${id}`;

async function ownerDoc(pid, title, body, folder) {
  const r = await owner.req("POST", `/api/projects/${pid}/artifacts`, { title, body, ...(folder ? { folder } : {}) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.artifact_id;
}
async function ownerSave(pid, id, body) {
  const cur = (await owner.req("GET", art(pid, id))).body;
  const r = await owner.req("PUT", art(pid, id), { expected_revision: cur.revision.rev, body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.revision;
}
async function ownerMeta(pid, id, patch) {
  // The owner's document GET 404s in the trash, so find the meta version in the matching list.
  const list = (await owner.req("GET", `/api/projects/${pid}/artifacts${patch.trashed === false ? "?trashed=1" : ""}`)).body.artifacts;
  const cur = list.find((a) => a.id === id);
  assert.ok(cur, `artifact ${id} not listed`);
  const r = await owner.req("PATCH", art(pid, id), { expected_meta_version: cur.meta_version, ...patch });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}
async function upload(pid, title, mime, bytes) {
  const b = await owner.req("POST", `/api/projects/${pid}/uploads`, { title, mime, size: bytes.length, sha256: sha256(bytes) }, { idem: key("ub") });
  assert.ok([200, 201].includes(b.status), JSON.stringify(b.body));
  const put = await owner.req("PUT", b.body.put_url, undefined, { raw: bytes, headers: { "content-type": "application/octet-stream" } });
  assert.ok([200, 201].includes(put.status), JSON.stringify(put.body));
  const f = await owner.req("POST", `/api/projects/${pid}/uploads/${b.body.upload_id}/finish`, {}, { idem: key("uf") });
  assert.ok([200, 201].includes(f.status), JSON.stringify(f.body));
  return f.body.artifact_id;
}
// A vault note as push sees it: a stable path and creation time per title (the note's identity).
const asNote = (title, text, path = `Notes/${title}.md`, created = 1_700_000_000_000) => ({ title, text, path, created });
const newMirror = (vault, state = { cursor: null, items: {} }, secret = readKey) => {
  let saves = 0;
  const m = new InboxMirror(client(secret), vault, P, ROOT, state, async () => { saves++; });
  return Object.assign(m, { saves: () => saves });
};

before(async () => {
  s = await startServer("obsidian-plugin", PORT, {
    vars: { MCP_HOST: `127.0.0.1:${PORT}`, APP_HOST: `localhost:${PORT}`, RATE_READS_PER_MIN: "100000", RATE_WRITES_PER_MIN: "100000", RATE_AUTHFAIL_PER_MIN: "100000" },
    readyBase: APP,
  });
  owner = await s.loginAt(APP);
  for (const [id, title] of [[P, "Inbox"], [W, "Push"]]) assert.equal((await owner.req("POST", "/api/projects", { id, title })).status, 201);
  const mk = async (projects) => (await owner.req("POST", "/api/api-keys", { label: "Obsidian test", lifetime_days: 1, projects })).body.secret;
  readKey = await mk([{ project_id: P, access: "read" }]);
  rwKey = await mk([{ project_id: P, access: "read_write" }, { project_id: W, access: "read_write" }]);
});
after(async () => { await s?.stop(); });

test("inbox: first sync mirrors Markdown and images into folders, skips other kinds, and records links", async () => {
  const plan = await ownerDoc(P, "Launch plan", "# Launch\n\n- [ ] ship\n");
  const q1 = await ownerDoc(P, "Q1: summary", "Numbers", "Reports/2026");
  const png = makePng(8, 8);
  const img = await upload(P, "chart", "image/png", png);
  await owner.req("POST", `/api/projects/${P}/artifacts`, { title: "Page", body: "<p>x</p>", kind: "html" });

  const vault = new MemoryVault();
  const m = newMirror(vault);
  const r = await m.sync();
  assert.equal(r.resynced, true);
  assert.equal(r.written, 3);
  assert.equal(r.skipped, 1, "HTML is not mirrored");
  const planText = await vault.readText(`${ROOT}/Launch plan.md`);
  assert.ok(planText.endsWith("# Launch\n\n- [ ] ship\n"), "body unchanged after the frontmatter");
  const link = readLinkFields(planText);
  assert.deepEqual([link.project, link.id, link.revision], [P, plan, 1]);
  assert.equal(link.url, `${APP}/p/${P}/a/${plan}`);
  assert.ok(await vault.exists(`${ROOT}/Reports/2026/Q1- summary.md`), "nested folder, unsafe ':' replaced");
  assert.equal(sha256(Buffer.from(await vault.readBinary(`${ROOT}/chart.png`))), sha256(png), "image bytes exact");
  assert.ok(m.state.cursor, "checkpoint saved");
  assert.equal(Object.keys(m.state.items).sort().join(), [plan, q1, img].sort().join());

  const again = await m.sync();
  assert.deepEqual([again.written, again.moved, again.removed, again.resynced], [0, 0, 0, false], "no changes, no work");
});

test("inbox: polling applies edits, renames, folder moves, trash and restore", async () => {
  const vault = new MemoryVault();
  const m = newMirror(vault);
  await m.sync();
  const id = await ownerDoc(P, "Draft", "v1");
  let r = await m.sync();
  assert.equal(r.resynced, false); assert.equal(r.written, 1);
  assert.ok((await vault.readText(`${ROOT}/Draft.md`)).endsWith("v1"));

  await ownerSave(P, id, "v2");
  r = await m.sync();
  assert.equal(r.written, 1);
  assert.ok((await vault.readText(`${ROOT}/Draft.md`)).endsWith("v2"));
  assert.equal(readLinkFields(await vault.readText(`${ROOT}/Draft.md`)).revision, 2);

  await ownerMeta(P, id, { title: "Final", folder: "Done" });
  r = await m.sync();
  assert.equal(r.moved, 1);
  assert.ok(!(await vault.exists(`${ROOT}/Draft.md`)));
  assert.ok((await vault.readText(`${ROOT}/Done/Final.md`)).endsWith("v2"));

  await ownerMeta(P, id, { trashed: true });
  r = await m.sync();
  assert.equal(r.removed, 1);
  assert.ok(!(await vault.exists(`${ROOT}/Done/Final.md`)));
  assert.deepEqual(vault.trashed, [`${ROOT}/Done/Final.md`], "removed to the trash, not deleted");
  assert.equal(m.state.items[id], undefined);

  await ownerMeta(P, id, { trashed: false });
  r = await m.sync();
  assert.equal(r.written, 1);
  assert.ok(await vault.exists(`${ROOT}/Done/Final.md`));
});

test("inbox: local edits are never overwritten or deleted; they're kept as a copy", async () => {
  const vault = new MemoryVault();
  const m = newMirror(vault);
  const id = await ownerDoc(P, "Shared", "agent v1");
  await m.sync();
  const path = `${ROOT}/Shared.md`;
  await vault.writeText(path, (await vault.readText(path)) + "\nmy local thought\n");
  await ownerSave(P, id, "agent v2");
  let r = await m.sync();
  assert.deepEqual(r.keptLocal, [`${ROOT}/Shared (local edit).md`]);
  assert.ok((await vault.readText(`${ROOT}/Shared (local edit).md`)).includes("my local thought"));
  assert.ok((await vault.readText(path)).endsWith("agent v2"));

  await vault.writeText(path, "edited again");
  await ownerMeta(P, id, { trashed: true });
  r = await m.sync();
  assert.deepEqual(r.keptLocal, [`${ROOT}/Shared (local edit 2).md`], "a trashed doc with local edits is kept, numbered");
  assert.equal(await vault.readText(`${ROOT}/Shared (local edit 2).md`), "edited again");
  assert.equal(vault.trashed.length, 0);
});

test("inbox: a lost or forged cursor falls back to a race-safe full reconcile", async () => {
  const vault = new MemoryVault();
  const m = newMirror(vault);
  await m.sync();
  const before = Object.keys(m.state.items).length;
  m.state.cursor = "pc1.forged.cursor";
  const gone = Object.keys(m.state.items)[0];
  await ownerMeta(P, gone, { trashed: true });
  const id = await ownerDoc(P, "After reset", "x");
  const r = await m.sync();
  assert.equal(r.resynced, true);
  assert.ok(m.state.items[id], "new doc picked up by the reconcile");
  assert.equal(m.state.items[gone], undefined, "trashed doc dropped by the reconcile");
  assert.equal(Object.keys(m.state.items).length, before);
  assert.notEqual(m.state.cursor, "pc1.forged.cursor");
  await ownerMeta(P, gone, { trashed: false });
});

test("inbox: turning a mirror off and on again adopts its existing files instead of duplicating them", async () => {
  const vault = new MemoryVault();
  await newMirror(vault).sync();
  const files = [...vault.files.keys()].sort();
  const r = await newMirror(vault).sync(); // fresh state, same vault
  assert.deepEqual([...vault.files.keys()].sort(), files, "no '(abc123)' duplicates");
  assert.equal(r.keptLocal.length, 0);
});

test("inbox: a file edited while the mirror was off is kept, not overwritten, when adopted again", async () => {
  const vault = new MemoryVault();
  const id = await ownerDoc(P, "Offline edit", "agent v1");
  await newMirror(vault).sync();
  const path = `${ROOT}/Offline edit.md`;
  await vault.writeText(path, (await vault.readText(path)).replace("agent v1", "my edit while off"));
  await ownerSave(P, id, "agent v2");
  const r = await newMirror(vault).sync(); // fresh state: adoption path
  assert.deepEqual(r.keptLocal, [`${ROOT}/Offline edit (local edit).md`]);
  assert.ok((await vault.readText(`${ROOT}/Offline edit (local edit).md`)).includes("my edit while off"));
  assert.ok((await vault.readText(path)).endsWith("agent v2"));
});

test("inbox: same-titled documents never write over an untracked or edited suffixed file", async () => {
  const vault = new MemoryVault();
  const a = await ownerDoc(P, "Twin", "first");
  const b = await ownerDoc(P, "Twin", "second");
  await newMirror(vault).sync();
  const twins = [...vault.files.keys()].filter((p) => p.startsWith(`${ROOT}/Twin`)).sort();
  assert.equal(twins.length, 2, twins.join());
  // Edit both while the mirror is off, plus a stray user file with a would-be suffixed name.
  for (const p of twins) await vault.writeText(p, (await vault.readText(p)) + "\nuser line\n");
  const stray = `${ROOT}/Twin (${b.slice(-6)}) (x).md`;
  await vault.writeText(stray, "unrelated");
  await ownerSave(P, a, "first v2"); await ownerSave(P, b, "second v2");
  await newMirror(vault).sync();
  const kept = [...vault.files.keys()].filter((p) => p.includes("(local edit)"));
  assert.equal(kept.length, 2, "both edited twins kept");
  for (const p of kept) assert.ok((await vault.readText(p)).includes("user line"));
  assert.equal(await vault.readText(stray), "unrelated");
});

test("inbox: a reconcile asks about unlisted items instead of trashing them", async () => {
  const vault = new MemoryVault();
  const id = await ownerDoc(P, "Listed later", "x");
  const m = newMirror(vault);
  await m.sync();
  // Simulate paging skipping a live row: the listing omits it once.
  const realList = m["api"].listFiles.bind(m["api"]);
  m["api"].listFiles = async (pid, c) => { const r = await realList(pid, c); return { ...r, files: r.files.filter((f) => f.id !== id) }; };
  m.state.cursor = null;
  const r = await m.sync();
  assert.equal(r.removed, 0);
  assert.ok(m.state.items[id] && (await vault.exists(m.state.items[id].path)), "still mirrored");
});

test("push: two different notes with the same title and text create two documents", async () => {
  const api = client(rwKey);
  const deps = { api, confirmOverwrite: async () => true, confirmRecreate: async () => true };
  const a = await pushNote(deps, asNote("Standup", "# Standup\n", "Meetings/Mon/Standup.md", 1), { projectId: W, folder: "" });
  const b = await pushNote(deps, asNote("Standup", "# Standup\n", "Meetings/Tue/Standup.md", 2), { projectId: W, folder: "" });
  assert.equal(a.kind, "created"); assert.equal(b.kind, "created");
  assert.notEqual(a.id, b.id);
  const again = await pushNote(deps, asNote("Standup", "# Standup\n", "Meetings/Mon/Standup.md", 1), { projectId: W, folder: "" });
  assert.equal(again.id, a.id, "a retry of the same note replays");
});

test("push: a linked note goes back to its own project", async () => {
  const { targetProjectFor } = await import("../integrations/obsidian/src/push.ts");
  const linked = applyLink("x", { project: P, id: "art_1", revision: 1 });
  assert.equal(targetProjectFor(linked, [P, W], W), P);
  assert.equal(targetProjectFor(linked, [W], W), W, "no write access to its project: use the default");
  assert.equal(targetProjectFor("plain", [P, W], W), W);
});

test("inbox: a pushed inbox note becomes the mirror's own only if it still holds what was sent", async () => {
  const vault = new MemoryVault();
  const id = await ownerDoc(P, "Pushed back", "v1");
  const m = newMirror(vault);
  await m.sync();
  const path = m.state.items[id].path;
  const sent = (await vault.readText(path)).replace("v1", "mine");
  const { sha256Hex } = await import("../integrations/obsidian/src/api.ts");
  const sentHash = await sha256Hex(stripped(sent));
  await vault.writeText(path, sent + "\ntyped during the push\n");
  await m.notePushed(id, 2, sentHash);
  await ownerSave(P, id, "agent v3");
  const r = await m.sync();
  assert.equal(r.keptLocal.length, 1, "unsent typing kept");
  assert.ok((await vault.readText(r.keptLocal[0])).includes("typed during the push"));
});

test("inbox: a revoked key fails loudly and leaves the vault alone", async () => {
  const k = (await owner.req("POST", "/api/api-keys", { label: "revoke me", lifetime_days: 1, projects: [{ project_id: P, access: "read" }] })).body;
  const vault = new MemoryVault();
  const m = newMirror(vault, undefined, k.secret);
  await m.sync();
  const files = new Map(vault.files);
  assert.equal((await owner.req("POST", `/api/api-keys/${k.id}/revoke`, {})).status, 200);
  await ownerDoc(P, "Unseen", "x");
  await assert.rejects(m.sync(), (e) => e instanceof ApiError && e.status === 401);
  assert.deepEqual([...vault.files.keys()], [...files.keys()]);
  assert.equal(vault.trashed.length, 0, "an auth failure is never mistaken for an empty project");
});

test("push: create, update, no-op, folder and link fields; library copy has no plugin keys", async () => {
  const api = client(rwKey);
  const deps = { api, confirmOverwrite: async () => assert.fail("no conflict expected"), confirmRecreate: async () => assert.fail("no recreate expected") };
  let note = "---\ntags: [idea]\n---\n# Idea\n\nFirst draft\n";
  let o = await pushNote(deps, asNote("Idea", note), { projectId: W, folder: "From Obsidian/Ideas" });
  assert.equal(o.kind, "created"); assert.equal(o.revision, 1);
  assert.equal(o.url, `${APP}/p/${W}/a/${o.id}`);
  note = applyLink(note, linkUpdate(W, o));
  const lib = (await owner.req("GET", art(W, o.id))).body;
  assert.equal(lib.body, "---\ntags: [idea]\n---\n# Idea\n\nFirst draft\n", "exactly the note, minus the plugin's keys");
  assert.equal(lib.artifact.folder, "From Obsidian/Ideas");

  note = note.replace("First draft", "Second draft");
  o = await pushNote(deps, asNote("Idea", note), { projectId: W, folder: "ignored for linked notes" });
  assert.equal(o.kind, "updated"); assert.equal(o.revision, 2);
  note = applyLink(note, linkUpdate(W, o));
  assert.equal(readLinkFields(note).revision, 2);
  const hist = (await owner.req("GET", art(W, o.id) + "/history")).body;
  assert.equal(hist.revisions[0].change_note, "Sent from Obsidian");

  // A retry whose response was lost (link fields not written back) replays the stored result: no new version.
  const lost = applyLink(note, { revision: 1 });
  o = await pushNote(deps, asNote("Idea", lost), { projectId: W, folder: "" });
  assert.equal(o.kind, "updated"); assert.equal(o.revision, 2);
  assert.equal((await owner.req("GET", art(W, o.id))).body.revision.rev, 2);
  // Same text pushed from another device (different base revision, so no replay): relinked, still no new version.
  await ownerSave(W, o.id, "agent edit");
  const back = await ownerSave(W, o.id, stripped(note));
  o = await pushNote(deps, asNote("Idea", applyLink(note, { revision: 2 })), { projectId: W, folder: "" });
  assert.equal(o.kind, "unchanged"); assert.equal(o.revision, back);
  assert.equal((await owner.req("GET", art(W, o.id))).body.revision.rev, back);
});

test("push: a library edit since the last push asks before replacing; cancel changes nothing", async () => {
  const api = client(rwKey);
  let asked = null;
  const deps = (answer) => ({ api, confirmOverwrite: async (i) => { asked = i; return answer; }, confirmRecreate: async () => false });
  let note = "mine v1";
  let o = await pushNote(deps(true), asNote("Contested", note), { projectId: W, folder: "" });
  note = applyLink(note, linkUpdate(W, o));
  await ownerSave(W, o.id, "agent edit");

  const mine = note.replace("mine v1", "mine v2");
  o = await pushNote(deps(false), asNote("Contested", mine), { projectId: W, folder: "" });
  assert.equal(o.kind, "cancelled");
  assert.deepEqual([asked.yourRevision, asked.libraryRevision], [1, 2]);
  assert.equal((await owner.req("GET", art(W, readLinkFields(note).id))).body.body, "agent edit");

  o = await pushNote(deps(true), asNote("Contested", mine), { projectId: W, folder: "" });
  assert.equal(o.kind, "updated"); assert.equal(o.revision, 3);
  assert.equal((await owner.req("GET", art(W, o.id))).body.body, "mine v2");
});

test("push: a trashed target asks before sending as new", async () => {
  const api = client(rwKey);
  let note = "doc";
  let o = await pushNote({ api, confirmOverwrite: async () => true, confirmRecreate: async () => true }, asNote("Temp", note), { projectId: W, folder: "" });
  note = applyLink(note, linkUpdate(W, o));
  const first = o.id;
  await ownerMeta(W, first, { trashed: true });
  o = await pushNote({ api, confirmOverwrite: async () => true, confirmRecreate: async () => false }, asNote("Temp", note), { projectId: W, folder: "" });
  assert.equal(o.kind, "cancelled");
  o = await pushNote({ api, confirmOverwrite: async () => true, confirmRecreate: async () => true }, asNote("Temp", note), { projectId: W, folder: "" });
  assert.equal(o.kind, "created"); assert.notEqual(o.id, first);
});

test("push: a document that requires review becomes a proposal; the link keeps the published revision", async () => {
  const api = client(rwKey);
  const deps = { api, confirmOverwrite: async () => true, confirmRecreate: async () => true };
  let note = "reviewed v1";
  let o = await pushNote(deps, asNote("Policy", note), { projectId: W, folder: "" });
  note = applyLink(note, linkUpdate(W, o));
  const r = await owner.req("PUT", art(W, o.id) + "/review-mode", { mode: "required", expected_revision: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  o = await pushNote(deps, asNote("Policy", note.replace("v1", "v2")), { projectId: W, folder: "" });
  assert.equal(o.kind, "pending_review"); assert.match(o.proposal, /^prp_/);
  const fields = linkUpdate(W, o, 1);
  assert.equal(fields.revision, 1); assert.equal(fields.proposal, o.proposal);
  assert.equal((await owner.req("GET", art(W, o.id))).body.body, "reviewed v1", "readers still see the approved version");
});

test("a read-only key can't push", async () => {
  await assert.rejects(pushNote({ api: client(readKey), confirmOverwrite: async () => true, confirmRecreate: async () => true },
    asNote("Nope", "x"), { projectId: P, folder: "" }), (e) => e instanceof ApiError && e.status === 403);
});

test("429s are retried with the same idempotency key, honouring Retry-After", async () => {
  const seen = [], slept = [];
  let n = 0;
  const flaky = async (req) => {
    seen.push(req.headers["idempotency-key"]);
    if (n++ < 2) return { status: 429, headers: { "retry-after": "7" }, text: async () => JSON.stringify({ error: { code: "rate_limited", message: "slow" } }), bytes: async () => new ArrayBuffer(0) };
    return fetchTransport(req);
  };
  const api = client(rwKey, { transport: flaky, sleep: async (ms) => { slept.push(ms); } });
  const o = await pushNote({ api, confirmOverwrite: async () => true, confirmRecreate: async () => true }, asNote("Retry", "r"), { projectId: W, folder: "" });
  assert.equal(o.kind, "created");
  assert.deepEqual(slept, [7000, 7000]);
  assert.equal(new Set(seen).size, 1, "every attempt used the same key");
});
