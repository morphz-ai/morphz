import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { Button } from "./components/ui/index.js";
import { CollectionSearch } from "./CollectionSearch.js";
import { t, useLocale } from "./i18n/index.js";

/** A presented creation intent, never a domain invocation or a grant. The
 * owning Host rechecks its original scope when onSelect is called. */
export type ComposerCreationAction = Readonly<{
  key: string;
  label: string;
  application: string;
  icon: ReactNode;
  disabled?: boolean;
  title?: string;
  onSelect(): void;
}>;

/** Content for the existing + popover. No business Client, store or Session. */
export function ComposerCreationMenu({
  primary,
  additional = [],
  attachments,
  onClose,
}: {
  primary: readonly ComposerCreationAction[];
  additional?: readonly ComposerCreationAction[];
  attachments: ReactNode;
  onClose(): void;
}) {
  useLocale();
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const previousMore = useRef(false);
  useLayoutEffect(() => {
    if (more) search.current?.focus({ preventScroll: true });
    else if (previousMore.current)
      moreButton.current?.focus({ preventScroll: true });
    previousMore.current = more;
  }, [more]);
  const matches = additional.filter((action) =>
    `${action.label} ${action.application}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  const row = (action: ComposerCreationAction) => (
    <Button
      unstyled
      key={action.key}
      className="composer-creation-action"
      aria-label={t("conversation.creation.rowLabel", {
        label: action.label,
        application: action.application,
      })}
      title={action.title}
      disabled={action.disabled}
      onClick={() => {
        onClose();
        action.onSelect();
      }}
    >
      {action.icon}
      <span>{action.label}</span>
      <small>{action.application}</small>
    </Button>
  );
  return (
    <div className="composer-creation-menu">
      {more ? (
        <>
          <div className="composer-creation-search-heading">
            <Button
              unstyled
              className="icon-button"
              aria-label={t("conversation.creation.back")}
              onClick={() => setMore(false)}
            >
              <ArrowLeft />
            </Button>
            <strong>{t("conversation.creation.moreApps")}</strong>
          </div>
          <CollectionSearch
            className="composer-creation-search"
            inputRef={search}
            label={t("conversation.creation.searchLabel")}
            clearLabel={t("conversation.creation.clearSearch")}
            placeholder={t("conversation.creation.searchPlaceholder")}
            value={query}
            onChange={setQuery}
            onKeyDown={(event) => {
              if (
                event.key !== "ArrowDown" ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              )
                return;
              const first = results.current?.querySelector<HTMLButtonElement>(
                "button:not(:disabled)",
              );
              if (first) {
                event.preventDefault();
                first.focus({ preventScroll: true });
              }
            }}
          />
          <div ref={results} className="composer-creation-results">
            {matches.map(row)}
            {matches.length === 0 && (
              <p role="status">
                {additional.length
                  ? t("conversation.creation.noMatches")
                  : t("conversation.creation.noAdditional")}
              </p>
            )}
          </div>
        </>
      ) : (
        <>
          {primary.length > 0 && (
            <section aria-label={t("conversation.creation.createSection")}>
              <h3>{t("conversation.creation.createSection")}</h3>
              {primary.map(row)}
            </section>
          )}
          <section aria-label={t("conversation.creation.addResourcesSection")}>
            <h3>{t("conversation.creation.addResourcesSection")}</h3>
            {attachments}
          </section>
          {additional.length > 0 && (
            <Button
              unstyled
              ref={moreButton}
              className="composer-creation-more"
              aria-label={t("conversation.creation.moreAppsAriaLabel")}
              onClick={() => setMore(true)}
            >
              <span>{t("conversation.creation.moreApps")}</span>
              <ChevronRight />
            </Button>
          )}
        </>
      )}
    </div>
  );
}
