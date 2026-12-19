import type { HistoryCursor, PlatformHistory } from "../platform-client.js";
import { t } from "../i18n/index.js";
import { scriptOutputKey } from "../../../../packages/core/src/script-delivery.js";
import { reconcileConversationPublications } from "../../../../packages/core/src/conversation-publications.js";

export type HistoryScope = { projectId: string; conversationId: string };
export type CachedHistory = {
  scope: HistoryScope;
  version: string;
  value: PlatformHistory;
};
type HistoryProjection = CachedHistory & { catalogVersion: number };
export type HistoryPageReader = (
  scope: HistoryScope,
  before?: HistoryCursor,
  signal?: AbortSignal,
) => Promise<PlatformHistory>;
export type HistoryConnection = {
  identityGeneration: string;
  readPage: HistoryPageReader;
};
export type HistoryHead =
  | { kind: "cached"; value: PlatformHistory }
  | { kind: "read"; pending: Promise<PlatformHistory> };

/** The latest window owns connection/attention state; older windows only
 * contribute timeline rows. These are authorized projections, not storage. */
export function mergePlatformHistories(
  latest: PlatformHistory,
  older: PlatformHistory,
  nextCursor = older.nextCursor,
): PlatformHistory {
  const byId = <T extends { id: string; createdAt: string }>(
    previous: T[],
    current: T[],
  ) =>
    [
      ...new Map(
        [...previous, ...current].map((item) => [item.id, item]),
      ).values(),
    ].sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  return {
    inputs: byId(older.inputs, latest.inputs),
    ...(older.objectReferences || latest.objectReferences ? {
      objectReferences: {
        ...older.objectReferences,
        ...Object.fromEntries(latest.inputs.map(input => [
          input.id, latest.objectReferences?.[input.id] ?? {items:[],next:null},
        ])),
      },
    } : {}),
    scriptOutputs: [
      ...new Map(
        [...older.scriptOutputs, ...latest.scriptOutputs].map((output) => [
          scriptOutputKey(output),
          output,
        ]),
      ).values(),
    ].sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) ||
        a.commandId.localeCompare(b.commandId),
    ),
    nextCursor,
    runtime: {
      ...latest.runtime,
      deliveries: [
        ...new Map(
          [...older.runtime.deliveries, ...latest.runtime.deliveries].map(
            (delivery) => [delivery.inputId, delivery],
          ),
        ).values(),
      ],
      messages: reconcileConversationPublications(
        byId(older.runtime.messages, latest.runtime.messages),
      ),
    },
  };
}
function overlappingHistory(left: PlatformHistory, right: PlatformHistory) {
  const known = new Set([
    ...right.inputs.map((input) => input.id),
    ...right.runtime.messages.map((message) => message.id),
  ]);
  return (
    left.inputs.some((input) => known.has(input.id)) ||
    left.runtime.messages.some((message) => known.has(message.id))
  );
}

/** A changed version only retains an older authorized window when the fresh
 * window overlaps and no retained delivery can still change state. */
export function readHistoryHead(
  readPage: HistoryPageReader,
  scope: HistoryScope,
  historyVersion: string | undefined,
  cachedHistory: CachedHistory | undefined,
  signal?: AbortSignal,
): HistoryHead {
  const matchingHistory =
    cachedHistory?.scope.projectId === scope.projectId &&
    cachedHistory.scope.conversationId === scope.conversationId
      ? cachedHistory
      : undefined;
  if (matchingHistory && matchingHistory.version === historyVersion)
    return { kind: "cached", value: matchingHistory.value };
  const pending = (async () => {
    const latest = await readPage(scope, undefined, signal);
    return matchingHistory &&
      overlappingHistory(latest, matchingHistory.value) &&
      !matchingHistory.value.runtime.deliveries.some((delivery) =>
        ["queued", "sending", "running"].includes(delivery.state),
      )
      ? mergePlatformHistories(latest, matchingHistory.value)
      : latest;
  })();
  return { kind: "read", pending };
}

/** One selected conversation's disposable head and explicitly loaded pages.
 * Workspace refresh/authentication still own publication and invalidation.
 * Construction performs no read, subscription, timer or persistence. */
