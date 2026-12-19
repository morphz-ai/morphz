/** Pure CSS token alignment and live theme mirroring for Morphz sandboxed UIs.
 * Mirrors semantic tokens from `apps/web/src/styles/tokens.css` with zero I/O. */
export const MORPHZ_THEME_TOKEN_NAMES = Object.freeze([
  "--font-ui",
  "--font-editorial",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-base",
  "--text-md",
  "--text-lg",
  "--text-xl",
  "--radius-xs",
  "--radius-control",
  "--radius-card",
  "--radius-canvas",
  "--radius-dialog",
  "--radius-pill",
  "--motion-feedback",
  "--motion-surface",
  "--motion-reveal",
  "--ui-space-1",
  "--ui-space-2",
  "--ui-space-3",
  "--ui-space-4",
  "--ui-space-6",
  "--ui-radius-control",
  "--ui-radius-panel",
] as const);

export type MorphzHostThemeSnapshot = Readonly<{
  appearance: "system" | "light" | "dark";
  resolvedScheme?: "light" | "dark";
  accent: "cyan" | "iris" | "coral" | "mono";
  reducedTransparency?: boolean;
  nativeContrast?: boolean;
  motion?: "full" | "reduced";
}>;

const ACCENT_PALETTE: Record<
  MorphzHostThemeSnapshot["accent"],
  { readonly primary: string; readonly ring: string; readonly muted: string }
> = {
  cyan: {
    primary: "#0ea5b7",
    ring: "rgba(14, 165, 183, 0.35)",
    muted: "rgba(14, 165, 183, 0.12)",
  },
  iris: {
    primary: "#6366f1",
    ring: "rgba(99, 102, 241, 0.35)",
    muted: "rgba(99, 102, 241, 0.12)",
  },
  coral: {
    primary: "#e16f53",
    ring: "rgba(225, 111, 83, 0.35)",
    muted: "rgba(225, 111, 83, 0.12)",
  },
  mono: {
    primary: "#52525b",
    ring: "rgba(82, 82, 91, 0.3)",
    muted: "rgba(82, 82, 91, 0.12)",
  },
};

export function buildMorphzThemeCssVariables(
  snapshot: MorphzHostThemeSnapshot,
): Record<string, string> {
  const isDark =
    snapshot.resolvedScheme === "dark"
      ? true
      : snapshot.resolvedScheme === "light"
        ? false
        : snapshot.appearance === "dark"
          ? true
          : snapshot.appearance === "light"
            ? false
            : typeof matchMedia === "function" &&
              matchMedia("(prefers-color-scheme: dark)").matches;
  const accent = ACCENT_PALETTE[snapshot.accent] ?? ACCENT_PALETTE.cyan;
  const reducedMotion = snapshot.motion === "reduced";
  const highContrast = snapshot.nativeContrast === true;

  return {
    "color-scheme": snapshot.appearance === "system" ? "light dark" : isDark ? "dark" : "light",
    "--font-ui":
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei", sans-serif',
    "--font-editorial":
      '"Iowan Old Style", "New York", "Songti SC", "Noto Serif SC", Georgia, serif',
    "--font-mono":
      'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
    "--text-xs": "11px",
    "--text-sm": "12px",
    "--text-base": "13px",
    "--text-md": "14px",
    "--text-lg": "15px",
    "--text-xl": "18px",
    "--radius-xs": "5px",
    "--radius-control": "8px",
    "--radius-card": "12px",
    "--radius-canvas": "14px",
    "--radius-dialog": "16px",
    "--radius-pill": "999px",
    "--ui-space-1": "4px",
    "--ui-space-2": "8px",
    "--ui-space-3": "12px",
    "--ui-space-4": "16px",
    "--ui-space-6": "24px",
    "--ui-radius-control": "8px",
    "--ui-radius-panel": "12px",
    "--motion-feedback": reducedMotion ? "0ms" : "110ms",
    "--motion-surface": reducedMotion ? "0ms" : "180ms",
    "--motion-reveal": reducedMotion ? "0ms" : "220ms",
    "--morphz-bg": isDark ? "#111318" : "#ffffff",
    "--morphz-surface": isDark ? "#181b22" : "#f7f8fa",
    "--morphz-surface-raised": isDark ? "#1f242d" : "#ffffff",
    "--morphz-border": highContrast
      ? isDark
        ? "rgba(255, 255, 255, 0.34)"
        : "rgba(15, 23, 42, 0.28)"
      : isDark
        ? "rgba(255, 255, 255, 0.1)"
        : "rgba(15, 23, 42, 0.1)",
    "--morphz-ink": isDark ? "#f4f6f9" : "#0f172a",
    "--morphz-ink-muted": isDark ? "#9aa4b2" : "#64748b",
    "--morphz-muted": isDark ? "#9aa4b2" : "#64748b",
    "--morphz-accent": accent.primary,
    "--morphz-accent-ring": accent.ring,
    "--morphz-accent-muted": accent.muted,
    "--morphz-danger": isDark ? "#f87171" : "#dc2626",
    "--morphz-success": isDark ? "#34d399" : "#059669",
    "--morphz-warning": isDark ? "#fbbf24" : "#d97706",
  };
}

export function applyMorphzThemeTokens(
  root: {
    setAttribute(name: string, value: string): void;
    style: { setProperty(name: string, value: string): void };
  },
  snapshot: MorphzHostThemeSnapshot,
): void {
  root.setAttribute("data-appearance", snapshot.appearance);
  root.setAttribute("data-accent", snapshot.accent);
  root.setAttribute(
    "data-reduced-transparency",
    snapshot.reducedTransparency ? "true" : "false",
  );
  root.setAttribute(
    "data-native-contrast",
    snapshot.nativeContrast ? "true" : "false",
  );
  root.setAttribute("data-app-motion", snapshot.motion ?? "full");
  const vars = buildMorphzThemeCssVariables(snapshot);
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
}
