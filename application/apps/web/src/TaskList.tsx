import { CollectionSearch } from "./CollectionSearch.js";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Bot,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock3,
  Inbox,
  MessageSquare,
  Play,
  Plus,
  SlidersHorizontal,
  User,
  X,
} from "lucide-react";
import {
  orderedTasks,
  type TaskContent,
  type Workspace,
} from "../../../packages/core/src/model.js";
import {
  taskPresentation,
  type TaskRuntime,
} from "../../../packages/core/src/task-runtime.js";
import type { WorkspaceClient } from "./client.js";
import { AppDragGhost, type AppDragGhostState } from "./AppDragGhost.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { RunningActivityIcon } from "./RunningActivityIcon.js";
import { useTaskArrangement } from "./TaskArrangement.js";
import { TaskInspectorPanel } from "./TaskInspectorPanel.js";
import { WorkspaceToast } from "./WorkspaceNotice.js";
import {
  computeSectionReorder,
  formatDueLabel,
  formatEverySecondsLabel,
  formatScheduleTimeLabel,
  getTaskFocusLabels,
  getTaskStates,
  isDueOverdue,
  isTaskNeedsDecision,
  localDay,
  MAX_TASK_REORDER_SELECTION,
  nextLocalDay,
  snoozePresetIso,
  taskGroups,
  taskProjectLabel,
  taskOverviewModel,
  translateTaskPresentationLabel,
  type TaskArtifact,
  type TaskFocus,
  type TaskListOptions,
} from "./task-list.js";
import { t, useLocale } from "./i18n/index.js";
import { useObservedRead } from "./useObservedRead.js";
import { useTaskDragReorder } from "./useTaskDragReorder.js";
import {
  isBuiltinMorphzAgent,
  isCollaboratorActantId,
  isCollaboratorAssignableToProject,
} from "./collaborators/collaborator-helpers.js";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Select,
} from "./components/ui/index.js";

function runtimeFromLatestRun(content: TaskContent): TaskRuntime | undefined {
  const lr = content.latestRun;
  if (!lr) return undefined;
  return {
    error: lr.bridgeError,
    runs: [
      {
        run: lr.runNumber,
        artifactRevision: lr.taskRevision,
        record: {
          revision: 1,
          status: lr.scheduleStatus,
          interval_seconds: lr.intervalSeconds,
        },
        error: lr.bridgeError,
        paused: lr.paused,
        sourceStopped: lr.sourceStopped,
        controlRevision: 1,
        hasSourceWatch: false,
        controlPending: lr.controlPending,
        stopRequested: lr.stopRequested,
        threadState: lr.threadStatus,
      },
    ],
  };
}

const activeSegmentClass =
  "bg-[var(--studio-segment-active)] text-ink font-semibold [box-shadow:var(--studio-elevation-small),var(--studio-glass-specular-edge)] hover:bg-[var(--studio-segment-active)]";

