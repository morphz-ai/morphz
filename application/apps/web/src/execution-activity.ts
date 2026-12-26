import {
  activeExecutionThreads,
  type ArtifactOutput,
  type ConversationRuntime,
  type ExecutionActivity,
} from "../../../packages/core/src/conversation.js";
import type {
  ExecutionAttention,
  ExecutionReadScope,
} from "../../../packages/core/src/execution.js";
import {
  inConversation,
  type RecordedInput,
  type Workspace,
} from "../../../packages/core/src/model.js";
import type { ScriptOutput } from "../../../packages/core/src/script-delivery.js";
import type {
  ConversationStream,
  LiveMessage,
} from "../../../packages/core/src/live-conversation.js";
import { executionWaitLabel } from "./execution-wait-label.js";
import { getLocale, t } from "./i18n/index.js";
import { formatShortDate, formatTime } from "./i18n/format.js";

export type ActivityThread = ExecutionActivity["threads"][number];

/** Only the live tool portion of a dialogue belongs in Activity. Keep the
 * original kind for controls, and never add ordinary replies to history. */
export function isExecutionActivityThread(thread: ActivityThread): boolean {
  return (
    thread.kind === "execution" ||
    (thread.kind === "dialogue_turn" &&
      thread.lifecycle === "open" &&
      thread.toolActivity === true)
  );
}

/** Chat-only cognitive/control tools stay inline inside `dialogue_turn` and
 * never promote into a persisted background execution history entry. */
const CHAT_COGNITIVE_TOOLS = new Set([
  "context_tx",
  "recall",
  "no_reply",
  "morph",
]);

/** True only for real physical work tools that promote into background execution history. */
export function isPhysicalWorkToolMessage(message: LiveMessage): boolean {
  return (
    message.kind === "tool" &&
    !!message.tool &&
    !!message.tool.name &&
    !CHAT_COGNITIVE_TOOLS.has(message.tool.name)
  );
}

/** The first call can still be streaming before the scheduler has a tool
 * result. Enrich only the exact authorized Thread in the presentation copy. */
export function withLiveToolActivity(
  runtime: ConversationRuntime,
  stream?: ConversationStream,
): ConversationRuntime {
  const activity = runtime.activity;
  if (!runtime.connected || !activity || !stream?.connected) return runtime;
  const byId = new Map<string, ActivityThread>();
  for (const thread of activity.threads) {
    if (
      thread.kind === "dialogue_turn" &&
      thread.lifecycle === "open" &&
      !thread.toolActivity &&
      executionActivityThreadAvailable(thread, runtime)
    ) byId.set(thread.id, thread);
  }
  if (!byId.size) return runtime;
  const live = new Set<ActivityThread>();
  for (const message of stream.messages) {
    if (
      !message.threadId ||
      !message.inputId ||
      !message.rootId ||
      !isPhysicalWorkToolMessage(message)
    ) continue;
    const thread = byId.get(message.threadId);
    if (
      thread &&
      thread.inputId === message.inputId &&
      thread.rootId === message.rootId &&
      thread.projectId === message.projectId &&
      thread.conversationId === message.conversationId
    ) {
      live.add(thread);
      if (live.size === byId.size) break;
    }
  }
  if (!live.size) return runtime;
  const threads = activity.threads.map((thread) =>
    live.has(thread) ? { ...thread, toolActivity: true as const } : thread,
  );
  return { ...runtime, activity: { ...activity, threads } };
}

export type ActivityStatus = {
  kind:
    | "running"
    | "waiting"
    | "input"
    | "approval"
    | "paused"
    | "ended"
    | "failed"
    | "cancelled"
    | "unknown";
  label: string;
};
type ActivityGroupStatus = ActivityStatus & {
  approvals?: ExecutionAttention["approvals"];
  replies?: ActivityThread[];
};

/** A successfully read Context is independent of another Context's failure.
 * Missing/conflicting observations never turn cached open work into live work.
 * This helper is display-only; existing action authorization stays unchanged. */
export function executionActivityContextAvailable(
  contextId: string | undefined,
  runtime: ConversationRuntime,
): boolean {
  if (!runtime.connected || !runtime.activity) return false;
  const observations = runtime.activity.readScopes;
  if (!observations) return runtime.activity.available;
  if (!contextId) return false;
  const matches = observations.filter((value) => value.contextId === contextId);
  return matches.length === 1 && matches[0]!.currentAvailable;
}

