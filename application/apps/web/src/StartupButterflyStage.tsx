import { useEffect, useRef, useState } from "react";
import { BrandMark } from "./BrandMark.js";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.appMotion === "reduce") return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

export function StartupButterflyStage({
  statusText,
}: {
  statusText: string;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready, setReady] = useState(false);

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

  const use3D = !reducedMotion && !webglFailed;

  useEffect(() => {
    if (!use3D) {
      setReady(false);
      return;
    }
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;

    let cancelled = false;
    let mountedHandle: StartupButterflyHandle | null = null;

    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (cancelled) return null;
        return mountStartupButterflyEngine({
          canvas,
          container: stage,
          onFirstFrame: () => {
            if (!cancelled) setReady(true);
          },
          onWebGLError: () => {
            if (!cancelled) setWebglFailed(true);
          },
        });
      })
      .then((handle) => {
        if (cancelled) {
          handle?.dispose();
          return;
        }
        mountedHandle = handle;
      })
      .catch(() => {
        if (!cancelled) setWebglFailed(true);
      });

    return () => {
      cancelled = true;
      mountedHandle?.dispose();
      mountedHandle = null;
    };
  }, [use3D]);

  return (
    <div
      ref={stageRef}
      className="startup-butterfly-stage"
      data-ready={ready ? "true" : "false"}
      data-fallback={use3D ? "false" : "true"}
    >
      {use3D ? (
        <canvas
          ref={canvasRef}
          className="startup-butterfly-canvas"
          aria-hidden="true"
        />
      ) : (
        <div className="startup-butterfly-fallback" aria-hidden="true">
          <BrandMark lively={false} />
        </div>
      )}
      <div className="startup-butterfly-scrim" aria-hidden="true" />
      <div
        className="startup-butterfly-status"
        role="status"
        aria-live="polite"
      >
        <span className="startup-butterfly-dot" aria-hidden="true" />
        <span>{statusText}</span>
      </div>
    </div>
  );
}
