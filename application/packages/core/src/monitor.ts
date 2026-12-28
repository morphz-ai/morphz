import { z } from "zod";

export const monitorTabSchema = z.enum(["cockpit", "processes", "context", "tokens", "thread-cache", "request-note"]);
export type MonitorTab = z.infer<typeof monitorTabSchema>;

export const monitorReadRequestSchema = z
  .object({
    tab: monitorTabSchema,
    sessionId: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,200}$/).optional(),
    usageEventId: z.string().regex(/^model_usage_[A-Za-z0-9._:-]{1,256}$/).optional(),
    threadId: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,200}$/).optional(),
    projectId: z.string().min(1).max(160).optional(),
    conversationId: z.string().min(1).max(160).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    beforeSequence: z.number().int().positive().optional(),
  })
  .strict()
  .refine((q) => q.tab === "request-note"
    ? !!q.sessionId && !!q.usageEventId && q.limit === undefined &&
      q.beforeSequence === undefined && q.conversationId === undefined
    : q.sessionId === undefined && q.usageEventId === undefined)
  .refine((q) =>
    q.tab === "thread-cache"
      ? !!q.threadId && q.limit === undefined && q.beforeSequence === undefined
      : q.threadId === undefined,
  );
export type MonitorReadRequest = z.infer<typeof monitorReadRequestSchema>;

export const monitorControlActionSchema = z.enum([
  "objective-pause",
  "objective-resume",
  "job-cancel",
  "delegation-cancel",
  "schedule-cancel",
]);
export type MonitorControlAction = z.infer<typeof monitorControlActionSchema>;

export const monitorControlRequestSchema = z
  .object({
    action: monitorControlActionSchema,
    targetId: z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/),
    expectedRevision: z.number().int().positive().optional(),
    projectId: z.string().min(1).max(160).optional(),
  })
  .strict();
export type MonitorControlRequest = z.infer<typeof monitorControlRequestSchema>;

export type MonitorControlReceipt = {
  ok: true;
  action: MonitorControlAction;
  targetId: string;
};

export type MonitorProcessSummary = {
  openThreads: number;
  pendingSignals: number;
  queuedActivations: number;
  runningActivations: number;
  activeJobs: number;
  waitingApprovalJobs: number;
  pendingApprovals: number;
  activeSchedules: number;
  rejectedSchedules?: number;
  deferredActivations: number;
  runnableObjectives: number;
  waitingObjectives: number;
  invariantViolations: number;
};

export type MonitorAdmissionSnapshot = {
  totalSlots: number;
  dialogueDeliverySlots: number;
  maxQueued: number;
  queuedCount: number;
  inFlightCount: number;
  suspendedCount: number;
  waiterCount: number;
  contextInFlight: number;
  contextDeferred: number;
  queuedByClass: Record<string, number>;
  inFlightByClass: Record<string, number>;
};

export type MonitorModelProviderSnapshot = {
  maxInFlight: number;
  queued: number;
  inFlight: number;
  acquiredTotal: number;
};

export type MonitorEventWriterSnapshot = {
  queueDepth: number;
  committedEvents: number;
  committedBatches: number;
  failedBatches: number;
  contentionRetries: number;
  largestBatch: number;
};

export type MonitorContextCapacitySnapshot = {
  contextTransactionsTotal: number;
  contextCommitsTotal: number;
  contextTxConflictsTotal: number;
  contextTxAutoRebasesTotal: number;
  contextCommitLatencyMicrosMax: number;
  mindProjectionLoadsTotal: number;
  mindProjectionLoadLatencyMicrosMax: number;
  contextEncodingsTotal: number;
  eventsScannedTotal: number;
};

