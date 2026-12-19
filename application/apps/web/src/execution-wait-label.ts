import { arrangementTime } from "./subject-schedules-model.js";
import { t, type MessageKey } from "./i18n/index.js";

const reasonKeys: Record<string, MessageKey> = {
  user_input: "execution.wait.userInput",
  user_input_delivery: "execution.wait.userInputDelivery",
  permission: "execution.wait.permission",
  timer: "execution.wait.timer",
  thread: "execution.wait.thread",
  thread_group: "execution.wait.threadGroup",
  tool_task: "execution.wait.toolTask",
  delegation: "execution.wait.delegation",
  external_event: "execution.wait.externalEvent",
  resource: "execution.wait.resource",
  schedule_resume: "execution.wait.scheduleResume",
};
/** Unknown is not a request for user input. Never interpret Agent prose. */
export function executionWaitLabel(
  kinds?: readonly string[],
  until?: string,
  resources?: readonly string[],
) {
  if (!kinds?.length) return t("execution.wait.unknown");
  const separator = t("execution.wait.separator");
  const list = [
    ...new Set(
      kinds.map((kind) => {
        if (kind === "resource" && resources?.length) {
          return resources
            .map((id) =>
              id.startsWith("model-route:")
                ? t("execution.wait.modelRecovery", {
                    id: id.slice("model-route:".length),
                  })
                : t("execution.wait.resourceAvailable", { id }),
            )
            .join(separator);
        }
        const key = reasonKeys[kind];
        return key ? t(key) : t("execution.wait.other");
      }),
    ),
  ].join(separator);
  return (
    t("execution.wait.prefix", { reasons: list }) +
    (kinds.includes("timer") && until && Number.isFinite(Date.parse(until))
      ? ` · ${arrangementTime(until)}`
      : "")
  );
}
