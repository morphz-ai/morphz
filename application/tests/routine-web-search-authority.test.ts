import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  runtimeAgentTools,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  RoutineService,
  type RoutineRuntime,
} from "../packages/application/src/routine-service.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { WebSearch } from "../packages/application/src/web-search.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import { routineResultSchema } from "../packages/core/src/routine.js";
import { WebSearchCredentials } from "../packages/platform/src/web-search-credentials.js";
import { storedData } from "./platform-local-input-fixture.js";

const deepseekKey = "fixture-deepseek-key-not-real";
const firecrawlKey = "fixture-firecrawl-key-not-real";

function createFakeRoutineScheduler() {
  type ScheduleRow = {
    id: string;
    thread_id: string;
    source_turn_id: string;
    not_before: string;
    interval_seconds: number | null;
    revision: number;
    status: "queued" | "paused" | "dispatched" | "completed" | "cancelled";
  };
  const rows = new Map<string, ScheduleRow>();
  let beforeCreateHook: ((scheduleId: string, sessionId: string) => Promise<void>) | null =
    null;

  const runtime: RoutineRuntime = {
    checkModel: async () => {},
    session: async (id) => ({
      sessionId: `sess-routine-${id}`,
      contextId: "ctx-fixture",
    }),
    async request(path, _, body) {
      const parts = path.split("/");
      const sessionId = decodeURIComponent(parts[3] ?? "");
      const last = decodeURIComponent(parts.at(-1) ?? "");
      if (last === "schedules") {
        const data = body as ScheduleRow;
        if (!rows.has(data.id)) {
          if (beforeCreateHook) {
            await beforeCreateHook(data.id, sessionId);
          }
          rows.set(data.id, {
            ...data,
            thread_id: `thread_${data.id}`,
            source_turn_id: `client-schedule-${data.id}`,
            revision: 1,
            status: "queued",
          });
        }
        return rows.get(data.id)!;
      }
      if (path.includes("/threads/")) {
        return {};
      }
      if (path.includes("/turns/")) {
        const root = decodeURIComponent(parts.at(-2) ?? "");
        const row = rows.get(root.slice("client-schedule-".length))!;
        return {
          thread_id: row.thread_id,
          session_id: sessionId,
          root_turn_id: root,
          revision: 1,
          lifecycle: row.status === "cancelled" ? "cancelled" : "open",
        };
      }
      const row = rows.get(last)!;
      if (!body) return row;
      const change = body as {
        expected_revision: number;
        action: string;
        not_before: string;
        interval_seconds: number | null;
      };
      row.revision++;
      if (change.action === "reschedule") {
        row.not_before = change.not_before;
        row.interval_seconds = change.interval_seconds;
      } else {
        row.status =
          change.action === "cancel"
            ? "cancelled"
            : change.action === "pause"
              ? "paused"
              : "queued";
      }
      return row;
    },
  };

  return {
    runtime,
    rows,
    setBeforeCreateHook(
      fn: ((scheduleId: string, sessionId: string) => Promise<void>) | null,
    ) {
      beforeCreateHook = fn;
    },
  };
}

function searchSourcesRequest(invocation: HostInvocation) {
  return {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: {
      action: "native-search-sources",
      sources: { protocol: 1 },
    },
  };
}

function searchRequest(
  invocation: HostInvocation,
  source: string,
  query = "Morphz AI",
) {
  return {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: {
      action: "native-search",
      search: {
        protocol: 1,
        source,
        query,
        limit: 3,
      },
    },
  };
}

function workRequest(invocation: HostInvocation, args: Record<string, unknown>) {
  return {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: args,
  };
}

