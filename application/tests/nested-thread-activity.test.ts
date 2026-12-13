import { executionRecordsPeer } from "./execution-records-peer.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authorizedExecutionThreadTree } from "../packages/application/src/execution-thread-tree.js";
import { ExecutionControls } from "../packages/application/src/execution.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  executionActivityRoots,
  executionActivityDescendants,
  executionActivityGroupStatus,
  executionActivityScope,
  type ActivityThread,
} from "../apps/web/src/execution-activity.js";
import { executionThreadGroups } from "../apps/web/src/execution-thread-groups.js";
import { jobSchema } from "../packages/core/src/execution.js";
import { initialWorkspace } from "../packages/core/src/model.js";

const stamp = "2026-10-03T00:00:00Z";

test("只有已核验的 delegation 边可以跨 Session/Context 归组，子执行保持独立只读入口", () => {
  const parent: ActivityThread = {
    id: "parent",
    sessionId: "p-session",
    contextId: "p-context",
    inputId: "input",
    projectId: "project",
    conversationId: "conversation",
    rootId: "root",
    kind: "execution",
    title: "主工作",
    phase: "waiting",
    lifecycle: "open",
    revision: 1,
    updatedAt: stamp,
  };
  const child: ActivityThread = {
    ...parent,
    id: "child",
    rootId: "child-root",
    sessionId: "child-session",
    contextId: "child-context",
    phase: "running",
    parentThreadId: null,
    delegation: {
      id: "d",
      requestEventId: "req",
      parentSessionId: parent.sessionId,
      parentContextId: parent.contextId!,
      parentThreadId: parent.id,
    },
  };
  assert.deepEqual(
    executionActivityRoots([parent, child]).map((t) => t.id),
    [parent.id],
  );
  assert.deepEqual(
    executionActivityDescendants(parent, [parent, child]).map((t) => t.id),
    [child.id],
  );
  assert.equal(
    executionActivityGroupStatus(parent, [parent, child], true).kind,
    "running",
  );
  assert.deepEqual(executionActivityScope(child, initialWorkspace()), {
    runtime: {
      sessionId: child.sessionId,
      contextId: child.contextId,
      delegation: child.delegation,
    },
    threadId: child.id,
    artifactId: null,
  });
  for (const altered of [
    { ...child, delegation: undefined },
    { ...child, inputId: "other-input" },
    { ...child, projectId: "other-project" },
    {
      ...child,
      delegation: { ...child.delegation!, parentContextId: "other-context" },
    },
    {
      ...child,
      delegation: { ...child.delegation!, parentSessionId: "other-session" },
    },
  ])
    assert.equal(
      executionActivityDescendants(parent, [parent, altered]).length,
      0,
    );
});
const binding = {
  sessionId: "TEST-session",
  contextId: "TEST-context",
  inputRootId: "TEST-input-root",
  threadId: "TEST-main",
};
const rawThread = (
  id: string,
  root = "TEST-root-" + id,
  parent: string | null = null,
  extra: Record<string, unknown> = {},
) => ({
  source:
    root === binding.inputRootId
      ? {
          event_id: root,
          context_id: binding.contextId,
          session_id: binding.sessionId,
          root_turn_id: root,
          activation_id: null as string | null,
        }
      : null,
  intent: "TEST " + id,
  phase: "running",
  thread: {
    id,
    session_id: binding.sessionId,
    context_id: binding.contextId,
    root_turn_id: root,
    generation: 0,
    lifecycle: "open",
    revision: 1,
    created_at: stamp,
    updated_at: stamp,
    supervision: { parent_thread_id: parent },
    ...extra,
  },
});
function familyResponse(
  values: ReturnType<typeof rawThread>[],
  selectedId: string,
  hasMore = false,
) {
  const selected = values.find((value) => value.thread.id === selectedId)!;
  const threads = [selected.thread];
  for (let offset = 0; offset < threads.length; offset++)
    threads.push(
      ...values
        .filter(
          (value) =>
            value.thread.supervision.parent_thread_id === threads[offset]!.id &&
            value.thread.session_id === selected.thread.session_id &&
            value.thread.context_id === selected.thread.context_id,
        )
        .map((value) => value.thread),
    );
  return {
    session_id: selected.thread.session_id,
    context_id: selected.thread.context_id,
    selected_thread_id: selectedId,
    limit: 64,
    has_more: hasMore || threads.length > 64,
    threads: threads.slice(0, 64).map((thread) => ({
      ...thread,
      parent_thread_id: thread.supervision.parent_thread_id,
    })),
  };
}
function peer(values: ReturnType<typeof rawThread>[]) {
  const calls: string[] = [];
  const facts = async (path: string) => {
    calls.push(path);
    if (path.startsWith("/api/execution-jobs?")) return { jobs: [] };
    if (path.includes("/family?"))
      return familyResponse(
        values,
        decodeURIComponent(
          new URL(path, "http://test.invalid").pathname.split("/").at(-2)!,
        ),
      );
    if (path.includes("/scheduler?"))
      return {
        threads: values,
        detail_bounds: { limit: 200, has_more_threads: false },
      };
    const id = decodeURIComponent(
      new URL(path, "http://test.invalid").pathname.split("/").at(-1)!,
    );
    const snapshot = values.find((value) => value.thread.id === id);
    assert.ok(snapshot, "Unexpected missing controlled Thread " + id);
    return { snapshot };
  };
  return {
    calls,
    facts,
    request: executionRecordsPeer(facts, binding.contextId),
  };
}
test("子Thread按真实父链追溯原input root，聚合多个child及孙Thread，不纳入同input兄弟/异Session/异Context", async () => {
  const f = peer([
    rawThread("TEST-main", binding.inputRootId),
    rawThread("TEST-one", undefined, "TEST-main"),
    rawThread("TEST-two", undefined, "TEST-main"),
    rawThread("TEST-grandchild", undefined, "TEST-one"),
    rawThread("TEST-sibling", binding.inputRootId),
    rawThread("TEST-private", undefined, "TEST-main", {
      context_id: "TEST-private-context",
    }),
    rawThread("TEST-session", undefined, "TEST-main", {
      session_id: "TEST-private-session",
    }),
  ]);
  const tree = await authorizedExecutionThreadTree(f.request, binding, true);
  assert.deepEqual(
    new Set(tree.threads.map((t) => t.id)),
    new Set(["TEST-main", "TEST-one", "TEST-two", "TEST-grandchild"]),
  );
  assert.equal(tree.truncated, false);
  const child = await authorizedExecutionThreadTree(
    f.request,
    { ...binding, threadId: "TEST-one" },
    true,
  );
  assert.deepEqual(
    child.threads.map((t) => t.id),
    ["TEST-one", "TEST-grandchild"],
  );
  assert.ok(
    f.calls.some((p) => p.endsWith("/TEST-main")),
    "Child root was authorized through a real ancestor read",
  );
  assert.notEqual(child.selected.rootId, binding.inputRootId);
});

