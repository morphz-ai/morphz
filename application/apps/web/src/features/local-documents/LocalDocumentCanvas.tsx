import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { hasPrimaryShortcutModifier } from "../../keyboard-shortcuts.js";
import {
  AlertTriangle,
  Check,
  Code2,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileCode2,
  FileText,
  FolderOpen,
  HardDrive,
  Highlighter,
  Image as ImageIcon,
  LoaderCircle,
  MoreHorizontal,
  PenLine,
  Pin,
  PinOff,
  RefreshCw,
  Save,
  Star,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import type {
  LocalDocumentOpenResult,
  LocalDocumentRecord,
} from "../../../../../packages/core/src/local-documents.js";
import type { TextQuoteSource } from "../../../../../packages/core/src/text-quotes.js";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import { SafeMarkdown } from "../../SafeMarkdown.js";
import { SelectionActions } from "../../SelectionActions.js";
import { DocumentMarksBar } from "../content/DocumentMarksBar.js";
import { RichMarkdownEditor } from "../content/RichMarkdownEditor.js";
import { computeLineDiff } from "../../conflict-diff.js";
import { formatContentBytes } from "../../content-catalog.js";
import { copyText } from "../../clipboard-text.js";
import { highlightCode } from "../../code-highlight.js";
import { useTextQuotes } from "../../TextQuotes.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Textarea,
} from "../../components/ui/index.js";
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
import {
  LocalHtmlPreview,
  type HtmlSelectionPayload,
  type LocalHtmlPreviewHandle,
} from "./LocalHtmlPreview.js";
import { useLocalDocumentMarks } from "./useLocalDocumentMarks.js";

const PdfAttachment = lazy(() =>
  import("../../PdfReader.js").then((m) => ({ default: m.PdfAttachment })),
);

const MAX_TAG_LENGTH = 40;
const MAX_TAGS_PER_ITEM = 20;

function normalizeTagLabel(raw: string): string {
  return raw.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, MAX_TAG_LENGTH);
}

function sameTagList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fileKindIcon(fileKind: LocalDocumentRecord["fileKind"]) {
  switch (fileKind) {
    case "markdown":
    case "text":
      return FileText;
    case "code":
    case "html":
      return FileCode2;
    case "image":
      return ImageIcon;
    case "directory":
      return FolderOpen;
    default:
      return FileIcon;
  }
}

