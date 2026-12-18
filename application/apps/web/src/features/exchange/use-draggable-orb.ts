import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

const ORB_STORAGE_KEY = "morphz:exchange-orb-pos:v1";
const ORB_MARGIN_PX = 12;
const ORB_SIZE_PX = 44;
const DRAG_THRESHOLD_PX = 5;

type StoredOrbRatio = {
  leftRatio: number;
  topRatio: number;
};

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function readStoredRatio(): StoredOrbRatio | null {
  try {
    const raw = window.localStorage.getItem(ORB_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.leftRatio === "number" &&
      Number.isFinite(rec.leftRatio) &&
      typeof rec.topRatio === "number" &&
      Number.isFinite(rec.topRatio)
    ) {
      return {
        leftRatio: clamp(rec.leftRatio, 0, 1),
        topRatio: clamp(rec.topRatio, 0, 1),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredRatio(ratio: StoredOrbRatio): void {
  try {
    window.localStorage.setItem(ORB_STORAGE_KEY, JSON.stringify(ratio));
  } catch {
    // Ignore storage quota or sandbox restriction.
  }
}

/**
 * Manages free dragging and boundary clamping for the circular Exchange orb
 * inside its `.primary-panel` bounds.
 */
export function useDraggableOrb(enabled: boolean) {
  const [orbElement, setOrbElement] = useState<HTMLButtonElement | null>(null);
  const [ratio, setRatio] = useState<StoredOrbRatio | null>(() =>
    enabled && typeof window !== "undefined" ? readStoredRatio() : null,
  );
  const [position, setPosition] = useState<{ left: number; top: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  const dragSessionRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startLeft: number;
    startTop: number;
    boundsLeft: number;
    boundsTop: number;
    maxLeft: number;
    maxTop: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);

  const resolveContainer = useCallback(
    (node: HTMLElement | null) =>
      node?.closest<HTMLElement>(".primary-panel") ?? null,
    [],
  );

  const syncFromRatio = useCallback(
    (nextRatio: StoredOrbRatio | null) => {
      if (!enabled || !orbElement || !nextRatio) {
        setPosition(null);
        return;
      }
      const container = resolveContainer(orbElement);
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const width = orbElement.offsetWidth || ORB_SIZE_PX;
      const height = orbElement.offsetHeight || ORB_SIZE_PX;
      const maxLeft = Math.max(ORB_MARGIN_PX, rect.width - width - ORB_MARGIN_PX);
      const maxTop = Math.max(ORB_MARGIN_PX, rect.height - height - ORB_MARGIN_PX);
      setPosition({
        left: Math.round(
          ORB_MARGIN_PX + nextRatio.leftRatio * (maxLeft - ORB_MARGIN_PX),
        ),
        top: Math.round(
          ORB_MARGIN_PX + nextRatio.topRatio * (maxTop - ORB_MARGIN_PX),
        ),
      });
    },
    [enabled, orbElement, resolveContainer],
  );

  useLayoutEffect(() => {
    syncFromRatio(ratio);
  }, [ratio, syncFromRatio]);

  useEffect(() => {
    if (!enabled || !orbElement) return;
    const container = resolveContainer(orbElement);
    if (!container) return;
    const observer = new ResizeObserver(() => {
      syncFromRatio(ratio);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [enabled, orbElement, ratio, resolveContainer, syncFromRatio]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (!enabled || event.button !== 0) return;
      const target = event.currentTarget;
      const container = resolveContainer(target);
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      const orbRect = target.getBoundingClientRect();
      const zoom = orbRect.width > 0 ? orbRect.width / (target.offsetWidth || ORB_SIZE_PX) : 1;
      const startLeft = (orbRect.left - containerRect.left) / zoom;
      const startTop = (orbRect.top - containerRect.top) / zoom;
      const maxLeft = Math.max(
        ORB_MARGIN_PX,
        containerRect.width / zoom - (target.offsetWidth || ORB_SIZE_PX) - ORB_MARGIN_PX,
      );
      const maxTop = Math.max(
        ORB_MARGIN_PX,
        containerRect.height / zoom - (target.offsetHeight || ORB_SIZE_PX) - ORB_MARGIN_PX,
      );
      dragSessionRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startLeft,
        startTop,
        boundsLeft: containerRect.left,
        boundsTop: containerRect.top,
        maxLeft,
        maxTop,
        moved: false,
      };
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic test environments may not implement pointer capture.
      }
    },
    [enabled, resolveContainer],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      if (!session.moved && Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) {
        return;
      }
      if (!session.moved) {
        session.moved = true;
        setDragging(true);
      }
      const nextLeft = Math.round(
        clamp(session.startLeft + dx, ORB_MARGIN_PX, session.maxLeft),
      );
      const nextTop = Math.round(
        clamp(session.startTop + dy, ORB_MARGIN_PX, session.maxTop),
      );
      setPosition({ left: nextLeft, top: nextTop });
    },
    [],
  );

  const finishDrag = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragSessionRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release failure.
    }
    if (!session.moved) {
      setDragging(false);
      return;
    }
    suppressNextClickRef.current = true;
    setDragging(false);
    const dx = event.clientX - session.startClientX;
    const dy = event.clientY - session.startClientY;
    const finalLeft = clamp(session.startLeft + dx, ORB_MARGIN_PX, session.maxLeft);
    const finalTop = clamp(session.startTop + dy, ORB_MARGIN_PX, session.maxTop);
    const spanX = Math.max(1, session.maxLeft - ORB_MARGIN_PX);
    const spanY = Math.max(1, session.maxTop - ORB_MARGIN_PX);
    const nextRatio: StoredOrbRatio = {
      leftRatio: clamp((finalLeft - ORB_MARGIN_PX) / spanX, 0, 1),
      topRatio: clamp((finalTop - ORB_MARGIN_PX) / spanY, 0, 1),
    };
    setRatio(nextRatio);
    writeStoredRatio(nextRatio);
  }, []);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressNextClickRef.current) return false;
    suppressNextClickRef.current = false;
    return true;
  }, []);

  const style: CSSProperties | undefined =
    enabled && position
      ? {
          left: `${position.left}px`,
          top: `${position.top}px`,
          right: "auto",
          bottom: "auto",
        }
      : undefined;

  return {
    setOrbElement,
    dragging,
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    consumeSuppressedClick,
  };
}
