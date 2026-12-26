import { z } from "zod";
import { executionModelSchema } from "./inference.js";
import { id } from "./model.js";
import { pendingUserInputRequestSchema } from "./user-input.js";

export const executionTargetSummarySchema = z.object({
  id: z.string().min(1),
  kind: z
    .enum([
      "in_process_local",
      "edge_node",
      "managed_ssh",
      "managed_cloud_worker",
    ])
    .nullable()
    .optional(),
  name: z.string(),
  workspace_root: z.string().nullable().optional(),
});
export type ExecutionTargetSummary = z.infer<typeof executionTargetSummarySchema>;
export const executionScopeSchema = z
  .object({
    projectId: id,
    artifactId: id.nullable(),
    conversationId: id.optional(),
    inputId: id.optional(),
    threadId: id.optional(),
    jobCursor: z.string().min(1).max(8192).optional(),
    approvalCursor: z.string().min(1).max(8192).optional(),
    taskRun: z.literal(true).optional(),
  })
  .strict();
export type ExecutionScope = z.infer<typeof executionScopeSchema>;
/** Immutable Runtime delegation edge. Display association is not permission
 * to control either Session; the Host revalidates this fact on every read. */
export const delegationLinkSchema = z
  .object({
    id,
    requestEventId: id,
    parentSessionId: id,
    parentContextId: id,
    parentThreadId: id,
  })
  .strict();
export type DelegationLink = z.infer<typeof delegationLinkSchema>;
/** An execution reference authorizes no mutation or project access. The Host
 * verifies ownership against Runtime facts on every read, not this request. */
export const runtimeExecutionReadScopeSchema = z
  .object({
    runtime: z
      .object({
        sessionId: id,
        contextId: id,
        delegation: delegationLinkSchema.optional(),
      })
      .strict(),
    threadId: id,
    jobCursor: z.string().min(1).max(8192).optional(),
    approvalCursor: z.string().min(1).max(8192).optional(),
    artifactId: z.null(),
    projectId: z.undefined().optional(),
    conversationId: z.undefined().optional(),
    inputId: z.undefined().optional(),
    taskRun: z.undefined().optional(),
  })
  .strict();
export const executionReadScopeSchema = z.union([
  executionScopeSchema,
  runtimeExecutionReadScopeSchema,
]);
export type ExecutionReadScope = z.infer<typeof executionReadScopeSchema>;
export const jobSchema = z.object({
  id: z.string(),
  revision: z.number().int(),
  session_id: z.string(),
  context_id: z.string(),
  tool_name: z.string(),
  /** Display correlation within a single authorized thread, not a control handle. */
  tool_call_id: z.string().nullish(),
  target_id: z.string(),
  thread_id: z.string(),
  status: z.enum([
    "queued",
    "waiting_approval",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "lost",
  ]),
  created_at: z.string(),
  updated_at: z.string(),
  cancel_requested_at: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  exit_code: z.number().nullable().default(null),
  request: z.unknown().optional(),
  request_loaded: z.boolean().optional(),
  execution_target: executionTargetSummarySchema.nullable().optional(),
  command_preview: z.string().nullable().optional(),
  computer_action: z.enum(["observe","release","tab"]).optional(),
  computer_surface: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  computer_tab: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  interaction_action: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  result_event_id: z.string().nullable().default(null),
  approval_ref: z.string().nullable().optional(),
  /** Runtime-verified display metadata; actual Job facts remain unchanged. */
  annotation: z
    .object({ intent: z.string().optional(), result: z.string().optional() })
    .optional(),
});
export const secretRequestMetadataSchema = z.object({
  name: z.string().min(1).max(128),
  label: z.string().max(120).optional(),
  kind: z.enum(["api_key", "password", "token", "private_key", "other"]).optional(),
  suggested_scope: z
    .enum(["runtime", "context", "session", "objective", "execution_target"])
    .optional(),
  replace_existing: z.boolean().default(false),
  target_id: z.string().min(1).max(256).optional(),
});
export type SecretRequestMetadata = z.infer<typeof secretRequestMetadataSchema>;