export function executionActivityThreadAvailable(
  thread: ActivityThread,
  runtime: ConversationRuntime,
): boolean {
  if (thread.delegation)
    return (
      runtime.connected &&
      runtime.activity?.available === true &&
      runtime.activity.delegationsAvailable !== false
    );
  return executionActivityContextAvailable(thread.contextId, runtime);
}

export function executionActivityDisplayTitle(
  thread: Pick<ActivityThread, "title" | "sealedSummary">,
): string {
  const raw = thread.title.trim();
  if (raw === "@original" || (!raw && thread.sealedSummary?.historical)) {
    return t("execution.sealed.historicalTitle");
  }
  return thread.title || t("execution.sidebar.activityItemFallback");
}

/** Annotation prose describes the work; Runtime lifecycle remains authoritative.
 * Terminal summaries stay readable offline, but a cached open-work progress
 * must not look current after its execution snapshot becomes unavailable. */
export function executionActivitySummary(
  thread: ActivityThread,
  available: boolean,
): string {
  if (thread.lifecycle === "open" && !available) return "";
  const summary = thread.summary?.trim();
  if (summary) return summary;
  const sealed = thread.sealedSummary;
  if (sealed) {
    if (thread.lifecycle === "open") {
      if (sealed.activeRound && sealed.maxRounds > 0) {
        return t("execution.sealed.roundProgressSummary", {
          round: sealed.activeRound,
          max: sealed.maxRounds,
        });
      }
      if (sealed.completedRounds > 0 && sealed.maxRounds > 0) {
        return t("execution.sealed.roundProgressSummary", {
          round: Math.min(sealed.completedRounds + 1, sealed.maxRounds),
          max: sealed.maxRounds,
        });
      }
      return t("execution.sealed.starting");
    }
    if (sealed.completedRounds > 0) {
      return t("execution.sealed.completedRoundsSummary", {
        count: sealed.completedRounds,
      });
    }
  }
  const status = executionActivityStatus(thread, available);
  return status.kind === "waiting" && thread.waitKinds?.length
    ? status.label
    : "";
}

/** Lifecycle is authoritative. A completed Thread is not proof that its task succeeded. */
export function executionActivityStatus(
  thread: Pick<ActivityThread, "lifecycle" | "phase" | "controlState"> &
    Partial<Pick<ActivityThread, "waitKinds" | "waitUntil" | "waitResources">>,
  available: boolean,
): ActivityStatus {
  if (thread.lifecycle === "failed")
    return { kind: "failed", label: t("execution.activity.failed") };
  if (thread.lifecycle === "cancelled")
    return { kind: "cancelled", label: t("execution.activity.cancelled") };
  if (thread.lifecycle === "completed")
    return { kind: "ended", label: t("execution.activity.ended") };
  if (thread.lifecycle !== "open" || !available)
    return { kind: "unknown", label: t("execution.activity.unknown") };
  if (thread.phase === "running")
    return {
      kind: "running",
      label:
        thread.controlState === "paused"
          ? t("execution.activity.runningPaused")
          : t("execution.activity.running"),
    };
  if (thread.controlState === "paused")
    return { kind: "paused", label: t("execution.activity.paused") };
  if (thread.phase === "runnable")
    return { kind: "waiting", label: t("execution.activity.runnable") };
  if (thread.phase === "waiting" || thread.phase === "idle")
    return {
      kind: "waiting",
      label: executionWaitLabel(
        thread.waitKinds,
        thread.waitUntil,
        thread.waitResources,
      ),
    };
  return { kind: "unknown", label: t("execution.activity.unknown") };
}

const sameActivityDomain = (a: ActivityThread, b: ActivityThread) =>
  a.sessionId === b.sessionId &&
  a.projectId === b.projectId &&
  a.conversationId === b.conversationId &&
  ((!a.contextId && !b.contextId) || a.contextId === b.contextId);

function activityParent(
  thread: ActivityThread,
  threads: readonly ActivityThread[],
) {
  if (thread.parentThreadId)
    return threads.find(
      (parent) =>
        parent.id === thread.parentThreadId &&
        sameActivityDomain(thread, parent),
    );
  const link = thread.delegation;
  return (
    link &&
    threads.find(
      (parent) =>
        parent.id === link.parentThreadId &&
        parent.sessionId === link.parentSessionId &&
        parent.contextId === link.parentContextId &&
        parent.projectId === thread.projectId &&
        parent.conversationId === thread.conversationId &&
        !!parent.inputId &&
        parent.inputId === thread.inputId,
    )
  );
}

