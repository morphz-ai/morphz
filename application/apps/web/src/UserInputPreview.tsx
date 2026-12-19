import { MessageSquarePlus } from "lucide-react";
import type { ActivityThread } from "./execution-activity.js";
import { observeSupplementAttention } from "./supplement-attention.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function UserInputPreview({
  thread,
  disabled,
  onReply,
}: {
  thread: ActivityThread;
  disabled?: boolean;
  onReply?: (thread: ActivityThread) => void;
}) {
  useLocale();
  const request = thread.userInputRequest;
  if (!request || !onReply || !thread.continuation) return null;
  return (
    <div
      className="user-input-preview"
      data-request-id={request.request_id}
      role="group"
      aria-label={t("common_a.userInput.pendingQuestions")}
    >
      <Button
        unstyled
        ref={observeSupplementAttention}
        className="icon-button user-input-reply needs-input"
        type="button"
        disabled={disabled}
        title={t("common_a.userInput.supplementPendingTitle")}
        aria-label={t("common_a.userInput.supplementLabel")}
        aria-controls="global-composer"
        onClick={() => onReply(thread)}
      >
        <MessageSquarePlus size={16} aria-hidden="true" />
      </Button>
    </div>
  );
}