test("不能只放宽child root equality；无父锚点、循环、跨Context父链和伪装ID全部拒绝", async () => {
  for (const values of [
    [rawThread("TEST-one")],
    [
      rawThread("TEST-one", undefined, "TEST-two"),
      rawThread("TEST-two", undefined, "TEST-one"),
    ],
    [
      rawThread("TEST-one", undefined, "TEST-main"),
      rawThread("TEST-main", binding.inputRootId, null, {
        context_id: "private",
      }),
    ],
  ])
    await assert.rejects(
      authorizedExecutionThreadTree(
        peer(values).request,
        { ...binding, threadId: "TEST-one" },
        false,
      ),
      /来源|不属于/,
    );
  await assert.rejects(
    authorizedExecutionThreadTree(
      async () => ({ snapshot: rawThread("forged", binding.inputRootId) }),
      binding,
      false,
    ),
    /不属于/,
  );
});

test("Goal primary synthetic root按Runtime输入证明授权，child保持自身root和family且错误证明拒绝", async () => {
  const primary = rawThread("TEST-coordinator", "objective-owned-root");
  const proof = {
    event_id: "objective-autonomous-created",
    context_id: binding.contextId,
    session_id: binding.sessionId,
    root_turn_id: binding.inputRootId,
    activation_id: "creating-activation",
  };
  primary.source = proof;
  const child = rawThread(
    "TEST-child",
    "scheduled-child-root",
    "TEST-coordinator",
  );
  const values = [primary, child];
  const scope = { ...binding, threadId: primary.thread.id };
  const tree = await authorizedExecutionThreadTree(
    peer(values).request,
    scope,
    true,
  );
  assert.deepEqual(
    tree.threads.map((t) => t.id),
    [primary.thread.id, child.thread.id],
  );
  const selected = await authorizedExecutionThreadTree(
    peer(values).request,
    { ...scope, threadId: child.thread.id },
    true,
  );
  assert.equal(selected.selected.rootId, "scheduled-child-root");
  assert.equal(selected.threads.length, 1);
  for (const bad of [
    null,
    { ...proof, context_id: "foreign" },
    { ...proof, session_id: "foreign" },
    { ...proof, root_turn_id: "foreign-root" },
  ]) {
    const wrong = { ...primary, source: bad };
    await assert.rejects(
      authorizedExecutionThreadTree(
        peer([wrong, child]).request,
        { ...scope, threadId: child.thread.id },
        false,
      ),
      /来源|不属于/,
    );
  }
});

