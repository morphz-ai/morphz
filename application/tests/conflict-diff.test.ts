import test from "node:test";
import assert from "node:assert/strict";
import {
  computeLineDiff,
  formatArtifactComparable,
} from "../apps/web/src/conflict-diff.js";
import { nextLocalDay, targetDueDateForGroup } from "../apps/web/src/task-list.js";

test("computeLineDiff reports exact line-level additions/removals and keeps all latest lines", () => {
  const latest = "第一行\n第二行（服务端）\n第三行\n第四行";
  const draft = "第一行\n第二行（本地草稿）\n第三行\n第四行\n新增第五行";
  const result = computeLineDiff(latest, draft);
  assert.equal(result.truncated, false);
  assert.equal(result.removed, 1);
  assert.equal(result.added, 2);
  const reconstructedLatest = result.lines
    .filter((l) => l.kind !== "added")
    .map((l) => l.text)
    .join("\n");
  assert.equal(reconstructedLatest, latest);
});

test("computeLineDiff falls back cleanly on large inputs without losing latest lines", () => {
  const latest = Array.from({ length: 450 }, (_, i) => `L-${i}`).join("\n");
  const draft = Array.from({ length: 450 }, (_, i) => `D-${i}`).join("\n");
  const result = computeLineDiff(latest, draft);
  assert.equal(result.truncated, true);
  assert.equal(result.removed, 450);
  assert.equal(result.added, 450);
  const reconstructedLatest = result.lines
    .filter((l) => l.kind !== "added")
    .map((l) => l.text)
    .join("\n");
  assert.equal(reconstructedLatest, latest);
});

test("formatArtifactComparable formats interactive tables cleanly", () => {
  const text = formatArtifactComparable("表格", {
    kind: "interactive",
    layout: "table",
    description: "季度汇总",
    columns: [
      { id: "name", title: "名称", type: "text", required: true },
      { id: "done", title: "完成", type: "boolean", required: false },
    ],
    rows: [{ id: "r1", cells: { name: "Alpha", done: true } }],
  });
  assert.match(text, /视图：表格/);
  assert.match(text, /名称: Alpha/);
  assert.match(text, /完成: 是/);
});

test("nextLocalDay and targetDueDateForGroup handle month rollovers and allowed drop targets", () => {
  assert.equal(nextLocalDay("2026-12-31"), "2027-01-01");
  assert.equal(nextLocalDay("2026-02-28"), "2026-03-01");
  assert.equal(targetDueDateForGroup("今天到期", "2026-12-07"), "2026-12-07");
  assert.equal(targetDueDateForGroup("之后到期", "2026-12-07"), "2026-12-08");
  assert.equal(targetDueDateForGroup("未设截止日期", "2026-12-07"), null);
  assert.equal(targetDueDateForGroup("已逾期", "2026-12-07"), undefined);
  assert.equal(targetDueDateForGroup("已完成", "2026-12-07"), undefined);
});
