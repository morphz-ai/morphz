import type { ExecutionSnapshot } from "../../../packages/core/src/execution.js";
import { interactionTitle } from "./execution-presentation.js";

type Request = ExecutionSnapshot["approvals"][number]["request"];

function operationDetail(kind: string, operation: string) {
  if (kind === "launch")
    return operation.slice("launch:".length).split(".").at(-1);
  if (!["key", "shortcut", "menu_pick"].includes(kind)) return;
  const detail = operation.split(":").slice(2).join(":");
  if (kind !== "menu_pick") return detail;
  try {
    const path = JSON.parse(detail);
    if (Array.isArray(path) && path.every((part) => typeof part === "string"))
      return path.join(" › ");
  } catch {
    // The exact request is still available in the collapsed raw details.
  }
}

function computerInteraction(request: Request, operation: string) {
  const kind = operation.split(":")[0]!;
  const label =
    kind === "focus"
      ? "将窗口切到前台"
      : kind === "observe_control"
        ? "查看窗口并请求操作应用"
        : interactionTitle(
            "computer_use",
            kind === "list_windows" ? "windows" : kind,
          );
  const detail = operationDetail(kind, operation);
  // Action and scope come exclusively from Runtime fields. Justification is
  // descriptive, not authority. Do not surface the raw window handle.
  const [subject, ...reason] = request.justification.split(" — ");
  const name = subject?.split(" · ").slice(1).join(" · ").trim();
  const why = reason.join(" — ");
  const visibleName = name?.replace(/\b\d+(?:-\d+){3}\b/gu, "").trim();
  return {
    operation: label ?? "操作电脑",
    target: visibleName,
    detail,
    reason: why?.replace(/\b\d+(?:-\d+){3}\b/gu, "该窗口").trim(),
    warning: label ? undefined : "未识别的电脑操作，请先核对完整请求。",
  };
}

const browserModes = new Map(
  Object.entries({
    browse: "浏览已登录的网站",
    interact: "浏览、点击或填写表单，网站可能自动保存",
    download: "下载文件到此任务",
    upload: "将指定文件上传至网站",
    submit: "提交表单",
    publish: "发布内容",
  }),
);

function browserInteraction(operation: string) {
  // The extension id, page handles and file hashes belong in technical details.
  try {
    const parsed = JSON.parse(operation);
    const grant = parsed?.grant ?? parsed;
    const label = browserModes.get(grant?.mode);
    if (
      label &&
      typeof grant.site === "string" &&
      typeof grant.purpose === "string"
    )
      return {
        operation: label,
        target: grant.site,
        detail: [grant.account, grant.file]
          .filter((x) => typeof x === "string")
          .join(" · "),
        reason: grant.purpose,
      };
  } catch {
    // Unknown operations must not acquire a narrower, invented description.
  }
  return {
    operation: "操作浏览器",
    warning: "未识别的网页操作，请先核对完整请求。",
  };
}

export function ApprovalInteraction({ request }: { request: Request }) {
  const { tool, operation } = request.action;
  const summary =
    tool === "computer_use"
      ? computerInteraction(request, String(operation))
      : browserInteraction(String(operation));
  return (
    <div className="approval-interaction">
      <strong>{summary.operation}</strong>
      {summary.target && <span>{summary.target}</span>}
      {summary.detail && <p>{summary.detail}</p>}
      {summary.reason && <p>{summary.reason}</p>}
      {summary.warning && <p>{summary.warning}</p>}
    </div>
  );
}
