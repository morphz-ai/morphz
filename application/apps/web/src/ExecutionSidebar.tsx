import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { observeSupplementAttention } from "./supplement-attention.js";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  MessageSquarePlus,
  Wrench,
} from "lucide-react";
import type { ExecutionReadScope } from "../../../packages/core/src/execution.js";
import type { ConversationStream, LiveMessage } from "../../../packages/core/src/live-conversation.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { copyText as copyMessage } from "./clipboard-text.js";
import { ExecutionDialog } from "./ExecutionDialog.js";
import { ExecutionControlActions } from "./features/execution/ExecutionControlActions.js";
import { liveToolPresentation } from "./execution-presentation.js";
import { StopResponse, ToolMessage } from "./Conversation.js";
import { useConversationStream } from "./useConversationStream.js";
import { InspectorPanel } from "./InspectorPanel.js";
import type { InspectorLayout } from "./inspector-layout.js";
import type { ComposerOption } from "./ComposerOptions.js";
import type { InputContinuation } from "../../../packages/core/src/continuation.js";
import { activeExecutionThreads } from "../../../packages/core/src/conversation.js";
import { inputExecutionRecordStatus } from "./message-execution-record.js";
import type { ScriptOutput } from "../../../packages/core/src/script-delivery.js";
import {
  executionActivityClock,
  executionActivityOverview,
  executionActivityOverviewSummary,
  executionActivityScope,
  executionActivitySummary,
  executionActivityRoots,
  executionActivityDescendants,
  executionActivityGroupStatus,
  executionActivityCanReply,
  executionActivityChildren,
  executionActivityThreadAvailable,
  executionActivityOrigin,
  withLiveToolActivity,
  type ActivityThread,
} from "./execution-activity.js";
import { projectDisplayLabel } from "./project-display-label.js";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon.js";
import { ExecutionProgress } from "./ExecutionProgress.js";
import { modelActivityLabels } from "./conversation-presentation.js";
import { RunningActivityIcon } from "./RunningActivityIcon.js";
import { Tooltip } from "./ui/Tooltip.js";
import { UserInputPreview } from "./UserInputPreview.js";
import {
  executionModelLabel,
  executionModelDescription,
} from "./execution-model.js";
import {
  executionTargetLabel,
  executionTargetDescription,
  ExecutionTargetIcon,
} from "./execution-target.js";
import { Button } from "./components/ui/index.js";

export function executionLivePhaseLabel({
  running,
  hasLiveTools,
  runningContextTx,
  modelActivity,
}: {
  running: boolean;
  hasLiveTools: boolean;
  runningContextTx: boolean;
  modelActivity?: keyof typeof modelActivityLabels;
}): string | null {
  if (!running || hasLiveTools) return null;
  if (runningContextTx) return "正在整理认知上下文…";
  if (modelActivity) return modelActivityLabels[modelActivity];
  return "等待下一步响应…";
}

export function liveToolCallSummary(
  tool: NonNullable<LiveMessage["tool"]>,
  state: Workspace,
): Readonly<{
  title: string;
  detail: string | undefined;
  statusLabel: string;
}> {
  const presentation = liveToolPresentation(tool, state);
  const intent = tool.intent?.trim();
  return {
    ...presentation,
    title: intent || presentation.title,
  };
}

