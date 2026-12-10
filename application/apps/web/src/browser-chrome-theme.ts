export type BrowserChromeBackdrop = "stars" | "cosmos" | undefined;

export function resolveBrowserChromeColor({
  splashActive,
  welcomePending,
  ambientBackdropMode,
  effectiveDark,
}: {
  splashActive: boolean;
  welcomePending: boolean;
  ambientBackdropMode?: BrowserChromeBackdrop;
  effectiveDark: boolean;
}): string {
  if (splashActive || welcomePending) {
    return "#000000";
  }
  if (ambientBackdropMode === "stars" || ambientBackdropMode === "cosmos") {
    return effectiveDark ? "#050811" : "#edf5fc";
  }
  return effectiveDark ? "#121214" : "#ececef";
}

export function syncBrowserChromeTheme(
  color: string,
  options: { keepSplashPaint: boolean },
  doc: Document | undefined = typeof document === "undefined"
    ? undefined
    : document,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  if (!options.keepSplashPaint && root?.dataset?.startupPaint) {
    delete root.dataset.startupPaint;
  }
  if (root?.dataset?.nativeMaterial !== "sidebar") {
    if (root?.style) {
      root.style.backgroundColor = color;
    }
    if (doc.body?.style) {
      doc.body.style.backgroundColor = color;
    }
  }
  const head = doc.head;
  if (!head) return;
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = doc.createElement("meta");
    meta.name = "theme-color";
    head.appendChild(meta);
  }
  if (meta.content !== color) {
    meta.content = color;
  }
}
