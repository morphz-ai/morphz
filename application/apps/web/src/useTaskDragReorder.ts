import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const MOUSE_DRAG_THRESHOLD_PX = 6;
const TOUCH_HOLD_MS = 220;
const TOUCH_CANCEL_MOVE_PX = 8;
const MAX_HORIZONTAL_DRIFT_PX = 12;
const HORIZONTAL_DRIFT_DAMPING = 0.35;
const MAX_AUTO_SCROLL_PX_PER_SEC = 560;
const FLIP_DURATION_MS = 190;
const CANCEL_SETTLE_DURATION_MS = 180;
const FLIP_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const INTERACTIVE_CHILD_SELECTOR =
  ".task-toggle, .task-row-quick-actions, input, textarea, select, a, [contenteditable='true']";

export interface ReorderTaskTarget {
  id: string;
  title: string;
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

interface ActiveDrag {
  sectionKey: string;
  taskId: string;
  taskTitle: string;
  sourceIndex: number;
  sectionTaskIds: string[];
  pointerId: number;
  pointerType: string;
  startX: number;
  startY: number;
  lastClientX: number;
  lastClientY: number;
  startScrollTop: number;
  draggedHeight: number;
  li: HTMLLIElement;
  ul: HTMLUListElement;
  dropIndex: number;
  currentTranslate: string;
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
  const [isDragging, setIsDragging] = useState(false);
  const listsRef = useRef<Map<string, HTMLUListElement>>(new Map());
  const dragRef = useRef<ActiveDrag | null>(null);
  const flipRef = useRef<FlipSnapshot | null>(null);
  const suppressClickRef = useRef<{ taskId: string; timer: number } | null>(null);
  const focusAfterMoveRef = useRef<string | null>(null);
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

  const animateReturnToOrigin = useCallback(
    (li: HTMLLIElement, fromTranslate: string) => {
      li.style.translate = "";
      delete li.dataset.dragging;
      if (
        prefersReducedMotion() ||
        !fromTranslate ||
        fromTranslate === "0px 0px" ||
        typeof li.animate !== "function"
      ) {
        delete li.dataset.settling;
        return;
      }
      li.dataset.settling = "true";
      const anim = li.animate(
        [{ translate: fromTranslate }, { translate: "0px 0px" }],
        { duration: CANCEL_SETTLE_DURATION_MS, easing: FLIP_EASING },
      );
      const cleanup = () => {
        if (li.dataset.settling === "true") {
          delete li.dataset.settling;
        }
      };
      anim.finished.then(cleanup, cleanup);
    },
    [],
  );

  const teardownListenersRef = useRef<(() => void) | null>(null);

  const cleanupDragDom = useCallback((drag: ActiveDrag) => {
    if (drag.holdTimer !== null) {
      window.clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
    if (drag.rafId !== null) {
      window.cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    delete drag.ul.dataset.drop;
    delete drag.ul.dataset.reordering;
    drag.ul.style.removeProperty("--drop-x");
    drag.ul.style.removeProperty("--drop-y");
    drag.ul.style.removeProperty("--drop-w");
    delete document.documentElement.dataset.taskDragging;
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

  const updateDropPosition = useCallback(
    (drag: ActiveDrag) => {
      const pane = scrollPaneRef.current;
      const scrollDelta = (pane?.scrollTop ?? 0) - drag.startScrollTop;
      const dx = Math.max(
        -MAX_HORIZONTAL_DRIFT_PX,
        Math.min(
          MAX_HORIZONTAL_DRIFT_PX,
          (drag.lastClientX - drag.startX) * HORIZONTAL_DRIFT_DAMPING,
        ),
      );
      const dy = drag.lastClientY - drag.startY + scrollDelta;
      const translate = `${dx.toFixed(1)}px ${dy.toFixed(1)}px`;
      drag.currentTranslate = translate;
      drag.li.style.translate = translate;

      const ul = drag.ul;
      const items = getListItems(ul);
      if (items.length <= 1) {
        drag.dropIndex = drag.sourceIndex;
        delete ul.dataset.drop;
        return;
      }

      const ulRect = ul.getBoundingClientRect();
      const layoutTop = (item: HTMLLIElement) => {
        if (item.offsetParent === ul) {
          return ulRect.top + ul.clientTop + item.offsetTop;
        }
        const rect = item.getBoundingClientRect();
        return item === drag.li ? rect.top - dy : rect.top;
      };
      const layoutHeight = (item: HTMLLIElement) =>
        item.offsetHeight || item.getBoundingClientRect().height;

      const draggedMidY =
        layoutTop(drag.li) + layoutHeight(drag.li) / 2 + dy;

      let dropIndex = items.length;
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const midY = layoutTop(item) + layoutHeight(item) / 2;
        if (draggedMidY < midY) {
          dropIndex = i;
          break;
        }
      }
      drag.dropIndex = dropIndex;

      if (
        dropIndex === drag.sourceIndex ||
        dropIndex === drag.sourceIndex + 1
      ) {
        delete ul.dataset.drop;
        return;
      }

      let markerY: number;
      if (dropIndex === 0) {
        markerY = layoutTop(items[0]!) - 1;
      } else if (dropIndex === items.length) {
        const last = items[items.length - 1]!;
        markerY = layoutTop(last) + layoutHeight(last) + 1;
      } else {
        const prev = items[dropIndex - 1]!;
        const next = items[dropIndex]!;
        markerY =
          (layoutTop(prev) + layoutHeight(prev) + layoutTop(next)) / 2;
      }

      if (pane) {
        const paneRect = pane.getBoundingClientRect();
        if (markerY < paneRect.top || markerY > paneRect.bottom) {
          delete ul.dataset.drop;
          return;
        }
      }

      ul.style.setProperty("--drop-x", `${(ulRect.left + 4).toFixed(1)}px`);
      ul.style.setProperty("--drop-y", `${markerY.toFixed(1)}px`);
      ul.style.setProperty(
        "--drop-w",
        `${Math.max(0, ulRect.width - 8).toFixed(1)}px`,
      );
      ul.dataset.drop = "true";
    },
    [scrollPaneRef],
  );

  const finishDrag = useCallback(
    (mode: "commit" | "cancel") => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      const wasActivated = drag.activated;
      const fromTranslate = drag.currentTranslate;
      cleanupDragDom(drag);

      if (!wasActivated) return;

      setIsDragging(false);

      if (mode === "cancel") {
        markSuppressedClick(drag.taskId);
        animateReturnToOrigin(drag.li, fromTranslate);
        latestRef.current.onCancelAnnounce?.(drag.taskTitle);
        return;
      }

      markSuppressedClick(drag.taskId);
      const toIndex =
        drag.dropIndex > drag.sourceIndex
          ? drag.dropIndex - 1
          : drag.dropIndex;

      if (toIndex === drag.sourceIndex) {
        animateReturnToOrigin(drag.li, fromTranslate);
        return;
      }

      captureFlipSnapshot(drag.sectionKey, drag.taskId);
      drag.li.style.translate = "";
      delete drag.li.dataset.dragging;

      void latestRef.current
        .onCommitReorder(
          drag.sectionKey,
          drag.sectionTaskIds,
          drag.sourceIndex,
          toIndex,
          { id: drag.taskId, title: drag.taskTitle },
          "pointer",
        )
        .then((ok) => {
          if (!ok && flipRef.current?.movedTaskId === drag.taskId) {
            flipRef.current = null;
          }
        });
    },
    [
      animateReturnToOrigin,
      captureFlipSnapshot,
      cleanupDragDom,
      markSuppressedClick,
    ],
  );

  const startAutoScrollLoop = useCallback(
    (drag: ActiveDrag) => {
      drag.lastFrameTime = performance.now();
      const tick = (now: number) => {
        if (dragRef.current !== drag || !drag.activated) return;
        const dt = Math.min(0.05, Math.max(0, (now - drag.lastFrameTime) / 1000));
        drag.lastFrameTime = now;
        const pane = scrollPaneRef.current;
        if (pane) {
          const paneRect = pane.getBoundingClientRect();
          const edge = Math.min(drag.draggedHeight, paneRect.height / 3);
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
              updateDropPosition(drag);
            }
          }
        }
        drag.rafId = window.requestAnimationFrame(tick);
      };
      drag.rafId = window.requestAnimationFrame(tick);
    },
    [scrollPaneRef, updateDropPosition],
  );

