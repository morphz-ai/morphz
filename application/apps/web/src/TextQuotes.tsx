import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { t, useLocale } from "./i18n/index.js";
import { MessageSquarePlus, MessageCircle, X, ArrowUpLeft } from "lucide-react";
import type { InputDispatchMode } from "../../../packages/core/src/model.js";
import {
  defaultSendBindings,
  inputDispatchMode,
  sendGesture,
  type InterfacePreferences,
  type SendBindings,
  type SendGesture,
} from "./interface-preferences.js";
import { SendModeIcon } from "./ComposerSendButton.js";
import { Tooltip } from "./ui/Tooltip.js";
import {
  sameQuote,
  textQuotesSchema,
  quoteSourceLabel,
  authoredMessageText,
  type TextQuote,
  type TextQuoteSource,
} from "../../../packages/core/src/text-quotes.js";
import {
  captureTextQuote,
  locateTextQuote,
  locateTextQuoteField,
  revealTextQuote,
  quoteSource,
  type QuotePoint,
  type QuoteSelection,
} from "./text-quote-dom.js";
import {
  observeTextQuoteLayout,
  positionTextQuote,
  textQuoteRegion,
} from "./text-quote-layout.js";
import { Button, PopoverSurface, Textarea } from "./components/ui/index.js";

type CommentPoint = QuotePoint & { above?: boolean; start?: boolean };
const markerSize = 18;
const markerGap = 4;
type QuoteActions = {
  reveal?: { quote: TextQuote; token: string } | null;
  comment: (selection?: QuoteSelection | null) => string | undefined;
  joinReply?: (quote: TextQuote) => boolean;
  discuss?: (selection?: QuoteSelection | null) => void;
  offer: (selection: QuoteSelection | null) => void;
  edit: (id: string, point?: CommentPoint) => void;
  open: (id: string) => void;
  remove: (id: string) => void;
};
const Context = createContext<QuoteActions | null>(null);
export const useTextQuotes = () => useContext(Context);

