// The reviewed October 20 event-order and initial-position changes of modal owners.
// Normalize only these exact spans back to the unchanged migration baselines;
// never replace the archived owner hashes with a new whole-file snapshot.
export const modalKeyboardChanges = [
  [
    `      // React controls handle IME, Escape and Tab before this native boundary.
      // Escape still belongs to the modal even if that handler unmounted it.
      // Do not prevent the browser's cancel action for an unhandled Escape.`,
    `      // A cancel handler may synchronously unmount the dialog before the
      // window shortcut sees this key. Escape still belongs to this modal,
      // never to the inspector/composer underneath it. Keep native cancel.`,
  ],
  [
    `      if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        !element.isConnected ||
        !element.open
      )
        return;`,
    `      if (event.key !== "Tab" || event.defaultPrevented) return;`,
  ],
  [
    `    const scopeKeyboardEvent = (event: KeyboardEvent) => {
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
    element.addEventListener("keydown", scopeKeyboardEvent, true);`,
    `    element.addEventListener("keydown", keepFocus);`,
  ],
  [
    `      element.removeEventListener("keydown", scopeKeyboardEvent, true);`,
    `      element.removeEventListener("keydown", keepFocus);`,
  ],
] as const;

export const modalInitialPositionChange = [
  `    element.showModal();
    // Hidden dialogs report currentCSSZoom=1 even inside a zoomed canvas.
    // Measure after showModal exposes the real scale, synchronously before paint;
    // the initial position must not depend on a later ResizeObserver delivery.
    position();`,
  `    position();
    element.showModal();`,
] as const;

export const inspectorModalKeyboardGuard = `        // A portaled modal is still a React descendant of this inspector.
        // Its child handlers run first; even synchronous unmount must not make
        // that modal's Escape close the inspector as the event bubbles here.
        if (
          event.nativeEvent
            .composedPath()
            .some((node) => node instanceof HTMLDialogElement)
        )
          return;
`;

function replaceExactlyOnce(source: string, current: string, old: string) {
  if (source.split(current).length !== 2)
    throw new Error("Unreviewed modal keyboard boundary change");
  return source.replace(current, old);
}

// Live zoom updates and the visible-canvas clamp are independent of native
// Tab/Escape and focus restoration. Record only the exact reviewed geometry
// spans so both the historical owner hash and mutant checks remain effective.
export const modalLiveZoomChanges = [
  [
`    let positionedZoom = 0;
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
`,
"",
  ],
  [
`      const zoom = readZoom();
      positionedZoom = zoom;
`,
`      const nativeZoom = (element as HTMLElement & { currentCSSZoom?: number })
        .currentCSSZoom;
      let zoom = nativeZoom ?? 1;
      if (nativeZoom === undefined) {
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
      }
      if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
`,
  ],
  [
`      const left = Math.max(0, bounds.left);
      const right = Math.min(window.innerWidth, bounds.right);
      const canvasWidth = Math.max(0, right - left) / zoom;
`,
"",
  ],
  [
`        canvasWidth === 0 ||
        (minimumWidth > 0 && canvasWidth - 32 < minimumWidth);
`,
`        minimumWidth > 0 && bounds.width / zoom - 32 < minimumWidth;
`,
  ],
  [
`        \`\${useViewport ? viewportWidth / 2 : (left + right) / (2 * zoom)}px\`,
`,
`        \`\${useViewport ? viewportWidth / 2 : (bounds.x + bounds.width / 2) / zoom}px\`,
`,
  ],
  [
`        \`\${Math.max(0, (useViewport ? viewportWidth : canvasWidth) - 32)}px\`,
`,
`        \`\${Math.max(0, (useViewport ? viewportWidth : bounds.width / zoom) - 32)}px\`,
`,
  ],
  [
`    // A live CSS zoom change need not resize the observed layout box or send
    // a window resize. Scope this observer to the shell's editable zoom roots.
    const cssZoom = new MutationObserver(() => {
      if (readZoom() !== positionedZoom) position();
    });
    const app = element.closest(".app");
    for (const root of [document.documentElement, document.body, app])
      if (root)
        cssZoom.observe(root, { attributes: true, attributeFilter: ["style"] });
`,
"",
  ],
  [
`      cssZoom.disconnect();
`,
"",
  ],
] as const;

export function beforeReviewedModalChanges(source: string) {
  for (const [current, old] of modalLiveZoomChanges)
    source = replaceExactlyOnce(source, current, old);
  source = replaceExactlyOnce(source, ...modalInitialPositionChange);
  for (const [current, old] of modalKeyboardChanges)
    source = replaceExactlyOnce(source, current, old);
  return source;
}

// The Studio shell wraps the same aside in another element. Verify the exact
// keyboard guard at either recorded indentation, not an arbitrary substring.
export const nestedInspectorModalKeyboardGuard =
  inspectorModalKeyboardGuard.replace(/^(?= +\S)/gm, "  ");

export function beforeReviewedInspectorKeyboardChange(source: string) {
  const candidates = [
    "\n" + inspectorModalKeyboardGuard,
    "\n" + nestedInspectorModalKeyboardGuard,
  ].filter((guard) => source.includes(guard));
  if (candidates.length !== 1)
    throw new Error("Unreviewed modal keyboard boundary change");
  return replaceExactlyOnce(source, candidates[0]!, "\n");
}
