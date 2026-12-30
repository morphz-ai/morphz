import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ApplicationUnavailable } from "../../core/src/application-api.js";
import type {
  ChannelAccountStatus,
  ChannelCatalogEntry,
  ChannelKind,
  ChannelLoginMode,
  ChannelOutboundMode,
} from "../../core/src/channels.js";

export type ChannelGatewayEndpoint =
  | { transport: "unix"; socketPath: string; token: string }
  | { transport: "tcp"; url: string; token: string };

export type GatewayLoginStatePayload =
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "starting";
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "qr_ready";
      qr_url: string;
      page_url?: string;
      expires_in_secs: number;
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "scanned";
      hint?: string;
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "verify_code_required";
      retry: boolean;
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "confirmed";
      external_account_id: string;
      display_name?: string;
      owner_peer_id?: string;
      credential_file: string;
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "expired" | "cancelled";
    }
  | {
      login_id: string;
      channel: ChannelKind;
      mode: ChannelLoginMode;
      status: "failed";
      message: string;
    };

// MorphLink serializes MessageAttachment directly into the inbound SSE event.
// A staged attachment, when supplied, is strictly local to the gateway host.
export type GatewayInboundAttachment =
  | { name: string; media_type: string; data_base64: string }
  | { filename: string; mime?: string; size_bytes?: number; path: string };

export type GatewaySseEvent =
  | ({ type: "login_update" } & GatewayLoginStatePayload)
  | {
      type: "account_status";
      channel: ChannelKind;
      external_account_id: string;
      status: Exclude<ChannelAccountStatus, "paused">;
      last_error?: string;
    }
  | {
      type: "inbound_message";
      channel: ChannelKind;
      external_account_id: string;
      external_message_id?: string;
      chat_kind: "dm" | "group";
      peer_id: string;
      peer_name?: string;
      channel_principal: string;
      quoted_preview?: string;
      text: string;
      attachments: GatewayInboundAttachment[];
      can_stream: boolean;
      reply_turn_id: string;
    }
  | {
      type: "delivery_receipt";
      delivery_id: string;
      channel: ChannelKind;
      external_account_id: string;
      status: "delivered" | "quarantined" | "retryable_failed";
      reason_class?: string;
      attempt?: number;
    };

export type GatewayOutboundRequest = {
  attempt?: number;
  delivery_id: string;
  channel: ChannelKind;
  external_account_id: string;
  peer_id: string;
  chat_kind: "dm" | "group";
  mode: ChannelOutboundMode;
  text?: string;
  thread_key?: string;
  typing_active?: boolean;
  reply_to_message_id?: string;
  keep_reply_context?: boolean;
  attachments?: string[];
};

export type GatewayAccountSummary = {
  channel: ChannelKind;
  external_account_id: string;
  credential_file?: string;
  status: Exclude<ChannelAccountStatus, "paused">;
  running: boolean;
  last_error?: string;
};

export class GatewayHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveMorphlinkBinary(options: {
  binaryPath?: string;
  resourcesPath?: string;
  binaryCandidates?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
} = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const binName = platform === "win32" ? "morphlink.exe" : "morphlink";
  const envBinary = env.MORPHZ_MORPHLINK_BINARY?.trim();
  if (envBinary && isAbsolute(envBinary) && isExecutableFile(envBinary)) {
    return envBinary;
  }
  if (options.binaryPath && isAbsolute(options.binaryPath) && isExecutableFile(options.binaryPath)) {
    return options.binaryPath;
  }
  const candidates: string[] = [];
  if (options.resourcesPath) {
    candidates.push(join(options.resourcesPath, "bin", binName));
  }
  if (platform !== "win32") {
    candidates.push("/usr/local/bin/morphlink");
  }
  if (options.binaryCandidates) {
    candidates.push(...options.binaryCandidates);
  }
  const cwd = process.cwd();
  candidates.push(
    resolve(cwd, "../morphlink/target/release", binName),
    resolve(cwd, "../morphlink/target/debug", binName),
    resolve(cwd, "../../morphlink/target/release", binName),
    resolve(cwd, "../../morphlink/target/debug", binName),
    join(options.homeDir ?? homedir(), ".local", "bin", binName),
  );
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Keeps Unix domain socket paths safely below macOS's 104-byte `SUN_LEN` cap. */
export function selectGatewaySocketPath(dataDir: string): string {
  const preferred = join(dataDir, "gateway.sock");
  if (Buffer.byteLength(preferred, "utf8") <= 96) {
    return preferred;
  }
  const digest = createHash("sha256").update(dataDir).digest("hex").slice(0, 12);
  const shortDir = join("/tmp", `ml-${digest}`);
  mkdirSync(shortDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(shortDir, 0o700);
  } catch {
    // Best-effort permission tightening when directory already exists.
  }
  return join(shortDir, "g.sock");
}

function buildSafeGatewayEnv(
  dataDir: string,
  token: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {
    MORPHLINK_HOME: dataDir,
    MORPHLINK_GATEWAY_TOKEN: token,
  };
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SystemRoot",
    "USERPROFILE",
  ]) {
    if (baseEnv[key] !== undefined) safe[key] = baseEnv[key];
  }
  return safe;
}

