import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  contentSchema,
  localAccess,
  type TaskContent,
} from "../packages/core/src/model.js";
import {
  taskGroups,
  taskOverviewModel,
  taskProjectLabel,
  isTaskSnoozed,
  snoozePresetIso,
  defaultTaskList,
  localDay,
  taskListOptions,
  composeDueDateValue,
  dueDateDay,
  dueDateTimePart,
  isDueOverdue,
  formatDueLabel,
  formatScheduleTimeLabel,
  formatEverySecondsLabel,
  computeSectionReorder,
  MAX_TASK_REORDER_SELECTION,
} from "../apps/web/src/task-list.js";
import { viewModelFixture } from "./view-model-fixture.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

const content = (extra: Partial<TaskContent> = {}) =>
  contentSchema.parse({
    kind: "task",
    description: "TEST",
    assigneeId: "local-human",
    model: null,
    priority: "normal",
    dueDate: null,
    assignment: "accepted",
    execution: "planned",
    delivery: "none",
    resultIds: [],
    ...extra,
  });
const create = (
  fixture: ReturnType<typeof viewModelFixture>,
  title: string,
  extra: Partial<TaskContent> = {},
) =>
  fixture.seedArtifact({
    projectId: "first-project",
    title,
    content: content(extra),
  }).id;

test("事项视图按负责人和状态独立过滤、日期分组且逾期优先，不修改日期或数据", () => {
  const fixture = viewModelFixture();
  create(fixture, "晚到期高优先级", {
    dueDate: "2026-09-15",
    priority: "high",
  });
  create(fixture, "逾期低优先级", { dueDate: "2026-09-12", priority: "low" });
  create(fixture, "今天", { dueDate: "2026-09-13" });
  create(fixture, "无日期");
  create(fixture, "Agent执行", {
    assigneeId: "morphz-agent",
    execution: "active",
  });
  create(fixture, "已完成", { execution: "completed", dueDate: "2025-01-01" });
  create(fixture, "已取消", { execution: "cancelled" });
  const before = structuredClone(fixture.state);
  const groups = taskGroups(
    before,
    localAccess.principalId,
    defaultTaskList,
    "2026-09-13",
  );
  assert.deepEqual(
    groups.map((g) => g.label),
    ["已逾期", "今天到期", "之后到期", "未设截止日期"],
  );
  assert.deepEqual(
    groups.flatMap((g) => g.tasks.map((t) => t.title)),
    ["逾期低优先级", "今天", "晚到期高优先级", "无日期"],
  );
  const agents = taskGroups(
    before,
    localAccess.principalId,
    { ...defaultTaskList, owner: "agent", status: "active" },
    "2026-09-13",
  );
  assert.deepEqual(
    agents.flatMap((g) => g.tasks.map((t) => t.title)),
    ["Agent执行"],
  );
  assert.deepEqual(
    taskGroups(
      before,
      localAccess.principalId,
      { ...defaultTaskList, query: "逾期 低" },
      "2026-09-13",
    )[0]?.tasks.map((t) => t.title),
    ["逾期低优先级"],
  );
  assert.equal(
    taskGroups(
      before,
      "unauthorized",
      { ...defaultTaskList, owner: "all" },
      "2026-09-13",
    ).length,
    0,
  );
  assert.deepEqual(fixture.state, before);
  assert.equal(localDay(new Date(2026, 0, 2, 0, 1)), "2026-01-02");
  assert.deepEqual(
    taskListOptions({ owner: "bad" as "mine", status: "bad" as "open" }),
    defaultTaskList,
  );
});