export const approvalSchema = z.object({
  status: z.literal("pending_human"),
  requested_at: z.string(),
  request: z.object({
    approval_id: z.string(),
    session_id: z.string(),
    context_id: z.string(),
    root_turn_id: z.string().optional(),
    thread_id: z.string().optional(),
    justification: z.string(),
    action: z.record(z.string(), z.unknown()),
    requested: z.record(z.string(), z.unknown()),
    secret_request: secretRequestMetadataSchema.optional(),
    lease_offer: z
      .object({
        principal_id: z.string(),
        agent_id: z.string(),
        session_id: z.string(),
        thread_id: z.string(),
        scope: z.enum(["thread", "objective", "session", "principal"]),
        scope_id: z.string(),
        objective_id: z.string().optional(),
        target_id: z.string(),
        capability: z.string(),
        capabilities: z.array(z.string()).default([]),
        requested: z.record(z.string(), z.unknown()),
        policy_digest: z.string(),
        duration_secs: z.number().int().nonnegative(),
      })
      .optional(),
  }),
});
/** Only human decisions belong in the operator UI. The bounded transport page
 * can contain other states while refreshing. Never infer authority from a Job. */
export function humanApprovalRows(limit: number) {
  return z
    .array(
      z.union([
        approvalSchema,
        z.object({ status: z.literal("pending_auto") }).transform(() => null),
      ]),
    )
    .max(limit)
    .transform((rows) => rows.filter((row) => row !== null));
}
export const sealedForkSummarySchema = z.object({
  model: z.string().nullable(),
  requestedModel: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  maxRounds: z.number().int().nonnegative(),
  completedRounds: z.number().int().nonnegative(),
  activeRound: z.number().int().positive().nullable(),
  frames: z.number().int().nonnegative(),
  observations: z.number().int().nonnegative(),
  historical: z.boolean(),
  executionProfile: z.string().nullable(),
});
export type SealedForkSummary = z.infer<typeof sealedForkSummarySchema>;

export const sealedForkRoundUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type SealedForkRoundUsage = z.infer<typeof sealedForkRoundUsageSchema>;

export const sealedForkActionSchema = z.object({
  tool: z.enum(["read", "recall", "context_tx"]),
  file: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  page: z.number().int().positive().optional(),
  ok: z.boolean().optional(),
});
export const sealedForkRoundSchema = z.object({
  round: z.number().int().positive(),
  actions: z.array(sealedForkActionSchema).optional(),
  actionCount: z.number().int().nonnegative().optional(),
  repeated: z.boolean().optional(),
  model: z.string().nullable(),
  status: z.string(),
  elapsedMs: z.number().int().nonnegative(),
  usage: sealedForkRoundUsageSchema.optional(),
});
export type SealedForkRound = z.infer<typeof sealedForkRoundSchema>;

export const sealedForkDetailSchema = z.object({
  available: z.boolean(),
  historical: z.boolean(),
  model: z.string().nullable(),
  requestedModel: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  maxRounds: z.number().int().nonnegative(),
  completedRounds: z.number().int().nonnegative(),
  activeRound: z.number().int().positive().nullable(),
  frames: z.number().int().nonnegative(),
  observations: z.number().int().nonnegative(),
  executionProfile: z.string().nullable(),
  rounds: z.array(sealedForkRoundSchema),
  resultPreview: z.string().optional(),
  resultTruncated: z.boolean(),
  resultChars: z.number().int().nonnegative().optional(),
  failureReason: z.string().optional(),
});
export type SealedForkDetail = z.infer<typeof sealedForkDetailSchema>;

/** Authorized read projection of real Runtime Threads, not another activity
 * ledger. Roots and parent links retain each execution's original identity. */
export const executionThreadSchema = z.object({
  executionModel: executionModelSchema.nullable().optional(),
  executionTarget: executionTargetSummarySchema.nullable().optional(),
  sealedFork: sealedForkDetailSchema.optional(),
  id: z.string(),
  sessionId: z.string(),
  contextId: z.string(),
  rootId: z.string(),
  parentThreadId: z.string().nullable(),
  title: z.string(),
  summary: z.string().optional(),
  phase: z.string(),
  lifecycle: z.string(),
  controlState: z.string().optional(),
  /** Current, exact Runtime scheduler facts; absent means unknown. */
  waitKinds: z.array(z.string()).optional(),
  waitResources: z.array(z.string()).optional(),
  waitUntil: z.string().optional(),
  /** Exact pending Runtime question, not text inferred from progress. */
  userInputRequest: pendingUserInputRequestSchema.optional(),
  revision: z.number(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
});
export type ExecutionThread = z.infer<typeof executionThreadSchema>;
export const executionSnapshotSchema = z.object({
  jobs: z.array(jobSchema),
  approvals: z.array(approvalSchema.extend({ fingerprint: z.string() })),
  limit: z.number(),
  nextJobCursor: z.string().max(8192).nullish(),
  nextApprovalCursor: z.string().max(8192).nullish(),
  threads: z.array(executionThreadSchema).optional(),
  threadsTruncated: z.boolean().optional(),
});
export const executionAttentionSchema = z.object({
  available: z.boolean(),
  hasMore: z.boolean().optional(),
  approvals: z.array(
    z.object({
      scope: executionScopeSchema,
      approval: approvalSchema.extend({ fingerprint: z.string() }),
    }),
  ),
});
export type ExecutionAttention = z.infer<typeof executionAttentionSchema>;
export type ExecutionSnapshot = z.infer<typeof executionSnapshotSchema>;
export const executionApprovalStatusSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("pending"),
      approval: approvalSchema.extend({ fingerprint: z.string() }),
    })
    .strict(),
  z
    .object({
      status: z.literal("resolved"),
      approval: z.null(),
    })
    .strict(),
]);
export type ExecutionApprovalStatus = z.infer<
  typeof executionApprovalStatusSchema
