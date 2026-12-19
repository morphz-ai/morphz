import { useRef, useState } from "react";
import { Folder, UserRound, CalendarDays } from "lucide-react";
import type { Operation, Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import type { TaskArtifact } from "./task-list.js";
import {
  composeDueDateValue,
  dueDateDay,
  dueDateTimePart,
  formatDueLabel,
  isDueOverdue,
  localDay,
} from "./task-list.js";
import {
  taskRunBusy,
  taskPresentation,
} from "../../../packages/core/src/task-runtime.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { Button, Input, Select } from "./components/ui/index.js";
import { WorkspaceToast } from "./WorkspaceNotice.js";
import {
  buildTaskAssigneeOptions,
} from "./collaborators/collaborator-helpers.js";
import { t, useLocale } from "./i18n/index.js";

type Changes = Extract<Operation, { type: "arrange-task" }>["changes"];

export function TaskStatusSelect({
  artifact,
  client,
  busy,
  onChange,
}: {
  artifact: TaskArtifact;
  client: WorkspaceClient;
  busy: boolean;
  onChange(a: TaskArtifact, changes: Changes): Promise<void>;
}) {
  useLocale();
  if (artifact.content.assigneeId !== client.boot!.actantId) return null;
  return (
    <label
      className="task-property task-human-state"
      title={t("tasks.arrangement.changeStatusTitle", {
        title: artifact.title,
      })}
    >
      <Select
        unstyled
        aria-label={t("tasks.arrangement.statusAria")}
        value={artifact.content.execution}
        disabled={busy || !client.online}
        onChange={(e) =>
          void onChange(artifact, {
            execution: e.target.value as Changes["execution"],
          })
        }
      >
        <option value="planned">{t("tasks.status.planned")}</option>
        <option value="active">{t("tasks.status.active")}</option>
        <option value="waiting">{t("tasks.status.waiting")}</option>
        <option value="completed">{t("tasks.status.completed")}</option>
        <option value="cancelled">{t("tasks.status.cancelled")}</option>
      </Select>
    </label>
  );
}

export function useTaskArrangement(
  client: WorkspaceClient,
  onOptimistic?: (taskId: string, changes: Changes | null) => void,
) {
  useLocale();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<{
    taskId: string;
    expectedRevision: number;
    changes: Changes;
    title: string;
  } | null>(null);
  async function save(a: TaskArtifact, changes: Changes) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const previous: Changes = {};
    for (const key of Object.keys(changes) as (keyof Changes)[])
      Object.assign(previous, {
        [key]: key === "projectId" ? a.projectId : a.content[key],
      });
    onOptimistic?.(a.id, changes);
    try {
      await client.execute({
        type: "arrange-task",
        taskId: a.id,
        expectedRevision: a.revision,
        changes,
      });
      setUndo({
        taskId: a.id,
        expectedRevision: a.revision + 1,
        changes: previous,
        title: a.title,
      });
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("tasks.common.actionUnconfirmedRetry"),
      );
    } finally {
      onOptimistic?.(a.id, null);
      pending.current = false;
      setBusy(false);
    }
  }
  async function revert() {
    if (!undo || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    onOptimistic?.(undo.taskId, undo.changes);
    try {
      await client.execute({
        type: "arrange-task",
        taskId: undo.taskId,
        expectedRevision: undo.expectedRevision,
        changes: undo.changes,
      });
      setUndo(null);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("tasks.arrangement.undoUnconfirmed"),
      );
    } finally {
      onOptimistic?.(undo.taskId, null);
      pending.current = false;
      setBusy(false);
    }
  }
  const feedback = (
    <>
      {error && (
        <p role="alert" className="task-list-error">
          {error}
        </p>
      )}
      {undo && (
        <WorkspaceToast
          position="fixed"
          message={t("tasks.arrangement.modifiedToast", { title: undo.title })}
          busy={busy}
          action={{
            label: t("tasks.common.undo"),
            disabled: busy || !client.online,
            title: t("tasks.arrangement.undoTitle"),
            onClick: () => void revert(),
          }}
          onDismiss={() => setUndo(null)}
        />
      )}
    </>
  );
  return { save, busy, feedback };
}