test("本人勾选完成与重新打开保留版本、回应和幂等回执；拒绝冒领、取消与陈旧版本", async () => {
  const fixture = await platformRuntimeHostFixture();
  const createTask = async (
    title: string,
    extra: { assigneeId?: string | null; dependsOnIds?: string[] } = {},
  ) => {
    const taskId = randomUUID();
    await fixture.session().createPlatformTask({
      commandId: randomUUID(),
      taskId,
      projectId: fixture.projectId,
      title,
      assigneeId: localAccess.actantId,
      ...extra,
    });
    return taskId;
  };
  try {
    const id = await createTask("本人事项");
    const command = {
      commandId: randomUUID(),
      taskId: id,
      expectedRevision: 1,
      completed: true,
    };
    await assert.rejects(
      fixture
        .session({
          principalId: "morphz-service",
          actantId: "morphz-agent",
        })
        .completePlatformTask(command),
      (error: unknown) =>
        !!error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "forbidden",
    );
    const receipt = await fixture.session().completePlatformTask(command);
    assert.deepEqual(
      await fixture.session().completePlatformTask(command),
      receipt,
    );
    const done = await fixture.session().getPlatformTaskVersion({ taskId: id });
    assert.equal(done.execution, "completed");
    assert.equal(done.revision, 2);
    assert.equal(
      (await fixture.session().listPlatformTaskResponses({ taskId: id }))
        .length,
      0,
    );
    assert.equal(
      (fixture.store.runtimeState() as { deliveries?: unknown[] } | null)
        ?.deliveries?.length ?? 0,
      0,
    );
    await assert.rejects(
      fixture
        .session()
        .completePlatformTask({ ...command, commandId: randomUUID() }),
      /已变化/,
    );
    await fixture.session().completePlatformTask({
      ...command,
      commandId: randomUUID(),
      expectedRevision: 2,
      completed: false,
    });
    await fixture.reopen();
    assert.equal(
      (await fixture.session().getPlatformTaskVersion({ taskId: id }))
        .execution,
      "planned",
    );
    assert.equal(
      (
        await fixture
          .session()
          .getPlatformTaskVersion({ taskId: id, revision: 2 })
      ).execution,
      "completed",
    );
    assert.deepEqual(
      await fixture.session().completePlatformTask(command),
      receipt,
    );
    assert.equal(
      (await fixture.session().getPlatformTaskVersion({ taskId: id })).revision,
      3,
    );
    const agentId = await createTask("Agent事项", {
      assigneeId: "morphz-agent",
    });
    await fixture.session().completePlatformTask({
      commandId: randomUUID(),
      taskId: agentId,
      expectedRevision: 1,
      completed: true,
    });
    const completedAgentTask = await fixture
      .session()
      .getPlatformTaskVersion({ taskId: agentId });
    assert.equal(completedAgentTask.execution, "completed");
    assert.equal(completedAgentTask.delivery, "accepted");
    await fixture.session().completePlatformTask({
      commandId: randomUUID(),
      taskId: agentId,
      expectedRevision: 2,
      completed: false,
    });
    const reopenedAgentTask = await fixture
      .session()
      .getPlatformTaskVersion({ taskId: agentId });
    assert.equal(reopenedAgentTask.execution, "planned");
    assert.equal(reopenedAgentTask.delivery, "none");
    const unassignedId = await createTask("未指派事项", {
      assigneeId: null,
    });
    await assert.rejects(
      fixture.session().completePlatformTask({
        ...command,
        commandId: randomUUID(),
        taskId: unassignedId,
      }),
      /只有当前负责人/,
    );
    const cancelledId = await createTask("取消事项");
    await fixture.session().revisePlatformTask({
      commandId: randomUUID(),
      taskId: cancelledId,
      expectedRevision: 1,
      execution: "cancelled",
    });
    await assert.rejects(
      fixture.session().completePlatformTask({
        ...command,
        commandId: randomUUID(),
        taskId: cancelledId,
        expectedRevision: 2,
      }),
      /已取消/,
    );
    const handoff = await createTask("需要交接");
    await createTask("已安排的后续工作", {
      assigneeId: "morphz-agent",
      dependsOnIds: [handoff],
    });
    await assert.rejects(
      fixture.session().completePlatformTask({
        ...command,
        commandId: randomUUID(),
        taskId: handoff,
      }),
      /提交结果/,
    );
    fixture.assertNoLegacyData();
  } finally {
    await fixture.close();
  }
});

