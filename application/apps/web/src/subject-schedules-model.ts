import type {
  ExecutionActivity,
  RuntimeSchedule,
} from "../../../packages/core/src/conversation.js";
import { t } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

/** A timer waiting to fire is not an executing Agent. Only Runtime's exact
 * schedule state determines whether it belongs in the future-work inventory. */
export function runtimeArrangements(
  activity: ExecutionActivity | undefined,
  connected: boolean,
  coveredScheduleIds: ReadonlySet<string>,
) {
  if (!connected || !activity?.available || !activity.schedulesAvailable)
    return [];
  const rows = new Map<string, RuntimeSchedule>();
  for (const row of activity.schedules ?? []) {
    if (
      coveredScheduleIds.has(row.scheduleId) ||
      !(
        ["queued", "paused"].includes(row.status) ||
        (row.status === "dispatched" && row.intervalSeconds !== null)
      )
    )
      continue;
    const previous = rows.get(row.scheduleId);
    if (!previous || row.revision >= previous.revision)
      rows.set(row.scheduleId, row);
  }
  return [...rows.values()].sort(
    (left, right) =>
      (left.notBefore ?? "\uffff").localeCompare(right.notBefore ?? "\uffff") ||
      left.scheduleId.localeCompare(right.scheduleId),
  );
}

export function arrangementTime(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? t("common_b.schedule.timePendingCheck")
    : formatDateTime(date, {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
}

export function arrangementInterval(seconds: number | null | undefined) {
  if (!seconds) return "";
  return seconds % 3600 === 0
    ? t("common_b.schedule.everyHours", { count: seconds / 3600 })
    : seconds % 60 === 0
      ? t("common_b.schedule.everyMinutes", { count: seconds / 60 })
      : t("common_b.schedule.everySeconds", { count: seconds });
}

export function runtimeArrangementLabel(
  row: Pick<
    RuntimeSchedule,
    "status" | "intervalSeconds" | "notBefore" | "dependencyThreadIds"
  >,
) {
  if (row.status === "cancelled") return t("common_b.schedule.cancelled");
  if (row.status === "completed") return t("common_b.completed");
  if (row.status === "dispatched" && !row.intervalSeconds)
    return t("common_b.schedule.dispatched");
  const time = arrangementTime(row.notBefore);
  return [
    row.status === "paused"
      ? t("common_b.paused")
      : row.dependencyThreadIds.length
        ? t("common_b.schedule.waitingDependency")
        : t("common_b.schedule.waitingTrigger"),
    time,
    arrangementInterval(row.intervalSeconds),
  ]
    .filter(Boolean)
    .join(" · ");
}