/** One selection/comment controller for every work surface, never another composer. */
export function TextQuoteProvider({
  quotes,
  scope,
  disabled,
  reveal,
  onChange,
  onEngage,
  onFocusComposer,
  onOpen,
  onNotice,
  onSubmit,
  sendShortcut = "enter",
  sendBindings,
  sendDisabled = false,
  sendDisabledReason,
  hasExtraDraft = false,
  onDiscuss,
  discussionDisabled = true,
  discussionPanel,
  children,
}: {
  reveal?: { quote: TextQuote; token: string } | null;
  quotes: TextQuote[];
  scope: string;
  disabled: boolean;
  onChange: (quotes: TextQuote[]) => void;
  onEngage: () => void;
  onFocusComposer: () => void;
  onOpen: (quote: TextQuote) => void;
  onNotice: (text: string) => void;
  onSubmit?: (mode: InputDispatchMode) => void;
  sendShortcut?: InterfacePreferences["sendShortcut"];
  sendBindings?: SendBindings;
  sendDisabled?: boolean;
  sendDisabledReason?: string;
  hasExtraDraft?: boolean;
  onDiscuss?: (selection?: QuoteSelection | null) => void;
  discussionDisabled?: boolean;
  discussionPanel?: ReactNode;
  children?: ReactNode;
}) {
  useLocale();
  const latest = useRef({
    quotes,
    disabled,
    onChange,
    onEngage,
    onFocusComposer,
    onOpen,
    onNotice,
    onSubmit,
    sendShortcut,
    sendBindings,
    sendDisabled,
    onDiscuss,
    discussionDisabled,
  });
  latest.current = {
    quotes,
    disabled,
    onChange,
    onEngage,
    onFocusComposer,
    onOpen,
    onNotice,
    onSubmit,
    sendShortcut,
    sendBindings,
    sendDisabled,
    onDiscuss,
    discussionDisabled,
  };
  const [offer, setOffer] = useState<QuoteSelection | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    point: CommentPoint;
  } | null>(null);
  const [markers, setMarkers] = useState<
    { id: string; index: number; point: QuotePoint }[]
  >([]);
  const panel = useRef<HTMLDivElement>(null);
  const offerPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setOffer(null);
    setEditing(null);
  }, [scope]);
  useEffect(() => {
    if (
      !reveal ||
      ["message", "web", "surface", "cognitive-object"].includes(
        reveal.quote.source.kind,
      )
    )
      return;
    let finished = false;
    const highlight = () => {
      if (finished) return;
      finished = revealTextQuote(reveal.quote);
    };
    const observer = new MutationObserver(highlight);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-text-source"],
    });
    highlight();
    const timeout = setTimeout(() => {
      observer.disconnect();
      if (!finished)
        latest.current.onNotice(t("conversation.quotes.openImprecise"));
    }, 5000);
    return () => {
      clearTimeout(timeout);
      observer.disconnect();
    };
  }, [reveal?.token]);
  const finish = (focus = false) => {
    setEditing(null);
    if (focus) latest.current.onFocusComposer();
  };
  function edit(id: string, point?: CommentPoint) {
    if (latest.current.disabled) return;
    const quote = latest.current.quotes.find((q) => q.id === id);
    if (!quote) return;
    const rect = (
      locateTextQuote(quote) ?? locateTextQuoteField(quote)
    )?.getBoundingClientRect();
    latest.current.onEngage();
    setOffer(null);
    setEditing({
      id,
      point:
        point ??
        (rect && rect.bottom > 0 && rect.top < innerHeight
          ? { x: rect.right, y: rect.bottom, rect }
          : { x: innerWidth / 2, y: innerHeight / 2 }),
    });
  }
  function open(id: string) {
    const quote = latest.current.quotes.find((q) => q.id === id);
    if (!quote) return;
    setOffer(null);
    finish();
    latest.current.onOpen(quote);
  }
  function include(quote: TextQuote) {
    const current = latest.current;
    if (current.disabled) return;
    const existing = current.quotes.find((q) => sameQuote(q, quote));
    if (existing) return existing.id;
    const result = textQuotesSchema.safeParse([...current.quotes, quote]);
    if (!result.success) {
      current.onNotice(t("conversation.quotes.tooLong"));
      return;
    }
    current.quotes = result.data;
    current.onChange(result.data);
    return quote.id;
  }
  function comment(selection = captureTextQuote()) {
    if (!selection) return;
    const id = include(selection.quote);
    if (!id) return;
    latest.current.onEngage();
    setEditing({ id, point: selection.point });
    setOffer(null);
    window.getSelection()?.removeAllRanges();
    return id;
  }
  function joinReply(quote: TextQuote) {
    if (!include(quote)) return false;
    setEditing(null);
    setOffer(null);
    latest.current.onEngage();
    latest.current.onFocusComposer();
    return true;
  }
  function remove(id: string) {
    if (latest.current.disabled) return;
    latest.current.onEngage();
    latest.current.onChange(latest.current.quotes.filter((q) => q.id !== id));
    if (editing?.id === id) setEditing(null);
    // Removing the focused chip must not look like leaving the exchange.
    latest.current.onFocusComposer();
  }
  useEffect(() => {
    let frame = 0,
      dragging = false;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (
          dragging ||
          (latest.current.disabled && latest.current.discussionDisabled)
        )
          return;
        const selection = captureTextQuote();
        const range = selection?.range;
        const elementOfNode = (node: Node | undefined | null) =>
          node instanceof Element ? node : node?.parentElement;
        // Readers and documents retain their own highlight/note toolbar and
        // invoke the same comment action. Chromium triple-clicks on a final
        // block can place the raw range end on the parent article outside the
        // local menu container, so check both endpoints as well as ancestor.
        if (
          elementOfNode(range?.commonAncestorContainer)?.closest(
            "[data-quote-menu='local']",
          ) ||
          elementOfNode(range?.startContainer)?.closest(
            "[data-quote-menu='local']",
          ) ||
          elementOfNode(range?.endContainer)?.closest(
            "[data-quote-menu='local']",
          )
        ) {
          setOffer(null);
          return;
        }
        const el = elementOfNode(range?.commonAncestorContainer);
        // On touch devices, native selection handles and Copy/Translate menu
        // already sit right around <pre> selections; avoid sandwiching the code block.
        if (
          window.matchMedia?.("(pointer: coarse)").matches &&
          el?.closest("pre")
        ) {
          setOffer(null);
          return;
        }
        setOffer(selection);
      });
    };
    const press = () => {
      dragging = true;
    };
    const release = () => {
      dragging = false;
      update();
    };
    const outside = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || e.target.closest("[data-quote-ui]"))
        return;
      setEditing(null);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setEditing(null);
      setOffer(null);
      window.getSelection()?.removeAllRanges();
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    document.addEventListener("pointerdown", press);
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", release);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", release);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  useLayoutEffect(() => {
    if (!editing || !panel.current) return;
    const el = panel.current;
    return observeTextQuoteLayout(el, () =>
      positionTextQuote(el, editing.point),
    );
  }, [editing]);
  useLayoutEffect(() => {
    if (!offer || editing || !offerPanel.current) return;
    const el = offerPanel.current;
    return observeTextQuoteLayout(el, () =>
      positionTextQuote(
        el,
        offer.range
          ? {
              x: offer.range.getBoundingClientRect().right,
              y: offer.range.getBoundingClientRect().bottom,
              rect: offer.range.getBoundingClientRect(),
            }
          : offer.point,
      ),
    );
  }, [offer, editing]);
  useEffect(() => {
    if (!quotes.length) {
      setMarkers([]);
      CSS.highlights?.delete("morphz-text-quotes");
      return;
    }
    let frame = 0;
    const work = document.querySelector(".primary-panel");
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const ranges: Range[] = [];
        const next = quotes.flatMap((q, index) => {
          if (q.discussionReply) return [];
          const range = locateTextQuote(q),
            field = locateTextQuoteField(q),
            rect = range?.getClientRects()[0] ?? field?.getBoundingClientRect();
          if (range) ranges.push(range);
          if (
            !rect ||
            rect.bottom < 0 ||
            rect.top > innerHeight ||
            rect.right < 0
          )
            return [];
          // Don't place markers over a scrolled-out message or under another work surface.
          const at = document.elementFromPoint(
            Math.min(innerWidth - 1, Math.max(0, rect.left + 2)),
            Math.max(0, rect.top + 2),
          );
          const root = (field ?? range?.startContainer.parentElement)?.closest(
            "[data-text-source]",
          );
          if (
            !root ||
            (at && !root.contains(at) && !at.closest("[data-quote-ui]"))
          )
            return [];
          // Use the content column's gutter, never the selected word's inline x.
          // A word can start in the middle of a sentence; placing a badge before
          // that word masks the preceding text. Reader padding is usable gutter.
          const box = (field ?? root).getBoundingClientRect();
          const style = getComputedStyle(root);
          const left = box.left + (field ? 0 : parseFloat(style.paddingLeft));
          const right =
            box.right - (field ? 0 : parseFloat(style.paddingRight));
          const workBox = work?.getBoundingClientRect();
          const minX = Math.max(0, workBox?.left ?? 0);
          const maxX = Math.min(innerWidth, workBox?.right ?? innerWidth);
          const x =
            left - markerSize - markerGap >= minX
              ? left - markerSize - markerGap
              : right + markerGap + markerSize <= maxX
                ? right + markerGap
                : null;
          // Edge-to-edge surfaces keep their highlight and composer chip; never
          // cover text or the neighboring application to force in a badge.
          if (x === null) return [];
          return [
            {
              id: q.id,
              index,
              point: {
                x,
                y: Math.max(
                  4,
                  rect.top + Math.max(0, (rect.height - markerSize) / 2),
                ),
              },
            },
          ];
        });
        // Several selections on one line share a gutter, not the same hit area.
        const placed: typeof next = [];
        for (const marker of next.sort(
          (a, b) => a.point.y - b.point.y || a.index - b.index,
        )) {
          let overlap;
          while (
            (overlap = placed.find(
              (other) =>
                marker.point.x < other.point.x + markerSize + markerGap &&
                marker.point.x + markerSize + markerGap > other.point.x &&
                marker.point.y < other.point.y + markerSize + markerGap &&
                marker.point.y + markerSize + markerGap > other.point.y,
            ))
          )
            marker.point.y = overlap.point.y + markerSize + markerGap;
          if (marker.point.y + markerSize <= innerHeight - 4)
            placed.push(marker);
        }
        setMarkers(placed);
        if (typeof Highlight !== "undefined" && CSS.highlights)
          CSS.highlights.set("morphz-text-quotes", new Highlight(...ranges));
      });
    };
    update();
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, true);
    // Observe work-surface replacement, not our own portalled badges.
    const observer = new MutationObserver((records) => {
      if (
        records.some(
          (r) =>
            !(
              r.target instanceof Element ? r.target : r.target.parentElement
            )?.closest("[data-quote-ui]"),
        )
      )
        update();
    });
    if (work)
      observer.observe(work, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
      CSS.highlights?.delete("morphz-text-quotes");
    };
  }, [quotes, scope]);
  const quote = editing && quotes.find((q) => q.id === editing.id);
  const index = quote ? quotes.indexOf(quote) + 1 : 0;
  const host = document.querySelector(".app");
  return (
    <Context.Provider
      value={{
        comment,
        joinReply: disabled ? undefined : joinReply,
        discuss: discussionDisabled
          ? undefined
          : (selection) => {
              setOffer(null);
              setEditing(null);
              onDiscuss?.(selection);
            },
        offer: setOffer,
        edit,
        open,
        remove,
        reveal,
      }}
    >
      {children}
      {host &&
        createPortal(
          <>
            {(!disabled || !discussionDisabled) && !editing && offer && (
              <PopoverSurface
                ref={offerPanel}
                data-quote-ui="true"
                className="text-quote-select"
                role="toolbar"
                aria-label={t("conversation.quotes.toolbarLabel")}
                onPointerDown={(e) => e.preventDefault()}
              >
                <Button
                  unstyled
                  disabled={disabled}
                  onClick={() => comment(offer)}
                >
                  <MessageSquarePlus size={14} />
                  {t("conversation.quotes.addToChat")}
                </Button>
                {!discussionDisabled && (
                  <Button
                    unstyled
                    onClick={() => {
                      onDiscuss?.(offer);
                      setOffer(null);
                      setEditing(null);
                    }}
                  >
                    <MessageCircle size={14} />
                    {t("conversation.quotes.discuss")}
                  </Button>
                )}
              </PopoverSurface>
            )}
            {discussionPanel}
            {markers.map((m) => (
              <Button
                unstyled
                data-quote-ui="true"
                key={m.id}
                className="text-quote-marker"
                style={{ left: m.point.x, top: m.point.y }}
                aria-label={t("conversation.quotes.editCommentAria", {
                  index: m.index + 1,
                })}
                aria-expanded={editing?.id === m.id}
                disabled={disabled}
                onPointerDown={(e) => e.preventDefault()}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  if (editing?.id === m.id) finish(true);
                  else
                    edit(m.id, {
                      x: rect.right + markerGap,
                      y: rect.bottom,
                      start: true,
                    });
                }}
              >
                {m.index + 1}
              </Button>
            ))}
            {quote && editing && (() => {
              const effectiveSendDisabled = disabled || sendDisabled || !onSubmit;
              const isMac =
                typeof navigator !== "undefined" &&
                /Mac|iPhone|iPad/.test(navigator.platform);
              const hintText = t("conversation.quotes.editorHint", {
                shortcut:
                  sendShortcut === "mod-enter"
                    ? isMac
                      ? "⌘↵"
                      : "Ctrl+↵"
                    : "Enter",
              });
              const submitFromEditor = (mode: InputDispatchMode) => {
                if (
                  latest.current.disabled ||
                  latest.current.sendDisabled ||
                  !latest.current.onSubmit
                )
                  return;
                setEditing(null);
                latest.current.onSubmit(mode);
              };
              return (
                <div
                  ref={panel}
                  data-quote-ui="true"
                  className="text-quote-editor"
                  role="dialog"
                  aria-label={t("conversation.quotes.commentDialogAria", {
                    index,
                  })}
                  onBlur={(event) => {
                    if (
                      !panel.current?.contains(
                        event.relatedTarget as Node | null,
                      )
                    ) {
                      setEditing((current) =>
                        current?.id === quote.id ? null : current,
                      );
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      finish(true);
                    }
                  }}
                >
                  <Textarea
                    unstyled
                    key={quote.id}
                    autoFocus
                    rows={2}
                    aria-label={t("conversation.quotes.commentOptionalAria", {
                      index,
                    })}
                    aria-keyshortcuts={
                      sendShortcut === "mod-enter"
                        ? "Control+Enter Meta+Enter Alt+Enter"
                        : "Enter Alt+Enter"
                    }
                    placeholder={t("conversation.quotes.commentPlaceholder")}
                    maxLength={10000}
                    disabled={disabled}
                    value={quote.comment}
                    onKeyDown={(event) => {
                      if (
                        event.nativeEvent.isComposing ||
                        event.keyCode === 229
                      )
                        return;
                      const mode = inputDispatchMode(
                        event.nativeEvent,
                        latest.current.sendShortcut,
                        latest.current.sendBindings,
                      );
                      if (!mode) return;
                      event.preventDefault();
                      event.stopPropagation();
                      submitFromEditor(mode);
                    }}
                    onChange={(e) =>
                      onChange(
                        quotes.map((q) =>
                          q.id === quote.id
                            ? { ...q, comment: e.target.value }
                            : q,
                        ),
                      )
                    }
                  />
                  <div className="text-quote-editor-bar">
                    <span className="text-quote-editor-hint" aria-hidden="true">
                      {hintText}
                    </span>
                    <QuoteEditorSendButton
                      disabled={effectiveSendDisabled}
                      disabledReason={sendDisabledReason}
                      ready={Boolean(quote.comment.trim() || hasExtraDraft)}
                      hasExtraDraft={hasExtraDraft}
                      shortcut={sendShortcut}
                      bindings={sendBindings}
                      onSend={submitFromEditor}
                    />
                  </div>
                </div>
              );
            })()}
          </>,
          host,
        )}
    </Context.Provider>
  );
}

