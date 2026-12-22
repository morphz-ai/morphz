import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import {
  Archive,
  History,
  ListChecks,
  LoaderCircle,
  MessageSquareText,
  Save,
  Sparkles,
  X,
} from "lucide-react";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import type { ScriptLocation } from "../../../packages/core/src/script-delivery.js";
import { quoteSource } from "./text-quote-dom.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import {
  scriptDraftSchema,
  scriptIssues,
  scriptStructureIssues,
  scriptImpact,
  prepareScriptGeneration,
  type ScriptDraft,
  type ScriptGeneration,
  type ScriptItem,
  type ScriptReview,
} from "../../../packages/core/src/script-studio.js";
import { quotedText, type Artifact } from "../../../packages/core/src/model.js";
import type { PlatformContent } from "./platform-client.js";
import type { ScriptDirectoryItem } from "../../../packages/core/src/script-editor.js";
import type {
  ScriptEditorProduction,
  ScriptEditorVersion,
} from "./script-editor-reader.js";
import { useScriptEditorRead } from "./useScriptEditorRead.js";
import { draftKey, scopedStorage, type WorkspaceClient } from "./client.js";
import { useContentDirectory } from "./useContentDirectory.js";
import { scriptFocusReturn } from "./script-studio-focus.js";
import { ScriptCandidates } from "./ScriptCandidates.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { StudioDialog } from "./features/script/StudioDialog.js";
import type { ScriptRun, ScriptComposeResult } from "./ScriptStudio.js";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
  Select,
  TabsList,
  TabsTrigger,
  Textarea,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

const SCRIPT_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

function getScriptStatusLabels() {
  return {
    draft: t("script.status.draft"),
    "in-review": t("script.status.inReview"),
    approved: t("script.status.approved"),
    locked: t("script.status.locked"),
  };
}

function getScriptEventLabels(): Record<
  ScriptItem["events"][number]["action"],
  string
> {
  return {
    submit: t("script.event.submit"),
    approve: t("script.event.approve"),
    "request-changes": t("script.event.requestChanges"),
    lock: t("script.event.lock"),
    unlock: t("script.event.unlock"),
    revise: t("script.event.revise"),
    invalidate: t("script.event.invalidate"),
  };
}

function getAuthorName(
  author: { actantId: string; principalId: string },
  actants: Array<{ id: string; principalId: string; name: string }>,
) {
  return (
    actants.find(
      (a) => a.id === author.actantId && a.principalId === author.principalId,
    )?.name || t("script.common.unnamedParticipant")
  );
}

function formatEventNote(
  resolveTitle: (itemId: string, revision?: number) => string | undefined,
  event: ScriptItem["events"][number],
) {
  // Only translate machine-authored invalidation text, never rewrite a human's note.
  if (event.action !== "invalidate") return event.note;
  const match = /^上游 (.+) 更新至 v(\d+)$/.exec(event.note);
  if (!match) return event.note;
  const title = resolveTitle(match[1]!, Number(match[2]));
  return t("script.event.upstreamUpdated", {
    title: title || t("script.fieldValue.unavailableDoc"),
    revision: match[2]!,
  });
}

