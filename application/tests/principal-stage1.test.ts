import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  deriveCollaboratorPrincipalId,
  deriveSharedPrincipalId,
} from "../packages/application/src/runtime-principal.js";
import { localAccess } from "../packages/core/src/model.js";
import { LiveConversationProjection } from "../packages/core/src/live-conversation.js";
import { ChannelRouter } from "../packages/application/src/channel-router.js";

function readHttpJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

test("Stage 1: personal owner defaults sync.approval=true, respects explicit disable, and blocks team/non-owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-principal-prefs-"));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname === "/api/admin/status") {
      res.end(
        JSON.stringify({
          model: "test-model",
          identity_mode: "trusted_gateway",
          permission_mode: "request_approval",
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(JSON.stringify({ model: "test-model", models: ["test-model"] }));
      return;
    }
    res.end(JSON.stringify({ enabled: true, client_metadata: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtime = new RuntimeBridge(store, {
    url: `http://127.0.0.1:${port}`,
    token: "tok",
    operatorToken: "op",
    namespace: "ns-stage1-prefs",
    identityMode: "trusted_gateway",
  });
  try {
    const app = new Application(store, { runtime });
    const owner = app.session(localAccess);

    // 1. Fresh personal owner defaults sync.approval = true
    const initial = owner.readComposerPreferences();
    assert.equal(initial.revision, 0);
    assert.equal(initial.sync.approval, true);
    assert.equal(initial.sync.inference, false);
    assert.equal(initial.sync.target, false);

    // 2. Can immediately save approval preset with expectedRevision: 0
    const updated = owner.updateComposerPreferences({
      expectedRevision: 0,
      field: "approval",
      values: { approval: "full_access" },
    });
    assert.equal(updated.revision, 1);
    assert.equal(updated.sync.approval, true);
    assert.equal(updated.values.approval, "full_access");

    // 3. Explicit disable persists and overrides the default
    const disabled = owner.updateComposerPreferences({
      expectedRevision: 1,
      field: "approval",
      enabled: false,
      values: {},
    });
    assert.equal(disabled.sync.approval, false);
    assert.equal(owner.readComposerPreferences().sync.approval, false);

    // 4. Non-owner / team identity still defaults sync.approval = false and cannot write
    const teamApp = new Application(store, {
      runtime,
      identity: {
        allows: () => true,
        allowsShared: async () => true,
        resolveHumanPrincipal: () => null,
      } as never,
    });
    const member = teamApp.session({
      principalId: "member-other",
      actantId: "member-other",
    });
    assert.equal(member.readComposerPreferences().sync.approval, false);
    assert.throws(
      () =>
        member.updateComposerPreferences({
          expectedRevision: 0,
          field: "approval",
          enabled: true,
          values: { approval: "full_access" },
        }),
      /当前身份不能同步审批方式/,
    );
  } finally {
    await runtime.stop().catch(() => {});
    store.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 1: cross-session chat/outbound_message renders uniquely in history & live stream while rejecting unauthorized principals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-principal-outbound-"));
  const namespace = "ns-stage1-outbound";
  const collabRuntimePrincipal = deriveCollaboratorPrincipalId(
    namespace,
    "collab_joint_01",
  );
  const sharedRuntimePrincipal = deriveSharedPrincipalId(
    namespace,
    "shmem_joint_01",
  );
  const wsClients = new Set<WebSocket>();
  const feedSockets: Array<{ ws: WebSocket; sessionId: string | null; lane: string | null }> = [];
  let timelineEntries: Array<Record<string, unknown>> = [];
  let sessionId = "";
  let contextId = "";

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (req.method === "GET" && path === "/api/admin/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "test-model",
          identity_mode: "trusted_gateway",
          permission_mode: "request_approval",
        }),
      );
      return;
    }
    if (req.method === "GET" && path === "/api/admin/inference") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "test-model", models: ["test-model"] }));
      return;
    }
    if (req.method === "GET" && path === "/api/session-io/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ enabled: true, client_metadata: true, lanes: true }),
      );
      return;
    }
    if (req.method === "GET" && path === "/api/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.method === "POST" && path === "/api/sessions") {
      const body = await readHttpJson(req);
      sessionId = String(body.id);
      contextId = String((body.mount as { context_id: string }).context_id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: sessionId,
          context_id: contextId,
          permission_mode: "request_approval",
          sandbox_mode: null,
        }),
      );
      return;
    }
    if (req.method === "GET" && /^\/api\/sessions\/[^/]+$/.test(path)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: sessionId,
          context_id: contextId,
          permission_mode: "request_approval",
          sandbox_mode: null,
        }),
      );
      return;
    }
    if (req.method === "GET" && path.endsWith("/timeline")) {
      const lane = url.searchParams.get("lane");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          entries: lane && lane !== "main" ? [] : timelineEntries,
          next_before: null,
          text_only: true,
        }),
      );
      return;
    }
    if (req.method === "GET" && path.endsWith("/events")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ latest_sequence: 10, events: [] }));
      return;
    }
    if (req.method === "GET" && path.includes("/turns/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ input_event: null }));
      return;
    }
    if (req.method === "GET" && path.endsWith("/io/stream")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      res.write(`event: stream.opened\ndata: ${JSON.stringify({ type: "stream.opened", session_id: sessionId })}\n\n`);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws, req) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const entry = {
      ws,
      sessionId: reqUrl.searchParams.get("session_id"),
      lane: reqUrl.searchParams.get("lane"),
    };
    wsClients.add(ws);
    feedSockets.push(entry);
    ws.on("close", () => {
      wsClients.delete(ws);
      const idx = feedSockets.indexOf(entry);
      if (idx >= 0) feedSockets.splice(idx, 1);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtime = new RuntimeBridge(store, {
    url: `http://127.0.0.1:${port}`,
    token: "tok",
    operatorToken: "op",
    namespace,
    identityMode: "trusted_gateway",
  });
  const domains = await openApplicationDomainsHost(dir, store);
  const binding = domains.bindRuntime(runtime);

  try {
    runtime.start();
    const spaces = await domains.work.authority.withSession(
      localAccess,
      () => {},
      (actor) => domains.content.platform.ensurePersonalSpaces(actor),
    );
    const scope = { projectId: spaces.deskId, conversationId: spaces.deskId };
    sessionId = runtime.channelSessionId(scope.projectId, scope.conversationId);
    contextId = "ctx_stage1";
    const ownerRuntimePrincipal = runtime.principalId(localAccess.principalId);
    const serviceRuntimePrincipal = runtime.principalId("morphz-service");

    // Ensure LiveConversationProjection keeps distinct IDs without publicationKey collision
    const proj = new LiveConversationProjection((_e) => ({
      projectId: scope.projectId,
      conversationId: scope.conversationId,
      artifactId: null,
      inputId: null,
      rootId: "root-shared-attempt",
    }));
    proj.consume({
      id: "outbound_att1_1111111111111111",
      topic: "chat/outbound_message",
      timestamp: "2026-12-20T06:00:01.000Z",
      sequence: 1,
      payload: {
        session_id: sessionId,
        attempt_id: "att1",
        text: "first report",
      },
    });
    proj.consume({
      id: "outbound_att1_2222222222222222",
      topic: "chat/outbound_message",
      timestamp: "2026-12-20T06:00:02.000Z",
      sequence: 2,
      payload: {
        session_id: sessionId,
        attempt_id: "att1",
        text: "second report",
      },
    });
    const projected = proj.snapshot();
    assert.equal(projected.length, 2);
    assert.equal(projected[0]!.publicationKey, undefined);
    assert.equal(projected[1]!.publicationKey, undefined);

    // History pagination: owner + collaborator visible, shared_member blocked
    const makeEntry = (
      id: string,
      ts: string,
      principal: string,
      text: string,
      attemptId: string,
    ) => ({
      entry_id: id,
      visible_at: ts,
      visible_at_micros: Date.parse(ts) * 1000,
      root_turn_id: `root_${id}`,
      attempt_id: attemptId,
      display_kind: "reply",
      final_event: true,
      event: {
        id,
        timestamp: ts,
        actor: "Agent-Morphz",
        type: "agent_call",
        topic: "chat/outbound_message",
        sequence: 1,
        payload: {
          session_id: sessionId,
          context_id: contextId,
          source_session_id: "sess_other",
          source_context_id: "ctx_other",
          principal_id: principal,
          attempt_id: attemptId,
          text,
        },
      },
      root_event: null,
      input_event: null,
    });
    timelineEntries = [
      makeEntry(
        "outbound_att1_aaaaaaaaaaaaaaaa",
        "2026-12-20T06:00:04.000Z",
        sharedRuntimePrincipal,
        "SHOULD_BE_BLOCKED_SHARED",
        "att1",
      ),
      makeEntry(
        "outbound_att1_dddddddddddddddd",
        "2026-12-20T06:00:03.000Z",
        serviceRuntimePrincipal,
        "SERVICE_REPORT_3",
        "att1",
      ),
      makeEntry(
        "outbound_att1_bbbbbbbbbbbbbbbb",
        "2026-12-20T06:00:02.000Z",
        collabRuntimePrincipal,
        "COLLAB_REPORT_2",
        "att1",
      ),
      makeEntry(
        "outbound_att1_cccccccccccccccc",
        "2026-12-20T06:00:01.000Z",
        ownerRuntimePrincipal,
        "OWNER_CROSS_SESSION_1",
        "att1",
      ),
    ];

    // Seed session binding in RuntimeBridge state using canonical schema fields
    const rtState = (
      runtime as unknown as {
        state: {
          sessions: Record<string, Record<string, unknown>>;
        };
      }
    ).state;
    rtState.sessions[sessionId] = {
      id: sessionId,
      projectId: scope.projectId,
      conversationId: scope.conversationId,
      artifactId: null,
      scope: "workspace",
      sharedDefault: false,
      platform: true,
      contextId,
      cursor: 0,
      events: [],
      runtimePrincipalId: ownerRuntimePrincipal,
      turnControl: false,
      schedules: false,
      hasWork: false,
    };

    const history = await runtime.platformConversationHistory(scope, localAccess, {
      limit: 20,
      requireAvailable: true,
    });
    const texts = history.runtime.messages.map((m) => m.text);
    assert.ok(texts.includes("OWNER_CROSS_SESSION_1"), JSON.stringify(texts));
    assert.ok(texts.includes("COLLAB_REPORT_2"), JSON.stringify(texts));
    assert.ok(texts.includes("SERVICE_REPORT_3"), JSON.stringify(texts));
    assert.ok(!texts.includes("SHOULD_BE_BLOCKED_SHARED"), JSON.stringify(texts));
    assert.equal(history.runtime.messages.length, 3);

    // Live stream: push authorized collaborator report and unauthorized shared report
    const liveTexts: string[] = [];
    let liveFailed = false;
    const dispose = await runtime.observePlatformConversation(
      scope,
      localAccess,
      (stream) => {
        liveTexts.length = 0;
        liveTexts.push(...stream.messages.map((m) => m.text));
      },
      () => {
        liveFailed = true;
      },
    );
    await waitFor(() =>
      feedSockets.some((s) => s.sessionId === sessionId && s.lane !== "disc-stage1"),
    );
    const liveCollab = {
      id: "outbound_live_collab_0001",
      timestamp: "2026-12-20T06:01:00.000Z",
      actor: "Agent-Morphz",
      type: "agent_call",
      topic: "chat/outbound_message",
      payload: {
        session_id: sessionId,
        context_id: contextId,
        source_session_id: "sess_collab_live",
        principal_id: collabRuntimePrincipal,
        attempt_id: "att-live",
        text: "LIVE_COLLAB_REPORT",
      },
    };
    const liveShared = {
      id: "outbound_live_shared_0001",
      timestamp: "2026-12-20T06:01:01.000Z",
      actor: "Agent-Morphz",
      type: "agent_call",
      topic: "chat/outbound_message",
      payload: {
        session_id: sessionId,
        context_id: contextId,
        source_session_id: "sess_shared_live",
        principal_id: sharedRuntimePrincipal,
        attempt_id: "att-live",
        text: "LIVE_SHARED_BLOCKED",
      },
    };
    for (const entry of feedSockets) {
      if (entry.sessionId !== sessionId || entry.lane === "disc-stage1") continue;
      entry.ws.send(JSON.stringify(liveCollab));
      entry.ws.send(JSON.stringify(liveShared));
    }
    await waitFor(() => liveTexts.includes("LIVE_COLLAB_REPORT") || liveFailed);
    assert.equal(liveFailed, false, `live stream failed; liveTexts=${JSON.stringify(liveTexts)}`);
    assert.ok(liveTexts.includes("LIVE_COLLAB_REPORT"), JSON.stringify(liveTexts));
    assert.ok(!liveTexts.includes("LIVE_SHARED_BLOCKED"), JSON.stringify(liveTexts));
    dispose();

    // Comment-discussion views must exclude cross-session chat/outbound_message
    (
      rtState as unknown as {
        connected: boolean;
        commentDiscussions: boolean;
      }
    ).connected = true;
    (
      rtState as unknown as {
        connected: boolean;
        commentDiscussions: boolean;
      }
    ).commentDiscussions = true;
    const discussionTexts: string[] = [];
    let discussionError = false;
    const disposeDiscussion = await runtime.observePlatformConversation(
      { ...scope, discussionId: "disc-stage1" },
      localAccess,
      (stream) => {
        discussionTexts.length = 0;
        discussionTexts.push(...stream.messages.map((m) => m.text));
      },
      () => {
        discussionError = true;
      },
    );
    await waitFor(
      () =>
        feedSockets.some(
          (s) => s.sessionId === sessionId && s.lane === "disc-stage1",
        ),
      10_000,
    );
    for (const entry of feedSockets) {
      if (entry.sessionId !== sessionId || entry.lane !== "disc-stage1") continue;
      entry.ws.send(
        JSON.stringify({
          id: "outbound_live_disc_guard_0001",
          timestamp: "2026-12-20T06:02:00.000Z",
          actor: "Agent-Morphz",
          type: "agent_call",
          topic: "chat/outbound_message",
          payload: {
            session_id: sessionId,
            context_id: contextId,
            source_session_id: "sess_collab_live",
            principal_id: collabRuntimePrincipal,
            attempt_id: "att-disc",
            text: "SHOULD_NOT_ENTER_DISCUSSION",
          },
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(discussionError, false);
    assert.ok(
      !discussionTexts.includes("SHOULD_NOT_ENTER_DISCUSSION"),
      JSON.stringify(discussionTexts),
    );
    disposeDiscussion();
  } finally {
    await binding.dispatcher.stop().catch(() => {});
    await domains.unbindRuntime(binding.authority).catch(() => {});
    await runtime.stop().catch(() => {});
    await domains.close().catch(() => {});
    store.close();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 1: WeChat approval notification clarifies when full_access is not enabled", async () => {
  const delivered: Array<{ text?: string }> = [];
  let savedMode: string | undefined = "request_approval";
  let capturedApprovalCb: ((a: { eventId: string; inputId: string | null; origin: "im" | "morphz_ui" }) => Promise<void>) | undefined;

  const account = {
    accountId: "acc_wx_stage1",
    ownerPrincipalId: localAccess.principalId,
    channel: "wechat",
    externalAccountId: "ext_wx_stage1",
    ownerPeerId: "peer_owner",
    conversationId: "conv_wx_stage1",
    projectId: "proj_wx_stage1",
    status: "online",
    autoReply: true,
    syncUiReplies: true,
    accountRole: "owner",
  };
  const router = new ChannelRouter({
    tenantId: "t1",
    platform: {
      findActiveChannelAccountByConversationInternal: async () => account,
      getLatestOutboundSequenceInternal: async () => 0,
      getAccountByIdInternal: async () => account,
    } as never,
    human: { withSession: async (_a: unknown, _b: unknown, fn: (x: unknown) => unknown) => fn({}) } as never,
    runtime: {
      channelSessionId: () => "sess_wx_stage1",
      observeChannelSession: (_s: unknown, _a: unknown, cbs: { onApprovalRequired: typeof capturedApprovalCb }) => {
        capturedApprovalCb = cbs.onApprovalRequired;
        return () => {};
      },
    } as never,
    supervisor: {
      dataDir: tmpdir(),
      stop: async () => {},
      deliverOutbound: async (payload: { text?: string }) => {
        delivered.push(payload);
        return { accepted: true };
      },
    } as never,
    ownerApproval: async () => savedMode,
    resolveOwnerAccess: () => localAccess,
    humanIsCurrent: async () => true,
    messageAttachments: {} as never,
  });

  await (
    router as unknown as { attachRuntimeOutboundListener(a: typeof account): Promise<void> }
  ).attachRuntimeOutboundListener(account);
  assert.ok(capturedApprovalCb);

  // 1. Not full_access -> clear explanation
  await capturedApprovalCb!({ eventId: "ev_appr_1", inputId: null, origin: "im" });
  assert.equal(delivered.length, 1);
  assert.match(delivered[0]!.text ?? "", /确认一项操作授权/);
  assert.match(delivered[0]!.text ?? "", /未开启完全访问/);

  // 2. full_access -> concise confirmation prompt without misleading note
  savedMode = "full_access";
  await capturedApprovalCb!({ eventId: "ev_appr_2", inputId: null, origin: "im" });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1]!.text, "Morphz 需要你在客户端确认一项操作授权后继续。");

  await router.stop();
});
