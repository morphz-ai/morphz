import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  ListTree,
  MessageSquareReply,
  PanelRight,
  Play,
  RotateCcw,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import type {
  CodeRewindMode,
  CodeTurnCheckpoint,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import { codeApplication } from "../../../../../packages/core/src/applications.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import { discussionId } from "../../../../../packages/core/src/model.js";
import type { TextQuoteSource } from "../../../../../packages/core/src/text-quotes.js";
import { SentTextQuotes } from "../../TextQuotes.js";
import { EvaluationMessage } from "../../EvaluationMessage.js";
import { RuntimeMessageError } from "../../RuntimeMessageError.js";
import { actorName, type WorkspaceClient } from "../../client.js";
import { quoteSource } from "../../text-quote-dom.js";
import { Badge, Button, Card } from "../../components/ui/index.js";
import { formatDateTime } from "../../i18n/format.js";
import { t, useLocale } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  executionActivityScope,
  type ActivityThread,
} from "../../execution-activity.js";
import { ExecutionDialog } from "../../ExecutionDialog.js";
import { SafeMarkdown } from "../../SafeMarkdown.js";
import {
  attachUserScrollUpTracker,
  type UserScrollUpTracker,
} from "../exchange/user-scroll-intent.js";
import { ExecutionStatusIcon } from "../../ExecutionStatusIcon.js";
import { SavedSteps, StepList } from "./CodeSteps.js";
import {
  CodeThreadStrip,
  type CodeThreadStripItem,
} from "./CodeThreadStrip.js";
import { CodeRewindDialog } from "./CodeRewindDialog.js";
import { CodeWorkspacePane } from "./CodeWorkspacePane.js";
import {
  extractPreviewUrls,
  isCodingWorkItem,
  operationCounts,
  operationLabel,
  workItems,
  type WorkItem,
} from "./code-work.js";
import { isFileOperation, type CodeStream } from "./code-timeline.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

export type { CodeStream } from "./code-timeline.js";

export type CodeSupplementTarget = NonNullable<ActivityThread["continuation"]>;

type Props = {
  client: WorkspaceClient;
  stream?: CodeStream;
  active: boolean;
  agentName?: string;
  onOpen: (id: string) => void;
  toolbarTarget?: HTMLElement | null;
  workspace?: CodeWorkspaceController;
  onSupplement?: (target: CodeSupplementTarget) => void;
  onOpenTerminal?: () => void;
};

function workTitle({ input }: WorkItem) {
  return (
    input.body.trim() ||
    input.selection ||
    input.attachments?.[0]?.name ||
    input.textQuotes?.[0]?.text ||
    t("code.view.noTextInput")
  )
    .replace(/\s+/g, " ")
    .slice(0, 76);
}

function Output({
  client,
  onOpen,
  reply,
}: {
  client: WorkspaceClient;
  onOpen: Props["onOpen"];
  reply: LiveMessage;
}) {
  useLocale();
  const boot = client.boot!;
  const renderText = (value: string) => (
    <SafeMarkdown
      state={boot.workspace}
      catalog={client.contentCatalog}
      onOpen={onOpen}
      streaming={reply.streaming}
      resourceScope={{
        projectId: reply.projectId,
        conversationId: reply.conversationId,
        threadId: reply.threadId,
        rootTurnId: reply.rootId ?? undefined,
        browserWorkspace: {
          centerId: boot.centerId,
          principalId: boot.principalId,
        },
      }}
    >
      {value}
    </SafeMarkdown>
  );
  const replySource: TextQuoteSource = {
    kind: "message",
    messageId: reply.id,
    inputId: reply.inputId ?? null,
    projectId: reply.projectId,
    conversationId: discussionId(reply),
    title: "Morphz",
    createdAt: reply.createdAt,
  };
  return (
    <div
      className="reply-content understanding-content code-prose"
      data-kind={reply.kind}
    >
      {reply.interrupted
        ? t("code.view.replyInterrupted")
        : reply.incomplete
          ? t("code.view.replyIncomplete")
          : reply.streaming
            ? t("code.view.replyStreaming")
            : null}
      <div className="code-prose-body" {...quoteSource(replySource)}>
        {reply.kind === "evaluation" ? (
          <EvaluationMessage
            message={reply}
            renderText={renderText}
            streaming={reply.streaming}
          />
        ) : reply.kind === "error" && reply.failure ? (
          <RuntimeMessageError message={reply} />
        ) : (
          renderText(reply.text)
        )}
      </div>
    </div>
  );
}

