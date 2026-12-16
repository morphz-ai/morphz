import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { viewModelFixture } from "./view-model-fixture.js";
import { RuntimeTaskRunStatusReader } from "../packages/application/src/runtime-task-run-status.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { localAccess, type Operation } from "../packages/core/src/model.js";
import {
  projectActivity,
  projectDirectoryMetrics,
  projectRetirementConflictDetailsSchema,
  projectStatus,
} from "../packages/core/src/projects.js";
import { PlatformStorageError } from "../packages/platform/src/store.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
const input = (projectId: string, conversationId?: string): Operation => ({
  type: "record-input",
  projectId,
  conversationId,
  artifactId: null,
  artifactRevision: null,
  body: "测试项目管理",
  selection: "",
  targetActantId: "morphz-agent",
});

test("项目生命周期保留原件版本和持续对话，归档／删除不删除应用私库", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const id = f.projectId;
    const doc = await f.session().createPlatformDocument({
      commandId: randomUUID(),
      objectId: "lifecycle-document",
      projectId: id,
      title: "生命周期结果",
      markdown: "原文",
    });
    const spaces = await f.session().ensurePlatformSpaces();
    const receipt = await f.session().platformMessage({
      commandId: randomUUID(),
      operation: input(id, spaces.dialogueId),
    });
    await f.session().cancelInput(receipt.entityId);
    const before = structuredClone(f.store.runtimeState());
    const original = await f
      .session()
      .readPlatformDocument({ contentId: doc.contentId, revision: 1 });
    await f.session().renamePlatformProject({
      commandId: randomUUID(),
      projectId: id,
      expectedRevision: 1,
      title: "改名",
    });
    await assert.rejects(
      f.session().changePlatformProjectState({
        commandId: randomUUID(),
        projectId: id,
        expectedRevision: 1,
        state: "deleted",
      }),
      /已更新/,
    );
    const archive = {
      commandId: randomUUID(),
      projectId: id,
      expectedRevision: 2,
      state: "archived",
    };
    assert.equal(await f.session().changePlatformProjectState(archive), id);
    assert.equal(await f.session().changePlatformProjectState(archive), id);
    await assert.rejects(
      f.session().platformMessage({
        commandId: randomUUID(),
        operation: input(id, spaces.dialogueId),
      }),
      { code: "forbidden" },
    );
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId: id,
      expectedRevision: 3,
      state: "deleted",
    });
    assert.equal(
      (
        await f
          .session()
          .search({ query: "生命周期结果", offset: 0, limit: 20 })
      ).total,
      0,
    );
    await assert.rejects(
      f
        .session()
        .readPlatformDocument({ contentId: doc.contentId, revision: 1 }),
      { code: "not_found" },
    );
    assert.deepEqual(f.store.runtimeState(), before);
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId: id,
      expectedRevision: 4,
      state: "active",
    });
    assert.equal(
      (
        await f
          .session()
          .search({ query: "生命周期结果", offset: 0, limit: 20 })
      ).total,
      1,
    );
    const restored = await f.session().getPlatformProject({ projectId: id });
    assert.equal(
      projectStatus({
        ...restored,
        members: restored.memberPrincipalIds,
        ownerPrincipalId: restored.ownerPrincipalId ?? undefined,
      }),
      "active",
    );
    for (const projectId of [spaces.dialogueId, spaces.deskId, spaces.inboxId])
      await assert.rejects(
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "deleted",
        }),
        /默认空间/,
      );
    await f.reopen();
    assert.deepEqual(
      await f
        .session()
        .readPlatformDocument({ contentId: doc.contentId, revision: 1 }),
      original,
    );
    assert.deepEqual(f.store.runtimeState(), before);
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("项目归档和删除阻止在途、未确认与周期执行；从不隐式停止任务", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const id = f.projectId;
    const pending = await f.session().platformMessage({
      commandId: randomUUID(),
      operation: input(id),
    });
    const retire = (state: "archived" | "deleted") =>
      f.session().changePlatformProjectState({
        commandId: randomUUID(),
        projectId: id,
        expectedRevision: 1,
        state,
      });
    for (const state of ["archived", "deleted"] as const)
      await assert.rejects(retire(state), /正在处理/);
    assert.equal(
      (await f.session().getPlatformProject({ projectId: id })).revision,
      1,
    );
    await f.session().cancelInput(pending.entityId);
    const taskId = "periodic-task";
    await f.session().createPlatformTask({
      commandId: randomUUID(),
      taskId,
      projectId: id,
      title: "周期任务",
      description: "合成",
      assigneeId: "morphz-agent",
      everySeconds: 60,
    });
    const admission = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        f.domains.content.platform.requestTaskRun(actor, {
          commandId: randomUUID(),
          taskId,
          expectedRevision: 1,
          sessionId: "controlled-periodic-session",
          intent: "合成执行",
          notBefore: "2026-09-30T00:00:00.000Z",
        }),
    );
    const original = await f.session().getPlatformTaskVersion({ taskId });
    await assert.rejects(retire("deleted"), /未确认的事项执行请求/);
    assert.deepEqual(
      await f.session().getPlatformTaskVersion({ taskId }),
      original,
    );
    const receipt = {
      schedule: {
        id: admission.request.id,
        thread_id: "controlled-periodic-thread",
        revision: 1,
        status: "queued" as const,
        not_before: admission.request.not_before,
        interval_seconds: 60,
      },
      thread: {
        thread_id: "controlled-periodic-thread",
        session_id: admission.sessionId,
        root_turn_id: "client-schedule-" + admission.request.id,
        lifecycle: "open" as const,
      },
    };
    await f.domains.content.platform.confirmTaskRun(
      f.store.identity(),
      admission.eventId,
      receipt,
    );
    // Only the Runtime read transport is controlled. Status parsing, exact
    // schedule/thread provenance, retirement fencing and persistence are real.
    let scheduleStatus: "queued" | "completed" | "cancelled" = "queued";
    let lifecycle: "open" | "completed" | "cancelled" = "open";
    f.runtime.taskRunStatusReader = () =>
      new RuntimeTaskRunStatusReader(async (path, access) => {
        assert.deepEqual(access, localAccess);
        if (path.endsWith("/schedules/" + admission.request.id))
          return { ...receipt.schedule, revision: 2, status: scheduleStatus };
        assert.ok(
          path.endsWith(
            "/turns/client-schedule-" + admission.request.id + "/thread",
          ),
        );
        return { ...receipt.thread, revision: 2, lifecycle };
      });
    await assert.rejects(retire("archived"), /进行中或周期性的事项执行/);
    scheduleStatus = "completed";
    lifecycle = "completed";
    await assert.rejects(retire("archived"), /进行中或周期性的事项执行/);
    assert.deepEqual(
      await f.session().getPlatformTaskVersion({ taskId }),
      original,
    );
    scheduleStatus = "cancelled";
    lifecycle = "cancelled";
    await retire("deleted");
    assert.deepEqual(
      await f.session().getPlatformTaskVersion({ taskId }),
      original,
    );
    assert.ok(
      (await f.session().getPlatformProject({ projectId: id })).deletedAt,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("智能体管理共用真实 Platform 命令、用户授权、版本和持久幂等；不同成员项目不可见不可改", async () => {
  const checked: string[] = [];
  const f = await agentDomainFixture({
    additionalHumans: [{ principalId: "alice", actantId: "alice-human" }],
    assertProjectInputsSettled: async (projectId) => {
      checked.push(projectId);
    },
  });
  try {
    const spaces = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    const personalRoute = f.input(spaces.dialogueId);
    const call = <T>(args: unknown, invocation = personalRoute) =>
      f.call<T>(args, invocation);
    const command = f.envelope(
      {
        action: "projects",
        management: { action: "create", title: "智能体项目" },
      },
      personalRoute,
    );
    const created = (await f.tools.call(command)) as {
      project: { id: string };
    };
    assert.deepEqual(await f.tools.call(command), created);
    const id = created.project.id;
    const project = await f.withHuman((actor) =>
      f.domains.work.service.getProject(actor, { projectId: id }),
    );
    assert.equal(project.ownerPrincipalId, localAccess.principalId);
    await call({
      action: "projects",
      management: {
        action: "rename",
        projectId: id,
        revision: 1,
        title: "同一项目",
      },
    });
    await assert.rejects(
      call({
        action: "projects",
        management: {
          action: "rename",
          projectId: id,
          revision: 1,
          title: "旧版",
        },
      }),
      /已更新/,
    );
    const conversationId = `conversation_${randomUUID().replaceAll("-", "")}`;
    await f.withHuman((actor) =>
      f.domains.work.service.startConversation(actor, {
        commandId: randomUUID(),
        conversationId,
        projectId: id,
        title: "会话",
        inputFingerprint: "a".repeat(64),
      }),
    );
    const projectRoute = f.input(id);
    await assert.rejects(
      call(
        {
          action: "conversations",
          management: {
            action: "rename",
            projectId: f.projectId,
            conversationId,
            revision: 1,
            title: "错误归属",
          },
        },
        projectRoute,
      ),
      /另一项目/,
    );
    const conversations = await f.withHuman((actor) =>
      f.domains.work.service.listConversations(actor, {
        projectId: id,
        limit: 20,
      }),
    );
    assert.equal(conversations[0]!.title, "会话");
    const archive = f.envelope(
      {
        action: "conversations",
        management: { action: "archive", conversationId, revision: 1 },
      },
      projectRoute,
    );
    const archivedReceipt = await f.tools.call(archive);
    assert.deepEqual(await f.tools.call(archive), archivedReceipt);
    const archived = await call<{ items: { id: string }[] }>(
      {
        action: "conversations",
        management: { action: "list", status: "archived" },
      },
      projectRoute,
    );
    assert.equal(archived.items[0]!.id, conversationId);
    await call(
      {
        action: "conversations",
        management: { action: "restore", conversationId, revision: 2 },
      },
      projectRoute,
    );
    await call({
      action: "projects",
      management: { action: "delete", projectId: id, revision: 2 },
    });
    assert.ok(checked.includes(id));
    const deleted = await f.withHuman((actor) =>
      f.domains.work.service.getProject(actor, { projectId: id }),
    );
    assert.ok(deleted.deletedAt);
    // A deleted scope stays readable to its Human, but is not new Agent
    // execution authority. The same named conversation is retained.
    const retained = await f.withHuman((actor) =>
      f.domains.work.service.listConversations(actor, {
        projectId: id,
        limit: 20,
      }),
    );
    assert.equal(retained[0]!.id, conversationId);
    await assert.rejects(
      call({ action: "list" }, projectRoute),
      /发起来源的 Human 身份已失效/,
    );
    await call({
      action: "projects",
      management: { action: "restore", projectId: id, revision: 3 },
    });
    await f.reopen();
    assert.deepEqual(await f.tools.call(command), created);
    assert.equal(
      (
        await f.withHuman((actor) =>
          f.domains.work.service.getProject(actor, { projectId: id }),
        )
      ).revision,
      4,
    );
    await f.domains.content.platform.reconcileOperatorMembers(
      f.transport.identity(),
      [
        {
          principalId: "alice",
          actantId: "alice-human",
          projectIds: [id],
          enabled: true,
        },
      ],
    );
    const listed = await call<{ items: { id: string }[] }>({
      action: "projects",
      management: { action: "list", status: "all" },
    });
    assert.ok(!listed.items.some((p) => p.id === id));
    await assert.rejects(
      call({
        action: "projects",
        management: {
          action: "rename",
          projectId: id,
          revision: 4,
          title: "越界",
        },
      }),
      /成员|权限|范围/,
    );
    await assert.rejects(
      call(
        {
          action: "projects",
          management: { action: "list" },
        },
        { ...f.route, thread_id: "missing-root" },
      ),
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("项目活动按准确输入来源归属，不改变共享 Session 的消息显示", () => {
  const model = viewModelFixture();
  {
    const id = model.seedProject({
      title: "活动",
      members: ["local-owner", "morphz-service"],
    }).id;
    const i = model.seedInput({
      projectId: id,
      artifactId: null,
      artifactRevision: null,
      body: "测试项目管理",
      selection: "",
      targetActantId: "morphz-agent",
    }).id;
    const state = model.state,
      p = state.projects.find((p) => p.id === id)!;
    assert.equal(
      projectActivity(state, p, [
        {
          inputId: i,
          projectId: "local-dialogue",
          createdAt: "2099-01-01T00:00:00Z",
        },
      ]),
      "2099-01-01T00:00:00Z",
    );
    assert.notEqual(
      projectActivity(state, p, [
        { inputId: "other", projectId: id, createdAt: "2099-01-01T00:00:00Z" },
      ]),
      "2099-01-01T00:00:00Z",
    );
  }
});

test("项目目录一次聚合与逐项目活动语义一致，待推进数量不计已完成任务", () => {
  const model = viewModelFixture();
  {
    const first = model.seedProject({
      title: "甲",
      members: ["local-owner", "morphz-service"],
    }).id;
    const second = model.seedProject({
      title: "乙",
      members: ["local-owner", "morphz-service"],
    }).id;
    const firstInput = model.seedInput({
      projectId: first,
      artifactId: null,
      artifactRevision: null,
      body: "测试项目管理",
      selection: "",
      targetActantId: "morphz-agent",
    }).id;
    const secondInput = model.seedInput({
      projectId: second,
      artifactId: null,
      artifactRevision: null,
      body: "测试项目管理",
      selection: "",
      targetActantId: "morphz-agent",
    }).id;
    const taskId = model.seedArtifact({
      projectId: first,
      title: "待推进事项",
      content: {
        kind: "task",
        description: "待办",
        assigneeId: "morphz-agent",
        model: null,
        priority: "normal",
        dueDate: null,
        assignment: "accepted",
        execution: "planned",
        delivery: "none",
        resultIds: [],
        runRequested: 0,
        notBefore: null,
        everySeconds: null,
        dependsOnIds: [],
        watchSourceIds: [],
      },
    }).id;
    const state = model.state;
    const task = state.artifacts.find((artifact) => artifact.id === taskId)!;
    assert.equal(task.content.kind, "task");
    if (task.content.kind === "task")
      state.artifacts.push({
        ...task,
        id: randomUUID(),
        content: { ...task.content, execution: "completed" },
      });
    const messages = [
      {
        inputId: firstInput,
        projectId: second,
        createdAt: "2099-01-01T00:00:00Z",
      },
      {
        inputId: "unknown-input",
        projectId: first,
        createdAt: "2099-02-01T00:00:00Z",
      },
      {
        inputId: secondInput,
        projectId: first,
        createdAt: "2099-03-01T00:00:00Z",
      },
      { projectId: first, createdAt: "2099-04-01T00:00:00Z" },
    ];
    const metrics = projectDirectoryMetrics(state, messages);
    for (const project of state.projects)
      assert.equal(
        metrics.get(project.id)?.activityAt,
        projectActivity(state, project, messages),
      );
    assert.equal(metrics.get(first)?.pendingTasks, 1);
    assert.equal(metrics.get(second)?.pendingTasks, 0);
  }
});

test("已保存未投递的输入阻止项目归档，明确取消后可归档／恢复且不重发", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const command = { commandId: randomUUID(), operation: input(f.projectId) };
    const receipt = await f.session().platformMessage(command);
    const archive = {
      commandId: randomUUID(),
      projectId: f.projectId,
      expectedRevision: 1,
      state: "archived",
    };
    await assert.rejects(
      f.session().changePlatformProjectState(archive),
      /正在处理/,
    );
    assert.equal(
      (await f.session().getPlatformProject({ projectId: f.projectId }))
        .revision,
      1,
    );
    await f.session().cancelInput(receipt.entityId);
    await f.session().changePlatformProjectState(archive);
    await assert.rejects(f.session().platformMessage(command), {
      code: "forbidden",
    });
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId: f.projectId,
      expectedRevision: 2,
      state: "active",
    });
    assert.deepEqual(await f.session().platformMessage(command), receipt);
    const ledger = f.store.runtimeState() as {
      deliveries: { inputId: string; state: string }[];
    };
    assert.equal(ledger.deliveries.length, 1);
    assert.equal(ledger.deliveries[0]!.state, "cancelled");
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: input(f.projectId),
    });
    await assert.rejects(
      f.session().changePlatformProjectState({
        commandId: randomUUID(),
        projectId: f.projectId,
        expectedRevision: 3,
        state: "deleted",
      }),
      /正在处理/,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});
test("管理请求不能绕过目标项目的在途工作；撤销发起用户授权后不能重放回执", async () => {
  let otherInputRunning = true;
  const f = await agentDomainFixture({
    assertProjectInputsSettled: async (projectId) => {
      assert.equal(projectId, f.projectId);
      if (otherInputRunning) throw new Error("项目输入正在处理，请先停止。");
    },
  });
  try {
    const spaces = await f.withHuman((actor) =>
      f.domains.work.service.ensurePersonalSpaces(actor),
    );
    // Management comes from a valid persistent personal Session input, not
    // from arbitrary shared-Agent identity or a manufactured old workspace.
    const management = f.input(spaces.dialogueId, "归档我的项目");
    const command = f.envelope(
      {
        action: "projects",
        management: { action: "archive", projectId: f.projectId, revision: 1 },
      },
      management,
    );
    await assert.rejects(async () => f.tools.call(command), /正在处理/);
    assert.equal(
      (
        await f.withHuman((actor) =>
          f.domains.work.service.getProject(actor, { projectId: f.projectId }),
        )
      ).revision,
      1,
    );
    otherInputRunning = false;
    const receipt = await f.tools.call(command);
    assert.deepEqual(await f.tools.call(command), receipt);
    assert.ok(
      (
        await f.withHuman((actor) =>
          f.domains.work.service.getProject(actor, { projectId: f.projectId }),
        )
      ).archivedAt,
    );
    const archivedSource = f.input(f.projectId);
    await assert.rejects(
      f.call(
        { action: "create-document", title: "不可继续写入", markdown: "原文" },
        archivedSource,
      ),
      { code: "forbidden" },
    );
    await f.domains.content.platform.reconcileOperatorMembers(
      f.transport.identity(),
      [{ ...localAccess, projectIds: [], enabled: false }],
    );
    await assert.rejects(
      async () => f.tools.call(command),
      /权限|失效|身份|授权/,
    );
    f.assertNoLegacyData();
  } finally {
    await f.close();
  }
});

test("项目归档阻断返回有界明细、超过上限标记 hasMore，且绝不自动取消任务", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const projectId = f.projectId;
    const taskIds: string[] = [];
    const admissions: Array<{
      taskId: string;
      eventId: string;
      scheduleId: string;
      sessionId: string;
      notBefore: string;
      intervalSeconds: number | null;
    }> = [];

    // 1) 创建 12 个事项（> 10 上限），覆盖未确认请求、paused、open/queued 与周期安排
    for (let idx = 0; idx < 12; idx += 1) {
      const taskId = `blocker-task-${idx}`;
      taskIds.push(taskId);
      const everySeconds = idx === 2 ? 3600 : idx === 0 ? 60 : undefined;
      await f.session().createPlatformTask({
        commandId: randomUUID(),
        taskId,
        projectId,
        title: `阻断事项 ${idx + 1}`,
        description: "用于验证归档阻断明细",
        assigneeId: "morphz-agent",
        ...(everySeconds ? { everySeconds } : {}),
      });
    }

    // 先验证 outbox 未确认请求阻断：即使存在 11 条未确认请求，也只返回最多 10 条并标 hasMore = true
    for (let idx = 0; idx < 11; idx += 1) {
      const admission = await f.domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) =>
          f.domains.content.platform.requestTaskRun(actor, {
            commandId: randomUUID(),
            taskId: taskIds[idx]!,
            expectedRevision: 1,
            sessionId: `blocker-session-${idx}`,
            intent: `执行 ${idx + 1}`,
            notBefore: "2026-09-30T00:00:00.000Z",
          }),
      );
      admissions.push({
        taskId: taskIds[idx]!,
        eventId: admission.eventId,
        scheduleId: admission.request.id,
        sessionId: admission.sessionId,
        notBefore: admission.request.not_before,
        intervalSeconds: idx === 2 ? 3600 : idx === 0 ? 60 : null,
      });
    }

    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        assert.equal(err.code, "conflict");
        assert.equal(err.wireCode, "project_retirement_blocked");
        assert.match(err.message, /未确认的事项执行请求/);
        assert.match(err.message, /「阻断事项 \d+」/);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 10);
        assert.equal(parsed.hasMore, true);
        assert.ok(
          parsed.blockers.every(
            (b) =>
              b.kind === "pending_request" &&
              b.taskId !== null &&
              taskIds.includes(b.taskId) &&
              Boolean(b.taskTitle?.startsWith("阻断事项 ")),
          ),
        );
        return true;
      },
    );

    // 确认前 11 条已投递，再加第 12 条也确认，从而测试 runtime task_run_links > 10 阻断与 hasMore
    const admission12 = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        f.domains.content.platform.requestTaskRun(actor, {
          commandId: randomUUID(),
          taskId: taskIds[11]!,
          expectedRevision: 1,
          sessionId: "blocker-session-11",
          intent: "执行 12",
          notBefore: "2026-09-30T00:00:00.000Z",
        }),
    );
    admissions.push({
      taskId: taskIds[11]!,
      eventId: admission12.eventId,
      scheduleId: admission12.request.id,
      sessionId: admission12.sessionId,
      notBefore: admission12.request.not_before,
      intervalSeconds: null,
    });

    for (let idx = 0; idx < admissions.length; idx += 1) {
      const a = admissions[idx]!;
      await f.domains.content.platform.confirmTaskRun(
        f.store.identity(),
        a.eventId,
        {
          schedule: {
            id: a.scheduleId,
            thread_id: `blocker-thread-${idx}`,
            revision: 1,
            status: idx === 1 ? "paused" : "queued",
            not_before: a.notBefore,
            interval_seconds: a.intervalSeconds,
          },
          thread: {
            thread_id: `blocker-thread-${idx}`,
            session_id: a.sessionId,
            root_turn_id: `client-schedule-${a.scheduleId}`,
            lifecycle: idx === 0 ? "open" : "completed",
          },
        },
      );
    }

    const bySchedule = new Map(
      admissions.map((a, idx) => [a.scheduleId, { ...a, idx }]),
    );
    f.runtime.taskRunStatusReader = () =>
      new RuntimeTaskRunStatusReader(async (path) => {
        const schedMatch = /\/schedules\/([^/]+)$/.exec(path);
        if (schedMatch) {
          const entry = bySchedule.get(decodeURIComponent(schedMatch[1]!))!;
          const status =
            entry.idx === 1
              ? "paused"
              : entry.idx === 2
                ? "completed"
                : "queued";
          return {
            id: entry.scheduleId,
            thread_id: `blocker-thread-${entry.idx}`,
            revision: 2,
            status,
            not_before: entry.notBefore,
            interval_seconds: entry.intervalSeconds,
          };
        }
        const turnMatch = /\/turns\/client-schedule-([^/]+)\/thread$/.exec(path);
        const entry = bySchedule.get(decodeURIComponent(turnMatch![1]!))!;
        return {
          thread_id: `blocker-thread-${entry.idx}`,
          session_id: entry.sessionId,
          root_turn_id: `client-schedule-${entry.scheduleId}`,
          revision: 2,
          lifecycle: entry.idx === 0 ? "open" : "completed",
        };
      });

    const task3BeforeRetire = await f
      .session()
      .getPlatformTaskVersion({ taskId: taskIds[2]! });
    // 项目成员尝试归档：返回前 10 个明确阻断项，hasMore = true，涵盖执行中 / 已暂停 / 周期未取消
    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        assert.equal(err.code, "conflict");
        assert.equal(err.wireCode, "project_retirement_blocked");
        assert.match(err.message, /进行中或周期性的事项执行/);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 10);
        assert.equal(parsed.hasMore, true);
        assert.equal(parsed.blockers[0]!.taskTitle, "阻断事项 1");
        assert.match(parsed.blockers[0]!.reason, /执行中/);
        assert.equal(parsed.blockers[0]!.runNumber, 1);
        assert.equal(parsed.blockers[1]!.taskTitle, "阻断事项 2");
        assert.match(parsed.blockers[1]!.reason, /已暂停/);
        assert.equal(parsed.blockers[2]!.taskTitle, "阻断事项 3");
        assert.match(parsed.blockers[2]!.reason, /周期安排未取消/);
        assert.match(parsed.blockers[2]!.reason, /每 1 小时/);
        return true;
      },
    );

    // 验证阻断失败后：项目仍未归档，退役栅栏已撤销（仍可正常写入新内容），事项均未被隐式取消
    const projectAfter = await f.session().getPlatformProject({ projectId });
    assert.equal(projectAfter.archivedAt, null);
    assert.equal(projectAfter.revision, 1);
    const task3After = await f
      .session()
      .getPlatformTaskVersion({ taskId: taskIds[2]! });
    assert.deepEqual(task3After, task3BeforeRetire);
    assert.notEqual(task3After.execution, "cancelled");
    await f.session().createPlatformDocument({
      commandId: randomUUID(),
      objectId: "after-blocked-retire-doc",
      projectId,
      title: "退役栅栏释放后可写",
      markdown: "ok",
    });
  } finally {
    await f.close();
  }
});