type DraftState = { baseRevision: number; draft: ScriptDraft };
type GenerationDraft = {
  selected: string[];
  characters: number;
  instruction: string;
};
type Props = {
  client: WorkspaceClient;
  activeView?: boolean;
  production: ScriptEditorProduction;
  item: ScriptDirectoryItem;
  deliveryTarget?: ScriptLocation & { requestId: string };
  canWrite: boolean;
  run: ScriptRun;
  onReady?: () => void;
  toolbarTarget?: HTMLDivElement | null;
  studioOptions?: ComposerOption[];
  onCompose: (
    text: string,
    generation?: ScriptGeneration,
  ) => ScriptComposeResult;
};
export function ScriptItemEditor(props: Props) {
  useLocale();
  const read = useScriptEditorRead(
    `item:${props.client.boot!.csrfToken}:${props.production.id}:${props.item.id}`,
    props.item.revision,
    () =>
      props.client.readScriptVersion(
        props.production,
        props.item.id,
        props.item.revision,
      ),
    props.activeView ?? true,
  );
  useLayoutEffect(() => {
    if (read.value) props.onReady?.();
  }, [read.value]);
  if (!read.value)
    return (
      <p className="script-hint" role={read.error ? "alert" : "status"}>
        {read.error || t("script.editor.reading")}
      </p>
    );
  return (
    <>
      {read.error && <p role="alert">{read.error}</p>}
      <ScriptItemEditorView
        {...props}
        version={read.value}
        canWrite={
          props.canWrite &&
          !read.pending &&
          read.value.revision === props.item.revision
        }
      />
    </>
  );
}
function ScriptItemEditorView({
  client,
  activeView = true,
  production,
  item,
  deliveryTarget,
  canWrite,
  run,
  onCompose,
  version,
  toolbarTarget,
  studioOptions = [],
}: Props & { version: ScriptEditorVersion }) {
  useLocale();
  const scriptStatusLabels = getScriptStatusLabels();
  const scriptEventLabels = getScriptEventLabels();
  const boot = client.boot!;
  const storage = scopedStorage(`${boot.centerId}:${boot.principalId}`);
  const localKey = draftKey(`script:${production.id}:${item.id}`);
  const current = version.draft;
  const [local, setLocal] = useState<DraftState>(() => {
    const base = storage.readLocal<number>(localKey + ":base", item.revision);
    const saved = scriptDraftSchema.safeParse(
      storage.readLocal<unknown>(`${localKey}:v${base}`, null),
    );
    return saved.success &&
      Number.isSafeInteger(base) &&
      base >= 1 &&
      base <= item.revision
      ? { baseRevision: base, draft: saved.data }
      : { baseRevision: item.revision, draft: structuredClone(current) };
  });
  const [pane, setPane] = useState<
    "edit" | "candidates" | "reviews" | "history" | "checks"
  >("edit");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [noteAction, setNoteAction] = useState<{
    action: "approve" | "request-changes" | "unlock";
    revision: number;
    workflowRevision: number;
  } | null>(null);
  const [generation, setGeneration] = useState<
    ScriptGeneration["purpose"] | null
  >(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [generationDrafts, setGenerationDrafts] = useState<
    Partial<Record<ScriptGeneration["purpose"], GenerationDraft>>
  >({});
  const tabId = useId();
  const metadata = useRef<HTMLDetailsElement>(null);
  const dependencies = useRef<HTMLFieldSetElement>(null);
  const [historyRevision, setHistoryRevision] = useState(item.revision);
  const [quote, setQuote] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [confirmedBase, setConfirmedBase] = useState<DraftState>();
  const editEpoch = useRef(0);
  const saving = useRef(false);
  const focusOwner = useRef<symbol | null>(null);
  const pendingFocusReturn = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    focusOwner.current = Symbol();
    return () => {
      focusOwner.current = null;
      pendingFocusReturn.current = null;
    };
  }, [boot.centerId, boot.principalId, boot.csrfToken, production.id, item.id]);
  useLayoutEffect(() => {
    // The command's exact read may finish before the outer version refresh.
    // Wait for this same editor's real enabled state, not a guessed next frame.
    if (savePending || restoring || !canWrite) return;
    const restore = pendingFocusReturn.current;
    pendingFocusReturn.current = null;
    restore?.();
  }, [canWrite, savePending, restoring]);
  function captureFocusReturn() {
    const owner = focusOwner.current;
    return scriptFocusReturn(
      (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(
        ".script-studio, .script-editor",
      ) ?? null,
      document.activeElement as HTMLElement | null,
      () => {
        const snapshot = client.getSnapshot();
        return (
          owner !== null &&
          focusOwner.current === owner &&
          snapshot?.centerId === boot.centerId &&
          snapshot?.principalId === boot.principalId &&
          snapshot?.csrfToken === boot.csrfToken
        );
      },
    );
  }
  const baseRead = useScriptEditorRead(
    `base:${boot.csrfToken}:${production.id}:${item.id}:${local.baseRevision}`,
    local.baseRevision,
    () => client.readScriptVersion(production, item.id, local.baseRevision),
    activeView &&
      local.baseRevision !== version.revision &&
      confirmedBase?.baseRevision !== local.baseRevision,
  );
  const base =
    local.baseRevision === version.revision
      ? current
      : confirmedBase?.baseRevision === local.baseRevision
        ? confirmedBase.draft
        : baseRead.value?.draft;
  const dirty = !base || JSON.stringify(base) !== JSON.stringify(local.draft);
  const stale = item.revision > local.baseRevision;
  const editable = canWrite && item.status !== "locked";
  const reviewer = production.reviewerPrincipalIds.includes(boot.principalId);
  const reviewerNames =
    production.reviewerPrincipalIds
      .map((principalId) =>
        principalId === boot.principalId
          ? t("script.common.you")
          : boot.workspace.actants.find(
              (a) => a.principalId === principalId && a.kind === "human",
            )?.name || t("script.common.unavailableReviewer"),
      )
      .join(t("script.fieldValue.listSep")) || t("script.fieldValue.unassigned");
  const workflow = {
    productionId: production.id,
    itemId: item.id,
    expectedRevision: item.revision,
    expectedWorkflowRevision: item.workflowRevision,
  };
  const reviewRead = useScriptEditorRead(
    `reviews:${boot.csrfToken}:${production.id}:${item.id}`,
    production.activityRevision,
    () => client.readScriptEditorPage(production, "reviews", item.id),
    activeView && (pane === "reviews" || pane === "checks"),
  );
  const reviews = reviewRead.value?.reviews ?? [];
  const historyRead = useScriptEditorRead(
    `versions:${boot.csrfToken}:${production.id}:${item.id}`,
    production.activityRevision,
    () => client.readScriptEditorPage(production, "versions", item.id),
    activeView && pane === "history",
  );
  const previewRead = useScriptEditorRead(
    `history:${boot.csrfToken}:${production.id}:${item.id}:${historyRevision}`,
    historyRevision,
    () => client.readScriptVersion(production, item.id, historyRevision),
    activeView && pane === "history",
  );
  const eventRead = useScriptEditorRead(
    `events:${boot.csrfToken}:${production.id}:${item.id}`,
    production.activityRevision,
    async () => {
      const page = await client.readScriptEditorPage(
        production,
        "events",
        item.id,
      );
      const titles = new Map<string, string>();
      const targets: Array<{ id: string; revision: number }> = [];
      for (const event of page.events) {
        const match =
          event.action === "invalidate" &&
          /^上游 (.+) 更新至 v(\d+)$/.exec(event.note);
        if (match) {
          targets.push({ id: match[1]!, revision: Number(match[2]) });
        }
      }
      for (let i = 0; i < targets.length; i += 4) {
        const batch = await Promise.all(
          targets.slice(i, i + 4).map(async (target) => {
            const ver = await client.readScriptVersion(
              production,
              target.id,
              target.revision,
            );
            return [`${target.id}:${target.revision}`, ver.draft.title] as const;
          }),
        );
        for (const [key, title] of batch) titles.set(key, title);
      }
      return { ...page, titles };
    },
    activeView && pane === "history",
  );
  const [metadataOpen, setMetadataOpen] = useState(false);
  const dependencyRead = useScriptEditorRead(
    `dependencies:${boot.csrfToken}:${production.id}:${item.id}`,
    `${production.activityRevision}:${local.draft.dependencies.map((ref) => ref.itemId).join(",")}`,
    async () => {
      const versions = new Map<
        string,
        Awaited<
          ReturnType<typeof client.readScriptEditorPage<"versions">>
        >["versions"]
      >();
      const deps = local.draft.dependencies;
      for (let i = 0; i < deps.length; i += 4) {
        const batch = await Promise.all(
          deps.slice(i, i + 4).map(async (ref) => {
            const page = await client.readScriptEditorPage(
              production,
              "versions",
              ref.itemId,
            );
            return [ref.itemId, page.versions] as const;
          }),
        );
        for (const [id, list] of batch) versions.set(id, list);
      }
      return versions;
    },
    activeView && metadataOpen,
  );
  const issues = reviewRead.value
    ? scriptIssues({ head: production, items: production.items, reviews })
    : scriptStructureIssues({ head: production, items: production.items });
  useEffect(() => {
    if (!deliveryTarget) return;
    if (deliveryTarget.candidateId) setPane("candidates");
    else if (deliveryTarget.reviewId) setPane("reviews");
    else if (
      deliveryTarget.revision &&
      (deliveryTarget.revision !== item.revision || dirty)
    ) {
      setHistoryRevision(deliveryTarget.revision);
      setPane("history");
    } else setPane("edit");
  }, [deliveryTarget?.requestId]);
  useEffect(() => {
    const id = deliveryTarget?.candidateId ?? deliveryTarget?.reviewId;
    if (!id) return;
    const element = Array.from(
      document.querySelectorAll<HTMLElement>("[data-script-result-id]"),
    ).find((el) => el.dataset.scriptResultId === id);
    element?.scrollIntoView({ block: "nearest" });
  }, [deliveryTarget?.requestId, pane]);
  // Background refresh only advances a clean reader. It never rebases a dirty draft
  // or rolls back a confirmed newer local save while props are catching up.
  useEffect(() => {
    if (
      item.revision > local.baseRevision &&
      !dirty &&
      !saving.current &&
      !restoring &&
      version.revision === item.revision
    ) {
      setLocal({
        baseRevision: item.revision,
        draft: structuredClone(current),
      });
      setNotice("");
    }
  }, [item.revision, local.baseRevision, version.revision, dirty, restoring]);
  function persist(next: DraftState) {
    setNotice("");
    setLocal(next);
    try {
      storage.writeLocal(`${localKey}:v${next.baseRevision}`, next.draft);
      storage.writeLocal(localKey + ":base", next.baseRevision);
    } catch {
      setError(t("script.editor.localDraftSaveError"));
    }
  }
  function update(patch: Partial<ScriptDraft>) {
    editEpoch.current += 1;
    persist({ ...local, draft: { ...local.draft, ...patch } });
  }
  async function action(work: () => Promise<unknown>) {
    setError("");
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const [pendingGenAfterSave, setPendingGenAfterSave] = useState<
    ScriptGeneration["purpose"] | null
  >(null);
  async function save(): Promise<boolean> {
    if (!editable || !dirty || saving.current) return false;
    const pinnedEditEpoch = editEpoch.current;
    const restoreFocus = captureFocusReturn();
    saving.current = true;
    setSavePending(true);
    try {
      await run(
        {
          action: "revise-item",
          productionId: production.id,
          itemId: item.id,
          expectedRevision: local.baseRevision,
          draft: local.draft,
        },
        { deferFocusReturn: true },
      );
      const fresh = await client.readScriptEditor(production.id);
      const saved = await client.readScriptVersion(fresh, item.id);
      const snapshot = client.getSnapshot();
      if (
        snapshot?.centerId !== boot.centerId ||
        snapshot?.principalId !== boot.principalId ||
        saved.revision <= local.baseRevision
      )
        throw new Error(t("script.editor.saveReceiptMismatch"));
      const next = {
        baseRevision: saved.revision,
        draft: structuredClone(saved.draft),
      };
      setConfirmedBase(next);
      if (editEpoch.current !== pinnedEditEpoch) {
        setNotice(
          t("script.editor.savedWithNewLocal", { revision: saved.revision }),
        );
        return true;
      }
      persist(next);
      setNotice(t("script.editor.saved", { revision: saved.revision }));
      return true;
    } finally {
      saving.current = false;
      // This operation includes its exact-version reads, not only the command.
      // The outer editor's exact-version read can still be pending. Its next
      // enabled commit owns focus return, without polling or extra reads.
      pendingFocusReturn.current = restoreFocus;
      flushSync(() => setSavePending(false));
    }
  }
  async function restoreVersion() {
    if (!editable || dirty || restoring || historyRevision >= item.revision)
      return;
    const pinnedEditEpoch = editEpoch.current;
    const restoreFocus = captureFocusReturn();
    setRestoring(true);
    try {
      await run(
        {
          action: "restore-item",
          productionId: production.id,
          itemId: item.id,
          expectedRevision: item.revision,
          restoreRevision: historyRevision,
        },
        { deferFocusReturn: true },
      );
      const fresh = await client.readScriptEditor(production.id);
      const restored = await client.readScriptVersion(fresh, item.id);
      const snapshot = client.getSnapshot();
      if (
        snapshot?.centerId !== boot.centerId ||
        snapshot?.principalId !== boot.principalId ||
        restored.revision <= item.revision
      )
        throw new Error(t("script.editor.restoreReceiptMismatch"));
      if (editEpoch.current !== pinnedEditEpoch) {
        setNotice(
          t("script.editor.restoredWithNewLocal", {
            revision: restored.revision,
          }),
        );
        return;
      }
      const next = {
        baseRevision: restored.revision,
        draft: structuredClone(restored.draft),
      };
      setConfirmedBase(next);
      persist(next);
      setNotice(t("script.editor.restored", { revision: restored.revision }));
      setPane("edit");
    } finally {
      pendingFocusReturn.current = restoreFocus;
      flushSync(() => setRestoring(false));
    }
  }
  const pinned = (ids: string[]) => {
    const references = [...local.draft.dependencies];
    for (const id of ids)
      if (!references.some((r) => r.itemId === id)) {
        const dependency = production.items.find((i) => i.id === id)!;
        references.push({ itemId: id, revision: dependency.revision });
      }
    return references;
  };
  const draft = local.draft;
  const generationBlocked = !canWrite || dirty || stale;
  const changePane = (next: typeof pane) => {
    setError("");
    setPane(next);
  };
  const controls = (
    <>
      <TabsList
        unstyled
        className="script-tabs"
        aria-label={t("script.editor.viewsAria")}
      >
        {(
          [
            ["edit", t("script.editor.tabBody")],
            ["history", t("script.editor.tabHistory", { revision: item.revision })],
          ] as const
        ).map(([key, label]) => (
          <TabsTrigger
            unstyled
            key={key}
            type="button"
            active={pane === key}
            id={`${tabId}-${key}`}
            aria-controls={`${tabId}-${key}-panel`}
            aria-selected={pane === key}
            data-script-focus-anchor={
              (!toolbarTarget && key === "edit") || undefined
            }
            tabIndex={
              pane === key || (key === "edit" && pane !== "history") ? 0 : -1
            }
            title={
              key === "history"
                ? t("script.editor.tabHistoryTitle")
                : t("script.editor.tabBodyTitle")
            }
            onClick={() => changePane(key)}
            onKeyDown={(event) => {
              const tabs = Array.from(
                event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                  '[role="tab"]',
                ),
              );
              const index = tabs.indexOf(event.currentTarget);
              const next =
                event.key === "ArrowRight"
                  ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft"
                    ? (index + tabs.length - 1) % tabs.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : -1;
              if (next < 0) return;
              event.preventDefault();
              tabs[next]!.click();
              tabs[next]!.focus();
            }}
          >
            {key === "history" && <History aria-hidden="true" />}
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        className="script-guide"
        aria-label={
          item.hasText
            ? t("script.editor.guideRewrite")
            : t("script.editor.guideDraft")
        }
        title={
          item.status === "locked"
            ? t("script.editor.lockedTitle")
            : dirty && canWrite && !stale
              ? t("script.editor.dirtyBeforeGuide")
              : item.hasText
                ? t("script.editor.guideRewrite")
                : t("script.editor.guideDraft")
        }
        disabled={!canWrite || stale || item.status === "locked"}
        onClick={() => {
          const purpose = item.hasText ? "rewrite" : "draft";
          if (dirty) setPendingGenAfterSave(purpose);
          else setGeneration(purpose);
        }}
      >
        <Sparkles />
        <span>
          {item.hasText
            ? t("script.editor.guideRewrite")
            : t("script.editor.guideDraft")}
        </span>
      </Button>
      {pane === "edit" && (
        <Button
          variant={dirty ? "primary" : "ghost"}
          size="icon"
          type="button"
          className="icon-button script-save"
          aria-label={t("script.editor.saveAria")}
          title={
            savePending
              ? t("script.editor.savingTitle")
              : dirty
                ? t("script.editor.saveShortcutTitle")
                : t("script.editor.noUnsavedChanges")
          }
          disabled={!editable || !dirty || restoring || savePending}
          aria-busy={savePending}
          onClick={() => void action(save)}
        >
          {savePending ? (
            <LoaderCircle className="spin" aria-hidden="true" />
          ) : (
            <Save />
          )}
          <span className="visually-hidden">
            {t("script.editor.saveAria")}
          </span>
        </Button>
      )}
      <ComposerOptions
        label={t("script.editor.options")}
        menuLabel={t("script.editor.optionsMenu")}
        below
        options={[
          {
            label: item.currentPendingReviewCount
              ? t("script.editor.menuReviewsWithCount", {
                  count: item.currentPendingReviewCount,
                })
              : t("script.editor.menuReviews"),
            icon: <MessageSquareText />,
            pressed: pane === "reviews",
            onSelect: () => changePane("reviews"),
          },
          {
            label: t("script.editor.menuChecks"),
            icon: <ListChecks />,
            pressed: pane === "checks",
            onSelect: () => changePane("checks"),
          },
          {
            label: t("script.editor.menuContinuity"),
            icon: <ListChecks />,
            onSelect: () => setGeneration("continuity"),
            disabled: generationBlocked,
          },
          {
            label: t("script.editor.menuImpact"),
            icon: <ListChecks />,
            onSelect: () => setGeneration("impact"),
            disabled: generationBlocked,
          },
          ...(production.totals.candidates > 0
            ? [
                {
                  label: item.pendingCandidateCount
                    ? t("script.editor.menuCandidatesWithCount", {
                        count: item.pendingCandidateCount,
                      })
                    : t("script.editor.menuCandidates"),
                  icon: <Archive />,
                  pressed: pane === "candidates",
                  onSelect: () => changePane("candidates"),
                },
              ]
            : []),
          ...studioOptions,
        ]}
      />
      <small
        role="status"
        className={`script-edit-status${dirty || notice ? " is-visible" : " visually-hidden"}`}
      >
        {item.status !== "draft" && <>{scriptStatusLabels[item.status]} · </>}v
        {item.revision}
        {dirty ? t("script.editor.statusUnsavedLocal") : ""}
        {notice ? ` · ${notice}` : ""}
      </small>
    </>
  );
  return (
    <div
      className="script-editor"
      data-pane={pane}
      {...quoteSource({
        kind: "script",
        projectId: production.projectId,
        title: `${production.title} · ${draft.title}`,
        productionId: production.id,
        entryId: item.id,
        revision: local.baseRevision,
      })}
    >
      {toolbarTarget ? (
        createPortal(controls, toolbarTarget)
      ) : (
        <div className="script-local-controls">{controls}</div>
      )}
      {error && (
        <div className="script-error script-editor-error" role="alert">
          <span>{error}</span>
          <Button
            variant="ghost"
            size="xs"
            type="button"
            aria-label={t("script.editor.closeErrorAria")}
            onClick={(event) => {
              event.currentTarget
                .closest(".script-studio, .script-editor")
                ?.querySelector<HTMLElement>("[data-script-focus-anchor]")
                ?.focus({ preventScroll: true });
              setError("");
            }}
          >
            {t("script.common.close")}
          </Button>
        </div>
      )}
      {(baseRead.error ||
        reviewRead.error ||
        historyRead.error ||
        previewRead.error ||
        eventRead.error ||
        dependencyRead.error) && (
        <p role="alert">
          {baseRead.error ||
            reviewRead.error ||
            historyRead.error ||
            previewRead.error ||
            eventRead.error ||
            dependencyRead.error}
        </p>
      )}
      {notice && (
        <div className="script-save-notice">
          <span>{notice}</span>
          <Button
            unstyled
            type="button"
            className="icon-button"
            aria-label={t("script.editor.closeNoticeAria")}
            onClick={() => setNotice("")}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      )}
      {stale && dirty && (
        <p role="alert" className="script-warning">
          {t("script.editor.staleNotice", {
            currentRevision: item.revision,
            baseRevision: local.baseRevision,
          })}
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => {
              editEpoch.current += 1;
              persist({
                baseRevision: item.revision,
                draft: structuredClone(current),
              });
              setNotice(
                t("script.editor.loadedLatestNotice", {
                  baseRevision: local.baseRevision,
                }),
              );
            }}
          >
            {t("script.editor.loadLatestButton")}
          </Button>
        </p>
      )}
      {item.status === "locked" && (
        <p className="script-hint">{t("script.editor.lockedHint")}</p>
      )}
      {pane === "edit" && (
        <div
          id={`${tabId}-edit-panel`}
          aria-labelledby={`${tabId}-edit`}
          className="script-edit-fields"
          role="tabpanel"
          onKeyDown={(e) => {
            if (
              hasPrimaryShortcutModifier(e) &&
              e.key.toLowerCase() === "s" &&
              !e.altKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              if (editable && dirty && !restoring && !savePending)
                void action(save);
            }
          }}
        >
          <Input
            unstyled
            aria-label={t("script.editor.itemTitleAria")}
            data-script-focus-anchor={!!toolbarTarget || undefined}
            value={draft.title}
            disabled={!editable}
            maxLength={180}
            onChange={(e) => update({ title: e.target.value })}
          />
          <Textarea
            unstyled
            className="script-text"
            aria-label={t("script.editor.bodyAria")}
            value={draft.text}
            readOnly={!editable}
            maxLength={100000}
            onChange={(e) => update({ text: e.target.value })}
            onSelect={(e) => {
              const t = e.currentTarget;
              setQuote(
                t.value.slice(t.selectionStart, t.selectionEnd).slice(0, 10000),
              );
            }}
          />
          <details
            ref={metadata}
            className="script-metadata"
            onToggle={(event) => setMetadataOpen(event.currentTarget.open)}
          >
            <summary>{t("script.editor.metadataSummary")}</summary>
            <div className="script-form-grid">
              <label>
                {t("script.field.order")}
                <Input
                  type="number"
                  min={0}
                  max={10000}
                  value={draft.order}
                  disabled={!editable}
                  onChange={(e) => update({ order: Number(e.target.value) })}
                />
              </label>
              <label>
                {t("script.field.basis")}
                <Select
                  value={draft.basis}
                  disabled={!editable}
                  onChange={(e) =>
                    update({ basis: e.target.value as ScriptDraft["basis"] })
                  }
                >
                  <option value="original">
                    {t("script.fieldValue.basisOriginal")}
                  </option>
                  <option value="source">
                    {t("script.fieldValue.basisSource")}
                  </option>
                  <option value="adaptation">
                    {t("script.fieldValue.basisAdaptation")}
                  </option>
                </Select>
              </label>
              {item.kind === "scene" && (
                <label>
                  {t("script.editor.parentEpisode")}
                  <Select
                    aria-label={t("script.editor.parentEpisode")}
                    value={draft.parentId ?? ""}
                    disabled={!editable}
                    onChange={(e) => {
                      if (e.target.value)
                        update({
                          parentId: e.target.value,
                          dependencies: pinned([e.target.value]),
                        });
                    }}
                  >
                    <option value="" disabled>
                      {t("script.common.choose")}
                    </option>
                    {production.items
                      .filter((i) => i.kind === "episode")
                      .map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.title}
                        </option>
                      ))}
                  </Select>
                </label>
              )}
            </div>
            {(
              [
                ["location", t("script.field.location"), 500],
                ["storyTime", t("script.field.storyTime"), 1000],
                [
                  "audienceKnowledge",
                  t("script.field.audienceKnowledge"),
                  5000,
                ],
                [
                  "characterKnowledge",
                  t("script.field.characterKnowledge"),
                  5000,
                ],
                ["setupPayoff", t("script.field.setupPayoff"), 5000],
                ["productionNotes", t("script.field.productionNotes"), 5000],
              ] as const
            ).map(([key, label, max]) => (
              <label key={key}>
                {label}
                <Textarea
                  rows={2}
                  value={draft[key]}
                  disabled={!editable}
                  maxLength={max}
                  onChange={(e) => update({ [key]: e.target.value })}
                />
              </label>
            ))}
            <fieldset>
              <legend>{t("script.editor.charactersLegend")}</legend>
              {production.items
                .filter((i) => i.kind === "character")
                .map((i) => (
                  <label key={i.id} className="script-checkbox">
                    <Checkbox
                      checked={draft.characters.includes(i.id)}
                      disabled={!editable}
                      onChange={(e) =>
                        update({
                          characters: e.target.checked
                            ? [...draft.characters, i.id]
                            : draft.characters.filter((id) => id !== i.id),
                          dependencies: e.target.checked
                            ? pinned([i.id])
                            : draft.dependencies,
                        })
                      }
                    />
                    {i.title}
                  </label>
                ))}
            </fieldset>
            <fieldset ref={dependencies} tabIndex={-1}>
              <legend>{t("script.editor.dependenciesLegend")}</legend>
              <small>{t("script.editor.dependenciesHint")}</small>
              {production.items
                .filter((i) => i.id !== item.id)
                .map((i) => {
                  const ref = draft.dependencies.find((d) => d.itemId === i.id);
                  const required =
                    draft.parentId === i.id || draft.characters.includes(i.id);
                  return (
                    <div key={i.id} className="script-dependency">
                      <label className="script-checkbox">
                        <Checkbox
                          checked={!!ref}
                          disabled={!editable || required}
                          onChange={(e) =>
                            update({
                              dependencies: e.target.checked
                                ? pinned([i.id])
                                : draft.dependencies.filter(
                                    (d) => d.itemId !== i.id,
                                  ),
                            })
                          }
                        />
                        {i.title}
                      </label>
                      {ref && (
                        <Select
                          data-dependency-id={i.id}
                          aria-label={t("script.editor.dependencyVersionAria", {
                            title: i.title,
                          })}
                          disabled={!editable}
                          value={ref.revision}
                          onChange={(e) =>
                            update({
                              dependencies: draft.dependencies.map((d) =>
                                d.itemId === i.id
                                  ? { ...d, revision: Number(e.target.value) }
                                  : d,
                              ),
                            })
                          }
                        >
                          {(
                            dependencyRead.value?.get(i.id) ?? [
                              { revision: ref.revision },
                            ]
                          ).map((v) => (
                            <option key={v.revision} value={v.revision}>
                              v{v.revision}
                              {v.revision === i.revision
                                ? t("script.editor.versionCurrent")
                                : t("script.editor.versionHistory")}
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  );
                })}
            </fieldset>
            <fieldset>
              <legend>{t("script.editor.sourcesLegend")}</legend>
              {draft.sources.map((s, n) => (
                <div key={n} className="script-source">
                  <small>
                    {boot.workspace.artifacts.find((a) => a.id === s.artifactId)
                      ?.title ??
                      client.contentCatalog.find(
                        (entry) => entry.id === s.artifactId,
                      )?.title ??
                      s.artifactId}{" "}
                    · v{s.revision}
                  </small>
                  <blockquote>
                    {s.quote || t("script.fieldValue.wholeVersionRef")}
                  </blockquote>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={!editable}
                    onClick={() =>
                      update({
                        sources: draft.sources.filter((_, i) => i !== n),
                      })
                    }
                  >
                    {t("script.editor.removeSource")}
                  </Button>
                </div>
              ))}
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={!editable || draft.sources.length >= 100}
                onClick={() => setSourceOpen(true)}
              >
                {t("script.editor.addSourceRef")}
              </Button>
              <small>{t("script.editor.sourcesHint")}</small>
            </fieldset>
          </details>
        </div>
      )}
      {pane === "candidates" && (
        <div
          id={`${tabId}-candidates-panel`}
          aria-label={t("script.editor.menuCandidates")}
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
          role="tabpanel"
          className="script-candidates"
        >
          <ScriptCandidates
            client={client}
            activeView={activeView}
            production={production}
            item={item}
            canWrite={canWrite}
            dirty={dirty}
            deliveryTarget={deliveryTarget}
            run={run}
            onShowBody={() => setPane("edit")}
          />
        </div>
      )}
      {pane === "reviews" && (
        <div
          id={`${tabId}-reviews-panel`}
          aria-label={t("script.editor.menuReviews")}
          role="tabpanel"
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
        >
          <section
            className="script-workflow"
            aria-label={t("script.editor.workflowAria")}
          >
            <div className="script-review-context">
              <strong>
                {t("script.editor.reviewHeader", {
                  reviewers: reviewerNames,
                  status:
                    item.status === "draft"
                      ? t("script.editor.notSubmitted")
                      : scriptStatusLabels[item.status],
                  revision: item.revision,
                })}
              </strong>
              <p>
                {item.status === "draft"
                  ? t("script.editor.workflowDraftHint")
                  : item.status === "in-review"
                    ? t("script.editor.workflowInReviewHint")
                    : item.status === "approved"
                      ? t("script.editor.workflowApprovedHint")
                      : t("script.editor.workflowLockedHint")}
              </p>
            </div>
            {item.status === "draft" && (
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={
                  !editable || dirty || stale || item.status !== "draft"
                }
                onClick={() =>
                  void action(() =>
                    run({ action: "submit-review", ...workflow }),
                  )
                }
              >
                {t("script.editor.submitReview")}
              </Button>
            )}
            {reviewer && item.status === "in-review" && (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={!canWrite || dirty || item.status !== "in-review"}
                  onClick={() =>
                    setNoteAction({
                      action: "approve",
                      revision: item.revision,
                      workflowRevision: item.workflowRevision,
                    })
                  }
                >
                  {t("script.editor.approveVersion")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={!canWrite || dirty || item.status !== "in-review"}
                  onClick={() =>
                    setNoteAction({
                      action: "request-changes",
                      revision: item.revision,
                      workflowRevision: item.workflowRevision,
                    })
                  }
                >
                  {t("script.editor.requestChanges")}
                </Button>
              </>
            )}
            {reviewer && item.status === "approved" && (
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={!canWrite || dirty || item.status !== "approved"}
                onClick={() =>
                  void action(() => run({ action: "lock-item", ...workflow }))
                }
              >
                {t("script.editor.lockItem")}
              </Button>
            )}
            {reviewer && item.status === "locked" && (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={!canWrite}
                onClick={() =>
                  setNoteAction({
                    action: "unlock",
                    revision: item.revision,
                    workflowRevision: item.workflowRevision,
                  })
                }
              >
                {t("script.editor.unlockWithReason")}
              </Button>
            )}
          </section>
          <ReviewForm
            item={item}
            production={production}
            run={run}
            disabled={!canWrite || dirty || stale}
            quote={quote}
          />
          {reviews.map((r) => (
            <div
              key={r.id}
              data-script-result-id={r.id}
              data-delivery-target={
                deliveryTarget?.reviewId === r.id || undefined
              }
            >
              <ReviewRow
                key={r.id}
                review={r}
                productionId={production.id}
                run={run}
                disabled={!canWrite}
                authorName={getAuthorName(r.author, boot.workspace.actants)}
              />
            </div>
          ))}
        </div>
      )}
      {pane === "history" && (
        <div
          id={`${tabId}-history-panel`}
          aria-labelledby={`${tabId}-history`}
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
          role="tabpanel"
          className="script-history"
        >
          <label>
            {t("script.editor.viewVersion")}
            <Select
              value={historyRevision}
              onChange={(e) => setHistoryRevision(Number(e.target.value))}
            >
              {(historyRead.value?.versions ?? []).map((v) => (
                <option key={v.revision} value={v.revision}>
                  v{v.revision} ·{" "}
                  {formatDateTime(v.createdAt, SCRIPT_TIME_FORMAT)} ·{" "}
                  {getAuthorName(v.author, boot.workspace.actants)}
                </option>
              ))}
            </Select>
          </label>
          <pre>{previewRead.value?.draft.text}</pre>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            disabled={
              !editable ||
              dirty ||
              restoring ||
              historyRevision >= item.revision
            }
            title={t("script.editor.restoreTitle")}
            onClick={() => void action(restoreVersion)}
          >
            {t("script.editor.restoreButton")}
          </Button>
          <details>
            <summary>{t("script.editor.localDraftsSummary")}</summary>
            {(historyRead.value?.versions ?? [])
              .toSorted((a, b) => a.revision - b.revision)
              .filter(
                (v) =>
                  storage.readLocal(`${localKey}:v${v.revision}`, null) !==
                  null,
              )
              .map((v) => (
                <p key={v.revision}>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={dirty || restoring}
                    onClick={() => {
                      const result = scriptDraftSchema.safeParse(
                        storage.readLocal(`${localKey}:v${v.revision}`, null),
                      );
                      if (result.success) {
                        editEpoch.current += 1;
                        persist({
                          baseRevision: v.revision,
                          draft: result.data,
                        });
                        setPane("edit");
                      }
                    }}
                  >
                    {t("script.editor.restoreLocalDraft", {
                      revision: v.revision,
                    })}
                  </Button>
                </p>
              ))}
          </details>
          <details>
            <summary>{t("script.editor.eventsSummary")}</summary>
            {(eventRead.value?.events ?? []).map((event, n) => (
              <div key={n}>
                <p>
                  v{event.revision} · {scriptEventLabels[event.action]} ·{" "}
                  {getAuthorName(event.author, boot.workspace.actants)} ·{" "}
                  {formatDateTime(event.createdAt, SCRIPT_TIME_FORMAT)}
                  <br />
                  {formatEventNote(
                    (id, revision) =>
                      eventRead.value?.titles.get(`${id}:${revision}`),
                    event,
                  )}
                </p>
                <details>
                  <summary>{t("script.common.traceInfo")}</summary>
                  <small>
                    {event.author.actantId} · {event.author.principalId}
                  </small>
                  <p>{event.note}</p>
                </details>
              </div>
            ))}
          </details>
        </div>
      )}
      {pane === "checks" && (
        <div
          id={`${tabId}-checks-panel`}
          aria-label={t("script.editor.menuChecks")}
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
          role="tabpanel"
        >
          <p className="script-hint">{t("script.editor.checksHint")}</p>
          {issues
            .filter((i) => i.itemId === item.id)
            .map((issue, n) => (
              <div key={n} className="script-issue">
                <p>{issue.message}</p>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => {
                    if (issue.code === "unresolved-review") {
                      flushSync(() => setPane("reviews"));
                      document
                        .getElementById(`${tabId}-reviews-panel`)
                        ?.focus();
                    } else {
                      flushSync(() => setPane("edit"));
                      if (metadata.current) metadata.current.open = true;
                      const control =
                        issue.code === "missing-parent"
                          ? metadata.current?.querySelector<HTMLSelectElement>(
                              `select[aria-label="${t("script.editor.parentEpisode")}"]`,
                            )
                          : Array.from(
                              dependencies.current?.querySelectorAll<HTMLSelectElement>(
                                "select[data-dependency-id]",
                              ) ?? [],
                            ).find(
                              (select) =>
                                select.dataset.dependencyId ===
                                  issue.relatedId && !select.disabled,
                            );
                      (control ?? dependencies.current)?.focus();
                      (control ?? dependencies.current)?.scrollIntoView({
                        block: "center",
                      });
                    }
                  }}
                >
                  {issue.code === "unresolved-review"
                    ? t("script.editor.handleReview")
                    : editable
                      ? t("script.editor.editReferences")
                      : t("script.editor.viewReferences")}
                </Button>
              </div>
            ))}
          {reviewRead.value && !issues.some((i) => i.itemId === item.id) && (
            <p>{t("script.editor.noStructuralIssues")}</p>
          )}
          <p>
            {t("script.editor.impactLabel", {
              items:
                scriptImpact({ head: production, items: production.items }, [
                  item.id,
                ])
                  .map((id) => production.items.find((i) => i.id === id)!.title)
                  .join(t("script.fieldValue.listSep")) ||
                t("script.editor.noDownstream"),
            })}
          </p>
        </div>
      )}
      {noteAction && (
        <NoteDialog
          title={
            noteAction.action === "approve"
              ? t("script.editor.approveVersion")
              : noteAction.action === "unlock"
                ? t("script.editor.unlockWithReason")
                : t("script.editor.requestChanges")
          }
          required={noteAction.action !== "approve"}
          context={t("script.editor.decisionContext", {
            revision: noteAction.revision,
          })}
          blocked={
            noteAction.revision !== item.revision ||
            noteAction.workflowRevision !== item.workflowRevision
              ? t("script.editor.decisionBlocked")
              : undefined
          }
          onClose={() => setNoteAction(null)}
          onSubmit={async (note) => {
            const pinnedWorkflow = {
              ...workflow,
              expectedRevision: noteAction.revision,
              expectedWorkflowRevision: noteAction.workflowRevision,
            };
            if (noteAction.action === "unlock")
              await run({
                action: "unlock-item",
                ...pinnedWorkflow,
                reason: note,
              });
            else
              await run({
                action: "review-decision",
                ...pinnedWorkflow,
                decision: noteAction.action,
                note,
              });
            setNoteAction(null);
          }}
        />
      )}
      {generation && (
        <GenerationDialog
          client={client}
          production={production}
          item={item}
          purpose={generation}
          value={
            generationDrafts[generation] ?? {
              selected: [],
              characters: 8000,
              instruction: "",
            }
          }
          onChange={(value) =>
            setGenerationDrafts((previous) => ({
              ...previous,
              [generation]: value,
            }))
          }
          quote={quote}
          onClose={() => setGeneration(null)}
          onCompose={(text, request) => {
            const result = onCompose(text, request);
            if (result.ok) {
              setGenerationDrafts((previous) => ({
                ...previous,
                [generation]: undefined,
              }));
              setGeneration(null);
            }
            return result;
          }}
        />
      )}
      {pendingGenAfterSave && (
        <Dialog
          open
          size="sm"
          busy={savePending}
          onClose={() => setPendingGenAfterSave(null)}
          aria-labelledby="script-save-before-gen-title"
        >
          <DialogHeader>
            <DialogTitle id="script-save-before-gen-title">
              {t("script.editor.saveBeforeGenTitle")}
            </DialogTitle>
            <DialogClose
              disabled={savePending}
              onClick={() => setPendingGenAfterSave(null)}
            />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t("script.editor.saveBeforeGenDesc")}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              size="sm"
              disabled={savePending}
              onClick={() => setPendingGenAfterSave(null)}
            >
              {t("script.common.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={savePending}
              onClick={() => {
                const purpose = pendingGenAfterSave;
                void action(async () => {
                  const ok = await save();
                  if (ok) {
                    setPendingGenAfterSave(null);
                    setGeneration(purpose);
                  }
                });
              }}
            >
              {savePending
                ? t("script.editor.saving")
                : t("script.editor.saveAndContinue")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {sourceOpen && (
        <SourceDialog
          client={client}
          activeView={activeView}
          projectId={production.projectId}
          onClose={() => setSourceOpen(false)}
          onSubmit={(source) => {
            update({ sources: [...draft.sources, source] });
            setSourceOpen(false);
          }}
        />
      )}
    </div>
  );
}
function NoteDialog({
  title,
  required,
  onClose,
  onSubmit,
  context,
  blocked,
}: {
  title: string;
  required: boolean;
  onClose: () => void;
  onSubmit: (note: string) => Promise<void>;
  context?: string;
  blocked?: string;
}) {
  useLocale();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <StudioDialog title={title} onClose={onClose} compact>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || blocked) return;
          const form = e.currentTarget;
          const restoreFocus = scriptFocusReturn(
            form,
            ((e.nativeEvent as SubmitEvent).submitter as HTMLElement | null) ??
              (document.activeElement as HTMLElement | null),
          );
          setBusy(true);
          setError("");
          try {
            await onSubmit(note);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            // The modal owns this busy state, not the parent command. Wait for
            // its control to be enabled before returning focus after failure.
            if (form.isConnected) flushSync(() => setBusy(false));
            restoreFocus();
          }
        }}
      >
        {context && <p className="script-hint">{context}</p>}
        {blocked && <FieldError>{blocked}</FieldError>}
        <Field>
          {t("script.editor.noteLabel")}
          <Textarea
            aria-label={t("script.editor.noteAria")}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={5000}
            required={required}
            rows={3}
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !!blocked || (required && !note.trim())}
          >
            {t("script.common.confirm")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
function ReviewForm({
  item,
  production,
  run,
  disabled,
  quote: selected,
}: {
  item: ScriptDirectoryItem;
  production: ScriptEditorProduction;
  run: ScriptRun;
  disabled: boolean;
  quote: string;
}) {
  useLocale();
  const [quote, setQuote] = useState(selected);
  const [body, setBody] = useState("");
  const [severity, setSeverity] = useState<ScriptReview["severity"]>("note");
  const [error, setError] = useState("");
  return (
    <form
      className="script-review-form"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          await run({
            action: "add-review",
            productionId: production.id,
            itemId: item.id,
            itemRevision: item.revision,
            quote,
            body,
            severity,
          });
          setBody("");
          setError("");
        } catch (e) {
          setError((e as Error).message);
        }
      }}
    >
      <label>
        {t("script.editor.reviewQuoteLabel", { revision: item.revision })}
        <Textarea
          aria-label={t("script.editor.reviewQuoteAria")}
          rows={2}
          value={quote}
          onChange={(e) => setQuote(e.target.value)}
          maxLength={10000}
          disabled={disabled}
        />
      </label>
      <label>
        {t("script.editor.reviewBodyLabel")}
        <Textarea
          aria-label={t("script.editor.reviewBodyLabel")}
          rows={2}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          required
          maxLength={10000}
          disabled={disabled}
        />
      </label>
      <div className="script-edit-actions">
        <Select
          aria-label={t("script.editor.severityAria")}
          value={severity}
          disabled={disabled}
          onChange={(e) =>
            setSeverity(e.target.value as ScriptReview["severity"])
          }
        >
          <option value="note">{t("script.editor.severityNote")}</option>
          <option value="warning">{t("script.editor.severityWarning")}</option>
          <option value="blocking">
            {t("script.editor.severityBlocking")}
          </option>
        </Select>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={disabled || !body.trim()}
        >
          {t("script.editor.addReview")}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
function ReviewRow({
  review,
  productionId,
  run,
  disabled,
  authorName,
}: {
  review: ScriptReview;
  productionId: string;
  run: ScriptRun;
  disabled: boolean;
  authorName: string;
}) {
  useLocale();
  const [resolving, setResolving] = useState(false);
  return (
    <article className="script-review">
      <small>
        v{review.itemRevision}
        {review.contextRevision
          ? t("script.editor.reviewContextVersion", {
              revision: review.contextRevision,
            })
          : ""}{" "}
        · {authorName} ·{" "}
        {
          {
            note: t("script.editor.severityNote"),
            warning: t("script.editor.severityWarning"),
            blocking: t("script.editor.severityBlocking"),
          }[review.severity]
        }{" "}
        ·{" "}
        {review.resolvedAt
          ? t("script.editor.reviewResolved")
          : review.historicalOnly
            ? t("script.editor.reviewHistorical")
            : t("script.editor.reviewPending")}
      </small>
      <details>
        <summary>{t("script.common.traceInfo")}</summary>
        <small>
          {review.author.actantId} · {review.author.principalId}
        </small>
      </details>
      {review.historicalOnly ? (
        <p className="script-hint">{t("script.editor.reviewHistoricalHint")}</p>
      ) : !review.resolvedAt && review.severity === "blocking" ? (
        <p className="script-warning">
          {t("script.editor.reviewBlockingHint")}
        </p>
      ) : null}
      <blockquote>{review.quote}</blockquote>
      <p>{review.body}</p>
      {review.resolvedAt ? (
        <p>
          {t("script.editor.reviewResolution", {
            resolution: review.resolution ?? "",
          })}
        </p>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          type="button"
          disabled={disabled}
          onClick={() => setResolving(true)}
        >
          {t("script.editor.resolveReviewButton")}
        </Button>
      )}
      {resolving && (
        <NoteDialog
          title={t("script.editor.resolveReviewTitle")}
          required
          onClose={() => setResolving(false)}
          onSubmit={async (resolution) => {
            await run({
              action: "resolve-review",
              productionId,
              reviewId: review.id,
              expectedRevision: review.revision,
              resolution,
            });
            setResolving(false);
          }}
        />
      )}
    </article>
  );
}
function GenerationDialog({
  client,
  production,
  item,
  purpose,
  quote,
  onClose,
  onCompose,
  value,
  onChange,
}: {
  client: WorkspaceClient;
  production: ScriptEditorProduction;
  item: ScriptDirectoryItem;
  purpose: ScriptGeneration["purpose"];
  quote: string;
  onClose: () => void;
  onCompose: (text: string, request: ScriptGeneration) => ScriptComposeResult;
  value: GenerationDraft;
  onChange: (value: GenerationDraft) => void;
}) {
  useLocale();
  // Freeze the whole request context at open. A later refresh must not retarget it.
  const [frozen] = useState(() => structuredClone({ production, item }));
  const { selected, characters, instruction } = value;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const p = frozen.production,
    target = frozen.item;
  const names = {
    draft: t("script.editor.guideDraft"),
    rewrite: t("script.editor.guideRewrite"),
    continuity: t("script.editor.menuContinuity"),
    impact: t("script.editor.menuImpact"),
  };
  return (
    <StudioDialog
      title={t("script.editor.genTitle", { purpose: names[purpose] })}
      onClose={onClose}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          const form = e.currentTarget;
          setBusy(true);
          setError("");
          try {
            const generation = prepareScriptGeneration(
              { head: p, items: p.items },
              {
                productionId: p.id,
                targetId: target.id,
                baseRevision: target.revision,
                contextRevision: p.revision,
                purpose,
                references: selected.map((itemId) => ({
                  itemId,
                  revision: p.items.find((i) => i.id === itemId)!.revision,
                })),
                maxCandidates: 1,
                maxOutputCharacters: characters,
                maxReviewPasses: 1,
              },
            );
            const materials = [
              (await client.readScriptVersion(p, target.id, target.revision))
                .draft,
            ];
            if (JSON.stringify({ brief: p.brief, materials }).length > 120000)
              throw new Error(t("script.editor.genTooLarge"));
            for (const ref of generation.references) {
              materials.push(
                (await client.readScriptVersion(p, ref.itemId, ref.revision))
                  .draft,
              );
              if (JSON.stringify({ brief: p.brief, materials }).length > 120000)
                throw new Error(t("script.editor.genTooLarge"));
            }
            const result = onCompose(
              t("script.editor.genPromptBody", {
                production: p.title,
                target: target.title,
                revision: target.revision,
                purpose: names[purpose],
                instructionPart: instruction
                  ? t("script.editor.genPromptInstruction", { instruction })
                  : "",
                quotePart: quote
                  ? t("script.editor.genPromptQuote", { quote })
                  : "",
                actionClause:
                  purpose === "draft" || purpose === "rewrite"
                    ? t("script.editor.genPromptActionWrite")
                    : t("script.editor.genPromptActionCheck"),
              }),
              generation,
            );
            if (!result.ok) setError(result.error);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            if (form.isConnected) setBusy(false);
          }
        }}
      >
        <p>
          {t("script.editor.genIntro", {
            target: target.title,
            targetRevision: target.revision,
            productionRevision: p.revision,
            purpose: names[purpose],
          })}
        </p>
        <Field>
          {t("script.editor.genInstructionLabel")}
          <Textarea
            aria-label={t("script.editor.genInstructionLabel")}
            rows={3}
            maxLength={5000}
            disabled={busy}
            value={instruction}
            onChange={(e) =>
              onChange({ ...value, instruction: e.target.value })
            }
          />
        </Field>
        {quote && <blockquote>{quote}</blockquote>}
        <details>
          <summary>{t("script.editor.genExtrasSummary")}</summary>
          <div className="max-h-48 overflow-y-auto flex flex-col gap-1 mt-1">
            {p.items
              .filter((i) => i.id !== target.id)
              .map((i) => (
                <label key={i.id} className="script-checkbox">
                  <Checkbox
                    disabled={busy}
                    checked={selected.includes(i.id)}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        selected: e.target.checked
                          ? [...selected, i.id]
                          : selected.filter((id) => id !== i.id),
                      })
                    }
                  />
                  {i.title} · v{i.revision}
                </label>
              ))}
          </div>
        </details>
        <div className="script-form-grid">
          <Field>
            {t("script.editor.genMaxChars")}
            <Input
              type="number"
              min={100}
              max={50000}
              disabled={busy}
              value={characters}
              onChange={(e) =>
                onChange({ ...value, characters: Number(e.target.value) })
              }
            />
          </Field>
        </div>
        <p className="script-hint">{t("script.editor.genHint")}</p>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy}
          >
            {t("script.editor.genSubmit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
function SourceDialog({
  client,
  activeView,
  projectId,
  onClose,
  onSubmit,
}: {
  client: WorkspaceClient;
  activeView: boolean;
  projectId: string;
  onClose: () => void;
  onSubmit: (reference: ScriptDraft["sources"][number]) => void;
}) {
  useLocale();
  const [query, setQuery] = useState("");
  const directory = useContentDirectory(
    client,
    {
      projectId,
      appIds: ["morphz.objects"],
      kinds: ["document", "pdf", "interactive"],
      availability: "available",
      query,
      sort: "updated",
    },
    activeView,
  );
  const loaded = client.boot!.workspace.artifacts.filter(
    (a) =>
      a.projectId === projectId &&
      ["document", "pdf", "interactive"].includes(a.content.kind),
  );
  const search = query.trim().toLocaleLowerCase();
  const visibleLoaded = loaded.filter((artifact) =>
    artifact.title.toLocaleLowerCase().includes(search),
  );
  const loadedIds = new Set(loaded.map((artifact) => artifact.id));
  const [picked, setPicked] = useState<Artifact | PlatformContent | null>(null);
  const available = [
    ...visibleLoaded,
    ...directory.items.filter((entry) => !loadedIds.has(entry.id)),
  ];
  const artifacts =
    picked &&
    picked.projectId === projectId &&
    !available.some((entry) => entry.id === picked.id)
      ? [...available, picked]
      : available;
  const [artifactId, setArtifactId] = useState("");
  const [revision, setRevision] = useState(1);
  const [quote, setQuote] = useState("");
  const [error, setError] = useState("");
  const originalRead = useScriptEditorRead(
    `source:${client.boot!.csrfToken}:${artifactId}:${revision}`,
    revision,
    () => client.resolveArtifact(artifactId, revision),
    activeView && !!artifactId,
  );
  const artifact =
    originalRead.value ?? loaded.find((a) => a.id === artifactId);
  const selected = artifacts.find((a) => a.id === artifactId);
  const version = artifact?.versions.find((v) => v.revision === revision);
  const headRevision = selected
    ? "content" in selected
      ? selected.revision
      : Number(selected.observedVersionRef) || 1
    : 0;
  return (
    <StudioDialog title={t("script.editor.addSourceRef")} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (
            !version ||
            (quote && !quotedText(version.content).includes(quote))
          ) {
            setError(t("script.editor.sourceQuoteMismatch"));
            return;
          }
          onSubmit({ artifactId, revision, quote });
        }}
      >
        <CollectionSearch
          type="search"
          className="w-full"
          label={t("script.editor.sourceSearchLabel")}
          clearLabel={t("script.editor.sourceSearchClear")}
          placeholder={t("script.editor.sourceSearchPlaceholder")}
          value={query}
          onChange={setQuery}
        />
        <Field>
          {t("script.editor.sourceArtifactLabel")}
          <Select
            value={artifactId}
            required
            onChange={(e) => {
              setArtifactId(e.target.value);
              const chosen = artifacts.find((a) => a.id === e.target.value);
              setPicked(chosen ?? null);
              setRevision(
                chosen
                  ? "content" in chosen
                    ? chosen.revision
                    : Number(chosen.observedVersionRef) || 1
                  : 1,
              );
              setQuote("");
              if (chosen && !("content" in chosen))
                void client
                  .resolveArtifact(chosen.id)
                  .catch((cause) =>
                    setError(
                      cause instanceof Error
                        ? cause.message
                        : t("script.editor.sourceUnreadable"),
                    ),
                  );
            }}
          >
            <option value="">
              {t("script.editor.sourceSelectPlaceholder")}
            </option>
            {artifacts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </Select>
        </Field>
        {directory.error && (
          <FieldError className="flex flex-wrap items-center gap-2">
            <span>{directory.error}</span>
            <Button variant="link" size="xs" onClick={directory.retry}>
              {t("script.common.retry")}
            </Button>
          </FieldError>
        )}
        {directory.nextCursor && (
          <Button
            variant="secondary"
            size="sm"
            className="self-start"
            disabled={directory.busy}
            onClick={() => void directory.loadMore()}
          >
            {directory.busy
              ? t("script.common.loading")
              : t("script.common.loadMore")}
          </Button>
        )}
        {selected && (
          <Field>
            {t("script.editor.sourceVersionLabel")}
            <Select
              value={revision}
              onChange={(e) => {
                setRevision(Number(e.target.value));
                setQuote("");
                if (
                  !artifact?.versions.some(
                    (item) => item.revision === Number(e.target.value),
                  )
                )
                  void client
                    .resolveArtifact(artifactId, Number(e.target.value))
                    .catch((cause) =>
                      setError(
                        cause instanceof Error
                          ? cause.message
                          : t("script.editor.sourceVersionUnreadable"),
                      ),
                    );
              }}
            >
              {Array.from(
                { length: headRevision },
                (_, index) => index + 1,
              ).map((availableRevision) => (
                <option key={availableRevision} value={availableRevision}>
                  v{availableRevision}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {version && (
          <pre className="script-source-preview">
            {quotedText(version.content)}
          </pre>
        )}
        <Field>
          {t("script.editor.sourceQuoteLabel")}
          <Textarea
            rows={3}
            maxLength={10000}
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={!version}
          >
            {t("script.editor.sourceSubmit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
