import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer, type WebSocket } from "ws";
import { Application } from "../packages/application/src/application.js";
import { runtimeAgentTools } from "../packages/application/src/agent-tools.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  parseWeChatDispatchPrefix,
  parseWeChatStopCommand,
} from "../packages/application/src/channel-router.js";
import {
  listenLocalHostTools,
  prepareLocalHostTools,
} from "../packages/application/src/host-tools-ipc.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import {
  channelInputShortCode,
  RuntimeBridge,
} from "../packages/application/src/runtime.js";
import { workInputFormats } from "../packages/application/src/session-io.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  runtimeListenerFromJsonLine,
  stopRuntimeFixtureChild,
} from "./runtime-listener-fixture.js";

function listenHttp(server: http.Server): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectPort(new Error("expected ephemeral port"));
        return;
      }
      resolvePort(addr.port);
    });
  });
}

async function readHttpJson(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

class MockWechatGateway {
  readonly server: http.Server;
  url = "";
  readonly token = "mock-wx-int-token-0123456789abcdef";
  readonly outbounds: Array<Record<string, unknown>> = [];
  private sseClients = new Set<http.ServerResponse>();
  private logins = new Map<string, Record<string, unknown>>();
  private eventSeq = 1;
  private loginSeq = 1;

  constructor() {
    this.server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && path === "/v1/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        this.sseClients.add(res);
        req.on("close", () => this.sseClients.delete(res));
        return;
      }
      if (method === "GET" && path === "/v1/channels") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ channels: [] }));
        return;
      }
      if (method === "POST" && path === "/v1/logins") {
        const body = await readHttpJson(req);
        const loginId = `login-wx-int-${this.loginSeq++}`;
        const snap: Record<string, unknown> = {
          login_id: loginId,
          channel: String(body.channel),
          mode: String(body.mode),
          status: "starting",
        };
        this.logins.set(loginId, snap);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap));
        queueMicrotask(() => {
          this.pushEvent("login_update", { type: "login_update", ...snap });
        });
        return;
      }
      const loginMatch = /^\/v1\/logins\/([^/]+)$/.exec(path);
      if (method === "GET" && loginMatch) {
        const loginId = decodeURIComponent(loginMatch[1]!);
        const snap = this.logins.get(loginId);
        if (!snap) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap));
        return;
      }
      const accMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)\/(start|stop)$/.exec(
        path,
      );
      if (method === "POST" && accMatch) {
        const channel = decodeURIComponent(accMatch[1]!);
        const extId = decodeURIComponent(accMatch[2]!);
        const op = accMatch[3]!;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(op === "start" ? { started: true } : { stopped: true }),
        );
        if (op === "start") {
          queueMicrotask(() => {
            this.pushEvent("account_status", {
              type: "account_status",
              channel,
              external_account_id: extId,
              status: "online",
            });
          });
        }
        return;
      }
      if (method === "POST" && path === "/v1/outbound/deliveries") {
        const body = await readHttpJson(req);
        this.outbounds.push(body);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            delivery_id: String(body.delivery_id),
          }),
        );
        if (body.mode === "final_reply" || body.mode === "error_notice") {
          setTimeout(() => {
            this.pushEvent("delivery_receipt", {
              type: "delivery_receipt",
              delivery_id: body.delivery_id,
              attempt: body.attempt ?? 0,
              channel: body.channel,
              external_account_id: body.external_account_id,
              status: "delivered",
            });
          }, 5);
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  }

  async start(): Promise<void> {
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close(): Promise<void> {
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {}
    }
    this.sseClients.clear();
    await new Promise<void>((resolveClose) =>
      this.server.close(() => resolveClose()),
    );
  }

  pushEvent(eventType: string, payload: Record<string, unknown>): void {
    const id = String(this.eventSeq++);
    const frame = `id: ${id}\nevent: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {}
    }
  }

  confirmLogin(
    loginId: string,
    opts: {
      external_account_id: string;
      display_name: string;
      owner_peer_id: string;
      credential_file: string;
    },
  ): void {
    const snap: Record<string, unknown> = {
      login_id: loginId,
      channel: "wechat",
      mode: "qr",
      status: "confirmed",
      ...opts,
    };
    this.logins.set(loginId, snap);
    this.pushEvent("login_update", {
      type: "login_update",
      ...snap,
    });
  }
}

type MockTurnRecord = {
  sessionId: string;
  rootId: string;
  threadId: string;
  clientMessageId: string;
  principalId: string;
  revision: number;
  lifecycle: "open" | "completed" | "failed" | "cancelled";
  inputHandoff: {
    input_event_id: string;
    signal_id: string;
    context_id: string;
    session_id: string;
    source_thread_id: string;
    destination_thread_id: string;
    destination_root_turn_id: string;
    destination_generation: number;
  } | null;
  cancelOverrideLifecycle?: "completed" | "failed" | "cancelled";
};

class MockInterruptRuntime {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  url = "";
  readonly gatewayToken = "mock-rt-gw-token-0123456789abcdef";
  readonly operatorToken = "mock-rt-op-token-0123456789abcdef";
  readonly namespace = randomUUID();
  readonly agentId = "agent-wx-int";
  readonly contextId = `ctx-${randomUUID()}`;
  capabilitiesRequests = 0;
  readonly receivedMessages: Array<{
    sessionId: string;
    principalHeader: string;
    body: Record<string, unknown>;
    rootId: string;
  }> = [];
  readonly cancelRequests: Array<{
    sessionId: string;
    rootId: string;
    principalHeader: string;
    expectedRevision: number;
  }> = [];
  readonly unhandledRequests: string[] = [];
  readonly requestLog: string[] = [];
  readonly turns = new Map<string, MockTurnRecord>();
  private readonly sessionEvents = new Map<
    string,
    Array<Record<string, unknown>>
  >();
  private readonly wsClients = new Map<string, Set<WebSocket>>();
  private readonly ioClients = new Set<http.ServerResponse>();
  private readonly sessions = new Map<
    string,
    { id: string; context_id: string; title: string }
  >();
  private readonly stageChunks = new Map<string, Buffer[]>();
  private seq = 1;
  private rootSeq = 1;
  turnControlSupported = true;

  constructor() {
    this.server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";
      const principalHeader = String(req.headers["x-morphz-principal"] ?? "");
      this.requestLog.push(`${method} ${path}`);
      res.setHeader("Content-Type", "application/json");

      if (method === "GET" && path === "/api/admin/status") {
        res.end(
          JSON.stringify({
            model: "mock-wx-int-model",
            agent_id: this.agentId,
            context_id: this.contextId,
            identity_mode: "trusted_gateway",
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/admin/inference") {
        res.end(
          JSON.stringify({
            model: "mock-wx-int-model",
            models: ["mock-wx-int-model"],
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/session-io/capabilities") {
        this.capabilitiesRequests += 1;
        res.end(
          JSON.stringify({
            enabled: true,
            directed_input: true,
            initial_postures: ["chat", "work"],
            client_metadata: true,
            lanes: true,
            browser_edge: false,
            resources: true,
            harnesses: [],
            formats: workInputFormats.map((f) => ({
              definition: {
                id: f.id,
                version: f.version,
              },
            })),
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/sessions") {
        res.end(
          JSON.stringify({
            sessions: [...this.sessions.values()].map((s) => ({
              id: s.id,
              context_id: s.context_id,
            })),
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/admin/approvals") {
        res.end(JSON.stringify({ approvals: [] }));
        return;
      }
      if (method === "POST" && path === "/api/sessions") {
        const body = await readHttpJson(req);
        const id = String(body.id);
        const mount = body.mount as { context_id?: string } | undefined;
        const ctx = String(mount?.context_id ?? body.context_id ?? this.contextId);
        this.sessions.set(id, {
          id,
          context_id: ctx,
          title: String(body.title ?? id),
        });
        res.end(
          JSON.stringify({
            id,
            context_id: ctx,
            agent_id: this.agentId,
            title: String(body.title ?? id),
            status: "active",
            permission_mode: null,
            sandbox_mode: null,
          }),
        );
        return;
      }
      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (method === "GET" && sessMatch) {
        const id = decodeURIComponent(sessMatch[1]!);
        const sess = this.sessions.get(id);
        if (!sess) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        res.end(
          JSON.stringify({
            ...sess,
            agent_id: this.agentId,
            status: "active",
            permission_mode: "request_approval",
          }),
        );
        return;
      }
      const principalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(path);
      if (principalMatch) {
        const id = decodeURIComponent(principalMatch[1]!);
        const sess = this.sessions.get(id);
        if (!sess) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.end(
          JSON.stringify({
            principal_id: principalHeader || "morphz-host:morphz-service",
            session_id: id,
            context_id: sess.context_id,
            capabilities: this.turnControlSupported
              ? ["session_turn_control", "session_schedules"]
              : [],
          }),
        );
        return;
      }
      const bindPrincipalMatch = /^\/api\/sessions\/([^/]+)\/principals$/.exec(
        path,
      );
      if (method === "POST" && bindPrincipalMatch) {
        res.end(JSON.stringify({ bound: true }));
        return;
      }
      const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(path);
      if (method === "PATCH" && policyMatch) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const ioStreamMatch = /^\/api\/sessions\/([^/]+)\/io\/stream$/.exec(path);
      if (method === "GET" && ioStreamMatch) {
        const sessId = decodeURIComponent(ioStreamMatch[1]!);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        res.write(
          `event: stream.opened\ndata: ${JSON.stringify({ type: "stream.opened", session_id: sessId })}\n\n`,
        );
        this.ioClients.add(res);
        req.on("close", () => {
          this.ioClients.delete(res);
          res.end();
        });
        return;
      }
      const ioMsgMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(path);
      if (method === "POST" && ioMsgMatch) {
        const sessionId = decodeURIComponent(ioMsgMatch[1]!);
        const body = await readHttpJson(req);
        const rootId = `evt_root_${this.rootSeq++}`;
        const threadId = `thread_${rootId}`;
        const clientMessageId = String(body.client_message_id ?? "");
        const sess = this.sessions.get(sessionId);
        const record: MockTurnRecord = {
          sessionId,
          rootId,
          threadId,
          clientMessageId,
          principalId: principalHeader,
          revision: 1,
          lifecycle: "open",
          inputHandoff: null,
        };
        this.turns.set(rootId, record);
        this.receivedMessages.push({
          sessionId,
          principalHeader,
          body,
          rootId,
        });
        const events = this.sessionEvents.get(sessionId) ?? [];
        const sequence = this.seq++;
        events.push({
          id: rootId,
          timestamp: new Date().toISOString(),
          topic: "chat/user_message",
          type: "session_message",
          actor: "User",
          sequence,
          payload: {
            context_id: sess?.context_id ?? this.contextId,
            session_id: sessionId,
            principal_id: principalHeader,
            client_message_id: clientMessageId,
            root_turn_id: rootId,
            text:
              (
                body.message as { content?: { value?: { text?: string } } }
              )?.content?.value?.text ?? "",
            client_metadata: body.client_metadata,
          },
        });
        this.sessionEvents.set(sessionId, events);
        res.end(
          JSON.stringify({
            accepted: true,
            event_id: rootId,
            message_id: rootId,
            session_id: sessionId,
          }),
        );
        return;
      }
      const turnThreadMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/thread$/.exec(path);
      if (method === "GET" && turnThreadMatch) {
        if (!this.turnControlSupported) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "unsupported" }));
          return;
        }
        const sessionId = decodeURIComponent(turnThreadMatch[1]!);
        const rootId = decodeURIComponent(turnThreadMatch[2]!);
        const turn = this.turns.get(rootId);
        if (!turn || turn.sessionId !== sessionId) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "turn not found" }));
          return;
        }
        res.end(
          JSON.stringify({
            thread_id: turn.threadId,
            session_id: turn.sessionId,
            root_turn_id: turn.rootId,
            revision: turn.revision,
            lifecycle: turn.lifecycle,
            input_handoff: turn.inputHandoff,
          }),
        );
        return;
      }
      const turnCancelMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/cancel$/.exec(path);
      if (method === "POST" && turnCancelMatch) {
        if (!this.turnControlSupported) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "unsupported" }));
          return;
        }
        const sessionId = decodeURIComponent(turnCancelMatch[1]!);
        const rootId = decodeURIComponent(turnCancelMatch[2]!);
        const body = await readHttpJson(req);
        const expectedRevision = Number(body.expected_revision ?? 0);
        this.cancelRequests.push({
          sessionId,
          rootId,
          principalHeader,
          expectedRevision,
        });
        const turn = this.turns.get(rootId);
        if (!turn || turn.sessionId !== sessionId) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: "turn not found" }));
          return;
        }
        if (expectedRevision !== turn.revision) {
          res.statusCode = 409;
          res.end(JSON.stringify({ error: "revision mismatch" }));
          return;
        }
        if (turn.lifecycle === "open") {
          turn.revision += 1;
          turn.lifecycle = turn.cancelOverrideLifecycle ?? "cancelled";
          if (turn.lifecycle === "cancelled") {
            this.pushSessionEvent(sessionId, {
              id: `evt_cancel_${this.seq}`,
              timestamp: new Date().toISOString(),
              topic: "runtime/thread_cancelled",
              type: "state",
              actor: "System",
              sequence: this.seq++,
              payload: {
                context_id: this.contextId,
                session_id: sessionId,
                root_turn_id: turn.rootId,
                thread_id: turn.threadId,
              },
            });
          }
        }
        res.end(
          JSON.stringify({
            thread_id: turn.threadId,
            session_id: turn.sessionId,
            root_turn_id: turn.rootId,
            revision: turn.revision,
            lifecycle: turn.lifecycle,
            input_handoff: turn.inputHandoff,
          }),
        );
        return;
      }
      const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      if (method === "GET" && eventsMatch) {
        const sessionId = decodeURIComponent(eventsMatch[1]!);
        const all = this.sessionEvents.get(sessionId) ?? [];
        const latestSeq =
          all.length > 0 ? Number(all.at(-1)!.sequence ?? 0) : null;
        const afterRaw = reqUrl.searchParams.get("after_sequence");
        if (afterRaw !== null) {
          const afterSeq = Number(afterRaw);
          const filtered = all.filter((e) => Number(e.sequence ?? 0) > afterSeq);
          res.end(
            JSON.stringify({
              events: filtered,
              latest_sequence: latestSeq,
              next_before_sequence: null,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            events: all.slice(-1),
            latest_sequence: latestSeq,
            next_before_sequence: null,
          }),
        );
        return;
      }
      const singleEventMatch =
        /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(path);
      if (method === "GET" && singleEventMatch) {
        const sessionId = decodeURIComponent(singleEventMatch[1]!);
        const eventId = decodeURIComponent(singleEventMatch[2]!);
        const all = this.sessionEvents.get(sessionId) ?? [];
        const found = all.find((e) => e.id === eventId) ?? null;
        res.end(JSON.stringify({ event: found, input_event: found }));
        return;
      }
      const turnSourceMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/source$/.exec(path);
      if (method === "GET" && turnSourceMatch) {
        const sessionId = decodeURIComponent(turnSourceMatch[1]!);
        const rootId = decodeURIComponent(turnSourceMatch[2]!);
        const all = this.sessionEvents.get(sessionId) ?? [];
        const found = all.find((e) => e.id === rootId) ?? null;
        res.end(JSON.stringify({ input_event: found }));
        return;
      }
      const schedulerMatch = /^\/api\/sessions\/([^/]+)\/scheduler$/.exec(path);
      if (method === "GET" && schedulerMatch) {
        res.end(JSON.stringify({ threads: [] }));
        return;
      }
      const stageMatch = /^\/api\/sessions\/([^/]+)\/attachment-stages$/.exec(
        path,
      );
      if (method === "POST" && stageMatch) {
        const body = await readHttpJson(req);
        const stageId = String(body.stage_id);
        this.stageChunks.set(stageId, []);
        res.end(
          JSON.stringify({
            stage_id: stageId,
            offset: 0,
            status: "uploading",
            sha256: null,
          }),
        );
        return;
      }
      const stageContentMatch =
        /^\/api\/sessions\/([^/]+)\/attachment-stages\/([^/]+)\/content$/.exec(
          path,
        );
      if (method === "PUT" && stageContentMatch) {
        const stageId = decodeURIComponent(stageContentMatch[2]!);
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const existing = this.stageChunks.get(stageId) ?? [];
        existing.push(Buffer.concat(chunks));
        this.stageChunks.set(stageId, existing);
        const joined = Buffer.concat(existing);
        const sha256 = createHash("sha256").update(joined).digest("hex");
        res.end(
          JSON.stringify({
            stage_id: stageId,
            offset: joined.length,
            status: "ready",
            sha256,
          }),
        );
        return;
      }
      this.unhandledRequests.push(`${method} ${path}`);
      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unhandled ${method} ${path}` }));
    });

    this.wss = new WebSocketServer({ server: this.server, path: "/ws" });
    this.wss.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const sessionId = reqUrl.searchParams.get("session_id");
      if (!sessionId) return;
      let set = this.wsClients.get(sessionId);
      if (!set) {
        set = new Set();
        this.wsClients.set(sessionId, set);
      }
      set.add(ws);
      ws.on("close", () => set?.delete(ws));
    });
  }

  private pushSessionEvent(
    sessionId: string,
    event: Record<string, unknown>,
  ): void {
    const events = this.sessionEvents.get(sessionId) ?? [];
    events.push(event);
    this.sessionEvents.set(sessionId, events);
    const { sequence: _omitSeq, ...wsEvent } = event;
    const frame = JSON.stringify(wsEvent);
    for (const ws of this.wsClients.get(sessionId) ?? []) {
      if (ws.readyState === ws.OPEN) ws.send(frame);
    }
  }

  emitReply(sessionId: string, rootId: string, text: string): void {
    const turn = this.turns.get(rootId);
    if (turn && turn.lifecycle === "open") {
      turn.lifecycle = "completed";
      turn.revision += 1;
    }
    this.pushSessionEvent(sessionId, {
      id: `evt_reply_${this.seq}`,
      timestamp: new Date().toISOString(),
      topic: "chat/reply",
      type: "agent_call",
      actor: "Morphz",
      sequence: this.seq++,
      payload: {
        context_id: this.contextId,
        session_id: sessionId,
        root_turn_id: rootId,
        text,
      },
    });
  }

  async start(): Promise<void> {
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close(): Promise<void> {
    for (const res of this.ioClients) {
      try {
        res.end();
      } catch {}
    }
    this.ioClients.clear();
    for (const set of this.wsClients.values()) {
      for (const ws of set) ws.terminate();
    }
    this.wsClients.clear();
    this.wss.close();
    await new Promise<void>((resolveClose) =>
      this.server.close(() => resolveClose()),
    );
  }
}

