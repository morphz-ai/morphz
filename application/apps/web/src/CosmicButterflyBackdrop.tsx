import { useEffect, useRef, useState } from "react";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

/** Renders an optional low-power cosmos & Morpho butterfly backdrop beneath frosted dark UI. */
export function CosmicButterflyBackdrop({
  enabled,
  reducedMotion,
  suspended = false,
}: {
  enabled: boolean;
  reducedMotion: boolean;
  suspended?: boolean;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handleRef = useRef<StartupButterflyHandle | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    handleRef.current?.setPaused(suspended);
  }, [suspended]);

  useEffect(() => {
    if (!enabled || reducedMotion || webglFailed) {
      handleRef.current?.dispose();
      handleRef.current = null;
      setReady(false);
      return;
    }

    if (handleRef.current || suspended) {
      return;
    }

    const canvas = canvasRef.current;
    const container = stageRef.current;
    if (!canvas || !container) return;

    let cancelled = false;
    setReady(false);

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) =>
        mountStartupButterflyEngine({
          canvas,
          container,
          mode: "ambient",
          onFirstFrame: () => {
            if (!cancelled) setReady(true);
          },
          onWebGLError: () => {
            if (!cancelled) {
              setWebglFailed(true);
              setReady(false);
            }
          },
        }),
      )
      .then((instance) => {
        if (!instance) return;
        if (cancelled) {
          instance.dispose();
          return;
        }
        handleRef.current = instance;
        if (suspended) instance.setPaused(true);
      })
      .catch(() => {
        if (!cancelled) {
          setWebglFailed(true);
          setReady(false);
        }
      });

    return () => {
      cancelled = true;
      handleRef.current?.dispose();
      handleRef.current = null;
    };
  }, [enabled, reducedMotion, webglFailed, suspended]);

  if (!enabled) {
    return null;
  }

  return (
    <div
      ref={stageRef}
      className="cosmic-backdrop"
      data-ready={ready ? "true" : "false"}
      data-motion={reducedMotion ? "reduced" : "active"}
      data-suspended={suspended ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="cosmic-backdrop-nebula" />
      {!reducedMotion && !webglFailed && !suspended && (
        <canvas ref={canvasRef} className="cosmic-backdrop-canvas" />
      )}
    </div>
  );
}
