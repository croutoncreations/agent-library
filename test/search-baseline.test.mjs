import { test } from "node:test";
import assert from "node:assert/strict";
import { measureSearch } from "../scripts/search/measure-search.mjs";

test("real search across two synthetic workspaces records scope, ranking, evidence and gap behavior", async () => {
  const report = await measureSearch({ visible: 300, unrelated: 300, samples: 2 });
  assert.deepEqual(report.map(r => r.distribution), ["alone", "same-workspace", "other-workspace"]);
  for (const row of report) {
    assert.deepEqual(row.tasks.map(t => t.name), ["rare", "prefix", "next-page", "fallback", "miss", "late-id"]);
    for (const task of row.tasks) {
      assert.ok(task.p95_ms >= task.p50_ms && task.p50_ms >= 0);
      assert.ok(task.statements > 0 && task.bytes > 0);
    }
    assert.equal(row.neighborHits, row.distribution === "same-workspace" ? 1 : 0);
    assert.equal(row.explicitNeighbor, row.distribution === "same-workspace" ? 200 : 404);
    for (const task of row.tasks) assert.ok(task.projects.every(p => p === "visible"));
    assert.equal(new Set([...row.tasks[1].ids, ...row.tasks[2].ids]).size, 20);
    assert.equal(row.tasks[0].first, "doc-1");
    assert.equal(row.tasks[1].count, 10);
    assert.equal(row.tasks[2].count, 10);
    assert.equal(row.tasks[3].match, "some");
    assert.equal(row.tasks[4].count, 0);
    assert.equal(row.tasks[5].first, "doc-2");
    assert.equal(row.tasks[0].count, 1);
    assert.ok(row.tasks.every(t => t.ids.every(id => /^doc-[1-9]\d*$/.test(id) && Number(id.slice(4)) <= row.visible)));
    assert.equal(row.earlyEvidence, true);
    assert.equal(row.openingPreview, true);
    assert.equal(row.lateEvidence, false);
    assert.deepEqual(row.warnings, [row.distribution === "alone", row.distribution !== "other-workspace"]);
    assert.equal(row.legacyGate, 503);
    assert.deepEqual(row.rebuilding, row.distribution === "alone" ? ["visible"] : []);
    for (const scope of ["explicit","implicit"]) for (const shape of ["plain","fallback","cursor"]) {
      const plan = row.plans[scope+"-"+shape];
      assert.ok(plan, scope+"-"+shape);
      const health = plan.find(r => r.detail === "MATERIALIZE health");
      assert.ok(health);
      const descendants = new Set([health.id]);
      for (const row of plan) if (descendants.has(row.parent)) descendants.add(row.id);
      const probe = plan.filter(r => descendants.has(r.id)).map(r => r.detail);
      assert.ok(probe.some(line => /SEARCH a USING INDEX .*project_id=/.test(line)));
      assert.ok(probe.some(line => /SEARCH a USING INDEX .*\(id=/.test(line)));
      assert.ok(probe.some(line => /SEARCH k USING INDEX .*artifact_id=/.test(line)));
      for (const {detail:line, parent} of plan) {
        assert.doesNotMatch(line, /^MATERIALIZE m\b/);
        if (!line.startsWith("SCAN ")) continue;
        // All-project discovery can enumerate project metadata. Both modes also
        // iterate the materialized authorized projects (alias p) inside health.
        if (line === "SCAN p" && (scope === "implicit" || parent === health.id)) continue;
        assert.match(line,
          /^SCAN (?:(?:allowed|health|status|choice|page)\b|\(subquery-\d+\)|json_each |(?:s|artifact_search) (?:EXISTS )?VIRTUAL TABLE INDEX \d+:(?:=|M\d+))/);
      }
    }
    assert.equal(row.afterGap, row.distribution === "alone" ? 503 : 200);
  }
});
