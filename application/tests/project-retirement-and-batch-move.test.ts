import test from "node:test";
import assert from "node:assert/strict";
import { applicationFailure } from "../packages/application/src/application.js";
import { PlatformStorageError } from "../packages/platform/src/store.js";
import {
  describeProjectRetirementBlocker,
  formatProjectRetirementBlockedMessage,
  formatRetirementInterval,
  isProjectRetirementRunBlocking,
  projectRetirementConflictDetailsSchema,
} from "../packages/core/src/projects.js";
import {
  ApplicationRequestError,
  HttpApplicationClient,
} from "../packages/core/src/http-application-client.js";
import { buildProjectOptionLabels } from "../apps/web/src/project-option-labels.js";
import type { Workspace } from "../packages/core/src/model.js";

test("归档阻断明细格式化、摘要与 schema 校验保持一致", () => {
  assert.equal(formatRetirementInterval(60), "1 分钟");
  assert.equal(formatRetirementInterval(3600), "1 小时");
  assert.equal(formatRetirementInterval(86400), "1 天");
  assert.equal(formatRetirementInterval(90), "90 秒");

  const pausedReason = describeProjectRetirementBlocker({
    schedule: { status: "paused", intervalSeconds: 300 },
    thread: { lifecycle: "completed" },
  });
  assert.equal(pausedReason, "已暂停（需取消安排） · 周期：每 5 分钟");

  const periodicDoneReason = describeProjectRetirementBlocker({
    schedule: { status: "completed", intervalSeconds: 60 },
    thread: { lifecycle: "completed" },
  });
  assert.equal(periodicDoneReason, "周期安排未取消 · 周期：每 1 分钟");

  const openReason = describeProjectRetirementBlocker({
    schedule: { status: "dispatched", intervalSeconds: null },
    thread: { lifecycle: "open" },
  });
  assert.equal(openReason, "执行中 · 已派发执行");

  const details = projectRetirementConflictDetailsSchema.parse({
    kind: "project_retirement_blocked",
    blockers: [
      {
        kind: "task_run",
        taskId: "task-1",
        taskTitle: "每日巡检",
        runNumber: 3,
        scheduleId: "task_0001",
        scheduleStatus: "paused",
        threadLifecycle: "completed",
        intervalSeconds: 300,
        notBefore: "2026-12-16T10:00:00.000Z",
        reason: pausedReason,
      },
    ],
    hasMore: false,
  });
  assert.match(
    formatProjectRetirementBlockedMessage(details.blockers, false),
    /^项目仍有进行中或周期性的事项执行：「每日巡检」（已暂停（需取消安排） · 周期：每 5 分钟）。$/,
  );
  assert.match(
    formatProjectRetirementBlockedMessage(details.blockers, true),
    /等。$/,
  );
});

test("isProjectRetirementRunBlocking 与 describeProjectRetirementBlocker 精确区分一次性终态与活跃阻断", () => {
  // 1) 一次性任务在 Runtime 派发后 schedule.status 永久停留在 dispatched，线程终态时不再阻断
  for (const lifecycle of ["completed", "failed", "cancelled"] as const) {
    assert.equal(
      isProjectRetirementRunBlocking(
        {
          schedule: { status: "dispatched", intervalSeconds: null },
          thread: { lifecycle },
        },
        {
          requestIntervalSeconds: null,
          sourceWatchOpen: false,
          bridgeStopRequested: false,
          bridgeControlPending: null,
        },
      ),
      false,
    );
  }

  // 2) 一次性任务仍在进行中 / 排队 / 暂停时必须阻断
  assert.equal(
    isProjectRetirementRunBlocking({
      schedule: { status: "dispatched", intervalSeconds: null },
      thread: { lifecycle: "open" },
    }),
    true,
  );
  assert.equal(
    isProjectRetirementRunBlocking({
      schedule: { status: "queued", intervalSeconds: null },
      thread: { lifecycle: "completed" },
    }),
    true,
  );
  assert.equal(
    isProjectRetirementRunBlocking({
      schedule: { status: "paused", intervalSeconds: null },
      thread: { lifecycle: "completed" },
    }),
    true,
  );

  // 3) 周期性任务即使 thread 已结束且 schedule 为 dispatched/completed 仍必须阻断
  for (const status of [
    {
      schedule: { status: "dispatched" as const, intervalSeconds: 60 },
      thread: { lifecycle: "completed" as const },
      link: undefined,
      expectedReason: "已派发执行 · 周期：每 1 分钟",
    },
    {
      schedule: { status: "dispatched" as const, intervalSeconds: null },
      thread: { lifecycle: "completed" as const },
      link: { requestIntervalSeconds: 120 },
      expectedReason: "已派发执行 · 周期：每 2 分钟",
    },
    {
      schedule: { status: "completed" as const, intervalSeconds: 300 },
      thread: { lifecycle: "completed" as const },
      link: undefined,
      expectedReason: "周期安排未取消 · 周期：每 5 分钟",
    },
  ]) {
    assert.equal(
      isProjectRetirementRunBlocking(status, status.link),
      true,
    );
    assert.equal(
      describeProjectRetirementBlocker(status, status.link),
      status.expectedReason,
    );
  }

  // 4) 周期性任务在 schedule 已取消时：thread 终态放行，thread open 仍阻断
  assert.equal(
    isProjectRetirementRunBlocking(
      {
        schedule: { status: "cancelled", intervalSeconds: 60 },
        thread: { lifecycle: "completed" },
      },
      { requestIntervalSeconds: 60 },
    ),
    false,
  );
  assert.equal(
    isProjectRetirementRunBlocking(
      {
        schedule: { status: "cancelled", intervalSeconds: 60 },
        thread: { lifecycle: "open" },
      },
      { requestIntervalSeconds: 60 },
    ),
    true,
  );
  assert.equal(
    describeProjectRetirementBlocker(
      {
        schedule: { status: "cancelled", intervalSeconds: 60 },
        thread: { lifecycle: "open" },
      },
      { requestIntervalSeconds: 60 },
    ),
    "执行中",
  );

  // 5) 一次性任务线程已结束，但仍有未停止来源关注 / 未确认停止或控制指令时必须阻断并给出准确原因
  const settledOneShot = {
    schedule: { status: "dispatched" as const, intervalSeconds: null },
    thread: { lifecycle: "completed" as const },
  };
  assert.equal(
    isProjectRetirementRunBlocking(settledOneShot, { sourceWatchOpen: true }),
    true,
  );
  assert.equal(
    describeProjectRetirementBlocker(settledOneShot, { sourceWatchOpen: true }),
    "来源变更关注尚未停止",
  );

  assert.equal(
    isProjectRetirementRunBlocking(settledOneShot, { bridgeStopRequested: true }),
    true,
  );
  assert.equal(
    describeProjectRetirementBlocker(settledOneShot, { bridgeStopRequested: true }),
    "停止执行尚未确认",
  );

  for (const [pending, label] of [
    ["pause", "暂停控制尚未确认"],
    ["resume", "恢复控制尚未确认"],
    ["cancel", "取消控制尚未确认"],
  ] as const) {
    assert.equal(
      isProjectRetirementRunBlocking(settledOneShot, {
        bridgeControlPending: pending,
      }),
      true,
    );
    assert.equal(
      describeProjectRetirementBlocker(settledOneShot, {
        bridgeControlPending: pending,
      }),
      label,
    );
  }
});

