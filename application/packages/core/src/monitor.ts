import { z } from "zod";

export const monitorTabSchema = z.enum(["cockpit", "processes", "context", "tokens"]);
export type MonitorTab = z.infer<typeof monitorTabSchema>;

export const monitorReadRequestSchema = z
  .object({
    tab: monitorTabSchema,
    projectId: z.string().min(1).max(160).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    beforeSequence: z.number().int().positive().optional(),
  })
  .strict();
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
  updatedAt: string | null;
};

export type MonitorObjectiveItem = {
  id: string;
  title: string;
  status: string;
  readiness: string | null;
  sessionId: string | null;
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
  cachedInputTokens: number;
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

export type MonitorTokensSnapshot = {
  tab: "tokens";
  generatedAt: string;
  contextId: string;
  windowLimit: number;
  hasMore: boolean;
  nextBeforeSequence: number | null;
  totals: {
    attempts: number;
    inputTokens: number;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    cacheHitRatio: number | null;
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

export type MonitorCockpitSnapshot = {
  tab: "cockpit";
  generatedAt: string;
  contextId: string;
  processes: MonitorProcessesSnapshot;
  context: MonitorContextSnapshot;
  tokens: MonitorTokensSnapshot;
};

export type MonitorSnapshot =
  | MonitorCockpitSnapshot
  | MonitorProcessesSnapshot
  | MonitorContextSnapshot
  | MonitorTokensSnapshot;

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
  cachedInputTokens: z.number(),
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
