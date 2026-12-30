import { maxVideoAttachmentBytes } from "../../core/src/message-attachment-policy.js";
import type {RoutineRuntime} from "./routine-service.js";
import type { LocalFiles } from "./local-files.js";
import type { CodeCheckpointStore } from "./code-checkpoint-store.js";
import { SHADOW_REF_PREFIX, type WorkspaceCodeService } from "./workspace-code-service.js";
import type { CodeConflictingThread } from "../../cognitive-app-sdk/src/in-process.js";
import type { CollaboratorGrant } from "../../platform/src/store.js";
import { COLLABORATOR_ROOM_CONTEXT_MARKER } from "./collaborator-room-context.js";
import {
  DirectoryLeases,
  directoryLeaseSchema,
  droppedRoots,
  requestRoots,
  selectedRoots,
} from "./directory-leases.js";
import { randomBytes as computerTokenBytes } from "node:crypto";
import { computerReceipt, type ComputerRequest } from "../../core/src/computer-use.js";
import { discussionTimelinePage } from "../../core/src/native-comment-discussions.js";
import {
  ActivityReadPages,
  type ActivityReadDemand,
} from "./activity-read-page.js";
import { boundedSourcePage } from "./bounded-source-page.js";
import {
  commentDiscussionReferenceSchema,
  commentDiscussionSource,
  commentDiscussionSourceKey,
  nativeDiscussionDescriptorSchema,
  nativeDiscussionSourceSchema,
  commentDiscussionPageSchema,
  discussionReplyNoticeSchema,
  commentDiscussionChunkSchema,
  type CommentDiscussion,
  type DiscussionReplyNotices,
} from "../../core/src/comment-discussions.js";
import {
  quotedMessageId,
  textQuoteSchema,
  type TextQuoteSource,
} from "../../core/src/text-quotes.js";
import {
  formatMonitorInvariantViolation,
  monitorControlRequestSchema,
  monitorReadRequestSchema,
  monitorCacheTotals,
  type MonitorActivationItem,
  type MonitorApprovalItem,
  type MonitorCockpitSnapshot,
  type MonitorContextSnapshot,
  type MonitorControlReceipt,
  type MonitorDelegationItem,
  type MonitorExecutionJobItem,
  type MonitorLiveEvent,
  summarizeMonitorAttempts,
  type MonitorMountedSession,
  type MonitorObjectiveItem,
  type MonitorProcessesSnapshot,
  type MonitorScheduleItem,
  type MonitorSnapshot,
  type MonitorThreadItem,
  type MonitorTokenAttempt,
  type MonitorTokensSnapshot,
  type MonitorTurnTiming,
} from "../../core/src/monitor.js";
import {
  cognitionFrameRequestSchema,
  cognitionMutateRequestSchema,
  cognitionReadRequestSchema,
  cognitionSearchRequestSchema,
  parseCognitionFrameBody,
  type CognitionFrameDetail,
  type CognitionGraphEdge,
  type CognitionGraphNode,
  type CognitionGraphSessionSummary,
  type CognitionGraphSnapshot,
  type CognitionMutateReceipt,
  type CognitionNeighborItem,
  type CognitionSearchHit,
  type CognitionSearchPage,
} from "../../core/src/cognition.js";
import type { MonitorEventsScope } from "../../core/src/workspace-changes.js";
import WebSocket from "ws";
import { terminalCatalogPage } from "./terminal-catalog-page.js";

function isAsyncThreadDeliveryReply(event: {
  topic: string;
  payload: Record<string, unknown>;
}): boolean {
  if (event.topic !== "chat/reply") return false;
  const deliveryKind = event.payload.delivery_kind;
  const threadKind = event.payload.thread_kind;
  const disposition = event.payload.disposition;
  if (deliveryKind === "thread_delivery") {
    return (
      threadKind === "delivery" &&
      (disposition === undefined || disposition === "deliver")
    );
  }
  return deliveryKind === undefined && threadKind === "delivery";
}
import { createHash } from "node:crypto";
import {
  deriveRuntimePrincipalId,
  MORPHZ_SERVICE_PRINCIPAL,
  runtimeRootPrincipalMatchesAuthor,
} from "./runtime-principal.js";
import {
  hostFailureDiagnostic,
  type HostFailureReporter,
} from "./host-diagnostics.js";
import type { ConnectionReadFailure } from "../../core/src/connection.js";
import {
  objectiveWaitKinds,
  objectiveWaitResources,
} from "./objective-wait-projection.js";
import {
  threadWaitProjection,
  threadWaitDependenciesSchema,
  threadWaitHeadSchema,
  dependencyHeadSchema,
} from "./thread-wait-projection.js";
import {
  delegationRecordSchema,
  delegationRequestLink,
  isDetachedDelegationRequest,
  isSealedCognitiveDelegation,
  requireDelegationLink,
  sealedDelegationExecutionModel,
  sealedDelegationExecutionThread,
  sealedDelegationStatus,
  sealedDelegationThreadId,
  sealedForkDetailWireSchema,
  toCoreSealedForkSummary,
  type DelegationRecord,
  type SealedForkDetailWire,
} from "./delegation-read.js";
import { messageSourceSummary } from "../../core/src/message-source.js";
import { objectiveControlSchema } from "../../core/src/objective-control.js";
import { scheduleControlSchema } from "../../core/src/schedule-control.js";
import { RuntimeScheduleControls } from "./runtime-schedule-controls.js";
import {
  terminalCatalogSchema,
  terminalReceiptSchema,
  terminalOpenReceiptSchema,
  type TerminalCommand,
  terminalViewSchema,
  terminalRecordSchema,
} from "../../core/src/terminal.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { runtimeStatusFrameBytes, runtimeStatusPageRows } from "../../core/src/runtime-status-stream.js";
import { executionModelSchema } from "../../core/src/inference.js";
import { executionTargetSummarySchema } from "../../core/src/execution.js";
import {
  projectTaskRunTraceEvents,
  type TaskRunTraceStep,
} from "../../core/src/task-run-trace.js";
import {
  attemptMeasurementsPath,
  contextUsagePageSize,
  contextUsageSnapshot,
  usageRecordsPath,
} from "../../core/src/context-usage.js";
import {
  sessionContextBudgetReadSchema,
  sessionContextBudgetSnapshotSchema,
  sessionContextBudgetUpdateSchema,
  latestContextUsage,
  type SessionContextBudgetRead,
  type SessionContextBudgetUpdate,
} from "../../core/src/session-context-budget.js";
import {
  sessionEvaluationScopeSchema,
  sessionEvaluationDefaultsSchema,
  sessionEvaluationUpdateSchema,
  sessionEvaluationSnapshotSchema,
  type SessionEvaluationScope,
  type SessionEvaluationUpdate,
  type SessionEvaluationSnapshot,
  type SessionEvaluationDefaults,
} from "../../core/src/session-evaluation.js";
import { runtimeSchedulerSourceSchema } from "./runtime-thread-provenance.js";
import {
  conversationSearchRequestSchema,
  searchConversationPage,
  type ConversationSearchRequest,
  type ConversationSearchPage,
} from "../../core/src/conversation-search.js";
import {
  renameSessionTargetSchema,
  sessionPermissionModeSchema,
  sessionPermissionPresetSchema,
  sessionPermissionsReadSchema,
  sessionPermissionsUpdateSchema,
  sessionPermissionsSnapshotSchema,
  type SessionPermissionsRead,
  type SessionPermissionsSnapshot,
  type SessionPermissionsUpdate,
} from "../../core/src/session-permissions.js";
import { sharedComposerPreferencesSchema } from "../../core/src/composer-preferences.js";
import {
  SESSION_TARGET_FILE_MAX_BYTES,
  readNativeLocation,
  largeSessionFile,
  type SessionTargetFileStream,
  sessionTargetFileReadSchema,
  type SessionTargetFileLocation,
  type SessionTargetFileResult,
} from "../../core/src/session-target-files.js";
import { workInputRequest } from "./session-io.js";
import {
  browserProfileId,
  executionFilesSchema,
  taskDirectoryProofsSchema,
} from "../../core/src/execution-files.js";
import {
  channelOriginSchema,
  type ChannelKind,
} from "../../core/src/channels.js";
import { scriptGenerationSchema } from "../../core/src/script-studio.js";
import { internalModelOutput } from "../../core/src/model-publication.js";
import {
  runtimeMessageFailureFromEvent,
  runtimeFailureDiagnostics,
} from "../../core/src/runtime-message-failure.js";
import {
  evaluationSourceSchema,
  evaluationMessageId,
  coalesceEvaluationMessages,
} from "../../core/src/evaluation-result.js";
import { harnessOutputTextPath } from "./harness-output-presentation.js";
import { readingInputSchema } from "../../core/src/reader.js";
import {
  cognitiveAppObjectLocatorSchema,
  parseCognitiveAppObjectLocator,
  sameCognitiveAppObjectLocator,
  coherentCognitiveAppInput,
  type CognitiveAppObjectLocator,
} from "../../core/src/cognitive-app-object-locator.js";
import {
  cognitiveAppApplicationTargetSchema,
  parseCognitiveAppApplicationTarget,
  sameCognitiveAppApplicationTarget,
  coherentCognitiveAppApplicationInput,
  type CognitiveAppApplicationTarget,
} from "../../core/src/cognitive-app-application-target.js";
import {
  cognitiveSurfaceContextSchema,
  parseCognitiveSurfaceContext,
  sameCognitiveSurfaceContext,
  coherentCognitiveSurfaceInput,
  type CognitiveSurfaceContext,
} from "../../core/src/cognitive-app-surface-context.js";
import { serializeCognitiveSurfaceForSessionIo } from "./session-io.js";
import { canonicalJsonBytes } from "../../cognitive-app-sdk/src/domain-wire.js";
import {
  activityIntentTitle,
  authoredMessageText,
  textQuotesSchema,
} from "../../core/src/text-quotes.js";
import { isoTimeAtMicros, isoTimeMicros } from "./iso-time.js";
import {
  directoryGrantSchema,
  localFileReferenceSchema,
} from "../../core/src/local-files.js";
import {
  continuationTarget,
  ContinuationConflict,
  SupplementUnconfirmed,
} from "./continuation.js";
import {
  continuationSchema,
  isDirectedContinuation,
  type InputContinuation,
} from "../../core/src/continuation.js";
import {
  pendingUserInputRequestSchema,
  userInputAnswerText,
} from "../../core/src/user-input.js";
import {
  userInputTargetReadSchema,
  userInputTargetSchema,
} from "../../core/src/user-input-target.js";
import {
  modelOptionSchema,
  reasoningEffortSchema,
  reasoningLevels,
  type ReasoningEffort,
  type ModelCatalog,
} from "../../../packages/core/src/inference.js";
import { publicSummary } from "../../../packages/core/src/understanding.js";
import { RuntimeProfileClient } from "./runtime-profile-client.js";
import { activityAnnotationFields } from "./response-annotations.js";
import {
  authorizedExecutionThreadTree,
  executionRecordThread,
  readExecutionRecords,
  runtimeExecutionRecordsSchema,
} from "./execution-thread-tree.js";
import {
  DomainError,
  browserReferenceSchema,
  inputApplicationSchema,
  inputAttachmentSchema,
  inputDispatchModeSchema,
  discussionId,
  type AccessContext,
  type RecordedInput,
} from "../../../packages/core/src/model.js";
import { localAccess } from "../../../packages/core/src/model.js";
import {
  ExecutionControls,
  approvalFingerprint,
  exactHumanApproval,
  type RuntimeRequest,
} from "./execution.js";
import {
  humanApprovalRows,
  jobSchema,
  executionControlSchema,
  executionSnapshotSchema,
  isExecutionThreadControl,
  type ExecutionApprovalStatus,
  type ExecutionControl,
  type ExecutionScope,
  type ExecutionReadScope,
  type ExecutionSnapshot,
  type ExecutionAttention,
  type DelegationLink,
} from "../../../packages/core/src/execution.js";
import {
  type ConversationRuntime,
  deliverySchema,
  activitySchema,
} from "../../../packages/core/src/conversation.js";
import type { WorkspaceStore } from "./store.js";
import type { HostInvocation, ToolScope } from "./agent-tools.js";
import type { IdentityCenter } from "./identity.js";
import type { MessageAttachmentService } from "./message-attachment-service.js";
import { providerRecoveryFromEvent } from "../../core/src/provider-recovery.js";
import { ConversationFeed } from "./conversation-feed.js";
import { runtimeHintReadPlan } from "./runtime-hint-read-plan.js";
import {
  type RuntimeChangeHint,
  SharedRuntimeChangeObserver,
} from "./shared-runtime-change-observer.js";
import type { ConversationStream } from "../../../packages/core/src/live-conversation.js";
import { readRequestNote } from "./monitor-request-note.js";
import { inspectRuntimeConnection } from "./runtime-connection.js";
import { RuntimeModelSettings } from "./model-settings.js";
import { RuntimeKeychainService } from "./keychain-service.js";
import { harnessReadinessError } from "../../core/src/applications.js";
import {
  runtimeHttpInputEvidenceReader,
  resolveRuntimeInputEvidence,
  resolveRuntimeInvocationEvidence,
  type RuntimeInputEvidenceReader,
  type TaskSourceEvidenceReader,
} from "./runtime-input-evidence.js";
import { RuntimeTaskRunStatusReader } from "./runtime-task-run-status.js";
import {
  matchesTaskSourceRequest,
  type TaskSourceEvent,
  type TaskSourceDestination,
  type TaskSourceReceipt,
} from "../../platform/src/task-run-source.js";
import {
  taskRunAdmissionSchema,
  taskRunRuntimeReceiptSchema,
  collaboratorWakeupAdmissionSchema,
  type TaskRunAdmission,
  type TaskRunRuntimeReceipt,
  type CollaboratorWakeupAdmission,
} from "../../platform/src/task-run-admission.js";
import {
  PlatformStorageError,
  type PendingTaskRunStop,
  type PendingTaskRunScheduleControl,
  type TaskRunStopObservation,
  type TaskRunLink,
} from "../../platform/src/store.js";

const configSchema = z
  .object({
    url: z.url(),
    token: z.string().min(1),
    // Host-only control-plane credential. Never emitted in connection state,
    // renderer settings or model tool inputs; Team gateway token stays scoped.
    operatorToken: z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[\x21-\x7e]+$/)
      .optional(),
    namespace: z.string().uuid(),
    identityMode: z.literal("trusted_gateway").optional(),
  })
  .strict();
export type RuntimeConfig = z.infer<typeof configSchema>;
export function runtimeOperatorTokenFromEnvironment() {
  try {
    return configSchema.shape.operatorToken.parse(
      process.env.MORPHZ_APP_RUNTIME_OPERATOR_TOKEN,
    );
  } catch {
    throw new Error("Runtime 管理凭据格式无效，请联系管理员。");
  }
}
export function loadRuntimeConfig(directory: string): RuntimeConfig | null {
  const filename = join(directory, "runtime.json");
  if (!existsSync(filename)) return null;
  let config: RuntimeConfig;
  try {
    config = configSchema.parse(JSON.parse(readFileSync(filename, "utf8")));
  } catch {
    throw new Error("Runtime 配置无效，请由管理员检查私有配置文件。");
  }
  if (
    config.operatorToken ||
    process.env.MORPHZ_APP_RUNTIME_OPERATOR_TOKEN !== undefined
  ) {
    const stat = lstatSync(filename);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (process.platform !== "win32" &&
        (stat.mode & 0o077 || stat.uid !== process.getuid!()))
    )
      throw new Error("Runtime 管理凭据必须放在当前用户私有配置文件中。");
  }
  if (process.env.MORPHZ_APP_RUNTIME_OPERATOR_TOKEN !== undefined)
    config.operatorToken = runtimeOperatorTokenFromEnvironment();
  const url = new URL(config.url);
  // First adapter is explicitly local-only. Never silently send this token to another host.
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error("本机 Runtime 地址必须是 loopback HTTP origin。");
  config.url = url.origin;
  return config;
}
const eventSchema = z.object({
  id: z.string(),
  sequence: z.number().int(),
  timestamp: z.string(),
  topic: z.string(),
  actor: z.string().optional(),
  type: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
});
type RuntimeEvent = z.infer<typeof eventSchema>;
const sessionTimelineItemSchema = z.object({
  entry_id: z.string(),
  visible_at: z.iso.datetime({ offset: true }),
  visible_at_micros: z.number().int().safe(),
  root_turn_id: z.string(),
  attempt_id: z.string().nullable(),
  display_kind: z.enum(["input", "reply", "progress", "error"]),
  final_event: z.boolean(),
  event: eventSchema,
  root_event: eventSchema.nullable(),
  input_event: eventSchema.nullable(),
});
const sessionTimelinePageSchema = z.object({
  content_boundary: z
    .object({
      entry_id: z.string(),
      event_id: z.string(),
      root_turn_id: z.string(),
      visible_at_micros: z.number().int().safe(),
      display_kind: z.enum(["input", "reply", "progress", "error"]),
      attempt_id: z.string().nullable(),
      final_event: z.boolean(),
      content_bytes: z.number().int().nonnegative(),
    })
    .optional(),
  entries: z.array(sessionTimelineItemSchema),
  text_only: z.boolean().optional(),
  next_before: z
    .object({
      visible_at_micros: z.number().int().safe(),
      entry_id: z.string(),
    })
    .nullable(),
});
type SessionTimelineItem = z.infer<typeof sessionTimelineItemSchema>;

/** JavaScript Date discards sub-millisecond precision. Preserve the Runtime's
 * exact six-digit ordering key when a UI history cursor comes back. */
function historyTimeMicros(value: string) {
  const micros = isoTimeMicros(value);
  if (micros === null)
    throw new DomainError("invalid", "对话历史游标时间无效。");
  return micros;
}
function historyCursorAtMicros(micros: number, id: string) {
  const createdAt = isoTimeAtMicros(micros);
  if (!createdAt)
    throw new DomainError("invalid", "对话历史游标超出时间范围。");
  return { createdAt, id };
}
/** The Ledger has already materialized each immutable Event from its own
 * row. Validate the shape without asking Zod to retain a second copy of the
 * entire Session history in the live bridge. */
const storedEventHistorySchema = z.custom<RuntimeEvent[]>(
  (value) =>
    Array.isArray(value) &&
    value.every((event) => eventSchema.safeParse(event).success),
);
/** A combined reply without a unique causal input must not be assigned by array order. */
export function attributedDelivery<
  T extends { sessionId: string; rootId: string | null },
>(
  sessionId: string,
  event: RuntimeEvent,
  deliveries: T[],
  events: RuntimeEvent[],
): T | undefined {
  const scoped = deliveries.filter(
    (d) => d.sessionId === sessionId && d.rootId,
  );
  for (const key of ["root_turn_id", "trigger_event_id", "source_turn_id"]) {
    const root = payloadString(event, key);
    const direct = root ? scoped.filter((d) => d.rootId === root) : [];
    if (direct.length) return direct.length === 1 ? direct[0] : undefined;
  }
  const covered = scoped.filter((d) => settles(event, d.rootId!, events));
  return covered.length === 1 ? covered[0] : undefined;
}

/** Resolve a whole Session's Event projection without rescanning every
 * delivery and thread result for each message. This preserves the single-
 * event attribution rule: an ambiguous root or combined reply has no owner.
 */
export function sessionDeliveryAttribution<
  T extends { sessionId: string; rootId: string | null },
>(sessionId: string, deliveries: T[], events: RuntimeEvent[]) {
  const byRoot = new Map<string, T[]>();
  for (const delivery of deliveries) {
    if (delivery.sessionId !== sessionId || !delivery.rootId) continue;
    const owners = byRoot.get(delivery.rootId) ?? [];
    owners.push(delivery);
    byRoot.set(delivery.rootId, owners);
  }
  const byThread = new Map<string, Set<T>>();
  for (const event of events) {
    if (event.topic !== "runtime/thread_result") continue;
    const root = payloadString(event, "root_turn_id");
    const thread = payloadString(event, "thread_id");
    if (!root || !thread) continue;
    const owners = byRoot.get(root);
    if (!owners) continue;
    const covered = byThread.get(thread) ?? new Set<T>();
    for (const owner of owners) covered.add(owner);
    byThread.set(thread, covered);
  }
  return (event: RuntimeEvent): T | undefined => {
    for (const key of ["root_turn_id", "trigger_event_id", "source_turn_id"]) {
      const root = payloadString(event, key);
      const owners = root ? byRoot.get(root) : undefined;
      if (owners?.length) return owners.length === 1 ? owners[0] : undefined;
    }
    if (!terminal.has(event.topic)) return undefined;
    let owner: T | undefined;
    for (const thread of [
      event.payload.covers,
      event.payload.defer_covers,
    ].flatMap((value) => (Array.isArray(value) ? value : []))) {
      const covered =
        typeof thread === "string" ? byThread.get(thread) : undefined;
      if (!covered) continue;
      for (const candidate of covered) {
        if (owner && owner !== candidate) return undefined;
        owner = candidate;
      }
    }
    return owner;
  };
}
const sessionSchema = z.object({
  id: z.string(),
  context_id: z.string(),
  title: z.string().nullable().optional(),
});
const permissionSessionSchema = sessionSchema.extend({
  model_alias: z.string().nullable().optional(),
  reasoning_effort: z.string().nullable().optional(),
  permission_mode: sessionPermissionModeSchema.nullable().optional(),
  sandbox_mode: z
    .enum(["workspace-write", "danger-full-access"])
    .nullable()
    .optional(),
  default_target_id: z.string().nullable().optional(),
});
const permissionStatusSchema = z.object({
  permission_mode: sessionPermissionModeSchema,
  sandbox_mode: z.enum(["workspace-write", "danger-full-access"]),
  reviewer: z.enum(["user", "auto_review", "deny"]),
});
const sessionTargetsSchema = z.object({
  session_id: z.string(),
  selected_target_id: z.string().nullable().optional(),
  effective_target_id: z.string().nullable(),
  ready: z.boolean(),
  reason: z.string(),
  targets: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      can_rename: z.boolean().optional(),
      capabilities: z.array(z.string()).optional(),
      metadata: z.object({
        user_display_name: z.string().max(64).optional(),
        browser_profile_id: browserProfileId.optional().catch(undefined),
      }).nullish(),
      kind: z.string().optional(),
      provider_node_id: z.string().nullable().optional(),
      status: z.string().optional(),
      workspace_root: z.string().nullable(),
    }),
  ),
});
const permissionPreset = (
  mode: SessionPermissionsSnapshot["permissionMode"],
) => {
  switch (mode) {
    case "request_approval":
      return { sandboxMode: "workspace-write", reviewer: "user" } as const;
    case "auto_review":
      return {
        sandboxMode: "workspace-write",
        reviewer: "auto_review",
      } as const;
    case "full_access":
      return { sandboxMode: "danger-full-access", reviewer: "deny" } as const;
    default:
      return null;
  }
};
const usageCount = z.number().int().nonnegative().safe();
const threadCacheUsageSchema = z.object({
  attempts: usageCount,
  input_tokens: usageCount,
  reported_attempts: usageCount,
  reported_input_tokens: usageCount,
  hit_attempts: usageCount,
  hit_input_tokens: usageCount,
  cached_input_tokens: usageCount,
}).refine((v) =>
  v.hit_attempts <= v.reported_attempts &&
  v.reported_attempts <= v.attempts &&
  v.cached_input_tokens <= v.hit_input_tokens &&
  v.hit_input_tokens <= v.reported_input_tokens &&
  v.reported_input_tokens <= v.input_tokens,
);

const platformInputSourceSchema = z.object({
  projectId: z.string(),
  conversationId: z.string(),
  targetActantId: z.string(),
  author: z.object({ principalId: z.string(), actantId: z.string() }),
  createdAt: z.iso.datetime(),
  // The Runtime request also contains quoted source text. Keep the Human's
  // own words separate so message history never presents the entire prompt
  // as text the Human typed.
  body: z.string().optional(),
  attachments: z.array(inputAttachmentSchema).optional(),
  executionFiles: executionFilesSchema.optional(),
  artifactId: z.string().optional(),
  artifactRevision: z.number().int().positive().optional(),
  cognitiveObject: cognitiveAppObjectLocatorSchema.optional(),
  cognitiveApplication: cognitiveAppApplicationTargetSchema.optional(),
  cognitiveSurface: cognitiveSurfaceContextSchema.optional(),
  selection: z.string().optional(),
  reading: readingInputSchema.optional(),
  continuation: continuationSchema.optional(),
  application: inputApplicationSchema.optional(),
  browser: browserReferenceSchema.optional(),
  textQuotes: textQuotesSchema.optional(),
  commentDiscussion: commentDiscussionReferenceSchema.optional(),
  localFile: localFileReferenceSchema.optional(),
  directories: z.array(directoryGrantSchema).max(8).optional(),
  scriptGeneration: scriptGenerationSchema.optional(),
  channelOrigin: channelOriginSchema.optional(),
  sharedDefault: z.boolean(),
  firstInputId: z.string().optional(),
  newConversationTitle: z.string().optional(),
});
type PlatformInputSource = z.infer<typeof platformInputSourceSchema>;
/** Runtime persists JSON leaves as tagged Data so number lexemes survive a
 * JSONB backend. This decoder is only for a bounded, Runtime-accepted root;
 * the decoded client metadata is never an authorization decision by itself. */
function storedDataValue(
  raw: unknown,
  budget: { nodes: number },
  depth = 0,
): unknown {
  if (++budget.nodes > 32_768 || depth > 32)
    throw new Error("Runtime 消息来源超过结构边界。");
  const node = z
    .object({ type: z.string(), value: z.unknown().optional() })
    .parse(raw);
  switch (node.type) {
    case "null":
      return null;
    case "boolean":
      return z.boolean().parse(node.value);
    case "string":
      return z.string().parse(node.value);
    case "number": {
      const lexeme = z.string().parse(node.value);
      const number = Number(lexeme);
      if (!Number.isSafeInteger(number))
        throw new Error("Runtime 消息来源包含不安全的数字。");
      return number;
    }
    case "array":
      return z
        .array(z.unknown())
        .parse(node.value)
        .map((item) => storedDataValue(item, budget, depth + 1));
    case "object":
      return Object.fromEntries(
        Object.entries(z.record(z.string(), z.unknown()).parse(node.value)).map(
          ([key, item]) => [key, storedDataValue(item, budget, depth + 1)],
        ),
      );
    default:
      throw new Error("Runtime 消息来源的数据类型无效。");
  }
}

function platformSourceFromRuntimeRoot(
  event: Pick<RuntimeEvent, "topic" | "payload">,
  sessionId: string,
  inputId: string,
  // A trusted gateway can map each Human to a Runtime principal. A local
  // single-user Runtime authenticates with its own default principal instead;
  // Platform still rechecks the source against the current reader grant.
  principalMatches: (
    authorPrincipalId: string,
    eventPrincipalId: string | undefined,
  ) => boolean,
): PlatformInputSource | null {
  if (
    !["chat/user_message", "chat/steering"].includes(event.topic) ||
    payloadString(event, "session_id") !== sessionId ||
    payloadString(event, "client_message_id") !== inputId
  )
    return null;
  const accepted = z
    .object({
      request: z.object({
        client_message_id: z.literal(inputId),
        client_metadata: z.unknown(),
        message: z.object({
          format: z.object({ id: z.string(), version: z.string() }).optional(),
          content: z.object({
            encoding: z.literal("json"),
            value: z.unknown(),
          }),
        }),
      }),
    })
    .safeParse(event.payload.session_io);
  if (!accepted.success) return null;
  try {
    const budget = { nodes: 0 };
    const metadata = z
      .object({
        kind: z.literal("morphz.platform-input"),
        version: z.literal(1),
        source: platformInputSourceSchema,
      })
      .parse(storedDataValue(accepted.data.request.client_metadata, budget));
    const native = z
      .object({
        request: z.object({
          lane: z.object({ id: z.string() }).optional(),
        }),
      })
      .safeParse(event.payload.session_io);
    const canonical = z
      .object({ id: z.string() })
      .safeParse(event.payload.lane ?? event.payload.discussion);
    if (metadata.source.commentDiscussion) {
      if (
        !native.success ||
        !canonical.success ||
        native.data.request.lane?.id !==
          metadata.source.commentDiscussion.id ||
        canonical.data.id !== metadata.source.commentDiscussion.id
      )
        return null;
    } else if (native.success && native.data.request.lane) return null;
    const value = storedDataValue(
      accepted.data.request.message.content.value,
      budget,
    );
    const targeted = !!metadata.source.cognitiveApplication;
    const cognitiveSurfaceVisibleSchema = z
      .object({
        app_id: z.string(),
        view_id: z.string(),
        label: z.string(),
        summary: z.string().optional(),
        object: z
          .object({ objectId: z.string(), versionRef: z.string() })
          .strict()
          .optional(),
        locator_json: z.string().optional(),
      })
      .strict();
    const visible = z
      .object({
        input_id: z.literal(inputId),
        workspace_id: z.literal(metadata.source.projectId),
        author_actant_id: z.literal(metadata.source.author.actantId),
        cognitiveObject: targeted
          ? cognitiveAppObjectLocatorSchema.nullable()
          : cognitiveAppObjectLocatorSchema.optional(),
        cognitiveApplication: targeted
          ? cognitiveAppApplicationTargetSchema
          : cognitiveAppApplicationTargetSchema.optional(),
        cognitiveSurface: cognitiveSurfaceVisibleSchema.optional(),
      })
      .parse(value);
    const expectedCognitiveVersion = metadata.source.cognitiveSurface
      ? metadata.source.cognitiveObject
        ? "20"
        : "19"
      : metadata.source.cognitiveObject
        ? "12"
        : "11";
    const visibleSurfaceMatches = metadata.source.cognitiveSurface
      ? (() => {
          if (!visible.cognitiveSurface) return false;
          const expected = canonicalJsonBytes(
            serializeCognitiveSurfaceForSessionIo(
              metadata.source.cognitiveSurface,
            ),
          );
          const actual = canonicalJsonBytes(visible.cognitiveSurface);
          return (
            expected.length === actual.length &&
            expected.every((byte, idx) => byte === actual[idx])
          );
        })()
      : visible.cognitiveSurface === undefined;
    if (
      !visible ||
      !coherentCognitiveAppInput(metadata.source) ||
      !coherentCognitiveAppApplicationInput(metadata.source) ||
      !coherentCognitiveSurfaceInput(metadata.source) ||
      !visibleSurfaceMatches ||
      !sameCognitiveAppApplicationTarget(
        metadata.source.cognitiveApplication,
        visible.cognitiveApplication,
      ) ||
      (targeted &&
        (accepted.data.request.message.format?.id !==
          "morphz.application.input" ||
          accepted.data.request.message.format.version !==
            expectedCognitiveVersion)) ||
      !sameCognitiveAppObjectLocator(
        metadata.source.cognitiveObject,
        visible.cognitiveObject ?? undefined,
      ) ||
      !principalMatches(
        metadata.source.author.principalId,
        payloadString(event, "principal_id"),
      )
    )
      return null;
    return metadata.source;
  } catch {
    return null;
  }
}
type PlatformReadGrant = {
  personalDefault: boolean;
  projectIds: string[];
  channelAccount?: () => Promise<string | undefined>;
  contextMode?: "shared" | "isolated";
};
type PlatformInputTarget = Omit<
  PlatformInputSource,
  "sharedDefault" | "createdAt" | "body"
> & { phase: "prepare" | "dispatch" | "receipt" };
const storedSchema = z.object({
  identityMode: z.literal("trusted_gateway").optional(),
  namespace: z.string(),
  endpoint: z.string(),
  connected: z.boolean(),
  directedInput: z.boolean().default(false),
  commentDiscussions: z.boolean().default(false),
  browserEdge: z.boolean().default(false),
  discussionReplyNotices: z
    .array(
      discussionReplyNoticeSchema.extend({
        owner: z.string(),
      }),
    )
    .max(128)
    .default([]),
  model: z.string(),
  error: z.string(),
  publications: z
    .record(z.string(), z.object({ id: z.string(), createdAt: z.string() }))
    .default({}),
  activity: activitySchema.optional(),
  threadBindings: z
    .record(
      z.string(),
      activitySchema.shape.threads.element.extend({
        projectId: z.string(),
        conversationId: z.string(),
      }),
    )
    .default({}),
  sessions: z.record(
    z.string(),
    z.object({
      id: z.string(),
      projectId: z.string(),
      conversationId: z.string().optional(),
      artifactId: z.string().nullable(),
      cursor: z.number(),
      events: storedEventHistorySchema,
      runtimePrincipalId: z.string().nullable().default(null),
      // Durable first-creation receipt only, never a pending Human policy.
      // Persist before POST; clear only after safe Runtime policy readback.
      permissionInitializationRequired: z.boolean().optional(),
      turnControl: z.boolean().default(false),
      schedules: z.boolean().default(false),
      hasWork: z.boolean().default(false),
      scope: z.enum(["object", "workspace"]).default("object"),
      sharedDefault: z.boolean().default(false),
      platform: z.boolean().default(false),
      contextId: z.string().optional(),
    }),
  ),
  rewoundRoutes: z
    .record(
      z.string(),
      z.object({
        sessionId: z.string(),
        contextId: z.string(),
      }),
    )
    .default({}),
  deliveries: z.array(
    deliverySchema.safeExtend({
      sessionId: z.string(),
      rootId: z.string().nullable(),
      acceptedEventId: z.string().optional(),
      // Missing on older records means the POST boundary cannot be proven.
      // A known false value proves a failed delivery stopped before POST.
      runtimePostAttempted: z.boolean().optional(),
      writeLease: directoryLeaseSchema.nullable().optional(),
      // Native proof stays private to this outbox row, outside Session IO,
      // platformSource, conversation history and the resend payload.
      taskDirectoryProofs: taskDirectoryProofsSchema.optional(),
      // Frozen first-creation intent, not a task override or model authority.
      initialSessionEvaluation: sessionEvaluationDefaultsSchema.optional(),
      requestedDispatchMode: inputDispatchModeSchema.optional(),
      request: z.record(z.string(), z.unknown()),
      resourceUploads: z
        .array(
          z
            .object({
              stageId: z.string(),
              name: z.string(),
              mediaType: z.string(),
              dataBase64: z.string().optional(),
              assetId: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              sha256: z.string(),
              ready: z.boolean(),
            })
            .refine((upload) => !!upload.dataBase64 !== !!upload.assetId),
        )
        .optional(),
      cancelRequested: z.boolean().default(false),
      platformSource: platformInputSourceSchema.optional(),
      platformHeld: z.boolean().default(false),
      /** Compact local projections of this Host's Runtime Events. The Event
       * history itself belongs to Runtime and is fetched on demand. */
      causalThreadIds: z.array(z.string()).default([]),
      lastActivityAt: z.string().optional(),
    }),
  ),
});
type StoredDelivery = z.infer<typeof storedSchema>["deliveries"][number];
const platformPlainRequestSchema = z.object({
  message: z.object({
    content: z.object({ value: z.object({ text: z.string() }).passthrough() }),
  }),
});
function platformInputBody(delivery: StoredDelivery): string {
  return (
    delivery.platformSource?.body ??
    platformPlainRequestSchema.parse(delivery.request).message.content.value
      .text
  );
}
/** The immutable admitted input owns its inference selection. The current
 * composer/default is never evidence of which model a previous request used. */
function inputInferenceSelection(raw: unknown): {
  model?: RecordedInput["model"];
  reasoningEffort?: RecordedInput["reasoningEffort"];
} {
  const parsed = z
    .object({
      model_alias: z.string().trim().min(1).max(256).optional(),
      reasoning_effort: reasoningEffortSchema.nullish(),
    })
    .safeParse(raw);
  if (!parsed.success) return {};
  return {
    ...(parsed.data.model_alias ? { model: parsed.data.model_alias } : {}),
    ...(parsed.data.reasoning_effort
      ? { reasoningEffort: parsed.data.reasoning_effort }
      : {}),
  };
}
export type PlatformConversationHistory = {
  /** Local routing hints. The calling ApplicationSession embeds only the verified IDs. */
  timerLinks?: Map<string,string[]>;
  inputs: Array<{
    id: string;
    projectId: string;
    conversationId: string;
    author: AccessContext;
    targetActantId: string;
    body: string;
    attachments?: RecordedInput["attachments"];
    artifactId?: string;
    artifactRevision?: number;
    cognitiveObject?: CognitiveAppObjectLocator;
    cognitiveApplication?: CognitiveAppApplicationTarget;
    cognitiveSurface?: CognitiveSurfaceContext;
    selection?: string;
    reading?: RecordedInput["reading"];
    continuation?: RecordedInput["continuation"];
    application?: RecordedInput["application"];
    browser?: RecordedInput["browser"];
    textQuotes?: RecordedInput["textQuotes"];
    localFile?: RecordedInput["localFile"];
    directories?: RecordedInput["directories"];
    channelOrigin?: RecordedInput["channelOrigin"];
    model?: RecordedInput["model"];
    reasoningEffort?: RecordedInput["reasoningEffort"];
    createdAt: string;
  }>;
  runtime: ConversationRuntime;
  nextCursor: { createdAt: string; id: string } | null;
};
type HistoryEntry =
  | {
      kind: "input";
      id: string;
      createdAt: string;
      value: PlatformConversationHistory["inputs"][number];
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      value: ConversationRuntime["messages"][number];
    };

function historyOrder(
  left: { createdAt: string; id: string },
  right: { createdAt: string; id: string },
) {
  return (
    historyTimeMicros(left.createdAt) - historyTimeMicros(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

export class RuntimeInputAdmissionUnconfirmed extends Error {
  constructor() {
    super(
      "Runtime 尚未确认接收这条讨论。原文和消息已保留，重试会核对同一个请求。",
    );
  }
}

class UpstreamError extends Error {
  constructor(
    public status: number,
    detail?: string,
  ) {
    super(
      status === 401 || status === 403
        ? "Morphz 登录凭据已失效，请重新连接。"
        : (detail ?? `Morphz 请求失败（HTTP ${status}），可重试发送。`),
    );
  }
}
/** An IO POST explicitly rejected admission; unlike a transport failure this
 * can release its uncertain-send marker after exact Runtime reconciliation. */
export class TaskSourceRejectedError extends Error {
  constructor(cause: unknown) {
    super("Runtime 未接收这次来源投递。", { cause });
  }
}
/** Only a failure at the HTTP transport boundary, never a parsed Runtime
 * protocol error or a Platform authorization failure. */
class RuntimeTransportError extends Error {
  constructor(cause: unknown) {
    super("无法连接 Morphz Runtime，请检查连接后重试。", { cause });
  }
}
/** Classified Runtime read failure after independent Platform authorization. */
export class RuntimeConversationHistoryUnavailable extends Error {
  constructor(cause: unknown) {
    super("对话历史暂时无法读取；已保留现有消息，请恢复连接后重试。", {
      cause,
    });
  }
}
export class SessionTargetFileError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const terminal = new Set([
  "session/io_state",
  "chat/reply",
  "chat/outbound_message",
  "chat/no_reply",
  "chat/cancelled",
  "runtime/dialogue_interrupted",
  "chat/runtime_error",
  "runtime/response_protocol_fused",
]);
function payloadString(
  event: Pick<RuntimeEvent, "payload">,
  key: string,
): string | undefined {
  const route = event.payload.route as Record<string, unknown> | undefined;
  const value = event.payload[key] ?? route?.[key];
  return typeof value === "string" ? value : undefined;
}
export function settles(
  event: RuntimeEvent,
  root: string,
  events: RuntimeEvent[],
): boolean {
  if (!terminal.has(event.topic)) return false;
  if (
    ["root_turn_id", "trigger_event_id", "source_turn_id"].some(
      (key) => payloadString(event, key) === root,
    )
  )
    return true;
  const covers = [event.payload.covers, event.payload.defer_covers].flatMap(
    (v) => (Array.isArray(v) ? v : []),
  );
  return events.some(
    (e) =>
      e.topic === "runtime/thread_result" &&
      payloadString(e, "root_turn_id") === root &&
      covers.includes(payloadString(e, "thread_id")),
  );
}

/** Reconcile all running roots with one causal pass. A combined terminal may
 * settle several roots without being attributable to one message input. */
export function terminalResultsByRoot(
  events: RuntimeEvent[],
  runningRoots: ReadonlySet<string>,
): Map<string, RuntimeEvent> {
  const rootsByThread = new Map<string, Set<string>>();
  for (const event of events) {
    if (event.topic !== "runtime/thread_result") continue;
    const root = payloadString(event, "root_turn_id");
    const thread = payloadString(event, "thread_id");
    if (!root || !thread || !runningRoots.has(root)) continue;
    const roots = rootsByThread.get(thread) ?? new Set<string>();
    roots.add(root);
    rootsByThread.set(thread, roots);
  }
  const first = new Map<string, RuntimeEvent>();
  for (const event of events) {
    if (!terminal.has(event.topic)) continue;
    const roots = new Set<string>();
    for (const key of ["root_turn_id", "trigger_event_id", "source_turn_id"]) {
      const root = payloadString(event, key);
      if (root && runningRoots.has(root)) roots.add(root);
    }
    for (const thread of [
      event.payload.covers,
      event.payload.defer_covers,
    ].flatMap((value) => (Array.isArray(value) ? value : []))) {
      if (typeof thread !== "string") continue;
      for (const root of rootsByThread.get(thread) ?? []) roots.add(root);
    }
    for (const root of roots) if (!first.has(root)) first.set(root, event);
  }
  return first;
}
function causalThreadEvents(deliveries: StoredDelivery[]): RuntimeEvent[] {
  return deliveries.flatMap((delivery) =>
    delivery.rootId
      ? delivery.causalThreadIds.map((threadId) => ({
          id: `causal:${delivery.inputId}:${threadId}`,
          sequence: 0,
          timestamp: "1970-01-01T00:00:00.000Z",
          topic: "runtime/thread_result",
          payload: { root_turn_id: delivery.rootId, thread_id: threadId },
        }))
      : [],
  );
}
const RUNTIME_RECONNECT_SCHEDULE_MS = [
  150, 300, 500, 1000, 2000, 3000, 6000, 12000, 24000, 30000,
] as const;

export function runtimeReconnectDelayMs(attempt: number): number {
  const index = Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 0));
  return RUNTIME_RECONNECT_SCHEDULE_MS[
    Math.min(index, RUNTIME_RECONNECT_SCHEDULE_MS.length - 1)
  ]!;
}

export const channelSessionApprovalViewSchema = z.object({
  id: z.string(),
  revision: z.number().int().nonnegative(),
  status: z.string(),
  action: z.record(z.string(), z.unknown()),
  requested: z.record(z.string(), z.unknown()),
  justification: z.string(),
  thread_id: z.string(),
  target_id: z.string(),
  objective_id: z.string().nullish(),
  requested_scope: z.string(),
  available_scopes: z.array(z.string()).default([]),
  lease_duration_secs: z.number().int().nonnegative().nullish(),
});
export type ChannelSessionApprovalView = z.infer<
  typeof channelSessionApprovalViewSchema
>;

export type ChannelActiveInputScope = {
  projectId: string;
  conversationId: string;
  accountId: string;
  channel: ChannelKind;
};

export type ChannelActiveInputItem = {
  inputId: string;
  shortCode: string;
  status: "queued" | "open" | "uncertain" | "unsupported";
  rootId: string | null;
  threadId?: string;
  revision?: number;
  body: string;
  createdAt: string;
};

export type ChannelRecentInputMatch = {
  inputId: string;
  shortCode: string;
  state: StoredDelivery["state"];
  rootId: string | null;
  body: string;
  createdAt: string;
};

export type ChannelCancelInputResult =
  | { outcome: "cancelled_before_dispatch" }
  | { outcome: "cancelled_running"; rootId: string }
  | { outcome: "already_ended"; state: "completed" | "failed" | "cancelled" }
  | { outcome: "merged"; destinationRootId: string | null }
  | { outcome: "not_found" }
  | { outcome: "forbidden" }
  | { outcome: "unsupported" }
  | { outcome: "unconfirmed" };

export function channelInputShortCode(inputId: string): string {
  const stripped = inputId.replace(/^chin_/i, "").replace(/[^a-zA-Z0-9]/g, "");
  return (stripped || inputId).slice(0, 6).toLowerCase();
}

export class RuntimeBridge {
  private permissionOperations = new Map<string, Promise<unknown>>();
  private permissionReads = new Map<string, Set<Promise<unknown>>>();
  private async concurrentSessionPolicyRead<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    while (this.permissionOperations.has(id)) {
      await this.permissionOperations.get(id)!.catch(() => {});
    }
    let activeReads = this.permissionReads.get(id);
    if (!activeReads) {
      activeReads = new Set();
      this.permissionReads.set(id, activeReads);
    }
    const current = operation();
    activeReads.add(current);
    try {
      return await current;
    } finally {
      activeReads.delete(current);
      if (
        activeReads.size === 0 &&
        this.permissionReads.get(id) === activeReads
      ) {
        this.permissionReads.delete(id);
      }
    }
  }
  private async serialSessionPolicy<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.permissionOperations.get(id) ?? Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(async () => {
        const activeReads = this.permissionReads.get(id);
        if (activeReads?.size) {
          await Promise.allSettled([...activeReads]);
        }
        return operation();
      });
    this.permissionOperations.set(id, current);
    try {
      return await current;
    } finally {
      if (this.permissionOperations.get(id) === current)
        this.permissionOperations.delete(id);
    }
  }

  private async permissionScope(
    scope: SessionPermissionsRead,
    access: AccessContext,
  ) {
    if (!this.authorizePlatformRead)
      throw new DomainError("forbidden", "当前对话授权不可用。");
    const grant = await this.authorizePlatformRead(scope, access);
    return {
      id: this.objectSessionId(
        scope.projectId,
        scope.conversationId,
        grant.personalDefault,
      ),
      shared: grant.personalDefault,
      channelAccount: grant.channelAccount,
    };
  }
  async readSessionPermissions(
    raw: SessionPermissionsRead,
    access: AccessContext,
    active: () => void = () => {},
  ) {
    const scope = sessionPermissionsReadSchema.parse(raw);
    active();
    const route = await this.permissionScope(scope, access);
    return this.concurrentSessionPolicyRead(route.id, async () => {
      active();
      const value = await this.readSessionPolicy(scope, access, route);
      active();
      return value;
    });
  }
  async readSessionTargetFile(
    raw: unknown,
    access: AccessContext,
    active: () => void = () => {},
    signal?: AbortSignal,
  ): Promise<SessionTargetFileResult | SessionTargetFileLocation | SessionTargetFileStream> {
    const request = sessionTargetFileReadSchema.parse(raw);
    active();
    if (this.isTeamWorkspace && access.principalId !== "morphz-service") {
      if (access.principalId.startsWith("collab_")) {
        const collab = await this.collaboratorResolver?.byPrincipal(
          access.principalId,
        );
        if (!collab)
          throw new DomainError("forbidden", "协作者身份已失效或已撤销。");
        this.cachedCollaboratorNames.set(collab.principalId, collab.name);
      } else if (!this.identity!.allows(access)) {
        throw new DomainError("forbidden", "Runtime 调用身份已撤销。");
      }
    }
    if (this.pendingTrustedGatewayUpgrade)
      await this.completeTrustedGatewayUpgrade();
    const route = await this.permissionScope(
      { projectId: request.projectId, conversationId: request.conversationId },
      access,
    );
    const session = this.state.sessions[route.id];
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.token}`,
      "Content-Type": "application/json",
      ...this.principalHeaders(access),
    };
    const downloading = request.delivery === "stream" || request.delivery === "browser";
    if (request.delivery) headers["X-Morphz-File-Delivery"] = downloading ? "stream" : "location";
    // Bound preparation (including the Edge transfer), not how long the user
    // may take to save a large file. The caller can still abort while reading.
    const preparation = new AbortController();
    const combinedSignal = signal
      ? AbortSignal.any([signal, preparation.signal])
      : preparation.signal;
    if (
      this.usesTrustedGateway &&
      session?.runtimePrincipalId &&
      access.principalId !== "morphz-service"
    ) {
      const claim = await this.runtimeFetch(
        `${this.config.url}/api/sessions/${encodeURIComponent(route.id)}/principal`,
        {
          method: "POST",
          headers,
          redirect: "error",
          signal: AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(8_000),
          ]),
        },
      ).catch((error) => {
        if (signal?.aborted) {
          throw new SessionTargetFileError(408, "cancelled", "读取文件已取消。");
        }
        throw new RuntimeTransportError(error);
      });
      if (!claim.ok) throw new UpstreamError(claim.status);
    }
    if (request.localOpenTargetId)
      headers["X-Morphz-Local-Open-Target"] = request.localOpenTargetId;
    const deadline = setTimeout(() => preparation.abort(), downloading ? 31 * 60_000 : 45_000);
    deadline.unref();
    const response = await this.runtimeFetch(
      `${this.config.url}/api/sessions/${encodeURIComponent(route.id)}/target-file/read`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          path: request.path,
          ...(request.targetId ? { target_id: request.targetId } : {}),
          ...(request.threadId ? { thread_id: request.threadId } : {}),
          ...(request.rootTurnId ? { root_turn_id: request.rootTurnId } : {}),
        }),
        redirect: "error",
        signal: combinedSignal,
      },
    ).catch((error) => {
      if (signal?.aborted) {
        throw new SessionTargetFileError(408, "cancelled", "读取文件已取消。");
      }
      throw new RuntimeTransportError(error);
    }).finally(() => clearTimeout(deadline));
    if (!response.ok) {
      const bodyPayload = (await response.json().catch(() => null)) as {
        error?: { code?: string; message?: string };
        message?: string;
        code?: string;
      } | null;
      const runtimeCode = bodyPayload?.error?.code ?? bodyPayload?.code;
      const runtimeMsg = bodyPayload?.error?.message ?? bodyPayload?.message;
      const status = response.status;
      if (status === 413) {
        throw new SessionTargetFileError(
          413,
          runtimeCode ?? "payload_too_large",
          runtimeMsg ?? "文件超过单次传输上限（32 MiB）。",
        );
      }
      if (status === 400 || status === 403 || status === 404 || status === 409) {
        const defaultMsg =
          status === 403
            ? "当前无权打开该文件路径。"
            : status === 404
              ? "在目标执行节点上未找到该文件。"
              : status === 409
                ? "文件读取过程中状态发生变化，请重试。"
                : "文件路径或请求参数无效。";
        throw new SessionTargetFileError(
          status,
          runtimeCode ?? "session_file_error",
          runtimeMsg ?? defaultMsg,
        );
      }
      if (status === 503 || status === 504) {
        throw new SessionTargetFileError(
          status,
          runtimeCode ?? (status === 504 ? "timeout" : "unavailable"),
          runtimeMsg ??
            (status === 504
              ? "从远程执行节点读取文件超时，请确认节点在线后重试。"
              : "目标执行节点当前不可用，无法打开文件。"),
        );
      }
      throw new UpstreamError(status, runtimeMsg);
    }
    const verifyAccess = async () => {
      if (this.teamIdentity) {
        const current = await this.permissionScope(
          { projectId: request.projectId, conversationId: request.conversationId },
          access,
        );
        if (current.id !== route.id || current.shared !== route.shared) {
          throw new DomainError(
            "forbidden",
            "当前对话权限范围已变化，请重新读取。",
          );
        }
      }
      active();
    };
    const location = await readNativeLocation(response, request);
    if (location) {
      await verifyAccess();
      return location;
    }
    const large = await largeSessionFile(response, request);
    if (large) {
      try {
        await verifyAccess();
        const digest = createHash("sha256");
        let size = 0;
        let last: Uint8Array | undefined;
        const fail = () => new SessionTargetFileError(409, "file_receipt_mismatch", "文件下载不完整或校验失败。");
        const body = large.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            if (!chunk.byteLength) return;
            size += chunk.byteLength;
            if (size > large.sizeBytes) throw fail();
            digest.update(chunk);
            if (size === large.sizeBytes) last = chunk;
            else controller.enqueue(chunk);
          },
          async flush(controller) {
            if (!last || digest.digest("hex") !== large.sha256) throw fail();
            await verifyAccess();
            controller.enqueue(last);
          },
        }));
        return { ...large, body };
      } catch (error) {
        await large.body.cancel().catch(() => {});
        throw error;
      }
    }
    const maxBytes = SESSION_TARGET_FILE_MAX_BYTES;
    const headerSize = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(headerSize) && headerSize > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new SessionTargetFileError(
        413,
        "payload_too_large",
        "文件超过单次传输上限（32 MiB）。",
      );
    }
    const reader = response.body?.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read().catch((error) => {
            if (signal?.aborted) {
              throw new SessionTargetFileError(
                408,
                "cancelled",
                "读取文件已取消。",
              );
            }
            throw new RuntimeTransportError(error);
          });
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) {
            throw new SessionTargetFileError(
              413,
              "payload_too_large",
              "文件超过单次传输上限（32 MiB）。",
            );
          }
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
    const buf = Buffer.concat(chunks, size);
    const decodeHeader = (value: string | null, fallback: string) => {
      if (!value) return fallback;
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const fileName = decodeHeader(
      response.headers.get("x-morphz-file-name"),
      request.path.split(/[\\/]/).filter(Boolean).pop() ?? "file",
    );
    const resolvedPath = decodeHeader(
      response.headers.get("x-morphz-file-path"),
      request.path,
    );
    const targetId = decodeHeader(
      response.headers.get("x-morphz-file-target-id"),
      request.targetId ?? "unknown",
    );
    const targetName = decodeHeader(
      response.headers.get("x-morphz-file-target-name"),
      targetId,
    );
    const mediaType = decodeHeader(
      response.headers.get("x-morphz-file-media-type"),
      "application/octet-stream",
    );
    const sha256 = createHash("sha256").update(buf).digest("hex");
    if (
      response.headers.get("x-morphz-file-sha256")?.trim().toLowerCase() !== sha256 ||
      response.headers.get("x-morphz-file-size") !== String(buf.byteLength) ||
      (request.targetId && request.targetId !== targetId)
    ) {
      throw new SessionTargetFileError(
        409,
        "file_receipt_mismatch",
        "文件内容或来源与读取回执不一致，文件未打开。",
      );
    }
    await verifyAccess();
    return {
      name: fileName,
      resolvedPath,
      mediaType,
      sha256,
      sizeBytes: buf.byteLength,
      targetId,
      targetName,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  }
  async bindBrowserEdge(
    raw: unknown,
    access: AccessContext,
    active: () => void,
  ) {
    const {
      publicKey, profilePublicKey, profileSignature, firstInputId,
      displayName, updateDisplayName, preferAsDefault,
      initialSessionEvaluation, ...scope
    } = sessionPermissionsReadSchema
      .extend({
        publicKey: z.string().regex(/^[0-9a-f]{64}$/u),
        profilePublicKey: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
        profileSignature: z.string().regex(/^[0-9a-f]{128}$/u).optional(),
        displayName: z.string().trim().min(1).max(64).optional(),
        updateDisplayName: z.boolean().optional(),
        preferAsDefault: z.boolean().optional(),
        initialSessionEvaluation: sessionEvaluationDefaultsSchema.optional(),
        firstInputId: z.string().min(1).max(200).optional(),
      })
      .strict()
      .refine(
        (input) => !!input.profilePublicKey === !!input.profileSignature,
        "浏览器身份和签名必须一起提供。",
      )
      .parse(raw);
    const authorize = this.authorizePlatformInput;
    if (!authorize)
      throw new DomainError("forbidden", "当前对话不可发送消息。");
    active();
    const source = {
      ...scope,
      firstInputId,
      phase: "prepare" as const,
      targetActantId: "morphz-agent",
      author: access,
    };
    const grant = await authorize(source);
    const sessionId = this.objectSession(
      scope.projectId,
      null,
      scope.conversationId,
      grant.sharedDefault,
    );
    if (initialSessionEvaluation && (
      this.teamIdentity || access.principalId !== localAccess.principalId ||
      access.actantId !== localAccess.actantId || !firstInputId
    )) throw new DomainError("forbidden", "首建会话模型只能由本人设置。");
    await this.ensureSession(sessionId, initialSessionEvaluation);
    active();
    if ((await authorize(source)).sharedDefault !== grant.sharedDefault)
      throw new DomainError("conflict", "当前对话的发送权限已变化。");
    active();
    return await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/browser-edge`,
      "POST",
      {
        public_key: publicKey,
        ...(profilePublicKey && profileSignature
          ? {
              profile_public_key: profilePublicKey,
              profile_signature: profileSignature,
            }
          : {}),
        ...(displayName ? { display_name: displayName } : {}),
        ...(updateDisplayName ? { update_display_name: true } : {}),
        ...(preferAsDefault && !this.teamIdentity
          ? { prefer_as_default: true }
          : {}),
      },
      access,
    );
  }
  forwardBrowserEdge(path: string, init: RequestInit) {
    return this.runtimeFetch(this.config.url + path, {
      ...init,
      redirect: "error",
    });
  }
  /** Desktop has a specific in-process node, independent of Session defaults. */
  async localFileExecutionNode(access: AccessContext) {
    if (!this.isConnected) return;
    const target = z
      .object({
        id: z.literal("target-default"),
        kind: z.string(),
        status: z.string(),
        capabilities: z.array(z.string()),
      })
      .parse(
        await this.request(
          "/api/execution-targets/target-default",
          "GET",
          undefined,
          access,
        ),
      );
    if (
      target.kind === "in_process_local" &&
      target.status === "online" &&
      target.capabilities.includes("read")
    )
      return target.id;
  }

  private async readSessionPolicy(
    scope: SessionPermissionsRead,
    access: AccessContext,
    route: { id: string; shared: boolean },
  ): Promise<SessionPermissionsSnapshot> {
    const verify = async () => {
      if (!this.teamIdentity) return;
      const current = await this.permissionScope(scope, access);
      if (current.id !== route.id || current.shared !== route.shared)
        throw new DomainError(
          "forbidden",
          "当前对话权限范围已变化，请重新读取。",
        );
    };
    await verify();
    const resultScope = {
      ...scope,
      kind: route.shared ? ("global" as const) : ("conversation" as const),
    };
    const safeDefault = (): SessionPermissionsSnapshot => ({
      scope: resultScope,
      runtimeSessionId: null,
      permissionMode: "request_approval",
      sandboxMode: "workspace-write",
      reviewer: "user",
      source: "safe_default",
      canUpdate: false,
      readOnlyReason: "not_started",
      fingerprint: null,
      workspace: {
        targetId: null,
        targetName: null,
        workspaceRoot: null,
        ready: false,
        reason: "not_started",
      },
      targets: [],
    });
    let session: z.infer<typeof permissionSessionSchema>;
    try {
      session = permissionSessionSchema.parse(
        await this.request(
          `/api/sessions/${route.id}`,
          "GET",
          undefined,
          access,
        ),
      );
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.status !== 404)
        throw error;
      await verify();
      return safeDefault();
    }
    if (
      session.id !== route.id ||
      session.context_id !==
        this.sessionContextId(
          route.id,
          route.shared ? scope.conversationId : scope.projectId,
        )
    )
      throw new DomainError(
        "forbidden",
        "Runtime 会话绑定不匹配，无法读取审批方式。",
      );
    const knownPrincipal = this.state.sessions[route.id]?.runtimePrincipalId;
    const expectedPrincipal = knownPrincipal
      ? this.usesTrustedGateway
        ? this.principalId(access.principalId)
        : knownPrincipal
      : null;
    if (this.state.sessions[route.id]?.permissionInitializationRequired) {
      if (expectedPrincipal) {
        const principal = z
          .object({
            principal_id: z.literal(expectedPrincipal),
            session_id: z.literal(route.id),
            context_id: z.literal(session.context_id),
          })
          .safeParse(
            await this.request(
              `/api/sessions/${route.id}/principal`,
              "GET",
              undefined,
              access,
            ),
          );
        if (!principal.success)
          throw new DomainError(
            "forbidden",
            "Runtime 会话身份发生变化，不能读取或修改审批方式。",
          );
      }
      await verify();
      return safeDefault();
    }
    let mode = session.permission_mode ?? null;
    let sandbox = session.sandbox_mode ?? null;
    let reviewer: SessionPermissionsSnapshot["reviewer"] = null;
    const preset = permissionPreset(mode);
    const needsAdminStatus =
      !preset &&
      !this.isTeamWorkspace &&
      (!this.usesTrustedGateway || Boolean(this.config.operatorToken)) &&
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId;
    const [, defaults, targets] = await Promise.all([
      expectedPrincipal
        ? (async () => {
            const principal = z
              .object({
                principal_id: z.literal(expectedPrincipal),
                session_id: z.literal(route.id),
                context_id: z.literal(session.context_id),
              })
              .safeParse(
                await this.request(
                  `/api/sessions/${route.id}/principal`,
                  "GET",
                  undefined,
                  access,
                ),
              );
            if (!principal.success)
              throw new DomainError(
                "forbidden",
                "Runtime 会话身份发生变化，不能读取或修改审批方式。",
              );
          })()
        : Promise.resolve(),
      needsAdminStatus
        ? permissionStatusSchema.parse(
            await this.request("/api/admin/status", "GET", undefined, access),
          )
        : Promise.resolve(null),
      this.request(`/api/sessions/${route.id}/execution-targets`, "GET", undefined, access)
        .then((value) => sessionTargetsSchema.parse(value)),
    ]);
    if (preset) {
      sandbox = preset.sandboxMode;
      reviewer = preset.reviewer;
    } else if (defaults) {
      // The personal operator may read the Runtime default. Team readers must
      // never borrow that token's global configuration or invent an inherited preset.
      mode = defaults.permission_mode;
      sandbox = defaults.sandbox_mode;
      reviewer = defaults.reviewer;
      // Mirror PermissionBroker.profile_with_overrides: explicit custom uses
      // the base profile (ignoring sandbox); only a differing sandbox-only
      // override changes the inherited preset into a custom profile.
      if (
        session.permission_mode == null &&
        session.sandbox_mode != null &&
        session.sandbox_mode !== defaults.sandbox_mode
      ) {
        mode = "custom";
        sandbox = session.sandbox_mode;
      }
    } else {
      mode = null;
      sandbox = null;
    }
    if (targets.session_id !== route.id)
      throw new DomainError("forbidden", "执行节点的会话范围不匹配。");
    const hasEdgeTargets = targets.targets.some(
      (item) =>
        !item.id.startsWith("browser-edge-") &&
        (item.kind === "edge_node" || item.provider_node_id != null),
    );
    const edgeNodesById = hasEdgeTargets
      ? await this.readEdgeNodesById(access)
      : new Map<string, { name: string | null; status: string | null }>();
    const isRevokedTarget = (item: (typeof targets.targets)[number]) =>
      item.status === "revoked" ||
      (item.provider_node_id != null &&
        edgeNodesById.get(item.provider_node_id)?.status === "revoked");
    const visibleTargets = targets.targets.filter((item) => !isRevokedTarget(item));
    const resolveTargetName = (
      item: (typeof targets.targets)[number] | undefined,
    ): string | null => {
      if (!item) return null;
      const edgeNodeName = item.provider_node_id
        ? (edgeNodesById.get(item.provider_node_id)?.name ?? null)
        : null;
      if (edgeNodeName === "Cloud Sandbox") return "Cloud Sandbox";
      const trimmedItemName = item.name?.trim() || "";
      if (
        item.workspace_root === "/workspace" &&
        /^[0-9a-f]{12,64}$/iu.test(trimmedItemName)
      ) {
        return "Cloud Sandbox";
      }
      if (
        trimmedItemName &&
        trimmedItemName !== "Edge Workspace" &&
        trimmedItemName !== item.provider_node_id &&
        trimmedItemName !== item.id
      ) {
        return trimmedItemName;
      }
      return edgeNodeName ?? (trimmedItemName || item.name);
    };
    const effectiveRawTarget = targets.targets.find(
      (item) => item.id === targets.effective_target_id,
    );
    const effectiveTargetRevoked =
      !!effectiveRawTarget && isRevokedTarget(effectiveRawTarget);
    const target = effectiveTargetRevoked
      ? undefined
      : visibleTargets.find(
          (item) => item.id === targets.effective_target_id,
        );
    const workspace = effectiveTargetRevoked
      ? {
          targetId: null,
          targetName: null,
          workspaceRoot: null,
          ready: false,
          reason: "selected_target_unavailable",
        }
      : {
          targetId: targets.effective_target_id,
          targetName: resolveTargetName(target),
          workspaceRoot: target?.workspace_root ?? null,
          ready: targets.ready,
          reason:
            targets.reason === "ready"
              ? target?.workspace_root
                ? null
                : "workspace_root_unavailable"
              : targets.reason,
        };
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          route.id,
          session.context_id,
          session.permission_mode ?? null,
          session.sandbox_mode ?? null,
          mode,
          sandbox,
          reviewer,
          session.default_target_id ?? null,
          workspace.targetId,
          workspace.workspaceRoot,
        ]),
      )
      .digest("hex");
    await verify();
    const canUpdate =
      !this.teamIdentity &&
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId;
    let suggestedTargetId: string | undefined;
    if (
      canUpdate && this.host.allowCloudOwnerModelSettings &&
      session.default_target_id == null && targets.selected_target_id == null &&
      targets.effective_target_id == null && !targets.ready
    ) {
      const choices = visibleTargets.filter((item) =>
        item.kind !== "in_process_local" && item.id !== "local" &&
        !item.id.startsWith("browser-edge-")
      );
      const sandboxes = choices.filter((item) =>
        resolveTargetName(item) === "Cloud Sandbox" ||
        (item.workspace_root === "/workspace" && item.name.trim() === "Edge Workspace")
      );
      const isOnline = (item: (typeof choices)[number]) =>
        item.status === "online" || item.status === "ready";
      suggestedTargetId = (
        choices.find((item) => isOnline(item) && !sandboxes.includes(item)) ??
        sandboxes.find(isOnline) ?? sandboxes[0] ??
        (choices.length === 1 ? choices[0] : undefined)
      )?.id;
    }
    return sessionPermissionsSnapshotSchema.parse({
      scope: resultScope,
      runtimeSessionId: route.id,
      permissionMode: mode,
      sandboxMode: sandbox,
      reviewer,
      source: "runtime",
      canUpdate,
      readOnlyReason: canUpdate ? null : "team_managed",
      fingerprint,
      workspace,
      ...(suggestedTargetId ? { suggestedTargetId } : {}),
      targets: visibleTargets.map((item) => ({
        id: item.id,
        name: resolveTargetName(item) ?? item.name,
        displayName: item.metadata?.user_display_name ?? null,
        canRename: canUpdate && item.can_rename === true,
        capabilities: item.capabilities,
        browserProfileId:
          item.id.startsWith("browser-edge-") && item.provider_node_id === item.id &&
          item.kind === "edge_node" ? item.metadata?.browser_profile_id : undefined,
        kind: item.kind ?? null,
        providerNodeId: item.provider_node_id ?? null,
        status: item.status ?? null,
        workspaceRoot: item.workspace_root ?? null,
      })),
    });
  }
  async updateSessionPermissions(
    raw: SessionPermissionsUpdate,
    access: AccessContext,
    authorizeWrite: () => Promise<void>,
  ) {
    const request = sessionPermissionsUpdateSchema.parse(raw);
    if (
      this.teamIdentity ||
      access.principalId !== localAccess.principalId ||
      access.actantId !== localAccess.actantId
    )
      throw new DomainError("forbidden", "审批方式只能由本机本人调整。");
    const scope = {
      projectId: request.projectId,
      conversationId: request.conversationId,
    };
    await authorizeWrite();
    const route = await this.permissionScope(scope, access);
    return this.serialSessionPolicy(route.id, async () => {
      await authorizeWrite();
      const before = await this.readSessionPolicy(scope, access, route);
      if (!before.canUpdate || !before.runtimeSessionId)
        throw new DomainError(
          "conflict",
          "首次发送并建立会话后才能调整审批方式。",
        );
      if (before.fingerprint !== request.expectedFingerprint)
        throw new DomainError(
          "conflict",
          "审批方式或执行节点已变化，请重新读取后调整。",
        );
      await authorizeWrite();
      const currentRoute = await this.permissionScope(scope, access);
      if (currentRoute.id !== route.id || currentRoute.shared !== route.shared)
        throw new DomainError(
          "forbidden",
          "当前对话权限范围已变化，未修改审批方式。",
        );
      // Runtime switches the whole preset and clears a legacy sandbox override.
      // This is not Runtime CAS: other Runtime clients can still race the PATCH.
      const patchBody: Record<string, string> = {};
      if (request.permissionMode !== undefined) {
        patchBody.permission_mode = request.permissionMode;
      }
      if (request.defaultTargetId !== undefined) {
        patchBody.default_target_id = request.defaultTargetId;
      }
      await this.request(
        `/api/sessions/${route.id}/policy`,
        "PATCH",
        patchBody,
        access,
      );
      const after = await this.readSessionPolicy(scope, access, route);
      await authorizeWrite();
      if (
        !after.canUpdate ||
        after.source !== "runtime" ||
        (request.permissionMode !== undefined &&
          after.permissionMode !== request.permissionMode) ||
        (request.defaultTargetId !== undefined &&
          after.workspace.targetId !== request.defaultTargetId)
      )
        throw new DomainError(
          "conflict",
          "审批方式或执行节点写入结果未确认，请重新读取；未报告成功。",
        );
      return after;
    });
  }
  async readPrincipalPolicy(access: AccessContext) {
    const schema = z.object({
      agent_id: z.string(),
      principal_id: z.string(),
      permission_mode: sessionPermissionModeSchema.nullable(),
      sandbox_mode: z
        .enum(["workspace-write", "danger-full-access"])
        .nullable(),
      effective_permission_mode: sessionPermissionModeSchema,
      effective_sandbox_mode: z.enum(["workspace-write", "danger-full-access"]),
      effective_reviewer: z.enum(["user", "auto_review", "deny"]),
      revision: z.number().int().nonnegative(),
      updated_at: z.string().nullable(),
    });
    try {
      const raw = await this.request(
        "/api/principal/policy",
        "GET",
        undefined,
        access,
      );
      return schema.parse(raw);
    } catch (error) {
      if (error instanceof UpstreamError && [404, 405].includes(error.status))
        return null;
      throw error;
    }
  }
  async syncPrincipalPolicy(
    access: AccessContext,
    permissionMode: z.infer<typeof sessionPermissionPresetSchema> | null,
    opts?: { revokePrincipalLeases?: boolean },
  ): Promise<{ supported: boolean; revision?: number }> {
    try {
      const raw = await this.request(
        "/api/principal/policy",
        "PATCH",
        {
          permission_mode: permissionMode ?? "inherit",
          ...(opts?.revokePrincipalLeases
            ? { revoke_principal_leases: true }
            : {}),
        },
        access,
      );
      const parsed = z
        .object({ revision: z.number().int().nonnegative() })
        .passthrough()
        .parse(raw);
      return { supported: true, revision: parsed.revision };
    } catch (error) {
      if (error instanceof UpstreamError && [404, 405].includes(error.status))
        return { supported: false };
      throw error;
    }
  }
  async listPrincipalCapabilityLeases(
    access: AccessContext,
    options?: { activeOnly?: boolean; cursor?: string; limit?: number },
  ): Promise<{
    supported: boolean;
    leases: {
      id: string;
      revision: number;
      agentId: string;
      scope: string;
      scopeId: string;
      targetId: string;
      capabilities: string[];
      requested: Record<string, unknown>;
      status: string;
      issuedAt: string;
      expiresAt: string;
      revokedAt?: string | null;
      revokeReason?: string | null;
    }[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    try {
      const query = new URLSearchParams();
      if (options?.activeOnly !== undefined)
        query.set("active_only", String(options.activeOnly));
      if (options?.cursor) query.set("cursor", options.cursor);
      if (options?.limit !== undefined)
        query.set("limit", String(Math.max(1, Math.min(200, options.limit))));
      const qs = query.toString();
      const raw = await this.request(
        `/api/principal/capability-leases${qs ? `?${qs}` : ""}`,
        "GET",
        undefined,
        access,
        undefined,
        "json",
        true,
      );
      const parsed = z
        .object({
          leases: z.array(
            z
              .object({
                id: z.string(),
                revision: z.number().int().nonnegative(),
                agent_id: z.string(),
                scope: z.string(),
                scope_id: z.string(),
                target_id: z.string(),
                capabilities: z.array(z.string()).default([]),
                requested: z.record(z.string(), z.unknown()).default({}),
                status: z.string(),
                issued_at: z.string(),
                expires_at: z.string(),
                revoked_at: z.string().nullish(),
                revoke_reason: z.string().nullish(),
              })
              .passthrough(),
          ),
          has_more: z.boolean(),
          next_cursor: z.string().nullish(),
        })
        .passthrough()
        .parse(raw);
      return {
        supported: true,
        leases: parsed.leases.map((lease) => ({
          id: lease.id,
          revision: lease.revision,
          agentId: lease.agent_id,
          scope: lease.scope,
          scopeId: lease.scope_id,
          targetId: lease.target_id,
          capabilities: lease.capabilities,
          requested: lease.requested,
          status: lease.status,
          issuedAt: lease.issued_at,
          expiresAt: lease.expires_at,
          revokedAt: lease.revoked_at ?? null,
          revokeReason: lease.revoke_reason ?? null,
        })),
        hasMore: parsed.has_more,
        nextCursor: parsed.next_cursor ?? null,
      };
    } catch (error) {
      if (error instanceof UpstreamError && [404, 405].includes(error.status))
        return { supported: false, leases: [], hasMore: false, nextCursor: null };
      throw error;
    }
  }
  async revokePrincipalCapabilityLease(
    leaseId: string,
    expectedRevision: number,
    access: AccessContext,
    reason?: string,
  ): Promise<{ id: string; revision: number; status: string }> {
    const query = new URLSearchParams({
      expected_revision: String(expectedRevision),
    });
    if (reason) query.set("reason", reason);
    const raw = await this.request(
      `/api/principal/capability-leases/${encodeURIComponent(leaseId)}?${query.toString()}`,
      "DELETE",
      undefined,
      access,
    );
    const parsed = z
      .object({
        id: z.string(),
        revision: z.number().int().nonnegative(),
        status: z.string(),
      })
      .passthrough()
      .parse(raw);
    return parsed;
  }
  async revokePrincipalCapabilityLeases(
    access: AccessContext,
    reason?: string,
  ): Promise<{ supported: boolean; revokedCount?: number; hasMore?: boolean }> {
    try {
      const raw = await this.request(
        "/api/principal/capability-leases/revoke",
        "POST",
        reason ? { reason } : {},
        access,
      );
      const parsed = z
        .object({
          revoked_count: z.number().int().nonnegative(),
          has_more: z.boolean(),
        })
        .passthrough()
        .parse(raw);
      return {
        supported: true,
        revokedCount: parsed.revoked_count,
        hasMore: parsed.has_more,
      };
    } catch (error) {
      if (error instanceof UpstreamError && [404, 405].includes(error.status))
        return { supported: false };
      throw error;
    }
  }
  async readChannelSessionApproval(
    sessionId: string,
    approvalId: string,
    access: AccessContext,
  ): Promise<ChannelSessionApprovalView | null> {
    try {
      const raw = await this.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        "GET",
        undefined,
        access,
        undefined,
        "json",
        true,
      );
      return channelSessionApprovalViewSchema.parse(raw);
    } catch (error) {
      if (error instanceof UpstreamError && [404, 405].includes(error.status))
        return null;
      throw error;
    }
  }
  async decideChannelSessionApproval(
    sessionId: string,
    approvalId: string,
    expectedRevision: number,
    decision: "allow_once" | "allow_principal" | "deny",
    access: AccessContext,
    appInteraction?: boolean,
  ): Promise<ChannelSessionApprovalView> {
    const raw = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      "POST",
      {
        expected_revision: expectedRevision,
        decision,
        ...(appInteraction ? { app_interaction: true } : {}),
      },
      access,
    );
    return channelSessionApprovalViewSchema.parse(raw);
  }
  async renameSessionTarget(
    request: z.infer<typeof renameSessionTargetSchema>,
    access: AccessContext,
    authorizeWrite: () => Promise<void>,
  ) {
    const scope = {
      projectId: request.projectId,
      conversationId: request.conversationId,
    };
    await authorizeWrite();
    const route = await this.permissionScope(scope, access);
    await authorizeWrite();
    try {
      const result = z.object({ target_id: z.string(), name: z.string() }).parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(route.id)}/execution-targets`,
          "PATCH",
          {
            target_id: request.targetId,
            expected_name: request.expectedName,
            name: request.name,
          },
          access,
        ),
      );
      await authorizeWrite();
      if (result.target_id !== request.targetId || result.name !== request.name)
        throw new DomainError("conflict", "未能确认节点名称，请重新打开选择器。");
      return { targetId: result.target_id, name: result.name };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 409)
        throw new DomainError("conflict", "节点名称已变化，请重新打开选择器。");
      if (error instanceof UpstreamError && error.status === 403)
        throw new DomainError("forbidden", "当前会话无权重命名这个执行节点。");
      throw error;
    }
  }
  async readSessionEvaluation(
    raw: SessionEvaluationScope,
    access: AccessContext,
    active: () => void = () => {},
  ) {
    const scope = sessionEvaluationScopeSchema.parse(raw);
    active();
    const route = await this.permissionScope(scope, access);
    return this.concurrentSessionPolicyRead(route.id, async () => {
      active();
      const result = await this.readEvaluationPolicy(scope, access, route);
      active();
      return result;
    });
  }
  /** Independent read: capacity display never gates input or changes policy. */
  async readSessionContextBudget(
    raw: SessionContextBudgetRead | SessionEvaluationScope,
    access: AccessContext,
    active: () => void = () => {},
    includeUsage = true,
  ) {
    const parsed = sessionContextBudgetReadSchema.parse(raw);
    const scope: SessionEvaluationScope = {
      projectId: parsed.projectId,
      conversationId: parsed.conversationId,
    };
    const requestedModel = parsed.model ?? undefined;
    active();
    // Reuse the established Session/principal binding checks, including team
    // read grants. This read remains separate from model edits and input.
    const policy = await this.readSessionEvaluation(scope, access, active);
    if (!policy.runtimeSessionId) {
      return sessionContextBudgetSnapshotSchema.parse({
        scope: policy.scope,
        source: "not_started",
        inputTokens: null,
        windowTokens: null,
        outputTokens: null,
        model: null,
        capacitySource: null,
        contextId: null,
        runtimeSessionId: null,
        requestedTokens: null,
        physicalInputTokens: null,
        revision: null,
        canUpdate: false,
        usage: null,
      });
    }
    const sessionId = policy.runtimeSessionId;
    const shared = policy.scope.kind === "global";
    const contextId = this.contextId(
      shared ? scope.conversationId : scope.projectId,
    );
    active();
    const budgetQuery = new URLSearchParams({ session_id: sessionId });
    if (requestedModel) budgetQuery.set("model", requestedModel);
    const budget = z
      .object({
        context_id: z.literal(contextId),
        effective_hard_token_limit: z.number().int().positive().safe(),
        physical_context_window_tokens: z
          .number()
          .int()
          .positive()
          .safe()
          .nullable(),
        max_output_tokens: z.number().int().positive().safe().nullable(),
        model: z.string().min(1),
        capacity_source: z.string(),
        requested_hard_token_limit: z
          .number()
          .int()
          .positive()
          .safe()
          .nullable(),
        physical_prompt_token_limit: z.number().int().positive().safe(),
        token_budget_revision: z.number().int().nonnegative().safe(),
      })
      .parse(
        await this.request(
          `/api/admin/contexts/${contextId}/token-budget?${budgetQuery}`,
          "GET",
          undefined,
          access,
        ),
      );
    // Independent bounded heads. Missing Provider data must not erase a
    // measured prompt (or vice versa). Subsequent updates reuse the feed.
    const head = async (path: string, field: "events" | "records") => {
      try {
        const page = await this.request(path, "GET", undefined, access);
        const data = z.record(z.string(), z.unknown()).parse(page);
        return z.array(z.unknown()).max(contextUsagePageSize).parse(data[field]);
      } catch (error) {
        if (
          error instanceof UpstreamError &&
          [404, 502, 503, 504].includes(error.status)
        ) return [];
        throw error;
      }
    };
    const [events, records] = includeUsage
      ? await Promise.all([
          head(attemptMeasurementsPath(contextId, sessionId), "events"),
          head(usageRecordsPath(contextId, sessionId), "records"),
        ])
      : [[], []];
    const usage = latestContextUsage(contextUsageSnapshot(events, records), {
      contextId,
      sessionId,
      model: budget.model,
    });
    const current = await this.permissionScope(scope, access);
    active();
    if (current.id !== sessionId || current.shared !== shared)
      throw new DomainError("forbidden", "上下文容量的会话范围已变化。");
    return sessionContextBudgetSnapshotSchema.parse({
      scope: policy.scope,
      source: "runtime",
      inputTokens: budget.effective_hard_token_limit,
      windowTokens: budget.physical_context_window_tokens,
      outputTokens: budget.max_output_tokens,
      model: budget.model,
      capacitySource: budget.capacity_source,
      contextId,
      runtimeSessionId: sessionId,
      requestedTokens: budget.requested_hard_token_limit,
      physicalInputTokens: budget.physical_prompt_token_limit,
      revision: budget.token_budget_revision,
      canUpdate: policy.canUpdate,
      usage,
    });
  }
  async updateSessionContextBudget(
    raw: SessionContextBudgetUpdate,
    access: AccessContext,
    authorizeWrite: () => Promise<void>,
    active: () => void = () => {},
  ) {
    const request = sessionContextBudgetUpdateSchema.parse(raw);
    const scope = {
      projectId: request.projectId,
      conversationId: request.conversationId,
    };
    await authorizeWrite();
    const readScope = {
      ...scope,
      ...(request.model ? { model: request.model } : {}),
    };
    // Version/authorization preflight does not render a meter.
    const before = await this.readSessionContextBudget(
      readScope, access, active, false,
    );
    if (!before.canUpdate || !before.contextId || before.revision === null)
      throw new DomainError("forbidden", "此处无法调整共享上下文容量。");
    if (
      before.model !== request.expectedModel ||
      before.revision !== request.expectedRevision
    )
      throw new DomainError(
        "conflict",
        "容量或模型已变化，请重新读取后再调整。",
      );
    if (
      request.requestedTokens !== null &&
      request.requestedTokens > before.physicalInputTokens!
    )
      throw new DomainError("invalid", "所选容量超过当前模型可用的输入上限。");
    await authorizeWrite();
    const receipt = z
      .object({
        outcome: z.literal("updated"),
        budget: z.object({
          context_id: z.literal(before.contextId),
          requested_hard_token_limit: z.number().nullable(),
          token_budget_revision: z.number().int().nonnegative(),
        }),
      })
      .parse(
        await this.request(
          `/api/admin/contexts/${before.contextId}/token-budget`,
          "PATCH",
          {
            requested_hard_token_limit: request.requestedTokens,
            expected_revision: request.expectedRevision,
          },
          access,
        ),
      );
    if (
      receipt.budget.requested_hard_token_limit !== request.requestedTokens ||
      receipt.budget.token_budget_revision !== request.expectedRevision + 1
    )
      throw new DomainError(
        "conflict",
        "容量写入回执不匹配，请重新读取；不会自动重试。",
      );
    await authorizeWrite();
    const actual = await this.readSessionContextBudget(readScope, access, active);
    if (
      actual.requestedTokens !== request.requestedTokens ||
      actual.revision !== receipt.budget.token_budget_revision
    )
      throw new DomainError(
        "conflict",
        "容量已再次变化，请重新读取；不会覆盖后来的设置。",
      );
    return actual;
  }
  private async readEvaluationPolicy(
    scope: SessionEvaluationScope,
    access: AccessContext,
    route: { id: string; shared: boolean; channelAccount?: PlatformReadGrant["channelAccount"] },
  ): Promise<SessionEvaluationSnapshot> {
    const verify = async () => {
      if (!this.teamIdentity) return;
      const current = await this.permissionScope(scope, access);
      if (current.id !== route.id || current.shared !== route.shared)
        throw new DomainError("forbidden", "模型设置范围已变化，请重新读取。");
    };
    await verify();
    const resultScope = {
      ...scope,
      kind: route.shared ? ("global" as const) : ("conversation" as const),
    };
    const runtimeSchema = sessionSchema.extend({
      model_alias: sessionEvaluationDefaultsSchema.shape.model.optional(),
      reasoning_effort:
        sessionEvaluationDefaultsSchema.shape.reasoningEffort.optional(),
    });
    let session: z.infer<typeof runtimeSchema>;
    try {
      session = runtimeSchema.parse(
        await this.request(
          `/api/sessions/${route.id}`,
          "GET",
          undefined,
          access,
        ),
      );
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.status !== 404)
        throw error;
      await verify();
      const channel = !route.shared && !this.teamIdentity &&
        access.principalId === localAccess.principalId &&
        access.actantId === localAccess.actantId
        ? await route.channelAccount?.()
        : undefined;
      return {
        scope: resultScope,
        runtimeSessionId: null,
        defaults: { model: null, reasoningEffort: null },
        source: "not_started",
        canUpdate: !!channel,
        readOnlyReason: channel ? null : "not_started",
        fingerprint: channel
          ? createHash("sha256").update(JSON.stringify([
              "unstarted-channel", route.id, scope.projectId, scope.conversationId, channel,
            ])).digest("hex")
          : null,
      };
    }
    if (
      session.id !== route.id ||
      session.context_id !==
        this.sessionContextId(
          route.id,
          route.shared ? scope.conversationId : scope.projectId,
        )
    )
      throw new DomainError(
        "forbidden",
        "Runtime 会话绑定不匹配，无法读取模型设置。",
      );
    const knownPrincipal = this.state.sessions[route.id]?.runtimePrincipalId;
    const expectedPrincipal = knownPrincipal
      ? this.usesTrustedGateway
        ? this.principalId(access.principalId)
        : knownPrincipal
      : null;
    if (expectedPrincipal) {
      const principal = z
        .object({
          principal_id: z.literal(expectedPrincipal),
          session_id: z.literal(route.id),
          context_id: z.literal(session.context_id),
        })
        .safeParse(
          await this.request(
            `/api/sessions/${route.id}/principal`,
            "GET",
            undefined,
            access,
          ),
        );
      if (!principal.success)
        throw new DomainError(
          "forbidden",
          "Runtime 会话身份发生变化，不能调整模型设置。",
        );
    }
    const defaults = {
      model: session.model_alias ?? null,
      reasoningEffort: session.reasoning_effort ?? null,
    };
    const canUpdate =
      !this.teamIdentity &&
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([route.id, session.context_id, defaults]))
      .digest("hex");
    await verify();
    return sessionEvaluationSnapshotSchema.parse({
      scope: resultScope,
      runtimeSessionId: route.id,
      defaults,
      source: "runtime",
      canUpdate,
      readOnlyReason: canUpdate ? null : "team_managed",
      fingerprint,
    });
  }
  async updateSessionEvaluation(
    raw: SessionEvaluationUpdate,
    access: AccessContext,
    authorizeWrite: () => Promise<void>,
  ) {
    const request = sessionEvaluationUpdateSchema.parse(raw);
    if (
      this.teamIdentity ||
      access.principalId !== localAccess.principalId ||
      access.actantId !== localAccess.actantId
    )
      throw new DomainError("forbidden", "会话模型只能由本机本人调整。");
    const scope = {
      projectId: request.projectId,
      conversationId: request.conversationId,
    };
    await authorizeWrite();
    const route = await this.permissionScope(scope, access);
    return this.serialSessionPolicy(route.id, async () => {
      await authorizeWrite();
      const before = await this.readEvaluationPolicy(scope, access, route);
      if (!before.canUpdate)
        throw new DomainError(
          "conflict",
          "会话尚未建立，模型选择仍应保留在草稿中。",
        );
      if (before.fingerprint !== request.expectedFingerprint)
        throw new DomainError("conflict", "模型设置已变化，请重新读取后调整。");
      await this.validateInference(
        request.defaults.model ?? undefined,
        request.defaults.reasoningEffort ?? undefined,
      );
      await authorizeWrite();
      // Recheck binding and the observed policy after awaited catalog loading.
      // This does not claim an atomic CAS against direct Runtime clients.
      const checked = await this.readEvaluationPolicy(scope, access, route);
      if (checked.fingerprint !== request.expectedFingerprint)
        throw new DomainError("conflict", "模型设置已变化，未覆盖新的选择。");
      await authorizeWrite();
      if (checked.source === "not_started") {
        // Inside the same admission queue as an incoming channel message.
        // A concurrent first creator wins; never PATCH over its choice.
        const id = this.objectSession(scope.projectId, null, scope.conversationId, false);
        this.state.sessions[id]!.platform = true;
        await this.ensureSessionAsOwner(id, request.defaults);
      } else {
        await this.request(
          `/api/sessions/${route.id}`,
          "PATCH",
          {
            model_alias: request.defaults.model ?? "",
            reasoning_effort: request.defaults.reasoningEffort ?? "",
          },
          access,
        );
      }
      const after = await this.readEvaluationPolicy(scope, access, route);
      await authorizeWrite();
      if (
        !after.canUpdate ||
        after.source !== "runtime" ||
        !isDeepStrictEqual(after.defaults, request.defaults)
      )
        throw new DomainError(
          "conflict",
          "模型设置写入结果未确认，请重新读取。",
        );
      return after;
    });
  }
  private loadedHarnesses:
    { id: string; version: string; title?: string }[] | null = null;
  private retainedHarnesses:
    { id: string; version: string; title?: string }[] | null = null;
  private initialPostureSupported?: boolean;
  private channelInputFormatSupported = false;
  private collaboratorInputFormatSupported = false;
  private feeds = new Set<ConversationFeed>();
  private discussionReplyListeners = new Map<string, Set<() => void>>();
  private changedDiscussionReplyOwners = new Set<string>();

  private discussionReplyOwner(
    principalId: string,
    sessionId: string,
    scope: { projectId: string; conversationId: string },
  ) {
    return JSON.stringify([
      principalId,
      sessionId,
      scope.projectId,
      scope.conversationId,
    ]);
  }

  async observeDiscussionReplies(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    emit: (value: DiscussionReplyNotices) => void,
    failed: () => void,
    signal: AbortSignal,
  ) {
    const route = await this.commentDiscussionRoute(scope, access);
    signal.throwIfAborted();
    const owner = this.discussionReplyOwner(
      access.principalId,
      route.sessionId,
      scope,
    );
    let sequence = 0,
      dirty = false,
      draining = false;
    const wake = async () => {
      dirty = true;
      if (draining || signal.aborted) return;
      draining = true;
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          const grant = await route.authorize();
          if (this.discussionSessionId(scope, grant) !== route.sessionId) {
            failed();
            return;
          }
          if (!signal.aborted)
            emit({
              kind: "discussion-replies",
              sequence: ++sequence,
              replies: this.state.discussionReplyNotices
                .filter((notice) => notice.owner === owner)
                .map(({ discussionId, eventId }) => ({
                  discussionId,
                  eventId,
                })),
            });
        }
      } catch {
        if (!signal.aborted) failed();
      } finally {
        draining = false;
      }
    };
    const listeners = this.discussionReplyListeners.get(owner) ?? new Set();
    listeners.add(wake);
    this.discussionReplyListeners.set(owner, listeners);
    void wake();
    return () => {
      listeners.delete(wake);
      if (!listeners.size) this.discussionReplyListeners.delete(owner);
    };
  }

  private rememberDiscussionReply(
    delivery: StoredDelivery,
    event: RuntimeEvent,
  ) {
    const source = delivery.platformSource;
    const discussionId = source?.commentDiscussion?.id;
    if (
      !source ||
      !discussionId ||
      !["chat/reply", "chat/outbound_message"].includes(event.topic) ||
      !payloadString(event, "text")?.trim() ||
      internalModelOutput(event) ||
      !["root_turn_id", "trigger_event_id", "source_turn_id"].some(
        (key) => payloadString(event, key) === delivery.rootId,
      )
    )
      return;
    const owner = this.discussionReplyOwner(
      source.author.principalId,
      delivery.sessionId,
      source,
    );
    const notices = this.state.discussionReplyNotices;
    const previous = notices.findIndex(
      (notice) =>
        notice.owner === owner && notice.discussionId === discussionId,
    );
    if (previous >= 0) notices.splice(previous, 1);
    notices.push({ owner, discussionId, eventId: event.id });
    const evicted = notices.length > 128 ? notices.shift() : undefined;
    if (evicted) this.changedDiscussionReplyOwners.add(evicted.owner);
    this.changedDiscussionReplyOwners.add(owner);
  }
  /** Stream the same Platform-authorized history exposed by
   * platformConversationHistory. A revoked project is removed from the next
   * publication even when other projects share its Runtime Session.
   */
  async observePlatformConversation(
    scope: { projectId: string; conversationId: string; discussionId?: string },
    access: AccessContext,
    changed: (value: ConversationStream) => void,
    failed: () => void,
    observeChanges?: (wake: () => void) => Promise<() => void>,
  ): Promise<() => void> {
    const authorizeRead = this.authorizePlatformRead;
    if (!authorizeRead)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    const baseScope = {
      projectId: scope.projectId,
      conversationId: scope.conversationId,
    };
    if (scope.discussionId && !this.supportsCommentDiscussions)
      throw new DomainError("invalid", "请更新 Runtime 后打开讨论。");
    let grant = await authorizeRead(baseScope, access);
    const sessionId = scope.discussionId
      ? this.discussionSessionId(baseScope, grant)
      : this.objectSessionId(
          scope.projectId,
          scope.conversationId,
          grant.personalDefault,
        );
    // Capture the durable Event head before the baseline. The WebSocket is
    // subscribed before catching up from this cursor, so no accepted frame is
    // lost while the Platform read awaits authorization.
    let initialCursor = 0;
    try {
      const head = z
        .object({ latest_sequence: z.number().int().nullable() })
        .parse(
          await this.request(
            "/api/sessions/" +
              encodeURIComponent(sessionId) +
              "/events?limit=1" +
              (this.supportsCommentDiscussions ? "&head_only=true" : ""),
            "GET",
            undefined,
            access,
            undefined,
          ),
        );
      initialCursor = head.latest_sequence ?? 0;
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404))
        throw error;
    }
    // A live subscription starts with a real latest page. An unavailable
    // Runtime must not turn the Host's old local queue into a fresh head.
    let baseline: ConversationRuntime["messages"];
    if (scope.discussionId) {
      baseline = (
        await this.platformCommentDiscussionHistory(
          baseScope,
          access,
          scope.discussionId,
        )
      ).messages
        .filter((message) => message.kind !== "input")
        .map((message) => ({
          id: message.id,
          rootId: message.rootId,
          text: message.text,
          createdAt: message.createdAt,
          kind: message.kind as "reply" | "progress" | "error",
          projectId: scope.projectId,
          conversationId: scope.conversationId,
          artifactId: null,
          commentDiscussion: { id: scope.discussionId! },
          ...(message.entryId && !message.contentOmitted
            ? {
                discussionEntry: {
                  entryId: message.entryId,
                  eventId: message.eventId,
                },
              }
            : {}),
        }));
    } else {
      const headCacheKey = `${access.principalId}\0${access.actantId}\0${scope.projectId}\0${scope.conversationId}`;
      const cached = this.recentHeadHistory.get(headCacheKey);
      this.recentHeadHistory.delete(headCacheKey);
      if (
        cached &&
        Date.now() - cached.at < 4_000 &&
        cached.sessionId === sessionId &&
        cached.headCursor === initialCursor
      ) {
        baseline = cached.messages;
      } else {
        baseline = (
          await this.authorizedConversationHistory(
            baseScope,
            access,
            { requireAvailable: true },
            () => Promise.resolve(grant),
          )
        ).runtime.messages;
      }
    }
    type RootRoute = {
      inputId: string | null;
      source?: PlatformInputSource;
      evaluationOnly: boolean;
      collaboratorWakeup?: boolean;
      textPath?: string[];
    };
    const baselineOutboundIds = new Set(
      baseline
        .filter((message) => !message.inputId && message.id.startsWith("outbound_"))
        .map((message) => message.id),
    );
    const crossSessionOutbounds = new Set<string>();
    const rememberCrossSessionOutbound = (eventId: string) => {
      crossSessionOutbounds.delete(eventId);
      crossSessionOutbounds.add(eventId);
      while (crossSessionOutbounds.size > 256) {
        crossSessionOutbounds.delete(crossSessionOutbounds.values().next().value!);
      }
    };
    const unauthorizedWakeupRoots = new Set<string>();
    const rememberUnauthorizedWakeupRoot = (rootId: string) => {
      unauthorizedWakeupRoots.delete(rootId);
      unauthorizedWakeupRoots.add(rootId);
      while (unauthorizedWakeupRoots.size > 256) {
        unauthorizedWakeupRoots.delete(
          unauthorizedWakeupRoots.values().next().value!,
        );
      }
    };
    const roots = new Map<string, Promise<RootRoute | null>>();
    // Baseline and live feed each retain at most 100 messages. Root provenance
    // is a disposable lookup cache, not another growing Session history.
    const cacheRoot = (rootId: string, route: Promise<RootRoute | null>) => {
      roots.delete(rootId);
      roots.set(rootId, route);
      while (roots.size > 200) {
        const oldest = roots.keys().next().value!;
        roots.delete(oldest);
      }
    };
    const parseRoot = (event: RuntimeEvent): RootRoute | null => {
      const inputId = payloadString(event, "client_message_id");
      if (!inputId) return null;
      const source = platformSourceFromRuntimeRoot(
        event,
        sessionId,
        inputId,
        (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
      );
      const native = z
        .object({ id: z.string() })
        .safeParse(event.payload.lane ?? event.payload.discussion);
      if (scope.discussionId) {
        const accepted = z
          .object({
            request: z.object({
              lane: z.object({ id: z.literal(scope.discussionId) }),
            }),
          })
          .safeParse(event.payload.session_io);
        if (
          !native.success ||
          native.data.id !== scope.discussionId ||
          !accepted.success
        )
          return null;
        return {
          inputId,
          ...(source ? { source } : {}),
          evaluationOnly: false,
        };
      }
      return source ? { inputId, source, evaluationOnly: false } : null;
    };
    const rootRoute = (rootId: string): Promise<RootRoute | null> => {
      const cached = roots.get(rootId);
      if (cached) {
        cacheRoot(rootId, cached);
        return cached;
      }
      const lookup = this.platformOutputRoot(sessionId, rootId, access)
        .then(async (root) => {
          // Most roots are the original input. Only synthetic roots need the
          // bounded source resolver; never read a complete Thread or fetch
          // the same source for every model delta.
          const direct = root && parseRoot(root);
          if (direct) return direct;
          const raw = await this.request(
            "/api/sessions/" +
              encodeURIComponent(sessionId) +
              "/turns/" +
              encodeURIComponent(rootId) +
              "/source",
            "GET",
            undefined,
            access,
            undefined,
          );
          const { input_event } = z
            .object({ input_event: eventSchema.nullable() })
            .parse(raw);
          const route = input_event ? parseRoot(input_event) : null;
          return route
            ? {
                ...route,
                evaluationOnly: root?.topic === "chat/infer_request",
                textPath: harnessOutputTextPath(
                  root,
                  route.source?.application?.harness,
                ),
              }
            : null;
        })
        .catch((error: unknown) => {
          if (error instanceof UpstreamError && error.status === 404)
            return null;
          throw error;
        })
        .then((route) => {
          // A delayed miss must not erase a newer root Event from the feed.
          if (!route && roots.get(rootId) === lookup) roots.delete(rootId);
          return route;
        });
      cacheRoot(rootId, lookup);
      return lookup;
    };
    const publicationTimes = new Map<string, string>();
    for (const message of baseline)
      if (message.publicationKey)
        publicationTimes.set(message.publicationKey, message.createdAt);
    let closed = false;
    let disposeChanges: (() => void) | undefined;
    let feed: ConversationFeed | undefined;
    const canCacheAuth = Boolean(observeChanges);
    let authValid = false;
    let authInFlight: Promise<void> | null = null;
    let needsGrantRefresh = false;
    let grantVersion = 0;
    const invalidateAuth = () => {
      grantVersion++;
      authValid = false;
      needsGrantRefresh = true;
      void feed?.sync();
    };
    const authorize = async () => {
      do {
        if (
          canCacheAuth &&
          authValid &&
          !needsGrantRefresh &&
          (!this.teamIdentity || this.identity?.allows(access))
        )
          return;
        if (!authInFlight) {
          const started = grantVersion;
          authInFlight = (async () => {
            const next = await authorizeRead(baseScope, access);
            if (started !== grantVersion || closed) return;
            grant = next;
            authValid = canCacheAuth;
            needsGrantRefresh = false;
          })().finally(() => { authInFlight = null; });
        }
        await authInFlight;
      } while (needsGrantRefresh && !closed);
    };
    let latestValue: ConversationStream | null = null;
    let publishLoop: Promise<void> | null = null;
    const drainPublish = async () => {
      try {
        while (latestValue && !closed) {
          const value = latestValue;
          latestValue = null;
          await authorize();
          if (closed) return;
          const candidates = await Promise.all(
            [...baseline, ...value.messages].map(async (raw) => {
              if (
                !scope.discussionId &&
                (baselineOutboundIds.has(raw.id) || crossSessionOutbounds.has(raw.id))
              ) {
                return { raw, route: null as RootRoute | null, crossSession: true as const };
              }
              if (
                !scope.discussionId &&
                this.isCollaboratorWakeupRoot(raw.rootId) &&
                !unauthorizedWakeupRoots.has(raw.rootId)
              ) {
                return {
                  raw,
                  route: {
                    inputId: null,
                    evaluationOnly: false,
                    collaboratorWakeup: true,
                  } as RootRoute,
                  crossSession: false as const,
                };
              }
              if (!raw.rootId) return null;
              const route = await rootRoute(raw.rootId);
              return route ? { raw, route, crossSession: false as const } : null;
            }),
          );
          if (!canCacheAuth || needsGrantRefresh) await authorize();
          if (closed) return;
          const visible = candidates.flatMap(
            (candidate): ConversationStream["messages"] => {
            if (!candidate) return [];
            const { raw, route } = candidate;
            if (candidate.crossSession) {
              return [
                {
                  ...raw,
                  projectId: scope.projectId,
                  conversationId: scope.conversationId,
                  artifactId: null,
                  inputId: null,
                  rootId: raw.rootId ?? null,
                },
              ];
            }
            if (!route) return [];
            const source = route.source;
            if (
              !route.collaboratorWakeup &&
              ((route.evaluationOnly && raw.kind !== "evaluation") ||
                (source
                  ? source.sharedDefault !== grant.personalDefault ||
                    !this.platformSourceReadable(source, baseScope, access, grant)
                  : !scope.discussionId))
            )
              return [];
            const publicationKey = raw.publicationKey;
            if (
              publicationKey &&
              raw.id.startsWith("stream:") &&
              (!publicationTimes.has(publicationKey) ||
                historyTimeMicros(raw.createdAt) <
                  historyTimeMicros(publicationTimes.get(publicationKey)!))
            )
              publicationTimes.set(publicationKey, raw.createdAt);
            const finalPublication =
              publicationKey &&
              !raw.id.startsWith("stream:") &&
              !raw.id.startsWith("tool:") &&
              (raw.kind === "reply" || raw.kind === "error");
            const inputPreview = source
              ? messageSourceSummary(source)
              : undefined;
            return [
              {
                ...raw,
                ...(raw.evaluation && route.textPath
                  ? {
                      evaluation: {
                        ...raw.evaluation,
                        textPath: route.textPath,
                      },
                    }
                  : {}),
                id: finalPublication
                  ? "publication:" + publicationKey
                  : raw.id.startsWith("stream:") && publicationKey
                    ? "stream:" + publicationKey
                    : raw.id,
                createdAt:
                  publicationKey && publicationTimes.has(publicationKey)
                    ? publicationTimes.get(publicationKey)!
                    : raw.createdAt,
                projectId: source?.projectId ?? scope.projectId,
                conversationId: source?.conversationId ?? scope.conversationId,
                artifactId: null,
                inputId: route.inputId,
                ...(scope.discussionId
                  ? { commentDiscussion: { id: scope.discussionId } }
                  : source?.commentDiscussion
                    ? { commentDiscussion: source.commentDiscussion }
                    : {}),
                ...(inputPreview ? { inputPreview } : {}),
                rootId: raw.rootId!,
              },
            ];
          });
          const finals = new Set(
            visible
              .filter(
                (message) =>
                  message.publicationKey &&
                  message.id === "publication:" + message.publicationKey,
              )
              .map((message) => message.publicationKey),
          );
          const deduplicated = new Map<string, (typeof visible)[number]>();
          for (const message of visible) {
            if (
              message.id.startsWith("stream:") &&
              message.publicationKey &&
              finals.has(message.publicationKey)
            )
              continue;
            const previous = deduplicated.get(message.id);
            if (
              previous?.evaluation &&
              previous.evaluation.validation !== "pending" &&
              message.evaluation?.validation === "pending"
            )
              continue;
            deduplicated.set(message.id, message);
          }
          changed({
            connected: value.connected,
            messages: [...deduplicated.values()].sort(historyOrder),
            ...(scope.discussionId &&
            value.discussionActivity?.id === scope.discussionId
              ? { discussionActivity: value.discussionActivity }
              : {}),
          });
        }
      } catch {
        feed?.close();
      } finally {
        publishLoop = null;
        if (latestValue && !closed) {
          publishLoop = drainPublish();
        }
      }
    };
    const publish = (value: ConversationStream) => {
      latestValue = value;
      if (!publishLoop && !closed) {
        publishLoop = drainPublish();
      }
    };
    disposeChanges = await observeChanges?.(invalidateAuth);
    if (canCacheAuth && !needsGrantRefresh) {
      authValid = true;
    }
    feed = new ConversationFeed({
      authorize,
      failed: () => {
        if (closed) return;
        closed = true;
        disposeChanges?.();
        if (feed) this.feeds.delete(feed);
        failed();
      },
      changed: publish,
      url: this.config.url,
      initialCursor: () => initialCursor,
      messageLimit: 100,
      ...(scope.discussionId || this.supportsCommentDiscussions
        ? {
            readScope: {
              lane: scope.discussionId ?? "main",
            },
          }
        : {}),
      sessions: () => [sessionId],
      headers: () => ({
        Authorization: "Bearer " + this.config.token,
        ...this.principalHeaders(access),
      }),
      request: (path) =>
        this.request(path, "GET", undefined, access, undefined),
      onEvent: (id, raw) => {
        if (id !== sessionId) return;
        if (
          !scope.discussionId &&
          this.isAuthorizedCrossSessionOutbound(raw, sessionId, access)
        ) {
          rememberCrossSessionOutbound(raw.id);
          return;
        }
        if (!scope.discussionId && this.usesTrustedGateway) {
          const wakeupRootId =
            payloadString(raw, "root_turn_id") ??
            payloadString(raw, "source_turn_id");
          if (this.isCollaboratorWakeupRoot(wakeupRootId)) {
            const senderPrincipal = payloadString(raw, "principal_id");
            if (
              senderPrincipal &&
              !this.runtimePrincipalMatches(access.principalId, senderPrincipal)
            ) {
              rememberUnauthorizedWakeupRoot(wakeupRootId);
            }
          }
        }
        if (!["chat/user_message", "chat/steering"].includes(raw.topic)) return;
        const event = { ...raw, sequence: raw.sequence ?? 0 };
        const route = parseRoot(event);
        cacheRoot(event.id, Promise.resolve(route));
        if (route) this.publishWorkspaceChange();
      },
      route: (_id, event) => ({
        projectId: scope.projectId,
        conversationId: scope.conversationId,
        artifactId: null,
        inputId: null,
        rootId:
          ["root_turn_id", "trigger_event_id", "source_turn_id"]
            .map((key) => event.payload[key])
            .find((value): value is string => typeof value === "string") ??
          null,
      }),
    });
    this.feeds.add(feed);
    if (needsGrantRefresh) void feed.sync();
    return () => {
      closed = true;
      disposeChanges?.();
      this.feeds.delete(feed!);
      feed?.close();
    };
  }
  /** Returns the Runtime session ID bound to a non-default (named) channel conversation. */
  channelSessionId(projectId: string, conversationId: string): string {
    return this.objectSessionId(projectId, conversationId, false);
  }

  private async notifyChannelSessionWatchers(
    sessionId: string,
    reconnectGap = false,
  ): Promise<void> {
    const watchers = this.channelSessionWatchers.get(sessionId);
    if (!watchers) return;
    await Promise.allSettled([...watchers].map((wake) => wake(reconnectGap)));
  }

  /**
   * Host-only background observer for a bound IM channel session.
   * Does not require any frontend UI page to be open and never polls an empty
   * uncreated session on a timer; wakes when `ensureSession` / `enqueuePlatformInput`
   * activates the session or when `SharedRuntimeChangeObserver` reports changes.
   */
  async observeChannelSession(
    scope: {
      projectId: string;
      conversationId: string;
      accountId: string;
      channel: ChannelKind;
      initialCursor?: number;
    },
    access: AccessContext,
    handlers: {
      onStreamDelta?: (delta: {
        sessionId: string;
        rootId: string;
        inputId: string | null;
        origin: "im" | "morphz_ui";
        text: string;
      }) => void | Promise<void>;
      onFinalOutput: (output: {
        sessionId: string;
        eventId: string;
        sequence: number;
        rootId: string;
        inputId: string | null;
        kind: "reply" | "error";
        text: string;
        origin: "im" | "morphz_ui";
        deliveryKind?: "thread_delivery";
      }) => void | Promise<void>;
      onApprovalRequired?: (approval: {
        sessionId: string;
        eventId: string;
        sequence: number;
        rootId: string;
        inputId: string | null;
        origin: "im" | "morphz_ui";
        approvalId: string | null;
      }) => void | Promise<void>;
      onTurnAborted?: (aborted: {
        sessionId: string;
        eventId: string;
        sequence: number;
        rootId: string;
        inputId: string | null;
        origin: "im" | "morphz_ui";
      }) => void | Promise<void>;
      onThreadActivity?: (activity: {
        sessionId: string;
        threadId: string;
        active: boolean;
        isRefresh: boolean;
        eventId: string;
        sequence: number;
      }) => void | Promise<void>;
    },
    onError?: (error: unknown) => void,
  ): Promise<() => void> {
    const sessionId = this.objectSession(
      scope.projectId,
      null,
      scope.conversationId,
      false,
    );
    this.state.sessions[sessionId]!.platform = true;

    let closed = false;
    let feed: ConversationFeed | null = null;
    let attachPromise: Promise<void> | null = null;
    let attachAgain = false;
    let transientRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let sessionMissingInitially = false;
    let lastHandledSequence = Math.max(0, scope.initialCursor ?? 0);
    const seenSequences = new Set<number>();
    const seenActivitySequences = new Set<number>();
    let serialQueue = Promise.resolve();

    type RootMeta = {
      inputId: string | null;
      origin: "im" | "morphz_ui";
    } | null;
    const sessionOutput: RootMeta = { inputId: null, origin: "morphz_ui" };
    const roots = new Map<string, Promise<RootMeta>>();
    const cacheRoot = (rootId: string, promise: Promise<RootMeta>) => {
      roots.delete(rootId);
      roots.set(rootId, promise);
      while (roots.size > 200) {
        const oldest = roots.keys().next().value!;
        roots.delete(oldest);
      }
    };
    const parseRootMeta = (event: RuntimeEvent): RootMeta => {
      const inputId = payloadString(event, "client_message_id");
      if (!inputId) return null;
      const source = platformSourceFromRuntimeRoot(
        event,
        sessionId,
        inputId,
        (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
      );
      if (
        !source ||
        source.projectId !== scope.projectId ||
        source.conversationId !== scope.conversationId ||
        source.author.principalId !== access.principalId ||
        (source.channelOrigin &&
          (source.channelOrigin.accountId !== scope.accountId ||
            source.channelOrigin.channel !== scope.channel))
      )
        return null;
      return {
        inputId,
        origin: source.channelOrigin ? "im" : "morphz_ui",
      };
    };
    // A delivery root is synthetic. Only classify it as an IM response if
    // every covered result has an authenticated input on this account.
    const deliveryMeta = async (root: RuntimeEvent): Promise<RootMeta> => {
      const ids = root.payload.result_event_ids;
      const covers = root.payload.covers ?? root.payload.completed_thread_ids;
      // Bound point reads to Runtime's default delivery snapshot size.
      if (
        !Array.isArray(ids) ||
        !Array.isArray(covers) ||
        !ids.length ||
        ids.length !== covers.length ||
        ids.length > 64
      )
        return sessionOutput;
      let sharedInputId: string | null | undefined;
      for (const [index, id] of ids.entries()) {
        if (typeof id !== "string" || !id || id.length > 256) return null;
        const { event, input_event } = z
          .object({ event: eventSchema, input_event: eventSchema.nullable() })
          .parse(
            await this.request(
              `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(id)}`,
              "GET",
              undefined,
              access,
              undefined,
            ),
          );
        if (
          event.id !== id ||
          event.payload.session_id !== sessionId ||
          typeof covers[index] !== "string" ||
          !covers[index] ||
          event.payload.thread_id !== covers[index]
        )
          return null;
        if (!input_event) return sessionOutput;
        const meta = parseRootMeta(input_event);
        if (!meta) return null;
        if (meta.origin !== "im") return sessionOutput;
        if (sharedInputId === undefined) {
          sharedInputId = meta.inputId;
        } else if (sharedInputId !== meta.inputId) {
          sharedInputId = null;
        }
      }
      return { inputId: sharedInputId ?? null, origin: "im" };
    };
    const resolveRootMeta = (
      rootId: string,
      terminal = false,
    ): Promise<RootMeta> => {
      const cached = roots.get(rootId);
      if (cached) {
        cacheRoot(rootId, cached);
        // A stream may have raced the durable input. Retry a miss once for
        // the final event, not on every delta.
        if (terminal)
          return cached.then((meta) => {
            if (meta && meta !== sessionOutput) return meta;
            if (roots.get(rootId) === cached) roots.delete(rootId);
            return resolveRootMeta(rootId);
          });
        return cached;
      }
      const lookup = this.platformOutputRoot(sessionId, rootId, access)
        .then(async (root): Promise<RootMeta> => {
          if (root) {
            if (root.id !== rootId || root.payload.session_id !== sessionId)
              return null;
            if (root.payload.thread_kind === "delivery")
              return deliveryMeta(root);
            if (["chat/user_message", "chat/steering"].includes(root.topic))
              return parseRootMeta(root);
          }
          const raw = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(rootId)}/source`,
            "GET",
            undefined,
            access,
            undefined,
          );
          const { input_event } = z
            .object({ input_event: eventSchema.nullable() })
            .parse(raw);
          return input_event ? parseRootMeta(input_event) : sessionOutput;
        })
        .catch((error) => {
          if (!closed) onError?.(error);
          return null;
        });
      cacheRoot(rootId, lookup);
      return lookup;
    };

    const strVal = (v: unknown): string => (typeof v === "string" ? v : "");

    const enqueueEvent = (raw: {
      id: string;
      timestamp: string;
      topic: string;
      type?: string;
      actor?: string;
      sequence?: number;
      payload: Record<string, unknown>;
    }) => {
      if (closed || raw.payload.session_id !== sessionId) return;
      const event: RuntimeEvent = { ...raw, sequence: raw.sequence ?? 0 };
      if (["chat/user_message", "chat/steering"].includes(event.topic)) {
        const meta = parseRootMeta(event);
        if (meta) cacheRoot(event.id, Promise.resolve(meta));
        return;
      }
      if (handlers.onThreadActivity) {
        const activityThreadId =
          typeof raw.payload.thread_id === "string" &&
          raw.payload.thread_id.trim()
            ? raw.payload.thread_id.trim()
            : null;
        const isExecutionStart =
          event.topic === "runtime/turn_posture" &&
          raw.payload.thread_kind === "execution" &&
          activityThreadId !== null;
        const attemptState = raw.payload.state;
        const isExecutionRefresh =
          event.topic === "runtime/model_attempt_state" &&
          raw.payload.thread_kind === "execution" &&
          activityThreadId !== null &&
          (attemptState === "queued" ||
            attemptState === "streaming" ||
            attemptState === "generating_tool_call" ||
            attemptState === "settling");
        const isThreadEnd =
          (event.topic === "runtime/thread_terminal" ||
            event.topic === "runtime/thread_cancelled" ||
            event.topic === "runtime/thread_superseded") &&
          activityThreadId !== null;
        if (isExecutionStart || isExecutionRefresh || isThreadEnd) {
          if (
            typeof raw.sequence !== "number" ||
            !Number.isFinite(raw.sequence)
          ) {
            if (isExecutionStart || isThreadEnd) {
              void feed?.sync();
            }
            return;
          }
          const activitySeq = raw.sequence;
          if (
            activitySeq > Math.max(0, scope.initialCursor ?? 0) &&
            !seenActivitySequences.has(activitySeq)
          ) {
            seenActivitySequences.add(activitySeq);
            if (seenActivitySequences.size > 1000) {
              seenActivitySequences.delete(
                seenActivitySequences.values().next().value!,
              );
            }
            const threadId = activityThreadId!;
            const active = isExecutionStart || isExecutionRefresh;
            const isRefresh = isExecutionRefresh;
            serialQueue = serialQueue
              .then(async () => {
                if (closed) return;
                await handlers.onThreadActivity?.({
                  sessionId,
                  threadId,
                  active,
                  isRefresh,
                  eventId: event.id,
                  sequence: activitySeq,
                });
              })
              .catch((error) => onError?.(error));
          }
          if (event.topic !== "runtime/thread_cancelled") {
            return;
          }
        }
      }
      const kind: "reply" | "error" | null = [
        "chat/reply",
        "chat/outbound_message",
        "chat/no_reply",
      ].includes(event.topic)
        ? "reply"
        : event.topic === "session/io_state"
          ? raw.payload.terminal_kind === undefined ||
            raw.payload.terminal_kind === "failed" ||
            raw.payload.terminal_kind === "cancelled"
            ? "error"
            : null
          : [
                "chat/runtime_error",
                "runtime/response_protocol_fused",
              ].includes(event.topic)
            ? "error"
            : null;
      const turnAborted =
        event.topic === "chat/cancelled" ||
        event.topic === "runtime/dialogue_interrupted" ||
        event.topic === "runtime/thread_cancelled";
      const visibility = raw.payload.model_output_visibility;
      if (visibility !== undefined && visibility !== "public") return;
      const humanApproval =
        (event.topic === "runtime/approval_requested" ||
          event.topic === "runtime/approval_escalated") &&
        raw.payload.status === "pending_human";
      const isRelevantChannelEvent =
        humanApproval || turnAborted || kind !== null;
      if (typeof raw.sequence !== "number" || !Number.isFinite(raw.sequence)) {
        // Real Runtime process-local EventBus pushes live WS frames with `sequence`
        // omitted before/around SQL sequence assignment. Pull durable sequenced events
        // on demand only for channel-relevant terminal or approval topics.
        if (isRelevantChannelEvent) {
          void feed?.sync();
        }
        return;
      }
      const seq = raw.sequence;
      if (seq <= lastHandledSequence || seenSequences.has(seq)) return;

      const rootId =
        ["root_turn_id", "trigger_event_id", "source_turn_id"]
          .map((key) => raw.payload[key])
          .find((val): val is string => typeof val === "string") ?? event.id;

      if (turnAborted) {
        seenSequences.add(seq);
        if (seenSequences.size > 1000) {
          seenSequences.delete(seenSequences.values().next().value!);
        }
        serialQueue = serialQueue
          .then(async () => {
            if (closed) return;
            const meta = await resolveRootMeta(rootId, true);
            if (closed || !meta) return;
            lastHandledSequence = Math.max(lastHandledSequence, seq);
            await handlers.onTurnAborted?.({
              origin: meta.origin,
              sessionId,
              eventId: event.id,
              sequence: seq,
              rootId,
              inputId: meta.inputId,
            });
          })
          .catch((error) => onError?.(error));
        return;
      }

      if (humanApproval) {
        const approvalId =
          typeof raw.payload.approval_id === "string" &&
          raw.payload.approval_id.trim()
            ? raw.payload.approval_id.trim()
            : null;
        seenSequences.add(seq);
        if (seenSequences.size > 1000) {
          seenSequences.delete(seenSequences.values().next().value!);
        }
        serialQueue = serialQueue
          .then(async () => {
            if (closed) return;
            const meta = await resolveRootMeta(rootId, true);
            if (closed || !meta) return;
            lastHandledSequence = Math.max(lastHandledSequence, seq);
            await handlers.onApprovalRequired?.({
              origin: meta.origin,
              sessionId,
              eventId: event.id,
              sequence: seq,
              rootId,
              inputId: meta.inputId,
              approvalId,
            });
          })
          .catch((error) => onError?.(error));
        return;
      }

      if (!kind) return;

      const text =
        event.topic === "chat/no_reply"
          ? ""
          : strVal(
              raw.payload.text ??
                raw.payload.error ??
                raw.payload.message,
            );
      // Error notices always require non-empty text. Empty reply / no_reply events
      // still reach onFinalOutput so ChannelRouter can deliver attachment-only turns
      // when explicitly staged, and silently drop empty turns without attachments.
      if (kind === "error" && !text) return;

      seenSequences.add(seq);
      if (seenSequences.size > 1000) {
        seenSequences.delete(seenSequences.values().next().value!);
      }
      serialQueue = serialQueue
        .then(async () => {
          if (closed) return;
          const meta = await resolveRootMeta(rootId, true);
          if (closed || !meta) return;
          lastHandledSequence = Math.max(lastHandledSequence, seq);
          await handlers.onFinalOutput({
            sessionId,
            eventId: event.id,
            sequence: seq,
            rootId,
            inputId: meta.inputId,
            kind,
            text,
            origin: meta.origin,
            ...(isAsyncThreadDeliveryReply(event)
              ? { deliveryKind: "thread_delivery" as const }
              : {}),
          });
        })
        .catch((error) => onError?.(error));
    };

    const attachFeed = async (): Promise<void> => {
      if (closed || feed) return;
      try {
        const head = z
          .object({ latest_sequence: z.number().int().nullable() })
          .parse(
            await this.request(
              `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=1` +
                (this.supportsCommentDiscussions ? "&head_only=true" : ""),
              "GET",
              undefined,
              access,
              undefined,
            ),
          );
        if (closed || feed) return;
        const initialFeedCursor =
          scope.initialCursor !== undefined
            ? scope.initialCursor
            : sessionMissingInitially
              ? 0
              : (head.latest_sequence ?? 0);
        lastHandledSequence = Math.max(lastHandledSequence, initialFeedCursor);
        feed = new ConversationFeed({
          authorize: () => {},
          failed: () => {
            if (closed) return;
            onError?.(new Error("通道会话实时流已断开。"));
          },
          changed: (snapshot) => {
            if (closed || !handlers.onStreamDelta) return;
            for (const msg of snapshot.messages) {
              if (!msg.id.startsWith("stream:") || !msg.streaming || !msg.text)
                continue;
              const rootId = msg.rootId;
              if (!rootId) continue;
              void resolveRootMeta(rootId)
                .then((meta) => {
                  if (closed || !meta) return;
                  return handlers.onStreamDelta?.({
                    sessionId,
                    rootId,
                    inputId: meta.inputId,
                    origin: meta.origin,
                    text: msg.text,
                  });
                })
                .catch((error) => onError?.(error));
            }
          },
          url: this.config.url,
          initialCursor: () => initialFeedCursor,
          messageLimit: 40,
          sessions: () => [sessionId],
          headers: () => ({
            Authorization: "Bearer " + this.config.token,
            ...this.principalHeaders(access),
          }),
          request: (path) =>
            this.request(path, "GET", undefined, access, undefined),
          onEvent: (_id, raw) => enqueueEvent(raw),
          route: (_id, event) => ({
            projectId: scope.projectId,
            conversationId: scope.conversationId,
            artifactId: null,
            inputId: null,
            rootId:
              ["root_turn_id", "trigger_event_id", "source_turn_id"]
                .map((key) => event.payload[key])
                .find((value): value is string => typeof value === "string") ??
              null,
          }),
        });
        this.feeds.add(feed);
      } catch (error) {
        if (closed) return;
        if (error instanceof UpstreamError && error.status === 404) {
          // Session has not been created yet; remain completely idle until woken.
          sessionMissingInitially = true;
          return;
        }
        onError?.(error);
        if (!transientRetryTimer) {
          transientRetryTimer = setTimeout(() => {
            transientRetryTimer = null;
            void triggerAttach();
          }, 5000);
          transientRetryTimer.unref?.();
        }
      }
    };

    const triggerAttach = (): Promise<void> => {
      if (closed || feed) return Promise.resolve();
      if (attachPromise) {
        attachAgain = true;
        return attachPromise;
      }
      attachPromise = Promise.resolve()
        .then(async () => {
          do {
            attachAgain = false;
            await attachFeed();
          } while (attachAgain && !closed && !feed);
        })
        .finally(() => {
          attachPromise = null;
        });
      return attachPromise;
    };

    let watcherSet = this.channelSessionWatchers.get(sessionId);
    if (!watcherSet) {
      watcherSet = new Set();
      this.channelSessionWatchers.set(sessionId, watcherSet);
    }
    const wake = (reconnectGap?: boolean) =>
      closed
        ? Promise.resolve()
        : !feed
          ? triggerAttach()
          : reconnectGap
            ? feed.sync()
            : Promise.resolve();
    watcherSet.add(wake);

    await triggerAttach();

    return () => {
      closed = true;
      if (transientRetryTimer) {
        clearTimeout(transientRetryTimer);
        transientRetryTimer = null;
      }
      const set = this.channelSessionWatchers.get(sessionId);
      if (set) {
        set.delete(wake);
        if (set.size === 0) this.channelSessionWatchers.delete(sessionId);
      }
      if (feed) {
        this.feeds.delete(feed);
        feed.close();
        feed = null;
      }
    };
  }

  /** Host-only bounded point read of a specific sequence event for recovery/manual retry. */
  async readChannelEventForRetry(
    projectId: string,
    conversationId: string,
    sequence: number,
    access: AccessContext,
  ): Promise<{
    kind: "reply" | "error";
    text: string;
    deliveryKind?: "thread_delivery";
  } | null> {
    const sessionId = this.objectSessionId(projectId, conversationId, false);
    const afterSequence = Math.max(0, sequence - 1);
    try {
      const data = z
        .object({ events: z.array(eventSchema) })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/events?after_sequence=${afterSequence}&limit=1`,
            "GET",
            undefined,
            access,
            undefined,
          ),
        );
      const match = data.events.find((e) => e.sequence === sequence);
      if (!match || match.payload.session_id !== sessionId) return null;
      const visibility = match.payload.model_output_visibility;
      if (visibility !== undefined && visibility !== "public") return null;
      const kind: "reply" | "error" | null = [
        "chat/reply",
        "chat/outbound_message",
      ].includes(match.topic)
        ? "reply"
        : match.topic === "session/io_state"
          ? match.payload.terminal_kind === undefined ||
            match.payload.terminal_kind === "failed" ||
            match.payload.terminal_kind === "cancelled"
            ? "error"
            : null
          : [
                "chat/runtime_error",
                "runtime/response_protocol_fused",
              ].includes(match.topic)
            ? "error"
            : null;
      if (!kind) return null;
      const rawText =
        match.payload.text ??
        match.payload.error ??
        match.payload.message;
      if (typeof rawText !== "string" || !rawText) return null;
      return {
        kind,
        text: rawText,
        ...(isAsyncThreadDeliveryReply(match)
          ? { deliveryKind: "thread_delivery" as const }
          : {}),
      };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
  }

  private caller = new AsyncLocalStorage<AccessContext>();
  get usesTrustedGateway() {
    return this.config.identityMode === "trusted_gateway";
  }
  get isTeamWorkspace() {
    return this.usesTrustedGateway && Boolean(this.identity);
  }
  get teamIdentity() {
    return this.isTeamWorkspace;
  }
  private get hasOwnerOperatorAdmin() {
    return (
      this.usesTrustedGateway &&
      !this.isTeamWorkspace &&
      Boolean(this.config.operatorToken)
    );
  }
  get canAuthorizeRequestApproval() {
    return !this.usesTrustedGateway || this.hasOwnerOperatorAdmin;
  }
  as<T>(access: AccessContext, action: () => T): T {
    return this.caller.run(access, action);
  }
  private actor() {
    return (
      this.caller.getStore() ??
      (this.usesTrustedGateway
        ? { principalId: "morphz-service", actantId: "morphz-agent" }
        : localAccess)
    );
  }
  principalId(principalId: string) {
    return deriveRuntimePrincipalId(this.config.namespace, principalId);
  }
  private runtimePrincipalMatches(
    authorPrincipalId: string,
    eventPrincipalId: string | null | undefined,
  ): boolean {
    return runtimeRootPrincipalMatchesAuthor({
      namespace: this.config.namespace,
      usesTrustedGateway: this.usesTrustedGateway,
      isTeamWorkspace: this.isTeamWorkspace,
      authorPrincipalId,
      eventPrincipalId: eventPrincipalId ?? undefined,
    });
  }
  private principalHeaders(access: AccessContext): Record<string, string> {
    if (!this.usesTrustedGateway) return {};
    const headers: Record<string, string> = {
      "X-Morphz-Principal": this.principalId(access.principalId),
    };
    const resolvedName =
      access.principalId === "morphz-service"
        ? undefined
        : access.principalId.startsWith("collab_")
          ? this.cachedCollaboratorNames.get(access.principalId)?.trim()
          : access.principalId.startsWith("shmem_")
            ? this.cachedSharedMemberNames.get(access.principalId)?.trim()
            : this.identity?.resolveHumanPrincipal(access.principalId)?.name?.trim();
    if (resolvedName && /^[\x20-\x7e]{1,200}$/.test(resolvedName)) {
      headers["X-Morphz-Principal-Name"] = resolvedName;
    }
    return headers;
  }
  /** Read Runtime-owned evidence through the configured, authenticated bridge.
   * A model or browser cannot choose the Runtime origin or credentials.
   */
  inputEvidenceReader(viewer?: AccessContext): RuntimeInputEvidenceReader {
    return runtimeHttpInputEvidenceReader(
      async (path, runtimePrincipalId) => {
        if (!this.usesTrustedGateway)
          return this.request(
            path,
            "GET",
            undefined,
            localAccess,
            undefined,
            "json",
            true,
          );
        if (!this.isTeamWorkspace) {
          let access: AccessContext | undefined =
            viewer ??
            (runtimePrincipalId
              ? this.runtimePrincipalMatches(
                  localAccess.principalId,
                  runtimePrincipalId,
                )
                ? localAccess
                : undefined
              : (this.caller.getStore() ?? localAccess));
          if (!access && runtimePrincipalId?.startsWith("morphz:collab:")) {
            const collab =
              await this.collaboratorResolver?.byRuntimePrincipal(
                runtimePrincipalId,
              );
            if (collab) {
              this.cachedCollaboratorNames.set(collab.principalId, collab.name);
              access = {
                principalId: collab.principalId,
                actantId: collab.actantId,
              };
            }
          }
          if (!access && runtimePrincipalId?.startsWith("morphz:shared:")) {
            const member =
              await this.sharedMemberResolver?.byRuntimePrincipal(
                runtimePrincipalId,
              );
            if (member && member.status === "active") {
              this.cachedSharedMemberNames.set(
                member.memberPrincipalId,
                member.displayName,
              );
              access = {
                principalId: member.memberPrincipalId,
                actantId: member.memberPrincipalId,
              };
            }
          }
          if (!access)
            throw new DomainError(
              "forbidden",
              "原始 Runtime 发起身份不可用或已撤销。",
            );
          return this.request(
            path,
            "GET",
            undefined,
            access,
            undefined,
            "json",
            true,
          );
        }
        // Only a signed Runtime invocation supplies this identity. Map it back
        // to a current Host Human, never elevate a gateway to the operator plane
        // or reclaim Session membership as a side effect of reading evidence.
        if (runtimePrincipalId?.startsWith("morphz:collab:") && !viewer) {
          const collab =
            await this.collaboratorResolver?.byRuntimePrincipal(
              runtimePrincipalId,
            );
          if (!collab)
            throw new DomainError(
              "forbidden",
              "原始 Runtime 发起身份不可用或已撤销。",
            );
          this.cachedCollaboratorNames.set(collab.principalId, collab.name);
          return this.request(
            path,
            "GET",
            undefined,
            { principalId: collab.principalId, actantId: collab.actantId },
            undefined,
            "json",
            true,
          );
        }
        const access =
          viewer ??
          (runtimePrincipalId
            ? this.identity!.currentHumanAccesses().find(
                (candidate) =>
                  this.principalId(candidate.principalId) ===
                  runtimePrincipalId,
              )
            : this.caller.getStore());
        if (
          !access ||
          (!access.principalId.startsWith("collab_") &&
            !(await this.identity!.allowsShared(access)))
        )
          throw new DomainError(
            "forbidden",
            "原始 Runtime 发起身份不可用或已撤销。",
          );
        return this.request(
          path,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        );
      },
      { sessionScoped: this.usesTrustedGateway },
    );
  }
  /** The Platform link is authorized before this reader is called. Runtime
   * still checks the actual Session principal on every status read. */
  taskRunStatusReader(): RuntimeTaskRunStatusReader {
    return new RuntimeTaskRunStatusReader((path, access) =>
      this.request(path, "GET", undefined, access, undefined),
    );
  }
  /** A project retirement may inspect only durable, attributed deliveries.
   * Legacy active work has no trustworthy Platform project provenance and
   * therefore blocks retirement rather than being guessed into a project. */
  async assertProjectInputsSettled(projectId: string): Promise<void> {
    const deliveries = [...this.state.deliveries];
    if (
      deliveries.some(
        (delivery) =>
          !delivery.platformSource &&
          ["queued", "sending", "running"].includes(delivery.state),
      )
    )
      throw new DomainError(
        "conflict",
        "仍有来源未确认的旧输入，不能归档或删除项目。",
      );
    const selected = deliveries.filter(
      (delivery) => delivery.platformSource?.projectId === projectId,
    );
    if (
      selected.some((delivery) =>
        ["queued", "sending", "running"].includes(delivery.state),
      )
    )
      throw new DomainError("conflict", "项目仍有正在处理的消息。");
    for (let offset = 0; offset < selected.length; offset += 16) {
      await Promise.all(
        selected.slice(offset, offset + 16).map(async (delivery) => {
          if (!delivery.rootId) {
            if (
              delivery.acceptedEventId ||
              delivery.runtimePostAttempted !== false
            )
              throw new DomainError(
                "conflict",
                "消息发送结果尚未确认，不能归档或删除项目。",
              );
            return;
          }
          const source = delivery.platformSource!;
          const path = `/api/sessions/${encodeURIComponent(delivery.sessionId)}/turns/${encodeURIComponent(delivery.rootId)}/thread`;
          let raw: unknown;
          try {
            raw = await this.request(
              path,
              "GET",
              undefined,
              source.author,
              undefined,
            );
          } catch {
            throw new DomainError(
              "conflict",
              "暂时无法确认项目消息的 Runtime 状态。",
            );
          }
          const thread = z
            .object({
              session_id: z.literal(delivery.sessionId),
              root_turn_id: z.literal(delivery.rootId),
              lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
            })
            .safeParse(raw);
          if (!thread.success || thread.data.lifecycle === "open")
            throw new DomainError(
              "conflict",
              "项目消息仍在执行或 Runtime 状态不明确。",
            );
        }),
      );
    }
  }
  /** Deliver one already-committed Platform admission. Runtime owns the
   * Schedule and its Thread; the POST is safe to repeat after an uncertain
   * acknowledgement because the immutable request carries one stable ID. */
  async deliverTaskRun(
    rawAdmission: TaskRunAdmission,
    access: AccessContext,
  ): Promise<TaskRunRuntimeReceipt> {
    const admission = taskRunAdmissionSchema.parse(rawAdmission);
    if (
      access.principalId !== admission.principalId ||
      access.actantId !== admission.humanActantId
    )
      throw new DomainError("forbidden", "事项执行的发起身份不一致。");
    const base = `/api/sessions/${encodeURIComponent(admission.sessionId)}`;
    const session = sessionSchema.parse(
      await this.request(
        base,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
      ),
    );
    if (
      session.id !== admission.sessionId ||
      session.context_id !==
        this.sessionContextId(admission.sessionId, admission.projectId)
    )
      throw new DomainError(
        "conflict",
        "事项执行的 Runtime 会话与原项目不一致。",
      );
    // The trusted Host has already rechecked the persisted Human and Platform
    // project. The gateway must bind that same Human to this Session before
    // Runtime can attribute the scheduled root to them.
    if (this.usesTrustedGateway)
      await this.request(
        `${base}/principal`,
        "POST",
        undefined,
        access,
        undefined,
      );
    const schedule = z
      .object({
        id: z.string(),
        thread_id: z.string(),
        source_turn_id: z.string(),
        revision: z.number().int().positive(),
        status: z.enum([
          "queued",
          "paused",
          "dispatched",
          "completed",
          "cancelled",
        ]),
        not_before: z.string().nullable(),
        interval_seconds: z.number().int().positive().nullable(),
      })
      .parse(
        await this.request(
          `${base}/schedules`,
          "POST",
          admission.request,
          access,
          undefined,
        ),
      );
    if (
      schedule.id !== admission.request.id ||
      schedule.source_turn_id !== `client-schedule-${admission.request.id}`
    )
      throw new DomainError("conflict", "Runtime 返回了另一项执行安排。");
    const thread = z
      .object({
        thread_id: z.string(),
        session_id: z.string(),
        root_turn_id: z.string(),
        lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
      })
      .parse(
        await this.request(
          `${base}/turns/${encodeURIComponent(schedule.source_turn_id)}/thread`,
          "GET",
          undefined,
          access,
          undefined,
        ),
      );
    return taskRunRuntimeReceiptSchema.parse({
      schedule: {
        id: schedule.id,
        thread_id: schedule.thread_id,
        revision: schedule.revision,
        status: schedule.status,
        not_before: schedule.not_before,
        interval_seconds: schedule.interval_seconds,
      },
      thread,
    });
  }

  async deliverTaskFeedbackWakeup(
    rawAdmission: TaskRunAdmission,
    access: AccessContext,
  ) {
    return this.deliverTaskRun(rawAdmission, access);
  }
  async deliverCollaboratorWakeup(
    rawWakeup: CollaboratorWakeupAdmission,
    access: AccessContext,
  ): Promise<void> {
    const wakeup = collaboratorWakeupAdmissionSchema.parse(rawWakeup);
    if (
      access.principalId !== wakeup.principalId ||
      access.actantId !== wakeup.humanActantId
    )
      throw new DomainError("forbidden", "协作者异步唤醒的发起身份不一致。");
    const base = `/api/sessions/${encodeURIComponent(wakeup.sessionId)}`;
    const session = sessionSchema.parse(
      await this.request(
        base,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
      ),
    );
    if (
      session.id !== wakeup.sessionId ||
      session.context_id !== wakeup.contextId
    )
      throw new DomainError(
        "conflict",
        "协作者异步唤醒的 Runtime 会话与原上下文不一致。",
      );
    if (this.usesTrustedGateway)
      await this.request(
        `${base}/principal`,
        "POST",
        undefined,
        access,
        undefined,
      );
    const schedule = z
      .object({
        id: z.string(),
        thread_id: z.string(),
        source_turn_id: z.string(),
        revision: z.number().int().positive(),
        status: z.enum([
          "queued",
          "paused",
          "dispatched",
          "completed",
          "cancelled",
        ]),
        not_before: z.string().nullable(),
        interval_seconds: z.number().int().positive().nullable(),
      })
      .parse(
        await this.request(
          `${base}/schedules`,
          "POST",
          wakeup.request,
          access,
          undefined,
        ),
      );
    if (
      schedule.id !== wakeup.request.id ||
      schedule.source_turn_id !== `client-schedule-${wakeup.request.id}`
    )
      throw new DomainError("conflict", "Runtime 返回了另一项协作者唤醒安排。");
  }
  /** Resolve the actual Runtime route; the Platform observation is never a
   * substitute for current Schedule / Thread control and generation. */
  async inspectTaskSourceDestination(
    admission: TaskRunAdmission,
    ref: TaskRunLink["runtime"],
    access: AccessContext,
  ): Promise<TaskSourceDestination | null> {
    const current = await this.taskRunStatusReader().inspect(ref, access);
    if (
      !["dispatched", "completed"].includes(current.schedule.status) ||
      (current.schedule.notBefore !== null &&
        Date.parse(current.schedule.notBefore) > Date.now())
    )
      return null;
    const session = sessionSchema.parse(
      await this.request(
        `/api/sessions/${encodeURIComponent(admission.sessionId)}`,
        "GET",
        undefined,
        access,
        undefined,
      ),
    );
    if (
      session.context_id !==
      this.sessionContextId(admission.sessionId, admission.projectId)
    )
      throw new DomainError("conflict", "来源关注的 Session 已不属于原项目。");
    const detail = z
      .object({
        snapshot: z.object({
          thread: z.object({
            id: z.literal(ref.threadId),
            session_id: z.literal(admission.sessionId),
            context_id: z.literal(session.context_id),
            root_turn_id: z.literal(`client-schedule-${admission.request.id}`),
            initiating_principal_id: z.string().min(1),
            target_id: z.string().min(1).nullable(),
            generation: z.number().int().positive().safe(),
            lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
            control_state: z.string(),
          }),
        }),
      })
      .parse(
        await this.request(
          `/api/admin/contexts/${encodeURIComponent(session.context_id)}/threads/${encodeURIComponent(ref.threadId)}`,
          "GET",
          undefined,
          access,
          undefined,
        ),
      );
    const thread = detail.snapshot.thread;
    if (
      this.usesTrustedGateway &&
      thread.initiating_principal_id !== this.principalId(admission.principalId)
    )
      throw new DomainError("forbidden", "来源执行的实际发起身份不一致。");
    if (thread.lifecycle === "cancelled" || thread.control_state !== "active")
      return null;
    return thread.lifecycle === "open"
      ? {
          kind: "thread",
          threadId: ref.threadId,
          generation: thread.generation,
          principalId: thread.initiating_principal_id,
        }
      : {
          kind: "follow-up",
          principalId: thread.initiating_principal_id,
          targetId: thread.target_id,
        };
  }

  /** Exact lookup precedes retries and cancellation. A connector observation
   * is typed data, not an input manufactured on behalf of a Human. */
  async reconcileTaskSourceEvent(
    event: TaskSourceEvent,
    access: AccessContext,
  ): Promise<TaskSourceReceipt | null> {
    let raw: unknown;
    try {
      raw = await this.request(
        `/api/sessions/${encodeURIComponent(event.admission.sessionId)}/messages/by-client-id/${encodeURIComponent(event.eventId)}`,
        "GET",
        undefined,
        access,
        undefined,
      );
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
    const root = z
      .object({
        event: z.object({
          id: z.string(),
          actor: z.literal("Session-Client"),
          type: z.literal("session_message"),
          topic: z.enum(["chat/user_message", "chat/steering"]),
          payload: z.record(z.string(), z.unknown()),
        }),
      })
      .parse(raw).event;
    const payload = root.payload;
    const accepted = z
      .object({ request: z.unknown() })
      .parse(payload.session_io);
    if (
      payload.session_id !== event.admission.sessionId ||
      payload.client_message_id !== event.eventId ||
      payload.principal_id !== event.destination.principalId ||
      (this.usesTrustedGateway &&
        payload.principal_id !==
          this.principalId(event.admission.principalId)) ||
      !matchesTaskSourceRequest(event, accepted.request)
    )
      throw new DomainError(
        "forbidden",
        "Runtime 来源事件与原冻结请求不一致。",
      );
    const rootId =
      typeof payload.root_turn_id === "string" ? payload.root_turn_id : root.id;
    if (event.destination.kind === "thread") {
      if (
        root.topic !== "chat/steering" ||
        payload.thread_id !== event.destination.threadId ||
        payload.thread_generation !== event.destination.generation ||
        rootId !== `client-schedule-${event.admission.request.id}`
      )
        throw new DomainError("conflict", "来源事件被投递到另一执行。");
      return { eventId: root.id, rootId, threadId: event.destination.threadId };
    }
    if (root.topic !== "chat/user_message" || rootId !== root.id)
      throw new DomainError("conflict", "来源接续没有自己的确切执行根。");
    let threadId: string | null = null;
    try {
      threadId = z
        .object({
          thread_id: z.string(),
          session_id: z.literal(event.admission.sessionId),
          root_turn_id: z.literal(rootId),
        })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(event.admission.sessionId)}/turns/${encodeURIComponent(rootId)}/thread`,
            "GET",
            undefined,
            access,
            undefined,
          ),
        ).thread_id;
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404))
        throw error;
    }
    return { eventId: root.id, rootId, threadId };
  }

  async deliverTaskSource(
    event: TaskSourceEvent,
    admission: TaskRunAdmission,
    access: AccessContext,
  ): Promise<TaskSourceReceipt> {
    if (
      JSON.stringify(event.admission) !== JSON.stringify(admission) ||
      access.principalId !== admission.principalId ||
      access.actantId !== admission.humanActantId
    )
      throw new DomainError("forbidden", "来源投递与原事项准入身份不一致。");
    const earlier = await this.reconcileTaskSourceEvent(event, access);
    if (earlier) return earlier;
    try {
      z.object({ accepted: z.literal(true), event_id: z.string() }).parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(admission.sessionId)}/io/messages`,
          "POST",
          event.request,
          access,
          undefined,
        ),
      );
    } catch (error) {
      if (
        error instanceof UpstreamError &&
        [400, 401, 403, 404, 409, 422].includes(error.status)
      ) {
        const accepted = await this.reconcileTaskSourceEvent(event, access);
        if (accepted) return accepted;
        throw new TaskSourceRejectedError(error);
      }
      throw error;
    }
    const confirmed = await this.reconcileTaskSourceEvent(event, access);
    if (!confirmed)
      throw new DomainError(
        "conflict",
        "Runtime 尚未确认来源事件，请按原标识重试。",
      );
    return confirmed;
  }

  async stopTaskSource(
    event: TaskSourceEvent,
    access: AccessContext,
  ): Promise<TaskSourceReceipt | null> {
    const accepted = await this.reconcileTaskSourceEvent(event, access);
    if (!accepted || event.destination.kind === "thread") return accepted;
    const path = `/api/sessions/${encodeURIComponent(event.admission.sessionId)}/turns/${encodeURIComponent(accepted.rootId)}/thread`;
    const schema = z.object({
      thread_id: z.string(),
      session_id: z.literal(event.admission.sessionId),
      root_turn_id: z.literal(accepted.rootId),
      revision: z.number().int().positive(),
      lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
    });
    let thread = schema.parse(
      await this.request(path, "GET", undefined, access, undefined),
    );
    if (thread.lifecycle === "open") {
      const session = sessionSchema.parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(event.admission.sessionId)}`,
          "GET",
          undefined,
          access,
          undefined,
        ),
      );
      await this.request(
        `/api/admin/contexts/${encodeURIComponent(session.context_id)}/threads/${encodeURIComponent(thread.thread_id)}`,
        "POST",
        {
          action: "cancel",
          expected_revision: thread.revision,
          reason: "用户停止原事项及来源接续",
        },
        access,
        undefined,
      );
      thread = schema.parse(
        await this.request(path, "GET", undefined, access, undefined),
      );
    }
    if (thread.lifecycle === "open")
      throw new DomainError("conflict", "Runtime 尚未确认来源接续停止。");
    return accepted;
  }

  /** Retry-safe stop of the exact Platform-admitted Thread and any future
   * Schedule wake. A partial Runtime acknowledgement is resolved by reading
   * both objects again before confirming Platform's durable intent. */
  async stopPlatformTaskRun(
    pending: PendingTaskRunStop,
    rawAdmission: TaskRunAdmission,
    access: AccessContext,
  ): Promise<TaskRunStopObservation> {
    const admission = taskRunAdmissionSchema.parse(rawAdmission);
    if (
      pending.taskId !== admission.taskId ||
      pending.runNumber !== admission.runNumber ||
      pending.runtime.sessionId !== admission.sessionId ||
      pending.runtime.scheduleId !== admission.request.id ||
      access.principalId !== admission.principalId ||
      access.actantId !== admission.humanActantId
    )
      throw new DomainError("conflict", "停止请求与原执行授权不一致。");
    const base = `/api/sessions/${encodeURIComponent(admission.sessionId)}`;
    const session = sessionSchema.parse(
      await this.request(
        base,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
      ),
    );
    if (
      session.id !== admission.sessionId ||
      session.context_id !==
        this.sessionContextId(admission.sessionId, admission.projectId)
    )
      throw new DomainError("conflict", "执行会话已不属于原项目。");
    let status = await this.taskRunStatusReader().inspect(
      pending.runtime,
      access,
    );
    if (status.thread.lifecycle === "open") {
      await this.request(
        `/api/admin/contexts/${encodeURIComponent(session.context_id)}/threads/${encodeURIComponent(pending.runtime.threadId)}`,
        "POST",
        {
          action: "cancel",
          expected_revision: status.thread.revision,
          reason: "用户停止 Morphz 事项执行",
        },
        access,
        undefined,
      );
      status = await this.taskRunStatusReader().inspect(
        pending.runtime,
        access,
      );
    }
    if (["queued", "paused"].includes(status.schedule.status)) {
      await this.request(
        `${base}/schedules/${encodeURIComponent(pending.runtime.scheduleId)}`,
        "POST",
        { action: "cancel", expected_revision: status.schedule.revision },
        access,
        undefined,
      );
      status = await this.taskRunStatusReader().inspect(
        pending.runtime,
        access,
      );
    }
    if (
      status.thread.lifecycle === "open" ||
      ["queued", "paused"].includes(status.schedule.status)
    )
      throw new DomainError("conflict", "Runtime 尚未确认执行停止。");
    if (
      status.schedule.status === "dispatched" &&
      status.schedule.intervalSeconds !== null
    )
      throw new DomainError(
        "conflict",
        "周期安排仍可能再次触发，不能确认已停止。",
      );
    return status;
  }
  async controlPlatformTaskRunSchedule(
    pending: PendingTaskRunScheduleControl,
    rawAdmission: TaskRunAdmission,
    access: AccessContext,
  ): Promise<{ observation: TaskRunStopObservation; error: string }> {
    const admission = taskRunAdmissionSchema.parse(rawAdmission);
    if (
      pending.taskId !== admission.taskId ||
      pending.runNumber !== admission.runNumber ||
      pending.runtime.sessionId !== admission.sessionId ||
      pending.runtime.scheduleId !== admission.request.id ||
      access.principalId !== admission.principalId ||
      access.actantId !== admission.humanActantId
    )
      throw new DomainError("conflict", "执行控制与原执行授权不一致。");
    const base = `/api/sessions/${encodeURIComponent(admission.sessionId)}`;
    const session = sessionSchema.parse(
      await this.request(
        base,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
      ),
    );
    if (
      session.id !== admission.sessionId ||
      session.context_id !==
        this.sessionContextId(admission.sessionId, admission.projectId)
    )
      throw new DomainError("conflict", "执行会话已不属于原项目。");
    let observation = await this.taskRunStatusReader().inspect(
      pending.runtime,
      access,
    );
    const desired = pending.action === "pause" ? "paused" : "queued";
    // A one-shot Schedule can have ended while its explicitly requested
    // source watch remains active. Only the watch bridge is controlled here;
    // a completed Thread is never reported as Runtime-paused or resumed.
    if (
      admission.watchSourceIds.length &&
      observation.schedule.intervalSeconds === null &&
      ["dispatched", "completed"].includes(observation.schedule.status)
    )
      return { observation, error: "" };
    if (observation.schedule.status === desired)
      return { observation, error: "" };
    const allowed = pending.action === "pause" ? "queued" : "paused";
    if (observation.schedule.status !== allowed)
      return {
        observation,
        error: "安排已经派发或结束，无法再暂停／恢复；请查看实际执行状态。",
      };
    await this.request(
      `${base}/schedules/${encodeURIComponent(pending.runtime.scheduleId)}`,
      "POST",
      {
        action: pending.action,
        expected_revision: observation.schedule.revision,
      },
      access,
      undefined,
    );
    observation = await this.taskRunStatusReader().inspect(
      pending.runtime,
      access,
    );
    if (observation.schedule.status !== desired)
      throw new DomainError("conflict", "Runtime 尚未确认安排控制。");
    return { observation, error: "" };
  }
  /** Build the existing execution viewer against a Platform-authorized run,
   * not against the removed workspace artifact/session binding. */
  async platformTaskExecutionControls(
    projectId: string,
    ref: TaskRunLink["runtime"],
    access: AccessContext,
    sourceForExecution?: (
      eventId: string,
    ) => Promise<Awaited<ReturnType<TaskSourceEvidenceReader>> | null>,
    sourceEventsForExecution?: (afterEventId?: string) => Promise<
      Array<{
        event: TaskSourceEvent;
        receipt: TaskSourceReceipt | null;
        discarded: boolean;
      }>
    >,
  ): Promise<ExecutionControls> {
    const session = sessionSchema.parse(
      await this.request(
        `/api/sessions/${encodeURIComponent(ref.sessionId)}`,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
      ),
    );
    if (
      session.id !== ref.sessionId ||
      session.context_id !== this.sessionContextId(ref.sessionId, projectId)
    )
      throw new DomainError("conflict", "执行会话与事项项目不一致。");
    const additionalRoot = sourceForExecution
      ? async (rootId: string, threadId: string) => {
          const reader = this.inputEvidenceReader(access);
          const thread = z
            .object({
              snapshot: z.object({
                thread: z.object({
                  id: z.string(),
                  session_id: z.string(),
                  context_id: z.string(),
                  root_turn_id: z.string(),
                  initiating_principal_id: z.string().nullable(),
                  agent_id: z.string(),
                }),
              }),
            })
            .parse(
              await reader.readThread(
                ref.sessionId,
                threadId,
                undefined,
                this.principalId(access.principalId),
              ),
            ).snapshot.thread;
          if (
            thread.id !== threadId ||
            thread.session_id !== ref.sessionId ||
            thread.context_id !== session.context_id ||
            thread.root_turn_id !== rootId ||
            !thread.initiating_principal_id
          )
            return false;
          try {
            const evidence = await resolveRuntimeInvocationEvidence(
              {
                session_id: ref.sessionId,
                context_id: session.context_id,
                thread_id: threadId,
                principal_id: thread.initiating_principal_id,
                agent_id: thread.agent_id,
                job_id: "execution-inspector",
                tool_call_id: "execution-inspector",
                target_id: "execution-inspector",
              },
              reader,
              undefined,
              async (sourceSession, sourceId) => {
                const source =
                  sourceSession === ref.sessionId
                    ? await sourceForExecution(sourceId)
                    : null;
                if (!source)
                  throw new Error("Runtime 执行未绑定到可验证的原始应用输入。");
                return source;
              },
            );
            return (
              evidence.kind === "task-run" &&
              evidence.scheduleId === ref.scheduleId &&
              evidence.admission.projectId === projectId
            );
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "Runtime 执行未绑定到可验证的原始应用输入。"
            )
              return false;
            throw error;
          }
        }
      : undefined;
    const threadIds = sourceEventsForExecution
      ? async () => {
          const ids = new Set([ref.threadId]);
          let afterEventId: string | undefined;
          for (;;) {
            const page = await sourceEventsForExecution(afterEventId);
            for (let offset = 0; offset < page.length; offset += 4) {
              const receipts = await Promise.all(
                page
                  .slice(offset, offset + 4)
                  .map(async (item) =>
                    item.discarded ||
                    item.event.destination.kind !== "follow-up"
                      ? null
                      : item.receipt?.threadId
                        ? item.receipt
                        : await this.reconcileTaskSourceEvent(
                            item.event,
                            access,
                          ),
                  ),
              );
              for (const receipt of receipts)
                if (receipt?.threadId) ids.add(receipt.threadId);
            }
            if (page.length < 100) break;
            afterEventId = page.at(-1)!.event.eventId;
          }
          return [...ids];
        }
      : undefined;
    return new ExecutionControls(
      (path, method, body) => this.request(path, method, body, access),
      () => ({
        sessionId: ref.sessionId,
        contextId: session.context_id,
        principalId: this.usesTrustedGateway
          ? this.principalId(access.principalId)
          : (this.state.sessions[ref.sessionId]?.runtimePrincipalId ??
            access.principalId),
        rootId: `client-schedule-${ref.scheduleId}`,
        threadId: ref.threadId,
        additionalRoot,
        threadIds,
      }),
    );
  }
  async platformTaskRunTrace(
    projectId: string,
    ref: TaskRunLink["runtime"],
    access: AccessContext,
    options: {
      beforeSequence?: number;
      limit?: number;
      fallbackIntent?: string;
      runRefs?: readonly TaskRunLink["runtime"][];
    } = {},
  ): Promise<{
    title: string | null;
    steps: TaskRunTraceStep[];
    nextBeforeSequence: number | null;
    truncated: boolean;
    lifecycles: Record<string, "open" | "completed" | "failed" | "cancelled">;
  }> {
    const contextId = this.contextId(projectId);
    const session = sessionSchema.parse(
      await this.request(
        `/api/sessions/${encodeURIComponent(ref.sessionId)}`,
        "GET",
        undefined,
        { principalId: "morphz-service", actantId: "morphz-agent" },
        undefined,
        "json",
        true,
      ),
    );
    if (session.id !== ref.sessionId || session.context_id !== contextId)
      throw new DomainError("conflict", "执行会话与事项项目不一致。");
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
    const query = new URLSearchParams({
      root_turn_id: `client-schedule-${ref.scheduleId}`,
      limit: String(limit),
    });
    if (options.beforeSequence !== undefined) {
      query.set("before_sequence", String(options.beforeSequence));
    }

    const sameSessionThreadIds: string[] = [];
    const seenThreadIds = new Set<string>();
    for (const candidate of [ref, ...(options.runRefs ?? [])]) {
      if (candidate.sessionId !== ref.sessionId) continue;
      if (seenThreadIds.has(candidate.threadId)) continue;
      seenThreadIds.add(candidate.threadId);
      sameSessionThreadIds.push(candidate.threadId);
      if (sameSessionThreadIds.length >= 20) break;
    }

    const readLifecycles = async (): Promise<
      Record<string, "open" | "completed" | "failed" | "cancelled">
    > => {
      const lifecycles: Record<
        string,
        "open" | "completed" | "failed" | "cancelled"
      > = {};
      if (!sameSessionThreadIds.length) return lifecycles;
      try {
        const records = await readExecutionRecords(
          (path) =>
            this.request(path, "GET", undefined, access, undefined, "json", true),
          {
            sessionId: ref.sessionId,
            contextId,
            threadIds: sameSessionThreadIds,
            metadataOnly: true,
          },
        );
        for (const thread of records.threads) {
          if (
            thread.lifecycle === "open" ||
            thread.lifecycle === "completed" ||
            thread.lifecycle === "failed" ||
            thread.lifecycle === "cancelled"
          ) {
            lifecycles[thread.id] = thread.lifecycle;
          }
        }
        return lifecycles;
      } catch {
        // If one historical thread is missing (404), fall back to inspecting
        // the selected run and the latest run (at most 2 bounded point reads).
        const candidates: TaskRunLink["runtime"][] = [ref];
        const latestRef = options.runRefs?.[0];
        if (latestRef && latestRef.threadId !== ref.threadId) {
          candidates.push(latestRef);
        }
        const statusReader = this.taskRunStatusReader();
        await Promise.all(
          candidates.map(async (candidate) => {
            try {
              const observed = await statusReader.inspect(candidate, access);
              lifecycles[candidate.threadId] = observed.thread.lifecycle;
            } catch {
              // Preserve the timeline view even if point lifecycle lookup fails.
            }
          }),
        );
        return lifecycles;
      }
    };

    const readEvents = async (): Promise<unknown | null> => {
      try {
        return await this.request(
          `/api/sessions/${encodeURIComponent(ref.sessionId)}/events?${query}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        );
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404) {
          return null;
        }
        throw error;
      }
    };

    const [raw, lifecycles] = await Promise.all([readEvents(), readLifecycles()]);
    if (raw === null) {
      const projected = projectTaskRunTraceEvents(
        [],
        options.beforeSequence === undefined ? options.fallbackIntent : undefined,
      );
      return {
        title: projected.title,
        steps: projected.steps,
        nextBeforeSequence: null,
        truncated: false,
        lifecycles,
      };
    }
    const page = z
      .object({
        events: z.array(eventSchema),
        next_before_sequence: z.number().int().nullable().optional(),
      })
      .parse(raw);
    const projected = projectTaskRunTraceEvents(
      page.events,
      options.beforeSequence === undefined ? options.fallbackIntent : undefined,
    );
    const nextBeforeSequence =
      typeof page.next_before_sequence === "number"
        ? page.next_before_sequence
        : null;
    return {
      title: projected.title,
      steps: projected.steps,
      nextBeforeSequence,
      truncated: nextBeforeSequence !== null,
      lifecycles,
    };
  }
  private projectContextModes = new Map<string, "shared" | "isolated">();
  private codeCheckpoints?: CodeCheckpointStore;
  private workspaceCodeService?: WorkspaceCodeService;
  private pendingPreSnapshots = new Map<
    string,
    Array<{
      checkpointId: string;
      grantId: string;
      grantRoot: string;
      isGitRepo: boolean;
      preRef: string | null;
      preTreeOid: string | null;
      createdAt: string;
    }>
  >();

  attachCodeCheckpoints(
    codeCheckpoints: CodeCheckpointStore,
    workspaceCodeService: WorkspaceCodeService,
  ) {
    this.codeCheckpoints = codeCheckpoints;
    this.workspaceCodeService = workspaceCodeService;
  }

  private sessionContextId(
    sessionId: string | undefined,
    projectId: string,
    forceIsolated = false,
  ) {
    if (sessionId) {
      const explicit = this.state.sessions[sessionId]?.contextId;
      if (explicit) return explicit;
    }
    return this.contextId(projectId, forceIsolated);
  }
  setProjectContextMode(
    projectId: string,
    contextMode: "shared" | "isolated",
  ) {
    if (contextMode === "isolated")
      this.projectContextModes.set(projectId, "isolated");
    else this.projectContextModes.delete(projectId);
  }
  syncProjectContextModes(
    entries: ReadonlyArray<readonly [string, "shared" | "isolated"]>,
  ) {
    for (const [projectId, mode] of entries)
      this.setProjectContextMode(projectId, mode);
  }
  private contextId(projectId: string, forceIsolated = false) {
    const hash = createHash("sha256")
      .update(projectId)
      .digest("hex")
      .slice(0, 24);
    if (this.teamIdentity)
      return `mw-context-${this.config.namespace}-${hash}`;
    if (forceIsolated || this.projectContextModes.get(projectId) === "isolated")
      return `morphz-context-${this.config.namespace}-${hash}`;
    return `mw-context-${this.config.namespace}`;
  }
  readonly modelSettings = new RuntimeModelSettings(
    () => this.config,
    (...args) => this.fetchRuntime(...args),
    () =>
      !this.isTeamWorkspace &&
      (Boolean(this.host.allowCloudOwnerModelSettings) ||
        Boolean(this.config.operatorToken)),
    (model) => this.syncObservedModel(model),
  );
  readonly keychain = new RuntimeKeychainService(
    () => this.config,
    (...args) => this.fetchRuntime(...args),
    () =>
      !this.isTeamWorkspace &&
      (Boolean(this.host.allowCloudOwnerModelSettings) ||
        Boolean(this.config.operatorToken)),
  );
  private syncObservedModel(model?: string | null) {
    const next = model?.trim();
    if (!next || next === this.state.model) return;
    this.state.model = next;
    this.save();
  }
  readonly profiles = new RuntimeProfileClient(
    () => this.config,
    (...args) => this.fetchRuntime(...args),
    () => this.publishWorkspaceChange(),
    () => this.isTeamWorkspace,
  );
  private state: z.infer<typeof storedSchema>;
  private dirtyDeliveries = new Map<string, StoredDelivery>();
  private deliveriesVersion = 0;
  private cachedDeliveriesVersion = -1;
  private cachedDeliveriesHash = "";
  private deliveriesByInputId = new Map<
    string,
    { delivery: StoredDelivery; index: number }
  >();
  private deliveriesIndexedArray: StoredDelivery[] | null = null;
  private deliveriesIndexedLength = 0;
  private inputAdmissionListeners = new Map<string, Set<() => void>>();
  private channelSessionWatchers = new Map<
    string,
    Set<(reconnectGap?: boolean) => Promise<void>>
  >();
  // Ephemeral: approvals must be refreshed after restart, never restored as live.
  private attention: ExecutionAttention = { available: false, approvals: [] };
  private attentionReconcileVersion = 0;
  private attentionApprovalReadSeq = 0;
  private attentionReconciliationEvictedVersion = 0;
  private attentionSoftPruneDeferred = false;
  private attentionReconciliations = new Map<
    string,
    {
      endpointKey: string;
      version: number;
      startedSeq: number;
      approval: ExecutionSnapshot["approvals"][number] | null;
    }
  >();
  private activeAttentionRefreshes = new Map<
    symbol,
    { startedVersion: number; endpointKey: string }
  >();
  private attentionApprovalReadsInFlight = new Map<
    string,
    Set<{
      seq: number;
      endpointKey: string;
      resolvedEvicted: boolean;
      invalidated: boolean;
    }>
  >();
  private attentionListObservedSeq = new Map<
    string,
    { endpointKey: string; startedSeq: number }
  >();
  private attentionNextCursor: string | null = null;
  private attentionPageScope = "";
  private attentionRefresh: Promise<void> | null = null;
  private attentionHeadRequested = false;
  private attentionPageRequested = false;
  // Disposable provenance only. Runtime roots remain authoritative; current
  // Platform grants are checked when exposing a view, never cached here.
  private activitySources = new Map<string, PlatformInputSource>();
  // Disposable read evidence only, never execution authority or persisted work.
  // Keys bind the Runtime, actor, Context and exact registered Session domain.
  private activitySnapshotCache = new Map<
    string,
    {
      active?: unknown;
      history?: unknown;
      historyExpanded?: boolean;
      historyLastPageFull?: boolean;
      historyFrontier?: {
        has_more_threads: boolean;
        next_history_cursor: string | null;
      };
      historyObjectivesExpanded?: boolean;
      historyObjectivesFrontier?: {
        has_more_objectives?: boolean;
        next_objective_cursor: string | null;
      };
    }
  >();
  private activityHistoryDirty = new Map<string, number>();
  private activityHistoryVersion = 0;
  private activityPublishedScopes = new Map<
    string,
    { key: string; complete: boolean; schedulesAvailable: boolean }
  >();
  private activityHintSessions = new Set<string>();
  private attentionHintPending = true;
  private delegatedHistoryCache = new Map<string, unknown>();
  private lastReadFailure?: ConnectionReadFailure;
  private activityRootRoutes = new Map<
    string,
    {
      checkedAt: number;
      route: {
        inputId: string;
        source: PlatformInputSource;
        rootId: string;
      } | null;
    }
  >();
  private busy = false;
  private workspaceChangeListeners = new Set<() => void>();
  private runtimeStatusListeners = new Set<() => void>();
  private runtimeStatusWitness?: {
    connection: string;
    activity: z.infer<typeof storedSchema>["activity"];
    attention: ExecutionAttention;
  };
  private workspaceChangeFingerprint = "";
  private executionObserver?: SharedRuntimeChangeObserver;
  private terminalChangeListeners = new Set<
    (hint?: RuntimeChangeHint) => void
  >();
  private executionObserverSessions = "";
  private executionChangeVersions = new Map<string, number>();
  private started = false;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private wakeBurstStartedAt = 0;
  private pendingExecutionChangePublish = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private failedSessionReads = new Set<string>();
  private retryAttempts = 0;
  private changedSessions = new Set<string>();
  private reconciliation?: Promise<void>;
  private reconcilePending = false;
  private reconcileSessions: Set<string> | null = new Set();
  // Finite startup work and committed-event wakeups, not a second polling
  // loop. Failed/unknown proofs leave the ledger intact and are not retried
  // until another actual Runtime change (or a fresh Host incarnation).
  private rootCancellationChecks = new Set<StoredDelivery>();
  /** Host-only wake-up for actual public Runtime projection changes. */
  observeWorkspaceChanges(listener: () => void): () => void {
    this.workspaceChangeListeners.add(listener);
    this.ensureExecutionObserver();
    return () => {
      this.workspaceChangeListeners.delete(listener);
      if (
        !this.workspaceChangeListeners.size &&
        !this.runtimeStatusListeners.size &&
        !this.started &&
        !this.terminalChangeListeners.size
      ) {
        this.executionObserver?.close();
        this.executionObserver = undefined;
        this.executionObserverSessions = "";
      }
    };
  }
  observeRuntimeStatusChanges(listener: () => void): () => void {
    this.runtimeStatusListeners.add(listener);
    this.ensureExecutionObserver();
    return () => {
      this.runtimeStatusListeners.delete(listener);
      if (!this.runtimeStatusListeners.size) this.runtimeStatusWitness = undefined;
      if (
        !this.runtimeStatusListeners.size &&
        !this.workspaceChangeListeners.size &&
        !this.started &&
        !this.terminalChangeListeners.size
      ) {
        this.executionObserver?.close();
        this.executionObserver = undefined;
        this.executionObserverSessions = "";
      }
    };
  }
  private ensureExecutionObserver() {
    if (!this.executionObserver && !this.stopped) {
      const access = this.usesTrustedGateway
        ? { principalId: "morphz-service", actantId: "morphz-agent" }
        : localAccess;
      this.executionObserver = new SharedRuntimeChangeObserver({
        url: this.config.url,
        sessions: () =>
          this.activeSessions().map((session) => ({
            id: session.id,
            contextId: this.sessionContextId(session.id, session.projectId),
          })),
        headers: () =>
          this.hasOwnerOperatorAdmin
            ? { Authorization: "Bearer " + this.config.operatorToken! }
            : {
                Authorization: "Bearer " + this.config.token,
                ...(this.usesTrustedGateway
                  ? { "X-Morphz-Principal": this.principalId(access.principalId) }
                  : {}),
              },
        changed: (sessionIds, topic, hint) => {
          if (topic === "runtime/terminal_changed" || topic === undefined) {
            for (const listener of this.terminalChangeListeners) listener(hint);
            if (topic === "runtime/terminal_changed") return;
          }
          const plan = runtimeHintReadPlan(topic);
          if (plan.history) this.activityHistoryVersion++;
          if (plan.attention) this.attentionHintPending = true;
          for (const sessionId of sessionIds) {
            void this.notifyChannelSessionWatchers(
              sessionId,
              topic === undefined,
            );
            this.executionChangeVersions.set(
              sessionId,
              (this.executionChangeVersions.get(sessionId) ?? 0) + 1,
            );
            this.changedSessions.add(sessionId);
            if (
              plan.activity &&
              (topic !== "runtime/observer_scope_added" ||
                this.activityPublishedScopes.has(
                  this.sessionContextId(
                    sessionId,
                    this.state.sessions[sessionId]?.projectId ?? "",
                  ),
                ) ||
                this.activeDeliveries().some(
                  (delivery) =>
                    delivery.sessionId === sessionId &&
                    ["queued", "sending", "running"].includes(delivery.state),
                ))
            )
              this.activityHintSessions.add(sessionId);
          }
          if (this.started) {
            this.pendingExecutionChangePublish = true;
            this.scheduleChangedSessions();
          } else {
            this.scheduleChangedSessions();
            this.publishWorkspaceChange(false);
          }
        },
      });
      this.executionObserverSessions = this.activeSessions()
        .map((session) => session.id)
        .sort()
        .join("\n");
    }
  }
  private scheduleChangedSessions() {
    if (!this.started || this.stopped) return;
    // Coalesce committed event bursts with a short trailing window so rapid
    // runtime transitions settle before waking clients.
    const now = Date.now();
    if (!this.wakeBurstStartedAt) this.wakeBurstStartedAt = now;
    const remainingCap = Math.max(0, 350 - (now - this.wakeBurstStartedAt));
    const delay = Math.min(120, remainingCap);
    if (this.wakeTimer) {
      if (remainingCap === 0) return;
      clearTimeout(this.wakeTimer);
    }
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wakeBurstStartedAt = 0;
      const changed = this.changedSessions;
      this.changedSessions = new Set();
      if (changed.size) void this.reconcile(changed);
    }, delay);
    this.wakeTimer.unref?.();
  }
  /** Ephemeral, authorization-scoped invalidation only. Neither a Runtime
   * cursor nor a token received over WebSocket is an execution-state receipt. */
  platformExecutionChangeVersion(
    access: AccessContext,
    projectIds: readonly string[],
  ): string {
    const readable = new Set(projectIds);
    const ownSharedSessions = new Set(
      this.activeDeliveries()
        .filter((delivery) => {
          const source = delivery.platformSource!;
          return (
            readable.has(source.projectId) &&
            source.author.principalId === access.principalId
          );
        })
        .map((delivery) => delivery.sessionId),
    );
    return createHash("sha256")
      .update(
        JSON.stringify(
          this.activeSessions()
            .filter((session) =>
              session.sharedDefault
                ? ownSharedSessions.has(session.id)
                : readable.has(session.projectId),
            )
            .map((session) => [
              session.id,
              this.executionChangeVersions.get(session.id) ?? 0,
              session.cursor,
            ])
            .sort(([left], [right]) =>
              String(left).localeCompare(String(right)),
            ),
        ),
      )
      .digest("hex");
  }
  private syncExecutionObserverSessions() {
    if (!this.executionObserver) return;
    const next = this.activeSessions()
      .map((session) => session.id)
      .sort()
      .join("\n");
    if (next === this.executionObserverSessions) return;
    this.executionObserverSessions = next;
    void this.executionObserver.sync();
  }
  private notifyWorkspaceChanges(deliveriesChanged = false) {
    if (this.runtimeStatusListeners.size) {
      const connection = JSON.stringify(this.platformStatus());
      const { activity } = this.state;
      const attention = this.attention;
      const witness = this.runtimeStatusWitness;
      if (deliveriesChanged || witness?.connection !== connection ||
        witness.activity !== activity || witness.attention !== attention) {
        this.runtimeStatusWitness = { connection, activity, attention };
        this.publishRuntimeStatusChange();
      }
    }
    if (!this.workspaceChangeListeners.size) return;
    if (this.cachedDeliveriesVersion !== this.deliveriesVersion) {
      this.cachedDeliveriesHash = createHash("sha256")
        .update(
          JSON.stringify(
            this.state.deliveries
              .filter((delivery) => delivery.platformSource)
              .map((delivery) => [
                delivery.inputId,
                delivery.state,
                delivery.rootId,
                delivery.acceptedEventId,
                delivery.error,
                delivery.cancelRequested,
                delivery.platformHeld,
                delivery.lastActivityAt,
              ]),
          ),
        )
        .digest("hex");
      this.cachedDeliveriesVersion = this.deliveriesVersion;
    }
    const next = createHash("sha256")
      .update(
        JSON.stringify(
          {
            status: this.platformStatus(),
            activity: this.state.activity,
            attention: this.attention,
            sessions: Object.values(this.state.sessions)
              .filter((session) => session.platform)
              .map((session) => [session.id, session.cursor]),
            deliveriesHash: this.cachedDeliveriesHash,
          },
          (key, value) => (key === "checkedAt" ? undefined : value),
        ),
      )
      .digest("hex");
    if (next === this.workspaceChangeFingerprint) return;
    this.workspaceChangeFingerprint = next;
    this.publishWorkspaceChange(false);
  }
  private publishRuntimeStatusChange() {
    for (const listener of this.runtimeStatusListeners)
      queueMicrotask(() => {
        if (this.runtimeStatusListeners.has(listener)) listener();
      });
  }
  private publishWorkspaceChange(runtimeStatus = true) {
    this.recentHeadHistory.clear();
    if (runtimeStatus) this.publishRuntimeStatusChange();
    for (const listener of this.workspaceChangeListeners)
      queueMicrotask(() => {
        if (this.workspaceChangeListeners.has(listener)) listener();
      });
  }
  private busyCompletion: Promise<void> | null = null;
  private stopped = false;
  private directoryLeases = new DirectoryLeases<StoredDelivery>();
  private directorySelections?: LocalFiles;
  private authorizePlatformInput?: (
    source: PlatformInputTarget,
  ) => Promise<{ sharedDefault: boolean; contextMode?: "shared" | "isolated" }>;
  private authorizePlatformRead?: (
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
  ) => Promise<PlatformReadGrant>;
  private platformSessionCandidates?: (
    access: AccessContext,
    projectIds?: readonly string[],
  ) => Promise<
    Array<{
      projectId: string;
      conversationId: string;
      sharedDefault: boolean;
      contextMode?: "shared" | "isolated";
    }>
  >;
  private needsInitialSessionHydration = false;
  private messageAttachments?: MessageAttachmentService;
  private platformAgentScope?: (
    route: HostInvocation,
    allowDelegatedReader: boolean,
  ) => Promise<ToolScope>;
  private sessionTitleResolver?: (
    targets: ReadonlyArray<{ projectId: string; conversationId?: string }>,
  ) => Promise<Map<string, string>>;
  private collaboratorResolver?: {
    byPrincipal: (principalId: string) => Promise<CollaboratorGrant | null>;
    byConversation: (conversationId: string) => Promise<CollaboratorGrant | null>;
    byRuntimePrincipal: (
      runtimePrincipalId: string,
    ) => Promise<CollaboratorGrant | null>;
  };
  private readonly cachedCollaboratorNames = new Map<string, string>();
  private sharedMemberResolver?: {
    byPrincipal: (principalId: string) => Promise<{
      memberId: string;
      ownerPrincipalId: string;
      memberPrincipalId: string;
      runtimePrincipalId: string;
      dialogueProjectId: string;
      dialogueConversationId: string;
      displayName: string;
      status: "active" | "paused" | "revoked";
    } | null>;
    byConversation: (conversationId: string) => Promise<{
      memberId: string;
      ownerPrincipalId: string;
      memberPrincipalId: string;
      runtimePrincipalId: string;
      dialogueProjectId: string;
      dialogueConversationId: string;
      displayName: string;
      status: "active" | "paused" | "revoked";
    } | null>;
    byRuntimePrincipal: (runtimePrincipalId: string) => Promise<{
      memberId: string;
      ownerPrincipalId: string;
      memberPrincipalId: string;
      runtimePrincipalId: string;
      dialogueProjectId: string;
      dialogueConversationId: string;
      displayName: string;
      status: "active" | "paused" | "revoked";
    } | null>;
    ownerSharedContextProjectId: (ownerPrincipalId: string) => Promise<string | null>;
  };
  private readonly cachedSharedMemberNames = new Map<string, string>();
  setSharedMemberResolver(
    resolver?: RuntimeBridge["sharedMemberResolver"],
  ) {
    this.sharedMemberResolver = resolver;
    if (!resolver) this.cachedSharedMemberNames.clear();
  }
  setCollaboratorResolver(resolver?: {
    byPrincipal: (principalId: string) => Promise<CollaboratorGrant | null>;
    byConversation: (conversationId: string) => Promise<CollaboratorGrant | null>;
    byRuntimePrincipal: (
      runtimePrincipalId: string,
    ) => Promise<CollaboratorGrant | null>;
  }) {
    this.collaboratorResolver = resolver;
    if (!resolver) this.cachedCollaboratorNames.clear();
  }
  private readonly syncedSessionTitles = new Map<string, string>();
  private readonly recentHeadHistory = new Map<
    string,
    {
      at: number;
      sessionId: string;
      headCursor: number;
      messages: ConversationRuntime["messages"];
    }
  >();
  rememberHeadHistory(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    sessionId: string,
    headCursor: number,
    messages: ConversationRuntime["messages"],
  ) {
    const key = `${access.principalId}\0${access.actantId}\0${scope.projectId}\0${scope.conversationId}`;
    this.recentHeadHistory.delete(key);
    this.recentHeadHistory.set(key, {
      at: Date.now(),
      sessionId,
      headCursor,
      messages,
    });
    while (this.recentHeadHistory.size > 32) {
      const oldest = this.recentHeadHistory.keys().next().value;
      if (oldest === undefined) break;
      this.recentHeadHistory.delete(oldest);
    }
  }
  private readonly cognitionGraphCache = new Map<
    string,
    {
      mindVersion: number;
      activeSessionId: string;
      cognitiveTick: number;
      totalActiveFrames: number;
      protectedCount: number;
      retiringCount: number;
      retiredFrameCount: number;
      messageObservations: number;
      otherObservations: number;
      totalRelations: number;
      allFrames: CognitionGraphNode[];
      allObservations: CognitionGraphNode[];
      allEdges: CognitionGraphEdge[];
      sessions: CognitionGraphSessionSummary[];
    }
  >();
  private pendingTrustedGatewayUpgrade = false;
  private trustedGatewayUpgrade?: Promise<void>;
  constructor(
    private store: WorkspaceStore,
    private config: RuntimeConfig,
    private identity?: IdentityCenter,
    persistOnConstruction = true,
    private readonly host: {
      reportFailure?: HostFailureReporter;
      request?: typeof fetch;
      allowCloudOwnerModelSettings?: boolean;
    } = {},
  ) {
    const saved = store.runtimeBridgeState();
    this.state = saved
      ? storedSchema.parse(saved)
      : {
          namespace: config.namespace,
          endpoint: config.url,
          ...(config.identityMode ? { identityMode: config.identityMode } : {}),
          connected: false,
          directedInput: false,
          commentDiscussions: false,
          browserEdge: false,
          discussionReplyNotices: [],
          model: "",
          error: "",
          publications: {},
          threadBindings: {},
          sessions: {},
          rewoundRoutes: {},
          deliveries: [],
        };
    if (saved) store.adoptValidatedRuntimeEvents(saved, this.state);
    const isOneWayPersonalUpgrade =
      !this.isTeamWorkspace &&
      !this.state.identityMode &&
      config.identityMode === "trusted_gateway";
    if (
      this.state.namespace !== config.namespace ||
      this.state.endpoint !== config.url ||
      (this.state.identityMode !== config.identityMode &&
        !isOneWayPersonalUpgrade)
    )
      throw new Error(
        "Runtime 连接与已保存的对话不匹配，请勿覆盖已有连接配置。",
      );
    const expectedServicePrincipal = deriveRuntimePrincipalId(
      config.namespace,
      MORPHZ_SERVICE_PRINCIPAL,
    );
    const hasLegacyPersonalSessionPrincipal =
      !this.isTeamWorkspace &&
      config.identityMode === "trusted_gateway" &&
      Object.values(this.state.sessions).some(
        (s) =>
          typeof s.runtimePrincipalId === "string" &&
          s.runtimePrincipalId.length > 0 &&
          s.runtimePrincipalId !== expectedServicePrincipal,
      );
    this.pendingTrustedGatewayUpgrade =
      isOneWayPersonalUpgrade || hasLegacyPersonalSessionPrincipal;
    this.state.connected = false;
    for (let index = 0; index < this.state.deliveries.length; index++) {
      const delivery = this.state.deliveries[index]!;
      if (this.dirtyDeliveries.has(delivery.inputId))
        throw new Error(`Runtime 投递标识重复：${delivery.inputId}`);
      this.deliveriesByInputId.set(delivery.inputId, { delivery, index });
      this.directoryLeases.claimDrops(delivery);
      this.directoryLeases.index(delivery);
      // Validate/recover every retained row once, including parsed defaults.
      // Subsequent commits contain only mutations explicitly marked below.
      this.markDeliveryDirty(delivery);
      if (
        delivery.rootId &&
        (delivery.state === "running" ||
          (delivery.state === "cancelled" && !delivery.cancelRequested))
      )
        this.rootCancellationChecks.add(delivery);
      if (
        delivery.state === "sending" &&
        !!delivery.platformSource &&
        this.state.sessions[delivery.sessionId]?.platform
      )
        delivery.state = "queued";
    }
    this.deliveriesIndexedArray = this.state.deliveries;
    this.deliveriesIndexedLength = this.state.deliveries.length;
    this.needsInitialSessionHydration = this.activeSessions().length === 0;
    if (persistOnConstruction) this.save();
  }
  private markDeliveryDirty(delivery: StoredDelivery) {
    this.deliveriesVersion++;
    this.dirtyDeliveries.set(delivery.inputId, delivery);
  }
  private save(delivery?: StoredDelivery) {
    if (delivery) this.markDeliveryDirty(delivery);
    // The new schedule inventory is a read-only live projection. Do not turn
    // it into a Host schedule ledger or retain a second durable authority.
    const activity = this.state.activity;
    const {
      schedules: _schedules,
      schedulesAvailable: _schedulesAvailable,
      schedulesTruncated: _schedulesTruncated,
      ...persistedActivity
    } = activity ?? {};
    this.store.saveRuntimeBridgeState(
      activity
        ? {
            ...this.state,
            activity: {
              ...persistedActivity,
              threads: activity.threads.map(
                ({ deferredSchedule: _deferredSchedule, ...thread }) => thread,
              ),
            },
          }
        : this.state,
      this.dirtyDeliveries,
    );
    // Keep the dirty set if SQLite fails; a later save retries the same queue
    // records together with their Event and connection cursors.
    const admittedKeys = [...this.dirtyDeliveries.keys()];
    this.dirtyDeliveries.clear();
    for (const owner of this.changedDiscussionReplyOwners)
      for (const wake of this.discussionReplyListeners.get(owner) ?? []) wake();
    this.changedDiscussionReplyOwners.clear();
    for (const key of admittedKeys)
      for (const wake of this.inputAdmissionListeners.get(key) ?? []) wake();
    this.notifyWorkspaceChanges(admittedKeys.length > 0);
    this.syncExecutionObserverSessions();
  }
  bindPlatformInputAuthority(
    authorize?: (
      source: PlatformInputTarget,
    ) => Promise<{ sharedDefault: boolean; contextMode?: "shared" | "isolated" }>,
    directorySelections?: LocalFiles,
  ) {
    this.authorizePlatformInput = authorize;
    this.directorySelections = directorySelections;
  }

  private checkDirectoryTarget(author: AccessContext, target?: string) {
    if (!this.canAttachLocalDirectories(author, target))
      throw new DomainError(
        "forbidden",
        "读写目录仅适用于本机执行节点，未发送。",
      );
  }

  canAttachLocalDirectories(author: AccessContext, target?: string): boolean {
    if (
      !this.directorySelections ||
      !this.canAuthorizeRequestApproval ||
      author.principalId !== localAccess.principalId ||
      author.actantId !== localAccess.actantId ||
      (target !== undefined && target !== "target-default")
    ) {
      return false;
    }
    try {
      const endpoint = new URL(this.config.url);
      return ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
    } catch {
      return false;
    }
  }

  private verifyDroppedRoots(
    source: Pick<PlatformInputSource, "projectId" | "conversationId" | "author">,
    roots: string[],
    proofs: string[] | undefined,
    target?: string,
  ) {
    if (!proofs) return;
    if (target !== "target-default" || !this.directorySelections)
      throw new DomainError("forbidden", "本机文件夹仅供本机执行节点读写。");
    for (const [i, root] of roots.entries())
      this.directorySelections.validateTaskDirectory(
        root,
        proofs[i]!,
        source.projectId,
        source.conversationId,
        source.author,
      );
  }

  async removeDirectorySelection(
    id: string,
    access: AccessContext,
    forget: () => void,
  ) {
    return this.directoryLeases.exclusive(async () => {
      await this.directoryLeases.remove(
        id,
        access,
        (path, method, body, author) =>
          this.request(
            path,
            method,
            body,
            author,
            undefined,
            "json",
            method === "GET",
          ),
        (d) => this.save(d),
      );
      forget();
    });
  }
  bindPlatformReadAuthority(
    authorize?: (
      scope: { projectId: string; conversationId: string },
      access: AccessContext,
    ) => Promise<PlatformReadGrant>,
  ) {
    this.authorizePlatformRead = authorize;
  }
  bindPlatformSessionCandidates(
    read?: (
      access: AccessContext,
      projectIds?: readonly string[],
    ) => Promise<
      Array<{
        projectId: string;
        conversationId: string;
        sharedDefault: boolean;
        contextMode?: "shared" | "isolated";
      }>
    >,
  ) {
    this.platformSessionCandidates = read;
  }
  bindMessageAttachments(service?: MessageAttachmentService) {
    this.messageAttachments = service;
  }
  bindPlatformAgentScope(resolve?: RuntimeBridge["platformAgentScope"]) {
    this.platformAgentScope = resolve;
  }
  bindSessionTitleResolver(
    resolve?: (
      targets: ReadonlyArray<{ projectId: string; conversationId?: string }>,
    ) => Promise<Map<string, string>>,
  ) {
    this.sessionTitleResolver = resolve;
  }
  private async resolveSessionTitlesMap(
    targets: ReadonlyArray<{ projectId: string; conversationId?: string }>,
  ): Promise<Map<string, string>> {
    if (!this.sessionTitleResolver || targets.length === 0) return new Map();
    return this.sessionTitleResolver(targets).catch(() => new Map());
  }
  private async patchRuntimeSessionTitle(
    sessionId: string,
    title: string,
  ): Promise<void> {
    const normalized = title.trim().slice(0, 180);
    if (!normalized || this.syncedSessionTitles.get(sessionId) === normalized) {
      return;
    }
    const send = () =>
      this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, "PATCH", {
        title: normalized,
      });
    if (this.usesTrustedGateway) {
      await this.as(
        { principalId: "morphz-service", actantId: "morphz-agent" },
        send,
      );
    } else {
      await send();
    }
    this.syncedSessionTitles.set(sessionId, normalized);
  }
  async syncConversationSessionTitle(
    conversationId: string,
    projectId?: string,
  ): Promise<void> {
    if (!this.sessionTitleResolver) return;
    const matching = Object.values(this.state.sessions)
      .filter((s) => {
        const conv = s.conversationId ?? s.projectId;
        if (conv === conversationId) return true;
        if (projectId && conv === projectId && s.sharedDefault) return true;
        return false;
      })
      .slice(0, 20);
    if (matching.length === 0) return;
    const titles = await this.resolveSessionTitlesMap(
      matching.map((s) => ({
        projectId: s.projectId,
        conversationId: s.conversationId,
      })),
    );
    await Promise.all(
      matching.map((s) => {
        const key = `${s.projectId}:${s.conversationId ?? s.projectId}`;
        const nextTitle = titles.get(key);
        if (!nextTitle) return Promise.resolve();
        this.syncedSessionTitles.delete(s.id);
        return this.patchRuntimeSessionTitle(s.id, nextTitle).catch(() => {});
      }),
    );
  }
  async syncProjectSessionTitles(projectId: string): Promise<void> {
    if (!this.sessionTitleResolver) return;
    const matching = Object.values(this.state.sessions)
      .filter((s) => s.projectId === projectId)
      .slice(0, 50);
    if (matching.length === 0) return;
    const titles = await this.resolveSessionTitlesMap(
      matching.map((s) => ({
        projectId: s.projectId,
        conversationId: s.conversationId,
      })),
    );
    await Promise.all(
      matching.map((s) => {
        const key = `${s.projectId}:${s.conversationId ?? s.projectId}`;
        const nextTitle = titles.get(key);
        if (!nextTitle) return Promise.resolve();
        this.syncedSessionTitles.delete(s.id);
        return this.patchRuntimeSessionTitle(s.id, nextTitle).catch(() => {});
      }),
    );
  }
  get supportsDirectedInput() {
    return this.state.connected && this.state.directedInput;
  }
  get supportsCommentDiscussions() {
    return this.state.connected && this.state.commentDiscussions;
  }
  get supportsBrowserEdge() {
    return this.state.connected && this.state.browserEdge;
  }
  get isConnected() {
    return this.state.connected;
  }
  /** The execution inspector follows the same Platform read grant as message
   * history. Runtime owns jobs; the persisted input roots determine which of
   * those jobs this reader may see or control. */
  async platformTerminalResources(
    scope: ExecutionScope,
    access: AccessContext,
    active: () => void = () => {},
  ) {
    const authorize = this.authorizePlatformRead;
    if (
      !authorize ||
      scope.taskRun ||
      scope.inputId ||
      scope.threadId ||
      scope.artifactId
    )
      throw new DomainError("forbidden", "当前范围不支持终端资源操作。");
    const conversation = {
      projectId: scope.projectId,
      conversationId: scope.conversationId ?? scope.projectId,
    };
    const initial = await authorize(conversation, access);
    const sessionId = this.objectSessionId(
      conversation.projectId,
      conversation.conversationId,
      initial.personalDefault,
    );
    const contextId = this.contextId(
      initial.personalDefault
        ? conversation.conversationId
        : conversation.projectId,
    );
    const scopeRef = createHash("sha256")
      .update(
        JSON.stringify([
          this.config.namespace,
          "terminal-scope",
          conversation.projectId,
          conversation.conversationId,
        ]),
      )
      .digest("hex");
    const base = `/api/sessions/${encodeURIComponent(sessionId)}/terminals`;
    const verify = async () => {
      active();
      const current = await authorize(conversation, access);
      active();
      if (current.personalDefault !== initial.personalDefault)
        throw new DomainError("forbidden", "终端的工作范围已变化。");
    };
    const request = async (path: string, method = "GET", body?: unknown) => {
      await verify();
      const result = await this.request(path, method, body, access);
      await verify();
      return result;
    };
    const owned = (record: z.infer<typeof terminalRecordSchema>) =>
      record.session_id === sessionId &&
      record.context_id === contextId &&
      record.scope_ref === scopeRef &&
      record.root_turn_id === null &&
      record.source_job_id === null &&
      !!record.creation_command_id;
    const metadata = async (id: string) => {
      try {
        const record = z
          .object({ terminal: terminalRecordSchema })
          .parse(
            await request(
              `${base}/${encodeURIComponent(id)}?metadata_only=true`,
            ),
          ).terminal;
        return owned(record) ? record : undefined;
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404)
          return undefined;
        throw error;
      }
    };
    return {
      observe: async (
        terminalId: string | null,
        wake: (catalog: boolean, screen: boolean, resync: boolean) => void,
      ) => {
        await verify();
        const selected = terminalId
          ? ((await metadata(terminalId)) ??
            (
              await (
                await this.platformExecutionControls(scope, access)
              ).terminal(terminalId, 0)
            ).terminal)
          : null;
        await verify();
        const listener = (hint?: RuntimeChangeHint) => {
          if (!hint || hint.kind === "resync") {
            wake(true, !!terminalId, true);
            return;
          }
          const sameSelected =
            !!selected &&
            hint.terminal_id === selected.id &&
            hint.session_id === selected.session_id &&
            hint.context_id === selected.context_id &&
            hint.principal_id === selected.principal_id;
          // Human resources have a canonical Host scope. Agent resources use
          // the immutable accepted input association, never a model label.
          const humanScope =
            hint.session_id === sessionId &&
            hint.context_id === contextId &&
            hint.scope_ref === scopeRef &&
            hint.principal_id === this.principalId(access.principalId);
          const sourceScope =
            !!hint.root_turn_id &&
            this.state.deliveries.some(
              (delivery) =>
                delivery.rootId === hint.root_turn_id &&
                delivery.sessionId === hint.session_id &&
                delivery.platformSource?.projectId === conversation.projectId &&
                delivery.platformSource?.conversationId ===
                  conversation.conversationId &&
                (!!this.teamIdentity ||
                  delivery.platformSource.author.principalId ===
                    access.principalId),
            );
          const catalog =
            hint.kind !== "output" &&
            (humanScope || sourceScope || sameSelected);
          if (catalog || sameSelected) wake(catalog, sameSelected, false);
        };
        this.terminalChangeListeners.add(listener);
        this.ensureExecutionObserver();
        await this.executionObserver?.sync();
        // Subscribe first, then close the initial gap through the reader's
        // bounded authorized catalog/screen operations.
        try {
          wake(true, !!terminalId, true);
        } catch (error) {
          this.terminalChangeListeners.delete(listener);
          throw error;
        }
        return () => {
          this.terminalChangeListeners.delete(listener);
          if (
            !this.started &&
            !this.terminalChangeListeners.size &&
            !this.runtimeStatusListeners.size &&
            !this.workspaceChangeListeners.size
          ) {
            this.executionObserver?.close();
            this.executionObserver = undefined;
            this.executionObserverSessions = "";
          }
        };
      },
      open: async (commandId: string) => {
        await verify();
        this.objectSession(
          conversation.projectId,
          null,
          conversation.conversationId,
          initial.personalDefault,
        );
        this.state.sessions[sessionId]!.platform = true;
        this.save();
        // Reuse the gateway's canonical Session mount and safe policy setup.
        // The resource operation below still claims the authorized Human's
        // membership and runs under that Human's Runtime principal.
        await this.ensureSession(sessionId);
        await verify();
        const receipt = terminalOpenReceiptSchema.parse(
          await request(base, "POST", {
            command_id: commandId,
            scope_ref: scopeRef,
          }),
        );
        if (
          receipt.command_id !== commandId ||
          receipt.terminal.creation_command_id !== commandId ||
          !owned(receipt.terminal)
        )
          throw new DomainError(
            "conflict",
            "终端创建回执身份不匹配，未重新创建。",
          );
        return receipt;
      },
      catalog: async (cursor?: string) => {
        await verify();
        const legacy = await this.platformExecutionControls(scope, access);
        const agentSources = legacy.terminalCatalogSources();
        const sameSession = (source: {
          sessionId: string;
          contextId: string;
        }) => source.sessionId === sessionId && source.contextId === contextId;
        const page = await terminalCatalogPage({
          owner: [
            this.config.namespace,
            this.config.url,
            access.principalId,
            access.actantId,
            conversation.projectId,
            conversation.conversationId,
          ],
          cursor,
          sources: [
            {
              key: "0:current",
              sessionId,
              contextId,
              roots: agentSources.find(sameSession)?.roots ?? [],
              scopeRef,
            },
            ...agentSources.filter((source) => !sameSession(source)),
          ],
          read: async (source, roots, native) => {
            const query = new URLSearchParams({
              root_ids: JSON.stringify(roots),
              limit: "50",
            });
            if (source.scopeRef) query.set("scope_ref", source.scopeRef);
            if (native) query.set("cursor", native);
            try {
              const value = terminalCatalogSchema.parse(
                await request(
                  `/api/sessions/${encodeURIComponent(source.sessionId)}/terminals?${query}`,
                ),
              );
              if (
                source.scopeRef &&
                value.terminals.some(
                  (record) => record.root_turn_id === null && !owned(record),
                )
              )
                throw new DomainError(
                  "forbidden",
                  "终端来源不属于当前工作范围。",
                );
              return value;
            } catch (error) {
              if (
                source.scopeRef &&
                error instanceof UpstreamError &&
                error.status === 404
              )
                return {
                  terminals: [],
                  limit: 50,
                  has_more: false,
                  next_cursor: null,
                };
              throw error;
            }
          },
        });
        await verify();
        return page;
      },
      read: async (id: string, scrollback: number) => {
        const source = await metadata(id);
        if (!source)
          return (await this.platformExecutionControls(scope, access)).terminal(
            id,
            scrollback,
          );
        const view = terminalViewSchema.parse(
          await request(
            `${base}/${encodeURIComponent(id)}?scrollback=${scrollback}`,
          ),
        );
        if (
          !owned(view.terminal) ||
          view.terminal.id !== id ||
          view.terminal.creation_command_id !== source.creation_command_id ||
          view.terminal.principal_id !== source.principal_id ||
          view.terminal.target_id !== source.target_id
        )
          throw new DomainError("forbidden", "终端来源已变化，不能发布屏幕。");
        return view;
      },
      command: async (id: string, command: TerminalCommand) => {
        const source = await metadata(id);
        if (!source)
          return (
            await this.platformExecutionControls(scope, access)
          ).terminalCommand(id, command);
        const receipt = terminalReceiptSchema.parse(
          await request(
            `${base}/${encodeURIComponent(id)}/commands`,
            "POST",
            command,
          ),
        );
        if (
          receipt.command_id !== command.command_id ||
          receipt.terminal_id !== id
        )
          throw new DomainError("conflict", "终端输入回执身份不匹配，未重发。");
        return receipt;
      },
    };
  }

  // Hold the already verified Job reference, never the user image or input.
  // Each frame still crosses Runtime's live principal, task and target fences.
  private readonly computerViewers = new Map<
    string,
    {
      actor: string;
      endpoint: string;
      jobId: string;
      viewingTab: boolean;
      touched: number;
    }
  >();
  async computerOperation(value: ComputerRequest, access: AccessContext, viewingTab = false) {
    const actor = JSON.stringify([access.principalId, access.actantId]);
    const endpoint = this.attentionEndpointKey();
    const now = Date.now();
    if (value.action === "open") {
      for (const [key, row] of this.computerViewers)
        if (now - row.touched > 30000) this.computerViewers.delete(key);
      if (this.computerViewers.size >= 64)
        throw new DomainError("invalid", "同时查看的窗口过多，请先关闭一个。");
      const viewer = computerTokenBytes(16).toString("hex");
      this.computerViewers.set(viewer, {
        actor,
        endpoint,
        jobId: value.jobId,
        viewingTab,
        touched: now,
      });
      return { viewer };
    }
    const session = this.computerViewers.get(value.viewer);
    if (
      !session ||
      session.actor !== actor ||
      session.endpoint !== endpoint ||
      now - session.touched > 30000
    )
      throw new DomainError("forbidden", "连接已结束，请重新打开任务窗口。");
    if (value.action === "close") {
      this.computerViewers.delete(value.viewer);
      return {};
    }
    session.touched = now;
    let result: unknown;
    try {
      result = await this.request(
        "/api/execution-jobs/" +
          encodeURIComponent(session.jobId) +
          "/computer",
        "POST",
        value.command,
        access,
      );
    } catch (e) {
      if (e instanceof UpstreamError && (e.status === 403 || e.status === 404))
        throw new DomainError("forbidden", "任务已结束或执行节点已不可用。");
      throw new DomainError(
        "conflict",
        value.command.action === "input"
          ? "无法确认输入结果，请先核对画面。"
          : session.viewingTab
            ? "任务页连接已暂停，请确认浏览器在线，原标签页仍然打开。"
            : "连接已暂停，请确认电脑已解锁且窗口仍在。",
      );
    }
    if (
      this.attentionEndpointKey() !== endpoint ||
      this.computerViewers.get(value.viewer) !== session
    )
      throw new DomainError("forbidden", "查看已结束。");
    return computerReceipt.parse(result);
  }

  /** Read authority for an unassociated execution is its immutable owner and
   * an existing Session, not a guessed Platform input. Never returns controls. */
  async platformExecutionRead(
    scope: Exclude<ExecutionReadScope, ExecutionScope>,
    access: AccessContext,
    active: () => void,
  ) {
    if (scope.runtime.delegation)
      return this.platformDelegatedExecutionRead(scope, access, active);
    const { request, records, selected, recheck } =
      await this.platformOwnedExecutionProof(scope, access, active);
    const viewer = new ExecutionControls(request, () => ({
      ...scope.runtime,
      rootId: selected.root_turn_id,
      threadId: scope.threadId,
      records,
      additionalRoot: async (rootId, threadId) =>
        records.threads.some(
          (t) => t.id === threadId && t.root_turn_id === rootId,
        ),
    }));
    return {
      snapshot: async (): Promise<ExecutionSnapshot> => {
        const value = await viewer.snapshot(scope, false);
        await recheck();
        return { ...value, approvals: [] };
      },
      requestDetail: async (jobId: string) => {
        await recheck();
        const value = await viewer.requestDetail(scope, jobId);
        await recheck();
        return value;
      },
      result: async (jobId: string) => {
        await recheck();
        const value = await viewer.result(scope, jobId);
        await recheck();
        return value;
      },
    };
  }

  private async platformOwnedExecutionProof(
    scope: Exclude<ExecutionReadScope, ExecutionScope>,
    access: AccessContext,
    active: () => void,
    includeDescendants = true,
    metadataOnly = false,
  ) {
    if (scope.runtime.delegation)
      throw new DomainError("forbidden", "委派执行不属于普通线程控制。");
    const owner = this.usesTrustedGateway
      ? this.principalId(access.principalId)
      : access.principalId;
    const verify = () => {
      active();
      if (this.teamIdentity && !this.identity!.allows(access))
        throw new DomainError("forbidden", "执行记录的读取身份已变化。");
      const session = this.state.sessions[scope.runtime.sessionId];
      if (
        !session?.platform ||
        this.sessionContextId(scope.runtime.sessionId, session.projectId) !==
          scope.runtime.contextId
      )
        throw new DomainError("forbidden", "当前身份无权读取这条执行记录。");
    };
    verify();
    const request = async (path: string, method?: string, body?: unknown) => {
      verify();
      if ((method && method !== "GET") || body !== undefined)
        throw new DomainError("forbidden", "此执行入口仅允许读取记录。");
      const result = await this.request(
        path,
        "GET",
        undefined,
        access,
        undefined,
        "json",
        true,
      );
      verify();
      return result;
    };
    const records = await readExecutionRecords(request, {
      ...scope.runtime,
      threadId: scope.threadId,
      includeDescendants,
      metadataOnly,
      cursor: scope.jobCursor,
    });
    if (records.threads.some((t) => t.initiating_principal_id !== owner))
      throw new DomainError("forbidden", "执行记录的所属身份已变化。");
    const selected = records.threads[0]!;
    // An inventory page/cache is not a read grant or an existence boundary.
    // If association is known, retain its current Platform fence as well;
    // a read-only reference cannot bypass revocation on known project work.
    const associations = new Map<
      string,
      { projectId: string; conversationId: string }
    >();
    const addAssociation = (projectId: string, conversationId: string) =>
      associations.set(JSON.stringify([projectId, conversationId]), {
        projectId,
        conversationId,
      });
    for (const thread of records.threads) {
      const binding = this.state.threadBindings[thread.id];
      if (binding) {
        if (
          binding.sessionId !== scope.runtime.sessionId ||
          binding.rootId !== thread.root_turn_id ||
          this.sessionContextId(binding.sessionId, binding.projectId) !==
            scope.runtime.contextId
        )
          throw new DomainError("forbidden", "执行记录的关联范围已变化。");
        addAssociation(binding.projectId, binding.conversationId);
      }
    }
    if (records.source_root_id) {
      const delivery = this.state.deliveries.find(
        (d) =>
          d.sessionId === scope.runtime.sessionId &&
          d.rootId === records.source_root_id &&
          d.platformSource,
      );
      if (delivery?.platformSource)
        addAssociation(
          delivery.platformSource.projectId,
          delivery.platformSource.conversationId,
        );
      else if (!associations.size) {
        const raw = await request(
          `/api/sessions/${encodeURIComponent(scope.runtime.sessionId)}/events/${encodeURIComponent(records.source_root_id)}`,
        ).catch((error: unknown) => {
          if (error instanceof UpstreamError && error.status === 404)
            return null;
          throw error;
        });
        if (raw) {
          const event = z.object({ event: eventSchema }).parse(raw).event;
          if (
            event.id !== records.source_root_id ||
            payloadString(event, "session_id") !== scope.runtime.sessionId ||
            payloadString(event, "context_id") !== scope.runtime.contextId
          )
            throw new DomainError(
              "forbidden",
              "执行记录的输入来源范围不匹配。",
            );
          const inputId = payloadString(event, "client_message_id");
          const source = inputId
            ? platformSourceFromRuntimeRoot(
                event,
                scope.runtime.sessionId,
                inputId,
                (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
              )
            : null;
          if (source) addAssociation(source.projectId, source.conversationId);
        }
      }
    }
    const recheck = async () => {
      verify();
      for (const association of associations.values()) {
        if (!this.authorizePlatformRead)
          throw new DomainError("forbidden", "项目读取权限不可用。");
        const grant = await this.authorizePlatformRead(association, access);
        if (
          !grant.projectIds.includes(association.projectId) ||
          this.sessionContextId(
            scope.runtime.sessionId,
            association.projectId,
          ) !== scope.runtime.contextId ||
          this.objectSessionId(
            association.projectId,
            association.conversationId,
            grant.personalDefault,
          ) !== scope.runtime.sessionId
        )
          throw new DomainError("forbidden", "执行记录的项目读取权限已变化。");
      }
      verify();
    };
    await recheck();
    verify();
    return { request, records, selected, recheck, owner };
  }

  /** Explicit writes re-establish ownership and current access independently
   * of a read reference. The existing read entry remains physically read-only. */
  async platformRuntimeExecutionControl(
    raw: unknown,
    access: AccessContext,
    active: () => void,
  ) {
    const control = executionControlSchema.parse(raw);
    const { scope, action } = control;
    if (!("runtime" in scope))
      throw new DomainError("forbidden", "执行来源不匹配。");
    if (action.type === "cancel-delegation")
      return this.platformDelegationControl(scope, access, active);
    if (!isExecutionThreadControl(action) || scope.runtime.delegation)
      throw new DomainError("forbidden", "此执行来源不支持该控制动作。");
    const proof = await this.platformOwnedExecutionProof(
      scope,
      access,
      active,
      false,
      true,
    );
    const readPath = `/api/sessions/${encodeURIComponent(scope.runtime.sessionId)}/threads/${encodeURIComponent(scope.threadId)}`;
    const recordsPath = `/api/sessions/${encodeURIComponent(scope.runtime.sessionId)}/execution-records?${new URLSearchParams({ limit: "100", headers_only: "true", thread_id: scope.threadId, metadata_only: "true" })}`;
    const writePath = `/api/admin/contexts/${encodeURIComponent(scope.runtime.contextId)}/threads/${encodeURIComponent(scope.threadId)}${action.type === "supersede-thread" ? "/supersede" : ""}`;
    let mutation: unknown;
    const request: RuntimeRequest = async (path, method = "GET", body) => {
      active();
      if (
        method === "GET" &&
        (path === readPath || path === recordsPath) &&
        body === undefined
      ) {
        const value = await proof.request(path);
        if (path === recordsPath) {
          const records = runtimeExecutionRecordsSchema.parse(value);
          if (
            records.threads.some(
              (thread) => thread.initiating_principal_id !== proof.owner,
            )
          )
            throw new DomainError("forbidden", "执行记录的所属身份已变化。");
        } else {
          z.object({
            snapshot: z.object({
              thread: z.object({
                initiating_principal_id: z.literal(proof.owner),
              }),
            }),
          }).parse(value);
        }
        await proof.recheck();
        return value;
      }
      if (method !== "POST" || path !== writePath)
        throw new DomainError("forbidden", "控制目标超出所选执行。");
      const latest = await this.platformOwnedExecutionProof(
        scope,
        access,
        active,
        false,
        true,
      );
      if (latest.selected.root_turn_id !== proof.selected.root_turn_id)
        throw new DomainError("conflict", "执行来源已变化，未提交控制。");
      const value = await this.request(path, method, body, access);
      await latest.recheck();
      active();
      mutation = value;
      return value;
    };
    const controls = new ExecutionControls(request, () => ({
      sessionId: scope.runtime.sessionId,
      contextId: scope.runtime.contextId,
      rootId: proof.selected.root_turn_id,
      threadId: scope.threadId,
    }));
    try {
      const result = await controls.control(control);
      const receipt = z
        .object({
          thread: z.object({
            id: z.literal(scope.threadId),
            context_id: z.literal(scope.runtime.contextId),
            session_id: z.literal(scope.runtime.sessionId),
            root_turn_id: z.literal(proof.selected.root_turn_id),
            lifecycle: z.string(),
            control_state: z.string(),
            generation: z.number().int().nonnegative(),
            revision: z.number().int().positive(),
            updated_at: z.string(),
          }),
        })
        .safeParse(mutation);
      this.activityControlVersion++;
      if (receipt.success && this.state.activity) {
        const value = receipt.data.thread;
        this.state.activity.threads = this.state.activity.threads.map(
          (thread) =>
            thread.id === value.id &&
            thread.contextId === value.context_id &&
            thread.sessionId === value.session_id &&
            thread.rootId === value.root_turn_id &&
            (thread.revision === undefined || thread.revision <= value.revision)
              ? {
                  ...thread,
                  lifecycle: value.lifecycle,
                  controlState: value.control_state,
                  generation: value.generation,
                  revision: value.revision,
                  updatedAt: value.updated_at,
                  ...(value.lifecycle !== "open" ? { phase: "idle" } : {}),
                }
              : thread,
        );
      }
      return result;
    } catch (error) {
      if (error instanceof UpstreamError)
        throw new DomainError("conflict", "执行控制未确认，请核对最新状态。");
      throw error;
    } finally {
      this.refreshActivityAfterControl([scope.runtime.sessionId]);
    }
  }

  /** Cross-Session delegate reads follow the original durable request. The
   * child is never registered as a new Platform conversation or write scope. */
  private async delegationSource(
    reference: DelegationLink,
    access: AccessContext,
    facts?: { record: DelegationRecord; event: RuntimeEvent },
  ) {
    const record =
      facts?.record ??
      delegationRecordSchema.parse(
        await this.request(
          `/api/admin/delegations/${encodeURIComponent(reference.id)}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        ),
      );
    const binding = this.state.sessions[record.parent_session_id];
    if (
      !binding?.platform ||
      this.sessionContextId(record.parent_session_id, binding.projectId) !==
        record.parent_context_id
    )
      throw new DomainError("forbidden", "子任务不属于已登记的工作对话。");
    const event =
      facts?.event ??
      z
        .object({ event: eventSchema })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(record.parent_session_id)}/events/${encodeURIComponent(reference.requestEventId)}`,
            "GET",
            undefined,
            access,
            undefined,
            "json",
            true,
          ),
        ).event;
    const link = requireDelegationLink(record, event, reference);
    let root: RuntimeEvent | null = null;
    try {
      root = z
        .object({ event: eventSchema })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(record.parent_session_id)}/events/${encodeURIComponent(link.rootId)}`,
            "GET",
            undefined,
            access,
            undefined,
            "json",
            true,
          ),
        ).event;
    } catch (error) {
      // A logical turn ID need not be an Event ID. Only absence may use the
      // existing exact turn-source proof; authorization/protocol failures stay
      // failures and never grant a different source or child read scope.
      if (!(error instanceof UpstreamError && error.status === 404))
        throw error;
    }
    if (!root || !payloadString(root, "client_message_id")) {
      root = z
        .object({ input_event: eventSchema.nullable() })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(record.parent_session_id)}/turns/${encodeURIComponent(link.rootId)}/source`,
            "GET",
            undefined,
            access,
            undefined,
            "json",
            true,
          ),
        ).input_event;
    }
    const inputId = root && payloadString(root, "client_message_id");
    const source =
      root && inputId
        ? platformSourceFromRuntimeRoot(
            root,
            record.parent_session_id,
            inputId,
            (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
          )
        : null;
    if (
      !source ||
      !inputId ||
      source.sharedDefault !== binding.sharedDefault ||
      this.sessionContextId(record.parent_session_id, source.projectId) !==
        record.parent_context_id ||
      this.objectSessionId(
        source.projectId,
        source.conversationId,
        source.sharedDefault,
      ) !== record.parent_session_id
    )
      throw new DomainError("forbidden", "子任务缺少可核验的原始输入。");
    return { record, event, link, source, inputId };
  }

  private async platformDelegatedExecutionRead(
    scope: Exclude<ExecutionReadScope, ExecutionScope>,
    access: AccessContext,
    active: () => void,
  ) {
    const reference = scope.runtime.delegation!;
    const verify = async () => {
      active();
      const proof = await this.delegationSource(reference, access);
      if (
        proof.record.child_session_id !== scope.runtime.sessionId ||
        proof.record.child_context_id !== scope.runtime.contextId ||
        !this.authorizePlatformRead
      )
        throw new DomainError("forbidden", "子任务的读取范围不匹配。");
      const parentScope = {
        projectId: proof.source.projectId,
        conversationId: proof.source.conversationId,
      };
      const grant = await this.authorizePlatformRead(parentScope, access);
      if (
        !this.platformSourceReadable(proof.source, parentScope, access, grant)
      )
        throw new DomainError("forbidden", "原始工作的读取权限已变化。");
      active();
      return proof;
    };
    const proof = await verify();
    if (isSealedCognitiveDelegation(proof.record)) {
      if (scope.threadId !== sealedDelegationThreadId(proof.record.id))
        throw new DomainError("forbidden", "子任务的读取范围不匹配。");
      return {
        snapshot: async (): Promise<ExecutionSnapshot> => {
          const latest = await verify();
          if (
            !isSealedCognitiveDelegation(latest.record) ||
            scope.threadId !== sealedDelegationThreadId(latest.record.id)
          )
            throw new DomainError("forbidden", "子任务的读取范围不匹配。");
          let sealedDetail: SealedForkDetailWire | undefined;
          try {
            const raw = await this.request(
              `/api/admin/delegations/${encodeURIComponent(latest.record.id)}/sealed?include_result=true`,
              "GET",
              undefined,
              access,
              undefined,
              "json",
              true,
            );
            sealedDetail = sealedForkDetailWireSchema.parse(raw);
          } catch (error) {
            if (!(error instanceof DomainError && error.code === "not_found")) {
              throw error;
            }
          }
          const confirmed = await verify();
          if (
            !isSealedCognitiveDelegation(confirmed.record) ||
            scope.threadId !== sealedDelegationThreadId(confirmed.record.id)
          )
            throw new DomainError("forbidden", "子任务的读取范围不匹配。");
          return {
            jobs: [],
            approvals: [],
            limit: 100,
            threads: [
              sealedDelegationExecutionThread(
                confirmed.record,
                confirmed.event,
                sealedDetail,
              ),
            ],
          };
        },
        requestDetail: async () => {
          await verify();
          throw new DomainError(
            "not_found",
            "密封认知分叉不包含可单独查看的工具作业。",
          );
        },
        result: async () => {
          await verify();
          throw new DomainError(
            "not_found",
            "密封认知分叉不包含可单独查看的工具作业。",
          );
        },
      };
    }
    const request = async (path: string, method?: string, body?: unknown) => {
      active();
      if ((method && method !== "GET") || body !== undefined)
        throw new DomainError("forbidden", "子任务入口仅允许读取记录。");
      return this.request(
        path,
        "GET",
        undefined,
        access,
        undefined,
        "json",
        true,
      );
    };
    const records = await readExecutionRecords(request, {
      sessionId: scope.runtime.sessionId,
      contextId: scope.runtime.contextId,
      threadId: scope.threadId,
      includeDescendants: true,
      cursor: scope.jobCursor,
    });
    if (
      records.threads.some(
        (t) =>
          t.initiating_principal_id !== proof.record.initiating_principal_id,
      )
    )
      throw new DomainError("forbidden", "子任务的所属身份不匹配。");
    const viewer = new ExecutionControls(request, () => ({
      sessionId: scope.runtime.sessionId,
      contextId: scope.runtime.contextId,
      threadId: scope.threadId,
      rootId: records.threads[0]!.root_turn_id,
      records,
      additionalRoot: async (rootId, threadId) =>
        records.threads.some(
          (t) => t.id === threadId && t.root_turn_id === rootId,
        ),
    }));
    await verify();
    return {
      snapshot: async () => {
        await verify();
        const value = await viewer.snapshot(scope, false);
        await verify();
        return {
          ...value,
          approvals: [],
        };
      },
      requestDetail: async (jobId: string) => {
        await verify();
        const value = await viewer.requestDetail(scope, jobId);
        await verify();
        return value;
      },
      result: async (jobId: string) => {
        await verify();
        const value = await viewer.result(scope, jobId);
        await verify();
        return value;
      },
    };
  }

  private async platformDelegationControl(
    scope: Exclude<ExecutionReadScope, ExecutionScope>,
    access: AccessContext,
    active: () => void,
  ) {
    const reference = scope.runtime.delegation;
    if (!reference || !this.authorizePlatformRead)
      throw new DomainError("forbidden", "缺少可核验的原始委派。");
    const verify = async (requireLive: boolean) => {
      active();
      const proof = await this.delegationSource(reference, access);
      const parent = {
        projectId: proof.source.projectId,
        conversationId: proof.source.conversationId,
      };
      const grant = await this.authorizePlatformRead!(parent, access);
      if (
        proof.record.child_session_id !== scope.runtime.sessionId ||
        proof.record.child_context_id !== scope.runtime.contextId ||
        !proof.record.initiating_principal_id ||
        (this.usesTrustedGateway &&
          proof.record.initiating_principal_id !==
            this.principalId(access.principalId)) ||
        (!this.usesTrustedGateway &&
          this.state.sessions[proof.record.parent_session_id]
            ?.runtimePrincipalId &&
          proof.record.initiating_principal_id !==
            this.state.sessions[proof.record.parent_session_id]
              ?.runtimePrincipalId) ||
        proof.source.author.principalId !== access.principalId ||
        proof.source.author.actantId !== access.actantId ||
        !this.platformSourceReadable(proof.source, parent, access, grant)
      )
        throw new DomainError("forbidden", "无权控制这项原始委派。");
      if (requireLive && !["queued", "running"].includes(proof.record.status))
        throw new DomainError("conflict", "子智能体已经结束，请核对最新状态。");
      active();
      return proof;
    };
    const initial = await verify(true);
    const owner = initial.record.initiating_principal_id;
    if (isSealedCognitiveDelegation(initial.record)) {
      if (scope.threadId !== sealedDelegationThreadId(initial.record.id))
        throw new DomainError("forbidden", "无权控制这项原始委派。");
    } else {
      z.object({
        snapshot: z.object({
          thread: z.object({
            id: z.literal(scope.threadId),
            session_id: z.literal(scope.runtime.sessionId),
            context_id: z.literal(scope.runtime.contextId),
            initiating_principal_id: z.literal(owner),
          }),
        }),
      }).parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(scope.runtime.sessionId)}/threads/${encodeURIComponent(scope.threadId)}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        ),
      );
    }
    const proof = await verify(true);
    try {
      const result = z
        .object({
          cancelled: z.literal(true),
          delegation: delegationRecordSchema,
        })
        .parse(
          await this.request(
            `/api/admin/delegations/${encodeURIComponent(reference.id)}/cancel`,
            "POST",
            undefined,
            access,
          ),
        );
      const record = result.delegation;
      if (
        record.id !== proof.record.id ||
        record.parent_session_id !== proof.record.parent_session_id ||
        record.parent_context_id !== proof.record.parent_context_id ||
        record.child_session_id !== proof.record.child_session_id ||
        record.child_context_id !== proof.record.child_context_id ||
        record.initiating_principal_id !== owner ||
        record.status !== "cancelled"
      )
        throw new DomainError(
          "conflict",
          "委派停止回执不匹配，请核对最新状态。",
        );
      await verify(false);
      this.activityControlVersion++;
      return { accepted: true, status: record.status };
    } catch (error) {
      if (error instanceof UpstreamError)
        throw new DomainError(
          "conflict",
          "子智能体停止未确认，请核对最新状态。",
        );
      throw error;
    } finally {
      this.refreshActivityAfterControl([
        proof.record.parent_session_id,
        proof.record.child_session_id,
      ]);
    }
  }

  async platformObjectiveRead(
    raw: unknown,
    access: AccessContext,
    active: () => void,
  ) {
    const input = z
      .object({
        objectiveId: z.string().min(1).max(200),
        projectId: z.string().min(1).max(200),
        conversationId: z.string().min(1).max(200),
      })
      .strict()
      .parse(raw);
    const authorize = this.authorizePlatformRead;
    if (!authorize) throw new DomainError("forbidden", "目标读取尚未接入。");
    const scope = {
      projectId: input.projectId,
      conversationId: input.conversationId,
    };
    const verify = async () => {
      active();
      const grant = await authorize(scope, access);
      active();
      const goal = this.state.activity?.objectives?.find(
        (goal) =>
          goal.id === input.objectiveId &&
          goal.projectId === scope.projectId &&
          goal.conversationId === scope.conversationId,
      );
      const source = goal && this.activitySources.get(goal.inputId);
      if (
        !goal ||
        !source ||
        !goal.sourceEventId ||
        !this.platformSourceReadable(source, scope, access, grant) ||
        source.projectId !== goal.projectId ||
        source.conversationId !== goal.conversationId ||
        this.objectSessionId(
          source.projectId,
          source.conversationId,
          source.sharedDefault,
        ) !== goal.sessionId
      )
        throw new DomainError("forbidden", "目标不在当前可读取范围。");
      return goal;
    };
    const goal = await verify();
    const value = z
      .object({
        id: z.literal(goal.id),
        context_id: z.literal(goal.contextId ?? this.contextId(goal.projectId)),
        coordinator_session_id: z.literal(goal.sessionId),
        source_event_id: z.literal(goal.sourceEventId!),
        revision: z.number().int().positive(),
        stated_objective: z.string().max(1000000),
        updated_at: z.string(),
      })
      .parse(
        await this.request(
          `/api/objectives/${encodeURIComponent(goal.id)}`,
          "GET",
          undefined,
          access,
          undefined,
        ),
      );
    const current = await verify();
    if (
      current.sourceEventId !== value.source_event_id ||
      (current.revision ?? 0) > value.revision
    )
      throw new DomainError("conflict", "目标在读取期间已更新，请重新打开。");
    return {
      id: value.id,
      title: value.stated_objective,
      revision: value.revision,
      updatedAt: value.updated_at,
    };
  }

  async platformObjectiveControl(
    raw: unknown,
    access: AccessContext,
    active: () => void,
  ) {
    const control = objectiveControlSchema.parse(raw);
    const authorize = this.authorizePlatformRead;
    if (!authorize) throw new DomainError("forbidden", "目标控制尚未接入。");
    const scope = {
      projectId: control.projectId,
      conversationId: control.conversationId,
    };
    active();
    const initialGrant = await authorize(scope, access);
    // The loaded Objective/source is an immutable ownership proof, not the
    // write version authority. Recheck live access below and let Runtime CAS
    // reject changed revisions. A control must not first rebuild every work
    // item and terminal-history page merely to rediscover this one identity.
    const loadedGoal = () =>
      this.state.activity?.objectives?.find(
        (goal) =>
          goal.id === control.objectiveId &&
          goal.projectId === scope.projectId &&
          goal.conversationId === scope.conversationId,
      );
    const currentOwner = (goal: NonNullable<ReturnType<typeof loadedGoal>>) =>
      this.state.activity?.readScopes
        ? this.state.activity.readScopes.find(
            (read) =>
              read.contextId ===
              (goal.contextId ?? this.contextId(goal.projectId)),
          )?.currentAvailable === true
        : this.state.activity?.available === true;
    const known = loadedGoal();
    if (
      !known ||
      !currentOwner(known) ||
      !this.activitySources.has(known.inputId)
    )
      await this.refreshActivity(
        false,
        new Set([
          known?.sessionId ??
            this.objectSessionId(
              scope.projectId,
              scope.conversationId,
              initialGrant.personalDefault,
            ),
        ]),
      );
    const verify = async () => {
      active();
      const grant = await authorize(scope, access);
      active();
      const candidate = loadedGoal();
      const goal = candidate && currentOwner(candidate) ? candidate : undefined;
      const source = goal ? this.activitySources.get(goal.inputId) : undefined;
      if (
        !goal ||
        !source ||
        source.author.principalId !== access.principalId ||
        !this.platformSourceReadable(source, scope, access, grant) ||
        source.projectId !== goal.projectId ||
        source.conversationId !== goal.conversationId ||
        this.objectSessionId(
          source.projectId,
          source.conversationId,
          source.sharedDefault,
        ) !== goal.sessionId
      )
        throw new DomainError(
          "forbidden",
          "目标不属于当前有权控制的工作，请刷新后查看。",
        );
      if (goal.revision !== control.revision)
        throw new DomainError(
          "conflict",
          "目标已发生变化，请核对最新状态后再操作。",
        );
      if (
        (control.action === "pause" && goal.status !== "active") ||
        (control.action === "resume" &&
          !["paused", "blocked"].includes(goal.status)) ||
        (control.action === "edit" &&
          !["active", "paused", "blocked"].includes(goal.status))
      )
        throw new DomainError("conflict", "目标状态已变化，请核对后再操作。");
      return goal;
    };
    await verify();
    try {
      const path = `/api/objectives/${encodeURIComponent(control.objectiveId)}`;
      const response = await this.request(
        ["delete", "edit"].includes(control.action)
          ? path
          : `${path}/${control.action}`,
        control.action === "edit"
          ? "PATCH"
          : control.action === "delete"
            ? "DELETE"
            : "POST",
        control.action === "edit"
          ? {
              expected_revision: control.revision,
              stated_objective: control.statedObjective,
            }
          : {
              expected_revision: control.revision,
              reason: `用户通过 Desktop ${{ pause: "暂停", resume: "恢复", delete: "删除" }[control.action]}目标`,
            },
        access,
        undefined,
      );
      let revision: number | undefined;
      if (control.action === "delete")
        z.object({
          deleted: z.literal(true),
          objective_id: z.literal(control.objectiveId),
          terminal_status: z.literal("cancelled"),
        }).parse(response);
      else if (control.action === "edit") {
        const receipt = z
          .object({
            edited: z.literal(true),
            objective: z.object({
              id: z.literal(control.objectiveId),
              stated_objective: z.literal(control.statedObjective),
              revision: z.number().int().positive(),
            }),
          })
          .parse(response);
        revision = receipt.objective.revision;
      } else {
        (control.action === "pause"
          ? z.object({ paused: z.literal(true) })
          : z.object({ resumed: z.literal(true) })
        ).parse(response);
        const receipt = z
          .object({
            objective: z.object({
              id: z.literal(control.objectiveId),
              status: z.literal(
                control.action === "pause" ? "paused" : "active",
              ),
              revision: z.number().int().positive(),
            }),
          })
          .parse(response);
        revision = receipt.objective.revision;
      }
      if (revision !== undefined && revision <= control.revision)
        throw new DomainError(
          "conflict",
          "目标操作回执未推进修订号，请核对最新状态。",
        );
      active();
      this.activityControlVersion++;
      if (this.state.activity?.objectives)
        this.state.activity.objectives = this.state.activity.objectives.map(
          (goal) =>
            goal.id === control.objectiveId &&
            goal.projectId === scope.projectId &&
            goal.conversationId === scope.conversationId &&
            goal.revision === control.revision
              ? {
                  ...goal,
                  revision,
                  ...(control.action === "edit"
                    ? { title: control.statedObjective }
                    : {
                        status:
                          control.action === "delete"
                            ? "cancelled"
                            : control.action === "pause"
                              ? "paused"
                              : "active",
                      }),
                  ...(control.action === "delete"
                    ? { controlAllowed: false }
                    : {}),
                }
              : goal,
        );
      return { objectiveId: control.objectiveId, action: control.action };
    } catch (error) {
      if (error instanceof UpstreamError)
        throw new DomainError(
          error.status === 409 || error.status === 404 ? "conflict" : "invalid",
          error.status === 409 || error.status === 404
            ? "目标已发生变化，请核对最新状态后再操作。"
            : "目标操作未确认，请核对最新状态后再试。",
        );
      if (error instanceof DomainError) throw error;
      throw new DomainError(
        "invalid",
        "目标操作回执尚未确认，请核对最新状态。",
      );
    } finally {
      this.refreshActivityAfterControl(
        this.state.activity?.objectives
          ?.filter((goal) => goal.id === control.objectiveId)
          .map((goal) => goal.sessionId) ?? [],
      );
    }
  }

  async platformScheduleControl(
    raw: unknown,
    access: AccessContext,
    active: () => void,
  ) {
    const control = scheduleControlSchema.parse(raw);
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("forbidden", "定时任务控制尚未接入。");
    const conversation = {
      projectId: control.scope.projectId,
      conversationId: control.scope.conversationId,
    };
    active();
    await authorize(conversation, access);
    const row = this.state.activity?.schedules?.find(
      (record) =>
        record.scheduleId === control.scheduleId &&
        record.threadId === control.scope.threadId &&
        record.inputId === control.scope.inputId &&
        record.projectId === conversation.projectId &&
        record.conversationId === conversation.conversationId,
    );
    const hint = row && this.activitySources.get(row.inputId);
    if (!row || !hint)
      throw new DomainError(
        "conflict",
        "定时任务来源未核验，请重新读取后操作。",
      );
    const verifySource = async (source: PlatformInputSource) => {
      active();
      const grant = await authorize(conversation, access);
      if (
        source.projectId !== conversation.projectId ||
        source.conversationId !== conversation.conversationId ||
        source.author.principalId !== access.principalId ||
        source.author.actantId !== access.actantId ||
        this.sessionContextId(row.sessionId, source.projectId) !== row.contextId ||
        this.objectSessionId(
          source.projectId,
          source.conversationId,
          source.sharedDefault,
        ) !== row.sessionId ||
        !this.platformSourceReadable(source, conversation, access, grant)
      )
        throw new DomainError(
          "forbidden",
          "定时任务不属于当前有权控制的原始工作。",
        );
      active();
    };
    await verifySource(hint);
    // The bounded inventory is only a locator. The immutable input Event is
    // point-read again; no history traversal or renderer-provided Session.
    const event = z
      .object({ event: eventSchema })
      .parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(row.sessionId)}/events/${encodeURIComponent(row.sourceRootId)}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        ),
      ).event;
    const source = platformSourceFromRuntimeRoot(
      event,
      row.sessionId,
      row.inputId,
      (authorId, eventPrincipalId) =>
        this.runtimePrincipalMatches(authorId, eventPrincipalId),
    );
    if (
      !source ||
      event.id !== row.sourceRootId ||
      payloadString(event, "session_id") !== row.sessionId ||
      payloadString(event, "context_id") !== row.contextId ||
      payloadString(event, "client_message_id") !== row.inputId
    )
      throw new DomainError("forbidden", "定时任务的原始输入不匹配。");
    await verifySource(source);
    const request: RuntimeRequest = async (path, method = "GET", body) => {
      await verifySource(source);
      const value = await this.request(
        path,
        method,
        body,
        access,
        undefined,
        "json",
        method === "GET",
      );
      await verifySource(source);
      return value;
    };
    try {
      const result = await new RuntimeScheduleControls(request, {
        sessionId: row.sessionId,
        contextId: row.contextId,
        threadId: row.threadId,
        rootId: row.rootId,
        sourceTurnId: row.sourceTurnId,
        principalId: this.usesTrustedGateway
          ? this.principalId(access.principalId)
          : (this.state.sessions[row.sessionId]?.runtimePrincipalId ??
            access.principalId),
      }).control(control);
      this.activityControlVersion++;
      if (this.state.activity?.available)
        this.state.activity.schedules = this.state.activity.schedules?.map(
          (schedule) =>
            schedule.scheduleId === result.scheduleId
              ? {
                  ...schedule,
                  revision: result.revision,
                  status: result.status,
                  ...(control.action === "reschedule"
                    ? {
                        notBefore: control.notBefore,
                        intervalSeconds: control.intervalSeconds,
                      }
                    : {}),
                }
              : schedule,
        );
      return result;
    } catch (error) {
      if (error instanceof UpstreamError)
        throw new DomainError(
          error.status === 403 ? "forbidden" : "conflict",
          error.status === 403
            ? "当前身份无权调整这项定时任务。"
            : "定时任务操作未确认，请核对最新状态。",
        );
      throw error;
    } finally {
      this.refreshActivityAfterControl([row.sessionId]);
    }
  }

  async platformExecutionControls(
    scope: ExecutionScope,
    access: AccessContext,
  ) {
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    const conversation = {
      projectId: scope.projectId,
      conversationId: scope.conversationId ?? scope.projectId,
    };
    const readable = async () => {
      const grant = await authorize(conversation, access);
      const origins: Array<{
        inputId: string;
        sessionId: string;
        rootId?: string | null;
        platformSource?: PlatformInputSource;
      }> = [
        ...this.platformReadDeliveries(conversation, access, grant),
      ];
      const seenRoots = new Set(
        origins
          .filter((delivery) => delivery.rootId)
          .map((delivery) => `${delivery.sessionId}\0${delivery.rootId}`),
      );
      const seenInputs = new Set(origins.map((delivery) => delivery.inputId));
      const orderedBindings = Object.values(this.state.threadBindings).sort(
        (a, b) =>
          Number(Boolean(a.parentThreadId)) - Number(Boolean(b.parentThreadId)),
      );
      for (const binding of orderedBindings) {
        if (!binding.inputId) continue;
        const rootKey = `${binding.sessionId}\0${binding.rootId}`;
        if (seenRoots.has(rootKey) || seenInputs.has(binding.inputId)) continue;
        if (!this.state.sessions[binding.sessionId]?.platform) continue;
        const source = this.activitySources.get(binding.inputId);
        if (
          !source ||
          !this.platformSourceReadable(source, conversation, access, grant)
        )
          continue;
        seenRoots.add(rootKey);
        seenInputs.add(binding.inputId);
        origins.push({
          inputId: binding.inputId,
          sessionId: binding.sessionId,
          rootId: binding.rootId,
          platformSource: source,
        });
      }
      const selected = origins.filter((delivery) => {
        const source = delivery.platformSource!;
        if (scope.inputId && delivery.inputId !== scope.inputId) return false;
        if (scope.inputId && source.projectId !== scope.projectId) return false;
        if (scope.artifactId && source.artifactId !== scope.artifactId)
          return false;
        if (scope.threadId) {
          const thread = this.state.threadBindings[scope.threadId];
          if (thread) {
            if (
              thread.sessionId !== delivery.sessionId ||
              thread.inputId !== delivery.inputId ||
              thread.projectId !== source.projectId ||
              thread.conversationId !== source.conversationId
            )
              return false;
          } else if (!scope.inputId || !delivery.rootId) {
            return false;
          }
        }
        return true;
      });
      if ((scope.inputId || scope.threadId) && selected.length !== 1)
        throw new DomainError("forbidden", "执行不属于当前工作对话。");
      if (scope.threadId && selected[0]?.rootId) {
        const delivery = selected[0];
        const session = this.state.sessions[delivery.sessionId];
        if (!session?.platform)
          throw new DomainError("forbidden", "执行不属于当前工作对话。");
        // A spawned child has its own root. This is a fresh parent-chain proof
        // to the authorized input root, not a relaxed cached root comparison.
        await authorizedExecutionThreadTree(
          (path, method, body) =>
            this.request(path, method, body, access, undefined),
          {
            sessionId: delivery.sessionId,
            contextId: this.contextId(session.projectId),
            inputRootId: delivery.rootId!,
            threadId: scope.threadId,
          },
          false,
        );
      }
      return selected.filter((delivery) => !!delivery.rootId);
    };
    const deliveries = await readable();
    const grouped = new Map<
      string,
      { sessionId: string; contextId: string; roots: Set<string> }
    >();
    for (const delivery of deliveries) {
      const session = this.state.sessions[delivery.sessionId];
      if (!session?.platform)
        throw new DomainError("conflict", "执行会话已变化，请刷新后查看。");
      const contextId = this.contextId(session.projectId);
      const key = `${delivery.sessionId}\u0000${contextId}`;
      const entry = grouped.get(key) ?? {
        sessionId: delivery.sessionId,
        contextId,
        roots: new Set<string>(),
      };
      entry.roots.add(delivery.rootId!);
      grouped.set(key, entry);
    }
    const request = async (path: string, method?: string, body?: unknown) => {
      try {
        // Physical reads may await remote Runtime state. A grant revoked while
        // reading a Job/approval must not authorize the subsequent mutation.
        if (method === "POST") await readable();
        return await this.request(path, method, body, access, undefined);
      } catch (error) {
        if (error instanceof UpstreamError)
          throw new DomainError(
            error.status === 409 || error.status === 404
              ? "conflict"
              : "invalid",
            error.status === 409 || error.status === 404
              ? "执行状态已变化，或 Runtime 不支持此操作。请刷新后查看。"
              : "Runtime 未确认操作，请核对最新状态，不要重复批准。",
          );
        throw error;
      }
    };
    const selectedTree =
      scope.threadId && deliveries[0]?.rootId
        ? await authorizedExecutionThreadTree(
            request,
            {
              sessionId: deliveries[0].sessionId,
              contextId: this.contextId(
                this.state.sessions[deliveries[0].sessionId]!.projectId,
              ),
              inputRootId: deliveries[0].rootId,
              threadId: scope.threadId,
            },
            true,
            undefined,
            true,
          )
        : undefined;
    const controls = [...grouped.values()].map((entry) => ({
      ...entry,
      viewer: new ExecutionControls(request, () => ({
        sessionId: entry.sessionId,
        contextId: entry.contextId,
        principalId: this.usesTrustedGateway
          ? this.principalId(access.principalId)
          : (this.state.sessions[entry.sessionId]?.runtimePrincipalId ??
            access.principalId),
        ...(scope.inputId || scope.threadId
          ? { rootId: selectedTree?.selected.rootId ?? [...entry.roots][0] }
          : { rootsBySession: { [entry.sessionId]: [...entry.roots] } }),
        ...(scope.threadId ? { threadId: scope.threadId } : {}),
        ...(selectedTree
          ? {
              records: selectedTree.records,
              recordsMetadataOnly: true,
              threadIds: async () =>
                selectedTree.threads.map((thread) => thread.id),
              additionalRoot: async (rootId: string, threadId: string) =>
                selectedTree.threads.some(
                  (thread) =>
                    thread.id === threadId && thread.rootId === rootId,
                ),
            }
          : {}),
      })),
    }));
    const recheck = async () => {
      const current = await readable();
      const keys = new Set(
        current.map(
          (delivery) => `${delivery.sessionId}\u0000${delivery.rootId}`,
        ),
      );
      if (
        deliveries.some(
          (delivery) =>
            !keys.has(`${delivery.sessionId}\u0000${delivery.rootId}`),
        )
      )
        throw new DomainError("forbidden", "当前对话的读取权限已变化。");
    };
    const snapshot = async (): Promise<ExecutionSnapshot> => {
      const sources = controls.map((entry) => ({
        key: `${entry.sessionId}:${entry.contextId}`,
        sessionId: entry.sessionId,
        contextId: entry.contextId,
        roots: [...entry.roots],
      }));
      const result = await boundedSourcePage({
        owner: [
          "execution",
          access.principalId,
          access.actantId,
          scope.projectId,
          scope.artifactId,
          scope.inputId,
          scope.threadId,
          sources,
        ],
        sources,
        cursor: scope.approvalCursor ?? scope.jobCursor,
        parse: (value: unknown) =>
          z
            .object({
              view: executionSnapshotSchema,
              has_more: z.boolean(),
              next_cursor: z.string().nullable(),
            })
            .parse(value),
        read: async (source, roots, cursor) => {
          const entry = controls.find(
            (entry) =>
              entry.sessionId === source.sessionId &&
              entry.contextId === source.contextId,
          )!;
          const view = await entry.viewer.snapshot(scope, true, {
            sessionId: source.sessionId,
            roots,
            cursor: cursor ?? undefined,
            approvalOnly: !!scope.approvalCursor,
          });
          return {
            view,
            has_more: !!(scope.approvalCursor
              ? view.nextApprovalCursor
              : view.nextJobCursor),
            next_cursor:
              (scope.approvalCursor
                ? view.nextApprovalCursor
                : view.nextJobCursor) ?? null,
          };
        },
      });
      await recheck();
      return {
        ...(result.page?.view ?? { jobs: [], approvals: [], limit: 100 }),
        nextJobCursor: scope.approvalCursor ? null : result.next_cursor,
        ...(() => {
          if (scope.jobCursor && !scope.approvalCursor) return {};
          const cursor = scope.approvalCursor
            ? result.next_cursor
            : result.continuationFor?.({
                has_more: !!result.page?.view.nextApprovalCursor,
                next_cursor: result.page?.view.nextApprovalCursor,
              });
          return cursor ? { nextApprovalCursor: cursor } : {};
        })(),
        ...(selectedTree ? { threadsTruncated: selectedTree.truncated } : {}),
      };
    };
    const viewerFor = async (target: {
      jobId?: string;
      approvalId?: string;
    }) => {
      await recheck();
      const owner = target.jobId
        ? jobSchema.parse(
            await request(
              `/api/execution-jobs/${encodeURIComponent(target.jobId)}`,
            ),
          )
        : exactHumanApproval(
            await request(
              `/api/admin/approvals/${encodeURIComponent(target.approvalId!)}`,
            ),
            target.approvalId!,
          )?.request;
      if (!owner)
        throw new DomainError("not_found", "执行不属于当前工作对话。");
      const matches = controls.filter(
        (entry) =>
          entry.sessionId === owner.session_id &&
          entry.contextId === owner.context_id,
      );
      if (matches.length !== 1)
        throw new DomainError("not_found", "执行不属于当前工作对话。");
      return matches[0]!.viewer;
    };
    return {
      snapshot,
      // Locators only. The catalog reader owns exactly one bounded source
      // page; exposing a control scope never fetches every historical root.
      terminalCatalogSources: () =>
        controls.map((entry) => ({
          key: `1:${entry.sessionId}:${entry.contextId}`,
          sessionId: entry.sessionId,
          contextId: entry.contextId,
          roots: [...entry.roots],
        })),
      terminalCommand: async (terminalId: string, command: TerminalCommand) => {
        await recheck();
        for (const entry of controls) {
          let source;
          try {
            source = z
              .object({ terminal: terminalRecordSchema })
              .parse(
                await request(
                  `/api/sessions/${encodeURIComponent(entry.sessionId)}/terminals/${encodeURIComponent(terminalId)}?metadata_only=true`,
                ),
              ).terminal;
          } catch (error) {
            if (error instanceof DomainError && error.code === "conflict")
              continue;
            throw error;
          }
          if (
            source.session_id !== entry.sessionId ||
            source.context_id !== entry.contextId ||
            !source.root_turn_id ||
            !entry.roots.has(source.root_turn_id)
          )
            continue;
          await recheck();
          const receipt = terminalReceiptSchema.parse(
            await request(
              `/api/sessions/${encodeURIComponent(entry.sessionId)}/terminals/${encodeURIComponent(terminalId)}/commands`,
              "POST",
              command,
            ),
          );
          if (
            receipt.terminal_id !== terminalId ||
            receipt.command_id !== command.command_id
          )
            throw new DomainError(
              "conflict",
              "终端输入回执身份不匹配，未重发。",
            );
          await recheck();
          return receipt;
        }
        throw new DomainError("not_found", "终端不属于当前获授权的工作。");
      },
      terminal: async (terminalId: string, scrollback: number) => {
        await recheck();
        for (const entry of controls) {
          let source;
          try {
            source = z
              .object({ terminal: terminalRecordSchema })
              .parse(
                await request(
                  `/api/sessions/${encodeURIComponent(entry.sessionId)}/terminals/${encodeURIComponent(terminalId)}?metadata_only=true`,
                ),
              ).terminal;
          } catch (error) {
            if (error instanceof DomainError && error.code === "conflict")
              continue;
            throw error;
          }
          if (
            source.session_id !== entry.sessionId ||
            source.context_id !== entry.contextId ||
            !source.root_turn_id ||
            !entry.roots.has(source.root_turn_id)
          )
            continue;
          const view = terminalViewSchema.parse(
            await request(
              `/api/sessions/${encodeURIComponent(entry.sessionId)}/terminals/${encodeURIComponent(terminalId)}?scrollback=${scrollback}`,
            ),
          );
          if (
            view.terminal.id !== source.id ||
            view.terminal.source_job_id !== source.source_job_id ||
            view.terminal.root_turn_id !== source.root_turn_id ||
            view.terminal.session_id !== source.session_id ||
            view.terminal.context_id !== source.context_id ||
            view.terminal.principal_id !== source.principal_id
          )
            throw new DomainError("forbidden", "终端来源已变化。");
          await recheck();
          return view;
        }
        throw new DomainError("not_found", "终端不属于当前获授权的工作。");
      },
      requestDetail: async (jobId: string) => {
        const value = await (
          await viewerFor({ jobId })
        ).requestDetail(scope, jobId);
        await recheck();
        return value;
      },
      result: async (jobId: string) => {
        const result = await (await viewerFor({ jobId })).result(scope, jobId);
        await recheck();
        return result;
      },
      control: async (control: ExecutionControl) => {
        const action = control.action;
        if (action.type === "cancel-delegation")
          throw new DomainError("forbidden", "委派控制必须核验其原始请求。");
        let viewer: (typeof controls)[number]["viewer"] | null;
        if (isExecutionThreadControl(action)) {
          viewer =
            controls.length === 1 && scope.threadId === action.threadId
              ? controls[0]!.viewer
              : null;
        } else if (action.type === "cancel-job") {
          viewer = await viewerFor({ jobId: action.jobId });
        } else if ("items" in action) {
          viewer = null;
          for (const item of action.items) {
            const itemViewer = await viewerFor({ approvalId: item.approvalId });
            if (!itemViewer) {
              viewer = null;
              break;
            }
            if (viewer && viewer !== itemViewer) {
              throw new DomainError(
                "forbidden",
                "批量审批只能包含同一对话会话的请求。",
              );
            }
            viewer = itemViewer;
          }
        } else {
          viewer = await viewerFor({ approvalId: action.approvalId });
        }
        if (!viewer)
          throw new DomainError("forbidden", "执行不属于当前工作对话。");
        await recheck();
        const result = await viewer.control(control);
        await recheck();
        return result;
      },
    };
  }
  async platformExecutionApproval(
    scope: ExecutionScope,
    approvalId: string,
    access: AccessContext,
    active?: () => void,
  ): Promise<ExecutionApprovalStatus> {
    if (!this.authorizePlatformRead)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    if (!scope.inputId && !scope.threadId)
      throw new DomainError(
        "invalid",
        "核对单条审批需要指定具体的输入或线程。",
      );
    const conversation = {
      projectId: scope.projectId,
      conversationId: scope.conversationId ?? scope.projectId,
    };
    const authorizeDeliveries = async () => {
      active?.();
      if (
        this.teamIdentity &&
        access.principalId !== "morphz-service" &&
        !this.identity!.allows(access)
      )
        throw new DomainError("forbidden", "Runtime 调用身份已撤销。");
      const authorize = this.authorizePlatformRead;
      if (!authorize)
        throw new DomainError("invalid", "Platform 对话读取尚未接入。");
      const grant = await authorize(conversation, access);
      const thread = scope.threadId
        ? this.state.threadBindings[scope.threadId]
        : undefined;
      if (scope.threadId && !thread)
        throw new DomainError("forbidden", "执行不属于当前工作对话。");
      const targetInputId = scope.inputId ?? thread?.inputId ?? null;
      if (!targetInputId)
        throw new DomainError("forbidden", "执行不属于当前工作对话。");
      const delivery = this.findDeliveryByInputId(targetInputId);
      const source = delivery?.platformSource;
      if (
        !delivery ||
        !source ||
        !this.platformSourceReadable(source, conversation, access, grant) ||
        (scope.inputId && source.projectId !== scope.projectId) ||
        (scope.artifactId && source.artifactId !== scope.artifactId) ||
        (thread &&
          (thread.sessionId !== delivery.sessionId ||
            thread.inputId !== delivery.inputId ||
            thread.projectId !== source.projectId ||
            thread.conversationId !== source.conversationId))
      )
        throw new DomainError("forbidden", "执行不属于当前工作对话。");
      return delivery.rootId ? [delivery] : [];
    };
    const read = this.beginApprovalRead(approvalId);
    try {
      const initialEndpointKey = read.endpointKey;
      const deliveries = await authorizeDeliveries();
      const grouped = new Map<
        string,
        { sessionId: string; contextId: string; roots: Set<string> }
      >();
      for (const delivery of deliveries) {
        const session = this.state.sessions[delivery.sessionId];
        if (!session?.platform)
          throw new DomainError("conflict", "执行会话已变化，请刷新后查看。");
        const contextId = this.contextId(session.projectId);
        const key = `${delivery.sessionId}\u0000${contextId}`;
        const entry = grouped.get(key) ?? {
          sessionId: delivery.sessionId,
          contextId,
          roots: new Set<string>(),
        };
        entry.roots.add(delivery.rootId!);
        grouped.set(key, entry);
      }
      const recheck = async () => {
        if (this.attentionEndpointKey() !== initialEndpointKey)
          throw new DomainError("forbidden", "审批读取范围已变化。");
        const current = await authorizeDeliveries();
        const keys = new Set(
          current.map(
            (delivery) => `${delivery.sessionId}\u0000${delivery.rootId}`,
          ),
        );
        if (
          deliveries.some(
            (delivery) =>
              !keys.has(`${delivery.sessionId}\u0000${delivery.rootId}`),
          )
        )
          throw new DomainError("forbidden", "当前对话的读取权限已变化。");
      };
      const noHumanDecision = async () => {
        await recheck();
        this.reconcileCachedApproval(approvalId, null, read.seq, initialEndpointKey);
        return { status: "resolved" as const, approval: null };
      };
      let raw: unknown;
      try {
        raw = await this.request(
          `/api/admin/approvals/${encodeURIComponent(approvalId)}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        );
      } catch (error) {
        if (error instanceof UpstreamError) {
          if (error.status === 404) return await noHumanDecision();
          throw new DomainError(
            error.status === 409 ? "conflict" : "invalid",
            error.status === 409
              ? "审批状态已变化，请稍后重试。"
              : "未能核对审批状态，请稍后重试。",
          );
        }
        throw error;
      }
      const exact = exactHumanApproval(raw, approvalId);
      if (!exact) return await noHumanDecision();
      const req = exact.request;
      const entry = grouped.get(`${req.session_id}\u0000${req.context_id}`);
      if (!entry) throw new DomainError("forbidden", "审批不属于当前工作对话。");
      if (scope.threadId && req.thread_id !== scope.threadId)
        throw new DomainError("forbidden", "审批不属于选中的执行。");
      if (!(req.root_turn_id && entry.roots.has(req.root_turn_id))) {
        const targetThreadId = scope.threadId ?? req.thread_id;
        if (!targetThreadId)
          throw new DomainError("forbidden", "审批不属于选中的执行。");
        let records;
        try {
          records = await readExecutionRecords(
            (path, method, body) => {
              if ((method && method !== "GET") || body !== undefined)
                throw new DomainError("forbidden", "此执行入口仅允许读取记录。");
              return this.request(
                path,
                "GET",
                undefined,
                access,
                undefined,
                "json",
                true,
              );
            },
            {
              sessionId: entry.sessionId,
              contextId: entry.contextId,
              threadId: targetThreadId,
              ...(entry.roots.size <= 32 ? { rootIds: [...entry.roots] } : {}),
              includeDescendants: false,
              metadataOnly: true,
            },
          );
        } catch (error) {
          if (error instanceof UpstreamError)
            throw new DomainError(
              error.status === 403 || error.status === 404
                ? "forbidden"
                : "invalid",
              error.status === 403 || error.status === 404
                ? "审批不属于选中的执行。"
                : "未能核对审批状态，请稍后重试。",
            );
          throw error;
        }
        const selected = records.threads[0];
        if (
          !selected ||
          selected.id !== targetThreadId ||
          (req.root_turn_id && selected.root_turn_id !== req.root_turn_id) ||
          !records.source_root_id ||
          !entry.roots.has(records.source_root_id)
        )
          throw new DomainError("forbidden", "审批不属于选中的执行。");
      }
      await recheck();
      if (read.isResolvedEvicted()) {
        this.removeFromCachedAttention(approvalId);
        return { status: "resolved", approval: null };
      }
      if (read.isInvalidated()) {
        throw new DomainError("conflict", "审批状态已变化，请稍后重试。");
      }
      const verified = { ...exact, fingerprint: approvalFingerprint(exact) };
      const reconciled = this.reconcileCachedApproval(
        approvalId,
        verified,
        read.seq,
        initialEndpointKey,
      );
      if (reconciled === null) return { status: "resolved", approval: null };
      return { status: "pending", approval: reconciled };
    } finally {
      read.finish();
    }
  }
  async toolScope(
    route: HostInvocation,
    allowDelegatedReader = false,
  ): Promise<ToolScope> {
    if (!this.platformAgentScope)
      throw new DomainError("forbidden", "Platform Agent 来源校验不可用。");
    const scope = await this.platformAgentScope(route, allowDelegatedReader);
    if (!scope.platform)
      throw new DomainError("forbidden", "工具调用未绑定到已授权的工作范围。");
    await this.verifyPlatformToolContext(
      route,
      scope.projectId,
      scope.delegatedReaderContextId,
    );
    return scope;
  }

  /** A verified Platform origin still has to bind to this Runtime Context. */
  async verifyPlatformToolContext(
    route: HostInvocation,
    projectId: string,
    delegatedOriginContextId?: string,
  ) {
    let expectedContextId = this.contextId(projectId);
    if (this.teamIdentity && projectId.startsWith("shprj_")) {
      if (!route.principal_id) {
        throw new DomainError(
          "forbidden",
          "工具调用缺少有效的共享成员身份。",
        );
      }
      const member =
        (await this.sharedMemberResolver?.byRuntimePrincipal(
          route.principal_id,
        )) ?? null;
      if (
        !member ||
        member.status !== "active" ||
        member.dialogueProjectId !== projectId
      ) {
        throw new DomainError(
          "forbidden",
          "工具调用未绑定到有效的共享成员工作范围。",
        );
      }
      const ownerProjectId =
        await this.sharedMemberResolver?.ownerSharedContextProjectId(
          member.ownerPrincipalId,
        );
      expectedContextId = this.contextId(ownerProjectId ?? projectId, false);
    }
    if ((delegatedOriginContextId ?? route.context_id) !== expectedContextId)
      throw new DomainError(
        "forbidden",
        "工具调用未绑定到此中心的已授权工作范围。",
      );
    if (!this.usesTrustedGateway) {
      // Current Runtime identity, not a Host-local outbox entry. This exact
      // read neither creates a Session nor claims membership on a cold Host.
      const identity = z
        .object({
          session_id: z.literal(route.session_id),
          context_id: z.literal(route.context_id),
          principal_id: z.literal(route.principal_id),
        })
        .safeParse(
          await this.request(
            `/api/sessions/${encodeURIComponent(route.session_id)}/principal`,
            "GET",
            undefined,
            localAccess,
            undefined,
            "json",
            true,
          ),
        );
      if (!identity.success)
        throw new DomainError(
          "forbidden",
          "Runtime 当前身份与执行发起身份不符。",
        );
    }
  }
  /** Runtime reads bytes under the active Job's route and permission profile;
   * Host never opens a Runtime path locally or creates an extra file grant. */
  async platformWorkspaceFile(
    route: HostInvocation,
    path: string,
    expectedSha256?: string,
    writeRoot?: string,
  ) {
    const read = async (sha256?: string) => {
      const scope = await this.toolScope(route);
      if (
        this.usesTrustedGateway &&
        this.principalId(scope.access.principalId) !== route.principal_id
      )
        throw new DomainError(
          "forbidden",
          "当前执行身份与工作区文件读取权限不匹配。",
        );
      const value = z
        .object({
          name: z.string().min(1).max(4096),
          target_id: z.literal(route.target_id),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          size_bytes: z
            .number()
            .int()
            .min(0)
            .max(32 * 1024 * 1024),
          data_base64: z.string().max(45 * 1024 * 1024),
        })
        .parse(
          await this.request(
            `/api/execution-jobs/${encodeURIComponent(route.job_id)}/workspace-file`,
            "POST",
            {
              tool_call_id: route.tool_call_id,
              path,
              sha256,
              write_root: writeRoot,
            },
            scope.access,
          ).catch((error: unknown) => {
            if (error instanceof UpstreamError && error.status === 403)
              throw new DomainError("forbidden", "当前任务无法读取此文件，请检查目录授权或文件版本。");
            throw error;
          }),
        );
      const bytes = Buffer.from(value.data_base64, "base64");
      if (
        bytes.length !== value.size_bytes ||
        createHash("sha256").update(bytes).digest("hex") !== value.sha256 ||
        (sha256 && sha256 !== value.sha256)
      )
        throw new DomainError(
          "conflict",
          "Workspace 文件字节或版本不匹配，未导入。",
        );
      await this.toolScope(route);
      return { name: value.name, bytes, sha256: value.sha256 };
    };
    const file = await read(expectedSha256);
    return {
      ...file,
      assertSource: async () => {
        await read(file.sha256);
      },
    };
  }

  /** Read the exact submitted input, not a model- or UI-selected substitute. */
  async platformToolInput(route: HostInvocation) {
    const scope = await this.toolScope(route);
    if (!scope.platform || !scope.inputId)
      throw new DomainError("forbidden", "执行未绑定到 Platform 原始输入。");
    const evidence = await resolveRuntimeInputEvidence(
      route,
      this.inputEvidenceReader(),
    );
    if (
      evidence.inputId !== scope.inputId ||
      evidence.projectId !== scope.projectId
    )
      throw new DomainError("forbidden", "原始输入与本次执行范围不符。");
    const source = platformSourceFromRuntimeRoot(
      evidence.inputEvent,
      route.session_id,
      scope.inputId,
      (authorId, eventPrincipalId) =>
        this.runtimePrincipalMatches(authorId, eventPrincipalId),
    );
    if (
      !source ||
      source.projectId !== scope.projectId ||
      source.author.actantId !== evidence.claimedActantId
    )
      throw new DomainError("forbidden", "原始输入的持久来源记录不可验证。");
    const request = z
      .object({
        request: z.object({
          message: z.object({ content: z.object({ value: z.unknown() }) }),
        }),
      })
      .parse(evidence.inputEvent.payload.session_io).request;
    const input = z
      .object({
        input_id: z.literal(scope.inputId),
        workspace_id: z.literal(scope.projectId),
        author_actant_id: z.literal(source.author.actantId),
      })
      .passthrough()
      .parse(storedDataValue(request.message.content.value, { nodes: 0 }));
    // Recheck current identity/membership after the read; no local delivery or
    // view selection substitutes for the immutable, authenticated input.
    await this.toolScope(route);
    return {
      ...input,
      conversation_id: source.conversationId,
      ...(source.channelOrigin ? { channelOrigin: source.channelOrigin } : {}),
      // Runtime resources have their own transport locator shape. Host domain
      // operations consume the exact, persisted Client attachment references,
      // not a model-selected hash or a transport resource masquerading as one.
      ...(source.attachments?.length
        ? { attachments: source.attachments }
        : {}),
    };
  }
  /** Check this Host's already-owned delivery. Runtime still owns the actual
   * execution; no other Host recovers or takes over this local outbox. Saved
   * domain receipts do not use this gate because replay is not a new write. */
  async assertPlatformInputActive(inputId: string) {
    const delivery = this.state.deliveries.find(
      (item) => item.inputId === inputId && !!item.platformSource,
    );
    if (
      !delivery ||
      !["sending", "running"].includes(delivery.state) ||
      delivery.cancelRequested
    )
      throw new DomainError(
        "forbidden",
        "本次输入未获准继续读取或写入，停止后的迟到结果不能写入。",
      );
  }
  async publicUnderstanding(
    route: HostInvocation,
    scope: ToolScope,
    revision: number,
  ) {
    await this.toolScope(route);
    const preferredFrameId = `morphz-public-${scope.projectId}`;
    const legacyFrameId = `mw-public-${scope.projectId}`;
    const view = z
      .object({
        context_id: z.literal(route.context_id),
        active_session_id: z.literal(route.session_id),
        state: z.object({
          frames: z.array(
            z.object({
              id: z.string(),
              body: z.string(),
              revision: z.number().int(),
              updated_version: z.number().int(),
            }),
          ),
          retired: z.array(z.string()),
          retiring: z.record(z.string(), z.unknown()).default({}),
        }),
      })
      .parse(
        await this.request(
          `/api/sessions/${route.session_id}/context`,
        ),
      );
    const frame =
      view.state.frames.find((f) => f.id === preferredFrameId) ??
      view.state.frames.find((f) => f.id === legacyFrameId);
    const frameId = frame?.id ?? preferredFrameId;
    if (
      !frame ||
      frame.revision !== revision ||
      view.state.retired.includes(frameId) ||
      view.state.retiring[frameId]
    )
      throw new DomainError(
        "conflict",
        "公开认知帧尚未提交、已变化或已退役。请先完成上下文事务，再发布当前版本。",
      );
    if (frame.body.length > 30000)
      throw new DomainError("invalid", "公开摘要超过长度限制。");
    let body: string;
    try {
      body = publicSummary(frame.body);
    } catch {
      throw new DomainError(
        "invalid",
        '公开认知帧需包含 (public-summary "面向用户的 Markdown 摘要")，不能发布内部结构或推理。',
      );
    }
    return {
      body,
      frameId,
      frameRevision: frame.revision,
      mindVersion: frame.updated_version,
    };
  }
  private fetchRuntime(...args: Parameters<typeof fetch>) {
    return (this.host.request ?? globalThis.fetch)(...args);
  }
  private async runtimeFetch(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await this.fetchRuntime(url, init);
    } catch (error) {
      throw new RuntimeTransportError(error);
    }
  }

  private async runtimeReadUnavailable(error: unknown): Promise<boolean> {
    if (
      !(error instanceof RuntimeTransportError) &&
      !(
        error instanceof UpstreamError &&
        (error.status === 401 ||
          error.status === 403 ||
          (error.status >= 500 && error.status <= 599))
      )
    )
      return false;
    this.rememberReadFailure("conversation-history", error);
    try {
      this.host.reportFailure?.("runtime.conversation-history", error);
    } catch {}
    // A slow data query/5xx is not a health receipt. Confirm transport health
    // independently on failure only; never erase all current work because one
    // authorized history read failed, or claim that history is fresh.
    if (error instanceof UpstreamError && [401, 403].includes(error.status)) {
      this.state.connected = false;
      this.state.error = error.message;
    } else {
      await this.confirmHealthAfterReadFailure();
    }
    return true;
  }
  private healthConfirmation?: Promise<void>;
  private completeTrustedGatewayUpgrade(): Promise<void> {
    if (!this.pendingTrustedGatewayUpgrade) return Promise.resolve();
    return (this.trustedGatewayUpgrade ??= (async () => {
      const sessionIds = new Set<string>(Object.keys(this.state.sessions));
      if (this.platformSessionCandidates) {
        try {
          const candidates = await this.platformSessionCandidates(localAccess);
          const projects = new Set<string>();
          for (const candidate of candidates.slice(0, 100)) {
            projects.add(candidate.projectId);
            sessionIds.add(
              this.objectSessionId(
                candidate.projectId,
                candidate.conversationId,
                candidate.sharedDefault,
              ),
            );
          }
          for (const projectId of [...projects].slice(0, 50)) {
            sessionIds.add(this.platformTaskSessionId(projectId));
          }
        } catch {
          // Best-effort candidate expansion; state.sessions still claimed below.
        }
      }
      const principals = ["morphz-service", localAccess.principalId];
      for (const sessionId of [...sessionIds].slice(0, 150)) {
        for (const principal of principals) {
          const claim = await this.runtimeFetch(
            `${this.config.url}/api/sessions/${encodeURIComponent(sessionId)}/principal`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${this.config.token}`,
                "Content-Type": "application/json",
                "X-Morphz-Principal": this.principalId(principal),
              },
              redirect: "error",
              signal: AbortSignal.timeout(8000),
            },
          );
          if (claim.status === 404) break;
          if (!claim.ok) throw new UpstreamError(claim.status);
        }
        const entry = this.state.sessions[sessionId];
        if (entry) entry.runtimePrincipalId = this.principalId("morphz-service");
      }
      this.state.identityMode = "trusted_gateway";
      this.pendingTrustedGatewayUpgrade = false;
      this.save();
    })().finally(() => {
      this.trustedGatewayUpgrade = undefined;
    }));
  }
  private confirmHealthAfterReadFailure() {
    return (this.healthConfirmation ??= (async () => {
      try {
        const status =
          this.usesTrustedGateway && !this.hasOwnerOperatorAdmin
            ? (await this.observedRead("status", "/api/sessions"), null)
            : z
                .object({ model: z.string() })
                .parse(await this.observedRead("status", "/api/admin/status"));
        this.state.connected = true;
        this.state.error = "";
        if (status) this.syncObservedModel(status.model);
      } catch (error) {
        this.state.connected = false;
        this.state.error =
          error instanceof Error ? error.message : "Runtime 不可用。";
      }
    })().finally(() => {
      this.healthConfirmation = undefined;
    }));
  }

  private async request(
    path: string,
    method = "GET",
    body?: unknown,
    access = this.actor(),
    binary?: { bytes: Buffer; offset: number },
    responseType: "json" | "bytes" = "json",
    readOnlySession = false,
  ): Promise<unknown> {
    // Internal reconciliation must use the original Human's read authority,
    // but must never reclaim membership as a side effect of a read. This is
    // not an option in a public request/SDK DTO; ordinary calls keep claiming.
    if (readOnlySession && (method !== "GET" || body !== undefined || binary))
      throw new Error("只读 Runtime 核对不能执行写入。");
    const useOperatorAdmin =
      this.hasOwnerOperatorAdmin &&
      (path === "/api/admin" || path.startsWith("/api/admin/"));
    const sendDelegatedOperatorToken =
      !useOperatorAdmin &&
      this.hasOwnerOperatorAdmin &&
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId &&
      ((method === "PATCH" && path === "/api/principal/policy") ||
        (method === "POST" &&
          path.endsWith("/io/messages") &&
          Boolean(
            body &&
              typeof body === "object" &&
              "activation" in body &&
              ((body as { activation?: { permission_mode?: unknown } }).activation
                ?.permission_mode ||
                requestRoots(body as Record<string, unknown>).length),
          )));
    if (this.pendingTrustedGatewayUpgrade && !useOperatorAdmin)
      await this.completeTrustedGatewayUpgrade();
    if (this.isTeamWorkspace && access.principalId !== "morphz-service") {
      if (access.principalId.startsWith("collab_")) {
        const collab = await this.collaboratorResolver?.byPrincipal(
          access.principalId,
        );
        if (!collab)
          throw new DomainError("forbidden", "协作者身份已失效或已撤销。");
        this.cachedCollaboratorNames.set(collab.principalId, collab.name);
      } else if (!this.identity!.allows(access)) {
        throw new DomainError("forbidden", "Runtime 调用身份已撤销。");
      }
    }
    const id = /^\/api\/sessions\/([^/?]+)/.exec(path)?.[1],
      session = id ? this.state.sessions[id] : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${useOperatorAdmin ? this.config.operatorToken! : this.config.token}`,
      "Content-Type": binary ? "application/octet-stream" : "application/json",
      ...(binary ? { "X-Morphz-Upload-Offset": String(binary.offset) } : {}),
      ...(!useOperatorAdmin ? this.principalHeaders(access) : {}),
    };
    // Only the center can assert this mapping. A browser never supplies a Runtime identity.
    // Claiming is idempotent and rechecked on every request, including after revocation.
    if (
      this.usesTrustedGateway &&
      !useOperatorAdmin &&
      !readOnlySession &&
      session?.runtimePrincipalId &&
      access.principalId !== "morphz-service" &&
      !(method === "POST" && path === `/api/sessions/${id}/principal`)
    ) {
      const claim = await this.runtimeFetch(
        `${this.config.url}/api/sessions/${id}/principal`,
        {
          method: "POST",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
      );
      if (!claim.ok) throw new UpstreamError(claim.status);
    }
    // Only the input POST needs delegated authority. A membership claim
    // and all ordinary requests keep their gateway-only credentials.
    const response = await this.runtimeFetch(this.config.url + path, {
      method,
      headers: sendDelegatedOperatorToken
        ? { ...headers, "X-Morphz-Operator-Token": this.config.operatorToken! }
        : headers,
      body: binary
        ? new Uint8Array(binary.bytes)
        : body === undefined
          ? undefined
          : JSON.stringify(body),
      signal: AbortSignal.timeout(
        responseType === "bytes"
          ? 30000
          : method === "POST" &&
              (path.endsWith("/io/messages") || path.endsWith("/messages"))
            ? 20000
            : 8000,
      ),
      redirect: "error",
    });
    if (!response.ok) {
      if (path.endsWith("/io/messages")) {
        const error = (await response.json().catch(() => null)) as {
          error?: { code?: string };
        } | null;
        const code = error?.error?.code;
        if (code === "unsupported_activation_mode")
          throw new UpstreamError(
            response.status,
            "当前 Runtime 不支持这种输入方式；补充未送达，草稿已保留。请更新 Runtime 后重试。",
          );
        if (
          response.status === 404 ||
          code === "unsupported_io_version" ||
          code === "unsupported_format"
        ) {
          const format = z
            .object({
              message: z.object({
                format: z.object({ id: z.string(), version: z.string() }),
              }),
            })
            .safeParse(body);
          const reading =
            format.success &&
            format.data.message.format.id === "morphz.application.input" &&
            ["8", "9"].includes(format.data.message.format.version);
          throw new UpstreamError(
            response.status,
            reading
              ? `Runtime 尚未加载阅读消息格式（v${format.success ? format.data.message.format.version : ""}）。请让 Runtime 加载当前 Desktop 的应用配置；只重开阅读页无效。问题和阅读位置已保留，加载后点击「重试发送」，无需重新提问。`
              : "当前 Morphz Runtime 尚未启用结构化工作消息，或未加载所需应用格式。请更新并启用 session-io；原输入已保留，不会转成提示词重发。",
          );
        }
        if (
          code === "projection_budget_exceeded" ||
          code === "message_limit_exceeded"
        )
          throw new UpstreamError(
            response.status,
            "输入超过当前 Runtime 的结构化消息预算。原输入已保留；请将大段资料保存为对象后引用。",
          );
      }
      throw new UpstreamError(response.status);
    }
    if (responseType === "bytes") {
      const limit = maxVideoAttachmentBytes;
      if (Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        throw new Error("Runtime 消息附件超过大小限制。");
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Runtime 消息附件没有字节内容。");
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read().catch((error) => {
            throw new RuntimeTransportError(error);
          });
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new Error("Runtime 消息附件超过大小限制。");
          chunks.push(Buffer.from(value));
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
      return {
        mime: response.headers.get("content-type")?.split(";")[0] ?? "",
        bytes: Buffer.concat(chunks, size),
      };
    }
    try {
      return await response.json();
    } catch (error) {
      // fetch resolves at headers, not when the response body is complete.
      // An interrupted body is a transport failure too: preserve authorized
      // Platform state instead of treating a read as a failed save. Never
      // replay a write here; its existing durable command controls retry.
      if (error instanceof SyntaxError) throw error;
      throw new RuntimeTransportError(error);
    }
  }
  async models(includeSources = true) {
    const raw = z
      .object({
        model: z.string().optional(),
        models: z.array(z.string()).optional(),
        model_options: z.array(modelOptionSchema).optional(),
        reasoning_effort: reasoningEffortSchema.nullable().optional(),
      })
      .passthrough()
      .parse(await this.request("/api/admin/inference"));
    this.syncObservedModel(raw.model);
    const catalog: ModelCatalog = {
      current: raw.model ?? this.state.model,
      options:
        raw.model_options ??
        (raw.models ?? []).map((id) => ({ id, label: id })),
      reasoning: {
        current: raw.reasoning_effort ?? null,
        levels: reasoningEffortSchema.options,
      },
    };
    // Provider configuration is optional metadata. Only names cross this boundary;
    // never forward keys, endpoints, headers or credential references to the UI.
    if (includeSources) {
      try {
        const providers = z
          .object({
            provider_instances: z.record(
              z.string(),
              z.object({ accounts: z.array(z.string()).default([]) }),
            ),
            auth_accounts: z.record(
              z.string(),
              z.object({
                config: z.object({ label: z.string().nullable().optional() }),
                effective_enabled: z.boolean(),
                oauth: z.boolean(),
                authenticated: z.boolean(),
              }),
            ),
            model_routes: z.record(
              z.string(),
              z.object({
                candidates: z.array(
                  z.object({
                    provider: z.string(),
                    account: z.string().nullable().optional(),
                  }),
                ),
              }),
            ),
          })
          .parse(await this.request("/api/admin/providers"));
        catalog.options = catalog.options.map((option) => {
          const names = new Set<string>();
          for (const candidate of providers.model_routes[option.id]
            ?.candidates ?? []) {
            const accounts = candidate.account
              ? [candidate.account]
              : (providers.provider_instances[candidate.provider]?.accounts ??
                []);
            for (const id of accounts) {
              const account = providers.auth_accounts[id];
              if (
                account?.effective_enabled &&
                (!account.oauth || account.authenticated)
              )
                names.add(account.config.label?.trim() || candidate.provider);
            }
          }
          return names.size ? { ...option, sources: [...names] } : option;
        });
      } catch {
        /* Older or restricted Runtime: keep the authoritative model catalog. */
      }
    }
    return catalog;
  }
  async inspectConnection(signal?: AbortSignal) {
    const details = await inspectRuntimeConnection(
      this.config,
      signal,
      this.usesTrustedGateway
        ? this.principalId("morphz-service")
        : undefined,
      (...args) => this.fetchRuntime(...args),
      !this.isTeamWorkspace &&
        (Boolean(this.host.allowCloudOwnerModelSettings) ||
          this.hasOwnerOperatorAdmin),
    );
    // Diagnostics report the sampled model, but must not commit bridge state
    // (including pending deliveries) or race a newer catalog/settings update.
    // Tick, models() and modelSettings own default-model synchronization.
    return {
      ...details,
      ...(this.lastReadFailure
        ? { lastReadFailure: { ...this.lastReadFailure } }
        : {}),
    };
  }
  validateConnection(config: RuntimeConfig) {
    if (
      config.url !== this.config.url ||
      config.namespace !== this.config.namespace ||
      config.identityMode !== this.config.identityMode
    )
      throw new DomainError(
        "conflict",
        "连接与原会话不匹配，原连接没有被替换。",
      );
  }
  updateConnection(config: RuntimeConfig) {
    this.validateConnection(config);
    // Keep the bridge, feeds, Sessions and durable delivery identities intact.
    this.config = config;
  }
  async validateModel(model: string) {
    return this.validateInference(model);
  }
  async validateInference(model?: string, effort?: ReasoningEffort) {
    const catalog = await this.models(false);
    if (model && !catalog.options.some((option) => option.id === model))
      throw new DomainError(
        "invalid",
        "所选模型当前不可用，请重新选择；草稿已保留。",
      );
    if (effort && !reasoningLevels(catalog, model ?? "").includes(effort))
      throw new DomainError(
        "invalid",
        "所选模型不支持此推理强度，请重新选择；草稿已保留。",
      );
  }
  private deliveryView(
    delivery: StoredDelivery,
  ): ConversationRuntime["deliveries"][number] {
    const {
      inputId,
      state,
      error,
      rootId,
      sessionId,
      cancelRequested,
      supplement,
      rejection,
      handoff,
    } = delivery;
    return {
      inputId,
      state,
      error,
      ...(handoff ? { handoff } : {}),
      ...(supplement ? { supplement } : {}),
      ...(rejection ? { rejection } : {}),
      retryable: state === "failed" && !rootId && !rejection,
      cancelRequested,
      cancellable:
        !supplement &&
        !cancelRequested &&
        (state === "queued" ||
          (state === "running" &&
            !!this.state.sessions[sessionId]?.turnControl)),
    };
  }

  private reconcileAcceptedDelivery(
    delivery: StoredDelivery,
    eventId: string,
    terminalOutcome?:
      | { state: "completed" }
      | { state: "cancelled" }
      | { state: "failed"; error: string },
  ): boolean {
    if (!delivery.platformSource) return false;
    if (isDirectedContinuation(delivery.platformSource.continuation)) {
      if (!delivery.acceptedEventId) {
        delivery.acceptedEventId = eventId;
        delivery.supplement = "delivered";
        delivery.rejection = undefined;
        delivery.state = "completed";
        delivery.error = null;
        this.save(delivery);
        return true;
      }
      return false;
    }
    if (!delivery.rootId) {
      delivery.rootId = eventId;
      delivery.rejection = undefined;
      delivery.cancelRequested = false;
      if (terminalOutcome) {
        delivery.state = terminalOutcome.state;
        delivery.error =
          terminalOutcome.state === "failed" ? terminalOutcome.error : null;
      } else {
        delivery.state = "running";
        delivery.error = null;
      }
      this.save(delivery);
      this.commitPreTurnSnapshots(delivery, eventId);
      if (terminalOutcome) {
        this.capturePostTurnCheckpointsForDelivery(delivery);
      }
      return true;
    }
    if (
      delivery.rootId === eventId &&
      delivery.state === "running" &&
      terminalOutcome
    ) {
      delivery.cancelRequested = false;
      delivery.state = terminalOutcome.state;
      delivery.error =
        terminalOutcome.state === "failed" ? terminalOutcome.error : null;
      this.save(delivery);
      this.capturePostTurnCheckpointsForDelivery(delivery);
      return true;
    }
    return false;
  }

  private findDeliveryByInputId(inputId: string): StoredDelivery | undefined {
    const list = this.state.deliveries;
    const hit = this.deliveriesByInputId.get(inputId);
    if (
      hit &&
      list[hit.index] === hit.delivery &&
      hit.delivery.inputId === inputId
    ) {
      return hit.delivery;
    }
    if (
      this.deliveriesIndexedArray !== list ||
      this.deliveriesIndexedLength > list.length ||
      hit !== undefined
    ) {
      this.deliveriesByInputId.clear();
      for (let index = 0; index < list.length; index++) {
        const delivery = list[index]!;
        this.deliveriesByInputId.set(delivery.inputId, { delivery, index });
      }
      this.deliveriesIndexedArray = list;
      this.deliveriesIndexedLength = list.length;
    } else if (this.deliveriesIndexedLength < list.length) {
      for (let index = this.deliveriesIndexedLength; index < list.length; index++) {
        const delivery = list[index]!;
        this.deliveriesByInputId.set(delivery.inputId, { delivery, index });
      }
      this.deliveriesIndexedLength = list.length;
    }
    const refreshed = this.deliveriesByInputId.get(inputId);
    if (
      refreshed &&
      list[refreshed.index] === refreshed.delivery &&
      refreshed.delivery.inputId === inputId
    ) {
      return refreshed.delivery;
    }
    return undefined;
  }

  private platformReadDeliveries(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    grant: PlatformReadGrant,
  ) {
    const readableProjects = new Set(grant.projectIds);
    return this.state.deliveries.filter((delivery) => {
      const source = delivery.platformSource;
      return (
        !!source &&
        this.platformSourceReadable(
          source,
          scope,
          access,
          grant,
          readableProjects,
        )
      );
    });
  }

  private platformSourceReadable(
    source: PlatformInputSource,
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    grant: PlatformReadGrant,
    readableProjects: ReadonlySet<string> = new Set(grant.projectIds),
  ) {
    if (!readableProjects.has(source.projectId)) return false;
    if (!grant.personalDefault)
      return (
        source.projectId === scope.projectId &&
        source.conversationId === scope.conversationId
      );
    if (source.author.principalId !== access.principalId) return false;
    return (
      source.conversationId === scope.conversationId ||
      (!this.teamIdentity && source.conversationId === source.projectId)
    );
  }

  /** A durable public-output fact is the only safe source for an incomplete
   * stream quote. Live deltas alone are not persisted and cannot be cited. */
  private async platformOutputRoot(
    sessionId: string,
    rootId: string,
    access: AccessContext,
  ): Promise<RuntimeEvent | null> {
    if (!rootId || rootId.length > 256) return null;
    try {
      const raw = await this.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(rootId)}`,
        "GET",
        undefined,
        access,
        undefined,
      );
      return z.object({ event: eventSchema }).parse(raw).event;
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
  }

  private async platformPublicOutput(
    sessionId: string,
    rootId: string,
    attemptId: string,
    access: AccessContext,
  ): Promise<{ createdAt: string; text: string } | null> {
    if (!attemptId || attemptId.length > 256) return null;
    let response: unknown;
    try {
      response = await this.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(`model_public_output_${attemptId}`)}`,
        "GET",
        undefined,
        access,
        undefined,
      );
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
    const { event, input_event } = z
      .object({ event: eventSchema, input_event: eventSchema.nullable() })
      .parse(response);
    const createdAt = payloadString(event, "first_visible_at");
    const text = payloadString(event, "text");
    if (
      internalModelOutput(
        event,
        await this.platformOutputRoot(
          sessionId,
          payloadString(event, "root_turn_id") ?? "",
          access,
        ),
      )
    )
      return null;
    if (
      event.topic !== "runtime/model_public_output" ||
      (payloadString(event, "publication_key") ??
        payloadString(event, "attempt_id")) !== attemptId ||
      input_event?.id !== rootId ||
      !createdAt ||
      !Number.isFinite(Date.parse(createdAt)) ||
      !text
    )
      return null;
    return { createdAt, text };
  }

  /** A progress Event may finish seconds after its words first appeared.
   * Use the same authenticated publication as live rendering; its timestamp
   * must not change when a stream becomes immutable or another Host reads it.
   * Provider-recovery notices and non-streamed progress keep their own time. */
  private async platformProgressCreatedAt(
    sessionId: string,
    inputRootId: string,
    event: RuntimeEvent,
    access: AccessContext,
  ): Promise<string> {
    if (event.topic !== "chat/progress" || providerRecoveryFromEvent(event))
      return event.timestamp;
    const attemptId =
      payloadString(event, "publication_key") ??
      payloadString(event, "model_attempt_id") ??
      payloadString(event, "attempt_id");
    if (!attemptId) return event.timestamp;
    const output = await this.platformPublicOutput(
      sessionId,
      inputRootId,
      attemptId,
      access,
    );
    return output?.createdAt ?? event.timestamp;
  }

  private async readPlatformTimelineEntry(
    sessionId: string,
    entryId: string,
    access: AccessContext,
  ) {
    let response: unknown;
    try {
      response = await this.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/timeline/entries/${encodeURIComponent(entryId)}`,
        "GET",
        undefined,
        access,
        undefined,
      );
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
    const { entry } = z
      .object({ entry: sessionTimelineItemSchema })
      .parse(response);
    return entry.entry_id === entryId ? entry : null;
  }

  /** A selection is a reference to a visible message, not a request for its
   * original text. The exact timeline entry already proves the owning input,
   * including for a stream that has since finished or been interrupted. */
  async canReferencePlatformMessage(
    source: Pick<
      Extract<TextQuoteSource, { kind: "message" }>,
      "projectId" | "conversationId" | "messageId" | "inputId"
    >,
    access: AccessContext,
  ): Promise<boolean> {
    const { projectId, conversationId, messageId, inputId } = source;
    const scope = { projectId, conversationId };
    const entryId = quotedMessageId(messageId);
    const publication = entryId.startsWith("publication:");
    if (inputId && (messageId === inputId || !publication)) {
      // An outbox input need not have a timeline row yet. Native event IDs
      // (including progress) also have an existing, scoped point resolver.
      const match = await this.platformMessageSource(
        scope,
        access,
        messageId,
        inputId,
      );
      return (
        match?.id === messageId &&
        match.inputId === inputId &&
        match.projectId === projectId &&
        match.conversationId === conversationId
      );
    }
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    const grant = await authorize(scope, access);
    const sessionId = this.objectSessionId(
      projectId,
      conversationId,
      grant.personalDefault,
    );
    const item = await this.readPlatformTimelineEntry(sessionId, entryId, access);
    if (!item || internalModelOutput(item.event, item.root_event)) return false;
    if (
      publication &&
      (!item.attempt_id || entryId !== `publication:${item.attempt_id}`)
    )
      return false;
    const current = await authorize(scope, access);
    if (current.personalDefault !== grant.personalDefault) return false;
    const origin = this.platformTimelineOrigin(
      item,
      sessionId,
      scope,
      access,
      current,
    );
    return (
      !!origin &&
      (!inputId || origin.inputId === inputId) &&
      origin.source.projectId === projectId &&
      origin.source.conversationId === conversationId
    );
  }

  /** Resolve the stable publication at Runtime's exact timeline key. Its
   * authenticated input may differ from a Goal's synthetic execution root. */
  private async platformPublicationEvent(
    sessionId: string,
    rootId: string,
    attemptId: string,
    access: AccessContext,
  ): Promise<{
    event: RuntimeEvent;
    createdAt: string;
    acceptedCreatedAts: string[];
  } | null> {
    if (!attemptId || attemptId.length > 256) return null;
    const entry = await this.readPlatformTimelineEntry(
      sessionId,
      `publication:${attemptId}`,
      access,
    );
    if (
      !entry ||
      internalModelOutput(entry.event, entry.root_event) ||
      entry.attempt_id !== attemptId ||
      entry.input_event?.id !== rootId ||
      !entry.final_event ||
      !["reply", "error"].includes(entry.display_kind)
    )
      return null;
    const output = await this.platformPublicOutput(
      sessionId,
      rootId,
      attemptId,
      access,
    );
    const createdAt = entry.event.topic === "runtime/dialogue_interrupted"
      ? entry.visible_at : output?.createdAt ?? entry.event.timestamp;
    const acceptedCreatedAts = [
      ...new Set(
        [output?.createdAt, entry.visible_at, entry.event.timestamp].filter(
          (value): value is string => typeof value === "string" && !!value,
        ),
      ),
    ];
    return {
      event: entry.event,
      createdAt,
      acceptedCreatedAts,
    };
  }

  /** A second Host can cite an accepted input without opening the sending
   * Host's private delivery database. Runtime proves the immutable root and
   * Platform rechecks current membership after both exact Event reads. */
  private async remotePlatformMessageSource(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    messageId: string,
    inputId: string,
    authorize: NonNullable<typeof this.authorizePlatformRead>,
    acceptedCreatedAt?: string,
  ) {
    const grant = await authorize(scope, access);
    const sessionId = this.objectSessionId(
      scope.projectId,
      scope.conversationId,
      grant.personalDefault,
    );
    const readSourcedEvent = async (path: string) => {
      try {
        const response = await this.request(
          path,
          "GET",
          undefined,
          access,
          undefined,
        );
        return z
          .object({ event: eventSchema, input_event: eventSchema.nullable() })
          .parse(response);
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404) return null;
        throw error;
      }
    };
    const rootResponse = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages/by-client-id/${encodeURIComponent(inputId)}`,
      "GET",
      undefined,
      access,
      undefined,
    ).catch((error: unknown) => {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    });
    const root = rootResponse
      ? z.object({ event: eventSchema }).parse(rootResponse).event
      : null;
    if (!root) return null;
    const source = platformSourceFromRuntimeRoot(
      root,
      sessionId,
      inputId,
      (authorId, eventPrincipalId) =>
        this.runtimePrincipalMatches(authorId, eventPrincipalId),
    );
    if (
      !source ||
      source.body === undefined ||
      source.sharedDefault !== grant.personalDefault ||
      !this.platformSourceReadable(source, scope, access, grant)
    )
      return null;
    let createdAt = source.createdAt;
    let text = authoredMessageText({
      body: source.body,
      textQuotes: source.textQuotes,
    }).text;
    if (messageId !== inputId) {
      const streamAttemptId = messageId.startsWith("stream:")
        ? messageId.slice("stream:".length)
        : null;
      if (streamAttemptId) {
        const snapshot = await this.platformPublicOutput(
          sessionId,
          root.id,
          streamAttemptId,
          access,
        );
        if (snapshot) {
          createdAt = snapshot.createdAt;
          text = snapshot.text;
        } else {
          const publication = await this.platformPublicationEvent(
            sessionId,
            root.id,
            streamAttemptId,
            access,
          );
          if (publication?.event.topic !== "runtime/dialogue_interrupted")
            return null;
          if (
            internalModelOutput(
              publication.event,
              await this.platformOutputRoot(
                sessionId,
                payloadString(publication.event, "root_turn_id") ?? "",
                access,
              ),
            )
          )
            return null;
          const published = payloadString(publication.event, "text");
          if (!published) return null;
          const expectedMicros = acceptedCreatedAt
            ? isoTimeMicros(acceptedCreatedAt)
            : null;
          createdAt =
            acceptedCreatedAt &&
            expectedMicros !== null &&
            publication.acceptedCreatedAts.some(
              (ts) => isoTimeMicros(ts) === expectedMicros,
            )
              ? acceptedCreatedAt
              : publication.createdAt;
          text = published;
        }
      } else {
        const attemptId = messageId.startsWith("publication:")
          ? messageId.slice("publication:".length)
          : null;
        const publication = attemptId
          ? await this.platformPublicationEvent(
              sessionId,
              root.id,
              attemptId,
              access,
            )
          : null;
        const sourced =
          !attemptId && !publication
            ? await readSourcedEvent(
                `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(messageId)}`,
              )
            : null;
        const event = publication?.event ?? sourced?.event;
        if (!event) return null;
        if (
          internalModelOutput(
            event,
            await this.platformOutputRoot(
              sessionId,
              payloadString(event, "root_turn_id") ?? "",
              access,
            ),
          )
        )
          return null;
        const kind = [
          "chat/reply",
          "chat/outbound_message",
          "chat/progress",
          "chat/runtime_error",
          "session/io_state",
          "runtime/response_protocol_fused",
          "runtime/dialogue_interrupted",
        ].includes(event.topic);
        const published =
          payloadString(event, "text") ??
          payloadString(event, "error") ??
          payloadString(event, "message");
        if (
          !kind ||
          (!publication &&
            (event.id !== messageId || sourced?.input_event?.id !== root.id)) ||
          !published
        )
          return null;
        const expectedMicros = acceptedCreatedAt
          ? isoTimeMicros(acceptedCreatedAt)
          : null;
        createdAt =
          (acceptedCreatedAt &&
          expectedMicros !== null &&
          publication?.acceptedCreatedAts.some(
            (ts) => isoTimeMicros(ts) === expectedMicros,
          )
            ? acceptedCreatedAt
            : publication?.createdAt) ??
          (await this.platformProgressCreatedAt(
            sessionId,
            root.id,
            event,
            access,
          ));
        text = published;
      }
    }
    if (
      !this.platformSourceReadable(
        source,
        scope,
        access,
        await authorize(scope, access),
      )
    )
      return null;
    return {
      id: messageId,
      inputId,
      projectId: source.projectId,
      conversationId: source.conversationId,
      createdAt,
      text,
    };
  }

  /** Recover timer links even if this client missed the entire live interval.
   * Ask the indexed schedule directory for one metadata page only. Never walk
   * a context history on behalf of a conversation. Older observed links can
   * still be resolved directly via the authorized Session endpoint.
   */
  private async timerReferenceHints(
    inputs: PlatformConversationHistory["inputs"],
    access: AccessContext,
    proofs: ReadonlyMap<string, { eventId: string }>,
  ) {
    const result = new Map<string, string[]>();
    if (!this.canAuthorizeRequestApproval || !inputs.length) return result;
    const roots = new Map<string, string>();
    let contextId: string | undefined;
    for (const input of inputs) {
      if (
        input.author.principalId !== access.principalId ||
        input.author.actantId !== access.actantId
      )
        continue;
      const event = proofs.get(input.id);
      if (!event) continue;
      const context = this.contextId(input.projectId);
      if (contextId && contextId !== context) continue;
      contextId = context;
      roots.set(event.eventId, input.id);
    }
    if (!contextId) return result;
    try {
      const page = z
        .object({
          context_id: z.literal(contextId),
          schedules: z
            .array(
              z.object({
                id: z.string(),
                source_turn_id: z.string(),
                not_before: z.string().nullish(),
                interval_seconds: z.number().nullish(),
              }),
            )
            .max(200),
        })
        .parse(
          await this.request(
            `/api/admin/contexts/${encodeURIComponent(contextId)}/scheduler?collection=schedules&include_terminal=true&include_job_details=false&limit=200`,
          ),
        );
      for (const record of page.schedules) {
        const inputId = roots.get(record.source_turn_id);
        if (!inputId || (!record.not_before && !record.interval_seconds))
          continue;
        const ids = result.get(inputId) ?? [];
        ids.push(record.id);
        result.set(inputId, ids);
      }
    } catch {
      // Directory access is optional. Missing read scope must not break the
      // message stream, or cause us to invent a schedule from message text.
    }
    return result;
  }

  async referenceScheduleInput(
    scheduleId: string,
    inputId: string | undefined,
    access: AccessContext,
  ) {
    if (!inputId) return null;
    const entry = this.store.runtimeInputLocation(inputId);
    const admission = this.store.runtimeInputAdmission(inputId);
    if (
      !entry?.rootId ||
      !entry.sessionId ||
      admission?.principal_id !== access.principalId ||
      admission.actant_id !== access.actantId ||
      !(await this.referenceOrigin(inputId, access))
    )
      return null;
    if (
      entry.sessionId !==
      this.objectSessionId(
        entry.projectId,
        entry.conversationId,
        !!entry.sharedDefault,
      )
    )
      return null;
    const schedule = z
      .object({
        id: z.string(),
        source_turn_id: z.string(),
        thread_id: z.string(),
        intent: z.string(),
        revision: z.number().int().positive(),
        status: z.enum([
          "queued",
          "paused",
          "cancelled",
          "completed",
          "dispatched",
        ]),
        not_before: z.string().nullable(),
        interval_seconds: z.number().int().positive().nullable(),
        created_at: z.string(),
        updated_at: z.string(),
        dependency_thread_ids: z.array(z.string()),
      })
      .parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(entry.sessionId)}/schedules/${encodeURIComponent(scheduleId)}`,
          "GET",
          undefined,
          access,
          undefined,
          "json",
          true,
        ),
      );
    if (
      schedule.id !== scheduleId ||
      (!schedule.not_before && !schedule.interval_seconds)
    )
      return null;
    let internalContinuation = false;
    if (schedule.source_turn_id !== entry.rootId) {
      if (!this.canAuthorizeRequestApproval) return null;
      const expectedContextId = this.contextId(entry.projectId);
      try {
        const thread = z
          .object({
            snapshot: z.object({
              thread: z.object({
                id: z.string(),
                session_id: z.string(),
                context_id: z.string(),
                root_turn_id: z.string(),
                initiating_principal_id: z.string(),
              }),
            }),
          })
          .parse(
            await this.request(
              `/api/sessions/${encodeURIComponent(entry.sessionId)}/threads/${encodeURIComponent(schedule.thread_id)}`,
              "GET",
              undefined,
              access,
              undefined,
              "json",
              true,
            ),
          ).snapshot.thread;
        const principalMatches = this.usesTrustedGateway
          ? this.runtimePrincipalMatches(
              access.principalId,
              thread.initiating_principal_id,
            )
          : thread.initiating_principal_id === access.principalId;
        if (
          thread.id !== schedule.thread_id ||
          thread.session_id !== entry.sessionId ||
          thread.context_id !== expectedContextId ||
          !principalMatches ||
          schedule.source_turn_id !== thread.root_turn_id
        )
          return null;
        const page = z
          .object({
            context_id: z.literal(expectedContextId),
            schedules: z
              .array(
                z.object({
                  thread_id: z.string(),
                  source_turn_id: z.string(),
                }),
              )
              .max(200),
          })
          .parse(
            await this.request(
              `/api/admin/contexts/${encodeURIComponent(expectedContextId)}/scheduler?collection=schedules&include_terminal=true&include_job_details=false&limit=200`,
            ),
          );
        const origins = new Set(
          page.schedules
            .filter(
              (record) =>
                record.thread_id === thread.id &&
                record.source_turn_id !== thread.root_turn_id,
            )
            .map((record) => record.source_turn_id),
        );
        if (origins.size !== 1 || !origins.has(entry.rootId)) return null;
        internalContinuation = true;
      } catch {
        return null;
      }
    }
    const source = await this.referenceOrigin(inputId, access);
    if (!source) return null;
    return {
      source,
      schedule: {
        inputId,
        projectId: entry.projectId,
        conversationId: entry.conversationId,
        createdAt: schedule.created_at,
        scheduleId,
        threadId: schedule.thread_id,
        revision: schedule.revision,
        intent: schedule.intent,
        status: schedule.status,
        notBefore: schedule.not_before,
        intervalSeconds: schedule.interval_seconds,
        dependencyThreadIds: schedule.dependency_thread_ids,
        updatedAt: schedule.updated_at,
        ...(internalContinuation ? { internalContinuation: true } : {}),
      },
    };
  }

  /** The local admission row is a routing hint only, never proof of access. */
  async referenceOrigin(inputId: string, access: AccessContext) {
    const entry = this.store.runtimeInputLocation(inputId);
    if (!entry?.projectId || !entry.conversationId || entry.discussionId)
      return null;
    const scope = {
      projectId: entry.sharedDefault ? entry.conversationId : entry.projectId,
      conversationId: entry.conversationId,
    };
    const input = await this.platformMessageSource(
      scope,
      access,
      inputId,
      inputId,
    );
    if (
      !input ||
      input.id !== inputId ||
      input.projectId !== entry.projectId ||
      input.conversationId !== entry.conversationId
    )
      return null;
    return { ...scope, inputId };
  }

  /** Verify one quoted message at its owning Runtime Event, rather than
   * rebuilding an unbounded conversation history for every new input.
   * Platform grants and Runtime Session access are both rechecked.
   */
  async platformMessageSource(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    messageId: string,
    inputId: string,
    acceptedCreatedAt?: string,
  ): Promise<{
    id: string;
    inputId: string;
    projectId: string;
    conversationId: string;
    createdAt: string;
    text: string;
  } | null> {
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    // Only an input that has not reached Runtime can live in this Host's
    // private outbox. Once accepted, every Host resolves the same immutable
    // Runtime root and rechecks the current Platform grant.
    if (messageId === inputId) {
      const grant = await authorize(scope, access);
      const pending = this.platformReadDeliveries(scope, access, grant).filter(
        (item) => item.inputId === inputId && !item.rootId,
      );
      if (pending.length === 1) {
        const source = pending[0]!.platformSource!;
        if (
          source.projectId === scope.projectId &&
          source.conversationId === scope.conversationId
        ) {
          const current = await authorize(scope, access);
          if (
            this.platformReadDeliveries(scope, access, current).includes(
              pending[0]!,
            )
          )
            return {
              id: inputId,
              inputId,
              projectId: source.projectId,
              conversationId: source.conversationId,
              createdAt: source.createdAt,
              text: authoredMessageText({
                body: platformInputBody(pending[0]!),
                textQuotes: source.textQuotes,
              }).text,
            };
        }
      }
    }
    return this.remotePlatformMessageSource(
      scope,
      access,
      messageId,
      inputId,
      authorize,
      acceptedCreatedAt,
    );
  }

  /** A message attachment is readable by a current conversation participant,
   * not by anyone who happens to know its content hash. Drafts are handled by
   * the uploader's own Store grant before this lookup is used.
   */
  async platformAttachmentOwner(assetId: string, access: AccessContext) {
    const authorize = this.authorizePlatformRead;
    if (!authorize) return null;
    const candidates = this.state.deliveries.filter((delivery) =>
      delivery.platformSource?.attachments?.some((a) => a.assetId === assetId),
    );
    for (const delivery of candidates) {
      const source = delivery.platformSource!;
      const scope = {
        projectId: source.projectId,
        conversationId: source.conversationId,
      };
      try {
        const grant = await authorize(scope, access);
        if (
          this.platformReadDeliveries(scope, access, grant).includes(delivery)
        )
          return source.author.principalId;
      } catch (error) {
        if (!(
          error instanceof DomainError || error instanceof PlatformStorageError
        ))
          throw error;
      }
    }
    return null;
  }

  /** Read an accepted message attachment from its Runtime-owned Event. The
   * sender Host's private outbox and draft Store are never cross-Host inputs. */
  async platformAcceptedAttachment(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    inputId: string,
    assetId: string,
  ): Promise<{
    mime: string;
    bytes: Buffer;
    name: string;
    sha256: string;
  } | null> {
    if (
      !/^[a-zA-Z0-9_-]{1,200}$/.test(inputId) ||
      !/^[a-f0-9]{64}$/.test(assetId)
    )
      throw new DomainError("invalid", "消息附件来源无效。");
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    const grant = await authorize(scope, access);
    const sessionId = this.objectSessionId(
      scope.projectId,
      scope.conversationId,
      grant.personalDefault,
    );
    let response: unknown;
    try {
      response = await this.request(
        `/api/sessions/${encodeURIComponent(sessionId)}/messages/by-client-id/${encodeURIComponent(inputId)}`,
        "GET",
        undefined,
        access,
        undefined,
      );
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return null;
      throw error;
    }
    const root = z.object({ event: eventSchema }).parse(response).event;
    const source = platformSourceFromRuntimeRoot(
      root,
      sessionId,
      inputId,
      (authorId, eventPrincipalId) =>
        this.runtimePrincipalMatches(authorId, eventPrincipalId),
    );
    if (
      !source ||
      source.sharedDefault !== grant.personalDefault ||
      !this.platformSourceReadable(source, scope, access, grant)
    )
      return null;
    const declaration = source.attachments?.find(
      (item) => item.assetId === assetId,
    );
    if (!declaration) return null;
    const stored = z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          media_type: z.string(),
          size_bytes: z
            .number()
            .int()
            .positive()
            .max(maxVideoAttachmentBytes),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .safeParse(root.payload.attachments);
    if (!stored.success) return null;
    const attachment = stored.data.find(
      (item) =>
        item.name === declaration.name &&
        (!declaration.mime || item.media_type === declaration.mime) &&
        item.id === `attachment_${item.sha256}` &&
        createHash("sha256")
          .update(`${item.media_type}\0${item.sha256}`)
          .digest("hex") === assetId,
    );
    if (!attachment) return null;
    const value = (await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(root.id)}/attachments/${encodeURIComponent(attachment.id)}`,
      "GET",
      undefined,
      access,
      undefined,
      "bytes",
    )) as { mime: string; bytes: Buffer };
    if (
      value.mime !== attachment.media_type ||
      value.bytes.byteLength !== attachment.size_bytes ||
      createHash("sha256").update(value.bytes).digest("hex") !==
        attachment.sha256
    )
      throw new Error("Runtime 消息附件的类型、大小或摘要不匹配。");
    const current = await authorize(scope, access);
    if (
      current.personalDefault !== source.sharedDefault ||
      !this.platformSourceReadable(source, scope, access, current)
    )
      throw new DomainError("forbidden", "消息附件授权已变化。");
    return {
      ...value,
      name: attachment.name,
      sha256: attachment.sha256,
    };
  }

  /** Platform checks the current reader. An exact input root attributes each
   * event; a personal default conversation retains authorized cross-project
   * history instead of filtering one Session by the selected project.
   */
  private platformTimelineOrigin(
    item: SessionTimelineItem,
    sessionId: string,
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    grant: PlatformReadGrant,
  ) {
    const root = item.input_event;
    if (
      !root ||
      (item.display_kind === "input" &&
        (root.id !== item.event.id || root.id !== item.root_turn_id))
    )
      return null;
    const inputId = payloadString(root, "client_message_id");
    if (!inputId) return null;
    const source = platformSourceFromRuntimeRoot(
      root,
      sessionId,
      inputId,
      (authorId, eventPrincipalId) =>
        this.runtimePrincipalMatches(authorId, eventPrincipalId),
    );
    if (
      !source ||
      source.body === undefined ||
      source.sharedDefault !== grant.personalDefault ||
      !this.platformSourceReadable(source, scope, access, grant)
    )
      return null;
    if (item.display_kind === "input" && item.entry_id !== inputId) return null;
    return { inputId, root, source, body: source.body };
  }

  private isCollaboratorWakeupRoot(
    rootId: string | null | undefined,
  ): rootId is string {
    return Boolean(
      rootId && /^client-schedule-collab_[a-f0-9]{40}$/.test(rootId),
    );
  }

  private isAuthorizedCollaboratorWakeupEvent(
    event: Pick<RuntimeEvent, "topic" | "payload">,
    rootTurnId: string | null | undefined,
    sessionId: string,
    access: AccessContext,
  ): boolean {
    if (!this.isCollaboratorWakeupRoot(rootTurnId)) return false;
    if (payloadString(event, "session_id") !== sessionId) return false;
    if (internalModelOutput(event)) return false;
    if (!this.usesTrustedGateway) return true;
    const senderPrincipal = payloadString(event, "principal_id");
    if (!senderPrincipal) return true;
    return this.runtimePrincipalMatches(access.principalId, senderPrincipal);
  }

  private isAuthorizedCrossSessionOutbound(
    event: Pick<RuntimeEvent, "topic" | "payload">,
    sessionId: string,
    access: AccessContext,
  ): boolean {
    if (event.topic !== "chat/outbound_message") return false;
    if (payloadString(event, "session_id") !== sessionId) return false;
    const sourceSessionId = payloadString(event, "source_session_id");
    if (!sourceSessionId || sourceSessionId === sessionId) return false;
    const senderPrincipal = payloadString(event, "principal_id");
    if (!this.usesTrustedGateway || !senderPrincipal) return true;
    if (this.runtimePrincipalMatches(access.principalId, senderPrincipal))
      return true;
    if (
      !this.isTeamWorkspace &&
      access.principalId === localAccess.principalId &&
      (senderPrincipal.startsWith("morphz:collab:") ||
        senderPrincipal === this.principalId(MORPHZ_SERVICE_PRINCIPAL))
    )
      return true;
    return false;
  }

  private platformTimelineEntry(
    item: SessionTimelineItem,
    sessionId: string,
    scope: { projectId: string; conversationId: string; discussionId?: string },
    access: AccessContext,
    grant: PlatformReadGrant,
  ): HistoryEntry | null {
    const evaluation = [
      "runtime/model_evaluation_output",
      "runtime/inference_value",
      "plan/infer_result",
    ].includes(item.event.topic);
    if (internalModelOutput(item.event, item.root_event) && !evaluation)
      return null;
    const origin = this.platformTimelineOrigin(
      item,
      sessionId,
      scope,
      access,
      grant,
    );
    if (!origin) {
      if (
        !scope.discussionId &&
        item.event.topic === "chat/outbound_message" &&
        this.isAuthorizedCrossSessionOutbound(item.event, sessionId, access)
      ) {
        const text = payloadString(item.event, "text");
        if (!text?.trim()) return null;
        return {
          kind: "message",
          id: item.event.id,
          createdAt: item.visible_at,
          value: {
            id: item.event.id,
            projectId: scope.projectId,
            conversationId: scope.conversationId,
            artifactId: null,
            inputId: null,
            rootId: item.root_turn_id,
            kind: "reply",
            text,
            createdAt: item.visible_at,
          },
        };
      }
      if (
        !scope.discussionId &&
        item.display_kind !== "input" &&
        this.isAuthorizedCollaboratorWakeupEvent(
          item.event,
          item.root_turn_id,
          sessionId,
          access,
        )
      ) {
        const text =
          payloadString(item.event, "text") ??
          payloadString(item.event, "error") ??
          payloadString(item.event, "message");
        const recovery = providerRecoveryFromEvent(item.event);
        if (!text && !recovery) return null;
        const interrupted = item.event.topic === "runtime/dialogue_interrupted";
        const publicOutput =
          interrupted || item.event.topic === "runtime/model_public_output";
        const threadId = payloadString(item.event, "thread_id");
        const failure = runtimeMessageFailureFromEvent(item.event);
        return {
          kind: "message",
          id: item.entry_id,
          createdAt: item.visible_at,
          value: {
            id:
              !item.final_event && item.attempt_id
                ? "stream:" + item.attempt_id
                : item.entry_id,
            projectId: scope.projectId,
            conversationId: scope.conversationId,
            artifactId: null,
            inputId: null,
            rootId: item.root_turn_id,
            ...(threadId ? { threadId } : {}),
            ...(failure ? { failure } : {}),
            ...(item.attempt_id ? { publicationKey: item.attempt_id } : {}),
            ...(payloadString(item.event, "model_attempt_id")
              ? { modelAttemptId: payloadString(item.event, "model_attempt_id")! }
              : {}),
            ...(recovery ? { providerRecovery: recovery } : {}),
            ...(publicOutput
              ? {
                  ...(interrupted ? { interrupted: true } : {}),
                  incomplete: item.event.payload.complete !== true,
                  truncated: item.event.payload.truncated === true,
                }
              : {}),
            ...(item.event.sequence === undefined
              ? {}
              : { sequence: item.event.sequence }),
            text: text ?? "",
            createdAt: item.visible_at,
            kind: publicOutput ? "reply" : item.display_kind,
          },
        };
      }
      return null;
    }
    const { inputId, root, source } = origin;
    if (item.display_kind === "input") {
      const input: PlatformConversationHistory["inputs"][number] = {
        id: inputId,
        ...inputInferenceSelection(root.payload),
        projectId: source.projectId,
        conversationId: source.conversationId,
        author: source.author,
        targetActantId: source.targetActantId,
        body: origin.body,
        ...(source.artifactId ? { artifactId: source.artifactId } : {}),
        ...(source.cognitiveObject
          ? { cognitiveObject: source.cognitiveObject }
          : {}),
        ...(source.cognitiveApplication
          ? { cognitiveApplication: source.cognitiveApplication }
          : {}),
        ...(source.cognitiveSurface
          ? { cognitiveSurface: source.cognitiveSurface }
          : {}),
        ...(source.artifactRevision
          ? { artifactRevision: source.artifactRevision }
          : {}),
        ...(source.selection ? { selection: source.selection } : {}),
        ...(source.reading ? { reading: source.reading } : {}),
        ...(source.continuation ? { continuation: source.continuation } : {}),
        ...(source.application ? { application: source.application } : {}),
        ...(source.browser ? { browser: source.browser } : {}),
        ...(source.textQuotes?.length ? { textQuotes: source.textQuotes } : {}),
        ...(source.attachments?.length
          ? { attachments: source.attachments }
          : {}),
        ...(source.localFile ? { localFile: source.localFile } : {}),
        ...(source.executionFiles
          ? { executionFiles: source.executionFiles }
          : {}),
        ...(source.directories?.length
          ? { directories: source.directories }
          : {}),
        ...(source.channelOrigin ? { channelOrigin: source.channelOrigin } : {}),
        createdAt: source.createdAt,
      };
      return {
        kind: "input",
        id: item.entry_id,
        createdAt: item.visible_at,
        value: input,
      };
    }
    const text =
      payloadString(item.event, "text") ??
      payloadString(item.event, "error") ??
      payloadString(item.event, "message");
    const recovery = providerRecoveryFromEvent(item.event);
    if (!text && !recovery) return null;
    // Runtime persists already-public model words as a non-final progress
    // timeline entry, independently from execution completion. They are a
    // visible reply, including after cancellation/restart, not inspector-only
    // progress. Preserve the same stream identity and completeness as the
    // existing live projection so the original exchange can render them.
    const interrupted = item.event.topic === "runtime/dialogue_interrupted";
    const publicOutput = interrupted || item.event.topic === "runtime/model_public_output";
    const threadId = payloadString(item.event, "thread_id");
    const failure = runtimeMessageFailureFromEvent(item.event);
    const inputPreview = messageSourceSummary(source);
    const message: ConversationRuntime["messages"][number] = {
      id: evaluation
        ? evaluationMessageId(
            payloadString(item.event, "activation_id") ?? "",
            item.event.payload.inference_source,
            item.root_turn_id,
          )
        : !item.final_event && item.attempt_id
          ? "stream:" + item.attempt_id
          : item.entry_id,
      projectId: source.projectId,
      conversationId: source.conversationId,
      artifactId: null,
      inputId,
      ...(source.commentDiscussion
        ? { commentDiscussion: source.commentDiscussion }
        : {}),
      ...(inputPreview ? { inputPreview } : {}),
      rootId: item.root_turn_id,
      ...(threadId ? { threadId } : {}),
      ...(failure ? { failure } : {}),
      ...(item.attempt_id ? { publicationKey: item.attempt_id } : {}),
      ...(payloadString(item.event, "model_attempt_id")
        ? { modelAttemptId: payloadString(item.event, "model_attempt_id")! }
        : {}),
      ...(evaluation
        ? {
            evaluation: {
              textPath: harnessOutputTextPath(
                item.root_event,
                source.application?.harness,
              ),
              activationId: payloadString(item.event, "activation_id") ?? "",
              validation:
                item.event.payload.validation === "accepted"
                  ? ("accepted" as const)
                  : item.event.payload.validation === "rejected"
                    ? ("rejected" as const)
                    : ("pending" as const),
              ...(evaluationSourceSchema.safeParse(
                item.event.payload.inference_source,
              ).success
                ? {
                    source: evaluationSourceSchema.parse(
                      item.event.payload.inference_source,
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(evaluationSourceSchema.safeParse(item.event.payload.result_source)
        .success
        ? {
            resultSource: item.event.payload.result_source as {
              plan_execution_id: string;
              effect_sequence: number;
              path?: string[];
            },
          }
        : {}),
      ...(recovery ? { providerRecovery: recovery } : {}),
      ...(publicOutput
        ? {
            ...(interrupted ? { interrupted: true } : {}),
            incomplete: item.event.payload.complete !== true,
            truncated: item.event.payload.truncated === true,
          }
        : {}),
      ...(evaluation
        ? {
            incomplete: item.event.payload.complete === false,
            truncated: item.event.payload.truncated === true,
          }
        : {}),
      ...(item.event.sequence === undefined
        ? {}
        : { sequence: item.event.sequence }),
      text: text ?? "",
      createdAt: item.visible_at,
      kind: evaluation
        ? "evaluation"
        : publicOutput
          ? "reply"
          : item.display_kind,
    };
    return {
      kind: "message",
      id: item.entry_id,
      createdAt: item.visible_at,
      value: message,
    };
  }

  async searchPlatformConversation(
    raw: ConversationSearchRequest,
    access: AccessContext,
    active: () => void = () => {},
  ): Promise<ConversationSearchPage> {
    const scope = conversationSearchRequestSchema.parse(raw);
    if (!this.authorizePlatformRead)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    return this.searchConversationHistory(
      raw,
      (scope, page) => this.platformConversationHistory(scope, access, page),
      () => this.authorizePlatformRead!(scope, access),
      active,
    );
  }
  /** Host-only Agent adapter: the live Agent credential supplies the Platform
   * grant; the proven initiating author selects/filters the Runtime timeline.
   * This never mints a Human Platform credential or accepts model identity. */
  async searchAgentConversation(
    raw: ConversationSearchRequest,
    sourceAuthor: AccessContext,
    authorize: () => Promise<PlatformReadGrant>,
  ): Promise<ConversationSearchPage> {
    return this.searchConversationHistory(
      raw,
      (scope, page) =>
        this.authorizedConversationHistory(
          scope,
          sourceAuthor,
          page,
          authorize,
        ),
      authorize,
      () => {},
    );
  }
  private async searchConversationHistory(
    raw: ConversationSearchRequest,
    read: (
      scope: { projectId: string; conversationId: string },
      page: {
        before?: { createdAt: string; id: string };
        limit: number;
        requireAvailable: true;
      },
    ) => Promise<PlatformConversationHistory>,
    authorize: () => Promise<PlatformReadGrant>,
    active: () => void,
  ): Promise<ConversationSearchPage> {
    const {
      query,
      before: initial,
      ...scope
    } = conversationSearchRequestSchema.parse(raw);
    let before = initial;
    let nextCursor: ConversationSearchPage["nextCursor"] = null;
    const hits = new Map<string, ConversationSearchPage["hits"][number]>();
    let scanned = 0;
    // Runtime owns the original timeline. No new Host index, message copy or
    // accepted-history fallback; every window checks the current Platform grant.
    for (let window = 0; window < 4; window++) {
      active();
      const history = await read(scope, {
        before,
        limit: 50,
        requireAvailable: true,
      });
      active();
      if (!history.runtime.connected)
        throw new DomainError(
          "invalid",
          "连接中断，暂时无法查找已保存消息，请重新连接后重试。",
        );
      for (const hit of searchConversationPage(
        history.inputs,
        history.runtime.messages,
        query,
      ))
        hits.set(hit.messageId, hit);
      scanned += history.inputs.length + history.runtime.messages.length;
      nextCursor = history.nextCursor;
      if (!nextCursor) break;
      if (
        before &&
        (nextCursor.createdAt > before.createdAt ||
          (nextCursor.createdAt === before.createdAt &&
            nextCursor.id >= before.id))
      )
        throw new DomainError("invalid", "对话搜索游标未前进，请重试。");
      before = nextCursor;
    }
    const grant = await authorize();
    active();
    const readable = new Set(grant.projectIds);
    return {
      hits: [...hits.values()]
        .filter((hit) => readable.has(hit.projectId))
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) ||
            b.messageId.localeCompare(a.messageId),
        ),
      nextCursor,
      scanned,
    };
  }
  /** Runtime owns accepted Session history; the local outbox contributes only
   * unaccepted inputs. Every immutable root is checked against the current
   * Platform grant before either the input or its output reaches a client. */
  private async commentDiscussionRoute(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
  ) {
    if (!this.supportsCommentDiscussions || !this.authorizePlatformRead)
      throw new DomainError(
        "invalid",
        "请更新 Runtime 后打开讨论；草稿已保留。",
      );
    const authorize = () => this.authorizePlatformRead!(scope, access);
    const grant = await authorize();
    const sessionId = this.discussionSessionId(scope, grant);
    return {
      path: `/api/sessions/${encodeURIComponent(sessionId)}`,
      sessionId,
      authorize,
    };
  }
  private discussionSessionId(
    scope: { projectId: string; conversationId: string },
    grant: PlatformReadGrant,
  ) {
    // A personal default dialogue always uses its single canonical shared-default
    // Runtime Session across main messages, reads, and discussion lanes.
    return this.objectSessionId(
      scope.projectId,
      scope.conversationId,
      grant.personalDefault,
    );
  }
  private async discussionRead(path: string, access: AccessContext) {
    try {
      return await this.request(path, "GET", undefined, access, undefined);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404)
        throw new DomainError(
          "not_found",
          "当前讨论不存在或已不可读，请重新打开。",
        );
      if (error instanceof UpstreamError && [401, 403].includes(error.status))
        throw new DomainError("forbidden", error.message);
      throw new RuntimeConversationHistoryUnavailable(error);
    }
  }
  async platformCommentDiscussions(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    source: TextQuoteSource,
    before?: { createdAtMicros: number; id: string },
    limit = 20,
  ) {
    const route = await this.commentDiscussionRoute(scope, access);
    const params = new URLSearchParams({
      source_key: commentDiscussionSourceKey(source),
      limit: String(limit),
    });
    if (before) {
      params.set("before_time_micros", String(before.createdAtMicros));
      params.set("before_id", before.id);
    }
    let rawPage: unknown;
    try {
      rawPage = await this.discussionRead(`${route.path}/lanes?${params}`, access);
    } catch (error) {
      if (
        !before &&
        error instanceof DomainError &&
        error.code === "not_found"
      ) {
        await route.authorize();
        return { items: [], nextCursor: null };
      }
      throw error;
    }
    const page = z
      .object({
        items: z.array(nativeDiscussionDescriptorSchema).max(50),
        next_before: z
          .object({
            created_at_micros: z.number().int().safe(),
            id: z.string(),
          })
          .nullable(),
      })
      .parse(rawPage);
    await route.authorize();
    return {
      items: page.items,
      nextCursor: page.next_before
        ? {
            createdAtMicros: page.next_before.created_at_micros,
            id: page.next_before.id,
          }
        : null,
    };
  }
  async platformCommentDiscussion(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    id: string,
  ): Promise<CommentDiscussion> {
    const route = await this.commentDiscussionRoute(scope, access);
    const value = z
      .object({
        lane: nativeDiscussionDescriptorSchema,
        source: nativeDiscussionSourceSchema,
      })
      .parse(
        await this.discussionRead(
          `${route.path}/lanes/${encodeURIComponent(id)}`,
          access,
        ),
      );
    if (value.lane.id !== id || value.lane.session_id !== route.sessionId)
      throw new DomainError("conflict", "讨论归属不一致，请重新打开。");
    const locator = value.source.locator;
    let quote: CommentDiscussion["quote"];
    if (locator.kind === "platform-text") {
      quote = textQuoteSchema.parse({
        id: locator.quoteId,
        source: locator.source,
        text: value.source.text,
        comment: "",
        ...(locator.anchor ? { anchor: locator.anchor } : {}),
        ...(locator.draft ? { draft: true } : {}),
      });
    } else if (
      locator.kind === "runtime-event" &&
      typeof locator.event_id === "string"
    ) {
      // Resolve one requested source using its native input proof. A locator
      // or an Event ID prefix cannot manufacture a Platform read grant.
      const original = z
        .object({ event: eventSchema, input_event: eventSchema.nullable() })
        .parse(
          await this.request(
            `${route.path}/events/${encodeURIComponent(locator.event_id)}`,
            "GET",
            undefined,
            access,
            undefined,
          ),
        );
      const root = original.input_event;
      const inputId = root && payloadString(root, "client_message_id");
      if (
        !root ||
        !inputId ||
        !platformSourceFromRuntimeRoot(
          root,
          route.sessionId,
          inputId,
          (authorId, eventPrincipalId) =>
            this.runtimePrincipalMatches(authorId, eventPrincipalId),
        )
      )
        throw new DomainError(
          "forbidden",
          "原消息不属于当前工作台的可读来源，请在 Dashboard 中打开这条讨论。",
        );
      const messageId =
        original.event.id === root.id ? inputId : original.event.id;
      const source = platformSourceFromRuntimeRoot(
        root,
        route.sessionId,
        inputId,
        (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
      );
      if (!source)
        throw new DomainError("forbidden", "原消息的读取权限已变化。");
      const quoteHash = createHash("sha256")
        .update(
          JSON.stringify([
            "discussion-quote",
            route.sessionId,
            id,
            value.lane.source_event_id,
          ]),
        )
        .digest("hex");
      quote = textQuoteSchema.parse({
        id: `${quoteHash.slice(0, 8)}-${quoteHash.slice(8, 12)}-5${quoteHash.slice(13, 16)}-8${quoteHash.slice(17, 20)}-${quoteHash.slice(20, 32)}`,
        source: {
          kind: "message",
          projectId: source.projectId,
          conversationId: source.conversationId,
          title: value.source.title,
          messageId,
          inputId,
          createdAt:
            original.event.id === root.id
              ? source.createdAt
              : original.event.timestamp,
        },
        text: value.source.text,
        comment: "",
      });
    } else throw new DomainError("invalid", "讨论来源格式不受当前客户端支持。");
    await route.authorize();
    return { descriptor: value.lane, quote };
  }
  async platformCommentDiscussionHistory(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    id: string,
    before?: { createdAt: string; id: string },
    limit = 20,
  ) {
    const route = await this.commentDiscussionRoute(scope, access);
    const params = new URLSearchParams({
      lane: id,
      limit: String(limit),
      text_only: "true",
    });
    if (before) {
      params.set(
        "before_time_micros",
        String(historyTimeMicros(before.createdAt)),
      );
      params.set("before_entry_id", before.id);
    }
    const page = sessionTimelinePageSchema.parse(
      await this.discussionRead(`${route.path}/timeline?${params}`, access),
    );
    await route.authorize();
    const result = discussionTimelinePage(
      id,
      page.entries,
      page.next_before
        ? historyCursorAtMicros(
            page.next_before.visible_at_micros,
            page.next_before.entry_id,
          )
        : null,
    );
    if (page.content_boundary) {
      const b = page.content_boundary;
      result.messages.push({
        id:
          !b.final_event && b.attempt_id
            ? `stream:${b.attempt_id}`
            : b.entry_id,
        entryId: b.entry_id,
        eventId: b.event_id,
        rootId: b.root_turn_id,
        createdAt: historyCursorAtMicros(b.visible_at_micros, b.entry_id)
          .createdAt,
        kind: b.display_kind,
        text: "",
        contentOmitted: true,
        nextOffset: 0,
      });
    }
    return commentDiscussionPageSchema.parse(result);
  }
  async platformCommentDiscussionContent(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    id: string,
    messageId: string,
    eventId: string,
    offset: number,
  ) {
    const route = await this.commentDiscussionRoute(scope, access);
    const query = new URLSearchParams({
      event_id: eventId,
      offset: String(offset),
    });
    const result = z
      .object({ message: commentDiscussionChunkSchema })
      .parse(
        await this.discussionRead(
          `${route.path}/lanes/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}?${query}`,
          access,
        ),
      );
    await route.authorize();
    return result.message;
  }
  async platformConversationHistory(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    page: {
      before?: { createdAt: string; id: string };
      limit?: number;
      requireAvailable?: boolean;
      includeTimerLinks?: boolean;
    } = {},
  ): Promise<PlatformConversationHistory> {
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    return this.authorizedConversationHistory(scope, access, page, () =>
      authorize(scope, access),
    );
  }
  private async authorizedConversationHistory(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
    page: {
      before?: { createdAt: string; id: string };
      limit?: number;
      requireAvailable?: boolean;
      includeTimerLinks?: boolean;
    },
    authorize: () => Promise<PlatformReadGrant>,
  ): Promise<PlatformConversationHistory> {
    const grant = await authorize();
    const readableProjects = new Set(grant.projectIds);
    const sessionId = this.objectSessionId(
      scope.projectId,
      scope.conversationId,
      grant.personalDefault,
    );
    // Freeze the Host side's membership before reading Runtime history.
    // A timeline response can predate input acceptance even when it arrives
    // after dispatch has filled rootId. Reading the mutable outbox afterwards
    // would then omit the input from both sides for one refresh. Capture the
    // IDs, not just the array: dispatch updates rootId in place. Delivery
    // status/errors can still reflect a dispatch which settled during the read.
    const local = this.platformReadDeliveries(scope, access, grant).filter(
      (delivery) =>
        delivery.sessionId === sessionId &&
        (!delivery.platformSource?.commentDiscussion ||
          delivery.platformSource.commentDiscussion.publishToConversation ===
            true),
    );
    const awaitingAcceptance = new Set(
      local
        .filter((delivery) => !delivery.rootId)
        .map((delivery) => delivery.inputId),
    );
    const limit = Math.min(Math.max(page.limit ?? 100, 1), 100);
    const accepted: HistoryEntry[] = [];
    const pageMessageSources = new Map<string, SessionTimelineItem>();
    const acceptedRuntimeProofs = new Map<
      string,
      {
        eventId: string;
        terminalOutcome?:
          | { state: "completed" }
          | { state: "cancelled" }
          | { state: "failed"; error: string };
      }
    >();
    let before = page.before
      ? {
          visible_at_micros: historyTimeMicros(page.before.createdAt),
          entry_id: page.before.id,
        }
      : null;
    // The Runtime page is bounded, but filtering an authorized shared Session
    // could otherwise make this Host traverse its entire history in one HTTP
    // request. Carry the raw Runtime position across sparse visible pages.
    let scanBoundary: { createdAt: string; id: string } | null = null;
    for (
      let scanPage = 0;
      scanPage < 8 && accepted.length <= limit;
      scanPage++
    ) {
      const params = new URLSearchParams({
        limit: this.supportsCommentDiscussions ? "50" : "100",
      });
      if (this.supportsCommentDiscussions) params.set("lane", "main");
      if (before) {
        params.set("before_time_micros", String(before.visible_at_micros));
        params.set("before_entry_id", before.entry_id);
        // Older message pages must seek past recovery-only metadata in SQL.
        // The newest window still carries current waiting/resumed state.
        params.set("text_only", "true");
      }
      let raw: unknown;
      try {
        raw = await this.request(
          "/api/sessions/" +
            encodeURIComponent(sessionId) +
            "/timeline?" +
            params,
          "GET",
          undefined,
          access,
          undefined,
        );
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404) break;
        if (await this.runtimeReadUnavailable(error)) {
          if (page.requireAvailable)
            throw new RuntimeConversationHistoryUnavailable(error);
          // Do not present an incomplete scan or cached accepted history as a
          // fresh Runtime read. The local portion below retains only exact
          // not-yet-accepted inputs authorized for this reader.
          accepted.length = 0;
          scanBoundary = null;
          break;
        }
        throw error;
      }
      const batch = sessionTimelinePageSchema.parse(raw);
      if (before && batch.text_only !== true)
        throw new DomainError(
          "invalid",
          "Runtime 尚未提供按正文索引的历史分页，请更新 Runtime 后重试。",
        );
      this.readRecovered("conversation-history");
      for (const item of [...batch.entries].reverse()) {
        const mapped = this.platformTimelineEntry(
          item,
          sessionId,
          scope,
          access,
          grant,
        );
        if (mapped) {
          accepted.push(mapped);
          if (mapped.kind === "message")
            pageMessageSources.set(mapped.id, item);
          if (item.input_event && item.root_turn_id === item.input_event.id) {
            const proofInputId = payloadString(
              item.input_event,
              "client_message_id",
            );
            if (proofInputId) {
              const proof = acceptedRuntimeProofs.get(proofInputId) ?? {
                eventId: item.input_event.id,
              };
              if (
                item.final_event === true &&
                ["chat/cancelled", "runtime/dialogue_interrupted"].includes(item.event.topic)
              ) {
                proof.terminalOutcome = { state: "cancelled" };
              } else if (
                item.final_event === true &&
                item.display_kind === "reply" &&
                item.event.topic !== "chat/progress" &&
                item.event.topic !== "runtime/model_public_output"
              ) {
                proof.terminalOutcome = { state: "completed" };
              } else if (
                item.final_event === true &&
                item.display_kind === "error"
              ) {
                proof.terminalOutcome = {
                  state: "failed",
                  error:
                    payloadString(item.event, "error") ??
                    payloadString(item.event, "message") ??
                    "本次执行未完成。",
                };
              }
              acceptedRuntimeProofs.set(proofInputId, proof);
            }
          }
        }
        if (accepted.length > limit) break;
      }
      if (accepted.length > limit || !batch.next_before) break;
      if (
        before &&
        batch.next_before.visible_at_micros === before.visible_at_micros &&
        batch.next_before.entry_id === before.entry_id
      )
        throw new Error("Runtime 对话历史游标未前进。");
      before = batch.next_before;
      if (scanPage === 7)
        scanBoundary = historyCursorAtMicros(
          before.visible_at_micros,
          before.entry_id,
        );
    }
    const pending: HistoryEntry[] = local.flatMap((delivery) => {
      const source = delivery.platformSource;
      if (!source || !awaitingAcceptance.has(delivery.inputId)) return [];
      const input: PlatformConversationHistory["inputs"][number] = {
        id: delivery.inputId,
        ...inputInferenceSelection(delivery.request.activation),
        projectId: source.projectId,
        conversationId: source.conversationId,
        author: source.author,
        targetActantId: source.targetActantId,
        body: platformInputBody(delivery),
        ...(source.artifactId ? { artifactId: source.artifactId } : {}),
        ...(source.cognitiveObject
          ? { cognitiveObject: source.cognitiveObject }
          : {}),
        ...(source.cognitiveApplication
          ? { cognitiveApplication: source.cognitiveApplication }
          : {}),
        ...(source.cognitiveSurface
          ? { cognitiveSurface: source.cognitiveSurface }
          : {}),
        ...(source.artifactRevision
          ? { artifactRevision: source.artifactRevision }
          : {}),
        ...(source.selection ? { selection: source.selection } : {}),
        ...(source.reading ? { reading: source.reading } : {}),
        ...(source.continuation ? { continuation: source.continuation } : {}),
        ...(source.application ? { application: source.application } : {}),
        ...(source.browser ? { browser: source.browser } : {}),
        ...(source.textQuotes?.length ? { textQuotes: source.textQuotes } : {}),
        ...(source.attachments?.length
          ? { attachments: source.attachments }
          : {}),
        ...(source.localFile ? { localFile: source.localFile } : {}),
        ...(source.executionFiles
          ? { executionFiles: source.executionFiles }
          : {}),
        ...(source.directories?.length
          ? { directories: source.directories }
          : {}),
        ...(source.channelOrigin ? { channelOrigin: source.channelOrigin } : {}),
        createdAt: source.createdAt,
      };
      const entry: HistoryEntry = {
        kind: "input",
        id: input.id,
        createdAt: input.createdAt,
        value: input,
      };
      return (page.before && historyOrder(entry, page.before) >= 0) ||
        (scanBoundary && historyOrder(entry, scanBoundary) < 0)
        ? []
        : [entry];
    });
    const byId = new Map<string, HistoryEntry>();
    for (const entry of [...pending, ...accepted])
      byId.set(entry.kind + ":" + entry.id, entry);
    const descending = [...byId.values()].sort((a, b) => historyOrder(b, a));
    const hasEarlier = descending.length > limit;
    const pageItems = descending.slice(0, limit).reverse();
    // The timeline deliberately contains only public messages, not internal
    // diagnostic Events. Join reasons through the existing exact root/attempt
    // endpoint for visible authorized failures only; never scan Session history
    // or forward model captures. Historical Events and message text stay intact.
    let diagCursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, pageItems.length) }, async () => {
        while (diagCursor < pageItems.length) {
          const item = pageItems[diagCursor++]!;
          if (item.kind !== "message") continue;
          const timeline = pageMessageSources.get(item.id);
          if (
            timeline?.event.topic === "chat/progress" &&
            timeline.input_event &&
            !providerRecoveryFromEvent(timeline.event)
          ) {
            // Only the displayed message time changes. HistoryEntry.createdAt
            // stays Runtime's SQL ordering key, so pagination neither skips nor
            // repeats rows when first-visible and persisted times differ.
            item.value.createdAt = await this.platformProgressCreatedAt(
              sessionId,
              timeline.input_event.id,
              timeline.event,
              access,
            );
          }
          if (item.kind !== "message" || item.value.failure?.phase !== "terminal")
            continue;
          const source = timeline?.event;
          const attempt = item.value.failure.attemptId;
          const root = source?.payload.root_turn_id;
          if (
            !source?.sequence ||
            !attempt ||
            !item.value.threadId ||
            typeof root !== "string" ||
            !root
          )
            continue;
          const params = new URLSearchParams({
            root_turn_id: root,
            attempt_id: attempt,
            before_sequence: String(source.sequence),
            limit: "64",
          });
          try {
            const data = z
              .object({ events: z.array(eventSchema).max(64) })
              .parse(
                await this.request(
                  `/api/sessions/${encodeURIComponent(sessionId)}/events?${params}`,
                  "GET",
                  undefined,
                  access,
                  undefined,
                ),
              );
            const diagnostics = runtimeFailureDiagnostics(source, data.events);
            if (diagnostics.length)
              item.value.failure = { ...item.value.failure, diagnostics };
          } catch (error) {
            if (
              !(error instanceof UpstreamError && error.status === 404) &&
              !(await this.runtimeReadUnavailable(error))
            )
              throw error;
            // Optional diagnostics becoming unavailable must not hide the failure
            // or turn its preserved notice into invented technical information.
          }
        }
      }),
    );
    const inputs = pageItems.flatMap((item) =>
      item.kind === "input" ? [item.value] : [],
    );
    const timerLinks = page.includeTimerLinks
      ? await this.timerReferenceHints(inputs, access, acceptedRuntimeProofs)
      : undefined;
    const current = await authorize();
    if (
      current.personalDefault !== grant.personalDefault ||
      pageItems.some(
        (item) => !current.projectIds.includes(item.value.projectId),
      )
    )
      throw new DomainError("forbidden", "对话读取授权已变化，请重试。");
    for (const delivery of local) {
      if (
        delivery.sessionId !== sessionId ||
        !delivery.platformSource ||
        isDirectedContinuation(delivery.platformSource.continuation)
      )
        continue;
      const proof = acceptedRuntimeProofs.get(delivery.inputId);
      if (proof) {
        this.reconcileAcceptedDelivery(
          delivery,
          proof.eventId,
          proof.terminalOutcome,
        );
      }
    }
    const visibleInputs = new Set(
      pageItems.filter((item) => item.kind === "input").map((item) => item.id),
    );
    // Pending Human work is not a message-page member. Keep its original
    // authorized input reachable even after that input leaves the newest page.
    const approvalInputs = new Set(
      local
        .filter((delivery) =>
          current.projectIds.includes(delivery.platformSource!.projectId),
        )
        .map((delivery) => delivery.inputId),
    );
    const oldest = pageItems[0];
    return {
      inputs,
      ...(timerLinks?.size ? { timerLinks } : {}),
      nextCursor:
        hasEarlier && oldest
          ? historyCursorAtMicros(
              historyTimeMicros(oldest.createdAt),
              oldest.id,
            )
          : scanBoundary,
      runtime: {
        attention: {
          available: this.state.connected && this.attention.available,
          ...(this.attention.hasMore ? { hasMore: true } : {}),
          approvals: this.attention.approvals.filter(
            (approval) =>
              readableProjects.has(approval.scope.projectId) &&
              !!approval.scope.inputId &&
              approvalInputs.has(approval.scope.inputId),
          ),
        },
        ...(this.state.activity
          ? {
              activity: {
                ...this.state.activity,
                readScopes: this.platformActivityReadScopes(
                  readableProjects,
                  visibleInputs,
                  access,
                ),
                threads: this.platformActivityThreads(
                  readableProjects,
                  visibleInputs,
                  access,
                ),
                objectives: this.platformActivityObjectives(
                  readableProjects,
                  visibleInputs,
                  access,
                ),
                schedules: this.platformActivitySchedules(
                  readableProjects,
                  visibleInputs,
                  access,
                ),
              },
            }
          : {}),
        configured: true,
        connected: this.state.connected,
        harnesses: this.state.connected ? this.loadedHarnesses : null,
        retainedHarnesses: this.state.connected ? this.retainedHarnesses : null,
        model: this.state.model,
        error: this.state.error,
        deliveries: local
          .filter((delivery) => visibleInputs.has(delivery.inputId))
          .map((delivery) => this.deliveryView(delivery)),
        messages: coalesceEvaluationMessages(
          pageItems.flatMap((item) =>
            item.kind === "message" ? [item.value] : [],
          ),
        ),
      },
    };
  }

  /** A scoped cache token for the selected Runtime Session. Another Host's
   * accepted input must invalidate this Host's history cache without copying
   * the message or its delivery queue into Platform. */
  async platformConversationHead(
    scope: { projectId: string; conversationId: string },
    access: AccessContext,
  ): Promise<{ sessionId: string; latestSequence: number | null }> {
    const authorize = this.authorizePlatformRead;
    if (!authorize)
      throw new DomainError("invalid", "Platform 对话读取尚未接入。");
    const grant = await authorize(scope, access);
    const sessionId = this.objectSessionId(
      scope.projectId,
      scope.conversationId,
      grant.personalDefault,
    );
    try {
      const page = z
        .object({ latest_sequence: z.number().int().nonnegative().nullable() })
        .parse(
          await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/events?limit=1` +
              (this.supportsCommentDiscussions ? "&head_only=true" : ""),
            "GET",
            undefined,
            access,
            undefined,
          ),
        );
      this.readRecovered("conversation-history");
      if (
        this.platformSessionCandidates &&
        page.latest_sequence !== null &&
        this.adoptObservedPlatformSession({
          id: sessionId,
          projectId: scope.projectId,
          conversationId: scope.conversationId,
          sharedDefault: grant.personalDefault,
          cursor: page.latest_sequence,
        })
      )
        this.save();
      return { sessionId, latestSequence: page.latest_sequence ?? 0 };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404)
        return { sessionId, latestSequence: 0 };
      if (await this.runtimeReadUnavailable(error))
        return { sessionId, latestSequence: null };
      throw error;
    }
  }

  /** Status-only chrome for Platform clients. Message, delivery and execution
   * history must come from a scoped Platform-authorized conversation read;
   * the old Workspace is not a message or project authority here. */
  platformStatus(): ConversationRuntime {
    return {
      configured: true,
      connected: this.state.connected,
      harnesses: this.state.connected ? this.loadedHarnesses : null,
      retainedHarnesses: this.state.connected ? this.retainedHarnesses : null,
      model: this.state.model,
      error: this.state.error,
      deliveries: [],
      messages: [],
    };
  }

  /** A status frame is a bounded projection, not a directory or conversation
   * read. Live delivery keys seek a partial index. A previously advertised
   * delivery is read by exact input id so disappearance never means success. */
  capturePlatformRuntimeStatus(access: AccessContext, previousActive: readonly string[]) {
    const limit = runtimeStatusPageRows;
    const liveKeys = this.store.runtimeLiveDeliveryKeys(
      this.teamIdentity ? null : access.principalId,
      limit + 1,
    );
    const owns = (source: PlatformInputSource) =>
      this.teamIdentity || source.author.principalId === access.principalId;
    const live = new Set(liveKeys.slice(0, limit));
    const deliveries = [...new Set([...previousActive.slice(0, limit), ...live])].flatMap((key) => {
      const delivery = this.deliveriesByInputId.get(key)?.delivery;
      const source = delivery?.platformSource;
      return delivery && source && owns(source)
        ? [{ key, projectId: source.projectId, value: this.deliveryView(delivery) }]
        : [];
    });
    const current = this.state.activity;
    const { approvals, hasMore } = this.attention;
    const canReadInput = (projectId: string, inputId: string) => {
      const source = this.activitySources.get(inputId) ??
        this.deliveriesByInputId.get(inputId)?.delivery.platformSource;
      return source?.projectId === projectId && owns(source);
    };
    const parseRank = (value: string | undefined) => {
      if (!value) return Number.NEGATIVE_INFINITY;
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
    };
    const threadSortTime = (
      thread: NonNullable<typeof current>["threads"][number],
    ) =>
      parseRank(
        thread.outcome?.terminalKind === thread.lifecycle
          ? thread.outcome.createdAt
          : thread.updatedAt,
      );
    const compareThreadsNewest = (
      a: NonNullable<typeof current>["threads"][number],
      b: NonNullable<typeof current>["threads"][number],
    ) =>
      threadSortTime(b) - threadSortTime(a) ||
      parseRank(b.updatedAt) - parseRank(a.updatedAt) ||
      a.id.localeCompare(b.id);
    const allThreads = current?.threads ?? [];
    const openThreads = allThreads
      .filter((thread) => thread.lifecycle === "open")
      .sort(compareThreadsNewest);
    const terminalThreads = allThreads
      .filter((thread) => thread.lifecycle !== "open")
      .sort(
        (a, b) =>
          Number(b.kind === "execution") - Number(a.kind === "execution") ||
          compareThreadsNewest(a, b),
      );
    const orderedThreads = [...openThreads, ...terminalThreads];
    const threads = orderedThreads.slice(0, limit).flatMap((thread) => {
      if (thread.projectId && thread.inputId) {
        if (!canReadInput(thread.projectId, thread.inputId)) return [];
        const author = this.deliveriesByInputId.get(thread.inputId)?.delivery.platformSource?.author;
        const { continuation: _continuation, continuationSource: _source, ...readOnly } = thread;
        return [{ projectId: thread.projectId, value:
          author?.principalId === access.principalId && author.actantId === access.actantId
            ? thread : readOnly }];
      }
      if (thread.projectId !== null || thread.inputId !== null || thread.conversationId !== null ||
        (this.usesTrustedGateway
          ? !this.runtimePrincipalMatches(access.principalId, thread.initiatingPrincipalId)
          : thread.initiatingPrincipalId !== access.principalId)) return [];
      const session = this.state.sessions[thread.sessionId];
      if (!session?.platform || thread.contextId !== this.contextId(session.projectId)) return [];
      const binding = this.state.threadBindings[thread.id];
      if (binding && (binding.sessionId !== thread.sessionId || binding.rootId !== thread.rootId ||
        this.contextId(binding.projectId) !== thread.contextId)) return [];
      const rootProject = this.store.runtimeDeliveryProjectForRoot(thread.sessionId, thread.rootId);
      // A former association cannot turn into an unscoped private execution.
      // Require all independent scope facts to agree before showing it here.
      if (rootProject === false || (rootProject && rootProject !== session.projectId) ||
        (binding && binding.projectId !== session.projectId)) return [];
      const { continuation: _continuation, continuationSource: _source, ...readOnly } = thread;
      return [{ projectId: binding?.projectId ?? rootProject ?? session.projectId, value: readOnly }];
    });
    const allObjectives = current?.objectives ?? [];
    const compareObjectivesNewest = (
      a: (typeof allObjectives)[number],
      b: (typeof allObjectives)[number],
    ) => parseRank(b.updatedAt) - parseRank(a.updatedAt) || a.id.localeCompare(b.id);
    const openObjectives = allObjectives
      .filter((goal) => ["active", "paused", "blocked"].includes(goal.status))
      .sort(compareObjectivesNewest);
    const terminalObjectives = allObjectives
      .filter((goal) => !["active", "paused", "blocked"].includes(goal.status))
      .sort(compareObjectivesNewest);
    const orderedObjectives = [...openObjectives, ...terminalObjectives];
    const objectives = orderedObjectives.slice(0, limit).filter((goal) => canReadInput(goal.projectId, goal.inputId));
    const schedules = (current?.schedules ?? []).slice(0, limit).filter((schedule) => {
      const source = this.activitySources.get(schedule.inputId);
      return source?.projectId === schedule.projectId && source.conversationId === schedule.conversationId &&
        source.author.principalId === access.principalId && source.author.actantId === access.actantId;
    });
    const attention = approvals.slice(0, limit).filter(({ scope }) => !!scope.inputId && canReadInput(scope.projectId, scope.inputId));
    const projects = [...new Set([
      ...deliveries.map((entry) => entry.projectId),
      ...threads.map((entry) => entry.projectId),
      ...objectives.map((entry) => entry.projectId),
      ...schedules.map((entry) => entry.projectId),
      ...attention.map((entry) => entry.scope.projectId),
    ])].sort();
    const status = this.platformStatus();
    const attentionAvailable = status.connected && this.attention.available;
    const deliveryOverflow = liveKeys.length > limit;
    const priorityContexts = new Set<string>([
      ...deliveries.map((entry) => this.contextId(entry.projectId)),
      ...threads.map((entry) => entry.value.contextId ?? this.contextId(entry.projectId)),
      ...objectives.map((entry) => entry.contextId ?? this.contextId(entry.projectId)),
      ...schedules.map((entry) => entry.contextId),
      ...attention.map((entry) => this.contextId(entry.scope.projectId)),
    ]);
    const orderedReadScopes = current?.readScopes
      ? [
          ...current.readScopes.filter((scope) => priorityContexts.has(scope.contextId)),
          ...current.readScopes.filter((scope) => !priorityContexts.has(scope.contextId)),
        ]
      : undefined;
    const activity = current && {
      available: current.available,
      ...(current.historyVersion !== undefined ? { historyVersion: current.historyVersion } : {}),
      truncated: current.truncated,
      openWorkComplete: current.openWorkComplete,
      limit: current.limit,
      objectivesTruncated: current.objectivesTruncated || allObjectives.length > limit,
      schedulesAvailable: current.schedulesAvailable,
      schedulesTruncated: current.schedulesTruncated || (current.schedules?.length ?? 0) > limit,
      delegationsAvailable: current.delegationsAvailable,
      delegationsTruncated: current.delegationsTruncated,
      readScopes: orderedReadScopes?.slice(0, limit),
    };
    const activityOverflow = allThreads.length > limit ||
      (current?.readScopes?.length ?? 0) > limit;
    return { projects, project: (allowed: ReadonlySet<string>) => {
      let budget = runtimeStatusFrameBytes - 512;
      let deliveryBytesTruncated = false, activityBytesTruncated = false,
        attentionBytesTruncated = false,
        openThreadBytesTruncated = false,
        openObjectiveBytesTruncated = false;
      const fit = (value: unknown) => {
        const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
        if (bytes > budget) return false;
        budget -= bytes;
        return true;
      };
      const availableStatus = fit(status);
      const selected = deliveries.filter(({ projectId, value }) => {
        if (!allowed.has(projectId)) return false;
        if (!fit(value)) {
          deliveryBytesTruncated = true;
          return false;
        }
        return true;
      });
      const limitedAttention = attention.filter((entry) => {
        if (!allowed.has(entry.scope.projectId)) return false;
        if (fit(entry)) return true;
        attentionBytesTruncated = true;
        return false;
      });
      const includeActivity = activity && fit(activity);
      const fitsActivity = (value: unknown) => {
        if (fit(value)) return true;
        activityBytesTruncated = true;
        return false;
      };
      const visible = includeActivity
        ? threads
            .filter(({ projectId, value }) => {
              if (!allowed.has(projectId)) return false;
              if (fitsActivity(value)) return true;
              if (value.lifecycle === "open") openThreadBytesTruncated = true;
              return false;
            })
            .map(({ value }) => value)
        : [];
      const threadIds = new Set(visible.map((t) => t.id));
      const contexts = new Set([...allowed].map((id) => this.contextId(id)));
      for (const thread of visible) if (thread.contextId) contexts.add(thread.contextId);
      const limitedGoals = includeActivity
        ? objectives
            .filter((goal) => allowed.has(goal.projectId))
            .map((goal) => ({
              ...goal,
              controlAllowed: this.activitySources.get(goal.inputId)?.author.principalId === access.principalId,
              threadIds: goal.threadIds.filter((id) => threadIds.has(id)),
            }))
            .filter((goal) => {
              if (fitsActivity(goal)) return true;
              if (["active", "paused", "blocked"].includes(goal.status))
                openObjectiveBytesTruncated = true;
              return false;
            })
        : [];
      const limitedSchedules = includeActivity ? schedules.filter((s) => allowed.has(s.projectId) && fitsActivity(s)) : [];
      const deliveryIncomplete = deliveryOverflow || deliveryBytesTruncated;
      const openWorkIncomplete =
        openThreads.length > limit ||
        openObjectives.length > limit ||
        (current?.readScopes?.length ?? 0) > limit ||
        openThreadBytesTruncated ||
        openObjectiveBytesTruncated ||
        deliveryIncomplete;
      const runtime: ConversationRuntime = {
        ...(availableStatus ? status : { ...status, harnesses: null, retainedHarnesses: null, model: "", error: "运行状态超出传输预算，请查看对应页面。" }),
        attention: {
          available: attentionAvailable,
          ...(hasMore || attentionBytesTruncated || approvals.length > limit ? { hasMore: true } : {}),
          approvals: limitedAttention,
        },
        ...(includeActivity && activity ? { activity: {
          ...activity,
          truncated: activity.truncated || activityOverflow || activityBytesTruncated,
          ...(openWorkIncomplete ? { openWorkComplete: false } : {}),
          ...(activityOverflow || activityBytesTruncated || allObjectives.length > limit || (current?.schedules?.length ?? 0) > limit ? { projectionLimited: true as const } : {}),
          ...(activityBytesTruncated ? { objectivesTruncated: true, schedulesTruncated: true } : {}),
          readScopes: activity.readScopes?.filter(({ contextId }) => contexts.has(contextId)),
          threads: visible,
          objectives: limitedGoals,
          schedules: limitedSchedules,
        } } : activity ? { activity: { available: false, truncated: true, projectionLimited: true, openWorkComplete: false, threads: [] } } : {}),
        deliveries: selected.map(({ value }) => value),
      };
      // Carry the exact representation of previously exposed active states
      // until a native terminal value is sent; budget omission is not absence.
      const selectedKeys = new Set(selected.map(({ key }) => key));
      return {
        runtime,
        active: deliveries.filter(({ key, projectId, value }) => allowed.has(projectId) && (
          (["queued", "sending", "running"].includes(value.state) && selectedKeys.has(key)) ||
          (previousActive.includes(key) && !selectedKeys.has(key))
        )).slice(0, limit).map(({ key }) => key),
      };
    } };
  }

  /** Seeing another participant's execution does not grant its steering
   * capability. Both history and navigation must expose controls only to the
   * exact Human/Actant that submitted the immutable initiating input. */
  private platformActivityThreads(
    projects: ReadonlySet<string>,
    inputs: ReadonlySet<string>,
    access: AccessContext,
    includeUnassociated = false,
  ) {
    const continuable = new Set(
      this.state.deliveries.flatMap((delivery) => {
        const author = delivery.platformSource?.author;
        return author?.principalId === access.principalId &&
          author.actantId === access.actantId
          ? [delivery.inputId]
          : [];
      }),
    );
    return (this.state.activity?.threads ?? [])
      .filter((thread) => {
        if (thread.projectId !== null)
          return (
            projects.has(thread.projectId) &&
            !!thread.inputId &&
            inputs.has(thread.inputId)
          );
        // Losing a source in this snapshot cannot erase a previously verified
        // project fence. Facts remain cached, but current grants own visibility.
        const binding = this.state.threadBindings[thread.id];
        if (
          binding &&
          (binding.sessionId !== thread.sessionId ||
            binding.rootId !== thread.rootId ||
            this.contextId(binding.projectId) !== thread.contextId ||
            !projects.has(binding.projectId))
        )
          return false;
        const delivery = this.state.deliveries.find(
          (d) => d.sessionId === thread.sessionId && d.rootId === thread.rootId,
        );
        if (
          delivery?.platformSource &&
          !projects.has(delivery.platformSource.projectId)
        )
          return false;
        const session = this.state.sessions[thread.sessionId];
        return (
          includeUnassociated &&
          thread.conversationId === null &&
          thread.inputId === null &&
          !!session?.platform &&
          thread.contextId === this.contextId(session.projectId) &&
          (this.usesTrustedGateway
            ? this.runtimePrincipalMatches(access.principalId, thread.initiatingPrincipalId)
            : thread.initiatingPrincipalId === access.principalId)
        );
      })
      .map((thread) => {
        if (thread.inputId && continuable.has(thread.inputId)) return thread;
        const {
          continuation: _continuation,
          continuationSource: _continuationSource,
          ...readOnly
        } = thread;
        return readOnly;
      });
  }

  private platformActivityObjectives(
    projects: ReadonlySet<string>,
    inputs: ReadonlySet<string>,
    access: AccessContext,
  ) {
    const threads = new Set(
      (this.state.activity?.threads ?? [])
        .filter(
          (thread) =>
            thread.projectId !== null &&
            projects.has(thread.projectId) &&
            !!thread.inputId &&
            inputs.has(thread.inputId),
        )
        .map((thread) => thread.id),
    );
    return this.state.activity?.objectives
      ?.filter(
        (objective) =>
          projects.has(objective.projectId) && inputs.has(objective.inputId),
      )
      .map((objective) => ({
        ...objective,
        controlAllowed:
          this.activitySources.get(objective.inputId)?.author.principalId ===
          access.principalId,
        threadIds: objective.threadIds.filter((id) => threads.has(id)),
      }));
  }

  private platformActivitySchedules(
    projects: ReadonlySet<string>,
    inputs: ReadonlySet<string>,
    access: AccessContext,
  ) {
    return this.state.activity?.schedules?.filter((schedule) => {
      const source = this.activitySources.get(schedule.inputId);
      return (
        projects.has(schedule.projectId) &&
        inputs.has(schedule.inputId) &&
        source?.projectId === schedule.projectId &&
        source.conversationId === schedule.conversationId &&
        source.author.principalId === access.principalId &&
        source.author.actantId === access.actantId
      );
    });
  }

  /** Freshness is read evidence, not authority to disclose another Context.
   * Derive its visible domain from the same current Platform grants/owned
   * unassociated executions as the actual activity projection. */
  private platformActivityReadScopes(
    projects: ReadonlySet<string>,
    inputs: ReadonlySet<string>,
    access: AccessContext,
    includeUnassociated = false,
  ) {
    const scopes = this.state.activity?.readScopes;
    if (!scopes) return;
    const contexts = new Set(
      [...projects].map((projectId) => this.contextId(projectId)),
    );
    for (const thread of this.platformActivityThreads(
      projects,
      inputs,
      access,
      includeUnassociated,
    ))
      if (thread.contextId) contexts.add(thread.contextId);
    return scopes.filter((scope) => contexts.has(scope.contextId));
  }

  /** Compact, authorization-scoped navigation state. Runtime remains the
   * source of message/activity time; Platform supplies current project grants.
   * No message body or history is copied into the global workspace refresh. */
  platformNavigationSnapshot(
    access: AccessContext,
    projectIds: readonly string[],
    selectedSession?: { sessionId: string; latestSequence: number | null },
  ): {
    runtime: ConversationRuntime;
    activityByProject: Record<string, string>;
    historyVersion: string;
  } {
    const readable = new Set(projectIds);
    const activityByProject: Record<string, string> = {};
    const touch = (projectId: string, createdAt: string) => {
      if (
        !activityByProject[projectId] ||
        activityByProject[projectId] < createdAt
      )
        activityByProject[projectId] = createdAt;
    };
    const deliveriesBySession = new Map<string, StoredDelivery[]>();
    const allowedInputIds = new Set<string>();
    for (const delivery of this.state.deliveries) {
      const source = delivery.platformSource;
      if (!source) continue;
      if (!readable.has(source.projectId)) continue;
      if (
        !this.teamIdentity &&
        source.author.principalId !== access.principalId
      )
        continue;
      allowedInputIds.add(delivery.inputId);
      touch(source.projectId, source.createdAt);
      if (delivery.lastActivityAt)
        touch(source.projectId, delivery.lastActivityAt);
      const session = deliveriesBySession.get(delivery.sessionId) ?? [];
      session.push(delivery);
      deliveriesBySession.set(delivery.sessionId, session);
    }
    for (const [inputId, source] of this.activitySources) {
      if (
        !readable.has(source.projectId) ||
        (!this.teamIdentity && source.author.principalId !== access.principalId)
      )
        continue;
      allowedInputIds.add(inputId);
    }
    // An opaque, authorization-scoped invalidation token. The navigation
    // response never carries message bodies; the Client can reuse its current
    // conversation history only while these durable roots/cursors and grants
    // are identical. A shared default Session may contain several projects.
    const historyVersion = createHash("sha256")
      .update(
        JSON.stringify(
          selectedSession
            ? {
                principalId: access.principalId,
                projects: [...readable].sort(),
                selectedSessionId: selectedSession.sessionId,
                cursor: Math.max(
                  this.state.sessions[selectedSession.sessionId]?.cursor ?? 0,
                  selectedSession.latestSequence ?? 0,
                ),
                deliveries: (
                  deliveriesBySession.get(selectedSession.sessionId) ?? []
                ).map((delivery) => [
                  delivery.inputId,
                  delivery.state,
                  delivery.rootId,
                  delivery.acceptedEventId ?? null,
                  delivery.error,
                  delivery.cancelRequested,
                  delivery.platformHeld,
                ]),
              }
            : {
                principalId: access.principalId,
                projects: [...readable].sort(),
                sessions: [...deliveriesBySession.entries()]
                  .sort(([left], [right]) => left.localeCompare(right))
                  .map(([sessionId, deliveries]) => ({
                    sessionId,
                    cursor: this.state.sessions[sessionId]?.cursor ?? 0,
                    deliveries: deliveries.map((delivery) => [
                      delivery.inputId,
                      delivery.state,
                      delivery.rootId,
                      delivery.acceptedEventId ?? null,
                      delivery.error,
                      delivery.cancelRequested,
                      delivery.platformHeld,
                    ]),
                  })),
              },
        ),
      )
      .digest("hex");
    return {
      activityByProject,
      historyVersion,
      runtime: {
        ...this.platformStatus(),
        attention: {
          available: this.state.connected && this.attention.available,
          ...(this.attention.hasMore ? { hasMore: true } : {}),
          approvals: this.attention.approvals.filter(
            (approval) =>
              readable.has(approval.scope.projectId) &&
              !!approval.scope.inputId &&
              allowedInputIds.has(approval.scope.inputId),
          ),
        },
        ...(this.state.activity
          ? {
              activity: {
                ...this.state.activity,
                readScopes: this.platformActivityReadScopes(
                  readable,
                  allowedInputIds,
                  access,
                  true,
                ),
                threads: this.platformActivityThreads(
                  readable,
                  allowedInputIds,
                  access,
                  true,
                ),
                objectives: this.platformActivityObjectives(
                  readable,
                  allowedInputIds,
                  access,
                ),
                schedules: this.platformActivitySchedules(
                  readable,
                  allowedInputIds,
                  access,
                ),
              },
            }
          : {}),
        deliveries: [...deliveriesBySession.values()]
          .flat()
          .filter((delivery) =>
            ["queued", "sending", "running"].includes(delivery.state),
          )
          .map((delivery) => this.deliveryView(delivery)),
      },
    };
  }

  /** Historical Session identities remain readable by the Runtime. Only
   * Platform-authorized deliveries are current Host work. */
  private activeSessions() {
    return Object.values(this.state.sessions).filter(
      (session) => session.platform,
    );
  }
  private activeDeliveries() {
    return this.state.deliveries.filter(
      (delivery) =>
        !!delivery.platformSource &&
        this.state.sessions[delivery.sessionId]?.platform,
    );
  }
  private activityReadPages = new ActivityReadPages();
  private activityPageReads = new Map<
    string,
    Promise<
      Parameters<NonNullable<ActivityReadDemand["observed"]>>[0] | undefined
    >
  >();
  private activityRefresh: Promise<void> | null = null;
  private activityRefreshPending: {
    includeHistory: boolean;
    sessions: Set<string> | null;
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  } | null = null;
  private activityControlVersion = 0;
  private activityControlRefreshSessions = new Set<string>();
  private activityControlRefresh: Promise<void> | null = null;
  /** Confirmed controls publish their exact receipt immediately. Reconcile
   * after any older read, coalescing only event-triggered follow-up work. */
  private refreshActivityAfterControl(sessionIds: readonly string[]) {
    this.publishWorkspaceChange();
    for (const id of sessionIds) this.activityControlRefreshSessions.add(id);
    if (
      this.activityControlRefresh ||
      !this.activityControlRefreshSessions.size
    )
      return;
    const reconcile = async () => {
      while (this.activityControlRefreshSessions.size) {
        const changed = this.activityControlRefreshSessions;
        this.activityControlRefreshSessions = new Set();
        if (this.activityRefresh) await this.activityRefresh;
        if (this.stopped) return;
        await this.refreshActivity(false, changed);
      }
    };
    // Yield before even preparing the scoped read, so expensive read-model
    // projection cannot occupy the control response's JavaScript turn.
    this.activityControlRefresh = new Promise<void>((resolve) =>
      setTimeout(resolve, 0),
    )
      .then(reconcile)
      .catch((error) =>
        this.reportActivityReadFailure("control", "current", error),
      )
      .finally(() => {
        this.activityControlRefresh = null;
      });
  }
  private rememberReadFailure(
    operation: ConnectionReadFailure["operation"],
    error: unknown,
  ) {
    const diagnostic = hostFailureDiagnostic("runtime.read", error);
    const timeout = diagnostic.errors.some((value) =>
      ["TimeoutError", "AbortError"].includes(value.name),
    );
    const code = timeout
      ? "TimeoutError"
      : error instanceof UpstreamError
        ? `HTTP_${error.status}`
        : (diagnostic.errors.findLast((value) => value.code)?.code ??
          (error instanceof z.ZodError || error instanceof SyntaxError
            ? "ProtocolError"
            : "UnexpectedError"));
    this.lastReadFailure = {
      operation,
      code,
      at: new Date().toISOString(),
      timeoutMs: 8000,
      ...(error instanceof UpstreamError ? { httpStatus: error.status } : {}),
    };
  }
  private readRecovered(operation: ConnectionReadFailure["operation"]) {
    if (
      this.lastReadFailure?.operation === operation &&
      !this.lastReadFailure.recoveredAt
    )
      this.lastReadFailure = {
        ...this.lastReadFailure,
        recoveredAt: new Date().toISOString(),
      };
  }
  private async observedRead(
    operation: ConnectionReadFailure["operation"],
    path: string,
  ) {
    try {
      const value = await this.request(path);
      this.readRecovered(operation);
      return value;
    } catch (error) {
      this.rememberReadFailure(operation, error);
      throw error;
    }
  }
  private reportActivityReadFailure(
    scope: string,
    stage: "current" | "history" | "projection",
    error: unknown,
  ) {
    this.rememberReadFailure(`activity-${stage}`, error);
    const cause = error instanceof RuntimeTransportError ? error.cause : error;
    const timeout =
      cause instanceof Error &&
      ["TimeoutError", "AbortError"].includes(cause.name);
    const kind =
      error instanceof z.ZodError
        ? `schema-${Math.min(error.issues.length, 99)}`
        : error instanceof UpstreamError
          ? `http-${error.status}`
          : error instanceof DomainError && error.code === "forbidden"
            ? "forbidden"
            : timeout
              ? "timeout"
              : error instanceof RuntimeTransportError
                ? "transport"
                : "unexpected";
    // The existing private reporter redacts messages/body/credentials and
    // bounds/rate-limits records. Only fixed stage, hash and error class enter
    // its operation field; never put a Context/Session ID or schema value here.
    try {
      this.host.reportFailure?.(
        `runtime.activity.${stage}:scope-${scope.slice(0, 12)}:${kind}`,
        error,
      );
    } catch {
      // Diagnostic failure is secondary, never a new business/read outcome.
    }
  }
  private refreshActivity(
    includeHistory = true,
    changedSessions?: ReadonlySet<string>,
    demand?: ActivityReadDemand,
  ): Promise<void> {
    if (demand && this.activityRefresh)
      return this.activityRefresh.then(() =>
        this.refreshActivity(includeHistory, changedSessions, demand),
      );
    if (this.activityRefresh) {
      if (!this.activityRefreshPending) {
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        this.activityRefreshPending = {
          includeHistory,
          sessions: changedSessions ? new Set(changedSessions) : null,
          promise,
          resolve,
          reject,
        };
      } else {
        this.activityRefreshPending.includeHistory ||= includeHistory;
        if (!changedSessions) {
          this.activityRefreshPending.sessions = null;
        } else if (this.activityRefreshPending.sessions) {
          for (const id of changedSessions)
            this.activityRefreshPending.sessions.add(id);
        }
      }
      return this.activityRefreshPending.promise;
    }
    this.activityRefresh = this.refreshActivityNow(
      includeHistory,
      changedSessions,
      demand,
    ).finally(() => {
      this.activityRefresh = null;
      const pending = this.activityRefreshPending;
      if (!pending) return;
      this.activityRefreshPending = null;
      void this.refreshActivity(
        pending.includeHistory,
        pending.sessions ?? undefined,
      ).then(pending.resolve, pending.reject);
    });
    return this.activityRefresh;
  }
  /** An explicit inventory read never dispatches the outbox or creates work. */
  async refreshPlatformActivity(
    access: AccessContext = localAccess,
    projectIds?: readonly string[],
    cursor?: string,
  ) {
    const readable = projectIds && new Set(projectIds);
    const permitted = () =>
      this.activeSessions().filter(
        (session) =>
          !readable ||
          readable.has(session.projectId) ||
          (!this.teamIdentity &&
            session.sharedDefault &&
            access.principalId === localAccess.principalId),
      );
    if (
      !cursor &&
      (permitted().length === 0 ||
        (this.needsInitialSessionHydration &&
          this.state.deliveries.length === 0))
    ) {
      const { hydrated, completed } = await this.hydratePlatformSessions(
        access,
        projectIds,
      );
      if (this.platformSessionCandidates && completed)
        this.needsInitialSessionHydration = false;
      if (hydrated.length > 0) void this.refreshAttention();
    }
    const contexts = [
      ...new Set(
        permitted().map((session) => this.contextId(session.projectId)),
      ),
    ].sort();
    if (!contexts.length && !cursor && this.state.connected) {
      this.state.activity = {
        available: true,
        historyVersion: this.activityHistoryVersion,
        truncated: false,
        openWorkComplete: true,
        limit: 50,
        objectivesTruncated: false,
        objectives: [],
        schedulesAvailable: true,
        schedulesTruncated: false,
        schedules: [],
        delegationsAvailable: true,
        delegationsTruncated: false,
        readScopes: [],
        threads: [],
      };
      this.notifyWorkspaceChanges();
      return { hasMore: false, nextCursor: null };
    }
    const canonicalSession = permitted().find(
      (session) => session.sharedDefault,
    );
    const canonical = canonicalSession
      ? contexts.indexOf(this.contextId(canonicalSession.projectId))
      : -1;
    if (canonical > 0) contexts.unshift(...contexts.splice(canonical, 1));
    const owner = () => [
      this.config.url,
      this.config.namespace,
      createHash("sha256").update(this.config.token).digest("hex"),
      access.principalId,
      access.actantId,
      projectIds ? [...projectIds].sort() : null,
    ];
    // A newly admitted Session or its first principal proof changes the read
    // domain, not the Human/connection identity. refreshActivityNow fences that
    // domain before publishing and reports an explicit retry when it changes.
    // The continuation still checks current project grants and Context scope.
    return this.activityReadPages.read({
      owner,
      contexts,
      cursor,
      read: async (contextId, demand) => {
        const key = createHash("sha256")
          .update(
            JSON.stringify([
              owner(),
              contextId,
              { ...demand, observed: undefined },
            ]),
          )
          .digest("hex");
        let pending = this.activityPageReads.get(key);
        if (!pending) {
          if (this.activityPageReads.size >= 128)
            throw new DomainError("conflict", "活动读取繁忙，请稍后重试。");
          const request = this.as(
            this.usesTrustedGateway
              ? { principalId: "morphz-service", actantId: "morphz-agent" }
              : localAccess,
            async () => {
              let observation:
                | Parameters<NonNullable<ActivityReadDemand["observed"]>>[0]
                | undefined;
              await this.refreshActivity(
                demand.history,
                new Set(
                  permitted()
                    .filter(
                      (session) =>
                        this.contextId(session.projectId) === contextId,
                    )
                    .map((session) => session.id),
                ),
                {
                  ...demand,
                  observed: (value) => {
                    observation = value;
                  },
                },
              );
              return observation;
            },
          );
          pending = request.finally(() => {
            if (this.activityPageReads.get(key) === pending)
              this.activityPageReads.delete(key);
          });
          this.activityPageReads.set(key, pending);
        }
        const observation = await pending;
        if (observation) demand.observed?.(observation);
      },
    });
  }
  private async refreshActivityNow(
    includeHistory = true,
    changedSessions?: ReadonlySet<string>,
    demand?: ActivityReadDemand,
  ) {
    const controlVersion = this.activityControlVersion;
    const activity: z.infer<typeof activitySchema> = {
      available: true,
      historyVersion: this.activityHistoryVersion,
      truncated: false,
      openWorkComplete: false,
      limit: demand?.limit ?? 200,
      objectivesTruncated: false,
      objectives: [],
      schedulesAvailable: false,
      schedulesTruncated: false,
      schedules: [],
      threads: [],
    };
    const sessions = this.activeSessions();
    const registeredContextIds = [
      ...new Set(sessions.map((session) => this.contextId(session.projectId))),
    ];
    const changedContexts =
      changedSessions &&
      new Set(
        sessions
          .filter((session) => changedSessions.has(session.id))
          .map((session) => this.contextId(session.projectId)),
      );
    const contextIds = changedContexts
      ? registeredContextIds.filter((id) => changedContexts.has(id))
      : registeredContextIds;
    const previousActivity = this.state.activity;
    const previousSources = this.activitySources;
    const invalidOpenScopes = new Set<string>();
    // Hash each registered domain once, rather than re-filtering the entire
    // registry for every Context before a single visible page can paint.
    const domains = new WeakMap<
      typeof sessions,
      Map<string, typeof sessions>
    >();
    const contextDomain = (contextId: string, domain: typeof sessions) => {
      let grouped = domains.get(domain);
      if (!grouped) {
        grouped = new Map();
        for (const session of domain) {
          const id = this.contextId(session.projectId);
          const rows = grouped.get(id) ?? [];
          rows.push(session);
          grouped.set(id, rows);
        }
        domains.set(domain, grouped);
      }
      return grouped.get(contextId) ?? [];
    };
    const readScopeKey = (contextId: string, domain = sessions) =>
      createHash("sha256")
        .update(
          JSON.stringify([
            this.config.namespace,
            this.config.url,
            this.actor().principalId,
            this.actor().actantId,
            contextId,
            contextDomain(contextId, domain)
              .map((session) => [
                session.id,
                session.projectId,
                session.conversationId ?? null,
                session.sharedDefault,
                session.runtimePrincipalId,
              ])
              .sort(([left], [right]) =>
                String(left).localeCompare(String(right)),
              ),
          ]),
        )
        .digest("hex");
    const initialKeys = new Map(contextIds.map((id) => [id, readScopeKey(id)]));
    const delegatedHistoryDemand = new Set(
      contextIds.filter(() => includeHistory),
    );
    const currentKeys = new Set(
      registeredContextIds.map((id) => readScopeKey(id)),
    );
    for (const key of this.activitySnapshotCache.keys())
      if (!currentKeys.has(key)) this.activitySnapshotCache.delete(key);
    activity.readScopes = contextIds.map((contextId) => ({
      contextId,
      currentAvailable: false,
      historyAvailable: false,
    }));
    const sessionsById = new Map(
      sessions.map((session) => [session.id, session]),
    );
    const deliveries = this.activeDeliveries();
    const sources = new Map<string, PlatformInputSource>();
    const routes = new Map(
      deliveries
        .filter((d) => d.rootId)
        .map((d) => [
          `${d.sessionId}:${d.rootId}`,
          { inputId: d.inputId, source: d.platformSource!, rootId: d.rootId! },
        ]),
    );
    const routeKey = (sessionId: string, id: string, contextId: string) =>
      `${this.config.namespace}:${contextId}:${sessionId}:${id}:${this.actor().principalId}`;
    const scheduledSources = new Map<string, Set<string>>();
    const objectiveSources = new Map<string, string>();
    const threadRoots = new Map<string, string>();
    // Previously verified bindings supply an exact parent-root reference, not
    // project authority. resolveRoot still checks the initiating input below.
    for (const binding of Object.values(this.state.threadBindings)) {
      if (!sessionsById.has(binding.sessionId)) continue;
      threadRoots.set(
        routeKey(
          binding.sessionId,
          binding.id,
          this.contextId(binding.projectId),
        ),
        binding.rootId,
      );
    }
    const retainUnchangedScopes = (
      projection: z.infer<typeof activitySchema>,
      currentSessions = this.activeSessions(),
    ) => {
      const liveContexts = new Set(
        currentSessions.map((session) => this.contextId(session.projectId)),
      );
      // Keep the unavailable observation for an owner retired during the
      // read. Removing its failed scope would turn an empty array into a
      // false claim of verified coverage. No retired entity facts survive.
      projection.readScopes ??= [];
      for (const contextId of liveContexts)
        if (
          !projection.readScopes.some((scope) => scope.contextId === contextId)
        )
          projection.readScopes.push({
            contextId,
            currentAvailable: false,
            historyAvailable: false,
          });
      // An invalidation owns only its changed Contexts. Retain independently
      // accepted read models without reopening their history, source Events or
      // delegated children. A changed actor/Session domain cannot reuse them.
      const retained = new Set(
        registeredContextIds.filter(
          (contextId) =>
            (!initialKeys.has(contextId) ||
              (demand?.append &&
                projection.readScopes!.some(
                  (scope) =>
                    scope.contextId === contextId && scope.currentAvailable,
                ))) &&
            this.activityPublishedScopes.get(contextId)?.key ===
              readScopeKey(contextId, currentSessions),
        ),
      );
      if (previousActivity && retained.size) {
        projection.threads.push(
          ...previousActivity.threads.filter(
            (thread) =>
              !projection.threads.some(
                (value) =>
                  value.id === thread.id &&
                  value.sessionId === thread.sessionId,
              ) &&
              retained.has(
                thread.delegation?.parentContextId ?? thread.contextId ?? "",
              ),
          ),
        );
        projection.objectives!.push(
          ...(previousActivity.objectives ?? []).filter(
            (objective) =>
              !projection.objectives!.some(
                (value) =>
                  value.id === objective.id &&
                  value.sessionId === objective.sessionId,
              ) && retained.has(objective.contextId ?? ""),
          ),
        );
        projection.schedules!.push(
          ...(previousActivity.schedules ?? []).filter(
            (schedule) =>
              !projection.schedules!.some(
                (value) => value.scheduleId === schedule.scheduleId,
              ) && retained.has(schedule.contextId),
          ),
        );
        projection.readScopes = projection.readScopes!.map((scope) =>
          retained.has(scope.contextId) && !initialKeys.has(scope.contextId)
            ? (previousActivity.readScopes?.find(
                (previous) => previous.contextId === scope.contextId,
              ) ?? scope)
            : scope,
        );
        const keptInputs = new Set([
          ...projection.threads.flatMap((thread) =>
            thread.inputId ? [thread.inputId] : [],
          ),
          ...projection.objectives!.map((objective) => objective.inputId),
          ...projection.schedules!.map((schedule) => schedule.inputId),
        ]);
        for (const inputId of keptInputs)
          if (!sources.has(inputId) && previousSources.has(inputId))
            sources.set(inputId, previousSources.get(inputId)!);
        projection.openWorkComplete &&= [...retained].every(
          (id) => this.activityPublishedScopes.get(id)?.complete,
        );
        projection.schedulesAvailable &&= [...retained].every(
          (id) => this.activityPublishedScopes.get(id)?.schedulesAvailable,
        );
        projection.truncated ||= previousActivity.truncated;
        projection.objectivesTruncated ||= previousActivity.objectivesTruncated;
        projection.schedulesTruncated ||= previousActivity.schedulesTruncated;
        projection.delegationsAvailable &&=
          previousActivity.delegationsAvailable ?? false;
        projection.delegationsTruncated ||=
          previousActivity.delegationsTruncated;
      }
    };
    let lookupBudget = 16;
    const resolveRoot = async (
      sessionId: string,
      eventId: string,
      contextId: string,
      visited = new Set<string>(),
    ): Promise<{
      inputId: string;
      source: PlatformInputSource;
      rootId: string;
    } | null> => {
      const key = routeKey(sessionId, eventId, contextId);
      if (visited.has(key)) return null;
      const nextVisited = new Set(visited).add(key);
      const local = routes.get(`${sessionId}:${eventId}`);
      if (local) return local;
      const cached = this.activityRootRoutes.get(key);
      // An enqueue may come from a later input. It must not reattribute a
      // real root that was already verified through the Runtime Event.
      if (cached?.route) return cached.route;
      const inherited = scheduledSources.get(key);
      if (inherited) {
        // Schedule.source_turn_id is a persisted Runtime causal link. Never
        // derive a parent ID from a synthetic root prefix or the selected UI.
        if (inherited.size !== 1) return null;
        const sourceId = [...inherited][0]!;
        const route = await resolveRoot(
          sessionId,
          sourceId,
          contextId,
          nextVisited,
        );
        const session = sessionsById.get(sessionId);
        return route &&
          session &&
          route.source.sharedDefault === session.sharedDefault &&
          this.contextId(route.source.projectId) === contextId &&
          this.objectSessionId(
            route.source.projectId,
            route.source.conversationId,
            route.source.sharedDefault,
          ) === sessionId
          ? route
          : null;
      }
      if (cached && (cached.route || Date.now() - cached.checkedAt < 30_000))
        return cached.route;
      if (lookupBudget-- <= 0) return null;
      let route: {
        inputId: string;
        source: PlatformInputSource;
        rootId: string;
      } | null = null;
      try {
        const event = z
          .object({ event: eventSchema })
          .parse(
            await this.request(
              `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(eventId)}`,
            ),
          ).event;
        if (
          event.id !== eventId ||
          payloadString(event, "session_id") !== sessionId
        )
          return null;
        const rootId = payloadString(event, "root_turn_id");
        if (rootId && rootId !== eventId) {
          route = await resolveRoot(sessionId, rootId, contextId, nextVisited);
        } else if (
          event.topic === "objective/scheduled_created" &&
          payloadString(event, "context_id") === contextId &&
          !!objectiveSources.get(key) &&
          objectiveSources.get(key) === payloadString(event, "objective_id")
        ) {
          const parentId = payloadString(event, "source_thread_id");
          const parentRoot = parentId
            ? threadRoots.get(routeKey(sessionId, parentId, contextId))
            : undefined;
          if (parentRoot) {
            const sourceRoute = await resolveRoot(
              sessionId,
              parentRoot,
              contextId,
              nextVisited,
            );
            const session = sessionsById.get(sessionId);
            if (
              sourceRoute &&
              session &&
              sourceRoute.source.sharedDefault === session.sharedDefault &&
              this.contextId(sourceRoute.source.projectId) === contextId &&
              this.objectSessionId(
                sourceRoute.source.projectId,
                sourceRoute.source.conversationId,
                sourceRoute.source.sharedDefault,
              ) === sessionId
            )
              route = sourceRoute;
          }
        } else {
          const inputId = payloadString(event, "client_message_id");
          const source = inputId
            ? platformSourceFromRuntimeRoot(
                event,
                sessionId,
                inputId,
                (authorId, eventPrincipalId) =>
                  this.runtimePrincipalMatches(authorId, eventPrincipalId),
              )
            : null;
          const session = sessionsById.get(sessionId);
          if (
            source &&
            inputId &&
            session &&
            source.sharedDefault === session.sharedDefault &&
            this.contextId(source.projectId) === contextId &&
            this.objectSessionId(
              source.projectId,
              source.conversationId,
              source.sharedDefault,
            ) === sessionId
          ) {
            route = { inputId, source, rootId: eventId };
          }
        }
      } catch {
        /* Missing provenance never becomes inferred project authority. */
      }
      this.activityRootRoutes.delete(key);
      this.activityRootRoutes.set(key, { checkedAt: Date.now(), route });
      while (this.activityRootRoutes.size > 600)
        this.activityRootRoutes.delete(
          this.activityRootRoutes.keys().next().value!,
        );
      return route;
    };
    try {
      const scheduleLink = z.object({
        id: z.string(),
        thread_id: z.string(),
        source_turn_id: z.string(),
        revision: z.number().int().positive().optional(),
        status: z.string().optional(),
        not_before: z.string().nullable().optional(),
        interval_seconds: z.number().int().positive().nullable().optional(),
        dependency_thread_ids: z.array(z.string()).optional(),
        intent: z.string().optional(),
        created_at: z.string().optional(),
        updated_at: z.string().optional(),
      });
      const scheduleRecord = scheduleLink.extend({
        revision: z.number().int().positive(),
        status: z.enum([
          "queued",
          "paused",
          "dispatched",
          "completed",
          "cancelled",
        ]),
        not_before: z.string().nullable(),
        interval_seconds: z.number().int().positive().nullable(),
        dependency_thread_ids: z.array(z.string()),
        intent: z.string(),
        updated_at: z.string(),
      });
      const schema = z.object({
        context_id: z.string().optional(),
        schedules: z.array(scheduleLink).optional(),
        detail_bounds: z
          .object({
            limit: z.number(),
            has_more_threads: z.boolean(),
            has_more_objectives: z.boolean().optional(),
            has_more_schedules: z.boolean().optional(),
            next_thread_cursor: z.string().max(4096).nullish(),
            next_objective_cursor: z.string().max(4096).nullish(),
            next_schedule_cursor: z.string().max(4096).nullish(),
            next_history_cursor: z.string().max(4096).nullish(),
          })
          .optional(),
        objectives: z
          .array(
            z.object({
              body_loaded: z.boolean().optional(),
              wait_head: dependencyHeadSchema,
              readiness: z.object({
                state: z.string(),
                dependency_ids: z.array(z.string()).optional(),
              }),
              dependencies: z
                .array(
                  z.object({
                    id: z.string(),
                    owner_kind: z.string(),
                    owner_id: z.string(),
                    owner_generation: z.number(),
                    dependency_kind: z.string(),
                    dependency_id: z.string().optional(),
                    metadata: z.record(z.string(), z.unknown()).optional(),
                    required: z.boolean(),
                    status: z.string(),
                  }),
                )
                .optional(),
              source: runtimeSchedulerSourceSchema,
              objective: z.object({
                id: z.string(),
                context_id: z.string(),
                coordinator_session_id: z.string(),
                source_event_id: z.string(),
                stated_objective: z.string(),
                status: z.string(),
                revision: z.number().int().positive(),
                generation: z.number().int().positive().optional(),
                status_reason: z.string().nullable(),
                parent_objective_id: z.string().nullable(),
                wait_condition: z
                  .object({
                    kind: z.string(),
                    session_id: z.string().optional(),
                    request_id: z.string().nullish(),
                  })
                  .nullish(),
                updated_at: z.string(),
              }),
            }),
          )
          .optional(),
        threads: z.array(
          z.object({
            dependencies: threadWaitDependenciesSchema,
            wait_head: threadWaitHeadSchema,
            source: runtimeSchedulerSourceSchema,
            response_annotations: z.unknown().optional(),
            user_input_request: pendingUserInputRequestSchema.nullish(),
            execution_model: executionModelSchema.nullish(),
            execution_target: executionTargetSummarySchema.nullish(),
            intent: z.string().nullable().optional(),
            phase: z.string(),
            job_count: z.number().int().nonnegative().optional().catch(undefined),
            schedules: z.array(scheduleLink).optional(),
            activations: z
              .array(
                z.object({
                  activation: z
                    .object({
                      trigger_kind: z.string(),
                      root_turn_id: z.string(),
                      session_id: z.string(),
                      context_id: z.string(),
                    })
                    .optional()
                    .catch(undefined),
                  jobs: z.array(
                    z.object({
                      job: z.object({
                        thread_id: z.string(),
                        session_id: z.string(),
                        context_id: z.string(),
                        status: z.string(),
                      }),
                    }),
                  ),
                }),
              )
              .optional(),
            outcome: z
              .object({
                terminal_kind: z.string(),
                disposition: z.string(),
                summary: z.string().nullable(),
                created_at: z.string(),
              })
              .nullable()
              .optional(),
            thread: z
              .object({
                id: z.string(),
                kind: z.string().optional(),
                session_id: z.string(),
                context_id: z.string(),
                root_turn_id: z.string(),
                initiating_principal_id: z.string().nullable().optional(),
                lifecycle: z.string(),
                executor_kind: z.string().optional(),
                generation: z.unknown().optional(),
                control_state: z.string().optional(),
                created_at: z.string().optional(),
                supervision: z
                  .object({
                    supervisor_kind: z.string(),
                    supervisor_id: z.string().nullable(),
                    parent_thread_id: z.string().nullable().optional(),
                  })
                  .passthrough()
                  .optional(),
                revision: z.number(),
                updated_at: z.string(),
              })
              .passthrough(),
          }),
        ),
      });
      const MAX_RETAINED_HISTORY_THREADS = 500;
      const MAX_RETAINED_HISTORY_OBJECTIVES = 500;
      const TERMINAL_LIFECYCLES = new Set([
        "completed",
        "failed",
        "cancelled",
      ]);
      const parseSnapshotTime = (stamp: string | undefined) => {
        if (!stamp) return Number.NEGATIVE_INFINITY;
        const parsed = Date.parse(stamp);
        return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
      };
      type SnapshotPayload = z.infer<typeof schema>;
      type SnapshotThread = SnapshotPayload["threads"][number];
      type SnapshotObjective = NonNullable<
        SnapshotPayload["objectives"]
      >[number];
      const mergeHistoryThreads = (
        incomingRows: readonly SnapshotThread[],
        existingRows: readonly SnapshotThread[],
      ): SnapshotThread[] => {
        const byId = new Map<string, SnapshotThread>();
        for (const entry of existingRows) {
          if (!TERMINAL_LIFECYCLES.has(entry.thread.lifecycle)) continue;
          byId.set(entry.thread.id, { ...entry, schedules: [] });
        }
        for (const entry of incomingRows) {
          const prev = byId.get(entry.thread.id);
          if (
            !prev ||
            entry.thread.revision > prev.thread.revision ||
            (entry.thread.revision === prev.thread.revision &&
              entry.thread.updated_at >= prev.thread.updated_at)
          ) {
            byId.set(entry.thread.id, entry);
          }
        }
        return [...byId.values()]
          .sort((left, right) => {
            const leftTime = parseSnapshotTime(
              left.outcome?.created_at ?? left.thread.updated_at,
            );
            const rightTime = parseSnapshotTime(
              right.outcome?.created_at ?? right.thread.updated_at,
            );
            return (
              rightTime - leftTime ||
              parseSnapshotTime(right.thread.updated_at) -
                parseSnapshotTime(left.thread.updated_at) ||
              left.thread.id.localeCompare(right.thread.id)
            );
          })
          .slice(0, MAX_RETAINED_HISTORY_THREADS);
      };
      const mergeHistoryObjectives = (
        incomingRows: readonly SnapshotObjective[],
        existingRows: readonly SnapshotObjective[],
      ): SnapshotObjective[] => {
        const byId = new Map<string, SnapshotObjective>();
        for (const entry of existingRows) {
          if (!TERMINAL_LIFECYCLES.has(entry.objective.status)) continue;
          byId.set(entry.objective.id, entry);
        }
        for (const entry of incomingRows) {
          const prev = byId.get(entry.objective.id);
          if (
            !prev ||
            entry.objective.revision > prev.objective.revision ||
            (entry.objective.revision === prev.objective.revision &&
              entry.objective.updated_at >= prev.objective.updated_at)
          ) {
            byId.set(entry.objective.id, entry);
          }
        }
        return [...byId.values()]
          .sort(
            (left, right) =>
              parseSnapshotTime(right.objective.updated_at) -
                parseSnapshotTime(left.objective.updated_at) ||
              left.objective.id.localeCompare(right.objective.id),
          )
          .slice(0, MAX_RETAINED_HISTORY_OBJECTIVES);
      };
      const snapshots: {
        contextId: string;
        currentAvailable: boolean;
        currentComplete: boolean;
        currentSchedulesAvailable: boolean;
        historyAvailable: boolean;
        hasCachedHistory: boolean;
        historyRetained?: boolean;
        historyLastPageFull: boolean;
        active: z.infer<typeof schema>;
        history: z.infer<typeof schema>;
      }[] = [];
      type ObjectiveView = NonNullable<
        z.infer<typeof schema>["objectives"]
      >[number];
      const resolveObjectiveRoot = async (
        value: ObjectiveView,
        contextId: string,
      ) => {
        const { objective, source } = value;
        if (!source) return null;
        // Creation is a Runtime fact; source_refs and the current work surface
        // are not ownership. Its creating Evaluation can be long absent from
        // the bounded Thread history without hiding an authorized Objective.
        if (
          source.event_id !== objective.source_event_id ||
          source.context_id !== contextId ||
          source.context_id !== objective.context_id ||
          source.session_id !== objective.coordinator_session_id
        )
          return null;
        return resolveRoot(source.session_id, source.root_turn_id, contextId);
      };
      const resolveThreadRoot = async (
        value: z.infer<typeof schema>["threads"][number],
        contextId: string,
      ) => {
        const { source, thread } = value;
        if (
          !source ||
          source.context_id !== contextId ||
          thread.context_id !== contextId ||
          source.session_id !== thread.session_id
        )
          return null;
        return resolveRoot(source.session_id, source.root_turn_id, contextId);
      };
      for (const contextId of contextIds) {
        const key = initialKeys.get(contextId)!;
        const cached = this.activitySnapshotCache.get(key);
        const historyVersion = this.activityHistoryDirty.get(contextId);
        // Background execution never opens a history page. A mounted visible
        // reader explicitly asks after a relevant generation changes.
        const readHistory = includeHistory;
        const readCurrent =
          demand?.current ??
          (!changedSessions ||
            sessions.some(
              (session) =>
                changedSessions.has(session.id) &&
                this.contextId(session.projectId) === contextId,
            ));
        const read = async (terminal: boolean) => {
          try {
            const value = schema.parse(
              await this.request(
                `/api/admin/contexts/${encodeURIComponent(contextId)}/scheduler?include_terminal=${terminal}&limit=${demand?.limit ?? (terminal ? 50 : 200)}&include_job_details=false` +
                  (terminal ? "&thread_kind=execution" : "") +
                  (demand
                    ? "&" +
                      new URLSearchParams({
                        ...(terminal ? { history_only: "true" } : {}),
                        ...(demand.append
                          ? {
                              collection: demand.cursors?.objective_cursor
                                ? "objectives"
                                : demand.cursors?.schedule_cursor
                                  ? "schedules"
                                  : "threads",
                            }
                          : {}),
                        ...Object.fromEntries(
                          Object.entries(demand.cursors ?? {}).filter(
                            ([key]) =>
                              terminal
                                ? [
                                    "history_cursor",
                                    "objective_cursor",
                                  ].includes(key)
                                : key !== "history_cursor",
                          ),
                        ),
                      }).toString()
                    : ""),
              ),
            );
            if (value.context_id !== undefined)
              z.literal(contextId).parse(value.context_id);
            if (
              demand &&
              [
                value.threads,
                value.objectives ?? [],
                value.schedules ?? [],
              ].some((rows) => rows.length > demand.limit)
            )
              throw new DomainError(
                "invalid",
                "Runtime 返回的活动页超过读取上限。",
              );
            this.readRecovered(
              terminal ? "activity-history" : "activity-current",
            );
            if (
              terminal &&
              this.activityHistoryDirty.get(contextId) === historyVersion
            )
              this.activityHistoryDirty.delete(contextId);
            return { value, denied: false };
          } catch (error) {
            this.reportActivityReadFailure(
              key,
              terminal ? "history" : "current",
              error,
            );
            return {
              value: undefined,
              denied:
                (error instanceof UpstreamError &&
                  [401, 403, 404].includes(error.status)) ||
                (error instanceof DomainError &&
                  ["forbidden", "not_found"].includes(error.code)),
            };
          }
        };
        // Prioritize the small current inventory; a large terminal aggregate
        // must not monopolize the same SQLite-backed service beside it.
        const currentRead = readCurrent
          ? await read(false)
          : { value: undefined, denied: false };
        const historyRead =
          readHistory && !currentRead.denied
            ? await read(true)
            : { value: undefined, denied: false };
        const changed = key !== readScopeKey(contextId, this.activeSessions());
        const denied = currentRead.denied || historyRead.denied || changed;
        if (changed)
          this.reportActivityReadFailure(
            key,
            "current",
            new DomainError("forbidden", "Activity read scope changed."),
          );
        const currentAvailable =
          !denied &&
          (!!currentRead.value ||
            (!readCurrent &&
              (demand
                ? this.activityPublishedScopes.get(contextId)?.key === key &&
                  !!previousActivity?.readScopes?.some(
                    (scope) =>
                      scope.contextId === contextId && scope.currentAvailable,
                  )
                : !!cached?.active)));
        const historyAvailable = !denied && !!historyRead.value;
        const empty: z.infer<typeof schema> = {
          threads: [],
          objectives: [],
          schedules: [],
        };
        const previousActive = schema.safeParse(cached?.active);
        const previousHistory = schema.safeParse(cached?.history);
        let mergedHistoryPayload: z.infer<typeof schema> | undefined;
        let effectiveHistoryBounds = historyRead.value?.detail_bounds;
        let nextHistoryExpanded = cached?.historyExpanded ?? false;
        let nextHistoryLastPageFull =
          cached?.historyLastPageFull ??
          (previousHistory.success &&
            previousHistory.data.threads.length >=
              (previousHistory.data.detail_bounds?.limit ?? 200));
        let nextHistoryFrontier = cached?.historyFrontier;
        let nextHistoryObjectivesExpanded =
          cached?.historyObjectivesExpanded ?? false;
        let nextHistoryObjectivesFrontier = cached?.historyObjectivesFrontier;

        if (!denied && historyRead.value) {
          const incoming = historyRead.value;
          const prev = previousHistory.success ? previousHistory.data : undefined;
          const incomingBounds = incoming.detail_bounds;
          const isAppend = demand?.append === true;
          const isObjectiveContinuation = Boolean(
            demand?.cursors?.objective_cursor,
          );
          let nextThreads: SnapshotThread[];
          let nextObjectives: SnapshotObjective[] | undefined;

          if (isAppend && prev) {
            nextThreads = mergeHistoryThreads(incoming.threads, prev.threads);
            nextObjectives =
              incoming.objectives !== undefined || prev.objectives !== undefined
                ? mergeHistoryObjectives(
                    incoming.objectives ?? [],
                    prev.objectives ?? [],
                  )
                : undefined;
            if (!isObjectiveContinuation) {
              nextHistoryExpanded = true;
              nextHistoryLastPageFull =
                incoming.threads.length >= (incomingBounds?.limit ?? 200);
              nextHistoryFrontier = {
                has_more_threads: Boolean(incomingBounds?.has_more_threads),
                next_history_cursor:
                  incomingBounds?.next_history_cursor ?? null,
              };
            } else {
              nextHistoryObjectivesExpanded = true;
              nextHistoryObjectivesFrontier = {
                has_more_objectives: incomingBounds?.has_more_objectives,
                next_objective_cursor:
                  incomingBounds?.next_objective_cursor ?? null,
              };
            }
            effectiveHistoryBounds = incomingBounds;
          } else if (isAppend) {
            nextThreads = incoming.threads;
            nextObjectives = incoming.objectives;
            if (!isObjectiveContinuation) {
              nextHistoryExpanded = true;
              nextHistoryLastPageFull =
                incoming.threads.length >= (incomingBounds?.limit ?? 200);
              nextHistoryFrontier = {
                has_more_threads: Boolean(incomingBounds?.has_more_threads),
                next_history_cursor:
                  incomingBounds?.next_history_cursor ?? null,
              };
            } else {
              nextHistoryObjectivesExpanded = true;
              nextHistoryObjectivesFrontier = {
                has_more_objectives: incomingBounds?.has_more_objectives,
                next_objective_cursor:
                  incomingBounds?.next_objective_cursor ?? null,
              };
            }
            effectiveHistoryBounds = incomingBounds;
          } else {
            // Head refresh: preserve previously expanded pages only when the
            // refreshed head overlaps (or proves complete coverage) without gap.
            const headCoversAllThreads =
              incomingBounds?.has_more_threads === false;
            const incomingThreadIds = new Set(
              incoming.threads.map((entry) => entry.thread.id),
            );
            const hasThreadOverlap =
              Boolean(cached?.historyExpanded && prev?.threads.length) &&
              prev!.threads.some((entry) =>
                incomingThreadIds.has(entry.thread.id),
              );
            const mergedCandidates = hasThreadOverlap
              ? mergeHistoryThreads(incoming.threads, prev!.threads)
              : [];
            const mergedUniqueCount = hasThreadOverlap
              ? new Set([
                  ...prev!.threads
                    .filter((entry) =>
                      TERMINAL_LIFECYCLES.has(entry.thread.lifecycle),
                    )
                    .map((entry) => entry.thread.id),
                  ...incoming.threads.map((entry) => entry.thread.id),
                ]).size
              : 0;
            if (
              !headCoversAllThreads &&
              hasThreadOverlap &&
              mergedUniqueCount <= MAX_RETAINED_HISTORY_THREADS &&
              cached?.historyFrontier
            ) {
              nextThreads = mergedCandidates;
              nextHistoryExpanded = true;
            } else {
              nextThreads = incoming.threads;
              nextHistoryExpanded = false;
              nextHistoryLastPageFull =
                incoming.threads.length >= (incomingBounds?.limit ?? 200);
              nextHistoryFrontier = {
                has_more_threads: Boolean(incomingBounds?.has_more_threads),
                next_history_cursor:
                  incomingBounds?.next_history_cursor ?? null,
              };
            }

            const headCoversAllObjectives =
              incomingBounds?.has_more_objectives === false;
            const incomingObjIds = new Set(
              (incoming.objectives ?? []).map((entry) => entry.objective.id),
            );
            const hasObjOverlap =
              Boolean(
                cached?.historyObjectivesExpanded && prev?.objectives?.length,
              ) &&
              prev!.objectives!.some((entry) =>
                incomingObjIds.has(entry.objective.id),
              );
            const mergedObjCandidates =
              hasObjOverlap && incoming.objectives !== undefined
                ? mergeHistoryObjectives(
                    incoming.objectives,
                    prev!.objectives!,
                  )
                : [];
            const mergedObjCount =
              hasObjOverlap && incoming.objectives !== undefined
                ? new Set([
                    ...prev!.objectives!
                      .filter((entry) =>
                        TERMINAL_LIFECYCLES.has(entry.objective.status),
                      )
                      .map((entry) => entry.objective.id),
                    ...incoming.objectives.map((entry) => entry.objective.id),
                  ]).size
                : 0;
            if (
              !headCoversAllObjectives &&
              hasObjOverlap &&
              incoming.objectives !== undefined &&
              mergedObjCount <= MAX_RETAINED_HISTORY_OBJECTIVES &&
              cached?.historyObjectivesFrontier
            ) {
              nextObjectives = mergedObjCandidates;
              nextHistoryObjectivesExpanded = true;
            } else {
              nextObjectives = incoming.objectives;
              nextHistoryObjectivesExpanded = false;
              nextHistoryObjectivesFrontier = {
                has_more_objectives: incomingBounds?.has_more_objectives,
                next_objective_cursor:
                  incomingBounds?.next_objective_cursor ?? null,
              };
            }

            effectiveHistoryBounds = incomingBounds
              ? {
                  ...incomingBounds,
                  ...(nextHistoryExpanded && nextHistoryFrontier
                    ? {
                        has_more_threads: nextHistoryFrontier.has_more_threads,
                        next_history_cursor:
                          nextHistoryFrontier.next_history_cursor,
                      }
                    : {}),
                  ...(nextHistoryObjectivesExpanded &&
                  nextHistoryObjectivesFrontier
                    ? {
                        has_more_objectives:
                          nextHistoryObjectivesFrontier.has_more_objectives,
                        next_objective_cursor:
                          nextHistoryObjectivesFrontier.next_objective_cursor,
                      }
                    : {}),
                }
              : undefined;
          }

          mergedHistoryPayload = {
            ...incoming,
            threads: nextThreads,
            ...(nextObjectives !== undefined
              ? { objectives: nextObjectives }
              : {}),
            ...(effectiveHistoryBounds
              ? { detail_bounds: effectiveHistoryBounds }
              : {}),
          };
        }

        if (denied) this.activitySnapshotCache.delete(key);
        else {
          const next = {
            ...cached,
            ...(currentRead.value ? { active: currentRead.value } : {}),
            ...(mergedHistoryPayload
              ? {
                  history: mergedHistoryPayload,
                  historyExpanded: nextHistoryExpanded,
                  historyLastPageFull: nextHistoryLastPageFull,
                  historyFrontier: nextHistoryFrontier,
                  historyObjectivesExpanded: nextHistoryObjectivesExpanded,
                  historyObjectivesFrontier: nextHistoryObjectivesFrontier,
                }
              : {}),
          };
          if (next.active || next.history) {
            this.activitySnapshotCache.delete(key);
            this.activitySnapshotCache.set(key, next);
          }
          while (this.activitySnapshotCache.size > 16)
            this.activitySnapshotCache.delete(
              this.activitySnapshotCache.keys().next().value!,
            );
        }
        demand?.observed?.({
          currentAvailable,
          historyAvailable,
          current: currentRead.value?.detail_bounds,
          history: effectiveHistoryBounds,
        });
        const active =
          denied || (demand && !readCurrent)
            ? empty
            : (currentRead.value ??
              (previousActive.success ? previousActive.data : empty));
        // A failed historical read may retain known terminal facts, never a
        // previous open Thread/timer/goal that current inventory did not read.
        const history = denied
          ? empty
          : (mergedHistoryPayload ??
            (previousHistory.success
              ? {
                  ...previousHistory.data,
                  threads: previousHistory.data.threads
                    .filter((value) =>
                      ["completed", "failed", "cancelled"].includes(
                        value.thread.lifecycle,
                      ),
                    )
                    .map((value) => ({ ...value, schedules: [] })),
                  objectives: previousHistory.data.objectives?.filter((value) =>
                    ["completed", "failed", "cancelled"].includes(
                      value.objective.status,
                    ),
                  ),
                  schedules: [],
                }
              : empty));
        snapshots.push({
          contextId,
          currentAvailable,
          // A terminal continuation deliberately does not reread current
          // collections. Keep their accepted, same-domain coverage witness;
          // an empty page projection is not a new current observation.
          currentComplete:
            currentAvailable &&
            (demand && !readCurrent
              ? !!this.activityPublishedScopes.get(contextId)?.complete
              : !!active.objectives &&
                !!active.detail_bounds &&
                active.detail_bounds.has_more_threads === false &&
                active.detail_bounds.has_more_objectives === false),
          currentSchedulesAvailable:
            currentAvailable &&
            (demand && !readCurrent
              ? !!this.activityPublishedScopes.get(contextId)
                  ?.schedulesAvailable
              : active.schedules !== undefined),
          historyAvailable,
          hasCachedHistory: previousHistory.success,
          ...(!readHistory && !denied ? { historyRetained: true } : {}),
          historyLastPageFull: nextHistoryLastPageFull,
          active,
          history,
        });
      }
      activity.readScopes = snapshots.map(
        ({
          contextId,
          currentAvailable,
          historyAvailable,
          historyRetained,
        }) => ({
          contextId,
          currentAvailable,
          historyAvailable,
          ...(historyRetained ? { historyRetained } : {}),
        }),
      );
      activity.available = snapshots.every((value) => value.currentAvailable);
      for (const { contextId, active, history } of snapshots) {
        const known = new Map(
          [...history.threads, ...active.threads].flatMap(({ thread }) =>
            sessionsById.has(thread.session_id) &&
            thread.context_id === contextId
              ? [[thread.id, thread] as const]
              : [],
          ),
        );
        for (const thread of known.values())
          threadRoots.set(
            routeKey(thread.session_id, thread.id, contextId),
            thread.root_turn_id,
          );
        const schedules = [
          ...(history.schedules ?? []),
          ...(active.schedules ?? []),
          ...[...history.threads, ...active.threads].flatMap((value) =>
            (value.schedules ?? []).filter(
              (schedule) => schedule.thread_id === value.thread.id,
            ),
          ),
        ];
        for (const schedule of schedules) {
          const thread = known.get(schedule.thread_id);
          if (
            !thread ||
            !schedule.source_turn_id ||
            schedule.source_turn_id === thread.root_turn_id
          )
            continue;
          const key = routeKey(
            thread.session_id,
            thread.root_turn_id,
            contextId,
          );
          const links = scheduledSources.get(key) ?? new Set<string>();
          links.add(schedule.source_turn_id);
          scheduledSources.set(key, links);
        }
        for (const { objective } of [
          ...(history.objectives ?? []),
          ...(active.objectives ?? []),
        ])
          if (
            objective.context_id === contextId &&
            sessionsById.has(objective.coordinator_session_id)
          )
            objectiveSources.set(
              routeKey(
                objective.coordinator_session_id,
                objective.source_event_id,
                contextId,
              ),
              objective.id,
            );
      }
      // include_terminal=false is the Runtime's bounded open-work inventory:
      // open Threads and active/paused/blocked Objectives. Its explicit bounds
      // can prove current coverage even when terminal history is incomplete.
      // This Host's tracked Platform Sessions define the authority domain.
      // An empty registry is a complete empty domain, not a statement about
      // unrelated Runtime Sessions; connection/availability remain separate.
      activity.openWorkComplete =
        activity.available && (snapshots.length > 0 || sessions.length === 0);
      for (const { currentComplete } of snapshots)
        activity.openWorkComplete &&= currentComplete;
      // Reserve the existing source-lookup budget for current work in every
      // Context before any terminal history. History must not starve an open
      // Thread or an Objective of its exact persisted initiating-input route.
      for (const { contextId, active } of snapshots) {
        for (const value of active.threads) {
          const t = value.thread;
          if (!sessionsById.has(t.session_id)) continue;
          if (t.context_id !== contextId || t.lifecycle !== "open") {
            activity.openWorkComplete = false;
            invalidOpenScopes.add(contextId);
          }
          // Resolve association opportunistically; current execution coverage
          // is established by the authoritative inventory, not this link.
          await resolveThreadRoot(value, contextId);
        }
        for (const value of active.objectives ?? []) {
          const { objective } = value;
          if (!sessionsById.has(objective.coordinator_session_id)) continue;
          if (
            objective.context_id !== contextId ||
            !["active", "paused", "blocked"].includes(objective.status) ||
            !(await resolveObjectiveRoot(value, contextId))
          ) {
            activity.openWorkComplete = false;
            invalidOpenScopes.add(contextId);
          }
        }
      }
      // Current timers have the same source-lookup priority as open work.
      // Terminal history must not exhaust the bounded Event budget before a
      // future reminder's exact initiating root has been verified.
      const isHostManagedSchedule = (
        record: { id: string; thread_id: string; source_turn_id: string },
        thread: { id: string; session_id: string; root_turn_id: string } | undefined,
      ) => {
        if (!thread) return false;
        const session = sessionsById.get(thread.session_id);
        return (
          !!session?.platform &&
          !session.sharedDefault &&
          record.thread_id === thread.id &&
          record.source_turn_id === `client-schedule-${record.id}` &&
          thread.root_turn_id === record.source_turn_id
        );
      };
      for (const { contextId, active, history } of snapshots) {
        const owners = new Map(
          [...history.threads, ...active.threads].flatMap(({ thread }) =>
            sessionsById.has(thread.session_id) &&
            thread.context_id === contextId
              ? [[thread.id, thread] as const]
              : [],
          ),
        );
        for (const record of (active.schedules ?? []).slice(0, 200)) {
          const owner = owners.get(record.thread_id);
          if (
            owner &&
            !isHostManagedSchedule(record, owner) &&
            (["queued", "paused"].includes(record.status ?? "") ||
              (record.status === "dispatched" &&
                record.interval_seconds != null))
          )
            await resolveRoot(
              owner.session_id,
              record.source_turn_id,
              contextId,
            );
        }
      }
      // Spend remaining bounded root-lookup budget on the newest terminal
      // executions first (while keeping the authoritative projection push order).
      const terminalCandidates = snapshots.flatMap(({ contextId, history }) =>
        history.threads
          .filter(
            ({ thread }) =>
              sessionsById.has(thread.session_id) &&
              thread.context_id === contextId &&
              thread.lifecycle !== "open",
          )
          .map((value) => ({ contextId, value })),
      );
      const parseRawRank = (stamp: string | undefined) => {
        if (!stamp) return Number.NEGATIVE_INFINITY;
        const parsed = Date.parse(stamp);
        return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
      };
      terminalCandidates.sort((left, right) => {
        const leftExec = Number(left.value.thread.kind === "execution");
        const rightExec = Number(right.value.thread.kind === "execution");
        if (rightExec !== leftExec) return rightExec - leftExec;
        const leftTime = parseRawRank(
          left.value.outcome?.created_at ?? left.value.thread.updated_at,
        );
        const rightTime = parseRawRank(
          right.value.outcome?.created_at ?? right.value.thread.updated_at,
        );
        return (
          rightTime - leftTime ||
          parseRawRank(right.value.thread.updated_at) -
            parseRawRank(left.value.thread.updated_at) ||
          left.value.thread.id.localeCompare(right.value.thread.id)
        );
      });
      for (const { contextId, value } of terminalCandidates) {
        if (lookupBudget <= 0) break;
        await resolveThreadRoot(value, contextId);
      }
      for (const {
        contextId,
        active,
        history,
        historyAvailable,
        historyRetained,
        hasCachedHistory,
        historyLastPageFull,
        currentSchedulesAvailable,
      } of snapshots) {
        if (!historyAvailable && !(historyRetained && hasCachedHistory)) {
          activity.truncated = true;
          activity.objectivesTruncated = true;
        }
        activity.truncated ||= [active, history].some(
          (view) =>
            view.detail_bounds?.has_more_threads ?? view.threads.length >= 200,
        );
        // The existing Runtime caps its recent terminal query at limit (not
        // limit + 1). A full history page cannot prove there is no older row,
        // even when its detail_bounds flag is false.
        activity.truncated ||= historyLastPageFull;
        activity.objectivesTruncated ||=
          !history!.objectives ||
          (history!.detail_bounds?.has_more_objectives ??
            history!.objectives.length >= 200);
        const threads = new Map(
          history!.threads.map((value) => [value.thread.id, value]),
        );
        for (const value of active!.threads) {
          const previous = threads.get(value.thread.id);
          if (
            !previous ||
            value.thread.revision > previous.thread.revision ||
            value.thread.updated_at > previous.thread.updated_at ||
            (value.thread.revision === previous.thread.revision &&
              value.thread.updated_at === previous.thread.updated_at)
          )
            threads.set(value.thread.id, value);
        }
        const ownerThreads = new Map(
          [...history.threads, ...active.threads].flatMap(({ thread }) =>
            sessionsById.has(thread.session_id) &&
            thread.context_id === contextId
              ? [[thread.id, thread] as const]
              : [],
          ),
        );
        const records = new Map<string, z.infer<typeof scheduleLink>>();
        const conflictingIds = new Set<string>();
        for (const record of [
          ...(history.schedules ?? []),
          ...(active.schedules ?? []),
          ...[...history.threads, ...active.threads].flatMap((value) =>
            (value.schedules ?? []).filter(
              (schedule) => schedule.thread_id === value.thread.id,
            ),
          ),
        ]) {
          if (!scheduleRecord.safeParse(record).success)
            activity.schedulesTruncated = true;
          const previous = records.get(record.id);
          if (
            previous &&
            (previous.thread_id !== record.thread_id ||
              previous.source_turn_id !== record.source_turn_id)
          )
            conflictingIds.add(record.id);
          if (!previous || (record.revision ?? 0) >= (previous.revision ?? 0))
            records.set(record.id, record);
        }
        const deferredScheduleByThreadId = new Map<
          string,
          { scheduleId: string; status: "queued" | "paused"; revision: number }
        >();
        if (currentSchedulesAvailable) {
          for (const raw of records.values()) {
            if (conflictingIds.has(raw.id)) continue;
            const parsed = scheduleRecord.safeParse(raw);
            if (!parsed.success) continue;
            const record = parsed.data;
            if (record.status !== "queued" && record.status !== "paused")
              continue;
            if (!ownerThreads.has(record.thread_id)) continue;
            const prev = deferredScheduleByThreadId.get(record.thread_id);
            if (!prev || record.revision >= prev.revision) {
              deferredScheduleByThreadId.set(record.thread_id, {
                scheduleId: record.id,
                status: record.status,
                revision: record.revision,
              });
            }
          }
        }
        const primaryObjectives = new Map<
          string,
          { id: string; generation: number }
        >();
        for (const value of threads.values()) {
          const t = value.thread,
            session = sessionsById.get(t.session_id);
          if (!session || t.context_id !== contextId) continue;
          const route = await resolveThreadRoot(value, contextId);
          const source = route?.source;
          // Missing provenance is not a missing execution. Retain facts and
          // exact read ownership without inventing project/input authority.
          if (route) sources.set(route.inputId, route.source);
          const delivery = deliveries.find(
            (d) =>
              d.sessionId === t.session_id &&
              d.inputId === route?.inputId &&
              d.rootId === route?.rootId &&
              !d.supplement,
          );
          const target = delivery
            ? continuationTarget(t, delivery.inputId, t.id)
            : undefined;
          const primary =
            route && continuationTarget(t, route!.inputId, t.id)?.objective;
          if (primary) primaryObjectives.set(t.id, primary);
          // plan_infer.intent is the Runtime's evaluator prompt, not a user
          // task title. Its verified annotations supply display text; absent
          // metadata must not become a copy of the input or an internal prompt.
          const threadTitle =
            t.executor_kind === "plan_infer"
              ? ""
              : activityIntentTitle(value.intent, source) || "后台执行";
          const wait = threadWaitProjection(value);
          const deferredCandidate = deferredScheduleByThreadId.get(t.id);
          const verifiedDeferred =
            t.lifecycle === "open" &&
            ["idle", "waiting"].includes(value.phase) &&
            !value.user_input_request &&
            !wait.waitKinds?.some(
              (k) => k !== "timer" && k !== "schedule_resume",
            ) &&
            deferredCandidate
              ? deferredCandidate
              : undefined;
          activity.threads.push({
            id: t.id,
            kind: t.kind,
            projectId: source?.projectId ?? null,
            conversationId: source?.conversationId ?? null,
            inputId: route?.inputId ?? null,
            rootId: t.root_turn_id,
            sessionId: t.session_id,
            contextId: t.context_id,
            initiatingPrincipalId: t.initiating_principal_id ?? null,
            title: threadTitle,
            ...(value.execution_model
              ? { executionModel: value.execution_model }
              : {}),
            ...(value.execution_target
              ? { executionTarget: value.execution_target }
              : {}),
            ...(activityAnnotationFields(value.response_annotations, t) ?? {}),
            // Only a real Job-backed turn (physical tool work) promotes into
            // background execution history; inline context_tx/recall activations
            // stay ordinary dialogue without creating an activity entry or halo.
            ...(t.kind === "dialogue_turn" &&
            t.lifecycle === "open" &&
            (value.job_count ?? 0) > 0
              ? { toolActivity: true as const }
              : {}),
            phase: value.phase,
            ...wait,
            ...(verifiedDeferred ? { deferredSchedule: verifiedDeferred } : {}),
            ...(value.user_input_request
              ? { userInputRequest: value.user_input_request }
              : {}),
            lifecycle: t.lifecycle,
            controlState: t.control_state,
            createdAt: t.created_at,
            parentThreadId: t.supervision?.parent_thread_id,
            ...(t.supervision?.supervisor_kind === "objective" &&
            t.supervision.supervisor_id
              ? { objectiveId: t.supervision.supervisor_id }
              : {}),
            ...(value.outcome
              ? {
                  outcome: {
                    terminalKind: value.outcome.terminal_kind,
                    disposition: value.outcome.disposition,
                    summary: value.outcome.summary,
                    createdAt: value.outcome.created_at,
                  },
                }
              : {}),
            revision: t.revision,
            updatedAt: t.updated_at,
            ...(source && delivery && target && this.state.directedInput
              ? {
                  continuation: target,
                  continuationSource: {
                    inputId: delivery.inputId,
                    projectId: source.projectId,
                    conversationId: source.conversationId,
                    targetActantId: source.targetActantId,
                    artifactId: source.artifactId ?? null,
                    artifactRevision: source.artifactRevision ?? null,
                  },
                }
              : {}),
          });
        }
        const objectives = new Map(
          (history.objectives ?? []).map((value) => [
            value.objective.id,
            value,
          ]),
        );
        for (const value of active.objectives ?? []) {
          const previous = objectives.get(value.objective.id);
          if (
            !previous ||
            value.objective.updated_at >= previous.objective.updated_at
          )
            objectives.set(value.objective.id, value);
        }
        for (const value of objectives.values()) {
          const objective = value.objective;
          if (
            objective.context_id !== contextId ||
            !sessionsById.has(objective.coordinator_session_id)
          )
            continue;
          const route = await resolveObjectiveRoot(value, contextId);
          if (!route) {
            activity.objectivesTruncated = true;
            if (["active", "paused", "blocked"].includes(objective.status)) {
              activity.openWorkComplete = false;
              invalidOpenScopes.add(contextId);
            }
            continue;
          }
          sources.set(route.inputId, route.source);
          const waitKinds = objectiveWaitKinds(value);
          const questionEdges = value.dependencies?.filter(
            (edge) =>
              edge.owner_kind === "objective" &&
              edge.owner_id === objective.id &&
              edge.owner_generation === objective.generation &&
              edge.dependency_kind === "user_input" &&
              edge.required &&
              edge.status === "pending" &&
              value.readiness.dependency_ids?.includes(edge.id) &&
              !edge.metadata?.accepted_answer_event_id,
          );
          const questionEdge =
            questionEdges?.length === 1 ? questionEdges[0] : undefined;
          const savedQuestion =
            questionEdge?.metadata?.source === "request_user_input" &&
            questionEdge.metadata.request_event_id ===
              questionEdge.dependency_id &&
            typeof questionEdge.metadata.thread_id === "string" &&
            typeof questionEdge.metadata.thread_generation === "number";
          const head = value.wait_head;
          const headQuestion =
            head?.owner_kind === "objective" &&
            head.owner_id === objective.id &&
            head.generation === objective.generation &&
            head.revision === objective.revision &&
            value.readiness.state === "waiting"
              ? head.question
              : undefined;
          const pendingUserInput =
            !headQuestion &&
            head?.pending &&
            head.kinds.includes("user_input") &&
            objective.generation
              ? {
                  requestId: `legacy:${objective.id}:${objective.generation}:${objective.revision}`,
                  kind: "legacy" as const,
                }
              : headQuestion
                ? {
                    requestId: headQuestion.request_id,
                    kind: "question" as const,
                    threadId: headQuestion.thread_id,
                    threadGeneration: headQuestion.thread_generation,
                  }
                : questionEdge &&
                    objective.generation &&
                    (savedQuestion ||
                      objective.wait_condition?.kind === "user_input")
                  ? {
                      requestId: savedQuestion
                        ? questionEdge.dependency_id!
                        : (objective.wait_condition?.request_id ??
                          `legacy:${objective.id}:${objective.generation}:${objective.revision}`),
                      kind: savedQuestion
                        ? ("question" as const)
                        : ("legacy" as const),
                      ...(savedQuestion
                        ? {
                            threadId: questionEdge.metadata!
                              .thread_id as string,
                            threadGeneration: questionEdge.metadata!
                              .thread_generation as number,
                          }
                        : {}),
                    }
                  : undefined;
          for (const thread of activity.threads)
            if (
              primaryObjectives.get(thread.id)?.id === objective.id &&
              primaryObjectives.get(thread.id)?.generation ===
                objective.generation &&
              thread.sessionId === objective.coordinator_session_id &&
              thread.contextId === contextId &&
              !thread.waitKinds?.length
            ) {
              thread.waitKinds = waitKinds;
              thread.waitResources = objectiveWaitResources(value);
            }
          activity.objectives!.push({
            id: objective.id,
            contextId,
            projectId: route.source.projectId,
            conversationId: route.source.conversationId,
            inputId: route.inputId,
            rootId: route.rootId,
            sessionId: objective.coordinator_session_id,
            title: objective.stated_objective,
            bodyLoaded: value.body_loaded ?? true,
            sourceEventId: objective.source_event_id,
            status: objective.status,
            revision: objective.revision,
            generation: objective.generation,
            controlAllowed: false,
            statusReason: objective.status_reason,
            readiness: value.readiness.state,
            ...(pendingUserInput ? { pendingUserInput } : {}),
            ...(waitKinds === undefined ? {} : { waitKinds }),
            parentId: objective.parent_objective_id,
            threadIds: activity.threads
              .filter(
                (thread) =>
                  thread.sessionId === objective.coordinator_session_id &&
                  thread.contextId === contextId &&
                  thread.projectId === route.source.projectId &&
                  thread.conversationId === route.source.conversationId &&
                  (thread.objectiveId === objective.id ||
                    (thread.rootId === route.rootId &&
                      thread.inputId === route.inputId)),
              )
              .map((thread) => thread.id),
            updatedAt: objective.updated_at,
          });
        }
        activity.schedulesTruncated ||=
          !active.schedules ||
          active.detail_bounds?.has_more_schedules !== false ||
          active.schedules.length >= (active.detail_bounds?.limit ?? 200);
        const candidates = [...records.values()].filter(
          (record) =>
            ["queued", "paused"].includes(record.status ?? "") ||
            (record.status === "dispatched" && record.interval_seconds != null),
        );
        if (candidates.length > 200) activity.schedulesTruncated = true;
        for (const raw of candidates.slice(0, 200)) {
          const parsed = scheduleRecord.safeParse(raw);
          const thread = ownerThreads.get(raw.thread_id);
          if (!parsed.success || !thread || conflictingIds.has(raw.id)) {
            activity.schedulesTruncated = true;
            continue;
          }
          const record = parsed.data;
          if (isHostManagedSchedule(record, thread)) continue;
          // Each schedule carries its own immutable caller root. Several
          // enqueues to one Thread must not be guessed into one input/project.
          const route = await resolveRoot(
            thread.session_id,
            record.source_turn_id,
            contextId,
          );
          const session = sessionsById.get(thread.session_id);
          if (
            !route ||
            !session ||
            route.source.sharedDefault !== session.sharedDefault ||
            this.contextId(route.source.projectId) !== contextId ||
            this.objectSessionId(
              route.source.projectId,
              route.source.conversationId,
              route.source.sharedDefault,
            ) !== thread.session_id
          ) {
            activity.schedulesTruncated = true;
            continue;
          }
          sources.set(route.inputId, route.source);
          activity.schedules!.push({
            scheduleId: record.id,
            ...(record.created_at ? {createdAt: record.created_at} : {}),
            threadId: thread.id,
            sessionId: thread.session_id,
            contextId,
            rootId: thread.root_turn_id,
            inputId: route.inputId,
            sourceTurnId: record.source_turn_id,
            sourceRootId: route.rootId,
            projectId: route.source.projectId,
            conversationId: route.source.conversationId,
            status: record.status,
            revision: record.revision,
            notBefore: record.not_before,
            intervalSeconds: record.interval_seconds,
            dependencyThreadIds: record.dependency_thread_ids,
            intent: record.intent,
            updatedAt: record.updated_at,
          });
        }
      }
      if (!demand?.append)
        await this.appendDelegatedActivity(
          activity,
          sources,
          initialKeys,
          delegatedHistoryDemand,
        );
      activity.schedulesAvailable = snapshots.every(
        ({ currentSchedulesAvailable }) => currentSchedulesAvailable,
      );
      // Other Context/event reads can await after an earlier scope succeeded.
      // Recheck the exact registered domain once more at publication: removal
      // cannot publish old facts, and a newly registered Context is not read.
      const finalSessions = this.activeSessions();
      const changedContexts = new Set(
        [...initialKeys].flatMap(([contextId, key]) =>
          key !== readScopeKey(contextId, finalSessions) ? [contextId] : [],
        ),
      );
      for (const contextId of changedContexts) {
        const key = initialKeys.get(contextId)!;
        this.activitySnapshotCache.delete(key);
        this.reportActivityReadFailure(
          key,
          "current",
          new DomainError("forbidden", "Activity publication scope changed."),
        );
      }
      for (const scope of activity.readScopes!)
        if (changedContexts.has(scope.contextId)) {
          scope.currentAvailable = false;
          scope.historyAvailable = false;
        }
      for (const contextId of new Set(
        finalSessions.map((session) => this.contextId(session.projectId)),
      ))
        if (!initialKeys.has(contextId))
          activity.readScopes!.push({
            contextId,
            currentAvailable: false,
            historyAvailable: false,
          });
      if (changedContexts.size) {
        activity.threads = activity.threads.filter(
          (thread) =>
            !changedContexts.has(thread.contextId ?? "") &&
            !changedContexts.has(thread.delegation?.parentContextId ?? ""),
        );
        activity.objectives = activity.objectives?.filter(
          (objective) => !changedContexts.has(objective.contextId ?? ""),
        );
        activity.schedules = activity.schedules?.filter(
          (schedule) => !changedContexts.has(schedule.contextId),
        );
        const retainedInputs = new Set([
          ...activity.threads.flatMap((thread) =>
            thread.inputId ? [thread.inputId] : [],
          ),
          ...(activity.objectives ?? []).map((value) => value.inputId),
          ...(activity.schedules ?? []).map((value) => value.inputId),
        ]);
        for (const inputId of sources.keys())
          if (!retainedInputs.has(inputId)) sources.delete(inputId);
      }
      retainUnchangedScopes(activity, finalSessions);
      activity.available =
        changedContexts.size === 0 &&
        activity.readScopes!.every((scope) => scope.currentAvailable);
      activity.openWorkComplete &&= activity.available;
      activity.schedulesAvailable &&= activity.available;
      // An inventory started before a confirmed control cannot replace its
      // newer receipt. The coalesced post-control read closes this exact gap.
      if (controlVersion !== this.activityControlVersion) return;
      for (const {
        contextId,
        currentAvailable,
        currentComplete,
        currentSchedulesAvailable,
      } of snapshots) {
        const valid = !changedContexts.has(contextId) && currentAvailable;
        this.activityPublishedScopes.set(contextId, {
          key: initialKeys.get(contextId)!,
          complete:
            valid && !invalidOpenScopes.has(contextId) && currentComplete,
          schedulesAvailable: valid && currentSchedulesAvailable,
        });
      }
      for (const contextId of this.activityPublishedScopes.keys())
        if (!registeredContextIds.includes(contextId))
          this.activityPublishedScopes.delete(contextId);
      this.state.activity = activity;
      this.activitySources = sources;
      if (changedContexts.size > 0 && this.started && !this.stopped && !demand) {
        const healSessions = finalSessions.filter((session) =>
          changedContexts.has(this.contextId(session.projectId)),
        );
        if (healSessions.length > 0) {
          for (const session of healSessions) {
            this.changedSessions.add(session.id);
            this.activityHintSessions.add(session.id);
          }
          this.pendingExecutionChangePublish = true;
          this.scheduleChangedSessions();
        }
      }
      for (const thread of activity.threads)
        if (
          !thread.delegation &&
          thread.projectId !== null &&
          thread.conversationId !== null &&
          thread.inputId !== null
        )
          this.state.threadBindings[thread.id] = {
            ...thread,
            projectId: thread.projectId,
            conversationId: thread.conversationId,
            inputId: thread.inputId,
          };
    } catch (error) {
      demand?.observed?.({ currentAvailable: false, historyAvailable: false });
      if (controlVersion !== this.activityControlVersion) return;
      this.reportActivityReadFailure(
        createHash("sha256")
          .update([...currentKeys].sort().join(":"))
          .digest("hex"),
        "projection",
        error,
      );
      // Expected read failures retain scoped cached facts above. An unexpected
      // projection failure must not copy a different actor's prior global view.
      const unavailable = {
        ...activity,
        available: false,
        readScopes: contextIds.map((contextId) => ({
          contextId,
          currentAvailable: false,
          historyAvailable: false,
        })),
        schedulesAvailable: false,
        openWorkComplete: false,
      };
      for (const contextId of contextIds)
        this.activityPublishedScopes.delete(contextId);
      for (const scope of previousActivity?.readScopes ?? [])
        if (
          !unavailable.readScopes.some(
            (value) => value.contextId === scope.contextId,
          )
        )
          unavailable.readScopes.push({
            contextId: scope.contextId,
            currentAvailable: false,
            historyAvailable: false,
          });
      retainUnchangedScopes(unavailable);
      this.state.activity = unavailable;
      this.activitySources = sources;
    }
    this.notifyWorkspaceChanges();
  }

  private async appendDelegatedActivity(
    activity: z.infer<typeof activitySchema>,
    sources: Map<string, PlatformInputSource>,
    scopeKeys: ReadonlyMap<string, string>,
    historyDemand: ReadonlySet<string>,
  ) {
    activity.delegationsAvailable = true;
    activity.delegationsTruncated = false;
    const childView = z.object({
      detail_bounds: z.object({ has_more_threads: z.boolean() }).optional(),
      threads: z
        .array(
          z.object({
            phase: z.string(),
            intent: z.string().nullish(),
            execution_model: executionModelSchema.nullish(),
            execution_target: executionTargetSummarySchema.nullish(),
            response_annotations: z.unknown().optional(),
            thread: z.object({
              id: z.string(),
              kind: z.string(),
              session_id: z.string(),
              context_id: z.string(),
              root_turn_id: z.string(),
              initiating_principal_id: z.string().nullable(),
              generation: z.number().optional(),
              executor_kind: z.string().optional(),
              lifecycle: z.string(),
              control_state: z.string(),
              revision: z.number(),
              created_at: z.string(),
              updated_at: z.string(),
              supervision: z
                .object({ parent_thread_id: z.string().nullish() })
                .optional(),
            }),
          }),
        )
        .max(64),
    });
    let remaining = 16;
    // Each query is bounded and related to an already registered Context.
    // Active inventory wins over bounded terminal history; no global scan.
    for (const contextId of new Set(
      this.activeSessions().map((s) => this.contextId(s.projectId)),
    )) {
      try {
        const scopeKey = scopeKeys.get(contextId);
        if (!scopeKey) continue;
        const readRetained = async (
          path: string,
          refresh = historyDemand.has(contextId),
        ) => {
          const key = `${scopeKey}:${path}`;
          if (!refresh && this.delegatedHistoryCache.has(key))
            return this.delegatedHistoryCache.get(key);
          const value = await this.request(path);
          this.delegatedHistoryCache.delete(key);
          this.delegatedHistoryCache.set(key, value);
          while (this.delegatedHistoryCache.size > 64)
            this.delegatedHistoryCache.delete(
              this.delegatedHistoryCache.keys().next().value!,
            );
          return value;
        };
        const records = new Map<string, DelegationRecord>();
        const delegationSchema = z.object({
          delegations: z.array(delegationRecordSchema).max(64),
          has_more: z.boolean(),
        });
        const delegationPages = await Promise.all(
          ([true, false] as const).map(async (terminal) => {
            const path = `/api/admin/delegations?${new URLSearchParams({ context_id: contextId, include_terminal: String(terminal), limit: "64" })}`;
            if (
              terminal &&
              !historyDemand.has(contextId) &&
              !this.delegatedHistoryCache.has(`${scopeKey}:${path}`)
            )
              return { terminal, truncatedOnly: true as const };
            const page = delegationSchema.parse(
              await (terminal ? readRetained : this.request.bind(this))(path),
            );
            return { terminal, truncatedOnly: false as const, page };
          }),
        );
        for (const entry of delegationPages) {
          if (entry.truncatedOnly) {
            activity.delegationsTruncated = true;
            continue;
          }
          activity.delegationsTruncated ||= entry.page.has_more;
          for (const record of entry.page.delegations)
            if (
              record.parent_context_id === contextId &&
              (!entry.terminal ||
                !["queued", "running"].includes(record.status)) &&
              this.state.sessions[record.parent_session_id]?.platform
            )
              records.set(record.id, record);
        }
        if (!records.size) continue;
        const requests = z
          .object({
            context_id: z.literal(contextId),
            events: z.array(eventSchema).max(200),
            scan_exhaustive: z.boolean(),
          })
          .parse(
            await this.request(
              `/api/admin/contexts/${encodeURIComponent(contextId)}/events?topic=chat%2Fdelegate&limit=200`,
            ),
          );
        for (const record of [...records.values()].sort(
          (a, b) =>
            Number(["queued", "running"].includes(b.status)) -
            Number(["queued", "running"].includes(a.status)),
        )) {
          const event = requests.events.find((e) =>
            delegationRequestLink(record, e),
          );
          if (!event) {
            activity.delegationsTruncated = true;
            continue;
          }
          this.delegatedHistoryCache.set(
            `${scopeKey}:request:${record.id}`,
            event.id,
          );
          const link = delegationRequestLink(record, event)!;
          const parent = activity.threads.find(
            (t) =>
              t.id === link.parentThreadId &&
              t.sessionId === record.parent_session_id &&
              t.contextId === record.parent_context_id &&
              t.rootId === link.rootId,
          );
          if (!parent) {
            activity.delegationsTruncated = true;
            continue;
          }
          if (remaining-- <= 0) {
            activity.delegationsTruncated = true;
            continue;
          }
          const proof = await this.delegationSource(link, this.actor(), {
            record,
            event,
          });
          if (
            proof.inputId !== parent.inputId ||
            proof.source.projectId !== parent.projectId ||
            proof.source.conversationId !== parent.conversationId
          )
            continue;
          const { rootId: _rootId, ...reference } = link;
          if (
            ["queued", "running"].includes(record.status) &&
            parent.lifecycle === "open" &&
            !isDetachedDelegationRequest(event)
          )
            parent.waitKinds = [
              ...new Set([...(parent.waitKinds ?? []), "delegation"]),
            ];
          if (isSealedCognitiveDelegation(record)) {
            const { lifecycle, phase } = sealedDelegationStatus(record.status);
            const executionModel = sealedDelegationExecutionModel(
              record,
              event,
            );
            const sealedSummary = record.sealed_summary
              ? toCoreSealedForkSummary(record.sealed_summary)
              : undefined;
            sources.set(proof.inputId, proof.source);
            activity.threads.push({
              id: sealedDelegationThreadId(record.id),
              kind: "execution",
              sessionId: record.child_session_id,
              contextId: record.child_context_id,
              rootId: event.id,
              inputId: proof.inputId,
              projectId: proof.source.projectId,
              conversationId: proof.source.conversationId,
              initiatingPrincipalId: record.initiating_principal_id,
              title: record.task,
              ...(executionModel ? { executionModel } : {}),
              ...(sealedSummary ? { sealedSummary } : {}),
              phase,
              lifecycle,
              controlState: "active",
              parentThreadId: null,
              delegation: reference,
              revision: 1,
              createdAt: record.created_at,
              updatedAt: record.updated_at,
            });
            continue;
          }
          const views = await Promise.all(
            [true, false].map(async (terminal) =>
              childView.parse(
                await (terminal ? readRetained : this.request.bind(this))(
                  `/api/admin/contexts/${encodeURIComponent(record.child_context_id)}/scheduler?include_terminal=${terminal}&limit=64&include_job_details=false`,
                ),
              ),
            ),
          );
          activity.delegationsTruncated ||= views.some(
            (v) => v.detail_bounds?.has_more_threads ?? v.threads.length >= 64,
          );
          const children = new Map(
            views
              .flatMap((v, index) =>
                index === 0
                  ? v.threads.filter((t) => t.thread.lifecycle !== "open")
                  : v.threads,
              )
              .map((v) => [v.thread.id, v]),
          );
          for (const value of children.values()) {
            const t = value.thread;
            if (
              t.session_id !== record.child_session_id ||
              t.context_id !== record.child_context_id ||
              t.initiating_principal_id !== record.initiating_principal_id ||
              t.kind !== "execution"
            )
              continue;
            sources.set(proof.inputId, proof.source);
            activity.threads.push({
              id: t.id,
              kind: t.kind,
              sessionId: t.session_id,
              contextId: t.context_id,
              rootId: t.root_turn_id,
              inputId: proof.inputId,
              projectId: proof.source.projectId,
              conversationId: proof.source.conversationId,
              initiatingPrincipalId: t.initiating_principal_id,
              title:
                t.executor_kind === "plan_infer"
                  ? ""
                  : activityIntentTitle(value.intent) || record.task,
              ...(value.execution_model
                ? { executionModel: value.execution_model }
                : {}),
              ...(value.execution_target
                ? { executionTarget: value.execution_target }
                : {}),
              ...(activityAnnotationFields(value.response_annotations, t) ??
                {}),
              phase: value.phase,
              lifecycle: t.lifecycle,
              controlState: t.control_state,
              parentThreadId: t.supervision?.parent_thread_id,
              delegation: reference,
              revision: t.revision,
              createdAt: t.created_at,
              updatedAt: t.updated_at,
            });
          }
        }
      } catch {
        activity.delegationsAvailable = false;
        activity.delegationsTruncated = true;
      }
    }
    // Registered Platform inventory and cross-Context delegation reads have
    // distinct bounds. Never silently redefine openWorkComplete's existing
    // domain; clients use the explicit delegation availability/bounds above.
  }
  private attentionEndpointKey() {
    return JSON.stringify([this.config.url, this.config.namespace]);
  }
  beginApprovalRead(approvalId: string): {
    seq: number;
    endpointKey: string;
    isResolvedEvicted: () => boolean;
    isInvalidated: () => boolean;
    finish: () => void;
  } {
    const seq = ++this.attentionApprovalReadSeq;
    const endpointKey = this.attentionEndpointKey();
    const token = {
      seq,
      endpointKey,
      resolvedEvicted: false,
      invalidated: false,
    };
    let inFlight = this.attentionApprovalReadsInFlight.get(approvalId);
    if (!inFlight) {
      inFlight = new Set();
      this.attentionApprovalReadsInFlight.set(approvalId, inFlight);
    }
    inFlight.add(token);
    let finished = false;
    return {
      seq,
      endpointKey,
      isResolvedEvicted: () => token.resolvedEvicted,
      isInvalidated: () => token.invalidated,
      finish: () => {
        if (finished) return;
        finished = true;
        const set = this.attentionApprovalReadsInFlight.get(approvalId);
        if (set) {
          set.delete(token);
          if (set.size === 0) {
            this.attentionApprovalReadsInFlight.delete(approvalId);
          }
        }
        if (
          this.attentionReconciliations.size > 500 &&
          !this.attentionApprovalReadsInFlight.has(approvalId)
        ) {
          const rec = this.attentionReconciliations.get(approvalId);
          if (rec && !this.isReconciliationPinned(approvalId, rec)) {
            this.attentionReconciliations.delete(approvalId);
          }
        }
        if (this.attentionReconciliations.size <= 500) {
          this.attentionSoftPruneDeferred = false;
        }
      },
    };
  }
  removeFromCachedAttention(approvalId: string) {
    if (
      this.attention.approvals.some(
        (entry) => entry.approval.request.approval_id === approvalId,
      )
    ) {
      this.attention = {
        ...this.attention,
        approvals: this.attention.approvals.filter(
          (entry) => entry.approval.request.approval_id !== approvalId,
        ),
      };
    }
  }
  private isReconciliationPinned(
    approvalId: string,
    rec: { endpointKey: string; version: number },
  ): boolean {
    if ((this.attentionApprovalReadsInFlight.get(approvalId)?.size ?? 0) > 0)
      return true;
    for (const active of this.activeAttentionRefreshes.values()) {
      if (
        active.endpointKey === rec.endpointKey &&
        rec.version > active.startedVersion
      )
        return true;
    }
    return false;
  }
  private hasOtherActiveRefreshNeeding(
    currentToken: symbol,
    rec: { endpointKey: string; version: number },
  ): boolean {
    for (const [token, active] of this.activeAttentionRefreshes.entries()) {
      if (
        token !== currentToken &&
        active.endpointKey === rec.endpointKey &&
        rec.version > active.startedVersion
      )
        return true;
    }
    return false;
  }
  private pruneAttentionReconciliations() {
    if (this.attentionReconciliations.size <= 500) {
      this.attentionSoftPruneDeferred = false;
      return;
    }
    if (!this.attentionSoftPruneDeferred) {
      for (const [id, rec] of this.attentionReconciliations.entries()) {
        if (this.attentionReconciliations.size <= 500) break;
        if (!this.isReconciliationPinned(id, rec)) {
          this.attentionReconciliations.delete(id);
        }
      }
      if (this.attentionReconciliations.size <= 500) {
        this.attentionSoftPruneDeferred = false;
        return;
      }
      this.attentionSoftPruneDeferred = true;
    }
    const hardCap = 10_000;
    if (this.attentionReconciliations.size <= hardCap) return;
    const hardTarget = 9_500;
    const pendingUnwatched: Array<[string, { endpointKey: string; version: number; startedSeq: number; approval: ExecutionSnapshot["approvals"][number] | null }]> = [];
    const resolvedUnwatched: typeof pendingUnwatched = [];
    const pendingWatched: typeof pendingUnwatched = [];
    const resolvedWatched: typeof pendingUnwatched = [];
    for (const entry of this.attentionReconciliations.entries()) {
      const [id, rec] = entry;
      const hasInFlightReads =
        (this.attentionApprovalReadsInFlight.get(id)?.size ?? 0) > 0;
      if (rec.approval !== null) {
        if (!hasInFlightReads) pendingUnwatched.push(entry);
        else pendingWatched.push(entry);
      } else {
        if (!hasInFlightReads) resolvedUnwatched.push(entry);
        else resolvedWatched.push(entry);
      }
    }
    for (const bucket of [
      pendingUnwatched,
      resolvedUnwatched,
      pendingWatched,
      resolvedWatched,
    ]) {
      for (const [id, rec] of bucket) {
        if (this.attentionReconciliations.size <= hardTarget) break;
        this.attentionReconciliations.delete(id);
        const inFlightReads = this.attentionApprovalReadsInFlight.get(id);
        if (inFlightReads) {
          for (const activeRead of inFlightReads) {
            if (activeRead.endpointKey !== rec.endpointKey) continue;
            if (rec.approval === null) {
              activeRead.resolvedEvicted = true;
            } else if (activeRead.seq < rec.startedSeq) {
              activeRead.invalidated = true;
            }
          }
        }
        for (const active of this.activeAttentionRefreshes.values()) {
          if (
            active.endpointKey === rec.endpointKey &&
            rec.version > active.startedVersion
          ) {
            this.attentionReconciliationEvictedVersion = Math.max(
              this.attentionReconciliationEvictedVersion,
              rec.version,
            );
            break;
          }
        }
      }
      if (this.attentionReconciliations.size <= hardTarget) break;
    }
  }
  reconcileCachedApproval(
    approvalId: string,
    approval: ExecutionSnapshot["approvals"][number] | null,
    startedSeq?: number,
    endpointKey = this.attentionEndpointKey(),
  ): ExecutionSnapshot["approvals"][number] | null {
    const seq = startedSeq ?? ++this.attentionApprovalReadSeq;
    const existing = this.attentionReconciliations.get(approvalId);
    const sameEndpoint = existing && existing.endpointKey === endpointKey;
    if (approval !== null && sameEndpoint && existing.approval === null) {
      if (
        this.attention.approvals.some(
          (entry) => entry.approval.request.approval_id === approvalId,
        )
      ) {
        this.attention = {
          ...this.attention,
          approvals: this.attention.approvals.filter(
            (entry) => entry.approval.request.approval_id !== approvalId,
          ),
        };
      }
      return null;
    }
    if (
      approval !== null &&
      sameEndpoint &&
      existing.approval !== null &&
      seq < existing.startedSeq
    ) {
      return existing.approval;
    }
    const listObserved = this.attentionListObservedSeq.get(approvalId);
    if (
      approval !== null &&
      listObserved &&
      listObserved.endpointKey === endpointKey &&
      seq < listObserved.startedSeq
    ) {
      const currentEntry = this.attention.approvals.find(
        (entry) => entry.approval.request.approval_id === approvalId,
      );
      if (currentEntry) return currentEntry.approval;
      if (endpointKey === this.attentionEndpointKey() && this.attention.available)
        return approval;
    }
    const nextStartedSeq = sameEndpoint ? Math.max(seq, existing.startedSeq) : seq;
    const version = ++this.attentionReconcileVersion;
    this.attentionReconciliations.delete(approvalId);
    this.attentionReconciliations.set(approvalId, {
      endpointKey,
      version,
      startedSeq: nextStartedSeq,
      approval,
    });
    this.pruneAttentionReconciliations();
    const index = this.attention.approvals.findIndex(
      (entry) => entry.approval.request.approval_id === approvalId,
    );
    if (index === -1) return approval;
    const approvals =
      approval === null
        ? this.attention.approvals.filter(
            (entry) => entry.approval.request.approval_id !== approvalId,
          )
        : this.attention.approvals.map((entry) =>
            entry.approval.request.approval_id === approvalId
              ? { ...entry, approval }
              : entry,
          );
    this.attention = { ...this.attention, approvals };
    return approval;
  }
  async loadMorePlatformApprovals() {
    await this.as(
      this.usesTrustedGateway
        ? { principalId: "morphz-service", actantId: "morphz-agent" }
        : localAccess,
      () => this.refreshAttention(true),
    );
  }
  private refreshAttention(loadMore = false): Promise<void> {
    if (loadMore) this.attentionPageRequested = true;
    else this.attentionHeadRequested = true;
    if (!this.attentionRefresh) {
      this.attentionRefresh = Promise.resolve()
        .then(async () => {
          do {
            if (this.attentionHeadRequested) {
              this.attentionHeadRequested = false;
              await this.refreshAttentionNow(false);
            }
            if (this.attentionPageRequested) {
              this.attentionPageRequested = false;
              await this.refreshAttentionNow(true);
            }
          } while (this.attentionHeadRequested || this.attentionPageRequested);
        })
        .finally(() => {
          this.attentionRefresh = null;
        });
    }
    return this.attentionRefresh;
  }
  private async refreshAttentionNow(loadMore: boolean) {
    const refreshToken = Symbol("attention-refresh");
    try {
      const readKey = () =>
        JSON.stringify([
          this.config.url,
          this.config.namespace,
          this.actor(),
          this.activeSessions().map((session) => [
            session.id,
            session.projectId,
            session.conversationId,
            session.sharedDefault,
          ]),
        ]);
      const initialKey = readKey();
      const startedReconcileVersion = this.attentionReconcileVersion;
      const listReadSeq = ++this.attentionApprovalReadSeq;
      const initialEndpointKey = this.attentionEndpointKey();
      this.activeAttentionRefreshes.set(refreshToken, {
        startedVersion: startedReconcileVersion,
        endpointKey: initialEndpointKey,
      });
      if (
        loadMore &&
        (!this.attentionNextCursor || this.attentionPageScope !== initialKey)
      )
        return;
      const query = new URLSearchParams({ human_only: "true" });
      if (loadMore) {
        query.set("limit", "50");
        query.set("cursor", this.attentionNextCursor!);
      }
      const data = z
        .object({
          approvals: humanApprovalRows(200),
          has_more: z.boolean().optional().default(false),
          next_cursor: z
            .string()
            .min(1)
            .max(2048)
            .nullable()
            .optional()
            .default(null),
        })
        .parse(await this.request(`/api/admin/approvals?${query}`));
      if (data.has_more && !data.next_cursor)
        throw new DomainError("invalid", "审批续页凭据缺失。");
      const sessions = this.activeSessions();
      const sessionsById = new Map(
        sessions.map((session) => [session.id, session]),
      );
      const deliveries = this.activeDeliveries();
      const approvals: ExecutionAttention["approvals"] = [];
      let complete = true;
      for (const approval of data.approvals) {
        const request = approval.request;
        const session = sessionsById.get(request.session_id);
        if (
          !session ||
          request.context_id !== this.contextId(session.projectId)
        )
          continue;
        let thread = request.thread_id
          ? this.state.threadBindings[request.thread_id]
          : undefined;
        if (
          thread &&
          (thread.sessionId !== session.id ||
            (thread.contextId && thread.contextId !== request.context_id) ||
            (request.root_turn_id && thread.rootId !== request.root_turn_id))
        ) {
          complete = false;
          continue;
        }
        const root = request.root_turn_id ?? thread?.rootId;
        let delivery = root
          ? deliveries.find(
              (d) =>
                d.sessionId === session.id &&
                (d.rootId === root ||
                  (!!thread &&
                    d.inputId === thread.inputId &&
                    d.platformSource!.projectId === thread.projectId &&
                    d.platformSource!.conversationId ===
                      thread.conversationId)),
            )
          : undefined;
        if (!delivery && request.thread_id) {
          // The current-work inventory is bounded. A pending approval is an
          // exact locator into the same Runtime-owned source proof used by the
          // inspector, never a reason to enumerate history or infer a parent
          // from a synthetic root name.
          const records = await readExecutionRecords(
            (path) => this.request(path),
            {
              sessionId: session.id,
              contextId: request.context_id,
              threadId: request.thread_id,
              metadataOnly: true,
            },
          );
          const selected = records.threads[0]!;
          if (readKey() !== initialKey)
            throw new DomainError("forbidden", "审批读取范围已变化。");
          if (root && selected.root_turn_id !== root) {
            complete = false;
            continue;
          }
          delivery = deliveries.find(
            (d) =>
              d.sessionId === session.id &&
              !!records.source_root_id &&
              d.rootId === records.source_root_id,
          );
          if (delivery) {
            const source = delivery.platformSource!;
            thread = {
              ...executionRecordThread(selected),
              inputId: delivery.inputId,
              projectId: source.projectId,
              conversationId: source.conversationId,
            };
            this.state.threadBindings[thread.id] = thread;
          }
        }
        const source = delivery?.platformSource;
        // A Session can span projects. Never infer ownership from the selected
        // page or transport session when the original input proof is missing.
        if (!source) {
          complete = false;
          continue;
        }
        approvals.push({
          scope: {
            projectId: source.projectId,
            conversationId: source.conversationId,
            artifactId: source.artifactId ?? null,
            inputId: delivery!.inputId,
            ...(thread ? { threadId: thread.id } : {}),
          },
          approval: { ...approval, fingerprint: approvalFingerprint(approval) },
        });
      }
      if (readKey() !== initialKey)
        throw new DomainError("forbidden", "审批读取范围已变化。");
      if (this.attentionReconciliationEvictedVersion > startedReconcileVersion) {
        this.attention = { ...this.attention, available: false };
        this.attentionHeadRequested = true;
        return;
      }
      const retained = loadMore ? this.attention.approvals : [];
      const merged = new Map(
        retained.map((entry) => [entry.approval.request.approval_id, entry]),
      );
      if (!loadMore) this.attentionListObservedSeq.clear();
      for (const entry of approvals) {
        const approvalId = entry.approval.request.approval_id;
        merged.set(approvalId, entry);
        this.attentionListObservedSeq.set(approvalId, {
          endpointKey: initialEndpointKey,
          startedSeq: listReadSeq,
        });
      }
      for (const [approvalId, rec] of this.attentionReconciliations) {
        if (
          rec.endpointKey !== initialEndpointKey ||
          rec.version <= startedReconcileVersion
        )
          continue;
        const existing = merged.get(approvalId);
        if (!existing) continue;
        if (rec.approval === null) {
          merged.delete(approvalId);
          this.attentionListObservedSeq.delete(approvalId);
        } else {
          merged.set(approvalId, { ...existing, approval: rec.approval });
          this.attentionListObservedSeq.set(approvalId, {
            endpointKey: initialEndpointKey,
            startedSeq: Math.max(listReadSeq, rec.startedSeq),
          });
        }
      }
      this.attention = {
        available: complete,
        approvals: [...merged.values()],
        hasMore: data.has_more,
      };
      this.attentionNextCursor = data.next_cursor;
      this.attentionPageScope = initialKey;
      for (const [approvalId, rec] of this.attentionReconciliations) {
        if (
          (this.attentionApprovalReadsInFlight.get(approvalId)?.size ?? 0) >
            0 ||
          this.hasOtherActiveRefreshNeeding(refreshToken, rec)
        ) {
          continue;
        }
        if (
          rec.endpointKey !== initialEndpointKey ||
          rec.version <= startedReconcileVersion
        )
          this.attentionReconciliations.delete(approvalId);
      }
    } catch {
      this.attention = { ...this.attention, available: false };
    } finally {
      this.activeAttentionRefreshes.delete(refreshToken);
      this.attentionSoftPruneDeferred = false;
      this.pruneAttentionReconciliations();
    }
  }
  private routeKey(
    projectId: string,
    conversationId: string,
    sharedDefault: boolean,
  ): string {
    if (sharedDefault) projectId = conversationId;
    return JSON.stringify(
      sharedDefault
        ? ["shared-default", conversationId]
        : conversationId === projectId
          ? [projectId, null]
          : [projectId, null, conversationId],
    );
  }
  private objectSessionId(
    projectId: string,
    conversationId: string,
    sharedDefault: boolean,
  ) {
    const rKey = this.routeKey(projectId, conversationId, sharedDefault);
    const overridden = this.state.rewoundRoutes?.[rKey]?.sessionId;
    if (overridden) return overridden;
    if (sharedDefault) projectId = conversationId;
    const key = createHash("sha256")
      .update(
        JSON.stringify(
          sharedDefault
            ? ["shared-default", conversationId]
            : conversationId === projectId
              ? [projectId, null]
              : [projectId, null, conversationId],
        ),
      )
      .digest("hex")
      .slice(0, 24);
    return `mw-${this.config.namespace.slice(0, 8)}-${key}`;
  }
  resolveSessionRoute(
    projectId: string,
    conversationId: string,
    sharedDefault: boolean,
  ): { sessionId: string; contextId: string } {
    const rKey = this.routeKey(projectId, conversationId, sharedDefault);
    const overridden = this.state.rewoundRoutes?.[rKey];
    if (overridden) {
      return { sessionId: overridden.sessionId, contextId: overridden.contextId };
    }
    const sessionId = this.objectSessionId(projectId, conversationId, sharedDefault);
    const effectiveProject = sharedDefault ? conversationId : projectId;
    return {
      sessionId,
      contextId: this.sessionContextId(sessionId, effectiveProject),
    };
  }
  adoptRewoundSession(params: {
    projectId: string;
    conversationId: string;
    sharedDefault: boolean;
    sessionId: string;
    contextId: string;
  }) {
    const rKey = this.routeKey(params.projectId, params.conversationId, params.sharedDefault);
    const canonicalProjectId = params.sharedDefault ? params.conversationId : params.projectId;
    this.state.rewoundRoutes ??= {};
    this.state.rewoundRoutes[rKey] = {
      sessionId: params.sessionId,
      contextId: params.contextId,
    };
    this.state.sessions[params.sessionId] ??= {
      id: params.sessionId,
      projectId: canonicalProjectId,
      conversationId: params.conversationId,
      artifactId: null,
      scope: "workspace",
      sharedDefault: params.sharedDefault,
      platform: true,
      contextId: params.contextId,
      cursor: 0,
      events: [],
      runtimePrincipalId: null,
      turnControl: false,
      schedules: false,
      hasWork: false,
    };
    this.state.sessions[params.sessionId]!.contextId = params.contextId;
    this.state.sessions[params.sessionId]!.platform = true;
    this.save();
    this.syncExecutionObserverSessions();
    this.publishWorkspaceChange();
  }
  restoreRewoundRoute(params: {
    projectId: string;
    conversationId: string;
    sharedDefault: boolean;
    previousSessionId: string;
    previousContextId: string;
  }) {
    const rKey = this.routeKey(params.projectId, params.conversationId, params.sharedDefault);
    this.state.rewoundRoutes ??= {};
    const defaultId = (() => {
      const p = params.sharedDefault ? params.conversationId : params.projectId;
      const hash = createHash("sha256")
        .update(
          JSON.stringify(
            params.sharedDefault
              ? ["shared-default", params.conversationId]
              : params.conversationId === p
                ? [p, null]
                : [p, null, params.conversationId],
          ),
        )
        .digest("hex")
        .slice(0, 24);
      return `mw-${this.config.namespace.slice(0, 8)}-${hash}`;
    })();
    if (params.previousSessionId === defaultId) {
      delete this.state.rewoundRoutes[rKey];
    } else {
      this.state.rewoundRoutes[rKey] = {
        sessionId: params.previousSessionId,
        contextId: params.previousContextId,
      };
    }
    this.save();
    this.syncExecutionObserverSessions();
    this.publishWorkspaceChange();
  }
  async listSessionCognitiveVersions(
    sessionId: string,
    access: AccessContext,
    options: { beforeCreated?: string; beforeEventId?: string; limit?: number } = {},
  ): Promise<{
    items: Array<{
      event_id: string;
      client_message_id: string;
      created_at: string;
      mind_revision: number;
      live_count: number;
      available: boolean;
      unavailable_reason?: string | null;
    }>;
    next_before_created?: string | null;
    next_before_event_id?: string | null;
    window_days: number;
    window_points: number;
  }> {
    const qs = new URLSearchParams();
    qs.set("limit", String(Math.max(1, Math.min(64, options.limit ?? 50))));
    if (options.beforeCreated) qs.set("before_created", options.beforeCreated);
    if (options.beforeEventId) qs.set("before_event_id", options.beforeEventId);
    const raw = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/cognitive-versions?${qs.toString()}`,
      "GET",
      undefined,
      access,
      undefined,
      "json",
      true,
    );
    return z
      .object({
        items: z.array(
          z.object({
            event_id: z.string(),
            client_message_id: z.string(),
            created_at: z.string(),
            mind_revision: z.number(),
            live_count: z.number(),
            available: z.boolean(),
            unavailable_reason: z.string().nullable().optional(),
          }),
        ),
        next_before_created: z.string().nullable().optional(),
        next_before_event_id: z.string().nullable().optional(),
        window_days: z.number().default(30),
        window_points: z.number().default(256),
      })
      .parse(raw);
  }
  async inspectSessionCognitiveVersion(
    sessionId: string,
    access: AccessContext,
    clientMessageId: string,
    eventId: string,
  ) {
    const qs = new URLSearchParams({ client_message_id: clientMessageId });
    const raw = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/cognitive-versions/${encodeURIComponent(eventId)}?${qs.toString()}`,
      "GET",
      undefined,
      access,
      undefined,
      "json",
      true,
    );
    return z
      .object({
        event_id: z.string(),
        client_message_id: z.string(),
        created_at: z.string(),
        mind_revision: z.number(),
        live_count: z.number(),
        available: z.boolean(),
        unavailable_reason: z.string().nullable().optional(),
      })
      .parse(raw);
  }
  async rewindSessionCognitiveVersion(
    sessionId: string,
    access: AccessContext,
    body: {
      clientMessageId: string;
      eventId: string;
      commandId: string;
      title?: string;
      summarizeExternalMaterial?: boolean;
    },
  ): Promise<{
    session_id: string;
    context_id: string;
    input_event_id: string;
    version_digest: string;
    projected_hash: string;
    observations: number;
    duplicate: boolean;
  }> {
    const raw = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/cognitive-rewind`,
      "POST",
      {
        client_message_id: body.clientMessageId,
        event_id: body.eventId,
        command_id: body.commandId,
        ...(body.title ? { title: body.title } : {}),
        summarize_external_material: body.summarizeExternalMaterial ?? true,
      },
      access,
    );
    return z
      .object({
        session_id: z.string(),
        context_id: z.string(),
        input_event_id: z.string(),
        version_digest: z.string(),
        projected_hash: z.string(),
        observations: z.number().int().nonnegative(),
        duplicate: z.boolean(),
      })
      .parse(raw);
  }
  detectConcurrentWorkspaceWriters(
    grantRoot: string,
    target: {
      checkpointId: string;
      projectId: string;
      conversationId: string;
      inputId: string;
      createdAt: string;
    },
  ): CodeConflictingThread[] {
    const conflicts: CodeConflictingThread[] = [];
    const seen = new Set<string>();
    const addConflict = (entry: CodeConflictingThread) => {
      if (seen.has(entry.inputId)) return;
      seen.add(entry.inputId);
      conflicts.push(entry);
    };

    for (const delivery of this.activeDeliveries()) {
      if (!["queued", "sending", "running"].includes(delivery.state)) continue;
      if (delivery.inputId === target.inputId) continue;
      const dirs = delivery.platformSource?.directories ?? [];
      if (dirs.some((d) => d.path === grantRoot)) {
        addConflict({
          inputId: delivery.inputId,
          threadId:
            this.state.activity?.threads.find((t) => t.inputId === delivery.inputId)
              ?.id ?? null,
          title:
            (delivery.platformSource?.body ?? "运行中对话").slice(0, 80) ||
            "运行中对话",
          status: "running",
        });
      }
    }

    for (const thread of this.state.activity?.threads ?? []) {
      if (
        thread.lifecycle === "open" &&
        thread.projectId === target.projectId &&
        (thread.conversationId ?? thread.projectId) === target.conversationId &&
        thread.inputId &&
        thread.inputId !== target.inputId
      ) {
        addConflict({
          inputId: thread.inputId,
          threadId: thread.id,
          title: thread.title || "并发执行线程",
          status: "running",
        });
      }
    }

    if (this.codeCheckpoints) {
      const later = this.codeCheckpoints.listLaterChangesOnGrantRoot({
        grantRoot,
        afterCreatedAt: target.createdAt,
        targetCheckpointId: target.checkpointId,
        excludingInputId: target.inputId,
      });
      for (const row of later) {
        const matchedThread = this.state.activity?.threads.find(
          (t) => t.inputId === row.inputId,
        );
        const delivery = this.findDeliveryByInputId(row.inputId);
        addConflict({
          inputId: row.inputId,
          threadId: matchedThread?.id ?? null,
          title:
            matchedThread?.title ??
            delivery?.platformSource?.body?.slice(0, 80) ??
            "后续写入轮次",
          status: "completed",
        });
      }
    }

    return conflicts.slice(0, 16);
  }
  notifyCodeWorkspaceChange() {
    this.publishWorkspaceChange(true);
  }
  hasActiveThreadsOnRoot(grantRoot: string): boolean {
    for (const delivery of this.activeDeliveries()) {
      if (!["queued", "sending", "running"].includes(delivery.state)) continue;
      if (delivery.platformSource?.directories?.some((d) => d.path === grantRoot)) {
        return true;
      }
    }
    return false;
  }
  private async capturePreTurnSnapshots(delivery: StoredDelivery): Promise<void> {
    if (
      !this.codeCheckpoints ||
      !this.workspaceCodeService ||
      !delivery.platformSource ||
      isDirectedContinuation(delivery.platformSource.continuation) ||
      !delivery.platformSource.directories?.length
    ) {
      return;
    }
    try {
      const seen = new Set<string>();
      const captured: Array<{
        checkpointId: string;
        grantId: string;
        grantRoot: string;
        isGitRepo: boolean;
        preRef: string | null;
        preTreeOid: string | null;
        createdAt: string;
      }> = [];
      const now = new Date().toISOString();
      for (const dir of delivery.platformSource.directories) {
        if (seen.has(dir.grantId)) continue;
        seen.add(dir.grantId);
        const refName = `${SHADOW_REF_PREFIX}${delivery.inputId}/${dir.grantId}/pre`;
        const snap = await this.workspaceCodeService
          .captureShadowSnapshot(dir.path, refName)
          .catch(() => null);
        if (!snap) continue;
        captured.push({
          checkpointId: `cp-${delivery.inputId}-${dir.grantId.slice(0, 8)}`,
          grantId: dir.grantId,
          grantRoot: dir.path,
          isGitRepo: snap.isGitRepo,
          preRef: snap.ref,
          preTreeOid: snap.treeOid,
          createdAt: now,
        });
      }
      if (captured.length > 0) {
        this.pendingPreSnapshots.set(delivery.inputId, captured);
      }
    } catch {
      // Checkpoint capture never blocks user input admission.
    }
  }
  private commitPreTurnSnapshots(delivery: StoredDelivery, rootId: string): void {
    if (!this.codeCheckpoints || !delivery.platformSource) return;
    const captured = this.pendingPreSnapshots.get(delivery.inputId);
    if (!captured) return;
    this.pendingPreSnapshots.delete(delivery.inputId);
    const contextId = this.sessionContextId(
      delivery.sessionId,
      delivery.platformSource.sharedDefault
        ? delivery.platformSource.conversationId
        : delivery.platformSource.projectId,
    );
    try {
      for (const entry of captured) {
        this.codeCheckpoints.recordPreTurn({
          checkpointId: entry.checkpointId,
          projectId: delivery.platformSource.projectId,
          conversationId: delivery.platformSource.conversationId,
          sessionId: delivery.sessionId,
          contextId,
          inputId: delivery.inputId,
          rootId,
          grantId: entry.grantId,
          grantRoot: entry.grantRoot,
          isGitRepo: entry.isGitRepo,
          preRef: entry.preRef,
          preTreeOid: entry.preTreeOid,
          createdAt: entry.createdAt,
        });
      }
    } catch {
      // Non-fatal checkpoint storage error
    }
  }
  private capturePostTurnCheckpointsForDelivery(delivery: StoredDelivery): void {
    if (!this.codeCheckpoints || !this.workspaceCodeService) return;
    const store = this.codeCheckpoints;
    const svc = this.workspaceCodeService;
    const rows = store.listByInput(delivery.inputId);
    if (!rows.length) return;
    void (async () => {
      let updated = false;
      for (const row of rows) {
        if (!row.isGitRepo || !row.preRef || row.postTreeOid) continue;
        try {
          const postRefName = `${SHADOW_REF_PREFIX}${row.inputId}/${row.grantId}/post`;
          const snap = await svc.captureShadowSnapshot(row.grantRoot, postRefName);
          if (!snap.isGitRepo) continue;
          const stats =
            row.preTreeOid && snap.treeOid === row.preTreeOid
              ? { filesChanged: 0, addedLines: 0, removedLines: 0 }
              : await svc.diffSnapshotStats(row.grantRoot, row.preRef, snap.ref);
          store.recordPostTurn({
            inputId: row.inputId,
            grantId: row.grantId,
            postRef: snap.ref,
            postTreeOid: snap.treeOid,
            filesChanged: stats.filesChanged,
            addedLines: stats.addedLines,
            removedLines: stats.removedLines,
            updatedAt: new Date().toISOString(),
          });
          await svc.pruneShadowRefs(row.grantRoot).catch(() => {});
          updated = true;
        } catch {
          // Preserve pre-turn snapshot even if post-turn capture fails
        }
      }
      if (updated) {
        this.publishWorkspaceChange();
      }
    })();
  }
  private objectSession(
    projectId: string,
    _artifactId: string | null,
    conversationId = projectId,
    sharedDefault = false,
  ) {
    // The conversation owns the transport; each delivery retains its work project.
    const sessionId = this.objectSessionId(
      projectId,
      conversationId,
      sharedDefault,
    );
    if (sharedDefault) projectId = conversationId;
    // Reuse the original project-level route when possible. Object routes remain
    // in the ledger and are still polled; no in-flight delivery is rewritten.
    this.state.sessions[sessionId] ??= {
      id: sessionId,
      projectId,
      conversationId,
      artifactId: null,
      scope: "workspace",
      sharedDefault,
      platform: false,
      cursor: 0,
      events: [],
      runtimePrincipalId: null,
      turnControl: false,
      schedules: false,
      hasWork: false,
    };
    this.state.sessions[sessionId]!.scope = "workspace";
    if (sharedDefault) this.state.sessions[sessionId]!.sharedDefault = true;
    return sessionId;
  }
  private platformTaskSessionId(projectId: string) {
    const key = createHash("sha256")
      .update(JSON.stringify(["platform-task-run", projectId]))
      .digest("hex")
      .slice(0, 24);
    return `mw-${this.config.namespace.slice(0, 8)}-${key}`;
  }
  private adoptObservedPlatformSession(info: {
    id: string;
    projectId: string;
    conversationId: string;
    sharedDefault: boolean;
    cursor?: number;
  }): boolean {
    const existing = this.state.sessions[info.id];
    if (existing?.platform) {
      if (
        info.cursor &&
        info.cursor > existing.cursor &&
        existing.cursor === 0 &&
        !this.state.deliveries.some((d) => d.sessionId === info.id && d.rootId)
      ) {
        existing.cursor = info.cursor;
        return true;
      }
      return false;
    }
    const canonicalProjectId = info.sharedDefault
      ? info.conversationId
      : info.projectId;
    this.state.sessions[info.id] = existing
      ? {
          ...existing,
          projectId: canonicalProjectId,
          conversationId: info.conversationId,
          scope: "workspace",
          sharedDefault: info.sharedDefault || existing.sharedDefault,
          platform: true,
          hasWork: existing.hasWork,
        }
      : {
          id: info.id,
          projectId: canonicalProjectId,
          conversationId: info.conversationId,
          artifactId: null,
          scope: "workspace",
          sharedDefault: info.sharedDefault,
          platform: true,
          cursor: info.cursor ?? 0,
          events: [],
          runtimePrincipalId: null,
          turnControl: false,
          schedules: false,
          hasWork: false,
        };
    return true;
  }
  private async hydratePlatformSessions(
    access: AccessContext,
    projectIds?: readonly string[],
  ): Promise<{ hydrated: string[]; completed: boolean }> {
    const loadCandidates = this.platformSessionCandidates;
    if (!loadCandidates) return { hydrated: [], completed: false };
    let candidates: Array<{
      projectId: string;
      conversationId: string;
      sharedDefault: boolean;
      contextMode?: "shared" | "isolated";
    }>;
    try {
      candidates = await loadCandidates(access, projectIds);
    } catch {
      return { hydrated: [], completed: false };
    }
    const probeById = new Map<
      string,
      {
        id: string;
        projectId: string;
        conversationId: string;
        sharedDefault: boolean;
        contextId: string;
      }
    >();
    const projectScope = new Set<string>(projectIds ?? []);
    for (const c of candidates) {
      if (c.contextMode) this.setProjectContextMode(c.projectId, c.contextMode);
      projectScope.add(c.projectId);
      const id = this.objectSessionId(
        c.projectId,
        c.conversationId,
        c.sharedDefault,
      );
      if (this.state.sessions[id]?.platform) continue;
      probeById.set(id, {
        id,
        projectId: c.projectId,
        conversationId: c.conversationId,
        sharedDefault: c.sharedDefault,
        contextId: this.contextId(
          c.sharedDefault ? c.conversationId : c.projectId,
        ),
      });
    }
    for (const projectId of [...projectScope].slice(0, 50)) {
      const id = this.platformTaskSessionId(projectId);
      if (this.state.sessions[id]?.platform || probeById.has(id)) continue;
      probeById.set(id, {
        id,
        projectId,
        conversationId: projectId,
        sharedDefault: false,
        contextId: this.contextId(projectId),
      });
    }
    const ids = [...probeById.keys()].slice(0, 100);
    if (!ids.length) return { hydrated: [], completed: true };
    const hydrated: string[] = [];
    let completed = true;
    const pageSchema = z.object({
      sessions: z
        .array(
          z
            .object({
              id: z.string(),
              context_id: z.string(),
            })
            .passthrough(),
        )
        .default([]),
    });
    for (let offset = 0; offset < ids.length; offset += 50) {
      const batch = ids.slice(offset, offset + 50);
      try {
        const parsed = pageSchema.parse(
          await this.request(
            `/api/sessions?include_archived=true&limit=50&ids=${encodeURIComponent(JSON.stringify(batch))}`,
            "GET",
            undefined,
            this.usesTrustedGateway ? access : undefined,
          ),
        );
        for (const found of parsed.sessions) {
          const candidate = probeById.get(found.id);
          if (!candidate || found.context_id !== candidate.contextId) continue;
          if (this.adoptObservedPlatformSession(candidate))
            hydrated.push(found.id);
        }
      } catch (error) {
        // Older/mock Runtime instances may not implement batch ID lookup.
        if (
          !(
            error instanceof UpstreamError &&
            [404, 405, 501].includes(error.status)
          )
        )
          completed = false;
      }
    }
    if (hydrated.length > 0) this.save();
    return { hydrated, completed };
  }
  /** One non-chat session per owner and rule. Only the application layer
   * knows a routine exists. The kernel receives ordinary schedules. */
  routineRuntime(): RoutineRuntime {
    return {
      session: async (routineId,projectId,owner,prepare) => {
        // V1 rule IDs already identify a live Runtime session. Never fork it
        // or reschedule work just because the Host application was renamed.
        const salt = routineId.startsWith("auto_") ? "automation" : "routine";
        const key = createHash("sha256").update(JSON.stringify([salt, owner.tenantId, owner.principalId, projectId, routineId])).digest("hex").slice(0,24);
        const sessionId = `mw-${this.config.namespace.slice(0,8)}-${key}`;
        if(prepare) {
          await this.as(owner,()=>this.prepareExecutionSession(projectId,sessionId,false));
          if(this.usesTrustedGateway)
            await this.request(`/api/sessions/${sessionId}/principal`,"POST",undefined,owner);
        }
        return {sessionId,contextId:this.sessionContextId(sessionId,projectId)};
      },
      request:(path,access,body)=>this.request(path,body===undefined?"GET":"POST",body,access,undefined,"json",body===undefined),
      checkModel:(access,model)=>this.as(access,()=>this.validateInference(model,undefined)),
    };
  }

  /** All task runs for an authorized project share one execution session. */
  async preparePlatformTaskSession(projectId: string) {
    return this.prepareExecutionSession(projectId,this.platformTaskSessionId(projectId));
  }
  private async prepareExecutionSession(projectId:string,id:string,trackTaskRun=true) {
    const existing = this.state.sessions[id];
    if (
      existing &&
      (existing.projectId !== projectId ||
        !existing.platform ||
        existing.sharedDefault)
    )
      throw new DomainError("conflict", "事项执行会话绑定已变化。");
    this.state.sessions[id] ??= {
      id,
      projectId,
      conversationId: projectId,
      artifactId: null,
      scope: "workspace",
      sharedDefault: false,
      platform: true,
      cursor: 0,
      events: [],
      runtimePrincipalId: null,
      turnControl: false,
      schedules: false,
      hasWork: false,
    };
    await this.ensureSession(id);
    if (!this.state.sessions[id]!.schedules)
      throw new DomainError("invalid", "Runtime 未提供持久安排接口。");
    // Routine reads its own paged deliveries on demand. Never enroll
    // its entire history in the chat delivery pump.
    this.state.sessions[id]!.hasWork = trackTaskRun;
    this.save();
    return id;
  }
  /** A supplement stays on the original Runtime execution. The Platform
   * delivery, not a Client-selected project or legacy workspace input,
   * determines its sender, conversation, Session and root. */
  async validatePlatformContinuation(
    target: InputContinuation,
    projectId: string,
    conversationId: string,
  ) {
    if (!isDirectedContinuation(target))
      throw new DomainError("invalid", "此入口只接受运行中的工作补充。");
    const original = await this.platformContinuationOrigin(
      target,
      projectId,
      conversationId,
    );
    await this.validateContinuationThread(target, original, projectId);
    return original;
  }
  private async platformContinuationOrigin(
    target: InputContinuation,
    projectId: string,
    conversationId: string,
  ) {
    const actor = this.actor();
    const original = this.state.deliveries.find(
      (delivery) =>
        delivery.inputId === target.inputId &&
        !!delivery.rootId &&
        !!delivery.platformSource &&
        !delivery.supplement,
    );
    const source = original?.platformSource;
    if (
      !original ||
      !source ||
      source.author.principalId !== actor.principalId ||
      source.author.actantId !== actor.actantId ||
      source.projectId !== projectId ||
      source.conversationId !== conversationId
    )
      throw new DomainError("forbidden", "补充目标不属于当前对话或发起者。");
    const authorize = this.authorizePlatformInput;
    if (!authorize)
      throw new DomainError("invalid", "Platform 消息授权尚未接入。");
    const route = await authorize({ ...source, phase: "dispatch" });
    if (route.sharedDefault !== source.sharedDefault)
      throw new DomainError("conflict", "原对话归属已变化，未发送补充。");
    return original;
  }
  async readPlatformUserInputTarget(raw: unknown) {
    const read = userInputTargetReadSchema.parse(raw);
    const original = await this.platformContinuationOrigin(
      read.continuation,
      read.projectId,
      read.conversationId,
    );
    const proof = await this.validateContinuationThread(
      read.legacy
        ? {
            ...read.continuation,
            mode: "reply",
            reply: { kind: "legacy", requestId: read.requestId },
          }
        : read.continuation,
      original,
      read.projectId,
      read.legacy ? undefined : read.requestId,
    );
    if (!read.legacy && !proof.request)
      throw new DomainError("conflict", "这个问题已不再待答。");
    if (read.legacy && proof.request)
      throw new DomainError(
        "conflict",
        "此任务已保存具体问题，请打开该问题后回复。",
      );
    await this.platformContinuationOrigin(
      read.continuation,
      read.projectId,
      read.conversationId,
    );
    const source = original.platformSource!;
    return userInputTargetSchema.parse({
      title: source.body?.slice(0, 120) ?? "原工作",
      ...(read.legacy
        ? { legacyRequestId: read.requestId }
        : { request: proof.request }),
      continuation: proof.continuation,
      source: {
        inputId: original.inputId,
        projectId: source.projectId,
        conversationId: source.conversationId,
        targetActantId: source.targetActantId,
        artifactId: source.artifactId ?? null,
        artifactRevision: source.artifactRevision ?? null,
      },
    });
  }
  private async validateContinuationThread(
    target: InputContinuation,
    delivery: StoredDelivery,
    projectId: string,
    readQuestionId?: string,
  ) {
    if (!this.supportsDirectedInput)
      throw new DomainError(
        "invalid",
        "当前 Runtime 尚未支持定向补充；草稿已保留，请更新连接后重试。",
      );
    let detail: unknown;
    try {
      detail = await this.request(
        `/api/admin/contexts/${this.contextId(projectId)}/threads/${target.threadId}`,
      );
    } catch (e) {
      if (e instanceof UpstreamError && e.status === 404)
        throw new ContinuationConflict("closed");
      throw e;
    }
    const snapshot = z
      .object({
        snapshot: z.object({
          source: runtimeSchedulerSourceSchema.optional(),
          user_input_request: pendingUserInputRequestSchema.nullish(),
          thread: z
            .object({
              id: z.string(),
              session_id: z.string(),
              context_id: z.string(),
              root_turn_id: z.string(),
              initiating_principal_id: z.string().nullable(),
            })
            .passthrough(),
        }),
      })
      .parse(detail).snapshot;
    const thread = snapshot.thread;
    const current = continuationTarget(thread, delivery.inputId, thread.id);
    const originalRoot = thread.root_turn_id === delivery.rootId;
    const objectiveRoot =
      current?.objective &&
      target.objective &&
      current.objective.id === target.objective.id &&
      current.objective.generation === target.objective.generation &&
      snapshot.source?.root_turn_id === delivery.rootId &&
      snapshot.source.session_id === delivery.sessionId &&
      snapshot.source.context_id === this.contextId(projectId);
    const questionId =
      readQuestionId ??
      (target.reply?.kind === "question" ? target.reply.requestId : undefined);
    const questionRoot =
      !!questionId &&
      snapshot.user_input_request?.request_id === questionId &&
      snapshot.user_input_request?.thread_id === thread.id &&
      snapshot.user_input_request.thread_generation === target.generation &&
      snapshot.source?.root_turn_id === delivery.rootId &&
      snapshot.source.session_id === delivery.sessionId &&
      snapshot.source.context_id === this.contextId(projectId);
    const expectedPrincipal = this.usesTrustedGateway
      ? null
      : this.state.sessions[delivery.sessionId]?.runtimePrincipalId;
    const principalAuthorized = this.usesTrustedGateway
      ? this.runtimePrincipalMatches(
          this.actor().principalId,
          thread.initiating_principal_id,
        )
      : Boolean(expectedPrincipal) &&
        thread.initiating_principal_id === expectedPrincipal;
    if (
      thread.id !== target.threadId ||
      thread.session_id !== delivery.sessionId ||
      thread.context_id !== this.contextId(projectId) ||
      (!originalRoot && !objectiveRoot && !questionRoot) ||
      !principalAuthorized
    )
      throw new DomainError("forbidden", "补充目标不属于原请求，未发送。");
    if (!current) throw new ContinuationConflict("closed");
    if (
      current.generation !== target.generation ||
      (!questionId && current.objective?.id !== target.objective?.id) ||
      (!questionId &&
        current.objective?.generation !== target.objective?.generation)
    )
      throw new ContinuationConflict("changed");
    if (questionId) {
      const question = snapshot.user_input_request;
      if (
        !question ||
        question.request_id !== questionId ||
        question.thread_id !== thread.id ||
        question.thread_generation !== current.generation ||
        question.session_id !== delivery.sessionId ||
        question.context_id !== thread.context_id ||
        (target.reply?.kind === "question" &&
          !userInputAnswerText(question.questions, target.reply.answers))
      )
        throw new DomainError(
          "conflict",
          "这个问题已回答、替换或失效。答案已保留，请核对当前问题。",
        );
    } else if (target.reply?.kind === "legacy") {
      if (!target.objective) throw new ContinuationConflict("changed");
      const raw = z
        .object({
          objective: z.object({
            id: z.string(),
            generation: z.number(),
            revision: z.number(),
            status: z.string(),
            wait_condition: z
              .object({
                kind: z.string(),
                session_id: z.string().optional(),
                request_id: z.string().nullish(),
              })
              .nullish(),
          }),
        })
        .parse(
          await this.request(
            `/api/objectives/${encodeURIComponent(target.objective.id)}`,
          ),
        ).objective;
      const requestId =
        raw.wait_condition?.request_id ??
        `legacy:${raw.id}:${raw.generation}:${raw.revision}`;
      if (
        raw.id !== target.objective.id ||
        raw.generation !== target.objective.generation ||
        raw.status !== "active" ||
        raw.wait_condition?.kind !== "user_input" ||
        raw.wait_condition.session_id !== delivery.sessionId ||
        requestId !== target.reply.requestId
      )
        throw new DomainError(
          "conflict",
          "这项旧任务的待答状态已变化，回复未发送。",
        );
    }
    return { continuation: current, request: snapshot.user_input_request };
  }
  async confirmSupplement(inputId: string) {
    const initial = this.findDeliveryByInputId(inputId);
    if (!initial?.supplement) return;
    if (initial.state === "queued") void this.reconcile();
    if (
      this.inputAdmissionListeners.size >= 128 &&
      !this.inputAdmissionListeners.has(inputId)
    )
      throw new SupplementUnconfirmed();
    await new Promise<void>((resolve, reject) => {
      const listeners =
        this.inputAdmissionListeners.get(inputId) ?? new Set<() => void>();
      this.inputAdmissionListeners.set(inputId, listeners);
      const finish = (error?: unknown) => {
        clearTimeout(deadline);
        listeners.delete(check);
        if (!listeners.size) this.inputAdmissionListeners.delete(inputId);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        const delivery = this.findDeliveryByInputId(inputId);
        if (!delivery?.supplement) return finish();
        if (delivery.acceptedEventId) return finish();
        if (delivery.rejection === "closed" || delivery.rejection === "changed")
          return finish(new ContinuationConflict(delivery.rejection));
        if (delivery.rejection === "forbidden")
          return finish(
            new DomainError("forbidden", "原工作不再允许补充，草稿已保留。"),
          );
        if (delivery.rejection === "invalid")
          return finish(
            new DomainError(
              "invalid",
              delivery.error || "补充未送达，请检查输入；草稿已保留。",
            ),
          );
        if (delivery.state === "failed")
          return finish(new SupplementUnconfirmed());
      };
      const deadline = setTimeout(
        () => finish(new SupplementUnconfirmed()),
        12000,
      );
      deadline.unref();
      listeners.add(check);
      check();
    });
  }
  /** New Platform-scoped plain input. The immutable Runtime request is the
   * durable outbox entry; no project, conversation or input is written into
   * the legacy Workspace snapshot.
   */
  async enqueuePlatformInput(
    input: RecordedInput,
    newConversation?: { title: string },
    rawInitialEvaluation?: SessionEvaluationDefaults,
    rawTaskDirectoryProofs?: string[],
    resolveRuntimeBodyContext?: () => Promise<string | null>,
  ) {
    const taskDirectoryProofs =
      taskDirectoryProofsSchema.optional().parse(rawTaskDirectoryProofs);
    const initialEvaluation =
      rawInitialEvaluation === undefined
        ? undefined
        : sessionEvaluationDefaultsSchema.parse(rawInitialEvaluation);
    // The new reference is an independent snapshot before any awaited policy.
    input = {
      ...input,
      ...(input.cognitiveApplication
        ? {
            cognitiveApplication: parseCognitiveAppApplicationTarget(
              input.cognitiveApplication,
            ),
          }
        : {}),
      ...(input.cognitiveObject
        ? {
            cognitiveObject: parseCognitiveAppObjectLocator(
              input.cognitiveObject,
            ),
          }
        : {}),
      ...(input.cognitiveSurface
        ? {
            cognitiveSurface: parseCognitiveSurfaceContext(
              input.cognitiveSurface,
            ),
          }
        : {}),
    };
    if (
      input.continuation &&
      (input.cognitiveObject ||
        input.cognitiveApplication ||
        input.cognitiveSurface)
    )
      throw new DomainError("invalid", "补充不能指定另一个认知应用原件。");
    const actor = this.actor();
    let collabGrant: CollaboratorGrant | null = null;
    if (actor.principalId.startsWith("collab_")) {
      collabGrant =
        (await this.collaboratorResolver?.byPrincipal(actor.principalId)) ?? null;
      if (!collabGrant)
        throw new DomainError("forbidden", "协作者身份已失效或已撤销。");
      this.cachedCollaboratorNames.set(collabGrant.principalId, collabGrant.name);
      if (discussionId(input) !== collabGrant.conversationId)
        throw new DomainError("forbidden", "协作者只能发送到自己的专属对话。");
      if (
        input.directories?.length ||
        input.localFile ||
        input.executionFiles?.length ||
        input.browser ||
        input.application?.id === "morphz.collaborators" ||
        newConversation ||
        initialEvaluation ||
        "permissionMode" in input
      )
        throw new DomainError(
          "forbidden",
          "外部协作者对话不支持该本机或控制操作。",
        );
    }
    if (actor.principalId.startsWith("shmem_")) {
      const member =
        (await this.sharedMemberResolver?.byPrincipal(actor.principalId)) ?? null;
      if (!member || member.status !== "active")
        throw new DomainError("forbidden", "共享成员访问已暂停或已撤销。");
      this.cachedSharedMemberNames.set(
        member.memberPrincipalId,
        member.displayName,
      );
      if (discussionId(input) !== member.dialogueConversationId)
        throw new DomainError("forbidden", "共享成员只能发送到自己的专属对话。");
      if (
        input.directories?.length ||
        input.localFile ||
        input.executionFiles?.length ||
        input.browser ||
        input.application?.id === "morphz.collaborators" ||
        newConversation ||
        initialEvaluation ||
        "permissionMode" in input
      )
        throw new DomainError(
          "forbidden",
          "共享成员对话不支持该本机或控制操作。",
        );
    }
    if (initialEvaluation) {
      if (
        this.teamIdentity ||
        actor.principalId !== localAccess.principalId ||
        actor.actantId !== localAccess.actantId
      )
        throw new DomainError("forbidden", "首建会话模型只能由本机本人选择。");
      if (input.continuation)
        throw new DomainError(
          "invalid",
          "定向补充不能设置首建会话默认。",
        );
    }
    if (
      input.author.principalId !== actor.principalId ||
      input.author.actantId !== actor.actantId ||
      (!input.body.trim() &&
        !input.textQuotes?.length &&
        !input.attachments?.length &&
        !input.executionFiles?.length &&
        !input.localFile &&
        !input.directories?.length) ||
      !!input.artifactId !== !!input.artifactRevision ||
      (!input.artifactId && (input.selection || input.reading)) ||
      !coherentCognitiveAppInput(input) ||
      !coherentCognitiveAppApplicationInput(input) ||
      (input.continuation &&
        (!isDirectedContinuation(input.continuation) ||
          !!newConversation ||
          !!input.application ||
          !!input.browser ||
          !!input.reading ||
          !!input.scriptGeneration ||
          !!input.localFile ||
          !!input.executionFiles?.length ||
          !!input.directories?.length ||
          !!input.selection ||
          (input.dispatchMode !== undefined &&
            input.dispatchMode !== "parallel") ||
          !!input.model ||
          !!input.reasoningEffort))
    )
      throw new DomainError("invalid", "这条输入需要使用已接入的应用来源。");
    const authorize = this.authorizePlatformInput;
    if (!authorize)
      throw new DomainError("invalid", "Platform 消息授权尚未接入。");
    let previous = this.findDeliveryByInputId(input.id);
    // Receipt retries inherit their already-persisted reference without a new
    // live Thread/generation check. Only a NEW supplement admits live work.
    const inheritedSource = input.continuation
      ? (previous?.platformSource ??
        this.state.deliveries.find(
          (delivery) =>
            delivery.inputId === input.continuation!.inputId &&
            !!delivery.rootId &&
            !delivery.supplement &&
            delivery.platformSource?.author.principalId ===
              input.author.principalId &&
            delivery.platformSource.author.actantId === input.author.actantId &&
            delivery.platformSource.projectId === input.projectId &&
            delivery.platformSource.conversationId === discussionId(input),
        )?.platformSource)
      : undefined;
    if (inheritedSource?.cognitiveObject)
      input = {
        ...input,
        cognitiveObject: parseCognitiveAppObjectLocator(
          inheritedSource.cognitiveObject,
        ),
      };
    if (inheritedSource?.cognitiveApplication)
      input = {
        ...input,
        cognitiveApplication: parseCognitiveAppApplicationTarget(
          inheritedSource.cognitiveApplication,
        ),
        ...(inheritedSource.application
          ? { application: structuredClone(inheritedSource.application) }
          : {}),
      };
    const target: PlatformInputTarget = {
      projectId: input.projectId,
      conversationId: discussionId(input),
      targetActantId: input.targetActantId,
      author: input.author,
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      ...(input.cognitiveObject
        ? { cognitiveObject: input.cognitiveObject }
        : {}),
      ...(input.cognitiveApplication
        ? { cognitiveApplication: input.cognitiveApplication }
        : {}),
      ...(input.cognitiveSurface
        ? { cognitiveSurface: input.cognitiveSurface }
        : {}),
      ...(input.artifactRevision
        ? { artifactRevision: input.artifactRevision }
        : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.reading ? { reading: input.reading } : {}),
      ...(input.continuation ? { continuation: input.continuation } : {}),
      ...(input.application ? { application: input.application } : {}),
      ...(input.browser ? { browser: input.browser } : {}),
      ...(input.localFile ? { localFile: input.localFile } : {}),
      ...(input.executionFiles ? { executionFiles: input.executionFiles } : {}),
      ...(input.directories?.length ? { directories: input.directories } : {}),
      ...(newConversation
        ? {
            firstInputId: input.id,
            newConversationTitle: newConversation.title,
          }
        : {}),
      // An accepted command retry reads its immutable receipt. It cannot
      // acquire a new file grant or cause another dispatch. Identity and
      // project/conversation authority are still checked by the Host.
      phase:
        previous?.rootId || previous?.acceptedEventId ? "receipt" : "prepare",
    };
    const route = await authorize(target);
    const taskRoots = droppedRoots(input.executionFiles, taskDirectoryProofs);
    if (
      (input.directories?.length || taskRoots.length) &&
      target.phase !== "receipt"
    ) {
      this.checkDirectoryTarget(input.author, input.executionTargetId);
      this.verifyDroppedRoots(
        target,
        taskRoots,
        taskDirectoryProofs,
        input.executionTargetId,
      );
      if (
        input.executionFiles?.some((file) => file.targetId !== "target-default")
      )
        throw new DomainError(
          "forbidden",
          "本机目录不能随其他执行节点的文件发送。",
        );
    }
    if (input.attachments?.length && !this.messageAttachments)
      throw new DomainError("invalid", "消息附件 Store 不可用，未发送。");
    const resourceUploads = [] as Array<{
      stageId: string;
      name: string;
      mediaType: string;
      assetId: string;
      sha256: string;
      ready: boolean;
    }>;
    for (const [index, attachment] of (input.attachments ?? []).entries()) {
      const value = await this.messageAttachments!.readForDispatch(
        input.author,
        attachment,
      );
      resourceUploads.push({
        stageId: `work-${createHash("sha256").update(`${input.id}:${index}`).digest("hex")}`,
        name: attachment.name,
        mediaType: value.mime,
        assetId: attachment.assetId,
        sha256: createHash("sha256").update(value.bytes).digest("hex"),
        ready: false,
      });
    }
    const platformSource: PlatformInputSource = {
      projectId: target.projectId,
      conversationId: target.conversationId,
      targetActantId: target.targetActantId,
      author: target.author,
      ...(target.firstInputId ? { firstInputId: target.firstInputId } : {}),
      ...(target.newConversationTitle
        ? { newConversationTitle: target.newConversationTitle }
        : {}),
      createdAt: input.createdAt,
      body: input.body,
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      ...(input.cognitiveObject
        ? { cognitiveObject: input.cognitiveObject }
        : {}),
      ...(input.cognitiveApplication
        ? { cognitiveApplication: input.cognitiveApplication }
        : {}),
      ...(input.cognitiveSurface
        ? { cognitiveSurface: input.cognitiveSurface }
        : {}),
      ...(input.artifactRevision
        ? { artifactRevision: input.artifactRevision }
        : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.reading ? { reading: input.reading } : {}),
      ...(input.continuation ? { continuation: input.continuation } : {}),
      ...(input.application ? { application: input.application } : {}),
      ...(input.browser ? { browser: input.browser } : {}),
      ...(input.textQuotes?.length
        ? { textQuotes: textQuotesSchema.parse(input.textQuotes) }
        : {}),
      ...(input.commentDiscussion
        ? { commentDiscussion: input.commentDiscussion }
        : {}),
      ...(input.attachments?.length
        ? {
            attachments: input.attachments.map((attachment) =>
              inputAttachmentSchema.parse(attachment),
            ),
          }
        : {}),
      ...(input.localFile ? { localFile: input.localFile } : {}),
      ...(input.executionFiles ? { executionFiles: input.executionFiles } : {}),
      ...(input.directories?.length ? { directories: input.directories } : {}),
      ...(input.scriptGeneration
        ? {
            scriptGeneration: scriptGenerationSchema.parse(
              input.scriptGeneration,
            ),
          }
        : {}),
      ...(input.channelOrigin
        ? {
            channelOrigin: channelOriginSchema.parse(input.channelOrigin),
          }
        : {}),
      sharedDefault: route.sharedDefault,
    };
    let model = input.model;
    // Omission is the Runtime's live Session/default policy, not an explicit
    // task override. Do not turn today's default into a sticky task choice.
    // Authorization and uploads can await another admission of this command;
    // the first durable envelope still wins that race.
    previous ??= this.findDeliveryByInputId(input.id);
    if (previous && !input.model && !isDirectedContinuation(input.continuation))
      // A retry belongs to its admitted request. Missing aliases stay missing
      // on retained requests, even when today's Runtime default has changed.
      model = z
        .object({ model_alias: z.string().optional() })
        .parse(previous.request.activation ?? {}).model_alias;
    const previousFormatVersion = previous
      ? z
          .object({
            message: z
              .object({
                format: z.object({ version: z.string() }).optional(),
              })
              .optional(),
          })
          .safeParse(previous.request)
          .data?.message?.format?.version
      : undefined;
    let runtimeInput: RecordedInput = input;
    if (collabGrant) {
      const roleLabel =
        collabGrant.kind === "agent" ? "外部协作 Agent" : "外部协作者";
      const roleSuffix = collabGrant.role ? ` · ${collabGrant.role}` : "";
      const speakerHeader = `[Host 已验证发言身份：${collabGrant.name} (${roleLabel}${roleSuffix}, actant=${collabGrant.actantId})]`;
      runtimeInput = {
        ...input,
        body: input.body.trim()
          ? `${speakerHeader}\n\n${input.body}`
          : speakerHeader,
      };
    } else if (resolveRuntimeBodyContext) {
      if (previous) {
        const previousText = z
          .object({
            message: z
              .object({
                content: z
                  .object({
                    value: z.object({ text: z.string().optional() }).optional(),
                  })
                  .optional(),
              })
              .optional(),
          })
          .safeParse(previous.request).data?.message?.content?.value?.text;
        const markerIndex = previousText
          ? previousText.indexOf(COLLABORATOR_ROOM_CONTEXT_MARKER)
          : -1;
        const expectedTail = `\n\n${input.body}`;
        if (
          previousText &&
          markerIndex >= 0 &&
          previous.platformSource?.body === input.body &&
          previousText.endsWith(expectedTail)
        ) {
          const prefix = previousText.slice(
            markerIndex,
            previousText.length - expectedTail.length,
          );
          if (prefix) {
            runtimeInput = {
              ...input,
              body: `${prefix}\n\n${input.body}`,
            };
          }
        }
      } else {
        const roomContext = await resolveRuntimeBodyContext().catch(() => null);
        if (roomContext) {
          runtimeInput = {
            ...input,
            body: `${roomContext}\n\n${input.body}`,
          };
        }
      }
    }
    const prepared = workInputRequest(runtimeInput, model, undefined, undefined, {
      // Unknown during startup. Probe only a bound work input, never
      // ordinary typing, a directed continuation or an admitted retry.
      supportsInitialPosture: this.initialPostureSupported,
      taskRoots,
      channelFormat: previous
        ? previousFormatVersion === "17"
        : this.channelInputFormatSupported,
      collaboratorFormat: previous
        ? previousFormatVersion === "18"
        : this.collaboratorInputFormatSupported,
    });
    const activation: Record<string, unknown> = { ...prepared.activation };
    if (
      !previous &&
      activation.initial_posture &&
      this.initialPostureSupported === undefined
    ) {
      try {
        const info = z
          .object({
            enabled: z.boolean(),
            initial_postures: z.array(z.string()).default([]),
          })
          .parse(await this.request("/api/session-io/capabilities"));
        this.initialPostureSupported =
          info.enabled && info.initial_postures.includes("work");
      } catch {
        // The Work hint is optional. Offline input must still be queueable.
      }
      if (!this.initialPostureSupported) delete activation.initial_posture;
      previous ??= this.findDeliveryByInputId(input.id);
    }
    if (previous) {
      const previousPosture = (
        previous.request.activation as Record<string, unknown> | undefined
      )?.initial_posture;
      if (previousPosture === undefined) delete activation.initial_posture;
      else activation.initial_posture = previousPosture;
      // An old admitted command cannot silently acquire a lease on replay.
      if (!requestRoots(previous.request).length) delete activation.write_roots;
      const retained =
        previous.request.io_version === "1"
          ? (previous.request.activation as Record<string, unknown> | undefined)
              ?.dispatch_mode
          : previous.request.dispatch_mode;
      // Omission on an admitted typed request meant parallel historically.
      // Preserve even its omitted field, not merely an equivalent new value.
      // A caller cannot convert the same command into a different dispatch.
      if (
        input.dispatchMode !== undefined &&
        input.dispatchMode !== (previous.requestedDispatchMode ?? retained ?? "parallel")
      )
        throw new DomainError("conflict", "操作标识已用于另一条输入。");
      if (retained === undefined) delete activation.dispatch_mode;
      else activation.dispatch_mode = retained;
      const retainedAnnotations =
        previous.request.io_version === "1"
          ? (previous.request.activation as Record<string, unknown> | undefined)
              ?.response_annotations
          : previous.request.response_annotations;
      // Upgrading the client must not alter an admitted envelope/fingerprint,
      // including the historical absence of this optional selection.
      if (retainedAnnotations === undefined)
        delete activation.response_annotations;
      else activation.response_annotations = retainedAnnotations;
    }
    const typed = {
      ...prepared,
      activation,
      ...(input.commentDiscussion
        ? {
            lane:
              input.commentDiscussion.id === input.id
                ? {
                    id: input.commentDiscussion.id,
                    source: commentDiscussionSource(input.textQuotes![0]!),
                    publish_to_session:
                      input.commentDiscussion.publishToConversation ?? false,
                  }
                : { id: input.commentDiscussion.id },
          }
        : {}),
      client_metadata: {
        kind: "morphz.platform-input",
        version: 1,
        // Admission time is part of the original display identity. Reusing an
        // input command must not replace it with the time of a later retry.
        source: previous?.platformSource ?? platformSource,
      },
    };
    const candidate = resourceUploads.length
      ? {
          ...typed,
          message: {
            ...typed.message,
            content: {
              ...typed.message.content,
              value: {
                ...typed.message.content.value,
                attachments: resourceUploads.map((upload) => ({
                  stage_id: upload.stageId,
                })),
              },
            },
          },
        }
      : typed;
    // An admitted request is immutable. A pre-upgrade queued delivery must
    // retry its original envelope, not acquire metadata under the same ID.
    const request =
      previous && !("client_metadata" in previous.request)
        ? (({ client_metadata: _metadata, ...originalShape }) => originalShape)(
            candidate,
          )
        : candidate;
    if (previous) {
      if (
        (initialEvaluation !== undefined &&
          !isDeepStrictEqual(
            previous.initialSessionEvaluation,
            initialEvaluation,
          )) ||
        !isDeepStrictEqual(previous.taskDirectoryProofs, taskDirectoryProofs) ||
        previous.platformSource?.projectId !== platformSource.projectId ||
        previous.platformSource.conversationId !==
          platformSource.conversationId ||
        previous.platformSource.targetActantId !==
          platformSource.targetActantId ||
        previous.platformSource.author.principalId !==
          platformSource.author.principalId ||
        previous.platformSource.author.actantId !==
          platformSource.author.actantId ||
        previous.platformSource.firstInputId !== platformSource.firstInputId ||
        previous.platformSource.newConversationTitle !==
          platformSource.newConversationTitle ||
        previous.platformSource.body !== platformSource.body ||
        previous.platformSource.artifactId !== platformSource.artifactId ||
        previous.platformSource.artifactRevision !==
          platformSource.artifactRevision ||
        !sameCognitiveAppObjectLocator(
          previous.platformSource.cognitiveObject,
          platformSource.cognitiveObject,
        ) ||
        !sameCognitiveAppApplicationTarget(
          previous.platformSource.cognitiveApplication,
          platformSource.cognitiveApplication,
        ) ||
        !sameCognitiveSurfaceContext(
          previous.platformSource.cognitiveSurface,
          platformSource.cognitiveSurface,
        ) ||
        previous.platformSource.selection !== platformSource.selection ||
        JSON.stringify(previous.platformSource.reading) !==
          JSON.stringify(platformSource.reading) ||
        JSON.stringify(previous.platformSource.continuation) !==
          JSON.stringify(platformSource.continuation) ||
        JSON.stringify(previous.platformSource.application) !==
          JSON.stringify(platformSource.application) ||
        JSON.stringify(previous.platformSource.browser) !==
          JSON.stringify(platformSource.browser) ||
        JSON.stringify(previous.platformSource.attachments) !==
          JSON.stringify(platformSource.attachments) ||
        JSON.stringify(previous.platformSource.localFile) !==
          JSON.stringify(platformSource.localFile) ||
        JSON.stringify(previous.platformSource.executionFiles) !==
          JSON.stringify(platformSource.executionFiles) ||
        JSON.stringify(previous.platformSource.directories) !==
          JSON.stringify(platformSource.directories) ||
        JSON.stringify(previous.platformSource.scriptGeneration) !==
          JSON.stringify(platformSource.scriptGeneration) ||
        JSON.stringify(previous.platformSource.channelOrigin) !==
          JSON.stringify(platformSource.channelOrigin) ||
        previous.platformSource.sharedDefault !==
          platformSource.sharedDefault ||
        JSON.stringify(previous.request) !== JSON.stringify(request)
      )
        throw new DomainError("conflict", "操作标识已用于另一条输入。");
      if (
        previous.state === "failed" &&
        !previous.rootId &&
        !previous.acceptedEventId &&
        !previous.rejection
      ) {
        previous.state = "queued";
        previous.error = null;
        this.save(previous);
      }
      return input.id;
    }
    const originalDelivery = input.continuation
      ? await this.validatePlatformContinuation(
          input.continuation,
          target.projectId,
          target.conversationId,
        )
      : undefined;
    if (
      originalDelivery &&
      (originalDelivery.platformSource?.targetActantId !==
        input.targetActantId ||
        (originalDelivery.platformSource.artifactId ?? null) !==
          (input.artifactId ?? null) ||
        (originalDelivery.platformSource.artifactRevision ?? null) !==
          (input.artifactRevision ?? null) ||
        !sameCognitiveAppObjectLocator(
          originalDelivery.platformSource.cognitiveObject,
          input.cognitiveObject,
        ) ||
        !sameCognitiveAppApplicationTarget(
          originalDelivery.platformSource.cognitiveApplication,
          input.cognitiveApplication,
        ) ||
        (input.cognitiveApplication &&
          JSON.stringify(originalDelivery.platformSource.application) !==
            JSON.stringify(input.application)))
    )
      throw new DomainError("forbidden", "补充不能更换原工作的对象或接收者。");
    const sessionId =
      originalDelivery?.sessionId ??
      this.objectSession(
        input.projectId,
        null,
        target.conversationId,
        route.sharedDefault,
      );
    this.state.sessions[sessionId]!.platform = true;
    const created: StoredDelivery = {
      inputId: input.id,
      sessionId,
      rootId: null,
      runtimePostAttempted: false,
      state: "queued",
      error: null,
      retryable: false,
      cancelRequested: false,
      causalThreadIds: [],
      request,
      ...(input.dispatchMode ? { requestedDispatchMode: input.dispatchMode } : {}),
      ...(initialEvaluation
        ? { initialSessionEvaluation: initialEvaluation }
        : {}),
      ...(isDirectedContinuation(input.continuation)
        ? { supplement: "pending" as const }
        : {}),
      ...(resourceUploads.length ? { resourceUploads } : {}),
      platformSource,
      platformHeld: !!newConversation,
      ...(taskDirectoryProofs ? { taskDirectoryProofs } : {}),
    };
    this.directoryLeases.claimDrops(created);
    const deliveryIndex = this.state.deliveries.push(created) - 1;
    if (this.deliveriesIndexedArray !== this.state.deliveries) {
      this.deliveriesByInputId.clear();
      this.deliveriesIndexedArray = this.state.deliveries;
      this.deliveriesIndexedLength = 0;
    }
    this.deliveriesByInputId.set(created.inputId, {
      delivery: created,
      index: deliveryIndex,
    });
    if (this.deliveriesIndexedLength === deliveryIndex) {
      this.deliveriesIndexedLength = deliveryIndex + 1;
    }
    this.recentHeadHistory.clear();
    this.save(created);
    void this.notifyChannelSessionWatchers(sessionId);
    if (!newConversation) void this.reconcile();
    return input.id;
  }
  async releasePlatformInput(inputId: string) {
    const actor = this.actor();
    const delivery = this.state.deliveries.find(
      (item) => item.inputId === inputId,
    );
    const source = delivery?.platformSource;
    if (
      !source ||
      source.firstInputId !== inputId ||
      source.author.principalId !== actor.principalId ||
      source.author.actantId !== actor.actantId
    )
      throw new DomainError("forbidden", "首条消息不属于当前用户。");
    const authorize = this.authorizePlatformInput;
    if (!authorize)
      throw new DomainError("invalid", "Platform 消息授权尚未接入。");
    const route = await authorize({ ...source, phase: "dispatch" });
    if (route.sharedDefault !== source.sharedDefault)
      throw new DomainError("conflict", "对话归属已变化，未发送。");
    if (delivery.platformHeld) {
      delivery.platformHeld = false;
      this.save(delivery);
      void this.reconcile();
    }
  }
  private repairLegacyChannelDeliveryRequest(delivery: StoredDelivery) {
    const request = delivery.request as Record<string, unknown>;
    const message = request.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") return;
    const format = message.format as Record<string, unknown> | undefined;
    const content = message.content as Record<string, unknown> | undefined;
    const value = content?.value;
    if (
      !format ||
      format.id !== "morphz.application.input" ||
      format.version !== "1" ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !("channel_origin" in value)
    )
      return;
    if (this.channelInputFormatSupported) {
      format.version = "17";
    } else {
      delete (value as Record<string, unknown>).channel_origin;
    }
  }
  private repairLegacyDirectoryDeliveryRequest(delivery: StoredDelivery) {
    const request = delivery.request as Record<string, unknown>;
    const message = request.message as Record<string, unknown> | undefined;
    if (!message || typeof message !== "object") return;
    const format = message.format as Record<string, unknown> | undefined;
    const content = message.content as Record<string, unknown> | undefined;
    const value = content?.value as Record<string, unknown> | undefined;
    if (
      !format ||
      format.id !== "morphz.application.input" ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !Array.isArray(value.directories)
    )
      return;
    for (const entry of value.directories) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      delete (entry as Record<string, unknown>).scope;
    }
  }
  /** Retry only an unaccepted Platform input owned by this Human. The saved
   * Runtime request keeps its original input and client-message identities. */
  async retryPlatformInput(inputId: string) {
    const actor = this.actor();
    const delivery = this.state.deliveries.find(
      (item) => item.inputId === inputId,
    );
    const source = delivery?.platformSource;
    if (
      !source ||
      source.author.principalId !== actor.principalId ||
      source.author.actantId !== actor.actantId
    )
      throw new DomainError("forbidden", "这条消息不属于当前用户。");
    const authorize = this.authorizePlatformInput;
    if (!authorize)
      throw new DomainError("invalid", "Platform 消息授权尚未接入。");
    const route = await authorize({ ...source, phase: "dispatch" });
    if (route.sharedDefault !== source.sharedDefault)
      throw new DomainError("conflict", "对话归属已变化，未发送。");
    if (delivery.platformHeld) {
      // The first input may have been admitted before its conversation was
      // committed. Dispatch authorization above verifies that commit now.
      if (
        delivery.state !== "queued" &&
        !(
          delivery.state === "failed" &&
          !delivery.rootId &&
          !delivery.acceptedEventId &&
          !delivery.rejection
        )
      )
        throw new DomainError("conflict", "这条消息的送达状态尚未确认。");
      if (delivery.state === "failed") {
        this.repairLegacyDirectoryDeliveryRequest(delivery);
      }
      delivery.state = "queued";
      delivery.error = null;
      delivery.platformHeld = false;
      this.save(delivery);
      void this.reconcile();
      return;
    }
    if (
      delivery.state !== "failed" ||
      delivery.rootId ||
      delivery.acceptedEventId ||
      delivery.rejection
    )
      throw new DomainError(
        "conflict",
        "这条消息已发送或送达状态尚未确认，不能重复投递。",
      );
    this.repairLegacyChannelDeliveryRequest(delivery);
    this.repairLegacyDirectoryDeliveryRequest(delivery);
    delivery.state = "queued";
    delivery.error = null;
    this.save(delivery);
    void this.reconcile();
  }
  /** A local queue receipt is not Native admission. Wait on this exact command's
   * committed delivery row; no timers query data or run background reconciliation.
   * The original immutable command remains retryable if the deadline expires. */
  async confirmPlatformDiscussion(inputId: string) {
    const actor = this.actor();
    if (
      this.inputAdmissionListeners.size >= 128 &&
      !this.inputAdmissionListeners.has(inputId)
    )
      throw new RuntimeInputAdmissionUnconfirmed();
    await new Promise<void>((resolve, reject) => {
      const listeners =
        this.inputAdmissionListeners.get(inputId) ?? new Set<() => void>();
      this.inputAdmissionListeners.set(inputId, listeners);
      const finish = (error?: unknown) => {
        clearTimeout(deadline);
        listeners.delete(check);
        if (!listeners.size) this.inputAdmissionListeners.delete(inputId);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        try {
          const admission = this.store.runtimeInputAdmission(inputId);
          if (
            !admission?.discussion_id ||
            admission.principal_id !== actor.principalId ||
            admission.actant_id !== actor.actantId
          )
            return finish(
              new DomainError("forbidden", "讨论投递不属于当前身份。"),
            );
          if (admission.root_id) finish();
        } catch (error) {
          finish(error);
        }
      };
      const deadline = setTimeout(
        () => finish(new RuntimeInputAdmissionUnconfirmed()),
        8000,
      );
      // Subscribe before the point read, including acceptance racing with enqueue.
      listeners.add(check);
      check();
    });
  }
  platformInputFingerprint(inputId: string) {
    const actor = this.actor();
    const delivery = this.state.deliveries.find(
      (item) => item.inputId === inputId,
    );
    const source = delivery?.platformSource;
    if (
      !source ||
      source.firstInputId !== inputId ||
      source.author.principalId !== actor.principalId ||
      source.author.actantId !== actor.actantId
    )
      throw new DomainError("forbidden", "首条消息不属于当前用户。");
    return createHash("sha256")
      .update(JSON.stringify(delivery.request))
      .digest("hex");
  }
  private async ensureSession(
    id: string,
    initialEvaluation?: SessionEvaluationDefaults,
  ) {
    return this.serialSessionPolicy(id, () => this.ensureSessionAsOwner(id, initialEvaluation));
  }
  private ensureSessionAsOwner(id: string, initialEvaluation?: SessionEvaluationDefaults) {
    return this.usesTrustedGateway
      ? this.as(
          { principalId: "morphz-service", actantId: "morphz-agent" },
          () => this.ensureSessionPolicy(id, initialEvaluation),
        )
      : this.ensureSessionPolicy(id, initialEvaluation);
  }
  private async ensureSessionPolicy(
    id: string,
    initialEvaluation?: SessionEvaluationDefaults,
  ) {
    const bindingEntry = this.state.sessions[id];
    const collab = bindingEntry?.conversationId
      ? await this.collaboratorResolver?.byConversation(
          bindingEntry.conversationId,
        )
      : null;
    if (collab) {
      this.cachedCollaboratorNames.set(collab.principalId, collab.name);
    }
    const sharedMember = bindingEntry?.conversationId
      ? await this.sharedMemberResolver?.byConversation(
          bindingEntry.conversationId,
        )
      : null;
    if (sharedMember) {
      this.cachedSharedMemberNames.set(
        sharedMember.memberPrincipalId,
        sharedMember.displayName,
      );
    }
    // CRITICAL PRODUCT INVARIANT: Shared members ALWAYS share the exact same
    // unified Agent Context (mw-context-${namespace}) as the Owner — ZERO
    // cognitive isolation, while their Session stays strictly private.
    const ownerSharedProjectId = sharedMember
      ? await this.sharedMemberResolver?.ownerSharedContextProjectId(
          sharedMember.ownerPrincipalId,
        )
      : null;
    const contextId = bindingEntry?.contextId
      ? bindingEntry.contextId
      : sharedMember
        ? this.contextId(ownerSharedProjectId ?? bindingEntry!.projectId, false)
        : collab
          ? collab.contextSharing === "isolated"
            ? this.contextId(
                bindingEntry!.conversationId ?? bindingEntry!.projectId,
                true,
              )
            : this.contextId(bindingEntry!.projectId)
          : this.contextId(bindingEntry!.projectId);
    const resolvedTitleMap = bindingEntry
      ? await this.resolveSessionTitlesMap([
          {
            projectId: bindingEntry.projectId,
            conversationId: bindingEntry.conversationId,
          },
        ])
      : new Map<string, string>();
    const resolvedTitleKey = bindingEntry
      ? `${bindingEntry.projectId}:${bindingEntry.conversationId ?? bindingEntry.projectId}`
      : "";
    const resolvedTitle =
      (resolvedTitleKey ? resolvedTitleMap.get(resolvedTitleKey) : undefined) ??
      "Morphz";
    let session: z.infer<typeof permissionSessionSchema>;
    try {
      session = permissionSessionSchema.parse(
        await this.request(`/api/sessions/${id}`),
      );
      if (session.title === "Morphz" && resolvedTitle !== "Morphz") {
        await this.patchRuntimeSessionTitle(id, resolvedTitle).catch(() => {});
      }
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.status !== 404)
        throw error;
      if (initialEvaluation) {
        const capability = z
          .object({ initial_session_evaluation: z.literal(true) })
          .safeParse(await this.request("/api/admin/inference"));
        if (!capability.success)
          throw new DomainError(
            "invalid",
            "Runtime 尚不支持首建会话模型设置，请更新；原消息已保留。",
          );
      }
      const initialPolicy = initialEvaluation
        ? {
            initial_evaluation: {
              model_alias: initialEvaluation.model,
              reasoning_effort: initialEvaluation.reasoningEffort,
            },
          }
        : {};
      // Save before attempting creation, including a lost POST response. The
      // receipt survives restart; a later GET/409 cannot bypass initialization.
      this.state.sessions[id]!.permissionInitializationRequired = true;
      this.save();
      try {
        try {
          session = permissionSessionSchema.parse(
            await this.request("/api/sessions", "POST", {
              id,
              title: resolvedTitle,
              ...initialPolicy,
              mount: { type: "existing_context", context_id: contextId },
            }),
          );
        } catch (missing) {
          if (!(missing instanceof UpstreamError) || missing.status !== 404)
            throw missing;
          session = permissionSessionSchema.parse(
            await this.request("/api/sessions", "POST", {
              id,
              title: resolvedTitle,
              ...initialPolicy,
              mount: {
                type: "new_blank_context",
                context_id: contextId,
                context_title: "Morphz",
              },
            }),
          );
        }
        if (
          initialEvaluation &&
          ((session.model_alias ?? null) !== initialEvaluation.model ||
            (session.reasoning_effort ?? null) !==
              initialEvaluation.reasoningEffort)
        )
          throw new DomainError(
            "conflict",
            "首建会话模型设置未确认，未发送输入。",
          );
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 409)
          session = permissionSessionSchema.parse(
            await this.request(`/api/sessions/${id}`),
          );
        else throw e;
      }
    }
    if (session.id !== id || session.context_id !== contextId)
      throw new Error("会话绑定不匹配，已停止发送。");
    const binding = this.state.sessions[id]!;
    try {
      const identity = z
        .object({
          principal_id: z.string().min(1),
          session_id: z.literal(id),
          context_id: z.literal(contextId),
          capabilities: z.array(z.string()).default([]),
        })
        .parse(await this.request(`/api/sessions/${id}/principal`));
      if (
        binding.runtimePrincipalId &&
        binding.runtimePrincipalId !== identity.principal_id
      )
        throw new Error("Runtime 会话身份发生变化，已停止发送。");
      binding.runtimePrincipalId = identity.principal_id;
      if (
        this.usesTrustedGateway &&
        identity.principal_id !== this.principalId("morphz-service")
      )
        throw new Error("Runtime 未提供可信网关身份，停止发送。");
      binding.turnControl = identity.capabilities.includes(
        "session_turn_control",
      );
      binding.schedules = identity.capabilities.includes("session_schedules");
    } catch (error) {
      // An older Runtime may chat normally, but cannot obtain Work tool authority.
      if (
        !(error instanceof UpstreamError) ||
        ![404, 405].includes(error.status)
      )
        throw error;
      binding.runtimePrincipalId = null;
      binding.turnControl = false;
    }
    if (collab && this.usesTrustedGateway) {
      const bindPrincipals: AccessContext[] = [
        { principalId: collab.ownerPrincipalId, actantId: localAccess.actantId },
        { principalId: collab.principalId, actantId: collab.actantId },
      ];
      for (const participant of bindPrincipals) {
        try {
          await this.request(
            `/api/sessions/${id}/principal`,
            "POST",
            undefined,
            participant,
          );
        } catch (error) {
          if (
            !(error instanceof UpstreamError) ||
            ![404, 405].includes(error.status)
          )
            throw error;
        }
      }
    }
    // CRITICAL PRIVACY INVARIANT: Shared member sessions bind ONLY the member's
    // own principal — NEVER the Owner — so symmetric 1v1 chat privacy holds in Runtime too.
    if (sharedMember && this.usesTrustedGateway) {
      try {
        await this.request(
          `/api/sessions/${id}/principal`,
          "POST",
          undefined,
          {
            principalId: sharedMember.memberPrincipalId,
            actantId: sharedMember.memberPrincipalId,
          },
        );
      } catch (error) {
        if (
          !(error instanceof UpstreamError) ||
          ![404, 405].includes(error.status)
        )
          throw error;
      }
    }
    if (binding.permissionInitializationRequired) {
      if (session.permission_mode == null && session.sandbox_mode == null) {
        const ownerPrincipalPolicy =
          !this.isTeamWorkspace &&
          !collab &&
          !sharedMember &&
          this.canAuthorizeRequestApproval
            ? await this.readPrincipalPolicy(localAccess).catch(() => null)
            : null;
        if (ownerPrincipalPolicy?.permission_mode == null) {
          await this.request(`/api/sessions/${id}/policy`, "PATCH", {
            permission_mode: "request_approval",
          });
          const policy = permissionSessionSchema.parse(
            await this.request(`/api/sessions/${id}`),
          );
          if (
            policy.id !== id ||
            policy.context_id !== contextId ||
            policy.permission_mode !== "request_approval" ||
            policy.sandbox_mode != null
          )
            throw new DomainError(
              "conflict",
              "新会话的安全审批方式尚未确认，已停止发送。",
            );
        }
      }
      // A 409/restart may now observe a durable explicit Runtime choice, e.g.
      // our safe PATCH completed with a lost receipt, or the Human changed it
      // in Dashboard. Do not overwrite that authority with a Host default.
      delete binding.permissionInitializationRequired;
    }
    this.save();
    await this.notifyChannelSessionWatchers(id);
  }
  private async readEdgeNodesById(access?: AccessContext) {
    const byId = new Map<string, { name: string | null; status: string | null }>();
    const schema = z.object({
      nodes: z.array(
        z.object({
          id: z.string(),
          name: z.string().nullable().optional(),
          status: z.string().nullable().optional(),
        }),
      ),
      has_more: z.boolean().optional(),
      next_cursor: z.string().nullable().optional(),
    });
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
        const path = cursor
          ? `/api/edge/nodes?limit=50&cursor=${encodeURIComponent(cursor)}`
          : "/api/edge/nodes?limit=50";
        const parsed = schema.parse(
          await this.request(path, "GET", undefined, access),
        );
        for (const node of parsed.nodes) {
          const trimmedName = node.name?.trim();
          byId.set(node.id, {
            name: trimmedName ? trimmedName : null,
            status: node.status ?? null,
          });
        }
        if (
          !parsed.has_more ||
          !parsed.next_cursor ||
          seenCursors.has(parsed.next_cursor)
        )
          break;
        seenCursors.add(parsed.next_cursor);
        cursor = parsed.next_cursor;
      }
    } catch (error) {
      console.warn(
        "readEdgeNodesById failed:",
        error instanceof Error ? error.message : String(error),
      );
      return byId;
    }
    return byId;
  }

  runtimeEndpointUrl() {
    return this.config.url;
  }

  runtimeDashboardAuthConfig(): {
    endpointUrl: string;
    gatewayToken: string;
    operatorToken: string;
    ownerPrincipalId: string;
  } | null {
    if (!this.hasOwnerOperatorAdmin) return null;
    return {
      endpointUrl: this.config.url,
      gatewayToken: this.config.token,
      operatorToken: this.config.operatorToken!,
      ownerPrincipalId: this.principalId(localAccess.principalId),
    };
  }

  async createLocalEdgePairingCode(
    access: AccessContext = localAccess,
    expiresInSeconds = 600,
  ) {
    const ttl = Math.max(
      60,
      Math.min(
        900,
        Number.isFinite(expiresInSeconds) ? Math.floor(expiresInSeconds) : 600,
      ),
    );
    const schema = z.object({
      code: z.string().min(1),
      expires_at: z.string().min(1),
    });
    const parsed = schema.parse(
      await this.request(
        "/api/edge/pairing-codes",
        "POST",
        { expires_in_seconds: ttl },
        access,
      ),
    );
    return {
      code: parsed.code,
      expiresAt: parsed.expires_at,
    };
  }

  async listLocalEdgeNodes(
    access: AccessContext = localAccess,
    cursor?: string,
  ) {
    const cleanCursor =
      typeof cursor === "string" && cursor.trim() ? cursor.trim() : undefined;
    const path = cleanCursor
      ? `/api/edge/nodes?limit=50&cursor=${encodeURIComponent(cleanCursor)}`
      : "/api/edge/nodes?limit=50";
    const schema = z.object({
      nodes: z.array(
        z.object({
          id: z.string(),
          revision: z.number().int().nonnegative().optional(),
          name: z.string().nullable().optional(),
          status: z.string().nullable().optional(),
          platform: z.string().nullable().optional(),
          last_seen_at: z.string().nullable().optional(),
          created_at: z.string().nullable().optional(),
          revoked_at: z.string().nullable().optional(),
        }),
      ),
      has_more: z.boolean().optional(),
      next_cursor: z.string().nullable().optional(),
    });
    const parsed = schema.parse(
      await this.request(path, "GET", undefined, access),
    );
    const nodes = parsed.nodes.filter(
      (node) =>
        !node.id.startsWith("browser-edge-") &&
        node.status !== "revoked" &&
        !node.revoked_at,
    );
    return {
      nodes,
      nextCursor:
        parsed.has_more && parsed.next_cursor ? parsed.next_cursor : null,
    };
  }

  async revokeLocalEdgeNode(
    access: AccessContext = localAccess,
    nodeId: string,
    expectedRevision: number,
  ) {
    const cleanId = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!/^[a-zA-Z0-9._-]{1,200}$/u.test(cleanId)) {
      throw new DomainError("invalid", "执行节点标识无效。");
    }
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
      throw new DomainError("invalid", "执行节点版本信息无效，请刷新后重试。");
    }
    try {
      await this.request(
        `/api/edge/nodes/${encodeURIComponent(cleanId)}`,
        "DELETE",
        { expected_revision: expectedRevision },
        access,
      );
      return { removed: true, nodeId: cleanId };
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 409) {
        throw new DomainError(
          "conflict",
          "执行节点状态已变化，请刷新后重试。",
        );
      }
      if (error instanceof UpstreamError && error.status === 404) {
        return { removed: false, nodeId: cleanId };
      }
      throw error;
    }
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.ensureExecutionObserver();
    void this.tick();
  }
  async cancelPlatformInput(inputId: string, access: AccessContext) {
    const delivery = this.state.deliveries.find((d) => d.inputId === inputId);
    const source = delivery?.platformSource;
    if (!delivery || !source)
      throw new DomainError("not_found", "输入不存在。");
    if (
      source.author.principalId !== access.principalId ||
      source.author.actantId !== access.actantId
    )
      throw new DomainError("forbidden", "只能停止自己发送的消息。");
    const authorize = this.authorizePlatformRead;
    if (!authorize) throw new DomainError("forbidden", "当前对话授权不可用。");
    const scope = {
      projectId: source.projectId,
      conversationId: source.conversationId,
    };
    const grant = await authorize(scope, access);
    if (!this.platformReadDeliveries(scope, access, grant).includes(delivery))
      throw new DomainError("forbidden", "这条消息已不可访问。");
    this.recentHeadHistory.clear();
    this.requestInputCancellation(delivery);
  }
  /** Pure in-memory point check (zero I/O) for whether an inbound channel input has reached a terminal local delivery state. */
  isChannelInputSettled(inputId: string): boolean {
    const delivery = this.findDeliveryByInputId(inputId);
    return Boolean(
      delivery &&
        ["completed", "failed", "cancelled", "merged"].includes(delivery.state),
    );
  }
  private matchesChannelInputScope(
    delivery: StoredDelivery,
    scope: ChannelActiveInputScope,
    access: AccessContext,
    sessionId: string,
  ): boolean {
    const source = delivery.platformSource;
    return Boolean(
      source &&
        !delivery.supplement &&
        delivery.sessionId === sessionId &&
        source.projectId === scope.projectId &&
        source.conversationId === scope.conversationId &&
        source.author.principalId === access.principalId &&
        source.author.actantId === access.actantId &&
        source.channelOrigin?.accountId === scope.accountId &&
        source.channelOrigin?.channel === scope.channel,
    );
  }
  /** Demand-driven, bounded authoritative inspection of active inputs belonging to one verified channel sender. */
  async inspectChannelActiveInputs(
    scope: ChannelActiveInputScope,
    access: AccessContext,
    options?: { limit?: number },
  ): Promise<ChannelActiveInputItem[]> {
    const limit = Math.min(Math.max(options?.limit ?? 8, 1), 16);
    const sessionId = this.channelSessionId(
      scope.projectId,
      scope.conversationId,
    );
    const candidates = this.activeDeliveries()
      .filter(
        (delivery) =>
          !["completed", "failed", "cancelled", "merged"].includes(
            delivery.state,
          ) && this.matchesChannelInputScope(delivery, scope, access, sessionId),
      )
      .slice(-limit);
    const active: ChannelActiveInputItem[] = [];
    const viewSchema = z.object({
      thread_id: z.string(),
      session_id: z.literal(sessionId),
      root_turn_id: z.string(),
      revision: z.number().int().positive(),
      lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
      input_handoff: z.unknown().optional(),
    });
    for (const delivery of candidates) {
      const source = delivery.platformSource!;
      const shortCode = channelInputShortCode(delivery.inputId);
      const body = source.body ?? "";
      if (delivery.state === "queued" && !delivery.runtimePostAttempted) {
        active.push({
          inputId: delivery.inputId,
          shortCode,
          status: "queued",
          rootId: null,
          body,
          createdAt: source.createdAt,
        });
        continue;
      }
      if (delivery.state === "sending" || !delivery.rootId) {
        active.push({
          inputId: delivery.inputId,
          shortCode,
          status: "uncertain",
          rootId: delivery.rootId,
          body,
          createdAt: source.createdAt,
        });
        continue;
      }
      const turnPath = `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(delivery.rootId)}/thread`;
      try {
        const raw = await this.request(
          turnPath,
          "GET",
          undefined,
          access,
          undefined,
        );
        const view = viewSchema.parse(raw);
        if (view.root_turn_id !== delivery.rootId) {
          active.push({
            inputId: delivery.inputId,
            shortCode,
            status: "uncertain",
            rootId: delivery.rootId,
            body,
            createdAt: source.createdAt,
          });
          continue;
        }
        if (view.input_handoff != null) {
          this.rootCancellationChecks.add(delivery);
          continue;
        }
        if (view.lifecycle !== "open") {
          continue;
        }
        active.push({
          inputId: delivery.inputId,
          shortCode,
          status: "open",
          rootId: delivery.rootId,
          threadId: view.thread_id,
          revision: view.revision,
          body,
          createdAt: source.createdAt,
        });
      } catch (error) {
        const unsupported =
          error instanceof UpstreamError &&
          [404, 405].includes(error.status) &&
          !this.state.sessions[sessionId]?.turnControl;
        active.push({
          inputId: delivery.inputId,
          shortCode,
          status: unsupported ? "unsupported" : "uncertain",
          rootId: delivery.rootId,
          body,
          createdAt: source.createdAt,
        });
      }
    }
    return active;
  }
  /** Bounded lookup (at most 32 recent sender inputs) to distinguish ended targets from unknown/ambiguous codes. */
  findChannelInputStatus(
    scope: ChannelActiveInputScope,
    targetCode: string,
    access: AccessContext,
  ): ChannelRecentInputMatch[] {
    const normalized = targetCode.trim().toLowerCase();
    if (!normalized) return [];
    const sessionId = this.channelSessionId(
      scope.projectId,
      scope.conversationId,
    );
    const matches: ChannelRecentInputMatch[] = [];
    let inspected = 0;
    for (let i = this.state.deliveries.length - 1; i >= 0 && inspected < 32; i -= 1) {
      const delivery = this.state.deliveries[i]!;
      if (!this.matchesChannelInputScope(delivery, scope, access, sessionId)) {
        continue;
      }
      inspected += 1;
      const shortCode = channelInputShortCode(delivery.inputId);
      if (
        shortCode === normalized ||
        shortCode.startsWith(normalized) ||
        delivery.inputId.toLowerCase() === normalized
      ) {
        matches.push({
          inputId: delivery.inputId,
          shortCode,
          state: delivery.state,
          rootId: delivery.rootId,
          body: delivery.platformSource!.body ?? "",
          createdAt: delivery.platformSource!.createdAt,
        });
        if (matches.length >= 4) break;
      }
    }
    return matches;
  }
  /** Authoritatively stop one exact channel input owned by this verified sender without misreporting already-effective actions as undone. */
  async cancelChannelInputNow(
    scope: ChannelActiveInputScope,
    inputId: string,
    access: AccessContext,
  ): Promise<ChannelCancelInputResult> {
    const delivery = this.findDeliveryByInputId(inputId);
    const source = delivery?.platformSource;
    if (!delivery || !source || delivery.supplement) {
      return { outcome: "not_found" };
    }
    const sessionId = this.channelSessionId(
      scope.projectId,
      scope.conversationId,
    );
    if (!this.matchesChannelInputScope(delivery, scope, access, sessionId)) {
      return { outcome: "forbidden" };
    }
    if (this.authorizePlatformRead) {
      try {
        const readScope = {
          projectId: source.projectId,
          conversationId: source.conversationId,
        };
        const grant = await this.authorizePlatformRead(readScope, access);
        if (!this.platformReadDeliveries(readScope, access, grant).includes(delivery)) {
          return { outcome: "forbidden" };
        }
      } catch {
        return { outcome: "forbidden" };
      }
    }
    if (delivery.state === "merged") {
      return {
        outcome: "merged",
        destinationRootId: delivery.handoff?.destinationRootId ?? null,
      };
    }
    if (
      delivery.state === "completed" ||
      delivery.state === "failed" ||
      delivery.state === "cancelled"
    ) {
      return { outcome: "already_ended", state: delivery.state };
    }
    if (delivery.state === "queued" && !delivery.runtimePostAttempted) {
      delivery.state = "cancelled";
      delivery.error = null;
      this.recentHeadHistory.clear();
      this.save(delivery);
      return { outcome: "cancelled_before_dispatch" };
    }
    if (delivery.state === "sending" || !delivery.rootId) {
      return { outcome: "unconfirmed" };
    }
    if (!this.state.sessions[delivery.sessionId]?.turnControl) {
      return { outcome: "unsupported" };
    }
    const rootId = delivery.rootId;
    const turnBase = `/api/sessions/${encodeURIComponent(delivery.sessionId)}/turns/${encodeURIComponent(rootId)}`;
    const viewSchema = z.object({
      thread_id: z.string(),
      session_id: z.literal(delivery.sessionId),
      root_turn_id: z.literal(rootId),
      revision: z.number().int().positive(),
      lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
      input_handoff: z.unknown().optional(),
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const read = await this.request(
          `${turnBase}/thread`,
          "GET",
          undefined,
          access,
          undefined,
        );
        const view = viewSchema.parse(read);
        if (view.input_handoff != null) {
          this.rootCancellationChecks.add(delivery);
          void this.reconcile();
          const destRoot =
            typeof (view.input_handoff as { destination_root_turn_id?: unknown })
              ?.destination_root_turn_id === "string"
              ? (view.input_handoff as { destination_root_turn_id: string })
                  .destination_root_turn_id
              : null;
          return { outcome: "merged", destinationRootId: destRoot };
        }
        if (view.lifecycle !== "open") {
          delivery.state = view.lifecycle;
          delivery.cancelRequested = false;
          delivery.error =
            view.lifecycle === "cancelled"
              ? null
              : "停止确认前，这次处理已经结束。已发生的操作不会撤销。";
          this.recentHeadHistory.clear();
          this.save(delivery);
          return { outcome: "already_ended", state: view.lifecycle };
        }
        const cancelled = viewSchema.parse(
          await this.request(
            `${turnBase}/cancel`,
            "POST",
            { expected_revision: view.revision },
            access,
            undefined,
          ),
        );
        if (cancelled.lifecycle === "cancelled") {
          delivery.state = "cancelled";
          delivery.cancelRequested = false;
          delivery.error = null;
          this.recentHeadHistory.clear();
          this.save(delivery);
          return { outcome: "cancelled_running", rootId };
        }
        if (
          cancelled.lifecycle === "completed" ||
          cancelled.lifecycle === "failed"
        ) {
          delivery.state = cancelled.lifecycle;
          delivery.cancelRequested = false;
          delivery.error = "停止确认前，这次处理已经结束。已发生的操作不会撤销。";
          this.recentHeadHistory.clear();
          this.save(delivery);
          return { outcome: "already_ended", state: cancelled.lifecycle };
        }
        return { outcome: "unconfirmed" };
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 409 && attempt === 0) {
          continue;
        }
        if (
          error instanceof UpstreamError &&
          (error.status === 404 || error.status === 405)
        ) {
          return { outcome: "unsupported" };
        }
        delivery.cancelRequested = true;
        delivery.error = "停止尚未被 Runtime 确认，正在核对同一次处理的状态。";
        this.save(delivery);
        void this.reconcile();
        return { outcome: "unconfirmed" };
      }
    }
    return { outcome: "unconfirmed" };
  }
  private requestInputCancellation(delivery: StoredDelivery | undefined) {
    if (
      !delivery ||
      ["completed", "failed", "cancelled", "merged"].includes(delivery.state)
    )
      throw new DomainError("conflict", "这条输入没有正在进行的处理。");
    if (delivery.state === "queued") {
      delivery.state = "cancelled";
      delivery.error = null;
      this.save(delivery);
      return;
    }
    if (delivery.state === "sending" || !delivery.rootId)
      throw new DomainError(
        "conflict",
        "发送回执尚未确认，暂时不能确认停止。请待状态更新后再试。",
      );
    if (!this.state.sessions[delivery.sessionId]?.turnControl)
      throw new DomainError(
        "invalid",
        "当前 Runtime 尚不支持按输入停止，请升级后使用。",
      );
    delivery.cancelRequested = true;
    delivery.error = null;
    this.save(delivery);
    void this.reconcile();
  }
  private async processCancellations() {
    for (const delivery of this.activeDeliveries()) {
      if (
        !delivery.cancelRequested ||
        delivery.state !== "running" ||
        !delivery.rootId
      )
        continue;
      const viewSchema = z.object({
        thread_id: z.string(),
        session_id: z.literal(delivery.sessionId),
        root_turn_id: z.literal(delivery.rootId),
        revision: z.number().int().positive(),
        lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
      });
      const turnBase = `/api/sessions/${encodeURIComponent(delivery.sessionId)}/turns/${encodeURIComponent(delivery.rootId)}`;
      const source = delivery.platformSource;
      if (!source) continue;
      const access = source.author;
      try {
        const read = await this.request(
          `${turnBase}/thread`,
          "GET",
          undefined,
          access,
          undefined,
        );
        let view = viewSchema.parse(read);
        if (
          z.object({ input_handoff: z.unknown() }).parse(read).input_handoff !=
          null
        ) {
          // A stale original-message control cannot cancel the successor batch.
          // The normal immutable-input proof below must certify the handoff.
          this.rootCancellationChecks.add(delivery);
          continue;
        }
        if (view.lifecycle === "open")
          view = viewSchema.parse(
            await this.request(
              `${turnBase}/cancel`,
              "POST",
              {
                expected_revision: view.revision,
              },
              access,
              undefined,
            ),
          );
        if (view.lifecycle !== "open") {
          delivery.state = view.lifecycle;
          delivery.cancelRequested = false;
          delivery.error =
            view.lifecycle === "cancelled"
              ? null
              : "停止确认前，这次处理已经结束。已发生的操作不会撤销。";
        }
      } catch {
        delivery.error = "停止尚未被 Runtime 确认，正在核对同一次处理的状态。";
      }
      this.save(delivery);
    }
  }
  private queueRootCancellationChecks(sessionId: string, rootId?: string) {
    for (const delivery of this.activeDeliveries())
      if (
        (delivery.state === "running" ||
          (delivery.state === "cancelled" && !delivery.cancelRequested)) &&
        delivery.rootId &&
        delivery.sessionId === sessionId &&
        (!rootId || delivery.rootId === rootId)
      )
        this.rootCancellationChecks.add(delivery);
  }

  /** Reconcile an accepted input's exact cancellation or durable handoff.
   * A replaced DialogueTurn ends before Execution; only its persisted Signal
   * owner proves that the input was merged into a later batch. Never label
   * input cancellation from that physical terminal state alone. Actual
   * cancellation still requires the
   * atomic Event proof: it carries the OLD generation after the Thread advances.
   * A child terminal barrier can route to a parent, never a settlement fact.
   * Reads do not rewind the Session cursor, replay IO, or create chat replies. */
  private async reconcileRootCancellation(delivery: StoredDelivery) {
    const source = delivery.platformSource;
    const authorize = this.authorizePlatformRead;
    const binding = this.state.sessions[delivery.sessionId];
    if (
      !source ||
      !authorize ||
      !binding?.platform ||
      !["running", "cancelled"].includes(delivery.state) ||
      !delivery.rootId ||
      delivery.supplement ||
      source.continuation
    )
      return;
    const config = this.config;
    const rootId = delivery.rootId;
    const sessionId = delivery.sessionId;
    const frozen = JSON.stringify(delivery);
    const bindingIdentity = JSON.stringify({
      id: binding.id,
      projectId: binding.projectId,
      conversationId: binding.conversationId,
      sharedDefault: binding.sharedDefault,
      platform: binding.platform,
      runtimePrincipalId: binding.runtimePrincipalId,
    });
    const scope = {
      projectId: source.projectId,
      conversationId: source.conversationId,
    };
    const current = () =>
      !this.stopped &&
      this.config === config &&
      this.authorizePlatformRead === authorize &&
      this.state.sessions[sessionId] === binding &&
      JSON.stringify({
        id: binding.id,
        projectId: binding.projectId,
        conversationId: binding.conversationId,
        sharedDefault: binding.sharedDefault,
        platform: binding.platform,
        runtimePrincipalId: binding.runtimePrincipalId,
      }) === bindingIdentity &&
      this.state.deliveries.includes(delivery) &&
      JSON.stringify(delivery) === frozen &&
      (!this.teamIdentity || this.identity!.allows(source.author));
    const authorized = async () => {
      if (!current()) return false;
      const grant = await authorize(scope, source.author);
      return (
        current() &&
        grant.personalDefault === source.sharedDefault &&
        this.platformSourceReadable(source, scope, source.author, grant) &&
        sessionId ===
          this.objectSessionId(
            source.projectId,
            source.conversationId,
            source.sharedDefault,
          )
      );
    };
    const read = async (path: string) => {
      if (!current()) throw new Error("Runtime 核对已失效。");
      const value = await this.request(
        path,
        "GET",
        undefined,
        source.author,
        undefined,
        "json",
        true,
      );
      if (!current()) throw new Error("Runtime 核对已失效。");
      return value;
    };
    try {
      if (!(await authorized())) return;
      const base = `/api/sessions/${encodeURIComponent(sessionId)}`;
      const root = z
        .object({ event: eventSchema })
        .parse(
          await read(
            `${base}/messages/by-client-id/${encodeURIComponent(delivery.inputId)}`,
          ),
        ).event;
      if (
        root.id !== rootId ||
        root.topic !== "chat/user_message" ||
        root.actor !== "Session-Client" ||
        root.type !== "session_message"
      )
        return;
      const acceptedSource = platformSourceFromRuntimeRoot(
        root,
        sessionId,
        delivery.inputId,
        (authorId, eventPrincipalId) =>
          this.runtimePrincipalMatches(authorId, eventPrincipalId),
      );
      if (!isDeepStrictEqual(acceptedSource, source)) return;
      const accepted = z
        .object({
          request: z.object({
            io_version: z.string(),
            client_metadata: z.unknown(),
            message: z.object({
              format: z.unknown(),
              content: z.object({
                encoding: z.literal("json"),
                value: z.unknown(),
              }),
            }),
            activation: z.record(z.string(), z.unknown()),
            delivery: z.record(z.string(), z.unknown()),
          }),
        })
        .parse(root.payload.session_io).request;
      const original = z
        .object({
          io_version: z.string(),
          client_metadata: z.unknown(),
          message: z.object({
            format: z.unknown(),
            content: z.object({
              encoding: z.literal("json"),
              value: z.unknown(),
            }),
          }),
          activation: z.record(z.string(), z.unknown()),
          delivery: z.record(z.string(), z.unknown()),
        })
        .parse(delivery.request);
      const budget = { nodes: 0 };
      // Rust Activation/Delivery serialize absent Option fields as null and
      // default vectors/booleans explicitly. Normalize copies only: never
      // rewrite the submitted IO bytes or compare a subset of its intent.
      const activation = (value: Record<string, unknown>) => {
        const interrupt =
          value.interrupt_if_pending &&
          typeof value.interrupt_if_pending === "object" &&
          !Array.isArray(value.interrupt_if_pending)
            ? {
                visible_reply: null,
                ...(value.interrupt_if_pending as Record<string, unknown>),
              }
            : (value.interrupt_if_pending ?? null);
        return {
          mode: "evaluate",
          dispatch_mode: null,
          model_alias: null,
          reasoning_effort: null,
          target_id: null,
          harness: null,
          input_destination: null,
          ...value,
          interrupt_if_pending: interrupt,
        };
      };
      const outputDelivery = (value: Record<string, unknown>) => ({
        accept_formats: null,
        required_formats: [],
        require_schema: false,
        ...value,
      });
      if (
        accepted.io_version !== original.io_version ||
        !isDeepStrictEqual(
          storedDataValue(accepted.client_metadata, budget),
          original.client_metadata,
        ) ||
        !isDeepStrictEqual(
          storedDataValue(accepted.message.content.value, budget),
          original.message.content.value,
        ) ||
        !isDeepStrictEqual(accepted.message.format, original.message.format) ||
        !isDeepStrictEqual(
          activation(accepted.activation),
          activation(original.activation),
        ) ||
        !isDeepStrictEqual(
          outputDelivery(accepted.delivery),
          outputDelivery(original.delivery),
        )
      )
        return;
      const turnSchema = z.object({
        thread_id: z.string().min(1),
        session_id: z.literal(sessionId),
        root_turn_id: z.literal(rootId),
        revision: z.number().int().positive(),
        lifecycle: z.literal("cancelled"),
        kind: z.enum(["dialogue_turn", "execution", "delivery"]),
        input_handoff: z
          .object({
            input_event_id: z.literal(rootId),
            signal_id: z.string().min(1),
            context_id: z.literal(this.contextId(binding.projectId)),
            session_id: z.literal(sessionId),
            source_thread_id: z.string().min(1),
            destination_thread_id: z.string().min(1),
            destination_root_turn_id: z.string().min(1),
            destination_generation: z.number().int().positive(),
          })
          .nullable(),
      });
      const turnPath = `${base}/turns/${encodeURIComponent(rootId)}/thread`;
      const turn = turnSchema.parse(await read(turnPath));
      const handoff = turn.input_handoff;
      if (
        handoff &&
        (turn.kind !== "dialogue_turn" ||
          handoff.source_thread_id !== turn.thread_id ||
          handoff.destination_thread_id === turn.thread_id ||
          handoff.destination_root_turn_id === rootId)
      )
        return;
      const family = z
        .object({
          session_id: z.literal(sessionId),
          context_id: z.literal(this.contextId(binding.projectId)),
          selected_thread_id: z.literal(turn.thread_id),
          threads: z
            .array(
              z.object({
                id: z.string(),
                session_id: z.string(),
                context_id: z.string(),
                root_turn_id: z.string(),
                parent_thread_id: z.string().nullable(),
                revision: z.number().int().positive(),
                generation: z.number().int().positive(),
              }),
            )
            .max(1),
        })
        .parse(
          await read(
            `${base}/threads/${encodeURIComponent(turn.thread_id)}/family?limit=1`,
          ),
        );
      const thread = family.threads[0];
      if (
        !thread ||
        thread.id !== turn.thread_id ||
        thread.session_id !== sessionId ||
        thread.context_id !== family.context_id ||
        thread.root_turn_id !== rootId ||
        thread.parent_thread_id !== null ||
        thread.revision !== turn.revision
      )
        return;
      let before: number | undefined;
      let proven = !!handoff;
      for (let page = 0; page < 4 && !proven; page++) {
        const data = z
          .object({
            events: z.array(eventSchema).max(100),
            next_before_sequence: z.number().int().positive().nullable(),
          })
          .parse(
            await read(
              `${base}/events?root_turn_id=${encodeURIComponent(rootId)}&limit=100${before === undefined ? "" : `&before_sequence=${before}`}`,
            ),
          );
        const upper = before;
        if (
          upper !== undefined &&
          data.events.some((event) => event.sequence >= upper)
        )
          return;
        proven = data.events.some((event) => {
          const p = event.payload;
          return (
            event.topic === "runtime/thread_cancelled" &&
            event.type === "runtime_control" &&
            event.id ===
              `thread_cancelled_${thread.id}_g${thread.generation - 1}` &&
            event.sequence > root.sequence &&
            p.session_id === sessionId &&
            p.context_id === family.context_id &&
            p.root_turn_id === rootId &&
            p.thread_id === thread.id &&
            p.thread_generation === thread.generation - 1 &&
            p.terminal_kind === "cancelled" &&
            p.disposition === "no_reply" &&
            p.runtime_failure_kind === "thread_cancelled" &&
            p.wake_policy === "none"
          );
        });
        if (proven || data.next_before_sequence === null) break;
        if (before !== undefined && data.next_before_sequence >= before) return;
        before = data.next_before_sequence;
      }
      if (!proven) return;
      const finalTurn = turnSchema.parse(await read(turnPath));
      if (
        !isDeepStrictEqual(finalTurn, turn) ||
        !(await authorized()) ||
        !current()
      )
        return;
      delivery.state = handoff ? "merged" : "cancelled";
      if (handoff)
        delivery.handoff = {
          signalId: handoff.signal_id,
          sourceThreadId: handoff.source_thread_id,
          destinationThreadId: handoff.destination_thread_id,
          destinationRootId: handoff.destination_root_turn_id,
          destinationGeneration: handoff.destination_generation,
        };
      delivery.cancelRequested = false;
      delivery.error = null;
      this.markDeliveryDirty(delivery);
    } catch {
      // Unknown, unavailable, revoked, or pagination-insufficient evidence is
      // not a cancellation. Preserve the complete original ledger and error.
    }
  }
  private async processRootCancellationChecks() {
    if (!this.authorizePlatformRead) return;
    let count = 0;
    for (const delivery of this.rootCancellationChecks) {
      if (this.stopped || count++ === 8) break;
      this.rootCancellationChecks.delete(delivery);
      await this.reconcileRootCancellation(delivery);
    }
  }
  async stop() {
    this.stopped = true;
    this.started = false;
    clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.wakeBurstStartedAt = 0;
    this.pendingExecutionChangePublish = false;
    clearTimeout(this.retryTimer);
    if (this.activityRefreshPending) {
      const pending = this.activityRefreshPending;
      this.activityRefreshPending = null;
      pending.resolve();
    }
    this.executionObserver?.close();
    this.executionObserver = undefined;
    this.recentHeadHistory.clear();
    for (const feed of this.feeds) feed.close();
    this.feeds.clear();
    this.channelSessionWatchers.clear();
    await this.reconciliation;
    await this.busyCompletion;
  }
  async tick() {
    // Explicit waiters join the current immutable pass. New work/events use
    // reconcile() directly so only an actual mutation queues a later pass.
    return this.reconciliation ?? this.reconcile();
  }
  refreshCapabilities(): Promise<void> {
    return this.reconcile();
  }
  private reconcile(sessions?: ReadonlySet<string>): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.reconcilePending = true;
    if (!sessions) this.reconcileSessions = null;
    else if (this.reconcileSessions)
      for (const id of sessions) this.reconcileSessions.add(id);
    this.reconciliation ??= Promise.resolve()
      .then(async () => {
        while (this.reconcilePending && !this.stopped) {
          this.reconcilePending = false;
          const scope = this.reconcileSessions;
          this.reconcileSessions = new Set();
          await this.as(
            this.usesTrustedGateway
              ? { principalId: "morphz-service", actantId: "morphz-agent" }
              : localAccess,
            () => this.tickAsService(scope ?? undefined),
          );
        }
      })
      .finally(() => {
        this.reconciliation = undefined;
      });
    return this.reconciliation;
  }
  private async tickAsService(changedSessions?: ReadonlySet<string>) {
    if (this.stopped) return;
    // Enqueue wakes the loop immediately. A caller that then explicitly awaits
    // tick must await that same in-flight pass, not observe a false success
    // while its message is still queued.
    if (this.busy) return this.busyCompletion ?? undefined;
    this.busy = true;
    const activityHintSessions = this.activityHintSessions;
    this.activityHintSessions = new Set();
    const attentionHintPending = this.attentionHintPending;
    this.attentionHintPending = false;
    const publishExecutionChange = this.pendingExecutionChangePublish;
    this.pendingExecutionChangePublish = false;
    let harnessesChanged = false;
    let complete!: () => void;
    this.busyCompletion = new Promise<void>((resolve) => {
      complete = resolve;
    });
    try {
      const status =
        this.usesTrustedGateway && !this.hasOwnerOperatorAdmin
          ? (await this.observedRead("status", "/api/sessions"),
            { model: "Runtime 默认模型" })
          : z
              .object({ model: z.string() })
              .passthrough()
              .parse(await this.observedRead("status", "/api/admin/status"));
      const wasConnected = this.state.connected;
      this.state.connected = true;
      this.state.model = status.model;
      this.state.error = "";
      if (this.pendingTrustedGatewayUpgrade)
        await this.completeTrustedGatewayUpgrade();
      if (!wasConnected && !this.isTeamWorkspace && this.canAuthorizeRequestApproval) {
        const storedPrefs = this.store.serviceState(
          `composer-preferences:${localAccess.principalId}`,
        );
        const parsedPrefs =
          storedPrefs != null
            ? sharedComposerPreferencesSchema.safeParse(storedPrefs)
            : null;
        if (
          parsedPrefs?.success &&
          parsedPrefs.data.sync.approval &&
          parsedPrefs.data.values.approval
        ) {
          void this.syncPrincipalPolicy(
            localAccess,
            parsedPrefs.data.values.approval,
          ).catch(() => {});
        }
      }
      let clientMetadataCapability:
        "supported" | "unsupported" | "unavailable" = "unavailable";
      const previousHarnessesKey = JSON.stringify([
        this.loadedHarnesses,
        this.retainedHarnesses,
      ]);
      try {
        const io = z
          .object({
            enabled: z.boolean(),
            directed_input: z.boolean().default(false),
            initial_postures: z.array(z.string()).default([]),
            client_metadata: z.boolean().default(false),
            lanes: z.boolean().default(false),
            browser_edge: z.boolean().default(false),
            harnesses: z
              .array(
                z.object({
                  id: z.string(),
                  version: z.string(),
                  title: z.string().optional(),
                }),
              )
              .optional(),
            retained_harnesses: z
              .array(
                z.object({
                  id: z.string(),
                  version: z.string(),
                  title: z.string().optional(),
                }),
              )
              .default([]),
            formats: z
              .array(
                z.object({
                  definition: z.object({ id: z.string(), version: z.string() }),
                }),
              )
              .default([]),
          })
          .parse(await this.request("/api/session-io/capabilities"));
        clientMetadataCapability =
          io.enabled && io.client_metadata ? "supported" : "unsupported";
        this.state.commentDiscussions = io.enabled && io.lanes;
        this.state.browserEdge =
          io.enabled &&
          io.browser_edge &&
          io.formats.some(
            (format) =>
              format.definition.id === "morphz.application.input" &&
              format.definition.version === "16",
          );
        this.loadedHarnesses = io.enabled ? (io.harnesses ?? null) : null;
        this.retainedHarnesses = io.enabled ? io.retained_harnesses : null;
        this.state.directedInput =
          io.enabled &&
          io.directed_input &&
          io.formats.some(
            (f) =>
              f.definition.id === "morphz.application.input" &&
              f.definition.version === "4",
          );
        this.initialPostureSupported =
          io.enabled && io.initial_postures.includes("work");
        this.channelInputFormatSupported =
          io.enabled &&
          io.formats.some(
            (format) =>
              format.definition.id === "morphz.application.input" &&
              format.definition.version === "17",
          );
        this.collaboratorInputFormatSupported =
          io.enabled &&
          io.formats.some(
            (format) =>
              format.definition.id === "morphz.application.input" &&
              format.definition.version === "18",
          );
      } catch (error) {
        // A missing endpoint is an older Runtime contract. A timeout or 5xx
        // is not evidence of that: keep the original queued input for retry.
        if (
          error instanceof UpstreamError &&
          [404, 405, 501].includes(error.status)
        )
          clientMetadataCapability = "unsupported";
        this.state.directedInput = false;
        this.state.commentDiscussions = false;
        this.state.browserEdge = false;
        this.initialPostureSupported = false;
        this.channelInputFormatSupported = false;
        this.collaboratorInputFormatSupported = false;
        this.loadedHarnesses = null;
        this.retainedHarnesses = null;
      }
      harnessesChanged =
        JSON.stringify([this.loadedHarnesses, this.retainedHarnesses]) !==
        previousHarnessesKey;
      if (
        !this.teamIdentity &&
        !changedSessions &&
        this.needsInitialSessionHydration &&
        this.state.deliveries.length === 0 &&
        this.platformSessionCandidates
      ) {
        const { hydrated, completed } =
          await this.hydratePlatformSessions(localAccess);
        if (completed) this.needsInitialSessionHydration = false;
        for (const id of hydrated) activityHintSessions.add(id);
      }
      for (const delivery of this.activeDeliveries().filter(
        (item) => item.state === "queued" && item.platformHeld,
      )) {
        const source = delivery.platformSource;
        const authorize = this.authorizePlatformInput;
        if (!source?.firstInputId || !authorize) continue;
        try {
          const route = await authorize({ ...source, phase: "dispatch" });
          if (route.sharedDefault !== source.sharedDefault)
            throw new DomainError("conflict", "对话归属已变化，未发送。");
          delivery.platformHeld = false;
          this.save(delivery);
        } catch (error) {
          if (
            (error instanceof DomainError ||
              error instanceof PlatformStorageError) &&
            error.code === "conflict"
          )
            continue;
          delivery.state = "failed";
          delivery.error =
            error instanceof Error ? error.message : "首条消息未能确认。";
          this.save(delivery);
        }
      }
      for (const delivery of this.activeDeliveries().filter(
        (item) => item.state === "queued" && !item.platformHeld,
      )) {
        if (this.stopped) break;
        if (delivery.state !== "queued") continue;
        if (
          "client_metadata" in delivery.request &&
          clientMetadataCapability === "unavailable"
        ) {
          this.state.error =
            "暂时无法确认 Runtime 的消息能力，正在重试；原消息已保留。";
          continue;
        }
        delivery.state = "sending";
        this.save(delivery);
        try {
          if (delivery.platformSource) {
            const authorize = this.authorizePlatformInput;
            if (!authorize)
              throw new DomainError(
                "forbidden",
                "Platform 消息授权不可用，未发送。",
              );
            const source = delivery.platformSource;
            const current = await authorize({
              projectId: source.projectId,
              conversationId: source.conversationId,
              targetActantId: source.targetActantId,
              author: source.author,
              ...(source.artifactId ? { artifactId: source.artifactId } : {}),
              ...(source.cognitiveObject
                ? { cognitiveObject: source.cognitiveObject }
                : {}),
              ...(source.cognitiveApplication
                ? { cognitiveApplication: source.cognitiveApplication }
                : {}),
              ...(source.artifactRevision
                ? { artifactRevision: source.artifactRevision }
                : {}),
              ...(source.selection ? { selection: source.selection } : {}),
              ...(source.reading ? { reading: source.reading } : {}),
              ...(source.continuation
                ? { continuation: source.continuation }
                : {}),
              ...(source.application
                ? { application: source.application }
                : {}),
              ...(source.browser ? { browser: source.browser } : {}),
              ...(source.localFile ? { localFile: source.localFile } : {}),
              ...(source.executionFiles
                ? { executionFiles: source.executionFiles }
                : {}),
              ...(source.directories?.length
                ? { directories: source.directories }
                : {}),
              ...(source.firstInputId
                ? { firstInputId: source.firstInputId }
                : {}),
              ...(source.newConversationTitle
                ? { newConversationTitle: source.newConversationTitle }
                : {}),
              phase: "dispatch",
            });
            const { sharedDefault } = source;
            if (current.sharedDefault !== sharedDefault)
              throw new DomainError("conflict", "对话归属已变化，未发送。");
            // After a lost HTTP receipt, Runtime must resolve the same
            // immutable client_message_id even if its thread has since ended.
            // A fresh submission is still fenced by the current generation.
            if (source.continuation && !delivery.runtimePostAttempted)
              await this.as(source.author, () =>
                this.validatePlatformContinuation(
                  source.continuation!,
                  source.projectId,
                  source.conversationId,
                ),
              );
          }
          const activation = delivery.request.activation as
            { harness?: { id: string; version: string } } | undefined;
          if (activation?.harness) {
            const issue = harnessReadinessError(
              activation.harness,
              this.loadedHarnesses,
            );
            if (issue) throw new UpstreamError(422, issue);
          }
          if ("client_metadata" in delivery.request) {
            if (clientMetadataCapability !== "supported")
              throw new DomainError(
                "invalid",
                "Morphz 服务版本过旧，暂时无法发送。更新后可重试，消息已保留。",
              );
          }
          await this.ensureSession(
            delivery.sessionId,
            delivery.initialSessionEvaluation,
          );
          // Establish observers before the model can emit its first text chunk.
          await Promise.all([...this.feeds].map((feed) => feed.sync()));
          if (!delivery.platformSource) throw new Error("原始输入不可用。");
          const author = delivery.platformSource.author;
          if (delivery.resourceUploads?.some((upload) => !upload.ready)) {
            const capabilities = z
              .object({ enabled: z.boolean(), resources: z.boolean() })
              .parse(await this.request("/api/session-io/capabilities"));
            if (!capabilities.enabled || !capabilities.resources)
              throw new UpstreamError(
                422,
                "当前 Runtime 不支持结构化消息的附件。原输入和图片已保留，请更新 Runtime 后重试。",
              );
            for (const upload of delivery.resourceUploads) {
              if (upload.ready) continue;
              const access = this.usesTrustedGateway ? author : this.actor();
              let bytes: Buffer;
              if (upload.assetId) {
                if (!this.messageAttachments)
                  throw new Error("消息附件 Store 不可用，未发送。");
                const resource = await this.messageAttachments.readForDispatch(
                  author,
                  {
                    assetId: upload.assetId,
                    name: upload.name,
                    mime: upload.mediaType as NonNullable<
                      RecordedInput["attachments"]
                    >[number]["mime"],
                  },
                );
                bytes = Buffer.from(resource.bytes);
              } else {
                bytes = Buffer.from(upload.dataBase64!, "base64");
              }
              if (
                createHash("sha256").update(bytes).digest("hex") !==
                upload.sha256
              )
                throw new Error("消息附件字节已变化，未发送。");
              const stagePath = `/api/sessions/${delivery.sessionId}/attachment-stages`;
              let stage = z
                .object({
                  offset: z.number().int().nonnegative(),
                  status: z.string(),
                  sha256: z.string().nullable().optional(),
                })
                .parse(
                  await this.request(
                    stagePath,
                    "POST",
                    {
                      stage_id: upload.stageId,
                      client_message_id: delivery.inputId,
                      name: upload.name,
                      media_type: upload.mediaType,
                      size_bytes: bytes.length,
                      expected_sha256: upload.sha256,
                    },
                    access,
                  ),
                );
              while (stage.status === "uploading") {
                if (stage.offset >= bytes.length)
                  throw new Error("附件暂存状态无效，未发送。");
                const offset = stage.offset;
                stage = z
                  .object({
                    offset: z.number().int().nonnegative(),
                    status: z.string(),
                    sha256: z.string().nullable().optional(),
                  })
                  .parse(
                    await this.request(
                      `${stagePath}/${upload.stageId}/content`,
                      "PUT",
                      undefined,
                      access,
                      {
                        bytes: bytes.subarray(offset, offset + 1024 * 1024),
                        offset,
                      },
                    ),
                  );
                if (stage.offset <= offset)
                  throw new Error("附件上传没有推进，未发送。");
              }
              if (
                !["ready", "consumed"].includes(stage.status) ||
                stage.sha256 !== upload.sha256
              )
                throw new Error("附件完整性尚未确认，未发送。");
              upload.ready = true;
              this.save(delivery);
            }
          }
          const roots = requestRoots(delivery.request);
          const post = async () => {
            const source = delivery.platformSource!;
            const selected = source.directories ?? [];
            const dropped = droppedRoots(
              source.executionFiles,
              delivery.taskDirectoryProofs,
            );
            if (roots.length || selected.length || dropped.length) {
              const target = (
                delivery.request.activation as { target_id?: string }
              )?.target_id;
              this.checkDirectoryTarget(author, target);
              this.verifyDroppedRoots(
                source,
                dropped,
                delivery.taskDirectoryProofs,
                target,
              );
              if (
                source.continuation ||
                delivery.request.io_version !== "1" ||
                !isDeepStrictEqual(roots, selectedRoots(selected, dropped))
              )
                throw new DomainError(
                  "forbidden",
                  "该消息的目录授权已变化，请重新选择并发送。",
                );
              // Uploads and Session setup may have raced a revoke. Resolve
              // each frozen choice again at the last possible Host boundary.
              for (const ref of selected)
                this.directorySelections!.validateDirectory(
                  ref,
                  source.projectId,
                  source.conversationId,
                  author,
                );
            }
            const firstPost = !delivery.runtimePostAttempted || delivery.writeLease === null;
            delivery.runtimePostAttempted = true;
            if (roots.length && delivery.writeLease === null)
              delivery.writeLease = undefined;
            this.directoryLeases.index(delivery);
            this.save(delivery);
            await this.capturePreTurnSnapshots(delivery);
            try {
              const raw = await this.request(
                "/api/sessions/" +
                  delivery.sessionId +
                  "/" +
                  (delivery.request.io_version === "1"
                    ? "io/messages"
                    : "messages"),
                "POST",
                delivery.request,
                this.usesTrustedGateway ? author : undefined,
              );
              const receipt = z
                .object({
                  accepted: z.literal(true),
                  event_id: z.string().min(1),
                  write_lease: z.unknown().optional(),
                })
                .parse(raw);
              if (roots.length)
                this.directoryLeases.accepted(delivery, receipt.write_lease);
              return receipt;
            } catch (error) {
              if (
                roots.length &&
                firstPost &&
                error instanceof UpstreamError &&
                [400, 401, 403, 404, 422].includes(error.status)
              ) {
                delivery.writeLease = null;
                this.directoryLeases.index(delivery);
              }
              throw error;
            }
          };
          const receipt =
            delivery.platformSource.directories?.length || roots.length
              ? await this.directoryLeases.exclusive(post)
              : await post();
          if (isDirectedContinuation(delivery.platformSource.continuation)) {
            // This receipt identifies the steering event, NOT a new execution root.
            delivery.acceptedEventId = receipt.event_id;
            delivery.supplement = "delivered";
            delivery.state = "completed";
          } else {
            delivery.rootId = receipt.event_id;
            delivery.state = "running";
            this.commitPreTurnSnapshots(delivery, receipt.event_id);
          }
          delivery.error = null;
        } catch (error) {
          if (delivery.rootId || delivery.acceptedEventId) {
            continue;
          }
          // Confirmation reads this same live delivery while the authoritative
          // thread recheck awaits. Publish the final rejection and its message
          // together, never the provisional "invalid" classification.
          let supplement = delivery.supplement;
          let rejection = delivery.rejection;
          if (supplement) {
            supplement =
              error instanceof UpstreamError &&
              [400, 403, 404, 409, 422].includes(error.status)
                ? "rejected"
                : "unknown";
            if (error instanceof ContinuationConflict) {
              supplement = "rejected";
              rejection = error.reason;
            } else if (error instanceof DomainError) {
              supplement = "rejected";
              rejection = error.code === "forbidden" ? "forbidden" : "invalid";
            }
            if (
              error instanceof UpstreamError &&
              [400, 403, 404, 409, 422].includes(error.status)
            ) {
              rejection = error.status === 403 ? "forbidden" : "invalid";
              const source = delivery.platformSource;
              const target = source?.continuation;
              if (source && target) {
                try {
                  await this.as(source.author, () =>
                    this.validatePlatformContinuation(
                      target,
                      source.projectId,
                      source.conversationId,
                    ),
                  );
                } catch (e) {
                  if (e instanceof ContinuationConflict) rejection = e.reason;
                }
              }
            }
          }
          delivery.state = "failed";
          delivery.supplement = supplement;
          delivery.rejection = rejection;
          delivery.error =
            rejection === "closed"
              ? new ContinuationConflict("closed").message
              : rejection === "changed"
                ? new ContinuationConflict("changed").message
                : error instanceof UpstreamError
                  ? error.message
                  : error instanceof DomainError ||
                      error instanceof PlatformStorageError
                    ? error.message
                    : "发送结果未确认。重试将核对同一个请求，不会重复执行。";
        }
        this.save(delivery);
      }
      await this.processCancellations();
      const currentDeliveries = this.activeDeliveries();
      for (const session of this.activeSessions()) {
        if (this.stopped) break;
        if (changedSessions && !changedSessions.has(session.id)) continue;
        if (
          !session.hasWork &&
          !currentDeliveries.some(
            (d) =>
              d.sessionId === session.id &&
              (d.rootId ||
                (d.runtimePostAttempted &&
                  !d.acceptedEventId &&
                  ["sending", "failed"].includes(d.state))),
          )
        )
          continue;
        this.failedSessionReads.delete(session.id);
        // Durable cursor resumes after restart; do not filter out causal thread-result joins.
        for (let page = 0; page < 10; page++) {
          let data: { events: RuntimeEvent[] };
          try {
            data = z
              .object({ events: z.array(eventSchema) })
              .parse(
                await this.observedRead(
                  "session-events",
                  `/api/sessions/${session.id}/events?after_sequence=${session.cursor}&limit=100`,
                ),
              );
          } catch (error) {
            // A single Session delta timeout does not disprove a successful
            // Runtime health read or erase independently read current work.
            // Keep its original durable cursor and retry only that read later.
            this.rememberReadFailure("session-events", error);
            try {
              this.host.reportFailure?.("runtime.session-events", error);
            } catch {}
            if (
              error instanceof UpstreamError &&
              [401, 403].includes(error.status)
            )
              throw error;
            this.failedSessionReads.add(session.id);
            break;
          }
          const previousCursor = session.cursor;
          for (const event of data.events.sort(
            (a, b) => a.sequence - b.sequence,
          )) {
            if (event.sequence <= session.cursor) continue;
            if (
              terminal.has(event.topic) ||
              event.topic.startsWith("objective/") ||
              [
                "runtime/thread_cancelled",
                "runtime/thread_completed",
                "runtime/thread_failed",
                "runtime/thread_terminal",
                "chat/thread_terminal",
              ].includes(event.topic)
            ) {
              const contextId = this.contextId(session.projectId);
              this.activityHistoryVersion++;
              this.activityHistoryDirty.set(
                contextId,
                (this.activityHistoryDirty.get(contextId) ?? 0) + 1,
              );
            }
            if (
              payloadString(event, "session_id") &&
              payloadString(event, "session_id") !== session.id
            )
              throw new Error("Runtime 返回了不属于当前会话的事件。");
            if (runtimeHintReadPlan(event.topic).activity)
              activityHintSessions.add(session.id);
            if (event.topic === "runtime/thread_cancelled") {
              const root = payloadString(event, "root_turn_id");
              if (root) this.queueRootCancellationChecks(session.id, root);
            }
            // Ingress atomically transfers still-thinking DialogueTurn inputs
            // to the new turn. That transition need not emit chat/cancelled,
            // nor does a cold maintenance handoff have a model future to emit
            // a cancelled attempt. A new committed input only queues exact,
            // authorized root reads; it is not itself a cancellation receipt.
            if (event.topic === "chat/user_message") {
              const clientMessageId = payloadString(event, "client_message_id");
              if (clientMessageId) {
                const matched = this.findDeliveryByInputId(clientMessageId);
                if (
                  matched &&
                  matched.sessionId === session.id &&
                  !matched.rootId &&
                  !matched.acceptedEventId &&
                  matched.platformSource
                ) {
                  this.reconcileAcceptedDelivery(matched, event.id);
                }
              }
              this.queueRootCancellationChecks(session.id);
            }
            if (
              terminal.has(event.topic) ||
              ["runtime/thread_result", "chat/progress"].includes(event.topic)
            )
              session.events.push(event);
            session.cursor = event.sequence;
          }
          if (session.cursor > previousCursor)
            this.executionObserver?.acknowledge(session.id, session.cursor);
          if (data.events.length < 100) break;
          if (page === 9) {
            // A durable delivery cursor can have a larger *missed* gap after
            // restart. Yield this bounded pass, then continue only that gap;
            // do not rely on a healthy periodic scanner to finish recovery.
            this.reconcilePending = true;
            this.reconcileSessions?.add(session.id);
          }
        }
        const scopedDeliveries = currentDeliveries.filter(
          (delivery) => delivery.sessionId === session.id && delivery.rootId,
        );
        for (const event of session.events) {
          if (event.topic !== "runtime/thread_result") continue;
          const root = payloadString(event, "root_turn_id");
          const thread = payloadString(event, "thread_id");
          if (!root || !thread) continue;
          for (const delivery of scopedDeliveries)
            if (
              delivery.rootId === root &&
              !delivery.causalThreadIds.includes(thread)
            ) {
              delivery.causalThreadIds.push(thread);
              this.markDeliveryDirty(delivery);
            }
        }
        const causalEvents = [
          ...causalThreadEvents(scopedDeliveries),
          ...session.events,
        ];
        const attribute = sessionDeliveryAttribution(
          session.id,
          scopedDeliveries,
          causalEvents,
        );
        for (const event of session.events) {
          if (
            ![
              "chat/reply",
              "chat/outbound_message",
              "chat/progress",
              "chat/runtime_error",
              "session/io_state",
              "runtime/response_protocol_fused",
            ].includes(event.topic) ||
            !(
              payloadString(event, "text") ??
              payloadString(event, "error") ??
              payloadString(event, "message")
            )
          )
            continue;
          const delivery = attribute(event);
          if (delivery) this.rememberDiscussionReply(delivery, event);
          if (
            delivery?.platformSource &&
            (!delivery.lastActivityAt ||
              delivery.lastActivityAt < event.timestamp)
          ) {
            delivery.lastActivityAt = event.timestamp;
            this.markDeliveryDirty(delivery);
          }
        }
        const running = currentDeliveries.filter(
          (d) =>
            d.sessionId === session.id && d.rootId && d.state === "running",
        );
        const results = running.length
          ? terminalResultsByRoot(
              causalEvents,
              new Set(running.map((delivery) => delivery.rootId!)),
            )
          : new Map<string, RuntimeEvent>();
        for (const delivery of running) {
          const result = results.get(delivery.rootId!);
          if (!result) continue;
          delivery.cancelRequested = false;
          delivery.state =
            ["chat/cancelled", "runtime/dialogue_interrupted"].includes(result.topic)
              ? "cancelled"
              : [
                    "chat/runtime_error",
                    "session/io_state",
                    "runtime/response_protocol_fused",
                  ].includes(result.topic)
                ? "failed"
                : "completed";
          delivery.error =
            delivery.state === "failed"
              ? (payloadString(result, "error") ??
                payloadString(result, "message") ??
                payloadString(result, "reason") ??
                "本次执行未完成。")
              : null;
          this.markDeliveryDirty(delivery);
          this.capturePostTurnCheckpointsForDelivery(delivery);
        }
      }
      await this.processRootCancellationChecks();
      const activityOwners = new Set(
        this.activeSessions()
          .filter((session) => {
            const loaded = this.activityPublishedScopes.has(
              this.contextId(session.projectId),
            );
            const live = currentDeliveries.some(
              (delivery) =>
                delivery.sessionId === session.id &&
                ["queued", "sending", "running"].includes(delivery.state),
            );
            return changedSessions
              ? activityHintSessions.has(session.id)
              : loaded || live || activityHintSessions.has(session.id);
          })
          .map((session) => session.id),
      );
      if (activityOwners.size)
        await this.refreshActivity(false, activityOwners);
      if (!changedSessions || attentionHintPending)
        await this.refreshAttention();
      if (publishExecutionChange || harnessesChanged)
        this.publishWorkspaceChange(harnessesChanged);
    } catch (error) {
      try {
        this.host.reportFailure?.("runtime.reconcile", error);
      } catch {
        // Preserve the original failure and all delivery/receipt semantics.
      }
      this.state.connected = false;
      this.state.error =
        error instanceof UpstreamError
          ? error.message
          : "暂时无法连接 Morphz，正在重连；消息和执行状态已保留。";
    } finally {
      // Only failed transport / unconfirmed queued capabilities need retry.
      // Successful idle state has no timer and performs no background reads.
      clearTimeout(this.retryTimer);
      const retryAll =
        !this.state.connected ||
        this.activeDeliveries().some(
          (d) => d.state === "queued" && !d.platformHeld,
        );
      const retrySessions = new Set(
        this.activeSessions()
          .filter((session) => this.failedSessionReads.has(session.id))
          .map((session) => session.id),
      );
      if (this.started && !this.stopped && (retryAll || retrySessions.size)) {
        this.retryTimer = setTimeout(
          () => {
            this.retryTimer = undefined;
            void this.reconcile(retryAll ? undefined : retrySessions);
          },
          runtimeReconnectDelayMs(this.retryAttempts++),
        );
        this.retryTimer.unref?.();
      } else this.retryAttempts = 0;
      try {
        this.save();
      } finally {
        this.busy = false;
        this.busyCompletion = null;
        complete();
      }
    }
  }

  private assertMonitorAdmin(access: AccessContext, active: () => void) {
    active();
    if (!this.config.url || !this.config.token) {
      throw new UpstreamError(503, "智能体尚未连接。");
    }
    if (
      this.isTeamWorkspace ||
      (this.usesTrustedGateway && !this.config.operatorToken) ||
      access.principalId !== localAccess.principalId
    ) {
      throw new DomainError("forbidden", "活动监视器仅对本机工作空间管理员可用。");
    }
  }

  private async monitorAdminFetchJson<T>(
    path: string,
    init?: RequestInit,
    signal?: AbortSignal,
  ): Promise<T> {
    const authToken = this.usesTrustedGateway
      ? this.config.operatorToken!
      : this.config.token;
    const timeoutSignal = AbortSignal.timeout(10000);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    let res: Response;
    try {
      res = await this.runtimeFetch(`${this.config.url}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${authToken}`,
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
        redirect: "error",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new UpstreamError(503, "暂时无法读取智能体运行状态。");
    }
    if (res.status === 401 || res.status === 403) {
      throw new DomainError("forbidden", "当前凭据无权读取活动监视器数据。");
    }
    if (res.status === 404) {
      throw new DomainError("not_found", "目标运行对象不存在或已结束。");
    }
    if (!res.ok) {
      throw new UpstreamError(res.status);
    }
    return (await res.json()) as T;
  }

  async readMonitorSnapshot(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<MonitorSnapshot> {
    const request = monitorReadRequestSchema.parse(raw);
    this.assertMonitorAdmin(access, active);
    const contextId = request.projectId
      ? this.contextId(request.projectId)
      : `mw-context-${this.config.namespace}`;
    const encodedCtx = encodeURIComponent(contextId);
    if (request.tab === "request-note") {
      const sessionId = request.sessionId!;
      const usageEventId = request.usageEventId!;
      const note = await readRequestNote({ contextId, sessionId, usageEventId }, async (id) => {
        this.assertMonitorAdmin(access, active);
        signal?.throwIfAborted();
        try {
          const rawEvent = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(id)}`,
            "GET", undefined, access, undefined, "json", true,
          );
          return z.object({ event: eventSchema, input_event: eventSchema.nullish() }).parse(rawEvent);
        } catch (error) {
          if (error instanceof UpstreamError && error.status === 404) return null;
          throw error;
        }
      });
      signal?.throwIfAborted();
      this.assertMonitorAdmin(access, active);
      return note;
    }
    if (request.tab === "thread-cache") {
      const threadId = request.threadId!;
      const usage = threadCacheUsageSchema.parse(
        await this.monitorAdminFetchJson(
          "/api/admin/contexts/" + encodedCtx + "/threads/" +
            encodeURIComponent(threadId) + "/cache-usage",
          undefined,
          signal,
        ),
      );
      this.assertMonitorAdmin(access, active);
      return {
        tab: "thread-cache",
        contextId,
        threadId,
        totals: monitorCacheTotals({
          attempts: usage.attempts,
          inputTokens: usage.input_tokens,
          reportedAttempts: usage.reported_attempts,
          reportedInputTokens: usage.reported_input_tokens,
          hitAttempts: usage.hit_attempts,
          hitInputTokens: usage.hit_input_tokens,
          cachedInputTokens: usage.cached_input_tokens,
        }),
      };
    }
    let selectedSessionId: string | null = null;
    if (request.conversationId && (request.tab === "processes" || request.tab === "context")) {
      for (const [sid, binding] of Object.entries(this.state.sessions)) {
        if (request.projectId && binding.projectId !== request.projectId) {
          continue;
        }
        if (
          binding.conversationId === request.conversationId ||
          (!binding.conversationId &&
            request.projectId &&
            request.conversationId === request.projectId)
        ) {
          selectedSessionId = sid;
          break;
        }
      }
    }
    const budgetPath = selectedSessionId
      ? `/api/admin/contexts/${encodedCtx}/token-budget?session_id=${encodeURIComponent(selectedSessionId)}`
      : `/api/admin/contexts/${encodedCtx}/token-budget`;
    const nowIso = new Date().toISOString();

    if (request.tab === "cockpit") {
      const [processes, context, tokens] = await Promise.all([
        this.readMonitorSnapshot(
          {
            tab: "processes",
            ...(request.projectId ? { projectId: request.projectId } : {}),
            ...(request.conversationId ? { conversationId: request.conversationId } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          access,
          active,
          signal,
        ) as Promise<MonitorProcessesSnapshot>,
        this.readMonitorSnapshot(
          {
            tab: "context",
            ...(request.projectId ? { projectId: request.projectId } : {}),
            ...(request.conversationId ? { conversationId: request.conversationId } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          access,
          active,
          signal,
        ) as Promise<MonitorContextSnapshot>,
        this.readMonitorSnapshot(
          {
            tab: "tokens",
            ...(request.projectId ? { projectId: request.projectId } : {}),
            ...(request.conversationId ? { conversationId: request.conversationId } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          access,
          active,
          signal,
        ) as Promise<MonitorTokensSnapshot>,
      ]);
      const cockpit: MonitorCockpitSnapshot = {
        tab: "cockpit",
        generatedAt: nowIso,
        contextId,
        processes,
        context,
        tokens,
      };
      return cockpit;
    }

    if (request.tab === "processes") {
      const limit = request.limit ?? 25;
      const [schedRaw, activationsRaw, jobsRaw, delegationsRaw, budgetRaw] =
        await Promise.all([
          this.monitorAdminFetchJson<Record<string, unknown>>(
            `/api/admin/contexts/${encodedCtx}/scheduler?limit=${limit}&include_job_details=false`,
            undefined,
            signal,
          ),
          this.monitorAdminFetchJson<Record<string, unknown>>(
            `/api/admin/contexts/${encodedCtx}/activations?limit=${limit}`,
            undefined,
            signal,
          ),
          this.monitorAdminFetchJson<Record<string, unknown>>(
            `/api/execution-jobs?limit=${limit}`,
            undefined,
            signal,
          ),
          this.monitorAdminFetchJson<Record<string, unknown>>(
            `/api/admin/delegations?context_id=${encodedCtx}&limit=${limit}`,
            undefined,
            signal,
          ),
          this.monitorAdminFetchJson<Record<string, unknown>>(
            budgetPath,
            undefined,
            signal,
          ).catch(() => null),
        ]);

      const optNum = (v: unknown) =>
        typeof v === "number" && Number.isFinite(v) ? v : null;
      const num = (v: unknown, fallback = 0) =>
        typeof v === "number" && Number.isFinite(v) ? v : fallback;
      const str = (v: unknown) =>
        typeof v === "string" && v.length > 0 ? v : null;
      const bool = (v: unknown) => v === true;
      const rec = (v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : {};
      const arr = (v: unknown) => (Array.isArray(v) ? v : []);
      const numRecord = (v: unknown): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const [k, val] of Object.entries(rec(v))) {
          if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
        }
        return out;
      };

      const rawSchedules = arr(schedRaw.schedules).slice(0, limit);
      type RejectedScheduleInfo = {
        reason: string | null;
        message: string | null;
        timestamp: string | null;
      };
      const rejectedByExact = new Map<string, RejectedScheduleInfo>();
      const rejectedBySchedule = new Map<string, RejectedScheduleInfo>();
      if (rawSchedules.length > 0) {
        const rejectedEventsRaw = await this.monitorAdminFetchJson<
          Record<string, unknown>
        >(
          `/api/admin/contexts/${encodedCtx}/events?topic=${encodeURIComponent("runtime/schedule_rejected")}&limit=${Math.min(50, Math.max(limit, 25))}`,
          undefined,
          signal,
        ).catch(() => null);
        for (const rawEv of arr(rejectedEventsRaw?.events)) {
          const ev = rec(rawEv);
          const payload = rec(ev.payload);
          const scheduleId = str(payload.schedule_id);
          if (!scheduleId) continue;
          const rev = optNum(payload.schedule_revision);
          const info: RejectedScheduleInfo = {
            reason: str(payload.reason),
            message: str(payload.message),
            timestamp: str(ev.timestamp),
          };
          if (rev !== null && !rejectedByExact.has(`${scheduleId}:${rev}`)) {
            rejectedByExact.set(`${scheduleId}:${rev}`, info);
          }
          if (!rejectedBySchedule.has(scheduleId)) {
            rejectedBySchedule.set(scheduleId, info);
          }
        }
      }

      const summary = rec(schedRaw.summary);
      const admission = rec(schedRaw.admission);
      const mp = rec(schedRaw.model_provider);
      const ew = rec(schedRaw.event_writer);
      const cc = rec(schedRaw.context_capacity);
      const bounds = rec(schedRaw.detail_bounds);

      const threadIdByRootTurnId = new Map<string, string>();
      const threadIdByActivationId = new Map<string, string>();
      const seenThreadIds = new Set<string>();
      const threads: MonitorThreadItem[] = [];
      for (const [idx, item] of arr(schedRaw.threads)
        .slice(0, limit)
        .entries()) {
        const r = rec(item);
        const t = rec(r.thread);
        const ann = rec(r.response_annotations);
        const id =
          str(t.id) ?? str(r.id) ?? str(r.thread_id) ?? `thread-${idx}`;
        const rootTurnId = str(t.root_turn_id) ?? str(r.root_turn_id);
        if (rootTurnId) threadIdByRootTurnId.set(rootTurnId, id);
        for (const rawAct of arr(r.activations)) {
          const actWrap = rec(rawAct);
          const actInner = rec(actWrap.activation);
          const actId = str(actInner.id) ?? str(actWrap.id);
          if (actId) threadIdByActivationId.set(actId, id);
        }
        if (seenThreadIds.has(id)) continue;
        seenThreadIds.add(id);
        const lifecycle = str(t.lifecycle) ?? str(t.status) ?? str(r.status);
        const phase = str(r.phase);
        const status =
          lifecycle && lifecycle !== "open"
            ? lifecycle
            : (phase ?? lifecycle ?? "open");
        const execModel = rec(r.execution_model);
        const threadModel =
          str(execModel.model) ??
          str(execModel.requested_alias) ??
          str(t.model_alias) ??
          str(r.model);
        const monitorIntent = activityIntentTitle(str(r.intent));
        threads.push({
          id,
          sessionId: str(t.session_id) ?? str(r.session_id),
          title:
            str(ann.title) ??
            str(r.title) ??
            (monitorIntent || undefined) ??
            str(t.title),
          status,
          kind: str(t.kind) ?? str(r.kind),
          model: threadModel,
          updatedAt: str(t.updated_at) ?? str(r.updated_at),
        });
      }

      const seenActivationIds = new Set<string>();
      const activations: MonitorActivationItem[] = [];
      for (const [idx, item] of arr(activationsRaw.activations)
        .slice(0, limit)
        .entries()) {
        const r = rec(item);
        const id =
          str(r.id) ?? str(r.activation_id) ?? `activation-${idx}`;
        if (seenActivationIds.has(id)) continue;
        seenActivationIds.add(id);
        const rootTurnId = str(r.root_turn_id);
        const threadId =
          str(r.thread_id) ??
          threadIdByActivationId.get(id) ??
          (rootTurnId ? (threadIdByRootTurnId.get(rootTurnId) ?? null) : null);
        activations.push({
          id,
          sessionId: str(r.session_id),
          threadId,
          status: str(r.status) ?? "unknown",
          priority: str(r.priority),
          className:
            str(r.class) ?? str(r.class_name) ?? str(r.activation_class),
          createdAt: str(r.created_at),
          updatedAt: str(r.updated_at),
        });
      }

      const seenObjectiveIds = new Set<string>();
      const objectives: MonitorObjectiveItem[] = [];
      for (const [idx, item] of arr(schedRaw.objectives)
        .slice(0, limit)
        .entries()) {
        const r = rec(item);
        const o = rec(r.objective);
        const id = str(o.id) ?? str(r.id) ?? `objective-${idx}`;
        if (seenObjectiveIds.has(id)) continue;
        seenObjectiveIds.add(id);
        const status = str(o.status) ?? str(r.status) ?? "active";
        const readinessObj = rec(r.readiness);
        const innerReadinessObj = rec(o.readiness);
        const readiness =
          str(readinessObj.state) ??
          str(r.readiness) ??
          str(innerReadinessObj.state) ??
          str(o.readiness);
        const sourceObj = rec(r.source);
        objectives.push({
          id,
          title:
            str(o.stated_objective) ??
            str(o.title) ??
            str(r.title) ??
            "(未命名目标)",
          status,
          readiness,
          sessionId:
            str(o.delivery_session_id) ??
            str(o.coordinator_session_id) ??
            str(sourceObj.session_id) ??
            str(r.session_id),
          model: str(o.model_alias) ?? str(r.model),
          updatedAt: str(o.updated_at) ?? str(r.updated_at),
          canPause: status === "active" || status === "running",
          canResume: status === "paused",
        });
      }

      const schedules: MonitorScheduleItem[] = rawSchedules.map((item) => {
        const r = rec(item);
        const id = str(r.id) ?? "schedule";
        const status = str(r.status) ?? "queued";
        const revision = optNum(r.revision);
        const rejected =
          status === "queued"
            ? ((revision !== null
                ? rejectedByExact.get(`${id}:${revision}`)
                : undefined) ?? rejectedBySchedule.get(id))
            : undefined;
        const effectiveStatus = rejected ? "rejected" : status;
        const rejectionMessage = rejected
          ? rejected.reason === "target_thread_terminal"
            ? "原任务线程已结束，一次性计划无法派发，不会再自动调度"
            : (rejected.message ?? "计划派发已被拒绝，不会再自动调度")
          : null;
        return {
          id,
          revision,
          threadId: str(r.thread_id),
          intent: str(r.intent) ?? "(未命名计划)",
          status,
          effectiveStatus,
          rejectionReason: rejected?.reason ?? null,
          rejectionMessage,
          rejectedAt: rejected?.timestamp ?? null,
          canCancel: status === "queued" || status === "paused",
          notBefore: str(r.not_before),
          intervalSeconds:
            typeof r.interval_seconds === "number" ? r.interval_seconds : null,
          updatedAt: str(r.updated_at),
        };
      });
      const rejectedSchedules = schedules.filter(
        (s) => s.effectiveStatus === "rejected",
      ).length;

      const rawJobs = arr(jobsRaw.jobs);
      const jobs: MonitorExecutionJobItem[] = rawJobs
        .slice(0, limit)
        .map((item, idx) => {
          const r = rec(item);
          const status = str(r.status) ?? "queued";
          return {
            id: str(r.id) ?? str(r.job_id) ?? `job-${idx}`,
            kind:
              str(r.tool_name) ??
              str(r.kind) ??
              str(r.command_kind) ??
              "execution",
            status,
            targetId: str(r.target_id),
            sessionId: str(r.session_id),
            updatedAt: str(r.updated_at) ?? str(r.created_at),
            canCancel: ["queued", "running", "claimed", "waiting_approval"].includes(
              status,
            ),
          };
        });

      const rawDelegations = arr(delegationsRaw.delegations);
      const delegations: MonitorDelegationItem[] = rawDelegations
        .slice(0, limit)
        .map((item, idx) => {
          const r = rec(item);
          const status = str(r.status) ?? "running";
          return {
            id: str(r.id) ?? str(r.delegation_id) ?? `delegation-${idx}`,
            title: str(r.task) ?? str(r.title) ?? str(r.agent_id),
            status,
            childContextId: str(r.child_context_id),
            updatedAt: str(r.updated_at) ?? str(r.created_at),
            canCancel: ["queued", "running"].includes(status),
          };
        });

      const pendingApprovals: MonitorApprovalItem[] = arr(
        schedRaw.pending_approvals,
      )
        .slice(0, limit)
        .map((item, idx) => {
          const r = rec(item);
          const a = rec(r.approval);
          const action = rec(a.action);
          return {
            id:
              str(a.id) ??
              str(r.id) ??
              str(r.approval_id) ??
              `approval-${idx}`,
            kind: str(action.kind) ?? str(r.kind),
            toolName: str(r.tool_name),
            status: str(a.status) ?? str(r.status) ?? "pending",
            sessionId: str(r.session_id),
            createdAt: str(a.created_at) ?? str(r.created_at),
          };
        });

      const invariantViolations = arr(schedRaw.invariant_violations).map((v) =>
        formatMonitorInvariantViolation(v),
      );

      const sessionModelById = new Map<string, string>();
      let latestSessionModel: string | null = null;
      let latestSessionTs = -Infinity;
      for (const rawSession of arr(schedRaw.sessions)) {
        const s = rec(rawSession);
        const sid = str(s.id);
        const sModel = str(s.model_alias);
        if (sid && sModel) {
          sessionModelById.set(sid, sModel);
          const ts = Date.parse(str(s.updated_at) ?? str(s.created_at) ?? "");
          const score = Number.isFinite(ts) ? ts : 0;
          if (latestSessionModel === null || score >= latestSessionTs) {
            latestSessionTs = score;
            latestSessionModel = sModel;
          }
        }
      }
      const activeThreadModel =
        threads.find(
          (th) =>
            th.model &&
            ["running", "open", "queued", "runnable", "waiting"].includes(
              th.status.toLowerCase(),
            ),
        )?.model ?? null;
      const selectedSessionModel = selectedSessionId
        ? (sessionModelById.get(selectedSessionId) ?? null)
        : null;
      const resolvedProcessModel =
        activeThreadModel ??
        selectedSessionModel ??
        (selectedSessionId
          ? str(budgetRaw?.model)
          : (latestSessionModel ?? str(budgetRaw?.model))) ??
        this.state.model ??
        null;

      const snapshot: MonitorProcessesSnapshot = {
        tab: "processes",
        generatedAt: str(schedRaw.generated_at) ?? nowIso,
        contextId,
        model: resolvedProcessModel,
        provider: str(budgetRaw?.provider),
        summary: {
          openThreads: num(summary.open_threads),
          pendingSignals: num(summary.pending_signals),
          queuedActivations: num(summary.queued_activations),
          runningActivations: num(summary.running_activations),
          activeJobs: num(summary.active_jobs),
          waitingApprovalJobs: num(summary.waiting_approval_jobs),
          pendingApprovals: num(summary.pending_approvals),
          activeSchedules: Math.max(
            0,
            num(summary.active_schedules) - rejectedSchedules,
          ),
          rejectedSchedules,
          deferredActivations: num(summary.deferred_activations),
          runnableObjectives: num(summary.runnable_objectives),
          waitingObjectives: num(summary.waiting_objectives),
          invariantViolations: num(summary.invariant_violations),
        },
        admission: {
          totalSlots: num(admission.total_slots),
          dialogueDeliverySlots: num(admission.dialogue_delivery_slots),
          maxQueued: num(admission.max_queued),
          queuedCount: arr(admission.queued_activation_ids).length,
          inFlightCount: arr(admission.in_flight_activation_ids).length,
          suspendedCount: arr(admission.suspended_activation_ids).length,
          waiterCount: num(admission.waiter_count),
          contextInFlight: num(admission.context_in_flight),
          contextDeferred: num(admission.context_deferred),
          queuedByClass: numRecord(admission.queued_by_class),
          inFlightByClass: numRecord(admission.in_flight_by_class),
        },
        modelProvider: {
          maxInFlight: num(mp.max_in_flight),
          queued: num(mp.queued),
          inFlight: num(mp.in_flight),
          acquiredTotal: num(mp.acquired_total),
        },
        eventWriter: {
          queueDepth: num(ew.queue_depth),
          committedEvents: num(ew.committed_events),
          committedBatches: num(ew.committed_batches),
          failedBatches: num(ew.failed_batches),
          contentionRetries: num(ew.contention_retries),
          largestBatch: num(ew.largest_batch),
        },
        contextCapacity: {
          contextTransactionsTotal: num(cc.context_transactions_total),
          contextCommitsTotal: num(cc.context_commits_total),
          contextTxConflictsTotal: num(cc.context_tx_conflicts_total),
          contextTxAutoRebasesTotal: num(cc.context_tx_auto_rebases_total),
          contextCommitLatencyMicrosMax: num(
            cc.context_commit_latency_micros_max,
          ),
          mindProjectionLoadsTotal: num(cc.mind_projection_loads_total),
          mindProjectionLoadLatencyMicrosMax: num(
            cc.mind_projection_load_latency_micros_max,
          ),
          contextEncodingsTotal: num(cc.context_encodings_total),
          eventsScannedTotal: num(cc.events_scanned_total),
        },
        activations,
        threads,
        objectives,
        schedules,
        jobs,
        delegations,
        pendingApprovals,
        invariantViolations,
        bounds: {
          limit,
          hasMoreThreads: bool(bounds.has_more_threads),
          hasMoreObjectives: bool(bounds.has_more_objectives),
          hasMoreSchedules: bool(bounds.has_more_schedules),
          hasMoreActivations:
            bool(bounds.has_more_activations) || bool(activationsRaw.has_more),
          hasMoreJobs: bool(bounds.has_more_jobs) || bool(jobsRaw.has_more),
          hasMoreApprovals: bool(bounds.has_more_approvals),
          hasMoreDelegations: bool(delegationsRaw.has_more),
        },
      };
      return snapshot;
    }

    if (request.tab === "context") {
      const limit = request.limit ?? 30;
      const workingSetPath = selectedSessionId
        ? `/api/admin/contexts/${encodedCtx}/working-set?limit=${limit}&session_id=${encodeURIComponent(selectedSessionId)}`
        : `/api/admin/contexts/${encodedCtx}/working-set?limit=${limit}`;
      const [budgetRaw, wsRaw] = await Promise.all([
        this.monitorAdminFetchJson<Record<string, unknown>>(
          budgetPath,
          undefined,
          signal,
        ),
        this.monitorAdminFetchJson<Record<string, unknown>>(
          workingSetPath,
          undefined,
          signal,
        ),
      ]);
      const optNum = (v: unknown) =>
        typeof v === "number" && Number.isFinite(v) ? v : null;
      const num = (v: unknown, fallback = 0) =>
        typeof v === "number" && Number.isFinite(v) ? v : fallback;
      const str = (v: unknown) =>
        typeof v === "string" && v.length > 0 ? v : null;
      const rec = (v: unknown) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : {};
      const arr = (v: unknown) => (Array.isArray(v) ? v : []);

      const pressure = rec(wsRaw.pressure);
      const ws = rec(wsRaw.working_set);
      const excluded = rec(ws.excluded);
      const rawSessionDirectory = arr(wsRaw.session_directory).slice(0, limit);
      const sessionTitleTargets = rawSessionDirectory
        .map((entry) => {
          const sid = str(rec(rec(entry).session).id);
          const binding = sid ? this.state.sessions[sid] : undefined;
          return binding
            ? {
                projectId: binding.projectId,
                conversationId: binding.conversationId,
              }
            : null;
        })
        .filter((t): t is NonNullable<typeof t> => t !== null);
      const resolvedTitleMap =
        await this.resolveSessionTitlesMap(sessionTitleTargets);
      const healTitles: Array<[string, string]> = [];
      const sessions: MonitorMountedSession[] = rawSessionDirectory.map(
        (entry) => {
          const r = rec(entry);
          const s = rec(r.session);
          const id = str(s.id) ?? "session";
          const rawTitle = str(s.title) ?? id ?? "未命名会话";
          const binding = this.state.sessions[id];
          const mappedTitle = binding
            ? resolvedTitleMap.get(
                `${binding.projectId}:${binding.conversationId ?? binding.projectId}`,
              )
            : undefined;
          const displayTitle = mappedTitle ?? rawTitle;
          if (
            mappedTitle &&
            rawTitle !== mappedTitle &&
            !signal?.aborted &&
            this.syncedSessionTitles.get(id) !== mappedTitle
          ) {
            healTitles.push([id, mappedTitle]);
          }
          return {
            id,
            title: displayTitle,
            status: str(s.status) ?? "active",
            projection: str(r.projection) ?? "full",
            contextSharing: str(s.context_sharing),
            permissionMode: str(s.permission_mode),
            principalIds: arr(r.principal_ids).filter(
              (p): p is string => typeof p === "string",
            ),
            lastActivityAt: str(s.last_activity_at) ?? str(s.updated_at),
          };
        },
      );
      if (healTitles.length > 0) {
        await Promise.all(
          healTitles
            .slice(0, 20)
            .map(([sid, nextTitle]) =>
              this.patchRuntimeSessionTitle(sid, nextTitle).catch(() => {}),
            ),
        );
      }

      const effectiveSessionId =
        selectedSessionId ?? str(wsRaw.active_session_id);
      const budgetModel = str(budgetRaw.model);
      const rawTokenScope = str(pressure.token_scope);
      const rawTokenAccuracy = str(pressure.token_accuracy);
      const rawEstimatedTokens = optNum(pressure.estimated_tokens);
      const needsAuthoritativeUsage =
        Boolean(effectiveSessionId && budgetModel) &&
        (rawTokenScope === "context-components" ||
          rawTokenAccuracy !== "exact" ||
          rawEstimatedTokens === null);
      let resolvedTokens = rawEstimatedTokens;
      let resolvedAccuracy = rawTokenAccuracy;
      let resolvedModel = str(pressure.token_model);
      let resolvedLevel = str(pressure.level) ?? "normal";
      if (needsAuthoritativeUsage && effectiveSessionId && budgetModel) {
        const [eventsRaw, recordsRaw] = await Promise.all([
          this.monitorAdminFetchJson<Record<string, unknown>>(
            attemptMeasurementsPath(contextId, effectiveSessionId),
            undefined,
            signal,
          ).catch(() => ({ events: [] })),
          this.monitorAdminFetchJson<Record<string, unknown>>(
            usageRecordsPath(contextId, effectiveSessionId),
            undefined,
            signal,
          ).catch(() => ({ records: [] })),
        ]);
        const usage = latestContextUsage(
          contextUsageSnapshot(
            arr(eventsRaw.events).slice(0, contextUsagePageSize),
            arr(recordsRaw.records).slice(0, contextUsagePageSize),
          ),
          { contextId, sessionId: effectiveSessionId, model: budgetModel },
        );
        if (usage) {
          resolvedTokens = usage.inputTokens;
          resolvedAccuracy = usage.accuracy;
          resolvedModel = usage.physicalModel;
          const hard = optNum(budgetRaw.effective_hard_token_limit);
          const soft = optNum(budgetRaw.soft_token_limit);
          const reserve = optNum(budgetRaw.maintenance_reserve_tokens) ?? 0;
          if (hard !== null && hard > 0) {
            const criticalAt = Math.max(0, hard - reserve);
            const noticeAt = soft !== null ? Math.floor((soft * 3) / 4) : null;
            resolvedLevel =
              resolvedTokens >= criticalAt
                ? "critical"
                : soft !== null && resolvedTokens >= soft
                  ? "warning"
                  : noticeAt !== null && resolvedTokens >= noticeAt
                    ? "notice"
                    : "normal";
          }
        }
      }

      const snapshot: MonitorContextSnapshot = {
        tab: "context",
        generatedAt: nowIso,
        contextId,
        contextVersion: optNum(wsRaw.context_version),
        activeSessionId: str(wsRaw.active_session_id),
        budget: {
          effectiveHardLimit: optNum(budgetRaw.effective_hard_token_limit),
          softLimit: optNum(budgetRaw.soft_token_limit),
          criticalLimit: optNum(budgetRaw.critical_token_limit),
          maintenanceReserve: optNum(budgetRaw.maintenance_reserve_tokens),
          windowTokens: optNum(budgetRaw.physical_context_window_tokens),
          outputTokens: optNum(budgetRaw.max_output_tokens),
          physicalInputTokens: optNum(budgetRaw.physical_prompt_token_limit),
          provider: str(budgetRaw.provider),
          model: str(budgetRaw.model),
          capacitySource: str(budgetRaw.capacity_source),
        },
        pressure: {
          estimatedTokens: resolvedTokens,
          level: resolvedLevel,
          activeFrames: num(pressure.active_frames),
          activeObservations: num(pressure.active_observations),
          tokenAccuracy: resolvedAccuracy,
          tokenModel: resolvedModel,
        },
        workingSet: {
          activeWindowSecs: optNum(ws.active_window_secs),
          maxSessions: optNum(ws.max_sessions),
          fullSessionCount: arr(ws.full_session_ids).length,
          metadataOnlySessionCount: arr(ws.metadata_only_session_ids).length,
          excluded: {
            archived: num(excluded.archived),
            isolated: num(excluded.isolated),
            outsideWindow: num(excluded.outside_window),
            overCount: num(excluded.over_count),
            retired: num(excluded.retired),
            tokenBudget: num(excluded.token_budget),
          },
        },
        sessions,
      };
      return snapshot;
    }

    // Tab === "tokens"
    const limit = request.limit ?? 30;
    const rec = (v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {};
    const num = (v: unknown, fallback = 0) =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    const optNum = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const str = (v: unknown) =>
      typeof v === "string" && v.length > 0 ? v : null;
    const arr = (v: unknown) => (Array.isArray(v) ? v : []);

    // Read the first and following pages from the same Context index. A
    // global provider window can be full of attempts from other Contexts.
    const before = request.beforeSequence;
    const [usagePage, turnsRaw] = await Promise.all([
      this.monitorAdminFetchJson<Record<string, unknown>>(
        `/api/admin/contexts/${encodedCtx}/model-usage?limit=${limit}${before === undefined ? "" : `&before_sequence=${before}`}`,
        undefined,
        signal,
      ),
      before === undefined
        ? this.monitorAdminFetchJson<Record<string, unknown>>(
            `/api/admin/observability/turns?limit=${limit}`,
            undefined,
            signal,
          ).catch(() => ({ turns: [] }))
        : { turns: [] },
    ]);
    const rawTurns = arr(turnsRaw.turns);
    const rawAttempts = arr(usagePage.records).filter(
      (item) => rec(item).context_id === contextId,
    );
    const nextBeforeSequence = optNum(usagePage.next_before_sequence);
    if (nextBeforeSequence !== null &&
        (!Number.isSafeInteger(nextBeforeSequence) || nextBeforeSequence < 1 ||
          (before !== undefined && nextBeforeSequence >= before))) {
      throw new Error("调用记录的分页位置无效，请刷新后重试。");
    }

    const attempts: MonitorTokenAttempt[] = rawAttempts
      .map((item) => {
        const r = rec(item);
        const usage = rec(r.usage);
        const binding = rec(r.model_binding);
        const costObj = r.cost && typeof r.cost === "object" ? rec(r.cost) : null;
        return {
          eventId: str(r.event_id) ?? str(r.attempt_id) ?? "attempt",
          sequence: num(r.sequence),
          timestamp: str(r.timestamp) ?? nowIso,
          sessionId: str(r.session_id),
          threadId: str(r.thread_id),
          activationId: str(r.activation_id),
          objectiveId: str(r.objective_id),
          model: str(r.model) ?? str(binding.physical_model) ?? "unknown",
          providerInstanceId: str(binding.provider_instance_id),
          inputTokens: num(usage.input_tokens),
          uncachedInputTokens: num(usage.uncached_input_tokens),
          cachedInputTokens: optNum(usage.cached_input_tokens),
          cacheWriteInputTokens: num(usage.cache_write_input_tokens),
          outputTokens: num(usage.output_tokens),
          reasoningTokens: num(usage.reasoning_tokens),
          totalTokens: num(usage.total_tokens),
          costUsd: costObj ? optNum(costObj.total_usd ?? costObj.usd) : optNum(r.cost),
        };
      })
      .sort((a, b) => b.sequence - a.sequence);

    const recentTurns: MonitorTurnTiming[] = rawTurns
      .filter((t) => {
        const ctx = str(rec(t).context_id);
        return !ctx || ctx === contextId;
      })
      .slice(0, limit)
      .map((t) => {
        const r = rec(t);
        const stages = arr(r.stages).map(rec);
        const stageMs = (name: string) => {
          const found = stages.find((s) => str(s.stage) === name);
          return found && typeof found.duration_micros === "number"
            ? Math.round(found.duration_micros / 100) / 10
            : null;
        };
        return {
          rootTurnId: str(r.root_turn_id) ?? str(r.trace_id) ?? "turn",
          sessionId: str(r.session_id),
          status: str(r.status) ?? "completed",
          startedAt: str(r.started_at) ?? nowIso,
          updatedAt: str(r.updated_at) ?? nowIso,
          admissionMs: stageMs("provider.admission"),
          requestMs: stageMs("provider.request"),
          streamMs: stageMs("provider.stream_completed"),
          stagesCount: stages.length,
        };
      });

    const median = (values: number[]) => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 1
        ? sorted[mid]!
        : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 10) / 10;
    };

    const requestMsValues = recentTurns
      .map((t) => t.requestMs)
      .filter((v): v is number => v !== null && v > 0);
    const streamMsValues = recentTurns
      .map((t) => t.streamMs)
      .filter((v): v is number => v !== null && v > 0);

    const matchedSpeeds: number[] = [];
    const usedTurnIds = new Set<string>();
    for (const attempt of attempts) {
      if (attempt.outputTokens <= 0) continue;
      const attemptMs = Date.parse(attempt.timestamp);
      if (!Number.isFinite(attemptMs)) continue;
      const match = recentTurns.find((turn) => {
        if (usedTurnIds.has(turn.rootTurnId)) return false;
        if (attempt.sessionId && turn.sessionId !== attempt.sessionId)
          return false;
        const streamMs = turn.streamMs ?? turn.requestMs;
        if (!streamMs || streamMs < 50) return false;
        const turnMs = Date.parse(turn.updatedAt);
        return Number.isFinite(turnMs) && Math.abs(turnMs - attemptMs) <= 30_000;
      });
      if (!match) continue;
      usedTurnIds.add(match.rootTurnId);
      const durationMs = (match.streamMs ?? match.requestMs)!;
      const tps = attempt.outputTokens / (durationMs / 1000);
      if (Number.isFinite(tps) && tps > 0) {
        matchedSpeeds.push(Math.round(tps * 10) / 10);
      }
    }

    const avgTokensPerSec =
      matchedSpeeds.length > 0
        ? Math.round(
            (matchedSpeeds.reduce((a, b) => a + b, 0) / matchedSpeeds.length) *
              10,
          ) / 10
        : null;

    const snapshot: MonitorTokensSnapshot = {
      tab: "tokens",
      generatedAt: nowIso,
      contextId,
      windowLimit: limit,
      hasMore: nextBeforeSequence !== null,
      nextBeforeSequence,
      ...summarizeMonitorAttempts(attempts),
      throughput: {
        measuredTurns: matchedSpeeds.length,
        avgTokensPerSec,
        latestTokensPerSec: matchedSpeeds[0] ?? null,
        medianRequestMs: median(requestMsValues),
        medianStreamMs: median(streamMsValues),
      },
      attempts,
      recentTurns,
    };
    return snapshot;
  }

  async controlMonitorTarget(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<MonitorControlReceipt> {
    const request = monitorControlRequestSchema.parse(raw);
    this.assertMonitorAdmin(access, active);
    const id = encodeURIComponent(request.targetId);
    const path =
      request.action === "objective-pause"
        ? `/api/objectives/${id}/pause`
        : request.action === "objective-resume"
          ? `/api/objectives/${id}/resume`
          : request.action === "job-cancel"
            ? `/api/execution-jobs/${id}/cancel`
            : request.action === "schedule-cancel"
              ? `/api/admin/schedules/${id}`
              : `/api/admin/delegations/${id}/cancel`;
    const body =
      request.action === "schedule-cancel"
        ? JSON.stringify({
            action: "cancel",
            expected_revision: request.expectedRevision ?? 1,
          })
        : "{}";
    await this.monitorAdminFetchJson<unknown>(
      path,
      { method: "POST", body },
      signal,
    );
    return {
      ok: true,
      action: request.action,
      targetId: request.targetId,
    };
  }

  private async cognitionAdminFetchJson<T>(
    path: string,
    init?: RequestInit,
    signal?: AbortSignal,
    timeoutMs = 15000,
  ): Promise<T> {
    const authToken = this.usesTrustedGateway
      ? this.config.operatorToken!
      : this.config.token;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    let res: Response;
    try {
      res = await this.runtimeFetch(`${this.config.url}${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${authToken}`,
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
        redirect: "error",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new UpstreamError(503, "暂时无法读取智能体认知状态。");
    }
    if (res.status === 401 || res.status === 403) {
      throw new DomainError("forbidden", "当前凭据无权查看或调整认知状态。");
    }
    if (res.status === 404) {
      throw new DomainError("not_found", "目标认知节点或会话不存在。");
    }
    if (res.status === 409) {
      throw new DomainError("conflict", "认知状态刚刚更新，正在同步最新版本，请重试。");
    }
    if (res.status === 400 || res.status === 422) {
      let detail = "请求参数无效。";
      try {
        const body = (await res.json()) as Record<string, unknown>;
        if (typeof body.error === "string" && body.error.trim()) detail = body.error.trim();
        else if (typeof body.message === "string" && body.message.trim()) detail = body.message.trim();
      } catch {
        // 忽略非 JSON 错误体
      }
      throw new DomainError("invalid", detail);
    }
    if (!res.ok) {
      throw new UpstreamError(res.status);
    }
    return (await res.json()) as T;
  }

  private async resolveCognitionSessionLabels(
    sessionIds: Iterable<string>,
    directoryTitles: Map<string, string>,
  ): Promise<Map<string, string>> {
    const unique = [...new Set([...sessionIds].filter((id) => id.length > 0))];
    const targets: Array<{ projectId: string; conversationId?: string }> = [];
    for (const sid of unique) {
      const binding = this.state.sessions[sid];
      if (binding) {
        targets.push({
          projectId: binding.projectId,
          conversationId: binding.conversationId,
        });
      }
    }
    const resolvedMap = await this.resolveSessionTitlesMap(targets);
    const result = new Map<string, string>();
    for (const sid of unique) {
      const binding = this.state.sessions[sid];
      const platformTitle = binding
        ? resolvedMap.get(
            `${binding.projectId}:${binding.conversationId ?? binding.projectId}`,
          )
        : undefined;
      const dirTitle = directoryTitles.get(sid);
      const cleanDirTitle =
        dirTitle && dirTitle !== "Morphz" && dirTitle !== sid ? dirTitle : undefined;
      result.set(
        sid,
        platformTitle ??
          cleanDirTitle ??
          (sid.length > 18 ? `${sid.slice(0, 14)}…` : sid),
      );
    }
    return result;
  }

  async readCognitionGraph(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<CognitionGraphSnapshot> {
    const request = cognitionReadRequestSchema.parse(raw ?? {});
    this.assertMonitorAdmin(access, active);
    const contextId = request.projectId
      ? this.contextId(request.projectId)
      : `mw-context-${this.config.namespace}`;
    const encodedCtx = encodeURIComponent(contextId);
    const limit = request.limit ?? 240;
    const nowIso = new Date().toISOString();

    const rec = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {};
    const str = (v: unknown): string | null =>
      typeof v === "string" && v.length > 0 ? v : null;
    const num = (v: unknown, fallback = 0): number =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    const optNum = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

    const [wsRaw, budgetRaw] = await Promise.all([
      this.cognitionAdminFetchJson<Record<string, unknown>>(
        `/api/admin/contexts/${encodedCtx}/working-set?limit=8`,
        undefined,
        signal,
      ),
      this.cognitionAdminFetchJson<Record<string, unknown>>(
        `/api/admin/contexts/${encodedCtx}/token-budget`,
        undefined,
        signal,
      ).catch(() => null),
    ]);

    const directoryTitles = new Map<string, string>();
    for (const entry of arr(wsRaw.session_directory)) {
      const r = rec(entry);
      const s = rec(r.session);
      const sid = str(s.id);
      const stitle = str(s.title);
      if (sid && stitle) directoryTitles.set(sid, stitle);
    }

    const activeSessionId =
      str(wsRaw.active_session_id) ??
      [...directoryTitles.keys()][0] ??
      null;
    const wsVersion = optNum(wsRaw.context_version);
    const pressureRaw = rec(wsRaw.pressure);
    const budget = rec(budgetRaw);

    const pressure = {
      estimatedTokens: optNum(pressureRaw.estimated_tokens),
      level: str(pressureRaw.level) ?? "normal",
      softLimit: optNum(budget.soft_token_limit),
      hardLimit: optNum(budget.effective_hard_token_limit),
    };

    if (!activeSessionId) {
      return {
        generatedAt: nowIso,
        contextId,
        activeSessionId: null,
        mindVersion: wsVersion ?? 0,
        cognitiveTick: 0,
        stats: {
          activeFrames: 0,
          protectedFrames: 0,
          retiringFrames: 0,
          retiredFrames: 0,
          messageObservations: 0,
          otherObservations: 0,
          totalRelations: 0,
          displayedNodes: 0,
          displayedEdges: 0,
          truncated: false,
          limit,
        },
        pressure,
        sessions: [],
        nodes: [],
        edges: [],
      };
    }

    let cached = this.cognitionGraphCache.get(contextId);
    if (!cached || wsVersion === null || cached.mindVersion !== wsVersion) {
      // 传入不带 principal_id 的 operatorToken，只读编译投影且不触发会话成员副作用；
      // 立即抽取精简图结构并丢弃 checkpoints 与 retired 明细及大观测正文以控制内存与传输体积。
      const ctxView = await this.cognitionAdminFetchJson<Record<string, unknown>>(
        `/api/sessions/${encodeURIComponent(activeSessionId)}/context`,
        undefined,
        signal,
        20000,
      );
      const state = rec(ctxView.state);
      const mindVersion = num(state.version, wsVersion ?? 0);
      const clock = rec(ctxView.cognitive_clock);
      const cognitiveTick = num(clock.tick, 0);

      const protectedSet = new Set(
        arr(state.protected).filter((id): id is string => typeof id === "string"),
      );
      const retiringRaw = rec(state.retiring);
      const retiringReasons = new Map<string, string | null>();
      for (const [fid, val] of Object.entries(retiringRaw)) {
        const entry = rec(val);
        retiringReasons.set(fid, str(entry.reason));
      }
      const retiredSet = new Set(
        arr(state.retired).filter((id): id is string => typeof id === "string"),
      );

      const rawFrames = arr(state.frames);
      const activeIds = new Set<string>();
      const sessionIdsToResolve = new Set<string>([activeSessionId]);

      type TempFrame = {
        id: string;
        title: string;
        preview: string;
        clusterKey: string;
        status: "active" | "retiring";
        protected: boolean;
        retiringReason: string | null;
        revision: number;
        createdVersion: number;
        updatedVersion: number;
        formedSessionId: string | null;
        sources: string[];
      };

      const tempFrames: TempFrame[] = [];
      let retiredFrameCount = 0;
      for (const item of rawFrames) {
        const f = rec(item);
        const fid = str(f.id);
        if (!fid) continue;
        if (retiredSet.has(fid)) {
          retiredFrameCount += 1;
          continue;
        }
        activeIds.add(fid);
        const prov = rec(f.provenance);
        const formedSessionId =
          str(prov.formed_session_id) ??
          (arr(prov.source_session_ids).find(
            (x): x is string => typeof x === "string" && x.length > 0,
          ) ??
            null);
        if (formedSessionId) sessionIdsToResolve.add(formedSessionId);
        const parsed = parseCognitionFrameBody(
          typeof f.body === "string" ? f.body : "",
          fid,
        );
        const isRetiring = retiringReasons.has(fid);
        tempFrames.push({
          id: fid,
          title: parsed.title,
          preview: parsed.preview,
          clusterKey: parsed.clusterKey,
          status: isRetiring ? "retiring" : "active",
          protected: protectedSet.has(fid),
          retiringReason: retiringReasons.get(fid) ?? null,
          revision: num(f.revision, 1),
          createdVersion: num(f.created_version, 0),
          updatedVersion: num(f.updated_version, 0),
          formedSessionId,
          sources: arr(f.sources).filter(
            (x): x is string => typeof x === "string" && x.length > 0,
          ),
        });
      }

      // 抽取并分类 ctxView.observations (Message 对话消息 vs Observation 环境观测)
      const rawObservations = arr(ctxView.observations);
      type TempObs = {
        id: string;
        reference: string | null;
        nodeKind: "message" | "observation";
        title: string;
        preview: string;
        protected: boolean;
        sequence: number;
        sessionId: string | null;
        causedBy: string | null;
        topic: string | null;
        actor: string | null;
        timestamp: string | null;
        toolName: string | null;
        referencedCount: number;
      };
      const allTempObs: TempObs[] = [];
      let messageObsTotal = 0;
      let otherObsTotal = 0;

      for (const item of rawObservations) {
        const o = rec(item);
        const oid = str(o.id);
        if (!oid) continue;
        const topic = str(o.topic);
        const kind = (str(o.kind) ?? "").toLowerCase();
        const isMessage =
          topic === "chat/user_message" ||
          topic === "chat/reply" ||
          topic === "chat/steering" ||
          topic === "chat/outbound_message" ||
          kind.includes("message") ||
          kind.includes("reply") ||
          kind === "user" ||
          kind === "assistant";
        const nodeKind: "message" | "observation" = isMessage
          ? "message"
          : "observation";
        if (nodeKind === "message") messageObsTotal += 1;
        else otherObsTotal += 1;

        const sid = str(o.session_id);
        if (sid) sessionIdsToResolve.add(sid);
        const ref = str(o.reference);
        const toolName = str(o.tool_name);
        const rawPreview = (str(o.preview) ?? "").replace(/\s+/g, " ").trim();
        const titleBase =
          rawPreview ||
          toolName ||
          (topic ? topic.replace(/^chat\/|^runtime\//, "") : ref) ||
          oid;
        const title =
          titleBase.length > 48
            ? `${titleBase.slice(0, 47).trimEnd()}…`
            : titleBase;
        const preview =
          rawPreview.length > 140
            ? `${rawPreview.slice(0, 139).trimEnd()}…`
            : rawPreview;
        const usage = rec(o.usage);
        allTempObs.push({
          id: oid,
          reference: ref,
          nodeKind,
          title,
          preview,
          protected: o.protected === true,
          sequence: num(o.sequence, 0),
          sessionId: sid,
          causedBy: str(o.caused_by),
          topic,
          actor: str(o.actor),
          timestamp: str(o.timestamp),
          toolName,
          referencedCount: num(usage.referenced_by_active_frames, 0),
        });
      }

      // 优先保留受保护、被认知引用以及最近的观测，有界进入缓存（最多 160 条）
      allTempObs.sort((a, b) => {
        if (a.protected !== b.protected) return a.protected ? -1 : 1;
        if ((a.referencedCount > 0) !== (b.referencedCount > 0)) {
          return a.referencedCount > 0 ? -1 : 1;
        }
        return b.sequence - a.sequence;
      });
      const boundedObs = allTempObs.slice(0, 160);
      const obsLookup = new Map<string, TempObs>();
      for (const obs of boundedObs) {
        obsLookup.set(obs.id, obs);
        if (obs.reference) obsLookup.set(obs.reference, obs);
      }

      const rawRelations = arr(state.relations);
      const allEdges: CognitionGraphEdge[] = [];
      const degreeMap = new Map<string, number>();
      const edgeSeen = new Set<string>();
      const addEdge = (subject: string, relation: string, object: string) => {
        if (!subject || !object || subject === object) return;
        const edgeId = `${subject}|${relation}|${object}`;
        if (edgeSeen.has(edgeId)) return;
        edgeSeen.add(edgeId);
        allEdges.push({ id: edgeId, subject, relation, object });
        degreeMap.set(subject, (degreeMap.get(subject) ?? 0) + 1);
        degreeMap.set(object, (degreeMap.get(object) ?? 0) + 1);
      };

      let activeFrameRelationCount = 0;
      for (const rel of rawRelations) {
        const r = rec(rel);
        const subject = str(r.subject);
        const relation = str(r.relation) ?? "relates";
        const object = str(r.object);
        if (!subject || !object) continue;
        if (!activeIds.has(subject) || !activeIds.has(object)) continue;
        activeFrameRelationCount += 1;
        addEdge(subject, relation, object);
      }

      // 真实关联边：Observation/Message --(derived)--> Frame 与 caused_by 因果边
      for (const f of tempFrames) {
        for (const src of f.sources) {
          const hit = obsLookup.get(src);
          if (hit) addEdge(hit.id, "derived", f.id);
        }
      }
      for (const obs of boundedObs) {
        if (obs.causedBy) {
          const parent = obsLookup.get(obs.causedBy);
          if (parent) addEdge(parent.id, "caused", obs.id);
        }
      }

      const sessionLabels = await this.resolveCognitionSessionLabels(
        sessionIdsToResolve,
        directoryTitles,
      );

      const sessionCounts = new Map<string, { title: string; count: number }>();
      const allFrames: CognitionGraphNode[] = tempFrames.map((f) => {
        const sid = f.formedSessionId;
        const stitle = sid ? (sessionLabels.get(sid) ?? sid) : null;
        if (sid && stitle) {
          const prev = sessionCounts.get(sid);
          if (prev) prev.count += 1;
          else sessionCounts.set(sid, { title: stitle, count: 1 });
        }
        const activity: "active" | "retiring" =
          f.status === "retiring" ? "retiring" : "active";
        return {
          id: f.id,
          nodeKind: "frame",
          activity,
          title: f.title,
          preview: f.preview,
          status: f.status,
          protected: f.protected,
          retiringReason: f.retiringReason,
          revision: f.revision,
          createdVersion: f.createdVersion,
          updatedVersion: f.updatedVersion,
          formedSessionId: sid,
          formedSessionTitle: stitle,
          degree: degreeMap.get(f.id) ?? 0,
          clusterKey: f.clusterKey,
        };
      });

      const allObservations: CognitionGraphNode[] = boundedObs.map((obs) => {
        const stitle = obs.sessionId
          ? (sessionLabels.get(obs.sessionId) ?? obs.sessionId)
          : null;
        const deg = degreeMap.get(obs.id) ?? 0;
        const activity = "active" as const;
        return {
          id: obs.id,
          nodeKind: obs.nodeKind,
          activity,
          title: obs.title,
          preview: obs.preview,
          status: "active",
          protected: obs.protected,
          retiringReason: null,
          revision: 1,
          createdVersion: obs.sequence,
          updatedVersion: obs.sequence,
          formedSessionId: obs.sessionId,
          formedSessionTitle: stitle,
          degree: deg,
          clusterKey: obs.nodeKind === "message" ? "dialogue" : (obs.toolName ?? obs.topic ?? "obs"),
          reference: obs.reference,
          topic: obs.topic,
          actor: obs.actor,
          timestamp: obs.timestamp,
          toolName: obs.toolName,
        };
      });

      // 优先展示核心锚定星、即将沉淀节点、近期高频或高关联节点，保证截断时最有价值的结构完整呈现
      allFrames.sort((a, b) => {
        if (a.protected !== b.protected) return a.protected ? -1 : 1;
        if ((a.status === "retiring") !== (b.status === "retiring")) {
          return a.status === "retiring" ? -1 : 1;
        }
        const degreeDelta = b.degree - a.degree;
        const versionDelta = b.updatedVersion - a.updatedVersion;
        if (degreeDelta !== 0 && Math.abs(versionDelta) <= 20) return degreeDelta;
        if (versionDelta !== 0) return versionDelta;
        return b.degree - a.degree;
      });

      const sessions: CognitionGraphSessionSummary[] = [...sessionCounts.entries()]
        .map(([id, info]) => ({ id, title: info.title, nodeCount: info.count }))
        .sort((a, b) => b.nodeCount - a.nodeCount);

      const nextCached = {
        mindVersion,
        activeSessionId,
        cognitiveTick,
        totalActiveFrames: allFrames.length,
        protectedCount: allFrames.filter((n) => n.protected).length,
        retiringCount: allFrames.filter((n) => n.status === "retiring").length,
        retiredFrameCount,
        messageObservations: messageObsTotal,
        otherObservations: otherObsTotal,
        totalRelations: activeFrameRelationCount,
        allFrames,
        allObservations,
        allEdges,
        sessions,
      };
      if (this.cognitionGraphCache.size >= 2 && !this.cognitionGraphCache.has(contextId)) {
        const oldestKey = this.cognitionGraphCache.keys().next().value;
        if (oldestKey) this.cognitionGraphCache.delete(oldestKey);
      }
      this.cognitionGraphCache.set(contextId, nextCached);
      cached = nextCached;
    }

    const displayedFrames = cached.allFrames.slice(0, limit);
    const obsBudget = Math.min(
      cached.allObservations.length,
      Math.max(20, Math.round(limit * 0.35)),
    );
    const displayedObservations = cached.allObservations.slice(0, obsBudget);
    const displayedNodes = [...displayedFrames, ...displayedObservations];
    const displayedIds = new Set(displayedNodes.map((n) => n.id));
    const displayedEdges = cached.allEdges.filter(
      (e) => displayedIds.has(e.subject) && displayedIds.has(e.object),
    );

    return {
      generatedAt: nowIso,
      contextId,
      activeSessionId: cached.activeSessionId,
      mindVersion: cached.mindVersion,
      cognitiveTick: cached.cognitiveTick,
      stats: {
        activeFrames: cached.totalActiveFrames,
        protectedFrames: cached.protectedCount,
        retiringFrames: cached.retiringCount,
        retiredFrames: cached.retiredFrameCount,
        messageObservations: cached.messageObservations,
        otherObservations: cached.otherObservations,
        totalRelations: cached.totalRelations,
        displayedNodes: displayedFrames.length,
        displayedEdges: displayedEdges.length,
        truncated: cached.totalActiveFrames > displayedFrames.length,
        limit,
      },
      pressure,
      sessions: cached.sessions,
      nodes: displayedNodes,
      edges: displayedEdges,
    };
  }

  async readCognitionFrame(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<CognitionFrameDetail> {
    const request = cognitionFrameRequestSchema.parse(raw);
    this.assertMonitorAdmin(access, active);
    const contextId = request.projectId
      ? this.contextId(request.projectId)
      : `mw-context-${this.config.namespace}`;
    const encodedCtx = encodeURIComponent(contextId);
    const depth = request.depth ?? 2;
    const maxNodes = request.maxNodes ?? 48;

    const cached = this.cognitionGraphCache.get(contextId);

    const page = await this.cognitionAdminFetchJson<Record<string, unknown>>(
      `/api/admin/contexts/${encodedCtx}/frames/${encodeURIComponent(request.frameId)}/recall?depth=${depth}&direction=both&include_bodies=true&frames_only=true&max_nodes=${maxNodes}`,
      undefined,
      signal,
    );

    const rec = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {};
    const str = (v: unknown): string | null =>
      typeof v === "string" && v.length > 0 ? v : null;
    const optNum = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

    const rootId = str(page.root_frame_id) ?? request.frameId;
    const mindVersion = optNum(page.mind_version) ?? cached?.mindVersion ?? 0;

    type RecallRawNode = {
      id: string;
      lifecycle: string;
      revision: number | null;
      depth: number;
      sources: string[];
      formedSessionId: string | null;
      sourceSessionIds: string[];
      body: string;
    };

    const rawNodes: RecallRawNode[] = [];
    const sessionIdsToResolve = new Set<string>();
    for (const entry of arr(page.nodes)) {
      const r = rec(entry);
      if (str(r.kind) !== "frame") continue;
      const fid = str(r.id);
      if (!fid) continue;
      const prov = rec(r.provenance);
      const formedSessionId = str(prov.formed_session_id);
      if (formedSessionId) sessionIdsToResolve.add(formedSessionId);
      const sourceSessionIds = arr(prov.source_session_ids).filter(
        (x): x is string => typeof x === "string" && x.length > 0,
      );
      for (const sid of sourceSessionIds) sessionIdsToResolve.add(sid);
      rawNodes.push({
        id: fid,
        lifecycle: str(r.lifecycle) ?? "active",
        revision: optNum(r.revision),
        depth: optNum(r.depth) ?? 0,
        sources: arr(r.sources).filter(
          (x): x is string => typeof x === "string" && x.length > 0,
        ),
        formedSessionId,
        sourceSessionIds,
        body: typeof r.body === "string" ? r.body : "",
      });
    }

    const sessionLabels = await this.resolveCognitionSessionLabels(
      sessionIdsToResolve,
      new Map((cached?.sessions ?? []).map((s) => [s.id, s.title])),
    );

    const cachedById = new Map(
      (cached?.allFrames ?? []).map((n) => [n.id, n]),
    );

    const mapStatus = (
      lifecycle: string,
      fid: string,
    ): { status: "active" | "retiring" | "retired"; protected: boolean } => {
      if (lifecycle === "retired") return { status: "retired", protected: false };
      if (lifecycle === "retiring") {
        return {
          status: "retiring",
          protected: cachedById.get(fid)?.protected ?? false,
        };
      }
      if (lifecycle === "protected") return { status: "active", protected: true };
      return {
        status: "active",
        protected: cachedById.get(fid)?.protected ?? false,
      };
    };

    const rootRaw = rawNodes.find((n) => n.id === rootId) ?? rawNodes[0];
    if (!rootRaw) {
      throw new DomainError("not_found", "未找到该认知节点。");
    }
    const activeSessionId =
      cached?.activeSessionId ??
      rootRaw.formedSessionId ??
      rootRaw.sourceSessionIds[0] ??
      null;

    const rootParsed = parseCognitionFrameBody(rootRaw.body, rootRaw.id);
    const rootLifecycle = mapStatus(rootRaw.lifecycle, rootRaw.id);
    const cachedRoot = cachedById.get(rootRaw.id);

    const rawEdges = arr(page.edges).map((e) => {
      const r = rec(e);
      return {
        subject: str(r.subject) ?? "",
        relation: str(r.relation) ?? "relates",
        object: str(r.object) ?? "",
      };
    });

    const nodeMap = new Map(rawNodes.map((n) => [n.id, n]));
    const neighbors: CognitionNeighborItem[] = [];
    const seenNeighborKeys = new Set<string>();

    for (const edge of rawEdges) {
      if (!edge.subject || !edge.object) continue;
      let targetId: string | null = null;
      let direction: "incoming" | "outgoing" = "outgoing";
      if (edge.subject === rootId && edge.object !== rootId) {
        targetId = edge.object;
        direction = "outgoing";
      } else if (edge.object === rootId && edge.subject !== rootId) {
        targetId = edge.subject;
        direction = "incoming";
      }
      if (!targetId) continue;
      const dedupeKey = `${direction}|${edge.relation}|${targetId}`;
      if (seenNeighborKeys.has(dedupeKey)) continue;
      seenNeighborKeys.add(dedupeKey);
      const targetNode = nodeMap.get(targetId);
      const targetParsed = parseCognitionFrameBody(
        targetNode?.body ?? "",
        targetId,
      );
      const targetCached = cachedById.get(targetId);
      const life = targetNode
        ? mapStatus(targetNode.lifecycle, targetId)
        : targetCached
          ? { status: targetCached.status, protected: targetCached.protected }
          : { status: "active" as const, protected: false };
      neighbors.push({
        id: targetId,
        title: targetCached?.title ?? targetParsed.title,
        preview: targetCached?.preview ?? targetParsed.preview,
        status: life.status,
        protected: life.protected,
        relation: edge.relation,
        direction,
        depth: targetNode?.depth ?? 1,
        updatedVersion: targetCached?.updatedVersion ?? null,
      });
    }

    // 补充未与根节点直连的 2-hop 邻接节点
    for (const n of rawNodes) {
      if (n.id === rootId) continue;
      if (neighbors.some((existing) => existing.id === n.id)) continue;
      const edge = rawEdges.find(
        (e) => e.subject === n.id || e.object === n.id,
      );
      const parsed = parseCognitionFrameBody(n.body, n.id);
      const life = mapStatus(n.lifecycle, n.id);
      neighbors.push({
        id: n.id,
        title: cachedById.get(n.id)?.title ?? parsed.title,
        preview: cachedById.get(n.id)?.preview ?? parsed.preview,
        status: life.status,
        protected: life.protected,
        relation: edge?.relation ?? "relates",
        direction: edge?.object === n.id ? "outgoing" : "incoming",
        depth: n.depth || 2,
        updatedVersion: cachedById.get(n.id)?.updatedVersion ?? null,
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      contextId,
      mindVersion,
      activeSessionId,
      frame: {
        id: rootRaw.id,
        title: rootParsed.title,
        preview: rootParsed.preview,
        body: rootRaw.body,
        fields: rootParsed.fields,
        status: rootLifecycle.status,
        protected: rootLifecycle.protected,
        retiringReason: cachedRoot?.retiringReason ?? null,
        revision: rootRaw.revision,
        createdVersion: cachedRoot?.createdVersion ?? null,
        updatedVersion: cachedRoot?.updatedVersion ?? null,
        formedSessionId: rootRaw.formedSessionId,
        formedSessionTitle: rootRaw.formedSessionId
          ? (sessionLabels.get(rootRaw.formedSessionId) ??
              rootRaw.formedSessionId)
          : null,
        sourceSessionTitles: rootRaw.sourceSessionIds.map(
          (sid) => sessionLabels.get(sid) ?? sid,
        ),
        sources: rootRaw.sources,
      },
      neighbors,
      truncated: page.truncated === true,
      nextCursor: str(page.next_cursor),
    };
  }

  async searchCognitionRecall(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<CognitionSearchPage> {
    const request = cognitionSearchRequestSchema.parse(raw);
    this.assertMonitorAdmin(access, active);
    const contextId = request.projectId
      ? this.contextId(request.projectId)
      : `mw-context-${this.config.namespace}`;
    const encodedCtx = encodeURIComponent(contextId);
    const limit = request.limit ?? 20;
    const statusFilter = request.status ?? "all";
    const fetchLimit =
      statusFilter === "all" ? Math.min(50, limit + 10) : Math.min(50, limit * 2);

    const params = new URLSearchParams({
      query: request.query,
      limit: String(fetchLimit),
    });
    if (request.cursor) params.set("cursor", request.cursor);

    const page = await this.cognitionAdminFetchJson<Record<string, unknown>>(
      `/api/admin/contexts/${encodedCtx}/recall/search?${params.toString()}`,
      undefined,
      signal,
    );

    const rec = (v: unknown): Record<string, unknown> =>
      v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : {};
    const str = (v: unknown): string | null =>
      typeof v === "string" && v.length > 0 ? v : null;
    const num = (v: unknown, fallback = 0): number =>
      typeof v === "number" && Number.isFinite(v) ? v : fallback;
    const optNum = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? v : null;
    const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

    const cached = this.cognitionGraphCache.get(contextId);
    const cachedById = new Map((cached?.allFrames ?? []).map((n) => [n.id, n]));

    const hits: CognitionSearchHit[] = [];
    for (const item of arr(page.matches)) {
      const m = rec(item);
      const kind = (str(m.document_kind) ?? "").toLowerCase();
      if (kind && kind !== "frame") continue;
      const frameId = str(m.document_id);
      if (!frameId) continue;
      const retired = m.retired === true;
      if (statusFilter === "active" && retired) continue;
      if (statusFilter === "retired" && !retired) continue;

      const previewRaw = str(m.preview) ?? "";
      const cachedNode = cachedById.get(frameId);
      const parsed = parseCognitionFrameBody(previewRaw, frameId);
      const title =
        cachedNode?.title ??
        (parsed.title !== frameId && parsed.title ? parsed.title : frameId);
      const snippet =
        parsed.preview && parsed.preview !== title
          ? parsed.preview
          : previewRaw.replace(/\s+/g, " ").trim().slice(0, 140);

      hits.push({
        frameId,
        title,
        snippet,
        retired,
        score: num(m.score, 0),
        updatedVersion:
          cachedNode?.updatedVersion ?? optNum(m.updated_sequence),
        documentKind: kind || "frame",
      });
      if (hits.length >= limit) break;
    }

    const nextCursor = str(page.next_cursor);
    return {
      generatedAt: new Date().toISOString(),
      contextId,
      query: request.query,
      hits,
      nextCursor,
      hasMore: nextCursor !== null,
    };
  }

  async mutateCognitionFrame(
    raw: unknown,
    access: AccessContext,
    active: () => void,
    signal?: AbortSignal,
  ): Promise<CognitionMutateReceipt> {
    const request = cognitionMutateRequestSchema.parse(raw);
    this.assertMonitorAdmin(access, active);
    const contextId = request.projectId
      ? this.contextId(request.projectId)
      : `mw-context-${this.config.namespace}`;
    const encodedCtx = encodeURIComponent(contextId);

    const cached = this.cognitionGraphCache.get(contextId);
    let sessionId = request.sessionId ?? cached?.activeSessionId ?? null;
    if (!sessionId) {
      const wsRaw = await this.cognitionAdminFetchJson<Record<string, unknown>>(
        `/api/admin/contexts/${encodedCtx}/working-set?limit=1`,
        undefined,
        signal,
      );
      if (typeof wsRaw.active_session_id === "string" && wsRaw.active_session_id) {
        sessionId = wsRaw.active_session_id;
      } else if (Array.isArray(wsRaw.session_directory) && wsRaw.session_directory.length > 0) {
        const first = wsRaw.session_directory[0] as Record<string, unknown> | undefined;
        const sessionObj = first?.session as Record<string, unknown> | undefined;
        if (typeof sessionObj?.id === "string" && sessionObj.id) {
          sessionId = sessionObj.id;
        }
      }
    }
    if (!sessionId) {
      throw new DomainError("invalid", "当前上下文尚无可用会话，无法执行认知变更。");
    }

    const commit = await this.cognitionAdminFetchJson<Record<string, unknown>>(
      `/api/admin/contexts/${encodedCtx}/frames/${encodeURIComponent(request.frameId)}/lifecycle`,
      {
        method: "POST",
        body: JSON.stringify({
          session_id: sessionId,
          expected_version: request.expectedVersion,
          action: request.action,
          ...(request.reason ? { reason: request.reason } : {}),
        }),
      },
      signal,
    );

    const nextVersion =
      typeof commit.after_version === "number" &&
      Number.isFinite(commit.after_version)
        ? commit.after_version
        : request.expectedVersion + 1;

    this.cognitionGraphCache.delete(contextId);

    return {
      ok: true,
      frameId: request.frameId,
      action: request.action,
      mindVersion: nextVersion,
      protected: request.action === "protect",
      status: "active",
    };
  }

  observeMonitorEvents(
    scope: MonitorEventsScope,
    access: AccessContext,
    active: () => void,
    emit: (event: MonitorLiveEvent) => void,
    close: () => void,
    signal: AbortSignal,
  ): () => void {
    this.assertMonitorAdmin(access, active);
    const contextId = scope.projectId
      ? this.contextId(scope.projectId)
      : `mw-context-${this.config.namespace}`;
    const authToken = this.usesTrustedGateway
      ? this.config.operatorToken!
      : this.config.token;
    let disposed = false;
    let socket: WebSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMs = 1000;

    type PendingBatch = {
      sessionId: string | null;
      threadId: string | null;
      activationId: string | null;
      rootTurnId: string | null;
      attemptId: string;
      kind: "text" | "reasoning" | "tool";
      phase?: string;
      toolName?: string;
      model?: string | null;
      estimatedTokens: number;
      at: string;
      timer: ReturnType<typeof setTimeout>;
    };
    const batches = new Map<string, PendingBatch>();

    const strOrNull = (value: unknown): string | null =>
      typeof value === "string" && value.length > 0 ? value : null;
    const numOrZero = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    const numOrNull = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;
    const estimateChunkTokens = (text: string): number => {
      if (!text) return 0;
      let cjk = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) > 0x2e80) cjk++;
      }
      const ascii = text.length - cjk;
      return Math.max(1, Math.round(cjk * 0.72 + ascii * 0.28));
    };

    const flushBatch = (attemptId: string) => {
      const batch = batches.get(attemptId);
      if (!batch) return;
      clearTimeout(batch.timer);
      batches.delete(attemptId);
      if (disposed || batch.estimatedTokens <= 0) return;
      emit({
        type: "stream-delta",
        contextId,
        sessionId: batch.sessionId,
        threadId: batch.threadId,
        activationId: batch.activationId,
        rootTurnId: batch.rootTurnId,
        attemptId: batch.attemptId,
        kind: batch.kind,
        estimatedTokens: batch.estimatedTokens,
        ...(batch.phase ? { phase: batch.phase } : {}),
        ...(batch.toolName ? { toolName: batch.toolName } : {}),
        ...(batch.model ? { model: batch.model } : {}),
        at: batch.at,
      });
    };

    const queueDelta = (
      ids: {
        sessionId: string | null;
        threadId: string | null;
        activationId: string | null;
        rootTurnId: string | null;
        attemptId: string;
      },
      kind: "text" | "reasoning" | "tool",
      deltaTokens: number,
      at: string,
      phase?: string,
      toolName?: string,
      model?: string | null,
    ) => {
      // A delayed WebSocket burst may contain many source seconds. Never
      // move a sample into the second in which the 120 ms timer fires.
      const ms = Date.parse(at);
      if (!Number.isFinite(ms)) return;
      const existing = batches.get(ids.attemptId);
      if (existing && (existing.kind !== kind ||
          Math.floor(Date.parse(existing.at) / 1000) !== Math.floor(ms / 1000))) {
        flushBatch(ids.attemptId);
      }
      const current = batches.get(ids.attemptId);
      if (current) {
        current.estimatedTokens += deltaTokens;
        if (phase) current.phase = phase;
        if (toolName) current.toolName = toolName;
        if (model) current.model = model;
        if (!current.sessionId && ids.sessionId) current.sessionId = ids.sessionId;
        if (!current.threadId && ids.threadId) current.threadId = ids.threadId;
        if (!current.activationId && ids.activationId) current.activationId = ids.activationId;
        if (!current.rootTurnId && ids.rootTurnId) current.rootTurnId = ids.rootTurnId;
        return;
      }
      const timer = setTimeout(() => {
        flushBatch(ids.attemptId);
      }, 120);
      timer.unref?.();
      batches.set(ids.attemptId, {
        ...ids,
        kind,
        phase,
        toolName,
        ...(model ? { model } : {}),
        estimatedTokens: deltaTokens,
        at,
        timer,
      });
    };

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      for (const batch of batches.values()) clearTimeout(batch.timer);
      batches.clear();
      socket?.terminate();
      socket = undefined;
      close();
    };

    const onAbort = () => cleanup();
    if (signal.aborted) {
      cleanup();
      return cleanup;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const connect = () => {
      if (disposed || signal.aborted) return;
      const wsUrl = new URL("/ws", this.config.url);
      wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${authToken}` },
        handshakeTimeout: 3000,
        maxPayload: 512 * 1024,
      });
      socket = ws;

      ws.on("open", () => {
        if (disposed || socket !== ws) return;
        retryDelayMs = 1000;
        emit({ type: "connected", contextId, at: new Date().toISOString() });
      });

      ws.on("error", () => {
        ws.terminate();
      });

      ws.on("unexpected-response", (_req, res) => {
        res.resume();
        ws.terminate();
      });

      ws.on("message", (rawData) => {
        if (disposed || socket !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        const topic = strOrNull(msg.topic);
        const payload =
          msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)
            ? (msg.payload as Record<string, unknown>)
            : null;
        if (!topic || !payload) return;
        const evContext = strOrNull(payload.context_id);
        if (evContext && evContext !== contextId) return;

        const now = strOrNull(msg.timestamp) ?? new Date().toISOString();
        const sessionId = strOrNull(payload.session_id);
        const threadId = strOrNull(payload.thread_id);
        const activationId = strOrNull(payload.activation_id);
        const rootTurnId = strOrNull(payload.root_turn_id);

        const binding =
          payload.model_binding && typeof payload.model_binding === "object"
            ? (payload.model_binding as Record<string, unknown>)
            : null;
        const streamModel =
          strOrNull(payload.model) ??
          strOrNull(binding?.physical_model) ??
          strOrNull(binding?.requested_alias);

        if (topic === "runtime/model_stream") {
          const attemptId = strOrNull(payload.attempt_id) ?? `${sessionId ?? "sess"}:live`;
          const stream =
            payload.stream && typeof payload.stream === "object"
              ? (payload.stream as Record<string, unknown>)
              : null;
          if (!stream) return;
          const kind = strOrNull(stream.kind);
          const ids = { sessionId, threadId, activationId, rootTurnId, attemptId };
          if (kind === "started") {
            emit({
              type: "stream-delta",
              contextId,
              ...ids,
              kind: "started",
              estimatedTokens: 0,
              phase: "starting",
              ...(streamModel ? { model: streamModel } : {}),
              at: now,
            });
          } else if (kind === "text_delta" || kind === "provider_message_delta") {
            const text = typeof stream.text === "string" ? stream.text : "";
            const est = estimateChunkTokens(text);
            if (est > 0) queueDelta(ids, "text", est, now, "streaming_text", undefined, streamModel);
          } else if (kind === "reasoning_started") {
            emit({
              type: "stream-delta",
              contextId,
              ...ids,
              kind: "reasoning",
              estimatedTokens: 0,
              phase: "reasoning",
              ...(streamModel ? { model: streamModel } : {}),
              at: now,
            });
          } else if (kind === "reasoning_summary_delta") {
            const text = typeof stream.text === "string" ? stream.text : "";
            const est = estimateChunkTokens(text);
            if (est > 0) queueDelta(ids, "reasoning", est, now, "reasoning", undefined, streamModel);
          } else if (kind === "tool_call_started") {
            const toolName = strOrNull(stream.name) ?? undefined;
            emit({
              type: "stream-delta",
              contextId,
              ...ids,
              kind: "tool",
              estimatedTokens: 0,
              phase: "generating_tool_call",
              ...(toolName ? { toolName } : {}),
              ...(streamModel ? { model: streamModel } : {}),
              at: now,
            });
          } else if (kind === "tool_argument_sample") {
            // tool_arguments_delta is a validated presentation payload, possibly
            // the entire call. It is never evidence of how fast it was generated.
            const est = numOrZero(stream.estimated_tokens);
            const sampledAt = numOrZero(stream.sampled_at_ms);
            if (evContext === contextId && Number.isSafeInteger(est) && est > 0 &&
                Number.isSafeInteger(sampledAt) && sampledAt > 0 && sampledAt <= 8.64e15) {
              queueDelta(ids, "tool", est, new Date(sampledAt).toISOString(), "generating_tool_call", undefined, streamModel);
            }
          } else if (kind === "usage") {
            flushBatch(attemptId);
            const usage =
              stream.usage && typeof stream.usage === "object"
                ? (stream.usage as Record<string, unknown>)
                : {};
            emit({
              type: "stream-delta",
              contextId,
              ...ids,
              kind: "usage",
              estimatedTokens: 0,
              exactOutputTokens: numOrZero(usage.output_tokens),
              exactInputTokens: numOrNull(usage.input_tokens) ?? undefined,
              exactCachedTokens: numOrNull(usage.cached_input_tokens) ?? undefined,
              exactReasoningTokens: numOrZero(usage.reasoning_tokens),
              ...(streamModel ? { model: streamModel } : {}),
              at: now,
            });
          } else if (kind === "completed" || kind === "failed") {
            flushBatch(attemptId);
            emit({
              type: "stream-delta",
              contextId,
              ...ids,
              kind,
              estimatedTokens: 0,
              phase: kind === "completed" ? "completed" : "failed",
              ...(streamModel ? { model: streamModel } : {}),
              at: now,
            });
          }
          return;
        }

        if (topic === "runtime/model_attempt_state") {
          const attemptId = strOrNull(payload.attempt_id) ?? `${sessionId ?? "sess"}:live`;
          const phase = strOrNull(payload.phase);
          if (!phase) return;
          emit({
            type: "attempt-state",
            contextId,
            sessionId,
            threadId,
            activationId,
            attemptId,
            phase,
            ...(streamModel ? { model: streamModel } : {}),
            at: now,
          });
          return;
        }

        if (topic === "runtime/model_usage") {
          const usage =
            payload.usage && typeof payload.usage === "object"
              ? (payload.usage as Record<string, unknown>)
              : {};
          const binding =
            payload.model_binding && typeof payload.model_binding === "object"
              ? (payload.model_binding as Record<string, unknown>)
              : {};
          const costObj =
            payload.cost && typeof payload.cost === "object"
              ? (payload.cost as Record<string, unknown>)
              : null;
          emit({
            type: "model-usage",
            contextId,
            attempt: {
              eventId: strOrNull(msg.id) ?? strOrNull(payload.attempt_id) ?? "usage",
              sequence: numOrZero(msg.sequence),
              timestamp: now,
              sessionId,
              threadId,
              activationId,
              objectiveId: strOrNull(payload.objective_id),
              model: strOrNull(payload.model) ?? strOrNull(binding.physical_model) ?? "unknown",
              providerInstanceId: strOrNull(binding.provider_instance_id),
              inputTokens: numOrZero(usage.input_tokens),
              uncachedInputTokens: numOrZero(usage.uncached_input_tokens),
              cachedInputTokens: numOrNull(usage.cached_input_tokens),
              cacheWriteInputTokens: numOrZero(usage.cache_write_input_tokens),
              outputTokens: numOrZero(usage.output_tokens),
              reasoningTokens: numOrZero(usage.reasoning_tokens),
              totalTokens: numOrZero(usage.total_tokens),
              costUsd: costObj
                ? (numOrNull(costObj.total_usd) ?? numOrNull(costObj.usd))
                : numOrNull(payload.cost),
            },
          });
          return;
        }

        if (
          topic.startsWith("objective/") ||
          topic.startsWith("runtime/thread_") ||
          topic.startsWith("runtime/activation_") ||
          topic.startsWith("runtime/delegation_") ||
          topic.startsWith("execution_job/") ||
          topic.startsWith("approval/") ||
          topic === "chat/user_message" ||
          topic === "chat/reply" ||
          topic === "chat/cancelled" ||
          topic === "chat/runtime_error" ||
          topic === "chat/context_tx_committed"
        ) {
          emit({
            type: "lifecycle",
            contextId,
            topic,
            sessionId,
            threadId,
            objectiveId: strOrNull(payload.objective_id),
            jobId: strOrNull(payload.job_id),
            at: now,
          });
        }
      });

      ws.once("close", () => {
        if (socket === ws) socket = undefined;
        if (disposed || signal.aborted) return;
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          connect();
        }, retryDelayMs);
        retryTimer.unref?.();
        retryDelayMs = Math.min(15_000, retryDelayMs * 2);
      });
    };

    connect();
    return () => {
      signal.removeEventListener("abort", onAbort);
      cleanup();
    };
  }
}
