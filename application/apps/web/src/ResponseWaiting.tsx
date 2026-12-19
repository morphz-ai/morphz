import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { responseElapsed } from "./conversation-presentation.js";
import {
  ThinkingButterfly,
  prefersReducedMotionNow,
} from "./ThinkingButterfly.js";
import { t, useLocale } from "./i18n/index.js";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

const smoothstep = (t: number): number => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};

function readTranslateOffset(el: HTMLElement): { x: number; y: number } {
  if (typeof DOMMatrixReadOnly === "undefined") return { x: 0, y: 0 };
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none") return { x: 0, y: 0 };
  try {
    const matrix = new DOMMatrixReadOnly(transform);
    return { x: matrix.m41, y: matrix.m42 };
  } catch {
    return { x: 0, y: 0 };
  }
}

function wingFilterFromAngle(angleDeg: number): string {
  const rad = (Math.min(82, Math.abs(angleDeg)) * Math.PI) / 180;
  const facing = Math.cos(rad);
  const bright = lerp(0.56, 1.16, facing * facing);
  const sat = lerp(1.26, 1.06, facing);
  return `brightness(${bright.toFixed(2)}) saturate(${sat.toFixed(2)})`;
}

function buildStartleFlight(
  dx: number,
  startY: number,
  dir: 1 | -1,
  dur: number,
): {
  bodyFrames: Keyframe[];
  rigFrames: Keyframe[];
  leftForeFrames: Keyframe[];
  rightForeFrames: Keyframe[];
  leftHindFrames: Keyframe[];
  rightHindFrames: Keyframe[];
} {
  const STEPS = 56;
  const dist = Math.abs(dx);
  const peakH = clamp(32 + dist * 0.08, 32, 44);
  const overshoot = dir * clamp(12 + dist * 0.1, 12, 22);

  // Pre-integrate piecewise wingbeat frequency into a smooth continuous phase phi(u).
  const PHASE_SAMPLES = 200;
  const phiTable = new Float64Array(PHASE_SAMPLES + 1);
  const freqAt = (u: number): number => {
    if (u < 0.14) return 10.5;
    if (u < 0.5) return lerp(6.6, 4.6, (u - 0.14) / 0.36);
    if (u < 0.58) return lerp(4.6, 1.6, smoothstep((u - 0.5) / 0.08));
    if (u < 0.88) return 1.6;
    return lerp(1.6, 0, smoothstep((u - 0.88) / 0.12));
  };
  for (let i = 1; i <= PHASE_SAMPLES; i++) {
    const uMid = (i - 0.5) / PHASE_SAMPLES;
    const dPhi = (2 * Math.PI * freqAt(uMid) * (dur / 1000)) / PHASE_SAMPLES;
    phiTable[i] = phiTable[i - 1]! + dPhi;
  }
  const phiAt = (u: number): number => {
    const c = clamp(u, 0, 1) * PHASE_SAMPLES;
    const idx = Math.min(PHASE_SAMPLES - 1, Math.floor(c));
    return lerp(phiTable[idx]!, phiTable[idx + 1]!, c - idx);
  };

  const sampleWingAngle = (u: number): number => {
    const c = clamp(u, 0, 1);
    const phi = phiAt(c);
    let base = 15;
    let amp = 0;

    if (c < 0.14) {
      const enter = smoothstep(c / 0.035);
      base = lerp(15, 26, enter);
      amp = lerp(0, 58, enter);
    } else if (c < 0.5) {
      const s = (c - 0.14) / 0.36;
      base = lerp(26, 24, s);
      amp = lerp(56, 38, s);
    } else if (c < 0.88) {
      const p = (c - 0.5) / 0.38;
      base = lerp(22, 16, p);
      amp = lerp(20, 4.5, smoothstep(p));
    } else {
      const q = smoothstep((c - 0.88) / 0.12);
      base = lerp(16, 14, q);
      amp = lerp(4.5, 0, q);
    }

    let angle = base + amp * Math.sin(phi);

    // Brief FFG shallow V-glide pocket mid-flight before re-trimming
    if (c > 0.32 && c < 0.42) {
      const glideMix = Math.pow(Math.sin(((c - 0.32) / 0.1) * Math.PI), 2);
      angle = lerp(angle, 22, glideMix * 0.82);
    }

    // Single hesitant air-brake pause flap during parachute descent (~0.68)
    angle += 40 * Math.exp(-Math.pow((c - 0.68) / 0.058, 2));

    // Tiny soft balance fold right after touchdown (~0.94)
    angle += 11 * Math.exp(-Math.pow((c - 0.94) / 0.032, 2));

    return clamp(angle, -30, 82);
  };

  const yBaseAt = (u: number): number => {
    if (u < 0.14) {
      const s = u / 0.14;
      const topBurst = -peakH * 0.88;
      return startY + (topBurst - startY) * (1 - Math.pow(1 - s, 4));
    }
    if (u < 0.48) {
      const s = (u - 0.14) / 0.34;
      const climbOvershoot = Math.sin(s * Math.PI * 0.85) * peakH * 0.12;
      return lerp(-peakH * 0.88, -peakH * 0.86, s) - climbOvershoot;
    }
    if (u < 0.96) {
      const p = (u - 0.48) / 0.48;
      const flareLift = -4.5 * Math.exp(-Math.pow((u - 0.68) / 0.068, 2));
      return -peakH * 0.86 * Math.pow(1 - p, 1.35) + flareLift;
    }
    return 0;
  };

  const xAt = (u: number): number => {
    const recoil = dx - dir * 5.5;
    if (u < 0.08) {
      return lerp(dx, recoil, Math.sin((u / 0.08) * Math.PI * 0.5));
    }
    if (u < 0.54) {
      const s = (u - 0.08) / 0.46;
      const sway = dir * 3.5 * Math.sin(s * Math.PI * 2);
      return lerp(recoil, overshoot, smoothstep(s)) + sway;
    }
    if (u < 0.96) {
      const q = (u - 0.54) / 0.42;
      const leafSway =
        dir * 8.5 * Math.sin(q * Math.PI * 1.9) * Math.pow(1 - q, 1.35);
      return overshoot * Math.pow(1 - q, 1.8) + leafSway;
    }
    return 0;
  };

  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= STEPS; i++) {
    const u = i / STEPS;
    xs.push(xAt(u));
    const wingVel =
      (sampleWingAngle(Math.min(1, u + 0.008)) -
        sampleWingAngle(Math.max(0, u - 0.008))) /
      0.016;
    const bobWeight =
      u < 0.03
        ? u / 0.03
        : u < 0.54
          ? 1
          : Math.max(0, 1 - (u - 0.54) / 0.38);
    // Downstroke (wingVel < 0) kicks the lightweight body subtly upward (liftBob < 0).
    const liftBob = clamp(wingVel * 0.0045, -4.4, 3.0) * bobWeight;
    const y =
      i === 0
        ? startY
        : i === STEPS
          ? 0
          : Math.min(0.6, yBaseAt(u) + liftBob);
    ys.push(y);
  }

  const bodyFrames: Keyframe[] = [];
  const rigFrames: Keyframe[] = [];
  const leftForeFrames: Keyframe[] = [];
  const rightForeFrames: Keyframe[] = [];
  const leftHindFrames: Keyframe[] = [];
  const rightHindFrames: Keyframe[] = [];

  for (let i = 0; i <= STEPS; i++) {
    const u = i / STEPS;
    const x = xs[i]!;
    const y = ys[i]!;
    const vx =
      i === 0
        ? 0
        : i === STEPS
          ? 0
          : (xs[i + 1]! - xs[i - 1]!) / (2 / STEPS);

    const surgeRoll = dir * -8 * Math.exp(-Math.pow((u - 0.05) / 0.04, 2));
    const leafRoll =
      u > 0.5 && u < 0.96
        ? -dir * 9 * Math.cos(((u - 0.54) / 0.42) * Math.PI * 1.9) * (1 - u)
        : 0;
    const bankDeg =
      i === 0 || i === STEPS
        ? 0
        : clamp(vx * 0.14 + surgeRoll + leafRoll, -32, 36);
    const scale =
      i === 0 || i === STEPS
        ? 1
        : 1 + clamp((-y / peakH) * 0.13, 0, 0.14);

    bodyFrames.push({
      offset: u,
      transform: `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) rotateZ(${bankDeg.toFixed(1)}deg) scale(${scale.toFixed(3)})`,
    });

    // Subtle 3D thorax pitch: steep nose-up on burst launch & 0.68 air-brake, flatter in cruise
    const burstPitch = 14 * Math.exp(-Math.pow((u - 0.09) / 0.075, 2));
    const brakePitch = 11 * Math.exp(-Math.pow((u - 0.68) / 0.075, 2));
    const pitchX =
      i === 0 || i === STEPS
        ? 20
        : clamp(20 + burstPitch + brakePitch - (u > 0.2 && u < 0.5 ? 4 : 0), 15, 36);
    const yawY =
      i === 0 || i === STEPS ? -9 : clamp(-9 + dir * (u < 0.5 ? 9 : -4), -16, 12);
    const rigRoll = i === 0 || i === STEPS ? -14 : lerp(-14, -10, smoothstep(u < 0.5 ? u * 2 : (1 - u) * 2));
    rigFrames.push({
      offset: u,
      transform: `translateY(-0.5px) rotateX(${pitchX.toFixed(1)}deg) rotateY(${yawY.toFixed(1)}deg) rotateZ(${rigRoll.toFixed(1)}deg)`,
    });

    const foreAngle = i === 0 || i === STEPS ? 14 : sampleWingAngle(u);
    const lagMs = u < 0.5 ? 36 : lerp(36, 64, (u - 0.5) / 0.5);
    const hindAngle =
      i === 0 || i === STEPS
        ? 14
        : sampleWingAngle(Math.max(0, u - lagMs / dur));

    const pushWingPair = (
      leftList: Keyframe[],
      rightList: Keyframe[],
      angleDeg: number,
    ) => {
      const zTilt = angleDeg * 0.08;
      const filter = wingFilterFromAngle(angleDeg);
      leftList.push({
        offset: u,
        transform: `rotateY(${angleDeg.toFixed(1)}deg) rotateZ(${(-zTilt).toFixed(2)}deg)`,
        filter,
      });
      rightList.push({
        offset: u,
        transform: `rotateY(${(-angleDeg).toFixed(1)}deg) rotateZ(${zTilt.toFixed(2)}deg)`,
        filter,
      });
    };

    pushWingPair(leftForeFrames, rightForeFrames, foreAngle);
    pushWingPair(leftHindFrames, rightHindFrames, hindAngle);
  }

  return {
    bodyFrames,
    rigFrames,
    leftForeFrames,
    rightForeFrames,
    leftHindFrames,
    rightHindFrames,
  };
}

