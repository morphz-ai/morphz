import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  PlatformStore,
  PlatformStorageError,
  type PlatformAuthorityVerifier,
  type PriorRuntimeObservation,
} from "../packages/platform/src/store.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import type {
  AgentToolArguments,
  HostInvocation,
  ToolScope,
} from "../packages/application/src/agent-tools.js";

function createAuthority(
  personalDialogueId: { value: string },
  projectAId: string,
  scheduledRun: { sessionId: string; scheduleId: string; eventId: string },
): PlatformAuthorityVerifier {
  return {
    async resolveActor({ credential }) {
      if (credential === "human:alice")
        return {
          tenantId: "tenant-a",
          principalId: "alice",
          actantId: "alice-human",
          kind: "human",
          runtimeInputId: null,
        };
      if (credential === "human:bob")
        return {
          tenantId: "tenant-a",
          principalId: "bob",
          actantId: "bob-human",
          kind: "human",
          runtimeInputId: null,
        };
      if (credential === "agent:dialogue-input")
        return {
          tenantId: "tenant-a",
          principalId: "alice",
          actantId: "morphz-agent",
          kind: "agent",
          runtimeInputId: "input-dialogue",
          initiatingHumanActantId: "alice-human",
          scopeProjectId: personalDialogueId.value,
        };
      if (credential === "agent:project-a-input")
        return {
          tenantId: "tenant-a",
          principalId: "alice",
          actantId: "morphz-agent",
          kind: "agent",
          runtimeInputId: "input-project-a",
          initiatingHumanActantId: "alice-human",
          scopeProjectId: projectAId,
        };
      if (credential === "agent:scheduled-run")
        return {
          tenantId: "tenant-a",
          principalId: "alice",
          actantId: "morphz-agent",
          kind: "agent",
          runtimeInputId: null,
          initiatingHumanActantId: "alice-human",
          scopeProjectId: personalDialogueId.value,
          runtimeTaskRun: scheduledRun,
        };
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === "alice-human")
        return { principalId: "alice", kind: "human" };
      if (actantId === "bob-human")
        return { principalId: "bob", kind: "human" };
      if (actantId === "morphz-agent")
        return { principalId: "morphz-service", kind: "agent" };
      return null;
    },
    async resolveProjectAgent() {
      return { principalId: "morphz-service", actantId: "morphz-agent" };
    },
    async verifyApplicationObject() {
      return false;
    },
  };
}

function makeTools(
  work: PlatformWorkService,
  options: {
    credential: string;
    projectId: string;
    platformSource: "input" | "task-run";
    inputId?: string;
    onInspect?: () => PriorRuntimeObservation;
    preparedSessions?: string[];
  },
) {
  return new PlatformAgentTools({
    authority: {
      withInvocation: async (
        _route: HostInvocation,
        action: (
          actor: { credential: string },
          source: {
            kind: "input" | "task-run";
            projectId: string;
            inputId: string | null;
          },
          identity: {
            principalId: string;
            humanActantId: string;
            agentActantId: string;
          },
        ) => Promise<unknown>,
      ) =>
        action(
          { credential: options.credential },
          {
            kind: options.platformSource,
            projectId: options.projectId,
            inputId: options.inputId ?? null,
          },
          {
            principalId: "alice",
            humanActantId: "alice-human",
            agentActantId: "morphz-agent",
          },
        ),
    },
    work,
    runtimeTaskStatus: options.onInspect
      ? {
          inspect: async (runtime: PriorRuntimeObservation["runtime"]) => ({
            ...options.onInspect!(),
            runtime,
          }),
        }
      : undefined,
    prepareTaskSession: async (targetProjectId: string) => {
      options.preparedSessions?.push(targetProjectId);
      return `session-for-${targetProjectId}`;
    },
  } as unknown as PlatformAgentDomain);
}