export function executionActivityChildren(
  thread: ActivityThread,
  threads: readonly ActivityThread[],
): ActivityThread[] {
  return threads.filter(
    (child) =>
      child.id !== thread.id &&
      activityParent(child, threads)?.id === thread.id,
  );
}

export function executionActivityDescendants(
  thread: ActivityThread,
  threads: readonly ActivityThread[],
): ActivityThread[] {
  const found = new Set([thread.id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const child of threads) {
      if (
        found.has(child.id) ||
        !found.has(activityParent(child, threads)?.id ?? "")
      )
        continue;
      found.add(child.id);
      changed = true;
    }
  }
  return threads.filter(
    (child) => child.id !== thread.id && found.has(child.id),
  );
}

/** Hide only children of a loaded same-domain parent or a verified delegation
 * edge. Bounded history may omit a parent; its child remains discoverable. */
export function executionActivityRoots(
  threads: readonly ActivityThread[],
): ActivityThread[] {
  return threads.filter((thread) => {
    const visited = new Set([thread.id]);
    let current = thread;
    for (
      let parent = activityParent(current, threads);
      parent;
      parent = activityParent(current, threads)
    ) {
      if (visited.has(parent.id)) return true;
      visited.add(parent.id);
      current = parent;
    }
    return current.id === thread.id;
  });
}

export function executionActivityGroupStatus(
  thread: ActivityThread,
  threads: readonly ActivityThread[],
  available: boolean | ((thread: ActivityThread) => boolean),
  attention?: ExecutionAttention,
): ActivityGroupStatus {
  const children = executionActivityDescendants(thread, threads);
  const isAvailable = (value: ActivityThread) =>
    typeof available === "function" ? available(value) : available;
  const approvals = executionActivityApprovals(
    thread,
    threads,
    attention,
    isAvailable,
  );
  const replies = [thread, ...children].filter((value) =>
    executionActivityCanReply(value, isAvailable(value)),
  );
  if (approvals.length || replies.length) {
    const labels = [];
    if (approvals.length) {
      const childApprovals = approvals.filter(
        (entry) => !approvalBelongsTo(entry, thread),
      );
      const subagentApproval =
        childApprovals.length > 0 &&
        childApprovals.every((entry) =>
          children.some((c) => !!c.delegation && approvalBelongsTo(entry, c)),
        );
      labels.push(
        approvals.some((entry) => approvalBelongsTo(entry, thread))
          ? t("execution.activity.needsApproval")
          : subagentApproval
            ? t("execution.activity.subagentNeedsApproval")
            : t("execution.activity.subtaskNeedsApproval"),
      );
    }
    if (replies.length) {
      const childReplies = replies.filter((value) => value !== thread);
      const subagentReply =
        childReplies.length > 0 &&
        childReplies.every((value) => !!value.delegation);
      labels.push(
        replies.includes(thread)
          ? t("execution.activity.needsReply")
          : subagentReply
            ? t("execution.activity.subagentNeedsReply")
            : t("execution.activity.subtaskNeedsReply"),
      );
    }
    return {
      kind: approvals.length ? "approval" : "input",
      label:
        labels.length > 1
          ? t("execution.activity.needsApprovalAndReply")
          : labels[0]!,
      ...(approvals.length ? { approvals } : {}),
      ...(replies.length ? { replies } : {}),
    };
  }
  const open = [thread, ...children].filter(
    (value) => value.lifecycle === "open",
  );
  if (open.length) {
    const candidates = open.map((value) => ({
      thread: value,
      status: executionActivityStatus(value, isAvailable(value)),
    }));
    const picked =
      candidates.find((item) => item.status.kind === "running") ??
      candidates.find((item) => item.status.kind === "waiting") ??
      candidates[0]!;
    const rolePrefix = picked.thread.delegation
      ? t("execution.activity.roleSubagent")
      : t("execution.activity.roleSubtask");
    return thread.lifecycle !== "open" && picked.status.kind !== "unknown"
      ? {
          ...picked.status,
          label: t("execution.activity.childStatus", {
            role: rolePrefix,
            status: picked.status.label,
          }),
        }
      : picked.status;
  }
  const failedChildren = children.filter((value) => value.lifecycle === "failed");
  if (failedChildren.length > 0 && thread.lifecycle === "completed")
    return {
      kind: "failed",
      label: failedChildren.every((value) => !!value.delegation)
        ? t("execution.activity.subagentFailed")
        : t("execution.activity.subtaskFailed"),
    };
  return executionActivityStatus(thread, isAvailable(thread));
}

