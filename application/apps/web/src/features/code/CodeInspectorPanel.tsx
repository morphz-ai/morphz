import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  RefreshCw,
} from "lucide-react";
import type {
  AppInvalidationEvent,
  WorkspaceDirEntry,
  WorkspaceGitEntry,
} from "../../../../../packages/cognitive-app-sdk/src/in-process.js";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Select,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../components/ui/index.js";
import { cn } from "../../lib/utils.js";
import type { CodeWorkspaceController } from "./useCodeWorkspaceController.js";

type DirCacheNode = {
  entries: WorkspaceDirEntry[];
  hasMore: boolean;
  nextCursor: string | null;
  loading: boolean;
  error: string;
};

type InspectorTab = "changes" | "files";
type ChangesFilter = "all" | "thread" | "turn";

function statusTone(status: WorkspaceGitEntry["status"]) {
  if (status === "A" || status === "?") return "code-git-added";
  if (status === "D") return "code-git-deleted";
  return "code-git-modified";
}

export function CodeInspectorPanel({
  controller,
}: {
  controller: CodeWorkspaceController;
}) {
  const [tab, setTab] = useState<InspectorTab>("changes");
  const [changesFilter, setChangesFilter] = useState<ChangesFilter>("all");
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [dirNodes, setDirNodes] = useState<Record<string, DirCacheNode>>({});

  const dirAbortRef = useRef<AbortController | null>(null);
  const { capability, selectedGrantId, focusedThreadId, touchedPathsForFocusedThread } =
    controller;

  useEffect(() => {
    dirAbortRef.current?.abort();
    dirAbortRef.current = null;
    setExpandedDirs(new Set());
    setDirNodes({});
  }, [selectedGrantId]);

  useEffect(() => {
    if (!focusedThreadId && changesFilter === "thread") {
      setChangesFilter("all");
    }
  }, [focusedThreadId, changesFilter]);

  useEffect(() => {
    if (controller.selectedCheckpointId) {
      setTab("changes");
      setChangesFilter("turn");
    } else if (changesFilter === "turn") {
      setChangesFilter("all");
    }
  }, [controller.selectedCheckpointId]);

  const loadDirectory = useCallback(
    async (relativePath: string, cursor?: string) => {
      if (!selectedGrantId || !controller.supported) return;
      if (!cursor) {
        dirAbortRef.current?.abort();
      }
      const ac = new AbortController();
      dirAbortRef.current = ac;

      setDirNodes((prev) => ({
        ...prev,
        [relativePath]: {
          entries: cursor ? (prev[relativePath]?.entries ?? []) : [],
          hasMore: prev[relativePath]?.hasMore ?? false,
          nextCursor: prev[relativePath]?.nextCursor ?? null,
          loading: true,
          error: "",
        },
      }));

      try {
        const page = await capability.listDir({
          grantId: selectedGrantId,
          relativePath,
          ...(cursor ? { cursor } : {}),
          signal: ac.signal,
        });
        if (ac.signal.aborted) return;
        setDirNodes((prev) => {
          const existing = cursor ? (prev[relativePath]?.entries ?? []) : [];
          const seen = new Set(existing.map((e) => e.path));
          const merged = [...existing];
          for (const item of page.entries) {
            if (!seen.has(item.path)) {
              seen.add(item.path);
              merged.push(item);
            }
          }
          return {
            ...prev,
            [relativePath]: {
              entries: merged,
              hasMore: page.hasMore,
              nextCursor: page.nextCursor,
              loading: false,
              error: "",
            },
          };
        });
      } catch (error) {
        if (ac.signal.aborted) return;
        setDirNodes((prev) => ({
          ...prev,
          [relativePath]: {
            entries: prev[relativePath]?.entries ?? [],
            hasMore: prev[relativePath]?.hasMore ?? false,
            nextCursor: prev[relativePath]?.nextCursor ?? null,
            loading: false,
            error: error instanceof Error ? error.message : "读取目录失败。",
          },
        }));
      }
    },
    [selectedGrantId, controller.supported, capability],
  );

  // Lazy-load root directory only when user activates "files" tab.
  useEffect(() => {
    if (tab !== "files" || !selectedGrantId || !controller.supported) {
      return;
    }
    if (!dirNodes[""] || (!dirNodes[""].loading && dirNodes[""].entries.length === 0 && !dirNodes[""].error)) {
      void loadDirectory("");
    }
    return () => {
      dirAbortRef.current?.abort();
      dirAbortRef.current = null;
    };
  }, [tab, selectedGrantId, controller.supported, loadDirectory]);

  // Refresh root when workspace invalidates while files tab is visible.
  useEffect(() => {
    if (tab !== "files" || !selectedGrantId) return;
    return controller.invalidationBus.subscribe((event: AppInvalidationEvent) => {
      if (event.grantId && event.grantId !== selectedGrantId) return;
      void loadDirectory("");
    });
  }, [tab, selectedGrantId, controller.invalidationBus, loadDirectory]);

  useEffect(() => {
    return () => {
      dirAbortRef.current?.abort();
      dirAbortRef.current = null;
    };
  }, []);

  const gitEntries = controller.gitStatus?.entries ?? [];
  const statusByPath = useMemo(() => {
    const map = new Map<string, WorkspaceGitEntry>();
    for (const entry of gitEntries) map.set(entry.path, entry);
    return map;
  }, [gitEntries]);

  const filteredChanges = useMemo(() => {
    if (changesFilter === "thread" && focusedThreadId) {
      return gitEntries.filter((item: WorkspaceGitEntry) =>
        touchedPathsForFocusedThread.has(item.path),
      );
    }
    return gitEntries;
  }, [gitEntries, changesFilter, focusedThreadId, touchedPathsForFocusedThread]);

  const reviewedCount = useMemo(
    () =>
      filteredChanges.filter((item: WorkspaceGitEntry) =>
        controller.reviewedPaths.has(item.path),
      ).length,
    [filteredChanges, controller.reviewedPaths],
  );

  if (!controller.supported) {
    return (
      <div className="code-inspector">
        <EmptyState
          title="工作区暂不可用"
          description="当前会话所在节点或客户端环境暂不支持直接浏览工作区文件与变更。"
        />
      </div>
    );
  }

  if (controller.grants.length === 0) {
    return (
      <div className="code-inspector">
        <EmptyState
          title={
            controller.isProjectWorkspace
              ? "项目尚未配置代码目录"
              : "尚未添加代码项目"
          }
          description={
            controller.isProjectWorkspace
              ? "为当前项目添加一个或多个本地目录后，即可在右侧查看 Git 变更、文件树，并直接在主画布审阅 Diff。"
              : "新建或关联已有项目并绑定本机目录后，即可在右侧查看 Git 变更、文件树与分支。"
          }
          action={
            controller.canChooseDirectory || !controller.isProjectWorkspace ? (
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={controller.choosingDirectory}
                onClick={() =>
                  controller.isProjectWorkspace
                    ? void controller.chooseDirectory()
                    : controller.openAddProjectDialog("create")
                }
              >
                {controller.choosingDirectory
                  ? "选择中…"
                  : controller.isProjectWorkspace
                    ? "添加项目目录"
                    : "添加项目到 Code"}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  function toggleDir(path: string) {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
        if (!dirNodes[path]) {
          void loadDirectory(path);
        }
      }
      return next;
    });
  }

  function renderTree(relativePath: string, depth: number) {
    const node = dirNodes[relativePath];
    if (!node) return null;
    if (node.error) {
      return (
        <p className="code-inspector-hint" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
          {node.error}
        </p>
      );
    }
    if (!node.loading && node.entries.length === 0) {
      return (
        <p className="code-inspector-hint" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
          空目录
        </p>
      );
    }
    return (
      <div className="code-tree-group">
        {node.entries.map((entry) => {
          const isDir = entry.kind === "directory";
          const isExpanded = isDir && expandedDirs.has(entry.path);
          const isActiveFile = controller.openedPane?.path === entry.path;
          const gitEntry = !isDir ? statusByPath.get(entry.path) : undefined;
          const touched = !isDir && touchedPathsForFocusedThread.has(entry.path);

          return (
            <div key={entry.path}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                className={cn(
                  "code-tree-row",
                  isActiveFile && "is-selected",
                )}
                style={{ paddingLeft: `${depth * 14 + 8}px` }}
                onClick={() => {
                  if (isDir) toggleDir(entry.path);
                  else controller.openFile(entry.path);
                }}
              >
                {isDir ? (
                  isExpanded ? (
                    <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} className="shrink-0" aria-hidden="true" />
                  )
                ) : (
                  <FileCode2 size={13} className="shrink-0" aria-hidden="true" />
                )}
                {isDir ? (
                  isExpanded ? (
                    <FolderOpen size={14} className="shrink-0" aria-hidden="true" />
                  ) : (
                    <Folder size={14} className="shrink-0" aria-hidden="true" />
                  )
                ) : null}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {touched && (
                  <span className="code-touched-dot" title="当前线程改动过" />
                )}
                {gitEntry && (
                  <Badge
                    variant="default"
                    className={cn("code-git-badge", statusTone(gitEntry.status))}
                  >
                    {gitEntry.status}
                  </Badge>
                )}
              </Button>
              {isDir && isExpanded && renderTree(entry.path, depth + 1)}
            </div>
          );
        })}
        {node.loading && (
          <p className="code-inspector-hint" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
            载入中…
          </p>
        )}
        {node.hasMore && node.nextCursor && !node.loading && (
          <Button
            variant="ghost"
            size="xs"
            type="button"
            className="code-tree-more"
            onClick={() => void loadDirectory(relativePath, node.nextCursor!)}
          >
            加载更多
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="code-inspector">
      <div className="code-inspector-header">
        {controller.grants.length > 1 ? (
          <Select
            aria-label="切换授权工作区"
            value={selectedGrantId ?? ""}
            onChange={(e) => controller.selectGrant(e.target.value || null)}
          >
            {controller.grants.map((grant) => (
              <option key={grant.grantId} value={grant.grantId}>
                {grant.name}
              </option>
            ))}
          </Select>
        ) : (
          <div className="code-inspector-root-name" title={controller.selectedGrant?.path}>
            <GitBranch size={14} className="shrink-0" aria-hidden="true" />
            <span className="truncate">
              {controller.selectedGrant?.name}
              {controller.gitStatus?.branch ? ` · ${controller.gitStatus.branch}` : ""}
            </span>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          type="button"
          aria-label="刷新工作区状态"
          disabled={controller.gitLoading}
          onClick={() => {
            if (tab === "files") void loadDirectory("");
            void controller.refreshWorkspaceStatus();
            void controller.refreshTurnCheckpoints();
          }}
        >
          <RefreshCw
            size={13}
            className={cn(controller.gitLoading && "animate-spin")}
          />
        </Button>
      </div>

      {controller.gitStatus?.isGitRepo && (
        <div className="code-inspector-git-meta">
          <span>{controller.gitStatus.branch ?? "HEAD"}</span>
          {(controller.gitStatus.ahead > 0 || controller.gitStatus.behind > 0) && (
            <span>
              ↑{controller.gitStatus.ahead} ↓{controller.gitStatus.behind}
            </span>
          )}
          {controller.worktrees.length > 1 && (
            <Badge variant="default">{controller.worktrees.length} Worktree</Badge>
          )}
        </div>
      )}

      <Tabs className="code-inspector-tabs">
        <TabsList className="w-full">
          <TabsTrigger
            value="changes"
            active={tab === "changes"}
            onClick={() => setTab("changes")}
            className="flex-1"
          >
            变更 ({gitEntries.length})
          </TabsTrigger>
          <TabsTrigger
            value="files"
            active={tab === "files"}
            onClick={() => setTab("files")}
            className="flex-1"
          >
            文件
          </TabsTrigger>
        </TabsList>

        {tab === "changes" ? (
          <TabsContent value="changes" className="code-inspector-tab-body">
          {controller.gitError && (
            <p className="code-inspector-error" role="alert">
              {controller.gitError}
            </p>
          )}

          {controller.gitStatus && !controller.gitStatus.isGitRepo ? (
            <EmptyState
              title="当前目录不是 Git 仓库"
              description="无 Git 仓库状态。你可以切换到「文件」页签直接浏览和轻编辑工作区文件。"
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setTab("files")}
                >
                  查看文件树
                </Button>
              }
            />
          ) : (
            <>
              <div className="code-changes-toolbar">
                <div className="code-segmented-pair" role="group" aria-label="变更筛选">
                  <Button
                    variant={changesFilter === "all" ? "secondary" : "ghost"}
                    size="xs"
                    type="button"
                    onClick={() => setChangesFilter("all")}
                  >
                    全部变更
                  </Button>
                  <Button
                    variant={changesFilter === "thread" ? "secondary" : "ghost"}
                    size="xs"
                    type="button"
                    disabled={!focusedThreadId}
                    title={focusedThreadId ? "仅显示当前线程触及的文件" : "选中一条线程后可按线程过滤"}
                    onClick={() => setChangesFilter("thread")}
                  >
                    当前线程
                  </Button>
                  {controller.selectedCheckpointId && (
                    <Button
                      variant={changesFilter === "turn" ? "secondary" : "ghost"}
                      size="xs"
                      type="button"
                      onClick={() => setChangesFilter("turn")}
                    >
                      本轮变更
                    </Button>
                  )}
                </div>
                {changesFilter === "turn" && controller.selectedCheckpointId ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    onClick={() => controller.clearTurnChanges()}
                  >
                    清除筛选
                  </Button>
                ) : (
                  filteredChanges.length > 0 && (
                    <span className="code-review-progress">
                      已审阅 {reviewedCount}/{filteredChanges.length}
                    </span>
                  )
                )}
              </div>

              {changesFilter === "turn" && controller.selectedCheckpointId ? (
                controller.turnDiffLoading ? (
                  <p className="code-inspector-hint">正在加载本轮变更清单…</p>
                ) : controller.turnDiffFiles.length === 0 ? (
                  <p className="code-inspector-hint">当前轮次没有文件快照变更。</p>
                ) : (
                  <div className="code-changes-list">
                    {controller.turnDiffFiles.map((file) => {
                      const selected =
                        controller.openedPane?.kind === "diff" &&
                        controller.openedPane.path === file.path &&
                        controller.openedPane.diffMode === "turn";
                      return (
                        <div
                          key={file.path}
                          className={cn("code-change-row", selected && "is-selected")}
                        >
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            className="code-change-open"
                            onClick={() =>
                              controller.openDiff(
                                file.path,
                                "turn",
                                controller.selectedCheckpointId!,
                              )
                            }
                            title={file.path}
                          >
                            <span className="min-w-0 flex-1 truncate">{file.path}</span>
                            <span className="code-diff-counts">
                              <span className="code-git-added">+{file.added}</span>
                              <span className="code-git-deleted">-{file.removed}</span>
                            </span>
                            <Badge
                              variant="default"
                              className={cn("code-git-badge", statusTone(file.status))}
                            >
                              {file.status}
                            </Badge>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )
              ) : filteredChanges.length === 0 ? (
                <p className="code-inspector-hint">
                  {controller.gitLoading
                    ? "正在检查工作区变更…"
                    : changesFilter === "thread"
                      ? "当前线程尚未直接改动文件。"
                      : "工作区干净，暂无未提交变更。"}
                </p>
              ) : (
                <div className="code-changes-list">
                  {filteredChanges.map((entry: WorkspaceGitEntry) => {
                    const selected =
                      controller.openedPane?.kind === "diff" &&
                      controller.openedPane.path === entry.path;
                    const reviewed = controller.reviewedPaths.has(entry.path);
                    return (
                      <div
                        key={entry.path}
                        className={cn(
                          "code-change-row",
                          selected && "is-selected",
                          reviewed && "is-reviewed",
                        )}
                      >
                        <Checkbox
                          aria-label={`标记已审阅 ${entry.path}`}
                          checked={reviewed}
                          onChange={() => controller.toggleReviewed(entry.path)}
                        />
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          className="code-change-open"
                          onClick={() => controller.openDiff(entry.path)}
                          title={entry.path}
                        >
                          <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                          <Badge
                            variant="default"
                            className={cn("code-git-badge", statusTone(entry.status))}
                          >
                            {entry.status}
                          </Badge>
                        </Button>
                      </div>
                    );
                  })}
                  {controller.gitStatus?.hasMore && (
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      disabled={controller.loadingMoreChanges}
                      onClick={() => void controller.loadMoreChanges()}
                    >
                      {controller.loadingMoreChanges ? "加载中…" : "加载更多变更"}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
          </TabsContent>
        ) : (
          <TabsContent value="files" className="code-inspector-tab-body">
            {renderTree("", 0)}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