test("单页四层流：待验收、我的事项、智能体及底部延后/已完成分区", () => {
  const fixture = viewModelFixture();
  const agent = fixture.state.actants.find((a) => a.kind === "agent")!;
  const project = fixture.state.projects[0]!;
  const create = (
    id: string,
    title: string,
    extra: Partial<TaskContent> = {},
  ) => {
    fixture.state.artifacts.push({
      id,
      projectId: project.id,
      title,
      content: content(extra),
      revision: 1,
      createdBy: { principalId: localAccess.principalId, actantId: localAccess.actantId },
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
      versions: [],
      source: null,
    });
  };
  create("t-backlog", "一般待办", { dueDate: "2026-12-20" });
  create("t-today", "今天确认", { dueDate: "2026-12-13" });
  create("t-snoozed", "延后处理", {
    snoozeUntil: "2026-12-14T09:00:00.000Z",
  });
  create("t-done", "完成归档", { execution: "completed" });
  create("t-review", "待验收成果", {
    assigneeId: agent.id,
    delivery: "ready",
  });
  create("t-agent-idle", "智能体待启动", { assigneeId: agent.id });
  create("t-agent-active", "智能体运行中", {
    assigneeId: agent.id,
    execution: "active",
  });

  const nowIso = "2026-12-13T10:00:00.000Z";
  assert.equal(
    isTaskSnoozed(
      content({ snoozeUntil: "2026-12-14T09:00:00.000Z" }) as TaskContent,
      nowIso,
    ),
    true,
  );
  assert.ok(snoozePresetIso("tomorrow").includes("T"));

  const overview = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    nowIso,
  );
  // Active sections strictly honor authoritative taskOrder (no implicit override by due date or running state).
  assert.deepEqual(
    overview.activeSections.map((s) => [s.label, s.tasks.map((t) => t.id)]),
    [
      ["需要你", ["t-review"]],
      ["我的事项", ["t-backlog", "t-today"]],
      ["智能体", ["t-agent-active", "t-agent-idle"]],
    ],
  );
  // Explicit manual order persists when moving overdue/active tasks ahead or undated/idle tasks ahead.
  fixture.state.taskOrder = [
    "t-today",
    "t-backlog",
    "t-agent-active",
    "t-agent-idle",
    "t-review",
    "t-snoozed",
    "t-done",
  ];
  const reordered = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    nowIso,
  );
  assert.deepEqual(
    reordered.activeSections.map((s) => [s.label, s.tasks.map((t) => t.id)]),
    [
      ["需要你", ["t-review"]],
      ["我的事项", ["t-today", "t-backlog"]],
      ["智能体", ["t-agent-active", "t-agent-idle"]],
    ],
  );
  fixture.state.taskOrder = [
    "t-backlog",
    "t-today",
    "t-agent-idle",
    "t-agent-active",
    "t-review",
    "t-snoozed",
    "t-done",
  ];
  const manualBacklogFirst = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    nowIso,
  );
  assert.deepEqual(
    manualBacklogFirst.activeSections.map((s) => [
      s.label,
      s.tasks.map((t) => t.id),
    ]),
    [
      ["需要你", ["t-review"]],
      ["我的事项", ["t-backlog", "t-today"]],
      ["智能体", ["t-agent-idle", "t-agent-active"]],
    ],
  );
  assert.deepEqual(
    overview.snoozedTasks.map((t) => t.id),
    ["t-snoozed"],
  );
  assert.deepEqual(
    overview.completedTasks.map((t) => t.id),
    ["t-done"],
  );

  const mineOnly = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    { ...defaultTaskList, focus: "mine" },
    "2026-12-13",
    nowIso,
  );
  assert.deepEqual(
    mineOnly.activeSections.map((s) => s.label),
    ["需要你", "我的事项"],
  );

  const allStatus = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    { ...defaultTaskList, owner: "all", status: "all", focus: "overview" },
    "2026-12-13",
    nowIso,
  );
  assert.deepEqual(
    allStatus.activeSections.map((s) => s.label),
    ["需要你", "我的事项", "智能体"],
  );
  assert.equal(allStatus.completedTasks.length, 1);
  assert.equal(allStatus.snoozedTasks.length, 1);
});

