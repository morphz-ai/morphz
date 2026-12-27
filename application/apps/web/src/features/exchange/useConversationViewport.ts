import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { Workspace } from "../../../../../packages/core/src/model.js";
import type { LiveMessage } from "../../../../../packages/core/src/live-conversation.js";
import {
  quotedMessageId,
  type TextQuote,
} from "../../../../../packages/core/src/text-quotes.js";
import type { WorkspaceClient } from "../../client.js";
import { t } from "../../i18n/index.js";
import type { ReplyReceipt } from "../../conversation-read.js";
import { shouldFollow } from "../../interaction.js";
import { locateTextQuote } from "../../text-quote-dom.js";

export type ExchangePosition = {
  top: number;
  following: boolean;
  revealed: string | null;
};

type ReadingAnchor = {
  node: HTMLElement;
  messageId: string;
  offsetInScroller: number;
};

type ProgrammaticScroll = {
  top: number;
  following: boolean;
};

function captureReadingAnchor(
  el: HTMLElement,
  preferred?: HTMLElement | null,
): ReadingAnchor | null {
  if (el.clientHeight <= 0) return null;
  const elRect = el.getBoundingClientRect();
  const scrollerTop = elRect.top;
  if (
    preferred &&
    preferred.isConnected &&
    el.contains(preferred) &&
    preferred.dataset.messageId
  ) {
    return {
      node: preferred,
      messageId: preferred.dataset.messageId,
      offsetInScroller: preferred.getBoundingClientRect().top - scrollerTop,
    };
  }
  const messages = el.querySelectorAll<HTMLElement>("[data-message-id]");
  if (!messages.length) return null;
  let lo = 0;
  let hi = messages.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (messages[mid]!.getBoundingClientRect().bottom > scrollerTop + 1) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (found === -1) return null;
  let chosen = messages[found]!;
  let chosenRect = chosen.getBoundingClientRect();
  if (chosenRect.bottom <= scrollerTop + 16 && found + 1 < messages.length) {
    const next = messages[found + 1]!;
    const nextRect = next.getBoundingClientRect();
    if (nextRect.top < elRect.bottom) {
      chosen = next;
      chosenRect = nextRect;
    }
  }
  const messageId = chosen.dataset.messageId;
  if (!messageId) return null;
  return {
    node: chosen,
    messageId,
    offsetInScroller: chosenRect.top - scrollerTop,
  };
}

const viewportRegistration = Symbol("conversation viewport registration");

type ConversationViewportStateOptions = {
  conversationId: string;
  focused: boolean;
  focusedArtifactId?: string;
  focusedApplicationId?: string;
  focusedCognitiveKey?: string;
  positions: Map<string, ExchangePosition>;
  revealInputId: string | null;
  revealFollow?: boolean;
};

/** Register the reading state before the renderer builds its timeline. */
export function useConversationViewportState({
  conversationId,
  focused,
  focusedArtifactId,
  focusedApplicationId,
  focusedCognitiveKey,
  positions,
  revealInputId,
  revealFollow = true,
}: ConversationViewportStateOptions) {
  const scroller = useRef<HTMLElement>(null);
  const prependPosition = useRef<{
    key: string;
    height: number;
    top: number;
  } | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierCompletion, setEarlierCompletion] = useState(0);
  const [earlierError, setEarlierError] = useState("");
  const revealedQuote = useRef<string | null>(null);
  const loadingQuote = useRef<string | null>(null);
  const latestButton = useRef<HTMLButtonElement>(null);
  const positionKey =
    focused && focusedCognitiveKey !== undefined
      ? JSON.stringify(["cognitive", conversationId, focusedCognitiveKey])
      : conversationId +
        (focused
          ? ":focus:" + (focusedArtifactId ?? focusedApplicationId)
          : ":all");
  const saved = positions.get(positionKey);
  const previousPositionKey = useRef(positionKey);
  const following = useRef(saved?.following ?? true);
  const initialized = useRef(false);
  const revealed = useRef(saved?.revealed ?? revealInputId);
  const programmaticScroll = useRef<ProgrammaticScroll | null>(null);
  const readingAnchor = useRef<ReadingAnchor | null>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(!following.current);
  return {
    scroller,
    latestButton,
    loadingEarlier,
    earlierError,
    awayFromLatest,
    // Only the commit hook consumes this render's private registration handle.
    [viewportRegistration]: {
      positions,
      revealInputId,
      revealFollow,
      prependPosition,
      revealedQuote,
      loadingQuote,
      previousPositionKey,
      following,
      initialized,
      revealed,
      programmaticScroll,
      readingAnchor,
      positionKey,
      saved,
      setLoadingEarlier,
      earlierCompletion,
      setEarlierCompletion,
      setEarlierError,
      setAwayFromLatest,
    },
  };
}

