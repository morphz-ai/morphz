import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { Check } from "lucide-react";
import { Button, PopoverSurface } from "./components/ui/index.js";

export type AppShortcutMenuItem = Readonly<{
  id: string;
  label: string;
  icon?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  onSelect: () => void;
}>;

export type AppShortcutMenuAnchor = Readonly<{
  x: number;
  y: number;
  returnFocusTo?: HTMLElement | null;
  label: string;
  items: readonly AppShortcutMenuItem[];
}>;

function elementCssZoom(element: HTMLElement): number {
  let zoom = (element as HTMLElement & { currentCSSZoom?: number })
    .currentCSSZoom;
  if (!zoom) {
    zoom = 1;
    for (let node: HTMLElement | null = element; node; node = node.parentElement)
      zoom *= Number.parseFloat(getComputedStyle(node).zoom) || 1;
  }
  return zoom;
}

export function AppShortcutMenu({
  menu,
  onClose,
}: {
  menu: AppShortcutMenuAnchor | null;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!menu || !element) return;
    if (typeof element.showPopover === "function") {
      try {
        element.showPopover();
      } catch {
        // Ignore if already open or popover API unavailable in minimal test DOM.
      }
    }

    const position = () => {
      const zoom = elementCssZoom(element);
      const vv = window.visualViewport;
      const zoomed = (vv?.scale ?? 1) > 1.05;
      const vvTop = !zoomed && vv ? Math.max(0, vv.offsetTop) / zoom : 0;
      const vvLeft = !zoomed && vv ? Math.max(0, vv.offsetLeft) / zoom : 0;
      const viewportWidth = Math.min(innerWidth, vv?.width ?? innerWidth) / zoom;
      const viewportHeight =
        Math.min(innerHeight, vv?.height ?? innerHeight) / zoom;
      const margin = 8;
      const width = element.offsetWidth || 184;
      const height = element.offsetHeight || 96;
      const rawLeft = menu.x / zoom;
      const rawTop = menu.y / zoom;
      const left = Math.max(
        vvLeft + margin,
        Math.min(vvLeft + viewportWidth - width - margin, rawLeft),
      );
      const top = Math.max(
        vvTop + margin,
        Math.min(vvTop + viewportHeight - height - margin, rawTop),
      );
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    };

    position();

    const controls = () =>
      [
        ...element.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
        ),
      ];
    controls()[0]?.focus({ preventScroll: true });

    const dismiss = (restoreFocus: boolean) => {
      latestClose.current();
      if (restoreFocus && menu.returnFocusTo?.isConnected) {
        requestAnimationFrame(() =>
          menu.returnFocusTo?.focus({ preventScroll: true }),
        );
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
        return;
      }
      if (
        !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
        !element.contains(document.activeElement)
      ) {
        return;
      }
      const list = controls();
      if (list.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const index = list.indexOf(document.activeElement as HTMLButtonElement);
      const nextIndex =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? list.length - 1
            : event.key === "ArrowDown"
              ? (index + 1) % list.length
              : (index - 1 + list.length) % list.length;
      list[nextIndex]?.focus({ preventScroll: true });
    };

    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && element.contains(event.target)) return;
      dismiss(false);
    };

    const onViewportChange = () => position();
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && element.contains(event.target)) return;
      dismiss(false);
    };

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onViewportChange);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onViewportChange);
      document.removeEventListener("scroll", onScroll, true);
      if (typeof element.hidePopover === "function") {
        try {
          element.hidePopover();
        } catch {
          // Ignore if already hidden.
        }
      }
    };
  }, [menu]);

  if (!menu || menu.items.length === 0) return null;

  return (
    <PopoverSurface
      ref={panelRef}
      popover="manual"
      role="menu"
      aria-label={menu.label}
      data-app-shortcut-menu="true"
      className="app-shortcut-menu"
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.items.map((item) => (
        <Button
          unstyled
          key={item.id}
          role={item.checked !== undefined ? "menuitemradio" : "menuitem"}
          aria-checked={item.checked !== undefined ? item.checked : undefined}
          className={
            "app-shortcut-menu-item" +
            (item.destructive ? " is-destructive" : "")
          }
          disabled={item.disabled}
          onClick={() => {
            const returnTarget = menu.returnFocusTo;
            const panel = panelRef.current;
            onClose();
            item.onSelect();
            if (returnTarget?.isConnected) {
              const active = document.activeElement;
              if (
                !active ||
                active === document.body ||
                active === document.documentElement ||
                panel?.contains(active)
              ) {
                returnTarget.focus({ preventScroll: true });
              }
            }
          }}
        >
          {item.icon && (
            <span className="app-shortcut-menu-icon" aria-hidden="true">
              {item.icon}
            </span>
          )}
          <span className="app-shortcut-menu-label">{item.label}</span>
          {item.checked && (
            <Check
              size={14}
              strokeWidth={2.2}
              className="app-shortcut-menu-check"
              aria-hidden="true"
            />
          )}
        </Button>
      ))}
    </PopoverSurface>
  );
}

/** Touch-only (~450ms) long-press controller for item lists; cancels on >8px move
 * or scroll, and suppresses the follow-up synthetic click so the item isn't launched. */
export function useLongPressMenu<T>(
  onLongPress: (
    payload: T,
    point: { x: number; y: number; target: HTMLElement },
  ) => void,
  delayMs = 450,
) {
  const timerRef = useRef<number | null>(null);
  const activeRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    target: HTMLElement;
    payload: T;
  } | null>(null);
  const suppressedRef = useRef(false);
  const callbackRef = useRef(onLongPress);
  callbackRef.current = onLongPress;

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    activeRef.current = null;
  }, []);

  useEffect(() => {
    const cancelOnScroll = () => clear();
    window.addEventListener("scroll", cancelOnScroll, true);
    return () => {
      clear();
      window.removeEventListener("scroll", cancelOnScroll, true);
    };
  }, [clear]);

  return useCallback(
    (payload: T) => ({
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        if (event.pointerType === "mouse" || !event.isPrimary) return;
        suppressedRef.current = false;
        clear();
        const target = event.currentTarget;
        const x = event.clientX;
        const y = event.clientY;
        activeRef.current = {
          pointerId: event.pointerId,
          x,
          y,
          target,
          payload,
        };
        timerRef.current = window.setTimeout(() => {
          const snapshot = activeRef.current;
          timerRef.current = null;
          activeRef.current = null;
          if (!snapshot || !snapshot.target.isConnected) return;
          suppressedRef.current = true;
          callbackRef.current(snapshot.payload, {
            x: snapshot.x,
            y: snapshot.y,
            target: snapshot.target,
          });
        }, delayMs);
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const current = activeRef.current;
        if (!current || current.pointerId !== event.pointerId) return;
        if (Math.hypot(event.clientX - current.x, event.clientY - current.y) > 8)
          clear();
      },
      onPointerUp: () => clear(),
      onPointerCancel: () => clear(),
      onClickCapture: (event: MouseEvent<HTMLElement>) => {
        if (!suppressedRef.current) return;
        suppressedRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [clear, delayMs],
  );
}