test("非项目成员尝试归档受阻断项目时仍被权限拒绝且不泄露事项标题", async () => {
  const f = await agentDomainFixture({
    additionalHumans: [{ principalId: "alice", actantId: "alice-human" }],
  });
  try {
    const taskId = "secret-task-1";
    await f.withHuman((actor) =>
      f.domains.work.service.createTask(actor, {
        commandId: randomUUID(),
        taskId,
        projectId: f.projectId,
        title: "机密事项标题不应泄露",
        description: "desc",
        assigneeId: "morphz-agent",
      }),
    );
    await f.withHuman((actor) =>
      f.domains.content.platform.requestTaskRun(actor, {
        commandId: randomUUID(),
        taskId,
        expectedRevision: 1,
        sessionId: "secret-session",
        intent: "执行",
        notBefore: "2026-09-30T00:00:00.000Z",
      }),
    );
    await assert.rejects(
      () =>
        f.domains.work.authority.withSession(
          { principalId: "alice", actantId: "alice-human" },
          () => {},
          (aliceActor) =>
            f.domains.work.service.changeProjectState(aliceActor, {
              commandId: randomUUID(),
              projectId: f.projectId,
              expectedRevision: 1,
              state: "archived",
            }),
        ),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        assert.equal(err.code, "forbidden");
        assert.equal(err.details, undefined);
        assert.doesNotMatch(err.message, /机密事项标题不应泄露/);
        return true;
      },
    );
  } finally {
    await f.close();
  }
});