function QuoteEditorSendButton({
  disabled,
  disabledReason,
  ready,
  hasExtraDraft,
  shortcut,
  bindings = defaultSendBindings,
  onSend,
}: {
  disabled: boolean;
  disabledReason?: string;
  ready: boolean;
  hasExtraDraft: boolean;
  shortcut: InterfacePreferences["sendShortcut"];
  bindings?: SendBindings;
  onSend: (mode: InputDispatchMode) => void;
}) {
  useLocale();
  const [gesture, setGesture] = useState<SendGesture>("primary");
  useEffect(() => {
    const update = (event: KeyboardEvent) => {
      if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) return;
      setGesture(sendGesture(event, shortcut) ?? "primary");
    };
    const reset = () => setGesture("primary");
    window.addEventListener("keydown", update, true);
    window.addEventListener("keyup", update, true);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", update, true);
      window.removeEventListener("keyup", update, true);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [shortcut]);

  const mode = bindings[gesture];
  const label =
    mode === "parallel"
      ? t("conversation.send.parallel")
      : mode === "follow_up"
        ? t("conversation.send.followUp")
        : mode === "interrupt" && gesture !== "primary"
          ? t("conversation.send.interrupt")
          : hasExtraDraft
            ? t("conversation.quotes.sendWithDraft")
            : t("conversation.quotes.send");
  const unavailable = disabled ? disabledReason : undefined;
  return (
    <Tooltip label={unavailable ? "" : label}>
      <Button
        unstyled
        type="button"
        className="text-quote-editor-send"
        aria-label={label}
        data-dispatch-mode={mode}
        data-ready={ready || undefined}
        title={unavailable}
        disabled={disabled}
        onPointerDown={(event) => event.preventDefault()}
        onPointerEnter={(event) =>
          setGesture(sendGesture(event, shortcut) ?? "primary")
        }
        onClick={(event) => {
          const clicked = sendGesture(event, shortcut);
          if (clicked) onSend(bindings[clicked]);
        }}
      >
        <SendModeIcon mode={mode} />
      </Button>
    </Tooltip>
  );
}