export function executionActivityCanReply(
  thread: ActivityThread,
  available: boolean,
): boolean {
  const { userInputRequest: request, continuation } = thread;
  return (
    available &&
    thread.lifecycle === "open" &&
    thread.controlState === "active" &&
    !!thread.projectId &&
    !!thread.conversationId &&
    !!request &&
    request.reply_allowed !== false &&
    request.thread_id === thread.id &&
    request.session_id === thread.sessionId &&
    request.context_id === thread.contextId &&
    continuation?.threadId === thread.id &&
    continuation.inputId === thread.inputId &&
    continuation.generation === request.thread_generation
  );
}

function approvalBelongsTo(
  entry: ExecutionAttention["approvals"][number],
  owner: ActivityThread,
): boolean {
  const request = entry.approval.request;
  return (
    owner.lifecycle === "open" &&
    request.session_id === owner.sessionId &&
    request.context_id === owner.contextId &&
    entry.scope.projectId === owner.projectId &&
    entry.scope.conversationId === owner.conversationId &&
    entry.scope.inputId === owner.inputId &&
    (request.thread_id
      ? request.thread_id === owner.id
      : !!request.root_turn_id && request.root_turn_id === owner.rootId) &&
    (!request.root_turn_id || request.root_turn_id === owner.rootId)
  );
}

/** Pending Human attention is separate from the parent's scheduler phase.
 * Match the original request's exact owner/causal branch, never a sibling
 * that happens to share a Session, input, title or selected project. */
export function executionActivityApprovals(
  thread: ActivityThread,
  threads: readonly ActivityThread[],
  attention?: ExecutionAttention,
  available?: (owner: ActivityThread) => boolean,
) {
  if (!attention?.available) return [];
  const group = [thread, ...executionActivityDescendants(thread, threads)];
  const owners = available ? group.filter(available) : group;
  return attention.approvals.filter((entry) =>
    owners.some((owner) => approvalBelongsTo(entry, owner)),
  );
}

export function executionActivityTime(thread: ActivityThread): string {
  return thread.outcome?.terminalKind === thread.lifecycle
    ? thread.outcome.createdAt
    : thread.updatedAt;
}

