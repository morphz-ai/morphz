import test from "node:test";
import assert from "node:assert/strict";
import {
  initialWorkspace,
  type RecordedInput,
} from "../packages/core/src/model.js";
import {
  disconnectedRuntime,
  type ConversationRuntime,
  type RuntimeSchedule,
} from "../packages/core/src/conversation.js";
import { scriptOutputSchema } from "../packages/core/src/script-delivery.js";
import type { LiveMessage } from "../packages/core/src/live-conversation.js";
import { inputExecutionRecordStatus } from "../apps/web/src/message-execution-record.js";
import { subjectStatus } from "../apps/web/src/subject-sidebar-model.js";
import {
  executionActivityDateGroups,
  executionActivityApprovals,
  executionActivityGroupStatus,
  executionActivityIsDeferred,
  executionActivityOrigin,
  executionActivityOverview,
  executionActivityScope,
  executionActivityStatus,
  executionActivityThreads,
  executionActivityTime,
  withLiveToolActivity,
  type ActivityThread,
} from "../apps/web/src/execution-activity.js";

const stamp = "2026-10-01T12:00:00.000Z";
const state = () => initialWorkspace(stamp);
const scope = {
  projectId: "first-project",
  conversationId: "first-project",
  artifactId: null,
};
function thread(overrides: Partial<ActivityThread> = {}): ActivityThread {
  return {
    id: "execution-one",
    kind: "execution",
    projectId: "first-project",
    conversationId: "first-project",
    inputId: "input-one",
    rootId: "root-one",
    sessionId: "session-one",
    title: "检查下载进度",
    phase: "running",
    lifecycle: "open",
    controlState: "active",
    revision: 1,
    updatedAt: stamp,
    ...overrides,
  };
}

test("a Job waiting on permission without a human approval stays a background wait", () => {
  const job = thread({ phase: "waiting", waitKinds: ["permission"] });
  assert.deepEqual(
    executionActivityGroupStatus(job, [job], true, { available: true, approvals: [] }),
    { kind: "waiting", label: "等待授权" },
  );
});

