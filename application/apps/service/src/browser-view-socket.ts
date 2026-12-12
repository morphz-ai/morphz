import { once } from "node:events";
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import type { ApplicationOptions } from "../../../packages/application/src/application.js";
import { localAccess } from "../../../packages/core/src/model.js";
import {
  browserEdgeProxyPath,
  type BrowserTabViewers,
} from "./browser-edge.js";

const hello = z
  .object({
    token: z.string().regex(/^mzv1-[0-9a-f]{64}$/),
    csrfToken: z.string().min(1).max(8192),
  })
  .strict();

type Login = ReturnType<
  NonNullable<ApplicationOptions["identity"]>["authenticate"]
>;
export function tabOwner(auth: Login | undefined, csrf: string) {
  const access = auth?.access ?? localAccess;
  return JSON.stringify([
    access.principalId,
    access.actantId,
    auth?.sessionHash,
    csrf,
  ]);
}

// Local Web runs over HTTP/1.1. A page waiting on several captures can take
// every remaining HTTP connection, preventing the extension from answering.
// Keep commands and replies on one socket independent of the page's pool.
// Runtime still checks each command and each single-use receipt.
export function mountTabSocket(
  server: Server,
  hosts: Set<string>,
  origins: Set<string>,
  viewers: BrowserTabViewers,
  streams: Set<() => void>,
  token: string,
  options: Pick<ApplicationOptions, "runtime" | "identity">,
) {
  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  server.on("upgrade", (req, socket, head) => {
    // The host may bind its port before the Runtime becomes available.
    const { runtime, identity } = options;
    const { origin, host, cookie } = req.headers;
    const node =
      /^\/api\/platform\/browser-edge\/nodes\/(browser-edge-[0-9a-f]{64})\/computer$/.exec(
        req.url ?? "",
      )?.[1];
    if (
      !runtime ||
      !node ||
      !origin ||
      !host ||
      !origins.has(origin) ||
      !hosts.has(host) ||
      req.headers["sec-fetch-site"] === "cross-site" ||
      req.method !== "GET"
    )
      return socket.destroy();
    const path = browserEdgeProxyPath(new URL(req.url!, origin), "GET")!;
    socket.on("error", () => socket.destroy());
    void (async () => {
      const login = await identity?.authenticateShared(cookie);
      if (socket.destroyed || (identity && !login)) return socket.destroy();
      const csrf = login?.csrf ?? token;
      const owner = tabOwner(login, csrf);
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const abort = new AbortController();
        const shutdown = () => {
          abort.abort();
          ws.terminate();
        };
        streams.add(shutdown);
        ws.once("error", shutdown);
        ws.once("close", () => {
          streams.delete(shutdown);
          abort.abort();
        });
        const verifyLogin = () => {
          if (!identity) return true;
          const active = identity.authenticate(cookie);
          return !!active && tabOwner(active, active.csrf) === owner;
        };
        void relayTab(
          ws,
          runtime,
          path,
          viewers,
          node,
          owner,
          csrf,
          verifyLogin,
          abort.signal,
        )
          .catch(() => {})
          .finally(shutdown);
      });
    })().catch(() => socket.destroy());
  });
}

async function relayTab(
  ws: WebSocket,
  runtime: NonNullable<ApplicationOptions["runtime"]>,
  path: string,
  viewers: BrowserTabViewers,
  node: string,
  owner: string,
  csrf: string,
  currentLogin: () => boolean,
  signal: AbortSignal,
) {
  const [first, binary] = await once(ws, "message", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  });
  if (binary || !Buffer.isBuffer(first) || first.length > 16384) return;
  const auth = hello.parse(JSON.parse(first.toString()));
  if (auth.csrfToken !== csrf) return;
  const lease = viewers.lookup(node, owner, auth.token);
  if (!lease) return;
  const connected = AbortSignal.any([signal, lease.abort.signal]);
  const current = () =>
    !connected.aborted &&
    currentLogin() &&
    viewers.lookup(node, owner, auth.token) === lease &&
    ws.readyState === WebSocket.OPEN;
  if (!current()) return;
  const headers = {
    authorization: "Bearer " + lease.device,
    "accept-encoding": "identity",
  };
  const response = await runtime.forwardBrowserEdge(path, {
    method: "GET",
    headers: { ...headers, accept: "text/event-stream" },
    signal: connected,
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("content-type")?.startsWith("text/event-stream")
  ) {
    await response.body?.cancel();
    return;
  }
  let pending = 0;
  const reply = async (body: string) => {
    const receipt = await runtime.forwardBrowserEdge(path, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body,
      signal: AbortSignal.any([connected, AbortSignal.timeout(5500)]),
    });
    if ([401, 403, 404].includes(receipt.status)) ws.terminate();
    await receipt.body?.cancel();
  };
  ws.on("message", (raw, isBinary) => {
    if (isBinary || !current() || ++pending > 128) return ws.terminate();
    // A single failed receipt expires with its caller. Never replay it or
    // tear down unrelated tabs while the authenticated stream is healthy.
    void reply(raw.toString())
      .catch(() => {})
      .finally(() => pending--);
  });
  const close = () => ws.terminate();
  connected.addEventListener("abort", close, { once: true });
  const source = response.body.getReader();
  try {
    if (!current()) return;
    for (;;) {
      const { value, done } = await source.read();
      if (done || !current() || ws.bufferedAmount > 1024 * 1024) break;
      ws.send(value, { binary: true });
    }
  } finally {
    connected.removeEventListener("abort", close);
    await source.cancel().catch(() => {});
  }
}
