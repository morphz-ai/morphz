import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { ChevronUp, CornerDownRight, CornerLeftUp } from "lucide-react";
import { Button } from "../../components/ui/index.js";
import { intlLocale } from "../../i18n/format.js";
import { t, useLocale } from "../../i18n/index.js";
import {
  computeVisibleNavWindow,
  findActiveAnchorIndex,
  type ConversationNavAnchor,
} from "./conversation-navigation-model.js";

const DEFAULT_MAX_VISIBLE_TICKS = 28;
const MIN_VISIBLE_TICKS = 8;
const TICK_PITCH_PX = 10;
const HOVER_CLOSE_DELAY_MS = 150;
const SCRUB_DRAG_THRESHOLD_PX = 6;

function formatAnchorTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(intlLocale(), {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export const ConversationMessageNavigator = memo(
  function ConversationMessageNavigator({
  scrollerRef,
  anchors,
  contentVersion: _contentVersion,
  hasEarlierHistory,
  loadingEarlier,
  onLoadEarlier,
  onReveal,
}: {
  scrollerRef: RefObject<HTMLElement | null>;
  anchors: readonly ConversationNavAnchor[];
  contentVersion: string;
  hasEarlierHistory?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
  onReveal: (messageId: string) => void;
}) {
  useLocale();
  const [hostEl, setHostEl] = useState<HTMLElement | null>(null);
  const [scrollerHeight, setScrollerHeight] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(() =>
    Math.max(0, anchors.length - 1),
  );
  const [windowAnchorIndex, setWindowAnchorIndex] = useState<number | null>(
    null,
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [previewTop, setPreviewTop] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  const layerRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  const scrubRef = useRef<{
    pointerId: number;
    startY: number;
    dragging: boolean;
    anchorId: string | null;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const hoveredIdRef = useRef<string | null>(null);
  hoveredIdRef.current = hoveredId;

  const visible = anchors.length >= 3;

  // Resolve the nearest non-scrolling shell wrapper so the rail stays pinned to the right edge.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || !visible) {
      setHostEl(null);
      return;
    }
    const host =
      el.closest<HTMLElement>(".exchange-surface") ??
      el.closest<HTMLElement>(".collab-conversation-shell");
    setHostEl(host);
  }, [scrollerRef, visible]);

  // Keep the rail vertically aligned with the conversation viewport, clearing topbar and composer.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const layer = layerRef.current;
    if (!scroller || !hostEl || !layer || !visible) return;
    const syncGeometry = () => {
      const hostRect = hostEl.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      const top = Math.max(0, Math.round(scrollRect.top - hostRect.top));
      const height = Math.max(0, Math.round(scrollRect.height));
      layer.style.setProperty("--conv-nav-top", `${top}px`);
      layer.style.setProperty("--conv-nav-height", `${height}px`);
      setScrollerHeight((prev) => (prev === height ? prev : height));
    };
    syncGeometry();
    const observer = new ResizeObserver(syncGeometry);
    observer.observe(scroller, { box: "border-box" });
    observer.observe(hostEl, { box: "border-box" });
    window.addEventListener("resize", syncGeometry);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncGeometry);
    };
  }, [scrollerRef, hostEl, visible]);

  const anchorsRef = useRef(anchors);
  anchorsRef.current = anchors;
  const anchorsKey = useMemo(
    () =>
      `${anchors.length}:${anchors[0]?.id ?? ""}:${anchors[anchors.length - 1]?.id ?? ""}`,
    [anchors],
  );

  const measureCurrent = useCallback(() => {
    const scroller = scrollerRef.current;
    const currentAnchors = anchorsRef.current;
    if (!scroller || !currentAnchors.length) return;
    const rect = scroller.getBoundingClientRect();
    if (rect.height <= 0) return;
    if (
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <=
      80
    ) {
      const last = currentAnchors.length - 1;
      setCurrentIndex((prev) => (prev === last ? prev : last));
      return;
    }
    const positions = currentAnchors.map((anchor) => {
      const node = scroller.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(anchor.messageId)}"]`,
      );
      if (!node) return { top: Number.POSITIVE_INFINITY, bottom: Number.POSITIVE_INFINITY };
      const r = node.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    });
    const next = findActiveAnchorIndex(positions, rect.top, rect.height);
    if (next >= 0) setCurrentIndex(next);
  }, [scrollerRef]);

  useEffect(() => {
    if (!visible) return;
    const frame = window.requestAnimationFrame(() => {
      measureCurrent();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [visible, hostEl, anchorsKey, measureCurrent]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !visible) return;
    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        measureCurrent();
      });
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scrollerRef, hostEl, visible, measureCurrent]);

  // Reset manual wheel offset when current reading position changes outside hover.
  useEffect(() => {
    setWindowAnchorIndex(null);
  }, [currentIndex, anchors.length]);

  const maxVisibleTicks = useMemo(() => {
    if (scrollerHeight <= 0) return DEFAULT_MAX_VISIBLE_TICKS;
    return Math.max(
      MIN_VISIBLE_TICKS,
      Math.min(
        DEFAULT_MAX_VISIBLE_TICKS,
        Math.floor((scrollerHeight * 0.56) / TICK_PITCH_PX),
      ),
    );
  }, [scrollerHeight]);

  const clampedCurrent = Math.max(0, Math.min(anchors.length - 1, currentIndex));
  const navWindow = useMemo(
    () =>
      computeVisibleNavWindow(
        anchors.length,
        windowAnchorIndex ?? clampedCurrent,
        maxVisibleTicks,
      ),
    [anchors.length, windowAnchorIndex, clampedCurrent, maxVisibleTicks],
  );
  const visibleAnchors = useMemo(
    () => anchors.slice(navWindow.start, navWindow.end),
    [anchors, navWindow.start, navWindow.end],
  );

  const hoveredAnchor = useMemo(
    () => (hoveredId ? anchors.find((a) => a.id === hoveredId) ?? null : null),
    [anchors, hoveredId],
  );
  const hoveredLocalIndex = useMemo(
    () => (hoveredId ? visibleAnchors.findIndex((a) => a.id === hoveredId) : -1),
    [visibleAnchors, hoveredId],
  );

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!scrubRef.current?.dragging) {
        setHoveredId(null);
        setPreviewTop(null);
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  const updatePreviewAnchor = useCallback(
    (anchorId: string, tickEl?: HTMLElement | null) => {
      clearCloseTimer();
      setHoveredId(anchorId);
      const layer = layerRef.current;
      if (layer && tickEl) {
        const layerRect = layer.getBoundingClientRect();
        const tickRect = tickEl.getBoundingClientRect();
        const centerY = tickRect.top + tickRect.height / 2 - layerRect.top;
        setPreviewTop(centerY);
      }
    },
    [clearCloseTimer],
  );

  const findTickAtClientY = useCallback((clientY: number) => {
    const rail = railRef.current;
    if (!rail) return null;
    const ticks = Array.from(
      rail.querySelectorAll<HTMLElement>("[data-nav-anchor-id]"),
    );
    if (!ticks.length) return null;
    let closest = ticks[0]!;
    let minDist = Number.POSITIVE_INFINITY;
    for (const tick of ticks) {
      const r = tick.getBoundingClientRect();
      const center = r.top + r.height / 2;
      const dist = Math.abs(clientY - center);
      if (dist < minDist) {
        minDist = dist;
        closest = tick;
      }
    }
    return closest;
  }, []);

  // Keyboard shortcuts: Alt+ArrowUp / Alt+ArrowDown jump between loaded anchors.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        (event.key !== "ArrowUp" && event.key !== "ArrowDown")
      ) {
        return;
      }
      const scroller = scrollerRef.current;
      const scope =
        scroller?.closest(".exchange-surface") ??
        scroller?.closest(".collab-conversation-shell");
      const active = document.activeElement;
      if (!scope || (active && active !== document.body && !scope.contains(active))) {
        return;
      }
      event.preventDefault();
      const delta = event.key === "ArrowUp" ? -1 : 1;
      const nextIdx = Math.max(
        0,
        Math.min(anchors.length - 1, clampedCurrent + delta),
      );
      const target = anchors[nextIdx];
      if (!target) return;
      setCurrentIndex(nextIdx);
      onReveal(target.messageId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, scrollerRef, anchors, clampedCurrent, onReveal]);

  if (!visible || !hostEl) return null;

  const previewAnchor = hoveredAnchor;
  const totalLabel = hasEarlierHistory
    ? `${anchors.length}+`
    : String(anchors.length);

  return createPortal(
    <div
      ref={layerRef}
      className="conversation-nav-layer"
      aria-label={t("conversation.nav.regionAria")}
      role="navigation"
    >
      <div
        ref={railRef}
        className="conversation-nav-rail"
        data-scrubbing={scrubbing || undefined}
        onPointerEnter={clearCloseTimer}
        onPointerLeave={scheduleClose}
        onWheel={(event) => {
          if (anchors.length <= maxVisibleTicks) return;
          const step = event.deltaY > 0 ? 3 : -3;
          const base = windowAnchorIndex ?? clampedCurrent;
          const next = Math.max(0, Math.min(anchors.length - 1, base + step));
          if (next !== base) {
            event.preventDefault();
            setWindowAnchorIndex(next);
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const tick = findTickAtClientY(event.clientY);
          const anchorId = tick?.dataset.navAnchorId ?? null;
          scrubRef.current = {
            pointerId: event.pointerId,
            startY: event.clientY,
            dragging: false,
            anchorId,
          };
          suppressClickRef.current = false;
        }}
        onPointerMove={(event) => {
          const state = scrubRef.current;
          if (!state || state.pointerId !== event.pointerId) return;
          if (
            !state.dragging &&
            Math.abs(event.clientY - state.startY) > SCRUB_DRAG_THRESHOLD_PX
          ) {
            state.dragging = true;
            setScrubbing(true);
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // Ignore synthetic pointer capture failures.
            }
          }
          if (state.dragging) {
            const tick = findTickAtClientY(event.clientY);
            const anchorId = tick?.dataset.navAnchorId;
            if (anchorId && anchorId !== state.anchorId) {
              state.anchorId = anchorId;
              updatePreviewAnchor(anchorId, tick);
            }
          }
        }}
        onPointerUp={(event) => {
          const state = scrubRef.current;
          if (!state || state.pointerId !== event.pointerId) return;
          scrubRef.current = null;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            try {
              event.currentTarget.releasePointerCapture(event.pointerId);
            } catch {
              // Ignore if already released.
            }
          }
          if (state.dragging) {
            setScrubbing(false);
            suppressClickRef.current = true;
            const target = anchors.find((a) => a.id === state.anchorId);
            if (target) onReveal(target.messageId);
          }
        }}
        onPointerCancel={() => {
          scrubRef.current = null;
          setScrubbing(false);
        }}
      >
        {hasEarlierHistory && navWindow.start === 0 && onLoadEarlier && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="conversation-nav-load-earlier h-4 w-5 min-h-0 rounded-full p-0 [@media(pointer:coarse)]:min-h-0"
            aria-label={t("conversation.nav.loadEarlier")}
            title={t("conversation.nav.loadEarlier")}
            disabled={loadingEarlier}
            onClick={(event) => {
              event.stopPropagation();
              onLoadEarlier();
            }}
          >
            <ChevronUp size={12} aria-hidden="true" />
          </Button>
        )}

        {navWindow.hasMoreAbove && (
          <span className="conversation-nav-edge-hint" data-edge="top" aria-hidden="true" />
        )}

        <div className="conversation-nav-ticks" role="list">
          {visibleAnchors.map((anchor, localIdx) => {
            const absoluteIdx = navWindow.start + localIdx;
            const isCurrent = absoluteIdx === clampedCurrent;
            const isHovered = hoveredId === anchor.id;
            const isLinked = Boolean(
              hoveredAnchor &&
                hoveredAnchor.id !== anchor.id &&
                hoveredAnchor.inputId &&
                anchor.inputId === hoveredAnchor.inputId,
            );
            let barWidthPx: number;
            let waveLevel: "1" | "2" | "3" | undefined;
            if (hoveredLocalIndex >= 0) {
              const dist = Math.abs(localIdx - hoveredLocalIndex);
              if (dist === 0) {
                barWidthPx = 26;
              } else if (dist === 1) {
                barWidthPx = 19;
                waveLevel = "1";
              } else if (dist === 2) {
                barWidthPx = 14;
                waveLevel = "2";
              } else if (dist === 3) {
                barWidthPx = 10;
                waveLevel = "3";
              } else {
                barWidthPx = 8;
              }
              if (isLinked) {
                barWidthPx = Math.max(barWidthPx, 18);
              }
            } else {
              barWidthPx = isCurrent ? 14 : 8;
            }
            const ariaLabel =
              anchor.kind === "delayed-reply"
                ? t("conversation.nav.tickReplyAria", {
                    index: anchor.index,
                    title: anchor.title,
                  })
                : t("conversation.nav.tickInputAria", {
                    index: anchor.index,
                    title: anchor.title,
                  });

            return (
              <div key={anchor.id} role="listitem" className="conversation-nav-item">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="conversation-nav-tick h-[10px] min-h-0 w-9 shrink-0 justify-end gap-1 rounded-full p-0 hover:bg-transparent hover:text-inherit active:scale-100 [@media(pointer:coarse)]:min-h-0"
                  style={
                    { "--conv-nav-bar-w": `${barWidthPx}px` } as React.CSSProperties
                  }
                  data-nav-anchor-id={anchor.id}
                  data-kind={anchor.kind}
                  data-current={isCurrent || undefined}
                  data-hovered={isHovered || undefined}
                  data-wave={waveLevel}
                  data-linked={isLinked || undefined}
                  data-unread={anchor.unread || undefined}
                  data-active={anchor.active || undefined}
                  aria-label={ariaLabel}
                  aria-current={isCurrent ? "location" : undefined}
                  onPointerEnter={(event) => {
                    if (!scrubRef.current?.dragging) {
                      updatePreviewAnchor(anchor.id, event.currentTarget);
                    }
                  }}
                  onFocus={(event) =>
                    updatePreviewAnchor(anchor.id, event.currentTarget)
                  }
                  onBlur={() => {
                    if (hoveredIdRef.current === anchor.id) scheduleClose();
                  }}
                  onClick={() => {
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    setCurrentIndex(absoluteIdx);
                    onReveal(anchor.messageId);
                  }}
                >
                  {anchor.kind === "delayed-reply" && (
                    <span
                      className="conversation-nav-reply-dot"
                      aria-hidden="true"
                    />
                  )}
                  <span className="conversation-nav-bar" aria-hidden="true" />
                </Button>
              </div>
            );
          })}
        </div>

        {navWindow.hasMoreBelow && (
          <span className="conversation-nav-edge-hint" data-edge="bottom" aria-hidden="true" />
        )}
      </div>

      {previewAnchor && (
        <div
          className="conversation-nav-preview"
          role="tooltip"
          data-kind={previewAnchor.kind}
          style={
            previewTop !== null
              ? ({ "--conv-nav-preview-y": `${previewTop}px` } as React.CSSProperties)
              : undefined
          }
          onPointerEnter={clearCloseTimer}
          onPointerLeave={scheduleClose}
        >
          <p className="conversation-nav-preview-title">
            {previewAnchor.kind === "delayed-reply" && (
              <span className="conversation-nav-preview-reply-tag">
                <CornerDownRight size={12} aria-hidden="true" />
                <span>{t("conversation.nav.replyPrefix")}</span>
              </span>
            )}
            <span>{previewAnchor.title}</span>
          </p>
          {previewAnchor.preview && (
            <p className="conversation-nav-preview-body">
              {previewAnchor.preview}
            </p>
          )}
          <div className="conversation-nav-preview-footer">
            <span className="conversation-nav-preview-index">
              {previewAnchor.index} / {totalLabel}
            </span>
            {previewAnchor.linkedTargetMessageId && (
              <Button
                type="button"
                variant="link"
                size="default"
                className="conversation-nav-jump-link h-auto min-h-0 gap-1 p-0 text-[12px] font-medium [@media(pointer:coarse)]:min-h-0"
                onClick={(event) => {
                  event.stopPropagation();
                  const targetId = previewAnchor.linkedTargetMessageId!;
                  clearCloseTimer();
                  setHoveredId(null);
                  setPreviewTop(null);
                  onReveal(targetId);
                }}
              >
                {previewAnchor.kind === "delayed-reply" ? (
                  <>
                    <CornerLeftUp size={11} aria-hidden="true" />
                    <span>{t("conversation.nav.jumpToPrompt")}</span>
                  </>
                ) : (
                  <>
                    <CornerDownRight size={11} aria-hidden="true" />
                    <span>{t("conversation.nav.jumpToReply")}</span>
                  </>
                )}
              </Button>
            )}
            <time
              className="conversation-nav-preview-time"
              dateTime={previewAnchor.createdAt}
            >
              {formatAnchorTime(previewAnchor.createdAt)}
            </time>
          </div>
        </div>
      )}
    </div>,
    hostEl,
  );
  },
);