test("real descendant approval overrides a generic parent wait without changing phase or marking unrelated siblings", () => {
  const parent = thread({
    id: "parent",
    phase: "waiting",
    waitKinds: ["thread"],
    contextId: "context-one",
  });
  const child = thread({
    id: "child",
    parentThreadId: parent.id,
    rootId: "scheduled-root",
    phase: "runnable",
    contextId: parent.contextId,
  });
  const sibling = thread({
    id: "sibling",
    phase: "running",
    contextId: parent.contextId,
  });
  const threads = [parent, child, sibling];
  const attention = {
    available: true,
    approvals: [
      {
        scope: {
          projectId: child.projectId!,
          conversationId: child.conversationId!,
          artifactId: null,
          inputId: child.inputId!,
          threadId: child.id,
        },
        approval: {
          fingerprint: "exact-fingerprint",
          status: "pending_human" as const,
          requested_at: stamp,
          request: {
            approval_id: "approval-child",
            session_id: child.sessionId,
            context_id: child.contextId!,
            root_turn_id: child.rootId,
            thread_id: child.id,
            justification: "TEST approval",
            action: {},
            requested: {},
          },
        },
      },
    ],
  };
  assert.deepEqual(
    executionActivityGroupStatus(parent, threads, true, attention),
    {
      kind: "approval",
      label: "子任务等待你的批准",
      approvals: attention.approvals,
    },
  );
  assert.deepEqual(
    executionActivityGroupStatus(child, threads, true, attention),
    { kind: "approval", label: "等待你的批准", approvals: attention.approvals },
  );
  assert.equal(
    executionActivityGroupStatus(
      parent,
      threads,
      (owner) => owner !== child,
      attention,
    ).kind,
    "waiting",
  );
  assert.equal(
    executionActivityGroupStatus(sibling, threads, true, attention).kind,
    "running",
  );
  assert.equal(parent.phase, "waiting");
  for (const request of [
    { context_id: "other-context" },
    { session_id: "other-session" },
    { root_turn_id: "other-root" },
    { thread_id: "not-a-descendant" },
  ]) {
    const unrelated = structuredClone(attention);
    Object.assign(unrelated.approvals[0]!.approval.request, request);
    assert.equal(
      executionActivityApprovals(parent, threads, unrelated).length,
      0,
    );
  }
  assert.equal(
    executionActivityApprovals(parent, threads, {
      ...attention,
      available: false,
    }).length,
    0,
  );
  const asking = {
    ...parent,
    continuation: {
      mode: "supplement" as const,
      inputId: parent.inputId!,
      threadId: parent.id,
      generation: 4,
    },
    userInputRequest: {
      request_id: "exact-parent-question",
      thread_id: parent.id,
      thread_generation: 4,
      session_id: parent.sessionId,
      context_id: parent.contextId!,
      requested_at: stamp,
      questions: [
        {
          id: "format",
          question: "TEST：用哪种格式？",
          options: [],
          multi_select: false,
        },
      ],
    },
  };
  const mixed = executionActivityGroupStatus(
    asking,
    [asking, child, sibling],
    true,
    attention,
  );
  assert.equal(mixed.label, "等你审批和回复");
  assert.deepEqual(mixed.replies, [asking]);
  assert.deepEqual(mixed.approvals, attention.approvals);
  for (const invalid of [
    { thread_id: sibling.id },
    { session_id: "other-session" },
    { context_id: "other-context" },
    { thread_generation: 3 },
    { reply_allowed: false },
  ]) {
    const stale = {
      ...asking,
      userInputRequest: { ...asking.userInputRequest, ...invalid },
    };
    const view = executionActivityGroupStatus(
      stale,
      [stale, child, sibling],
      true,
      attention,
    );
    assert.equal(view.label, "子任务等待你的批准");
    assert.equal(view.replies, undefined);
  }
});
function input(overrides: Partial<RecordedInput> = {}): RecordedInput {
  return {
    id: "input-one",
    projectId: "first-project",
    conversationId: "first-project",
    artifactId: "artifact-one",
    artifactRevision: null,
    selection: "",
    body: "原消息不是工作标题",
    author: { principalId: "local-owner", actantId: "local-human" },
    targetActantId: "morphz-agent",
    status: "recorded",
    createdAt: stamp,
    ...overrides,
  };
}

function scheduledRuntime(t: ActivityThread): ConversationRuntime {
  return {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity: {
      available: true,
      truncated: false,
      schedulesAvailable: true,
      threads: [t],
      schedules: [
        {
          scheduleId: "schedule-one",
          threadId: t.id,
          sessionId: t.sessionId,
          contextId: t.contextId!,
          rootId: t.rootId,
          inputId: t.inputId!,
          sourceTurnId: "source-turn",
          sourceRootId: "source-root",
          projectId: t.projectId!,
          conversationId: t.conversationId!,
          status: "queued",
          revision: 1,
          notBefore: "2026-10-23T01:00:00Z",
          intervalSeconds: null,
          dependencyThreadIds: [],
          intent: "按时提醒",
          updatedAt: stamp,
        },
      ],
    },
  };
}

test("统一活动跨作品保留真实执行，待触发定时任务不冒充进行中或历史", () => {
  const waiting = thread({ phase: "waiting", contextId: "context-one" });
  const runtime = scheduledRuntime(waiting);
  const elsewhere = thread({
    id: "elsewhere",
    projectId: "other-project",
    conversationId: "other-conversation",
  });
  const finished = thread({ id: "finished", lifecycle: "completed" });
  const overview = executionActivityOverview(
    state(),
    [waiting, elsewhere, finished],
    scope,
    true,
    false,
    runtime,
  );
  assert.deepEqual(
    overview.active.map((t) => t.id),
    ["elsewhere"],
  );
  assert.deepEqual(
    overview.recent.flatMap((g) => g.threads.map((t) => t.id)),
    ["finished"],
  );
  assert.equal(overview.activeCount, 1);
  assert.equal(
    overview.activityThreads.length,
    3,
    "retain deferred identity for detail and schedule navigation",
  );
  assert.equal(
    runtime.activity!.schedules![0]!.status,
    "queued",
    "classification is read-only",
  );
  for (const alternate of [
    { ...scope, artifactId: "another-work" },
    { projectId: "elsewhere", artifactId: null },
  ])
    assert.deepEqual(
      executionActivityOverview(
        state(),
        [waiting, elsewhere, finished],
        alternate,
        true,
        false,
        runtime,
      ).active,
      overview.active,
    );
});

