/** Stable Morphz HTTP client surface for Session Service v1. */

export { objectiveIsTerminal } from "./runtime-state.ts";
export { userInputAnswerText } from "./user-input.ts";
export type {
  PendingUserInputRequest,
  UserInputAnswer,
  UserInputDestination,
  UserInputOption,
  UserInputQuestion,
} from "./user-input.ts";

export interface MorphzPrincipal {
  id: string;
  displayName?: string;
}

export interface MorphzClientOptions {
  baseUrl: string;
  serviceToken?: string;
  fetch?: typeof globalThis.fetch;
}

export interface CreateSessionInput {
  id?: string;
  agent_id?: string;
  parent_session_id?: string;
  title?: string;
  mount?:
    | { type: "existing_context"; context_id: string }
    | { type: "new_blank_context"; context_id?: string; context_title?: string }
    | {
        type: "new_context_from_mind";
        source_context_id: string;
        source_version?: number;
        context_id?: string;
        context_title?: string;
      };
  /** Optional atomic initial context-sharing policy (`"shared"` by default). */
  context_sharing?: SessionContextSharing;
}

export interface CreateContextInput {
  id?: string;
  agent_id?: string;
  title?: string;
}

export interface ContextRecord {
  id: string;
  agent_id: string;
  title: string;
  [key: string]: unknown;
}

/** Structured Context components; this namespace contains types, not a client instance. */
export namespace context {
  export interface CustomKey {
    agent_id: string;
    namespace: string;
    principal_scope?: string;
  }
  export interface PutCustomCommand {
    command_id: string;
    expected_revision: number;
    key: CustomKey;
    schema_tag: string;
    body_sexpr: string;
    /** Trusted editor state, stored atomically but never projected to the model. */
    authoring_state_sexpr?: string;
    enabled: boolean;
  }
  export interface Custom {
    entry_id: string;
    key: CustomKey;
    revision: number;
    schema_tag: string;
    canonical_sexpr: string;
    /** Operator-only authoring state; omitted from Thread manifests. */
    canonical_authoring_state?: string;
    canonical_format_version: number;
    content_hash: string;
    enabled: boolean;
    created_by: string;
    created_at: string;
  }
  export interface CustomCommandReceipt {
    command_id: string;
    actor_authority_id: string;
    request_hash: string;
    entry_id: string;
    expected_revision: number;
    committed_revision: number;
    committed_at: string;
  }
  export type CustomMutation =
    | {
        status: "committed";
        record: Custom;
        receipt: CustomCommandReceipt;
        duplicate: boolean;
      }
    | { status: "conflict"; current: Custom | null }
    | { status: "not_found" };
  export interface ThreadCustomManifest {
    thread_id: string;
    agent_id: string;
    initiating_principal_id: string | null;
    manifest_hash: string;
    compiler_hash: string;
    bound_at: string;
    entries: Custom[];
  }
}

// Convenient top-level aliases of the canonical Context type contract.
export type CustomSummary = Pick<context.Custom, "entry_id" | "key" | "revision" | "schema_tag" | "content_hash" | "enabled" | "created_at">;
export interface CustomPage { entries: CustomSummary[]; has_more: boolean; next_cursor: string | null; }
export interface ProductPageOptions { cursor?: string; limit?: number; }
export type Custom = context.Custom;
export type CustomKey = context.CustomKey;
export type PutCustomCommand = context.PutCustomCommand;
export type CustomCommandReceipt = context.CustomCommandReceipt;
export type CustomMutation = context.CustomMutation;
export type ThreadCustomManifest = context.ThreadCustomManifest;

export type SessionStatus = "active" | "archived";

export interface UpdateSessionInput {
  title?: string;
  status?: SessionStatus;
  model_alias?: string;
  reasoning_effort?: string;
}

export type SessionPermissionModePatch =
  | "inherit"
  | "request_approval"
  | "auto_review"
  | "full_access";

export type SessionSandboxMode = "workspace-write" | "danger-full-access";