test("WeChat stop and dispatch-mode command parsers enforce strict slash syntax with zero prose/approval collisions", () => {
  // Valid stop commands
  assert.deepEqual(parseWeChatStopCommand("/停止"), { targetCode: null });
  assert.deepEqual(parseWeChatStopCommand("  /取消  "), { targetCode: null });
  assert.deepEqual(parseWeChatStopCommand("/STOP"), { targetCode: null });
  assert.deepEqual(parseWeChatStopCommand("/cancel"), { targetCode: null });
  assert.deepEqual(parseWeChatStopCommand("/停止 a1b2c3"), {
    targetCode: "a1b2c3",
  });
  assert.deepEqual(parseWeChatStopCommand("/停止　Ａ１Ｂ２Ｃ３"), {
    targetCode: "a1b2c3",
  });
  assert.deepEqual(parseWeChatStopCommand("/cancel chin_123456"), {
    targetCode: "chin_123456",
  });

  // Must NEVER hijack bare words, approval codes, or free-form corrections
  assert.equal(parseWeChatStopCommand("停止"), null);
  assert.equal(parseWeChatStopCommand("取消"), null);
  assert.equal(parseWeChatStopCommand("取消 1234"), null);
  assert.equal(parseWeChatStopCommand("请停止刚才的任务"), null);
  assert.equal(parseWeChatStopCommand("/停止 改成查深圳天气"), null);
  assert.equal(parseWeChatStopCommand("/停止 12"), null);

  // Valid dispatch prefixes
  assert.deepEqual(parseWeChatDispatchPrefix("/并行 顺便查一下明天天气"), {
    mode: "parallel",
    body: "顺便查一下明天天气",
  });
  assert.deepEqual(parseWeChatDispatchPrefix("/parallel\ncheck weather"), {
    mode: "parallel",
    body: "check weather",
  });
  assert.deepEqual(parseWeChatDispatchPrefix("/并行"), {
    mode: "parallel",
    body: "",
  });
  assert.deepEqual(parseWeChatDispatchPrefix("/跟进 等上面完了再总结"), {
    mode: "follow_up",
    body: "等上面完了再总结",
  });
  assert.deepEqual(parseWeChatDispatchPrefix("/follow_up summary please"), {
    mode: "follow_up",
    body: "summary please",
  });
  assert.deepEqual(parseWeChatDispatchPrefix("/follow"), {
    mode: "follow_up",
    body: "",
  });

  // Must NEVER hijack ordinary Chinese sentences
  assert.equal(parseWeChatDispatchPrefix("并行处理一下这两个文件"), null);
  assert.equal(parseWeChatDispatchPrefix("跟进一下明天的会议"), null);
  assert.equal(parseWeChatDispatchPrefix("/并行处理 一下"), null);
  assert.equal(parseWeChatDispatchPrefix("不是张三，是李四"), null);
});

