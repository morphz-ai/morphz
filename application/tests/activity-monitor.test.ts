import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import { WebSocketServer } from "ws";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import {
  formatMonitorInvariantViolation,
  monitorControlRequestSchema,
  monitorLiveEventSchema,
  monitorReadRequestSchema,
  summarizeMonitorAttempts,
  type MonitorControlReceipt,
  type MonitorLiveEvent,
  type MonitorSnapshot,
} from "../packages/core/src/monitor.js";
import {
  applyLiveMonitorEvent,
  buildOscilloscopeSeries,
  buildUnifiedProcessRows,
  computeLiveRate,
  formatThreadKindLabel,
  mergeLiveUsage,
  phasePresentation,
  type LiveThreadTelemetry,
} from "../apps/web/src/features/monitor/monitor-live-state.js";
const monitorStyles = registerHooks({
  load(url, context, next) {
    return url.endsWith(".css")
      ? { format: "module", source: "export {};", shortCircuit: true }
      : next(url, context);
  },
});
const { contextGauge } =
  await import("../apps/web/src/features/monitor/ActivityMonitor.js").finally(
    () => monitorStyles.deregister(),
  );
import { type AccessContext } from "../packages/core/src/model.js";
import { deriveRuntimePrincipalId } from "../packages/application/src/runtime-principal.js";
import { formatRuntimeSessionTitle } from "../packages/platform/src/store.js";
import {
  browserApplication,
  cognitionApplication,
  collaboratorsApplication,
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
    noteEvents?: Map<string, unknown>;
    extraRejectedSchedule?: boolean;
    invariantViolations?: unknown[];
    mountedSessionEntries?: Array<{
      id: string;
      title: string;
      projection?: string;
    }>;
    customSchedulerPatch?: Record<string, unknown>;
    customActivationsPayload?: unknown;
    customJobsPayload?: unknown;
    customDelegationsPayload?: unknown;
    tokenBudgetBySession?: Record<string, { model: string; provider?: string }>;
    defaultTokenBudget?: { model: string; provider?: string };
    workingSetPressurePatch?: Record<string, unknown>;
    attemptStateEvents?: Array<Record<string, unknown>>;
    modelUsageRecordsForSession?: Array<Record<string, unknown>>;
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

    if (options.noteEvents && path.startsWith('/api/sessions/note-session/events/')) {
      if (method !== 'GET' || req.headers.authorization !== `Bearer ${gatewayToken}`) return reply(403, {});
      const item = options.noteEvents.get(path.split('/').at(-1)!);
      return item ? reply(200, item) : reply(404, {});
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
        invariant_violations: options.invariantViolations ?? [],
        has_more_threads: false,
        has_more_objectives: false,
        has_more_schedules: false,
        has_more_approvals: false,
        ...(options.customSchedulerPatch ?? {}),
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/activations`) {
      if (options.customActivationsPayload !== undefined) {
        return reply(200, options.customActivationsPayload);
      }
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
      if (options.customJobsPayload !== undefined) {
        return reply(200, options.customJobsPayload);
      }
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
      if (options.customDelegationsPayload !== undefined) {
        return reply(200, options.customDelegationsPayload);
      }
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
      const requestedSid = parsed.searchParams.get("session_id");
      const override = requestedSid
        ? (options.tokenBudgetBySession?.[requestedSid] ?? options.tokenBudgetBySession?.["*"])
        : undefined;
      return reply(200, {
        context_id: defaultCtx,
        effective_hard_token_limit: 262144,
        soft_token_limit: 196608,
        critical_token_limit: 235929,
        maintenance_reserve_tokens: 16384,
        provider: override?.provider ?? options.defaultTokenBudget?.provider ?? "development",
        model: override?.model ?? options.defaultTokenBudget?.model ?? "gpt-6.2-sol",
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
          ...(options.workingSetPressurePatch ?? {}),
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

    if (
      path === `/api/admin/contexts/${defaultCtx}/model-usage` &&
      parsed.searchParams.has("session_id") &&
      options.modelUsageRecordsForSession !== undefined
    ) {
      return reply(200, {
        next_before_sequence: null,
        records: options.modelUsageRecordsForSession,
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/model-usage` &&
        !parsed.searchParams.has("before_sequence")) {
      return reply(200, { next_before_sequence: 200, records: [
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
      ] });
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

    if (path === "/api/admin/contexts/" + defaultCtx + "/threads/thread_1/cache-usage") {
      return reply(200, {
        attempts: 40, input_tokens: 40000, reported_attempts: 40,
        reported_input_tokens: 40000, hit_attempts: 20, hit_input_tokens: 20000,
        cached_input_tokens: 18000,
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
      parsed.searchParams.get("topic") === "runtime/model_attempt_state"
    ) {
      return reply(200, {
        context_id: defaultCtx,
        events: options.attemptStateEvents ?? [],
        scanned_count: (options.attemptStateEvents ?? []).length,
        scan_exhaustive: true,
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

test('右栏请求注解只读取同次公开操作，续接副本不算重复，缺失及跨域记录不回显', async () => {
  const namespace = randomUUID();
  const noteEvents = new Map<string, unknown>();
  const mock = await startMonitorMockRuntime(namespace, { noteEvents });
  const fixture = await platformRuntimeHostFixture({
    url: mock.url, token: mock.gatewayToken, operatorToken: mock.operatorToken,
    identityMode: 'trusted_gateway', namespace,
  });
  try {
    const request = { tab: 'request-note', sessionId: 'note-session', usageEventId: 'model_usage_a' };
    const shared = { session_id: request.sessionId, context_id: mock.defaultCtx, thread_id: 't', thread_generation: 1 };
    const common = { timestamp: '2026-12-15T04:00:00Z', sequence: 1 };
    const usage = { ...shared, attempt_id: 'a', context_shadow: { view: { new_seed: true, delta_reason: 'retired' } } };
    noteEvents.set(request.usageEventId, { event: { ...common, type: 'runtime_control', topic: 'runtime/model_usage', id: request.usageEventId, payload: usage } });
    const scope = { execution_id: 't', generation: 1 };
    const record = { protocol: 'on', effective: true, scope, source: { event_id: 'call_a', attempt_id: 'a' }, kind: 'intent', call_id: 'c', value: '检查缓存' };
    const payload = { ...shared, model_attempt_id: 'a', model_output_visibility: 'public', response_annotations: 'on',
      tool_calls: [{ id: 'c', function: { name: 'read', arguments: 'private' } }],
      continuation_tool_calls: [{ id: 'c', function: { name: 'read', arguments: '{}' } }],
      response_annotation_bundle: { protocol: 'on', scope, records: [record] } };
    const call = { ...common, sequence: 2, type: 'agent_call', topic: 'chat/assistant_call', id: 'call_a', payload };
    noteEvents.set(call.id, { event: call });
    const read = () => fixture.session().monitorRead(request) as Promise<Extract<MonitorSnapshot, { tab: 'request-note' }>>;
    const first = mock.requests.length;
    assert.deepEqual(await read(), { ...request, contextId: mock.defaultCtx, annotation: '检查缓存', transport: '新建基线 · 记录已退役' });
    assert.deepEqual(mock.requests.slice(first).map(r => `${r.method} ${r.path}`), [
      'GET /api/sessions/note-session/events/model_usage_a', 'GET /api/sessions/note-session/events/call_a',
    ]);
    for (const override of [{ model_output_visibility: 'internal' }, { context_id: 'elsewhere' }, { thread_generation: 2 }, { model_attempt_id: 'b' }]) {
      noteEvents.set(call.id, { event: { ...call, payload: { ...payload, ...override } } });
      assert.equal((await read()).annotation, null);
    }
    noteEvents.set(call.id, { event: call, input_event: { ...common, id: 'infer', topic: 'chat/infer_request', payload: {} } });
    assert.equal((await read()).annotation, null);
    noteEvents.set(call.id, { event: call });
    record.source.attempt_id = 'b';
    assert.equal((await read()).annotation, null);
    record.source.attempt_id = 'a';
    record.kind = 'execution.progress';
    assert.equal((await read()).annotation, '检查缓存');
    noteEvents.delete(call.id);
    assert.equal((await read()).annotation, null);
    usage.session_id = 'elsewhere';
    const before = mock.requests.length;
    assert.equal((await read()).transport, null);
    assert.equal(mock.requests.length - before, 1);
    for (const bad of [{ sessionId: '..' }, { usageEventId: 'call_a' }, { limit: 25 }, { tab: 'tokens' }]) {
      assert.equal(monitorReadRequestSchema.safeParse({ ...request, ...bad }).success, false);
    }
  } finally {
    await fixture.close();
    await mock.close();
  }
});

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
    const first = cockpitSnap.tokens.attempts[0]!;
    const twoRows = { ...cockpitSnap, tokens: { ...cockpitSnap.tokens, windowLimit: 2 } };
    const newest = {
      ...first, eventId: "evt_202", sequence: 202, model: "another-model",
      cachedInputTokens: 0, uncachedInputTokens: 1000,
    };
    const withLive = mergeLiveUsage(twoRows, newest);
    assert.equal(mergeLiveUsage(withLive, newest), withLive);
    assert.equal(withLive.tokens.totals.totalTokens, 2600);
    assert.equal(withLive.tokens.totals.cacheHitRatio, 0.4);
    assert.equal(withLive.tokens.totals.cacheReuseRatio, 0.8);
    assert.equal(withLive.tokens.totals.hitAttempts, 1);
    assert.equal(withLive.tokens.totals.reportedAttempts, 2);
    const unknown = { ...first, eventId: "missing", sequence: 205, cachedInputTokens: null };
    const roll = mergeLiveUsage(withLive, unknown);
    assert.equal(roll.tokens.totals.reportedAttempts, 1);
    assert.equal(roll.tokens.totals.cacheHitRatio, 0);
    assert.equal(roll.tokens.totals.cacheReuseRatio, null);
    assert.equal(roll.tokens.totals.inputTokens, 2000);
    assert.equal(roll.tokens.totals.totalTokens, 2600);
    const { totals } = summarizeMonitorAttempts([
      first,
      { ...first, inputTokens: 100, cachedInputTokens: 25 },
      { ...first, inputTokens: 400, cachedInputTokens: 0 },
      unknown,
    ]);
    assert.equal(totals.cachedInputTokens, 825);
    assert.equal(totals.hitInputTokens, 1100);
    assert.equal(totals.cacheReuseRatio, 0.75);
    assert.equal(totals.reportedInputTokens, 1500);
    assert.equal(totals.cacheHitRatio, 0.55);
    assert.equal(totals.inputTokens, 2500);
    assert.equal(totals.hitAttempts, 2);
    assert.equal(totals.reportedAttempts, 3);
    const empty = summarizeMonitorAttempts([
      unknown, { ...first, inputTokens: 0, cachedInputTokens: 0 },
      { ...first, inputTokens: 10, cachedInputTokens: 11 },
    ]).totals;
    assert.equal(empty.cacheReuseRatio, null);
    assert.equal(empty.cacheHitRatio, null);
    assert.equal(withLive.tokens.byModel.length, 2);
    const outOfOrder = mergeLiveUsage(withLive, { ...first, eventId: "evt_201", sequence: 201 });
    assert.deepEqual(outOfOrder.tokens.attempts.map((a) => a.sequence), [202, 201]);
    assert.equal(outOfOrder.tokens.nextBeforeSequence, 201);
    assert.equal(outOfOrder.tokens.totals.totalTokens, 2600);
    assert.equal(mergeLiveUsage(outOfOrder, first), outOfOrder);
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
    assert.equal(tokSnap.nextBeforeSequence, 200);
    assert.equal(tokSnap.hasMore, true);
    assert.equal(mock.requests.some((r) => r.path === "/api/admin/providers/attempts"), false);
    assert.equal(
      mock.requests.filter((r) => r.path.endsWith("/model-usage")).length,
      2,
    );
    assert.equal(tokSnap.totals.cacheHitRatio, 0.8);
    assert.equal(tokSnap.throughput.measuredTurns, 1);
    assert.equal(tokSnap.throughput.avgTokensPerSec, 100);
    assert.equal(tokSnap.throughput.medianStreamMs, 3000);

    assert.equal(mock.requests.filter((r) => r.path.endsWith("/cache-usage")).length, 0);
    for (const threadId of [".", "..", "../other"]) {
      assert.throws(() => monitorReadRequestSchema.parse({ tab: "thread-cache", threadId }));
    }
    assert.throws(() => monitorReadRequestSchema.parse({ tab: "thread-cache" }));
    const thread = await fixture.session().monitorRead({
      tab: "thread-cache", threadId: "thread_1",
    });
    assert.equal(thread.tab, "thread-cache");
    assert.equal(thread.totals.attempts, 40);
    assert.equal(thread.totals.cacheReuseRatio, 0.9);
    assert.equal(thread.totals.cacheHitRatio, 0.45);
    assert.equal(mock.requests.filter((r) => r.path.endsWith("/cache-usage")).length, 1);

    // 4. tokens pagination with beforeSequence
    const page2 = (await fixture.session().monitorRead({
      tab: "tokens",
      beforeSequence: tokSnap.nextBeforeSequence,
    })) as Extract<MonitorSnapshot, { tab: "tokens" }>;
    assert.equal(page2.tab, "tokens");
    assert.equal(page2.attempts.length, 1);
    assert.equal(page2.attempts[0]!.eventId, "evt_old");
    assert.equal(page2.attempts[0]!.cachedInputTokens, null);
    assert.equal(page2.totals.reportedAttempts, 0);
    assert.equal(page2.totals.cacheHitRatio, null);
    assert.equal(page2.nextBeforeSequence, null);
    assert.equal(page2.hasMore, false);
    assert.equal(mock.requests.filter((r) => r.path.endsWith("/model-usage")).length, 3);
    assert.equal(mock.requests.filter((r) => r.path.endsWith("/observability/turns")).length, 2);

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

test("监视器按原始秒采样工具输出；校验后的 5843 字符整包和无采样的旧版流不产生 1672 虚峰", async () => {
  const namespace = randomUUID();
  const mock = await startMonitorMockRuntime(namespace);
  const fixture = await platformRuntimeHostFixture({
    url: mock.url, token: mock.gatewayToken, operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway", namespace,
  });
  const events: MonitorLiveEvent[] = [];
  const ac = new AbortController();
  try {
    fixture.session().observeMonitorEvents(
      { kind: "monitor" }, (ev) => events.push(monitorLiveEventSchema.parse(ev)), () => {}, ac.signal,
    );
    const until = async (ready: () => boolean) => {
      const deadline = Date.now() + 3000;
      while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(ready());
    };
    await until(() => events.some(e => e.type === "connected") && mock.wsConnections.size > 0);
    const t0 = Date.parse("2026-12-16T01:17:04.000+08:00");
    let seq = 0;
    function send(ms: number, stream: object, attempt = "a", context = mock.defaultCtx) {
      mock.broadcastWs({
        id: `sample-${++seq}`, sequence: seq, timestamp: new Date(t0 + ms).toISOString(),
        topic: "runtime/model_stream", payload: {
          context_id: context, session_id: "s", thread_id: `thread-${attempt}`, attempt_id: attempt, stream,
        },
      });
    }
    const args = "密".repeat(82) + "x".repeat(5761);
    send(0, { kind: "tool_call_started", index: 0, id: "call", name: "write" });
    // All frames arrive in one burst. Both adjacent seconds and parallel attempts must survive batching.
    for (let i = 0; i < 35; i++) {
      send(34_900, { kind: "tool_argument_sample", sampled_at_ms: t0 + i * 1000 + 900, estimated_tokens: i < 34 ? 48 : 40 });
    }
    send(34_910, { kind: "tool_argument_sample", sampled_at_ms: t0 + 34_910, estimated_tokens: 8 }, "b");
    send(34_920, { kind: "tool_argument_sample", sampled_at_ms: t0 + 34_920, estimated_tokens: 999 }, "x", "another-context");
    send(34_930, { kind: "tool_argument_sample", sampled_at_ms: t0 + 34_930, estimated_tokens: -1 });
    send(34_930, { kind: "tool_argument_sample", estimated_tokens: 1672 });
    send(34_930, { kind: "tool_argument_sample", sampled_at_ms: 9e15, estimated_tokens: 1672 });
    send(34_940, { kind: "tool_arguments_delta", index: 0, delta: args });
    send(34_950, { kind: "tool_arguments_delta", index: 1, delta: args }, "legacy");
    send(34_960, { kind: "usage", usage: { output_tokens: 2067, reasoning_tokens: 256 } });
    for (const a of ["a", "b", "legacy"]) send(35_000, { kind: "completed" }, a);
    await until(() => events.filter(e => e.type === "stream-delta" && e.kind === "completed").length === 3);
    let threads = new Map<string, LiveThreadTelemetry>();
    const buckets = new Map<number, { output: number; reasoning: number; tool: number }>();
    for (const event of events) {
      const applied = applyLiveMonitorEvent(threads, event, t0 + 36_000);
      threads = applied.threads;
      const d = applied.scopeBucketsDelta;
      if (d) buckets.set(d.sec, { output: 0, reasoning: 0, tool: (buckets.get(d.sec)?.tool ?? 0) + d.tool });
    }
    const series = buildOscilloscopeSeries(buckets, [], t0 + 36_000);
    assert.equal(threads.get("thread-legacy")?.estimatedOutputTokens, 0);
    assert.equal(threads.get("thread-a")?.exactOutputTokens, 2067);
    assert.equal(threads.get("thread-a")?.estimatedOutputTokens, 1672);
    assert.equal(threads.get("thread-b")?.estimatedOutputTokens, 8);
    assert.equal(threads.has("thread-x"), false);
    assert.deepEqual(series.slice(-37).map(s => s.totalTps), [...Array(35).fill(48), 0, 0]);
    assert.equal(JSON.stringify(events).includes("密"), false);
  } finally {
    ac.abort();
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

  // 历史回填：整次输出 3460 token（含 2000 reasoning），持续 40 秒，示波器必须按实际耗时换算成约 86.5 tok/s 并平摊到持续秒区间，而非在单秒显示 3460/s
  const endMs = t0 + 50_000;
  const isoEnd = new Date(endMs).toISOString();
  const attempt = {
    eventId: "att_hist_1",
    sequence: 1,
    timestamp: isoEnd,
    sessionId: "sess_hist",
    threadId: "thread_hist",
    activationId: null,
    objectiveId: null,
    model: "gpt-6.3-astra",
    providerInstanceId: null,
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cachedInputTokens: 800,
    cacheWriteInputTokens: 0,
    outputTokens: 3460,
    reasoningTokens: 2000,
    totalTokens: 4460,
    costUsd: null,
  };
  const recentTurn = {
    rootTurnId: "turn_hist_1",
    sessionId: "sess_hist",
    status: "completed",
    startedAt: new Date(endMs - 40_000).toISOString(),
    updatedAt: isoEnd,
    admissionMs: null,
    requestMs: 41_000,
    streamMs: 40_000,
    stagesCount: 2,
  };
  const spreadSeries = buildOscilloscopeSeries(new Map(), [attempt], endMs, [recentTurn]);
  const peakSpread = Math.max(...spreadSeries.map((b) => b.totalTps));
  assert.equal(peakSpread, 86.5);
  const nonZeroBuckets = spreadSeries.filter((b) => b.totalTps > 0);
  assert.equal(nonZeroBuckets.length, 40);
  assert.equal(nonZeroBuckets[0]!.reasoningTps, 50);
  assert.equal(nonZeroBuckets[0]!.outputTps, 36.5);

  // 若历史 attempt 无匹配 recentTurns 耗时记录，不得伪造成单秒 3460/s 峰值
  const noTimingSeries = buildOscilloscopeSeries(new Map(), [attempt], endMs, []);
  assert.equal(Math.max(...noTimingSeries.map((b) => b.totalTps)), 0);

  const rows = buildUnifiedProcessRows(null, map, t0 + 1000);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.id, "live:thread_a");
  assert.equal(rows[0]!.phaseLabel, "输出中");
  assert.equal(rows[1]!.id, "live:thread_b");
  assert.equal(rows[1]!.phaseLabel, "推理中");
  assert.equal(rows[1]!.totalTokens, 20);
  const exact = new Map(map);
  exact.set("thread_b", { ...map.get("thread_b")!, exactOutputTokens: 25, exactReasoningTokens: 20 });
  assert.equal(buildUnifiedProcessRows(null, exact, t0 + 1000)[1]!.totalTokens, 25);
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
    cognitionApplication,
    collaboratorsApplication,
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

test("RuntimeBridge 在 trusted_gateway 模式下使用 operatorToken 建立 /ws?changes_only=true 全量订阅", async () => {
  const namespace = randomUUID();
  const gatewayToken = "gw-" + randomUUID();
  const operatorToken = "op-" + randomUUID();
  const changesOnlyUpgrades: Array<{
    authorization?: string;
    principal?: string;
  }> = [];
  let wsRejections = 0;
  let adminStatusCalls = 0;
  const sessions = new Map<string, { id: string; context_id: string }>();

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
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (path === "/api/admin/status") {
      if (req.headers.authorization !== `Bearer ${operatorToken}`) {
        return reply(401, { error: "unauthorized" });
      }
      adminStatusCalls++;
      return reply(200, { model: "gpt-6.2-sol" });
    }
    if (path === "/api/session-io/capabilities") {
      return reply(200, {
        enabled: true,
        directed_input: false,
        client_metadata: true,
        lanes: false,
        browser_edge: false,
        formats: [],
      });
    }
    if (path === "/api/sessions" && method === "POST") {
      const rec = parsedBody as {
        id: string;
        mount?: { context_id?: string };
        initial_evaluation?: { model_alias?: string | null; reasoning_effort?: string | null };
      };
      const ctxId = rec.mount?.context_id ?? `mw-context-${namespace}`;
      const entry = {
        id: rec.id,
        context_id: ctxId,
        permission_mode: "auto_review",
        sandbox_mode: "workspace-write",
        model_alias: rec.initial_evaluation?.model_alias ?? null,
        reasoning_effort: rec.initial_evaluation?.reasoning_effort ?? null,
      };
      sessions.set(rec.id, entry);
      return reply(200, entry);
    }
    const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(path);
    if (policyMatch && method === "PATCH") {
      const sid = decodeURIComponent(policyMatch[1]!);
      const body = parsedBody as Record<string, unknown>;
      const existing = sessions.get(sid) ?? {
        id: sid,
        context_id: `mw-context-${namespace}`,
        permission_mode: "auto_review",
        sandbox_mode: "workspace-write",
      };
      const updated = { ...existing, ...body };
      sessions.set(sid, updated);
      return reply(200, updated);
    }
    const principalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(path);
    if (principalMatch) {
      return reply(200, {
        principal_id: deriveRuntimePrincipalId(namespace, "morphz-service"),
        session_id: decodeURIComponent(principalMatch[1]!),
        context_id: `mw-context-${namespace}`,
        capabilities: ["session_turn_control", "session_schedules"],
      });
    }
    const contextThreadsMatch = /^\/api\/admin\/contexts\/([^/]+)\/scheduler$/.exec(path);
    if (contextThreadsMatch) {
      return reply(200, {
        context_id: decodeURIComponent(contextThreadsMatch[1]!),
        summary: {},
        threads: [],
        objectives: [],
        schedules: [],
      });
    }
    if (path === "/api/admin/attention") {
      return reply(200, { items: [], has_more: false, next_cursor: null });
    }
    if (path === "/api/admin/inference") {
      return reply(200, { model: "gpt-6.2-sol", models: ["gpt-6.2-sol"] });
    }
    if (path === "/api/admin/execution-targets") {
      return reply(200, { targets: [] });
    }
    if (path === "/api/sessions" && method === "GET") {
      return reply(200, { sessions: [...sessions.values()], has_more: false, next_cursor: null });
    }
    const singleSessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (singleSessionMatch && method === "GET") {
      const sid = decodeURIComponent(singleSessionMatch[1]!);
      const found = sessions.get(sid);
      if (!found) return reply(404, { error: "not_found" });
      return reply(200, found);
    }
    return reply(200, {});
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const wss = new WebSocketServer({ noServer: true });
  const wsClients = new Set<import("ws").WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/ws" && url.searchParams.get("changes_only") === "true") {
      changesOnlyUpgrades.push({
        authorization: req.headers.authorization,
        principal:
          typeof req.headers["x-morphz-principal"] === "string"
            ? req.headers["x-morphz-principal"]
            : undefined,
      });
      if (req.headers.authorization !== `Bearer ${operatorToken}`) {
        wsRejections++;
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsClients.add(ws);
        ws.on("close", () => wsClients.delete(ws));
        wss.emit("connection", ws, req);
      });
      return;
    }
    socket.destroy();
  });

  const fixture = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${port}`,
      token: gatewayToken,
      operatorToken,
      identityMode: "trusted_gateway",
      namespace,
    },
    { paused: false },
  );

  try {
    // 注册一个 WorkspaceChange 监听以启动 RuntimeBridge 的 SharedRuntimeChangeObserver，
    // 再触发一次 reconcile / session 注册。
    const unsub = fixture.runtime.observeWorkspaceChanges(() => {});
    try {
      fixture.runtime.start();
      const sid = await fixture.runtime.preparePlatformTaskSession(
        fixture.projectId,
      );
      const deadline = Date.now() + 3000;
      while ((wsClients.size === 0 || adminStatusCalls === 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(wsRejections, 0, "changes_only 订阅不应因误传 gateway token 被 400 拒绝");
      assert.ok(changesOnlyUpgrades.length >= 1);
      assert.equal(
        changesOnlyUpgrades[0]?.authorization,
        `Bearer ${operatorToken}`,
      );
      assert.equal(changesOnlyUpgrades[0]?.principal, undefined);
      assert.ok(wsClients.size >= 1);

      // 推送一条执行状态变更提示，验证能实时唤醒 reconcile
      const statusCallsBefore = adminStatusCalls;
      const hintPayload = JSON.stringify({
        id: "evt-ws-hint-1",
        topic: "runtime/thread_phase_changed",
        payload: {
          session_id: sid,
          context_id: `mw-context-${namespace}`,
        },
      });
      for (const client of wsClients) {
        if (client.readyState === client.OPEN) client.send(hintPayload);
      }
      const wakeDeadline = Date.now() + 3000;
      while (adminStatusCalls === statusCallsBefore && Date.now() < wakeDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        adminStatusCalls > statusCallsBefore,
        "收到 changes_only WebSocket 事件后应自动触发 reconcile",
      );
    } finally {
      unsub();
    }
  } finally {
    for (const c of wsClients) c.terminate();
    wss.close();
    server.closeAllConnections();
    await fixture.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("formatMonitorInvariantViolation 将结构化告警格式化为可读中文而非原始 JSON", async () => {
  assert.equal(
    formatMonitorInvariantViolation({
      severity: "error",
      code: "orphan_execution_job",
      entity_kind: "execution_job",
      entity_id: "job_6189f9971789e91046455424c722885ba7358e08bbeac8bfefbce5b3dbd5e1e1",
      detail: "Execution Job 'job_6189...' has no live Activation route 'work_c3f5'",
    }),
    "孤立执行任务（任务 job_6189f9971789…）：未关联有效激活批次",
  );
  assert.equal(
    formatMonitorInvariantViolation({
      severity: "error",
      code: "orphan_activation",
      entity_kind: "thread_activation",
      entity_id: "act_short",
      detail: "Activation 'act_short' has no selected Thread for root 'r1'",
    }),
    "孤立激活批次（激活 act_short）：未关联所属线程",
  );
  assert.equal(
    formatMonitorInvariantViolation("已有字符串告警"),
    "已有字符串告警",
  );
  assert.equal(
    formatMonitorInvariantViolation({ code: "custom_check", detail: "detail info" }),
    "custom_check：detail info",
  );

  const namespace = randomUUID();
  const mock = await startMonitorMockRuntime(namespace, {
    invariantViolations: [
      {
        severity: "error",
        code: "orphan_execution_job",
        entity_kind: "execution_job",
        entity_id: "job_6189f9971789e91046455424c722885ba7358e08bbeac8bfefbce5b3dbd5e1e1",
        detail: "Execution Job 'job_6189...' has no live Activation route 'work_c3f5'",
      },
    ],
  });
  const fixture = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });
  try {
    const cockpit = (await fixture.session().monitorRead({
      tab: "cockpit",
      limit: 10,
    })) as MonitorSnapshot;
    assert.equal(cockpit.tab, "cockpit");
    assert.deepEqual(cockpit.processes.invariantViolations, [
      "孤立执行任务（任务 job_6189f9971789…）：未关联有效激活批次",
    ]);
    assert.equal(
      cockpit.processes.invariantViolations[0]!.includes('"severity"'),
      false,
    );
  } finally {
    await mock.close();
    await fixture.close();
  }
});

test("RuntimeBridge 正确解包嵌套 SchedulerSnapshot 并关联激活批次到真实线程", async () => {
  const namespace = randomUUID();
  const mock = await startMonitorMockRuntime(namespace, {
    customSchedulerPatch: {
      threads: [
        {
          phase: "running",
          intent: "原始意图一",
          response_annotations: { title: "重绘应用图标" },
          thread: {
            id: "thread_real_alpha",
            session_id: "sess_1",
            root_turn_id: "root_alpha",
            lifecycle: "open",
            kind: "execution",
            updated_at: "2026-12-12T09:10:00Z",
          },
          activations: [
            {
              activation: { id: "work_alpha_1" },
            },
          ],
        },
        {
          phase: "waiting",
          intent: "等待用户确认的任务",
          thread: {
            id: "thread_real_beta",
            session_id: "sess_2",
            root_turn_id: "root_beta",
            lifecycle: "open",
            kind: "dialogue_turn",
            updated_at: "2026-12-12T09:11:00Z",
          },
          activations: [],
        },
        {
          phase: "idle",
          intent: "已结束对话线程",
          thread: {
            id: "thread_real_gamma",
            session_id: "sess_1",
            root_turn_id: "root_gamma",
            lifecycle: "completed",
            kind: "dialogue_turn",
            updated_at: "2026-12-12T09:05:00Z",
          },
          activations: [],
        },
      ],
      objectives: [
        {
          objective: {
            id: "obj_nested_1",
            stated_objective: "生成高分辨图标资产",
            status: "active",
            delivery_session_id: "sess_1",
            coordinator_session_id: "sess_coord",
            updated_at: "2026-12-12T09:12:00Z",
          },
          readiness: {
            state: "waiting",
            dependency_ids: ["dep_1"],
          },
          source: {
            session_id: "sess_1",
          },
        },
      ],
      pending_approvals: [
        {
          approval: {
            id: "appr_nested_1",
            status: "pending_human",
            action: { kind: "shell" },
            created_at: "2026-12-12T09:13:00Z",
          },
          session_id: "sess_1",
          tool_name: "exec",
        },
      ],
    },
    customActivationsPayload: {
      activations: [
        {
          id: "work_alpha_1",
          session_id: "sess_1",
          root_turn_id: "root_alpha",
          status: "running",
          created_at: "2026-12-12T09:09:50Z",
          updated_at: "2026-12-12T09:10:01Z",
        },
        {
          id: "work_beta_1",
          session_id: "sess_2",
          root_turn_id: "root_beta",
          status: "queued",
          created_at: "2026-12-12T09:10:50Z",
          updated_at: "2026-12-12T09:11:01Z",
        },
      ],
      has_more: false,
    },
    customJobsPayload: {
      jobs: [
        {
          id: "job_nested_1",
          tool_name: "exec/background",
          status: "running",
          target_id: "target-default",
          session_id: "sess_1",
          updated_at: "2026-12-12T09:12:30Z",
        },
      ],
      has_more: false,
    },
    customDelegationsPayload: {
      delegations: [
        {
          id: "del_nested_1",
          task: "整理图标配色方案",
          status: "running",
          child_context_id: "ctx-child",
          updated_at: "2026-12-12T09:12:40Z",
        },
      ],
      has_more: false,
    },
  });
  const fixture = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });

  try {
    const cockpit = (await fixture.session().monitorRead({
      tab: "cockpit",
      limit: 10,
    })) as MonitorSnapshot;
    assert.equal(cockpit.tab, "cockpit");

    const threads = cockpit.processes.threads;
    assert.equal(threads.length, 3);
    assert.deepEqual(
      threads.map((t) => t.id),
      ["thread_real_alpha", "thread_real_beta", "thread_real_gamma"],
    );
    assert.equal(threads[0]!.title, "重绘应用图标");
    assert.equal(threads[0]!.status, "running");
    assert.equal(threads[0]!.kind, "execution");
    assert.equal(threads[0]!.sessionId, "sess_1");
    assert.equal(threads[0]!.updatedAt, "2026-12-12T09:10:00Z");

    assert.equal(threads[1]!.status, "waiting");
    assert.equal(threads[1]!.kind, "dialogue_turn");
    assert.equal(threads[1]!.sessionId, "sess_2");

    assert.equal(threads[2]!.status, "completed");

    assert.equal(cockpit.processes.activations[0]!.threadId, "thread_real_alpha");
    assert.equal(cockpit.processes.activations[1]!.threadId, "thread_real_beta");

    assert.equal(cockpit.processes.objectives.length, 1);
    assert.equal(cockpit.processes.objectives[0]!.id, "obj_nested_1");
    assert.equal(cockpit.processes.objectives[0]!.title, "生成高分辨图标资产");
    assert.equal(cockpit.processes.objectives[0]!.readiness, "waiting");
    assert.equal(cockpit.processes.objectives[0]!.sessionId, "sess_1");

    assert.equal(cockpit.processes.pendingApprovals[0]!.id, "appr_nested_1");
    assert.equal(cockpit.processes.pendingApprovals[0]!.kind, "shell");
    assert.equal(cockpit.processes.pendingApprovals[0]!.status, "pending_human");

    assert.equal(cockpit.processes.jobs[0]!.kind, "exec/background");
    assert.equal(cockpit.processes.delegations[0]!.title, "整理图标配色方案");
  } finally {
    await mock.close();
    await fixture.close();
  }
});

test("buildUnifiedProcessRows 保证实时流与快照线程去重、唯一行 key 与阶段/类型映射", () => {
  assert.deepEqual(phasePresentation("waiting"), { label: "等待中", tone: "paused" });
  assert.deepEqual(phasePresentation("idle"), { label: "空闲", tone: "idle" });
  assert.deepEqual(phasePresentation("leased"), { label: "执行中", tone: "streaming" });
  assert.deepEqual(phasePresentation("suspended"), { label: "已挂起", tone: "paused" });
  assert.deepEqual(phasePresentation("blocked"), { label: "已阻塞", tone: "paused" });
  assert.equal(formatThreadKindLabel("dialogue_turn"), "对话线程");
  assert.equal(formatThreadKindLabel("execution"), "执行线程");
  assert.equal(formatThreadKindLabel("objective_evaluation"), "目标评估");
  assert.equal(formatThreadKindLabel(null), "线程");

  const nowMs = Date.parse("2026-12-12T09:20:00Z");
  const liveThreads = new Map<string, LiveThreadTelemetry>([
    [
      "thread_a",
      {
        key: "thread_a",
        attemptId: "att_a",
        sessionId: "sess_1",
        threadId: "thread_a",
        activationId: "act_a",
        rootTurnId: "root_a",
        phase: "streaming_text",
        toolName: null,
        model: null,
        startedAtMs: nowMs - 2000,
        lastEventMs: nowMs - 200,
        estimatedOutputTokens: 20,
        estimatedReasoningTokens: 0,
        exactOutputTokens: null,
        exactInputTokens: null,
        exactCachedTokens: null,
        exactReasoningTokens: null,
        active: true,
        failed: false,
        samples: [{ ts: nowMs - 500, tokens: 20, kind: "text" }],
        historyTps: [10],
      },
    ],
  ]);

  const rows = buildUnifiedProcessRows(
    {
      tab: "cockpit",
      generatedAt: "2026-12-12T09:20:00Z",
      contextId: "ctx-1",
      processes: {
        tab: "processes",
        generatedAt: "2026-12-12T09:20:00Z",
        contextId: "ctx-1",
        model: "gpt-6.3-astra",
        provider: "dev",
        summary: {
          openThreads: 2,
          pendingSignals: 0,
          queuedActivations: 0,
          runningActivations: 1,
          activeJobs: 0,
          waitingApprovalJobs: 0,
          pendingApprovals: 0,
          activeSchedules: 0,
          rejectedSchedules: 0,
          deferredActivations: 0,
          runnableObjectives: 0,
          waitingObjectives: 0,
          invariantViolations: 0,
        },
        admission: {
          totalSlots: 8,
          dialogueDeliverySlots: 4,
          maxQueued: 64,
          queuedCount: 0,
          inFlightCount: 1,
          suspendedCount: 0,
          waiterCount: 0,
          contextInFlight: 1,
          contextDeferred: 0,
          queuedByClass: {},
          inFlightByClass: {},
        },
        modelProvider: { maxInFlight: 4, queued: 0, inFlight: 1, acquiredTotal: 1 },
        eventWriter: {
          queueDepth: 0,
          committedEvents: 10,
          committedBatches: 2,
          failedBatches: 0,
          contentionRetries: 0,
          largestBatch: 5,
        },
        contextCapacity: {
          contextTransactionsTotal: 0,
          contextCommitsTotal: 0,
          contextTxConflictsTotal: 0,
          contextTxAutoRebasesTotal: 0,
          contextCommitLatencyMicrosMax: 0,
          mindProjectionLoadsTotal: 0,
          mindProjectionLoadLatencyMicrosMax: 0,
          contextEncodingsTotal: 0,
          eventsScannedTotal: 0,
        },
        activations: [
          {
            id: "act_b",
            sessionId: "sess_1",
            threadId: "thread_b",
            status: "waiting",
            priority: null,
            className: null,
            createdAt: "2026-12-12T09:19:00Z",
            updatedAt: "2026-12-12T09:19:30Z",
          },
        ],
        threads: [
          {
            id: "thread_a",
            sessionId: "sess_1",
            title: "实时线程 A",
            status: "running",
            kind: "execution",
            updatedAt: "2026-12-12T09:19:50Z",
          },
          {
            id: "thread_b",
            sessionId: "sess_1",
            title: "等待中线程 B",
            status: "open",
            kind: "dialogue_turn",
            updatedAt: "2026-12-12T09:19:30Z",
          },
          {
            // 故意制造重复 ID 以验证兜底去重
            id: "thread_b",
            sessionId: "sess_1",
            title: "重复线程 B",
            status: "open",
            kind: "dialogue_turn",
            updatedAt: "2026-12-12T09:19:30Z",
          },
          {
            id: "thread_c",
            sessionId: "sess_1",
            title: "已完成线程 C",
            status: "completed",
            kind: "dialogue_turn",
            updatedAt: "2026-12-12T09:18:00Z",
          },
        ],
        objectives: [],
        schedules: [],
        jobs: [],
        delegations: [],
        pendingApprovals: [],
        invariantViolations: [],
        bounds: {
          limit: 25,
          hasMoreThreads: false,
          hasMoreObjectives: false,
          hasMoreSchedules: false,
          hasMoreActivations: false,
          hasMoreJobs: false,
          hasMoreApprovals: false,
          hasMoreDelegations: false,
        },
      },
      context: {
        tab: "context",
        generatedAt: "2026-12-12T09:20:00Z",
        contextId: "ctx-1",
        contextVersion: 1,
        activeSessionId: "sess_1",
        budget: {
          effectiveHardLimit: 256000,
          softLimit: 192000,
          criticalLimit: 230000,
          maintenanceReserve: 16000,
          model: "gpt-6.3-astra",
          provider: "dev",
          capacitySource: "profile",
        },
        pressure: {
          estimatedTokens: 1000,
          level: "normal",
          activeFrames: 1,
          activeObservations: 1,
          tokenAccuracy: "exact",
          tokenModel: "gpt-6.3-astra",
        },
        workingSet: {
          activeWindowSecs: 3600,
          maxSessions: 16,
          fullSessionCount: 1,
          metadataOnlySessionCount: 0,
          excluded: {
            archived: 0,
            isolated: 0,
            outsideWindow: 0,
            overCount: 0,
            retired: 0,
            tokenBudget: 0,
          },
        },
        sessions: [],
      },
      tokens: {
        tab: "tokens",
        generatedAt: "2026-12-12T09:20:00Z",
        contextId: "ctx-1",
        windowLimit: 50,
        hasMore: false,
        nextBeforeSequence: null,
        totals: {
          attempts: 0,
          inputTokens: 0,
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          reportedAttempts: 0,
          reportedInputTokens: 0,
          hitAttempts: 0,
          hitInputTokens: 0,
          cacheReuseRatio: null,
          cacheHitRatio: null,
          costUsd: 0,
        },
        throughput: {
          measuredTurns: 0,
          avgTokensPerSec: 0,
          latestTokensPerSec: 0,
          medianRequestMs: null,
          medianStreamMs: null,
        },
        byModel: [],
        attempts: [],
        recentTurns: [],
      },
    },
    liveThreads,
    nowMs,
  );

  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  assert.equal(rows[0]!.id, "live:thread_a");
  assert.equal(rows[0]!.live, true);

  const rowB = rows.find((r) => r.id === "thread:thread_b")!;
  assert.equal(rowB.phaseLabel, "等待中");
  assert.equal(rowB.subtitle, "对话线程");
  assert.equal(rowB.live, false);
  assert.equal(rowB.tier, 2);

  const rowC = rows.find((r) => r.id === "thread:thread_c")!;
  assert.equal(rowC.phaseLabel, "已完成");
  assert.equal(rowC.live, false);
});

test("活动监视器优先显示当前执行模型或会话选中模型，而非未使用的上下文默认模型", async () => {
  const namespace = randomUUID();
  const mock = await startMonitorMockRuntime(namespace, {
    defaultTokenBudget: { model: "gpt-6.2-sol", provider: "development" },
    customSchedulerPatch: {
      threads: [
        {
          phase: "running",
          intent: "当前正在执行的线程",
          execution_model: {
            model: "gpt-6.3-astra",
            requested_alias: "gpt-6.3-astra",
            reasoning_effort: "high",
          },
          thread: {
            id: "thread_exec_1",
            session_id: "sess_1",
            lifecycle: "open",
            kind: "execution",
            model_alias: "gpt-6.3-astra",
            updated_at: "2026-12-12T09:30:00Z",
          },
          activations: [],
        },
      ],
      sessions: [
        {
          id: "sess_1",
          title: "主对话",
          model_alias: "deepseek-flash",
          updated_at: "2026-12-12T09:29:00Z",
        },
      ],
    },
  });
  const fixture = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });

  try {
    const withRunning = (await fixture.session().monitorRead({
      tab: "cockpit",
      limit: 10,
    })) as MonitorSnapshot;
    assert.equal(withRunning.tab, "cockpit");
    assert.equal(withRunning.processes.model, "gpt-6.3-astra");
    assert.equal(withRunning.processes.threads[0]!.model, "gpt-6.3-astra");

    // 无执行中线程时，传入 conversationId 应精确使用当前会话选中的模型而非上下文默认 gpt-6.2-sol
    const ns2 = randomUUID();
    const mockIdle = await startMonitorMockRuntime(ns2, {
      defaultTokenBudget: { model: "gpt-6.2-sol", provider: "development" },
      tokenBudgetBySession: {
        "*": { model: "deepseek-flash", provider: "deepseek-native" },
      },
      customSchedulerPatch: {
        threads: [],
        sessions: [
          {
            id: "sess_other",
            title: "其他会话",
            model_alias: null,
            updated_at: "2026-12-12T09:31:00Z",
          },
        ],
      },
    });
    const fixtureIdle = await platformRuntimeHostFixture({
      url: mockIdle.url,
      token: mockIdle.gatewayToken,
      operatorToken: mockIdle.operatorToken,
      identityMode: "trusted_gateway",
      namespace: ns2,
    });
    try {
      const boundSid = await fixtureIdle.runtime.preparePlatformTaskSession(fixtureIdle.projectId);
      assert.ok(boundSid.length > 0);
      const idleSnap = (await fixtureIdle.session().monitorRead({
        tab: "cockpit",
        projectId: fixtureIdle.projectId,
        conversationId: fixtureIdle.projectId,
        limit: 10,
      })) as MonitorSnapshot;
      assert.equal(idleSnap.tab, "cockpit");
      assert.equal(idleSnap.processes.model, "deepseek-flash");
      assert.equal(idleSnap.context.budget.model, "deepseek-flash");
      assert.ok(
        mockIdle.requests.some(
          (r) =>
            r.path.endsWith("/token-budget") &&
            r.query.includes(`session_id=${encodeURIComponent(boundSid)}`),
        ),
        "传入 conversationId 时 /token-budget 请求应携带对应 session_id",
      );
    } finally {
      await mockIdle.close();
      await fixtureIdle.close();
    }

    // 实时流 model 透传到 LiveThreadTelemetry 与行视图
    const nowMs = Date.parse("2026-12-12T09:35:00Z");
    const step1 = applyLiveMonitorEvent(
      new Map(),
      {
        type: "stream-delta",
        contextId: "ctx-1",
        sessionId: "sess_1",
        threadId: "thread_exec_1",
        activationId: "act_1",
        rootTurnId: "root_1",
        attemptId: "att_1",
        kind: "text",
        estimatedTokens: 12,
        phase: "streaming_text",
        model: "gpt-6.3-astra",
        at: "2026-12-12T09:35:00Z",
      },
      nowMs,
    );
    const liveRow = buildUnifiedProcessRows(null, step1.threads, nowMs)[0]!;
    assert.equal(liveRow.model, "gpt-6.3-astra");
  } finally {
    await mock.close();
    await fixture.close();
  }
});

test("monitor context recovers authoritative full-work-prompt usage when working-set degrades and forwards session_id", async () => {
  const nsBase = "mon-ctx-" + randomUUID().slice(0, 8);

  // Full-work-prompt exact receipt, estimate-only, and empty fallback
  for (const mode of ["exact", "estimate-only", "fallback"] as const) {
    const ns = `${nsBase}-${mode}`;
    const ctxId = `mw-context-${ns}`;
    const attemptStateEvents: Array<Record<string, unknown>> = [];
    const modelUsageRecordsForSession: Array<Record<string, unknown>> = [];
    const mock = await startMonitorMockRuntime(ns, {
      workingSetPressurePatch: {
        token_scope: "context-components",
        estimated_tokens: 152000,
        token_accuracy: "heuristic-estimate",
        token_model: null,
      },
      attemptStateEvents,
      modelUsageRecordsForSession,
    });
    const fixture = await platformRuntimeHostFixture({
      url: mock.url,
      token: mock.gatewayToken,
      operatorToken: mock.operatorToken,
      identityMode: "trusted_gateway",
      namespace: ns,
    });
    try {
      const boundSid = await fixture.runtime.preparePlatformTaskSession(
        fixture.projectId,
      );
      if (mode !== "fallback") {
        attemptStateEvents.push({
          topic: "runtime/model_attempt_state",
          timestamp: "2026-12-28T10:00:00.000Z",
          sequence: 500,
          payload: {
            context_id: ctxId,
            session_id: boundSid,
            attempt_id: "att-1",
            state: "running",
            context_token_budget: { model: "gpt-6.2-sol" },
            pressure: {
              token_scope: "full-work-prompt",
              token_model: "gpt-6.2-sol",
              token_accuracy: "usage-calibrated-estimate",
              estimated_tokens: 224460,
            },
          },
        });
      }
      if (mode === "exact") {
        modelUsageRecordsForSession.push({
          timestamp: "2026-12-28T10:00:02.000Z",
          sequence: 501,
          context_id: ctxId,
          session_id: boundSid,
          attempt_id: "att-1",
          model: "gpt-6.2-sol",
          model_binding: {
            requested_alias: "gpt-6.2-sol",
            physical_model: "gpt-6.2-sol",
          },
          usage: { input_tokens: 224460 },
        });
      }
      const snap = (await fixture.session().monitorRead({
        tab: "context",
        projectId: fixture.projectId,
        conversationId: fixture.projectId,
      })) as Extract<MonitorSnapshot, { tab: "context" }>;
      assert.ok(
        mock.requests.some(
          (r) =>
            r.path.endsWith("/working-set") &&
            r.query.includes(`session_id=${encodeURIComponent(boundSid)}`),
        ),
        "/working-set should carry session_id when conversationId is provided",
      );
      if (mode === "fallback") {
        assert.equal(snap.pressure.estimatedTokens, 152000);
        assert.equal(snap.pressure.tokenAccuracy, "heuristic-estimate");
      } else {
        assert.equal(snap.pressure.estimatedTokens, 224460);
        assert.equal(
          snap.pressure.tokenAccuracy,
          mode === "exact" ? "exact" : "usage-calibrated-estimate",
        );
        assert.equal(snap.pressure.level, "warning");
      }
      assert.equal(snap.pressure.activeFrames, 3);
      assert.equal(snap.pressure.activeObservations, 12);
    } finally {
      await mock.close();
      await fixture.close();
    }
  }

  // 3) contextGauge matches Composer reserved-output denominator and estimated flag
  const gaugeEstimated = contextGauge({
    tab: "context",
    generatedAt: "2026-12-28T10:00:00.000Z",
    contextId: "mw-context-gauge",
    contextVersion: 1,
    activeSessionId: "sess_1",
    budget: {
      effectiveHardLimit: 229376,
      softLimit: 196608,
      criticalLimit: 212992,
      maintenanceReserve: 16384,
      windowTokens: 262144,
      outputTokens: 32768,
      physicalInputTokens: 229376,
      provider: "development",
      model: "gpt-6.2-sol",
      capacitySource: "model_profile",
    },
    pressure: {
      estimatedTokens: 224460,
      level: "warning",
      activeFrames: 10,
      activeObservations: 5,
      tokenAccuracy: "usage-calibrated-estimate",
      tokenModel: "gpt-6.2-sol",
    },
    workingSet: {
      activeWindowSecs: 604800,
      maxSessions: 16,
      fullSessionCount: 1,
      metadataOnlySessionCount: 0,
      excluded: {
        archived: 0,
        isolated: 0,
        outsideWindow: 0,
        overCount: 0,
        retired: 0,
        tokenBudget: 0,
      },
    },
    sessions: [],
  });
  assert.equal(gaugeEstimated.hardLimit, 262144);
  assert.equal(gaugeEstimated.estimated, true);
  assert.equal(Math.round(gaugeEstimated.memRatio * 100), 86);
  const gaugeExact = contextGauge({
    tab: "context",
    generatedAt: "2026-12-28T10:00:00.000Z",
    contextId: "mw-context-gauge",
    contextVersion: 1,
    activeSessionId: "sess_1",
    budget: {
      effectiveHardLimit: 262144,
      softLimit: 196608,
      criticalLimit: 235929,
      maintenanceReserve: 16384,
      provider: "development",
      model: "gpt-6.2-sol",
      capacitySource: "model_profile",
    },
    pressure: {
      estimatedTokens: 196608,
      level: "normal",
      activeFrames: 10,
      activeObservations: 5,
      tokenAccuracy: "exact",
      tokenModel: "gpt-6.2-sol",
    },
    workingSet: {
      activeWindowSecs: 604800,
      maxSessions: 16,
      fullSessionCount: 1,
      metadataOnlySessionCount: 0,
      excluded: {
        archived: 0,
        isolated: 0,
        outsideWindow: 0,
        overCount: 0,
        retired: 0,
        tokenBudget: 0,
      },
    },
    sessions: [],
  });
  assert.equal(gaugeExact.hardLimit, 262144);
  assert.equal(gaugeExact.estimated, false);
  assert.equal(Math.round(gaugeExact.memRatio * 100), 75);
});