export type SessionContextSharing = "shared" | "isolated";

export interface UpdateSessionPolicyInput {
  permission_mode?: SessionPermissionModePatch;
  sandbox_mode?: SessionSandboxMode;
  /** `"inherit"` (or empty string) restores Runtime inheritance. */
  default_target_id?: string;
  /** Owning Principal or Operator (`403 Forbidden` for non-owning Principals). */
  context_sharing?: SessionContextSharing;
}

export interface SessionRecord {
  id: string;
  agent_id: string;
  context_id: string;
  title: string;
  status: SessionStatus;
  context_sharing?: SessionContextSharing;
  [key: string]: unknown;
}

/** One Runtime-owned directory page. Reading never drains the continuation. */
export interface SessionPage {
  sessions: SessionRecord[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface SessionListOptions {
  includeArchived?: boolean;
  cursor?: string;
  /** Runtime default: 50; maximum: 200. */
  limit?: number;
}

/** Runtime-owned lineage facts, without Thread bodies or physical Job data. */
export interface ThreadFamilyMember {
  id: string;
  session_id: string;
  context_id: string;
  root_turn_id: string;
  parent_thread_id: string | null;
  revision: number;
  generation: number;
}

export interface ThreadFamily {
  session_id: string;
  context_id: string;
  selected_thread_id: string;
  generated_at: string;
  /** Selected Thread first, then its real descendants in breadth-first order. */
  threads: ThreadFamilyMember[];
  /** Counts the selected Thread as well as descendants; between 1 and 64. */
  limit: number;
  /** True only when this bounded family omits further descendants. */
  has_more: boolean;
}

export interface MorphzEvent {
  id: string;
  topic: string;
  sequence?: number | null;
  payload: Record<string, unknown>;
  [key: string]: unknown;
}

export type AuthTicketPurpose = "ws" | "resource";

export interface AuthTicketReceipt {
  ticket: string;
  purpose: AuthTicketPurpose;
  expires_in_seconds: number;
}

export interface SessionEventsPage {
  events: MorphzEvent[];
  next_before_sequence: number | null;
  latest_sequence: number | null;
}

export type SessionEventsOptions = {
  afterSequence?: number;
  beforeSequence?: number;
  /** Runtime default: 100; maximum: 1000. */
  limit?: number;
  conversationOnly?: boolean;
  rootTurnId?: string;
  attemptId?: string;
  /** Explicit lane selector: `"main"` or a specific lane ID. */
  lane?: string;
};

export interface MessageReceipt {
  /** Original lease receipt. Retrying a send never renews a revoked or expired lease. */
  write_lease?: { id: string; revision: number; expires_at: string };
  accepted: boolean;
  duplicate: boolean;
  event_id: string;
  client_message_id: string;
}

export type ApprovalScope = "once" | "thread" | "objective" | "session";
export interface SessionApprovalCommand {
  expected_revision: number;
  decision: "allow_once" | "allow_thread" | "allow_objective" | "allow_session" | "deny";
}
export interface SessionApproval {
  id: string;
  revision: number;
  status: "pending_auto" | "pending_human" | "allowed" | "denied" | "cancelled";
  action: { kind: "shell"; command: string; cwd: string }
    | { kind: "tool_operation"; tool: string; operation: string; target: string | null };
  requested: { network: boolean; read_roots: string[]; write_roots: string[]; secret_env: string[] };
  justification: string;
  thread_id: string;
  target_id: string;
  objective_id: string | null;
  requested_scope: ApprovalScope;
  available_scopes: ApprovalScope[];
  lease_duration_secs: number | null;
  created_at: string;
  decided_at: string | null;
}
export interface SessionApprovalPage {
  approvals: SessionApproval[];
  truncated: boolean;
  has_more: boolean;
  next_cursor: string | null;
}

export interface SessionApprovalPageOptions {
  cursor?: string;
  /** Runtime default: 50; maximum: 200. */
  limit?: number;
}

export type MessageAttachmentStageStatus = "uploading" | "ready" | "consumed";

export interface MessageAttachmentStage {
  stage_id: string;
  principal_id: string;
  session_id: string;
  client_message_id: string;
  name: string;
  media_type: string;
  size_bytes: number;
  offset: number;
  expected_sha256: string | null;
  sha256: string | null;
  status: MessageAttachmentStageStatus;
  created_at: string;
  expires_at: string;
  consumed_event_id: string | null;
}

export interface MessageAttachmentStagePage { stages: MessageAttachmentStage[]; has_more: boolean; next_cursor: string | null; }
export interface CreateMessageAttachmentStageInput {
  stage_id?: string;
  client_message_id: string;
  name: string;
  media_type: string;
  size_bytes: number;
  expected_sha256?: string;
}

export interface SendMessageOptions {
  /** Starting preference for a new request. Chat may upgrade in place. */
  initial_posture?: "chat" | "work";
  /** Operator only. Up to 8 absolute local directories for this Thread's sandbox. */
  write_roots?: string[];
  input_destination?:
    | { kind: 'thread'; thread_id: string; generation: number }
    | { kind: 'objective'; objective_id: string; generation: number; reply_to_request_id?: string }
    | import('./user-input.ts').UserInputDestination;
  attachments?: Array<{
    name: string;
    media_type: string;
    data_base64: string;
  }>;
  staged_attachment_ids?: string[];
  references?: Array<{ kind: "session"; session_id: string }>;
  dispatch_mode?: "interrupt" | "parallel" | "follow_up";
  model_alias?: string;
  reasoning_effort?: string;
  target_id?: string;
}

export class MorphzHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "MorphzHttpError";
    this.status = status;
    this.code = code;
  }
}

