const { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } = require("node:fs");
const http = require("node:http");
const { createServer } = require("node:net");
const { networkInterfaces } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");

const CONFIG_FILENAME = "local-edge-relay.json";
const PREFERRED_PORT_START = 48220;
const PREFERRED_PORT_END = 48240;
const SEGMENT_RE = /^[a-zA-Z0-9._-]{1,200}$/;
const UPSTREAM_SOCKET_TIMEOUT_MS = 70_000;

const ALLOWED_REQUEST_HEADERS = [
  "authorization",
  "x-morphz-claim-token",
  "content-type",
  "content-length",
  "content-range",
  "range",
  "accept",
  "user-agent",
  "x-morphz-edge-release-target",
  "x-morphz-artifact-offset",
  "x-morphz-artifact-total-size",
  "x-morphz-content-digest",
  "transfer-encoding",
];

function matchAllowedEdgeRoute(method, rawUrl) {
  if (typeof method !== "string" || typeof rawUrl !== "string") return null;
  const upperMethod = method.toUpperCase();
  if (!["GET", "POST", "PUT"].includes(upperMethod)) return null;

  const qIndex = rawUrl.indexOf("?");
  const rawPath = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const rawSearch = qIndex === -1 ? "" : rawUrl.slice(qIndex);

  if (
    !rawPath.startsWith("/") ||
    rawPath.includes("//") ||
    rawPath.includes("..") ||
    /%2f|%2e/iu.test(rawPath) ||
    /[\x00-\x1f\x7f]/u.test(rawUrl)
  ) {
    return null;
  }

  const segments = rawPath.slice(1).split("/");
  if (segments.some((seg) => !seg || !SEGMENT_RE.test(seg))) {
    return null;
  }
  if (segments[0] !== "api" || segments[1] !== "edge") {
    return null;
  }

  // POST /api/edge/pair
  if (segments.length === 3 && segments[2] === "pair" && upperMethod === "POST") {
    return { pathname: rawPath, search: rawSearch };
  }

  if (segments[2] !== "nodes" || segments.length < 5) {
    return null;
  }

  const action = segments[4];
  if (
    segments.length === 5 &&
    upperMethod === "POST" &&
    ["challenge", "connect", "rotate-key", "heartbeat"].includes(action)
  ) {
    return { pathname: rawPath, search: rawSearch };
  }

  if (segments.length === 5 && action === "computer" && ["GET","POST"].includes(upperMethod)) {
    return { pathname: rawPath, search: rawSearch };
  }

  if (segments[4] !== "jobs") {
    return null;
  }

  // POST /api/edge/nodes/:nodeId/jobs/claim
  if (segments.length === 6 && segments[5] === "claim" && upperMethod === "POST") {
    return { pathname: rawPath, search: rawSearch };
  }

  // /api/edge/nodes/:nodeId/jobs/:jobId/...
  if (segments.length === 7 && upperMethod === "POST") {
    if (["heartbeat", "output", "finish", "escalate-approval"].includes(segments[6])) {
      return { pathname: rawPath, search: rawSearch };
    }
    return null;
  }

  if (segments.length === 8 && segments[6] === "secrets" && segments[7] === "materialize" && upperMethod === "POST") {
    return { pathname: rawPath, search: rawSearch };
  }

  if (segments.length === 8 && segments[6] === "background" && segments[7] === "reserve" && upperMethod === "POST") {
    return { pathname: rawPath, search: rawSearch };
  }

  if (
    segments.length === 9 &&
    segments[6] === "background" &&
    ["heartbeat", "finish", "cancel"].includes(segments[8]) &&
    upperMethod === "POST"
  ) {
    return { pathname: rawPath, search: rawSearch };
  }

  if (segments.length === 8 && segments[6] === "artifact") {
    if (segments[7] === "download" && upperMethod === "GET") {
      return { pathname: rawPath, search: rawSearch };
    }
    if (segments[7] === "upload" && (upperMethod === "GET" || upperMethod === "PUT")) {
      return { pathname: rawPath, search: rawSearch };
    }
  }

  return null;
}

