import { useEffect, useRef, useState } from "react";
import { Search, MessageSquare, CornerDownRight, X } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import type {
  ConversationSearchPage,
  ConversationSearchHit,
} from "../../../packages/core/src/conversation-search.js";
import { searchPreview } from "./document-presentation.js";
import { Button, Dialog, FieldError, Input } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";

function renderHighlightedPreview(text: string, term: string) {
  const needle = term.trim();
  if (!needle || needle.length > 200) return text;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "giu"));
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    part.toLowerCase() === needle.toLowerCase() ? (
      <mark className="conversation-search-highlight" key={index}>
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

/** Disposable, identity-bound read task. Does not write a draft, select a
 * Session, subscribe to output, or treat a bounded page as all history. */
export function ConversationSearch({
  client,
  projectId,
  conversationId,
  onClose,
  onReveal,
}: {
  client: WorkspaceClient;
  projectId: string;
  conversationId: string;
  onClose(): void;
  onReveal(messageId: string): void;
}) {
  const locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(""),
    [result, setResult] = useState<ConversationSearchPage | null>(null);
  const [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [selected, setSelected] = useState(0);
  const [page, setPage] = useState(0);
  const read = useRef(client.searchConversation);
  read.current = client.searchConversation;
  const cursor = useRef<ConversationSearchPage["nextCursor"]>(null);
  const term = query.trim();
  useEffect(() => {
    setResult(null);
    cursor.current = null;
    setPage(0);
    setSelected(0);
  }, [
    projectId,
    conversationId,
    client.boot?.csrfToken,
    client.conversationSearchGeneration,
  ]);
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    if (!term || term.length > 200) {
      setLoading(false);
      if (term.length > 200) setError(t("conversation.search.tooLong"));
      return;
    }
    setLoading(true);
    const timer = setTimeout(
      () => {
        void read
          .current(
            {
              projectId,
              conversationId,
              query: term,
              ...(page && cursor.current ? { before: cursor.current } : {}),
            },
            abort.signal,
          )
          .then((value) => {
            if (abort.signal.aborted) return;
            cursor.current = value.nextCursor;
            setResult((old) =>
              page && old
                ? {
                    ...value,
                    scanned: old.scanned + value.scanned,
                    hits: [
                      ...new Map(
                        [...old.hits, ...value.hits].map((hit) => [
                          hit.messageId,
                          hit,
                        ]),
                      ).values(),
                    ],
                  }
                : value,
            );
          })
          .catch((cause) => {
            if (!abort.signal.aborted)
              setError(
                cause instanceof Error
                  ? cause.message
                  : t("conversation.search.failed"),
              );
          })
          .finally(() => {
            if (!abort.signal.aborted) setLoading(false);
          });
      },
      page ? 0 : 180,
    );
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [
    term,
    page,
    projectId,
    conversationId,
    client.boot?.csrfToken,
    client.conversationSearchGeneration,
  ]);
  const open = (hit?: ConversationSearchHit) => {
    if (!hit) return;
    onClose();
    onReveal(hit.messageId);
  };
  return (
    <Dialog
      ref={dialog}
      className="conversation-search-dialog"
      aria-label={t("conversation.search.label")}
      lightDismiss
      initialFocus={input}
      size="lg"
      onClose={onClose}
      onKeyDown={(e) => {
        if (
          e.nativeEvent.isComposing ||
          e.keyCode === 229 ||
          e.target instanceof HTMLSelectElement
        )
          return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          if (!result?.hits.length) return;
          e.preventDefault();
          const next = Math.max(
            0,
            Math.min(
              result.hits.length - 1,
              selected + (e.key === "ArrowDown" ? 1 : -1),
            ),
          );
          setSelected(next);
          const target = dialog.current?.querySelector<HTMLElement>(
            `[data-search-index="${next}"]`,
          );
          target?.scrollIntoView({ block: "nearest" });
          if (e.target !== input.current) {
            target?.focus({ preventScroll: true });
          }
        } else if (e.key === "Enter" && e.target === input.current) {
          e.preventDefault();
          open(result?.hits[selected]);
        }
      }}
    >
      <div className="conversation-search-heading">
        <label className="search-field">
          <Search aria-hidden="true" />
          <Input
            unstyled
            ref={input}
            aria-label={t("conversation.search.label")}
            placeholder={t("conversation.search.placeholder")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setResult(null);
              cursor.current = null;
              setPage(0);
              setSelected(0);
            }}
          />
          {query && (
            <Button
              type="button"
              tabIndex={-1}
              variant="ghost"
              size="icon-sm"
              aria-label={t("conversation.search.clear")}
              title={t("conversation.search.clear")}
              onClick={() => {
                setQuery("");
                setResult(null);
                cursor.current = null;
                setPage(0);
                setSelected(0);
                input.current?.focus({ preventScroll: true });
              }}
            >
              <X size={14} aria-hidden="true" />
            </Button>
          )}
        </label>
      </div>
      <div className="conversation-search-results">
        {!term && (
          <p className="conversation-search-empty">
            {t("conversation.search.emptyHint")}
          </p>
        )}
        {error && (
          <FieldError className="flex items-center justify-between gap-2">
            <span>{error}</span>
            {term.length <= 200 && (
              <Button
                variant="link"
                size="xs"
                disabled={loading}
                onClick={() => setPage((value) => value + 1)}
              >
                {t("conversation.search.retry")}
              </Button>
            )}
          </FieldError>
        )}
        {!!result?.hits.length && (
          <ul aria-label={t("conversation.search.resultsLabel")}>
            {result.hits.map((hit, index) => (
              <li key={hit.messageId}>
                <Button
                  unstyled
                  data-search-index={index}
                  data-selected={index === selected}
                  onPointerEnter={() => setSelected(index)}
                  onFocus={() => setSelected(index)}
                  onClick={() => open(hit)}
                >
                  {hit.kind === "input" ? (
                    <MessageSquare size={16} aria-hidden="true" />
                  ) : (
                    <CornerDownRight size={16} aria-hidden="true" />
                  )}
                  <span>
                    <span className="conversation-search-preview">
                      {renderHighlightedPreview(
                        hit.kind === "input" || /[*_`#]/u.test(term)
                          ? hit.preview
                          : searchPreview(hit.preview, "", term, {
                              kind: "message",
                            }),
                        term,
                      )}
                    </span>
                    <small>
                      {hit.kind === "input"
                        ? t("conversation.search.kindInput")
                        : hit.kind === "error"
                          ? t("conversation.search.kindError")
                          : t("conversation.search.kindReply")}{" "}
                      ·{" "}
                      <time dateTime={hit.createdAt}>
                        {new Date(hit.createdAt).toLocaleString(intlLocale(locale))}
                      </time>
                    </small>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        {loading && <p role="status">{t("conversation.search.loading")}</p>}
        {result && !loading && !error && !result.hits.length && (
          <p className="conversation-search-empty">
            {result.nextCursor
              ? t("conversation.search.noMatchesMore")
              : t("conversation.search.noMatches")}
          </p>
        )}
        {result?.nextCursor && !error && (
          <Button
            variant="secondary"
            size="sm"
            className="conversation-search-more"
            disabled={loading}
            onClick={() => setPage((value) => value + 1)}
          >
            {t("conversation.search.loadMore")}
          </Button>
        )}
      </div>
    </Dialog>
  );
}