  const activateDrag = useCallback(
    (drag: ActiveDrag) => {
      if (drag.activated || dragRef.current !== drag) return;
      drag.activated = true;
      cancelItemAnimations(getListItems(drag.ul));
      window.getSelection?.()?.removeAllRanges();
      drag.startScrollTop = scrollPaneRef.current?.scrollTop ?? 0;
      drag.draggedHeight = drag.li.offsetHeight || drag.li.getBoundingClientRect().height;
      document.documentElement.dataset.taskDragging = "true";
      drag.ul.dataset.reordering = "true";
      drag.li.dataset.dragging = "true";
      try {
        drag.li.setPointerCapture?.(drag.pointerId);
      } catch {
        // Ignore capture failures on synthetic or disconnected elements.
      }
      setIsDragging(true);
      updateDropPosition(drag);
      startAutoScrollLoop(drag);
    },
    [scrollPaneRef, startAutoScrollLoop, updateDropPosition],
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
        cleanupDragDom(drag);
        drag.li.style.translate = "";
        delete drag.li.dataset.dragging;
      }
    };
  }, [cleanupDragDom, clearSuppressedClick]);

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
    (sectionKey: string) => ({
      ref: (el: HTMLUListElement | null) => registerList(sectionKey, el),
    }),
    [registerList],
  );

  const getRowProps = useCallback(
    (
      sectionKey: string,
      taskId: string,
      taskTitle: string,
      index: number,
      sectionTaskIds: readonly string[],
      reorderable: boolean,
    ) => ({
      onPointerDown: (e: React.PointerEvent<HTMLLIElement>) => {
        if (
          !latestRef.current.enabled ||
          !reorderable ||
          sectionTaskIds.length <= 1
        ) {
          return;
        }
        if (dragRef.current) return;
        if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {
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
          sectionTaskIds: sectionTaskIds.slice(),
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          startX: e.clientX,
          startY: e.clientY,
          lastClientX: e.clientX,
          lastClientY: e.clientY,
          startScrollTop: scrollPaneRef.current?.scrollTop ?? 0,
          draggedHeight: li.offsetHeight || li.getBoundingClientRect().height,
          li,
          ul,
          dropIndex: index,
          currentTranslate: "0px 0px",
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
          updateDropPosition(current);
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

        window.addEventListener("pointermove", onPointerMove, { passive: false });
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
        if (target?.closest("input, textarea, select, [contenteditable='true']")) {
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
    }),
    [
      activateDrag,
      captureFlipSnapshot,
      clearSuppressedClick,
      finishDrag,
      scrollPaneRef,
      updateDropPosition,
    ],
  );

  return {
    isDragging,
    getListProps,
    getRowProps,
  };
}
