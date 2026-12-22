import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer, type WebSocket } from "ws";
import { runtimeAgentTools } from "../packages/application/src/agent-tools.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { workInputFormats } from "../packages/application/src/session-io.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { WebSearch } from "../packages/application/src/web-search.js";
import { webSearchPage } from "../packages/application/src/web-search-providers.js";
import { localAccess } from "../packages/core/src/model.js";
import { WebSearchCredentials } from "../packages/platform/src/web-search-credentials.js";

function listenHttp(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("expected ephemeral port"));
        return;
      }
      resolve(addr.port);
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

function encodeMetadataValue(value: unknown): unknown {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number") return { type: "number", value: String(value) };
  if (Array.isArray(value)) {
    return { type: "array", value: value.map(encodeMetadataValue) };
  }
  if (typeof value === "object") {
    return {
      type: "object",
      value: Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, encodeMetadataValue(v)]),
      ),
    };
  }
  return { type: "null" };
}

function encodeStoredMetadataRequest(body: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...body };
  if (body.client_metadata !== undefined) {
    out.client_metadata = encodeMetadataValue(body.client_metadata);
  }
  const message = body.message as
    | { content?: { value?: unknown }; [k: string]: unknown }
    | undefined;
  if (message?.content?.value !== undefined) {
    out.message = {
      ...message,
      content: {
        ...message.content,
        value: encodeMetadataValue(message.content.value),
      },
    };
  }
  return out;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class MockMorphlinkGateway {
  readonly server: http.Server;
  url = "";
  readonly token = "mock-shared-gateway-token-0123456789";
  readonly outbounds: Array<Record<string, unknown>> = [];
  readonly startedAccounts: Array<{ channel: string; externalAccountId: string }> =
    [];
  private sseClients = new Set<http.ServerResponse>();
  private eventSeq = 1;
  private logins = new Map<string, Record<string, unknown>>();
  private loginSeq = 1;

  constructor() {
    this.server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401).end();
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && path === "/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            version: "test",
            supported_channels: ["wechat"],
            active_accounts: this.startedAccounts.length,
          }),
        );
        return;
      }
      if (method === "GET" && path === "/v1/channels") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ channels: [] }));
        return;
      }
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
      if (method === "POST" && path === "/v1/logins") {
        const body = await readHttpJson(req);
        const loginId = `login-sh-${this.loginSeq++}`;
        const snap = {
          login_id: loginId,
          channel: String(body.channel),
          mode: String(body.mode),
          status: "starting",
        };
        this.logins.set(loginId, snap);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap));
        return;
      }
      const loginMatch = /^\/v1\/logins\/([^/]+)$/.exec(path);
      if (loginMatch && method === "GET") {
        const snap = this.logins.get(decodeURIComponent(loginMatch[1]!));
        res.writeHead(snap ? 200 : 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap ?? { error: "not found" }));
        return;
      }
      const accMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)\/(start|stop)$/.exec(
        path,
      );
      if (method === "POST" && accMatch) {
        const channel = decodeURIComponent(accMatch[1]!);
        const externalAccountId = decodeURIComponent(accMatch[2]!);
        if (accMatch[3] === "start") {
          this.startedAccounts.push({ channel, externalAccountId });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (method === "POST" && path === "/v1/outbound/deliveries") {
        const body = await readHttpJson(req);
        const attachmentFiles: Array<{ name: string; bytes: Buffer }> = [];
        if (Array.isArray(body.attachments)) {
          for (const rawPath of body.attachments) {
            if (typeof rawPath === "string") {
              attachmentFiles.push({
                name: rawPath.split("/").pop() ?? "",
                bytes: readFileSync(rawPath),
              });
            }
          }
        }
        this.outbounds.push({
          ...body,
          __readAttachments: attachmentFiles,
        });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            delivery_id: body.delivery_id,
            status: "accepted",
          }),
        );
        if (body.mode !== "typing") {
          queueMicrotask(() => {
            this.pushEvent("delivery_receipt", {
              type: "delivery_receipt",
              delivery_id: body.delivery_id,
              attempt: body.attempt ?? 0,
              channel: body.channel,
              external_account_id: body.external_account_id,
              status: "delivered",
            });
          });
        }
        return;
      }
      res.writeHead(404).end();
    });
  }

  async start() {
    this.url = `http://127.0.0.1:${await listenHttp(this.server)}`;
  }

  async close() {
    for (const res of this.sseClients) res.end();
    this.sseClients.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  pushEvent(eventName: string, payload: Record<string, unknown>) {
    const id = this.eventSeq++;
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) res.write(frame);
  }

  confirmLogin(loginId: string, extra: Record<string, unknown>) {
    const prev = this.logins.get(loginId);
    assert.ok(prev, `missing login ${loginId}`);
    const next = { ...prev, status: "confirmed", ...extra };
    this.logins.set(loginId, next);
    this.pushEvent("login_update", { type: "login_update", ...next });
  }
}

