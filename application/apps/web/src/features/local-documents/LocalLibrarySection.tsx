import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  File as FileIcon,
  FileCode2,
  FileText,
  FolderOpen,
  HardDrive,
  Highlighter,
  Loader2,
  MessageSquareText,
  MoreHorizontal,
  Pin,
  RefreshCw,
  Star,
} from "lucide-react";
import type { LocalDocumentRecord } from "../../../../../packages/core/src/local-documents.js";
import { formatContentBytes, formatLibraryTime } from "../../content-catalog.js";
import { copyText } from "../../clipboard-text.js";
import { Badge, Button, EmptyState } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import {
  createLocalDocumentsClient,
  isLocalDocumentsAvailable,
} from "./local-documents-client.js";
import {
  currentMenuLocale,
  fileManagerActionLabel,
  shortenLocalPath,
} from "./LocalDocumentContextMenu.js";

export type LibrarySourceFilter = "all" | "managed" | "local";

function recordIcon(record: LocalDocumentRecord) {
  if (record.entryKind === "directory") return FolderOpen;
  switch (record.fileKind) {
    case "markdown":
    case "text":
      return FileText;
    case "code":
    case "html":
      return FileCode2;
    default:
      return FileIcon;
  }
}

export function LocalLibrarySection({
  projectId,
  query,
  tag,
  starred,
  archived,
  layout,
  getGeneration,
  localDocumentsRevision,
  sourceFilter,
  onOpen,
  onNotice,
  onPromoted,
  onChooseLocal,
}: {
  projectId?: string;
  query: string;
  tag?: string;
  starred: boolean;
  archived: boolean;
  layout: "list" | "grid";
  getGeneration: () => string | undefined;
  localDocumentsRevision: number;
  sourceFilter: LibrarySourceFilter;
  onOpen: (localDocId: string) => void;
  onNotice: (text: string) => void;
  onPromoted?: (artifactId: string, projectId: string) => void;
  onChooseLocal?: (kind: "file" | "directory") => void;
}) {
  useLocale();
  const available = isLocalDocumentsAvailable();
  const client = useMemo(
    () => createLocalDocumentsClient(getGeneration),
    [getGeneration],
  );
  const [items, setItems] = useState<LocalDocumentRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<{
    pinned?: boolean;
    timestamp: string;
    localDocId: string;
  } | null>(null);

  const load = useCallback(
    async (append = false, nextCursor?: typeof cursor) => {
      if (!available || sourceFilter === "managed") return;
      setLoading(true);
      setLoadError("");
      try {
        const page = await client.listLibrary({
          ...(projectId ? { projectId } : {}),
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(tag ? { tag } : {}),
          ...(starred ? { starred: true } : {}),
          archived,
          ...(append && nextCursor ? { cursor: nextCursor } : {}),
          limit: 40,
        });
        setItems((prev) =>
          append ? [...prev, ...page.documents] : page.documents,
        );
        setHasMore(page.hasMore);
        setCursor(page.nextCursor);
      } catch (err) {
        if (!append) setItems([]);
        setLoadError(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
      } finally {
        setLoading(false);
      }
    },
    [archived, available, client, projectId, query, sourceFilter, starred, tag],
  );

  useEffect(() => {
    if (!available || sourceFilter === "managed") {
      setItems([]);
      setLoadError("");
      return;
    }
    void load(false, null);
  }, [available, load, localDocumentsRevision, sourceFilter]);

  const safeReveal = async (record: LocalDocumentRecord) => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      await api.revealInFileManager(
        record.lastKnownPath,
        record.entryKind === "directory",
      );
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
      );
    }
  };

  const handleMenu = async (record: LocalDocumentRecord) => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    const choice = await api.showContextMenu({
      path: record.lastKnownPath,
      isDirectory: record.entryKind === "directory",
      canOpenInMorphz: true,
      canOpenDefault: record.entryKind === "file" && !record.detached,
      canPromote:
        record.entryKind === "file" &&
        !record.detached &&
        ["markdown", "text", "code", "html", "pdf"].includes(record.fileKind),
      inLibrary: true,
      isDetached: record.detached,
      locale: currentMenuLocale(),
    });
    if (choice === "open") {
      onOpen(record.localDocId);
    } else if (choice === "rebind") {
      try {
        const rebound = await api.rebindChoose(record.localDocId);
        if (rebound) {
          onNotice(t("localDocs.notice.reboundManual"));
          onOpen(rebound.document.localDocId);
        }
      } catch (err) {
        onNotice(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
      }
    } else if (choice === "reveal") {
      await safeReveal(record);
    } else if (choice === "open-default") {
      try {
        await api.openWithDefaultApp(record.lastKnownPath);
      } catch (err) {
        onNotice(
          err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
        );
      }
    } else if (choice === "copy-path") {
      try {
        await copyText(record.lastKnownPath);
        onNotice(t("localDocs.actions.pathCopied"));
      } catch {
        onNotice(t("localDocs.errors.requestFailed"));
      }
    } else if (choice === "promote") {
      try {
        const res = await client.promote({
          localDocId: record.localDocId,
          projectId: record.projectId,
          title: record.title,
          copyMarks: true,
        });
        onNotice(
          res.copiedMarks > 0
            ? t("localDocs.actions.promotedWithMarks", {
                count: res.copiedMarks,
              })
            : t("localDocs.actions.promoted"),
        );
        onPromoted?.(res.artifactId, res.projectId);
      } catch (err) {
        onNotice(
          err instanceof Error
            ? err.message
            : t("localDocs.errors.requestFailed"),
        );
      }
    } else if (choice === "remove-from-library") {
      try {
        await client.removeFromLibrary(record.localDocId);
        setItems((prev) =>
          prev.filter((item) => item.localDocId !== record.localDocId),
        );
        onNotice(t("localDocs.actions.removedFromLibrary"));
      } catch (err) {
        onNotice(
          err instanceof Error
            ? err.message
            : t("localDocs.errors.requestFailed"),
        );
      }
    }
  };

  if (!available || sourceFilter === "managed") return null;

  if (loadError && items.length === 0) {
    return (
      <div className="mb-4 px-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-2.5 text-xs text-ink-secondary">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
            {loadError}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void load(false, null)}
          >
            <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("library.common.retry")}
          </Button>
        </div>
      </div>
    );
  }

  if (!loading && items.length === 0) {
    if (sourceFilter === "local") {
      return (
        <EmptyState
          icon={<HardDrive className="h-5 w-5" aria-hidden="true" />}
          title={t("localDocs.notice.emptyLibraryTitle")}
          description={t("localDocs.notice.emptyLibraryDesc")}
          action={
            onChooseLocal ? (
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => onChooseLocal("file")}
                >
                  <FileText className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  {t("localDocs.actions.openLocalFile")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onChooseLocal("directory")}
                >
                  <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                  {t("localDocs.actions.openLocalDirectory")}
                </Button>
              </div>
            ) : undefined
          }
        />
      );
    }
    return null;
  }

  return (
    <section
      className="mb-4 px-2"
      aria-label={t("localDocs.library.sourceLocal")}
    >
      <div className="mb-2 flex items-center gap-2 px-1 text-xs font-medium text-ink-secondary">
        <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
        <span>{t("localDocs.library.sourceLocal")}</span>
        <span className="text-ink-tertiary">
          ({hasMore ? `${items.length}+` : items.length})
        </span>
      </div>

      <div
        className={
          layout === "grid"
            ? "grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
            : "space-y-1"
        }
      >
        {items.map((record) => {
          const Icon = recordIcon(record);
          const isDir = record.entryKind === "directory";
          return (
            <div
              key={record.localDocId}
              className={
                layout === "grid"
                  ? "group flex flex-col gap-2 rounded-lg border border-border bg-surface p-3 transition-colors hover:bg-hover"
                  : "group flex items-center gap-2 rounded-lg border border-transparent px-2.5 py-2 transition-colors hover:border-border hover:bg-hover"
              }
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void handleMenu(record);
              }}
              title={record.lastKnownPath}
            >
              <Button
                variant="ghost"
                type="button"
                className="flex h-auto min-w-0 flex-1 items-center justify-start gap-2 p-0 text-left font-normal hover:bg-transparent"
                onClick={() => onOpen(record.localDocId)}
              >
                <Icon
                  className="h-4 w-4 shrink-0 text-ink-secondary"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-ink">
                      {record.title}
                    </span>
                    <Badge variant="outline" className="shrink-0 text-[10px]">
                      {t("localDocs.badge.local")}
                    </Badge>
                    {record.detached && (
                      <Badge variant="warning" className="shrink-0 text-[10px]">
                        {isDir
                          ? t("localDocs.library.detachedDirectoryBadge")
                          : t("localDocs.library.detachedBadge")}
                      </Badge>
                    )}
                    {record.pinned && (
                      <Pin
                        className="h-3 w-3 shrink-0 text-ink-tertiary"
                        aria-hidden="true"
                      />
                    )}
                    {record.starred && (
                      <Star
                        className="h-3 w-3 shrink-0 fill-current text-warning"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-tertiary">
                    <span className="truncate">
                      {shortenLocalPath(record.lastKnownPath)}
                    </span>
                    {!isDir && (
                      <span>{formatContentBytes(record.sizeBytes)}</span>
                    )}
                    <span>{formatLibraryTime(record.updatedAt)}</span>
                    {record.markCount > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5"
                        title={t("localDocs.library.marksCount", {
                          count: record.markCount,
                        })}
                      >
                        <Highlighter className="h-2.5 w-2.5" aria-hidden="true" />
                        {record.markCount}
                      </span>
                    )}
                    {record.discussionCount > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5"
                        title={t("localDocs.library.discussionsCount", {
                          count: record.discussionCount,
                        })}
                      >
                        <MessageSquareText
                          className="h-2.5 w-2.5"
                          aria-hidden="true"
                        />
                        {record.discussionCount}
                      </span>
                    )}
                  </div>
                </div>
              </Button>

              <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={fileManagerActionLabel(isDir)}
                  title={fileManagerActionLabel(isDir)}
                  onClick={() => void safeReveal(record)}
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("localDocs.actions.more")}
                  title={t("localDocs.actions.more")}
                  onClick={() => void handleMenu(record)}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {loading && (
        <div className="flex items-center justify-center gap-1.5 py-3 text-xs text-ink-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>{t("library.common.loading")}</span>
        </div>
      )}

      {hasMore && !loading && (
        <div className="mt-2 flex justify-center">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void load(true, cursor)}
          >
            {t("localDocs.notice.loadMore")}
          </Button>
        </div>
      )}
    </section>
  );
}
