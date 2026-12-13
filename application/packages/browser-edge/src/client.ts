import {
  browserEdgeBinding,
  type BrowserEdgeBinding,
  type BrowserWorkspaceFile,
  browserWorkspaceEntries,
  type BrowserWorkspaceSelection,
  type ExecutionFile,
} from "../../core/src/execution-files.js";
import type { SessionEvaluationDefaults } from "../../core/src/session-evaluation.js";
import {
  browserIdentity,
  browserMountedDirectory,
  browserSessionBinding,
} from "./identity.js";
import {
  browserDisplayName,
  browserNicknameKey,
  browserNicknameLimit,
  detectBrowser,
  readBrowserNickname,
} from "./presentation.js";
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

type WorkerState = "ready" | "offline" | "error";
type BrowserConnection = {
  scope: string;
  binding: BrowserEdgeBinding;
  control?: boolean;
  worker: Worker;
  mounts: MessagePort;
  state: WorkerState;
  changes: EventTarget;
  message?: string;
};

export class BrowserEdgeClient {
  private readonly workers = new Map<string, BrowserConnection>();
  private readonly draining = new Set<BrowserConnection>();
  private selected?: { scope?: string };
  private readonly enrollments = new Map<string, Promise<BrowserWorkerStart>>();
  private readonly lifetime = new AbortController();
  private readonly mountedHandles = new Map<
    string,
    FileSystemDirectoryHandle
  >();

  bindingFor(targetId: string) {
    return this.workers.get(targetId)?.binding;
  }

  // This tab only owns the visible workspace. A paired connector or another
  // tab may still serve the previous workspace independently. Don't let old
  // followers reacquire the lock and accumulate a notification stream per
  // conversation once the extension releases them.
  activateWorkspace(scope: string | undefined) {
    this.selected = { scope };
    for (const [id, connection] of this.workers) {
      if (connection.scope === scope) continue;
      this.workers.delete(id);
      this.draining.add(connection);
      connection.worker.postMessage({ type: "retire" });
    }
  }

  close() {
    this.lifetime.abort();
    for (const { worker, mounts } of [
      ...this.workers.values(),
      ...this.draining,
    ]) {
      mounts.close();
      worker.terminate();
    }
    this.workers.clear();
    this.draining.clear();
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
    if (this.selected && this.selected.scope !== input.scope)
      throw new Error("当前会话已切换，原浏览器工作区已保留。");
    await this.waitUntilReady(this.connection(input));
    if (preferAsDefault)
      await this.enroll(conversation, scope, csrfToken, true);
    return input.binding.target_id;
  }

  async bind(
    conversation: BrowserConversation,
    files: BrowserWorkspaceFile[],
    csrfToken: string,
    workspace?: BrowserWorkspaceSelection | BrowserWorkspaceSelection[],
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ): Promise<ExecutionFile[]> {
    const targetId = await this.connect(
      conversation,
      csrfToken,
      false,
      initialSessionEvaluation,
    );
    const references: ExecutionFile[] = files.map((file) => ({
      ...file,
      kind: "browser",
      targetId,
    }));
    for (const entry of browserWorkspaceEntries(workspace))
      references.push({ ...entry, kind: "browser-workspace", targetId });
    return references;
  }

  async setNickname(
    conversation: BrowserConversation,
    csrfToken: string,
    value: string,
    connected: boolean,
  ) {
    this.lifetime.signal.throwIfAborted();
    const nickname = value.trim();
    if (nickname.length > browserNicknameLimit || /\p{Cc}/u.test(nickname))
      throw new Error(
        `名称最多 ${browserNicknameLimit} 个字符，请使用单行文字。`,
      );
    const key = browserNicknameKey(conversation);
    localStorage.setItem(key, nickname);
    window.dispatchEvent(new StorageEvent("storage", { key }));
    // Naming a draft is a browser preference. Only publish when this browser
    // already has a target for the conversation.
    if (connected) {
      try {
        await this.enroll(
          conversation,
          browserWorkspaceScope(conversation),
          csrfToken,
        );
      } catch {
        throw new Error(
          "名称已保存在当前浏览器，暂时没有同步到此对话。请重试。",
        );
      }
    }
  }

  private async enroll(
    conversation: BrowserConversation,
    scope: string,
    csrfToken: string,
    preferAsDefault = false,
    initialSessionEvaluation?: SessionEvaluationDefaults,
  ) {
    // Tabs in a profile share its nickname. Serialize publication for the
    // same target so a delayed bind cannot restore a preceding nickname.
    return navigator.locks.request(
      `morphz-browser-edge-enroll:${scope}`,
      { signal: this.lifetime.signal },
      () =>
        this.provision(
          conversation,
          scope,
          csrfToken,
          preferAsDefault,
          initialSessionEvaluation,
        ),
    );
  }

  private async provision(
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
        profilePublicKey: identity.profilePublicKey,
        profileSignature: identity.profileSignature,
        displayName: browserDisplayName(
          detectBrowser().name,
          readBrowserNickname(browserNicknameKey(conversation)),
        ),
        updateDisplayName: true,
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
      scope: input.scope,
      binding: input.binding,
      worker,
      mounts: mounts.port1,
      state: "offline",
      changes: new EventTarget(),
    };
    const update = (state: WorkerState, message?: string) => {
      connection.state = state;
      connection.message = message;
      if (state === "error") {
        if (this.workers.get(id) === connection) this.workers.delete(id);
        this.draining.delete(connection);
        mounts.port1.close();
        worker.terminate();
      }
      connection.changes.dispatchEvent(new Event("change"));
    };
    worker.onmessage = ({
      data,
    }: MessageEvent<{
      state: WorkerState | "retired";
      message?: string;
      control?: boolean;
    }>) => {
      if (this.lifetime.signal.aborted) return;
      if (data.state === "retired") {
        update("error", "当前会话已切换，原浏览器工作区已保留。");
        return;
      }
      if (this.draining.has(connection)) return;
      const changed =
        data.state === "ready" &&
        connection.control !== undefined &&
        connection.control !== data.control;
      if (data.state === "ready") connection.control = data.control;
      update(data.state, data.message);
      if (changed)
        window.dispatchEvent(new Event("morphz:execution-targets-changed"));
    };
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