export type ChannelGatewaySupervisorOptions = {
  dataDir: string;
  binaryPath?: string;
  resourcesPath?: string;
  binaryCandidates?: readonly string[];
  preferTcp?: boolean;
  externalEndpoint?: ChannelGatewayEndpoint;
  shouldStayRunning?: () => boolean;
  onReady?: () => void;
  onDisconnect?: (reason: string) => void;
};

export class ChannelGatewaySupervisor {
  readonly dataDir: string;
  private endpoint: ChannelGatewayEndpoint | null = null;
  private child: ChildProcess | null = null;
  private ownedSocketPath: string | null = null;
  private starting: Promise<ChannelGatewayEndpoint> | null = null;
  private stopped = false;
  private intentionallyStopping = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private crashCount = 0;
  private stderrTail = "";

  constructor(private readonly options: ChannelGatewaySupervisorOptions) {
    this.dataDir = resolve(options.dataDir);
  }

  availability(): { available: true } | { available: false; reason: string } {
    if (this.options.externalEndpoint) return { available: true };
    const bin = resolveMorphlinkBinary({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      binaryCandidates: this.options.binaryCandidates,
    });
    if (!bin) return { available: false, reason: "binary_not_found" };
    return { available: true };
  }

  isRunning(): boolean {
    return this.endpoint !== null;
  }

  getEndpoint(): ChannelGatewayEndpoint | null {
    return this.endpoint;
  }