function ExecutionLiveToolCall({
  message,
  state,
}: {
  message: LiveMessage;
  state: Workspace;
}) {
  const tool = message.tool!;
  const intent = tool.intent?.trim();
  const [copiedField, setCopiedField] = useState<"args" | "result" | null>(
    null,
  );
  const copyTimer = useRef<number | undefined>(undefined);
  if (!intent) return <ToolMessage message={message} state={state} />;
  const summary = liveToolCallSummary(tool, state);
  const handleCopy = (field: "args" | "result", value: string) => {
    void copyMessage(value)
      .then(() => {
        setCopiedField(field);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopiedField(null), 1600);
      })
      .catch(() => {});
  };
  return (
    <details className="message-tool" data-tool-status={tool.status}>
      <summary>
        <ChevronRight className="tool-chevron" size={14} />
        <Wrench size={14} aria-hidden="true" />
        <span className="tool-name" title={summary.detail || summary.title}>
          {summary.title}
          {summary.detail ? ` · ${summary.detail}` : ""}
        </span>
        <span className="tool-state">{summary.statusLabel}</span>
      </summary>
      <div className="tool-details">
        {tool.arguments && (
          <>
            <div className="tool-detail-header">
              <span className="tool-detail-label">参数</span>
              <Button
                unstyled
                className="inline-pre-copy"
                onClick={() => handleCopy("args", tool.arguments ?? "")}
              >
                {copiedField === "args" ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                <span>{copiedField === "args" ? "已复制" : "复制"}</span>
              </Button>
            </div>
            <pre>{tool.arguments}</pre>
          </>
        )}
        {tool.result !== undefined && (
          <>
            <div className="tool-detail-header">
              <span className="tool-detail-label">结果</span>
              {tool.result && (
                <Button
                  unstyled
                  className="inline-pre-copy"
                  onClick={() => handleCopy("result", tool.result ?? "")}
                >
                  {copiedField === "result" ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                  <span>{copiedField === "result" ? "已复制" : "复制"}</span>
                </Button>
              )}
            </div>
            <pre>{tool.result || "无文本输出"}</pre>
          </>
        )}
        {tool.truncated && <small>内容已截断</small>}
      </div>
    </details>
  );
}

export function ExecutionSidebar({
  client,
  toolStream,
  scope,
  layout,
  onResize,
  onClose,
  onSelect,
  onApproval,
  onSupplement,
  onReply,
  onOpen,
  onOpenScript,
  viewOptions,
  embedded = false,
  headerLeading,
  leading,
  compactRecent,
  onToggleCompactRecent,
  onRefresh,
}: {
  client: WorkspaceClient;
  toolStream?: ConversationStream;
  scope: ExecutionReadScope;
  layout: InspectorLayout;
  onResize: (width: number) => void;
  onClose: () => void;
  onSelect: (scope: ExecutionReadScope) => void;
  onApproval?: (fingerprint: string) => void;
  onSupplement?: (target: InputContinuation) => void;
  onReply?: (thread: ActivityThread) => void;
  onOpen: (id: string, revision?: number) => void;
  onOpenScript?: (output: ScriptOutput) => void;
  viewOptions?: ComposerOption[];
  embedded?: boolean;
  headerLeading?: ReactNode;
  leading?: ReactNode;
  compactRecent?: boolean;
  onToggleCompactRecent?: () => void;
  onRefresh?: () => void | Promise<void>;
}) {
  const state = client.boot!.workspace,
    runtime = useMemo(
      () => withLiveToolActivity(client.boot!.runtime, toolStream),
      [client.boot!.runtime, toolStream],
    );
  const input = state.inputs.find((i) => i.id === scope.inputId);
  const delivery = runtime.deliveries.find((d) => d.inputId === scope.inputId);
  const [stopping, setStopping] = useState(false),
    [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [controlNotice, setControlNotice] = useState("");
  const [showOther, setShowOther] = useState(false);
  const [fallbackCompactRecent, setFallbackCompactRecent] = useState(false);
  const isCompactRecent = compactRecent ?? fallbackCompactRecent;
  const toggleCompactRecent =
    onToggleCompactRecent ??
    (() => setFallbackCompactRecent((prev) => !prev));
  const threads = runtime.activity?.threads ?? [];
  const currentThread = threads.find((t) => t.id === scope.threadId);
  const [retainedThread, setRetainedThread] = useState(currentThread);
  useEffect(() => {
    if (currentThread) setRetainedThread(currentThread);
  }, [currentThread]);
  const thread =
    currentThread ??
    (retainedThread?.id === scope.threadId ? retainedThread : undefined);
  const detail = !!(scope.inputId || scope.threadId);
  const branches = executionActivityRoots(
    threads.filter((t) => t.inputId === scope.inputId),
  );
  const supplementThreads = activeExecutionThreads(runtime).filter(
    (t) => t.inputId === scope.inputId && t.continuation,
  );
  const supplementTarget = scope.threadId
    ? supplementThreads.find((t) => t.id === scope.threadId)?.continuation
    : supplementThreads.length === 1
      ? supplementThreads[0]?.continuation
      : undefined;
  const readOnly = "runtime" in scope;
  const streamConversation = scope.conversationId ?? scope.projectId ?? "";
  const streamProject =
    state.conversations.find((c) => c.id === streamConversation)?.projectId ??
    scope.projectId ??
    "";
  const stream = useConversationStream(
    streamProject,
    streamConversation,
    detail && runtime.configured && !readOnly,
  );
  const messages = stream.messages.filter((m) =>
    scope.threadId
      ? m.threadId === scope.threadId
      : m.inputId === scope.inputId,
  );
  const liveTools = messages.filter(
    (m) =>
      m.tool &&
      m.tool.name !== "context_tx" &&
      (m.streaming ||
        ["running", "generating", "pending"].includes(m.tool.status)),
  );
  const runningContextTx = messages.some(
    (m) =>
      m.tool?.name === "context_tx" &&
      (m.streaming ||
        ["running", "generating", "pending"].includes(m.tool.status)),
  );
  const latestModelActivity = [...messages]
    .filter((m) => m.modelActivity)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const {
    activityThreads,
    active,
    recent,
    activeCount,
    activityAvailable,
    activityComplete,
  } = executionActivityOverview(
    state,
    threads,
    scope,
    true,
    !client.boot!.capabilities.teamAuthentication,
    runtime,
  );
  const threadSummary = thread
    ? executionActivitySummary(
        thread,
        client.online &&
          !!currentThread &&
          executionActivityThreadAvailable(thread, runtime),
      )
    : "";
  const threadStatus = thread
    ? executionActivityGroupStatus(
        thread,
        activityThreads,
        (value) =>
          client.online &&
          !!currentThread &&
          executionActivityThreadAvailable(value, runtime),
        client.online ? runtime.attention : undefined,
      )
    : undefined;
  const threadNeedsInput =
    !!thread && (threadStatus?.replies?.includes(thread) ?? false);
  const livePhaseLabel = executionLivePhaseLabel({
    running: threadStatus?.kind === "running" || delivery?.state === "running",
    hasLiveTools: liveTools.length > 0,
    runningContextTx,
    modelActivity: latestModelActivity?.modelActivity,
  });
  const childrenInDetail = thread
    ? executionActivityChildren(thread, activityThreads).filter(
        (child) => !!child.delegation,
      )
    : [];
  const summaryRef = useRef<HTMLParagraphElement>(null);
  const [summaryVisible, setSummaryVisible] = useState(true);
  useEffect(() => {
    const node = summaryRef.current;
    if (!node || threadStatus?.kind !== "running") return;
    let intersecting = true;
    const sync = () =>
      setSummaryVisible(intersecting && document.visibilityState !== "hidden");
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = !!entry?.isIntersecting;
      sync();
    });
    observer.observe(node);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [threadStatus?.kind, threadSummary]);
  const supplementAction = supplementTarget && onSupplement && (
    <Tooltip label={threadNeedsInput ? "补充 · 有待答问题" : "补充要求"}>
      <Button
        unstyled
        className={`icon-button execution-supplement${threadNeedsInput ? " needs-input" : ""}`}
        ref={threadNeedsInput ? observeSupplementAttention : undefined}
        aria-label="补充"
        disabled={
          !client.online || !runtime.connected || !runtime.activity?.available
        }
        onClick={() => onSupplement(supplementTarget)}
      >
        <MessageSquarePlus aria-hidden="true" />
      </Button>
    </Tooltip>
  );
  const activitySummary = executionActivityOverviewSummary(
    runtime,
    activityAvailable,
    activeCount,
  );
  async function refresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    setError("");
    try {
      await onRefresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  }
  async function stop() {
    if (!input) return;
    setStopping(true);
    setError("");
    try {
      await client.cancelInput(input.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
    }
  }
  const selectedStatus = scope.threadId
    ? threadStatus
    : inputExecutionRecordStatus(runtime, input, client.online);
  const detailStatus = (scope.threadId || selectedStatus) && (
    <span
      className="execution-origin-status"
      title={selectedStatus?.label ?? "此分支不在当前快照中"}
      data-status={selectedStatus?.kind ?? "unknown"}
    >
      <ExecutionStatusIcon kind={selectedStatus?.kind} size={18} />
      <span className="execution-status-label">
        {selectedStatus?.label ?? "此分支不在当前快照中"}
      </span>
    </span>
  );
  const detailActions = (
    <div className="execution-origin-actions">
      {supplementAction}
      {scope.threadId && currentThread?.lifecycle === "open" && (
        <ExecutionControlActions
          key={`${client.boot!.csrfToken}:${JSON.stringify(scope)}`}
          scope={scope}
          thread={currentThread}
          disabled={
            !client.online ||
            !runtime.connected ||
            !activityAvailable ||
            !executionActivityThreadAvailable(currentThread, runtime)
          }
          onNotice={setControlNotice}
          onControl={async (action) => {
            try {
              await client.controlExecution({ scope, action });
            } catch (cause) {
              // One failed command may reconcile the current bounded head;
              // never retry a Human's control with a newer revision.
              void client.refreshView().catch(() => {});
              throw cause;
            }
            void client.refreshView().catch(() => false);
          }}
        />
      )}
    </div>
  );
  const row = (t: ActivityThread, options?: { compact?: boolean }) => {
    const compact = options?.compact === true;
    const available =
      client.online && executionActivityThreadAvailable(t, runtime);
    const status = executionActivityGroupStatus(
      t,
      activityThreads,
      (value) =>
        client.online && executionActivityThreadAvailable(value, runtime),
      client.online ? runtime.attention : undefined,
    );
    const children = executionActivityDescendants(t, activityThreads);
    const reply =
      !status.approvals && status.replies?.length === 1
        ? status.replies[0]
        : undefined;
    const approval =
      !status.replies && status.approvals?.length === 1
        ? status.approvals[0]
        : undefined;
    const summary =
      status.kind === "approval" ||
      status.kind === "input" ||
      status.kind === "waiting"
        ? status.label
        : executionActivitySummary(t, available);
    const origin = executionActivityOrigin(
      t,
      state,
      client.contentCatalog,
      client.boot!.outputs,
      client.boot!.scriptOutputs,
    );
    const model = t.executionModel ? executionModelLabel(t.executionModel) : "";
    const target = t.executionTarget
      ? executionTargetLabel(t.executionTarget)
      : "";
    const subagentCount = children.filter((child) => !!child.delegation).length;
    const subtaskCount = children.length - subagentCount;
    const childCountLabel = [
      subtaskCount > 0 ? `${subtaskCount} 个子任务` : "",
      subagentCount > 0 ? `${subagentCount} 个子智能体` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const metadata = [
      executionActivityClock(t),
      model,
      origin,
      childCountLabel,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <div key={t.id} className="execution-activity-entry">
        <Button
          unstyled
          className="execution-activity-row"
          data-compact={compact ? "true" : undefined}
          data-thread-id={t.id}
          data-root-id={t.rootId}
          aria-label={[
            t.title || "执行事项",
            status.label,
            summary === status.label ? "" : summary,
            origin,
            executionActivityClock(t),
            model,
            target,
          ]
            .filter(Boolean)
            .join(" · ")}
          onClick={() => {
            if (reply && onReply) {
              onSelect(executionActivityScope(reply, state));
              onReply(reply);
            } else if (approval && onApproval)
              onApproval(approval.approval.fingerprint);
            else onSelect(executionActivityScope(t, state));
          }}
        >
          <span
            className="execution-activity-icon"
            data-status={status.kind}
            title={status.label}
          >
            <ExecutionStatusIcon kind={status.kind} size={19} />
          </span>
          <span className="execution-activity-body">
            <strong title={t.title}>{t.title || "执行事项"}</strong>
            {summary && (
              <span
                className="execution-activity-summary"
                data-status={status.kind}
                title={summary}
              >
                {summary}
              </span>
            )}
            {!compact && (
              <span className="execution-activity-meta" title={metadata}>
                <time
                  dateTime={
                    t.outcome?.terminalKind === t.lifecycle
                      ? t.outcome.createdAt
                      : t.updatedAt
                  }
                >
                  {executionActivityClock(t)}
                </time>
                {t.executionModel && (
                  <>
                    {" · "}
                    <span
                      className="execution-model-meta"
                      title={executionModelDescription(t.executionModel)}
                    >
                      {model}
                    </span>
                  </>
                )}
                {origin && (
                  <>
                    {" · "}
                    <span className="execution-activity-project" title={origin}>
                      {origin}
                    </span>
                  </>
                )}
                {childCountLabel && (
                  <>
                    {" · "}
                    {childCountLabel}
                  </>
                )}
              </span>
            )}
            {!compact && t.executionTarget && (
              <span
                className="execution-activity-target"
                title={executionTargetDescription(t.executionTarget)}
              >
                <ExecutionTargetIcon target={t.executionTarget} />
                <span className="execution-target-meta">{target}</span>
              </span>
            )}
          </span>
          {compact && (
            <time
              className="execution-activity-compact-time"
              dateTime={
                t.outcome?.terminalKind === t.lifecycle
                  ? t.outcome.createdAt
                  : t.updatedAt
              }
              title={metadata}
            >
              {executionActivityClock(t)}
            </time>
          )}
          <ChevronRight size={14} aria-hidden="true" />
        </Button>
        <UserInputPreview
          thread={t}
          onReply={onReply}
          disabled={!executionActivityCanReply(t, available)}
        />
      </div>
    );
  };
  const content = (
    <div className="execution-sidebar-scroll">
      {embedded && detail && (
        <div className="execution-detail-header">
          <div className="execution-header-context">
            {headerLeading}
            {detailStatus}
          </div>
          {detailActions}
        </div>
      )}
      {controlNotice && (
        <div className="execution-control-feedback">
          <p role="alert">{controlNotice}</p>
          {onRefresh && (
            <Button
              unstyled
              data-size="sm"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              刷新
            </Button>
          )}
        </div>
      )}
      {!detail && (
        <small className="sr-only execution-scope-count">
          {activitySummary}
        </small>
      )}
      {!runtime.connected && (
        <p className="execution-activity-notice" role="status">
          <span>连接中断，保留上次记录，进行中的状态待核对。</span>
          {onRefresh && (
            <Button
              unstyled
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {refreshing ? "重试中" : "重试"}
            </Button>
          )}
        </p>
      )}
      {runtime.connected && !runtime.activity?.available && (
        <p className="execution-activity-notice" role="status">
          <span>
            {runtime.activity?.readScopes?.some(
              (value) => value.currentAvailable,
            )
              ? "部分后台状态暂不可用，未核对部分保留上次记录。"
              : "后台状态暂不可用，以下保留上次记录。"}
          </span>
          {onRefresh && (
            <Button
              unstyled
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {refreshing ? "刷新中" : "刷新"}
            </Button>
          )}
        </p>
      )}
      {runtime.connected &&
        runtime.activity?.available &&
        runtime.activity.readScopes?.some(
          (value) => !value.historyAvailable && !value.historyRetained,
        ) && (
          <p className="execution-activity-notice" role="status">
            <span>历史记录刷新失败，当前活动状态可用。</span>
            {onRefresh && (
              <Button
                unstyled
                disabled={refreshing}
                onClick={() => void refresh()}
              >
                {refreshing ? "刷新中" : "刷新"}
              </Button>
            )}
          </p>
        )}
      {!detail && error && (
        <p className="delivery-error" role="alert">
          {error}
        </p>
      )}
      {!detail && runtime.activity?.delegationsAvailable === false && (
        <p className="muted" role="status">
          子智能体状态暂不可用，请刷新后核对。
        </p>
      )}
      {detail ? (
        <>
          {scope.threadId && (
            <section
              className="execution-origin"
              data-status={threadStatus?.kind ?? "unknown"}
            >
              <p className="execution-origin-title" title={thread?.title}>
                {thread?.title ?? "执行分支"}
              </p>
              {thread?.summary?.trim() && threadSummary && (
                <p
                  ref={summaryRef}
                  className="execution-activity-summary"
                  title={threadSummary}
                  data-motion-active={
                    (threadStatus?.kind === "running" && summaryVisible) ||
                    undefined
                  }
                >
                  {threadSummary}
                </p>
              )}
              <p
                className="execution-model"
                title={executionModelDescription(thread?.executionModel)}
              >
                {executionModelLabel(thread?.executionModel)}
              </p>
              {thread?.executionTarget && (
                <p
                  className="execution-target"
                  title={executionTargetDescription(thread.executionTarget)}
                >
                  <ExecutionTargetIcon target={thread.executionTarget} />
                  <span>{executionTargetLabel(thread.executionTarget)}</span>
                </p>
              )}
              {error && (
                <p className="delivery-error" role="alert">
                  {error}
                </p>
              )}
            </section>
          )}
          {input && !scope.threadId && (
            <section className="execution-origin">
              {input.body.length > 48 ? (
                <details className="execution-input-text">
                  <summary>
                    <span>{input.body}</span>
                  </summary>
                  <p>{input.body}</p>
                </details>
              ) : (
                <p>{input.body}</p>
              )}
              <div>
                <small>
                  {projectDisplayLabel(
                    state.projects.find((p) => p.id === input.projectId),
                  )}
                </small>
                {delivery &&
                  (delivery.cancellable || delivery.cancelRequested) && (
                    <StopResponse
                      delivery={delivery}
                      stopping={stopping}
                      error={error}
                      onStop={stop}
                    />
                  )}
              </div>
            </section>
          )}
          {leading}
          {input && (
            <div className="execution-outputs" aria-label="工作成果">
              {client
                .boot!.outputs.filter((o) => o.inputId === input.id)
                .map((o) => (
                  <Button
                    unstyled
                    key={o.commandId}
                    onClick={() => onOpen(o.artifactId, o.revision)}
                  >
                    {state.artifacts.find((a) => a.id === o.artifactId)
                      ?.title ??
                      client.contentCatalog.find(
                        (entry) => entry.id === o.artifactId,
                      )?.title ??
                      "打开成果"}{" "}
                    · v{o.revision}
                  </Button>
                ))}
              {client
                .boot!.scriptOutputs.filter((o) => o.inputId === input.id)
                .map((o) => (
                  <Button
                    unstyled
                    key={o.commandId}
                    disabled={!onOpenScript}
                    onClick={() => onOpenScript?.(o)}
                  >
                    {o.title}
                    {o.itemId ? ` · v${o.revision}` : ""}
                  </Button>
                ))}
            </div>
          )}
          {!scope.threadId && branches.length > 0 && (
            <section aria-label="执行分支">
              {branches.map((branch) => row(branch))}
            </section>
          )}
          {childrenInDetail.length > 0 && (
            <section
              aria-label={
                childrenInDetail.every((t) => t.delegation)
                  ? "子智能体"
                  : "子任务"
              }
            >
              {childrenInDetail.map((child) => row(child))}
            </section>
          )}
          <ExecutionProgress
            messages={messages}
            running={
              threadStatus?.kind === "running" ||
              liveTools.length > 0 ||
              delivery?.state === "running"
            }
          />
          {messages
            .filter((m) => m.kind === "error")
            .map((m) => (
              <p className="delivery-error" key={m.id}>
                {m.text}
              </p>
            ))}
          {liveTools.length > 0 && (
            <section className="execution-live-calls" aria-label="实时调用过程">
              {liveTools.map((m) => (
                <div
                  key={m.id}
                  data-message-id={m.id}
                  data-stream-active={
                    (stream.connected &&
                      m.streaming &&
                      m.tool?.status === "generating") ||
                    undefined
                  }
                >
                  <ExecutionLiveToolCall message={m} state={state} />
                </div>
              ))}
            </section>
          )}
          {livePhaseLabel && (() => {
            const isWaitingNext = livePhaseLabel === "等待下一步响应…";
            return (
              <section
                className="execution-live-phase"
                data-phase={isWaitingNext ? "waiting" : "active"}
                role="status"
                aria-label={livePhaseLabel}
                title={livePhaseLabel}
              >
                {isWaitingNext ? (
                  <>
                    <span className="execution-waiting-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="visually-hidden">{livePhaseLabel}</span>
                  </>
                ) : (
                  <>
                    <RunningActivityIcon />
                    <span className="execution-live-phase-label">
                      {livePhaseLabel}
                    </span>
                    {latestModelActivity?.createdAt && (
                      <time dateTime={latestModelActivity.createdAt}>
                        {new Date(latestModelActivity.createdAt).toLocaleTimeString(
                          "zh-CN",
                          {
                            hour: "2-digit",
                            minute: "2-digit",
                            second: "2-digit",
                          },
                        )}
                      </time>
                    )}
                  </>
                )}
              </section>
            );
          })()}
          <ExecutionDialog
            key={scope.threadId ?? scope.inputId}
            embedded
            hideEmpty={liveTools.length > 0 || Boolean(livePhaseLabel)}
            client={client}
            scope={scope}
            onClose={onClose}
            onOpen={onOpen}
          />
        </>
      ) : (
        <>
          {leading}
          {active.length > 0 && (
            <section
              className="execution-activity-section"
              aria-label="进行中的活动"
            >
              <h3>进行中</h3>
              {active.map((threadItem) => row(threadItem))}
            </section>
          )}
          {!active.length && (!embedded || recent.length === 0) && (
            <p className="execution-quiet">
              {activityComplete
                ? "当前没有正在处理的工作"
                : "尚不能确认是否有工作进行中"}
            </p>
          )}
          {recent.length > 0 && (
            <section aria-label="近期活动">
              {recent.map((group, index) => (
                <section className="execution-activity-section" key={group.key}>
                  <div className="execution-activity-section-header">
                    <h3>{group.label}</h3>
                    {index === 0 && (
                      <Tooltip
                        label={
                          isCompactRecent
                            ? "展开模型与执行节点"
                            : "精简显示（仅保留标题与时间）"
                        }
                      >
                        <Button
                          unstyled
                          type="button"
                          className="execution-activity-density-toggle"
                          aria-pressed={isCompactRecent}
                          aria-label={
                            isCompactRecent ? "展开详细信息" : "精简显示"
                          }
                          onClick={toggleCompactRecent}
                        >
                          {isCompactRecent ? (
                            <ChevronsUpDown size={14} aria-hidden="true" />
                          ) : (
                            <ChevronsDownUp size={14} aria-hidden="true" />
                          )}
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                  {group.threads.map((threadItem) =>
                    row(threadItem, { compact: isCompactRecent }),
                  )}
                </section>
              ))}
            </section>
          )}
          {!readOnly && (
            <details
              className="execution-other"
              onToggle={(e) => setShowOther(e.currentTarget.open)}
            >
              <summary>工具执行记录</summary>
              {showOther && (
                <ExecutionDialog
                  embedded
                  client={client}
                  scope={{ ...scope, inputId: undefined, threadId: undefined }}
                  onClose={onClose}
                  onOpen={onOpen}
                />
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
  if (embedded) return content;
  return (
    <InspectorPanel
      className="execution-sidebar"
      label="执行面板"
      title={scope.threadId ? "执行分支" : scope.inputId ? "执行详情" : "活动"}
      context={
        detail
          ? scope.projectId
            ? projectDisplayLabel(
                state.projects.find((p) => p.id === scope.projectId),
              )
            : undefined
          : undefined
      }
      resizeLabel="调整活动面板宽度"
      layout={layout}
      onResize={onResize}
      onClose={onClose}
      focusOnMount={false}
      viewOptions={viewOptions}
      actions={
        detail ? (
          <>
            {detailStatus}
            {detailActions}
          </>
        ) : undefined
      }
      leading={
        detail && (
          <Button
            unstyled
            className="icon-button"
            aria-label="返回活动概览"
            onClick={() =>
              readOnly
                ? onClose()
                : onSelect({
                    projectId: scope.projectId,
                    conversationId: scope.conversationId,
                    artifactId: null,
                  })
            }
          >
            <ArrowLeft />
          </Button>
        )
      }
    >
      {content}
    </InspectorPanel>
  );
}
