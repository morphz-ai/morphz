import {
  browserEdgeBinding,
  type BrowserWorkspaceFile,
  type BrowserWorkspaceSelection,
  type ExecutionFile,
} from "../../core/src/execution-files.js";
import type { SessionEvaluationDefaults } from "../../core/src/session-evaluation.js";
import {
  browserIdentity,
  browserMountedDirectory,
  browserSessionBinding,
} from "./identity.js";
import type { BrowserWorkerStart } from "./worker.js";

export type BrowserConversation = {
  centerId: string;
  principalId: string;
  projectId: string;
  conversationId: string;
  firstInputId?: string;
};

export function browserWorkspaceScope(conversation: BrowserConversation) {
  return JSON.stringify([
    conversation.centerId,
    conversation.principalId,
    conversation.projectId,
    conversation.conversationId,
  ]);
}

function browserName() {
  const agent = navigator.userAgent;
  const browser = /Edg(?:A|iOS)?\//u.test(agent)
    ? "Edge"
    : /Firefox\/|FxiOS\//u.test(agent)
      ? "Firefox"
      : /Chrome\/|CriOS\//u.test(agent)
        ? "Chrome"
        : /Safari\//u.test(agent)
          ? "Safari"
          : "浏览器";
  const device = /iPhone/u.test(agent)
    ? "iPhone"
    : /iPad/u.test(agent) ||
        (/Macintosh/u.test(agent) && navigator.maxTouchPoints > 1)
      ? "iPad"
      : /Android/u.test(agent)
        ? "Android"
        : /Macintosh/u.test(agent)
          ? "Mac"
          : /Windows/u.test(agent)
            ? "Windows"
            : /Linux/u.test(agent)
              ? "Linux"
              : null;
  return device ? `${browser} · ${device}` : browser;
}

type WorkerState = "ready" | "offline" | "error";
type BrowserConnection = {
  worker: Worker;
  mounts: MessagePort;
  state: WorkerState;
  changes: EventTarget;
  message?: string;
};

export class BrowserEdgeClient {
  private readonly workers = new Map<string, BrowserConnection>();
  private readonly enrollments = new Map<string, Promise<BrowserWorkerStart>>();
  private readonly lifetime = new AbortController();
  private readonly mountedHandles = new Map<
    string,
    FileSystemDirectoryHandle
  >();

  close() {
    this.lifetime.abort();
    for (const { worker, mounts } of this.workers.values()) {
      mounts.close();
      worker.terminate();
    }
    this.workers.clear();
    this.enrollments.clear();
    this.mountedHandles.clear();
  }

  async mount(
    scope: string,
    mountId: string,
    directory: FileSystemDirectoryHandle,
  ) {
    await browserMountedDirectory(scope, mountId, directory);
    this.lifetime.signal.throwIfAborted();
    this.mountedHandles.set(JSON.stringify([scope, mountId]), directory);
  }

  async connect(
    conversation: BrowserConversation,
    csrfToken: string,
    preferAsDefault = false,
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ) {
    const scope = browserWorkspaceScope(conversation);
    let pending = this.enrollments.get(scope);
    if (!pending) {
      pending = this.enroll(
        conversation,
        scope,
        csrfToken,
        false,
        initialSessionEvaluation,
      ).finally(() => this.enrollments.delete(scope));
      this.enrollments.set(scope, pending);
    }
    const input = await pending;
    await this.waitUntilReady(this.connection(input));
    if (preferAsDefault)
      await this.enroll(conversation, scope, csrfToken, true);
    return input.binding.target_id;
  }

  async bind(
    conversation: BrowserConversation,
    files: BrowserWorkspaceFile[],
    csrfToken: string,
    workspace?: BrowserWorkspaceSelection,
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ): Promise<ExecutionFile[]> {
    const targetId = await this.connect(
      conversation,
      csrfToken,
      Boolean(conversation.firstInputId),
      initialSessionEvaluation,
    );
    const references: ExecutionFile[] = files.map((file) => ({
      ...file,
      kind: "browser",
      targetId,
    }));
    if (workspace)
      references.push({ ...workspace, kind: "browser-workspace", targetId });
    return references;
  }

