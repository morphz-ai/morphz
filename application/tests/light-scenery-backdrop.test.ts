import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  LIGHT_SCENERY_BACKDROP_INTENSITY_SCALE,
  MEADOW_BACKDROP_GAIN_MAX,
  MEADOW_BACKDROP_GAIN_MIN,
  createSunlitFlowerMeadow,
  resolveLightSceneryBackdropIntensity,
} from "../apps/web/src/flower-meadow-scene.js";

test("light scenery backdrop intensity scales preference values by 50%", () => {
  assert.equal(LIGHT_SCENERY_BACKDROP_INTENSITY_SCALE, 0.5);
  assert.equal(MEADOW_BACKDROP_GAIN_MIN, 0.125);
  assert.equal(MEADOW_BACKDROP_GAIN_MAX, 1.6);

  assert.equal(resolveLightSceneryBackdropIntensity(1), 0.5);
  assert.equal(resolveLightSceneryBackdropIntensity(Number.NaN), 0.5);
  assert.equal(resolveLightSceneryBackdropIntensity(0.5), 0.25);
  assert.equal(resolveLightSceneryBackdropIntensity(0.25), 0.125);
  assert.equal(resolveLightSceneryBackdropIntensity(1.6), 0.8);
  assert.equal(resolveLightSceneryBackdropIntensity(0.1), 0.125);
  assert.equal(resolveLightSceneryBackdropIntensity(3.0), 0.8);
});

test("sunlit flower meadow preserves scaled scenery gain, butterfly gain, and splash gain", () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.05, 80);
  camera.position.set(0, 0.22, 3.25);
  const meadow = createSunlitFlowerMeadow(scene, 1, { compact: true });

  try {
    const plateMesh = meadow.root.children.find(
      (child): child is THREE.Mesh => child instanceof THREE.Mesh,
    );
    assert.ok(plateMesh, "expected meadow plate mesh in root group");
    const mat = plateMesh.material as THREE.ShaderMaterial;

    // 亮色光影默认强度 (1 -> 0.5)
    meadow.update(1, camera, true, resolveLightSceneryBackdropIntensity(1));
    assert.equal(mat.uniforms.uSoften!.value, 1);
    assert.equal(mat.uniforms.uBackdropGain!.value, 0.5);

    // 亮色光影最低档强度 (0.25 -> 0.125)，不被旧下限 0.25 截断
    meadow.update(1, camera, true, resolveLightSceneryBackdropIntensity(0.25));
    assert.equal(mat.uniforms.uSoften!.value, 1);
    assert.equal(mat.uniforms.uBackdropGain!.value, 0.125);

    // 亮色蝴蝶默认强度 (保持 1)
    meadow.update(1, camera, true, 1);
    assert.equal(mat.uniforms.uSoften!.value, 1);
    assert.equal(mat.uniforms.uBackdropGain!.value, 1);

    // 开屏动画非 ambient 路径固定为 1，不受柔化或缩放影响
    meadow.update(1, camera, false, 0.5);
    assert.equal(mat.uniforms.uSoften!.value, 0);
    assert.equal(mat.uniforms.uBackdropGain!.value, 1);
  } finally {
    meadow.dispose();
  }
});
