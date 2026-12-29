import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer, type WebSocket } from "ws";
import { Application } from "../packages/application/src/application.js";
import { runtimeAgentTools } from "../packages/application/src/agent-tools.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  listenLocalHostTools,
  prepareLocalHostTools,
} from "../packages/application/src/host-tools-ipc.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { workInputFormats } from "../packages/application/src/session-io.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import {
  runtimeListenerFromJsonLine,
  stopRuntimeFixtureChild,
} from "./runtime-listener-fixture.js";

const SYNTHETIC_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 >>\nendobj\n%%EOF\n",
  "utf8",
);
const SYNTHETIC_PDF_SHA256 = createHash("sha256")
  .update(SYNTHETIC_PDF)
  .digest("hex");

const SYNTHETIC_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);
const SYNTHETIC_PNG_SHA256 = createHash("sha256")
  .update(SYNTHETIC_PNG)
  .digest("hex");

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
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

function toStoredDataValue(value: unknown): unknown {
  if (value === null || value === undefined) return { type: "null" };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number") return { type: "number", value: String(value) };
  if (typeof value === "string") return { type: "string", value };
  if (Array.isArray(value)) {
    return { type: "array", value: value.map((item) => toStoredDataValue(item)) };
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = toStoredDataValue(v);
    }
    return { type: "object", value: out };
  }
  return { type: "null" };
}

/**
 * Call the real local Host Tools Unix socket listener using the exact
 * wire protocol implemented in morphz/src/host_tools.rs.
 */
async function callLocalHostToolsIpc(
  endpoint: string,
  token: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolveIpc, rejectIpc) => {
    const socket = createConnection(endpoint);
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      const body = Buffer.from(
        JSON.stringify({
          protocol: 1,
          token,
          request: {
            protocol: 1,
            ...request,
          },
        }),
        "utf8",
      );
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length);
      socket.write(Buffer.concat([header, body]));
    });
    socket.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    socket.on("error", rejectIpc);
    socket.on("end", () => {
      try {
        const all = Buffer.concat(chunks);
        if (all.length < 4) {
          rejectIpc(new Error(`IPC response truncated (${all.length} bytes)`));
          return;
        }
        const len = all.readUInt32BE(0);
        const text = all.subarray(4, 4 + len).toString("utf8");
        resolveIpc(JSON.parse(text) as Record<string, unknown>);
      } catch (err) {
        rejectIpc(err);
      }
    });
  });
}

class MockWechatGateway {
  readonly server: http.Server;
  url = "";
  readonly token = "mock-wx-fix-token-0123456789abcdef";
  readonly outbounds: Array<{
    body: Record<string, unknown>;
    attachments: Array<{
      path: string;
      name: string;
      size: number;
      sha256: string;
      bytes: Buffer;
    }>;
  }> = [];
  nextReceiptOverride:
    | { status: "delivered" | "quarantined" | "retryable_failed"; reason_class?: string }
    | "none"
    | null = null;
  autoEmitDeliveryReceipt = true;

