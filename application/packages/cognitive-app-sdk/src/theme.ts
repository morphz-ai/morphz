/** Pure CSS theme alignment and live theme mirroring for Morphz sandboxed UIs.
 * Mirrors semantic theme variables from `apps/web/src/styles/tokens.css` with zero I/O. */
export const MORPHZ_THEME_VARIABLE_NAMES = Object.freeze([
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
  "--morphz-shell",
  "--morphz-bg",
  "--morphz-canvas",
  "--morphz-surface",
  "--morphz-surface-subtle",
  "--morphz-surface-raised",
  "--morphz-hover",
  "--morphz-selection",
  "--morphz-control-fill",
  "--morphz-control-glass",
  "--morphz-control-glass-hover",
  "--morphz-segment-track",
  "--morphz-segment-active",
  "--morphz-ink",
  "--morphz-ink-secondary",
  "--morphz-ink-muted",
  "--morphz-muted",
  "--morphz-faint",
  "--morphz-hairline",
  "--morphz-border",
  "--morphz-border-strong",
  "--morphz-control-border",
  "--morphz-accent",
  "--morphz-accent-strong",
  "--morphz-on-accent",
  "--morphz-accent-soft",
  "--morphz-accent-muted",
  "--morphz-accent-ring",
  "--morphz-success",
  "--morphz-success-soft",
  "--morphz-warning",
  "--morphz-warning-soft",
  "--morphz-danger",
  "--morphz-danger-soft",
  "--morphz-on-danger",
  "--morphz-surface-dialog",
  "--morphz-surface-popover",
  "--morphz-popup-blur",
  "--morphz-backdrop",
  "--morphz-elevation-small",
  "--morphz-elevation-popover",
  "--morphz-elevation-modal",
  "--morphz-glass-rim",
  "--morphz-glass-specular-edge",
] as const);

export type MorphzHostThemeSnapshot = Readonly<{
  appearance: "system" | "light" | "dark";
  resolvedScheme?: "light" | "dark";
  ambientBackdrop?: "solid" | "scenery" | "butterfly";
  accent: "cyan" | "iris" | "coral" | "mono";
  reducedTransparency?: boolean;
  nativeContrast?: boolean;
  motion?: "full" | "reduced";
}>;

type AccentEntry = {
  readonly primary: string;
  readonly strong: string;
  readonly onAccent: string;
  readonly soft: string;
  readonly ring: string;
};

const ACCENT_PALETTE: Record<
  MorphzHostThemeSnapshot["accent"],
  { readonly light: AccentEntry; readonly dark: AccentEntry }