test("事项项目显示标签把 inbox 与 desk 展示为无项目，并持久化 quickProjectId", () => {
  assert.equal(taskProjectLabel({ kind: "inbox", title: "事项" }), "无项目");
  assert.equal(taskProjectLabel({ kind: "desk", title: "未归项目" }), "无项目");
  assert.equal(
    taskProjectLabel({ kind: "project", title: "Morphz 产品" }),
    "Morphz 产品",
  );
  assert.deepEqual(taskListOptions(), defaultTaskList);
  assert.equal(
    taskListOptions({ quickProjectId: "inbox-1" }).quickProjectId,
    "inbox-1",
  );
});

test("截止时间与定时触发辅助函数兼容纯日期和精确到分钟的 ISO 时间戳", () => {
  const composed = composeDueDateValue("2026-12-13", "06:40");
  assert.ok(composed && composed.includes("T"));
  assert.equal(dueDateDay(composed!), "2026-12-13");
  assert.equal(dueDateTimePart(composed!), "06:40");
  assert.equal(composeDueDateValue("2026-12-13", ""), "2026-12-13");
  assert.equal(composeDueDateValue("", "06:40"), null);

  assert.equal(dueDateDay("2026-12-13"), "2026-12-13");
  assert.equal(dueDateTimePart("2026-12-13"), "");

  assert.equal(formatDueLabel("2026-12-13", "2026-12-13"), "今天");
  assert.equal(formatDueLabel(composed!, "2026-12-13"), "今天 06:40");
  assert.equal(formatScheduleTimeLabel(composed!, "2026-12-12"), "明天 06:40");
  assert.equal(formatEverySecondsLabel(3600), "每小时");
  assert.equal(formatEverySecondsLabel(86400), "每天");

  const dueMs = Date.parse(composed!);
  assert.equal(isDueOverdue(composed!, "2026-12-13", dueMs - 60_000), false);
  assert.equal(isDueOverdue(composed!, "2026-12-13", dueMs + 60_000), true);

  const fixture = viewModelFixture();
  const timed = create(fixture, "今晚截止", { dueDate: composed! });
  const dated = create(fixture, "纯日期今天", { dueDate: "2026-12-13" });
  // 同一创建时间下显式提供事项顺序，避免随机 UUID 决定组内顺序。
  fixture.state.taskOrder = [dated, timed];
  const beforeDueGroups = taskGroups(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    undefined,
    dueMs - 60_000,
  );
  assert.deepEqual(
    beforeDueGroups.map((g) => [g.label, g.tasks.map((t) => t.title)]),
    [["今天到期", ["纯日期今天", "今晚截止"]]],
  );
  const afterDueGroups = taskGroups(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    undefined,
    dueMs + 60_000,
  );
  assert.deepEqual(
    afterDueGroups.map((g) => [g.label, g.tasks.map((t) => t.title)]),
    [
      ["已逾期", ["今晚截止"]],
      ["今天到期", ["纯日期今天"]],
    ],
  );
});

