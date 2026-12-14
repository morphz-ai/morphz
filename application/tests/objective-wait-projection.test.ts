import test from "node:test";
import assert from "node:assert/strict";
import {
  objectiveWaitKinds,
  objectiveWaitResources,
} from "../packages/application/src/objective-wait-projection.js";
import { executionWaitLabel } from "../apps/web/src/execution-wait-label.js";
import { executionActivityStatus } from "../apps/web/src/execution-activity.js";
import { objectiveDetailStatus } from "../apps/web/src/subject-sidebar-model.js";

test("waiting reasons use only exact required pending edges in the current owner generation", () => {
  const edge = {
    id: "edge",
    owner_kind: "objective",
    owner_id: "goal",
    owner_generation: 2,
    dependency_kind: "user_input",
    required: true,
    status: "pending",
  };
  const value = {
    readiness: { state: "waiting", dependency_ids: ["edge"] },
    objective: { id: "goal", generation: 2 },
    dependencies: [edge],
  };
  assert.deepEqual(objectiveWaitKinds(value), ["user_input"]);
  for (const patch of [
    { owner_kind: "thread" },
    { owner_id: "other" },
    { owner_generation: 1 },
    { required: false },
    { status: "satisfied" },
    { id: "another" },
  ])
    assert.deepEqual(
      objectiveWaitKinds({ ...value, dependencies: [{ ...edge, ...patch }] }),
      [],
    );
  assert.deepEqual(
    objectiveWaitKinds({
      ...value,
      readiness: { state: "waiting", dependency_ids: ["edge", "missing"] },
    }),
    [],
  );
  assert.equal(
    objectiveWaitKinds({ ...value, readiness: { state: "leased" } }),
    undefined,
  );
});
test("primary objective exposes the exact pending model route only with complete current dependency proof", () => {
  const edge = {
    id: "resource",
    owner_kind: "objective",
    owner_id: "goal",
    owner_generation: 2,
    dependency_kind: "resource",
    dependency_id: "model-route:kimi-k3-256k",
    required: true,
    status: "pending",
  };
  const value = {
    readiness: { state: "waiting", dependency_ids: [edge.id] },
    objective: { id: "goal", generation: 2 },
    dependencies: [edge],
  };
  assert.deepEqual(objectiveWaitResources(value), [edge.dependency_id]);
  for (const patch of [
    { owner_kind: "thread" },
    { owner_id: "other" },
    { owner_generation: 1 },
    { required: false },
    { status: "satisfied" },
  ])
    assert.equal(
      objectiveWaitResources({
        ...value,
        dependencies: [{ ...edge, ...patch }],
      }),
      undefined,
    );
  assert.equal(
    objectiveWaitResources({
      ...value,
      readiness: { state: "waiting", dependency_ids: [edge.id, "missing"] },
    }),
    undefined,
  );
});
test("Human input, approval, tasks, timer and unknown are distinct; terminal/running/stale state wins", () => {
  for (const [kind, text] of [
    ["user_input", "等待用户回复"],
    ["permission", "等待授权"],
    ["timer", "等待定时触发"],
    ["thread_group", "等待子任务结果"],
    ["delegation", "等待子智能体结果"],
    ["tool_task", "等待工具结果"],
    ["external_event", "等待外部事件"],
  ]) {
    assert.equal(executionWaitLabel([kind!]), text);
    assert.equal(objectiveDetailStatus("active", "waiting", [kind!]), text);
    assert.equal(
      executionActivityStatus(
        {
          lifecycle: "open",
          phase: "idle",
          controlState: "active",
          waitKinds: [kind!],
        },
        true,
      ).label,
      text,
    );
  }
  assert.equal(executionWaitLabel(), "等待中（未提供具体原因）");
  assert.equal(executionWaitLabel(["future"]), "等待其他条件");
  assert.equal(
    executionWaitLabel(["user_input", "timer"]),
    "等待用户回复、定时触发",
  );
  assert.equal(
    executionActivityStatus(
      { lifecycle: "open", phase: "running", waitKinds: ["user_input"] },
      true,
    ).label,
    "执行中",
  );
  assert.equal(
    executionActivityStatus(
      { lifecycle: "completed", phase: "idle", waitKinds: ["user_input"] },
      true,
    ).label,
    "已结束",
  );
  assert.equal(
    executionActivityStatus(
      { lifecycle: "open", phase: "idle", waitKinds: ["user_input"] },
      false,
    ).label,
    "状态待核对",
  );
});

test("bounded native Goal wait heads keep complete kinds without loading every dependency", () => {
  const value = {
    objective: { id: "goal", generation: 2, revision: 9 },
    readiness: { state: "waiting", dependency_ids: [] },
    dependencies: [],
    wait_head: {
      owner_kind: "objective",
      owner_id: "goal",
      generation: 2,
      revision: 9,
      pending: true,
      kinds: ["resource"],
      resources: ["model-route:kimi"],
      resources_truncated: true,
      question: null,
    },
  };
  assert.deepEqual(objectiveWaitKinds(value), ["resource"]);
  assert.deepEqual(objectiveWaitResources(value), ["model-route:kimi"]);
  for (const patch of [
    { owner_id: "foreign" },
    { generation: 3 },
    { revision: 10 },
    { owner_kind: "thread" },
  ]) {
    const wrong = { ...value, wait_head: { ...value.wait_head, ...patch } };
    assert.deepEqual(objectiveWaitKinds(wrong), []);
    assert.equal(objectiveWaitResources(wrong), undefined);
  }
  assert.equal(
    objectiveWaitKinds({
      ...value,
      readiness: { state: "leased", dependency_ids: [] },
    }),
    undefined,
  );
});
