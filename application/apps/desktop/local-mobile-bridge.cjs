const {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} = require("node:crypto");
const { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { createServer: createNetServer } = require("node:net");
const { hostname: osHostname } = require("node:os");
const { join } = require("node:path");
const {
  discoverHostAddresses,
  matchAllowedEdgeRoute,
  ALLOWED_REQUEST_HEADERS,
} = require("./local-edge-relay.cjs");
const { ensureLocalMobileTlsCertificate } = require("./local-mobile-tls.cjs");

const CONFIG_FILENAME = "local-mobile-bridge.json";
const PREFERRED_PORT_START = 48250;
const PREFERRED_PORT_END = 48270;
const WEB_PORT_START = 48271;
const WEB_PORT_END = 48290;
const WEB_COOKIE_NAME = "morphz_local_web";
const WEB_COOKIE_KEY_FILENAME = "local-web-cookie.key";
const WEB_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 3600;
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
    const webPort =
      typeof parsed.webPort === "number" &&
      Number.isInteger(parsed.webPort) &&
      parsed.webPort >= 1 &&
      parsed.webPort <= 65535
        ? parsed.webPort
        : null;
    const preferredHost =
      typeof parsed.preferredHost === "string" && parsed.preferredHost.trim()
        ? parsed.preferredHost.trim()
        : null;
    return {
      version: 1,
      enabled: parsed.enabled === true,
      port,
      webEnabled: parsed.webEnabled === true,
      webPort,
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

function ensureWebCookieKey(directory) {
  const keyPath = join(directory, WEB_COOKIE_KEY_FILENAME);
  if (existsSync(keyPath)) {
    const info = lstatSync(keyPath, { throwIfNoEntry: false });
    if (
      info &&
      info.isFile() &&
      !info.isSymbolicLink() &&
      info.size === 32 &&
      (process.platform === "win32" || (!(info.mode & 0o077) && info.uid === process.getuid()))
    ) {
      const existing = readFileSync(keyPath);
      if (existing.length === 32) return existing;
    }
  }
  const key = randomBytes(32);
  const temp = `${keyPath}.${randomUUID()}.tmp`;
  writeFileSync(temp, key, { mode: 0o600, flag: "wx" });
  renameSync(temp, keyPath);
  return key;
}

function sealWebCookieToken(key, token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${Buffer.concat([iv, tag, ciphertext]).toString("base64url")}`;
}

function unsealWebCookieToken(key, raw) {
  if (typeof raw !== "string" || !raw.startsWith("v1.")) return null;
  try {
    const packed = Buffer.from(raw.slice(3), "base64url");
    if (packed.length < 29) return null;
    const iv = packed.subarray(0, 12);
    const tag = packed.subarray(12, 28);
    const ciphertext = packed.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return plain || null;
  } catch {
    return null;
  }
}

function parseCookieHeader(header, name) {
  if (typeof header !== "string" || !header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return part.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

function describeBrowserUserAgent(ua) {
  const text = typeof ua === "string" ? ua : "";
  if (/iPhone/i.test(text) && /Safari/i.test(text) && !/CriOS|EdgiOS|FxiOS/i.test(text)) {
    return "iPhone Safari";
  }
  if (/iPad/i.test(text) && /Safari/i.test(text) && !/CriOS|EdgiOS|FxiOS/i.test(text)) {
    return "iPad Safari";
  }
  if (/iPhone/i.test(text)) return "iPhone 浏览器";
  if (/iPad/i.test(text)) return "iPad 浏览器";
  if (/Android/i.test(text) && /EdgA/i.test(text)) return "Android Edge";
  if (/Android/i.test(text) && /Firefox/i.test(text)) return "Android Firefox";
  if (/Android/i.test(text) && /Chrome/i.test(text)) return "Android Chrome";
  if (/Edg\//i.test(text)) return "Edge";
  if (/Firefox\//i.test(text)) return "Firefox";
  if (/Chrome\//i.test(text)) return "Chrome";
  if (/Safari\//i.test(text)) return "Safari";
  return "手机浏览器";
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderPairingErrorHtml(message) {
  const safe = escapeHtml(message);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Morphz 扫码连接</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f7f9; color: #16181d; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
  .card { max-width: 380px; width: 100%; background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px 24px; box-shadow: 0 8px 24px rgba(0,0,0,0.06); text-align: center; }
  h1 { margin: 0 0 10px; font-size: 18px; font-weight: 600; }
  p { margin: 0; font-size: 14px; line-height: 1.6; color: #525866; }
</style>
</head>
<body>
  <div class="card">
    <h1>无法完成连接</h1>
    <p>${safe}</p>
  </div>
</body>
</html>`;
}

function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function appendSetCookie(existing, value) {
  if (!existing) return [value];
  return Array.isArray(existing) ? [...existing, value] : [String(existing), value];
}

function buildClearedWebCookie() {
  return `${WEB_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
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

async function pickPortInRange(preferredPort, rangeStart, rangeEnd) {
  if (Number.isInteger(preferredPort) && preferredPort >= 1 && preferredPort <= 65535) {
    const ok = await canListenAnyInterface(preferredPort);
    if (ok) return ok;
  }
  for (let p = rangeStart; p <= rangeEnd; p++) {
    const ok = await canListenAnyInterface(p);
    if (ok) return ok;
  }
  return await canListenAnyInterface(0);
}

function extractHostPart(host) {
  if (!host) return null;
  const trimmed = String(host).trim();
  if (!trimmed) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      return new URL(trimmed).hostname;
    } catch {
      return null;
    }
  }
  return trimmed;
}

function formatBridgeServerUrl(host, port) {
  if (!host || !port) return null;
  const hostname = extractHostPart(host);
  if (!hostname) return null;
  const formattedHost = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  if (/^https?:\/\//iu.test(String(host).trim())) {
    try {
      const u = new URL(String(host).trim());
      return `https://${formattedHost}:${u.port || port}`;
    } catch {
      return null;
    }
  }
  return `https://${formattedHost}:${port}`;
}