test("一次性任务在 Runtime 保持 dispatched 且线程终态时允许归档，进行中与周期性 dispatched 仍阻断", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const projectId = f.projectId;
    const oneShotTaskId = "one-shot-task";
    await f.session().createPlatformTask({
      commandId: randomUUID(),
      taskId: oneShotTaskId,
      projectId,
      title: "明天去赶集",
      description: "一次性任务多轮执行",
      assigneeId: "morphz-agent",
    });

    // 模拟同一个一次性任务先后执行 2 轮，Runtime schedule 状态均为 dispatched + interval_seconds: null
    const runStates = new Map<
      string,
      {
        lifecycle: "open" | "completed" | "failed";
        scheduleId: string;
        sessionId: string;
        threadId: string;
        notBefore: string;
      }
    >();
    let currentTaskRevision = 1;
    let priorObservation:
      | {
          source: "runtime";
          runtime: { sessionId: string; scheduleId: string; threadId: string };
          schedule: { status: string; intervalSeconds?: number | null };
          thread: { lifecycle: string };
        }
      | undefined;
    for (let run = 1; run <= 2; run += 1) {
      const admission = await f.domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) =>
          f.domains.content.platform.requestTaskRun(
            actor,
            {
              commandId: randomUUID(),
              taskId: oneShotTaskId,
              expectedRevision: currentTaskRevision,
              sessionId: `one-shot-session-${run}`,
              intent: `第 ${run} 轮`,
              notBefore: "2026-09-30T00:00:00.000Z",
            },
            priorObservation,
          ),
      );
      currentTaskRevision += 1;
      const threadId = `one-shot-thread-${run}`;
      const receipt = {
        schedule: {
          id: admission.request.id,
          thread_id: threadId,
          revision: 1,
          status: "dispatched" as const,
          not_before: admission.request.not_before,
          interval_seconds: null,
        },
        thread: {
          thread_id: threadId,
          session_id: admission.sessionId,
          root_turn_id: `client-schedule-${admission.request.id}`,
          lifecycle: run === 1 ? ("completed" as const) : ("open" as const),
        },
      };
      await f.domains.content.platform.confirmTaskRun(
        f.store.identity(),
        admission.eventId,
        receipt,
      );
      runStates.set(admission.request.id, {
        lifecycle: run === 1 ? "completed" : "open",
        scheduleId: admission.request.id,
        sessionId: admission.sessionId,
        threadId,
        notBefore: admission.request.not_before,
      });
      priorObservation = {
        source: "runtime",
        runtime: {
          sessionId: admission.sessionId,
          scheduleId: admission.request.id,
          threadId,
        },
        schedule: { status: "dispatched", intervalSeconds: null },
        thread: { lifecycle: "completed" },
      };
    }

    // 同步再建一个周期性事项（dispatched + interval_seconds: 60）验证不会被误放行
    const periodicTaskId = "periodic-dispatched-task";
    await f.session().createPlatformTask({
      commandId: randomUUID(),
      taskId: periodicTaskId,
      projectId,
      title: "周期派发任务",
      description: "周期任务 dispatched 仍需阻断",
      assigneeId: "morphz-agent",
      everySeconds: 60,
    });
    const periodicAdmission = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        f.domains.content.platform.requestTaskRun(actor, {
          commandId: randomUUID(),
          taskId: periodicTaskId,
          expectedRevision: 1,
          sessionId: "periodic-dispatched-session",
          intent: "周期派发",
          notBefore: "2026-09-30T00:00:00.000Z",
          intervalSeconds: 60,
        }),
    );
    let periodicScheduleStatus: "dispatched" | "cancelled" = "dispatched";
    await f.domains.content.platform.confirmTaskRun(
      f.store.identity(),
      periodicAdmission.eventId,
      {
        schedule: {
          id: periodicAdmission.request.id,
          thread_id: "periodic-dispatched-thread",
          revision: 1,
          status: "dispatched",
          not_before: periodicAdmission.request.not_before,
          interval_seconds: 60,
        },
        thread: {
          thread_id: "periodic-dispatched-thread",
          session_id: periodicAdmission.sessionId,
          root_turn_id: `client-schedule-${periodicAdmission.request.id}`,
          lifecycle: "completed",
        },
      },
    );

    f.runtime.taskRunStatusReader = () =>
      new RuntimeTaskRunStatusReader(async (path) => {
        const schedMatch = /\/schedules\/([^/]+)$/.exec(path);
        if (schedMatch) {
          const id = decodeURIComponent(schedMatch[1]!);
          if (id === periodicAdmission.request.id) {
            return {
              id,
              thread_id: "periodic-dispatched-thread",
              revision: 2,
              status: periodicScheduleStatus,
              not_before: periodicAdmission.request.not_before,
              interval_seconds: 60,
            };
          }
          const entry = runStates.get(id)!;
          return {
            id,
            thread_id: entry.threadId,
            revision: 2,
            status: "dispatched",
            not_before: entry.notBefore,
            interval_seconds: null,
          };
        }
        const turnMatch = /\/turns\/client-schedule-([^/]+)\/thread$/.exec(path);
        const id = decodeURIComponent(turnMatch![1]!);
        if (id === periodicAdmission.request.id) {
          return {
            thread_id: "periodic-dispatched-thread",
            session_id: periodicAdmission.sessionId,
            root_turn_id: `client-schedule-${id}`,
            revision: 2,
            lifecycle: "completed",
          };
        }
        const entry = runStates.get(id)!;
        return {
          thread_id: entry.threadId,
          session_id: entry.sessionId,
          root_turn_id: `client-schedule-${id}`,
          revision: 2,
          lifecycle: entry.lifecycle,
        };
      });

    // 阶段 A：第 2 轮一次性任务还在 open + 周期任务为 dispatched -> 两项均阻断
    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 2);
        assert.equal(parsed.blockers[0]!.taskTitle, "明天去赶集");
        assert.equal(parsed.blockers[0]!.runNumber, 2);
        assert.equal(parsed.blockers[0]!.reason, "执行中 · 已派发执行");
        assert.equal(parsed.blockers[1]!.taskTitle, "周期派发任务");
        assert.equal(parsed.blockers[1]!.reason, "已派发执行 · 周期：每 1 分钟");
        return true;
      },
    );

    // 阶段 B：第 2 轮一次性任务变为 failed（终态），仅剩周期性 dispatched 仍必须阻断
    for (const entry of runStates.values()) {
      if (entry.lifecycle === "open") entry.lifecycle = "failed";
    }
    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 1);
        assert.equal(parsed.blockers[0]!.taskTitle, "周期派发任务");
        assert.equal(parsed.blockers[0]!.reason, "已派发执行 · 周期：每 1 分钟");
        return true;
      },
    );

    // 阶段 C：周期任务明确取消后，所有一次性 dispatched + 终态轮次均可归档，且历史记录保留
    periodicScheduleStatus = "cancelled";
    assert.equal(
      await f.session().changePlatformProjectState({
        commandId: randomUUID(),
        projectId,
        expectedRevision: 1,
        state: "archived",
      }),
      projectId,
    );
    const archivedProject = await f.session().getPlatformProject({ projectId });
    assert.ok(archivedProject.archivedAt);
    const links = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.listTaskRunLinks(actor, oneShotTaskId),
    );
    assert.equal(links.length, 2);
  } finally {
    await f.close();
  }
});

