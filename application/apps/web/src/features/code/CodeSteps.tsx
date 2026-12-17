import { useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  Terminal,
  FilePenLine,
  BookOpen,
  Wrench,
  CircleAlert,
  Check,
  LoaderCircle,
} from "lucide-react";
import type {
  ExecutionSnapshot,
  ExecutionReadScope,
} from "../../../../../packages/core/src/execution.js";
import type { WorkspaceClient } from "../../client.js";
import { Button } from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import {
  executionJobsInReadingOrder,
  executionSnapshotJobPresentation,
  liveToolPresentation,
} from "../../execution-presentation.js";
import { useExecutionInspection } from "../execution/useExecutionInspection.js";
import { quoteSource } from "../../text-quote-dom.js";
import { CodePayload, EditPreview } from "./CodePayload.js";
import { commandExit, requestedEdits } from "./code-timeline.js";
import { operation, operationCounts } from "./code-work.js";
import { mergeCodeSteps, type StepData } from "./code-step-data.js";

type Job = ExecutionSnapshot["jobs"][number];

const READ_GROUP_THRESHOLD = 3;

function stepKey(s: StepData): string {
  return JSON.stringify([s.threadId, s.job?.id ?? s.id]);
}

function groupConsecutiveReadSteps(
  steps: readonly StepData[],
): Array<{ kind: "single"; step: StepData } | { kind: "read-group"; steps: StepData[] }> {
  const groups: Array<
    { kind: "single"; step: StepData } | { kind: "read-group"; steps: StepData[] }
  > = [];
  let readBuffer: StepData[] = [];

  const flushReads = () => {
    if (readBuffer.length >= READ_GROUP_THRESHOLD) {
      groups.push({ kind: "read-group", steps: readBuffer });
    } else {
      for (const s of readBuffer) groups.push({ kind: "single", step: s });
    }
    readBuffer = [];
  };

  for (const s of steps) {
    if (operation(s.tool.name) === "查阅") {
      readBuffer.push(s);
    } else {
      flushReads();
      groups.push({ kind: "single", step: s });
    }
  }
  flushReads();
  return groups;
}

export function Step({
  step,
  client,
  projectId,
  onInspect,
  children,
}: {
  step: StepData;
  client: WorkspaceClient;
  projectId?: string;
  onInspect: () => void;
  children?: ReactNode;
}) {
  const { tool, job } = step;
  const [expanded, setExpanded] = useState(false);
  const state = client.boot!.workspace;
  const live = liveToolPresentation(tool, state);
  const saved = job && executionSnapshotJobPresentation(job, state);
  const kind = operation(tool.name),
    file = kind === "写入";
  const exit = job?.exit_code ?? commandExit(tool);
  const failed =
    ["error", "failed", "lost"].includes(tool.status) ||
    (exit !== undefined && exit !== 0);
  const running = ["generating", "running", "pending"].includes(tool.status);
  const done = ["success", "succeeded", "completed"].includes(tool.status);
  const Icon = file
    ? FilePenLine
    : kind === "查阅"
      ? BookOpen
      : kind === "命令"
        ? Terminal
        : Wrench;
  const edits = expanded && file ? requestedEdits(tool) : [];
  const title =
    job?.annotation?.intent || tool.intent || saved?.title || live.title;
  const detail = tool.name.startsWith("exec")
    ? ""
    : saved?.detail || live.detail;
  return (
    <details
      className="code-step"
      data-failed={failed}
      data-running={running}
      data-op={kind}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary onClick={onInspect}>
        <Icon size={15} />
        <span className="code-action">
          <strong>{title}</strong>
          {detail && detail !== title && <code title={detail}>{detail}</code>}
          {saved?.result && <small>{saved.result}</small>}
        </span>
        {file && <span className="code-review">审阅</span>}
        <span className="code-status">
          {failed ? (
            <CircleAlert size={13} />
          ) : running ? (
            <LoaderCircle className="code-spinner" size={13} />
          ) : done ? (
            <Check size={13} />
          ) : null}
          {exit === undefined
            ? job?.status === tool.status
              ? saved?.statusLabel
              : live.statusLabel
            : `退出码 ${exit}`}
        </span>
        <ChevronRight className="code-caret" size={14} />
      </summary>
      {expanded && (
        <div
          className="code-payload"
          {...(projectId
            ? quoteSource({
                kind: "surface",
                projectId,
                title: detail && detail !== title ? `${title} · ${detail}` : title,
              })
            : {})}
        >
          <div className="code-meta">
            {tool.name} ·{" "}
            {new Date(step.at).toLocaleTimeString("zh-CN", { hour12: false })}
          </div>
          {file && (
            <div>
              <strong>写入请求</strong> · 不代表当前文件状态
              {edits.map((edit, index) => (
                <div key={index}>
                  {edit.all && <div>替换全部匹配项</div>}
                  <EditPreview edit={edit} args={tool.arguments} />
                </div>
              ))}
            </div>
          )}
          <CodePayload
            tool={tool}
            hasPreview={!!edits.length}
            projectId={projectId}
            exitCode={exit}
          />
          {job?.error && <p role="alert">{job.error}</p>}
          {children}
          {tool.truncated && <p>预览已截断，可从本轮执行记录查看详情。</p>}
        </div>
      )}
    </details>
  );
}

