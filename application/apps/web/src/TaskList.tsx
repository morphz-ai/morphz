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
  type TaskContent,
  type Workspace,
} from "../../../packages/core/src/model.js";
import {
  taskPresentation,
  type TaskRuntime,
} from "../../../packages/core/src/task-runtime.js";
import type { WorkspaceClient } from "./client.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { RunningActivityIcon } from "./RunningActivityIcon.js";
import { useTaskArrangement } from "./TaskArrangement.js";
import { TaskInspectorPanel } from "./TaskInspectorPanel.js";
import { WorkspaceToast } from "./WorkspaceNotice.js";
import {
  formatDueLabel,
  formatEverySecondsLabel,
  formatScheduleTimeLabel,
  isDueOverdue,
  isTaskNeedsDecision,
  localDay,
  nextLocalDay,
  snoozePresetIso,
  taskFocusLabels,
  taskGroups,
  taskProjectLabel,
  taskStates,
  taskOverviewModel,
  type TaskArtifact,
  type TaskFocus,
  type TaskListOptions,
} from "./task-list.js";
import { useObservedRead } from "./useObservedRead.js";
import {
  isBuiltinMorphzAgent,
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
    optimisticTasks.size === 0
      ? rawState
      : {
          ...rawState,
          artifacts: rawState.artifacts.map((artifact) => {
            const patch = optimisticTasks.get(artifact.id);
            if (!patch || artifact.content.kind !== "task") return artifact;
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
              cause instanceof Error ? cause.message : "无法读取执行状态。";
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
      setError(e instanceof Error ? e.message : "快速创建事项失败。");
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
      setError(cause instanceof Error ? cause.message : "操作未确认，请重试。");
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
      setError(e instanceof Error ? e.message : "未能开始执行。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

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
      aria-label="事项负责人筛选"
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
      aria-label="事项状态筛选"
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
      aria-label="事项项目筛选"
      value={currentProjectId}
      onChange={(e) => onOptions({ ...options, projectId: e.target.value })}
    >
      <option value="">全部项目</option>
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
      label="搜索事项"
      clearLabel="清除事项搜索"
      maxLength={200}
      value={options.query}
      onChange={(query) => onOptions({ ...options, query })}
    />
  );

  function renderTaskRow(a: TaskArtifact) {
    const task = a.content;
    const actor = actors.get(task.assigneeId ?? "");
    const taskCollaborator = !actor
      ? client.collaborators.find((c) => c.actantId === task.assigneeId)
      : undefined;
    const own =
      actor?.kind === "human" && task.assigneeId === client.boot!.actantId;
    const progress = presented(a);
    const done = progress.state === "completed";
    const ended = done || progress.state === "cancelled";
    const canComplete =
      own &&
      task.execution !== "cancelled" &&
      client.boot!.capabilities.taskCompletion;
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
      >
        {readyForReview ? (
          <span className="task-status-icon task-review-icon" title="待验收">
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
              done ? `重新打开：${a.title}` : `标记完成：${a.title}`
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
            title={!task.assigneeId && !ended ? "未指派" : progress.label}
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
          aria-label={`打开事项：${a.title}`}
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
                      ? `截止时间：${formatDueLabel(task.dueDate, today)}`
                      : `计划日期：${task.scheduledFor}`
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
                  <Badge variant="warning">待验收</Badge>
                ) : humanDecision && own ? (
                  <Badge variant="warning">待回复</Badge>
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
                    <span>{progress.label}</span>
                  </Badge>
                ) : null}

                {!ended && (task.downstreamBlockingCount ?? 0) > 0 && (
                  <span className="task-blocking-meta tabular-nums">
                    阻塞 {task.downstreamBlockingCount} 项
                  </span>
                )}

                {!task.assigneeId && ended && (
                  <span className="task-meta-actor">未指派</span>
                )}
                {!own && (actor || taskCollaborator) && (
                  <span className="task-meta-actor">
                    {actor?.name ?? taskCollaborator?.name}
                  </span>
                )}

                {hasScheduleMeta && (
                  <span className="task-meta-schedule tabular-nums">
                    {task.notBefore
                      ? `定时 ${formatScheduleTimeLabel(task.notBefore, today)}`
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
                title="开始执行"
                aria-label={`开始执行：${a.title}`}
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
                明天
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
        aria-label="事项负责人"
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
          label={`筛选事项：${taskFocusLabels[focus]} · ${taskStates[options.status]}`}
          menuLabel="筛选事项"
          triggerIcon={
            <span
              className="task-filter-trigger-inner"
              data-active={hasSecondaryFilters}
            >
              <SlidersHorizontal aria-hidden="true" />
              <span className="task-filter-trigger-label">
                {hasSecondaryFilters ? taskStates[options.status] : "筛选"}
              </span>
            </span>
          }
          options={[]}
          content={() => (
            <div className="task-filter-panel">
              <label className="task-filter-owner-row">
                <span>负责人</span>
                {focusSelect}
              </label>
              <label>
                <span>状态</span>
                {statusSelect}
              </label>
              {!lockedProjectId && (
                <label>
                  <span>项目</span>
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
                  恢复默认视图
                </Button>
              )}
            </div>
          )}
        />
      </div>
    </div>
  );

  return (
    <section
      ref={listRoot}
      className="task-workbench"
      aria-label="事项列表"
      tabIndex={-1}
      onKeyDown={handleContainerKeyDown}
    >
      {toolbarTarget ? createPortal(topbar, toolbarTarget) : topbar}

      <div
        className="task-workbench-grid"
        data-mobile-detail={mobileDetail ? "true" : "false"}
      >
      <div className="task-stream-pane">
        <div className="task-stream-inner">
          {(error || edit.feedback) && (
            <div className="task-list-error" role="alert">
              <span>{error || edit.feedback}</span>
              {error && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="icon-button"
                  aria-label="关闭错误提示"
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
              message={`${undo.completed ? "已完成" : "已重新打开"}：${undo.title}`}
              busy={busy}
              action={{
                label: "撤销",
                disabled: busy || !client.online,
                title: "撤销事项状态，不会撤回已产生的后续执行或结果",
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
              aria-label="快速新建事项"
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
                  aria-label="快速新建事项标题"
                  placeholder={
                    quickAssignee === ""
                      ? "新建未指派事项…"
                      : isQuickAgentMode
                        ? "新建事项，指派给智能体…"
                        : "新建我的事项…"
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
                  aria-label="快捷指派对象"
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
                    <span>我</span>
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
                      <span>智能体</span>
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
                    <span>未指派</span>
                  </Button>
                </div>
              </div>

              {(quickFocused || quickTitle.trim().length > 0) && (
                <div className="task-quick-compose-bar">
                  <div
                    className="task-compose-schedule-group"
                    role="group"
                    aria-label="快捷计划日期"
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
                      <span>今天</span>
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
                      <span>明天</span>
                    </Button>
                  </div>

                  {isQuickAgentMode && quickCollaborators.length > 0 && (
                    <span className="task-compose-project-wrap">
                      <Select
                        unstyled
                        aria-label="选择执行智能体"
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
                        aria-label="快速新建归属项目"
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
                    {quickBusy ? "创建中…" : "创建"}
                  </Button>
                </div>
              )}
            </form>
          )}

          {loading ? (
            <div className="task-skeleton-list" role="status" aria-live="polite">
              <span className="sr-only">正在读取事项…</span>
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
                  ? "没有符合条件的事项"
                  : focus === "mine"
                    ? "你名下暂无待办事项"
                    : focus === "agent"
                      ? "智能体当前没有进行中的事项"
                      : focus === "unassigned"
                        ? client.tasksHasMore ? "已加载的事项中没有未指派事项" : "暂无未指派事项"
                        : "工作台清空了"
              }
              description={client.tasksHasMore ? "仍有事项尚未加载，可在下方加载更多。" : "在上方新建事项，可选择负责人或暂不指派。"}
            />
          ) : (
            <div className="task-stream-sections">
              {sections.map((section) => (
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
                    <small className="tabular-nums">{section.tasks.length}</small>
                  </h2>
                  <ul className="task-stream-list">
                    {section.tasks.map((a) => renderTaskRow(a))}
                  </ul>
                </section>
              ))}

              {sections.length === 0 &&
                (options.status === "open" || options.status === "all") && (
                  <p className="task-stream-quiet-note">暂无进行中事项</p>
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
                    aria-label="已延后事项"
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
                      <span>已延后</span>
                      <small className="tabular-nums">
                        {overview.snoozedTasks.length}
                      </small>
                    </Button>
                    {showSnoozed && (
                      <ul className="task-drawer-list">
                        {overview.snoozedTasks.map((a) => renderTaskRow(a))}
                      </ul>
                    )}
                  </section>
                )}

                {overview.completedTasks.length > 0 && (
                  <section
                    className="task-folded-drawer"
                    aria-label="已完成事项"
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
                      <span>已完成</span>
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
                    aria-label="已取消事项"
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
                      <span>已取消</span>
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
                {loadingMore ? "加载中…" : "加载更多事项"}
              </Button>
            </div>
          )}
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
              title="选择一项以查看详情"
              description="可编辑内容、调整安排或查看动态。"
            />
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
