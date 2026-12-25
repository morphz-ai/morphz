import {
  appPrivateStoreApplicationRoutes,
  cognitiveAppSdkApplicationRoutes,
  sharingApplicationRoutes,
} from "./sharing.js";
import {
  ApplicationRequestError,
  runtimeNavigationRequestSchema,
  cognitiveAppApplicationRoute,
  type ApplicationMethod,
  type ApplicationCallOptions as CallOptions,
} from "./application-api.js";
import { parseCognitiveAppRequest } from "./cognitive-app-api.js";
import {
  parseCognitiveAppViewRequest,
  parseCognitiveAppViewResponse,
  type CognitiveAppViewMethod,
} from "./cognitive-app-view-api.js";
import {
  cognitiveAppViewApplicationRoute,
  type CognitiveAppViewApplicationMethod,
  type CognitiveAppViewApplicationRequest,
  type CognitiveAppViewApplicationResponse,
} from "./cognitive-app-view-methods.js";
import {
  SESSION_TARGET_FILE_MAX_BYTES,
  readNativeLocation,
  largeSessionFile,
  sessionTargetFileReadSchema,
  type SessionTargetFileResult,
} from "./session-target-files.js";
export { ApplicationRequestError } from "./application-api.js";
export type { ApplicationCallOptions as CallOptions } from "./application-api.js";

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("应用参数无效。");
  return value as Record<string, unknown>;
}
function binary(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value;
  if (value instanceof Uint8Array) return new Uint8Array(value).buffer;
  throw new Error("需要二进制内容。");
}
async function receiveSessionFile(
  response: Response,
): Promise<SessionTargetFileResult> {
  const fail = () =>
    new ApplicationRequestError(
      503,
      "文件传输与读取回执不一致。",
      "file_receipt_mismatch",
    );
  const decode = (name: string, fallback: string) => {
    const raw = response.headers.get(name);
    if (!raw) return fallback;
    try {
      return decodeURIComponent(raw);
    } catch {
      throw fail();
    }
  };
  const sizeHeader = response.headers.get("X-Morphz-File-Size");
  const size = Number(sizeHeader);
  const sha256 = response.headers.get("X-Morphz-File-Sha256");
  if (
    sizeHeader === null ||
    !/^\d+$/.test(sizeHeader) ||
    !Number.isSafeInteger(size) ||
    size > SESSION_TARGET_FILE_MAX_BYTES ||
    !sha256 ||
    !/^[a-f0-9]{64}$/.test(sha256)
  ) {
    await response.body?.cancel().catch(() => {});
    throw fail();
  }
  const bytes = new Uint8Array(size);
  const reader = response.body?.getReader();
  let offset = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > size - offset) {
          await reader.cancel().catch(() => {});
          throw fail();
        }
        bytes.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (offset !== size) throw fail();
  return {
    name: decode("X-Morphz-File-Name", "file"),
    resolvedPath: decode("X-Morphz-File-Path", ""),
    targetId: decode("X-Morphz-File-Target-Id", "unknown"),
    targetName: decode("X-Morphz-File-Target-Name", "未知节点"),
    sha256,
    sizeBytes: size,
    mediaType: decode("X-Morphz-File-Media-Type", "application/octet-stream"),
    bytes,
  };
}
const query = (data: Record<string, unknown>) =>
  new URLSearchParams(
    Object.entries(data)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
const executionReadQuery = (value: unknown) => {
  const scope = fields(value);
  return {
    ...scope,
    ...(scope.runtime ? { runtime: JSON.stringify(scope.runtime) } : {}),
  };
};
const projectPathId = (value: unknown) => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(value))
    throw new ApplicationRequestError(400, "项目标识无效。", "invalid");
  return encodeURIComponent(value);
};
const taskPathId = (value: unknown) => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(value))
    throw new ApplicationRequestError(400, "事项标识无效。", "invalid");
  return encodeURIComponent(value);
};
const contentPathId = (value: unknown) => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(value))
    throw new ApplicationRequestError(400, "内容标识无效。", "invalid");
  return encodeURIComponent(value);
};

const transientCloudErrorCodes = new Set([
  "runtime_parking",
  "cloud_runtime_unavailable",
  "edge_runtime_sleeping",
  "runtime_not_ready",
  "workspace_not_ready",
  "workspace_not_running",
  "workspace_admission_unavailable",
  "workspace_service_unavailable",
  "workspace_unavailable",
  "workspace_response_lost",
  "runtime_response_lost",
  "storage_busy",
]);

async function parseApplicationFailure(response: Response): Promise<{
  message: string;
  code: string | undefined;
  details?: unknown;
}> {
  let message =
    response.status === 401 ? "登录状态已失效，请重新登录。" : "请求失败。";
  let code: string | undefined;
  let details: unknown;
  try {
    const failure = (await response.json()) as {
      message?: unknown;
      code?: unknown;
      error?: unknown;
      details?: unknown;
    };
    const nestedError =
      failure?.error && typeof failure.error === "object"
        ? (failure.error as { code?: unknown; message?: unknown; details?: unknown })
        : null;
    if (typeof failure?.code === "string") code = failure.code;
    else if (typeof nestedError?.code === "string") code = nestedError.code;
    else if (typeof failure?.error === "string") code = failure.error;

    if (typeof failure?.message === "string" && failure.message.trim()) {
      message = failure.message;
    } else if (
      typeof nestedError?.message === "string" &&
      nestedError.message.trim()
    ) {
      message = nestedError.message;
    }
    details = failure?.details ?? nestedError?.details;
  } catch {}
  if (code && transientCloudErrorCodes.has(code)) {
    message = "云端工作空间正在唤醒中，请稍候重试。";
  }
  return { message, code, ...(details === undefined ? {} : { details }) };
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Only new window replies use this fixed bounded UTF-8 carrier. Legacy/domain
 * HTTP response semantics stay unchanged; UI HTML retains its own 1 MB limit. */
async function viewResponse(
  response: Response,
  method: CognitiveAppViewMethod,
  active: () => void,
) {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      response.headers.get("content-type") ?? "",
    )
  )
    throw new Error("Invalid window response.");
  const limit = method === "readUi" ? 8 * 1024 * 1024 : 512 * 1024;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing window response.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      active();
      const chunk = await reader.read();
      active();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new Error("Window response exceeds carrier.");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  active();
  return parseCognitiveAppViewResponse(
    method,
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
  );
}