  async ensureRunning(): Promise<ChannelGatewayEndpoint> {
    this.stopped = false;
    this.intentionallyStopping = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.endpoint) return this.endpoint;
    if (this.options.externalEndpoint) {
      this.endpoint = this.options.externalEndpoint;
      return this.endpoint;
    }
    if (this.starting) return this.starting;
    this.starting = this.spawnGatewayProcess()
      .then((endpoint) => {
        this.endpoint = endpoint;
        this.crashCount = 0;
        return endpoint;
      })
      .finally(() => {
        this.starting = null;
      });
    return this.starting;
  }

  private async spawnGatewayProcess(): Promise<ChannelGatewayEndpoint> {
    const binary = resolveMorphlinkBinary({
      binaryPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      binaryCandidates: this.options.binaryCandidates,
    });
    if (!binary) {
      throw new ApplicationUnavailable(
        "未找到 morphlink 网关程序，请先安装或配置 MORPHZ_MORPHLINK_BINARY。",
      );
    }
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dataDir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX permissions.
    }

    const token = randomBytes(32).toString("hex");
    const useTcp =
      this.options.preferTcp === true || process.platform === "win32";
    const socketPath = useTcp ? null : selectGatewaySocketPath(this.dataDir);
    if (socketPath && existsSync(socketPath)) {
      try {
        unlinkSync(socketPath);
      } catch {
        // Best-effort stale socket removal.
      }
    }

    const args = ["gateway", "--data-dir", this.dataDir];
    if (socketPath) {
      args.push("--socket", socketPath);
    } else {
      args.push("--bind", "127.0.0.1:0");
    }

    const child = spawn(binary, args, {
      env: buildSafeGatewayEnv(this.dataDir, token),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.ownedSocketPath = socketPath;
    this.stderrTail = "";

    const endpoint = await new Promise<ChannelGatewayEndpoint>(
      (resolveReady, rejectReady) => {
        let settled = false;
        let stdoutBuf = "";
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore cleanup failure.
          }
          rejectReady(
            new ApplicationUnavailable(
              `morphlink gateway 启动超时${this.stderrTail ? `：${this.stderrTail}` : ""}`,
            ),
          );
        }, 10_000);
        timeout.unref?.();

        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          rejectReady(
            err instanceof Error
              ? err
              : new ApplicationUnavailable("morphlink gateway 启动失败。"),
          );
        };

        let stderrLineBuf = "";
        const errorLogPath = join(this.dataDir, "gateway-errors.log");
        const MAX_ERROR_LOG_BYTES = 512 * 1024;
        child.stderr?.on("data", (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          this.stderrTail = (this.stderrTail + text).slice(-4096);
          stderrLineBuf += text;
          const lines = stderrLineBuf.split("\n");
          stderrLineBuf = lines.pop() ?? "";
          const interesting = lines
            .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim())
            .filter((line) => /\b(WARN|ERROR)\b/.test(line));
          if (interesting.length > 0) {
            try {
              const payload = interesting.join("\n") + "\n";
              const existingSize = existsSync(errorLogPath)
                ? statSync(errorLogPath).size
                : 0;
              if (existingSize > MAX_ERROR_LOG_BYTES) {
                const kept = readFileSync(errorLogPath, "utf8").slice(-256 * 1024);
                writeFileSync(errorLogPath, kept + payload, { mode: 0o600 });
              } else {
                appendFileSync(errorLogPath, payload, { mode: 0o600 });
              }
            } catch {
              // Diagnostic logging must never disrupt gateway supervision.
            }
          }
        });

        child.stdout?.on("data", (chunk: Buffer) => {
          stdoutBuf += chunk.toString("utf8");
          let newline = stdoutBuf.indexOf("\n");
          while (newline !== -1) {
            const line = stdoutBuf.slice(0, newline).trim();
            stdoutBuf = stdoutBuf.slice(newline + 1);
            if (line) {
              try {
                const parsed = JSON.parse(line) as {
                  ready?: boolean;
                  transport?: string;
                  url?: string;
                  socket?: string;
                };
                if (parsed.ready) {
                  settled = true;
                  clearTimeout(timeout);
                  if (parsed.transport === "tcp" && parsed.url) {
                    resolveReady({
                      transport: "tcp",
                      url: parsed.url,
                      token,
                    });
                    return;
                  }
                  if (parsed.transport === "unix" && (parsed.socket || socketPath)) {
                    resolveReady({
                      transport: "unix",
                      socketPath: parsed.socket ?? socketPath!,
                      token,
                    });
                    return;
                  }
                }
              } catch {
                // Ignore non-JSON log lines on stdout.
              }
            }
            newline = stdoutBuf.indexOf("\n");
          }
        });

        child.once("error", (err) => {
          fail(
            new ApplicationUnavailable(
              `无法拉起 morphlink gateway：${err.message}`,
            ),
          );
        });

        child.once("exit", (code, signal) => {
          if (!settled) {
            fail(
              new ApplicationUnavailable(
                `morphlink gateway 提前退出 (${signal ?? code ?? "unknown"})${this.stderrTail ? `：${this.stderrTail}` : ""}`,
              ),
            );
          }
        });
      },
    );

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.endpoint = null;
      if (this.ownedSocketPath && existsSync(this.ownedSocketPath)) {
        try {
          unlinkSync(this.ownedSocketPath);
        } catch {
          // Best-effort socket cleanup.
        }
      }
      this.ownedSocketPath = null;
      if (this.stopped || this.intentionallyStopping) return;
      const reason = `exit:${signal ?? code ?? "unknown"}`;
      this.options.onDisconnect?.(reason);
      if (this.options.shouldStayRunning?.()) {
        this.scheduleRestart();
      }
    });

    return endpoint;
  }

  private scheduleRestart() {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.crashCount, 5));
    this.crashCount += 1;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopped || !this.options.shouldStayRunning?.()) return;
      try {
        await this.ensureRunning();
        this.options.onReady?.();
      } catch {
        if (!this.stopped && this.options.shouldStayRunning?.()) {
          this.scheduleRestart();
        }
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.intentionallyStopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const child = this.child;
    const sock = this.ownedSocketPath;
    this.child = null;
    this.endpoint = null;
    this.ownedSocketPath = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          resolveExit();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
          finish();
        }, 3000);
        killTimer.unref?.();
        child.once("exit", finish);
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
        }
      });
    }
    if (sock && existsSync(sock)) {
      try {
        unlinkSync(sock);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    payload?: unknown,
  ): Promise<T> {
    const endpoint = await this.ensureRunning();
    const bodyBuf =
      payload === undefined
        ? null
        : Buffer.from(JSON.stringify(payload), "utf8");

    const reqOptions: http.RequestOptions =
      endpoint.transport === "unix"
        ? {
            socketPath: endpoint.socketPath,
            path,
            method,
            headers: {
              Authorization: `Bearer ${endpoint.token}`,
              ...(bodyBuf
                ? {
                    "Content-Type": "application/json; charset=utf-8",
                    "Content-Length": String(bodyBuf.byteLength),
                  }
                : { "Content-Length": "0" }),
            },
          }
        : (() => {
            const url = new URL(path, endpoint.url);
            return {
              protocol: url.protocol,
              hostname: url.hostname,
              port: url.port,
              path: url.pathname + url.search,
              method,
              headers: {
                Authorization: `Bearer ${endpoint.token}`,
                ...(bodyBuf
                  ? {
                      "Content-Type": "application/json; charset=utf-8",
                      "Content-Length": String(bodyBuf.byteLength),
                    }
                  : { "Content-Length": "0" }),
              },
            };
          })();

    return new Promise<T>((resolveReq, rejectReq) => {
      const req = http.request(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        res.on("error", rejectReq);
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown> = {};
          if (rawText.trim()) {
            try {
              parsed = JSON.parse(rawText) as Record<string, unknown>;
            } catch {
              rejectReq(
                new GatewayHttpError(
                  res.statusCode ?? 502,
                  `morphlink gateway 返回非 JSON 响应 (${res.statusCode ?? 502})`,
                ),
              );
              return;
            }
          }
          const status = res.statusCode ?? 500;
          if (status < 200 || status >= 300) {
            const msg =
              typeof parsed.error === "string"
                ? parsed.error
                : `morphlink gateway HTTP ${status}`;
            rejectReq(new GatewayHttpError(status, msg));
            return;
          }
          resolveReq(parsed as T);
        });
      });
      req.setTimeout(15_000, () => {
        req.destroy(new Error("morphlink gateway request timeout"));
      });
      req.on("error", (err) => rejectReq(err));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  async health(): Promise<{
    ok: boolean;
    version: string;
    supported_channels: string[];
    active_accounts: number;
  }> {
    return this.requestJson("GET", "/v1/health");
  }

  async listSupportedChannels(): Promise<ChannelCatalogEntry[]> {
    const res = await this.requestJson<{ channels: ChannelCatalogEntry[] }>(
      "GET",
      "/v1/channels",
    );
    return res.channels;
  }

  async startLogin(request: {
    channel: ChannelKind;
    mode: ChannelLoginMode;
    credentials?: Record<string, string | undefined>;
  }): Promise<GatewayLoginStatePayload> {
    return this.requestJson("POST", "/v1/logins", request);
  }

  async getLogin(loginId: string): Promise<GatewayLoginStatePayload> {
    return this.requestJson(
      "GET",
      `/v1/logins/${encodeURIComponent(loginId)}`,
    );
  }

  async submitVerifyCode(
    loginId: string,
    code: string,
  ): Promise<GatewayLoginStatePayload> {
    return this.requestJson(
      "POST",
      `/v1/logins/${encodeURIComponent(loginId)}/verify-code`,
      { code },
    );
  }

  async cancelLogin(loginId: string): Promise<GatewayLoginStatePayload> {
    return this.requestJson(
      "DELETE",
      `/v1/logins/${encodeURIComponent(loginId)}`,
    );
  }

  async listGatewayAccounts(): Promise<GatewayAccountSummary[]> {
    const res = await this.requestJson<{ accounts: GatewayAccountSummary[] }>(
      "GET",
      "/v1/accounts",
    );
    return res.accounts;
  }

  async startAccount(
    channel: ChannelKind,
    externalAccountId: string,
  ): Promise<{ started: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/accounts/${encodeURIComponent(channel)}/${encodeURIComponent(externalAccountId)}/start`,
      {},
    );
  }

  async stopAccount(
    channel: ChannelKind,
    externalAccountId: string,
  ): Promise<{ stopped: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/accounts/${encodeURIComponent(channel)}/${encodeURIComponent(externalAccountId)}/stop`,
      {},
    );
  }

  async deleteAccount(
    channel: ChannelKind,
    externalAccountId: string,
  ): Promise<{ deleted: boolean }> {
    return this.requestJson(
      "DELETE",
      `/v1/accounts/${encodeURIComponent(channel)}/${encodeURIComponent(externalAccountId)}`,
    );
  }

  async deliverOutbound(
    request: GatewayOutboundRequest,
  ): Promise<{ accepted: boolean; delivery_id: string }> {
    const result = await this.requestJson<{ accepted: boolean; delivery_id: string }>(
      "POST", "/v1/outbound/deliveries", request,
    );
    if (result?.accepted !== true || result.delivery_id !== request.delivery_id)
      throw new Error("消息网关未确认对应的投递请求。");
    return result;
  }

  /** Subscribes to `/v1/events` SSE with `Last-Event-ID` replay support. */
  async subscribeEvents(options: {
    lastEventId?: string | null;
    onEvent: (eventId: string | null, event: GatewaySseEvent) => void | Promise<void>;
    onDisconnect?: (error?: unknown) => void;
  }): Promise<() => void> {
    const endpoint = await this.ensureRunning();
    let closed = false;
    let activeReq: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;
    let queue = Promise.resolve();
    let disconnected = false;
    const disconnect = (error?: unknown) => {
      if (closed || disconnected) return;
      disconnected = true;
      // Drain frames already received before handing the cursor to reconnect.
      // Explicit disposal (e.g. logout) still cancels queued work.
      void queue.then(() => {
        if (!closed) options.onDisconnect?.(error);
      });
    };

    const path = options.lastEventId
      ? `/v1/events?last_event_id=${encodeURIComponent(options.lastEventId)}`
      : "/v1/events";

    const reqOptions: http.RequestOptions =
      endpoint.transport === "unix"
        ? {
            socketPath: endpoint.socketPath,
            path,
            method: "GET",
            headers: {
              Authorization: `Bearer ${endpoint.token}`,
              Accept: "text/event-stream",
              ...(options.lastEventId
                ? { "Last-Event-ID": options.lastEventId }
                : {}),
            },
          }
        : (() => {
            const url = new URL(path, endpoint.url);
            return {
              protocol: url.protocol,
              hostname: url.hostname,
              port: url.port,
              path: url.pathname + url.search,
              method: "GET",
              headers: {
                Authorization: `Bearer ${endpoint.token}`,
                Accept: "text/event-stream",
                ...(options.lastEventId
                  ? { "Last-Event-ID": options.lastEventId }
                  : {}),
              },
            };
          })();

    await new Promise<void>((resolveOpen, rejectOpen) => {
      let opened = false;
      const req = http.request(reqOptions, (res) => {
        activeRes = res;
        const status = res.statusCode ?? 500;
        if (status !== 200) {
          res.resume();
          const err = new GatewayHttpError(
            status,
            `morphlink SSE 握手失败 (HTTP ${status})`,
          );
          if (!opened) {
            opened = true;
            rejectOpen(err);
          }
          return;
        }
        if (!opened) {
          opened = true;
          resolveOpen();
        }
        res.setEncoding("utf8");
        let buffer = "";
        const flushFrames = () => {
          buffer = buffer.replace(/\r\n/g, "\n");
          let split = buffer.indexOf("\n\n");
          while (split !== -1) {
            const rawFrame = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            let eventId: string | null = null;
            const dataLines: string[] = [];
            for (const line of rawFrame.split("\n")) {
              if (!line || line.startsWith(":")) continue;
              if (line.startsWith("id:")) {
                eventId = line.slice(3).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length > 0) {
              try {
                const parsed = JSON.parse(
                  dataLines.join("\n"),
                ) as GatewaySseEvent;
                const capturedId = eventId;
                queue = queue
                  .then(() => {
                    if (!closed) return options.onEvent(capturedId, parsed);
                  })
                  .catch(() => {
                    // Errors in event handlers are reported by caller.
                  });
              } catch {
                // Ignore malformed JSON frames cleanly.
              }
            }
            split = buffer.indexOf("\n\n");
          }
        };
        res.on("data", (chunk: string) => {
          if (closed) return;
          buffer += chunk;
          flushFrames();
        });
        res.on("end", () => disconnect());
        res.on("error", disconnect);
      });
      activeReq = req;
      req.on("error", (err) => {
        if (!opened) {
          opened = true;
          rejectOpen(err);
          return;
        }
        disconnect(err);
      });
      req.end();
    });

    return () => {
      if (closed) return;
      closed = true;
      try {
        activeRes?.destroy();
      } catch {
        // Ignore.
      }
      try {
        activeReq?.destroy();
      } catch {
        // Ignore.
      }
    };
  }
}

export function extractBinaryDirFromModuleUrl(metaUrl: string): string {
  return dirname(metaUrl);
}
