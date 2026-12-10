import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BrandMark } from "./BrandMark.js";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

export const STARTUP_SPLASH_DELAY_MS = 300;
export const STARTUP_SPLASH_MIN_VISIBLE_MS = 850;
export const STARTUP_SPLASH_EXIT_MS = 420;
const STARTUP_SPLASH_FALLBACK_REVEAL_MS = 1800;
const STARTUP_SPLASH_VISUAL_WAIT_CAP_MS = 1400;
export const DESKTOP_CLOUD_MODE_HINT_KEY = "morphz:desktop-cloud-mode-hint";
export const APPEARANCE_HINT_KEY = "morphz:appearance-hint";
const REDUCED_MOTION_EXIT_MS = 140;

export function readAppearanceHint(): "system" | "light" | "dark" | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage?.getItem(APPEARANCE_HINT_KEY);
    return raw === "light" || raw === "dark" || raw === "system" ? raw : null;
  } catch {
    return null;
  }
}

export function writeAppearanceHint(mode: "system" | "light" | "dark"): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage?.setItem(APPEARANCE_HINT_KEY, mode);
  } catch {}
}

export function resolveSplashTheme(
  appearance?: "system" | "light" | "dark" | null,
): "light" | "dark" {
  const mode = appearance ?? readAppearanceHint() ?? "system";
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)")?.matches === true
      ? "dark"
      : "light";
  }
  return "light";
}

export function readDesktopCloudModeHint(): "local" | "cloud" | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage?.getItem(DESKTOP_CLOUD_MODE_HINT_KEY);
    return raw === "local" || raw === "cloud" ? raw : null;
  } catch {
    return null;
  }
}

export function writeDesktopCloudModeHint(mode: "local" | "cloud"): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage?.setItem(DESKTOP_CLOUD_MODE_HINT_KEY, mode);
  } catch {}
}

export function isLoopbackHost(
  hostname: string | undefined =
    typeof window !== "undefined" ? window.location.hostname : "",
): boolean {
  const host = (hostname ?? "").trim().toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  );
}

export function shouldShowImmediateSplash(
  cloudMode?: "local" | "cloud" | null,
): boolean {
  if (typeof window === "undefined") return false;
  if (window.morphzDesktop) {
    return (cloudMode ?? readDesktopCloudModeHint()) === "cloud";
  }
  return true;
}

type SplashPresenceEntry = {
  id: number;
  statusText: string;
  isMacDesktop: boolean;
  enable3D: boolean;
  immediate: boolean;
};

let nextPresenceId = 1;
const splashPresenceMap = new Map<number, SplashPresenceEntry>();
const splashListeners = new Set<() => void>();
let cachedLatestPresence: SplashPresenceEntry | null = null;
let splashOverlayActiveState = false;
let foregroundButterflyClaimCount = 0;
const splashOverlayActiveListeners = new Set<() => void>();

function isForegroundButterflyBusy(): boolean {
  return splashOverlayActiveState || foregroundButterflyClaimCount > 0;
}

function publishSplashOverlayActive(next: boolean) {
  const before = isForegroundButterflyBusy();
  if (splashOverlayActiveState === next) return;
  splashOverlayActiveState = next;
  if (before === isForegroundButterflyBusy()) return;
  for (const listener of splashOverlayActiveListeners) {
    listener();
  }
}

/** Coordinates fullscreen foreground WebGL owners (welcome/tour) so ambient backdrop pauses cleanly. */
export function useForegroundButterflyClaim(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    const before = isForegroundButterflyBusy();
    foregroundButterflyClaimCount += 1;
    if (!before) {
      for (const listener of splashOverlayActiveListeners) {
        listener();
      }
    }
    return () => {
      foregroundButterflyClaimCount = Math.max(0, foregroundButterflyClaimCount - 1);
      if (!isForegroundButterflyBusy()) {
        for (const listener of splashOverlayActiveListeners) {
          listener();
        }
      }
    };
  }, [active]);
}

