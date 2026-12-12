import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Eye,
  MessageSquare,
  RefreshCw,
  Terminal,
} from "lucide-react";
import type {
  TaskRunTrace,
  TaskRunTraceStep,
} from "../../../packages/core/src/task-run-trace.js";
import type { WorkspaceClient } from "./client.js";
import { ExecutionDialog } from "./ExecutionDialog.js";
import { RunningActivityIcon } from "./RunningActivityIcon.js";
import type { TaskArtifact } from "./task-list.js";
import { useObservedRead } from "./useObservedRead.js";
import { Badge, Button, Select } from "./components/ui/index.js";

function formatTraceTime(iso: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(11, 19);
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const sec = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${min}:${sec}`;
}

function runStatusBadge(run: {
  threadStatus: "open" | "completed" | "failed" | "cancelled" | null;
  scheduleStatus: string;
}): {
  label: string;
  variant: "default" | "accent" | "success" | "warning" | "destructive";
} {
  if (run.threadStatus === "open") return { label: "执行中", variant: "accent" };
  if (run.threadStatus === "completed")
    return { label: "已结束", variant: "success" };
  if (run.threadStatus === "failed")
    return { label: "失败", variant: "destructive" };
  if (run.threadStatus === "cancelled")
    return { label: "已停止", variant: "default" };
  if (run.scheduleStatus === "paused")
    return { label: "已暂停", variant: "warning" };
  if (run.scheduleStatus === "queued")
    return { label: "排队中", variant: "default" };
  return { label: "已记录", variant: "default" };
}

function runTabShortStatus(run: {
  threadStatus: "open" | "completed" | "failed" | "cancelled" | null;
  scheduleStatus: string;
}): { text: string; tone: "live" | "error" | "muted" } | null {
  if (run.threadStatus === "open") return { text: "执行中", tone: "live" };
  if (run.threadStatus === "failed") return { text: "失败", tone: "error" };
  if (run.threadStatus === "cancelled") return { text: "已停止", tone: "muted" };
  if (run.threadStatus === null && run.scheduleStatus === "paused")
    return { text: "已暂停", tone: "muted" };
  if (run.threadStatus === null && run.scheduleStatus === "queued")
    return { text: "排队中", tone: "muted" };
  return null;
}

export function TaskRunTraceView({
  task,
  threadId,
  client,
  runBusy,
  onOpenArtifact,
  onBack,
}: {
  task: TaskArtifact;
  threadId?: string;
  client: WorkspaceClient;
  runBusy: boolean;
  onOpenArtifact: (id: string) => void;
  onBack: () => void;
}) {
  const [selectedRunNumber, setSelectedRunNumber] = useState<
    number | undefined
  >(undefined);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderState, setOlderState] = useState<{
    scope: string;
    steps: TaskRunTraceStep[];
    nextBeforeSequence: number | null;
  } | null>(null);
  const [traceState, setTraceState] = useState<{
    scope: string;
    data: TaskRunTrace;
  } | null>(null);
  const [traceError, setTraceError] = useState("");

  const [syncedTaskId, setSyncedTaskId] = useState(task.id);
  if (syncedTaskId !== task.id) {
    setSyncedTaskId(task.id);
    setSelectedRunNumber(undefined);
    setOlderState(null);
    setTraceError("");
  }

  const api = useRef(client);
  api.current = client;

  const traceScope = JSON.stringify({
    csrf: client.boot?.csrfToken,
    taskId: task.id,
    runNumber: selectedRunNumber ?? "latest",
  });
  const revision =
    (client.domainChangeRevisions?.runtime ?? 0) +
    (client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision) +
    refreshSeq;

  useObservedRead({
    invalidation: "coalesce",
    scope: traceScope,
    enabled:
      client.online && (task.content.runRequested > 0 || Boolean(threadId)),
    revision,
    read: () =>
      api.current.taskRunTrace(task.id, { runNumber: selectedRunNumber }),
    publish: (data) => {
      setTraceState({ scope: traceScope, data });
      setTraceError("");
    },
    failed: (cause) =>
      setTraceError(
        cause instanceof Error ? cause.message : "无法读取执行过程。",
      ),
  });

  const trace = traceState?.scope === traceScope ? traceState.data : null;
  const traceLoading =
    client.online &&
    (task.content.runRequested > 0 || Boolean(threadId)) &&
    !trace &&
    !traceError;

  const currentRun = trace?.runs.find((r) => r.runNumber === trace.runNumber);
  const activeOlder =
    olderState?.scope === traceScope ? olderState : null;
  const mergedSteps = activeOlder
    ? [...activeOlder.steps, ...(trace?.steps ?? [])]
    : (trace?.steps ?? []);
  const dedupedSteps: TaskRunTraceStep[] = [];
  const seenIds = new Set<string>();
  for (const step of mergedSteps) {
    if (seenIds.has(step.id)) continue;
    seenIds.add(step.id);
    dedupedSteps.push(step);
  }
  const nextCursor = activeOlder
    ? activeOlder.nextBeforeSequence
    : (trace?.nextBeforeSequence ?? null);

  const activeThreadId = trace?.threadId || threadId || "";
  const statusInfo = currentRun ? runStatusBadge(currentRun) : null;
  const isViewingLatest =
    !selectedRunNumber ||
    !trace?.runs.length ||
    selectedRunNumber === trace.runs[0]?.runNumber;
  const hasAuthoritativeTerminalStatus =
    currentRun?.threadStatus === "completed" ||
    currentRun?.threadStatus === "failed" ||
    currentRun?.threadStatus === "cancelled";
  const isCurrentRunLive = hasAuthoritativeTerminalStatus
    ? false
    : currentRun?.threadStatus === "open" || (isViewingLatest && runBusy);

  const runsRailRef = useRef<HTMLDivElement>(null);
  const [runsOverflow, setRunsOverflow] = useState<{
    canLeft: boolean;
    canRight: boolean;
  }>({ canLeft: false, canRight: false });
  const updateRunsOverflow = useCallback(() => {
    const el = runsRailRef.current;
    if (!el) {
      setRunsOverflow((prev) =>
        !prev.canLeft && !prev.canRight ? prev : { canLeft: false, canRight: false },
      );
      return;
    }
    const canLeft = el.scrollLeft > 4;
    const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setRunsOverflow((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight
        ? prev
        : { canLeft, canRight },
    );
  }, []);

  useEffect(() => {
    const el = runsRailRef.current;
    if (!el) return;
    updateRunsOverflow();
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => updateRunsOverflow())
        : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [trace?.runs.length, updateRunsOverflow]);

  useEffect(() => {
    const el = runsRailRef.current;
    if (!el || !trace?.runNumber) return;
    const activeTab = el.querySelector<HTMLElement>('[aria-selected="true"]');
    activeTab?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    updateRunsOverflow();
  }, [trace?.runNumber, updateRunsOverflow]);

  const scrollRunsBy = (delta: number) => {
    const el = runsRailRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: "smooth" });
  };

  const selectRun = (runNumber: number) => {
    if (runNumber === trace?.runNumber) return;
    setSelectedRunNumber(runNumber);
    setOlderState(null);
  };

  async function loadOlderSteps() {
    if (!nextCursor || loadingOlder || !client.online) return;
    setLoadingOlder(true);
    try {
      const older = await client.taskRunTrace(task.id, {
        runNumber: selectedRunNumber,
        beforeSequence: nextCursor,
      });
      setOlderState((prev) => {
        const prevSteps = prev?.scope === traceScope ? prev.steps : [];
        return {
          scope: traceScope,
          steps: [...older.steps, ...prevSteps],
          nextBeforeSequence: older.nextBeforeSequence,
        };
      });
    } catch (cause) {
      setTraceError(
        cause instanceof Error ? cause.message : "无法载入更早的执行过程。",
      );
    } finally {
      setLoadingOlder(false);
    }
  }

  return (
    <section className="task-trace-view" aria-label="事项执行过程">
      <div className="task-trace-head">
        <div className="task-trace-head-main">
          <strong>
            {trace && trace.runNumber > 0
              ? `第 ${trace.runNumber} 轮执行`
              : "执行过程"}
          </strong>
          {trace?.title && (
            <span className="task-trace-title">{trace.title}</span>
          )}
          {(statusInfo || isCurrentRunLive) && (
            <Badge
              className={isCurrentRunLive ? "task-status-badge-live" : undefined}
              variant={
                isCurrentRunLive ? "accent" : (statusInfo?.variant ?? "default")
              }
            >
              {isCurrentRunLive && <RunningActivityIcon />}
              <span
                className={
                  isCurrentRunLive ? "task-live-shimmer-text" : undefined
                }
              >
                {isCurrentRunLive ? "执行中" : statusInfo?.label}
              </span>
            </Badge>
          )}
          {currentRun?.modelAlias && (
            <span className="task-trace-model">{currentRun.modelAlias}</span>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="刷新执行过程"
          title="刷新执行过程"
          disabled={!client.online || traceLoading}
          onClick={() => setRefreshSeq((n) => n + 1)}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
      </div>

      {trace && trace.runs.length > 1 && (
        <div className="task-trace-runs-bar">
          {runsOverflow.canLeft && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="向左滚动执行轮次"
              title="查看更新轮次"
              onClick={() => scrollRunsBy(-180)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
          )}
          <div
            ref={runsRailRef}
            className="task-trace-runs"
            role="tablist"
            aria-label="执行轮次切换"
            data-fade-left={runsOverflow.canLeft ? "true" : undefined}
            data-fade-right={runsOverflow.canRight ? "true" : undefined}
            onScroll={updateRunsOverflow}
          >
            {trace.runs.map((run) => {
              const active = run.runNumber === trace.runNumber;
              const info = runStatusBadge(run);
              const shortStatus = runTabShortStatus(run);
              const tooltipParts = [`第 ${run.runNumber} 轮执行`, info.label];
              if (run.intentPreview) tooltipParts.push(run.intentPreview);
              return (
                <Button
                  key={run.runNumber}
                  className="task-trace-run-tab"
                  variant={active ? "secondary" : "ghost"}
                  size="xs"
                  role="tab"
                  aria-selected={active}
                  title={tooltipParts.join(" · ")}
                  onClick={() => selectRun(run.runNumber)}
                >
                  <span>第 {run.runNumber} 轮</span>
                  {run.threadStatus === "open" && <RunningActivityIcon />}
                  {shortStatus && (
                    <span
                      className={
                        shortStatus.tone === "live"
                          ? "task-trace-run-status is-live"
                          : shortStatus.tone === "error"
                            ? "task-trace-run-status is-error"
                            : "task-trace-run-status"
                      }
                    >
                      {shortStatus.text}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
          {runsOverflow.canRight && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="向右滚动执行轮次"
              title="查看更早轮次"
              onClick={() => scrollRunsBy(180)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          )}
          {trace.runs.length > 5 && (
            <Select
              className="task-trace-run-select"
              aria-label="快速跳转执行轮次"
              value={String(trace.runNumber)}
              onChange={(event) => {
                const next = Number(event.target.value);
                if (Number.isInteger(next) && next > 0) selectRun(next);
              }}
            >
              {trace.runs.map((run) => {
                const info = runStatusBadge(run);
                return (
                  <option key={run.runNumber} value={String(run.runNumber)}>
                    第 {run.runNumber} 轮 · {info.label}
                  </option>
                );
              })}
            </Select>
          )}
        </div>
      )}

      {traceLoading && (
        <p className="task-detail-muted" role="status">
          正在读取执行过程…
        </p>
      )}
      {traceError && !activeThreadId && (
        <p className="task-detail-error" role="alert">
          {traceError}
        </p>
      )}

      {nextCursor !== null && (
        <div className="task-trace-older-row">
          <Button
            variant="ghost"
            size="xs"
            disabled={loadingOlder || !client.online}
            onClick={() => void loadOlderSteps()}
          >
            {loadingOlder ? "正在载入…" : "加载更早过程"}
          </Button>
        </div>
      )}

      {(dedupedSteps.length > 0 || isCurrentRunLive) && (
        <ol className="task-trace-timeline">
          {dedupedSteps.map((step) => {
            if (step.kind === "trigger") {
              return (
                <li key={step.id} className="task-trace-trigger-item">
                  <details className="task-trace-trigger">
                    <summary className="task-trace-trigger-summary">
                      <Badge variant="default">{step.label}</Badge>
                      <span className="task-trace-trigger-text">
                        {step.summary}
                      </span>
                      {step.createdAt && (
                        <time className="task-trace-time tabular-nums">
                          {formatTraceTime(step.createdAt)}
                        </time>
                      )}
                    </summary>
                    <pre className="task-trace-trigger-detail">
                      {step.detail}
                    </pre>
                  </details>
                </li>
              );
            }

            if (step.kind === "reasoning") {
              return (
                <li
                  key={step.id}
                  className="task-trace-step"
                  data-step-kind="reasoning"
                >
                  <span className="task-trace-dot" aria-hidden="true">
                    <Brain />
                  </span>
                  <div className="task-trace-step-body">
                    <details
                      className="task-trace-reasoning"
                      open={step.text.length <= 180}
                    >
                      <summary className="task-trace-step-meta">
                        <ChevronRight
                          className="task-trace-chevron"
                          aria-hidden="true"
                        />
                        <span>推理摘要</span>
                        <time className="task-trace-time tabular-nums">
                          {formatTraceTime(step.createdAt)}
                        </time>
                      </summary>
                      <p className="task-trace-text task-trace-reasoning-text">
                        {step.text}
                      </p>
                    </details>
                  </div>
                </li>
              );
            }

            const icon =
              step.kind === "observation" ? (
                <Eye />
              ) : step.kind === "action" ? (
                <Terminal />
              ) : step.kind === "result" ? (
                <CheckCircle2 />
              ) : step.kind === "error" ? (
                <AlertCircle />
              ) : step.kind === "message" ? (
                <MessageSquare />
              ) : (
                <CircleDot />
              );

            return (
              <li
                key={step.id}
                className="task-trace-step"
                data-step-kind={step.kind}
              >
                <span className="task-trace-dot" aria-hidden="true">
                  {icon}
                </span>
                <div className="task-trace-step-body">
                  <div className="task-trace-step-head">
                    {step.kind === "observation" && (
                      <span className="task-trace-tag">观察</span>
                    )}
                    {step.kind === "result" && (
                      <span className="task-trace-tag">
                        {step.title ?? "结果"}
                      </span>
                    )}
                    {step.kind === "action" && step.meta && (
                      <span className="task-trace-tool-pill">{step.meta}</span>
                    )}
                    <p
                      className={
                        step.kind === "result"
                          ? "task-trace-result-text"
                          : step.kind === "error"
                            ? "task-trace-error-text"
                            : step.kind === "silent_end"
                              ? "task-trace-silent-text"
                              : "task-trace-text"
                      }
                    >
                      {step.text}
                    </p>
                    <time className="task-trace-time tabular-nums">
                      {formatTraceTime(step.createdAt)}
                    </time>
                  </div>
                </div>
              </li>
            );
          })}
          {isCurrentRunLive && (
            <li
              className="task-trace-step task-trace-live-step"
              data-step-kind="live"
              role="status"
            >
              <span className="task-trace-dot is-live" aria-hidden="true">
                <RunningActivityIcon />
              </span>
              <div className="task-trace-step-body">
                <p className="task-trace-text task-live-shimmer-text">
                  {dedupedSteps.length > 0
                    ? "智能体正在推进当前步骤…"
                    : "正在接入执行线程并分析要求…"}
                </p>
              </div>
            </li>
          )}
        </ol>
      )}

      {trace &&
        !traceLoading &&
        dedupedSteps.length === 0 &&
        !isCurrentRunLive &&
        !activeThreadId && (
          <p className="task-detail-muted">本次执行暂无可读的过程记录。</p>
        )}

      {activeThreadId && (
        <div className="task-trace-tools">
          <ExecutionDialog
            embedded
            collapseJobsByDefault={dedupedSteps.length > 0}
            hideEmpty={dedupedSteps.length > 0 || isCurrentRunLive}
            client={client}
            scope={{
              projectId: task.projectId,
              artifactId: task.id,
              threadId: activeThreadId,
              taskRun: true,
            }}
            onClose={onBack}
            onOpen={onOpenArtifact}
          />
        </div>
      )}
    </section>
  );
}
