import { lazy, Suspense, useEffect, useState, useRef } from "react";
import { SelectionActions } from "./SelectionActions.js";
import { quoteSource } from "./text-quote-dom.js";
import { ObjectRelations } from "./ObjectRelations.js";
import { createPortal } from "react-dom";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { ModelPicker } from "./ModelPicker.js";
import { Check, Pencil, X, History, Volume2, Copy, LoaderCircle, RotateCcw } from "lucide-react";
import {
  contentSchema,
  type Artifact,
  type Content,
  type Workspace,
  type TaskContent,
} from "../../../packages/core/src/model.js";
import {
  actorName,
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

type Draft = { title: string; content: Content; baseRevision: number };
export function ArtifactEditor({
  artifact,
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
  titleInToolbar = false,
  autoOpenWebsite = false,
}: {
  artifact: Artifact;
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
  titleInToolbar?: boolean;
  autoOpenWebsite?: boolean;
}) {
  const { readLocal, writeLocal } = useState(() => scopedStorage())[0];
  const selectionRoot = useRef<HTMLDivElement>(null);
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
  const [saving, setSaving] = useState(false),
    [history, setHistory] = useState<number | null>(initialRevision ?? null),
    [error, setError] = useState("");
  const [confirmAction, setConfirmAction] = useState<
    null | "discard" | "conflict-apply" | "restore"
  >(null);
  const [docView, setDocView] = useState<"edit" | "split" | "preview">("edit");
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
        error instanceof Error ? error.message : "版本目录读取失败。",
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
        throw new Error("指定版本暂时不可用，请稍后重试。");
      setHistory(revision);
    } catch (error) {
      if (request !== historyRequest.current) return;
      setHistoryError(
        error instanceof Error ? error.message : "指定版本读取失败。",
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
    if (!value) {
      setShowValidation(false);
      setDocView("edit");
      setPendingInteractiveCell(null);
    }
    try {
      writeLocal(key, value);
    } catch {
      onNotice("无法保存本地草稿，请不要刷新页面。");
    }
  }
  function start() {
    setHistory(null);
    setShowValidation(false);
    setDocView("edit");
    update({
      title: artifact.title,
      content: structuredClone(artifact.content),
      baseRevision: artifact.revision,
    });
  }
  function content(value: Content) {
    if (draft) update({ ...draft, content: value });
  }
  async function save() {
    if (!draft || saving) return;
    if (draft.content.kind === "interactive") {
      const parsed = interactiveSchema.safeParse(draft.content);
      if (!parsed.success) {
        setShowValidation(true);
        setError(parsed.error.issues[0]?.message ?? "请补全必填字段后再保存。");
        requestAnimationFrame(() =>
          paper.current
            ?.querySelector<HTMLElement>('[aria-invalid="true"]')
            ?.focus(),
        );
        return;
      }
    }
    setSaving(true);
    setError("");
    try {
      await client.execute({
        type: "revise-artifact",
        artifactId: artifact.id,
        expectedRevision: draft.baseRevision,
        title: draft.title,
        content: draft.content,
      });
      onNotice(`已保存 v${artifact.revision + 1}`);
      setConfirmAction(null);
      update(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败。");
    } finally {
      setSaving(false);
    }
  }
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
      onNotice(`已恢复 v${old.revision} 为 v${artifact.revision + 1}`);
      onOpen(artifact.id);
    } catch (e) {
      setConfirmAction(null);
      setError(e instanceof Error ? e.message : "恢复版本失败。");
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
        (event.metaKey || event.ctrlKey) &&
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
      <Button
        variant="secondary"
        size="sm"
        disabled={saving}
        aria-label="取消编辑"
        title="取消编辑 · Esc"
        onClick={() => {
          if (!dirty) {
            update(null);
            setError("");
          } else {
            setConfirmAction("discard");
          }
        }}
      >
        <X />
        <span className="toolbar-action-label">取消编辑</span>
      </Button>
      <Button
        variant="primary"
        size="sm"
        aria-label={saving ? "保存中…" : "保存版本"}
        aria-busy={saving}
        disabled={saving || !dirty || !draft.title.trim() || conflict}
        onClick={() => void save()}
        title="保存版本 · ⌘S / Ctrl+S"
      >
        {saving ? (
          <LoaderCircle className="spin" aria-hidden="true" />
        ) : (
          <Check />
        )}
        <span className="toolbar-action-label">
          {saving ? "保存中…" : "保存版本"}
        </span>
      </Button>
    </div>
  );
  const toolbar = (
    <div className="object-toolbar">
      {isPdf && <div className="pdf-toolbar-slot" ref={setPdfToolbarTarget} />}
      {artifact.content.kind !== "task" && !isPdf && (
        <span className="object-version-summary">
          {kindLabel[artifact.content.kind]}{" "}
          <span className="muted">
            · v{shown.revision}
            {draft ? " · 编辑中" : ""}
            {old ? " · 历史版本" : ""}
          </span>
        </span>
      )}
      <div className="inline">
        {!draft &&
          shown.content.kind !== "task" &&
          shown.content.kind !== "website" &&
          shown.content.kind !== "image" && (
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              aria-label="朗读对象"
              data-compact-doc-action
              title="朗读"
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
              <Volume2 />
              <span className="toolbar-action-label">朗读</span>
            </Button>
          )}
        {!draft && history === null && (
          <Button
            variant="secondary"
            size="sm"
            className="secondary-action"
            onClick={() => setHistory(artifact.revision)}
            aria-label="版本历史"
              data-compact-doc-action
            title="版本历史"
            aria-expanded={history !== null}
          >
            <History />
            <span className="toolbar-action-label">版本</span>
          </Button>
        )}
        {!draft && history !== null && (
          <div className="version-controls">
            <Select
              unstyled
              aria-label="查看版本"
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
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  disabled={historyLoading}
                  title={historyError || undefined}
                  onClick={() =>
                    void loadVersionPage(versionPage.nextCursor ?? undefined)
                  }
                >
                  {historyLoading
                    ? "读取中…"
                    : historyError
                      ? "重试读取版本"
                      : "更早版本"}
                </Button>
              )}
            <Button
              unstyled
              className="icon-button"
              aria-label="回到当前版本"
              title="结束版本查看，回到当前版本"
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
        {editActions}
        {!draft &&
          artifact.source?.mode !== "linked" &&
          !(
            artifact.content.kind === "document" &&
            artifact.content.understanding
          ) && (
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={start}
              data-compact-doc-action
              aria-label={
                old
                  ? "编辑当前版本"
                  : artifact.content.kind === "task"
                    ? "手动编辑"
                    : "编辑"
              }
              title={
                old
                  ? "编辑当前版本"
                  : artifact.content.kind === "task"
                    ? "手动编辑"
                    : "编辑"
              }
            >
              <Pencil />
              <span className="toolbar-action-label">
                {old
                  ? "编辑当前版本"
                  : artifact.content.kind === "task"
                    ? "手动编辑"
                    : "编辑"}
              </span>
            </Button>
          )}
        {artifact.source?.mode === "linked" && (
          <Button
            variant="secondary"
            size="sm"
            className="secondary-action"
            aria-label="创建可编辑副本"
            title="创建可编辑副本"
            onClick={async () => {
              try {
                const receipt = await client.execute({
                  type: "create-artifact",
                  projectId: artifact.projectId,
                  title: shown.title.slice(0, 174) + "（副本）",
                  content: shown.content,
                });
                onOpen(receipt.entityId);
              } catch (e) {
                onNotice(e instanceof Error ? e.message : "创建副本失败。");
              }
            }}
          >
            <Copy aria-hidden="true" />
            创建副本
          </Button>
        )}
      </div>
    </div>
  );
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
            当前已保存 v{artifact.revision}。下方保留的是基于 v
            {draft.baseRevision} 的草稿，不会自动覆盖新版本。
          </p>
          <details>
            <summary>对照最新内容</summary>
            {(() => {
              const titleChanged = draft.title !== artifact.title;
              const diff = computeLineDiff(
                formatArtifactComparable(artifact.title, artifact.content),
                formatArtifactComparable(draft.title, draft.content),
              );
              return (
                <div className="conflict-diff" aria-label="版本差异对照">
                  <p className="conflict-diff-meta">
                    最新 v{artifact.revision} 对照当前草稿（基于 v
                    {draft.baseRevision}）：+{diff.added} / -{diff.removed} 行
                    {titleChanged ? " · 标题有变化" : ""}
                    {diff.truncated ? " · 长文档简化块对照" : ""}
                  </p>
                  {titleChanged && (
                    <>
                      <div className="conflict-diff-line removed">
                        <span>-</span>
                        <code>标题：{artifact.title}</code>
                      </div>
                      <div className="conflict-diff-line added">
                        <span>+</span>
                        <code>标题：{draft.title}</code>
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
              已对照，继续使用这份草稿
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setConfirmAction("discard")}
            >
              放弃草稿并加载最新版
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
              正在查看历史版本 v{old.revision}（当前最新为 v{artifact.revision}）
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
                恢复此版本
              </Button>
            )}
          </div>
        )}
        {draft ? (
          <label className="field">
            标题
            <Input
              aria-label="对象标题"
              value={draft.title}
              maxLength={180}
              onChange={(e) => update({ ...draft, title: e.target.value })}
            />
          </label>
        ) : !titleInToolbar || (old && !isPdf) ? (
          <h1>{shown.title}</h1>
        ) : null}
        {shown.content.kind !== "task" && !isPdf && (
          <div className="byline">
            {actorName(state, artifact.createdBy.actantId)}
            <span>·</span>
            <time>{new Date(shown.createdAt).toLocaleDateString("zh-CN")}</time>
          </div>
        )}
        {artifact.source && !isPdf && (
          <details className="source-strip">
            <summary>
              {artifact.source.mode === "linked"
                ? "旧同步副本 · 自动同步已停用"
                : "导入副本"}
              {" · "}
              {artifact.source.relativePath}
              {artifact.source.connection?.status === "paused" &&
                " · 同步已暂停"}
              {artifact.source.connection?.status === "unavailable" &&
                " · 来源暂不可用，保留上次版本"}
            </summary>
            <small>
              {artifact.source.mode === "linked"
                ? "保留已有副本和历史版本；不会继续读取或同步原文件。"
                : `原始内容保存在 v${artifact.source.importedRevision} · 不自动同步原文件`}
            </small>
          </details>
        )}
        {draft?.content.kind === "document" ? (
          <div className="document-editor-field">
            <div className="document-editor-header">
              <span>正文 · Markdown</span>
              <div
                className="filter-tabs document-editor-modes"
                role="group"
                aria-label="编辑器视图"
              >
                {(["edit", "split", "preview"] as const).map((mode) => (
                  <Button
                    unstyled
                    key={mode}
                    aria-pressed={docView === mode}
                    onClick={() => setDocView(mode)}
                  >
                    {{ edit: "编辑", split: "分栏", preview: "预览" }[mode]}
                  </Button>
                ))}
              </div>
            </div>
            <div
              className={`document-editor-workspace${docView === "split" ? " document-editor-split" : ""}`}
            >
              {docView !== "preview" && (
                <Textarea
                  unstyled
                  className="document-editor"
                  aria-label="文档正文"
                  value={draft.content.markdown}
                  onChange={(e) =>
                    content({ kind: "document", markdown: e.target.value })
                  }
                />
              )}
              {docView !== "edit" && (
                <div
                  className="document-body document-editor-preview"
                  aria-label="Markdown 预览"
                >
                  <SafeMarkdown
                    state={state}
                    catalog={client.contentCatalog}
                    onOpen={onOpen}
                    documentTitle={draft.title || shown.title}
                  >
                    {draft.content.markdown || "尚未填写正文。"}
                  </SafeMarkdown>
                </div>
              )}
            </div>
          </div>
        ) : shown.content.kind === "document" ? (
          <>
            <div
              className="document-body"
              ref={selectionRoot}
              data-quote-menu="local"
            >
              <SafeMarkdown
                state={state}
                catalog={client.contentCatalog}
                onOpen={onOpen}
                documentTitle={shown.title}
              >
                {shown.content.markdown || "尚未填写正文。"}
              </SafeMarkdown>
            </div>
            <SelectionActions
              root={selectionRoot}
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
          </>
        ) : null}
        {shown.content.kind === "image" && (
          <>
            <img
              className="artifact-image"
              src={"/api/assets/" + shown.content.assetId}
              alt={shown.content.alt || shown.title}
            />
            {draft?.content.kind === "image" && (
              <label className="field">
                图片描述
                <Textarea
                  aria-label="图片描述"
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
                网站地址
                <Input
                  aria-label="编辑网站地址"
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
                说明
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
            <p>历史网站地址：{shown.content.url}。打开当前版本后可访问网页。</p>
          ) : (
            <BrowserHost
              client={client}
              key={artifact.id}
              artifact={artifact}
              autoOpen={autoOpenWebsite}
            />
          ))}
        {shown.content.kind === "pdf" && (
          <Suspense fallback={<p role="status">正在准备 PDF 阅读器…</p>}>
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
              文件信息{old ? ` · 正在查看历史版本 v${shown.revision}` : ""}
            </summary>
            <p>
              {shown.title} · v{shown.revision}
            </p>
            <p>
              {actorName(state, artifact.createdBy.actantId)} ·{" "}
              {new Date(shown.createdAt).toLocaleDateString("zh-CN")}
            </p>
            {artifact.source && (
              <p>
                {artifact.source.mode === "linked"
                  ? "旧同步副本 · 自动同步已停用"
                  : "导入副本"}
                {" · "}
                {artifact.source.relativePath}
                {artifact.source.connection?.status === "paused" &&
                  " · 同步已暂停"}
                {artifact.source.connection?.status === "unavailable" &&
                  " · 来源暂不可用，保留上次版本"}
                {artifact.source.mode === "linked"
                  ? " · 保留已有副本和历史版本"
                  : ` · 原始内容保存在 v${artifact.source.importedRevision}，不自动同步原文件`}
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
        {artifact.content.kind === "task" && !draft && !old && (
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
            摘要版本 v{shown.content.understanding.frameRevision}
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
                "内容已不可用"}{" "}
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
                ? "放弃尚未保存的草稿？"
                : confirmAction === "restore"
                  ? `恢复历史版本 v${old?.revision}？`
                  : "基于最新版本继续使用草稿？"}
            </DialogTitle>
            <DialogClose
              disabled={saving}
              onClick={() => setConfirmAction(null)}
            />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {confirmAction === "discard"
                ? `当前编辑内容尚未保存，放弃后将恢复到已保存的 v${artifact.revision}。`
                : confirmAction === "restore"
                  ? `将使用 v${old?.revision} 的标题和内容创建新版本 v${artifact.revision + 1}，原有历史记录不会被删除。`
                  : `请确认已对照 v${artifact.revision} 的最新内容。确认后，你可以将当前草稿保存为下一个版本。`}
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
                ? "继续编辑"
                : confirmAction === "restore"
                  ? "取消"
                  : "再对照一下"}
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
                放弃草稿
              </Button>
            ) : confirmAction === "restore" ? (
              <Button
                variant="primary"
                size="sm"
                disabled={saving}
                onClick={() => void restoreOldVersion()}
              >
                {saving ? "恢复中…" : "确认恢复"}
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
                确认继续使用
              </Button>
            )}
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
  projectId,
  onChange,
}: {
  value: TaskContent;
  editable: boolean;
  state: Workspace;
  catalog?: readonly PlatformContent[];
  projectId: string;
  onChange: (c: TaskContent) => void;
}) {
  const assignee = state.actants.find((a) => a.id === value.assigneeId),
    members = state.projects.find((p) => p.id === projectId)?.members ?? [];
  return (
    <div className="task-fields">
      <label className="field wide">
        工作要求
        <Textarea
          aria-label="工作要求"
          value={value.description}
          readOnly={!editable}
          onChange={(e) => onChange({ ...value, description: e.target.value })}
        />
      </label>
      <label className="field">
        负责人
        <Select
          aria-label="事项负责人"
          disabled={!editable}
          value={value.assigneeId}
          onChange={(e) =>
            onChange({
              ...value,
              assigneeId: e.target.value,
              model: null,
              reasoningEffort: null,
              assignment: "proposed",
              runRequested: 0,
              notBefore: null,
              everySeconds: null,
            })
          }
        >
          {state.actants
            .filter((a) => members.includes(a.principalId))
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} · {a.kind === "human" ? "人" : "智能体"}
              </option>
            ))}
        </Select>
      </label>
      {assignee?.kind === "agent" && (
        <ModelPicker
          label="执行模型"
          value={value.model ?? ""}
          disabled={!editable}
          onChange={(model) => onChange({ ...value, model: model || null })}
          reasoning={{
            value: value.reasoningEffort ?? undefined,
            onChange: (reasoningEffort) =>
              onChange({ ...value, reasoningEffort: reasoningEffort ?? null }),
            label: "事项思考深度",
          }}
        />
      )}
      <label className="field">
        截止日期
        <Input
          type="date"
          aria-label="截止日期"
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
        截止时间
        <Input
          type="time"
          aria-label="截止时间"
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
        分派状态
        <Select
          aria-label="分派状态"
          disabled={!editable}
          value={value.assignment}
          onChange={(e) =>
            onChange({
              ...value,
              assignment: e.target.value as TaskContent["assignment"],
            })
          }
        >
          <option value="proposed">待接受</option>
          <option value="accepted">已接受</option>
          <option value="declined">已拒绝</option>
        </Select>
      </label>
      <label className="field">
        执行进度
        <Select
          aria-label="执行进度"
          disabled={
            !editable ||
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
          <option value="planned">待处理</option>
          <option value="active">进行中</option>
          <option value="waiting">等待</option>
          <option value="completed">已完成</option>
          <option value="cancelled">已取消</option>
        </Select>
      </label>
      {assignee?.kind === "agent" && (
        <>
          <label className="field">
            开始时间
            <Input
              type="datetime-local"
              aria-label="开始时间"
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
            持续关注间隔（分钟）
            <Input
              type="number"
              min="1"
              max="525600"
              aria-label="持续关注间隔"
              disabled={!editable}
              placeholder="留空为单次工作"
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
            依赖事项
            <Select
              multiple
              aria-label="依赖事项"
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
            关注来源变化
            <Select
              multiple
              aria-label="关注来源变化"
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