function classifyIpv4(address, interfaceName) {
  if (typeof address !== "string") return null;
  const parts = address.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  const [a, b] = parts;
  // Loopback 127.0.0.0/8 & link-local 169.254.0.0/16 & unspecified 0.0.0.0/8
  if (a === 127 || a === 0 || (a === 169 && b === 254)) {
    return null;
  }
  // Tailscale CGNAT range 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) {
    return "tailscale";
  }
  // Private RFC1918
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return "lan";
  }
  if (/^(utun|wg|tun|tap|ppp)/iu.test(interfaceName)) {
    return "vpn";
  }
  return "other";
}

function hostKindLabel(kind, interfaceName) {
  switch (kind) {
    case "lan":
      return `局域网 · ${interfaceName}`;
    case "tailscale":
      return `Tailscale · ${interfaceName}`;
    case "vpn":
      return `VPN · ${interfaceName}`;
    default:
      return `网络 · ${interfaceName}`;
  }
}

function isPrimaryLanInterface(name) {
  return /^(en0|en1|eth0|eth1|wlan0|wlan1|wi-?fi|ethernet)$/iu.test(name);
}

function discoverHostAddresses(interfaces = networkInterfaces()) {
  const seen = new Set();
  const candidates = [];
  for (const [interfaceName, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === "IPv4" || entry.family === 4;
      if (!isV4 || typeof entry.address !== "string") continue;
      const address = entry.address.trim();
      if (!address || seen.has(address)) continue;
      const kind = classifyIpv4(address, interfaceName);
      if (!kind) continue;
      seen.add(address);
      const rank =
        kind === "lan"
          ? isPrimaryLanInterface(interfaceName)
            ? 0
            : 1
          : kind === "tailscale"
            ? 2
            : kind === "vpn"
              ? 3
              : 4;
      candidates.push({
        address,
        interfaceName,
        kind,
        label: hostKindLabel(kind, interfaceName),
        recommended: false,
        _rank: rank,
      });
    }
  }
  candidates.sort(
    (a, b) =>
      a._rank - b._rank ||
      a.interfaceName.localeCompare(b.interfaceName) ||
      a.address.localeCompare(b.address),
  );
  return candidates.map(({ _rank: _unused, ...item }, index) => ({
    ...item,
    recommended: index === 0,
  }));
}

function buildLocalEdgeServerUrl(hostInput, port) {
  if (typeof hostInput !== "string") {
    throw new Error("接入地址不能为空。");
  }
  const trimmed = hostInput.trim();
  if (!trimmed || /[\s\r\n\0]/u.test(trimmed)) {
    throw new Error("接入地址格式无效。");
  }
  let candidate = trimmed;
  if (!/^https?:\/\//iu.test(candidate)) {
    if (candidate.includes("://")) {
      throw new Error("仅支持 http:// 或 https:// 协议的接入地址。");
    }
    if (candidate.includes("/")) {
      throw new Error("填写主机或 IP 时请不要包含路径，如需自定义路径请填写完整 URL。");
    }
    const hasExplicitPort = /(?:\]|[^:]):[1-9]\d{0,4}$/u.test(candidate);
    if (!hasExplicitPort) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("本机监听端口尚未就绪。");
      }
      candidate = `http://${candidate}:${port}`;
    } else {
      candidate = `http://${candidate}`;
    }
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("接入地址无法解析，请检查 IP、域名或端口号。");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("仅支持 http:// 或 https:// 协议的接入地址。");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("接入地址不能包含用户名、密码、查询参数或锚点。");
  }
  if (!parsed.hostname) {
    throw new Error("接入地址缺少主机名或 IP。");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  return cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin;
}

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

function canListenAnyInterface(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref?.();
    probe.once("error", () => resolve(null));
    probe.listen(port, "0.0.0.0", () => {
      const addr = probe.address();
      const boundPort = addr && typeof addr !== "string" ? addr.port : null;
      probe.close(() => resolve(boundPort));
    });
  });
}