> = {
  cyan: {
    light: {
      primary: "#0f7b88",
      strong: "#095c66",
      onAccent: "#ffffff",
      soft: "rgba(15, 123, 136, 0.11)",
      ring: "rgba(15, 123, 136, 0.32)",
    },
    dark: {
      primary: "#56d0de",
      strong: "#39b4c3",
      onAccent: "#0a181a",
      soft: "rgba(86, 208, 222, 0.15)",
      ring: "rgba(86, 208, 222, 0.35)",
    },
  },
  iris: {
    light: {
      primary: "#684ed0",
      strong: "#4f36b5",
      onAccent: "#ffffff",
      soft: "rgba(104, 78, 208, 0.11)",
      ring: "rgba(104, 78, 208, 0.32)",
    },
    dark: {
      primary: "#a58cff",
      strong: "#9d84fa",
      onAccent: "#141024",
      soft: "rgba(165, 140, 255, 0.16)",
      ring: "rgba(165, 140, 255, 0.35)",
    },
  },
  coral: {
    light: {
      primary: "#bc5246",
      strong: "#963b31",
      onAccent: "#ffffff",
      soft: "rgba(188, 82, 70, 0.11)",
      ring: "rgba(188, 82, 70, 0.32)",
    },
    dark: {
      primary: "#f08a7e",
      strong: "#df7164",
      onAccent: "#250f0d",
      soft: "rgba(240, 138, 126, 0.16)",
      ring: "rgba(240, 138, 126, 0.35)",
    },
  },
  mono: {
    light: {
      primary: "#272930",
      strong: "#111217",
      onAccent: "#ffffff",
      soft: "rgba(39, 41, 48, 0.09)",
      ring: "rgba(39, 41, 48, 0.28)",
    },
    dark: {
      primary: "#e2e4eb",
      strong: "#ffffff",
      onAccent: "#141418",
      soft: "rgba(226, 228, 235, 0.13)",
      ring: "rgba(226, 228, 235, 0.32)",
    },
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
  const accentSet = ACCENT_PALETTE[snapshot.accent] ?? ACCENT_PALETTE.cyan;
  const accent = isDark ? accentSet.dark : accentSet.light;
  const reducedMotion = snapshot.motion === "reduced";
  const highContrast = snapshot.nativeContrast === true;
  const solidSurfaces = snapshot.reducedTransparency === true || highContrast;
  const ambientBackdrop = snapshot.ambientBackdrop ?? "solid";
  const ambientGlass =
    !solidSurfaces &&
    (ambientBackdrop === "scenery" || ambientBackdrop === "butterfly");
  const canvas = ambientGlass ? "transparent" : isDark ? "#1b1b1f" : "#ffffff";
  const ink = isDark ? "#f4f4f5" : "#18181b";
  const muted = isDark ? "#9898a4" : "#62626b";
  const border = highContrast
    ? isDark
      ? "#8e8e98"
      : "#898992"
    : ambientGlass
      ? isDark
        ? "rgba(204, 228, 255, 0.10)"
        : "rgba(15, 23, 42, 0.09)"
      : isDark
        ? "rgba(255, 255, 255, 0.08)"
        : "rgba(24, 24, 27, 0.08)";
  const hairline = highContrast
    ? border
    : ambientGlass
      ? isDark
        ? "rgba(204, 228, 255, 0.07)"
        : "rgba(15, 23, 42, 0.065)"
      : isDark
        ? "rgba(255, 255, 255, 0.06)"
        : "rgba(24, 24, 27, 0.06)";
  const borderStrong = highContrast
    ? ink
    : ambientGlass
      ? isDark
        ? "rgba(204, 228, 255, 0.16)"
        : "rgba(15, 23, 42, 0.15)"
      : isDark
        ? "rgba(255, 255, 255, 0.12)"
        : "rgba(24, 24, 27, 0.14)";
  const controlBorder = highContrast
    ? ink
    : ambientGlass
      ? isDark
        ? "rgba(204, 228, 255, 0.14)"
        : "rgba(15, 23, 42, 0.13)"
      : isDark
        ? "rgba(255, 255, 255, 0.14)"
        : "rgba(24, 24, 27, 0.12)";
  const solidDialog = isDark ? "#26262c" : "#ffffff";

  return {
    "color-scheme": isDark ? "dark" : "light",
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
    "--morphz-shell": ambientGlass
      ? isDark
        ? "rgba(9, 12, 19, 0.54)"
        : "rgba(240, 243, 248, 0.68)"
      : isDark
        ? "#121214"
        : "#f3f3f6",
    "--morphz-bg": canvas,
    "--morphz-canvas": canvas,
    "--morphz-surface": ambientGlass
      ? isDark
        ? "rgba(20, 26, 38, 0.54)"
        : "rgba(255, 255, 255, 0.66)"
      : isDark
        ? "#222227"
        : "#f8f8fa",
    "--morphz-surface-subtle": ambientGlass
      ? isDark
        ? "rgba(26, 33, 48, 0.52)"
        : "rgba(244, 247, 251, 0.68)"
      : isDark
        ? "#2a2a31"
        : "#f3f3f7",
    "--morphz-surface-raised": ambientGlass
      ? isDark
        ? "rgba(28, 36, 52, 0.72)"
        : "rgba(255, 255, 255, 0.86)"
      : isDark
        ? "#28282f"
        : "#ffffff",
    "--morphz-hover": ambientGlass
      ? isDark
        ? "rgba(196, 226, 255, 0.085)"
        : "rgba(15, 23, 42, 0.055)"
      : isDark
        ? "#2e2e35"
        : "#e7e7ec",
    "--morphz-selection": ambientGlass
      ? isDark
        ? "rgba(196, 226, 255, 0.14)"
        : "rgba(15, 23, 42, 0.09)"
      : isDark
        ? "#36363e"
        : "#e8e8ee",
    "--morphz-control-fill": ambientGlass
      ? isDark
        ? "rgba(22, 28, 42, 0.72)"
        : "rgba(255, 255, 255, 0.82)"
      : isDark
        ? "#2b2b31"
        : "#ffffff",
    "--morphz-control-glass": solidSurfaces
      ? isDark
        ? "#2b2b31"
        : "#ffffff"
      : ambientGlass
        ? isDark
          ? "linear-gradient(180deg, rgba(214, 236, 255, 0.09) 0%, rgba(214, 236, 255, 0.035) 100%) rgba(22, 28, 42, 0.64)"
          : "linear-gradient(180deg, rgba(255, 255, 255, 0.86) 0%, rgba(246, 249, 253, 0.74) 100%) rgba(255, 255, 255, 0.72)"
        : isDark
          ? "linear-gradient(180deg, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0.032) 100%) #2b2b31"
          : "linear-gradient(180deg, rgba(255, 255, 255, 0.98) 0%, rgba(242, 244, 248, 0.92) 100%) #ffffff",
    "--morphz-control-glass-hover": solidSurfaces
      ? isDark
        ? "#2e2e35"
        : "#e7e7ec"
      : ambientGlass
        ? isDark
          ? "linear-gradient(180deg, rgba(214, 236, 255, 0.14) 0%, rgba(214, 236, 255, 0.06) 100%) rgba(28, 36, 52, 0.78)"
          : "linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, rgba(240, 245, 252, 0.86) 100%) rgba(255, 255, 255, 0.86)"
        : isDark
          ? "linear-gradient(180deg, rgba(255, 255, 255, 0.125) 0%, rgba(255, 255, 255, 0.055) 100%) #2e2e35"
          : "linear-gradient(180deg, rgba(255, 255, 255, 1) 0%, rgba(235, 238, 245, 0.96) 100%) #e7e7ec",
    "--morphz-segment-track": ambientGlass
      ? isDark
        ? "rgba(10, 14, 22, 0.62)"
        : "rgba(226, 232, 240, 0.72)"
      : isDark
        ? "rgba(255, 255, 255, 0.06)"
        : "rgba(24, 24, 27, 0.055)",
    "--morphz-segment-active": ambientGlass
      ? isDark
        ? "rgba(34, 44, 62, 0.82)"
        : "rgba(255, 255, 255, 0.94)"
      : isDark
        ? "rgba(255, 255, 255, 0.12)"
        : "#ffffff",
    "--morphz-ink": ink,
    "--morphz-ink-secondary": isDark ? "#b3b3bc" : "#4a4a52",
    "--morphz-ink-muted": muted,
    "--morphz-muted": muted,
    "--morphz-faint": isDark ? "#6b6b76" : "#a1a1aa",
    "--morphz-hairline": hairline,
    "--morphz-border": border,
    "--morphz-border-strong": borderStrong,
    "--morphz-control-border": controlBorder,
    "--morphz-accent": accent.primary,
    "--morphz-accent-strong": accent.strong,
    "--morphz-on-accent": accent.onAccent,
    "--morphz-accent-soft": accent.soft,
    "--morphz-accent-muted": accent.soft,
    "--morphz-accent-ring": accent.ring,
    "--morphz-success": isDark ? "#70d48c" : "#187d3d",
    "--morphz-success-soft": isDark
      ? "rgba(112, 212, 140, 0.16)"
      : "rgba(24, 125, 61, 0.11)",
    "--morphz-warning": isDark ? "#f0b86d" : "#8a4e16",
    "--morphz-warning-soft": isDark
      ? "rgba(240, 184, 109, 0.16)"
      : "rgba(138, 78, 22, 0.11)",
    "--morphz-danger": isDark ? "#f28b91" : "#b4232c",
    "--morphz-danger-soft": isDark
      ? "rgba(242, 139, 145, 0.16)"
      : "rgba(180, 35, 44, 0.10)",
    "--morphz-on-danger": isDark ? "#2e0d10" : "#ffffff",
    "--morphz-surface-dialog": solidSurfaces
      ? solidDialog
      : ambientGlass
        ? isDark
          ? "rgba(13, 18, 28, 0.76)"
          : "rgba(255, 255, 255, 0.86)"
        : isDark
          ? "rgba(34, 34, 39, 0.88)"
          : "rgba(255, 255, 255, 0.9)",
    "--morphz-surface-popover": solidSurfaces
      ? solidDialog
      : ambientGlass
        ? isDark
          ? "rgba(14, 19, 30, 0.76)"
          : "rgba(255, 255, 255, 0.84)"
        : isDark
          ? "rgba(34, 34, 39, 0.84)"
          : "rgba(255, 255, 255, 0.88)",
    "--morphz-popup-blur": solidSurfaces ? "none" : "blur(28px) saturate(1.8)",
    "--morphz-backdrop": isDark
      ? "rgba(0, 0, 0, 0.56)"
      : "rgba(15, 23, 42, 0.24)",
    "--morphz-elevation-small": isDark
      ? "0 1px 2px rgba(0, 0, 0, 0.24)"
      : "0 1px 2px rgba(0, 0, 0, 0.04)",
    "--morphz-elevation-popover": isDark
      ? "0 14px 36px -6px rgba(0, 0, 0, 0.56), 0 2px 8px rgba(0, 0, 0, 0.34)"
      : "0 14px 36px -6px rgba(15, 23, 42, 0.15), 0 2px 8px rgba(15, 23, 42, 0.07)",
    "--morphz-elevation-modal": isDark
      ? "0 32px 80px -14px rgba(0, 0, 0, 0.72), 0 4px 14px rgba(0, 0, 0, 0.4)"
      : "0 32px 80px -14px rgba(15, 23, 42, 0.24), 0 4px 14px rgba(15, 23, 42, 0.08)",
    "--morphz-glass-rim": solidSurfaces
      ? "none"
      : isDark
        ? "inset 0 1px 0 rgba(255, 255, 255, 0.11), inset 0 -0.5px 0 rgba(0, 0, 0, 0.45)"
        : "inset 0 1px 0 rgba(255, 255, 255, 0.88), inset 0 -0.5px 0 rgba(15, 23, 42, 0.06)",
    "--morphz-glass-specular-edge": solidSurfaces
      ? "none"
      : isDark
        ? "inset 0 1px 0 rgba(255, 255, 255, 0.13), inset 0 -1px 0 rgba(0, 0, 0, 0.24)"
        : "inset 0 1px 0 rgba(255, 255, 255, 0.96), inset 0 -1px 0 rgba(15, 23, 42, 0.045)",
  };
}

export function applyMorphzTheme(
  root: {
    setAttribute(name: string, value: string): void;
    style: { setProperty(name: string, value: string): void };
  },
  snapshot: MorphzHostThemeSnapshot,
): void {
  const vars = buildMorphzThemeCssVariables(snapshot);
  root.setAttribute("data-scheme", vars["color-scheme"]!);
  root.setAttribute("data-appearance", snapshot.appearance);
  root.setAttribute("data-accent", snapshot.accent);
  root.setAttribute(
    "data-ambient-backdrop",
    snapshot.ambientBackdrop ?? "solid",
  );
  root.setAttribute(
    "data-reduced-transparency",
    snapshot.reducedTransparency ? "true" : "false",
  );
  root.setAttribute(
    "data-native-contrast",
    snapshot.nativeContrast ? "more" : "no-preference",
  );
  root.setAttribute(
    "data-app-motion",
    snapshot.motion === "reduced" ? "reduce" : "full",
  );
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
}
