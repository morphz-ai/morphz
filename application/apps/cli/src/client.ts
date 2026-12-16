import { randomUUID } from "node:crypto";
import type {
  ApiTokenView,
  CollaboratorCreateInput,
  CollaboratorUpdateInput,
  CollaboratorView,
  WhoamiView,
} from "../../../packages/core/src/collaborators.js";
import type { DocumentEdit } from "../../../packages/core/src/document-edits.js";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";

export class MorphzApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MorphzApiError";
  }
}

export interface CliProject {
  id: string;
  kind?: "default" | "project" | "dialogue" | "inbox" | "desk";
  ownerPrincipalId?: string;
  memberPrincipalIds: string[];
  title: string;
  description?: string;
  instructions?: string;
  contextMode?: "shared" | "isolated";
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt?: string | null;
}

export interface CliTaskVersion {
  taskId: string;
  revision: number;
  title: string;
  description: string;
  assigneeId: string | null;
  dueDate: string | null;
  scheduledFor?: string | null;
  snoozeUntil?: string | null;
  createdAt: string;
  resultIds: string[];
  dependsOnIds: string[];
  watchSourceIds: string[];
}

export interface CliTask {
  id: string;
  projectId: string;
  title: string;
  description: string;
  assigneeId: string | null;
  assignment?: "proposed" | "accepted" | "declined";
  execution: "planned" | "active" | "waiting" | "completed" | "cancelled";
  delivery?: "none" | "ready" | "accepted";
  dueDate: string | null;
  scheduledFor?: string | null;
  snoozeUntil?: string | null;
  revision: number;
  updatedAt: string;
  createdAt: string;
  headVersion: CliTaskVersion;
}

export interface CliTaskResponse {
  id: string;
  taskId: string;
  taskRevision: number;
  kind: string;
  body: string;
  authorPrincipalId: string;
  authorActantId: string;
  createdAt: string;
}