export function TextQuoteDrafts({
  quotes,
  disabled,
}: {
  quotes: TextQuote[];
  disabled: boolean;
}) {
  useLocale();
  const actions = useTextQuotes();
  return (
    <div
      className="text-quote-drafts"
      data-quote-ui="true"
      role="group"
      aria-label={t("conversation.quotes.draftsGroupLabel")}
    >
      {quotes.map((q, index) => (
        <div className="text-quote-chip" key={q.id}>
          {q.discussionReply ? (
            <Button
              unstyled
              className="text-quote-reply"
              title={q.discussionReply.text}
              aria-label={t("conversation.quotes.viewReplyAria", {
                index: index + 1,
              })}
              onClick={() => actions?.open(q.id)}
            >
              <span className="text-quote-number">{index + 1}</span>
              <span>
                {q.discussionReply.text.trimStart().split("\n", 1)[0]}
              </span>
            </Button>
          ) : (
            <>
              <Button
                unstyled
                className="text-quote-source"
                title={t("conversation.quotes.viewSourceTitle", {
                  source: quoteSourceLabel(q.source),
                  editing: q.draft ? t("conversation.quotes.editingSuffix") : "",
                })}
                aria-label={t("conversation.quotes.viewSourceAria", {
                  index: index + 1,
                })}
                onClick={() => actions?.open(q.id)}
              >
                <span className="text-quote-number">{index + 1}</span>
              </Button>
              <Button
                unstyled
                className="text-quote-edit"
                disabled={disabled}
                title={`${quoteSourceLabel(q.source)}${q.draft ? t("conversation.quotes.editingSuffix") : ""}\n${q.text}${q.comment ? `\n${q.comment}` : ""}`}
                aria-label={t("conversation.quotes.editCommentAria", {
                  index: index + 1,
                })}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  actions?.edit(q.id, { x: r.right, y: r.top, above: true });
                }}
              >
                <span>{q.comment || q.text}</span>
                {q.comment && (
                  <span
                    className="text-quote-comment-dot"
                    aria-label={t("conversation.quotes.commentedAria")}
                  />
                )}
              </Button>
            </>
          )}
          <Button
            unstyled
            className="text-quote-remove"
            disabled={disabled}
            aria-label={t("conversation.quotes.removeAria", {
              index: index + 1,
            })}
            onClick={() => actions?.remove(q.id)}
          >
            <X size={13} />
          </Button>
        </div>
      ))}
    </div>
  );
}
export function SentTextQuotes({
  quotes,
  onOpen,
  message,
}: {
  quotes: TextQuote[];
  onOpen: (q: TextQuote) => void;
  message?: { source: TextQuoteSource; body: string };
}) {
  useLocale();
  const comments = message
    ? authoredMessageText({ body: message.body, textQuotes: quotes }).comments
    : [];
  return (
    <div
      className="sent-text-quotes"
      aria-label={t("conversation.quotes.sentGroupLabel")}
    >
      {quotes.map((q, index) => (
        <SentTextQuote
          key={q.id}
          quote={q}
          index={index}
          onOpen={onOpen}
          commentSource={
            message && quoteSource(message.source, comments[index]!.start)
          }
        />
      ))}
    </div>
  );
}

