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
import { t, useLocale } from "../../i18n/index.js";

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
  useLocale();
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
        setError(
          e instanceof Error ? e.message : t("settings.storage.error.load"),
        );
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
      setError(
        e instanceof Error ? e.message : t("settings.storage.error.loadMore"),
      );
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
      const note = freed
        ? t("settings.storage.purgeFreedNote", { size: freed })
        : "";
      setFeedback(
        t("settings.storage.purgeSuccess", {
          count: outcome.purgedCount,
          note,
        }),
      );
    }
    if (outcome.failed.length > 0) {
      setError(
        t("settings.storage.purgePartialError", {
          details: outcome.failed
            .map((f) =>
              t("settings.storage.purgeErrorItem", {
                title: f.title,
                message: f.message,
              }),
            )
            .join(t("settings.semicolonSeparator")),
        }),
      );
    }
    setReloadNonce((n) => n + 1);
  }

  return (
    <section
      className="settings-storage-cleanup flex flex-col gap-3"
      aria-label={t("settings.storage.aria")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[14px] font-semibold leading-5 text-ink m-0">
            {t("settings.storage.title")}
          </h2>
          <p className="settings-description m-0">
            {t("settings.storage.desc")}
          </p>
        </div>
        <div
          className="rounded-control border border-border bg-surface-subtle px-3 py-1.5 text-xs text-ink-secondary"
          role="status"
        >
          {t("settings.storage.totalUsage")}
          <strong className="ml-1 text-ink tabular-nums">
            {formatContentBytes(totalBytes) || "0 B"}
          </strong>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="inline-flex flex-wrap items-center gap-1 rounded-[8px] border border-border bg-surface-subtle p-0.5"
          role="group"
          aria-label={t("settings.storage.filterAria")}
        >
          {(
            [
              ["all", t("settings.storage.filter.all")],
              ["large", t("settings.storage.filter.large")],
              ["empty", t("settings.storage.filter.empty")],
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
            {t("settings.storage.deleteSelected", {
              count: selectedItems.length,
            })}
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
          {t("settings.storage.loading")}
        </p>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<HardDrive size={20} aria-hidden="true" />}
          title={t("settings.storage.emptyTitle")}
          description={t("settings.storage.emptyDesc")}
        />
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-1 text-xs text-ink-secondary">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Checkbox
                aria-label={t("settings.storage.selectAllAria")}
                checked={allSelected}
                onChange={(e) => {
                  if (e.target.checked) {
                    setSelectedIds(new Set(items.map((item) => item.id)));
                  } else {
                    setSelectedIds(new Set());
                  }
                }}
              />
              <span>
                {t("settings.storage.selectAllLabel", { count: items.length })}
              </span>
            </label>
            <span>{t("settings.storage.sortHint")}</span>
          </div>

          <ul className="flex flex-col divide-y divide-border rounded-control border border-border bg-surface-subtle">
            {items.map((item) => {
              const checked = selectedIds.has(item.id);
              const sizeText = formatContentBytes(item.byteLength) || "0 B";
              const typeText =
                item.kind === "script"
                  ? t("settings.storage.kind.script")
                  : kindLabel[item.kind as keyof typeof kindLabel] ??
                    t("settings.storage.kind.fallback");
              const knownKind = Object.hasOwn(kindLabel, item.kind);
              return (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <Checkbox
                      aria-label={t("settings.storage.selectItemAria", {
                        title: item.title,
                      })}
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
                          <span>
                            {t("settings.storage.archivedAt", {
                              time: formatLibraryTime(item.archivedAt),
                            })}
                          </span>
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
                    {t("settings.storage.deleteOne")}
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
                {loadingMore
                  ? t("settings.storage.loadingMore")
                  : t("settings.storage.loadMore")}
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
