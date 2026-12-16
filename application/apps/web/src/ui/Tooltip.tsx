import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactElement,
} from "react";

/** A name hint, not an action or a replacement for the control's accessible
 * name. One native target; no wrapper that changes layout or hit testing. */
export function Tooltip({
  label,
  className,
  preferLeftOf,
  children,
}: {
  label: string | ReactElement;
  className?: string;
  /** Prefer the left of this ancestor (CSS selector) if the hint fits there. */
  preferLeftOf?: string;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const hint = useRef<HTMLSpanElement>(null);
  const showTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const keyboardFocus = useRef(false);
  const clearTimers = useCallback(() => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
  }, []);
  const close = useCallback(() => {
    clearTimers();
    setAnchor(null);
  }, [clearTimers]);
  useEffect(() => clearTimers, [clearTimers]);

  useLayoutEffect(() => {
    const element = hint.current;
    if (!anchor || !element) return;
    // The same native top layer used by our menus: inherits the local theme,
    // works inside modal dialogs, and cannot be clipped by a scroll container.
    element.showPopover();
    let zoom = (element as HTMLElement & { currentCSSZoom?: number })
      .currentCSSZoom;
    if (!zoom) {
      zoom = 1;
      for (
        let node: HTMLElement | null = element;
        node;
        node = node.parentElement
      )
        zoom *= Number.parseFloat(getComputedStyle(node).zoom) || 1;
    }
    const rect = anchor.getBoundingClientRect();
    const width = innerWidth / zoom;
    const height = innerHeight / zoom;
    element.style.maxWidth = `${Math.max(1, width - 16)}px`;
    element.style.maxHeight = `${Math.max(1, Math.min(Number.parseFloat(getComputedStyle(element).maxHeight) || Infinity, height - 16))}px`;
    const boundary = preferLeftOf && anchor.closest(preferLeftOf);
    const outside = boundary
      ? boundary.getBoundingClientRect().left / zoom - element.offsetWidth - 8
      : -1;
    const above = rect.top / zoom - element.offsetHeight - 6;
    const left = outside >= 8
      ? outside
      : (rect.left + rect.right) / (2 * zoom) - element.offsetWidth / 2;
    const top = outside >= 8
      ? (rect.top + rect.bottom) / (2 * zoom) - element.offsetHeight / 2
      : above >= 8 ? above : rect.bottom / zoom + 6;
    element.style.left = `${Math.max(8, Math.min(left, width - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(top, height - element.offsetHeight - 8))}px`;

    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const outsideScroll = (event: Event) => {
      // Full-text hints can scroll without dismissing themselves. Scrolling
      // the underlying page still removes the hint from its old anchor.
      if (event.target instanceof Node && element.contains(event.target))
        return;
      close();
    };
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", outsideScroll, true);
    window.addEventListener("wheel", outsideScroll, {
      passive: true,
      capture: true,
    });
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", outsideScroll, true);
      window.removeEventListener("wheel", outsideScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [anchor, label, className, preferLeftOf, close]);

  function leave() {
    clearTimers();
    if (!keyboardFocus.current) hideTimer.current = setTimeout(close, 120);
  }
  const props = children.props;
  return (
    <>
      {cloneElement(children, {
        // Avoid two competing hints; aria-label remains the actual action name.
        title: label ? undefined : props.title,
        "aria-describedby":
          [props["aria-describedby"], anchor && label && id]
            .filter(Boolean)
            .join(" ") || undefined,
        onPointerEnter: (event) => {
          props.onPointerEnter?.(event);
          if (!label || event.pointerType === "touch") return;
          clearTimers();
          const target = event.currentTarget;
          if (anchor) setAnchor(target);
          else showTimer.current = setTimeout(() => setAnchor(target), 300);
        },
        onPointerLeave: (event) => {
          props.onPointerLeave?.(event);
          leave();
        },
        onFocus: (event) => {
          props.onFocus?.(event);
          if (!label) return;
          keyboardFocus.current = event.currentTarget.matches(":focus-visible");
          if (keyboardFocus.current) {
            clearTimers();
            setAnchor(event.currentTarget);
          }
        },
        onBlur: (event) => {
          props.onBlur?.(event);
          keyboardFocus.current = false;
          close();
        },
        onPointerDown: (event) => {
          close();
          props.onPointerDown?.(event);
        },
        onClick: (event) => {
          close();
          props.onClick?.(event);
        },
      })}
      {anchor && !!label && (
        <span
          ref={hint}
          id={id}
          role="tooltip"
          popover="manual"
          className={[
            "ui-tooltip fixed inset-auto m-0 rounded-control border border-[var(--studio-border-strong)] bg-[var(--studio-surface-popover)] [background-image:var(--studio-popover-sheen)] [-webkit-backdrop-filter:var(--studio-popup-blur)] [backdrop-filter:var(--studio-popup-blur)] px-2 py-1 text-[12px] leading-[1.5] text-foreground [box-shadow:var(--studio-elevation-popover),var(--studio-glass-rim)] pointer-events-auto [-webkit-app-region:no-drag] [overflow-wrap:anywhere] backdrop:hidden",
            className,
          ]
            .filter(Boolean)
            .join(" ")}
          onPointerEnter={clearTimers}
          onPointerLeave={leave}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {label}
        </span>
      )}
    </>
  );
}
