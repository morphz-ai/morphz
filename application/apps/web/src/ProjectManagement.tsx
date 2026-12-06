import { useRef, useState } from "react";
import { Archive, ArchiveRestore, Pencil, Trash2 } from "lucide-react";
import type { Workspace } from "../../../packages/core/src/model.js";
import {
  projectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import type { WorkspaceClient } from "./client.js";
import { ComposerOptions } from "./ComposerOptions.js";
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
}: {
  project: Project;
  onAction: (project: Project, action: ProjectAction) => void;
}) {
  const status = projectStatus(project);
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
      options={actions.map((action) => ({
        label: `${projectActionLabel[action]}：${project.title}`,
        text: projectMenuActionLabel[action],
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
      }))}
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
      setError((e as Error).message);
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
      size="sm"
    >
      <form
        className={action === "rename" ? undefined : "flex flex-col gap-3"}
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
          <div className="dialog-input-row">
            <Input
              aria-label="项目名称"
              placeholder="项目名称"
              value={name}
              maxLength={180}
              required
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" variant="primary" className="primary" disabled={busy || !name.trim()}>
              保存
            </Button>
          </div>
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
            <DialogFooter>
              <Button variant="secondary" disabled={busy} onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                variant={action === "delete" ? "destructive" : "primary"}
                className={action === "delete" ? "danger" : "primary"}
                disabled={busy}
              >
                {busy ? "保存中…" : projectActionLabel[action]}
              </Button>
            </DialogFooter>
          </>
        )}
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
