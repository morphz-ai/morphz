export type BrowserChromeBackdrop = "scenery" | "butterfly" | undefined;
export type BrowserChromeScheme = "light" | "dark";

export function resolveBrowserChromeColor({
  splashActive,
  welcomePending,
  ambientBackdropMode,
  effectiveDark,
  compactViewport,
}: {
  splashActive: boolean;
  welcomePending: boolean;
  ambientBackdropMode?: BrowserChromeBackdrop;
  effectiveDark: boolean;
  compactViewport?: boolean;
}): string {
  if (welcomePending) {
    return "#000000";
  }
  if (splashActive) {
    return effectiveDark ? "#000000" : "#f3f6fa";
  }
  if (ambientBackdropMode === "scenery" || ambientBackdropMode === "butterfly") {
    return effectiveDark ? "#000000" : "#f3f6fa";
  }
  if (compactViewport) {
    return effectiveDark ? "#000000" : "#ffffff";
  }
  return effectiveDark ? "#121214" : "#ececef";
}

export function resolveBrowserChromeScheme({
  splashActive: _splashActive,
  welcomePending,
  effectiveDark,
}: {
  splashActive: boolean;
  welcomePending: boolean;
  effectiveDark: boolean;
}): BrowserChromeScheme {
  if (welcomePending || effectiveDark) {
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
  const targetScheme = options.colorScheme ?? (options.keepSplashPaint ? "dark" : undefined);

  if (options.keepSplashPaint) {
    if (root?.dataset) {
      if (root.dataset.startupPaint !== "splash") {
        root.dataset.startupPaint = "splash";
      }
      const nextSplashTheme = targetScheme === "dark" ? "dark" : "light";
      if (root.dataset.splashTheme !== nextSplashTheme) {
        root.dataset.splashTheme = nextSplashTheme;
      }
    }
  } else if (root?.dataset) {
    if (root.dataset.startupPaint) {
      delete root.dataset.startupPaint;
    }
    if (root.dataset.splashTheme) {
      delete root.dataset.splashTheme;
    }
  }

  if (root?.style) {
    const style = root.style as CSSStyleDeclaration & { colorScheme?: string };
    const nextScheme = targetScheme ?? "";
    const prevColor =
      typeof root.style.getPropertyValue === "function"
        ? root.style.getPropertyValue("--studio-browser-chrome").trim()
        : "";
    if (style.colorScheme !== nextScheme) {
      style.colorScheme = nextScheme;
    }
    if (typeof root.style.setProperty === "function" && prevColor !== color) {
      root.style.setProperty("--studio-browser-chrome", color);
    }
    if (
      root.dataset?.nativeMaterial !== "sidebar" &&
      (prevColor !== color || !style.backgroundColor)
    ) {
      style.backgroundColor = color;
    }
  }

  if (root?.dataset?.nativeMaterial !== "sidebar" && doc.body?.style) {
    if (
      !doc.body.style.backgroundColor ||
      doc.body.style.backgroundColor !== color
    ) {
      doc.body.style.backgroundColor = color;
    }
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

  let meta: HTMLMetaElement | null = null;
  if (typeof doc.querySelectorAll === "function") {
    const metas = Array.from(
      doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
    );
    meta = metas[0] ?? null;
    for (let index = 1; index < metas.length; index++) {
      metas[index]?.remove();
    }
  } else {
    meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  }
  if (!meta) {
    meta = doc.createElement("meta");
    meta.name = "theme-color";
    head.appendChild(meta);
  }
  if (typeof meta.removeAttribute === "function" && meta.hasAttribute?.("media")) {
    meta.removeAttribute("media");
  }
  if (meta.content !== color) {
    meta.content = color;
  }
}
