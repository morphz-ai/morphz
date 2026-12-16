import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Lightbulb,
  ListChecks,
  PanelLeft,
  Plus,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import type {
  WritingDocumentSummary,
  WritingDraft,
  WritingMetrics,
  WritingModels,
  WritingPreferences,
  WritingRecord,
  WritingRequest,
  WritingReviewResult,
  WritingStore,
} from "../../../../writing/public/app.mjs";
import {
  completionRange,
  completionText,
  rebaseCompletion,
  reviewRange,
} from "../../../../writing/public/writing-range.mjs";
import type { ApplicationInstance } from "../../../../../packages/core/src/applications.js";
import type { InProcessAppHostContext } from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import type { WorkspaceClient } from "../../client.js";
import { Button, Input } from "../../components/ui/index.js";
import { draftOwner } from "../../local-preferences.js";
import type { ProjectAssociationOutcome } from "../../ProjectAssociationDialog.js";
import "../../desktop.js";
import {
  RichMarkdownEditor,
  type RichMarkdownEditorHandle,
  type RichMarkdownSelectionSnapshot,
} from "../content/RichMarkdownEditor.js";
import { platformWritingStore } from "./writer-store.js";
import { WritingLibraryDialog, WritingSettingsDialog } from "./WritingDialogs.js";

const COUNT_FORMAT = new Intl.NumberFormat("zh-CN");
const MANUSCRIPT_IMPORT_LIMIT = 512 * 1024;
const LIBRARY_PAGE_SIZE = 20;
const SAVE_DELAY_MS = 650;

type ActiveManuscript = {
  id: string;
  revision: number;
  title: string;
  text: string;
  projectId?: string;
};

type CompletionAnchor = {
  manuscript: ActiveManuscript;
  body: string;
  caret: number;
  text: string;
  typedPrefix: string;
  pending: boolean;
  committed: boolean;
  controller: AbortController;
};

type ReviewAnchor = {
  id: string;
  revision: number;
  offset: number;
  controller: AbortController;
};

type ReviewResultSnapshot = {
  anchor: ReviewAnchor;
  result: WritingReviewResult;
};

type CompanionPanel = "proof" | "ideas" | null;

export type WritingTarget = {
  artifactId: string;
  requestId: string;
};

function unwrapBridgeError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return new Error(
      error.message.replace(
        /^Error invoking remote method '[^']+': (?:Error: )?/u,
        "",
      ),
    );
  }
  return new Error(fallback);
}

function explicitOpenStorageKey(viewId: string): string {
  return `morphz:writing-explicit-open:${viewId}`;
}

function readExplicitOpenId(viewId: string): string | null {
  try {
    return window.sessionStorage.getItem(explicitOpenStorageKey(viewId)) || null;
  } catch {
    return null;
  }
}

function writeExplicitOpenId(viewId: string, id: string) {
  try {
    window.sessionStorage.setItem(explicitOpenStorageKey(viewId), id);
  } catch {
    /* Ignore storage failures in restricted contexts. */
  }
}

function clearExplicitOpenId(viewId: string) {
  try {
    window.sessionStorage.removeItem(explicitOpenStorageKey(viewId));
  } catch {
    /* Ignore storage failures in restricted contexts. */
  }
}