function Run({
  client,
  stream,
  work,
  checkpoint,
  onOpen,
  onSupplement,
  onOpenTurnChanges,
  onRequestRewind,
  stop,
}: {
  client: WorkspaceClient;
  stream: CodeStream;
  work: WorkItem & { thread?: ActivityThread };
  checkpoint?: CodeTurnCheckpoint;
  onOpen: Props["onOpen"];
  onSupplement?: Props["onSupplement"];
  onOpenTurnChanges?: (checkpointId: string) => void;
  onRequestRewind?: (checkpoint: CodeTurnCheckpoint, mode: CodeRewindMode, title: string) => void;
  stop: () => void;
}) {
  useLocale();
  const { input, status, replies } = work;
  const [inspect, setInspect] = useState(false);
  const scope = work.thread
    ? executionActivityScope(work.thread, client.boot!.workspace)
    : {
        projectId: input.projectId,
        conversationId: discussionId(input),
        artifactId: input.artifactId,
        inputId: input.id,
      };
  const local = client.boot!.localInputSubmissions?.[input.id];
  const steps = replies.flatMap((m) =>
    m.tool
      ? [{ id: m.id, threadId: m.threadId, at: m.createdAt, tool: m.tool }]
      : [],
  );
  const progress = replies.filter((m) => m.kind === "progress");
  const results = replies.filter((m) => !m.tool && m.kind !== "progress");
  const continuation = work.thread?.continuation;

  const output = (reply: LiveMessage) => (
    <Output key={reply.id} client={client} reply={reply} onOpen={onOpen} />
  );

  const inputSource: TextQuoteSource = {
    kind: "message",
    messageId: input.id,
    inputId: input.id,
    projectId: input.projectId,
    conversationId: discussionId(input),
    title:
      input.author.actantId === client.boot?.actantId
        ? t("code.common.me")
        : actorName(client.boot!.workspace, input.author.actantId),
    createdAt: input.createdAt,
  };

  return (
    <article className="code-run" data-input-id={input.id}>
      <div className="code-prompt">
        {input.selection && <blockquote>{input.selection}</blockquote>}
        {!!input.textQuotes?.length && (
          <SentTextQuotes
            quotes={input.textQuotes}
            onOpen={stream.onOpenQuote}
            message={{ source: inputSource, body: input.body }}
          />
        )}
        {input.body && (
          <div className="code-input-body" {...quoteSource(inputSource, 0)}>
            {input.body}
          </div>
        )}
        {input.attachments?.map((file, i) => (
          <span className="code-attachment" key={file.assetId + i}>
            {file.name}
          </span>
        ))}
      </div>
      <header className="code-run-heading">
        {status ? (
          <>
            <ExecutionStatusIcon kind={status.kind} size={18} />
            <strong>{status.label}</strong>
          </>
        ) : steps.length ? (
          <>
            <ListTree size={16} />
            <strong>{t("code.view.executionProcess")}</strong>
          </>
        ) : null}
        <time dateTime={input.createdAt}>
          {formatDateTime(input.createdAt, {
            month: "numeric",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          })}
        </time>
        <div className="code-run-heading-actions">
          {work.thread && continuation && onSupplement && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={() => onSupplement(continuation)}
            >
              <MessageSquareReply size={13} aria-hidden="true" />
              <span>{t("code.view.followUpThread")}</span>
            </Button>
          )}
          {!local && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              aria-expanded={inspect}
              onClick={() => {
                stop();
                setInspect(!inspect);
              }}
            >
              <History size={14} aria-hidden="true" />
              <span>
                {inspect
                  ? t("code.view.hideRecords")
                  : t("code.view.showRecords")}
              </span>
            </Button>
          )}
        </div>
      </header>
      {inspect ? (
        <ExecutionDialog
          client={client}
          embedded
          scope={scope}
          onOpen={onOpen}
          onClose={() => setInspect(false)}
        />
      ) : (
        <>
          {progress.length > 1 && (
            <details className="code-prior">
              <summary onClick={stop}>
                {t("code.view.priorProgress", { count: progress.length - 1 })}
              </summary>
              {progress.slice(0, -1).map(output)}
            </details>
          )}
          {progress.length > 0 && output(progress[progress.length - 1]!)}
          {status && !local ? (
            <SavedSteps
              client={client}
              scope={scope}
              live={steps}
              stop={stop}
            />
          ) : steps.length ? (
            <StepList
              steps={steps}
              client={client}
              projectId={input.projectId}
              stop={stop}
            />
          ) : null}
        </>
      )}
      {results.length > 0 && (
        <div className="code-outcome">{results.map(output)}</div>
      )}
      {checkpoint && onRequestRewind && (
        <footer
          className="code-checkpoint-bar"
          role="region"
          aria-label={t("code.view.checkpointAria")}
        >
          <div className="code-checkpoint-meta">
            {checkpoint.isGitRepo ? (
              checkpoint.hasChanges && onOpenTurnChanges ? (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={() => onOpenTurnChanges(checkpoint.checkpointId)}
                >
                  <span>
                    {t("code.view.checkpointChangedFiles", {
                      count: checkpoint.filesChanged,
                    })}
                  </span>
                  <span className="code-git-added">+{checkpoint.addedLines}</span>
                  <span className="code-git-deleted">-{checkpoint.removedLines}</span>
                </Button>
              ) : (
                <span className="code-checkpoint-label">
                  {t("code.view.checkpointNoChanges")}
                </span>
              )
            ) : (
              <span className="code-checkpoint-label">
                {t("code.common.nonGitDir")}
              </span>
            )}
            {checkpoint.concurrentConflict && (
              <Badge variant="default">
                {t("code.view.checkpointConflict")}
              </Badge>
            )}
          </div>
          <div className="code-checkpoint-actions">
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={() =>
                onRequestRewind(checkpoint, "dual", workTitle(work))
              }
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t("code.rewind.modeTitleDual")}</span>
            </Button>
            {checkpoint.isGitRepo && (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() =>
                  onRequestRewind(checkpoint, "fork", workTitle(work))
                }
              >
                <GitBranch size={12} aria-hidden="true" />
                <span>{t("code.rewind.modeFork")}</span>
              </Button>
            )}
            {checkpoint.isGitRepo && checkpoint.hasChanges && (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() =>
                  onRequestRewind(checkpoint, "files-only", workTitle(work))
                }
              >
                <span>{t("code.rewind.modeFilesOnly")}</span>
              </Button>
            )}
          </div>
        </footer>
      )}
    </article>
  );
}

