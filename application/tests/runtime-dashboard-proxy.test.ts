import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { createRuntimeDashboardProxy } from "../apps/desktop/runtime-dashboard-proxy.js";

function wsAcceptKey(clientKey: string): string {
  return createHash("sha1")
    .update(`${clientKey}258EAFA5-E914-47DA-95AA-C5ABFF65395B`)
    .digest("base64");
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  assert.ok(payload.length < 126);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

function decodeWsClientTextFrame(frame: Buffer): string {
  const masked = (frame[1]! & 0x80) !== 0;
  const len = frame[1]! & 0x7f;
  assert.ok(len < 126);
  const offset = masked ? 6 : 2;
  const data = Buffer.from(frame.subarray(offset, offset + len));
  if (masked) {
    const mask = frame.subarray(2, 6);
    for (let i = 0; i < data.length; i++) {
      data[i] = data[i]! ^ mask[i % 4]!;
    }
  }
  return data.toString("utf8");
}

async function startMockUpstream() {
  const seen: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
  }> = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    seen.push({
      method: req.method || "GET",
      url: req.url || "/",
      headers: { ...req.headers },
    });
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>Dashboard</body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url, headers: req.headers }));
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket as net.Socket);
    socket.on("close", () => sockets.delete(socket as net.Socket));
    socket.on("error", () => {});
    seen.push({
      method: "UPGRADE",
      url: req.url || "/",
      headers: { ...req.headers },
    });
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}`,
        "",
        "",
      ].join("\r\n"),
    );
    socket.on("data", (chunk: Buffer) => {
      const text = decodeWsClientTextFrame(chunk);
      socket.write(encodeWsTextFrame(`echo:${text}`));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    endpointUrl: `http://127.0.0.1:${address.port}`,
    seen,
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

test("runtime dashboard proxy enforces auth, strips spoofed headers, injects owner gateway headers, and tunnels ticket WebSockets", async (t) => {
  const upstream = await startMockUpstream();
  const gatewayToken = "gw-secret-token";
  const operatorToken = "op-secret-token";
  const ownerPrincipalId = "morphz:owner:0123456789abcdef";
  const proxy = createRuntimeDashboardProxy(() => ({
    endpointUrl: upstream.endpointUrl,
    gatewayToken,
    operatorToken,
    ownerPrincipalId,
  }));
  const started = await proxy.start();
  t.after(async () => {
    await proxy.close();
    await upstream.close();
  });

  // 1. Unauthenticated /api/admin/status and wrong Bearer token -> 401 without touching upstream.
  const noAuth = await fetch(`${started.url}/api/admin/status`);
  assert.equal(noAuth.status, 401);
  const wrongAuth = await fetch(`${started.url}/api/admin/status`, {
    headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(wrongAuth.status, 401);
  assert.equal(upstream.seen.length, 0);

  // 2. Static route GET / proxies 200 without injecting Runtime credentials and strips spoofed x-morphz-* headers.
  const html = await fetch(`${started.url}/`, {
    headers: {
      authorization: "Bearer spoofed",
      "x-morphz-principal": "spoofed-user",
      "x-morphz-operator-token": "spoofed-op",
    },
  });
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Dashboard/);
  const staticSeen = upstream.seen.pop()!;
  assert.equal(staticSeen.headers.authorization, undefined);
  assert.equal(staticSeen.headers["x-morphz-principal"], undefined);
  assert.equal(staticSeen.headers["x-morphz-operator-token"], undefined);

  // 3. Authenticated /api/admin/status injects owner gateway + operator credentials and overwrites spoofed headers.
  const statusRes = await fetch(`${started.url}/api/admin/status`, {
    headers: {
      authorization: `Bearer ${started.token}`,
      "x-morphz-principal": "attacker",
      "x-morphz-principal-name": "Attacker",
      "x-morphz-operator-token": "attacker-op",
    },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as {
    headers: Record<string, string | undefined>;
  };
  assert.equal(statusBody.headers.authorization, `Bearer ${gatewayToken}`);
  assert.equal(statusBody.headers["x-morphz-principal"], ownerPrincipalId);
  assert.equal(statusBody.headers["x-morphz-principal-name"], undefined);
  assert.equal(statusBody.headers["x-morphz-operator-token"], operatorToken);

  // 4. GET with ?ticket=... forwards without injecting Runtime tokens; POST with ?ticket=... without Bearer returns 401.
  const attachmentRes = await fetch(
    `${started.url}/api/sessions/s1/events/e1/attachments/a1?ticket=t1`,
    {
      headers: {
        "x-morphz-principal": "spoofed-ticket-user",
      },
    },
  );
  assert.equal(attachmentRes.status, 200);
  const ticketSeen = upstream.seen.pop()!;
  assert.equal(ticketSeen.headers.authorization, undefined);
  assert.equal(ticketSeen.headers["x-morphz-principal"], undefined);
  assert.equal(ticketSeen.headers["x-morphz-operator-token"], undefined);

  const postTicket = await fetch(`${started.url}/api/sessions?ticket=t1`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(postTicket.status, 401);

  // 5. WebSocket upgrade checks: no auth -> 401, cross-origin -> 403, valid ticket + matching origin -> 101 echo.
  const proxyUrl = new URL(started.url);
  const rawUpgrade = (
    path: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    new Promise<{ statusLine: string; echo?: string }>((resolve, reject) => {
      const socket = net.connect(Number(proxyUrl.port), "127.0.0.1");
      const key = Buffer.from("0123456789abcdef").toString("base64");
      let buf = Buffer.alloc(0);
      let upgraded = false;
      socket.on("connect", () => {
        const lines = [
          `GET ${path} HTTP/1.1`,
          `Host: ${proxyUrl.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ];
        socket.write(lines.join("\r\n"));
      });
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const boundary = buf.indexOf("\r\n\r\n");
          if (boundary === -1) return;
          const head = buf.subarray(0, boundary).toString("utf8");
          const statusLine = head.split("\r\n")[0] || "";
          if (!statusLine.includes("101")) {
            socket.destroy();
            resolve({ statusLine });
            return;
          }
          upgraded = true;
          buf = buf.subarray(boundary + 4);
          // Send masked client frame "ping"
          const payload = Buffer.from("ping", "utf8");
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
          socket.write(
            Buffer.concat([
              Buffer.from([0x81, 0x80 | payload.length]),
              mask,
              masked,
            ]),
          );
          if (buf.length === 0) return;
        }
        if (buf.length >= 2) {
          const len = buf[1]! & 0x7f;
          if (buf.length >= 2 + len) {
            const echo = buf.subarray(2, 2 + len).toString("utf8");
            socket.destroy();
            resolve({ statusLine: "HTTP/1.1 101 Switching Protocols", echo });
          }
        }
      });
      socket.on("error", reject);
    });

  const wsNoAuth = await rawUpgrade("/ws");
  assert.match(wsNoAuth.statusLine, /401/);

  const wsCrossOrigin = await rawUpgrade("/ws?ticket=t1", {
    Origin: "https://evil.example",
  });
  assert.match(wsCrossOrigin.statusLine, /403/);

  const wsOk = await rawUpgrade("/ws?ticket=t1", {
    Origin: started.origin,
    "X-Morphz-Principal": "spoofed",
  });
  assert.match(wsOk.statusLine, /101/);
  assert.equal(wsOk.echo, "echo:ping");
  const wsSeen = upstream.seen.find((entry) => entry.method === "UPGRADE")!;
  assert.equal(wsSeen.headers.origin, upstream.endpointUrl);
  assert.equal(wsSeen.headers["x-morphz-principal"], undefined);
});
