import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Folder, FolderPlus, Search, Trash2 } from "lucide-react";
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
  EmptyState,
  Field,
  FieldError,
  Input,
} from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

export type CodeAvailableProject = {
  id: string;
  title: string;
  description?: string;
  contextMode?: "shared" | "isolated";
  createdAt?: string;
  updatedAt?: string;
};

type PickedBatch = {
  selectionId: string;
  items: PickedDirectoryItem[];
};

function formatShortDate(iso?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${month}/${day}`;
}

export function CodeProjectPickerList({
  projects,
  workspaces,
  pinnedProjectIds = [],
  selectedId,
  disabled = false,
  onSelect,
  ariaLabel = "选择已有项目",
}: {
  projects: ReadonlyArray<CodeAvailableProject>;
  workspaces: CodeWorkspaceController["workspaces"];
  pinnedProjectIds?: readonly string[];
  selectedId: string;
  disabled?: boolean;
  onSelect: (project: CodeAvailableProject) => void;
  ariaLabel?: string;
}) {
  const [query, setQuery] = useState("");

  const codeWorkspaceById = useMemo(
    () =>
      new Map(
        workspaces
          .filter((w) => w.kind === "project")
          .map((w) => [w.projectId, w]),
      ),
    [workspaces],
  );
  const pinnedSet = useMemo(() => new Set(pinnedProjectIds), [pinnedProjectIds]);

  const uniqueProjects = useMemo(() => {
    const map = new Map<string, CodeAvailableProject>();
    for (const p of projects) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return [...map.values()].sort((a, b) => {
      const aInCode = codeWorkspaceById.has(a.id) || pinnedSet.has(a.id) ? 1 : 0;
      const bInCode = codeWorkspaceById.has(b.id) || pinnedSet.has(b.id) ? 1 : 0;
      if (aInCode !== bInCode) return aInCode - bInCode;
      return 0;
    });
  }, [projects, codeWorkspaceById, pinnedSet]);

  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of uniqueProjects) {
      const key = p.title.trim();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [uniqueProjects]);

  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return uniqueProjects;
    return uniqueProjects.filter(
      (p) =>
        p.title.toLocaleLowerCase().includes(q) ||
        p.description?.toLocaleLowerCase().includes(q) ||
        p.id.toLocaleLowerCase().includes(q),
    );
  }, [uniqueProjects, query]);

  if (uniqueProjects.length === 0) {
    return (
      <EmptyState
        title="还没有可用项目"
        description="请切换为「新建项目」快速创建并加入 Code。"
      />
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="relative flex items-center">
        <Input
          className="!pl-8"
          aria-label="搜索已有项目"
          placeholder="搜索项目名称…"
          value={query}
          disabled={disabled}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Search
          size={14}
          className="pointer-events-none absolute left-2.5 z-10 text-ink-secondary"
          aria-hidden="true"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="px-1 py-2 text-[12px] text-ink-secondary">
          没有找到匹配「{query.trim()}」的项目。
        </p>
      ) : (
        <div
          className="code-project-picker-list"
          role="listbox"
          aria-label={ariaLabel}
        >
          {filtered.map((project) => {
            const existingEntry = codeWorkspaceById.get(project.id);
            const isPinnedOnly = !existingEntry && pinnedSet.has(project.id);
            const selected = selectedId === project.id;
            const duplicateTitle = (titleCounts.get(project.title.trim()) ?? 0) > 1;
            const dateText = formatShortDate(project.createdAt ?? project.updatedAt);
            const grantNames = existingEntry?.grants.map((g) => g.name).join("、") ?? "";
            const metaText = grantNames
              ? `目录：${grantNames}`
              : project.description?.trim()
                ? project.description.trim()
                : duplicateTitle
                  ? `${dateText ? `创建于 ${dateText} · ` : ""}#${project.id.slice(-6)}`
                  : "";
            return (
              <Button
                key={project.id}
                type="button"
                variant="ghost"
                role="option"
                aria-selected={selected}
                disabled={disabled}
                className={cn(
                  "code-project-picker-item",
                  selected && "is-selected",
                )}
                onClick={() => onSelect(project)}
              >
                <Folder size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                <div className="min-w-0 flex-1 text-left">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-ink">
                      {project.title}
                    </span>
                    {project.contextMode === "isolated" && (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        独立
                      </Badge>
                    )}
                    {existingEntry ? (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        已挂 {existingEntry.grants.length} 目录
                      </Badge>
                    ) : isPinnedOnly ? (
                      <Badge variant="default" className="shrink-0 text-[11px]">
                        已加入
                      </Badge>
                    ) : null}
                  </div>
                  {metaText && (
                    <p className="truncate text-[11px] text-ink-secondary">
                      {metaText}
                    </p>
                  )}
                </div>
                {selected && (
                  <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />
                )}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function CodeAddProjectDialog({
  controller,
  availableProjects,
}: {
  controller: CodeWorkspaceController;
  availableProjects: ReadonlyArray<CodeAvailableProject>;
}) {
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [title, setTitle] = useState("");
  const [isolated, setIsolated] = useState(false);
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
  const pinnedSet = useMemo(
    () => new Set(controller.pinnedProjectIds),
    [controller.pinnedProjectIds],
  );

  const uniqueProjects = useMemo(() => {
    const map = new Map<string, CodeAvailableProject>();
    for (const p of availableProjects) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return [...map.values()].sort((a, b) => {
      const aInCode = codeWorkspaceById.has(a.id) || pinnedSet.has(a.id) ? 1 : 0;
      const bInCode = codeWorkspaceById.has(b.id) || pinnedSet.has(b.id) ? 1 : 0;
      if (aInCode !== bInCode) return aInCode - bInCode;
      return 0;
    });
  }, [availableProjects, codeWorkspaceById, pinnedSet]);

  const pickedItems = useMemo(
    () => batches.flatMap((batch) => batch.items),
    [batches],
  );

  const hasMultiPick = Boolean(
    typeof window !== "undefined" &&
      window.morphzDesktop?.directories?.pick &&
      window.morphzDesktop?.directories?.commitSelection,
  );

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const opening = controller.addProjectDialogOpen && !wasOpenRef.current;
    wasOpenRef.current = controller.addProjectDialogOpen;
    if (!opening) return;
    setMode(controller.addProjectDialogTab);
    setTitle("");
    setIsolated(false);
    setSelectedProjectId(uniqueProjects[0]?.id ?? "");
    setBatches([]);
    setPicking(false);
    setSubmitting(false);
    setError("");
  }, [controller.addProjectDialogOpen, controller.addProjectDialogTab, uniqueProjects]);

  useEffect(() => {
    if (controller.addProjectDialogOpen && !selectedProjectId && uniqueProjects[0]) {
      setSelectedProjectId(uniqueProjects[0].id);
    }
  }, [controller.addProjectDialogOpen, selectedProjectId, uniqueProjects]);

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
    const selections =
      mode === "create"
        ? batches
            .map((batch) => ({
              selectionId: batch.selectionId,
              itemIds: batch.items.map((item) => item.id),
            }))
            .filter((entry) => entry.itemIds.length > 0)
        : [];
    try {
      if (mode === "create") {
        await controller.addProjectToCode({
          mode: "create",
          title: title.trim(),
          contextMode: isolated ? "isolated" : "shared",
          selections,
        });
      } else {
        const target = uniqueProjects.find((p) => p.id === selectedProjectId);
        if (!target) {
          setError("请选择要添加到 Code 的已有项目。");
          return;
        }
        const unconsumedIds = batchesRef.current.map((b) => b.selectionId);
        if (unconsumedIds.length > 0) {
          void window.morphzDesktop?.directories?.discardSelection?.(unconsumedIds);
        }
        await controller.addProjectToCode({
          mode: "existing",
          projectId: target.id,
          projectTitle: target.title,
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

  const selectedAlreadyInCode = Boolean(
    selectedProjectId &&
      (codeWorkspaceById.has(selectedProjectId) || pinnedSet.has(selectedProjectId)),
  );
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
            新建项目或直接接入已有项目，随时在工作区里增删本地目录。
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
            disabled={submitting || uniqueProjects.length === 0}
            onClick={() => {
              setMode("existing");
              if (!selectedProjectId && uniqueProjects[0]) {
                setSelectedProjectId(uniqueProjects[0].id);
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
                placeholder="输入项目名称，选目录后自动填充"
                maxLength={180}
              />
            </Field>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-medium text-ink">
                  工作目录（可选）{pickedItems.length > 0 ? ` · ${pickedItems.length}` : ""}
                </span>
                {controller.canChooseDirectory && hasMultiPick && pickedItems.length > 0 && (
                  <Button
                    variant="secondary"
                    size="xs"
                    type="button"
                    disabled={picking || submitting}
                    onClick={() => void handlePickDirectories()}
                  >
                    <FolderPlus size={13} aria-hidden="true" />
                    <span>{picking ? "选择中…" : "继续添加"}</span>
                  </Button>
                )}
              </div>

              {controller.canChooseDirectory && hasMultiPick && (
                pickedItems.length === 0 ? (
                  <div className="code-dir-picker-empty">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium text-ink">选择本地代码目录</p>
                      <p className="text-[12px] text-ink-secondary">
                        支持一次多选，也可创建后再添加
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="xs"
                      type="button"
                      disabled={picking || submitting}
                      onClick={() => void handlePickDirectories()}
                    >
                      <FolderPlus size={13} aria-hidden="true" />
                      <span>{picking ? "选择中…" : "选择目录…"}</span>
                    </Button>
                  </div>
                ) : (
                  <ul className="code-picked-dir-list" aria-label="已选工作目录">
                    {batches.flatMap((batch) =>
                      batch.items.map((item) => (
                        <li key={item.id} className="code-picked-dir-item">
                          <Folder size={14} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {item.name}
                            </span>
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
                )
              )}
            </div>

            <details className="project-advanced-options">
              <summary>高级选项</summary>
              <div className="project-advanced-body">
                <label className="project-option-row">
                  <Checkbox
                    aria-label="使用独立上下文"
                    checked={isolated}
                    disabled={submitting}
                    onChange={(e) => setIsolated(e.target.checked)}
                  />
                  <span className="project-option-copy">
                    <strong>使用独立上下文</strong>
                    <small>
                      默认与主对话共享上下文；仅在需要隔离记忆与版本线时开启。
                    </small>
                  </span>
                </label>
              </div>
            </details>
          </>
        ) : (
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-ink">选择已有项目</span>
            <CodeProjectPickerList
              projects={uniqueProjects}
              workspaces={controller.workspaces}
              pinnedProjectIds={controller.pinnedProjectIds}
              selectedId={selectedProjectId}
              disabled={submitting}
              onSelect={(project) => setSelectedProjectId(project.id)}
              ariaLabel="选择已有项目"
            />
          </div>
        )}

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
              : selectedAlreadyInCode
                ? "在 Code 中打开"
                : "添加到 Code"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