test("定时分类只接受新鲜快照和逐项一致的持久身份，运行或待执行优先", () => {
  const waiting = thread({ phase: "waiting", contextId: "context-one" });
  const runtime = scheduledRuntime(waiting);
  assert.equal(executionActivityIsDeferred(waiting, runtime), true);
  assert.equal(
    executionActivityIsDeferred({ ...waiting, phase: "idle" }, runtime),
    true,
  );
  for (const field of [
    "threadId",
    "inputId",
    "projectId",
    "conversationId",
    "sessionId",
    "rootId",
    "contextId",
  ] as const) {
    const changed = structuredClone(runtime);
    changed.activity!.schedules![0]![field] = "another-identity";
    assert.equal(executionActivityIsDeferred(waiting, changed), false, field);
  }
  for (const status of [
    "dispatched",
    "completed",
    "cancelled",
  ] as RuntimeSchedule["status"][]) {
    const changed = structuredClone(runtime);
    changed.activity!.schedules![0]!.status = status;
    assert.equal(executionActivityIsDeferred(waiting, changed), false, status);
  }
  for (const phase of ["running", "runnable"] as const)
    assert.equal(
      executionActivityIsDeferred({ ...waiting, phase }, runtime),
      false,
      phase,
    );
  assert.equal(
    executionActivityIsDeferred(
      { ...waiting, lifecycle: "completed" },
      runtime,
    ),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(waiting, { ...runtime, connected: false }),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(waiting, {
      ...runtime,
      activity: { ...runtime.activity!, available: false },
    }),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(waiting, {
      ...runtime,
      activity: { ...runtime.activity!, schedulesAvailable: false },
    }),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(waiting, {
      ...runtime,
      activity: { ...runtime.activity!, schedules: [] },
    }),
    false,
  );
});

test("父任务有真正执行的子任务时仍可见；普通等待不被当作定时任务隐藏", () => {
  const parent = thread({ phase: "waiting", contextId: "context-one" });
  const runtime = scheduledRuntime(parent);
  const child = thread({
    id: "child",
    parentThreadId: parent.id,
    contextId: parent.contextId,
  });
  const result = executionActivityOverview(
    state(),
    [parent, child],
    scope,
    true,
    false,
    runtime,
  );
  assert.deepEqual(
    result.active.map((t) => t.id),
    [parent.id],
  );
  assert.equal(result.activityThreads.length, 2);
  const plainWaiting = thread({ id: "plain-wait", phase: "waiting" });
  assert.deepEqual(
    executionActivityOverview(
      state(),
      [plainWaiting],
      scope,
      true,
      false,
      runtime,
    ).active,
    [plainWaiting],
  );
  const onlyScheduledChild = structuredClone(runtime);
  onlyScheduledChild.activity!.schedules!.push({
    ...runtime.activity!.schedules![0]!,
    scheduleId: "child-schedule",
    threadId: child.id,
  });
  assert.equal(
    executionActivityOverview(
      state(),
      [parent, { ...child, phase: "waiting" }],
      scope,
      true,
      false,
      onlyScheduledChild,
    ).active.length,
    0,
  );
});

