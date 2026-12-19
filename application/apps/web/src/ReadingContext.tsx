import { BookOpen, ChevronDown, X } from "lucide-react";
import type { ReadingFocus } from "./reading-context-model.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
export type {
  ReadingFocus,
  ReadingSurface,
  ReadingContextChange,
} from "./reading-context-model.js";

/** A compact, inspectable attachment; no second input or automatic model call. */
export function ReadingContext({
  focus,
  onRemove,
}: {
  focus: ReadingFocus | null;
  onRemove: () => void;
}) {
  useLocale();
  const r = focus?.reference;
  return (
    <div
      className="composer-reading-context"
      role="group"
      aria-label={t("common.readingContext.ariaLabel")}
    >
      <details>
        <summary
          title={
            r
              ? `${r.book.title} · ${r.chapter}`
              : t("common.readingContext.unavailableTitle")
          }
        >
          <BookOpen size={14} />
          <span role={r ? undefined : "status"}>
            {r
              ? `${focus!.selected ? t("common.readingContext.selected") : t("common.readingContext.current")} · ${r.chapter}`
              : t("common.readingContext.unavailable")}
          </span>
          <ChevronDown size={12} className="reading-context-chevron" />
        </summary>
        <div className="reading-context-preview">
          {r ? (
            <>
              <small>{r.book.title}</small>
              {focus?.selected && (
                <blockquote>{focus.reference.quote}</blockquote>
              )}
            </>
          ) : (
            <p>{t("common.readingContext.unavailableBody")}</p>
          )}
        </div>
      </details>
      <Button
        unstyled
        className="icon-button"
        data-size="icon-xs"
        aria-label={t("common.readingContext.removeAriaLabel")}
        title={t("common.readingContext.removeTitle")}
        onClick={onRemove}
      >
        <X size={14} />
      </Button>
    </div>
  );
}