type ConversationViewportState = ReturnType<
  typeof useConversationViewportState
>;
type ConversationViewportCommitOptions = {
  contentVersion: string;
  readVersion: string;
  receipts: ReplyReceipt[];
  onRead: (receipts: ReplyReceipt[]) => void;
  onFocusComposer?: () => void;
  onLoadEarlierHistory?: () => Promise<void>;
  quoteReveal?: { quote: TextQuote; token: string } | null;
  onQuoteUnavailable?: (reason?: string) => void;
  focused: boolean;
  allInputs: Workspace["inputs"];
  messages: LiveMessage[];
  hasEarlierHistory?: boolean;
  setAllHistory: Dispatch<SetStateAction<boolean>>;
  client: Pick<WorkspaceClient, "loadHistoryUntil">;
};

/** Commit reading/navigation state; observe content geometry after layout. */
export function useConversationViewportCommit(
  viewport: ConversationViewportState,
  {
    contentVersion,
    readVersion,
    receipts,
    onRead,
    onFocusComposer,
    onLoadEarlierHistory,
    quoteReveal,
    onQuoteUnavailable,
    focused,
    allInputs,
    messages,
    hasEarlierHistory,
    setAllHistory,
    client,
  }: ConversationViewportCommitOptions,
) {
  const { scroller, latestButton, loadingEarlier } = viewport;
  const {
    positions,
    revealInputId,
    revealFollow,
    prependPosition,
    revealedQuote,
    loadingQuote,
    previousPositionKey,
    following,
    initialized,
    revealed,
    programmaticScroll,
    readingAnchor,
    positionKey,
    saved,
    setLoadingEarlier,
    earlierCompletion,
    setEarlierCompletion,
    setEarlierError,
    setAwayFromLatest,
  } = viewport[viewportRegistration];
  async function loadEarlier() {
    if (
      !onLoadEarlierHistory ||
      loadingEarlier ||
      prependPosition.current?.key === positionKey
    )
      return;
    const el = scroller.current;
    if (el) {
      readingAnchor.current = null;
      const top = el.scrollTop;
      prependPosition.current = {
        key: positionKey,
        height: el.scrollHeight,
        top,
      };
      // The explicit button may have just scrolled into view, before its
      // native scroll event is delivered. Consume that position now so a
      // late event cannot request another page after this request settles.
      positions.set(positionKey, {
        top,
        following: following.current,
        revealed: revealed.current,
      });
    }
    setLoadingEarlier(true);
    setEarlierError("");
    try {
      await onLoadEarlierHistory();
    } catch (error) {
      prependPosition.current = null;
      setEarlierError(
        error instanceof Error
          ? error.message
          : t("conversation.viewport.loadEarlierError"),
      );
    } finally {
      setLoadingEarlier(false);
      // A fast page can keep the same visible content while React batches
      // loading true/false away. Its completion must still commit the saved
      // reading anchor and release the synchronous next-page guard.
      setEarlierCompletion((value) => value + 1);
    }
  }
  function acknowledgeVisibleReplies() {
    if (
      following.current &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      !document.querySelector("dialog[open]")
    )
      onRead(receipts);
  }
  function updateLatestIndicator() {
    if (following.current) {
      // Move focus before removing its button. A detached focused control
      // otherwise looks like leaving the unpinned exchange. Do not steal
      // focus when ordinary scrolling or new content reaches the bottom.
      if (latestButton.current === document.activeElement) {
        onFocusComposer?.();
        if (latestButton.current === document.activeElement)
          scroller.current?.focus({ preventScroll: true });
      }
      acknowledgeVisibleReplies();
    }
    setAwayFromLatest(!following.current);
  }
  const followBottom = (el: HTMLElement) => {
    readingAnchor.current = null;
    const beforeTop = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    const afterTop = el.scrollTop;
    if (afterTop !== beforeTop) {
      programmaticScroll.current = { top: afterTop, following: true };
    }
    return afterTop;
  };
  const reconcileReadingAnchor = (el: HTMLElement) => {
    if (following.current || prependPosition.current || el.clientHeight <= 0)
      return;
    const anchor = readingAnchor.current;
    if (!anchor) {
      if (el.scrollTop > 0) {
        readingAnchor.current = captureReadingAnchor(el);
      }
      return;
    }
    if (el.scrollTop <= 0) {
      readingAnchor.current = captureReadingAnchor(el);
      return;
    }
    const target =
      anchor.node.isConnected && el.contains(anchor.node)
        ? anchor.node
        : el.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(anchor.messageId)}"]`,
          );
    if (!target) {
      readingAnchor.current = captureReadingAnchor(el);
      return;
    }
    const elTop = el.getBoundingClientRect().top;
    const currentOffset = target.getBoundingClientRect().top - elTop;
    const delta = currentOffset - anchor.offsetInScroller;
    if (Math.abs(delta) <= 0.5) return;
    const beforeTop = el.scrollTop;
    const requestedTop = Math.max(0, beforeTop + delta);
    el.scrollTop = requestedTop;
    const afterTop = el.scrollTop;
    if (afterTop !== beforeTop) {
      programmaticScroll.current = { top: afterTop, following: false };
    }
    if (Math.abs(afterTop - requestedTop) > 1) {
      anchor.offsetInScroller = target.getBoundingClientRect().top - elTop;
    }
    anchor.node = target;
    positions.set(positionKey, {
      top: afterTop,
      following: false,
      revealed: revealed.current,
    });
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (previousPositionKey.current !== positionKey) {
      initialized.current = false;
      following.current = saved?.following ?? true;
      revealed.current = saved?.revealed ?? revealInputId;
      programmaticScroll.current = null;
      readingAnchor.current = null;
      previousPositionKey.current = positionKey;
    }
    // Initial restore and explicit navigation must settle before paint. Normal
    // stream growth follows in ResizeObserver, after the browser lays it out;
    // reading scrollHeight here forces the whole message DOM to lay out during
    // each React commit, including the nested read-receipt commit.
    const revealChanged = !!revealInputId && revealed.current !== revealInputId;
    const commitPosition = !initialized.current || revealChanged;
    if (!initialized.current && saved) {
      programmaticScroll.current = null;
      el.scrollTop = saved.top;
      if (!following.current) {
        readingAnchor.current = captureReadingAnchor(el);
      }
    }
    if (revealChanged && revealFollow) {
      following.current = true;
      readingAnchor.current = null;
    }
    if (following.current && commitPosition) {
      followBottom(el);
    } else if (!following.current) {
      reconcileReadingAnchor(el);
    }
    revealed.current = revealInputId;
    initialized.current = true;
    updateLatestIndicator();
    if (commitPosition)
      positions.set(positionKey, {
        top: el.scrollTop,
        following: following.current,
        revealed: revealed.current,
      });
  }, [
    contentVersion,
    readVersion,
    revealInputId,
    revealFollow,
    positionKey,
    onRead,
  ]);
  useLayoutEffect(() => {
    const el = scroller.current;
    const old = prependPosition.current;
    if (!el || !old || old.key !== positionKey || loadingEarlier) return;
    following.current = false;
    programmaticScroll.current = null;
    el.scrollTop = old.top + el.scrollHeight - old.height;
    readingAnchor.current = captureReadingAnchor(el);
    positions.set(positionKey, {
      top: el.scrollTop,
      following: false,
      revealed: revealed.current,
    });
    setAwayFromLatest(true);
    prependPosition.current = null;
  }, [contentVersion, loadingEarlier, earlierCompletion, positionKey]);
  useEffect(() => {
    const read = () => acknowledgeVisibleReplies();
    document.addEventListener("visibilitychange", read);
    window.addEventListener("focus", read);
    document.addEventListener("focusin", read);
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("focus", read);
      document.removeEventListener("focusin", read);
    };
  }, [readVersion, positionKey, onRead]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observed = new WeakSet<Element>();
    let observedContent: Element | null = null;
    const observer = new ResizeObserver(() => {
      if (following.current) {
        const top = followBottom(el);
        positions.set(positionKey, {
          top,
          following: true,
          revealed: revealed.current,
        });
      } else if (!prependPosition.current) {
        reconcileReadingAnchor(el);
      }
    });
    const observeContent = () => {
      if (observedContent?.isConnected) return;
      const content = el.querySelector(".conversation-messages");
      if (content) {
        observedContent = content;
        if (!observed.has(content)) {
          observed.add(content);
          observer.observe(content);
        }
      } else {
        observedContent = null;
      }
    };
    observer.observe(el);
    observeContent();
    const mutations = new MutationObserver(() => {
      observeContent();
    });
    mutations.observe(el, { childList: true, subtree: true });
    return () => {
      mutations.disconnect();
      observer.disconnect();
    };
  }, [positionKey]);
  useLayoutEffect(() => {
    if (!quoteReveal || revealedQuote.current === quoteReveal.token) return;
    const quote = quoteReveal.quote.source;
    if (quote.kind !== "message") return;
    const el = scroller.current;
    const entryId = quotedMessageId(quote.messageId);
    const message = el?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(quote.messageId)}"],[data-message-id="${CSS.escape(entryId)}"]`,
    );
    if (!message) {
      if (
        focused &&
        (allInputs.some((item) => item.id === quote.messageId) ||
          messages.some(
            (item) => item.id === quote.messageId || item.id === entryId,
          ))
      ) {
        setAllHistory(true);
      } else if (
        hasEarlierHistory &&
        loadingQuote.current !== quoteReveal.token
      ) {
        loadingQuote.current = quoteReveal.token;
        void client.loadHistoryUntil(entryId).then(
          (found) => {
            if (!found) {
              revealedQuote.current = quoteReveal.token;
              onQuoteUnavailable?.();
            }
          },
          (error: unknown) => {
            revealedQuote.current = quoteReveal.token;
            onQuoteUnavailable?.(
              error instanceof Error ? error.message : undefined,
            );
          },
        );
      } else {
        if (loadingQuote.current !== quoteReveal.token) {
          revealedQuote.current = quoteReveal.token;
          onQuoteUnavailable?.();
        }
      }
      return;
    }
    revealedQuote.current = quoteReveal.token;
    // A source jump is explicit navigation, not a request to follow new output.
    following.current = false;
    programmaticScroll.current = null;
    el!.scrollTop +=
      message.getBoundingClientRect().top -
      el!.getBoundingClientRect().top -
      24;
    readingAnchor.current = captureReadingAnchor(el!, message);
    setAwayFromLatest(true);
    positions.set(positionKey, {
      top: el!.scrollTop,
      following: false,
      revealed: revealed.current,
    });
    const range = locateTextQuote(quoteReveal.quote);
    if (range) {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    }
    message.setAttribute("data-quote-revealed", "true");
    const timeout = window.setTimeout(
      () => message.removeAttribute("data-quote-revealed"),
      2200,
    );
    return () => {
      clearTimeout(timeout);
      message.removeAttribute("data-quote-revealed");
    };
  }, [quoteReveal, focused, contentVersion, hasEarlierHistory]);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const expected = programmaticScroll.current;
    if (expected !== null) {
      programmaticScroll.current = null;
      // Ignore the async scroll event queued by our own followBottom or anchor write so
      // subsequent stream growth before the event fires does not falsely alter mode or anchor.
      if (
        expected.following === following.current &&
        Math.abs(el.scrollTop - expected.top) <= 1.5
      ) {
        if (!following.current && !readingAnchor.current) {
          readingAnchor.current = captureReadingAnchor(el);
        }
        positions.set(positionKey, {
          top: el.scrollTop,
          following: following.current,
          revealed: revealed.current,
        });
        return;
      }
    }
    const previousTop = positions.get(positionKey)?.top;
    const bottomPadding = Math.max(
      0,
      parseFloat(getComputedStyle(el).paddingBottom) || 0,
    );
    const atBottom = shouldFollow(
      el.scrollHeight - el.clientHeight - el.scrollTop - bottomPadding,
    );
    following.current =
      following.current ||
      previousTop === undefined ||
      el.scrollTop > previousTop
        ? atBottom
        : false;
    readingAnchor.current = following.current
      ? null
      : captureReadingAnchor(el);
    updateLatestIndicator();
    positions.set(positionKey, {
      top: el.scrollTop,
      following: following.current,
      revealed: revealed.current,
    });
    // Only movement towards older content requests a page. Mount/restore,
    // auto-follow and prepend anchoring must never drain the history cursor.
    if (
      hasEarlierHistory &&
      previousTop !== undefined &&
      el.scrollTop < previousTop &&
      el.scrollTop < 80
    )
      void loadEarlier();
  };
  const returnLatest = () => {
    following.current = true;
    readingAnchor.current = null;
    const el = scroller.current;
    if (el) {
      const top = followBottom(el);
      positions.set(positionKey, {
        top,
        following: true,
        revealed: revealed.current,
      });
    }
    updateLatestIndicator();
  };
  return { loadEarlier, onScroll, returnLatest };
}

