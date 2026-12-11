import { type Ref, useEffect, useId, useRef, useState } from "react";

const MORPHO_FORE_PATH =
  "M46.2 33.4 C42.4 24.5 34.4 13.6 21.8 6.8 C13.2 2.2 5.4 2.6 2.8 5.8 C1.4 7.5 2.4 11.4 5.2 15.6 C7.4 18.8 8.2 22.8 9.2 27.6 C10.0 31.4 10.6 34.4 12.6 36.4 C14.6 38.2 18.2 38.5 24.2 38.1 C33.8 37.5 42.4 36.9 46.2 36.2 Z";
const MORPHO_HIND_PATH =
  "M46.2 36.0 C38.8 37.0 27.4 37.6 19.6 38.8 C14.4 39.6 11.4 43.2 11.2 48.0 C11.0 52.8 12.8 57.6 14.6 62.0 C16.0 65.4 17.8 68.4 21.2 70.6 C24.6 72.8 28.6 73.2 32.0 71.2 C36.6 68.6 40.6 63.6 43.6 58.0 C45.2 55.0 46.0 53.2 46.2 51.8 Z";
const MORPHO_FORE_VEINS_PATH =
  "M44.6 33.8 C35.8 26.8 24.4 17.6 10.4 9.6 M44.4 35.0 C33.4 31.8 22.4 29.2 12.2 27.6";
const MORPHO_HIND_VEIN_PATH =
  "M44.2 39.6 C34.8 45.2 26.8 53.4 20.6 63.8";
const MORPHO_SPECULAR_PATH =
  "M41.8 30.8 C35.2 22.4 25.0 13.4 12.4 8.2";

export function MorphoForeWingSvg({
  gradPrefix,
  glintRef,
}: Readonly<{
  gradPrefix: string;
  glintRef?: Ref<SVGGElement>;
}>) {
  const foreId = `${gradPrefix}-fore`;
  const glintId = `${gradPrefix}-glint`;
  return (
    <svg
      className="thinking-butterfly-wing-svg"
      viewBox="0 0 48 76"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <radialGradient
          id={foreId}
          gradientUnits="userSpaceOnUse"
          cx="28"
          cy="24"
          r="28"
          fx="35"
          fy="31"
        >
          <stop offset="0%" stopColor="var(--studio-morpho-wing-tip)" />
          <stop offset="48%" stopColor="var(--studio-morpho-wing-mid)" />
          <stop offset="84%" stopColor="var(--studio-morpho-wing-root)" />
          <stop offset="100%" stopColor="var(--studio-morpho-wing-edge)" />
        </radialGradient>
        <linearGradient
          id={glintId}
          gradientUnits="userSpaceOnUse"
          x1="42"
          y1="40"
          x2="6"
          y2="10"
        >
          <stop offset="0%" stopColor="var(--studio-morpho-glint)" stopOpacity="0" />
          <stop offset="50%" stopColor="var(--studio-morpho-glint)" stopOpacity="1" />
          <stop offset="100%" stopColor="var(--studio-morpho-glint)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path
        className="thinking-butterfly-fore"
        d={MORPHO_FORE_PATH}
        fill={`url(#${foreId})`}
      />
      <path
        className="thinking-butterfly-spec"
        d={MORPHO_SPECULAR_PATH}
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      <path
        className="thinking-butterfly-veins"
        d={MORPHO_FORE_VEINS_PATH}
        strokeWidth="1.0"
      />
      <g ref={glintRef} className="thinking-butterfly-glint" fill={`url(#${glintId})`}>
        <path d={MORPHO_FORE_PATH} />
      </g>
    </svg>
  );
}

export function MorphoHindWingSvg({
  gradPrefix,
  glintRef,
}: Readonly<{
  gradPrefix: string;
  glintRef?: Ref<SVGGElement>;
}>) {
  const hindId = `${gradPrefix}-hind`;
  const glintId = `${gradPrefix}-glint`;
  return (
    <svg
      className="thinking-butterfly-wing-svg"
      viewBox="0 0 48 76"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <radialGradient
          id={hindId}
          gradientUnits="userSpaceOnUse"
          cx="32"
          cy="48"
          r="26"
          fx="38"
          fy="42"
        >
          <stop offset="0%" stopColor="var(--studio-morpho-hind-tip)" />
          <stop offset="56%" stopColor="var(--studio-morpho-hind-mid)" />
          <stop offset="100%" stopColor="var(--studio-morpho-wing-root)" />
        </radialGradient>
        <linearGradient
          id={glintId}
          gradientUnits="userSpaceOnUse"
          x1="44"
          y1="40"
          x2="16"
          y2="68"
        >
          <stop offset="0%" stopColor="var(--studio-morpho-glint)" stopOpacity="0" />
          <stop offset="48%" stopColor="var(--studio-morpho-glint)" stopOpacity="0.92" />
          <stop offset="100%" stopColor="var(--studio-morpho-glint)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path
        className="thinking-butterfly-hind"
        d={MORPHO_HIND_PATH}
        fill={`url(#${hindId})`}
      />
      <path
        className="thinking-butterfly-veins"
        d={MORPHO_HIND_VEIN_PATH}
        strokeWidth="0.95"
      />
      <g ref={glintRef} className="thinking-butterfly-glint" fill={`url(#${glintId})`}>
        <path d={MORPHO_HIND_PATH} />
      </g>
    </svg>
  );
}

