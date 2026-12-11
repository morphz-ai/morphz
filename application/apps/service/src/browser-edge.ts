import type { IncomingMessage, ServerResponse } from "node:http";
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
        operation === "heartbeat" ||
        job === "heartbeat" ||
        job === "finish")) ||
      (method === "GET" &&
        (operation === "jobs/wakeups" ||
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

export async function pipeBrowserEdge(
  req: IncomingMessage,
  res: ServerResponse,
  forward: (init: RequestInit) => Promise<Response>,
  verify: () => void,
) {
  const abort = new AbortController();
  const disconnect = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.once("close", disconnect);
  try {
    const headers = new Headers();
    for (const name of requestHeaders) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    // Workspace gateways reserve Authorization for the signed-in account.
    const deviceToken = req.headers["x-morphz-browser-edge-token"];
    if (typeof deviceToken === "string")
      headers.set("authorization", `Bearer ${deviceToken}`);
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
    verify();
    for (const name of responseHeaders) {
      if (name === "content-length" && response.headers.has("content-encoding"))
        continue;
      const value = response.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    res.writeHead(response.status);
    if (response.body) {
      await pipeline(
        Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream,
        ),
        res,
        { signal: abort.signal },
      );
    } else res.end();
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    res.off("close", disconnect);
  }
}
