import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { createAppServer } from "../apps/service/src/http.js";
import { Application } from "../packages/application/src/application.js";
import { runtimeAgentTools } from "../packages/application/src/agent-tools.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  ChannelGatewaySupervisor,
  selectGatewaySocketPath,
} from "../packages/application/src/channel-gateway-supervisor.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { workInputFormats } from "../packages/application/src/session-io.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  channelAccountViewSchema,
  channelDeliveryViewSchema,
  channelLiveEventSchema,
  type ChannelAccountView,
  type ChannelLoginSnapshot,
} from "../packages/core/src/channels.js";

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

async function readHttpJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

class MockMorphlinkGateway {
  readonly server: http.Server;
  url = "";
  readonly token = "mock-gateway-token-0123456789abcdef";
  readonly startedAccounts: Array<{ channel: string; externalAccountId: string }> = [];
  readonly stoppedAccounts: Array<{ channel: string; externalAccountId: string }> = [];
  readonly deletedAccounts: Array<{ channel: string; externalAccountId: string }> = [];
  readonly outbounds: Array<Record<string, unknown>> = [];
  runningAccounts = new Set<string>();
  rejectNextOutboundAs409 = false;
  autoEmitDeliveryReceipt = true;
  nextAcceptance: "wrong-id" | "disconnect" | null = null;
  rejectNextSubscription = false;
  readonly cursors: string[] = [];

  private sseClients = new Set<http.ServerResponse>();
  private eventSeq = 1;
  private logins = new Map<string, Record<string, unknown>>();
  private loginSeq = 1;

