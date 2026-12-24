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
import { isSoftwareWebGLRenderer } from "./software-webgl.js";
import { t, useLocale } from "./i18n/index.js";

export const STARTUP_SPLASH_DELAY_MS = 300;
export const STARTUP_SPLASH_MIN_VISIBLE_MS = 850;
export const STARTUP_SPLASH_EXIT_MS = 420;
export const BROWSER_STARTUP_3D_DELAY_MS = 750;
const STARTUP_SPLASH_FALLBACK_REVEAL_MS = 1800;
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
  _cloudMode?: "local" | "cloud" | null,
): boolean {
  return typeof window !== "undefined";
}

type SplashPresenceEntry = {
  id: number;
  statusText: string;
  isMacDesktop: boolean;
  enable3D: boolean;
  immediate: boolean;
  defer3D: boolean;
};

let nextPresenceId = 1;
const splashPresenceMap = new Map<number, SplashPresenceEntry>();
const splashListeners = new Set<() => void>();
let cachedLatestPresence: SplashPresenceEntry | null = null;
let splashOverlayActiveState = false;
let splashPhaseState: "idle" | "visible" | "preparing" | "exiting" = "idle";
let foregroundButterflyClaimCount = 0;
const splashOverlayActiveListeners = new Set<() => void>();
const splashDeferListeners = new Set<() => void>();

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

/** Reports whether heavy workspace DOM mounting should stay deferred while the splash flies. */
export function isWorkspaceDeferredBySplash(): boolean {
  return splashPhaseState === "visible" && !isSoftwareWebGLRenderer();
}

function subscribeWorkspaceDefer(listener: () => void) {
  splashDeferListeners.add(listener);
  return () => {
    splashDeferListeners.delete(listener);
  };
}

/** Subscribes to whether the workspace DOM should remain deferred behind the flying splash. */
export function useStartupSplashDeferWorkspace(): boolean {
  return useSyncExternalStore(
    subscribeWorkspaceDefer,
    isWorkspaceDeferredBySplash,
    () => false,
  );
}

function publishSplashPhase(next: "idle" | "visible" | "preparing" | "exiting") {
  const prevDeferred = isWorkspaceDeferredBySplash();
  splashPhaseState = next;
  if (prevDeferred !== isWorkspaceDeferredBySplash()) {
    for (const listener of splashDeferListeners) {
      listener();
    }
  }
  publishSplashOverlayActive(next !== "idle");
}