/** A local clock, not a publication, progress estimate or polling request. */
export function ResponseWaiting({
  inputId,
  createdAt,
  label,
  connected,
  animated = connected,
  showElapsed = true,
}: {
  inputId: string;
  createdAt: string;
  label: string;
  connected: boolean;
  animated?: boolean;
  showElapsed?: boolean;
}) {
  useLocale();
  const [now, setNow] = useState(Date.now);
  const waitingRef = useRef<HTMLSpanElement>(null);
  const prevLayoutLeftRef = useRef<number | null>(null);
  const prevLabelRef = useRef<string | null>(null);
  const prevInputIdRef = useRef<string | null>(null);
  const hopAnimsRef = useRef<Animation[]>([]);

  const cancelHop = () => {
    for (const anim of hopAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Ignore already finished or detached animations.
      }
    }
    hopAnimsRef.current = [];
  };

  useEffect(() => cancelHop, []);

  useIsomorphicLayoutEffect(() => {
    const container = waitingRef.current;
    const butterfly =
      container?.querySelector<HTMLElement>(".thinking-butterfly-perched") ??
      null;
    if (!container || !butterfly) {
      cancelHop();
      return;
    }

    const midFlight =
      hopAnimsRef.current.length > 0
        ? readTranslateOffset(butterfly)
        : { x: 0, y: 0 };
    if (hopAnimsRef.current.length > 0) cancelHop();

    const nextRelLeft =
      butterfly.getBoundingClientRect().left -
      container.getBoundingClientRect().left;
    const labelChanged =
      prevInputIdRef.current === inputId &&
      prevLabelRef.current !== null &&
      prevLabelRef.current !== label;
    const prevRelLeft = prevLayoutLeftRef.current;

    prevInputIdRef.current = inputId;
    prevLabelRef.current = label;
    prevLayoutLeftRef.current = nextRelLeft;

    if (
      !labelChanged ||
      prevRelLeft === null ||
      !animated ||
      !connected ||
      prefersReducedMotionNow() ||
      typeof butterfly.animate !== "function"
    ) {
      return;
    }

    const dx = prevRelLeft + midFlight.x - nextRelLeft;
    const startY = midFlight.y;
    const dist = Math.abs(dx);
    if (dist < 6) return;

    const dir: 1 | -1 = dx < 0 ? 1 : -1;
    const dur = Math.round(clamp(1420 + dist * 2.2, 1480, 1960));
    const flight = buildStartleFlight(dx, startY, dir, dur);
    const animOptions: KeyframeAnimationOptions = {
      duration: dur,
      easing: "linear",
      fill: "none",
    };

    const bodyAnim = butterfly.animate(flight.bodyFrames, animOptions);
    const started: Animation[] = [bodyAnim];
    const children: Array<[string, Keyframe[]]> = [
      [".thinking-butterfly-rig", flight.rigFrames],
      [".thinking-butterfly-wing-left", flight.leftForeFrames],
      [".thinking-butterfly-wing-right", flight.rightForeFrames],
      [".thinking-butterfly-hind-left", flight.leftHindFrames],
      [".thinking-butterfly-hind-right", flight.rightHindFrames],
    ];
    for (const [selector, keyframes] of children) {
      const el = butterfly.querySelector<HTMLElement>(selector);
      if (el && typeof el.animate === "function") {
        started.push(el.animate(keyframes, animOptions));
      }
    }

    hopAnimsRef.current = started;
    bodyAnim.onfinish = () => {
      if (hopAnimsRef.current[0] === bodyAnim) {
        hopAnimsRef.current = [];
      }
    };
  }, [inputId, label, animated, connected]);

  useEffect(() => {
    if (!showElapsed) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(timer);
      setNow(Date.now());
      if (document.visibilityState === "visible")
        timer = setInterval(() => setNow(Date.now()), 1000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [showElapsed]);
  const elapsed = showElapsed ? responseElapsed(createdAt, now) : null;
  return (
    <div
      className="response-placeholder"
      data-waiting-input-id={inputId}
      data-connected={connected}
      data-animated={animated && connected}
    >
      <span className="response-waiting" ref={waitingRef} role="status">
        <span className="response-label" title={label}>
          {label}
        </span>
        <ThinkingButterfly
          className="response-dots thinking-butterfly-perched"
          size="md"
          animated={animated && connected}
        />
      </span>
      {elapsed && (
        <span
          className="response-elapsed"
          aria-live="off"
          title={t("common.responseWaiting.elapsedTitle")}
        >
          {elapsed}
        </span>
      )}
    </div>
  );
}