function timestampRank(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

/** Keep real Thread identities: two branches of one input are still two executions. */
export function executionActivityThreads(
  state: Workspace,
  threads: readonly ActivityThread[],
  scope: ExecutionReadScope,
  allWork: boolean,
  sharedDefault: boolean,
): ActivityThread[] {
  const byId = new Map<string, ActivityThread>();
  for (const thread of threads) {
    if (!allWork) {
      if (scope.artifactId) {
        const source = state.inputs.find(
          (input) => input.id === thread.inputId,
        );
        if (
          !source ||
          source.projectId !== thread.projectId ||
          source.artifactId !== scope.artifactId
        )
          continue;
      } else if (
        !scope.projectId ||
        thread.projectId === null ||
        thread.conversationId === null ||
        !inConversation(
          state,
          scope.conversationId ?? scope.projectId,
          {
            projectId: thread.projectId,
            conversationId: thread.conversationId,
          },
          sharedDefault,
        )
      )
        continue;
    }
    const previous = byId.get(thread.id);
    if (
      !previous ||
      thread.revision > previous.revision ||
      (thread.revision === previous.revision &&
        timestampRank(thread.updatedAt) > timestampRank(previous.updatedAt))
    )
      byId.set(thread.id, thread);
  }
  return [...byId.values()].filter(isExecutionActivityThread).sort((a, b) => {
    const open =
      Number(b.lifecycle === "open") - Number(a.lifecycle === "open");
    return (
      open ||
      timestampRank(executionActivityTime(b)) -
        timestampRank(executionActivityTime(a)) ||
      a.id.localeCompare(b.id)
    );
  });
}

export function executionActivityScope(
  thread: ActivityThread,
  state: Workspace,
): ExecutionReadScope {
  if (thread.delegation) {
    if (!thread.contextId)
      throw new Error(t("execution.activity.subagentScopeMissing"));
    return {
      runtime: {
        sessionId: thread.sessionId,
        contextId: thread.contextId,
        delegation: thread.delegation,
      },
      threadId: thread.id,
      artifactId: null,
    };
  }
  if (thread.projectId === null || thread.conversationId === null) {
    if (!thread.contextId)
      throw new Error(t("execution.activity.scopeMissing"));
    return {
      runtime: { sessionId: thread.sessionId, contextId: thread.contextId },
      threadId: thread.id,
      artifactId: null,
    };
  }
  const source = state.inputs.find(
    (input) =>
      input.id === thread.inputId && input.projectId === thread.projectId,
  );
  return {
    projectId: thread.projectId,
    conversationId: thread.conversationId,
    artifactId: source?.artifactId ?? null,
    ...(thread.inputId ? { inputId: thread.inputId } : {}),
    threadId: thread.id,
  };
}

/** Labels come from the original input or its exact delivery receipts, never
 * from the selected page, a nearby Session or prose in an execution title. */
export function executionActivityOrigin(
  thread: ActivityThread,
  state: Workspace,
  catalog: readonly { id: string; projectId: string; title: string }[],
  outputs: readonly ArtifactOutput[],
  scriptOutputs: readonly ScriptOutput[],
): string {
  const source = state.inputs.find(
    (input) =>
      input.id === thread.inputId &&
      input.projectId === thread.projectId &&
      (input.conversationId ?? input.projectId) === thread.conversationId,
  );
  const contentTitle = (id: string) =>
    state.artifacts.find((a) => a.id === id && a.projectId === thread.projectId)
      ?.title ??
    catalog.find(
      (entry) => entry.id === id && entry.projectId === thread.projectId,
    )?.title;
  const production =
    source?.scriptTarget &&
    state.scriptProductions.find(
      (p) =>
        p.id === source.scriptTarget!.productionId &&
        p.projectId === thread.projectId,
    );
  const titles = source?.artifactId
    ? [contentTitle(source.artifactId)]
    : source?.cognitiveObject
      ? [contentTitle(source.cognitiveObject.contentId)]
      : production
        ? [production.title]
        : [
            ...outputs
              .filter(
                (output) =>
                  output.inputId === thread.inputId &&
                  output.projectId === thread.projectId,
              )
              .map((output) => contentTitle(output.artifactId)),
            ...scriptOutputs
              .filter(
                (output) =>
                  output.inputId === thread.inputId &&
                  output.projectId === thread.projectId,
              )
              .map((output) => output.productionTitle),
          ];
  const project = state.projects.find(
    (p) => p.id === thread.projectId && (p.kind ?? "project") === "project",
  );
  return [
    ...new Set(
      [...titles, project?.title].filter((title): title is string => !!title),
    ),
  ].join(" · ");
}

/** Exclude only a fresh, exactly attributed queued/paused schedule. Real
 * running/runnable work wins over the schedule snapshot, including children. */
export function executionActivityIsDeferred(
  thread: ActivityThread,
  runtime: ConversationRuntime,
): boolean {
  if (
    thread.lifecycle !== "open" ||
    !["idle", "waiting"].includes(thread.phase) ||
    !runtime.connected ||
    !runtime.activity?.available ||
    !runtime.activity.schedulesAvailable
  )
    return false;
  if (
    thread.deferredSchedule &&
    ["queued", "paused"].includes(thread.deferredSchedule.status) &&
    !thread.userInputRequest &&
    !thread.waitKinds?.some(
      (kind) => kind !== "timer" && kind !== "schedule_resume",
    )
  )
    return true;
  return (
    runtime.activity.schedules?.some(
      (schedule) =>
        ["queued", "paused"].includes(schedule.status) &&
        schedule.threadId === thread.id &&
        schedule.inputId === thread.inputId &&
        schedule.projectId === thread.projectId &&
        schedule.conversationId === thread.conversationId &&
        schedule.sessionId === thread.sessionId &&
        schedule.rootId === thread.rootId &&
        schedule.contextId === thread.contextId,
    ) ?? false
  );
}

export function executionActivityDateGroups(
  threads: readonly ActivityThread[],
  now = new Date(),
) {
  const dateKey = (date: Date) =>
    `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const groups = new Map<
    string,
    { key: string; label: string; threads: ActivityThread[] }
  >();
  for (const thread of threads) {
    const date = new Date(executionActivityTime(thread));
    const valid = Number.isFinite(date.getTime());
    const key = valid ? dateKey(date) : "unknown";
    const label = !valid
      ? t("execution.activity.timeUnverified")
      : key === dateKey(now)
        ? t("execution.activity.today")
        : key === dateKey(yesterday)
          ? t("execution.activity.yesterday")
          : getLocale() === "en"
            ? formatShortDate(date, {
                year: "numeric",
                month: "short",
                day: "numeric",
              })
            : t("execution.activity.dateLabel", {
                year: date.getFullYear(),
                month: date.getMonth() + 1,
                day: date.getDate(),
              });
    const group = groups.get(key) ?? { key, label, threads: [] };
    group.threads.push(thread);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function executionActivityClock(thread: ActivityThread): string {
  const date = new Date(executionActivityTime(thread));
  return Number.isFinite(date.getTime())
    ? formatTime(date, {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : t("execution.activity.timeUnverified");
}

/** Input-linked background work keeps its own branch-status priority. */
export function inputExecutionActivityPresentation(
  runtime: ConversationRuntime,
  item: Pick<RecordedInput, "id"> | null | undefined,
  online: boolean | null | undefined,
): Readonly<{
  activeBranch: boolean;
  workStatus: ActivityStatus | undefined;
}> {
  const activeBranches =
    item && online
      ? activeExecutionThreads(runtime).filter((t) => t.inputId === item.id)
      : [];
  const activeBranch = activeBranches.length > 0;
  const branchStatuses = activeBranches.map((thread) =>
    executionActivityStatus(thread, true),
  );
  const workStatus =
    branchStatuses.find((s) => s.kind === "running") ??
    branchStatuses.find((s) => s.kind === "unknown") ??
    branchStatuses.find((s) => s.kind === "paused") ??
    branchStatuses[0];
  return { activeBranch, workStatus };
}

/** Collect the authorized overview before the renderer's separate thread prose. */
export function executionActivityOverview(
  state: Workspace,
  threads: readonly ActivityThread[],
  scope: ExecutionReadScope,
  allWork: boolean,
  sharedDefault: boolean,
  runtime: ConversationRuntime,
): Readonly<{
  activityThreads: ActivityThread[];
  active: ActivityThread[];
  recent: ReturnType<typeof executionActivityDateGroups>;
  activeCount: number;
  activityAvailable: boolean;
  activityComplete: boolean;
}> {
  const activityThreads = executionActivityThreads(
    state,
    threads,
    scope,
    allWork,
    sharedDefault,
  );
  const groupedActivities = executionActivityRoots(activityThreads);
  const hasOpenWork = (t: ActivityThread) =>
    t.lifecycle === "open" ||
    executionActivityDescendants(t, activityThreads).some(
      (child) => child.lifecycle === "open",
    );
  const active = groupedActivities.filter((t) =>
    [t, ...executionActivityDescendants(t, activityThreads)].some(
      (thread) =>
        thread.lifecycle === "open" &&
        !executionActivityIsDeferred(thread, runtime),
    ),
  );
  const recent = executionActivityDateGroups(
    groupedActivities.filter((t) => !hasOpenWork(t)),
  );
  const activeCount = active.length;
  const activityAvailable =
    runtime.connected && runtime.activity?.available === true;
  const activityComplete =
    activityAvailable &&
    (runtime.activity?.openWorkComplete ?? !runtime.activity?.truncated);
  return {
    activityThreads,
    active,
    recent,
    activeCount,
    activityAvailable,
    activityComplete,
  };
}

/** Read bounded-count quality only in the original post-thread-summary phase. */
export function executionActivityOverviewSummary(
  runtime: ConversationRuntime,
  activityAvailable: boolean,
  activeCount: number,
): string {
  const activitySummary = !activityAvailable
    ? t("execution.activity.workStatusUnverified")
    : (
          runtime.activity?.openWorkComplete === undefined
            ? runtime.activity?.truncated
            : !runtime.activity.openWorkComplete
        )
      ? activeCount
        ? t("execution.activity.atLeastActiveCount", { count: activeCount })
        : t("execution.activity.workStatusUnverified")
      : t("execution.activity.activeCount", { count: activeCount });
  return activitySummary;
}
