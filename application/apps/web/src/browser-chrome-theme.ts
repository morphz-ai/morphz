export type BrowserChromeBackdrop = "stars" | "cosmos" | undefined;
export type BrowserChromeScheme = "light" | "dark";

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

export function resolveBrowserChromeScheme({
  splashActive,
  welcomePending,
  effectiveDark,
}: {
  splashActive: boolean;
  welcomePending: boolean;
  effectiveDark: boolean;
}): BrowserChromeScheme {
  if (splashActive || welcomePending || effectiveDark) {
    return "dark";
  }
  return "light";
}

export function syncBrowserChromeTheme(
  color: string,
  options: { keepSplashPaint: boolean; colorScheme?: BrowserChromeScheme },
  doc: Document | undefined = typeof document === "undefined"
    ? undefined
    : document,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  const targetScheme = options.keepSplashPaint ? "dark" : options.colorScheme;

  if (options.keepSplashPaint) {
    if (root?.dataset && root.dataset.startupPaint !== "splash") {
      root.dataset.startupPaint = "splash";
    }
  } else if (root?.dataset?.startupPaint) {
    delete root.dataset.startupPaint;
  }

  if (root?.style) {
    const style = root.style as CSSStyleDeclaration & { colorScheme?: string };
    style.colorScheme = targetScheme ?? "";
    if (root.dataset?.nativeMaterial !== "sidebar") {
      style.backgroundColor = color;
    }
  }

  if (root?.dataset?.nativeMaterial !== "sidebar" && doc.body?.style) {
    doc.body.style.backgroundColor = color;
  }

  const head = doc.head;
  if (!head) return;

  let schemeMeta = doc.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  );
  if (!schemeMeta) {
    schemeMeta = doc.createElement("meta");
    schemeMeta.name = "color-scheme";
    head.appendChild(schemeMeta);
  }
  const desiredSchemeContent = targetScheme ?? "light dark";
  if (schemeMeta.content !== desiredSchemeContent) {
    schemeMeta.content = desiredSchemeContent;
  }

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
