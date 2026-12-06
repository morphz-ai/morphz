import { ChevronRight } from "lucide-react";
import type { ActivityStatus } from "./execution-activity.js";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon.js";
import { Button } from "./components/ui/index.js";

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
  return (
    <Button
      unstyled
      className={live ? "message-activity-access" : "message-activity-record"}
      data-status={status.kind}
      aria-label={`查看执行活动：${status.label}`}
      title={`${status.label} · 查看这条消息的执行记录`}
      onClick={onOpen}
    >
      {live ? (
        "查看执行活动"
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