test("含未停止来源关注的一次性任务即使在 dispatched+completed 时仍阻断归档，确认停止后放行", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const projectId = f.projectId;
    const watchedDoc = await f.session().createPlatformDocument({
      commandId: randomUUID(),
      objectId: "watched-source-doc",
      projectId,
      title: "被关注资料",
      markdown: "初始内容",
    });
    const taskId = "watched-one-shot-task";
    await f.session().createPlatformTask({
      commandId: randomUUID(),
      taskId,
      projectId,
      title: "来源变更触发任务",
      description: "带 watchSourceIds 的一次性执行",
      assigneeId: "morphz-agent",
      watchSourceIds: [watchedDoc.contentId],
    });
    const admission = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        f.domains.content.platform.requestTaskRun(
          actor,
          {
            commandId: randomUUID(),
            taskId,
            expectedRevision: 1,
            sessionId: "watched-one-shot-session",
            intent: "监听来源并执行",
            notBefore: "2026-09-30T00:00:00.000Z",
          },
          undefined,
          async () => "doc-v1",
        ),
    );
    const receipt = {
      schedule: {
        id: admission.request.id,
        thread_id: "watched-one-shot-thread",
        revision: 1,
        status: "dispatched" as const,
        not_before: admission.request.not_before,
        interval_seconds: null,
      },
      thread: {
        thread_id: "watched-one-shot-thread",
        session_id: admission.sessionId,
        root_turn_id: `client-schedule-${admission.request.id}`,
        lifecycle: "completed" as const,
      },
    };
    await f.domains.content.platform.confirmTaskRun(
      f.store.identity(),
      admission.eventId,
      receipt,
    );
    f.runtime.taskRunStatusReader = () =>
      new RuntimeTaskRunStatusReader(async (path) => {
        if (path.endsWith("/schedules/" + admission.request.id)) {
          return { ...receipt.schedule, revision: 2 };
        }
        return { ...receipt.thread, revision: 2 };
      });

    // 1) bridge_source_stopped = 0 且存在 task_run_watch_sources -> 阻断
    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 1);
        assert.equal(parsed.blockers[0]!.taskTitle, "来源变更触发任务");
        assert.equal(parsed.blockers[0]!.reason, "来源变更关注尚未停止");
        return true;
      },
    );

    // 2) 请求停止执行但未由 Runtime 确认 -> 仍阻断
    await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.requestTaskRunStop(actor, taskId, 1, 1),
    );
    await assert.rejects(
      () =>
        f.session().changePlatformProjectState({
          commandId: randomUUID(),
          projectId,
          expectedRevision: 1,
          state: "archived",
        }),
      (err: unknown) => {
        assert.ok(err instanceof PlatformStorageError);
        const parsed = projectRetirementConflictDetailsSchema.parse(err.details);
        assert.equal(parsed.blockers.length, 1);
        assert.equal(
          parsed.blockers[0]!.reason,
          "来源变更关注尚未停止 · 停止执行尚未确认",
        );
        return true;
      },
    );

    // 3) 确认停止后（bridge_source_stopped = 1, bridge_stop_requested = 0）-> 归档放行
    const pendingStops = await f.domains.content.platform.pendingTaskRunStops(
      f.store.identity(),
    );
    assert.equal(pendingStops.length, 1);
    await f.domains.content.platform.confirmTaskRunStop(
      f.store.identity(),
      pendingStops[0]!,
      {
        source: "runtime",
        runtime: pendingStops[0]!.runtime,
        schedule: {
          revision: 2,
          status: "dispatched",
          notBefore: admission.request.not_before,
          intervalSeconds: null,
        },
        thread: { lifecycle: "completed" },
      },
    );
    assert.equal(
      await f.session().changePlatformProjectState({
        commandId: randomUUID(),
        projectId,
        expectedRevision: 1,
        state: "archived",
      }),
      projectId,
    );
  } finally {
    await f.close();
  }
});