export type MonitorActivationItem = {
  id: string;
  sessionId: string | null;
  threadId: string | null;
  status: string;
  priority: string | null;
  className: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export type MonitorThreadItem = {
  id: string;
  sessionId: string | null;
  title: string | null;
  status: string;
  kind: string | null;
  model?: string | null;
  updatedAt: string | null;
};

export type MonitorObjectiveItem = {
  id: string;
  title: string;
  status: string;
  readiness: string | null;
  sessionId: string | null;
  model?: string | null;
  updatedAt: string | null;
  canPause: boolean;
  canResume: boolean;
};

export type MonitorScheduleItem = {
  id: string;
  revision?: number | null;
  threadId: string | null;
  intent: string;
  status: string;
  effectiveStatus?: string;
  rejectionReason?: string | null;
  rejectionMessage?: string | null;
  rejectedAt?: string | null;
  canCancel?: boolean;
  notBefore: string | null;
  intervalSeconds: number | null;
  updatedAt: string | null;
};

export type MonitorExecutionJobItem = {
  id: string;
  kind: string;
  status: string;
  targetId: string | null;
  sessionId: string | null;
  updatedAt: string | null;
  canCancel: boolean;
};

export type MonitorDelegationItem = {
  id: string;
  title: string | null;
  status: string;
  childContextId: string | null;
  updatedAt: string | null;
  canCancel: boolean;
};

export type MonitorApprovalItem = {
  id: string;
  kind: string | null;
  toolName: string | null;
  status: string;
  sessionId: string | null;
  createdAt: string | null;
};

export type MonitorProcessesSnapshot = {
  tab: "processes";
  generatedAt: string;
  contextId: string;
  model: string | null;
  provider: string | null;
  summary: MonitorProcessSummary;
  admission: MonitorAdmissionSnapshot;
  modelProvider: MonitorModelProviderSnapshot;
  eventWriter: MonitorEventWriterSnapshot;
  contextCapacity: MonitorContextCapacitySnapshot;
  activations: MonitorActivationItem[];
  threads: MonitorThreadItem[];
  objectives: MonitorObjectiveItem[];
  schedules: MonitorScheduleItem[];
  jobs: MonitorExecutionJobItem[];
  delegations: MonitorDelegationItem[];
  pendingApprovals: MonitorApprovalItem[];
  invariantViolations: string[];
  bounds: {
    limit: number;
    hasMoreThreads: boolean;
    hasMoreObjectives: boolean;
    hasMoreSchedules: boolean;
    hasMoreActivations: boolean;
    hasMoreJobs: boolean;
    hasMoreApprovals: boolean;
    hasMoreDelegations: boolean;
  };
};

export type MonitorMountedSession = {
  id: string;
  title: string;
  status: string;
  projection: string;
  contextSharing: string | null;
  permissionMode: string | null;
  principalIds: string[];
  lastActivityAt: string | null;
};

export type MonitorContextSnapshot = {
  tab: "context";
  generatedAt: string;
  contextId: string;
  contextVersion: number | null;
  activeSessionId: string | null;
  budget: {
    effectiveHardLimit: number | null;
    softLimit: number | null;
    criticalLimit: number | null;
    maintenanceReserve: number | null;
    windowTokens?: number | null;
    outputTokens?: number | null;
    physicalInputTokens?: number | null;
    provider: string | null;
    model: string | null;
    capacitySource: string | null;
  };
  pressure: {
    estimatedTokens: number | null;
    level: string;
    activeFrames: number;
    activeObservations: number;
    tokenAccuracy: string | null;
    tokenModel: string | null;
  };
  workingSet: {
    activeWindowSecs: number | null;
    maxSessions: number | null;
    fullSessionCount: number;
    metadataOnlySessionCount: number;
    excluded: {
      archived: number;
      isolated: number;
      outsideWindow: number;
      overCount: number;
      retired: number;
      tokenBudget: number;
    };
  };
  sessions: MonitorMountedSession[];
};

export type MonitorTokenAttempt = {
  eventId: string;
  sequence: number;
  timestamp: string;
  sessionId: string | null;
  threadId: string | null;
  activationId: string | null;
  objectiveId: string | null;
  model: string;
  providerInstanceId: string | null;
  inputTokens: number;
  uncachedInputTokens: number;
  // Absent counters are unknown, distinct from a measured miss.
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
};

export type MonitorTurnTiming = {
  rootTurnId: string;
  sessionId: string | null;
  status: string;
  startedAt: string;
  updatedAt: string;
  admissionMs: number | null;
  requestMs: number | null;
  streamMs: number | null;
  stagesCount: number;
};

export type MonitorModelTokenBreakdown = {
  model: string;
  attempts: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
};

export type MonitorCacheCounts = {
  attempts: number;
  inputTokens: number;
  reportedAttempts: number;
  reportedInputTokens: number;
  hitAttempts: number;
  hitInputTokens: number;
  cachedInputTokens: number;
};

export function monitorCacheRatio(cached: number | null, input: number | null) {
  return cached !== null && input !== null &&
    Number.isSafeInteger(input) && input > 0 &&
    Number.isSafeInteger(cached) && cached >= 0 && cached <= input
    ? cached / input
    : null;
}

// Both windows and whole threads use token-weighted ratios. Exclude unknown
// counters from both denominators, and misses only from conditional reuse.
export function monitorCacheTotals(counts: MonitorCacheCounts) {
  return {
    ...counts,
    cacheReuseRatio: monitorCacheRatio(counts.cachedInputTokens, counts.hitInputTokens),
    cacheHitRatio: monitorCacheRatio(counts.cachedInputTokens, counts.reportedInputTokens),
  };
}

export type MonitorCacheTotals = ReturnType<typeof monitorCacheTotals>;
export type MonitorThreadCacheSnapshot = {
  tab: "thread-cache";
  contextId: string;
  threadId: string;
  totals: MonitorCacheTotals;
};

export type MonitorTokensSnapshot = {
  tab: "tokens";
  generatedAt: string;
  contextId: string;
  windowLimit: number;
  hasMore: boolean;
  nextBeforeSequence: number | null;
  totals: MonitorCacheTotals & {
    uncachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    costUsd: number | null;
  };
  throughput: {
    measuredTurns: number;
    avgTokensPerSec: number | null;
    latestTokensPerSec: number | null;
    medianRequestMs: number | null;
    medianStreamMs: number | null;
  };
  byModel: MonitorModelTokenBreakdown[];
  attempts: MonitorTokenAttempt[];
  recentTurns: MonitorTurnTiming[];
};

/** Snapshot counts and live counts always cover the same bounded window. */
export function summarizeMonitorAttempts(
  attempts: readonly MonitorTokenAttempt[],
): Pick<MonitorTokensSnapshot, "totals" | "byModel"> {
  const byModelMap = new Map<string, MonitorModelTokenBreakdown>();
  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let reportedAttempts = 0;
  let reportedInputTokens = 0;
  let hitAttempts = 0;
  let hitInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let costSum = 0;
  let hasCost = false;

  for (const a of attempts) {
    inputTokens += a.inputTokens;
    uncachedInputTokens += a.uncachedInputTokens;
    const reported = monitorCacheRatio(a.cachedInputTokens, a.inputTokens) !== null;
    const cached = reported ? a.cachedInputTokens ?? 0 : 0;
    if (reported) {
      reportedAttempts++;
      reportedInputTokens += a.inputTokens;
      cachedInputTokens += cached;
      if (cached > 0) {
        hitAttempts++;
        hitInputTokens += a.inputTokens;
      }
    }
    cacheWriteInputTokens += a.cacheWriteInputTokens;
    outputTokens += a.outputTokens;
    reasoningTokens += a.reasoningTokens;
    totalTokens += a.totalTokens;
    if (a.costUsd !== null) {
      hasCost = true;
      costSum += a.costUsd;
    }
    const existing = byModelMap.get(a.model) ?? {
      model: a.model,
      attempts: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: null,
    };
    existing.attempts += 1;
    existing.inputTokens += a.inputTokens;
    existing.cachedInputTokens += cached;
    existing.outputTokens += a.outputTokens;
    existing.reasoningTokens += a.reasoningTokens;
    existing.totalTokens += a.totalTokens;
    if (a.costUsd !== null) {
      existing.costUsd = (existing.costUsd ?? 0) + a.costUsd;
    }
    byModelMap.set(a.model, existing);
  }

  return {
    totals: {
      ...monitorCacheTotals({
        attempts: attempts.length,
        inputTokens,
        reportedAttempts,
        reportedInputTokens,
        hitAttempts,
        hitInputTokens,
        cachedInputTokens,
      }),
      uncachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      costUsd: hasCost ? Math.round(costSum * 10000) / 10000 : null,
    },
    byModel: [...byModelMap.values()].sort(
      (a, b) => b.totalTokens - a.totalTokens,
    ),
  };
}

export type MonitorCockpitSnapshot = {
  tab: "cockpit";
  generatedAt: string;
  contextId: string;
  processes: MonitorProcessesSnapshot;
  context: MonitorContextSnapshot;
  tokens: MonitorTokensSnapshot;
};

export type MonitorRequestNote = {
  tab: "request-note";
  contextId: string;
  sessionId: string;
  usageEventId: string;
  annotation: string | null;
  transport: string | null;
};

export type MonitorSnapshot =
  | MonitorRequestNote
  | MonitorCockpitSnapshot
  | MonitorProcessesSnapshot
  | MonitorContextSnapshot
  | MonitorTokensSnapshot
  | MonitorThreadCacheSnapshot;

export const monitorTokenAttemptSchema = z.object({
  eventId: z.string(),
  sequence: z.number(),
  timestamp: z.string(),
  sessionId: z.string().nullable(),
  threadId: z.string().nullable(),
  activationId: z.string().nullable(),
  objectiveId: z.string().nullable(),
  model: z.string(),
  providerInstanceId: z.string().nullable(),
  inputTokens: z.number(),
  uncachedInputTokens: z.number(),
  cachedInputTokens: z.number().nullable(),
  cacheWriteInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  totalTokens: z.number(),
  costUsd: z.number().nullable(),
});

export const monitorLiveEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connected"),
    contextId: z.string(),
    at: z.string(),
  }),
  z.object({
    type: z.literal("stream-delta"),
    contextId: z.string(),
    sessionId: z.string().nullable(),
    threadId: z.string().nullable(),
    activationId: z.string().nullable(),
    rootTurnId: z.string().nullable(),
    attemptId: z.string(),
    kind: z.enum(["started", "text", "reasoning", "tool", "usage", "completed", "failed"]),
    estimatedTokens: z.number(),
    exactOutputTokens: z.number().optional(),
    exactInputTokens: z.number().optional(),
    exactCachedTokens: z.number().optional(),
    exactReasoningTokens: z.number().optional(),
    phase: z.string().optional(),
    toolName: z.string().optional(),
    model: z.string().nullable().optional(),
    at: z.string(),
  }),
  z.object({
    type: z.literal("attempt-state"),
    contextId: z.string(),
    sessionId: z.string().nullable(),
    threadId: z.string().nullable(),
    activationId: z.string().nullable(),
    attemptId: z.string(),
    phase: z.string(),
    model: z.string().nullable().optional(),
    at: z.string(),
  }),
  z.object({
    type: z.literal("model-usage"),
    contextId: z.string(),
    attempt: monitorTokenAttemptSchema,
  }),
  z.object({
    type: z.literal("lifecycle"),
    contextId: z.string(),
    topic: z.string(),
    sessionId: z.string().nullable(),
    threadId: z.string().nullable(),
    objectiveId: z.string().nullable(),
    jobId: z.string().nullable(),
    at: z.string(),
  }),
]);