export function WritingWorkspace({
  projectId,
  viewId,
  client,
  active,
  instance,
  target = null,
  globalLibrary = false,
  projectTitles,
  onOpenInLibrary,
  onOpenReader,
  onAssociateProject,
  onActiveDocumentChange,
  onTargetConsumed,
  onNotice,
  toolbarTarget = null,
}: {
  projectId: string;
  viewId: string;
  client: WorkspaceClient;
  active: boolean;
  instance?: ApplicationInstance;
  target?: WritingTarget | null;
  globalLibrary?: boolean;
  projectTitles?: ReadonlyMap<string, string>;
  onOpenInLibrary?: (id: string) => void;
  onOpenReader?: (id: string) => void;
  onAssociateProject?: (request: {
    appId?: string;
    instanceId?: string;
    resourceId: string;
    resourceKind: string;
    title: string;
    currentProjectId?: string | null;
  }) => Promise<ProjectAssociationOutcome>;
  onActiveDocumentChange?: (doc: WritingDocumentSummary | null) => void;
  onTargetConsumed?: (requestId: string) => void;
  onNotice?: (message: string) => void;
  toolbarTarget?: HTMLElement | null;
  sdkContext?: InProcessAppHostContext;
}) {
  const editorRef = useRef<RichMarkdownEditorHandle>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const visibleRef = useRef(active);
  const unmountedRef = useRef(false);

  const globalLibraryRef = useRef(globalLibrary);
  const projectTitlesRef = useRef(projectTitles);
  const allowedDocIdsRef = useRef(new Set<string>());
  const instanceRef = useRef(instance);
  const activeDocIdRef = useRef<string | null>(null);
  const handledTargetKeyRef = useRef<string | null>(null);
  const lastCatalogVersionRef = useRef(client.contentCatalogVersion);
  const clientRef = useRef(client);
  clientRef.current = client;

  const callbacksRef = useRef({
    onOpenInLibrary,
    onOpenReader,
    onAssociateProject,
    onActiveDocumentChange,
    onTargetConsumed,
    onNotice,
  });
  globalLibraryRef.current = globalLibrary;
  projectTitlesRef.current = projectTitles;
  instanceRef.current = instance;
  callbacksRef.current = {
    onOpenInLibrary,
    onOpenReader,
    onAssociateProject,
    onActiveDocumentChange,
    onTargetConsumed,
    onNotice,
  };

  const identity = client.boot;
  const scope = identity ? `${identity.centerId}:${identity.principalId}` : "";
  const generation = identity?.csrfToken;

  const instanceArtifactId =
    typeof instance?.state.artifactId === "string"
      ? instance.state.artifactId
      : null;
  const instanceNavId =
    typeof instance?.state.navigationId === "string"
      ? instance.state.navigationId
      : "";
  if (target?.artifactId) {
    allowedDocIdsRef.current.add(target.artifactId);
    writeExplicitOpenId(viewId, target.artifactId);
  } else {
    const rememberedExplicitId = readExplicitOpenId(viewId);
    if (rememberedExplicitId) {
      allowedDocIdsRef.current.add(rememberedExplicitId);
    }
  }

  // Authoritative mutable workspace state for async save/stream/timer closures
  const dbRef = useRef<WritingStore | null>(null);
  const loadedRef = useRef(false);
  const currentRef = useRef<ActiveManuscript | null>(null);
  const titleRef = useRef("");
  const markdownRef = useRef("");
  const revisionRef = useRef(0);
  const savePromiseRef = useRef<Promise<void> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blockedRef = useRef<WritingDraft | null>(null);
  const recoveryRef = useRef<WritingDraft | null>(null);
  const unsavedRef = useRef(false);
  const navigationRef = useRef(false);
  const composingRef = useRef(false);
  const applyingRef = useRef(false);
  const pendingExternalOpenIdRef = useRef<string | null>(null);
  const lastPlainSelectionRef = useRef<[number, number] | null>(null);

  const completionRef = useRef<CompletionAnchor | null>(null);
  const completionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inspectionRef = useRef<ReviewAnchor | null>(null);
  const reviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reviewResultRef = useRef<ReviewResultSnapshot | null>(null);
  const reviewErrorRef = useRef<string | null>(null);
  const lastAutomaticFocusRef = useRef<string | null>(null);
  const panelRef = useRef<CompanionPanel>(null);
  const unseenRef = useRef<{ proof: boolean; ideas: boolean }>({
    proof: false,
    ideas: false,
  });

  const configRef = useRef<WritingModels | null>(null);
  const preferencesRef = useRef<WritingPreferences>({
    model: null,
    thinking: false,
    auto: false,
    review: false,
    measure: false,
  });

  const directoryRef = useRef<{
    next: { key: string; contentId: string } | null;
    loading: boolean;
    query: string;
  }>({ next: null, loading: false, query: "" });
  const searchDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // React presentation state
  const [ready, setReady] = useState(false);
  const [docKey, setDocKey] = useState("init");
  const [titleValue, setTitleValue] = useState("");
  const [markdown, setMarkdown] = useState("");
  const [charCountText, setCharCountText] = useState("");
  const [savedStatus, setSavedStatus] = useState<{
    text: string;
    warning: boolean;
  }>({ text: "打开文稿中", warning: false });
  const [keepDraftVisible, setKeepDraftVisible] = useState(false);

  const [writingStatus, setWritingStatus] = useState<{
    text: string;
    warning: boolean;
  }>({ text: "", warning: false });
  const [aiLoading, setAiLoading] = useState(false);
  const [suggestDisabled, setSuggestDisabled] = useState(true);
  const [acceptVisible, setAcceptVisible] = useState(false);
  const [dismissVisible, setDismissVisible] = useState(false);

  const [panel, setPanelState] = useState<CompanionPanel>(null);
  const [proofDotVisible, setProofDotVisible] = useState(false);
  const [ideasDotVisible, setIdeasDotVisible] = useState(false);
  const [reviewScopeText, setReviewScopeText] = useState("光标所在段落");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewStatus, setReviewStatus] = useState<{
    text: string;
    warning: boolean;
  }>({ text: "", warning: false });
  const [reviewData, setReviewData] = useState<{
    anchor: ReviewAnchor;
    result: WritingReviewResult;
    stale: boolean;
  } | null>(null);

  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryTitleSearch, setLibraryTitleSearch] = useState(true);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryStatus, setLibraryStatus] = useState<{
    text: string;
    warning: boolean;
  }>({ text: "", warning: false });
  const [libraryEntries, setLibraryEntries] = useState<WritingRecord[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryHasMore, setLibraryHasMore] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [configState, setConfigState] = useState<WritingModels | null>(null);
  const [settingsStatus, setSettingsStatus] = useState("");
  const [preferencesState, setPreferencesState] = useState<WritingPreferences>(
    preferencesRef.current,
  );
  const [metricsState, setMetricsState] = useState<WritingMetrics | null>(null);

  function syncInstanceArtifactId(docId: string | null) {
    const currentInstance = instanceRef.current;
    const currentArtifactId =
      typeof currentInstance?.state.artifactId === "string"
        ? currentInstance.state.artifactId
        : null;
    if (!currentInstance || !client.online || currentArtifactId === docId) {
      return;
    }
    const nextState = { ...currentInstance.state };
    if (docId) nextState.artifactId = docId;
    else delete nextState.artifactId;
    void client
      .execute({
        type: "set-application-state",
        instanceId: currentInstance.id,
        expectedRevision: currentInstance.revision,
        state: nextState,
      })
      .catch(() => {});
  }

  function syncActiveDocument(doc: ActiveManuscript | null) {
    const summary: WritingDocumentSummary | null =
      doc && doc.revision
        ? {
            id: doc.id,
            revision: doc.revision,
            title: doc.title || titleRef.current.trim() || "未命名文稿",
            ...(doc.projectId ? { projectId: doc.projectId } : {}),
          }
        : null;
    activeDocIdRef.current = summary?.id ?? null;
    if (summary?.id) {
      allowedDocIdsRef.current.add(summary.id);
      syncInstanceArtifactId(summary.id);
    } else {
      syncInstanceArtifactId(null);
    }
    callbacksRef.current.onActiveDocumentChange?.(summary);
  }

  function showSaved(message: string, warning = false) {
    setSavedStatus({ text: message, warning });
    setKeepDraftVisible(Boolean(blockedRef.current || recoveryRef.current));
  }

  function getEditorSnapshot(): RichMarkdownSelectionSnapshot {
    if (editorRef.current) return editorRef.current.getSnapshot();
    const text = markdownRef.current;
    return {
      markdown: text,
      plainText: text,
      selectionStart: 0,
      selectionEnd: 0,
      pmFrom: 0,
      pmTo: 0,
      focused: false,
      composing: composingRef.current,
      sourceMode: false,
    };
  }

  function updateMetricsCount(plainOrMarkdown?: string) {
    const raw = plainOrMarkdown ?? getEditorSnapshot().plainText;
    const chars = raw.replace(/\s/gu, "").length;
    setCharCountText(chars ? `${COUNT_FORMAT.format(chars)} 字符` : "");
  }

  function currentModel() {
    return configRef.current?.models.find(
      (model) => model.alias === preferencesRef.current.model,
    );
  }

  function constrainThinking() {
    const selected = currentModel();
    if (!selected?.thinkingOn) preferencesRef.current.thinking = false;
    else if (!selected.thinkingOff) preferencesRef.current.thinking = true;
  }

  function completionEligible(snap = getEditorSnapshot()): boolean {
    return Boolean(
      currentRef.current &&
        currentModel() &&
        !composingRef.current &&
        !snap.composing &&
        visibleRef.current &&
        !document.hidden &&
        snap.focused &&
        snap.selectionStart === snap.selectionEnd &&
        snap.plainText.trim(),
    );
  }

  function atCompletion(
    anchor: CompletionAnchor,
    snap = getEditorSnapshot(),
  ): boolean {
    return (
      completionEligible(snap) &&
      currentRef.current === anchor.manuscript &&
      snap.plainText === anchor.body &&
      snap.selectionStart === anchor.caret
    );
  }

  function renderCompletionPreview(
    { showCompletion = true }: { showCompletion?: boolean } = {},
    snap = getEditorSnapshot(),
  ) {
    const activeAnchor = completionRef.current;
    const atAnchor = Boolean(
      showCompletion && activeAnchor && atCompletion(activeAnchor, snap),
    );
    const remaining =
      atAnchor && activeAnchor ? completionText(activeAnchor) : "";
    if (!snap.sourceMode) {
      editorRef.current?.setGhostText(
        remaining ? { pos: snap.pmFrom, text: remaining } : null,
      );
    }
    setAcceptVisible(Boolean(remaining && activeAnchor?.committed));
    setDismissVisible(Boolean(activeAnchor));
    setAiLoading(Boolean(activeAnchor?.pending && atAnchor && !remaining));
    setSuggestDisabled(
      Boolean(!configRef.current || !snap.plainText.trim() || composingRef.current),
    );
  }

  function stopCompletion({ redraw = true }: { redraw?: boolean } = {}) {
    if (completionTimerRef.current) {
      clearTimeout(completionTimerRef.current);
      completionTimerRef.current = null;
    }
    const previous = completionRef.current;
    completionRef.current = null;
    previous?.controller.abort();
    setWritingStatus({ text: "", warning: false });
    if (redraw) {
      renderCompletionPreview({ showCompletion: false });
    } else {
      editorRef.current?.setGhostText(null);
      setAcceptVisible(false);
      setDismissVisible(false);
      setAiLoading(false);
    }
  }

  function stopReview() {
    if (reviewTimerRef.current) {
      clearTimeout(reviewTimerRef.current);
      reviewTimerRef.current = null;
    }
    const previous = inspectionRef.current;
    inspectionRef.current = null;
    previous?.controller.abort();
  }

  function renderReview(snap = getEditorSnapshot()) {
    const activePanel = panelRef.current;
    const proof = activePanel === "proof";
    setProofDotVisible(unseenRef.current.proof);
    setIdeasDotVisible(unseenRef.current.ideas);

    if (!activePanel) return;
    setReviewScopeText(
      snap.selectionStart === snap.selectionEnd ? "光标所在段落" : "选中的文字",
    );
    const hasText = Boolean(snap.plainText.trim());
    const busy = Boolean(inspectionRef.current);
    setReviewBusy(!configRef.current || busy || !hasText);

    if (busy) {
      setReviewData(null);
      setReviewStatus({
        text: proof ? "正在查看这段文字…" : "正在构思…",
        warning: false,
      });
      return;
    }
    if (reviewErrorRef.current) {
      setReviewData(null);
      setReviewStatus({ text: reviewErrorRef.current, warning: true });
      return;
    }
    const currentResult = reviewResultRef.current;
    if (!currentResult) {
      setReviewData(null);
      setReviewStatus({
        text: proof
          ? "检查用词、逻辑和时间线，把需要核实的地方标出来。"
          : "从这段文字出发，看看接下来可以怎么写。",
        warning: false,
      });
      return;
    }
    const { anchor, result } = currentResult;
    const stale = revisionRef.current !== anchor.revision;
    const items = proof ? result.findings : result.ideas;
    setReviewData({ anchor, result, stale });
    setReviewStatus({
      text: stale
        ? "文稿已修改，以下是此前的建议。"
        : proof && result.unmatched
          ? `有 ${result.unmatched} 条建议的引文与原稿不符，未列入。`
          : proof && !items.length
            ? "这段暂未发现需要提醒的地方。"
            : "",
      warning: false,
    });
  }

  function snapshotDraft(): WritingDraft {
    return {
      id: currentRef.current!.id,
      editor: draftOwner,
      revision: currentRef.current!.revision,
      command: crypto.randomUUID(),
      title: titleRef.current,
      text: markdownRef.current,
    };
  }

  function flushSave(): Promise<void> | null {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (savePromiseRef.current || !unsavedRef.current || !currentRef.current) {
      return savePromiseRef.current;
    }
    const db = dbRef.current;
    if (!db) return null;

    savePromiseRef.current = (async () => {
      showSaved("保存中");
      while (unsavedRef.current && currentRef.current) {
        unsavedRef.current = false;
        const draft = snapshotDraft();
        try {
          const result = await db.save(draft);
          if (unmountedRef.current || currentRef.current?.id !== draft.id) {
            break;
          }
          if (result.status === "conflict") {
            blockedRef.current = draft;
            showSaved("有其他版本", true);
          } else {
            const firstSave = currentRef.current.revision === 0;
            currentRef.current.id = result.record.id;
            currentRef.current.revision = result.record.revision;
            currentRef.current.title = result.record.title;
            if (result.record.projectId) {
              currentRef.current.projectId = result.record.projectId;
            }
            if (firstSave) {
              await db.preference("active-document", currentRef.current.id);
            }
            blockedRef.current = null;
            showSaved(recoveryRef.current ? "有待恢复草稿" : "已保存");
            syncActiveDocument(currentRef.current);
          }
        } catch (error) {
          unsavedRef.current = true;
          showSaved(
            error instanceof Error && error.name === "QuotaExceededError"
              ? "存储空间不足"
              : "未保存，请导出",
            true,
          );
          break;
        }
      }
    })().finally(() => {
      savePromiseRef.current = null;
    });
    return savePromiseRef.current;
  }

  function queueSave() {
    unsavedRef.current = true;
    const db = dbRef.current;
    if (SAVE_DELAY_MS && db && currentRef.current) {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      try {
        db.stage?.(snapshotDraft());
        showSaved("保存中");
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          void flushSave();
        }, SAVE_DELAY_MS);
        return;
      } catch {
        // Fall through to immediate save if staging fails.
      }
    }
    void flushSave();
  }

  async function openDocument(
    record: {
      id: string;
      revision: number;
      title: string;
      text?: string;
      projectId?: string;
    } | null,
    { focus = true }: { focus?: boolean } = {},
  ) {
    if (!record || navigationRef.current) return;
    const db = dbRef.current;
    if (!db) return;
    navigationRef.current = true;
    try {
      await flushSave();
      stopCompletion({ redraw: false });
      stopReview();
      revisionRef.current += 1;
      reviewResultRef.current = null;
      reviewErrorRef.current = null;
      lastAutomaticFocusRef.current = null;
      blockedRef.current = null;
      unseenRef.current = { proof: false, ideas: false };
      recoveryRef.current = await db.recovery(record.id);

      const cleanTitle = record.title === "未命名文稿" ? "" : record.title;
      const bodyText = record.text ?? "";
      currentRef.current = {
        id: record.id,
        revision: record.revision,
        title: cleanTitle,
        text: bodyText,
        ...(record.projectId ? { projectId: record.projectId } : {}),
      };
      titleRef.current = cleanTitle;
      markdownRef.current = bodyText;
      lastPlainSelectionRef.current = null;
      unsavedRef.current = false;

      setDocKey(`${record.id}:${revisionRef.current}`);
      setTitleValue(cleanTitle);
      setMarkdown(bodyText);
      setLibraryOpen(false);
      showSaved(
        recoveryRef.current ? "有待恢复草稿" : record.revision ? "已保存" : "",
      );
      syncActiveDocument(currentRef.current);
      requestAnimationFrame(() => {
        if (unmountedRef.current) return;
        updateMetricsCount();
        renderCompletionPreview({ showCompletion: false });
        renderReview();
        if (focus) editorRef.current?.focus("end");
      });

      if (record.revision > 0) {
        await db.preference("active-document", currentRef.current.id);
      }
    } finally {
      navigationRef.current = false;
    }
  }

  async function makeDocument(name = "", text = "") {
    const db = dbRef.current;
    if (!db) throw new Error("文稿存储暂未就绪。");
    const id = crypto.randomUUID();
    const saved = await db.save({
      id,
      editor: draftOwner,
      revision: 0,
      command: crypto.randomUUID(),
      title: name,
      text,
    });
    if (saved.status !== "saved") {
      throw new Error("暂时无法新建文稿，请稍后重试。");
    }
    return { ...saved.record, text };
  }

  function buildAiPayload(
    input: { text: string; caret: number; end?: number },
    manual: boolean,
  ): WritingRequest {
    return {
      id: `writing-${crypto.randomUUID()}`,
      scope: `${draftOwner}/${currentRef.current!.id}`,
      revision: revisionRef.current,
      model: preferencesRef.current.model ?? "",
      thinking: preferencesRef.current.thinking,
      metrics: Boolean(manual && preferencesRef.current.measure),
      ...input,
    };
  }

  async function requestAi(
    kind: "complete" | "review",
    input: WritingRequest,
    signal: AbortSignal,
    onFrame: (frame: {
      id: string;
      type: string;
      error?: string;
      text?: string;
      metrics?: WritingMetrics;
      result?: WritingReviewResult;
    }) => void,
  ) {
    const bridge = window.morphzDesktop?.writing;
    const disconnected = () => new Error("写作助手尚未连接。");
    if (!bridge) throw disconnected();
    signal.throwIfAborted();
    if (!generation) throw disconnected();

    let terminal = false;
    let failure: Error | null = null;
    const off = bridge.onFrame((frame) => {
      if (signal.aborted || frame.id !== input.id) return;
      if (frame.type === "error") {
        failure = new Error(frame.error ?? "写作暂不可用。");
      } else {
        terminal ||= frame.type !== "preview" && frame.type !== "metrics";
        onFrame(frame);
      }
    });
    const cancel = () => bridge.cancel(generation, input.id);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await bridge.request(generation, kind, input);
      signal.throwIfAborted();
      if (failure) throw failure;
      if (!terminal) throw disconnected();
    } catch (error) {
      if (error instanceof Error) throw unwrapBridgeError(error, "写作暂不可用。");
      throw disconnected();
    } finally {
      signal.removeEventListener("abort", cancel);
      off();
    }
  }

  async function suggest(manual = false) {
    const snap = getEditorSnapshot();
    if (!completionEligible(snap) || !currentRef.current) return;
    stopCompletion();
    const anchor: CompletionAnchor = {
      manuscript: currentRef.current,
      body: snap.plainText,
      caret: snap.selectionStart,
      text: "",
      typedPrefix: "",
      pending: true,
      committed: false,
      controller: new AbortController(),
    };
    completionRef.current = anchor;
    setWritingStatus({ text: "正在补全", warning: false });
    renderCompletionPreview({ showCompletion: true }, snap);
    try {
      const range = completionRange(anchor.body, anchor.caret);
      await requestAi(
        "complete",
        buildAiPayload(range, manual),
        anchor.controller.signal,
        (frame) => {
          if (completionRef.current !== anchor) return;
          if (frame.type === "metrics" && frame.metrics) {
            if (preferencesRef.current.measure) setMetricsState(frame.metrics);
          } else if (frame.type === "preview" || frame.type === "candidate") {
            anchor.text = frame.text ?? "";
            anchor.committed = frame.type === "candidate";
            setWritingStatus({ text: "", warning: false });
            renderCompletionPreview();
          } else {
            anchor.text = "";
            anchor.pending = false;
            setWritingStatus({
              text:
                frame.type === "empty" && manual ? "这次没有合适的候选" : "",
              warning: false,
            });
            renderCompletionPreview();
          }
        },
      );
    } catch (error) {
      if (completionRef.current === anchor && !anchor.controller.signal.aborted) {
        anchor.text = "";
        setWritingStatus({
          text: error instanceof Error ? error.message : "补全暂不可用。",
          warning: true,
        });
      }
    } finally {
      if (completionRef.current === anchor) {
        anchor.pending = false;
        if (!anchor.committed || !completionText(anchor)) {
          completionRef.current = null;
        }
        setWritingStatus((prev) =>
          prev.text === "正在补全" ? { text: "", warning: false } : prev,
        );
        renderCompletionPreview();
      }
    }
  }

  function scheduleCompletion(snap = getEditorSnapshot()) {
    if (completionTimerRef.current) {
      clearTimeout(completionTimerRef.current);
      completionTimerRef.current = null;
    }
    if (
      completionRef.current ||
      !preferencesRef.current.auto ||
      !completionEligible(snap)
    ) {
      return;
    }
    const epoch = revisionRef.current;
    const caret = snap.selectionStart;
    completionTimerRef.current = setTimeout(() => {
      completionTimerRef.current = null;
      const latest = getEditorSnapshot();
      if (
        !completionRef.current &&
        epoch === revisionRef.current &&
        caret === latest.selectionStart &&
        completionEligible(latest)
      ) {
        void suggest(false);
      }
    }, 470);
  }

  async function review(
    manual: boolean,
    presetRange?: ReturnType<typeof reviewRange>,
  ) {
    if (
      !configRef.current ||
      composingRef.current ||
      !currentRef.current ||
      !visibleRef.current ||
      document.hidden
    ) {
      return;
    }
    stopReview();
    reviewErrorRef.current = null;
    const snap = getEditorSnapshot();
    let range: ReturnType<typeof reviewRange>;
    try {
      range =
        presetRange ??
        reviewRange(snap.plainText, snap.selectionStart, snap.selectionEnd);
    } catch (error) {
      if (manual) {
        reviewErrorRef.current =
          error instanceof Error ? error.message : "暂无法查看这段文字。";
      }
      renderReview(snap);
      return;
    }
    const anchor: ReviewAnchor = {
      id: currentRef.current.id,
      revision: revisionRef.current,
      offset: range.offset,
      controller: new AbortController(),
    };
    inspectionRef.current = anchor;
    renderReview(snap);
    try {
      await requestAi(
        "review",
        buildAiPayload(
          { text: range.text, caret: range.caret, end: range.end },
          manual,
        ),
        anchor.controller.signal,
        (frame) => {
          if (
            inspectionRef.current !== anchor ||
            currentRef.current?.id !== anchor.id ||
            revisionRef.current !== anchor.revision
          ) {
            return;
          }
          if (frame.type === "metrics" && frame.metrics) {
            if (preferencesRef.current.measure) setMetricsState(frame.metrics);
            return;
          }
          if (frame.type !== "review" || !frame.result) return;
          reviewResultRef.current = { anchor, result: frame.result };
          unseenRef.current = {
            proof:
              panelRef.current !== "proof" &&
              Boolean(frame.result.findings.length),
            ideas:
              panelRef.current !== "ideas" &&
              Boolean(frame.result.ideas.length),
          };
        },
      );
    } catch (error) {
      if (
        inspectionRef.current === anchor &&
        !anchor.controller.signal.aborted
      ) {
        reviewErrorRef.current =
          error instanceof Error ? error.message : "校对暂不可用。";
      }
    } finally {
      if (inspectionRef.current === anchor) {
        inspectionRef.current = null;
        renderReview();
      }
    }
  }

  function scheduleReview(snap = getEditorSnapshot()) {
    if (reviewTimerRef.current) {
      clearTimeout(reviewTimerRef.current);
      reviewTimerRef.current = null;
    }
    if (!preferencesRef.current.review || !completionEligible(snap)) return;
    try {
      const range = reviewRange(
        snap.plainText,
        snap.selectionStart,
        snap.selectionEnd,
      );
      const focus = range.text.slice(range.caret, range.end).trimEnd();
      if (
        focus.length < 16 ||
        !/[。！？.!?]['"’”」)\]]?$|[」”]$/u.test(focus) ||
        (snap.selectionStart < range.offset + range.end &&
          /\S/u.test(
            snap.plainText.slice(snap.selectionStart, range.offset + range.end),
          )) ||
        focus === lastAutomaticFocusRef.current
      ) {
        return;
      }
      const epoch = revisionRef.current;
      reviewTimerRef.current = setTimeout(() => {
        reviewTimerRef.current = null;
        if (
          epoch !== revisionRef.current ||
          !visibleRef.current ||
          document.hidden ||
          composingRef.current ||
          !preferencesRef.current.review
        ) {
          return;
        }
        void review(false, range);
        lastAutomaticFocusRef.current = focus;
      }, 1850);
    } catch {
      // Empty and oversized selections remain available for deliberate review.
    }
  }

  function updateCompletionAnchor(
    snap: RichMarkdownSelectionSnapshot,
    prevSel: [number, number] | null,
  ) {
    const activeAnchor = completionRef.current;
    if (!activeAnchor) return;
    const caret =
      snap.selectionStart === snap.selectionEnd ? snap.selectionStart : null;
    const nextAnchor = rebaseCompletion(
      activeAnchor,
      snap.plainText,
      prevSel,
      caret,
    );
    if (!nextAnchor) {
      stopCompletion({ redraw: false });
      return;
    }
    Object.assign(activeAnchor, nextAnchor);
    if (activeAnchor.committed && !completionText(activeAnchor)) {
      stopCompletion({ redraw: false });
    }
  }

  function handleBodyChange(nextMarkdown: string) {
    if (navigationRef.current || !loadedRef.current) return;
    const prevSel = lastPlainSelectionRef.current;
    markdownRef.current = nextMarkdown;
    setMarkdown(nextMarkdown);

    const snap = getEditorSnapshot();
    revisionRef.current += 1;
    if (applyingRef.current) {
      stopCompletion({ redraw: false });
    } else if (!composingRef.current && !snap.composing) {
      updateCompletionAnchor(snap, prevSel);
    }
    stopReview();
    reviewErrorRef.current = null;
    queueSave();
    updateMetricsCount(snap.plainText);
    renderCompletionPreview({ showCompletion: true }, snap);
    renderReview(snap);
    lastPlainSelectionRef.current = [snap.selectionStart, snap.selectionEnd];
    if (!composingRef.current && !snap.composing) {
      if (!applyingRef.current) scheduleCompletion(snap);
      scheduleReview(snap);
    }
  }

  function handleSelectionChange(snap: RichMarkdownSelectionSnapshot) {
    lastPlainSelectionRef.current = [snap.selectionStart, snap.selectionEnd];
    updateMetricsCount(snap.plainText);
    renderCompletionPreview({ showCompletion: true }, snap);
    if (panelRef.current) {
      setReviewScopeText(
        snap.selectionStart === snap.selectionEnd
          ? "光标所在段落"
          : "选中的文字",
      );
    }
  }

  function handleCompositionChange(nextComposing: boolean) {
    composingRef.current = nextComposing;
    if (nextComposing) {
      stopReview();
      const snap = getEditorSnapshot();
      renderCompletionPreview({ showCompletion: true }, snap);
      renderReview(snap);
      return;
    }
    const prevSel = lastPlainSelectionRef.current;
    const snap = getEditorSnapshot();
    updateCompletionAnchor(snap, prevSel);
    lastPlainSelectionRef.current = [snap.selectionStart, snap.selectionEnd];
    renderCompletionPreview({ showCompletion: true }, snap);
    scheduleCompletion(snap);
    scheduleReview(snap);
  }

  function handleEditorKeyDown(event: KeyboardEvent): boolean {
    if (event.isComposing || event.keyCode === 229 || composingRef.current) {
      return false;
    }
    if (
      event.key === "Escape" &&
      (completionRef.current || completionTimerRef.current)
    ) {
      event.preventDefault();
      stopCompletion();
      return true;
    }
    const activeAnchor = completionRef.current;
    const snap = getEditorSnapshot();
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      activeAnchor?.committed &&
      atCompletion(activeAnchor, snap)
    ) {
      const insertable = completionText(activeAnchor);
      if (!insertable) return false;
      event.preventDefault();
      applyingRef.current = true;
      try {
        if (!editorRef.current?.insertTextAtSelection(insertable)) {
          setWritingStatus({ text: "这次未能插入候选。", warning: true });
        }
      } finally {
        applyingRef.current = false;
      }
      return true;
    }
    return false;
  }

  function togglePanel(next: CompanionPanel) {
    const resolved = panelRef.current === next ? null : next;
    panelRef.current = resolved;
    if (resolved) unseenRef.current[resolved] = false;
    setPanelState(resolved);
    renderReview();
  }

  async function listDocuments() {
    const db = dbRef.current;
    if (!db) return;
    const page = directoryRef.current;
    if (page.loading) return;
    page.loading = true;
    setLibraryLoading(true);
    setLibraryHasMore(false);
    try {
      const { entries, next } = await db.list(
        page.next,
        LIBRARY_PAGE_SIZE,
        page.query,
      );
      if (directoryRef.current !== page || unmountedRef.current) return;
      page.next = next;
      setLibraryEntries((prev) => [...prev, ...entries]);
      setLibraryStatus({
        text: entries.length
          ? ""
          : page.query
            ? "没有找到相关文稿。"
            : "还没有文稿。",
        warning: false,
      });
      setLibraryHasMore(Boolean(next));
    } catch {
      if (directoryRef.current === page && !unmountedRef.current) {
        setLibraryStatus({ text: "现在无法读取文稿列表。", warning: true });
      }
    } finally {
      page.loading = false;
      if (directoryRef.current === page && !unmountedRef.current) {
        setLibraryLoading(false);
      }
    }
  }

  async function refreshDirectoryFromStart(query = "") {
    if (searchDelayRef.current) {
      clearTimeout(searchDelayRef.current);
      searchDelayRef.current = null;
    }
    const page: {
      next: { key: string; contentId: string } | null;
      loading: boolean;
      query: string;
    } = { next: null, loading: true, query };
    directoryRef.current = page;
    setLibraryEntries([]);
    setLibraryLoading(true);
    setLibraryHasMore(false);
    setLibraryStatus({ text: "正在读取文稿…", warning: false });
    const db = dbRef.current;
    if (!db) return;
    try {
      const { entries, next } = await db.list(null, LIBRARY_PAGE_SIZE, query);
      if (directoryRef.current !== page || unmountedRef.current) return;
      page.next = next;
      setLibraryEntries(entries);
      setLibraryStatus({
        text: entries.length
          ? ""
          : query
            ? "没有找到相关文稿。"
            : "还没有文稿。",
        warning: false,
      });
      setLibraryHasMore(Boolean(next));
    } catch {
      if (directoryRef.current === page && !unmountedRef.current) {
        setLibraryStatus({ text: "现在无法读取文稿列表。", warning: true });
      }
    } finally {
      page.loading = false;
      if (directoryRef.current === page && !unmountedRef.current) {
        setLibraryLoading(false);
      }
    }
  }

  function openLibraryDialog() {
    if (!loadedRef.current) return;
    setLibraryTitleSearch(Boolean(dbRef.current?.titleSearch));
    setLibraryQuery("");
    setLibraryOpen(true);
    void refreshDirectoryFromStart("");
  }

  function handleLibraryQueryChange(nextQuery: string) {
    setLibraryQuery(nextQuery);
    const trimmed = nextQuery.trim();
    if (searchDelayRef.current) clearTimeout(searchDelayRef.current);
    searchDelayRef.current = setTimeout(() => {
      searchDelayRef.current = null;
      void refreshDirectoryFromStart(trimmed);
    }, 180);
  }

  async function handleCreateNewDocument() {
    if (!loadedRef.current) return;
    clearExplicitOpenId(viewId);
    try {
      const created = await makeDocument();
      await openDocument(created, { focus: false });
      requestAnimationFrame(() => titleInputRef.current?.focus());
    } catch (error) {
      const msg = error instanceof Error ? error.message : "暂时无法新建文稿。";
      if (libraryOpen) setLibraryStatus({ text: msg, warning: true });
      else callbacksRef.current.onNotice?.(msg);
    }
  }

  async function handleImportTextFile(file: File) {
    try {
      if (file.size > MANUSCRIPT_IMPORT_LIMIT) {
        throw new Error("这份文本超过 512 KB，请分篇导入。");
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      const name = file.name.replace(/\.(md|txt)$/iu, "").slice(0, 120);
      await openDocument(await makeDocument(name, text.replace(/\r\n?/gu, "\n")));
    } catch (error) {
      setLibraryStatus({
        text: error instanceof Error ? error.message : "无法读取该文本文件。",
        warning: true,
      });
    }
  }

  function handleExportCurrentDocument() {
    if (!currentRef.current) return;
    const url = URL.createObjectURL(
      new Blob([markdownRef.current], { type: "text/markdown;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `${(titleRef.current || "未命名文稿").replace(/[\\/:*?"<>|]/gu, "_")}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleKeepDraft() {
    const db = dbRef.current;
    if (!db) return;
    try {
      await flushSave();
      const draft = blockedRef.current ?? recoveryRef.current;
      if (!draft) return;
      const record = await makeDocument(
        `${draft.title.slice(0, 113) || "未命名文稿"}（草稿）`,
        draft.text,
      );
      await openDocument(record);
      await db.removeRecovery(draft);
    } catch {
      showSaved("草稿未另存，请导出", true);
    }
  }

  function applyModelsConfig(nextConfig: WritingModels) {
    configRef.current = nextConfig;
    setConfigState(nextConfig);
    const hasCurrent = nextConfig.models.some(
      (m) => m.alias === preferencesRef.current.model,
    );
    if (!hasCurrent) {
      preferencesRef.current.model = nextConfig.defaultModel;
    }
    constrainThinking();
    setPreferencesState({ ...preferencesRef.current });
    renderCompletionPreview();
    renderReview();
  }

  function loadBridgeSettings() {
    const bridge = window.morphzDesktop?.writing;
    if (!bridge || !generation) {
      return Promise.reject(new Error("写作助手尚未连接。"));
    }
    return bridge.settings(generation);
  }

  function handleOpenSettings() {
    if (!loadedRef.current) return;
    if (!configRef.current) {
      void loadBridgeSettings().then(
        (val) => {
          if (!unmountedRef.current) {
            setSettingsStatus("");
            applyModelsConfig(val);
          }
        },
        () => {
          if (!unmountedRef.current) setSettingsStatus("写作服务暂未连接。");
        },
      );
    }
    setSettingsOpen(true);
  }

  async function handleUpdatePreferences(patch: Partial<WritingPreferences>) {
    preferencesRef.current = { ...preferencesRef.current, ...patch };
    if ("model" in patch) constrainThinking();
    setPreferencesState({ ...preferencesRef.current });
    stopCompletion();
    stopReview();
    renderReview();
    try {
      await dbRef.current?.preference("settings", preferencesRef.current);
      if (!unmountedRef.current) setSettingsStatus("");
    } catch {
      if (!unmountedRef.current) {
        setSettingsStatus("本次设置可用，暂时无法保存。");
      }
    }
  }

  async function openDocumentById(id: string): Promise<boolean> {
    if (!id) return false;
    if (!loadedRef.current) {
      pendingExternalOpenIdRef.current = id;
      return true;
    }
    if (currentRef.current?.id === id && currentRef.current.revision > 0) {
      await refreshActive();
      editorRef.current?.focus("end");
      return true;
    }
    const db = dbRef.current;
    if (!db) return false;
    try {
      await flushSave();
      if (unsavedRef.current) return false;
      const record = await db.read(id);
      if (!record || unmountedRef.current) return false;
      await openDocument(record, { focus: true });
      return true;
    } catch {
      return false;
    }
  }

  async function refreshActive() {
    const db = dbRef.current;
    if (
      !db ||
      !loadedRef.current ||
      !currentRef.current ||
      !currentRef.current.revision ||
      navigationRef.current ||
      unsavedRef.current ||
      savePromiseRef.current ||
      blockedRef.current ||
      unmountedRef.current
    ) {
      return;
    }
    const expectedId = currentRef.current.id;
    try {
      const latest = await db.read(expectedId);
      if (
        unmountedRef.current ||
        !currentRef.current ||
        currentRef.current.id !== expectedId ||
        unsavedRef.current ||
        savePromiseRef.current ||
        blockedRef.current
      ) {
        return;
      }
      if (!latest) {
        showSaved("原资料已不可用，请导出或另存", true);
        return;
      }
      const nextTitle = latest.title === "未命名文稿" ? "" : latest.title;
      const latestText = latest.text ?? "";
      if (
        latest.revision <= currentRef.current.revision &&
        titleRef.current === nextTitle &&
        markdownRef.current === latestText
      ) {
        if (latest.projectId && currentRef.current.projectId !== latest.projectId) {
          currentRef.current.projectId = latest.projectId;
          syncActiveDocument(currentRef.current);
        }
        return;
      }
      stopCompletion();
      stopReview();
      currentRef.current.revision = latest.revision;
      currentRef.current.title = latest.title;
      currentRef.current.projectId = latest.projectId;
      revisionRef.current += 1;
      titleRef.current = nextTitle;
      markdownRef.current = latestText;
      setTitleValue(nextTitle);
      setMarkdown(latestText);
      showSaved("已保存");
      syncActiveDocument(currentRef.current);
      requestAnimationFrame(() => {
        if (!unmountedRef.current) {
          updateMetricsCount();
          renderCompletionPreview();
          renderReview();
        }
      });
    } catch {
      // Transient refresh failures leave active editing untouched.
    }
  }

  function suspendWorkspace() {
    void flushSave();
    stopCompletion();
    stopReview();
    renderReview();
  }

  useLayoutEffect(() => {
    visibleRef.current = active;
    if (!active) suspendWorkspace();
  }, [active]);

  // Mount Writing store & initial document once per session/workspace
  useEffect(() => {
    if (!active || !generation || dbRef.current) return;
    unmountedRef.current = false;

    const initialDocumentId = target?.artifactId ?? instanceArtifactId;
    if (target) {
      handledTargetKeyRef.current = `target:${target.requestId}:${target.artifactId}`;
      callbacksRef.current.onTargetConsumed?.(target.requestId);
    } else if (instanceArtifactId) {
      handledTargetKeyRef.current = `instance:${viewId}:${instanceNavId}:${instanceArtifactId}`;
    }
    pendingExternalOpenIdRef.current = initialDocumentId || null;

    const store = platformWritingStore(projectId, scope, viewId, {
      globalLibrary: () => globalLibraryRef.current,
      projectTitles: () => projectTitlesRef.current ?? new Map(),
      allowedDocumentIds: () => allowedDocIdsRef.current,
      onSaved: () => {
        void clientRef.current.refreshView();
      },
    });
    dbRef.current = store;

    void (async () => {
      try {
        const storedPrefs = (await store.preference(
          "settings",
        )) as Partial<WritingPreferences> | null;
        if (unmountedRef.current) return;
        if (storedPrefs) {
          preferencesRef.current = { ...preferencesRef.current, ...storedPrefs };
        } else {
          try {
            preferencesRef.current.thinking =
              localStorage.getItem("writing-completion.thinking") === "on";
          } catch {
            /* Defaults remain available without localStorage. */
          }
        }
        setPreferencesState({ ...preferencesRef.current });

        const activeId = (await store.preference("active-document")) as
          | string
          | null;
        const staged = await store.pendingDraft?.();
        const requestedId = pendingExternalOpenIdRef.current;
        pendingExternalOpenIdRef.current = null;
        const requestedRecord = requestedId ? await store.read(requestedId) : null;
        let activeRecord: WritingRecord | null = null;
        if (!requestedRecord && activeId) {
          activeRecord = await store.read(activeId);
          if (!activeRecord) {
            await store.preference("active-document", null);
          }
        }
        const stagedRecord = staged?.revision ? await store.read(staged.id) : null;
        const record =
          requestedRecord ??
          stagedRecord ??
          (staged && !staged.revision
            ? { id: staged.id, title: "", revision: 0, text: "" }
            : null) ??
          activeRecord ?? {
            id: crypto.randomUUID(),
            title: "",
            revision: 0,
            text: "",
          };
        if (unmountedRef.current) return;
        await openDocument(record, { focus: Boolean(requestedRecord) });
        loadedRef.current = true;
        setReady(true);
        void loadBridgeSettings().then(
          (val) => {
            if (!unmountedRef.current) applyModelsConfig(val);
          },
          () => {
            /* Keep word count & editing ready even when writing assistant is offline. */
          },
        );
      } catch {
        if (!unmountedRef.current) showSaved("无法打开文稿存储", true);
      }
    })();
  }, [active, generation, projectId, scope, viewId]);

  useEffect(() => {
    const onVisibility = () => {
      if (!visibleRef.current || document.hidden) suspendWorkspace();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!active || !loadedRef.current) return;
    const next = target
      ? {
          id: target.artifactId,
          key: `target:${target.requestId}:${target.artifactId}`,
          requestId: target.requestId,
        }
      : instanceArtifactId && instanceArtifactId !== activeDocIdRef.current
        ? {
            id: instanceArtifactId,
            key: `instance:${viewId}:${instanceNavId}:${instanceArtifactId}`,
            requestId: null,
          }
        : null;
    if (!next || handledTargetKeyRef.current === next.key) return;
    handledTargetKeyRef.current = next.key;
    if (next.requestId) {
      allowedDocIdsRef.current.add(next.id);
      writeExplicitOpenId(viewId, next.id);
      callbacksRef.current.onTargetConsumed?.(next.requestId);
    }
    void openDocumentById(next.id).then((opened) => {
      if (!opened) {
        if (next.requestId) {
          callbacksRef.current.onNotice?.(
            "无法在写作中打开指定文稿，请检查权限或刷新。",
          );
        } else {
          syncInstanceArtifactId(null);
        }
      }
    });
  }, [active, target, instanceArtifactId, instanceNavId, viewId]);

  useEffect(() => {
    if (!active || !loadedRef.current) {
      lastCatalogVersionRef.current = client.contentCatalogVersion;
      return;
    }
    if (lastCatalogVersionRef.current === client.contentCatalogVersion) return;
    lastCatalogVersionRef.current = client.contentCatalogVersion;
    void refreshActive();
  }, [active, client.contentCatalogVersion]);

  useEffect(
    () => () => {
      unmountedRef.current = true;
      if (searchDelayRef.current) clearTimeout(searchDelayRef.current);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      suspendWorkspace();
      const pending = savePromiseRef.current;
      const store = dbRef.current;
      dbRef.current = null;
      loadedRef.current = false;
      void Promise.resolve(pending).finally(() => store?.close());
    },
    [generation, projectId, scope, viewId],
  );

  const mergedTarget = active ? toolbarTarget : null;
  const proofItems = reviewData?.result.findings ?? [];
  const ideaItems = reviewData?.result.ideas ?? [];
  const reviewListItems = panel === "proof" ? proofItems : ideaItems;

  return (
    <>
      {mergedTarget &&
        createPortal(
          <div className="writing-topbar-tools">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="writing-topbar-btn"
              title="打开文稿目录"
              aria-label="文稿"
              disabled={!ready}
              onClick={openLibraryDialog}
            >
              <PanelLeft size={14} aria-hidden="true" />
              <span className="writing-topbar-label">文稿</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="writing-topbar-btn"
              title="新建文稿"
              aria-label="新建文稿"
              disabled={!ready}
              onClick={() => void handleCreateNewDocument()}
            >
              <Plus size={14} aria-hidden="true" />
              <span className="writing-topbar-label">新建</span>
            </Button>
            <span className="writing-topbar-divider" aria-hidden="true" />
            <span
              className="writing-topbar-saved"
              data-tone={
                writingStatus.text || aiLoading
                  ? writingStatus.warning
                    ? "warning"
                    : undefined
                  : savedStatus.warning
                    ? "warning"
                    : undefined
              }
              role="status"
            >
              {writingStatus.text || aiLoading
                ? writingStatus.text || "正在补全…"
                : savedStatus.text}
            </span>
            {charCountText && !writingStatus.text && !aiLoading && (
              <span className="writing-topbar-count" aria-label="正文字数">
                <span className="writing-topbar-meta-sep" aria-hidden="true">
                  ·
                </span>
                {charCountText}
              </span>
            )}
            {keepDraftVisible && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="writing-topbar-draft-btn"
                onClick={() => void handleKeepDraft()}
              >
                另存草稿
              </Button>
            )}
            <div className="writing-topbar-right">
              <nav className="writing-topbar-group" aria-label="写作辅助">
                {acceptVisible && (
                  <span className="writing-topbar-hint">
                    <kbd>Tab</kbd> 接受
                  </span>
                )}
                {dismissVisible && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="writing-topbar-btn"
                    title="忽略本次补全"
                    aria-label="忽略补全"
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={() => stopCompletion()}
                  >
                    忽略
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="writing-topbar-btn writing-topbar-tool"
                  title="在光标处补全"
                  aria-label="补全"
                  disabled={suggestDisabled}
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => {
                    editorRef.current?.focus("preserve");
                    void suggest(true);
                  }}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span className="writing-topbar-label">补全</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="writing-topbar-btn writing-topbar-tool"
                  aria-pressed={panel === "proof"}
                  aria-label={proofDotVisible ? "校对，有新建议" : "校对"}
                  title="校对"
                  onClick={() => togglePanel("proof")}
                >
                  <ListChecks size={14} aria-hidden="true" />
                  <span className="writing-topbar-label">校对</span>
                  {proofDotVisible && (
                    <span className="writing-topbar-dot" aria-hidden="true" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="writing-topbar-btn writing-topbar-tool"
                  aria-pressed={panel === "ideas"}
                  aria-label={ideasDotVisible ? "灵感，有新建议" : "灵感"}
                  title="灵感"
                  onClick={() => togglePanel("ideas")}
                >
                  <Lightbulb size={14} aria-hidden="true" />
                  <span className="writing-topbar-label">灵感</span>
                  {ideasDotVisible && (
                    <span className="writing-topbar-dot" aria-hidden="true" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="writing-topbar-btn"
                  title="写作设置"
                  aria-label="写作设置"
                  disabled={!ready}
                  onClick={handleOpenSettings}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                </Button>
              </nav>
            </div>
          </div>,
          mergedTarget,
        )}

      <div
        className="writing-workspace"
        data-companion={panel ?? undefined}
      >
        <div className="writing-main-layout">
          <section className="writing-canvas" aria-label="写作">
            <article className="writing-manuscript">
              <Input
                unstyled
                ref={titleInputRef}
                className="writing-title-input"
                aria-label="文稿标题"
                placeholder="未命名文稿"
                maxLength={120}
                autoComplete="off"
                disabled={!ready}
                value={titleValue}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  titleRef.current = next;
                  setTitleValue(next);
                  queueSave();
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing &&
                    event.keyCode !== 229
                  ) {
                    event.preventDefault();
                    editorRef.current?.focus("start");
                  }
                }}
              />
              <RichMarkdownEditor
                ref={editorRef}
                className="writing-body-editor"
                documentKey={docKey}
                value={markdown}
                onChange={handleBodyChange}
                ariaLabel="正文"
                placeholder="从一句话开始写，输入 # 标题、- 列表或直接粘贴 Markdown…"
                disabled={!ready}
                onSelectionChange={handleSelectionChange}
                onCompositionChange={handleCompositionChange}
                onKeyDown={handleEditorKeyDown}
                onPointerDown={() => {
                  if (completionRef.current) {
                    renderCompletionPreview({ showCompletion: false });
                  }
                }}
              />
            </article>
          </section>

          {panel && (
            <aside className="writing-companion" aria-label="写作辅助">
              <header className="writing-companion-header">
                <h2>{panel === "proof" ? "校对" : "灵感"}</h2>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  title="关闭侧栏"
                  aria-label="关闭侧栏"
                  onClick={() => {
                    togglePanel(null);
                    editorRef.current?.focus("preserve");
                  }}
                >
                  <X size={15} aria-hidden="true" />
                </Button>
              </header>
              <div className="writing-companion-action">
                <span className="writing-review-scope">{reviewScopeText}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={reviewBusy}
                  onClick={() => void review(true)}
                >
                  {panel === "proof" ? "校对这段" : "获取灵感"}
                </Button>
              </div>
              <div className="writing-companion-content">
                {reviewStatus.text && (
                  <p
                    className="writing-review-status"
                    data-tone={reviewStatus.warning ? "warning" : undefined}
                    role="status"
                  >
                    {reviewStatus.text}
                  </p>
                )}
                {reviewListItems.length > 0 && (
                  <ol className="writing-review-items">
                    {panel === "proof"
                      ? proofItems.map((item, index) => {
                          const locatable =
                            !reviewData?.stale && item.start !== null;
                          return (
                            <li key={`${item.kind}-${index}`}>
                              <strong className="writing-review-kind">
                                {item.kind}
                              </strong>
                              {locatable ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  className="writing-review-quote"
                                  title="定位原文"
                                  onClick={() => {
                                    if (
                                      !reviewData ||
                                      currentRef.current?.id !==
                                        reviewData.anchor.id ||
                                      revisionRef.current !==
                                        reviewData.anchor.revision ||
                                      item.start === null
                                    ) {
                                      return;
                                    }
                                    if (window.innerWidth <= 680) {
                                      togglePanel(null);
                                    }
                                    editorRef.current?.selectQuoteNear(
                                      item.quote,
                                      reviewData.anchor.offset + item.start,
                                    );
                                  }}
                                >
                                  {item.quote}
                                </Button>
                              ) : (
                                <blockquote className="writing-review-quote">
                                  {item.quote}
                                </blockquote>
                              )}
                              <p>{item.detail}</p>
                              <p className="writing-review-note">
                                {item.suggestion}
                              </p>
                            </li>
                          );
                        })
                      : ideaItems.map((item, index) => (
                          <li key={`${item.title}-${index}`}>
                            <strong>{item.title}</strong>
                            <p>{item.text}</p>
                          </li>
                        ))}
                  </ol>
                )}
              </div>
            </aside>
          )}
        </div>
      </div>

      <WritingLibraryDialog
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        titleSearch={libraryTitleSearch}
        query={libraryQuery}
        onQueryChange={handleLibraryQueryChange}
        statusText={libraryStatus.text}
        statusWarning={libraryStatus.warning}
        entries={libraryEntries}
        currentId={currentRef.current?.id ?? null}
        loading={libraryLoading}
        hasMore={libraryHasMore}
        canExport={Boolean(currentRef.current)}
        onCreateNew={() => void handleCreateNewDocument()}
        onImportFile={(file) => void handleImportTextFile(file)}
        onExportCurrent={handleExportCurrentDocument}
        onSelectEntry={(entry) =>
          void (async () => {
            try {
              const db = dbRef.current;
              if (!db) return;
              clearExplicitOpenId(viewId);
              const record = await db.read(entry.id);
              await openDocument(record);
            } catch {
              setLibraryStatus({ text: "现在无法打开这份文稿。", warning: true });
            }
          })()
        }
        onLoadMore={() => void listDocuments()}
      />

      <WritingSettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={configState}
        statusText={settingsStatus}
        preferences={preferencesState}
        metrics={metricsState}
        onChangePreferences={(patch) => void handleUpdatePreferences(patch)}
      />
    </>
  );
}
