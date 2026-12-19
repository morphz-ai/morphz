import type { ConversationRuntime } from "../../../packages/core/src/conversation.js";
import type { TaskRuntime } from "../../../packages/core/src/task-runtime.js";
import type { ConversationStream } from "../../../packages/core/src/live-conversation.js";
import { isPendingResponse } from "./conversation-presentation.js";
import { objectiveIsTerminal } from "../../../../sdk/typescript/src/runtime-state.js";
import { executionWaitLabel } from "./execution-wait-label.js";
import { isExecutionActivityThread } from "./execution-activity.js";
import { t } from "./i18n/index.js";

export { objectiveIsTerminal };

export type SubjectView =
  | "monitor"
  | "activity"
  | "permissions"
  | "schedules"
  | "annotations"
  | "settings";

export type SubjectLogoState = {
  state:
    | "working"
    | "processing"
    | "approval"
    | "paused"
    | "waiting"
    | "idle"
    | "unknown";
  label: string;
  working: boolean;
  processing?: boolean;
  view: "activity" | "permissions";
};

/** A subject's presence is not a network light or a background-task count.
 * Dialogue generation is real work too. Delivery acceptance is not proof of
 * execution, and pausing future activations does not stop an existing step. */
export function subjectLogoState(
  runtime: ConversationRuntime,
  online: boolean,
  stream?: ConversationStream,
  outputInputIds: readonly string[] = [],
): SubjectLogoState {
  const result = (
    state: SubjectLogoState["state"],
    label: string,
    working = false,
    processing = false,
  ): SubjectLogoState => ({
    state,
    label,
    working,
    processing,
    view: state === "approval" ? "permissions" : "activity",
  });
  if (!online || !runtime.connected)
    return result("unknown", t("common_b.sidebarStatus.cannotRead"));
  const activity = runtime.activity;
  const open = activity?.available
    ? activity.threads.filter((thread) => thread.lifecycle === "open")
    : [];
  const known = open.filter((thread) =>
    ["execution", "dialogue_turn"].includes(thread.kind ?? ""),
  );
  const running = known.filter((thread) => thread.phase === "running");
  // Public stream events are actual model activity, not delivery acceptance.
  // A short reply can otherwise start and finish between scheduler polls.
  const responding =
    !!stream?.connected &&
    stream.messages.some(
      (message) =>
        message.streaming &&
        (message.kind === "tool" ||
          (message.kind === "reply" && !!message.text.trim())),
    );
  // A Runtime acceptance is not proof of model/tool execution. It is however
  // the same observable pending-response stage shown by Conversation before
  // the first visible token. Keep this distinct from a future scheduled wait.
  const answered = new Set(outputInputIds);
  for (const message of [
    ...runtime.messages,
    ...(stream?.connected ? stream.messages : []),
  ])
    if (
      message.inputId &&
      ["reply", "error"].includes(message.kind) &&
      message.text.trim()
    )
      answered.add(message.inputId);
  const pending = runtime.configured
    ? runtime.deliveries.filter(
        (delivery) =>
          !delivery.cancelRequested &&
          isPendingResponse({
            configured: runtime.configured,
            delivery,
            answered: answered.has(delivery.inputId),
            approvalPending:
              runtime.attention?.approvals.some(
                (approval) => approval.scope.inputId === delivery.inputId,
              ) ?? false,
          }),
      )
    : [];
  const processing = pending.some((delivery) => delivery.state === "running");
  if (runtime.attention?.available && runtime.attention.approvals.length)
    return result(
      "approval",
      running.length || responding
        ? t("common_b.sidebarStatus.approvalAndWorking")
        : t("common_b.sidebarStatus.approvalWaiting"),
      running.length > 0 || responding,
      processing,
    );
  if (responding) return result("working", t("common_b.sidebarStatus.responding"), true);
  if (running.length) {
    const paused = running.filter((thread) => thread.controlState === "paused");
    return result(
      "working",
      paused.length === running.length
        ? t("common_b.sidebarStatus.currentStepRunningPaused")
        : paused.length
          ? t("common_b.sidebarStatus.workingPartiallyPaused")
          : running.every((thread) => thread.kind === "dialogue_turn")
            ? t("common_b.sidebarStatus.responding")
            : t("common_b.sidebarStatus.working"),
      true,
    );
  }
  if (processing)
    return result("processing", t("common_b.sidebarStatus.processingInput"), false, true);
  if (pending.length)
    return result(
      "waiting",
      pending.some((delivery) => delivery.state === "sending")
        ? t("common_b.sidebarStatus.sendingInput")
        : t("common_b.sidebarStatus.inputPending"),
    );
  if (!activity?.available)
    return result("unknown", t("common_b.sidebarStatus.workPendingCheck"));
  const advancing = known.filter((thread) => thread.controlState !== "paused");
  if (advancing.some((thread) => thread.phase === "runnable"))
    return result("waiting", t("common_b.sidebarStatus.workPending"));
  if (advancing.some((thread) => ["waiting", "idle"].includes(thread.phase)))
    return result("waiting", t("common_b.sidebarStatus.waitingConditions"));
  if (open.length !== known.length || advancing.length)
    return result("unknown", t("common_b.sidebarStatus.workPendingCheck"));
  if (known.length) return result("paused", t("common_b.sidebarStatus.somePaused"));
  const objectives = activity.objectives ?? [];
  if (
    objectives.some((goal) =>
      ["active", "paused", "blocked"].includes(goal.status),
    )
  )
    return result("waiting", t("common_b.sidebarStatus.objectivePending"));
  if (
    (activity.openWorkComplete === undefined
      ? activity.truncated || activity.objectivesTruncated
      : !activity.openWorkComplete) ||
    !runtime.attention?.available ||
    objectives.some((goal) => !objectiveIsTerminal(goal.status))
  )
    return result("unknown", t("common_b.sidebarStatus.workPendingCheck"));
  return result("idle", t("common_b.sidebarStatus.noActiveWork"));
}