  private sseClients = new Set<http.ServerResponse>();
  private eventSeq = 1;
  private logins = new Map<string, Record<string, unknown>>();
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
        const loginId = `login-wx-fix-${this.loginSeq++}`;
        const snap = {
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
      const accMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)\/(start|stop)$/.exec(
        path,
      );
      if (method === "POST" && accMatch) {
        const channel = decodeURIComponent(accMatch[1]!);
        const extId = decodeURIComponent(accMatch[2]!);
        const op = accMatch[3]!;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(op === "start" ? { started: true } : { stopped: true }));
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
        const attPaths = Array.isArray(body.attachments)
          ? (body.attachments as string[])
          : [];
        const attachments: Array<{
          path: string;
          name: string;
          size: number;
          sha256: string;
          bytes: Buffer;
        }> = [];
        for (const filePath of attPaths) {
          const st = lstatSync(filePath);
          assert.equal(st.isSymbolicLink(), false, "staged file must not be symlink");
          assert.equal(st.isFile(), true, "staged file must be regular file");
          const bytes = readFileSync(filePath);
          attachments.push({
            path: filePath,
            name: basename(filePath),
            size: bytes.byteLength,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            bytes,
          });
        }
        this.outbounds.push({ body, attachments });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ accepted: true, delivery_id: String(body.delivery_id) }),
        );
        if (body.mode === "final_reply" || body.mode === "error_notice") {
          const override = this.nextReceiptOverride;
          this.nextReceiptOverride = null;
          if (override !== "none" && (override || this.autoEmitDeliveryReceipt)) {
            const receipt = override ?? { status: "delivered" as const };
            setTimeout(() => {
              this.pushEvent("delivery_receipt", {
                type: "delivery_receipt",
                delivery_id: body.delivery_id,
                attempt: body.attempt ?? 0,
                channel: body.channel,
                external_account_id: body.external_account_id,
                status: receipt.status,
                ...(receipt.reason_class
                  ? { reason_class: receipt.reason_class }
                  : {}),
              });
            }, 15);
          }
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  }

  async start() {
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close() {
    for (const res of this.sseClients) res.end();
    this.sseClients.clear();
    await new Promise<void>((r) => this.server.close(() => r()));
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

/**
 * Strict trusted_gateway Runtime mock that enforces Rust Runtime's exact
 * principal & relative_path invariants on /api/execution-jobs/:job_id/workspace-file
 * (mirroring morphz/src/web/edge.rs + sdk/targets_and_edge.rs + runtime/execution_workspace.rs).
 */
class StrictTrustedGatewayMockRuntime {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  url = "";
  readonly namespace = "ns-wx-fix-1220";
  readonly gatewayToken = "gw-wx-fix-token-0123456789abcdef";
  readonly operatorToken = "op-wx-fix-token-0123456789abcdef";
  readonly workspaceFileRequests: Array<{
    jobId: string;
    principalHeader: string | undefined;
    path: string;
    writeRoot?: string;
    status: number;
    reason?: string;
  }> = [];

  readonly workspaceFiles = new Map<string, Buffer>();
  readonly directoryFiles = new Map<string, Buffer>(); // key: `${writeRoot}::${path}`
  readonly jobs = new Map<
    string,
    {
      job_id: string;
      tool_call_id: string;
      session_id: string;
      context_id: string;
      thread_id: string;
      initiating_principal_id: string;
      target_id: string;
      status: "running" | "succeeded";
      allowedWriteRoots?: string[];
    }
  >();
  readonly threadSources = new Map<
    string,
    {
      thread: {
        id: string;
        session_id: string;
        context_id: string;
        root_turn_id: string;
        initiating_principal_id: string | null;
        agent_id: string;
      };
      source:
        | { kind: "input"; input_event: Record<string, unknown>; root_thread_id: string | null }
        | { kind: "schedule"; schedule_id: string; source_turn_id: string; root_thread_id: string }
        | null;
    }
  >();
  readonly receivedInputs: Array<{
    eventId: string;
    sessionId: string;
    contextId: string;
    principalId: string;
    inputId: string;
    event: Record<string, unknown>;
  }> = [];

  private sessions = new Map<
    string,
    {
      id: string;
      context_id: string;
      principals: Set<string>;
      events: Array<Record<string, unknown>>;
      inputByEventId: Map<string, Record<string, unknown>>;
      seq: number;
      wsClients: Set<WebSocket>;
      ioClients: Set<http.ServerResponse>;
    }
  >();

  constructor() {
    this.server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";
      const principalHeader =
        typeof req.headers["x-morphz-principal"] === "string"
          ? req.headers["x-morphz-principal"]
          : undefined;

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
            formats: workInputFormats.map((definition) => ({ definition })),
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
              context_id: s.context_id,
            })),
          }),
        );
        return;
      }
      if (method === "POST" && path === "/api/sessions") {
        const body = await readHttpJson(req);
        const id = String(body.id);
        const mount = body.mount as { context_id: string };
        const sess = this.sessions.get(id) ?? {
          id,
          context_id: mount.context_id,
          principals: new Set<string>(),
          events: [],
          inputByEventId: new Map<string, Record<string, unknown>>(),
          seq: 0,
          wsClients: new Set<WebSocket>(),
          ioClients: new Set<http.ServerResponse>(),
        };
        if (principalHeader && !principalHeader.startsWith("morphz:service:")) {
          sess.principals.add(principalHeader);
        }
        this.sessions.set(id, sess);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: sess.id,
            context_id: sess.context_id,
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
            context_id: sess.context_id,
            permission_mode: "request_approval",
            sandbox_mode: null,
          }),
        );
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
        if (
          method === "POST" &&
          principalHeader &&
          !principalHeader.startsWith("morphz:service:")
        ) {
          sess.principals.add(principalHeader);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            principal_id: principalHeader ?? [...sess.principals][0] ?? "",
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
        res.write(
          `event: stream.opened\ndata: ${JSON.stringify({ type: "stream.opened", session_id: sess.id })}\n\n`,
        );
        sess.ioClients.add(res);
        req.on("close", () => sess.ioClients.delete(res));
        return;
      }

      const ioMsgMatch = /^\/api\/sessions\/([^/]+)\/io\/messages$/.exec(path);
      if (method === "POST" && ioMsgMatch) {
        const sessId = decodeURIComponent(ioMsgMatch[1]!);
        const sess = this.sessions.get(sessId);
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        const body = await readHttpJson(req);
        const eventId = `ev_in_${randomUUID().slice(0, 12)}`;
        const clientMessageId = String(body.client_message_id ?? "");
        const msgObj = body.message as {
          format: { id: string; version: string };
          content: { encoding: string; value: unknown };
        };
        const storedRequest = {
          io_version: "1",
          client_message_id: clientMessageId,
          client_metadata: toStoredDataValue(body.client_metadata),
          message: {
            format: msgObj.format,
            content: {
              encoding: msgObj.content.encoding,
              value: toStoredDataValue(msgObj.content.value),
            },
          },
        };
        if (principalHeader && !principalHeader.startsWith("morphz:service:")) {
          sess.principals.add(principalHeader);
        }
        const reqPermMode =
          typeof (body.activation as { permission_mode?: unknown } | undefined)
            ?.permission_mode === "string"
            ? String((body.activation as { permission_mode: string }).permission_mode)
            : undefined;
        const event: Record<string, unknown> = {
          id: eventId,
          timestamp: new Date().toISOString(),
          actor: "Session-Client",
          type: "session_message",
          topic: "chat/user_message",
          sequence: ++sess.seq,
          payload: {
            session_id: sessId,
            context_id: sess.context_id,
            principal_id: principalHeader ?? [...sess.principals][0] ?? "",
            client_message_id: clientMessageId,
            root_turn_id: eventId,
            ...(reqPermMode ? { request_permission_mode: reqPermMode } : {}),
            session_io: { request: storedRequest },
          },
        };
        sess.events.push(event);
        sess.inputByEventId.set(eventId, event);
        this.receivedInputs.push({
          eventId,
          sessionId: sessId,
          contextId: sess.context_id,
          principalId: principalHeader ?? "",
          inputId: clientMessageId,
          event,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            event_id: eventId,
            root_turn_id: eventId,
            session_id: sessId,
            thread_id: `thread_root_${clientMessageId}`,
          }),
        );
        return;
      }

      // GET /api/sessions/:sid/threads/:tid/input-source
      const inputSourceMatch =
        /^\/api\/sessions\/([^/]+)\/threads\/([^/]+)\/input-source$/.exec(path);
      if (method === "GET" && inputSourceMatch) {
        const sid = decodeURIComponent(inputSourceMatch[1]!);
        const tid = decodeURIComponent(inputSourceMatch[2]!);
        const sess = this.sessions.get(sid);
        if (!sess || !principalHeader || !sess.principals.has(principalHeader)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "forbidden" } }));
          return;
        }
        const entry = this.threadSources.get(`${sid}:${tid}`);
        if (!entry) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(entry));
        return;
      }

      // GET /api/sessions/:sid/events
      const eventsMatch = /^\/api\/sessions\/([^/]+)\/events$/.exec(path);
      if (method === "GET" && eventsMatch) {
        const sess = this.sessions.get(decodeURIComponent(eventsMatch[1]!));
        if (!sess) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        const afterSeq = Number(reqUrl.searchParams.get("after_sequence") ?? "0");
        const matched = sess.events.filter((e) => Number(e.sequence ?? 0) > afterSeq);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            events: matched,
            latest_sequence: sess.seq,
            next_after_sequence:
              matched.length > 0 ? Number(matched[matched.length - 1]!.sequence) : afterSeq,
            has_more: false,
          }),
        );
        return;
      }

      // GET /api/sessions/:sid/events/:eid
      const singleEventMatch =
        /^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/.exec(path);
      if (method === "GET" && singleEventMatch) {
        const sess = this.sessions.get(decodeURIComponent(singleEventMatch[1]!));
        const eid = decodeURIComponent(singleEventMatch[2]!);
        const event = sess?.events.find((e) => e.id === eid);
        if (!sess || !event) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
          return;
        }
        const inputEvent = sess.inputByEventId.get(eid) ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ event, input_event: inputEvent }));
        return;
      }

      // GET /api/sessions/:sid/turns/:root/source
      const turnSourceMatch =
        /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/source$/.exec(path);
      if (method === "GET" && turnSourceMatch) {
        const sess = this.sessions.get(decodeURIComponent(turnSourceMatch[1]!));
        const rootId = decodeURIComponent(turnSourceMatch[2]!);
        const inputEvent = sess?.inputByEventId.get(rootId) ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ input_event: inputEvent }));
        return;
      }

      // POST /api/execution-jobs/:job_id/workspace-file
      // Enforces Rust morphz/src/web/edge.rs + sdk/targets_and_edge.rs + execution_workspace.rs!
      const wsFileMatch = /^\/api\/execution-jobs\/([^/]+)\/workspace-file$/.exec(
        path,
      );
      if (method === "POST" && wsFileMatch) {
        const jobId = decodeURIComponent(wsFileMatch[1]!);
        const body = await readHttpJson(req);
        const reqPath = String(body.path ?? "");
        const writeRoot =
          typeof body.write_root === "string" ? body.write_root : undefined;
        const job = this.jobs.get(jobId);
        const fail = (status: number, reason: string) => {
          this.workspaceFileRequests.push({
            jobId,
            principalHeader,
            path: reqPath,
            writeRoot,
            status,
            reason,
          });
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: status === 403 ? "forbidden" : "not_found", message: reason } }));
        };
        if (!job) {
          fail(404, "Execution Job not found");
          return;
        }
        // EXACT Rust check: inspect_execution_job + authorize_session + active_invocation!
        if (!principalHeader || principalHeader !== job.initiating_principal_id) {
          fail(
            403,
            `principal mismatch: header=${principalHeader ?? "<none>"} expected=${job.initiating_principal_id}`,
          );
          return;
        }
        const sess = this.sessions.get(job.session_id);
        if (!sess || !sess.principals.has(principalHeader)) {
          fail(403, "session principal mismatch");
          return;
        }
        if (job.status !== "running" || body.tool_call_id !== job.tool_call_id) {
          fail(403, "inactive execution job or tool_call_id mismatch");
          return;
        }
        // EXACT Rust execution_workspace.rs relative_path check!
        if (
          !reqPath ||
          reqPath.length > 4096 ||
          reqPath.includes("\0") ||
          reqPath.includes("\\") ||
          reqPath.startsWith("/") ||
          reqPath.split("/").some((part) => part === "" || part === "." || part === "..")
        ) {
          fail(403, "Workspace source requires a normalized relative file path");
          return;
        }
        let bytes: Buffer | undefined;
        if (writeRoot) {
          if (!job.allowedWriteRoots?.includes(writeRoot)) {
            fail(403, "Directory does not belong to this input");
            return;
          }
          bytes = this.directoryFiles.get(`${writeRoot}::${reqPath}`);
        } else {
          bytes = this.workspaceFiles.get(reqPath);
        }
        if (!bytes) {
          fail(403, "File not found in workspace");
          return;
        }
        const actualSha256 = createHash("sha256").update(bytes).digest("hex");
        if (typeof body.sha256 === "string" && body.sha256 !== actualSha256) {
          fail(403, "Workspace source version changed");
          return;
        }
        this.workspaceFileRequests.push({
          jobId,
          principalHeader,
          path: reqPath,
          writeRoot,
          status: 200,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: basename(reqPath),
            sha256: actualSha256,
            size_bytes: bytes.byteLength,
            data_base64: bytes.toString("base64"),
            target_id: job.target_id,
          }),
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", path }));
    });

    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on("connection", (ws, req) => {
      const m = /^\/api\/sessions\/([^/?]+)\/ws/.exec(req.url ?? "");
      if (!m) {
        ws.close();
        return;
      }
      const sess = this.sessions.get(decodeURIComponent(m[1]!));
      if (!sess) {
        ws.close();
        return;
      }
      sess.wsClients.add(ws);
      ws.on("close", () => sess.wsClients.delete(ws));
    });
  }

  hasSubscriber(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return Boolean(s && (s.ioClients.size > 0 || s.wsClients.size > 0));
  }

  registerJobAndInputSource(opts: {
    jobId: string;
    toolCallId: string;
    sessionId: string;
    contextId: string;
    threadId: string;
    rootThreadId?: string;
    principalId: string;
    inputEvent: Record<string, unknown>;
    targetId?: string;
    allowedWriteRoots?: string[];
  }) {
    const targetId = opts.targetId ?? "target_local_1";
    this.jobs.set(opts.jobId, {
      job_id: opts.jobId,
      tool_call_id: opts.toolCallId,
      session_id: opts.sessionId,
      context_id: opts.contextId,
      thread_id: opts.threadId,
      initiating_principal_id: opts.principalId,
      target_id: targetId,
      status: "running",
      allowedWriteRoots: opts.allowedWriteRoots,
    });
    this.threadSources.set(`${opts.sessionId}:${opts.threadId}`, {
      thread: {
        id: opts.threadId,
        session_id: opts.sessionId,
        context_id: opts.contextId,
        root_turn_id: String(opts.inputEvent.id),
        initiating_principal_id: opts.principalId,
        agent_id: "morphz-agent",
      },
      source: {
        kind: "input",
        input_event: opts.inputEvent,
        root_thread_id: opts.rootThreadId ?? opts.threadId,
      },
    });
    return {
      job_id: opts.jobId,
      tool_call_id: opts.toolCallId,
      session_id: opts.sessionId,
      context_id: opts.contextId,
      principal_id: opts.principalId,
      agent_id: "morphz-agent",
      thread_id: opts.threadId,
      target_id: targetId,
    };
  }

  registerScheduleJob(opts: {
    jobId: string;
    toolCallId: string;
    sessionId: string;
    contextId: string;
    threadId: string;
    principalId: string;
    scheduleId: string;
  }) {
    this.jobs.set(opts.jobId, {
      job_id: opts.jobId,
      tool_call_id: opts.toolCallId,
      session_id: opts.sessionId,
      context_id: opts.contextId,
      thread_id: opts.threadId,
      initiating_principal_id: opts.principalId,
      target_id: "target_local_1",
      status: "running",
    });
    this.threadSources.set(`${opts.sessionId}:${opts.threadId}`, {
      thread: {
        id: opts.threadId,
        session_id: opts.sessionId,
        context_id: opts.contextId,
        root_turn_id: `client-schedule-${opts.scheduleId}`,
        initiating_principal_id: opts.principalId,
        agent_id: "morphz-agent",
      },
      source: {
        kind: "schedule",
        schedule_id: opts.scheduleId,
        source_turn_id: `client-schedule-${opts.scheduleId}`,
        root_thread_id: opts.threadId,
      },
    });
    return {
      job_id: opts.jobId,
      tool_call_id: opts.toolCallId,
      session_id: opts.sessionId,
      context_id: opts.contextId,
      principal_id: opts.principalId,
      agent_id: "morphz-agent",
      thread_id: opts.threadId,
      target_id: "target_local_1",
    };
  }

  emitFinalReply(sessionId: string, rootTurnId: string, text: string) {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const event = {
      id: `ev_reply_${randomUUID().slice(0, 10)}`,
      timestamp: new Date().toISOString(),
      actor: "Runtime-Agent",
      type: "agent_call",
      topic: "chat/reply",
      sequence: ++sess.seq,
      payload: {
        session_id: sessionId,
        context_id: sess.context_id,
        root_turn_id: rootTurnId,
        text,
      },
    };
    sess.events.push(event);
    for (const client of sess.ioClients) {
      client.write(`event: session.event\ndata: ${JSON.stringify({ event })}\n\n`);
    }
    return event;
  }

  /**
   * Simulate Rust Runtime's delivery thread flush (outcomes_and_delivery.rs)
   * covering 1 or more parallel child execution threads.
   */
  emitParallelDeliveryReply(
    sessionId: string,
    covered: Array<{ threadId: string; inputEvent: Record<string, unknown> }>,
    text: string,
  ) {
    const sess = this.sessions.get(sessionId);
    assert.ok(sess, `missing session ${sessionId}`);
    const resultEventIds: string[] = [];
    const covers: string[] = [];
    for (const item of covered) {
      const resId = `ev_res_${randomUUID().slice(0, 10)}`;
      const resEvent = {
        id: resId,
        timestamp: new Date().toISOString(),
        actor: "Runtime-Agent",
        type: "thread_result",
        topic: "runtime/thread_completed",
        sequence: ++sess.seq,
        payload: {
          session_id: sessionId,
          context_id: sess.context_id,
          thread_id: item.threadId,
          root_turn_id: String(item.inputEvent.id),
        },
      };
      sess.events.push(resEvent);
      sess.inputByEventId.set(resId, item.inputEvent);
      resultEventIds.push(resId);
      covers.push(item.threadId);
    }
    const deliveryEventId = `ev_deliv_${randomUUID().slice(0, 10)}`;
    const deliveryReply = {
      id: deliveryEventId,
      timestamp: new Date().toISOString(),
      actor: "Runtime-Delivery",
      type: "agent_call",
      topic: "chat/reply",
      sequence: ++sess.seq,
      payload: {
        session_id: sessionId,
        context_id: sess.context_id,
        root_turn_id: deliveryEventId,
        thread_kind: "delivery",
        covers,
        result_event_ids: resultEventIds,
        text,
      },
    };
    sess.events.push(deliveryReply);
    for (const client of sess.ioClients) {
      client.write(
        `event: session.event\ndata: ${JSON.stringify({ event: deliveryReply })}\n\n`,
      );
    }
    return deliveryReply;
  }

  async start() {
    const port = await listenHttp(this.server);
    this.url = `http://127.0.0.1:${port}`;
  }

  async close() {
    for (const s of this.sessions.values()) {
      for (const c of s.ioClients) c.end();
      for (const ws of s.wsClients) ws.close();
    }
    this.wss.close();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

test(
  "WX-FIX-1220 Suite A: 真实 Host→IPC→trusted_gateway 授权→ChannelRouter→模拟网关全链路（直连/重启后/并行子线程/多子线程归并/全负例）",
  { timeout: 60_000 },
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "wx-fix-1220-a-")));
    const gwDataDir = join(dir, "morphlink-data");
    mkdirSync(gwDataDir, { recursive: true, mode: 0o700 });

    const gateway = new MockWechatGateway();
    const runtimeMock = new StrictTrustedGatewayMockRuntime();
    await gateway.start();
    await runtimeMock.start();

    const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
      mode: "transport",
    });
    const runtime = new RuntimeBridge(store, {
      url: runtimeMock.url,
      token: runtimeMock.gatewayToken,
      operatorToken: runtimeMock.operatorToken,
      namespace: runtimeMock.namespace,
      identityMode: "trusted_gateway",
    });

    const domains = await openApplicationDomainsHost(dir, store, undefined, {
      channels: {
        externalEndpoint: {
          transport: "tcp",
          url: gateway.url,
          token: gateway.token,
        },
        receiptTimeoutMs: 400,
        retryDelaysMs: [80, 160],
      },
    });
    const binding = domains.bindRuntime(runtime);
    const manifest = prepareLocalHostTools(dir, runtimeMock.namespace, false);
    const toolsListener = await listenLocalHostTools(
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
          channelOutboundAttachments: binding.channels.outboundAttachmentBridge(),
        },
      ),
    );

    const grantedDir = join(dir, "granted-exports");
    mkdirSync(grantedDir, { recursive: true });
    runtimeMock.workspaceFiles.set("reports/合成白皮书_测试版.pdf", SYNTHETIC_PDF);
    runtimeMock.workspaceFiles.set("reports/架构图.png", SYNTHETIC_PNG);
    runtimeMock.directoryFiles.set(
      `${grantedDir}::nested/授权导出.pdf`,
      SYNTHETIC_PDF,
    );

    try {
      runtime.start();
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

      // 1. Bind synthetic owner WeChat account
      const loginSnap = await session.startChannelLogin({
        channel: "wechat",
        mode: "qr",
      });
      gateway.confirmLogin(loginSnap.loginId, {
        external_account_id: "wx_fix_acc_1",
        display_name: "WX Fix Owner",
        owner_peer_id: "wx_owner_eric_synth",
        credential_file: "wechat/wx_fix_acc_1.json",
      });
      await waitFor(
        async () => (await session.listChannelAccounts({})).accounts.length === 1,
        5000,
        "account bound",
      );
      const wxAcc = (await session.listChannelAccounts({})).accounts[0]!;
      const wxSessionId = runtime.channelSessionId(
        wxAcc.projectId,
        wxAcc.conversationId,
      );
      const ownerRuntimePrincipal = runtime.principalId(localAccess.principalId);

      // ============================================================
      // Case 1: Foreground owner WeChat input -> workspace PDF + SHA256 + Chinese filename
      // (Reproduces the exact 11:19:24 trusted_gateway forbidden failure BEFORE fix!)
      // ============================================================
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_1",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "把合成白皮书 PDF 发给我",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-fix-1",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 1, 5000, "input 1");
      const in1 = runtimeMock.receivedInputs[0]!;
      const route1 = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_fix_1",
        toolCallId: "call_wx_fix_1",
        sessionId: wxSessionId,
        contextId: in1.contextId,
        threadId: `thread_root_${in1.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in1.event,
      });

      // Step 1a: describe channels.attach-reply over real Unix socket IPC
      const descResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: route1,
          arguments: {
            action: "operations",
            operations: {
              action: "describe",
              operationId: "channels.attach-reply",
            },
          },
        },
      );
      assert.equal(descResp.ok, true, `describe must succeed: ${JSON.stringify(descResp)}`);

      // Step 1b: invoke channels.attach-reply with workspace relative path + sha256 + Chinese PDF filename
      const invoke1 = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: route1,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: {
                  kind: "workspace",
                  path: "reports/合成白皮书_测试版.pdf",
                  sha256: SYNTHETIC_PDF_SHA256,
                },
                filename: "合成白皮书_测试版.pdf",
              },
            },
          },
        },
      );
      assert.equal(
        invoke1.ok,
        true,
        `invoke channels.attach-reply MUST NOT fail with forbidden under trusted_gateway: ${JSON.stringify({ invoke1, workspaceFileRequests: runtimeMock.workspaceFileRequests })}`,
      );
      const val1 = invoke1.value as Record<string, unknown>;
      assert.equal(val1.ok, true, JSON.stringify(val1));
      assert.equal(val1.recipientPeerId, "wx_owner_eric_synth");
      assert.equal(
        (val1.attachment as { name: string; sha256: string }).name,
        "合成白皮书_测试版.pdf",
      );
      assert.equal(
        (val1.attachment as { sha256: string }).sha256,
        SYNTHETIC_PDF_SHA256,
      );
      // Verify Runtime received owner principal header (NEVER morphz:service:...)
      assert.ok(
        runtimeMock.workspaceFileRequests.length >= 2,
        "expected read + TOCTOU re-verify requests",
      );
      for (const req of runtimeMock.workspaceFileRequests) {
        assert.equal(req.principalHeader, ownerRuntimePrincipal);
        assert.equal(req.status, 200);
      }

      // Emit final_reply and verify MockWechatGateway received PDF + reply_to_message_id
      await waitFor(() => runtimeMock.hasSubscriber(wxSessionId), 5000, "sub 1");
      runtimeMock.emitFinalReply(wxSessionId, in1.eventId, "已附上合成白皮书 PDF。");
      await waitFor(
        () => gateway.outbounds.some((o) => o.body.mode === "final_reply"),
        5000,
        "outbound 1",
      );
      const out1 = gateway.outbounds.find((o) => o.body.mode === "final_reply")!;
      assert.equal(out1.body.peer_id, "wx_owner_eric_synth");
      assert.equal(out1.body.reply_to_message_id, "gw-turn-fix-1");
      assert.equal(out1.attachments.length, 1);
      assert.equal(out1.attachments[0]!.name, "合成白皮书_测试版.pdf");
      assert.equal(out1.attachments[0]!.sha256, SYNTHETIC_PDF_SHA256);
      const stagedPath1 = out1.attachments[0]!.path;
      // Wait for delivered receipt and temp file cleanup
      await waitFor(() => !existsSync(stagedPath1), 5000, "staging 1 cleaned");

      // ============================================================
      // Case 2: Parallel child execution thread + multi-child same-input delivery flush
      // ============================================================
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_parallel_2",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "并行整理并把两份材料发我",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-parallel-2",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 2, 5000, "input 2");
      const in2 = runtimeMock.receivedInputs[1]!;
      const parallelRouteA = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_parallel_a",
        toolCallId: "call_wx_parallel_a",
        sessionId: wxSessionId,
        contextId: in2.contextId,
        threadId: "thread_parallel_child_a",
        rootThreadId: `thread_root_${in2.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in2.event,
      });
      const parallelRouteB = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_parallel_b",
        toolCallId: "call_wx_parallel_b",
        sessionId: wxSessionId,
        contextId: in2.contextId,
        threadId: "thread_parallel_child_b",
        rootThreadId: `thread_root_${in2.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in2.event,
      });

      const invParA = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: parallelRouteA,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/合成白皮书_测试版.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
              filename: "并行成果_白皮书.pdf",
            },
          },
        },
      });
      assert.equal(invParA.ok, true, JSON.stringify(invParA));
      const invParB = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: parallelRouteB,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/架构图.png",
                sha256: SYNTHETIC_PNG_SHA256,
              },
              filename: "并行成果_架构图.png",
            },
          },
        },
      });
      assert.equal(invParB.ok, true, JSON.stringify(invParB));

      // Flush BOTH parallel child threads from the SAME inputId via Runtime delivery thread
      runtimeMock.emitParallelDeliveryReply(
        wxSessionId,
        [
          { threadId: "thread_parallel_child_a", inputEvent: in2.event },
          { threadId: "thread_parallel_child_b", inputEvent: in2.event },
        ],
        "两条并行线程已完成，附上 PDF 与架构图。",
      );
      await waitFor(
        () =>
          gateway.outbounds.some(
            (o) =>
              o.body.mode === "final_reply" &&
              o.body.text === "两条并行线程已完成，附上 PDF 与架构图。",
          ),
        5000,
        "parallel delivery outbound",
      );
      const outPar = gateway.outbounds.find(
        (o) =>
          o.body.mode === "final_reply" &&
          o.body.text === "两条并行线程已完成，附上 PDF 与架构图。",
      )!;
      assert.equal(outPar.body.peer_id, "wx_owner_eric_synth");
      assert.equal(
        Object.hasOwn(outPar.body, "reply_to_message_id"),
        false,
        "async WeChat delivery must use the current context, not a consumed turn ticket",
      );
      assert.equal(
        outPar.attachments.length,
        2,
        "multi-child delivery from same inputId must deliver both staged attachments",
      );
      assert.deepEqual(
        outPar.attachments.map((a) => a.name),
        ["并行成果_白皮书.pdf", "并行成果_架构图.png"],
      );
      await waitFor(
        () => outPar.attachments.every((a) => !existsSync(a.path)),
        5000,
        "parallel staging cleaned",
      );

      // ============================================================
      // Case 3: Post-restart cold ChannelRouter (empty in-memory inputReplyMeta)
      // ============================================================
      // Simulate inbound already recorded in SQLite before Host restart, then new turn
      // clears in-memory inputReplyMeta by stopping & starting channels on the SAME SQLite
      // (we test durable lookup by clearing inputReplyMeta directly after inbound arrival).
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_restart_3",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "重启后继续发合成 PDF",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-restart-3",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 3, 5000, "input 3");
      const in3 = runtimeMock.receivedInputs[2]!;
      // Simulate cold-start state: wipe in-memory inputReplyMeta so resolution MUST use durable DB + Runtime event
      (
        binding.channels as unknown as { inputReplyMeta: Map<string, unknown> }
      ).inputReplyMeta.clear();
      const route3 = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_restart_3",
        toolCallId: "call_wx_restart_3",
        sessionId: wxSessionId,
        contextId: in3.contextId,
        threadId: `thread_root_${in3.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in3.event,
      });
      const inv3 = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: route3,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/合成白皮书_测试版.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
              filename: "重启恢复_测试.pdf",
            },
          },
        },
      });
      assert.equal(inv3.ok, true, JSON.stringify(inv3));
      runtimeMock.emitFinalReply(wxSessionId, in3.eventId, "重启后已恢复交付。");
      await waitFor(
        () =>
          gateway.outbounds.some(
            (o) =>
              o.body.mode === "final_reply" && o.body.text === "重启后已恢复交付。",
          ),
        5000,
        "post-restart outbound",
      );
      const out3 = gateway.outbounds.find(
        (o) => o.body.mode === "final_reply" && o.body.text === "重启后已恢复交付。",
      )!;
      assert.equal(
        out3.body.reply_to_message_id,
        "gw-turn-restart-3",
        "cold restart must recover reply_to_message_id from SQLite channel_deliveries",
      );
      assert.equal(out3.attachments.length, 1);
      assert.equal(out3.attachments[0]!.name, "重启恢复_测试.pdf");
      await waitFor(() => !existsSync(out3.attachments[0]!.path), 5000, "out3 cleaned");

      // ============================================================
      // Case 4: Partial failure & unknown outcome NEVER replay + clean temp staging
      // ============================================================
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_partial_4",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "测试部分失败不重发",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-partial-4",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 4, 5000, "input 4");
      const in4 = runtimeMock.receivedInputs[3]!;
      const route4 = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_partial_4",
        toolCallId: "call_wx_partial_4",
        sessionId: wxSessionId,
        contextId: in4.contextId,
        threadId: `thread_root_${in4.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in4.event,
      });
      const inv4 = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: route4,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/合成白皮书_测试版.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
            },
          },
        },
      });
      assert.equal(inv4.ok, true, JSON.stringify(inv4));
      gateway.nextReceiptOverride = {
        status: "retryable_failed",
        reason_class: "attachment-read-failed:part=2/2",
      };
      const outCountBeforePartial = gateway.outbounds.filter(
        (o) => o.body.mode === "final_reply",
      ).length;
      runtimeMock.emitFinalReply(wxSessionId, in4.eventId, "部分失败测试消息");
      await waitFor(
        () =>
          gateway.outbounds.filter((o) => o.body.mode === "final_reply").length ===
          outCountBeforePartial + 1,
        5000,
        "partial failure sent once",
      );
      const out4 = gateway.outbounds.find(
        (o) => o.body.mode === "final_reply" && o.body.text === "部分失败测试消息",
      )!;
      // Wait past retryDelaysMs ([80, 160]) to prove NO replay occurs and staging is cleaned
      await waitFor(() => !existsSync(out4.attachments[0]!.path), 5000, "out4 cleaned");
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(
        gateway.outbounds.filter(
          (o) => o.body.mode === "final_reply" && o.body.text === "部分失败测试消息",
        ).length,
        1,
        "partial failure (part=2) MUST NOT auto-replay",
      );

      // 4b: Unknown outcome, pre-send media upload failure, post-text partial media failure
      // & legacy send-outcome-uncertain:part=2/3 MUST NEVER replay, NEVER downgrade retry to text-only,
      // and preserve attachment context in persisted errorClass!
      for (const [idx, scenario] of [
        {
          status: "retryable_failed" as const,
          reasonClass: "send-outcome-uncertain",
          expectedErrorClass: "send-outcome-uncertain:with-attachments",
          retryErrPattern: /发送结果未知/,
        },
        {
          status: "quarantined" as const,
          reasonClass: "send-outcome-uncertain:part=2/3",
          expectedErrorClass: "send-outcome-uncertain:part=2/3:with-attachments",
          retryErrPattern: /已确认前 1 项内容，第 2 项（共 3 项）发送结果未知/,
        },
        {
          status: "retryable_failed" as const,
          reasonClass: "attachment-read-failed:part=2",
          expectedErrorClass: "attachment-read-failed:part=2",
          retryErrPattern: /已确认前 1 项内容/,
        },
        {
          status: "quarantined" as const,
          reasonClass: "media-upload-rejected:ilink=-1",
          expectedErrorClass: "media-upload-rejected:ilink=-1",
          retryErrPattern: /暂存附件已过期或已清理/,
        },
        {
          status: "quarantined" as const,
          reasonClass:
            "media-send-rejected:ilink=-2:part=2/3:after-text:attachment=1/2",
          expectedErrorClass:
            "media-send-rejected:ilink=-2:part=2/3:after-text:attachment=1/2",
          retryErrPattern: /已发出回复正文，第 1 个附件（共 2 个）未能发送/,
        },
      ].entries()) {
        const msgText = `未知/部分失败用例_${idx}`;
        gateway.pushEvent("inbound_message", {
          type: "inbound_message",
          channel: "wechat",
          external_account_id: "wx_fix_acc_1",
          external_message_id: `wx_msg_unk_${idx}`,
          chat_kind: "dm",
          peer_id: "wx_owner_eric_synth",
          peer_name: "SyntheticOwner",
          channel_principal: "wx_owner_eric_synth",
          text: msgText,
          attachments: [],
          can_stream: false,
          reply_turn_id: `gw-turn-unk-${idx}`,
        });
        const expectedLen = runtimeMock.receivedInputs.length + 1;
        await waitFor(() => runtimeMock.receivedInputs.length === expectedLen, 5000, `unk input ${idx}`);
        const unkIn = runtimeMock.receivedInputs[runtimeMock.receivedInputs.length - 1]!;
        const unkRoute = runtimeMock.registerJobAndInputSource({
          jobId: `job_wx_unk_${idx}`,
          toolCallId: `call_wx_unk_${idx}`,
          sessionId: wxSessionId,
          contextId: unkIn.contextId,
          threadId: `thread_root_${unkIn.inputId}`,
          principalId: ownerRuntimePrincipal,
          inputEvent: unkIn.event,
        });
        const invUnk = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
          tool: "host_morphz",
          invocation: unkRoute,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: {
                  kind: "workspace",
                  path: "reports/合成白皮书_测试版.pdf",
                  sha256: SYNTHETIC_PDF_SHA256,
                },
              },
            },
          },
        });
        assert.equal(invUnk.ok, true, JSON.stringify(invUnk));
        gateway.nextReceiptOverride = {
          status: scenario.status,
          reason_class: scenario.reasonClass,
        };
        const beforeCount = gateway.outbounds.filter(
          (o) => o.body.mode === "final_reply",
        ).length;
        runtimeMock.emitFinalReply(wxSessionId, unkIn.eventId, msgText);
        await waitFor(
          () =>
            gateway.outbounds.filter((o) => o.body.mode === "final_reply").length ===
            beforeCount + 1,
          5000,
          `unk sent once ${idx}`,
        );
        const outUnk = gateway.outbounds.find(
          (o) => o.body.mode === "final_reply" && o.body.text === msgText,
        )!;
        const deliveryId = String(outUnk.body.delivery_id);
        await waitFor(() => !existsSync(outUnk.attachments[0]!.path), 5000, `unk cleaned ${idx}`);
        const listed = await session.listChannelDeliveries({
          accountId: wxAcc.accountId,
          limit: 50,
        });
        const persistedRow = listed.deliveries.find(
          (d) => d.deliveryId === deliveryId,
        );
        assert.equal(persistedRow?.state, "quarantined", scenario.reasonClass);
        assert.equal(
          persistedRow?.errorClass,
          scenario.expectedErrorClass,
          scenario.reasonClass,
        );
        await assert.rejects(
          () =>
            session.retryChannelDelivery({
              accountId: wxAcc.accountId,
              deliveryId,
              commandId: randomUUID(),
            }),
          scenario.retryErrPattern,
          `${scenario.reasonClass} manual retry must refuse safely`,
        );
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(
          gateway.outbounds.filter(
            (o) => o.body.mode === "final_reply" && o.body.text === msgText,
          ).length,
          1,
          `${scenario.reasonClass} MUST NOT auto-replay`,
        );
      }

      // 4c: Directory source (both relative and validated in-grant absolute path) + out-of-grant escape
      const dirInputId = `chin_dir_${randomUUID().slice(0, 8)}`;
      const dirInEvent: Record<string, unknown> = structuredClone(in1.event);
      dirInEvent.id = `ev_dir_${randomUUID().slice(0, 8)}`;
      const dirPayload = dirInEvent.payload as Record<string, unknown>;
      dirPayload.client_message_id = dirInputId;
      dirPayload.root_turn_id = dirInEvent.id;
      const dirSessionIo = (
        dirPayload.session_io as { request: Record<string, unknown> }
      ).request;
      dirSessionIo.client_message_id = dirInputId;
      const dirMsgVal = (
        (dirSessionIo.message as { content: { value: { value: Record<string, unknown> } } })
          .content.value.value
      );
      dirMsgVal.input_id = { type: "string", value: dirInputId };
      const dirGrantId = randomUUID();
      dirMsgVal.directories = toStoredDataValue([
        {
          grantId: dirGrantId,
          name: "granted-exports",
          path: grantedDir,
          access: "read-write",
        },
      ]);
      const dirRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_dir_1",
        toolCallId: "call_wx_dir_1",
        sessionId: wxSessionId,
        contextId: in1.contextId,
        threadId: `thread_${dirInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: dirInEvent,
        allowedWriteRoots: [grantedDir],
      });
      // Valid absolute path strictly inside grantedDir is normalized to relative path for Rust relative_path
      const invDirAbs = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: dirRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "directory",
                grantId: dirGrantId,
                path: join(grantedDir, "nested/授权导出.pdf"),
                sha256: SYNTHETIC_PDF_SHA256,
              },
            },
          },
        },
      });
      assert.equal(invDirAbs.ok, true, JSON.stringify(invDirAbs));
      assert.equal((invDirAbs.value as { ok: boolean }).ok, true, JSON.stringify(invDirAbs));
      // Out-of-grant escape -> forbidden
      const invDirEscape = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: dirRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "directory",
                grantId: dirGrantId,
                path: "/etc/passwd",
              },
            },
          },
        },
      });
      assert.equal(invDirEscape.ok, false);
      assert.equal(invDirEscape.code, "forbidden", JSON.stringify(invDirEscape));

      // ============================================================
      // Case 5: Negative security cases over real Unix socket IPC
      // ============================================================

      // 5a: Cross-principal forged route -> rejected
      const forgedResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: { ...route1, principal_id: "morphz:owner:forged0000000000" },
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "reports/合成白皮书_测试版.pdf" },
              },
            },
          },
        },
      );
      assert.equal(forgedResp.ok, false);
      assert.ok(
        ["forbidden", "source_unverified"].includes(String(forgedResp.code)),
        JSON.stringify(forgedResp),
      );

      // 5b: Background task-run (unadmitted schedule & wrong-account/wrong-recipient input) -> refused
      const bgRoute = runtimeMock.registerScheduleJob({
        jobId: "job_wx_bg_sched",
        toolCallId: "call_wx_bg_sched",
        sessionId: wxSessionId,
        contextId: in1.contextId,
        threadId: "thread_bg_sched_1",
        principalId: ownerRuntimePrincipal,
        scheduleId: "sched_fake_1234",
      });
      const bgResp = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: bgRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: { kind: "workspace", path: "reports/合成白皮书_测试版.pdf" },
            },
          },
        },
      });
      const bgRejected =
        bgResp.ok === false ||
        (bgResp.ok === true && (bgResp.value as { ok?: boolean })?.ok === false);
      assert.equal(
        bgRejected,
        true,
        `background schedule task-run must be refused: ${JSON.stringify(bgResp)}`,
      );

      // 5b-2: Wrong accountId / recipient mismatch in channelOrigin -> forbidden
      const wrongAccInputId = `chin_wrong_acc_${randomUUID().slice(0, 8)}`;
      const wrongAccEvent: Record<string, unknown> = structuredClone(in1.event);
      wrongAccEvent.id = `ev_wrong_acc_${randomUUID().slice(0, 8)}`;
      const wrongAccPayload = wrongAccEvent.payload as Record<string, unknown>;
      wrongAccPayload.client_message_id = wrongAccInputId;
      wrongAccPayload.root_turn_id = wrongAccEvent.id;
      const wrongAccReq = (
        wrongAccPayload.session_io as { request: Record<string, unknown> }
      ).request;
      wrongAccReq.client_message_id = wrongAccInputId;
      (
        (wrongAccReq.message as { content: { value: { value: Record<string, unknown> } } })
          .content.value.value
      ).input_id = { type: "string", value: wrongAccInputId };
      const wrongAccMetaSource = (
        wrongAccReq.client_metadata as {
          value: { source: { value: Record<string, unknown> } };
        }
      ).value.source.value;
      wrongAccMetaSource.channelOrigin = toStoredDataValue({
        channel: "wechat",
        accountId: "chacc_other_account_999",
      });
      const wrongAccRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_wrong_acc",
        toolCallId: "call_wx_wrong_acc",
        sessionId: wxSessionId,
        contextId: in1.contextId,
        threadId: `thread_${wrongAccInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: wrongAccEvent,
      });
      const wrongAccResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: wrongAccRoute,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "reports/合成白皮书_测试版.pdf" },
              },
            },
          },
        },
      );
      assert.equal(wrongAccResp.ok, false);
      assert.equal(wrongAccResp.code, "forbidden", JSON.stringify(wrongAccResp));

      // 5b-3: Expired / released staging ticket before final_reply -> never delivers stale file
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_exp_1",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "测试过期暂存不发送脏附件",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-exp-1",
      });
      const expExpectedLen = runtimeMock.receivedInputs.length + 1;
      await waitFor(() => runtimeMock.receivedInputs.length === expExpectedLen, 5000, "exp input");
      const expIn = runtimeMock.receivedInputs[runtimeMock.receivedInputs.length - 1]!;
      const expRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_exp_1",
        toolCallId: "call_wx_exp_1",
        sessionId: wxSessionId,
        contextId: expIn.contextId,
        threadId: `thread_root_${expIn.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: expIn.event,
      });
      const invExp = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: expRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/合成白皮书_测试版.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
            },
          },
        },
      });
      assert.equal(invExp.ok, true);
      // Force ticket expiry/release before final_reply arrives
      await (
        binding.channels as unknown as {
          outboundAttachments: { releaseTurn(id: string): Promise<void> };
        }
      ).outboundAttachments.releaseTurn(expIn.inputId);
      runtimeMock.emitFinalReply(wxSessionId, expIn.eventId, "过期后仅保留文字说明");
      await waitFor(
        () =>
          gateway.outbounds.some(
            (o) =>
              o.body.mode === "final_reply" && o.body.text === "过期后仅保留文字说明",
          ),
        5000,
        "expired staging reply",
      );
      const outExp = gateway.outbounds.find(
        (o) => o.body.mode === "final_reply" && o.body.text === "过期后仅保留文字说明",
      )!;
      assert.equal(outExp.attachments.length, 0, "expired staging must not send stale file");

      // 5c: Non-WeChat conversation -> rejected as forbidden
      const spaces = await domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) => domains.content.platform.ensurePersonalSpaces(actor),
      );
      const nonWxConvId = spaces.deskId;
      const nonWxInputId = `in_non_wx_${randomUUID().slice(0, 8)}`;
      await runtime!.as(localAccess, () =>
        runtime!.enqueuePlatformInput({
          id: nonWxInputId,
          projectId: spaces.deskId,
          conversationId: nonWxConvId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "非微信普通对话",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === nonWxInputId),
        5000,
        "non-wechat input",
      );
      const nonWxIn = runtimeMock.receivedInputs.find(
        (i) => i.inputId === nonWxInputId,
      )!;
      const nonWxRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_non_wx_1",
        toolCallId: "call_non_wx_1",
        sessionId: nonWxIn.sessionId,
        contextId: nonWxIn.contextId,
        threadId: `thread_${nonWxInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: nonWxIn.event,
      });
      const nonWxResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: nonWxRoute,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "reports/合成白皮书_测试版.pdf" },
              },
            },
          },
        },
      );
      assert.equal(nonWxResp.ok, false);
      assert.equal(nonWxResp.code, "forbidden", JSON.stringify(nonWxResp));

      // 5d: Non-normalized workspace path (`./...`) returns validation error (invalid, NOT opaque forbidden),
      // while path traversal (`../...`) returns forbidden
      const dotSlashResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: route1,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "./reports/合成白皮书_测试版.pdf" },
              },
            },
          },
        },
      );
      assert.equal(dotSlashResp.ok, true, JSON.stringify(dotSlashResp));
      assert.equal(
        (dotSlashResp.value as { ok: boolean; code?: string }).ok,
        false,
        JSON.stringify(dotSlashResp),
      );
      assert.equal(
        (dotSlashResp.value as { code?: string }).code,
        "invalid",
        JSON.stringify(dotSlashResp),
      );

      const escapeResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: route1,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "../secret.pdf" },
              },
            },
          },
        },
      );
      assert.equal(escapeResp.ok, false);
      assert.equal(escapeResp.code, "forbidden", JSON.stringify(escapeResp));

      // 5e: Wrong SHA256 -> rejected by Runtime version guard (403 -> forbidden)
      const wrongShaResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: route1,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: {
                  kind: "workspace",
                  path: "reports/合成白皮书_测试版.pdf",
                  sha256: "0".repeat(64),
                },
              },
            },
          },
        },
      );
      assert.equal(wrongShaResp.ok, false, JSON.stringify(wrongShaResp));
      assert.equal(wrongShaResp.code, "forbidden", JSON.stringify(wrongShaResp));

      // 5f: UI-origin input in WeChat conversation with syncUiReplies = false -> intentional forbidden
      const freshAcc5f = (await session.listChannelAccounts({})).accounts.find(
        (a) => a.accountId === wxAcc.accountId,
      )!;
      await session.updateChannelAccount({
        commandId: randomUUID(),
        accountId: wxAcc.accountId,
        expectedRevision: freshAcc5f.revision,
        syncUiReplies: false,
      });
      const uiInputId = `in_wx_ui_${randomUUID().slice(0, 8)}`;
      await runtime!.as(localAccess, () =>
        runtime!.enqueuePlatformInput({
          id: uiInputId,
          projectId: wxAcc.projectId,
          conversationId: wxAcc.conversationId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "端内输入，未开同步",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === uiInputId),
        5000,
        "ui input",
      );
      const uiIn = runtimeMock.receivedInputs.find((i) => i.inputId === uiInputId)!;
      const uiRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_ui_nosync",
        toolCallId: "call_wx_ui_nosync",
        sessionId: uiIn.sessionId,
        contextId: uiIn.contextId,
        threadId: `thread_${uiInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: uiIn.event,
      });
      const uiNoSyncResp = await callLocalHostToolsIpc(
        manifest.endpoint,
        manifest.token,
        {
          tool: "host_morphz",
          invocation: uiRoute,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: "channels.attach-reply",
              parameters: {
                intent: "deliver_in_current_wechat_reply",
                source: { kind: "workspace", path: "reports/合成白皮书_测试版.pdf" },
              },
            },
          },
        },
      );
      assert.equal(uiNoSyncResp.ok, false);
      assert.equal(uiNoSyncResp.code, "forbidden", JSON.stringify(uiNoSyncResp));

      // 5g: Multi-input batched delivery covering 2 distinct inputIds MUST NOT cross-attach
      const freshAcc5g = (await session.listChannelAccounts({})).accounts.find(
        (a) => a.accountId === wxAcc.accountId,
      )!;
      await session.updateChannelAccount({
        commandId: randomUUID(),
        accountId: wxAcc.accountId,
        expectedRevision: freshAcc5g.revision,
        syncUiReplies: true,
      });
      const mixBefore = runtimeMock.receivedInputs.length;
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_mix_a",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "混合输入A",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-mix-a",
      });
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_fix_acc_1",
        external_message_id: "wx_msg_mix_b",
        chat_kind: "dm",
        peer_id: "wx_owner_eric_synth",
        peer_name: "SyntheticOwner",
        channel_principal: "wx_owner_eric_synth",
        text: "混合输入B",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-mix-b",
      });
      await waitFor(
        () => runtimeMock.receivedInputs.length >= mixBefore + 2,
        5000,
        "mix inputs",
      );
      const mixA = runtimeMock.receivedInputs[runtimeMock.receivedInputs.length - 2]!;
      const mixB = runtimeMock.receivedInputs[runtimeMock.receivedInputs.length - 1]!;
      const mixRouteA = runtimeMock.registerJobAndInputSource({
        jobId: "job_wx_mix_a",
        toolCallId: "call_wx_mix_a",
        sessionId: wxSessionId,
        contextId: mixA.contextId,
        threadId: "thread_mix_a",
        principalId: ownerRuntimePrincipal,
        inputEvent: mixA.event,
      });
      const invMixA = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: mixRouteA,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/合成白皮书_测试版.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
            },
          },
        },
      });
      assert.equal(invMixA.ok, true);
      runtimeMock.emitParallelDeliveryReply(
        wxSessionId,
        [
          { threadId: "thread_mix_a", inputEvent: mixA.event },
          { threadId: "thread_mix_b", inputEvent: mixB.event },
        ],
        "跨轮次合并摘要",
      );
      await waitFor(
        () =>
          gateway.outbounds.some(
            (o) => o.body.mode === "final_reply" && o.body.text === "跨轮次合并摘要",
          ),
        5000,
        "mixed delivery outbound",
      );
      const outMix = gateway.outbounds.find(
        (o) => o.body.mode === "final_reply" && o.body.text === "跨轮次合并摘要",
      )!;
      assert.equal(
        outMix.attachments.length,
        0,
        "multi-input batched delivery MUST NOT attach a single turn's staged file across distinct inputs",
      );
    } finally {
      await toolsListener.close().catch(() => {});
      await binding.channels.stop().catch(() => {});
      await domains.unbindRuntime(binding.authority).catch(() => {});
      await runtime.stop().catch(() => {});
      await domains.close().catch(() => {});
      store.close();
      await runtimeMock.close().catch(() => {});
      await gateway.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "WX-FIX-1220 Suite B: 真实 Rust morphz 二进制（Desktop trusted-gateway 模式）+ 真实 Unix IPC + 合成中文 PDF 全链路实证",
  {
    skip: process.env.MORPHZ_CHANNEL_OUTBOUND_RUNTIME_E2E !== "1",
    timeout: 90_000,
  },
  async () => {
    const desktopBin = resolve("../.morphz/desktop-runtime/morphz");
    const { runtimeBinaryPath } = (await import(
      pathToFileURL(resolve("scripts/runtime-path.mjs")).href
    )) as { runtimeBinaryPath(): string };
    const binaryPath = existsSync(desktopBin) ? desktopBin : runtimeBinaryPath();
    assert.ok(existsSync(binaryPath), `missing morphz binary: ${binaryPath}`);

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "wx-fix-1220-real-")));
    // Match Desktop's exact managed layout: center/ (host-tools-desktop.json),
    // sibling runtime/, and sibling workspace/ so Runtime's host-control
    // protected_paths isolates center/ without masking workspace/.
    const centerDir = join(dir, "center");
    const runtimeHome = join(dir, "runtime");
    const workspaceRoot = join(dir, "workspace");
    mkdirSync(centerDir, { recursive: true, mode: 0o700 });
    mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
    mkdirSync(join(workspaceRoot, "deliverables"), { recursive: true, mode: 0o700 });

    const pdfRelPath = "deliverables/合成白皮书测试.pdf";
    writeFileSync(join(workspaceRoot, pdfRelPath), SYNTHETIC_PDF, { mode: 0o600 });

    const operatorToken = randomBytes(32).toString("hex");
    const gatewayToken = randomBytes(32).toString("hex");
    const namespace = randomUUID();
    const databasePath = join(runtimeHome, "runtime.sqlite");

    // Local deterministic LLM server:
    // Step 1: describe channels.attach-reply
    // Step 2: invoke channels.attach-reply with workspace relative path, sha256, Chinese PDF filename
    // Step 3: final reply text
    let llmStep = 0;
    const llmServer = http.createServer(async (req, res) => {
      const body = await readHttpJson(req);
      llmStep += 1;
      let toolCalls: Array<{
        index: number;
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }> = [];
      let content = "";

      if (llmStep === 1) {
        toolCalls = [
          {
            index: 0,
            id: `call_desc_${llmStep}`,
            type: "function",
            function: {
              name: "host_morphz",
              arguments: JSON.stringify({
                action: "operations",
                operations: {
                  action: "describe",
                  operationId: "channels.attach-reply",
                },
              }),
            },
          },
        ];
      } else if (llmStep === 2) {
        toolCalls = [
          {
            index: 0,
            id: `call_inv_${llmStep}`,
            type: "function",
            function: {
              name: "host_morphz",
              arguments: JSON.stringify({
                action: "operations",
                operations: {
                  action: "invoke",
                  operationId: "channels.attach-reply",
                  parameters: {
                    intent: "deliver_in_current_wechat_reply",
                    source: {
                      kind: "workspace",
                      path: pdfRelPath,
                      sha256: SYNTHETIC_PDF_SHA256,
                    },
                    filename: "合成白皮书测试.pdf",
                  },
                },
              }),
            },
          },
        ];
      } else {
        content = "真实 Rust Runtime 已完成校验并附上合成白皮书 PDF。";
      }

      const message: Record<string, unknown> = {
        role: "assistant",
        content,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      };
      const finishReason = toolCalls.length ? "tool_calls" : "stop";
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ id: randomUUID(), choices: [{ index: 0, delta: message, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`,
        );
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: randomUUID(),
            choices: [{ index: 0, message, finish_reason: finishReason }],
          }),
        );
      }
    });
    const llmPort = await listenHttp(llmServer);

    const configFile = join(runtimeHome, "morphz.toml");
    writeFileSync(
      configFile,
      `[orchestrator]
response_annotations="off"
[llm]
model="wx-fix-synth"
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
[[models."wx-fix-synth".targets]]
service="fixture"
account="fixture"
physical_model="wx-fix-synth"
capabilities=["tools"]
[credentials.fixture]
source="env"
name="WX_FIX_SYNTH_KEY"
[permissions]
workspace_root=${JSON.stringify(workspaceRoot)}
`,
      { mode: 0o600 },
    );

    const manifest = prepareLocalHostTools(centerDir, namespace, false);
    const gateway = new MockWechatGateway();
    await gateway.start();

    let child: ChildProcess | undefined;
    let runtimeLogs = "";
    const workspaceReadFailures: Array<{ status: number; body: unknown }> = [];
    const store = new WorkspaceStore(join(centerDir, "workspace.sqlite"), {
      mode: "transport",
    });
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
            WX_FIX_SYNTH_KEY: "synthetic-local-only",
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
            throw new Error(`morphz exited early (${child!.exitCode}): ${runtimeLogs}`);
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
        15_000,
        "real morphz serve healthy",
      );

      // Bind deterministic fixture provider account in real Rust Runtime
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
        {
          request: async (url, init) => {
            const response = await fetch(url, init);
            if (
              !response.ok &&
              new URL(String(url)).pathname.endsWith("/workspace-file")
            ) {
              workspaceReadFailures.push({
                status: response.status,
                body: await response.clone().json().catch(() => null),
              });
            }
            return response;
          },
        },
      );

      domains = await openApplicationDomainsHost(centerDir, store, undefined, {
        channels: {
          externalEndpoint: {
            transport: "tcp",
            url: gateway.url,
            token: gateway.token,
          },
          receiptTimeoutMs: 4000,
          retryDelaysMs: [200],
        },
      });
      binding = domains.bindRuntime(runtime);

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
            channelOutboundAttachments: binding.channels.outboundAttachmentBridge(),
          },
        ),
      );

      runtime.start();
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
        external_account_id: "wx_real_rt_1",
        display_name: "Real Runtime WeChat",
        owner_peer_id: "wx_owner_real_rt",
        credential_file: "wechat/wx_real_rt_1.json",
      });
      await waitFor(
        async () => (await session.listChannelAccounts({})).accounts.length === 1,
        5000,
        "real runtime wechat account bound",
      );

      // Push real WeChat inbound message -> ChannelRouter -> RuntimeBridge (trusted_gateway) -> real Rust morphz!
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_real_rt_1",
        external_message_id: "wx_real_in_1",
        chat_kind: "dm",
        peer_id: "wx_owner_real_rt",
        peer_name: "RealOwner",
        channel_principal: "wx_owner_real_rt",
        text: "请发合成白皮书 PDF 给我",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-real-rt-1",
      });

      await waitFor(() => llmStep >= 3, 25_000, "real morphz 3 LLM turns");

      // Inspect real SQLite tool outputs recorded by Rust morphz!
      const db = new DatabaseSync(databasePath, { readOnly: true });
      let toolOutputs: Array<{ text: string }> = [];
      try {
        toolOutputs = db
          .prepare(
            "SELECT payload FROM events WHERE topic='chat/tool_output' ORDER BY rowid ASC",
          )
          .all()
          .map((row) => JSON.parse(String((row as { payload: string }).payload)));
      } finally {
        db.close();
      }

      assert.equal(
        toolOutputs.length,
        2,
        `expected describe + invoke tool outputs: ${JSON.stringify({ toolOutputs, workspaceReadFailures })}`,
      );
      const descOut = JSON.parse(toolOutputs[0]!.text);
      assert.equal(descOut.ok, true, `describe output: ${toolOutputs[0]!.text}`);

      // BEFORE FIX: toolOutputs[1].text is literally:
      // "host tool authorization denied (forbidden): current identity or scope is not authorized"
      assert.equal(
        workspaceReadFailures.length,
        0,
        `workspace-file read failed in real trusted-gateway Runtime: ${JSON.stringify({ workspaceReadFailures, invokeOutput: toolOutputs[1]!.text })}`,
      );
      const invokeOut = JSON.parse(toolOutputs[1]!.text);
      assert.equal(
        invokeOut.ok,
        true,
        `channels.attach-reply invoke failed: ${toolOutputs[1]!.text}`,
      );
      assert.equal(invokeOut.recipientPeerId, "wx_owner_real_rt");
      assert.equal(invokeOut.attachment.name, "合成白皮书测试.pdf");
      assert.equal(invokeOut.attachment.sha256, SYNTHETIC_PDF_SHA256);

      // Verify ChannelRouter delivered final_reply with synthetic PDF to MockWechatGateway
      await waitFor(
        () => gateway.outbounds.some((o) => o.body.mode === "final_reply"),
        15_000,
        "real runtime final_reply delivered",
      );
      const delivered = gateway.outbounds.find(
        (o) => o.body.mode === "final_reply",
      )!;
      assert.equal(delivered.body.peer_id, "wx_owner_real_rt");
      assert.equal(delivered.body.reply_to_message_id, "gw-turn-real-rt-1");
      assert.equal(delivered.attachments.length, 1);
      assert.equal(delivered.attachments[0]!.name, "合成白皮书测试.pdf");
      assert.equal(delivered.attachments[0]!.sha256, SYNTHETIC_PDF_SHA256);
      await waitFor(
        () => !existsSync(delivered.attachments[0]!.path),
        5000,
        "real runtime staging cleaned",
      );
      // Turn 2 on REAL Rust morphz: non-WeChat ordinary conversation MUST be refused with forbidden!
      const spacesReal = await domains!.work.authority.withSession(
        localAccess,
        () => {},
        (actor) => domains!.content.platform.ensurePersonalSpaces(actor),
      );
      const nonWxConvReal = spacesReal.deskId;
      const nonWxInputReal = `in_real_non_wx_${randomUUID().slice(0, 8)}`;
      llmStep = 1; // next LLM call invokes channels.attach-reply directly (step becomes 2)
      await runtime!.as(localAccess, () =>
        runtime!.enqueuePlatformInput({
          id: nonWxInputReal,
          projectId: spacesReal.deskId,
          conversationId: nonWxConvReal,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "非微信普通对话尝试调用微信附件工具",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(() => llmStep >= 3, 25_000, "real morphz non-wechat refusal turns");
      const db2 = new DatabaseSync(databasePath, { readOnly: true });
      let nonWxToolOutputs: Array<{ text: string }> = [];
      try {
        nonWxToolOutputs = db2
          .prepare(
            "SELECT payload FROM events WHERE topic='chat/tool_output' ORDER BY rowid ASC",
          )
          .all()
          .map((row) => JSON.parse(String((row as { payload: string }).payload)));
      } finally {
        db2.close();
      }
      assert.equal(nonWxToolOutputs.length, 3, JSON.stringify(nonWxToolOutputs));
      assert.match(
        nonWxToolOutputs[2]!.text,
        /host tool authorization denied \(forbidden\)/,
        `non-WeChat conversation MUST still be denied by real Rust Runtime: ${nonWxToolOutputs[2]!.text}`,
      );
    } finally {
      await toolsListener?.close().catch(() => {});
      await binding?.channels.stop().catch(() => {});
      if (binding && domains) {
        await domains.unbindRuntime(binding.authority).catch(() => {});
      }
      await stopRuntimeFixtureChild(child);
      await runtime?.stop().catch(() => {});
      await domains?.close().catch(() => {});
      store.close();
      await gateway.close().catch(() => {});
      llmServer.closeAllConnections();
      await new Promise<void>((r) => llmServer.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "AUTH-FLOW-1220 + WX-FIX/DELIVERY-1220 联合验收 Suite C：service 宿主全权透传/撤权/伪造防御、微信附件共存、非微信与协作者 list/describe/invoke 全一致及跨主体项目隔离",
  { timeout: 30_000 },
  async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "auth-wx-joint-c-")));
    const gateway = new MockWechatGateway();
    const runtimeMock = new StrictTrustedGatewayMockRuntime();
    await gateway.start();
    await runtimeMock.start();

    const store = new WorkspaceStore(join(dir, "workspace.sqlite"), {
      mode: "transport",
    });
    const runtime = new RuntimeBridge(store, {
      url: runtimeMock.url,
      token: runtimeMock.gatewayToken,
      operatorToken: runtimeMock.operatorToken,
      namespace: runtimeMock.namespace,
      identityMode: "trusted_gateway",
    });

    // 模拟 apps/service：无 Electron readOwnerApproval
    const domains = await openApplicationDomainsHost(dir, store, undefined, {
      channels: {
        externalEndpoint: {
          transport: "tcp",
          url: gateway.url,
          token: gateway.token,
        },
        receiptTimeoutMs: 500,
      },
    });
    const binding = domains.bindRuntime(runtime);
    const manifest = prepareLocalHostTools(dir, runtimeMock.namespace, false);
    const toolsListener = await listenLocalHostTools(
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
          channelOutboundAttachments: binding.channels.outboundAttachmentBridge(),
        },
      ),
    );
    runtimeMock.workspaceFiles.set("reports/联合验收报告.pdf", SYNTHETIC_PDF);

    try {
      runtime.start();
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

      // 1. 绑定本人微信通道
      const loginSnap = await session.startChannelLogin({
        channel: "wechat",
        mode: "qr",
      });
      gateway.confirmLogin(loginSnap.loginId, {
        external_account_id: "wx_joint_acc",
        display_name: "WX Joint Owner",
        owner_peer_id: "wx_joint_owner_peer",
        credential_file: "wechat/wx_joint_acc.json",
      });
      await waitFor(
        async () => (await session.listChannelAccounts({})).accounts.length === 1,
        5000,
        "joint account bound",
      );
      const wxAcc = (await session.listChannelAccounts({})).accounts[0]!;
      const wxSessionId = runtime.channelSessionId(
        wxAcc.projectId,
        wxAcc.conversationId,
      );
      const ownerRuntimePrincipal = runtime.principalId(localAccess.principalId);

      // 2. sync.approval = false 时，入站伪造 permission_mode: "full_access" 必须被忽略
      store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
        revision: 1,
        sync: { inference: false, target: false, approval: false },
        values: { approval: "full_access" },
      });
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_joint_acc",
        external_message_id: "wx_joint_msg_1",
        chat_kind: "dm",
        peer_id: "wx_joint_owner_peer",
        peer_name: "Owner",
        channel_principal: "wx_joint_owner_peer",
        text: "未开同步但伪造 full_access",
        permission_mode: "full_access",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-joint-1",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 1, 5000, "joint in 1");
      const in1 = runtimeMock.receivedInputs[0]!;
      const act1 = (
        (in1.event.payload as { session_io?: { request?: Record<string, unknown> } })
          .session_io
      )?.request;
      assert.equal(
        (in1.event.payload as { request_permission_mode?: unknown })
          .request_permission_mode,
        undefined,
        "unsynced preference + forged inbound permission_mode must NOT escalate to full_access",
      );
      assert.ok(act1);

      // 3. sync.approval = true + full_access -> service 宿主正确透传 full_access，且同轮微信附件 list/describe/invoke 全部通过
      store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
        revision: 2,
        sync: { inference: false, target: false, approval: true },
        values: { approval: "full_access" },
      });
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_joint_acc",
        external_message_id: "wx_joint_msg_2",
        chat_kind: "dm",
        peer_id: "wx_joint_owner_peer",
        peer_name: "Owner",
        channel_principal: "wx_joint_owner_peer",
        text: "同步全权并发送联合验收 PDF",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-joint-2",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 2, 5000, "joint in 2");
      const in2 = runtimeMock.receivedInputs[1]!;
      assert.equal(
        (in2.event.payload as { request_permission_mode?: unknown })
          .request_permission_mode,
        "full_access",
        "apps/service host with sync.approval=true MUST pass full_access for owner WeChat DM",
      );

      const route2 = runtimeMock.registerJobAndInputSource({
        jobId: "job_joint_wx_2",
        toolCallId: "call_joint_wx_2",
        sessionId: wxSessionId,
        contextId: in2.contextId,
        threadId: `thread_${in2.inputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: in2.event,
      });
      const listWx = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: route2,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels", limit: 20 },
        },
      });
      assert.equal(listWx.ok, true, JSON.stringify(listWx));
      assert.ok(
        (listWx.value as { operations: Array<{ id: string }> }).operations.some(
          (o) => o.id === "channels.attach-reply",
        ),
        "owner WeChat foreground MUST list channels.attach-reply",
      );
      const descWx = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: route2,
        arguments: {
          action: "operations",
          operations: { action: "describe", operationId: "channels.attach-reply" },
        },
      });
      assert.equal(descWx.ok, true, JSON.stringify(descWx));
      const invWx = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: route2,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: {
                kind: "workspace",
                path: "reports/联合验收报告.pdf",
                sha256: SYNTHETIC_PDF_SHA256,
              },
            },
          },
        },
      });
      assert.equal(invWx.ok, true, JSON.stringify(invWx));
      runtimeMock.emitFinalReply(wxSessionId, in2.eventId, "联合验收正文");
      await waitFor(
        () => gateway.outbounds.some((o) => o.body.mode === "final_reply"),
        5000,
        "joint wx reply delivered",
      );
      const delivered = gateway.outbounds.find((o) => o.body.mode === "final_reply")!;
      assert.equal(delivered.attachments.length, 1);
      assert.equal(delivered.attachments[0]!.sha256, SYNTHETIC_PDF_SHA256);

      // 4. 撤权（切回 request_approval）后下一条本人微信消息立即回落，不再带 full_access
      store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
        revision: 3,
        sync: { inference: false, target: false, approval: true },
        values: { approval: "request_approval" },
      });
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_joint_acc",
        external_message_id: "wx_joint_msg_3",
        chat_kind: "dm",
        peer_id: "wx_joint_owner_peer",
        peer_name: "Owner",
        channel_principal: "wx_joint_owner_peer",
        text: "撤权后消息",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-joint-3",
      });
      await waitFor(() => runtimeMock.receivedInputs.length === 3, 5000, "joint in 3");
      assert.equal(
        (runtimeMock.receivedInputs[2]!.event.payload as { request_permission_mode?: unknown })
          .request_permission_mode,
        "request_approval",
        "switching approval preference back to request_approval MUST take effect on next WeChat DM",
      );

      // 5. 非微信普通前台会话：list / describe / invoke 全维度一致隐藏并拒绝 channels.attach-reply
      const spaces = await domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) => domains.content.platform.ensurePersonalSpaces(actor),
      );
      const nonWxInputId = `in_joint_non_wx_${randomUUID().slice(0, 8)}`;
      await runtime.as(localAccess, () =>
        runtime.enqueuePlatformInput({
          id: nonWxInputId,
          projectId: spaces.deskId,
          conversationId: spaces.deskId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "非微信普通对话",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === nonWxInputId),
        5000,
        "joint non-wx input",
      );
      const nonWxIn = runtimeMock.receivedInputs.find(
        (i) => i.inputId === nonWxInputId,
      )!;
      const nonWxRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_joint_non_wx",
        toolCallId: "call_joint_non_wx",
        sessionId: nonWxIn.sessionId,
        contextId: nonWxIn.contextId,
        threadId: `thread_${nonWxInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: nonWxIn.event,
      });
      const nonWxList = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: nonWxRoute,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels", limit: 20 },
        },
      });
      assert.equal(nonWxList.ok, true);
      assert.equal(
        (nonWxList.value as { total: number }).total,
        0,
        "non-WeChat foreground conversation MUST NOT advertise channels.attach-reply",
      );
      const nonWxDesc = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: nonWxRoute,
        arguments: {
          action: "operations",
          operations: { action: "describe", operationId: "channels.attach-reply" },
        },
      });
      assert.equal(nonWxDesc.ok, false);
      assert.equal(nonWxDesc.code, "forbidden");
      const nonWxInv = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: nonWxRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: { kind: "workspace", path: "reports/联合验收报告.pdf" },
            },
          },
        },
      });
      assert.equal(nonWxInv.ok, false);
      assert.equal(nonWxInv.code, "forbidden");

      // 6. 微信会话内关闭 syncUiReplies 后，端内 UI 输入的 list/describe/invoke 也同步拒绝；重开后恢复可见
      const freshAccB5f = (await session.listChannelAccounts({})).accounts.find(
        (a) => a.accountId === wxAcc.accountId,
      )!;
      await session.updateChannelAccount({
        commandId: randomUUID(),
        accountId: wxAcc.accountId,
        expectedRevision: freshAccB5f.revision,
        syncUiReplies: false,
      });
      const uiInputId = `in_joint_ui_${randomUUID().slice(0, 8)}`;
      await runtime.as(localAccess, () =>
        runtime.enqueuePlatformInput({
          id: uiInputId,
          projectId: wxAcc.projectId,
          conversationId: wxAcc.conversationId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "端内关闭同步测试",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === uiInputId),
        5000,
        "joint ui input",
      );
      const uiIn = runtimeMock.receivedInputs.find((i) => i.inputId === uiInputId)!;
      const uiRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_joint_ui",
        toolCallId: "call_joint_ui",
        sessionId: uiIn.sessionId,
        contextId: uiIn.contextId,
        threadId: `thread_${uiInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: uiIn.event,
      });
      const uiListOff = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: uiRoute,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels", limit: 20 },
        },
      });
      assert.equal((uiListOff.value as { total: number }).total, 0);
      const uiDescOff = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: uiRoute,
        arguments: {
          action: "operations",
          operations: { action: "describe", operationId: "channels.attach-reply" },
        },
      });
      assert.equal(uiDescOff.ok, false);
      assert.equal(uiDescOff.code, "forbidden");

      const freshAccB5g = (await session.listChannelAccounts({})).accounts.find(
        (a) => a.accountId === wxAcc.accountId,
      )!;
      await session.updateChannelAccount({
        commandId: randomUUID(),
        accountId: wxAcc.accountId,
        expectedRevision: freshAccB5g.revision,
        syncUiReplies: true,
      });
      const uiListOn = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: uiRoute,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels", limit: 20 },
        },
      });
      assert.equal((uiListOn.value as { total: number }).total, 1);

      // 7. 跨项目隔离：在独立新项目会话中无法发现或调用微信附件交付
      const otherProjId = "proj-joint-isolated-b";
      await domains.work.authority.withSession(
        localAccess,
        () => {},
        (actor) =>
          domains.work.service.createProject(actor, {
            commandId: randomUUID(),
            projectId: otherProjId,
            title: "隔离项目 B",
          }),
      );
      const otherProjInputId = `in_joint_proj_b_${randomUUID().slice(0, 8)}`;
      await runtime.as(localAccess, () =>
        runtime.enqueuePlatformInput({
          id: otherProjInputId,
          projectId: otherProjId,
          conversationId: otherProjId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "独立项目 B 尝试访问微信附件",
          author: localAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === otherProjInputId),
        5000,
        "joint proj B input",
      );
      const projBIn = runtimeMock.receivedInputs.find(
        (i) => i.inputId === otherProjInputId,
      )!;
      const projBRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_joint_proj_b",
        toolCallId: "call_joint_proj_b",
        sessionId: projBIn.sessionId,
        contextId: projBIn.contextId,
        threadId: `thread_${otherProjInputId}`,
        principalId: ownerRuntimePrincipal,
        inputEvent: projBIn.event,
      });
      const projBList = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: projBRoute,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "channels", limit: 20 },
        },
      });
      assert.equal((projBList.value as { total: number }).total, 0);
      const projBInv = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: projBRoute,
        arguments: {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "channels.attach-reply",
            parameters: {
              intent: "deliver_in_current_wechat_reply",
              source: { kind: "workspace", path: "reports/联合验收报告.pdf" },
            },
          },
        },
      });
      assert.equal(projBInv.ok, false);
      assert.equal(projBInv.code, "forbidden");

      // 8. 跨主体/陌生 peer 权限隔离：即使 Owner 已开启 sync.approval=true + full_access，
      //    非本人 peer 发入的消息（即使携带伪造 permission_mode: "full_access"）直接被拦截，绝不会进入 Runtime 或继承 full_access！
      store.saveServiceState(`composer-preferences:${localAccess.principalId}`, {
        revision: 4,
        sync: { inference: false, target: false, approval: true },
        values: { approval: "full_access" },
      });
      const beforeExternalCount = runtimeMock.receivedInputs.length;
      gateway.pushEvent("inbound_message", {
        type: "inbound_message",
        channel: "wechat",
        external_account_id: "wx_joint_acc",
        external_message_id: "wx_joint_ext_msg_1",
        chat_kind: "dm",
        peer_id: "wx_joint_external_peer_other",
        peer_name: "ExternalPeer",
        channel_principal: "wx_joint_external_peer_other",
        text: "非本人 peer 发来的微信消息",
        permission_mode: "full_access",
        attachments: [],
        can_stream: false,
        reply_turn_id: "gw-turn-joint-ext-1",
      });
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(
        runtimeMock.receivedInputs.length,
        beforeExternalCount,
        "non-owner peer WeChat DM carrying forged full_access MUST be rejected before entering Runtime",
      );
      // 伪造跨主体 principal_id 调 Host IPC list/describe/invoke 全部被拒绝
      const forgedPrincipalRoute = {
        ...route2,
        principal_id: "morphz:owner:forged_other_0000",
      };
      for (const opReq of [
        { action: "list", domain: "channels", limit: 20 },
        { action: "describe", operationId: "channels.attach-reply" },
        {
          action: "invoke",
          operationId: "channels.attach-reply",
          parameters: {
            intent: "deliver_in_current_wechat_reply",
            source: { kind: "workspace", path: "reports/联合验收报告.pdf" },
          },
        },
      ]) {
        const forged = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
          tool: "host_morphz",
          invocation: forgedPrincipalRoute,
          arguments: { action: "operations", operations: opReq },
        });
        assert.equal(forged.ok, false, `forged principal ${opReq.action} must fail`);
        assert.ok(
          ["forbidden", "source_unverified"].includes(String(forged.code)),
          JSON.stringify(forged),
        );
      }

      // 9. 真实注册协作者（collab_*）经真实 Platform DB + Host + Unix IPC 调用：
      //    能正常 list work-tasks（证明 bindPlatformAgentScope 的 access 与 collaborator 共存正常），
      //    但 channels/routines/collaborators 的 list/describe/invoke 全部一致隐藏并拒绝！
      const createdCollab = await session.createCollaborator({
        name: "Joint Test Collab",
        kind: "agent",
        role: "developer",
        projectAccess: "selected",
        projectIds: [otherProjId],
        unfiledTaskAccess: "assigned",
        unfiledDocAccess: "linked",
      });
      const collabAccess = {
        principalId: createdCollab.collaborator.principalId,
        actantId: createdCollab.collaborator.actantId,
      };
      const collabRuntimePrincipal = runtime.principalId(collabAccess.principalId);
      const collabInputId = `in_joint_collab_${randomUUID().slice(0, 8)}`;
      const collabProjectId = spaces.dialogueId;
      await runtime.as(collabAccess, () =>
        runtime.enqueuePlatformInput({
          id: collabInputId,
          projectId: collabProjectId,
          conversationId: createdCollab.collaborator.conversationId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: "协作者在专属对话发起消息",
          author: collabAccess,
          targetActantId: "morphz-agent",
          status: "recorded",
          createdAt: new Date().toISOString(),
        }),
      );
      await waitFor(
        () => runtimeMock.receivedInputs.some((i) => i.inputId === collabInputId),
        5000,
        "joint collab input",
      );
      const collabIn = runtimeMock.receivedInputs.find(
        (i) => i.inputId === collabInputId,
      )!;
      const collabRoute = runtimeMock.registerJobAndInputSource({
        jobId: "job_joint_collab",
        toolCallId: "call_joint_collab",
        sessionId: collabIn.sessionId,
        contextId: collabIn.contextId,
        threadId: `thread_${collabInputId}`,
        principalId: collabRuntimePrincipal,
        inputEvent: collabIn.event,
      });
      // 9a: 协作者正常可发现工作事项操作
      const collabWorkList = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
        tool: "host_morphz",
        invocation: collabRoute,
        arguments: {
          action: "operations",
          operations: { action: "list", domain: "work-tasks", limit: 20 },
        },
      });
      assert.equal(
        collabWorkList.ok,
        true,
        `registered collaborator should list work-tasks: ${JSON.stringify(collabWorkList)}`,
      );
      assert.ok((collabWorkList.value as { total: number }).total > 0);
      // 9b: 协作者对 channels/routines/collaborators 全部 list=0 且 describe/invoke=forbidden
      for (const [domain, opId] of [
        ["channels", "channels.attach-reply"],
        ["routines", "routines.create"],
        ["collaborators", "collaborators.list"],
      ] as const) {
        const cList = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
          tool: "host_morphz",
          invocation: collabRoute,
          arguments: {
            action: "operations",
            operations: { action: "list", domain, limit: 20 },
          },
        });
        assert.equal(cList.ok, true, `${domain} list should succeed with 0 ops: ${JSON.stringify(cList)}`);
        assert.equal(
          (cList.value as { total: number }).total,
          0,
          `collaborator must not discover ${domain} operations`,
        );
        const cDesc = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
          tool: "host_morphz",
          invocation: collabRoute,
          arguments: {
            action: "operations",
            operations: { action: "describe", operationId: opId },
          },
        });
        assert.equal(cDesc.ok, false, `collaborator describe ${opId} must fail`);
        assert.equal(cDesc.code, "forbidden", JSON.stringify(cDesc));
        const cInv = await callLocalHostToolsIpc(manifest.endpoint, manifest.token, {
          tool: "host_morphz",
          invocation: collabRoute,
          arguments: {
            action: "operations",
            operations: {
              action: "invoke",
              operationId: opId,
              parameters: {},
            },
          },
        });
        assert.equal(cInv.ok, false, `collaborator invoke ${opId} must fail`);
        assert.equal(cInv.code, "forbidden", JSON.stringify(cInv));
      }
    } finally {
      await toolsListener.close().catch(() => {});
      await binding.channels.stop().catch(() => {});
      await binding.dispatcher.stop().catch(() => {});
      await domains.unbindRuntime(binding.authority).catch(() => {});
      await runtime.stop().catch(() => {});
      await domains.close().catch(() => {});
      store.close();
      await gateway.close().catch(() => {});
      await runtimeMock.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
