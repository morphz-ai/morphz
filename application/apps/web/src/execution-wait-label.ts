import { arrangementTime } from "./subject-schedules-model.js";

const reasons: Record<string, string> = {
  user_input: "用户回复",
  user_input_delivery: "恢复原线程",
  permission: "授权",
  timer: "定时触发",
  thread: "关联执行结束",
  thread_group: "子任务结果",
  tool_task: "工具结果",
  delegation: "子智能体结果",
  external_event: "外部事件",
  resource: "资源可用",
  schedule_resume: "恢复定时任务",
};
/** Unknown is not a request for user input. Never interpret Agent prose. */
export function executionWaitLabel(
  kinds?: readonly string[],
  until?: string,
  resources?: readonly string[],
) {
  if (!kinds?.length) return "等待中（未提供具体原因）";
  return (
    "等待" +
    [
      ...new Set(
        kinds.map((kind) =>
          kind === "resource" && resources?.length
            ? resources
                .map((id) =>
                  id.startsWith("model-route:")
                    ? `模型恢复 · ${id.slice("model-route:".length)}`
                    : `资源可用 · ${id}`,
                )
                .join("、")
            : (reasons[kind] ?? "其他条件"),
        ),
      ),
    ].join("、") +
    (kinds.includes("timer") && until && Number.isFinite(Date.parse(until))
      ? ` · ${arrangementTime(until)}`
      : "")
  );
}