test("活动来源使用原输入的对象和交付回执，不猜标题、不显示空项目", () => {
  const workspace = state();
  const desk = workspace.projects.find((p) => p.kind === "desk")!;
  const execution = thread({ projectId: desk.id, conversationId: desk.id });
  workspace.inputs.push(input({ projectId: desk.id, conversationId: desk.id }));
  const catalog = [
    { id: "artifact-one", projectId: desk.id, title: "一碗面换一间铺" },
  ];
  const origin = (t = execution) =>
    executionActivityOrigin(t, workspace, catalog, [], []);
  assert.equal(origin(), "一碗面换一间铺");
  workspace.inputs[0]!.conversationId = "other-conversation";
  assert.equal(origin(), "", "another conversation's input is not the source");
  workspace.inputs[0]!.conversationId = desk.id;
  workspace.inputs[0]!.artifactId = null;
  assert.equal(
    origin(),
    "",
    "no project placeholder and no title/prose guessing",
  );
  const receipt = {
    commandId: "receipt",
    inputId: execution.inputId!,
    projectId: desk.id,
    artifactId: "artifact-one",
    revision: 1,
    createdAt: stamp,
  };
  assert.equal(
    executionActivityOrigin(
      execution,
      workspace,
      catalog,
      [receipt, receipt],
      [],
    ),
    "一碗面换一间铺",
  );
  assert.equal(
    executionActivityOrigin(
      execution,
      workspace,
      catalog,
      [{ ...receipt, inputId: "other-input" }],
      [],
    ),
    "",
  );
  assert.equal(
    executionActivityOrigin(
      execution,
      workspace,
      catalog,
      [{ ...receipt, projectId: "other-project" }],
      [],
    ),
    "",
  );
  const script = scriptOutputSchema.parse({
    commandId: "script-receipt",
    inputId: execution.inputId!,
    projectId: desk.id,
    productionId: "production-one",
    kind: "production",
    title: "全剧大纲",
    productionTitle: "领证前夜",
    createdAt: stamp,
  });
  assert.equal(
    executionActivityOrigin(execution, workspace, [], [], [script]),
    "领证前夜",
  );
  assert.equal(
    executionActivityOrigin(
      execution,
      workspace,
      [],
      [],
      [{ ...script, inputId: "another-input" }],
    ),
    "",
  );
  const project = workspace.projects.find(
    (p) => (p.kind ?? "project") === "project",
  )!;
  assert.equal(
    origin({
      ...execution,
      projectId: project.id,
      conversationId: project.id,
      inputId: null,
    }),
    project.title,
  );
});

test("对话内工具只关联核实过的物理工作线程，认知工具、终态、失联和无关活动不能激活它", () => {
  const turn = thread({ kind: "dialogue_turn", contextId: "ctx" });
  const rt: ConversationRuntime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity: {
      available: true,
      truncated: false,
      threads: [turn, thread({ id: "other", kind: "dialogue_turn" })],
    },
  };
  const tool: LiveMessage = {
    ...scope,
    id: "event",
    inputId: turn.inputId,
    threadId: turn.id,
    rootId: turn.rootId,
    createdAt: stamp,
    kind: "tool",
    text: "",
    tool: { name: "exec", arguments: "", status: "generating" },
  };
  const input = { ...scope, id: turn.inputId! };
  const stream = { connected: true, messages: [tool] };
  for (const key of ["inputId", "rootId", "threadId", "conversationId", "projectId"]) {
    const messages = [{ ...tool, [key]: "unrelated" }];
    assert.equal(withLiveToolActivity(rt, { ...stream, messages }), rt);
  }
  for (const cognitiveName of ["context_tx", "recall", "morph", "no_reply"]) {
    assert.equal(
      withLiveToolActivity(rt, {
        ...stream,
        messages: [{ ...tool, tool: { name: cognitiveName, arguments: "", status: "generating" } }],
      }),
      rt,
      cognitiveName,
    );
  }
  assert.equal(
    withLiveToolActivity(rt, {
      ...stream,
      messages: [
        {
          ...scope,
          id: "phase-only",
          inputId: turn.inputId,
          threadId: turn.id,
          rootId: turn.rootId,
          createdAt: stamp,
          kind: "progress",
          text: "",
          modelActivity: "generating_tool_call",
        },
      ],
    }),
    rt,
  );
  assert.equal(withLiveToolActivity(rt, { ...stream, connected: false }), rt);
  const stale = { ...rt, connected: false };
  assert.equal(withLiveToolActivity(stale, stream), stale);
  const current = withLiveToolActivity(rt, stream);
  assert.equal(turn.toolActivity, undefined);
  assert.equal(current.activity!.threads[0]!.kind, "dialogue_turn");
  assert.equal(inputExecutionRecordStatus(current, input, true)?.kind, "running");
  assert.equal(subjectStatus(current, true), "1 项工作正在推进");
  const list = (runtime: ConversationRuntime) =>
    executionActivityOverview(state(), runtime.activity!.threads, scope, true, false, runtime);
  assert.deepEqual(list(current).active.map((t) => t.id), [turn.id]);
  const ended = { ...turn, revision: 2, lifecycle: "completed" };
  current.activity!.threads.push(ended);
  assert.equal(inputExecutionRecordStatus(current, input, true), undefined);
  assert.equal(list(current).activityThreads.length, 0);
  rt.activity!.threads = [ended];
  assert.equal(withLiveToolActivity(rt, stream), rt);
});

