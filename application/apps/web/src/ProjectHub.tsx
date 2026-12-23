import { useEffect, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  Film,
  FolderOpen,
  HardDrive,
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
import { ObjectIcon } from "./ui/ObjectIcon.js";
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
import { t, useLocale, type AppLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";
import type { LocalFileContentVisit } from "./recent-content.js";
import { useResourceActions } from "./resource-actions.js";
import { isLocalDocumentsAvailable } from "./features/local-documents/local-documents-client.js";
import { currentMenuLocale } from "./features/local-documents/LocalDocumentContextMenu.js";
import { copyText } from "./clipboard-text.js";

export type ProjectHubTab = "overview" | "tasks" | "library";

function getHubTabs(): Array<{ id: ProjectHubTab; label: string }> {
  return [
    { id: "overview", label: t("projects.hub.tabOverview") },
    { id: "tasks", label: t("projects.hub.tabTasks") },
    { id: "library", label: t("projects.hub.tabLibrary") },
  ];
}

function getContentKindLabel(kind: string): string {
  switch (kind) {
    case "script":
      return t("projects.contentKind.script");
    case "document":
      return t("projects.contentKind.document");
    case "image":
      return t("projects.contentKind.image");
    case "task":
      return t("projects.contentKind.task");
    case "pdf":
      return t("projects.contentKind.pdf");
    case "publication":
      return t("projects.contentKind.publication");
    case "website":
      return t("projects.contentKind.website");
    case "interactive":
      return t("projects.contentKind.interactive");
    default:
      return t("projects.contentKind.content");
  }
}

function formatVisitTime(openedAt: number, locale: AppLocale): string {
  return formatDateTime(
    openedAt,
    {
      year:
        new Date(openedAt).getFullYear() === new Date().getFullYear()
          ? undefined
          : "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    },
    locale,
  );
}

export function ProjectHub({
  client,
  project,
  state,
  recent,
  recentLocal = [],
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
  recentLocal?: LocalFileContentVisit[];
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
  const locale = useLocale();
  const resourceActions = useResourceActions();
  const showLocalRecents = isLocalDocumentsAvailable() && recentLocal.length > 0;
  const hubTabs = getHubTabs();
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
        setOverviewError(
          (error as Error).message || t("projects.hub.overviewLoadError"),
        );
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
    Boolean(client.boot?.capabilities.agentDirectories) &&
    typeof window !== "undefined" &&
    Boolean(window.morphzDesktop?.directories);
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
      onNotice((error as Error).message || t("projects.hub.saveDescError"));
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
      onNotice((error as Error).message || t("projects.hub.unlinkError"));
    } finally {
      setRemovingLinkId(null);
    }
  }

  async function handleCreateConversation(event: React.FormEvent) {
    event.preventDefault();
    const title =
      newConvTitle.trim() ||
      t("projects.hub.defaultNewConvTitle", {
        ordinal: projectConversations.length + 1,
      });
    if (creatingConv || readOnly) return;
    setCreatingConv(true);
    try {
      setNewConvTitle("");
      await onCreateConversation(project.id, title);
      setCreatingConvOpen(false);
    } catch (error) {
      onNotice((error as Error).message || t("projects.hub.createConvError"));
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
    <div
      className="project-hub"
      aria-label={t("projects.hub.ariaLabel", { title: project.title })}
    >
      <Tabs className="project-hub-tabs">
        <div className="project-hub-nav">
          <TabsList
            unstyled
            aria-label={t("projects.hub.tablistAriaLabel")}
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
                  {t("projects.context.isolated")}
                </Badge>
              )}
              {status !== "active" && (
                <Badge variant="outline">
                  {status === "deleted"
                    ? t("projects.status.deleted")
                    : t("projects.status.archived")}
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
              {t("projects.hub.retryOverview")}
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
                        aria-label={t("projects.hub.editDescAriaLabel")}
                        rows={2}
                        maxLength={4000}
                        value={descDraft}
                        disabled={savingDesc}
                        placeholder={t("projects.hub.descPlaceholder")}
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
                          <span>
                            {savingDesc
                              ? t("projects.saving")
                              : t("projects.save")}
                          </span>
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
                          <span>{t("projects.cancel")}</span>
                        </Button>
                      </div>
                    </div>
                  ) : !readOnly ? (
                    <Button
                      variant="ghost"
                      className="project-hub-desc-trigger"
                      data-empty={!activeProject.description?.trim() || undefined}
                      aria-label={t("projects.hub.editDescAriaLabel")}
                      onClick={() => {
                        setDescDraft(activeProject.description ?? "");
                        setEditingDesc(true);
                      }}
                    >
                      <span className="project-hub-desc-text">
                        {activeProject.description?.trim() ||
                          t("projects.hub.addDescPlaceholder")}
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
                  <h3 className="project-hub-section-title">
                    {t("projects.hub.focusTasksTitle")}
                  </h3>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setTab("tasks")}
                  >
                    {t("projects.hub.allTasks")}
                  </Button>
                </div>
                {focusTasks.length > 0 ? (
                  <ul
                    className="project-hub-focus-list"
                    aria-label={t("projects.hub.focusTasksAriaLabel")}
                  >
                    {focusTasks.map((taskArtifact) => {
                      const task = taskArtifact.content;
                      const actor = actors.get(task.assigneeId ?? "");
                      const own =
                        actor?.kind === "human" &&
                        task.assigneeId === client.boot!.actantId;
                      const needsDecision = isTaskNeedsDecision(
                        taskArtifact,
                        client.boot!.principalId,
                        actors,
                      );
                      const presentation = taskPresentation(
                        task,
                        own,
                        undefined,
                      );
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
                                    : !task.assigneeId
                                      ? "unassigned"
                                      : "agent"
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
                                ? t("projects.hub.taskNeedsDecision")
                                : own
                                  ? t("projects.hub.taskMine")
                                  : !task.assigneeId
                                    ? t("projects.hub.taskUnassigned")
                                    : presentation.label}
                            </span>
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : !client.tasksLoaded ? (
                  <div className="project-hub-skeleton-list" role="status">
                    <span className="sr-only">
                      {t("projects.hub.loadingFocusTasks")}
                    </span>
                    <div className="skeleton-line skeleton-line-long" />
                    <div className="skeleton-line skeleton-line-mid" />
                  </div>
                ) : (
                  <div className="project-hub-empty-inline">
                    <span>{t("projects.hub.emptyTasks")}</span>
                    {!readOnly && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setTab("tasks")}
                      >
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{t("projects.hub.addTask")}</span>
                      </Button>
                    )}
                  </div>
                )}
              </section>

              <section className="project-hub-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-section-title">
                    {t("projects.hub.understandingTitle")}
                  </h3>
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
                    onOpeningHint?.({
                      id,
                      title: t("projects.hub.referenceContent"),
                    });
                    onOpenObject(project.id, id, revision);
                  }}
                  onCompose={(text) => onCompose(text)}
                />
              </section>

              <section className="project-hub-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-section-title">
                    {t("projects.hub.recentAndAppsTitle")}
                  </h3>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => setTab("library")}
                  >
                    {t("projects.hub.viewLibrary")}
                  </Button>
                </div>

                {(recent.length > 0 || showLocalRecents) && (
                  <ul
                    className="project-hub-list"
                    aria-label={t("projects.hub.recentAriaLabel")}
                  >
                    {[
                      ...recent.map((item) => ({
                        kind: "artifact" as const,
                        key: item.entry.value.id,
                        openedAt: item.openedAt,
                        item,
                      })),
                      ...(showLocalRecents
                        ? recentLocal.slice(0, 4).map((local) => ({
                            kind: "local-file" as const,
                            key: `local:${local.localDocId}`,
                            openedAt: local.openedAt,
                            local,
                          }))
                        : []),
                    ]
                      .sort((a, b) => b.openedAt - a.openedAt)
                      .slice(0, 6)
                      .map((row) =>
                        row.kind === "local-file" ? (
                          <li key={row.key}>
                            <Button
                              variant="ghost"
                              className="project-hub-row"
                              aria-label={row.local.title}
                              onClick={() => {
                                void resourceActions?.openLocalDocument?.({
                                  localDocId: row.local.localDocId,
                                });
                              }}
                              onContextMenu={(e) => {
                                const api = window.morphzDesktop?.localDocuments;
                                if (!api) return;
                                e.preventDefault();
                                e.stopPropagation();
                                void api
                                  .showContextMenu({
                                    path: row.local.path,
                                    isDirectory:
                                      row.local.entryKind === "directory",
                                    canOpenInMorphz: true,
                                    canOpenDefault:
                                      row.local.entryKind === "file",
                                    canPromote: false,
                                    inLibrary: false,
                                    locale: currentMenuLocale(),
                                  })
                                  .then(async (choice) => {
                                    if (choice === "open") {
                                      await resourceActions?.openLocalDocument?.({
                                        localDocId: row.local.localDocId,
                                      });
                                    } else if (choice === "reveal") {
                                      await api.revealInFileManager(
                                        row.local.path,
                                        row.local.entryKind === "directory",
                                      );
                                    } else if (choice === "open-default") {
                                      await api.openWithDefaultApp(row.local.path);
                                    } else if (choice === "copy-path") {
                                      await copyText(row.local.path);
                                      onNotice(t("localDocs.actions.pathCopied"));
                                    }
                                  })
                                  .catch((err) => {
                                    onNotice(
                                      err instanceof Error
                                        ? err.message
                                        : t("localDocs.errors.cannotOpenPath"),
                                    );
                                  });
                              }}
                              title={row.local.path}
                            >
                              <span
                                className="project-hub-row-icon"
                                aria-hidden="true"
                              >
                                {row.local.entryKind === "directory" ? (
                                  <FolderOpen className="w-4 h-4" />
                                ) : (
                                  <HardDrive className="w-4 h-4" />
                                )}
                              </span>
                              <span className="project-hub-row-title">
                                {row.local.title}
                              </span>
                              <span className="project-hub-row-meta">
                                <span>
                                  {row.local.entryKind === "directory"
                                    ? t("localDocs.badge.localDirectory")
                                    : t("localDocs.badge.localFile")}
                                </span>
                                <span aria-hidden="true">·</span>
                                <time
                                  dateTime={new Date(row.openedAt).toISOString()}
                                >
                                  {formatVisitTime(row.openedAt, locale)}
                                </time>
                              </span>
                            </Button>
                          </li>
                        ) : (
                          <li key={row.key}>
                            <Button
                              variant="ghost"
                              className="project-hub-row"
                              data-opening={
                                openingItemId === row.item.entry.value.id
                                  ? "true"
                                  : undefined
                              }
                              onClick={() => {
                                onOpeningHint?.({
                                  id: row.item.entry.value.id,
                                  title: row.item.entry.value.title,
                                  kind: listingKind(row.item.entry),
                                });
                                onOpenRecent(row.item.entry);
                              }}
                              aria-label={t("projects.hub.reopenAriaLabel", {
                                title: row.item.entry.value.title,
                              })}
                              title={t("projects.hub.reopenTitle", {
                                title: row.item.entry.value.title,
                                kind: getContentKindLabel(
                                  listingKind(row.item.entry),
                                ),
                                time: formatVisitTime(row.openedAt, locale),
                              })}
                            >
                              <span
                                className="project-hub-row-icon"
                                aria-hidden="true"
                              >
                                {listingKind(row.item.entry) === "script" ? (
                                  <Film className="w-4 h-4" />
                                ) : (
                                  <ObjectIcon
                                    kind={
                                      listingKind(row.item.entry) as Parameters<
                                        typeof ObjectIcon
                                      >[0]["kind"]
                                    }
                                  />
                                )}
                              </span>
                              <span className="project-hub-row-title">
                                {row.item.entry.value.title}
                              </span>
                              {openingItemId === row.item.entry.value.id && (
                                <Loader2
                                  className="w-3.5 h-3.5 animate-spin shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="project-hub-row-meta">
                                <span>
                                  {getContentKindLabel(
                                    listingKind(row.item.entry),
                                  )}
                                </span>
                                <span aria-hidden="true">·</span>
                                <time
                                  dateTime={new Date(row.openedAt).toISOString()}
                                >
                                  {formatVisitTime(row.openedAt, locale)}
                                </time>
                              </span>
                            </Button>
                          </li>
                        ),
                      )}
                  </ul>
                )}

                {appLinks.length > 0 && (
                  <div className="project-hub-applinks">
                    {recent.length > 0 && (
                      <div className="project-hub-sublabel">
                        {t("projects.hub.linkedAppsSublabel")}
                      </div>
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
                                ? t("projects.hub.appScriptStudio")
                                : link.appId === "morphz.writing"
                                  ? t("projects.hub.appWriting")
                                  : link.appId}
                            </span>
                          </Button>
                          {!readOnly && (
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              className="project-hub-applink-remove"
                              aria-label={t("projects.hub.removeLinkAriaLabel", {
                                title: link.title,
                              })}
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

                {recent.length === 0 && !showLocalRecents && appLinks.length === 0 && (
                  <p className="project-hub-quiet-copy">
                    {t("projects.hub.emptyRecentAndApps")}
                  </p>
                )}
              </section>
            </div>

            <aside
              className="project-hub-side-col"
              aria-label={t("projects.hub.asideAriaLabel")}
            >
              <section
                className="project-hub-rail-section"
                aria-label={t("projects.hub.conversationsTitle")}
              >
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">
                    {t("projects.hub.conversationsTitle")}
                  </h3>
                  {!readOnly && (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={t("projects.hub.newConvAriaLabel")}
                      aria-expanded={creatingConvOpen}
                      onClick={() => setCreatingConvOpen((open) => !open)}
                    >
                      <Plus className="w-3 h-3" aria-hidden="true" />
                      <span>{t("projects.hub.newConvButton")}</span>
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
                      aria-label={t("projects.hub.newConvTitleAriaLabel")}
                      placeholder={t("projects.hub.defaultNewConvTitle", {
                        ordinal: projectConversations.length + 1,
                      })}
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
                        <span>
                          {creatingConv
                            ? t("projects.hub.creatingConv")
                            : t("projects.create.submit")}
                        </span>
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
                        <span>{t("projects.cancel")}</span>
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
                              {t("projects.hub.mainConversation")}
                            </span>
                          </Button>
                        </li>
                      )}
                      {visibleConversations.map((conv) => {
                        const updatedMs = Date.parse(conv.updatedAt);
                        const updatedLabel = Number.isFinite(updatedMs)
                          ? formatVisitTime(updatedMs, locale)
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
                          ? t("projects.hub.collapseConvs")
                          : t("projects.hub.showAllConvs", {
                              count: projectConversations.length,
                            })}
                      </Button>
                    )}
                  </>
                ) : !overview && !overviewError ? (
                  <div className="project-hub-skeleton-list" role="status">
                    <span className="sr-only">
                      {t("projects.hub.loadingConvs")}
                    </span>
                    <div className="skeleton-line skeleton-line-mid" />
                    <div className="skeleton-line skeleton-line-short" />
                  </div>
                ) : (
                  !creatingConvOpen && (
                    <p className="project-hub-quiet-copy">
                      {t("projects.hub.emptyConvs")}
                    </p>
                  )
                )}
              </section>

              <section className="project-hub-rail-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">
                    {t("projects.hub.localDirectoriesTitle")}
                  </h3>
                </div>
                <p className="project-hub-quiet-copy">
                  {t("projects.hub.localDirectoriesHint")}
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
                    {t("projects.hub.desktopOnlyHint")}
                  </p>
                )}
              </section>

              <section className="project-hub-rail-section">
                <div className="project-hub-section-head">
                  <h3 className="project-hub-rail-title">
                    {t("projects.hub.infoTitle")}
                  </h3>
                </div>
                <dl className="project-hub-props">
                  {isIsolated && (
                    <div className="project-hub-prop-row">
                      <dt>{t("projects.hub.infoContext")}</dt>
                      <dd>{t("projects.context.isolated")}</dd>
                    </div>
                  )}
                  <div className="project-hub-prop-row">
                    <dt>{t("projects.hub.infoOpenTasks")}</dt>
                    <dd>
                      {t("projects.hub.infoTaskCount", {
                        count: openTaskCount,
                      })}
                    </dd>
                  </div>
                  <div className="project-hub-prop-row">
                    <dt>{t("projects.hub.infoLibrary")}</dt>
                    <dd>
                      {t("projects.hub.infoLibraryCount", {
                        count: contentCount,
                      })}
                    </dd>
                  </div>
                  {appLinks.length > 0 && (
                    <div className="project-hub-prop-row">
                      <dt>{t("projects.hub.infoLinkedApps")}</dt>
                      <dd>
                        {t("projects.hub.infoLinkedAppCount", {
                          count: appLinks.length,
                        })}
                      </dd>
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
                <span className="project-hub-sublabel">
                  {t("projects.hub.linkedAppsSublabel")}
                </span>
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
                        aria-label={t("projects.hub.removeLinkAriaLabel", {
                          title: link.title,
                        })}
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
