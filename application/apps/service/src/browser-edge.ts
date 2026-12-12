import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DomainError } from "../../../packages/core/src/model.js";

const envelope =
  /^\/api\/platform\/browser-edge\/nodes\/(browser-edge-[0-9a-f]{64})\/(.+)$/u;
const jobOperation =
  /^jobs\/[A-Za-z0-9_.-]{1,200}\/(heartbeat|finish|artifact\/upload|artifact\/download)$/u;

export function browserEdgeProxyPath(url: URL, method?: string) {
  const match = envelope.exec(url.pathname);
  if (!match) return null;
  const [, node, operation] = match;
  const job = jobOperation.exec(operation ?? "")?.[1];
  const claim =
    operation === "jobs/claim" &&
    method === "POST" &&
    url.search === "?wait_seconds=0";
  const allowed =
    url.search === "" &&
    ((method === "POST" &&
      (operation === "challenge" ||
        operation === "connect" ||
        operation === "computer" ||
        operation === "heartbeat" ||
        job === "heartbeat" ||
        job === "finish")) ||
      (method === "GET" &&
        (operation === "computer" ||
          operation === "jobs/wakeups" ||
          job === "artifact/upload" ||
          job === "artifact/download")) ||
      (method === "PUT" && job === "artifact/upload"));
  if (!allowed && !claim)
    throw new DomainError("forbidden", "浏览器执行节点请求超出了允许范围。");
  return `/api/edge/nodes/${node}/${operation}${url.search}`;
}

const requestHeaders = [
  "content-type",
  "content-length",
  "x-morphz-claim-token",
  "x-morphz-artifact-offset",
  "x-morphz-artifact-total-size",
  "x-morphz-content-digest",
];
const responseHeaders = [
  "content-type",
  "content-length",
  "retry-after",
  "x-morphz-artifact-offset",
  "x-morphz-artifact-total-size",
  "x-morphz-content-digest",
];

type Lease = {
  ticket: string;
  device: string;
  owner: string;
  expires: number;
  abort: AbortController;
};
type Slot = {
  pending: symbol;
  lease?: Lease;
  timer?: NodeJS.Timeout;
};

// One ephemeral credential per node in this Web host. Never expose a node's
// normal job credential to the tab relay, or store it in an Application record.
export class BrowserTabViewers {
  private slots = new Map<string, Slot>();

  private drop(node: string) {
    const slot = this.slots.get(node);
    if (!slot) return;
    this.slots.delete(node);
    clearTimeout(slot.timer);
    slot.lease?.abort.abort();
  }
  close(owner?: string) {
    for (const [node, slot] of this.slots)
      if (owner === undefined || slot.lease?.owner === owner) this.drop(node);
  }
  lookup(node: string, owner: string, ticket: string) {
    const lease = this.slots.get(node)?.lease;
    if (!lease || lease.owner !== owner || lease.ticket !== ticket) return;
    if (lease.expires > Date.now()) return lease;
    this.drop(node);
  }
  // Register the request before forwarding. A late result from a previous
  // worker must not replace or close the current connection.
  begin(node: string, owner: string, device: string, enabled: boolean) {
    const pending = Symbol();
    let slot = this.slots.get(node);
    if (!slot) {
      if (this.slots.size >= 1024) return;
      slot = { pending };
      slot.timer = setTimeout(() => this.drop(node), 60_000).unref();
      this.slots.set(node, slot);
    }
    slot.pending = pending;
    return (ok: boolean) => {
      if (this.slots.get(node)?.pending !== pending) return;
      const old = slot.lease;
      if (!ok || !enabled) {
        if (ok || !old || (old.owner === owner && old.device === device))
          this.drop(node);
        return;
      }
      if (
        !old ||
        old.device !== device ||
        old.owner !== owner ||
        old.expires <= Date.now()
      ) {
        old?.abort.abort();
        slot.lease = {
          ticket: "mzv1-" + randomBytes(32).toString("hex"),
          device,
          owner,
          expires: 0,
          abort: new AbortController(),
        };
      }
      const latest = slot.lease!;
      latest.expires = Date.now() + 60_000;
      clearTimeout(slot.timer);
      slot.timer = setTimeout(() => this.drop(node), 60_000).unref();
      return latest.ticket;
    };
  }
}

export async function pipeBrowserEdge(
  req: IncomingMessage,
  res: ServerResponse,
  forward: (init: RequestInit) => Promise<Response>,
  verify: () => void,
  streams: Set<() => void>,
  viewers: BrowserTabViewers,
  owner: string,
  url: URL,
) {
  const [, node, operation] = envelope.exec(url.pathname)!;
  const supplied = req.headers["x-morphz-browser-edge-token"];
  const credential = typeof supplied === "string" ? supplied : "";
  const lease =
    operation === "computer"
      ? viewers.lookup(node!, owner, credential)
      : undefined;
  if (operation === "computer" ? !lease : credential.startsWith("mzv1-")) {
    res.writeHead(401);
    res.end();
    return;
  }
  const renew =
    operation === "heartbeat" && credential
      ? viewers.begin(
          node!,
          owner,
          credential,
          req.headers["x-morphz-tab-viewer"] === "1",
        )
      : undefined;
  const abort = new AbortController();
  const disconnect = () => {
    if (!res.writableEnded) abort.abort();
  };
  const shutdown = () => {
    if (!res.headersSent) res.writeHead(401);
    if (!res.writableEnded) res.end();
    abort.abort();
  };
  if (
    req.method === "GET" &&
    (operation === "computer" || operation === "jobs/wakeups")
  )
    streams.add(shutdown);
  lease?.abort.signal.addEventListener("abort", shutdown);
  res.once("close", disconnect);
  try {
    const headers = new Headers();
    for (const name of requestHeaders) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    // Workspace gateways reserve Authorization for the signed-in account.
    const deviceToken = lease?.device ?? credential;
    if (deviceToken) headers.set("authorization", `Bearer ${deviceToken}`);
    headers.set("accept-encoding", "identity");
    const method = req.method;
    const body =
      method === "POST" || method === "PUT" ? Readable.toWeb(req) : undefined;
    const init = {
      method,
      headers,
      body,
      signal: abort.signal,
      duplex: "half",
    } as RequestInit;
    const response = await forward(init);
    try {
      verify();
    } catch (error) {
      viewers.close(owner);
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    if (abort.signal.aborted) {
      await response.body?.cancel().catch(() => {});
      return;
    }
    const ticket = renew?.(response.ok);
    if (ticket) res.setHeader("x-morphz-tab-viewer", ticket);
    for (const name of responseHeaders) {
      if (name === "content-length" && response.headers.has("content-encoding"))
        continue;
      const value = response.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    const stream =
      response.headers.get("content-type")?.split(";")[0]?.trim() ===
      "text/event-stream";
    if (stream) res.setHeader("X-Accel-Buffering", "no");
    res.writeHead(response.status);
    // A subscription can be idle until the first viewer arrives.
    if (stream) res.flushHeaders();
    if (response.body) {
      const source = Readable.fromWeb(
        response.body as import("node:stream/web").ReadableStream,
      );
      if (stream) {
        await pipeline(
          source,
          async function* (chunks) {
            for await (const chunk of chunks) {
              try {
                verify();
              } catch (error) {
                viewers.close(owner);
                throw error;
              }
              yield chunk;
            }
          },
          res,
          { signal: abort.signal },
        );
      } else await pipeline(source, res, { signal: abort.signal });
    } else res.end();
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    lease?.abort.signal.removeEventListener("abort", shutdown);
    streams.delete(shutdown);
    res.off("close", disconnect);
  }
}
