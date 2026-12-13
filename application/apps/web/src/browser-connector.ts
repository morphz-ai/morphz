import { z } from "zod";
import { extensionBinding } from "../../../packages/core/src/browser-extension.js";
import {
  browserSessionBinding,
  browserMountedDirectory,
} from "../../../packages/browser-edge/src/identity.js";
import "./styles/tokens.css";
import "./styles/browser-connector.css";

type Port = {
  onMessage: { addListener: (fn: (value: unknown) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  postMessage: (value: unknown) => void;
  disconnect: () => void;
};
declare const chrome: {
  runtime: { connect: (id: string, options: { name: string }) => Port };
};
const params = new URLSearchParams(location.hash.slice(1));
const key = params.get("key"),
  id = params.get("id");
const title = document.querySelector("h1")!;
const copy = document.querySelector("p")!;
let retries = 0;
let current: Port | undefined;
let stopped = false;
const disconnectButton = document.querySelector("button")!;
let profileMode = false;
const status = (heading: string, desc: string) => {
  title.textContent = heading;
  copy.textContent = desc;
};
type Workspace = z.infer<typeof extensionBinding>;
function sameBrowser(left: Workspace, right: Workspace) {
  const [lCenter, lPrincipal] = JSON.parse(left.scope);
  const [rCenter, rPrincipal] = JSON.parse(right.scope);
  return (
    left.binding.profile_id === right.binding.profile_id &&
    lCenter === rCenter &&
    lPrincipal === rPrincipal
  );
}

async function credentials({ scope, binding }: Workspace, signal: AbortSignal) {
  const known = await browserSessionBinding(scope);
  if (
    !known ||
    known.node_id !== binding.node_id ||
    known.profile_id !== binding.profile_id
  )
    return;
  const response = await fetch("/api/platform/bootstrap", {
    redirect: "error",
    cache: "no-store",
    credentials: "same-origin",
    signal,
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return null;
    throw Error();
  }
  const boot = await response.json();
  const [center, principal] = JSON.parse(scope);
  if (
    !boot.capabilities?.browserEdge ||
    !boot.csrfToken ||
    boot.centerId !== center ||
    boot.principalId !== principal
  )
    return null;
  return boot.csrfToken as string;
}

function connect() {
  if (stopped) return;
  if (
    id !== "pbnclfhggfiijhlpkcjpkkachoaenabd" ||
    !key ||
    !z.uuid().safeParse(key).success ||
    window.top !== window ||
    typeof chrome === "undefined" ||
    !chrome.runtime?.connect
  ) {
    status("尚未连接", "从浏览器工具栏打开 Morphz，连接当前对话。");
    return;
  }
  const address = "workspace-" + key;
  const port = (current = chrome.runtime.connect(id, { name: address }));
  const group = new AbortController();
  const sessions = new Map<string, { retire: () => Promise<void> }>();
  let initial: Workspace | undefined;
  let draining = false;
  // Each connected workspace consumes an event stream. Keep HTTP/1.1 slots
  // for bootstrap and job receipts. Switching does not cancel existing work.
  const protocol = (
    performance.getEntriesByType("navigation")[0] as
      PerformanceNavigationTiming | undefined
  )?.nextHopProtocol;
  const capacity =
    protocol === "h2" || protocol === "h3"
      ? Math.min(8, Math.max(2, navigator.hardwareConcurrency || 2))
      : 2;
  function stop() {
    group.abort();
    if (port === current) current = undefined;
  }
  function fail() {
    if (group.signal.aborted) return;
    stopped = true;
    stop();
    port.disconnect();
    status("连接已暂停", "请确认当前账号和会话，再从浏览器工具栏重新连接。");
  }
  function reconnect() {
    if (stopped) return;
    if (++retries > 4) {
      stopped = true;
      status("连接已暂停", "请确认当前账号和会话，再从浏览器工具栏重新连接。");
      return;
    }
    status("正在恢复连接", "恢复后先核对任务进度，已提交的操作不会自动重发。");
    setTimeout(connect, 500 * 2 ** retries);
  }
  port.onDisconnect.addListener(() => {
    stop();
    reconnect();
  });
  async function start(value: Workspace) {
    const { scope, binding } = value;
    const target = binding.node_id;
    if (!initial) {
      initial = value;
      profileMode = !!value.binding.profile_id;
    }
    if (draining) return;
    if (!sameBrowser(initial, value) || sessions.has(target)) return;
    group.signal.throwIfAborted();
    const csrfToken = await credentials(value, group.signal).catch(() => {
      if (sessions.size) return;
      throw Error("工作区暂时不可用。");
    });
    group.signal.throwIfAborted();
    if (draining) return;
    if (!csrfToken) {
      if (!sessions.size || csrfToken === null) {
        port.postMessage({ revoked: true });
        return fail();
      }
      port.postMessage({ retired: target });
      return;
    }
    if (sessions.size >= capacity)
      await sessions.values().next().value!.retire();
    group.signal.throwIfAborted();
    if (draining) return;
    const child = binding.profile_id
      ? chrome.runtime.connect(id!, { name: address + ":" + target })
      : port;
    const control = new MessageChannel();
    const mounts = new MessageChannel();
    let worker: Worker | undefined;
    let retired!: () => void;
    const done = new Promise<void>((resolve) => {
      retired = resolve;
    });
    let ending = false;
    function close() {
      if (!sessions.delete(target)) return;
      group.signal.removeEventListener("abort", close);
      disconnectButton.textContent =
        sessions.size > 1 ? "断开此浏览器的全部工作区" : "断开并关闭";
      worker?.terminate();
      control.port1.close();
      mounts.port1.close();
      if (child !== port) child.disconnect();
      retired();
    }
    function leave() {
      if (group.signal.aborted || !sessions.has(target)) return;
      port.postMessage({ retired: target });
      close();
      if (!sessions.size && !ending) fail();
    }
    sessions.set(target, {
      retire() {
        ending = true;
        if (worker) worker.postMessage({ type: "retire" });
        else leave();
        return done;
      },
    });
    group.signal.addEventListener("abort", close, { once: true });
    if (child !== port) child.onDisconnect.addListener(leave);
    function launch() {
      if (group.signal.aborted || !sessions.has(target)) return;
      control.port1.onmessage = ({ data }) => child.postMessage(data);
      mounts.port1.onmessage = ({ data: mountId }) => {
        if (!z.uuid().safeParse(mountId).success) return;
        void browserMountedDirectory(scope, mountId)
          .then((handle) => mounts.port1.postMessage({ handle, mountId }))
          .catch(() => mounts.port1.postMessage({ mountId }));
      };
      worker = new Worker(
        new URL(
          "../../../packages/browser-edge/src/worker.ts",
          import.meta.url,
        ),
        { type: "module", name: "Morphz Browser Edge" },
      );
      worker.onerror = leave;
      worker.onmessage = ({ data }) => {
        if (data.state === "error" || data.state === "retired") return leave();
        if (draining) return;
        if (data.state === "ready") {
          disconnectButton.textContent =
            sessions.size > 1 ? "断开此浏览器的全部工作区" : "断开并关闭";
          retries = 0;
          child.postMessage({ ready: true });
          status(
            "浏览器工作区已连接",
            sessions.size > 1
              ? `此固定页连接了 ${sessions.size} 个会话的工作区。断开会同时停止这些会话的网页控制。`
              : binding.profile_id
                ? "可以关闭对话页。重启浏览器会恢复最近连接的工作区。关闭这个固定标签页即可断开。"
                : "可以关闭对话页。保留这个标签页，Morphz 就能继续访问当前会话的工作区和你授权的网站。",
          );
        } else if (!ending && sessions.size === 1)
          status("连接暂时中断", "正在等待当前执行节点重新连接。");
      };
      worker.postMessage(
        {
          scope,
          binding,
          csrfToken,
          mounts: mounts.port2,
          extension: control.port2,
        },
        [mounts.port2, control.port2],
      );
    }
    child.onMessage.addListener((input) => {
      if (!sessions.has(target)) return;
      if (!worker) {
        const confirmed = extensionBinding.safeParse(input).data;
        if (
          confirmed?.binding.node_id !== target ||
          confirmed.scope !== scope ||
          confirmed.binding.profile_id !== binding.profile_id
        )
          return leave();
        return launch();
      }
      if ((input as { disconnected?: boolean })?.disconnected) return leave();
      control.port1.postMessage(input);
    });
    if (child === port) launch();
  }
  let queue = Promise.resolve();
  port.onMessage.addListener((input) => {
    if (group.signal.aborted || (initial && !initial.binding.profile_id))
      return;
    if ((input as { retireAll?: boolean })?.retireAll) {
      draining = true;
      stopped = true;
      disconnectButton.disabled = true;
      status("正在断开工作区", "正在等待已开始的操作完成…");
      void Promise.all([...sessions.values()].map((s) => s.retire())).then(
        () => {
          if (!group.signal.aborted) port.postMessage({ leave: true });
        },
      );
      return;
    }
    const touch = (input as { prioritize?: string })?.prioritize;
    if (touch && initial?.binding.profile_id) {
      const session = sessions.get(touch);
      if (session) {
        sessions.delete(touch);
        sessions.set(touch, session);
      }
      return;
    }
    queue = queue
      .then(() => start(extensionBinding.parse(input)))
      .catch(() => {
        if (group.signal.aborted) return;
        // Retry only the verified document handshake, never a command.
        stop();
        port.disconnect();
        reconnect();
      });
  });
  window.addEventListener(
    "pagehide",
    () => {
      stopped = true;
      stop();
      port.disconnect();
    },
    { once: true, signal: group.signal },
  );
}
disconnectButton.onclick = () => {
  stopped = true;
  // The extension clears its durable enrollment before closing the tab.
  if (current)
    current.postMessage(
      profileMode ? { requestDisconnect: true } : { leave: true },
    );
  else window.close();
};
connect();
