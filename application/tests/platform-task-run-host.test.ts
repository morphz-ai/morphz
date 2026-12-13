import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { Pool } from "pg";
import { Application } from "../packages/application/src/application.js";
import { HumanPlatformAuthority } from "../packages/application/src/human-platform-authority.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { ExecutionControls } from "../packages/application/src/execution.js";
import { RuntimeTaskRunStatusReader } from "../packages/application/src/runtime-task-run-status.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { createAppServer } from "../apps/service/src/http.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { taskRuntimeSchema } from "../packages/core/src/task-runtime.js";
import { taskRunTraceSchema } from "../packages/core/src/task-run-trace.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";

const noOtherAuthority: PlatformAuthorityVerifier = {
  async resolveActor() {
    return null;
  },
  async resolveActant() {
    return null;
  },
  async resolveProjectAgent() {
    return null;
  },
  async verifyApplicationObject() {
    return false;
  },
};

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("事项执行历史共用 Desktop 本机与 Web HTTP 业务入口，旧执行快照不冒充新权威", async () => {
  const workspace = new WorkspaceStore(":memory:", { mode: "transport" });
  let humanValid = true;
  const human = new HumanPlatformAuthority(
    "run-history-tenant",
    (access) =>
      humanValid &&
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId,
  );
  const platform = await PlatformStore.sqlite(
    ":memory:",
    human.verifier({
      ...noOtherAuthority,
      async resolveActant({ actantId }) {
        if (actantId === localAccess.actantId)
          return { principalId: localAccess.principalId, kind: "human" };
        if (actantId === "morphz-agent")
          return { principalId: "morphz-service", kind: "agent" };
        return null;
      },
      async resolveProjectAgent() {
        return { principalId: "morphz-service", actantId: "morphz-agent" };
      },
    }),
  );
  try {
    const taskId = randomUUID();
    await platform.provisionTenant("run-history-tenant");
    const admission = await human.withSession(
      localAccess,
      () => {},
      async (actor) => {
        await platform.createProject(actor, {
          commandId: randomUUID(),
          projectId: "first-project",
          title: "执行历史",
        });
        await platform.createTask(actor, {
          commandId: randomUUID(),
          taskId,
          projectId: "first-project",
          title: "有历史运行的事项",
          assigneeId: "morphz-agent",
          description: "核对执行路径",
        });
        return platform.requestTaskRun(actor, {
          commandId: randomUUID(),
          taskId,
          expectedRevision: 1,
          sessionId: "session-one",
          intent: "处理原始请求",
          notBefore: "2026-09-26T00:00:00.000Z",
          reasoningEffort: "high",
        });
      },
    );
    await platform.confirmTaskRun("run-history-tenant", admission.eventId, {
      schedule: {
        id: admission.request.id,
        thread_id: "thread-one",
        revision: 2,
        status: "dispatched",
        not_before: null,
        interval_seconds: null,
      },
      thread: {
        thread_id: "thread-one",
        session_id: "session-one",
        root_turn_id: `client-schedule-${admission.request.id}`,
        lifecycle: "completed",
      },
    });
    const unavailable = new LocalApplicationConnection(
      new Application(workspace),
    );
    const unavailableBoot = (await unavailable.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    await assert.rejects(
      unavailable.call(
        "task.run-history",
        { taskId },
        {
          identityGeneration: unavailableBoot.csrfToken,
        },
      ),
      (error: unknown) =>
        error instanceof Error && "status" in error && error.status === 503,
    );
    unavailable.close();
    const runtimePaths: string[] = [];
    let revokeDuringRead = false;
    const domain = {
      authority: human,
      store: platform,
      runtimeStatus: new RuntimeTaskRunStatusReader(
        async (path) => {
          runtimePaths.push(path);
          if (path.endsWith("/thread") && revokeDuringRead) humanValid = false;
          return path.endsWith("/thread")
            ? {
                thread_id: "thread-one",
                session_id: "session-one",
                root_turn_id: `client-schedule-${admission.request.id}`,
                revision: 4,
                lifecycle: "completed",
              }
            : {
                id: admission.request.id,
                thread_id: "thread-one",
                revision: 5,
                status: "completed",
                not_before: null,
                interval_seconds: null,
              };
        },
        () => "2026-09-26T00:00:00.000Z",
      ),
    };
    const local = new LocalApplicationConnection(
      new Application(workspace, { platformTaskRuns: domain }),
    );
    const boot = (await local.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const params = { taskId, limit: 1 };
    const options = { identityGeneration: boot.csrfToken };
    const history = (await local.call("task.run-history", params, {
      ...options,
    })) as Array<{
      runtime: { scheduleId: string; threadId: string };
      observed: { scheduleStatus: string };
    }>;
    assert.equal(history.length, 1);
    assert.deepEqual(history[0]!.runtime, {
      sessionId: "session-one",
      scheduleId: admission.request.id,
      threadId: "thread-one",
    });
    assert.equal(history[0]!.observed.scheduleStatus, "dispatched");
    const live = (await local.call(
      "task.run-status",
      { taskId, runNumber: 1 },
      options,
    )) as {
      source: string;
      schedule: { status: string };
      thread: { lifecycle: string };
    };
    assert.equal(live.source, "runtime");
    assert.equal(live.schedule.status, "completed");
    assert.equal(live.thread.lifecycle, "completed");
    assert.equal(runtimePaths.length, 2);
    revokeDuringRead = true;
    await assert.rejects(
      local.call("task.run-status", { taskId, runNumber: 1 }, options),
      (error: unknown) =>
        error instanceof Error && "status" in error && error.status === 403,
    );
    humanValid = true;
    revokeDuringRead = false;
    assert.equal(runtimePaths.length, 4);
    await assert.rejects(
      local.call("task.run-status", { taskId, runNumber: 2 }, options),
      /不存在/,
    );
    await assert.rejects(
      local.call(
        "task.run-status",
        { taskId, runNumber: 1 },
        {
          identityGeneration: "stale",
        },
      ),
      /身份已切换/,
    );
    assert.equal(runtimePaths.length, 4);
    assert.deepEqual(
      await local.call("task.run-history", { taskId, beforeRun: 1 }, options),
      [],
    );
    await assert.rejects(
      local.call(
        "task.run-history",
        { ...params, credential: "forged" },
        options,
      ),
      /请求格式无效/,
    );
    await assert.rejects(
      local.call("task.run-history", params, {
        identityGeneration: "stale",
      }),
      /身份已切换/,
    );
    const taskSnapshot = (await local.call(
      "task.snapshot",
      taskId,
      options,
    )) as {
      runs: Array<{
        run: number;
        record: { status: string; thread_id: string };
        threadState: string;
      }>;
    };
    assert.equal(taskSnapshot.runs.length, 1);
    assert.equal(taskSnapshot.runs[0]!.run, 1);
    assert.equal(taskSnapshot.runs[0]!.record.status, "completed");
    assert.equal(taskSnapshot.runs[0]!.record.thread_id, "thread-one");
    assert.equal(taskSnapshot.runs[0]!.threadState, "completed");

    const executionRefs: string[] = [];
    const runtime = {
      platformTaskExecutionControls: async (
        projectId: string,
        ref: { threadId: string },
      ) => {
        executionRefs.push(`${projectId}:${ref.threadId}`);
        return {
          snapshot: async () => ({ jobs: [], approvals: [], limit: 100 }),
          result: async () => ({
            text: "",
            truncated: false,
            available: false,
          }),
          control: async () => ({ accepted: true }),
        };
      },
    } as unknown as RuntimeBridge;
    const executionScope = {
      projectId: "first-project",
      artifactId: taskId,
      threadId: "thread-one",
      taskRun: true,
    };
    const executionLocal = new LocalApplicationConnection(
      new Application(workspace, { runtime, platformTaskRuns: domain }),
    );
    const executionBoot = (await executionLocal.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const executionOptions = { identityGeneration: executionBoot.csrfToken };
    assert.deepEqual(
      await executionLocal.call(
        "execution.snapshot",
        executionScope,
        executionOptions,
      ),
      { jobs: [], approvals: [], limit: 100 },
    );
    assert.deepEqual(executionRefs, ["first-project:thread-one"]);
    await assert.rejects(
      executionLocal.call(
        "execution.snapshot",
        {
          ...executionScope,
          threadId: "forged-thread",
        },
        executionOptions,
      ),
      /执行记录不存在/,
    );
    executionLocal.close();

    const port = await freePort();
    const server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      platformTaskRuns: domain,
      runtime,
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    try {
      const remote = new HttpApplicationClient(`http://127.0.0.1:${port}`);
      assert.deepEqual(await remote.call("task.run-history", params), history);
      assert.deepEqual(
        await remote.call("task.run-status", { taskId, runNumber: 1 }),
        live,
      );
      assert.deepEqual(
        await remote.call("task.snapshot", taskId),
        taskSnapshot,
      );
      assert.deepEqual(
        await remote.call("execution.snapshot", executionScope),
        { jobs: [], approvals: [], limit: 100 },
      );
      assert.deepEqual(
        await remote.call("task.run-history", { taskId, beforeRun: 1 }),
        [],
      );
      await assert.rejects(
        remote.call("task.run-history", { taskId, limit: 51 }),
        /请求格式无效/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    local.close();
  } finally {
    await platform.close();
    workspace.close();
  }
});

test("Desktop 和 HTTP 取消已结束的 Agent 事项核对当前 Runtime，不把历史执行当作进行中", async () => {
  const tenantId = `cancel-transport-${randomUUID()}`;
  const workspace = new WorkspaceStore(":memory:", { mode: "transport" });
  const authority = new HumanPlatformAuthority(
    tenantId,
    (access) =>
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId,
  );
  const platform = await PlatformStore.sqlite(
    ":memory:",
    authority.verifier({
      ...noOtherAuthority,
      async resolveActant({ tenantId: scope, actantId }) {
        if (scope !== tenantId) return null;
        if (actantId === localAccess.actantId)
          return { principalId: localAccess.principalId, kind: "human" };
        if (actantId === "morphz-agent")
          return { principalId: "morphz-service", kind: "agent" };
        return null;
      },
      async resolveProjectAgent({ tenantId: scope }) {
        return scope === tenantId
          ? { principalId: "morphz-service", actantId: "morphz-agent" }
          : null;
      },
    }),
  );
  const runtimePaths: string[] = [];
  let current:
    | { scheduleId: string; threadId: string; lifecycle: "open" | "completed" }
    | undefined;
  const domains = {
    platformWork: {
      authority,
      service: new PlatformWorkService(platform, "single-host"),
    },
    platformTaskRuns: {
      authority,
      store: platform,
      runtimeStatus: new RuntimeTaskRunStatusReader(async (path) => {
        assert(
          current,
          "Runtime is read only after the exact task is prepared",
        );
        runtimePaths.push(path);
        const base = "/api/sessions/cancel-session";
        if (path === `${base}/schedules/${current.scheduleId}`)
          return {
            id: current.scheduleId,
            thread_id: current.threadId,
            revision: 2,
            status: "dispatched",
            not_before: null,
            interval_seconds: null,
          };
        assert.equal(
          path,
          `${base}/turns/client-schedule-${current.scheduleId}/thread`,
          "cancel must not read a directory or unrelated execution",
        );
        return {
          thread_id: current.threadId,
          session_id: "cancel-session",
          root_turn_id: `client-schedule-${current.scheduleId}`,
          revision: 2,
          lifecycle: current.lifecycle,
        };
      }),
    },
  };
  const local = new LocalApplicationConnection(
    new Application(workspace, domains),
  );
  let server: ReturnType<typeof createAppServer> | undefined;
  try {
    await platform.provisionTenant(tenantId);
    await authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        platform.createProject(actor, {
          commandId: randomUUID(),
          projectId: "cancel-project",
          title: "取消事项传输验收",
        }),
    );
    const port = await freePort();
    server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      ...domains,
    });
    await new Promise<void>((resolve) =>
      server!.listen(port, "127.0.0.1", resolve),
    );
    const remote = new HttpApplicationClient(`http://127.0.0.1:${port}`);
    for (const [label, connection] of [
      ["Desktop", local],
      ["HTTP", remote],
    ] as const) {
      const boot = (await connection.call("platform.bootstrap")) as {
        csrfToken: string;
      };
      const options = { identityGeneration: boot.csrfToken };
      const taskId = randomUUID();
      const admission = await authority.withSession(
        localAccess,
        () => {},
        async (actor) => {
          await platform.createTask(actor, {
            commandId: randomUUID(),
            taskId,
            projectId: "cancel-project",
            title: `${label} 已结束但未完成的事项`,
            assigneeId: "morphz-agent",
          });
          return platform.requestTaskRun(actor, {
            commandId: randomUUID(),
            taskId,
            expectedRevision: 1,
            sessionId: "cancel-session",
            intent: "一次性事项",
            notBefore: "2026-11-16T00:00:00.000Z",
          });
        },
      );
      current = {
        scheduleId: admission.request.id,
        threadId: `thread-${taskId}`,
        lifecycle: "open",
      };
      // The persisted bridge is deliberately stale, just like the reported
      // task. The trusted Runtime point reads own its current execution state.
      await platform.confirmTaskRun(tenantId, admission.eventId, {
        schedule: {
          id: current.scheduleId,
          thread_id: current.threadId,
          revision: 1,
          status: "queued",
          not_before: admission.request.not_before,
          interval_seconds: null,
        },
        thread: {
          thread_id: current.threadId,
          session_id: "cancel-session",
          root_turn_id: `client-schedule-${current.scheduleId}`,
          lifecycle: "open",
        },
      });
      const original = (await connection.call(
        "tasks.version",
        { taskId },
        options,
      )) as { revision: number; execution: string; runRequested: number };
      assert.equal(original.execution, "waiting");
      assert.equal(original.runRequested, 1);
      const history = await connection.call(
        "task.run-history",
        { taskId, limit: 1 },
        options,
      );
      const cancel = {
        commandId: randomUUID(),
        taskId,
        expectedRevision: original.revision,
        execution: "cancelled",
      };
      const before = runtimePaths.length;
      await assert.rejects(
        connection.call("tasks.revise", cancel, options),
        /执行.*(?:结束|停止|确认)/,
        `${label}: an open Thread cannot be cancelled as an idle task`,
      );
      assert.deepEqual(
        await connection.call("tasks.version", { taskId }, options),
        original,
      );
      assert.equal(runtimePaths.length, before + 2);
      current.lifecycle = "completed";
      assert.equal(
        await connection.call("tasks.revise", cancel, options),
        taskId,
      );
      assert.equal(runtimePaths.length, before + 4);
      const cancelled = (await connection.call(
        "tasks.version",
        { taskId },
        options,
      )) as { revision: number; execution: string; runRequested: number };
      assert.equal(cancelled.execution, "cancelled");
      assert.equal(cancelled.revision, original.revision + 1);
      assert.equal(cancelled.runRequested, 1);
      assert.deepEqual(
        await connection.call(
          "tasks.version",
          { taskId, revision: original.revision },
          options,
        ),
        original,
        "cancellation preserves the immutable earlier task revision",
      );
      assert.deepEqual(
        await connection.call(
          "task.run-history",
          { taskId, limit: 1 },
          options,
        ),
        history,
        "cancellation neither stops nor rewrites the completed execution",
      );
      assert.equal(
        await connection.call("tasks.revise", cancel, options),
        taskId,
      );
      assert.equal(
        runtimePaths.length,
        before + 4,
        "receipt replay is read-free",
      );
      assert.deepEqual(
        await connection.call("tasks.version", { taskId }, options),
        cancelled,
      );
    }
  } finally {
    local.close();
    if (server)
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    await platform.close();
    workspace.close();
  }
});

for (const backend of ["sqlite", "postgres"] as const) {
  test(
    `正式 ${backend} 事项审批数量使用真实领域记录与精确 Runtime 作用域，失联不伪装零，撤权不泄露`,
    {
      skip: backend === "postgres" && !process.env.MORPHZ_TEST_POSTGRES_URL,
    },
    async () => {
      const tenantId = randomUUID();
      let humanValid = true;
      const authority = new HumanPlatformAuthority(tenantId, () => humanValid);
      const verifier = authority.verifier({
        ...noOtherAuthority,
        resolveActant: async ({ tenantId: scope, actantId }) =>
          scope !== tenantId
            ? null
            : actantId === localAccess.actantId
              ? { principalId: localAccess.principalId, kind: "human" as const }
              : actantId === "morphz-agent"
                ? { principalId: "morphz-service", kind: "agent" as const }
                : null,
        resolveProjectAgent: async ({ tenantId: scope }) =>
          scope === tenantId
            ? { principalId: "morphz-service", actantId: "morphz-agent" }
            : null,
      });
      const schema = `task_approval_${randomUUID().replaceAll("-", "")}`;
      const pg =
        backend === "postgres"
          ? new Pool({
              connectionString: process.env.MORPHZ_TEST_POSTGRES_URL!,
            })
          : null;
      if (pg) await pg.query(`CREATE SCHEMA "${schema}"`);
      const platform =
        backend === "sqlite"
          ? await PlatformStore.sqlite(":memory:", verifier)
          : await PlatformStore.postgres(
              {
                connectionString: process.env.MORPHZ_TEST_POSTGRES_URL!,
                schema,
              },
              verifier,
            );
      const transport = new WorkspaceStore(":memory:", { mode: "transport" });
      const taskId = randomUUID();
      const paths: string[] = [];
      let offline = false;
      let statusOffline = false;
      let revokeDuringRead = false;
      let pending = true;
      try {
        await platform.provisionTenant(tenantId);
        const admission = await authority.withSession(
          localAccess,
          () => {},
          async (actor) => {
            await platform.createProject(actor, {
              commandId: randomUUID(),
              projectId: "project-one",
              title: "审批状态验收",
            });
            await platform.createTask(actor, {
              commandId: randomUUID(),
              taskId,
              projectId: "project-one",
              title: "核对审批",
              assigneeId: "morphz-agent",
            });
            return platform.requestTaskRun(actor, {
              commandId: randomUUID(),
              taskId,
              expectedRevision: 1,
              sessionId: "session-one",
              intent: "核对审批",
              notBefore: "2026-09-30T00:00:00.000Z",
            });
          },
        );
        await platform.confirmTaskRun(tenantId, admission.eventId, {
          schedule: {
            id: admission.request.id,
            thread_id: "thread-one",
            revision: 1,
            status: "dispatched",
            not_before: null,
            interval_seconds: null,
          },
          thread: {
            thread_id: "thread-one",
            session_id: admission.sessionId,
            root_turn_id: `client-schedule-${admission.request.id}`,
            lifecycle: "open",
          },
        });
        const runtime = {
          platformTaskExecutionControls: async (
            projectId: string,
            ref: { sessionId: string; threadId: string; scheduleId: string },
          ) => {
            assert.equal(projectId, "project-one");
            assert.deepEqual(ref, {
              sessionId: admission.sessionId,
              threadId: "thread-one",
              scheduleId: admission.request.id,
            });
            const binding = {
              sessionId: admission.sessionId,
              contextId: "context-one",
              threadId: "thread-one",
              rootId: `client-schedule-${admission.request.id}`,
            };
            return new ExecutionControls(
              async (path, method) => {
                assert.equal(path.split("?")[0], "/api/admin/approvals");
                assert.equal(method, undefined);
                paths.push(path);
                if (offline)
                  throw new Error(
                    "private upstream detail must not reach Client",
                  );
                if (revokeDuringRead) humanValid = false;
                const approval = {
                  status: "pending_human" as const,
                  requested_at: "2026-09-30T00:00:00.000Z",
                  request: {
                    approval_id: "approval-one",
                    session_id: binding.sessionId,
                    context_id: binding.contextId,
                    root_turn_id: binding.rootId,
                    thread_id: binding.threadId,
                    justification: "一次文件写入",
                    action: {},
                    requested: {},
                  },
                };
                return {
                  approvals: pending
                    ? [
                        approval,
                        ...[
                          { session_id: "other-session" },
                          { context_id: "other-context" },
                          { root_turn_id: "other-root" },
                          { thread_id: "other-thread" },
                        ].map((change) => ({
                          ...approval,
                          request: { ...approval.request, ...change },
                        })),
                      ]
                    : [],
                };
              },
              () => binding,
            );
          },
        } as unknown as RuntimeBridge;
        const local = new LocalApplicationConnection(
          new Application(transport, {
            runtime,
            platformTaskRuns: {
              authority,
              store: platform,
              runtimeStatus: new RuntimeTaskRunStatusReader(async (path) => {
                if (statusOffline) throw new Error("Runtime offline");
                return path.endsWith("/thread")
                  ? {
                      thread_id: "thread-one",
                      session_id: admission.sessionId,
                      root_turn_id: `client-schedule-${admission.request.id}`,
                      revision: 1,
                      lifecycle: "open",
                    }
                  : {
                      id: admission.request.id,
                      thread_id: "thread-one",
                      revision: 1,
                      status: "dispatched",
                      not_before: null,
                      interval_seconds: null,
                    };
              }),
            },
          }),
        );
        try {
          const { csrfToken } = (await local.call("platform.bootstrap")) as {
            csrfToken: string;
          };
          const options = { identityGeneration: csrfToken };
          const read = async () =>
            taskRuntimeSchema.parse(
              await local.call("task.snapshot", taskId, options),
            );
          const first = await read();
          assert.equal(first.approvalCount, 1);
          assert.equal(first.runs[0]!.threadState, "open");
          assert.equal(first.error, "");
          pending = false;
          assert.equal((await read()).approvalCount, 0);
          offline = true;
          const unknown = await read();
          assert.equal(unknown.approvalCount, undefined);
          assert.match(unknown.error, /暂时无法确认/);
          assert.ok(!JSON.stringify(unknown).includes("private upstream"));
          statusOffline = true;
          const unavailable = await read();
          assert.equal(unavailable.approvalCount, undefined);
          assert.ok(unavailable.error);
          assert.equal(paths.length, 3, "状态失联后不读取未验证作用域的审批");
          offline = false;
          statusOffline = false;
          revokeDuringRead = true;
          await assert.rejects(
            read(),
            (error: unknown) =>
              error instanceof Error &&
              "status" in error &&
              error.status === 403,
          );
        } finally {
          local.close();
        }
      } finally {
        await platform.close();
        transport.close();
        if (backend === "postgres") {
          try {
            await pg!.query(`DROP SCHEMA "${schema}" CASCADE`);
          } finally {
            await pg!.end();
          }
        }
      }
    },
  );
}

test("task.run-trace 优先读取 Runtime 权威线程生命周期，绝不把陈旧 observed_thread_status=open 伪装成执行中", async () => {
  const human = new HumanPlatformAuthority(
    "trace-lifecycle-tenant",
    (access) =>
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId,
  );
  const platform = await PlatformStore.sqlite(
    ":memory:",
    human.verifier({
      ...noOtherAuthority,
      async resolveActant({ actantId }) {
        if (actantId === localAccess.actantId)
          return { principalId: localAccess.principalId, kind: "human" };
        if (actantId === "morphz-agent")
          return { principalId: "morphz-service", kind: "agent" };
        return null;
      },
      async resolveProjectAgent() {
        return { principalId: "morphz-service", actantId: "morphz-agent" };
      },
    }),
  );
  const workspace = new WorkspaceStore(":memory:", { mode: "transport" });
  const namespace = randomUUID();
  const contextId = `mw-context-${namespace}`;
  const sessionId = "session-trace-1";
  let mode: "batch-ok" | "batch-404" | "disconnected" = "batch-ok";
  const scheduleIdByThread = new Map<string, string>();
  const server = createHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/session-io/capabilities") {
      response.end(JSON.stringify({ enabled: false }));
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}`) {
      response.end(
        JSON.stringify({
          id: sessionId,
          context_id: contextId,
          created_at: "2026-12-12T20:00:00Z",
          updated_at: "2026-12-12T20:00:00Z",
        }),
      );
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/events`) {
      response.end(
        JSON.stringify({
          events: [
            {
              id: "ev_1",
              sequence: 10,
              timestamp: "2026-12-12T20:05:00Z",
              topic: "chat/no_reply",
              payload: {},
            },
          ],
          next_before_sequence: null,
        }),
      );
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/execution-records`) {
      if (mode === "batch-404") {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: "thread not found" }));
        return;
      }
      const requestedIds = JSON.parse(
        url.searchParams.get("thread_ids") ?? "[]",
      ) as string[];
      assert.equal(url.searchParams.get("metadata_only"), "true");
      assert.equal(requestedIds.length, 3);
      response.end(
        JSON.stringify({
          session_id: sessionId,
          context_id: contextId,
          selected_thread_id: null,
          source_root_id: null,
          threads_truncated: false,
          has_more_jobs: false,
          limit: 100,
          threads: requestedIds.map((id) => ({
            id,
            generation: 1,
            parent_thread_id: null,
            context_id: contextId,
            session_id: sessionId,
            root_turn_id: `client-schedule-sched_${id}`,
            lifecycle: id === "thread-run-3" ? "open" : "completed",
            control_state: "active",
            phase: id === "thread-run-3" ? "reasoning" : "idle",
            revision: 3,
            intent: null,
            created_at: "2026-12-12T20:00:00Z",
            updated_at: "2026-12-12T20:05:00Z",
          })),
          jobs: [],
        }),
      );
      return;
    }
      const scheduleMatch = url.pathname.match(
        new RegExp(`^/api/sessions/${sessionId}/schedules/([^/]+)$`),
      );
      if (scheduleMatch) {
        const scheduleId = decodeURIComponent(scheduleMatch[1]!);
        const threadId = scheduleIdByThread.get(scheduleId) ?? "thread-run-1";
        response.end(
          JSON.stringify({
            id: scheduleId,
            revision: 2,
            thread_id: threadId,
            status: threadId === "thread-run-3" ? "dispatched" : "completed",
            not_before: null,
            interval_seconds: null,
          }),
        );
        return;
      }
      const turnThreadMatch = url.pathname.match(
        new RegExp(`^/api/sessions/${sessionId}/turns/([^/]+)/thread$`),
      );
      if (turnThreadMatch) {
        const rootTurnId = decodeURIComponent(turnThreadMatch[1]!);
        const scheduleId = rootTurnId.replace(/^client-schedule-/, "");
        const threadId = scheduleIdByThread.get(scheduleId) ?? "thread-run-1";
        response.end(
          JSON.stringify({
            thread_id: threadId,
            session_id: sessionId,
            root_turn_id: rootTurnId,
            revision: 3,
            lifecycle: threadId === "thread-run-2" ? "completed" : "open",
          }),
        );
        return;
      }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await platform.provisionTenant("trace-lifecycle-tenant");
    const taskId = randomUUID();
    await human.withSession(
      localAccess,
      () => {},
      async (actor) => {
        await platform.createProject(actor, {
          commandId: randomUUID(),
          projectId: "proj-trace",
          title: "执行过程项目",
        });
        await platform.createTask(actor, {
          commandId: randomUUID(),
          taskId,
          projectId: "proj-trace",
          title: "多轮次测试",
          assigneeId: "morphz-agent",
          description: "验证真实生命周期",
        });
        const priorByRun: Array<{
          runNumber: number;
          sessionId: string;
          scheduleId: string;
          threadId: string;
        }> = [];
        for (const n of [1, 2, 3]) {
          const prev = priorByRun[priorByRun.length - 1];
          const admission = await platform.requestTaskRun(
            actor,
            {
              commandId: randomUUID(),
              taskId,
              expectedRevision: n,
              sessionId,
              intent: `第 ${n} 次说明`,
              notBefore: "2026-12-12T20:00:00.000Z",
            },
            prev
              ? {
                  source: "runtime",
                  runtime: {
                    sessionId: prev.sessionId,
                    scheduleId: prev.scheduleId,
                    threadId: prev.threadId,
                  },
                  schedule: {
                    status: "dispatched",
                    intervalSeconds: null,
                  },
                  thread: {
                    lifecycle: "completed",
                  },
                }
              : undefined,
          );
          const threadId = `thread-run-${n}`;
          scheduleIdByThread.set(admission.request.id, threadId);
          priorByRun.push({
            runNumber: n,
            sessionId,
            scheduleId: admission.request.id,
            threadId,
          });
          // Simulate Platform's initial link insertion where schedule is "queued" and thread is "open"
          // (never updated back on natural completion).
          await platform.confirmTaskRun("trace-lifecycle-tenant", admission.eventId, {
            schedule: {
              id: admission.request.id,
              thread_id: threadId,
              revision: 1,
              status: "queued",
              not_before: null,
              interval_seconds: null,
            },
            thread: {
              thread_id: threadId,
              session_id: sessionId,
              root_turn_id: `client-schedule-${admission.request.id}`,
              lifecycle: "open",
            },
          });
        }
      },
    );

    workspace.saveRuntimeState({
      namespace,
      endpoint: origin,
      connected: true,
      model: "gpt-test",
      error: "",
      sessions: {},
      deliveries: [],
    });
    const runtime = new RuntimeBridge(
      workspace,
      { url: origin, token: "test-runtime-token", namespace },
      undefined,
      false,
    );
    let runtimeConnected = true;
    runtime.platformStatus = () => ({
      configured: true,
      connected: runtimeConnected,
      harnesses: null,
      retainedHarnesses: null,
      model: "gpt-test",
      error: "",
      deliveries: [],
      messages: [],
    });
    const local = new LocalApplicationConnection(
      new Application(workspace, {
        runtime,
        platformTaskRuns: {
          authority: human,
          store: platform,
          runtimeStatus: runtime.taskRunStatusReader(),
        },
      }),
    );
    try {
      const boot = (await local.call("platform.bootstrap")) as {
        csrfToken: string;
      };
      const callOpts = { identityGeneration: boot.csrfToken };

      // 1) Batch execution-records returns true lifecycles: runs 1 & 2 are completed, run 3 is open.
      const trace1 = taskRunTraceSchema.parse(
        await local.call("tasks.run-trace", { taskId }, callOpts),
      );
      assert.deepEqual(
        trace1.runs.map((r) => [r.runNumber, r.threadStatus, r.scheduleStatus]),
        [
          [3, "open", "queued"],
          [2, "completed", "completed"],
          [1, "completed", "completed"],
        ],
      );

      // 2) If batch 404s, point fallback inspects selected + latest only and unknown runs become null (never stale "open").
      mode = "batch-404";
      const trace2 = taskRunTraceSchema.parse(
        await local.call("tasks.run-trace", { taskId, runNumber: 2 }, callOpts),
      );
      assert.deepEqual(
        trace2.runs.map((r) => [r.runNumber, r.threadStatus]),
        [
          [3, "open"],
          [2, "completed"],
          [1, null],
        ],
      );

      // 3) If Runtime is disconnected, stale observed "open" must become null rather than masquerading as running.
      mode = "disconnected";
      runtimeConnected = false;
      const trace3 = taskRunTraceSchema.parse(
        await local.call("tasks.run-trace", { taskId }, callOpts),
      );
      assert.deepEqual(
        trace3.runs.map((r) => [r.runNumber, r.threadStatus]),
        [
          [3, null],
          [2, null],
          [1, null],
        ],
      );
    } finally {
      local.close();
    }
  } finally {
    await platform.close();
    workspace.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