test("family有界读取独立于Context历史，annotation必须属于每个Thread自己的generation", async () => {
  const own = rawThread("TEST-main", binding.inputRootId),
    child = rawThread("TEST-child", undefined, "TEST-main");
  Object.assign(own, {
    response_annotations: {
      protocol: "on",
      scope: { execution_id: own.thread.id, generation: 0 },
      title: "主工作",
      progress: "父线程进度",
      steps: [],
      source_count: 1,
      truncated: false,
    },
  });
  Object.assign(child, {
    response_annotations: {
      protocol: "on",
      scope: { execution_id: own.thread.id, generation: 0 },
      title: "不许套到child",
      progress: "父进度不许复制",
      steps: [],
      source_count: 1,
      truncated: false,
    },
  });
  const f = peer([own, child]);
  const tree = await authorizedExecutionThreadTree(
    executionRecordsPeer(
      async (path) =>
        path.includes("/family?")
          ? familyResponse([own, child], binding.threadId, true)
          : f.facts(path),
      binding.contextId,
    ),
    binding,
    true,
  );
  assert.equal(tree.truncated, true);
  assert.equal(tree.selected.title, "主工作");
  assert.equal(tree.threads[1]!.title, child.intent);
  assert.equal(tree.threads[1]!.summary, undefined);
});

test("Context历史超过200也不污染完整family2；exact snapshot的root/parent/scope不得偏离membership", async () => {
  const values = [
    rawThread("TEST-main", binding.inputRootId),
    rawThread("TEST-child", undefined, "TEST-main"),
    ...Array.from({ length: 295 }, (_, index) =>
      rawThread(`TEST-unrelated-${index}`),
    ),
  ];
  const f = peer(values);
  const tree = await authorizedExecutionThreadTree(f.request, binding, true);
  assert.equal(tree.threads.length, 2);
  assert.equal(tree.truncated, false);
  assert.ok(
    !f.calls.some((path) => path.includes("/scheduler")),
    "No Context history is read for family membership",
  );
  for (const changed of [
    { root_turn_id: "forged-root" },
    { supervision: { parent_thread_id: "forged-parent" } },
    { session_id: "private" },
    { context_id: "private" },
  ])
    await assert.rejects(
      authorizedExecutionThreadTree(
        executionRecordsPeer(async (path) => {
          const value = await f.facts(path);
          if (!path.includes("/family?") && path.endsWith("/TEST-child"))
            return {
              snapshot: {
                ...values[1],
                thread: { ...values[1]!.thread, ...changed },
              },
            };
          return value;
        }, binding.contextId),
        binding,
        true,
      ),
    );
});

const job = (id: string, threadId: string) =>
  jobSchema.parse({
    id,
    revision: 1,
    session_id: binding.sessionId,
    context_id: binding.contextId,
    thread_id: threadId,
    tool_name: "read",
    target_id: "local",
    status: "running",
    request: { path: "TEST.txt" },
    created_at: stamp,
    updated_at: stamp,
  });
