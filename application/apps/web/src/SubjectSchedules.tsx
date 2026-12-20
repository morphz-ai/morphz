import { Suspense, lazy } from "react";
import { ScheduleSourceButton } from "./ObjectResults.js";
import { CalendarClock, RefreshCw } from "lucide-react";
import { applicationCall } from "./application-transport.js";
import { useSubjectSchedules } from "./features/subject/useSubjectSchedules.js";
import { RuntimeScheduleActions } from "./features/subject/RuntimeScheduleActions.js";
import { liveArrangement } from "./subject-sidebar-model.js";
import type { WorkspaceClient } from "./client.js";
import type { ExecutionScope } from "../../../packages/core/src/execution.js";
import {
  arrangementInterval,
  arrangementTime,
  runtimeArrangementLabel,
} from "./subject-schedules-model.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

const RoutineSidebar = lazy(() =>
  import("./features/routines/Routines.js").then((m) => ({
    default: m.RoutineSidebar,
  })),
);

export function SubjectSchedules({
  client,
  onOpen,
  onInspect,
}: {
  client: WorkspaceClient;
  onOpen(id: string): void;
  onInspect(scope: ExecutionScope): void;
}) {
  useLocale();
  const {
    rows,
    error,
    loading,
    more,
    activity,
    nativeError,
    nativeRows,
    refresh,
  } = useSubjectSchedules({ client, call: applicationCall });
  return (
    <section
      className="subject-section"
      aria-label={t("tasks.schedules.sectionAria")}
    >
      <Suspense fallback={null}>
        <RoutineSidebar client={client} />
      </Suspense>
      <div className="subject-section-heading">
        <h3>{t("tasks.schedules.otherHeading")}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          className="icon-button"
          aria-label={t("tasks.schedules.refreshAria")}
          title={t("tasks.schedules.refreshAria")}
          disabled={loading || !client.online}
          onClick={refresh}
        >
          <RefreshCw className={loading ? "spin" : undefined} />
        </Button>
      </div>
      {(nativeError || error) && (
        <p role="alert" className="muted">
          {[nativeError ? t("tasks.schedules.partialReadError") : "", error]
            .filter(Boolean)
            .join(" ")}{" "}
          <Button
            variant="link"
            disabled={loading || !client.online}
            onClick={refresh}
          >
            {t("tasks.common.retry")}
          </Button>
        </p>
      )}
      {nativeRows.map((row) => {
        const exactThread = activity?.threads.find(
          (thread) =>
            thread.id === row.threadId &&
            thread.inputId === row.inputId &&
            thread.projectId === row.projectId &&
            thread.conversationId === row.conversationId,
        );
        const content = (
          <>
            <span className="subject-record-icon">
              <CalendarClock />
            </span>
            <span>
              <strong>{row.intent}</strong>
              <small>{runtimeArrangementLabel(row)}</small>
            </span>
          </>
        );
        return (
          <div className="subject-schedule-row" key={row.scheduleId}>
            {exactThread ? (
              <Button
                variant="ghost"
                className="subject-record h-auto w-full justify-start text-left whitespace-normal"
                data-schedule-id={row.scheduleId}
                onClick={() =>
                  onInspect({
                    projectId: row.projectId,
                    conversationId: row.conversationId,
                    artifactId: null,
                    inputId: row.inputId,
                    threadId: row.threadId,
                  })
                }
              >
                {content}
              </Button>
            ) : (
              <div className="subject-record" data-schedule-id={row.scheduleId}>
                {content}
              </div>
            )}
            <ScheduleSourceButton row={row}/>
            <RuntimeScheduleActions
              key={`${client.boot!.csrfToken}:${row.scheduleId}`}
              row={row}
              client={client}
              disabled={nativeError}
            />
          </div>
        );
      })}
      {activity?.schedulesTruncated && !nativeError && (
        <p className="muted">{t("tasks.schedules.truncatedWarning")}</p>
      )}
      {error ? null : loading ? (
        <p className="muted">{t("tasks.common.loading")}</p>
      ) : rows.length ? (
        rows.map(({ task, runtime }) => {
          const run = liveArrangement(runtime, task.headVersion.runRequested)!;
          return (
            <Button
              variant="ghost"
              className="subject-record h-auto w-full justify-start text-left whitespace-normal"
              key={task.id}
              onClick={() => onOpen(task.id)}
            >
              <span className="subject-record-icon">
                <CalendarClock />
              </span>
              <span>
                <strong>{task.title}</strong>
                <small>
                  {run.stopRequested
                    ? t("tasks.schedules.stopPending")
                    : run.controlPending
                      ? t("tasks.schedules.controlPending")
                      : run.paused || run.record!.status === "paused"
                        ? t("tasks.schedules.paused")
                        : run.hasSourceWatch
                          ? t("tasks.schedules.watching")
                          : run.record!.interval_seconds
                            ? arrangementInterval(run.record!.interval_seconds)
                            : t("tasks.schedules.queued")}
                  {run.record?.not_before
                    ? ` · ${arrangementTime(run.record.not_before)}`
                    : ""}
                </small>
              </span>
            </Button>
          );
        })
      ) : !nativeRows.length &&
        !nativeError &&
        !activity?.schedulesTruncated ? (
        <p className="muted">{t("tasks.schedules.empty")}</p>
      ) : null}
      {more && (
        <p className="muted">{t("tasks.schedules.moreWarning")}</p>
      )}
    </section>
  );
}
