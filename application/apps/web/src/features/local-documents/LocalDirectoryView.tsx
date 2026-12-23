import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  File as FileIcon,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  HardDrive,
  Highlighter,
  Image as ImageIcon,
  LoaderCircle,
  MessageSquareText,
} from "lucide-react";
import type {
  LocalDirectoryEntry,
  LocalDocumentOpenResult,
  LocalDocumentRecord,
} from "../../../../../packages/core/src/local-documents.js";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import { copyText } from "../../clipboard-text.js";
import { Badge, Button } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import {
  createLocalDocumentsClient,
  type LocalDocumentsClient,
} from "./local-documents-client.js";
import {
  currentMenuLocale,
  fileManagerActionLabel,
  shortenLocalPath,
} from "./LocalDocumentContextMenu.js";
import { LocalDocumentCanvas } from "./LocalDocumentCanvas.js";

function entryIcon(entry: LocalDirectoryEntry) {
  if (entry.entryKind === "directory") return Folder;
  switch (entry.fileKind) {
    case "markdown":
    case "text":
      return FileText;
    case "code":
    case "html":
      return FileCode2;
    case "image":
      return ImageIcon;
    default:
      return FileIcon;
  }
}

export function LocalDirectoryView({
  directoryRecord,
  initialChildPath,
  identityKey,
  projectId,
  workspace,
  getGeneration,
  localDocumentsRevision = 0,
  toolbarTarget,
  onNotice,
  onOpenArtifact,
  onPromoted,
  onRecordUpdated,
}: {
  directoryRecord: LocalDocumentRecord;
  initialChildPath?: string | null;
  identityKey: string;
  projectId: string;
  workspace: Workspace;
  getGeneration: () => string | undefined;
  localDocumentsRevision?: number;
  toolbarTarget?: HTMLElement | null;
  onNotice: (text: string) => void;
  onOpenArtifact: (id: string, revision?: number) => void;
  onPromoted?: (artifactId: string, projectId: string) => void;
  onRecordUpdated?: (record: LocalDocumentRecord) => void;
}) {
  useLocale();
  const client: LocalDocumentsClient = useMemo(
    () => createLocalDocumentsClient(getGeneration),
    [getGeneration],
  );

  const [dirRecord, setDirRecord] = useState(directoryRecord);
  const [dirDetached, setDirDetached] = useState(directoryRecord.detached);
  const [entriesByDir, setEntriesByDir] = useState<
    Record<
      string,
      {
        entries: LocalDirectoryEntry[];
        hasMore: boolean;
        nextOffset: number;
        loading: boolean;
      }
    >
  >({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => ({
    [directoryRecord.lastKnownPath]: true,
  }));
  const [selectedChild, setSelectedChild] =
    useState<LocalDocumentOpenResult | null>(null);
  const [childError, setChildError] = useState("");
  const [childLoading, setChildLoading] = useState(false);

  const childReqSeqRef = useRef(0);
  const dirReqSeqRef = useRef(0);
  const userSelectedRef = useRef(false);

  useEffect(() => {
    setDirRecord(directoryRecord);
    setDirDetached(directoryRecord.detached);
  }, [directoryRecord]);

  const openChildEntry = useCallback(
    async (filePath: string) => {
      const seq = ++childReqSeqRef.current;
      setChildLoading(true);
      setChildError("");
      try {
        const opened = await client.openAuthorizedPath({
          path: filePath,
          projectId: dirRecord.projectId || projectId,
          dirLocalDocId: dirRecord.localDocId,
        });
        if (seq !== childReqSeqRef.current) return;
        setSelectedChild(opened);
      } catch (err) {
        if (seq !== childReqSeqRef.current) return;
        setChildError(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
      } finally {
        if (seq === childReqSeqRef.current) setChildLoading(false);
      }
    },
    [client, dirRecord.localDocId, dirRecord.projectId, projectId],
  );

  const loadDir = useCallback(
    async (dirPath: string, offset = 0, append = false, isRoot = false) => {
      const seq = isRoot ? ++dirReqSeqRef.current : dirReqSeqRef.current;
      setEntriesByDir((prev) => ({
        ...prev,
        [dirPath]: {
          entries: append ? (prev[dirPath]?.entries ?? []) : [],
          hasMore: prev[dirPath]?.hasMore ?? false,
          nextOffset: offset,
          loading: true,
        },
      }));
      try {
        const page = await client.listDirectory({
          localDocId: dirRecord.localDocId,
          path: dirPath,
          offset,
          limit: 100,
        });
        if (isRoot && seq !== dirReqSeqRef.current) return;
        if (isRoot) setDirDetached(false);
        setEntriesByDir((prev) => ({
          ...prev,
          [dirPath]: {
            entries: append
              ? [...(prev[dirPath]?.entries ?? []), ...page.entries]
              : page.entries,
            hasMore: page.hasMore,
            nextOffset: page.nextCursor?.offset ?? 0,
            loading: false,
          },
        }));
        if (
          isRoot &&
          offset === 0 &&
          !userSelectedRef.current &&
          !initialChildPath
        ) {
          const firstReadable = page.entries.find(
            (e) =>
              e.entryKind === "file" &&
              ["markdown", "html", "pdf", "text"].includes(e.fileKind),
          );
          if (firstReadable) {
            void openChildEntry(firstReadable.path);
          }
        }
      } catch (err) {
        if (isRoot && seq !== dirReqSeqRef.current) return;
        setEntriesByDir((prev) => ({
          ...prev,
          [dirPath]: {
            entries: prev[dirPath]?.entries ?? [],
            hasMore: false,
            nextOffset: 0,
            loading: false,
          },
        }));
        if (isRoot) setDirDetached(true);
        onNotice(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
      }
    },
    [client, dirRecord.localDocId, initialChildPath, onNotice, openChildEntry],
  );

  const selectEntry = useCallback(
    async (entry: LocalDirectoryEntry) => {
      if (entry.entryKind === "directory") {
        const willExpand = !expanded[entry.path];
        setExpanded((prev) => ({ ...prev, [entry.path]: willExpand }));
        if (willExpand && !entriesByDir[entry.path]) {
          await loadDir(entry.path, 0, false, false);
        }
        return;
      }
      userSelectedRef.current = true;
      await openChildEntry(entry.path);
    },
    [entriesByDir, expanded, loadDir, openChildEntry],
  );

  useEffect(() => {
    userSelectedRef.current = Boolean(initialChildPath);
    setEntriesByDir({});
    setSelectedChild(null);
    setExpanded({ [dirRecord.lastKnownPath]: true });
    void loadDir(dirRecord.lastKnownPath, 0, false, true);
    if (initialChildPath) {
      void openChildEntry(initialChildPath);
    }
    // Only reset tree when identity or root directory changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityKey, dirRecord.localDocId, dirRecord.lastKnownPath]);

  const handleRebindDirectory = async () => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      const rebound = await api.rebindChoose(dirRecord.localDocId);
      if (!rebound) return;
      setDirRecord(rebound.document);
      setDirDetached(false);
      onRecordUpdated?.(rebound.document);
      onNotice(t("localDocs.notice.reboundManual"));
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
      );
    }
  };

  const handleRevealDir = async (dirPath = dirRecord.lastKnownPath) => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      await api.revealInFileManager(dirPath, true);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
      );
    }
  };

  const handleEntryContextMenu = async (
    event: React.MouseEvent,
    entry: LocalDirectoryEntry,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      const choice = await api.showContextMenu({
        path: entry.path,
        isDirectory: entry.entryKind === "directory",
        canOpenInMorphz: true,
        canOpenDefault: entry.entryKind === "file",
        canPromote: false,
        inLibrary: false,
        locale: currentMenuLocale(),
      });
      if (choice === "open") {
        await selectEntry(entry);
      } else if (choice === "reveal") {
        await api.revealInFileManager(
          entry.path,
          entry.entryKind === "directory",
        );
      } else if (choice === "open-default") {
        await api.openWithDefaultApp(entry.path);
      } else if (choice === "copy-path") {
        await copyText(entry.path);
        onNotice(t("localDocs.actions.pathCopied"));
      }
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
      );
    }
  };

  const renderTree = (dirPath: string, depth: number) => {
    const state = entriesByDir[dirPath];
    if (!state) return null;
    if (state.loading && state.entries.length === 0) {
      return (
        <div
          className="flex items-center gap-1.5 py-2 text-xs text-ink-tertiary"
          style={{ paddingLeft: depth * 12 + 12 }}
        >
          <LoaderCircle className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span>{t("library.common.loading")}</span>
        </div>
      );
    }
    if (!state.loading && state.entries.length === 0 && depth === 0 && !dirDetached) {
      return (
        <div className="px-3 py-6 text-center text-xs text-ink-tertiary">
          {t("localDocs.notice.emptyDirectory")}
        </div>
      );
    }
    return (
      <div role={depth === 0 ? "tree" : "group"}>
        {state.entries.map((entry) => {
          const isDir = entry.entryKind === "directory";
          const isExpanded = Boolean(expanded[entry.path]);
          const isSelected =
            selectedChild?.document.lastKnownPath === entry.path;
          const Icon = isDir && isExpanded ? FolderOpen : entryIcon(entry);
          return (
            <div key={entry.path}>
              <Button
                variant="ghost"
                type="button"
                role="treeitem"
                aria-selected={isSelected}
                aria-expanded={isDir ? isExpanded : undefined}
                className={
                  "flex h-auto w-full items-center justify-start gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-normal transition-colors " +
                  (isSelected
                    ? "bg-hover font-medium text-ink"
                    : "text-ink-secondary hover:bg-hover hover:text-ink")
                }
                style={{ paddingLeft: depth * 12 + 8 }}
                onClick={() => void selectEntry(entry)}
                onContextMenu={(e) => void handleEntryContextMenu(e, entry)}
                title={entry.path}
              >
                {isDir ? (
                  isExpanded ? (
                    <ChevronDown
                      className="h-3 w-3 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronRight
                      className="h-3 w-3 shrink-0 opacity-70"
                      aria-hidden="true"
                    />
                  )
                ) : (
                  <span className="w-3 shrink-0" />
                )}
                <Icon
                  className="h-3.5 w-3.5 shrink-0 opacity-80"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {entry.markCount ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-ink-tertiary"
                    title={t("localDocs.library.marksCount", {
                      count: entry.markCount,
                    })}
                  >
                    <Highlighter className="h-2.5 w-2.5" aria-hidden="true" />
                    {entry.markCount}
                  </span>
                ) : null}
                {entry.discussionCount ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-ink-tertiary"
                    title={t("localDocs.library.discussionsCount", {
                      count: entry.discussionCount,
                    })}
                  >
                    <MessageSquareText
                      className="h-2.5 w-2.5"
                      aria-hidden="true"
                    />
                    {entry.discussionCount}
                  </span>
                ) : null}
              </Button>
              {isDir && isExpanded && renderTree(entry.path, depth + 1)}
            </div>
          );
        })}
        {state.hasMore && (
          <div className="flex justify-center py-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void loadDir(dirPath, state.nextOffset, true, dirPath === dirRecord.lastKnownPath)}
            >
              {t("localDocs.notice.loadMore")}
            </Button>
          </div>
        )}
      </div>
    );
  };

  const showToolbarTitle = !toolbarTarget;
  const toolbarContent = (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {showToolbarTitle && (
          <>
            <FolderOpen
              className="h-4 w-4 shrink-0 text-ink-secondary"
              aria-hidden="true"
            />
            <span className="truncate text-sm font-medium text-ink">
              {dirRecord.title}
            </span>
          </>
        )}
        <Badge variant="outline" className="shrink-0 gap-1 text-[11px]">
          <HardDrive className="h-3 w-3" aria-hidden="true" />
          {t("localDocs.badge.localDirectory")}
        </Badge>
        <span className="hidden min-w-0 truncate text-xs text-ink-tertiary md:inline">
          {shortenLocalPath(dirRecord.lastKnownPath)}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!dirDetached && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void handleRevealDir()}
          >
            <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {fileManagerActionLabel(true)}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {toolbarTarget ? (
        createPortal(toolbarContent, toolbarTarget)
      ) : (
        <div className="flex h-11 shrink-0 items-center border-b border-border px-3">
          {toolbarContent}
        </div>
      )}

      {dirDetached && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface-subtle px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-ink">
              {t("localDocs.notice.detachedDirectoryTitle")}
            </div>
            <div className="mt-0.5 truncate text-xs text-ink-secondary">
              {t("localDocs.notice.detachedDesc", {
                path: dirRecord.lastKnownPath,
              })}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void handleRebindDirectory()}
          >
            <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("localDocs.actions.rebindDirectory")}
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-surface-subtle">
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {renderTree(dirRecord.lastKnownPath, 0)}
          </div>
        </aside>

        <div className="min-w-0 flex-1">
          {childLoading ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-ink-secondary">
              <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t("library.common.loading")}</span>
            </div>
          ) : childError ? (
            <div className="flex h-full items-center justify-center p-6 text-sm text-ink-secondary">
              {childError}
            </div>
          ) : selectedChild ? (
            <LocalDocumentCanvas
              key={selectedChild.document.localDocId}
              initialResult={selectedChild}
              localDocId={selectedChild.document.localDocId}
              identityKey={identityKey}
              projectId={projectId}
              workspace={workspace}
              getGeneration={getGeneration}
              localDocumentsRevision={localDocumentsRevision}
              embedded={true}
              onNotice={onNotice}
              onOpenArtifact={onOpenArtifact}
              onPromoted={onPromoted}
              onRecordUpdated={(updated) => {
                onRecordUpdated?.(updated);
                setEntriesByDir((prev) => {
                  const next = { ...prev };
                  for (const [dir, val] of Object.entries(next)) {
                    const idx = val.entries.findIndex(
                      (e) => e.path === updated.lastKnownPath,
                    );
                    if (idx >= 0) {
                      const cloned = [...val.entries];
                      cloned[idx] = {
                        ...cloned[idx]!,
                        localDocId: updated.localDocId,
                        markCount: updated.markCount,
                        discussionCount: updated.discussionCount,
                      };
                      next[dir] = { ...val, entries: cloned };
                    }
                  }
                  return next;
                });
              }}
            />
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-sm text-ink-tertiary">
              {dirDetached
                ? t("localDocs.notice.detachedDirectoryTitle")
                : t("localDocs.notice.selectFileFromTree")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
