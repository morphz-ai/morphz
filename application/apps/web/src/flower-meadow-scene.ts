import * as THREE from "three";
import {
  MEADOW_PLATE_LQIP_TALL,
  MEADOW_PLATE_LQIP_WIDE,
} from "./meadow-plate-lqip.js";

const LOOK = new THREE.Vector3(0, 0.2, 0);
const meadowImageCache = new Map<string, Promise<HTMLImageElement>>();

function meadowTextureUrls(): {
  plateWide: string;
  plateTall: string;
} {
  return {
    plateWide: new URL("./assets/meadow-plate-wide.webp", import.meta.url).href,
    plateTall: new URL("./assets/meadow-plate-tall.webp", import.meta.url).href,
  };
}

function plateVariantForAspect(aspect: number): "wide" | "tall" {
  return aspect < 0.95 ? "tall" : "wide";
}

function loadCachedImage(url: string): Promise<HTMLImageElement> {
  const existing = meadowImageCache.get(url);
  if (existing) return existing;
  const promise = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = "high";
    img.onload = () => {
      if (
        (typeof document === "undefined" || !document.hidden) &&
        typeof img.decode === "function"
      ) {
        void Promise.race([
          img.decode().catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 150)),
        ]).then(() => resolve(img));
        return;
      }
      resolve(img);
    };
    img.onerror = () => {
      meadowImageCache.delete(url);
      reject(new Error(`Failed to load meadow texture: ${url}`));
    };
    img.src = url;
  });
  meadowImageCache.set(url, promise);
  return promise;
}

/**
 * Starts parallel warmup of the viewport-matched cool pearly meadow photographic plate
 * and inline LQIP placeholder when entering the light theme. The renderer does
 * not wait for these optional assets before its first frame.
 */
export function preloadMeadowAssets(): void {
  if (typeof window === "undefined") return;
  const urls = meadowTextureUrls();
  const aspect = window.innerWidth / Math.max(1, window.innerHeight || 1);
  const isTall = plateVariantForAspect(aspect) === "tall";
  const plateUrl = isTall ? urls.plateTall : urls.plateWide;
  const lqipUrl = isTall ? MEADOW_PLATE_LQIP_TALL : MEADOW_PLATE_LQIP_WIDE;
  void loadCachedImage(lqipUrl).catch(() => {});
  void loadCachedImage(plateUrl).catch(() => {});
}

function clamp(x: number, a = 0, b = 1): number {
  return Math.min(b, Math.max(a, x));
}

export const LIGHT_SCENERY_BACKDROP_INTENSITY_SCALE = 0.5;
export const MEADOW_BACKDROP_GAIN_MIN = 0.125;
export const MEADOW_BACKDROP_GAIN_MAX = 1.6;

export function resolveLightSceneryBackdropIntensity(
  backdropIntensity: number,
): number {
  const normalized = clamp(
    Number.isFinite(backdropIntensity) ? backdropIntensity : 1,
    0.25,
    MEADOW_BACKDROP_GAIN_MAX,
  );
  return normalized * LIGHT_SCENERY_BACKDROP_INTENSITY_SCALE;
}

