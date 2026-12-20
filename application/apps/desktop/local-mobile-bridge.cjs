const { randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { createServer: createNetServer } = require("node:net");
const { hostname: osHostname } = require("node:os");
const { join } = require("node:path");
const { discoverHostAddresses } = require("./local-edge-relay.cjs");
const { ensureLocalMobileTlsCertificate } = require("./local-mobile-tls.cjs");

const CONFIG_FILENAME = "local-mobile-bridge.json";
const PREFERRED_PORT_START = 48250;
const PREFERRED_PORT_END = 48270;
const PAIRING_TTL_SECONDS = 120;
const MAX_BAD_ATTEMPTS = 5;
const UPSTREAM_SOCKET_TIMEOUT_MS = 70_000;
const MAX_EXCHANGE_BODY_BYTES = 4096;

function readConfigJson(filePath) {
  if (!existsSync(filePath)) return null;
  const info = lstatSync(filePath, { throwIfNoEntry: false });
  if (
    !info ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 16 * 1024 ||
    (process.platform !== "win32" && ((info.mode & 0o077) || info.uid !== process.getuid()))
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const port =
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port >= 1 &&
      parsed.port <= 65535
        ? parsed.port
        : null;
    const preferredHost =
      typeof parsed.preferredHost === "string" && parsed.preferredHost.trim()
        ? parsed.preferredHost.trim()
        : null;
    return {
      version: 1,
      enabled: parsed.enabled === true,
      port,
      preferredHost,
    };
  } catch {
    return null;
  }
}

function writePrivateJson(filePath, value) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(temp, filePath);
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_EXCHANGE_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function canListenAnyInterface(port) {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.unref?.();
    probe.once("error", () => resolve(null));
    probe.listen(port, "0.0.0.0", () => {
      const addr = probe.address();
      const boundPort = addr && typeof addr !== "string" ? addr.port : null;
      probe.close(() => resolve(boundPort));
    });
  });
}

async function pickPort(preferredPort) {
  if (Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535) {
    const ok = await canListenAnyInterface(preferredPort);
    if (ok) return ok;
  }
  for (let p = PREFERRED_PORT_START; p <= PREFERRED_PORT_END; p++) {
    const ok = await canListenAnyInterface(p);
    if (ok) return ok;
  }
  return await canListenAnyInterface(0);
}

function formatBridgeServerUrl(host, port) {
  if (!host || !port) return null;
  const trimmed = String(host).trim();
  if (!trimmed) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return `https://${u.hostname}:${u.port || port}`;
    } catch {
      return null;
    }
  }
  return `https://${trimmed}:${port}`;
}

function buildPairingUri({ serverUrl, code, certFingerprint, serverName }) {
  const params = new URLSearchParams({
    v: "1",
    url: serverUrl,
    code,
    fp: certFingerprint,
    name: serverName || "Morphz Desktop",
  });
  return `morphz://pair-local?${params.toString()}`;
}

class LocalMobileBridgeManager {
  constructor(options) {
    this.directory = options.directory;
    this.configPath = join(this.directory, CONFIG_FILENAME);
    this.getLocalApiUrl = options.getLocalApiUrl;
    this.issueToken = options.issueToken;
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.serverName = options.serverName ?? (osHostname() || "Morphz Mac");
    this.discoverAddresses = options.discoverAddresses ?? discoverHostAddresses;
    this.preferredPortOverride =
      Number.isInteger(options.preferredPort) ? options.preferredPort : null;

    this.config = readConfigJson(this.configPath) ?? {
      version: 1,
      enabled: false, // Default OFF: preserves loopback-only security baseline.
      port: null,
      preferredHost: null,
    };

    this.server = null;
    this.listeningPort = null;
    this.tlsCert = null;
    this.lastError = null;
    this.hosts = [];
    this.tickets = new Map(); // codeHash/id -> single-use ticket
    this.badAttempts = 0;
    this._reconcilePromise = null;
    this._refreshHostCache();
  }

