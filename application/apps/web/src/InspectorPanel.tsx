import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import {
  inspectorLayout,
  INSPECTOR_MIN_WIDTH,
  type InspectorLayout,
} from "./inspector-layout.js";
import { t, useLocale } from "./i18n/index.js";

export function useInspectorLayout(preferred: number) {
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState(0);
  const ref = useCallback(
    (node: HTMLDivElement | null) => setWorkspace(node),
    [],
  );
  useLayoutEffect(() => {
    if (!workspace) return;
    const measure = () => setAvailable(workspace.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [workspace]);
  return { ref, layout: inspectorLayout(available, preferred) };
}

/** One non-modal Host inspector. Only its contents and provenance vary. */
export function InspectorPanel({
  className,
  label,
  title,
  context,
  leading,
  actions,
  resizeLabel,
  layout,
  onResize,
  onClose,
  children,
  footer,
  focusOnMount = true,
  viewOptions,
  headerContent,
}: {
  className: string;
  label: string;
  title: string;
  context?: string;
  leading?: ReactNode;
  actions?: ReactNode;
  resizeLabel: string;
  layout: InspectorLayout;
  onResize: (width: number) => void;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  focusOnMount?: boolean;
  viewOptions?: ComposerOption[];
  /** A compact inspector can use its existing toolbar for view navigation. */
  headerContent?: ReactNode;
}) {
  useLocale();
  const panelRef = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const resizer = useRef<HTMLDivElement>(null);
  const latest = useRef({ layout, onResize });
  latest.current = { layout, onResize };
  const drag = useRef<{
    pointer: number;
    x: number;
    startX: number;
    startWidth: number;
    maxWidth: number;
    zoom: number;
    workspace: HTMLElement | null;
    moved: boolean;
  } | null>(null);
  const frame = useRef<number | null>(null);
  const [capturing, setCapturing] = useState(false);

  const clampWidth = (width: number, maxWidth: number) =>
    Math.round(Math.max(INSPECTOR_MIN_WIDTH, Math.min(maxWidth, width)));

  function paintWidth(width: number, workspace?: HTMLElement | null) {
    const host =
      workspace ?? panelRef.current?.closest<HTMLElement>(".workspace");
    if (host) host.style.setProperty("--inspector-width", `${width}px`);
  }

  function finishResize(commit: boolean) {
    const gesture = drag.current;
    if (!gesture) return;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    drag.current = null;
    setCapturing(false);
    if (resizer.current?.hasPointerCapture(gesture.pointer))
      resizer.current.releasePointerCapture(gesture.pointer);
    if (commit && gesture.moved) {
      const next = clampWidth(
        gesture.startWidth + (gesture.startX - gesture.x) / gesture.zoom,
        gesture.maxWidth,
      );
      paintWidth(next, gesture.workspace);
      latest.current.onResize(next);
    } else {
      paintWidth(latest.current.layout.width, gesture.workspace);
    }
  }

  useEffect(() => {
    if (focusOnMount) heading.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const gesture = drag.current;
      if (!gesture || event.pointerId !== gesture.pointer) return;
      gesture.x = event.clientX;
      gesture.moved ||= Math.abs(gesture.x - gesture.startX) >= 3;
      if (frame.current === null) {
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          const active = drag.current;
          if (!active) return;
          paintWidth(
            clampWidth(
              active.startWidth + (active.startX - active.x) / active.zoom,
              active.maxWidth,
            ),
            active.workspace,
          );
        });
      }
    };
    const release = (event: PointerEvent) => {
      const gesture = drag.current;
      if (!gesture || event.pointerId !== gesture.pointer) return;
      gesture.x = event.clientX;
      gesture.moved ||= Math.abs(gesture.x - gesture.startX) >= 3;
      finishResize(true);
    };
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === drag.current?.pointer) finishResize(false);
    };
    const blur = () => finishResize(false);
    const resize = () => finishResize(false);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", resize);
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      if (drag.current) {
        paintWidth(latest.current.layout.width, drag.current.workspace);
        drag.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (layout.mode !== "docked") finishResize(false);
  }, [layout.mode]);

  return (
    <>
      {capturing &&
        createPortal(
          <div className="sidebar-resize-shield" aria-hidden="true" />,
          document.body,
        )}
      <aside
        ref={panelRef}
        id="workspace-inspector"
        className={`workspace-inspector ${className}`}
        aria-label={label}
        data-inspector-mode={layout.mode}
        onKeyDown={(event) => {
          // A portaled modal is still a React descendant of this inspector.
          // Its child handlers run first; even synchronous unmount must not make
          // that modal's Escape close the inspector as the event bubbles here.
          if (
            event.nativeEvent
              .composedPath()
              .some((node) => node instanceof HTMLDialogElement)
          )
            return;
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        {layout.mode === "docked" && (
          <div
            ref={resizer}
            className="inspector-resizer"
            role="separator"
            aria-label={resizeLabel}
            aria-orientation="vertical"
            aria-valuemin={INSPECTOR_MIN_WIDTH}
            aria-valuemax={layout.maxWidth}
            aria-valuenow={layout.width}
            title={t("common.inspector.resizeTitle")}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Escape" && drag.current) {
                event.preventDefault();
                event.stopPropagation();
                finishResize(false);
                return;
              }
              if (drag.current) return;
              const step = event.shiftKey ? 48 : 16;
              let next: number | null = null;
              if (event.key === "ArrowLeft") {
                next = clampWidth(layout.width + step, layout.maxWidth);
              } else if (event.key === "ArrowRight") {
                next = clampWidth(layout.width - step, layout.maxWidth);
              } else if (event.key === "Home") {
                next = clampWidth(layout.maxWidth, layout.maxWidth);
              } else if (event.key === "End") {
                next = INSPECTOR_MIN_WIDTH;
              }
              if (next !== null) {
                event.preventDefault();
                event.stopPropagation();
                onResize(next);
              }
            }}
            onDoubleClick={() =>
              onResize(clampWidth(340, layout.maxWidth))
            }
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0 || drag.current) return;
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
              const panelEl = panelRef.current as
                | (HTMLElement & { currentCSSZoom?: number })
                | null;
              drag.current = {
                pointer: event.pointerId,
                x: event.clientX,
                startX: event.clientX,
                startWidth: layout.width,
                maxWidth: layout.maxWidth,
                zoom: panelEl?.currentCSSZoom || 1,
                workspace:
                  panelEl?.closest<HTMLElement>(".workspace") ?? null,
                moved: false,
              };
              try {
                event.currentTarget.setPointerCapture(event.pointerId);
              } catch {
                drag.current = null;
                return;
              }
              setCapturing(true);
            }}
            onLostPointerCapture={() => finishResize(false)}
          />
        )}
      <header className="inspector-header">
        {leading}
        {headerContent ?? (
          <h2 ref={heading} tabIndex={-1}>
            {title}
          </h2>
        )}
        {viewOptions && (
          <ComposerOptions
            label={t("common.inspector.switchContentLabel")}
            menuLabel={t("common.inspector.contentMenuLabel")}
            below
            triggerIcon={<ChevronDown />}
            options={viewOptions}
          />
        )}
        <span className="inspector-context" title={context}>
          {context}
        </span>
        {actions}
      </header>
      <div className="inspector-scroll">{children}</div>
      {footer}
      </aside>
    </>
  );
}
