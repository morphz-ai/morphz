import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArrowRight,
  ArrowUpDown,
  CalendarPlus,
  ChevronDown,
  Clapperboard,
  FilePlus2,
  Folder,
  FolderOpen,
  LayoutGrid,
  List,
  Loader2,
  MessageSquareText,
  Network,
  PenLine,
  PencilLine,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  Sparkles,
  SquarePen,
  Star,
  Trash2,
  Upload,
} from "lucide-react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import { contentOwnershipTitle } from "../../../packages/core/src/content.js";
import { RequestError, scopedStorage, type WorkspaceClient } from "./client.js";
import { type PlatformContent } from "./platform-client.js";
import { ObjectIcon, kindLabel } from "./ui/ObjectIcon.js";
import {
  AppShortcutMenu,
  type AppShortcutMenuAnchor,
  type AppShortcutMenuItem,
} from "./AppShortcutMenu.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { ContentMetadata } from "./ContentMetadata.js";
import { ContentPreview } from "./ContentPreview.js";
import {
  archivedContentSorts,
  contentOrigin,
  contentSorts,
  formatContentBytes,
  formatLibraryTime,
  relatedContentTasks,
  type ContentSort,
} from "./content-catalog.js";
import {
  catalogContentEntries,
  listingKind,
  listingRevision,
  type CatalogContentEntry,
} from "./catalog-content-entries.js";
import { CatalogPreview } from "./CatalogPreview.js";
import { useVisibleScriptOverview } from "./useVisibleScriptOverview.js";
import { useContentDirectory } from "./useContentDirectory.js";
import { searchPreview } from "./document-presentation.js";
import { scriptLibraryEntryFromContent } from "./platform-workspace-view.js";
import {
  LibraryPurgeDialog,
  type PurgeOutcome,
} from "./LibraryPurgeDialog.js";
import {
  BatchContentMoveDialog,
  type BatchMoveItem,
  type BatchMoveOutcome,
} from "./BatchContentMoveDialog.js";
import { buildProjectOptionLabels } from "./project-option-labels.js";
import { CreateTaskFromContentDialog } from "./features/content/CreateTaskFromContentDialog.js";
import { LibraryGraphView } from "./features/content/LibraryGraphView.js";
import {
  discardStagedDocumentDraft,
  readStagedDocumentDraft,
  readStagedDocumentDrafts,
  STAGED_DRAFT_CHANGED_EVENT,
} from "./features/content/staged-drafts.js";
import {
  LibraryUndoToast,
  type LibraryUndoNotice,
} from "./LibraryUndoToast.js";
import { WorkspaceToast } from "./WorkspaceNotice.js";
import { useCopyReference } from "./resource-actions.js";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Select,
} from "./components/ui/index.js";

const listedApps = ["morphz.objects", "morphz.reader", "morphz.script-studio"];

const libraryKinds = [
  "all",
  "document",
  "publication",
  "pdf",
  "image",
  "interactive",
  "script",
] as const;

const DOCUMENT_EXTS = new Set(["md", "markdown", "txt"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp"]);
const READER_EXTS = new Set(["pdf", "epub", "docx", "doc", "rtf", "html", "htm"]);
const ACCEPT_IMPORT_TYPES =
  ".md,.markdown,.txt,.pdf,.epub,.docx,.doc,.rtf,.html,.htm,.png,.jpg,.jpeg,.webp";
const MAX_IMPORT_BATCH = 10;

function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? "";
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : "";
}

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, "").trim();
}

function catalogAuthorLabel(
  row: PlatformContent | undefined,
  fallbackKind?: string,
): string {
  if (fallbackKind === "publication" || row?.authorKind === "imported")
    return "导入副本";
  if (!row?.authorKind) return "";
  return row.authorKind === "agent" ? "Morphz生成" : "我创建";
}

function contentAppSourceLabel(
  row: Pick<PlatformContent, "appId" | "kind" | "sourceAppId"> | undefined,
  fallbackKind?: string,
): string {
  if (row?.appId === "morphz.reader" || fallbackKind === "publication") {
    return "来自阅读";
  }
  if (row?.sourceAppId === "morphz.writing") {
    return "来自写作";
  }
  return "";
}