/** Explicit message navigation has no quote bytes or business command. The
 * quote-selection effect above retains its distinct exact-range contract. */
export function useConversationMessageReveal(
  messageViewport: ConversationViewportState,
  {
    request,
    contentVersion,
    quoteToken,
    focused,
    allInputs,
    messages,
    hasEarlierHistory,
    setAllHistory,
    client,
    onUnavailable,
  }: {
    request: { messageId: string; token: string } | null;
    contentVersion: string;
    quoteToken?: string;
    focused: boolean;
    allInputs: Workspace["inputs"];
    messages: LiveMessage[];
    hasEarlierHistory?: boolean;
    setAllHistory: Dispatch<SetStateAction<boolean>>;
    client: Pick<WorkspaceClient, "loadHistoryUntil">;
    onUnavailable?: (reason?: string) => void;
  },
) {
  const { scroller } = messageViewport;
  const {
    following,
    positions,
    positionKey,
    revealed,
    programmaticScroll,
    readingAnchor,
    setAwayFromLatest,
  } = messageViewport[viewportRegistration];
  const complete = useRef<string | null>(null),
    loading = useRef<string | null>(null);
  const latest = useRef({
    token: request?.token,
    key: positionKey,
    quoteToken,
  });
  latest.current = { token: request?.token, key: positionKey, quoteToken };
  useLayoutEffect(() => {
    if (!request || complete.current === request.token) return;
    const el = scroller.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(request.messageId)}"]`,
    );
    if (!target) {
      if (
        focused &&
        (allInputs.some((i) => i.id === request.messageId) ||
          messages.some((m) => m.id === request.messageId))
      ) {
        setAllHistory(true);
      } else if (hasEarlierHistory && loading.current !== request.token) {
        loading.current = request.token;
        following.current = false;
        programmaticScroll.current = null;
        readingAnchor.current = null;
        setAwayFromLatest(true);
        const current = () =>
          scroller.current === el &&
          latest.current.token === request.token &&
          latest.current.key === positionKey &&
          latest.current.quoteToken === quoteToken;
        void client.loadHistoryUntil(request.messageId).then(
          (found) => {
            if (current() && !found) {
              complete.current = request.token;
              onUnavailable?.();
            }
          },
          (cause: unknown) => {
            if (current()) {
              complete.current = request.token;
              onUnavailable?.(
                cause instanceof Error ? cause.message : undefined,
              );
            }
          },
        );
      } else if (loading.current !== request.token) {
        complete.current = request.token;
        onUnavailable?.();
      }
      return;
    }
    complete.current = request.token;
    following.current = false;
    programmaticScroll.current = null;
    el.scrollTop +=
      target.getBoundingClientRect().top - el.getBoundingClientRect().top - 24;
    readingAnchor.current = captureReadingAnchor(el, target);
    setAwayFromLatest(true);
    positions.set(positionKey, {
      top: el.scrollTop,
      following: false,
      revealed: revealed.current,
    });
    target.setAttribute("data-quote-revealed", "true");
    const timer = setTimeout(
      () => target.removeAttribute("data-quote-revealed"),
      2200,
    );
    return () => {
      clearTimeout(timer);
      target.removeAttribute("data-quote-revealed");
    };
  }, [request, contentVersion, focused, hasEarlierHistory, quoteToken]);
}