test("聚合read不扩展cancel/approval：明确选child scope才能控制它，并保持同input sibling拒绝", async () => {
  let writes = 0;
  const f = peer([
    rawThread("TEST-main", binding.inputRootId),
    rawThread("TEST-child", "TEST-child-root", "TEST-main"),
  ]);
  const jobs = [
    job("main-job", "TEST-main"),
    job("child-job", "TEST-child"),
    job("sibling-job", "TEST-sibling"),
  ];
  const approval = {
    status: "pending_human" as const,
    requested_at: stamp,
    request: {
      approval_id: "approve-child",
      session_id: binding.sessionId,
      context_id: binding.contextId,
      root_turn_id: "TEST-child-root",
      thread_id: "TEST-child",
      justification: "TEST 精确子任务批准",
      action: {},
      requested: {},
    },
  };
  const controls = new ExecutionControls(
    executionRecordsPeer(async (path, method) => {
      if (method === "POST") {
        writes++;
        if (path.includes("/api/admin/approvals/")) return { accepted: true };
        return { ...jobs[1], revision: 2, cancel_requested_at: stamp };
      }
      if (path.split("?")[0] === "/api/admin/approvals")
        return { approvals: [approval] };
      if (path.includes("/threads/")) return f.request(path);
      if (path.includes("?"))
        return {
          jobs: jobs.filter(
            (j) =>
              j.thread_id ===
              new URL(path, "http://test.invalid").searchParams.get(
                "thread_id",
              ),
          ),
        };
      return jobs.find((j) => path.endsWith(j.id));
    }, binding.contextId),
    (scope) => ({
      sessionId: binding.sessionId,
      contextId: binding.contextId,
      rootId:
        scope.threadId === "TEST-child"
          ? "TEST-child-root"
          : binding.inputRootId,
      threadId: scope.threadId ?? "TEST-main",
      threadIds: async () => ["TEST-main", "TEST-child"],
      additionalRoot: async (root, id) =>
        id === "TEST-child" && root === "TEST-child-root",
    }),
  );
  assert.equal(
    (
      await controls.snapshot({
        projectId: "p",
        artifactId: null,
        threadId: "TEST-main",
      })
    ).jobs.length,
    2,
  );
  await assert.rejects(
    controls.control({
      scope: { projectId: "p", artifactId: null, threadId: "TEST-main" },
      action: { type: "cancel-job", jobId: "child-job", revision: 1 },
    }),
    /不一致/,
  );
  assert.equal(writes, 0);
  const childApproval = (
    await controls.snapshot({
      projectId: "p",
      artifactId: null,
      threadId: "TEST-main",
    })
  ).approvals[0]!;
  await assert.rejects(
    controls.control({
      scope: { projectId: "p", artifactId: null, threadId: "TEST-main" },
      action: {
        type: "allow-once",
        approvalId: "approve-child",
        fingerprint: childApproval.fingerprint,
      },
    }),
    /不一致/,
  );
  assert.equal(writes, 0);
  await controls.control({
    scope: { projectId: "p", artifactId: null, threadId: "TEST-child" },
    action: { type: "cancel-job", jobId: "child-job", revision: 1 },
  });
  await controls.control({
    scope: { projectId: "p", artifactId: null, threadId: "TEST-child" },
    action: {
      type: "allow-once",
      approvalId: "approve-child",
      fingerprint: childApproval.fingerprint,
    },
  });
  assert.equal(writes, 2);
});