async function pickRelayPort(savedPort) {
  if (Number.isInteger(savedPort) && savedPort >= 1 && savedPort <= 65535) {
    const bound = await canListenAnyInterface(savedPort);
    if (bound) return bound;
  }
  for (let port = PREFERRED_PORT_START; port <= PREFERRED_PORT_END; port += 1) {
    const bound = await canListenAnyInterface(port);
    if (bound) return bound;
  }
  const fallback = await canListenAnyInterface(0);
  if (!fallback) {
    throw new Error("无法为本机执行节点中继分配监听端口。");
  }
  return fallback;
}

function isLoopbackUpstreamUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:") return null;
    if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) return null;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      origin: parsed.origin,
      hostname: parsed.hostname,
      port,
    };
  } catch {
    return null;
  }
}

function sendJsonError(res, status, code, message) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify({ error: { code, message } });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

class LocalEdgeRelayManager {
  constructor(options = {}) {
    this.directory = options.directory ?? null;
    this.getRuntimeUrl = options.getRuntimeUrl ?? (() => null);
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.interfacesProvider = options.interfacesProvider ?? networkInterfaces;
    this.config = { version: 1, enabled: false, port: null, preferredHost: null };
    this.hosts = [];
    this.server = null;
    this.listeningPort = null;
    this.lastError = null;
    this._disposed = false;
    this._opQueue = Promise.resolve();
    this._loadConfigAndHosts();
  }

  _enqueue(fn) {
    const run = this._opQueue.then(fn, fn);
    this._opQueue = run.catch(() => {});
    return run;
  }

  _configPath() {
    return this.directory ? join(this.directory, CONFIG_FILENAME) : null;
  }

  _loadConfigAndHosts() {
    const path = this._configPath();
    const loaded = path ? readConfigJson(path) : null;
    this.config = loaded ?? { version: 1, enabled: false, port: null, preferredHost: null };
    this.hosts = discoverHostAddresses(this.interfacesProvider());
  }

  _saveConfig() {
    const path = this._configPath();
    if (!path) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writePrivateJson(path, {
      version: 1,
      enabled: Boolean(this.config.enabled),
      port: this.config.port,
      preferredHost: this.config.preferredHost,
    });
  }

  _emitState() {
    try {
      this.onStateChanged(this.getState());
    } catch {}
  }

