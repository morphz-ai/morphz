export interface StarfieldBackdropHandle {
  dispose: () => void;
  setPaused: (paused: boolean) => void;
}

export interface StarfieldBackdropOptions {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  reducedMotion?: boolean;
  onFirstFrame?: () => void;
}

interface StarSpec {
  nx: number;
  ny: number;
  radius: number;
  baseAlpha: number;
  phase: number;
  twinkleSpeed: number;
  vx: number;
  vy: number;
  warmth: number;
  flare: boolean;
}

interface BokehSpec {
  nx: number;
  ny: number;
  radius: number;
  baseAlpha: number;
  phase: number;
  driftSpeed: number;
  swayAmp: number;
  vy: number;
  hueMix: number;
}

const FRAME_INTERVAL_MS = 50; // 20 FPS ceiling for calm background battery efficiency
const MAX_DPR = 1.5;

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStars(count: number, rand: () => number): StarSpec[] {
  const stars: StarSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    const tier = rand();
    const isBright = tier > 0.86;
    const isMedium = !isBright && tier > 0.54;
    stars.push({
      nx: rand(),
      ny: rand(),
      radius: isBright
        ? 1.45 + rand() * 0.9
        : isMedium
          ? 0.9 + rand() * 0.65
          : 0.5 + rand() * 0.5,
      baseAlpha: isBright
        ? 0.78 + rand() * 0.22
        : isMedium
          ? 0.5 + rand() * 0.34
          : 0.24 + rand() * 0.28,
      phase: rand() * Math.PI * 2,
      twinkleSpeed: 0.55 + rand() * 1.15,
      vx: (rand() - 0.5) * 0.0007,
      vy: -(0.0005 + rand() * 0.0014),
      warmth: rand(),
      flare: isBright && rand() > 0.38,
    });
  }
  return stars;
}

function buildBokeh(count: number, rand: () => number): BokehSpec[] {
  const bokeh: BokehSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    bokeh.push({
      nx: rand(),
      ny: rand(),
      radius: 10 + rand() * 24,
      baseAlpha: 0.1 + rand() * 0.18,
      phase: rand() * Math.PI * 2,
      driftSpeed: 0.25 + rand() * 0.35,
      swayAmp: 0.006 + rand() * 0.012,
      vy: -(0.0022 + rand() * 0.0038),
      hueMix: rand(),
    });
  }
  return bokeh;
}

function wrap01(value: number): number {
  const mod = value % 1;
  return mod < 0 ? mod + 1 : mod;
}

/**
 * Mounts a zero-dependency 2D Canvas starfield and frosted-glass underglow engine.
 * Designed so frosted dark panels catch soft nebula clouds, volumetric light shafts,
 * and drifting morpho-blue bokeh without pulling in WebGL or Three.js.
 */
