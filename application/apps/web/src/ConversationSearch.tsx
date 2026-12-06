import { useEffect, useRef, useState } from "react";
import { Search, MessageSquare, CornerDownRight } from "lucide-react";
import type { WorkspaceClient } from "./client.js";
import type {
  ConversationSearchPage,
  ConversationSearchHit,
} from "../../../packages/core/src/conversation-search.js";
import { searchPreview } from "./document-presentation.js";
import { Button, Dialog, Input } from "./components/ui/index.js";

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
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null);
  const backdropPointer = useRef(false);
  const outsidePanel = (x: number, y: number) => {
    const bounds = dialog.current?.getBoundingClientRect();
    return (
      !!bounds &&
      (x < bounds.left ||
        x > bounds.right ||
        y < bounds.top ||
        y > bounds.bottom)
    );
  };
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
      if (term.length > 200) setError("查找词请控制在 200 字符以内。");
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
                  : "对话暂时无法查找，请重试。",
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
      aria-label="查找当前对话"
      initialFocus={input}
      size="lg"
      onClose={onClose}
      onPointerDown={(e) => {
        backdropPointer.current =
          e.button === 0 &&
          e.target === e.currentTarget &&
          outsidePanel(e.clientX, e.clientY);
      }}
      onPointerCancel={() => {
        backdropPointer.current = false;
      }}
      onClick={(e) => {
        const dismiss =
          backdropPointer.current &&
          e.target === e.currentTarget &&
          outsidePanel(e.clientX, e.clientY);
        backdropPointer.current = false;
        if (dismiss) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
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
            aria-label="查找当前对话"
            placeholder="查找当前对话…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setResult(null);
              cursor.current = null;
              setPage(0);
              setSelected(0);
            }}
          />
        </label>
      </div>
      <div className="conversation-search-results">
        {!term && (
          <p className="conversation-search-empty">
            查找已保存的消息、批注评论和回复。
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {!!result?.hits.length && (
          <ul aria-label="对话查找结果">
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
                        ? "消息"
                        : hit.kind === "error"
                          ? "错误"
                          : "回复"}{" "}
                      ·{" "}
                      <time dateTime={hit.createdAt}>
                        {new Date(hit.createdAt).toLocaleString("zh-CN")}
                      </time>
                    </small>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        {loading && <p role="status">正在查找已保存的消息…</p>}
        {result && !loading && !error && !result.hits.length && (
          <p className="conversation-search-empty">
            {result.nextCursor
              ? "已查范围暂无匹配，更早消息尚未查找。"
              : "当前对话没有匹配的消息。"}
          </p>
        )}
        {result?.nextCursor && !error && (
          <Button
            unstyled
            className="conversation-search-more"
            disabled={loading}
            onClick={() => setPage((value) => value + 1)}
          >
            继续查找更早消息
          </Button>
        )}
        {error && term.length <= 200 && (
          <Button
            variant="link"
            className="text-button"
            disabled={loading}
            onClick={() => setPage((value) => value + 1)}
          >
            重试查找
          </Button>
        )}
      </div>
    </Dialog>
  );
}
