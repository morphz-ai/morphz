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
import {
  scriptAuthorName,
  scriptDisplayTime,
  scriptEventLabels,
  scriptEventNote,
  scriptStatusLabels,
} from "../../../packages/core/src/script-studio-presentation.js";
import {
  prepareScriptGeneration,
  scriptDraftSchema,
  scriptIssues,
  scriptStructureIssues,
  scriptImpact,
  type ScriptDraft,
  type ScriptGeneration,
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
        {read.error || "正在读取文稿…"}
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
          ? "你"
          : boot.workspace.actants.find(
              (a) => a.principalId === principalId && a.kind === "human",
            )?.name || "不可用的审阅人",
      )
      .join("、") || "未指定";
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
      setError("本机草稿未能保存，请保留此窗口并复制正文；不要刷新。");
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
        throw new Error(
          "保存回执已返回，但未取得同身份的新文稿；原草稿保留，请刷新核对。",
        );
      const next = {
        baseRevision: saved.revision,
        draft: structuredClone(saved.draft),
      };
      setConfirmedBase(next);
      if (editEpoch.current !== pinnedEditEpoch) {
        setNotice(`已保存 v${saved.revision}；本机新改动已保留，请核对版本。`);
        return true;
      }
      persist(next);
      setNotice(`已保存 v${saved.revision}`);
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
        throw new Error(
          "回退回执已返回，但未取得同身份的新版本；请刷新核对，原草稿已保留。",
        );
      if (editEpoch.current !== pinnedEditEpoch) {
        setNotice(
          `已回退为 v${restored.revision}；本机新改动已保留，请核对版本。`,
        );
        return;
      }
      const next = {
        baseRevision: restored.revision,
        draft: structuredClone(restored.draft),
      };
      setConfirmedBase(next);
      persist(next);
      setNotice(`已回退为 v${restored.revision}`);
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
      <TabsList unstyled className="script-tabs" aria-label="剧本文稿视图">
        {(
          [
            ["edit", "正文"],
            ["history", `版本 · v${item.revision}`],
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
            title={key === "history" ? "版本与回退" : "当前正文"}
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
        aria-label={item.hasText ? "指导修改" : "生成正文"}
        title={
          item.status === "locked"
            ? "已锁稿，解锁后可修改"
            : dirty && canWrite && !stale
              ? "有未保存修改；点击可先保存再继续"
              : item.hasText
                ? "指导修改"
                : "生成正文"
        }
        disabled={!canWrite || stale || item.status === "locked"}
        onClick={() => {
          const purpose = item.hasText ? "rewrite" : "draft";
          if (dirty) setPendingGenAfterSave(purpose);
          else setGeneration(purpose);
        }}
      >
        <Sparkles />
        <span>{item.hasText ? "指导修改" : "生成正文"}</span>
      </Button>
      {pane === "edit" && (
        <Button
          variant={dirty ? "primary" : "ghost"}
          size="icon"
          type="button"
          className="icon-button script-save"
          aria-label="保存文稿"
          title={
            savePending
              ? "正在保存…"
              : dirty
                ? "保存文稿 · ⌘S / Ctrl+S"
                : "无未保存修改"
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
          <span className="visually-hidden">保存文稿</span>
        </Button>
      )}
      <ComposerOptions
        label="文稿选项"
        menuLabel="文稿选项菜单"
        below
        options={[
          {
            label: `审阅${item.currentPendingReviewCount ? ` · ${item.currentPendingReviewCount} 条意见` : ""}`,
            icon: <MessageSquareText />,
            pressed: pane === "reviews",
            onSelect: () => changePane("reviews"),
          },
          {
            label: "检查与影响",
            icon: <ListChecks />,
            pressed: pane === "checks",
            onSelect: () => changePane("checks"),
          },
          {
            label: "连续性检查",
            icon: <ListChecks />,
            onSelect: () => setGeneration("continuity"),
            disabled: generationBlocked,
          },
          {
            label: "影响分析",
            icon: <ListChecks />,
            onSelect: () => setGeneration("impact"),
            disabled: generationBlocked,
          },
          ...(production.totals.candidates > 0
            ? [
                {
                  label: `旧候选${item.pendingCandidateCount ? ` · ${item.pendingCandidateCount} 待选` : ""}`,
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
        {dirty ? " · 本机未保存" : ""}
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
            aria-label="关闭错误提示"
            onClick={(event) => {
              event.currentTarget
                .closest(".script-studio, .script-editor")
                ?.querySelector<HTMLElement>("[data-script-focus-anchor]")
                ?.focus({ preventScroll: true });
              setError("");
            }}
          >
            关闭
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
            aria-label="关闭状态提示"
            onClick={() => setNotice("")}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
      )}
      {stale && dirty && (
        <p role="alert" className="script-warning">
          中心已有 v{item.revision}；此草稿仍基于 v{local.baseRevision}
          。保存将进行版本核对，不会覆盖新稿。请在历史中对照，复制需要的改动后再载入最新稿。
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
                `已载入最新稿；旧 v${local.baseRevision} 的本机草稿仍可恢复。`,
              );
            }}
          >
            保留旧草稿并载入最新稿
          </Button>
        </p>
      )}
      {item.status === "locked" && (
        <p className="script-hint">
          锁稿正文只读。修改必须先由指定审阅人说明原因解锁。
        </p>
      )}
      {pane === "edit" && (
        <div
          id={`${tabId}-edit-panel`}
          aria-labelledby={`${tabId}-edit`}
          className="script-edit-fields"
          role="tabpanel"
          onKeyDown={(e) => {
            if (
              (e.metaKey || e.ctrlKey) &&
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
            aria-label="文稿标题"
            data-script-focus-anchor={!!toolbarTarget || undefined}
            value={draft.title}
            disabled={!editable}
            maxLength={180}
            onChange={(e) => update({ title: e.target.value })}
          />
          <Textarea
            unstyled
            className="script-text"
            aria-label="剧本正文"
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
            <summary>结构、来源与连续性信息</summary>
            <div className="script-form-grid">
              <label>
                目录次序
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
                依据
                <Select
                  value={draft.basis}
                  disabled={!editable}
                  onChange={(e) =>
                    update({ basis: e.target.value as ScriptDraft["basis"] })
                  }
                >
                  <option value="original">原创</option>
                  <option value="source">原作事实</option>
                  <option value="adaptation">改编设定</option>
                </Select>
              </label>
              {item.kind === "scene" && (
                <label>
                  所属分集
                  <Select
                    aria-label="所属分集"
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
                      请选择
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
                ["location", "地点", 500],
                ["storyTime", "故事时间", 1000],
                ["audienceKnowledge", "观众已知", 5000],
                ["characterKnowledge", "人物认知", 5000],
                ["setupPayoff", "伏笔与兑现", 5000],
                ["productionNotes", "制作说明", 5000],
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
              <legend>出场角色（同步固定依赖版本）</legend>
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
              <legend>版本依赖</legend>
              <small>更换版本是显式编辑，不会被后台更新自动替换。</small>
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
                          aria-label={`${i.title}依赖版本`}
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
                              {v.revision === i.revision ? " 当前" : " 历史"}
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  );
                })}
            </fieldset>
            <fieldset>
              <legend>精确原作引用</legend>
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
                  <blockquote>{s.quote || "整份版本引用"}</blockquote>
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
                    移除此引用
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
                引用项目原文
              </Button>
              <small>
                外部原作请通过宿主附件或已授权目录处理；这里仅选择本项目已持久化的确切内容版本。
              </small>
            </fieldset>
          </details>
        </div>
      )}
      {pane === "candidates" && (
        <div
          id={`${tabId}-candidates-panel`}
          aria-label="旧候选"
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
          aria-label="审阅"
          role="tabpanel"
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
        >
          <section className="script-workflow" aria-label="人工审阅与锁稿">
            <div className="script-review-context">
              <strong>
                审阅人：{reviewerNames} ·{" "}
                {item.status === "draft"
                  ? "未送审"
                  : scriptStatusLabels[item.status]}{" "}
                v{item.revision}
              </strong>
              <p>
                {item.status === "draft"
                  ? "可选的人工审阅，不会发起智能体检查或通知他人。日常创作只需保存正文。"
                  : item.status === "in-review"
                    ? "此版本等待指定审阅人确认；批准表示认可此版本，不会锁定正文。"
                    : item.status === "approved"
                      ? "此版本已获人工批准。锁稿后正文只读，修改前需要解锁。"
                      : "正文已锁定。修改前需要指定审阅人说明原因并解锁。"}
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
                提交审阅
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
                  批准此版本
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
                  退回修改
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
                锁稿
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
                说明原因并解锁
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
                authorName={scriptAuthorName(r.author, boot.workspace.actants)}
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
            查看版本
            <Select
              value={historyRevision}
              onChange={(e) => setHistoryRevision(Number(e.target.value))}
            >
              {(historyRead.value?.versions ?? []).map((v) => (
                <option key={v.revision} value={v.revision}>
                  v{v.revision} · {scriptDisplayTime(v.createdAt)} ·{" "}
                  {scriptAuthorName(v.author, boot.workspace.actants)}
                </option>
              ))}
            </Select>
          </label>
          <pre>{previewRead.value?.draft.text}</pre>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            className="secondary-action"
            disabled={
              !editable ||
              dirty ||
              restoring ||
              historyRevision >= item.revision
            }
            title="保存为新版本，保留全部历史"
            onClick={() => void action(restoreVersion)}
          >
            将此历史稿恢复为新版本
          </Button>
          <details>
            <summary>本窗口的未提交草稿</summary>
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
                    className="secondary-action"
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
                    恢复基于 v{v.revision} 的本机草稿
                  </Button>
                </p>
              ))}
          </details>
          <details>
            <summary>审阅与锁稿记录</summary>
            {(eventRead.value?.events ?? []).map((event, n) => (
              <div key={n}>
                <p>
                  v{event.revision} · {scriptEventLabels[event.action]} ·{" "}
                  {scriptAuthorName(event.author, boot.workspace.actants)} ·{" "}
                  {scriptDisplayTime(event.createdAt)}
                  <br />
                  {scriptEventNote(
                    (id, revision) =>
                      eventRead.value?.titles.get(`${id}:${revision}`),
                    event,
                  )}
                </p>
                <details>
                  <summary>追溯信息</summary>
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
          aria-label="检查与影响"
          tabIndex={-1}
          data-script-focus-anchor={!!toolbarTarget || undefined}
          role="tabpanel"
        >
          <p className="script-hint">
            以下是确定性结构检查；语义连续性仍需生成检查和人工审阅。
          </p>
          {issues
            .filter((i) => i.itemId === item.id)
            .map((issue, n) => (
              <div key={n} className="script-issue">
                <p>{issue.message}</p>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  className="secondary-action"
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
                              'select[aria-label="所属分集"]',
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
                    ? "处理意见"
                    : editable
                      ? "查看并更新引用"
                      : "查看引用"}
                </Button>
              </div>
            ))}
          {reviewRead.value && !issues.some((i) => i.itemId === item.id) && (
            <p>当前未发现结构性问题。</p>
          )}
          <p>
            修改本条目将影响：
            {scriptImpact({ head: production, items: production.items }, [
              item.id,
            ])
              .map((id) => production.items.find((i) => i.id === id)!.title)
              .join("、") || "尚无已登记下游"}
          </p>
        </div>
      )}
      {noteAction && (
        <NoteDialog
          title={
            noteAction.action === "approve"
              ? "批准此版本"
              : noteAction.action === "unlock"
                ? "说明原因并解锁"
                : "退回修改"
          }
          required={noteAction.action !== "approve"}
          context={`本次决定：v${noteAction.revision}`}
          blocked={
            noteAction.revision !== item.revision ||
            noteAction.workflowRevision !== item.workflowRevision
              ? "正文或审阅状态已变化，请关闭后重新核对；本次决定不会应用到新版本。"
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
              先保存当前修改再继续？
            </DialogTitle>
            <DialogClose
              disabled={savePending}
              onClick={() => setPendingGenAfterSave(null)}
            />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              AI 指导修改需要基于已保存版本。确认后将先保存当前文稿，再打开生成要求设置。
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              size="sm"
              disabled={savePending}
              onClick={() => setPendingGenAfterSave(null)}
            >
              取消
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
              {savePending ? "保存中…" : "保存并继续"}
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
          说明
          <Textarea
            aria-label="决定说明"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={5000}
            required={required}
            rows={3}
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button
            variant="secondary"
            className="secondary-action"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !!blocked || (required && !note.trim())}
          >
            确认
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
        引用原文（v{item.revision}）
        <Textarea
          aria-label="审阅引用"
          rows={2}
          value={quote}
          onChange={(e) => setQuote(e.target.value)}
          maxLength={10000}
          disabled={disabled}
        />
      </label>
      <label>
        审阅意见
        <Textarea
          aria-label="审阅意见"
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
          aria-label="意见级别"
          value={severity}
          disabled={disabled}
          onChange={(e) =>
            setSeverity(e.target.value as ScriptReview["severity"])
          }
        >
          <option value="note">建议</option>
          <option value="warning">警告</option>
          <option value="blocking">阻断</option>
        </Select>
        <Button variant="primary" size="sm" type="submit" disabled={disabled || !body.trim()}>
          添加意见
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
  const [resolving, setResolving] = useState(false);
  return (
    <article className="script-review">
      <small>
        v{review.itemRevision}
        {review.contextRevision
          ? ` · 制作规范 v${review.contextRevision}`
          : ""}{" "}
        · {authorName} ·{" "}
        {{ note: "建议", warning: "警告", blocking: "阻断" }[review.severity]} ·{" "}
        {review.resolvedAt
          ? "已解决"
          : review.historicalOnly
            ? "历史留档"
            : "待处理"}
      </small>
      <details>
        <summary>追溯信息</summary>
        <small>
          {review.author.actantId} · {review.author.principalId}
        </small>
      </details>
      {review.historicalOnly ? (
        <p className="script-hint">历史意见，不阻断当前稿</p>
      ) : !review.resolvedAt && review.severity === "blocking" ? (
        <p className="script-warning">
          当前阻断意见，须记录解决方式后才能批准锁稿。
        </p>
      ) : null}
      <blockquote>{review.quote}</blockquote>
      <p>{review.body}</p>
      {review.resolvedAt ? (
        <p>处理：{review.resolution}</p>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          type="button"
          className="secondary-action"
          disabled={disabled}
          onClick={() => setResolving(true)}
        >
          记录解决方式
        </Button>
      )}
      {resolving && (
        <NoteDialog
          title="解决审阅意见"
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
  // Freeze the whole request context at open. A later refresh must not retarget it.
  const [frozen] = useState(() => structuredClone({ production, item }));
  const { selected, characters, instruction } = value;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const p = frozen.production,
    target = frozen.item;
  const names = {
    draft: "生成正文",
    rewrite: "指导修改",
    continuity: "连续性检查",
    impact: "影响分析",
  };
  return (
    <StudioDialog title={`准备${names[purpose]}请求`} onClose={onClose}>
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
              throw new Error("材料超过 120000 字符，请缩小范围。");
            for (const ref of generation.references) {
              materials.push(
                (await client.readScriptVersion(p, ref.itemId, ref.revision))
                  .draft,
              );
              if (JSON.stringify({ brief: p.brief, materials }).length > 120000)
                throw new Error("材料超过 120000 字符，请缩小范围。");
            }
            const result = onCompose(
              `请对《${p.title}》的「${target.title}」v${target.revision}进行${names[purpose]}。${instruction ? "\n要求：" + instruction : ""}${quote ? "\n限定选区：\n" + quote : ""}\n使用已固定的剧本请求及资料版本，${purpose === "draft" || purpose === "rewrite" ? "直接生成并保存当前正文的新版本，保留历史版本，不需要提出候选或等待采纳。" : "提交带引用的检查意见，不修改正文。"}`,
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
          将基于已保存的「{target.title}」（v{target.revision}）与剧本设定（v
          {p.revision}）进行{names[purpose]}，相关前文与设定会自动带上。
        </p>
        <Field>
          本次要求
          <Textarea
            aria-label="本次要求"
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
          <summary>补充材料（可选）</summary>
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
            可提交字符上限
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
        <p className="script-hint">
          单次参考材料上限 200 项（120000
          字符）；生成结果会直接保存为新版本（最多执行一轮语义自审），不满意可继续修改或回退历史版本。提示：暂不支持单次费用硬限额。
        </p>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button
            variant="secondary"
            className="secondary-action"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy}
          >
            准备到输入框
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
    <StudioDialog title="引用项目原文" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (
            !version ||
            (quote && !quotedText(version.content).includes(quote))
          ) {
            setError("引用必须来自这个确切版本的原文，请核对。");
            return;
          }
          onSubmit({ artifactId, revision, quote });
        }}
      >
        <Input
          type="search"
          aria-label="查找项目原文"
          placeholder="按标题查找项目原文"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Field>
          原作对象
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
                      cause instanceof Error ? cause.message : "原作暂不可读。",
                    ),
                  );
            }}
          >
            <option value="">请选择本项目内容</option>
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
              重试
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
            {directory.busy ? "正在加载…" : "继续加载"}
          </Button>
        )}
        {selected && (
          <Field>
            原作版本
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
                          : "原作版本暂不可读。",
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
          准确引文（留空引用整份版本）
          <Textarea
            rows={3}
            maxLength={10000}
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button
            variant="secondary"
            className="secondary-action"
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={!version}
          >
            添加引用
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