function pageQuery(options: { cursor?: string; limit?: number }, maxCursorLength = 2048): URLSearchParams {
  const query = new URLSearchParams();
  if (options.cursor !== undefined) {
    if (typeof options.cursor !== "string" || !options.cursor || options.cursor.length > maxCursorLength)
      throw new RangeError(`cursor must be a nonempty Runtime cursor of at most ${maxCursorLength} characters`);
    query.set("cursor", options.cursor);
  }
  if (options.limit !== undefined) {
    boundedInteger(options.limit, "limit", 1, 200);
    query.set("limit", String(options.limit));
  }
  return query;
}

function boundedInteger(value: number, name: string, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
}

function optionalId(value: string | undefined, name: string, max: number): void {
  if (value !== undefined && (typeof value !== "string" || !value || new TextEncoder().encode(value).byteLength > max))
    throw new RangeError(`${name} must be a nonempty string of at most ${max} UTF-8 bytes`);
}

export class MorphzClient {
  readonly baseUrl: string;
  readonly serviceToken?: string;
  readonly fetch: typeof globalThis.fetch;

  constructor(options: MorphzClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.serviceToken = options.serviceToken;
    // Browser fetch is a host function, not a method of this SDK instance.
    const transport = options.fetch ?? globalThis.fetch;
    this.fetch = (input, init) => transport(input, init);
  }

