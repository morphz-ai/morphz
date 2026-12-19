import { createLucideIcon, LockOpen, Shield } from "lucide-react";
import type { SessionPermissionsSnapshot } from "../../../packages/core/src/session-permissions.js";
import { t } from "./i18n/index.js";

// A compact upright palm, reviewed at the composer's actual 16px size. Keep
// the common Lucide grid and stroke, but do not reuse its wide splayed hand.
const ApprovalHand = createLucideIcon("ApprovalHand", [
  [
    "path",
    {
      d: "M7.5 13V6.5a1.5 1.5 0 0 1 3 0v-2a1.5 1.5 0 0 1 3 0v1a1.5 1.5 0 0 1 3 0v2a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1a6 6 0 0 1-5.4-3.4l-2.1-4.1a1.5 1.5 0 0 1 2.6-1.5L8 14",
      key: "palm",
    },
  ],
  ["path", { d: "M10.5 6.5V11", key: "index" }],
  ["path", { d: "M13.5 5.5V11", key: "middle" }],
  ["path", { d: "M16.5 7.5V12", key: "ring" }],
]);

export function ComposerApprovalIcon({
  mode,
}: {
  mode?: SessionPermissionsSnapshot["permissionMode"];
}) {
  const Icon =
    mode === "request_approval"
      ? ApprovalHand
      : mode === "full_access"
        ? LockOpen
        : Shield;
  return (
    <Icon
      className="composer-approval-icon"
      data-approval-mode={mode ?? "unread"}
      strokeWidth={2}
      fill="none"
      aria-hidden="true"
    >
      {/* Keep Lucide's shared shield outline; >_ identifies automated tool
          review, not a checkmark that could imply the action was approved. */}
      {mode === "auto_review" && <path d="m8 10 3 3-3 3m5 0h3" />}
    </Icon>
  );
}

export const approvalLabel = (
  mode?: SessionPermissionsSnapshot["permissionMode"],
) => {
  switch (mode) {
    case "request_approval":
      return t("conversation.approval.requestApproval");
    case "auto_review":
      return t("conversation.approval.autoReview");
    case "full_access":
      return t("conversation.approval.fullAccess");
    case "custom":
      return t("conversation.approval.custom");
    default:
      return t("conversation.approval.unread");
  }
};