export function TaskList({
  state: rawState,
  client,
  loading = false,
  options,
  onOptions,
  onOpen,
  onOpenConversation,
  onCreate: _onCreate,
  toolbarTarget,
  selectedTaskRequest = null,
  lockedProjectId,
}: {
  state: Workspace;
  client: WorkspaceClient;
  loading?: boolean;
  options: TaskListOptions;
  onOptions(options: TaskListOptions): void;
  onOpen(id: string): void;
  onOpenConversation?: (projectId: string, conversationId: string) => void;
  onCreate(): void;
  toolbarTarget: HTMLElement | null;
  selectedTaskRequest?: { id: string; seq: number } | null;
  lockedProjectId?: string;
}) {
  useLocale();
  const taskFocusLabels = getTaskFocusLabels();
  const taskStates = getTaskStates();
  const [today, setToday] = useState(localDay);
  const [nowIso, setNowIso] = useState(() => new Date().toISOString());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    () => selectedTaskRequest?.id ?? null,
  );
  const [handledRequestSeq, setHandledRequestSeq] = useState<number>(
    () => selectedTaskRequest?.seq ?? 0,
  );
  const [mobileDetail, setMobileDetail] = useState(
    () => Boolean(selectedTaskRequest),
  );
  if (selectedTaskRequest && selectedTaskRequest.seq !== handledRequestSeq) {
    setHandledRequestSeq(selectedTaskRequest.seq);
    setSelectedTaskId(selectedTaskRequest.id);
    setMobileDetail(true);
  }

  const [drawerOverrides, setDrawerOverrides] = useState<{
    status: TaskListOptions["status"];
    snoozed?: boolean;
    completed?: boolean;
    cancelled?: boolean;
  }>(() => ({
    status: options.status,
    ...(options.includeSnoozed ? { snoozed: true } : {}),
    ...(options.includeCompleted ? { completed: true } : {}),
  }));
  const activeDrawerOverrides =
    drawerOverrides.status === options.status ? drawerOverrides : null;
  const showSnoozed =
    activeDrawerOverrides?.snoozed ??
    (options.status === "all" || Boolean(options.includeSnoozed));
  const showCompleted =
    activeDrawerOverrides?.completed ??
    (options.status === "all" || Boolean(options.includeCompleted));
  const showCancelled =
    activeDrawerOverrides?.cancelled ?? options.status === "all";

  const [optimisticTasks, setOptimisticTasks] = useState<
    Map<string, Record<string, unknown>>
  >(() => new Map());
  const [optimisticOrder, setOptimisticOrder] = useState<{
    taskOrder: string[];
    baseRevision: number;
    identityKey: string;
  } | null>(null);
  const [reorderPending, setReorderPending] = useState(false);
  const reorderPendingRef = useRef(false);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const streamPaneRef = useRef<HTMLDivElement>(null);
  const identityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}:${client.boot?.csrfToken ?? ""}`;
  const activeOptimisticOrder =
    optimisticOrder &&
    optimisticOrder.identityKey === identityKey &&
    optimisticOrder.baseRevision === rawState.taskOrderRevision
      ? optimisticOrder.taskOrder
      : null;

  useEffect(() => {
    if (!optimisticOrder) return;
    if (
      optimisticOrder.identityKey !== identityKey ||
      optimisticOrder.baseRevision !== rawState.taskOrderRevision
    ) {
      setOptimisticOrder(null);
    }
  }, [identityKey, optimisticOrder, rawState.taskOrderRevision]);

  const setOptimisticTaskPatch = (
    taskId: string,
    patch: Record<string, unknown> | null,
  ) => {
    setOptimisticTasks((previous) => {
      const next = new Map(previous);
      if (patch === null) next.delete(taskId);
      else next.set(taskId, { ...(next.get(taskId) ?? {}), ...patch });
      return next;
    });
  };
  const state: Workspace =
    optimisticTasks.size === 0 && !activeOptimisticOrder
      ? rawState
      : {
          ...rawState,
          ...(activeOptimisticOrder ? { taskOrder: activeOptimisticOrder } : {}),
          ...(optimisticTasks.size === 0
            ? {}
            : {
                artifacts: rawState.artifacts.map((artifact) => {
                  const patch = optimisticTasks.get(artifact.id);
                  if (!patch || artifact.content.kind !== "task")
                    return artifact;
                  const { projectId, ...contentPatch } = patch;
                  return {
                    ...artifact,
                    ...(typeof projectId === "string" ? { projectId } : {}),
                    content: {
                      ...artifact.content,
                      ...contentPatch,
                    } as TaskContent,
                  };
                }),
              }),
        };

  const edit = useTaskArrangement(client, setOptimisticTaskPatch);
  const focus: TaskFocus = options.focus ?? "overview";
  const mappedOwner: TaskListOptions["owner"] =
    focus === "overview" ? "all" : focus;

  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [observedRuntimeErrors, setRuntimeErrors] = useState<{
    scope: string;
    errors: Record<string, string>;
  }>({ scope: "", errors: {} });
  const api = useRef(client);
  api.current = client;

  const [undo, setUndo] = useState<{
    id: string;
    title: string;
    revision: number;
    completed: boolean;
  } | null>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickFocused, setQuickFocused] = useState(false);
  const [quickAssignee, setQuickAssignee] = useState<string>("me");
  const [quickSchedule, setQuickSchedule] = useState<string>("");
  const [quickBusy, setQuickBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const listRoot = useRef<HTMLElement>(null);

  useEffect(() => {
    const tick = () => {
      setToday(localDay());
      setNowIso(new Date().toISOString());
    };
    const timer = setInterval(tick, 60000);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, []);

  const actors = new Map(state.actants.map((actor) => [actor.id, actor]));
  const projectTitles = new Map(
    state.projects.map((p) => [p.id, taskProjectLabel(p)]),
  );

  const effectiveOptions: TaskListOptions = lockedProjectId
    ? { ...options, projectId: lockedProjectId, quickProjectId: lockedProjectId }
    : options;

  // Only watch unresolved/open Agent tasks that already requested a run, never when focus === "mine"
  const runtimeTasks =
    focus === "mine" || focus === "unassigned"
      ? []
      : taskGroups(
          state,
          client.boot!.principalId,
          { ...effectiveOptions, owner: mappedOwner, status: "all" },
          today,
        )
          .flatMap((group) => group.tasks)
          .filter((task) => {
            if (task.content.runRequested <= 0) return false;
            if (!isBuiltinMorphzAgent(task.content.assigneeId ?? ""))
              return false;
            const lr = task.content.latestRun;
            if (!lr) return true;
            return (
              lr.threadStatus === "open" ||
              lr.scheduleStatus === "queued" ||
              lr.scheduleStatus === "paused" ||
              lr.stopRequested ||
              (lr.scheduleStatus === "dispatched" && !lr.threadStatus)
            );
          });

  const runtimeScope = JSON.stringify({
    center: client.boot?.centerId,
    human: client.boot?.principalId,
    actant: client.boot?.actantId,
    identity: client.boot?.csrfToken,
    tasks: runtimeTasks.map((task) => [
      task.id,
      task.projectId,
      task.revision,
      task.content.assigneeId,
      task.content.runRequested,
    ]),
  });
  const runtimeErrors =
    observedRuntimeErrors.scope === runtimeScope
      ? observedRuntimeErrors.errors
      : {};
  const taskDomainRevision =
    (client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision) +
    (client.domainChangeRevisions?.runtime ?? 0);

  useObservedRead({
    scope: runtimeScope,
    enabled: client.online && !!runtimeTasks.length,
    revision: taskDomainRevision,
    read: async (signal) => {
      let next = 0;
      const errors: Record<string, string> = {};
      const read = async () => {
        while (next < runtimeTasks.length) {
          const task = runtimeTasks[next++]!;
          try {
            await api.current.taskRuntime(task.id, undefined, { signal });
          } catch (cause) {
            if (signal.aborted) throw cause;
            errors[task.id] =
              cause instanceof Error
                ? cause.message
                : t("tasks.common.statusReadError");
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(4, runtimeTasks.length) }, read),
      );
      return errors;
    },
    publish: (errors) => {
      setRuntimeErrors((previous) =>
        previous.scope === runtimeScope &&
        JSON.stringify(previous.errors) === JSON.stringify(errors)
          ? previous
          : { scope: runtimeScope, errors },
      );
    },
    failed: (errors) =>
      setRuntimeErrors({
        scope: runtimeScope,
        errors: errors as Record<string, string>,
      }),
  });

  const effectiveRuntime = (a: TaskArtifact): TaskRuntime | undefined => {
    const live = client.boot?.taskRuns[a.id];
    const base = live ?? runtimeFromLatestRun(a.content);
    return base ? { ...base, approvalCount: undefined } : undefined;
  };

  const presented = (a: TaskArtifact) =>
    taskPresentation(
      a.content,
      actors.get(a.content.assigneeId ?? "")?.kind === "human",
      effectiveRuntime(a),
    );

  const overview = taskOverviewModel(
    state,
    client.boot!.principalId,
    effectiveOptions,
    today,
    nowIso,
    client.boot!.taskRuns,
  );

  const sections = overview.activeSections;
  const activeFlatTasks = sections.flatMap((s) => s.tasks);
  const archiveVisibleTasks =
    options.status === "open" || options.status === "all"
      ? [
          ...(showSnoozed ? overview.snoozedTasks : []),
          ...(showCompleted ? overview.completedTasks : []),
          ...(showCancelled ? overview.cancelledTasks : []),
        ]
      : [];
  const allCandidateTasks = [
    ...activeFlatTasks,
    ...overview.snoozedTasks,
    ...overview.completedTasks,
    ...overview.cancelledTasks,
  ];
  const orderedNavigableTasks = [...activeFlatTasks, ...archiveVisibleTasks];

  const activeTask: TaskArtifact | null =
    (selectedTaskId &&
      (allCandidateTasks.find((a) => a.id === selectedTaskId) ||
        state.artifacts.find(
          (a): a is TaskArtifact =>
            a.id === selectedTaskId && a.content.kind === "task",
        ))) ||
    orderedNavigableTasks[0] ||
    allCandidateTasks[0] ||
    null;

  const memberProjects = state.projects.filter(
    (p) => p.members.includes(client.boot!.principalId) && !p.deletedAt,
  );
  const personalInbox = memberProjects.find(
    (p) =>
      p.kind === "inbox" &&
      p.ownerPrincipalId === client.boot!.principalId &&
      !p.archivedAt,
  );
  const personalDesk = memberProjects.find(
    (p) =>
      p.kind === "desk" &&
      p.ownerPrincipalId === client.boot!.principalId &&
      !p.archivedAt,
  );
  const defaultQuickProject = personalInbox ?? personalDesk ?? null;
  const realQuickProjects = memberProjects.filter(
    (p) => !p.archivedAt && (!p.kind || p.kind === "project"),
  );
  const quickProjects = [
    ...(defaultQuickProject ? [defaultQuickProject] : []),
    ...realQuickProjects,
  ];
  const rememberedQuickProjectId = effectiveOptions.quickProjectId ?? "";
  const resolvedQuickProjectId =
    (lockedProjectId &&
    quickProjects.some((p) => p.id === lockedProjectId)
      ? lockedProjectId
      : effectiveOptions.projectId &&
          quickProjects.some((p) => p.id === effectiveOptions.projectId)
        ? effectiveOptions.projectId
        : rememberedQuickProjectId &&
            quickProjects.some((p) => p.id === rememberedQuickProjectId)
          ? rememberedQuickProjectId
          : (defaultQuickProject?.id ?? quickProjects[0]?.id)) ?? "";
  const quickProject = quickProjects.find(
    (p) => p.id === resolvedQuickProjectId,
  );
  const quickAgentActor = state.actants.find(
    (a) => isBuiltinMorphzAgent(a.id) && quickProject?.members.includes(a.principalId),
  );
  const quickCollaborators = client.collaborators.filter((c) =>
    isCollaboratorAssignableToProject(c, quickProject),
  );
  const isQuickAgentMode = quickAssignee !== "me" && quickAssignee !== "";

  async function createQuickTask() {
    const title = quickTitle.trim();
    if (!title || quickBusy || !resolvedQuickProjectId || !client.online) return;
    setQuickBusy(true);
    setError("");
    const targetAssigneeId =
      quickAssignee === ""
        ? ""
        : !isQuickAgentMode
          ? client.boot!.actantId
          : quickCollaborators.some((c) => c.actantId === quickAssignee)
            ? quickAssignee
            : (quickAgentActor?.id ?? client.boot!.actantId);
    try {
      await client.execute({
        type: "create-artifact",
        projectId: resolvedQuickProjectId,
        title,
        content: {
          kind: "task",
          description: "",
          assigneeId: targetAssigneeId || null,
          model: null,
          reasoningEffort: null,
          priority: "normal",
          assignment: "proposed",
          execution: "planned",
          delivery: "none",
          dueDate: null,
          scheduledFor: quickSchedule || null,
          snoozeUntil: null,
          notBefore: null,
          everySeconds: null,
          runRequested: 0,
          dependsOnIds: [],
          watchSourceIds: [],
          resultIds: [],
        },
      });
      setQuickTitle("");
      setQuickSchedule("");
      requestAnimationFrame(() => quickInputRef.current?.focus());
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("tasks.list.quickCreateFailed"),
      );
    } finally {
      setQuickBusy(false);
    }
  }

  async function complete(
    id: string,
    revision: number,
    completed: boolean,
    title: string,
  ) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setOptimisticTaskPatch(id, {
      execution: completed ? "completed" : "planned",
    });
    try {
      await client.execute({
        type: "set-task-completed",
        taskId: id,
        expectedRevision: revision,
        completed,
      });
      setUndo({ id, revision: revision + 1, completed, title });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("tasks.common.operationUnconfirmedRetry"),
      );
    } finally {
      setOptimisticTaskPatch(id, null);
      pending.current = false;
      setBusy(false);
    }
  }

  async function quickStartAgentTask(a: TaskArtifact) {
    if (pending.current || !client.online) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await client.execute({
        type: "request-task-run",
        taskId: a.id,
        expectedRevision: a.revision,
      });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("tasks.list.quickStartFailed"),
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function commitReorder(
    _sectionKey: string,
    sectionTaskIds: string[],
    fromIndex: number,
    toIndex: number,
    movedTask: { id: string; title: string },
  ): Promise<boolean> {
    if (reorderPendingRef.current || !client.online) return false;
    const baseOrder = orderedTasks(state).map((task) => task.id);
    const plan = computeSectionReorder(
      baseOrder,
      sectionTaskIds,
      fromIndex,
      toIndex,
    );
    if (!plan) return false;
    if (plan.affectedTaskIds.length > MAX_TASK_REORDER_SELECTION) {
      setError(t("tasks.list.reorderRangeTooLarge"));
      return false;
    }
    const baseRevision = rawState.taskOrderRevision;
    const currentIdentityKey = identityKey;
    reorderPendingRef.current = true;
    setReorderPending(true);
    setError("");
    setOptimisticOrder({
      taskOrder: plan.nextTaskOrder,
      baseRevision,
      identityKey: currentIdentityKey,
    });
    setReorderAnnouncement(
      t("tasks.list.reorderedStatus", {
        title: movedTask.title,
        position: toIndex + 1,
        total: sectionTaskIds.length,
      }),
    );
    try {
      await client.execute({
        type: "reorder-tasks",
        taskIds: plan.affectedTaskIds,
        expectedOrderRevision: baseRevision,
      });
      return true;
    } catch (cause) {
      setOptimisticOrder(null);
      setError(
        cause instanceof Error
          ? cause.message
          : t("tasks.list.reorderFailed"),
      );
      return false;
    } finally {
      reorderPendingRef.current = false;
      setReorderPending(false);
    }
  }

  const dragReorder = useTaskDragReorder({
    scrollPaneRef: streamPaneRef,
    enabled: client.online && !reorderPending,
    onCommitReorder: commitReorder,
    onCancelAnnounce: (title) =>
      setReorderAnnouncement(t("tasks.list.reorderCancelled", { title })),
  });

  function handleContainerKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    const target = e.target as HTMLElement | null;
    if (
      target?.closest("input, textarea, select, [contenteditable='true']")
    ) {
      return;
    }
    if (e.key === "Escape" && mobileDetail) {
      e.preventDefault();
      setMobileDetail(false);
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) {
      return;
    }
    if (
      (e.key === "j" || e.key === "ArrowDown") &&
      orderedNavigableTasks.length > 0
    ) {
      e.preventDefault();
      const idx = orderedNavigableTasks.findIndex(
        (t) => t.id === activeTask?.id,
      );
      const next =
        orderedNavigableTasks[Math.min(idx + 1, orderedNavigableTasks.length - 1)] ??
        orderedNavigableTasks[0]!;
      setSelectedTaskId(next.id);
      return;
    }
    if (
      (e.key === "k" || e.key === "ArrowUp") &&
      orderedNavigableTasks.length > 0
    ) {
      e.preventDefault();
      const idx = orderedNavigableTasks.findIndex(
        (t) => t.id === activeTask?.id,
      );
      const prev =
        orderedNavigableTasks[Math.max(idx - 1, 0)] ??
        orderedNavigableTasks[0]!;
      setSelectedTaskId(prev.id);
    }
  }

  const filterProjects = [
    ...(defaultQuickProject ? [defaultQuickProject] : []),
    ...memberProjects.filter((p) => !p.kind || p.kind === "project"),
  ];
  const currentProjectId = lockedProjectId
    ? lockedProjectId
    : filterProjects.some((p) => p.id === options.projectId)
      ? options.projectId!
      : "";
  const hasSecondaryFilters =
    options.status !== "open" || (!lockedProjectId && Boolean(currentProjectId));

  const focusSelect = (
    <Select
      aria-label={t("tasks.list.ownerFilterAria")}
      value={focus}
      onChange={(e) => {
        const nextFocus = e.target.value as TaskFocus;
        onOptions({
          ...options,
          focus: nextFocus,
          owner: nextFocus === "overview" ? "all" : nextFocus,
        });
      }}
    >
      {(Object.entries(taskFocusLabels) as Array<[TaskFocus, string]>).map(
        ([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ),
      )}
    </Select>
  );

  const statusSelect = (
    <Select
      aria-label={t("tasks.list.statusFilterAria")}
      value={options.status}
      onChange={(e) =>
        onOptions({
          ...options,
          status: e.target.value as TaskListOptions["status"],
        })
      }
    >
      {Object.entries(taskStates).map(([k, v]) => (
        <option key={k} value={k}>
          {v}
        </option>
      ))}
    </Select>
  );

  const projectSelect = (
    <Select
      aria-label={t("tasks.list.projectFilterAria")}
      value={currentProjectId}
      onChange={(e) => onOptions({ ...options, projectId: e.target.value })}
    >
      <option value="">{t("tasks.list.allProjects")}</option>
      {filterProjects.map((p) => (
        <option key={p.id} value={p.id}>
          {taskProjectLabel(p)}
        </option>
      ))}
    </Select>
  );

  const search = (
    <CollectionSearch
      size="compact"
      className="task-search"
      label={t("tasks.list.searchLabel")}
      clearLabel={t("tasks.list.clearSearchLabel")}
      maxLength={200}
      value={options.query}
      onChange={(query) => onOptions({ ...options, query })}
    />
  );

  function renderTaskStatusGlyph(a: TaskArtifact) {
    const task = a.content;
    const actor = actors.get(task.assigneeId ?? "");
    const own =
      actor?.kind === "human" && task.assigneeId === client.boot!.actantId;
    const progress = presented(a);
    const done = progress.state === "completed";
    const ended = done || progress.state === "cancelled";
    const readyForReview = !ended && task.delivery === "ready" && !own;
    const isBuiltinAgent = isBuiltinMorphzAgent(task.assigneeId ?? "");
    const activeAgentRunning = isBuiltinAgent && progress.state === "active";
    const isLiveRow =
      !ended &&
      isBuiltinAgent &&
      (progress.state === "active" ||
        progress.label === "正在确认执行安排" ||
        progress.label === "已排队");
    if (readyForReview) return <CircleDot aria-hidden="true" />;
    if (progress.state === "completed") return <CircleCheck aria-hidden="true" />;
    if (progress.state === "cancelled") return <Ban aria-hidden="true" />;
    if (isLiveRow) return <RunningActivityIcon />;
    if (progress.state === "waiting") return <Clock3 aria-hidden="true" />;
    if (activeAgentRunning) return <CircleDot aria-hidden="true" />;
    return <Circle aria-hidden="true" />;
  }

  function renderTaskRow(
    a: TaskArtifact,
    dragContext?: {
      sectionKey: string;
      index: number;
      sectionTaskIds: readonly string[];
      reorderable: boolean;
    },
  ) {
    const task = a.content;
    const actor = actors.get(task.assigneeId ?? "");
    const taskCollaborator = !actor
      ? client.collaborators.find((c) => c.actantId === task.assigneeId)
      : undefined;
    const own =
      actor?.kind === "human" && task.assigneeId === client.boot!.actantId;
    const isAgentOrCollaborator =
      actor?.kind === "agent" ||
      isCollaboratorActantId(task.assigneeId ?? "");
    const progress = presented(a);
    const done = progress.state === "completed";
    const ended = done || progress.state === "cancelled";
    const readyForReview = !ended && task.delivery === "ready" && !own;
    const humanDecision =
      !ended && isTaskNeedsDecision(a, client.boot!.principalId, actors);
    const isBuiltinAgent = isBuiltinMorphzAgent(task.assigneeId ?? "");
    const activeAgentRunning = isBuiltinAgent && progress.state === "active";
    const isLiveRow =
      !ended &&
      isBuiltinAgent &&
      (progress.state === "active" ||
        progress.label === "正在确认执行安排" ||
        progress.label === "已排队");
    const canComplete =
      (own || isAgentOrCollaborator) &&
      !isLiveRow &&
      task.execution !== "cancelled" &&
      client.boot!.capabilities.taskCompletion;
    const dateLabel = task.dueDate ?? task.scheduledFor ?? null;
    const dateOverdue = !ended && isDueOverdue(task.dueDate, today);
    const hasScheduleMeta =
      !own && !ended && Boolean(task.notBefore || task.everySeconds);
    const isSelected = activeTask?.id === a.id;
    const rowError = runtimeErrors[a.id];

    const showStatusBadge =
      readyForReview ||
      humanDecision ||
      progress.state === "active" ||
      progress.state === "waiting" ||
      progress.label === "已运行 · 待确认" ||
      progress.label === "执行失败";

    return (
      <li
        className="task-row task-stream-item"
        key={a.id}
        data-selected={isSelected}
        data-completed={done}
        data-status={progress.state}
        data-delivery={task.delivery}
        data-task-id={a.id}
        {...(dragContext
          ? dragReorder.getRowProps(
              dragContext.sectionKey,
              a.id,
              a.title,
              dragContext.index,
              dragContext.sectionTaskIds,
              dragContext.reorderable,
            )
          : {})}
      >
        {readyForReview ? (
          <span
            className="task-status-icon task-review-icon"
            title={t("tasks.status.readyForReview")}
          >
            <CircleDot aria-hidden="true" />
          </span>
        ) : canComplete && !humanDecision ? (
          <Button
            unstyled
            type="button"
            className="task-toggle"
            role="checkbox"
            aria-checked={done}
            aria-label={
              done
                ? t("tasks.list.reopenAria", { title: a.title })
                : t("tasks.list.completeAria", { title: a.title })
            }
            disabled={busy || !client.online}
            onClick={() => void complete(a.id, a.revision, !done, a.title)}
          >
            {done ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}
          </Button>
        ) : (
          <span
            className="task-status-icon"
            data-live={isLiveRow ? "true" : undefined}
            title={
              !task.assigneeId && !ended
                ? t("tasks.common.unassigned")
                : translateTaskPresentationLabel(progress.label)
            }
          >
            {progress.state === "completed" ? (
              <CircleCheck aria-hidden="true" />
            ) : progress.state === "cancelled" ? (
              <Ban aria-hidden="true" />
            ) : isLiveRow ? (
              <RunningActivityIcon />
            ) : progress.state === "waiting" ? (
              <Clock3 aria-hidden="true" />
            ) : activeAgentRunning ? (
              <CircleDot aria-hidden="true" />
            ) : (
              <CircleDashed aria-hidden="true" />
            )}
          </span>
        )}

        <Button
          unstyled
          type="button"
          className="task-row-open"
          aria-label={t("tasks.list.openTaskAria", { title: a.title })}
          aria-pressed={isSelected}
          onClick={() => {
            setSelectedTaskId(a.id);
            setMobileDetail(true);
          }}
        >
          <div className="task-stream-main">
            <div className="task-stream-title-row">
              <h3>{a.title}</h3>
              {dateLabel && (
                <time
                  className="task-due tabular-nums"
                  data-overdue={dateOverdue}
                  title={
                    task.dueDate
                      ? t("tasks.list.dueTimeTitle", {
                          value: formatDueLabel(task.dueDate, today),
                        })
                      : t("tasks.list.scheduledDateTitle", {
                          value: task.scheduledFor ?? "",
                        })
                  }
                >
                  {formatDueLabel(dateLabel, today)}
                </time>
              )}
            </div>

            {(showStatusBadge ||
              (!own && (!!task.assigneeId || ended)) ||
              hasScheduleMeta ||
              (task.downstreamBlockingCount ?? 0) > 0 ||
              (task.responseCount ?? 0) > 0 ||
              (projectTitles.get(a.projectId) && state.projects.length > 1) ||
              rowError) && (
              <div className="task-stream-meta">
                {readyForReview ? (
                  <Badge variant="warning">
                    {t("tasks.status.readyForReview")}
                  </Badge>
                ) : humanDecision && own ? (
                  <Badge variant="warning">
                    {t("tasks.list.awaitingReply")}
                  </Badge>
                ) : showStatusBadge ? (
                  <Badge
                    className={isLiveRow ? "task-status-badge-live" : undefined}
                    variant={
                      isLiveRow
                        ? "accent"
                        : progress.label === "执行失败"
                          ? "destructive"
                          : "default"
                    }
                  >
                    {isLiveRow && <RunningActivityIcon />}
                    <span>
                      {translateTaskPresentationLabel(progress.label)}
                    </span>
                  </Badge>
                ) : null}

                {!ended && (task.downstreamBlockingCount ?? 0) > 0 && (
                  <span className="task-blocking-meta tabular-nums">
                    {t("tasks.list.blockingCount", {
                      count: task.downstreamBlockingCount ?? 0,
                    })}
                  </span>
                )}

                {!task.assigneeId && ended && (
                  <span className="task-meta-actor">
                    {t("tasks.common.unassigned")}
                  </span>
                )}
                {!own && (actor || taskCollaborator) && (
                  <span className="task-meta-actor">
                    {actor?.name ?? taskCollaborator?.name}
                  </span>
                )}

                {hasScheduleMeta && (
                  <span className="task-meta-schedule tabular-nums">
                    {task.notBefore
                      ? t("tasks.list.scheduledAt", {
                          time: formatScheduleTimeLabel(task.notBefore, today),
                        })
                      : ""}
                    {task.notBefore && task.everySeconds ? " · " : ""}
                    {task.everySeconds
                      ? formatEverySecondsLabel(task.everySeconds)
                      : ""}
                  </span>
                )}

                {projectTitles.get(a.projectId) && state.projects.length > 1 && (
                  <span className="task-meta-project">
                    {projectTitles.get(a.projectId)}
                  </span>
                )}

                {(task.responseCount ?? 0) > 0 && (
                  <span className="task-response-meta tabular-nums">
                    <MessageSquare aria-hidden="true" />
                    <span>{task.responseCount}</span>
                  </span>
                )}

                {rowError && <span className="text-destructive">{rowError}</span>}
              </div>
            )}
          </div>
        </Button>

        {!ended && (
          <div className="task-row-quick-actions">
            {isBuiltinAgent &&
            !readyForReview &&
            progress.state !== "active" &&
            progress.state !== "waiting" &&
            client.boot?.capabilities.runtime ? (
              <Button
                variant="ghost"
                size="icon-xs"
                title={t("tasks.list.startRunTitle")}
                aria-label={t("tasks.list.startRunAria", { title: a.title })}
                disabled={busy || !client.online}
                onClick={() => void quickStartAgentTask(a)}
              >
                <Play aria-hidden="true" />
              </Button>
            ) : own && !humanDecision ? (
              <Button
                variant="ghost"
                size="xs"
                disabled={busy || edit.busy || !client.online}
                onClick={() =>
                  void edit.save(a, {
                    snoozeUntil: snoozePresetIso("tomorrow"),
                    scheduledFor: nextLocalDay(today),
                  })
                }
              >
                {t("tasks.date.tomorrow")}
              </Button>
            ) : null}
          </div>
        )}
      </li>
    );
  }

  const topbar = (
    <div
      className={
        toolbarTarget
          ? "task-workbench-topbar"
          : "task-workbench-topbar task-workbench-topbar--inline"
      }
    >
      <div
        className="task-owner-tabs"
        role="group"
        aria-label={t("tasks.list.ownerTabsAria")}
      >
        {(Object.entries(taskFocusLabels) as Array<[TaskFocus, string]>).map(
          ([key, label]) => (
            <Button
              variant="ghost"
              size="xs"
              key={key}
              className={focus === key ? activeSegmentClass : undefined}
              aria-pressed={focus === key}
              onClick={() =>
                onOptions({
                  ...options,
                  focus: key,
                  owner: key === "overview" ? "all" : key,
                })
              }
            >
              {label}
            </Button>
          ),
        )}
      </div>

      <div className="task-topbar-right">
        <div className="task-topbar-search-desktop">{search}</div>
        <ComposerOptions
          below
          label={t("tasks.list.filterLabel", {
            focus: taskFocusLabels[focus],
            status: taskStates[options.status],
          })}
          menuLabel={t("tasks.list.filterMenuLabel")}
          triggerIcon={
            <span
              className="task-filter-trigger-inner"
              data-active={hasSecondaryFilters}
            >
              <SlidersHorizontal aria-hidden="true" />
              <span className="task-filter-trigger-label">
                {hasSecondaryFilters
                  ? taskStates[options.status]
                  : t("tasks.list.filter")}
              </span>
            </span>
          }
          options={[]}
          content={() => (
            <div className="task-filter-panel">
              <label className="task-filter-owner-row">
                <span>{t("tasks.list.filterOwner")}</span>
                {focusSelect}
              </label>
              <label>
                <span>{t("tasks.list.filterStatus")}</span>
                {statusSelect}
              </label>
              {!lockedProjectId && (
                <label>
                  <span>{t("tasks.list.filterProject")}</span>
                  {projectSelect}
                </label>
              )}
              <div className="task-filter-search-narrow">{search}</div>
              {(hasSecondaryFilters || focus !== "overview") && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    onOptions({
                      ...options,
                      focus: "overview",
                      owner: "all",
                      status: "open",
                      projectId: lockedProjectId ?? "",
                    })
                  }
                >
                  {t("tasks.list.resetFilters")}
                </Button>
              )}
            </div>
          )}
        />
      </div>
    </div>
  );

  const dragPreview = dragReorder.dragPreview;
  const draggedTask = dragPreview
    ? allCandidateTasks.find((item) => item.id === dragPreview.taskId) ?? null
    : null;
  const draggedTaskDateLabel = draggedTask
    ? draggedTask.content.dueDate ?? draggedTask.content.scheduledFor ?? null
    : null;
  const draggedTaskEnded =
    draggedTask?.content.execution === "completed" ||
    draggedTask?.content.execution === "cancelled";
  const draggedTaskOverdue =
    Boolean(draggedTask) &&
    !draggedTaskEnded &&
    isDueOverdue(draggedTask!.content.dueDate, today);
  const taskDragGhost: AppDragGhostState | null =
    dragPreview && draggedTask
      ? {
          x: dragPreview.x,
          y: dragPreview.y,
          offsetX: dragPreview.offsetX,
          offsetY: dragPreview.offsetY,
          variant: "list-row",
          width: dragPreview.width,
          icon: renderTaskStatusGlyph(draggedTask),
          label: draggedTask.title,
          trailing: draggedTaskDateLabel ? (
            <span
              className="task-due tabular-nums"
              data-overdue={draggedTaskOverdue}
            >
              {formatDueLabel(draggedTaskDateLabel, today)}
            </span>
          ) : undefined,
          subtitle:
            state.projects.length > 1
              ? projectTitles.get(draggedTask.projectId)
              : undefined,
          intent: "reorder-list",
        }
      : null;

  return (
    <section
      ref={listRoot}
      className="task-workbench"
      aria-label={t("tasks.list.aria")}
      aria-busy={reorderPending ? "true" : undefined}
      data-drag-active={dragReorder.isDragging ? "true" : undefined}
      tabIndex={-1}
      onKeyDown={handleContainerKeyDown}
    >
      <AppDragGhost ghost={taskDragGhost} />
      {toolbarTarget ? createPortal(topbar, toolbarTarget) : topbar}

      <div
        className="task-workbench-grid"
        data-mobile-detail={mobileDetail ? "true" : "false"}
      >
      <div ref={streamPaneRef} className="task-stream-pane">
        <div className="task-stream-inner">
          {(error || edit.feedback) && (
            <div className="task-list-error" role="alert">
              <span>{error || edit.feedback}</span>
              {error && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="icon-button"
                  aria-label={t("tasks.list.dismissErrorAria")}
                  onClick={() => setError("")}
                >
                  <X />
                </Button>
              )}
            </div>
          )}

          {undo && (
            <WorkspaceToast
              position="fixed"
              message={
                undo.completed
                  ? t("tasks.list.completedToast", { title: undo.title })
                  : t("tasks.list.reopenedToast", { title: undo.title })
              }
              busy={busy}
              action={{
                label: t("tasks.common.undo"),
                disabled: busy || !client.online,
                title: t("tasks.list.undoStatusTitle"),
                onClick: () =>
                  void complete(
                    undo.id,
                    undo.revision,
                    !undo.completed,
                    undo.title,
                  ),
              }}
              onDismiss={() => setUndo(null)}
            />
          )}

          {quickProjects.length > 0 && (
            <form
              className="task-quick-compose"
              data-expanded={
                quickFocused || quickTitle.trim().length > 0 ? "true" : "false"
              }
              aria-label={t("tasks.list.quickCreateAria")}
              onFocus={() => setQuickFocused(true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setQuickFocused(false);
                }
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void createQuickTask();
              }}
            >
              <div className="task-quick-compose-row">
                <Plus className="task-quick-compose-plus" aria-hidden="true" />
                <Input
                  unstyled
                  ref={quickInputRef}
                  className="task-quick-compose-input"
                  aria-label={t("tasks.list.quickCreateTitleAria")}
                  placeholder={
                    quickAssignee === ""
                      ? t("tasks.list.quickPlaceholderUnassigned")
                      : isQuickAgentMode
                        ? t("tasks.list.quickPlaceholderAgent")
                        : t("tasks.list.quickPlaceholderMine")
                  }
                  maxLength={180}
                  value={quickTitle}
                  disabled={quickBusy || !client.online}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Escape") {
                      event.stopPropagation();
                      event.currentTarget.blur();
                    }
                  }}
                  onChange={(e) => setQuickTitle(e.target.value)}
                />

                <div
                  className="task-compose-role-group"
                  role="group"
                  aria-label={t("tasks.list.quickAssigneeGroupAria")}
                >
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    className={
                      quickAssignee === "me" ? activeSegmentClass : undefined
                    }
                    aria-pressed={quickAssignee === "me"}
                    onClick={() => setQuickAssignee("me")}
                  >
                    <User aria-hidden="true" />
                    <span>{t("tasks.common.me")}</span>
                  </Button>
                  {(quickAgentActor || quickCollaborators.length > 0) && (
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      className={
                        isQuickAgentMode ? activeSegmentClass : undefined
                      }
                      aria-pressed={isQuickAgentMode}
                      onClick={() => {
                        setQuickFocused(true);
                        if (!isQuickAgentMode) {
                          setQuickAssignee(
                            quickAgentActor
                              ? "agent"
                              : quickCollaborators[0]!.actantId,
                          );
                        }
                      }}
                    >
                      <Bot aria-hidden="true" />
                      <span>{t("tasks.common.agent")}</span>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    className={quickAssignee === "" ? activeSegmentClass : undefined}
                    aria-pressed={quickAssignee === ""}
                    onClick={() => setQuickAssignee("")}
                  >
                    <CircleDashed aria-hidden="true" />
                    <span>{t("tasks.common.unassigned")}</span>
                  </Button>
                </div>
              </div>

              {(quickFocused || quickTitle.trim().length > 0) && (
                <div className="task-quick-compose-bar">
                  <div
                    className="task-compose-schedule-group"
                    role="group"
                    aria-label={t("tasks.list.quickScheduleGroupAria")}
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      className={
                        quickSchedule === today ? activeSegmentClass : undefined
                      }
                      aria-pressed={quickSchedule === today}
                      onClick={() =>
                        setQuickSchedule((v) => (v === today ? "" : today))
                      }
                    >
                      <Calendar aria-hidden="true" />
                      <span>{t("tasks.date.today")}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      className={
                        quickSchedule === nextLocalDay(today)
                          ? activeSegmentClass
                          : undefined
                      }
                      aria-pressed={quickSchedule === nextLocalDay(today)}
                      onClick={() =>
                        setQuickSchedule((v) =>
                          v === nextLocalDay(today) ? "" : nextLocalDay(today),
                        )
                      }
                    >
                      <span>{t("tasks.date.tomorrow")}</span>
                    </Button>
                  </div>

                  {isQuickAgentMode && quickCollaborators.length > 0 && (
                    <span className="task-compose-project-wrap">
                      <Select
                        unstyled
                        aria-label={t("tasks.list.quickSelectAgentAria")}
                        className="task-compose-project"
                        value={
                          quickCollaborators.some(
                            (c) => c.actantId === quickAssignee,
                          )
                            ? quickAssignee
                            : "agent"
                        }
                        disabled={quickBusy || !client.online}
                        onChange={(e) => setQuickAssignee(e.target.value)}
                      >
                        {quickAgentActor && (
                          <option value="agent">{quickAgentActor.name}</option>
                        )}
                        {quickCollaborators.map((c) => (
                          <option key={c.id} value={c.actantId}>
                            {c.name}
                          </option>
                        ))}
                      </Select>
                      <ChevronDown
                        className="task-compose-project-chevron"
                        aria-hidden="true"
                      />
                    </span>
                  )}

                  {!lockedProjectId && !options.projectId && quickProjects.length > 1 && (
                    <span className="task-compose-project-wrap">
                      <Select
                        unstyled
                        aria-label={t("tasks.list.quickSelectProjectAria")}
                        className="task-compose-project"
                        value={resolvedQuickProjectId}
                        disabled={quickBusy || !client.online}
                        onChange={(e) =>
                          onOptions({
                            ...options,
                            quickProjectId: e.target.value,
                          })
                        }
                      >
                        {quickProjects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {taskProjectLabel(p)}
                          </option>
                        ))}
                      </Select>
                      <ChevronDown
                        className="task-compose-project-chevron"
                        aria-hidden="true"
                      />
                    </span>
                  )}

                  <Button
                    type="submit"
                    variant="primary"
                    size="xs"
                    className="task-compose-submit"
                    disabled={
                      quickBusy ||
                      !quickTitle.trim() ||
                      !resolvedQuickProjectId ||
                      !client.online
                    }
                  >
                    {quickBusy
                      ? t("tasks.list.creating")
                      : t("tasks.list.create")}
                  </Button>
                </div>
              )}
            </form>
          )}

          {loading ? (
            <div className="task-skeleton-list" role="status" aria-live="polite">
              <span className="sr-only">{t("tasks.list.loadingTasks")}</span>
              {Array.from({ length: 5 }, (_, idx) => (
                <div className="task-skeleton-row" key={idx}>
                  <div className="skeleton-block task-skeleton-dot" />
                  <div className="task-skeleton-lines">
                    <div className="skeleton-line skeleton-line-long" />
                    <div className="skeleton-line skeleton-line-short" />
                  </div>
                </div>
              ))}
            </div>
          ) : sections.length === 0 &&
            overview.snoozedTasks.length === 0 &&
            overview.completedTasks.length === 0 &&
            overview.cancelledTasks.length === 0 ? (
            <EmptyState
              icon={<Inbox />}
              title={
                options.query || hasSecondaryFilters
                  ? t("tasks.list.emptyFiltered")
                  : focus === "mine"
                    ? t("tasks.list.emptyMine")
                    : focus === "agent"
                      ? t("tasks.list.emptyAgent")
                      : focus === "unassigned"
                        ? client.tasksHasMore
                          ? t("tasks.list.emptyUnassignedLoaded")
                          : t("tasks.list.emptyUnassigned")
                        : t("tasks.list.emptyAll")
              }
              description={
                client.tasksHasMore
                  ? t("tasks.list.emptyDescHasMore")
                  : t("tasks.list.emptyDescDefault")
              }
            />
          ) : (
            <div className="task-stream-sections">
              {sections.map((section) => {
                const sectionReorderable =
                  section.id !== "filtered" ||
                  (options.status !== "completed" &&
                    options.status !== "cancelled");
                const sectionKey = `section:${section.id}:${section.label}`;
                const sectionTaskIds = section.tasks.map((task) => task.id);
                return (
                  <section
                    className="task-stream-section"
                    key={section.label}
                    aria-label={section.label}
                    data-section-id={section.id}
                  >
                    <h2
                      className="task-section-heading"
                      data-section-tone={section.id}
                    >
                      <span>{section.label}</span>
                      <small className="tabular-nums">
                        {section.tasks.length}
                      </small>
                    </h2>
                    <ul
                      className="task-stream-list"
                      {...dragReorder.getListProps(sectionKey, sectionTaskIds)}
                    >
                      {section.tasks.map((a, index) =>
                        renderTaskRow(a, {
                          sectionKey,
                          index,
                          sectionTaskIds,
                          reorderable: sectionReorderable,
                        }),
                      )}
                    </ul>
                  </section>
                );
              })}

              {sections.length === 0 &&
                (options.status === "open" || options.status === "all") && (
                  <p className="task-stream-quiet-note">
                    {t("tasks.list.noActiveTasks")}
                  </p>
                )}
            </div>
          )}

          {(options.status === "open" || options.status === "all") &&
            (overview.snoozedTasks.length > 0 ||
              overview.completedTasks.length > 0 ||
              overview.cancelledTasks.length > 0) && (
              <div className="task-archive-bar">
                {overview.snoozedTasks.length > 0 && (
                  <section
                    className="task-folded-drawer"
                    aria-label={t("tasks.list.snoozedDrawerAria")}
                    data-task-group="已延后"
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      className="task-drawer-toggle"
                      aria-expanded={showSnoozed}
                      onClick={() =>
                        setDrawerOverrides((prev) => ({
                          ...(prev.status === options.status
                            ? prev
                            : { status: options.status }),
                          snoozed: !showSnoozed,
                        }))
                      }
                    >
                      <ChevronRight aria-hidden="true" />
                      <span>{t("tasks.list.snoozed")}</span>
                      <small className="tabular-nums">
                        {overview.snoozedTasks.length}
                      </small>
                    </Button>
                    {showSnoozed && (() => {
                      const snoozedKey = "drawer:snoozed";
                      const snoozedIds = overview.snoozedTasks.map(
                        (task) => task.id,
                      );
                      return (
                        <ul
                          className="task-drawer-list"
                          {...dragReorder.getListProps(snoozedKey, snoozedIds)}
                        >
                          {overview.snoozedTasks.map((a, index) =>
                            renderTaskRow(a, {
                              sectionKey: snoozedKey,
                              index,
                              sectionTaskIds: snoozedIds,
                              reorderable: true,
                            }),
                          )}
                        </ul>
                      );
                    })()}
                  </section>
                )}

                {overview.completedTasks.length > 0 && (
                  <section
                    className="task-folded-drawer"
                    aria-label={t("tasks.list.completedDrawerAria")}
                    data-task-group="已完成"
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      className="task-drawer-toggle"
                      aria-expanded={showCompleted}
                      onClick={() =>
                        setDrawerOverrides((prev) => ({
                          ...(prev.status === options.status
                            ? prev
                            : { status: options.status }),
                          completed: !showCompleted,
                        }))
                      }
                    >
                      <ChevronRight aria-hidden="true" />
                      <span>{t("tasks.status.completed")}</span>
                      <small className="tabular-nums">
                        {overview.completedTasks.length}
                      </small>
                    </Button>
                    {showCompleted && (
                      <ul className="task-drawer-list">
                        {overview.completedTasks.map((a) => renderTaskRow(a))}
                      </ul>
                    )}
                  </section>
                )}

                {overview.cancelledTasks.length > 0 && (
                  <section
                    className="task-folded-drawer"
                    aria-label={t("tasks.list.cancelledDrawerAria")}
                    data-task-group="已取消"
                  >
                    <Button
                      variant="ghost"
                      size="xs"
                      className="task-drawer-toggle"
                      aria-expanded={showCancelled}
                      onClick={() =>
                        setDrawerOverrides((prev) => ({
                          ...(prev.status === options.status
                            ? prev
                            : { status: options.status }),
                          cancelled: !showCancelled,
                        }))
                      }
                    >
                      <ChevronRight aria-hidden="true" />
                      <span>{t("tasks.status.cancelled")}</span>
                      <small className="tabular-nums">
                        {overview.cancelledTasks.length}
                      </small>
                    </Button>
                    {showCancelled && (
                      <ul className="task-drawer-list">
                        {overview.cancelledTasks.map((a) => renderTaskRow(a))}
                      </ul>
                    )}
                  </section>
                )}
              </div>
            )}

          {client.tasksHasMore && client.online && (
            <div className="task-load-more">
              <Button
                variant="secondary"
                size="sm"
                disabled={loadingMore}
                onClick={() => {
                  setLoadingMore(true);
                  void client
                    .loadMoreTasks()
                    .finally(() => setLoadingMore(false));
                }}
              >
                {loadingMore
                  ? t("tasks.list.loadingMore")
                  : t("tasks.list.loadMore")}
              </Button>
            </div>
          )}
          <p
            className="sr-only"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {reorderAnnouncement}
          </p>
        </div>
      </div>

      <div className="task-detail-pane">
        {activeTask ? (
          <TaskInspectorPanel
            task={activeTask}
            state={state}
            client={client}
            skipRuntimeRead={runtimeTasks.some((t) => t.id === activeTask.id)}
            onClose={() => {
              setMobileDetail(false);
              setSelectedTaskId(null);
            }}
            onOpenHistory={(id) => onOpen(id)}
            onOpenArtifact={(id) => onOpen(id)}
            onOpenConversation={onOpenConversation}
            onSelectTask={(id) => {
              setSelectedTaskId(id);
              setMobileDetail(true);
            }}
          />
        ) : (
          <div className="task-detail-empty">
            <EmptyState
              icon={<Inbox />}
              title={t("tasks.list.detailEmptyTitle")}
              description={t("tasks.list.detailEmptyDesc")}
            />
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
