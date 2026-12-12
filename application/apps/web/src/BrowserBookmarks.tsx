import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bookmark as BookmarkIcon,
  Library,
  Pencil,
  Plus,
  Trash2,
  ArrowLeft,
  X,
} from "lucide-react";
import type {
  Bookmark,
  BookmarkOperation,
} from "../../../packages/core/src/bookmarks.js";
import { websiteURL } from "../../../packages/core/src/browser.js";
import type { WorkspaceClient } from "./client.js";
import {
  bookmarksCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "./components/ui/index.js";

export function BrowserBookmarks({
  client,
  url,
  title,
  readCurrentTitle,
  onOpen,
}: {
  client: WorkspaceClient;
  url: string;
  title: string;
  readCurrentTitle?: () => Promise<string>;
  onOpen: (url: string) => Promise<void>;
}) {
  const bookmarks = client.boot?.workspace.bookmarks ?? [];
  const managed = !!client.boot?.capabilities.browserBookmarks;
  const identityGeneration = client.boot?.csrfToken;
  const bookmarkScope = workspaceCacheScope(client);
  syncWorkspaceCacheScope(bookmarkScope);
  const bookmarkRevision =
    client.domainChangeRevisions?.bookmarks ?? client.workspaceChangeRevision;
  const parsed = websiteURL.safeParse(url);
  const legacySaved = parsed.success
    ? bookmarks.find((b) => !b.deletedAt && b.url === parsed.data)
    : undefined;
  const currentURL = parsed.success ? parsed.data : null;
  const [remoteSaved, setRemoteSaved] = useState<{
    identityGeneration: string;
    url: string;
    revision: number;
    bookmark?: Bookmark;
    error?: string;
  } | null>(() => {
    if (!managed || !identityGeneration || !currentURL || !bookmarkScope)
      return null;
    const cached = bookmarksCache.savedByUrl.get(
      `${bookmarkScope}:${currentURL}`,
    );
    return cached !== undefined
      ? {
          identityGeneration,
          url: currentURL,
          revision: 0,
          bookmark: cached ?? undefined,
        }
      : null;
  });
  const [savedRevision, setSavedRevision] = useState(0);
  useEffect(() => {
    if (!managed || !identityGeneration || !currentURL) return;
    let active = true;
    void client
      .bookmarkList({ url: currentURL, limit: 1 })
      .then((rows) => {
        if (!active) return;
        const found = rows.find((row) => row.url === currentURL);
        if (bookmarkScope) {
          bookmarksCache.savedByUrl.set(
            `${bookmarkScope}:${currentURL}`,
            found ?? null,
          );
        }
        setRemoteSaved({
          identityGeneration,
          url: currentURL,
          revision: savedRevision,
          bookmark: found,
        });
      })
      .catch(() => {
        if (active)
          setRemoteSaved({
            identityGeneration,
            url: currentURL,
            revision: savedRevision,
            error: "收藏状态读取失败，点击重试。",
          });
      });
    return () => {
      active = false;
    };
  }, [managed, identityGeneration, currentURL, savedRevision, bookmarkRevision]);
  const currentSaved =
    remoteSaved?.identityGeneration === identityGeneration &&
    remoteSaved?.url === currentURL &&
    remoteSaved?.revision === savedRevision
      ? remoteSaved
      : null;
  const saved = managed ? currentSaved?.bookmark : legacySaved;
  const checkingSaved = managed && !!currentURL && !currentSaved;
  const [panel, setPanel] = useState<{ selected?: Bookmark } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false);
  async function add() {
    if (saved) {
      setPanel({ selected: saved });
      return;
    }
    if (!parsed.success || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const currentTitle = readCurrentTitle ? await readCurrentTitle() : title;
      await client.bookmarkCommand({
        type: "bookmark-add",
        url: parsed.data,
        title: (currentTitle.trim() || new URL(parsed.data).hostname).slice(
          0,
          180,
        ),
      });
      setSavedRevision((value) => value + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : "收藏失败，请重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        unstyled
        aria-label={
          currentSaved?.error
            ? "重试读取收藏状态"
            : saved
              ? "编辑当前收藏"
              : "收藏此页"
        }
        title={
          currentSaved?.error
            ? currentSaved.error
            : checkingSaved
              ? "读取收藏状态…"
              : saved
                ? "已收藏 · 编辑"
                : "收藏此页"
        }
        aria-pressed={!!saved}
        aria-busy={checkingSaved}
        disabled={!parsed.success || busy || checkingSaved}
        onClick={() =>
          currentSaved?.error
            ? setSavedRevision((value) => value + 1)
            : void add()
        }
      >
        <BookmarkIcon fill={saved ? "currentColor" : "none"} />
      </Button>
      <Button
        unstyled
        aria-label="浏览器收藏"
        title="收藏"
        onClick={() => {
          setError("");
          setPanel({});
        }}
      >
        <Library />
      </Button>
      {(error || currentSaved?.error) && (
        <span className="bookmark-inline-error" role="alert">
          <Button
            unstyled
            className="bookmark-inline-retry"
            onClick={() => {
              if (currentSaved?.error) {
                setSavedRevision((value) => value + 1);
              } else {
                setError("");
              }
            }}
          >
            {error || currentSaved?.error}
          </Button>
          {error && !currentSaved?.error && (
            <Button
              unstyled
              aria-label="关闭收藏提示"
              onClick={() => setError("")}
            >
              <X className="w-3 h-3" />
            </Button>
          )}
        </span>
      )}
      {panel && (
        <BookmarkDialog
          client={client}
          selected={panel.selected}
          onChanged={() => setSavedRevision((value) => value + 1)}
          onClose={() => setPanel(null)}
          onOpen={onOpen}
        />
      )}
    </>
  );
}

function normalizeBookmarkAddress(raw: string) {
  const text = raw.trim();
  if (!text) return "";
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return text;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(text)) {
    return `http://${text}`;
  }
  return `https://${text}`;
}

function BookmarkDialog({
  client,
  selected,
  onChanged,
  onClose,
  onOpen,
}: {
  client: WorkspaceClient;
  selected?: Bookmark;
  onChanged: () => void;
  onClose: () => void;
  onOpen: (url: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState<Bookmark | "new" | undefined>(selected);
  const [name, setName] = useState(selected?.title ?? "");
  const [url, setURL] = useState(selected?.url ?? "");
  const [query, setQuery] = useState("");
  const bookmarkScope = workspaceCacheScope(client);
  syncWorkspaceCacheScope(bookmarkScope);
  const bookmarkRevision =
    client.domainChangeRevisions?.bookmarks ?? client.workspaceChangeRevision;
  const cacheListKey = `${bookmarkScope ?? "disconnected"}:${query}`;
  const cachedList = bookmarkScope
    ? bookmarksCache.lists.get(cacheListKey)
    : undefined;
  const [rows, setRows] = useState<Bookmark[]>(() => cachedList?.rows ?? []);
  const [loading, setLoading] = useState(() => !cachedList);
  const [hasMore, setHasMore] = useState(() => cachedList?.hasMore ?? false);
  const [listRevision, setListRevision] = useState(0);
  const [listError, setListError] = useState(""),
    [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<{
    id: string;
    revision: number;
  } | null>(null);
  const pending = useRef(false);
  const loadedOnce = useRef(!!cachedList);
  const listKey = useRef("");
  const identityGeneration = client.boot?.csrfToken;
  listKey.current = `${identityGeneration ?? ""}:${query}:${listRevision}:${bookmarkRevision}`;
  useEffect(() => {
    if (!identityGeneration) return;
    let active = true;
    const hit = bookmarkScope
      ? bookmarksCache.lists.get(cacheListKey)
      : undefined;
    if (hit) {
      setRows(hit.rows);
      setHasMore(hit.hasMore);
      setLoading(false);
    } else {
      // A stale link must not remain actionable while a new query is in flight.
      setRows([]);
      setHasMore(false);
      setLoading(true);
    }
    setListError("");
    const delay = !loadedOnce.current && !query ? 0 : 180;
    const timer = setTimeout(() => {
      void client
        .bookmarkList({ query, limit: 50 })
        .then((result) => {
          if (!active) return;
          loadedOnce.current = true;
          const nextHasMore = result.length === 50;
          if (bookmarkScope) {
            bookmarksCache.lists.set(cacheListKey, {
              rows: result,
              hasMore: nextHasMore,
            });
          }
          setListError("");
          setRows(result);
          setHasMore(nextHasMore);
          setLoading(false);
        })
        .catch((cause) => {
          if (!active) return;
          if (!hit) {
            setRows([]);
            setHasMore(false);
          }
          setLoading(false);
          setListError(
            cause instanceof Error ? cause.message : "读取收藏失败。",
          );
        });
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [identityGeneration, query, listRevision, bookmarkRevision]);
  async function loadMore() {
    if (loading || busy || !hasMore) return;
    const key = listKey.current;
    setLoading(true);
    try {
      const next = await client.bookmarkList({
        query,
        offset: rows.length,
        limit: 50,
      });
      if (key === listKey.current) {
        setRows((current) => [...current, ...next]);
        setHasMore(next.length === 50);
      }
    } catch (cause) {
      if (key === listKey.current)
        setListError(cause instanceof Error ? cause.message : "读取收藏失败。");
    } finally {
      if (key === listKey.current) setLoading(false);
    }
  }
  function edit(b: Bookmark) {
    setEditing(b);
    setName(b.title);
    setURL(b.url);
    setActionError("");
  }
  async function run(operation: BookmarkOperation, done: () => void) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError("");
    const previousRows = rows;
    if (operation.type === "bookmark-remove") {
      const nextRows = rows.filter((row) => row.id !== operation.bookmarkId);
      setRows(nextRows);
      if (bookmarkScope) bookmarksCache.lists.deleteByPrefix(`${bookmarkScope}:`);
    } else if (operation.type === "bookmark-update") {
      const nextRows = rows.map((row) =>
        row.id === operation.bookmarkId
          ? {
              ...row,
              title: operation.title,
              url: operation.url,
              revision: operation.expectedRevision + 1,
            }
          : row,
      );
      setRows(nextRows);
      if (bookmarkScope) bookmarksCache.lists.deleteByPrefix(`${bookmarkScope}:`);
    }
    try {
      await client.bookmarkCommand(operation);
      if (bookmarkScope) {
        bookmarksCache.lists.deleteByPrefix(`${bookmarkScope}:`);
        bookmarksCache.savedByUrl.deleteByPrefix(`${bookmarkScope}:`);
      }
      setListRevision((value) => value + 1);
      onChanged();
      done();
    } catch (e) {
      setRows(previousRows);
      setActionError(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function remove(b: Bookmark) {
    void run(
      {
        type: "bookmark-remove",
        bookmarkId: b.id,
        expectedRevision: b.revision,
      },
      () => {
        setRemoved({ id: b.id, revision: b.revision + 1 });
        setEditing(undefined);
      },
    );
  }
  async function open(b: Bookmark) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setActionError("");
    try {
      await onOpen(b.url);
      onClose();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "打开失败，请重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return createPortal(
    <Dialog
      className="browser-bookmarks-dialog"
      aria-label="浏览器收藏"
      lightDismiss={!editing && !busy}
      busy={busy}
      onClose={onClose}
      size="md"
    >
      <DialogHeader>
        {editing && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="返回收藏列表"
            disabled={busy}
            onClick={() => {
              setEditing(undefined);
              setActionError("");
            }}
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          </Button>
        )}
        <DialogTitle className="mr-auto">
          {editing === "new" ? "添加收藏" : editing ? "编辑收藏" : "收藏"}
        </DialogTitle>
        <DialogClose aria-label="关闭收藏" disabled={busy} onClick={onClose} />
      </DialogHeader>
      {editing ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const normalizedUrl = normalizeBookmarkAddress(url);
            if (editing === "new") {
              void run(
                {
                  type: "bookmark-add",
                  title: name.trim(),
                  url: normalizedUrl,
                },
                () => setEditing(undefined),
              );
              return;
            }
            void run(
              {
                type: "bookmark-update",
                bookmarkId: editing.id,
                expectedRevision: editing.revision,
                title: name.trim(),
                url: normalizedUrl,
              },
              () => setEditing(undefined),
            );
          }}
        >
          <Field>
            名称
            <Input
              aria-label="收藏名称"
              required
              maxLength={180}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field>
            网址
            <Input
              aria-label="收藏网址"
              required
              placeholder="https://example.com"
              value={url}
              onChange={(e) => setURL(e.target.value)}
            />
          </Field>
          {actionError && <FieldError>{actionError}</FieldError>}
          <DialogFooter className="bookmark-edit-actions">
            {editing !== "new" && (
              <Button
                variant="destructive-ghost"
                className="mr-auto"
                disabled={busy}
                onClick={() => remove(editing)}
              >
                移除收藏
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setEditing(undefined);
                setActionError("");
              }}
            >
              取消
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="primary"
              disabled={busy || !name.trim() || !url.trim()}
            >
              {busy ? "保存中…" : editing === "new" ? "添加" : "保存"}
            </Button>
          </DialogFooter>
        </form>
      ) : (
        <>
          {(actionError || listError) && (
            <FieldError>{actionError || listError}</FieldError>
          )}
          <div className="bookmark-toolbar-row flex items-center gap-2">
            <CollectionSearch
              type="search"
              label="搜索收藏"
              placeholder="搜索名称或网址"
              clearLabel="清除收藏搜索"
              value={query}
              onChange={setQuery}
            />
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              disabled={busy}
              onClick={() => {
                setEditing("new");
                setName("");
                setURL("");
                setActionError("");
              }}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              添加收藏
            </Button>
          </div>
          <div className="bookmark-list">
            {rows.length ? (
              rows.map((b) => (
                <div className="bookmark-row" key={b.id}>
                  <Button
                    unstyled
                    className="bookmark-open"
                    aria-label={`打开收藏：${b.title}`}
                    title={b.url}
                    disabled={busy}
                    onClick={() => void open(b)}
                  >
                    <strong>{b.title}</strong>
                    <small>{b.url}</small>
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`编辑收藏：${b.title}`}
                    disabled={busy}
                    onClick={() => edit(b)}
                  >
                    <Pencil aria-hidden="true" />
                  </Button>
                  <Button
                    variant="destructive-ghost"
                    size="icon"
                    aria-label={`移除收藏：${b.title}`}
                    disabled={busy}
                    onClick={() => remove(b)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              ))
            ) : loading ? (
              <p className="muted">正在读取收藏…</p>
            ) : listError ? (
              <div className="bookmark-error-recovery">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={loading || busy}
                  onClick={() => {
                    setListError("");
                    setActionError("");
                    setListRevision((value) => value + 1);
                  }}
                >
                  重试读取
                </Button>
              </div>
            ) : (
              <p className="muted">{query ? "没有匹配的收藏" : "暂无收藏"}</p>
            )}
            {hasMore && (
              <Button
                variant="secondary"
                size="sm"
                disabled={loading || busy}
                onClick={() => void loadMore()}
              >
                {loading ? "读取中…" : "加载更多"}
              </Button>
            )}
          </div>
          {removed && (
            <div className="bookmark-undo" role="status">
              已移除收藏
              <Button
                variant="link"
                disabled={busy}
                onClick={() =>
                  void run(
                    {
                      type: "bookmark-restore",
                      bookmarkId: removed.id,
                      expectedRevision: removed.revision,
                    },
                    () => setRemoved(null),
                  )
                }
              >
                撤销
              </Button>
            </div>
          )}
        </>
      )}
    </Dialog>,
    document.querySelector(".workspace") ?? document.body,
  );
}
