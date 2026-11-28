// App Files history (docs/app-connect.md#history-versions-diff-and-restore): an app reads the history of its own files,
// reads any version's bytes, diffs two versions, restores an old version as a new one, and can pin a replace, delete or
// restore to an exact revision and file id (X-Agentlib-Expected-Revision / -File-Id). Capabilities in GET /v1/app and
// connection-info. Real local wrangler dev, the real App Connect flows (owner consent, code exchange), real HTTP;
// synthetic data only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { startAppConnectServer } from "./fixtures/app-connect-harness.mjs";
import { ROOT, LOCAL_CONFIG } from "./helpers.mjs";
import { makePng } from "./make-fixtures.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const PORT = SERVER_PORTS["app-files-history"];
const PID = "hist-own";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const etagOf = (b) => `"${sha(b)}"`;
const APP_DISABLED = "This app has been disabled by the owner of this library";
let h, owner, n = 0;
const uniq = (p) => `${p}-${++n}-key`;
const sql = (q) => JSON.parse(execFileSync("wrangler", ["d1", "--config", LOCAL_CONFIG, "execute", "DB", "--local", "--persist-to", h.dir, "--json", "--command", q],
  { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, CI: "1", NO_COLOR: "1" } }))[0].results;
const ok = (r, status = 200) => { assert.equal(r.status, status, r.text ?? JSON.stringify(r.body)); return r.json ?? r.body; };
const err = (r, status, code) => { assert.equal(r.status, status, r.text); assert.equal(r.json?.error?.code, code, r.text); };
const TYPE = { md: "text/markdown", html: "text/html", json: "application/json", csv: "text/csv", png: "image/png" };

async function connect({ pid = PID, destination = "new", sharedEdit = false, name } = {}) {
  const label = uniq("hist").replace("-key", "");
  const app = await h.registerApp({ display_name: name ?? `Hist ${label}`, redirect_uris: [`https://${label}.example.test/cb`], origins: [`https://${label}.example.test`] });
  const P = await h.connectPublisher(app, { project_id: pid, destination, ...destination === "new" ? { new_folder_name: label } : {}, ...sharedEdit ? { shared_edit: "1" } : {} });
  return { app, P, tok: P.access_token, origin: `https://${label}.example.test` };
}
async function reply(r) {
  const bytes = Buffer.from(await r.arrayBuffer()), text = bytes.toString(); let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, bytes, text, json };
}
const call = async (tok, method, path, { headers = {}, body } = {}) =>
  reply(await fetch(`${h.api}/app/files/${path}`, { method, headers: { ...tok ? { authorization: `Bearer ${tok}` } : {}, ...headers }, body }));