  createContext(input: CreateContextInput): Promise<ContextRecord> {
    return this.call("/api/contexts", undefined, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** The trusted ingress supplies the authenticated assertion; no Session is created. */
  ensureAuthenticatedPrincipal(principal?: MorphzPrincipal): Promise<{principal_id:string}> {
    return this.call("/api/principal/self",principal,{method:"POST"});
  }

  /** Operator/trusted Host only. A Principal header is not Custom write authority. */
  async listCustomAsOperator(
    agentId: string,
    principalScope?: string,
    options: ProductPageOptions = {},
  ): Promise<CustomPage> {
    const query = pageQuery(options, 8192);
    if (options.limit !== undefined) boundedInteger(options.limit, "limit", 1, 100);
    if (principalScope !== undefined) query.set("principal_scope", principalScope);
    return this.call(
      `/api/admin/agents/${encodeURIComponent(agentId)}/custom${query.size ? `?${query}` : ""}`,
      undefined,
    );
  }

  getCustomAsOperator(key: context.CustomKey): Promise<context.Custom> {
    return this.call(this.customPath(key), undefined);
  }

  /** Conflict is a 409 MorphzHttpError; retries must reuse the same command_id. */
  putCustomAsOperator(
    command: context.PutCustomCommand,
  ): Promise<context.CustomMutation> {
    if (
      !Number.isSafeInteger(command.expected_revision) ||
      command.expected_revision < 0
    )
      throw new Error("expected_revision must be a nonnegative safe integer");
    return this.call(this.customPath(command.key), undefined, {
      method: "PUT",
      body: JSON.stringify(command),
    });
  }

  threadCustomAsOperator(
    threadId: string,
  ): Promise<context.ThreadCustomManifest> {
    return this.call(
      `/api/admin/threads/${encodeURIComponent(threadId)}/custom`,
      undefined,
    );
  }

  private customPath(key: context.CustomKey): string {
    const query =
      key.principal_scope === undefined
        ? ""
        : `?${new URLSearchParams({ principal_scope: key.principal_scope })}`;
    return `/api/admin/agents/${encodeURIComponent(key.agent_id)}/custom/${encodeURIComponent(key.namespace)}${query}`;
  }

  async createSession(
    principal: MorphzPrincipal,
    input: CreateSessionInput,
  ): Promise<SessionRecord> {
    return this.call("/api/sessions", principal, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  async claimLegacySession(
    principal: MorphzPrincipal,
    sessionId: string,
  ): Promise<SessionRecord> {
    const result = await this.call<{ session: SessionRecord }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/principal`,
      principal,
      { method: "POST" },
    );
    return result.session;
  }

  getSession(
    principal: MorphzPrincipal,
    sessionId: string,
  ): Promise<SessionRecord> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      principal,
    );
  }

  /** Read exact same-Session/Context descendants, not recent Context history.
   * This never includes ancestors or siblings, grants control authority,
   * retries a request, or falls back when an older Runtime lacks the endpoint.
   */
  sessionThreadFamily(
    principal: MorphzPrincipal,
    sessionId: string,
    threadId: string,
    limit = 64,
  ): Promise<ThreadFamily> {
    if (!principal?.id) throw new Error("principal.id is required");
    if (!sessionId) throw new Error("sessionId is required");
    if (!threadId) throw new Error("threadId is required");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
      throw new RangeError(
        "Thread family limit must be an integer between 1 and 64",
      );
    const query = new URLSearchParams({ limit: String(limit) });
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/threads/${encodeURIComponent(threadId)}/family?${query}`,
      principal,
      { method: "GET" },
    );
  }

  updateSession(
    principal: MorphzPrincipal,
    sessionId: string,
    input: UpdateSessionInput,
  ): Promise<SessionRecord> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      principal,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  updateSessionPolicy(
    principal: MorphzPrincipal,
    sessionId: string,
    input: UpdateSessionPolicyInput,
  ): Promise<SessionRecord> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/policy`,
      principal,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  /** Operator/trusted Host policy update without requiring a Session Principal header. */
  updateSessionPolicyAsOperator(
    sessionId: string,
    input: UpdateSessionPolicyInput,
  ): Promise<SessionRecord> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/policy`,
      undefined,
      { method: "PATCH", body: JSON.stringify(input) },
    );
  }

  listSessions(
    principal: MorphzPrincipal,
    options: SessionListOptions = {},
  ): Promise<SessionPage> {
    if (typeof options !== "object" || options === null)
      throw new TypeError("Session list options must be an object");
    if (options.includeArchived !== undefined && typeof options.includeArchived !== "boolean")
      throw new TypeError("includeArchived must be a boolean");
    const query = pageQuery(options);
    query.set("include_archived", String(options.includeArchived ?? false));
    return this.call(
      `/api/sessions?${query}`,
      principal,
    );
  }

  /** Probe the authenticated Runtime, never infer support from a model or a format ID. */
  sessionIoCapabilities(
    principal: MorphzPrincipal,
  ): Promise<{ enabled: boolean; initial_postures?: string[] }> {
    return this.call("/api/session-io/capabilities", principal);
  }

  async sendMessage(
    principal: MorphzPrincipal,
    sessionId: string,
    text: string,
    clientMessageId: string,
    options: SendMessageOptions = {},
  ): Promise<MessageReceipt> {
    if (options.initial_posture !== undefined) {
      if (options.input_destination)
        throw new Error("Directed input inherits its posture");
      const supported = await this.sessionIoCapabilities(principal);
      if (
        !supported.enabled ||
        !supported.initial_postures?.includes(options.initial_posture)
      ) {
        throw new Error("Runtime does not support this initial_posture");
      }
    }
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      principal,
      {
        method: "POST",
        body: JSON.stringify({
          ...options,
          text,
          client_message_id: clientMessageId,
        }),
      },
    );
  }

