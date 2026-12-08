import * as THREE from '@forgeax/engine/three';
import { expect } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import { displayPixels, readyFrames, verifyReplay } from './render.fixture';
import { surfaceExpressionExample } from './surface-expression.recipe.fixture';

export async function verifySurfaceExpression(
  renderer: THREE.WebGPURenderer,
  kind: 'standard' | 'unlit' | 'roughness',
  evidence: (name: string, capture: THREE.ThreeFrameCapture) => Promise<void>,
  replay: (
    capture: THREE.ThreeFrameCapture,
    label: string,
  ) => void | Promise<unknown> = verifyReplay,
  retainedDraws = false,
) {
  const example = surfaceExpressionExample(kind);
  const scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 5;
  const geometry = new THREE.PlaneGeometry(2.5, 2.5);
  const mesh = new THREE.Mesh(geometry, example.material);
  mesh.castShadow = true;
  scene.add(mesh, new THREE.AmbientLight(0xffffff, 0.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  sun.position.set(1, 2, 4);
  scene.add(sun);
  const groundGeometry = new THREE.PlaneGeometry(5, 5);
  const groundMaterial = new THREE.MeshStandardNodeMaterial({ color: 0x777777 });
  if (kind === 'standard') {
    groundMaterial.roughnessNode = THREE.TSL.float(1);
    renderer.shadowMap.enabled = true;
    sun.castShadow = true;
    sun.shadow.mapSize.set(128, 128);
    const ground = new THREE.Mesh(groundGeometry, groundMaterial);
    ground.position.z = -0.5;
    ground.receiveShadow = true;
    scene.add(ground);
  }
  let replacement: THREE.DataTexture | undefined;
  const rebound = surfaceExpressionExample(kind, undefined, undefined, true);
  try {
    await renderer.init();
    await renderer.renderAsync(scene, camera);
    await readyFrames(renderer, scene, camera, 60);
    const first = await renderer.captureFrame(scene, camera);
    await evidence(`${kind}-initial`, first);
    if (retainedDraws) {
      const glass = new THREE.MeshBasicMaterial({ transparent: true });
      const fixed = Array.from({ length: 12 }, (_, i) => {
        const object = new THREE.Mesh(geometry, glass);
        object.position.x = 10 + i;
        object.frustumCulled = false;
        return object;
      });
      scene.add(...fixed);
      if (kind === 'unlit') mesh.renderOrder = 5;
      const originalAmount = example.amount.value;
      try {
        await readyFrames(renderer, scene, camera, 3);
        expect(renderer.inspect().renderer.lastSync?.objectCount).toBeGreaterThanOrEqual(
          fixed.length,
        );
        expect(
          equalBytes(
            displayPixels(await renderer.captureFrame(scene, camera)),
            displayPixels(first),
          ),
        ).toBe(true);
        example.amount.value = 0.8;
        if (kind === 'unlit') {
          await readyFrames(renderer, scene, camera, 1);
        }
        const changed = displayPixels(await renderer.captureFrame(scene, camera));
        expect(equalBytes(changed, displayPixels(first))).toBe(false);
      } finally {
        example.amount.value = originalAmount;
        mesh.renderOrder = 0;
        scene.remove(...fixed);
        glass.dispose();
      }
    }
    if (kind === 'standard') {
      sun.castShadow = false;
      await readyFrames(renderer, scene, camera, 1);
      const withoutShadow = await renderer.captureFrame(scene, camera);
      await evidence(`${kind}-shadow-off-initial`, withoutShadow);
      expect(equalBytes(displayPixels(first), displayPixels(withoutShadow))).toBe(false);
      sun.castShadow = true;
      await readyFrames(renderer, scene, camera, 1);
    }
    if (kind !== 'standard') {
      const intensity = sun.intensity;
      sun.intensity = 0;
      await readyFrames(renderer, scene, camera, 1);
      const unlit = await renderer.captureFrame(scene, camera);
      await evidence(`${kind}-lighting-off-initial`, unlit);
      expect(equalBytes(displayPixels(unlit), displayPixels(first))).toBe(true);
      sun.intensity = intensity;
      await readyFrames(renderer, scene, camera, 1);
    }
    const firstPixels = displayPixels(first);
    expect(firstPixels.filter((v, i) => i % 4 !== 3 && v > 30).length).toBeGreaterThan(1000);
    example.amount.value = 0.8;
    example.offset.value.set(0.2, -0.1);
    example.store.tint = new THREE.Color(0.15, 0.65, 0.35);
    example.store.alpha = 0.55;
    example.store.threshold = 0.45;
    await readyFrames(renderer, scene, camera, 1);
    const updated = await renderer.captureFrame(scene, camera);
    await evidence(`${kind}-uniform`, updated);
    expect(equalBytes(firstPixels, displayPixels(updated))).toBe(false);
    let textured = updated;
    if (kind !== 'roughness') {
      replacement = example.image.clone();
      replacement.image = { data: new Uint8Array([224, 32, 64, 255]), width: 1, height: 1 };
      replacement.needsUpdate = true;
      example.sampled.value = replacement;
      await readyFrames(renderer, scene, camera, 1);
      textured = await renderer.captureFrame(scene, camera);
      await evidence(`${kind}-texture`, textured);
      expect(equalBytes(displayPixels(updated), displayPixels(textured))).toBe(false);
    }
    await replay(textured, `three-surface-${kind}`);
    const originalRoot = example.material.colorNode;
    example.material.colorNode = THREE.TSL.vec3(1, 0, 0);
    await readyFrames(renderer, scene, camera, 1);
    const swapped = await renderer.captureFrame(scene, camera);
    expect(equalBytes(displayPixels(swapped), displayPixels(textured))).toBe(false);
    example.material.colorNode = originalRoot;
    await readyFrames(renderer, scene, camera, 1);
    const restored = await renderer.captureFrame(scene, camera);
    expect(equalBytes(displayPixels(restored), displayPixels(textured))).toBe(true);
    if (kind === 'unlit') {
      rebound.store.alpha = 1;
      rebound.store.threshold = 0.1;
      const behind = new THREE.Mesh(geometry, rebound.material);
      behind.position.z = -0.3;
      behind.renderOrder = 1;
      scene.add(behind);
      example.store.alpha = example.store.threshold = 0;
      await readyFrames(renderer, scene, camera, 1);
      const zero = await renderer.captureFrame(scene, camera);
      await evidence('unlit-zero-threshold', zero);
      expect(displayPixels(zero).filter((v, i) => i % 4 !== 3 && v > 30).length).toBeGreaterThan(
        1000,
      );
      scene.remove(behind);
      example.store.alpha = 0.55;
      example.store.threshold = 0.45;
      await readyFrames(renderer, scene, camera, 1);
    }
    rebound.amount.value = 0.8;
    rebound.store.alpha = 0.55;
    rebound.store.threshold = 0.45;
    example.material.copy(rebound.material);
    await readyFrames(renderer, scene, camera, 1);
    const recompiled = await renderer.captureFrame(scene, camera);
    await evidence(`${kind}-rebound`, recompiled);
    expect(equalBytes(displayPixels(recompiled), displayPixels(textured))).toBe(false);
    await replay(recompiled, `three-surface-${kind}-rebound`);
  } finally {
    replacement?.dispose();
    groundGeometry.dispose();
    groundMaterial.dispose();
    geometry.dispose();
    example.material.dispose();
    example.image.dispose();
    rebound.material.dispose();
    rebound.image.dispose();
  }
}