export function createConversationHistory(ports: {
  connection: () => HistoryConnection | undefined;
  currentIdentity: () => string | undefined;
  pendingRefresh: () => Promise<boolean> | null;
  refreshProjection: () => Promise<boolean>;
  invalidateProjectionReuse: () => void;
}) {
  let selectedScope: HistoryScope | null = null;
  let cache: HistoryProjection | null = null;
  const recentCaches = new Map<string, HistoryProjection>();
  const MAX_HISTORY_CACHE_ENTRIES = 10;
  let loadingEarlier: Promise<void> | null = null;
  const scopeKey = (scope: HistoryScope) =>
    `${scope.projectId}:${scope.conversationId}`;
  const rememberCache = (entry: HistoryProjection) => {
    const key = scopeKey(entry.scope);
    recentCaches.delete(key);
    recentCaches.set(key, entry);
    while (recentCaches.size > MAX_HISTORY_CACHE_ENTRIES) {
      const oldest = recentCaches.keys().next().value;
      if (oldest === undefined) break;
      recentCaches.delete(oldest);
    }
  };
  const stillCurrent = (
    captured: HistoryProjection,
    connection: HistoryConnection,
  ) =>
    cache === captured &&
    ports.currentIdentity() === connection.identityGeneration &&
    selectedScope?.projectId === captured.scope.projectId &&
    selectedScope.conversationId === captured.scope.conversationId;
  const assertCursorProgress = (
    before: HistoryCursor,
    older: PlatformHistory,
  ) => {
    if (
      older.nextCursor &&
      (older.nextCursor.createdAt > before.createdAt ||
        (older.nextCursor.createdAt === before.createdAt &&
          older.nextCursor.id >= before.id))
    )
      throw new Error(t("common_data.history.cursorStalled"));
  };
  async function selectScope(scope: HistoryScope) {
    if (
      selectedScope?.projectId === scope.projectId &&
      selectedScope.conversationId === scope.conversationId
    )
      return;
    selectedScope = scope;
    const refreshing = ports.pendingRefresh();
    if (refreshing) await refreshing;
    await ports.refreshProjection();
  }
  async function loadEarlier() {
    if (loadingEarlier) return loadingEarlier;
    loadingEarlier = (async () => {
      const refreshing = ports.pendingRefresh();
      if (refreshing) await refreshing;
      const captured = cache;
      const connection = ports.connection();
      let before = captured?.value.nextCursor;
      if (!captured || !connection || !before) return;
      let history = captured.value;
      const signal = AbortSignal.timeout(15000);
      // One click may cross four invisible server windows, on one budget.
      for (let window = 0; window < 4 && before; window++) {
        const older = await connection.readPage(captured.scope, before, signal);
        assertCursorProgress(before, older);
        if (!stillCurrent(captured, connection)) return;
        history = mergePlatformHistories(history, older, older.nextCursor);
        before = older.nextCursor;
        // Recovery metadata remains available to status presentation, but its
        // empty body cannot satisfy a request for earlier readable messages.
        if (
          older.inputs.length ||
          older.runtime.messages.some((message) => message.text.trim())
        )
          break;
      }
      cache = { ...captured, value: history };
      rememberCache(cache);
      ports.invalidateProjectionReuse();
      await ports.refreshProjection();
    })().finally(() => {
      // Preserve the existing single paging slot, including clear while a
      // request is pending. Clearing projections does not cancel this promise.
      loadingEarlier = null;
    });
    return loadingEarlier;
  }
  async function loadUntil(messageId: string): Promise<boolean> {
    if (loadingEarlier) await loadingEarlier;
    const captured = cache;
    const connection = ports.connection();
    if (!captured || !connection) return false;
    const contains = (history: PlatformHistory) =>
      history.inputs.some((input) => input.id === messageId) ||
      history.runtime.messages.some((message) => message.id === messageId);
    if (contains(captured.value)) return true;
    let found = false;
    loadingEarlier = (async () => {
      let history = captured.value;
      // Explicit source jumps have a separate 15s budget for each page.
      for (let page = 0; history.nextCursor && page < 200; page++) {
        const before = history.nextCursor;
        const older = await connection.readPage(
          captured.scope,
          before,
          AbortSignal.timeout(15000),
        );
        assertCursorProgress(before, older);
        if (!stillCurrent(captured, connection))
          throw new Error(t("common_data.history.conversationChanged"));
        history = mergePlatformHistories(history, older, older.nextCursor);
        found = contains(history);
        if (found) break;
      }
      cache = { ...captured, value: history };
      rememberCache(cache);
      ports.invalidateProjectionReuse();
      await ports.refreshProjection();
      if (!found && history.nextCursor)
        throw new Error(
          t("common_data.history.referenceOlder"),
        );
    })().finally(() => {
      loadingEarlier = null;
    });
    await loadingEarlier;
    return found;
  }
  return {
    selectScope,
    loadEarlier,
    loadUntil,
    captureSelection: () => selectedScope,
    isSelectionCurrent: (captured: HistoryScope | null) =>
      selectedScope === captured,
    cachedForCatalog: (catalogVersion: number) => {
      if (selectedScope) {
        const hit = recentCaches.get(scopeKey(selectedScope));
        if (hit && hit.catalogVersion === catalogVersion) return hit;
      }
      return cache?.catalogVersion === catalogVersion ? cache : undefined;
    },
    // Called only after the Client invalidates identity/access changes.
    // This retains a same-scope old window, never certifies a fresh head.
    retainedForUnavailable: (scope: HistoryScope | null) => {
      if (!scope) return undefined;
      const hit = recentCaches.get(scopeKey(scope));
      if (hit) return hit;
      return cache?.scope.projectId === scope.projectId &&
        cache.scope.conversationId === scope.conversationId
        ? cache
        : undefined;
    },
    commitProjection(
      resolvedScope: HistoryScope | null,
      history: PlatformHistory | null,
      historyVersion: string | undefined,
      catalogVersion: number,
    ) {
      selectedScope = resolvedScope;
      if (history && resolvedScope && historyVersion) {
        cache = {
          version: historyVersion,
          catalogVersion,
          scope: resolvedScope,
          value: history,
        };
        rememberCache(cache);
      } else {
        if (resolvedScope) recentCaches.delete(scopeKey(resolvedScope));
        cache = null;
      }
    },
    get olderCursor() {
      return cache?.value.nextCursor ?? null;
    },
    clear() {
      selectedScope = null;
      cache = null;
      recentCaches.clear();
    },
  };
}
export type ConversationHistory = ReturnType<typeof createConversationHistory>;
