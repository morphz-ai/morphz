import { useRef, useState } from "react";
import { useCopyReference, useSourceOption } from "./resource-actions.js";
import { Archive, ArchiveRestore, Pencil, Trash2 } from "lucide-react";
import type { Workspace } from "../../../packages/core/src/model.js";
import {
  projectRetirementConflictDetailsSchema,
  projectStatus,
  type Project,
  type ProjectRetirementConflictDetails,
} from "../../../packages/core/src/projects.js";
import { RequestError } from "./application-transport.js";
import type { WorkspaceClient } from "./client.js";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { formatMonthDayTime } from "./i18n/format.js";

export type ProjectAction = "rename" | "archive" | "restore" | "delete";
export function getProjectActionLabel(action: ProjectAction): string {
  switch (action) {
    case "rename":
      return t("projects.action.rename");
    case "archive":
      return t("projects.action.archive");
    case "restore":
      return t("projects.action.restore");
    case "delete":
      return t("projects.action.delete");
  }
}
function getProjectMenuActionLabel(action: ProjectAction): string {
  switch (action) {
    case "rename":
      return t("projects.action.renameShort");
    case "archive":
      return t("projects.action.archiveShort");
    case "restore":
      return t("projects.action.restoreShort");
    case "delete":
      return t("projects.action.deleteShort");
  }
}
export function ProjectMenu({
  project,
  onAction,
  extraOptions = [],
}: {
  project: Project;
  onAction: (project: Project, action: ProjectAction) => void;
  extraOptions?: ComposerOption[];
}) {
  useLocale();
  const status = projectStatus(project);
  const copy = useCopyReference();
  const sourceOption = useSourceOption();
  const actions: ProjectAction[] =
    status === "deleted"
      ? ["restore"]
      : status === "archived"
        ? ["rename", "restore", "delete"]
        : ["rename", "archive", "delete"];
  return (
    <ComposerOptions
      label={t("projects.menu.ariaLabel", { title: project.title })}
      menuLabel={t("projects.menu.label")}
      below
      options={[
        ...(status === "deleted"
          ? []
          : [
              copy({ kind: "project", id: project.id }),
              sourceOption({ kind: "project", id: project.id }),
            ]),
        ...actions.map((action) => ({
          label: t("projects.menu.actionAriaLabel", {
            action: getProjectActionLabel(action),
            title: project.title,
          }),
          text: getProjectMenuActionLabel(action),
          destructive: action === "delete",
          icon:
            action === "rename" ? (
              <Pencil />
            ) : action === "archive" ? (
              <Archive />
            ) : action === "delete" ? (
              <Trash2 />
            ) : (
              <ArchiveRestore />
            ),
          onSelect: () => onAction(project, action),
        })),
        ...extraOptions,
      ]}
    />
  );
}
export function ProjectActionDialog({
  project,
  action,
  client,
  onClose,
  onSaved,
}: {
  project: Project;
  action: ProjectAction;
  client: WorkspaceClient;
  onClose: () => void;
  onSaved: (id: string, action: ProjectAction) => void;
}) {
  const locale = useLocale();
  const pending = useRef(false);
  const [name, setName] = useState(project.title),
    [error, setError] = useState(""),
    [retirementBlockers, setRetirementBlockers] =
      useState<ProjectRetirementConflictDetails | null>(null),
    [busy, setBusy] = useState(false);
  const state: Workspace = client.boot!.workspace;
  const count =
    (client.taskCounts.find((entry) => entry.projectId === project.id)?.total ??
      0) +
    (client.contentCounts.find((entry) => entry.projectId === project.id)
      ?.count ?? 0);
  const conversations = state.conversations.filter(
    (c) => c.projectId === project.id && c.id !== project.id,
  ).length;
  async function save() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setRetirementBlockers(null);
    try {
      await client.execute({
        type: "update-project",
        projectId: project.id,
        expectedRevision: project.revision ?? 1,
        ...(action === "rename"
          ? { title: name }
          : {
              state:
                action === "archive"
                  ? "archived"
                  : action === "delete"
                    ? "deleted"
                    : "active",
            }),
      });
      onSaved(project.id, action);
    } catch (e) {
      const parsedDetails =
        e instanceof RequestError
          ? projectRetirementConflictDetailsSchema.safeParse(e.details)
          : null;
      if (parsedDetails?.success) {
        setRetirementBlockers(parsedDetails.data);
        const hasPendingOnly =
          parsedDetails.data.blockers.length > 0 &&
          parsedDetails.data.blockers.every(
            (blocker) => blocker.kind === "pending_request",
          );
        setError(
          hasPendingOnly
            ? t("projects.retire.pendingOnlyError")
            : t("projects.retire.activeBlockersError"),
        );
      } else {
        setRetirementBlockers(null);
        setError(
          e instanceof Error ? e.message : t("projects.retire.genericError"),
        );
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      className="project-dialog"
      aria-labelledby="project-action-title"
      busy={busy}
      onClose={onClose}
      size={retirementBlockers ? "md" : "sm"}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <DialogHeader className="items-center">
          <DialogTitle id="project-action-title">
            {getProjectActionLabel(action)}
          </DialogTitle>
          <DialogClose
            aria-label={t("projects.action.closeAriaLabel")}
            disabled={busy}
            onClick={onClose}
          />
        </DialogHeader>
        {action === "rename" ? (
          <label className="field">
            {t("projects.nameLabel")}
            <Input
              aria-label={t("projects.nameLabel")}
              placeholder={t("projects.action.namePlaceholder")}
              value={name}
              maxLength={180}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        ) : (
          <>
            <p className="project-action-subject text-[13px] font-medium text-foreground">{project.title}</p>
            <p className="project-action-description text-[12px] leading-relaxed text-muted-foreground">
              {action === "delete"
                ? t("projects.action.deleteDescription", {
                    conversations,
                    count,
                  })
                : action === "archive"
                  ? t("projects.action.archiveDescription")
                  : t("projects.action.restoreDescription")}
            </p>
          </>
        )}
        {retirementBlockers ? (
          <div role="alert" className="project-retirement-blockers">
            <p className="project-retirement-blocker-summary">{error}</p>
            <p className="project-retirement-blocker-hint">
              {t("projects.retire.hint")}
            </p>
            <ul className="project-retirement-blocker-list">
              {retirementBlockers.blockers.map((blocker, index) => (
                <li
                  key={`${blocker.kind}:${blocker.scheduleId ?? blocker.taskId ?? index}`}
                  className="project-retirement-blocker-item"
                >
                  <div className="project-retirement-blocker-title-row">
                    <span className="project-retirement-blocker-title">
                      {blocker.taskTitle ?? t("projects.retire.unknownTaskTitle")}
                    </span>
                    {blocker.kind === "task_run" && blocker.runNumber ? (
                      <span className="project-retirement-blocker-run">
                        {t("projects.retire.runNumber", {
                          runNumber: blocker.runNumber,
                        })}
                      </span>
                    ) : null}
                  </div>
                  <div className="project-retirement-blocker-meta">
                    <span>{blocker.reason}</span>
                    {blocker.scheduleStatus === "queued" && blocker.notBefore ? (
                      <span>
                        {t("projects.retire.scheduledAt", {
                          time: formatMonthDayTime(blocker.notBefore, locale),
                        })}
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {retirementBlockers.hasMore && (
              <p className="project-retirement-blocker-more">
                {t("projects.retire.hasMore")}
              </p>
            )}
          </div>
        ) : (
          error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )
        )}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("projects.cancel")}
          </Button>
          <Button
            type="submit"
            variant={action === "delete" ? "destructive" : "primary"}
            className={action === "delete" ? "danger" : "primary"}
            disabled={busy || (action === "rename" && !name.trim())}
          >
            {busy
              ? t("projects.saving")
              : action === "rename"
                ? t("projects.save")
                : getProjectActionLabel(action)}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
