import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChannelAccountView,
  ChannelDeliveryView,
  ChannelLiveEvent,
} from "../../../../packages/core/src/channels.js";
import { subscribeChannelEvents } from "../application-transport.js";
import { t } from "../i18n/index.js";
import { useObservedRead } from "../useObservedRead.js";
import {
  getChannelAccount,
  listChannelAccounts,
  listChannelDeliveries,
  type ChannelAccountsPage,
} from "./channel-client.js";

const sharedChannelListeners = new Set<(event: ChannelLiveEvent) => void>();
let disposeSharedChannelStream: (() => void) | null = null;

/**
 * Module-level refcounted `/channels/stream` connection shared by visible
 * channel consumers (`DialogueChannelList`, `useActiveChannelAccount`,
 * `useChannelDeliveries`). Opens strictly when subscriber count goes 0 -> 1 and
 * closes immediately when it returns to 0.
 */
function subscribeSharedChannelEvents(
  listener: (event: ChannelLiveEvent) => void,
): () => void {
  sharedChannelListeners.add(listener);
  if (sharedChannelListeners.size === 1 && !disposeSharedChannelStream) {
    disposeSharedChannelStream = subscribeChannelEvents(
      { kind: "channels" },
      (event) => {
        for (const fn of [...sharedChannelListeners]) {
          try {
            fn(event);
          } catch {
            // Isolate consumer errors.
          }
        }
      },
    );
  }
  return () => {
    sharedChannelListeners.delete(listener);
    if (sharedChannelListeners.size === 0 && disposeSharedChannelStream) {
      disposeSharedChannelStream();
      disposeSharedChannelStream = null;
    }
  };
}

function messageFromError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Bounded, demand-driven channel account list for visible surfaces
 * (`DialogueChannelList` when expanded, `SettingsChannelsSection` when active).
 * Does zero I/O while `enabled === false` and performs no healthy-idle polling.
 */