>;
export const executionControlSchema = z
  .object({
    scope: executionReadScopeSchema,
    action: z.discriminatedUnion("type", [
      z
        .object({
          type: z.enum(["cancel-thread", "pause-thread", "resume-thread"]),
          threadId: id,
          revision: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          type: z.literal("supersede-thread"),
          threadId: id,
          revision: z.number().int().positive(),
          intent: z.string().trim().min(1).max(64000),
        })
        .strict(),
      z
        .object({
          type: z.literal("cancel-job"),
          jobId: id,
          revision: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          type: z.enum([
            "allow-once",
            "deny",
            "allow-objective",
            "allow-session",
          ]),
          approvalId: id,
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
      z
        .object({
          type: z.literal("allow-principal"),
          approvalId: id,
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          appInteraction: z.boolean().optional(),
        })
        .strict(),
      z
        .object({
          type: z.literal("allow-thread"),
          approvalId: id,
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          appInteraction: z.boolean(),
        })
        .strict(),
      z
        .object({
          type: z.enum(["batch-allow-once", "batch-deny"]),
          items: z
            .array(
              z
                .object({
                  approvalId: id,
                  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
                })
                .strict(),
            )
            .min(2)
            .max(32),
        })
        .strict(),
      z.object({ type: z.literal("cancel-delegation") }).strict(),
    ]),
  })
  .strict()
  .superRefine(({ scope, action }, context) => {
    const runtime = "runtime" in scope;
    const delegated = runtime && !!scope.runtime.delegation;
    const threadAction = [
      "cancel-thread",
      "pause-thread",
      "resume-thread",
      "supersede-thread",
    ].includes(action.type);
    if (
      (delegated && action.type !== "cancel-delegation") ||
      (action.type === "cancel-delegation" && !delegated) ||
      (runtime && !delegated && !threadAction)
    )
      context.addIssue({
        code: "custom",
        path: ["action"],
        message: "控制动作与执行来源不匹配。",
      });
    if (
      (action.type === "batch-allow-once" || action.type === "batch-deny") &&
      new Set(action.items.map((item) => item.approvalId)).size !==
        action.items.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["action", "items"],
        message: "批量审批不能包含重复的请求。",
      });
    }
  });
export type ExecutionControl = z.infer<typeof executionControlSchema>;
export type ExecutionThreadControl = Extract<
  ExecutionControl["action"],
  { threadId: string }
>;
export function isExecutionThreadControl(
  action: ExecutionControl["action"],
): action is ExecutionThreadControl {
  return "threadId" in action;
}
export type ExecutionApprovalControl = Extract<
  ExecutionControl["action"],
  { approvalId: string }
>;
export function isExecutionApprovalControl(
  action: ExecutionControl["action"],
): action is ExecutionApprovalControl {
  return "approvalId" in action;
}
export type ExecutionBatchApprovalControl = Extract<
  ExecutionControl["action"],
  { type: "batch-allow-once" | "batch-deny" }
>;

const BATCHABLE_FILE_TOOLS = new Set([
  "read",
  "read_file",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "list_files",
  "search",
  "apply_patch",
]);
const ALLOWED_FILE_REQUEST_KEYS = new Set([
  "read_roots",
  "write_roots",
  "network",
  "secret_env",
]);
const MAX_BATCH_APPROVAL_ITEMS = 32;

export function isSecretInputApproval(
  approval: z.infer<typeof approvalSchema>,
): boolean {
  if (approval.request.secret_request) return true;
  const action = approval.request.action;
  return (
    action.kind === "tool_operation" &&
    action.tool === "request_secret" &&
    action.operation === "provide_secret"
  );
}

