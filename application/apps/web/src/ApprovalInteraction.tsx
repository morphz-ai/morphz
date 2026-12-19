import {
  computerApprovalSubject,
  type ExecutionSnapshot,
} from "../../../packages/core/src/execution.js";
import { interactionTitle } from "./execution-presentation.js";
import { t, useLocale } from "./i18n/index.js";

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
  const { window, application, reason } = computerApprovalSubject(request);
  const label =
    kind === "focus"
      ? t("common.approvalInteraction.focusWindow")
      : kind === "observe_control"
        ? application
          ? t("common.approvalInteraction.observeAndControlApp")
          : t("common.approvalInteraction.observeWindow")
        : interactionTitle(
            "computer_use",
            kind === "list_windows" ? "windows" : kind,
          );
  const detail = operationDetail(kind, operation);
  // Action and scope come exclusively from Runtime fields. Justification is
  // descriptive, not authority. Do not surface the raw window handle.
  return {
    operation: label ?? t("common.approvalInteraction.operateComputer"),
    target: application,
    detail,
    reason: reason
      .replace(
        /(?:(?:当前|此|该)?窗口\s*)?\b\d+(?:-\d+){3}\b\s*/gu,
        t("common.approvalInteraction.thisWindow"),
      )
      .replace(/\b[a-f0-9]{24,}\b/giu, "…"),
    warning: !label
      ? t("common.approvalInteraction.unknownComputerOp")
      : window && !application
        ? t("common.approvalInteraction.appNameUnavailable")
        : undefined,
  };
}

function getBrowserModes() {
  return new Map(
    Object.entries({
      browse: t("common.approvalInteraction.browserMode.browse"),
      interact: t("common.approvalInteraction.browserMode.interact"),
      download: t("common.approvalInteraction.browserMode.download"),
      upload: t("common.approvalInteraction.browserMode.upload"),
      submit: t("common.approvalInteraction.browserMode.submit"),
      publish: t("common.approvalInteraction.browserMode.publish"),
    }),
  );
}

function browserInteraction(operation: string) {
  // The extension id, page handles and file hashes belong in technical details.
  try {
    const parsed = JSON.parse(operation);
    const grant = parsed?.grant ?? parsed;
    const label = getBrowserModes().get(grant?.mode);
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
    operation: t("common.approvalInteraction.operateBrowser"),
    warning: t("common.approvalInteraction.unknownBrowserOp"),
  };
}

export function ApprovalInteraction({ request }: { request: Request }) {
  useLocale();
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