export function subjectStatus(runtime: ConversationRuntime, online: boolean) {
  if (!online || !runtime.connected) return t("common_b.sidebarStatus.disconnected");
  if (runtime.attention?.available && runtime.attention.approvals.length)
    return t("common_b.sidebarStatus.awaitingApproval");
  const threads =
    runtime.activity?.threads.filter(
      (t) => t.lifecycle === "open" && isExecutionActivityThread(t),
    ) ?? [];
  const count = threads.length;
  if (!runtime.activity?.available) return t("common_b.statusPendingCheck");
  const incomplete =
    runtime.activity.openWorkComplete === undefined
      ? runtime.activity.truncated
      : !runtime.activity.openWorkComplete;
  if (count) {
    const prefix = incomplete ? t("common_b.sidebarStatus.atLeast") : "";
    const running = threads.filter(
      (t) =>
        t.phase === "running" ||
        (t.controlState !== "paused" && t.phase === "runnable"),
    ).length;
    const paused = threads.every((t) => t.controlState === "paused");
    if (running)
      return paused
        ? t("common_b.sidebarStatus.runningPaused", { prefix, count: running })
        : t("common_b.sidebarStatus.running", { prefix, count: running });
    return paused
      ? t("common_b.sidebarStatus.pausedCount", { prefix, count })
      : t("common_b.sidebarStatus.waitingCount", { prefix, count });
  }
  return incomplete
    ? t("common_b.statusPendingCheck")
    : t("common_b.sidebarStatus.noActiveExecution");
}
export const objectiveStatus = (status: string) =>
  ({
    active: t("common_b.objectiveStatus.active"),
    paused: t("common_b.paused"),
    blocked: t("common_b.needsAttention"),
    completed: t("common_b.completed"),
    cancelled: t("common_b.objectiveStatus.cancelled"),
    failed: t("common_b.objectiveStatus.failed"),
  })[status] ?? t("common_b.statusPendingCheck");

/** Use the scheduler's structured state, never parse its diagnostic prose or
 * rewrite the persisted Agent intent. The original reason remains inspectable. */
export function objectiveDetailStatus(
  status: string,
  readiness: string,
  waitKinds?: readonly string[],
) {
  if (status !== "active") return objectiveStatus(status);
  if (readiness === "waiting") return executionWaitLabel(waitKinds);
  return (
    {
      runnable: t("common_b.objectiveDetail.runnable"),
      leased: t("common_b.objectiveDetail.leased"),
      suspended: t("common_b.objectiveDetail.suspended"),
      paused: t("common_b.paused"),
      blocked: t("common_b.needsAttention"),
    }[readiness] ?? t("common_b.statusPendingCheck")
  );
}

/** A saved due date is not a live Agent schedule. Only an exact Runtime run
 * observation can describe an admitted future/repeating/watch execution. */
export function liveArrangement(runtime: TaskRuntime, runNumber: number) {
  const run = runtime.runs.find((r) => r.run === runNumber);
  if (!run || run.error || runtime.error || !run.record || run.sourceStopped)
    return null;
  if (run.record.status === "cancelled") return null;
  if (run.record.status === "completed" && !run.hasSourceWatch) return null;
  if (
    run.record.status === "dispatched" &&
    !run.hasSourceWatch &&
    run.record.interval_seconds === null
  )
    return null;
  return run;
}
