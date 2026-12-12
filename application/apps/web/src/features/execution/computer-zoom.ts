// View-only transforms. They never send a magnification gesture to the Mac.
// windowPoint already uses the transformed image bounds for subsequent input.
type Point = { x: number; y: number };
type Transform = Point & { scale: number };
const identity = { x: 0, y: 0, scale: 1 };
const clamp = (x: number, extent: number) =>
  Math.max(-extent, Math.min(extent, x));

export function zoomTransform(
  start: Transform,
  from: Point,
  to: Point,
  factor: number,
  bounds: { width: number; height: number },
): Transform {
  const scale = Math.min(5, Math.max(1, start.scale * factor));
  if (scale === 1) return identity;
  return {
    scale,
    x: clamp(
      to.x - ((from.x - start.x) * scale) / start.scale,
      (bounds.width * (scale - 1)) / 2,
    ),
    y: clamp(
      to.y - ((from.y - start.y) * scale) / start.scale,
      (bounds.height * (scale - 1)) / 2,
    ),
  };
}

export function bindComputerZoom(
  area: HTMLElement,
  layer: HTMLElement,
  onZoom: (zoomed: boolean) => void,
) {
  const host = area.ownerDocument.defaultView!;
  const controller = new AbortController();
  const opts = { signal: controller.signal };
  const fingers = new Map<number, Point>();
  let current = identity;
  const apply = (next: Transform) => {
    layer.style.transform =
      next.scale === 1
        ? ""
        : `translate(${next.x}px,${next.y}px) scale(${next.scale})`;
    layer.style.setProperty("--remote-scale", String(next.scale));
    if (next.scale > 1 !== current.scale > 1) onZoom(next.scale > 1);
    current = next;
  };
  const reset = () => {
    fingers.clear();
    apply(identity);
  };
  const point = (e: MouseEvent) => {
    const rect = area.getBoundingClientRect();
    return {
      x: e.clientX - rect.left - rect.width / 2,
      y: e.clientY - rect.top - rect.height / 2,
    };
  };
  const update = () => {
    const [a, b] = [...fingers.values()] as [Point, Point];
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  };
  layer.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType !== "touch") return;
      fingers.set(e.pointerId, point(e));
      if (fingers.size === 2) {
        layer.dispatchEvent(new Event("localzoom"));
        for (const id of fingers.keys())
          if (layer.ownerDocument.defaultView && e.isTrusted)
            layer.setPointerCapture(id);
      }
    },
    opts,
  );
  layer.addEventListener(
    "pointermove",
    (e) => {
      if (!fingers.has(e.pointerId)) return;
      if (fingers.size !== 2) {
        fingers.set(e.pointerId, point(e));
        return;
      }
      const before = update();
      fingers.set(e.pointerId, point(e));
      const after = update();
      apply(
        zoomTransform(
          current,
          before,
          after,
          after.distance / before.distance,
          area.getBoundingClientRect(),
        ),
      );
    },
    opts,
  );
  const lift = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
  };
  for (const type of ["pointerup", "pointercancel"] as const)
    layer.addEventListener(type, lift, opts);
  layer.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      layer.dispatchEvent(new Event("localzoom"));
      const at = point(e);
      apply(
        zoomTransform(
          current,
          at,
          at,
          Math.exp(-e.deltaY * 0.01),
          area.getBoundingClientRect(),
        ),
      );
    },
    { ...opts, passive: false },
  );
  host.addEventListener("blur", () => fingers.clear(), opts);
  let lastSize = area.getBoundingClientRect();
  const resize = new ResizeObserver(() => {
    const rect = area.getBoundingClientRect();
    if (rect.width === lastSize.width && rect.height === lastSize.height)
      return;
    lastSize = rect;
    fingers.clear();
    layer.dispatchEvent(new Event("localzoom"));
    if (current.scale > 1)
      apply(
        zoomTransform(
          current,
          identity,
          identity,
          1,
          area.getBoundingClientRect(),
        ),
      );
  });
  resize.observe(area);
  return {
    reset,
    dispose: () => {
      resize.disconnect();
      controller.abort();
      reset();
    },
  };
}
