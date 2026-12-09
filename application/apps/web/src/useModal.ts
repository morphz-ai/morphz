import { useLayoutEffect, useRef, type RefObject } from "react";

/** Native dialog owns modality; explicitly restore selection and initiating focus. */
export function useModal(
  dialog: RefObject<HTMLDialogElement | null>,
  initialFocus?: RefObject<HTMLElement | null>,
  open = true,
  fallbackFocus?: (origin: HTMLElement) => HTMLElement | null,
) {
  const fallback = useRef(fallbackFocus);
  fallback.current = fallbackFocus;
  useLayoutEffect(() => {
    const origin = document.activeElement as HTMLElement | null;
    const textOrigin =
      origin instanceof HTMLInputElement ||
      origin instanceof HTMLTextAreaElement
        ? origin
        : null;
    const textSelection =
      textOrigin && textOrigin.selectionStart !== null
        ? ([
            textOrigin.selectionStart,
            textOrigin.selectionEnd ?? textOrigin.selectionStart,
          ] as const)
        : null;
    const selection = window.getSelection();
    const ranges = selection
      ? Array.from({ length: selection.rangeCount }, (_, i) =>
          selection.getRangeAt(i).cloneRange(),
        )
      : [];
    const element = dialog.current;
    if (!element || !open) return;
    // Content-local dialogs belong to their canvas, not the workspace that
    // also contains the docked Morphz inspector. Observe that actual region so
    // either sidebar resizing/reflow reanchors the same open dialog.
    const main =
      element.closest<HTMLElement>(".primary-panel") ??
      document.querySelector<HTMLElement>(".workspace");
    let positionedZoom = 0;
    const readZoom = () => {
      // Older engines do not expose cumulative CSS zoom on the native node.
      const native = (element as HTMLElement & { currentCSSZoom?: number })
        .currentCSSZoom;
      if (native !== undefined && Number.isFinite(native) && native > 0)
        return native;
      let zoom = 1;
      for (
        let ancestor: HTMLElement | null = element;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        const value = getComputedStyle(ancestor).zoom;
        const factor = value.endsWith("%")
          ? Number.parseFloat(value) / 100
          : Number.parseFloat(value);
        if (Number.isFinite(factor) && factor > 0) zoom *= factor;
      }
      return zoom;
    };
    const position = () => {
      const bounds = main?.getBoundingClientRect();
      if (!bounds || bounds.width < 1) return;
      // DOMRect is already rendered through CSS zoom. The dialog's fixed
      // offsets and dimensions are layout CSS pixels; applying the rendered
      // coordinates directly would scale them a second time.
      const zoom = readZoom();
      positionedZoom = zoom;
      const viewportWidth = window.innerWidth / zoom;
      const left = Math.max(0, bounds.left);
      const right = Math.min(window.innerWidth, bounds.right);
      const canvasWidth = Math.max(0, right - left) / zoom;
      element.style.setProperty("--modal-viewport-width", `${viewportWidth}px`);
      // A reading dialog may declare a minimum useful measure. Preserve its
      // canvas anchor while it fits; a squeezed canvas must not turn a modal
      // into a two-character-wide column. Surfaces without that declaration
      // keep their existing content-local boundary (including annotations).
      const minimumWidth =
        Number.parseFloat(getComputedStyle(element).minWidth) || 0;
      const useViewport =
        canvasWidth === 0 ||
        (minimumWidth > 0 && canvasWidth - 32 < minimumWidth);
      element.style.setProperty(
        "--modal-center",
        `${useViewport ? viewportWidth / 2 : (left + right) / (2 * zoom)}px`,
      );
      element.style.setProperty(
        "--modal-max-width",
        `${Math.max(0, (useViewport ? viewportWidth : canvasWidth) - 32)}px`,
      );
      element.style.setProperty(
        "--modal-max-height",
        `${Math.max(0, window.innerHeight / zoom - 32)}px`,
      );
      element.style.setProperty("--modal-region-top", `${bounds.top / zoom}px`);
      element.style.setProperty(
        "--modal-viewport-height",
        `${window.innerHeight / zoom}px`,
      );
    };
    const observer = new ResizeObserver(position);
    if (main) observer.observe(main);
    // A live CSS zoom change need not resize the observed layout box or send
    // a window resize. Scope this observer to the shell's editable zoom roots.
    const cssZoom = new MutationObserver(() => {
      if (readZoom() !== positionedZoom) position();
    });
    const app = element.closest(".app");
    for (const root of [document.documentElement, document.body, app])
      if (root)
        cssZoom.observe(root, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", position);
    element.showModal();
    // Hidden dialogs report currentCSSZoom=1 even inside a zoomed canvas.
    // Measure after showModal exposes the real scale, synchronously before paint;
    // the initial position must not depend on a later ResizeObserver delivery.
    position();
    // Chromium can move Tab from the last native-dialog control to browser
    // chrome (and leave activeElement on body). Keep this task's keyboard loop
    // explicit, including compact headers/footers whose DOM order has changed.
    const keepFocus = (event: KeyboardEvent) => {
      // React controls handle IME, Escape and Tab before this native boundary.
      // Escape still belongs to the modal even if that handler unmounted it.
      // Do not prevent the browser's cancel action for an unhandled Escape.
      if (event.key === "Escape") {
        event.stopPropagation();
        return;
      }
      if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        !element.isConnected ||
        !element.open
      )
        return;
      const controls = [
        ...element.querySelectorAll<HTMLElement>(
          "a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=true]",
        ),
      ].filter(
        (control) =>
          control.tabIndex >= 0 &&
          !control.matches(":disabled") &&
          !control.closest("[inert]") &&
          control.getClientRects().length > 0 &&
          getComputedStyle(control).visibility !== "hidden",
      );
      const first = controls[0],
        last = controls.at(-1);
      if (
        !first ||
        (event.shiftKey
          ? document.activeElement === first
          : document.activeElement === last)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    const scopeKeyboardEvent = (event: KeyboardEvent) => {
      if (
        (event.key !== "Escape" && event.key !== "Tab") ||
        event
          .composedPath()
          .find((node) => node instanceof HTMLDialogElement) !== element
      )
        return;
      // A dialog-level bubble listener runs before React's delegated handlers.
      // Capture ownership now, then finish after those handlers at document.
      // This event-scoped listener intentionally survives synchronous cleanup:
      // removing the dialog must not expose this same Escape to window shortcuts.
      const finish = (candidate: KeyboardEvent) => {
        if (candidate !== event) return;
        document.removeEventListener("keydown", finish);
        window.clearTimeout(cleanup);
        keepFocus(event);
      };
      document.addEventListener("keydown", finish);
      // A child may stop propagation, so document may never receive this key.
      // Native input dispatch may run microtasks between listeners; retain the
      // guard through the whole event task, not just the capture callback.
      const cleanup = window.setTimeout(
        () => document.removeEventListener("keydown", finish),
        0,
      );
    };
    element.addEventListener("keydown", scopeKeyboardEvent, true);
    (
      initialFocus?.current ??
      element.querySelector<HTMLElement>("[autofocus]") ??
      element.querySelector<HTMLElement>("input, textarea, select") ??
      element.querySelector<HTMLElement>("button")
    )?.focus();
    return () => {
      observer.disconnect();
      cssZoom.disconnect();
      element.removeEventListener("keydown", scopeKeyboardEvent, true);
      window.removeEventListener("resize", position);
      element.close();
      if (origin?.isConnected && !document.querySelector("dialog[open]")) {
        const returnTarget = origin.getClientRects().length
          ? origin
          : (origin.closest("details")?.querySelector<HTMLElement>("summary") ??
            fallback.current?.(origin));
        returnTarget?.focus({ preventScroll: true });
        if (textOrigin && textSelection)
          textOrigin.setSelectionRange(...textSelection);
        else if (
          ranges.every(
            (r) => r.startContainer.isConnected && r.endContainer.isConnected,
          )
        ) {
          selection?.removeAllRanges();
          for (const range of ranges) selection?.addRange(range);
        }
      }
    };
  }, [dialog, initialFocus, open]);
}