export interface CliContent {
  id: string;
  appId: string;
  appObjectId: string;
  projectId: string;
  kind: string;
  title: string;
  availability: string;
  revision: number;
  archivedAt?: string | null;
  previewExcerpt?: string | null;
  byteLength?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CliDocument {
  contentId: string;
  objectId: string;
  projectId: string;
  revision: number;
  headRevision: number;
  title: string;
  markdown: string;
  author: { principalId: string; actantId: string };
  createdAt: string;
  sourceAppId: string | null;
}

export interface CliConversation {
  id: string;
  projectId: string;
  kind: "default" | "named";
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface CliConversationHistory {
  inputs: Array<{
    id: string;
    projectId: string;
    conversationId: string;
    author: { principalId: string; actantId: string };
    targetActantId: string;
    body: string;
    createdAt: string;
  }>;
  runtime: {
    connected: boolean;
    running?: boolean;
    messages: LiveMessage[];
  };
  nextCursor: { createdAt: string; id: string } | null;
}

function buildQuery(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, Array.isArray(v) ? JSON.stringify(v) : String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export class MorphzApiClient {
  private url: string;
  private readonly token: string;
  private readonly agentId?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly rediscoverUrl?: () => string | null;
  private cachedWhoami: WhoamiView | null = null;

  constructor(options: {
    url: string;
    token: string;
    agentId?: string;
    fetchImpl?: typeof fetch;
    rediscoverUrl?: () => string | null;
  }) {
    this.url = options.url.replace(/\/+$/, "");
    this.token = options.token;
    this.agentId = options.agentId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.rediscoverUrl = options.rediscoverUrl;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (!this.url) {
      const discovered = this.rediscoverUrl?.()?.replace(/\/+$/, "") || "";
      if (!discovered) {
        throw new Error("未检测到正在运行的 Morphz 桌面端本地 API 网关，请先启动 Morphz 桌面端。");
      }
      this.url = discovered;
      this.cachedWhoami = null;
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    if (this.agentId) {
      headers["X-Morphz-Agent-Id"] = this.agentId;
    }
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
    }
    const init: RequestInit = {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${path}`, init);
    } catch (err) {
      if (!this.rediscoverUrl) {
        throw err;
      }
      const refreshed = this.rediscoverUrl()?.replace(/\/+$/, "") || "";
      if (!refreshed) {
        throw new Error(
          "无法连接到 Morphz 桌面端本地 API 网关（桌面端可能已退出或正在重启），请确认 Morphz 已运行。",
        );
      }
      if (refreshed === this.url) {
        throw err;
      }
      this.url = refreshed;
      this.cachedWhoami = null;
      res = await this.fetchImpl(`${this.url}${path}`, init);
    }
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const obj =
        parsed && typeof parsed === "object"
          ? (parsed as { code?: unknown; message?: unknown })
          : null;
      const code =
        typeof obj?.code === "string" ? obj.code : `http_${res.status}`;
      const message =
        typeof obj?.message === "string"
          ? obj.message
          : typeof parsed === "string" && parsed
            ? parsed
            : `请求失败 (${res.status})`;
      throw new MorphzApiError(res.status, code, message);
    }
    return parsed as T;
  }

  health(): Promise<{ ok: boolean }> {
    return this.request("GET", "/api/health");
  }

  async whoami(): Promise<WhoamiView> {
    const view = await this.request<WhoamiView>("GET", "/api/platform/whoami");
    this.cachedWhoami = view;
    return view;
  }

  async whoamiCached(): Promise<WhoamiView> {
    return this.cachedWhoami ?? (await this.whoami());
  }

  listProjects(params?: {
    status?: "active" | "archived" | "deleted" | "all";
    limit?: number;
  }): Promise<CliProject[]> {
    return this.request(
      "GET",
      `/api/platform/projects${buildQuery({
        status: params?.status,
        limit: params?.limit,
      })}`,
    );
  }

  getProject(projectId: string): Promise<CliProject> {
    return this.request(
      "GET",
      `/api/platform/projects/${encodeURIComponent(projectId)}`,
    );
  }

  getProjectOverview(projectId: string): Promise<unknown> {
    return this.request(
      "GET",
      `/api/platform/projects/${encodeURIComponent(projectId)}/overview`,
    );
  }

  listTasks(params?: {
    projectId?: string;
    owner?: "mine" | "human" | "agent" | "all";
    assigneeId?: string | null;
    view?: "actionable" | "delegated" | "all";
    execution?: "open" | "planned" | "active" | "waiting" | "completed" | "cancelled" | "all";
    search?: string;
    limit?: number;
  }): Promise<CliTask[]> {
    return this.request(
      "GET",
      `/api/platform/tasks${buildQuery({
        projectId: params?.projectId,
        owner: params?.owner,
        assigneeId: params?.assigneeId,
        unassigned: params?.assigneeId === null ? true : undefined,
        view: params?.view,
        execution: params?.execution,
        search: params?.search,
        limit: params?.limit,
      })}`,
    );
  }

  getTask(taskId: string): Promise<CliTask> {
    return this.request(
      "GET",
      `/api/platform/tasks/${encodeURIComponent(taskId)}`,
    );
  }

  getTaskVersion(taskId: string, revision?: number): Promise<CliTaskVersion> {
    return this.request(
      "GET",
      `/api/platform/tasks/${encodeURIComponent(taskId)}/version${buildQuery({
        revision,
      })}`,
    );
  }

  listTaskResponses(
    taskId: string,
    params?: { limit?: number },
  ): Promise<CliTaskResponse[]> {
    return this.request(
      "GET",
      `/api/platform/tasks/${encodeURIComponent(taskId)}/responses${buildQuery({
        limit: params?.limit,
      })}`,
    );
  }

  async resolveDefaultProjectId(kind: "inbox" | "desk"): Promise<string> {
    const projects = await this.listProjects({ status: "active", limit: 100 });
    const match = projects.find((p) => p.kind === kind);
    if (match) return match.id;
    const nonSpace = projects.find((p) => !p.kind || p.kind === "project");
    if (nonSpace) return nonSpace.id;
    throw new Error(
      `无法自动推断目标空间（${kind}），请通过 projectId 明确指定。`,
    );
  }

  async createTask(input: {
    title: string;
    description?: string;
    projectId?: string;
    assigneeId?: string | null;
    dueDate?: string;
    commandId?: string;
    taskId?: string;
  }): Promise<string> {
    const who = await this.whoamiCached();
    const projectId =
      input.projectId ?? (await this.resolveDefaultProjectId("inbox"));
    return this.request("POST", "/api/platform/tasks", {
      commandId: input.commandId ?? randomUUID(),
      taskId: input.taskId ?? `task_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      projectId,
      title: input.title,
      description: input.description ?? "",
      assigneeId: input.assigneeId === undefined ? who.actantId : input.assigneeId,
      ...(input.dueDate ? { dueDate: input.dueDate } : {}),
    });
  }

  async reviseTask(input: {
    taskId: string;
    expectedRevision?: number;
    title?: string;
    description?: string;
    projectId?: string;
    assigneeId?: string | null;
    dueDate?: string | null;
    commandId?: string;
  }): Promise<string> {
    const expectedRevision =
      input.expectedRevision ?? (await this.getTask(input.taskId)).revision;
    return this.request("POST", "/api/platform/tasks/revise", {
      commandId: input.commandId ?? randomUUID(),
      taskId: input.taskId,
      expectedRevision,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
      ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
    });
  }

  commentTask(taskId: string, body: string, commandId?: string): Promise<string> {
    return this.request("POST", "/api/platform/tasks/comment", {
      commandId: commandId ?? randomUUID(),
      taskId,
      body,
    });
  }

  async deliverTask(
    taskId: string,
    summary: string,
    opts?: {
      expectedRevision?: number;
      resultIds?: string[];
      commandId?: string;
    },
  ): Promise<string> {
    const expectedRevision =
      opts?.expectedRevision ?? (await this.getTask(taskId)).revision;
    return this.request("POST", "/api/platform/tasks/deliver", {
      commandId: opts?.commandId ?? randomUUID(),
      taskId,
      expectedRevision,
      summary,
      ...(opts?.resultIds ? { resultIds: opts.resultIds } : {}),
    });
  }

  async reviewTask(
    taskId: string,
    action: "accept" | "request_changes",
    opts?: { expectedRevision?: number; body?: string; commandId?: string },
  ): Promise<string> {
    const expectedRevision =
      opts?.expectedRevision ?? (await this.getTask(taskId)).revision;
    return this.request("POST", "/api/platform/tasks/review", {
      commandId: opts?.commandId ?? randomUUID(),
      taskId,
      expectedRevision,
      action,
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
    });
  }

  async completeTask(
    taskId: string,
    completed = true,
    opts?: { expectedRevision?: number; commandId?: string },
  ): Promise<string> {
    const expectedRevision =
      opts?.expectedRevision ?? (await this.getTask(taskId)).revision;
    return this.request("POST", "/api/platform/tasks/complete", {
      commandId: opts?.commandId ?? randomUUID(),
      taskId,
      expectedRevision,
      completed,
    });
  }

  listContent(params?: {
    projectId?: string;
    kind?: string;
    query?: string;
    limit?: number;
  }): Promise<CliContent[]> {
    return this.request(
      "GET",
      `/api/platform/content${buildQuery({
        projectId: params?.projectId,
        kind: params?.kind,
        query: params?.query,
        limit: params?.limit,
      })}`,
    );
  }

  getContent(contentId: string): Promise<CliContent> {
    return this.request(
      "GET",
      `/api/platform/content/${encodeURIComponent(contentId)}`,
    );
  }

  readDocument(contentId: string, revision?: number): Promise<CliDocument> {
    return this.request(
      "GET",
      `/api/platform/documents/${encodeURIComponent(contentId)}${buildQuery({
        revision,
      })}`,
    );
  }

  readObject(contentId: string, revision?: number): Promise<unknown> {
    return this.request(
      "GET",
      `/api/platform/objects/${encodeURIComponent(contentId)}${buildQuery({
        revision,
      })}`,
    );
  }

  async createDocument(input: {
    title: string;
    markdown: string;
    projectId?: string;
    objectId?: string;
    commandId?: string;
  }): Promise<{
    contentId: string;
    objectId: string;
    projectId: string;
    versionRef: string;
    receiptId: string;
  }> {
    const projectId =
      input.projectId ?? (await this.resolveDefaultProjectId("desk"));
    return this.request("POST", "/api/platform/documents", {
      commandId: input.commandId ?? randomUUID(),
      objectId:
        input.objectId ?? `doc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      projectId,
      title: input.title,
      markdown: input.markdown,
    });
  }

  async reviseDocument(input: {
    contentId: string;
    expectedRevision?: number;
    title?: string;
    markdown?: string;
    edits?: DocumentEdit[];
    commandId?: string;
  }): Promise<{
    contentId: string;
    objectId: string;
    projectId: string;
    versionRef: string;
    receiptId: string;
  }> {
    const current = await this.readDocument(input.contentId);
    const expectedRevision = input.expectedRevision ?? current.headRevision;
    if (input.edits && input.edits.length > 0) {
      return this.request("POST", "/api/platform/documents/revise", {
        commandId: input.commandId ?? randomUUID(),
        contentId: input.contentId,
        expectedRevision,
        ...(input.title !== undefined ? { title: input.title } : {}),
        edits: input.edits,
      });
    }
    return this.request("POST", "/api/platform/documents/revise", {
      commandId: input.commandId ?? randomUUID(),
      contentId: input.contentId,
      expectedRevision,
      title: input.title ?? current.title,
      markdown: input.markdown ?? current.markdown,
    });
  }

  listConversations(params?: { limit?: number }): Promise<CliConversation[]> {
    return this.request(
      "GET",
      `/api/platform/conversations/navigation${buildQuery({
        limit: params?.limit,
      })}`,
    );
  }

  readConversationHistory(
    projectId: string,
    conversationId: string,
    params?: { limit?: number },
  ): Promise<CliConversationHistory> {
    return this.request(
      "GET",
      `/api/platform/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(conversationId)}/history${buildQuery(
        { limit: params?.limit },
      )}`,
    );
  }

  async resolveDefaultConversation(): Promise<CliConversation> {
    const who = await this.whoamiCached();
    const convs = await this.listConversations({ limit: 50 });
    if (who.conversationId) {
      const owned = convs.find((c) => c.id === who.conversationId);
      if (owned) return owned;
    }
    const primary = convs.find(
      (c) => c.kind === "default" && c.projectId === c.id,
    );
    if (primary) return primary;
    if (convs[0]) return convs[0];
    throw new Error("未找到可用的对话通道。");
  }

  async sendMessage(
    body: string,
    opts?: {
      projectId?: string;
      conversationId?: string;
      commandId?: string;
    },
  ): Promise<{
    commandId: string;
    entityId: string;
    projectId: string;
    conversationId: string;
  }> {
    let projectId = opts?.projectId;
    let conversationId = opts?.conversationId;
    if (!projectId || !conversationId) {
      const target = await this.resolveDefaultConversation();
      projectId = projectId ?? target.projectId;
      conversationId = conversationId ?? target.id;
    }
    const res = await this.request<{ commandId: string; entityId: string }>(
      "POST",
      "/api/platform/messages",
      {
        commandId: opts?.commandId ?? randomUUID(),
        body,
        projectId,
        conversationId,
      },
    );
    return {
      commandId: res.commandId,
      entityId: res.entityId,
      projectId,
      conversationId,
    };
  }

  async waitForReply(
    projectId: string,
    conversationId: string,
    inputId: string,
    timeoutMs = 60_000,
    pollIntervalMs = 500,
  ): Promise<{
    completed: boolean;
    replies: LiveMessage[];
    error?: string;
  }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const history = await this.readConversationHistory(
        projectId,
        conversationId,
        { limit: 30 },
      );
      const related = history.runtime.messages.filter(
        (m) => m.inputId === inputId,
      );
      const errMsg = related.find((m) => m.kind === "error" || m.failure);
      if (errMsg) {
        return {
          completed: true,
          replies: related,
          error: errMsg.text || errMsg.failure?.state || "执行出错",
        };
      }
      const finalReply = related.find(
        (m) =>
          (m.kind === "reply" || m.kind === "evaluation") && !m.streaming,
      );
      if (finalReply) {
        return { completed: true, replies: related };
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    const finalHistory = await this.readConversationHistory(
      projectId,
      conversationId,
      { limit: 30 },
    );
    return {
      completed: false,
      replies: finalHistory.runtime.messages.filter((m) => m.inputId === inputId),
    };
  }

  listCollaborators(params?: {
    status?: "active" | "disabled" | "revoked";
    limit?: number;
  }): Promise<CollaboratorView[]> {
    return this.request(
      "GET",
      `/api/platform/collaborators${buildQuery({
        status: params?.status,
        limit: params?.limit,
      })}`,
    );
  }

  createCollaborator(
    input: CollaboratorCreateInput,
  ): Promise<{
    collaborator: CollaboratorView;
    token: ApiTokenView;
    plaintext: string;
  }> {
    return this.request("POST", "/api/platform/collaborators", input);
  }

  updateCollaborator(
    collaboratorId: string,
    patch: CollaboratorUpdateInput,
  ): Promise<CollaboratorView> {
    return this.request(
      "POST",
      `/api/platform/collaborators/${encodeURIComponent(collaboratorId)}/update`,
      patch,
    );
  }

  revokeCollaborator(collaboratorId: string): Promise<CollaboratorView> {
    return this.request(
      "POST",
      `/api/platform/collaborators/${encodeURIComponent(collaboratorId)}/revoke`,
      {},
    );
  }

  listApiTokens(params?: {
    collaboratorId?: string;
    limit?: number;
  }): Promise<ApiTokenView[]> {
    return this.request(
      "GET",
      `/api/platform/api-tokens${buildQuery({
        collaboratorId: params?.collaboratorId,
        limit: params?.limit,
      })}`,
    );
  }

  createApiToken(input: {
    collaboratorId?: string | null;
    name: string;
    scopes?: string[];
    expiresInDays?: number | null;
  }): Promise<{ token: ApiTokenView; plaintext: string }> {
    return this.request("POST", "/api/platform/api-tokens", input);
  }

  revokeApiToken(tokenId: string): Promise<ApiTokenView> {
    return this.request(
      "POST",
      `/api/platform/api-tokens/${encodeURIComponent(tokenId)}/revoke`,
      {},
    );
  }
}