export function CodeView({
  client,
  stream,
  active,
  onOpen,
  toolbarTarget,
  workspace,
  onSupplement,
  onOpenTerminal,
}: Props) {
  useLocale();
  const [selectionMode, setSelectionMode] = useState<"auto" | "overview" | "thread">("auto");
  const [picked, pick] = useState<string>();
  const [paging, setPaging] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [following, setFollowing] = useState(true);
  const lastFollowSignal = useRef(stream?.followSignal ?? 0);
  const lastGeometry = useRef<{
    scrollHeight: number;
    clientHeight: number;
    scrollTop: number;
  } | null>(null);
  const userScrollTracker = useRef<UserScrollUpTracker | null>(null);
  const followToBottom = (node: HTMLElement) => {
    node.scrollTop = node.scrollHeight;
    lastGeometry.current = {
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      scrollTop: node.scrollTop,
    };
  };
  useLayoutEffect(() => {
    const signal = stream?.followSignal ?? 0;
    if (signal > 0 && signal !== lastFollowSignal.current) {
      lastFollowSignal.current = signal;
      userScrollTracker.current?.clear();
      setFollowing(true);
      const node = viewport.current;
      if (node) followToBottom(node);
    }
  }, [stream?.followSignal]);
  const [narrowPane, setNarrowPane] = useState(false);
  const [undoingRewind, setUndoingRewind] = useState(false);
  const [selectedVerifyIdx, setSelectedVerifyIdx] = useState(0);
  const [verifyOutputOpen, setVerifyOutputOpen] = useState(false);

  useEffect(() => {
    setSelectedVerifyIdx(0);
    setVerifyOutputOpen(false);
  }, [workspace?.selectedGrant?.grantId]);
  const [rewindModal, setRewindModal] = useState<{
    checkpoint: CodeTurnCheckpoint;
    mode: CodeRewindMode;
    title: string;
  } | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const boot = client.boot;
  const rawModel =
    active && stream && boot
      ? workItems(stream, boot.runtime, client.online)
      : undefined;
  const model = useMemo(() => {
    if (!rawModel) return undefined;
    if (!workspace?.codingOnlyFilter) return rawModel;
    const filteredRecent = rawModel.recent.filter((item) => isCodingWorkItem(item));
    return {
      ...rawModel,
      recent: filteredRecent,
      preferred: filteredRecent[0] ?? rawModel.preferred,
    };
  }, [rawModel, workspace?.codingOnlyFilter]);

  const selectedThread =
    selectionMode === "overview"
      ? undefined
      : model?.threads.find((w) => w.thread.id === picked) ?? model?.threads[0];

  const work =
    selectionMode === "overview"
      ? undefined
      : selectedThread ??
        model?.recent.find((w) => w.id === picked) ??
        model?.preferred;

  const newest = model?.recent[0];
  const activeFocusedThreadId = selectedThread?.thread.id ?? null;

  useEffect(() => {
    workspace?.setFocusedThreadId(activeFocusedThreadId);
  }, [workspace, activeFocusedThreadId]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const updateWidth = () => {
      setNarrowPane(el.clientWidth < 860);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [active]);

  const stop = () => {
    lastGeometry.current = null;
    setFollowing(false);
  };

  function latest() {
    userScrollTracker.current?.clear();
    setSelectionMode("auto");
    pick(undefined);
    setFollowing(true);
    const node = viewport.current;
    if (node) followToBottom(node);
  }

  useLayoutEffect(() => {
    const node = viewport.current;
    const content = list.current;
    if (!active || !following || !node || !content) return;
    const scroll = () => {
      followToBottom(node);
    };
    scroll();
    const observer = new ResizeObserver(scroll);
    observer.observe(content);
    observer.observe(node);
    return () => observer.disconnect();
  }, [
    active,
    following,
    work?.id,
    selectedThread?.thread.id,
    selectionMode,
    !!boot,
    !!stream,
  ]);

  async function earlier() {
    stop();
    setPaging(true);
    setPageError(false);
    try {
      await client.loadEarlierHistory();
    } catch {
      setPageError(true);
    } finally {
      setPaging(false);
    }
  }

  const stripItems: CodeThreadStripItem[] = useMemo(() => {
    if (!model) return [];
    return model.threads.map((item) => {
      const t = item.thread;
      const needsIntervention =
        Boolean(t.userInputRequest) ||
        t.phase === "waiting" ||
        Boolean(t.waitKinds?.length);
      const failed = t.phase === "failed" || item.status?.kind === "failed";
      const running =
        t.lifecycle === "open" &&
        (t.phase === "running" ||
          item.status?.kind === "running" ||
          item.replies.some((r) => r.streaming));
      const stepCount = item.replies.filter((r) => Boolean(r.tool)).length;
      return {
        thread: t,
        label: item.status.label,
        title: t.title || workTitle(item),
        needsIntervention,
        running,
        failed,
        stepCount,
        summary: t.summary,
      };
    });
  }, [model]);

  const allSessionThreads = useMemo(() => {
    if (!boot?.runtime.activity?.threads || !stream) return [];
    return boot.runtime.activity.threads.filter(
      (t) =>
        t.projectId === stream.projectId &&
        (t.conversationId ?? t.projectId) ===
          (model?.recent[0]?.input.conversationId ??
            model?.recent[0]?.input.projectId ??
            stream.projectId),
    );
  }, [boot?.runtime.activity?.threads, stream, model?.recent]);

  const previewUrls = useMemo(() => {
    const texts: string[] = [];
    if (workspace?.lastVerifyResult?.outputTail) {
      texts.push(workspace.lastVerifyResult.outputTail);
    }
    if (work) {
      for (const reply of work.replies) {
        if (reply.text) texts.push(reply.text);
        if (reply.tool?.result) texts.push(reply.tool.result);
      }
    }
    return extractPreviewUrls(texts.join("\n"));
  }, [workspace?.lastVerifyResult?.outputTail, work]);

  const visible = Boolean(active && boot && stream && model);
  const hasPane = Boolean(workspace?.openedPane);
  const showNarrowPaneOnly = hasPane && narrowPane;
  useEffect(() => {
    const node = viewport.current;
    if (!node || !visible || showNarrowPaneOnly) return;
    const tracker = attachUserScrollUpTracker(node);
    userScrollTracker.current = tracker;
    return () => {
      tracker.dispose();
      if (userScrollTracker.current === tracker) {
        userScrollTracker.current = null;
      }
    };
  }, [visible, showNarrowPaneOnly]);
  if (!active || !boot || !stream || !model) return null;

  const dirtyCount = workspace?.gitStatus?.entries.length ?? 0;
  const verifyCommands = workspace?.verifyCommands ?? [];
  const activeVerifyCmd = verifyCommands[selectedVerifyIdx] ?? verifyCommands[0] ?? null;

  const topbarNode =
    active && toolbarTarget
      ? createPortal(
          <div className="code-topbar-actions">
            {workspace?.selectedGrant ? (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                title={workspace.selectedGrant.path}
                onClick={() => workspace.openInspectorWorkspace()}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>
                  {workspace.activeProjectTitle &&
                  workspace.activeProjectTitle !== workspace.selectedGrant.name
                    ? `${workspace.activeProjectTitle} · ${workspace.selectedGrant.name}`
                    : workspace.selectedGrant.name}
                  {workspace.gitStatus?.branch
                    ? ` · ${workspace.gitStatus.branch}`
                    : ""}
                </span>
              </Button>
            ) : workspace?.isProjectWorkspace && workspace?.activeProjectTitle ? (
              <div className="code-run-heading">
                <Badge variant="default">{workspace.activeProjectTitle}</Badge>
                {workspace.canChooseDirectory && (
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    disabled={workspace.choosingDirectory}
                    onClick={() => void workspace.chooseDirectory()}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    <span>{t("code.common.addDirectory")}</span>
                  </Button>
                )}
              </div>
            ) : workspace?.canChooseDirectory ? (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                disabled={workspace.choosingDirectory}
                onClick={() =>
                  workspace.isProjectWorkspace
                    ? void workspace.chooseDirectory()
                    : workspace.openAddProjectDialog("create")
                }
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>
                  {workspace.isProjectWorkspace
                    ? t("code.common.addDirectory")
                    : t("code.common.addProject")}
                </span>
              </Button>
            ) : null}

            {workspace?.lastRewindBackup && (
              <Button
                variant="secondary"
                size="xs"
                type="button"
                disabled={undoingRewind}
                onClick={() => {
                  setUndoingRewind(true);
                  void workspace
                    .undoRewind()
                    .finally(() => setUndoingRewind(false));
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>
                  {undoingRewind
                    ? t("code.view.undoing")
                    : t("code.view.undoRewind")}
                </span>
              </Button>
            )}

            {workspace && (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                onClick={() => {
                  workspace.openInspectorWorkspace();
                  const firstChanged = workspace.gitStatus?.entries[0];
                  if (firstChanged) workspace.openDiff(firstChanged.path);
                }}
              >
                <PanelRight size={13} aria-hidden="true" />
                <span>{t("code.common.review")}</span>
                {dirtyCount > 0 && (
                  <Badge variant="default">{dirtyCount}</Badge>
                )}
              </Button>
            )}

            {workspace && verifyCommands.length > 0 && activeVerifyCmd && (
              <div className="code-verify-bar">
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  disabled={workspace.verifyRunning}
                  title={t("code.view.runVerifyTitle", {
                    command: activeVerifyCmd.command,
                  })}
                  onClick={() => void workspace.runVerifyCommand(activeVerifyCmd.command)}
                >
                  <Play size={12} aria-hidden="true" />
                  <span>
                    {workspace.verifyRunning
                      ? t("code.view.verifying")
                      : activeVerifyCmd.label}
                  </span>
                </Button>
                {verifyCommands.length > 1 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    aria-label={t("code.view.switchVerifyAria")}
                    onClick={() =>
                      setSelectedVerifyIdx((prev) => (prev + 1) % verifyCommands.length)
                    }
                  >
                    <span>
                      {(selectedVerifyIdx % verifyCommands.length) + 1}/{verifyCommands.length}
                    </span>
                  </Button>
                )}
                {workspace.lastVerifyResult && (
                  <Button
                    variant={workspace.lastVerifyResult.ok ? "secondary" : "destructive"}
                    size="xs"
                    type="button"
                    onClick={() => setVerifyOutputOpen((v) => !v)}
                  >
                    <span>
                      {workspace.lastVerifyResult.ok
                        ? t("code.view.verifyPassed")
                        : t("code.view.verifyFailed")}{" "}
                      {workspace.lastVerifyResult.durationMs >= 1000
                        ? `${(workspace.lastVerifyResult.durationMs / 1000).toFixed(1)}s`
                        : `${workspace.lastVerifyResult.durationMs}ms`}
                    </span>
                  </Button>
                )}
              </div>
            )}

            {workspace && (
              <Button
                variant={workspace.codingOnlyFilter ? "secondary" : "ghost"}
                size="xs"
                type="button"
                aria-pressed={workspace.codingOnlyFilter}
                title={t("code.view.codingOnlyTitle")}
                onClick={workspace.toggleCodingOnlyFilter}
              >
                <span>{t("code.view.codingOnly")}</span>
              </Button>
            )}

            {onOpenTerminal && (
              <Button
                variant="ghost"
                size="xs"
                type="button"
                title={
                  workspace?.selectedGrant
                    ? t("code.view.openGrantInTerminal", {
                        name: workspace.selectedGrant.name,
                      })
                    : t("code.view.openTerminal")
                }
                onClick={onOpenTerminal}
              >
                <Terminal size={13} aria-hidden="true" />
                <span>{t("code.view.terminal")}</span>
              </Button>
            )}

            {workspace?.codeHarnessReady && (
              <Badge
                variant="success"
                className="code-harness-badge"
                title={t("code.view.harnessReadyTitle")}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                <span>{t("code.view.harnessReady")}</span>
              </Badge>
            )}
          </div>,
          toolbarTarget,
        )
      : null;

  return (
    <section
      ref={rootRef}
      className="code-view"
      aria-label={codeApplication.title}
      data-view={selectionMode === "overview" ? "overview" : "focus"}
    >
      {topbarNode}

      <CodeThreadStrip
        threads={stripItems}
        allThreadsForTree={allSessionThreads}
        focusedThreadId={
          selectionMode === "overview" ? null : activeFocusedThreadId
        }
        onSelectThread={(threadId) => {
          if (threadId === null) {
            setSelectionMode("overview");
            pick(undefined);
            setFollowing(true);
          } else {
            setSelectionMode("thread");
            pick(threadId);
            setFollowing(true);
          }
        }}
        hasEarlier={Boolean(client.olderHistoryCursor)}
        pagingEarlier={paging}
        onEarlier={() => void earlier()}
        atLatest={following && !picked && selectionMode !== "overview"}
        onLatest={latest}
      />

      {verifyOutputOpen && workspace?.lastVerifyResult && (
        <div
          className="code-verify-output"
          role="region"
          aria-label={t("code.view.verifyOutputAria")}
        >
          <div>
            <strong>{workspace.lastVerifyResult.command}</strong> ·{" "}
            {workspace.lastVerifyResult.ok
              ? t("code.view.verifyPassed")
              : t("code.view.verifyFailedExit", {
                  exitCode: workspace.lastVerifyResult.exitCode ?? 1,
                })}
          </div>
          <pre className="m-0 whitespace-pre-wrap">{workspace.lastVerifyResult.outputTail}</pre>
        </div>
      )}

      {previewUrls.length > 0 && (
        <div
          className="code-preview-links px-3.5"
          role="region"
          aria-label={t("code.view.previewUrlsAria")}
        >
          {previewUrls.map((url) => (
            <Button
              key={url}
              variant="ghost"
              size="xs"
              type="button"
              onClick={() => {
                if (window.morphzDesktop?.openExternal) {
                  void window.morphzDesktop.openExternal(url);
                } else {
                  window.open(url, "_blank", "noopener,noreferrer");
                }
              }}
            >
              <ExternalLink size={12} aria-hidden="true" />
              <span>{t("code.view.previewUrl", { url })}</span>
            </Button>
          ))}
        </div>
      )}

      <div className={cn("code-main-body", hasPane && !narrowPane && "has-split")}>
        {!showNarrowPaneOnly && (
          <div
            className="code-scroll"
            ref={viewport}
            onScroll={(e) => {
              const node = e.currentTarget;
              const trusted = e.nativeEvent.isTrusted;
              const curTop = node.scrollTop;
              const curClientHeight = node.clientHeight;
              const curScrollHeight = node.scrollHeight;
              const last = lastGeometry.current;
              const lastClampBudget = last
                ? Math.max(0, curClientHeight - last.clientHeight) +
                  Math.max(0, last.scrollHeight - curScrollHeight)
                : 0;
              if (following && trusted && last) {
                const layoutChanged =
                  curScrollHeight !== last.scrollHeight ||
                  curClientHeight !== last.clientHeight;
                const movedUp = curTop < last.scrollTop - 1.5;
                if (layoutChanged || !movedUp) {
                  const tracker = userScrollTracker.current;
                  const pointerDraggedUp =
                    Boolean(tracker?.isPointerActive()) &&
                    curTop < last.scrollTop - lastClampBudget - 1.5;
                  const userInitiatedUp =
                    Boolean(tracker?.hasRecentUpwardGesture(performance.now())) ||
                    pointerDraggedUp;
                  if (!userInitiatedUp) {
                    if (curScrollHeight - curTop - curClientHeight > 1.5) {
                      followToBottom(node);
                    } else {
                      lastGeometry.current = {
                        scrollHeight: curScrollHeight,
                        clientHeight: curClientHeight,
                        scrollTop: curTop,
                      };
                    }
                    return;
                  }
                }
              }
              const nextFollowing =
                curScrollHeight - curTop - curClientHeight < 24;
              setFollowing(nextFollowing);
              lastGeometry.current = nextFollowing
                ? {
                    scrollHeight: curScrollHeight,
                    clientHeight: curClientHeight,
                    scrollTop: curTop,
                  }
                : null;
            }}
          >
            <div className="code-list" ref={list}>
              {pageError && (
                <p role="alert">{t("code.view.loadEarlierError")}</p>
              )}
              {stream.loading && (
                <p role="status">{t("code.view.loadingConversation")}</p>
              )}

              {selectionMode === "overview" ? (
                <div className="code-overview">
                  {model.threads.length === 0 && model.recent.length === 0 ? (
                    <div className="code-empty">
                      <Terminal size={24} />
                      <span>{t("code.view.emptyOverview")}</span>
                    </div>
                  ) : (
                    <>
                      {model.threads.map((item) => {
                        const toolMsgs = item.replies.filter((m) => Boolean(m.tool));
                        const counts = operationCounts(
                          toolMsgs.map((m) => m.tool!.name),
                        );
                        const touchedFiles = toolMsgs.filter((m) =>
                          isFileOperation(m.tool!),
                        ).length;
                        const continuation = item.thread.continuation;
                        return (
                          <Card key={item.thread.id} className="code-live-card">
                            <div className="code-live-card-header">
                              <div className="code-live-card-title">
                                <ExecutionStatusIcon
                                  kind={item.status.kind}
                                  size={18}
                                />
                                <strong>{item.thread.title || workTitle(item)}</strong>
                                <Badge variant="default">{item.status.label}</Badge>
                              </div>
                              <div className="code-live-card-actions">
                                {continuation && onSupplement && (
                                  <Button
                                    variant="ghost"
                                    size="xs"
                                    type="button"
                                    onClick={() => onSupplement(continuation)}
                                  >
                                    <MessageSquareReply size={13} aria-hidden="true" />
                                    <span>{t("code.view.followUp")}</span>
                                  </Button>
                                )}
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  type="button"
                                  onClick={() => {
                                    setSelectionMode("thread");
                                    pick(item.thread.id);
                                    setFollowing(true);
                                  }}
                                >
                                  <span>{t("code.view.enterThread")}</span>
                                  <ArrowRight size={12} aria-hidden="true" />
                                </Button>
                              </div>
                            </div>
                            {item.thread.summary && (
                              <p className="code-live-card-summary">
                                {item.thread.summary}
                              </p>
                            )}
                            <div className="code-live-card-meta">
                              <span>
                                {t("code.view.cardSteps", {
                                  count: toolMsgs.length,
                                })}
                              </span>
                              {touchedFiles > 0 && (
                                <span>
                                  {t("code.view.cardTouchedFiles", {
                                    count: touchedFiles,
                                  })}
                                </span>
                              )}
                              {counts.map(([name, n]) => (
                                <span key={name}>
                                  {operationLabel(name)} {n}
                                </span>
                              ))}
                            </div>
                          </Card>
                        );
                      })}
                      {model.recent.length > 0 && model.threads.length === 0 && (
                        <Run
                          key={model.recent[0]!.id}
                          work={model.recent[0]!}
                          checkpoint={workspace?.checkpointsByInputId.get(
                            model.recent[0]!.input.id,
                          )}
                          stream={stream}
                          client={client}
                          onOpen={onOpen}
                          onSupplement={onSupplement}
                          onOpenTurnChanges={
                            workspace
                              ? (cpId) => void workspace.openTurnChanges(cpId)
                              : undefined
                          }
                          onRequestRewind={(checkpoint, mode, title) =>
                            setRewindModal({ checkpoint, mode, title })
                          }
                          stop={stop}
                        />
                      )}
                    </>
                  )}
                </div>
              ) : (
                <>
                  {!stream.loading && !work && !model.separate.length && (
                    <div className="code-empty">
                      <Terminal size={24} />
                      <span>{t("code.view.emptyFocus")}</span>
                    </div>
                  )}
                  {model.separate.length > 0 && (
                    <details className="code-prior">
                      <summary onClick={stop}>
                        {t("code.view.separateRecords", {
                          count: model.separate.length,
                        })}
                      </summary>
                      {model.separate
                        .filter((m) => !m.tool)
                        .map((reply) => (
                          <Output
                            client={client}
                            key={reply.id}
                            reply={reply}
                            onOpen={onOpen}
                          />
                        ))}
                      <StepList
                        client={client}
                        projectId={stream.projectId}
                        stop={stop}
                        steps={model.separate.flatMap((m) =>
                          m.tool ? [{ id: m.id, at: m.createdAt, tool: m.tool }] : [],
                        )}
                      />
                    </details>
                  )}
                  {work && (
                    <Run
                      key={selectedThread?.thread.id ?? work.id}
                      work={work}
                      checkpoint={workspace?.checkpointsByInputId.get(
                        work.input.id,
                      )}
                      stream={stream}
                      client={client}
                      onOpen={onOpen}
                      onSupplement={onSupplement}
                      onOpenTurnChanges={
                        workspace
                          ? (cpId) => void workspace.openTurnChanges(cpId)
                          : undefined
                      }
                      onRequestRewind={(checkpoint, mode, title) =>
                        setRewindModal({ checkpoint, mode, title })
                      }
                      stop={stop}
                    />
                  )}
                  {!selectedThread && newest && newest.id !== work?.id && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="code-newer"
                      onClick={() => {
                        setSelectionMode("thread");
                        pick(newest.id);
                        setFollowing(true);
                      }}
                    >
                      <ArrowRight size={14} aria-hidden="true" />
                      <span>{workTitle(newest)}</span>
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {workspace && hasPane && (
          <CodeWorkspacePane controller={workspace} narrow={narrowPane} />
        )}
      </div>

      {workspace && (
        <CodeRewindDialog
          open={Boolean(rewindModal)}
          checkpoint={rewindModal?.checkpoint ?? null}
          initialMode={rewindModal?.mode ?? "dual"}
          turnTitle={rewindModal?.title ?? ""}
          controller={workspace}
          onClose={() => setRewindModal(null)}
        />
      )}
    </section>
  );
}