test("个人主对话 Agent 跨同成员项目全局统筹事项、日常打理与原子批量重排，普通项目与定时任务严守单项目边界", async () => {
  const dialogueRef = { value: "" };
  const scheduledRun = { sessionId: "", scheduleId: "", eventId: "" };
  const store = await PlatformStore.sqlite(
    ":memory:",
    createAuthority(dialogueRef, "proj-a", scheduledRun),
  );
  try {
    const work = new PlatformWorkService(store, "single-host");
    const alice = { credential: "human:alice" };

    await store.provisionTenant("tenant-a");
    const spaces = await store.ensurePersonalSpaces(alice);
    dialogueRef.value = spaces.dialogueId;

    // 同成员项目 A 与 B（Alice + morphz-service）
    await store.createProject(alice, {
      commandId: "create-proj-a",
      projectId: "proj-a",
      title: "项目 A",
    });
    await store.createProject(alice, {
      commandId: "create-proj-b",
      projectId: "proj-b",
      title: "项目 B",
    });
    // 不同成员协作项目 C（加入 Bob），不能跨项目渗透
    await store.createProject(alice, {
      commandId: "create-proj-c",
      projectId: "proj-c",
      title: "协作项目 C",
    });
    await store.reconcileOperatorMembers("tenant-a", [
      {
        principalId: "alice",
        actantId: "alice-human",
        projectIds: [
          spaces.deskId,
          spaces.inboxId,
          spaces.dialogueId,
          "proj-a",
          "proj-b",
          "proj-c",
        ],
        enabled: true,
      },
      {
        principalId: "bob",
        actantId: "bob-human",
        projectIds: ["proj-c"],
        enabled: true,
      },
    ]);

    // 分别在 dialogue、proj-a、proj-b、proj-c 创建事项
    await work.createTask(alice, {
      commandId: "cmd-task-dialogue",
      taskId: "task-dialogue",
      projectId: spaces.dialogueId,
      title: "对话中记下的日常安排",
      assigneeId: "alice-human",
    });
    await work.createTask(alice, {
      commandId: "cmd-task-a-agent",
      taskId: "task-a-agent",
      projectId: "proj-a",
      title: "项目 A 智能体巡检",
      assigneeId: "morphz-agent",
      everySeconds: 3600,
    });
    await work.createTask(alice, {
      commandId: "cmd-task-b-human",
      taskId: "task-b-human",
      projectId: "proj-b",
      title: "项目 B 人类核对",
      assigneeId: "alice-human",
      snoozeUntil: "2099-01-01T00:00:00.000Z",
    });
    await work.createTask(alice, {
      commandId: "cmd-task-c-secret",
      taskId: "task-c-secret",
      projectId: "proj-c",
      title: "协作项目 C 外部事项",
      assigneeId: "alice-human",
    });

    let callSeq = 0;
    const callTool = (
      tools: PlatformAgentTools,
      scope: ToolScope,
      workTask: AgentToolArguments["workTask"],
    ) =>
      tools.call(
        {
          context_id: "ctx-1",
          job_id: "job-1",
          tool_call_id: `call-${++callSeq}`,
        } as HostInvocation,
        scope,
        { action: "work-task", workTask } as AgentToolArguments,
      );

    let inspectResult: PriorRuntimeObservation = {
      source: "runtime",
      runtime: { sessionId: "", scheduleId: "", threadId: "" },
      schedule: { status: "dispatched", intervalSeconds: 3600 },
      thread: { lifecycle: "open" },
    };
    const preparedSessions: string[] = [];

    const dialogueTools = makeTools(work, {
      credential: "agent:dialogue-input",
      projectId: spaces.dialogueId,
      platformSource: "input",
      inputId: "input-dialogue",
      onInspect: () => inspectResult,
      preparedSessions,
    });
    const agentAccess = {
      principalId: "alice",
      actantId: "alice-human",
    };
    const dialogueScope: ToolScope = {
      platform: true,
      platformSource: "input",
      projectId: spaces.dialogueId,
      inputId: "input-dialogue",
      access: agentAccess,
    };

    // 1. 主对话跨项目 list：默认返回同成员空间全部事项，不含 proj-c
    const allPersonal = (await callTool(dialogueTools, dialogueScope, {
      action: "list",
      owner: "all",
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string; projectId: string }> };
    assert.deepEqual(
      allPersonal.items.map((item) => item.id),
      ["task-dialogue", "task-a-agent", "task-b-human"],
    );

    // includeSnoozed: false 过滤未到期 snooze_until
    const unsnoozed = (await callTool(dialogueTools, dialogueScope, {
      action: "list",
      owner: "all",
      includeSnoozed: false,
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      unsnoozed.items.map((item) => item.id),
      ["task-dialogue", "task-a-agent"],
    );

    // 显式指定 projectId 过滤
    const onlyProjectB = (await callTool(dialogueTools, dialogueScope, {
      action: "list",
      projectId: "proj-b",
      owner: "all",
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      onlyProjectB.items.map((item) => item.id),
      ["task-b-human"],
    );

    // 不同成员项目 C 不可读取
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "list",
          projectId: "proj-c",
          owner: "all",
          query: "",
          limit: 20,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );

    // 2. 主对话跨项目 order + reorder-batch 原子重排
    const orderRes = (await callTool(dialogueTools, dialogueScope, {
      action: "order",
    })) as { order: { projectId?: string; revision: number } };
    assert.equal(orderRes.order.projectId, undefined);
    const initialOrderRevision = orderRes.order.revision;

    const batchRes = (await callTool(dialogueTools, dialogueScope, {
      action: "reorder-batch",
      taskIds: ["task-b-human", "task-a-agent", "task-dialogue"],
      orderRevision: initialOrderRevision,
    })) as { ok: boolean; order: { revision: number } };
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.order.revision, initialOrderRevision + 1);

    const afterBatch = (await callTool(dialogueTools, dialogueScope, {
      action: "list",
      owner: "all",
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      afterBatch.items.map((item) => item.id),
      ["task-b-human", "task-a-agent", "task-dialogue"],
    );

    // 过期 orderRevision 与越权混入 proj-c 必须拒绝
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "reorder-batch",
          taskIds: ["task-dialogue", "task-a-agent"],
          orderRevision: initialOrderRevision,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "conflict",
    );
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "reorder-batch",
          taskIds: ["task-b-human", "task-c-secret"],
          orderRevision: batchRes.order.revision,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "not_found",
    );

    // 3. 日常打理：revise 清理 snoozeUntil + 设置排期
    const revisedB = (await callTool(dialogueTools, dialogueScope, {
      action: "revise",
      taskId: "task-b-human",
      revision: 1,
      snoozeUntil: null,
      dueDate: "2026-12-20",
      scheduledFor: "2026-12-18",
    })) as {
      task: {
        snoozeUntil: string | null;
        dueDate: string | null;
        scheduledFor: string | null;
        revision: number;
      };
    };
    assert.equal(revisedB.task.snoozeUntil, null);
    assert.equal(revisedB.task.dueDate, "2026-12-20");
    assert.equal(revisedB.task.scheduledFor, "2026-12-18");

    // 清除 snooze 后再以 includeSnoozed: false 查询应能查到
    const afterUnsnooze = (await callTool(dialogueTools, dialogueScope, {
      action: "list",
      owner: "all",
      includeSnoozed: false,
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      afterUnsnooze.items.map((item) => item.id),
      ["task-b-human", "task-a-agent", "task-dialogue"],
    );

    // 4. 跨项目 start / pause / resume / stop / cancel / restore
    const started = (await callTool(dialogueTools, dialogueScope, {
      action: "start",
      taskId: "task-a-agent",
      revision: 1,
    })) as { ok: boolean; runNumber: number; eventId: string };
    assert.equal(started.ok, true);
    assert.equal(started.runNumber, 1);
    // 关键验证：跨项目启动必须传入事项所属项目 proj-a 的会话
    assert.deepEqual(preparedSessions, ["proj-a"]);

    const scheduleId = `task_${started.eventId.slice("task_run_".length)}`;
    await store.confirmTaskRun("tenant-a", started.eventId, {
      schedule: {
        id: scheduleId,
        thread_id: "thread-a-1",
        revision: 1,
        status: "dispatched",
        not_before: "2026-12-13T00:00:00.000Z",
        interval_seconds: 3600,
      },
      thread: {
        thread_id: "thread-a-1",
        session_id: "session-for-proj-a",
        root_turn_id: `client-schedule-${scheduleId}`,
        lifecycle: "open",
      },
    });

    // 进行中（未确认结束）的智能体事项不允许直接 cancel（注意 start 后事项版本已升至 2）
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "cancel",
          taskId: "task-a-agent",
          revision: 2,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError &&
        error.code === "conflict" &&
        /尚未确认结束/.test(error.message),
    );

    // pause / resume / stop 在主对话中可操作 proj-a
    const paused = (await callTool(dialogueTools, dialogueScope, {
      action: "pause",
      taskId: "task-a-agent",
      runNumber: 1,
      controlRevision: 1,
    })) as { ok: boolean; state: string };
    assert.equal(paused.ok, true);
    assert.equal(paused.state, "pausing");

    const pendingPause = await store.pendingTaskRunScheduleControls("tenant-a");
    assert.equal(pendingPause.length, 1);
    await store.confirmTaskRunScheduleControl("tenant-a", pendingPause[0]!, {
      source: "runtime",
      runtime: pendingPause[0]!.runtime,
      schedule: {
        revision: 2,
        status: "paused",
        notBefore: "2026-12-13T00:00:00.000Z",
        intervalSeconds: 3600,
      },
      thread: { lifecycle: "completed" },
    });

    const resumed = (await callTool(dialogueTools, dialogueScope, {
      action: "resume",
      taskId: "task-a-agent",
      runNumber: 1,
      controlRevision: 3,
    })) as { state: string };
    assert.equal(resumed.state, "resuming");

    const pendingResume = await store.pendingTaskRunScheduleControls("tenant-a");
    assert.equal(pendingResume.length, 1);
    await store.confirmTaskRunScheduleControl("tenant-a", pendingResume[0]!, {
      source: "runtime",
      runtime: pendingResume[0]!.runtime,
      schedule: {
        revision: 3,
        status: "queued",
        notBefore: "2026-12-13T00:00:00.000Z",
        intervalSeconds: 3600,
      },
      thread: { lifecycle: "completed" },
    });

    const stopped = (await callTool(dialogueTools, dialogueScope, {
      action: "stop",
      taskId: "task-a-agent",
      runNumber: 1,
      controlRevision: 5,
    })) as { state: string };
    assert.equal(stopped.state, "stopping");

    const pendingStops = await store.pendingTaskRunStops("tenant-a");
    assert.equal(pendingStops.length, 1);
    await store.confirmTaskRunStop("tenant-a", pendingStops[0]!, {
      source: "runtime",
      runtime: pendingStops[0]!.runtime,
      schedule: {
        revision: 4,
        status: "cancelled",
        notBefore: null,
        intervalSeconds: 3600,
      },
      thread: { lifecycle: "cancelled" },
    });

    inspectResult = {
      source: "runtime",
      runtime: pendingStops[0]!.runtime,
      schedule: { status: "cancelled", intervalSeconds: 3600 },
      thread: { lifecycle: "cancelled" },
    };
    const cancelledAgent = (await callTool(dialogueTools, dialogueScope, {
      action: "cancel",
      taskId: "task-a-agent",
      revision: 2,
    })) as { task: { execution: string; revision: number } };
    assert.equal(cancelledAgent.task.execution, "cancelled");

    // 恢复已取消的智能体事项
    const restoredAgent = (await callTool(dialogueTools, dialogueScope, {
      action: "restore",
      taskId: "task-a-agent",
      revision: cancelledAgent.task.revision,
    })) as { task: { execution: string; revision: number } };
    assert.equal(restoredAgent.task.execution, "planned");

    // 对非 cancelled 事项调用 restore 报错
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "restore",
          taskId: "task-a-agent",
          revision: restoredAgent.task.revision,
        }),
      /只有已取消的事项可以恢复/,
    );

    // 取消 & 恢复人类事项
    const cancelledHuman = (await callTool(dialogueTools, dialogueScope, {
      action: "cancel",
      taskId: "task-b-human",
      revision: revisedB.task.revision,
    })) as { task: { execution: string; revision: number } };
    assert.equal(cancelledHuman.task.execution, "cancelled");
    const restoredHuman = (await callTool(dialogueTools, dialogueScope, {
      action: "restore",
      taskId: "task-b-human",
      revision: cancelledHuman.task.revision,
    })) as { task: { execution: string } };
    assert.equal(restoredHuman.task.execution, "planned");

    // 5. 普通项目对话（kind='project'）严守单项目边界
    const projectATools = makeTools(work, {
      credential: "agent:project-a-input",
      projectId: "proj-a",
      platformSource: "input",
      inputId: "input-project-a",
    });
    const projectAScope: ToolScope = {
      platform: true,
      platformSource: "input",
      projectId: "proj-a",
      inputId: "input-project-a",
      access: agentAccess,
    };
    const projAList = (await callTool(projectATools, projectAScope, {
      action: "list",
      owner: "all",
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      projAList.items.map((item) => item.id),
      ["task-a-agent"],
    );
    const projAOrder = (await callTool(projectATools, projectAScope, {
      action: "order",
    })) as { order: { projectId?: string; revision: number } };
    assert.equal(projAOrder.order.projectId, "proj-a");

    // 普通项目对话不可取消/重排其他项目事项
    await assert.rejects(
      () =>
        callTool(projectATools, projectAScope, {
          action: "cancel",
          taskId: "task-b-human",
          revision: 3,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );
    await assert.rejects(
      () =>
        callTool(projectATools, projectAScope, {
          action: "reorder-batch",
          taskIds: ["task-a-agent", "task-b-human"],
          orderRevision: projAOrder.order.revision,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "not_found",
    );

    // 6. 后台定时运行（runtimeTaskRun）即使关联 dialogue 也不允许跨项目或直接 cancel/restore
    await work.createTask(alice, {
      commandId: "cmd-task-dialogue-agent",
      taskId: "task-dialogue-agent",
      projectId: spaces.dialogueId,
      title: "主对话定时任务",
      assigneeId: "morphz-agent",
    });
    const dialogueRun = await work.requestTaskRun(alice, {
      commandId: "cmd-start-dialogue-sched",
      taskId: "task-dialogue-agent",
      expectedRevision: 1,
      sessionId: "dialogue-sched-session",
      intent: "主对话后台定时触发",
      notBefore: "2026-12-13T00:00:00.000Z",
    });
    scheduledRun.sessionId = "dialogue-sched-session";
    scheduledRun.scheduleId = `task_${dialogueRun.eventId.slice("task_run_".length)}`;
    scheduledRun.eventId = dialogueRun.eventId;

    const schedTools = makeTools(work, {
      credential: "agent:scheduled-run",
      projectId: spaces.dialogueId,
      platformSource: "task-run",
    });
    const schedScope: ToolScope = {
      platform: true,
      platformSource: "task-run",
      projectId: spaces.dialogueId,
      access: agentAccess,
    };
    const schedList = (await callTool(schedTools, schedScope, {
      action: "list",
      owner: "all",
      query: "",
      limit: 20,
    })) as { items: Array<{ id: string }> };
    assert.deepEqual(
      schedList.items.map((item) => item.id),
      ["task-dialogue", "task-dialogue-agent"],
    );
    await assert.rejects(
      () =>
        callTool(schedTools, schedScope, {
          action: "cancel",
          taskId: "task-dialogue",
          revision: 1,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );

    // 7. 认知应用底层权限分层：前台对话 Agent 可按用户指令完成/重开/验收，后台自主运行严禁自标完成或自验收
    // 7a. 后台定时运行（runtimeTaskRun）调用 work-tasks.complete / review 及底层 store 方法均严格拒绝
    await assert.rejects(
      () =>
        callTool(schedTools, schedScope, {
          action: "complete",
          taskId: "task-dialogue",
          revision: 1,
          completed: true,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError
          ? error.code === "forbidden"
          : (error as { code?: string }).code === "forbidden",
    );
    await assert.rejects(
      () =>
        callTool(schedTools, schedScope, {
          action: "review",
          taskId: "task-dialogue-agent",
          revision: 2,
          decision: "accept",
        }),
      (error: unknown) => (error as { code?: string }).code === "forbidden",
    );
    await assert.rejects(
      store.setTaskCompleted(
        { credential: "agent:scheduled-run" },
        {
          commandId: randomUUID(),
          taskId: "task-dialogue",
          expectedRevision: 1,
          completed: true,
        },
      ),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );
    await assert.rejects(
      store.reviewTask(
        { credential: "agent:scheduled-run" },
        {
          commandId: randomUUID(),
          taskId: "task-dialogue-agent",
          expectedRevision: 2,
          action: "accept",
        },
      ),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );

    // 7b. 前台对话 Agent 完成 & 重开本人事项，保留真实 authorActantId（morphz-agent）
    const fgCompletedHuman = (await callTool(dialogueTools, dialogueScope, {
      action: "complete",
      taskId: "task-dialogue",
      revision: 1,
      completed: true,
    })) as {
      task: { execution: string; revision: number; authorActantId: string };
    };
    assert.equal(fgCompletedHuman.task.execution, "completed");
    assert.equal(fgCompletedHuman.task.authorActantId, "morphz-agent");

    const fgReopenedHuman = (await callTool(dialogueTools, dialogueScope, {
      action: "complete",
      taskId: "task-dialogue",
      revision: fgCompletedHuman.task.revision,
      completed: false,
    })) as {
      task: { execution: string; revision: number; authorActantId: string };
    };
    assert.equal(fgReopenedHuman.task.execution, "planned");
    assert.equal(fgReopenedHuman.task.authorActantId, "morphz-agent");

    // 7c. 模拟后台交付（deliverTask）后，前台对话 Agent 按用户指令验收通过
    const reviewAcceptTask = (await callTool(dialogueTools, dialogueScope, {
      action: "create",
      projectId: "proj-a",
      title: "明天去赶集待验收演示",
      description: "",
      assignee: "agent",
    })) as { task: { taskId: string; revision: number } };
    await work.deliverTask(
      { credential: "agent:dialogue-input" },
      {
        commandId: randomUUID(),
        taskId: reviewAcceptTask.task.taskId,
        expectedRevision: reviewAcceptTask.task.revision,
        summary: "已核对明日集市信息",
      },
    );
    const deliveredVersion = await work.taskVersion(alice, {
      taskId: reviewAcceptTask.task.taskId,
    });
    assert.equal(deliveredVersion.delivery, "ready");
    const fgAcceptedDelivery = (await callTool(dialogueTools, dialogueScope, {
      action: "complete",
      taskId: reviewAcceptTask.task.taskId,
      revision: deliveredVersion.revision,
      completed: true,
      note: "已根据用户确认完成验收",
    })) as {
      task: {
        execution: string;
        delivery: string;
        authorActantId: string;
      };
    };
    assert.equal(fgAcceptedDelivery.task.execution, "completed");
    assert.equal(fgAcceptedDelivery.task.delivery, "accepted");
    assert.equal(fgAcceptedDelivery.task.authorActantId, "morphz-agent");

    // 7d. 前台对话 Agent 可退回修改智能体事项（review: request_changes）
    const reviewRejectTask = (await callTool(dialogueTools, dialogueScope, {
      action: "create",
      projectId: "proj-a",
      title: "退回重做演示",
      description: "",
      assignee: "agent",
    })) as { task: { taskId: string; revision: number } };
    await work.deliverTask(
      { credential: "agent:dialogue-input" },
      {
        commandId: randomUUID(),
        taskId: reviewRejectTask.task.taskId,
        expectedRevision: reviewRejectTask.task.revision,
        summary: "初稿已完成",
      },
    );
    const rejVer = await work.taskVersion(alice, {
      taskId: reviewRejectTask.task.taskId,
    });
    const fgRequestedChanges = (await callTool(dialogueTools, dialogueScope, {
      action: "review",
      taskId: reviewRejectTask.task.taskId,
      revision: rejVer.revision,
      decision: "request_changes",
      note: "请补充具体预算明细",
    })) as { task: { delivery: string; execution: string } };
    assert.equal(fgRequestedChanges.task.delivery, "none");

    // 7e. 跨成员/他人事项不可代为完成或验收
    await assert.rejects(
      () =>
        callTool(dialogueTools, dialogueScope, {
          action: "complete",
          taskId: "task-c-secret",
          revision: 1,
          completed: true,
        }),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );
    const bobHumanTaskId = "task-c-bob-owned";
    await work.createTask(
      { credential: "human:bob" },
      {
        commandId: randomUUID(),
        taskId: bobHumanTaskId,
        projectId: "proj-c",
        title: "Bob 的个人事项",
        assigneeId: "bob-human",
      },
    );
    await assert.rejects(
      store.setTaskCompleted(
        { credential: "agent:dialogue-input" },
        {
          commandId: randomUUID(),
          taskId: bobHumanTaskId,
          expectedRevision: 1,
          completed: true,
        },
      ),
      (error: unknown) =>
        error instanceof PlatformStorageError && error.code === "forbidden",
    );

    // 8. 精确到分钟的截止时间 dueDate、带时区偏移的 notBefore / snoozeUntil 规范化及定时启动
    const timedCreated = (await callTool(dialogueTools, dialogueScope, {
      action: "create",
      projectId: "proj-a",
      title: "早六点四十分精准提醒与执行",
      description: "",
      assignee: "agent",
      dueDate: "2026-12-13T06:40:00+08:00",
      notBefore: "2026-12-13T06:40:00+08:00",
      snoozeUntil: "2026-12-13T06:30:00+08:00",
      everySeconds: 86400,
    })) as {
      task: {
        taskId: string;
        revision: number;
        dueDate: string | null;
        notBefore: string | null;
        snoozeUntil: string | null;
        everySeconds: number | null;
      };
    };
    assert.equal(timedCreated.task.dueDate, "2026-12-12T22:40:00.000Z");
    assert.equal(timedCreated.task.notBefore, "2026-12-12T22:40:00.000Z");
    assert.equal(timedCreated.task.snoozeUntil, "2026-12-12T22:30:00.000Z");
    assert.equal(timedCreated.task.everySeconds, 86400);

    const timedStarted = (await callTool(dialogueTools, dialogueScope, {
      action: "start",
      taskId: timedCreated.task.taskId,
      revision: timedCreated.task.revision,
    })) as { ok: boolean; eventId: string };
    assert.equal(timedStarted.ok, true);
    const pendingRuns = await store.pendingTaskRuns("tenant-a");
    const timedAdmission = pendingRuns.find(
      (item) => item.eventId === timedStarted.eventId,
    );
    assert.ok(timedAdmission, "定时事项准入必须包含在 pendingTaskRuns 中");
    assert.equal(
      timedAdmission.request.not_before,
      "2026-12-12T22:40:00.000Z",
    );
    assert.equal(timedAdmission.request.interval_seconds, 86400);

    // 截止时间支持改回纯日期或清空，且保留另一人类事项测试
    const humanTimed = (await callTool(dialogueTools, dialogueScope, {
      action: "create",
      projectId: "proj-b",
      title: "人类精准截止事项",
      description: "",
      assignee: "me",
      dueDate: "2026-12-13T06:40:00+08:00",
    })) as { task: { taskId: string; revision: number; dueDate: string | null } };
    assert.equal(humanTimed.task.dueDate, "2026-12-12T22:40:00.000Z");
    const backToDay = (await callTool(dialogueTools, dialogueScope, {
      action: "revise",
      taskId: humanTimed.task.taskId,
      revision: humanTimed.task.revision,
      dueDate: "2026-12-13",
    })) as { task: { revision: number; dueDate: string | null } };
    assert.equal(backToDay.task.dueDate, "2026-12-13");
    const clearedDue = (await callTool(dialogueTools, dialogueScope, {
      action: "revise",
      taskId: humanTimed.task.taskId,
      revision: backToDay.task.revision,
      dueDate: null,
    })) as { task: { dueDate: string | null } };
    assert.equal(clearedDue.task.dueDate, null);
  } finally {
    await store.close();
  }
});

test("PlatformStore enforces foreground-only and non-collaborator authority across project, task-run, order, conversation, and reviseTask boundaries", async () => {
  const personalDialogueId = { value: "" };
  const scheduledRun = {
    sessionId: "sched-session-boundary",
    scheduleId: "sched-id-boundary",
    eventId: "sched-event-boundary",
  };
  const baseAuthority = createAuthority(personalDialogueId, "proj-a", scheduledRun);
  const authority: PlatformAuthorityVerifier = {
    ...baseAuthority,
    async resolveActor(actor) {
      if (actor.credential === "collab:proj-a") {
        return {
          tenantId: "tenant-a",
          principalId: "alice",
          actantId: "collab-codex",
          kind: "collaborator",
          runtimeInputId: null,
          collaborator: {
            collaboratorId: "collab-codex",
            tenantId: "tenant-a",
            ownerPrincipalId: "alice",
            principalId: "alice",
            actantId: "collab-codex",
            conversationId: "conv-collab-codex",
            name: "Codex",
            kind: "agent",
            role: null,
            status: "active",
            scopes: ["projects:read", "tasks:read", "tasks:write"],
            projectAccess: "selected",
            projectIds: ["proj-a"],
            unfiledTaskAccess: "none",
            unfiledDocAccess: "none",
            contextSharing: "isolated",
          },
        };
      }
      return baseAuthority.resolveActor(actor);
    },
    async resolveActant(args) {
      if (args.actantId === "collab-codex") {
        return { principalId: "alice", kind: "agent" };
      }
      return baseAuthority.resolveActant(args);
    },
  };
  const store = await PlatformStore.sqlite(":memory:", authority);
  const alice = { credential: "human:alice" };
  const projAgent = { credential: "agent:project-a-input" };
  const schedAgent = { credential: "agent:scheduled-run" };
  const collab = { credential: "collab:proj-a" };
  const isForbidden = (error: unknown) =>
    error instanceof PlatformStorageError && error.code === "forbidden";
  try {
    await store.provisionTenant("tenant-a");
    await store.ensurePersonalSpaces(alice);
    await store.createProject(alice, {
      commandId: randomUUID(),
      projectId: "proj-a",
      title: "项目 A",
    });
    personalDialogueId.value = "proj-a";
    await store.createProject(alice, {
      commandId: randomUUID(),
      projectId: "proj-b",
      title: "项目 B",
    });
    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-proj-a-1",
      projectId: "proj-a",
      title: "A 事项 1",
      assigneeId: "alice-human",
    });
    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-proj-a-2",
      projectId: "proj-a",
      title: "A 事项 2",
      assigneeId: "alice-human",
    });
    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-dialogue-agent",
      projectId: "proj-a",
      title: "项目 Agent 事项",
      assigneeId: "morphz-agent",
    });
    const runAdm = await store.requestTaskRun(alice, {
      commandId: randomUUID(),
      taskId: "task-dialogue-agent",
      expectedRevision: 1,
      sessionId: "sched-session-boundary",
      intent: "后台执行",
      notBefore: "2026-12-13T00:00:00.000Z",
    });
    scheduledRun.scheduleId = `task_${runAdm.eventId.slice("task_run_".length)}`;
    scheduledRun.eventId = runAdm.eventId;

    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-dialogue-agent-2",
      projectId: "proj-a",
      title: "项目第二个 Agent 事项",
      assigneeId: "morphz-agent",
    });
    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-cancelled-dialogue",
      projectId: "proj-a",
      title: "已取消事项",
      assigneeId: "alice-human",
    });
    await store.reviseTask(alice, {
      commandId: randomUUID(),
      taskId: "task-cancelled-dialogue",
      expectedRevision: 1,
      execution: "cancelled",
    });
    await store.startConversation(alice, {
      commandId: randomUUID(),
      conversationId: "conv-dialogue-1",
      projectId: "proj-a",
      title: "初始标题",
      inputFingerprint: "c".repeat(64),
    });

    // 1. Autonomous runtimeTaskRun must NOT schedule/control runs, mutate projects/conversations, reorder tasks, or reopen cancelled tasks via assignee change
    await assert.rejects(
      store.requestTaskRun(schedAgent, {
        commandId: randomUUID(),
        taskId: "task-dialogue-agent-2",
        expectedRevision: 1,
        sessionId: "sched-session-2",
        intent: "后台擅自触发新任务",
        notBefore: "2026-12-13T00:00:00.000Z",
      }),
      isForbidden,
    );
    await assert.rejects(
      store.requestTaskRunControl(schedAgent, "task-dialogue-agent", 1, 1, "stop"),
      isForbidden,
    );
    await assert.rejects(
      store.renameProject(schedAgent, {
        commandId: randomUUID(),
        projectId: "proj-a",
        expectedRevision: 1,
        title: "后台擅自改名",
      }),
      isForbidden,
    );
    await assert.rejects(
      store.beginProjectRetirement(schedAgent, {
        commandId: randomUUID(),
        projectId: "proj-a",
        expectedRevision: 1,
        state: "archived",
      }),
      isForbidden,
    );
    await assert.rejects(
      store.updateConversation(schedAgent, {
        commandId: randomUUID(),
        conversationId: "conv-dialogue-1",
        expectedRevision: 1,
        title: "后台擅自改对话标题",
      }),
      isForbidden,
    );
    const orderRev = await store.taskOrderRevision(alice);
    await assert.rejects(
      store.reorderTask(schedAgent, {
        commandId: randomUUID(),
        projectId: "proj-a",
        taskId: "task-dialogue-agent-2",
        beforeTaskId: "task-dialogue-agent",
        expectedOrderRevision: orderRev,
      }),
      isForbidden,
    );
    await assert.rejects(
      store.reorderTaskSelection(schedAgent, {
        commandId: randomUUID(),
        projectId: "proj-a",
        taskIds: ["task-dialogue-agent-2", "task-dialogue-agent"],
        expectedOrderRevision: orderRev,
      }),
      isForbidden,
    );
    await assert.rejects(
      store.reviseTask(schedAgent, {
        commandId: randomUUID(),
        taskId: "task-cancelled-dialogue",
        expectedRevision: 2,
        assigneeId: "morphz-agent",
      }),
      isForbidden,
    );

    // 2. Single-project foreground agent must NOT move a task out of its scopeProjectId
    await assert.rejects(
      store.reviseTask(projAgent, {
        commandId: randomUUID(),
        taskId: "task-proj-a-1",
        expectedRevision: 1,
        projectId: "proj-b",
      }),
      isForbidden,
    );

    // 3. External collaborator must NOT rename/retire/restore projects
    await assert.rejects(
      store.renameProject(collab, {
        commandId: randomUUID(),
        projectId: "proj-a",
        expectedRevision: 1,
        title: "协作者改项目名",
      }),
      isForbidden,
    );
    await assert.rejects(
      store.beginProjectRetirement(collab, {
        commandId: randomUUID(),
        projectId: "proj-a",
        expectedRevision: 1,
        state: "archived",
      }),
      isForbidden,
    );
    await assert.rejects(
      store.changeProjectState(collab, {
        commandId: randomUUID(),
        projectId: "proj-a",
        expectedRevision: 1,
        state: "active",
      }),
      isForbidden,
    );
  } finally {
    await store.close();
  }
});