export function mountStarfieldBackdrop(
  options: StarfieldBackdropOptions,
): StarfieldBackdropHandle {
  const { canvas, container, reducedMotion = false, onFirstFrame } = options;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) {
    onFirstFrame?.();
    return {
      dispose: () => {},
      setPaused: () => {},
    };
  }

  const rand = createPrng(0x4d4f5250);
  const stars = buildStars(320, rand);
  const bokeh = buildBokeh(52, rand);

  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = 0;
  let disposed = false;
  let externalPaused = false;
  let windowBlurred =
    typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? !document.hasFocus()
      : false;
  let firstFrameNotified = false;
  let lastFrameAt = 0;
  let elapsedSec = 0;
  let lastTickAt = typeof performance !== "undefined" ? performance.now() : 0;

  const resize = () => {
    const rect = container.getBoundingClientRect();
    const nextWidth = Math.max(1, Math.floor(rect.width || window.innerWidth || 1280));
    const nextHeight = Math.max(
      1,
      Math.floor(rect.height || window.innerHeight || 800),
    );
    const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    if (nextWidth === width && nextHeight === height && nextDpr === dpr) {
      return;
    }
    width = nextWidth;
    height = nextHeight;
    dpr = nextDpr;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
  };

  const renderFrame = (timeSec: number) => {
    if (width <= 0 || height <= 0) {
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Deep abyssal night sky base
    const baseGrad = ctx.createLinearGradient(0, 0, width * 0.45, height);
    baseGrad.addColorStop(0, "#020612");
    baseGrad.addColorStop(0.52, "#040a1a");
    baseGrad.addColorStop(1, "#02040c");
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, width, height);

    // 2. Subtle volumetric nebula pools so blurred frosted panels show organic tone shifts
    const driftX = Math.sin(timeSec * 0.14) * width * 0.025;
    const driftY = Math.cos(timeSec * 0.11) * height * 0.02;

    const upperNebula = ctx.createRadialGradient(
      width * 0.22 + driftX,
      height * 0.18 + driftY,
      0,
      width * 0.22 + driftX,
      height * 0.18 + driftY,
      Math.max(width, height) * 0.56,
    );
    upperNebula.addColorStop(0, "rgba(56, 168, 250, 0.24)");
    upperNebula.addColorStop(0.42, "rgba(32, 102, 206, 0.11)");
    upperNebula.addColorStop(1, "rgba(4, 10, 26, 0)");
    ctx.fillStyle = upperNebula;
    ctx.fillRect(0, 0, width, height);

    const lowerNebula = ctx.createRadialGradient(
      width * 0.78 - driftX * 0.8,
      height * 0.76 - driftY * 0.7,
      0,
      width * 0.78 - driftX * 0.8,
      height * 0.76 - driftY * 0.7,
      Math.max(width, height) * 0.52,
    );
    lowerNebula.addColorStop(0, "rgba(64, 196, 245, 0.18)");
    lowerNebula.addColorStop(0.46, "rgba(42, 104, 212, 0.08)");
    lowerNebula.addColorStop(1, "rgba(2, 6, 18, 0)");
    ctx.fillStyle = lowerNebula;
    ctx.fillRect(0, 0, width, height);

    // 3. Soft diagonal ambient beam across the center-top quadrant
    const beamGrad = ctx.createLinearGradient(
      width * 0.12,
      0,
      width * 0.68,
      height * 0.88,
    );
    beamGrad.addColorStop(0, "rgba(122, 202, 255, 0.075)");
    beamGrad.addColorStop(0.45, "rgba(86, 168, 255, 0.038)");
    beamGrad.addColorStop(1, "rgba(10, 24, 56, 0)");
    ctx.fillStyle = beamGrad;
    ctx.fillRect(0, 0, width, height);

    // 4. Soft glowing bokeh discs that remain legible through blur(14px) frosted glass
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const b of bokeh) {
      const bx = wrap01(
        b.nx + Math.sin(timeSec * b.driftSpeed + b.phase) * b.swayAmp,
      ) * width;
      const by = wrap01(b.ny + b.vy * timeSec) * height;
      const pulse = 0.78 + 0.22 * Math.sin(timeSec * 0.65 + b.phase);
      const alpha = b.baseAlpha * pulse;
      const r = b.radius;

      const grad = ctx.createRadialGradient(bx, by, 0, bx, by, r);
      const color =
        b.hueMix > 0.45
          ? `rgba(124, 214, 255, ${alpha.toFixed(4)})`
          : `rgba(154, 194, 255, ${alpha.toFixed(4)})`;
      const midColor =
        b.hueMix > 0.45
          ? `rgba(74, 168, 246, ${(alpha * 0.45).toFixed(4)})`
          : `rgba(98, 142, 236, ${(alpha * 0.4).toFixed(4)})`;
      grad.addColorStop(0, color);
      grad.addColorStop(0.48, midColor);
      grad.addColorStop(1, "rgba(4, 10, 26, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Crisp twinkling stars (+ soft halo on bright stars for frosted glass readability)
    for (const s of stars) {
      const sx = wrap01(s.nx + s.vx * timeSec) * width;
      const sy = wrap01(s.ny + s.vy * timeSec) * height;
      const twinkle =
        0.58 + 0.42 * Math.sin(timeSec * s.twinkleSpeed + s.phase);
      const alpha = Math.min(1, s.baseAlpha * twinkle);

      if (s.flare) {
        const haloR = s.radius * 5.5;
        const haloGrad = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
        haloGrad.addColorStop(0, `rgba(190, 234, 255, ${(alpha * 0.48).toFixed(3)})`);
        haloGrad.addColorStop(1, "rgba(40, 120, 220, 0)");
        ctx.fillStyle = haloGrad;
        ctx.beginPath();
        ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
        ctx.fill();
      }

      if (s.warmth > 0.72) {
        ctx.fillStyle = `rgba(226, 246, 255, ${alpha.toFixed(3)})`;
      } else if (s.warmth > 0.3) {
        ctx.fillStyle = `rgba(182, 226, 255, ${alpha.toFixed(3)})`;
      } else {
        ctx.fillStyle = `rgba(142, 204, 255, ${alpha.toFixed(3)})`;
      }

      ctx.beginPath();
      ctx.arc(sx, sy, s.radius, 0, Math.PI * 2);
      ctx.fill();

      if (s.flare && twinkle > 0.72) {
        const arm = s.radius * 3.8;
        const flareAlpha = (alpha * 0.5).toFixed(3);
        ctx.strokeStyle = `rgba(218, 242, 255, ${flareAlpha})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
        ctx.stroke();
      }
    }
    ctx.restore();

    if (!firstFrameNotified) {
      firstFrameNotified = true;
      onFirstFrame?.();
    }
  };

  const isPaused = () =>
    disposed ||
    externalPaused ||
    reducedMotion ||
    windowBlurred ||
    (typeof document !== "undefined" && document.hidden);

  const tick = (now: number) => {
    rafId = 0;
    if (isPaused()) {
      return;
    }
    if (lastFrameAt === 0 || now - lastFrameAt >= FRAME_INTERVAL_MS) {
      const dt = Math.min(0.25, Math.max(0, (now - lastTickAt) / 1000));
      elapsedSec += dt;
      lastTickAt = now;
      lastFrameAt = now;
      renderFrame(elapsedSec);
    }
    rafId = requestAnimationFrame(tick);
  };

  const syncPlayback = () => {
    if (isPaused()) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      return;
    }
    if (!rafId) {
      lastTickAt = typeof performance !== "undefined" ? performance.now() : 0;
      rafId = requestAnimationFrame(tick);
    }
  };

  const onVisibilityChange = () => {
    syncPlayback();
  };
  const onBlur = () => {
    windowBlurred = true;
    syncPlayback();
  };
  const onFocus = () => {
    windowBlurred = false;
    syncPlayback();
  };
  const onResize = () => {
    resize();
    renderFrame(elapsedSec);
  };

  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          onResize();
        })
      : null;
  resizeObserver?.observe(container);
  window.addEventListener("resize", onResize);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibilityChange);

  resize();
  renderFrame(elapsedSec);
  syncPlayback();

  return {
    setPaused: (paused: boolean) => {
      externalPaused = paused;
      syncPlayback();
    },
    dispose: () => {
      disposed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      resizeObserver?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}
