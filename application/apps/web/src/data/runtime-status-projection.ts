import type { ConversationRuntime } from "../../../../packages/core/src/conversation.js";
import type { ApplicationInstance } from "../../../../packages/core/src/applications.js";
import type { HistoryScope } from "./conversation-history.js";

export type StructuralNavigationKeyInput = {
  boot: unknown;
  catalogVersion: number;
  revisions: unknown;
  historyVersion: string | undefined;
  activityByProject: Record<string, string>;
  instances: readonly ApplicationInstance[];
  preferences: unknown;
  contentScope: string | undefined;
  recentContentIds: readonly string[];
  requestedScope: HistoryScope | null;
  savedInputIds: readonly string[];
};

/**
 * Keys directory, window, preference, and conversation-history identity without
 * mixing in live runtime status (`activity` / `attention` / `deliveries`).
 */
export function buildStructuralNavigationKey(
  input: StructuralNavigationKeyInput,
): string {
  return JSON.stringify({
    boot: input.boot,
    catalogVersion: input.catalogVersion,
    revisions: input.revisions,
    historyVersion: input.historyVersion,
    activityByProject: input.activityByProject,
    instances: input.instances,
    preferences: input.preferences,
    contentScope: input.contentScope,
    recentContentIds: input.recentContentIds,
    requestedScope: input.requestedScope,
    savedInputIds: input.savedInputIds,
  });
}

/**
 * Merges the latest active delivery states onto retained deliveries by `inputId`
 * while preserving deterministic order.
 */
export function mergeRuntimeDeliveries(
  previousDeliveries: ConversationRuntime["deliveries"],
  incomingDeliveries: ConversationRuntime["deliveries"],
): ConversationRuntime["deliveries"] {
  if (!incomingDeliveries.length) return previousDeliveries;
  if (!previousDeliveries.length) return [...incomingDeliveries];
  const merged = new Map<
    string,
    ConversationRuntime["deliveries"][number]
  >();
  for (const delivery of previousDeliveries) {
    merged.set(delivery.inputId, delivery);
  }
  for (const delivery of incomingDeliveries) {
    merged.set(delivery.inputId, delivery);
  }
  return [...merged.values()];
}

export type RuntimeProjectionContainer = {
  runtime: ConversationRuntime;
};

function withRetainedHistoryVersion(
  accepted: ConversationRuntime["activity"],
  changed: ConversationRuntime["activity"],
): ConversationRuntime["activity"] {
  if (
    !changed ||
    changed.historyVersion !== undefined ||
    accepted?.historyVersion === undefined
  )
    return changed;
  return { ...changed, historyVersion: accepted.historyVersion };
}

function mergeActivityPage(
  accepted: ConversationRuntime["activity"],
  changed: ConversationRuntime["activity"],
): ConversationRuntime["activity"] {
  if (!changed?.projectionLimited || !accepted)
    return withRetainedHistoryVersion(accepted, changed);
  // A bounded live hint can update records it includes. Omitted entries from
  // an explicitly opened page remain readable but cannot authorize controls
  // or count as current when their Context is not observed in this frame.
  const join = <T extends { id: string }>(previous: readonly T[], next: readonly T[]) =>
    [...new Map([...previous, ...next].map((row) => [row.id, row])).values()];
  const seen = new Set((changed.readScopes ?? []).map(({ contextId }) => contextId));
  const received = new Set(changed.threads.map(({ id }) => id));
  const retained = accepted.threads.filter(({ id, lifecycle }) =>
    lifecycle !== "open" || received.has(id),
  );
  return withRetainedHistoryVersion(accepted, {
    ...changed,
    threads: join(retained, changed.threads),
    readScopes: [
      ...(changed.readScopes ?? []),
      ...(accepted.readScopes ?? []).filter(({ contextId }) => !seen.has(contextId)).map((scope) => ({
        ...scope,
        currentAvailable: false,
        historyAvailable: false,
        historyRetained: scope.historyAvailable || scope.historyRetained === true,
      })),
    ],
  });
}

/**
 * Projects a newly authorized runtime status snapshot onto the current state
 * without modifying directory catalogs, workspace inputs, or chat messages.
 */
export function applyLiveRuntimeProjection<T extends RuntimeProjectionContainer>(
  previous: T,
  incomingRuntime: ConversationRuntime,
  reconcileAttention?: (
    attention: NonNullable<ConversationRuntime["attention"]>,
  ) => NonNullable<ConversationRuntime["attention"]>,
): T {
  const reconciledAttention =
    incomingRuntime.attention && reconcileAttention
      ? reconcileAttention(incomingRuntime.attention)
      : incomingRuntime.attention;
  return {
    ...previous,
    runtime: {
      ...incomingRuntime,
      ...(reconciledAttention ? { attention: reconciledAttention } : {}),
      activity: mergeActivityPage(previous.runtime.activity, incomingRuntime.activity),
      messages: previous.runtime.messages,
      deliveries: mergeRuntimeDeliveries(
        previous.runtime.deliveries,
        incomingRuntime.deliveries,
      ),
    },
  };
}

/** A live frame can certify current work, not the conflicted history read. */
export function retainRuntimeAfterNavigationConflict(
  runtime: ConversationRuntime,
  error: string,
  hasLiveObservation: boolean,
): ConversationRuntime {
  const activity = runtime.activity;
  return {
    ...runtime,
    error,
    ...(!hasLiveObservation && { attention: undefined }),
    ...(activity && {
      activity: {
        ...activity,
        ...(!hasLiveObservation && {
          available: false,
          openWorkComplete: false,
          schedulesAvailable: false,
          delegationsAvailable: false,
        }),
        readScopes: activity.readScopes?.map((scope) => ({
          ...scope,
          currentAvailable: hasLiveObservation && scope.currentAvailable,
          historyAvailable: false,
          historyRetained: scope.historyAvailable || scope.historyRetained,
        })),
      },
    }),
  };
}