/** HTTP is one adapter for logical application calls, used by Web and remote Desktop. */
export class HttpApplicationClient {
  private epoch = 0;
  private readonly inflightGets = new Map<
    string,
    {
      promise: Promise<Response>;
      pendingHeaders: number;
      activeUsers: number;
      controller: AbortController;
    }
  >();
  constructor(
    private origin = "",
    private request: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {}

  private requestGetShared(
    dedupKey: string,
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal | undefined,
    epoch: number,
  ): Promise<{ response: Response; release: () => void }> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    }
    let entry = this.inflightGets.get(dedupKey);
    if (!entry) {
      const controller = new AbortController();
      const created = {
        promise: undefined as unknown as Promise<Response>,
        pendingHeaders: 0,
        activeUsers: 0,
        controller,
      };
      created.promise = (async () => {
        try {
          let response = await this.request(url, {
            method: "GET",
            headers,
            signal: controller.signal,
            credentials: "include",
            redirect: "error",
            cache: "no-store",
          });
          if (
            !response.ok &&
            (response.status === 502 || response.status === 503) &&
            !controller.signal.aborted &&
            epoch === this.epoch
          ) {
            const probe = await parseApplicationFailure(response.clone());
            if (probe.code && transientCloudErrorCodes.has(probe.code)) {
              await waitAbortable(1200, controller.signal);
              if (epoch === this.epoch && !controller.signal.aborted) {
                response = await this.request(url, {
                  method: "GET",
                  headers,
                  signal: controller.signal,
                  credentials: "include",
                  redirect: "error",
                  cache: "no-store",
                });
              }
            }
          }
          return response;
        } finally {
          if (this.inflightGets.get(dedupKey) === created) {
            this.inflightGets.delete(dedupKey);
          }
        }
      })();
      entry = created;
      this.inflightGets.set(dedupKey, entry);
    }
    const current = entry;
    current.pendingHeaders += 1;
    current.activeUsers += 1;
    return new Promise<{ response: Response; release: () => void }>(
      (resolve, reject) => {
        let headerSettled = false;
        let released = false;
        let resolvedPromise = false;
        let callerResponse: Response | undefined;
        const cleanup = () => {
          signal?.removeEventListener("abort", onAbort);
        };
        const release = () => {
          if (released) return;
          released = true;
          cleanup();
          current.activeUsers -= 1;
        };
        const onAbort = () => {
          if (released) return;
          released = true;
          cleanup();
          if (!headerSettled) {
            headerSettled = true;
            current.pendingHeaders -= 1;
          }
          current.activeUsers -= 1;
          if (current.activeUsers <= 0) {
            if (this.inflightGets.get(dedupKey) === current) {
              this.inflightGets.delete(dedupKey);
            }
            current.controller.abort(signal?.reason);
          } else if (callerResponse) {
            void callerResponse.body?.cancel(signal?.reason).catch(() => {});
          }
          if (!resolvedPromise) {
            reject(
              signal?.reason ?? new DOMException("Aborted", "AbortError"),
            );
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        current.promise.then(
          (res) => {
            if (headerSettled) return;
            headerSettled = true;
            current.pendingHeaders -= 1;
            callerResponse = current.pendingHeaders > 0 ? res.clone() : res;
            resolvedPromise = true;
            resolve({ response: callerResponse, release });
          },
          (err) => {
            if (headerSettled) return;
            headerSettled = true;
            current.pendingHeaders -= 1;
            release();
            reject(err);
          },
        );
      },
    );
  }
  call<M extends CognitiveAppViewApplicationMethod>(
    method: M,
    params: CognitiveAppViewApplicationRequest<M>,
    options?: CallOptions,
  ): Promise<CognitiveAppViewApplicationResponse<M>>;
  call(
    method: ApplicationMethod,
    params?: unknown,
    options?: CallOptions,
  ): Promise<unknown>;
  async call(
    method: ApplicationMethod,
    params?: unknown,
    options: CallOptions = {},
  ): Promise<unknown> {
    const cognitive = cognitiveAppApplicationRoute(method);
    const view = cognitiveAppViewApplicationRoute(method);
    const guarded = cognitive || view;
    let originalCommandId: string | undefined;
    if (cognitive) {
      try {
        params = parseCognitiveAppRequest(cognitive.method, params);
      } catch {
        throw new ApplicationRequestError(400, "请求格式无效。", "invalid");
      }
      if (
        params &&
        typeof params === "object" &&
        "commandId" in params &&
        typeof params.commandId === "string"
      )
        originalCommandId = params.commandId;
    }
    if (view) {
      try {
        params = parseCognitiveAppViewRequest(view.method, params);
      } catch {
        throw new ApplicationRequestError(400, "请求格式无效。", "invalid");
      }
      if (
        params &&
        typeof params === "object" &&
        "commandId" in params &&
        typeof params.commandId === "string"
      )
        originalCommandId = params.commandId;
    }
    if (method === "login" || method === "logout") {
      this.epoch++;
      this.inflightGets.clear();
    }
    const epoch = this.epoch;
    let path: string,
      data: BodyInit | undefined,
      verb = "GET",
      wav = false,
      avatarBytes = false,
      sessionFileRequest: ReturnType<typeof sessionTargetFileReadSchema.parse> | undefined;
    const headers: Record<string, string> = {};
    const post = (value?: unknown) => {
      verb = "POST";
      if (value !== undefined) {
        headers["Content-Type"] = "application/json";
        data = JSON.stringify(value);
      }
    };
    switch (method) {
      case "cognitive-app-views.locate":
      case "cognitive-app-views.launch":
      case "cognitive-app-views.bind":
      case "cognitive-app-views.read":
      case "cognitive-app-views.read-ui":
      case "cognitive-app-views.save":
      case "cognitive-app-views.close":
        path = view!.path;
        post(params);
        break;
      case "cognitive-apps.list":
      case "cognitive-apps.describe":
      case "cognitive-apps.install":
      case "cognitive-apps.grant":
      case "cognitive-apps.connect":
      case "cognitive-apps.connection-state":
      case "cognitive-apps.invoke":
      case "cognitive-apps.read-object":
      case "cognitive-apps.command-status":
      case "cognitive-apps.recover":
      case "cognitive-apps.uninstall":
        path = cognitive!.path;
        post(params);
        break;
      case "platform.bootstrap": {
        path = "/api/platform/bootstrap";
        if (params && typeof params === "object") {
          const p = params as {
            includeStartup?: unknown;
            projectId?: unknown;
            conversationId?: unknown;
          };
          if (p.includeStartup === true) {
            headers["X-Morphz-Startup"] = "1";
            if (
              typeof p.projectId === "string" &&
              p.projectId &&
              typeof p.conversationId === "string" &&
              p.conversationId
            ) {
              path +=
                "?" +
                query({
                  projectId: p.projectId,
                  conversationId: p.conversationId,
                });
            }
          }
        }
        break;
      }
      case "profile.read":
        path = "/api/profile";
        break;
      case "web-search-settings.read":
        path = "/api/platform/web-search-settings";
        break;
      case "web-search-settings.update":
        path = "/api/platform/web-search-settings";
        post(params);
        break;
      case "profile.update":
        path = "/api/profile";
        post(params);
        break;
      case "profile.avatar.clear":
        path = "/api/profile/avatar/clear";
        post(params);
        break;
      case "profile.avatar.set": {
        const p = fields(params),
          { data: bytes, ...metadata } = p;
        path = "/api/profile/avatar?" + query(metadata);
        post();
        data = binary(bytes);
        headers["Content-Type"] = "application/octet-stream";
        break;
      }
      case "profile.avatar.read":
        path = "/api/profile/avatar?" + query(fields(params));
        avatarBytes = true;
        break;
      case "session-files.read": {
        path = "/api/session-files/read";
        sessionFileRequest = sessionTargetFileReadSchema.parse(params);
        const { localOpenTargetId, ...scope } = sessionFileRequest;
        if (localOpenTargetId)
          headers["X-Morphz-Local-Open-Target"] = localOpenTargetId;
        post(scope);
        break;
      }
      case "runtime.snapshot":
        path = "/api/platform/runtime-snapshot";
        break;
      case "runtime.navigation": {
        const p = runtimeNavigationRequestSchema.parse(params ?? {});
        path = "/api/platform/runtime-navigation";
        const paramsQuery = query({
          ...(p.projectId && p.conversationId
            ? {
                projectId: projectPathId(p.projectId),
                conversationId: projectPathId(p.conversationId),
              }
            : {}),
          refreshActivity: p.refreshActivity,
          activityCursor: p.activityCursor,
          loadMoreApprovals: p.loadMoreApprovals,
        });
        if (paramsQuery) path += "?" + paramsQuery;
        break;
      }
      case "login":
        path = "/api/identity/login";
        post(params);
        break;
      case "logout":
        path = "/api/identity/logout";
        post();
        break;
      case "bookmarks.list":
        path = "/api/bookmarks?" + query(fields(params ?? {}));
        break;
      case "bookmarks.command":
        path = "/api/bookmarks/commands";
        post(params);
        break;
      case "apps.list":
        path = "/api/platform/apps";
        break;
      case "apps.install":
        path = "/api/platform/apps/install";
        post(params);
        break;
      case "apps.uninstall":
        path = "/api/platform/apps/uninstall";
        post(params);
        break;
      case "app-views.list":
        path = "/api/platform/app-views";
        break;
      case "app-views.launch":
      case "app-views.save":
      case "app-views.close":
        path = "/api/platform/app-views/" + method.slice("app-views.".length);
        post(params);
        break;
      case "spaces.ensure":
        path = "/api/platform/spaces/ensure";
        post();
        break;
      case "projects.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/projects?" +
          query({
            status: p.status,
            limit: p.limit,
            afterUpdatedAt: after.updatedAt,
            afterProjectId: after.projectId,
          });
        break;
      }
      case "projects.get": {
        const p = fields(params ?? {});
        path = `/api/platform/projects/${projectPathId(p.projectId)}`;
        break;
      }
      case "projects.overview": {
        const p = fields(params ?? {});
        path = `/api/platform/projects/${projectPathId(p.projectId)}/overview`;
        break;
      }
      case "projects.understanding": {
        const p = fields(params ?? {});
        path =
          `/api/platform/projects/${projectPathId(p.projectId)}/understanding?` +
          query({ revision: p.revision });
        break;
      }
      case "projects.create":
        path = "/api/platform/projects";
        post(params);
        break;
      case "projects.rename":
        path = "/api/platform/projects/rename";
        post(params);
        break;
      case "projects.update":
        path = "/api/platform/projects/update";
        post(params);
        break;
      case "projects.state":
        path = "/api/platform/projects/state";
        post(params);
        break;
      case "projects.app-links.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          `/api/platform/projects/${projectPathId(p.projectId)}/app-links?` +
          query({
            appId: p.appId,
            limit: p.limit,
            afterUpdatedAt: after.updatedAt,
            afterLinkId: after.linkId,
          });
        break;
      }
      case "projects.app-links.upsert":
        path = "/api/platform/projects/app-links";
        post(params);
        break;
      case "projects.app-links.remove":
        path = "/api/platform/projects/app-links/remove";
        post(params);
        break;
      case "conversations.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          `/api/platform/projects/${projectPathId(p.projectId)}/conversations?` +
          query({
            archived: p.archived,
            limit: p.limit,
            afterUpdatedAt: after.updatedAt,
            afterConversationId: after.conversationId,
          });
        break;
      }
      case "conversations.navigation": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/conversations/navigation?" +
          query({
            limit: p.limit,
            afterUpdatedAt: after.updatedAt,
            afterConversationId: after.conversationId,
          });
        break;
      }
      case "conversations.update":
        path = "/api/platform/conversations/update";
        post(params);
        break;
      case "conversations.history": {
        const p = fields(params ?? {});
        const before = p.before ? fields(p.before) : undefined;
        path =
          `/api/platform/projects/${projectPathId(p.projectId)}` +
          `/conversations/${projectPathId(p.conversationId)}/history` +
          (before || p.limit !== undefined
            ? `?${query({ beforeCreatedAt: before?.createdAt, beforeId: before?.id, limit: p.limit })}`
            : "");
        break;
      }
      case "conversations.search": {
        const p = fields(params ?? {});
        const before = p.before ? fields(p.before) : undefined;
        path =
          `/api/platform/projects/${projectPathId(p.projectId)}/conversations/${projectPathId(p.conversationId)}/search?` +
          query({
            query: p.query,
            beforeCreatedAt: before?.createdAt,
            beforeId: before?.id,
          });
        break;
      }
      case "discussions.list":
      case "discussions.read":
      case "discussions.history":
      case "discussions.message":
        path = `/api/platform/discussions/${method.split(".")[1]}`;
        post(params);
        break;
      case "platform.message":
        path = "/api/platform/messages";
        post(params);
        break;
      case "tasks.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/tasks?" +
          query({
            projectId: p.projectId,
            owner: p.owner,
            assigneeId: p.assigneeId === null ? undefined : p.assigneeId,
            unassigned: p.assigneeId === null ? true : undefined,
            view: p.view,
            execution: p.execution,
            includeSnoozed: p.includeSnoozed,
            search: p.query,
            limit: p.limit,
            afterOrderRank: after.orderRank,
            afterTaskId: after.taskId,
          });
        break;
      }
      case "tasks.counts":
        path = "/api/platform/tasks/counts";
        break;
      case "tasks.get": {
        const p = fields(params ?? {});
        path = `/api/platform/tasks/${taskPathId(p.taskId)}`;
        break;
      }
      case "tasks.create":
        path = "/api/platform/tasks";
        post(params);
        break;
      case "tasks.version": {
        const p = fields(params ?? {});
        path =
          `/api/platform/tasks/${taskPathId(p.taskId)}/version?` +
          query({ revision: p.revision });
        break;
      }
      case "tasks.versions": {
        const p = fields(params ?? {});
        path =
          `/api/platform/tasks/${taskPathId(p.taskId)}/versions?` +
          query({ limit: p.limit, beforeRevision: p.beforeRevision });
        break;
      }
      case "tasks.revise":
        path = "/api/platform/tasks/revise";
        post(params);
        break;
      case "tasks.respond":
        path = "/api/platform/tasks/respond";
        post(params);
        break;
      case "platform.whoami":
        path = "/api/platform/whoami";
        break;
      case "collaborators.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/collaborators?" +
          query({
            status: p.status,
            limit: p.limit,
            afterCreatedAt: after.createdAt,
            afterCollaboratorId: after.collaboratorId,
          });
        break;
      }
      case "collaborators.create":
        path = "/api/platform/collaborators";
        post(params);
        break;
      case "collaborators.update": {
        const { collaboratorId, ...patch } = fields(params ?? {});
        path = `/api/platform/collaborators/${taskPathId(collaboratorId)}/update`;
        post(patch);
        break;
      }
      case "collaborators.revoke": {
        const p = fields(params ?? {});
        path = `/api/platform/collaborators/${taskPathId(p.collaboratorId)}/revoke`;
        post({});
        break;
      }
      case "collaborators.invocations.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        const qs = query({
          conversationId: p.conversationId,
          status: p.status,
          limit: p.limit,
          afterCreatedAt: after.createdAt,
          afterInvocationId: after.invocationId,
        });
        path = p.collaboratorId
          ? `/api/platform/collaborators/${taskPathId(p.collaboratorId)}/invocations?${qs}`
          : `/api/platform/collaborators/invocations?${qs}`;
        break;
      }
      case "collaborators.invocations.cancel": {
        const p = fields(params ?? {});
        path = `/api/platform/collaborators/invocations/${taskPathId(p.invocationId)}/cancel`;
        post({});
        break;
      }
      case "collaborators.invoke": {
        const p = fields(params ?? {});
        path = `/api/platform/collaborators/${taskPathId(p.collaboratorId)}/invoke`;
        post({
          ...(p.conversationId !== undefined
            ? { conversationId: p.conversationId }
            : {}),
          prompt: p.prompt,
          workingDirectory: p.workingDirectory,
          permissionMode: p.permissionMode,
          resumeSessionId: p.resumeSessionId,
        });
        break;
      }
      case "collaborators.sessions.list": {
        const p = fields(params ?? {});
        const qs = query({
          cwd: p.cwd,
          limit: p.limit,
        });
        path =
          `/api/platform/collaborators/${taskPathId(p.collaboratorId)}/sessions` +
          (qs ? `?${qs}` : "");
        break;
      }
      case "collaborators.bridge.status": {
        const p = fields(params ?? {});
        path = `/api/platform/collaborators/${taskPathId(p.collaboratorId)}/bridge-status`;
        break;
      }
      case "api-tokens.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/api-tokens?" +
          query({
            collaboratorId: p.collaboratorId,
            limit: p.limit,
            afterCreatedAt: after.createdAt,
            afterTokenId: after.tokenId,
          });
        break;
      }
      case "api-tokens.create":
        path = "/api/platform/api-tokens";
        post(params);
        break;
      case "api-tokens.revoke": {
        const p = fields(params ?? {});
        path = `/api/platform/api-tokens/${taskPathId(p.tokenId)}/revoke`;
        post({});
        break;
      }
      case "tasks.comment":
        path = "/api/platform/tasks/comment";
        post(params);
        break;
      case "tasks.deliver":
        path = "/api/platform/tasks/deliver";
        post(params);
        break;
      case "tasks.review":
        path = "/api/platform/tasks/review";
        post(params);
        break;
      case "tasks.responses": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          `/api/platform/tasks/${taskPathId(p.taskId)}/responses?` +
          query({
            limit: p.limit,
            afterCreatedAt: after.createdAt,
            afterResponseId: after.responseId,
          });
        break;
      }
      case "tasks.run-trace": {
        const p = fields(params ?? {});
        path =
          `/api/platform/tasks/${taskPathId(p.taskId)}/run-trace?` +
          query({
            runNumber: p.runNumber,
            beforeSequence: p.beforeSequence,
            limit: p.limit,
          });
        break;
      }
      case "tasks.complete":
        path = "/api/platform/tasks/complete";
        post(params);
        break;
      case "tasks.run-request":
        path = "/api/platform/tasks/run-request";
        post(params);
        break;
      case "tasks.order": {
        const p = fields(params ?? {});
        path =
          p.projectId === undefined
            ? "/api/platform/tasks/order"
            : `/api/platform/projects/${projectPathId(p.projectId)}/task-order`;
        break;
      }
      case "tasks.reorder":
        path = "/api/platform/tasks/reorder";
        post(params);
        break;
      case "tasks.reorder-selection":
        path = "/api/platform/tasks/reorder-selection";
        post(params);
        break;
      case "content.list": {
        const p = fields(params ?? {});
        const before = p.before ? fields(p.before) : {};
        path =
          "/api/platform/content?" +
          query({
            projectId: p.projectId,
            contentIds: Array.isArray(p.contentIds)
              ? JSON.stringify(p.contentIds)
              : p.contentIds,
            appObjectIds: Array.isArray(p.appObjectIds)
              ? JSON.stringify(p.appObjectIds)
              : p.appObjectIds,
            appId: p.appId,
            appIds: Array.isArray(p.appIds)
              ? JSON.stringify(p.appIds)
              : p.appIds,
            sourceAppId: p.sourceAppId,
            kind: p.kind,
            kinds: Array.isArray(p.kinds) ? JSON.stringify(p.kinds) : p.kinds,
            availability: p.availability,
            archived: p.archived,
            includeDeleted: p.includeDeleted,
            pinnedOnly: p.pinnedOnly,
            starredOnly: p.starredOnly,
            tag: p.tag,
            tags: Array.isArray(p.tags) ? JSON.stringify(p.tags) : p.tags,
            query: p.query,
            sort: p.sort,
            limit: p.limit,
            beforeKey: before.key,
            beforeContentId: before.contentId,
          });
        break;
      }
      case "references.source":
      case "references.more":
        path = "/api/platform/references/" + (method === "references.source" ? "source?" : "more?") +
          query({ request: JSON.stringify(params) });
        break;
      case "content.deliveries": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/content/deliveries?" +
          query({
            inputIds: Array.isArray(p.inputIds)
              ? JSON.stringify(p.inputIds)
              : p.inputIds,
            limit: p.limit,
            afterCommittedAt: after.committedAt,
            afterCommandId: after.commandId,
          });
        break;
      }
      case "content.counts": {
        const p = fields(params ?? {});
        path =
          "/api/platform/content/counts?" +
          query({
            projectId: p.projectId,
            contentIds: Array.isArray(p.contentIds)
              ? JSON.stringify(p.contentIds)
              : p.contentIds,
            appObjectIds: Array.isArray(p.appObjectIds)
              ? JSON.stringify(p.appObjectIds)
              : p.appObjectIds,
            appId: p.appId,
            appIds: Array.isArray(p.appIds)
              ? JSON.stringify(p.appIds)
              : p.appIds,
            sourceAppId: p.sourceAppId,
            kind: p.kind,
            kinds: Array.isArray(p.kinds) ? JSON.stringify(p.kinds) : p.kinds,
            availability: p.availability,
            archived: p.archived,
            includeDeleted: p.includeDeleted,
            pinnedOnly: p.pinnedOnly,
            starredOnly: p.starredOnly,
            tag: p.tag,
            tags: Array.isArray(p.tags) ? JSON.stringify(p.tags) : p.tags,
            query: p.query,
          });
        break;
      }
      case "content.tags.list": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          "/api/platform/content/tags?" +
          query({
            projectId: p.projectId,
            appId: p.appId,
            appIds: Array.isArray(p.appIds)
              ? JSON.stringify(p.appIds)
              : p.appIds,
            sourceAppId: p.sourceAppId,
            kind: p.kind,
            kinds: Array.isArray(p.kinds) ? JSON.stringify(p.kinds) : p.kinds,
            availability: p.availability,
            archived: p.archived,
            pinnedOnly: p.pinnedOnly,
            starredOnly: p.starredOnly,
            query: p.query,
            limit: p.limit,
            afterTagKey: after.tagKey,
          });
        break;
      }
      case "content.storage-candidates": {
        const p = fields(params ?? {});
        const before = p.before ? fields(p.before) : {};
        path =
          "/api/platform/content/storage-candidates?" +
          query({
            projectId: p.projectId,
            minBytes: p.minBytes,
            olderThanIso: p.olderThanIso,
            maxExcerptChars: p.maxExcerptChars,
            limit: p.limit,
            beforeKey: before.key,
            beforeContentId: before.contentId,
          });
        break;
      }
      case "content.get": {
        const p = fields(params ?? {});
        const qs = query({ includeDeleted: p.includeDeleted });
        path = `/api/platform/content/${contentPathId(p.contentId)}${qs ? `?${qs}` : ""}`;
        break;
      }
      case "content.resolve": {
        const p = fields(params ?? {});
        path =
          "/api/platform/content/resolve?" +
          query({
            appId: p.appId,
            appObjectId: p.appObjectId,
            instanceId: p.instanceId,
          });
        break;
      }
      case "content.move":
        path = "/api/platform/content/move";
        post(params);
        break;
      case "content.move-new-project":
        path = "/api/platform/content/move-new-project";
        post(params);
        break;
      case "content.archive":
        path = "/api/platform/content/archive";
        post(params);
        break;
      case "content.unarchive":
        path = "/api/platform/content/unarchive";
        post(params);
        break;
      case "content.pin":
        path = "/api/platform/content/pin";
        post(params);
        break;
      case "content.star":
        path = "/api/platform/content/star";
        post(params);
        break;
      case "content.tags.update":
        path = "/api/platform/content/tags";
        post(params);
        break;
      case "content.purge":
        path = "/api/platform/content/purge";
        post(params);
        break;
      case "content.import-attachment":
        path = "/api/platform/content/import-attachment";
        post(params);
        break;
      case "content.graph": {
        const p = fields(params ?? {});
        path =
          "/api/platform/content/graph?" +
          query({
            projectId: p.projectId,
            kinds: Array.isArray(p.kinds) ? JSON.stringify(p.kinds) : p.kinds,
            includeIsolated: p.includeIsolated,
            includeArchived: p.includeArchived,
            focusContentId: p.focusContentId,
            limit: p.limit,
          });
        break;
      }
      case "work.link":
        path = "/api/platform/work/relations";
        post(params);
        break;
      case "work.update-relation":
        path = "/api/platform/work/relations/update";
        post(params);
        break;
      case "work.unlink":
        path = "/api/platform/work/relations/unlink";
        post(params);
        break;
      case "work.relations": {
        const p = fields(params ?? {});
        path =
          `/api/platform/work/${contentPathId(p.objectId)}/relations?` +
          query({ limit: p.limit, after: p.after });
        break;
      }
      case "objects.read": {
        const p = fields(params ?? {});
        path =
          `/api/platform/objects/${contentPathId(p.contentId)}?` +
          query({ revision: p.revision });
        break;
      }
      case "objects.rename":
        path = "/api/platform/objects/rename";
        post(params);
        break;
      case "objects.annotations": {
        const p = fields(params ?? {});
        path =
          `/api/platform/objects/${contentPathId(p.contentId)}/annotations?` +
          query({ limit: p.limit, afterOrdinal: p.afterOrdinal });
        break;
      }
      case "objects.annotate":
        path = "/api/platform/objects/annotate";
        post(params);
        break;
      case "documents.read": {
        const p = fields(params ?? {});
        path =
          `/api/platform/documents/${contentPathId(p.contentId)}?` +
          query({ revision: p.revision });
        break;
      }
      case "objects.versions": {
        const p = fields(params ?? {});
        path =
          `/api/platform/objects/${contentPathId(p.contentId)}/versions?` +
          query({ limit: p.limit, beforeRevision: p.beforeRevision });
        break;
      }
      case "documents.create":
        path = "/api/platform/documents";
        post(params);
        break;
      case "documents.import":
        path = "/api/platform/documents/import";
        post(params);
        break;
      case "documents.revise":
        path = "/api/platform/documents/revise";
        post(params);
        break;
      case "images.create":
        path = "/api/platform/images";
        post(params);
        break;
      case "images.revise":
        path = "/api/platform/images/revise";
        post(params);
        break;
      case "interactive.create":
        path = "/api/platform/interactive";
        post(params);
        break;
      case "interactive.revise":
        path = "/api/platform/interactive/revise";
        post(params);
        break;
      case "interactive.rows":
        path = "/api/platform/interactive/rows";
        post(params);
        break;
      case "interactive.patch":
        path = "/api/platform/interactive/patch";
        post(params);
        break;
      case "scripts.read": {
        const p = fields(params ?? {});
        path = `/api/platform/scripts/${contentPathId(p.contentId)}`;
        break;
      }
      case "scripts.editor.head":
        path = "/api/platform/scripts/editor/head";
        post(params);
        break;
      case "scripts.editor.page":
        path = "/api/platform/scripts/editor/page";
        post(params);
        break;
      case "scripts.editor.detail":
        path = "/api/platform/scripts/editor/detail";
        post(params);
        break;
      case "scripts.snapshot": {
        const p = fields(params ?? {});
        path = `/api/platform/scripts/${contentPathId(p.contentId)}/snapshot`;
        break;
      }
      case "scripts.items": {
        const p = fields(params ?? {});
        const after = p.after ? fields(p.after) : {};
        path =
          `/api/platform/scripts/${contentPathId(p.contentId)}/items?` +
          query({
            parentId: p.parentId,
            kind: p.kind,
            limit: p.limit,
            expectedActivityRevision: p.expectedActivityRevision,
            afterOrdinal: after.ordinal,
            afterItemId: after.itemId,
          });
        break;
      }
      case "scripts.item": {
        const p = fields(params ?? {});
        path =
          `/api/platform/scripts/${contentPathId(p.contentId)}/items/${contentPathId(p.itemId)}?` +
          query({ revision: p.revision });
        break;
      }
      case "scripts.create":
        path = "/api/platform/scripts";
        post(params);
        break;
      case "scripts.update":
        path = "/api/platform/scripts/update";
        post(params);
        break;
      case "scripts.rename":
        path = "/api/platform/scripts/rename";
        post(params);
        break;
      case "scripts.item.create":
        path = "/api/platform/scripts/items";
        post(params);
        break;
      case "scripts.item.revise":
        path = "/api/platform/scripts/items/revise";
        post(params);
        break;
      case "scripts.item.restore":
        path = "/api/platform/scripts/items/restore";
        post(params);
        break;
      case "scripts.item.workflow":
        path = "/api/platform/scripts/items/workflow";
        post(params);
        break;
      case "scripts.review.change":
        path = "/api/platform/scripts/reviews";
        post(params);
        break;
      case "scripts.candidate.decide":
        path = "/api/platform/scripts/candidates/decide";
        post(params);
        break;
      case "scripts.export.record":
        path = "/api/platform/scripts/exports";
        post(params);
        break;
      case "input.send":
      case "input.cancel":
        path = `/api/inputs/${encodeURIComponent(String(params))}/${method === "input.send" ? "send" : "cancel"}`;
        post();
        break;
      case "search": {
        const p = fields(params);
        path =
          "/api/search?" +
          query({
            q: p.query,
            projectId: p.projectId,
            limit: p.limit,
            offset: p.offset,
            includeTitles: p.includeTitles,
            kind: p.kind,
            kinds: Array.isArray(p.kinds) ? JSON.stringify(p.kinds) : p.kinds,
            appIds: Array.isArray(p.appIds)
              ? JSON.stringify(p.appIds)
              : p.appIds,
            archived: p.archived,
            sort: p.sort,
          });
        break;
      }
      case "models":
        path = "/api/models";
        break;
      case "composer-preferences.read":
        path = "/api/composer-preferences";
        break;
      case "composer-preferences.update":
        path = "/api/composer-preferences";
        post(params);
        break;
      case "principal-authority.read":
        path = "/api/principal-authority";
        break;
      case "principal-authority.update-policy":
        path = "/api/principal-authority/policy";
        post(params);
        break;
      case "principal-authority.leases.list":
        path = "/api/principal-authority/leases?" + query(fields(params));
        break;
      case "principal-authority.leases.revoke":
        path = "/api/principal-authority/leases/revoke";
        post(params);
        break;
      case "principal-authority.leases.revoke-all":
        path = "/api/principal-authority/leases/revoke-all";
        post(params);
        break;
      case "session-permissions.read":
        path = "/api/session-permissions?" + query(fields(params));
        break;
      case "session-permissions.update":
        path = "/api/session-permissions/update";
        post(params);
        break;
      case "session-execution-target.rename":
        path = "/api/session-execution-target/rename";
        post(params);
        break;
      case "session-evaluation.read":
        path = "/api/session-evaluation?" + query(fields(params));
        break;
      case "session-context-budget.read":
        path = "/api/session-context-budget?" + query(fields(params));
        break;
      case "session-context-budget.update":
        path = "/api/session-context-budget/update";
        post(params);
        break;
      case "session-evaluation.update":
        path = "/api/session-evaluation/update";
        post(params);
        break;
      case "connection.check":
        path = "/api/connection/check";
        post();
        break;
      case "connection.configure":
        path = "/api/connection/configure";
        post(params);
        break;
      case "model-settings.read":
      case "model-settings.update":
        path = "/api/" + method.replace(".", "/");
        post(params);
        break;
      case "keychain.read":
        path = "/api/keychain" + (params ? "?" + query(fields(params)) : "");
        break;
      case "keychain.scope-options":
        path = "/api/keychain/scope-options?" + query(fields(params));
        break;
      case "keychain.inspect":
        path = "/api/keychain/inspect?" + query(fields(params));
        break;
      case "keychain.put":
        path = "/api/keychain/secrets";
        post(params);
        break;
      case "keychain.import":
        path = "/api/keychain/import";
        post(params);
        break;
      case "keychain.delete":
        path = "/api/keychain/delete";
        post(params);
        break;
      case "keychain.fulfill-secret-request":
        path = "/api/keychain/fulfill-request";
        post(params);
        break;
      case "asset.add":
        path = "/api/assets";
        post();
        data = binary(params);
        break;
      case "attachment.add": {
        const p = fields(params);
        path = "/api/attachments";
        post();
        headers["X-File-Name"] = encodeURIComponent(String(p.name));
        if (typeof p.mime === "string" && p.mime.trim()) {
          headers["X-File-Mime"] = p.mime.trim().slice(0, 128);
        }
        data = binary(p.data);
        break;
      }
      case "pdf.import":
      case "reader.import": {
        const p = fields(params);
        path =
          method === "reader.import"
            ? "/api/import/reading"
            : "/api/import/pdf";
        post();
        headers["X-Command-Id"] = String(p.commandId);
        headers["X-Project-Id"] = String(p.projectId);
        headers["X-Source-Path"] = encodeURIComponent(String(p.relativePath));
        data = binary(p.data);
        break;
      }
      case "reader.read":
      case "reader.book":
      case "reader.contents":
      case "reader.state":
      case "reader.marks":
        path =
          (
            {
              "reader.read": "/api/reader/section?",
              "reader.book": "/api/reader/book?",
              "reader.contents": "/api/reader/contents?",
              "reader.state": "/api/reader/state?",
              "reader.marks": "/api/reader/marks?",
            } as const
          )[method] + query(fields(params));
        break;
      case "reader.command":
        path = "/api/reader/commands";
        post(params);
        break;
      case "reader.ocr":
        path = "/api/reader/ocr";
        post(params);
        break;
      case "execution.snapshot":
        path = "/api/executions?" + query(executionReadQuery(params));
        break;
      case "user-input.read":
        path = "/api/user-input/read";
        post(params);
        break;
      case "terminal.catalog":
        path = "/api/terminals?" + query(fields(params));
        break;
      case "terminal.command":
        path = "/api/terminals/commands";
        post(params);
        break;
      case "terminal.open":
        path = "/api/terminals/open";
        post(params);
        break;
      case "terminal.read": {
        const p = fields(params);
        path =
          "/api/terminals/screen?" +
          query({
            ...fields(p.scope),
            terminalId: p.terminalId,
            scrollback: p.scrollback,
          });
        break;
      }
      case "execution.request": {
        const p = fields(params);
        path =
          "/api/executions/request?" +
          query({ ...executionReadQuery(p.scope), jobId: p.jobId });
        break;
      }
      case "execution.approval": {
        const p = fields(params);
        path =
          "/api/executions/approval?" +
          query({ ...executionReadQuery(p.scope), approvalId: p.approvalId });
        break;
      }
      case "execution.result": {
        const p = fields(params);
        path =
          "/api/executions/result?" +
          query({ ...executionReadQuery(p.scope), jobId: p.jobId });
        break;
      }
      case "execution.computer":
        path = "/api/executions/computer";
        post(params);
        break;
      case "execution.control":
        path = "/api/executions/control";
        post(params);
        break;
      case "objective.read":
        path = "/api/objectives/detail?" + query(fields(params));
        break;
      case "objective.control":
        path = "/api/objectives/control";
        post(params);
        break;
      case "routines.invoke":
        path = "/api/platform/routines";
        if(["list","get","history","feed"].includes(String(fields(fields(params).request).action)))
          path+="?"+query({request:JSON.stringify(params)});
        else post(params);
        break;
      case "schedule.control":
        path = "/api/schedules/control";
        post(params);
        break;
      case "task.snapshot":
        path = `/api/tasks/${encodeURIComponent(String(params))}/runtime`;
        break;
      case "task.run-history": {
        const p = fields(params);
        path =
          `/api/tasks/${encodeURIComponent(String(p.taskId))}/runs?` +
          query({ limit: p.limit, beforeRun: p.beforeRun });
        break;
      }
      case "task.run-status": {
        const p = fields(params);
        path = `/api/tasks/${encodeURIComponent(String(p.taskId))}/runs/${encodeURIComponent(String(p.runNumber))}/status`;
        break;
      }
      case "task.control": {
        const { id, ...control } = fields(params);
        path = `/api/tasks/${encodeURIComponent(String(id))}/runtime`;
        post(control);
        break;
      }
      case "speech.status":
        path = "/api/speech/status";
        break;
      case "speech.stream": {
        path = "/api/speech/stream";
        const p = fields(params);
        post(
          p.action === "push"
            ? { ...p, data: Array.from(new Uint8Array(binary(p.data))) }
            : p,
        );
        break;
      }
      case "speech.transcribe":
      case "speech.synthesize": {
        const p = fields(params),
          scope = fields(p.scope);
        path =
          "/api/speech/" +
          (method === "speech.transcribe" ? "transcribe" : "synthesize");
        headers["X-Project-Id"] = String(scope.projectId);
        if (scope.artifactId) {
          headers["X-Artifact-Id"] = String(scope.artifactId);
          headers["X-Artifact-Revision"] = String(scope.revision);
        }
        if (method === "speech.transcribe") {
          post();
          headers["Content-Type"] = "audio/wav";
          data = binary(p.data);
        } else {
          post({ text: p.text });
          wav = true;
        }
        break;
      }
      case "notifications.read":
        path = "/api/notifications";
        break;
      case "notifications.control":
        path = "/api/notifications";
        post(params);
        break;
      case "browser.register":
      case "browser.exchange": {
        const p = fields(params);
        path =
          "/api/browser/desktop/" +
          (method === "browser.register" ? "register" : "exchange");
        post(p.data);
        headers["X-Desktop-Key"] = String(p.key);
        break;
      }
      case "channels.catalog":
        path = "/api/platform/channels/catalog";
        break;
      case "channels.list": {
        const p = fields(params ?? {});
        path =
          "/api/platform/channels/accounts?" +
          query({
            limit: p.limit,
            afterUpdatedAt: p.afterUpdatedAt,
            afterAccountId: p.afterAccountId,
          });
        break;
      }
      case "channels.get": {
        const p = fields(params);
        if (typeof p.conversationId === "string" && p.conversationId) {
          path =
            "/api/platform/channels/accounts?" +
            query({ conversationId: p.conversationId });
        } else {
          path = `/api/platform/channels/accounts/${encodeURIComponent(String(p.accountId))}`;
        }
        break;
      }
      case "channels.update":
        path = "/api/platform/channels/accounts/update";
        post(params);
        break;
      case "channels.delete":
        path = "/api/platform/channels/accounts/delete";
        post(params);
        break;
      case "channels.claim.manual":
        path = "/api/platform/channels/accounts/claim";
        post(params);
        break;
      case "channels.claim.regenerate":
        path = "/api/platform/channels/accounts/claim-code";
        post(params);
        break;
      case "channels.login.start":
        path = "/api/platform/channels/logins";
        post(params);
        break;
      case "channels.login.get": {
        const p = fields(params);
        path = `/api/platform/channels/logins/${encodeURIComponent(String(p.loginId))}`;
        break;
      }
      case "channels.login.verify-code": {
        const p = fields(params);
        path = `/api/platform/channels/logins/${encodeURIComponent(String(p.loginId))}/verify-code`;
        post({ code: p.code });
        break;
      }
      case "channels.login.cancel": {
        const p = fields(params);
        path = `/api/platform/channels/logins/${encodeURIComponent(String(p.loginId))}/cancel`;
        post({});
        break;
      }
      case "channels.deliveries.list": {
        const p = fields(params);
        path =
          `/api/platform/channels/accounts/${encodeURIComponent(String(p.accountId))}/deliveries?` +
          query({
            limit: p.limit,
            afterCreatedAt: p.afterCreatedAt,
            afterDeliveryId: p.afterDeliveryId,
            runtimeInputId: p.runtimeInputId,
          });
        break;
      }
      case "channels.deliveries.retry":
        path = "/api/platform/channels/deliveries/retry";
        post(params);
        break;
      case "monitor.read":
        path = "/api/platform/monitor/read";
        post(params);
        break;
      case "monitor.control":
        path = "/api/platform/monitor/control";
        post(params);
        break;
      case "cognition.read":
        path = "/api/platform/cognition/read";
        post(params);
        break;
      case "cognition.frame":
        path = "/api/platform/cognition/frame";
        post(params);
        break;
      case "cognition.search":
        path = "/api/platform/cognition/search";
        post(params);
        break;
      case "cognition.mutate":
        path = "/api/platform/cognition/mutate";
        post(params);
        break;
      default: {
        const extraRoute =
          (appPrivateStoreApplicationRoutes as Record<string, { path: string }>)[method] ??
          (cognitiveAppSdkApplicationRoutes as Record<string, { path: string }>)[method] ??
          (sharingApplicationRoutes as Record<string, { path: string }>)[method];
        if (extraRoute) {
          path = extraRoute.path;
          post(params);
          break;
        }
        throw new Error("不支持这个应用操作。");
      }
    }
    if (options.identityGeneration) {
      headers[applicationTokenHeader] = options.identityGeneration;
      // The same request also works with an older remote center; never retry a
      // write under another name after an uncertain response.
      headers[legacyApplicationTokenHeader] = options.identityGeneration;
    }
    // In a browser Origin is managed by the browser; a trusted native remote adapter supplies it explicitly.
    if (verb === "POST" && this.origin) headers.Origin = this.origin;
    try {
      if (guarded && options.signal?.aborted)
        throw new ApplicationRequestError(
          408,
          "请求已取消；已提交的操作不会回滚。",
          "cancelled",
          originalCommandId,
        );
      if (verb !== "GET") {
        this.inflightGets.clear();
      }
      const canDeduplicateGet =
        verb === "GET" &&
        !data &&
        !guarded &&
        !wav &&
        !avatarBytes &&
        !sessionFileRequest &&
        !path.includes("/stream");
      let response: Response;
      let releaseSharedGet: (() => void) | undefined;
      if (canDeduplicateGet) {
        const dedupKey = `${epoch}\0${options.identityGeneration ?? ""}\0${path}`;
        const shared = await this.requestGetShared(
          dedupKey,
          this.origin + path,
          headers,
          options.signal,
          epoch,
        );
        response = shared.response;
        releaseSharedGet = shared.release;
      } else {
        response = await this.request(this.origin + path, {
          method: verb,
          headers,
          body: data,
          signal: options.signal,
          credentials: "include",
          redirect: "error",
          cache: "no-store",
        });
        if (
          !response.ok &&
          (response.status === 502 || response.status === 503) &&
          verb === "GET" &&
          !guarded &&
          !options.signal?.aborted &&
          epoch === this.epoch
        ) {
          const probe = await parseApplicationFailure(response.clone());
          if (probe.code && transientCloudErrorCodes.has(probe.code)) {
            await waitAbortable(1200, options.signal);
            if (epoch === this.epoch && !options.signal?.aborted) {
              response = await this.request(this.origin + path, {
                method: verb,
                headers,
                body: data,
                signal: options.signal,
                credentials: "include",
                redirect: "error",
                cache: "no-store",
              });
            }
          }
        }
      }
      try {
        if (guarded && options.signal?.aborted)
          throw new ApplicationRequestError(
            408,
            "请求已取消；已提交的操作不会回滚。",
            "cancelled",
            originalCommandId,
          );
        if (epoch !== this.epoch)
          throw new ApplicationRequestError(
            408,
            "身份已切换，旧响应已丢弃。",
            undefined,
            originalCommandId,
          );
        if (!response.ok) {
          const { message, code, details } = await parseApplicationFailure(response);
          if (guarded && options.signal?.aborted)
            throw new ApplicationRequestError(
              408,
              "请求已取消；已提交的操作不会回滚。",
              "cancelled",
              originalCommandId,
            );
          if (epoch !== this.epoch)
            throw new ApplicationRequestError(
              408,
              "身份已切换，旧响应已丢弃。",
              undefined,
              originalCommandId,
            );
          throw new ApplicationRequestError(
            response.status,
            message,
            code,
            originalCommandId,
            details,
          );
        }
        const receiveView = async () => {
          try {
            return await viewResponse(response, view!.method, () => {
              if (options.signal?.aborted || epoch !== this.epoch)
                throw new ApplicationRequestError(
                  408,
                  "身份或请求已改变；旧响应已丢弃。",
                  "cancelled",
                  originalCommandId,
                );
            });
          } catch (error) {
            if (error instanceof ApplicationRequestError) throw error;
            throw new ApplicationRequestError(
              503,
              "窗口响应不符合固定契约。",
              "contract",
              originalCommandId,
            );
          }
        };
        const receiveFile = async (request: ReturnType<typeof sessionTargetFileReadSchema.parse>) => {
          if (response.status === 202 && request.delivery === "browser") {
            const ticket = response.headers.get("X-Morphz-Download-Ticket");
            await response.body?.cancel().catch(() => {});
            if (!ticket || !/^[0-9a-f]{64}$/.test(ticket))
              throw new ApplicationRequestError(503, "文件下载凭证无效。");
            return { kind: "download", ticket };
          }
          return (await readNativeLocation(response, request)) ??
            (await largeSessionFile(response, request)) ??
            (await receiveSessionFile(response));
        };
        const value: unknown = view
          ? await receiveView()
          : sessionFileRequest
            ? await receiveFile(sessionFileRequest)
            : avatarBytes
              ? {
                  bytes: new Uint8Array(await response.arrayBuffer()),
                  mime: response.headers.get("Content-Type"),
                }
              : wav
                ? new Uint8Array(await response.arrayBuffer())
                : await response.json();
        if (options.signal?.aborted) {
          if (guarded) {
            throw new ApplicationRequestError(
              408,
              "请求已取消；已提交的操作不会回滚。",
              "cancelled",
              originalCommandId,
            );
          }
          throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        if (epoch !== this.epoch)
          throw new ApplicationRequestError(
            408,
            "身份已切换，旧响应已丢弃。",
            undefined,
            originalCommandId,
          );
        return value;
      } finally {
        releaseSharedGet?.();
      }
    } catch (error) {
      if (!guarded || error instanceof ApplicationRequestError) throw error;
      throw new ApplicationRequestError(
        options.signal?.aborted ? 408 : 503,
        options.signal?.aborted
          ? "请求已取消；已提交的操作不会回滚。"
          : "应用服务暂不可用；已有命令事实保留。",
        options.signal?.aborted ? "cancelled" : "unavailable",
        originalCommandId,
      );
    }
  }
}
import {
  applicationTokenHeader,
  legacyApplicationTokenHeader,
} from "./application-names.js";