export function LocalDocumentCanvas({
  initialResult,
  localDocId,
  identityKey,
  projectId,
  workspace,
  getGeneration,
  localDocumentsRevision = 0,
  toolbarTarget,
  embedded = false,
  onNotice,
  onOpenArtifact,
  onPromoted,
  onRecordUpdated,
  onRemovedFromLibrary,
}: {
  initialResult?: LocalDocumentOpenResult | null;
  localDocId: string;
  identityKey: string;
  projectId: string;
  workspace: Workspace;
  getGeneration: () => string | undefined;
  localDocumentsRevision?: number;
  toolbarTarget?: HTMLElement | null;
  embedded?: boolean;
  onNotice: (text: string) => void;
  onOpenArtifact: (id: string, revision?: number) => void;
  onPromoted?: (artifactId: string, projectId: string) => void;
  onRecordUpdated?: (record: LocalDocumentRecord) => void;
  onRemovedFromLibrary?: (localDocId: string) => void;
}) {
  useLocale();
  const client: LocalDocumentsClient = useMemo(
    () => createLocalDocumentsClient(getGeneration),
    [getGeneration],
  );
  const textQuotes = useTextQuotes();

  const [result, setResult] = useState<LocalDocumentOpenResult | null>(() =>
    initialResult?.document.localDocId === localDocId ? initialResult : null,
  );
  const [loading, setLoading] = useState(
    !initialResult || initialResult.document.localDocId !== localDocId,
  );
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [baseSha256, setBaseSha256] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [diskChangedWhileEditing, setDiskChangedWhileEditing] = useState(false);
  const [conflict, setConflict] = useState<{
    currentText: string;
    currentSha256: string;
  } | null>(null);
  const [htmlMode, setHtmlMode] = useState<"preview" | "source">("preview");
  const [htmlReloadKey, setHtmlReloadKey] = useState(0);
  const [htmlSelection, setHtmlSelection] =
    useState<HtmlSelectionPayload | null>(null);
  const [pendingQuote, setPendingQuote] = useState<{
    text: string;
    start?: number;
    end?: number;
    prefix?: string;
    suffix?: string;
  } | null>(null);
  const [candidateDismissed, setCandidateDismissed] = useState(false);
  const [tagDialogOpen, setTagDialogOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [tagDraft, setTagDraft] = useState<string[]>([]);
  const [tagSuggestions, setTagSuggestions] = useState<string[]>([]);
  const [tagSaving, setTagSaving] = useState(false);
  const [promoting, setPromoting] = useState(false);

  const bodyRef = useRef<HTMLDivElement>(null);
  const marksSectionRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const htmlPreviewRef = useRef<LocalHtmlPreviewHandle>(null);
  const lastWatchSeqRef = useRef(0);
  const loadSeqRef = useRef(0);
  const reboundNotifiedRef = useRef<string | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const baseShaRef = useRef(baseSha256);
  baseShaRef.current = baseSha256;

  // Clear state strictly when identity/document changes.
  useEffect(() => {
    setEditing(false);
    setDiskChangedWhileEditing(false);
    setConflict(null);
    setPendingQuote(null);
    setHtmlSelection(null);
    setCandidateDismissed(false);
    setHtmlMode("preview");
    setTagDialogOpen(false);
    lastWatchSeqRef.current = 0;
  }, [identityKey, localDocId]);

  const loadDocument = useCallback(
    async (opts: { preserveScroll?: boolean; toastOnReload?: boolean } = {}) => {
      if (!localDocId) return;
      const seq = ++loadSeqRef.current;
      const prevScroll = scrollContainerRef.current?.scrollTop ?? 0;
      if (!opts.preserveScroll) setLoading(true);
      setLoadError("");
      try {
        const opened = await client.openById(localDocId);
        if (seq !== loadSeqRef.current) return;
        setResult(opened);
        onRecordUpdated?.(opened.document);
        if (opened.content?.text !== undefined) {
          setBaseSha256(opened.content.sha256);
        }
        if (opts.preserveScroll && scrollContainerRef.current) {
          requestAnimationFrame(() => {
            if (scrollContainerRef.current) {
              scrollContainerRef.current.scrollTop = prevScroll;
            }
          });
        }
        if (opts.toastOnReload) {
          onNotice(t("localDocs.notice.reloadedFromDisk"));
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setLoadError(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [client, localDocId, onNotice, onRecordUpdated],
  );

  // Sync initialResult or fetch when opening by localDocId.
  useEffect(() => {
    if (initialResult?.document.localDocId === localDocId) {
      setResult(initialResult);
      setBaseSha256(initialResult.content?.sha256 ?? null);
      setLoading(false);
      setLoadError("");
      if (
        (initialResult.reboundVia === "sha256" ||
          initialResult.reboundVia === "fs-id") &&
        initialResult.document.markCount > 0 &&
        reboundNotifiedRef.current !== localDocId
      ) {
        reboundNotifiedRef.current = localDocId;
        onNotice(
          t("localDocs.notice.reboundAuto", {
            count: initialResult.document.markCount,
          }),
        );
      }
      return;
    }
    void loadDocument();
  }, [identityKey, initialResult, loadDocument, localDocId, onNotice]);

  // Scroll marks section into view when the user opens a pending highlight note.
  useEffect(() => {
    if (!pendingQuote) return;
    requestAnimationFrame(() => {
      marksSectionRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    });
  }, [pendingQuote]);

  // Demand-driven single-file disk watcher.
  useEffect(() => {
    if (!localDocId || !result?.document || result.document.entryKind !== "file") {
      return;
    }
    const subId = `canvas-${crypto.randomUUID()}`;
    void client.watch(subId, localDocId).catch(() => {});
    return () => {
      void client.unwatch(subId).catch(() => {});
    };
  }, [
    client,
    identityKey,
    localDocId,
    result?.document?.localDocId,
    result?.document?.lastKnownPath,
    result?.document?.entryKind,
  ]);

  // React to domain invalidations pushed from backend watcher events.
  useEffect(() => {
    if (localDocumentsRevision === 0 || !localDocId) return;
    let cancelled = false;
    void client
      .events(lastWatchSeqRef.current)
      .then(({ latestSeq, truncated, events }) => {
        if (cancelled) return;
        lastWatchSeqRef.current = latestSeq;
        if (truncated) {
          if (editingRef.current) {
            setDiskChangedWhileEditing(true);
            return;
          }
          setHtmlReloadKey((k) => k + 1);
          void loadDocument({ preserveScroll: true });
          return;
        }
        // Take the LATEST matching event (not the first) so a delete+recreate
        // pair never leaves the canvas stuck in a stale detached state.
        let latestHit = null;
        for (const ev of events) {
          if (ev.localDocId === localDocId) latestHit = ev;
        }
        if (!latestHit) return;
        if (
          latestHit.sha256 &&
          latestHit.sha256 === baseShaRef.current &&
          !latestHit.detached
        ) {
          return;
        }
        if (editingRef.current) {
          setDiskChangedWhileEditing(true);
          return;
        }
        setHtmlReloadKey((k) => k + 1);
        void loadDocument({
          preserveScroll: true,
          toastOnReload: !latestHit.detached,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, loadDocument, localDocId, localDocumentsRevision]);

  const doc = result?.document ?? null;
  const content = result?.content ?? null;
  const bodyText = content?.text ?? "";
  const isDir = doc?.entryKind === "directory";

  const quoteSourceValue = useMemo<TextQuoteSource | null>(() => {
    if (!doc) return null;
    return {
      kind: "local-file",
      projectId: doc.projectId || projectId,
      title: doc.title,
      localDocId: doc.localDocId,
      filePath: doc.lastKnownPath,
      ...(doc.lastSha256 ? { contentSha256: doc.lastSha256 } : {}),
    };
  }, [doc, projectId]);

  const marksApi = useLocalDocumentMarks({
    client,
    localDocId: doc?.localDocId ?? "",
    bodyText,
    baseSha256: doc?.lastSha256 ?? null,
    rootRef: bodyRef,
    enabled:
      Boolean(doc) &&
      !editing &&
      !doc?.detached &&
      (doc?.fileKind === "markdown" ||
        doc?.fileKind === "text" ||
        doc?.fileKind === "code" ||
        (doc?.fileKind === "html" && htmlMode === "source")),
    onMarksChanged: (delta) => {
      if (!doc) return;
      const updated: LocalDocumentRecord = {
        ...doc,
        markCount: Math.max(0, doc.markCount + delta),
        inLibrary: delta > 0 ? true : doc.inLibrary,
      };
      setResult((prev) => (prev ? { ...prev, document: updated } : prev));
      onRecordUpdated?.(updated);
    },
  });

  const canEdit = Boolean(
    doc &&
      content &&
      !doc.detached &&
      content.editable &&
      !content.truncated &&
      (doc.fileKind === "markdown" ||
        doc.fileKind === "text" ||
        doc.fileKind === "code" ||
        (doc.fileKind === "html" && htmlMode === "source")),
  );

  const canPromote = Boolean(
    doc &&
      !doc.detached &&
      ["markdown", "text", "code", "html", "pdf"].includes(doc.fileKind),
  );

  const startEditing = () => {
    if (!content || content.text === undefined) return;
    setDraftText(content.text);
    setBaseSha256(content.sha256);
    setDiskChangedWhileEditing(false);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    setDiskChangedWhileEditing(false);
    setConflict(null);
  };

  const saveEdits = useCallback(
    async (force = false) => {
      if (!doc || saving) return;
      if (!baseSha256) {
        onNotice(t("localDocs.errors.reloadBeforeSave"));
        return;
      }
      setSaving(true);
      try {
        const res = await client.write({
          localDocId: doc.localDocId,
          content: draftText,
          expectedSha256: baseSha256,
          force,
        });
        if (res.status === "conflict") {
          setConflict({
            currentText: res.currentText,
            currentSha256: res.currentSha256,
          });
          return;
        }
        setConflict(null);
        setDiskChangedWhileEditing(false);
        setEditing(false);
        setBaseSha256(res.sha256);
        setResult((prev) =>
          prev
            ? {
                ...prev,
                document: res.document,
                content: prev.content
                  ? {
                      ...prev.content,
                      text: draftText,
                      sha256: res.sha256,
                      mtimeMs: res.mtimeMs,
                    }
                  : prev.content,
              }
            : prev,
        );
        setHtmlReloadKey((k) => k + 1);
        onRecordUpdated?.(res.document);
        onNotice(t("localDocs.actions.saved"));
      } catch (err) {
        onNotice(
          err instanceof Error ? err.message : t("localDocs.errors.saveFailed"),
        );
      } finally {
        setSaving(false);
      }
    },
    [baseSha256, client, doc, draftText, onNotice, onRecordUpdated, saving],
  );

  // Cmd/Ctrl+S inside editing mode saves directly to disk with conflict check.
  useEffect(() => {
    if (!editing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        hasPrimaryShortcutModifier(event) &&
        event.key.toLowerCase() === "s"
      ) {
        event.preventDefault();
        void saveEdits(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, saveEdits]);

  const handleToggleFlag = async (field: "starred" | "pinned") => {
    if (!doc) return;
    try {
      const updated = await client.update({
        localDocId: doc.localDocId,
        [field]: !doc[field],
      });
      setResult((prev) => (prev ? { ...prev, document: updated } : prev));
      onRecordUpdated?.(updated);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.requestFailed"),
      );
    }
  };

  const handlePromote = async () => {
    if (!doc || promoting) return;
    setPromoting(true);
    try {
      const res = await client.promote({
        localDocId: doc.localDocId,
        projectId: doc.projectId || projectId,
        title: doc.title,
        copyMarks: true,
      });
      onNotice(
        res.copiedMarks > 0
          ? t("localDocs.actions.promotedWithMarks", { count: res.copiedMarks })
          : t("localDocs.actions.promoted"),
      );
      onPromoted?.(res.artifactId, res.projectId);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.requestFailed"),
      );
    } finally {
      setPromoting(false);
    }
  };

  const handleRemoveFromLibrary = async () => {
    if (!doc) return;
    try {
      const updated = await client.removeFromLibrary(doc.localDocId);
      setResult((prev) => (prev ? { ...prev, document: updated } : prev));
      onRecordUpdated?.(updated);
      onRemovedFromLibrary?.(doc.localDocId);
      onNotice(t("localDocs.actions.removedFromLibrary"));
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.requestFailed"),
      );
    }
  };

  const handleRebindChoose = async () => {
    if (!doc) return;
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      const rebound = await api.rebindChoose(doc.localDocId);
      if (!rebound) return;
      setResult(rebound);
      setBaseSha256(rebound.content?.sha256 ?? null);
      setHtmlReloadKey((k) => k + 1);
      onRecordUpdated?.(rebound.document);
      onNotice(t("localDocs.notice.reboundManual"));
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
      );
    }
  };

  const handleConfirmCandidate = async () => {
    if (!doc || !result?.rebindCandidate) return;
    try {
      const rebound = await client.rebindConfirm({
        targetLocalDocId: result.rebindCandidate.localDocId,
        ephemeralLocalDocId: doc.localDocId,
      });
      setResult(rebound);
      setBaseSha256(rebound.content?.sha256 ?? null);
      setHtmlReloadKey((k) => k + 1);
      setCandidateDismissed(true);
      onRecordUpdated?.(rebound.document);
      onNotice(t("localDocs.notice.reboundManual"));
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.requestFailed"),
      );
    }
  };

  const handleReveal = async () => {
    if (!doc) return;
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      await api.revealInFileManager(doc.lastKnownPath, isDir);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
      );
    }
  };

  const handleOpenDefault = async () => {
    if (!doc) return;
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    try {
      await api.openWithDefaultApp(doc.lastKnownPath);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.cannotOpenPath"),
      );
    }
  };

  const handleCopyPath = async () => {
    if (!doc) return;
    try {
      await copyText(doc.lastKnownPath);
      onNotice(t("localDocs.actions.pathCopied"));
    } catch {
      onNotice(t("localDocs.errors.requestFailed"));
    }
  };

  const handleMoreMenu = async () => {
    if (!doc) return;
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    const choice = await api.showContextMenu({
      path: doc.lastKnownPath,
      isDirectory: isDir,
      canOpenInMorphz: false,
      canOpenDefault: !isDir && !doc.detached,
      canPromote,
      inLibrary: doc.inLibrary,
      isDetached: doc.detached,
      locale: currentMenuLocale(),
    });
    if (choice === "reveal") await handleReveal();
    else if (choice === "open-default") await handleOpenDefault();
    else if (choice === "copy-path") await handleCopyPath();
    else if (choice === "promote") await handlePromote();
    else if (choice === "remove-from-library") await handleRemoveFromLibrary();
    else if (choice === "rebind") await handleRebindChoose();
  };

  const openTagDialog = async () => {
    if (!doc) return;
    setTagDraft([...doc.tags]);
    setTagInput("");
    setTagDialogOpen(true);
    try {
      const res = await client.listTags();
      setTagSuggestions(res.tags);
    } catch {
      setTagSuggestions([]);
    }
  };

  const addDraftTag = (raw: string) => {
    const next = normalizeTagLabel(raw);
    if (!next || tagDraft.length >= MAX_TAGS_PER_ITEM) return;
    if (!tagDraft.some((item) => item.toLowerCase() === next.toLowerCase())) {
      setTagDraft((prev) => [...prev, next]);
    }
    setTagInput("");
  };

  const saveTags = async () => {
    if (!doc || tagSaving) return;
    const pending = normalizeTagLabel(tagInput);
    const merged =
      pending &&
      tagDraft.length < MAX_TAGS_PER_ITEM &&
      !tagDraft.some((item) => item.toLowerCase() === pending.toLowerCase())
        ? [...tagDraft, pending]
        : tagDraft;
    setTagSaving(true);
    try {
      const updated = await client.setTags(doc.localDocId, merged);
      setResult((prev) => (prev ? { ...prev, document: updated } : prev));
      onRecordUpdated?.(updated);
      setTagDialogOpen(false);
    } catch (err) {
      onNotice(
        err instanceof Error ? err.message : t("localDocs.errors.requestFailed"),
      );
    } finally {
      setTagSaving(false);
    }
  };

  const tagsDirty = Boolean(
    doc &&
      (!sameTagList(tagDraft, doc.tags) || Boolean(normalizeTagLabel(tagInput))),
  );

  const captureQuoteSelectionForMark = (
    text: string,
    anchor?: { start?: number; end?: number; prefix?: string; suffix?: string },
  ) => {
    const clean = text.trim();
    if (!clean) return;
    const idx = bodyText.indexOf(clean);
    setPendingQuote({
      text: clean,
      start: anchor?.start ?? (idx >= 0 ? idx : 0),
      end: anchor?.end ?? (idx >= 0 ? idx + clean.length : clean.length),
      prefix:
        anchor?.prefix ??
        (idx >= 0 ? bodyText.slice(Math.max(0, idx - 60), idx) : ""),
      suffix:
        anchor?.suffix ??
        (idx >= 0
          ? bodyText.slice(idx + clean.length, idx + clean.length + 60)
          : ""),
    });
  };

  const handleHtmlSelection = (
    sel: HtmlSelectionPayload,
    screenPoint: { x: number; y: number },
  ) => {
    setHtmlSelection(sel);
    if (!quoteSourceValue) return;
    textQuotes?.offer({
      quote: {
        id: crypto.randomUUID(),
        source: quoteSourceValue,
        text: sel.text,
        comment: "",
        anchor: {
          start: sel.start,
          end: sel.end,
          prefix: sel.prefix.slice(0, 80),
          suffix: sel.suffix.slice(0, 80),
        },
      },
      point: { x: screenPoint.x, y: screenPoint.y },
    });
  };

  // Use Morphz's native highlightCode tokens rendered safely as JSX (never dangerouslySetInnerHTML).
  const codeTokens = useMemo(() => {
    if (!content?.text || !doc) return [];
    if (
      doc.fileKind !== "code" &&
      doc.fileKind !== "text" &&
      doc.fileKind !== "html"
    ) {
      return [];
    }
    return highlightCode(content.text, content.language ?? doc.fileKind);
  }, [content?.language, content?.text, doc]);

  const conflictDiff = useMemo(() => {
    if (!conflict) return null;
    return computeLineDiff(conflict.currentText, draftText);
  }, [conflict, draftText]);

  const Icon = doc ? fileKindIcon(doc.fileKind) : FileIcon;
  const filteredTagSuggestions = useMemo(() => {
    const needle = tagInput.trim().toLowerCase();
    return tagSuggestions
      .filter((s) => !tagDraft.some((d) => d.toLowerCase() === s.toLowerCase()))
      .filter((s) => !needle || s.toLowerCase().includes(needle))
      .slice(0, 12);
  }, [tagDraft, tagInput, tagSuggestions]);

  const showToolbarTitle = !(toolbarTarget && !embedded);
  const toolbarContent = doc && (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {showToolbarTitle && (
          <>
            <Icon className="h-4 w-4 shrink-0 text-ink-secondary" aria-hidden="true" />
            <span className="truncate text-sm font-medium text-ink">
              {doc.title}
            </span>
          </>
        )}
        <Badge variant="outline" className="shrink-0 gap-1 text-[11px]">
          <HardDrive className="h-3 w-3" aria-hidden="true" />
          {isDir
            ? t("localDocs.badge.localDirectory")
            : t("localDocs.badge.localFile")}
        </Badge>
        {content?.truncated && (
          <Badge
            variant="warning"
            className="shrink-0 text-[11px]"
            title={t("localDocs.badge.truncatedHint")}
          >
            {t("localDocs.badge.truncated")}
          </Badge>
        )}
        <Button
          variant="ghost"
          size="sm"
          type="button"
          className="hidden h-auto min-w-0 truncate px-1 py-0 text-xs font-normal text-ink-tertiary hover:bg-transparent hover:text-ink-secondary md:inline"
          title={doc.lastKnownPath}
          onClick={() => void handleCopyPath()}
          onContextMenu={(e) => {
            e.preventDefault();
            void handleMoreMenu();
          }}
        >
          {shortenLocalPath(doc.lastKnownPath)}
        </Button>
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {doc.fileKind === "html" && !doc.detached && !editing && (
          <>
            {htmlMode === "preview" && htmlSelection && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() =>
                  captureQuoteSelectionForMark(htmlSelection.text, htmlSelection)
                }
              >
                <Highlighter className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("common_a.selection.annotate")}
              </Button>
            )}
            <div
              className="mr-1 inline-flex rounded-md border border-border bg-surface-subtle p-0.5"
              role="group"
            >
              <Button
                type="button"
                size="sm"
                variant={htmlMode === "preview" ? "secondary" : "ghost"}
                className="h-6 px-2 text-xs"
                onClick={() => setHtmlMode("preview")}
              >
                <Eye className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("localDocs.actions.preview")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={htmlMode === "source" ? "secondary" : "ghost"}
                className="h-6 px-2 text-xs"
                onClick={() => setHtmlMode("source")}
              >
                <Code2 className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("localDocs.actions.source")}
              </Button>
            </div>
          </>
        )}

        {editing ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={cancelEditing}
            >
              {t("localDocs.actions.cancelEdit")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={saving}
              onClick={() => void saveEdits(false)}
            >
              {saving ? (
                <LoaderCircle className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
              )}
              {saving ? t("localDocs.actions.saving") : t("localDocs.actions.save")}
            </Button>
          </>
        ) : (
          <>
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={startEditing}
              >
                <PenLine className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("localDocs.actions.edit")}
              </Button>
            )}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t("localDocs.actions.tags")}
              title={t("localDocs.actions.tags")}
              onClick={() => void openTagDialog()}
            >
              <Tag className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={
                doc.pinned
                  ? t("localDocs.actions.unpin")
                  : t("localDocs.actions.pin")
              }
              title={
                doc.pinned
                  ? t("localDocs.actions.unpin")
                  : t("localDocs.actions.pin")
              }
              onClick={() => void handleToggleFlag("pinned")}
            >
              {doc.pinned ? (
                <PinOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Pin className="h-4 w-4" aria-hidden="true" />
              )}
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={
                doc.starred
                  ? t("localDocs.actions.unstar")
                  : t("localDocs.actions.star")
              }
              title={
                doc.starred
                  ? t("localDocs.actions.unstar")
                  : t("localDocs.actions.star")
              }
              onClick={() => void handleToggleFlag("starred")}
            >
              <Star
                className={
                  doc.starred ? "h-4 w-4 fill-current text-warning" : "h-4 w-4"
                }
                aria-hidden="true"
              />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={fileManagerActionLabel(isDir)}
              title={fileManagerActionLabel(isDir)}
              onClick={() => void handleReveal()}
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t("localDocs.actions.more")}
              title={t("localDocs.actions.more")}
              onClick={() => void handleMoreMenu()}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
    </div>
  );

  if (loading && !doc) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-ink-secondary">
        <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
        <span>{t("library.common.loading")}</span>
      </div>
    );
  }

  if (loadError && !doc) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <AlertTriangle className="h-6 w-6 text-warning" aria-hidden="true" />
        <p className="max-w-md text-sm text-ink-secondary">{loadError}</p>
        <Button type="button" size="sm" variant="secondary" onClick={() => void loadDocument()}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          {t("localDocs.actions.reload")}
        </Button>
      </div>
    );
  }

  if (!doc) return null;

  const renderOrphanedSection = () => {
    if (marksApi.orphanedMarks.length === 0) return null;
    return (
      <section className="mt-6 rounded-lg border border-border bg-surface-subtle p-4">
        <div className="mb-3 flex items-center gap-1.5 text-xs font-medium text-ink-secondary">
          <Highlighter className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {doc.detached
              ? t("localDocs.notice.detachedMarksTitle")
              : t("localDocs.notice.orphanedSection")}
          </span>
          <span className="text-ink-tertiary">
            ({marksApi.orphanedMarks.length})
          </span>
        </div>
        <ul className="space-y-2.5">
          {marksApi.orphanedMarks.map(({ mark, readingMark }) => (
            <li
              key={mark.id}
              className="rounded-md border border-border bg-surface px-3 py-2 text-sm"
            >
              <blockquote className="border-l-2 border-warning pl-2.5 text-ink-secondary">
                {mark.quote}
              </blockquote>
              {mark.note.trim() && (
                <p className="mt-1.5 text-xs text-ink">{mark.note}</p>
              )}
              <div className="mt-1.5 flex items-center justify-end gap-1">
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("library.common.remove")}
                  title={t("library.common.remove")}
                  onClick={() => void marksApi.removeMark(readingMark)}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </section>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface">
      {toolbarTarget && !embedded ? (
        createPortal(toolbarContent, toolbarTarget)
      ) : (
        <div
          className={
            "flex shrink-0 items-center border-b border-border px-3 " +
            (embedded ? "h-9" : "h-11")
          }
        >
          {toolbarContent}
        </div>
      )}

      {/* L4 similarity confirmation banner */}
      {result?.rebindCandidate && !candidateDismissed && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-4 py-2 text-xs text-ink"
          role="status"
        >
          <span>
            {t("localDocs.notice.rebindCandidate", {
              title: result.rebindCandidate.title,
              count: result.rebindCandidate.markCount,
            })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => void handleConfirmCandidate()}
            >
              {t("localDocs.actions.rebindConfirm")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setCandidateDismissed(true)}
            >
              {t("localDocs.actions.dismiss")}
            </Button>
          </div>
        </div>
      )}

      {/* External disk change banner while user is editing */}
      {editing && diskChangedWhileEditing && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-xs text-ink"
          role="status"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
            {t("localDocs.notice.diskChangedWhileEditing")}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setEditing(false);
                setDiskChangedWhileEditing(false);
                void loadDocument();
              }}
            >
              {t("localDocs.notice.loadDiskVersion")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setDiskChangedWhileEditing(false)}
            >
              {t("localDocs.notice.keepEditing")}
            </Button>
          </div>
        </div>
      )}

      {/* Detached recovery banner */}
      {doc.detached && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface-subtle px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-ink">
              {isDir
                ? t("localDocs.notice.detachedDirectoryTitle")
                : t("localDocs.notice.detachedTitle")}
            </div>
            <div className="mt-0.5 truncate text-xs text-ink-secondary">
              {t("localDocs.notice.detachedDesc", { path: doc.lastKnownPath })}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => void handleRebindChoose()}
          >
            <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {isDir
              ? t("localDocs.actions.rebindDirectory")
              : t("localDocs.actions.rebind")}
          </Button>
        </div>
      )}

      {/* Tags strip when tags exist */}
      {doc.tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-1.5">
          {doc.tags.map((tag) => (
            <Badge key={tag} variant="outline" className="text-[11px]">
              {tag}
            </Badge>
          ))}
        </div>
      )}

      {/* Main content area */}
      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto">
        {!doc.detached && doc.fileKind === "html" && htmlMode === "preview" && !editing ? (
          <div className="flex h-full min-h-[420px] flex-col">
            <div className="min-h-0 flex-1">
              <LocalHtmlPreview
                ref={htmlPreviewRef}
                localDocId={doc.localDocId}
                identityKey={identityKey}
                title={doc.title}
                reloadKey={htmlReloadKey}
                fallbackHtml={content?.text}
                onSelect={handleHtmlSelection}
                onClearSelection={() => setHtmlSelection(null)}
              />
            </div>
            {(marksApi.marks.length > 0 ||
              pendingQuote ||
              marksApi.undoMark ||
              marksApi.error) && (
              <div
                ref={marksSectionRef}
                className="max-h-56 shrink-0 overflow-y-auto border-t border-border bg-surface px-4 py-2"
              >
                {marksApi.activeMarks.length > 0 ||
                pendingQuote ||
                marksApi.undoMark ||
                marksApi.error ? (
                  <DocumentMarksBar
                    pendingQuote={pendingQuote?.text ?? null}
                    marks={marksApi.activeMarks}
                    loading={marksApi.loading}
                    busy={marksApi.busy}
                    error={marksApi.error}
                    undoMark={marksApi.undoMark}
                    online={true}
                    onAdd={(quote, color, note) =>
                      marksApi.addMark(
                        quote,
                        color,
                        note,
                        pendingQuote ?? undefined,
                      )
                    }
                    onUpdate={marksApi.updateMark}
                    onRemove={marksApi.removeMark}
                    onRestoreUndo={marksApi.restoreUndo}
                    onCancelPending={() => setPendingQuote(null)}
                    onJumpToMark={(markId) => {
                      const hit = marksApi.marks.find((m) => m.id === markId);
                      if (hit) htmlPreviewRef.current?.locateText(hit.quote);
                    }}
                  />
                ) : null}
                {renderOrphanedSection()}
              </div>
            )}
          </div>
        ) : !doc.detached && doc.fileKind === "pdf" && content?.dataBase64 ? (
          <div className="flex h-full min-h-0 flex-col">
            <Suspense
              fallback={
                <div className="flex h-48 items-center justify-center text-sm text-ink-secondary">
                  {t("library.common.loading")}
                </div>
              }
            >
              <PdfAttachment data={content.dataBase64} />
            </Suspense>
          </div>
        ) : !doc.detached && doc.fileKind === "image" && content?.dataBase64 ? (
          <div className="flex min-h-full items-center justify-center p-6">
            <img
              src={`data:${content.mimeType};base64,${content.dataBase64}`}
              alt={doc.title}
              className="max-h-[82vh] max-w-full rounded-lg border border-border object-contain shadow-small"
            />
          </div>
        ) : !doc.detached && doc.fileKind === "binary" ? (
          <div className="mx-auto flex max-w-md flex-col items-center justify-center gap-3 px-6 py-20 text-center">
            <FileIcon className="h-10 w-10 text-ink-tertiary" aria-hidden="true" />
            <div className="text-base font-medium text-ink">{doc.title}</div>
            <p className="text-sm text-ink-secondary">
              {t("localDocs.errors.binaryNoPreview")}
            </p>
            <div className="space-y-1 text-xs text-ink-tertiary">
              <div>
                {t("localDocs.notice.binarySummarySize", {
                  size: formatContentBytes(doc.sizeBytes),
                })}
              </div>
              <div className="break-all">
                {t("localDocs.notice.binarySummaryPath", {
                  path: shortenLocalPath(doc.lastKnownPath),
                })}
              </div>
            </div>
            <div className="mt-2 flex flex-wrap justify-center gap-2">
              <Button type="button" size="sm" variant="secondary" onClick={() => void handleOpenDefault()}>
                <ExternalLink className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {t("localDocs.actions.openWithDefault")}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void handleReveal()}>
                <FolderOpen className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                {fileManagerActionLabel(false)}
              </Button>
            </div>
          </div>
        ) : editing ? (
          <div className="mx-auto max-w-4xl px-6 pt-6 pb-28">
            {doc.fileKind === "markdown" ? (
              <RichMarkdownEditor
                value={draftText}
                onChange={setDraftText}
                ariaLabel={doc.title}
                documentKey={`${doc.localDocId}:${baseSha256 ?? ""}`}
                autoFocus
              />
            ) : (
              <Textarea
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                aria-label={doc.title}
                className="min-h-[68vh] w-full font-mono text-xs leading-relaxed"
                spellCheck={false}
              />
            )}
          </div>
        ) : (
          <div className="mx-auto max-w-4xl px-6 pt-6 pb-28">
            {marksApi.fuzzyCount > 0 && (
              <div className="mb-3 text-xs text-ink-tertiary">
                {t("localDocs.notice.fuzzyHint")}
              </div>
            )}

            {!doc.detached && quoteSourceValue && (
              <>
                <div
                  ref={bodyRef}
                  data-text-source={JSON.stringify(quoteSourceValue)}
                  className="relative"
                >
                  {doc.fileKind === "markdown" ? (
                    <div className="document-body">
                      <SafeMarkdown
                        state={workspace}
                        documentTitle={doc.title}
                        onOpen={onOpenArtifact}
                      >
                        {bodyText}
                      </SafeMarkdown>
                    </div>
                  ) : (
                    <div className="markdown-code-block rounded-lg border border-border bg-surface-subtle">
                      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-ink">
                        <code>
                          {codeTokens.map((tok, idx) =>
                            tok.kind === "plain" ? (
                              <Fragment key={idx}>{tok.text}</Fragment>
                            ) : (
                              <span key={idx} className={`tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            ),
                          )}
                        </code>
                      </pre>
                    </div>
                  )}
                </div>
                <SelectionActions
                  root={bodyRef}
                  showRead={false}
                  onAction={(action, text) => {
                    if (action === "annotate") {
                      captureQuoteSelectionForMark(text);
                    } else if (action === "ask" && quoteSourceValue) {
                      const sel = window.getSelection();
                      const rect =
                        sel && sel.rangeCount > 0
                          ? sel.getRangeAt(0).getBoundingClientRect()
                          : null;
                      const idx = bodyText.indexOf(text);
                      textQuotes?.comment({
                        quote: {
                          id: crypto.randomUUID(),
                          source: quoteSourceValue,
                          text,
                          comment: "",
                          ...(idx >= 0
                            ? {
                                anchor: {
                                  start: idx,
                                  end: idx + text.length,
                                  prefix: bodyText.slice(Math.max(0, idx - 60), idx),
                                  suffix: bodyText.slice(
                                    idx + text.length,
                                    idx + text.length + 60,
                                  ),
                                },
                              }
                            : {}),
                        },
                        point: {
                          x: rect ? rect.right : window.innerWidth / 2,
                          y: rect ? rect.bottom : 140,
                        },
                      });
                    }
                  }}
                  onHighlight={(text) => captureQuoteSelectionForMark(text)}
                  onQuickHighlight={(text, color, quoteSel) => {
                    void marksApi.addMark(text, color, "", quoteSel?.quote.anchor);
                  }}
                  onAddNote={(text, _anchor, quoteSel) => {
                    captureQuoteSelectionForMark(text, quoteSel?.quote.anchor);
                  }}
                />
              </>
            )}

            {/* Shared Highlights & Notes Bar placed below content like ArtifactEditor */}
            {(marksApi.activeMarks.length > 0 ||
              pendingQuote ||
              marksApi.undoMark ||
              marksApi.error) && (
              <div ref={marksSectionRef} className="mt-6">
                <DocumentMarksBar
                  pendingQuote={pendingQuote?.text ?? null}
                  marks={marksApi.activeMarks}
                  loading={marksApi.loading}
                  busy={marksApi.busy}
                  error={marksApi.error}
                  undoMark={marksApi.undoMark}
                  online={true}
                  onAdd={(quote, color, note) =>
                    marksApi.addMark(quote, color, note, pendingQuote ?? undefined)
                  }
                  onUpdate={marksApi.updateMark}
                  onRemove={marksApi.removeMark}
                  onRestoreUndo={marksApi.restoreUndo}
                  onCancelPending={() => setPendingQuote(null)}
                  onJumpToMark={marksApi.scrollToMark}
                />
              </div>
            )}

            {renderOrphanedSection()}

            {marksApi.hasMore && (
              <div className="mt-4 flex justify-center">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={marksApi.loading}
                  onClick={() => void marksApi.loadMore()}
                >
                  {t("localDocs.notice.loadMore")}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Conflict resolution dialog with clear legend & safe visual hierarchy */}
      <Dialog
        open={Boolean(conflict)}
        onClose={() => setConflict(null)}
        aria-labelledby="local-doc-conflict-title"
        size="lg"
      >
        <DialogHeader>
          <DialogTitle id="local-doc-conflict-title">
            {t("localDocs.conflict.title")}
          </DialogTitle>
          <DialogDescription>
            {t("localDocs.conflict.description")}
          </DialogDescription>
          <DialogClose onClick={() => setConflict(null)} />
        </DialogHeader>
        <DialogBody className="space-y-2">
          <div className="flex flex-wrap items-center gap-4 text-xs text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-destructive/20" aria-hidden="true" />
              <span>− {t("localDocs.conflict.diskLabel")}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-success/20" aria-hidden="true" />
              <span>+ {t("localDocs.conflict.localLabel")}</span>
            </span>
          </div>
          {conflictDiff && (
            <div className="max-h-[50vh] overflow-auto rounded-md border border-border bg-surface-subtle font-mono text-xs">
              {conflictDiff.lines.map((line, i) => (
                <div
                  key={i}
                  className={
                    line.kind === "added"
                      ? "bg-success/10 px-3 py-0.5 text-success"
                      : line.kind === "removed"
                        ? "bg-destructive/10 px-3 py-0.5 text-destructive"
                        : "px-3 py-0.5 text-ink-secondary"
                  }
                >
                  <span className="mr-2 select-none opacity-60">
                    {line.kind === "added"
                      ? "+"
                      : line.kind === "removed"
                        ? "−"
                        : " "}
                  </span>
                  {line.text || " "}
                </div>
              ))}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setConflict(null)}
          >
            {t("localDocs.conflict.cancel")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              if (!conflict) return;
              setDraftText(conflict.currentText);
              setBaseSha256(conflict.currentSha256);
              setConflict(null);
              setDiskChangedWhileEditing(false);
            }}
          >
            {t("localDocs.conflict.reloadDisk")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={() => void saveEdits(true)}
          >
            {t("localDocs.conflict.overwrite")}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Local document tags dialog (aligned with ContentTagDialog conventions) */}
      <Dialog
        open={tagDialogOpen}
        onClose={() => setTagDialogOpen(false)}
        aria-labelledby="local-doc-tags-title"
        size="sm"
      >
        <DialogHeader>
          <DialogTitle id="local-doc-tags-title">
            {t("library.tags.dialogTitle")}
          </DialogTitle>
          <DialogClose onClick={() => setTagDialogOpen(false)} />
        </DialogHeader>
        <DialogBody className="space-y-3">
          <DialogDescription>
            {t("library.tags.dialogDescription", { title: doc.title })}
          </DialogDescription>
          <div className="flex gap-2">
            <Input
              value={tagInput}
              maxLength={MAX_TAG_LENGTH}
              onChange={(e) => setTagInput(e.target.value)}
              placeholder={t("library.tags.inputPlaceholder")}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  addDraftTag(tagInput);
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!normalizeTagLabel(tagInput) || tagDraft.length >= MAX_TAGS_PER_ITEM}
              onClick={() => addDraftTag(tagInput)}
            >
              {t("library.tags.addButton")}
            </Button>
          </div>
          {tagDraft.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {tagDraft.map((tag) => (
                <Badge key={tag} variant="outline" className="gap-1">
                  <span>{tag}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    className="h-3.5 w-3.5 p-0"
                    aria-label={t("library.tags.removeTagAria", { tag })}
                    onClick={() =>
                      setTagDraft((prev) => prev.filter((item) => item !== tag))
                    }
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </Button>
                </Badge>
              ))}
            </div>
          )}
          <div className="text-[11px] text-ink-tertiary">
            {tagDraft.length}/{MAX_TAGS_PER_ITEM}
          </div>
          {filteredTagSuggestions.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {filteredTagSuggestions.map((s) => (
                <Button
                  variant="outline"
                  size="sm"
                  key={s}
                  type="button"
                  className="h-auto rounded-full px-2 py-0.5 text-xs font-normal text-ink-secondary"
                  onClick={() => addDraftTag(s)}
                >
                  + {s}
                </Button>
              ))}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setTagDialogOpen(false)}
          >
            {t("library.common.cancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={tagSaving || !tagsDirty}
            onClick={() => void saveTags()}
          >
            <Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
            {t("library.common.save")}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