test("归档与恢复不推进 access_revision（保留历史只读且拒绝写入/越权），删除与从已删除恢复仍推进 access_revision", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const projectId = f.projectId;
    const doc = await f.session().createPlatformDocument({
      commandId: randomUUID(),
      objectId: "archive-nav-doc",
      projectId,
      title: "归档保留历史文档",
      markdown: "历史内容",
    });

    const navBefore = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.ok(navBefore.projectIds.includes(projectId));

    // 1) 归档：推进 projects/conversations/tasks/content，不推进 access
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId,
      expectedRevision: 1,
      state: "archived",
    });
    const navArchived = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.equal(navArchived.revisions.access, navBefore.revisions.access);
    assert.equal(navArchived.revisions.projects, navBefore.revisions.projects + 1);
    assert.equal(navArchived.revisions.conversations, navBefore.revisions.conversations + 1);
    assert.equal(navArchived.revisions.tasks, navBefore.revisions.tasks + 1);
    assert.equal(navArchived.revisions.content, (navBefore.revisions.content ?? 0) + 1);
    assert.ok(navArchived.projectIds.includes(projectId));

    // 归档项目仍保留只读历史，但拒绝写入新对象
    assert.equal(
      (
        await f
          .session()
          .readPlatformDocument({ contentId: doc.contentId, revision: 1 })
      ).markdown,
      "历史内容",
    );
    await assert.rejects(
      () =>
        f.session().createPlatformDocument({
          commandId: randomUUID(),
          objectId: "write-during-archive",
          projectId,
          title: "禁止写入",
          markdown: "nope",
        }),
      { code: "forbidden" },
    );

    // 2) 从归档恢复：同样不推进 access
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId,
      expectedRevision: 2,
      state: "active",
    });
    const navRestored = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.equal(navRestored.revisions.access, navArchived.revisions.access);
    assert.equal(navRestored.revisions.projects, navArchived.revisions.projects + 1);

    // 3) 删除项目与从已删除恢复：必须推进 access 并从可读 projectIds 移除/加回
    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId,
      expectedRevision: 3,
      state: "deleted",
    });
    const navDeleted = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.equal(navDeleted.revisions.access, navRestored.revisions.access + 1);
    assert.ok(!navDeleted.projectIds.includes(projectId));

    await f.session().changePlatformProjectState({
      commandId: randomUUID(),
      projectId,
      expectedRevision: 4,
      state: "active",
    });
    const navRecovered = await f.domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => f.domains.content.platform.conversationNavigation(actor),
    );
    assert.equal(navRecovered.revisions.access, navDeleted.revisions.access + 1);
    assert.ok(navRecovered.projectIds.includes(projectId));
  } finally {
    await f.close();
  }
});