export function StepList({
  steps,
  client,
  projectId,
  stop,
  extra,
  inspect,
  partial,
}: {
  steps: StepData[];
  client: WorkspaceClient;
  projectId?: string;
  stop: () => void;
  extra?: (job: Job) => ReactNode;
  inspect?: (job: Job) => void;
  partial?: boolean;
}) {
  const [filter, setFilter] = useState("全部");
  const counts = operationCounts(steps.map((s) => s.tool.name));
  const current = counts.some(([k]) => k === filter) ? filter : "全部";
  const visible = steps.filter(
    (s) => current === "全部" || operation(s.tool.name) === current,
  );
  if (!steps.length) return null;

  const grouped =
    current === "全部"
      ? groupConsecutiveReadSteps(visible)
      : visible.map((step) => ({ kind: "single" as const, step }));

  const renderStep = (s: StepData) => (
    <Step
      key={stepKey(s)}
      step={s}
      client={client}
      projectId={projectId}
      onInspect={() => {
        stop();
        if (s.job) inspect?.(s.job);
      }}
    >
      {s.job && extra?.(s.job)}
    </Step>
  );

  return (
    <section className="code-process" aria-label="执行步骤">
      <div className="code-categories" role="group" aria-label="筛选执行步骤">
        <Button
          variant={current === "全部" ? "secondary" : "ghost"}
          size="xs"
          type="button"
          className={cn("code-filter-btn", current === "全部" && "is-active")}
          aria-pressed={current === "全部"}
          onClick={() => setFilter("全部")}
        >
          全部{" "}
          <span>
            {steps.length}
            {partial ? " +" : ""}
          </span>
        </Button>
        {counts.map(([name, n]) => (
          <Button
            key={name}
            variant={current === name ? "secondary" : "ghost"}
            size="xs"
            type="button"
            className={cn("code-filter-btn", current === name && "is-active")}
            aria-pressed={current === name}
            onClick={() => {
              stop();
              setFilter(current === name ? "全部" : name);
            }}
          >
            {name} <span>{n}</span>
          </Button>
        ))}
      </div>
      {grouped.map((item, idx) =>
        item.kind === "single" ? (
          renderStep(item.step)
        ) : (
          <details key={`read-group-${idx}`} className="code-read-group">
            <summary onClick={stop}>
              <BookOpen size={14} aria-hidden="true" />
              <span>查阅了 {item.steps.length} 项文件/检索操作</span>
            </summary>
            <div className="code-read-group-items">
              {item.steps.map(renderStep)}
            </div>
          </details>
        ),
      )}
    </section>
  );
}

export function SavedSteps({
  live = [],
  client,
  scope,
  stop,
}: {
  client: WorkspaceClient;
  scope: ExecutionReadScope;
  live?: StepData[];
  stop: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const {
    snapshot,
    error,
    notice,
    busy,
    result,
    readRequest,
    readResult,
    refresh,
    loadMore,
  } = useExecutionInspection({ client, scope, dialog, embedded: true });
  const jobs = executionJobsInReadingOrder(snapshot?.jobs ?? []).reverse();
  const steps = mergeCodeSteps(
    jobs.filter((job) => !scope.threadId || job.thread_id === scope.threadId),
    live,
    result,
  );
  return (
    <>
      {!client.online ? (
        <p role="status">离线，无法更新执行步骤。</p>
      ) : error ? (
        <p role="alert">
          {error}{" "}
          <Button variant="ghost" size="xs" type="button" onClick={() => void refresh()}>
            重试
          </Button>
        </p>
      ) : !snapshot && !live.length ? (
        <p role="status">正在读取执行步骤…</p>
      ) : !steps.length ? (
        <p className="code-meta">这轮暂无可显示的工具步骤。</p>
      ) : null}
      {notice && <p role="status">{notice}</p>}
      {snapshot?.nextJobCursor && (
        <Button
          variant="ghost"
          size="xs"
          type="button"
          disabled={!!busy}
          onClick={() => {
            stop();
            void loadMore();
          }}
        >
          查看更早步骤
        </Button>
      )}
      <StepList
        client={client}
        projectId={scope.projectId}
        steps={steps}
        partial={!!snapshot?.nextJobCursor}
        stop={stop}
        inspect={(job) => {
          if (job.request_loaded === false) void readRequest(job.id);
        }}
        extra={(job) => (
          <>
            {job.request_loaded === false && (
              <Button variant="ghost" size="xs" type="button" onClick={() => void readRequest(job.id)}>
                读取调用参数
              </Button>
            )}
            {job.result_event_id &&
              (result?.id !== job.id ? (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  disabled={!!busy}
                  onClick={() => void readResult(job.id)}
                >
                  {busy === job.id ? "读取中…" : "查看输出"}
                </Button>
              ) : !result.available ? (
                <p>没有可读取的输出。</p>
              ) : null)}
          </>
        )}
      />
    </>
  );
}