export function secretInputAlias(
  approval: z.infer<typeof approvalSchema>,
): string | null {
  const fromMeta = approval.request.secret_request?.name?.trim();
  if (fromMeta) return fromMeta;
  const target = approval.request.action.target;
  if (typeof target === "string" && target.trim()) return target.trim();
  return null;
}

export function isBatchableFileApproval(
  approval: z.infer<typeof approvalSchema>,
): boolean {
  if (approval.status !== "pending_human") return false;
  if (isSecretInputApproval(approval)) return false;
  const action = approval.request.action;
  if (
    action.kind !== "tool_operation" ||
    typeof action.tool !== "string" ||
    !BATCHABLE_FILE_TOOLS.has(action.tool)
  ) {
    return false;
  }
  const requested = approval.request.requested;
  for (const key of Object.keys(requested)) {
    if (!ALLOWED_FILE_REQUEST_KEYS.has(key)) return false;
  }
  if (requested.network !== undefined && requested.network !== false) {
    return false;
  }
  if (requested.secret_env !== undefined) {
    if (
      !Array.isArray(requested.secret_env) ||
      requested.secret_env.length > 0
    ) {
      return false;
    }
  }
  const readRoots = requested.read_roots;
  const writeRoots = requested.write_roots;
  if (
    readRoots !== undefined &&
    (!Array.isArray(readRoots) ||
      !readRoots.every((entry) => typeof entry === "string" && entry.trim().length > 0))
  ) {
    return false;
  }
  if (
    writeRoots !== undefined &&
    (!Array.isArray(writeRoots) ||
      !writeRoots.every((entry) => typeof entry === "string" && entry.trim().length > 0))
  ) {
    return false;
  }
  const readCount = Array.isArray(readRoots) ? readRoots.length : 0;
  const writeCount = Array.isArray(writeRoots) ? writeRoots.length : 0;
  return readCount + writeCount > 0;
}

export function batchableFileApprovalPaths(
  approval: z.infer<typeof approvalSchema>,
): { tool: string; readPaths: string[]; writePaths: string[] } {
  const action = approval.request.action;
  const requested = approval.request.requested;
  return {
    tool: typeof action.tool === "string" ? action.tool : "",
    readPaths: Array.isArray(requested.read_roots)
      ? requested.read_roots.filter((p): p is string => typeof p === "string")
      : [],
    writePaths: Array.isArray(requested.write_roots)
      ? requested.write_roots.filter((p): p is string => typeof p === "string")
      : [],
  };
}

export type GroupedApprovalEntry<T> =
  | { kind: "single"; entry: T }
  | { kind: "batch"; key: string; scope: ExecutionScope; entries: T[] };

export function groupBatchableApprovals<
  T extends {
    scope: ExecutionScope;
    approval: z.infer<typeof approvalSchema> & { fingerprint: string };
  },
>(entries: readonly T[]): GroupedApprovalEntry<T>[] {
  const buckets = new Map<string, T[]>();
  const order: Array<
    | { kind: "single"; entry: T }
    | { kind: "bucket"; key: string }
  > = [];
  for (const entry of entries) {
    if (!isBatchableFileApproval(entry.approval)) {
      order.push({ kind: "single", entry });
      continue;
    }
    const key = JSON.stringify([
      entry.scope.projectId,
      entry.scope.conversationId ?? "",
      entry.scope.inputId ?? "",
      entry.scope.threadId ?? "",
      entry.approval.request.session_id,
    ]);
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      order.push({ kind: "bucket", key });
    }
    list.push(entry);
  }
  const result: GroupedApprovalEntry<T>[] = [];
  for (const slot of order) {
    if (slot.kind === "single") {
      result.push(slot);
      continue;
    }
    const list = buckets.get(slot.key)!;
    for (let offset = 0; offset < list.length; offset += MAX_BATCH_APPROVAL_ITEMS) {
      const chunk = list.slice(offset, offset + MAX_BATCH_APPROVAL_ITEMS);
      if (chunk.length >= 2) {
        result.push({
          kind: "batch",
          key: `${slot.key}#${offset}`,
          scope: chunk[0]!.scope,
          entries: chunk,
        });
      } else {
        result.push({ kind: "single", entry: chunk[0]! });
      }
    }
  }
  return result;
}

export type ComputerApproval = "observe" | "app_interaction";
const computerAction =
  /^(observe|observe_control|focus|click|double_click|right_click|hover|scroll|horizontal_scroll|press|show_menu|set_scroll):([1-9]\d*-([1-9]\d*-\d+-\d+))$/;