  private async enroll(
    conversation: BrowserConversation,
    scope: string,
    csrfToken: string,
    preferAsDefault = false,
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(15_000),
      this.lifetime.signal,
    ]);
    const identity = await browserIdentity(scope);
    signal.throwIfAborted();
    const response = await fetch("/api/platform/browser-edge/bind", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-morphz-token": csrfToken,
      },
      body: JSON.stringify({
        projectId: conversation.projectId,
        conversationId: conversation.conversationId,
        firstInputId: conversation.firstInputId,
        publicKey: identity.publicKey,
        displayName: browserName(),
        ...(initialSessionEvaluation ? { initialSessionEvaluation } : {}),
        ...(preferAsDefault ? { preferAsDefault: true } : {}),
      }),
      credentials: "same-origin",
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as {
        message?: string;
      } | null;
      throw new Error(
        detail?.message ?? "浏览器执行节点尚不可用。文件已保留。",
      );
    }
    const binding = browserEdgeBinding.parse(await response.json());
    signal.throwIfAborted();
    await browserSessionBinding(scope, binding);
    return { scope, binding, csrfToken };
  }

  private waitUntilReady(connection: BrowserConnection) {
    if (connection.state === "ready") return Promise.resolve();
    const lifetime = this.lifetime.signal;
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        lifetime.removeEventListener("abort", aborted);
        connection.changes.removeEventListener("change", changed);
        if (error) reject(error);
        else resolve();
      };
      const changed = () => {
        if (connection.state === "ready") finish();
        if (connection.state === "error") finish(new Error(connection.message));
      };
      const aborted = () => finish(new Error("当前登录已变化。文件已保留。"));
      const timeout = setTimeout(
        () => finish(new Error("浏览器执行节点连接超时。文件已保留，请重试。")),
        15_000,
      );
      lifetime.addEventListener("abort", aborted, { once: true });
      connection.changes.addEventListener("change", changed);
      if (lifetime.aborted) aborted();
      else changed();
    });
  }

  private connection(input: BrowserWorkerStart) {
    this.lifetime.signal.throwIfAborted();
    const id = input.binding.node_id;
    const existing = this.workers.get(id);
    if (existing) return existing;
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
      name: "Morphz Browser Edge",
    });
    const mounts = new MessageChannel();
    const connection: BrowserConnection = {
      worker,
      mounts: mounts.port1,
      state: "offline",
      changes: new EventTarget(),
    };
    const update = (state: WorkerState, message?: string) => {
      connection.state = state;
      connection.message = message;
      if (state === "error") {
        this.workers.delete(id);
        mounts.port1.close();
        worker.terminate();
      }
      connection.changes.dispatchEvent(new Event("change"));
    };
    worker.onmessage = ({
      data,
    }: MessageEvent<{ state: WorkerState; message?: string }>) =>
      update(data.state, data.message);
    worker.onerror = () =>
      update("error", "浏览器执行服务无法启动。文件已保留。");
    mounts.port1.onmessage = ({ data: mountId }: MessageEvent<unknown>) => {
      if (typeof mountId !== "string" || !/^[0-9a-f-]{36}$/u.test(mountId))
        return;
      // Chromium can restore a picked handle on the document which holds
      // the browser's permission. The FileSystem handle itself crosses to
      // the worker with structured cloning, without copying any file bytes.
      void Promise.resolve(
        this.mountedHandles.get(JSON.stringify([input.scope, mountId])) ??
          browserMountedDirectory(input.scope, mountId),
      )
        .then((handle) => {
          if (!this.lifetime.signal.aborted)
            mounts.port1.postMessage({ mountId, handle });
        })
        .catch(() => mounts.port1.postMessage({ mountId }));
    };
    this.workers.set(id, connection);
    worker.postMessage({ ...input, mounts: mounts.port2 }, [mounts.port2]);
    return connection;
  }
}
