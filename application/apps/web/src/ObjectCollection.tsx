import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArrowRight,
  ArrowUpDown,
  CalendarPlus,
  Check,
  ChevronDown,
  Clapperboard,
  FilePlus2,
  FileText,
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
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import { localizedOwnershipTitle } from "./project-option-labels.js";
import { RequestError, scopedStorage, type WorkspaceClient } from "./client.js";
import {
  type PlatformContent,
  type PlatformContentTag,
} from "./platform-client.js";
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
  getArchivedContentSorts,
  getContentSorts,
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
import { ContentTagDialog } from "./features/content/ContentTagDialog.js";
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
  Input,
  PopoverSurface,
  Select,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";
import {
  LocalLibrarySection,
  type LibrarySourceFilter,
} from "./features/local-documents/LocalLibrarySection.js";
import { isLocalDocumentsAvailable } from "./features/local-documents/local-documents-client.js";
import { useResourceActions } from "./resource-actions.js";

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
    return t("library.common.importedCopy");
  if (!row?.authorKind) return "";
  return row.authorKind === "agent"
    ? t("library.catalog.generatedByMorphz")
    : t("library.catalog.createdByMe");
}

function contentAppSourceLabel(
  row: Pick<PlatformContent, "appId" | "kind" | "sourceAppId"> | undefined,
  fallbackKind?: string,
): string {
  if (row?.appId === "morphz.reader" || fallbackKind === "publication") {
    return t("library.catalog.fromReader");
  }
  if (row?.sourceAppId === "morphz.writing") {
    return t("library.catalog.fromWriting");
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
  useLocale();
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
  const [sourceFilter, setSourceFilter] = useState<LibrarySourceFilter>("all");
  const [searchArchived, setSearchArchived] = useState(false);
  const resourceActions = useResourceActions();
  const localDocsAvailable = isLocalDocumentsAvailable();
  const [searchFocused, setSearchFocused] = useState(false);
  const [rowContextMenu, setRowContextMenu] =
    useState<AppShortcutMenuAnchor | null>(null);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagFilterOpen, setTagFilterOpen] = useState(false);
  const [tagCatalog, setTagCatalog] = useState<PlatformContentTag[]>([]);
  const [tagCatalogBusy, setTagCatalogBusy] = useState(false);
  const [tagCatalogError, setTagCatalogError] = useState("");
  const [tagSearch, setTagSearch] = useState("");
  const [taggingTarget, setTaggingTarget] = useState<{
    id: string;
    title: string;
    revision: number;
    tags: string[];
  } | null>(null);
  const tagFilterRef = useRef<HTMLDivElement | null>(null);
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
  const activeSortMap = isArchivedMode
    ? getArchivedContentSorts()
    : getContentSorts();
  const effectiveSort: ContentSort = Object.hasOwn(activeSortMap, sort)
    ? sort
    : isArchivedMode
      ? "archived"
      : "updated";

  useEffect(() => {
    if (!tagFilterOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!tagFilterRef.current?.contains(event.target as Node | null)) {
        setTagFilterOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setTagFilterOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [tagFilterOpen]);

  useEffect(() => {
    if (!tagFilterOpen || !client.online) return;
    const controller = new AbortController();
    setTagCatalogBusy(true);
    setTagCatalogError("");
    void client
      .listContentTags(
        {
          ...(scope === "all" ? {} : { projectId: scope }),
          appIds: listedApps,
          archived: isArchivedMode ? "only" : "exclude",
          ...(isStarredMode ? { starredOnly: true } : {}),
          limit: 100,
        },
        controller.signal,
      )
      .then((page) => {
        if (controller.signal.aborted) return;
        setTagCatalog(page.items);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setTagCatalogError(
          err instanceof Error ? err.message : t("library.tags.loadFailed"),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setTagCatalogBusy(false);
      });
    return () => controller.abort();
  }, [
    tagFilterOpen,
    client,
    client.online,
    client.contentCatalogVersion,
    scope,
    isArchivedMode,
    isStarredMode,
  ]);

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
      ...(selectedTags.length ? { tags: selectedTags } : {}),
      ...(query.trim() ? { query: query.trim() } : {}),
      sort: effectiveSort,
    },
    surfaceMode === "list" && sourceFilter !== "local",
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
    ownerTitles.get(targetImportProjectId) ?? t("library.common.noProject");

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
  }, [viewMode, filter, scope, query, effectiveSort, selectedTags]);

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
      setError(
        e instanceof Error ? e.message : t("library.collection.undoFailed"),
      );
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
      setError(
        e instanceof Error ? e.message : t("library.collection.pinFailed"),
      );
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
      setError(
        e instanceof Error ? e.message : t("library.collection.starFailed"),
      );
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
          <span
            className="library-archived-badge"
            title={t("library.common.archived")}
          >
            {t("library.common.archived")}
          </span>
        )}
        {isPinned && (
          <span
            className="library-pin-mark"
            aria-label={t("library.collection.pinnedAria")}
            title={t("library.collection.pinnedAria")}
          >
            <Pin className="w-3 h-3" aria-hidden="true" />
          </span>
        )}
        {isStarred && (
          <span
            className="library-star-mark"
            aria-label={t("library.collection.starredAria")}
            title={t("library.collection.starredAria")}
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
        aria-label={t(
          isStarred
            ? "library.collection.unstarFor"
            : "library.collection.starFor",
          { title },
        )}
        title={isStarred ? t("library.common.unstar") : t("library.common.star")}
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
      label: isPinned ? t("library.common.unpin") : t("library.common.pin"),
      icon: isPinned ? <PinOff /> : <Pin />,
      disabled: !client.online || busy,
      onSelect: () => void togglePin(row),
    };
  }

  function starMenuOption(row: PlatformContent) {
    const isStarred = Boolean(row.starredAt);
    return {
      label: isStarred ? t("library.common.unstar") : t("library.common.star"),
      icon: <Star fill={isStarred ? "currentColor" : "none"} />,
      disabled: !client.online || busy,
      onSelect: () => void toggleStar(row),
    };
  }

  function normalizeTagKey(value: string): string {
    return value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en-US");
  }

  function toggleTagFilter(label: string) {
    const key = normalizeTagKey(label);
    if (!key) return;
    setSelectedTags((prev) => {
      if (prev.some((item) => normalizeTagKey(item) === key)) {
        return prev.filter((item) => normalizeTagKey(item) !== key);
      }
      if (prev.length >= 5) return prev;
      return [...prev, label];
    });
  }

  function openTagDialogForRow(row: PlatformContent, title?: string) {
    setTaggingTarget({
      id: row.id,
      title: title ?? row.title,
      revision: row.revision,
      tags: row.tags ?? [],
    });
  }

  function tagMenuOption(row: PlatformContent, title?: string) {
    return {
      label: t("library.common.manageTags"),
      icon: <Tag />,
      disabled: !client.online || busy,
      onSelect: () => openTagDialogForRow(row, title),
    };
  }

  function renderContentTags(tags: readonly string[] | undefined) {
    if (!tags?.length) return null;
    const shown = tags.slice(0, 3);
    const overflow = tags.length - shown.length;
    const selectedKeys = new Set(selectedTags.map(normalizeTagKey));
    return (
      <div className="content-tag-row">
        {shown.map((label) => {
          const key = normalizeTagKey(label);
          const active = selectedKeys.has(key);
          return (
            <Button
              key={key}
              variant="ghost"
              size="xs"
              type="button"
              className={`content-tag-chip${active ? " is-active" : ""}`}
              aria-pressed={active}
              aria-label={t("library.tags.filterByAria", { tag: label })}
              onClick={() => toggleTagFilter(label)}
            >
              <Tag className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </Button>
          );
        })}
        {overflow > 0 && (
          <span
            className="content-tag-overflow"
            title={t("library.tags.overflowTitle", { count: overflow })}
          >
            +{overflow}
          </span>
        )}
      </div>
    );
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
        setError(
          e instanceof Error ? e.message : t("library.collection.archiveFailed"),
        );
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
        label: t("library.common.open"),
        icon: <ArrowRight size={15} />,
        onSelect: () => onOpen(id),
      },
      ...referenceOptions(row?.id ?? id),
    ];
    if (row && (isArchivedMode || row.archivedAt)) {
      items.push(
        {
          id: "restore",
          label: t("library.collection.restoreActive"),
          icon: <RotateCcw size={15} />,
          disabled: !client.online || busy,
          onSelect: () => void restoreItems([row]),
        },
        {
          id: "purge",
          label: t("library.common.purge"),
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
          label: isPinned ? t("library.common.unpin") : t("library.common.pin"),
          icon: isPinned ? <PinOff size={15} /> : <Pin size={15} />,
          disabled: !client.online || busy,
          onSelect: () => void togglePin(row),
        },
        {
          id: "star",
          label: isStarred ? t("library.common.unstar") : t("library.common.star"),
          icon: <Star size={15} fill={isStarred ? "currentColor" : "none"} />,
          disabled: !client.online || busy,
          onSelect: () => void toggleStar(row),
        },
        {
          id: "tags",
          label: t("library.common.manageTags"),
          icon: <Tag size={15} />,
          disabled: !client.online || busy,
          onSelect: () => openTagDialogForRow(row, title),
        },
      );
      if (onOpenWriting && kind === "document") {
        items.push({
          id: "writing",
          label: t("library.common.openInWriting"),
          icon: <PenLine size={15} />,
          onSelect: () => onOpenWriting(id),
        });
      }
      items.push(
        {
          id: "rename",
          label: t("library.common.rename"),
          icon: <PencilLine size={15} />,
          disabled: !client.online,
          onSelect: () => setEditing({ entry, mode: "rename" }),
        },
        {
          id: "move",
          label: t("library.common.setProject"),
          icon: <FolderOpen size={15} />,
          disabled: !client.online,
          onSelect: () => setEditing({ entry, mode: "move" }),
        },
        {
          id: "create-task",
          label: t("library.common.createTaskFromContent"),
          icon: <CalendarPlus size={15} />,
          disabled: !client.online,
          onSelect: () =>
            setTaskTarget({ id, title, projectId, kind }),
        },
        {
          id: "archive",
          label: t("library.common.archive"),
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
      label: t("library.common.libraryActionsFor", { title }),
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
          t("library.collection.restoreFailedItem", {
            title: row.title,
            error:
              e instanceof Error
                ? e.message
                : t("library.collection.restoreFailedFallback"),
          }),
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
      setError(
        t("library.collection.restorePartialFailed", {
          details: failed.join(t("library.common.semicolon")),
        }),
      );
    } else if (restored > 0) {
      setFeedbackBanner({
        message:
          restored === 1
            ? t("library.collection.restoredOne", { title: rows[0]!.title })
            : t("library.collection.restoredMany", { count: restored }),
      });
    }
  }

  async function importFiles(rawFiles: FileList | File[]) {
    const files = Array.from(rawFiles);
    if (!files.length || !client.online) return;
    if (files.length > MAX_IMPORT_BATCH) {
      setError(
        t("library.collection.importLimitError", { max: MAX_IMPORT_BATCH }),
      );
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
            title:
              stripExtension(file.name).slice(0, 180) ||
              t("library.collection.importedImageTitle"),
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
          t("library.collection.restoreFailedItem", {
            title: file.name,
            error:
              e instanceof Error
                ? e.message
                : t("library.collection.importFailedFallback"),
          }),
        );
      }
    }

    setImportingState(null);
    if (importInputRef.current) importInputRef.current.value = "";

    const errors: string[] = [];
    if (unsupported.length) {
      errors.push(
        t("library.collection.importUnsupported", {
          files: unsupported.join(t("library.common.listSep")),
        }),
      );
    }
    if (failed.length) {
      errors.push(
        t("library.collection.importFailedList", {
          details: failed.join(t("library.common.semicolon")),
        }),
      );
    }
    if (errors.length) setError(errors.join(" "));

    if (successCount > 0) {
      setFeedbackBanner({
        message:
          successCount === 1
            ? t("library.collection.importedOne", {
                name:
                  files.length === 1
                    ? files[0]!.name
                    : t("library.collection.importOneFile"),
                project: targetImportProjectTitle,
              })
            : t("library.collection.importedMany", {
                count: successCount,
                project: targetImportProjectTitle,
              }),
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
        ? t("library.common.script")
        : k in kindLabel
          ? kindLabel[k as keyof typeof kindLabel]
          : t("library.common.content");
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
            ? t("library.collection.movedWithSkipped", {
                moved: outcome.succeededIds.length,
                project: outcome.targetProjectTitle,
                skipped: outcome.skippedIds.length,
              })
            : t("library.collection.movedCount", {
                moved: outcome.succeededIds.length,
                project: outcome.targetProjectTitle,
              }),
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
        t("library.collection.purgePartial", {
          purged: outcome.purgedCount,
          failed: outcome.failed.length,
          titles: outcome.failed
            .map((f) => f.title)
            .join(t("library.common.listSep")),
        }),
      );
      return;
    }
    const freed = formatContentBytes(outcome.freedBytes);
    setFeedbackBanner({
      message:
        outcome.purgedCount === 1
          ? t("library.collection.purgedOne", {
              freed: freed
                ? t("library.collection.freedSpace", { size: freed })
                : "",
              tombstone:
                outcome.tombstoneCount > 0
                  ? t("library.collection.tombstoneHint")
                  : "",
            })
          : t("library.collection.purgedMany", {
              count: outcome.purgedCount,
              freed: freed
                ? t("library.collection.freedSpace", { size: freed })
                : "",
            }),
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
    scope === "all"
      ? t("library.common.allProjects")
      : (ownerTitles.get(scope) ?? t("library.common.allProjects"));
  const isScopeFiltered = scope !== "all";
  const currentSortLabel =
    (activeSortMap as Record<string, string>)[effectiveSort] ??
    t("library.sort.updated");
  const isSortCustomized =
    effectiveSort !== (isArchivedMode ? "archived" : "updated");

  const creation = (
    <div
      className="content-actions library-header-actions"
      role="group"
      aria-label={t("library.collection.createContentAria")}
    >
      {localDocsAvailable && (
        <>
          <Button
            variant="ghost"
            size="icon-sm"
            className="library-header-icon-btn hover:bg-hover hover:text-ink"
            aria-label={t("localDocs.actions.openLocalFile")}
            title={t("localDocs.actions.openLocalFile")}
            onClick={() => {
              const api = window.morphzDesktop?.localDocuments;
              if (!api) return;
              void api
                .choose(project.id, "file")
                .then((opened) => {
                  if (opened && resourceActions?.openLocalDocument) {
                    void resourceActions.openLocalDocument({
                      localDocId: opened.document.localDocId,
                    });
                  }
                })
                .catch((err) => {
                  resourceActions?.notify(
                    err instanceof Error
                      ? err.message
                      : t("localDocs.errors.cannotOpenPath"),
                  );
                });
            }}
          >
            <FileText className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="library-header-icon-btn hover:bg-hover hover:text-ink"
            aria-label={t("localDocs.actions.openLocalDirectory")}
            title={t("localDocs.actions.openLocalDirectory")}
            onClick={() => {
              const api = window.morphzDesktop?.localDocuments;
              if (!api) return;
              void api
                .choose(project.id, "directory")
                .then((opened) => {
                  if (opened && resourceActions?.openLocalDocument) {
                    void resourceActions.openLocalDocument({
                      localDocId: opened.document.localDocId,
                    });
                  }
                })
                .catch((err) => {
                  resourceActions?.notify(
                    err instanceof Error
                      ? err.message
                      : t("localDocs.errors.cannotOpenPath"),
                  );
                });
            }}
          >
            <FolderOpen className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn hover:bg-hover hover:text-ink"
        aria-label={t("library.collection.importFiles")}
        title={t("library.collection.importFilesTitle", {
          project: targetImportProjectTitle,
        })}
        disabled={!client.online || !!importingState}
        onClick={() => importInputRef.current?.click()}
      >
        <Upload className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn library-header-ai-btn hover:bg-hover hover:text-brand"
        aria-label={t("library.collection.draftWithMorphz")}
        title={t("library.collection.draftWithMorphzTitle", {
          project: project.title,
        })}
        onClick={() => onCreate("document")}
      >
        <Sparkles className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn library-header-draft-btn text-brand hover:bg-hover hover:text-brand"
        aria-label={t("library.collection.writeDirectly")}
        title={t(
          hasCurrentStagedDraft
            ? "library.collection.resumeDraftTitle"
            : "library.collection.newDocTitle",
          { project: targetImportProjectTitle },
        )}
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
      aria-label={
        catalog
          ? t("library.common.allContent")
          : t("library.collection.projectLibraryAria", {
              project: project.title,
            })
      }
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
        aria-label={t("library.collection.selectImportFilesAria")}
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
              {t("library.collection.dropToImport", {
                project: targetImportProjectTitle,
              })}
            </p>
            <p className="library-drop-hint">
              {t("library.collection.dropFormats")}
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
              aria-label={t("library.collection.contentTypeAria")}
            >
              {libraryKinds.map((kind) => (
                <Button
                  unstyled
                  key={kind}
                  aria-pressed={kind === filter}
                  onClick={() => setFilter(kind)}
                >
                  {kind === "all"
                    ? t("library.common.all")
                    : kind === "script"
                      ? t("library.common.script")
                      : kindLabel[kind]}
                </Button>
              ))}
            </div>
            <div
              className="library-view-toggles"
              role="group"
              aria-label={t("library.collection.viewToggleAria")}
            >
              <Button
                unstyled
                className={`library-view-toggle is-star${isStarredMode ? " is-active" : ""}`}
                aria-pressed={isStarredMode}
                aria-label={t("library.common.star")}
                title={
                  isStarredMode
                    ? t("library.collection.starToggleActiveTitle")
                    : t("library.collection.starToggleTitle")
                }
                onClick={() =>
                  switchViewMode(isStarredMode ? "all" : "starred")
                }
              >
                <Star
                  className="w-3 h-3"
                  fill={isStarredMode ? "currentColor" : "none"}
                  aria-hidden="true"
                />
                <span>{t("library.common.star")}</span>
              </Button>
              <Button
                unstyled
                className={`library-view-toggle${isArchivedMode ? " is-active" : ""}`}
                aria-pressed={isArchivedMode}
                aria-label={t("library.common.archived")}
                title={
                  isArchivedMode
                    ? t("library.collection.starToggleActiveTitle")
                    : t("library.collection.archiveToggleTitle")
                }
                onClick={() =>
                  switchViewMode(isArchivedMode ? "all" : "archived")
                }
              >
                <span>{t("library.common.archived")}</span>
              </Button>
            </div>
            {localDocsAvailable && (
              <div
                className="library-view-toggles"
                role="group"
                aria-label={t("localDocs.library.sourceAria")}
              >
                {(
                  [
                    ["all", t("localDocs.library.sourceAll")],
                    ["managed", t("localDocs.library.sourceManaged")],
                    ["local", t("localDocs.library.sourceLocal")],
                  ] as const
                ).map(([value, label]) => (
                  <Button
                    key={value}
                    unstyled
                    className={`library-view-toggle${sourceFilter === value ? " is-active" : ""}`}
                    aria-pressed={sourceFilter === value}
                    onClick={() => setSourceFilter(value)}
                  >
                    <span>{label}</span>
                  </Button>
                ))}
              </div>
            )}
          </div>

          <div className="library-controls">
            {catalog && (
              <span
                className={`library-select-pill${isScopeFiltered ? " is-active" : ""}`}
                title={t("library.collection.scopeTitle", {
                  scope: currentScopeLabel,
                })}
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
                  aria-label={t("library.collection.scopeAria")}
                  value={scope}
                  onChange={(e) => onScopeChange?.(e.target.value)}
                >
                  <option value="all">{t("library.common.allProjects")}</option>
                  {scopedProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {ownerTitles.get(p.id) ?? localizedOwnershipTitle(p)}
                    </option>
                  ))}
                </Select>
              </span>
            )}
            <div className="library-tag-filter-wrap" ref={tagFilterRef}>
              <Button
                variant="ghost"
                size="xs"
                type="button"
                className={`library-tag-trigger${selectedTags.length > 0 ? " is-active" : ""}`}
                aria-expanded={tagFilterOpen}
                aria-label={
                  selectedTags.length > 0
                    ? t("library.tags.activeCountAria", {
                        count: selectedTags.length,
                      })
                    : t("library.tags.filterAria")
                }
                title={t("library.tags.filterTitle")}
                onClick={() => {
                  setTagFilterOpen((prev) => {
                    if (prev) setTagSearch("");
                    return !prev;
                  });
                }}
              >
                <Tag className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{t("library.tags.filterButton")}</span>
                {selectedTags.length > 0 && (
                  <span className="library-tag-trigger-count">
                    {selectedTags.length}
                  </span>
                )}
              </Button>
              {tagFilterOpen && (
                <PopoverSurface
                  className="library-tag-popover"
                  role="region"
                  aria-label={t("library.tags.filterTitle")}
                >
                  <Input
                    value={tagSearch}
                    aria-label={t("library.tags.filterSearchAria")}
                    placeholder={t("library.tags.filterSearchPlaceholder")}
                    onChange={(e) => setTagSearch(e.target.value)}
                  />
                  <div className="library-tag-popover-list">
                    {tagCatalogBusy ? (
                      <p className="library-tag-popover-hint">
                        {t("library.tags.loading")}
                      </p>
                    ) : tagCatalogError ? (
                      <p className="library-tag-popover-hint">
                        {tagCatalogError}
                      </p>
                    ) : (
                      (() => {
                        const needle = normalizeTagKey(tagSearch);
                        const filtered = needle
                          ? tagCatalog.filter(
                              (item) =>
                                item.tagKey.includes(needle) ||
                                normalizeTagKey(item.label).includes(needle),
                            )
                          : tagCatalog;
                        if (!filtered.length) {
                          return (
                            <p className="library-tag-popover-hint">
                              {tagCatalog.length
                                ? t("library.tags.noMatch")
                                : t("library.tags.empty")}
                            </p>
                          );
                        }
                        const selectedKeys = new Set(
                          selectedTags.map(normalizeTagKey),
                        );
                        return filtered.map((item) => {
                          const active = selectedKeys.has(item.tagKey);
                          const disabled = !active && selectedTags.length >= 5;
                          return (
                            <Button
                              key={item.tagKey}
                              variant="ghost"
                              size="xs"
                              type="button"
                              className={`library-tag-option${active ? " is-selected" : ""}`}
                              aria-pressed={active}
                              disabled={disabled}
                              onClick={() => toggleTagFilter(item.label)}
                            >
                              {active ? (
                                <Check
                                  className="w-3.5 h-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Tag
                                  className="w-3.5 h-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="truncate">{item.label}</span>
                              <span className="library-tag-option-count">
                                {item.count}
                              </span>
                            </Button>
                          );
                        });
                      })()
                    )}
                  </div>
                  {selectedTags.length >= 5 && (
                    <p className="library-tag-popover-hint">
                      {t("library.tags.maxFiltersHint")}
                    </p>
                  )}
                  <div className="library-tag-popover-footer">
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      disabled={!selectedTags.length}
                      onClick={() => setSelectedTags([])}
                    >
                      {t("library.tags.clearFilter")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      onClick={() => {
                        setTagFilterOpen(false);
                        setTagSearch("");
                      }}
                    >
                      {t("library.common.close")}
                    </Button>
                  </div>
                </PopoverSurface>
              )}
            </div>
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
                label={t("library.collection.searchContentLabel")}
                placeholder={t("library.common.searchPlaceholder")}
                title={t("library.collection.searchContentTitle")}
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
                    title={t("library.collection.includeArchivedTitle")}
                    onClick={() => setSearchArchived((v) => !v)}
                  >
                    {t("library.dialogs.includeArchived")}
                  </Button>
                )}
            </div>
            <span
              className={`library-select-pill${isSortCustomized ? " is-active" : ""}`}
              title={t("library.collection.sortTitle", {
                sort: currentSortLabel,
              })}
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
                aria-label={t("library.collection.sortAria")}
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
            <div
              className="layout-switch"
              role="group"
              aria-label={t("library.common.contentLayout")}
            >
              <Button
                unstyled
                aria-label={t("library.common.listView")}
                title={t("library.common.listView")}
                aria-pressed={layout === "list"}
                onClick={() => setLayout("list")}
              >
                <List />
              </Button>
              <Button
                unstyled
                aria-label={t("library.common.cardView")}
                title={t("library.common.cardView")}
                aria-pressed={layout === "grid"}
                onClick={() => setLayout("grid")}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="library-layout-graph-btn"
                aria-label={t("library.common.graphView")}
                title={t("library.common.graphView")}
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
        aria-label={t("library.collection.listAria")}
      >
        {localDocsAvailable && sourceFilter !== "managed" && (
          <LocalLibrarySection
            projectId={catalog && scope === "all" ? undefined : project.id}
            query={query}
            tag={selectedTags[0]}
            starred={isStarredMode}
            archived={isArchivedMode}
            layout={layout}
            getGeneration={() => client.boot?.csrfToken}
            localDocumentsRevision={
              client.domainChangeRevisions?.localDocuments ?? 0
            }
            sourceFilter={sourceFilter}
            onOpen={(localDocId) => {
              void resourceActions?.openLocalDocument?.({ localDocId });
            }}
            onNotice={(msg) => resourceActions?.notify(msg)}
            onPromoted={(artifactId) => onOpen(artifactId)}
            onChooseLocal={(kind) => {
              const api = window.morphzDesktop?.localDocuments;
              if (!api) return;
              void api
                .choose(project.id, kind)
                .then((opened) => {
                  if (opened && resourceActions?.openLocalDocument) {
                    void resourceActions.openLocalDocument({
                      localDocId: opened.document.localDocId,
                    });
                  }
                })
                .catch((err) => {
                  resourceActions?.notify(
                    err instanceof Error
                      ? err.message
                      : t("localDocs.errors.cannotOpenPath"),
                  );
                });
            }}
          />
        )}
        {sourceFilter !== "local" && (
          <>
        <div className="library-caption">
          <div className="library-caption-meta">
            {isArchivedMode && visibleCatalogRows.length > 0 && (
              <label className="library-select-all">
                <Checkbox
                  aria-label={t("library.collection.selectAllArchivedAria")}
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
                <span>{t("library.collection.selectAll")}</span>
              </label>
            )}
            {!isArchivedMode && bulkSelectMode && selectableActiveRows.length > 0 && (
              <label className="library-select-all">
                <Checkbox
                  aria-label={t("library.collection.selectAllLoadedAria")}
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
                <span>{t("library.collection.selectAllLoaded")}</span>
              </label>
            )}
            <span>
              {directory.busy && directory.count === null
                ? visible.length > 0
                  ? t("library.collection.updating")
                  : "\u00a0"
                : t("library.collection.itemCount", {
                    count: directory.count ?? visible.length,
                  })}
            </span>
            {isStarredMode && (
              <Badge variant="outline" className="text-[11px] py-0 px-1.5">
                {t("library.collection.starredOnlyHint")}
              </Badge>
            )}
            {selectedTags.length > 0 && (
              <div className="library-active-tags">
                {selectedTags.map((label) => (
                  <Badge
                    key={normalizeTagKey(label)}
                    variant="default"
                    className="library-active-tag-chip"
                  >
                    <Tag className="w-3 h-3 shrink-0" aria-hidden="true" />
                    <span>{label}</span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      type="button"
                      className="w-4 h-4 min-w-0 min-h-0 p-0"
                      aria-label={t("library.tags.removeFilterAria", {
                        tag: label,
                      })}
                      onClick={() => toggleTagFilter(label)}
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </Button>
                  </Badge>
                ))}
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={() => setSelectedTags([])}
                >
                  {t("library.tags.clearFilter")}
                </Button>
              </div>
            )}
            {isArchivedMode && (
              <span className="library-archive-hint">
                {t("library.collection.archivedHint")}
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
                {bulkSelectMode
                  ? t("library.collection.exitBulk")
                  : t("library.collection.bulkManage")}
              </Button>
            </div>
          )}
        </div>

        {isArchivedMode && selectedIds.size > 0 && (
          <div
            className="library-batch-bar"
            role="region"
            aria-label={t("library.collection.batchCleanupAria")}
          >
            <span className="library-batch-summary">
              {t("library.collection.selectedCount", {
                count: selectedRows.length,
              })}
              {formatContentBytes(selectedTotalBytes)
                ? t("library.collection.selectedSize", {
                    size: formatContentBytes(selectedTotalBytes),
                  })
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
                <span>{t("library.collection.batchRestore")}</span>
              </Button>
              <Button
                variant="destructive-ghost"
                size="xs"
                disabled={busy || !client.online}
                onClick={() => setPurgeTargets(selectedRows)}
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                <span>{t("library.collection.batchPurge")}</span>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => setSelectedIds(new Set())}
              >
                {t("library.collection.deselect")}
              </Button>
            </div>
          </div>
        )}

        {!isArchivedMode && bulkSelectMode && (
          <div
            className="library-batch-bar"
            role="region"
            aria-label={t("library.collection.batchOrganizeAria")}
          >
            <span className="library-batch-summary">
              {selectedBatchMoveItems.length > 0
                ? t("library.collection.selectedCount", {
                    count: selectedBatchMoveItems.length,
                  })
                : t("library.collection.batchMovePrompt")}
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
                <span>{t("library.collection.batchSetProject")}</span>
              </Button>
              {selectedIds.size > 0 && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => setSelectedIds(new Set())}
                >
                  {t("library.collection.deselect")}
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
                {t("library.collection.exitBulk")}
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
              {t("library.collection.importingProgress", {
                current: importingState.current,
                total: importingState.total,
              })}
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
              {t("library.common.retry")}
            </Button>
          </p>
        )}
        {directory.searchError && (
          <p className="content-search-note" role="alert">
            {directory.searchError}{" "}
            <Button variant="secondary" size="xs" onClick={directory.retry}>
              {t("library.common.retry")}
            </Button>
          </p>
        )}

        {viewMode === "all" &&
          (filter === "all" || filter === "document") &&
          visibleStagedDrafts.length > 0 && (
            <section
              className="library-staged-drafts"
              role="region"
              aria-label={t("library.common.stagedDraft")}
            >
              <div className="library-staged-drafts-head">
                <span className="library-staged-drafts-label">
                  {t("library.collection.stagedDraftsCount", {
                    count: visibleStagedDrafts.length,
                  })}
                </span>
                <span className="library-staged-drafts-hint">
                  {t("library.collection.stagedDraftsHint")}
                </span>
              </div>
              <div className="library-staged-drafts-list">
                {visibleStagedDrafts.map((item) => {
                  const draftTitle =
                    item.title.trim() ||
                    t("library.common.unnamedDocumentDraft");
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
                        aria-label={t("library.collection.resumeDraftAria", {
                          title: draftTitle,
                        })}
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
                            {t("library.collection.unpublishedDraft")}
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
                        aria-label={t("library.collection.discardDraftAria", {
                          title: draftTitle,
                        })}
                        title={t("library.collection.discardDraftTitle")}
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
                        aria-label={t("library.collection.selectItemAria", {
                          title: script.title,
                        })}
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
                    aria-label={t("library.collection.openItemAria", {
                      title: script.title,
                    })}
                    onClick={() => onOpen(script.id)}
                  >
                    <div className="artifact-card-heading">
                      <Clapperboard />
                      <h2>{script.title}</h2>
                      {renderHeadingStatusMarks(row)}
                    </div>
                    {row.previewExcerpt &&
                    row.previewExcerpt.trim() !== script.title.trim() ? (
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
                          ? t("library.collection.scriptWithOwner", {
                              owner: ownerTitles.get(script.projectId) ?? "",
                            })
                          : t("library.common.script")}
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
                  {renderContentTags(row?.tags)}
                  <div className="content-item-actions" key="content-actions">
                    {isArchivedMode ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={t("library.collection.restoreFor", {
                            title: script.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          {t("library.common.restore")}
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={t("library.collection.purgeFor", {
                            title: script.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          {t("library.common.purge")}
                        </Button>
                      </>
                    ) : (
                      <>
                        {renderStarQuickAction(row, script.title)}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("library.collection.archiveFor", {
                            title: script.title,
                          })}
                          title={t("library.common.archive")}
                          disabled={!client.online || busy}
                          onClick={() => void archiveItem(row)}
                        >
                          <Archive className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                        <ComposerOptions
                          label={t("library.common.contentActionsFor", {
                            title: script.title,
                          })}
                          menuLabel={t("library.common.contentActions")}
                          below
                          options={[
                            ...referenceOptions(row.id),
                            starMenuOption(row),
                            pinMenuOption(row),
                            tagMenuOption(row, script.title),
                            {
                              label: t("library.common.rename"),
                              icon: <PencilLine />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                            },
                            {
                              label: t("library.common.setProject"),
                              icon: <FolderOpen />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                            },
                            {
                              label: t("library.common.createTaskFromContent"),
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
                              label: t("library.common.archive"),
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
                        aria-label={t("library.collection.selectItemAria", {
                          title: a.title,
                        })}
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
                    aria-label={t("library.collection.openItemAria", {
                      title: a.title,
                    })}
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
                          ? `${ownerName ?? t("library.common.projectUnavailable")} · `
                          : ""}
                        {kind === "script"
                          ? t("library.common.script")
                          : knownKind
                            ? kindLabel[kind as keyof typeof kindLabel]
                            : t("library.common.content")}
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
                  {renderContentTags(row.tags)}
                  {row.sourceTaskId && (
                    <div className="content-related">
                      <Button
                        unstyled
                        onClick={() => onOpen(row.sourceTaskId!)}
                        title={t("library.collection.viewSourceTaskTitle")}
                      >
                        <span>{t("library.collection.fromTask")}</span>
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
                          aria-label={t("library.collection.restoreFor", {
                            title: a.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          {t("library.common.restore")}
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={t("library.collection.purgeFor", {
                            title: a.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          {t("library.common.purge")}
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          key="compose"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("library.collection.askAgentFor", {
                            title: a.title,
                          })}
                          title={t("library.collection.quoteInChatTitle")}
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
                          aria-label={t("library.collection.archiveFor", {
                            title: a.title,
                          })}
                          title={t("library.common.archive")}
                          disabled={!client.online || busy}
                          onClick={() => void archiveItem(row)}
                        >
                          <Archive className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                        <ComposerOptions
                          key="menu"
                          label={t("library.common.contentActionsFor", {
                            title: a.title,
                          })}
                          menuLabel={t("library.common.contentActions")}
                          below
                          options={[
                            ...(onOpenWriting && kind === "document"
                              ? [
                                  {
                                    label: t("library.common.openInWriting"),
                                    icon: <PenLine />,
                                    onSelect: () => onOpenWriting(a.id),
                                  },
                                ]
                              : []),
                            ...referenceOptions(row.id),
                            starMenuOption(row),
                            pinMenuOption(row),
                            tagMenuOption(row, a.title),
                            {
                              label: t("library.common.rename"),
                              icon: <PencilLine />,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                              disabled: !client.online,
                            },
                            {
                              label: t("library.common.setProject"),
                              icon: <FolderOpen />,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                              disabled: !client.online,
                            },
                            {
                              label: t("library.common.createTaskFromContent"),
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
                              label: t("library.common.archive"),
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
                        aria-label={t("library.collection.selectItemAria", {
                          title: p.title,
                        })}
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
                    aria-label={t("library.collection.openItemAria", {
                      title: p.title,
                    })}
                    onClick={() => onOpen(p.id)}
                  >
                    <div className="artifact-card-heading">
                      <Clapperboard />
                      <h2>{p.title}</h2>
                      {renderHeadingStatusMarks(row)}
                    </div>
                    {row?.previewExcerpt &&
                    row.previewExcerpt.trim() !== p.title.trim() ? (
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
                          {t("library.collection.scriptProgress", {
                            episodes: p.items.filter(
                              (i) => i.kind === "episode",
                            ).length,
                            scenes: p.items.filter((i) => i.kind === "scene")
                              .length,
                          })}
                        </p>
                      )
                    )}
                    <div className="artifact-caption">
                      <span>
                        {showOwner
                          ? t("library.collection.scriptWithOwner", {
                              owner: ownerTitles.get(p.projectId) ?? "",
                            })
                          : t("library.common.script")}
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
                  {renderContentTags(row?.tags)}
                  <div className="content-item-actions" key="content-actions">
                    {isArchivedMode && row ? (
                      <>
                        <Button
                          variant="secondary"
                          size="xs"
                          aria-label={t("library.collection.restoreFor", {
                            title: p.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => void restoreItems([row])}
                        >
                          {t("library.common.restore")}
                        </Button>
                        <Button
                          variant="destructive-ghost"
                          size="xs"
                          aria-label={t("library.collection.purgeFor", {
                            title: p.title,
                          })}
                          disabled={!client.online || busy}
                          onClick={() => setPurgeTargets([row])}
                        >
                          {t("library.common.purge")}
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
                            aria-label={t("library.collection.archiveFor", {
                              title: p.title,
                            })}
                            title={t("library.common.archive")}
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
                          label={t("library.common.contentActionsFor", {
                            title: p.title,
                          })}
                          menuLabel={t("library.common.contentActions")}
                          below
                          options={[
                            ...referenceOptions(contentId),
                            ...(row
                              ? [
                                  starMenuOption(row),
                                  pinMenuOption(row),
                                  tagMenuOption(row, p.title),
                                ]
                              : []),
                            {
                              label: t("library.common.rename"),
                              icon: <PencilLine />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "rename" }),
                            },
                            {
                              label: t("library.common.setProject"),
                              icon: <FolderOpen />,
                              disabled: !client.online,
                              onSelect: () =>
                                setEditing({ entry, mode: "move" }),
                            },
                            {
                              label: t("library.common.createTaskFromContent"),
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
                                    label: t("library.common.archive"),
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
                      aria-label={t("library.collection.selectItemAria", {
                        title: a.title,
                      })}
                      checked={selectedIds.has(a.id)}
                      onChange={(e) => toggleSelected(a.id, e.target.checked)}
                    />
                  </div>
                )}
                <Button
                  unstyled
                  className="artifact-card-open"
                  onClick={() => onOpen(a.id)}
                  aria-label={t("library.collection.openItemAria", {
                    title: a.title,
                  })}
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
                      {showOwner
                        ? `${ownerName ?? t("library.common.projectUnavailable")} · `
                        : ""}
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
                      title={t("library.collection.updatedAtTitle", {
                        time: new Date(a.updatedAt).toLocaleString(intlLocale()),
                      })}
                    >
                      {formatLibraryTime(timeValue)}
                    </time>
                  </div>
                </Button>
                {renderContentTags(row?.tags)}
                {(tasks.length > 0 || row?.sourceTaskId) && (
                  <div className="content-related">
                    <span>{t("library.collection.fromTask")}</span>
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
                          <span>
                            {t("library.collection.moreTasks", {
                              count: tasks.length,
                            })}
                          </span>
                        )}
                      </>
                    ) : (
                      row?.sourceTaskId && (
                        <Button
                          unstyled
                          onClick={() => onOpen(row.sourceTaskId!)}
                          title={t("library.collection.viewSourceTasksTitle")}
                        >
                          <span>{t("library.collection.viewTask")}</span>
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
                        aria-label={t("library.collection.restoreFor", {
                          title: a.title,
                        })}
                        disabled={!client.online || busy}
                        onClick={() => void restoreItems([row])}
                      >
                        {t("library.common.restore")}
                      </Button>
                      <Button
                        variant="destructive-ghost"
                        size="xs"
                        aria-label={t("library.collection.purgeFor", {
                          title: a.title,
                        })}
                        disabled={!client.online || busy}
                        onClick={() => setPurgeTargets([row])}
                      >
                        {t("library.common.purge")}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        key="compose"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("library.collection.askAgentFor", {
                          title: a.title,
                        })}
                        title={t("library.collection.quoteInChatTitle")}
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
                          aria-label={t("library.collection.archiveFor", {
                            title: a.title,
                          })}
                          title={t("library.common.archive")}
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
                        label={t("library.common.contentActionsFor", {
                          title: a.title,
                        })}
                        menuLabel={t("library.common.contentActions")}
                        below
                        options={[
                          ...(onOpenWriting && a.content.kind === "document" && !isUnderstanding
                            ? [
                                {
                                  label: t("library.common.openInWriting"),
                                  icon: <PenLine />,
                                  onSelect: () => onOpenWriting(a.id),
                                },
                              ]
                            : []),
                          ...referenceOptions(a.id),
                          ...(row
                            ? [
                                starMenuOption(row),
                                pinMenuOption(row),
                                tagMenuOption(row, a.title),
                              ]
                            : []),
                          {
                            label: t("library.common.rename"),
                            icon: <PencilLine />,
                            onSelect: () =>
                              setEditing({ entry, mode: "rename" }),
                            disabled: !client.online || isUnderstanding,
                          },
                          {
                            label: t("library.common.setProject"),
                            icon: <FolderOpen />,
                            onSelect: () =>
                              setEditing({ entry, mode: "move" }),
                            disabled: !client.online || isUnderstanding,
                          },
                          ...(!isUnderstanding
                            ? [
                                {
                                  label: t(
                                    "library.common.createTaskFromContent",
                                  ),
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
                                  label: t("library.common.archive"),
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
              <span className="sr-only">
                {t("library.collection.loadingLibrary")}
              </span>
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
                  ? query ||
                    filter !== "all" ||
                    selectedTags.length > 0 ||
                    (catalog && scope !== "all")
                    ? selectedTags.length > 0
                      ? t("library.tags.emptyFilteredTitle")
                      : t("library.collection.emptyArchivedFiltered")
                    : t("library.collection.emptyArchived")
                  : isStarredMode
                    ? t("library.collection.emptyStarred")
                    : selectedTags.length > 0
                      ? t("library.tags.emptyFilteredTitle")
                      : query || filter !== "all"
                        ? t("library.collection.emptyFiltered")
                        : t("library.collection.emptyAll")
              }
              description={
                isArchivedMode
                  ? t("library.collection.emptyArchivedDesc")
                  : viewMode === "all" &&
                      !query &&
                      filter === "all" &&
                      selectedTags.length === 0
                    ? t("library.collection.emptyAllDesc")
                    : undefined
              }
              action={
                query ||
                filter !== "all" ||
                selectedTags.length > 0 ||
                (catalog && scope !== "all") ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setFilter("all");
                      setQuery("");
                      setSelectedTags([]);
                      if (catalog && scope !== "all") onScopeChange?.("all");
                    }}
                  >
                    {selectedTags.length > 0 && !query && filter === "all"
                      ? t("library.tags.clearFilter")
                      : t("library.common.showAllLibrary")}
                  </Button>
                ) : isStarredMode || isArchivedMode ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => switchViewMode("all")}
                  >
                    {t("library.common.backToAllLibrary")}
                  </Button>
                ) : (
                  <div className="flex items-center justify-center gap-2">
                    <Button variant="primary" size="sm" onClick={onWrite}>
                      {t("library.collection.newDocument")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!client.online}
                      onClick={() => importInputRef.current?.click()}
                    >
                      {t("library.collection.importFiles")}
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
            {t("library.common.loadMore")}
          </Button>
        )}
          </>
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
                  label: t("library.collection.openNow"),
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

      {taggingTarget && (
        <ContentTagDialog
          open
          contentId={taggingTarget.id}
          title={taggingTarget.title}
          revision={taggingTarget.revision}
          initialTags={taggingTarget.tags}
          client={client}
          onClose={() => setTaggingTarget(null)}
          onSaved={() => {
            setFeedbackBanner({
              message: t("library.tags.updatedNotice", {
                title: taggingTarget.title,
              }),
            });
          }}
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
              {t("library.common.confirmArchiveReferencedTitle")}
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
              {t("library.common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void archiveItem(protectedArchive.row, true)}
            >
              {busy
                ? t("library.common.archiving")
                : t("library.common.archiveAnyway")}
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
  useLocale();
  const { element, overview, error } =
    useVisibleScriptOverview<HTMLSpanElement>(client, entry);
  return (
    <span ref={element}>
      {overview
        ? t("library.collection.scriptProgress", {
            episodes: overview.progress.episodes,
            scenes: overview.progress.scenes,
          })
        : error
          ? t("library.collection.progressUnavailable")
          : t("library.collection.loadingProgress")}
    </span>
  );
}
