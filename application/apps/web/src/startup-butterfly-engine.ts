import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import {
  createSunlitFlowerMeadow,
  preloadMeadowAssets,
  resolveLightSceneryBackdropIntensity,
} from "./flower-meadow-scene.js";
import { createNightSky } from "./night-sky-scene.js";

const wingImageCache = new Map<string, Promise<HTMLImageElement>>();
const SOFTWARE_SPLASH_PIXEL_BUDGET = 320_000;

function usesSoftwareWebGL(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  if (!info) return false;
  const renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
  return typeof renderer === "string" &&
    /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(renderer);
}

function wingTextureUrls(): readonly [string, string] {
  return [
    new URL("./assets/wing-fore.webp", import.meta.url).href,
    new URL("./assets/wing-hind.webp", import.meta.url).href,
  ];
}

function loadCachedWingImage(url: string): Promise<HTMLImageElement> {
  const existing = wingImageCache.get(url);
  if (existing) return existing;
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    // texImage2D accepts a loaded image. Waiting for decode() here also
    // waits for a browser decode scheduler that may stall in hidden windows.
    img.onload = () => resolve(img);
    img.onerror = () => {
      wingImageCache.delete(url);
      reject(new Error(`Failed to load wing texture: ${url}`));
    };
    img.src = url;
  });
  wingImageCache.set(url, promise);
  return promise;
}

/**
 * Fires parallel cold-cache warmup for butterfly wing textures so startup splash
 * and ambient backdrop avoid sequential image fetches after JS chunks load.
 */
export function preloadStartupButterflyAssets(options?: {
  theme?: "dark" | "light";
}): void {
  if (typeof window === "undefined") return;
  const [wingForeUrl, wingHindUrl] = wingTextureUrls();
  void loadCachedWingImage(wingForeUrl).catch(() => {});
  void loadCachedWingImage(wingHindUrl).catch(() => {});
  if (options?.theme === "light") {
    void preloadMeadowAssets();
  }
}

export interface StartupButterflyHandle {
  dispose: () => void;
  setPaused: (paused: boolean) => void;
  setButterflyScale?: (scale: number) => void;
  setBackdropIntensity?: (intensity: number) => void;
  setTheme?: (theme: "dark" | "light") => void;
  setTourTarget?: (screenX: number, screenY: number, perchTilt?: number) => void;
}

export interface MountStartupButterflyOptions {
  canvas: HTMLCanvasElement;
  container: HTMLElement;
  mode?: "splash" | "ambient" | "scenery" | "tour";
  butterflyScale?: number;
  backdropIntensity?: number;
  theme?: "dark" | "light";
  initialTourTarget?: { x: number; y: number; perchTilt?: number };
  /** Initial paused state (ambient/scenery still paints a single frame for preview). */
  paused?: boolean;
  /** Owner may withdraw an unpainted scene while its assets are loading. */
  shouldStart?: () => boolean;
  onFirstFrame?: () => void;
  onWebGLError?: () => void;
}

const FORE =
  "M17.58,52.31 L16.59,52.27 L15.50,52.05 L14.88,51.84 L13.62,51.22 L12.84,50.66 L12.53,50.34 L12.39,50.06 L12.18,49.23 L11.65,48.89 L11.37,48.55 L11.26,48.14 L11.24,47.56 L11.03,47.09 L10.34,46.49 L10.13,46.16 L9.96,45.58 L9.87,44.85 L10.10,43.45 L10.04,42.98 L9.78,42.20 L8.98,41.05 L8.76,40.43 L8.76,39.33 L9.17,37.25 L9.01,35.90 L8.90,35.53 L8.09,34.39 L7.78,33.50 L7.76,32.67 L7.66,31.83 L7.70,30.58 L7.24,29.80 L6.54,29.25 L6.27,28.92 L5.00,26.68 L4.25,25.82 L3.47,25.24 L3.09,24.75 L2.94,24.44 L2.37,22.61 L2.28,22.09 L1.99,21.31 L1.94,20.90 L2.10,20.17 L2.30,19.65 L3.42,18.53 L4.46,17.92 L5.19,17.70 L7.01,17.33 L8.31,17.12 L9.30,17.07 L11.59,17.28 L14.72,17.92 L16.91,18.59 L20.81,20.00 L23.00,20.96 L23.99,21.46 L25.76,22.50 L29.15,24.64 L30.60,25.72 L31.65,26.60 L32.82,27.72 L34.43,29.44 L37.48,33.07 L43.32,41.16 L45.36,44.75 L46.30,46.94 L46.31,50.17 L46.25,50.32 L45.76,50.49 L42.17,51.28 L28.83,51.86 L18.42,52.22 L17.58,52.31 Z";
const HIND =
  "M28.31,86.79 L27.84,86.80 L27.53,86.69 L26.85,85.98 L26.49,85.78 L24.35,85.20 L23.99,85.14 L23.62,85.20 L22.48,85.60 L22.06,85.60 L21.44,85.41 L21.05,85.11 L20.29,83.80 L19.27,82.51 L18.78,82.02 L17.69,81.22 L17.01,80.99 L16.18,80.87 L15.81,80.75 L15.45,80.55 L15.17,80.22 L14.91,79.44 L14.90,78.66 L15.31,76.83 L15.37,76.16 L15.06,74.96 L15.00,74.12 L14.77,73.79 L14.03,73.40 L13.72,73.03 L13.50,72.25 L13.50,71.68 L13.65,70.90 L13.70,70.17 L13.63,69.80 L13.36,69.33 L13.02,68.29 L12.69,68.02 L12.11,67.74 L11.90,67.51 L11.79,67.25 L11.78,66.16 L12.08,65.01 L12.14,64.44 L11.79,63.81 L11.73,63.55 L11.75,63.01 L11.62,62.77 L11.11,62.30 L10.95,61.78 L11.00,61.10 L11.12,60.64 L11.60,59.65 L11.90,58.50 L12.33,57.46 L12.60,56.57 L12.95,56.13 L14.51,55.00 L16.33,53.85 L18.05,52.91 L18.99,52.52 L19.03,52.41 L18.91,52.25 L19.04,52.12 L24.41,51.29 L25.08,51.24 L30.19,51.08 L42.22,50.55 L46.18,49.69 L46.29,49.80 L46.31,49.96 L46.31,67.88 L46.14,68.40 L45.20,70.17 L43.93,71.78 L41.90,74.96 L39.57,79.39 L39.15,79.98 L38.59,80.53 L37.84,80.89 L37.06,81.53 L36.07,81.91 L35.42,82.67 L34.67,83.30 L34.25,83.51 L33.42,83.62 L33.10,83.79 L32.69,84.19 L31.65,84.81 L30.55,85.16 L30.32,85.32 L29.90,85.90 L29.58,86.21 L29.06,86.52 L28.31,86.79 Z";

const clamp = (x: number, a = 0, b = 1): number => Math.min(b, Math.max(a, x));
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const sstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const p3io = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const p3o = (t: number): number => 1 - Math.pow(1 - t, 3);
const expoO = (t: number): number => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const seg = (
  t: number,
  a: number,
  b: number,
  ease: (x: number) => number = (x) => x,
): number => ease(clamp((t - a) / (b - a)));