/** Reports whether the startup butterfly splash is actively flying in the foreground. */
export function isStartupSplashFlying(): boolean {
  return splashPhaseState === "visible";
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
    latest?.defer3D === cachedLatestPresence?.defer3D &&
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
  defer3D = false,
}: {
  statusText: string;
  isMacDesktop?: boolean;
  enable3D?: boolean;
  immediate?: boolean;
  defer3D?: boolean;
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
      defer3D,
    });
    recomputeSplashPresence();
    return () => {
      splashPresenceMap.delete(id);
      recomputeSplashPresence();
    };
  }, [statusText, isMacDesktop, enable3D, immediate, defer3D]);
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
  useLocale();
  const presence = useSyncExternalStore(
    subscribeSplashPresence,
    getSplashPresenceSnapshot,
    () => null,
  );
  const active = Boolean(presence);
  const [phase, setPhase] = useState<"idle" | "visible" | "preparing" | "exiting">("idle");
  const [sessionId, setSessionId] = useState(0);
  const [admitted3D, setAdmitted3D] = useState<number | null>(null);
  const shownAtRef = useRef(0);
  const readyAtRef = useRef(0);
  const visualReadyAtRef = useRef(0);
  const [visualReadyTick, setVisualReadyTick] = useState(0);
  const lastMetaRef = useRef<SplashPresenceEntry>({
    id: 0,
    statusText: "",
    isMacDesktop: false,
    enable3D: true,
    immediate: shouldShowImmediateSplash(),
    defer3D: false,
  });

  if (presence) {
    lastMetaRef.current = presence;
  }

  // Brand/status paint immediately. Warm HTTP and assets in parallel, but
  // don't run full WebGL scene setup on the renderer's startup critical path.
  // A slow wake can still use 3D. A fast bootstrap never starts WebGL for
  // an overlay that is already on its way out.
  const deferredOwner =
    presence?.defer3D && presence.enable3D ? sessionId : null;
  useEffect(() => {
    if (ready || phase !== "visible" || deferredOwner === null ||
        admitted3D === deferredOwner || prefersReducedMotion()) return;
    const timer = window.setTimeout(
      () => setAdmitted3D(deferredOwner),
      BROWSER_STARTUP_3D_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [ready, phase, deferredOwner, admitted3D]);

  const effectiveDelayMs = presence?.immediate ? 0 : delayMs;

  useLayoutEffect(() => {
    if (active || !ready || phase === "idle") readyAtRef.current = 0;
    else if (!readyAtRef.current) readyAtRef.current = performance.now();
  }, [active, ready, phase]);

  useLayoutEffect(() => {
    // A blocking error owns the next frame. Never leave the old WebGL
    // surface (and its input shield) mounted until passive effects run.
    if (!active && !ready && phase !== "idle") {
      visualReadyAtRef.current = 0;
      setAdmitted3D(null);
      setPhase("idle");
    } else if (active && phase === "idle" && effectiveDelayMs <= 0) {
      shownAtRef.current = performance.now();
      visualReadyAtRef.current = 0;
      setAdmitted3D(null);
      setSessionId((n) => n + 1);
      setPhase("visible");
    }
  }, [active, ready, phase, effectiveDelayMs]);

  useEffect(() => {
    if (active) {
      if (phase === "idle") {
        if (effectiveDelayMs <= 0) return;
        const timer = window.setTimeout(() => {
          shownAtRef.current = performance.now();
          visualReadyAtRef.current = 0;
          setAdmitted3D(null);
          setSessionId((n) => n + 1);
          setPhase("visible");
        }, effectiveDelayMs);
        return () => window.clearTimeout(timer);
      }
      if (phase === "exiting" || phase === "preparing") {
        shownAtRef.current = performance.now();
        visualReadyAtRef.current = 0;
        setPhase("visible");
      }
      return;
    }

    if (phase === "idle" || !ready) return;

    const beginExit = () => {
      setPhase(
        splashDeferListeners.size > 0 && !isSoftwareWebGLRenderer()
          ? "preparing"
          : "exiting",
      );
    };

    if (phase === "visible") {
      if (prefersReducedMotion()) {
        beginExit();
        return;
      }
      const now = performance.now();
      const meta = lastMetaRef.current;
      const showingFlight =
        meta.enable3D && (!meta.defer3D || admitted3D === sessionId);
      // Give an already-present flight a bounded chance to paint. A
      // lightweight Web hero must never make ready data wait for 3D.
      const ordinaryExitAt = shownAtRef.current + minVisibleMs;
      const visualWait = meta.defer3D ? 600 : STARTUP_SPLASH_FALLBACK_REVEAL_MS;
      const flightReadyAt = visualReadyAtRef.current;
      // A flight already painted before the data gate opened does not
      // restart the minimum duration just because data is now ready.
      let flightExitAt = ordinaryExitAt;
      if (
        showingFlight &&
        (meta.defer3D || !flightReadyAt || flightReadyAt > readyAtRef.current)
      )
        flightExitAt =
          Math.min(flightReadyAt || shownAtRef.current + visualWait,
            shownAtRef.current + visualWait) + minVisibleMs;
      const holdMs =
        meta.defer3D && !showingFlight ? 0 : Math.max(0, flightExitAt - now);
      if (holdMs <= 0) {
        beginExit();
        return;
      }
      const holdTimer = window.setTimeout(() => {
        beginExit();
      }, holdMs);
      return () => window.clearTimeout(holdTimer);
    }

    if (phase === "preparing") {
      if (typeof document !== "undefined" && document.hidden) {
        const timer = window.setTimeout(() => setPhase("exiting"), 0);
        return () => window.clearTimeout(timer);
      }
      let raf1 = 0;
      let raf2 = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(fallbackTimer);
        if (raf1) window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
        setPhase("exiting");
      };
      const fallbackTimer = window.setTimeout(finish, 450);
      raf1 = window.requestAnimationFrame(() => {
        raf1 = 0;
        raf2 = window.requestAnimationFrame(() => {
          raf2 = 0;
          finish();
        });
      });
      return () => {
        done = true;
        window.clearTimeout(fallbackTimer);
        if (raf1) window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    const effectiveExitMs = prefersReducedMotion()
      ? Math.min(exitMs, REDUCED_MOTION_EXIT_MS)
      : exitMs;
    const exitTimer = window.setTimeout(() => {
      visualReadyAtRef.current = 0;
      setAdmitted3D(null);
      setPhase("idle");
    }, effectiveExitMs);
    return () => window.clearTimeout(exitTimer);
  }, [active, ready, phase, effectiveDelayMs, minVisibleMs, exitMs, admitted3D, sessionId, visualReadyTick]);

  useLayoutEffect(() => {
    publishSplashPhase(phase);
    return () => {
      publishSplashPhase("idle");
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
      data-phase={phase === "preparing" ? "visible" : phase}
      data-preparing={phase === "preparing" ? "true" : undefined}
      data-theme={resolvedTheme}
      data-immediate={displayMeta.immediate ? "true" : "false"}
      data-desktop={displayMeta.isMacDesktop ? "mac" : undefined}
    >
      {displayMeta.isMacDesktop && (
        <div className="startup-window-drag-region" aria-hidden="true" />
      )}
      <StartupButterflyStage
        statusText={
          displayMeta.id === 0
            ? t("common_a.startup.loadingWorkspace")
            : displayMeta.statusText
        }
        key={sessionId}
        frozen={phase === "exiting"}
        enable3D={
          displayMeta.enable3D &&
          (!displayMeta.defer3D || admitted3D === sessionId)
        }
        theme={resolvedTheme}
        onFlightPaint={() => {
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
  frozen = false,
  theme = "dark",
  onFlightPaint,
  onVisualReady,
  footer,
}: {
  statusText: string;
  enable3D?: boolean;
  instantReveal?: boolean;
  /** Hold the last rendered frame while the startup curtain fades out. */
  frozen?: boolean;
  theme?: "dark" | "light";
  /** Fired by the renderer on its first drawn frame, never by the fallback. */
  onFlightPaint?: () => void;
  onVisualReady?: () => void;
  footer?: ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mountedHandle = useRef<StartupButterflyHandle | null>(null);
  const frozenRef = useRef(frozen);
  const themeRef = useRef<"dark" | "light">(theme);
  themeRef.current = theme;
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [fallbackReveal, setFallbackReveal] = useState(false);
  const onFlightPaintRef = useRef(onFlightPaint);
  onFlightPaintRef.current = onFlightPaint;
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
    const timer = window.setTimeout(() => {
      setFallbackReveal(true);
    }, STARTUP_SPLASH_FALLBACK_REVEAL_MS);
    return () => window.clearTimeout(timer);
  }, [use3D, ready]);

  useLayoutEffect(() => {
    frozenRef.current = frozen;
    mountedHandle.current?.setPaused(frozen);
  }, [frozen]);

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
      return scheduleVisualReady(notifyVisualReadyOnce);
    }
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    let cancelled = false;
    let cancelReadySchedule: (() => void) | null = null;

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (cancelled || frozenRef.current) return null;
        return mountStartupButterflyEngine({
          canvas,
          container: stage,
          shouldStart: () => !cancelled && !frozenRef.current,
          theme: themeRef.current,
          onFirstFrame: () => {
            if (cancelled) return;
            if (stageRef.current) {
              stageRef.current.dataset.ready = "true";
              stageRef.current.dataset.heroReady = "true";
            }
            setReady(true);
            onFlightPaintRef.current?.();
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
        mountedHandle.current = handle;
        handle?.setPaused(frozenRef.current);
        handle?.setTheme?.(themeRef.current);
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
      mountedHandle.current?.dispose();
      mountedHandle.current = null;
    };
  }, [use3D]);

  useEffect(() => {
    mountedHandle.current?.setTheme?.(theme);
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