test("活动保留真实执行分支，不把每条消息或对话线程包装成工作", () => {
  const source = [
    thread(),
    thread({ id: "execution-two" }),
    thread({ id: "dialogue", kind: "dialogue" }),
    thread({ id: "untyped", kind: undefined }),
  ];
  const entries = executionActivityThreads(
    state(),
    source,
    scope,
    false,
    false,
  );
  assert.deepEqual(
    entries.map((t) => t.id),
    ["execution-one", "execution-two"],
  );
  assert.equal(entries[0]!.title, "检查下载进度");
  assert.equal(source.length, 4);
});

test("历史只按同一线程身份去重，开放执行置前，不因同一 input/root 合并兄弟", () => {
  const newer = thread({
    lifecycle: "completed",
    revision: 3,
    updatedAt: "2026-10-01T13:00:00.000Z",
  });
  const running = thread({
    id: "execution-two",
    updatedAt: "2026-09-30T12:00:00.000Z",
  });
  const entries = executionActivityThreads(
    state(),
    [thread(), newer, running],
    scope,
    false,
    false,
  );
  assert.deepEqual(
    entries.map((t) => t.id),
    ["execution-two", "execution-one"],
  );
  assert.equal(entries[1]!.revision, 3);
});

test("默认个人对话的共享范围遵循既有权限逻辑，具名 Session 不混入", () => {
  const global = {
    ...scope,
    projectId: "local-dialogue",
    conversationId: "local-dialogue",
  };
  const named = thread({ id: "named", conversationId: "named-session" });
  assert.deepEqual(
    executionActivityThreads(
      state(),
      [thread(), named],
      global,
      false,
      true,
    ).map((t) => t.id),
    ["execution-one"],
  );
  assert.equal(
    executionActivityThreads(state(), [thread()], global, false, false).length,
    0,
  );
  assert.equal(
    executionActivityThreads(state(), [thread(), named], global, true, false)
      .length,
    2,
  );
});

test("对象范围只读取可信 input 关联，不从意图文本或别的项目猜来源", () => {
  const workspace = state();
  workspace.inputs.push(input());
  const artifactScope = { ...scope, artifactId: "artifact-one" };
  const unrelated = thread({
    id: "other-project",
    projectId: "local-worktable",
  });
  assert.deepEqual(
    executionActivityThreads(
      workspace,
      [thread(), unrelated],
      artifactScope,
      false,
      false,
    ).map((t) => t.id),
    ["execution-one"],
  );
  assert.equal(
    executionActivityThreads(
      workspace,
      [thread({ inputId: null })],
      artifactScope,
      false,
      false,
    ).length,
    0,
  );
});

test("点击范围保留真实线程、消息、Session 与对象身份", () => {
  const workspace = state();
  workspace.inputs.push(input());
  assert.deepEqual(executionActivityScope(thread(), workspace), {
    ...scope,
    artifactId: "artifact-one",
    inputId: "input-one",
    threadId: "execution-one",
  });
  assert.deepEqual(
    executionActivityScope(thread({ inputId: null }), workspace),
    { ...scope, threadId: "execution-one" },
  );
});

test("已结束不等于任务成功；失败、取消、暂停及断连不能假装运行", () => {
  assert.deepEqual(
    executionActivityStatus(
      thread({
        lifecycle: "completed",
        outcome: {
          terminalKind: "completed",
          disposition: "respond",
          summary: "成功",
          createdAt: stamp,
        },
      }),
      true,
    ),
    { kind: "ended", label: "已结束" },
  );
  assert.equal(
    executionActivityStatus(thread({ lifecycle: "failed" }), false).kind,
    "failed",
  );
  assert.equal(
    executionActivityStatus(thread({ lifecycle: "cancelled" }), true).kind,
    "cancelled",
  );
  assert.equal(
    executionActivityStatus(
      thread({ controlState: "paused", phase: "waiting" }),
      true,
    ).kind,
    "paused",
  );
  assert.deepEqual(
    executionActivityStatus(thread({ controlState: "paused" }), true),
    { kind: "running", label: "执行中 · 后续已暂停" },
  );
  assert.equal(executionActivityStatus(thread(), false).kind, "unknown");
  assert.equal(
    executionActivityStatus(thread({ phase: "new-phase" }), true).kind,
    "unknown",
  );
});

