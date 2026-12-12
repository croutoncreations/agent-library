import { test } from "node:test";
import assert from "node:assert/strict";
import { measureSearch } from "../scripts/search/measure-search.mjs";

test("real search across two synthetic workspaces records scope, ranking, evidence and gap behavior", async () => {
  const report = await measureSearch({ visible: 24, unrelated: 48, samples: 2 });
  assert.deepEqual(report.map(r => r.distribution), ["alone", "same-workspace", "other-workspace"]);
  for (const row of report) {
    assert.deepEqual(row.tasks.map(t => t.name), ["rare", "prefix", "next-page", "fallback", "miss", "late-id"]);
    for (const task of row.tasks) {
      assert.ok(task.p95_ms >= task.p50_ms && task.p50_ms >= 0);
      assert.ok(task.statements > 0 && task.bytes > 0);
    }
    assert.equal(row.tasks[0].first, "doc-1");
    assert.equal(row.tasks[1].count, 10);
    assert.equal(row.tasks[2].count, 10);
    assert.equal(row.tasks[3].match, "some");
    assert.equal(row.tasks[4].count, 0);
    assert.equal(row.tasks[5].first, "doc-2");
    assert.equal(row.lateEvidence, false);
    assert.equal(row.afterGap, row.distribution === "alone" ? null : 503);
  }
});
