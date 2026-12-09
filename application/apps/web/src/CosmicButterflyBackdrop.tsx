import { useEffect, useRef, useState } from "react";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

export type CosmicBackdropVariant = "stars" | "cosmos";

export interface CosmicButterflyBackdropProps {
  /** Active only when ambient frosted backdrop is enabled and safe. */
  enabled: boolean;
  /** "stars" mounts the ambient lighting backdrop without butterfly; "cosmos" adds the 3D butterfly. */
  variant?: CosmicBackdropVariant;
  /** Color theme for ambient backdrop; both "stars" and "cosmos" adapt cleanly to light/dark. */
  theme?: "dark" | "light";
  /** User scale multiplier for ambient butterfly (0.35–1.6). */
  butterflyScale?: number;
  /** Honor reduced motion (OS or user setting): keep static void backdrop without GPU loop. */
  reducedMotion: boolean;
  /** Pause/unmount WebGL canvas while startup splash stage owns screen focus. */
  suspended: boolean;
}

/**
 * Ambient cosmic backdrop layer positioned beneath `.workspace-canvas` and `.sidebar`.
 * Reuses the exact Three.js GPU scene from `startup-butterfly-engine.ts` for both
 * `"stars"` (ambient light & shadow / starfield) and `"cosmos"` (with 3D butterfly), in dark and light mode.
 */
export function CosmicButterflyBackdrop({
  enabled,
  variant = "stars",
  theme = "dark",
  butterflyScale = 1,
  reducedMotion,
  suspended,
}: CosmicButterflyBackdropProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<StartupButterflyHandle | null>(null);
  const butterflyScaleRef = useRef(butterflyScale);
  butterflyScaleRef.current = butterflyScale;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);

  const shouldRenderCanvas =
    enabled && !reducedMotion && !suspended && !webglFailed;

  // Reset webgl failure state when switching variants so users can retry cosmos/stars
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
          mode: variant === "cosmos" ? "ambient" : "stars",
          butterflyScale: butterflyScaleRef.current,
          theme: themeRef.current,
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
        variant === "cosmos" ? String(butterflyScale) : undefined
      }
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
