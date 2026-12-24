import { publicationLabels } from "./content-catalog.js";
import type { InProcessAppHostContext } from "../../../packages/cognitive-app-sdk/src/in-process.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import {
  lazy,
  memo,
  startTransition,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { copyText } from "./clipboard-text.js";
import {
  hasPrimaryShortcutModifier,
  isApplePlatform,
} from "./keyboard-shortcuts.js";
import { WORKSPACE_TOAST_DURATION_MS } from "./WorkspaceNotice.js";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  BookOpen,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Copy,
  Highlighter,
  List,
  MessageCircle,
  MessageSquarePlus,
  Pencil,
  Search,
  Settings2,
  Sparkles,
  StickyNote,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  readable,
  readerFileAccept,
  readingPreferencesSchema,
  readingReference,
  readingPosition,
  type ReadingLocation,
  type ReadingPreferences,
  type ReadingReference,
  type ReadingSection,
  type ReaderTarget,
  type ReadingMark,
} from "../../../packages/core/src/reader.js";
import { spaceKind, type Artifact } from "../../../packages/core/src/model.js";
import { scopedStorage, type WorkspaceClient } from "./client.js";
import { RequestError } from "./application-transport.js";
import { projectDisplayLabel } from "./project-display-label.js";
import { useContentDirectory } from "./useContentDirectory.js";
import {
  readerOffsets,
  readerRange,
  readerSelection,
  readerViewport,
  readerSourceSpanAtPoint,
  readerMarksAtSourceSpan,
} from "./reader-dom.js";
import type { ReadingContextChange, ReadingFocus } from "./ReadingContext.js";
import {
  Button,
  Input,
  PopoverSurface,
  Select,
  Slider,
} from "./components/ui/index.js";
import {
  observeTextPopover,
  positionTextPopover,
} from "../../../packages/core/src/text-popover-layout.js";
import {
  readingBaseSection,
  readingPage,
} from "../../../packages/core/src/reader-ocr.js";
import { ReaderOcrControls } from "./ReaderOcrControls.js";
import { useTextQuotes } from "./TextQuotes.js";
import { useReaderPagination } from "./reader-pagination.js";
import { captureTextQuote, quoteSource } from "./text-quote-dom.js";
import {
  readerBookCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import { t, useLocale } from "./i18n/index.js";

function getHighlightColors() {
  return [
    ["yellow", t("reader.color.yellow")],
    ["green", t("reader.color.green")],
    ["blue", t("reader.color.blue")],
    ["pink", t("reader.color.pink")],
  ] as const;
}
const ReaderPdf = lazy(() => import("./ReaderPdf.js"));

// Workspace updates must not replace the book's DOM and destroy a live
// selection, anchor or accessibility node while the user is reading.
const ReadingHtml = memo(function ReadingHtml({ html }: { html: string }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
});

export type ReadingCompose = (
  artifactId: string,
  revision: number,
  reference: ReadingReference,
  question: string,
) => { ok: boolean; error?: string };
type ReaderProps = {
  client: WorkspaceClient;
  projectId: string;
  artifactId?: string;
  revision?: number | null;
  target?: ReaderTarget | null;
  active: boolean;
  globalLibrary?: boolean;
  onOpen: (id: string) => void;
  onLibrary?: () => void;
  onJump: (target: ReaderTarget) => void;
  onTargetConsumed: (requestId: string) => void;
  onCompose: ReadingCompose;
  onContext?: ReadingContextChange;
  onNotice: (message: string) => void;
  onNativeDialog?: (open: boolean) => void;
  toolbarTarget?: HTMLElement | null;
  hideTitleInToolbar?: boolean;
  sdkContext?: InProcessAppHostContext;
};

export function Reader(props: ReaderProps) {
  useLocale();
  const {
    client,
    projectId,
    artifactId,
    globalLibrary,
    onOpen,
    onNativeDialog,
    onNotice,
  } = props;
  const [query, setQuery] = useState(""),
    [projectFilter, setProjectFilter] = useState("all"),
    [importing, setImporting] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const state = client.boot!.workspace,
    artifact = state.artifacts.find((a) => a.id === artifactId);
  const filterProjects = state.projects.filter(
    (p) => spaceKind(p) === "project" && !p.deletedAt && !p.archivedAt,
  );
  const activeProjectFilter =
    projectFilter !== "all" && filterProjects.some((p) => p.id === projectFilter)
      ? projectFilter
      : "all";
  const directoryProjectId = !globalLibrary
    ? projectId
    : activeProjectFilter !== "all"
      ? activeProjectFilter
      : undefined;
  const versionAvailable = artifact?.versions.some(
    (version) => version.revision === (props.revision ?? artifact.revision),
  );
  const [openError, setOpenError] = useState("");
  const [openRetry, setOpenRetry] = useState(0);
  useEffect(() => {
    if (!props.active || !artifactId || versionAvailable) return;
    let current = true;
    setOpenError("");
    void client
      .resolveArtifact(artifactId, props.revision ?? undefined)
      .then((opened) => {
        if (
          !opened ||
          !opened.versions.some(
            (version) =>
              version.revision === (props.revision ?? opened.revision),
          )
        )
          throw new Error(t("reader.error.versionUnavailable"));
      })
      .catch((error) => {
        if (current) setOpenError(error.message);
      });
    return () => {
      current = false;
    };
  }, [artifactId, props.revision, props.active, versionAvailable, openRetry]);
  const directory = useContentDirectory(
    client,
    {
      ...(directoryProjectId ? { projectId: directoryProjectId } : {}),
      appIds: ["morphz.reader"],
      kinds: ["publication"],
      ...(query.trim() ? { query: query.trim() } : {}),
      sort: "updated",
    },
    props.active && !(artifact && readable(artifact.content)),
  );
  const loadedBooks = new Map(
    state.artifacts
      .filter((a) => readable(a.content))
      .map((book) => [book.id, book]),
  );
  const books = directory.items.map(
    (entry) => loadedBooks.get(entry.id) ?? entry,
  );
  useEffect(() => {
    const input = file.current;
    const cancel = () => onNativeDialog?.(false);
    input?.addEventListener("cancel", cancel);
    return () => input?.removeEventListener("cancel", cancel);
  }, [artifactId]);
  if (artifactId && !versionAvailable)
    return openError ? (
      <div className="reader-loading reader-loading-error" role="alert">
        <p>{openError}</p>
        <div className="reader-loading-actions">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setOpenRetry((n) => n + 1)}
          >
            {t("reader.library.retry")}
          </Button>
          {props.onLibrary && (
            <Button variant="ghost" size="sm" onClick={props.onLibrary}>
              {t("reader.library.backToLibrary")}
            </Button>
          )}
        </div>
      </div>
    ) : (
      <p className="reader-loading" role="status">
        {t("reader.library.opening")}
      </p>
    );
  if (artifact && readable(artifact.content))
    return (
      <ReadingBook
        key={`${artifact.id}:${props.revision ?? artifact.revision}`}
        {...props}
        artifact={artifact}
      />
    );
  const mergedTarget = props.active ? (props.toolbarTarget ?? null) : null;
  const libraryHeader = (
    <header
      className={
        mergedTarget
          ? "reader-library-header reader-library-header-merged"
          : "reader-library-header"
      }
    >
      {!mergedTarget && (
        <h2>
          <BookOpen />
          {t("reader.library.heading")}
        </h2>
      )}
      <CollectionSearch
        type="search"
        size="compact"
        className="reader-library-search"
        label={t("reader.library.searchLabel")}
        placeholder={t("reader.library.searchPlaceholder")}
        value={query}
        clearLabel={t("reader.library.clearSearch")}
        onChange={setQuery}
        maxLength={200}
      />
      {globalLibrary && filterProjects.length > 0 && (
        <Select
          className="reader-project-select"
          aria-label={t("reader.library.filterByProjectAria")}
          value={activeProjectFilter}
          onChange={(event) => setProjectFilter(event.target.value)}
        >
          <option value="all">{t("reader.library.allProjects")}</option>
          {filterProjects.map((p) => (
            <option key={p.id} value={p.id}>
              {projectDisplayLabel(p) ?? p.title}
            </option>
          ))}
        </Select>
      )}
      <span className="reader-library-count" role="status">
        {directory.busy && !books.length
          ? t("reader.library.loading")
          : t("reader.library.count", {
              count: directory.count ?? books.length,
            })}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        className="library-header-icon-btn reader-import-btn hover:bg-hover hover:text-ink"
        aria-label={
          importing
            ? t("reader.library.importingAria")
            : t("reader.library.importAria")
        }
        title={
          importing
            ? t("reader.library.importingTitle")
            : t("reader.library.importAria")
        }
        disabled={importing}
        onClick={() => {
          onNativeDialog?.(true);
          file.current?.click();
        }}
      >
        <Upload className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
      </Button>
    </header>
  );
  return (
    <section className="reader-library" aria-label={t("reader.library.sectionAria")}>
      {mergedTarget ? createPortal(libraryHeader, mergedTarget) : libraryHeader}
      {directory.error && (
        <p className="reader-empty" role="alert">
          {directory.error}{" "}
          <Button variant="secondary" size="sm" onClick={directory.retry}>
            {t("reader.library.retry")}
          </Button>
        </p>
      )}
      {!books.length &&
        !directory.busy &&
        !directory.error &&
        !query.trim() &&
        activeProjectFilter === "all" && (
          <div className="reader-empty">
            <BookOpen />
            <h3>{t("reader.library.emptyTitle")}</h3>
            <p>EPUB · PDF · Markdown · Word · TXT · HTML · RTF</p>
            <Button
              variant="primary"
              size="sm"
              disabled={importing}
              onClick={() => {
                onNativeDialog?.(true);
                file.current?.click();
              }}
            >
              <Upload size={14} aria-hidden="true" />
              {importing
                ? t("reader.library.importing")
                : t("reader.library.importFirst")}
            </Button>
          </div>
        )}
      {!books.length &&
        !directory.busy &&
        !directory.error &&
        (Boolean(query.trim()) || activeProjectFilter !== "all") && (
          <div className="reader-empty">
            <p>
              {activeProjectFilter !== "all" && !query.trim()
                ? t("reader.library.emptyInProject")
                : t("reader.library.noMatches")}
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setQuery("");
                setProjectFilter("all");
              }}
            >
              {activeProjectFilter !== "all" && !query.trim()
                ? t("reader.library.showAllProjects")
                : t("reader.library.resetSearch")}
            </Button>
          </div>
        )}
      <ul className="reader-books">
        {books.map((a) => {
          const label =
            "content" in a && a.content.kind === "publication"
              ? publicationLabels[a.content.format]
              : ("content" in a ? a.content.kind : a.kind) === "pdf"
                ? "PDF"
                : "content" in a
                  ? "Markdown"
                  : a.kind === "publication"
                    ? t("reader.library.kindPublication")
                    : "Markdown";
          return (
            <li key={a.id}>
              <Button
                unstyled
                onClick={() => onOpen(a.id)}
                aria-label={t("reader.library.openBookAria", { title: a.title })}
                title={a.title}
                data-format={label}
              >
                <span className="reader-book-spine">
                  <BookOpen />
                </span>
                <span className="reader-book-info">
                  <strong>{a.title}</strong>
                  <small>
                    {"content" in a &&
                    a.content.kind === "publication" &&
                    a.content.author
                      ? `${a.content.author} · `
                      : ""}
                    {label}
                  </small>
                  {globalLibrary && (
                    <small>
                      {projectDisplayLabel(
                        state.projects.find((p) => p.id === a.projectId),
                      ) ?? t("reader.library.noProject")}
                    </small>
                  )}
                </span>
                <ArrowUpRight />
              </Button>
            </li>
          );
        })}
      </ul>
      {directory.nextCursor && (
        <Button
          variant="outline"
          size="sm"
          className="outline-button content-load-more"
          disabled={directory.busy}
          onClick={() => void directory.loadMore()}
        >
          {t("reader.library.loadMore")}
        </Button>
      )}
      <details className="reader-privacy">
        <summary>{t("reader.library.privacySummary")}</summary>
        <p>{t("reader.library.privacyStorage")}</p>
        <p>{t("reader.library.privacyModel")}</p>
      </details>
      <input
        ref={file}
        className="hidden-file"
        type="file"
        accept={readerFileAccept}
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          e.target.value = "";
          onNativeDialog?.(false);
          if (!chosen) return;
          setImporting(true);
          void client
            .importReading(chosen, directoryProjectId ?? projectId)
            .then((r) => onOpen(r.entityId))
            .catch((e) => onNotice(e.message))
            .finally(() => setImporting(false));
        }}
      />
    </section>
  );
}

