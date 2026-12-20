import { useEffect, useRef, useState } from "react";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

export type CosmicBackdropVariant = "scenery" | "butterfly";

export interface CosmicButterflyBackdropProps {
  /** Active only when ambient frosted backdrop is enabled and safe. */
  enabled: boolean;
  /** "scenery" mounts the ambient lighting backdrop without butterfly; "butterfly" adds the 3D butterfly. */
  variant?: CosmicBackdropVariant;
  /** Color theme for ambient backdrop; both "scenery" and "butterfly" adapt cleanly to light/dark. */
  theme?: "dark" | "light";
  /** User scale multiplier for ambient butterfly (0.35–1.6). */
  butterflyScale?: number;
  /** User intensity multiplier for ambient backdrop (0.25–1.6). */
  backdropIntensity?: number;
  /** Honor reduced motion (OS or user setting): keep static void backdrop without GPU loop. */
  reducedMotion: boolean;
  /** Pause/unmount WebGL canvas while startup splash stage owns screen focus. */
  suspended: boolean;
}

/**
 * Ambient cosmic backdrop layer positioned beneath `.workspace-canvas` and `.sidebar`.
 * Reuses the exact Three.js GPU scene from `startup-butterfly-engine.ts` for both
 * `"scenery"` (ambient light & shadow / starfield) and `"butterfly"` (with 3D butterfly), in dark and light mode.
 */
export function CosmicButterflyBackdrop({
  enabled,
  variant = "scenery",
  theme = "dark",
  butterflyScale = 1,
  backdropIntensity = 1,
  reducedMotion,
  suspended,
}: CosmicButterflyBackdropProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<StartupButterflyHandle | null>(null);
  const butterflyScaleRef = useRef(butterflyScale);
  butterflyScaleRef.current = butterflyScale;
  const backdropIntensityRef = useRef(backdropIntensity);
  backdropIntensityRef.current = backdropIntensity;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const modalPausedRef = useRef(false);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);

  const shouldRenderCanvas =
    enabled && !reducedMotion && !suspended && !webglFailed;

  useEffect(() => {
    if (!shouldRenderCanvas || typeof document === "undefined") {
      modalPausedRef.current = false;
      return;
    }
    const syncModalPause = () => {
      const next = Boolean(document.querySelector("dialog:modal[open]"));
      if (next !== modalPausedRef.current) {
        modalPausedRef.current = next;
        handleRef.current?.setPaused(next);
      }
    };
    modalPausedRef.current = Boolean(document.querySelector("dialog:modal[open]"));
    handleRef.current?.setPaused(modalPausedRef.current);
    const observer = new MutationObserver(syncModalPause);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => {
      observer.disconnect();
    };
  }, [shouldRenderCanvas]);

  // Reset webgl failure state when switching variants so users can retry butterfly/scenery
  useEffect(() => {
    setWebglFailed(false);
  }, [variant]);

  useEffect(() => {
    if (!shouldRenderCanvas) {
      setReady(false);
      return;
    }
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) {
      return;
    }

    let disposed = false;
    let handle: StartupButterflyHandle | null = null;
    setReady(false);

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (disposed) {
          return;
        }
        return mountStartupButterflyEngine({
          canvas,
          container,
          mode: variant === "butterfly" ? "ambient" : "scenery",
          shouldStart: () => !disposed,
          butterflyScale: butterflyScaleRef.current,
          backdropIntensity: backdropIntensityRef.current,
          theme: themeRef.current,
          paused: modalPausedRef.current,
          onFirstFrame: () => {
            if (!disposed) {
              setReady(true);
            }
          },
          onWebGLError: () => {
            if (!disposed) {
              setWebglFailed(true);
            }
          },
        }).then((mounted) => {
          if (disposed) {
            mounted?.dispose();
            return;
          }
          if (!mounted) {
            setWebglFailed(true);
            return;
          }
          handle = mounted;
          handleRef.current = mounted;
          mounted.setTheme?.(themeRef.current);
          mounted.setButterflyScale?.(butterflyScaleRef.current);
          mounted.setBackdropIntensity?.(backdropIntensityRef.current);
          mounted.setPaused(modalPausedRef.current);
        });
      })
      .catch(() => {
        if (!disposed) {
          setWebglFailed(true);
        }
      });

    return () => {
      disposed = true;
      handleRef.current = null;
      handle?.dispose();
    };
  }, [shouldRenderCanvas, variant]);

  useEffect(() => {
    handleRef.current?.setButterflyScale?.(butterflyScale);
  }, [butterflyScale]);

  useEffect(() => {
    handleRef.current?.setBackdropIntensity?.(backdropIntensity);
  }, [backdropIntensity]);

  useEffect(() => {
    handleRef.current?.setTheme?.(theme);
  }, [theme]);

  if (!enabled) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      className="cosmic-backdrop"
      data-testid="cosmic-backdrop"
      data-variant={variant}
      data-theme={theme}
      data-butterfly-scale={
        variant === "butterfly" ? String(butterflyScale) : undefined
      }
      data-backdrop-intensity={String(backdropIntensity)}
      data-ready={ready ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-suspended={suspended ? "true" : "false"}
      data-webgl-failed={webglFailed ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="cosmic-backdrop-nebula" />
      {shouldRenderCanvas && (
        <canvas
          key={variant}
          ref={canvasRef}
          className="cosmic-backdrop-canvas"
        />
      )}
    </div>
  );
}