function subscribeSplashOverlayActive(listener: () => void) {
  splashOverlayActiveListeners.add(listener);
  return () => {
    splashOverlayActiveListeners.delete(listener);
  };
}

function getSplashOverlayActiveSnapshot() {
  return isForegroundButterflyBusy();
}

/** Reports whether a fullscreen startup/onboarding butterfly owns foreground WebGL focus. */
export function useStartupSplashActive(): boolean {
  return useSyncExternalStore(
    subscribeSplashOverlayActive,
    getSplashOverlayActiveSnapshot,
    () => false,
  );
}

function recomputeSplashPresence() {
  let latest: SplashPresenceEntry | null = null;
  for (const entry of splashPresenceMap.values()) {
    latest = entry;
  }
  if (
    latest?.id === cachedLatestPresence?.id &&
    latest?.statusText === cachedLatestPresence?.statusText &&
    latest?.isMacDesktop === cachedLatestPresence?.isMacDesktop &&
    latest?.enable3D === cachedLatestPresence?.enable3D &&
    latest?.immediate === cachedLatestPresence?.immediate
  ) {
    return;
  }
  cachedLatestPresence = latest;
  for (const listener of splashListeners) {
    listener();
  }
}

function subscribeSplashPresence(listener: () => void) {
  splashListeners.add(listener);
  return () => {
    splashListeners.delete(listener);
  };
}

function getSplashPresenceSnapshot() {
  return cachedLatestPresence;
}

export function StartupSplashPresence({
  statusText,
  isMacDesktop = false,
  enable3D = true,
  immediate = shouldShowImmediateSplash(),
}: {
  statusText: string;
  isMacDesktop?: boolean;
  enable3D?: boolean;
  immediate?: boolean;
}) {
  const idRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const id = idRef.current ?? nextPresenceId++;
    idRef.current = id;
    splashPresenceMap.set(id, {
      id,
      statusText,
      isMacDesktop,
      enable3D,
      immediate,
    });
    recomputeSplashPresence();
    return () => {
      splashPresenceMap.delete(id);
      recomputeSplashPresence();
    };
  }, [statusText, isMacDesktop, enable3D, immediate]);
  return null;
}