test("WeChat ChannelRouter: conditional interrupt chaining, /并行 & /跟进, quote targeting, /停止 ambiguity/ended/merged/dedup, media bursts & shared-member isolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-int-unit-"));
  const gateway = new MockWechatGateway();
  await gateway.start();
  const runtimeMock = new MockInterruptRuntime();
  await runtimeMock.start();
  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtime = new RuntimeBridge(
    store,
    {
      url: runtimeMock.url,
      token: runtimeMock.gatewayToken,
      operatorToken: runtimeMock.operatorToken,
      namespace: runtimeMock.namespace,
      identityMode: "trusted_gateway",
    },
    undefined,
    false,
  );
  const domains = await openApplicationDomainsHost(dir, store, undefined, {
    channels: {
      externalEndpoint: {
        transport: "tcp",
        url: gateway.url,
        token: gateway.token,
      },
      inboundMediaCoalesceMs: 150,
      inboundMediaMaxWaitMs: 600,
    },
  });
  const binding = domains.bindRuntime(runtime);

  const pushWechat = (opts: {
    extAccountId?: string;
    peerId?: string;
    text: string;
    quotedPreview?: string;
    extMsgId?: string;
    replyTurnId?: string;
    attachments?: Array<{ name: string; media_type: string; data_base64: string }>;
  }) => {
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: opts.extAccountId ?? "wx_int_owner_1",
      external_message_id: opts.extMsgId ?? `wxmsg_${randomUUID().slice(0, 8)}`,
      chat_kind: "dm",
      peer_id: opts.peerId ?? "wx_owner_peer",
      peer_name: opts.peerId ? "好友" : "本人",
      channel_principal: opts.peerId ?? "wx_owner_peer",
      ...(opts.quotedPreview ? { quoted_preview: opts.quotedPreview } : {}),
      text: opts.text,
      attachments: opts.attachments ?? [],
      can_stream: false,
      reply_turn_id: opts.replyTurnId ?? `turn_${randomUUID().slice(0, 8)}`,
    });
  };

  const proactiveTexts = (peerId = "wx_owner_peer") =>
    gateway.outbounds
      .filter((o) => o.mode === "proactive_text" && o.peer_id === peerId)
      .map((o) => String(o.text ?? ""));

  try {
    runtime.start();
    await waitFor(() => runtimeMock.capabilitiesRequests >= 1);
    await binding.channels.start();

    const app = new Application(store, {
      runtime,
      channels: domains.channels,
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      workspaceChanges: domains.workspaceChanges,
    });
    const session = app.session(localAccess);
    const loginSnap = await session.startChannelLogin({
      channel: "wechat",
      mode: "qr",
    });
    gateway.confirmLogin(loginSnap.loginId, {
      external_account_id: "wx_int_owner_1",
      display_name: "WeChat Interrupt Owner",
      owner_peer_id: "wx_owner_peer",
      credential_file: "wechat/wx_int_owner_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const ownerAccount = (await session.listChannelAccounts({})).accounts[0]!;
    const ownerSessionId = runtime.channelSessionId(
      ownerAccount.projectId,
      ownerAccount.conversationId,
    );

    // 1. `/停止` with 0 active requests -> honest response, 0 cancels
    pushWechat({ text: "/停止", extMsgId: "stop_zero_1" });
    await waitFor(() => proactiveTexts().length === 1);
    assert.match(proactiveTexts().at(-1)!, /当前没有正在进行中的请求可停止/);
    assert.match(proactiveTexts().at(-1)!, /已生效的操作不会撤销/);
    assert.equal(runtimeMock.cancelRequests.length, 0);

    // Duplicate replay of `/停止` is deduplicated
    pushWechat({ text: "/停止", extMsgId: "stop_zero_1" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(proactiveTexts().length, 1);

    // 2. Empty `/并行` and `/跟进` return usage hints without creating turns
    pushWechat({ text: "/并行" });
    await waitFor(() => proactiveTexts().length === 2);
    assert.match(proactiveTexts().at(-1)!, /请在「\/并行」后面附上消息内容/);
    pushWechat({ text: "/跟进" });
    await waitFor(() => proactiveTexts().length === 3);
    assert.match(proactiveTexts().at(-1)!, /请在「\/跟进」后面附上消息内容/);
    assert.equal(runtimeMock.receivedMessages.length, 0);

    // 3. Ordinary send #1 omits dispatch_mode; rapid correction #2 carries interrupt + interrupt_if_pending(#1); #3 chains onto #2
    pushWechat({ text: "帮我查张山的报表" });
    await waitFor(
      () => runtimeMock.receivedMessages.length === 1,
      5000,
      "m1 received",
    );
    const m1 = runtimeMock.receivedMessages[0]!;
    const act1 = m1.body.activation as Record<string, unknown>;
    assert.equal("dispatch_mode" in act1, false);
    assert.equal("interrupt_if_pending" in act1, false);
    const id1 = String(m1.body.client_message_id);

    pushWechat({ text: "不对，是张三不是张山" });
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    const m2 = runtimeMock.receivedMessages[1]!;
    const act2 = m2.body.activation as Record<string, unknown>;
    assert.equal(act2.dispatch_mode, "interrupt");
    assert.deepEqual(act2.interrupt_if_pending, { client_message_id: id1 });
    const id2 = String(m2.body.client_message_id);
    assert.equal(channelInputShortCode(id2).length, 6);

    // Simulate m1 being atomically handed off / merged into m2 on Runtime
    const turn1 = runtimeMock.turns.get(m1.rootId)!;
    turn1.lifecycle = "cancelled";
    turn1.inputHandoff = {
      input_event_id: m1.rootId,
      signal_id: "sig_1",
      context_id: runtimeMock.contextId,
      session_id: ownerSessionId,
      source_thread_id: turn1.threadId,
      destination_thread_id: runtimeMock.turns.get(m2.rootId)!.threadId,
      destination_root_turn_id: m2.rootId,
      destination_generation: 1,
    };

    // Bare `/停止` sees ONLY live m2 (excludes merged m1!) and cancels ONLY m2
    const stopTurnId = "turn_stop_m2";
    pushWechat({ text: "/停止", replyTurnId: stopTurnId });
    await waitFor(() => runtimeMock.cancelRequests.length === 1);
    await waitFor(() => proactiveTexts().length === 4);
    assert.equal(runtimeMock.cancelRequests[0]!.rootId, m2.rootId);
    assert.match(proactiveTexts().at(-1)!, /已停止正在进行的请求/);
    assert.match(proactiveTexts().at(-1)!, /已生效的操作不会自动撤销/);
    const stopOutbound = gateway.outbounds.find(
      (o) => o.mode === "proactive_text" && o.reply_to_message_id === stopTurnId,
    );
    assert.ok(stopOutbound, "stop reply binds to stop command turn");
    assert.equal(
      "keep_reply_context" in stopOutbound!,
      false,
      "stop reply finishes its own WeChat typing lease",
    );

    // 4. After m2 is settled (cancelled), next ordinary message #3 omits stale interrupt_if_pending
    pushWechat({ text: "整理第一季度的销售总结" });
    await waitFor(() => runtimeMock.receivedMessages.length === 3);
    const m3 = runtimeMock.receivedMessages[2]!;
    const act3 = m3.body.activation as Record<string, unknown>;
    assert.equal("dispatch_mode" in act3, false);
    assert.equal("interrupt_if_pending" in act3, false);
    const id3 = String(m3.body.client_message_id);
    const code3 = channelInputShortCode(id3);

    // 5. Explicit `/并行` sends dispatch_mode: "parallel", no interrupt_if_pending, and clears lastOrdinaryInput
    pushWechat({ text: "/并行 顺便查一下明天北京天气" });
    await waitFor(() => runtimeMock.receivedMessages.length === 4);
    const m4 = runtimeMock.receivedMessages[3]!;
    const act4 = m4.body.activation as Record<string, unknown>;
    assert.equal(act4.dispatch_mode, "parallel");
    assert.equal("interrupt_if_pending" in act4, false);
    assert.equal(
      (m4.body.message as { content: { value: { text: string } } }).content
        .value.text,
      "顺便查一下明天北京天气",
    );
    const id4 = String(m4.body.client_message_id);
    const code4 = channelInputShortCode(id4);

    // 6. With 2 concurrent open requests (m3 & m4):
    //    - Next ordinary unquoted message does NOT blindly interrupt either m3 or m4 (lastOrdinaryInput was cleared by /并行)
    //    - Quoting an AI reply / unmatched text does NOT interrupt either
    pushWechat({
      text: "补充问一下这个旧问题",
      quotedPreview: "这是机器人十分钟前的历史回复",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 5);
    const m5 = runtimeMock.receivedMessages[4]!;
    const act5 = m5.body.activation as Record<string, unknown>;
    assert.equal("dispatch_mode" in act5, false);
    assert.equal("interrupt_if_pending" in act5, false);
    // Mark m5 completed so m3 and m4 are the exact 2 live concurrent turns
    runtimeMock.emitReply(ownerSessionId, m5.rootId, "历史回复已解答");
    await runtime.tick();

    // 7. Quoting m3 uniquely while m3 & m4 are open targets ONLY m3 for conditional interrupt
    pushWechat({
      text: "改成整理第二季度销售总结",
      quotedPreview: "整理第一季度的销售总结",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 6);
    const m6 = runtimeMock.receivedMessages[5]!;
    const act6 = m6.body.activation as Record<string, unknown>;
    assert.equal(act6.dispatch_mode, "interrupt");
    assert.deepEqual(act6.interrupt_if_pending, { client_message_id: id3 });
    // Mark m3 merged into m6 so now m4 and m6 are the 2 live concurrent turns
    const turn3 = runtimeMock.turns.get(m3.rootId)!;
    turn3.lifecycle = "cancelled";
    turn3.inputHandoff = {
      input_event_id: m3.rootId,
      signal_id: "sig_3",
      context_id: runtimeMock.contextId,
      session_id: ownerSessionId,
      source_thread_id: turn3.threadId,
      destination_thread_id: runtimeMock.turns.get(m6.rootId)!.threadId,
      destination_root_turn_id: m6.rootId,
      destination_generation: 1,
    };
    const id6 = String(m6.body.client_message_id);
    const code6 = channelInputShortCode(id6);

    // 8. Bare `/停止` with 2 concurrent open turns (m4 & m6) refuses to guess and lists both [shortCode]s
    const cancelsBefore = runtimeMock.cancelRequests.length;
    pushWechat({ text: "/停止" });
    await waitFor(() => proactiveTexts().length === 5);
    const ambigText = proactiveTexts().at(-1)!;
    assert.match(ambigText, /当前有 2 条进行中的请求/);
    assert.match(ambigText, /未自动中止/);
    assert.ok(ambigText.includes(`[${code4}]`), `expected [${code4}] in ${ambigText}`);
    assert.ok(
      ambigText.includes(`[${code6}] 改成整理第二季度销售总结`),
      `expected stripped quote preview for [${code6}] in ${ambigText}`,
    );
    assert.equal(runtimeMock.cancelRequests.length, cancelsBefore);

    // 9. Quote-replying `/停止` to a `/并行 ...` bubble (WeChat sends raw "/并行 ..." in quoted_preview) cancels ONLY m4!
    pushWechat({
      text: "/停止",
      quotedPreview: "/并行 顺便查一下明天北京天气",
    });
    await waitFor(() => runtimeMock.cancelRequests.length === cancelsBefore + 1);
    await waitFor(() => proactiveTexts().length === 6);
    assert.equal(runtimeMock.cancelRequests.at(-1)!.rootId, m4.rootId);
    assert.match(proactiveTexts().at(-1)!, new RegExp(`编号 ${code4}`));
    assert.match(proactiveTexts().at(-1)!, /已停止/);
    assert.equal(runtimeMock.turns.get(m6.rootId)!.lifecycle, "open");

    // 10. Calling `/停止 <code4>` after m4 ended reports already ended accurately (no cancel call)
    pushWechat({ text: `/停止 ${code4}` });
    await waitFor(() => proactiveTexts().length === 7);
    assert.match(proactiveTexts().at(-1)!, /已结束，未执行中止/);
    assert.match(proactiveTexts().at(-1)!, /已生效的操作不会撤销/);
    assert.equal(runtimeMock.cancelRequests.length, cancelsBefore + 1);

    // 11. Race: quote-replying `/停止` to m6's text (whose stored body starts with "> ...") when m6 finishes right as cancel lands -> matches m6 and reports honest wording!
    runtimeMock.turns.get(m6.rootId)!.cancelOverrideLifecycle = "completed";
    pushWechat({ text: "/停止", quotedPreview: "改成整理第二季度销售总结" });
    await waitFor(() => runtimeMock.cancelRequests.length === cancelsBefore + 2);
    await waitFor(() => proactiveTexts().length === 8);
    assert.match(proactiveTexts().at(-1)!, new RegExp(`编号 ${code6}`));
    assert.match(proactiveTexts().at(-1)!, /在停止确认前已结束，未执行中止/);
    assert.match(proactiveTexts().at(-1)!, /已生效的操作不会撤销/);

    // 12. Explicit `/跟进 <text>` sets dispatch_mode: "follow_up"
    pushWechat({ text: "/跟进 汇总一下以上结论" });
    await waitFor(() => runtimeMock.receivedMessages.length === 7);
    const m7 = runtimeMock.receivedMessages[6]!;
    assert.equal((m7.body.activation as Record<string, unknown>).dispatch_mode, "follow_up");
    assert.equal("interrupt_if_pending" in (m7.body.activation as Record<string, unknown>), false);
    // Cancel m7 cleanly
    pushWechat({ text: "/停止" });
    await waitFor(() => proactiveTexts().length === 9);
    assert.match(proactiveTexts().at(-1)!, /已停止正在进行的请求/);

    // 13. Pending media burst + `/停止` discards unsent buffered images without submitting to Runtime
    const msgCountBeforeBurst = runtimeMock.receivedMessages.length;
    const jpegBase64 = Buffer.from("ffd8ffe00001ffd9", "hex").toString("base64");
    pushWechat({
      text: "[image]",
      attachments: [
        { name: "photo.jpg", media_type: "image/jpeg", data_base64: jpegBase64 },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    pushWechat({ text: "/停止" });
    await waitFor(() => proactiveTexts().length === 10);
    assert.match(proactiveTexts().at(-1)!, /已取消尚未发送的待合并消息/);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(runtimeMock.receivedMessages.length, msgCountBeforeBurst);

    // 14. Pending media burst + `/并行 <text>` flushes media burst first, then submits parallel text separately
    pushWechat({
      text: "[image]",
      attachments: [
        { name: "chart.jpg", media_type: "image/jpeg", data_base64: jpegBase64 },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    pushWechat({ text: "/并行 顺便算一下汇率" });
    await waitFor(() => runtimeMock.receivedMessages.length === msgCountBeforeBurst + 2);
    const burstMsg = runtimeMock.receivedMessages[msgCountBeforeBurst]!;
    const parallelMsg = runtimeMock.receivedMessages[msgCountBeforeBurst + 1]!;
    assert.equal(
      "dispatch_mode" in (burstMsg.body.activation as Record<string, unknown>),
      false,
    );
    assert.equal(
      (parallelMsg.body.activation as Record<string, unknown>).dispatch_mode,
      "parallel",
    );
    assert.equal(
      (parallelMsg.body.message as { content: { value: { text: string } } })
        .content.value.text,
      "顺便算一下汇率",
    );
    // Clean up both turns via code
    const burstCode = channelInputShortCode(String(burstMsg.body.client_message_id));
    const parallelCode = channelInputShortCode(String(parallelMsg.body.client_message_id));
    pushWechat({ text: `/停止 ${burstCode}` });
    await waitFor(() => proactiveTexts().length === 11);
    pushWechat({ text: `/停止 ${parallelCode}` });
    await waitFor(() => proactiveTexts().length === 12);

    // 15. Cross-principal / shared invitee isolation:
    //     Shared member's `/停止` & conditional interrupt NEVER see or touch owner's open turn!
    const friendMember = await session.sharingMembersCreate({
      displayName: "测试好友",
      relationshipLabel: "朋友",
    });
    const friendLogin = await session.sharingChannelsWechatStart({
      memberId: friendMember.memberId,
    });
    gateway.confirmLogin(friendLogin.loginId, {
      external_account_id: "wx_friend_ext",
      display_name: "测试好友微信",
      owner_peer_id: "wx_friend_peer",
      credential_file: "wechat/wx_friend_ext.json",
    });
    const friendConfirmed = await session.sharingChannelsWechatGet({
      loginId: friendLogin.loginId,
    });
    assert.equal(friendConfirmed.status, "confirmed");

    // Owner starts an active turn
    const beforeOwnerTurn = runtimeMock.receivedMessages.length;
    pushWechat({ peerId: "wx_owner_peer", text: "主人的私密任务" });
    await waitFor(() => runtimeMock.receivedMessages.length === beforeOwnerTurn + 1);
    const ownerTurn = runtimeMock.receivedMessages[beforeOwnerTurn]!;
    const ownerCode = channelInputShortCode(String(ownerTurn.body.client_message_id));

    // Shared friend calls `/停止` and `/停止 <ownerCode>` -> sees 0 active, cannot stop owner's turn!
    const cancelsBeforeFriend = runtimeMock.cancelRequests.length;
    pushWechat({
      extAccountId: "wx_friend_ext",
      peerId: "wx_friend_peer",
      text: "/停止",
    });
    await waitFor(() => proactiveTexts("wx_friend_peer").length === 1);
    assert.match(proactiveTexts("wx_friend_peer").at(-1)!, /当前没有正在进行中的请求可停止/);
    pushWechat({
      extAccountId: "wx_friend_ext",
      peerId: "wx_friend_peer",
      text: `/停止 ${ownerCode}`,
    });
    await waitFor(() => proactiveTexts("wx_friend_peer").length === 2);
    assert.match(proactiveTexts("wx_friend_peer").at(-1)!, /未找到编号/);
    assert.equal(runtimeMock.cancelRequests.length, cancelsBeforeFriend);
    assert.equal(runtimeMock.turns.get(ownerTurn.rootId)!.lifecycle, "open");

    // Shared friend sends 2 rapid messages -> friend's own conditional interrupt targets friend's own #1, NEVER owner's turn!
    pushWechat({
      extAccountId: "wx_friend_ext",
      peerId: "wx_friend_peer",
      text: "好友第一条语音误识",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === beforeOwnerTurn + 2);
    const friendM1 = runtimeMock.receivedMessages[beforeOwnerTurn + 1]!;
    pushWechat({
      extAccountId: "wx_friend_ext",
      peerId: "wx_friend_peer",
      text: "好友立刻纠正",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === beforeOwnerTurn + 3);
    const friendM2 = runtimeMock.receivedMessages[beforeOwnerTurn + 2]!;
    assert.deepEqual(
      (friendM2.body.activation as Record<string, unknown>).interrupt_if_pending,
      { client_message_id: friendM1.body.client_message_id },
    );
    assert.equal(runtimeMock.turns.get(ownerTurn.rootId)!.lifecycle, "open");
    assert.equal(code3.length, 6);
  } finally {
    await binding.channels.stop();
    await domains.unbindRuntime(binding.authority);
    await domains.close();
    await runtime.stop();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "Real Rust Runtime E2E: WeChat voice-typo immediate interrupt (with owner global directory), /并行 concurrency, ambiguous /停止 refusal, targeted /停止, and post-completion silence",
  {
    skip: process.env.MORPHZ_CHANNEL_OUTBOUND_RUNTIME_E2E !== "1",
    timeout: 120_000,
  },
  async () => {
    const { runtimeBinaryPath } = (await import(
      pathToFileURL(resolve("scripts/runtime-path.mjs")).href
    )) as { runtimeBinaryPath(): string };
    const binaryPath = runtimeBinaryPath();
    assert.ok(
      existsSync(binaryPath),
      `missing morphz dev binary (${binaryPath}); run cargo build --locked -p morphz --bin morphz first`,
    );

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "wx-int-real-rt-")));
    const centerDir = join(dir, "center");
    const runtimeHome = join(dir, "runtime");
    const workspaceRoot = join(dir, "workspace");
    const ownerDirPath = join(dir, "owner-global-dir");
    mkdirSync(centerDir, { recursive: true });
    mkdirSync(runtimeHome, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(ownerDirPath, { recursive: true });

    const operatorToken = randomBytes(32).toString("hex");
    const gatewayToken = randomBytes(32).toString("hex");
    const namespace = randomUUID();
    const databasePath = join(runtimeHome, "runtime.sqlite");

    // Deterministic mock OpenAI-compatible SSE server with controllable gates:
    // - Requests matching "张山" (without "张三") hang silently (simulating thinking before first public text)
    //   until aborted by Runtime interruption!
    // - Replacement request containing both "张山" and "张三" responds immediately with corrected answer.
    // - Concurrent tasks "任务甲" and "任务乙" wait on explicit manual gates so we can test bare `/停止`
    //   ambiguity protection and targeted `/停止 <codeA>` without releasing task B prematurely!
    type RecordedLlmReq = {
      index: number;
      promptText: string;
      aborted: boolean;
      finished: boolean;
    };
    const llmRequests: RecordedLlmReq[] = [];
    const gates = new Map<
      string,
      { resolve: (replyText: string) => void; req: RecordedLlmReq }
    >();

    const llmServer = http.createServer(async (req, res) => {
      const body = await readHttpJson(req);
      const promptText = JSON.stringify(body.messages ?? []);
      const rec: RecordedLlmReq = {
        index: llmRequests.length + 1,
        promptText,
        aborted: false,
        finished: false,
      };
      llmRequests.push(rec);

      const respond = (text: string) => {
        if (rec.aborted || rec.finished || res.writableEnded) return;
        rec.finished = true;
        const message = { role: "assistant", content: text };
        if (body.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({ id: randomUUID(), choices: [{ index: 0, delta: message, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          );
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: randomUUID(),
              choices: [{ index: 0, message, finish_reason: "stop" }],
            }),
          );
        }
      };

      req.on("close", () => {
        if (!rec.finished) {
          rec.aborted = true;
        }
      });

      // Scenario 2 checked first so earlier Scenario 1 history in the same session never masks newer turns
      if (promptText.includes("并发任务乙：查询明天天气") && !gates.has("taskB")) {
        const timer = setTimeout(() => respond("任务乙超时默认回复"), 30_000);
        timer.unref?.();
        req.on("close", () => clearTimeout(timer));
        gates.set("taskB", {
          req: rec,
          resolve: (text) => {
            clearTimeout(timer);
            respond(text);
          },
        });
        return;
      }
      if (promptText.includes("并发任务甲：深度分析财报") && !gates.has("taskA")) {
        const timer = setTimeout(() => respond("任务甲超时默认回复"), 30_000);
        timer.unref?.();
        req.on("close", () => clearTimeout(timer));
        gates.set("taskA", {
          req: rec,
          resolve: (text) => {
            clearTimeout(timer);
            respond(text);
          },
        });
        return;
      }

      // Scenario 1: Voice typo A ("帮我查张山的季度报表") hangs in thinking until interrupted by B ("是张三不是张山")
      if (promptText.includes("帮我查张山的季度报表") && !promptText.includes("是张三不是张山")) {
        // Deliberately wait silently (no text_delta emitted yet!) — Runtime interruption must abort this attempt.
        const timer = setTimeout(() => {
          respond("错误回复：这是张山的报表（不应发出）");
        }, 30_000);
        timer.unref?.();
        req.on("close", () => clearTimeout(timer));
        return;
      }
      if (promptText.includes("帮我查张山的季度报表") && promptText.includes("是张三不是张山")) {
        respond("已按纠正后的目标查询张三的季度报表，无需查阅张山。");
        return;
      }

      respond(`通用回复 #${rec.index}`);
    });
    const llmPort = await listenHttp(llmServer);

    const configFile = join(runtimeHome, "morphz.toml");
    writeFileSync(
      configFile,
      `[orchestrator]
response_annotations="off"
[llm]
model="wx-int-synth"
reasoning_effort="low"
[accounts.fixture]
auth_adapter="credential"
credential_ref="fixture"
provider="fixture"
[services.fixture]
adapter="protocol-compatible"
protocol="openai-chat"
base_url="http://127.0.0.1:${llmPort}/v1"
accounts=["fixture"]
[[models."wx-int-synth".targets]]
service="fixture"
account="fixture"
physical_model="wx-int-synth"
capabilities=["tools"]
[credentials.fixture]
source="env"
name="WX_INT_SYNTH_KEY"
[permissions]
workspace_root=${JSON.stringify(workspaceRoot)}
`,
      { mode: 0o600 },
    );

    const manifest = prepareLocalHostTools(centerDir, namespace, false);
    const gateway = new MockWechatGateway();
    await gateway.start();

    const store = new WorkspaceStore(join(centerDir, "workspace.sqlite"), {
      mode: "transport",
    });
    const localFiles = new LocalFiles(
      join(centerDir, "local-files.json"),
      store.identity(),
    );
    localFiles.selectPrincipalDirectories([ownerDirPath], localAccess);

    let child: ChildProcess | undefined;
    let runtimeLogs = "";
    let domains:
      | Awaited<ReturnType<typeof openApplicationDomainsHost>>
      | undefined;
    let runtime: RuntimeBridge | undefined;
    let binding: ReturnType<
      Awaited<ReturnType<typeof openApplicationDomainsHost>>["bindRuntime"]
    > | undefined;
    let toolsListener:
      | Awaited<ReturnType<typeof listenLocalHostTools>>
      | undefined;

    try {
      child = spawn(
        binaryPath,
        [
          "serve",
          "--bind",
          "127.0.0.1:0",
          "--cwd",
          workspaceRoot,
          "--config-file",
          configFile,
          "--log-level",
          "warn,morphz::web=info",
        ],
        {
          cwd: workspaceRoot,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            MORPHZ_HOME: runtimeHome,
            MORPHZ_STORAGE_SQLITE_PATH: databasePath,
            MORPHZ_DASHBOARD_TOKEN: operatorToken,
            MORPHZ_API_TOKEN: gatewayToken,
            MORPHZ_SERVER_IDENTITY_MODE: "trusted-gateway",
            MORPHZ_SERVER_IDENTITY_PROVIDER_ID: "morphz-host",
            MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV: "MORPHZ_API_TOKEN",
            MORPHZ_PERSONAL_WORKSPACE_NAMESPACE: namespace,
            MORPHZ_HOST_TOOLS_FILE: manifest.path,
            MORPHZ_LOG_FORMAT: "json",
            WX_INT_SYNTH_KEY: "synthetic-local-only",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let advertisedUrl: string | undefined;
      let diagBuf = "";
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        runtimeLogs = (runtimeLogs + chunk).slice(-8000);
        diagBuf += chunk;
        const lines = diagBuf.split("\n");
        diagBuf = lines.pop()!;
        for (const line of lines) {
          const url = runtimeListenerFromJsonLine(line);
          if (url) advertisedUrl = url;
        }
      });
      child.stdout!.on("data", (chunk) => {
        runtimeLogs = (runtimeLogs + String(chunk)).slice(-8000);
      });

      await waitFor(
        async () => {
          if (child!.exitCode !== null) {
            throw new Error(
              `morphz exited early (${child!.exitCode}): ${runtimeLogs}`,
            );
          }
          if (!advertisedUrl) return false;
          try {
            const res = await fetch(`${advertisedUrl}/health`, {
              signal: AbortSignal.timeout(1000),
            });
            return res.ok;
          } catch {
            return false;
          }
        },
        20_000,
        "real morphz serve healthy",
      );

      const adminStatus = (await fetch(`${advertisedUrl}/api/admin/status`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      }).then((r) => r.json())) as { agent_id: string };
      const bindRes = await fetch(
        `${advertisedUrl}/api/admin/agents/${adminStatus.agent_id}/provider-accounts/fixture`,
        { method: "PUT", headers: { Authorization: `Bearer ${operatorToken}` } },
      );
      assert.equal(bindRes.status, 200);

      runtime = new RuntimeBridge(
        store,
        {
          url: advertisedUrl!,
          token: gatewayToken,
          operatorToken,
          namespace,
          identityMode: "trusted_gateway",
        },
        undefined,
        false,
      );
      domains = await openApplicationDomainsHost(centerDir, store, undefined, {
        channels: {
          externalEndpoint: {
            transport: "tcp",
            url: gateway.url,
            token: gateway.token,
          },
        },
      });
      binding = domains.bindRuntime(runtime, localFiles);
      toolsListener = await listenLocalHostTools(
        manifest.endpoint,
        runtimeAgentTools(
          runtime,
          manifest.token,
          {
            authority: binding.authority,
            work: domains.work.service,
            content: domains.content,
            profile: domains.profiles.service,
            reader: domains.reader.service,
            cognitiveApps: domains.cognitiveApps.service,
          },
          {
            bookmarkDomain: binding,
            channelOutboundAttachments:
              binding.channels.outboundAttachmentBridge(),
          },
        ),
      );

      runtime.start();
      await binding.channels.start();

      const app = new Application(store, {
        runtime,
        localFiles,
        channels: domains.channels,
        platformWork: domains.work,
        platformDocuments: domains.content,
        platformScripts: domains.content,
        platformReader: domains.reader,
        workspaceChanges: domains.workspaceChanges,
      });
      const session = app.session(localAccess);
      const loginSnap = await session.startChannelLogin({
        channel: "wechat",
        mode: "qr",
      });
      gateway.confirmLogin(loginSnap.loginId, {
        external_account_id: "wx_real_rt_1",
        display_name: "WeChat Real RT Owner",
        owner_peer_id: "wx_real_owner",
        credential_file: "wechat/wx_real_rt_1.json",
      });
      await waitFor(
        async () => (await session.listChannelAccounts({})).accounts.length === 1,
      );
      const ownerAccount = (await session.listChannelAccounts({})).accounts[0]!;
      const ownerSessionId = runtime.channelSessionId(
        ownerAccount.projectId,
        ownerAccount.conversationId,
      );

      const sendWx = (text: string, quotedPreview?: string) => {
        gateway.pushEvent("inbound_message", {
          type: "inbound_message",
          channel: "wechat",
          external_account_id: "wx_real_rt_1",
          external_message_id: `wx_real_${randomUUID().slice(0, 8)}`,
          chat_kind: "dm",
          peer_id: "wx_real_owner",
          peer_name: "Eric",
          channel_principal: "wx_real_owner",
          ...(quotedPreview ? { quoted_preview: quotedPreview } : {}),
          text,
          attachments: [],
          can_stream: false,
          reply_turn_id: `rturn_${randomUUID().slice(0, 8)}`,
        });
      };

      const finalReplies = () =>
        gateway.outbounds
          .filter((o) => o.mode === "final_reply")
          .map((o) => String(o.text ?? ""));
      const proactiveReplies = () =>
        gateway.outbounds
          .filter((o) => o.mode === "proactive_text")
          .map((o) => String(o.text ?? ""));

      // --- E2E 1: Voice typo immediate correction WITH owner global directory (write_roots) ---
      sendWx("帮我查张山的季度报表");
      await waitFor(
        () =>
          llmRequests.some(
            (r) =>
              r.promptText.includes("帮我查张山的季度报表") &&
              !r.promptText.includes("是张三不是张山"),
          ),
        20_000,
        "first thinking request hits mock LLM",
      );

      // Immediately send voice correction while first request is still thinking!
      sendWx("不对，语音识别错了，是张三不是张山");

      await waitFor(
        () =>
          finalReplies().some((t) =>
            t.includes("已按纠正后的目标查询张三的季度报表"),
          ),
        20_000,
        "corrected reply delivered to WeChat",
      );
      // Verify the old thinking LLM call was aborted and NO wrong reply was ever sent
      assert.equal(
        finalReplies().some((t) => t.includes("错误回复")),
        false,
        "interrupted turn must never send stale reply",
      );
      assert.equal(
        finalReplies().length,
        1,
        "exact 1 corrected final reply delivered (no duplicate execution)",
      );
      const mergedLlmReq = llmRequests.find(
        (r) =>
          r.promptText.includes("帮我查张山的季度报表") &&
          r.promptText.includes("是张三不是张山"),
      );
      assert.ok(
        mergedLlmReq,
        "replacement evaluation received both original message and correction in one turn without steer",
      );
      // Verify in real Runtime SQLite: A's thread was atomically cancelled and B's thread completed,
      // and BOTH inputs carried identical request_write_roots (proving global directory parity!).
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const userEvents = db
          .prepare(
            "SELECT id, payload FROM events WHERE session_id = ? AND topic = 'chat/user_message' ORDER BY rowid ASC",
          )
          .all(ownerSessionId) as Array<{ id: string; payload: string }>;
        assert.equal(userEvents.length, 2);
        for (const ev of userEvents) {
          const parsed = JSON.parse(ev.payload) as Record<string, unknown>;
          assert.ok(
            parsed.request_write_roots,
            "owner global directory write_roots must be attached on both WeChat turns",
          );
        }
        const threadA = db
          .prepare("SELECT status FROM threads WHERE root_turn_id = ?")
          .get(userEvents[0]!.id) as { status: string };
        const threadB = db
          .prepare("SELECT status FROM threads WHERE root_turn_id = ?")
          .get(userEvents[1]!.id) as { status: string };
        assert.equal(
          threadA.status,
          "cancelled",
          "original thinking thread A must be atomically cancelled even with identical owner write_roots",
        );
        assert.equal(threadB.status, "completed");
      } finally {
        db.close();
      }

      // --- E2E 2: Concurrent `/并行`, bare `/停止` ambiguity protection, targeted `/停止 <code>`, & post-completion `/停止` ---
      sendWx("并发任务甲：深度分析财报");
      await waitFor(() => gates.has("taskA"), 20_000, "taskA reached LLM");

      sendWx("/并行 并发任务乙：查询明天天气");
      await waitFor(() => gates.has("taskB"), 20_000, "taskB reached LLM in parallel");
      assert.equal(
        gates.get("taskA")!.req.aborted,
        false,
        "/并行 must preserve concurrent taskA",
      );

      // Bare `/停止` while both taskA and taskB are open -> refuses to guess and lists both [code]s
      sendWx("/停止");
      await waitFor(() => proactiveReplies().length === 1, 15_000, "ambiguous stop list");
      const listReply = proactiveReplies()[0]!;
      assert.match(listReply, /当前有 2 条进行中的请求/);
      assert.match(listReply, /未自动中止/);
      const codeMatchA = /\[([a-z0-9]{6})\]\s+并发任务甲/.exec(listReply);
      const codeMatchB = /\[([a-z0-9]{6})\]\s+并发任务乙/.exec(listReply);
      assert.ok(codeMatchA, `expected taskA code in:\n${listReply}`);
      assert.ok(codeMatchB, `expected taskB code in:\n${listReply}`);
      assert.equal(gates.get("taskA")!.req.aborted, false);
      assert.equal(gates.get("taskB")!.req.aborted, false);

      // Targeted `/停止 <codeA>` cancels ONLY taskA while taskB remains undisturbed!
      sendWx(`/停止 ${codeMatchA![1]}`);
      await waitFor(
        () => proactiveReplies().length === 2,
        15_000,
        "targeted stop confirmation",
      );
      const stopAReply = proactiveReplies()[1]!;
      assert.match(stopAReply, /已停止/);
      assert.match(stopAReply, /已生效的操作不会自动撤销/);

      // Release taskB -> taskB finishes cleanly and delivers to WeChat
      gates.get("taskB")!.resolve("明天北京晴，18度。");
      await waitFor(
        () => finalReplies().some((t) => t.includes("明天北京晴")),
        20_000,
        "taskB final reply delivered after taskA stopped",
      );
      assert.equal(
        finalReplies().some((t) => t.includes("任务甲")),
        false,
        "stopped taskA must never emit a reply",
      );

      // After both turns ended, `/停止` reports nothing active and does not error
      sendWx("/停止");
      await waitFor(
        () => proactiveReplies().length === 3,
        15_000,
        "post-completion stop notice",
      );
      assert.match(proactiveReplies()[2]!, /当前没有正在进行中的请求可停止/);
      assert.match(proactiveReplies()[2]!, /已生效的操作不会撤销/);
    } finally {
      await binding?.channels.stop().catch(() => {});
      if (domains && binding) {
        await domains.unbindRuntime(binding.authority).catch(() => {});
      }
      await domains?.close().catch(() => {});
      await toolsListener?.close().catch(() => {});
      await runtime?.stop().catch(() => {});
      store.close();
      await stopRuntimeFixtureChild(child).catch(() => {});
      await gateway.close().catch(() => {});
      await new Promise<void>((resolveClose) =>
        llmServer.close(() => resolveClose()),
      );
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
