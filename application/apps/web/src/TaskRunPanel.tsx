import type { ReactNode } from "react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { ExecutionDialog } from "./ExecutionDialog.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { useTaskRunPanel } from "./features/tasks/useTaskRunPanel.js";
import { Button } from "./components/ui/index.js";
import { TaskMarkdown } from "./TaskMarkdown.js";
import { t, useLocale } from "./i18n/index.js";
import {
  translateTaskPresentationLabel,
  translateTaskPresentationReason,
} from "./task-list.js";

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
  useLocale();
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
  const statusLabel = translateTaskPresentationLabel(status.label);
  const statusReason = translateTaskPresentationReason(status.reason);
  return (
    <section
      className={`task-run-panel${compact ? " task-run-compact" : ""}`}
      aria-label={t("tasks.run.sectionAria")}
    >
      {!human && !compact && (
        <p className="task-run-status" role="status">
          {statusLabel}
          {run && <small>{t("tasks.run.roundLabel", { run: run.run })}</small>}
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
                  {run.stopRequested ? statusLabel : t("tasks.run.stop")}
                </Button>
              )}
              {active && !run && (
                <Button
                  variant="secondary"
                  size={compact ? "xs" : "sm"}
                  disabled={busy || !connected}
                  onClick={withdrawArrangement}
                >
                  {t("tasks.run.withdraw")}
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
                  label={t("tasks.run.moreActionsAria", {
                    title: artifact.title,
                  })}
                  menuLabel={t("tasks.run.moreActionsMenu")}
                  options={secondary}
                />
              )}
            </span>
          ) : (
            !human &&
            secondary.length > 0 && (
              <ComposerOptions
                below
                label={t("tasks.run.moreActionsAria", {
                  title: artifact.title,
                })}
                menuLabel={t("tasks.run.moreActionsMenu")}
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
              {t("tasks.run.responsesLoading")}
            </p>
          )}
          {responses.length > 0 && <h2>{t("tasks.run.responsesHeading")}</h2>}
          {responses.map((r) => (
            <blockquote key={r.id}>
              <div className="task-detail-event-body task-detail-desc-markdown">
                <TaskMarkdown source={r.body} />
              </div>
              <small>
                {state.actants.find((a) => a.id === r.author.actantId)?.name} ·{" "}
                {t("tasks.run.responseVersion", { version: r.taskRevision })}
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
              {t("tasks.run.submitResultComplete")}
            </Button>
          )}
        </>
      ) : (
        <>
          {!compact && statusReason && (
            <p className="task-status-reason">{statusReason}</p>
          )}
          {!compact && dependencies.length > 1 && (
            <div className="task-dependency-actions">
              <span>{t("tasks.run.waitingBlockers")}</span>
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
              <summary>{t("tasks.run.executionArrangement")}</summary>
              <p>
                {t("tasks.run.executionNote", {
                  version: run.artifactRevision,
                })}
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
                    {run.paused
                      ? t("tasks.run.resumeFutureTriggers")
                      : t("tasks.run.pauseFutureTriggers")}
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
