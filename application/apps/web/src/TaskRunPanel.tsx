import type { ReactNode } from "react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { ExecutionDialog } from "./ExecutionDialog.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { useTaskRunPanel } from "./features/tasks/useTaskRunPanel.js";
import { Button } from "./components/ui/index.js";
import { TaskMarkdown } from "./TaskMarkdown.js";

export function TaskRunPanel({
  artifact,
  state,
  client,
  onRespond,
  onOpen,
  compact = false,
  runtimeObserved = false,
  runtimeReadError,
  beforeMore,
  rowStatus,
}: {
  artifact: Artifact;
  state: Workspace;
  client: WorkspaceClient;
  onRespond: () => void;
  onOpen?: (id: string) => void;
  compact?: boolean;
  runtimeObserved?: boolean;
  runtimeReadError?: string;
  /** List-row arrangement shares the trailing slots with execution actions. */
  beforeMore?: ReactNode;
  rowStatus?: ReactNode;
}) {
  const panel = useTaskRunPanel({
    artifact,
    state,
    client,
    onOpen,
    compact,
    runtimeObserved,
    runtimeReadError,
  });
  if (!panel) return null;
  const {
    busy,
    error,
    readError,
    human,
    view,
    run,
    active,
    status,
    connected,
    responses,
    responsesLoading,
    canRespond,
    thread,
    threadId,
    dependencies,
    inspect,
    primary,
    secondary,
    stopCurrentRun,
    withdrawArrangement,
    toggleFutureTriggers,
    closeInspection,
    openInspectionContent,
  } = panel;
  return (
    <section
      className={`task-run-panel${compact ? " task-run-compact" : ""}`}
      aria-label="实际执行与回应"
    >
      {!human && !compact && (
        <p className="task-run-status" role="status">
          {status.label}
          {run && <small> · 第 {run.run} 轮执行</small>}
        </p>
      )}
      {(!human || beforeMore) && (
        <div className="task-run-actions">
          {human ? (
            rowStatus
          ) : (
            <>
              {primary && (
                <Button
                  variant={compact ? "secondary" : "primary"}
                  size={compact ? "xs" : "sm"}
                  className="task-primary-action"
                  disabled={primary.disabled}
                  title={primary.title}
                  onClick={primary.onSelect}
                >
                  {primary.label}
                </Button>
              )}
              {active && run && (
                <Button
                  variant="secondary"
                  size={compact ? "xs" : "sm"}
                  disabled={busy || !connected || run.stopRequested}
                  onClick={stopCurrentRun}
                >
                  {run.stopRequested ? status.label : "停止"}
                </Button>
              )}
              {active && !run && (
                <Button
                  variant="secondary"
                  size={compact ? "xs" : "sm"}
                  disabled={busy || !connected}
                  onClick={withdrawArrangement}
                >
                  撤回安排
                </Button>
              )}
            </>
          )}
          {beforeMore}
          {beforeMore ? (
            <span
              className="task-row-more-slot"
              aria-hidden={human || !secondary.length || undefined}
            >
              {!human && secondary.length > 0 && (
                <ComposerOptions
                  below
                  label={`更多操作：${artifact.title}`}
                  menuLabel="事项操作"
                  options={secondary}
                />
              )}
            </span>
          ) : (
            !human &&
            secondary.length > 0 && (
              <ComposerOptions
                below
                label={`更多操作：${artifact.title}`}
                menuLabel="事项操作"
                options={secondary}
              />
            )
          )}
        </div>
      )}
      {human ? (
        <>
          {responsesLoading && (
            <p className="muted" role="status">
              正在读取处理结果…
            </p>
          )}
          {responses.length > 0 && <h2>处理结果</h2>}
          {responses.map((r) => (
            <blockquote key={r.id}>
              <div className="task-detail-event-body task-detail-desc-markdown">
                <TaskMarkdown source={r.body} />
              </div>
              <small>
                {state.actants.find((a) => a.id === r.author.actantId)?.name} ·
                回应 v{r.taskRevision}
              </small>
            </blockquote>
          ))}
          {canRespond && !beforeMore && (
            <Button
              variant="primary"
              size="sm"
              className="task-result-action"
              onClick={onRespond}
            >
              提交结果并完成
            </Button>
          )}
        </>
      ) : (
        <>
          {!compact && status.reason && (
            <p className="task-status-reason">{status.reason}</p>
          )}
          {!compact && dependencies.length > 1 && (
            <div className="task-dependency-actions">
              <span>等待前置事项</span>
              {dependencies.map((a) => (
                <Button
                  variant="outline"
                  size="xs"
                  key={a.taskId}
                  onClick={() => onOpen?.(a.taskId)}
                >
                  {a.title}
                </Button>
              ))}
            </div>
          )}
          {!compact && run && (
            <details className="task-execution-note">
              <summary>执行安排</summary>
              <p>
                使用事项版本 v{run.artifactRevision}
                。停止不会撤回已经产生的结果。
              </p>
              {run.record &&
                !run.sourceStopped &&
                (["queued", "paused"].includes(run.record.status) ||
                  run.hasSourceWatch) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy || !connected}
                    onClick={toggleFutureTriggers}
                  >
                    {run.paused ? "恢复后续触发" : "暂停后续触发"}
                  </Button>
                )}
            </details>
          )}
        </>
      )}
      {(error || readError || (!compact && (view?.error || run?.error))) && (
        <p className="delivery-error" role="alert">
          {error || readError || view?.error || run?.error}
        </p>
      )}
      {inspect && threadId && (
        <ExecutionDialog
          client={client}
          scope={{
            projectId: thread?.projectId ?? artifact.projectId,
            artifactId: artifact.id,
            conversationId: thread?.conversationId ?? undefined,
            threadId,
            taskRun: true,
          }}
          onClose={closeInspection}
          onOpen={openInspectionContent}
        />
      )}
    </section>
  );
}
