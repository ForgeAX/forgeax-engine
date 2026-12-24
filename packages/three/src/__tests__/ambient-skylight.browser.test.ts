import * as THREE from '@forgeax/engine/three';
import { expect, it } from 'vitest';
import {
  browserRendererFixture,
  comparePixels,
  displayPixels,
  readyFrames,
  SIZE,
} from './render.fixture';
import { renderReference } from './webgpu-reference.fixture';

const rendererFor = browserRendererFixture();

it('adds camera-visible ambient irradiance once without brightening a metal reflection', {
  timeout: 120000,
}, async () => {
  const renderer = rendererFor();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 5;
  const pixels = new Float32Array(128 * 64 * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set([0.08, 0.18, 0.32, 1], i);
  const environment = new THREE.DataTexture(pixels, 128, 64, THREE.RGBAFormat, THREE.FloatType);
  environment.mapping = THREE.EquirectangularReflectionMapping;
  environment.needsUpdate = true;
  const geometry = new THREE.SphereGeometry(0.85, 48, 32);
  const diffuse = new THREE.MeshStandardMaterial({ roughness: 0.7 });
  const metal = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.35 });
  const left = new THREE.Mesh(geometry, diffuse);
  const right = new THREE.Mesh(geometry, metal);
  left.position.x = -1;
  right.position.x = 1;
  const ambient = new THREE.AmbientLight(0xff0000, Math.PI * 0.25);
  scene.add(left, right, ambient);
  const sample = (rgba: Uint8Array, x: number) => {
    const offset = ((SIZE / 2) * SIZE + Math.round(SIZE * x)) * 4;
    return Array.from(rgba.subarray(offset, offset + 3));
  };
  try {
    await renderer.init();
    for (const source of [environment, null]) {
      scene.environment = source;
      ambient.layers.set(1);
      await readyFrames(renderer, scene, camera, source ? 60 : 2);
      const before = displayPixels(await renderer.captureFrame(scene, camera));
      ambient.layers.set(0);
      await readyFrames(renderer, scene, camera);
      const lit = displayPixels(await renderer.captureFrame(scene, camera));
      comparePixels(lit, await renderReference(scene, camera));
      expect(sample(lit, 0.28)[0] ?? 0).toBeGreaterThan((sample(before, 0.28)[0] ?? 0) + 20);
      const reflection = sample(before, 0.72);
      if (source) expect(reflection[2] ?? 0).toBeGreaterThan(20);
      else expect(reflection).toEqual([0, 0, 0]);
      expect(sample(lit, 0.72)).toEqual(reflection);
      ambient.intensity = 0;
      await readyFrames(renderer, scene, camera);
      const cleared = displayPixels(await renderer.captureFrame(scene, camera));
      expect(sample(cleared, 0.28)).toEqual(sample(before, 0.28));
      ambient.intensity = Math.PI * 0.25;
    }
  } finally {
    ambient.dispose();
    environment.dispose();
    geometry.dispose();
    diffuse.dispose();
    metal.dispose();
  }
});