export type MonitorLiveEvent = z.infer<typeof monitorLiveEventSchema>;

const INVARIANT_CODE_LABELS: Record<string, string> = {
  terminal_thread_missing_outcome: "已结束线程缺少结果记录",
  open_thread_has_outcome: "进行中线程已写入结果",
  terminal_thread_has_live_activation: "已结束线程仍存在活跃激活",
  activation_generation_ahead_of_thread: "激活代次超前于线程状态",
  group_count_mismatch: "并发组成员计数不一致",
  terminal_group_has_pending_member: "已结束并发组仍有待完成成员",
  satisfied_group_missing_barrier: "已满足并发组缺少汇合屏障",
  terminal_group_barrier_event_missing: "并发组汇合事件缺失",
  group_supervisor_missing: "并发组缺少监督线程",
  pending_dependency_targets_terminal_group: "待决依赖指向已结束并发组",
  objective_wait_disagrees_with_dependencies: "目标等待状态与依赖不一致",
  objective_primary_execution_owner_mismatch: "目标主执行线程归属不匹配",
  objective_child_execution_owner_mismatch: "目标子执行线程归属不匹配",
  duplicate_objective_primary_execution_thread: "目标存在重复主执行线程",
  orphan_activation: "孤立激活批次",
  orphan_signal: "孤立待处理信号",
  orphan_execution_job: "孤立执行任务",
  orphan_approval: "孤立待审批请求",
};

