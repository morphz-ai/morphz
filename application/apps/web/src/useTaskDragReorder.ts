import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { elementCssZoom } from "./AppDragGhost.js";

const MOUSE_DRAG_THRESHOLD_PX = 6;
const TOUCH_HOLD_MS = 220;
const TOUCH_CANCEL_MOVE_PX = 8;
const MAX_AUTO_SCROLL_PX_PER_SEC = 560;
const FLIP_DURATION_MS = 180;
const FLIP_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";
const INTERACTIVE_CHILD_SELECTOR =
  ".task-toggle, .task-row-quick-actions, input, textarea, select, a, [contenteditable='true']";

export interface ReorderTaskTarget {
  id: string;
  title: string;
}

export interface TaskDragPreview {
  sectionKey: string;
  taskId: string;
  sourceIndex: number;
  targetIndex: number;
  stride: number;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
}

export interface UseTaskDragReorderOptions {
  scrollPaneRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  onCommitReorder: (
    sectionKey: string,
    sectionTaskIds: string[],
    fromIndex: number,
    toIndex: number,
    movedTask: ReorderTaskTarget,
    trigger: "pointer" | "keyboard",
  ) => Promise<boolean>;
  onCancelAnnounce?: (title: string) => void;
}

interface FlipSnapshot {
  sectionKey: string;
  movedTaskId: string;
  rects: Map<string, DOMRect>;
}

interface StaticBounds {
  top: number;
  bottom: number;
  height: number;
  mid: number;
}