test("applicationFailure 与 HttpApplicationClient 完整透传 details 阻断明细", async () => {
  const details = {
    kind: "project_retirement_blocked",
    blockers: [
      {
        kind: "task_run",
        taskId: "task-1",
        taskTitle: "巡检任务",
        runNumber: 1,
        scheduleId: "task_abcdef0123456789abcdef0123456789abcdef01",
        scheduleStatus: "queued",
        threadLifecycle: "open",
        intervalSeconds: null,
        notBefore: null,
        reason: "执行中 · 排队等待执行",
      },
    ],
    hasMore: false,
  };
  const err = new PlatformStorageError(
    "conflict",
    "项目仍有进行中或周期性的事项执行：「巡检任务」（执行中 · 排队等待执行）。",
    "project_retirement_blocked",
    details,
  );
  const failure = applicationFailure(err);
  assert.equal(failure.status, 409);
  assert.equal(failure.code, "project_retirement_blocked");
  assert.deepEqual(failure.details, details);

  const client = new HttpApplicationClient("https://example.test", async () => {
    return new Response(
      JSON.stringify({
        code: failure.code,
        message: failure.message,
        details: failure.details,
      }),
      {
        status: failure.status,
        headers: { "Content-Type": "application/json" },
      },
    );
  });

  await assert.rejects(
    () =>
      client.call("projects.state", {
        commandId: "cmd-1",
        projectId: "proj-1",
        expectedRevision: 1,
        state: "archived",
      }),
    (caught: unknown) => {
      assert.ok(caught instanceof ApplicationRequestError);
      assert.equal(caught.status, 409);
      assert.equal(caught.code, "project_retirement_blocked");
      assert.deepEqual(caught.details, details);
      return true;
    },
  );
});

test("buildProjectOptionLabels 仅在重名项目间追加日期与短 ID 区分", () => {
  const projects: Workspace["projects"] = [
    {
      id: "proj-unique-1111",
      kind: "project",
      title: "独立项目",
      members: ["local-owner"],
      revision: 1,
      createdAt: "2026-12-10T08:00:00.000Z",
      updatedAt: "2026-12-10T08:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
    },
    {
      id: "proj-morphz-old1",
      kind: "project",
      title: "Morphz",
      members: ["local-owner"],
      revision: 1,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
    },
    {
      id: "proj-morphz-new2",
      kind: "project",
      title: "Morphz",
      members: ["local-owner"],
      revision: 1,
      createdAt: "2026-12-16T08:00:00.000Z",
      updatedAt: "2026-12-16T08:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
    },
    {
      id: "desk-1234",
      kind: "desk",
      title: "我的工作台",
      members: ["local-owner"],
      revision: 1,
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-01T08:00:00.000Z",
      archivedAt: null,
      deletedAt: null,
    },
  ];
  const labels = buildProjectOptionLabels(projects);
  assert.equal(labels.get("proj-unique-1111"), "独立项目");
  assert.equal(labels.get("desk-1234"), "无项目");
  assert.match(labels.get("proj-morphz-old1")!, /^Morphz（12-01 · #old1）$/);
  assert.match(labels.get("proj-morphz-new2")!, /^Morphz（12-16 · #new2）$/);
});
