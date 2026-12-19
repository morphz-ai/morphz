import { ChevronRight } from "lucide-react";
import type { ActivityStatus } from "./execution-activity.js";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

/** Message navigation, not a Thread-success glyph. Authority and exact input
 * identity remain with the caller; this component only presents the link. */
export function MessageActivityLink({
  status,
  live,
  onOpen,
}: Readonly<{
  status: ActivityStatus;
  live: boolean;
  onOpen: () => void;
}>) {
  useLocale();
  return (
    <Button
      unstyled
      className={live ? "message-activity-access" : "message-activity-record"}
      data-status={status.kind}
      aria-label={t("common.messageActivity.ariaLabel", {
        label: status.label,
      })}
      title={t("common.messageActivity.title", { label: status.label })}
      onClick={onOpen}
    >
      {live ? (
        t("common.messageActivity.viewActivity")
      ) : (
        <span className="message-activity-glyph">
          {status.kind === "ended" ? (
            <ChevronRight size={16} aria-hidden="true" />
          ) : (
            <ExecutionStatusIcon kind={status.kind} size={18} />
          )}
        </span>
      )}
    </Button>
  );
}