function mkRnd(s: number) {
  let seed = s;
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function parsePath(d: string): Array<[number, number]> {
  const tok = d.match(/[MLCZ]|-?\d*\.?\d+/g) ?? [];
  const out: Array<[number, number]> = [];
  let i = 0;
  let cur: [number, number] = [0, 0];
  let start: [number, number] = [0, 0];
  let cmd = "";
  const num = () => parseFloat(tok[i++] ?? "0");
  while (i < tok.length) {
    if (/[MLCZ]/.test(tok[i] ?? "")) cmd = tok[i++] ?? "";
    if (cmd === "M") {
      cur = [num(), num()];
      start = cur;
      out.push(cur);
      cmd = "L";
    } else if (cmd === "L") {
      const p: [number, number] = [num(), num()];
      for (let k = 1; k <= 12; k++) {
        out.push([lerp(cur[0], p[0], k / 12), lerp(cur[1], p[1], k / 12)]);
      }
      cur = p;
    } else if (cmd === "C") {
      const a: [number, number] = [num(), num()];
      const b: [number, number] = [num(), num()];
      const p: [number, number] = [num(), num()];
      for (let k = 1; k <= 40; k++) {
        const t = k / 40;
        const m = 1 - t;
        out.push([
          m * m * m * cur[0] +
            3 * m * m * t * a[0] +
            3 * m * t * t * b[0] +
            t * t * t * p[0],
          m * m * m * cur[1] +
            3 * m * m * t * a[1] +
            3 * m * t * t * b[1] +
            t * t * t * p[1],
        ]);
      }
      cur = p;
    } else if (cmd === "Z") {
      for (let k = 1; k <= 12; k++) {
        out.push([
          lerp(cur[0], start[0], k / 12),
          lerp(cur[1], start[1], k / 12),
        ]);
      }
      cur = start;
    }
  }
  return out;
}

function resample(
  poly: Array<[number, number]>,
  n: number,
): Array<[number, number]> {
  const cum = [0];
  for (let i = 1; i < poly.length; i++) {
    cum.push(
      cum[i - 1]! +
        Math.hypot(
          poly[i]![0] - poly[i - 1]![0],
          poly[i]![1] - poly[i - 1]![1],
        ),
    );
  }
  const L = cum[cum.length - 1] || 1;
  const out: Array<[number, number]> = [];
  let j = 1;
  for (let k = 0; k < n; k++) {
    const s = (k / n) * L;
    while (j < cum.length - 1 && cum[j]! < s) j++;
    const f = (s - cum[j - 1]!) / (cum[j]! - cum[j - 1]! || 1);
    out.push([
      lerp(poly[j - 1]![0], poly[j]![0], f),
      lerp(poly[j - 1]![1], poly[j]![1], f),
    ]);
  }
  return out;
}

const polyArea = (p: Array<[number, number]>): number =>
  p.reduce((s, a, i) => {
    const b = p[(i + 1) % p.length]!;
    return s + a[0] * b[1] - b[0] * a[1];
  }, 0) / 2;

function prep(
  d: string,
  n: number,
  anchor: [number, number],
): Array<[number, number]> {
  let p = resample(parsePath(d), n);
  if (polyArea(p) < 0) p = p.reverse();
  let bi = 0;
  let bd = 1e9;
  p.forEach((q, i) => {
    const dd = Math.hypot(q[0] - anchor[0], q[1] - anchor[1]);
    if (dd < bd) {
      bd = dd;
      bi = i;
    }
  });
  return p.slice(bi).concat(p.slice(0, bi));
}

function perchWingAngle(cycleTime: number): number {
  const T = 6.4;
  const c = ((cycleTime % T) + T) % T;
  const base = 0.22 + 0.014 * Math.sin((c / T) * Math.PI * 2);

  if (c >= 1.0 && c < 1.52)
    return lerp(base, 1.08, seg(c, 1.0, 1.52, p3io));
  if (c >= 1.52 && c < 1.72)
    return 1.08 - 0.01 * Math.sin(((c - 1.52) / 0.2) * Math.PI);
  if (c >= 1.72 && c < 2.62)
    return lerp(1.08, base, seg(c, 1.72, 2.62, p3io));

  if (c >= 4.1 && c < 4.72)
    return lerp(base, 0.65, seg(c, 4.1, 4.72, p3io));
  if (c >= 4.72 && c < 5.42)
    return lerp(0.65, base, seg(c, 4.72, 5.42, p3io));

  return base;
}

const COMP_PATTERN = "FFGFFFGFFG";
const COMP_SCHED: Array<[string, number, number]> = [];
let compCycleDur = 0;
{
  let acc = 0;
  for (let i = 0; i < COMP_PATTERN.length; i++) {
    const ch = COMP_PATTERN[i]!;
    const dur = ch === "F" ? 0.23 : 0.34;
    COMP_SCHED.push([ch, acc, dur]);
    acc += dur;
  }
  compCycleDur = acc;
}

function evalCompFlap(clock: number): number {
  const c = ((clock % compCycleDur) + compCycleDur) % compCycleDur;
  for (const [ch, t0, dur] of COMP_SCHED) {
    if (c >= t0 && c < t0 + dur) {
      const ph = (c - t0) / dur;
      if (ch === "F") {
        return 0.42 - 0.92 * Math.sin(ph * Math.PI * 2 - Math.PI / 2);
      }
      return lerp(0.35, 0.27, ph);
    }
  }
  return 0.3;
}

function createCosmosStarfield(
  scene: THREE.Scene,
  pr: number,
) {
  const rnd = mkRnd(7);
  const ptVS = `
    attribute vec4 aR; uniform float uTime, uFocus, uBright, uPr; uniform vec3 uSO, uSD; varying float vA; varying float vSharp;
    void main() {
      vec3 p = position;
      p.y = mod(p.y + uTime * 0.045 * (0.4 + aR.z) + 6.5, 13.0) - 6.5;
      p.x += sin(uTime * 0.35 + aR.y * 6.283) * 0.07;
      vec4 mv = modelViewMatrix * vec4(p, 1.0); float depth = -mv.z;
      float sz = aR.x * aR.x * aR.x;
      float base = (0.9 + sz * 3.2) * (6.0 / max(depth, 0.3));
      float coc = clamp(abs(depth - uFocus) / max(depth, 0.6), 0.0, 1.8) * 11.0;
      vec3 w = (modelMatrix * vec4(p, 1.0)).xyz; vec3 rel = w - uSO; float along = dot(rel, uSD); float dist = length(rel - uSD * along);
      float lit = exp(-dist * dist / (0.5 + 0.08 * max(along, 0.0)));
      float size = base + coc; gl_PointSize = size * uPr; vSharp = base / size;
      vA = uBright * (0.04 + 0.22 * aR.w + 0.9 * lit) * clamp(vSharp * vSharp * 2.6, 0.004, 1.0) * smoothstep(0.6, 1.8, depth);
      gl_Position = projectionMatrix * mv;
    }`;
  const ptFS = `
    varying float vA; varying float vSharp;
    void main() { float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard;
      float core = smoothstep(1.0, 0.2, r); float disc = smoothstep(1.0, 0.82, r) * (0.55 + 0.45 * smoothstep(0.35, 0.92, r));
      float a = mix(disc, core, smoothstep(0.35, 0.9, vSharp)); gl_FragColor = vec4(vec3(0.72, 0.84, 1.0) * a * vA, 1.0); }`;

  const dustGeo = new THREE.BufferGeometry();
  const dustP = new Float32Array(1500 * 3);
  const dustR = new Float32Array(1500 * 4);
  for (let i = 0; i < 1500; i++) {
    dustP[i * 3] = (rnd() - 0.5) * 22;
    dustP[i * 3 + 1] = (rnd() - 0.5) * 13;
    dustP[i * 3 + 2] = -24 + rnd() * 27.5;
    dustR.set([rnd(), rnd(), rnd(), rnd()], i * 4);
  }
  dustGeo.setAttribute("position", new THREE.BufferAttribute(dustP, 3));
  dustGeo.setAttribute("aR", new THREE.BufferAttribute(dustR, 4));
  const dustMat = new THREE.ShaderMaterial({
    vertexShader: ptVS,
    fragmentShader: ptFS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uFocus: { value: 4 },
      uBright: { value: 1 },
      uPr: { value: pr },
      uSO: { value: new THREE.Vector3() },
      uSD: { value: new THREE.Vector3() },
    },
  });
  const dustPts = new THREE.Points(dustGeo, dustMat);
  dustPts.frustumCulled = false;
  dustPts.renderOrder = -2;
  scene.add(dustPts);

  const starGeo = new THREE.BufferGeometry();
  const starP = new Float32Array(420 * 3);
  const starR = new Float32Array(420 * 4);
  for (let i = 0; i < 420; i++) {
    starP[i * 3] = (rnd() - 0.5) * 48;
    starP[i * 3 + 1] = (rnd() - 0.5) * 32;
    starP[i * 3 + 2] = -12 - rnd() * 24;
    starR.set([rnd(), rnd(), rnd(), rnd()], i * 4);
  }
  starGeo.setAttribute("position", new THREE.BufferAttribute(starP, 3));
  starGeo.setAttribute("aR", new THREE.BufferAttribute(starR, 4));
  const starMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uBright: { value: 0 },
      uPr: { value: pr },
    },
    vertexShader: `
      attribute vec4 aR; uniform float uTime, uBright, uPr; varying float vA; varying vec3 vC;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        float hero = smoothstep(0.78, 1.0, aR.x);
        float twinkle = 0.72 + 0.28 * sin(uTime * (0.9 + aR.y * 2.2) + aR.w * 6.283);
        gl_PointSize = (1.1 + aR.x * aR.x * 2.1 + hero * 2.4) * max(1.0, uPr);
        vC = mix(vec3(0.66, 0.78, 1.0), vec3(1.0, 0.97, 0.93), smoothstep(0.2, 0.65, aR.y));
        vC = mix(vC, vec3(1.0, 0.85, 0.68), smoothstep(0.88, 1.0, aR.y));
        vA = uBright * twinkle * (0.18 + 0.62 * aR.x * aR.x + hero * 1.45);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying float vA; varying vec3 vC;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        float core = exp(-r * r * 7.5) + 0.32 * smoothstep(1.0, 0.12, r);
        gl_FragColor = vec4(vC * core * vA, 1.0);
      }`,
  });
  const starPts = new THREE.Points(starGeo, starMat);
  starPts.frustumCulled = false;
  starPts.renderOrder = -3;
  scene.add(starPts);

  const shaftMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uA: { value: 0 },
      uTint: { value: new THREE.Vector3(0.55, 0.75, 1.0) },
    },
    vertexShader: `varying vec2 vUv; varying vec3 vN; varying vec3 vV; void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - w.xyz); gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `uniform float uTime, uA; uniform vec3 uTint; varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main() { float f = abs(dot(normalize(vN), normalize(vV))); float edge = pow(f, 2.5);
        float len = smoothstep(0.0, 0.45, vUv.y) * (1.0 - smoothstep(0.82, 1.0, vUv.y));
        float flick = 0.85 + 0.15 * sin(vUv.y * 18.0 + uTime * 0.9) * sin(vUv.x * 30.0 - uTime * 0.6);
        gl_FragColor = vec4(uTint * edge * len * flick * uA, 1.0); }`,
  });
  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.12, 2.3, 26, 64, 1, true),
    shaftMat,
  );
  shaft.position.set(-2.2, 4.5, -9);
  shaft.rotation.set(0.25, 0, 0.62);
  shaft.renderOrder = -1;
  scene.add(shaft);

  const shaftTop = new THREE.Vector3();
  const shaftBot = new THREE.Vector3();
  const syncShaftUniforms = () => {
    shaft.updateMatrixWorld();
    shaftTop.set(0, 13, 0).applyMatrix4(shaft.matrixWorld);
    shaftBot.set(0, -13, 0).applyMatrix4(shaft.matrixWorld);
    dustMat.uniforms.uSO!.value.copy(shaftTop);
    dustMat.uniforms.uSD!.value.copy(shaftBot.sub(shaftTop).normalize());
    daylightMotesMat.uniforms.uSO!.value.copy(dustMat.uniforms.uSO!.value);
    daylightMotesMat.uniforms.uSD!.value.copy(dustMat.uniforms.uSD!.value);
  };

  const daylightGeo = new THREE.PlaneGeometry(2, 2);
  const daylightMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    transparent: false,
    uniforms: {
      uTime: { value: 0 },
      uAspect: { value: 16 / 9 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.9999, 1.0);
      }`,
    fragmentShader: `
      uniform float uTime;
      uniform float uAspect;
      varying vec2 vUv;
      void main() {
        float diag = clamp(vUv.x * 0.44 + (1.0 - vUv.y) * 0.56, 0.0, 1.0);
        vec3 baseTop = vec3(0.960, 0.978, 0.998);
        vec3 baseMid = vec3(0.876, 0.918, 0.970);
        vec3 baseBot = vec3(0.810, 0.866, 0.942);
        vec3 col = mix(baseTop, baseMid, smoothstep(0.0, 0.55, diag));
        col = mix(col, baseBot, smoothstep(0.45, 1.0, diag));

        vec2 sc = vec2(max(uAspect, 0.5), 1.0);
        vec2 origin = vec2(0.28 + 0.03 * sin(uTime * 0.22), 0.78 + 0.018 * cos(uTime * 0.19));
        vec2 p = (vUv - origin) * sc;
        vec2 dir = normalize(vec2(0.60, -0.80));
        float along = dot(p, dir);
        float dist = length(p - dir * along);

        float beam = exp(-dist * dist * 3.4) * smoothstep(-0.38, 0.42, along) * (1.0 - smoothstep(1.02, 1.85, along));
        float wideHalo = exp(-dist * dist * 0.92) * smoothstep(-0.55, 0.35, along);
        float caustic = 0.5 + 0.5 * sin(dist * 10.5 - along * 2.2 + uTime * 0.38) * cos(dist * 6.0 + along * 1.4 - uTime * 0.25);

        vec2 c1 = (vUv - vec2(0.14 + 0.03 * sin(uTime * 0.16), 0.84)) * sc;
        float poolTopLeft = exp(-dot(c1, c1) * 1.55);
        vec2 c2 = (vUv - vec2(0.84, 0.18 + 0.03 * cos(uTime * 0.18))) * sc;
        float poolBotRight = exp(-dot(c2, c2) * 1.35);
        vec2 c3 = (vUv - vec2(0.54 + 0.04 * cos(uTime * 0.14), 0.50 + 0.03 * sin(uTime * 0.17))) * sc;
        float poolCenter = exp(-dot(c3, c3) * 1.15);

        col = mix(col, vec3(0.735, 0.885, 0.992), poolTopLeft * 0.52);
        col = mix(col, vec3(0.768, 0.832, 0.968), poolBotRight * 0.54);
        col = mix(col, vec3(0.955, 0.980, 1.0), poolCenter * 0.34);
        col = mix(col, vec3(0.665, 0.845, 0.988), wideHalo * (0.36 + 0.12 * caustic));
        col = mix(col, vec3(1.0, 0.998, 0.992), clamp(beam * (0.68 + 0.16 * caustic), 0.0, 0.84));

        gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
      }`,
  });
  const daylightBackdrop = new THREE.Mesh(daylightGeo, daylightMat);
  daylightBackdrop.frustumCulled = false;
  daylightBackdrop.renderOrder = -4;
  daylightBackdrop.visible = false;
  scene.add(daylightBackdrop);

  const daylightMotesGeo = new THREE.BufferGeometry();
  const daylightMoteCount = 320;
  const dmP = new Float32Array(daylightMoteCount * 3);
  const dmR = new Float32Array(daylightMoteCount * 4);
  for (let i = 0; i < daylightMoteCount; i++) {
    dmP[i * 3] = (rnd() - 0.5) * 18;
    dmP[i * 3 + 1] = (rnd() - 0.5) * 11;
    dmP[i * 3 + 2] = -14 + rnd() * 15.5;
    dmR.set([rnd(), rnd(), rnd(), rnd()], i * 4);
  }
  daylightMotesGeo.setAttribute("position", new THREE.BufferAttribute(dmP, 3));
  daylightMotesGeo.setAttribute("aR", new THREE.BufferAttribute(dmR, 4));
  const daylightMotesMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    uniforms: {
      uTime: { value: 0 },
      uFocus: { value: 4 },
      uPr: { value: pr },
      uSO: { value: new THREE.Vector3() },
      uSD: { value: new THREE.Vector3() },
    },
    vertexShader: `
      attribute vec4 aR;
      uniform float uTime, uFocus, uPr;
      uniform vec3 uSO, uSD;
      varying float vA;
      varying float vLit;
      void main() {
        vec3 p = position;
        p.y = mod(p.y + uTime * 0.032 * (0.45 + aR.z) + 5.5, 11.0) - 5.5;
        p.x += sin(uTime * 0.28 + aR.y * 6.283) * 0.09;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float depth = -mv.z;
        float sz = aR.x * aR.x;
        float base = (1.1 + sz * 3.4) * (5.0 / max(depth, 0.4));
        float coc = clamp(abs(depth - uFocus) / max(depth, 0.7), 0.0, 1.5) * 9.0;
        vec3 w = (modelMatrix * vec4(p, 1.0)).xyz;
        vec3 rel = w - uSO;
        float along = dot(rel, uSD);
        float dist = length(rel - uSD * along);
        float lit = exp(-dist * dist / (0.65 + 0.09 * max(along, 0.0)));
        float size = base + coc;
        gl_PointSize = size * uPr;
        float sharp = base / size;
        vLit = lit;
        vA = (0.06 + 0.14 * aR.w + 0.16 * lit) * clamp(sharp * 1.4, 0.18, 1.0) * smoothstep(0.6, 1.8, depth);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying float vA;
      varying float vLit;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        float soft = smoothstep(1.0, 0.18, r);
        vec3 tint = mix(vec3(0.56, 0.76, 0.95), vec3(1.0, 0.996, 0.985), clamp(vLit * 1.2, 0.0, 1.0));
        gl_FragColor = vec4(tint, clamp(soft * vA, 0.0, 0.30));
      }`,
  });
  const daylightMotes = new THREE.Points(daylightMotesGeo, daylightMotesMat);
  daylightMotes.frustumCulled = false;
  daylightMotes.renderOrder = -2;
  daylightMotes.visible = false;
  scene.add(daylightMotes);

  syncShaftUniforms();

  return {
    rnd,
    dustPts,
    dustGeo,
    dustMat,
    starPts,
    starGeo,
    starMat,
    shaft,
    shaftMat,
    daylightBackdrop,
    daylightGeo,
    daylightMat,
    daylightMotes,
    daylightMotesGeo,
    daylightMotesMat,
    syncShaftUniforms,
  };
}

function createButterflyEnvScene(): {
  scene: THREE.Scene;
  dispose: () => void;
} {
  const envScene = new THREE.Scene();
  const panelGeo = new THREE.BoxGeometry(1, 1, 1);
  panelGeo.deleteAttribute("uv");

  const materials: THREE.MeshBasicMaterial[] = [];
  const addPanel = (
    color: THREE.ColorRepresentation,
    intensity: number,
    position: [number, number, number],
    scale: [number, number, number],
  ) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
    });
    materials.push(mat);
    const mesh = new THREE.Mesh(panelGeo, mat);
    mesh.position.set(...position);
    mesh.scale.set(...scale);
    envScene.add(mesh);
  };

  // Key, fill, and back softbox panels for eye/antenna PMREM reflections without PBR shader overhead.
  addPanel(0xe6f4ff, 6.0, [-10, 12, 8], [4, 4, 0.2]);
  addPanel(0x9ec5ff, 3.2, [10, 6, 10], [4.5, 4.5, 0.2]);
  addPanel(0xdff2ff, 4.0, [0, 14, -10], [5, 0.2, 5]);

  return {
    scene: envScene,
    dispose: () => {
      panelGeo.dispose();
      for (const m of materials) m.dispose();
    },
  };
}

