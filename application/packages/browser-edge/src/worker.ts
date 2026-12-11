import type { BrowserEdgeBinding } from "../../core/src/execution-files.js";
import { browserIdentity } from "./identity.js";
import { runBrowserJob } from "./jobs.js";
import { BrowserEdgeHttpError, BrowserEdgeNode } from "./node.js";
import { openBrowserWorkspace, type BrowserWorkspace } from "./workspace.js";

export type BrowserWorkerStart = {
  scope: string;
  binding: BrowserEdgeBinding;
  csrfToken: string;
};

async function drainAnnouncements(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  node: BrowserEdgeNode,
  workspace: BrowserWorkspace,
  signal: AbortSignal,
) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += value;
      if (buffer.length > 128 * 1024) throw new Error("浏览器任务通知过大。");
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary < 0) break;
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!event.startsWith("event: ready\n")) continue;
        for (;;) {
          const job = await node.claim();
          if (!job) break;
          await runBrowserJob(node, job, workspace, signal);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function mountedDirectory(port: MessagePort, mountId: string) {
  return new Promise<FileSystemDirectoryHandle | undefined>((resolve) => {
    const finish = (handle?: FileSystemDirectoryHandle) => {
      clearTimeout(timeout);
      port.removeEventListener("message", receive);
      resolve(handle);
    };
    const receive = ({
      data,
    }: MessageEvent<{
      mountId: string;
      handle?: FileSystemDirectoryHandle;
    }>) => {
      if (data.mountId === mountId) finish(data.handle);
    };
    const timeout = setTimeout(() => finish(), 4_000);
    port.addEventListener("message", receive);
    port.start();
    port.postMessage(mountId);
  });
}

type WorkerMessage = BrowserWorkerStart & { mounts: MessagePort };

async function runBrowserWorker({
  scope,
  binding,
  csrfToken,
  mounts,
}: WorkerMessage) {
  const name = `morphz-edge-worker:${binding.node_id}`;
  const tabs = new BroadcastChannel(name);
  let leader = false;
  let online = false;
  const setStatus = (state: "ready" | "offline") => {
    self.postMessage({ state });
    if (leader) tabs.postMessage(state);
  };
  tabs.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (leader && data === "probe" && online) tabs.postMessage("ready");
    if (!leader && (data === "ready" || data === "offline")) setStatus(data);
  };
  tabs.postMessage("probe");
  try {
    await navigator.locks.request(name, async () => {
      leader = true;
      const identity = await browserIdentity(scope);
      const workspace = await openBrowserWorkspace(scope, (id) =>
        mountedDirectory(mounts, id),
      );
      let delay = 500;
      for (;;) {
        const connection = new AbortController();
        const node = new BrowserEdgeNode(
          binding,
          identity,
          csrfToken,
          connection.signal,
        );
        let heartbeatFailed: unknown;
        let heartbeat: ReturnType<typeof setTimeout> | undefined;
        const scheduleHeartbeat = () => {
          if (connection.signal.aborted) return;
          heartbeat = setTimeout(() => {
            void node.announce().then(scheduleHeartbeat, (error) => {
              heartbeatFailed = error;
              connection.abort();
            });
          }, 15_000);
        };
        try {
          await node.announce();
          const response = await node.authorized("/jobs/wakeups", {
            headers: { Accept: "text/event-stream" },
          });
          if (!response.ok) await node.json(response);
          if (
            !response.body ||
            !response.headers
              .get("content-type")
              ?.startsWith("text/event-stream")
          )
            throw new Error("浏览器执行节点的任务通知不可用。");
          online = true;
          setStatus("ready");
          delay = 500;
          scheduleHeartbeat();
          await drainAnnouncements(
            response.body,
            node,
            workspace,
            connection.signal,
          );
        } catch (error) {
          const failure = heartbeatFailed ?? error;
          if (
            failure instanceof BrowserEdgeHttpError &&
            [400, 401, 403, 404, 410].includes(failure.status)
          )
            throw failure;
        } finally {
          online = false;
          setStatus("offline");
          clearTimeout(heartbeat);
          connection.abort();
        }
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    });
  } finally {
    tabs.close();
    mounts.close();
  }
}

self.addEventListener(
  "message",
  ({ data }: MessageEvent<WorkerMessage>) => {
    void runBrowserWorker(data).catch((error: unknown) =>
      self.postMessage({
        state: "error",
        message:
          error instanceof Error ? error.message : "浏览器执行节点已离线。",
      }),
    );
  },
  { once: true },
);