export function StartupSplashOverlay({
  ready,
  delayMs = STARTUP_SPLASH_DELAY_MS,
  minVisibleMs = STARTUP_SPLASH_MIN_VISIBLE_MS,
  exitMs = STARTUP_SPLASH_EXIT_MS,
  theme,
}: {
  ready: boolean;
  delayMs?: number;
  minVisibleMs?: number;
  exitMs?: number;
  theme?: "dark" | "light";
}) {
  const presence = useSyncExternalStore(
    subscribeSplashPresence,
    getSplashPresenceSnapshot,
    () => null,
  );
  const active = Boolean(presence);
  const [phase, setPhase] = useState<"idle" | "visible" | "exiting">("idle");
  const shownAtRef = useRef(0);
  const visualReadyAtRef = useRef(0);
  const [visualReadyTick, setVisualReadyTick] = useState(0);
  const lastMetaRef = useRef<{
    statusText: string;
    isMacDesktop: boolean;
    enable3D: boolean;
    immediate: boolean;
  }>({
    statusText: "正在加载工作空间…",
    isMacDesktop: false,
    enable3D: true,
    immediate: shouldShowImmediateSplash(),
  });

  if (presence) {
    lastMetaRef.current = {
      statusText: presence.statusText,
      isMacDesktop: presence.isMacDesktop,
      enable3D: presence.enable3D,
      immediate: presence.immediate,
    };
  }

  const effectiveDelayMs = presence?.immediate ? 0 : delayMs;

  useLayoutEffect(() => {
    if (active && phase === "idle" && effectiveDelayMs <= 0) {
      shownAtRef.current = performance.now();
      visualReadyAtRef.current = 0;
      setPhase("visible");
    }
  }, [active, phase, effectiveDelayMs]);

  useEffect(() => {
    if (active) {
      if (phase === "idle") {
        if (effectiveDelayMs <= 0) return;
        const timer = window.setTimeout(() => {
          shownAtRef.current = performance.now();
          visualReadyAtRef.current = 0;
          setPhase("visible");
        }, effectiveDelayMs);
        return () => window.clearTimeout(timer);
      }
      if (phase === "exiting") {
        shownAtRef.current = performance.now();
        setPhase("visible");
      }
      return;
    }

    if (phase === "idle") return;

    if (!ready) {
      visualReadyAtRef.current = 0;
      setPhase("idle");
      return;
    }

    if (phase === "visible") {
      if (prefersReducedMotion()) {
        setPhase("exiting");
        return;
      }
      const now = performance.now();
      const targetExitAt =
        visualReadyAtRef.current > 0
          ? visualReadyAtRef.current + minVisibleMs
          : shownAtRef.current + minVisibleMs + STARTUP_SPLASH_VISUAL_WAIT_CAP_MS;
      const holdMs = Math.max(0, targetExitAt - now);
      if (holdMs <= 0) {
        setPhase("exiting");
        return;
      }
      const holdTimer = window.setTimeout(() => {
        setPhase("exiting");
      }, holdMs);
      return () => window.clearTimeout(holdTimer);
    }

    const effectiveExitMs = prefersReducedMotion()
      ? Math.min(exitMs, REDUCED_MOTION_EXIT_MS)
      : exitMs;
    const exitTimer = window.setTimeout(() => {
      visualReadyAtRef.current = 0;
      setPhase("idle");
    }, effectiveExitMs);
    return () => window.clearTimeout(exitTimer);
  }, [active, ready, phase, effectiveDelayMs, minVisibleMs, exitMs, visualReadyTick]);

  useLayoutEffect(() => {
    publishSplashOverlayActive(phase !== "idle");
    return () => {
      publishSplashOverlayActive(false);
    };
  }, [phase]);

  if (phase === "idle") {
    return null;
  }

  const displayMeta = presence ?? lastMetaRef.current;
  const resolvedTheme = theme ?? resolveSplashTheme();

  return (
    <div
      className="startup-splash-overlay"
      data-phase={phase}
      data-theme={resolvedTheme}
      data-immediate={displayMeta.immediate ? "true" : "false"}
      data-desktop={displayMeta.isMacDesktop ? "mac" : undefined}
    >
      {displayMeta.isMacDesktop && (
        <div className="startup-window-drag-region" aria-hidden="true" />
      )}
      <StartupButterflyStage
        statusText={displayMeta.statusText}
        enable3D={displayMeta.enable3D}
        theme={resolvedTheme}
        onVisualReady={() => {
          if (visualReadyAtRef.current === 0) {
            visualReadyAtRef.current = performance.now();
            setVisualReadyTick((n) => n + 1);
          }
        }}
      />
    </div>
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.appMotion === "reduce") return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

export function StartupButterflyStage({
  statusText,
  enable3D = true,
  instantReveal = false,
  theme = "dark",
  onVisualReady,
  footer,
}: {
  statusText: string;
  enable3D?: boolean;
  instantReveal?: boolean;
  theme?: "dark" | "light";
  onVisualReady?: () => void;
  footer?: ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handleRef = useRef<StartupButterflyHandle | null>(null);
  const themeRef = useRef<"dark" | "light">(theme);
  themeRef.current = theme;
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [fallbackReveal, setFallbackReveal] = useState(false);
  const onVisualReadyRef = useRef(onVisualReady);
  onVisualReadyRef.current = onVisualReady;
  const visualNotifiedRef = useRef(false);
  const notifyVisualReadyOnce = () => {
    if (visualNotifiedRef.current) return;
    visualNotifiedRef.current = true;
    onVisualReadyRef.current?.();
  };

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(prefersReducedMotion());
    sync();
    mq.addEventListener("change", sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-app-motion"],
    });
    return () => {
      mq.removeEventListener("change", sync);
      observer.disconnect();
    };
  }, []);

  const use3D = enable3D && !reducedMotion && !webglFailed;
  const heroReady = !use3D || ready || fallbackReveal;

  useEffect(() => {
    if (!use3D || ready) {
      setFallbackReveal(false);
      return;
    }
    const timer = window.setTimeout(
      () => setFallbackReveal(true),
      STARTUP_SPLASH_FALLBACK_REVEAL_MS,
    );
    return () => window.clearTimeout(timer);
  }, [use3D, ready]);

  useEffect(() => {
    const scheduleVisualReady = (cb: () => void) => {
      if (typeof window === "undefined") {
        cb();
        return () => {};
      }
      if (typeof document !== "undefined" && document.hidden) {
        const timer = window.setTimeout(cb, 16);
        return () => window.clearTimeout(timer);
      }
      if (typeof window.requestAnimationFrame === "function") {
        const raf = window.requestAnimationFrame(cb);
        return () => window.cancelAnimationFrame(raf);
      }
      cb();
      return () => {};
    };

    if (!use3D) {
      setReady(false);
      return scheduleVisualReady(() => notifyVisualReadyOnce());
    }
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    let cancelled = false;
    let mountedHandle: StartupButterflyHandle | null = null;
    let cancelReadySchedule: (() => void) | null = null;

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (cancelled) return null;
        return mountStartupButterflyEngine({
          canvas,
          container: stage,
          theme: themeRef.current,
          onFirstFrame: () => {
            if (cancelled) return;
            if (stageRef.current) stageRef.current.dataset.ready = "true";
            setReady(true);
            cancelReadySchedule = scheduleVisualReady(() => {
              if (!cancelled) notifyVisualReadyOnce();
            });
          },
          onWebGLError: () => {
            if (cancelled) return;
            setWebglFailed(true);
            notifyVisualReadyOnce();
          },
        });
      })
      .then((handle) => {
        if (cancelled) {
          handle?.dispose();
          return;
        }
        handleRef.current = handle;
        handle?.setTheme?.(themeRef.current);
        mountedHandle = handle;
      })
      .catch(() => {
        if (!cancelled) {
          setWebglFailed(true);
          notifyVisualReadyOnce();
        }
      });

    return () => {
      cancelled = true;
      cancelReadySchedule?.();
      handleRef.current = null;
      mountedHandle?.dispose();
      mountedHandle = null;
    };
  }, [use3D]);

  useEffect(() => {
    handleRef.current?.setTheme?.(theme);
  }, [theme]);

  return (
    <div
      ref={stageRef}
      className="startup-butterfly-stage"
      data-theme={theme}
      data-ready={ready ? "true" : "false"}
      data-hero-ready={heroReady ? "true" : "false"}
      data-instant={instantReveal ? "true" : undefined}
      data-mode={use3D ? "3d" : "ambient"}
      data-fallback={use3D ? "false" : "true"}
    >
      {use3D ? (
        <canvas
          ref={canvasRef}
          className="startup-butterfly-canvas"
          aria-hidden="true"
        />
      ) : (
        <div className="startup-butterfly-fallback" aria-hidden="true" />
      )}
      <div className="startup-butterfly-scrim" aria-hidden="true" />
      <div className="startup-butterfly-hero" aria-hidden="true">
        <BrandMark />
        <span className="startup-butterfly-wordmark">Morphz</span>
      </div>
      {footer ? (
        <div className="startup-butterfly-footer">{footer}</div>
      ) : (
        <div
          className="startup-butterfly-status"
          role="status"
          aria-live="polite"
        >
          <span className="startup-butterfly-dot" aria-hidden="true" />
          <span>{statusText}</span>
        </div>
      )}
    </div>
  );
}