export function useChannelAccounts({
  enabled,
  revision,
  limit = 20,
}: {
  enabled: boolean;
  revision: number;
  limit?: number;
}) {
  const [accounts, setAccounts] = useState<ChannelAccountView[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] =
    useState<ChannelAccountsPage["nextCursor"]>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>("");

  const extraPages = useRef<ChannelAccountView[]>([]);
  const loadMoreController = useRef<AbortController | null>(null);
  const mutatedRevisions = useRef(new Map<string, number>());
  const deletedIds = useRef(new Set<string>());

  useEffect(() => {
    if (!enabled) {
      loadMoreController.current?.abort();
      loadMoreController.current = null;
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    setLoading(true);
  }, [enabled, limit]);

  const mergeAccounts = useCallback((base: ChannelAccountView[]) => {
    const merged = new Map<string, ChannelAccountView>();
    for (const item of [...base, ...extraPages.current]) {
      if (deletedIds.current.has(item.accountId)) continue;
      merged.set(item.accountId, item);
    }
    return [...merged.values()].sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt < b.updatedAt ? 1 : -1;
      }
      return a.accountId < b.accountId ? 1 : a.accountId > b.accountId ? -1 : 0;
    });
  }, []);

  const refresh = useObservedRead<ChannelAccountsPage>({
    scope: `channels:list:${limit}`,
    enabled,
    revision,
    invalidation: "coalesce",
    read: (signal) => listChannelAccounts({ limit }, signal),
    publish: (page) => {
      setError("");
      setLoading(false);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      setAccounts((prev) => {
        const prevMap = new Map(prev.map((a) => [a.accountId, a]));
        const reconciledPage = page.accounts.map((fresh) => {
          const guardedRev = mutatedRevisions.current.get(fresh.accountId);
          const existing = prevMap.get(fresh.accountId);
          if (
            guardedRev !== undefined &&
            existing &&
            fresh.revision < guardedRev
          ) {
            return existing;
          }
          if (guardedRev !== undefined && fresh.revision >= guardedRev) {
            mutatedRevisions.current.delete(fresh.accountId);
          }
          return fresh;
        });
        for (const cached of extraPages.current) {
          const idx = reconciledPage.findIndex(
            (a) => a.accountId === cached.accountId,
          );
          if (idx !== -1) {
            // Item promoted onto page 1, drop duplicate from extra buffer.
            extraPages.current = extraPages.current.filter(
              (a) => a.accountId !== cached.accountId,
            );
          }
        }
        return mergeAccounts(reconciledPage);
      });
    },
    failed: (err) => {
      setLoading(false);
      setError(messageFromError(err, t("channels.error.loadList")));
    },
  });

  useEffect(() => {
    if (!enabled) return;
    return subscribeSharedChannelEvents((event) => {
      if (event.type === "account_status") {
        setAccounts((prev) =>
          prev.map((item) =>
            item.accountId === event.accountId
              ? {
                  ...item,
                  status: event.status,
                  lastError: event.lastError,
                }
              : item,
          ),
        );
      } else if (event.type === "owner_claimed") {
        setAccounts((prev) =>
          prev.map((item) =>
            item.accountId === event.accountId
              ? {
                  ...item,
                  ownerPeerId: event.ownerPeerId,
                  ownerClaimPending: false,
                  claimCode: null,
                  claimExpiresAt: null,
                }
              : item,
          ),
        );
      }
    });
  }, [enabled]);

  const loadMore = useCallback(async () => {
    if (!enabled || loadingMore || !hasMore || !nextCursor) return;
    loadMoreController.current?.abort();
    const controller = new AbortController();
    loadMoreController.current = controller;
    setLoadingMore(true);
    try {
      const page = await listChannelAccounts(
        {
          limit,
          afterUpdatedAt: nextCursor.updatedAt,
          afterAccountId: nextCursor.accountId,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      extraPages.current = [...extraPages.current, ...page.accounts];
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      setAccounts((prev) => mergeAccounts(prev));
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(messageFromError(err, t("channels.error.loadMore")));
      }
    } finally {
      if (loadMoreController.current === controller) {
        loadMoreController.current = null;
        setLoadingMore(false);
      }
    }
  }, [enabled, loadingMore, hasMore, nextCursor, limit, mergeAccounts]);

  const upsertAccount = useCallback((updated: ChannelAccountView) => {
    deletedIds.current.delete(updated.accountId);
    mutatedRevisions.current.set(updated.accountId, updated.revision);
    setAccounts((prev) => {
      const idx = prev.findIndex((a) => a.accountId === updated.accountId);
      if (idx === -1) return [updated, ...prev];
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
    const extraIdx = extraPages.current.findIndex(
      (a) => a.accountId === updated.accountId,
    );
    if (extraIdx !== -1) {
      const nextExtra = [...extraPages.current];
      nextExtra[extraIdx] = updated;
      extraPages.current = nextExtra;
    }
  }, []);

  const removeAccount = useCallback((accountId: string) => {
    deletedIds.current.add(accountId);
    extraPages.current = extraPages.current.filter(
      (a) => a.accountId !== accountId,
    );
    setAccounts((prev) => prev.filter((a) => a.accountId !== accountId));
  }, []);

  return {
    accounts,
    hasMore,
    loading,
    loadingMore,
    error,
    refresh,
    loadMore,
    upsertAccount,
    removeAccount,
  };
}

/**
 * Exact point read + live status patch for a single active channel conversation.
 * Remains completely silent (zero RPC/SSE) when `conversationId` is absent.
 */
export function useActiveChannelAccount({
  conversationId,
  revision,
}: {
  conversationId: string | null;
  revision: number;
}) {
  const [account, setAccount] = useState<ChannelAccountView | null>(null);
  const [error, setError] = useState("");
  const mutatedRevision = useRef<{ accountId: string; revision: number } | null>(
    null,
  );

  useEffect(() => {
    if (!conversationId) {
      setAccount(null);
      setError("");
      mutatedRevision.current = null;
    }
  }, [conversationId]);

  const refresh = useObservedRead<ChannelAccountView | null>({
    scope: `channels:conv:${conversationId ?? ""}`,
    enabled: Boolean(conversationId),
    revision,
    invalidation: "coalesce",
    read: (signal) => getChannelAccount({ conversationId: conversationId! }, signal),
    publish: (fetched) => {
      setError("");
      if (!fetched) {
        setAccount(null);
        return;
      }
      setAccount((prev) => {
        if (
          mutatedRevision.current &&
          mutatedRevision.current.accountId === fetched.accountId &&
          fetched.revision < mutatedRevision.current.revision &&
          prev
        ) {
          return prev;
        }
        mutatedRevision.current = null;
        return fetched;
      });
    },
    failed: (err) => {
      setError(messageFromError(err, t("channels.error.readStatus")));
    },
  });

  useEffect(() => {
    if (!conversationId) return;
    return subscribeSharedChannelEvents((event) => {
      setAccount((prev) => {
        if (!prev) return prev;
        if (
          event.type === "account_status" &&
          prev.accountId === event.accountId
        ) {
          return {
            ...prev,
            status: event.status,
            lastError: event.lastError,
          };
        }
        if (
          event.type === "owner_claimed" &&
          prev.accountId === event.accountId
        ) {
          return {
            ...prev,
            ownerPeerId: event.ownerPeerId,
            ownerClaimPending: false,
            claimCode: null,
            claimExpiresAt: null,
          };
        }
        return prev;
      });
    });
  }, [conversationId]);

  const applyAccount = useCallback((updated: ChannelAccountView | null) => {
    if (updated) {
      mutatedRevision.current = {
        accountId: updated.accountId,
        revision: updated.revision,
      };
    } else {
      mutatedRevision.current = null;
    }
    setAccount(updated);
  }, []);

  return { account, error, refresh, applyAccount };
}

/**
 * Bounded outbound delivery map + live receipt subscription for the active
 * channel thread only. Keys: `seq:${runtimeEventSeq}` (exact) and `in:${runtimeInputId}`.
 */
export function useChannelDeliveries({
  accountId,
  revision,
}: {
  accountId: string | null;
  revision: number;
}) {
  const [deliveries, setDeliveries] = useState<ChannelDeliveryView[]>([]);

  useEffect(() => {
    if (!accountId) setDeliveries([]);
  }, [accountId]);

  const refresh = useObservedRead<{ deliveries: ChannelDeliveryView[] }>({
    scope: `channels:deliveries:${accountId ?? ""}`,
    enabled: Boolean(accountId),
    revision,
    invalidation: "coalesce",
    read: (signal) =>
      listChannelDeliveries({ accountId: accountId!, limit: 50 }, signal),
    publish: (page) => {
      setDeliveries(
        page.deliveries.filter((item) => item.direction === "outbound"),
      );
    },
    failed: () => {
      // Non-fatal auxiliary metadata; never interrupt conversation display.
    },
  });

  useEffect(() => {
    if (!accountId) return;
    return subscribeSharedChannelEvents((event) => {
      if (event.type !== "delivery_receipt" || event.accountId !== accountId) {
        return;
      }
      setDeliveries((prev) => {
        const idx = prev.findIndex((d) => d.deliveryId === event.deliveryId);
        const nowIso = new Date().toISOString();
        if (idx !== -1) {
          const next = [...prev];
          next[idx] = {
            ...next[idx]!,
            state: event.state,
            errorClass: event.errorClass,
            updatedAt: nowIso,
          };
          return next;
        }
        const synthetic: ChannelDeliveryView = {
          deliveryId: event.deliveryId,
          accountId: event.accountId,
          direction: "outbound",
          externalMessageId: null,
          runtimeSessionId: null,
          runtimeInputId: event.runtimeInputId,
          runtimeEventSeq: event.runtimeEventSeq,
          origin: "im",
          state: event.state,
          peerId: null,
          deliveryMode: "final_reply",
          replyToMessageId: null,
          errorClass: event.errorClass,
          attemptCount: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        return [synthetic, ...prev].slice(0, 50);
      });
    });
  }, [accountId]);

  const deliveryMap = useMemo(() => {
    const map = new Map<string, ChannelDeliveryView>();
    for (const item of deliveries) {
      if (item.runtimeEventSeq !== null) {
        const seqKey = `seq:${item.runtimeEventSeq}`;
        if (!map.has(seqKey)) map.set(seqKey, item);
      }
      if (item.runtimeInputId) {
        const inKey = `in:${item.runtimeInputId}`;
        if (!map.has(inKey)) map.set(inKey, item);
      }
    }
    return map;
  }, [deliveries]);

  const applyDelivery = useCallback((updated: ChannelDeliveryView) => {
    setDeliveries((prev) => {
      const idx = prev.findIndex((d) => d.deliveryId === updated.deliveryId);
      if (idx === -1) return [updated, ...prev].slice(0, 50);
      const next = [...prev];
      next[idx] = updated;
      return next;
    });
  }, []);

  return { deliveries, deliveryMap, refresh, applyDelivery };
}
