export const USER_SCROLL_UP_WINDOW_MS = 1200;

// The sticky notice occupies flow space above the messages. Its matching
// scroll event is neither navigation nor a new reply to follow.
const noticeScroll = new WeakMap<HTMLElement, number>();

export function compensateNotice(el: HTMLElement, delta: number) {
  const previous = el.scrollTop;
  el.scrollTop = Math.max(0, previous + delta);
  if (el.scrollTop !== previous) noticeScroll.set(el, el.scrollTop);
}

export function consumeNoticeScroll(el: HTMLElement, top: number) {
  const expected = noticeScroll.get(el);
  if (expected === undefined) return false;
  noticeScroll.delete(el);
  return Math.abs(expected - top) <= 1.5;
}

export type UserScrollUpTracker = {
  hasRecentUpwardGesture(now?: number): boolean;
  isPointerActive(): boolean;
  clear(): void;
  dispose(): void;
};

/**
 * Tracks explicit user upward-scroll gestures (wheel, touch drag, scrollbar/selection
 * pointer drag, keyboard navigation) with zero layout/geometry reads and passive listeners.
 * Used to distinguish genuine user scroll-up from browser-queued scroll events caused by
 * layout clamping, ResizeObserver lag, or streaming content growth.
 */
export function attachUserScrollUpTracker(el: HTMLElement): UserScrollUpTracker {
  let lastUpwardGestureAt = 0;
  let pointerActive = false;
  let lastTouchY: number | null = null;
  let touchScrollingUp = false;

  const markUp = () => {
    lastUpwardGestureAt = performance.now();
  };
  const clearUp = () => {
    lastUpwardGestureAt = 0;
  };

  const onWheel = (event: WheelEvent) => {
    if (event.deltaY < 0) markUp();
    else if (event.deltaY > 0) clearUp();
  };

  const onTouchStart = (event: TouchEvent) => {
    lastTouchY = event.touches[0]?.clientY ?? null;
    touchScrollingUp = false;
  };

  const onTouchMove = (event: TouchEvent) => {
    const y = event.touches[0]?.clientY;
    if (typeof y !== "number") return;
    if (lastTouchY !== null) {
      if (y > lastTouchY + 1) {
        touchScrollingUp = true;
        markUp();
      } else if (y < lastTouchY - 1) {
        touchScrollingUp = false;
        clearUp();
      }
    }
    lastTouchY = y;
  };

  const onTouchEnd = () => {
    if (touchScrollingUp) markUp();
    lastTouchY = null;
    touchScrollingUp = false;
  };

  const onPointerDown = () => {
    pointerActive = true;
  };

  const onPointerUp = () => {
    pointerActive = false;
  };

  const onPointerMove = (event: PointerEvent) => {
    if ((event.buttons & 1) === 0) pointerActive = false;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "ArrowUp" ||
      event.key === "PageUp" ||
      event.key === "Home" ||
      (event.key === " " && event.shiftKey)
    ) {
      markUp();
    } else if (
      event.key === "ArrowDown" ||
      event.key === "PageDown" ||
      event.key === "End"
    ) {
      clearUp();
    }
  };

  el.addEventListener("wheel", onWheel, { passive: true });
  el.addEventListener("touchstart", onTouchStart, { passive: true });
  el.addEventListener("touchmove", onTouchMove, { passive: true });
  el.addEventListener("touchend", onTouchEnd, { passive: true });
  el.addEventListener("touchcancel", onTouchEnd, { passive: true });
  el.addEventListener("pointerdown", onPointerDown, { passive: true });
  el.addEventListener("mousedown", onPointerDown, { passive: true });
  el.addEventListener("keydown", onKeyDown, { passive: true });

  const win = el.ownerDocument?.defaultView ?? window;
  win.addEventListener("pointerup", onPointerUp, { passive: true });
  win.addEventListener("mouseup", onPointerUp, { passive: true });
  win.addEventListener("pointercancel", onPointerUp, { passive: true });
  win.addEventListener("blur", onPointerUp, { passive: true });
  win.addEventListener("pointermove", onPointerMove, { passive: true });

  return {
    hasRecentUpwardGesture(now = performance.now()) {
      return (
        lastUpwardGestureAt > 0 &&
        now - lastUpwardGestureAt <= USER_SCROLL_UP_WINDOW_MS
      );
    },
    isPointerActive() {
      return pointerActive;
    },
    clear() {
      lastUpwardGestureAt = 0;
      pointerActive = false;
      lastTouchY = null;
      touchScrollingUp = false;
    },
    dispose() {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("mousedown", onPointerDown);
      el.removeEventListener("keydown", onKeyDown);
      win.removeEventListener("pointerup", onPointerUp);
      win.removeEventListener("mouseup", onPointerUp);
      win.removeEventListener("pointercancel", onPointerUp);
      win.removeEventListener("blur", onPointerUp);
      win.removeEventListener("pointermove", onPointerMove);
    },
  };
}