/** PUT: { create } sends If-None-Match: *, { match } If-Match; headers override (null removes). */
async function put(tok, path, body, { create, match, key = uniq("put"), headers = {} } = {}) {
  const ext = path.split(".").pop();
  const hd = { "content-type": TYPE[ext], "idempotency-key": key, ...create ? { "if-none-match": "*" } : {}, ...match ? { "if-match": match } : {}, ...headers };
  if (ext === "png") hd["x-content-sha256"] = sha(body);
  for (const [k, v] of Object.entries(hd)) if (v === null) delete hd[k];
  return call(tok, "PUT", path, { headers: hd, body });
}
const del = (tok, path, { match, key = uniq("del"), headers = {} } = {}) => call(tok, "DELETE", path, { headers: { "if-match": match, "idempotency-key": key, ...headers } });
const get = (tok, path, headers = {}, method = "GET") => call(tok, method, path, { headers });
const history = (tok, path, q = "") => get(tok, `${path}/history${q}`);
const diff = (tok, path, q = "") => get(tok, `${path}/diff${q}`);
/** POST {path}/restore with JSON { from_revision }; headers override (null removes). */
async function restore(tok, path, from, { match, key = uniq("restore"), headers = {}, body } = {}) {
  const hd = { "content-type": "application/json", "idempotency-key": key, ...match ? { "if-match": match } : {}, ...headers };
  for (const [k, v] of Object.entries(hd)) if (v === null) delete hd[k];
  return call(tok, "POST", `${path}/restore`, { headers: hd, body: body ?? JSON.stringify({ from_revision: from }) });
}
const revsOf = (fileId) => sql(`SELECT COUNT(*) AS n FROM revisions WHERE artifact_id = '${fileId}'`)[0].n;
async function during(send, act) {
  const b = h.pauseBarrier();
  const pending = send({ "x-test-pause-before-batch-ms": "3000", "x-test-pause-tag": b.tag });
  await b.entered;
  await act();
  return pending;
}
/** Keys an app must never see in history output. */
const FORBIDDEN = ["author_id", "id", "client_info", "body", "body_key", "blob_key", "token", "access_token", "refresh_token", "principal_id", "revision_id"];
function noInternals(value, tok) {
  const s = JSON.stringify(value);
  assert.ok(!s.includes(tok), "no token in the answer");
  const walk = (v, where) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${where}[${i}]`));
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { assert.ok(!FORBIDDEN.includes(k), `${where}.${k} must not be sent`); walk(x, `${where}.${k}`); }
  };
  walk(value, "$");
  assert.doesNotMatch(s, /"(?:hum|agt|prn)_[A-Za-z0-9_-]{6,}"/, "no principal ids");
}

const PNG1 = makePng(16, 16), PNG2 = makePng(20, 12);
before(async () => {
  h = await startAppConnectServer({ port: PORT });
  owner = await h.owner();
  ok(await owner.req("POST", "/api/projects", { id: PID, title: "History own" }), 201);
  await connect();
});
after(async () => { await h?.stop(); });

test("create, replace, history: two immutable versions newest first with hashes, who, via, note; no internals", async () => {
  const c = await connect({ name: "Brigade" });
  const v1 = "# Plan\n\none\n", v2 = "# Plan\n\none\ntwo\n";
  const a = (await put(c.tok, "notes/plan.md", v1, { create: true, headers: { "x-agentlib-author": "Chief", "x-agentlib-change-note": "first draft" } })).json.file;
  ok(await put(c.tok, "notes/plan.md", v2, { match: etagOf(v1), headers: { "x-agentlib-author": "R%C3%A9mi", "x-agentlib-change-note": "added two" } }));
  const r = await history(c.tok, "notes/plan.md");
  const hist = ok(r);
  assert.equal(r.headers.get("cache-control"), "private, no-store");
  assert.match(r.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(Object.keys(hist).sort(), ["file", "meta_next_cursor", "meta_versions", "next_cursor", "revisions"]);
  assert.deepEqual(hist.file, { path: "notes/plan.md", file_id: a.file_id, revision: 2, etag: etagOf(v2) });
  assert.equal(hist.next_cursor, null);
  assert.deepEqual(hist.revisions.map((x) => [x.rev, x.sha256, x.etag, x.size, x.mime]), [
    [2, sha(v2), etagOf(v2), Buffer.byteLength(v2), "text/markdown"], [1, sha(v1), etagOf(v1), Buffer.byteLength(v1), "text/markdown"]]);
  assert.deepEqual(hist.revisions.map((x) => [x.who, x.via, x.change_note, x.on_behalf_of, x.restored_from]), [
    ["Rémi via Brigade", { kind: "publisher", label: "Brigade" }, "added two", "Rémi", null],
    ["Chief via Brigade", { kind: "publisher", label: "Brigade" }, "first draft", "Chief", null]]);
  for (const x of hist.revisions) assert.deepEqual(Object.keys(x).sort(), ["change_note", "created_at", "etag", "mime", "on_behalf_of", "restored_from", "rev", "sha256", "size", "via", "who"]);
  assert.ok(Array.isArray(hist.meta_versions));
  noInternals(hist, c.tok);
  // The bytes of each version are still exactly what was stored.
  assert.equal((await get(c.tok, "notes/plan.md?revision=1")).text, v1);
  assert.equal((await get(c.tok, "notes/plan.md?revision=2")).text, v2);
});

test("a title-only change is a details version, not a content version; an unchanged write records nothing", async () => {
  const c = await connect({ name: "Titler" });
  const v1 = "same bytes\n";
  ok(await put(c.tok, "t.md", v1, { create: true }), 201);
  const ren = ok(await put(c.tok, "t.md", v1, { match: etagOf(v1), headers: { "x-agentlib-title": "R%C3%A9sum%C3%A9 %E2%80%94 plan", "x-agentlib-change-note": "renamed" } }));
  assert.equal(ren.file.revision, 1);
  ok(await put(c.tok, "t.md", v1, { match: etagOf(v1) }));
  const hist = ok(await history(c.tok, "t.md"));
  assert.deepEqual(hist.revisions.map((x) => x.rev), [1], "no content version for a title change or a no-op");
  const top = hist.meta_versions[0];
  assert.equal(top.title, "Résumé — plan"); assert.equal(top.change_note, "renamed"); assert.equal(top.who, "Titler");
  assert.deepEqual(top.via, { kind: "publisher", label: "Titler" });
  assert.equal(hist.meta_versions.at(-1).baseline, true);
  assert.equal(hist.meta_versions.at(-1).title, "t.md");
  for (const m of hist.meta_versions) assert.deepEqual(Object.keys(m).sort(), ["baseline", "change_note", "created_at", "on_behalf_of", "restored_from", "title", "trashed", "version", "via", "who"]);
  noInternals(hist, c.tok);
  const metaPage = ok(await get(c.tok, "t.md/meta-versions"));
  assert.deepEqual(metaPage.meta_versions, hist.meta_versions); assert.equal(metaPage.next_cursor, null);
});

test("history pages: 50 newest first, then the rest; meta versions only on the first page; cursor rules", async () => {
  const c = await connect();
  let cur = "v1\n";
  ok(await put(c.tok, "many.md", cur, { create: true }), 201);
  for (let i = 2; i <= 52; i++) { const next = `v${i}\n`; ok(await put(c.tok, "many.md", next, { match: etagOf(cur) })); cur = next; }
  const p1 = ok(await history(c.tok, "many.md"));
  assert.equal(p1.revisions.length, 50); assert.equal(p1.revisions[0].rev, 52); assert.equal(p1.revisions[49].rev, 3);
  assert.equal(p1.next_cursor, "3");
  const p2 = ok(await history(c.tok, "many.md", `?cursor=${p1.next_cursor}`));
  assert.deepEqual(p2.revisions.map((x) => x.rev), [2, 1]); assert.equal(p2.next_cursor, null);
  assert.ok(!("meta_versions" in p2) && !("meta_next_cursor" in p2), "meta versions on the first page only");
  assert.deepEqual(ok(await history(c.tok, "many.md", "?cursor=1")).revisions, []);
  assert.deepEqual(ok(await history(c.tok, "many.md", "?cursor=53")).revisions.length, 50, "a cursor past the head starts at the head");
  for (const q of ["?cursor=0", "?cursor=-1", "?cursor=abc", "?cursor=1.5", "?cursor=", "?cursor=1e3", "?cursor=%201", "?cursor=2&cursor=3", "?cursor=9999999999"])
    err(await history(c.tok, "many.md", q), 400, "invalid_input");
  err(await get(c.tok, "many.md/meta-versions?cursor=x"), 400, "invalid_input");
});

test("pinned revision reads: exact bytes, that version's ETag, 304/Range/416, HEAD; current reads say their revision", async () => {
  const c = await connect();
  const v1 = '{ "a": 1,\n  "keep": "spacing" }', v2 = '{"a":2}';
  const f = (await put(c.tok, "d.json", v1, { create: true })).json.file;
  ok(await put(c.tok, "d.json", v2, { match: etagOf(v1) }));
  const old = await get(c.tok, "d.json?revision=1");
  assert.equal(old.status, 200); assert.equal(old.text, v1, "original bytes, whitespace kept");
  assert.equal(old.headers.get("etag"), etagOf(v1));
  assert.equal(old.headers.get("x-agentlib-revision"), "1"); assert.equal(old.headers.get("x-agentlib-file-id"), f.file_id);
  assert.match(old.headers.get("content-type"), /^application\/json/);
  assert.equal(old.headers.get("cache-control"), "private, no-store, no-transform");
  assert.match(old.headers.get("content-disposition"), /^attachment/);
  const cur = await get(c.tok, "d.json");
  assert.equal(cur.text, v2); assert.equal(cur.headers.get("x-agentlib-revision"), "2"); assert.equal(cur.headers.get("x-agentlib-file-id"), f.file_id);
  // If-None-Match is checked against the requested version, not the head.
  const n304 = await get(c.tok, "d.json?revision=1", { "if-none-match": etagOf(v1) });
  assert.equal(n304.status, 304); assert.equal(n304.text, ""); assert.equal(n304.headers.get("etag"), etagOf(v1));
  assert.equal(n304.headers.get("x-agentlib-revision"), "1");
  for (const k of ["cache-control", "x-content-type-options", "content-security-policy", "cross-origin-resource-policy"]) assert.equal(n304.headers.get(k), old.headers.get(k), k);
  assert.equal((await get(c.tok, "d.json?revision=1", { "if-none-match": etagOf(v2) })).status, 200, "the head's ETag does not match an old version");
  assert.equal((await get(c.tok, "d.json", { "if-none-match": etagOf(v1) })).status, 200, "an old ETag does not match the head");
  const part = await get(c.tok, "d.json?revision=1", { range: "bytes=2-5" });
  assert.equal(part.status, 206); assert.equal(part.text, v1.slice(2, 6)); assert.equal(part.headers.get("content-range"), `bytes 2-5/${Buffer.byteLength(v1)}`);
  assert.equal(part.headers.get("etag"), etagOf(v1));
  const bad = await get(c.tok, "d.json?revision=1", { range: "bytes=900-" });
  assert.equal(bad.status, 416); assert.equal(bad.headers.get("content-range"), `bytes */${Buffer.byteLength(v1)}`);
  const head = await get(c.tok, "d.json?revision=1", {}, "HEAD");
  assert.equal(head.status, 200); assert.equal(head.text, ""); assert.equal(head.headers.get("etag"), etagOf(v1));
  assert.equal(head.headers.get("content-length"), String(Buffer.byteLength(v1)));
  err(await get(c.tok, "d.json?revision=3"), 404, "not_found");
  err(await get(c.tok, "d.json?revision=999999999"), 404, "not_found");
  for (const q of ["0", "-1", "abc", "1.5", "", "01", "1e0", "%201", "9999999999"]) err(await get(c.tok, `d.json?revision=${q}`), 400, "invalid_input");
  err(await get(c.tok, "d.json?revision=1&revision=2"), 400, "invalid_input");
  err(await get(c.tok, "d.json?revision=1&revision=1"), 400, "invalid_input");
  // Other options stay ignored (as before): rev, format, download.
  assert.equal((await get(c.tok, "d.json?rev=1&format=spreadsheet&download=1")).text, v2);
});

test("historical HTML stays inert data; binary versions keep their bytes, Range and ETags", async () => {
  const c = await connect();
  const h1 = "<!doctype html><script>fetch('https://evil.example.test/x')</script><p>one</p>", h2 = "<p>two</p>";
  ok(await put(c.tok, "page.html", h1, { create: true }), 201);
  ok(await put(c.tok, "page.html", h2, { match: etagOf(h1) }));
  const r = await get(c.tok, "page.html?revision=1");
  assert.equal(r.text, h1);
  assert.match(r.headers.get("content-type"), /^text\/plain/);
  assert.match(r.headers.get("content-disposition"), /^attachment/);
  assert.match(r.headers.get("content-security-policy"), /sandbox/); assert.match(r.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");

  const b1 = (await put(c.tok, "shot.png", PNG1, { create: true })).json.file;
  assert.equal(b1.revision, 1);
  ok(await put(c.tok, "shot.png", PNG2, { match: etagOf(PNG1) }));
  const old = await get(c.tok, "shot.png?revision=1");
  assert.equal(old.status, 200); assert.ok(old.bytes.equals(PNG1)); assert.equal(old.headers.get("content-type"), "image/png");
  assert.equal(old.headers.get("etag"), etagOf(PNG1));
  const tail = await get(c.tok, "shot.png?revision=1", { range: "bytes=-8" });
  assert.equal(tail.status, 206); assert.ok(tail.bytes.equals(PNG1.subarray(PNG1.length - 8)));
  assert.equal((await get(c.tok, "shot.png?revision=1", { "if-none-match": `W/${etagOf(PNG1)}` })).status, 304);
  assert.ok((await get(c.tok, "shot.png")).bytes.equals(PNG2));
});

test("diff: bounded line diff of two versions, defaults, identical, binary summary, too many lines, input rules", async () => {
  const c = await connect();
  const a = "one\ntwo\nthree\n", b = "one\n2\nthree\nfour\n";
  ok(await put(c.tok, "x.md", a, { create: true }), 201);
  ok(await put(c.tok, "x.md", b, { match: etagOf(a) }));
  const d = ok(await diff(c.tok, "x.md", "?from=1&to=2"));
  assert.deepEqual(d.from, { rev: 1, size: Buffer.byteLength(a), sha256: sha(a), mime: "text/markdown" });
  assert.deepEqual(d.to, { rev: 2, size: Buffer.byteLength(b), sha256: sha(b), mime: "text/markdown" });
  assert.equal(d.binary, false); assert.equal(d.identical, false); assert.equal(d.added, 2); assert.equal(d.removed, 1); assert.equal(d.truncated, false);
  assert.ok(d.hunks.length >= 1);
  assert.deepEqual(ok(await diff(c.tok, "x.md")), d, "defaults: the head against the version before it");
  assert.deepEqual(ok(await diff(c.tok, "x.md", "?to=2")), d);
  const same = ok(await diff(c.tok, "x.md", "?from=2&to=2"));
  assert.equal(same.identical, true); assert.deepEqual(same.hunks, []);
  err(await diff(c.tok, "x.md", "?from=1&to=3"), 404, "not_found");
  for (const q of ["?from=0", "?to=x", "?from=1&from=2", "?to=2&to=2", "?from=", "?from=1.0", "?to=-2"]) err(await diff(c.tok, "x.md", q), 400, "invalid_input");
  // A single version: no earlier version to compare with.
  ok(await put(c.tok, "one.md", "only\n", { create: true }), 201);
  const single = ok(await diff(c.tok, "one.md"));
  assert.equal(single.identical, true);
  // Many lines (within the 1 MiB text limit) come back as a summary.
  const big1 = "a\n".repeat(25000), big2 = "b\n".repeat(25000);
  ok(await put(c.tok, "big.md", big1, { create: true }), 201);
  ok(await put(c.tok, "big.md", big2, { match: etagOf(big1) }));
  const sum = ok(await diff(c.tok, "big.md"));
  assert.equal(sum.truncated, true); assert.equal(sum.too_many_lines, true); assert.equal(sum.added, null); assert.deepEqual(sum.hunks, []);
  // Binary: metadata only.
  ok(await put(c.tok, "p.png", PNG1, { create: true }), 201);
  ok(await put(c.tok, "p.png", PNG2, { match: etagOf(PNG1) }));
  const bd = ok(await diff(c.tok, "p.png"));
  assert.deepEqual(bd, { from: { rev: 1, size: PNG1.length, sha256: sha(PNG1), mime: "image/png" }, to: { rev: 2, size: PNG2.length, sha256: sha(PNG2), mime: "image/png" }, binary: true, identical: false });
});

test("restore: appends a new version with restored_from; stale, missing and invalid requests append nothing; replay and key reuse", async () => {
  const c = await connect({ name: "Restorer" });
  const v1 = "# one\n", v2 = "# two\n";
  const f = (await put(c.tok, "r.md", v1, { create: true })).json.file;
  ok(await put(c.tok, "r.md", v2, { match: etagOf(v1) }));
  // Refusals first: nothing is appended.
  err(await restore(c.tok, "r.md", 1, { match: etagOf(v1) }), 412, "precondition_failed");
  const stale = await restore(c.tok, "r.md", 1, { match: etagOf("other") });
  err(stale, 412, "precondition_failed");
  assert.deepEqual([stale.json.error.current_revision, stale.json.error.current_etag, stale.json.error.current_file_id], [2, etagOf(v2), f.file_id]);
  err(await restore(c.tok, "r.md", 1, {}), 428, "precondition_required");
  err(await restore(c.tok, "r.md", 1, { headers: { "if-none-match": "*" } }), 400, "invalid_input");
  err(await restore(c.tok, "r.md", 1, { match: etagOf(v2), key: null }), 400, "idempotency_key_required");
  err(await restore(c.tok, "r.md", 9, { match: etagOf(v2) }), 404, "not_found");
  for (const body of ['{"from_revision":0}', '{"from_revision":"1"}', '{"from_revision":1.5}', "{}", "[]", "not json", '{"from_revision":1,"x":2}'])
    err(await restore(c.tok, "r.md", 0, { match: etagOf(v2), body }), 400, "invalid_input");
  err(await restore(c.tok, "r.md", 1, { match: etagOf(v2), headers: { "content-type": "text/plain" } }), 415, "unsupported_type");
  err(await restore(c.tok, "r.md", 1, { match: etagOf(v2), headers: { "x-agentlib-title": "nope" } }), 400, "invalid_input");
  err(await restore(c.tok, "missing.md", 1, { match: etagOf(v2) }), 412, "precondition_failed");
  assert.equal(revsOf(f.file_id), 2, "every refusal appended nothing");

  const key = uniq("restore");
  const r = await restore(c.tok, "r.md", 1, { match: etagOf(v2), key, headers: { "x-agentlib-author": "Chief" } });
  const body = ok(r);
  assert.deepEqual([body.file.path, body.file.file_id, body.file.revision, body.file.sha256, body.file.etag, body.restored_from], ["r.md", f.file_id, 3, sha(v1), etagOf(v1), 1]);
  assert.equal(r.headers.get("etag"), etagOf(v1));
  assert.equal((await get(c.tok, "r.md")).text, v1);
  const again = ok(await restore(c.tok, "r.md", 1, { match: etagOf(v2), key, headers: { "x-agentlib-author": "Chief" } }));
  assert.equal(again.idempotent_replay, true); assert.deepEqual(again.file, body.file); assert.equal(again.restored_from, 1);
  err(await restore(c.tok, "r.md", 2, { match: etagOf(v2), key, headers: { "x-agentlib-author": "Chief" } }), 422, "idempotency_key_reused");
  err(await restore(c.tok, "r.md", 1, { match: etagOf(v2), key }), 422, "idempotency_key_reused");
  assert.equal(revsOf(f.file_id), 3, "a replay appends nothing");
  const top = ok(await history(c.tok, "r.md")).revisions[0];
  assert.deepEqual([top.rev, top.restored_from, top.change_note, top.who], [3, 1, "Restored version 1", "Chief via Restorer"]);
  // The original versions are unchanged.
  assert.equal((await get(c.tok, "r.md?revision=1")).text, v1); assert.equal((await get(c.tok, "r.md?revision=2")).text, v2);
  assert.deepEqual(sql(`SELECT rev_no, sha256 FROM revisions WHERE artifact_id = '${f.file_id}' ORDER BY rev_no`).map((x) => [x.rev_no, x.sha256]), [[1, sha(v1)], [2, sha(v2)], [3, sha(v1)]]);
  // Restoring the bytes the file already has writes nothing (as an unchanged PUT).
  const same = ok(await restore(c.tok, "r.md", 1, { match: etagOf(v1) }));
  assert.equal(same.unchanged, true); assert.equal(same.file.revision, 3); assert.equal(revsOf(f.file_id), 3);
  // A change note is the app's own when sent.
  ok(await restore(c.tok, "r.md", 2, { match: etagOf(v1), headers: { "x-agentlib-change-note": "back to two" } }));
  assert.equal(ok(await history(c.tok, "r.md")).revisions[0].change_note, "back to two");
});

test("restore of a binary version reuses its bytes and counts toward storage", async () => {
  const c = await connect();
  const f = (await put(c.tok, "img.png", PNG1, { create: true })).json.file;
  ok(await put(c.tok, "img.png", PNG2, { match: etagOf(PNG1) }));
  const r = ok(await restore(c.tok, "img.png", 1, { match: etagOf(PNG2) }));
  assert.deepEqual([r.file.revision, r.file.sha256, r.file.size, r.file.kind, r.restored_from], [3, sha(PNG1), PNG1.length, "binary", 1]);
  const now = await get(c.tok, "img.png");
  assert.ok(now.bytes.equals(PNG1)); assert.equal(now.headers.get("etag"), etagOf(PNG1)); assert.equal(now.headers.get("x-agentlib-revision"), "3");
  assert.deepEqual(sql(`SELECT rev_no, size, restored_from FROM revisions WHERE artifact_id = '${f.file_id}' ORDER BY rev_no`).map((x) => [x.rev_no, x.size, x.restored_from]),
    [[1, PNG1.length, null], [2, PNG2.length, null], [3, PNG1.length, 1]]);
});

test("strict PUT: X-Agentlib-Expected-Revision refuses a same-bytes A-B-A that If-Match alone accepts", async () => {
  const c = await connect();
  const x = "x\n", y = "y\n";
  const f = (await put(c.tok, "aba.md", x, { create: true })).json.file;
  ok(await put(c.tok, "aba.md", y, { match: etagOf(x) }));
  ok(await put(c.tok, "aba.md", x, { match: etagOf(y) }));
  // A client that read revision 1 (bytes x) and missed revision 2.
  const strict = await put(c.tok, "aba.md", "mine\n", { match: etagOf(x), headers: { "x-agentlib-expected-revision": "1" } });
  err(strict, 412, "precondition_failed");
  assert.deepEqual([strict.json.error.current_revision, strict.json.error.current_etag, strict.json.error.current_file_id], [3, etagOf(x), f.file_id]);
  assert.equal(revsOf(f.file_id), 3);
  const fine = ok(await put(c.tok, "aba.md", "mine\n", { match: etagOf(x), headers: { "x-agentlib-expected-revision": "3", "x-agentlib-expected-file-id": f.file_id } }));
  assert.equal(fine.file.revision, 4);
  // Strict headers on an unchanged write still check (a no-op answer must not hide a stale view).
  err(await put(c.tok, "aba.md", "mine\n", { match: etagOf("mine\n"), headers: { "x-agentlib-expected-revision": "3" } }), 412, "precondition_failed");
  assert.equal(ok(await put(c.tok, "aba.md", "mine\n", { match: etagOf("mine\n"), headers: { "x-agentlib-expected-revision": "4" } })).unchanged, true);
  // Malformed values, or with a create, are refused before anything is read.
  for (const v of ["0", "-1", "abc", "1.0", "", " ", "01", "9999999999"])
    err(await put(c.tok, "aba.md", "z\n", { match: etagOf("mine\n"), headers: { "x-agentlib-expected-revision": v } }), 400, "invalid_input");
  for (const v of ["", "fld_x", "art_", "art_a/b", "x".repeat(80)])
    err(await put(c.tok, "aba.md", "z\n", { match: etagOf("mine\n"), headers: { "x-agentlib-expected-file-id": v } }), 400, "invalid_input");
  err(await put(c.tok, "new.md", "z\n", { create: true, headers: { "x-agentlib-expected-revision": "1" } }), 400, "invalid_input");
  err(await put(c.tok, "new.md", "z\n", { create: true, headers: { "x-agentlib-expected-file-id": f.file_id } }), 400, "invalid_input");
  assert.equal(revsOf(f.file_id), 4);
});

test("strict PUT: X-Agentlib-Expected-File-Id refuses a same-path, same-bytes file that was deleted and created again", async () => {
  const c = await connect();
  const x = "same\n";
  const a = (await put(c.tok, "re.md", x, { create: true })).json.file;
  ok(await del(c.tok, "re.md", { match: etagOf(x) }));
  const b = (await put(c.tok, "re.md", x, { create: true })).json.file;
  assert.notEqual(a.file_id, b.file_id); assert.equal(b.revision, 1); assert.equal(b.etag, a.etag, "same path, revision and ETag: only the file id differs");
  const bad = await put(c.tok, "re.md", "mine\n", { match: etagOf(x), headers: { "x-agentlib-expected-file-id": a.file_id, "x-agentlib-expected-revision": "1" } });
  err(bad, 412, "precondition_failed"); assert.equal(bad.json.error.current_file_id, b.file_id);
  err(await del(c.tok, "re.md", { match: etagOf(x), headers: { "x-agentlib-expected-file-id": a.file_id } }), 412, "precondition_failed");
  err(await restore(c.tok, "re.md", 1, { match: etagOf(x), headers: { "x-agentlib-expected-file-id": a.file_id } }), 412, "precondition_failed");
  assert.equal(revsOf(b.file_id), 1);
  // The old file's versions are never reachable through the path.
  assert.deepEqual(ok(await history(c.tok, "re.md")).revisions.map((r) => r.rev), [1]);
  assert.equal(ok(await history(c.tok, "re.md")).file.file_id, b.file_id);
  ok(await put(c.tok, "re.md", "mine\n", { match: etagOf(x), headers: { "x-agentlib-expected-file-id": b.file_id } }));
  // Binary PUT takes the same headers.
  const p = (await put(c.tok, "s.png", PNG1, { create: true })).json.file;
  err(await put(c.tok, "s.png", PNG2, { match: etagOf(PNG1), headers: { "x-agentlib-expected-revision": "2" } }), 412, "precondition_failed");
  ok(await put(c.tok, "s.png", PNG2, { match: etagOf(PNG1), headers: { "x-agentlib-expected-revision": "1", "x-agentlib-expected-file-id": p.file_id } }));
});

test("strict headers are part of the idempotency fingerprint; a replay with the same headers repeats the answer", async () => {
  const c = await connect();
  const x = "a\n";
  const f = (await put(c.tok, "k.md", x, { create: true })).json.file;
  const key = uniq("strict");
  const first = ok(await put(c.tok, "k.md", "b\n", { match: etagOf(x), key, headers: { "x-agentlib-expected-revision": "1" } }));
  const replay = ok(await put(c.tok, "k.md", "b\n", { match: etagOf(x), key, headers: { "x-agentlib-expected-revision": "1" } }));
  assert.equal(replay.idempotent_replay, true); assert.deepEqual(replay.file, first.file);
  err(await put(c.tok, "k.md", "b\n", { match: etagOf(x), key }), 422, "idempotency_key_reused");
  err(await put(c.tok, "k.md", "b\n", { match: etagOf(x), key, headers: { "x-agentlib-expected-revision": "1", "x-agentlib-expected-file-id": f.file_id } }), 422, "idempotency_key_reused");
  // A key first used without the headers keeps replaying without them (older clients).
  const k2 = uniq("plain");
  ok(await put(c.tok, "k.md", "c\n", { match: etagOf("b\n"), key: k2 }));
  assert.equal(ok(await put(c.tok, "k.md", "c\n", { match: etagOf("b\n"), key: k2 })).idempotent_replay, true);
  err(await put(c.tok, "k.md", "c\n", { match: etagOf("b\n"), key: k2, headers: { "x-agentlib-expected-revision": "2" } }), 422, "idempotency_key_reused");
  assert.equal(revsOf(f.file_id), 3);
});

test("concurrent writes: a strict PUT paused across an A-B-A answers 412; without the headers the same race is a 409 (as before)", async () => {
  const c = await connect();
  const x = "x\n", y = "y\n";
  const f = (await put(c.tok, "race.md", x, { create: true })).json.file;
  const aba = async () => { ok(await put(c.tok, "race.md", y, { match: etagOf(x) })); ok(await put(c.tok, "race.md", x, { match: etagOf(y) })); };
  const strict = await during((hd) => put(c.tok, "race.md", "mine\n", { match: etagOf(x), headers: { ...hd, "x-agentlib-expected-revision": "1" } }), aba);
  err(strict, 412, "precondition_failed"); assert.equal(strict.json.error.current_revision, 3);
  const loose = await during((hd) => put(c.tok, "race.md", "mine\n", { match: etagOf(x), headers: hd }), aba);
  err(loose, 409, "revision_conflict");
  assert.equal(revsOf(f.file_id), 5, "neither paused write landed");
  // Restore is fenced the same way.
  const r = await during((hd) => restore(c.tok, "race.md", 2, { match: etagOf(x), headers: { ...hd, "x-agentlib-expected-revision": "5" } }), aba);
  err(r, 412, "precondition_failed");
  assert.equal(revsOf(f.file_id), 7);
});

test("restore or strict PUT in flight when the app is revoked or disabled: refused, nothing written", async () => {
  const c = await connect();
  const x = "x\n", y = "y\n";
  const f = (await put(c.tok, "rv.md", x, { create: true })).json.file;
  ok(await put(c.tok, "rv.md", y, { match: etagOf(x) }));
  const r = await during((hd) => restore(c.tok, "rv.md", 1, { match: etagOf(y), headers: hd }), async () => ok(await owner.req("POST", `/api/publishers/${c.P.publisher_id}/revoke`, {})));
  assert.equal(r.status, 401, r.text);
  assert.equal(revsOf(f.file_id), 2);
  const d = await connect();
  const g = (await put(d.tok, "rv.md", x, { create: true })).json.file;
  const p = await during((hd) => put(d.tok, "rv.md", y, { match: etagOf(x), headers: { ...hd, "x-agentlib-expected-revision": "1" } }), async () => ok(await owner.req("POST", `/api/app-clients/${d.app.app_client_id}/disable`, {})));
  assert.equal(p.status, 401, p.text); assert.equal(p.json.error.message, APP_DISABLED);
  assert.equal(revsOf(g.file_id), 1);
});

test("isolation: another app at the same root and path never sees this app's history, versions or diffs", async () => {
  const a = await connect({ destination: "root" }), b = await connect({ destination: "root" });
  const v1 = "a1\n", v2 = "a2\n";
  const fa = (await put(a.tok, "shared.md", v1, { create: true })).json.file;
  ok(await put(a.tok, "shared.md", v2, { match: etagOf(v1) }));
  for (const r of [await history(b.tok, "shared.md"), await get(b.tok, "shared.md?revision=1"), await diff(b.tok, "shared.md"), await get(b.tok, "shared.md/meta-versions"),
    await get(b.tok, "shared.md?revision=1", {}, "HEAD")])
    assert.equal(r.status, 404, r.text);
  err(await restore(b.tok, "shared.md", 1, { match: etagOf(v2) }), 412, "precondition_failed");
  // B's own file at the same path has its own one-version history.
  const fb = (await put(b.tok, "shared.md", "b1\n", { create: true })).json.file;
  const hb = ok(await history(b.tok, "shared.md"));
  assert.deepEqual(hb.revisions.map((x) => [x.rev, x.sha256]), [[1, sha("b1\n")]]); assert.equal(hb.file.file_id, fb.file_id);
  err(await get(b.tok, "shared.md?revision=2"), 404, "not_found");
  err(await diff(b.tok, "shared.md", "?from=1&to=2"), 404, "not_found");
  err(await restore(b.tok, "shared.md", 2, { match: etagOf("b1\n") }), 404, "not_found");
  err(await put(b.tok, "shared.md", "x\n", { match: etagOf("b1\n"), headers: { "x-agentlib-expected-file-id": fa.file_id } }), 412, "precondition_failed");
  assert.equal(revsOf(fa.file_id), 2); assert.equal(revsOf(fb.file_id), 1);
  // An ordinary document in the project has no app path: never reachable.
  ok(await owner.req("POST", `/api/projects/${PID}/artifacts`, { title: "plain.md", body: "# plain\n" }), 201);
  err(await history(a.tok, "plain.md"), 404, "not_found");
});

test("route shape: suffixes only after a file path; methods; invalid paths; content vs JSON answers", async () => {
  const c = await connect();
  ok(await put(c.tok, "s.md", "s\n", { create: true }), 201);
  for (const p of ["history", "a/history", "s.md/history/x", "s.md/HISTORY", "s.md/history/", "s.md/restore/1", "s.md/revisions"])
    err(await get(c.tok, p), 400, "invalid_path");
  err(await get(c.tok, "nope.md/history"), 404, "not_found");
  for (const [m, p] of [["PUT", "s.md/history"], ["DELETE", "s.md/history"], ["POST", "s.md/history"], ["POST", "s.md/diff"], ["GET", "s.md/restore"], ["PUT", "s.md/restore"], ["POST", "s.md"]])
    err(await call(c.tok, m, p, { headers: { "content-type": "application/json", "idempotency-key": uniq("m"), "if-match": etagOf("s\n") }, body: m === "GET" ? undefined : "{}" }), 405, "method_not_allowed");
  const hist = await history(c.tok, "s.md");
  assert.match(hist.headers.get("content-type"), /^application\/json/); assert.ok(hist.headers.get("x-request-id"));
});

test("authorization on every new route: disabled, revoked, superseded token, deleted destination; a 304 never bypasses it", async () => {
  const seeded = async () => {
    const c = await connect();
    const f = (await put(c.tok, "k.md", "one\n", { create: true })).json.file;
    ok(await put(c.tok, "k.md", "two\n", { match: etagOf("one\n") }));
    return { ...c, f };
  };
  const routes = (c) => [() => history(c.tok, "k.md"), () => get(c.tok, "k.md/meta-versions"), () => get(c.tok, "k.md?revision=1"), () => get(c.tok, "k.md?revision=1", { "if-none-match": etagOf("one\n") }),
    () => get(c.tok, "k.md?revision=1", { range: "bytes=0-1" }), () => get(c.tok, "k.md?revision=1", {}, "HEAD"), () => diff(c.tok, "k.md"),
    () => restore(c.tok, "k.md", 1, { match: etagOf("two\n") }), () => h.pub(c.tok, "GET", "/app"), () => h.pub(c.tok, "GET", "/app/connection-info")];
  const all = async (c, status, code) => { for (const r of routes(c)) { const x = await r(); assert.equal(x.status, status, x.text); if (code && x.json) assert.equal(x.json.error.code, code, x.text); } };
  const dis = await seeded();
  ok(await owner.req("POST", `/api/app-clients/${dis.app.app_client_id}/disable`, {}));
  await all(dis, 401, "unauthenticated");
  const rev = await seeded();
  ok(await owner.req("POST", `/api/publishers/${rev.P.publisher_id}/revoke`, {}));
  await all(rev, 401, "publisher_revoked");
  // Superseded token: the owner resumes the connection; the old access token stops at once.
  const sup = await seeded();
  const R = await h.connectPublisher(sup.app, { resume: sup.P.publisher_id });
  await all(sup, 401);
  assert.equal(ok(await history(R.access_token, "k.md")).revisions.length, 2, "the resumed connection still reads its history");
  // Deleted destination folder.
  const gone = await seeded();
  const folder = sql(`SELECT folder_id FROM publishers WHERE id = '${gone.P.publisher_id}'`)[0].folder_id;
  sql(`UPDATE artifacts SET folder_id = NULL WHERE folder_id IN (SELECT id FROM folders WHERE id = '${folder}' OR parent_id = '${folder}')`);
  sql(`DELETE FROM folders WHERE id = '${folder}'`);
  for (const r of routes(gone).slice(0, 8)) { const x = await r(); assert.equal(x.status, 403, x.text); if (x.json) assert.equal(x.json.error.code, "scope_mismatch"); }
  for (const x of [dis, rev, sup, gone]) assert.equal(revsOf(x.f.file_id), 2, "nothing written");
});

test("trashed by the owner: history, versions, diff answer 404; restore 409 until the owner restores it", async () => {
  const c = await connect();
  const f = (await put(c.tok, "tr.md", "one\n", { create: true })).json.file;
  ok(await put(c.tok, "tr.md", "two\n", { match: etagOf("one\n") }));
  const meta = ok(await owner.req("GET", `/api/projects/${PID}/artifacts/${f.file_id}`)).artifact.meta_version;
  ok(await owner.req("PATCH", `/api/projects/${PID}/artifacts/${f.file_id}`, { expected_meta_version: meta, trashed: true }));
  for (const r of [await history(c.tok, "tr.md"), await get(c.tok, "tr.md?revision=1"), await diff(c.tok, "tr.md"), await get(c.tok, "tr.md/meta-versions")]) err(r, 404, "not_found");
  err(await restore(c.tok, "tr.md", 1, { match: etagOf("two\n") }), 409, "destination_file_trashed");
  assert.equal(revsOf(f.file_id), 2);
  ok(await owner.req("PATCH", `/api/projects/${PID}/artifacts/${f.file_id}`, { expected_meta_version: meta + 1, trashed: false }));
  const hist = ok(await history(c.tok, "tr.md"));
  assert.deepEqual(hist.revisions.map((x) => x.rev), [2, 1]);
  assert.deepEqual(hist.meta_versions.slice(0, 2).map((m) => [m.trashed, m.who]), [[false, "Owner"], [true, "Owner"]]);
});

test("suspended workspace: history, versions and diff stay readable; restore and PUT are refused; capabilities say so", async () => {
  const ws = ok(await owner.req("POST", "/api/workspaces", { name: uniq("Suspended") }), 201).id;
  const pid = ok(await owner.req("POST", "/api/projects", { title: uniq("Suspended project"), workspace_id: ws }), 201).id;
  const c = await connect({ pid });
  const f = (await put(c.tok, "s.md", "one\n", { create: true })).json.file;
  ok(await put(c.tok, "s.md", "two\n", { match: etagOf("one\n") }));
  sql(`UPDATE workspaces SET status = 'suspended' WHERE id = '${ws}'`);
  try {
    assert.equal(ok(await history(c.tok, "s.md")).revisions.length, 2);
    assert.equal((await get(c.tok, "s.md?revision=1")).text, "one\n");
    assert.equal(ok(await diff(c.tok, "s.md")).added, 1);
    err(await restore(c.tok, "s.md", 1, { match: etagOf("two\n") }), 403, "workspace_read_only");
    err(await put(c.tok, "s.md", "three\n", { match: etagOf("two\n") }), 403, "workspace_read_only");
    const me = ok(await h.pub(c.tok, "GET", "/app"));
    assert.equal(me.capabilities.can_write, false);
    const info = ok(await h.pub(c.tok, "GET", "/app/connection-info"));
    assert.equal(info.capabilities.can_write, false); assert.equal(info.destination.can_write_own_files, false);
  } finally { sql(`UPDATE workspaces SET status = 'active' WHERE id = '${ws}'`); }
  assert.equal(revsOf(f.file_id), 2);
  assert.equal(ok(await h.pub(c.tok, "GET", "/app")).capabilities.can_write, true);
});

test("creator loses edit access: every route refused, nothing written", async () => {
  const ws = ok(await owner.req("POST", "/api/workspaces", { name: uniq("Demoted") }), 201).id;
  const pid = ok(await owner.req("POST", "/api/projects", { title: uniq("Demoted project"), workspace_id: ws }), 201).id;
  const c = await connect({ pid });
  const f = (await put(c.tok, "d.md", "one\n", { create: true })).json.file;
  ok(await put(c.tok, "d.md", "two\n", { match: etagOf("one\n") }));
  const me = sql(`SELECT created_by FROM publishers WHERE id = '${c.P.publisher_id}'`)[0].created_by;
  sql(`UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = '${ws}' AND principal_id = '${me}'`);
  try {
    for (const r of [await history(c.tok, "d.md"), await get(c.tok, "d.md?revision=1"), await diff(c.tok, "d.md"), await restore(c.tok, "d.md", 1, { match: etagOf("two\n") })])
      assert.ok([401, 403].includes(r.status), r.text);
  } finally { sql(`UPDATE workspace_members SET role = 'owner' WHERE workspace_id = '${ws}' AND principal_id = '${me}'`); }
  assert.equal(revsOf(f.file_id), 2);
});

test("shared editing: the owner's and an agent's versions appear in the app's history and the app can restore over them", async () => {
  const c = await connect({ sharedEdit: true, name: "Shared app" });
  const v1 = "# doc\n";
  const f = (await put(c.tok, "doc.md", v1, { create: true })).json.file;
  ok(await owner.req("PUT", `/api/projects/${PID}/artifacts/${f.file_id}`, { expected_revision: 1, body: "# doc\nowner\n", change_note: "owner edit" }));
  const agent = await h.connectMcpAgent({ [PID]: "write" }, { clientName: "History agent" });
  const saved = await agent.call("save_markdown", { project_id: PID, artifact_id: f.file_id, expected_revision: 2, body: "# doc\nowner\nagent\n", idempotency_key: uniq("agent") });
  assert.equal(saved.isError, false, JSON.stringify(saved.data));
  const hist = ok(await history(c.tok, "doc.md"));
  assert.deepEqual(hist.revisions.map((x) => [x.rev, x.via?.kind, x.change_note]), [[3, "oauth", null], [2, "browser", "owner edit"], [1, "publisher", null]]);
  assert.equal(hist.revisions[1].who, "Owner");
  assert.equal(hist.revisions[0].who, hist.revisions[0].via.label);
  noInternals(hist, c.tok);
  const r = ok(await restore(c.tok, "doc.md", 1, { match: etagOf("# doc\nowner\nagent\n"), headers: { "x-agentlib-expected-revision": "3" } }));
  assert.equal(r.file.revision, 4);
  assert.equal((await get(c.tok, "doc.md")).text, v1);
});

test("a version from before provenance never shows the app a person's label or id", async () => {
  const c = await connect({ sharedEdit: true });
  const f = (await put(c.tok, "legacy.md", "one\n", { create: true })).json.file;
  ok(await owner.req("PUT", `/api/projects/${PID}/artifacts/${f.file_id}`, { expected_revision: 1, body: "two\n" }));
  // As recorded before 0010: no via_*, authored by the person.
  sql(`UPDATE revisions SET via_kind = NULL, via_id = NULL, via_label = NULL WHERE artifact_id = '${f.file_id}' AND rev_no = 2`);
  const person = sql(`SELECT p.id, p.label FROM revisions r JOIN principals p ON p.id = r.author_id WHERE r.artifact_id = '${f.file_id}' AND r.rev_no = 2`)[0];
  const hist = ok(await history(c.tok, "legacy.md"));
  assert.equal(hist.revisions[0].who, "Before history was recorded"); assert.equal(hist.revisions[0].via, null);
  const s = JSON.stringify(hist);
  assert.ok(!s.includes(person.id) && !s.includes(person.label), "no person label or id");
});

test("details history never shows the app the owner's tags or folder names", async () => {
  const c = await connect();
  const f = (await put(c.tok, "tagged.md", "x\n", { create: true })).json.file;
  const art = ok(await owner.req("GET", `/api/projects/${PID}/artifacts/${f.file_id}`)).artifact;
  ok(await owner.req("PATCH", `/api/projects/${PID}/artifacts/${f.file_id}`, { expected_meta_version: art.meta_version, tags: ["secret-hr-tag"] }));
  const hist = ok(await history(c.tok, "tagged.md"));
  const meta = ok(await get(c.tok, "tagged.md/meta-versions"));
  for (const s of [JSON.stringify(hist), JSON.stringify(meta)]) {
    assert.ok(!s.includes("secret-hr-tag"), "no tags");
    assert.ok(!s.includes("\"folder\""), "no folder names");
  }
  assert.equal(hist.meta_versions[0].who, "Owner");
});

test("strict retitle and strict unchanged writes that lose an A-B-A race answer 412 and record nothing", async () => {
  const c = await connect();
  const x = "x\n", y = "y\n";
  const f = (await put(c.tok, "rt.md", x, { create: true })).json.file;
  const aba = async () => { ok(await put(c.tok, "rt.md", y, { match: etagOf(x) })); ok(await put(c.tok, "rt.md", x, { match: etagOf(y) })); };
  // Same bytes, new title: a details-only write.
  const rt = await during((hd) => put(c.tok, "rt.md", x, { match: etagOf(x), headers: { ...hd, "x-agentlib-title": "New", "x-agentlib-expected-revision": "1" } }), aba);
  err(rt, 412, "precondition_failed"); assert.equal(rt.json.error.current_revision, 3);
  assert.equal(ok(await history(c.tok, "rt.md")).file.revision, 3);
  assert.notEqual(sql(`SELECT title FROM artifacts WHERE id = '${f.file_id}'`)[0].title, "New");
  // Same bytes with a display header: the unchanged answer is recorded only while the file is still that revision.
  const key = uniq("unch");
  const un = await during((hd) => put(c.tok, "rt.md", x, { match: etagOf(x), key, headers: { ...hd, "x-agentlib-author": "Chief", "x-agentlib-expected-revision": "3" } }), aba);
  err(un, 412, "precondition_failed"); assert.equal(un.json.error.current_revision, 5);
  assert.equal(sql(`SELECT COUNT(*) AS n FROM idempotency WHERE key = '${key}'`)[0].n, 0, "no stale unchanged answer recorded");
});

test("strict DELETE and strict binary PUT racing an A-B-A: refused, nothing written", async () => {
  const c = await connect();
  const x = "x\n", y = "y\n";
  const f = (await put(c.tok, "dr.md", x, { create: true })).json.file;
  const aba = async () => { ok(await put(c.tok, "dr.md", y, { match: etagOf(x) })); ok(await put(c.tok, "dr.md", x, { match: etagOf(y) })); };
  const d = await during((hd) => del(c.tok, "dr.md", { match: etagOf(x), headers: { ...hd, "x-agentlib-expected-revision": "1" } }), aba);
  err(d, 412, "precondition_failed");
  assert.equal(sql(`SELECT export_name FROM artifacts WHERE id = '${f.file_id}'`)[0].export_name, "dr.md", "not trashed");
  const b = (await put(c.tok, "br.png", PNG1, { create: true })).json.file;
  const babab = async () => { ok(await put(c.tok, "br.png", PNG2, { match: etagOf(PNG1) })); ok(await put(c.tok, "br.png", PNG1, { match: etagOf(PNG2) })); };
  const p = await during((hd) => put(c.tok, "br.png", makePng(9, 9), { match: etagOf(PNG1), headers: { ...hd, "x-agentlib-expected-revision": "1" } }), babab);
  assert.ok([409, 412].includes(p.status), p.text);
  assert.equal(revsOf(b.file_id), 3, "the paused binary write did not land");
});

test("pinned reads: revision headers on 206, 416 and HEAD; CSV bytes exact; 304 in a suspended workspace", async () => {
  const ws = ok(await owner.req("POST", "/api/workspaces", { name: uniq("Pinned") }), 201).id;
  const pid = ok(await owner.req("POST", "/api/projects", { title: uniq("Pinned project"), workspace_id: ws }), 201).id;
  const c = await connect({ pid });
  const c1 = "a,b\r\n\"x, y\",2\r\n", c2 = "a,b\r\n3,4\r\n";
  const f = (await put(c.tok, "t.csv", c1, { create: true })).json.file;
  ok(await put(c.tok, "t.csv", c2, { match: etagOf(c1) }));
  const full = await get(c.tok, "t.csv?revision=1");
  assert.ok(full.bytes.equals(Buffer.from(c1)), "original CSV bytes");
  for (const r of [await get(c.tok, "t.csv?revision=1", { range: "bytes=0-2" }), await get(c.tok, "t.csv?revision=1", { range: "bytes=500-" }), await get(c.tok, "t.csv?revision=1", {}, "HEAD")]) {
    assert.equal(r.headers.get("x-agentlib-revision"), "1", String(r.status)); assert.equal(r.headers.get("x-agentlib-file-id"), f.file_id);
  }
  sql(`UPDATE workspaces SET status = 'suspended' WHERE id = '${ws}'`);
  try {
    const n = await get(c.tok, "t.csv?revision=1", { "if-none-match": etagOf(c1) });
    assert.equal(n.status, 304);
  } finally { sql(`UPDATE workspaces SET status = 'active' WHERE id = '${ws}'`); }
});

test("details versions page past 50 with meta_next_cursor", async () => {
  const c = await connect();
  const x = "m\n";
  ok(await put(c.tok, "meta.md", x, { create: true }), 201);
  for (let i = 1; i <= 52; i++) ok(await put(c.tok, "meta.md", x, { match: etagOf(x), headers: { "x-agentlib-title": `Title ${i}` } }));
  const h1 = ok(await history(c.tok, "meta.md"));
  assert.equal(h1.meta_versions.length, 50); assert.ok(h1.meta_next_cursor);
  const m2 = ok(await get(c.tok, `meta.md/meta-versions?cursor=${h1.meta_next_cursor}`));
  assert.ok(m2.meta_versions.length >= 1); assert.equal(m2.next_cursor, null);
  assert.equal(m2.meta_versions.at(-1).baseline, true);
  assert.ok(m2.meta_versions.every((m) => m.version < Number(h1.meta_next_cursor)));
});

test("restore body: oversized is 400 and a streamed body without Content-Length 411, both from the headers; one key used for a PUT can't replay as a restore", async () => {
  const c = await connect();
  const v1 = "1\n", v2 = "2\n";
  const f = (await put(c.tok, "rb.md", v1, { create: true })).json.file;
  ok(await put(c.tok, "rb.md", v2, { match: etagOf(v1) }));
  const big = JSON.stringify({ from_revision: 1, pad: "x".repeat(4096) });
  err(await restore(c.tok, "rb.md", 1, { match: etagOf(v2), body: big }), 400, "invalid_input");
  const chunked = await reply(await fetch(`${h.api}/app/files/rb.md/restore`, { method: "POST", duplex: "half",
    body: new ReadableStream({ start(ctl) { for (let i = 0; i < 64; i++) ctl.enqueue(Buffer.from("x".repeat(1024))); ctl.close(); } }),
    headers: { authorization: `Bearer ${c.tok}`, "content-type": "application/json", "if-match": etagOf(v2), "idempotency-key": uniq("chunk") } }));
  err(chunked, 411, "length_required");
  const key = uniq("shared-key");
  ok(await put(c.tok, "rb.md", "3\n", { match: etagOf(v2), key }));
  const r = ok(await restore(c.tok, "rb.md", 1, { match: etagOf("3\n"), key }));
  assert.equal(r.restored_from, 1); assert.ok(!r.idempotent_replay, "operations keep separate key namespaces");
  assert.equal(revsOf(f.file_id), 4);
});

test("capabilities: GET /v1/app and connection-info list the operations, preconditions, formats and write state", async () => {
  const c = await connect();
  const me = ok(await h.pub(c.tok, "GET", "/app"));
  const cap = me.capabilities;
  assert.equal(cap.version, 1);
  assert.deepEqual(cap.operations, ["list", "current_read", "create", "replace", "delete", "history", "meta_history", "revision_read", "diff", "restore"]);
  assert.deepEqual(cap.preconditions, ["if_match", "if_none_match", "expected_revision", "expected_file_id"]);
  assert.equal(cap.can_write, true);
  assert.equal(cap.history_page_size, 50);
  assert.deepEqual(cap.formats.text, { md: "text/markdown", html: "text/html", json: "application/json", csv: "text/csv" });
  assert.equal(cap.formats.binary.png, "image/png"); assert.equal(cap.formats.binary.pdf, "application/pdf");
  assert.equal(cap.formats.other_binary, "application/octet-stream");
  assert.deepEqual(cap.limits, me.limits, "limits from the same source as GET /v1/app");
  assert.ok(!JSON.stringify(me).includes(c.tok));
  assert.doesNotMatch(JSON.stringify(cap), /"(?:hum|agt)_/, "no principal ids");
  const info = ok(await h.pub(c.tok, "GET", "/app/connection-info"));
  assert.deepEqual(info.capabilities, cap);
  assert.ok(!JSON.stringify(info).includes(c.tok));
  // The existing fields are unchanged.
  for (const k of ["app_id", "publisher_id", "display_name", "project", "folder", "limits", "shared_edit"]) assert.ok(k in me, k);
});

test("CORS: a browser app may send the strict headers and read the revision headers", async () => {
  const c = await connect();
  const pre = await fetch(`${h.api}/app/files/a.md/restore`, { method: "OPTIONS", headers: { origin: c.origin, "access-control-request-method": "POST",
    "access-control-request-headers": "x-agentlib-expected-revision, x-agentlib-expected-file-id" } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers"), /X-Agentlib-Expected-Revision, X-Agentlib-Expected-File-Id/);
  assert.match(pre.headers.get("access-control-allow-methods"), /POST/);
  ok(await put(c.tok, "a.md", "a\n", { create: true }), 201);
  const r = await fetch(`${h.api}/app/files/a.md`, { headers: { authorization: `Bearer ${c.tok}`, origin: c.origin } });
  assert.match(r.headers.get("access-control-expose-headers"), /X-Agentlib-Revision/);
  assert.match(r.headers.get("access-control-expose-headers"), /X-Agentlib-File-Id/);
});