export function ObjectCollection({
  project,
  projects,
  objects,
  state,
  client,
  onOpen,
  onCompose,
  onCreate,
  onWrite,
  onResumeDraft,
  onDiscardDraft,
  onOpenWriting,
  catalog = false,
  catalogScope = "all",
  onScopeChange,
  onArchiveUndo,
  onPurgedIds,
  toolbarTarget,
  openingItemId,
  onOpeningHint,
}: {
  project: { id: string; title: string };
  projects: Workspace["projects"];
  objects: Artifact[];
  state: Workspace;
  client: WorkspaceClient;
  onOpen: (id: string) => void;
  onCompose: (id: string) => void;
  onCreate: (kind: "document" | "task" | "website" | "interactive") => void;
  onWrite: () => void;
  onResumeDraft?: (scopeProjectId: string) => void;
  onDiscardDraft?: (scopeProjectId: string) => void;
  onOpenWriting?: (id: string) => void;
  catalog?: boolean;
  catalogScope?: string;
  onScopeChange?: (scope: string) => void;
  onArchiveUndo?: (notice: {
    contentId: string;
    title: string;
    revision: number;
  }) => void;
  onPurgedIds?: (purgedIds: string[]) => void;
  toolbarTarget?: HTMLElement | null;
  openingItemId?: string | null;
  onOpeningHint?: (hint: { id: string; title: string; kind?: string }) => void;
}) {
  const storage = useState(() => scopedStorage())[0];
  const key = "library-view:" + (catalog ? "all-content" : project.id);
  const [saved] = useState(() =>
    storage.readLocal<{
      filter?: string;
      query?: string;
      layout?: string;
      scope?: string;
      sort?: string;
    }>(key, {}),
  );
  const [filter, setFilter] = useState(
    () => libraryKinds.find((kind) => kind === saved.filter) ?? "all",
  );
  const [query, setQuery] = useState(
    typeof saved.query === "string" ? saved.query.slice(0, 200) : "",
  );
  const [layout, setLayout] = useState<"list" | "grid">(
    saved.layout === "grid" ? "grid" : "list",
  );
  const [surfaceMode, setSurfaceMode] = useState<"list" | "graph">("list");
  const [viewMode, setViewMode] = useState<"all" | "starred" | "archived">("all");
  const [searchArchived, setSearchArchived] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [rowContextMenu, setRowContextMenu] =
    useState<AppShortcutMenuAnchor | null>(null);
  const [protectedArchive, setProtectedArchive] = useState<{
    row: PlatformContent;
    message: string;
  } | null>(null);
  const [sort, setSort] = useState<ContentSort>(
    saved.sort && Object.hasOwn(contentSorts, saved.sort)
      ? (saved.sort as ContentSort)
      : "updated",
  );
  const scope = !catalog
    ? project.id
    : projects.some(
          (p) =>
            p.id === catalogScope &&
            !p.deletedAt &&
            !p.archivedAt &&
            (!p.kind || ["project", "desk"].includes(p.kind)),
        )
      ? catalogScope
      : "all";

  const [editing, setEditing] = useState<{
    entry: CatalogContentEntry;
    mode: "rename" | "move";
  } | null>(null);
  const [undo, setUndo] = useState<LibraryUndoNotice | null>(null);
  const [renameMoveRestore, setRenameMoveRestore] = useState<{
    old: CatalogContentEntry;
    revision: number;
    mode: "rename" | "move";
  } | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkSelectMode, setBulkSelectMode] = useState(false);
  const [batchMoveTargets, setBatchMoveTargets] = useState<
    BatchMoveItem[] | null
  >(null);
  const [purgeTargets, setPurgeTargets] = useState<PlatformContent[] | null>(
    null,
  );
  const [taskTarget, setTaskTarget] = useState<{
    id: string;
    title: string;
    projectId: string;
    kind: string;
  } | null>(null);
  const [taskCreatedMsg, setTaskCreatedMsg] = useState("");
  const copyReference = useCopyReference();
  const referenceOptions = (id: string) => [
    copyReference({kind: "content", id}),
    copyReference({kind: "content", id}, true),
  ];
  const [error, setError] = useState("");
  const [feedbackBanner, setFeedbackBanner] = useState<{
    message: string;
    openId?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [importingState, setImportingState] = useState<{
    total: number;
    current: number;
    name: string;
  } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const importInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [stagedVersion, setStagedVersion] = useState(0);

  useEffect(() => {
    if (!dragOver || typeof window === "undefined") return;
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setDragOver(false);
    };
    window.addEventListener("drop", resetDrag);
    window.addEventListener("dragend", resetDrag);
    return () => {
      window.removeEventListener("drop", resetDrag);
      window.removeEventListener("dragend", resetDrag);
    };
  }, [dragOver]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const bump = () => setStagedVersion((v) => v + 1);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.includes("create-document:")) {
        bump();
      }
    };
    window.addEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const isStarredMode = viewMode === "starred";
  const isArchivedMode = viewMode === "archived";
  const activeSortMap = isArchivedMode ? archivedContentSorts : contentSorts;
  const effectiveSort: ContentSort = Object.hasOwn(activeSortMap, sort)
    ? sort
    : isArchivedMode
      ? "archived"
      : "updated";

  const directory = useContentDirectory(
    client,
    {
      ...(scope === "all" ? {} : { projectId: scope }),
      appIds: listedApps,
      ...(filter === "all" ? {} : { kind: filter }),
      archived: isArchivedMode
        ? "only"
        : searchArchived && query.trim()
          ? "all"
          : "exclude",
      ...(isStarredMode ? { starredOnly: true } : {}),
      ...(query.trim() ? { query: query.trim() } : {}),
      sort: effectiveSort,
    },
    surfaceMode === "list",
    true,
  );

  const hits = new Map(directory.matches.map((hit) => [hit.artifactId, hit]));
  const catalogById = new Map(
    directory.items.map((item) => [item.id, item]),
  );
  const contentObjects = catalogContentEntries(state, directory.items);
  const byId = new Map(
    contentObjects.map((entry) => [
      entry.kind === "script"
        ? (entry.value.contentId ?? entry.value.id)
        : entry.value.id,
      entry,
    ]),
  );
  const visible = directory.items.flatMap((item) => {
    const entry = byId.get(item.id);
    return entry ? [entry] : [];
  });

  const ownerTitles = buildProjectOptionLabels(projects);
  const deskProject = projects.find(
    (p) => p.kind === "desk" && !p.deletedAt && !p.archivedAt,
  );
  const realProjectIds = new Set(
    projects.filter((p) => p.kind !== "desk").map((p) => p.id),
  );
  const targetImportProjectId = !catalog
    ? project.id
    : scope !== "all"
      ? scope
      : (deskProject?.id ?? project.id);
  const targetImportProjectTitle =
    ownerTitles.get(targetImportProjectId) ?? "无项目";

  useEffect(() => {
    try {
      storage.writeLocal(key, {
        filter,
        query,
        layout,
        scope,
        sort: Object.hasOwn(contentSorts, sort) ? sort : "updated",
      });
    } catch {
      /* Browsing still works. */
    }
  }, [key, filter, query, layout, scope, sort, storage]);

  useEffect(() => {
    setSelectedIds(new Set());
  }, [viewMode, filter, scope, query, effectiveSort]);

  function switchViewMode(next: "all" | "starred" | "archived") {
    if (next === viewMode) return;
    setViewMode(next);
    setSelectedIds(new Set());
    if (next === "archived") setBulkSelectMode(false);
    if (next !== "all") setSearchArchived(false);
    if (next === "archived") {
      if (!Object.hasOwn(archivedContentSorts, sort)) {
        setSort("archived");
      }
    } else if (!Object.hasOwn(contentSorts, sort)) {
      setSort("updated");
    }
  }

  async function handleUndo() {
    if (!undo) return;
    setBusy(true);
    setError("");
    try {
      if (undo.kind === "archive") {
        await client.unarchiveContent({
          commandId: crypto.randomUUID(),
          contentId: undo.contentId,
          expectedRevision: undo.revision,
        });
      } else if (renameMoveRestore) {
        await client.execute({
          type: "organize-content",
          target: {
            kind:
              renameMoveRestore.old.kind === "catalog"
                ? listingKind(renameMoveRestore.old) === "script"
                  ? "script"
                  : "artifact"
                : renameMoveRestore.old.kind,
            id:
              renameMoveRestore.old.kind === "catalog" &&
              listingKind(renameMoveRestore.old) === "script"
                ? renameMoveRestore.old.value.appObjectId
                : renameMoveRestore.old.value.id,
          },
          expectedRevision: renameMoveRestore.revision,
          changes:
            renameMoveRestore.mode === "rename"
              ? { title: renameMoveRestore.old.value.title }
              : { projectId: renameMoveRestore.old.value.projectId },
        });
        setRenameMoveRestore(null);
      }
      setUndo(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "撤销失败。");
    } finally {
      setBusy(false);
    }
  }

  async function togglePin(row: PlatformContent) {
    if (!client.online || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.pinContent({
        commandId: crypto.randomUUID(),
        contentId: row.id,
        expectedRevision: row.revision,
        pinned: !row.pinnedAt,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "置顶操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  async function toggleStar(row: PlatformContent) {
    if (!client.online || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.starContent({
        commandId: crypto.randomUUID(),
        contentId: row.id,
        expectedRevision: row.revision,
        starred: !row.starredAt,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "收藏操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  function renderHeadingStatusMarks(
    row: Pick<PlatformContent, "pinnedAt" | "starredAt" | "archivedAt"> | undefined,
  ) {
    if (!row || isArchivedMode) return null;
    const isPinned = Boolean(row.pinnedAt);
    const isStarred = Boolean(row.starredAt);
    const isArchivedHit = Boolean(row.archivedAt);
    return (
      <>
        {isArchivedHit && (
          <span className="library-archived-badge" title="已归档">
            已归档
          </span>
        )}
        {isPinned && (
          <span
            className="library-pin-mark"
            aria-label="已置顶"
            title="已置顶"
          >
            <Pin className="w-3 h-3" aria-hidden="true" />
          </span>
        )}
        {isStarred && (
          <span
            className="library-star-mark"
            aria-label="已收藏"
            title="已收藏"
          >
            <Star className="w-3 h-3" fill="currentColor" aria-hidden="true" />
          </span>
        )}
      </>
    );
  }

  function renderStarQuickAction(row: PlatformContent, title: string) {
    const isStarred = Boolean(row.starredAt);
    return (
      <Button
        key="star"
        variant="ghost"
        size="icon-xs"
        className={isStarred ? "library-row-star-btn is-starred text-brand hover:text-brand" : "library-row-star-btn"}
        aria-label={isStarred ? `取消收藏：${title}` : `收藏：${title}`}
        title={isStarred ? "取消收藏" : "收藏"}
        disabled={!client.online || busy}
        onClick={() => void toggleStar(row)}
      >
        <Star
          className="w-3.5 h-3.5"
          fill={isStarred ? "currentColor" : "none"}
          aria-hidden="true"
        />
      </Button>
    );
  }

  function pinMenuOption(row: PlatformContent) {
    const isPinned = Boolean(row.pinnedAt);
    return {
      label: isPinned ? "取消置顶" : "置顶",
      icon: isPinned ? <PinOff /> : <Pin />,
      disabled: !client.online || busy,
      onSelect: () => void togglePin(row),
    };
  }

  function starMenuOption(row: PlatformContent) {
    const isStarred = Boolean(row.starredAt);
    return {
      label: isStarred ? "取消收藏" : "收藏",
      icon: <Star fill={isStarred ? "currentColor" : "none"} />,
      disabled: !client.online || busy,
      onSelect: () => void toggleStar(row),
    };
  }

  async function archiveItem(row: PlatformContent, confirmProtected = false) {
    if (!client.online || busy) return;
    setBusy(true);
    setError("");
    try {
      const receipt = await client.archiveContent({
        commandId: crypto.randomUUID(),
        contentId: row.id,
        expectedRevision: row.revision,
        ...(confirmProtected ? { confirmProtected: true } : {}),
      });
      setProtectedArchive(null);
      setRenameMoveRestore(null);
      if (onArchiveUndo) {
        onArchiveUndo({
          contentId: receipt.contentId,
          title: row.title,
          revision: receipt.revision,
        });
      } else {
        setUndo({
          kind: "archive",
          contentId: receipt.contentId,
          title: row.title,
          revision: receipt.revision,
        });
      }
    } catch (e) {
      if (
        !confirmProtected &&
        e instanceof RequestError &&
        e.code === "archive_protected"
      ) {
        setProtectedArchive({ row, message: e.message });
      } else {
        setError(e instanceof Error ? e.message : "归档失败，请重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  function openRowContextMenu(
    event: React.MouseEvent<HTMLElement>,
    opts: {
      id: string;
      title: string;
      projectId: string;
      kind: string;
      entry: CatalogContentEntry;
      row?: PlatformContent;
    },
  ) {
    event.preventDefault();
    const { id, title, projectId, kind, entry, row } = opts;
    const items: AppShortcutMenuItem[] = [
      {
        id: "open",
        label: "打开",
        icon: <ArrowRight size={15} />,
        onSelect: () => onOpen(id),
      },
      ...referenceOptions(row?.id ?? id),
    ];
    if (row && (isArchivedMode || row.archivedAt)) {
      items.push(
        {
          id: "restore",
          label: "恢复为活跃",
          icon: <RotateCcw size={15} />,
          disabled: !client.online || busy,
          onSelect: () => void restoreItems([row]),
        },
        {
          id: "purge",
          label: "彻底删除",
          icon: <Trash2 size={15} />,
          destructive: true,
          disabled: !client.online || busy,
          onSelect: () => setPurgeTargets([row]),
        },
      );
    } else if (row) {
      const isPinned = Boolean(row.pinnedAt);
      const isStarred = Boolean(row.starredAt);
      items.push(
        {
          id: "pin",
          label: isPinned ? "取消置顶" : "置顶",
          icon: isPinned ? <PinOff size={15} /> : <Pin size={15} />,
          disabled: !client.online || busy,
          onSelect: () => void togglePin(row),
        },
        {
          id: "star",
          label: isStarred ? "取消收藏" : "收藏",
          icon: <Star size={15} fill={isStarred ? "currentColor" : "none"} />,
          disabled: !client.online || busy,
          onSelect: () => void toggleStar(row),
        },
      );
      if (onOpenWriting && kind === "document") {
        items.push({
          id: "writing",
          label: "在写作中打开",
          icon: <PenLine size={15} />,
          onSelect: () => onOpenWriting(id),
        });
      }
      items.push(
        {
          id: "rename",
          label: "重命名",
          icon: <PencilLine size={15} />,
          disabled: !client.online,
          onSelect: () => setEditing({ entry, mode: "rename" }),
        },
        {
          id: "move",
          label: "设置项目",
          icon: <FolderOpen size={15} />,
          disabled: !client.online,
          onSelect: () => setEditing({ entry, mode: "move" }),
        },
        {
          id: "create-task",
          label: "基于此新建事项",
          icon: <CalendarPlus size={15} />,
          disabled: !client.online,
          onSelect: () =>
            setTaskTarget({ id, title, projectId, kind }),
        },
        {
          id: "archive",
          label: "归档",
          icon: <Archive size={15} />,
          disabled: !client.online || busy,
          onSelect: () => void archiveItem(row),
        },
      );
    }
    setRowContextMenu({
      x: event.clientX,
      y: event.clientY,
      returnFocusTo: event.currentTarget,
      label: `资料操作：${title}`,
      items,
    });
  }

  async function restoreItems(rows: PlatformContent[]) {
    if (!client.online || !rows.length || busy) return;
    setBusy(true);
    setError("");
    let restored = 0;
    const failed: string[] = [];
    for (const row of rows) {
      try {
        await client.unarchiveContent({
          commandId: crypto.randomUUID(),
          contentId: row.id,
          expectedRevision: row.revision,
        });
        restored += 1;
      } catch (e) {
        failed.push(
          `${row.title}（${e instanceof Error ? e.message : "恢复失败"}）`,
        );
      }
    }
    setBusy(false);
    setSelectedIds(new Set());
    const restoredIds = new Set(rows.map((r) => r.id));
    if (undo?.kind === "archive" && restoredIds.has(undo.contentId)) {
      setUndo(null);
    }
    if (failed.length) {
      setError(`部分资料未能恢复：${failed.join("；")}`);
    } else if (restored > 0) {
      setFeedbackBanner({
        message:
          restored === 1
            ? `已恢复「${rows[0]!.title}」到活跃资料`
            : `已恢复 ${restored} 项资料到活跃列表`,
      });
    }
  }

  async function importFiles(rawFiles: FileList | File[]) {
    const files = Array.from(rawFiles);
    if (!files.length || !client.online) return;
    if (files.length > MAX_IMPORT_BATCH) {
      setError(`单次最多导入 ${MAX_IMPORT_BATCH} 个文件，请分批拖入或选择。`);
      return;
    }

    setError("");
    setFeedbackBanner(null);
    let successCount = 0;
    let lastCreatedId: string | undefined;
    const failed: string[] = [];
    const unsupported: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const ext = fileExtension(file.name);
      setImportingState({
        total: files.length,
        current: i + 1,
        name: file.name,
      });
      try {
        if (DOCUMENT_EXTS.has(ext)) {
          const text = await file.text();
          const receipt = await client.execute({
            type: "import-document",
            projectId: targetImportProjectId,
            relativePath: file.name,
            text,
          });
          lastCreatedId = receipt.entityId;
          successCount += 1;
        } else if (IMAGE_EXTS.has(ext)) {
          const { assetId } = await client.upload(file);
          const receipt = await client.execute({
            type: "create-artifact",
            projectId: targetImportProjectId,
            title: stripExtension(file.name).slice(0, 180) || "导入的图片",
            content: { kind: "image", assetId, alt: "" },
          });
          lastCreatedId = receipt.entityId;
          successCount += 1;
        } else if (READER_EXTS.has(ext)) {
          const result = await client.importReading(file, targetImportProjectId);
          lastCreatedId = result.entityId;
          successCount += 1;
        } else {
          unsupported.push(file.name);
        }
      } catch (e) {
        failed.push(
          `${file.name}（${e instanceof Error ? e.message : "导入失败"}）`,
        );
      }
    }

    setImportingState(null);
    if (importInputRef.current) importInputRef.current.value = "";

    const errors: string[] = [];
    if (unsupported.length) {
      errors.push(
        `暂不支持的文件格式：${unsupported.join("、")}（支持 Markdown/TXT、图片及 PDF/EPUB/DOCX/HTML）`,
      );
    }
    if (failed.length) {
      errors.push(`导入失败：${failed.join("；")}`);
    }
    if (errors.length) setError(errors.join(" "));

    if (successCount > 0) {
      setFeedbackBanner({
        message:
          successCount === 1
            ? `已导入「${files.length === 1 ? files[0]!.name : "1 个文件"}」到${targetImportProjectTitle}`
            : `已导入 ${successCount} 份资料到${targetImportProjectTitle}`,
        openId: successCount === 1 ? lastCreatedId : undefined,
      });
      if (isArchivedMode) switchViewMode("all");
    }
  }

  function handleDragEnter(e: DragEvent<HTMLElement>) {
    if (isArchivedMode || !client.online) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(e: DragEvent<HTMLElement>) {
    if (isArchivedMode || !client.online) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(e: DragEvent<HTMLElement>) {
    if (!dragOver) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  }

  function handleDrop(e: DragEvent<HTMLElement>) {
    dragDepthRef.current = 0;
    setDragOver(false);
    if (isArchivedMode || !client.online) return;
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    e.stopPropagation();
    void importFiles(e.dataTransfer.files);
  }

  function toggleSelected(id: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  const visibleCatalogRows = visible.flatMap((entry) => {
    const contentId =
      entry.kind === "script"
        ? (entry.value.contentId ?? entry.value.id)
        : entry.value.id;
    const row = catalogById.get(contentId);
    return row ? [row] : [];
  });
  const selectableBatchItems = new Map<string, BatchMoveItem>();
  for (const entry of visible) {
    if (
      entry.kind === "artifact" &&
      entry.value.content.kind === "document" &&
      Boolean(entry.value.content.understanding)
    ) {
      continue;
    }
    const contentId =
      entry.kind === "script"
        ? (entry.value.contentId ?? entry.value.id)
        : entry.value.id;
    const row = catalogById.get(contentId);
    if (!row) continue;
    const k =
      entry.kind === "script"
        ? "script"
        : entry.kind === "catalog"
          ? listingKind(entry)
          : entry.value.content.kind;
    const itemKindLabel =
      k === "script"
        ? "剧本"
        : k in kindLabel
          ? kindLabel[k as keyof typeof kindLabel]
          : "内容";
    selectableBatchItems.set(row.id, {
      contentId: row.id,
      title: row.title,
      kindLabel: itemKindLabel,
      sourceProjectId: row.projectId,
      expectedRevision: row.revision,
      archived: Boolean(row.archivedAt),
    });
  }
  const selectableActiveRows = visibleCatalogRows.filter((row) =>
    selectableBatchItems.has(row.id),
  );
  const selectedRows = visibleCatalogRows.filter((row) =>
    selectedIds.has(row.id),
  );
  const selectedBatchMoveItems = selectableActiveRows.flatMap((row) =>
    selectedIds.has(row.id) ? [selectableBatchItems.get(row.id)!] : [],
  );
  const selectedTotalBytes = selectedRows.reduce(
    (sum, row) => sum + (row.byteLength ?? 0),
    0,
  );
  const showSelectionChecks = isArchivedMode || bulkSelectMode;
  const allVisibleSelected =
    isArchivedMode &&
    visibleCatalogRows.length > 0 &&
    visibleCatalogRows.every((row) => selectedIds.has(row.id));
  const allActiveVisibleSelected =
    bulkSelectMode &&
    selectableActiveRows.length > 0 &&
    selectableActiveRows.every((row) => selectedIds.has(row.id));

  function handleBatchMoveCompleted(outcome: BatchMoveOutcome) {
    const doneIds = new Set([...outcome.succeededIds, ...outcome.skippedIds]);
    if (outcome.failed.length === 0) {
      setSelectedIds(new Set());
      setBulkSelectMode(false);
      setError("");
      setFeedbackBanner({
        message:
          outcome.skippedIds.length > 0
            ? `已将 ${outcome.succeededIds.length} 项资料移至「${outcome.targetProjectTitle}」（跳过 ${outcome.skippedIds.length} 项已在目标项目中的资料）`
            : `已将 ${outcome.succeededIds.length} 项资料移至「${outcome.targetProjectTitle}」`,
      });
      return;
    }
    setSelectedIds(
      (prev) => new Set([...prev].filter((id) => !doneIds.has(id))),
    );
  }

  function handlePurgeCompleted(outcome: PurgeOutcome) {
    setSelectedIds(new Set());
    if (outcome.purgedIds.length > 0) {
      onPurgedIds?.(outcome.purgedIds);
    }
    if (
      undo?.kind === "archive" &&
      outcome.purgedIds.includes(undo.contentId)
    ) {
      setUndo(null);
    }
    if (outcome.failed.length) {
      setError(
        `已清理 ${outcome.purgedCount} 项，另有 ${outcome.failed.length} 项失败：${outcome.failed.map((f) => f.title).join("、")}`,
      );
      return;
    }
    const freed = formatContentBytes(outcome.freedBytes);
    setFeedbackBanner({
      message:
        outcome.purgedCount === 1
          ? `已彻底删除${freed ? `，释放 ${freed}` : ""}${outcome.tombstoneCount > 0 ? "（历史事项保留占位记录）" : ""}`
          : `已彻底清理 ${outcome.purgedCount} 项资料${freed ? `，释放 ${freed}` : ""}`,
    });
  }

  const scopedProjects = projects.filter(
    (p) =>
      !p.deletedAt &&
      !p.archivedAt &&
      (!p.kind || ["project", "desk"].includes(p.kind)),
  );
  void stagedVersion;
  const visibleStagedDrafts = readStagedDocumentDrafts(storage, [
    project.id,
    ...projects.map((p) => p.id),
  ]).filter((item) => {
    if (catalog) {
      if (
        scope !== "all" &&
        item.scopeProjectId !== scope &&
        item.targetProjectId !== scope
      ) {
        return false;
      }
    } else if (
      item.scopeProjectId !== project.id &&
      item.targetProjectId !== project.id
    ) {
      return false;
    }
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.markdown.toLowerCase().includes(q)
    );
  });
  const hasCurrentStagedDraft =
    readStagedDocumentDraft(storage, project.id) !== null;
  const currentScopeLabel =
    scope === "all" ? "全部项目" : (ownerTitles.get(scope) ?? "全部项目");
  const isScopeFiltered = scope !== "all";
  const currentSortLabel =
    (activeSortMap as Record<string, string>)[effectiveSort] ?? "最近修改";
  const isSortCustomized =
    effectiveSort !== (isArchivedMode ? "archived" : "updated");

  const creation = (
    <div
      className="content-actions library-header-actions"
      role="group"
      aria-label="创建内容"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn hover:bg-hover hover:text-ink"
        aria-label="导入文件"
        title={`导入本地文件到${targetImportProjectTitle}`}
        disabled={!client.online || !!importingState}
        onClick={() => importInputRef.current?.click()}
      >
        <Upload className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn library-header-ai-btn hover:bg-hover hover:text-brand"
        aria-label="让 Morphz 起草"
        title={`AI 起草文档 · ${project.title}`}
        onClick={() => onCreate("document")}
      >
        <Sparkles className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn library-header-draft-btn text-brand hover:bg-hover hover:text-brand"
        aria-label="直接写文档"
        title={
          hasCurrentStagedDraft
            ? `继续未发布草稿 · ${targetImportProjectTitle}`
            : `新建文档 · ${targetImportProjectTitle}`
        }
        onClick={onWrite}
      >
        <SquarePen className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
        {hasCurrentStagedDraft && (
          <span className="library-draft-dot" aria-hidden="true" />
        )}
      </Button>
    </div>
  );

  return (
    <section
      className={`collection library-collection${dragOver ? " is-drag-over" : ""}`}
      data-surface-mode={surfaceMode}
      data-library-dropzone={!isArchivedMode && surfaceMode === "list" && client.online ? "true" : undefined}
      aria-label={catalog ? "全部内容" : `${project.title}的资料`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={importInputRef}
        type="file"
        multiple
        accept={ACCEPT_IMPORT_TYPES}
        className="hidden-file"
        aria-label="选择要导入的文件"
        onChange={(e) => {
          if (e.target.files?.length) void importFiles(e.target.files);
        }}
      />
      {catalog && toolbarTarget
        ? createPortal(creation, toolbarTarget)
        : creation}

      {dragOver && (
        <div className="library-drop-overlay" aria-hidden="true">
          <div className="library-drop-card">
            <Upload className="w-5 h-5" />
            <p className="library-drop-title">
              松开以导入到「{targetImportProjectTitle}」
            </p>
            <p className="library-drop-hint">
              支持 Markdown / TXT、图片、PDF、EPUB、DOCX 与 HTML（单批最多 10 个）
            </p>
          </div>
        </div>
      )}

      {surfaceMode === "graph" ? (
        <LibraryGraphView
          client={client}
          projects={projects}
          catalog={catalog}
          scope={scope}
          onScopeChange={onScopeChange}
          onOpen={onOpen}
          onSwitchLayout={(nextLayout) => {
            setLayout(nextLayout);
            setSurfaceMode("list");
          }}
        />
      ) : (
        <>
          <div className="library-chrome">
        <div className="library-toolbar">
          <div className="library-toolbar-left">
            <div
              className="filter-tabs"
              role="group"
              aria-label="内容类型"
            >
              {libraryKinds.map((kind) => (
                <Button
                  unstyled
                  key={kind}
                  aria-pressed={kind === filter}
                  onClick={() => setFilter(kind)}
                >
                  {kind === "all"
                    ? "全部"
                    : kind === "script"
                      ? "剧本"
                      : kindLabel[kind]}
                </Button>
              ))}
            </div>
            <div
              className="library-view-toggles"
              role="group"
              aria-label="资料视角"
            >
              <Button
                unstyled
                className={`library-view-toggle is-star${isStarredMode ? " is-active" : ""}`}
                aria-pressed={isStarredMode}
                aria-label="收藏"
                title={isStarredMode ? "点击返回全部资料" : "只看收藏资料"}
                onClick={() =>
                  switchViewMode(isStarredMode ? "all" : "starred")
                }
              >
                <Star
                  className="w-3 h-3"
                  fill={isStarredMode ? "currentColor" : "none"}
                  aria-hidden="true"
                />
                <span>收藏</span>
              </Button>
              <Button
                unstyled
                className={`library-view-toggle${isArchivedMode ? " is-active" : ""}`}
                aria-pressed={isArchivedMode}
                aria-label="已归档"
                title={isArchivedMode ? "点击返回全部资料" : "查看已归档资料"}
                onClick={() =>
                  switchViewMode(isArchivedMode ? "all" : "archived")
                }
              >
                <span>已归档</span>
              </Button>
            </div>
          </div>

          <div className="library-controls">
            {catalog && (
              <span
                className={`library-select-pill${isScopeFiltered ? " is-active" : ""}`}
                title={`范围：${currentScopeLabel}（同时作为默认导入归属）`}
              >
                <Folder className="library-select-icon" aria-hidden="true" />
                <span className="library-select-value" aria-hidden="true">
                  {currentScopeLabel}
                </span>
                <ChevronDown
                  className="library-select-chevron"
                  aria-hidden="true"
                />
                <Select
                  unstyled
                  className="library-scope library-select-native"
                  aria-label="内容范围"
                  value={scope}
                  onChange={(e) => onScopeChange?.(e.target.value)}
                >
                  <option value="all">全部项目</option>
                  {scopedProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {ownerTitles.get(p.id) ?? contentOwnershipTitle(p)}
                    </option>
                  ))}
                </Select>
              </span>
            )}
            <div
              className="library-search-wrap"
              onFocus={() => setSearchFocused(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setSearchFocused(false);
                }
              }}
            >
              <CollectionSearch
                className="library-search-field"
                label="搜索内容"
                placeholder="搜索…"
                title="搜索标题、文档正文、表格或读物章节"
                maxLength={200}
                value={query}
                onChange={setQuery}
              />
              {!isArchivedMode &&
                (Boolean(query.trim()) || searchArchived || searchFocused) && (
                  <Button
                    unstyled
                    type="button"
                    className={`library-search-archived-btn${searchArchived ? " is-active" : ""}`}
                    aria-pressed={searchArchived}
                    title="搜索结果包含已归档资料"
                    onClick={() => setSearchArchived((v) => !v)}
                  >
                    含已归档
                  </Button>
                )}
            </div>
            <span
              className={`library-select-pill${isSortCustomized ? " is-active" : ""}`}
              title={`排序：${currentSortLabel}`}
            >
              <ArrowUpDown className="library-select-icon" aria-hidden="true" />
              <span className="library-select-value" aria-hidden="true">
                {currentSortLabel}
              </span>
              <ChevronDown
                className="library-select-chevron"
                aria-hidden="true"
              />
              <Select
                unstyled
                className="library-sort library-select-native"
                aria-label="内容排序"
                value={effectiveSort}
                onChange={(e) => setSort(e.target.value as ContentSort)}
              >
                {Object.entries(activeSortMap).map(([sortKey, name]) => (
                  <option key={sortKey} value={sortKey}>
                    {name}
                  </option>
                ))}
              </Select>
            </span>
            <div className="layout-switch" role="group" aria-label="内容布局">
              <Button
                unstyled
                aria-label="列表视图"
                title="列表视图"
                aria-pressed={layout === "list"}
                onClick={() => setLayout("list")}
              >
                <List />
              </Button>
              <Button
                unstyled
                aria-label="卡片视图"
                title="卡片视图"
                aria-pressed={layout === "grid"}
                onClick={() => setLayout("grid")}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="library-layout-graph-btn"
                aria-label="图谱视图"
                title="图谱视图"
                aria-pressed={false}
                onClick={() => setSurfaceMode("graph")}
              >
                <Network aria-hidden="true" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div
        className="library-results"
        tabIndex={0}
        role="region"
        aria-label="内容列表"
      >
        <div className="library-caption">
          <div className="library-caption-meta">
            {isArchivedMode && visibleCatalogRows.length > 0 && (
              <label className="library-select-all">
                <Checkbox
                  aria-label="全选当前已归档资料"
                  checked={allVisibleSelected}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedIds(
                        new Set(visibleCatalogRows.map((row) => row.id)),
                      );
                    } else {
                      setSelectedIds(new Set());
                    }
                  }}
                />
                <span>全选</span>
              </label>
            )}
            {!isArchivedMode && bulkSelectMode && selectableActiveRows.length > 0 && (
              <label className="library-select-all">
                <Checkbox
                  aria-label="全选当前已加载资料"
                  checked={allActiveVisibleSelected}
                  onChange={(e) => {
                    if (e.target.checked) {
                      setSelectedIds(
                        new Set(selectableActiveRows.map((row) => row.id)),
                      );
                    } else {
                      setSelectedIds(new Set());
                    }
                  }}
                />
                <span>全选当前已加载</span>
              </label>
            )}
            <span>
              {directory.busy && directory.count === null
                ? visible.length > 0
                  ? "正在更新…"
                  : "\u00a0"
                : `${directory.count ?? visible.length} 项资料`}
            </span>
            {isStarredMode && (
              <Badge variant="outline" className="text-[11px] py-0 px-1.5">
                仅收藏
              </Badge>
            )}
            {isArchivedMode && (
              <span className="library-archive-hint">
                已归档内容不参与日常视图，可随时恢复或彻底删除
              </span>
            )}
          </div>
          {!isArchivedMode && selectableActiveRows.length > 0 && (
            <div className="library-caption-actions">
              <Button
                variant={bulkSelectMode ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={bulkSelectMode}
                disabled={!client.online && !bulkSelectMode}
                onClick={() => {
                  setBulkSelectMode((prev) => {
                    if (prev) setSelectedIds(new Set());
                    return !prev;
                  });
                }}
              >
                {bulkSelectMode ? "退出批量" : "批量管理"}
              </Button>
            </div>
          )}
        </div>

        {isArchivedMode && selectedIds.size > 0 && (
          <div className="library-batch-bar" role="region" aria-label="批量清理操作">
            <span className="library-batch-summary">
              已选 {selectedRows.length} 项
              {formatContentBytes(selectedTotalBytes)
                ? ` · 约 ${formatContentBytes(selectedTotalBytes)}`
                : ""}
            </span>
            <div className="library-batch-actions">
              <Button
                variant="secondary"
                size="xs"
                disabled={busy || !client.online}
                onClick={() => void restoreItems(selectedRows)}
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>批量恢复</span>
              </Button>
              <Button
                variant="destructive-ghost"
                size="xs"
                disabled={busy || !client.online}
                onClick={() => setPurgeTargets(selectedRows)}
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                <span>批量彻底删除</span>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setSelectedIds(new Set())}
              >
                取消选择
              </Button>
            </div>
          </div>
        )}

        {!isArchivedMode && bulkSelectMode && (
          <div className="library-batch-bar" role="region" aria-label="批量整理操作">
            <span className="library-batch-summary">
              {selectedBatchMoveItems.length > 0
                ? `已选 ${selectedBatchMoveItems.length} 项`
                : "请勾选需要移动的资料（仅限当前已加载）"}
            </span>
            <div className="library-batch-actions">
              <Button
                variant="primary"
                size="xs"
                disabled={
                  busy || !client.online || selectedBatchMoveItems.length === 0
                }
                onClick={() => setBatchMoveTargets(selectedBatchMoveItems)}
              >
                <FolderOpen className="w-3 h-3" aria-hidden="true" />
                <span>批量设置项目</span>
              </Button>
              {selectedIds.size > 0 && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedIds(new Set())}
                >
                  取消选择
                </Button>
              )}
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setBulkSelectMode(false);
                  setSelectedIds(new Set());
                }}
              >
                退出批量
              </Button>
            </div>
          </div>
        )}

        <LibraryUndoToast
          notice={undo}
          busy={busy}
          onUndo={() => void handleUndo()}
          onDismiss={() => {
            setUndo(null);
            setRenameMoveRestore(null);
          }}
        />

        {importingState && (
          <div className="library-status-banner" role="status" aria-live="polite">
            <Upload className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              正在导入 ({importingState.current}/{importingState.total})：
              {importingState.name}
            </span>
          </div>
        )}

        {error && (
          <p role="alert" className="error library-inline-error">
            {error}
          </p>
        )}
        {directory.error && (
          <p className="content-search-note" role="alert">
            {directory.error}{" "}
            <Button variant="secondary" size="xs" onClick={directory.retry}>
              重试
            </Button>
          </p>
        )}
        {directory.searchError && (
          <p className="content-search-note" role="alert">
            {directory.searchError}{" "}
            <Button variant="secondary" size="xs" onClick={directory.retry}>
              重试
            </Button>
          </p>
        )}

        {viewMode === "all" &&
          (filter === "all" || filter === "document") &&
          visibleStagedDrafts.length > 0 && (
            <section
              className="library-staged-drafts"
              role="region"
              aria-label="暂存草稿"
            >
              <div className="library-staged-drafts-head">
                <span className="library-staged-drafts-label">
                  暂存草稿 ({visibleStagedDrafts.length})
                </span>
                <span className="library-staged-drafts-hint">
                  未点“创建”，仅保存在本机
                </span>
              </div>
              <div className="library-staged-drafts-list">
                {visibleStagedDrafts.map((item) => {
                  const draftTitle = item.title.trim() || "未命名文档草稿";
                  const targetName = scopedProjects.some(
                    (p) => p.id === item.targetProjectId,
                  )
                    ? ownerTitles.get(item.targetProjectId)
                    : undefined;
                  return (
                    <article
                      className="library-staged-draft-card"
                      key={item.draftId}
                    >
                      <Button
                        unstyled
                        className="library-staged-draft-open"
                        aria-label={`继续编辑草稿：${draftTitle}`}
                        onClick={() =>
                          onResumeDraft
                            ? onResumeDraft(item.scopeProjectId)
                            : onWrite()
                        }
                      >
                        <div className="library-staged-draft-title-row">
                          <SquarePen
                            className="w-3.5 h-3.5 shrink-0 text-brand"
                            aria-hidden="true"
                          />
                          <span className="library-staged-draft-title">
                            {draftTitle}
                          </span>
                          <span className="library-staged-draft-badge">
                            未发布草稿
                          </span>
                          {targetName && (
                            <span className="library-staged-draft-project">
                              {targetName}
                            </span>
                          )}
                        </div>
                        {item.preview && (
                          <p className="library-staged-draft-preview">
                            {item.preview}
                          </p>
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="library-staged-draft-discard"
                        aria-label={`丢弃草稿：${draftTitle}`}
                        title="丢弃暂存草稿"
                        onClick={() => {
                          discardStagedDocumentDraft(
                            storage,
                            item.scopeProjectId,
                          );
                          onDiscardDraft?.(item.scopeProjectId);
                        }}
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </Button>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

        <div className={layout === "grid" ? "artifact-grid" : "artifact-list"}>
          {visible.map((entry) => {
            if (
              entry.kind === "catalog" &&
              entry.value.appId === "morphz.script-studio"
            ) {
              const script = entry.value;
              const row = catalogById.get(script.id) ?? script;
              const sizeLabel = formatContentBytes(row.byteLength);
              const showProjectName =
                (!catalog || scope === "all") &&
                realProjectIds.has(script.projectId);
              const timeValue = isArchivedMode
                ? (row.archivedAt ?? script.updatedAt)
                : script.updatedAt;
              return (
                <article
                  className={`artifact-card${selectedIds.has(script.id) ? " is-selected" : ""}`}
                  key={script.id}
                  onContextMenu={(event) =>
                    openRowContextMenu(event, {
                      id: script.id,
                      title: script.title,
                      projectId: script.projectId,
                      kind: "script",
                      entry,
                      row: catalogById.get(script.id),
                    })
                  }
                >
                  {showSelectionChecks && (
                    <div className="library-row-check">
                      <Checkbox
                        aria-label={`选择资料：${script.title}`}
                        checked={selectedIds.has(script.id)}
                        onChange={(e) =>
                          toggleSelected(script.id, e.target.checked)
                        }
                      />
                    </div>
                  )}
                  <Button
                    unstyled
                    className="artifact-card-open"
                    aria-label={`打开内容：${script.title}`}
                    onClick={() => onOpen(script.id)}
                  >
                    <div className="artifact-card-heading">
                      <Clapperboard />
                      <h2>{script.title}</h2>
                      {renderHeadingStatusMarks(row)}
                    </div>
                    {row.previewExcerpt ? (
                      layout === "grid" ? (
                        <div className="artifact-preview" data-kind="script">
                          <p>{row.previewExcerpt}</p>
                        </div>
                      ) : (
                        <p className="library-row-excerpt">
                          {row.previewExcerpt}
                        </p>
                      )
                    ) : (
                      layout === "grid" && (
                        <p className="content-match">
                          <ScriptCatalogProgress
                            client={client}
                            entry={scriptLibraryEntryFromContent(script)}
                          />
                        </p>
                      )
                    )}
                    <div className="artifact-caption">
                      <span>
                        {showProjectName
                          ? `${ownerTitles.get(script.projectId)} · 剧本`
                          : "剧本"}
                      </span>
                      {catalogAuthorLabel(row) && (
                        <span className="content-origin">
                          {catalogAuthorLabel(row)}
                        </span>
                      )}
                      {sizeLabel && (
                        <span className="library-size">{sizeLabel}</span>
                      )}
                      <time dateTime={timeValue}>
                        {formatLibraryTime(timeValue)}
                      </time>
                    </div>
                  </Button>
                  <div className="content-item-actions" key="content-actions">
                    {isArchivedMode ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={`恢复：${script.title}`}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          恢复
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={`彻底删除：${script.title}`}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          彻底删除
                        </Button>
                      </>
                    ) : (
                      <>
                        {renderStarQuickAction(row, script.title)}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`归档：${script.title}`}
                          title="归档"
                          disabled={!client.online || busy}
                          onClick={() => void archiveItem(row)}
                        >
                          <Archive className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                        <ComposerOptions
                          label={`内容操作：${script.title}`}
                          menuLabel="内容操作"
                          below
                          options={[
                            ...referenceOptions(row.id),
                            starMenuOption(row),
                            pinMenuOption(row),
                            {
                              label: "重命名",
                              icon: <PencilLine />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                            },
                            {
                              label: "设置项目",
                              icon: <FolderOpen />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                            },
                            {
                              label: "基于此新建事项",
                              icon: <CalendarPlus />,
                              disabled: !client.online,
                              onSelect: () =>
                                setTaskTarget({
                                  id: script.id,
                                  title: script.title,
                                  projectId: script.projectId,
                                  kind: "script",
                                }),
                            },
                            {
                              label: "归档",
                              icon: <Archive />,
                              disabled: !client.online || busy,
                              onSelect: () => void archiveItem(row),
                            },
                          ]}
                        />
                      </>
                    )}
                  </div>
                </article>
              );
            }

            if (entry.kind === "catalog") {
              const a = entry.value;
              const kind = listingKind(entry);
              const knownKind = kind in kindLabel;
              const row = catalogById.get(a.id) ?? a;
              const hit = hits.get(a.id);
              const snippet =
                hit?.revision === listingRevision(entry)
                  ? searchPreview(hit.excerpt, a.title, query, {
                      kind: hit.kind,
                      page: hit.page,
                    })
                  : null;
              const authorLabel = catalogAuthorLabel(row, kind);
              const appSourceLabel = contentAppSourceLabel(row, kind);
              const sizeLabel = formatContentBytes(row.byteLength);
              const ownerName = ownerTitles.get(a.projectId);
              const showOwner =
                (!catalog || scope === "all") &&
                (realProjectIds.has(a.projectId) || !ownerName);
              const timeValue = isArchivedMode
                ? (row.archivedAt ?? a.updatedAt)
                : a.updatedAt;
              return (
                <article
                  className={`artifact-card${selectedIds.has(a.id) ? " is-selected" : ""}`}
                  data-opening={openingItemId === a.id ? "true" : undefined}
                  key={a.id}
                  onContextMenu={(event) =>
                    openRowContextMenu(event, {
                      id: a.id,
                      title: a.title,
                      projectId: a.projectId,
                      kind,
                      entry,
                      row,
                    })
                  }
                >
                  {showSelectionChecks && (
                    <div className="library-row-check">
                      <Checkbox
                        aria-label={`选择资料：${a.title}`}
                        checked={selectedIds.has(a.id)}
                        onChange={(e) => toggleSelected(a.id, e.target.checked)}
                      />
                    </div>
                  )}
                  <Button
                    unstyled
                    className="artifact-card-open"
                    onClick={() => {
                      onOpeningHint?.({ id: a.id, title: a.title, kind });
                      onOpen(a.id);
                    }}
                    aria-label={`打开内容：${a.title}`}
                    title={`${a.title} · v${listingRevision(entry)}`}
                  >
                    <div className="artifact-card-heading">
                      {kind === "script" ? (
                        <Clapperboard />
                      ) : knownKind ? (
                        <ObjectIcon
                          kind={kind as Artifact["content"]["kind"]}
                        />
                      ) : (
                        <FilePlus2 />
                      )}
                      <h2>{a.title}</h2>
                      {openingItemId === a.id && (
                        <Loader2
                          className="w-3.5 h-3.5 animate-spin shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      {renderHeadingStatusMarks(row)}
                    </div>
                    {snippet ? (
                      <p className="content-match">{snippet}</p>
                    ) : row.previewExcerpt && kind !== "image" ? (
                      layout === "grid" ? (
                        <div className="artifact-preview" data-kind={kind}>
                          <p>{row.previewExcerpt}</p>
                        </div>
                      ) : (
                        <p className="library-row-excerpt">
                          {row.previewExcerpt}
                        </p>
                      )
                    ) : (
                      layout === "grid" &&
                      kind === "image" && (
                        <CatalogPreview id={a.id} client={client} />
                      )
                    )}
                    <div className="artifact-caption">
                      <span>
                        {showOwner
                          ? `${ownerName ?? "所属空间不可用"} · `
                          : ""}
                        {kind === "script"
                          ? "剧本"
                          : knownKind
                            ? kindLabel[kind as keyof typeof kindLabel]
                            : "内容"}
                      </span>
                      {authorLabel && (
                        <span className="content-origin">{authorLabel}</span>
                      )}
                      {appSourceLabel && (
                        <span className="library-source-badge">{appSourceLabel}</span>
                      )}
                      {sizeLabel && (
                        <span className="library-size">{sizeLabel}</span>
                      )}
                      <time dateTime={timeValue}>
                        {formatLibraryTime(timeValue)}
                      </time>
                    </div>
                  </Button>
                  {row.sourceTaskId && (
                    <div className="content-related">
                      <Button
                        unstyled
                        onClick={() => onOpen(row.sourceTaskId!)}
                        title="查看生成此资料的事项"
                      >
                        <span>来自事项</span>
                        <ArrowRight />
                      </Button>
                    </div>
                  )}
                  <div className="content-item-actions" key="content-actions">
                    {isArchivedMode ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={`恢复：${a.title}`}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          恢复
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={`彻底删除：${a.title}`}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          彻底删除
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          key="compose"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`让智能体处理：${a.title}`}
                          title="带入对话引用"
                          onClick={() => onCompose(a.id)}
                        >
                          <MessageSquareText
                            className="w-3.5 h-3.5"
                            aria-hidden="true"
                          />
                        </Button>
                        {renderStarQuickAction(row, a.title)}
                        <Button
                          key="archive"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`归档：${a.title}`}
                          title="归档"
                          disabled={!client.online || busy}
                          onClick={() => void archiveItem(row)}
                        >
                          <Archive className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                        <ComposerOptions
                          key="menu"
                          label={`内容操作：${a.title}`}
                          menuLabel="内容操作"
                          below
                          options={[
                            ...(onOpenWriting && kind === "document"
                              ? [
                                  {
                                    label: "在写作中打开",
                                    icon: <PenLine />,
                                    onSelect: () => onOpenWriting(a.id),
                                  },
                                ]
                              : []),
                            ...referenceOptions(row.id),
                            starMenuOption(row),
                            pinMenuOption(row),
                            {
                              label: "重命名",
                              icon: <PencilLine />,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                              disabled: !client.online,
                            },
                            {
                              label: "设置项目",
                              icon: <FolderOpen />,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                              disabled: !client.online,
                            },
                            {
                              label: "基于此新建事项",
                              icon: <CalendarPlus />,
                              disabled: !client.online,
                              onSelect: () =>
                                setTaskTarget({
                                  id: a.id,
                                  title: a.title,
                                  projectId: a.projectId,
                                  kind,
                                }),
                            },
                            {
                              label: "归档",
                              icon: <Archive />,
                              disabled: !client.online || busy,
                              onSelect: () => void archiveItem(row),
                            },
                          ]}
                        />
                      </>
                    )}
                  </div>
                </article>
              );
            }

            if (entry.kind === "script") {
              const p = entry.value;
              const contentId = p.contentId ?? p.id;
              const row = catalogById.get(contentId);
              const sizeLabel = formatContentBytes(row?.byteLength);
              const showOwner =
                (!catalog || scope === "all") &&
                realProjectIds.has(p.projectId);
              const timeValue = isArchivedMode
                ? (row?.archivedAt ?? p.updatedAt)
                : p.updatedAt;
              return (
                <article
                  className={`artifact-card${selectedIds.has(contentId) ? " is-selected" : ""}`}
                  key={contentId}
                  onContextMenu={(event) =>
                    openRowContextMenu(event, {
                      id: contentId, title: p.title, projectId: p.projectId,
                      kind: "script", entry, row,
                    })
                  }
                >
                  {showSelectionChecks && row && (
                    <div className="library-row-check">
                      <Checkbox
                        aria-label={`选择资料：${p.title}`}
                        checked={selectedIds.has(contentId)}
                        onChange={(e) =>
                          toggleSelected(contentId, e.target.checked)
                        }
                      />
                    </div>
                  )}
                  <Button
                    unstyled
                    className="artifact-card-open"
                    aria-label={`打开内容：${p.title}`}
                    onClick={() => onOpen(p.id)}
                  >
                    <div className="artifact-card-heading">
                      <Clapperboard />
                      <h2>{p.title}</h2>
                      {renderHeadingStatusMarks(row)}
                    </div>
                    {row?.previewExcerpt ? (
                      layout === "grid" ? (
                        <div className="artifact-preview" data-kind="script">
                          <p>{row.previewExcerpt}</p>
                        </div>
                      ) : (
                        <p className="library-row-excerpt">
                          {row.previewExcerpt}
                        </p>
                      )
                    ) : (
                      layout === "grid" && (
                        <p className="content-match">
                          {p.items.filter((i) => i.kind === "episode").length}{" "}
                          集 ·{" "}
                          {p.items.filter((i) => i.kind === "scene").length} 场
                        </p>
                      )
                    )}
                    <div className="artifact-caption">
                      <span>
                        {showOwner
                          ? `${ownerTitles.get(p.projectId)} · 剧本`
                          : "剧本"}
                      </span>
                      <span className="content-origin">
                        {contentOrigin(p, state.actants)}
                      </span>
                      {sizeLabel && (
                        <span className="library-size">{sizeLabel}</span>
                      )}
                      <time dateTime={timeValue}>
                        {formatLibraryTime(timeValue)}
                      </time>
                    </div>
                  </Button>
                  <div className="content-item-actions" key="content-actions">
                    {isArchivedMode && row ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={`恢复：${p.title}`}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          恢复
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={`彻底删除：${p.title}`}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          彻底删除
                        </Button>
                      </>
                    ) : (
                      <>
                        {row && renderStarQuickAction(row, p.title)}
                        {row && (
                          <Button
                            key="archive"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`归档：${p.title}`}
                            title="归档"
                            disabled={!client.online || busy}
                            onClick={() => void archiveItem(row)}
                          >
                            <Archive
                              className="w-3.5 h-3.5"
                              aria-hidden="true"
                            />
                          </Button>
                        )}
                        <ComposerOptions
                          key="menu"
                          label={`内容操作：${p.title}`}
                          menuLabel="内容操作"
                          below
                          options={[
                            ...referenceOptions(contentId),
                            ...(row
                              ? [starMenuOption(row), pinMenuOption(row)]
                              : []),
                            {
                              label: "重命名",
                              icon: <PencilLine />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                            },
                            {
                              label: "设置项目",
                              icon: <FolderOpen />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                            },
                            {
                              label: "基于此新建事项",
                              icon: <CalendarPlus />,
                              disabled: !client.online,
                              onSelect: () =>
                                setTaskTarget({
                                  id: p.contentId ?? p.id,
                                  title: p.title,
                                  projectId: p.projectId,
                                  kind: "script",
                                }),
                            },
                            ...(row
                              ? [
                                  {
                                    label: "归档",
                                    icon: <Archive />,
                                    disabled: !client.online || busy,
                                    onSelect: () => void archiveItem(row),
                                  },
                                ]
                              : []),
                          ]}
                        />
                      </>
                    )}
                  </div>
                </article>
              );
            }

            const a = entry.value;
            const row = catalogById.get(a.id);
            const tasks = relatedContentTasks(a, objects, state.relations);
            const hit = hits.get(a.id);
            const snippet =
              hit?.revision === a.revision
                ? searchPreview(hit.excerpt, a.title, query, {
                    kind: hit.kind,
                    page: hit.page,
                  })
                : null;
            const isUnderstanding =
              a.content.kind === "document" && !!a.content.understanding;
            const sizeLabel = formatContentBytes(row?.byteLength);
            const ownerName = ownerTitles.get(a.projectId);
            const showOwner =
              (!catalog || scope === "all") &&
              (realProjectIds.has(a.projectId) || !ownerName);
            const timeValue = isArchivedMode
              ? (row?.archivedAt ?? a.updatedAt)
              : a.updatedAt;
            return (
              <article
                className={`artifact-card${selectedIds.has(a.id) ? " is-selected" : ""}`}
                key={a.id}
                onContextMenu={(event) =>
                  openRowContextMenu(event, {
                    id: a.id, title: a.title, projectId: a.projectId,
                    kind: a.content.kind, entry, row,
                  })
                }
              >
                {(isArchivedMode || (bulkSelectMode && !isUnderstanding)) && row && (
                  <div className="library-row-check">
                    <Checkbox
                      aria-label={`选择资料：${a.title}`}
                      checked={selectedIds.has(a.id)}
                      onChange={(e) => toggleSelected(a.id, e.target.checked)}
                    />
                  </div>
                )}
                <Button
                  unstyled
                  className="artifact-card-open"
                  onClick={() => onOpen(a.id)}
                  aria-label={`打开内容：${a.title}`}
                  title={`${a.title} · v${a.revision}`}
                >
                  <div className="artifact-card-heading">
                    <ObjectIcon kind={a.content.kind} />
                    <h2>{a.title}</h2>
                    {renderHeadingStatusMarks(row)}
                  </div>
                  {snippet ? (
                    <p className="content-match">{snippet}</p>
                  ) : layout === "grid" ? (
                    <ContentPreview artifact={a} />
                  ) : (
                    row?.previewExcerpt && (
                      <p className="library-row-excerpt">
                        {row.previewExcerpt}
                      </p>
                    )
                  )}
                  <div className="artifact-caption">
                    <span>
                      {showOwner ? `${ownerName ?? "所属空间不可用"} · ` : ""}
                      {kindLabel[a.content.kind]}
                    </span>
                    <span className="content-origin">
                      {contentOrigin(a, state.actants)}
                    </span>
                    {contentAppSourceLabel(row, a.content.kind) && (
                      <span className="library-source-badge">
                        {contentAppSourceLabel(row, a.content.kind)}
                      </span>
                    )}
                    {sizeLabel && (
                      <span className="library-size">{sizeLabel}</span>
                    )}
                    <time
                      dateTime={timeValue}
                      title={`修改于 ${new Date(a.updatedAt).toLocaleString("zh-CN")}`}
                    >
                      {formatLibraryTime(timeValue)}
                    </time>
                  </div>
                </Button>
                {(tasks.length > 0 || row?.sourceTaskId) && (
                  <div className="content-related">
                    <span>来自事项</span>
                    {tasks.length > 0 ? (
                      <>
                        {tasks.slice(0, 1).map((task) => (
                          <Button
                            unstyled
                            key={task.id}
                            onClick={() => onOpen(task.id)}
                            title={task.title}
                          >
                            <span>{task.title}</span>
                            <ArrowRight />
                          </Button>
                        ))}
                        {tasks.length > 1 && (
                          <span>等 {tasks.length} 项</span>
                        )}
                      </>
                    ) : (
                      row?.sourceTaskId && (
                        <Button
                          unstyled
                          onClick={() => onOpen(row.sourceTaskId!)}
                          title="查看来源事项"
                        >
                          <span>查看事项</span>
                          <ArrowRight />
                        </Button>
                      )
                    )}
                  </div>
                )}
                <div className="content-item-actions" key="content-actions">
                  {isArchivedMode && row ? (
                    <>
                      <Button
                        variant="secondary"
                        size="xs"
                        aria-label={`恢复：${a.title}`}
                        disabled={!client.online || busy}
                        onClick={() => void restoreItems([row])}
                      >
                        恢复
                      </Button>
                      <Button
                        variant="destructive-ghost"
                        size="xs"
                        aria-label={`彻底删除：${a.title}`}
                        disabled={!client.online || busy}
                        onClick={() => setPurgeTargets([row])}
                      >
                        彻底删除
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        key="compose"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`让智能体处理：${a.title}`}
                        title="带入对话引用"
                        onClick={() => onCompose(a.id)}
                      >
                        <MessageSquareText
                          className="w-3.5 h-3.5"
                          aria-hidden="true"
                        />
                      </Button>
                      {row && renderStarQuickAction(row, a.title)}
                      {row && (
                        <Button
                          key="archive"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`归档：${a.title}`}
                          title="归档"
                          disabled={
                            !client.online || busy || isUnderstanding
                          }
                          onClick={() => void archiveItem(row)}
                        >
                          <Archive
                            className="w-3.5 h-3.5"
                            aria-hidden="true"
                          />
                        </Button>
                      )}
                      <ComposerOptions
                        key="menu"
                        label={`内容操作：${a.title}`}
                        menuLabel="内容操作"
                        below
                        options={[
                          ...(onOpenWriting && a.content.kind === "document" && !isUnderstanding
                            ? [
                                {
                                  label: "在写作中打开",
                                  icon: <PenLine />,
                                  onSelect: () => onOpenWriting(a.id),
                                },
                              ]
                            : []),
                          ...referenceOptions(a.id),
                          ...(row
                            ? [starMenuOption(row), pinMenuOption(row)]
                            : []),
                          {
                            label: "重命名",
                            icon: <PencilLine />,
                            onSelect: () =>
                              setEditing({ entry, mode: "rename" }),
                            disabled: !client.online || isUnderstanding,
                          },
                          {
                            label: "设置项目",
                            icon: <FolderOpen />,
                            onSelect: () =>
                              setEditing({ entry, mode: "move" }),
                            disabled: !client.online || isUnderstanding,
                          },
                          ...(!isUnderstanding
                            ? [
                                {
                                  label: "基于此新建事项",
                                  icon: <CalendarPlus />,
                                  disabled: !client.online,
                                  onSelect: () =>
                                    setTaskTarget({
                                      id: a.id,
                                      title: a.title,
                                      projectId: a.projectId,
                                      kind: a.content.kind,
                                    }),
                                },
                              ]
                            : []),
                          ...(row
                            ? [
                                {
                                  label: "归档",
                                  icon: <Archive />,
                                  disabled:
                                    !client.online || busy || isUnderstanding,
                                  onSelect: () => void archiveItem(row),
                                },
                              ]
                            : []),
                        ]}
                      />
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>

        {!visible.length &&
          directory.busy &&
          !directory.error &&
          !directory.searchError && (
            <div
              className={
                layout === "grid"
                  ? "library-skeleton-grid"
                  : "library-skeleton-list"
              }
              role="status"
              aria-live="polite"
            >
              <span className="sr-only">正在加载资料…</span>
              {Array.from({ length: 6 }, (_, idx) => (
                <div className="library-skeleton-card" key={idx}>
                  <div className="skeleton-line skeleton-line-mid" />
                  <div className="skeleton-line skeleton-line-long" />
                  <div className="skeleton-line skeleton-line-short" />
                </div>
              ))}
            </div>
          )}

        {!visible.length &&
          !directory.busy &&
          !directory.error &&
          !directory.searchError && (
            <EmptyState
              className="empty-state mt-4"
              icon={
                isArchivedMode ? (
                  <Archive className="w-4 h-4" />
                ) : (
                  <Search className="w-4 h-4" />
                )
              }
              title={
                isArchivedMode
                  ? query || filter !== "all" || (catalog && scope !== "all")
                    ? "没有匹配的已归档资料"
                    : "归档箱是空的"
                  : isStarredMode
                    ? "还没有收藏的资料"
                    : query || filter !== "all"
                      ? "没有找到匹配的资料"
                      : "还没有资料"
              }
              description={
                isArchivedMode
                  ? "日常无需保留的资料可随时归档到这里，支持按占用空间排序并彻底清理。"
                  : viewMode === "all" && !query && filter === "all"
                    ? "支持新建文档，或直接拖入本地 Markdown、图片、PDF、EPUB 与 Word 文件。"
                    : undefined
              }
              action={
                query ||
                filter !== "all" ||
                (catalog && scope !== "all") ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setFilter("all");
                      setQuery("");
                      if (catalog && scope !== "all") onScopeChange?.("all");
                    }}
                  >
                    显示全部资料
                  </Button>
                ) : isStarredMode || isArchivedMode ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => switchViewMode("all")}
                  >
                    返回全部资料
                  </Button>
                ) : (
                  <div className="flex items-center justify-center gap-2">
                    <Button variant="primary" size="sm" onClick={onWrite}>
                      新建文档
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!client.online}
                      onClick={() => importInputRef.current?.click()}
                    >
                      导入文件
                    </Button>
                  </div>
                )
              }
            />
          )}

        {directory.nextCursor && (
          <Button
            variant="outline"
            size="sm"
            className="content-load-more flex mx-auto my-[14px]"
            disabled={directory.busy}
            onClick={() => void directory.loadMore()}
          >
            继续加载
          </Button>
        )}
          </div>
        </>
      )}

      {editing && (
        <ContentMetadata
          entry={editing.entry}
          mode={editing.mode}
          projects={projects}
          client={client}
          onClose={() => setEditing(null)}
          onSaved={(old, revision) => {
            setError("");
            setRenameMoveRestore({ old, revision, mode: editing.mode });
            setUndo({
              kind: editing.mode,
              title: old.value.title,
              revision,
            });
          }}
        />
      )}

      {feedbackBanner && (
        <WorkspaceToast
          position="fixed"
          message={feedbackBanner.message}
          action={
            feedbackBanner.openId
              ? {
                  label: "立即打开",
                  onClick: () => {
                    const id = feedbackBanner.openId!;
                    setFeedbackBanner(null);
                    onOpen(id);
                  },
                }
              : undefined
          }
          onDismiss={() => setFeedbackBanner(null)}
        />
      )}

      {taskCreatedMsg && (
        <WorkspaceToast
          position="fixed"
          message={taskCreatedMsg}
          onDismiss={() => setTaskCreatedMsg("")}
        />
      )}

      {purgeTargets && (
        <LibraryPurgeDialog
          items={purgeTargets}
          client={client}
          onClose={() => setPurgeTargets(null)}
          onCompleted={handlePurgeCompleted}
        />
      )}

      {batchMoveTargets && (
        <BatchContentMoveDialog
          items={batchMoveTargets}
          projects={projects}
          client={client}
          onClose={() => setBatchMoveTargets(null)}
          onCompleted={handleBatchMoveCompleted}
        />
      )}

      {taskTarget && (
        <CreateTaskFromContentDialog
          open
          content={taskTarget}
          state={state}
          client={client}
          onClose={() => setTaskTarget(null)}
          onCreated={(taskId) => onOpen(taskId)}
          onNotice={(msg) => setTaskCreatedMsg(msg)}
        />
      )}

      {protectedArchive && (
        <Dialog
          open
          size="sm"
          busy={busy}
          onClose={() => setProtectedArchive(null)}
          aria-labelledby="collection-protected-archive-title"
        >
          <DialogHeader>
            <DialogTitle id="collection-protected-archive-title">
              确认归档受引用资料？
            </DialogTitle>
            <DialogClose
              disabled={busy}
              onClick={() => setProtectedArchive(null)}
            />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>{protectedArchive.message}</DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => setProtectedArchive(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void archiveItem(protectedArchive.row, true)}
            >
              {busy ? "归档中…" : "仍要归档"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}

      <AppShortcutMenu
        menu={rowContextMenu}
        onClose={() => setRowContextMenu(null)}
      />
    </section>
  );
}

function ScriptCatalogProgress({
  client,
  entry,
}: {
  client: WorkspaceClient;
  entry: import("./platform-client.js").ScriptLibraryEntry;
}) {
  const { element, overview, error } =
    useVisibleScriptOverview<HTMLSpanElement>(client, entry);
  return (
    <span ref={element}>
      {overview
        ? `${overview.progress.episodes} 集 · ${overview.progress.scenes} 场`
        : error
          ? "进度暂不可用"
          : "读取进度中…"}
    </span>
  );
}
