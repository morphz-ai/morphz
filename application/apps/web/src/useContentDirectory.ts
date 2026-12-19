import { useEffect, useRef, useState } from "react";
import {
  contentCursorFor,
  type ContentCursor,
  type ContentSort,
  type PlatformContent,
} from "./platform-client.js";
import type { WorkspaceClient } from "./client.js";
import {
  contentDirectoryCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import type { SearchHit } from "../../../packages/core/src/retrieval.js";
import {
  readContentSearchPage,
  type ContentSearchPage,
} from "./content-search-page.js";
import { t } from "./i18n/index.js";

const PAGE_SIZE = 50;

async function readPage(
  client: WorkspaceClient,
  options: {
    projectId?: string;
    appIds?: string[];
    kind?: string;
    kinds?: string[];
    availability?: string;
    archived?: "exclude" | "only" | "all";
    pinnedOnly?: boolean;
    starredOnly?: boolean;
    tags?: string[];
    query?: string;
    sort: ContentSort;
  },
  signal: AbortSignal,
  before?: ContentCursor,
) {
  // Look one row ahead. A separate count may have changed between requests;
  // it must never decide whether later pages remain reachable.
  const page = await client.listContentPage(
    { ...options, limit: PAGE_SIZE + 1, before },
    signal,
  );
  const items = page.items.slice(0, PAGE_SIZE);
  return {
    items,
    nextCursor:
      page.items.length > PAGE_SIZE
        ? contentCursorFor(items[items.length - 1]!, options)
        : null,
  };
}

/** One authorized directory page at a time. A scope change discards the old
 * page immediately, so a late reply cannot show another project's titles. */
export function useContentDirectory(
  client: WorkspaceClient,
  options: {
    projectId?: string;
    appIds?: string[];
    kind?: string;
    kinds?: string[];
    availability?: string;
    archived?: "exclude" | "only" | "all";
    pinnedOnly?: boolean;
    starredOnly?: boolean;
    tags?: string[];
    query?: string;
    sort: ContentSort;
  },
  enabled = true,
  withBodyMatches = false,
) {
  const searchBody = withBodyMatches && !!options.query?.trim();
  const scopeKey = JSON.stringify([
    client.boot?.centerId,
    client.boot?.principalId,
    client.boot?.csrfToken,
    client.contentAccessGeneration,
    enabled,
    searchBody,
    options,
  ]);
  const key = JSON.stringify([scopeKey, client.contentCatalogVersion]);
  type Result = {
    key: string;
    scopeKey: string;
    items: PlatformContent[];
    count: number | null;
    nextCursor: ContentCursor | null;
    busy: boolean;
    error: string;
    searchError: string;
    matches: SearchHit[];
    searchPage?: ContentSearchPage;
  };
  const blank = (): Result => ({
    key,
    scopeKey,
    items: [],
    count: null,
    nextCursor: null,
    busy: true,
    error: "",
    searchError: "",
    matches: [],
  });
  // An ordinary catalog refresh must not remove a card between pointerdown
  // and click. Keep that authorized page, but never its stale paging cursor.
  // Identity, access, query and project changes still discard it immediately.
  const pending = (previous: Result): Result => ({
    ...(previous.scopeKey === scopeKey ? previous : blank()),
    key,
    scopeKey,
    busy: enabled,
    error: "",
    searchError: "",
    nextCursor: null,
    searchPage: undefined,
  });
  const scopeIdentity = workspaceCacheScope(client);
  syncWorkspaceCacheScope(scopeIdentity);
  const initialCached =
    enabled && scopeIdentity ? contentDirectoryCache.get(key) : undefined;
  const [result, setResult] = useState<Result>(() =>
    initialCached
      ? {
          key,
          scopeKey,
          items: initialCached.items,
          count: initialCached.count,
          nextCursor: initialCached.nextCursor,
          busy: false,
          error: "",
          searchError: initialCached.searchError,
          matches: initialCached.matches,
          searchPage: initialCached.searchPage,
        }
      : blank(),
  );
  const [retry, setRetry] = useState(0);
  const activeKey = useRef(key);
  const api = useRef(client);
  const nextRequest = useRef<AbortController | null>(null);
  activeKey.current = key;
  api.current = client;
  const visible =
    result.key === key
      ? result
      : initialCached
        ? {
            key,
            scopeKey,
            items: initialCached.items,
            count: initialCached.count,
            nextCursor: initialCached.nextCursor,
            busy: false,
            error: "",
            searchError: initialCached.searchError,
            matches: initialCached.matches,
            searchPage: initialCached.searchPage,
          }
        : pending(result);

  useEffect(() => {
    const controller = new AbortController();
    nextRequest.current?.abort();
    nextRequest.current = null;
    if (!enabled) {
      setResult(pending);
      return;
    }
    // A query submitted again is a new authorized search. Keep a painted
    // snapshot while it refreshes, but don't let a past success hide a failure.
    const cached =
      retry === 0 && scopeIdentity && !options.query?.trim()
        ? contentDirectoryCache.get(key)
        : undefined;
    if (cached) {
      setResult({
        key,
        scopeKey,
        items: cached.items,
        count: cached.count,
        nextCursor: cached.nextCursor,
        busy: false,
        error: "",
        searchError: cached.searchError,
        matches: cached.matches,
        searchPage: cached.searchPage,
      });
      return;
    }
    setResult(pending);
    const timer = setTimeout(
      () => {
        const { sort: _sort, ...countFilter } = options;
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12000),
        ]);
        if (searchBody) {
          void readContentSearchPage(api.current, options, signal)
            .then((page) => {
              if (activeKey.current !== key || controller.signal.aborted)
                return;
              const nextCursor =
                page.hasMore && page.items.length
                  ? contentCursorFor(page.items.at(-1)!, options)
                  : null;
              if (scopeIdentity) {
                contentDirectoryCache.set(key, {
                  items: page.items,
                  count: page.count,
                  nextCursor,
                  searchError: page.state.searchError,
                  matches: page.matches,
                  searchPage: page.state,
                });
              }
              setResult({
                ...blank(),
                items: page.items,
                count: page.count,
                nextCursor,
                searchPage: page.state,
                matches: page.matches,
                searchError: page.state.searchError,
                busy: false,
              });
            })
            .catch((error: unknown) => {
              if (activeKey.current !== key || controller.signal.aborted)
                return;
              setResult({
                ...blank(),
                busy: false,
                error:
                  error instanceof Error
                    ? error.message
                    : t("common_b.contentDir.unavailable"),
              });
            });
          return;
        }
        void Promise.all([
          readPage(api.current, options, signal),
          api.current.countContent(countFilter, signal),
        ])
          .then(([page, counts]) => {
            if (activeKey.current !== key || controller.signal.aborted) return;
            const count = counts.reduce((sum, row) => sum + row.count, 0);
            if (scopeIdentity) {
              contentDirectoryCache.set(key, {
                items: page.items,
                count,
                nextCursor: page.nextCursor,
                searchError: "",
                matches: [],
              });
            }
            setResult({
              key,
              scopeKey,
              items: page.items,
              count,
              nextCursor: page.nextCursor,
              busy: false,
              error: "",
              searchError: "",
              matches: [],
            });
          })
          .catch((error: unknown) => {
            if (activeKey.current !== key || controller.signal.aborted) return;
            setResult({
              key,
              scopeKey,
              items: [],
              count: null,
              nextCursor: null,
              busy: false,
              error:
                error instanceof Error
                  ? error.message
                  : t("common_b.contentDir.unavailable"),
              searchError: "",
              matches: [],
            });
          });
      },
      options.query ? 180 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, retry]);

  async function loadMore() {
    if (
      visible.busy ||
      visible.error ||
      !visible.nextCursor ||
      nextRequest.current
    )
      return;
    const controller = new AbortController();
    nextRequest.current = controller;
    setResult({ ...visible, busy: true });
    try {
      if (visible.searchPage) {
        const page = await readContentSearchPage(
          api.current,
          options,
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
          visible.searchPage,
        );
        if (activeKey.current !== key || controller.signal.aborted) return;
        const seen = new Set(visible.items.map((item) => item.id));
        if (page.items.some((item) => seen.has(item.id)))
          throw new Error(t("common_b.contentDir.changedDuringPaging"));
        setResult({
          ...visible,
          items: [...visible.items, ...page.items],
          count: page.count,
          matches: [...visible.matches, ...page.matches],
          searchPage: page.state,
          searchError: page.state.searchError,
          nextCursor:
            page.hasMore && page.items.length
              ? contentCursorFor(page.items.at(-1)!, options)
              : null,
          busy: false,
        });
        return;
      }
      const page = await readPage(
        api.current,
        options,
        AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        visible.nextCursor,
      );
      if (activeKey.current !== key || controller.signal.aborted) return;
      const seen = new Set(visible.items.map((item) => item.id));
      if (page.items.some((item) => seen.has(item.id)))
        throw new Error(t("common_b.contentDir.changedDuringPaging"));
      const items = [...visible.items, ...page.items];
      if (scopeIdentity) {
        contentDirectoryCache.set(key, {
          items,
          count: visible.count,
          nextCursor: page.nextCursor,
          searchError: "",
          matches: [],
        });
      }
      setResult({
        ...visible,
        items,
        nextCursor: page.nextCursor,
        busy: false,
      });
    } catch (error) {
      if (activeKey.current !== key || controller.signal.aborted) return;
      setResult({
        ...visible,
        busy: false,
        error:
          error instanceof Error
            ? error.message
            : t("common_b.contentDir.loadMoreFailed"),
      });
    } finally {
      if (nextRequest.current === controller) nextRequest.current = null;
    }
  }

  return {
    ...visible,
    loadMore,
    retry: () => {
      nextRequest.current?.abort();
      nextRequest.current = null;
      contentDirectoryCache.delete(key);
      setRetry((value) => value + 1);
    },
  };
}