const INVARIANT_ENTITY_KIND_LABELS: Record<string, string> = {
  execution_job: "任务",
  thread_activation: "激活",
  thread_signal: "信号",
  approval: "审批",
  thread: "线程",
  objective: "目标",
  thread_group: "并发组",
};

function shortenInvariantEntityId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length <= 20) return trimmed;
  return `${trimmed.slice(0, 16)}…`;
}

function summarizeInvariantDetail(detail: string): string {
  const trimmed = detail.trim();
  if (!trimmed) return "";
  if (trimmed.includes("has no live Activation route")) {
    return "未关联有效激活批次";
  }
  if (trimmed.includes("has no selected Thread")) {
    return "未关联所属线程";
  }
  if (trimmed.includes("has no live Thread route")) {
    return "未关联活跃线程路由";
  }
  if (trimmed.includes("has no live Execution Job route")) {
    return "未关联有效执行任务";
  }
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed;
}

export function formatMonitorInvariantViolation(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim() || "检测到调度状态异常";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "检测到调度状态异常";
  }
  const obj = raw as Record<string, unknown>;
  const code = typeof obj.code === "string" ? obj.code.trim() : "";
  const title = INVARIANT_CODE_LABELS[code] ?? (code || "调度状态告警");
  const entityKindRaw =
    typeof obj.entity_kind === "string" ? obj.entity_kind.trim() : "";
  const entityKind =
    INVARIANT_ENTITY_KIND_LABELS[entityKindRaw] ?? entityKindRaw;
  const entityId =
    typeof obj.entity_id === "string" && obj.entity_id.trim()
      ? shortenInvariantEntityId(obj.entity_id)
      : "";
  const target = entityId
    ? entityKind
      ? `${entityKind} ${entityId}`
      : entityId
    : "";
  const detail =
    typeof obj.detail === "string" ? summarizeInvariantDetail(obj.detail) : "";
  const head = target ? `${title}（${target}）` : title;
  return detail ? `${head}：${detail}` : head;
}