export async function mountStartupButterflyEngine(
  options: MountStartupButterflyOptions,
): Promise<StartupButterflyHandle | null> {
  const { canvas, container, mode = "splash", onFirstFrame, onWebGLError } = options;
  const shouldStart = options.shouldStart ?? (() => true);
  const isSceneryOnly = mode === "scenery";
  if (!shouldStart()) return null;
  const isTour = mode === "tour";
  const isAmbient = mode === "ambient" || isSceneryOnly;

  let backdropIntensity = clamp(
    Number.isFinite(options.backdropIntensity) ? options.backdropIntensity! : 1,
    0.25,
    1.6,
  );

  let disposed = false;
  let rafId = 0;

  const wingImagesPromise = isSceneryOnly
    ? null
    : (() => {
        const [wingForeUrl, wingHindUrl] = wingTextureUrls();
        return Promise.all([
          loadCachedWingImage(wingForeUrl),
          loadCachedWingImage(wingHindUrl),
        ]);
      })();
  // Asset loading can outlive a failed or retired renderer mount.
  // Its eventual consumer still observes the original rejection.
  void wingImagesPromise?.catch(() => {});
  if (!isTour && options.theme === "light") preloadMeadowAssets();

  // Do not open a renderer or prefilter the environment for a flight whose
  // required wings have not loaded and whose owner can already have exited.
  let wingImages: [HTMLImageElement, HTMLImageElement] | null = null;
  if (wingImagesPromise) {
    try {
      wingImages = await wingImagesPromise;
    } catch {
      if (shouldStart()) onWebGLError?.();
      return null;
    }
  }
  if (!shouldStart()) return null;

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: isTour,
      powerPreference: isAmbient || isTour ? "low-power" : "high-performance",
    });
    if (isTour) {
      renderer.setClearColor(0x000000, 0);
    }
  } catch {
    onWebGLError?.();
    return null;
  }

  const pr = Math.min(window.devicePixelRatio || 1, isAmbient ? 1.25 : 2);
  // Dark startup runs a full-screen sky shader and several bloom passes.
  // Keep immediate 3D, but don't let CPU rasterization starve the renderer
  // that must also receive workspace data and retire the opening curtain.
  // Accelerated graphics, the tour, and the selected backdrop are unchanged.
  const softwareSplash = mode === "splash" && usesSoftwareWebGL(renderer.getContext());
  renderer.setPixelRatio(pr);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;

  const onContextLost = (event: Event) => {
    event.preventDefault();
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (!disposed) onWebGLError?.();
  };
  canvas.addEventListener("webglcontextlost", onContextLost);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.05, 80);

  const rt = new THREE.WebGLRenderTarget(800, 600, {
    type: THREE.HalfFloatType,
    samples: 0,
  });
  const composer = new EffectComposer(renderer, rt);
  composer.setPixelRatio(pr);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(800, 600),
    0.55,
    0.32,
    0.86,
  );
  composer.addPass(bloom);
  const outputPass = new OutputPass();
  composer.addPass(outputPass);
  const disposeRenderer = () => {
    // EffectComposer owns its two buffers and copy pass, not the added
    // passes. Keeping a retired backdrop's bloom buffers alive competes
    // with the next mode on small GPUs and software renderers.
    outputPass.dispose();
    bloom.dispose();
    composer.dispose();
    renderer.dispose();
    if (!canvas.isConnected) renderer.forceContextLoss();
  };

  if (isSceneryOnly) {
    const {
      dustPts,
      dustGeo,
      dustMat,
      starPts,
      starGeo,
      starMat,
      shaft,
      shaftMat,
      daylightBackdrop,
      daylightGeo,
      daylightMat,
      daylightMotes,
      daylightMotesGeo,
      daylightMotesMat,
      syncShaftUniforms,
    } = createCosmosStarfield(scene, pr);
    daylightBackdrop.visible = false;
    daylightMotes.visible = false;

    const nightSky = createNightSky(scene);
    const flowerMeadow = createSunlitFlowerMeadow(scene, pr, { compact: true });
    const darkBgColor = new THREE.Color(0x000000);
    const lightBgColor = new THREE.Color(0xf3f6fa);
    let activeTheme: "dark" | "light" =
      options.theme === "light" ? "light" : "dark";
    const applyTheme = () => {
      const isLight = activeTheme === "light";
      scene.background = isLight ? lightBgColor : darkBgColor;
      dustPts.visible = !isLight;
      starPts.visible = !isLight;
      shaft.visible = false;
      nightSky.setVisible(!isLight);
      flowerMeadow.setVisible(isLight);
      if (isLight) {
        void flowerMeadow.upgradeTextures();
      }
    };
    applyTheme();

    const finalPosBase = new THREE.Vector3(0, 0.22, 3.25);
    const finalLook = new THREE.Vector3(0, 0.2, 0);
    const camPos = new THREE.Vector3();

    const measureAndResize = () => {
      const rect = container.getBoundingClientRect();
      const vw = Math.max(280, Math.round(rect.width || window.innerWidth || 800));
      const vh = Math.max(280, Math.round(rect.height || window.innerHeight || 600));
      renderer.setSize(vw, vh, false);
      composer.setSize(vw, vh);
      const aspect = vw / Math.max(1, vh);
      nightSky.setAspect(aspect);
      flowerMeadow.setAspect(aspect);
      camera.aspect = aspect;
      camera.fov = aspect >= 1.1 ? 34 : clamp(34 / Math.pow(aspect / 1.1, 0.48), 34, 54);
      camera.clearViewOffset();
      camera.updateProjectionMatrix();
    };
    measureAndResize();

    let firstFrameNotified = false;
    let externalPaused = Boolean(options.paused);
    let windowBlurred = false;
    let singleFrameRafId = 0;
    const minFrameMs = 33;
    let lastNow = performance.now();
    let lastRenderNow = 0;
    let fadeElapsed = 0;
    let worldTime = 4.2;

    const isPaused = () =>
      disposed || document.hidden || externalPaused || windowBlurred;

    const cancelSingleFrame = () => {
      if (singleFrameRafId) {
        window.cancelAnimationFrame(singleFrameRafId);
        singleFrameRafId = 0;
      }
    };

    const drawFrame = (now: number, forceSingleFrame: boolean) => {
      if (!forceSingleFrame && firstFrameNotified && now - lastRenderNow < minFrameMs) {
        rafId = window.requestAnimationFrame(step);
        return;
      }
      lastRenderNow = now;
      const rawDt = Math.min(0.05, Math.max(0.001, (now - lastNow) / 1000));
      lastNow = now;
      fadeElapsed += rawDt;
      worldTime += rawDt * 0.56;

      camPos.copy(finalPosBase);
      camPos.x += Math.sin(worldTime * 0.9) * 0.01;
      camPos.y += Math.sin(worldTime * 1.3 + 1) * 0.007;
      camera.position.copy(camPos);
      camera.lookAt(finalLook);
      camera.updateMatrixWorld();

      syncShaftUniforms();
      if (activeTheme === "light") {
        flowerMeadow.update(
          worldTime,
          camera,
          true,
          resolveLightSceneryBackdropIntensity(backdropIntensity),
        );
        renderer.toneMappingExposure = 0.88 + 0.14 * seg(fadeElapsed, 0.0, 0.65, p3io);
        renderer.render(scene, camera);
      } else {
        const starBoost = Math.pow(backdropIntensity, 0.7);
        shaftMat.uniforms.uTime!.value = worldTime;
        shaftMat.uniforms.uA!.value = 0.028 * sstep(0.05, 1.0, worldTime);
        dustMat.uniforms.uTime!.value = worldTime;
        dustMat.uniforms.uFocus!.value = camera.position.distanceTo(finalLook);
        dustMat.uniforms.uBright!.value = 0.58 * sstep(0, 0.8, worldTime) * starBoost;
        starMat.uniforms.uTime!.value = worldTime;
        starMat.uniforms.uBright!.value = 0.78 * sstep(0.05, 0.8, worldTime) * starBoost;

        bloom.strength = 0.36;
        renderer.toneMappingExposure = 0.16 + 0.7 * seg(fadeElapsed, 0.0, 0.9, p3io);
        nightSky.update(worldTime, camera, true, backdropIntensity);
        composer.render();
      }

      if (!firstFrameNotified && document.hidden) {
        renderer.getContext().flush();
      }

      if (!firstFrameNotified) {
        firstFrameNotified = true;
        try {
          onFirstFrame?.();
        } catch {}
      }
      if (!forceSingleFrame && !isPaused()) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    const step = (now: number) => {
      rafId = 0;
      if (disposed || externalPaused || (firstFrameNotified && isPaused())) return;
      drawFrame(now, false);
    };

    const renderSingleFrame = () => {
      if (disposed || singleFrameRafId) return;
      singleFrameRafId = window.requestAnimationFrame((now) => {
        singleFrameRafId = 0;
        if (disposed) return;
        drawFrame(now, true);
      });
    };
    const ensureFirstFrame = () => {
      if (!firstFrameNotified && !disposed) {
        lastNow = performance.now();
        if (externalPaused) drawFrame(lastNow, true);
        else step(lastNow);
      }
    };
    const kick = () => {
      if (isPaused() || rafId) return;
      lastNow = performance.now();
      rafId = window.requestAnimationFrame(step);
    };
    const syncPlayback = () => {
      if (isPaused()) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        cancelSingleFrame();
        kick();
      }
    };
    const onResize = () => {
      measureAndResize();
      if (!rafId && !isPaused()) kick();
      else if (externalPaused && !disposed) renderSingleFrame();
    };
    const onVisibility = () => syncPlayback();
    const onWindowBlur = () => {
      windowBlurred = true;
      ensureFirstFrame();
      syncPlayback();
    };
    const onWindowFocus = () => {
      windowBlurred = false;
      syncPlayback();
    };

    const ro = new ResizeObserver(onResize);
    ro.observe(container);
    window.addEventListener("resize", onResize, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);

    if (!disposed) {
      if (externalPaused) {
        if (document.hidden) ensureFirstFrame();
        else renderSingleFrame();
      } else if ((document.hidden || windowBlurred) && !firstFrameNotified) {
        ensureFirstFrame();
      } else {
        kick();
      }
    }

    return {
      setPaused(paused: boolean) {
        externalPaused = paused;
        if (paused) {
          if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
          if (!firstFrameNotified && !disposed) {
            if (document.hidden) ensureFirstFrame();
            else renderSingleFrame();
          }
        } else {
          cancelSingleFrame();
          syncPlayback();
        }
      },
      setBackdropIntensity(intensity: number) {
        backdropIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0.25, 1.6);
        if (!isPaused() && !rafId) kick();
        else if (externalPaused && !disposed) renderSingleFrame();
      },
      setTheme(theme: "dark" | "light") {
        activeTheme = theme === "light" ? "light" : "dark";
        applyTheme();
        if (!isPaused() && !rafId) kick();
        else if (externalPaused && !disposed) renderSingleFrame();
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        if (rafId) window.cancelAnimationFrame(rafId);
        cancelSingleFrame();
        ro.disconnect();
        canvas.removeEventListener("webglcontextlost", onContextLost);
        window.removeEventListener("resize", onResize);
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("blur", onWindowBlur);
        window.removeEventListener("focus", onWindowFocus);
        dustGeo.dispose();
        dustMat.dispose();
        starGeo.dispose();
        starMat.dispose();
        shaft.geometry.dispose();
        shaftMat.dispose();
        daylightGeo.dispose();
        daylightMat.dispose();
        daylightMotesGeo.dispose();
        daylightMotesMat.dispose();
        nightSky.dispose();
        flowerMeadow.dispose();
        disposeRenderer();
      },
    };
  }

  const buildWingTexture = (img: HTMLImageElement): THREE.Texture => {
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    return tex;
  };
  const [foreImg, hindImg] = wingImages!;
  const foreTex = buildWingTexture(foreImg);
  const hindTex = buildWingTexture(hindImg);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRig = createButterflyEnvScene();
  // The tiny reflections on the eyes and antennae do not need a 256px
  // cube face on a software CPU. PMREM submission is synchronous.
  const envTarget = pmrem.fromScene(envRig.scene, 0.04, 0.1, 100,
    softwareSplash ? { size: 64 } : undefined);
  const envTex = envTarget.texture;
  envRig.dispose();

  if (disposed || !shouldStart()) {
    canvas.removeEventListener("webglcontextlost", onContextLost);
    foreTex.dispose();
    hindTex.dispose();
    pmrem.dispose();
    envTarget.dispose();
    disposeRenderer();
    return null;
  }

  const N = 360;
  const S = 0.0105;
  const foreA = prep(FORE, N, [46.4, 44]);
  const hindA = prep(HIND, N, [46.4, 51.5]);
  const toW = (x: number, y: number): [number, number] => [
    (x - 48) * S,
    -(y - 50) * S,
  ];

  const wingVS = `
    varying vec2 vUv; varying vec3 vW; varying vec3 vN;
    void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }`;
  const wingFS = `
    float vh(vec2 q){ return fract(sin(dot(q, vec2(127.1, 311.7))) * 43758.5453); }
    float vn(vec2 q){ vec2 i = floor(q), f = fract(q); f = f * f * (3.0 - 2.0 * f); return mix(mix(vh(i), vh(i + vec2(1, 0)), f.x), mix(vh(i + vec2(0, 1)), vh(i + vec2(1, 1)), f.x), f.y); }
    uniform sampler2D map; uniform vec3 uCam; uniform vec3 uLight; uniform vec3 uSheen; uniform float uCyan, uDeco, uGain, uShift, uOpacity;
    varying vec2 vUv; varying vec3 vW; varying vec3 vN;
    void main() {
      vec3 V = normalize(uCam - vW); vec3 N = normalize(vN); if (dot(N, V) < 0.0) N = -N;
      float facing = clamp(dot(N, V), 0.0, 1.0);
      vec3 tx = texture2D(map, vUv).rgb;
      vec2 p = vec2(vUv.x * 96.0, (1.0 - vUv.y) * 96.0); float d = length(p - vec2(47.0, 51.0)) / 46.0;
      float lum = dot(tx, vec3(0.2126, 0.7152, 0.0722));
      float blue = smoothstep(0.02, 0.2, tx.b - tx.r);
      vec3 bl = mix(vec3(0.002, 0.008, 0.07), vec3(0.01, 0.1, 0.56), smoothstep(0.06, 0.42, lum)); bl = mix(bl, vec3(0.06, 0.34, 0.9), smoothstep(0.38, 0.8, lum) * 0.5);
      bl *= mix(0.5, 1.0, smoothstep(0.08, 0.5, d));
      vec3 br = tx * vec3(0.42, 0.36, 0.34);
      vec3 base = mix(br, bl, blue);
      vec3 irid = 0.5 + 0.5 * cos(6.28318 * (vec3(0.58, 0.66, 0.76) + (1.0 - facing) * 0.6 + d * 0.25 + dot(vW, vec3(0.9, 0.55, 0.3)) * 0.9 + uShift));
      float h = fract(sin(dot(floor(vUv * vec2(520.0, 900.0)), vec2(12.9898, 78.233))) * 43758.5453);
      vec3 col = base * mix(vec3(1.0), 0.78 + 0.62 * irid, blue) * (0.94 + 0.1 * h * blue);
      vec3 L = normalize(uLight); vec3 H = normalize(L + V);
      float spec = pow(clamp(dot(N, H), 0.0, 1.0), 42.0);
      float rim = pow(1.0 - facing, 2.5);
      col += spec * vec3(0.75, 0.92, 1.0) * 0.9 + rim * vec3(0.25, 0.55, 1.0) * 0.35;
      vec3 R = reflect(-V, N); float sh = pow(clamp(dot(R, normalize(uSheen)), 0.0, 1.0), 6.0);
      col += sh * vec3(0.02, 0.36, 1.0) * 0.42 * blue * (0.75 + 0.5 * smoothstep(0.1, 0.5, lum));
      float g = fract(sin(dot(floor(vUv * vec2(1100.0, 1900.0)), vec2(91.7, 23.3))) * 51234.17);
      float glint = step(0.9983, g) * pow(1.0 - abs(facing - 0.55 - 0.3 * sin(uShift * 40.0 + g * 20.0)), 8.0) * blue;
      col += glint * vec3(0.8, 0.95, 1.0) * 2.2;
      vec3 cyan = vec3(0.10, 0.50, 0.58) * 1.05 + spec * 0.35;
      float dn = d + (vn(p * 0.22) - 0.5) * 0.16 + (vn(p * 0.9) - 0.5) * 0.05;
      float front = uCyan * 1.35 - 0.12;
      float lit = 1.0 - smoothstep(front - 0.05, front, dn);
      float live = step(0.001, uCyan) * (1.0 - smoothstep(0.8, 1.0, uCyan));
      float edge = exp(-pow((dn - front) / 0.018, 2.0)) * live;
      float lead = exp(-max(dn - front, 0.0) * 18.0) * step(front, dn) * live;
      col = mix(col, cyan, lit) + edge * vec3(0.6, 1.0, 1.0) * 1.5 + lead * vec3(0.05, 0.3, 0.45) * 0.6;
      gl_FragColor = vec4(col * uGain, uOpacity);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`;

  const mkWingMat = (wingTex: THREE.Texture) =>
    new THREE.ShaderMaterial({
      vertexShader: wingVS,
      fragmentShader: wingFS,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: true,
      uniforms: {
        map: { value: wingTex },
        uCam: { value: new THREE.Vector3() },
        uLight: { value: new THREE.Vector3(-0.4, 0.8, 0.6) },
        uSheen: { value: new THREE.Vector3(0, 0.3, 1) },
        uCyan: { value: 0 },
        uDeco: { value: 1 },
        uGain: { value: 1 },
        uShift: { value: 0 },
        uOpacity: { value: 1 },
      },
    });

  const makeWingGeo = (A: Array<[number, number]>) => {
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(A.length * 3);
    const uvs = new Float32Array(A.length * 2);
    const nrm = new Float32Array(A.length * 3);
    const c2: THREE.Vector2[] = [];
    for (let i = 0; i < A.length; i++) {
      const [x, y] = A[i]!;
      const w = toW(x, y);
      const rd = clamp((48 - x) / 44);
      pos[i * 3] = w[0];
      pos[i * 3 + 1] = w[1];
      pos[i * 3 + 2] =
        -0.032 * rd * rd +
        0.006 * Math.sin(Math.PI * clamp((y - 20) / 66));
      uvs[i * 2] = x / 96;
      uvs[i * 2 + 1] = 1 - y / 96;
      nrm[i * 3 + 2] = 1;
      c2.push(new THREE.Vector2(x, y));
    }
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    const faces = THREE.ShapeUtils.triangulateShape(c2, []);
    const idx: number[] = [];
    faces.forEach((f) => idx.push(f[0]!, f[1]!, f[2]!));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  };

  const bfly = new THREE.Group();
  scene.add(bfly);
  const wingMats = [
    mkWingMat(foreTex),
    mkWingMat(hindTex),
    mkWingMat(foreTex),
    mkWingMat(hindTex),
  ];
  const foreGeo = makeWingGeo(foreA);
  const hindGeo = makeWingGeo(hindA);
  const fLMesh = new THREE.Mesh(foreGeo, wingMats[0]);
  const hLMesh = new THREE.Mesh(hindGeo, wingMats[1]);
  const fRMesh = new THREE.Mesh(foreGeo, wingMats[2]);
  const hRMesh = new THREE.Mesh(hindGeo, wingMats[3]);
  hLMesh.renderOrder = 1;
  hRMesh.renderOrder = 1;
  fLMesh.renderOrder = 2;
  fRMesh.renderOrder = 2;

  const pFL = new THREE.Group();
  const pHL = new THREE.Group();
  const pFR = new THREE.Group();
  const pHR = new THREE.Group();
  pFR.scale.x = -1;
  pHR.scale.x = -1;
  pFL.add(fLMesh);
  pHL.add(hLMesh);
  pFR.add(fRMesh);
  pHR.add(hRMesh);
  [pHL, pHR, pFL, pFR].forEach((g) => bfly.add(g));

  const body = new THREE.Group();
  bfly.add(body);
  const furVS = `uniform float uK, uLen; varying vec3 vP; varying vec3 vN; varying vec3 vV;
    void main(){ vec3 p = position + normal * uK * uLen + vec3(0.0, -1.0, 0.0) * uK * uK * uLen * 0.7; vP = position;
      vec4 w = modelMatrix * vec4(p, 1.0); vN = normalize(mat3(modelMatrix) * normal); vV = normalize(cameraPosition - w.xyz); gl_Position = projectionMatrix * viewMatrix * w; }`;
  const furFS = `uniform float uK, uO, uRoot; uniform vec3 uKey; varying vec3 vP; varying vec3 vN; varying vec3 vV;
    float hash(vec3 p){ return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
    void main(){ vec3 c = floor(vP * 1500.0); float n = hash(c); if (uK > 0.0 && n < uK * 0.97) discard; if (hash(c + 7.0) > uO) discard;
      vec3 N = normalize(vN); float lam = clamp(dot(N, normalize(uKey)) * 0.5 + 0.5, 0.0, 1.0); float rim = pow(1.0 - clamp(abs(dot(N, normalize(vV))), 0.0, 1.0), 2.0);
      vec3 col = mix(vec3(0.006, 0.005, 0.004), vec3(0.075, 0.052, 0.036), uK * (0.5 + 0.5 * n)) * (0.25 + 0.95 * lam) + rim * vec3(0.09, 0.075, 0.065) * (0.25 + uK);
      gl_FragColor = vec4(col * uRoot, uO);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
    }`;

  const furMats: THREE.ShaderMaterial[] = [];
  const furry = (
    geo: THREE.BufferGeometry,
    pos: THREE.Vector3,
    scl: THREE.Vector3,
    len: number,
  ) => {
    for (let i = 0; i <= 12; i++) {
      const m = new THREE.ShaderMaterial({
        vertexShader: furVS,
        fragmentShader: furFS,
        transparent: true,
        uniforms: {
          uK: { value: i / 12 },
          uLen: { value: len },
          uO: { value: 1 },
          uRoot: { value: 1 },
          uKey: { value: new THREE.Vector3(-0.4, 0.8, 0.6) },
        },
      });
      furMats.push(m);
      const mesh = new THREE.Mesh(geo, m);
      mesh.position.copy(pos);
      mesh.scale.copy(scl);
      mesh.renderOrder = 3;
      body.add(mesh);
    }
  };
  const thoraxGeo = new THREE.SphereGeometry(1, 28, 20);
  furry(
    thoraxGeo,
    new THREE.Vector3(0, 0.03, 0.007),
    new THREE.Vector3(0.028, 0.05, 0.025),
    0.012,
  );
  const abdGeo = new THREE.LatheGeometry(
    [
      [0, -0.165],
      [0.004, -0.16],
      [0.009, -0.14],
      [0.0135, -0.1],
      [0.0145, -0.06],
      [0.0125, -0.025],
      [0.008, -0.012],
      [0, -0.008],
    ].map(([r, y]) => new THREE.Vector2(r, y)),
    28,
  );
  furry(
    abdGeo,
    new THREE.Vector3(0, 0, 0.005),
    new THREE.Vector3(1, 1, 0.85),
    0.006,
  );
  const headGeo = new THREE.SphereGeometry(0.0135, 20, 14);
  furry(
    headGeo,
    new THREE.Vector3(0, 0.083, 0.008),
    new THREE.Vector3(1, 0.9, 1),
    0.005,
  );

  const eyeMat = new THREE.MeshPhysicalMaterial({
    color: 0x0a0806,
    roughness: 0.25,
    clearcoat: 1,
    envMap: envTex,
    envMapIntensity: 0.6,
    transparent: true,
  });
  const eyeGeo = new THREE.SphereGeometry(0.0075, 16, 12);
  for (const sx of [-1, 1]) {
    const e = new THREE.Mesh(eyeGeo, eyeMat);
    e.position.set(sx * 0.0095, 0.088, 0.011);
    body.add(e);
  }
  const antMat = new THREE.MeshStandardMaterial({
    color: 0x120d0a,
    roughness: 0.6,
    envMap: envTex,
    envMapIntensity: 0.4,
    transparent: true,
  });
  const antGeos: THREE.BufferGeometry[] = [];
  const knobGeo = new THREE.SphereGeometry(0.0042, 12, 8);
  for (const sx of [-1, 1]) {
    const c = new THREE.CubicBezierCurve3(
      new THREE.Vector3(sx * 0.005, 0.094, 0.013),
      new THREE.Vector3(sx * 0.018, 0.18, 0.02),
      new THREE.Vector3(sx * 0.05, 0.27, 0.024),
      new THREE.Vector3(sx * 0.072, 0.33, 0.022),
    );
    const tubeGeo = new THREE.TubeGeometry(c, 40, 0.0016, 6);
    antGeos.push(tubeGeo);
    body.add(new THREE.Mesh(tubeGeo, antMat));
    const k = new THREE.Mesh(knobGeo, antMat);
    k.scale.set(1, 2.2, 1);
    k.position.copy(c.getPoint(0.985));
    k.lookAt(c.getPoint(1).add(c.getTangent(1)));
    k.rotateX(Math.PI / 2);
    body.add(k);
  }

  scene.add(new THREE.HemisphereLight(0x8fb4ff, 0x05060a, 0.6));
  const key = new THREE.DirectionalLight(0xdff2ff, 1.4);
  key.position.set(-2, 3, 3);
  scene.add(key);

  const {
    rnd,
    dustPts,
    dustGeo,
    dustMat,
    starPts,
    starGeo,
    starMat,
    shaft,
    shaftMat,
    daylightBackdrop,
    daylightGeo,
    daylightMat,
    daylightMotes,
    daylightMotesGeo,
    daylightMotesMat,
    syncShaftUniforms,
  } = createCosmosStarfield(scene, pr);
  daylightBackdrop.visible = false;
  daylightMotes.visible = false;
  const nightSky = isTour ? null : createNightSky(scene);
  const flowerMeadow = isTour
    ? null
    : createSunlitFlowerMeadow(scene, pr, { compact: isAmbient });
  // Start directly at F0 - 0.1 so loading screen begins mid-flight instead of a slow macro pause
  const T_START = 1.65;
  const F0 = 1.75;
  const F1 = 4.95;
  const T_SETTLE = 5.5;

  const P0 = new THREE.Vector3(-0.9, -0.35, -1.2);
  const arrivalPath = new THREE.CatmullRomCurve3(
    [
      P0.clone(),
      new THREE.Vector3(-1.55, 0.55, -2.3),
      new THREE.Vector3(0.95, 0.95, -1.7),
      new THREE.Vector3(0.75, -0.15, -0.5),
      new THREE.Vector3(0, 0.2, 0),
    ],
    false,
    "centripetal",
    0.5,
  );
  const flightU = (tv: number) => {
    const x = clamp((tv - F0) / (F1 - F0));
    const y =
      x < 0.86 ? (x * 0.93) / 0.86 : 0.93 + 0.07 * p3o((x - 0.86) / 0.14);
    return lerp(y, p3io(y), 0.35);
  };
  const posAt = (tv: number) =>
    tv <= F0
      ? P0.clone().add(new THREE.Vector3(0, 0.006 * Math.sin(tv * 2.3), 0))
      : arrivalPath.getPointAt(clamp(flightU(tv), 0, 1));

  const sched: Array<[string, number, number]> = [];
  {
    let ts = 1.55;
    const pat = "FFFFGFFGFFFGFFG";
    let idx = 0;
    while (ts < 5.4) {
      const c = pat[idx++ % pat.length]!;
      const d = c === "F" ? 0.24 : 0.34;
      sched.push([c, ts, d]);
      ts += d;
    }
  }
  function wingAngleRaw(tv: number): number {
    if (tv < 1.55) {
      return (
        lerp(0.3, 0.12, seg(tv, 0.0, 1.5, p3io)) + 0.012 * Math.sin(tv * 3.1)
      );
    }
    for (const [c, t0, d] of sched) {
      if (tv >= t0 && tv < t0 + d) {
        const ph = (tv - t0) / d;
        if (c === "F")
          return 0.42 - 0.92 * Math.sin(ph * Math.PI * 2 - Math.PI / 2);
        return lerp(0.35, 0.28, ph);
      }
    }
    return 0.3;
  }
  function wingAngleCore(tv: number): number {
    if (tv > 5.05) {
      return lerp(wingAngleRaw(5.05), 0.2, seg(tv, 5.05, T_SETTLE, p3io));
    }
    return wingAngleRaw(tv);
  }
  function wingAngleOpening(tv: number): number {
    if (tv >= 1.55 && tv < 1.72) {
      return lerp(
        wingAngleRaw(1.549),
        wingAngleCore(tv),
        seg(tv, 1.55, 1.72, p3io),
      );
    }
    return wingAngleCore(tv);
  }

  const arrPollenGeo = new THREE.BufferGeometry();
  const arrA = new Float32Array(260 * 3);
  const arrB = new Float32Array(260 * 4);
  for (let i = 0; i < 260; i++) {
    const tb = F0 + 0.15 + (i / 260) * 3.0;
    const p = posAt(tb);
    arrA.set(
      [
        p.x + (rnd() - 0.5) * 0.18,
        p.y - 0.05 + (rnd() - 0.5) * 0.1,
        p.z + (rnd() - 0.5) * 0.12,
      ],
      i * 3,
    );
    arrB.set([tb, rnd() - 0.5, rnd() - 0.5, rnd()], i * 4);
  }
  arrPollenGeo.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(260 * 3), 3),
  );
  arrPollenGeo.setAttribute("aA", new THREE.BufferAttribute(arrA, 3));
  arrPollenGeo.setAttribute("aB", new THREE.BufferAttribute(arrB, 4));
  const arrPollenMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { uTime: { value: 0 }, uPr: { value: pr } },
    vertexShader: `
      attribute vec3 aA; attribute vec4 aB; uniform float uTime, uPr; varying float vA;
      void main() {
        float age = uTime - aB.x;
        vec3 p = aA + vec3(aB.y * age * 0.12, -0.08 * age - 0.05 * age * age, aB.z * age * 0.1);
        vA = step(0.0, age) * smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.5, 1.6, age));
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_PointSize = max(1.25, uPr) * (2.2 + aB.w * 3.0) * (4.0 / max(-mv.z, 0.3));
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `varying float vA; void main() { float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard; float a = smoothstep(1.0, 0.0, r); gl_FragColor = vec4(vec3(0.75, 0.95, 1.0) * a * vA * 1.6, 1.0); }`,
  });
  const arrPollenPts = new THREE.Points(arrPollenGeo, arrPollenMat);
  arrPollenPts.frustumCulled = false;
  arrPollenPts.renderOrder = 4;
  scene.add(arrPollenPts);

  const MAX_SCROLL_POLLEN = 120;
  const spPos = new Float32Array(MAX_SCROLL_POLLEN * 3);
  const spVel = new Float32Array(MAX_SCROLL_POLLEN * 3);
  const spLife = new Float32Array(MAX_SCROLL_POLLEN);
  const spMax = new Float32Array(MAX_SCROLL_POLLEN);
  const spAlpha = new Float32Array(MAX_SCROLL_POLLEN);
  const spSize = new Float32Array(MAX_SCROLL_POLLEN);
  for (let i = 0; i < MAX_SCROLL_POLLEN; i++) {
    spLife[i] = 99;
    spMax[i] = 1;
  }
  const spGeo = new THREE.BufferGeometry();
  const spPosBuf = new THREE.BufferAttribute(spPos, 3);
  const spAlphaBuf = new THREE.BufferAttribute(spAlpha, 1);
  const spSizeBuf = new THREE.BufferAttribute(spSize, 1);
  spGeo.setAttribute("position", spPosBuf);
  spGeo.setAttribute("aAlpha", spAlphaBuf);
  spGeo.setAttribute("aSize", spSizeBuf);
  const spMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: isTour ? THREE.NormalBlending : THREE.AdditiveBlending,
    uniforms: {
      uPr: { value: pr },
      uTour: { value: isTour ? 1 : 0 },
      uTourColor: {
        value: new THREE.Vector3(
          options.theme === "light" ? 0.14 : 0.45,
          options.theme === "light" ? 0.58 : 0.88,
          options.theme === "light" ? 0.92 : 1.0,
        ),
      },
    },
    vertexShader: `
      attribute float aAlpha; attribute float aSize; uniform float uPr; varying float vA;
      void main() { vA = aAlpha; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = aSize * max(1.25, uPr) * (4.0 / max(-mv.z, 0.3)); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uTour; uniform vec3 uTourColor; varying float vA;
      void main() { if (vA <= 0.005) discard; float r = length(gl_PointCoord - 0.5) * 2.0; if (r > 1.0) discard; float a = smoothstep(1.0, 0.0, r);
        if (uTour > 0.5) { gl_FragColor = vec4(uTourColor, clamp(a * vA * 0.92, 0.0, 0.92)); }
        else { gl_FragColor = vec4(vec3(0.75, 0.95, 1.0) * a * vA * 0.9, 1.0); } }`,
  });
  const spPts = new THREE.Points(spGeo, spMat);
  spPts.frustumCulled = false;
  spPts.renderOrder = 5;
  scene.add(spPts);

  const wingTipL = new THREE.Object3D();
  const wingTipR = new THREE.Object3D();
  wingTipL.position.set(-0.42, 0.24, 0.02);
  wingTipR.position.set(-0.42, 0.24, 0.02);
  pFL.add(wingTipL);
  pFR.add(wingTipR);
  const tipWorld = new THREE.Vector3();
  let spCursor = 0;
  let spAcc = 0;
  const emitScrollPollen = (tip: THREE.Object3D, opacityScale = 1) => {
    tip.getWorldPosition(tipWorld);
    const i = spCursor;
    spCursor = (spCursor + 1) % MAX_SCROLL_POLLEN;
    spPos[i * 3] = tipWorld.x + (Math.random() - 0.5) * 0.1;
    spPos[i * 3 + 1] = tipWorld.y + (Math.random() - 0.5) * 0.08;
    spPos[i * 3 + 2] = tipWorld.z + (Math.random() - 0.5) * 0.08;
    spVel[i * 3] = (Math.random() - 0.5) * 0.14;
    spVel[i * 3 + 1] = -0.06 - Math.random() * 0.1;
    spVel[i * 3 + 2] = (Math.random() - 0.5) * 0.12;
    spLife[i] = 0;
    spMax[i] = 0.72 + Math.random() * 0.68;
    spSize[i] = (2.4 + Math.random() * 2.8) * Math.sqrt(butterflyScale);
    spAlpha[i] = opacityScale;
  };
  const burstPollen = (count: number, scale = 1) => {
    for (let i = 0; i < count; i++) {
      emitScrollPollen(i % 2 === 0 ? wingTipL : wingTipR, scale);
    }
  };

  let vw = 800;
  let vh = 600;
  let stageLeft = 0;
  let stageTop = 0;
  let heroScale = 0.78;
  let fov = 34;
  let skyCenterOffsetY = 0;
  let dMacro = 1.3;
  let dFollow = 2.55;
  let viewOffsetApplied = false;

  const finalPosBase = new THREE.Vector3(0, 0.22, 3.25);
  const finalLook = new THREE.Vector3(0, 0.2, 0);
  const originPerch = new THREE.Vector3(0, 0.2, 0);

  const camProbe = new THREE.PerspectiveCamera(34, 16 / 9, 0.05, 80);
  const probeRay = new THREE.Vector3();
  const screenPxToWorld = (
    px: number,
    py: number,
    worldZ: number,
    out: THREE.Vector3,
  ) => {
    camProbe.fov = fov;
    camProbe.aspect = vw / Math.max(1, vh);
    camProbe.position.copy(finalPosBase);
    camProbe.lookAt(finalLook);
    camProbe.updateProjectionMatrix();
    camProbe.updateMatrixWorld();

    const ndcX = (px / Math.max(1, vw)) * 2 - 1;
    const ndcY = 1 - (py / Math.max(1, vh)) * 2;
    probeRay
      .set(ndcX, ndcY, 0.5)
      .unproject(camProbe)
      .sub(camProbe.position)
      .normalize();
    const hitT = (worldZ - camProbe.position.z) / (probeRay.z || -1);
    return out.copy(camProbe.position).addScaledVector(probeRay, hitT);
  };

  const safeMinWorld = new THREE.Vector3();
  const safeMaxWorld = new THREE.Vector3();
  let composerPixelRatio = pr;

  const measureAndResize = () => {
    const rect = container.getBoundingClientRect();
    vw = Math.max(280, Math.round(rect.width || window.innerWidth || 800));
    vh = Math.max(280, Math.round(rect.height || window.innerHeight || 600));
    stageLeft = rect.left;
    stageTop = rect.top;

    if (softwareSplash) {
      const ratio = Math.min(pr, Math.sqrt(SOFTWARE_SPLASH_PIXEL_BUDGET / (vw * vh)));
      renderer.setDrawingBufferSize(vw, vh, ratio);
      if (composerPixelRatio !== ratio) {
        composerPixelRatio = ratio;
        composer.setPixelRatio(ratio);
      }
      for (const material of [dustMat, starMat, daylightMotesMat, arrPollenMat, spMat])
        material.uniforms.uPr!.value = ratio;
      flowerMeadow?.setPixelRatio(ratio);
    } else {
      renderer.setSize(vw, vh, false);
    }
    composer.setSize(vw, vh);

    const aspect = vw / Math.max(1, vh);
    nightSky?.setAspect(aspect);
    flowerMeadow?.setAspect(aspect);
    fov = aspect >= 1.1 ? 34 : clamp(34 / Math.pow(aspect / 1.1, 0.48), 34, 54);
    camera.aspect = aspect;
    camera.fov = fov;
    camera.clearViewOffset();
    camera.updateProjectionMatrix();
    viewOffsetApplied = false;

    const skyTopPx = 44;
    const skyBottomPx = Math.max(skyTopPx + 220, vh - 96);
    const skyHeightPx = Math.max(220, skyBottomPx - skyTopPx);
    const skyCenterYPx = skyTopPx + skyHeightPx * 0.5;
    skyCenterOffsetY = vh * 0.5 - skyCenterYPx;

    const visWorldH = 2 * 3.25 * Math.tan((fov * Math.PI) / 360);
    const pxPerUnit = vh / Math.max(0.1, visWorldH);
    const maxScaleByH = (skyHeightPx * 0.68) / (0.68 * pxPerUnit);
    const maxScaleByW = (vw * 0.64) / (0.98 * pxPerUnit);
    const maxScaleCap = vw < 640 ? 0.86 : 1.0;
    heroScale = clamp(
      Math.min(maxScaleCap, maxScaleByH, maxScaleByW),
      0.48,
      maxScaleCap,
    );

    const halfBflyPxH = 0.34 * heroScale * pxPerUnit;
    const idealSettledY = Math.min(vh * 0.44, skyTopPx + skyHeightPx * 0.5);
    const minSettledY = skyTopPx + halfBflyPxH + 12;
    const maxSettledY = Math.max(minSettledY, skyBottomPx - halfBflyPxH - 16);
    const settledCenterYPx = clamp(idealSettledY, minSettledY, maxSettledY);
    screenPxToWorld(vw * 0.5, settledCenterYPx, 0, originPerch);

    const tanHalf = Math.tan((fov * Math.PI) / 360);
    const skyRatio = Math.max(0.35, skyHeightPx / Math.max(1, vh));
    dMacro = clamp(
      (0.22 * heroScale) / Math.max(0.08, tanHalf * skyRatio),
      1.08,
      1.42,
    );
    dFollow = clamp(
      (0.45 * heroScale) / Math.max(0.08, tanHalf * skyRatio),
      2.2,
      2.75,
    );
  };
  measureAndResize();

  let firstFrameNotified = false;
  let externalPaused = isAmbient ? Boolean(options.paused) : false;
  let windowBlurred = false;
  let singleFrameRafId = 0;
  const minFrameMs = softwareSplash ? 100 : isAmbient ? 33 : 0;
  let lastNow = performance.now();
  let lastRenderNow = 0;
  let fadeElapsed = 0;
  let t = isAmbient || isTour ? T_SETTLE : T_START;
  let worldTime = isAmbient || isTour ? 4.2 : 0.4;
  let energy = 0;
  let flapClock = 0;
  let wasFlying = false;
  let relandTimer = 0;
  let perchCycleT = 0;
  let shyCooldown = 0;

  const isPaused = () =>
    disposed ||
    document.hidden ||
    externalPaused ||
    (isAmbient && windowBlurred);

  const cancelSingleFrame = () => {
    if (singleFrameRafId) {
      window.cancelAnimationFrame(singleFrameRafId);
      singleFrameRafId = 0;
    }
  };

  const compPos = new THREE.Vector3().copy(originPerch);
  const compVel = new THREE.Vector3();
  const goalWorld = new THREE.Vector3().copy(originPerch);
  const goalWithWander = new THREE.Vector3();
  const compQuat = new THREE.Quaternion();
  {
    const mInit = new THREE.Matrix4().lookAt(
      finalPosBase,
      originPerch,
      new THREE.Vector3(0, 1, 0),
    );
    compQuat.setFromRotationMatrix(mInit);
  }
  const darkBgColor = new THREE.Color(0x000000);
  const lightBgColor = new THREE.Color(0xf3f6fa);
  let activeTheme: "dark" | "light" =
    options.theme === "light" ? "light" : "dark";
  const applyTheme = () => {
    if (isTour) {
      const isLight = activeTheme === "light";
      scene.background = null;
      dustPts.visible = false;
      starPts.visible = false;
      shaft.visible = false;
      spPts.visible = true;
      arrPollenPts.visible = false;
      nightSky?.setVisible(false);
      flowerMeadow?.setVisible(false);
      (spMat.uniforms.uTourColor!.value as THREE.Vector3).set(
        isLight ? 0.14 : 0.45,
        isLight ? 0.58 : 0.88,
        isLight ? 0.92 : 1.0,
      );
      return;
    }
    const isLight = activeTheme === "light";
    scene.background = isLight ? lightBgColor : darkBgColor;
    dustPts.visible = !isLight;
    starPts.visible = !isLight;
    shaft.visible = false;
    spPts.visible = !isLight;
    arrPollenPts.visible = false;
    nightSky?.setVisible(!isLight);
    flowerMeadow?.setVisible(isLight);
    if (isLight && flowerMeadow) {
      void flowerMeadow.upgradeTextures();
    }
  };
  applyTheme();

  let butterflyScale = isTour
    ? clamp(
        Number.isFinite(options.butterflyScale)
          ? options.butterflyScale!
          : 0.23,
        0.18,
        1.6,
      )
    : isAmbient
      ? clamp(
          Number.isFinite(options.butterflyScale) ? options.butterflyScale! : 1,
          0.35,
          1.6,
        )
      : 1;
  let compScale = heroScale * butterflyScale;

  const tourEndWorld = new THREE.Vector3();
  const tourDelta = new THREE.Vector3();
  const tourInstVel = new THREE.Vector3();
  const tourTargetQuat = new THREE.Quaternion();
  const axisX = new THREE.Vector3(1, 0, 0);
  const axisY = new THREE.Vector3(0, 1, 0);
  const axisZ = new THREE.Vector3(0, 0, 1);

  const tourFlight = {
    curve: null as THREE.CubicBezierCurve3 | null,
    duration: 1.0,
    elapsed: 0,
    active: false,
    distance: 0,
    isShortHop: false,
    targetPx: {
      x:
        typeof options.initialTourTarget?.x === "number" &&
        Number.isFinite(options.initialTourTarget.x)
          ? options.initialTourTarget.x
          : vw * 0.5,
      y:
        typeof options.initialTourTarget?.y === "number" &&
        Number.isFinite(options.initialTourTarget.y)
          ? options.initialTourTarget.y
          : vh * 0.42,
    },
    perchTilt:
      typeof options.initialTourTarget?.perchTilt === "number" &&
      Number.isFinite(options.initialTourTarget.perchTilt)
        ? options.initialTourTarget.perchTilt
        : 0.28,
    sideSign: 1,
    legCount: 0,
    prevPos: new THREE.Vector3(),
    smoothVel: new THREE.Vector3(),
  };

  const startTourFlight = (
    fromWorld: THREE.Vector3,
    targetX: number,
    targetY: number,
    perchTilt: number,
    isEntry = false,
  ) => {
    const wasActive = tourFlight.active;
    tourFlight.targetPx = { x: targetX, y: targetY };
    tourFlight.perchTilt = perchTilt;
    screenPxToWorld(targetX, targetY, 0.24, tourEndWorld);
    tourDelta.copy(tourEndWorld).sub(fromWorld);
    const dist = tourDelta.length();
    const isShortHop = !isEntry && dist < 0.38;
    tourFlight.distance = dist;
    tourFlight.isShortHop = isShortHop;

    const sideSign =
      Math.abs(tourDelta.x) > 0.1
        ? tourDelta.x >= 0
          ? 1
          : -1
        : tourFlight.legCount % 2 === 0
          ? 1
          : -1;
    tourFlight.sideSign = sideSign;
    tourFlight.legCount += 1;

    const p0 = fromWorld.clone();
    const p3 = tourEndWorld.clone();

    const safeMarginX = 64;
    const safeMinY = 64;
    const safeMaxY = Math.max(safeMinY + 40, vh - 64);
    screenPxToWorld(safeMarginX, safeMaxY, 0.35, safeMinWorld);
    screenPxToWorld(vw - safeMarginX, safeMinY, 0.35, safeMaxWorld);
    const clampCtrl = (v: THREE.Vector3) => {
      v.x = clamp(v.x, safeMinWorld.x, safeMaxWorld.x);
      v.y = clamp(v.y, safeMinWorld.y, safeMaxWorld.y);
      return v;
    };

    let c1: THREE.Vector3;
    let c2: THREE.Vector3;

    if (isShortHop) {
      tourFlight.duration = clamp(0.56 + dist * 0.65, 0.56, 0.78);
      const lift = clamp(dist * 0.32, 0.035, 0.095);
      const zArc = clamp(dist * 0.42, 0.05, 0.14);
      c1 = p0
        .clone()
        .lerp(p3, 0.33)
        .add(new THREE.Vector3(0, lift, zArc));
      c2 = p0
        .clone()
        .lerp(p3, 0.68)
        .add(new THREE.Vector3(0, lift * 0.85, zArc * 0.75));
    } else {
      tourFlight.duration = isEntry
        ? clamp(0.88 + dist * 0.35, 0.92, 1.25)
        : clamp(0.78 + dist * 0.44, 0.88, 1.48);
      const xyLen = Math.hypot(tourDelta.x, tourDelta.y) || 1;
      const perpX = -tourDelta.y / xyLen;
      const perpY = tourDelta.x / xyLen;
      const midX = (p0.x + p3.x) * 0.5;
      const midY = (p0.y + p3.y) * 0.5;
      const bowSign =
        perpX * -midX + perpY * (0.05 - midY) >= 0 ? 1 : -1;
      const bow =
        (isEntry
          ? clamp(dist * 0.09, 0.04, 0.14)
          : clamp(dist * 0.13, 0.05, 0.22)) * bowSign;
      const zArc = clamp(0.14 + dist * 0.18, 0.16, 0.44);
      c1 = p0
        .clone()
        .lerp(p3, 0.3)
        .add(
          new THREE.Vector3(
            perpX * bow * 0.95,
            perpY * bow * 0.95 + 0.035,
            zArc * 0.85,
          ),
        );
      c2 = p0
        .clone()
        .lerp(p3, 0.72)
        .add(
          new THREE.Vector3(
            perpX * bow * 0.55,
            perpY * bow * 0.55 + 0.025,
            zArc * 0.55,
          ),
        );
      if (!isEntry && wasActive) {
        c1.addScaledVector(tourFlight.smoothVel, 0.08);
      }
    }

    clampCtrl(c1);
    clampCtrl(c2);

    tourFlight.curve = new THREE.CubicBezierCurve3(p0, c1, c2, p3);
    tourFlight.prevPos.copy(p0);
    if (!wasActive) {
      tourFlight.smoothVel.copy(c1).sub(p0).multiplyScalar(1.2);
    }
    tourFlight.elapsed = 0;
    tourFlight.active = true;
    relandTimer = 0;
    wasFlying = true;
    burstPollen(isShortHop ? 5 : 9, 0.85);
  };

  if (isTour) {
    const initX = clamp(tourFlight.targetPx.x, 48, Math.max(48, vw - 48));
    const initY = clamp(tourFlight.targetPx.y, 48, Math.max(48, vh - 48));
    const startX = clamp(
      initX + (initX < vw * 0.5 ? 210 : -210),
      120,
      Math.max(120, vw - 120),
    );
    const startY = clamp(initY + 115, 130, Math.max(130, vh - 120));
    screenPxToWorld(startX, startY, 0.52, compPos);
    startTourFlight(compPos, initX, initY, tourFlight.perchTilt, true);
    const vx0 = clamp(tourFlight.smoothVel.x, -1.2, 1.2);
    const initBank = clamp(-vx0 * 0.38, -0.52, 0.52);
    const initYaw = clamp(vx0 * 0.34, -0.38, 0.38);
    const mInitFlight = new THREE.Matrix4().lookAt(
      finalPosBase,
      compPos,
      new THREE.Vector3(0, 1, 0),
    );
    compQuat
      .setFromRotationMatrix(mInitFlight)
      .multiply(new THREE.Quaternion().setFromAxisAngle(axisZ, initBank))
      .multiply(new THREE.Quaternion().setFromAxisAngle(axisY, initYaw))
      .multiply(new THREE.Quaternion().setFromAxisAngle(axisX, 0.28));
  }

  const pointer = {
    x: 0,
    y: 0,
    tx: 0,
    ty: 0,
    clientX: -9999,
    clientY: -9999,
  };
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const toGoal = new THREE.Vector3();
  const acc = new THREE.Vector3();
  const projVec = new THREE.Vector3();
  const qLook = new THREE.Quaternion();
  const qRoll = new THREE.Quaternion();
  const qPitch = new THREE.Quaternion();
  const qYaw = new THREE.Quaternion();
  const qFlight = new THREE.Quaternion();
  const qPerch = new THREE.Quaternion();
  const qRest = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(0.22, 0.12, 0.32),
  );
  const m4 = new THREE.Matrix4();
  const perchEuler = new THREE.Euler();

  const drawFrame = (now: number, forceSingleFrame: boolean) => {
    if (!forceSingleFrame && firstFrameNotified && now - lastRenderNow < minFrameMs) {
      rafId = window.requestAnimationFrame(step);
      return;
    }
    lastRenderNow = now;

    const rawDt = Math.min(softwareSplash ? 0.14 : 0.05, Math.max(0.001, (now - lastNow) / 1000));
    lastNow = now;
    fadeElapsed += rawDt;
    const dt = rawDt * (isAmbient ? 0.56 : 1);
    worldTime += dt;
    shyCooldown = Math.max(0, shyCooldown - dt);

    pointer.x += (pointer.tx - pointer.x) * (1 - Math.exp(-dt * 5));
    pointer.y += (pointer.ty - pointer.y) * (1 - Math.exp(-dt * 5));

    let a = 0.2;
    let ah = 0.19;
    let emitRate = 0;

    const finalPos = tmpB.copy(finalPosBase);
    finalPos.x += Math.sin(worldTime * 0.9) * 0.01;
    finalPos.y += Math.sin(worldTime * 1.3 + 1) * 0.007;

    if (t < T_SETTLE) {
      t = Math.min(T_SETTLE, t + dt);

      const fp = posAt(t);
      const u = clamp(flightU(t), 0, 1);
      const aRaw = wingAngleOpening(t);
      const ahRaw = wingAngleOpening(t - 0.035) * 0.92;
      const bob =
        t > F0 && t < 5.05
          ? Math.sin(aRaw * 2.2) * 0.02 * (1 - seg(t, 4.75, 5.05, p3io))
          : 0;
      bfly.position.copy(fp);
      bfly.position.y += bob;

      const macroPosRaw = P0.clone().add(
        new THREE.Vector3(
          lerp(-0.5, -0.33, seg(t, 0, 1.7, p3io)),
          lerp(0.2, 0.1, seg(t, 0, 1.7, p3io)),
          lerp(0.3, 0.46, seg(t, 0, 1.7, p3io)),
        ),
      );
      const macroLookRaw = P0.clone().add(
        new THREE.Vector3(
          lerp(-0.44, -0.28, seg(t, 0, 1.7, p3io)),
          lerp(0.17, 0.08, seg(t, 0, 1.7, p3io)),
          0.02,
        ),
      );
      const macroLook = macroLookRaw.clone().lerp(P0, 0.25);
      tmpA.copy(macroPosRaw).sub(macroLookRaw).normalize();
      const macroPos = macroLook
        .clone()
        .addScaledVector(tmpA, lerp(dMacro, dMacro * 1.18, seg(t, 0, 1.7, p3io)));

      tmpA.set(0.22, 0.08, 1.55).normalize();
      const followPos = fp.clone().addScaledVector(tmpA, dFollow);

      const kPull = seg(t, 1.65, 2.75, expoO);
      const kFinal = seg(t, 2.6, 5.5, p3io);
      const camPos = macroPos
        .clone()
        .lerp(followPos, kPull)
        .lerp(finalPosBase, kFinal);
      const camLook = macroLook.clone().lerp(fp, kPull).lerp(finalLook, kFinal);
      camPos.x += Math.sin(t * 0.9) * 0.01;
      camPos.y += Math.sin(t * 1.3 + 1) * 0.007;
      camera.position.copy(camPos);
      camera.lookAt(camLook);

      const kLand = seg(t, 3.8, 5.35, p3io);
      const worldShiftY = (originPerch.y - 0.2) * kLand;
      bfly.position.y += worldShiftY;
      arrPollenPts.position.y = worldShiftY;

      const activeOffsetY = lerp(skyCenterOffsetY, 0, kLand);
      if (Math.abs(activeOffsetY) > 0.25) {
        camera.setViewOffset(vw, vh, 0, activeOffsetY, vw, vh);
        camera.updateProjectionMatrix();
        viewOffsetApplied = true;
      } else if (viewOffsetApplied) {
        camera.clearViewOffset();
        camera.updateProjectionMatrix();
        viewOffsetApplied = false;
      }
      camera.updateMatrixWorld();

      m4.lookAt(camera.position, bfly.position, camera.up);
      qLook.setFromRotationMatrix(m4);
      const p0 = fp.clone().project(camera);
      const p1 = arrivalPath.getPointAt(Math.min(1, u + 0.01)).project(camera);
      let roll = Math.atan2(p1.y - p0.y, (p1.x - p0.x) * 1.78) - Math.PI / 2;
      roll = ((roll + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      roll = clamp(roll, -0.75, 0.75) * (1 - seg(t, 4.0, 4.9, p3io));
      qRoll.setFromAxisAngle(new THREE.Vector3(0, 0, 1), roll);
      qPitch.setFromAxisAngle(
        new THREE.Vector3(1, 0, 0),
        lerp(0.42, 0.0, seg(t, 3.6, 5.0, p3io)),
      );
      qFlight.copy(qLook).multiply(qRoll).multiply(qPitch);
      bfly.quaternion
        .copy(qRest)
        .slerp(qFlight, seg(t, 1.7, 2.4, p3io));
      bfly.scale.setScalar(heroScale);

      a = aRaw;
      ah = ahRaw;

      if (t >= T_SETTLE) {
        compPos.copy(originPerch);
        compVel.set(0, 0, 0);
        compQuat.copy(bfly.quaternion);
        compScale = heroScale;
        perchCycleT = 0;
      }
    } else if (isTour) {
      if (viewOffsetApplied) {
        camera.clearViewOffset();
        camera.updateProjectionMatrix();
        viewOffsetApplied = false;
      }
      camera.position.copy(finalPosBase);
      camera.lookAt(finalLook);
      camera.updateMatrixWorld();

      if (tourFlight.active && tourFlight.curve) {
        tourFlight.elapsed += dt;
        const p = clamp(
          tourFlight.elapsed / Math.max(0.1, tourFlight.duration),
          0,
          1,
        );
        const u = clamp(lerp(p3io(p), 1 - Math.pow(1 - p, 2.15), 0.35), 0, 1);
        tourFlight.curve.getPoint(u, tmpA);

        const flapRate = tourFlight.isShortHop
          ? lerp(1.38, 1.05, p)
          : p < 0.22
            ? 1.44
            : p < 0.76
              ? 1.12
              : lerp(1.28, 0.92, seg(p, 0.76, 1.0));
        flapClock += dt * flapRate;
        const aFly = evalCompFlap(flapClock);
        const ahFly = evalCompFlap(flapClock - 0.036) * 0.92;
        const brakeMix = seg(p, 0.82, 1.0, p3io);
        a = lerp(aFly, 0.42, brakeMix);
        ah = lerp(ahFly, 0.38, brakeMix);

        const airborne = Math.sin(p * Math.PI);
        const bobScale = tourFlight.isShortHop ? 0.014 : 0.026;
        const liftBob = -Math.sin(a * 1.7) * bobScale * airborne;
        const driftScale = tourFlight.isShortHop ? 0.003 : 0.009;
        compPos.set(
          tmpA.x +
            Math.sin(worldTime * 4.8 + tourFlight.sideSign) *
              driftScale *
              airborne,
          tmpA.y +
            liftBob +
            Math.cos(worldTime * 3.9) * driftScale * 0.7 * airborne,
          tmpA.z + Math.sin(a * 1.7) * (bobScale * 0.45) * airborne,
        );

        tourInstVel
          .copy(compPos)
          .sub(tourFlight.prevPos)
          .divideScalar(Math.max(0.004, dt));
        const instLen = tourInstVel.length();
        if (instLen > 3.5) {
          tourInstVel.multiplyScalar(3.5 / instLen);
        }
        tourFlight.smoothVel.lerp(tourInstVel, 1 - Math.exp(-dt * 10));
        tourFlight.prevPos.copy(compPos);

        const vx = tourFlight.smoothVel.x;
        const vy = tourFlight.smoothVel.y;
        const vz = tourFlight.smoothVel.z;
        const rawBank =
          -vx * (tourFlight.isShortHop ? 0.36 : 0.44) -
          Math.sign(vx || tourFlight.sideSign) * Math.max(0, -vy) * 0.14;
        const bank = clamp(
          rawBank,
          tourFlight.isShortHop ? -0.42 : -0.74,
          tourFlight.isShortHop ? 0.42 : 0.74,
        );
        const flyYaw = clamp(vx * 0.38, -0.44, 0.44);
        const flyPitch = clamp(
          0.24 +
            vy * 0.22 -
            vz * 0.14 +
            Math.cos(a * 1.6) * 0.07 * airborne,
          0.04,
          0.54,
        );

        m4.lookAt(camera.position, compPos, camera.up);
        qLook.setFromRotationMatrix(m4);
        qRoll.setFromAxisAngle(axisZ, bank);
        qYaw.setFromAxisAngle(axisY, flyYaw);
        qPitch.setFromAxisAngle(axisX, flyPitch);
        qFlight.copy(qLook).multiply(qRoll).multiply(qYaw).multiply(qPitch);

        perchEuler.set(
          0.16,
          tourFlight.perchTilt * 0.42,
          tourFlight.perchTilt,
          "YXZ",
        );
        qRoll.setFromEuler(perchEuler);
        qPerch.copy(qLook).multiply(qRoll);

        tourTargetQuat
          .copy(qFlight)
          .slerp(qPerch, seg(p, 0.68, 1.0, p3io));
        compQuat.slerp(tourTargetQuat, 1 - Math.exp(-dt * 9.5));

        emitRate =
          (tourFlight.isShortHop ? 8 : 18) *
          airborne *
          (1 - brakeMix * 0.75);
        if (p >= 1) {
          tourFlight.active = false;
          tourFlight.smoothVel.set(0, 0, 0);
          relandTimer = 0.82;
          perchCycleT = 0;
          wasFlying = false;
        }
      } else {
        screenPxToWorld(
          tourFlight.targetPx.x,
          tourFlight.targetPx.y,
          0.24,
          goalWorld,
        );
        goalWithWander.set(
          goalWorld.x + Math.sin(worldTime * 1.2) * 0.004,
          goalWorld.y + Math.cos(worldTime * 1.55) * 0.005,
          goalWorld.z,
        );
        compPos.lerp(goalWithWander, 1 - Math.exp(-dt * 8.0));

        perchCycleT += dt;
        let aPerch = perchWingAngle(perchCycleT);
        let ahPerch = perchWingAngle(perchCycleT - 0.07) * 0.92;
        if (relandTimer > 0) {
          relandTimer = Math.max(0, relandTimer - dt);
          const kr = 1 - relandTimer / 0.82;
          if (kr < 0.38) {
            const kf = p3io(kr / 0.38);
            aPerch = lerp(0.44, 1.04, kf);
            ahPerch = lerp(0.4, 0.96, kf);
          } else if (kr < 0.58) {
            aPerch = 1.04;
            ahPerch = 0.96;
          } else {
            const ko = p3io((kr - 0.58) / 0.42);
            aPerch = lerp(1.04, perchWingAngle(perchCycleT), ko);
            ahPerch = lerp(0.96, perchWingAngle(perchCycleT - 0.07) * 0.92, ko);
          }
        }
        a = aPerch;
        ah = ahPerch;

        m4.lookAt(camera.position, compPos, camera.up);
        qLook.setFromRotationMatrix(m4);
        perchEuler.set(
          0.16 +
            0.03 * Math.cos((perchCycleT / 6.4) * Math.PI * 2) +
            pointer.y * 0.025,
          tourFlight.perchTilt * 0.42 +
            0.04 * Math.sin((perchCycleT / 6.4) * Math.PI * 2) +
            pointer.x * 0.035,
          tourFlight.perchTilt,
          "YXZ",
        );
        qRoll.setFromEuler(perchEuler);
        qPerch.copy(qLook).multiply(qRoll);
        compQuat.slerp(qPerch, 1 - Math.exp(-dt * 6.5));
        emitRate = 0;
      }

      const marginX = 48;
      const minY = 48;
      const maxY = Math.max(minY + 40, vh - 48);
      screenPxToWorld(marginX, maxY, compPos.z, safeMinWorld);
      screenPxToWorld(vw - marginX, minY, compPos.z, safeMaxWorld);
      compPos.x = clamp(compPos.x, safeMinWorld.x, safeMaxWorld.x);
      compPos.y = clamp(compPos.y, safeMinWorld.y, safeMaxWorld.y);

      bfly.position.copy(compPos);
      const targetScale = heroScale * butterflyScale;
      compScale += (targetScale - compScale) * (1 - Math.exp(-dt * 8.5));
      bfly.scale.setScalar(compScale);
      bfly.quaternion.copy(compQuat);
    } else {
      if (viewOffsetApplied) {
        camera.clearViewOffset();
        camera.updateProjectionMatrix();
        viewOffsetApplied = false;
      }
      camera.position.copy(finalPos);
      camera.lookAt(finalLook);
      camera.updateMatrixWorld();

      // Gentle alive fullscreen figure-8 orbit
      const orbitTime = Math.max(0, worldTime - 4.0);
      const orbitRate = isAmbient ? 0.24 : 0.42;
      const orbitAmpX = isAmbient ? 1.18 : 0.72;
      const orbitAmpY = isAmbient ? 0.42 : 0.26;
      const orbitAmpZ = isAmbient ? 0.26 : 0.18;
      goalWorld.set(
        originPerch.x + Math.sin(orbitTime * orbitRate) * orbitAmpX,
        originPerch.y + Math.sin(orbitTime * orbitRate * 2) * orbitAmpY,
        originPerch.z + Math.cos(orbitTime * orbitRate) * orbitAmpZ,
      );

      const wanderX =
        Math.sin(worldTime * 0.82) * 0.055 +
        Math.sin(worldTime * 1.85) * 0.02;
      const wanderY = Math.cos(worldTime * 1.07) * 0.04;
      const wanderZ = Math.sin(worldTime * 0.64) * 0.045;
      goalWithWander.set(
        goalWorld.x + wanderX,
        goalWorld.y + wanderY,
        goalWorld.z + wanderZ,
      );

      toGoal.copy(goalWithWander).sub(compPos);
      const dist = toGoal.length();
      acc.copy(toGoal).multiplyScalar(isTour ? 7.6 : 5.2);

      if (dist > 0.16) {
        const xyLen = Math.hypot(toGoal.x, toGoal.y) || 1;
        const perpX = (-toGoal.y / xyLen) * Math.min(isTour ? 2.2 : 2.1, dist * 1.65);
        const perpY = (toGoal.x / xyLen) * Math.min(isTour ? 2.2 : 2.1, dist * 1.65);
        acc.x += perpX;
        acc.y += perpY;
        acc.z += Math.sin(clamp(dist / 1.6, 0, 1) * Math.PI) * 1.25;
      }

      compVel.addScaledVector(acc, dt);
      compVel.multiplyScalar(Math.exp(-dt * (isTour ? 3.8 : 3.45)));
      let speed = compVel.length();
      if (speed > 3.15) {
        compVel.multiplyScalar(3.15 / speed);
        speed = 3.15;
      }
      compPos.addScaledVector(compVel, dt);

      const marginX = isTour ? 64 : vw >= 640 ? 96 : 64;
      const minY = isTour ? 64 : 64;
      const maxY = isTour ? Math.max(minY + 40, vh - 64) : Math.max(minY + 40, vh - 96);
      screenPxToWorld(marginX, maxY, compPos.z, safeMinWorld);
      screenPxToWorld(vw - marginX, minY, compPos.z, safeMaxWorld);
      if (compPos.x < safeMinWorld.x) {
        compPos.x = safeMinWorld.x;
        if (compVel.x < 0) compVel.x *= -0.15;
      } else if (compPos.x > safeMaxWorld.x) {
        compPos.x = safeMaxWorld.x;
        if (compVel.x > 0) compVel.x *= -0.15;
      }
      if (compPos.y < safeMinWorld.y) {
        compPos.y = safeMinWorld.y;
        if (compVel.y < 0) compVel.y *= -0.15;
      } else if (compPos.y > safeMaxWorld.y) {
        compPos.y = safeMaxWorld.y;
        if (compVel.y > 0) compVel.y *= -0.15;
      }
      energy *= Math.exp(-dt * 1.35);

      projVec.copy(compPos).project(camera);
      const bxPx = (projVec.x * 0.5 + 0.5) * vw;
      const byPx = (0.5 - projVec.y * 0.5) * vh;
      const localPointerX = pointer.clientX - stageLeft;
      const localPointerY = pointer.clientY - stageTop;
      if (!isAmbient && !isTour && speed < 0.25 && shyCooldown <= 0 && pointer.clientX > -900) {
        const dMouse = Math.hypot(localPointerX - bxPx, localPointerY - byPx);
        if (dMouse < 105) {
          const awaySign = localPointerX >= bxPx ? -1 : 1;
          compVel.x += awaySign * 0.65;
          compVel.y += 0.48;
          energy = 0.9;
          shyCooldown = 1.6;
          burstPollen(6, 1);
        }
      }

      const flightMix = clamp(speed / 0.85 + energy * 0.75, 0, 1);

      if (speed > 0.32) {
        wasFlying = true;
      } else if (wasFlying && speed < 0.2 && dist < 0.28) {
        wasFlying = false;
        relandTimer = 0.76;
        perchCycleT = 0;
      }

      flapClock += dt * lerp(0.95, 1.32, flightMix);
      const aFly = evalCompFlap(flapClock);
      const ahFly = evalCompFlap(flapClock - 0.038) * 0.92;

      perchCycleT += dt;
      let aPerch = perchWingAngle(perchCycleT);
      let ahPerch = perchWingAngle(perchCycleT - 0.07) * 0.92;

      if (relandTimer > 0) {
        relandTimer = Math.max(0, relandTimer - dt);
        const kr = 1 - relandTimer / 0.76;
        if (kr < 0.38) {
          const kf = p3io(kr / 0.38);
          aPerch = lerp(0.36, 1.04, kf);
          ahPerch = lerp(0.33, 0.96, kf);
        } else if (kr < 0.58) {
          aPerch = 1.04;
          ahPerch = 0.96;
        } else {
          const ko = p3io((kr - 0.58) / 0.42);
          aPerch = lerp(1.04, perchWingAngle(perchCycleT), ko);
          ahPerch = lerp(0.96, perchWingAngle(perchCycleT - 0.07) * 0.92, ko);
        }
      }

      a = lerp(aPerch, aFly, flightMix);
      ah = lerp(ahPerch, ahFly, flightMix);

      bfly.position.copy(compPos);
      bfly.position.y += lerp(
        -0.01 * Math.max(0, (aPerch - 0.22) / 0.86),
        Math.sin(a * 2.0) * 0.015,
        flightMix,
      );

      const targetScale = heroScale * butterflyScale;
      compScale += (targetScale - compScale) * (1 - Math.exp(-dt * 8.5));
      bfly.scale.setScalar(compScale);

      m4.lookAt(camera.position, bfly.position, camera.up);
      qLook.setFromRotationMatrix(m4);
      const bank = clamp(-compVel.x * 0.38, -0.62, 0.62);
      const climbPitch = clamp(0.2 + compVel.y * 0.14, -0.06, 0.46);
      const flyYaw = clamp(compVel.x * 0.18, -0.28, 0.28);
      qRoll.setFromAxisAngle(new THREE.Vector3(0, 0, 1), bank);
      qPitch.setFromAxisAngle(new THREE.Vector3(1, 0, 0), climbPitch);
      qYaw.setFromAxisAngle(new THREE.Vector3(0, 1, 0), flyYaw);
      qFlight.copy(qLook).multiply(qRoll).multiply(qYaw).multiply(qPitch);

      const breathPitch = 0.025 * Math.cos((perchCycleT / 6.4) * Math.PI * 2);
      const breathYaw = 0.03 * Math.sin((perchCycleT / 6.4) * Math.PI * 2);
      perchEuler.set(
        breathPitch + pointer.y * 0.035,
        breathYaw + pointer.x * 0.045,
        -pointer.x * 0.02,
        "YXZ",
      );
      qRoll.setFromEuler(perchEuler);
      qPerch.copy(qLook).multiply(qRoll);

      const targetQuat = qPerch
        .clone()
        .slerp(qFlight, clamp(flightMix * 1.15, 0, 1));
      compQuat.slerp(targetQuat, 1 - Math.exp(-dt * 6.5));
      bfly.quaternion.copy(compQuat);

      if (flightMix > 0.28) {
        const wingSpeedScale = clamp(
          Math.abs(a - lerp(aPerch, evalCompFlap(flapClock - 0.02), flightMix)) *
            18 +
            0.35,
          0.35,
          1.3,
        );
        emitRate = lerp(8, 34, flightMix) * wingSpeedScale;
      }
    }

    pFL.rotation.y = a;
    pFR.rotation.y = -a;
    pHL.rotation.y = ah;
    pHR.rotation.y = -ah;
    pFL.rotation.z = -0.05 * a;
    pFR.rotation.z = 0.05 * a;

    const isLightScene = !isTour && activeTheme === "light";
    for (const w of wingMats) {
      w.uniforms.uCam!.value.copy(camera.position);
      w.uniforms.uCyan!.value = 0;
      w.uniforms.uDeco!.value = 1;
      w.uniforms.uLight!.value.set(
        -0.5 + 0.9 * Math.sin(worldTime * 0.7),
        0.75,
        0.55 + 0.25 * Math.cos(worldTime * 0.5),
      );
      w.uniforms.uSheen!.value
        .copy(camera.position)
        .sub(bfly.position)
        .normalize()
        .add(
          tmpA
            .set(
              0.45 * Math.sin(worldTime * 0.9 + 0.6),
              0.3 * Math.cos(worldTime * 0.6),
              0,
            )
            .applyQuaternion(camera.quaternion),
        );
      w.uniforms.uShift!.value = worldTime * 0.05;
      w.uniforms.uGain!.value = isTour
        ? 0.96
        : isLightScene
          ? 0.96
          : isAmbient
            ? 0.74
            : t < T_SETTLE
              ? 0.92 + 0.22 * sstep(1.9, 2.5, t) * (1 - sstep(2.6, 3.3, t))
              : 0.92;
      w.uniforms.uOpacity!.value = 1;
      w.depthWrite = true;
    }

    for (const fm of furMats) {
      fm.uniforms.uO!.value = 1;
      fm.uniforms.uKey!.value.copy(key.position).normalize();
    }
    eyeMat.opacity = 1;
    antMat.opacity = 1;
    bfly.visible = true;

    syncShaftUniforms();
    shaftMat.uniforms.uTime!.value = worldTime;
    shaftMat.uniforms.uA!.value = isAmbient
      ? 0.028 * sstep(0.05, 1.0, worldTime)
      : 0.045 * (0.45 + 0.55 * sstep(0.0, 0.35, worldTime));

    const mainStarBoost = isAmbient ? Math.pow(backdropIntensity, 0.7) : 1;
    dustMat.uniforms.uTime!.value = worldTime;
    dustMat.uniforms.uFocus!.value = camera.position.distanceTo(bfly.position);
    dustMat.uniforms.uBright!.value =
      (isAmbient
        ? 0.58 * sstep(0, 0.8, worldTime)
        : 0.9 * (0.45 + 0.55 * sstep(0.0, 0.35, worldTime))) * mainStarBoost;

    starMat.uniforms.uTime!.value = worldTime;
    starMat.uniforms.uBright!.value =
      (isAmbient
        ? 0.78 * sstep(0.05, 0.8, worldTime)
        : 1.0 * (0.55 + 0.45 * sstep(0.0, 0.35, worldTime))) * mainStarBoost;

    arrPollenMat.uniforms.uTime!.value = Math.min(t, T_SETTLE + 1.5);
    arrPollenPts.visible = false;

    const effectiveEmitRate = isLightScene
      ? 0
      : isTour
        ? emitRate * 0.75
        : isAmbient
          ? emitRate * 0.21
          : emitRate * 0.5;
    if (effectiveEmitRate > 0) {
      spAcc += dt * effectiveEmitRate;
      while (spAcc >= 1) {
        spAcc -= 1;
        emitScrollPollen(Math.random() < 0.5 ? wingTipL : wingTipR, 1);
      }
    }
    for (let i = 0; i < MAX_SCROLL_POLLEN; i++) {
      const life = spLife[i]!;
      const maxL = spMax[i]!;
      if (life < maxL) {
        const nl = life + dt;
        spLife[i] = nl;
        spPos[i * 3]! += spVel[i * 3]! * dt;
        spPos[i * 3 + 1]! += spVel[i * 3 + 1]! * dt;
        spPos[i * 3 + 2]! += spVel[i * 3 + 2]! * dt;
        const norm = clamp(nl / maxL);
        spAlpha[i] = sstep(0, 0.14, norm) * (1 - sstep(0.35, 1.0, norm));
      } else {
        spAlpha[i] = 0;
      }
    }
    spPosBuf.needsUpdate = true;
    spAlphaBuf.needsUpdate = true;
    spSizeBuf.needsUpdate = true;

    if (isTour) {
      renderer.toneMappingExposure = 1.0;
      renderer.render(scene, camera);
    } else if (isLightScene) {
      flowerMeadow?.update(worldTime, camera, isAmbient, isAmbient ? backdropIntensity : 1);
      renderer.toneMappingExposure = isAmbient
        ? 0.88 + 0.14 * seg(fadeElapsed, 0.0, 0.65, p3io)
        : 0.94 + 0.08 * seg(worldTime, 0.0, 0.28, p3io);
      renderer.render(scene, camera);
    } else {
      bloom.strength = isAmbient ? 0.36 : 0.55;
      renderer.toneMappingExposure = isAmbient
        ? 0.16 + 0.7 * seg(fadeElapsed, 0.0, 0.9, p3io)
        : 0.78 + 0.22 * seg(worldTime, 0.0, 0.28, p3io);
      nightSky?.update(worldTime, camera, isAmbient, isAmbient ? backdropIntensity : 1);
      composer.render();
    }

    if (!firstFrameNotified && document.hidden) {
      renderer.getContext().flush();
    }

    if (!firstFrameNotified) {
      firstFrameNotified = true;
      try {
        onFirstFrame?.();
      } catch {}
    }

    if (!forceSingleFrame && !isPaused()) {
      rafId = window.requestAnimationFrame(step);
    }
  };

  const step = (now: number) => {
    rafId = 0;
    if (disposed || externalPaused || (firstFrameNotified && isPaused())) return;
    drawFrame(now, false);
  };

  const renderSingleFrame = () => {
    if (disposed || singleFrameRafId) return;
    singleFrameRafId = window.requestAnimationFrame((now) => {
      singleFrameRafId = 0;
      if (disposed) return;
      drawFrame(now, true);
    });
  };

  const ensureFirstFrame = () => {
    if (!firstFrameNotified && !disposed) {
      lastNow = performance.now();
      if (isAmbient && externalPaused) drawFrame(lastNow, true);
      else step(lastNow);
    }
  };

  const kick = () => {
    if (isPaused() || rafId) return;
    lastNow = performance.now();
    rafId = window.requestAnimationFrame(step);
  };

  const onResize = () => {
    measureAndResize();
    if (!rafId && !isPaused()) kick();
    else if (isAmbient && externalPaused && !disposed) renderSingleFrame();
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    pointer.clientX = e.clientX;
    pointer.clientY = e.clientY;
    const parallaxScale = isAmbient ? 0.55 : 1;
    pointer.tx =
      clamp(((e.clientX - stageLeft) / Math.max(1, vw) - 0.5) * 2, -1, 1) *
      parallaxScale;
    pointer.ty =
      clamp(((e.clientY - stageTop) / Math.max(1, vh) - 0.5) * 2, -1, 1) *
      parallaxScale;
  };

  const syncPlayback = () => {
    if (isPaused()) {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    } else {
      cancelSingleFrame();
      kick();
    }
  };

  const onVisibility = () => {
    syncPlayback();
  };

  const onWindowBlur = () => {
    if (!isAmbient) return;
    windowBlurred = true;
    ensureFirstFrame();
    syncPlayback();
  };

  const onWindowFocus = () => {
    if (!isAmbient) return;
    windowBlurred = false;
    syncPlayback();
  };

  const ro = new ResizeObserver(onResize);
  ro.observe(container);
  window.addEventListener("resize", onResize, { passive: true });
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  if (isAmbient) {
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
  }

  if (!disposed) {
    if (isAmbient && externalPaused) {
      if (document.hidden) ensureFirstFrame();
      else renderSingleFrame();
    } else if (!externalPaused) {
      if ((document.hidden || (isAmbient && windowBlurred)) && !firstFrameNotified) {
        ensureFirstFrame();
      } else {
        kick();
      }
    }
  }

  return {
    setPaused(paused: boolean) {
      externalPaused = paused;
      if (isAmbient && paused) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (!firstFrameNotified && !disposed) {
          if (document.hidden) ensureFirstFrame();
          else renderSingleFrame();
        }
      } else {
        cancelSingleFrame();
        syncPlayback();
      }
    },
    setButterflyScale(scale: number) {
      if (!isAmbient) return;
      butterflyScale = clamp(Number.isFinite(scale) ? scale : 1, 0.35, 1.6);
      if (externalPaused && !disposed) renderSingleFrame();
    },
    setBackdropIntensity(intensity: number) {
      if (!isAmbient) return;
      backdropIntensity = clamp(Number.isFinite(intensity) ? intensity : 1, 0.25, 1.6);
      if (!isPaused() && !rafId) kick();
      else if (externalPaused && !disposed) renderSingleFrame();
    },
    setTheme(theme: "dark" | "light") {
      activeTheme = theme === "light" ? "light" : "dark";
      applyTheme();
      if (!isPaused() && !rafId) kick();
      else if (isAmbient && externalPaused && !disposed) renderSingleFrame();
    },
    setTourTarget(screenX: number, screenY: number, perchTilt?: number) {
      if (!isTour) return;
      const nextX = clamp(
        Number.isFinite(screenX) ? screenX : vw * 0.5,
        48,
        Math.max(48, vw - 48),
      );
      const nextY = clamp(
        Number.isFinite(screenY) ? screenY : vh * 0.42,
        48,
        Math.max(48, vh - 48),
      );
      const nextTilt =
        typeof perchTilt === "number" && Number.isFinite(perchTilt)
          ? perchTilt
          : tourFlight.perchTilt;
      const movedPx = Math.hypot(
        nextX - tourFlight.targetPx.x,
        nextY - tourFlight.targetPx.y,
      );
      tourFlight.targetPx = { x: nextX, y: nextY };
      tourFlight.perchTilt = nextTilt;
      if (movedPx > 14) {
        startTourFlight(compPos, nextX, nextY, nextTilt, false);
      }
      if (!isPaused() && !rafId) kick();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      cancelSingleFrame();
      ro.disconnect();
      canvas.removeEventListener("webglcontextlost", onContextLost);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("visibilitychange", onVisibility);
      if (isAmbient) {
        window.removeEventListener("blur", onWindowBlur);
        window.removeEventListener("focus", onWindowFocus);
      }
      foreTex.dispose();
      hindTex.dispose();
      foreGeo.dispose();
      hindGeo.dispose();
      thoraxGeo.dispose();
      abdGeo.dispose();
      headGeo.dispose();
      eyeGeo.dispose();
      knobGeo.dispose();
      for (const ag of antGeos) ag.dispose();
      dustGeo.dispose();
      dustMat.dispose();
      starGeo.dispose();
      starMat.dispose();
      shaft.geometry.dispose();
      shaftMat.dispose();
      daylightGeo.dispose();
      daylightMat.dispose();
      daylightMotesGeo.dispose();
      daylightMotesMat.dispose();
      nightSky?.dispose();
      flowerMeadow?.dispose();
      arrPollenGeo.dispose();
      arrPollenMat.dispose();
      spGeo.dispose();
      spMat.dispose();
      eyeMat.dispose();
      antMat.dispose();
      for (const m of wingMats) m.dispose();
      for (const m of furMats) m.dispose();
      pmrem.dispose();
      envTarget.dispose();
      disposeRenderer();
    },
  };
}
