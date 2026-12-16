import { useLayoutEffect, type RefObject } from 'react';

export function useRailPopover(trigger: RefObject<HTMLButtonElement | null>, surface: RefObject<HTMLDivElement | null>, open: boolean, placement: 'fit' | 'outside' = 'fit') {
  useLayoutEffect(() => {
    const panel = surface.current;
    const button = trigger.current;
    if (!panel || !button || !open) return;
    const rail = button.closest('.monitor-mini') ?? button;
    function place() {
      if (!panel || !button) return;
      const zoom = (panel as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
      const bounds = button.getBoundingClientRect();
      const width = innerWidth / zoom, height = innerHeight / zoom;
      const edge = rail.getBoundingClientRect().left / zoom;
      const available = placement === 'outside' ? Math.min(width, edge) : width;
      panel.style.maxWidth = `${Math.max(1, available - 20)}px`;
      panel.style.maxHeight = `${Math.max(1, height - 20)}px`;
      const left = edge - panel.offsetWidth - 10;
      const top = (bounds.top + bounds.bottom) / (2 * zoom) - panel.offsetHeight / 2;
      panel.style.left = `${Math.max(10, Math.min(left, width - panel.offsetWidth - 10))}px`;
      panel.style.top = `${Math.max(10, Math.min(top, height - panel.offsetHeight - 10))}px`;
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    observer.observe(rail);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const first = panel.querySelector<HTMLElement>('input[type=number]') ?? panel.querySelector<HTMLElement>('button:not(:disabled)');
    first?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, trigger, surface, placement]);
}