const READER_PDF_ZOOM_LEVELS = [0.75, 1, 1.25, 1.5, 2] as const;

function bookmarkExcerpt(text: string, offset: number) {
  const forward = text
    .slice(offset, offset + 240)
    .replace(/\s+/gu, " ")
    .trim();
  const raw =
    forward.length >= 8
      ? forward
      : text
          .slice(Math.max(0, offset - 120), offset + 120)
          .replace(/\s+/gu, " ")
          .trim();
  if (!raw) return "";
  return raw.length > 90 ? raw.slice(0, 89) + "…" : raw;
}

function ReadingBook({
  client,
  artifact,
  revision,
  target,
  active,
  onLibrary,
  onJump,
  onTargetConsumed,
  onContext,
  onNotice,
  toolbarTarget = null,
  hideTitleInToolbar = false,
}: ReaderProps & { artifact: Artifact }) {
  useLocale();
  const textQuotes = useTextQuotes();
  const version = artifact.versions.find(
    (v) => v.revision === (revision ?? artifact.revision),
  )!;
  const isPdf =
    version.content.kind === "pdf" ||
    (version.content.kind === "publication" &&
      version.content.format === "pdf");
  const paginated =
    version.content.kind === "publication" && version.content.format === "epub";
  const pdfAssetId =
    version.content.kind === "pdf" || version.content.kind === "publication"
      ? version.content.assetId
      : "";
  const pdfUrl =
    version.content.kind === "publication" && version.content.format === "pdf"
      ? scopeCloudApiUrl(
          `/api/reader/original?artifactId=${encodeURIComponent(artifact.id)}&revision=${version.revision}`,
        )
      : undefined;
  const owner = client.boot!.principalId;
  const centerId = client.boot!.centerId;
  const readerScope = workspaceCacheScope(client);
  syncWorkspaceCacheScope(readerScope);
  const bookCacheKey = `${readerScope ?? "disconnected"}:${artifact.id}:${version.revision}`;
  const markQueue = useRef(Promise.resolve());
  const resolvedMarkRefs = useRef(
    new Map<string, { id: string; revision: number }>(),
  );
  const pendingMarkOps = useRef(
    new Map<string, { mark: ReadingMark; sectionKey: string }>(),
  );
  const deletingMarks = useRef(new Set<string>());
  const prefsSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingPrefsSave = useRef<{
    location: ReadingLocation;
    preferences: ReadingPreferences;
  } | null>(null);
  const [visibleMarks, setVisibleMarks] = useState<ReadingMark[]>([]);
  const [visibleMarksReady, setVisibleMarksReady] = useState(false);
  const pendingMarkPoint = useRef<{
    section: ReadingSection;
    x: number;
    y: number;
    scrollTop: number;
    scrollLeft: number;
    location: ReadingLocation;
  } | null>(null);
  const [marks, setMarks] = useState<ReadingMark[]>([]);
  const sidebarRows = useRef(marks);
  const sidebarContinuation = useRef<(() => void) | null>(null);
  const [marksLoading, setMarksLoading] = useState(false);
  const [marksError, setMarksError] = useState("");
  const [marksRefresh, setMarksRefresh] = useState(0);
  const markReadGeneration = useRef(0);
  const marksPanel = useRef<HTMLElement>(null);
  const [visibleRange, setVisibleRange] = useState<ReadingLocation | null>(
    null,
  );
  const [readerReady, setReaderReady] = useState(false);
  const [preferences, setPreferences] = useState(() =>
    readingPreferencesSchema.parse({}),
  );
  const [sections, setSections] = useState<
    Array<{ id: string; title: string; characters: number }>
  >(() =>
    readerScope ? readerBookCache.contents.get(bookCacheKey) ?? [] : [],
  );
  const [sectionId, setSectionId] = useState(() =>
    target?.artifactId === artifact.id ? target.location.sectionId : "",
  );
  const [section, setSection] = useState<ReadingSection | null>(null),
    [error, setError] = useState("");
  const [panel, setPanel] = useState<"contents" | "marks" | "settings" | null>(
    null,
  );
  const [contentsQuery, setContentsQuery] = useState("");
  const chapterTerm = contentsQuery.trim().toLocaleLowerCase();
  const chapters = panel === "contents" && chapterTerm
    ? sections.filter((s) => s.title.toLocaleLowerCase().includes(chapterTerm))
    : sections;
  useLayoutEffect(() => {
    if (panel !== "contents") {
      setContentsQuery("");
      return;
    }
    // Only move the directory. Scrolling an ancestor can move the reading page.
    const list = marksPanel.current?.querySelector("nav");
    if (!list || !active) return;
    const row = list.querySelector<HTMLElement>('[aria-current="location"]');
    list.scrollTop = row && !chapterTerm
      ? row.getBoundingClientRect().top - list.getBoundingClientRect().top +
        list.scrollTop - (list.clientHeight - row.offsetHeight) / 2
      : 0;
  }, [panel, active, sectionId, chapterTerm, sections]);
  useLayoutEffect(() => {
    // Pagination geometry belongs to the committed list, not a pending React
    // state update. A frame/ResizeObserver can otherwise see the empty panel
    // after page one resolves and consume page two before those rows exist.
    sidebarRows.current = marks;
    if (panel === "marks" && active) sidebarContinuation.current?.();
  }, [marks, panel, active]);
  const [selected, setSelected] = useState<
      | (ReadingLocation & {
          x: number;
          y: number;
          rect?: DOMRect;
          markIds?: string[];
          hitLocation?: ReadingLocation;
        })
      | null
    >(null),
    [note, setNote] = useState<
      | (ReadingLocation & {
          anchor?: { x: number; y: number; rect?: DOMRect };
        })
      | null
    >(null);
  const busy = false;
  const [selectionMenuOpen, setSelectionMenuOpen] = useState(false);
  const [editing, setEditing] = useState<
      | (ReadingMark & {
          anchor?: { x: number; y: number; rect?: DOMRect };
        })
      | null
    >(null),
    [removed, setRemoved] = useState<ReadingMark | null>(null);
  const currentSelection = useRef(selected);
  currentSelection.current = selected;
  useEffect(() => {
    const cancel = () => {
      pendingMarkPoint.current = null;
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", key);
    return () => {
      cancel();
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", key);
    };
  }, [section, active]);
  const [retry, setRetry] = useState(0);
  const consumedTarget = useRef<string | undefined>(undefined);
  const [ocrLine, setOcrLine] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [defaultColor, setDefaultColor] = useState<ReadingMark["color"]>(() => {
    const saved = scopedStorage().readLocal<string>(
      "reader-highlight-color",
      "yellow",
    );
    return saved === "green" || saved === "blue" || saved === "pink"
      ? saved
      : "yellow";
  });
  function setHighlightColor(color: ReadingMark["color"]) {
    setDefaultColor(color);
    try {
      scopedStorage().writeLocal("reader-highlight-color", color);
    } catch {
      /* Preference still updates in memory. */
    }
  }
  const [pdfZoom, setPdfZoom] = useState<number>(() => {
    const saved = scopedStorage().readLocal<number>(
      "reader-pdf-zoom:" + artifact.id,
      1,
    );
    return READER_PDF_ZOOM_LEVELS.includes(
      saved as (typeof READER_PDF_ZOOM_LEVELS)[number],
    )
      ? saved
      : 1;
  });
  function updatePdfZoom(next: number) {
    setPdfZoom(next);
    try {
      scopedStorage().writeLocal("reader-pdf-zoom:" + artifact.id, next);
    } catch {
      /* Zoom still applies for the open session. */
    }
  }
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!feedback) return;
    if (removed) return; // Keep the undo action available until dismissed.
    const timer = setTimeout(() => setFeedback(""), WORKSPACE_TOAST_DURATION_MS);
    return () => clearTimeout(timer);
  }, [feedback, removed]);
  const article = useRef<HTMLDivElement>(null),
    viewport = useRef<HTMLDivElement>(null);
  const restoredSection = useRef<ReadingSection | null>(null);
  const citationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  // A cached read may return the same section object. The completed attempt
  // must still trigger paint for a second target inside that same section.
  const [loadedAttempt, setLoadedAttempt] = useState<number | null>(null);
  const jump = useRef<ReadingLocation | null>(
    target?.artifactId === artifact.id ? target.location : null,
  );
  const anchorJump = useRef<string | null>(null);
  const latest = useRef({ section, preferences, active });
  latest.current = { section, preferences, active };
  const progress = useRef<ReadingLocation | null>(null),
    progressQueue = useRef(Promise.resolve());
  const pages = useReaderPagination({
    enabled: paginated,
    active,
    section,
    preferences,
    viewport,
    article,
    progress,
  });
  const arriveAtEnd = useRef(false);
  const positionRevision = useRef(0);
  const savedPosition = useRef<{
    location: ReadingLocation;
    preferences: ReadingPreferences;
  } | null>(null);
  const hydrated = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingPosition = useRef<ReadingLocation | null>(null);
  const sourceMarks = visibleMarks.filter(
    (m) =>
      section &&
      m.location.sourceId === section.sourceId &&
      m.location.sectionId === section.id,
  );
  const textSelection = selected && !selected.markIds ? selected : null;
  const focusedMarkRange =
    textSelection ??
    selected?.hitLocation ??
    pendingMarkPoint.current?.location;
  const signature = JSON.stringify(sourceMarks.map((m) => [m.id, m.revision]));
  const selectedMarks = selected
    ? sourceMarks.filter((m) =>
        selected.markIds
          ? selected.markIds.includes(m.id)
          : m.location.start === selected.start &&
            m.location.end === selected.end,
      )
    : [];
  const highlightId = useId().replace(/[^a-z\d]/gi, "");
  const markClass = `reader-mark-${highlightId}`;
  const contextKey = `reading-${highlightId}`;
  const lastViewport = useRef<ReadingLocation | null>(null);
  const lastViewportMeasurement = useRef<{
    sectionId: string;
    scrollTop: number;
    scrollLeft: number;
    scope: "context" | "visible";
    result: ReturnType<typeof readerViewport>;
  } | null>(null);
  const selectionScrollTop = useRef(0);
  const selectionScrollLeft = useRef(0);
  const captureContext = useRef<() => ReadingFocus | null>(() => null);
  captureContext.current = () => {
    if (
      !section ||
      section.id !== sectionId ||
      !article.current ||
      !viewport.current ||
      error
    )
      return null;
    const selection =
      selected?.sourceId === section.sourceId &&
      selected.sectionId === section.id
        ? selected
        : null;
    // Full message history temporarily hides, but does not navigate away from,
    // this book. Keep its last visible position, never measure hidden geometry
    // or fall back to a different chapter's saved progress.
    const visible = viewport.current.getClientRects().length > 0;
    const scrollTop = viewport.current.scrollTop;
    const scrollLeft = viewport.current.scrollLeft;
    const cachedMeasurement = lastViewportMeasurement.current;
    const measured = visible
      ? cachedMeasurement &&
        cachedMeasurement.scope === "context" &&
        cachedMeasurement.sectionId === section.id &&
        cachedMeasurement.scrollTop === scrollTop &&
        cachedMeasurement.scrollLeft === scrollLeft
        ? cachedMeasurement.result
        : (() => {
            const next = readerViewport(
              article.current,
              section.text,
              viewport.current,
            );
            lastViewportMeasurement.current = {
              sectionId: section.id,
              scrollTop,
              scrollLeft,
              scope: "context",
              result: next,
            };
            return next;
          })()
      : null;
    if (measured)
      lastViewport.current = {
        sourceId: section.sourceId,
        sectionId: section.id,
        ...measured,
      };
    const remembered = lastViewport.current;
    const position =
      selection ??
      (visible
        ? measured
        : remembered?.sourceId === section.sourceId &&
            remembered.sectionId === section.id
          ? remembered
          : null);
    if (!position) return null;
    const { start, end } = position;
    const location = {
      sourceId: section.sourceId,
      sectionId: section.id,
      start,
      end,
    };
    return selection
      ? {
          reference: readingReference(section, location),
          selected: true,
        }
      : {
          reference: readingPosition(section, location),
          selected: false,
        };
  };
  const publishContext = useRef(() => {});
  publishContext.current = () => {
    onContext?.(contextKey, {
      key: contextKey,
      artifactId: artifact.id,
      revision: version.revision,
      focus: captureContext.current(),
      capture: () => captureContext.current(),
    });
  };
  useLayoutEffect(() => {
    lastViewportMeasurement.current = null;
    if (!onContext) return;
    publishContext.current();
    return () => onContext?.(contextKey, null);
  }, [active, section, sectionId, selected, preferences, error, onContext]);
  useEffect(() => {
    if (!active) return;
    let frame = 0;
    const changed = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => publishContext.current());
    };
    const resized = () => {
      lastViewportMeasurement.current = null;
      changed();
    };
    const view = viewport.current,
      root = article.current;
    const size = new ResizeObserver(resized),
      content = new MutationObserver(resized);
    if (view) {
      size.observe(view);
      view.addEventListener("scroll", changed, { passive: true });
    }
    if (root) {
      size.observe(root);
      content.observe(root, { childList: true, subtree: true });
    }
    changed();
    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      content.disconnect();
      view?.removeEventListener("scroll", changed);
    };
  }, [active, section]);
  const index = sections.findIndex(
    (s) => s.id === readingBaseSection(sectionId),
  );
  useEffect(() => {
    if (!active) return;
    if (retry === 0 && readerScope && !hydrated.current) {
      const cachedState = readerBookCache.state.get(bookCacheKey);
      if (cachedState) {
        positionRevision.current = cachedState.position?.revision ?? 0;
        savedPosition.current = cachedState.position
          ? {
              location: cachedState.position.location,
              preferences: cachedState.position.preferences,
            }
          : null;
        if (cachedState.position) {
          setPreferences(cachedState.position.preferences);
          progress.current = cachedState.position.location;
          if (!target || target.artifactId !== artifact.id) {
            jump.current = cachedState.position.location;
            setSectionId(cachedState.position.location.sectionId);
          }
        }
        hydrated.current = true;
        setReaderReady(true);
      }
    }
    const abort = new AbortController();
    // Reconciliation and saves share one order. A late foreground/state read
    // must not replace a newer receipt or let the next save use an old revision.
    progressQueue.current = progressQueue.current
      .then(() =>
        client.readingState(artifact.id, version.revision, abort.signal),
      )
      .then((state) => {
        if (abort.signal.aborted) return;
        if (readerScope) {
          readerBookCache.state.set(bookCacheKey, { position: state.position });
        }
        positionRevision.current = state.position?.revision ?? 0;
        savedPosition.current = state.position
          ? {
              location: state.position.location,
              preferences: state.position.preferences,
            }
          : null;
        if (!hydrated.current && state.position) {
          setPreferences(state.position.preferences);
          progress.current = state.position.location;
          if (!target || target.artifactId !== artifact.id) {
            jump.current = state.position.location;
            setSectionId(state.position.location.sectionId);
          }
        }
        hydrated.current = true;
        setReaderReady(true);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [
    artifact.id,
    version.revision,
    active,
    retry,
    client.domainChangeRevisions?.reader ?? client.workspaceChangeRevision,
  ]);
  useEffect(() => {
    if (!active) return;
    if (retry === 0 && readerScope) {
      const cached = readerBookCache.contents.get(bookCacheKey);
      if (cached) {
        setSections(cached);
        setSectionId((old) =>
          cached.some((s) => s.id === readingBaseSection(old))
            ? old
            : (cached[0]?.id ?? ""),
        );
        return;
      }
    }
    const abort = new AbortController();
    void client
      .readingContents(artifact.id, version.revision, abort.signal)
      .then((rows) => {
        if (readerScope) readerBookCache.contents.set(bookCacheKey, rows);
        setSections(rows);
        setSectionId((old) =>
          rows.some((s) => s.id === readingBaseSection(old))
            ? old
            : (rows[0]?.id ?? ""),
        );
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [artifact.id, version.revision, active, retry]);
  useEffect(() => {
    if (!active || !readerReady || !sectionId) return;
    // Switching applications only hides this reader. Reuse the loaded page so
    // returning does not clear its DOM, selection or scroll position.
    if (latest.current.section?.id === sectionId && loadedAttempt === retry)
      return;
    const sectionKey = `${bookCacheKey}:${sectionId}`;
    if (retry === 0 && readerScope) {
      const cachedSection = readerBookCache.sections.get(sectionKey);
      if (cachedSection) {
        setError("");
        setSelected(null);
        setLoadedAttempt(retry);
        setSection(cachedSection);
        return;
      }
    }
    const abort = new AbortController();
    setError("");
    if (!isPdf || !latest.current.section || retry > 0) setSection(null);
    setSelected(null);
    void client
      .readReading(artifact.id, version.revision, sectionId, abort.signal)
      .then((value) => {
        if (abort.signal.aborted) return;
        if (readerScope) {
          readerBookCache.sections.set(`${bookCacheKey}:${value.id}`, value);
          if (value.id !== sectionId) readerBookCache.sections.set(sectionKey, value);
        }
        setLoadedAttempt(retry);
        setSection(value);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [
    artifact.id,
    version.revision,
    sectionId,
    active,
    retry,
    readerReady,
    loadedAttempt,
  ]);
  useLayoutEffect(() => {
    const root = article.current,
      view = viewport.current;
    if (!active || !section || !root || !view) {
      setVisibleRange(null);
      return;
    }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!root.getClientRects().length || !view.clientHeight) return;
        const range = readerViewport(root, section.text, view, "visible");
        if (!range) return; // Hidden or not-yet-rendered text grants no fallback.
        const next = {
          sourceId: section.sourceId,
          sectionId: section.id,
          ...range,
        };
        setVisibleRange((old) =>
          JSON.stringify(old) === JSON.stringify(next) ? old : next,
        );
      });
    };
    const sizes = new ResizeObserver(measure),
      changes = new MutationObserver(measure);
    sizes.observe(root);
    sizes.observe(view);
    changes.observe(root, { childList: true, subtree: true });
    measure();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      changes.disconnect();
    };
  }, [section, active]);
  const readerRevision =
    client.domainChangeRevisions?.reader ?? client.workspaceChangeRevision;
  const applyPendingMarkOverlay = (
    rows: ReadingMark[],
    sectionFilter?: string,
  ): ReadingMark[] => {
    const byId = new Map(rows.map((mark) => [mark.id, mark]));
    for (const op of pendingMarkOps.current.values()) {
      if (sectionFilter && op.sectionKey !== sectionFilter) continue;
      byId.set(op.mark.id, op.mark);
    }
    return [...byId.values()];
  };
  useEffect(() => {
    if (
      !active ||
      !section ||
      !visibleRange ||
      visibleRange.sourceId !== section.sourceId ||
      visibleRange.sectionId !== section.id
    )
      return;
    const abort = new AbortController(),
      generation = markReadGeneration.current;
    const sectionMarksKey = `${bookCacheKey}:${section.id}`;
    const cachedMarks = readerScope
      ? readerBookCache.marksBySection.get(sectionMarksKey)
      : undefined;
    const sameReadingMarks = (a: ReadingMark[], b: ReadingMark[]) =>
      a.length === b.length &&
      a.every(
        (mark, i) =>
          mark.id === b[i]!.id &&
          mark.revision === b[i]!.revision &&
          mark.updatedAt === b[i]!.updatedAt,
      );
    if (cachedMarks) {
      const nextMarks = applyPendingMarkOverlay(cachedMarks, section.id);
      setVisibleMarks((prev) =>
        sameReadingMarks(prev, nextMarks) ? prev : nextMarks,
      );
      setVisibleMarksReady((prev) => (prev ? prev : true));
    }
    const live = () =>
      !abort.signal.aborted && markReadGeneration.current === generation;
    const read = async () => {
      const collected = new Map<string, ReadingMark>();
      const ranges = [visibleRange];
      // A real text selection can extend beyond the scrolled viewport. Read
      // exactly that additional span, not the gap or the rest of the chapter,
      // so selecting an existing long highlight still offers its edit actions.
      if (
        focusedMarkRange &&
        focusedMarkRange.sourceId === section.sourceId &&
        focusedMarkRange.sectionId === section.id &&
        (focusedMarkRange.start < visibleRange.start ||
          focusedMarkRange.end > visibleRange.end)
      )
        ranges.push(focusedMarkRange);
      for (const range of ranges) {
        let after: string | undefined;
        do {
          const page = await client.readingMarks(
            {
              artifactId: artifact.id,
              revision: version.revision,
              sectionId: range.sectionId,
              start: range.start,
              end: range.end,
              ...(after ? { after } : {}),
              limit: 50,
            },
            abort.signal,
          );
          if (!live()) return;
          for (const mark of page.marks) collected.set(mark.id, mark);
          after = page.nextCursor ?? undefined;
        } while (after);
      }
      // Fetch dense ranges in bounded pages, then paint once. Repainting every
      // growing prefix would repeatedly traverse the same DOM ranges.
      if (live()) {
        const merged = applyPendingMarkOverlay(
          [...collected.values()],
          section.id,
        );
        if (readerScope) {
          readerBookCache.marksBySection.set(sectionMarksKey, merged);
        }
        setVisibleMarks(merged);
        setVisibleMarksReady(true);
      }
    };
    // Scrolling already measures the exact visible span below. Coalesce
    // successive ranges instead of dispatching a query for every wheel frame.
    const delay = setTimeout(() => {
      void read().catch((e) => {
        if (live()) {
          if (!cachedMarks) setVisibleMarks([]);
          pendingMarkPoint.current = null;
          onNotice(e.message);
        }
      });
    }, 80);
    return () => {
      clearTimeout(delay);
      abort.abort();
    };
  }, [
    artifact.id,
    version.revision,
    section,
    visibleRange,
    focusedMarkRange?.sourceId,
    focusedMarkRange?.sectionId,
    focusedMarkRange?.start,
    focusedMarkRange?.end,
    active,
    marksRefresh,
    readerRevision,
  ]);
  useEffect(() => {
    const view = marksPanel.current;
    if (panel !== "marks" || !active || !view) return;
    const abort = new AbortController(),
      generation = markReadGeneration.current;
    const live = () =>
      !abort.signal.aborted && markReadGeneration.current === generation;
    const targetCount = Math.max(50, sidebarRows.current.length);
    let after: string | undefined,
      done = false,
      pending = false,
      initial = true,
      frame = 0;
    let publishedRows: ReadingMark[] | null = null;
    const collected = new Map<string, ReadingMark>();
    const check = () => {
      if (!live() || !publishedRows || sidebarRows.current !== publishedRows)
        return;
      if (
        view.clientHeight &&
        view.scrollTop + view.clientHeight >= view.scrollHeight - 120
      )
        void load();
    };
    const load = async () => {
      if (!live() || pending || done) return;
      pending = true;
      setMarksLoading(true);
      setMarksError("");
      try {
        do {
          const page = await client.readingMarks(
            {
              artifactId: artifact.id,
              revision: version.revision,
              ...(after ? { after } : {}),
              limit: 50,
            },
            abort.signal,
          );
          if (!live()) return;
          for (const mark of page.marks) collected.set(mark.id, mark);
          after = page.nextCursor ?? undefined;
          done = !after;
          // Refresh exactly the already displayed prefix before replacing it.
          // Repaint/undo must not shrink a two-page list back to page one.
        } while (initial && collected.size < targetCount && !done);
        initial = false;
        publishedRows = applyPendingMarkOverlay([...collected.values()]);
        setMarks(publishedRows);
        frame = requestAnimationFrame(check);
      } catch (e) {
        if (live()) setMarksError((e as Error).message);
      } finally {
        pending = false;
        if (live()) setMarksLoading(false);
      }
    };
    const sizes = new ResizeObserver(check);
    sidebarContinuation.current = check;
    sizes.observe(view);
    view.addEventListener("scroll", check, { passive: true });
    void load();
    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
      sizes.disconnect();
      view.removeEventListener("scroll", check);
      if (sidebarContinuation.current === check)
        sidebarContinuation.current = null;
    };
  }, [
    artifact.id,
    version.revision,
    panel,
    active,
    marksRefresh,
    readerRevision,
  ]);
  function refreshMarks() {
    markReadGeneration.current++;
    pendingMarkPoint.current = null;
    setVisibleMarksReady(false);
    setMarksRefresh((value) => value + 1);
  }
  useEffect(() => {
    if (
      !active ||
      !target ||
      (target.requestId && consumedTarget.current === target.requestId) ||
      target.artifactId !== artifact.id ||
      target.revision !== version.revision
    )
      return;
    flushPosition();
    jump.current = target.location;
    arriveAtEnd.current = false;
    restoredSection.current = null;
    consumedTarget.current = target.requestId;
    setSectionId(target.location.sectionId);
    setSelected(null);
    setRetry((n) => n + 1);
    if (target.requestId) onTargetConsumed(target.requestId);
  }, [target?.requestId, active]);
  function savePosition(
    location: ReadingLocation,
    prefs = latest.current.preferences,
  ) {
    progress.current = location;
    progressQueue.current = progressQueue.current
      .catch(() => {})
      .then(async () => {
        const snapshot = client.getSnapshot();
        if (
          !snapshot ||
          snapshot.principalId !== owner ||
          snapshot.centerId !== centerId
        )
          return;
        const previous = savedPosition.current;
        if (
          JSON.stringify(previous?.location) === JSON.stringify(location) &&
          JSON.stringify(previous?.preferences) === JSON.stringify(prefs)
        )
          return;
        const receipt = await client.readerCommand(
          artifact.id,
          version.revision,
          {
            action: "save-position",
            artifactId: artifact.id,
            artifactRevision: version.revision,
            location,
            preferences: prefs,
            expectedRevision: positionRevision.current,
          },
        );
        positionRevision.current = receipt.revision;
        savedPosition.current = { location, preferences: prefs };
        if (readerScope) {
          readerBookCache.state.set(bookCacheKey, {
            position: {
              revision: receipt.revision,
              location,
              preferences: prefs,
            },
          });
        }
      })
      .catch(async (error) => {
        // Another mounted view of this book may have committed the same
        // position first. Confirm the authoritative state before reporting a
        // failed save; a different position remains a real revision conflict.
        if (
          !(error instanceof RequestError) ||
          error.code === "conflict" ||
          error.status === 408 ||
          error.status >= 500
        ) {
          try {
            const current = (
              await client.readingState(artifact.id, version.revision)
            ).position;
            if (
              current &&
              JSON.stringify(current.location) === JSON.stringify(location) &&
              JSON.stringify(current.preferences) === JSON.stringify(prefs)
            ) {
              positionRevision.current = current.revision;
              savedPosition.current = {
                location: current.location,
                preferences: current.preferences,
              };
              if (readerScope) {
                readerBookCache.state.set(bookCacheKey, { position: current });
              }
              return;
            }
          } catch {
            // Preserve the original write error if verification is unavailable.
          }
        }
        onNotice(
          t("reader.error.progressSaveFailed", {
            message: (error as Error).message,
          }),
        );
      });
  }
  function flushPosition() {
    clearTimeout(timer.current);
    clearTimeout(prefsSaveTimer.current);
    const pending = pendingPosition.current;
    const pendingPrefs = pendingPrefsSave.current;
    pendingPosition.current = null;
    pendingPrefsSave.current = null;
    if (pending) savePosition(pending, pendingPrefs?.preferences ?? latest.current.preferences);
    else if (pendingPrefs) savePosition(pendingPrefs.location, pendingPrefs.preferences);
  }
  // Persist the last observed location, not geometry measured after the reader
  // has been hidden or unmounted. Fast navigation must not cancel the last save.
  useLayoutEffect(() => () => flushPosition(), []);
  useLayoutEffect(() => {
    if (!active) flushPosition();
  }, [active]);
  useEffect(
    () => () => {
      clearTimeout(citationTimer.current);
      citationTimer.current = undefined;
      (
        CSS as unknown as { highlights?: Map<string, unknown> }
      ).highlights?.delete(`${markClass}-citation`);
    },
    [section, active],
  );
  useEffect(() => {
    if (!section || !article.current || !viewport.current || !active) return;
    // A new navigation can still see the previous loaded section during this
    // effect pass (PDF deliberately keeps the old page mounted during a read).
    // Only the requested section and attempt may restore/persist its position.
    if (section.id !== sectionId || loadedAttempt !== retry) return;
    const root = article.current,
      view = viewport.current;
    // Updating a highlight must not scroll the reader back to the start.
    let restored = restoredSection.current === section;
    const paint = () => {
      if (jump.current && jump.current.sectionId !== section.id) return;
      const offsets = readerOffsets(root.textContent ?? "", section.text);
      if (!offsets) return;
      const registry = (CSS as unknown as { highlights?: Map<string, unknown> })
        .highlights;
      const Highlight = (
        window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
      ).Highlight;
      if (registry && Highlight)
        for (const color of ["yellow", "green", "blue", "pink"]) {
          for (const kind of ["highlight", "note"]) {
            const ranges = sourceMarks
              .filter(
                (m) =>
                  m.color === color &&
                  m.kind === kind &&
                  m.location.end > m.location.start,
              )
              .map((m) =>
                readerRange(
                  root,
                  offsets.sourceToDom[m.location.start]!,
                  offsets.sourceToDom[m.location.end]!,
                ),
              )
              .filter((r): r is Range => !!r);
            registry.set(
              `${markClass}-${kind === "note" ? "note-" : ""}${color}`,
              new Highlight(...ranges),
            );
          }
        }
      if (!restored) {
        restored = true;
        restoredSection.current = section;
        const endArrival = paginated && arriveAtEnd.current;
        const location = jump.current ?? progress.current;
        const anchor = anchorJump.current
          ? root.querySelector(`[id="${CSS.escape(anchorJump.current)}"]`)
          : null;
        anchorJump.current = null;
        if (paginated && arriveAtEnd.current) {
          pages.go(Number.MAX_SAFE_INTEGER);
          arriveAtEnd.current = false;
        } else if (anchor && paginated) {
          pages.reveal(anchor);
        } else if (anchor) {
          view.scrollTop +=
            anchor.getBoundingClientRect().top -
            view.getBoundingClientRect().top -
            32;
        } else if (
          location?.sectionId === section.id &&
          location.sourceId === section.sourceId &&
          location.start <= section.text.length
        ) {
          const range = readerRange(
            root,
            offsets.sourceToDom[location.start]!,
            offsets.sourceToDom[
              Math.min(section.text.length, location.start + 1)
            ]!,
          );
          if (range && paginated) pages.reveal(range);
          else if (range)
            view.scrollTop =
              location.start === 0
                ? 0
                : view.scrollTop +
                  range.getBoundingClientRect().top -
                  view.getBoundingClientRect().top -
                  32;
          if (location.end > location.start && registry && Highlight) {
            const cited = readerRange(
              root,
              offsets.sourceToDom[location.start]!,
              offsets.sourceToDom[location.end]!,
            );
            if (cited) {
              registry.set(`${markClass}-citation`, new Highlight(cited));
              clearTimeout(citationTimer.current);
              citationTimer.current = setTimeout(() => {
                registry.delete(`${markClass}-citation`);
                citationTimer.current = undefined;
              }, 1800);
            }
          }
        } else if (paginated) pages.go(0);
        else view.scrollTop = 0;
        const current =
          location?.sectionId === section.id &&
          location.sourceId === section.sourceId &&
          location.start <= section.text.length
            ? location
            : {
                sourceId: section.sourceId,
                sectionId: section.id,
                start: 0,
                end: 0,
              };
        const visible = endArrival
          ? readerViewport(root, section.text, view, "visible")
          : null;
        savePosition({
          ...current,
          ...(visible ? { start: visible.start } : {}),
          end: visible?.start ?? current.start,
        });
        jump.current = null;
      }
    };
    paint();
    const observer = new MutationObserver(paint);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      const h = (CSS as unknown as { highlights?: Map<string, unknown> })
        .highlights;
      for (const c of [
        "yellow",
        "green",
        "blue",
        "pink",
        "note-yellow",
        "note-green",
        "note-blue",
        "note-pink",
      ])
        h?.delete(`${markClass}-${c}`);
    };
  }, [section, sectionId, signature, active, retry, loadedAttempt]);
  useEffect(() => {
    const pending = pendingMarkPoint.current;
    if (pending && visibleMarksReady) {
      pendingMarkPoint.current = null;
      if (
        active &&
        pending.section === section &&
        pending.scrollTop === viewport.current?.scrollTop &&
        pending.scrollLeft === viewport.current?.scrollLeft
      )
        openMarks(pending.x, pending.y, pending.location);
    }
    const selection = currentSelection.current,
      root = article.current;
    if (
      !active ||
      !section ||
      !root ||
      !visibleMarksReady ||
      !selection?.hitLocation ||
      selection.sourceId !== section.sourceId ||
      selection.sectionId !== section.id
    )
      return;
    const markIds = readerMarksAtSourceSpan(
      sourceMarks,
      selection.hitLocation,
    ).map((mark) => mark.id);
    // Reconcile only a complete current read against the source glyph. Old
    // viewport pixels change meaning on reflow; they are not mark identity.
    if (JSON.stringify(markIds) !== JSON.stringify(selection.markIds))
      setSelected((current) =>
        current !== selection
          ? current
          : markIds.length
            ? { ...current, markIds }
            : null,
      );
  }, [section, signature, active, visibleMarksReady]);
  function capture() {
    pendingMarkPoint.current = null;
    if (!section || !article.current || !active) return;
    try {
      const selection = readerSelection(article.current, section.text);
      if (!selection) {
        setSelected(null);
        return;
      }
      selectionScrollTop.current = viewport.current?.scrollTop ?? 0;
      selectionScrollLeft.current = viewport.current?.scrollLeft ?? 0;
      setSelectionMenuOpen(true);
      setSelected({
        sourceId: section.sourceId,
        sectionId: section.id,
        start: selection.start,
        end: selection.end,
        x: selection.rect.left,
        y: selection.rect.bottom + 8,
        rect: selection.rect,
      });
    } catch (e) {
      onNotice((e as Error).message);
    }
  }
  const latestCapture = useRef(capture);
  latestCapture.current = capture;
  useEffect(() => {
    if (!active || !section) return;
    let dragging = false;
    let frame = 0;
    const scheduleCapture = (clearWhenEmpty: boolean) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (dragging) return;
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.toString().trim()) {
          if (
            clearWhenEmpty &&
            !currentSelection.current?.markIds &&
            article.current?.contains(sel?.anchorNode ?? null)
          ) {
            setSelected(null);
          }
          return;
        }
        if (
          sel.rangeCount > 0 &&
          article.current &&
          sel.getRangeAt(0).intersectsNode(article.current)
        ) {
          latestCapture.current();
        }
      });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".reader-selection, .doc-mark-popover")) return;
      dragging = true;
    };
    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      scheduleCapture(false);
    };
    const onSelectionChange = () => {
      if (dragging) return;
      scheduleCapture(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [active, section]);
  function openMarks(x: number, y: number, location?: ReadingLocation) {
    if (!section || !article.current) return false;
    const span =
      location ?? readerSourceSpanAtPoint(article.current, section.text, x, y);
    if (!span) return false;
    const hitLocation = {
      sourceId: section.sourceId,
      sectionId: section.id,
      start: span.start,
      end: span.end,
    };
    const hits = readerMarksAtSourceSpan(sourceMarks, hitLocation);
    if (!hits.length) {
      // The original text can render before its authorized annotation page.
      // Preserve this first click only until that exact visible read finishes;
      // never turn it into a selection or manufacture a mark from the write.
      pendingMarkPoint.current = visibleMarksReady
        ? null
        : {
            section,
            x,
            y,
            scrollTop: viewport.current?.scrollTop ?? 0,
            scrollLeft: viewport.current?.scrollLeft ?? 0,
            location: hitLocation,
          };
      return false;
    }
    pendingMarkPoint.current = null;
    selectionScrollTop.current = viewport.current?.scrollTop ?? 0;
    selectionScrollLeft.current = viewport.current?.scrollLeft ?? 0;
    setSelectionMenuOpen(true);
    setSelected({
      ...hits[0]!.location,
      x,
      y,
      rect: {
        x,
        y: y - 10,
        left: x,
        top: y - 10,
        right: x + 1,
        bottom: y + 10,
        width: 1,
        height: 20,
        toJSON() {
          return this;
        },
      },
      markIds: hits.map((m) => m.id),
      hitLocation,
    });
    return true;
  }
  function changeSection(id: string, location?: ReadingLocation) {
    flushPosition();
    restoredSection.current = null;
    pendingMarkPoint.current = null;
    setSelected(null);
    jump.current =
      location ??
      (section?.id === id
        ? { sourceId: section.sourceId, sectionId: id, start: 0, end: 0 }
        : null);
    setSectionId(id);
    // A deliberate TOC click navigates even if that chapter is already open.
    // Saving zero without restoring the viewport would leave the two out of sync.
    if (id === sectionId) setRetry((n) => n + 1);
  }
  function turnPage(direction: -1 | 1) {
    if (
      !active ||
      !section ||
      section.id !== sectionId ||
      loadedAttempt !== retry
    )
      return;
    if (!pages.turn(direction) && sections[index + direction]) {
      arriveAtEnd.current = direction === -1;
      changeSection(sections[index + direction]!.id);
    }
    viewport.current?.focus({ preventScroll: true });
  }
  const pageTurn = useRef(turnPage);
  pageTurn.current = turnPage;
  useEffect(() => {
    const view = viewport.current;
    if (!paginated || !active || !view) return;
    let lastEvent = 0,
      distance = 0,
      consumed = false;
    const wheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !section ||
        window.getSelection()?.toString()
      )
        return;
      event.preventDefault();
      const time = performance.now();
      if (time - lastEvent > 160) {
        distance = 0;
        consumed = false;
      }
      lastEvent = time;
      if (consumed) return;
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY;
      distance +=
        delta *
        (event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? view.clientHeight
            : 1);
      if (Math.abs(distance) >= 40) {
        consumed = true; // Trackpad inertia must not race through several pages.
        pageTurn.current(distance > 0 ? 1 : -1);
      }
    };
    view.addEventListener("wheel", wheel, { passive: false });
    return () => view.removeEventListener("wheel", wheel);
  }, [paginated, active, section]);
  const findNeedle = findOpen ? findQuery.trim().toLocaleLowerCase() : "";
  const findMatches: { start: number; end: number }[] = [];
  if (findNeedle && section?.text) {
    const hay = section.text.toLocaleLowerCase();
    let from = 0;
    while (findMatches.length < 500) {
      const hit = hay.indexOf(findNeedle, from);
      if (hit < 0) break;
      findMatches.push({ start: hit, end: hit + findNeedle.length });
      from = hit + findNeedle.length;
    }
  }
  const activeFindIndex =
    findMatches.length > 0 ? findIndex % findMatches.length : 0;
  function revealFindMatch(targetIndex: number) {
    const match = findMatches[targetIndex];
    if (!match || !section || !article.current || !viewport.current) return;
    const offsets = readerOffsets(article.current.textContent ?? "", section.text);
    if (!offsets) return;
    const range = readerRange(
      article.current,
      offsets.sourceToDom[match.start]!,
      offsets.sourceToDom[match.end]!,
    );
    if (!range) return;
    if (paginated) pages.reveal(range, false);
    else {
      const rect = range.getBoundingClientRect();
      const viewRect = viewport.current.getBoundingClientRect();
      viewport.current.scrollTop += rect.top - viewRect.top - viewRect.height / 3;
    }
  }
  function stepFindMatch(delta: number) {
    if (!findMatches.length) return;
    const next =
      (activeFindIndex + delta + findMatches.length) % findMatches.length;
    setFindIndex(next);
    revealFindMatch(next);
  }
  useEffect(() => {
    setFindIndex(0);
    if (findMatches.length > 0) revealFindMatch(0);
  }, [findNeedle, section?.id]);
  useEffect(() => {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> })
      .highlights;
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
    ).Highlight;
    if (!registry || !HighlightCtor) return;
    if (!active || !findOpen || !findNeedle || !section || !article.current) {
      registry.delete(`${markClass}-search`);
      registry.delete(`${markClass}-search-current`);
      return;
    }
    const offsets = readerOffsets(article.current.textContent ?? "", section.text);
    if (!offsets) return;
    const allRanges: Range[] = [];
    let currentRange: Range | null = null;
    for (let i = 0; i < findMatches.length; i++) {
      const m = findMatches[i]!;
      const r = readerRange(
        article.current,
        offsets.sourceToDom[m.start]!,
        offsets.sourceToDom[m.end]!,
      );
      if (r) {
        allRanges.push(r);
        if (i === activeFindIndex) currentRange = r;
      }
    }
    if (allRanges.length)
      registry.set(`${markClass}-search`, new HighlightCtor(...allRanges));
    else registry.delete(`${markClass}-search`);
    if (currentRange)
      registry.set(
        `${markClass}-search-current`,
        new HighlightCtor(currentRange),
      );
    else registry.delete(`${markClass}-search-current`);
    return () => {
      registry.delete(`${markClass}-search`);
      registry.delete(`${markClass}-search-current`);
    };
  }, [active, findOpen, findNeedle, activeFindIndex, section, loadedAttempt]);
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        hasPrimaryShortcutModifier(event) &&
        event.key.toLowerCase() === "f" &&
        !event.altKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  function syncSectionMarkCache(
    targetSectionId: string,
    updater: (rows: ReadingMark[]) => ReadingMark[],
  ) {
    if (!readerScope) return;
    const key = `${bookCacheKey}:${targetSectionId}`;
    const existing = readerBookCache.marksBySection.peek(key);
    if (existing) readerBookCache.marksBySection.set(key, updater(existing));
  }

  function addMark(
    location: ReadingLocation,
    kind: ReadingMark["kind"],
    body = "",
    color: ReadingMark["color"] = defaultColor,
    customQuote?: string,
  ) {
    if (!section) return;
    const tempId = `pending:${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const quoteText =
      customQuote ?? section.text.slice(location.start, location.end);
    const optimisticMark: ReadingMark = {
      id: tempId,
      ownerPrincipalId: owner,
      artifactId: artifact.id,
      artifactRevision: version.revision,
      location: { ...location },
      quote: quoteText,
      kind,
      color,
      note: body,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      deletedAt: null,
    };
    const prepend = (rows: ReadingMark[]) => [
      optimisticMark,
      ...rows.filter((row) => row.id !== tempId),
    ];
    pendingMarkOps.current.set(tempId, {
      mark: optimisticMark,
      sectionKey: location.sectionId,
    });
    setVisibleMarks(prepend);
    setVisibleMarksReady(true);
    setMarks(prepend);
    syncSectionMarkCache(location.sectionId, prepend);
    if (currentSelection.current === selected) {
      setSelected(null);
      window.getSelection()?.removeAllRanges();
    }
    setNote(null);
    setRemoved(null);
    setFeedback(
      kind === "bookmark"
        ? t("reader.feedback.bookmarkSaved")
        : kind === "note"
          ? t("reader.feedback.noteSaved")
          : t("reader.feedback.highlighted"),
    );
    markQueue.current = markQueue.current
      .catch(() => {})
      .then(async () => {
        const snapshot = client.getSnapshot();
        if (
          !snapshot ||
          snapshot.principalId !== owner ||
          snapshot.centerId !== centerId
        )
          return;
        try {
          const receipt = (await client.readerCommand(
            artifact.id,
            version.revision,
            {
              action: "mark-add",
              artifactId: artifact.id,
              artifactRevision: version.revision,
              location,
              quote: quoteText,
              kind,
              note: body,
              color,
            },
          )) as { id: string; revision: number; mark?: ReadingMark };
          resolvedMarkRefs.current.set(tempId, {
            id: receipt.id,
            revision: receipt.revision,
          });
          pendingMarkOps.current.delete(tempId);
          const confirmed: ReadingMark = receipt.mark ?? {
            ...optimisticMark,
            id: receipt.id,
            revision: receipt.revision,
          };
          const replaceTemp = (rows: ReadingMark[]) =>
            rows.map((row) => (row.id === tempId ? confirmed : row));
          setVisibleMarks(replaceTemp);
          setMarks(replaceTemp);
          syncSectionMarkCache(location.sectionId, replaceTemp);
        } catch (e) {
          pendingMarkOps.current.delete(tempId);
          const rollback = (rows: ReadingMark[]) =>
            rows.filter((row) => row.id !== tempId);
          setVisibleMarks(rollback);
          setMarks(rollback);
          syncSectionMarkCache(location.sectionId, rollback);
          onNotice((e as Error).message);
        }
      });
  }
  function buildSelectionQuote(loc: {
    sourceId: string;
    sectionId: string;
    start: number;
    end: number;
    x: number;
    y: number;
    rect?: DOMRect;
  }) {
    if (!section) return null;
    const captured = captureTextQuote();
    const fallbackRect = loc.rect;
    return {
      point: {
        x: loc.x,
        y: loc.y,
        ...(fallbackRect ? { rect: fallbackRect } : {}),
      },
      quote: {
        id: crypto.randomUUID(),
        text: section.text.slice(loc.start, loc.end),
        comment: "",
        ...(captured?.quote.anchor ? { anchor: captured.quote.anchor } : {}),
        source: {
          kind: "reading" as const,
          artifactId: artifact.id,
          revision: version.revision,
          projectId: artifact.projectId,
          title: version.title,
          chapter: section.title,
          location: {
            sourceId: loc.sourceId,
            sectionId: loc.sectionId,
            start: loc.start,
            end: loc.end,
          },
        },
      },
    };
  }
  function ask(question: string) {
    if (!selected || !section) return;
    const built = buildSelectionQuote(selected);
    if (!built) return;
    textQuotes?.comment({
      point: {
        x: selected.x + 300,
        y: selected.y,
        ...(selected.rect ? { rect: selected.rect } : {}),
      },
      quote: {
        ...built.quote,
        comment: question,
      },
    });
    setSelected(null);
    setSelectionMenuOpen(false);
  }
  function discussSelection() {
    if (!selected || !section) return;
    const built = buildSelectionQuote(selected);
    if (!built) return;
    if (textQuotes?.discuss) {
      textQuotes.discuss(built);
      setSelected(null);
      setSelectionMenuOpen(false);
    } else {
      ask("");
    }
  }
  function changeMark(
    mark: ReadingMark,
    action: "mark-remove" | "mark-restore" | "mark-update",
    body = mark.note,
    color = mark.color,
  ) {
    const previousMark = mark;
    const selectionAtRequest = currentSelection.current;
    if (deletingMarks.current.has(mark.id)) return;
    if (action === "mark-remove") deletingMarks.current.add(mark.id);
    const optimisticMark: ReadingMark = {
      ...mark,
      revision: mark.revision + 1,
      note: body,
      color,
      deletedAt: action === "mark-remove" ? new Date().toISOString() : null,
    };
    if (action !== "mark-remove") {
      const applyOptimistic = (rows: ReadingMark[]) =>
        rows.some((row) => row.id === mark.id)
          ? rows.map((row) => (row.id === mark.id ? optimisticMark : row))
          : [optimisticMark, ...rows];
      pendingMarkOps.current.set(mark.id, {
        mark: optimisticMark,
        sectionKey: mark.location.sectionId,
      });
      setVisibleMarks(applyOptimistic);
      setMarks(applyOptimistic);
      syncSectionMarkCache(mark.location.sectionId, applyOptimistic);
    }
    setRemoved(null);
    setEditing(null);
    setFeedback(
      action === "mark-remove"
        ? ""
        : action === "mark-restore"
          ? t("reader.feedback.markRestored")
          : color !== mark.color
            ? t("reader.feedback.colorUpdated")
            : t("reader.feedback.noteUpdated"),
    );
    markQueue.current = markQueue.current
      .catch(() => {})
      .then(async () => {
        const snapshot = client.getSnapshot();
        if (
          !snapshot ||
          snapshot.principalId !== owner ||
          snapshot.centerId !== centerId
        )
          return;
        const resolved = resolvedMarkRefs.current.get(mark.id);
        const targetId = resolved?.id ?? mark.id;
        const expectedRevision = resolved?.revision ?? mark.revision;
        if (targetId.startsWith("pending:")) {
          // Create failed earlier; nothing persisted on server.
          pendingMarkOps.current.delete(mark.id);
          return;
        }
        try {
          const receipt = (await client.readerCommand(
            artifact.id,
            version.revision,
            action === "mark-update"
              ? {
                  action,
                  markId: targetId,
                  expectedRevision,
                  note: body,
                  color,
                }
              : { action, markId: targetId, expectedRevision },
          )) as { id: string; revision: number; mark?: ReadingMark };
          if (resolved) {
            resolvedMarkRefs.current.set(mark.id, {
              id: targetId,
              revision: receipt.revision,
            });
          }
          pendingMarkOps.current.delete(mark.id);
          const confirmed: ReadingMark | undefined = receipt.mark;
          const applyConfirmed = (rows: ReadingMark[]) =>
            action === "mark-remove"
              ? rows.filter((row) => row.id !== targetId && row.id !== mark.id)
              : rows.map((row) =>
                  row.id === targetId || row.id === mark.id
                    ? confirmed ?? {
                        ...row,
                        id: targetId,
                        revision: receipt.revision,
                        note: body,
                        color,
                        deletedAt: null,
                      }
                    : row,
                );
          setVisibleMarks(applyConfirmed);
          setMarks(applyConfirmed);
          syncSectionMarkCache(mark.location.sectionId, applyConfirmed);
          // A failed command must leave its original toolbar usable for a
          // retry. A late receipt must not dismiss a newer selection.
          if (
            (action !== "mark-update" || color === mark.color) &&
            selectionAtRequest !== null &&
            currentSelection.current === selectionAtRequest
          ) {
            setSelected(null);
            window.getSelection()?.removeAllRanges();
          }
          if (action === "mark-remove") {
            setRemoved(confirmed ?? { ...previousMark, id: targetId, revision: receipt.revision });
            setFeedback(
              mark.kind === "bookmark"
                ? t("reader.feedback.bookmarkDeleted")
                : mark.kind === "note"
                  ? t("reader.feedback.noteDeleted")
                  : t("reader.feedback.highlightRemoved"),
            );
          }
        } catch (e) {
          // Removal has no optimistic data write to undo. In particular, do
          // not resurrect a newer remote deletion on an unknown outcome.
          if (action === "mark-remove") {
            onNotice((e as Error).message);
            return;
          }
          pendingMarkOps.current.delete(mark.id);
          const revert = (rows: ReadingMark[]) => {
            if (action === "mark-restore") {
              return rows.filter((row) => row.id !== targetId && row.id !== mark.id);
            }
            return rows.map((row) =>
              row.id === targetId || row.id === mark.id
                ? { ...previousMark, id: targetId, revision: expectedRevision }
                : row,
            );
          };
          setVisibleMarks(revert);
          setMarks(revert);
          syncSectionMarkCache(mark.location.sectionId, revert);
          onNotice((e as Error).message);
        }
      })
      .finally(() => {
        deletingMarks.current.delete(mark.id);
      });
  }
  function setPrefs(next: ReadingPreferences) {
    setPreferences(next);
    if (!section) return;
    const loc =
      progress.current?.sectionId === section.id
        ? progress.current
        : {
            sourceId: section.sourceId,
            sectionId: section.id,
            start: 0,
            end: 0,
          };
    pendingPrefsSave.current = { location: loc, preferences: next };
    clearTimeout(prefsSaveTimer.current);
    prefsSaveTimer.current = setTimeout(() => {
      const pending = pendingPrefsSave.current;
      pendingPrefsSave.current = null;
      if (pending) savePosition(pending.location, pending.preferences);
    }, 400);
  }
  const mergedBookTarget = active ? toolbarTarget : null;
  const bookToolbar = (
    <header
      className={
        mergedBookTarget
          ? "reader-toolbar reader-toolbar-merged"
          : "reader-toolbar"
      }
    >
      {!mergedBookTarget && onLibrary && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          title={t("reader.book.allPublications")}
          aria-label={t("reader.book.allPublications")}
          onClick={onLibrary}
        >
          <BookOpen size={15} />
        </Button>
      )}
      {!mergedBookTarget && (
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          title={t("reader.book.contents")}
          aria-label={t("reader.book.contents")}
          aria-expanded={panel === "contents"}
          onClick={() => setPanel(panel === "contents" ? null : "contents")}
        >
          <List size={15} />
        </Button>
      )}
      {(!mergedBookTarget || !hideTitleInToolbar) && (
        <>
          {mergedBookTarget && (
            <span className="toolbar-title-sep reader-toolbar-sep" aria-hidden="true">
              /
            </span>
          )}
          <h2 className="reader-toolbar-title" title={version.title}>
            {version.title}
          </h2>
        </>
      )}
      <div className="reader-toolbar-actions">
        <span className="reader-page-count">
          {index >= 0
            ? paginated
              ? t("reader.book.chapterProgress", {
                  current: index + 1,
                  total: sections.length,
                })
              : `${index + 1} / ${sections.length}`
            : ""}
        </span>
        {mergedBookTarget && (
          <span className="reader-toolbar-divider" aria-hidden="true" />
        )}
        {mergedBookTarget && onLibrary && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="icon-button"
            title={t("reader.book.allPublications")}
            aria-label={t("reader.book.allPublications")}
            onClick={onLibrary}
          >
            <BookOpen size={15} />
          </Button>
        )}
        {mergedBookTarget && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="icon-button"
            title={t("reader.book.contents")}
            aria-label={t("reader.book.contents")}
            aria-expanded={panel === "contents"}
            onClick={() => setPanel(panel === "contents" ? null : "contents")}
          >
            <List size={15} />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          title={t("reader.book.findInChapterTitle", {
            shortcut: isApplePlatform() ? "⌘F" : "Ctrl+F",
          })}
          aria-label={t("reader.book.findInChapterAria")}
          aria-pressed={findOpen}
          onClick={() => {
            const next = !findOpen;
            setFindOpen(next);
            if (next)
              requestAnimationFrame(() => findInputRef.current?.focus());
          }}
        >
          <Search size={15} />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          title={t("reader.book.marksPanel")}
          aria-label={t("reader.book.marksPanel")}
          aria-expanded={panel === "marks"}
          onClick={() => setPanel(panel === "marks" ? null : "marks")}
        >
          <StickyNote size={15} />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          title={t("reader.book.settingsPanel")}
          aria-label={t("reader.book.settingsPanel")}
          aria-expanded={panel === "settings"}
          onClick={() => setPanel(panel === "settings" ? null : "settings")}
        >
          <Settings2 size={15} />
        </Button>
      </div>
    </header>
  );
  return (
    <section
      className="reading-app"
      data-paginated={paginated || undefined}
      data-theme={preferences.theme}
      aria-label={t("reader.book.ariaLabel", { title: version.title })}
    >
      {feedback && (
        <div className="reader-status" role="status">
          <span>{feedback}</span>
          {removed && (
            <>
              <Button
                unstyled
                disabled={busy}
                onClick={() => void changeMark(removed, "mark-restore")}
              >
                {t("reader.book.undo")}
              </Button>
              <Button
                unstyled
                className="icon-button"
                aria-label={t("reader.book.dismissNotice")}
                onClick={() => {
                  setRemoved(null);
                  setFeedback("");
                }}
              >
                <X />
              </Button>
            </>
          )}
        </div>
      )}
      <style>
        {["yellow", "green", "blue", "pink", "citation"]
          .map(
            (c, i) =>
              `::highlight(${markClass}-${c}){background:${["#e3b72c55", "#66b38c55", "#5d9dc755", "#cd77a755", "#56d0de66"][i]};color:inherit;}`,
          )
          .join("")}
        {["yellow", "green", "blue", "pink"]
          .map(
            (c, i) =>
              `::highlight(${markClass}-note-${c}){text-decoration:underline 2px ${["#b99421", "#66b38c", "#5d9dc7", "#cd77a7"][i]};color:inherit;}`,
          )
          .join("")}
        {`::highlight(${markClass}-search){background:#e3b72c44;color:inherit;}::highlight(${markClass}-search-current){background:#56d0de88;color:inherit;}`}
      </style>
      {mergedBookTarget ? createPortal(bookToolbar, mergedBookTarget) : bookToolbar}
      {findOpen && (
        <div
          className="reader-find-bar"
          role="search"
          aria-label={t("reader.book.findInChapterAria")}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setFindOpen(false);
            }
          }}
        >
          <Input
            unstyled
            ref={findInputRef}
            aria-label={t("reader.book.findInputAria")}
            placeholder={t("reader.book.findPlaceholder")}
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="muted">
            {findNeedle
              ? findMatches.length
                ? `${activeFindIndex + 1} / ${findMatches.length}`
                : "0 / 0"
              : ""}
          </span>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.book.findPrev")}
            disabled={!findMatches.length}
            onClick={() => stepFindMatch(-1)}
          >
            <ChevronLeft />
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.book.findNext")}
            disabled={!findMatches.length}
            onClick={() => stepFindMatch(1)}
          >
            <ChevronRight />
          </Button>
          <Button
            unstyled
            className="icon-button"
            aria-label={t("reader.book.findClose")}
            onClick={() => setFindOpen(false)}
          >
            <X />
          </Button>
        </div>
      )}
      {version.content.kind === "publication" &&
        ["doc", "rtf"].includes(version.content.format) && (
          <p className="reader-format-note">
            {t("reader.book.plainTextFormatNote")}
          </p>
        )}
      <div className="reader-layout">
        {panel && (
          <aside
            ref={marksPanel}
            className="reader-panel"
            data-panel={panel}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setPanel(null);
              }
            }}
            aria-label={
              panel === "contents"
                ? t("reader.book.panelContentsAria")
                : panel === "marks"
                  ? t("reader.book.panelMarksAria")
                  : t("reader.book.settingsPanel")
            }
          >
            <div className="reader-panel-heading">
              <strong>
                {panel === "contents"
                  ? t("reader.book.contents")
                  : panel === "marks"
                    ? t("reader.book.marksPanel")
                    : t("reader.book.settingsPanel")}
              </strong>
              <Button
                unstyled
                className="icon-button"
                aria-label={t("reader.book.closePanel")}
                onClick={() => setPanel(null)}
              >
                <X />
              </Button>
            </div>
            {panel === "contents" && (
              <>
                {sections.length > 1 && (
                  <CollectionSearch
                    label={t("reader.book.searchChapters")}
                    value={contentsQuery}
                    onChange={setContentsQuery}
                    clearLabel={t("reader.book.clearChapterSearch")}
                  />
                )}
                <nav>
                  {chapters.map((s) => (
                    <Button
                      unstyled
                      key={s.id}
                      aria-current={
                        s.id === readingBaseSection(sectionId)
                          ? "location"
                          : undefined
                      }
                      onClick={() => changeSection(s.id)}
                    >
                      {s.title}
                    </Button>
                  ))}
                  {chapterTerm && !chapters.length && (
                    <p className="reader-no-section" role="status">
                      {t("reader.book.noMatchingChapters")}
                    </p>
                  )}
                </nav>
              </>
            )}
            {panel === "marks" && (
              <div className="reader-mark-list">
                <Button
                  variant="secondary"
                  size="sm"
                  className="reader-secondary"
                  disabled={!section || busy}
                  onClick={() => {
                    if (section && article.current && viewport.current) {
                      const p = readerViewport(
                        article.current,
                        section.text,
                        viewport.current,
                      );
                      if (!p) {
                        onNotice(t("reader.feedback.locateFailed"));
                        return;
                      }
                      void addMark(
                        {
                          sourceId: section.sourceId,
                          sectionId: section.id,
                          start: p.start,
                          end: p.start,
                        },
                        "bookmark",
                        "",
                        defaultColor,
                        bookmarkExcerpt(section.text, p.start),
                      );
                    }
                  }}
                >
                  <Bookmark />
                  {t("reader.book.saveCurrentPosition")}
                </Button>
                {!marks.length && !marksLoading && !marksError && (
                  <p>{t("reader.book.noMarks")}</p>
                )}
                {marksError && (
                  <p role="alert">
                    {marksError}{" "}
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={refreshMarks}
                    >
                      {t("reader.book.retryRead")}
                    </Button>
                  </p>
                )}
                {marks.map((m) => (
                  <div key={m.id} className="reader-mark">
                    <Button
                      unstyled
                      onClick={() =>
                        m.artifactRevision === version.revision
                          ? changeSection(m.location.sectionId, m.location)
                          : onJump({
                              artifactId: artifact.id,
                              revision: m.artifactRevision,
                              location: m.location,
                              requestId: crypto.randomUUID(),
                            })
                      }
                    >
                      <small>
                        {m.kind === "bookmark"
                          ? t("reader.book.markBookmark")
                          : m.kind === "highlight"
                            ? t("reader.book.markHighlight")
                            : t("reader.book.markNote")}{" "}
                        ·{" "}
                        {sections.find(
                          (s) =>
                            s.id === readingBaseSection(m.location.sectionId),
                        )?.title ?? t("reader.book.sourcePositionFallback")}
                        {m.location.sectionId !==
                        readingBaseSection(m.location.sectionId)
                          ? " · OCR"
                          : ""}
                        {m.artifactRevision !== version.revision
                          ? ` · v${m.artifactRevision}`
                          : ""}
                      </small>
                      <blockquote>
                        {m.quote || t("reader.book.continueHere")}
                      </blockquote>
                      {m.note && <p>{m.note}</p>}
                    </Button>
                    <div className="reader-mark-tools">
                      {m.kind !== "bookmark" && (
                        <Button
                          unstyled
                          className="icon-button"
                          disabled={busy}
                          title={t("reader.book.editNote")}
                          aria-label={t("reader.book.editNoteAria", {
                            quote: m.quote.slice(0, 20),
                          })}
                          onClick={() => setEditing(m)}
                        >
                          <Pencil />
                        </Button>
                      )}
                      <Button
                        unstyled
                        className="icon-button"
                        disabled={busy}
                        title={t("reader.book.removeMarkTitle")}
                        aria-label={t("reader.book.removeMarkAria")}
                        onClick={() => void changeMark(m, "mark-remove")}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </div>
                ))}
                {marksLoading && (
                  <p role="status">{t("reader.book.loadingMarks")}</p>
                )}
              </div>
            )}
            {panel === "settings" && (
              <div className="reader-settings">
                {(!isPdf || section?.ocr) && (
                  <>
                    <label>
                      {t("reader.book.fontSize")}{" "}
                      <span>{preferences.fontSize}</span>
                      <Slider
                        unstyled
                        aria-label={t("reader.book.fontSizeAria")}
                        min="14"
                        max="32"
                        value={preferences.fontSize}
                        onChange={(e) =>
                          setPrefs({
                            ...preferences,
                            fontSize: Number(e.target.value),
                          })
                        }
                      />
                    </label>
                    <label>
                      {t("reader.book.font")}
                      <Select
                        aria-label={t("reader.book.fontAria")}
                        value={preferences.font}
                        onChange={(e) =>
                          setPrefs({
                            ...preferences,
                            font: e.target.value as ReadingPreferences["font"],
                          })
                        }
                      >
                        <option value="serif">{t("reader.book.fontSerif")}</option>
                        <option value="sans">{t("reader.book.fontSans")}</option>
                      </Select>
                    </label>
                  </>
                )}
                <label>
                  {isPdf && !section?.ocr
                    ? t("reader.book.background")
                    : t("reader.book.theme")}
                  <Select
                    aria-label={t("reader.book.themeAria")}
                    value={preferences.theme}
                    onChange={(e) =>
                      setPrefs({
                        ...preferences,
                        theme: e.target.value as ReadingPreferences["theme"],
                      })
                    }
                  >
                    <option value="system">{t("reader.book.themeSystem")}</option>
                    <option value="paper">{t("reader.book.themePaper")}</option>
                    <option value="night">{t("reader.book.themeNight")}</option>
                  </Select>
                </label>
                {isPdf && (
                  <div
                    className="reader-pdf-zoom"
                    role="group"
                    aria-label={t("reader.book.pageZoom")}
                  >
                    <span>{t("reader.book.pageZoom")}</span>
                    <div className="reader-pdf-zoom-actions">
                      <Button
                        variant="secondary"
                        size="icon-sm"
                        aria-label={t("reader.book.zoomOutPage")}
                        disabled={
                          READER_PDF_ZOOM_LEVELS.indexOf(
                            pdfZoom as (typeof READER_PDF_ZOOM_LEVELS)[number],
                          ) <= 0
                        }
                        onClick={() => {
                          const idx = READER_PDF_ZOOM_LEVELS.indexOf(
                            pdfZoom as (typeof READER_PDF_ZOOM_LEVELS)[number],
                          );
                          if (idx > 0)
                            updatePdfZoom(READER_PDF_ZOOM_LEVELS[idx - 1]!);
                        }}
                      >
                        <ZoomOut />
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        aria-label={t("reader.book.resetPageZoom")}
                        onClick={() => updatePdfZoom(1)}
                      >
                        {Math.round(pdfZoom * 100)}%
                      </Button>
                      <Button
                        variant="secondary"
                        size="icon-sm"
                        aria-label={t("reader.book.zoomInPage")}
                        disabled={
                          READER_PDF_ZOOM_LEVELS.indexOf(
                            pdfZoom as (typeof READER_PDF_ZOOM_LEVELS)[number],
                          ) >=
                          READER_PDF_ZOOM_LEVELS.length - 1
                        }
                        onClick={() => {
                          const idx = READER_PDF_ZOOM_LEVELS.indexOf(
                            pdfZoom as (typeof READER_PDF_ZOOM_LEVELS)[number],
                          );
                          if (idx < READER_PDF_ZOOM_LEVELS.length - 1)
                            updatePdfZoom(READER_PDF_ZOOM_LEVELS[idx + 1]!);
                        }}
                      >
                        <ZoomIn />
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
        <div className="reader-stage">
          <div
            className="reader-viewport"
            data-layout={paginated ? "pages" : "scroll"}
            ref={viewport}
            tabIndex={0}
            aria-label={t("reader.book.contentAria")}
            onKeyDown={(e) => {
              if (
                e.target !== e.currentTarget ||
                e.ctrlKey ||
                e.metaKey ||
                e.altKey
              )
                return;
              if (paginated) {
                const direction = [
                  "ArrowRight",
                  "ArrowDown",
                  "PageDown",
                  " ",
                ].includes(e.key)
                  ? e.shiftKey && e.key === " "
                    ? -1
                    : 1
                  : ["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)
                    ? -1
                    : null;
                if (direction) {
                  e.preventDefault();
                  turnPage(direction);
                } else if (e.key === "Home" || e.key === "End") {
                  e.preventDefault();
                  pages.go(
                    e.key === "Home" ? 0 : Number.MAX_SAFE_INTEGER,
                    false,
                    false,
                  );
                }
                return;
              }
              if (e.key === "ArrowRight" && sections[index + 1]) {
                e.preventDefault();
                changeSection(sections[index + 1]!.id);
              }
              if (e.key === "ArrowLeft" && sections[index - 1]) {
                e.preventDefault();
                changeSection(sections[index - 1]!.id);
              }
            }}
            onScroll={() => {
              if (
                pendingMarkPoint.current?.scrollTop !==
                  viewport.current?.scrollTop ||
                pendingMarkPoint.current?.scrollLeft !==
                  viewport.current?.scrollLeft
              )
                pendingMarkPoint.current = null;
              // Scroll events can arrive after mouseup from the previous frame.
              // Only navigation after this selection invalidates its context.
              setSelected((current) =>
                selectionScrollTop.current === viewport.current?.scrollTop &&
                selectionScrollLeft.current === viewport.current?.scrollLeft
                  ? current
                  : null,
              );
              if (
                !active ||
                !section ||
                section.id !== sectionId ||
                loadedAttempt !== retry ||
                !article.current ||
                restoredSection.current !== section
              )
                return;
              clearTimeout(timer.current);
              const viewEl = viewport.current!;
              const position = readerViewport(
                article.current,
                section.text,
                viewEl,
                "visible",
              );
              lastViewportMeasurement.current = {
                sectionId: section.id,
                scrollTop: viewEl.scrollTop,
                scrollLeft: viewEl.scrollLeft,
                scope: "visible",
                result: position,
              };
              if (!position) return;
              const range = {
                sourceId: section.sourceId,
                sectionId: section.id,
                ...position,
              };
              startTransition(() => {
                setVisibleRange((old) =>
                  JSON.stringify(old) === JSON.stringify(range) ? old : range,
                );
              });
              // Reflow keeps the logical source anchor. Saving the first line
              // of every intermediate layout causes drift when panels/fonts change.
              if (paginated && pages.preservingAnchor()) return;
              const location = {
                sourceId: section.sourceId,
                sectionId: section.id,
                start: position.start,
                end: position.start,
              };
              progress.current = location;
              pendingPosition.current = location;
              timer.current = setTimeout(flushPosition, 700);
            }}
          >
            {error ? (
              <div className="reader-empty" role="alert">
                <p>{error}</p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setRetry((n) => n + 1)}
                >
                  {t("reader.book.retryRead")}
                </Button>
              </div>
            ) : !section ? (
              <div className="reader-loading reader-skeleton" role="status" aria-live="polite">
                <span className="sr-only">{t("reader.book.loadingSource")}</span>
                <div className="skeleton-line reader-skeleton-heading" />
                <div className="skeleton-line skeleton-line-long" />
                <div className="skeleton-line skeleton-line-long" />
                <div className="skeleton-line skeleton-line-mid" />
                <div className="skeleton-line skeleton-line-long" />
                <div className="skeleton-line skeleton-line-mid" />
                <div className="skeleton-line skeleton-line-short" />
              </div>
            ) : (
              <>
                {isPdf && (
                  <ReaderOcrControls
                    key={readingBaseSection(section.id)}
                    client={client}
                    artifactId={artifact.id}
                    revision={version.revision}
                    section={section}
                    active={active}
                    onOpen={changeSection}
                    onFocusLine={setOcrLine}
                  />
                )}
                <div
                  className={
                    section.ocr
                      ? "reader-ocr-compare"
                      : paginated
                        ? "reader-page-flow"
                        : undefined
                  }
                >
                  {active && section.ocr && isPdf && (
                    <aside
                      className="reader-ocr-original"
                      aria-label={t("reader.book.ocrCompareAria")}
                    >
                      <Suspense fallback={<p>{t("reader.book.openingOriginalPage")}</p>}>
                        <ReaderPdf
                          bookKey={bookCacheKey}
                          assetId={pdfAssetId}
                          url={pdfUrl}
                          page={readingPage(section.id)}
                          ocr={section.ocr}
                          line={ocrLine}
                          zoom={pdfZoom}
                        />
                      </Suspense>
                    </aside>
                  )}
                  <div
                    ref={article}
                    data-quote-menu="local"
                    {...quoteSource({
                      kind: "reading",
                      projectId: artifact.projectId,
                      artifactId: artifact.id,
                      revision: version.revision,
                      title: version.title,
                      chapter: section.title,
                      location: {
                        sourceId: section.sourceId,
                        sectionId: section.id,
                        start: 0,
                        end: 0,
                      },
                    })}
                    className={`reader-text ${isPdf ? "reader-pdf" : ""}`}
                    style={
                      {
                        "--reader-font-size": `${preferences.fontSize}px`,
                        fontSize:
                          "var(--reader-effective-font-size, var(--reader-font-size, 20px))",
                        fontFamily:
                          preferences.font === "serif"
                            ? '"Noto Serif CJK SC", "Songti SC", "STSong", serif'
                            : "system-ui, sans-serif",
                      } as CSSProperties
                    }
                    onMouseUp={(e) => {
                      if (e.button === 0) capture();
                    }}
                    onKeyUp={(e) => {
                      if (e.key === "Shift") capture();
                    }}
                    onClick={(e) => {
                      const a = (e.target as HTMLElement).closest("a[href]");
                      if (!a) {
                        if (!window.getSelection()?.toString())
                          openMarks(e.clientX, e.clientY);
                        return;
                      }
                      e.preventDefault();
                      const href = a.getAttribute("href")!;
                      const match = /^#reader:(section-\d+):(.*)$/.exec(href);
                      if (match) {
                        const anchorId = decodeURIComponent(match[2]!);
                        if (match[1] === section.id) {
                          const anchor = article.current?.querySelector(
                            `[id="${CSS.escape(anchorId)}"]`,
                          );
                          if (anchor && paginated) pages.reveal(anchor, false);
                          else anchor?.scrollIntoView({ block: "center" });
                        } else {
                          anchorJump.current = anchorId;
                          changeSection(match[1]!);
                        }
                      } else if (href.startsWith("#")) {
                        const anchor = article.current?.querySelector(
                          `[id="${CSS.escape(href.slice(1))}"]`,
                        );
                        if (anchor && paginated) pages.reveal(anchor, false);
                        else anchor?.scrollIntoView({ block: "center" });
                      }
                    }}
                    onContextMenu={(e) => {
                      if (openMarks(e.clientX, e.clientY)) e.preventDefault();
                    }}
                  >
                    {isPdf && !section.ocr ? (
                      active && (
                        <Suspense
                          fallback={
                            <p role="status">{t("reader.pdf.opening")}</p>
                          }
                        >
                          <ReaderPdf
                            bookKey={bookCacheKey}
                            assetId={pdfAssetId}
                            url={pdfUrl}
                            page={readingPage(section.id)}
                            zoom={pdfZoom}
                          />
                        </Suspense>
                      )
                    ) : (
                      <ReadingHtml html={section.html} />
                    )}
                  </div>
                </div>
                {isPdf && !section.text.trim() && (
                  <p className="reader-scan-notice">
                    {t("reader.book.scanNoTextNotice")}
                  </p>
                )}
                {!paginated && (
                  <footer className="reader-navigation">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={index <= 0}
                      onClick={() => changeSection(sections[index - 1]!.id)}
                    >
                      <ChevronLeft />
                      {isPdf
                        ? t("reader.book.prevPage")
                        : t("reader.book.prevChapter")}
                    </Button>
                    <span>{section.title}</span>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={index < 0 || index >= sections.length - 1}
                      onClick={() => changeSection(sections[index + 1]!.id)}
                    >
                      {isPdf
                        ? t("reader.book.nextPage")
                        : t("reader.book.nextChapter")}
                      <ChevronRight />
                    </Button>
                  </footer>
                )}
              </>
            )}
          </div>
          {paginated && section && !error && (
            <>
              <Button
                unstyled
                className="icon-button reader-page-turn reader-page-previous"
                aria-label={t("reader.book.prevPage")}
                title={t("reader.book.prevPageTitle")}
                aria-keyshortcuts="ArrowLeft PageUp Shift+Space"
                disabled={index <= 0 && pages.page === 0}
                onClick={() => turnPage(-1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                unstyled
                className="icon-button reader-page-turn reader-page-next"
                aria-label={t("reader.book.nextPage")}
                title={t("reader.book.nextPageTitle")}
                aria-keyshortcuts="ArrowRight PageDown Space"
                disabled={
                  index >= sections.length - 1 && pages.page >= pages.count - 1
                }
                onClick={() => turnPage(1)}
              >
                <ChevronRight />
              </Button>
              <div
                className="reader-page-position"
                aria-live="polite"
                aria-atomic="true"
              >
                <span title={section.title}>{section.title}</span>
                <span>
                  {t("reader.book.chapterPagePosition", {
                    page: pages.page + 1,
                    total: pages.count,
                  })}
                </span>
              </div>
            </>
          )}
        </div>
      </div>
      {selected &&
        selectionMenuOpen &&
        active &&
        !note &&
        !editing &&
        createPortal(
          <ReadingSelection
            x={selected.x}
            y={selected.y}
            rect={selected.rect}
            onClose={() => setSelectionMenuOpen(false)}
          >
            {selectedMarks.map((mark) => (
              <div className="reader-selected-mark" key={mark.id}>
                {mark.note && <p>{mark.note}</p>}
                <div className="reader-selection-row">
                  <span
                    className="reader-mark-colors"
                    role="group"
                    aria-label={t("reader.selection.markColorsAria")}
                  >
                    {getHighlightColors().map(([color, label]) => (
                      <Button
                        unstyled
                        key={color}
                        aria-label={label}
                        title={label}
                        aria-pressed={mark.color === color}
                        data-color={color}
                        disabled={busy}
                        onClick={() =>
                          void changeMark(mark, "mark-update", mark.note, color)
                        }
                      >
                        <span />
                      </Button>
                    ))}
                  </span>
                  <span
                    className="reader-selection-divider"
                    aria-hidden="true"
                  />
                  {(mark.kind === "note" || mark.note) && (
                    <Button
                      unstyled
                      disabled={busy}
                      onClick={() =>
                        setEditing({
                          ...mark,
                          anchor: {
                            x: selected.x,
                            y: selected.y,
                            ...(selected.rect ? { rect: selected.rect } : {}),
                          },
                        })
                      }
                    >
                      <Pencil />
                      {t("reader.book.editNote")}
                    </Button>
                  )}
                  {mark.kind === "highlight" && mark.note && (
                    <Button
                      unstyled
                      data-destructive="true"
                      disabled={busy}
                      onClick={() => void changeMark(mark, "mark-update", "")}
                    >
                      <X />
                      {t("reader.selection.deleteNote")}
                    </Button>
                  )}
                  <Button
                    unstyled
                    data-destructive="true"
                    disabled={busy}
                    onClick={() => void changeMark(mark, "mark-remove")}
                  >
                    <Trash2 />
                    {mark.kind === "note"
                      ? t("reader.selection.deleteNote")
                      : mark.note
                        ? t("reader.selection.deleteHighlightAndNote")
                        : t("reader.selection.removeHighlight")}
                  </Button>
                </div>
              </div>
            ))}
            <div className="reader-selection-row">
              {!selectedMarks.some((m) => m.kind === "highlight") && (
                <div
                  className="selection-highlight-group"
                  role="group"
                  aria-label={t("reader.selection.quickHighlightAria")}
                >
                  <Button
                    unstyled
                    disabled={busy}
                    title={t("reader.selection.highlightTitle")}
                    aria-label={t("reader.selection.highlightSelectionAria")}
                    onClick={() => {
                      const { sourceId, sectionId, start, end } = selected;
                      void addMark(
                        { sourceId, sectionId, start, end },
                        "highlight",
                        "",
                        defaultColor,
                      );
                    }}
                  >
                    <Highlighter />
                    {t("reader.selection.highlightTitle")}
                  </Button>
                  {selectedMarks.length === 0 && (
                    <span
                      className="reader-mark-colors reader-quick-colors"
                      role="group"
                      aria-label={t("reader.selection.quickColorsAria")}
                    >
                      {getHighlightColors().map(([color, label]) => (
                        <Button
                          unstyled
                          key={color}
                          aria-label={t("reader.selection.highlightWithColor", {
                            color: label,
                          })}
                          title={t("reader.selection.highlightWithColor", {
                            color: label,
                          })}
                          aria-pressed={defaultColor === color}
                          data-color={color}
                          disabled={busy}
                          onClick={() => {
                            setHighlightColor(color);
                            const { sourceId, sectionId, start, end } =
                              selected;
                            void addMark(
                              { sourceId, sectionId, start, end },
                              "highlight",
                              "",
                              color,
                            );
                          }}
                        >
                          <span />
                        </Button>
                      ))}
                    </span>
                  )}
                </div>
              )}
              {!selectedMarks.some((m) => m.kind === "note" || m.note) && (
                <Button
                  unstyled
                  disabled={busy}
                  title={t("reader.selection.addNoteTitle")}
                  aria-label={t("reader.selection.annotateSelectionAria")}
                  onClick={() => {
                    const { sourceId, sectionId, start, end } = selected;
                    setNote({
                      sourceId,
                      sectionId,
                      start,
                      end,
                      anchor: {
                        x: selected.x,
                        y: selected.y,
                        ...(selected.rect ? { rect: selected.rect } : {}),
                      },
                    });
                  }}
                >
                  <StickyNote />
                  {t("reader.selection.noteLabel")}
                </Button>
              )}
              <Button
                unstyled
                aria-label={t("reader.selection.discussAria")}
                onClick={discussSelection}
              >
                <MessageCircle />
                {t("reader.selection.discuss")}
              </Button>
              <Button
                unstyled
                aria-label={t("reader.selection.addToChatAria")}
                title={t("reader.selection.addToChatAria")}
                onClick={() => ask("")}
              >
                <MessageSquarePlus />
                {t("reader.selection.addToChat")}
              </Button>
              {section && (
                <Button
                  unstyled
                  title={t("reader.selection.copyTitle")}
                  onClick={() => {
                    const snippet = section.text.slice(
                      selected.start,
                      selected.end,
                    );
                    void copyText(snippet)
                      .then(() => onNotice(t("reader.feedback.copied")))
                      .catch(() => onNotice(t("reader.feedback.copyFailed")));
                    setSelectionMenuOpen(false);
                  }}
                >
                  <Copy />
                  {t("reader.selection.copy")}
                </Button>
              )}
            </div>
            <div className="reader-selection-row reader-selection-ai-row">
              <Sparkles
                className="reader-selection-ai-icon"
                aria-hidden="true"
              />
              <Button
                unstyled
                title={t("reader.selection.aiExplainTitle")}
                onClick={() => ask(t("reader.selection.aiExplainPrompt"))}
              >
                {t("reader.selection.aiExplain")}
              </Button>
              <Button
                unstyled
                onClick={() => ask(t("reader.selection.aiTermsPrompt"))}
              >
                {t("reader.selection.aiTerms")}
              </Button>
              <Button
                unstyled
                onClick={() => ask(t("reader.selection.aiContextPrompt"))}
              >
                {t("reader.selection.aiContext")}
              </Button>
            </div>
          </ReadingSelection>,
          document.body,
        )}
      {note && section && (
        <NoteDialog
          quote={section.text.slice(note.start, note.end)}
          anchor={note.anchor}
          initialColor={defaultColor}
          busy={busy}
          onClose={() => setNote(null)}
          onSave={(body, color) => {
            if (color) setHighlightColor(color);
            void addMark(
              {
                sourceId: note.sourceId,
                sectionId: note.sectionId,
                start: note.start,
                end: note.end,
              },
              "note",
              body,
              color ?? defaultColor,
            );
          }}
        />
      )}
      {editing && (
        <NoteDialog
          key={editing.id}
          quote={editing.quote}
          anchor={editing.anchor}
          initial={editing.note}
          initialColor={editing.color}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(body) => void changeMark(editing, "mark-update", body)}
        />
      )}
    </section>
  );
}

function ReadingSelection({
  x,
  y,
  rect,
  children,
  onClose,
}: {
  x: number;
  y: number;
  rect?: DOMRect;
  children: ReactNode;
  onClose: () => void;
}) {
  useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const initialTop = rect ? rect.top - bounds.height - 8 : y - bounds.height - 8;
    const clampedTop =
      initialTop >= 12 ? initialTop : rect ? rect.bottom + 8 : y;
    element.style.left = `${Math.max(12, Math.min(x, innerWidth - bounds.width - 12))}px`;
    element.style.top = `${Math.max(12, Math.min(clampedTop, innerHeight - bounds.height - 12))}px`;
    return observeTextPopover(element, () => {
      void positionTextPopover(
        element,
        { x, y, ...(rect ? { rect } : {}) },
        "top-start",
      );
    });
  }, [x, y, rect]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) close.current();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return (
    <PopoverSurface
      ref={ref}
      className="reader-selection"
      role="toolbar"
      aria-label={t("reader.selection.toolbarAria")}
      onMouseDown={(event) => event.preventDefault()}
    >
      {children}
    </PopoverSurface>
  );
}

function NoteDialog({
  quote,
  anchor,
  initial = "",
  initialColor = "yellow",
  busy,
  onClose,
  onSave,
}: {
  quote: string;
  anchor?: { x: number; y: number; rect?: DOMRect };
  initial?: string;
  initialColor?: ReadingMark["color"];
  busy: boolean;
  onClose: () => void;
  onSave: (body: string, color?: ReadingMark["color"]) => void;
}) {
  useLocale();
  const panelRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [body, setBody] = useState(initial);
  const [color, setColor] = useState<ReadingMark["color"]>(initialColor);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const timer = window.setTimeout(() => input.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) {
        closeRef.current();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const fallbackAnchor = anchor ?? {
      x: Math.max(16, Math.round(innerWidth / 2 - 160)),
      y: Math.max(16, Math.round(innerHeight / 2 - 90)),
    };
    return observeTextPopover(el, () => {
      void positionTextPopover(el, fallbackAnchor, "bottom-start");
    });
  }, [anchor]);

  return createPortal(
    <PopoverSurface
      ref={panelRef}
      className="doc-mark-popover reader-note-popover"
      role="dialog"
      aria-labelledby="reader-note-title"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <form
        className="flex flex-col gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (body.trim()) onSave(body, initial ? undefined : color);
        }}
      >
        <div className="doc-mark-popover-header">
          <span id="reader-note-title" className="doc-mark-popover-title">
            {initial
              ? t("reader.noteDialog.editTitle")
              : t("reader.noteDialog.addTitle")}
          </span>
          <div className="doc-mark-popover-header-tools">
            {!initial && (
              <>
                <div
                  className="doc-mark-color-row"
                  role="group"
                  aria-label={t("reader.noteDialog.colorGroupAria")}
                >
                  {getHighlightColors().map(([c, label]) => (
                    <Button
                      key={c}
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="doc-mark-color-dot-btn rounded-full p-0"
                      aria-label={t("reader.noteDialog.colorOptionAria", {
                        color: label,
                      })}
                      title={label}
                      aria-pressed={color === c}
                      data-color={c}
                      disabled={busy}
                      onClick={() => setColor(c)}
                    >
                      <span
                        className="selection-color-dot"
                        data-color={c}
                        aria-hidden="true"
                      />
                    </Button>
                  ))}
                </div>
                <span className="doc-mark-header-divider" aria-hidden="true" />
              </>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="doc-mark-close-btn"
              aria-label={t("reader.noteDialog.closeAria")}
              disabled={busy}
              onClick={onClose}
            >
              <X size={13} aria-hidden="true" />
            </Button>
          </div>
        </div>
        <div className="doc-mark-popover-quote" data-color={color} title={quote}>
          <span className="doc-mark-popover-quote-text">{quote}</span>
        </div>
        <div className="doc-mark-note-input-row">
          <Input
            ref={input}
            unstyled
            className="doc-mark-note-input"
            aria-label={t("reader.noteDialog.inputAria")}
            placeholder={t("reader.noteDialog.placeholder")}
            maxLength={8000}
            value={body}
            disabled={busy}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                if (body.trim()) onSave(body, initial ? undefined : color);
              }
            }}
          />
        </div>
        <div className="doc-mark-popover-footer">
          <span />
          <div className="doc-mark-popover-actions">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="doc-mark-cancel-btn"
              disabled={busy}
              onClick={onClose}
            >
              {t("reader.noteDialog.cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="xs"
              className="doc-mark-save-btn"
              disabled={busy || !body.trim()}
            >
              {busy
                ? t("reader.noteDialog.saving")
                : t("reader.noteDialog.save")}
            </Button>
          </div>
        </div>
      </form>
    </PopoverSurface>,
    document.body,
  );
}
