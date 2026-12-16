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
export const taskOwners = {
  mine: "我的",
  agent: "智能体",
  unassigned: "未指派",
  all: "全部",
} as const;
export const taskFocusLabels = {
  overview: "全部",
  mine: "我的",
  agent: "智能体",
  unassigned: "未指派",
} as const;
export type TaskFocus = keyof typeof taskFocusLabels;
export const taskStates = {
  open: "未完成",
  active: "进行中",
  waiting: "等待",
  completed: "已完成",
  cancelled: "已取消",
  all: "全部状态",
} as const;
export type TaskListOptions = {
  owner: keyof typeof taskOwners;
  status: keyof typeof taskStates;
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
  if (project.kind === "inbox" || project.kind === "desk") return "无项目";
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
  if (day === today) return "今天";
  if (day === nextLocalDay(today)) return "明天";
  if (day.slice(0, 4) === today.slice(0, 4))
    return `${Number(day.slice(5, 7))}月${Number(day.slice(8))}日`;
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
  if (seconds === 900) return "每 15 分钟";
  if (seconds === 3600) return "每小时";
  if (seconds === 86400) return "每天";
  if (seconds === 604800) return "每周";
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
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
  if (label === "今天到期") return today;
  if (label === "之后到期") return nextLocalDay(today);
  if (label === "未设截止日期") return null;
  return undefined;
}
export function taskListOptions(
  value?: Partial<TaskListOptions>,
): TaskListOptions {
  return {
    owner:
      value?.owner && Object.hasOwn(taskOwners, value.owner)
        ? value.owner
        : "mine",
    status:
      value?.status && Object.hasOwn(taskStates, value.status)
        ? value.status
        : "open",
    query: typeof value?.query === "string" ? value.query.slice(0, 200) : "",
    view: value?.view === "board" ? "board" : "list",
    projectId: typeof value?.projectId === "string" ? value.projectId : "",
    ...(typeof value?.quickProjectId === "string" && value.quickProjectId
      ? { quickProjectId: value.quickProjectId }
      : {}),
    ...(value?.focus && Object.hasOwn(taskFocusLabels, value.focus)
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
      ? "已完成"
      : execution === "cancelled"
        ? "已取消"
        : !a.content.dueDate
          ? "未设截止日期"
          : isDueOverdue(a.content.dueDate, today, nowMs)
            ? "已逾期"
            : dueDateDay(a.content.dueDate) === today
              ? "今天到期"
              : "之后到期";
  };
  const order = new Map(orderedTasks(state).map((a, index) => [a.id, index]));
  return ["已逾期", "今天到期", "之后到期", "未设截止日期", "已完成", "已取消"]
    .map((label) => ({
      label,
      tasks: filtered
        .filter((a) => group(a) === label)
        .sort((a, b) =>
          label === "已完成" || label === "已取消"
            ? byRecentDesc(a, b, order)
            : order.get(a.id)! - order.get(b.id)!,
        ),
    }))
    .filter((g) => g.tasks.length);
}
export function taskStatusLabel(value: TaskContent, _human: boolean) {
  if (value.execution === "completed") return "已完成";
  if (value.execution === "cancelled") return "已取消";
  if (!value.assigneeId) return "未指派";
  if (value.delivery === "ready") return "待验收";
  if (value.assignment === "declined") return "待重新安排";
  if (value.assignment === "proposed") return "待接受";
  return {
    planned: "待处理",
    active: "进行中",
    waiting: "等待",
  }[value.execution];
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

  const isUrgentHuman = (a: TaskArtifact) => {
    const due = a.content.dueDate;
    const scheduled = a.content.scheduledFor;
    const parsedNow = Date.parse(nowIso);
    const nowMs = Number.isNaN(parsedNow) ? Date.now() : parsedNow;
    return Boolean(
      isDueTodayOrBefore(due, today, nowMs) || (scheduled && scheduled <= today),
    );
  };
  const isAgentActive = (a: TaskArtifact) => {
    const presentation = runs ? taskPresentation(a.content, false, runs[a.id]) : null;
    return (
      presentation?.state === "active" ||
      presentation?.state === "waiting" ||
      a.content.execution === "active" ||
      a.content.execution === "waiting" ||
      a.content.runRequested > 0 ||
      a.content.latestRun?.threadStatus === "open"
    );
  };

  decisionTasks.sort((a, b) => {
    const ar = a.content.delivery === "ready" ? 0 : 1;
    const br = b.content.delivery === "ready" ? 0 : 1;
    return ar - br || byOrder(a, b);
  });
  mineTasks.sort((a, b) => {
    const ua = isUrgentHuman(a) ? 0 : 1;
    const ub = isUrgentHuman(b) ? 0 : 1;
    return ua - ub || byOrder(a, b);
  });
  agentTasks.sort((a, b) => {
    const aa = isAgentActive(a) ? 0 : 1;
    const ab = isAgentActive(b) ? 0 : 1;
    return aa - ab || byOrder(a, b);
  });
  snoozedTasks.sort(byOrder);
  completedTasks.sort((a, b) => byRecentDesc(a, b, order));
  cancelledTasks.sort((a, b) => byRecentDesc(a, b, order));

  const activeSections: OverviewSection[] = [];
  if (decisionTasks.length) {
    activeSections.push({
      id: "decision",
      label: "需要你",
      tasks: decisionTasks,
    });
  }
  if (mineTasks.length) {
    activeSections.push({
      id: "mine",
      label: "我的事项",
      tasks: mineTasks,
    });
  }
  if (agentTasks.length) {
    activeSections.push({
      id: "agent",
      label: "智能体",
      tasks: agentTasks,
    });
  }

  if (unassignedTasks.length) {
    activeSections.push({
      id: "unassigned",
      label: "未指派",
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
