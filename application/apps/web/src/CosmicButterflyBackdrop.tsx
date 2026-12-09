import { useEffect, useRef, useState } from "react";
import {
  mountStarfieldBackdrop,
  type StarfieldBackdropHandle,
} from "./starfield-backdrop-engine.js";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

export type CosmicBackdropVariant = "stars" | "cosmos";

export interface CosmicButterflyBackdropProps {
  /** Active only when dark frosted backdrop is enabled and safe. */
  enabled: boolean;
  /** "stars" renders lightweight 2D Canvas starfield; "cosmos" adds WebGL butterfly. */
  variant?: CosmicBackdropVariant;
  /** Honor reduced motion (OS or user setting): render static starfield without Three.js/animation. */
  reducedMotion: boolean;
  /** Pause/defer while startup splash stage owns screen focus. */
  suspended: boolean;
}

/**
 * Ambient cosmic backdrop layer positioned beneath `.workspace-canvas` and `.sidebar`.
 * Uses lightweight 2D Canvas by default ("stars"), keeping WebGL / Three.js strictly
 * opt-in ("cosmos") so normal sessions carry zero WebGL memory overhead.
 */
export function CosmicButterflyBackdrop({
  enabled,
  variant = "stars",
  reducedMotion,
  suspended,
}: CosmicButterflyBackdropProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const webglHandleRef = useRef<StartupButterflyHandle | null>(null);
  const starfieldHandleRef = useRef<StarfieldBackdropHandle | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);

  const useWebGL =
    enabled && variant === "cosmos" && !reducedMotion && !webglFailed;

  // Reset webgl failure state if user switches back to stars and later tries cosmos again
  useEffect(() => {
    if (variant === "stars") {
      setWebglFailed(false);
    }
  }, [variant]);

  // 2D starfield path: active for "stars", or as static/graceful fallback for "cosmos"
  useEffect(() => {
    if (!enabled || useWebGL) {
      return;
    }
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) {
      return;
    }

    let handle: StarfieldBackdropHandle | null = null;
    handle = mountStarfieldBackdrop({
      canvas,
      container,
      reducedMotion,
      onFirstFrame: () => setReady(true),
    });
    handle.setPaused(suspended);
    starfieldHandleRef.current = handle;

    return () => {
      starfieldHandleRef.current = null;
      handle?.dispose();
    };
  }, [enabled, useWebGL, reducedMotion]);

  useEffect(() => {
    starfieldHandleRef.current?.setPaused(suspended);
  }, [suspended]);

  // WebGL butterfly path: strictly opt-in ("cosmos") when motion & WebGL allowed and not suspended
  useEffect(() => {
    if (!useWebGL || suspended) {
      return;
    }
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) {
      return;
    }

    let disposed = false;
    let handle: StartupButterflyHandle | null = null;

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (disposed) {
          return;
        }
        return mountStartupButterflyEngine({
          canvas,
          container,
          mode: "ambient",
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
          webglHandleRef.current = mounted;
        });
      })
      .catch(() => {
        if (!disposed) {
          setWebglFailed(true);
        }
      });

    return () => {
      disposed = true;
      webglHandleRef.current = null;
      handle?.dispose();
    };
  }, [useWebGL, suspended]);

  if (!enabled) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      className="cosmic-backdrop"
      data-testid="cosmic-backdrop"
      data-variant={variant}
      data-ready={ready ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-suspended={suspended ? "true" : "false"}
      data-webgl-failed={webglFailed ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="cosmic-backdrop-nebula" />
      {(!useWebGL || !suspended) && (
        <canvas
          key={useWebGL ? "webgl" : "2d"}
          ref={canvasRef}
          className="cosmic-backdrop-canvas"
        />
      )}
    </div>
  );
}