  _refreshHostCache() {
    this.hosts = this.discoverAddresses();
  }

  _selectedHost() {
    if (this.config.preferredHost) return this.config.preferredHost;
    return this.hosts.find((h) => h.recommended)?.address ?? this.hosts[0]?.address ?? null;
  }

  _saveConfig() {
    writePrivateJson(this.configPath, {
      version: 1,
      enabled: Boolean(this.config.enabled),
      port: this.listeningPort ?? this.config.port ?? null,
      preferredHost: this.config.preferredHost ?? null,
    });
  }

  _emit() {
    try {
      this.onStateChanged(this.getState());
    } catch {}
  }

  _pruneExpiredTickets() {
    const now = Date.now();
    for (const [id, ticket] of this.tickets.entries()) {
      if (ticket.expiresAtMs <= now || ticket.consumed) {
        this.tickets.delete(id);
      }
    }
  }

  getState() {
    const selectedHost = this._selectedHost();
    const running = Boolean(this.server && this.listeningPort);
    return {
      available: true,
      enabled: Boolean(this.config.enabled),
      running,
      listeningPort: this.listeningPort,
      preferredHost: this.config.preferredHost ?? null,
      selectedHost,
      serverUrl: running ? formatBridgeServerUrl(selectedHost, this.listeningPort) : null,
      serverName: this.serverName,
      certFingerprint: this.tlsCert?.certFingerprint ?? null,
      certNotAfter: this.tlsCert?.notAfter ?? null,
      hosts: this.hosts,
      error: this.lastError,
    };
  }

  async reconcile() {
    if (this._reconcilePromise) return this._reconcilePromise;
    this._reconcilePromise = (async () => {
      try {
        if (!this.config.enabled) {
          await this._stopServer();
          this.lastError = null;
          this._emit();
          return this.getState();
        }
        await this._ensureServer();
        this.lastError = null;
        this._emit();
        return this.getState();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : "启动手机局域网连接服务失败。";
        this._emit();
        throw err;
      } finally {
        this._reconcilePromise = null;
      }
    })();
    return this._reconcilePromise;
  }

  async setEnabled(enabled) {
    this.config.enabled = Boolean(enabled);
    if (!this.config.enabled) {
      this.tickets.clear();
    }
    this._saveConfig();
    return this.reconcile();
  }

  async setPreferredHost(hostValue) {
    const trimmed = typeof hostValue === "string" ? hostValue.trim() : "";
    this.config.preferredHost = trimmed || null;
    this._saveConfig();
    if (this.config.enabled && this.server) {
      // Regenerate certificate if the user selected a new LAN/Tailscale IPv4.
      const requiredIps = this._requiredCertIps();
      const covered = new Set(this.tlsCert?.sanIps ?? []);
      if (requiredIps.some((ip) => !covered.has(ip))) {
        await this._stopServer();
        await this._ensureServer();
      }
    }
    this._emit();
    return this.getState();
  }

  refreshHosts() {
    this._refreshHostCache();
    this._emit();
    return this.getState();
  }

  _requiredCertIps() {
    const ips = this.hosts.map((h) => h.address);
    const pref = this.config.preferredHost;
    if (pref && /^\d{1,3}(\.\d{1,3}){3}$/.test(pref)) {
      ips.push(pref);
    }
    return ips;
  }

  async ensureRunning() {
    if (!this.config.enabled) {
      this.config.enabled = true;
      this._saveConfig();
    }
    return this.reconcile();
  }

  async _ensureServer() {
    this._refreshHostCache();
    const cert = ensureLocalMobileTlsCertificate(this.directory, this._requiredCertIps());
    this.tlsCert = cert;
    if (this.server && this.listeningPort) return;

    const chosenPort = await pickPort(this.preferredPortOverride ?? this.config.port);
    if (!chosenPort) {
      throw new Error("无法为手机局域网连接分配监听端口。");
    }

    const server = https.createServer(
      { key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.2" },
      (req, res) => {
        void this._handleRequest(req, res);
      },
    );

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(chosenPort, "0.0.0.0", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    this.server = server;
    this.listeningPort = addr && typeof addr !== "string" ? addr.port : chosenPort;
    this.config.port = this.listeningPort;
    this._saveConfig();
  }

  async _stopServer() {
    const srv = this.server;
    this.server = null;
    this.listeningPort = null;
    if (!srv) return;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      setImmediate(() => srv.closeAllConnections?.());
    });
  }

