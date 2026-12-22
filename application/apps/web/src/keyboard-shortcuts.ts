export type ShortcutPlatformEnv = {
  macOS?: boolean;
  platform?: string;
  userAgent?: string;
  userAgentDataPlatform?: string;
};

const APPLE_PLATFORM_RE = /Mac|iPhone|iPad|iPod|Darwin/i;

export function isApplePlatform(env?: ShortcutPlatformEnv): boolean {
  if (env) {
    if (typeof env.macOS === "boolean") return env.macOS;
    const hint =
      env.userAgentDataPlatform || env.platform || env.userAgent || "";
    return APPLE_PLATFORM_RE.test(hint);
  }
  if (
    typeof window !== "undefined" &&
    typeof window.morphzDesktop?.macOS === "boolean"
  ) {
    return window.morphzDesktop.macOS;
  }
  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & {
      userAgentData?: { platform?: string };
    };
    const hint =
      nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
    return /Mac|iPhone|iPad|iPod/i.test(hint);
  }
  return false;
}

export function hasPrimaryShortcutModifier(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  apple = isApplePlatform(),
): boolean {
  return apple
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