test("日期分组使用匹配终态的结束时间，不采信冲突 Outcome", () => {
  const now = new Date(2026, 9, 1, 15);
  const yesterday = new Date(2026, 8, 30, 15).toISOString();
  const finished = thread({
    lifecycle: "completed",
    outcome: {
      terminalKind: "completed",
      disposition: "respond",
      summary: null,
      createdAt: now.toISOString(),
    },
    updatedAt: yesterday,
  });
  const previous = thread({
    id: "previous",
    lifecycle: "failed",
    updatedAt: yesterday,
    outcome: {
      terminalKind: "completed",
      disposition: "respond",
      summary: null,
      createdAt: now.toISOString(),
    },
  });
  const groups = executionActivityDateGroups(
    [finished, previous, thread({ id: "invalid", updatedAt: "invalid" })],
    now,
  );
  assert.deepEqual(
    groups.map((group) => group.label),
    ["今天", "昨天", "时间待核对"],
  );
  assert.equal(executionActivityTime(previous), yesterday);
});

test("时间排序比较真实时刻，而非不同时区的时间字符串", () => {
  const older = thread({ id: "older", updatedAt: "2026-10-01T14:00:00+08:00" });
  const newer = thread({ id: "newer", updatedAt: "2026-10-01T12:00:00Z" });
  assert.deepEqual(
    executionActivityThreads(state(), [older, newer], scope, false, false).map(
      (t) => t.id,
    ),
    ["newer", "older"],
  );
});

