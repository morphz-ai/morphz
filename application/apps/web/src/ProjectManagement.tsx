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

export type ProjectAction = "rename" | "archive" | "restore" | "delete";
export const projectActionLabel = {
  rename: "重命名项目",
  archive: "归档项目",
  restore: "恢复项目",
  delete: "删除项目",
};
const projectMenuActionLabel: Record<ProjectAction, string> = {
  rename: "重命名",
  archive: "归档",
  restore: "恢复",
  delete: "删除",
};
export function ProjectMenu({
  project,
  onAction,
  extraOptions = [],
}: {
  project: Project;
  onAction: (project: Project, action: ProjectAction) => void;
  extraOptions?: ComposerOption[];
}) {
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
      label={`项目操作：${project.title}`}
      menuLabel="项目操作"
      below
      options={[
        ...(status === "deleted"
          ? []
          : [
              copy({ kind: "project", id: project.id }),
              sourceOption({ kind: "project", id: project.id }),
            ]),
        ...actions.map((action) => ({
          label: `${projectActionLabel[action]}：${project.title}`,
          text: projectMenuActionLabel[action],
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
            ? "项目仍有未确认投递的事项执行请求，暂不能归档或删除。"
            : "项目仍有进行中或周期性的事项执行，暂不能归档或删除。",
        );
      } else {
        setRetirementBlockers(null);
        setError(e instanceof Error ? e.message : "操作失败，请重试。");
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
          <DialogTitle id="project-action-title">{projectActionLabel[action]}</DialogTitle>
          <DialogClose aria-label="关闭项目操作" disabled={busy} onClick={onClose} />
        </DialogHeader>
        {action === "rename" ? (
          <label className="field">
            项目名称
            <Input
              aria-label="项目名称"
              placeholder="输入项目名称"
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
                ? `${conversations} 个会话、${count} 项内容与事项随项目移到“已删除”，可恢复。不会删除外部原文件。`
                : action === "archive"
                  ? "从日常列表收起，历史与内容保留；恢复后继续工作。"
                  : "恢复到项目列表，保留原会话、内容与草稿。"}
            </p>
          </>
        )}
        {retirementBlockers ? (
          <div role="alert" className="project-retirement-blockers">
            <p className="project-retirement-blocker-summary">{error}</p>
            <p className="project-retirement-blocker-hint">
              请前往该项目的「事项」或右侧栏「定时/安排」手动停止或取消下列阻断项后再试，系统不会自动取消。
            </p>
            <ul className="project-retirement-blocker-list">
              {retirementBlockers.blockers.map((blocker, index) => (
                <li
                  key={`${blocker.kind}:${blocker.scheduleId ?? blocker.taskId ?? index}`}
                  className="project-retirement-blocker-item"
                >
                  <div className="project-retirement-blocker-title-row">
                    <span className="project-retirement-blocker-title">
                      {blocker.taskTitle ?? "来源未确认的事项执行请求"}
                    </span>
                    {blocker.kind === "task_run" && blocker.runNumber ? (
                      <span className="project-retirement-blocker-run">
                        第 {blocker.runNumber} 次
                      </span>
                    ) : null}
                  </div>
                  <div className="project-retirement-blocker-meta">
                    <span>{blocker.reason}</span>
                    {blocker.scheduleStatus === "queued" && blocker.notBefore ? (
                      <span>
                        {" · 计划："}
                        {new Date(blocker.notBefore).toLocaleString("zh-CN", {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            {retirementBlockers.hasMore && (
              <p className="project-retirement-blocker-more">
                另有更多阻断项未全部列出，请先处理以上事项后重试。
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
            取消
          </Button>
          <Button
            type="submit"
            variant={action === "delete" ? "destructive" : "primary"}
            className={action === "delete" ? "danger" : "primary"}
            disabled={busy || (action === "rename" && !name.trim())}
          >
            {busy ? "保存中…" : action === "rename" ? "保存" : projectActionLabel[action]}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
