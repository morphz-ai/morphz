import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import { t, useLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

function ProgressEntry({
  message,
  latest = false,
}: {
  message: LiveMessage;
  latest?: boolean;
}) {
  useLocale();
  const date = new Date(message.createdAt);
  const validTime = Number.isFinite(date.getTime());
  return (
    <article
      className="execution-progress-entry"
      data-progress-id={message.id}
      data-latest={latest || undefined}
    >
      <header>
        {latest && <span>{t("execution.progress.latest")}</span>}
        {validTime && (
          <time dateTime={message.createdAt}>
            {formatDateTime(date, {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        )}
      </header>
      <p>{message.text}</p>
      {(message.truncated || message.incomplete) && (
        <small>{t("execution.progress.incomplete")}</small>
      )}
    </article>
  );
}

/** Presentation only: the inspector's existing exact-scope stream owns the
 * messages and order. Keep native scroll anchoring and stable historical keys;
 * new publications never scroll, focus, or expand the reader's history. */
export function ExecutionProgress({
  messages,
  running,
}: {
  messages: LiveMessage[];
  running: boolean;
}) {
  useLocale();
  const [expanded, setExpanded] = useState(false);
  const progress = messages.filter(
    (message) => message.kind === "progress" && message.text.trim(),
  );
  const latest = progress.at(-1);
  if (!latest) return null;
  const previous = progress.slice(0, -1).reverse();
  return (
    <section
      className="execution-progress"
      aria-label={t("execution.progress.label")}
      data-running={running || undefined}
    >
      <ProgressEntry key={latest.id} message={latest} latest />
      {previous.length > 0 && (
        <details
          className="execution-progress-history"
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary>
            <ChevronRight size={13} aria-hidden="true" />
            {t("execution.progress.previous", { count: previous.length })}
          </summary>
          {previous.map((message) => (
            <ProgressEntry key={message.id} message={message} />
          ))}
        </details>
      )}
    </section>
  );
}
