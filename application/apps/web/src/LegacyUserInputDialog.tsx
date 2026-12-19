import { useId, useRef } from "react";
import { MessageSquarePlus, Send, X, LoaderCircle } from "lucide-react";
import { Tooltip } from "./ui/Tooltip.js";
import { Button, Textarea } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

/** Legacy waits did not save a question body. Say so instead of constructing
 * a question from progress or guessing which task the person meant. */
export function LegacyUserInputDialog({
  title,
  value,
  available,
  reading,
  busy,
  frozen,
  error,
  legacy = true,
  onChange,
  onSubmit,
  onClose,
}: {
  title: string;
  value: string;
  available: boolean;
  reading: boolean;
  busy: boolean;
  frozen: boolean;
  error?: string;
  legacy?: boolean;
  onChange(value: string): void;
  onSubmit(): void;
  onClose(): void;
}) {
  useLocale();
  const body = useRef<HTMLDivElement>(null);
  const inputId = useId();
  return (
    <section
      tabIndex={-1}
      className="composer-question user-input-composer"
      aria-label={t("common.legacyUserInput.ariaLabel")}
      aria-busy={reading || busy}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (
          event.target instanceof HTMLTextAreaElement &&
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229
        ) {
          event.preventDefault();
          if (!reading && !busy && (frozen || (available && value.trim())))
            onSubmit();
        }
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!reading && !busy && (frozen || (available && value.trim())))
            onSubmit();
        }}
      >
        <header>
          <MessageSquarePlus size={16} aria-hidden="true" />
          <span
            tabIndex={0}
            className="user-input-composer-target"
            title={title}
          >
            {title}
          </span>
          <Tooltip label={t("common.legacyUserInput.close")}>
            <Button
              unstyled
              type="button"
              className="icon-button"
              aria-label={t("common.legacyUserInput.close")}
              onClick={onClose}
            >
              <X size={18} aria-hidden="true" />
            </Button>
          </Tooltip>
        </header>
        <div className="user-input-composer-body" ref={body}>
          <p className="text-xs text-muted-foreground mb-2">
            {reading
              ? t("common.legacyUserInput.reading")
              : legacy
                ? t("common.legacyUserInput.legacyHint")
                : t("common.legacyUserInput.unavailableHint")}
          </p>
          {!reading && (
            <>
              <label className="user-input-text-label" htmlFor={inputId}>
                {t("common.legacyUserInput.replyLabel")}
              </label>
              <Textarea
                unstyled
                id={inputId}
                rows={3}
                maxLength={8000}
                placeholder={t("common.legacyUserInput.placeholder")}
                value={value}
                disabled={!available || busy || frozen}
                onChange={(event) => onChange(event.target.value)}
              />
            </>
          )}
        </div>
        <footer>
          <div className="user-input-feedback" aria-live="polite">
            {error && <p role="alert">{error}</p>}
          </div>
          <Button
            unstyled
            type="submit"
            disabled={
              reading || busy || (!frozen && (!available || !value.trim()))
            }
          >
            {busy ? (
              <LoaderCircle className="spin" size={15} aria-hidden="true" />
            ) : (
              <Send size={15} aria-hidden="true" />
            )}
            {busy
              ? t("common.legacyUserInput.sending")
              : frozen
                ? t("common.legacyUserInput.verifyDelivery")
                : t("common.legacyUserInput.send")}
          </Button>
        </footer>
      </form>
    </section>
  );
}
