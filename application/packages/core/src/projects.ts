import { z } from "zod";
import type { Workspace } from "./model.js";

export type Project = Workspace["projects"][number];
export type ProjectStatus = "active" | "archived" | "deleted";
export function projectStatus(project: Project): ProjectStatus {
  return project.deletedAt
    ? "deleted"
    : project.archivedAt
      ? "archived"
      : "active";
}

export function projectActivity(
  state: Workspace,
  project: Project,
  messages: {
    inputId?: string | null;
    projectId: string;
    createdAt: string;
  }[] = [],
) {
  let latest = project.updatedAt ?? project.createdAt;
  const touch = (date: string) => {
    if (date > latest) latest = date;
  };
  state.artifacts
    .filter((a) => a.projectId === project.id)
    .forEach((a) => touch(a.updatedAt));
  state.scriptProductions
    .filter((p) => p.projectId === project.id)
    .forEach((p) => touch(p.updatedAt));
  state.conversations
    .filter((c) => c.projectId === project.id)
    .forEach((c) => touch(c.updatedAt));
  const inputIds = new Set(
    state.inputs
      .filter((i) => i.projectId === project.id)
      .map((i) => {
        touch(i.createdAt);
        return i.id;
      }),
  );
  messages
    .filter((m) =>
      m.inputId ? inputIds.has(m.inputId) : m.projectId === project.id,
    )
    .forEach((m) => touch(m.createdAt));
  return latest;
}

/** The existing workspace-shaped view is a presentation projection, not a
 * storage authority. Build its project card/sidebar metrics in one pass so
 * sorting projects never scans every task, input and reply per comparison. */
export function projectDirectoryMetrics(
  state: Workspace,
  messages: {
    inputId?: string | null;
    projectId: string;
    createdAt: string;
  }[] = [],
): Map<string, { activityAt: string; pendingTasks: number }> {
  const metrics = new Map(
    state.projects.map((project) => [
      project.id,
      {
        activityAt: project.updatedAt ?? project.createdAt,
        pendingTasks: 0,
      },
    ]),
  );
  const touch = (projectId: string, date: string) => {
    const entry = metrics.get(projectId);
    if (entry && date > entry.activityAt) entry.activityAt = date;
  };
  for (const artifact of state.artifacts) {
    touch(artifact.projectId, artifact.updatedAt);
    const entry = metrics.get(artifact.projectId);
    if (
      entry &&
      artifact.content.kind === "task" &&
      artifact.content.execution !== "completed" &&
      artifact.content.execution !== "cancelled"
    )
      entry.pendingTasks += 1;
  }
  for (const script of state.scriptProductions)
    touch(script.projectId, script.updatedAt);
  for (const conversation of state.conversations)
    touch(conversation.projectId, conversation.updatedAt);
  const inputProjects = new Map<string, string>();
  for (const input of state.inputs) {
    inputProjects.set(input.id, input.projectId);
    touch(input.projectId, input.createdAt);
  }
  for (const message of messages) {
    const projectId = message.inputId
      ? inputProjects.get(message.inputId)
      : message.projectId;
    if (projectId) touch(projectId, message.createdAt);
  }
  return metrics;
}

export const projectRetirementScheduleStatusSchema = z.enum([
  "queued",
  "paused",
  "dispatched",
  "completed",
  "cancelled",
]);

export const projectRetirementThreadLifecycleSchema = z.enum([
  "open",
  "completed",
  "failed",
  "cancelled",
]);

export const projectRetirementBlockerSchema = z
  .object({
    kind: z.enum(["task_run", "pending_request"]),
    taskId: z.string().min(1).max(200).nullable(),
    taskTitle: z.string().min(1).max(180).nullable(),
    runNumber: z.number().int().positive().nullable().optional(),
    scheduleId: z.string().min(1).max(200).nullable().optional(),
    scheduleStatus: projectRetirementScheduleStatusSchema.nullable().optional(),
    threadLifecycle: projectRetirementThreadLifecycleSchema.nullable().optional(),
    intervalSeconds: z.number().int().nonnegative().nullable().optional(),
    notBefore: z.string().nullable().optional(),
    reason: z.string().min(1).max(200),
  })
  .strict();

export type ProjectRetirementBlocker = z.infer<
  typeof projectRetirementBlockerSchema
>;

export const projectRetirementConflictDetailsSchema = z
  .object({
    kind: z.literal("project_retirement_blocked"),
    blockers: z.array(projectRetirementBlockerSchema).max(10),
    hasMore: z.boolean(),
  })
  .strict();

export type ProjectRetirementConflictDetails = z.infer<
  typeof projectRetirementConflictDetailsSchema
>;

const retirementIntervalUnits = [
  { seconds: 604800, label: "周" },
  { seconds: 86400, label: "天" },
  { seconds: 3600, label: "小时" },
  { seconds: 60, label: "分钟" },
  { seconds: 1, label: "秒" },
] as const;

export function formatRetirementInterval(seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return "";
  for (const unit of retirementIntervalUnits) {
    if (seconds % unit.seconds === 0) {
      return `${seconds / unit.seconds} ${unit.label}`;
    }
  }
  return `${seconds} 秒`;
}