test("routine schedules expose enabled web search sources and enforce task-run boundaries", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-routine-search-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  const domains = await openApplicationDomainsHost(directory, workspace);
  const namespace = randomUUID();
  const projectId = `proj-${randomUUID().slice(0, 8)}`;
  const runtimePrincipal = "runtime-owner-principal";
  const agentId = "default-agent";
  const scheduler = createFakeRoutineScheduler();
  const activeInputs = new Map<
    string,
    { sessionId: string; threadId: string; inputId: string }
  >();
  let currentSchedule: {
    sessionId: string;
    threadId: string;
    scheduleId: string;
    rootThreadId: string;
  } | null = null;

  const runtime = new RuntimeBridge(
    workspace,
    {
      url: "http://127.0.0.1:65477",
      token: "fixture-runtime-token",
      namespace,
    },
    undefined,
    false,
    {
      async request(url) {
        const parsed = new URL(String(url));
        const path = parsed.pathname;
        if (path.endsWith("/principal")) {
          const sid = decodeURIComponent(path.split("/")[3] ?? "");
          return Response.json({
            session_id: sid,
            context_id: `mw-context-${namespace}`,
            principal_id: runtimePrincipal,
          });
        }
        if (path.endsWith("/input-source")) {
          const parts = path.split("/");
          const sid = decodeURIComponent(parts[3] ?? "");
          const tid = decodeURIComponent(parts[5] ?? "");
          for (const input of activeInputs.values()) {
            if (input.sessionId === sid && input.threadId === tid) {
              return Response.json({
                thread: {
                  id: tid,
                  session_id: sid,
                  context_id: `mw-context-${namespace}`,
                  root_turn_id: input.inputId,
                  initiating_principal_id: runtimePrincipal,
                  agent_id: agentId,
                },
                source: {
                  kind: "input",
                  root_thread_id: tid,
                  input_event: {
                    id: input.inputId,
                    actor: "Session-Client",
                    type: "session_message",
                    topic: "chat/user_message",
                    payload: {
                      session_id: sid,
                      context_id: `mw-context-${namespace}`,
                      principal_id: runtimePrincipal,
                      client_message_id: input.inputId,
                      session_io: {
                        request: {
                          io_version: "1",
                          client_message_id: input.inputId,
                          client_metadata: storedData({
                            kind: "morphz.platform-input",
                            source: {
                              projectId,
                              author: localAccess,
                              conversationId: projectId,
                            },
                          }),
                          message: {
                            format: {
                              id: "morphz.application.input",
                              version: "1",
                            },
                            content: {
                              encoding: "json",
                              value: storedData({
                                input_id: input.inputId,
                                workspace_id: projectId,
                                author_actant_id: localAccess.actantId,
                              }),
                            },
                          },
                        },
                      },
                    },
                  },
                },
              });
            }
          }
          if (
            currentSchedule &&
            currentSchedule.sessionId === sid &&
            currentSchedule.threadId === tid
          ) {
            return Response.json({
              thread: {
                id: tid,
                session_id: sid,
                context_id: `mw-context-${namespace}`,
                root_turn_id: `scheduled_occurrence_${tid}`,
                initiating_principal_id: runtimePrincipal,
                agent_id: agentId,
              },
              source: {
                kind: "schedule",
                schedule_id: currentSchedule.scheduleId,
                source_turn_id: `client-schedule-${currentSchedule.scheduleId}`,
                root_thread_id: currentSchedule.rootThreadId,
              },
            });
          }
          return new Response("not found", { status: 404 });
        }
        throw new Error(`Unexpected runtime fetch: ${path}`);
      },
    },
  );

  const outbound: Array<{ provider: string; key: string; query: string }> = [];
  const credentials = new WebSearchCredentials(directory);
  const webSearch = new WebSearch(
    domains.content.platform,
    credentials,
    async (provider, key, query) => {
      outbound.push({ provider, key, query });
      return {
        protocol: 1,
        source: `host:${provider}`,
        status: "ok",
        hits: [{ title: "Hit", url: "https://example.com", snippet: query }],
      };
    },
  );

  runtime.routineRuntime = () => scheduler.runtime;
  const agentDomain = domains.bindRuntime(runtime);
  const tools = runtimeAgentTools(
    runtime,
    "fixture-host-token",
    {
      authority: agentDomain.authority,
      work: domains.work.service,
      content: domains.content,
      reader: domains.reader.service,
    },
    { webSearch },
  );

  const humanCall = <T>(fn: (actor: { credential: string }) => Promise<T>) =>
    domains.work.authority.withSession(localAccess, () => {}, fn);

  const routineService = new RoutineService(
    domains.content.platform,
    scheduler.runtime,
  );

  const makeRoute = (
    sessionId: string,
    threadId: string,
    contextId = `mw-context-${namespace}`,
  ): HostInvocation => ({
    job_id: `job-${randomUUID().slice(0, 8)}`,
    tool_call_id: `call-${randomUUID().slice(0, 8)}`,
    target_id: "target-default",
    context_id: contextId,
    session_id: sessionId,
    thread_id: threadId,
    agent_id: agentId,
    principal_id: runtimePrincipal,
  });

  try {
    await humanCall((actor) =>
      domains.content.platform.createProject(actor, {
        commandId: randomUUID(),
        projectId,
        title: "定时搜索测试项目",
      }),
    );
    const humanApp = new Application(workspace, {
      webSearch: domains.webSearch,
    }).session(localAccess);
    await humanApp.updateWebSearchSettings({
      action: "save-key",
      provider: "deepseek",
      expectedRevision: 0,
      apiKey: deepseekKey,
      commandId: randomUUID(),
    });
    await humanApp.updateWebSearchSettings({
      action: "toggle",
      provider: "deepseek",
      expectedRevision: 1,
      enabled: true,
      commandId: randomUUID(),
    });
    await humanApp.updateWebSearchSettings({
      action: "save-key",
      provider: "firecrawl",
      expectedRevision: 0,
      apiKey: firecrawlKey,
      commandId: randomUUID(),
    });
    await humanApp.updateWebSearchSettings({
      action: "toggle",
      provider: "firecrawl",
      expectedRevision: 1,
      enabled: true,
      commandId: randomUUID(),
    });

    const spec = {
      title: "每日商业调查",
      intent: "用 DeepSeek 搜索今天的新闻",
      notBefore: "2035-10-01T09:00:00+08:00",
      intervalSeconds: 86400,
    };

    // 1. Create a recurring routine as Human (writes outbox admission before /schedules POST)
    const created = routineResultSchema.parse(
      await humanCall((actor) =>
        routineService.call(actor, {
          projectId,
          commandId: randomUUID(),
          request: { action: "create", ...spec },
        }),
      ),
    ).item;
    const [createScheduleId, createRow] = [...scheduler.rows.entries()][0]!;
    const createSessionId = `sess-routine-${created.id}`;
    currentSchedule = {
      sessionId: createSessionId,
      threadId: "occ-create-1",
      scheduleId: createScheduleId,
      rootThreadId: createRow.thread_id,
    };
    const createRoute = makeRoute(createSessionId, "occ-create-1");
    assert.deepEqual(await tools.call(searchSourcesRequest(createRoute)), {
      protocol: 1,
      sources: ["host:firecrawl", "host:deepseek"],
    });
    const createSearch = await tools.call(
      searchRequest(createRoute, "host:deepseek", "今日新闻"),
    );
    assert.equal((createSearch as { status: string }).status, "ok");
    assert.deepEqual(outbound.at(-1), {
      provider: "deepseek",
      key: deepseekKey,
      query: "今日新闻",
    });

    // Disabling a source takes effect immediately on the same routine run
    await humanApp.updateWebSearchSettings({
      action: "toggle",
      provider: "firecrawl",
      expectedRevision: 2,
      enabled: false,
      commandId: randomUUID(),
    });
    assert.deepEqual(await tools.call(searchSourcesRequest(createRoute)), {
      protocol: 1,
      sources: ["host:deepseek"],
    });
    assert.deepEqual(
      await tools.call(searchRequest(createRoute, "host:firecrawl", "test")),
      {
        protocol: 1,
        source: "host:firecrawl",
        status: "disabled",
        hits: [],
      },
    );

    // Routine runs are classified as background task-run: foreground-only ops MUST fail
    await assert.rejects(async () =>
      tools.call(workRequest(createRoute, { action: "read-input" })),
    );
    await assert.rejects(async () =>
      tools.call(
        workRequest(createRoute, {
          action: "routines",
          routines: { action: "list" },
        }),
      ),
    );
    await assert.rejects(async () =>
      tools.call(
        workRequest(createRoute, {
          action: "routines",
          routines: { action: "create", ...spec },
        }),
      ),
    );

    // Wrong session / wrong context MUST fail closed
    await assert.rejects(async () =>
      tools.call(
        searchSourcesRequest(makeRoute(createSessionId, "occ-create-1", "foreign-ctx")),
      ),
    );
    currentSchedule = {
      sessionId: "wrong-session",
      threadId: "occ-wrong-session",
      scheduleId: createScheduleId,
      rootThreadId: createRow.thread_id,
    };
    await assert.rejects(async () =>
      tools.call(
        searchSourcesRequest(makeRoute("wrong-session", "occ-wrong-session")),
      ),
    );
    // Cross-tenant lookup in PlatformStore MUST fail closed
    await assert.rejects(
      () =>
        domains.content.platform.taskRunAdmissionForRuntime(
          "foreign-tenant",
          createSessionId,
          createScheduleId,
        ),
      /不存在/,
    );

    // 2. Manual "run" in-flight race: callback fires BEFORE finish() commits lease.runtime
    let inFlightObserved = false;
    scheduler.setBeforeCreateHook(async (scheduleId, sessionId) => {
      currentSchedule = {
        sessionId,
        threadId: "occ-run-inflight",
        scheduleId,
        rootThreadId: `thread_${scheduleId}`,
      };
      const sources = await tools.call(
        searchSourcesRequest(makeRoute(sessionId, "occ-run-inflight")),
      );
      assert.deepEqual(sources, {
        protocol: 1,
        sources: ["host:deepseek"],
      });
      inFlightObserved = true;
    });
    const ran = routineResultSchema.parse(
      await humanCall((actor) =>
        routineService.call(actor, {
          projectId,
          commandId: randomUUID(),
          request: {
            action: "run",
            id: created.id,
            revision: created.revision,
          },
        }),
      ),
    ).item;
    scheduler.setBeforeCreateHook(null);
    assert.equal(inFlightObserved, true);
    const runScheduleId = [...scheduler.rows.keys()].find(
      (id) => id !== createScheduleId,
    )!;
    // After finish(), manual run schedule still works
    currentSchedule = {
      sessionId: createSessionId,
      threadId: "occ-run-done",
      scheduleId: runScheduleId,
      rootThreadId: `thread_${runScheduleId}`,
    };
    assert.deepEqual(
      await tools.call(
        searchSourcesRequest(makeRoute(createSessionId, "occ-run-done")),
      ),
      { protocol: 1, sources: ["host:deepseek"] },
    );

    // 3. Update routine with new intent -> replaces scheduleId; old MUST fail, new MUST succeed
    const updated = routineResultSchema.parse(
      await humanCall((actor) =>
        routineService.call(actor, {
          projectId,
          commandId: randomUUID(),
          request: {
            action: "update",
            id: created.id,
            revision: ran.revision,
            ...spec,
            intent: "更新后的搜索意图",
          },
        }),
      ),
    ).item;
    const updateScheduleId = [...scheduler.rows.keys()].find(
      (id) => id !== createScheduleId && id !== runScheduleId,
    )!;
    currentSchedule = {
      sessionId: createSessionId,
      threadId: "occ-old-after-update",
      scheduleId: createScheduleId,
      rootThreadId: createRow.thread_id,
    };
    await assert.rejects(async () =>
      tools.call(
        searchSourcesRequest(makeRoute(createSessionId, "occ-old-after-update")),
      ),
    );
    currentSchedule = {
      sessionId: createSessionId,
      threadId: "occ-new-after-update",
      scheduleId: updateScheduleId,
      rootThreadId: `thread_${updateScheduleId}`,
    };
    assert.deepEqual(
      await tools.call(
        searchSourcesRequest(makeRoute(createSessionId, "occ-new-after-update")),
      ),
      { protocol: 1, sources: ["host:deepseek"] },
    );

    // 4. Cancel routine -> updated scheduleId MUST fail closed immediately
    await humanCall((actor) =>
      routineService.call(actor, {
        projectId,
        commandId: randomUUID(),
        request: {
          action: "cancel",
          id: created.id,
          revision: updated.revision,
        },
      }),
    );
    await assert.rejects(async () =>
      tools.call(
        searchSourcesRequest(makeRoute(createSessionId, "occ-new-after-update")),
      ),
    );
    await assert.rejects(async () =>
      tools.call(
        searchRequest(makeRoute(createSessionId, "occ-new-after-update"), "host:deepseek"),
      ),
    );

    // 5. Legacy compatibility: routine created by Agent before outbox admissions existed
    // (command_receipts.actor_actant_id === "morphz-agent", lease.actantId === "local-human")
    const agentInputId = `chin_${randomUUID().replaceAll("-", "")}`;
    activeInputs.set(agentInputId, {
      sessionId: "sess-chat",
      threadId: "thread-chat",
      inputId: agentInputId,
    });
    const agentCreated = await tools.call(
      workRequest(makeRoute("sess-chat", "thread-chat"), {
        action: "routines",
        routines: { action: "create", ...spec, title: "旧版 Agent 定时任务" },
      }),
    );
    const legacyRoutine = routineResultSchema.parse(agentCreated).item;
    const legacyScheduleId = [...scheduler.rows.keys()].find(
      (id) =>
        id !== createScheduleId &&
        id !== runScheduleId &&
        id !== updateScheduleId,
    )!;
    const legacyPrefix = legacyScheduleId.slice("routine_".length);
    const legacySessionId = `sess-routine-${legacyRoutine.id}`;

    // Delete outbox admission row to simulate a pre-fix database
    const db = new DatabaseSync(join(directory, "platform.sqlite"));
    let tenantId = "";
    try {
      const receipt = db
        .prepare(
          "SELECT tenant_id, actor_actant_id, operation FROM command_receipts WHERE command_id >= ? AND command_id < ? ORDER BY command_id LIMIT 8",
        )
        .get(legacyPrefix, `${legacyPrefix}g`) as {
        tenant_id: string;
        actor_actant_id: string;
        operation: string;
      };
      tenantId = receipt.tenant_id;
      assert.equal(receipt.actor_actant_id, morphzAgentAccess.actantId);
      assert.equal(receipt.operation, "create-routine");

      const plan = JSON.stringify(
        db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT command_id,actor_principal_id,runtime_input_id,operation,result_ref FROM command_receipts WHERE tenant_id=? AND command_id>=? AND command_id<? ORDER BY command_id LIMIT 8",
          )
          .all(tenantId, legacyPrefix, `${legacyPrefix}g`),
      );
      assert.match(plan, /SEARCH command_receipts USING INDEX/);
      assert.doesNotMatch(plan, /SCAN command_receipts|TEMP B-TREE/);

      db.prepare(
        "DELETE FROM outbox WHERE tenant_id=? AND event_id=? AND event_kind='routine.schedule_admitted'",
      ).run(tenantId, `routine_run_${legacyPrefix}`);
    } finally {
      db.close();
    }

    currentSchedule = {
      sessionId: legacySessionId,
      threadId: "occ-legacy-agent",
      scheduleId: legacyScheduleId,
      rootThreadId: `thread_${legacyScheduleId}`,
    };
    const legacyRoute = makeRoute(legacySessionId, "occ-legacy-agent");
    assert.deepEqual(await tools.call(searchSourcesRequest(legacyRoute)), {
      protocol: 1,
      sources: ["host:deepseek"],
    });
    const legacySearch = await tools.call(
      searchRequest(legacyRoute, "host:deepseek", "旧版定时搜索"),
    );
    assert.equal((legacySearch as { status: string }).status, "ok");
    const legacyAdmission =
      await domains.content.platform.taskRunAdmissionForRuntime(
        tenantId,
        legacySessionId,
        legacyScheduleId,
      );
    assert.equal(legacyAdmission.humanActantId, localAccess.actantId);

    // 6. Legacy aut_<40hex> + *-automation receipt compatibility
    const autSuffix = "a".repeat(40);
    const autCmdId = autSuffix + "b".repeat(24);
    const autRoutineId = `auto_8202434565874_${autSuffix.slice(0, 32)}`;
    const autScheduleId = `aut_${autSuffix}`;
    const autSessionId = `sess-routine-${autRoutineId}`;
    const db2 = new DatabaseSync(join(directory, "platform.sqlite"));
    try {
      db2
        .prepare(
          "INSERT INTO command_receipts(tenant_id,command_id,request_hash,actor_principal_id,actor_actant_id,runtime_input_id,operation,result_ref,committed_at) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          tenantId,
          autCmdId,
          "0".repeat(64),
          localAccess.principalId,
          localAccess.actantId,
          null,
          "create-automation",
          autRoutineId,
          "2026-12-18T03:43:54.125Z",
        );
      db2
        .prepare(
          "INSERT INTO app_private_store(tenant_id,app_id,principal_id,scope_key,store_key,value_json,revision,updated_at) VALUES(?,?,?,?,?,?,1,?)",
        )
        .run(
          tenantId,
          "morphz.routines",
          localAccess.principalId,
          "rules",
          autRoutineId,
          JSON.stringify({
            id: autRoutineId,
            projectId,
            createdAt: "2026-12-18T03:43:54.125Z",
            inputId: null,
            spec: { ...spec, model: null },
            binding: {
              scheduleId: autScheduleId,
              threadId: `thread_${autScheduleId}`,
            },
            pending: null,
          }),
          "2026-12-18T03:43:54.125Z",
        );
      db2
        .prepare(
          "INSERT INTO app_private_store(tenant_id,app_id,principal_id,scope_key,store_key,value_json,revision,updated_at) VALUES(?,?,?,?,?,?,1,?)",
        )
        .run(
          tenantId,
          "morphz.routines",
          localAccess.principalId,
          `project:${projectId}`,
          autRoutineId,
          JSON.stringify({
            actantId: localAccess.actantId,
            runtime: {
              scheduleId: autScheduleId,
              threadId: `thread_${autScheduleId}`,
              sessionId: autSessionId,
            },
          }),
          "2026-12-18T03:43:54.125Z",
        );
    } finally {
      db2.close();
    }

    currentSchedule = {
      sessionId: autSessionId,
      threadId: "occ-legacy-aut",
      scheduleId: autScheduleId,
      rootThreadId: `thread_${autScheduleId}`,
    };
    assert.deepEqual(
      await tools.call(
        searchSourcesRequest(makeRoute(autSessionId, "occ-legacy-aut")),
      ),
      { protocol: 1, sources: ["host:deepseek"] },
    );
  } finally {
    await domains.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
