import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import {
  monitorControlRequestSchema,
  monitorLiveEventSchema,
  type MonitorControlReceipt,
  type MonitorLiveEvent,
  type MonitorSnapshot,
} from "../packages/core/src/monitor.js";
import {
  applyLiveMonitorEvent,
  buildOscilloscopeSeries,
  buildUnifiedProcessRows,
  computeLiveRate,
  type LiveThreadTelemetry,
} from "../apps/web/src/features/monitor/monitor-live-state.js";
import { type AccessContext } from "../packages/core/src/model.js";
import { deriveRuntimePrincipalId } from "../packages/application/src/runtime-principal.js";
import { formatRuntimeSessionTitle } from "../packages/platform/src/store.js";
import {
  browserApplication,
  monitorApplication,
  objectsApplication,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  writingApplication,
} from "../packages/core/src/applications.js";
import { inputApplicationReference } from "../apps/web/src/host/input-application-reference.js";

async function startMonitorMockRuntime(
  namespace: string,
  options: {
    extraRejectedSchedule?: boolean;
    mountedSessionEntries?: Array<{
      id: string;
      title: string;
      projection?: string;
    }>;
  } = {},
) {
  const gatewayToken = "gw-" + randomUUID();
  const operatorToken = "op-" + randomUUID();
  const requests: Array<{ path: string; query: string; method: string; body?: unknown }> = [];
  const sessionCreates: Array<{ id: string; title: string; contextId: string }> = [];
  const sessionPatches: Array<{ id: string; title: string }> = [];
  const scheduleMutations: Array<{ id: string; body: unknown }> = [];
  const sessionsMap = new Map<
    string,
    {
      id: string;
      title: string;
      context_id: string;
      permission_mode?: string | null;
      sandbox_mode?: string | null;
    }
  >();
  const servicePrincipalId = deriveRuntimePrincipalId(namespace, "morphz-service");
  const defaultCtx = `mw-context-${namespace}`;

  const server = createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsed.pathname;
    const method = req.method ?? "GET";
    let parsedBody: unknown;
    if (method === "POST" || method === "PATCH") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          parsedBody = raw;
        }
      }
    }
    requests.push({ path, query: parsed.search, method, ...(parsedBody !== undefined ? { body: parsedBody } : {}) });

    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (path.startsWith("/api/admin/") || path === "/api/execution-jobs") {
      if (req.headers.authorization !== `Bearer ${operatorToken}`) {
        return reply(401, { error: "unauthorized" });
      }
    }

    if (path === `/api/admin/contexts/${defaultCtx}/overview`) {
      return reply(500, { error: "must never call heavy overview endpoint" });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/scheduler`) {
      return reply(200, {
        context_id: defaultCtx,
        generated_at: "2026-12-12T08:00:00Z",
        summary: {
          open_threads: 2,
          pending_signals: 1,
          queued_activations: 1,
          running_activations: 1,
          active_jobs: 1,
          waiting_approval_jobs: 0,
          pending_approvals: 1,
          active_schedules: options.extraRejectedSchedule ? 2 : 1,
          deferred_activations: 0,
          runnable_objectives: 1,
          waiting_objectives: 0,
          invariant_violations: 0,
        },
        admission: {
          total_slots: 8,
          dialogue_delivery_slots: 4,
          max_queued: 64,
          queued_count: 1,
          in_flight_count: 2,
          suspended_count: 0,
          waiter_count: 0,
          context_in_flight: 1,
          context_deferred: 0,
          queued_by_class: { dialogue: 1 },
          in_flight_by_class: { dialogue: 2 },
        },
        model_provider: {
          max_in_flight: 4,
          queued: 0,
          in_flight: 1,
          acquired_total: 12,
        },
        event_writer: {
          queue_depth: 0,
          committed_events: 420,
          committed_batches: 84,
          failed_batches: 0,
          contention_retries: 0,
          largest_batch: 8,
        },
        context_capacity: {
          context_transactions_total: 15,
          context_commits_total: 14,
          context_tx_conflicts_total: 0,
          context_tx_auto_rebases_total: 0,
          context_commit_latency_micros_max: 2400,
          mind_projection_loads_total: 6,
          mind_projection_load_latency_micros_max: 1100,
          context_encodings_total: 5,
          events_scanned_total: 50,
        },
        objectives: [
          {
            objective: {
              id: "obj_1",
              title: "测试目标",
              status: "running",
              readiness: "runnable",
              coordinator_session_id: "sess_1",
              updated_at: "2026-12-12T08:00:00Z",
            },
          },
        ],
        schedules: [
          {
            id: "sched_1",
            revision: 1,
            thread_id: "thread_1",
            intent: "每日巡检",
            status: "queued",
            not_before: "2026-12-12T09:00:00Z",
            interval_seconds: 3600,
            updated_at: "2026-12-12T08:00:00Z",
          },
          ...(options.extraRejectedSchedule
            ? [
                {
                  id: "sched_rejected_1",
                  revision: 3,
                  thread_id: "thread_dead_1",
                  intent: "历史遗留任务",
                  status: "queued",
                  not_before: null,
                  interval_seconds: null,
                  updated_at: "2026-10-23T08:59:31Z",
                },
              ]
            : []),
        ],
        threads: [
          {
            thread: {
              id: "thread_1",
              session_id: "sess_1",
              title: "主线程",
              status: "open",
              kind: "dialogue_turn",
              updated_at: "2026-12-12T08:00:00Z",
            },
          },
        ],
        pending_approvals: [
          {
            id: "appr_1",
            kind: "shell",
            tool_name: "exec_command",
            status: "pending",
            session_id: "sess_1",
            created_at: "2026-12-12T08:00:00Z",
          },
        ],
        invariant_violations: [],
        has_more_threads: false,
        has_more_objectives: false,
        has_more_schedules: false,
        has_more_approvals: false,
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/activations`) {
      return reply(200, {
        activations: [
          {
            id: "act_1",
            session_id: "sess_1",
            thread_id: "thread_1",
            status: "running",
            priority: "high",
            activation_class: "dialogue",
            created_at: "2026-12-12T08:00:00Z",
            updated_at: "2026-12-12T08:00:01Z",
          },
        ],
        has_more: false,
      });
    }

    if (path === "/api/execution-jobs") {
      return reply(200, {
        jobs: [
          {
            id: "job_1",
            kind: "shell",
            status: "running",
            target_id: "target-default",
            session_id: "sess_1",
            updated_at: "2026-12-12T08:00:00Z",
          },
        ],
        has_more: false,
      });
    }

    if (path === "/api/admin/delegations") {
      return reply(200, {
        delegations: [
          {
            id: "del_1",
            title: "子研究任务",
            status: "running",
            child_context_id: "child-ctx-1",
            updated_at: "2026-12-12T08:00:00Z",
          },
        ],
        has_more: false,
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/token-budget`) {
      return reply(200, {
        context_id: defaultCtx,
        effective_hard_token_limit: 262144,
        soft_token_limit: 196608,
        critical_token_limit: 235929,
        maintenance_reserve_tokens: 16384,
        provider: "development",
        model: "gpt-6.2-sol",
        capacity_source: "provider_model_profile",
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/working-set`) {
      return reply(200, {
        context_id: defaultCtx,
        context_version: 42,
        active_session_id: "sess_1",
        pressure: {
          estimated_tokens: 136195,
          level: "normal",
          active_frames: 3,
          active_observations: 12,
          token_accuracy: "exact",
          token_model: "gpt-6.2-sol",
        },
        working_set: {
          active_window_secs: 604800,
          max_sessions: 16,
          full_session_ids: ["sess_1"],
          metadata_only_session_ids: ["sess_2"],
          excluded: {
            archived: 1,
            isolated: 2,
            outside_window: 3,
            over_count: 0,
            retired: 0,
            token_budget: 0,
          },
        },
        session_directory: options.mountedSessionEntries
          ? options.mountedSessionEntries.map((entry) => ({
              session: {
                id: entry.id,
                title: sessionsMap.get(entry.id)?.title ?? entry.title,
                status: "open",
                context_sharing: "shared",
                permission_mode: "auto_review",
                last_activity_at: "2026-12-12T08:00:00Z",
              },
              projection: entry.projection ?? "full",
              principal_ids: ["morphz:service:abc"],
            }))
          : [
          {
            session: {
              id: "sess_1",
              title: "主对话",
              status: "open",
              context_sharing: "shared",
              permission_mode: "auto_review",
              last_activity_at: "2026-12-12T08:00:00Z",
            },
            projection: "full",
            principal_ids: ["morphz:owner:abc"],
          },
          {
            session: {
              id: "sess_2",
              title: "微信通道",
              status: "open",
              context_sharing: "shared",
              permission_mode: "auto_review",
              last_activity_at: "2026-12-12T07:50:00Z",
            },
            projection: "metadata_only",
            principal_ids: ["morphz:service:abc"],
          },
        ],
      });
    }

    if (path === "/api/admin/providers/attempts") {
      return reply(200, [
        {
          event_id: "evt_new",
          sequence: 200,
          timestamp: "2026-12-12T08:00:10.000Z",
          context_id: defaultCtx,
          session_id: "sess_1",
          thread_id: "thread_1",
          model: "gpt-6.2-sol",
          model_binding: {
            physical_model: "gpt-6.2-sol",
            provider_instance_id: "development",
          },
          usage: {
            input_tokens: 1000,
            uncached_input_tokens: 200,
            cached_input_tokens: 800,
            cache_write_input_tokens: 0,
            output_tokens: 300,
            reasoning_tokens: 50,
            total_tokens: 1300,
          },
        },
        {
          event_id: "evt_other_ctx",
          sequence: 199,
          timestamp: "2026-12-12T08:00:09.000Z",
          context_id: "mw-context-someone-else",
          session_id: "sess_x",
          model: "other-model",
          usage: {
            input_tokens: 9999,
            uncached_input_tokens: 9999,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 9999,
            reasoning_tokens: 0,
            total_tokens: 19998,
          },
        },
      ]);
    }

    if (path === "/api/admin/observability/turns") {
      return reply(200, {
        limit: 25,
        turns: [
          {
            root_turn_id: "turn_1",
            context_id: defaultCtx,
            session_id: "sess_1",
            status: "completed",
            started_at: "2026-12-12T08:00:06.000Z",
            updated_at: "2026-12-12T08:00:10.000Z",
            stages: [
              { stage: "provider.admission", duration_micros: 12000 },
              { stage: "provider.request", duration_micros: 450000 },
              { stage: "provider.stream_completed", duration_micros: 3000000 },
            ],
          },
        ],
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/model-usage`) {
      assert.equal(parsed.searchParams.get("before_sequence"), "200");
      return reply(200, {
        records: [
          {
            event_id: "evt_old",
            sequence: 150,
            timestamp: "2026-12-12T07:40:00.000Z",
            context_id: defaultCtx,
            session_id: "sess_1",
            model: "gpt-6.2-sol",
            usage: {
              input_tokens: 500,
              uncached_input_tokens: 500,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 100,
              reasoning_tokens: 0,
              total_tokens: 600,
            },
          },
        ],
        next_before_sequence: null,
      });
    }

    if (
      path === `/api/admin/contexts/${defaultCtx}/events` &&
      parsed.searchParams.get("topic") === "runtime/schedule_rejected"
    ) {
      return reply(200, {
        context_id: defaultCtx,
        events: options.extraRejectedSchedule
          ? [
              {
                id: "schedule_rejected_sched_rejected_1_r3",
                sequence: 901,
                timestamp: "2026-11-02T04:39:17.100Z",
                actor: "Runtime-Scheduler",
                type: "exception",
                topic: "runtime/schedule_rejected",
                payload: {
                  schedule_id: "sched_rejected_1",
                  schedule_revision: 3,
                  reason: "target_thread_terminal",
                  thread_id: "thread_dead_1",
                  thread_lifecycle: "completed",
                  message: "One-shot Schedule cannot deliver to an already terminal Thread",
                },
              },
            ]
          : [],
        scanned_count: 1,
        scan_exhaustive: true,
      });
    }

    if (path.startsWith("/api/admin/schedules/") && method === "POST") {
      const scheduleId = decodeURIComponent(path.slice("/api/admin/schedules/".length));
      scheduleMutations.push({ id: scheduleId, body: parsedBody });
      return reply(200, { outcome: "updated", schedule: { id: scheduleId, status: "cancelled" } });
    }

    if (path === "/api/admin/inference" && method === "GET") {
      return reply(200, {
        model: "gpt-6.2-sol",
        models: ["gpt-6.2-sol"],
        initial_session_evaluation: true,
      });
    }

    if (path === "/api/sessions" && method === "POST") {
      const rec = parsedBody as {
        id: string;
        title: string;
        mount?: { context_id?: string };
      };
      const entry = {
        id: rec.id,
        title: rec.title,
        context_id: rec.mount?.context_id ?? defaultCtx,
      };
      sessionsMap.set(rec.id, entry);
      sessionCreates.push({
        id: rec.id,
        title: rec.title,
        contextId: entry.context_id,
      });
      return reply(200, entry);
    }

    const sessionPrincipalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(path);
    if (sessionPrincipalMatch) {
      const sid = decodeURIComponent(sessionPrincipalMatch[1]!);
      const found = sessionsMap.get(sid);
      return reply(200, {
        principal_id: servicePrincipalId,
        session_id: sid,
        context_id: found?.context_id ?? defaultCtx,
        capabilities: ["session_turn_control", "session_schedules"],
      });
    }

    const sessionPolicyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(path);
    if (sessionPolicyMatch && method === "PATCH") {
      const sid = decodeURIComponent(sessionPolicyMatch[1]!);
      const patchBody = parsedBody as {
        permission_mode?: string;
        sandbox_mode?: string;
      };
      const existing = sessionsMap.get(sid) ?? {
        id: sid,
        title: "Morphz",
        context_id: defaultCtx,
      };
      const updated = {
        ...existing,
        ...(patchBody.permission_mode !== undefined
          ? { permission_mode: patchBody.permission_mode }
          : {}),
        ...(patchBody.sandbox_mode !== undefined
          ? { sandbox_mode: patchBody.sandbox_mode }
          : {}),
      };
      sessionsMap.set(sid, updated);
      return reply(200, updated);
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (sessionMatch) {
      const sid = decodeURIComponent(sessionMatch[1]!);
      if (method === "GET") {
        const found = sessionsMap.get(sid);
        if (!found) return reply(404, { error: "not_found" });
        return reply(200, found);
      }
      if (method === "PATCH") {
        const patchBody = parsedBody as { title?: string };
        const existing = sessionsMap.get(sid) ?? {
          id: sid,
          title: "Morphz",
          context_id: defaultCtx,
        };
        const updated = {
          ...existing,
          ...(patchBody.title ? { title: patchBody.title } : {}),
        };
        sessionsMap.set(sid, updated);
        if (patchBody.title) {
          sessionPatches.push({ id: sid, title: patchBody.title });
        }
        return reply(200, updated);
      }
    }

    if (
      (path === "/api/objectives/obj_1/pause" && method === "POST") ||
      (path === "/api/objectives/obj_1/resume" && method === "POST") ||
      (path === "/api/execution-jobs/job_1/cancel" && method === "POST") ||
      (path === "/api/admin/delegations/del_1/cancel" && method === "POST")
    ) {
      return reply(200, { ok: true });
    }

    return reply(404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const wss = new WebSocketServer({ noServer: true });
  const wsConnections = new Set<import("ws").WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      parsed.pathname === "/ws" &&
      req.headers.authorization === `Bearer ${operatorToken}`
    ) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsConnections.add(ws);
        ws.on("close", () => wsConnections.delete(ws));
        wss.emit("connection", ws, req);
      });
    } else {
      socket.destroy();
    }
  });
  return {
    url: `http://127.0.0.1:${port}`,
    gatewayToken,
    operatorToken,
    defaultCtx,
    requests,
    sessionsMap,
    sessionCreates,
    sessionPatches,
    scheduleMutations,
    wsConnections,
    broadcastWs: (msg: unknown) => {
      const payload = JSON.stringify(msg);
      for (const ws of wsConnections) {
        if (ws.readyState === ws.OPEN) ws.send(payload);
      }
    },
    close: async () => {
      for (const ws of wsConnections) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("Activity Monitor 按需读取有界端点、绝不请求 overview、过滤上下文 Token 并支持翻页与控制", async () => {
  const namespace = randomUUID();
  const mock = await startMonitorMockRuntime(namespace);
  const fixture = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });

  try {
    // 1. processes tab
    const procSnap = (await fixture.session().monitorRead({
      tab: "processes",
    })) as Extract<MonitorSnapshot, { tab: "processes" }>;
    assert.equal(procSnap.tab, "processes");
    assert.equal(procSnap.summary.openThreads, 2);
    assert.equal(procSnap.objectives.length, 1);
    assert.equal(procSnap.objectives[0]!.canPause, true);
    assert.equal(procSnap.jobs.length, 1);
    assert.equal(procSnap.jobs[0]!.canCancel, true);
    assert.equal(procSnap.delegations.length, 1);
    assert.equal(procSnap.delegations[0]!.canCancel, true);

    // 1b. cockpit tab (aggregates all 3 bounded endpoints without /overview)
    const cockpitSnap = (await fixture.session().monitorRead({
      tab: "cockpit",
    })) as Extract<MonitorSnapshot, { tab: "cockpit" }>;
    assert.equal(cockpitSnap.tab, "cockpit");
    assert.equal(cockpitSnap.processes.summary.openThreads, 2);
    assert.equal(cockpitSnap.context.contextVersion, 42);
    assert.equal(cockpitSnap.tokens.attempts.length, 1);

    // 2. context tab
    const ctxSnap = (await fixture.session().monitorRead({
      tab: "context",
    })) as Extract<MonitorSnapshot, { tab: "context" }>;
    assert.equal(ctxSnap.tab, "context");
    assert.equal(ctxSnap.contextVersion, 42);
    assert.equal(ctxSnap.pressure.estimatedTokens, 136195);
    assert.equal(ctxSnap.budget.effectiveHardLimit, 262144);
    assert.equal(ctxSnap.workingSet.fullSessionCount, 1);
    assert.equal(ctxSnap.workingSet.metadataOnlySessionCount, 1);
    assert.equal(ctxSnap.sessions[0]!.projection, "full");
    assert.equal(ctxSnap.sessions[1]!.projection, "metadata_only");

    // 3. tokens tab (context-filtered attempts + throughput)
    const tokSnap = (await fixture.session().monitorRead({
      tab: "tokens",
    })) as Extract<MonitorSnapshot, { tab: "tokens" }>;
    assert.equal(tokSnap.tab, "tokens");
    assert.equal(tokSnap.attempts.length, 1);
    assert.equal(tokSnap.attempts[0]!.eventId, "evt_new");
    assert.equal(tokSnap.totals.cacheHitRatio, 0.8);
    assert.equal(tokSnap.throughput.measuredTurns, 1);
    assert.equal(tokSnap.throughput.avgTokensPerSec, 100);
    assert.equal(tokSnap.throughput.medianStreamMs, 3000);

    // 4. tokens pagination with beforeSequence
    const page2 = (await fixture.session().monitorRead({
      tab: "tokens",
      beforeSequence: 200,
    })) as Extract<MonitorSnapshot, { tab: "tokens" }>;
    assert.equal(page2.tab, "tokens");
    assert.equal(page2.attempts.length, 1);
    assert.equal(page2.attempts[0]!.eventId, "evt_old");

    // Verify /overview was never requested
    assert.equal(
      mock.requests.some((r) => r.path.endsWith("/overview")),
      false,
    );

    // 5. control actions
    for (const [action, targetId] of [
      ["objective-pause", "obj_1"],
      ["objective-resume", "obj_1"],
      ["job-cancel", "job_1"],
      ["delegation-cancel", "del_1"],
    ] as const) {
      monitorControlRequestSchema.parse({ action, targetId });
      const receipt = (await fixture.session().monitorControl({
        action,
        targetId,
      })) as MonitorControlReceipt;
      assert.equal(receipt.ok, true);
      assert.equal(receipt.action, action);
      assert.equal(receipt.targetId, targetId);
    }

    // 6. Non-local-owner access is rejected with forbidden
    const otherUser: AccessContext = {
      principalId: "team-member-2",
      actantId: "human-2",
    };
    await assert.rejects(
      () => fixture.session(otherUser).monitorRead({ tab: "processes" }),
      { code: "forbidden" },
    );
    await assert.rejects(
      () =>
        fixture
          .session(otherUser)
          .monitorControl({ action: "job-cancel", targetId: "job_1" }),
      { code: "forbidden" },
    );

    // 7. observeMonitorEvents streams sanitized per-thread deltas over WS and cleans up on dispose
    const events: MonitorLiveEvent[] = [];
    let closedCount = 0;
    const ac = new AbortController();
    assert.throws(
      () =>
        fixture
          .session(otherUser)
          .observeMonitorEvents({ kind: "monitor" }, () => {}, () => {}, ac.signal),
      { code: "forbidden" },
    );
    const dispose = fixture.session().observeMonitorEvents(
      { kind: "monitor" },
      (ev) => events.push(monitorLiveEventSchema.parse(ev)),
      () => {
        closedCount++;
      },
      ac.signal,
    );
    const deadline = Date.now() + 3000;
    while (
      (!events.some((e) => e.type === "connected") || mock.wsConnections.size === 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(events[0]?.type, "connected");
    assert.equal(mock.wsConnections.size, 1);

    mock.broadcastWs({
      id: "ws-1",
      sequence: 1,
      topic: "runtime/model_stream",
      timestamp: "2026-12-12T09:00:00.000Z",
      payload: {
        context_id: mock.defaultCtx,
        session_id: "sess_1",
        thread_id: "thread_1",
        attempt_id: "att_live_1",
        stream: { kind: "reasoning_summary_delta", text: "SECRET_PROMPT_TEXT_NEVER_LEAK" },
      },
    });
    mock.broadcastWs({
      id: "ws-2",
      sequence: 2,
      topic: "runtime/model_stream",
      timestamp: "2026-12-12T09:00:00.200Z",
      payload: {
        context_id: mock.defaultCtx,
        session_id: "sess_1",
        thread_id: "thread_1",
        attempt_id: "att_live_1",
        stream: { kind: "text_delta", text: "Hello world output chunk" },
      },
    });
    mock.broadcastWs({
      id: "ws-3",
      sequence: 3,
      topic: "runtime/model_stream",
      timestamp: "2026-12-12T09:00:00.300Z",
      payload: {
        context_id: mock.defaultCtx,
        session_id: "sess_1",
        thread_id: "thread_1",
        attempt_id: "att_live_1",
        stream: { kind: "tool_call_started", index: 0, id: "call_1", name: "read_file" },
      },
    });
    mock.broadcastWs({
      id: "ws-4",
      sequence: 4,
      topic: "runtime/model_stream",
      timestamp: "2026-12-12T09:00:00.500Z",
      payload: {
        context_id: mock.defaultCtx,
        session_id: "sess_1",
        thread_id: "thread_1",
        attempt_id: "att_live_1",
        stream: {
          kind: "usage",
          usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 18, reasoning_tokens: 6 },
        },
      },
    });
    mock.broadcastWs({
      id: "ws-5",
      sequence: 5,
      topic: "runtime/model_stream",
      timestamp: "2026-12-12T09:00:00.600Z",
      payload: {
        context_id: mock.defaultCtx,
        session_id: "sess_1",
        thread_id: "thread_1",
        attempt_id: "att_live_1",
        stream: { kind: "completed" },
      },
    });

    const waitEv = Date.now() + 3000;
    while (
      !events.some((e) => e.type === "stream-delta" && e.kind === "completed") &&
      Date.now() < waitEv
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes("SECRET_PROMPT_TEXT_NEVER_LEAK"), false);
    assert.equal(serialized.includes("Hello world output chunk"), false);
    assert.ok(events.some((e) => e.type === "stream-delta" && e.kind === "reasoning" && e.estimatedTokens > 0));
    assert.ok(events.some((e) => e.type === "stream-delta" && e.kind === "text" && e.estimatedTokens > 0));
    assert.ok(events.some((e) => e.type === "stream-delta" && e.kind === "tool" && e.toolName === "read_file"));
    assert.ok(events.some((e) => e.type === "stream-delta" && e.kind === "usage" && e.exactOutputTokens === 18));

    dispose();
    const waitClose = Date.now() + 2000;
    while (mock.wsConnections.size > 0 && Date.now() < waitClose) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(mock.wsConnections.size, 0);
    assert.equal(closedCount, 1);
  } finally {
    await fixture.close();
    await mock.close();
  }
});

test("monitor-live-state 并发计算单线程实时速率、示波器序列及统一进程表排序", () => {
  const t0 = Date.parse("2026-12-12T09:00:00.000Z");
  let map = new Map<string, LiveThreadTelemetry>();

  const r1 = applyLiveMonitorEvent(
    map,
    {
      type: "stream-delta",
      contextId: "ctx",
      sessionId: "sess_1",
      threadId: "thread_a",
      activationId: null,
      rootTurnId: null,
      attemptId: "att_a",
      kind: "text",
      estimatedTokens: 30,
      phase: "streaming_text",
      at: new Date(t0).toISOString(),
    },
    t0,
  );
  map = r1.threads;
  const r2 = applyLiveMonitorEvent(
    map,
    {
      type: "stream-delta",
      contextId: "ctx",
      sessionId: "sess_1",
      threadId: "thread_a",
      activationId: null,
      rootTurnId: null,
      attemptId: "att_a",
      kind: "text",
      estimatedTokens: 30,
      phase: "streaming_text",
      at: new Date(t0 + 1000).toISOString(),
    },
    t0 + 1000,
  );
  map = r2.threads;
  const r3 = applyLiveMonitorEvent(
    map,
    {
      type: "stream-delta",
      contextId: "ctx",
      sessionId: "sess_2",
      threadId: "thread_b",
      activationId: null,
      rootTurnId: null,
      attemptId: "att_b",
      kind: "reasoning",
      estimatedTokens: 20,
      phase: "reasoning",
      at: new Date(t0 + 1000).toISOString(),
    },
    t0 + 1000,
  );
  map = r3.threads;

  assert.equal(computeLiveRate(map.get("thread_a")!.samples, t0 + 1000), 60);
  assert.equal(computeLiveRate(map.get("thread_b")!.samples, t0 + 1000), 50);

  const buckets = new Map<number, { output: number; reasoning: number; tool: number }>();
  if (r2.scopeBucketsDelta) {
    buckets.set(r2.scopeBucketsDelta.sec, {
      output: r2.scopeBucketsDelta.output,
      reasoning: r2.scopeBucketsDelta.reasoning,
      tool: r2.scopeBucketsDelta.tool,
    });
  }
  const series = buildOscilloscopeSeries(buckets, [], t0 + 1000);
  assert.equal(series.length, 60);
  assert.equal(series.at(-1)!.outputTps, 30);

  const rows = buildUnifiedProcessRows(null, map, t0 + 1000);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.id, "live:thread_a");
  assert.equal(rows[0]!.phaseLabel, "输出中");
  assert.equal(rows[1]!.id, "live:thread_b");
  assert.equal(rows[1]!.phaseLabel, "推理中");
});

test("纯观测内置应用不附带到新消息，且后端兼容旧失败草稿重试并守卫全部内置应用契约", async () => {
  const builtinApps = [
    objectsApplication,
    browserApplication,
    writingApplication,
    terminalApplication,
    readerApplication,
    scriptStudioApplication,
    monitorApplication,
  ];
  for (const app of builtinApps) {
    const ref = inputApplicationReference(
      {
        applicationId: app.id,
        applicationVersion: app.version,
        state: app.id === "morphz.terminal" ? { terminalId: "term-1" } : {},
      },
      false,
    );
    if (app.permissions.includes("input.compose")) {
      assert.ok(ref, `${app.id} 带 input.compose 权限时应附带应用引用`);
    } else {
      assert.equal(
        ref,
        undefined,
        `${app.id} 不带 input.compose 权限时绝不能附带进 record-input`,
      );
    }
  }

  const f = await platformRuntimeHostFixture();
  try {
    // 1. 兼容之前打开活动监视器时产生的失败草稿重试（携带 morphz.monitor@1.0.0）
    const receipt = await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "重试打开活动监视器时的失败消息",
        targetActantId: "morphz-agent",
        application: {
          id: monitorApplication.id,
          version: monitorApplication.version,
        },
      },
    });
    assert.ok(receipt.entityId);

    // 2. 不存在的版本仍必须被拦截
    await assert.rejects(
      () =>
        f.session().platformMessage({
          commandId: randomUUID(),
          operation: {
            type: "record-input",
            projectId: f.projectId,
            artifactId: null,
            artifactRevision: null,
            selection: "",
            body: "无效版本测试",
            targetActantId: "morphz-agent",
            application: {
              id: monitorApplication.id,
              version: "9.9.9",
            },
          },
        }),
      /当前应用版本不可用/,
    );
  } finally {
    await f.close();
  }
});

test("Runtime 会话创建携带真实名称、改名同步 PATCH、监视器自愈旧 Morphz 标题并精准识别与清除已失效定时计划", async () => {
  // 1. 验证 formatRuntimeSessionTitle 统一命名规则
  assert.equal(
    formatRuntimeSessionTitle({ channel: "wechat", channelDisplayName: "思勤" }),
    "微信 · 思勤",
  );
  assert.equal(
    formatRuntimeSessionTitle({ channel: "dingtalk", channelDisplayName: "钉钉" }),
    "钉钉",
  );
  assert.equal(
    formatRuntimeSessionTitle({
      projectKind: "dialogue",
      conversationKind: "default",
      conversationTitle: "默认对话",
    }),
    "主对话",
  );
  assert.equal(
    formatRuntimeSessionTitle({
      projectKind: "project",
      projectTitle: "产品项目",
      conversationKind: "named",
      conversationTitle: "话题",
    }),
    "产品项目 · 话题",
  );
  assert.equal(
    formatRuntimeSessionTitle({
      channel: "wecom",
      channelDisplayName: "企业微信",
      archived: true,
    }),
    "企业微信（已归档）",
  );

  const namespace = randomUUID();
  const mountedEntries: Array<{
    id: string;
    title: string;
    projection?: string;
  }> = [];
  const mock = await startMonitorMockRuntime(namespace, {
    extraRejectedSchedule: true,
    mountedSessionEntries: mountedEntries,
  });
  const fixture = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });

  try {
    // 2. 真实建立 Runtime 会话时不得再硬编码 "Morphz"（通过 PlatformStore.resolveSessionDisplayTitles 解析真实名称）
    const sessionId = await fixture.runtime.preparePlatformTaskSession(
      fixture.projectId,
    );
    assert.equal(mock.sessionCreates.length, 1);
    assert.equal(mock.sessionCreates[0]!.id, sessionId);
    assert.equal(mock.sessionCreates[0]!.title, "Runtime 协议验收");

    // 3. 项目重命名后自动向 Runtime 发送 PATCH /api/sessions/:id 更新会话标题
    await fixture.session().renamePlatformProject({
      commandId: randomUUID(),
      projectId: fixture.projectId,
      expectedRevision: 1,
      title: "改名后的项目",
    });
    assert.ok(
      mock.sessionPatches.some(
        (p) => p.id === sessionId && p.title === "改名后的项目",
      ),
      "重命名项目后应自动 PATCH Runtime 会话标题",
    );

    // 4. 模拟历史遗留 "Morphz" 标题（清空进程内去重缓存并退回 mock 标题），打开监视器读取时自动自愈且仅 PATCH 一次
    await fixture.reopen(true);
    mock.sessionsMap.get(sessionId)!.title = "Morphz";
    mountedEntries.push({
      id: sessionId,
      title: "Morphz",
      projection: "full",
    });
    const patchCountBeforeHeal = mock.sessionPatches.length;

    const ctxSnap1 = (await fixture.session().monitorRead({
      tab: "context",
    })) as Extract<MonitorSnapshot, { tab: "context" }>;
    assert.equal(ctxSnap1.sessions.length, 1);
    assert.equal(ctxSnap1.sessions[0]!.title, "改名后的项目");
    assert.equal(mock.sessionPatches.length, patchCountBeforeHeal + 1);
    assert.deepEqual(mock.sessionPatches.at(-1), {
      id: sessionId,
      title: "改名后的项目",
    });

    // 再次读取不得重复 PATCH
    const ctxSnap2 = (await fixture.session().monitorRead({
      tab: "context",
    })) as Extract<MonitorSnapshot, { tab: "context" }>;
    assert.equal(ctxSnap2.sessions[0]!.title, "改名后的项目");
    assert.equal(mock.sessionPatches.length, patchCountBeforeHeal + 1);

    // 5. 识别 runtime/schedule_rejected 历史失效定时计划、扣减活跃计划数，并支持 schedule-cancel 一键清除
    const cockpitSnap = (await fixture.session().monitorRead({
      tab: "cockpit",
    })) as Extract<MonitorSnapshot, { tab: "cockpit" }>;
    assert.equal(cockpitSnap.processes.summary.activeSchedules, 1);
    assert.equal(cockpitSnap.processes.summary.rejectedSchedules, 1);
    const rejectedSched = cockpitSnap.processes.schedules.find(
      (s) => s.id === "sched_rejected_1",
    );
    assert.ok(rejectedSched);
    assert.equal(rejectedSched.effectiveStatus, "rejected");
    assert.equal(rejectedSched.rejectionReason, "target_thread_terminal");
    assert.equal(rejectedSched.canCancel, true);

    const allRows = buildUnifiedProcessRows(
      cockpitSnap,
      new Map(),
      Date.parse("2026-12-12T08:01:00Z"),
      false,
    );
    const rejectedRow = allRows.find((r) => r.id === "sched:sched_rejected_1");
    assert.ok(rejectedRow);
    assert.equal(rejectedRow.tier, 3);
    assert.equal(rejectedRow.phaseLabel, "已失效");
    assert.equal(rejectedRow.phaseTone, "idle");
    assert.equal(rejectedRow.subtitle, "原线程已结束 · 不会再调度");
    assert.deepEqual(rejectedRow.controlAction, {
      action: "schedule-cancel",
      targetId: "sched_rejected_1",
      expectedRevision: 3,
      label: "清除",
    });

    const activeRows = buildUnifiedProcessRows(
      cockpitSnap,
      new Map(),
      Date.parse("2026-12-12T08:01:00Z"),
      true,
    );
    assert.equal(
      activeRows.some((r) => r.id === "sched:sched_rejected_1"),
      false,
    );

    const cancelReceipt = await fixture.session().monitorControl({
      action: "schedule-cancel",
      targetId: "sched_rejected_1",
      expectedRevision: 3,
    });
    assert.equal(cancelReceipt.ok, true);
    assert.deepEqual(mock.scheduleMutations, [
      {
        id: "sched_rejected_1",
        body: { action: "cancel", expected_revision: 3 },
      },
    ]);
  } finally {
    await fixture.close();
    await mock.close();
  }
});