export type ProjectRetirementRunStatus = {
  schedule: {
    status: z.infer<typeof projectRetirementScheduleStatusSchema>;
    intervalSeconds: number | null;
  };
  thread: {
    lifecycle: z.infer<typeof projectRetirementThreadLifecycleSchema>;
  };
};

export type ProjectRetirementRunLinkState = {
  requestIntervalSeconds?: number | null;
  sourceWatchOpen?: boolean;
  bridgeStopRequested?: boolean;
  bridgeControlPending?: string | null;
};

/**
 * Runtime permanently leaves fired one-shot schedules (`intervalSeconds === null`)
 * in `dispatched` status; their completion is determined by terminal thread
 * lifecycle plus absence of open watch sources or pending bridge controls.
 */
export function isProjectRetirementRunBlocking(
  status: ProjectRetirementRunStatus,
  link?: ProjectRetirementRunLinkState,
): boolean {
  const requestIntervalSeconds = link?.requestIntervalSeconds ?? null;
  const settledOneShotSchedule =
    status.schedule.status === "dispatched" &&
    status.schedule.intervalSeconds === null &&
    requestIntervalSeconds === null;
  const terminalSchedule =
    status.schedule.status === "completed" ||
    status.schedule.status === "cancelled" ||
    settledOneShotSchedule;
  const activePeriodicSchedule =
    status.schedule.status !== "cancelled" &&
    (status.schedule.intervalSeconds !== null ||
      requestIntervalSeconds !== null);

  return (
    !["completed", "failed", "cancelled"].includes(status.thread.lifecycle) ||
    !terminalSchedule ||
    activePeriodicSchedule ||
    Boolean(link?.sourceWatchOpen) ||
    Boolean(link?.bridgeStopRequested) ||
    (link?.bridgeControlPending !== undefined &&
      link.bridgeControlPending !== null)
  );
}

function describePendingBridgeControl(pending: string): string {
  if (pending === "pause") return "暂停控制尚未确认";
  if (pending === "resume") return "恢复控制尚未确认";
  if (pending === "cancel") return "取消控制尚未确认";
  return "执行控制尚未确认";
}

export function describeProjectRetirementBlocker(
  status: ProjectRetirementRunStatus,
  link?: ProjectRetirementRunLinkState,
): string {
  const parts: string[] = [];
  const effectiveIntervalSeconds =
    status.schedule.intervalSeconds ?? link?.requestIntervalSeconds ?? null;
  if (status.thread.lifecycle === "open") {
    parts.push("执行中");
  }
  if (status.schedule.status === "queued") {
    parts.push("排队等待执行");
  } else if (status.schedule.status === "paused") {
    parts.push("已暂停（需取消安排）");
  } else if (
    status.schedule.status === "dispatched" &&
    (status.thread.lifecycle === "open" || effectiveIntervalSeconds !== null)
  ) {
    parts.push("已派发执行");
  } else if (
    status.schedule.status === "completed" &&
    effectiveIntervalSeconds !== null
  ) {
    parts.push("周期安排未取消");
  }
  if (
    status.schedule.status !== "cancelled" &&
    effectiveIntervalSeconds !== null &&
    effectiveIntervalSeconds > 0
  ) {
    parts.push(`周期：每 ${formatRetirementInterval(effectiveIntervalSeconds)}`);
  }
  if (link?.sourceWatchOpen) {
    parts.push("来源变更关注尚未停止");
  }
  if (link?.bridgeStopRequested) {
    parts.push("停止执行尚未确认");
  } else if (
    link?.bridgeControlPending !== undefined &&
    link.bridgeControlPending !== null
  ) {
    parts.push(describePendingBridgeControl(link.bridgeControlPending));
  }
  return parts.length > 0 ? parts.join(" · ") : "执行或安排尚未结束";
}

export function formatProjectRetirementBlockedMessage(
  blockers: ProjectRetirementBlocker[],
  hasMore: boolean,
): string {
  if (blockers.length > 0 && blockers.every((item) => item.kind === "pending_request")) {
    const titled = blockers
      .map((item) => item.taskTitle)
      .filter((title): title is string => Boolean(title));
    if (titled.length === 0) {
      return "项目仍有未确认的事项执行请求。";
    }
    const preview = titled
      .slice(0, 3)
      .map((title) => `「${title}」`)
      .join("、");
    const suffix =
      titled.length > 3 || blockers.length > 3 || hasMore ? "等" : "";
    return `项目仍有未确认的事项执行请求：${preview}${suffix}。`;
  }
  const preview = blockers
    .slice(0, 3)
    .map((item) =>
      item.taskTitle
        ? `「${item.taskTitle}」（${item.reason}）`
        : item.reason,
    )
    .join("、");
  if (!preview) return "项目仍有进行中或周期性的事项执行。";
  const suffix = blockers.length > 3 || hasMore ? "等" : "";
  return `项目仍有进行中或周期性的事项执行：${preview}${suffix}。`;
}
