import * as THREE from '@forgeax/engine/three';
import { expect } from 'vitest';
import { displayPixels, readyFrames, SIZE } from './render.fixture';

type SaveFrame = (name: string, capture: THREE.ThreeFrameCapture) => Promise<void>;

// Measure the highlight above a relative threshold, away from the silhouette.
// Centered moments distinguish a wider lobe from a moved circular highlight.
function highlight(pixels: Uint8Array) {
  let peak = 0;
  for (let y = 24; y < SIZE - 24; y++) {
    for (let x = 24; x < SIZE - 24; x++) {
      peak = Math.max(peak, pixels[(y * SIZE + x) * 4] ?? 0);
    }
  }
  expect(peak).toBeGreaterThan(40);
  let total = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumYY = 0;
  for (let y = 24; y < SIZE - 24; y++) {
    for (let x = 24; x < SIZE - 24; x++) {
      const w = Math.max(0, (pixels[(y * SIZE + x) * 4] ?? 0) - peak * 0.6);
      total += w;
      sumX += x * w;
      sumY += y * w;
      sumXX += x * x * w;
      sumYY += y * y * w;
    }
  }
  const x = sumX / total;
  const y = sumY / total;
  return { x, y, xx: sumXX / total - x * x, yy: sumYY / total - y * y };
}

function meanRedDifference(a: Uint8Array, b: Uint8Array) {
  let total = 0;
  for (let offset = 0; offset < a.length; offset += 4) {
    total += Math.abs((a[offset] ?? 0) - (b[offset] ?? 0));
  }
  return total / (a.length / 4);
}

export async function verifyDirectAnisotropy(renderer: THREE.WebGPURenderer, save: SaveFrame) {
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1.25, 1.25, 1.25, -1.25, 0.1, 20);
  camera.position.z = 5;
  const geometry = new THREE.SphereGeometry(1, 96, 64);
  geometry.computeTangents();
  const material = new THREE.MeshPhysicalMaterial({
    color: 0x9eb4ce,
    metalness: 1,
    roughness: 0.34,
  });
  scene.add(new THREE.Mesh(geometry, material));
  const directional = new THREE.DirectionalLight(0xffffff, 0.5);
  const point = new THREE.PointLight(0xffffff, 8, 0, 2);
  const spot = new THREE.SpotLight(0xffffff, 8, 0, Math.PI / 4, 0.25, 2);
  let initial = true;
  try {
    for (const [name, light] of [
      ['sun', directional],
      ['point', point],
      ['spot', spot],
    ] as const) {
      light.position.set(0, 0, 5);
      scene.add(light);
      const samples = [];
      for (const [label, strength, rotation] of [
        ['zero', 0, 0],
        ['tangent', 0.8, 0],
        ['bitangent', 0.8, Math.PI / 2],
        ['reversed', 0.8, Math.PI],
      ] as const) {
        material.anisotropy = strength;
        material.anisotropyRotation = rotation;
        await readyFrames(renderer, scene, camera, initial ? 60 : 1);
        initial = false;
        const capture = await renderer.captureFrame(scene, camera);
        await save(`standard-anisotropy-${name}-${label}`, capture);
        samples.push(highlight(displayPixels(capture)));
      }
      const [zero, tangent, bitangent, reversed] = samples as [
        ReturnType<typeof highlight>,
        ReturnType<typeof highlight>,
        ReturnType<typeof highlight>,
        ReturnType<typeof highlight>,
      ];
      expect(zero.xx / zero.yy, name).toBeCloseTo(1, 1);
      expect(tangent.xx / tangent.yy, name).toBeGreaterThan(2);
      expect(bitangent.yy / bitangent.xx, name).toBeGreaterThan(2);
      expect(tangent.x, name).toBeCloseTo(reversed.x, 1);
      expect(tangent.y, name).toBeCloseTo(reversed.y, 1);
      expect(tangent.xx, name).toBeCloseTo(reversed.xx, 1);
      expect(tangent.yy, name).toBeCloseTo(reversed.yy, 1);
      scene.remove(light);
    }
  } finally {
    geometry.dispose();
    material.dispose();
  }
}

export async function verifyAnisotropyEnvironment(renderer: THREE.WebGPURenderer, save: SaveFrame) {
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1.25, 1.25, 1.25, -1.25, 0.1, 20);
  camera.position.z = 5;
  const geometry = new THREE.SphereGeometry(1, 96, 64);
  geometry.computeTangents();
  const material = new THREE.MeshPhysicalMaterial({
    color: 0x9eb4ce,
    metalness: 1,
    roughness: 0.34,
  });
  scene.add(new THREE.Mesh(geometry, material));
  const width = 128;
  const height = 64;
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const lamp = x > 76 && x < 86 && y > 13 && y < 52;
      data.set(lamp ? [4, 3, 2, 1] : [0.04, 0.06, 0.08, 1], (y * width + x) * 4);
    }
  }
  const environment = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  environment.mapping = THREE.EquirectangularReflectionMapping;
  environment.needsUpdate = true;
  scene.environment = environment;
  const capture = async (name: string, strength: number, rotation: number) => {
    material.anisotropy = strength;
    material.anisotropyRotation = rotation;
    await readyFrames(renderer, scene, camera);
    const frame = await renderer.captureFrame(scene, camera);
    await save(`standard-anisotropy-${name}`, frame);
    return displayPixels(frame);
  };
  try {
    const tangent = await capture('ibl-tangent', 0.8, 0);
    const bitangent = await capture('ibl-bitangent', 0.8, Math.PI / 2);
    const reversed = await capture('ibl-reversed', 0.8, Math.PI);
    expect(meanRedDifference(tangent, bitangent)).toBeGreaterThan(3);
    expect(meanRedDifference(tangent, reversed)).toBeLessThan(0.1);

    // Add oblique direct light while retaining nonuniform environment diffuse.
    const sun = new THREE.DirectionalLight(0xffffff, 1);
    sun.position.set(2, 3, 5);
    scene.add(sun);
    material.metalness = 0;
    material.specularIntensity = 0;
    const baseline = await capture('diffuse-zero', 0, 0);
    const anisotropic = await capture('diffuse-tangent', 0.8, 0);
    expect(meanRedDifference(baseline, anisotropic)).toBeLessThan(0.1);
  } finally {
    geometry.dispose();
    material.dispose();
    environment.dispose();
  }
}
