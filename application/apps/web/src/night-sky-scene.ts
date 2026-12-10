import * as THREE from "three";

export interface NightSky {
  setVisible(visible: boolean): void;
  setAspect(aspect: number): void;
  update(
    worldTime: number,
    camera: THREE.PerspectiveCamera,
    isAmbient: boolean,
    backdropIntensity?: number,
  ): void;
  dispose(): void;
}

/**
 * Procedural real-time deep-space night sky with diagonal Milky Way dust lanes,
 * faint indigo/teal nebula glow, and multi-layer parallax stars in linear HDR space.
 */
export function createNightSky(scene: THREE.Scene): NightSky {
  const geo = new THREE.PlaneGeometry(2, 2);
  const mat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uAspect: { value: 16 / 9 },
      uIntensity: { value: 1 },
      uSoften: { value: 0 },
      uBackdropGain: { value: 1 },
      uParallax: { value: new THREE.Vector2() },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.9999, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime, uAspect, uIntensity, uSoften, uBackdropGain;
      uniform vec2 uParallax;
      varying vec2 vUv;

      float hash(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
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
      float fbm(vec2 p) {
        float v = 0.0, a = 0.5;
        for (int k = 0; k < 5; k++) {
          v += a * noise(p);
          p = p * 2.03 + vec2(1.7, 9.2);
          a *= 0.5;
        }
        return v;
      }
      vec3 starTint(float t) {
        vec3 c = mix(vec3(0.62, 0.74, 1.0), vec3(1.0, 0.98, 0.95), smoothstep(0.15, 0.6, t));
        return mix(c, vec3(1.0, 0.84, 0.66), smoothstep(0.86, 1.0, t));
      }
      float starLayer(vec2 p, float scale, float density, out vec3 tint) {
        vec2 g = p * scale;
        vec2 id = floor(g);
        vec2 f = fract(g) - 0.5;
        float h = hash(id);
        tint = starTint(hash(id + 19.1));
        if (h > density) return 0.0;
        vec2 off = vec2(hash(id + 3.1), hash(id + 7.7)) - 0.5;
        float d = length(f - off * 0.7);
        float mag = pow(hash(id + 11.3), 3.0);
        float tw = 0.75 + 0.25 * sin(uTime * (1.0 + 3.0 * hash(id + 5.0)) + h * 40.0);
        return smoothstep(0.10 + 0.06 * mag, 0.0, d) * (0.25 + 0.75 * mag) * tw;
      }

      void main() {
        vec2 p = vec2((vUv.x - 0.5) * uAspect, vUv.y - 0.5) + uParallax + vec2(uTime * 0.0015, 0.0);
        float b = mix(1.0, uBackdropGain, uSoften);
        float baseGain = pow(b, 1.8);
        float featureGain = pow(b, 1.1);
        float starGain = pow(b, 0.7);
        vec3 baseLow = mix(vec3(0.003, 0.005, 0.011), vec3(0.010, 0.015, 0.032) * baseGain, uSoften);
        vec3 baseHigh = mix(vec3(0.001, 0.0018, 0.0045), vec3(0.004, 0.006, 0.014) * baseGain, uSoften);
        vec3 col = mix(baseLow, baseHigh, smoothstep(-0.5, 0.5, p.y));
        vec2 dir = normalize(vec2(1.0, -0.52));
        vec2 nrm = vec2(-dir.y, dir.x);
        float across = dot(p - vec2(0.10, 0.10), nrm);
        float along = dot(p, dir);
        float warp = (fbm(p * 2.2 + 3.0) - 0.5) * 0.12;
        float band = exp(-pow((across + warp) / 0.16, 2.0));
        col += vec3(0.006, 0.009, 0.022) * band * mix(1.0, 2.0 * baseGain, uSoften);
        float cloud = fbm(vec2(along * 3.0, across * 7.0) + 11.0);
        float lanes = smoothstep(0.45, 0.75, fbm(vec2(along * 5.0, across * 14.0) + 4.0));
        float mw = band * (0.35 + 0.65 * cloud) * (1.0 - 0.6 * lanes * exp(-pow(across / 0.06, 2.0)));
        vec3 mwCol = mix(vec3(0.05, 0.10, 0.16), vec3(0.20, 0.19, 0.24), exp(-pow(across / 0.07, 2.0)));
        col += mwCol * mw * mix(0.38, 0.50 * featureGain, uSoften) * uIntensity;
        vec2 q1 = p - vec2(-0.55, 0.28);
        vec2 q2 = p - vec2(0.62, -0.30);
        float nebGain = mix(0.5, 0.8 * featureGain, uSoften);
        col += vec3(0.03, 0.11, 0.14) * exp(-dot(q1, q1) * 6.0) * fbm(p * 3.0 + 1.3) * nebGain * uIntensity;
        col += vec3(0.07, 0.04, 0.15) * exp(-dot(q2, q2) * 5.0) * fbm(p * 2.6 + 7.9) * nebGain * uIntensity;
        vec3 t1;
        vec3 t2;
        float s1 = starLayer(p, 60.0, 0.18 + 0.30 * band, t1);
        float s2 = starLayer(p + 7.3, 120.0, 0.12 + 0.30 * band, t2);
        col += (t1 * s1 * 0.55 * (1.0 - 0.5 * uSoften) + t2 * s2 * 0.30 * (1.0 - 0.6 * uSoften)) * starGain;
        float vigAmbient = clamp(0.40 + (1.0 - b) * 0.30, 0.25, 0.65);
        col *= 1.0 - mix(0.55, vigAmbient, uSoften) * smoothstep(0.25, 1.0, length(vUv - 0.5) * 1.4);
        col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 255.0;
        gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -6;
  mesh.visible = false;
  scene.add(mesh);

  return {
    setVisible(visible: boolean) {
      mesh.visible = visible;
    },
    setAspect(aspect: number) {
      mat.uniforms.uAspect!.value = aspect;
    },
    update(
      worldTime: number,
      camera: THREE.PerspectiveCamera,
      isAmbient: boolean,
      backdropIntensity?: number,
    ) {
      mat.uniforms.uTime!.value = worldTime;
      (mat.uniforms.uParallax!.value as THREE.Vector2).set(
        -camera.position.x * 0.004,
        -camera.position.y * 0.004,
      );
      mat.uniforms.uIntensity!.value = isAmbient ? 0.85 : 1.0;
      mat.uniforms.uSoften!.value = isAmbient ? 1 : 0;
      const clamped = Number.isFinite(backdropIntensity)
        ? Math.min(1.6, Math.max(0.25, backdropIntensity!))
        : 1;
      mat.uniforms.uBackdropGain!.value = isAmbient ? clamped : 1.0;
    },
    dispose() {
      mesh.removeFromParent();
      geo.dispose();
      mat.dispose();
    },
  };
}
