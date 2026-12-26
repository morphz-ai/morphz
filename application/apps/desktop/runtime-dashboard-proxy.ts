import { randomBytes, timingSafeEqual } from "node:crypto";
import http, {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

export type RuntimeDashboardAuthConfig = {
  endpointUrl: string;
  gatewayToken: string;
  operatorToken: string;
  ownerPrincipalId: string;
};

export type RuntimeDashboardProxyHandle = {
  start(): Promise<{
    url: string;
    launchUrl: string;
    origin: string;
    token: string;
  }>;
  close(): Promise<void>;
};

const STRIPPED_HEADERS = new Set([
  "authorization",
  "x-morphz-principal",
  "x-morphz-principal-name",
  "x-morphz-operator-token",
  "x-forwarded-for",
  "host",
]);

function constantTimeTokenMatch(candidate: string, expected: string): boolean {
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  if (!header.startsWith("Bearer ")) return null;
  const value = header.slice("Bearer ".length).trim();
  return value || null;
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sanitizedForwardHeaders(
  incoming: IncomingHttpHeaders,
  upstreamHost: string,
  extra: Record<string, string>,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (STRIPPED_HEADERS.has(lower) || value === undefined) continue;
    headers[lower] = value;
  }
  headers.host = upstreamHost;
  for (const [key, value] of Object.entries(extra)) {
    headers[key] = value;
  }
  return headers;
}

function formatHttpResponseHead(
  statusCode: number,
  statusMessage: string,
  headers: IncomingHttpHeaders,
): string {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage || ""}`.trimEnd()];
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        lines.push(`${key}: ${item}`);
      }
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push("", "");
  return lines.join("\r\n");
}

function writeSocketStatus(socket: Duplex, statusCode: number, message: string) {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

export function createRuntimeDashboardProxy(
  getUpstream: () => RuntimeDashboardAuthConfig | null,
): RuntimeDashboardProxyHandle {
  const proxyToken = randomBytes(32).toString("hex");
  let server: http.Server | null = null;
  let boundPort: number | null = null;
  let startPromise: Promise<{
    url: string;
    launchUrl: string;
    origin: string;
    token: string;
  }> | null = null;
  const openSockets = new Set<Duplex>();

  const isProxyAuthorized = (req: IncomingMessage) => {
    const candidate = bearerToken(req);
    return candidate !== null && constantTimeTokenMatch(candidate, proxyToken);
  };

  const resolveUpstream = (): {
    config: RuntimeDashboardAuthConfig;
    url: URL;
  } | null => {
    const config = getUpstream();
    if (!config) return null;
    try {
      const url = new URL(config.endpointUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      return { config, url };
    } catch {
      return null;
    }
  };

  const injectedAuthHeaders = (
    config: RuntimeDashboardAuthConfig,
  ): Record<string, string> => ({
    authorization: `Bearer ${config.gatewayToken}`,
    "x-morphz-principal": config.ownerPrincipalId,
    "x-morphz-operator-token": config.operatorToken,
  });

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const upstream = resolveUpstream();
    if (!upstream) {
      sendJson(res, 503, {
        error: {
          code: "unavailable",
          message: "本地智能体尚未就绪或未启用个人网关身份。",
        },
      });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, {
        error: { code: "invalid_argument", message: "请求地址无效。" },
      });
      return;
    }

    const extra: Record<string, string> = {};
    if (isApiPath(parsed.pathname)) {
      const method = (req.method || "GET").toUpperCase();
      const hasTicket = Boolean(parsed.searchParams.get("ticket")?.trim());
      if (isProxyAuthorized(req)) {
        Object.assign(extra, injectedAuthHeaders(upstream.config));
      } else if ((method === "GET" || method === "HEAD") && hasTicket) {
        // Let Runtime validate and consume its one-time resource ticket directly.
      } else {
        sendJson(res, 401, {
          error: { code: "unauthorized", message: "Authentication is required" },
        });
        return;
      }
    }

    const upstreamPath = `${parsed.pathname}${parsed.search}`;
    const proxyReq = http.request(
      {
        hostname: upstream.url.hostname,
        port: upstream.url.port || (upstream.url.protocol === "https:" ? 443 : 80),
        path: upstreamPath,
        method: req.method,
        headers: sanitizedForwardHeaders(req.headers, upstream.url.host, extra),
      },
      (proxyRes) => {
        if (res.writableEnded || res.destroyed) {
          proxyRes.destroy();
          return;
        }
        const headers: http.OutgoingHttpHeaders = { ...proxyRes.headers };
        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage, headers);
        proxyRes.pipe(res);
      },
    );

    proxyReq.setTimeout(0);
    req.setTimeout(0);
    res.setTimeout(0);

    const cleanup = () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    };
    proxyReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: { code: "unavailable", message: "无法连接本地智能体。" },
        });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    req.on("aborted", cleanup);
    res.on("close", () => {
      if (!res.writableFinished) cleanup();
    });

    req.pipe(proxyReq);
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });

    const upstream = resolveUpstream();
    if (!upstream || boundPort === null) {
      writeSocketStatus(socket, 503, "Service Unavailable");
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      writeSocketStatus(socket, 400, "Bad Request");
      return;
    }

    if (parsed.pathname !== "/ws") {
      writeSocketStatus(socket, 404, "Not Found");
      return;
    }

    const proxyOrigin = `http://127.0.0.1:${boundPort}`;
    const incomingOrigin = req.headers.origin;
    if (incomingOrigin !== undefined && incomingOrigin !== proxyOrigin) {
      writeSocketStatus(socket, 403, "Forbidden");
      return;
    }

    const hasTicket = Boolean(parsed.searchParams.get("ticket")?.trim());
    const authorized = isProxyAuthorized(req);
    if (!hasTicket && !authorized) {
      writeSocketStatus(socket, 401, "Unauthorized");
      return;
    }

    const extra: Record<string, string> = {};
    if (authorized && !hasTicket) {
      Object.assign(extra, injectedAuthHeaders(upstream.config));
    }
    if (incomingOrigin === proxyOrigin) {
      extra.origin = upstream.url.origin;
    }

    const upstreamReq = http.request({
      hostname: upstream.url.hostname,
      port: upstream.url.port || (upstream.url.protocol === "https:" ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: req.method || "GET",
      headers: sanitizedForwardHeaders(req.headers, upstream.url.host, extra),
    });

    upstreamReq.on("upgrade", (proxyRes, upstreamSocket, upstreamHead) => {
      openSockets.add(upstreamSocket);
      upstreamSocket.on("close", () => {
        openSockets.delete(upstreamSocket);
        if (!socket.destroyed) socket.destroy();
      });
      socket.on("close", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      });
      upstreamSocket.on("error", () => {
        if (!socket.destroyed) socket.destroy();
      });
      socket.on("error", () => {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      });
      if (socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      socket.write(
        formatHttpResponseHead(
          proxyRes.statusCode || 101,
          proxyRes.statusMessage || "Switching Protocols",
          proxyRes.headers,
        ),
      );
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });

    upstreamReq.on("response", (proxyRes) => {
      proxyRes.resume();
      writeSocketStatus(
        socket,
        proxyRes.statusCode || 502,
        proxyRes.statusMessage || "Bad Gateway",
      );
    });

    upstreamReq.on("error", () => {
      writeSocketStatus(socket, 502, "Bad Gateway");
    });

    socket.on("close", () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    });

    upstreamReq.end();
  };

  return {
    start() {
      if (server && boundPort !== null) {
        const origin = `http://127.0.0.1:${boundPort}`;
        return Promise.resolve({
          url: origin,
          launchUrl: `${origin}/?token=${encodeURIComponent(proxyToken)}`,
          origin,
          token: proxyToken,
        });
      }
      if (startPromise) return startPromise;
      startPromise = new Promise((resolve, reject) => {
        const instance = http.createServer(handleRequest);
        instance.on("upgrade", handleUpgrade);
        instance.on("connection", (socket) => {
          openSockets.add(socket);
          socket.on("close", () => openSockets.delete(socket));
        });
        instance.once("error", (error) => {
          startPromise = null;
          reject(error);
        });
        instance.listen(0, "127.0.0.1", () => {
          const address = instance.address();
          if (!address || typeof address === "string") {
            instance.close();
            startPromise = null;
            reject(new Error("无法获取本地 Dashboard 网关监听端口。"));
            return;
          }
          server = instance;
          boundPort = address.port;
          const origin = `http://127.0.0.1:${boundPort}`;
          resolve({
            url: origin,
            launchUrl: `${origin}/?token=${encodeURIComponent(proxyToken)}`,
            origin,
            token: proxyToken,
          });
        });
      });
      return startPromise;
    },
    async close() {
      const instance = server;
      server = null;
      boundPort = null;
      startPromise = null;
      for (const socket of openSockets) {
        socket.destroy();
      }
      openSockets.clear();
      if (!instance) return;
      await new Promise<void>((resolve) => {
        instance.close(() => resolve());
        setImmediate(() => instance.closeAllConnections?.());
      });
    },
  };
}
