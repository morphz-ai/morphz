import { useCallback, useEffect, useRef, useState } from "react";
import { Clapperboard, FilePlus2, HardDrive, Trash2 } from "lucide-react";
import type { Artifact } from "../../../../../packages/core/src/model.js";
import type { WorkspaceClient } from "../../client.js";
import {
  contentCursorFor,
  type ContentCursor,
  type PlatformContent,
} from "../../platform-client.js";
import {
  formatContentBytes,
  formatLibraryTime,
} from "../../content-catalog.js";
import { kindLabel, ObjectIcon } from "../../ui/ObjectIcon.js";
import {
  LibraryPurgeDialog,
  type PurgeOutcome,
} from "../../LibraryPurgeDialog.js";
import {
  Button,
  Checkbox,
  EmptyState,
} from "../../components/ui/index.js";

type CleanupFilter = "all" | "large" | "empty";

const PAGE_LIMIT = 20;

export function StorageCleanupPanel({
  client,
  onBusy,
  onPurgedIds,
}: {
  client: WorkspaceClient;
  onBusy?: (busy: boolean) => void;
  onPurgedIds?: (purgedIds: string[]) => void;
}) {
  const [filter, setFilter] = useState<CleanupFilter>("all");
  const [items, setItems] = useState<PlatformContent[]>([]);
  const [totalBytes, setTotalBytes] = useState(0);
  const [nextCursor, setNextCursor] = useState<ContentCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [purgeTargets, setPurgeTargets] = useState<PlatformContent[] | null>(
    null,
  );
  const [feedback, setFeedback] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const clientRef = useRef(client);
  clientRef.current = client;
  const identityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}:${client.boot?.csrfToken ?? ""}`;

  useEffect(() => {
    onBusy?.(loadingMore || Boolean(purgeTargets));
  }, [loadingMore, purgeTargets, onBusy]);

  useEffect(() => {
    const currentClient = clientRef.current;
    const abort = new AbortController();
    setLoading(true);
    setError("");
    setSelectedIds(new Set());
    void currentClient
      .storageCandidates(
        {
          ...(filter === "large"
            ? { minBytes: 1024 * 1024 }
            : filter === "empty"
              ? { maxExcerptChars: 20 }
              : {}),
          limit: PAGE_LIMIT + 1,
        },
        abort.signal,
      )
      .then((res) => {
        if (abort.signal.aborted) return;
        const page = res.items.slice(0, PAGE_LIMIT);
        const hasMore = res.items.length > PAGE_LIMIT;
        setItems(page);
        setTotalBytes(res.totalBytes);
        setNextCursor(
          hasMore && page.length > 0
            ? contentCursorFor(page[page.length - 1]!, {
                sort: "size",
                archived: "only",
              })
            : null,
        );
      })
      .catch((e) => {
        if (abort.signal.aborted) return;
        setItems([]);
        setNextCursor(null);
        setError(e instanceof Error ? e.message : "读取待清理资料失败。");
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [filter, reloadNonce, identityKey, client.contentCatalogVersion]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore || loading) return;
    setLoadingMore(true);
    setError("");
    try {
      const res = await client.storageCandidates({
        ...(filter === "large"
          ? { minBytes: 1024 * 1024 }
          : filter === "empty"
            ? { maxExcerptChars: 20 }
            : {}),
        limit: PAGE_LIMIT + 1,
        before: nextCursor,
      });
      const page = res.items.slice(0, PAGE_LIMIT);
      const hasMore = res.items.length > PAGE_LIMIT;
      setItems((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        return [...prev, ...page.filter((p) => !seen.has(p.id))];
      });
      setTotalBytes(res.totalBytes);
      setNextCursor(
        hasMore && page.length > 0
          ? contentCursorFor(page[page.length - 1]!, {
              sort: "size",
              archived: "only",
            })
          : null,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载更多待清理资料失败。");
    } finally {
      setLoadingMore(false);
    }
  }, [client, filter, nextCursor, loadingMore, loading]);

  const selectedItems = items.filter((item) => selectedIds.has(item.id));
  const allSelected =
    items.length > 0 && items.every((item) => selectedIds.has(item.id));

  function handlePurgeCompleted(outcome: PurgeOutcome) {
    setPurgeTargets(null);
    setSelectedIds(new Set());
    if (outcome.purgedIds.length > 0) {
      onPurgedIds?.(outcome.purgedIds);
    }
    if (outcome.purgedCount > 0) {
      const freed = formatContentBytes(outcome.freedBytes);
      const note = freed ? `，预计释放 ${freed}` : "";
      setFeedback(`已彻底删除 ${outcome.purgedCount} 项已归档资料${note}。`);
    }
    if (outcome.failed.length > 0) {
      setError(
        `部分资料未能清理：${outcome.failed.map((f) => `${f.title}（${f.message}）`).join("；")}`,
      );
    }
    setReloadNonce((n) => n + 1);
  }

  return (
    <section
      className="settings-storage-cleanup flex flex-col gap-3"
      aria-label="存储与清理"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[14px] font-semibold leading-5 text-ink m-0">
            存储与清理
          </h2>
          <p className="settings-description m-0">
            仅盘点已归档资料以释放存储空间；历史事项曾引用的条目会在彻底删除后保留占位说明。
          </p>
        </div>
        <div
          className="rounded-control border border-border bg-surface-subtle px-3 py-1.5 text-xs text-ink-secondary"
          role="status"
        >
          已归档总占用：
          <strong className="ml-1 text-ink tabular-nums">
            {formatContentBytes(totalBytes) || "0 B"}
          </strong>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex flex-wrap items-center gap-1 rounded-[8px] border border-border bg-surface-subtle p-0.5"
          role="group"
          aria-label="待清理筛选"
        >
          {(
            [
              ["all", "全部已归档"],
              ["large", "大文件（≥ 1 MB）"],
              ["empty", "空白或极短草稿（≤ 20 字）"],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              type="button"
              size="xs"
              variant={filter === key ? "secondary" : "ghost"}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setFeedback("");
              }}
            >
              {label}
            </Button>
          ))}
        </div>
        {selectedItems.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={!client.online || loadingMore}
            onClick={() => setPurgeTargets(selectedItems)}
          >
            <Trash2 size={13} aria-hidden="true" />
            彻底删除已选（{selectedItems.length}）
          </Button>
        )}
      </div>

      {feedback && (
        <div
          className="rounded-control border border-border bg-surface-subtle px-3 py-2 text-xs text-ink"
          role="status"
        >
          {feedback}
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      {loading ? (
        <p className="py-6 text-center text-xs text-ink-tertiary" role="status">
          正在盘点已归档资料…
        </p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<HardDrive size={20} aria-hidden="true" />}
          title="当前筛选下暂无待清理资料"
          description="只有在「资料」中已归档的条目才会出现在此处，方便统一检查体积并按需彻底清理。"
        />
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-1 text-xs text-ink-secondary">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Checkbox
                aria-label="全选当前列表"
                checked={allSelected}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedIds(new Set(items.map((item) => item.id)));
                  } else {
                    setSelectedIds(new Set());
                  }
                }}
              />
              <span>全选当前 {items.length} 项</span>
            </label>
            <span>按体积从大到小排列</span>
          </div>

          <ul className="flex flex-col divide-y divide-border rounded-control border border-border bg-surface-subtle">
            {items.map((item) => {
              const checked = selectedIds.has(item.id);
              const sizeText = formatContentBytes(item.byteLength) || "0 B";
              const typeText =
                item.kind === "script"
                  ? "剧本"
                  : kindLabel[item.kind as keyof typeof kindLabel] ?? "资料";
              const knownKind = Object.hasOwn(kindLabel, item.kind);
              return (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <Checkbox
                      aria-label={`选择清理：${item.title}`}
                      checked={checked}
                      onChange={(e) => {
                        const next = new Set(selectedIds);
                        if (e.target.checked) next.add(item.id);
                        else next.delete(item.id);
                        setSelectedIds(next);
                      }}
                    />
                    <span className="shrink-0 text-ink-secondary">
                      {item.kind === "script" ? (
                        <Clapperboard size={15} aria-hidden="true" />
                      ) : knownKind ? (
                        <ObjectIcon
                          kind={item.kind as Artifact["content"]["kind"]}
                        />
                      ) : (
                        <FilePlus2 size={15} aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-ink" title={item.title}>
                        {item.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-tertiary">
                        <span>{typeText}</span>
                        <span className="tabular-nums">{sizeText}</span>
                        {item.archivedAt && (
                          <span>归档于 {formatLibraryTime(item.archivedAt)}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive-ghost"
                    disabled={!client.online}
                    onClick={() => setPurgeTargets([item])}
                  >
                    彻底删除
                  </Button>
                </li>
              );
            })}
          </ul>

          {nextCursor && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore ? "正在加载…" : "加载更多"}
              </Button>
            </div>
          )}
        </div>
      )}

      {purgeTargets && (
        <LibraryPurgeDialog
          items={purgeTargets}
          client={client}
          onClose={() => setPurgeTargets(null)}
          onCompleted={handlePurgeCompleted}
        />
      )}
    </section>
  );
}