export function TaskProperties({
  artifact: a,
  state,
  client,
  busy,
  onChange,
  showStatus = true,
}: {
  artifact: TaskArtifact;
  state: Workspace;
  client: WorkspaceClient;
  busy: boolean;
  onChange(a: TaskArtifact, changes: Changes): Promise<void>;
  showStatus?: boolean;
}) {
  useLocale();
  const task = a.content;
  const locked = busy || !client.online;
  const running = taskRunBusy(task, client.boot?.taskRuns[a.id]);
  const progress = taskPresentation(
    task,
    state.actants.find((actor) => actor.id === task.assigneeId)?.kind ===
      "human",
    client.boot?.taskRuns[a.id],
  );
  const projects = state.projects.filter(
    (p) =>
      p.members.includes(client.boot!.principalId) &&
      !p.archivedAt &&
      !p.deletedAt &&
      (p.kind === "project" ||
        !p.kind ||
        (p.kind === "inbox" &&
          p.ownerPrincipalId === client.boot!.principalId)),
  );
  const currentProject = state.projects.find((p) => p.id === a.projectId);
  if (currentProject && !projects.some((p) => p.id === a.projectId))
    projects.push(currentProject);
  const assigneeOptions = buildTaskAssigneeOptions({
    actants: state.actants,
    collaborators: client.collaborators,
    project: currentProject,
    currentAssigneeId: task.assigneeId ?? "",
    currentActantId: client.boot?.actantId,
    restrictNonCollaboratorsToSelfAndBuiltinAgent: true,
  });
  const change = (changes: Changes) => void onChange(a, changes);
  return (
    <div
      className="task-inline-properties"
      aria-label={t("tasks.arrangement.groupAria", { title: a.title })}
    >
      <label
        className="task-property"
        title={
          running
            ? t("tasks.arrangement.stopBeforeChangeProject")
            : t("tasks.arrangement.project")
        }
      >
        <Folder />
        <Select
          unstyled
          aria-label={t("tasks.arrangement.project")}
          disabled={locked || running}
          value={a.projectId}
          onChange={(e) => change({ projectId: e.target.value })}
        >
          {projects.map((p) => (
            <option value={p.id} key={p.id}>
              {p.kind === "inbox" ? t("tasks.common.noProject") : p.title}
            </option>
          ))}
        </Select>
      </label>
      <label
        className="task-property"
        title={
          running
            ? t("tasks.arrangement.stopBeforeChangeAssignee")
            : t("tasks.arrangement.assigneeTitle")
        }
      >
        <UserRound />
        <Select
          unstyled
          aria-label={t("tasks.arrangement.assignee")}
          disabled={locked || running}
          value={task.assigneeId ?? ""}
          onChange={(e) => change({ assigneeId: e.target.value || null })}
        >
          <option value="">{t("tasks.common.unassigned")}</option>
          {assigneeOptions.members.map((p) => (
            <option value={p.id} key={p.id}>
              {p.id === client.boot!.actantId ? t("tasks.common.me") : p.name}
            </option>
          ))}
          {assigneeOptions.collaborators.length > 0 && (
            <optgroup label={t("tasks.common.collaborators")}>
              {assigneeOptions.collaborators.map((p) => (
                <option value={p.id} key={p.id} disabled={p.disabled}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
      </label>
      <div
        className="task-property task-date-property"
        data-overdue={
          isDueOverdue(task.dueDate, localDay()) &&
          !["completed", "cancelled"].includes(progress.state)
        }
      >
        <ComposerOptions
          below
          label={t("tasks.arrangement.changeDueDate")}
          menuLabel={t("tasks.arrangement.setDueDate")}
          options={[]}
          triggerIcon={
            <>
              <CalendarDays />
              <span>
                {!task.dueDate
                  ? t("tasks.arrangement.dueDate")
                  : formatDueLabel(task.dueDate, localDay())}
              </span>
            </>
          }
          content={() => (
            <div className="task-date-panel">
              <div
                className="task-date-shortcuts"
                aria-label={t("tasks.arrangement.quickDatesAria")}
              >
                {[0, 1].map((offset) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    key={offset}
                    disabled={locked}
                    onClick={() => {
                      const date = new Date();
                      date.setDate(date.getDate() + offset);
                      const nextVal = composeDueDateValue(
                        localDay(date),
                        task.dueDate ? dueDateTimePart(task.dueDate) : "",
                      );
                      if (nextVal !== task.dueDate) change({ dueDate: nextVal });
                    }}
                  >
                    {offset === 0
                      ? t("tasks.date.today")
                      : t("tasks.date.tomorrow")}
                  </Button>
                ))}
              </div>
              <label>
                {t("tasks.arrangement.dueDate")}
                <Input
                  aria-label={t("tasks.arrangement.dueDate")}
                  type="date"
                  value={task.dueDate ? dueDateDay(task.dueDate) : ""}
                  disabled={locked}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (!value || /^\d{4}-\d{2}-\d{2}$/.test(value))
                      change({
                        dueDate: composeDueDateValue(
                          value,
                          task.dueDate ? dueDateTimePart(task.dueDate) : "",
                        ),
                      });
                  }}
                />
              </label>
              <label>
                {t("tasks.arrangement.dueTime")}
                <Input
                  aria-label={t("tasks.arrangement.dueTime")}
                  type="time"
                  value={task.dueDate ? dueDateTimePart(task.dueDate) : ""}
                  disabled={locked}
                  onChange={(e) => {
                    const day = task.dueDate
                      ? dueDateDay(task.dueDate)
                      : localDay();
                    change({
                      dueDate: composeDueDateValue(day, e.target.value),
                    });
                  }}
                />
              </label>
              <Button
                variant="ghost"
                size="sm"
                disabled={locked || !task.dueDate}
                onClick={() => change({ dueDate: null })}
              >
                {t("tasks.arrangement.clearDate")}
              </Button>
            </div>
          )}
        />
      </div>
      {showStatus && (
        <TaskStatusSelect
          artifact={a}
          client={client}
          busy={busy}
          onChange={onChange}
        />
      )}
    </div>
  );
}

export function TaskArrangement({
  artifact,
  state,
  client,
}: {
  artifact: TaskArtifact;
  state: Workspace;
  client: WorkspaceClient;
}) {
  const edit = useTaskArrangement(client);
  return (
    <div className="task-arrangement">
      <TaskProperties
        artifact={artifact}
        state={state}
        client={client}
        busy={edit.busy}
        onChange={edit.save}
      />
      {edit.feedback}
    </div>
  );
}