  async shutdown() {
    this.tickets.clear();
    await this._stopServer();
  }

  /**
   * Creates a single-use short-lived pairing ticket tied to the EXACT issuing principal
   * (and optional collaborator). Never embeds any long-lived token inside the QR URI.
   */
  async createPairing({
    access,
    displayName = "我",
    collaboratorId = null,
    collaboratorName = null,
    serverUrlOverride = null,
    ttlSeconds = PAIRING_TTL_SECONDS,
  }) {
    if (!access?.principalId || !access?.actantId) {
      throw new Error("当前身份尚未就绪，无法生成配对二维码。");
    }
    const state = await this.ensureRunning();
    const serverUrl =
      (typeof serverUrlOverride === "string" && serverUrlOverride.trim()
        ? formatBridgeServerUrl(serverUrlOverride, state.listeningPort)
        : null) ?? state.serverUrl;
    if (!serverUrl) {
      throw new Error("未检测到可用的局域网或 Tailscale 地址，请先选择或填写本机 IP。");
    }
    this._pruneExpiredTickets();
    const code = randomBytes(24).toString("base64url");
    const boundedTtl = Math.max(30, Math.min(300, Math.floor(ttlSeconds)));
    const expiresAtMs = Date.now() + boundedTtl * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const ticketId = randomUUID();
    this.badAttempts = 0;
    this.tickets.set(ticketId, {
      id: ticketId,
      code,
      expiresAtMs,
      consumed: false,
      access: {
        principalId: access.principalId,
        actantId: access.actantId,
      },
      displayName,
      collaboratorId: collaboratorId || null,
      collaboratorName: collaboratorName || null,
    });
    const pairingUri = buildPairingUri({
      serverUrl,
      code,
      certFingerprint: this.tlsCert.certFingerprint,
      serverName: this.serverName,
    });
    return {
      pairingUri,
      code,
      serverUrl,
      serverName: this.serverName,
      certFingerprint: this.tlsCert.certFingerprint,
      expiresAt,
      ttlSeconds: boundedTtl,
      principalId: access.principalId,
      collaboratorId: collaboratorId || null,
    };
  }