/** Runtime formats the cached name before the first reason separator. The
 * model's reason can itself contain " · " and is never an application label.
 * A name may only restrict an offer; the process and permissions still come
 * exclusively from the exact action and capability checked below. */
export function computerApprovalSubject(
  request: z.infer<typeof approvalSchema>["request"],
) {
  const operation = String(request.action.operation);
  const window =
    request.action.tool === "computer_use" &&
    /^[a-z_]+:\d+(?:-\d+){3}(?::|$)/.test(operation);
  const [header, ...reason] = request.justification.split(" — ");
  const match = window && /^[^·—]+ · (.+)$/u.exec(header!);
  const name = match ? match[1]!.trim() : "";
  const application =
    name &&
    [...name].length <= 64 &&
    !/[\p{Cc}\p{Cf}]|\d+(?:-\d+){3}|[a-f0-9]{24,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/iu.test(
      name,
    )
      ? name
      : undefined;
  return { window, application, reason: reason.join(" — ").trim() };
}
export function emptyApprovalDelta(delta: Record<string, unknown>): boolean {
  return Object.entries(delta).every(([key, value]) =>
    key === "network"
      ? value === false
      : ["read_roots", "write_roots", "secret_env"].includes(key) &&
        Array.isArray(value) &&
        value.length === 0,
  );
}

/** The lease is tied to a window or to one running app (PID and start time).
 * A new instance of the same app has a different identity. The user must see
 * exactly the same boundary as the Host validates on the fresh point read. */
export function computerApproval(
  approval: z.infer<typeof approvalSchema>,
): ComputerApproval | undefined {
  const {
    action,
    lease_offer: offer,
    thread_id,
    session_id,
  } = approval.request;
  if (
    action.kind !== "tool_operation" ||
    action.tool !== "computer_use" ||
    typeof action.operation !== "string" ||
    !offer ||
    offer.scope !== "thread" ||
    !thread_id ||
    !offer.target_id ||
    offer.thread_id !== thread_id ||
    offer.scope_id !== thread_id ||
    offer.session_id !== session_id ||
    !(offer.duration_secs > 0) ||
    !emptyApprovalDelta(offer.requested) ||
    !emptyApprovalDelta(approval.request.requested) ||
    offer.capability !== `computer_use:${action.operation}` ||
    offer.capabilities.length !== 1
  )
    return;
  const match = computerAction.exec(action.operation);
  if (!match || !computerApprovalSubject(approval.request).application) return;
  const access = match[1] === "observe" ? "observe" : "app_interaction";
  const resource = access === "observe" ? match[2] : match[3];
  if (offer.capabilities[0] !== `computer_use:${access}:${resource}`) return;
  return access;
}
/** Reusable grants require an actual, finite Runtime offer. A displayed
 * goal association is not proof of causal supervision of this approval. */
export function reusableApprovalScopes(
  approval: z.infer<typeof approvalSchema>,
  jobs: z.infer<typeof jobSchema>[] = [],
): ("thread" | "objective" | "session" | "principal")[] {
  if (isSecretInputApproval(approval)) return [];
  const request = approval.request,
    offer = request.lease_offer;
  if (
    !offer ||
    offer.session_id !== request.session_id ||
    offer.thread_id !== request.thread_id ||
    !(offer.duration_secs > 0)
  )
    return [];
  if (computerApproval(approval)) return ["thread", "principal"];
  const subject = computerApprovalSubject(request);
  // Reject inconsistent or overbroad offers instead of falling through
  // to the general Objective/Session controls.
  if (
    (subject.window && !subject.application) ||
    (request.action.tool === "computer_use" &&
      computerAction.test(String(request.action.operation))) ||
    [offer.capability, ...offer.capabilities].some((value) =>
      /^computer_use:(observe|app_interaction):/.test(value),
    )
  )
    return [];
  const objective =
    offer.scope === "objective" ||
    !!offer.objective_id ||
    jobs.some((job) => {
      const value = job.request;
      return (
        job.approval_ref === request.approval_id &&
        job.session_id === request.session_id &&
        job.context_id === request.context_id &&
        job.thread_id === request.thread_id &&
        !!value &&
        typeof value === "object" &&
        "_morphz_capability_lease_objective_id" in value &&
        typeof value._morphz_capability_lease_objective_id === "string" &&
        !!value._morphz_capability_lease_objective_id
      );
    });
  return objective
    ? ["objective", "session", "principal"]
    : ["session", "principal"];
}
export const jobStatusLabel: Record<
  z.infer<typeof jobSchema>["status"],
  string
> = {
  queued: "排队中",
  waiting_approval: "等待批准",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  lost: "需核对结果",
};
