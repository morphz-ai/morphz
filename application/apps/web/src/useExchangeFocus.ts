import { useEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";

/** Leaving the exchange changes layout only; drafts and work remain untouched. */
export function useExchangeFocus(options: {
  root: RefObject<HTMLDivElement | null>;
  scope: string;
  visible: boolean;
  pinned: boolean;
  suspended: boolean;
  onLeave: () => void;
}) {
  const latest = useRef(options);
  const openGeneration = useRef(0);
  latest.current = options;
  useEffect(() => {
    let engaged: string | null = null;
    let pointerDown = false;
    let outsidePress: typeof options | null = null;
    const pending = new Set<number>();
    // The full-width layout wrapper includes gutters. Only the visible reading
    // column and composer count as "inside", not the blank space beside them.
    const inside = (target: EventTarget | null) => {
      const element =
        target instanceof Element
          ? target
          : target instanceof Node
            ? target.parentElement
            : null;
      const region = element?.closest(".exchange-panel[data-open]");
      if (element?.closest("[data-quote-ui], [data-exchange-popover]"))
        return true;
      return !!region && !!latest.current.root.current?.contains(region);
    };
    function leave(
      snapshot: typeof options,
      windowBlur = false,
      outsideClick = false,
    ) {
      const generation = openGeneration.current;
      const frame = requestAnimationFrame(() => {
        pending.delete(frame);
        // A button outside the exchange can explicitly open it. Its click is
        // observed in capture phase before the action runs; don't let that old
        // leave callback win over the user's newer intent to compose.
        const current = latest.current;
        if (
          generation !== openGeneration.current &&
          current.scope === snapshot.scope
        )
          return;
        // Native dialogs / out-of-process frames may deliver a window blur
        // after the main window has regained focus. Do not hide fresh input
        // because of that stale notification.
        if (windowBlur && document.hasFocus()) return;
        if (
          snapshot.pinned ||
          snapshot.suspended ||
          document.querySelector("dialog[open]")
        )
          return;
        if (
          current.scope === snapshot.scope &&
          (current.pinned ||
            current.suspended ||
            !current.visible ||
            (!windowBlur && !outsideClick && inside(document.activeElement)))
        )
          return;
        if (engaged === snapshot.scope) engaged = null;
        // Commit while this frame's focus/generation checks are still true.
        // A deferred hide can otherwise land after the user has refocused the
        // input (for example just after closing a settings dialog).
        flushSync(snapshot.onLeave);
      });
      pending.add(frame);
    }
    function press(event: PointerEvent) {
      pointerDown = true;
      const current = latest.current;
      if (inside(event.target)) {
        engaged = current.scope;
        outsidePress = null;
      } else {
        outsidePress =
          current.visible &&
          (engaged === current.scope ||
            (event.target instanceof Node &&
              current.root.current
                ?.closest(".primary-panel")
                ?.contains(event.target)))
            ? current
            : null;
      }
    }
    function release() {
      pointerDown = false;
    }
    function click(event: MouseEvent) {
      // Blank canvas is not focusable: an explicit outside click still leaves
      // even when the browser keeps the old textarea as activeElement.
      if (outsidePress && !inside(event.target))
        leave(outsidePress, false, true);
      outsidePress = null;
    }
    function focus(event: FocusEvent) {
      if (inside(event.target)) {
        // Refocusing is a newer intent than a pending blur/leave callback,
        // including focus restored after a modal or an iframe layout change.
        openGeneration.current++;
        engaged = latest.current.scope;
      } else if (
        !pointerDown &&
        latest.current.visible &&
        engaged === latest.current.scope
      )
        leave(latest.current);
    }
    function unfocus(event: FocusEvent) {
      // Disabling the textarea while a send is pending is not the user leaving.
      if (
        event.target instanceof HTMLElement &&
        event.target.matches(":disabled")
      )
        return;
      if (!pointerDown && inside(event.target) && !inside(event.relatedTarget))
        leave(latest.current);
    }
    function blur() {
      if (latest.current.visible && engaged === latest.current.scope)
        leave(latest.current, true);
    }
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    document.addEventListener("click", click, true);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("focusout", unfocus, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("focusout", unfocus, true);
      window.removeEventListener("blur", blur);
      pending.forEach(cancelAnimationFrame);
    };
  }, []);
  return () => {
    openGeneration.current++;
  };
}
