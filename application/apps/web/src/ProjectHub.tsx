import { useEffect, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  Film,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  projectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import { type Workspace } from "../../../packages/core/src/model.js";
import { taskPresentation } from "../../../packages/core/src/task-runtime.js";
import {
  type PlatformProjectAppLink,
  type PlatformProjectOverview,
} from "./platform-client.js";
import { type WorkspaceClient } from "./client.js";
import { type ProjectAction } from "./ProjectManagement.js";
import {
  listingKind,
  type CatalogContentEntry,
} from "./catalog-content-entries.js";
import { contentVisitTime } from "./recent-content.js";
import { ObjectIcon, kindLabel } from "./ui/ObjectIcon.js";
import { UnderstandingBody } from "./UnderstandingPanel.js";
import {
  projectOverviewCache,
  projectUnderstandingCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import { TaskList } from "./TaskList.js";
import {
  isTaskNeedsDecision,
  localDay,
  taskOverviewModel,
  type TaskArtifact,
  type TaskListOptions,
} from "./task-list.js";
import { ObjectCollection } from "./ObjectCollection.js";
import { AgentDirectories } from "./AgentDirectories.js";
import {
  Badge,
  Button,
  Input,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "./components/ui/index.js";

export type ProjectHubTab = "overview" | "tasks" | "library";

const hubTabs: Array<{ id: ProjectHubTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "tasks", label: "事项" },
  { id: "library", label: "资料" },
];

export function ProjectHub({
  client,
  project,
  state,
  recent,
  taskOptions,
  onTaskOptions,
  onOpenRecent,
  onOpenObject,
  onOpenTask,
  onCompose,
  onWriteDocument,
  onDraftDocument,
  onCreateTask,
  onOpenConversation,
  onCreateConversation,
  onManageProject: _onManageProject,
  onOpenAppLink,
  onOpenWriting,
  onNotice,
  metrics,
  openingItemId,
  onOpeningHint,
}: {
  client: WorkspaceClient;
  project: Project;
  state: Workspace;
  recent: Array<{ entry: CatalogContentEntry; openedAt: number }>;
  taskOptions: TaskListOptions;
  onTaskOptions: (options: TaskListOptions) => void;
  onOpenRecent: (entry: CatalogContentEntry) => void;
  onOpenObject: (projectId: string, id: string, revision?: number) => void;
  onOpenTask: (id: string) => void;
  onCompose: (text: string, artifactId?: string) => void;
  onWriteDocument: () => void;
  onDraftDocument?: () => void;
  onCreateTask: () => void;
  onOpenConversation: (projectId: string, conversationId: string) => void;
  onCreateConversation: (projectId: string, title: string) => Promise<void>;
  onManageProject: (project: Project, action: ProjectAction) => void;
  onOpenAppLink: (link: PlatformProjectAppLink) => void;
  onOpenWriting?: (id: string) => void;
  onNotice: (message: string) => void;
  metrics?: { activityAt: string; pendingTasks: number };
  openingItemId?: string | null;
  onOpeningHint?: (hint: { id: string; title: string; kind?: string }) => void;
}) {
  const [tab, setTab] = useState<ProjectHubTab>("overview");
  const [overview, setOverview] = useState<PlatformProjectOverview | null>(null);
  const [overviewError, setOverviewError] = useState("");
  const [overviewRetry, setOverviewRetry] = useState(0);
  const [selectedTaskRequest, setSelectedTaskRequest] = useState<{
    id: string;
    seq: number;
  } | null>(null);

  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(project.description ?? "");
  const [savingDesc, setSavingDesc] = useState(false);
  const [newConvTitle, setNewConvTitle] = useState("");
  const [creatingConv, setCreatingConv] = useState(false);
  const [creatingConvOpen, setCreatingConvOpen] = useState(false);
  const [showAllConvs, setShowAllConvs] = useState(false);
  const [removingLinkId, setRemovingLinkId] = useState<string | null>(null);

  const platformRevision =
    client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision;
  const identityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}:${client.boot?.csrfToken ?? ""}`;
  const clientRef = useRef(client);
  clientRef.current = client;

  useEffect(() => {
    if (!client.tasksLoaded) {
      void clientRef.current.refreshView().catch(() => {});
    }
  }, [client.tasksLoaded]);

  useEffect(() => {
    setTab("overview");
    setEditingDesc(false);
    setCreatingConvOpen(false);
    setShowAllConvs(false);
    setNewConvTitle("");
    setDescDraft(project.description ?? "");
  }, [project.id]);

  useEffect(() => {
    if (!editingDesc) {
      setDescDraft(
        overview?.project.id === project.id
          ? (overview.project.description ?? "")
          : (project.description ?? ""),
      );
    }
  }, [project.id, project.description, overview, editingDesc]);

  useEffect(() => {
    const controller = new AbortController();
    const cacheScope = workspaceCacheScope(clientRef.current);
    const cacheKey = cacheScope ? `${cacheScope}:${project.id}` : "";
    if (cacheScope) syncWorkspaceCacheScope(cacheScope);
    const cachedOverview = cacheKey
      ? projectOverviewCache.get(cacheKey)
      : undefined;
    if (cachedOverview) {
      setOverview(cachedOverview.snapshot);
      if (cacheKey) {
        projectUnderstandingCache.set(cacheKey, {
          platformRevision: cachedOverview.platformRevision,
          value: cachedOverview.snapshot.understanding,
        });
      }
      if (
        cachedOverview.revision === (project.revision ?? 1) &&
        cachedOverview.platformRevision === platformRevision &&
        overviewRetry === 0
      ) {
        setOverviewError("");
        return;
      }
    }
    setOverviewError("");
    void clientRef.current
      .readProjectOverview(project.id, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        if (cacheKey) {
          projectOverviewCache.set(cacheKey, {
            revision: project.revision ?? 1,
            platformRevision,
            snapshot,
          });
          projectUnderstandingCache.set(cacheKey, {
            platformRevision,
            value: snapshot.understanding,
          });
        }
        setOverview(snapshot);
        setOverviewError("");
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setOverviewError((error as Error).message || "暂时无法加载项目概览");
      });
    return () => controller.abort();
  }, [project.id, project.revision, identityKey, platformRevision, overviewRetry]);

  const activeProject =
    overview?.project.id === project.id ? overview.project : project;
  const status = projectStatus(project);
  const readOnly = status !== "active" || !client.online;
  const isIsolated =
    (activeProject.contextMode ?? project.contextMode ?? "shared") ===
    "isolated";
  const hasDesktopDirectories =
    typeof window !== "undefined" && Boolean(window.morphzDesktop?.directories);
  const appLinks =
    overview?.project.id === project.id ? overview.appLinks : [];

  const actors = new Map(state.actants.map((actor) => [actor.id, actor]));
  const taskModel = taskOverviewModel(
    state,
    client.boot!.principalId,
    {
      ...taskOptions,
      focus: "overview",
      owner: "all",
      status: "open",
      projectId: project.id,
    },
    localDay(),
    new Date().toISOString(),
    client.boot!.taskRuns,
  );
  const focusTasks: TaskArtifact[] = taskModel.activeSections
    .flatMap((section) => section.tasks)
    .slice(0, 6);

  const openTaskCount =
    overview?.project.id === project.id
      ? overview.taskCounts.open
      : Math.max(metrics?.pendingTasks ?? 0, focusTasks.length);
  const contentCount =
    overview?.project.id === project.id ? overview.contentTotal : 0;

  const projectConversations = state.conversations
    .filter(
      (c) => c.projectId === project.id && c.id !== project.id && !c.archivedAt,
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const visibleConversations = showAllConvs
    ? projectConversations
    : projectConversations.slice(0, 5);
  const defaultConversationId = isIsolated
    ? project.id
    : (state.projects.find(
        (p) =>
          p.kind === "dialogue" &&
          p.ownerPrincipalId === client.boot!.principalId,
      )?.id ?? project.id);

  async function saveDescription() {
    if (savingDesc || readOnly) return;
    setSavingDesc(true);
    try {
      await client.execute({
        type: "update-project",
        projectId: project.id,
        expectedRevision: activeProject.revision ?? 1,
        description: descDraft.trim() || null,
      });
      setEditingDesc(false);
      setOverviewRetry((v) => v + 1);
    } catch (error) {
      onNotice((error as Error).message || "保存失败，请重试。");
    } finally {
      setSavingDesc(false);
    }
  }

  async function removeAppLink(linkId: string) {
    if (removingLinkId || readOnly) return;
    setRemovingLinkId(linkId);
    try {
      await client.removeProjectAppLink({
        commandId: crypto.randomUUID(),
        projectId: project.id,
        linkId,
      });
      setOverviewRetry((v) => v + 1);
    } catch (error) {
      onNotice((error as Error).message || "解除关联失败。");
    } finally {
      setRemovingLinkId(null);
    }
  }

  async function handleCreateConversation(event: React.FormEvent) {
    event.preventDefault();
    const title =
      newConvTitle.trim() || `新对话 ${projectConversations.length + 1}`;
    if (creatingConv || readOnly) return;
    setCreatingConv(true);
    try {
      setNewConvTitle("");
      await onCreateConversation(project.id, title);
      setCreatingConvOpen(false);
    } catch (error) {
      onNotice((error as Error).message || "新建对话失败。");
    } finally {
      setCreatingConv(false);
    }
  }

  function openFocusTask(taskId: string) {
    setSelectedTaskRequest({ id: taskId, seq: Date.now() });
    setTab("tasks");
  }

  function tabCount(id: ProjectHubTab) {
    if (id === "tasks") return openTaskCount;
    if (id === "library") return contentCount;
    return 0;
  }

  const hasLead = editingDesc || !readOnly || Boolean(activeProject.description?.trim());

  return (
    <div className="project-hub" aria-label={`${project.title}项目主页`}>
      <Tabs className="project-hub-tabs">
        <div className="project-hub-nav">
          <TabsList
            unstyled
            aria-label="项目功能分区"
            className="project-hub-tablist"
          >
            {hubTabs.map((item) => {
              const count = tabCount(item.id);
              return (
                <TabsTrigger
                  unstyled
                  key={item.id}
                  value={item.id}
                  active={tab === item.id}
                  className="project-hub-tab"
                  onClick={() => setTab(item.id)}
                >
                  <span>{item.label}</span>
                  {count > 0 && (
                    <small className="project-hub-tab-count">{count}</small>
                  )}
                </TabsTrigger>
              );
            })}
          </TabsList>

          {(isIsolated || status !== "active") && (
            <div className="project-hub-nav-actions">
              {isIsolated && (
                <Badge variant="outline" className="project-hub-context-badge">
                  独立上下文
                </Badge>
              )}
              {status !== "active" && (
                <Badge variant="outline">
                  {status === "deleted" ? "已删除" : "已归档"}
                </Badge>
              )}
            </div>
          )}
        </div>

        {overviewError && (
          <div className="project-hub-notice" role="status">
            <span>{overviewError}</span>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => setOverviewRetry((v) => v + 1)}
            >
              重新读取
            </Button>
          </div>
        )}

        {tab === "overview" && (
          <TabsContent value="overview">
          <div className="project-hub-overview">
            <div className="project-hub-main-col">
              {hasLead && (
                <div className="project-hub-lead">
                  {editingDesc ? (
                    <div className="project-hub-inline-editor">
                      <Textarea
                        aria-label="编辑项目简述"
                        rows={2}
                        maxLength={4000}
                        value={descDraft}
                        disabled={savingDesc}
                        placeholder="用一两句话概括项目目标和范围…"
                        onChange={(event) => setDescDraft(event.target.value)}
                      />
                      <div className="project-hub-inline-actions">
                        <Button
                          size="xs"
                          variant="primary"
                          className="primary"
                          disabled={savingDesc}
                          onClick={() => void saveDescription()}
                        >
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{savingDesc ? "保存中…" : "保存"}</span>
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={savingDesc}
                          onClick={() => {
                            setDescDraft(activeProject.description ?? "");
                            setEditingDesc(false);
                          }}
                        >
                          <X className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>取消</span>
                        </Button>
                      </div>
                    </div>
                  ) : !readOnly ? (
                    <Button
                      variant="ghost"
                      className="project-hub-desc-trigger"
                      data-empty={!activeProject.description?.trim() || undefined}
                      aria-label="编辑项目简述"
                      onClick={() => {
                        setDescDraft(activeProject.description ?? "");
                        setEditingDesc(true);
                      }}
                    >
                      <span className="project-hub-desc-text">
                        {activeProject.description?.trim() || "添加项目简述…"}
                      </span>
                      <Pencil
                        className="project-hub-desc-pencil w-3.5 h-3.5"
                        aria-hidden="true"
                      />
                    </Button>
                  ) : (
                    <p className="project-hub-desc">
                      {activeProject.description}
                    </p>
                  )}
                </div>
              )}
              <section className="project-hub-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-section-title">焦点事项</h3>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setTab("tasks")}
                  >
                    全部事项
                  </Button>
                </div>
                {focusTasks.length > 0 ? (
                  <ul
                    className="project-hub-focus-list"
                    aria-label="项目焦点事项"
                  >
                    {focusTasks.map((taskArtifact) => {
                      const t = taskArtifact.content;
                      const actor = actors.get(t.assigneeId ?? "");
                      const own =
                        actor?.kind === "human" &&
                        t.assigneeId === client.boot!.actantId;
                      const needsDecision = isTaskNeedsDecision(
                        taskArtifact,
                        client.boot!.principalId,
                        actors,
                      );
                      const presentation = taskPresentation(t, own, undefined);
                      const isOpening = openingItemId === taskArtifact.id;
                      return (
                        <li key={taskArtifact.id}>
                          <Button
                            variant="ghost"
                            className="project-hub-row project-hub-focus-row"
                            data-opening={isOpening ? "true" : undefined}
                            onClick={() => openFocusTask(taskArtifact.id)}
                          >
                            <span
                              className="project-hub-focus-dot"
                              data-tone={
                                needsDecision
                                  ? "decision"
                                  : own
                                    ? "mine"
                                    : !t.assigneeId ? "unassigned" : "agent"
                              }
                              aria-hidden="true"
                            />
                            <span className="project-hub-row-title">
                              {taskArtifact.title}
                            </span>
                            {isOpening && (
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span
                              className="project-hub-row-meta"
                              data-tone={needsDecision ? "decision" : undefined}
                            >
                              {needsDecision
                                ? "待确认"
                                : own
                                  ? "我的"
                                  : !t.assigneeId ? "未指派" : presentation.label}
                            </span>
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : !client.tasksLoaded ? (
                  <div className="project-hub-skeleton-list" role="status">
                    <span className="sr-only">正在读取焦点事项…</span>
                    <div className="skeleton-line skeleton-line-long" />
                    <div className="skeleton-line skeleton-line-mid" />
                  </div>
                ) : (
                  <div className="project-hub-empty-inline">
                    <span>暂无待办事项</span>
                    {!readOnly && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setTab("tasks")}
                      >
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>添加事项</span>
                      </Button>
                    )}
                  </div>
                )}
              </section>

              <section className="project-hub-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-section-title">项目理解</h3>
                </div>
                <UnderstandingBody
                  client={client}
                  projectId={project.id}
                  stateOverride={{
                    understanding:
                      overview?.project.id === project.id
                        ? overview.understanding
                        : null,
                    status:
                      overview?.project.id === project.id
                        ? "ready"
                        : overviewError
                          ? "error"
                          : "loading",
                    retry: () => setOverviewRetry((v) => v + 1),
                  }}
                  onOpen={(id, revision) => {
                    onOpeningHint?.({ id, title: "参考内容" });
                    onOpenObject(project.id, id, revision);
                  }}
                  onCompose={(text) => onCompose(text)}
                />
              </section>

              <section className="project-hub-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-section-title">
                    最近内容与关联应用
                  </h3>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setTab("library")}
                  >
                    查看资料
                  </Button>
                </div>

                {recent.length > 0 && (
                  <ul className="project-hub-list" aria-label="最近打开的内容">
                    {recent.map(({ entry, openedAt }) => (
                      <li key={entry.value.id}>
                        <Button
                          variant="ghost"
                          className="project-hub-row"
                          data-opening={
                            openingItemId === entry.value.id
                              ? "true"
                              : undefined
                          }
                          onClick={() => {
                            onOpeningHint?.({
                              id: entry.value.id,
                              title: entry.value.title,
                              kind: listingKind(entry),
                            });
                            onOpenRecent(entry);
                          }}
                          aria-label={`继续打开：${entry.value.title}`}
                          title={`${entry.value.title} · ${listingKind(entry) === "script" ? "剧本" : (kindLabel[listingKind(entry) as keyof typeof kindLabel] ?? "内容")} · ${contentVisitTime(openedAt)} 打开`}
                        >
                          <span
                            className="project-hub-row-icon"
                            aria-hidden="true"
                          >
                            {listingKind(entry) === "script" ? (
                              <Film className="w-4 h-4" />
                            ) : (
                              <ObjectIcon
                                kind={
                                  listingKind(entry) as Parameters<
                                    typeof ObjectIcon
                                  >[0]["kind"]
                                }
                              />
                            )}
                          </span>
                          <span className="project-hub-row-title">
                            {entry.value.title}
                          </span>
                          {openingItemId === entry.value.id && (
                            <Loader2
                              className="w-3.5 h-3.5 animate-spin shrink-0"
                              aria-hidden="true"
                            />
                          )}
                          <span className="project-hub-row-meta">
                            <span>
                              {listingKind(entry) === "script"
                                ? "剧本"
                                : (kindLabel[
                                    listingKind(entry) as keyof typeof kindLabel
                                  ] ?? "内容")}
                            </span>
                            <span aria-hidden="true">·</span>
                            <time dateTime={new Date(openedAt).toISOString()}>
                              {contentVisitTime(openedAt)}
                            </time>
                          </span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}

                {appLinks.length > 0 && (
                  <div className="project-hub-applinks">
                    {recent.length > 0 && (
                      <div className="project-hub-sublabel">已关联应用对象</div>
                    )}
                    <ul className="project-hub-applinks-list">
                      {appLinks.map((link) => (
                        <li key={link.id} className="project-hub-applink-item">
                          <Button
                            variant="ghost"
                            className="project-hub-row project-hub-applink-open"
                            onClick={() => onOpenAppLink(link)}
                          >
                            <ExternalLink
                              className="w-3.5 h-3.5 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="project-hub-row-title">
                              {link.title}
                            </span>
                            <span className="project-hub-row-meta">
                              {link.appId === "morphz.script-studio"
                                ? "剧本工作室"
                                : link.appId === "morphz.writing"
                                  ? "写作"
                                  : link.appId}
                            </span>
                          </Button>
                          {!readOnly && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              className="project-hub-applink-remove"
                              aria-label={`移除关联 ${link.title}`}
                              disabled={removingLinkId === link.id}
                              onClick={() => void removeAppLink(link.id)}
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {recent.length === 0 && appLinks.length === 0 && (
                  <p className="project-hub-quiet-copy">
                    暂无最近打开的文档或关联应用。
                  </p>
                )}
              </section>
            </div>

            <aside className="project-hub-side-col" aria-label="项目属性与指引">
              <section className="project-hub-rail-section" aria-label="项目对话">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">项目对话</h3>
                  {!readOnly && (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="新建项目对话"
                      aria-expanded={creatingConvOpen}
                      onClick={() => setCreatingConvOpen((open) => !open)}
                    >
                      <Plus className="w-3 h-3" aria-hidden="true" />
                      <span>新对话</span>
                    </Button>
                  )}
                </div>

                {creatingConvOpen && !readOnly && (
                  <form
                    className="project-hub-inline-conv-form"
                    onSubmit={handleCreateConversation}
                  >
                    <Input
                      autoFocus
                      aria-label="新命名对话标题"
                      placeholder={`新对话 ${projectConversations.length + 1}`}
                      value={newConvTitle}
                      disabled={creatingConv}
                      onChange={(event) => setNewConvTitle(event.target.value)}
                    />
                    <div className="project-hub-inline-actions">
                      <Button
                        type="submit"
                        size="xs"
                        variant="primary"
                        className="primary"
                        disabled={creatingConv}
                      >
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{creatingConv ? "开启中…" : "创建"}</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={creatingConv}
                        onClick={() => {
                          setNewConvTitle("");
                          setCreatingConvOpen(false);
                        }}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>取消</span>
                      </Button>
                    </div>
                  </form>
                )}

                {isIsolated || projectConversations.length > 0 ? (
                  <>
                    <ul className="project-hub-rail-conv-list">
                      {isIsolated && (
                        <li>
                          <Button
                            variant="ghost"
                            className="project-hub-row project-hub-rail-conv-row"
                            onClick={() =>
                              onOpenConversation(project.id, defaultConversationId)
                            }
                          >
                            <MessageSquare
                              className="w-3.5 h-3.5 project-hub-row-icon"
                              aria-hidden="true"
                            />
                            <span className="project-hub-row-title">
                              项目主对话
                            </span>
                          </Button>
                        </li>
                      )}
                      {visibleConversations.map((conv) => {
                        const updatedMs = Date.parse(conv.updatedAt);
                        const updatedLabel = Number.isFinite(updatedMs)
                          ? contentVisitTime(updatedMs)
                          : "";
                        return (
                          <li key={conv.id}>
                            <Button
                              variant="ghost"
                              className="project-hub-row project-hub-rail-conv-row"
                              onClick={() =>
                                onOpenConversation(project.id, conv.id)
                              }
                            >
                              <MessageSquare
                                className="w-3.5 h-3.5 project-hub-row-icon"
                                aria-hidden="true"
                              />
                              <span className="project-hub-row-title">
                                {conv.title}
                              </span>
                              {updatedLabel && (
                                <time
                                  className="project-hub-rail-conv-time"
                                  dateTime={conv.updatedAt}
                                >
                                  {updatedLabel}
                                </time>
                              )}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                    {projectConversations.length > 5 && (
                      <Button
                        size="xs"
                        variant="ghost"
                        className="project-hub-rail-more"
                        onClick={() => setShowAllConvs((open) => !open)}
                      >
                        {showAllConvs
                          ? "收起对话"
                          : `查看全部 ${projectConversations.length} 条`}
                      </Button>
                    )}
                  </>
                ) : !overview && !overviewError ? (
                  <div className="project-hub-skeleton-list" role="status">
                    <span className="sr-only">正在读取项目对话…</span>
                    <div className="skeleton-line skeleton-line-mid" />
                    <div className="skeleton-line skeleton-line-short" />
                  </div>
                ) : (
                  !creatingConvOpen && (
                    <p className="project-hub-quiet-copy">
                      暂无专项对话，默认沿用主对话。
                    </p>
                  )
                )}
              </section>

              <section className="project-hub-rail-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">本机工作目录</h3>
                </div>
                <p className="project-hub-quiet-copy">
                  项目内对话自动继承此处目录权限。
                </p>
                {hasDesktopDirectories ? (
                  <AgentDirectories
                    projectId={project.id}
                    identity={client.boot!.csrfToken}
                    previewTarget={null}
                    disabled={readOnly}
                    variant="settings"
                    onSelecting={() => {}}
                    onState={() => {}}
                    onError={onNotice}
                  />
                ) : (
                  <p className="project-hub-desktop-hint">
                    在桌面端打开可直接管理本机读写文件夹。
                  </p>
                )}
              </section>

              <section className="project-hub-rail-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">项目信息</h3>
                </div>
                <dl className="project-hub-props">
                  {isIsolated && (
                    <div className="project-hub-prop-row">
                      <dt>上下文</dt>
                      <dd>独立上下文</dd>
                    </div>
                  )}
                  <div className="project-hub-prop-row">
                    <dt>待办事项</dt>
                    <dd>{openTaskCount} 项</dd>
                  </div>
                  <div className="project-hub-prop-row">
                    <dt>项目资料</dt>
                    <dd>{contentCount} 份</dd>
                  </div>
                  {appLinks.length > 0 && (
                    <div className="project-hub-prop-row">
                      <dt>关联应用</dt>
                      <dd>{appLinks.length} 个</dd>
                    </div>
                  )}
                </dl>
              </section>
            </aside>
          </div>
        </TabsContent>
        )}

        {tab === "tasks" && (
        <TabsContent value="tasks">
          <div className="project-hub-tab-surface">
            <TaskList
              state={state}
              client={client}
              loading={!client.tasksLoaded}
              options={taskOptions}
              onOptions={onTaskOptions}
              onOpen={onOpenTask}
              onOpenConversation={onOpenConversation}
              onCreate={onCreateTask}
              toolbarTarget={null}
              selectedTaskRequest={selectedTaskRequest}
              lockedProjectId={project.id}
            />
          </div>
        </TabsContent>
        )}

        {tab === "library" && (
        <TabsContent value="library">
          <div className="project-hub-tab-surface">
            {appLinks.length > 0 && (
              <div className="project-hub-library-links">
                <span className="project-hub-sublabel">已关联应用对象</span>
                {appLinks.map((link) => (
                  <span key={link.id} className="project-hub-library-chip">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => onOpenAppLink(link)}
                    >
                      <ExternalLink className="w-3 h-3" aria-hidden="true" />
                      <span>{link.title}</span>
                    </Button>
                    {!readOnly && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`移除关联 ${link.title}`}
                        onClick={() => void removeAppLink(link.id)}
                      >
                        <X className="w-3 h-3" aria-hidden="true" />
                      </Button>
                    )}
                  </span>
                ))}
              </div>
            )}
            <ObjectCollection
              project={project}
              projects={state.projects}
              objects={state.artifacts}
              state={state}
              client={client}
              openingItemId={openingItemId}
              onOpeningHint={onOpeningHint}
              onOpen={(id) => onOpenObject(project.id, id)}
              onCompose={(id) => onCompose("", id)}
              onCreate={() =>
                onDraftDocument ? onDraftDocument() : onWriteDocument()
              }
              onWrite={onWriteDocument}
              onResumeDraft={() => onWriteDocument()}
              onOpenWriting={onOpenWriting}
            />
          </div>
        </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
