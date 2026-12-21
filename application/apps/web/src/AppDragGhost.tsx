import { useLayoutEffect, useRef, type ReactNode } from "react";
import { PopoverSurface } from "./components/ui/index.js";

export type AppDragGhostIntent =
  | "travel"
  | "pin-dock"
  | "reorder-dock"
  | "pin-sidebar"
  | "reorder-sidebar"
  | "reorder-list"
  | "remove";

export type AppDragGhostState = Readonly<{
  x: number;
  y: number;
  offsetX?: number;
  offsetY?: number;
  variant:
    | "dock-icon"
    | "dock-pill"
    | "sidebar-row"
    | "sidebar-compact"
    | "list-row";
  width?: number;
  icon: ReactNode;
  label: string;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  intent: AppDragGhostIntent;
  hint?: string;
  hintPlacement?: "above" | "below";
  hintClassName?: string;
}>;

export function elementCssZoom(element: HTMLElement): number {
  let zoom = (element as HTMLElement & { currentCSSZoom?: number })
    .currentCSSZoom;
  if (!zoom) {
    zoom = 1;
    for (let node: HTMLElement | null = element; node; node = node.parentElement)
      zoom *= Number.parseFloat(getComputedStyle(node).zoom) || 1;
  }
  return zoom;
}

let activeDragCursorCount = 0;

export function retainAppDragCursor() {
  activeDragCursorCount += 1;
  if (typeof document !== "undefined") {
    document.documentElement.dataset.appDragging = "true";
  }
}

export function releaseAppDragCursor() {
  activeDragCursorCount = Math.max(0, activeDragCursorCount - 1);
  if (activeDragCursorCount === 0 && typeof document !== "undefined") {
    delete document.documentElement.dataset.appDragging;
  }
}

export function AppDragGhost({ ghost }: { ghost: AppDragGhostState | null }) {
  const ghostRef = useRef<HTMLDivElement>(null);
  const active = Boolean(ghost);

  useLayoutEffect(() => {
    const element = ghostRef.current;
    if (!active || !element) return;
    retainAppDragCursor();
    if (typeof element.showPopover === "function") {
      try {
        element.showPopover();
      } catch {
        // Ignore if already open or popover API unavailable in minimal test DOM.
      }
    }
    return () => {
      releaseAppDragCursor();
      if (typeof element.hidePopover === "function") {
        try {
          element.hidePopover();
        } catch {
          // Ignore if already hidden.
        }
      }
    };
  }, [active]);

  useLayoutEffect(() => {
    const element = ghostRef.current;
    if (!ghost || !element) return;
    const zoom = elementCssZoom(element);
    const tx = ghost.x / zoom - (ghost.offsetX ?? 24);
    const ty = ghost.y / zoom - (ghost.offsetY ?? 22);
    element.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
    if (ghost.width !== undefined) {
      const maxWidth = ghost.variant === "list-row" ? 480 : 248;
      element.style.setProperty(
        "--drag-ghost-width",
        `${Math.max(156, Math.min(maxWidth, ghost.width))}px`,
      );
    } else {
      element.style.removeProperty("--drag-ghost-width");
    }
  }, [
    ghost?.x,
    ghost?.y,
    ghost?.offsetX,
    ghost?.offsetY,
    ghost?.width,
    ghost?.variant,
  ]);

  if (!ghost) return null;

  const hintElement = ghost.hint ? (
    <span
      className={
        "app-drag-ghost-hint" +
        (ghost.hintClassName ? ` ${ghost.hintClassName}` : "")
      }
    >
      {ghost.hint}
    </span>
  ) : null;
  const hintPlacement = ghost.hintPlacement ?? "below";

  return (
    <PopoverSurface
      ref={ghostRef}
      popover="manual"
      aria-hidden="true"
      className="app-drag-ghost"
      data-variant={ghost.variant}
      data-intent={ghost.intent}
      data-hint-placement={hintElement ? hintPlacement : undefined}
    >
      {hintPlacement === "above" && hintElement}
      <div className="app-drag-ghost-card">
        <span className="app-drag-ghost-icon" aria-hidden="true">
          {ghost.icon}
        </span>
        {ghost.variant === "list-row" ? (
          <span className="app-drag-ghost-body">
            <span className="app-drag-ghost-heading">
              <span className="app-drag-ghost-label">{ghost.label}</span>
              {ghost.trailing && (
                <span className="app-drag-ghost-trailing">{ghost.trailing}</span>
              )}
            </span>
            {ghost.subtitle && (
              <span className="app-drag-ghost-subtitle">{ghost.subtitle}</span>
            )}
          </span>
        ) : (
          ghost.variant !== "sidebar-compact" &&
          ghost.variant !== "dock-icon" && (
            <span className="app-drag-ghost-label">{ghost.label}</span>
          )
        )}
      </div>
      {hintPlacement === "below" && hintElement}
    </PopoverSurface>
  );
}
