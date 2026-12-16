import { useMemo, useState } from "react";
import {
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import type {
  CodeWorkspaceEntry,
  WorkspaceWorktreeInfo,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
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
} from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import {
  CodeProjectPickerList,
  type CodeAvailableProject,
} from "./CodeAddProjectDialog.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

function sanitizeSlugPreview(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "branch"
  );
}

/**
 * Two-level left sidebar tree under `CODE_SIDEBAR_KEY` (`morphz.code@1.0.0`):
 * Level 1: Projects and quick folders (`CodeWorkspaceEntry`)
 * Level 2: Linked Git Worktrees under the active workspace (`WorkspaceWorktreeInfo`)
 */
export function CodeSidebarList({
  controller,
  codeAppSelected,
  availableProjects = [],
  onSelectWorkspace,
}: {
  controller: CodeWorkspaceController;
  codeAppSelected: boolean;
  availableProjects?: ReadonlyArray<CodeAvailableProject>;
  onSelectWorkspace: (grantId: string | null) => void;
}) {
  const [createWtTarget, setCreateWtTarget] = useState<{
    grantId: string;
    repoName: string;
  } | null>(null);
  const [wtBranch, setWtBranch] = useState("");
  const [wtBaseRef, setWtBaseRef] = useState("");
  const [wtPath, setWtPath] = useState("");
  const [wtSubmitting, setWtSubmitting] = useState(false);
  const [wtError, setWtError] = useState("");

  const [deleteWtTarget, setDeleteWtTarget] = useState<{
    grantId: string;
    worktree: WorkspaceWorktreeInfo;
  } | null>(null);
  const [deleteForce, setDeleteForce] = useState(false);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const [promoteTarget, setPromoteTarget] = useState<CodeWorkspaceEntry | null>(null);
  const [promoteMode, setPromoteMode] = useState<"create" | "bind">("create");
  const [promoteTitle, setPromoteTitle] = useState("");
  const [promoteProjectId, setPromoteProjectId] = useState("");
  const [promoteContextMode, setPromoteContextMode] = useState<"shared" | "isolated">("shared");
  const [promoteSubmitting, setPromoteSubmitting] = useState(false);
  const [promoteError, setPromoteError] = useState("");

  const fallbackEntries: CodeWorkspaceEntry[] = useMemo(() => {
    const workspaceByProjectId = new Map(
      controller.workspaces
        .filter((entry) => entry.kind === "project")
        .map((entry) => [entry.projectId, entry]),
    );
    const projectById = new Map(availableProjects.map((p) => [p.id, p]));
    const result: CodeWorkspaceEntry[] = [];
    const seenProjectIds = new Set<string>();

    for (const pinnedId of controller.pinnedProjectIds) {
      if (seenProjectIds.has(pinnedId)) continue;
      const meta = projectById.get(pinnedId);
      const ws = workspaceByProjectId.get(pinnedId);
      if (availableProjects.length > 0 && !meta) continue;
      if (!meta && !ws) continue;
      seenProjectIds.add(pinnedId);
      const grants =
        ws?.grants && ws.grants.length > 0
          ? ws.grants
          : pinnedId === controller.projectId && controller.grants.length > 0
            ? controller.grants.map((g) => ({
                grantId: g.grantId,
                name: g.name,
                path: g.path,
                scope: g.scope ?? "project",
                projectId: pinnedId,
                conversationId: controller.conversationId ?? pinnedId,
              }))
            : [];
      result.push({
        kind: "project",
        projectId: pinnedId,
        projectTitle: meta?.title ?? ws!.projectTitle,
        contextMode: meta?.contextMode ?? ws?.contextMode ?? "shared",
        conversationId: pinnedId,
        grants,
      });
    }

    const quickEntries = controller.workspaces.filter((entry) => entry.kind === "quick");
    if (quickEntries.length > 0) {
      result.push(...quickEntries);
    } else if (
      !controller.isProjectWorkspace &&
      controller.workspaces.length === 0 &&
      controller.grants.length > 0
    ) {
      result.push({
        kind: "quick",
        projectId: controller.projectId,
        projectTitle: controller.grants[0]!.name,
        contextMode: "shared",
        conversationId: controller.conversationId ?? controller.projectId,
        grants: controller.grants.map((g) => ({
          grantId: g.grantId,
          name: g.name,
          path: g.path,
          scope: g.scope ?? "project",
          projectId: controller.projectId,
          conversationId: controller.conversationId ?? null,
        })),
      });
    }
    return result;
  }, [
    controller.workspaces,
    controller.grants,
    controller.projectId,
    controller.conversationId,
    controller.isProjectWorkspace,
    controller.pinnedProjectIds,
    availableProjects,
  ]);

  if (!controller.supported) {
    return (
      <div
        className="sidebar-channel-list"
        role="region"
        aria-label="Code 工作区"
      >
        <p className="px-2 py-1 text-[12px] text-ink-secondary">
          当前连接节点暂不支持浏览本机目录。
        </p>
      </div>
    );
  }

  async function submitCreateWorktree() {
    if (!createWtTarget || !wtBranch.trim()) return;
    setWtSubmitting(true);
    setWtError("");
    try {
      const created = await controller.createWorktree({
        grantId: createWtTarget.grantId,
        branch: wtBranch.trim(),
        ...(wtBaseRef.trim() ? { baseRef: wtBaseRef.trim() } : {}),
        ...(wtPath.trim() ? { destinationPath: wtPath.trim() } : {}),
      });
      setCreateWtTarget(null);
      onSelectWorkspace(created.grantId);
    } catch (err) {
      setWtError(err instanceof Error ? err.message : "创建 Worktree 失败。");
    } finally {
      setWtSubmitting(false);
    }
  }

  async function submitRemoveWorktree() {
    if (!deleteWtTarget) return;
    setDeleteSubmitting(true);
    setDeleteError("");
    try {
      await controller.removeWorktree({
        grantId: deleteWtTarget.grantId,
        worktreeId: deleteWtTarget.worktree.worktreeId,
        force: deleteForce,
      });
      setDeleteWtTarget(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "移除 Worktree 失败。";
      if (message.includes("dirty_worktree")) {
        setDeleteError("当前 Worktree 存在未提交改动，请勾选下方的强制删除后确认。");
      } else {
        setDeleteError(message);
      }
    } finally {
      setDeleteSubmitting(false);
    }
  }

  async function submitPromote() {
    if (!promoteTarget) return;
    const grant = promoteTarget.grants[0];
    if (!grant) return;
    setPromoteSubmitting(true);
    setPromoteError("");
    try {
      const res = await controller.promoteToProject({
        grantId: grant.grantId,
        mode: promoteMode,
        ...(promoteMode === "create"
          ? { title: promoteTitle.trim() || grant.name, contextMode: promoteContextMode }
          : { projectId: promoteProjectId }),
      });
      setPromoteTarget(null);
      onSelectWorkspace(res.grantId);
    } catch (err) {
      setPromoteError(err instanceof Error ? err.message : "关联项目失败。");
    } finally {
      setPromoteSubmitting(false);
    }
  }

  return (
    <div
      className="sidebar-channel-list"
      role="region"
      aria-label="Code 工作区"
    >
      {fallbackEntries.map((entry) => {
        const primaryGrant = entry.grants[0];
        const isEntryScope =
          entry.projectId === controller.projectId &&
          (entry.kind === "project" ||
            entry.grants.length === 0 ||
            entry.grants.some((g) => g.grantId === controller.selectedGrantId));

        const isGitActive =
          Boolean(primaryGrant) && isEntryScope && controller.gitStatus?.isGitRepo === true;
        const dirtyCount =
          primaryGrant &&
          isEntryScope &&
          controller.gitStatus?.grantId === primaryGrant.grantId
            ? controller.gitStatus.entries.length
            : 0;
        const worktreesForEntry = isEntryScope ? controller.worktrees : [];
        const wtByGrantId = new Map(
          worktreesForEntry
            .filter((wt): wt is WorkspaceWorktreeInfo & { grantId: string } =>
              Boolean(wt.grantId),
            )
            .map((wt) => [wt.grantId, wt]),
        );
        const hasDistinctDirs =
          entry.grants.length > 1 &&
          (!isEntryScope || entry.grants.some((g) => !wtByGrantId.has(g.grantId)));

        return (
          <div
            key={`${entry.kind}:${entry.projectId}:${primaryGrant?.grantId ?? "empty"}`}
            className="code-sidebar-group"
          >
            <div className="code-sidebar-item-row">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={cn(
                  "sidebar-channel-item h-auto min-h-8 flex-1 min-w-0 justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[13px] font-normal text-ink-secondary hover:bg-hover hover:text-ink",
                  codeAppSelected &&
                    isEntryScope &&
                    !hasDistinctDirs &&
                    worktreesForEntry.length <= 1 &&
                    "bg-[var(--nav-selected)] font-medium text-ink [box-shadow:var(--nav-selected-outline)] hover:bg-[var(--nav-selected)]",
                )}
                onClick={() => {
                  controller.selectWorkspace(entry, primaryGrant?.grantId);
                  onSelectWorkspace(primaryGrant?.grantId ?? null);
                }}
                title={primaryGrant?.path ?? entry.projectTitle}
              >
                {isGitActive ? (
                  <FolderGit2 size={14} className="shrink-0" aria-hidden="true" />
                ) : (
                  <Folder size={14} className="shrink-0" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{entry.projectTitle}</span>
                {entry.kind === "project" && entry.contextMode === "isolated" && (
                  <Badge variant="default" className="shrink-0 text-[11px]">
                    独立
                  </Badge>
                )}
                {dirtyCount > 0 && !hasDistinctDirs && worktreesForEntry.length <= 1 && (
                  <Badge variant="default" className="shrink-0 text-[11px]">
                    {dirtyCount}
                  </Badge>
                )}
              </Button>

              {entry.kind === "project" && controller.canChooseDirectory && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  title="为项目添加目录"
                  aria-label={`为 ${entry.projectTitle} 添加目录`}
                  disabled={controller.choosingDirectory}
                  onClick={() => void controller.addProjectDirectory(entry.projectId)}
                >
                  <Plus size={12} aria-hidden="true" />
                </Button>
              )}

              {entry.kind === "project" && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  title="从 Code 移除（保留原项目）"
                  aria-label={`从 Code 移除 ${entry.projectTitle}`}
                  onClick={() =>
                    controller.removeCodeProject(entry.projectId, entry.projectTitle)
                  }
                >
                  <X size={12} aria-hidden="true" />
                </Button>
              )}

              {entry.kind === "quick" && primaryGrant && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  title="关联到项目"
                  onClick={() => {
                    setPromoteTarget(entry);
                    setPromoteMode("create");
                    setPromoteTitle(primaryGrant.name);
                    setPromoteProjectId(availableProjects[0]?.id ?? "");
                    setPromoteContextMode("shared");
                    setPromoteError("");
                  }}
                >
                  <FolderPlus size={13} aria-hidden="true" />
                  <span>关联</span>
                </Button>
              )}
            </div>

            {isEntryScope && (hasDistinctDirs || isGitActive) && (
              <div className="code-sidebar-worktrees">
                {hasDistinctDirs
                  ? entry.grants.map((grant) => {
                      const matchedWt = wtByGrantId.get(grant.grantId);
                      const isSelected =
                        codeAppSelected && controller.selectedGrantId === grant.grantId;
                      const label = matchedWt?.branch
                        ? `${grant.name} · ${matchedWt.branch}`
                        : grant.name;
                      const rowDirty = matchedWt?.dirtyCount ?? 0;
                      return (
                        <div key={grant.grantId} className="code-sidebar-worktree-row">
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            className={cn(
                              "code-sidebar-worktree-btn",
                              isSelected && "is-selected",
                            )}
                            title={grant.path}
                            onClick={() => {
                              controller.selectWorkspace(entry, grant.grantId);
                              onSelectWorkspace(grant.grantId);
                            }}
                          >
                            {matchedWt ? (
                              <GitBranch size={12} className="shrink-0" aria-hidden="true" />
                            ) : (
                              <Folder size={12} className="shrink-0" aria-hidden="true" />
                            )}
                            <span className="min-w-0 flex-1 truncate">{label}</span>
                            {matchedWt?.isMain && (
                              <Badge variant="default" className="text-[11px]">
                                主
                              </Badge>
                            )}
                            {rowDirty > 0 && (
                              <Badge variant="default" className="text-[11px]">
                                {rowDirty}
                              </Badge>
                            )}
                          </Button>
                          {matchedWt && !matchedWt.isMain && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              type="button"
                              aria-label={`删除 Worktree ${matchedWt.branch ?? grant.name}`}
                              onClick={() => {
                                setDeleteWtTarget({
                                  grantId: controller.selectedGrantId ?? primaryGrant!.grantId,
                                  worktree: matchedWt,
                                });
                                setDeleteForce(false);
                                setDeleteError("");
                              }}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </Button>
                          )}
                        </div>
                      );
                    })
                  : worktreesForEntry.map((wt) => {
                      const isActiveWt =
                        codeAppSelected &&
                        ((wt.grantId && controller.selectedGrantId === wt.grantId) ||
                          wt.isCurrent);
                      const branchLabel = wt.branch ?? (wt.detached ? "HEAD 游离" : wt.name);
                      return (
                        <div key={wt.worktreeId} className="code-sidebar-worktree-row">
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            className={cn(
                              "code-sidebar-worktree-btn",
                              isActiveWt && "is-selected",
                            )}
                            title={wt.path}
                            onClick={() => {
                              if (wt.grantId) {
                                controller.selectWorkspace(entry, wt.grantId);
                                onSelectWorkspace(wt.grantId);
                              }
                            }}
                          >
                            <GitBranch size={12} className="shrink-0" aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate">{branchLabel}</span>
                            {wt.isMain && (
                              <Badge variant="default" className="text-[11px]">
                                主
                              </Badge>
                            )}
                            {(wt.dirtyCount ?? 0) > 0 && (
                              <Badge variant="default" className="text-[11px]">
                                {wt.dirtyCount}
                              </Badge>
                            )}
                          </Button>
                          {!wt.isMain && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              type="button"
                              aria-label={`删除 Worktree ${branchLabel}`}
                              onClick={() => {
                                setDeleteWtTarget({
                                  grantId: primaryGrant!.grantId,
                                  worktree: wt,
                                });
                                setDeleteForce(false);
                                setDeleteError("");
                              }}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </Button>
                          )}
                        </div>
                      );
                    })}
                {isGitActive && primaryGrant && (
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    className="code-sidebar-new-wt w-full justify-start px-2"
                    onClick={() => {
                      const targetGrant =
                        entry.grants.find((g) => g.grantId === controller.selectedGrantId) ??
                        primaryGrant;
                      setCreateWtTarget({
                        grantId: targetGrant.grantId,
                        repoName: targetGrant.name,
                      });
                      setWtBranch("");
                      setWtBaseRef(controller.gitStatus?.branch ?? "");
                      setWtPath("");
                      setWtError("");
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>新建 Worktree</span>
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}

      <Button
        variant="ghost"
        size="sm"
        type="button"
        disabled={controller.choosingDirectory}
        className="h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[12px] font-normal text-ink-secondary hover:bg-hover hover:text-ink"
        onClick={() => controller.openAddProjectDialog("create")}
      >
        <Plus size={14} className="shrink-0" aria-hidden="true" />
        <span className="truncate">添加项目</span>
      </Button>

      {/* Create Worktree Dialog */}
      <Dialog
        open={Boolean(createWtTarget)}
        onClose={() => setCreateWtTarget(null)}
        busy={wtSubmitting}
        size="sm"
        className="code-dialog"
        aria-label="新建 Git Worktree"
      >
        <DialogHeader>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle>新建 Git Worktree</DialogTitle>
            <DialogDescription className="code-dialog-description">
              为并行分支创建独立工作目录，主工作区保持当前进度不受影响。
            </DialogDescription>
          </div>
          <DialogClose onClick={() => setCreateWtTarget(null)} disabled={wtSubmitting} />
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
          <Field>
            <span>分支名称</span>
            <Input
              value={wtBranch}
              onChange={(e) => setWtBranch(e.target.value)}
              placeholder="例如 feat/auth-refresh"
            />
          </Field>
          <Field>
            <span>基于分支或提交</span>
            <Input
              value={wtBaseRef}
              onChange={(e) => setWtBaseRef(e.target.value)}
              placeholder="默认使用当前 HEAD"
            />
          </Field>
          <Field>
            <span>Worktree 存放路径</span>
            <Input
              value={wtPath}
              onChange={(e) => setWtPath(e.target.value)}
              placeholder="留空则使用默认托管目录"
            />
            {!wtPath.trim() && (
              <span className="text-[12px] text-ink-secondary">
                {`默认路径：~/.morphz/worktrees/${sanitizeSlugPreview(createWtTarget?.repoName ?? "repo")}/${sanitizeSlugPreview(wtBranch)}`}
              </span>
            )}
          </Field>
          {wtError && <FieldError role="alert">{wtError}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={wtSubmitting}
            onClick={() => setCreateWtTarget(null)}
          >
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="button"
            disabled={wtSubmitting || !wtBranch.trim()}
            onClick={() => void submitCreateWorktree()}
          >
            {wtSubmitting ? "创建中…" : "创建并切换"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Safe Remove Worktree Dialog */}
      <Dialog
        open={Boolean(deleteWtTarget)}
        onClose={() => setDeleteWtTarget(null)}
        busy={deleteSubmitting}
        size="sm"
        className="code-dialog"
        aria-label="删除 Worktree"
      >
        <DialogHeader>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle>删除 Worktree</DialogTitle>
            <DialogDescription className="code-dialog-description">
              将移除磁盘工作目录并回收目录读写授权，Git 分支历史不会丢失。
            </DialogDescription>
          </div>
          <DialogClose onClick={() => setDeleteWtTarget(null)} disabled={deleteSubmitting} />
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
          <p className="text-[13px] text-ink">
            目标路径：<code className="font-mono break-all">{deleteWtTarget?.worktree.path}</code>
          </p>
          {(deleteWtTarget?.worktree.dirtyCount ?? 0) > 0 && (
            <label className="flex items-center gap-2 text-[13px] text-ink">
              <Checkbox
                checked={deleteForce}
                onChange={(e) => setDeleteForce(e.target.checked)}
              />
              <span>强制删除并丢弃 {deleteWtTarget?.worktree.dirtyCount} 项未提交改动</span>
            </label>
          )}
          {deleteError && <FieldError role="alert">{deleteError}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={deleteSubmitting}
            onClick={() => setDeleteWtTarget(null)}
          >
            取消
          </Button>
          <Button
            variant="destructive"
            size="sm"
            type="button"
            disabled={
              deleteSubmitting ||
              ((deleteWtTarget?.worktree.dirtyCount ?? 0) > 0 && !deleteForce)
            }
            onClick={() => void submitRemoveWorktree()}
          >
            {deleteSubmitting ? "删除中…" : "确认删除"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Promote Quick Folder to Project Dialog */}
      <Dialog
        open={Boolean(promoteTarget)}
        onClose={() => setPromoteTarget(null)}
        busy={promoteSubmitting}
        size="sm"
        className="code-dialog"
        aria-label="关联到项目"
      >
        <DialogHeader>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle>关联到项目</DialogTitle>
            <DialogDescription className="code-dialog-description">
              将本目录归入项目工作区，并与对话、事项和资料协同使用。
            </DialogDescription>
          </div>
          <DialogClose onClick={() => setPromoteTarget(null)} disabled={promoteSubmitting} />
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3 overflow-x-hidden">
          <div className="code-segmented-pair self-start" role="group" aria-label="关联方式">
            <Button
              variant={promoteMode === "create" ? "secondary" : "ghost"}
              size="xs"
              type="button"
              onClick={() => setPromoteMode("create")}
            >
              新建项目
            </Button>
            <Button
              variant={promoteMode === "bind" ? "secondary" : "ghost"}
              size="xs"
              type="button"
              disabled={availableProjects.length === 0}
              onClick={() => setPromoteMode("bind")}
            >
              绑定已有项目
            </Button>
          </div>

          {promoteMode === "create" ? (
            <>
              <Field>
                <span>项目名称</span>
                <Input
                  value={promoteTitle}
                  onChange={(e) => setPromoteTitle(e.target.value)}
                  placeholder="输入项目名称"
                />
              </Field>
              <details className="project-advanced-options">
                <summary>高级选项</summary>
                <div className="project-advanced-body">
                  <label className="project-option-row">
                    <Checkbox
                      aria-label="使用独立上下文"
                      checked={promoteContextMode === "isolated"}
                      disabled={promoteSubmitting}
                      onChange={(e) =>
                        setPromoteContextMode(
                          e.target.checked ? "isolated" : "shared",
                        )
                      }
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
              <span className="text-[13px] font-medium text-ink">目标项目</span>
              <CodeProjectPickerList
                projects={availableProjects}
                workspaces={controller.workspaces}
                selectedId={promoteProjectId}
                disabled={promoteSubmitting}
                onSelect={(project) => setPromoteProjectId(project.id)}
                ariaLabel="选择目标项目"
              />
            </div>
          )}
          {promoteError && <FieldError role="alert">{promoteError}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={promoteSubmitting}
            onClick={() => setPromoteTarget(null)}
          >
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="button"
            disabled={
              promoteSubmitting ||
              (promoteMode === "bind" && !promoteProjectId)
            }
            onClick={() => void submitPromote()}
          >
            {promoteSubmitting ? "处理中…" : "确认关联"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
