import type {
  Artifact,
  TaskContent,
  Workspace,
} from "../../../packages/core/src/model.js";
import { orderedTasks } from "../../../packages/core/src/model.js";
import {
  taskPresentation,
  type TaskRuntime,
} from "../../../packages/core/src/task-runtime.js";
import { getLocale, t } from "./i18n/index.js";
import { formatShortDate } from "./i18n/format.js";

export type TaskArtifact = Artifact & { content: TaskContent };
function cmpIsoDesc(a: string, b: string) {
  return a === b ? 0 : b > a ? 1 : -1;
}
function byRecentDesc(
  a: TaskArtifact,
  b: TaskArtifact,
  order: Map<string, number>,
) {
  return (
    cmpIsoDesc(a.updatedAt, b.updatedAt) ||
    cmpIsoDesc(a.createdAt, b.createdAt) ||
    (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0) ||
    cmpIsoDesc(a.id, b.id)
  );
}
const TASK_OWNER_KEYS = ["mine", "agent", "unassigned", "all"] as const;
export type TaskOwner = (typeof TASK_OWNER_KEYS)[number];
export function getTaskOwners(): Record<TaskOwner, string> {
  return {
    mine: t("tasks.owner.mine"),
    agent: t("tasks.owner.agent"),
    unassigned: t("tasks.owner.unassigned"),
    all: t("tasks.owner.all"),
  };
}
const TASK_FOCUS_KEYS = ["overview", "mine", "agent", "unassigned"] as const;
export type TaskFocus = (typeof TASK_FOCUS_KEYS)[number];
export function getTaskFocusLabels(): Record<TaskFocus, string> {
  return {
    overview: t("tasks.focus.overview"),
    mine: t("tasks.focus.mine"),
    agent: t("tasks.focus.agent"),
    unassigned: t("tasks.focus.unassigned"),
  };
}
const TASK_STATE_KEYS = [
  "open",
  "active",
  "waiting",
  "completed",
  "cancelled",
  "all",
] as const;
export type TaskState = (typeof TASK_STATE_KEYS)[number];
export function getTaskStates(): Record<TaskState, string> {
  return {
    open: t("tasks.state.open"),
    active: t("tasks.state.active"),
    waiting: t("tasks.state.waiting"),
    completed: t("tasks.state.completed"),
    cancelled: t("tasks.state.cancelled"),
    all: t("tasks.state.all"),
  };
}
export type TaskListOptions = {
  owner: TaskOwner;
  status: TaskState;
  query: string;
  view?: "list" | "board";
  projectId?: string;
  quickProjectId?: string;
  focus?: TaskFocus;
  includeSnoozed?: boolean;
  includeCompleted?: boolean;
};
export function taskProjectLabel(project: {
  kind?: string;
  title: string;
}): string {
  if (project.kind === "inbox" || project.kind === "desk")
    return t("tasks.common.noProject");
  return project.title;
}
export const defaultTaskList: TaskListOptions = {
  owner: "mine",
  status: "open",
  query: "",
  view: "list",
  projectId: "",
};
export function localDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function nextLocalDay(day: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!parts) return localDay(new Date(Date.now() + 86400000));
  const date = new Date(
    Number(parts[1]),
    Number(parts[2]) - 1,
    Number(parts[3]) + 1,
  );
  return localDay(date);
}
export function isIsoDateTime(value: string): boolean {
  return value.includes("T") && !Number.isNaN(Date.parse(value));
}
export function dueDateDay(value: string): string {
  return isIsoDateTime(value) ? localDay(new Date(value)) : value;
}
export function dueDateTimePart(value: string): string {
  if (!isIsoDateTime(value)) return "";
  const d = new Date(value);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function composeDueDateValue(day: string, time: string): string | null {
  if (!day) return null;
  if (!time) return day;
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  if (!dayMatch || !timeMatch) return day;
  const dt = new Date(
    Number(dayMatch[1]),
    Number(dayMatch[2]) - 1,
    Number(dayMatch[3]),
    Number(timeMatch[1]),
    Number(timeMatch[2]),
    Number(timeMatch[3] ?? "0"),
    0,
  );
  return Number.isNaN(dt.getTime()) ? day : dt.toISOString();
}
export function isDueOverdue(
  dueDate: string | null | undefined,
  today: string,
  nowMs = Date.now(),
): boolean {
  if (!dueDate) return false;
  if (isIsoDateTime(dueDate)) return Date.parse(dueDate) < nowMs;
  return dueDate < today;
}
export function isDueTodayOrBefore(
  dueDate: string | null | undefined,
  today: string,
  nowMs = Date.now(),
): boolean {
  if (!dueDate) return false;
  if (isIsoDateTime(dueDate))
    return Date.parse(dueDate) <= nowMs || dueDateDay(dueDate) <= today;
  return dueDate <= today;
}
function formatShortDay(day: string, today: string): string {
  if (day === today) return t("tasks.date.today");
  if (day === nextLocalDay(today)) return t("tasks.date.tomorrow");
  if (day.slice(0, 4) === today.slice(0, 4)) {
    const month = Number(day.slice(5, 7));
    const date = Number(day.slice(8));
    if (getLocale() === "en") {
      return formatShortDate(
        new Date(Number(day.slice(0, 4)), month - 1, date),
        { month: "short", day: "numeric" },
      );
    }
    return t("tasks.date.monthDay", { month, day: date });
  }
  return day;
}
export function formatDueLabel(value: string, today: string): string {
  const dayLabel = formatShortDay(dueDateDay(value), today);
  const time = dueDateTimePart(value);
  return time ? `${dayLabel} ${time}` : dayLabel;
}
export function formatScheduleTimeLabel(iso: string, today: string): string {
  if (!isIsoDateTime(iso)) return formatShortDay(iso, today);
  const d = new Date(iso);
  const dayLabel = formatShortDay(localDay(d), today);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${dayLabel} ${hhmm}`;
}
export function formatEverySecondsLabel(seconds: number | null): string {
  if (seconds == null) return "";
  if (seconds === 900) return t("tasks.every.15m");
  if (seconds === 3600) return t("tasks.every.hourly");
  if (seconds === 86400) return t("tasks.every.daily");
  if (seconds === 604800) return t("tasks.every.weekly");
  if (seconds % 3600 === 0)
    return t("tasks.every.hours", { count: seconds / 3600 });
  if (seconds % 60 === 0)
    return t("tasks.every.minutes", { count: seconds / 60 });
  return t("tasks.every.seconds", { count: seconds });
}
export function isoToLocalDateTimeInput(iso: string | null): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return "";
  const d = new Date(iso);
  return `${localDay(d)}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
export function localDateTimeInputToIso(value: string): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
export function targetDueDateForGroup(label: string, today: string) {
  if (label === t("tasks.group.dueToday") || label === "今天到期") return today;
  if (label === t("tasks.group.dueLater") || label === "之后到期")
    return nextLocalDay(today);
  if (label === t("tasks.group.noDueDate") || label === "未设截止日期")
    return null;
  return undefined;
}
export function taskListOptions(
  value?: Partial<TaskListOptions>,
): TaskListOptions {
  return {
    owner:
      value?.owner &&
      (TASK_OWNER_KEYS as readonly string[]).includes(value.owner)
        ? value.owner
        : "mine",
    status:
      value?.status &&
      (TASK_STATE_KEYS as readonly string[]).includes(value.status)
        ? value.status
        : "open",
    query: typeof value?.query === "string" ? value.query.slice(0, 200) : "",
    view: value?.view === "board" ? "board" : "list",
    projectId: typeof value?.projectId === "string" ? value.projectId : "",
    ...(typeof value?.quickProjectId === "string" && value.quickProjectId
      ? { quickProjectId: value.quickProjectId }
      : {}),
    ...(value?.focus &&
    (TASK_FOCUS_KEYS as readonly string[]).includes(value.focus)
      ? { focus: value.focus }
      : {}),
    ...(value?.includeSnoozed ? { includeSnoozed: true } : {}),
    ...(value?.includeCompleted ? { includeCompleted: true } : {}),
  };
}
export function taskGroups(
  state: Workspace,
  principalId: string,
  options: TaskListOptions,
  today: string,
  runs?: Record<string, TaskRuntime>,
  nowMs = Date.now(),
) {
  const words = options.query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const filtered = state.artifacts.filter((a): a is TaskArtifact => {
    if (a.content.kind !== "task") return false;
    const project = state.projects.find((p) => p.id === a.projectId);
    if (
      !project?.members.includes(principalId) ||
      project.deletedAt ||
      project.archivedAt
    )
      return false;
    if (options.projectId && options.projectId !== a.projectId) return false;
    const assigneeId = a.content.assigneeId;
    const actor = state.actants.find((actor) => actor.id === assigneeId);
    if (options.owner === "mine" && actor?.principalId !== principalId)
      return false;
    if (options.owner === "agent" && actor?.kind !== "agent") return false;
    if (options.owner === "unassigned" && !!assigneeId) return false;
    const execution = runs
      ? taskPresentation(a.content, actor?.kind === "human", runs[a.id]).state
      : a.content.execution;
    if (
      options.status === "open"
        ? ["completed", "cancelled"].includes(execution)
        : options.status !== "all" && execution !== options.status
    )
      return false;
    const haystack =
      `${a.title}\n${a.content.description}\n${project.title}\n${taskProjectLabel(project)}`.toLocaleLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  const group = (a: TaskArtifact) => {
    const execution = runs
      ? taskPresentation(
          a.content,
          state.actants.find((actor) => actor.id === a.content.assigneeId)
            ?.kind === "human",
          runs[a.id],
        ).state
      : a.content.execution;
    return execution === "completed"
      ? "completed"
      : execution === "cancelled"
        ? "cancelled"
        : !a.content.dueDate
          ? "noDueDate"
          : isDueOverdue(a.content.dueDate, today, nowMs)
            ? "overdue"
            : dueDateDay(a.content.dueDate) === today
              ? "dueToday"
              : "dueLater";
  };
  const groupDefs = [
    { key: "overdue", label: t("tasks.group.overdue") },
    { key: "dueToday", label: t("tasks.group.dueToday") },
    { key: "dueLater", label: t("tasks.group.dueLater") },
    { key: "noDueDate", label: t("tasks.group.noDueDate") },
    { key: "completed", label: t("tasks.group.completed") },
    { key: "cancelled", label: t("tasks.group.cancelled") },
  ] as const;
  const order = new Map(orderedTasks(state).map((a, index) => [a.id, index]));
  return groupDefs
    .map(({ key, label }) => ({
      label,
      tasks: filtered
        .filter((a) => group(a) === key)
        .sort((a, b) =>
          key === "completed" || key === "cancelled"
            ? byRecentDesc(a, b, order)
            : order.get(a.id)! - order.get(b.id)!,
        ),
    }))
    .filter((g) => g.tasks.length);
}
export function taskStatusLabel(value: TaskContent, _human: boolean) {
  if (value.execution === "completed") return t("tasks.status.completed");
  if (value.execution === "cancelled") return t("tasks.status.cancelled");
  if (!value.assigneeId) return t("tasks.status.unassigned");
  if (value.delivery === "ready") return t("tasks.status.readyForReview");
  if (value.assignment === "declined") return t("tasks.status.needsReschedule");
  if (value.assignment === "proposed") return t("tasks.status.proposed");
  return {
    planned: t("tasks.status.planned"),
    active: t("tasks.status.active"),
    waiting: t("tasks.status.waiting"),
  }[value.execution];
}

export function translateTaskPresentationLabel(label: string): string {
  switch (label) {
    case "待处理":
      return t("tasks.pres.planned");
    case "进行中":
      return t("tasks.pres.active");
    case "等待 · 未说明原因":
      return t("tasks.pres.waitingUnknown");
    case "已完成":
      return t("tasks.pres.completed");
    case "已取消":
      return t("tasks.pres.cancelled");
    case "停止待确认":
      return t("tasks.pres.stopPending");
    case "等待你的确认":
      return t("tasks.pres.waitingApproval");
    case "正在执行":
      return t("tasks.pres.running");
    case "执行失败":
      return t("tasks.pres.failed");
    case "已停止":
      return t("tasks.pres.stopped");
    case "待验收":
      return t("tasks.pres.readyForReview");
    case "已运行 · 待确认":
      return t("tasks.pres.ranPendingConfirm");
    case "待开始":
      return t("tasks.pres.notStarted");
    case "执行安排异常":
      return t("tasks.pres.scheduleError");
    case "已暂停":
      return t("tasks.pres.paused");
    case "已排队":
      return t("tasks.pres.queued");
    case "正在确认执行安排":
      return t("tasks.pres.confirmingSchedule");
    default: {
      if (getLocale() === "zh-CN") return label;
      const match =
        /^(前置事项未开始|等待前置事项完成|前置事项执行失败|前置事项已取消|等(.+)提交结果)：(.+?)(?:\s+等\s+(\d+)\s+项)?$/.exec(
          label,
        );
      if (!match) return label;
      const [, rawPrefix, assigneeName, title, moreCount] = match;
      const prefix =
        rawPrefix === "前置事项未开始"
          ? t("tasks.pres.blocker.notStarted")
          : rawPrefix === "等待前置事项完成"
            ? t("tasks.pres.blocker.running")
            : rawPrefix === "前置事项执行失败"
              ? t("tasks.pres.blocker.failed")
              : rawPrefix === "前置事项已取消"
                ? t("tasks.pres.blocker.cancelled")
                : t("tasks.pres.blocker.response", {
                    name: assigneeName ?? "",
                  });
      const base = t("tasks.pres.blocker.label", { prefix, title: title ?? "" });
      return moreCount
        ? base + t("tasks.pres.blocker.moreSuffix", { count: moreCount })
        : base;
    }
  }
}

export function translateTaskPresentationReason(reason: string): string {
  switch (reason) {
    case "已请求停止，等待执行结果确认。":
      return t("tasks.pres.reason.stopPending");
    case "确认具体操作后才能继续执行。":
      return t("tasks.pres.reason.waitingApproval");
    case "查看失败记录后可重试；已有结果保留。":
      return t("tasks.pres.reason.failed");
    case "智能体已提交结果，请查阅后决定通过或退回修改。":
      return t("tasks.pres.reason.readyForReview");
    case "本次执行已结束，但事项尚未完成。查看执行记录后，可直接确认完成或补充要求继续。":
      return t("tasks.pres.reason.ranPendingConfirm");
    case "打开前置事项查看或处理；满足条件后会按已提交的安排继续。":
      return t("tasks.pres.reason.blocked");
    case "尚未请求执行，也没有可核实的等待原因。请先补充说明，或明确开始执行。":
      return t("tasks.pres.reason.waitingUnknown");
    default:
      return reason;
  }
}
export function isTaskSnoozed(value: TaskContent, nowIso: string) {
  return typeof value.snoozeUntil === "string" && value.snoozeUntil > nowIso;
}
export function snoozePresetIso(
  preset: "later_today" | "tomorrow" | "next_week",
  now = new Date(),
) {
  const target = new Date(now.getTime());
  if (preset === "later_today") {
    target.setHours(target.getHours() + 3, 0, 0, 0);
    if (target.getDate() !== now.getDate()) {
      target.setTime(now.getTime() + 2 * 60 * 60 * 1000);
    }
  } else if (preset === "tomorrow") {
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
  } else {
    const day = target.getDay();
    const diff = day === 0 ? 1 : 8 - day;
    target.setDate(target.getDate() + diff);
    target.setHours(9, 0, 0, 0);
  }
  return target.toISOString();
}

export type OverviewSectionId = "decision" | "mine" | "agent" | "unassigned" | "filtered";
export type OverviewSection = {
  id: OverviewSectionId;
  label: string;
  tasks: TaskArtifact[];
};

export type TaskOverviewModel = {
  activeSections: OverviewSection[];
  snoozedTasks: TaskArtifact[];
  completedTasks: TaskArtifact[];
  cancelledTasks: TaskArtifact[];
  counts: {
    decision: number;
    mine: number;
    agent: number;
    snoozed: number;
    completed: number;
    cancelled: number;
    totalActive: number;
  };
};

export function isTaskNeedsDecision(
  task: TaskArtifact,
  principalId: string,
  actors: Map<string, Workspace["actants"][number]>,
): boolean {
  if (!task.content.assigneeId) return false;
  const assignee = actors.get(task.content.assigneeId);
  const mine = assignee?.principalId === principalId;
  if (!mine) {
    return task.content.delivery === "ready";
  }
  const createdByActor = task.createdBy?.actantId
    ? actors.get(task.createdBy.actantId)
    : undefined;
  const requestedByAgent =
    Boolean(task.createdBy?.actantId) &&
    createdByActor?.principalId !== principalId &&
    createdByActor?.kind === "agent";
  return requestedByAgent || (task.content.downstreamBlockingCount ?? 0) > 0;
}

export function taskOverviewModel(
  state: Workspace,
  principalId: string,
  options: TaskListOptions,
  today: string,
  nowIso: string,
  runs?: Record<string, TaskRuntime>,
): TaskOverviewModel {
  const focus: TaskFocus = options.focus ?? "overview";
  if (options.status !== "open" && options.status !== "all") {
    const mappedOwner: TaskListOptions["owner"] =
      focus === "overview" ? "all" : focus;
    const groups = taskGroups(
      state,
      principalId,
      { ...options, owner: mappedOwner },
      today,
      runs,
    );
    const totalActive = groups.reduce((n, g) => n + g.tasks.length, 0);
    return {
      activeSections: groups.map((g) => ({
        id: "filtered" as const,
        label: g.label,
        tasks: g.tasks,
      })),
      snoozedTasks: [],
      completedTasks: [],
      cancelledTasks: [],
      counts: {
        decision: 0,
        mine: 0,
        agent: 0,
        snoozed: 0,
        completed: 0,
        cancelled: 0,
        totalActive,
      },
    };
  }

  const words = options.query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const actors = new Map(state.actants.map((actor) => [actor.id, actor]));
  const order = new Map(orderedTasks(state).map((a, index) => [a.id, index]));
  const byOrder = (a: TaskArtifact, b: TaskArtifact) =>
    (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);

  const memberTasks = state.artifacts.filter((a): a is TaskArtifact => {
    if (a.content.kind !== "task") return false;
    const project = state.projects.find((p) => p.id === a.projectId);
    if (
      !project?.members.includes(principalId) ||
      project.deletedAt ||
      project.archivedAt
    )
      return false;
    if (options.projectId && options.projectId !== a.projectId) return false;
    if (!words.length) return true;
    const haystack =
      `${a.title}\n${a.content.description}\n${project.title}\n${taskProjectLabel(project)}`.toLocaleLowerCase();
    return words.every((word) => haystack.includes(word));
  });

  const decisionTasks: TaskArtifact[] = [];
  const mineTasks: TaskArtifact[] = [];
  const agentTasks: TaskArtifact[] = [];
  const unassignedTasks: TaskArtifact[] = [];
  const snoozedTasks: TaskArtifact[] = [];
  const completedTasks: TaskArtifact[] = [];
  const cancelledTasks: TaskArtifact[] = [];

  for (const a of memberTasks) {
    const unassigned = !a.content.assigneeId;
    if (focus === "unassigned" && !unassigned) continue;
    if (unassigned && focus !== "overview" && focus !== "unassigned") continue;
    const actor = actors.get(a.content.assigneeId ?? "");
    const mine = actor?.principalId === principalId;
    const isAgent = actor?.kind === "agent";
    const presentation = runs
      ? taskPresentation(a.content, actor?.kind === "human", runs[a.id])
      : null;
    const effectiveExec = presentation?.state ?? a.content.execution;

    if (effectiveExec === "completed") {
      if (
        focus === "overview" ||
        (focus === "mine" && mine) ||
        (focus === "agent" && isAgent) ||
        (focus === "unassigned" && unassigned)
      ) {
        completedTasks.push(a);
      }
      continue;
    }
    if (effectiveExec === "cancelled") {
      if (
        focus === "overview" ||
        (focus === "mine" && mine) ||
        (focus === "agent" && isAgent) ||
        (focus === "unassigned" && unassigned)
      ) {
        cancelledTasks.push(a);
      }
      continue;
    }

    if (unassigned) {
      unassignedTasks.push(a);
      continue;
    }

    if (!mine && a.content.delivery === "ready") {
      decisionTasks.push(a);
      continue;
    }

    if (mine) {
      if (focus !== "agent") {
        if (isTaskSnoozed(a.content, nowIso)) snoozedTasks.push(a);
        else if (isTaskNeedsDecision(a, principalId, actors))
          decisionTasks.push(a);
        else mineTasks.push(a);
      }
      continue;
    }

    if (focus === "overview" || focus === "agent") {
      agentTasks.push(a);
    }
  }

  decisionTasks.sort(byOrder);
  mineTasks.sort(byOrder);
  agentTasks.sort(byOrder);
  snoozedTasks.sort(byOrder);
  completedTasks.sort((a, b) => byRecentDesc(a, b, order));
  cancelledTasks.sort((a, b) => byRecentDesc(a, b, order));

  const activeSections: OverviewSection[] = [];
  if (decisionTasks.length) {
    activeSections.push({
      id: "decision",
      label: t("tasks.section.decision"),
      tasks: decisionTasks,
    });
  }
  if (mineTasks.length) {
    activeSections.push({
      id: "mine",
      label: t("tasks.section.mine"),
      tasks: mineTasks,
    });
  }
  if (agentTasks.length) {
    activeSections.push({
      id: "agent",
      label: t("tasks.section.agent"),
      tasks: agentTasks,
    });
  }

  if (unassignedTasks.length) {
    activeSections.push({
      id: "unassigned",
      label: t("tasks.section.unassigned"),
      tasks: unassignedTasks.sort(byOrder),
    });
  }

  return {
    activeSections,
    snoozedTasks,
    completedTasks,
    cancelledTasks,
    counts: {
      decision: decisionTasks.length,
      mine: mineTasks.length,
      agent: agentTasks.length,
      snoozed: snoozedTasks.length,
      completed: completedTasks.length,
      cancelled: cancelledTasks.length,
      totalActive:
        decisionTasks.length + mineTasks.length + agentTasks.length + unassignedTasks.length,
    },
  };
}

export const MAX_TASK_REORDER_SELECTION = 500;

export interface SectionReorderPlan {
  fromIndex: number;
  toIndex: number;
  affectedTaskIds: string[];
  nextTaskOrder: string[];
}

export function computeSectionReorder(
  baseTaskOrder: readonly string[],
  sectionTaskIds: readonly string[],
  fromIndex: number,
  toIndex: number,
): SectionReorderPlan | null {
  if (sectionTaskIds.length <= 1) return null;
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= sectionTaskIds.length ||
    toIndex >= sectionTaskIds.length ||
    fromIndex === toIndex
  ) {
    return null;
  }

  const lo = Math.min(fromIndex, toIndex);
  const hi = Math.max(fromIndex, toIndex);
  const affectedTaskIds = sectionTaskIds.slice(lo, hi + 1);
  const localFrom = fromIndex - lo;
  const localTo = toIndex - lo;
  const [moved] = affectedTaskIds.splice(localFrom, 1);
  if (!moved) return null;
  affectedTaskIds.splice(localTo, 0, moved);

  const fullOrder: string[] = [];
  const seen = new Set<string>();
  for (const id of baseTaskOrder) {
    if (!seen.has(id)) {
      seen.add(id);
      fullOrder.push(id);
    }
  }
  for (const id of sectionTaskIds) {
    if (!seen.has(id)) {
      seen.add(id);
      fullOrder.push(id);
    }
  }

  const affectedSet = new Set(affectedTaskIds);
  const slotIndices: number[] = [];
  for (let i = 0; i < fullOrder.length; i++) {
    if (affectedSet.has(fullOrder[i]!)) {
      slotIndices.push(i);
    }
  }
  if (slotIndices.length !== affectedTaskIds.length) {
    return null;
  }

  const nextTaskOrder = fullOrder.slice();
  for (let i = 0; i < slotIndices.length; i++) {
    nextTaskOrder[slotIndices[i]!] = affectedTaskIds[i]!;
  }

  return {
    fromIndex,
    toIndex,
    affectedTaskIds,
    nextTaskOrder,
  };
}