  getState() {
    this.hosts = discoverHostAddresses(this.interfacesProvider());
    const upstream = isLoopbackUpstreamUrl(this.getRuntimeUrl());
    const running = Boolean(this.server && this.server.listening);
    const activePort = this.listeningPort ?? this.config.port;
    const selectedHost =
      this.config.preferredHost ||
      this.hosts[0]?.address ||
      null;
    let serverUrl = null;
    if (selectedHost && (activePort || /^https?:\/\//iu.test(selectedHost))) {
      try {
        serverUrl = buildLocalEdgeServerUrl(selectedHost, activePort);
      } catch {
        serverUrl = null;
      }
    }
    return {
      available: Boolean(this.directory && upstream),
      enabled: Boolean(this.config.enabled),
      running,
      port: activePort,
      listeningPort: this.listeningPort,
      preferredHost: this.config.preferredHost,
      selectedHost,
      serverUrl,
      hosts: this.hosts,
      error: this.lastError,
    };
  }

  async configureDirectory(directory) {
    return this._enqueue(async () => {
      if (directory === this.directory) {
        return this.getState();
      }
      await this._stopServerLocked();
      this.directory = directory ?? null;
      this.lastError = null;
      this._loadConfigAndHosts();
      if (this.directory && this.config.enabled && !this._disposed) {
        await this._startServerLocked();
      }
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async reconcile() {
    return this._enqueue(async () => {
      if (this._disposed) return this.getState();
      this._loadConfigAndHosts();
      if (this.config.enabled && this.directory && isLoopbackUpstreamUrl(this.getRuntimeUrl())) {
        await this._startServerLocked();
      } else {
        await this._stopServerLocked();
      }
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async setEnabled(enabled) {
    return this._enqueue(async () => {
      this.config.enabled = Boolean(enabled);
      this.lastError = null;
      if (this.config.enabled) {
        await this._startServerLocked();
      } else {
        await this._stopServerLocked();
      }
      this._saveConfig();
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async setPreferredHost(host) {
    return this._enqueue(async () => {
      const cleaned = typeof host === "string" ? host.trim() : "";
      if (!cleaned) {
        this.config.preferredHost = null;
      } else {
        // Validate early so invalid overrides are rejected before persistence.
        const probePort = this.listeningPort ?? this.config.port ?? PREFERRED_PORT_START;
        buildLocalEdgeServerUrl(cleaned, probePort);
        this.config.preferredHost = cleaned;
      }
      this._saveConfig();
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async refreshHosts() {
    return this._enqueue(async () => {
      this.hosts = discoverHostAddresses(this.interfacesProvider());
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async ensureRunning() {
    return this._enqueue(async () => {
      if (this._disposed) {
        throw new Error("桌面端正在退出，无法启动本机执行节点中继。");
      }
      if (!this.directory) {
        throw new Error("当前未运行本机工作区。");
      }
      if (!isLoopbackUpstreamUrl(this.getRuntimeUrl())) {
        throw new Error("内置本地智能体尚未就绪，请稍后重试。");
      }
      this.config.enabled = true;
      this.lastError = null;
      await this._startServerLocked();
      this._saveConfig();
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async stop() {
    return this._enqueue(async () => {
      await this._stopServerLocked();
      const next = this.getState();
      this._emitState();
      return next;
    });
  }

  async shutdown() {
    this._disposed = true;
    await this._enqueue(async () => {
      await this._stopServerLocked();
    });
  }

  async _startServerLocked() {
    if (this.server && this.server.listening) {
      return;
    }
    const candidatePort = await pickRelayPort(this.config.port);
    const server = http.createServer((req, res) => {
      this._handleRequest(req, res);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(candidatePort, "0.0.0.0");
    }).catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    });

    const address = server.address();
    const actualPort = address && typeof address !== "string" ? address.port : candidatePort;
    this.server = server;
    this.listeningPort = actualPort;
    this.config.port = actualPort;
    this.lastError = null;
  }

  async _stopServerLocked() {
    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    if (!server) return;
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  _handleRequest(req, res) {
    const matched = matchAllowedEdgeRoute(req.method || "", req.url || "");
    if (!matched) {
      sendJsonError(res, 404, "not_found", "Route not available on local edge relay");
      return;
    }

    const upstream = isLoopbackUpstreamUrl(this.getRuntimeUrl());
    if (!upstream) {
      sendJsonError(res, 503, "unavailable", "Local runtime is not ready");
      return;
    }

    const forwardedHeaders = {};
    for (const key of ALLOWED_REQUEST_HEADERS) {
      const val = req.headers[key];
      if (val !== undefined) {
        forwardedHeaders[key] = val;
      }
    }
    forwardedHeaders.host = `${upstream.hostname}:${upstream.port}`;

    const isArtifactTransfer =
      matched.pathname.endsWith("/artifact/upload") ||
      matched.pathname.endsWith("/artifact/download");
    let settled = false;
    const upstreamReq = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        method: req.method,
        path: `${matched.pathname}${matched.search}`,
        headers: forwardedHeaders,
        timeout: isArtifactTransfer ? 300_000 : UPSTREAM_SOCKET_TIMEOUT_MS,
      },
      (upstreamRes) => {
        if (res.writableEnded || res.destroyed) {
          upstreamRes.destroy();
          return;
        }
        const responseHeaders = { ...upstreamRes.headers };
        res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
        upstreamRes.pipe(res);
      },
    );

    const cleanupUpstream = () => {
      if (settled) return;
      settled = true;
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    };

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream request timed out"));
    });

    upstreamReq.on("error", () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent) {
        sendJsonError(res, 502, "unavailable", "Failed to reach local Morphz runtime");
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    req.on("aborted", cleanupUpstream);
    res.on("close", () => {
      if (!res.writableFinished) {
        cleanupUpstream();
      }
    });

    req.pipe(upstreamReq);
  }
}

module.exports = {
  LocalEdgeRelayManager,
  matchAllowedEdgeRoute,
  ALLOWED_REQUEST_HEADERS,
  discoverHostAddresses,
  buildLocalEdgeServerUrl,
};
