import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import {
  elementCssZoom,
  releaseAppDragCursor,
  retainAppDragCursor,
} from '../../AppDragGhost.js';
import type { Metric } from './MonitorLayout.js';

// Only move the existing surfaces. Reordering live cards in the DOM on every
// pointermove would interrupt subscriptions, focus and chart interaction.
export function useMetricSort(order: Metric[], move: (id: Metric, index: number) => void) {
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), [order]);

  return function start(event: ReactPointerEvent<HTMLElement>) {
    if (!event.isPrimary || event.pointerType === 'touch' || event.button !== 0 || cancel.current) return;
    if (!(event.target instanceof Element) || event.target.closest(
      'button, a, input, label, select, textarea, summary, [role=switch], [popover]:not(.monitor-layout-popup), .monitor-mini-grid > div',
    )) return;
    const source: HTMLElement = event.currentTarget;
    const list = source.parentElement!;
    const scroll = source.closest<HTMLElement>('.monitor-layout-popup, .inspector-scroll');
    if (!scroll) return;
    const items = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-sort-key]'));
    const origin = items.indexOf(source);
    if (items.length < 2 || origin < 0) return;
    event.preventDefault();
    const { pointerId, clientY: startY } = event;
    const zoom = elementCssZoom(source);
    const bounds = items.map(item => item.getBoundingClientRect());
    const home = bounds[origin]!;
    const initialScroll = scroll.scrollTop;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let active = false, index = origin, y = startY, frame = 0;
    function finish(commit = false) {
      controller.abort();
      cancelAnimationFrame(frame);
      cancel.current = null;
      if (source.hasPointerCapture(pointerId)) source.releasePointerCapture(pointerId);
      if (!active) return;
      releaseAppDragCursor();
      delete list.dataset.sorting;
      delete source.dataset.lifted;
      for (const item of items) item.style.removeProperty('--sort-y');
      if (commit && origin !== index) {
        // The visible neighbours may be separated by hidden metrics.
        const target = order.indexOf(items[index]!.dataset.sortKey as Metric);
        if (target >= 0) move(source.dataset.sortKey as Metric, target);
      }
    }
    function abort() { finish(); }
    function paint() {
      frame = 0;
      const viewport = scroll!.getBoundingClientRect();
      const edge = 32 * zoom;
      const speed = y < viewport.top + edge ? -1 : y > viewport.bottom - edge ? 1 : 0;
      const before = scroll!.scrollTop;
      if (speed) scroll!.scrollTop += speed * 8;
      if (scroll!.scrollTop !== before) frame = requestAnimationFrame(paint);
      const delta = y - startY + (scroll!.scrollTop - initialScroll) * zoom;
      // Compare the moving edge with stationary midpoints, not translated
      // neighbours. This also works when a tall chart passes a folded row.
      index = origin;
      if (delta < 0) {
        while (index > 0 && home.top + delta < midpoint(index - 1)) index--;
      } else {
        while (index < items.length - 1 && home.bottom + delta > midpoint(index + 1)) index++;
      }
      const offset = Math.max(bounds[0]!.top - home.top, Math.min(delta, bounds.at(-1)!.bottom - home.bottom));
      items.forEach((item, i) => {
        const shift = i === origin ? offset : i >= index && i < origin ? home.height : i <= index && i > origin ? -home.height : 0;
        item.style.setProperty('--sort-y', `${shift / zoom}px`);
      });
    }
    function midpoint(i: number) { return bounds[i]!.top + bounds[i]!.height / 2; }
    function update(e: PointerEvent) {
      if (e.pointerId !== pointerId) return;
      y = e.clientY;
      if (!active) {
        if (Math.abs(y - startY) < 4) return;
        active = true;
        retainAppDragCursor();
        list.dataset.sorting = 'true';
        source.dataset.lifted = 'true';
      }
      if (!frame) frame = requestAnimationFrame(paint);
    }
    cancel.current = abort;
    source.setPointerCapture(pointerId);
    source.addEventListener('pointermove', update, options);
    source.addEventListener('pointerup', (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (active) { y = e.clientY; cancelAnimationFrame(frame); paint(); }
      const r = scroll.getBoundingClientRect();
      finish(e.clientX >= r.left && e.clientX <= r.right && y >= r.top && y <= r.bottom);
    }, options);
    source.addEventListener('pointercancel', abort, options);
    source.addEventListener('lostpointercapture', abort, options);
    window.addEventListener('blur', abort, options);
    window.addEventListener('resize', abort, options);
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); abort(); }
    }, { ...options, capture: true });
  };
}