  /** Revoke an owned lease at its observed revision. No operator token is required. */
  revokeCapabilityLease(
    principal: MorphzPrincipal,
    id: string,
    expectedRevision: number,
    reason?: string,
  ): Promise<{ id: string; revision: number; status: "revoked"; expires_at: string }> {
    return this.call(
      `/api/capability-leases/${encodeURIComponent(id)}`,
      principal,
      {
        method: "DELETE",
        body: JSON.stringify({ expected_revision: expectedRevision, reason }),
      },
    );
  }

  createMessageAttachmentStage(
    principal: MorphzPrincipal,
    sessionId: string,
    input: CreateMessageAttachmentStageInput,
  ): Promise<MessageAttachmentStage> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages`,
      principal,
      { method: "POST", body: JSON.stringify(input) },
    );
  }

  sessionPendingApprovals(
    principal: MorphzPrincipal,
    sessionId: string,
    options: SessionApprovalPageOptions = {},
  ): Promise<SessionApprovalPage> {
    if (typeof options !== "object" || options === null)
      throw new TypeError("Approval page options must be an object");
    const query = pageQuery(options);
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals${query.size ? `?${query}` : ""}`,
      principal,
    );
  }

  sessionApproval(principal: MorphzPrincipal, sessionId: string, approvalId: string): Promise<SessionApproval> {
    return this.call(`/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, principal);
  }

  decideSessionApproval(principal: MorphzPrincipal, sessionId: string, approvalId: string, command: SessionApprovalCommand): Promise<SessionApproval> {
    return this.call(`/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`, principal,
      { method: "POST", body: JSON.stringify({ expected_revision: command.expected_revision, decision: command.decision }) });
  }

  getMessageAttachmentStage(
    principal: MorphzPrincipal,
    sessionId: string,
    stageId: string,
  ): Promise<MessageAttachmentStage> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages/${encodeURIComponent(stageId)}`,
      principal,
    );
  }

  listMessageAttachmentStages(
    principal: MorphzPrincipal, sessionId: string, clientMessageId?: string,
    options: ProductPageOptions = {},
  ): Promise<MessageAttachmentStagePage> {
    const query=pageQuery(options,8192);
    if(options.limit!==undefined) boundedInteger(options.limit,"limit",1,100);
    if(clientMessageId) query.set("client_message_id",clientMessageId);
    return this.call(`/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages${query.size ? `?${query}` : ""}`,principal);
  }

  uploadMessageAttachmentStage(
    principal: MorphzPrincipal,
    sessionId: string,
    stageId: string,
    offset: number,
    body: BodyInit,
  ): Promise<MessageAttachmentStage> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages/${encodeURIComponent(stageId)}/content`,
      principal,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-morphz-upload-offset": String(offset),
        },
        body,
      },
    );
  }

  cancelMessageAttachmentStage(
    principal: MorphzPrincipal,
    sessionId: string,
    stageId: string,
  ): Promise<void> {
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages/${encodeURIComponent(stageId)}`,
      principal,
      { method: "DELETE" },
    );
  }

  sessionEvents(
    principal: MorphzPrincipal,
    sessionId: string,
    options: SessionEventsOptions = {},
  ): Promise<SessionEventsPage> {
    if (typeof options !== "object" || options === null)
      throw new TypeError("Event page options must be an object");
    if (options.afterSequence !== undefined && options.beforeSequence !== undefined)
      throw new RangeError("afterSequence and beforeSequence cannot be used together");
    const query = new URLSearchParams();
    for (const [name, value] of [
      ["after_sequence", options.afterSequence],
      ["before_sequence", options.beforeSequence],
      ["limit", options.limit],
    ] as const) {
      if (value !== undefined) {
        boundedInteger(value, name, name === "limit" ? 1 : 0, name === "limit" ? 1000 : Number.MAX_SAFE_INTEGER);
        query.set(name, String(value));
      }
    }
    if (options.conversationOnly !== undefined) {
      if (typeof options.conversationOnly !== "boolean")
        throw new TypeError("conversationOnly must be a boolean");
      query.set("conversation_only", String(options.conversationOnly));
    }
    optionalId(options.rootTurnId, "rootTurnId", 512);
    optionalId(options.attemptId, "attemptId", 256);
    if (options.attemptId !== undefined && options.rootTurnId === undefined)
      throw new RangeError("attemptId requires rootTurnId");
    if (options.rootTurnId !== undefined) query.set("root_turn_id", options.rootTurnId);
    if (options.attemptId !== undefined) query.set("attempt_id", options.attemptId);
    if (options.lane !== undefined) {
      optionalId(options.lane, "lane", 128);
      query.set("lane", options.lane);
    }
    return this.call(
      `/api/sessions/${encodeURIComponent(sessionId)}/events${query.size ? `?${query}` : ""}`,
      principal,
    );
  }

  /** Exchange the service credential for a short-lived single-use ticket. */
  issueAuthTicket(
    purpose: AuthTicketPurpose = "ws",
    principal?: MorphzPrincipal,
  ): Promise<AuthTicketReceipt> {
    return this.call("/api/auth/ticket", principal, {
      method: "POST",
      body: JSON.stringify({ purpose }),
    });
  }

  /**
   * Build a WebSocket URL for a single-Session subscription using a fresh
   * single-use auth ticket (never embedding the service credential in the URL).
   * Call once per initial connection and again for each reconnect.
   */
  async sessionWebSocketUrl(
    principal: MorphzPrincipal,
    sessionId: string,
  ): Promise<string> {
    if (!principal.id) throw new Error("principal.id is required");
    const url = new URL("/ws", this.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("session_id", sessionId);
    url.searchParams.set("principal_id", principal.id);
    if (this.serviceToken) {
      const receipt = await this.issueAuthTicket("ws", principal);
      if (!receipt?.ticket) {
        throw new Error("Runtime did not return a WebSocket auth ticket");
      }
      url.searchParams.set("ticket", receipt.ticket);
    }
    return url.toString();
  }

  private async call<T>(
    path: string,
    principal: MorphzPrincipal | undefined,
    init: RequestInit = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    if (principal) {
      if (!principal.id) throw new Error("principal.id is required");
      headers.set("x-morphz-principal", principal.id);
      if (
        principal.displayName &&
        /^[\x20-\x7e]{1,200}$/.test(principal.displayName)
      )
        headers.set("x-morphz-principal-name", principal.displayName);
    }
    if (this.serviceToken)
      headers.set("authorization", `Bearer ${this.serviceToken}`);
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: string | { code?: string; message?: string };
      };
      const detail =
        typeof body.error === "string"
          ? body.error
          : body.error?.message ?? `Morphz HTTP ${response.status}`;
      const code = typeof body.error === "object" ? body.error?.code : undefined;
      throw new MorphzHttpError(response.status, detail, code);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}
