import { CollectionSearch } from "./CollectionSearch.js";
import { CollectionCreateButton } from "./components/CollectionCreateButton.js";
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
import { t, useLocale } from "./i18n/index.js";
import {
  compareLocaleStrings,
  formatShortDate,
  intlLocale,
} from "./i18n/format.js";
const dateLabel = (value: string) =>
  formatShortDate(value, {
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
  useLocale();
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
      setStorageError(t("common_a.projects.storageError"));
    }
  }, [query, sort, status, storage]);
  const statusLabel =
    status === "active"
      ? t("common_a.projects.statusActive")
      : status === "archived"
        ? t("common_a.projects.statusArchived")
        : t("common_a.projects.statusDeleted");
  const scopeControl = (label: string) => (
    <Select
      aria-label={label}
      value={status}
      onChange={(e) => setStatus(e.target.value as ProjectStatus)}
    >
      <option value="active">{t("common_a.projects.statusActive")}</option>
      <option value="archived">{t("common_a.projects.statusArchived")}</option>
      <option value="deleted">{t("common_a.projects.statusDeleted")}</option>
    </Select>
  );
  const sortControl = (label: string) => (
    <Select
      aria-label={label}
      value={sort}
      onChange={(e) => setSort(e.target.value)}
    >
      <option value="recent">{t("common_a.projects.sortRecent")}</option>
      <option value="name">{t("common_a.projects.sortName")}</option>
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
        ? compareLocaleStrings(a.title, b.title)
        : updated(b.id).localeCompare(updated(a.id)) ||
          compareLocaleStrings(a.title, b.title),
    );
  return (
    <section
      className="collection project-directory"
      aria-label={t("common_a.projects.directoryLabel")}
    >
      {toolbarTarget &&
        createPortal(
          <div className="project-directory-toolbar">
            <span className="project-scope-count">
              {t("common_a.projects.scopeCount", {
                status: statusLabel,
                count: projects.length,
              })}
            </span>
            <div className="project-directory-wide">
              {scopeControl(t("common_a.projects.scopeSelectLabel"))}
            </div>
            <CollectionSearch
              label={t("common_a.projects.searchLabel")}
              clearLabel={t("common_a.projects.clearSearchAria")}
              inputRef={searchInput}
              value={query}
              onChange={setQuery}
            />
            <div className="project-directory-wide">
              {sortControl(t("common_a.projects.sortSelectLabel"))}
            </div>
            <div className="project-directory-narrow">
              <ComposerOptions
                below
                label={t("common_a.projects.filterLabel", {
                  status: statusLabel,
                })}
                menuLabel={t("common_a.projects.filterMenuLabel")}
                triggerIcon={
                  <>
                    <SlidersHorizontal />
                    <span>{statusLabel}</span>
                  </>
                }
                options={[]}
                content={() => (
                  <div className="task-filter-panel">
                    <label>
                      {t("common_a.projects.scopeField")}
                      {scopeControl(
                        t("common_a.projects.filterScopeSelectLabel"),
                      )}
                    </label>
                    <label>
                      {t("common_a.projects.sortField")}
                      {sortControl(
                        t("common_a.projects.filterSortSelectLabel"),
                      )}
                    </label>
                  </div>
                )}
              />
            </div>
            <CollectionCreateButton
              label={t("common_a.projects.create")}
              onClick={onCreate}
            />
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
                aria-label={t("common_a.projects.openProject", {
                  title: p.title,
                })}
                title={p.title}
                onClick={() => onOpen(p.id)}
              >
                <Folder className="project-folder" aria-hidden="true" />
                <div className="project-card-heading">
                  <h2>{p.title}</h2>
                  {p.contextMode === "isolated" && (
                    <Badge variant="outline" className="project-context-badge">
                      {t("common_a.projects.isolatedContext")}
                    </Badge>
                  )}
                </div>
                {p.description && (
                  <p className="project-card-desc">{p.description}</p>
                )}
                <span className="project-card-facts">
                  <span>
                    {t("common_a.projects.contentCount", {
                      count: countsByProject.get(p.id) ?? 0,
                    })}
                  </span>
                  {todo > 0 && (
                    <strong>
                      {t("common_a.projects.todoCount", { count: todo })}
                    </strong>
                  )}
                  <time
                    dateTime={latest}
                    title={new Date(latest).toLocaleString(intlLocale())}
                  >
                    <Clock3 aria-hidden="true" />
                    {t("common_a.projects.recentActivityDate", {
                      date: dateLabel(latest),
                    })}
                  </time>
                </span>
              </Button>
              <div className="project-card-tools">
                {status === "deleted" ? (
                  <Button
                    size="sm"
                    aria-label={t("common_a.projects.restoreProject", {
                      title: p.title,
                    })}
                    onClick={() => onManage(p, "restore")}
                  >
                    <ArchiveRestore className="size-4" />
                    {t("common_a.projects.restore")}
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
              ? t("common_a.projects.emptySearch", { status: statusLabel })
              : status === "archived"
                ? t("common_a.projects.emptyArchived")
                : status === "deleted"
                  ? t("common_a.projects.emptyDeleted")
                  : t("common_a.projects.emptyActive")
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
                  {t("common_a.projects.clearSearch")}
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
                  {t("common_a.projects.viewActive")}
                </Button>
              ) : !query.trim() ? (
                <Button variant="secondary" size="sm" className="secondary-action" onClick={onCreate}>
                  <Plus className="w-3.5 h-3.5" />
                  {t("common_a.projects.newProject")}
                </Button>
              ) : null}
            </div>
          }
        />
      )}
    </section>
  );
}