test("真实Platform read grant＋Host原始Input：child独立root可打开，聚合重读后撤权不会返回数据", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST 原始父子工作",
        targetActantId: "morphz-agent",
      },
    });
    const internal = f.runtime as unknown as {
      state: any;
      request(path: string, method?: string): Promise<unknown>;
      authorizePlatformRead: (...args: any[]) => Promise<any>;
    };
    const delivery = internal.state.deliveries[0];
    delivery.rootId = binding.inputRootId;
    const contextId = `mw-context-${(f.store.runtimeState() as { namespace: string }).namespace}`;
    const source = delivery.platformSource;
    const values = [
      rawThread("TEST-main", binding.inputRootId),
      rawThread("TEST-child", "TEST-child-root", "TEST-main"),
    ].map((value) => ({
      ...value,
      source: value.source
        ? {
            ...value.source,
            session_id: delivery.sessionId,
            context_id: contextId,
          }
        : null,
      thread: {
        ...value.thread,
        session_id: delivery.sessionId,
        context_id: contextId,
      },
    }));
    for (const value of values)
      internal.state.threadBindings[value.thread.id] = {
        id: value.thread.id,
        projectId: source.projectId,
        conversationId: source.conversationId,
        inputId: delivery.inputId,
        sessionId: delivery.sessionId,
        rootId: value.thread.root_turn_id,
        title: value.intent,
        phase: "running",
        lifecycle: "open",
        revision: 1,
        updatedAt: stamp,
      };
    let revoked = false,
      revokeAfterJobs = false,
      revokeAfterSingleJob = false,
      writes = 0;
    const authority = internal.authorizePlatformRead.bind(f.runtime);
    f.runtime.bindPlatformReadAuthority(async (...args) => {
      assert.equal(revoked, false, "TEST read authority revoked");
      return authority(...args);
    });
    internal.request = executionRecordsPeer(async (path, method) => {
      if (method === "POST") {
        writes++;
        throw new Error("TEST revoked grant must never write");
      }
      if (path.includes("/family?"))
        return familyResponse(
          values,
          new URL(path, "http://test.invalid").pathname.split("/").at(-2)!,
        );
      if (path.includes("/scheduler?"))
        return {
          threads: values,
          detail_bounds: { limit: 200, has_more_threads: false },
        };
      if (path.split("?")[0] === "/api/admin/approvals") return { approvals: [] };
      if (path.includes("/threads/"))
        return { snapshot: values.find((v) => path.endsWith(v.thread.id)) };
      if (path.startsWith("/api/execution-jobs?")) {
        const thread = new URL(path, "http://test.invalid").searchParams.get(
          "thread_id",
        )!;
        if (revokeAfterJobs) revoked = true;
        return {
          jobs: [
            {
              ...job(thread + "-job", thread),
              session_id: delivery.sessionId,
              context_id: contextId,
            },
          ],
        };
      }
      if (path === "/api/execution-jobs/TEST-child-job") {
        if (revokeAfterSingleJob) revoked = true;
        return {
          ...job("TEST-child-job", "TEST-child"),
          session_id: delivery.sessionId,
          context_id: contextId,
        };
      }
      throw new Error("Unexpected " + path);
    }, contextId);
    const scope = {
      projectId: source.projectId,
      conversationId: source.conversationId,
      artifactId: null,
      inputId: delivery.inputId,
      threadId: "TEST-child",
    };
    const view = await f.session().executionSnapshot(scope);
    assert.deepEqual(
      view.jobs.map((j) => j.thread_id),
      ["TEST-child"],
    );
    assert.equal(view.threads?.[0]?.rootId, "TEST-child-root");
    assert.equal(
      (await f.session().executionSnapshot({ ...scope, threadId: "TEST-main" }))
        .jobs.length,
      2,
    );
    await assert.rejects(
      f.runtime.platformExecutionControls(scope, {
        ...localAccess,
        principalId: "foreign",
      }),
      /权限|读取|不属于|身份/,
    );
    revokeAfterJobs = true;
    await assert.rejects(f.session().executionSnapshot(scope), /revoked/);
    revoked = false;
    revokeAfterJobs = false;
    revokeAfterSingleJob = true;
    await assert.rejects(
      f.session().executionControl({
        scope,
        action: { type: "cancel-job", jobId: "TEST-child-job", revision: 1 },
      }),
      /revoked/,
    );
    assert.equal(
      writes,
      0,
      "Revoked grant during physical reads must prevent the subsequent POST",
    );
  } finally {
    await f.close();
  }
});

test("列表一项主活动包含真实children；父已结束而child仍运行/失败不能冒充全部结束", () => {
  const activity = (
    id: string,
    parentThreadId: string | null,
    lifecycle = "open",
  ): ActivityThread => ({
    id,
    parentThreadId,
    sessionId: binding.sessionId,
    contextId: binding.contextId,
    rootId: "root-" + id,
    projectId: "p",
    conversationId: "p",
    inputId: "input",
    kind: "execution",
    title: id,
    phase: "running",
    lifecycle,
    revision: 1,
    updatedAt: stamp,
  });
  const main = activity("main", null, "completed"),
    child = activity("child", "main"),
    grandchild = activity("grand", "child", "completed"),
    sibling = activity("sibling", null),
    orphan = activity("orphan", "missing");
  const values = [main, child, grandchild, sibling, orphan];
  assert.deepEqual(
    executionActivityRoots(values).map((t) => t.id),
    ["main", "sibling", "orphan"],
  );
  assert.equal(executionActivityDescendants(main, values).length, 2);
  assert.equal(
    executionActivityGroupStatus(main, values, true).label,
    "子任务执行中",
  );
  assert.equal(
    executionActivityGroupStatus(main, values, false).kind,
    "unknown",
  );
  child.lifecycle = "failed";
  assert.equal(executionActivityGroupStatus(main, values, true).kind, "failed");
  const groups = executionThreadGroups({
    jobs: [
      job("grand-job", "grand"),
      job("main-job", "main"),
      job("child-job", "child"),
    ],
    approvals: [],
    limit: 100,
    threads: [main, child, grandchild].map((t) => ({
      ...t,
      contextId: binding.contextId,
      parentThreadId: t.parentThreadId ?? null,
    })),
  });
  assert.deepEqual(
    groups.map((g) => [g.id, g.depth, g.jobs.map((j) => j.id)]),
    [
      ["main", 0, ["main-job"]],
      ["child", 1, ["child-job"]],
      ["grand", 2, ["grand-job"]],
    ],
  );
});
