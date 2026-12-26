import { lazy, Suspense, useEffect, useState, useRef } from "react";
import { SelectionActions } from "./SelectionActions.js";
import { CopyResourceButton, useCopyReference, useSourceOption } from "./resource-actions.js";
import { quoteSource, type QuoteSelection } from "./text-quote-dom.js";
import { ObjectRelations } from "./ObjectRelations.js";
import { createPortal } from "react-dom";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { ModelPicker } from "./ModelPicker.js";
import { applicationIdentity } from "./application-transport.js";
import { modelCatalogCache } from "./cache/workspace-caches.js";
import {
  reasoningLevels,
  resolveReasoningEffort,
  type ModelCatalog,
} from "../../../packages/core/src/inference.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import {
  Archive,
  BookOpen,
  CalendarPlus,
  Check,
  PenLine,
  Pencil,
  Pin,
  PinOff,
  Save,
  Star,
  Tag,
  X,
  History,
  Volume2,
  Copy,
  LoaderCircle,
  RotateCcw,
} from "lucide-react";
import { ContentTagDialog } from "./features/content/ContentTagDialog.js";
import { CreateTaskFromContentDialog } from "./features/content/CreateTaskFromContentDialog.js";
import { DocumentRewritePanel } from "./features/content/DocumentRewritePanel.js";
import { DocumentMarksBar } from "./features/content/DocumentMarksBar.js";
import {
  buildTaskAssigneeOptions,
  isBuiltinMorphzAgent,
} from "./collaborators/collaborator-helpers.js";
import {
  DocumentMarkPopover,
  type DocumentMarkPopoverTarget,
} from "./features/content/DocumentMarkPopover.js";
import {
  useDocumentMarks,
  type MarkColor,
} from "./features/content/useDocumentMarks.js";
import {
  RichMarkdownEditor,
  type RichMarkdownEditorHandle,
} from "./features/content/RichMarkdownEditor.js";
import {
  contentSchema,
  type Artifact,
  type Content,
  type Workspace,
  type TaskContent,
} from "../../../packages/core/src/model.js";
import {
  actorName,
  RequestError,
  scopedStorage,
  draftKey,
  type WorkspaceClient,
} from "./client.js";
const PdfReader = lazy(() => import("./PdfReader.js"));
import { TaskRunPanel } from "./TaskRunPanel.js";
import { TaskSummary } from "./TaskSummary.js";
import { BrowserHost } from "./BrowserHost.js";
import { InteractiveArtifact } from "./InteractiveArtifact.js";
import type { PlatformContent } from "./platform-client.js";
import type { ArtifactVersionMetadata } from "./data/artifact-version-reads.js";
import {
  interactiveDraftSchema,
  interactiveSchema,
} from "../../../packages/core/src/interactive.js";
import type { CollaboratorView } from "../../../packages/core/src/collaborators.js";
import { ReadAloudDialog } from "./SpeechDialog.js";
import {
  computeLineDiff,
  formatArtifactComparable,
} from "./conflict-diff.js";
import { contentText } from "../../../packages/core/src/retrieval.js";
import {
  composeDueDateValue,
  dueDateDay,
  dueDateTimePart,
  localDay,
} from "./task-list.js";
import { ObjectIcon, kindLabel } from "./ui/ObjectIcon.js";
export { ObjectIcon, kindLabel } from "./ui/ObjectIcon.js";
import {
  artifactVersionsCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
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
  Select,
  Textarea,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";

const AUTOSAVE_PREF_KEY = "morphz:doc-autosave";

type Draft = { title: string; content: Content; baseRevision: number };
export function ArtifactEditor({
  artifact,
  compact = false,
  state,
  client,
  onOpen,
  onSelect,
  onNotice,
  initialRevision,
  initialPage,
  toolbarTarget,
  onTaskInput,
  onReadAloud,
  onOpenReader,
  onOpenWriting,
  onArchived,
  onAskRewrite,
  onMarksChanged,
  onRegisterMarkJump,
  titleInToolbar = false,
  autoOpenWebsite = false,
}: {
  artifact: Artifact;
  compact?: boolean;
  state: Workspace;
  client: WorkspaceClient;
  onOpen: (id: string, revision?: number) => void;
  onSelect: (
    quote: string,
    revision: number,
    page?: number,
    annotation?: boolean,
  ) => void;
  onNotice: (text: string) => void;
  initialRevision?: number | null;
  initialPage?: number | null;
  toolbarTarget: HTMLElement | null;
  onTaskInput: (result: boolean) => void;
  onReadAloud?: (request: {
    scope: { projectId: string; artifactId: string; revision: number };
    text: string;
    title: string;
  }) => void;
  onOpenReader?: () => void;
  onOpenWriting?: () => void;
  onArchived?: (entry: { id: string; title: string; revision: number }) => void;
  onAskRewrite?: (instruction: string, quote: string, revision: number) => void;
  onMarksChanged?: () => void;
  onRegisterMarkJump?: (jump: ((markId: string) => void) | null) => void;
  titleInToolbar?: boolean;
  autoOpenWebsite?: boolean;
}) {
  useLocale();
  const { readLocal, writeLocal } = useState(() => scopedStorage())[0];
  const selectionRoot = useRef<HTMLDivElement>(null);
  const richEditorRef = useRef<RichMarkdownEditorHandle>(null);
  const paper = useRef<HTMLElement>(null);
  const [pdfToolbarTarget, setPdfToolbarTarget] =
    useState<HTMLDivElement | null>(null);
  const key = draftKey("edit:" + artifact.id);
  const [draft, setDraft] = useState<Draft | null>(() => {
    const cached = readLocal<Draft | null>(key, null);
    return cached &&
      typeof cached.title === "string" &&
      Number.isInteger(cached.baseRevision) &&
      (contentSchema.safeParse(cached.content).success ||
        interactiveDraftSchema.safeParse(cached.content).success)
      ? cached
      : null;
  });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [saving, setSaving] = useState(false),
    [history, setHistory] = useState<number | null>(initialRevision ?? null),
    [error, setError] = useState("");
  const [confirmAction, setConfirmAction] = useState<
    null | "discard" | "conflict-apply" | "restore"
  >(null);
  const [autosaveEnabled, setAutosaveEnabled] = useState<boolean>(() =>
    Boolean(readLocal<boolean>(AUTOSAVE_PREF_KEY, false)),
  );
  const [autosaveNote, setAutosaveNote] = useState("");
  const [rewriteQuote, setRewriteQuote] = useState<string | null>(null);
  const [pendingMarkQuote, setPendingMarkQuote] = useState<string | null>(null);
  const [markPopoverState, setMarkPopoverState] = useState<
    | {
        mode: "create";
        quote: string;
        quoteSelection: QuoteSelection | null;
        anchor: { x: number; y: number; rect?: DOMRect };
      }
    | {
        mode: "edit";
        markId: string;
        anchor: { x: number; y: number; rect?: DOMRect };
      }
    | null
  >(null);
  const [taskDialogOpen, setTaskDialogOpen] = useState(false);
  const [tagDialogOpen, setTagDialogOpen] = useState(false);
  const [loadedTagEntry, setLoadedTagEntry] = useState<{
    id: string;
    revision: number;
    tags: string[];
    archivedAt?: string | null;
  } | null>(null);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const [protectedArchive, setProtectedArchive] = useState<{
    revision: number;
    message: string;
  } | null>(null);
  const [showValidation, setShowValidation] = useState(false);
  const [pendingInteractiveCell, setPendingInteractiveCell] = useState<{
    rowId: string;
    columnId: string;
  } | null>(null);
  const [reading, setReading] = useState<{
    text: string;
    revision: number;
    title: string;
  } | null>(null);
  const doubleClickEditTimer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (doubleClickEditTimer.current !== null) {
        window.clearTimeout(doubleClickEditTimer.current);
        doubleClickEditTimer.current = null;
      }
    };
  }, []);
  function startReading(next: { text: string; revision: number; title: string }) {
    if (onReadAloud) {
      onReadAloud({
        scope: {
          projectId: artifact.projectId,
          artifactId: artifact.id,
          revision: next.revision,
        },
        text: next.text,
        title: next.title,
      });
    } else {
      setReading(next);
    }
  }
  const versionsScope = workspaceCacheScope(client);
  syncWorkspaceCacheScope(versionsScope);
  const versionsCacheKey = `${versionsScope ?? "disconnected"}:${artifact.id}:${artifact.revision}`;
  const [versionPage, setVersionPage] = useState<{
    versions: ArtifactVersionMetadata[];
    nextCursor: number | null;
  }>(() =>
    versionsScope
      ? artifactVersionsCache.get(versionsCacheKey) ?? {
          versions: [],
          nextCursor: null,
        }
      : { versions: [], nextCursor: null },
  );
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const historyRequest = useRef(0);
  const historyAbort = useRef<AbortController | null>(null);
  const currentClient = useRef(client);
  currentClient.current = client;
  const historyOpen = history !== null;
  // Tasks and Reader publications retain their own version authorities.
  const objectHistory =
    artifact.content.kind !== "task" && artifact.content.kind !== "publication";
  async function loadVersionPage(beforeRevision?: number) {
    if (!beforeRevision && versionsScope) {
      const cached = artifactVersionsCache.get(versionsCacheKey);
      if (cached) {
        setVersionPage(cached);
        setHistoryError("");
        setHistoryLoading(false);
        return;
      }
    }
    historyAbort.current?.abort();
    const controller = new AbortController();
    historyAbort.current = controller;
    const request = ++historyRequest.current;
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const page = await currentClient.current.readArtifactVersionPage(
        artifact.id,
        beforeRevision,
        controller.signal,
      );
      if (request !== historyRequest.current) return;
      setVersionPage((previous) => {
        const nextPage = {
          versions: [
            ...new Map(
              [
                ...(beforeRevision ? previous.versions : []),
                ...page.versions,
              ].map((version) => [version.revision, version]),
            ).values(),
          ],
          nextCursor: page.nextCursor,
        };
        if (versionsScope) {
          artifactVersionsCache.set(versionsCacheKey, nextPage);
        }
        return nextPage;
      });
    } catch (error) {
      if (request !== historyRequest.current) return;
      setHistoryError(
        error instanceof Error
          ? error.message
          : t("library.artifact.versionDirFailed"),
      );
    } finally {
      if (request === historyRequest.current) setHistoryLoading(false);
    }
  }
  useEffect(() => {
    const cached =
      versionsScope ? artifactVersionsCache.get(versionsCacheKey) : undefined;
    setVersionPage(cached ?? { versions: [], nextCursor: null });
    setHistoryError("");
    setHistoryLoading(false);
    if (historyOpen && objectHistory && !cached) void loadVersionPage();
    return () => {
      historyRequest.current++;
      historyAbort.current?.abort();
    };
  }, [
    artifact.id,
    artifact.revision,
    historyOpen,
    objectHistory,
    client.contentAccessGeneration,
    client.boot?.csrfToken,
  ]);
  async function selectVersion(revision: number) {
    if (!objectHistory) {
      setHistory(revision);
      return;
    }
    const request = ++historyRequest.current;
    historyAbort.current?.abort();
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const resolved = await currentClient.current.resolveArtifact(
        artifact.id,
        revision,
      );
      if (request !== historyRequest.current) return;
      if (
        !resolved ||
        (resolved.revision !== revision &&
          !resolved.versions.some((version) => version.revision === revision))
      )
        throw new Error(t("library.artifact.versionTempUnavailable"));
      setHistory(revision);
    } catch (error) {
      if (request !== historyRequest.current) return;
      setHistoryError(
        error instanceof Error
          ? error.message
          : t("library.artifact.versionLoadFailed"),
      );
    } finally {
      if (request === historyRequest.current) setHistoryLoading(false);
    }
  }
  const historyVersions = [
    ...new Map(
      [...artifact.versions, ...versionPage.versions].map((version) => [
        version.revision,
        version,
      ]),
    ).values(),
  ].sort((a, b) => b.revision - a.revision);
  const old =
    history && history < artifact.revision
      ? artifact.versions.find((v) => v.revision === history)
      : undefined;
  const shown = old ?? artifact;
  const isPdf = shown.content.kind === "pdf";
  const shownMarkdown = shown.content.kind === "document" ? shown.content.markdown : "";
  const hydratedImageAssetsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!client.online || !shownMarkdown || !shownMarkdown.includes("/api/assets/")) return;
    const assetMatches = [...shownMarkdown.matchAll(/\/api\/assets\/([a-f0-9]{64})/g)].map(
      (match) => match[1]!,
    );
    const missingHashes = [...new Set(assetMatches)].filter(
      (hash) =>
        !hydratedImageAssetsRef.current.has(hash) &&
        !state.artifacts.some(
          (item) => item.content.kind === "image" && item.content.assetId === hash,
        ),
    );
    if (missingHashes.length === 0) return;
    const controller = new AbortController();
    void (async () => {
      const candidateIds: string[] = [];
      const seen = new Set<string>();
      const pushCandidate = (id: string) => {
        if (!id || seen.has(id) || candidateIds.length >= 8) return;
        seen.add(id);
        candidateIds.push(id);
      };
      // Prefer explicit morphz://content image references and linked relations first.
      for (const match of shownMarkdown.matchAll(/morphz:\/\/content\/([a-zA-Z0-9_-]+)/g)) {
        const entry = client.contentCatalog.find((c) => c.id === match[1]);
        if (entry?.kind === "image" && entry.availability !== "deleted") pushCandidate(entry.id);
      }
      if (typeof client.workRelationsFor === "function") {
        const rels = await client.workRelationsFor(artifact.id, controller.signal).catch(() => []);
        if (controller.signal.aborted) return;
        for (const rel of rels) {
          const otherId = rel.fromId === artifact.id ? rel.toId : rel.fromId;
          const entry = client.contentCatalog.find((c) => c.id === otherId);
          if (entry?.kind === "image" && entry.availability !== "deleted") {
            pushCandidate(entry.id);
          } else if (otherId && !entry) {
            pushCandidate(otherId);
          }
        }
      }
      for (const entry of client.contentCatalog) {
        if (entry.kind === "image" && entry.availability !== "deleted") pushCandidate(entry.id);
      }
      if (candidateIds.length === 0 && typeof client.listContentPage === "function") {
        const page = await client
          .listContentPage(
            { kind: "image", availability: "available", limit: 8 },
            controller.signal,
          )
          .catch(() => null);
        if (controller.signal.aborted) return;
        for (const entry of page?.items ?? []) pushCandidate(entry.id);
      }
      const targetSet = new Set(missingHashes);
      for (const id of candidateIds) {
        if (controller.signal.aborted || targetSet.size === 0) break;
        const alreadyLoaded = state.artifacts.some((a) => a.id === id);
        if (alreadyLoaded) continue;
        const resolved = await client.resolveArtifact(id).catch(() => undefined);
        if (controller.signal.aborted) return;
        if (resolved?.content.kind === "image" && targetSet.has(resolved.content.assetId)) {
          hydratedImageAssetsRef.current.add(resolved.content.assetId);
          targetSet.delete(resolved.content.assetId);
        }
      }
    })();
    return () => {
      controller.abort();
    };
  }, [artifact.id, shownMarkdown, client, state.artifacts]);
  const dirty =
    !!draft &&
    (draft.title !== artifact.title ||
      JSON.stringify(draft.content) !== JSON.stringify(artifact.content));
  const conflict = !!draft && draft.baseRevision !== artifact.revision;
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  function update(value: Draft | null) {
    setDraft(value);
    setError("");
    if (!value) {
      setShowValidation(false);
      setPendingInteractiveCell(null);
      setAutosaveNote("");
    }
    try {
      writeLocal(key, value);
    } catch {
      onNotice(t("library.artifact.localDraftSaveFailed"));
    }
  }
  function start() {
    window.getSelection()?.removeAllRanges();
    setHistory(null);
    setShowValidation(false);
    setRewriteQuote(null);
    setPendingMarkQuote(null);
    update({
      title: artifact.title,
      content: structuredClone(artifact.content),
      baseRevision: artifact.revision,
    });
  }
  function content(value: Content) {
    if (draft) update({ ...draft, content: value });
  }
  function toggleAutosave() {
    const next = !autosaveEnabled;
    setAutosaveEnabled(next);
    try {
      writeLocal(AUTOSAVE_PREF_KEY, next);
    } catch {
      // Ignore storage quota issues for preference toggle.
    }
  }
  async function save(options: { stayEditing?: boolean } = {}) {
    if (!draft || saving) return;
    if (draft.content.kind === "interactive") {
      const parsed = interactiveSchema.safeParse(draft.content);
      if (!parsed.success) {
        setShowValidation(true);
        setError(
          parsed.error.issues[0]?.message ??
            t("library.artifact.requiredFields"),
        );
        requestAnimationFrame(() =>
          paper.current
            ?.querySelector<HTMLElement>('[aria-invalid="true"]')
            ?.focus(),
        );
        return;
      }
    }
    const savedTitle = draft.title;
    const savedContent = structuredClone(draft.content);
    const nextRevision = draft.baseRevision + 1;
    setSaving(true);
    setError("");
    try {
      await client.execute({
        type: "revise-artifact",
        artifactId: artifact.id,
        expectedRevision: draft.baseRevision,
        title: savedTitle,
        content: savedContent,
      });
      if (options.stayEditing) {
        const latest = draftRef.current;
        if (latest) {
          update({ ...latest, baseRevision: nextRevision });
        }
        setAutosaveNote(
          t("library.artifact.autosaved", { revision: nextRevision }),
        );
      } else {
        onNotice(
          t("library.artifact.savedNotice", { revision: artifact.revision + 1 }),
        );
        setConfirmAction(null);
        update(null);
      }
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("library.artifact.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }
  useEffect(() => {
    if (
      !autosaveEnabled ||
      !draft ||
      draft.content.kind !== "document" ||
      !dirty ||
      saving ||
      conflict ||
      error ||
      !client.online ||
      !draft.title.trim()
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void save({ stayEditing: true });
    }, 650);
    return () => window.clearTimeout(timer);
  }, [autosaveEnabled, draft, dirty, saving, conflict, error, client.online]);
  const canRestoreOld =
    !!old &&
    !draft &&
    artifact.source?.mode !== "linked" &&
    !(
      artifact.content.kind === "document" && artifact.content.understanding
    ) &&
    ["document", "image", "interactive", "task"].includes(old.content.kind);
  async function restoreOldVersion() {
    if (!old || saving) return;
    setSaving(true);
    setError("");
    try {
      await client.execute({
        type: "revise-artifact",
        artifactId: artifact.id,
        expectedRevision: artifact.revision,
        title: old.title,
        content: structuredClone(old.content),
      });
      setConfirmAction(null);
      setHistory(null);
      onNotice(
        t("library.artifact.restoredNotice", {
          from: old.revision,
          to: artifact.revision + 1,
        }),
      );
      onOpen(artifact.id);
    } catch (e) {
      setConfirmAction(null);
      setError(
        e instanceof Error ? e.message : t("library.artifact.restoreFailed"),
      );
    } finally {
      setSaving(false);
    }
  }
  useEffect(() => {
    if (!draft) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !saving &&
        !event.defaultPrevented &&
        !event.isComposing &&
        paper.current?.checkVisibility() &&
        !document.querySelector("dialog[open]") &&
        !document.querySelector(".composer-question") &&
        paper.current.contains(document.activeElement)
      ) {
        event.preventDefault();
        if (!dirty) {
          update(null);
          setError("");
        } else {
          setConfirmAction("discard");
        }
        return;
      }
      if (
        hasPrimaryShortcutModifier(event) &&
        event.key.toLowerCase() === "s" &&
        !event.altKey &&
        !event.isComposing
      ) {
        // Do not intercept a dialog's own task or save a different editing surface.
        if (
          event.defaultPrevented ||
          !paper.current?.checkVisibility() ||
          document.querySelector("dialog[open]")
        )
          return;
        event.preventDefault();
        if (dirty && !saving && !conflict && draft.title.trim()) void save();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [draft, dirty, saving, conflict]);
  const editActions = draft && (
    <div className="editor-actions">
      {draft.content.kind === "document" && (
        <>
          <span className="document-save-state" role="status">
            {saving
              ? t("library.artifact.statusSaving")
              : conflict
                ? t("library.artifact.statusConflict")
                : dirty
                  ? t("library.artifact.statusStaged")
                  : autosaveNote ||
                    t("library.artifact.statusSaved", {
                      revision: artifact.revision,
                    })}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={`h-7 px-2.5 max-sm:w-7 max-sm:min-w-7 max-sm:px-0 max-sm:gap-0 gap-1.5 text-[12px] rounded-[7px] ${autosaveEnabled ? "bg-brand-soft text-brand border border-brand/25 hover:bg-brand-soft" : "text-ink-secondary hover:bg-hover hover:text-ink"}`}
            aria-pressed={autosaveEnabled}
            aria-label={t("library.artifact.autosave")}
            title={t("library.artifact.autosaveTip")}
            onClick={toggleAutosave}
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="toolbar-action-label">
              {autosaveEnabled
                ? t("library.artifact.autosaveOn")
                : t("library.artifact.autosave")}
            </span>
          </Button>
        </>
      )}
      <Button
        variant="ghost"
        size="sm"
        className="h-7 px-2.5 max-sm:w-7 max-sm:min-w-7 max-sm:px-0 max-sm:gap-0 gap-1.5 text-[12px] rounded-[7px] text-ink-secondary hover:bg-hover hover:text-ink"
        disabled={saving}
        aria-label={t("library.artifact.cancelEdit")}
        title={t("library.artifact.cancelEditTip")}
        onClick={() => {
          if (!dirty) {
            update(null);
            setError("");
          } else {
            setConfirmAction("discard");
          }
        }}
      >
        <X className="w-3.5 h-3.5" aria-hidden="true" />
        <span className="toolbar-action-label">
          {t("library.artifact.cancelEdit")}
        </span>
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="library-header-primary-btn h-7 px-2.5 max-sm:w-7 max-sm:min-w-7 max-sm:px-0 max-sm:gap-0 gap-1.5 text-[12px] font-medium rounded-[7px] text-ink border border-brand/25 [background:color-mix(in_oklab,var(--studio-accent)_12%,var(--studio-segment-active))] hover:[background:color-mix(in_oklab,var(--studio-accent)_18%,var(--studio-segment-active))] hover:border-brand/40 shadow-none"
        aria-label={
          saving ? t("library.common.saving") : t("library.artifact.saveVersion")
        }
        aria-busy={saving}
        disabled={saving || !dirty || !draft.title.trim() || conflict}
        onClick={() => void save()}
        title={t("library.artifact.saveVersionTip")}
      >
        {saving ? (
          <LoaderCircle className="w-3.5 h-3.5 text-brand spin" aria-hidden="true" />
        ) : (
          <Check className="w-3.5 h-3.5 text-brand" aria-hidden="true" />
        )}
        <span className="toolbar-action-label">
          {saving ? t("library.common.saving") : t("library.artifact.saveVersion")}
        </span>
      </Button>
    </div>
  );
  const catalogEntry = client.contentCatalog.find((entry) => entry.id === artifact.id);
  const effectiveTagEntry =
    loadedTagEntry && loadedTagEntry.id === artifact.id
      ? {
          id: loadedTagEntry.id,
          revision:
            catalogEntry && catalogEntry.revision > loadedTagEntry.revision
              ? catalogEntry.revision
              : loadedTagEntry.revision,
          tags:
            catalogEntry && catalogEntry.revision > loadedTagEntry.revision
              ? (catalogEntry.tags ?? [])
              : loadedTagEntry.tags,
          archivedAt: catalogEntry?.archivedAt ?? loadedTagEntry.archivedAt ?? null,
        }
      : catalogEntry
        ? {
            id: catalogEntry.id,
            revision: catalogEntry.revision,
            tags: catalogEntry.tags ?? [],
            archivedAt: catalogEntry.archivedAt ?? null,
          }
        : null;
  const isPinned = Boolean(catalogEntry?.pinnedAt);
  const isStarred = Boolean(catalogEntry?.starredAt);
  const isUnderstandingDoc =
    artifact.content.kind === "document" && Boolean(artifact.content.understanding);
  const copyReference = useCopyReference();
  const sourceOption = useSourceOption();
  const link = { kind: "content" as const, id: artifact.id };
  const taskAction = {
    label: t("library.common.createTaskFromContent"),
    icon: <CalendarPlus className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />,
    onSelect: () => setTaskDialogOpen(true),
    disabled: !client.online || lifecycleBusy,
  };
  const starAction = {
    label: isStarred ? t("library.common.unstar") : t("library.common.star"),
    icon: <Star className="w-4 h-4" fill={isStarred ? "currentColor" : "none"} strokeWidth={1.75} aria-hidden="true" />,
    onSelect: () => void toggleStarCurrent(),
    disabled: !client.online || lifecycleBusy,
  };
  const detailMoreOptions = [
    ...(!old && catalogEntry?.appId === "morphz.objects"
      ? [copyReference({ ...link, revision: shown.revision })]
      : []),
    copyReference(link, true),
    sourceOption(link),
    ...(compact ? (catalogEntry ? [taskAction, starAction] : [taskAction]) : []),
    ...(!old && shown.content.kind !== "task" && !effectiveTagEntry?.archivedAt
      ? [
          {
            label: t("library.common.manageTags"),
            icon: <Tag />,
            disabled: !client.online || lifecycleBusy,
            onSelect: () => void openTagDialog(),
          },
        ]
      : []),
    ...(artifact.content.kind === "document" && onOpenReader
      ? [
          {
            label: t("library.artifact.readMode"),
            icon: <BookOpen />,
            onSelect: () => onOpenReader(),
          },
        ]
      : []),
    ...(artifact.content.kind === "document" && !isUnderstandingDoc && onOpenWriting
      ? [
          {
            label: t("library.common.openInWriting"),
            icon: <PenLine />,
            onSelect: () => onOpenWriting(),
          },
        ]
      : []),
    ...(catalogEntry
      ? [
          {
            label: isPinned ? t("library.common.unpin") : t("library.common.pin"),
            icon: isPinned ? <PinOff /> : <Pin />,
            disabled: !client.online || lifecycleBusy,
            onSelect: () => void togglePinCurrent(),
          },
        ]
      : []),
    ...(!isUnderstandingDoc
      ? [
          {
            label: t("library.artifact.archiveLibrary"),
            icon: <Archive />,
            disabled: !client.online || lifecycleBusy,
            onSelect: () => void archiveCurrent(),
          },
        ]
      : []),
  ];

  async function openTagDialog() {
    if (!client.online) return;
    if (effectiveTagEntry) {
      setTagDialogOpen(true);
      return;
    }
    try {
      const entry = await client.getContent(artifact.id);
      if (entry.archivedAt) {
        onNotice(t("library.tags.archivedReadonly"));
        return;
      }
      setLoadedTagEntry({
        id: entry.id,
        revision: entry.revision,
        tags: entry.tags ?? [],
        archivedAt: entry.archivedAt ?? null,
      });
      setTagDialogOpen(true);
    } catch (e) {
      onNotice(
        e instanceof Error ? e.message : t("library.tags.loadFailed"),
      );
    }
  }

  async function toggleStarCurrent() {
    if (lifecycleBusy || !client.online || !catalogEntry) return;
    setLifecycleBusy(true);
    try {
      await client.starContent({
        commandId: crypto.randomUUID(),
        contentId: artifact.id,
        expectedRevision: catalogEntry.revision,
        starred: !isStarred,
      });
      onNotice(
        t(
          isStarred
            ? "library.artifact.unstarredNotice"
            : "library.artifact.starredNotice",
          { title: artifact.title },
        ),
      );
    } catch (e) {
      onNotice(
        e instanceof Error ? e.message : t("library.artifact.starFailed"),
      );
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function togglePinCurrent() {
    if (lifecycleBusy || !client.online || !catalogEntry) return;
    setLifecycleBusy(true);
    try {
      await client.pinContent({
        commandId: crypto.randomUUID(),
        contentId: artifact.id,
        expectedRevision: catalogEntry.revision,
        pinned: !isPinned,
      });
      onNotice(
        t(
          isPinned
            ? "library.artifact.unpinnedNotice"
            : "library.artifact.pinnedNotice",
          { title: artifact.title },
        ),
      );
    } catch (e) {
      onNotice(
        e instanceof Error ? e.message : t("library.artifact.pinFailed"),
      );
    } finally {
      setLifecycleBusy(false);
    }
  }

  async function performArchive(expectedRevision: number, confirmProtected = false) {
    const receipt = await client.archiveContent({
      commandId: crypto.randomUUID(),
      contentId: artifact.id,
      expectedRevision,
      ...(confirmProtected ? { confirmProtected: true } : {}),
    });
    setProtectedArchive(null);
    if (onArchived) {
      onArchived({
        id: artifact.id,
        title: artifact.title,
        revision: receipt.revision,
      });
    } else {
      onNotice(
        t("library.artifact.archivedNotice", { title: artifact.title }),
      );
    }
  }

  async function archiveCurrent(confirmProtected = false) {
    if (lifecycleBusy || !client.online) return;
    setLifecycleBusy(true);
    let currentExpectedRevision = protectedArchive?.revision;
    try {
      if (currentExpectedRevision === undefined) {
        currentExpectedRevision = catalogEntry?.revision;
      }
      if (currentExpectedRevision === undefined) {
        const lookup = await client.listContentPage({
          query: artifact.title,
          archived: "exclude",
          limit: 20,
        });
        currentExpectedRevision = lookup.items.find(
          (item) => item.id === artifact.id,
        )?.revision;
      }
      if (currentExpectedRevision === undefined) {
        throw new Error(t("library.artifact.catalogVersionUnknown"));
      }
      await performArchive(currentExpectedRevision, confirmProtected);
    } catch (e) {
      if (
        !confirmProtected &&
        e instanceof RequestError &&
        e.code === "archive_protected" &&
        currentExpectedRevision !== undefined
      ) {
        setProtectedArchive({
          revision: currentExpectedRevision,
          message: e.message,
        });
      } else {
        onNotice(
          e instanceof Error ? e.message : t("library.artifact.archiveFailed"),
        );
      }
    } finally {
      setLifecycleBusy(false);
    }
  }
  const toolbar = (
    <div className="object-toolbar">
      {isPdf && <div className="pdf-toolbar-slot" ref={setPdfToolbarTarget} />}
      {artifact.content.kind !== "task" && !isPdf && (
        <span className="object-version-summary">
          {kindLabel[artifact.content.kind]}{" "}
          <span className="muted">
            · v{shown.revision}
            {draft ? t("library.artifact.editingSuffix") : ""}
            {old ? t("library.artifact.historySuffix") : ""}
          </span>
        </span>
      )}
      <div className="inline doc-toolbar-actions">
        {!draft &&
          shown.content.kind !== "task" &&
          shown.content.kind !== "website" &&
          shown.content.kind !== "image" && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="doc-toolbar-icon-btn hover:bg-hover hover:text-ink"
              aria-label={t("library.artifact.readAloudAria")}
              data-compact-doc-action
              title={t("library.artifact.readAloudTitle")}
              onClick={() => {
                const full = contentText(shown.content),
                  selected = window.getSelection()?.toString().trim() ?? "";
                startReading({
                  text: selected && full.includes(selected) ? selected : full,
                  revision: shown.revision,
                  title: shown.title,
                });
              }}
            >
              <Volume2 className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          )}
        {!draft && history === null && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="doc-toolbar-icon-btn hover:bg-hover hover:text-ink"
            onClick={() => setHistory(artifact.revision)}
            aria-label={t("library.artifact.versionHistory")}
            data-compact-doc-action
            title={t("library.artifact.versionHistory")}
            aria-expanded={history !== null}
          >
            <History className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
        {!draft && history !== null && (
          <div className="version-controls">
            <Select
              unstyled
              aria-label={t("library.artifact.viewVersionAria")}
              value={history}
              disabled={historyLoading}
              onChange={(e) => void selectVersion(Number(e.target.value))}
            >
              {historyVersions.map((v) => (
                <option key={v.revision} value={v.revision}>
                  v{v.revision} · {actorName(state, v.author.actantId)}
                </option>
              ))}
            </Select>
            {objectHistory &&
              (historyLoading || historyError || versionPage.nextCursor) && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[12px] text-ink-secondary hover:bg-hover hover:text-ink"
                  disabled={historyLoading}
                  title={historyError || undefined}
                  onClick={() =>
                    void loadVersionPage(versionPage.nextCursor ?? undefined)
                  }
                >
                  {historyLoading
                    ? t("library.artifact.loadingEllipsis")
                    : historyError
                      ? t("library.artifact.retryVersions")
                      : t("library.artifact.olderVersions")}
                </Button>
              )}
            <Button
              unstyled
              className="icon-button"
              aria-label={t("library.artifact.backToCurrentAria")}
              title={t("library.artifact.backToCurrentTitle")}
              onClick={() => {
                setHistory(null);
                // The head may have changed on another Host while a historical
                // version was open. An explicit return must resolve the current
                // original, not merely reveal this renderer's cached head.
                onOpen(artifact.id);
              }}
            >
              <X />
            </Button>
          </div>
        )}
        {!draft && artifact.content.kind !== "task" && (
          <>
            <CopyResourceButton resource={old ? { ...link, revision: old.revision } : link} />
            {!compact && <Button
              variant="ghost"
              size="icon-sm"
              className="doc-toolbar-icon-btn hover:bg-hover hover:text-ink"
              aria-label={taskAction.label}
              title={taskAction.label}
              disabled={taskAction.disabled}
              onClick={taskAction.onSelect}
            >
              {taskAction.icon}
            </Button>}
            {!compact && catalogEntry && (
              <Button
                variant="ghost"
                size="icon-sm"
                className={`doc-toolbar-icon-btn ${isStarred ? "text-brand bg-brand-soft hover:bg-brand-soft" : "hover:bg-hover hover:text-ink"}`}
                aria-label={starAction.label}
                aria-pressed={isStarred}
                title={starAction.label}
                disabled={starAction.disabled}
                onClick={starAction.onSelect}
              >
                {starAction.icon}
              </Button>
            )}
            {detailMoreOptions.length > 0 && (
              <ComposerOptions
                below
                label={t("library.common.libraryActionsFor", {
                  title: artifact.title,
                })}
                menuLabel={t("library.common.libraryActions")}
                options={detailMoreOptions}
              />
            )}
          </>
        )}
        {editActions}
        {!draft &&
          artifact.source?.mode !== "linked" &&
          !(
            artifact.content.kind === "document" &&
            artifact.content.understanding
          ) && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="doc-toolbar-icon-btn text-brand hover:bg-hover hover:text-brand"
              onClick={start}
              data-compact-doc-action
              aria-label={
                old
                  ? t("library.artifact.editCurrent")
                  : artifact.content.kind === "task"
                    ? t("library.artifact.editManual")
                    : t("library.common.edit")
              }
              title={
                old
                  ? t("library.artifact.editCurrent")
                  : artifact.content.kind === "task"
                    ? t("library.artifact.editManual")
                    : t("library.common.edit")
              }
            >
              <Pencil className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            </Button>
          )}
        {artifact.source?.mode === "linked" && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="doc-toolbar-icon-btn text-brand hover:bg-hover hover:text-brand"
            aria-label={t("library.artifact.createCopy")}
            title={t("library.artifact.createCopy")}
            onClick={async () => {
              try {
                const receipt = await client.execute({
                  type: "create-artifact",
                  projectId: artifact.projectId,
                  title: t("library.artifact.copyTitle", {
                    title: shown.title.slice(0, 174),
                  }),
                  content: shown.content,
                });
                onOpen(receipt.entityId);
              } catch (e) {
                onNotice(
                  e instanceof Error
                    ? e.message
                    : t("library.artifact.createCopyFailed"),
                );
              }
            }}
          >
            <Copy className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  );
  const shownRevision = draft ? draft.baseRevision : shown.revision;
  const documentMarks = useDocumentMarks({
    artifactId: artifact.id,
    revision: shownRevision,
    enabled: !draft && shown.content.kind === "document",
    markdown:
      !draft && shown.content.kind === "document"
        ? shown.content.markdown
        : undefined,
    rootRef: selectionRoot,
    client,
    onChanged: onMarksChanged,
  });

  useEffect(() => {
    if (!onRegisterMarkJump) return;
    onRegisterMarkJump((markId) => {
      void documentMarks.scrollToMark(markId);
    });
    return () => onRegisterMarkJump(null);
  }, [onRegisterMarkJump, documentMarks.scrollToMark]);

  async function applyLocalRewrite(nextMarkdown: string) {
    if (saving || !client.online) return;
    setSaving(true);
    setError("");
    try {
      await client.execute({
        type: "revise-artifact",
        artifactId: artifact.id,
        expectedRevision: artifact.revision,
        title: artifact.title,
        content: { kind: "document", markdown: nextMarkdown },
      });
      setRewriteQuote(null);
      onNotice(
        t("library.artifact.partialSavedNotice", {
          revision: artifact.revision + 1,
        }),
      );
    } catch (e) {
      const msg =
        e instanceof Error
          ? e.message
          : t("library.artifact.partialSaveFailed");
      setError(msg);
      throw new Error(msg);
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      {toolbarTarget && createPortal(toolbar, toolbarTarget)}
      {!toolbarTarget && toolbar}
      {!onReadAloud && reading && (
        <ReadAloudDialog
          client={client}
          scope={{
            projectId: artifact.projectId,
            artifactId: artifact.id,
            revision: reading.revision,
          }}
          title={reading.title}
          source={reading.text}
          onClose={() => setReading(null)}
        />
      )}
      {error && (
        <div role="alert" className="error-banner">
          {error}
        </div>
      )}
      {historyOpen && historyError && (
        <div role="alert" className="error-banner">
          {historyError}
        </div>
      )}
      {conflict && (
        <div className="conflict-banner" role="alert">
          <p>
            {t("library.artifact.conflictNotice", {
              latest: artifact.revision,
              base: draft.baseRevision,
            })}
          </p>
          <details>
            <summary>{t("library.artifact.compareLatest")}</summary>
            {(() => {
              const titleChanged = draft.title !== artifact.title;
              const diff = computeLineDiff(
                formatArtifactComparable(artifact.title, artifact.content),
                formatArtifactComparable(draft.title, draft.content),
              );
              return (
                <div
                  className="conflict-diff"
                  aria-label={t("library.artifact.diffAria")}
                >
                  <p className="conflict-diff-meta">
                    {t("library.artifact.diffSummary", {
                      latest: artifact.revision,
                      base: draft.baseRevision,
                      added: diff.added,
                      removed: diff.removed,
                    })}
                    {titleChanged
                      ? t("library.artifact.diffTitleChanged")
                      : ""}
                    {diff.truncated ? t("library.artifact.diffTruncated") : ""}
                  </p>
                  {titleChanged && (
                    <>
                      <div className="conflict-diff-line removed">
                        <span>-</span>
                        <code>
                          {t("library.artifact.diffTitlePrefix", {
                            title: artifact.title,
                          })}
                        </code>
                      </div>
                      <div className="conflict-diff-line added">
                        <span>+</span>
                        <code>
                          {t("library.artifact.diffTitlePrefix", {
                            title: draft.title,
                          })}
                        </code>
                      </div>
                    </>
                  )}
                  {diff.lines.map((line, index) => (
                    <div
                      key={index}
                      className={`conflict-diff-line ${line.kind}`}
                    >
                      <span>
                        {line.kind === "added"
                          ? "+"
                          : line.kind === "removed"
                            ? "-"
                            : " "}
                      </span>
                      <code>{line.text || " "}</code>
                    </div>
                  ))}
                </div>
              );
            })()}
          </details>
          <div className="conflict-banner-actions">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setConfirmAction("conflict-apply")}
            >
              {t("library.artifact.keepDraftAfterCompare")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setConfirmAction("discard")}
            >
              {t("library.artifact.discardAndLoadLatest")}
            </Button>
          </div>
        </div>
      )}
      <article
        ref={paper}
        {...quoteSource({
          kind: "artifact",
          artifactId: artifact.id,
          projectId: artifact.projectId,
          revision: shown.revision,
          title: shown.title,
        })}
        className={
          "object-paper " +
          (artifact.content.kind === "image"
            ? "image-paper"
            : artifact.content.kind === "task"
              ? "task-paper"
              : artifact.content.kind === "interactive"
                ? "interactive-paper"
                : isPdf
                  ? "pdf-paper"
                  : "")
        }
      >
        <div className="eyebrow">
          <ObjectIcon kind={artifact.content.kind} />
          {state.projects.find((p) => p.id === artifact.projectId)?.title}
        </div>
        {old && !draft && (
          <div className="version-history-banner" role="status">
            <span>
              {t("library.artifact.viewingHistory", {
                old: old.revision,
                latest: artifact.revision,
              })}
            </span>
            {canRestoreOld && (
              <Button
                variant="secondary"
                size="sm"
                className="secondary-action"
                disabled={saving}
                onClick={() => setConfirmAction("restore")}
              >
                <RotateCcw />
                {t("library.artifact.restoreThisVersion")}
              </Button>
            )}
          </div>
        )}
        {draft ? (
          draft.content.kind === "document" ? (
            <Input
              unstyled
              className="draft-title-input"
              aria-label={t("library.artifact.titleAria")}
              placeholder={t("library.artifact.untitledDoc")}
              value={draft.title}
              maxLength={180}
              onChange={(e) => update({ ...draft, title: e.target.value })}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  richEditorRef.current?.focus();
                }
              }}
            />
          ) : (
            <label className="field">
              {t("library.artifact.titleLabel")}
              <Input
                aria-label={t("library.artifact.titleAria")}
                value={draft.title}
                maxLength={180}
                onChange={(e) => update({ ...draft, title: e.target.value })}
              />
            </label>
          )
        ) : !titleInToolbar || (old && !isPdf) ? (
          <h1>{shown.title}</h1>
        ) : null}
        {shown.content.kind !== "task" && !isPdf && (
          <div className="byline">
            {actorName(state, artifact.createdBy.actantId)}
            <span>·</span>
            <time>
              {new Date(shown.createdAt).toLocaleDateString(intlLocale())}
            </time>
          </div>
        )}
        {!old &&
          shown.content.kind !== "task" &&
          !isPdf &&
          effectiveTagEntry &&
          !effectiveTagEntry.archivedAt && (
            <div className="artifact-tag-bar">
              {effectiveTagEntry.tags.map((label) => (
                <Badge key={label} variant="default" className="text-[11px] gap-1">
                  <Tag className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{label}</span>
                </Badge>
              ))}
              <Button
                variant="ghost"
                size="xs"
                type="button"
                className="artifact-tag-add-btn"
                disabled={!client.online || lifecycleBusy}
                onClick={() => void openTagDialog()}
              >
                <Tag className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>
                  {effectiveTagEntry.tags.length > 0
                    ? t("library.common.manageTags")
                    : t("library.tags.addTagButton")}
                </span>
              </Button>
            </div>
          )}
        {artifact.source && !isPdf && (
          <details className="source-strip">
            <summary>
              {artifact.source.mode === "linked"
                ? t("library.artifact.legacySyncCopy")
                : t("library.common.importedCopy")}
              {" · "}
              {artifact.source.relativePath}
              {artifact.source.connection?.status === "paused" &&
                t("library.artifact.syncPaused")}
              {artifact.source.connection?.status === "unavailable" &&
                t("library.artifact.sourceUnavailable")}
            </summary>
            <small>
              {artifact.source.mode === "linked"
                ? t("library.artifact.legacySyncHint")
                : t("library.artifact.importedRevisionHint", {
                    revision: artifact.source.importedRevision,
                  })}
            </small>
          </details>
        )}
        {draft?.content.kind === "document" ? (
          <RichMarkdownEditor
            ref={richEditorRef}
            value={draft.content.markdown}
            onChange={(next) => content({ kind: "document", markdown: next })}
            ariaLabel={t("library.artifact.bodyAria")}
            disabled={saving}
          />
        ) : shown.content.kind === "document" ? (
          <>
            {rewriteQuote && !old && (
              <DocumentRewritePanel
                selection={rewriteQuote}
                markdown={shown.content.markdown}
                saving={saving}
                online={client.online}
                onAskAgent={(instruction, quote) => {
                  if (onAskRewrite) {
                    onAskRewrite(instruction, quote, shown.revision);
                  } else {
                    onSelect(quote, shown.revision);
                  }
                  setRewriteQuote(null);
                }}
                onApply={(nextMd) => applyLocalRewrite(nextMd)}
                onClose={() => setRewriteQuote(null)}
              />
            )}
            <div
              className="document-body"
              ref={selectionRoot}
              data-quote-menu="local"
              onClick={(e) => {
                if (e.detail >= 3 && doubleClickEditTimer.current !== null) {
                  window.clearTimeout(doubleClickEditTimer.current);
                  doubleClickEditTimer.current = null;
                }
                if (old || draft || isUnderstandingDoc) return;
                if (window.getSelection()?.toString().trim()) {
                  if (doubleClickEditTimer.current !== null) {
                    window.clearTimeout(doubleClickEditTimer.current);
                    doubleClickEditTimer.current = null;
                  }
                  return;
                }
                const el = e.target as HTMLElement | null;
                if (el?.closest("a, button, input, textarea, select, pre")) return;
                const hits = documentMarks.marksAtPoint(e.clientX, e.clientY);
                const hit = hits[0];
                if (!hit) return;
                setRewriteQuote(null);
                setPendingMarkQuote(null);
                setMarkPopoverState({
                  mode: "edit",
                  markId: hit.id,
                  anchor: { x: e.clientX, y: e.clientY + 8 },
                });
              }}
              onDoubleClick={(e) => {
                if (
                  old ||
                  draft ||
                  !client.online ||
                  isUnderstandingDoc ||
                  artifact.source?.mode === "linked"
                )
                  return;
                const target = e.target as HTMLElement | null;
                if (target?.closest("a, button, input, textarea, select, pre"))
                  return;
                if (e.detail !== 2) return;
                if (window.getSelection()?.toString().trim()) return;
                if (doubleClickEditTimer.current !== null) {
                  window.clearTimeout(doubleClickEditTimer.current);
                }
                // Wait briefly so a triple-click (select paragraph) cancels edit entry.
                doubleClickEditTimer.current = window.setTimeout(() => {
                  doubleClickEditTimer.current = null;
                  if (window.getSelection()?.toString().trim()) return;
                  start();
                }, 260);
              }}
            >
              <SafeMarkdown
                state={state}
                catalog={client.contentCatalog}
                onOpen={onOpen}
                documentTitle={shown.title}
              >
                {shown.content.markdown || t("library.artifact.emptyBody")}
              </SafeMarkdown>
            </div>
            <DocumentMarksBar
              pendingQuote={pendingMarkQuote}
              marks={documentMarks.marks}
              loading={documentMarks.loading}
              busy={documentMarks.busy}
              error={documentMarks.error}
              undoMark={documentMarks.undoMark}
              online={client.online}
              onAdd={documentMarks.addMark}
              onUpdate={documentMarks.updateMark}
              onRemove={documentMarks.removeMark}
              onRestoreUndo={documentMarks.restoreRemovedMark}
              onCancelPending={() => setPendingMarkQuote(null)}
              onOpenReader={onOpenReader}
              onJumpToMark={(markId) => void documentMarks.scrollToMark(markId)}
            />
            <SelectionActions
              root={selectionRoot}
              onRewrite={
                !old &&
                !isUnderstandingDoc &&
                artifact.source?.mode !== "linked"
                  ? (text) => {
                      setPendingMarkQuote(null);
                      setMarkPopoverState(null);
                      setRewriteQuote(text);
                    }
                  : undefined
              }
              onQuickHighlight={
                !old && typeof client.readingMarks === "function"
                  ? (text, color: MarkColor, quote) => {
                      setRewriteQuote(null);
                      setPendingMarkQuote(null);
                      setMarkPopoverState(null);
                      void documentMarks.addMark(text, color, "", quote).catch(() => {});
                    }
                  : undefined
              }
              onAddNote={
                !old && typeof client.readingMarks === "function"
                  ? (text, anchor, quote) => {
                      setRewriteQuote(null);
                      setPendingMarkQuote(null);
                      setMarkPopoverState({
                        mode: "create",
                        quote: text,
                        quoteSelection: quote,
                        anchor,
                      });
                    }
                  : undefined
              }
              onAction={(action, text) => {
                if (action === "read")
                  startReading({
                    text,
                    revision: shown.revision,
                    title: shown.title,
                  });
                else
                  onSelect(
                    text,
                    shown.revision,
                    undefined,
                    action === "annotate",
                  );
              }}
            />
            <DocumentMarkPopover
              target={(() => {
                if (!markPopoverState) return null;
                if (markPopoverState.mode === "create") {
                  return {
                    mode: "create",
                    quote: markPopoverState.quote,
                    anchor: markPopoverState.anchor,
                    onSave: async (color, note) => {
                      await documentMarks.addMark(
                        markPopoverState.quote,
                        color,
                        note,
                        markPopoverState.quoteSelection,
                      );
                    },
                  } satisfies DocumentMarkPopoverTarget;
                }
                const liveMark = documentMarks.marks.find(
                  (m) => m.id === markPopoverState.markId,
                );
                if (!liveMark) return null;
                return {
                  mode: "edit",
                  mark: liveMark,
                  anchor: markPopoverState.anchor,
                  onSave: (color, note) =>
                    documentMarks.updateMark(liveMark, color, note),
                  onRemove: () => documentMarks.removeMark(liveMark),
                } satisfies DocumentMarkPopoverTarget;
              })()}
              busy={documentMarks.busy}
              online={client.online}
              onClose={() => setMarkPopoverState(null)}
            />
          </>
        ) : null}
        {shown.content.kind === "image" && (
          <>
            <img
              className="artifact-image"
              src={scopeCloudApiUrl("/api/assets/" + shown.content.assetId)}
              alt={shown.content.alt || shown.title}
            />
            {draft?.content.kind === "image" && (
              <label className="field">
                {t("library.artifact.imageAltLabel")}
                <Textarea
                  aria-label={t("library.artifact.imageAltLabel")}
                  value={draft.content.alt}
                  onChange={(e) =>
                    content({
                      ...(draft.content as Extract<Content, { kind: "image" }>),
                      alt: e.target.value,
                    })
                  }
                />
              </label>
            )}
          </>
        )}
        {shown.content.kind === "interactive" && (
          <InteractiveArtifact
            key={`${artifact.id}:${shown.revision}:${!!draft}`}
            value={
              draft?.content.kind === "interactive"
                ? draft.content
                : shown.content
            }
            onChange={draft ? content : undefined}
            showValidation={showValidation}
            onRequestEdit={
              !draft && !old && artifact.source?.mode !== "linked"
                ? (cell) => {
                    setPendingInteractiveCell(cell ?? null);
                    start();
                  }
                : undefined
            }
            initialFocusCell={draft ? pendingInteractiveCell : null}
            onInitialFocusHandled={() => setPendingInteractiveCell(null)}
          />
        )}
        {shown.content.kind === "website" &&
          (draft?.content.kind === "website" ? (
            <>
              <label className="field">
                {t("library.artifact.websiteUrlLabel")}
                <Input
                  aria-label={t("library.artifact.websiteUrlEditAria")}
                  value={draft.content.url}
                  onChange={(e) =>
                    content({
                      ...(draft.content as Extract<
                        Content,
                        { kind: "website" }
                      >),
                      url: e.target.value,
                    })
                  }
                />
              </label>
              <label className="field">
                {t("library.artifact.descriptionLabel")}
                <Textarea
                  value={draft.content.description}
                  onChange={(e) =>
                    content({
                      ...(draft.content as Extract<
                        Content,
                        { kind: "website" }
                      >),
                      description: e.target.value,
                    })
                  }
                />
              </label>
            </>
          ) : old ? (
            <p>
              {t("library.artifact.historyWebsite", {
                url: shown.content.url,
              })}
            </p>
          ) : (
            <BrowserHost
              client={client}
              key={artifact.id}
              artifact={artifact}
              autoOpen={autoOpenWebsite}
            />
          ))}
        {shown.content.kind === "pdf" && (
          <Suspense
            fallback={<p role="status">{t("library.artifact.pdfLoading")}</p>}
          >
            <PdfReader
              key={shown.content.assetId}
              content={shown.content}
              toolbarTarget={pdfToolbarTarget}
              initialPage={initialPage}
              onSelect={(quote, page, annotation) =>
                onSelect(quote, shown.revision, page, annotation)
              }
              quoteSource={{
                kind: "artifact",
                artifactId: artifact.id,
                projectId: artifact.projectId,
                revision: shown.revision,
                title: shown.title,
              }}
              onRead={(text) =>
                startReading({
                  text,
                  title: shown.title,
                  revision: shown.revision,
                })
              }
            />
          </Suspense>
        )}
        {isPdf && (
          <details className="pdf-file-info">
            <summary>
              {old
                ? t("library.artifact.fileInfoHistory", {
                    revision: shown.revision,
                  })
                : t("library.artifact.fileInfo")}
            </summary>
            <p>
              {shown.title} · v{shown.revision}
            </p>
            <p>
              {actorName(state, artifact.createdBy.actantId)} ·{" "}
              {new Date(shown.createdAt).toLocaleDateString(intlLocale())}
            </p>
            {artifact.source && (
              <p>
                {artifact.source.mode === "linked"
                  ? t("library.artifact.legacySyncCopy")
                  : t("library.common.importedCopy")}
                {" · "}
                {artifact.source.relativePath}
                {artifact.source.connection?.status === "paused" &&
                  t("library.artifact.syncPaused")}
                {artifact.source.connection?.status === "unavailable" &&
                  t("library.artifact.sourceUnavailable")}
                {artifact.source.mode === "linked"
                  ? t("library.artifact.legacySyncHintShort")
                  : t("library.artifact.importedRevisionHintShort", {
                      revision: artifact.source.importedRevision,
                    })}
              </p>
            )}
          </details>
        )}
        {draft?.content.kind === "task" ? (
          <TaskFields
            value={draft.content}
            editable
            state={state}
            catalog={client.contentCatalog}
            collaborators={client.collaborators}
            projectId={artifact.projectId}
            onChange={content}
          />
        ) : shown.content.kind === "task" ? (
          <TaskSummary
            client={!old ? client : undefined}
            value={shown.content}
            artifact={artifact}
            state={state}
            revision={shown.revision}
            onCompose={!old ? () => onTaskInput(false) : undefined}
            onOpen={onOpen}
          />
        ) : null}
        {artifact.content.kind === "task" && !!artifact.content.assigneeId && !draft && !old && (
          <TaskRunPanel
            artifact={artifact}
            state={state}
            client={client}
            onRespond={() => onTaskInput(true)}
            onOpen={onOpen}
          />
        )}
      </article>
      {shown.content.kind === "document" && shown.content.understanding && (
        <section className="understanding-sources">
          <p className="muted">
            {t("library.artifact.summaryRevision", {
              revision: shown.content.understanding.frameRevision,
            })}
          </p>
          {shown.content.understanding.sources.map((ref) => (
            <Button
              unstyled
              key={ref.artifactId + ref.revision}
              onClick={() => onOpen(ref.artifactId, ref.revision)}
            >
              {state.artifacts.find((a) => a.id === ref.artifactId)?.title ??
                client.contentCatalog.find(
                  (entry) => entry.id === ref.artifactId,
                )?.title ??
                t("library.artifact.contentUnavailable")}{" "}
              · v{ref.revision}
            </Button>
          ))}
        </section>
      )}
      <ObjectRelations
        artifact={artifact}
        state={state}
        client={client}
        onOpen={onOpen}
      />
      {confirmAction !== null && (
        <Dialog
          open
          size="sm"
          busy={saving}
          onClose={() => setConfirmAction(null)}
          aria-labelledby="artifact-confirm-title"
        >
          <DialogHeader>
            <DialogTitle id="artifact-confirm-title">
              {confirmAction === "discard"
                ? t("library.artifact.confirmDiscardTitle")
                : confirmAction === "restore"
                  ? t("library.artifact.confirmRestoreTitle", {
                      revision: old?.revision ?? "",
                    })
                  : t("library.artifact.confirmRebaseTitle")}
            </DialogTitle>
            <DialogClose
              disabled={saving}
              onClick={() => setConfirmAction(null)}
            />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {confirmAction === "discard"
                ? t("library.artifact.confirmDiscardDesc", {
                    revision: artifact.revision,
                  })
                : confirmAction === "restore"
                  ? t("library.artifact.confirmRestoreDesc", {
                      old: old?.revision ?? "",
                      next: artifact.revision + 1,
                    })
                  : t("library.artifact.confirmRebaseDesc", {
                      revision: artifact.revision,
                    })}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => setConfirmAction(null)}
            >
              {confirmAction === "discard"
                ? t("library.artifact.continueEditing")
                : confirmAction === "restore"
                  ? t("library.common.cancel")
                  : t("library.artifact.compareAgain")}
            </Button>
            {confirmAction === "discard" ? (
              <Button
                variant="destructive"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setConfirmAction(null);
                  update(null);
                  setError("");
                }}
              >
                {t("library.artifact.discardDraft")}
              </Button>
            ) : confirmAction === "restore" ? (
              <Button
                variant="primary"
                size="sm"
                disabled={saving}
                onClick={() => void restoreOldVersion()}
              >
                {saving
                  ? t("library.artifact.restoring")
                  : t("library.artifact.confirmRestore")}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                disabled={saving}
                onClick={() => {
                  if (draft)
                    update({ ...draft, baseRevision: artifact.revision });
                  setError("");
                  setConfirmAction(null);
                }}
              >
                {t("library.artifact.confirmContinue")}
              </Button>
            )}
          </DialogFooter>
        </Dialog>
      )}
      {tagDialogOpen && effectiveTagEntry && (
        <ContentTagDialog
          open
          contentId={artifact.id}
          title={artifact.title}
          revision={effectiveTagEntry.revision}
          initialTags={effectiveTagEntry.tags}
          client={client}
          onClose={() => setTagDialogOpen(false)}
          onSaved={(result) => {
            setLoadedTagEntry({
              id: result.contentId,
              revision: result.revision,
              tags: result.tags,
              archivedAt: null,
            });
            onNotice(
              t("library.tags.updatedNotice", { title: artifact.title }),
            );
          }}
        />
      )}
      {taskDialogOpen && (
        <CreateTaskFromContentDialog
          open={taskDialogOpen}
          content={{
            id: artifact.id,
            title: artifact.title,
            projectId: artifact.projectId,
            kind: artifact.content.kind,
          }}
          state={state}
          client={client}
          onClose={() => setTaskDialogOpen(false)}
          onCreated={(taskId) => onOpen(taskId)}
          onNotice={onNotice}
        />
      )}
      {protectedArchive && (
        <Dialog
          open
          size="sm"
          busy={lifecycleBusy}
          onClose={() => setProtectedArchive(null)}
          aria-labelledby="artifact-protected-archive-title"
        >
          <DialogHeader>
            <DialogTitle id="artifact-protected-archive-title">
              {t("library.common.confirmArchiveReferencedTitle")}
            </DialogTitle>
            <DialogClose
              disabled={lifecycleBusy}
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
              disabled={lifecycleBusy}
              onClick={() => setProtectedArchive(null)}
            >
              {t("library.common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={lifecycleBusy}
              onClick={() => void archiveCurrent(true)}
            >
              {lifecycleBusy
                ? t("library.common.archiving")
                : t("library.common.archiveAnyway")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}
export function TaskFields({
  value,
  editable,
  state,
  catalog = [],
  collaborators,
  projectId,
  onChange,
}: {
  value: TaskContent;
  editable: boolean;
  state: Workspace;
  catalog?: readonly PlatformContent[];
  collaborators?: readonly CollaboratorView[];
  projectId: string;
  onChange: (c: TaskContent) => void;
}) {
  useLocale();
  const project = state.projects.find((p) => p.id === projectId);
  const assigneeOptions = buildTaskAssigneeOptions({
    actants: state.actants,
    collaborators,
    project,
    currentAssigneeId: value.assigneeId ?? "",
  });
  return (
    <div className="task-fields">
      <label className="field wide">
        {t("library.artifact.taskDescription")}
        <Textarea
          aria-label={t("library.artifact.taskDescription")}
          value={value.description}
          readOnly={!editable}
          onChange={(e) => onChange({ ...value, description: e.target.value })}
        />
      </label>
      <label className="field">
        {t("library.artifact.taskAssignee")}
        <Select
          aria-label={t("library.artifact.taskAssigneeAria")}
          disabled={!editable}
          value={value.assigneeId ?? ""}
          onChange={(e) =>
            onChange({
              ...value,
              assigneeId: e.target.value || null,
              ...(e.target.value === ""
                ? {
                    execution: value.execution === "cancelled" ? "cancelled" : "planned",
                    snoozeUntil: null,
                    watchSourceIds: [],
                  } as const
                : {}),
              model: null,
              reasoningEffort: null,
              assignment: "proposed",
              runRequested: 0,
              notBefore: null,
              everySeconds: null,
            })
          }
        >
          <option value="">{t("library.common.unassigned")}</option>
          {assigneeOptions.members.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ·{" "}
              {a.kind === "human"
                ? t("library.artifact.actorHuman")
                : t("library.artifact.actorAgent")}
            </option>
          ))}
          {assigneeOptions.collaborators.length > 0 && (
            <optgroup label={t("library.common.collaborators")}>
              {assigneeOptions.collaborators.map((a) => (
                <option key={a.id} value={a.id} disabled={a.disabled}>
                  {a.name}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
      </label>
      {isBuiltinMorphzAgent(value.assigneeId ?? "") && (
        <ModelPicker
          label={t("library.artifact.executionModel")}
          value={value.model ?? ""}
          disabled={!editable}
          onChange={(model) => {
            const catalog = modelCatalogCache.get(
              `${applicationIdentity()}:models`,
            ) as ModelCatalog | undefined;
            const nextReasoning =
              catalog?.reasoning && value.reasoningEffort
                ? (resolveReasoningEffort(
                    reasoningLevels(catalog, model),
                    value.reasoningEffort,
                  ) ?? null)
                : value.reasoningEffort;
            onChange({
              ...value,
              model: model || null,
              reasoningEffort: nextReasoning,
            });
          }}
          reasoning={{
            value: value.reasoningEffort ?? undefined,
            onChange: (reasoningEffort) =>
              onChange({ ...value, reasoningEffort: reasoningEffort ?? null }),
            label: t("library.artifact.reasoningEffort"),
          }}
        />
      )}
      <label className="field">
        {t("library.artifact.dueDate")}
        <Input
          type="date"
          aria-label={t("library.artifact.dueDate")}
          disabled={!editable}
          value={value.dueDate ? dueDateDay(value.dueDate) : ""}
          onChange={(e) =>
            onChange({
              ...value,
              dueDate: composeDueDateValue(
                e.target.value,
                value.dueDate ? dueDateTimePart(value.dueDate) : "",
              ),
            })
          }
        />
      </label>
      <label className="field">
        {t("library.artifact.dueTime")}
        <Input
          type="time"
          aria-label={t("library.artifact.dueTime")}
          disabled={!editable}
          value={value.dueDate ? dueDateTimePart(value.dueDate) : ""}
          onChange={(e) =>
            onChange({
              ...value,
              dueDate: composeDueDateValue(
                value.dueDate ? dueDateDay(value.dueDate) : localDay(),
                e.target.value,
              ),
            })
          }
        />
      </label>
      <label className="field">
        {t("library.artifact.assignmentStatus")}
        <Select
          aria-label={t("library.artifact.assignmentStatus")}
          disabled={!editable || !value.assigneeId}
          value={value.assignment}
          onChange={(e) =>
            onChange({
              ...value,
              assignment: e.target.value as TaskContent["assignment"],
            })
          }
        >
          <option value="proposed">
            {!value.assigneeId
              ? t("library.common.unassigned")
              : t("library.artifact.assignmentProposed")}
          </option>
          <option value="accepted">
            {t("library.artifact.assignmentAccepted")}
          </option>
          <option value="declined">
            {t("library.artifact.assignmentDeclined")}
          </option>
        </Select>
      </label>
      <label className="field">
        {t("library.artifact.executionProgress")}
        <Select
          aria-label={t("library.artifact.executionProgress")}
          disabled={
            !editable ||
            !value.assigneeId ||
            state.actants.find((a) => a.id === value.assigneeId)?.kind ===
              "agent"
          }
          value={value.execution}
          onChange={(e) =>
            onChange({
              ...value,
              execution: e.target.value as TaskContent["execution"],
            })
          }
        >
          <option value="planned">{t("library.artifact.execPlanned")}</option>
          <option value="active">{t("library.artifact.execActive")}</option>
          <option value="waiting">{t("library.artifact.execWaiting")}</option>
          <option value="completed">
            {t("library.artifact.execCompleted")}
          </option>
          <option value="cancelled">
            {t("library.artifact.execCancelled")}
          </option>
        </Select>
      </label>
      {isBuiltinMorphzAgent(value.assigneeId ?? "") && (
        <>
          <label className="field">
            {t("library.artifact.startTime")}
            <Input
              type="datetime-local"
              aria-label={t("library.artifact.startTime")}
              disabled={!editable}
              value={
                value.notBefore
                  ? new Date(
                      new Date(value.notBefore).getTime() -
                        new Date(value.notBefore).getTimezoneOffset() * 60000,
                    )
                      .toISOString()
                      .slice(0, 16)
                  : ""
              }
              onChange={(e) =>
                onChange({
                  ...value,
                  notBefore: e.target.value
                    ? new Date(e.target.value).toISOString()
                    : null,
                })
              }
            />
          </label>
          <label className="field">
            {t("library.artifact.intervalLabel")}
            <Input
              type="number"
              min="1"
              max="525600"
              aria-label={t("library.artifact.intervalAria")}
              disabled={!editable}
              placeholder={t("library.artifact.intervalPlaceholder")}
              value={value.everySeconds === null ? "" : value.everySeconds / 60}
              onChange={(e) =>
                onChange({
                  ...value,
                  everySeconds: e.target.value
                    ? Math.max(60, Math.round(Number(e.target.value) * 60))
                    : null,
                })
              }
            />
          </label>
          <label className="field">
            {t("library.artifact.dependsOn")}
            <Select
              multiple
              aria-label={t("library.artifact.dependsOn")}
              disabled={!editable}
              value={value.dependsOnIds}
              onChange={(e) =>
                onChange({
                  ...value,
                  dependsOnIds: Array.from(
                    e.target.selectedOptions,
                    (x) => x.value,
                  ),
                })
              }
            >
              {state.artifacts
                .filter(
                  (a) => a.projectId === projectId && a.content.kind === "task",
                )
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
            </Select>
          </label>
          <label className="field">
            {t("library.artifact.watchSources")}
            <Select
              multiple
              aria-label={t("library.artifact.watchSources")}
              disabled={!editable}
              value={value.watchSourceIds}
              onChange={(e) =>
                onChange({
                  ...value,
                  watchSourceIds: Array.from(
                    e.target.selectedOptions,
                    (x) => x.value,
                  ),
                })
              }
            >
              {[
                ...state.artifacts.filter(
                  (a) => a.projectId === projectId && a.content.kind !== "task",
                ),
                ...catalog.filter(
                  (entry) =>
                    entry.projectId === projectId &&
                    !state.artifacts.some((a) => a.id === entry.id),
                ),
              ].map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </Select>
          </label>
        </>
      )}
    </div>
  );
}