type MockSession = {
  id: string;
  contextId: string;
  boundPrincipals: Set<string>;
  events: Array<Record<string, unknown>>;
  seq: number;
  wsClients: Set<WebSocket>;
  ioClients: Set<http.ServerResponse>;
};

class StrictMockRuntime {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  url = "";
  readonly namespace = "eb708435-905f-41de-ad82-8aaf9d785c46";
  readonly gatewayToken = "gw-shared-token-0123456789";
  readonly operatorToken = "op-shared-token-0123456789";
  readonly sessions = new Map<string, MockSession>();
  readonly receivedMessages: Array<{
    eventId: string;
    sessionId: string;
    principalHeader: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  readonly stagedAttachments = new Map<string, { name: string; bytes: Buffer }>();
  readonly forbiddenReads: Array<{ path: string; principal: string | undefined }> =
    [];
  rejectNextEnqueueStatus: number | null = null;
  private stages = new Map<string, { name: string; chunks: Buffer[] }>();
  private readonly advertisedFormats = workInputFormats.map((f) => ({
    id: f.id,
    version: f.version,
  }));

  constructor() {
    this.server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";
      const callerPrincipal = req.headers["x-morphz-principal"] as
        | string
        | undefined;

      if (method === "GET" && path === "/api/admin/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ model: "test-model", identity_mode: "trusted_gateway" }),
        );
        return;
      }
      if (method === "GET" && path === "/api/admin/inference") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model: "test-model", models: ["test-model"] }));
        return;
      }
      if (method === "GET" && path === "/api/session-io/capabilities") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            enabled: true,
            resources: true,
            client_metadata: true,
            formats: this.advertisedFormats.map((definition) => ({ definition })),
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            sessions: [...this.sessions.values()].map((s) => ({
              id: s.id,
              context_id: s.contextId,
            })),
          }),
        );
        return;
      }
      if (method === "POST" && path === "/api/sessions") {
        const body = await readHttpJson(req);
        const id = String(body.id);
        const mount = body.mount as { context_id: string };
        const sess: MockSession = this.sessions.get(id) ?? {
          id,
          contextId: mount.context_id,
          boundPrincipals: new Set<string>(),
          events: [],
          seq: 0,
          wsClients: new Set<WebSocket>(),
          ioClients: new Set<http.ServerResponse>(),
        };
        if (callerPrincipal) sess.boundPrincipals.add(callerPrincipal);
        this.sessions.set(id, sess);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: sess.id,
            context_id: sess.contextId,
            permission_mode: null,
            sandbox_mode: null,
          }),
        );
        return;
      }

      const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (method === "GET" && sessMatch) {
        const sess = this.sessions.get(decodeURIComponent(sessMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: sess.id,
            context_id: sess.contextId,
            permission_mode: "request_approval",
            sandbox_mode: null,
          }),
        );
        return;
      }

      const policyMatch = /^\/api\/sessions\/([^/]+)\/policy$/.exec(path);
      if (method === "PATCH" && policyMatch) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      const principalMatch = /^\/api\/sessions\/([^/]+)\/principal$/.exec(path);
      if (principalMatch) {
        const sess = this.sessions.get(decodeURIComponent(principalMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (method === "POST") {
          if (callerPrincipal) sess.boundPrincipals.add(callerPrincipal);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              session: { id: sess.id, context_id: sess.contextId },
              bound: true,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            principal_id: callerPrincipal,
            session_id: sess.id,
            context_id: sess.contextId,
            capabilities: ["session_turn_control", "session_schedules"],
          }),
        );
        return;
      }

      const ioStreamMatch = /^\/api\/sessions\/([^/]+)\/io\/stream$/.exec(path);
      if (method === "GET" && ioStreamMatch) {
        const sess = this.sessions.get(decodeURIComponent(ioStreamMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (callerPrincipal && !sess.boundPrincipals.has(callerPrincipal)) {
          this.forbiddenReads.push({ path, principal: callerPrincipal });
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        res.write(
          `event: stream.opened\ndata: ${JSON.stringify({ type: "stream.opened", session_id: sess.id })}\n\n`,
        );
        sess.ioClients.add(res);
        req.on("close", () => sess.ioClients.delete(res));
        return;
      }

      const stageInitMatch =
        /^\/api\/sessions\/([^/]+)\/attachment-stages$/.exec(path);
      if (method === "POST" && stageInitMatch) {
        const body = await readHttpJson(req);
        const stageId = String(body.stage_id);
        this.stages.set(stageId, { name: String(body.name), chunks: [] });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            stage_id: stageId,
            status: "uploading",
            offset: 0,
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
        const stage = this.stages.get(stageId);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const joined = Buffer.concat(chunks);
        if (stage) {
          stage.chunks.push(joined);
          this.stagedAttachments.set(stageId, {
            name: stage.name,
            bytes: Buffer.concat(stage.chunks),
          });
        }
        const sha256 = createHash("sha256").update(joined).digest("hex");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            stage_id: stageId,
            status: "ready",
            offset: joined.length,
            sha256,
          }),
        );
        return;
      }

      const ioMsgMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(path);
      if (method === "POST" && ioMsgMatch) {
        const sessId = decodeURIComponent(ioMsgMatch[1]!);
        const sess = this.sessions.get(sessId);
        assert.ok(sess, `missing session ${sessId}`);
        if (this.rejectNextEnqueueStatus !== null) {
          const code = this.rejectNextEnqueueStatus;
          this.rejectNextEnqueueStatus = null;
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "forced failure" } }));
          return;
        }
        const body = await readHttpJson(req);
        if (callerPrincipal && !sess.boundPrincipals.has(callerPrincipal)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "principal_not_bound" }));
          return;
        }
        const eventId = `evt_${randomUUID().slice(0, 12)}`;
        this.receivedMessages.push({
          eventId,
          sessionId: sessId,
          principalHeader: callerPrincipal,
          body,
        });
        const rootEvent = {
          id: eventId,
          timestamp: new Date().toISOString(),
          actor: "Session-Client",
          topic: "chat/user_message",
          type: "session_message",
          sequence: ++sess.seq,
          payload: {
            session_id: sessId,
            context_id: sess.contextId,
            principal_id: callerPrincipal,
            client_message_id: body.client_message_id,
            session_io: { request: encodeStoredMetadataRequest(body) },
          },
        };
        this.emitSessionEvent(sess, rootEvent);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, event_id: eventId }));
        return;
      }

      const inputSourceMatch =
        /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)\/input-source$/.exec(path);
      if (method === "GET" && inputSourceMatch) {
        const sessId = decodeURIComponent(inputSourceMatch[1]!);
        const threadId = decodeURIComponent(inputSourceMatch[2]!);
        const sess = this.sessions.get(sessId);
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (callerPrincipal && !sess.boundPrincipals.has(callerPrincipal)) {
          this.forbiddenReads.push({ path, principal: callerPrincipal });
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        const inputEvent = [...sess.events]
          .reverse()
          .find((e) => e.topic === "chat/user_message");
        if (!inputEvent) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "no_input_event" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            thread: {
              id: threadId,
              session_id: sessId,
              context_id: sess.contextId,
              root_turn_id: inputEvent.id,
              initiating_principal_id:
                (inputEvent.payload as Record<string, unknown>).principal_id ??
                null,
              agent_id: "agent-default",
            },
            source: {
              kind: "input",
              input_event: inputEvent,
              root_thread_id: threadId,
            },
          }),
        );
        return;
      }

      const eventDetailMatch =
        /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(path);
      if (method === "GET" && eventDetailMatch) {
        const sess = this.sessions.get(decodeURIComponent(eventDetailMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (callerPrincipal && !sess.boundPrincipals.has(callerPrincipal)) {
          this.forbiddenReads.push({ path, principal: callerPrincipal });
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        const event = sess.events.find(
          (e) => e.id === decodeURIComponent(eventDetailMatch[2]!),
        );
        if (!event) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        const root =
          (event.payload as Record<string, unknown>).root_turn_id ?? event.id;
        const inputEvent =
          sess.events.find(
            (e) => e.id === root && e.topic === "chat/user_message",
          ) ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ event, input_event: inputEvent }));
        return;
      }

      const eventsListMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      if (method === "GET" && eventsListMatch) {
        const sess = this.sessions.get(decodeURIComponent(eventsListMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        if (callerPrincipal && !sess.boundPrincipals.has(callerPrincipal)) {
          this.forbiddenReads.push({ path, principal: callerPrincipal });
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        const afterSeq = Number(
          reqUrl.searchParams.get("after_sequence") ?? "NaN",
        );
        if (Number.isFinite(afterSeq)) {
          const limit = Number(reqUrl.searchParams.get("limit") ?? 100);
          const events = sess.events
            .filter((e) => Number(e.sequence) > afterSeq)
            .slice(0, limit);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ events }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            latest_sequence: sess.seq > 0 ? sess.seq : null,
            events: sess.events.slice(-1),
          }),
        );
        return;
      }

      const turnSourceMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/source$/.exec(path);
      if (method === "GET" && turnSourceMatch) {
        const sess = this.sessions.get(decodeURIComponent(turnSourceMatch[1]!));
        const rootId = decodeURIComponent(turnSourceMatch[2]!);
        const inputEvent = sess?.events.find((e) => e.id === rootId) ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ input_event: inputEvent }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    this.wss = new WebSocketServer({ server: this.server, path: "/ws" });
    this.wss.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const sessId = reqUrl.searchParams.get("session_id");
      if (sessId) {
        const sess = this.sessions.get(sessId);
        sess?.wsClients.add(ws);
        ws.on("close", () => sess?.wsClients.delete(ws));
      }
    });
  }

  async start() {
    this.url = `http://127.0.0.1:${await listenHttp(this.server)}`;
  }

  async close() {
    for (const sess of this.sessions.values()) {
      for (const r of sess.ioClients) r.end();
      for (const w of sess.wsClients) w.terminate();
    }
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  emitSessionEvent(sess: MockSession, event: Record<string, unknown>) {
    sess.events.push(event);
    const { sequence: _omit, ...wsEvent } = event;
    const frame = JSON.stringify(wsEvent);
    for (const ws of sess.wsClients) {
      if (ws.readyState === ws.OPEN) ws.send(frame);
    }
  }

  emitReply(sessionId: string, rootEventId: string, text: string) {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: `reply_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      topic: "chat/reply",
      type: "reply",
      sequence: seq,
      payload: {
        session_id: sessionId,
        root_turn_id: rootEventId,
        text,
        model_output_visibility: "public",
      },
    });
  }
}

test("共享成员微信端到端：真实装配鉴权、统一sessionId、附件归属、重启恢复监听、暂停拦截与入队失败结束typing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-shared-e2e-"));
  const gateway = new MockMorphlinkGateway();
  const runtimeMock = new StrictMockRuntime();
  await gateway.start();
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
    },
  });
  let agentBinding = domains.bindRuntime(runtime);
  const app = new Application(store, {
    runtime,
    channels: domains.channels,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    profiles: domains.profiles,
    workspaceChanges: domains.workspaceChanges,
    notifications: domains.notifications,
    cognitiveApps: domains.cognitiveApps,
  }).session(localAccess);

  try {
    // 1. Create shared member and bind shared_invitee WeChat account via QR flow.
    const member = await app.sharingMembersCreate({
      displayName: "测试好友",
      relationshipLabel: "朋友",
    });

    const platformDb = new DatabaseSync(join(dir, "platform.sqlite"), {
      readOnly: true,
    });
    const memberRow = platformDb
      .prepare(
        "SELECT member_principal_id, dialogue_project_id, dialogue_conversation_id FROM shared_members WHERE member_id = ?",
      )
      .get(member.memberId) as {
      member_principal_id: string;
      dialogue_project_id: string;
      dialogue_conversation_id: string;
    };
    platformDb.close();

    const login = await app.sharingChannelsWechatStart({
      memberId: member.memberId,
    });
    const friendPeerId = "wx_friend_peer_001@im.wechat";
    const friendExternalAccountId = "wx_friend_ext_001@im.wechat";
    gateway.confirmLogin(login.loginId, {
      external_account_id: friendExternalAccountId,
      owner_peer_id: friendPeerId,
      display_name: "测试好友微信",
      credential_file: "wechat/friend_001.json",
    });

    await waitFor(
      () =>
        gateway.startedAccounts.some(
          (a) => a.externalAccountId === friendExternalAccountId,
        ),
      "shared invitee account started",
    );

    // 2. Send inbound text + PNG attachment from friend.
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const attFile = join(dir, "friend.png");
    writeFileSync(attFile, pngBytes);

    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: friendExternalAccountId,
      external_message_id: "wx_msg_1",
      chat_kind: "dm",
      peer_id: friendPeerId,
      peer_name: "测试好友",
      text: "你好，这是我发的测试消息",
      attachments: [
        {
          name: "friend.png",
          media_type: "image/png",
          data_base64: pngBytes.toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-turn-1",
    });

    await waitFor(
      () => runtimeMock.receivedMessages.length === 1,
      "first shared message reached Runtime",
    );
    const firstMsg = runtimeMock.receivedMessages[0]!;
    const expectedSessionId = runtime.channelSessionId(
      memberRow.dialogue_project_id,
      memberRow.dialogue_conversation_id,
    );
    assert.equal(firstMsg.sessionId, expectedSessionId);

    const expectedSharedPrincipal = runtime.principalId(
      memberRow.member_principal_id,
    );
    const ownerRuntimePrincipal = runtime.principalId(localAccess.principalId);
    assert.equal(firstMsg.principalHeader, expectedSharedPrincipal);
    assert.notEqual(firstMsg.principalHeader, ownerRuntimePrincipal);

    const sess = runtimeMock.sessions.get(expectedSessionId)!;
    assert.equal(sess.contextId, `mw-context-${runtimeMock.namespace}`);
    assert.equal(sess.boundPrincipals.has(expectedSharedPrincipal), true);
    assert.equal(sess.boundPrincipals.has(ownerRuntimePrincipal), false);
    assert.equal(runtimeMock.stagedAttachments.size, 1);

    // Emit Runtime reply and verify WeChat receives typing -> final_reply.
    await waitFor(
      () => sess.wsClients.size > 0 && sess.ioClients.size > 0,
      "observer WebSocket and IO stream attached before reply",
    );
    runtimeMock.emitReply(expectedSessionId, firstMsg.eventId, "你好！我收到你的图片和消息了。");

    await waitFor(
      () =>
        gateway.outbounds.some(
          (o) =>
            o.mode === "final_reply" &&
            o.peer_id === friendPeerId &&
            String(o.text).includes("我收到你的图片和消息了"),
        ),
      `first reply delivered to friend WeChat (outbounds=${JSON.stringify(gateway.outbounds)}, forbidden=${JSON.stringify(runtimeMock.forbiddenReads)})`,
    );
    assert.ok(
      gateway.outbounds.some(
        (o) => o.mode === "typing" && o.peer_id === friendPeerId,
      ),
    );
    assert.equal(runtimeMock.forbiddenReads.length, 0);

    // 3. Simulate restart recovery (stop and re-bind ChannelRouter without re-scanning QR).
    await domains.unbindRuntime(agentBinding.authority);
    agentBinding = domains.bindRuntime(runtime);
    await agentBinding.channels.start();
    await waitFor(
      () =>
        gateway.startedAccounts.filter(
          (a) => a.externalAccountId === friendExternalAccountId,
        ).length >= 2,
      "shared invitee account restarted by ChannelRouter.start()",
    );

    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: friendExternalAccountId,
      external_message_id: "wx_msg_2",
      chat_kind: "dm",
      peer_id: friendPeerId,
      peer_name: "测试好友",
      text: "重启后还能回复吗？",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-2",
    });

    await waitFor(
      () => runtimeMock.receivedMessages.length === 2,
      "post-restart message reached Runtime",
    );
    const secondMsg = runtimeMock.receivedMessages[1]!;
    assert.equal(secondMsg.sessionId, expectedSessionId);
    assert.equal(secondMsg.principalHeader, expectedSharedPrincipal);

    runtimeMock.emitReply(expectedSessionId, secondMsg.eventId, "重启后依然正常回复！");
    await waitFor(
      () =>
        gateway.outbounds.some(
          (o) =>
            o.mode === "final_reply" &&
            String(o.text).includes("重启后依然正常回复"),
        ),
      "post-restart reply delivered",
    );
    assert.equal(runtimeMock.forbiddenReads.length, 0);

    // 4. Enqueue failure must clear typing indicator with error_notice.
    const originalEnqueue = runtime.enqueuePlatformInput.bind(runtime);
    runtime.enqueuePlatformInput = async () => {
      throw new Error("forced enqueue failure");
    };
    try {
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: friendExternalAccountId,
        external_message_id: "wx_msg_3",
        chat_kind: "dm",
        peer_id: friendPeerId,
        peer_name: "测试好友",
        text: "触发入队失败测试",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-3",
      });
      await waitFor(
        () =>
          gateway.outbounds.some(
            (o) =>
              o.mode === "error_notice" &&
              o.peer_id === friendPeerId &&
              o.reply_to_message_id === "gw-turn-3",
          ),
        "error_notice sent after enqueue failure to clear typing",
      );
    } finally {
      runtime.enqueuePlatformInput = originalEnqueue;
    }

    // 5. Pausing shared member blocks further inbound messages immediately.
    await app.sharingMembersPause({ memberId: member.memberId });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: friendExternalAccountId,
      external_message_id: "wx_msg_4",
      chat_kind: "dm",
      peer_id: friendPeerId,
      peer_name: "测试好友",
      text: "暂停后发的消息",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-4",
    });
    await waitFor(
      () =>
        gateway.outbounds.some(
          (o) =>
            o.mode === "proactive_text" &&
            String(o.text).includes("暂时停用"),
        ),
      "paused member notice sent",
    );
    assert.equal(runtimeMock.receivedMessages.length, 2);
  } finally {
    await domains.unbindRuntime(agentBinding.authority).catch(() => {});
    await domains.close().catch(() => {});
    await runtime.stop().catch(() => {});
    await runtimeMock.close().catch(() => {});
    await gateway.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("共享成员公网搜索开关、生成附件/原附件回发微信及严格越权隔离", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-shared-tools-e2e-"));
  const gateway = new MockMorphlinkGateway();
  const runtimeMock = new StrictMockRuntime();
  await gateway.start();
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
  const searchCredentialsKey = Buffer.alloc(32, 0x5a).toString("hex");
  const domains = await openApplicationDomainsHost(dir, store, undefined, {
    searchCredentialsKey,
    channels: {
      externalEndpoint: {
        transport: "tcp",
        url: gateway.url,
        token: gateway.token,
      },
    },
  });
  const agentBinding = domains.bindRuntime(runtime);
  await runtime.tick();

  const secretSearchKey = "tvly-secret-owner-key-should-never-leak-123456";
  const credentials = new WebSearchCredentials(dir, searchCredentialsKey);
  const webSearchCalls: Array<{ provider: string; query: string; limit: number }> = [];
  const webSearch = new WebSearch(
    domains.content.platform,
    credentials,
    async (provider, key, query, limit) => {
      assert.equal(key, secretSearchKey);
      webSearchCalls.push({ provider, query, limit });
      return webSearchPage(provider, "ok", [
        { title: "Morphz Doc", url: "https://morphz.ai", snippet: "ok result" },
      ]);
    },
  );
  const app = new Application(store, {
    runtime,
    channels: domains.channels,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    profiles: domains.profiles,
    workspaceChanges: domains.workspaceChanges,
    notifications: domains.notifications,
    cognitiveApps: domains.cognitiveApps,
    webSearch: { authority: domains.webSearch.authority, service: webSearch },
  }).session(localAccess);

  const hostToken = "host-tools-shared-test-token-0123456789";
  const agentTools = runtimeAgentTools(
    runtime,
    hostToken,
    {
      authority: agentBinding.authority,
      work: domains.work.service,
      content: domains.content,
      profile: domains.profiles.service,
      reader: domains.reader.service,
      cognitiveApps: domains.cognitiveApps.service,
    },
    {
      bookmarkDomain: {
        authority: agentBinding.authority,
        service: domains.browser.service,
      },
      webSearch,
      channelOutboundAttachments: agentBinding.channels.outboundAttachmentBridge(),
    },
  );
  const authHeader = `Bearer ${hostToken}`;
  assert.equal(agentTools.authenticate(authHeader), true);
  const callHost = async (
    toolArgs: Record<string, unknown>,
    invocation: Record<string, unknown>,
  ): Promise<unknown> =>
    agentTools.call({
      protocol: 1,
      tool: "host_morphz",
      arguments: toolArgs,
      invocation,
    });

  try {
    // Owner configures and enables Exa web search.
    const savedKey = await app.updateWebSearchSettings({
      action: "save-key",
      commandId: randomUUID(),
      provider: "exa",
      apiKey: secretSearchKey,
      expectedRevision: 0,
    });
    await app.updateWebSearchSettings({
      action: "toggle",
      commandId: randomUUID(),
      provider: "exa",
      enabled: true,
      expectedRevision: savedKey.revision,
    });

    // Create shared member and bind WeChat.
    const member = await app.sharingMembersCreate({
      displayName: "小张",
      relationshipLabel: "朋友",
    });
    assert.equal(member.permissions.allowWebSearch, true);

    // Simulate a legacy DB row missing allowWebSearch -> must default to true.
    const platformDb = new DatabaseSync(join(dir, "platform.sqlite"));
    platformDb
      .prepare(
        "UPDATE shared_members SET permissions_json = ? WHERE member_id = ?",
      )
      .run(
        JSON.stringify({
          allowWorkspaceTools: false,
          allowDocuments: false,
          allowCognitionUi: false,
        }),
        member.memberId,
      );
    const memberRow = platformDb
      .prepare(
        "SELECT member_principal_id, dialogue_project_id, dialogue_conversation_id FROM shared_members WHERE member_id = ?",
      )
      .get(member.memberId) as {
      member_principal_id: string;
      dialogue_project_id: string;
      dialogue_conversation_id: string;
    };
    platformDb.close();

    const login = await app.sharingChannelsWechatStart({
      memberId: member.memberId,
    });
    const friendPeerId = "wx_tools_peer@im.wechat";
    const friendExternalAccountId = "wx_tools_ext@im.wechat";
    gateway.confirmLogin(login.loginId, {
      external_account_id: friendExternalAccountId,
      owner_peer_id: friendPeerId,
      display_name: "小张微信",
      credential_file: "wechat/tools_001.json",
    });
    await waitFor(
      () =>
        gateway.startedAccounts.some(
          (a) => a.externalAccountId === friendExternalAccountId,
        ),
      "shared invitee account started",
    );

    // Send inbound message with PNG attachment.
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: friendExternalAccountId,
      external_message_id: "wx_tools_msg_1",
      chat_kind: "dm",
      peer_id: friendPeerId,
      peer_name: "小张",
      text: "帮我搜一下 morphz 并整理报告发我",
      attachments: [
        {
          name: "ref.png",
          media_type: "image/png",
          data_base64: validPng.toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-tools-turn-1",
    });

    await waitFor(
      () => runtimeMock.receivedMessages.length === 1,
      "inbound message reached Runtime",
    );
    const msg = runtimeMock.receivedMessages[0]!;
    const sharedRuntimePrincipal = runtime.principalId(
      memberRow.member_principal_id,
    );
    const sess = runtimeMock.sessions.get(msg.sessionId)!;
    const inboundEvent = sess.events.find((e) => e.id === msg.eventId)!;
    const inboundContent = (
      inboundEvent.payload as {
        session_io: { request: { message: { content: { value: { value: { attachments?: { value: Array<{ value: { asset_id?: { value: string }; assetId?: { value: string } } }> } } } } } } };
      }
    ).session_io.request.message.content.value.value;
    const rawAtt = inboundContent.attachments?.value[0]?.value;
    const inboundAssetId = rawAtt?.asset_id?.value ?? rawAtt?.assetId?.value;

    const makeInvocation = (suffix: string) => ({
      job_id: `job-${suffix}`,
      tool_call_id: `call-${suffix}`,
      session_id: msg.sessionId,
      context_id: sess.contextId,
      principal_id: sharedRuntimePrincipal,
      agent_id: "agent-default",
      thread_id: `thread-${suffix}`,
      target_id: "target-default",
    });

    // 1. Web search defaults to ON (even for legacy row without allowWebSearch).
    const sourcesOn = (await callHost(
      { action: "native-search-sources", sources: { protocol: 1 } },
      makeInvocation("search-src-on"),
    )) as { protocol: number; sources: string[] };
    assert.deepEqual(sourcesOn.sources, ["host:exa"]);

    const searchOn = (await callHost(
      {
        action: "native-search",
        search: { protocol: 1, source: "host:exa", query: "morphz", limit: 3 },
      },
      makeInvocation("search-on"),
    )) as { status: string; hits: Array<{ title: string }> };
    assert.equal(searchOn.status, "ok");
    assert.equal(searchOn.hits[0]?.title, "Morphz Doc");
    assert.ok(!JSON.stringify(searchOn).includes(secretSearchKey));
    assert.equal(webSearchCalls.length, 1);

    // 2. Toggle allowWebSearch OFF -> immediately returns [] and status: "disabled".
    const disabledMember = await app.sharingMembersUpdate({
      memberId: member.memberId,
      permissions: { allowWebSearch: false },
      expectedRevision: member.revision,
    });
    assert.equal(disabledMember.permissions.allowWebSearch, false);

    const sourcesOff = (await callHost(
      { action: "native-search-sources", sources: { protocol: 1 } },
      makeInvocation("search-src-off"),
    )) as { protocol: number; sources: string[] };
    assert.deepEqual(sourcesOff.sources, []);

    const searchOff = (await callHost(
      {
        action: "native-search",
        search: { protocol: 1, source: "host:exa", query: "morphz", limit: 3 },
      },
      makeInvocation("search-off"),
    )) as { status: string; hits: unknown[] };
    assert.equal(searchOff.status, "disabled");
    assert.deepEqual(searchOff.hits, []);
    assert.equal(webSearchCalls.length, 1);

    // 3. Toggle back ON -> immediately restored.
    await app.sharingMembersUpdate({
      memberId: member.memberId,
      permissions: { allowWebSearch: true },
      expectedRevision: disabledMember.revision,
    });
    const sourcesRestored = (await callHost(
      { action: "native-search-sources", sources: { protocol: 1 } },
      makeInvocation("search-src-restored"),
    )) as { sources: string[] };
    assert.deepEqual(sourcesRestored.sources, ["host:exa"]);

    // 4. operations.list exposes ONLY channels.attach-reply.
    const listedOps = (await callHost(
      {
        action: "operations",
        operations: { action: "list", limit: 50 },
      },
      makeInvocation("ops-list"),
    )) as { total: number; operations: Array<{ id: string }> };
    assert.equal(listedOps.total, 1);
    assert.deepEqual(
      listedOps.operations.map((op) => op.id),
      ["channels.attach-reply"],
    );

    // 5. Security negative tests: ALL other host_morphz actions and non-generated/attachment sources are forbidden.
    for (const [label, args] of [
      ["work-task", { action: "work-task", workTask: { action: "list" } }],
      ["read-input", { action: "read-input" }],
      ["bookmarks", { action: "bookmarks", bookmarks: { action: "list" } }],
      [
        "reader",
        { action: "reader", reader: { action: "catalog", offset: 0, limit: 10 } },
      ],
      ["cognitive", { action: "cognitive", cognitive: { action: "list" } }],
      [
        "collaborators",
        { action: "collaborators", collaborators: { action: "list" } },
      ],
      [
        "ops-schema",
        { action: "operations", operations: { action: "schema", field: "script" } },
      ],
      [
        "ops-work-tasks",
        {
          action: "operations",
          operations: { action: "invoke", operationId: "work-tasks.list", parameters: {} },
        },
      ],
      [
        "native-read",
        {
          action: "native-read",
          read: {
            protocol: 1,
            ref: { source: "host:morphz-objects", id: "doc-1", revision: "1" },
            view: "text",
            select: { offset: 0, limit: 100 },
            cursor: null,
          },
        },
      ],
    ] as const) {
      await assert.rejects(
        () => callHost(args, makeInvocation(`deny-${label}`)),
        (err: unknown) => (err as { code?: string })?.code === "forbidden",
        `expected forbidden for ${label}`,
      );
    }

    for (const [label, source] of [
      ["workspace", { kind: "workspace", path: "secret.txt" }],
      ["directory", { kind: "directory", grantId: "g1", path: "secret.txt" }],
      ["document", { kind: "document", artifactId: "doc-1", revision: 1 }],
      ["reader", { kind: "reader", artifactId: "book-1", revision: 1 }],
    ] as const) {
      await assert.rejects(
        () =>
          callHost(
            {
              action: "operations",
              operations: {
                action: "invoke",
                operationId: "channels.attach-reply",
                parameters: { source, filename: "out.txt" },
              },
            },
            makeInvocation(`deny-src-${label}`),
          ),
        (err: unknown) => (err as { code?: string })?.code === "forbidden",
        `expected forbidden for attach source ${label}`,
      );
    }

    // Executable extension & forged PNG header rejected.
    await assert.rejects(
      () =>
        callHost(
          {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                source: { kind: "generated", encoding: "utf8", content: "echo hi" },
                filename: "bad.sh",
              },
            },
          },
          makeInvocation("bad-ext"),
        ),
      (err: unknown) => (err as { code?: string })?.code === "invalid",
    );
    await assert.rejects(
      () =>
        callHost(
          {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                source: {
                  kind: "generated",
                  encoding: "base64",
                  content: Buffer.from("not-a-png").toString("base64"),
                },
                filename: "fake.png",
              },
            },
          },
          makeInvocation("bad-png"),
        ),
      (err: unknown) => (err as { code?: string })?.code === "invalid",
    );

    // 6. Stage generated utf8 Markdown + generated base64 PNG (+ own inbound attachment if present).
    const mdText = "# 搜索整理报告\n\n已找到 Morphz 文档。";
    const stagedMd = (await callHost(
      {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "channels.attach-reply",
          parameters: {
            source: { kind: "generated", encoding: "utf8", content: mdText },
            filename: "report.md",
          },
        },
      },
      makeInvocation("gen-md"),
    )) as { ok: boolean; attachment: { name: string } };
    assert.equal(stagedMd.ok, true);
    assert.equal(stagedMd.attachment.name, "report.md");

    const stagedPng = (await callHost(
      {
        action: "operations",
        operations: {
          action: "invoke",
          operationId: "channels.attach-reply",
          parameters: {
            source: {
              kind: "generated",
              encoding: "base64",
              content: validPng.toString("base64"),
            },
            filename: "summary.png",
          },
        },
      },
      makeInvocation("gen-png"),
    )) as { ok: boolean; attachment: { name: string } };
    assert.equal(stagedPng.ok, true);
    assert.equal(stagedPng.attachment.name, "summary.png");

    if (inboundAssetId) {
      const stagedInbound = (await callHost(
        {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              source: { kind: "attachment", assetId: inboundAssetId },
            },
          },
        },
        makeInvocation("own-att"),
      )) as { ok: boolean };
      assert.equal(stagedInbound.ok, true);
    }

    await waitFor(
      () => sess.wsClients.size > 0 && sess.ioClients.size > 0,
      "observer streams attached",
    );
    runtimeMock.emitReply(msg.sessionId, msg.eventId, "这是为你整理的报告和图片！");

    await waitFor(
      () =>
        gateway.outbounds.some(
          (o) => o.mode === "final_reply" && o.peer_id === friendPeerId,
        ),
      "final reply with generated attachments dispatched",
    );
    const finalOutbound = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.peer_id === friendPeerId,
    ) as { __readAttachments: Array<{ name: string; bytes: Buffer }> };
    const sentByName = new Map(
      finalOutbound.__readAttachments.map((f) => [f.name, f.bytes]),
    );
    assert.equal(sentByName.get("report.md")?.toString("utf8"), mdText);
    assert.deepEqual(sentByName.get("summary.png"), validPng);

    // 7. Pausing shared member immediately forbids web search and outbound attachment calls.
    await app.sharingMembersPause({ memberId: member.memberId });
    await assert.rejects(
      () =>
        callHost(
          { action: "native-search-sources", sources: { protocol: 1 } },
          makeInvocation("paused-search"),
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      () =>
        callHost(
          {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                source: { kind: "generated", encoding: "utf8", content: "paused" },
                filename: "paused.txt",
              },
            },
          },
          makeInvocation("paused-attach"),
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
    );
  } finally {
    await domains.unbindRuntime(agentBinding.authority).catch(() => {});
    await domains.close().catch(() => {});
    await runtime.stop().catch(() => {});
    await runtimeMock.close().catch(() => {});
    await gateway.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