  async _handleRequest(req, res) {
    try {
      // Strictly reject browser-origin requests (mobile native clients omit Origin / Sec-Fetch-Site).
      if (req.headers.origin || req.headers["sec-fetch-site"]) {
        sendJson(res, 403, { code: "forbidden", message: "手机局域网网关不接受浏览器来源请求。" });
        return;
      }
      const qIndex = (req.url || "/").indexOf("?");
      const pathname = qIndex === -1 ? (req.url || "/") : req.url.slice(0, qIndex);

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          bridge: "morphz-mobile-local",
          tls: true,
          serverName: this.serverName,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/mobile-pair/exchange") {
        await this._handlePairingExchange(req, res);
        return;
      }

      if (!pathname.startsWith("/api/")) {
        sendJson(res, 404, { code: "not_found", message: "接口不存在。" });
        return;
      }

      const authHeader = String(req.headers.authorization || "");
      if (!authHeader.startsWith("Bearer ") || authHeader.slice(7).trim().length < 16) {
        sendJson(res, 401, { code: "authentication_required", message: "请先扫码配对或提供有效令牌。" });
        return;
      }

      this._proxyToLocalApi(req, res);
    } catch (err) {
      sendJson(res, 500, {
        code: "internal",
        message: err instanceof Error ? err.message : "手机连接网关内部错误。",
      });
    }
  }

  async _handlePairingExchange(req, res) {
    this._pruneExpiredTickets();
    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      const code = err?.message === "payload_too_large" ? 413 : 400;
      sendJson(res, code, { code: "invalid", message: "配对请求格式无效。" });
      return;
    }
    const providedCode = typeof payload?.code === "string" ? payload.code.trim() : "";
    const deviceNameRaw = typeof payload?.deviceName === "string" ? payload.deviceName.trim() : "";
    const deviceName = (deviceNameRaw || "Morphz Mobile").slice(0, 60);

    if (!providedCode || providedCode.length < 16) {
      sendJson(res, 400, { code: "invalid", message: "配对码格式无效。" });
      return;
    }
    if (this.badAttempts >= MAX_BAD_ATTEMPTS) {
      this.tickets.clear();
      sendJson(res, 429, { code: "rate_limited", message: "错误次数过多，请在电脑端重新生成二维码。" });
      return;
    }

    let matched = null;
    for (const ticket of this.tickets.values()) {
      if (!ticket.consumed && constantTimeStringEqual(ticket.code, providedCode)) {
        matched = ticket;
        break;
      }
    }

    if (!matched) {
      this.badAttempts += 1;
      if (this.badAttempts >= MAX_BAD_ATTEMPTS) {
        this.tickets.clear();
      }
      sendJson(res, 401, { code: "invalid_pairing_code", message: "配对码无效、已使用或已过期。" });
      return;
    }

    // Atomically consume BEFORE issuing the durable Bearer token (single-use guarantee).
    matched.consumed = true;
    this.tickets.delete(matched.id);

    const tokenLabel = matched.collaboratorName
      ? `手机 · ${deviceName} (${matched.collaboratorName})`.slice(0, 80)
      : `手机 · ${deviceName}`.slice(0, 80);

    const issued = await this.issueToken({
      access: matched.access,
      collaboratorId: matched.collaboratorId,
      name: tokenLabel,
    });

    sendJson(res, 200, {
      token: issued.plaintext,
      tokenId: issued.token.id ?? issued.token.token_id,
      tokenPrefix: issued.token.tokenPrefix ?? issued.token.token_prefix,
      principalId: matched.collaboratorId
        ? (issued.collaboratorPrincipalId ?? matched.access.principalId)
        : matched.access.principalId,
      displayName: matched.collaboratorName ?? matched.displayName,
      serverName: this.serverName,
      authMode: "bearer",
      certFingerprint: this.tlsCert.certFingerprint,
    });
  }

  _proxyToLocalApi(req, res) {
    const upstreamBase = this.getLocalApiUrl?.();
    if (!upstreamBase) {
      sendJson(res, 503, { code: "unavailable", message: "桌面端本地服务尚未就绪。" });
      return;
    }
    let upstreamUrl;
    try {
      upstreamUrl = new URL(upstreamBase);
    } catch {
      sendJson(res, 502, { code: "unavailable", message: "桌面端本地服务地址无效。" });
      return;
    }

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "origin" ||
        lower === "sec-fetch-site" ||
        lower === "connection" ||
        lower === "keep-alive"
      ) {
        continue;
      }
      if (v !== undefined) forwardHeaders[lower] = v;
    }
    forwardHeaders.host = upstreamUrl.host;

    const isSse = (req.url || "").includes("/stream");
    const proxyReq = http.request(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || 80,
        path: req.url,
        method: req.method,
        headers: forwardHeaders,
        timeout: isSse ? 0 : UPSTREAM_SOCKET_TIMEOUT_MS,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        if (isSse) {
          res.flushHeaders?.();
        }
        proxyRes.pipe(res);
      },
    );

    const cleanup = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    };

    proxyReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { code: "unavailable", message: "无法连接桌面端本地服务。" });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.on("aborted", cleanup);
    res.on("close", () => {
      if (!res.writableFinished) cleanup();
    });

    req.pipe(proxyReq);
  }
}

module.exports = {
  LocalMobileBridgeManager,
  PAIRING_TTL_SECONDS,
  buildPairingUri,
  formatBridgeServerUrl,
};