test("任何来源的原生 queued/paused 定时线程等待触发时均从进行中过滤，运行/待执行/需批准/普通 sleep 或有子任务时仍可见", () => {
  const scheduledThread = (
    overrides: Partial<ActivityThread> = {},
  ): ActivityThread =>
    thread({
      id: "routine-thread",
      projectId: null,
      conversationId: null,
      inputId: null,
      rootId: "client-schedule-routine_1",
      sessionId: "routine-session",
      contextId: "context-one",
      phase: "waiting",
      waitKinds: ["timer"],
      deferredSchedule: {
        scheduleId: "routine_1",
        status: "queued",
        revision: 1,
      },
      ...overrides,
    });
  const baseRuntime = (threads: ActivityThread[]): ConversationRuntime => ({
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity: {
      available: true,
      truncated: false,
      schedulesAvailable: true,
      threads,
      schedules: [],
    },
  });

  // Multiple origins: Routine (inputId: null), chat-attributed (inputId set), and arbitrary future app origin
  const origins: Array<{ label: string; base: Partial<ActivityThread> }> = [
    {
      label: "routine",
      base: {
        id: "routine-thread",
        projectId: null,
        conversationId: null,
        inputId: null,
        rootId: "client-schedule-routine_1",
      },
    },
    {
      label: "chat-origin",
      base: {
        id: "chat-sched-thread",
        projectId: "first-project",
        conversationId: "first-project",
        inputId: "input-one",
        rootId: "chat-root-1",
      },
    },
    {
      label: "future-custom-origin",
      base: {
        id: "custom-app-thread",
        projectId: "first-project",
        conversationId: "first-project",
        inputId: null,
        rootId: "custom-app-schedule-99",
        deferredSchedule: {
          scheduleId: "custom_sched_99",
          status: "queued",
          revision: 1,
        },
      },
    },
  ];

  // Excluded from active & recent (kept in activityThreads) across origins, waiting/idle, queued/paused, timer/schedule_resume/undefined
  for (const origin of origins) {
    for (const phase of ["waiting", "idle"] as const) {
      for (const status of ["queued", "paused"] as const) {
        for (const waitKinds of [
          ["timer"],
          ["schedule_resume"],
          undefined,
        ] as const) {
          const item = scheduledThread({
            ...origin.base,
            phase,
            waitKinds: waitKinds ? [...waitKinds] : undefined,
            deferredSchedule: {
              scheduleId:
                origin.base.deferredSchedule?.scheduleId ?? "routine_1",
              status,
              revision: 1,
            },
          });
          const rt = baseRuntime([item]);
          assert.equal(executionActivityIsDeferred(item, rt), true, origin.label);
          const overview = executionActivityOverview(
            state(),
            [item],
            scope,
            true,
            false,
            rt,
          );
          assert.equal(overview.activeCount, 0, origin.label);
          assert.deepEqual(overview.active, [], origin.label);
          assert.deepEqual(overview.recent, [], origin.label);
          assert.deepEqual(
            overview.activityThreads.map((t) => t.id),
            [item.id],
            origin.label,
          );
        }
      }
    }
  }

  // Must remain visible when running, runnable, non-timer wait, userInputRequest, offline, schedules unavailable, or ordinary timer wait without deferredSchedule
  const runningItem = scheduledThread({ phase: "running" });
  assert.equal(
    executionActivityIsDeferred(runningItem, baseRuntime([runningItem])),
    false,
  );
  const runnableItem = scheduledThread({ phase: "runnable" });
  assert.equal(
    executionActivityIsDeferred(runnableItem, baseRuntime([runnableItem])),
    false,
  );
  const permissionWait = scheduledThread({ waitKinds: ["timer", "permission"] });
  assert.equal(
    executionActivityIsDeferred(permissionWait, baseRuntime([permissionWait])),
    false,
  );
  const userInputWait = scheduledThread({ waitKinds: ["user_input"] });
  assert.equal(
    executionActivityIsDeferred(userInputWait, baseRuntime([userInputWait])),
    false,
  );
  const withQuestion = scheduledThread({
    userInputRequest: {
      request_id: "evt-q",
      session_id: "routine-session",
      context_id: "context-one",
      thread_id: "routine-thread",
      thread_generation: 1,
      requested_at: stamp,
      questions: [
        {
          id: "q1",
          question: "请确认",
          options: [{ id: "yes", label: "确认" }],
          multi_select: false,
        },
      ],
      reply_allowed: true,
    },
  });
  assert.equal(
    executionActivityIsDeferred(withQuestion, baseRuntime([withQuestion])),
    false,
  );
  const plainWaiting = scheduledThread();
  assert.equal(
    executionActivityIsDeferred(plainWaiting, {
      ...baseRuntime([plainWaiting]),
      connected: false,
    }),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(plainWaiting, {
      ...baseRuntime([plainWaiting]),
      activity: { ...baseRuntime([plainWaiting]).activity!, available: false },
    }),
    false,
  );
  assert.equal(
    executionActivityIsDeferred(plainWaiting, {
      ...baseRuntime([plainWaiting]),
      activity: {
        ...baseRuntime([plainWaiting]).activity!,
        schedulesAvailable: false,
      },
    }),
    false,
  );
  // Ordinary mid-execution sleep timer (no deferredSchedule and no matching activity.schedules) remains visible
  const plainSleepTimer = scheduledThread({
    id: "sleep-thread",
    rootId: "exec-root-1",
    waitKinds: ["timer"],
    deferredSchedule: undefined,
  });
  assert.equal(
    executionActivityIsDeferred(
      plainSleepTimer,
      baseRuntime([plainSleepTimer]),
    ),
    false,
  );

  // Open non-deferred child keeps parent visible in active
  const child = thread({
    id: "routine-child",
    parentThreadId: plainWaiting.id,
    projectId: null,
    conversationId: null,
    inputId: null,
    rootId: plainWaiting.rootId,
    sessionId: plainWaiting.sessionId,
    contextId: plainWaiting.contextId,
    phase: "running",
  });
  const withChild = executionActivityOverview(
    state(),
    [plainWaiting, child],
    scope,
    true,
    false,
    baseRuntime([plainWaiting, child]),
  );
  assert.deepEqual(
    withChild.active.map((t) => t.id),
    ["routine-thread"],
  );
});
