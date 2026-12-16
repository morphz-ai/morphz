import { useEffect, useRef, useState } from "react";
import type { Workspace } from "../../../packages/core/src/model.js";
import { buildProjectOptionLabels } from "./project-option-labels.js";
import {
  listingKind,
  type CatalogContentEntry,
} from "./catalog-content-entries.js";
import type { WorkspaceClient } from "./client.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
} from "./components/ui/index.js";

export function ContentMetadata({
  entry,
  projects,
  client,
  mode,
  onClose,
  onSaved,
}: {
  entry: CatalogContentEntry;
  projects: Workspace["projects"];
  client: WorkspaceClient;
  mode: "rename" | "move";
  onClose: () => void;
  onSaved: (old: CatalogContentEntry, revision: number) => void;
}) {
  // Keep the version captured at opening; never adopt a background edit silently.
  const [savedEntry] = useState(entry);
  const original = savedEntry.value;
  const [title, setTitle] = useState(original.title);
  const [projectId, setProjectId] = useState(original.projectId);
  const [newProjectTitle, setNewProjectTitle] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const projectLabels = buildProjectOptionLabels(projects);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const newProjectInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (mode !== "rename") return;
    requestAnimationFrame(() => renameInputRef.current?.select());
  }, [mode]);
  useEffect(() => {
    if (mode === "move" && projectId === "new") {
      requestAnimationFrame(() => newProjectInputRef.current?.focus());
    }
  }, [mode, projectId]);
  async function save() {
    setBusy(true);
    setError("");
    try {
      const catalogRevision =
        savedEntry.kind === "catalog"
          ? savedEntry.value.revision
          : savedEntry.value.catalogRevision;
      if (!catalogRevision) throw new Error("内容目录尚未就绪，请刷新后重试。");
      await client.execute({
        type: "organize-content",
        target: {
          kind:
            savedEntry.kind === "catalog"
              ? listingKind(savedEntry) === "script"
                ? "script"
                : "artifact"
              : savedEntry.kind,
          id:
            savedEntry.kind === "catalog" && listingKind(savedEntry) === "script"
              ? savedEntry.value.appObjectId
              : original.id,
        },
        expectedRevision: catalogRevision,
        changes:
          mode === "rename"
            ? { title: title.trim() }
            : projectId === "new"
              ? { newProjectTitle: newProjectTitle.trim() }
              : { projectId },
      });
      onSaved(savedEntry, catalogRevision + 1);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  const actions = (
    <DialogFooter>
      <Button
        variant="secondary"
        className="secondary-action"
        disabled={busy}
        onClick={onClose}
      >
        取消
      </Button>
      <Button
        type="submit"
        variant="primary"
        className="primary"
        disabled={
          busy ||
          (mode === "rename"
            ? !title.trim() || title.trim() === original.title
            : projectId === original.projectId ||
              (projectId === "new" && !newProjectTitle.trim()))
        }
      >
        {busy ? "正在保存…" : "保存"}
      </Button>
    </DialogFooter>
  );
  return (
    <Dialog
      className="content-metadata-dialog"
      aria-label={mode === "rename" ? "重命名内容" : "设置项目"}
      busy={busy}
      onClose={onClose}
      size="sm"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <DialogHeader className="items-center">
          <DialogTitle>{mode === "rename" ? "重命名" : "设置项目"}</DialogTitle>
          <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
        </DialogHeader>
        {mode === "rename" ? (
          <label className="field">
            资料名称
            <Input
              ref={renameInputRef}
              aria-label="内容名称"
              placeholder="输入资料名称"
              value={title}
              maxLength={180}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        ) : (
          <>
            <p className="content-move-title text-[13px] font-medium text-foreground">{original.title}</p>
            <label className="field">
              归属项目
              <Select
                aria-label="目标项目"
                value={projectId}
                disabled={busy}
                onChange={(e) => setProjectId(e.target.value)}
              >
                {projects
                  .filter(
                    (p) =>
                      p.id === original.projectId ||
                      (!p.archivedAt &&
                        !p.deletedAt &&
                        ["project", "desk"].includes(p.kind ?? "project")),
                  )
                  .map((p) => (
                    <option value={p.id} key={p.id}>
                      {projectLabels.get(p.id) ?? p.title}
                    </option>
                  ))}
                <option value="new">新建项目…</option>
              </Select>
            </label>
            {projectId === "new" && (
              <label className="field">
                新项目名称
                <Input
                  ref={newProjectInputRef}
                  aria-label="新项目名称"
                  placeholder="输入新项目名称"
                  value={newProjectTitle}
                  maxLength={180}
                  disabled={busy}
                  onChange={(e) => setNewProjectTitle(e.target.value)}
                />
              </label>
            )}
          </>
        )}
        {error && (
          <p className="form-error error" role="alert">
            {error}
          </p>
        )}
        {actions}
      </form>
    </Dialog>
  );
}
