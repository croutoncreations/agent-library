// Exercise the actual query and authorization code on migrated, in-memory SQLite.
// Timings exclude the network, Worker runtime, R2, authentication and fixture setup.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadWorker } from "../../test/load-worker.mjs";

function seed(db, visible, unrelated, otherWorkspace) {
  const migrations = new URL("../../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(n => n.endsWith(".sql")).sort())
    db.exec(readFileSync(new URL(name, migrations), "utf8"));
  const now = "2026-01-01T00:00:00.000Z";
  db.exec("BEGIN");
  for (const id of ["reader", "other"]) {
    db.prepare("INSERT INTO principals(id,kind,issuer,subject,label,created_at) VALUES (?,'human','test',?,?,?)")
      .run(id,id,id,now);
  }
  const project = db.prepare("INSERT INTO projects(id,owner_id,title,created_at) VALUES (?,?,?,?)");
  const artifact = db.prepare(`INSERT INTO artifacts(id,project_id,kind,title,head_rev,head_revision_id,created_at,updated_at)
    VALUES (?,?,'markdown',?,1,?,?,?)`);
  const revision = db.prepare(`INSERT INTO revisions(id,artifact_id,project_id,rev_no,author_id,body,size,sha256,mime,created_at)
    VALUES (?,?,?,1,?,?,?,?,'text/markdown',?)`);
  const key = db.prepare("INSERT INTO artifact_search_keys(search_id,artifact_id,revision_id,sha256,indexed_title) VALUES (?,?,?,?,?)");
  const fts = db.prepare("INSERT INTO artifact_search(rowid,title,body) VALUES (?,?,?)");
  for (let i = 1; i <= visible + unrelated; i++) {
    const p = i <= visible ? "visible" : "neighbor";
    const author = p === "visible" || !otherWorkspace ? "reader" : "other";
    if (i === 1 || i === visible + 1) project.run(p,author,p,now);
    const title = "Plan " + i, id = "doc-" + i, rev = "rev-" + i;
    const body = "deployment notes " + (i === visible + 1 ? "neighboronly raretoken" : i === 1 ? "raretoken" : i === 2 ? "intro ".repeat(6600) + "ticket8842" : "");
    const hash = createHash("sha256").update(body).digest("hex");
    artifact.run(id,p,title,rev,now,now);
    revision.run(rev,id,p,author,body,Buffer.byteLength(body),hash,now);
    key.run(i,id,rev,hash,title);
    fts.run(i,title,body);
  }
  db.exec("COMMIT");
}

async function scenario(search, distribution, visible, unrelated, samples) {
  const db = new DatabaseSync(":memory:");
  try {
    seed(db,visible,unrelated,distribution === "other-workspace");
    let statements = 0;
    const plans = {};
    const sqlite = db.prepare("SELECT sqlite_version() AS version").get().version;
    const DB = { prepare(sql) {
      const scope = sql.includes("p.id IN") ? "explicit" : "implicit";
      const shape = sql.includes("CASE WHEN EXISTS(SELECT 1 FROM artifact_search s") ? "fallback" :
        sql.includes("WHERE score <") ? "cursor" : "plain";
      const key = scope + "-" + shape;
      if (!plans[key] && sql.includes("health AS MATERIALIZED")) {
        plans[key] = db.prepare("EXPLAIN QUERY PLAN " + sql).all();
      }
      const stmt = db.prepare(sql);
      const bound = (...args) => ({
        bind: bound,
        run() { statements++; return { meta: stmt.run(...args) }; },
        first(column) {
          statements++;
          const row = stmt.get(...args);
          return (column ? row?.[column] : row) ?? null;
        },
        all() {
          statements++;
          return { results: stmt.all(...args) };
        }
      });
      return bound();
    }};
    const ctx = { principal: { id:"reader", kind:"human" }, env: { DB, APP_HOST:"library.example.test" } };
    const run = (query, cursor) => search(ctx, { query, limit:10, project_ids:["visible"], cursor });
    const neighborHits = (await search(ctx, {query:"neighboronly"})).results.length;
    const explicitNeighbor = await search(ctx, {query:"neighboronly", project_ids:["neighbor"]})
      .then(() => 200, err => { if (err.code !== "not_found") throw err; return err.status; });
    // Exercise the implicit forms outside the timed loop too.
    const broad = await search(ctx, {query:"deployment absentword", limit:10});
    if (!broad.next_cursor) throw new Error("Expected an implicit fallback cursor");
    await search(ctx, {query:"deployment absentword", limit:10, cursor:broad.next_cursor});
    const tasks = [];
    let cursor, earlyEvidence, openingPreview, lateEvidence;
    for (const [name, query] of [["rare","raretoken"], ["prefix","depl"], ["next-page","depl"],
      ["fallback","deployment absentword"], ["miss","absentword"], ["late-id","ticket8842"]]) {
      const page = () => run(query, name === "next-page" ? cursor : undefined);
      const cold = performance.now();
      const result = await page();
      const first_run_ms = performance.now() - cold;
      if (name === "prefix") {
        if (typeof result.next_cursor !== "string" || !result.next_cursor) throw new Error("Expected a second page");
        cursor = result.next_cursor;
      }
      if (name === "rare") earlyEvidence = result.results[0]?.snippet.includes(query);
      if (name === "late-id") {
        lateEvidence = result.results[0]?.snippet.includes(query);
        openingPreview = result.results[0]?.snippet.includes("intro");
      }
      const times = [];
      statements = 0;
      for (let i = 0; i < samples; i++) {
        const start = performance.now();
        await page();
        times.push(performance.now() - start);
      }
      times.sort((a,b) => a-b);
      tasks.push({ name, first_run_ms, p50_ms:times[Math.ceil(samples*.5)-1], p95_ms:times[Math.ceil(samples*.95)-1],
        statements:statements/samples, bytes:Buffer.byteLength(JSON.stringify(result)),
        projects:[...new Set(result.results.map(r => r.project_id))], ids:result.results.map(r => r.artifact_id),
        first:result.results[0]?.artifact_id, count:result.results.length, match:result.match });
    }
    // A real, nonempty readable project must not reveal a neighbor's missing
    // source. The same degraded fixture warns when owned by the reader.
    db.exec("UPDATE artifact_search_keys SET indexed_bytes=(SELECT size FROM revisions WHERE id=revision_id)");
    db.prepare("UPDATE artifact_search_keys SET indexed_bytes=-1 WHERE search_id=?").run(unrelated ? visible+1 : 1);
    const warnings = [];
    for (const project_ids of [["visible"],undefined]) {
      const page = await search(ctx,{query:"deployment unmatched",projection:"metadata",limit:1,project_ids});
      if (page.results.length !== 1 || page.match !== "some") throw new Error("Expected a readable fallback result");
      warnings.push(page.incomplete_body);
    }
    // Break one unrelated head, or a visible head in the control scenario.
    let afterGap, rebuilding = [];
    {
      db.prepare("DELETE FROM artifact_search WHERE rowid=?").run(unrelated ? visible+1 : 1);
      try { await run("raretoken"); afterGap = 200; }
      catch (err) { if (err.code !== "search_initializing") throw err; afterGap = err.status; rebuilding = err.extra.rebuilding_projects; }
    }
    ctx.env.SEARCH_SCOPED = "0";
    const legacyGate = await run("raretoken").then(() => 200, err => {
      if (err.code !== "search_initializing") throw err;
      return err.status;
    });
    return { warnings, distribution, visible, unrelated, samples, tasks, legacyGate, rebuilding, plans, sqlite, neighborHits, explicitNeighbor, afterGap, earlyEvidence, openingPreview, lateEvidence };
  } finally { db.close(); }
}

export async function measureSearch({visible = 500, unrelated = 49500, samples = 10} = {}) {
  const { searchArtifacts } = await loadWorker({ "search/service.js":["searchArtifacts"] });
  const rows = [];
  for (const distribution of ["alone","same-workspace","other-workspace"])
    rows.push(await scenario(searchArtifacts,distribution,visible,distribution === "alone" ? 0 : unrelated,samples));
  return rows;
}
if (import.meta.main) console.log(JSON.stringify(await measureSearch(), null, 2));
