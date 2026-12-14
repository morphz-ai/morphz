import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { scopedStorage } from "./client.js";
import {
  projectDirectoryMetrics,
  projectStatus,
  type ProjectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import { ProjectMenu, type ProjectAction } from "./ProjectManagement.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { createPortal } from "react-dom";
import {
  ArchiveRestore,
  Folder,
  Plus,
  Search,
  Clock3,
  SlidersHorizontal,
} from "lucide-react";
import { spaceKind, type Workspace } from "../../../packages/core/src/model.js";
import type { PlatformContentCount } from "./platform-client.js";
import { Badge, Button, Card, EmptyState, Select } from "./components/ui/index.js";
const dateLabel = (value: string) =>
  new Date(value).toLocaleDateString("zh-CN", {
    month: "short",
    day: "numeric",
  });
export function ProjectDirectory({
  state,
  onOpen,
  onCreate,
  toolbarTarget,
  onManage,
  metrics,
  contentCounts,
}: {
  state: Workspace;
  contentCounts: PlatformContentCount[];
  onOpen: (id: string) => void;
  onCreate: () => void;
  toolbarTarget: HTMLElement | null;
  onManage: (project: Project, action: ProjectAction) => void;
  metrics: ReturnType<typeof projectDirectoryMetrics>;
}) {
  const [storage] = useState(() => scopedStorage());
  const [saved] = useState(() =>
    storage.readLocal<{ query: string; sort: string; status: ProjectStatus }>(
      "project-directory",
      { query: "", sort: "recent", status: "active" },
    ),
  );
  const [query, setQuery] = useState(
    typeof saved?.query === "string" ? saved.query : "",
  );
  const [sort, setSort] = useState(saved?.sort === "name" ? "name" : "recent");
  const [status, setStatus] = useState<ProjectStatus>(
    saved?.status === "archived" || saved?.status === "deleted"
      ? saved.status
      : "active",
  );
  const [storageError, setStorageError] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    try {
      storage.writeLocal("project-directory", { query, sort, status });
      setStorageError("");
    } catch {
      setStorageError("筛选暂时无法保存，当前页面仍可使用。");
    }
  }, [query, sort, status, storage]);
  const statusLabel =
    status === "active"
      ? "使用中"
      : status === "archived"
        ? "已归档"
        : "已删除";
  const scopeControl = (label: string) => (
    <Select
      aria-label={label}
      value={status}
      onChange={(e) => setStatus(e.target.value as ProjectStatus)}
    >
      <option value="active">使用中</option>
      <option value="archived">已归档</option>
      <option value="deleted">已删除</option>
    </Select>
  );
  const sortControl = (label: string) => (
    <Select
      aria-label={label}
      value={sort}
      onChange={(e) => setSort(e.target.value)}
    >
      <option value="recent">最近活动</option>
      <option value="name">名称</option>
    </Select>
  );
  const countsByProject = useMemo(
    () =>
      new Map(contentCounts.map(({ projectId, count }) => [projectId, count])),
    [contentCounts],
  );
  const updated = (id: string) => metrics.get(id)!.activityAt;
  const projects = state.projects
    .filter(
      (p) =>
        spaceKind(p) === "project" &&
        projectStatus(p) === status &&
        p.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
    )
    .sort((a, b) =>
      sort === "name"
        ? a.title.localeCompare(b.title, "zh-CN")
        : updated(b.id).localeCompare(updated(a.id)) ||
          a.title.localeCompare(b.title, "zh-CN"),
    );
  return (
    <section className="collection project-directory" aria-label="项目目录">
      {toolbarTarget &&
        createPortal(
          <div className="project-directory-toolbar">
            <span className="project-scope-count">
              {statusLabel} · {projects.length} 项
            </span>
            <div className="project-directory-wide">
              {scopeControl("项目范围")}
            </div>
            <CollectionSearch
              label="搜索项目"
              clearLabel="清除项目搜索"
              inputRef={searchInput}
              value={query}
              onChange={setQuery}
            />
            <div className="project-directory-wide">
              {sortControl("项目排序")}
            </div>
            <div className="project-directory-narrow">
              <ComposerOptions
                below
                label={`筛选项目：${statusLabel}`}
                menuLabel="筛选项目"
                triggerIcon={
                  <>
                    <SlidersHorizontal />
                    <span>{statusLabel}</span>
                  </>
                }
                options={[]}
                content={() => (
                  <div className="task-filter-panel">
                    <label>范围{scopeControl("筛选项目范围")}</label>
                    <label>排序{sortControl("筛选项目排序")}</label>
                  </div>
                )}
              />
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={onCreate}
              aria-label="创建项目"
              title="创建项目"
            >
              <Plus className="w-3.5 h-3.5" />
              <span className="toolbar-action-label">新建</span>
            </Button>
          </div>,
          toolbarTarget,
        )}
      {storageError && (
        <p className="form-error" role="alert">
          {storageError}
        </p>
      )}
      <div className="project-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))] gap-3">
        {projects.map((p) => {
          const latest = updated(p.id);
          const todo = metrics.get(p.id)!.pendingTasks;
          return (
            <Card
              interactive
              key={p.id}
              className="project-card relative flex flex-col"
            >
              <Button
                unstyled
                className="project-card-open"
                aria-label={`打开项目：${p.title}`}
                title={p.title}
                onClick={() => onOpen(p.id)}
              >
                <Folder className="project-folder" aria-hidden="true" />
                <div className="project-card-heading">
                  <h2>{p.title}</h2>
                  {p.contextMode === "isolated" && (
                    <Badge variant="outline" className="project-context-badge">
                      独立上下文
                    </Badge>
                  )}
                </div>
                {p.description && (
                  <p className="project-card-desc">{p.description}</p>
                )}
                <span className="project-card-facts">
                  <span>{countsByProject.get(p.id) ?? 0} 项内容</span>
                  {todo > 0 && <strong>{todo} 项待推进</strong>}
                  <time dateTime={latest} title={new Date(latest).toLocaleString("zh-CN")}>
                    <Clock3 aria-hidden="true" />
                    {"最近活动 " + dateLabel(latest)}
                  </time>
                </span>
              </Button>
              <div className="project-card-tools">
                {status === "deleted" ? (
                  <Button
                    size="sm"
                    aria-label={`恢复项目：${p.title}`}
                    onClick={() => onManage(p, "restore")}
                  >
                    <ArchiveRestore className="size-4" />恢复
                  </Button>
                ) : (
                  <ProjectMenu project={p} onAction={onManage} />
                )}
              </div>
            </Card>
          );
        })}
      </div>
      {!projects.length && (
        <EmptyState
          className="empty-state mt-4"
          icon={<Search className="w-4 h-4" />}
          title={
            query.trim()
              ? `在${statusLabel}项目中未找到结果`
              : status === "archived"
                ? "没有已归档项目"
                : status === "deleted"
                  ? "没有已删除项目"
                  : "还没有项目"
          }
          action={
            <div className="empty-state-actions flex items-center gap-2">
              {query.trim() && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  onClick={() => {
                    setQuery("");
                    searchInput.current?.focus();
                  }}
                >
                  清除搜索
                </Button>
              )}
              {status !== "active" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="secondary-action"
                  onClick={() => {
                    setStatus("active");
                    setQuery("");
                    searchInput.current?.focus();
                  }}
                >
                  查看使用中的项目
                </Button>
              ) : !query.trim() ? (
                <Button variant="secondary" size="sm" className="secondary-action" onClick={onCreate}>
                  <Plus className="w-3.5 h-3.5" />
                  新建项目
                </Button>
              ) : null}
            </div>
          }
        />
      )}
    </section>
  );
}