test("已完成与已取消事项按最近更新倒序排列（总览抽屉与状态筛选一致）", () => {
  const fixture = viewModelFixture();
  const pushEnded = (
    id: string,
    title: string,
    execution: "completed" | "cancelled",
    updatedAt: string,
  ) => {
    const seededId = create(fixture, title, {
      assigneeId: localAccess.actantId,
      execution,
    });
    const artifact = fixture.state.artifacts.find((a) => a.id === seededId)!;
    artifact.id = id;
    artifact.createdAt = "2026-10-01T00:00:00.000Z";
    artifact.updatedAt = updatedAt;
    fixture.state.taskOrder = fixture.state.taskOrder.map((t) =>
      t === seededId ? id : t,
    );
  };

  pushEnded("c-old", "更早完成事项", "completed", "2026-10-24T08:00:00.000Z");
  pushEnded("c-mid", "中间完成事项", "completed", "2026-11-15T08:00:00.000Z");
  pushEnded("c-new", "最近完成事项", "completed", "2026-12-13T10:00:00.000Z");
  pushEnded("x-old", "更早取消事项", "cancelled", "2026-10-10T08:00:00.000Z");
  pushEnded("x-new", "最近取消事项", "cancelled", "2026-12-12T10:00:00.000Z");

  const overview = taskOverviewModel(
    fixture.state,
    localAccess.principalId,
    defaultTaskList,
    "2026-12-13",
    "2026-12-13T10:00:00.000Z",
  );
  assert.deepEqual(
    overview.completedTasks.map((t) => t.id),
    ["c-new", "c-mid", "c-old"],
  );
  assert.deepEqual(
    overview.cancelledTasks.map((t) => t.id),
    ["x-new", "x-old"],
  );

  const completedOnly = taskGroups(
    fixture.state,
    localAccess.principalId,
    { ...defaultTaskList, status: "completed" },
    "2026-12-13",
  );
  assert.deepEqual(
    completedOnly[0]?.tasks.map((t) => t.id),
    ["c-new", "c-mid", "c-old"],
  );
  const cancelledOnly = taskGroups(
    fixture.state,
    localAccess.principalId,
    { ...defaultTaskList, status: "cancelled" },
    "2026-12-13",
  );
  assert.deepEqual(
    cancelledOnly[0]?.tasks.map((t) => t.id),
    ["x-new", "x-old"],
  );
});

test("computeSectionReorder 仅重排受影响切片并保留其他分组与未加载槽位", () => {
  // No-op & invalid inputs
  assert.equal(computeSectionReorder(["a", "b"], ["a", "b"], 0, 0), null);
  assert.equal(computeSectionReorder(["a"], ["a"], 0, 0), null);
  assert.equal(computeSectionReorder(["a", "b"], ["a", "b"], -1, 1), null);
  assert.equal(computeSectionReorder(["a", "b"], ["a", "b"], 0, 2), null);

  // Move up across interleaved tasks from other sections/pages
  const baseOrder = ["other-0", "m1", "other-1", "m2", "other-2", "m3", "m4", "other-3"];
  const section = ["m1", "m2", "m3", "m4"];
  const upPlan = computeSectionReorder(baseOrder, section, 2, 0);
  assert.ok(upPlan);
  assert.deepEqual(upPlan.affectedTaskIds, ["m3", "m1", "m2"]);
  assert.deepEqual(upPlan.nextTaskOrder, [
    "other-0",
    "m3",
    "other-1",
    "m1",
    "other-2",
    "m2",
    "m4",
    "other-3",
  ]);

  // Move down inside a minimal slice (does not touch leading item m1)
  const downPlan = computeSectionReorder(baseOrder, section, 1, 3);
  assert.ok(downPlan);
  assert.deepEqual(downPlan.affectedTaskIds, ["m3", "m4", "m2"]);
  assert.deepEqual(downPlan.nextTaskOrder, [
    "other-0",
    "m1",
    "other-1",
    "m3",
    "other-2",
    "m4",
    "m2",
    "other-3",
  ]);

  // Appends section tasks missing from baseTaskOrder (e.g. paginated loadMoreTasks)
  const partialBase = ["m1", "m2"];
  const partialPlan = computeSectionReorder(partialBase, ["m1", "m2", "m3"], 2, 0);
  assert.ok(partialPlan);
  assert.deepEqual(partialPlan.affectedTaskIds, ["m3", "m1", "m2"]);
  assert.deepEqual(partialPlan.nextTaskOrder, ["m3", "m1", "m2"]);

  // Range over 500 is observable via affectedTaskIds.length > MAX_TASK_REORDER_SELECTION
  const big = Array.from({ length: MAX_TASK_REORDER_SELECTION + 2 }, (_, i) => `t-${i}`);
  const bigPlan = computeSectionReorder(big, big, big.length - 1, 0);
  assert.ok(bigPlan);
  assert.ok(bigPlan.affectedTaskIds.length > MAX_TASK_REORDER_SELECTION);
});