  constructor() {
    this.server = http.createServer(async (req, res) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${this.token}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.headers["transfer-encoding"]) {
        res.writeHead(411, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "chunked unsupported" }));
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && path === "/v1/events") {
        this.cursors.push(String(req.headers["last-event-id"] ?? ""));
        if (this.rejectNextSubscription) {
          this.rejectNextSubscription = false;
          res.writeHead(503).end();
          return;
        }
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
        const loginId = `login-mock-${this.loginSeq++}`;
        const channel = String(body.channel);
        const mode = String(body.mode);
        const creds = (body.credentials ?? {}) as Record<string, unknown>;
        let snap: Record<string, unknown>;
        if (channel === "feishu" && mode === "qr") {
          snap = {
            login_id: loginId,
            channel,
            mode,
            status: "qr_ready",
            qr_url: "https://example.test/qr/feishu-1",
            expires_in_secs: 300,
          };
        } else if (channel === "telegram" && mode === "credentials") {
          snap = {
            login_id: loginId,
            channel,
            mode,
            status: "confirmed",
            external_account_id: `tg_${String(creds.bot_token ?? "token").slice(0, 8)}`,
            display_name: "MockTG",
            credential_file: "telegram/tg_bot.json",
          };
        } else {
          snap = { login_id: loginId, channel, mode, status: "starting" };
        }
        this.logins.set(loginId, snap);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap));
        queueMicrotask(() => {
          this.pushEvent("login_update", { type: "login_update", ...snap });
        });
        return;
      }

      const loginMatch = /^\/v1\/logins\/([^/]+)$/.exec(path);
      if (loginMatch) {
        const snap = this.logins.get(decodeURIComponent(loginMatch[1]!));
        if (!snap) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        if (method === "DELETE") {
          const cancelled = { ...snap, status: "cancelled" };
          this.logins.set(String(snap.login_id), cancelled);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(cancelled));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(snap));
        return;
      }

      const accStartMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)\/(start|stop)$/.exec(path);
      if (method === "POST" && accStartMatch) {
        const channel = decodeURIComponent(accStartMatch[1]!);
        const extId = decodeURIComponent(accStartMatch[2]!);
        const op = accStartMatch[3]!;
        if (op === "start") {
          this.startedAccounts.push({ channel, externalAccountId: extId });
          this.runningAccounts.add(`${channel}:${extId}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ started: true }));
          queueMicrotask(() => {
            this.pushEvent("account_status", {
              type: "account_status",
              channel,
              external_account_id: extId,
              status: "online",
            });
          });
        } else {
          this.stoppedAccounts.push({ channel, externalAccountId: extId });
          this.runningAccounts.delete(`${channel}:${extId}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stopped: true }));
        }
        return;
      }

      const accDelMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)$/.exec(path);
      if (method === "DELETE" && accDelMatch) {
        const channel = decodeURIComponent(accDelMatch[1]!);
        const extId = decodeURIComponent(accDelMatch[2]!);
        this.deletedAccounts.push({ channel, externalAccountId: extId });
        this.runningAccounts.delete(`${channel}:${extId}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }

      if (method === "POST" && path === "/v1/outbound/deliveries") {
        const body = await readHttpJson(req);
        this.outbounds.push(body);
        if (this.nextAcceptance) {
          const mode = this.nextAcceptance;
          this.nextAcceptance = null;
          if (mode === "disconnect") res.destroy();
          else res.writeHead(202).end(JSON.stringify({ accepted: true, delivery_id: "different" }));
          return;
        }
        if (this.rejectNextOutboundAs409) {
          this.rejectNextOutboundAs409 = false;
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "account_not_running" }));
          return;
        }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ accepted: true, delivery_id: body.delivery_id }),
        );
        if (
          this.autoEmitDeliveryReceipt &&
          (body.mode === "final_reply" || body.mode === "error_notice")
        ) {
          queueMicrotask(() => {
            this.pushEvent("delivery_receipt", {
              type: "delivery_receipt",
              delivery_id: body.delivery_id,
              attempt: body.attempt,
              channel: body.channel,
              external_account_id: body.external_account_id,
              status: "delivered",
            });
          });
        }
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  }

  async start() {
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close() {
    for (const res of this.sseClients) res.end();
    this.sseClients.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  disconnectSubscribers() {
    for (const res of this.sseClients) res.end();
  }

  pushEvent(eventName: string, payload: Record<string, unknown>) {
    const id = this.eventSeq++;
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.sseClients) {
      res.write(frame);
    }
  }

  confirmLogin(loginId: string, extra: Record<string, unknown>) {
    const prev = this.logins.get(loginId);
    assert.ok(prev, `missing login ${loginId}`);
    const next = {
      ...prev,
      status: "confirmed",
      ...extra,
    };
    this.logins.set(loginId, next);
    this.pushEvent("login_update", { type: "login_update", ...next });
  }
}

class MockMorphzRuntime {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  url = "";
  readonly namespace = "ns12345678";
  readonly gatewayToken = "gw-token-abcdef0123456789";
  readonly operatorToken = "op-token-abcdef0123456789";
  capabilitiesRequests = 0;
  eventsAfterSeqRequests = 0;
  readonly advertisedFormats: Array<{ id: string; version: string }>;
  readonly receivedMessages: Array<{
    eventId: string;
    sessionId: string;
    principalHeader: string | undefined;
    principalNameHeader: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  readonly stagedAttachments = new Map<string, { name: string; bytes: Buffer }>();
  stageRequests = 0;
  private sessions = new Map<
    string,
    {
      id: string;
      context_id: string;
      events: Array<Record<string, unknown>>;
      seq: number;
      wsClients: Set<WebSocket>;
      ioClients: Set<http.ServerResponse>;
    }
  >();
  private stages = new Map<
    string,
    { name: string; expectedSize: number; offset: number; chunks: Buffer[] }
  >();

  constructor(options?: { advertiseChannelV17?: boolean }) {
    this.advertisedFormats = workInputFormats
      .filter((format) => options?.advertiseChannelV17 || format.version !== "17")
      .map((format) => ({ id: format.id, version: format.version }));
    this.server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && path === "/api/admin/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "test-model",
            identity_mode: "trusted_gateway",
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/admin/inference") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "test-model",
            models: ["test-model"],
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/session-io/capabilities") {
        this.capabilitiesRequests += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            enabled: true,
            resources: true,
            client_metadata: true,
            formats: this.advertisedFormats.map((definition) => ({
              definition,
            })),
          }),
        );
        return;
      }
      if (method === "GET" && path === "/api/sessions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sessions: [...this.sessions.values()].map((s) => ({ id: s.id, context_id: s.context_id })) }));
        return;
      }
      if (method === "POST" && path === "/api/sessions") {
        const body = await readHttpJson(req);
        const id = String(body.id);
        const mount = body.mount as { context_id: string };
        const sess = this.sessions.get(id) ?? {
          id,
          context_id: mount.context_id,
          events: [],
          seq: 0,
          wsClients: new Set<WebSocket>(),
          ioClients: new Set<http.ServerResponse>(),
        };
        this.sessions.set(id, sess);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: sess.id, context_id: sess.context_id, permission_mode: null, sandbox_mode: null }));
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
        res.end(JSON.stringify({ id: sess.id, context_id: sess.context_id, permission_mode: "request_approval", sandbox_mode: null }));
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
        const principal = req.headers["x-morphz-principal"] ?? "morphz:owner:default";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            principal_id: principal,
            session_id: sess.id,
            context_id: sess.context_id,
            capabilities: ["session_turn_control", "session_schedules"],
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

      const ioStreamMatch = /^\/api\/sessions\/([^/]+)\/io\/stream$/.exec(path);
      if (method === "GET" && ioStreamMatch) {
        const sess = this.sessions.get(decodeURIComponent(ioStreamMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        res.write(`event: stream.opened\ndata: ${JSON.stringify({ type: "stream.opened", session_id: sess.id })}\n\n`);
        sess.ioClients.add(res);
        req.on("close", () => sess.ioClients.delete(res));
        return;
      }

      const stagesMatch = /^\/api\/sessions\/([^/]+)\/attachment-stages$/.exec(path);
      if (method === "POST" && stagesMatch) {
        const body = await readHttpJson(req);
        const stageId = String(body.stage_id);
        this.stageRequests += 1;
        this.stages.set(stageId, {
          name: String(body.name ?? "file"),
          expectedSize: Number(body.size_bytes ?? 0),
          offset: 0,
          chunks: [],
        });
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
        /^\/api\/sessions\/([^/]+)\/attachment-stages\/([^/]+)\/content$/.exec(path);
      if (method === "PUT" && stageContentMatch) {
        const stageId = decodeURIComponent(stageContentMatch[2]!);
        const rec = this.stages.get(stageId);
        if (!rec || req.headers["x-morphz-upload-offset"] !== String(rec.offset)) {
          res.writeHead(409).end();
          return;
        }
        // Keep the upload linear: never recopy the entire prefix per 1 MiB PUT.
        for await (const chunk of req) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          rec.chunks.push(bytes);
          rec.offset += bytes.length;
        }
        if (rec.offset > rec.expectedSize) {
          res.writeHead(413).end();
          return;
        }
        const done = rec.offset === rec.expectedSize;
        let sha256: string | null = null;
        if (done) {
          const joined = Buffer.concat(rec.chunks, rec.offset);
          sha256 = createHash("sha256").update(joined).digest("hex");
          this.stagedAttachments.set(stageId, { name: rec.name, bytes: joined });
          this.stages.delete(stageId);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            stage_id: stageId,
            status: done ? "ready" : "uploading",
            offset: rec.offset,
            sha256,
          }),
        );
        return;
      }

      const ioMsgMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(path);
      if (method === "POST" && ioMsgMatch) {
        const sessId = decodeURIComponent(ioMsgMatch[1]!);
        const body = await readHttpJson(req);
        const sess = this.sessions.get(sessId);
        assert.ok(sess, `missing session ${sessId}`);
        const message = body.message as
          | {
              format?: { id?: string; version?: string };
              content?: { value?: Record<string, unknown> };
            }
          | undefined;
        const fmt = message?.format;
        const val = message?.content?.value;
        if (fmt?.id === "morphz.application.input") {
          const advertised = this.advertisedFormats.some(
            (f) => f.id === fmt.id && f.version === fmt.version,
          );
          if (!advertised) {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "unsupported_format",
                  message: `unsupported format ${fmt.id}@${fmt.version}`,
                },
              }),
            );
            return;
          }
          if (
            fmt.version === "1" &&
            val &&
            typeof val === "object" &&
            "channel_origin" in val
          ) {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "invalid_payload",
                  message: "unknown property channel_origin on v1",
                },
              }),
            );
            return;
          }
          if (
            fmt.version === "17" &&
            (!val || typeof val.channel_origin !== "object" || !val.channel_origin)
          ) {
            res.writeHead(422, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  code: "invalid_payload",
                  message: "missing channel_origin on v17",
                },
              }),
            );
            return;
          }
        }
        const eventId = `evt_${randomUUID().slice(0, 12)}`;
        this.receivedMessages.push({
          eventId,
          sessionId: sessId,
          principalHeader: req.headers["x-morphz-principal"] as string | undefined,
          principalNameHeader: req.headers["x-morphz-principal-name"] as string | undefined,
          body,
        });
        const rootEvent = {
          id: eventId,
          timestamp: new Date().toISOString(),
          topic: "chat/user_message",
          type: "user_message",
          sequence: ++sess.seq,
          payload: {
            session_id: sessId,
            principal_id: req.headers["x-morphz-principal"] as string | undefined,
            client_message_id: body.client_message_id,
            session_io: {
              request: encodeStoredMetadataRequest(body),
            },
          },
        };
        this.emitSessionEvent(sess, rootEvent);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true, event_id: eventId }));
        return;
      }

      const timelineMatch = /^\/api\/sessions\/([^/]+)\/timeline$/.exec(path);
      if (method === "GET" && timelineMatch) {
        const sess = this.sessions.get(decodeURIComponent(timelineMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        const entries = sess.events.flatMap((event) => {
          const topic = String(event.topic ?? "");
          const payload = (event.payload ?? {}) as Record<string, unknown>;
          const timestamp = String(event.timestamp ?? new Date().toISOString());
          const micros = Date.parse(timestamp) * 1000;
          if (topic === "chat/user_message") {
            const clientMessageId = String(payload.client_message_id ?? event.id);
            return [
              {
                entry_id: clientMessageId,
                visible_at: timestamp,
                visible_at_micros: micros,
                root_turn_id: String(event.id),
                attempt_id: null,
                display_kind: "input",
                final_event: true,
                event,
                root_event: event,
                input_event: event,
              },
            ];
          }
          if (topic === "chat/reply") {
            const rootTurnId = String(payload.root_turn_id ?? event.id);
            const inputEvent =
              sess.events.find((e) => e.id === rootTurnId) ?? null;
            return [
              {
                entry_id: String(event.id),
                visible_at: timestamp,
                visible_at_micros: micros,
                root_turn_id: rootTurnId,
                attempt_id: null,
                display_kind: "reply",
                final_event: true,
                event,
                root_event: inputEvent,
                input_event: inputEvent,
              },
            ];
          }
          return [];
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            entries: entries.reverse(),
            next_before: null,
            text_only: false,
          }),
        );
        return;
      }

      const sourceMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/source$/.exec(path);
      if (method === "GET" && sourceMatch) {
        const sess = this.sessions.get(decodeURIComponent(sourceMatch[1]!));
        const input = sess?.events.find(
          (e) =>
            e.id === decodeURIComponent(sourceMatch[2]!) &&
            e.topic === "chat/user_message",
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ input_event: input ?? null }));
        return;
      }
      const eventIdMatch = /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(
        path,
      );
      if (method === "GET" && eventIdMatch) {
        const sess = this.sessions.get(decodeURIComponent(eventIdMatch[1]!));
        const evId = decodeURIComponent(eventIdMatch[2]!);
        const found = sess?.events.find((e) => e.id === evId);
        if (!found) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        const root =
          (found.payload as Record<string, unknown>).root_turn_id ?? found.id;
        const input = sess?.events.find(
          (e) => e.id === root && e.topic === "chat/user_message",
        );
        res.end(JSON.stringify({ event: found, input_event: input ?? null }));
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
        const afterSeq = Number(
          reqUrl.searchParams.get("after_sequence") ?? "NaN",
        );
        if (Number.isFinite(afterSeq)) {
          this.eventsAfterSeqRequests += 1;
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
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close() {
    for (const sess of this.sessions.values()) {
      for (const r of sess.ioClients) r.end();
      for (const w of sess.wsClients) w.terminate();
    }
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  hasIoSubscriber(sessionId: string): boolean {
    const sess = this.sessions.get(sessionId);
    return (sess?.ioClients.size ?? 0) > 0 && (sess?.wsClients.size ?? 0) > 0;
  }

  emitSessionEvent(
    sess: NonNullable<ReturnType<MockMorphzRuntime["sessions"]["get"]>>,
    event: Record<string, unknown>,
  ) {
    sess.events.push(event);
    // Match real Morphz Runtime EventBus: persisted SQL store assigns `sequence`,
    // whereas live `/ws` frames omit `sequence`.
    const { sequence: _omitSequence, ...wsEvent } = event;
    const frame = JSON.stringify(wsEvent);
    for (const ws of sess.wsClients) {
      if (ws.readyState === ws.OPEN) ws.send(frame);
    }
  }

  emitIntermediateEvent(sessionId: string, topic = "runtime/model_attempt_state") {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: `inter_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      topic,
      type: "state",
      sequence: seq,
      payload: {
        session_id: sessionId,
      },
    });
  }

  emitStreamDraft(sessionId: string, rootTurnId: string, text: string) {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const draft = {
      type: "output.delta",
      output_id: `out_${rootTurnId}`,
      session_id: sessionId,
      root_turn_id: rootTurnId,
      thread_id: `thr_${rootTurnId}`,
      activation_id: `act_${rootTurnId}`,
      model_attempt_id: `att_${rootTurnId}`,
      model_output_visibility: "public",
      timestamp: new Date().toISOString(),
      delta_seq: 1,
      text,
      snapshot: true,
    };
    for (const res of sess.ioClients) {
      res.write(`event: output.delta\ndata: ${JSON.stringify(draft)}\n\n`);
    }
  }

  emitFastDelivery(
    sessionId: string,
    inputEventId: string,
    text: string,
    resultThreadId = "thread_1",
  ) {
    const sess = this.sessions.get(sessionId)!;
    const resultId = randomUUID();
    const deliveryId = randomUUID();
    this.emitSessionEvent(sess, {
      id: resultId,
      timestamp: new Date().toISOString(),
      sequence: ++sess.seq,
      topic: "runtime/thread_result",
      payload: {
        session_id: sessionId,
        thread_id: resultThreadId,
        root_turn_id: inputEventId,
      },
    });
    this.emitSessionEvent(sess, {
      id: deliveryId,
      timestamp: new Date().toISOString(),
      sequence: ++sess.seq,
      topic: "chat/reply",
      payload: {
        session_id: sessionId,
        root_turn_id: deliveryId,
        thread_kind: "delivery",
        covers: ["thread_1"],
        result_event_ids: [resultId],
        text,
      },
    });
  }

  emitThreadDelivery(
    sessionId: string,
    inputEventId: string,
    text: string,
    resultThreadId = "thread_async_1",
  ): number {
    const sess = this.sessions.get(sessionId)!;
    const resultId = `thread_result_${randomUUID().slice(0, 12)}`;
    const deliveryId = `delivery_reply_${randomUUID().slice(0, 12)}`;
    this.emitSessionEvent(sess, {
      id: resultId,
      timestamp: new Date().toISOString(),
      sequence: ++sess.seq,
      topic: "runtime/thread_result",
      payload: {
        session_id: sessionId,
        thread_id: resultThreadId,
        root_turn_id: inputEventId,
      },
    });
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: deliveryId,
      timestamp: new Date().toISOString(),
      sequence: seq,
      topic: "chat/reply",
      payload: {
        session_id: sessionId,
        root_turn_id: deliveryId,
        delivery_kind: "thread_delivery",
        thread_kind: "delivery",
        disposition: "deliver",
        covers: [resultThreadId],
        result_event_ids: [resultId],
        text,
      },
    });
    return seq;
  }

  recordStoredEvent(
    sessionId: string,
    event: {
      id: string;
      topic: string;
      type?: string;
      payload: Record<string, unknown>;
    },
  ): number {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    sess.events.push({
      id: event.id,
      timestamp: new Date().toISOString(),
      sequence: seq,
      topic: event.topic,
      ...(event.type ? { type: event.type } : {}),
      payload: event.payload,
    });
    return seq;
  }

  emitFinalReply(sessionId: string, rootTurnId: string, text: string): number {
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
        root_turn_id: rootTurnId,
        activation_id: `act_${rootTurnId}`,
        text,
      },
    });
    return seq;
  }

  emitNoReply(sessionId: string, rootTurnId: string): number {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: `noreply_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      topic: "chat/no_reply",
      type: "no_reply",
      sequence: seq,
      payload: {
        session_id: sessionId,
        root_turn_id: rootTurnId,
        activation_id: `act_${rootTurnId}`,
        reason: "attachment_only",
      },
    });
    return seq;
  }

  emitCustomSessionEvent(
    sessionId: string,
    topic: string,
    payload: Record<string, unknown>,
  ): number {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: `evt_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      topic,
      type: topic,
      sequence: seq,
      payload: {
        session_id: sessionId,
        ...payload,
      },
    });
    return seq;
  }

  emitApprovalRequested(
    sessionId: string,
    rootTurnId: string,
    status: "pending_auto" | "pending_human" = "pending_human",
    topic = "runtime/approval_requested",
  ): number {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const seq = ++sess.seq;
    this.emitSessionEvent(sess, {
      id: `appr_${randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      topic,
      type: topic === "runtime/approval_requested" ? "approval_requested" : "approval_escalation",
      sequence: seq,
      payload: {
        session_id: sessionId,
        root_turn_id: rootTurnId,
        approval_id: `ap_${seq}`,
        status,
      },
    });
    return seq;
  }
}

function toStoredData(value: unknown): unknown {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "number") return { type: "number", value: String(value) };
  if (Array.isArray(value)) {
    return { type: "array", value: value.map(toStoredData) };
  }
  if (typeof value === "object") {
    return {
      type: "object",
      value: Object.fromEntries(
        Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, toStoredData(v)]),
      ),
    };
  }
  return { type: "null" };
}

function encodeStoredMetadataRequest(body: Record<string, unknown>) {
  const message = body.message as Record<string, unknown>;
  const content = message.content as Record<string, unknown>;
  return {
    client_message_id: body.client_message_id,
    client_metadata: toStoredData(body.client_metadata),
    message: {
      format: message.format,
      content: { encoding: "json", value: toStoredData(content.value) },
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`);
}

test("ChannelGatewaySupervisor 按需拉起真实 morphlink gateway、处理 macOS SUN_LEN、显式 Content-Length 与退出清理", async () => {
  const realBin = "/Users/shafreeck/Codes/morphlink/target/debug/morphlink";
  const parent = mkdtempSync(join(tmpdir(), "morphz-ch-sup-"));
  // Deliberately exceed macOS 104-byte Unix socket limit to verify short socket path fallback
  const longDir = join(
    parent,
    "very-long-application-support-segment-1234567890",
    "another-long-nested-segment-abcdefghijklmnopqrstuvwxyz",
    "morphlink",
  );
  mkdirSync(longDir, { recursive: true });
  const expectedSock = selectGatewaySocketPath(longDir);
  assert.ok(Buffer.byteLength(expectedSock, "utf8") <= 96);

  const supervisor = new ChannelGatewaySupervisor({
    dataDir: longDir,
    ...(existsSync(realBin) ? { binaryPath: realBin } : {}),
  });

  if (!existsSync(realBin)) {
    // Also verify a lightweight executable wrapper if binary isn't present in CI
    assert.equal(supervisor.availability().available, false);
    rmSync(parent, { recursive: true, force: true });
    return;
  }

  try {
    assert.equal(supervisor.isRunning(), false);
    const endpoint = await supervisor.ensureRunning();
    assert.equal(endpoint.transport, "unix");
    if (endpoint.transport === "unix") {
      assert.ok(Buffer.byteLength(endpoint.socketPath, "utf8") <= 96);
      assert.equal(existsSync(endpoint.socketPath), true);
    }
    const health = await supervisor.health();
    assert.equal(health.ok, true);
    assert.ok(health.supported_channels.includes("wechat"));
    const channels = await supervisor.listSupportedChannels();
    assert.ok(channels.length >= 6);
    const loginSnap = await supervisor.startLogin({
      channel: "wechat",
      mode: "qr",
    });
    assert.ok(loginSnap.login_id);
    await supervisor.cancelLogin(loginSnap.login_id);
  } finally {
    await supervisor.stop();
    if (existsSync(expectedSock)) {
      assert.fail("gateway unix socket should be removed on shutdown");
    }
    rmSync(parent, { recursive: true, force: true });
  }
});

test("Host Platform 多通道端到端：0账号不拉起网关、扫码/6位认领、V1群聊与陌生人拦截、附件边界、零UI后台出站、方案A端内续问与手动重推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-ch-e2e-"));
  const webRoot = join(dir, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html></html>");

  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime();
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
  const agentBinding = domains.bindRuntime(runtime);

  const server = createAppServer(store, {
    port: 0,
    webRoot,
    runtime,
    bookmarkDomain: domains.browser,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    messageAttachments: domains.messageAttachments,
    images: domains.images,
    profiles: domains.profiles,
    workspaceChanges: domains.workspaceChanges,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    notifications: domains.notifications,
    channels: domains.channels,
    platformTaskRuns: domains.taskRuns(runtime),
  });
  const appPort = await listenHttp(server);
  const appOrigin = `http://127.0.0.1:${appPort}`;

  const outsideSecretFile = join(dir, "secret-outside.txt");
  writeFileSync(outsideSecretFile, "top-secret-outside-morphlink-home");

  try {
    runtime.start();
    await agentBinding.channels.start();

    // 1. 0 accounts -> NO gateway connections / NO spawned accounts
    assert.equal(gateway.startedAccounts.length, 0);

    const bootstrapRes = await fetch(`${appOrigin}/api/platform/bootstrap`, {
      headers: { Host: `127.0.0.1:${appPort}` },
    });
    assert.equal(bootstrapRes.status, 200);
    const { csrfToken } = (await bootstrapRes.json()) as { csrfToken: string };

    // Security check: POST without CSRF token rejected with 403; unknown query rejected with 400
    const noCsrf = await fetch(`${appOrigin}/api/platform/channels/logins`, {
      method: "POST",
      headers: {
        Origin: appOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: "feishu", mode: "qr" }),
    });
    assert.equal(noCsrf.status, 403);

    const badQuery = await fetch(
      `${appOrigin}/api/platform/channels/accounts?bogus=1`,
      { headers: { Host: `127.0.0.1:${appPort}` } },
    );
    assert.equal(badQuery.status, 400);

    const client = new HttpApplicationClient(appOrigin);

    const catalog = (await client.call(
      "channels.catalog",
      {},
      { identityGeneration: csrfToken },
    )) as { available: boolean; channels: Array<{ name: string }> };
    assert.equal(catalog.available, true);
    assert.equal(catalog.channels.length, 6);

    const initialList = (await client.call(
      "channels.list",
      {},
      { identityGeneration: csrfToken },
    )) as { accounts: ChannelAccountView[] };
    assert.equal(initialList.accounts.length, 0);

    // Subscribe to /api/platform/channels/stream SSE
    const sseAbort = new AbortController();
    const receivedSseEvents: Array<ReturnType<typeof channelLiveEventSchema.parse>> =
      [];
    const sseRes = await fetch(`${appOrigin}/api/platform/channels/stream`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseTask = (async () => {
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let split: number;
          while ((split = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, split);
            buf = buf.slice(split + 2);
            const data = frame
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim())
              .join("\n");
            if (data) {
              receivedSseEvents.push(
                channelLiveEventSchema.parse(JSON.parse(data)),
              );
            }
          }
        }
      } catch {
        // Closed on abort.
      }
    })();

    // 2. Feishu QR login with automatic `owner_peer_id`
    const feishuLogin = (await client.call(
      "channels.login.start",
      { channel: "feishu", mode: "qr" },
      { identityGeneration: csrfToken },
    )) as ChannelLoginSnapshot;
    assert.equal(feishuLogin.status, "qr_ready");
    gateway.confirmLogin(feishuLogin.loginId, {
      external_account_id: "cli_feishu_main",
      display_name: "Feishu Main",
      owner_peer_id: "ou_owner_feishu",
      credential_file: "feishu/cli_feishu_main.json",
    });

    await waitFor(() =>
      receivedSseEvents.some(
        (e) =>
          e.type === "login_update" &&
          e.snapshot.loginId === feishuLogin.loginId &&
          e.snapshot.status === "confirmed",
      ),
    );
    const feishuConfirmed = (await client.call(
      "channels.login.get",
      { loginId: feishuLogin.loginId },
      { identityGeneration: csrfToken },
    )) as ChannelLoginSnapshot;
    assert.equal(feishuConfirmed.status, "confirmed");
    assert.equal(feishuConfirmed.ownerPeerId, "ou_owner_feishu");
    assert.equal(feishuConfirmed.claimCode, null);

    // 3. Telegram Bot Token login -> 6-digit claim flow
    const tgLogin = (await client.call(
      "channels.login.start",
      {
        channel: "telegram",
        mode: "credentials",
        credentials: { bot_token: "123456:ABC-DEF" },
      },
      { identityGeneration: csrfToken },
    )) as ChannelLoginSnapshot;
    assert.equal(tgLogin.status, "confirmed");
    assert.ok(tgLogin.accountId);
    assert.ok(tgLogin.claimCode && /^\d{6}$/.test(tgLogin.claimCode));

    // Stranger / non-code messages while unclaimed must never reach Runtime,
    // and DM senders receive a rate-limited claim hint.
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_stranger_before_claim",
      chat_kind: "dm",
      peer_id: "999999",
      text: "hello stranger",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_stranger",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_stranger_before_claim_2",
      chat_kind: "dm",
      peer_id: "999999",
      text: "hello again",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_stranger_2",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_wrong_code",
      chat_kind: "dm",
      peer_id: "888888",
      text: "/bind 000000",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_wrong",
    });
    await waitFor(() => agentBinding.channels.diagnostics.ignoredUnclaimed >= 3);
    assert.equal(runtimeMock.receivedMessages.length, 0);
    await waitFor(
      () =>
        gateway.outbounds.filter(
          (o) =>
            o.mode === "proactive_text" &&
            o.peer_id === "999999" &&
            String(o.text).includes("6 位数字验证码"),
        ).length === 1,
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) =>
          o.mode === "proactive_text" &&
          o.peer_id === "888888" &&
          String(o.text).includes("验证码不正确"),
      ),
    );

    // Owner sends `/bind <code>` -> claimed atomically, acked to IM, NOT sent to Runtime!
    const beforeRotate = await agentBinding.channels.getAccount(localAccess, {
      accountId: tgLogin.accountId,
    });
    const rotate = {
      commandId: randomUUID(),
      accountId: tgLogin.accountId,
      expectedRevision: beforeRotate!.revision,
    };
    const fresh = await agentBinding.channels.regenerateClaimCode(
      localAccess,
      rotate,
    );
    const replay = await agentBinding.channels.regenerateClaimCode(
      localAccess,
      rotate,
    );
    assert.ok(fresh.claimCode);
    assert.equal(replay.claimCode, fresh.claimCode);
    assert.equal(replay.claimExpiresAt, fresh.claimExpiresAt);
    const loginStatus = () =>
      agentBinding.channels.getLogin(localAccess, { loginId: tgLogin.loginId });
    assert.equal((await loginStatus()).claimCode, fresh.claimCode);
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_bind_msg",
      chat_kind: "dm",
      peer_id: "777777",
      peer_name: "OwnerTG",
      channel_principal: "chan:telegram:tg_123456:dm:777777",
      text: `/bind ${replay.claimCode}`,
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_bind",
    });
    await waitFor(() =>
      receivedSseEvents.some(
        (e) =>
          e.type === "owner_claimed" &&
          e.accountId === tgLogin.accountId &&
          e.ownerPeerId === "777777",
      ),
    );
    assert.equal((await loginStatus()).claimCode, null);
    assert.equal(runtimeMock.receivedMessages.length, 0);
    assert.ok(
      gateway.outbounds.some(
        (o) =>
          o.mode === "proactive_text" &&
          o.peer_id === "777777" &&
          String(o.text).includes("已绑定"),
      ),
    );

    // 4. V1 isolation: group chat + non-owner DM blocked!
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_group_1",
      chat_kind: "group",
      peer_id: "-100123",
      text: "group message",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_grp",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_non_owner_1",
      chat_kind: "dm",
      peer_id: "666666",
      text: "stranger dm after claim",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn_no",
    });
    await waitFor(
      () =>
        agentBinding.channels.diagnostics.ignoredGroupV1 >= 1 &&
        agentBinding.channels.diagnostics.ignoredNonOwner >= 1,
    );
    assert.equal(runtimeMock.receivedMessages.length, 0);

    // 5. Inbound message + valid staging attachment + traversal rejection + dedup
    const morphlinkDir = join(dir, "morphlink");
    const attStageDir = join(morphlinkDir, "staging");
    mkdirSync(attStageDir, { recursive: true });
    const attFile = join(attStageDir, "hello.txt");
    writeFileSync(attFile, "hello from IM attachment");
    const oversizedFile = join(attStageDir, "oversized.txt");
    writeFileSync(oversizedFile, "");
    truncateSync(oversizedFile, 21 * 1024 * 1024);

    const tgAccount = channelAccountViewSchema.parse(
      await client.call(
        "channels.get",
        { accountId: tgLogin.accountId },
        { identityGeneration: csrfToken },
      ),
    );
    const tgRuntimeSessionId = runtime.channelSessionId(
      tgAccount.projectId,
      tgAccount.conversationId,
    );

    const inboundPayload = {
      type: "inbound_message",
      channel: "telegram",
      external_account_id: tgLogin.externalAccountId!,
      external_message_id: "tg_real_1",
      chat_kind: "dm",
      peer_id: "777777",
      peer_name: "OwnerTG",
      channel_principal: "chan:telegram:tg_123456:dm:777777",
      quoted_preview: "之前的话",
      text: "帮我看看附件",
      attachments: [
        {
          filename: "hello.txt",
          mime: "text/plain",
          size_bytes: 24,
          path: attFile,
        },
        {
          filename: "evil.txt",
          mime: "text/plain",
          size_bytes: 10,
          path: outsideSecretFile,
        },
        {
          filename: "oversized.txt",
          mime: "text/plain",
          size_bytes: 1,
          path: oversizedFile,
        },
        { name: "bad.txt", media_type: "text/plain", data_base64: "YQ=!" },
        { name: "empty.txt", media_type: "text/plain", data_base64: "" },
        { name: "mixed.txt", media_type: "text/plain", data_base64: "YQ==", path: attFile },
      ],
      can_stream: false,
      reply_turn_id: "turn_real_1",
    };
    gateway.pushEvent("inbound_message", inboundPayload);
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    assert.equal(agentBinding.channels.diagnostics.rejectedAttachments, 5);
    assert.equal(runtimeMock.stagedAttachments.size, 1);
    const mixedMessage = runtimeMock.receivedMessages[0]!.body.message as {
      content: { value: { text: string } };
    };
    assert.match(mixedMessage.content.value.text, /5 个附件未能接收/);

    // Trusted Gateway X-Morphz-Principal asserted cleanly
    assert.equal(
      runtimeMock.receivedMessages[0]!.principalHeader,
      runtime.principalId(localAccess.principalId),
    );
    // Telegram typing sent!
    await waitFor(() => gateway.outbounds.some((o) => o.mode === "typing"));

    // Replay same `external_message_id` -> deduplicated!
    gateway.pushEvent("inbound_message", inboundPayload);
    await waitFor(() => agentBinding.channels.diagnostics.deduplicatedInbound === 1);
    assert.equal(runtimeMock.receivedMessages.length, 1);

    // 6. Runtime emits stream draft (suppressed on Telegram!) + final reply -> delivered to IM!
    const rootEventId = runtimeMock.receivedMessages[0]!.eventId;
    // Wait: fetch actual rootEvent id from mock runtime
    const tgSessEvents = runtimeMock.receivedMessages[0]!;
    assert.ok(tgSessEvents);
    await waitFor(() => runtimeMock.hasIoSubscriber(tgRuntimeSessionId));
    runtimeMock.emitStreamDraft(tgRuntimeSessionId, rootEventId, "思考中草稿...");
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      gateway.outbounds.some(
        (o) => o.mode === "progress_chunk" && o.channel === "telegram",
      ),
      false,
      "Telegram 不应发送中间 progress_chunk",
    );

    // Automatic review stays silent. Only its escalation should notify.
    runtimeMock.emitApprovalRequested(tgRuntimeSessionId, rootEventId, "pending_auto");
    runtimeMock.emitApprovalRequested(tgRuntimeSessionId, rootEventId, "pending_human", "runtime/approval_escalated");
    await waitFor(() =>
      gateway.outbounds.some(
        (o) =>
          o.mode === "proactive_text" &&
          String(o.text).includes("确认一项操作授权"),
      ),
    );

    const outCountBeforeReply = gateway.outbounds.length;
    runtimeMock.emitFinalReply(tgRuntimeSessionId, rootEventId, "这是 Telegram 最终答复。");
    await waitFor(() =>
      gateway.outbounds
        .slice(outCountBeforeReply)
        .some(
          (o) =>
            o.mode === "final_reply" && o.text === "这是 Telegram 最终答复。",
        ),
    );

    // Wait for `delivery_receipt` SSE settlement -> `delivered` in DB & SSE
    assert.equal(gateway.outbounds.filter((o) =>
      o.mode === "proactive_text" && String(o.text).includes("确认一项操作授权"),
    ).length, 1);
    await waitFor(() =>
      receivedSseEvents.some(
        (e) => e.type === "delivery_receipt" && e.state === "delivered",
      ),
    );
    const tgReqMsg = runtimeMock.receivedMessages[0]!.body.message as {
      format: { id: string; version: string };
      content: { value: Record<string, unknown> };
    };
    assert.equal(tgReqMsg.format.version, "1");
    assert.equal("channel_origin" in tgReqMsg.content.value, false);
    const tgReplyOutbound = gateway.outbounds
      .slice(outCountBeforeReply)
      .find(
        (o) => o.mode === "final_reply" && o.text === "这是 Telegram 最终答复。",
      );
    assert.equal(tgReplyOutbound?.reply_to_message_id, "turn_real_1");
    const tgHistory = (await client.call(
      "conversations.history",
      {
        projectId: tgAccount.projectId,
        conversationId: tgAccount.conversationId,
        limit: 20,
      },
      { identityGeneration: csrfToken },
    )) as {
      inputs: Array<{ id: string; channelOrigin?: Record<string, unknown> }>;
    };
    assert.deepEqual(tgHistory.inputs[0]?.channelOrigin, {
      channel: "telegram",
      accountId: tgAccount.accountId,
      peerName: "OwnerTG",
    });

    // 7. Streaming channel (Feishu) emits ordered `typing` -> `progress_chunk` -> `final_reply`
    const feishuAcc = channelAccountViewSchema.parse(
      await client.call(
        "channels.get",
        { accountId: feishuConfirmed.accountId },
        { identityGeneration: csrfToken },
      ),
    );
    const feishuSessId = runtime.channelSessionId(
      feishuAcc.projectId,
      feishuAcc.conversationId,
    );
    const outIdxBeforeFeishu = gateway.outbounds.length;
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "feishu",
      external_account_id: "cli_feishu_main",
      external_message_id: "om_feishu_1",
      chat_kind: "dm",
      peer_id: "ou_owner_feishu",
      channel_principal: "ou_owner_feishu@im.feishu",
      text: "飞书流式测试",
      attachments: [],
      can_stream: true,
      reply_turn_id: "turn_fs_1",
    });
    await waitFor(() =>
      gateway.outbounds
        .slice(outIdxBeforeFeishu)
        .some((o) => o.channel === "feishu" && o.mode === "typing"),
    );
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    const fsInputId = runtimeMock.receivedMessages[1]!.eventId;
    await waitFor(() => runtimeMock.hasIoSubscriber(feishuSessId));
    runtimeMock.emitStreamDraft(
      feishuSessId,
      fsInputId,
      "这是超过四十个字的飞书实时流式文本分段输出用于触发节流窗口立即推送。",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.channel === "feishu" && o.mode === "progress_chunk",
      ),
    );
    const fsFinalSeq = runtimeMock.emitFinalReply(
      feishuSessId,
      fsInputId,
      "飞书终态回复已完成。",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.channel === "feishu" && o.mode === "final_reply",
      ),
    );
    assert.ok(fsFinalSeq > 0);
    const feishuOutbounds = gateway.outbounds
      .slice(outIdxBeforeFeishu)
      .filter((o) => o.channel === "feishu");
    assert.deepEqual(
      feishuOutbounds.map((o) => o.mode),
      ["typing", "progress_chunk", "final_reply"],
    );
    assert.equal(
      feishuOutbounds[1]!.thread_key,
      feishuOutbounds[2]!.thread_key,
    );
    assert.ok(feishuOutbounds[1]!.thread_key);

    const privateChannel = channelAccountViewSchema.parse(
      await client.call(
        "channels.update",
        {
          commandId: randomUUID(),
          accountId: feishuAcc.accountId,
          expectedRevision: feishuAcc.revision,
          syncUiReplies: false,
        },
        { identityGeneration: csrfToken },
      ),
    );
    assert.equal(privateChannel.syncUiReplies, false);
    const privateStart = gateway.outbounds.length;
    await client.call(
      "platform.message",
      {
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: privateChannel.projectId,
          conversationId: privateChannel.conversationId,
          artifactId: null,
          artifactRevision: null,
          targetActantId: "morphz-agent",
          selection: "",
          body: "仅保存在端内",
        },
      },
      { identityGeneration: csrfToken },
    );
    await waitFor(() => runtimeMock.receivedMessages.length === 3);
    const privateRoot = runtimeMock.receivedMessages[2]!.eventId;
    runtimeMock.emitStreamDraft(feishuSessId, privateRoot, "private-draft");
    runtimeMock.emitApprovalRequested(feishuSessId, privateRoot);
    runtimeMock.emitFinalReply(feishuSessId, fsInputId, "after-draft");
    await waitFor(() =>
      gateway.outbounds.some((o) => o.text === "after-draft"),
    );
    runtimeMock.emitFinalReply(feishuSessId, privateRoot, "private-final");
    runtimeMock.emitFinalReply(
      feishuSessId,
      "missing-origin",
      "unknown-origin",
    );
    runtimeMock.emitFastDelivery(feishuSessId, privateRoot, "private-delivery");
    runtimeMock.emitFastDelivery(
      feishuSessId,
      fsInputId,
      "unrelated-delivery",
      "unrelated-thread",
    );
    runtimeMock.emitFastDelivery(feishuSessId, fsInputId, "im-delivery");
    // A subsequent IM reply is a processing barrier on the same feed.
    runtimeMock.emitFinalReply(feishuSessId, fsInputId, "im-still-works");
    await waitFor(() =>
      gateway.outbounds.some((o) => o.text === "im-still-works"),
    );
    assert.deepEqual(
      gateway.outbounds.slice(privateStart).map((o) => o.text),
      ["after-draft", "im-delivery", "im-still-works"],
    );

    // 8. Manual takeover (`autoReply = false`) suppresses outbound IM reply
    const pausedReplyAcc = channelAccountViewSchema.parse(
      await client.call(
        "channels.update",
        {
          commandId: randomUUID(),
          accountId: tgAccount.accountId,
          expectedRevision: tgAccount.revision,
          autoReply: false,
        },
        { identityGeneration: csrfToken },
      ),
    );
    assert.equal(pausedReplyAcc.autoReply, false);
    const countBeforeManual = gateway.outbounds.length;
    runtimeMock.emitFinalReply(
      tgRuntimeSessionId,
      rootEventId,
      "人工接管期间不应该发到 IM。",
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(gateway.outbounds.length, countBeforeManual);

    // 9. Plan A: UI continuation in channel conversation syncs when `syncUiReplies = true`, silent when `false`
    const restoredAcc = channelAccountViewSchema.parse(
      await client.call(
        "channels.update",
        {
          commandId: randomUUID(),
          accountId: tgAccount.accountId,
          expectedRevision: pausedReplyAcc.revision,
          autoReply: true,
          syncUiReplies: true,
        },
        { identityGeneration: csrfToken },
      ),
    );
    await client.call(
      "platform.message",
      {
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: tgAccount.projectId,
          conversationId: tgAccount.conversationId,
          artifactId: null,
          artifactRevision: null,
          targetActantId: "morphz-agent",
          selection: "",
          body: "从电脑端继续问一句",
        },
      },
      { identityGeneration: csrfToken },
    );
    await waitFor(() => runtimeMock.receivedMessages.length === 4);
    const uiInputId1 = runtimeMock.receivedMessages[3]!.eventId;
    runtimeMock.emitFinalReply(
      tgRuntimeSessionId,
      uiInputId1,
      "端内提问的同步答复。",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) =>
          o.mode === "final_reply" && o.text === "端内提问的同步答复。",
      ),
    );

    const noSyncAcc = channelAccountViewSchema.parse(
      await client.call(
        "channels.update",
        {
          commandId: randomUUID(),
          accountId: tgAccount.accountId,
          expectedRevision: restoredAcc.revision,
          syncUiReplies: false,
        },
        { identityGeneration: csrfToken },
      ),
    );
    assert.equal(noSyncAcc.syncUiReplies, false);
    await client.call(
      "platform.message",
      {
        commandId: randomUUID(),
        operation: {
          type: "record-input",
          projectId: tgAccount.projectId,
          conversationId: tgAccount.conversationId,
          artifactId: null,
          artifactRevision: null,
          targetActantId: "morphz-agent",
          selection: "",
          body: "仅端内保留的追问",
        },
      },
      { identityGeneration: csrfToken },
    );
    await waitFor(() => runtimeMock.receivedMessages.length === 5);
    const uiInputId2 = runtimeMock.receivedMessages[4]!.eventId;
    const countBeforeSilentUi = gateway.outbounds.length;
    runtimeMock.emitFinalReply(
      tgRuntimeSessionId,
      uiInputId2,
      "此条不应同步回 IM。",
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(gateway.outbounds.length, countBeforeSilentUi);

    // 10. Quarantined delivery never auto-retries + manual `channels.deliveries.retry` succeeds!
    gateway.autoEmitDeliveryReceipt = false;
    runtimeMock.emitFinalReply(
      tgRuntimeSessionId,
      rootEventId,
      "等待隔离再手动重推的消息。",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.text === "等待隔离再手动重推的消息。",
      ),
    );
    const quarantinedTarget = gateway.outbounds.find(
      (o) => o.text === "等待隔离再手动重推的消息。",
    )!;
    const deliveryIdQ = String(quarantinedTarget.delivery_id);
    const outCountBeforeQuarantine = gateway.outbounds.length;
    gateway.pushEvent("delivery_receipt", {
      type: "delivery_receipt",
      delivery_id: deliveryIdQ,
      channel: "telegram",
      external_account_id: tgAccount.externalAccountId,
      status: "quarantined",
      reason_class: "context_token_expired",
    });
    await waitFor(() =>
      receivedSseEvents.some(
        (e) =>
          e.type === "delivery_receipt" &&
          e.deliveryId === deliveryIdQ &&
          e.state === "quarantined",
      ),
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      gateway.outbounds.length,
      outCountBeforeQuarantine,
      "quarantined 状态绝不允许自动重试",
    );

    gateway.autoEmitDeliveryReceipt = true;
    const retryRequest = {
      commandId: randomUUID(),
      accountId: tgAccount.accountId,
      deliveryId: deliveryIdQ,
    };
    const retry = () =>
      client.call("channels.deliveries.retry", retryRequest, {
        identityGeneration: csrfToken,
      });
    const results = await Promise.all([retry(), retry()]);
    const retried = channelDeliveryViewSchema.parse(results[0]);
    assert.equal(gateway.outbounds.length, outCountBeforeQuarantine + 1);
    assert.ok(["streaming", "delivered"].includes(retried.state));
    await waitFor(() =>
      receivedSseEvents.some(
        (e) =>
          e.type === "delivery_receipt" &&
          e.deliveryId === deliveryIdQ &&
          e.state === "delivered",
      ),
    );

    const delivPage = (await client.call(
      "channels.deliveries.list",
      { accountId: tgAccount.accountId, limit: 20 },
      { identityGeneration: csrfToken },
    )) as { deliveries: unknown[]; hasMore: boolean };
    assert.ok(delivPage.deliveries.length >= 2);

    const getAccount = () =>
      agentBinding.channels.getAccount(localAccess, {
        accountId: tgAccount.accountId,
      });
    const pause = {
      accountId: tgAccount.accountId,
      expectedRevision: (await getAccount())!.revision,
      commandId: randomUUID(),
      paused: true,
    };
    const paused = await agentBinding.channels.updateAccount(
      localAccess,
      pause,
    );
    await agentBinding.channels.updateAccount(localAccess, {
      ...pause,
      expectedRevision: paused.revision,
      commandId: randomUUID(),
      paused: false,
    });
    const stops = gateway.stoppedAccounts.length;
    const starts = gateway.startedAccounts.length;
    await agentBinding.channels.updateAccount(localAccess, pause);
    assert.equal(gateway.stoppedAccounts.length, stops);
    assert.equal(gateway.startedAccounts.length, starts);
    await waitFor(async () => (await getAccount())?.status === "online");
    const remove = {
      accountId: tgAccount.accountId,
      commandId: randomUUID(),
      expectedRevision: (await getAccount())!.revision,
    };
    await agentBinding.channels.deleteAccount(localAccess, remove);
    await agentBinding.channels.deleteAccount(localAccess, remove);
    assert.equal(gateway.deletedAccounts.length, 1);

    sseAbort.abort();
    await sseTask;
  } finally {
    await agentBinding.channels.stop();
    await agentBinding.dispatcher.stop();
    await runtime.stop();
    await new Promise<void>((resolve) => {
      server.closeStreams();
      server.close(() => resolve());
    });
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Host 启动恢复：pending 出站交付在重启后重放且不重复投递已 delivered 序号", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-ch-rec-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime();
  await runtimeMock.start();

  const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtime1 = new RuntimeBridge(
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
  const domains1 = await openApplicationDomainsHost(dir, store, undefined, {
    channels: {
      externalEndpoint: {
        transport: "tcp",
        url: gateway.url,
        token: gateway.token,
      },
    },
  });
  const binding1 = domains1.bindRuntime(runtime1);

  try {
    const app1 = new Application(store, {
      runtime: runtime1,
      channels: domains1.channels,
      platformWork: domains1.work,
      platformDocuments: domains1.content,
      platformScripts: domains1.content,
      platformReader: domains1.reader,
      workspaceChanges: domains1.workspaceChanges,
    });
    const session = app1.session(localAccess);

    // Login Feishu account & record one delivered + one pending outbound
    const loginSnap = await session.startChannelLogin({
      channel: "feishu",
      mode: "qr",
    });
    gateway.confirmLogin(loginSnap.loginId, {
      external_account_id: "cli_rec_1",
      display_name: "Recovery Feishu",
      owner_peer_id: "ou_rec_owner",
      credential_file: "feishu/cli_rec_1.json",
    });
    await waitFor(async () => {
      const list = await session.listChannelAccounts({});
      return list.accounts.length === 1;
    });
    const acc = (await session.listChannelAccounts({})).accounts[0]!;
    const runtimeSessionId = runtime1.channelSessionId(
      acc.projectId,
      acc.conversationId,
    );

    // Seed runtime session + 2 events (seq 1 already delivered, seq 2 still pending)
    await (
      await fetch(`${runtimeMock.url}/api/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runtimeMock.gatewayToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: runtimeSessionId,
          mount: { type: "new_blank_context", context_id: "ctx-1" },
        }),
      })
    ).json();
    const seq1 = runtimeMock.emitFinalReply(runtimeSessionId, "root1", "已投递消息1");
    const seq2 = runtimeMock.emitFinalReply(runtimeSessionId, "root2", "待恢复消息2");

    const deliveredRec = await domains1.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: acc.accountId,
        runtimeSessionId,
        runtimeInputId: null,
        runtimeEventSeq: seq1,
        origin: "im",
        peerId: "ou_rec_owner",
        deliveryMode: "final_reply",
        replyToMessageId: null,
      },
    );
    await domains1.content.platform.updateChannelDeliveryStateInternal(
      store.identity(),
      deliveredRec.deliveryId,
      { state: "delivered" },
    );
    // An eligible pending reply can sit behind ten full pages of older
    // UI-origin records that can no longer be sent. All timestamps tie.
    for (let i = 0; i < 500; i++) {
      await domains1.content.platform.beginOutboundChannelDelivery(store.identity(), {
        accountId: acc.accountId,
        runtimeSessionId: "mw-older-session",
        runtimeInputId: null,
        runtimeEventSeq: i + 1,
        origin: "morphz_ui",
        peerId: "ou_rec_owner",
        deliveryMode: "final_reply",
        replyToMessageId: null,
        now: "2024-01-01T00:00:00.000Z",
      });
    }
    const pendingRec = await domains1.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: acc.accountId,
        runtimeSessionId,
        runtimeInputId: null,
        runtimeEventSeq: seq2,
        origin: "im",
        peerId: "ou_rec_owner",
        deliveryMode: "final_reply",
        replyToMessageId: null,
      },
    );

    const sentSeq = runtimeMock.emitFinalReply(runtimeSessionId, "sent", "网关已接手但回执丢失");
    const handedOff = await domains1.content.platform.beginOutboundChannelDelivery(
      store.identity(), {
        accountId: acc.accountId, runtimeSessionId, runtimeInputId: null,
        runtimeEventSeq: sentSeq, origin: "im", peerId: "ou_rec_owner",
        deliveryMode: "final_reply", replyToMessageId: null,
      },
    );
    assert.equal(await domains1.content.platform.claimChannelDispatchInternal(
      store.identity(), handedOff.deliveryId, acc.accountId, 0,
    ),true);

    const privateSeq = runtimeMock.emitFinalReply(runtimeSessionId, "root3", "private");
    // A sequence number only identifies an event within its recorded Session.
    await domains1.content.platform.beginOutboundChannelDelivery(store.identity(), {
      accountId: acc.accountId,
      runtimeSessionId: "mw-replaced-session",
      runtimeInputId: null,
      runtimeEventSeq: privateSeq,
      origin: "im",
      peerId: "ou_rec_owner",
      deliveryMode: "final_reply",
      replyToMessageId: null,
    });
    const privateRec = await domains1.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: acc.accountId,
        runtimeSessionId,
        runtimeInputId: "private",
        runtimeEventSeq: privateSeq,
        origin: "morphz_ui",
        peerId: "ou_rec_owner",
        deliveryMode: "final_reply",
        replyToMessageId: null,
      },
    );
    const lateSeq = runtimeMock.emitFinalReply(runtimeSessionId, "root4", "late-ack");
    const lateRec = await domains1.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: acc.accountId,
        runtimeSessionId,
        runtimeInputId: null,
        runtimeEventSeq: lateSeq,
        origin: "im",
        peerId: "ou_rec_owner",
        deliveryMode: "final_reply",
        replyToMessageId: null,
      },
    );
    const currentAccount = (await session.listChannelAccounts({})).accounts[0]!;
    await binding1.channels.updateAccount(localAccess, {
      commandId: randomUUID(),
      accountId: acc.accountId,
      expectedRevision: currentAccount.revision,
      syncUiReplies: false,
    });

    // Simulate clean restart of Host Platform
    await binding1.channels.stop();
    await binding1.dispatcher.stop();
    await runtime1.stop();
    await domains1.close();
    store.close();
    gateway.outbounds.length = 0;

    const store2 = new WorkspaceStore(join(dir, "workspace.sqlite"), {
      mode: "transport",
    });
    const runtime2 = new RuntimeBridge(
      store2,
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
    const domains2 = await openApplicationDomainsHost(dir, store2, undefined, {
      channels: {
        externalEndpoint: {
          transport: "tcp",
          url: gateway.url,
          token: gateway.token,
        },
      },
    });
    const binding2 = domains2.bindRuntime(runtime2);
    try {
      // A delayed gateway receipt arrives after the pending page was read,
      // but before Runtime returns the text used for replay.
      const readEvent = runtime2.readChannelEventForRetry.bind(runtime2);
      let settledDuringRead = false;
      runtime2.readChannelEventForRetry = async (...args) => {
        if (args[2] === lateSeq) {
          await domains2.content.platform.updateChannelDeliveryStateInternal(
            store2.identity(),
            lateRec.deliveryId,
            { state: "delivered" },
          );
          settledDuringRead = true;
        }
        return readEvent(...args);
      };
      runtime2.start();
      await binding2.channels.start();

      assert.equal(settledDuringRead, true);
      assert.equal((await domains2.content.platform.findChannelDeliveryInternal(
        store2.identity(),handedOff.deliveryId,
      ))?.errorClass,"channel-outcome-unknown:restart");
      assert.deepEqual(
        gateway.outbounds.map((o) => [o.delivery_id, o.text]),
        [[pendingRec.deliveryId, "待恢复消息2"]],
      );
      assert.equal(
        gateway.outbounds.some(
          (o) => o.delivery_id === deliveredRec.deliveryId,
        ),
        false,
        "已 delivered 的序号绝不能在重启时重复投递",
      );
      assert.equal(
        gateway.outbounds.some((o) => o.delivery_id === privateRec.deliveryId),
        false,
      );
    } finally {
      await binding2.channels.stop();
      await binding2.dispatcher.stop();
      await runtime2.stop();
      await domains2.close();
      store2.close();
    }
  } finally {
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const channel of ["wechat", "feishu"] as const) {
  const failurePrefix = channel === "wechat" ? "wechat" : "channel";
  test(`${channel}：受理、回执丢失、断线重连、迟到确认、重启与部分发送都不重复投递`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-receipt-"));
  const gateway = new MockMorphlinkGateway();
  const remote = new MockMorphzRuntime({ advertiseChannelV17: true });
  await gateway.start();
  await remote.start();
  const open = async () => {
    const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
      mode: "transport",
    });
    const runtime = new RuntimeBridge(
      store,
      {
        url: remote.url,
        token: remote.gatewayToken,
        operatorToken: remote.operatorToken,
        namespace: remote.namespace,
        identityMode: "trusted_gateway",
      },
      undefined,
      false,
    );
    const domains = await openApplicationDomainsHost(dir, store, undefined, {
      channels: {
        receiptTimeoutMs: 300,
        externalEndpoint: {
          transport: "tcp",
          url: gateway.url,
          token: gateway.token,
        },
      },
    });
    const binding = domains.bindRuntime(runtime);
    runtime.start();
    await binding.channels.start();
    const session = new Application(store, {
      runtime,
      channels: domains.channels,
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      workspaceChanges: domains.workspaceChanges,
    }).session(localAccess);
    return {
      runtime,
      session,
      store,
      platform: domains.content.platform,
      async close() {
        await binding.channels.stop();
        await binding.dispatcher.stop();
        await runtime.stop();
        await domains.close();
        store.close();
      },
    };
  };
  let host = await open();
  try {
    const login = await host.session.startChannelLogin({
      channel,
      mode: "qr",
    });
    gateway.confirmLogin(login.loginId, {
      external_account_id: "fixture_wx",
      display_name: "微信模拟",
      owner_peer_id: "fixture_owner",
      credential_file: `${channel}/fixture_wx.json`,
    });
    await waitFor(
      async () =>
        (await host.session.listChannelAccounts({})).accounts.length === 1,
    );
    const account = (await host.session.listChannelAccounts({})).accounts[0]!;
    const accountId = account.accountId;
    const sessionId = host.runtime.channelSessionId(
      account.projectId,
      account.conversationId,
    );
    const find = (id: string) =>
      host.platform.findChannelDeliveryInternal(host.store.identity(), id);
    const receipt = (id: string, reason?: string, external = "fixture_wx") =>
      gateway.pushEvent("delivery_receipt", {
        type: "delivery_receipt",
        channel,
        external_account_id: external,
        delivery_id: id,
        status: reason ? "quarantined" : "delivered",
        reason_class: reason,
      });
    let round = 0;
    const send = async (
      text: string,
      acceptance: "wrong-id" | "disconnect" | null = null,
    ) => {
      const index = round++;
      const replyId = `turn-${index}`;
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel,
        external_account_id: "fixture_wx",
        external_message_id: `input-${index}`,
        chat_kind: "dm",
        peer_id: "fixture_owner",
        channel_principal: "fixture_owner",
        text: `合成请求 ${index}`,
        attachments: [],
        can_stream: false,
        reply_turn_id: replyId,
      });
      await waitFor(() => remote.receivedMessages.length > index);
      gateway.nextAcceptance = acceptance;
      remote.emitFinalReply(
        sessionId,
        remote.receivedMessages[index]!.eventId,
        text,
      );
      const outbound = () =>
        gateway.outbounds.find(
          (o) => o.mode === "final_reply" && o.text === text,
        );
      await waitFor(() => Boolean(outbound()));
      assert.equal(outbound()!.reply_to_message_id, replyId);
      return String(outbound()!.delivery_id);
    };
    gateway.autoEmitDeliveryReceipt = false;
    const first = await send("长".repeat(1592) + "!");
    assert.equal((await find(first))?.state, channel === "wechat" ? "pending" : "streaming");
    receipt(first, undefined, "wrong-account");
    gateway.pushEvent("delivery_receipt", {
      type: "delivery_receipt", channel, external_account_id: "fixture_wx",
      delivery_id: first, attempt: 1, status: "delivered",
    });
    await waitFor(
      async () =>
        (await find(first))?.errorClass === `${failurePrefix}-outcome-unknown:timeout`,
    );
    await assert.rejects(
      host.session.retryChannelDelivery({
        accountId,
        commandId: randomUUID(),
        deliveryId: first,
      }),
      /结果未知/,
    );
    receipt(first);
    await waitFor(async () => (await find(first))?.state === "delivered");

    const partial = await send("分段".repeat(800));
    await waitFor(
      async () =>
        (await find(partial))?.errorClass === `${failurePrefix}-outcome-unknown:timeout`,
    );
    receipt(partial, "send-rejected:ilink=-2:part=2/2");
    await waitFor(
      async () =>
        (await find(partial))?.errorClass === "send-rejected:ilink=-2:part=2/2",
    );
    await assert.rejects(
      host.session.retryChannelDelivery({
        accountId,
        commandId: randomUUID(),
        deliveryId: partial,
      }),
      /前 1 段/,
    );
    for (const fault of ["wrong-id", "disconnect"] as const) {
      const id = await send(`合成回执 ${fault}`, fault);
      await waitFor(
        async () =>
          (await find(id))?.errorClass === `${failurePrefix}-outcome-unknown:dispatch`,
      );
    }
    const count = gateway.cursors.length;
    gateway.rejectNextSubscription = true;
    gateway.disconnectSubscribers();
    await waitFor(() => gateway.cursors.length >= count + 2);
    assert.ok(gateway.cursors.at(-1));
    gateway.autoEmitDeliveryReceipt = true;
    const good = await send("重连后的消息");
    await waitFor(async () => (await find(good))?.state === "delivered");
    gateway.autoEmitDeliveryReceipt = false;
    const pending = await send("重启前已经发给网关");
    await host.close();
    host = await open();
    assert.equal(
      (await find(pending))?.errorClass,
      `${failurePrefix}-outcome-unknown:restart`,
    );
    assert.equal((await find(first))?.state, "delivered");
    assert.equal(
      gateway.outbounds.filter((o) => o.mode === "final_reply").length,
      round,
    );
  } finally {
    await host.close();
    await gateway.close();
    await remote.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

}

test("channel_origin v17 能力协商、遗留失败投递自动修复与重启后 reply_turn_id 关联", async () => {
  // Part A: Runtime advertising v17 receives format.version="17" + channel_origin
  const dirV17 = mkdtempSync(join(tmpdir(), "morphz-ch-v17-"));
  const gateway1 = new MockMorphlinkGateway();
  await gateway1.start();
  const runtimeMockV17 = new MockMorphzRuntime({ advertiseChannelV17: true });
  await runtimeMockV17.start();

  const store1 = new WorkspaceStore(join(dirV17, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtimeV17 = new RuntimeBridge(
    store1,
    {
      url: runtimeMockV17.url,
      token: runtimeMockV17.gatewayToken,
      operatorToken: runtimeMockV17.operatorToken,
      namespace: runtimeMockV17.namespace,
      identityMode: "trusted_gateway",
    },
    undefined,
    false,
  );
  const domains1 = await openApplicationDomainsHost(dirV17, store1, undefined, {
    channels: {
      readOwnerApproval: async (center, principal) => {
        assert.equal(center, store1.identity());
        assert.equal(principal, localAccess.principalId);
        return "full_access";
      },
      externalEndpoint: {
        transport: "tcp",
        url: gateway1.url,
        token: gateway1.token,
      },
    },
  });
  const binding1 = domains1.bindRuntime(runtimeV17);

  let closed1 = false;
  let store1b: WorkspaceStore | null = null;
  let runtimeV17b: RuntimeBridge | null = null;
  let domains1b: Awaited<ReturnType<typeof openApplicationDomainsHost>> | null = null;
  let binding1b: ReturnType<typeof domains1.bindRuntime> | null = null;
  try {
    runtimeV17.start();
    await waitFor(() => runtimeMockV17.capabilitiesRequests >= 1);
    await binding1.channels.start();
    const app1 = new Application(store1, {
      runtime: runtimeV17,
      channels: domains1.channels,
      platformWork: domains1.work,
      platformDocuments: domains1.content,
      platformScripts: domains1.content,
      platformReader: domains1.reader,
      workspaceChanges: domains1.workspaceChanges,
    });
    const session1 = app1.session(localAccess);
    const loginSnap = await session1.startChannelLogin({
      channel: "wechat",
      mode: "qr",
    });
    gateway1.confirmLogin(loginSnap.loginId, {
      external_account_id: "wx_v17_1",
      display_name: "WeChat V17",
      owner_peer_id: "wx_owner_1",
      credential_file: "wechat/wx_v17_1.json",
    });
    await waitFor(async () => (await session1.listChannelAccounts({})).accounts.length === 1);
    const wxAcc = (await session1.listChannelAccounts({})).accounts[0]!;

    // Use the Rust MessageAttachment wire shape. A remote session has no
    // access to gateway files, so it must receive the bytes as staged resources.
    const image = Buffer.from("ffd8ffe00102ffd9", "hex");
    const note = Buffer.from("微信文件正文", "utf8");
    gateway1.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_v17_1",
      external_message_id: "wx_ext_msg_999",
      chat_kind: "dm",
      peer_id: "wx_owner_1",
      peer_name: "微信好友",
      channel_principal: "wx_owner_1",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: image.toString("base64"),
        },
        {
          name: "folder\\文件.txt",
          media_type: "application/octet-stream",
          data_base64: note.toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-turn-wechat-v17",
    });
    await waitFor(() => runtimeMockV17.receivedMessages.length === 1);
    const sentMsg = runtimeMockV17.receivedMessages[0]!.body.message as {
      format: { id: string; version: string };
      content: { value: Record<string, unknown> };
    };
    assert.equal(sentMsg.format.id, "morphz.application.input");
    assert.equal(sentMsg.format.version, "17");
    assert.deepEqual(sentMsg.content.value.channel_origin, {
      channel: "wechat",
      account_id: wxAcc.accountId,
      peer_name: "微信好友",
    });

    const staged = [...runtimeMockV17.stagedAttachments];
    assert.deepEqual(staged.map(([, file]) => file), [
      { name: "image.jpg", bytes: image },
      { name: "文件.txt", bytes: note },
    ]);
    assert.deepEqual(sentMsg.content.value.attachments,
      staged.map(([stage_id]) => ({ stage_id })),
    );
    assert.equal(JSON.stringify(sentMsg).includes("data_base64"), false);
    assert.equal(JSON.stringify(sentMsg).includes(image.toString("base64")), false);
    assert.equal(binding1.channels.diagnostics.rejectedAttachments, 0);
    const requestMode = (index: number) =>
      (runtimeMockV17.receivedMessages[index]!.body.activation as {
        permission_mode?: string;
      }).permission_mode;
    assert.equal(requestMode(0), "full_access");

    // Simulate genuine Host restart: stop first Host & open fresh store/runtime/domains/ChannelRouter
    await binding1.channels.stop();
    await binding1.dispatcher.stop();
    await runtimeV17.stop();
    await domains1.close();
    store1.close();
    closed1 = true;

    store1b = new WorkspaceStore(join(dirV17, "workspace.sqlite"), {
      mode: "transport",
    });
    runtimeV17b = new RuntimeBridge(
      store1b,
      {
        url: runtimeMockV17.url,
        token: runtimeMockV17.gatewayToken,
        operatorToken: runtimeMockV17.operatorToken,
        namespace: runtimeMockV17.namespace,
        identityMode: "trusted_gateway",
      },
      undefined,
      false,
    );
    let localApproval = "auto_review";
    domains1b = await openApplicationDomainsHost(dirV17, store1b, undefined, {
      channels: {
        readOwnerApproval: async () => localApproval,
        externalEndpoint: {
          transport: "tcp",
          url: gateway1.url,
          token: gateway1.token,
        },
      },
    });
    binding1b = domains1b.bindRuntime(runtimeV17b);
    runtimeV17b.start();
    await binding1b.channels.start();

    const sessIdV17 = runtimeV17b.channelSessionId(wxAcc.projectId, wxAcc.conversationId);
    const inputEvId = runtimeMockV17.receivedMessages[0]!.eventId;
    await waitFor(() => runtimeMockV17.hasIoSubscriber(sessIdV17));
    runtimeMockV17.emitFinalReply(sessIdV17, inputEvId, "pong v17");
    await waitFor(() =>
      gateway1.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "pong v17",
      ),
    );
    const wxReply = gateway1.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "pong v17",
    )!;
    assert.equal(
      wxReply.reply_to_message_id,
      "gw-turn-wechat-v17",
      "重启后出站回复必须使用持久化的 gw-turn-*，而非微信 external_message_id",
    );

    // Consecutive rounds 2 & 3 on the same session with sequenceless live WS frames
    for (const round of [2, 3]) {
      if (round === 3) {
        localApproval = "full_access";
        store1b.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
          revision: 1,
          sync: { inference: false, target: false, approval: true },
          values: { approval: "request_approval" },
        });
      }
      const prevMsgs = runtimeMockV17.receivedMessages.length;
      gateway1.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_v17_1",
        external_message_id: `wx_ext_msg_${round}`,
        chat_kind: "dm",
        peer_id: "wx_owner_1",
        peer_name: "微信好友",
        channel_principal: "wx_owner_1",
        text: `hello ${round}`,
        permission_mode: "full_access", // Untrusted gateway metadata is ignored.
        attachments: [],
        can_stream: false,
        reply_turn_id: `gw-turn-wechat-${round}`,
      });
      await waitFor(() => runtimeMockV17.receivedMessages.length === prevMsgs + 1);
      assert.equal(requestMode(prevMsgs), round === 2 ? "auto_review" : "request_approval");
      const roundEvId = runtimeMockV17.receivedMessages[prevMsgs]!.eventId;
      if (round === 3) {
        runtimeMockV17.emitApprovalRequested(sessIdV17, roundEvId);
        await waitFor(() => gateway1.outbounds.some((entry) =>
          entry.mode === "proactive_text" &&
          entry.keep_reply_context === true &&
          entry.reply_to_message_id === "gw-turn-wechat-3",
        ));
      }
      runtimeMockV17.emitFinalReply(sessIdV17, roundEvId, `pong ${round}`);
      await waitFor(() =>
        gateway1.outbounds.some(
          (o) => o.mode === "final_reply" && o.text === `pong ${round}`,
        ),
      );
      const roundReply = gateway1.outbounds.find(
        (o) => o.mode === "final_reply" && o.text === `pong ${round}`,
      )!;
      assert.equal(roundReply.reply_to_message_id, `gw-turn-wechat-${round}`);
      assert.equal(roundReply.keep_reply_context, undefined);
    }

    const app1b = new Application(store1b, {
      runtime: runtimeV17b,
      channels: domains1b.channels,
      platformWork: domains1b.work,
      platformDocuments: domains1b.content,
      platformScripts: domains1b.content,
      platformReader: domains1b.reader,
      workspaceChanges: domains1b.workspaceChanges,
    });
    const session1b = app1b.session(localAccess);
    const delivList = await session1b.listChannelDeliveries({
      accountId: wxAcc.accountId,
      limit: 20,
    });
    const outboundDelivs = delivList.deliveries.filter(
      (d) => d.direction === "outbound",
    );
    assert.equal(outboundDelivs.length, 3);
    assert.equal(
      new Set(outboundDelivs.map((d) => d.runtimeEventSeq)).size,
      3,
    );

    // The gateway sees the reply before the Host's coalesced reconnect
    // reconciliation necessarily finishes. Establish an idle baseline without
    // requesting a new tick, and count every /events read after the WS hint.
    const host = runtimeV17b as unknown as {
      wakeTimer?: ReturnType<typeof setTimeout>;
      reconciliation?: Promise<void>;
    };
    const settled = () => !host.wakeTimer && !host.reconciliation;
    await waitFor(settled);
    assert.ok(runtimeMockV17.hasIoSubscriber(sessIdV17));
    const afterSeqCountBefore = runtimeMockV17.eventsAfterSeqRequests;
    runtimeMockV17.emitIntermediateEvent(sessIdV17, "runtime/model_attempt_state");
    await new Promise((r) => setTimeout(r, 120));
    await waitFor(settled);
    assert.ok(runtimeMockV17.hasIoSubscriber(sessIdV17));
    assert.equal(
      runtimeMockV17.eventsAfterSeqRequests,
      afterSeqCountBefore,
      "无关中间 WS 事件不得触发额外 /events 拉取",
    );
  } finally {
    if (binding1b) {
      await binding1b.channels.stop();
      await binding1b.dispatcher.stop();
    }
    if (runtimeV17b) await runtimeV17b.stop();
    if (domains1b) await domains1b.close();
    store1b?.close();
    if (!closed1) {
      await binding1.channels.stop();
      await binding1.dispatcher.stop();
      await runtimeV17.stop();
      await domains1.close();
      store1.close();
    }
    await gateway1.close();
    await runtimeMockV17.close();
    rmSync(dirV17, { recursive: true, force: true });
  }

  // Part B: Retry of legacy broken v1+channel_origin delivery succeeds without v17 AND legacy null reply_to_message_id never falls back to external_message_id
  const dirLegacy = mkdtempSync(join(tmpdir(), "morphz-ch-legacy-"));
  const gateway2 = new MockMorphlinkGateway();
  await gateway2.start();
  const runtimeMockOld = new MockMorphzRuntime({ advertiseChannelV17: false });
  await runtimeMockOld.start();

  const store2 = new WorkspaceStore(join(dirLegacy, "workspace.sqlite"), {
    mode: "transport",
  });
  const runtimeOld = new RuntimeBridge(
    store2,
    {
      url: runtimeMockOld.url,
      token: runtimeMockOld.gatewayToken,
      operatorToken: runtimeMockOld.operatorToken,
      namespace: runtimeMockOld.namespace,
      identityMode: "trusted_gateway",
    },
    undefined,
    false,
  );
  const domains2 = await openApplicationDomainsHost(dirLegacy, store2, undefined, {
    channels: {
      externalEndpoint: {
        transport: "tcp",
        url: gateway2.url,
        token: gateway2.token,
      },
    },
  });
  const binding2 = domains2.bindRuntime(runtimeOld);

  try {
    runtimeOld.start();
    await waitFor(() => runtimeMockOld.capabilitiesRequests >= 1);
    await binding2.channels.start();
    const app2 = new Application(store2, {
      runtime: runtimeOld,
      channels: domains2.channels,
      platformWork: domains2.work,
      platformDocuments: domains2.content,
      platformScripts: domains2.content,
      platformReader: domains2.reader,
      workspaceChanges: domains2.workspaceChanges,
    });
    const session2 = app2.session(localAccess);
    const loginSnap2 = await session2.startChannelLogin({
      channel: "wechat",
      mode: "qr",
    });
    gateway2.confirmLogin(loginSnap2.loginId, {
      external_account_id: "wx_legacy_1",
      display_name: "WeChat Legacy",
      owner_peer_id: "wx_legacy_owner",
      credential_file: "wechat/wx_legacy_1.json",
    });
    await waitFor(async () => (await session2.listChannelAccounts({})).accounts.length === 1);
    const accLegacy = (await session2.listChannelAccounts({})).accounts[0]!;
    const legacySessionId = runtimeOld.channelSessionId(
      accLegacy.projectId,
      accLegacy.conversationId,
    );

    // Seed a legacy inbound delivery with NULL reply_to_message_id (pre-fix DB row)
    const inboundRec = await domains2.content.platform.recordInboundChannelDelivery(
      store2.identity(),
      {
        accountId: accLegacy.accountId,
        conversationId: accLegacy.conversationId,
        peerId: "wx_legacy_owner",
        externalMessageId: "7537255461176180744",
      },
    );
    const legacyInputId = `chin_${randomUUID().replace(/-/g, "")}`;
    await domains2.content.platform.attachInboundDeliveryInputId(
      store2.identity(),
      inboundRec.deliveryId,
      legacySessionId,
      legacyInputId,
    );

    // Seed the exact broken v1 + channel_origin delivery in store2
    const legacyDelivery = {
      inputId: legacyInputId,
      sessionId: legacySessionId,
      rootId: null,
      runtimePostAttempted: true,
      state: "failed",
      error: "Morphz 请求失败（HTTP 422），可重试发送。",
      retryable: true,
      cancelRequested: false,
      causalThreadIds: [],
      request: {
        io_version: "1",
        client_message_id: legacyInputId,
        message: {
          format: { id: "morphz.application.input", version: "1" },
          content: {
            encoding: "json",
            value: {
              text: "ping",
              input_id: legacyInputId,
              channel_origin: {
                channel: "wechat",
                account_id: accLegacy.accountId,
              },
              workspace_id: accLegacy.projectId,
              author_actant_id: localAccess.actantId,
            },
          },
        },
        activation: { mode: "evaluate", dispatch_mode: "parallel" },
        delivery: {
          accept_formats: [
            { id: "morphz.chat", version: "1", encoding: "utf8" },
            { id: "morphz.chat", version: "1", encoding: "json" },
          ],
        },
        client_metadata: {
          kind: "morphz.platform-input",
          version: 1,
          source: {
            projectId: accLegacy.projectId,
            conversationId: accLegacy.conversationId,
            targetActantId: "morphz-agent",
            author: localAccess,
            createdAt: new Date().toISOString(),
            body: "ping",
            channelOrigin: {
              channel: "wechat",
              accountId: accLegacy.accountId,
            },
            sharedDefault: false,
          },
        },
      },
      platformSource: {
        projectId: accLegacy.projectId,
        conversationId: accLegacy.conversationId,
        targetActantId: "morphz-agent",
        author: localAccess,
        createdAt: new Date().toISOString(),
        body: "ping",
        channelOrigin: {
          channel: "wechat",
          accountId: accLegacy.accountId,
        },
        sharedDefault: false,
      },
      platformHeld: false,
    };
    const deliveriesField = (
      runtimeOld as unknown as {
        state: { deliveries: Array<Record<string, unknown>>; sessions: Record<string, Record<string, unknown>> };
        save: (d: Record<string, unknown>) => void;
      }
    );
    deliveriesField.state.sessions[legacySessionId] = {
      id: legacySessionId,
      projectId: accLegacy.projectId,
      conversationId: accLegacy.conversationId,
      artifactId: null,
      scope: "workspace",
      sharedDefault: false,
      platform: true,
      cursor: 0,
      events: [],
    };
    deliveriesField.state.deliveries.push(legacyDelivery);
    deliveriesField.save(legacyDelivery);

    await runtimeOld.as(localAccess, () =>
      runtimeOld.retryPlatformInput(legacyInputId),
    );
    await waitFor(() =>
      runtimeMockOld.receivedMessages.length === 1 ||
      legacyDelivery.state === "failed",
    );
    assert.equal(legacyDelivery.error, null, `unexpected failure: ${legacyDelivery.error}`);
    assert.equal(runtimeMockOld.receivedMessages.length, 1);
    const retriedMsg = runtimeMockOld.receivedMessages[0]!.body.message as {
      format: { id: string; version: string };
      content: { value: Record<string, unknown> };
    };
    assert.equal(retriedMsg.format.version, "1");
    assert.equal("channel_origin" in retriedMsg.content.value, false);

    // Ensure history still shows channelOrigin for the retried legacy input
    const histLegacy = await runtimeOld.platformConversationHistory(
      {
        projectId: accLegacy.projectId,
        conversationId: accLegacy.conversationId,
      },
      localAccess,
    );
    assert.deepEqual(histLegacy.inputs[0]?.channelOrigin, {
      channel: "wechat",
      accountId: accLegacy.accountId,
    });

    // When replying to that legacy inbound row, reply_to_message_id MUST remain absent (not external_message_id)
    const legacyEventId = runtimeMockOld.receivedMessages[0]!.eventId;
    await waitFor(() => runtimeMockOld.hasIoSubscriber(legacySessionId));
    runtimeMockOld.emitFinalReply(legacySessionId, legacyEventId, "legacy pong");
    await waitFor(() =>
      gateway2.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "legacy pong",
      ),
    );
    const legacyReply = gateway2.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "legacy pong",
    )!;
    assert.equal(legacyReply.reply_to_message_id, undefined);
  } finally {
    await binding2.channels.stop();
    await binding2.dispatcher.stop();
    await runtimeOld.stop();
    await domains2.close();
    store2.close();
    await gateway2.close();
    await runtimeMockOld.close();
    rmSync(dirLegacy, { recursive: true, force: true });
  }
});

test("WeChat outbound attachments: PDF+text, attachment-only no_reply, plain-text path safety & partial failure quarantine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-out-att-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime();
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
  const binding = domains.bindRuntime(runtime);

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
      external_account_id: "wx_out_acc_1",
      display_name: "WeChat Outbound",
      owner_peer_id: "wx_owner_out",
      credential_file: "wechat/wx_out_acc_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const wxAcc = (await session.listChannelAccounts({})).accounts[0]!;
    const sessId = runtime.channelSessionId(
      wxAcc.projectId,
      wxAcc.conversationId,
    );
    const bridge = binding.channels.outboundAttachmentBridge();
    const agentTools = runtimeAgentTools(
      runtime,
      "test-wx-out-tools-token",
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
        channelOutboundAttachments: bridge,
      },
    );
    // Verify channels.attach-reply discovery, describe contract, and foreground-only guard
    const fakeInvocation = {
      job_id: "job_wx_disc",
      tool_call_id: "call_wx_disc",
      session_id: sessId,
      context_id: `mw-context-${runtimeMock.namespace}`,
      principal_id: runtime.principalId(localAccess.principalId),
      agent_id: "morphz-agent",
      thread_id: "thread_wx_disc",
      target_id: "target_wx_disc",
    };
    const origToolScope = runtime.toolScope.bind(runtime);
    let mockPlatformSource: "input" | "task-run" = "input";
    (runtime as unknown as { toolScope: typeof runtime.toolScope }).toolScope = async () => ({
      projectId: wxAcc.projectId,
      platform: true,
      platformSource: mockPlatformSource,
      conversationId: wxAcc.conversationId,
      inputId: "chin_disc_check",
      access: localAccess,
    });
    try {
      const listed = (await agentTools.call({
        protocol: 1,
        tool: "host_morphz",
        invocation: fakeInvocation,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels" },
        },
      })) as { ok: boolean; operations: Array<{ id: string }> };
      assert.equal(listed.ok, true);
      assert.ok(
        listed.operations.some((op) => op.id === "channels.attach-reply"),
        "channels.attach-reply must be discoverable in foreground input",
      );
      const described = (await agentTools.call({
        protocol: 1,
        tool: "host_morphz",
        invocation: fakeInvocation,
        arguments: {
          action: "operations",
          operations: {
            action: "describe",
            operationId: "channels.attach-reply",
          },
        },
      })) as { ok: boolean; operation: { id: string; parameters: { properties: Record<string, unknown> } } };
      assert.equal(described.ok, true);
      assert.equal(described.operation.id, "channels.attach-reply");
      assert.ok("source" in described.operation.parameters.properties);
      assert.ok("intent" in described.operation.parameters.properties);

      // Background task-run MUST NOT see or invoke channels.attach-reply
      mockPlatformSource = "task-run";
      const bgListed = (await agentTools.call({
        protocol: 1,
        tool: "host_morphz",
        invocation: fakeInvocation,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels" },
        },
      })) as { ok: boolean; total: number };
      assert.equal(bgListed.total, 0);
      await assert.rejects(
        () =>
          Promise.resolve(
            agentTools.call({
              protocol: 1,
              tool: "host_morphz",
              invocation: fakeInvocation,
              arguments: {
                action: "operations",
                operations: {
                  action: "invoke",
                  operationId: "channels.attach-reply",
                  parameters: {
                    source: { kind: "workspace", path: "a.pdf" },
                  },
                },
              },
            }),
          ),
        /不可使用此操作/,
      );
    } finally {
      (runtime as unknown as { toolScope: typeof runtime.toolScope }).toolScope = origToolScope;
    }

    const syntheticPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
      "utf8",
    );
    const pdfHash = createHash("sha256").update(syntheticPdf).digest("hex");

    // Turn 1: PDF + text in the same final_reply
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      external_message_id: "wx_in_pdf_1",
      chat_kind: "dm",
      peer_id: "wx_owner_out",
      peer_name: "Owner",
      channel_principal: "wx_owner_out",
      text: "把报告发我",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-pdf-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    const msg1 = runtimeMock.receivedMessages[0]!;
    const input1Id = String(
      (
        msg1.body.message as { content: { value: { input_id: string } } }
      ).content.value.input_id,
    );
    const target1 = await bridge.resolveTarget({
      tenantId: store.identity(),
      principalId: localAccess.principalId,
      actorActantId: localAccess.actantId,
      projectId: wxAcc.projectId,
      conversationId: wxAcc.conversationId,
      inputId: input1Id,
      channelOrigin: { channel: "wechat", accountId: wxAcc.accountId },
    });
    await bridge.stageAttachment(target1, {
      commandId: "cmd_wx_pdf_1",
      sourceKind: "workspace",
      sourceRef: "reports/q4.pdf",
      name: "季度报告.pdf",
      bytes: syntheticPdf,
      expectedSha256: pdfHash,
    });
    await waitFor(() => runtimeMock.hasIoSubscriber(sessId));
    gateway.autoEmitDeliveryReceipt = false;
    runtimeMock.emitFinalReply(sessId, msg1.eventId, "已附上季度报告 PDF。");
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "已附上季度报告 PDF。",
      ),
    );
    const out1 = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "已附上季度报告 PDF。",
    )!;
    const attPaths1 = out1.attachments as string[];
    assert.equal(Array.isArray(attPaths1), true);
    assert.equal(attPaths1.length, 1);
    assert.equal(existsSync(attPaths1[0]!), true);
    assert.deepEqual(readFileSync(attPaths1[0]!), syntheticPdf);

    // Emit delivered receipt -> temp file MUST be cleaned up
    gateway.pushEvent("delivery_receipt", {
      type: "delivery_receipt",
      delivery_id: out1.delivery_id,
      attempt: 0,
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      status: "delivered",
    });
    await waitFor(() => !existsSync(attPaths1[0]!));

    // Turn 2: attachment-only via chat/no_reply (omits text, sends attachments)
    gateway.autoEmitDeliveryReceipt = true;
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      external_message_id: "wx_in_pdf_2",
      chat_kind: "dm",
      peer_id: "wx_owner_out",
      peer_name: "Owner",
      channel_principal: "wx_owner_out",
      text: "只发文件",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-pdf-2",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    const msg2 = runtimeMock.receivedMessages[1]!;
    const input2Id = String(
      (
        msg2.body.message as { content: { value: { input_id: string } } }
      ).content.value.input_id,
    );
    const target2 = await bridge.resolveTarget({
      tenantId: store.identity(),
      principalId: localAccess.principalId,
      actorActantId: localAccess.actantId,
      projectId: wxAcc.projectId,
      conversationId: wxAcc.conversationId,
      inputId: input2Id,
      channelOrigin: { channel: "wechat", accountId: wxAcc.accountId },
    });
    await bridge.stageAttachment(target2, {
      commandId: "cmd_wx_pdf_2",
      sourceKind: "workspace",
      sourceRef: "only.pdf",
      name: "纯附件.pdf",
      bytes: syntheticPdf,
      expectedSha256: pdfHash,
    });
    const beforeOut2 = gateway.outbounds.length;
    runtimeMock.emitNoReply(sessId, msg2.eventId);
    await waitFor(() =>
      gateway.outbounds
        .slice(beforeOut2)
        .some((o) => o.mode === "final_reply" && Array.isArray(o.attachments)),
    );
    const out2 = gateway.outbounds
      .slice(beforeOut2)
      .find((o) => o.mode === "final_reply" && Array.isArray(o.attachments))!;
    assert.equal(out2.text, undefined);
    assert.equal((out2.attachments as string[]).length, 1);

    // Turn 3: plain text containing local file paths MUST NOT auto-attach
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      external_message_id: "wx_in_plain_3",
      chat_kind: "dm",
      peer_id: "wx_owner_out",
      peer_name: "Owner",
      channel_principal: "wx_owner_out",
      text: "路径在哪",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-plain-3",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 3);
    const msg3 = runtimeMock.receivedMessages[2]!;
    const pathText = "文件在 /etc/passwd 和 ./reports/q4.pdf";
    runtimeMock.emitFinalReply(sessId, msg3.eventId, pathText);
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === pathText,
      ),
    );
    const out3 = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === pathText,
    )!;
    assert.equal(out3.attachments, undefined);

    // Turn 4: partial attachment failure -> quarantined, manual retry blocked, temp cleaned
    gateway.autoEmitDeliveryReceipt = false;
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      external_message_id: "wx_in_partial_4",
      chat_kind: "dm",
      peer_id: "wx_owner_out",
      peer_name: "Owner",
      channel_principal: "wx_owner_out",
      text: "发部分失败测试",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-partial-4",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 4);
    const msg4 = runtimeMock.receivedMessages[3]!;
    const input4Id = String(
      (
        msg4.body.message as { content: { value: { input_id: string } } }
      ).content.value.input_id,
    );
    const target4 = await bridge.resolveTarget({
      tenantId: store.identity(),
      principalId: localAccess.principalId,
      actorActantId: localAccess.actantId,
      projectId: wxAcc.projectId,
      conversationId: wxAcc.conversationId,
      inputId: input4Id,
      channelOrigin: { channel: "wechat", accountId: wxAcc.accountId },
    });
    await bridge.stageAttachment(target4, {
      commandId: "cmd_wx_partial_4",
      sourceKind: "workspace",
      sourceRef: "partial.pdf",
      name: "部分失败.pdf",
      bytes: syntheticPdf,
      expectedSha256: pdfHash,
    });
    runtimeMock.emitFinalReply(sessId, msg4.eventId, "部分失败测试回复");
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "部分失败测试回复",
      ),
    );
    const out4 = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "部分失败测试回复",
    )!;
    const partialPath = (out4.attachments as string[])[0]!;
    gateway.pushEvent("delivery_receipt", {
      type: "delivery_receipt",
      delivery_id: out4.delivery_id,
      attempt: 0,
      channel: "wechat",
      external_account_id: "wx_out_acc_1",
      status: "retryable_failed",
      reason_class: "wechat-attachment-partial:text-sent:attachment=1/1",
    });
    await waitFor(() => !existsSync(partialPath));
    await assert.rejects(
      () =>
        session.retryChannelDelivery({
          commandId: randomUUID(),
          accountId: wxAcc.accountId,
          deliveryId: String(out4.delivery_id),
        }),
      /未重复发送/,
    );
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("service 宿主无 readOwnerApproval 时同步开关开启仍可为本人微信透传 full_access", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-ch-svc-sync-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
  // 模拟 apps/service：未传入 Electron 专属 readOwnerApproval。
  const domains = await openApplicationDomainsHost(dir, store, undefined, {
    channels: {
      externalEndpoint: {
        transport: "tcp",
        url: gateway.url,
        token: gateway.token,
      },
    },
  });
  const binding = domains.bindRuntime(runtime);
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
      external_account_id: "wx_svc_1",
      display_name: "WeChat Service Sync",
      owner_peer_id: "wx_owner_svc",
      credential_file: "wechat/wx_svc_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );

    const requestMode = (index: number) =>
      (
        runtimeMock.receivedMessages[index]!.body.activation as {
          permission_mode?: string;
        }
      ).permission_mode;

    // 1) sync.approval = false 时，即使入站携带伪造 permission_mode，也不下发 full_access
    store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
      revision: 1,
      sync: { inference: false, target: false, approval: false },
      values: { approval: "full_access" },
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_svc_1",
      external_message_id: "wx_svc_msg_1",
      chat_kind: "dm",
      peer_id: "wx_owner_svc",
      peer_name: "本人",
      channel_principal: "wx_owner_svc",
      text: "unsynced check",
      permission_mode: "full_access",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-svc-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    assert.equal(requestMode(0), undefined);

    // 2) sync.approval = true 时，无 readOwnerApproval 也能从 serviceState 透传 full_access
    store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
      revision: 2,
      sync: { inference: false, target: false, approval: true },
      values: { approval: "full_access" },
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_svc_1",
      external_message_id: "wx_svc_msg_2",
      chat_kind: "dm",
      peer_id: "wx_owner_svc",
      peer_name: "本人",
      channel_principal: "wx_owner_svc",
      text: "synced check",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-svc-2",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    assert.equal(requestMode(1), "full_access");
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat ignores diagnostic response_protocol_error and non-terminal session/io_state, tracks activeChannels on /api/health, and fences concurrent dispatches and listener races", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-dup-fix-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
  const binding = domains.bindRuntime(runtime);
  const httpApp = createAppServer(store, {
    port: 0,
    webRoot: dir,
    runtime,
    channels: domains.channels,
    platformWork: domains.work,
    platformDocuments: domains.content,
    platformScripts: domains.content,
    platformReader: domains.reader,
    workspaceChanges: domains.workspaceChanges,
  });
  const appPort = await listenHttp(httpApp);
  const readHealth = async () =>
    (await (await fetch(`http://127.0.0.1:${appPort}/api/health`)).json()) as {
      activeChannels: number;
    };

  try {
    runtime.start();
    await waitFor(() => runtimeMock.capabilitiesRequests >= 1);
    await binding.channels.start();
    assert.equal((await readHealth()).activeChannels, 0);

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
      external_account_id: "wx_dup_1",
      display_name: "WeChat Dedup Fixture",
      owner_peer_id: "wx_owner_dup",
      credential_file: "wechat/wx_dup_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const account = (await session.listChannelAccounts({})).accounts[0]!;
    assert.equal((await readHealth()).activeChannels, 1);

    // 1) Diagnostic response_protocol_error & non-terminal session/io_state must NOT send error notices.
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_dup_1",
      external_message_id: "wx_dup_in_1",
      chat_kind: "dm",
      peer_id: "wx_owner_dup",
      peer_name: "本人",
      channel_principal: "wx_owner_dup",
      text: "hello diagnostic",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn-dup-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    const inbound = runtimeMock.receivedMessages[0]!;
    const sessionId = inbound.sessionId;
    const rootTurnId = inbound.eventId;

    runtimeMock.emitCustomSessionEvent(
      sessionId,
      "runtime/response_protocol_error",
      {
        root_turn_id: rootTurnId,
        reason: "transient parse retry",
        error: "transient parse retry",
      },
    );
    runtimeMock.emitCustomSessionEvent(sessionId, "session/io_state", {
      root_turn_id: rootTurnId,
      terminal_kind: "running",
      message: "still working",
    });
    runtimeMock.emitFinalReply(sessionId, rootTurnId, "only-final-reply");

    await waitFor(
      () =>
        gateway.outbounds.filter(
          (o) => o.channel === "wechat" && o.text === "only-final-reply",
        ).length === 1,
    );
    await new Promise((r) => setTimeout(r, 80));
    const sent = gateway.outbounds.filter(
      (o) => o.channel === "wechat" && o.mode !== "typing",
    );
    assert.equal(
      sent.length,
      1,
      `expected exactly 1 outbound reply, got ${JSON.stringify(sent)}`,
    );
    assert.equal(sent[0]!.mode, "final_reply");
    assert.equal(sent[0]!.text, "only-final-reply");

    // 2) Synchronous dispatch fence prevents duplicate concurrent WeChat sends for same (deliveryId, attempt).
    const beforeConcurrent = gateway.outbounds.length;
    const router = binding.channels as unknown as {
      dispatchOutboundToGateway: (...args: unknown[]) => Promise<void>;
      disposeRuntimeListener: (accountId: string) => void;
      attachRuntimeOutboundListener: (acc: ChannelAccountView) => Promise<void>;
      runtimeListeners: Map<string, () => void>;
    };
    const deliveryId = `deliv_concurrent_${randomUUID().slice(0, 8)}`;
    await Promise.all([
      router.dispatchOutboundToGateway(
        account,
        deliveryId,
        "wx_owner_dup",
        "final_reply",
        "fenced-once",
        "turn-dup-1",
        false,
        undefined,
        0,
      ),
      router.dispatchOutboundToGateway(
        account,
        deliveryId,
        "wx_owner_dup",
        "final_reply",
        "fenced-once",
        "turn-dup-1",
        false,
        undefined,
        0,
      ),
    ]);
    assert.equal(gateway.outbounds.length - beforeConcurrent, 1);

    // 3) Listener generation guard disposes stale in-flight attach when account is disposed mid-attach.
    router.disposeRuntimeListener(account.accountId);
    const origObserve = runtime.observeChannelSession.bind(runtime);
    let releaseObserve!: () => void;
    let disposedCount = 0;
    const observeStarted = new Promise<void>((resolve) => {
      (runtime as unknown as { observeChannelSession: typeof runtime.observeChannelSession }).observeChannelSession =
        async (...args) => {
          resolve();
          await new Promise<void>((r) => {
            releaseObserve = r;
          });
          const realDispose = await origObserve(...args);
          return () => {
            disposedCount += 1;
            realDispose();
          };
        };
    });
    const attachPromise = router.attachRuntimeOutboundListener({
      ...account,
      ownerPrincipalId: localAccess.principalId,
    } as ChannelAccountView);
    await observeStarted;
    router.disposeRuntimeListener(account.accountId);
    releaseObserve();
    await attachPromise;
    (runtime as unknown as { observeChannelSession: typeof runtime.observeChannelSession }).observeChannelSession =
      origObserve;
    assert.equal(disposedCount, 1);
    assert.equal(router.runtimeListeners.size, 0);

    // 4) Pausing updates in-memory activeChannels to 0.
    const latestAccount = (await session.listChannelAccounts({})).accounts.find(
      (item) => item.accountId === account.accountId,
    );
    assert.ok(
      latestAccount,
      "expected WeChat account to remain present before pausing",
    );
    await session.updateChannelAccount({
      accountId: account.accountId,
      commandId: randomUUID(),
      expectedRevision: latestAccount.revision,
      paused: true,
    });
    assert.equal((await readHealth()).activeChannels, 0);
  } finally {
    httpApp.closeAllConnections?.();
    httpApp.close();
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat inbound media burst coalescing: merges multi-image bursts, preserves order/names/latest turn token, flushes on trailing text or overflow, zero-delay plain text, shared quota charged once, dedup and stop cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-coalesce-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
      // Use the production burst windows: real gateway and store work between
      // arrivals can exceed the former 120 ms idle window on hosted runners.
    },
  });
  const binding = domains.bindRuntime(runtime);

  const makeJpeg = (tag: number) =>
    Buffer.from(`ffd8ffe000${tag.toString(16).padStart(2, "0")}ffd9`, "hex");

  const getSentMsg = (index: number) =>
    runtimeMock.receivedMessages[index]!.body.message as {
      content: {
        value: {
          text: string;
          attachments?: Array<{ stage_id: string }>;
        };
      };
    };

  const getStagedNamesForMsg = (index: number) => {
    const atts = getSentMsg(index).content.value.attachments ?? [];
    return atts.map((a) => runtimeMock.stagedAttachments.get(a.stage_id)?.name);
  };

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
      external_account_id: "wx_coal_1",
      display_name: "WeChat Coalesce Owner",
      owner_peer_id: "wx_owner_coal",
      credential_file: "wechat/wx_coal_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const ownerAccount = (await session.listChannelAccounts({})).accounts[0]!;
    const tenantId = store.identity();
    const ownerSessionId = runtime.channelSessionId(
      ownerAccount.projectId,
      ownerAccount.conversationId,
    );

    // 1) 3 staggered WeChat images (all named image.jpg, text "[image]") -> 1 input, 1 typing, disambiguated names, latest turn token, all 3 deliveries bound.
    for (let i = 1; i <= 3; i += 1) {
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_coal_1",
        external_message_id: `wx_burst3_${i}`,
        chat_kind: "dm",
        peer_id: "wx_owner_coal",
        peer_name: "本人",
        channel_principal: "wx_owner_coal",
        text: "[image]",
        attachments: [
          {
            name: "image.jpg",
            media_type: "image/jpeg",
            data_base64: makeJpeg(i).toString("base64"),
          },
        ],
        can_stream: false,
        reply_turn_id: `turn-burst3-${i}`,
      });
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    const typingBurst1 = gateway.outbounds.filter(
      (o) => o.external_account_id === "wx_coal_1" && o.mode === "typing",
    );
    assert.equal(typingBurst1.length, 1);
    assert.equal(getSentMsg(0).content.value.text, "[image]");
    assert.deepEqual(getStagedNamesForMsg(0), [
      "image.jpg",
      "image_2.jpg",
      "image_3.jpg",
    ]);
    assert.equal(binding.channels.diagnostics.coalescedInboundMessages, 2);

    // Outbound reply uses the 3rd image's reply_turn_id.
    await waitFor(() => runtimeMock.hasIoSubscriber(ownerSessionId));
    const beforeReply1 = gateway.outbounds.length;
    runtimeMock.emitFinalReply(
      ownerSessionId,
      runtimeMock.receivedMessages[0]!.eventId,
      "收到3张图",
    );
    await waitFor(() =>
      gateway.outbounds
        .slice(beforeReply1)
        .some((o) => o.mode === "final_reply" && o.text === "收到3张图"),
    );
    const reply1 = gateway.outbounds
      .slice(beforeReply1)
      .find((o) => o.mode === "final_reply" && o.text === "收到3张图")!;
    assert.equal(reply1.reply_to_message_id, "turn-burst3-3");

    // All 3 inbound deliveries point to the same runtimeInputId, and lookup returns the latest (3rd) reply token.
    const delivList = await session.listChannelDeliveries({
      accountId: ownerAccount.accountId,
      limit: 20,
    });
    const burst3Deliveries = delivList.deliveries.filter(
      (d) =>
        d.direction === "inbound" &&
        d.externalMessageId?.startsWith("wx_burst3_"),
    );
    assert.equal(burst3Deliveries.length, 3);
    const mergedInputId = burst3Deliveries[0]!.runtimeInputId;
    assert.ok(mergedInputId);
    for (const d of burst3Deliveries) {
      assert.equal(d.runtimeInputId, mergedInputId);
    }
    const latestLookup =
      await domains.content.platform.findInboundDeliveryByInputInternal(
        tenantId,
        ownerAccount.accountId,
        mergedInputId,
      );
    assert.equal(latestLookup?.replyToMessageId, "turn-burst3-3");
    assert.equal(latestLookup?.externalMessageId, "wx_burst3_3");

    // 2) Full 9-image WeChat burst -> single input with all 9 images.
    for (let i = 1; i <= 9; i += 1) {
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_coal_1",
        external_message_id: `wx_burst9_${i}`,
        chat_kind: "dm",
        peer_id: "wx_owner_coal",
        peer_name: "本人",
        channel_principal: "wx_owner_coal",
        text: "[image]",
        attachments: [
          {
            name: "image.jpg",
            media_type: "image/jpeg",
            data_base64: makeJpeg(10 + i).toString("base64"),
          },
        ],
        can_stream: false,
        reply_turn_id: `turn-burst9-${i}`,
      });
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    assert.equal(getStagedNamesForMsg(1).length, 9);
    assert.deepEqual(getStagedNamesForMsg(1), [
      "image.jpg",
      "image_2.jpg",
      "image_3.jpg",
      "image_4.jpg",
      "image_5.jpg",
      "image_6.jpg",
      "image_7.jpg",
      "image_8.jpg",
      "image_9.jpg",
    ]);

    // 3) 11-image overflow burst -> split losslessly into 9 + 2 inputs.
    for (let i = 1; i <= 11; i += 1) {
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_coal_1",
        external_message_id: `wx_burst11_${i}`,
        chat_kind: "dm",
        peer_id: "wx_owner_coal",
        peer_name: "本人",
        channel_principal: "wx_owner_coal",
        text: "[image]",
        attachments: [
          {
            name: "image.jpg",
            media_type: "image/jpeg",
            data_base64: makeJpeg(30 + i).toString("base64"),
          },
        ],
        can_stream: false,
        reply_turn_id: `turn-burst11-${i}`,
      });
      await new Promise((r) => setTimeout(r, 10));
    }
    await waitFor(() => runtimeMock.receivedMessages.length === 4);
    assert.equal(getStagedNamesForMsg(2).length, 9);
    assert.deepEqual(getStagedNamesForMsg(3), ["image.jpg", "image_2.jpg"]);

    // 4) Duplicate replay during buffer window does not duplicate images.
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_1",
      external_message_id: "wx_dedup_mid_1",
      chat_kind: "dm",
      peer_id: "wx_owner_coal",
      peer_name: "本人",
      channel_principal: "wx_owner_coal",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(51).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-dedup-mid-1",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_1",
      external_message_id: "wx_dedup_mid_2",
      chat_kind: "dm",
      peer_id: "wx_owner_coal",
      peer_name: "本人",
      channel_principal: "wx_owner_coal",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(52).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-dedup-mid-2",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_1",
      external_message_id: "wx_dedup_mid_2",
      chat_kind: "dm",
      peer_id: "wx_owner_coal",
      peer_name: "本人",
      channel_principal: "wx_owner_coal",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(52).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-dedup-mid-2-dup",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 5);
    assert.deepEqual(getStagedNamesForMsg(4), ["image.jpg", "image_2.jpg"]);
    assert.equal(binding.channels.diagnostics.deduplicatedInbound, 1);

    // 5) Shared member 3-image burst -> 1 input, quota decremented by 1 (not 3).
    const sharedMember = await session.sharingMembersCreate({
      displayName: "测试好友",
      quota: { dailyMessages: 2 },
    });
    await domains.content.platform.bindSharedInviteeWechatAccountInternal({
      tenantId,
      ownerPrincipalId: localAccess.principalId,
      memberId: sharedMember.memberId,
      externalAccountId: "wx_shared_coal",
      peerId: "wx_peer_shared",
      peerName: "测试好友微信",
      credentialRef: "wechat/wx_shared_coal.json",
    });
    for (let i = 1; i <= 3; i += 1) {
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_shared_coal",
        external_message_id: `wx_sh_img_${i}`,
        chat_kind: "dm",
        peer_id: "wx_peer_shared",
        peer_name: "测试好友微信",
        channel_principal: "wx_peer_shared",
        text: "[image]",
        attachments: [
          {
            name: "image.jpg",
            media_type: "image/jpeg",
            data_base64: makeJpeg(60 + i).toString("base64"),
          },
        ],
        can_stream: false,
        reply_turn_id: `turn-sh-img-${i}`,
      });
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitFor(() => runtimeMock.receivedMessages.length === 6);
    assert.equal(getStagedNamesForMsg(5).length, 3);
    const membersAfter = await session.sharingMembersList({ limit: 10 });
    const updatedMember = membersAfter.members.find(
      (m) => m.memberId === sharedMember.memberId,
    );
    assert.equal(updatedMember?.usage.dailyMessages, 1);
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat inbound media coalescing: trailing text flushes immediately, plain text has zero delay, and stop() clears pending buffers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wx-coal-fast-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
      // Deliberately long window to prove trailing-text flush and plain-text fast path do NOT wait.
      inboundMediaCoalesceMs: 5000,
      inboundMediaMaxWaitMs: 12000,
    },
  });
  const binding = domains.bindRuntime(runtime);

  const makeJpeg = (tag: number) =>
    Buffer.from(`ffd8ffe001${tag.toString(16).padStart(2, "0")}ffd9`, "hex");

  const getSentMsg = (index: number) =>
    runtimeMock.receivedMessages[index]!.body.message as {
      content: {
        value: {
          text: string;
          attachments?: Array<{ stage_id: string }>;
        };
      };
    };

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
      external_account_id: "wx_coal_fast",
      display_name: "WeChat Fast Path",
      owner_peer_id: "wx_owner_fast",
      credential_file: "wechat/wx_coal_fast.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const account = (await session.listChannelAccounts({})).accounts[0]!;
    const sessId = runtime.channelSessionId(
      account.projectId,
      account.conversationId,
    );

    // 1) Plain text message bypasses the 5000ms coalesce window (zero delay).
    const plainStart = Date.now();
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_fast",
      external_message_id: "wx_plain_1",
      chat_kind: "dm",
      peer_id: "wx_owner_fast",
      peer_name: "本人",
      channel_principal: "wx_owner_fast",
      text: "你好，立刻处理",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn-plain-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1, 1500);
    assert.ok(Date.now() - plainStart < 1500);
    assert.equal(getSentMsg(0).content.value.text, "你好，立刻处理");

    // 2) 2 images followed by a trailing text instruction -> merges & flushes immediately, strips "[image]" placeholders, uses text reply token.
    const trailingStart = Date.now();
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_fast",
      external_message_id: "wx_trail_img_1",
      chat_kind: "dm",
      peer_id: "wx_owner_fast",
      peer_name: "本人",
      channel_principal: "wx_owner_fast",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(1).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-trail-1",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_fast",
      external_message_id: "wx_trail_img_2",
      chat_kind: "dm",
      peer_id: "wx_owner_fast",
      peer_name: "本人",
      channel_principal: "wx_owner_fast",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(2).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-trail-2",
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(runtimeMock.receivedMessages.length, 1);
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_fast",
      external_message_id: "wx_trail_text",
      chat_kind: "dm",
      peer_id: "wx_owner_fast",
      peer_name: "本人",
      channel_principal: "wx_owner_fast",
      text: "帮我对比这两张图",
      attachments: [],
      can_stream: false,
      reply_turn_id: "turn-trail-text",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 2, 1500);
    assert.ok(Date.now() - trailingStart < 1500);
    assert.equal(getSentMsg(1).content.value.text, "帮我对比这两张图");
    assert.equal(getSentMsg(1).content.value.attachments?.length, 2);

    await waitFor(() => runtimeMock.hasIoSubscriber(sessId));
    const beforeReply = gateway.outbounds.length;
    runtimeMock.emitFinalReply(
      sessId,
      runtimeMock.receivedMessages[1]!.eventId,
      "对比结果",
    );
    await waitFor(() =>
      gateway.outbounds
        .slice(beforeReply)
        .some((o) => o.mode === "final_reply" && o.text === "对比结果"),
    );
    const trailReply = gateway.outbounds
      .slice(beforeReply)
      .find((o) => o.mode === "final_reply" && o.text === "对比结果")!;
    assert.equal(trailReply.reply_to_message_id, "turn-trail-text");

    // 3) stop() cancels pending buffered media without submitting.
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_coal_fast",
      external_message_id: "wx_stop_img",
      chat_kind: "dm",
      peer_id: "wx_owner_fast",
      peer_name: "本人",
      channel_principal: "wx_owner_fast",
      text: "[image]",
      attachments: [
        {
          name: "image.jpg",
          media_type: "image/jpeg",
          data_base64: makeJpeg(9).toString("base64"),
        },
      ],
      can_stream: false,
      reply_turn_id: "turn-stop-img",
    });
    const pendingRouter = binding.channels as unknown as {
      pendingInboundBatches: Map<string, unknown>;
    };
    await waitFor(() => pendingRouter.pendingInboundBatches.size === 1);
    await binding.channels.stop();
    assert.equal(pendingRouter.pendingInboundBatches.size, 0);
    assert.equal(runtimeMock.receivedMessages.length, 2);
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat async thread_delivery omits consumed reply_to_message_id on send and legacy retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wechat-async-delivery-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
  const binding = domains.bindRuntime(runtime);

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
      external_account_id: "wx_async_1",
      display_name: "WeChat Async",
      owner_peer_id: "wx_owner_async",
      credential_file: "wechat/wx_async_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );
    const account = (await session.listChannelAccounts({})).accounts[0]!;
    const sessId = runtime.channelSessionId(
      account.projectId,
      account.conversationId,
    );

    // 1. Inbound WeChat message with single-turn ticket.
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_async_1",
      external_message_id: "wx_ext_async_1",
      chat_kind: "dm",
      peer_id: "wx_owner_async",
      peer_name: "Eric",
      channel_principal: "wx_owner_async",
      text: "写完之后在这里回复我一下",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-wechat-async-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    const inputEventId = runtimeMock.receivedMessages[0]!.eventId;
    await waitFor(() => runtimeMock.hasIoSubscriber(sessId));

    // 2. Immediate turn_reply keeps bound reply_to_message_id (consumes the turn ticket in MorphLink).
    runtimeMock.emitFinalReply(
      sessId,
      inputEventId,
      "好，写完通知你",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "好，写完通知你",
      ),
    );
    const ackOutbound = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "好，写完通知你",
    )!;
    assert.equal(ackOutbound.reply_to_message_id, "gw-turn-wechat-async-1");
    gateway.pushEvent("delivery_receipt", {
      type: "delivery_receipt",
      delivery_id: ackOutbound.delivery_id,
      channel: "wechat",
      external_account_id: "wx_async_1",
      status: "delivered",
      attempt: 0,
    });

    // 3. Deferred thread_delivery omits stale reply_to_message_id while keeping IM inputId attribution.
    runtimeMock.emitThreadDelivery(
      sessId,
      inputEventId,
      "第三稿 BP 已完成，共 24 页。",
      "thread_bp_v3",
    );
    await waitFor(() =>
      gateway.outbounds.some(
        (o) => o.mode === "final_reply" && o.text === "第三稿 BP 已完成，共 24 页。",
      ),
    );
    const asyncOutbound = gateway.outbounds.find(
      (o) => o.mode === "final_reply" && o.text === "第三稿 BP 已完成，共 24 页。",
    )!;
    assert.equal(asyncOutbound.reply_to_message_id, undefined);

    const listed = await session.listChannelDeliveries({
      accountId: account.accountId,
    });
    const asyncDelivery = listed.deliveries.find(
      (d) => d.deliveryId === asyncOutbound.delivery_id,
    )!;
    assert.equal(asyncDelivery.origin, "im");
    assert.equal(asyncDelivery.runtimeInputId, ackOutbound.delivery_id ? listed.deliveries.find((d) => d.deliveryId === ackOutbound.delivery_id)!.runtimeInputId : null);
    assert.equal(asyncDelivery.replyToMessageId, null);

    // 4. Manual retry of legacy quarantined thread_delivery drops stale reply_to_message_id,
    //    whereas retry of an ordinary turn_reply keeps its reply_to_message_id.
    const legacyAsyncId = `delivery_reply_legacy_${randomUUID().slice(0, 8)}`;
    const legacyAsyncSeq = runtimeMock.recordStoredEvent(sessId, {
      id: legacyAsyncId,
      topic: "chat/reply",
      payload: {
        session_id: sessId,
        root_turn_id: legacyAsyncId,
        delivery_kind: "thread_delivery",
        thread_kind: "delivery",
        disposition: "deliver",
        covers: ["thread_bp_legacy"],
        result_event_ids: ["thread_result_legacy"],
        text: "旧版隔离的异步交付",
      },
    });
    const legacyAsync = await domains.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: account.accountId,
        runtimeSessionId: sessId,
        runtimeInputId: asyncDelivery.runtimeInputId,
        runtimeEventSeq: legacyAsyncSeq,
        origin: "im",
        peerId: "wx_owner_async",
        deliveryMode: "final_reply",
        replyToMessageId: "gw-turn-wechat-async-1",
      },
    );
    await domains.content.platform.updateChannelDeliveryStateInternal(
      store.identity(),
      legacyAsync.deliveryId,
      {
        state: "quarantined",
        errorClass: "reply-context-unavailable",
      },
    );
    const beforeLegacyRetry = gateway.outbounds.length;
    await session.retryChannelDelivery({
      accountId: account.accountId,
      commandId: randomUUID(),
      deliveryId: legacyAsync.deliveryId,
    });
    await waitFor(() =>
      gateway.outbounds
        .slice(beforeLegacyRetry)
        .some((o) => o.delivery_id === legacyAsync.deliveryId),
    );
    const retriedAsync = gateway.outbounds
      .slice(beforeLegacyRetry)
      .find((o) => o.delivery_id === legacyAsync.deliveryId)!;
    assert.equal(retriedAsync.reply_to_message_id, undefined);

    const legacyTurnId = `reply_legacy_${randomUUID().slice(0, 8)}`;
    const legacyTurnSeq = runtimeMock.recordStoredEvent(sessId, {
      id: legacyTurnId,
      topic: "chat/reply",
      type: "reply",
      payload: {
        session_id: sessId,
        root_turn_id: inputEventId,
        activation_id: `act_${inputEventId}`,
        text: "普通单轮回复",
      },
    });
    const legacyTurn = await domains.content.platform.beginOutboundChannelDelivery(
      store.identity(),
      {
        accountId: account.accountId,
        runtimeSessionId: sessId,
        runtimeInputId: asyncDelivery.runtimeInputId,
        runtimeEventSeq: legacyTurnSeq,
        origin: "im",
        peerId: "wx_owner_async",
        deliveryMode: "final_reply",
        replyToMessageId: "gw-turn-wechat-async-1",
      },
    );
    await domains.content.platform.updateChannelDeliveryStateInternal(
      store.identity(),
      legacyTurn.deliveryId,
      {
        state: "quarantined",
        errorClass: "reply-context-unavailable",
      },
    );
    const beforeTurnRetry = gateway.outbounds.length;
    await session.retryChannelDelivery({
      accountId: account.accountId,
      commandId: randomUUID(),
      deliveryId: legacyTurn.deliveryId,
    });
    await waitFor(() =>
      gateway.outbounds
        .slice(beforeTurnRetry)
        .some((o) => o.delivery_id === legacyTurn.deliveryId),
    );
    const retriedTurn = gateway.outbounds
      .slice(beforeTurnRetry)
      .find((o) => o.delivery_id === legacyTurn.deliveryId)!;
    assert.equal(retriedTurn.reply_to_message_id, "gw-turn-wechat-async-1");
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat inbound consecutive distinct videos (including >20MB staged video) and resend after failure preserve both readable attachments and clean up staging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wechat-video-inbound-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
      // Use the production burst window: staging the second 21.8 MiB video
      // on a hosted runner can outlast an artificial 120 ms idle window.
    },
  });
  const binding = domains.bindRuntime(runtime);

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
      external_account_id: "wx_video_1",
      display_name: "WeChat Video",
      owner_peer_id: "wx_owner_video",
      credential_file: "wechat/wx_video_1.json",
    });
    await waitFor(
      async () => (await session.listChannelAccounts({})).accounts.length === 1,
    );

    const stagingDir = join(dir, "morphlink", "inbound-staging");
    mkdirSync(stagingDir, { recursive: true });
    // Video 1: 6.5 MiB (matches real 04:13 success video size)
    const video1 = Buffer.alloc(6_846_273, 0x31);
    video1.write("\x00\x00\x00\x1cftyp", 0, "latin1");
    // Video 2: 21.8 MiB (> 20 MiB legacy cap, matches real 多看两眼_lyricsvideo_v_2.mp4 size)
    const video2 = Buffer.alloc(22_863_864, 0x42);
    video2.write("\x00\x00\x00\x20ftyp", 0, "latin1");
    const video2Hash = createHash("sha256").update(video2).digest("hex");
    const video1Hash = createHash("sha256").update(video1).digest("hex");

    const staged1 = join(stagingDir, "v1-video.mp4");
    const staged2 = join(stagingDir, "v2-video.mp4");
    writeFileSync(staged1, video1);
    writeFileSync(staged2, video2);

    // 1. Consecutive send: video1 (6.5 MiB) + video2 (21.8 MiB)
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_video_1",
      external_message_id: "wx_vid_ext_1",
      chat_kind: "dm",
      peer_id: "wx_owner_video",
      peer_name: "Eric",
      channel_principal: "wx_owner_video",
      text: "[video]",
      attachments: [
        {
          filename: "video.mp4",
          mime: "video/mp4",
          size_bytes: video1.length,
          path: staged1,
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-turn-vid-1",
    });
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_video_1",
      external_message_id: "wx_vid_ext_2",
      chat_kind: "dm",
      peer_id: "wx_owner_video",
      peer_name: "Eric",
      channel_principal: "wx_owner_video",
      text: "[video]",
      attachments: [
        {
          filename: "video.mp4",
          mime: "video/mp4",
          size_bytes: video2.length,
          path: staged2,
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-turn-vid-2",
    });

    // Bound each phase independently: ingest both files, flush the production
    // idle window, then transfer 29 chunks to Runtime and submit the message.
    await waitFor(() => binding.channels.diagnostics.coalescedInboundMessages === 1);
    await waitFor(() => runtimeMock.stageRequests >= 1);
    await waitFor(() => runtimeMock.receivedMessages.length === 1);
    assert.equal(runtimeMock.stageRequests, 2);
    const getStagedList = (index: number) => {
      const body = runtimeMock.receivedMessages[index]!.body as {
        message: {
          content: {
            value: {
              text: string;
              attachments?: Array<{ stage_id: string }>;
            };
          };
        };
      };
      const val = body.message.content.value;
      return {
        text: val.text,
        files: (val.attachments ?? []).map((a) => runtimeMock.stagedAttachments.get(a.stage_id)!),
      };
    };

    const first = getStagedList(0);
    assert.equal(first.files.length, 2);
    assert.deepEqual(
      first.files.map((f) => ({
        name: f.name,
        size: f.bytes.length,
        sha256: createHash("sha256").update(f.bytes).digest("hex"),
      })),
      [
        { name: "video.mp4", size: video1.length, sha256: video1Hash },
        { name: "video_2.mp4", size: video2.length, sha256: video2Hash },
      ],
    );
    // Staging files must be cleaned up immediately after ingestion.
    assert.equal(existsSync(staged1), false);
    assert.equal(existsSync(staged2), false);

    // 2. Resend video2 independently after a simulated failure message
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_video_1",
      external_message_id: "wx_vid_ext_fail",
      chat_kind: "dm",
      peer_id: "wx_owner_video",
      peer_name: "Eric",
      channel_principal: "wx_owner_video",
      text: "[video]\n[微信有 1 个视频未能下载（HTTP 404）]",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-vid-fail",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 2);
    assert.match(getStagedList(1).text, /HTTP 404/);

    const staged2Resend = join(stagingDir, "v2-resend-video.mp4");
    writeFileSync(staged2Resend, video2);
    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_video_1",
      external_message_id: "wx_vid_ext_resend",
      chat_kind: "dm",
      peer_id: "wx_owner_video",
      peer_name: "Eric",
      channel_principal: "wx_owner_video",
      text: "[video]",
      attachments: [
        {
          filename: "video.mp4",
          mime: "video/mp4",
          size_bytes: video2.length,
          path: staged2Resend,
        },
      ],
      can_stream: false,
      reply_turn_id: "gw-turn-vid-resend",
    });
    await waitFor(() => runtimeMock.stageRequests === 3);
    await waitFor(() => runtimeMock.receivedMessages.length === 3);
    const resent = getStagedList(2);
    assert.equal(resent.files.length, 1);
    assert.equal(resent.files[0]!.bytes.length, video2.length);
    assert.equal(
      createHash("sha256").update(resent.files[0]!.bytes).digest("hex"),
      video2Hash,
    );
    assert.equal(existsSync(staged2Resend), false);
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WeChat background execution threads drive typing_active start/stop without premature cancellation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-wechat-bg-typing-"));
  const gateway = new MockMorphlinkGateway();
  await gateway.start();
  const runtimeMock = new MockMorphzRuntime({ advertiseChannelV17: true });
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
  const binding = domains.bindRuntime(runtime);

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

    const login = await session.startChannelLogin({
      channel: "wechat",
      mode: "qr",
    });
    gateway.confirmLogin(login.loginId, {
      external_account_id: "wx_typing_1",
      display_name: "WeChat Typing",
      owner_peer_id: "wx_owner_typing",
      credential_file: "wechat/wx_typing_1.json",
    });
    await waitFor(async () => {
      const list = await session.listChannelAccounts({});
      return list.accounts.length === 1;
    });
    const account = (await session.listChannelAccounts({})).accounts[0]!;
    const runtimeSessionId = runtime.channelSessionId(
      account.projectId,
      account.conversationId,
    );

    gateway.pushEvent("inbound_message", {
      type: "inbound_message",
      channel: "wechat",
      external_account_id: "wx_typing_1",
      external_message_id: "wx_typing_ext_1",
      chat_kind: "dm",
      peer_id: "wx_owner_typing",
      peer_name: "Eric",
      channel_principal: "wx_owner_typing",
      text: "写一首歌",
      attachments: [],
      can_stream: false,
      reply_turn_id: "gw-turn-typing-1",
    });
    await waitFor(() => runtimeMock.receivedMessages.length === 1);

    const typingEvents = () =>
      gateway.outbounds.filter(
        (r) => r.mode === "typing" && Boolean(r.thread_key),
      );

    // Detached background execution threads 1 & 2 start before foreground replies.
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/turn_posture",
      {
        thread_id: "thread_bg_1",
        thread_kind: "execution",
        reason: "execution_thread",
        root_turn_id: "scheduled_root_bg_1",
      },
    );
    await waitFor(() =>
      typingEvents().some(
        (e) => e.thread_key === "thread_bg_1" && e.typing_active === true,
      ),
    );

    // Foreground dialogue_turn terminal must NOT emit a spurious typing_active: false.
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/thread_terminal",
      {
        thread_id: "thread_fg_1",
        terminal_kind: "completed",
        runtime_supervisor_id: "dialogue-router",
      },
    );
    runtimeMock.emitFinalReply(
      runtimeSessionId,
      "root_fg_1",
      "先回复你，后台继续写。",
    );
    await waitFor(() =>
      gateway.outbounds.some((r) => r.mode === "final_reply"),
    );

    // Start second concurrent background thread, then stop thread_bg_2 first.
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/turn_posture",
      {
        thread_id: "thread_bg_2",
        thread_kind: "execution",
        reason: "execution_thread",
        root_turn_id: "scheduled_root_bg_2",
      },
    );
    await waitFor(() =>
      typingEvents().some(
        (e) => e.thread_key === "thread_bg_2" && e.typing_active === true,
      ),
    );

    // Rapid model_attempt_state refresh must be throttled (no duplicate start burst).
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/model_attempt_state",
      {
        thread_id: "thread_bg_1",
        thread_kind: "execution",
        state: "streaming",
      },
    );
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/thread_terminal",
      {
        thread_id: "thread_bg_2",
        terminal_kind: "completed",
        runtime_supervisor_id: "schedule-detached",
      },
    );
    await waitFor(() =>
      typingEvents().some(
        (e) => e.thread_key === "thread_bg_2" && e.typing_active === false,
      ),
    );

    assert.equal(
      typingEvents().some(
        (e) => e.thread_key === "thread_bg_1" && e.typing_active === false,
      ),
      false,
      "thread_bg_1 must stay active until its own terminal event",
    );
    assert.equal(
      typingEvents().some((e) => e.thread_key === "thread_fg_1"),
      false,
      "foreground dialogue_turn terminal must not emit activity typing stop",
    );

    // Final background thread finishes -> typing_active: false emitted for thread_bg_1.
    runtimeMock.emitCustomSessionEvent(
      runtimeSessionId,
      "runtime/thread_terminal",
      {
        thread_id: "thread_bg_1",
        terminal_kind: "completed",
        runtime_supervisor_id: "schedule-detached",
      },
    );
    await waitFor(() =>
      typingEvents().some(
        (e) => e.thread_key === "thread_bg_1" && e.typing_active === false,
      ),
    );
    assert.equal(
      typingEvents().filter(
        (e) => e.thread_key === "thread_bg_1" && e.typing_active === true,
      ).length,
      1,
      "throttled model_attempt_state refresh must not duplicate start event",
    );
  } finally {
    await binding.channels.stop();
    await binding.dispatcher.stop();
    await runtime.stop();
    await domains.close();
    store.close();
    await gateway.close();
    await runtimeMock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