/** Truncate only the presentation; the source locator and submitted text stay whole. */
function SentTextQuote({
  quote,
  index,
  onOpen,
  commentSource,
}: {
  quote: TextQuote;
  index: number;
  onOpen: (quote: TextQuote) => void;
  commentSource?: ReturnType<typeof quoteSource>;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const id = useId();
  const entry = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  function cancelClose() {
    clearTimeout(closeTimer.current);
  }
  function show() {
    cancelClose();
    setOpen(true);
  }
  function deferClose() {
    cancelClose();
    // Allow the pointer to cross the small gap into the readable/scrollable panel.
    closeTimer.current = setTimeout(() => {
      if (!entry.current?.contains(document.activeElement)) setOpen(false);
    }, 160);
  }
  function closeToTrigger() {
    cancelClose();
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  }
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  useLayoutEffect(() => {
    const element = panel.current;
    const anchor = trigger.current;
    if (!open || !element || !anchor) return;
    element.showPopover();
    function position() {
      if (!element || !anchor) return;
      const area = textQuoteRegion(element);
      const rect = anchor.getBoundingClientRect();
      const top = rect.top / area.zoom,
        bottom = rect.bottom / area.zoom;
      const below = area.bottom - bottom - 8;
      const above = top - area.top - 8;
      const placeBelow =
        below >= Math.min(240, (area.bottom - area.top) / 2) || below >= above;
      const availableWidth = Math.max(0, area.right - area.left);
      const availableHeight = Math.max(0, area.bottom - area.top);
      element.style.visibility =
        availableWidth && availableHeight ? "" : "hidden";
      element.style.maxWidth = `${availableWidth}px`;
      element.style.maxHeight = `${Math.max(1, Math.min(availableHeight, placeBelow ? below : above))}px`;
      const width = element.offsetWidth,
        height = element.offsetHeight;
      element.style.left = `${Math.max(area.left, Math.min(rect.left / area.zoom, area.right - width))}px`;
      element.style.top = `${Math.max(area.top, Math.min(placeBelow ? bottom + 6 : top - height - 6, area.bottom - height))}px`;
    }
    const stopLayout = observeTextQuoteLayout(element, position);
    const resize = new ResizeObserver(position);
    resize.observe(element);
    for (let node: HTMLElement | null = anchor; node; node = node.parentElement)
      resize.observe(node);
    const outside = (event: Event) => {
      if (!entry.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeToTrigger();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      element.hidePopover();
      stopLayout();
      resize.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return (
    <div className="sent-text-quote-entry" ref={entry}>
      <div
        className="sent-text-quote-card"
        data-quote-ignore="true"
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") show();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") deferClose();
        }}
        onFocus={show}
        onBlur={(event) => {
          if (!entry.current?.contains(event.relatedTarget)) deferClose();
        }}
      >
        <Button
          unstyled
          className="sent-text-quote"
          ref={trigger}
          title={t("conversation.quotes.viewSourceTitle", {
            source: quoteSourceLabel(quote.source),
            editing: "",
          })}
          aria-label={
            quote.discussionReply
              ? t("conversation.quotes.viewSourceWithReplyAria", {
                  index: index + 1,
                })
              : t("conversation.quotes.viewSourceAria", { index: index + 1 })
          }
          aria-controls={open ? id : undefined}
          onClick={() => {
            cancelClose();
            setOpen(false);
            onOpen(quote);
          }}
        >
          <span className="text-quote-number">{index + 1}</span>
          <span>
            {quote.source.kind !== "message" && (
              <small>{quoteSourceLabel(quote.source)}</small>
            )}
            <span>{quote.discussionReply?.text ?? quote.text}</span>
          </span>
          <ArrowUpLeft size={14} aria-hidden="true" />
        </Button>
        <Button
          unstyled
          className="sent-text-quote-preview-toggle"
          aria-label={t("conversation.quotes.readFullAria", {
            index: index + 1,
          })}
          aria-expanded={open}
          aria-controls={id}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            cancelClose();
            setOpen(!open);
          }}
        >
          {t("conversation.quotes.fullText")}
        </Button>
      </div>
      <PopoverSurface
        id={id}
        className="sent-text-quote-preview"
        ref={panel}
        popover="manual"
        inert={!open}
        role="region"
        aria-label={t("conversation.quotes.fullRegionAria", {
          index: index + 1,
        })}
        tabIndex={0}
        data-quote-ignore="true"
        onPointerEnter={cancelClose}
        onPointerLeave={(event) => {
          if (event.pointerType !== "touch") deferClose();
        }}
        onFocus={cancelClose}
        onBlur={(event) => {
          if (!entry.current?.contains(event.relatedTarget)) deferClose();
        }}
      >
        <header>
          <small>{quoteSourceLabel(quote.source)}</small>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("conversation.quotes.closeFullAria")}
            onClick={closeToTrigger}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </header>
        <div className="sent-text-quote-preview-text">{quote.text}</div>
        {quote.discussionReply && (
          <div className="sent-text-quote-preview-text text-quote-preview-reply">
            {quote.discussionReply.text}
          </div>
        )}
      </PopoverSurface>
      {quote.comment && (
        <p className="text-quote-comment" {...commentSource}>
          {quote.comment}
        </p>
      )}
    </div>
  );
}