function createPrng(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createPlatePlaceholderTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Uint8Array([243, 246, 250, 255]),
    1,
    1,
    THREE.RGBAFormat,
  );
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function createMeadowPlateMaterial(placeholder: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    transparent: false,
    toneMapped: false,
    uniforms: {
      uPlate: { value: placeholder },
      uLqip: { value: placeholder },
      uHasPlate: { value: 0 },
      uMix: { value: 0 },
      uViewAspect: { value: 16 / 9 },
      uPlateAspect: { value: 16 / 9 },
      uZoom: { value: 1 },
      uTime: { value: 0 },
      uSoften: { value: 0 },
      uBackdropGain: { value: 1 },
      uFocus: { value: new THREE.Vector2(0.5, 0.5) },
      uEdgeColor: { value: new THREE.Color(0xf3f6fa) },
      uMistColor: { value: new THREE.Color(0xf1f4f7) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.9999, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uPlate;
      uniform sampler2D uLqip;
      uniform float uHasPlate;
      uniform float uMix;
      uniform float uViewAspect;
      uniform float uPlateAspect;
      uniform float uZoom;
      uniform float uTime;
      uniform float uSoften;
      uniform float uBackdropGain;
      uniform vec2 uFocus;
      uniform vec3 uEdgeColor;
      uniform vec3 uMistColor;
      varying vec2 vUv;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      vec2 coverScale(float va, float pa) {
        return va > pa ? vec2(1.0, pa / va) : vec2(va / pa, 1.0);
      }

      void main() {
        float t = uTime;
        float breathe = 1.0 + 0.012 * sin(t * 0.11);
        vec2 s = coverScale(uViewAspect, uPlateAspect) / (uZoom * breathe);
        vec2 c = clamp(
          uFocus + vec2(0.006 * sin(t * 0.07), 0.004 * cos(t * 0.05)),
          s * 0.5,
          1.0 - s * 0.5
        );
        vec2 uv = c + (vUv - 0.5) * s;
        float windMask = smoothstep(0.62, 0.12, uv.y);
        uv.x += (noise(uv * vec2(5.0, 9.0) + vec2(t * 0.35, 0.0)) - 0.5) * 0.0016 * windMask;
        float b = mix(1.0, uBackdropGain, uSoften);
        float quietMist = clamp(((1.0 - b) / 0.75) * 0.68, 0.0, 0.92);
        float vivid = clamp((b - 1.0) / 0.60, 0.0, 1.0);
        vec3 sharpCol = texture2D(uPlate, uv, uSoften * (3.0 - 1.4 * vivid)).rgb;
        vec3 softCol = texture2D(uLqip, uv).rgb;
        vec3 col = mix(softCol, sharpCol, uMix);
        if (uHasPlate < 0.5) {
          col = mix(vec3(0.55, 0.62, 0.58), vec3(0.90, 0.93, 0.95), smoothstep(0.1, 0.7, vUv.y));
        }
        float lowMask = smoothstep(0.62, 0.0, vUv.y);
        float lumaV = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(col, vec3(lumaV), uSoften * 0.45 * (1.0 - 0.45 * vivid) * lowMask);
        col = mix(col, uMistColor, uSoften * (0.18 + 0.32 * lowMask) * (1.0 - 0.55 * vivid));
        col = mix(col, uMistColor, uSoften * quietMist);
        vec2 sd = (vUv - vec2(0.16, 0.86)) * vec2(max(uViewAspect, 0.5), 1.0);
        col += vec3(0.92, 0.96, 1.0) * exp(-dot(sd, sd) * 3.0) * (0.035 + 0.015 * sin(t * 0.4));
        col = mix(col, uEdgeColor, smoothstep(0.84, 1.0, vUv.y) * 0.85);
        col = mix(col, uMistColor, smoothstep(0.16, 0.0, vUv.y) * 0.30);
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

export interface SunlitFlowerMeadow {
  root: THREE.Group;
  setVisible: (visible: boolean) => void;
  setAspect: (aspect: number) => void;
  setPixelRatio: (ratio: number) => void;
  upgradeTextures: () => Promise<void>;
  update: (
    worldTime: number,
    camera: THREE.PerspectiveCamera,
    isAmbient: boolean,
    backdropIntensity?: number,
  ) => void;
  dispose: () => void;
}

/**
 * Cool pearly photographic meadow plate + depth-of-field pollen motes.
 */
export function createSunlitFlowerMeadow(
  scene: THREE.Scene,
  pr: number,
  options: { compact?: boolean } = {},
): SunlitFlowerMeadow {
  const compact = Boolean(options.compact);

  const root = new THREE.Group();
  root.visible = false;
  scene.add(root);

  const placeholderPlateTex = createPlatePlaceholderTexture();

  const plateGeo = new THREE.PlaneGeometry(2, 2);
  const plateMat = createMeadowPlateMaterial(placeholderPlateTex);
  const plateMesh = new THREE.Mesh(plateGeo, plateMat);
  plateMesh.frustumCulled = false;
  plateMesh.renderOrder = -5;
  root.add(plateMesh);

  const rng = createPrng(20261210);

  // Cool pearly morning pollen motes dancing in depth of field
  const pollenCount = compact ? 140 : 220;
  const pollenGeo = new THREE.BufferGeometry();
  const pPos = new Float32Array(pollenCount * 3);
  const pSeed = new Float32Array(pollenCount * 4);
  for (let i = 0; i < pollenCount; i++) {
    pPos[i * 3] = (rng() - 0.5) * 7.5;
    pPos[i * 3 + 1] = -0.35 + rng() * 2.0;
    pPos[i * 3 + 2] = -0.55 - rng() * 7.5;
    pSeed.set([rng(), rng(), rng(), rng()], i * 4);
  }
  pollenGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3));
  pollenGeo.setAttribute("aSeed", new THREE.BufferAttribute(pSeed, 4));
  const pollenMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    uniforms: {
      uTime: { value: 0 },
      uPr: { value: pr },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float uTime;
      uniform float uPr;
      varying float vAlpha;
      varying float vCoc;
      void main() {
        vec3 p = position;
        p.x += sin(uTime * (0.35 + aSeed.x * 0.4) + aSeed.y * 6.283) * 0.22;
        p.y += mod(uTime * (0.04 + aSeed.z * 0.05) + aSeed.w * 2.0, 2.0) - 1.0;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float dist = max(-mv.z, 0.5);
        float coc = clamp(abs(dist - 3.25) / max(dist, 0.6), 0.0, 1.4);
        vCoc = coc;
        gl_PointSize = (1.6 + aSeed.x * 3.0 + coc * 4.4) * (4.2 / dist) * uPr;
        vAlpha = (0.28 + 0.34 * sin(uTime * 1.4 + aSeed.w * 6.283))
               * smoothstep(0.65, 1.8, dist)
               * mix(1.0, 0.52, clamp(coc, 0.0, 1.0));
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vAlpha;
      varying float vCoc;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        if (r > 1.0) discard;
        float sharpCore = exp(-r * r * 4.2);
        float bokehDisc = smoothstep(1.0, 0.45, r) * (0.48 + 0.28 * r * r);
        float glow = mix(sharpCore, bokehDisc, clamp(vCoc * 0.85, 0.0, 0.92));
        gl_FragColor = vec4(0.94, 0.97, 1.0, clamp(glow * vAlpha, 0.0, 0.62));
      }
    `,
  });
  const pollenPts = new THREE.Points(pollenGeo, pollenMat);
  pollenPts.frustumCulled = false;
  pollenPts.renderOrder = 1;
  root.add(pollenPts);

  let currentPlateTex: THREE.Texture | null = null;
  let currentLqipTex: THREE.Texture | null = null;
  let loadedVariant: "wide" | "tall" | null = null;
  let sharpReadyVariant: "wide" | "tall" | null = null;
  let desiredVariant: "wide" | "tall" = "wide";
  let plateReadyAt = -1;
  let updateStarted = false;
  let disposed = false;
  const lqipLoadCache = new Map<"wide" | "tall", Promise<void>>();
  const plateLoadCache = new Map<"wide" | "tall", Promise<void>>();

  const buildPlateTexture = (img: HTMLImageElement): THREE.Texture => {
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = 4;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  };

  const buildLqipTexture = (img: HTMLImageElement): THREE.Texture => {
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  };

  const ensurePlateVariant = (
    variant: "wide" | "tall",
  ): { lqipReady: Promise<void>; sharpReady: Promise<void> } => {
    const switchingVariant = loadedVariant !== null && loadedVariant !== variant;
    desiredVariant = variant;
    if (switchingVariant) {
      plateMat.uniforms.uMix!.value = 0;
      plateReadyAt = -1;
      sharpReadyVariant = null;
    }

    let lqipReady = lqipLoadCache.get(variant);
    if (!lqipReady) {
      const lqipUrl =
        variant === "tall" ? MEADOW_PLATE_LQIP_TALL : MEADOW_PLATE_LQIP_WIDE;
      lqipReady = loadCachedImage(lqipUrl)
        .then((img) => {
          if (disposed || desiredVariant !== variant) return;
          const nextLqipTex = buildLqipTexture(img);
          const prevLqipTex = currentLqipTex;
          currentLqipTex = nextLqipTex;
          loadedVariant = variant;
          plateMat.uniforms.uLqip!.value = nextLqipTex;
          plateMat.uniforms.uHasPlate!.value = 1;
          if (sharpReadyVariant !== variant) {
            plateMat.uniforms.uPlateAspect!.value =
              img.naturalWidth / Math.max(1, img.naturalHeight);
          }
          prevLqipTex?.dispose();
        })
        .catch(() => {
          lqipLoadCache.delete(variant);
        });
      lqipLoadCache.set(variant, lqipReady);
    }

    if (sharpReadyVariant === variant && currentPlateTex) {
      return { lqipReady, sharpReady: Promise.resolve() };
    }

    let sharpReady = plateLoadCache.get(variant);
    if (!sharpReady) {
      const urls = meadowTextureUrls();
      const url = variant === "tall" ? urls.plateTall : urls.plateWide;
      sharpReady = loadCachedImage(url)
        .then((img) => {
          if (disposed || desiredVariant !== variant) return;
          const nextTex = buildPlateTexture(img);
          const prevTex = currentPlateTex;
          currentPlateTex = nextTex;
          loadedVariant = variant;
          sharpReadyVariant = variant;
          plateMat.uniforms.uPlate!.value = nextTex;
          plateMat.uniforms.uHasPlate!.value = 1;
          plateMat.uniforms.uPlateAspect!.value =
            img.naturalWidth / Math.max(1, img.naturalHeight);
          if (!updateStarted) {
            plateMat.uniforms.uMix!.value = 1;
            plateReadyAt = -1;
          } else {
            plateReadyAt = performance.now();
          }
          prevTex?.dispose();
        })
        .catch(() => {
          plateLoadCache.delete(variant);
        });
      plateLoadCache.set(variant, sharpReady);
    }

    return { lqipReady, sharpReady };
  };

  const upgradeTextures = (): Promise<void> => {
    const targetVariant = plateVariantForAspect(
      Number(plateMat.uniforms.uViewAspect!.value) || 16 / 9,
    );
    const { lqipReady, sharpReady } = ensurePlateVariant(targetVariant);
    const lqipCappedWait = lqipReady.then(
      () => new Promise<void>((resolve) => setTimeout(resolve, 300)),
    );
    return Promise.race([sharpReady, lqipCappedWait]).catch(() => undefined);
  };

  return {
    root,
    setVisible(visible: boolean) {
      root.visible = visible;
    },
    setAspect(aspect: number) {
      plateMat.uniforms.uViewAspect!.value = aspect;
      const targetVariant = plateVariantForAspect(aspect);
      desiredVariant = targetVariant;
      if (loadedVariant !== null && targetVariant !== loadedVariant) {
        void ensurePlateVariant(targetVariant);
      }
    },
    setPixelRatio(ratio: number) {
      pollenMat.uniforms.uPr!.value = ratio;
    },
    upgradeTextures,
    update(
      worldTime: number,
      camera: THREE.PerspectiveCamera,
      isAmbient: boolean,
      backdropIntensity = 1,
    ) {
      updateStarted = true;
      const tAnim = worldTime * (isAmbient ? 0.85 : 1.0);
      plateMat.uniforms.uTime!.value = tAnim;
      plateMat.uniforms.uSoften!.value = isAmbient ? 1 : 0;
      plateMat.uniforms.uBackdropGain!.value = isAmbient
        ? clamp(
            Number.isFinite(backdropIntensity) ? backdropIntensity : 1,
            MEADOW_BACKDROP_GAIN_MIN,
            MEADOW_BACKDROP_GAIN_MAX,
          )
        : 1.0;
      if (sharpReadyVariant !== desiredVariant) {
        plateMat.uniforms.uMix!.value = 0;
      } else if (plateReadyAt >= 0) {
        plateMat.uniforms.uMix!.value = clamp(
          (performance.now() - plateReadyAt) / 600,
          0,
          1,
        );
      } else {
        plateMat.uniforms.uMix!.value = 1;
      }
      const d = camera.position.distanceTo(LOOK);
      plateMat.uniforms.uZoom!.value = 1 + 0.10 * clamp((3.25 - d) / 2.0, 0, 1);
      pollenMat.uniforms.uTime!.value = tAnim;
    },
    dispose() {
      disposed = true;
      root.removeFromParent();
      plateGeo.dispose();
      plateMat.dispose();
      pollenGeo.dispose();
      pollenMat.dispose();
      placeholderPlateTex.dispose();
      currentPlateTex?.dispose();
      currentLqipTex?.dispose();
    },
  };
}