export function MorphoBodySvg() {
  return (
    <svg
      className="thinking-butterfly-body"
      viewBox="0 0 96 76"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        className="thinking-butterfly-antenna"
        d="M47.2 26.8 C45.8 21.8 43.8 18.0 41.2 15.8 M48.8 26.8 C50.2 21.8 52.2 18.0 54.8 15.8"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <ellipse
        className="thinking-butterfly-thorax"
        cx="48"
        cy="31.5"
        rx="1.6"
        ry="4.4"
      />
      <path
        className="thinking-butterfly-abdomen"
        d="M46.7 36.2 C46.4 43.4 46.9 51.0 48 55.6 C49.1 51.0 49.6 43.4 49.3 36.2 Z"
      />
    </svg>
  );
}

/**
 * Shared 3D liquid-glass Morpho butterfly indicator for thinking & waiting states.
 * Renders four independent articulated wing joints (fore/hind) with multi-stop
 * radial gem gradients and interior specular refraction.
 */
export function ThinkingButterfly({
  animated = true,
  size = "md",
  className,
  ariaLabel,
}: Readonly<{
  animated?: boolean;
  size?: "md" | "sm";
  className?: string;
  ariaLabel?: string;
}>) {
  const id = useId().replace(/:/g, "");
  const classes = className
    ? `thinking-butterfly ${className}`
    : "thinking-butterfly";
  return (
    <span
      className={classes}
      data-size={size}
      data-animated={animated ? "true" : "false"}
      {...(ariaLabel
        ? { role: "img", "aria-label": ariaLabel }
        : { "aria-hidden": true })}
    >
      <span className="thinking-butterfly-flight">
        <span className="thinking-butterfly-rig">
          <span className="thinking-butterfly-wing thinking-butterfly-hind-left">
            <MorphoHindWingSvg gradPrefix={`${id}-hl`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-hind-right">
            <MorphoHindWingSvg gradPrefix={`${id}-hr`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-wing-left">
            <MorphoForeWingSvg gradPrefix={`${id}-fl`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-wing-right">
            <MorphoForeWingSvg gradPrefix={`${id}-fr`} />
          </span>
          <MorphoBodySvg />
        </span>
      </span>
    </span>
  );
}

export function prefersReducedMotionNow(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return true;
  }
  if (document.documentElement.dataset.appMotion === "reduce") {
    return true;
  }
  return (
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
  );
}

/**
 * One-shot 420ms CSS takeoff flutter played at the transition from ResponseWaiting
 * to the first streamed token, then unmounted cleanly without touching prose flow.
 */
export function PerchedButterflyTakeoff({
  onDone,
}: Readonly<{
  onDone?: () => void;
}>) {
  const id = useId().replace(/:/g, "");
  const [reduced] = useState(() => prefersReducedMotionNow());
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (reduced) {
      onDoneRef.current?.();
      return;
    }
    const timer = window.setTimeout(() => {
      onDoneRef.current?.();
    }, 440);
    return () => window.clearTimeout(timer);
  }, [reduced]);

  if (reduced) return null;

  return (
    <span
      className="thinking-butterfly thinking-butterfly-perched thinking-butterfly-takeoff"
      data-size="md"
      data-animated="true"
      aria-hidden="true"
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) {
          onDoneRef.current?.();
        }
      }}
    >
      <span className="thinking-butterfly-flight">
        <span className="thinking-butterfly-rig">
          <span className="thinking-butterfly-wing thinking-butterfly-hind-left">
            <MorphoHindWingSvg gradPrefix={`${id}-thl`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-hind-right">
            <MorphoHindWingSvg gradPrefix={`${id}-thr`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-wing-left">
            <MorphoForeWingSvg gradPrefix={`${id}-tfl`} />
          </span>
          <span className="thinking-butterfly-wing thinking-butterfly-wing-right">
            <MorphoForeWingSvg gradPrefix={`${id}-tfr`} />
          </span>
          <MorphoBodySvg />
        </span>
      </span>
    </span>
  );
}
