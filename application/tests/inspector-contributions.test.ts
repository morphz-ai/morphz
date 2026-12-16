import assert from "node:assert/strict";
import test from "node:test";
import {
  INTRINSIC_SUBJECT_VIEWS,
  MAX_APP_INSPECTOR_TABS,
  isIntrinsicSubjectView,
  normalizeInspectorContribution,
  resolveActiveInspectorTab,
  selectPrimaryInspectorContribution,
  type InspectorPanelContribution,
} from "../apps/web/src/host/inspector-contributions.js";

function item(
  overrides: Partial<InspectorPanelContribution> & { id: string },
): InspectorPanelContribution {
  return {
    appId: "test.app",
    label: overrides.id,
    icon: "layers",
    render: () => null,
    ...overrides,
  };
}

test("isIntrinsicSubjectView recognizes all fixed platform tabs and single slot cap", () => {
  assert.equal(MAX_APP_INSPECTOR_TABS, 1);
  for (const id of INTRINSIC_SUBJECT_VIEWS) {
    assert.equal(isIntrinsicSubjectView(id), true);
  }
  assert.equal(isIntrinsicSubjectView("annotations"), false);
  assert.equal(isIntrinsicSubjectView("writing:outline"), false);
});

test("normalizeInspectorContribution rejects intrinsic ID collisions and empty IDs", () => {
  for (const reserved of INTRINSIC_SUBJECT_VIEWS) {
    assert.equal(
      normalizeInspectorContribution(item({ id: reserved, label: "hijack" })),
      null,
    );
  }
  assert.equal(normalizeInspectorContribution(item({ id: "" })), null);
  assert.equal(normalizeInspectorContribution(null), null);
  assert.equal(normalizeInspectorContribution(undefined), null);

  const valid = item({ id: "annotations", label: "批注" });
  assert.equal(normalizeInspectorContribution(valid), valid);
});

test("监视器和批注共用前台应用位，过期页签不能恢复后台面板", () => {
  const panel = item({ id: "annotations" });
  const monitor = item({ id: "monitor", appId: "morphz.monitor" });
  assert.equal(isIntrinsicSubjectView("monitor"), false);
  assert.equal(normalizeInspectorContribution(monitor), monitor);
  assert.equal(resolveActiveInspectorTab("monitor", monitor), "monitor");
  assert.equal(resolveActiveInspectorTab("monitor", panel), "activity");
  assert.equal(resolveActiveInspectorTab("annotations", monitor), "activity");
  assert.equal(resolveActiveInspectorTab("monitor", null), "activity");
});

test("selectPrimaryInspectorContribution returns at most the single highest-priority valid slot", () => {
  const chosen = selectPrimaryInspectorContribution([
    item({ id: "activity", label: "hijack", order: 1 }),
    item({ id: "secondary", label: "次级", order: 20 }),
    item({ id: "default-order", label: "默认" }),
    item({ id: "primary", label: "主面板", order: 10 }),
    item({ id: "primary", label: "重复项", order: 5 }),
  ]);

  assert.deepEqual(chosen ? [chosen.id, chosen.label] : null, [
    "primary",
    "主面板",
  ]);
  assert.equal(selectPrimaryInspectorContribution([]), null);
});

test("resolveActiveInspectorTab keeps valid intrinsic or active contribution and falls back to activity", () => {
  const activePanel = item({ id: "annotations" });
  assert.equal(
    resolveActiveInspectorTab("permissions", activePanel),
    "permissions",
  );
  assert.equal(
    resolveActiveInspectorTab("annotations", activePanel),
    "annotations",
  );
  assert.equal(resolveActiveInspectorTab("annotations", null), "activity");
  assert.equal(
    resolveActiveInspectorTab("writing:workspace", activePanel),
    "activity",
  );
});