interface ActiveDrag {
  sectionKey: string;
  taskId: string;
  taskTitle: string;
  sourceIndex: number;
  targetIndex: number;
  sectionTaskIds: string[];
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  lastClientX: number;
  lastClientY: number;
  startScrollTop: number;
  offsetX: number;
  offsetY: number;
  width: number;
  stride: number;
  bounds: StaticBounds[];
  li: HTMLLIElement;
  ul: HTMLUListElement;
  activated: boolean;
  holdTimer: number | null;
  rafId: number | null;
  lastFrameTime: number;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function getListItems(ul: HTMLUListElement): HTMLLIElement[] {
  return Array.from(ul.children).filter(
    (node): node is HTMLLIElement =>
      node instanceof HTMLLIElement && node.hasAttribute("data-task-id"),
  );
}

function cancelItemAnimations(elements: readonly HTMLElement[]) {
  for (const el of elements) {
    if (typeof el.getAnimations === "function") {
      for (const anim of el.getAnimations()) {
        anim.cancel();
      }
    }
    delete el.dataset.settling;
  }
}

export function useTaskDragReorder({
  scrollPaneRef,
  enabled,
  onCommitReorder,
  onCancelAnnounce,
}: UseTaskDragReorderOptions) {
  const [dragPreview, setDragPreview] = useState<TaskDragPreview | null>(null);
  const listsRef = useRef<Map<string, HTMLUListElement>>(new Map());
  const dragRef = useRef<ActiveDrag | null>(null);
  const flipRef = useRef<FlipSnapshot | null>(null);
  const suppressClickRef = useRef<{ taskId: string; timer: number } | null>(null);
  const focusAfterMoveRef = useRef<string | null>(null);
  const teardownListenersRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ enabled, onCommitReorder, onCancelAnnounce });
  latestRef.current = { enabled, onCommitReorder, onCancelAnnounce };

  const clearSuppressedClick = useCallback(() => {
    const current = suppressClickRef.current;
    if (current) {
      window.clearTimeout(current.timer);
      suppressClickRef.current = null;
    }
  }, []);

  const markSuppressedClick = useCallback(
    (taskId: string) => {
      clearSuppressedClick();
      const timer = window.setTimeout(() => {
        if (suppressClickRef.current?.taskId === taskId) {
          suppressClickRef.current = null;
        }
      }, 320);
      suppressClickRef.current = { taskId, timer };
    },
    [clearSuppressedClick],
  );

  const captureFlipSnapshot = useCallback(
    (sectionKey: string, movedTaskId: string) => {
      const ul = listsRef.current.get(sectionKey);
      if (!ul) return;
      const items = getListItems(ul);
      cancelItemAnimations(items);
      const rects = new Map<string, DOMRect>();
      for (const item of items) {
        const id = item.dataset.taskId;
        if (id) {
          rects.set(id, item.getBoundingClientRect());
        }
      }
      flipRef.current = { sectionKey, movedTaskId, rects };
    },
    [],
  );

  const cleanupDragResources = useCallback((drag: ActiveDrag) => {
    if (drag.holdTimer !== null) {
      window.clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    if (drag.rafId !== null) {
      window.cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    try {
      if (drag.li.hasPointerCapture?.(drag.pointerId)) {
        drag.li.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore capture release errors on detached or synthetic pointers.
    }
    teardownListenersRef.current?.();
    teardownListenersRef.current = null;
  }, []);

  const updatePreview = useCallback(
    (drag: ActiveDrag) => {
      const pane = scrollPaneRef.current;
      const scrollDelta = (pane?.scrollTop ?? 0) - drag.startScrollTop;
      const delta = drag.lastClientY - drag.startY + scrollDelta;
      const bounds = drag.bounds;
      const home = bounds[drag.sourceIndex];
      let targetIndex = drag.sourceIndex;
      if (home && bounds.length > 1) {
        if (delta < 0) {
          while (
            targetIndex > 0 &&
            home.top + delta < bounds[targetIndex - 1]!.mid
          ) {
            targetIndex -= 1;
          }
        } else if (delta > 0) {
          while (
            targetIndex < bounds.length - 1 &&
            home.bottom + delta > bounds[targetIndex + 1]!.mid
          ) {
            targetIndex += 1;
          }
        }
      }
      drag.targetIndex = targetIndex;
      setDragPreview({
        sectionKey: drag.sectionKey,
        taskId: drag.taskId,
        sourceIndex: drag.sourceIndex,
        targetIndex,
        stride: drag.stride,
        x: drag.lastClientX,
        y: drag.lastClientY,
        offsetX: drag.offsetX,
        offsetY: drag.offsetY,
        width: drag.width,
      });
    },
    [scrollPaneRef],
  );

  const finishDrag = useCallback(
    (mode: "commit" | "cancel") => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      const wasActivated = drag.activated;
      cleanupDragResources(drag);

      if (!wasActivated) return;

      markSuppressedClick(drag.taskId);
      setDragPreview(null);

      if (mode === "cancel") {
        latestRef.current.onCancelAnnounce?.(drag.taskTitle);
        return;
      }

      if (drag.targetIndex === drag.sourceIndex) {
        return;
      }

      void latestRef.current.onCommitReorder(
        drag.sectionKey,
        drag.sectionTaskIds,
        drag.sourceIndex,
        drag.targetIndex,
        { id: drag.taskId, title: drag.taskTitle },
        "pointer",
      );
    },
    [cleanupDragResources, markSuppressedClick],
  );

  const startAutoScrollLoop = useCallback(
    (drag: ActiveDrag) => {
      drag.lastFrameTime = performance.now();
      const tick = (now: number) => {
        if (dragRef.current !== drag || !drag.activated) return;
        const dt = Math.min(0.05, Math.max(0, (now - drag.lastFrameTime) / 1000));
        drag.lastFrameTime = now;
        const pane = scrollPaneRef.current;
        const home = drag.bounds[drag.sourceIndex];
        if (pane && home) {
          const paneRect = pane.getBoundingClientRect();
          const edge = Math.min(Math.max(40, home.height), paneRect.height / 3);
          let speed = 0;
          if (edge > 0) {
            const topDist = drag.lastClientY - paneRect.top;
            const bottomDist = paneRect.bottom - drag.lastClientY;
            if (topDist < edge) {
              const ratio = Math.max(0, Math.min(1, (edge - topDist) / edge));
              speed = -ratio * MAX_AUTO_SCROLL_PX_PER_SEC;
            } else if (bottomDist < edge) {
              const ratio = Math.max(0, Math.min(1, (edge - bottomDist) / edge));
              speed = ratio * MAX_AUTO_SCROLL_PX_PER_SEC;
            }
          }
          if (speed !== 0) {
            const prev = pane.scrollTop;
            pane.scrollTop += speed * dt;
            if (pane.scrollTop !== prev) {
              updatePreview(drag);
            }
          }
        }
        drag.rafId = window.requestAnimationFrame(tick);
      };
      drag.rafId = window.requestAnimationFrame(tick);
    },
    [scrollPaneRef, updatePreview],
  );

  const activateDrag = useCallback(
    (drag: ActiveDrag) => {
      if (drag.activated || dragRef.current !== drag) return;
      drag.activated = true;
      const ul = drag.ul;
      const items = getListItems(ul);
      cancelItemAnimations(items);
      window.getSelection?.()?.removeAllRanges();

      const zoom = elementCssZoom(ul);
      const ulRect = ul.getBoundingClientRect();
      const bounds: StaticBounds[] = items.map((item) => {
        const rect = item.getBoundingClientRect();
        const top =
          item.offsetParent === ul
            ? ulRect.top + ul.clientTop + item.offsetTop * zoom
            : rect.top;
        const height =
          item.offsetParent === ul ? item.offsetHeight * zoom : rect.height;
        return {
          top,
          bottom: top + height,
          height,
          mid: top + height / 2,
        };
      });
      const rawRowGap = Number.parseFloat(getComputedStyle(ul).rowGap);
      const rowGap = Number.isFinite(rawRowGap) ? rawRowGap : 2;
      const liRect = drag.li.getBoundingClientRect();
      const homeCssHeight = drag.li.offsetHeight || liRect.height / zoom;

      drag.bounds = bounds;
      drag.startScrollTop = scrollPaneRef.current?.scrollTop ?? 0;
      drag.width = liRect.width / zoom;
      drag.offsetX = Math.max(
        12,
        Math.min(drag.width - 12, (drag.startX - liRect.left) / zoom),
      );
      drag.offsetY = Math.max(
        10,
        Math.min(
          Math.max(10, homeCssHeight - 10),
          (drag.startY - liRect.top) / zoom,
        ),
      );
      drag.stride = homeCssHeight + rowGap;

      try {
        drag.li.setPointerCapture?.(drag.pointerId);
      } catch {
        // Ignore capture failures on synthetic or disconnected elements.
      }
      updatePreview(drag);
      startAutoScrollLoop(drag);
    },
    [scrollPaneRef, startAutoScrollLoop, updatePreview],
  );

  useLayoutEffect(() => {
    const snapshot = flipRef.current;
    if (!snapshot) return;
    flipRef.current = null;
    if (prefersReducedMotion()) return;
    const ul = listsRef.current.get(snapshot.sectionKey);
    if (!ul) return;
    const items = getListItems(ul);
    for (const item of items) {
      const id = item.dataset.taskId;
      if (!id || typeof item.animate !== "function") continue;
      const before = snapshot.rects.get(id);
      if (!before) continue;
      const after = item.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      if (id === snapshot.movedTaskId) {
        item.dataset.settling = "true";
      }
      const anim = item.animate(
        [
          { translate: `${dx.toFixed(1)}px ${dy.toFixed(1)}px` },
          { translate: "0px 0px" },
        ],
        { duration: FLIP_DURATION_MS, easing: FLIP_EASING },
      );
      const cleanup = () => {
        if (item.dataset.settling === "true") {
          delete item.dataset.settling;
        }
      };
      anim.finished.then(cleanup, cleanup);
    }

    const focusTaskId = focusAfterMoveRef.current;
    if (focusTaskId) {
      focusAfterMoveRef.current = null;
      const targetRow = items.find((el) => el.dataset.taskId === focusTaskId);
      const focusable = targetRow?.querySelector<HTMLElement>(".task-row-open");
      if (focusable) {
        focusable.focus({ preventScroll: true });
        targetRow?.scrollIntoView({ block: "nearest" });
      }
    }
  });

  useEffect(() => {
    return () => {
      clearSuppressedClick();
      const drag = dragRef.current;
      if (drag) {
        dragRef.current = null;
        cleanupDragResources(drag);
      }
    };
  }, [cleanupDragResources, clearSuppressedClick]);

  const registerList = useCallback(
    (sectionKey: string, el: HTMLUListElement | null) => {
      if (el) {
        listsRef.current.set(sectionKey, el);
      } else {
        listsRef.current.delete(sectionKey);
      }
    },
    [],
  );

  const getListProps = useCallback(
    (sectionKey: string, sectionTaskIds: readonly string[]) => {
      const active =
        dragPreview !== null && dragPreview.sectionKey === sectionKey;
      const isDropEnd =
        active && dragPreview.targetIndex === sectionTaskIds.length - 1;
      return {
        ref: (el: HTMLUListElement | null) => registerList(sectionKey, el),
        "data-drag-reordering": active ? "true" : undefined,
        "data-drag-over": active ? "true" : undefined,
        "data-drop-end": isDropEnd ? "true" : undefined,
      };
    },
    [dragPreview, registerList],
  );

  const getRowProps = useCallback(
    (
      sectionKey: string,
      taskId: string,
      taskTitle: string,
      index: number,
      sectionTaskIds: readonly string[],
      reorderable: boolean,
    ) => {
      const active =
        dragPreview !== null && dragPreview.sectionKey === sectionKey;
      const isSource = active && dragPreview.taskId === taskId;
      let shiftY = 0;
      let dropBefore = false;
      if (active && !isSource) {
        if (
          dragPreview.targetIndex < dragPreview.sourceIndex &&
          index >= dragPreview.targetIndex &&
          index < dragPreview.sourceIndex
        ) {
          shiftY = dragPreview.stride;
        } else if (
          dragPreview.targetIndex > dragPreview.sourceIndex &&
          index > dragPreview.sourceIndex &&
          index <= dragPreview.targetIndex
        ) {
          shiftY = -dragPreview.stride;
        }
        const insertionIndex =
          index < dragPreview.sourceIndex ? index : index - 1;
        dropBefore = insertionIndex === dragPreview.targetIndex;
      }

      return {
        "data-drag-source": isSource ? "true" : undefined,
        "data-drop-before": dropBefore ? "true" : undefined,
        style:
          shiftY !== 0
            ? ({ "--task-drag-shift": `${shiftY}px` } as CSSProperties)
            : undefined,
        onPointerDown: (e: React.PointerEvent<HTMLLIElement>) => {
          if (
            !latestRef.current.enabled ||
            !reorderable ||
            sectionTaskIds.length <= 1
          ) {
            return;
          }
          if (dragRef.current) return;
          if (
            e.button !== 0 ||
            e.altKey ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey
          ) {
            return;
          }
          const target = e.target as HTMLElement | null;
          if (target?.closest(INTERACTIVE_CHILD_SELECTOR)) {
            return;
          }
          const ul = listsRef.current.get(sectionKey);
          if (!ul) return;

          const li = e.currentTarget;
          const drag: ActiveDrag = {
            sectionKey,
            taskId,
            taskTitle,
            sourceIndex: index,
            targetIndex: index,
            sectionTaskIds: sectionTaskIds.slice(),
            pointerId: e.pointerId,
            pointerType: e.pointerType,
            startX: e.clientX,
            startY: e.clientY,
            lastClientX: e.clientX,
            lastClientY: e.clientY,
            startScrollTop: scrollPaneRef.current?.scrollTop ?? 0,
            offsetX: 24,
            offsetY: 22,
            width: 320,
            stride: 52,
            bounds: [],
            li,
            ul,
            activated: false,
            holdTimer: null,
            rafId: null,
            lastFrameTime: 0,
          };
          dragRef.current = drag;

          const onPointerMove = (moveEvent: PointerEvent) => {
            const current = dragRef.current;
            if (!current || moveEvent.pointerId !== current.pointerId) return;
            current.lastClientX = moveEvent.clientX;
            current.lastClientY = moveEvent.clientY;
            const dist = Math.hypot(
              moveEvent.clientX - current.startX,
              moveEvent.clientY - current.startY,
            );
            if (!current.activated) {
              if (current.pointerType === "touch") {
                if (dist > TOUCH_CANCEL_MOVE_PX) {
                  finishDrag("cancel");
                }
              } else if (dist >= MOUSE_DRAG_THRESHOLD_PX) {
                activateDrag(current);
              }
              return;
            }
            moveEvent.preventDefault();
            updatePreview(current);
          };

          const onPointerUp = (upEvent: PointerEvent) => {
            const current = dragRef.current;
            if (!current || upEvent.pointerId !== current.pointerId) return;
            finishDrag(current.activated ? "commit" : "cancel");
          };

          const onPointerCancel = (cancelEvent: PointerEvent) => {
            const current = dragRef.current;
            if (!current || cancelEvent.pointerId !== current.pointerId) return;
            finishDrag("cancel");
          };

          const onTouchMove = (touchEvent: TouchEvent) => {
            const current = dragRef.current;
            if (current?.activated) {
              touchEvent.preventDefault();
            }
          };

          const onKeyDown = (keyEvent: KeyboardEvent) => {
            if (keyEvent.key === "Escape" && dragRef.current?.activated) {
              keyEvent.preventDefault();
              keyEvent.stopPropagation();
              finishDrag("cancel");
            }
          };

          const onWindowBlur = () => {
            if (dragRef.current) {
              finishDrag("cancel");
            }
          };

          window.addEventListener("pointermove", onPointerMove, {
            passive: false,
          });
          window.addEventListener("pointerup", onPointerUp);
          window.addEventListener("pointercancel", onPointerCancel);
          window.addEventListener("touchmove", onTouchMove, { passive: false });
          window.addEventListener("keydown", onKeyDown, true);
          window.addEventListener("blur", onWindowBlur);

          teardownListenersRef.current = () => {
            window.removeEventListener("pointermove", onPointerMove);
            window.removeEventListener("pointerup", onPointerUp);
            window.removeEventListener("pointercancel", onPointerCancel);
            window.removeEventListener("touchmove", onTouchMove);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("blur", onWindowBlur);
          };

          if (e.pointerType === "touch") {
            drag.holdTimer = window.setTimeout(() => {
              if (dragRef.current === drag) {
                activateDrag(drag);
              }
            }, TOUCH_HOLD_MS);
          }
        },
        onClickCapture: (e: React.MouseEvent<HTMLLIElement>) => {
          if (suppressClickRef.current?.taskId === taskId) {
            e.preventDefault();
            e.stopPropagation();
            clearSuppressedClick();
          }
        },
        onKeyDown: (e: React.KeyboardEvent<HTMLLIElement>) => {
          if (
            !latestRef.current.enabled ||
            !reorderable ||
            sectionTaskIds.length <= 1
          ) {
            return;
          }
          if (
            !e.altKey ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey ||
            (e.key !== "ArrowUp" && e.key !== "ArrowDown")
          ) {
            return;
          }
          const target = e.target as HTMLElement | null;
          if (
            target?.closest("input, textarea, select, [contenteditable='true']")
          ) {
            return;
          }
          const targetIndex = index + (e.key === "ArrowUp" ? -1 : 1);
          if (targetIndex < 0 || targetIndex >= sectionTaskIds.length) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          captureFlipSnapshot(sectionKey, taskId);
          focusAfterMoveRef.current = taskId;
          void latestRef.current
            .onCommitReorder(
              sectionKey,
              sectionTaskIds.slice(),
              index,
              targetIndex,
              { id: taskId, title: taskTitle },
              "keyboard",
            )
            .then((ok) => {
              if (!ok) {
                if (flipRef.current?.movedTaskId === taskId) {
                  flipRef.current = null;
                }
                if (focusAfterMoveRef.current === taskId) {
                  focusAfterMoveRef.current = null;
                }
              }
            });
        },
      };
    },
    [
      activateDrag,
      captureFlipSnapshot,
      clearSuppressedClick,
      dragPreview,
      finishDrag,
      scrollPaneRef,
      updatePreview,
    ],
  );

  return {
    isDragging: dragPreview !== null,
    dragPreview,
    getListProps,
    getRowProps,
  };
}
