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
      messages: previous.runtime.messages,
      deliveries: mergeRuntimeDeliveries(
        previous.runtime.deliveries,
        incomingRuntime.deliveries,
      ),
    },
  };
}