function formatWebServerUrl(host, port) {
  if (!host || !port) return null;
  const hostname = extractHostPart(host);
  if (!hostname) return null;
  const formattedHost = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  if (/^https?:\/\//iu.test(String(host).trim())) {
    try {
      const u = new URL(String(host).trim());
      return `http://${formattedHost}:${u.port || port}`;
    } catch {
      return null;
    }
  }
  return `http://${formattedHost}:${port}`;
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
    this.getLocalRuntimeUrl = options.getLocalRuntimeUrl ?? null;
    this.createEdgePairingCode = options.createEdgePairingCode ?? null;
    this.resolveBearerAccess = options.resolveBearerAccess ?? null;
    this.ensureLocalWebProxy = options.ensureLocalWebProxy ?? null;
    this.closeLocalWebProxy = options.closeLocalWebProxy ?? null;
    this.issueToken = options.issueToken;
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.onPaired = options.onPaired ?? (() => {});
    this.serverName = options.serverName ?? (osHostname() || "Morphz Mac");
    this.discoverAddresses = options.discoverAddresses ?? discoverHostAddresses;
    this.preferredPortOverride =
      Number.isInteger(options.preferredPort) ? options.preferredPort : null;
    this.preferredWebPortOverride =
      Number.isInteger(options.preferredWebPort) ? options.preferredWebPort : null;

    this.config = readConfigJson(this.configPath) ?? {
      version: 1,
      enabled: false, // Default OFF: preserves loopback-only security baseline.
      port: null,
      webEnabled: false, // Default OFF: LAN HTTP web access is strictly opt-in.
      webPort: null,
      preferredHost: null,
    };

    this.server = null;
    this.listeningPort = null;
    this.webServer = null;
    this.webListeningPort = null;
    this.webCookieKey = null;
    this.tlsCert = null;
    this.lastError = null;
    this.hosts = [];
    this.tickets = new Map(); // ticketId -> single-use ticket (kind: "native" | "web")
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
      webEnabled: Boolean(this.config.webEnabled),
      webPort: this.webListeningPort ?? this.config.webPort ?? null,
      preferredHost: this.config.preferredHost ?? null,
    });
  }

  _emit() {
    try {
      this.onStateChanged(this.getState());
    } catch {}
  }

  _emitPaired(payload) {
    try {
      this.onPaired(payload);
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

  _allowedWebHostnames() {
    const allowed = new Set(["127.0.0.1", "localhost"]);
    for (const host of this.hosts) {
      if (host?.address) allowed.add(String(host.address).toLowerCase());
    }
    const pref = extractHostPart(this.config.preferredHost);
    if (pref) allowed.add(pref.toLowerCase());
    return allowed;
  }

  _isAllowedWebHostHeader(hostHeader) {
    if (typeof hostHeader !== "string" || !this.webListeningPort) return false;
    const expectedPort = String(this.webListeningPort);
    const trimmed = hostHeader.trim().toLowerCase();
    const allowed = this._allowedWebHostnames();
    for (const hostname of allowed) {
      const formatted = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
      if (trimmed === `${formatted}:${expectedPort}`) return true;
    }
    return false;
  }

  getState() {
    const selectedHost = this._selectedHost();
    const running = Boolean(this.server && this.listeningPort);
    const webAvailable = typeof this.ensureLocalWebProxy === "function";
    const webRunning = Boolean(this.webServer && this.webListeningPort);
    return {
      available: true,
      enabled: Boolean(this.config.enabled),
      running,
      listeningPort: this.listeningPort,
      preferredHost: this.config.preferredHost ?? null,
      selectedHost,
      serverUrl: running ? formatBridgeServerUrl(selectedHost, this.listeningPort) : null,
      webAvailable,
      webEnabled: Boolean(this.config.webEnabled),
      webRunning,
      webListeningPort: this.webListeningPort,
      webUrl: webRunning ? formatWebServerUrl(selectedHost, this.webListeningPort) : null,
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
        if (this.config.enabled) {
          await this._ensureServer();
        } else {
          await this._stopServer();
        }
        if (this.config.webEnabled && typeof this.ensureLocalWebProxy === "function") {
          await this._ensureWebServer();
        } else {
          await this._stopWebServer();
        }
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
      for (const [id, ticket] of this.tickets.entries()) {
        if (ticket.kind === "native") this.tickets.delete(id);
      }
    }
    this._saveConfig();
    return this.reconcile();
  }

  async setWebEnabled(enabled) {
    const next = Boolean(enabled);
    if (next && typeof this.ensureLocalWebProxy !== "function") {
      throw new Error("当前桌面版本暂不支持局域网浏览器访问。");
    }
    this.config.webEnabled = next;
    if (!this.config.webEnabled) {
      for (const [id, ticket] of this.tickets.entries()) {
        if (ticket.kind === "web") this.tickets.delete(id);
      }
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

  async ensureWebRunning() {
    if (typeof this.ensureLocalWebProxy !== "function") {
      throw new Error("当前桌面版本暂不支持局域网浏览器访问。");
    }
    if (!this.config.webEnabled) {
      this.config.webEnabled = true;
      this._saveConfig();
    }
    return this.reconcile();
  }

  async _ensureServer() {
    this._refreshHostCache();
    const cert = ensureLocalMobileTlsCertificate(this.directory, this._requiredCertIps());
    this.tlsCert = cert;
    if (this.server && this.listeningPort) return;

    const chosenPort = await pickPortInRange(
      this.preferredPortOverride ?? this.config.port,
      PREFERRED_PORT_START,
      PREFERRED_PORT_END,
    );
    if (!chosenPort) {
      throw new Error("无法为手机局域网连接分配监听端口。");
    }

    const server = https.createServer(
      { key: cert.keyPem, cert: cert.certPem, minVersion: "TLSv1.2" },
      (req, res) => {
        void this._handleRequest(req, res);
      },
    );
    // Keep slow-loris protection active globally; SSE streams clear per-request socket timeouts below.
    server.requestTimeout = 60_000;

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

  async _ensureWebServer() {
    this._refreshHostCache();
    if (!this.webCookieKey) {
      this.webCookieKey = ensureWebCookieKey(this.directory);
    }
    await this.ensureLocalWebProxy();
    if (this.webServer && this.webListeningPort) return;

    const chosenPort = await pickPortInRange(
      this.preferredWebPortOverride ?? this.config.webPort,
      WEB_PORT_START,
      WEB_PORT_END,
    );
    if (!chosenPort) {
      throw new Error("无法为局域网浏览器访问分配监听端口。");
    }

    const server = http.createServer((req, res) => {
      void this._handleWebRequest(req, res);
    });
    // Keep slow-loris protection active globally; SSE streams clear per-request socket timeouts below.
    server.requestTimeout = 60_000;

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(chosenPort, "0.0.0.0", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    this.webServer = server;
    this.webListeningPort = addr && typeof addr !== "string" ? addr.port : chosenPort;
    this.config.webPort = this.webListeningPort;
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

  async _stopWebServer() {
    const srv = this.webServer;
    this.webServer = null;
    this.webListeningPort = null;
    if (srv) {
      await new Promise((resolve) => {
        srv.close(() => resolve());
        setImmediate(() => srv.closeAllConnections?.());
      });
    }
    if (typeof this.closeLocalWebProxy === "function") {
      await this.closeLocalWebProxy();
    }
  }

  async shutdown() {
    this.tickets.clear();
    await Promise.all([this._stopServer(), this._stopWebServer()]);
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
      kind: "native",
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

  /**
   * Creates a single-use short-lived LAN HTTP browser pairing URL tied to the EXACT
   * issuing principal (and optional collaborator). Never embeds any long-lived token.
   */
  async createWebPairing({
    access,
    displayName = "我",
    collaboratorId = null,
    collaboratorName = null,
    serverUrlOverride = null,
    ttlSeconds = PAIRING_TTL_SECONDS,
  }) {
    if (!access?.principalId || !access?.actantId) {
      throw new Error("当前身份尚未就绪，无法生成浏览器配对二维码。");
    }
    const state = await this.ensureWebRunning();
    const webUrl =
      (typeof serverUrlOverride === "string" && serverUrlOverride.trim()
        ? formatWebServerUrl(serverUrlOverride, state.webListeningPort)
        : null) ?? state.webUrl;
    if (!webUrl) {
      throw new Error("未检测到可用的局域网地址，请先选择或刷新本机 IP。");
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
      kind: "web",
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
    const pairingUrl = `${webUrl}/pair-web?code=${encodeURIComponent(code)}`;
    return {
      pairingUrl,
      code,
      webUrl,
      serverName: this.serverName,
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

      if (req.method === "POST" && pathname === "/api/mobile-edge/pairing-code") {
        await this._handleMobileEdgePairingCode(req, res);
        return;
      }

      if (pathname.startsWith("/api/mobile-edge/edge/")) {
        this._proxyToLocalRuntimeEdge(req, res, pathname);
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
      if (
        ticket.kind === "native" &&
        !ticket.consumed &&
        constantTimeStringEqual(ticket.code, providedCode)
      ) {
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

    const tokenId = issued.token.id ?? issued.token.token_id;
    this._emitPaired({
      kind: "native",
      tokenId,
      deviceName: tokenLabel,
      collaboratorName: matched.collaboratorName ?? null,
      pairedAt: new Date().toISOString(),
    });

    sendJson(res, 200, {
      token: issued.plaintext,
      tokenId,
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

  async _handleMobileEdgePairingCode(req, res) {
    const authHeader = String(req.headers.authorization || "");
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || token.length < 16) {
      sendJson(res, 401, { code: "authentication_required", message: "请先扫码配对或提供有效令牌。" });
      return;
    }
    if (typeof this.resolveBearerAccess !== "function") {
      sendJson(res, 503, { code: "unavailable", message: "桌面端身份校验暂不可用。" });
      return;
    }
    let resolved;
    try {
      resolved = await this.resolveBearerAccess(token);
    } catch {
      sendJson(res, 503, { code: "unavailable", message: "桌面端身份校验失败。" });
      return;
    }
    if (!resolved || !resolved.access?.principalId || !resolved.access?.actantId) {
      sendJson(res, 401, { code: "authentication_required", message: "API 令牌无效、已过期或已吊销。" });
      return;
    }
    if (resolved.collaborator) {
      sendJson(res, 403, { code: "forbidden", message: "外部协作者令牌不能注册主人执行节点。" });
      return;
    }
    if (typeof this.createEdgePairingCode !== "function") {
      sendJson(res, 503, { code: "unavailable", message: "桌面端本地执行节点服务尚未就绪。" });
      return;
    }
    let pairing;
    try {
      pairing = await this.createEdgePairingCode(resolved.access, 120);
    } catch (err) {
      sendJson(res, 503, {
        code: "unavailable",
        message: err instanceof Error ? err.message : "无法生成执行节点配对码。",
      });
      return;
    }
    if (!pairing || !pairing.code) {
      sendJson(res, 503, { code: "unavailable", message: "内置本地智能体尚未就绪，请稍后重试。" });
      return;
    }
    sendJson(res, 200, {
      code: pairing.code,
      expiresAt: pairing.expiresAt,
      edgeBasePath: "/api/mobile-edge",
      principalId: resolved.access.principalId,
    });
  }

  _proxyToLocalRuntimeEdge(req, res, pathname) {
    const rawUrl = req.url || pathname;
    const qIndex = rawUrl.indexOf("?");
    const search = qIndex === -1 ? "" : rawUrl.slice(qIndex);
    const rewrittenPathname = `/api/edge/${pathname.slice("/api/mobile-edge/edge/".length)}`;
    const rewrittenUrl = `${rewrittenPathname}${search}`;
    const matched = matchAllowedEdgeRoute(req.method, rewrittenUrl);
    if (!matched) {
      sendJson(res, 403, { code: "forbidden", message: "不允许访问该执行节点接口。" });
      return;
    }
    const upstreamBase = this.getLocalRuntimeUrl?.();
    if (!upstreamBase) {
      sendJson(res, 503, { code: "unavailable", message: "桌面端本地智能体尚未就绪。" });
      return;
    }
    let upstreamUrl;
    try {
      upstreamUrl = new URL(upstreamBase);
    } catch {
      sendJson(res, 502, { code: "unavailable", message: "桌面端本地智能体地址无效。" });
      return;
    }
    const allowedHeaders = new Set(ALLOWED_REQUEST_HEADERS);
    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (allowedHeaders.has(lower) && v !== undefined) {
        forwardHeaders[lower] = v;
      }
    }
    forwardHeaders.host = upstreamUrl.host;

    const isArtifactTransfer =
      matched.pathname.endsWith("/artifact/upload") ||
      matched.pathname.endsWith("/artifact/download");
    if (isArtifactTransfer) {
      req.setTimeout(0);
      res.setTimeout(0);
    }

    const proxyReq = http.request(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || 80,
        path: `${matched.pathname}${matched.search}`,
        method: req.method,
        headers: forwardHeaders,
        timeout: isArtifactTransfer ? 300_000 : UPSTREAM_SOCKET_TIMEOUT_MS,
      },
      (proxyRes) => {
        if (res.writableEnded || res.destroyed) {
          proxyRes.destroy();
          return;
        }
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    const cleanup = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    };

    proxyReq.on("timeout", () => {
      proxyReq.destroy(new Error("Upstream request timed out"));
    });

    proxyReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { code: "unavailable", message: "无法连接桌面端本地智能体。" });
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

    const reqPathname = (req.url || "/").split("?")[0];
    const isSse = reqPathname.endsWith("/stream");
    if (isSse) {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
    }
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
        if (res.writableEnded || res.destroyed) {
          proxyRes.destroy();
          return;
        }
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

    if (!isSse) {
      proxyReq.on("timeout", () => {
        proxyReq.destroy(new Error("Upstream request timed out"));
      });
    }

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

  async _handleWebRequest(req, res) {
    try {
      const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
      if (!this._isAllowedWebHostHeader(hostHeader)) {
        sendJson(res, 403, { code: "forbidden", message: "不接受这个局域网 Host 地址。" });
        return;
      }

      const rawUrl = req.url || "/";
      const qIndex = rawUrl.indexOf("?");
      const pathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      const search = qIndex === -1 ? "" : rawUrl.slice(qIndex);

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          bridge: "morphz-web-local",
          tls: false,
          serverName: this.serverName,
        });
        return;
      }

      if (pathname === "/pair-web") {
        await this._handleWebPairingRedirect(req, res, search);
        return;
      }

      const expectedOrigin = `http://${hostHeader}`;
      const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : "";
      const secFetchSite =
        typeof req.headers["sec-fetch-site"] === "string"
          ? req.headers["sec-fetch-site"]
          : "";
      const secFetchMode =
        typeof req.headers["sec-fetch-mode"] === "string"
          ? req.headers["sec-fetch-mode"]
          : "";
      const isApi = pathname.startsWith("/api/");
      const isSafeMethod = req.method === "GET" || req.method === "HEAD";

      if (originHeader && originHeader !== expectedOrigin) {
        sendJson(res, 403, { code: "forbidden", message: "不接受跨站来源请求。" });
        return;
      }
      if (secFetchSite === "cross-site") {
        const allowCrossSiteNav = !isApi && isSafeMethod && secFetchMode === "navigate";
        if (!allowCrossSiteNav) {
          sendJson(res, 403, { code: "forbidden", message: "不接受跨站请求。" });
          return;
        }
      }
      if (isApi && !isSafeMethod && originHeader !== expectedOrigin) {
        sendJson(res, 403, { code: "forbidden", message: "写操作必须携带同源 Origin 请求头。" });
        return;
      }

      await this._proxyToLocalWeb(req, res, {
        pathname,
        hasVerifiedOrigin: originHeader === expectedOrigin,
      });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          code: "internal",
          message: err instanceof Error ? err.message : "局域网浏览器网关内部错误。",
        });
      }
    }
  }

  async _handleWebPairingRedirect(req, res, search) {
    if (req.method !== "GET") {
      sendHtml(res, 405, renderPairingErrorHtml("请使用浏览器直接打开扫码链接。"), {
        Allow: "GET",
      });
      return;
    }

    const purpose = String(req.headers.purpose || "").toLowerCase();
    const secPurpose = String(req.headers["sec-purpose"] || "").toLowerCase();
    const xPurpose = String(req.headers["x-purpose"] || "").toLowerCase();
    if (
      purpose === "prefetch" ||
      secPurpose.includes("prefetch") ||
      xPurpose === "preview"
    ) {
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    this._pruneExpiredTickets();
    const params = new URLSearchParams(search);
    const providedCode = (params.get("code") || "").trim();
    if (!providedCode || providedCode.length < 16) {
      sendHtml(res, 401, renderPairingErrorHtml("配对链接无效，请在电脑端重新生成二维码。"));
      return;
    }

    if (this.badAttempts >= MAX_BAD_ATTEMPTS) {
      this.tickets.clear();
      sendHtml(
        res,
        429,
        renderPairingErrorHtml("错误次数过多，请在电脑端 Morphz 重新生成二维码。"),
      );
      return;
    }

    let matched = null;
    for (const ticket of this.tickets.values()) {
      if (
        ticket.kind === "web" &&
        !ticket.consumed &&
        constantTimeStringEqual(ticket.code, providedCode)
      ) {
        matched = ticket;
        break;
      }
    }

    if (!matched) {
      this.badAttempts += 1;
      if (this.badAttempts >= MAX_BAD_ATTEMPTS) {
        this.tickets.clear();
      }
      sendHtml(
        res,
        401,
        renderPairingErrorHtml("该二维码无效、已使用或已过期，请在电脑端 Morphz 重新生成。"),
      );
      return;
    }

    // Atomically consume BEFORE issuing the durable token (single-use guarantee).
    matched.consumed = true;
    this.tickets.delete(matched.id);

    const browserLabel = describeBrowserUserAgent(req.headers["user-agent"]);
    const tokenLabel = matched.collaboratorName
      ? `手机网页 · ${browserLabel} (${matched.collaboratorName})`.slice(0, 80)
      : `手机网页 · ${browserLabel}`.slice(0, 80);

    const issued = await this.issueToken({
      access: matched.access,
      collaboratorId: matched.collaboratorId,
      name: tokenLabel,
    });

    this._emitPaired({
      kind: "web",
      tokenId: issued.token.id ?? issued.token.token_id,
      deviceName: tokenLabel,
      collaboratorName: matched.collaboratorName ?? null,
      pairedAt: new Date().toISOString(),
    });

    if (!this.webCookieKey) {
      this.webCookieKey = ensureWebCookieKey(this.directory);
    }
    const sealed = sealWebCookieToken(this.webCookieKey, issued.plaintext);
    res.writeHead(302, {
      Location: "/",
      "Set-Cookie": `${WEB_COOKIE_NAME}=${sealed}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${WEB_COOKIE_MAX_AGE_SECONDS}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
  }

  async _proxyToLocalWeb(req, res, { pathname, hasVerifiedOrigin }) {
    if (typeof this.ensureLocalWebProxy !== "function") {
      sendJson(res, 503, { code: "unavailable", message: "桌面端 Web 服务暂不可用。" });
      return;
    }
    let upstream;
    try {
      upstream = await this.ensureLocalWebProxy();
    } catch {
      sendJson(res, 503, { code: "unavailable", message: "桌面端本地 Web 服务尚未就绪。" });
      return;
    }
    let upstreamUrl;
    try {
      upstreamUrl = new URL(upstream.url);
    } catch {
      sendJson(res, 502, { code: "unavailable", message: "桌面端本地 Web 服务地址无效。" });
      return;
    }

    const rawCookie = parseCookieHeader(req.headers.cookie, WEB_COOKIE_NAME);
    const unsealedToken =
      rawCookie && this.webCookieKey
        ? unsealWebCookieToken(this.webCookieKey, rawCookie)
        : null;

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "host" ||
        lower === "cookie" ||
        lower === "authorization" ||
        lower === "origin" ||
        lower.startsWith("sec-fetch-") ||
        lower === "x-morphz-local-web-proxy-token" ||
        lower === "x-morphz-local-web-token" ||
        lower === "connection" ||
        lower === "keep-alive"
      ) {
        continue;
      }
      if (v !== undefined) forwardHeaders[lower] = v;
    }
    forwardHeaders.host = upstreamUrl.host;
    forwardHeaders["x-morphz-local-web-proxy-token"] = upstream.proxyToken;
    if (unsealedToken) {
      forwardHeaders["x-morphz-local-web-token"] = unsealedToken;
    }
    if (hasVerifiedOrigin) {
      forwardHeaders.origin = upstreamUrl.origin;
    }

    const reqPathname = (req.url || "/").split("?")[0];
    const isSse = reqPathname.endsWith("/stream");
    if (isSse) {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
    }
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
        if (res.writableEnded || res.destroyed) {
          proxyRes.destroy();
          return;
        }
        const responseHeaders = { ...proxyRes.headers };
        const shouldClearCookie =
          (req.method === "POST" &&
            pathname === "/api/identity/logout" &&
            proxyRes.statusCode === 200) ||
          (proxyRes.statusCode === 401 && Boolean(rawCookie));
        if (shouldClearCookie) {
          responseHeaders["set-cookie"] = appendSetCookie(
            responseHeaders["set-cookie"],
            buildClearedWebCookie(),
          );
        }
        res.writeHead(proxyRes.statusCode || 502, responseHeaders);
        if (isSse) {
          res.flushHeaders?.();
        }
        proxyRes.pipe(res);
      },
    );

    const cleanup = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    };

    if (!isSse) {
      proxyReq.on("timeout", () => {
        proxyReq.destroy(new Error("Upstream request timed out"));
      });
    }

    proxyReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { code: "unavailable", message: "无法连接桌面端本地 Web 服务。" });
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
  WEB_COOKIE_NAME,
  buildPairingUri,
  formatBridgeServerUrl,
  formatWebServerUrl,
};
