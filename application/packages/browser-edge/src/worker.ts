import type { BrowserEdgeBinding } from "../../core/src/execution-files.js";
import { browserIdentity } from "./identity.js";
import { runBrowserJob } from "./jobs.js";
import { BrowserEdgeHttpError, BrowserEdgeNode } from "./node.js";
import { openBrowserWorkspace, type BrowserWorkspace } from "./workspace.js";
import { extensionDispatch, type ExtensionDispatch } from "./extension.js";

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
  handoff: AbortSignal,
  dispatch?: ExtensionDispatch,
) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const running = new Set<Promise<void>>();
  const parallelism = Math.max(
    2,
    Math.min(12, navigator.hardwareConcurrency || 4),
  );
  let failed: unknown;
  const stopReading = () => void reader.cancel().catch(() => {});
  handoff.addEventListener("abort", stopReading, { once: true });
  if (handoff.aborted) stopReading();
  try {
    while (!handoff.aborted && !failed) {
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
        while (!handoff.aborted && !failed) {
          if (running.size >= parallelism) {
            await Promise.race(running);
            continue;
          }
          const job = await node.claim();
          if (!job) break;
          // Page input is serialized by its owner in the extension. Preserve
          // order across ordinary workspace jobs, including file transfers.
          if (!dispatch || job.tool_name !== "browser_use") {
            await Promise.all(running);
            await runBrowserJob(node, job, workspace, signal);
          } else {
            const active = runBrowserJob(node, job, workspace, signal, dispatch)
              .catch((error) => {
                failed = error;
                stopReading();
              })
              .finally(() => running.delete(active));
            running.add(active);
          }
        }
      }
    }
  } finally {
    handoff.removeEventListener("abort", stopReading);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await Promise.all(running);
    if (failed) throw failed;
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

type WorkerMessage = BrowserWorkerStart & {
  mounts: MessagePort;
  extension?: MessagePort;
};

async function runBrowserWorker({
  scope,
  binding,
  csrfToken,
  mounts,
  extension,
}: WorkerMessage) {
  const name = `morphz-edge-worker:${binding.node_id}`;
  const preferred = name + ":extension";
  const dispatch = extension && extensionDispatch(extension, binding);
  let handoff = new AbortController();
  // Stop claiming first. Finish any already claimed jobs and send their
  // receipts before yielding the workspace lock to another same-origin tab.
  const retirement = new AbortController();
  const retire = ({ data }: MessageEvent<{ type?: string }>) => {
    if (data?.type === "retire") {
      retirement.abort();
      handoff.abort();
    }
  };
  self.addEventListener("message", retire);
  const tabs = new BroadcastChannel(name);
  let leader = false;
  let online = false;
  const setStatus = (state: "ready" | "offline", control = !!extension) => {
    self.postMessage({ state, control });
    if (leader) tabs.postMessage({ state, control });
  };
  tabs.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!extension && leader && data === "extension-ready") {
      void navigator.locks.request(preferred, { ifAvailable: true }, (lock) => {
        if (!lock) handoff.abort();
      });
    }
    if (leader && data === "probe" && online)
      tabs.postMessage({ state: "ready", control: !!extension });
    if (
      !leader &&
      !extension &&
      typeof data === "object" &&
      data !== null &&
      "state" in data &&
      "control" in data &&
      typeof data.control === "boolean" &&
      (data.state === "ready" || data.state === "offline")
    )
      setStatus(data.state, data.control);
  };
  tabs.postMessage("probe");
  try {
    const lead = async () => {
      if (retirement.signal.aborted) return;
      handoff = new AbortController();
      leader = true;
      if (
        !extension &&
        !(await navigator.locks.request(
          preferred,
          { ifAvailable: true },
          (lock) => !!lock,
        ))
      )
        return;
      const identity = await browserIdentity(scope);
      const workspace = await openBrowserWorkspace(scope, (id) =>
        mountedDirectory(mounts, id),
      );
      let delay = 500;
      while (!handoff.signal.aborted) {
        const connection = new AbortController();
        const node = new BrowserEdgeNode(
          binding,
          identity,
          csrfToken,
          connection.signal,
        );
        let heartbeatFailed: unknown;
        let heartbeat: ReturnType<typeof setTimeout> | undefined;
        const announce = async () => {
          const operatorCredential = await node.announce(!!extension);
          if (!connection.signal.aborted && !handoff.signal.aborted)
            extension?.postMessage({ operatorCredential });
        };
        const scheduleHeartbeat = () => {
          if (connection.signal.aborted) return;
          heartbeat = setTimeout(() => {
            void announce().then(scheduleHeartbeat, (error) => {
              heartbeatFailed = error;
              connection.abort();
            });
          }, 15_000);
        };
        try {
          await announce();
          if (handoff.signal.aborted) return;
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
            handoff.signal,
            dispatch,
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
          extension?.postMessage({ operatorCredential: null });
          setStatus("offline");
          clearTimeout(heartbeat);
          connection.abort();
        }
        if (handoff.signal.aborted) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(finish, delay);
          function finish() {
            clearTimeout(timer);
            handoff.signal.removeEventListener("abort", finish);
            resolve();
          }
          handoff.signal.addEventListener("abort", finish, { once: true });
        });
        delay = Math.min(delay * 2, 30_000);
      }
    };
    if (extension) {
      await navigator.locks.request(
        preferred,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) throw new Error("此工作区已连接浏览器扩展。");
          tabs.postMessage("extension-ready");
          await navigator.locks.request(
            name,
            { signal: retirement.signal },
            lead,
          );
        },
      );
    } else
      while (!retirement.signal.aborted) {
        await navigator.locks.request(
          name,
          { signal: retirement.signal },
          lead,
        );
        leader = false;
        if (retirement.signal.aborted) break;
        tabs.postMessage("probe");
        await navigator.locks.request(
          preferred,
          { mode: "shared", signal: retirement.signal },
          () => {},
        );
      }
  } catch (error) {
    if (!retirement.signal.aborted) throw error;
  } finally {
    self.removeEventListener("message", retire);
    tabs.close();
    mounts.close();
    extension?.close();
    if (retirement.signal.aborted) self.postMessage({ state: "retired" });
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
