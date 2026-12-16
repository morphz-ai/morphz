import { useEffect, useMemo, useRef, useState } from "react";
import { Folder, FolderPlus, Trash2 } from "lucide-react";
import type { PickedDirectoryItem } from "../../desktop.js";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
  Select,
} from "../../components/ui/index.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

type PickedBatch = {
  selectionId: string;
  items: PickedDirectoryItem[];
};

export function CodeAddProjectDialog({
  controller,
  availableProjects,
}: {
  controller: CodeWorkspaceController;
  availableProjects: ReadonlyArray<{ id: string; title: string }>;
}) {
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [title, setTitle] = useState("");
  const [isolated, setIsolated] = useState(true);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [batches, setBatches] = useState<PickedBatch[]>([]);
  const [picking, setPicking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const batchesRef = useRef<PickedBatch[]>([]);
  batchesRef.current = batches;

  const codeWorkspaceById = useMemo(
    () =>
      new Map(
        controller.workspaces
          .filter((w) => w.kind === "project")
          .map((w) => [w.projectId, w]),
      ),
    [controller.workspaces],
  );

  const sortedProjects = useMemo(() => {
    return [...availableProjects].sort((a, b) => {
      const aInCode = codeWorkspaceById.has(a.id) ? 1 : 0;
      const bInCode = codeWorkspaceById.has(b.id) ? 1 : 0;
      if (aInCode !== bInCode) return aInCode - bInCode;
      return a.title.localeCompare(b.title, "zh-Hans-CN");
    });
  }, [availableProjects, codeWorkspaceById]);

  const pickedItems = useMemo(
    () => batches.flatMap((batch) => batch.items),
    [batches],
  );

  const hasMultiPick = Boolean(
    typeof window !== "undefined" &&
      window.morphzDesktop?.directories?.pick &&
      window.morphzDesktop?.directories?.commitSelection,
  );

  useEffect(() => {
    if (!controller.addProjectDialogOpen) return;
    setMode(controller.addProjectDialogTab);
    setTitle("");
    setIsolated(true);
    setSelectedProjectId(sortedProjects[0]?.id ?? "");
    setBatches([]);
    setPicking(false);
    setSubmitting(false);
    setError("");
  }, [controller.addProjectDialogOpen, controller.addProjectDialogTab, sortedProjects]);

  function handleClose() {
    if (submitting) return;
    const ids = batchesRef.current.map((b) => b.selectionId);
    if (ids.length > 0) {
      void window.morphzDesktop?.directories?.discardSelection?.(ids);
    }
    setBatches([]);
    controller.closeAddProjectDialog();
  }

  async function handlePickDirectories() {
    const pick = window.morphzDesktop?.directories?.pick;
    if (!pick) return;
    setPicking(true);
    setError("");
    try {
      const batch = await pick();
      if (!batch || batch.items.length === 0) return;
      const existingPaths = new Set(
        batchesRef.current.flatMap((b) => b.items.map((item) => item.path)),
      );
      const freshItems = batch.items.filter((item) => !existingPaths.has(item.path));
      if (freshItems.length === 0) {
        void window.morphzDesktop?.directories?.discardSelection?.([batch.selectionId]);
        return;
      }
      setBatches((prev) => [
        ...prev,
        { selectionId: batch.selectionId, items: freshItems },
      ]);
      if (mode === "create" && !title.trim() && freshItems[0]) {
        setTitle(freshItems[0].name);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "选择本机目录失败。");
    } finally {
      setPicking(false);
    }
  }

  function removePickedItem(selectionId: string, itemId: string) {
    setBatches((prev) => {
      const next: PickedBatch[] = [];
      for (const batch of prev) {
        if (batch.selectionId !== selectionId) {
          next.push(batch);
          continue;
        }
        const remaining = batch.items.filter((item) => item.id !== itemId);
        if (remaining.length > 0) {
          next.push({ ...batch, items: remaining });
        } else {
          void window.morphzDesktop?.directories?.discardSelection?.([batch.selectionId]);
        }
      }
      return next;
    });
  }

  async function handleSubmit() {
    setSubmitting(true);
    setError("");
    const selections = batches
      .map((batch) => ({
        selectionId: batch.selectionId,
        itemIds: batch.items.map((item) => item.id),
      }))
      .filter((entry) => entry.itemIds.length > 0);
    try {
      if (mode === "create") {
        await controller.addProjectToCode({
          mode: "create",
          title: title.trim(),
          contextMode: isolated ? "isolated" : "shared",
          selections,
        });
      } else {
        const target = sortedProjects.find((p) => p.id === selectedProjectId);
        if (!target) {
          setError("请选择要添加到 Code 的已有项目。");
          return;
        }
        await controller.addProjectToCode({
          mode: "existing",
          projectId: target.id,
          projectTitle: target.title,
          selections,
        });
      }
      setBatches([]);
      controller.closeAddProjectDialog();
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加到 Code 失败。");
    } finally {
      setSubmitting(false);
    }
  }

  const submitDisabled =
    submitting ||
    picking ||
    (mode === "create" ? !title.trim() : !selectedProjectId);

  if (!controller.addProjectDialogOpen) return null;

  return (
    <Dialog
      open
      onClose={handleClose}
      busy={submitting}
      size="md"
      className="code-dialog"
      aria-label="添加项目到 Code"
    >
      <DialogHeader>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <DialogTitle>添加项目到 Code</DialogTitle>
          <DialogDescription className="code-dialog-description">
            项目支持挂载多个本地目录，并与对话、事项、资料及 Worktree 协同工作。
          </DialogDescription>
        </div>
        <DialogClose onClick={handleClose} disabled={submitting} />
      </DialogHeader>

      <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
        <div className="code-segmented-pair self-start" role="group" aria-label="添加方式">
          <Button
            variant={mode === "create" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={submitting}
            onClick={() => {
              setMode("create");
              setError("");
            }}
          >
            新建项目
          </Button>
          <Button
            variant={mode === "existing" ? "secondary" : "ghost"}
            size="xs"
            type="button"
            disabled={submitting || sortedProjects.length === 0}
            onClick={() => {
              setMode("existing");
              if (!selectedProjectId && sortedProjects[0]) {
                setSelectedProjectId(sortedProjects[0].id);
              }
              setError("");
            }}
          >
            已有项目
          </Button>
        </div>

        {mode === "create" ? (
          <>
            <Field>
              <span>项目名称</span>
              <Input
                autoFocus
                value={title}
                disabled={submitting}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="输入项目名称，或先选择目录自动填充"
                maxLength={180}
              />
            </Field>
            <label className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] px-2.5 py-2 text-[13px] text-ink">
              <Checkbox
                checked={isolated}
                disabled={submitting}
                onChange={(e) => setIsolated(e.target.checked)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">使用独立上下文</span>
                <span className="text-[12px] text-ink-secondary">
                  开启后拥有独立对话记忆与版本线，适合研发项目。
                </span>
              </span>
            </label>
          </>
        ) : (
          <Field>
            <span>选择已有项目</span>
            {sortedProjects.length === 0 ? (
              <p className="text-[12px] text-ink-secondary">
                暂无可选的已有项目，请切换为「新建项目」。
              </p>
            ) : (
              <Select
                aria-label="选择已有项目"
                value={selectedProjectId}
                disabled={submitting}
                onChange={(e) => setSelectedProjectId(e.target.value)}
              >
                {sortedProjects.map((project) => {
                  const existingEntry = codeWorkspaceById.get(project.id);
                  return (
                    <option key={project.id} value={project.id}>
                      {project.title}
                      {existingEntry
                        ? `（已挂 ${existingEntry.grants.length} 个目录）`
                        : ""}
                    </option>
                  );
                })}
              </Select>
            )}
          </Field>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-ink">
              工作目录{pickedItems.length > 0 ? `（已选 ${pickedItems.length} 个）` : ""}
            </span>
            {controller.canChooseDirectory && hasMultiPick && (
              <Button
                variant="secondary"
                size="xs"
                type="button"
                disabled={picking || submitting}
                onClick={() => void handlePickDirectories()}
              >
                <FolderPlus size={13} aria-hidden="true" />
                <span>
                  {picking
                    ? "选择中…"
                    : pickedItems.length > 0
                      ? "继续添加目录"
                      : "选择目录…"}
                </span>
              </Button>
            )}
          </div>

          {!controller.canChooseDirectory ? (
            <p className="text-[12px] text-ink-secondary">
              当前环境不支持选择本机目录，请在桌面端打开后添加。
            </p>
          ) : !hasMultiPick ? (
            <p className="text-[12px] text-ink-secondary">
              确认后将打开本机目录选择器，可一次性多选目录授权给该项目。
            </p>
          ) : pickedItems.length === 0 ? (
            <p className="text-[12px] text-ink-secondary">
              {mode === "create"
                ? "可先选择一个或多个本地目录，也可以确认时再选。"
                : "为已有项目绑定一个或多个本地代码目录后即可在 Code 中使用。"}
            </p>
          ) : (
            <ul className="code-picked-dir-list" aria-label="已选工作目录">
              {batches.flatMap((batch) =>
                batch.items.map((item) => (
                  <li key={item.id} className="code-picked-dir-item">
                    <Folder size={13} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-ink">
                          {item.name}
                        </span>
                        <Badge variant="default" className="shrink-0 text-[11px]">
                          本机
                        </Badge>
                      </div>
                      <p className="truncate font-mono text-[11px] text-ink-secondary" title={item.path}>
                        {item.path}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      type="button"
                      aria-label={`移除目录 ${item.name}`}
                      disabled={submitting}
                      onClick={() => removePickedItem(batch.selectionId, item.id)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </Button>
                  </li>
                )),
              )}
            </ul>
          )}
        </div>

        {error && <FieldError role="alert">{error}</FieldError>}
      </DialogBody>

      <DialogFooter>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={submitting}
          onClick={handleClose}
        >
          取消
        </Button>
        <Button
          variant="primary"
          size="sm"
          type="button"
          disabled={submitDisabled}
          onClick={() => void handleSubmit()}
        >
          {submitting
            ? "处理中…"
            : mode === "create"
              ? "创建并打开"
              : "添加到 Code"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
