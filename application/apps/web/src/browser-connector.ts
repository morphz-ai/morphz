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
const status = (heading: string, desc: string) => {
  title.textContent = heading;
  copy.textContent = desc;
};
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
  const port = (current = chrome.runtime.connect(id, {
    name: "workspace-" + key,
  }));
  let worker: Worker | undefined;
  let linked = false;
  const control = new MessageChannel();
  const mounts = new MessageChannel();
  const abort = new AbortController();
  function stop() {
    abort.abort();
    worker?.terminate();
    control.port1.close();
    mounts.port1.close();
    if (port === current) current = undefined;
  }
  function fail() {
    stopped = true;
    stop();
    port.disconnect();
    status("连接已暂停", "请确认当前账号和会话，再从浏览器工具栏重新连接。");
  }
  port.onDisconnect.addListener(() => {
    stop();
    if (stopped) return;
    if (++retries > 4) return fail();
    status("正在恢复连接", "恢复后先核对任务进度，已提交的操作不会自动重发。");
    setTimeout(connect, 500 * 2 ** retries);
  });
  port.onMessage.addListener((input) => {
    if (abort.signal.aborted) return;
    if (linked) {
      if ((input as { disconnected?: boolean })?.disconnected) return fail();
      control.port1.postMessage(input);
      return;
    }
    linked = true;
    void (async () => {
      const { scope, binding } = extensionBinding.parse(input);
      const known = await browserSessionBinding(scope);
      if (known?.node_id !== binding.node_id) throw new Error();
      const response = await fetch("/api/platform/bootstrap", {
        redirect: "error",
        cache: "no-store",
        credentials: "same-origin",
        signal: abort.signal,
      });
      if (!response.ok) throw new Error();
      const boot = await response.json();
      const [center, principal] = JSON.parse(scope);
      if (
        !boot.capabilities?.browserEdge ||
        !boot.csrfToken ||
        boot.centerId !== center ||
        boot.principalId !== principal
      )
        throw new Error();
      abort.signal.throwIfAborted();
      control.port1.onmessage = ({ data }) => port.postMessage(data);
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
      worker.onerror = fail;
      worker.onmessage = ({ data }) => {
        if (data.state === "error") return fail();
        if (data.state === "ready") {
          retries = 0;
          port.postMessage({ ready: true });
          status(
            "浏览器工作区已连接",
            "可以关闭对话页。保留这个标签页，Morphz 就能继续访问当前会话的工作区和你授权的网站。",
          );
        } else status("连接暂时中断", "正在等待当前执行节点重新连接。");
      };
      worker.postMessage(
        {
          scope,
          binding,
          csrfToken: boot.csrfToken,
          mounts: mounts.port2,
          extension: control.port2,
        },
        [mounts.port2, control.port2],
      );
    })().catch(() => {
      if (!abort.signal.aborted) fail();
    });
  });
  window.addEventListener(
    "pagehide",
    () => {
      stopped = true;
      stop();
      port.disconnect();
    },
    { once: true, signal: abort.signal },
  );
}
document.querySelector("button")!.onclick = () => {
  stopped = true;
  current?.postMessage({ leave: true });
  window.close();
};
connect();
