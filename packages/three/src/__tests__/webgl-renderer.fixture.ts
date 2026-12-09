import * as THREE from '@forgeax/engine/three';
import { expect } from 'vitest';
import { displayPixels, readyFrames, SIZE, testScene } from './render.fixture';

/**
 * The WebGL-shaped entry: construction defaults, startup tolerance for display
 * frames, structured rejection of WebGL-only entries, and an opaque canvas.
 */
export async function verifyWebGLRenderer(
  shared: Pick<THREE.WebGLRendererParameters, 'canvas' | 'forgeax'>,
  /** The canvas's configured alpha mode; omitted for a headless renderer, which has no canvas. */
  alphaMode?: () => string | undefined,
) {
  for (const parameters of [
    { context: {} },
    { premultipliedAlpha: false },
    { preserveDrawingBuffer: true },
  ])
    expect(() => new THREE.WebGLRenderer({ ...shared, ...parameters })).toThrow(
      'three-unsupported',
    );
  const renderer = new THREE.WebGLRenderer({
    ...shared,
    antialias: false,
    stencil: false,
    powerPreference: 'high-performance',
  });
  const s = testScene();
  const target = new THREE.RenderTarget(16, 16);
  try {
    expect(renderer.capabilities.getMaxAnisotropy()).toBe(16);
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    renderer.setPixelRatio(1);
    renderer.setSize(SIZE, SIZE, false);
    // WebGL draws from the first call; a display frame before startup is skipped.
    expect(renderer.initialized).toBe(false);
    expect(() => renderer.render(s.scene, s.camera)).not.toThrow();
    // So is offscreen work: a WebGL loop selects, draws and deselects a target every frame.
    expect(() => {
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(s.scene, s.camera);
      renderer.setRenderTarget(null);
    }).not.toThrow();
    expect(renderer.coordinateSystem).toBe(THREE.WebGLCoordinateSystem);
    expect(() => renderer.getContext()).toThrow('three-unsupported');
    await renderer.init();
    await readyFrames(renderer, s.scene, s.camera, 60);
    if (alphaMode !== undefined) expect(alphaMode()).toBe('opaque');
    // r187 info: the last render call's native draw commands and triangles.
    const frames = renderer.info.render.frame;
    renderer.render(s.scene, s.camera);
    const { calls, triangles } = renderer.info.render;
    expect(renderer.info.render.frame).toBe(frames + 1);
    expect(calls).toBeGreaterThan(0);
    expect(triangles).toBeGreaterThanOrEqual(calls);
    // Hiding the mesh removes its draw; each call reports its own commands.
    s.mesh.visible = false;
    renderer.render(s.scene, s.camera);
    const hidden = renderer.info.render.calls;
    expect(hidden).toBeLessThan(calls);
    // Without autoReset the calls accumulate until reset().
    renderer.info.autoReset = false;
    renderer.render(s.scene, s.camera);
    expect(renderer.info.render.calls).toBe(2 * hidden);
    renderer.info.reset();
    expect(renderer.info.render).toMatchObject({ calls: 0, triangles: 0 });
    renderer.info.autoReset = true;
    s.mesh.visible = true;
    const pixels = displayPixels(await renderer.captureFrame(s.scene, s.camera));
    const center = ((SIZE / 2) * SIZE + SIZE / 2) * 4;
    expect(pixels[center + 1]).toBeGreaterThan(100);
  } finally {
    target.dispose();
    s.mesh.geometry.dispose();
    s.material.dispose();
    await renderer.dispose();
  }
}

/** `alpha` selects the canvas composition exactly as r187 WebGPU does. */
export async function verifyRendererAlphaMode(
  shared: Pick<THREE.WebGLRendererParameters, 'canvas' | 'forgeax'>,
  alpha: boolean,
  alphaMode: () => string | undefined,
) {
  const renderer = new THREE.WebGPURenderer({ ...shared, alpha });
  const s = testScene();
  try {
    await renderer.init();
    await readyFrames(renderer, s.scene, s.camera, 1);
    expect(alphaMode()).toBe(alpha ? 'premultiplied' : 'opaque');
    expect(renderer.getClearAlpha()).toBe(alpha ? 0 : 1);
  } finally {
    s.mesh.geometry.dispose();
    s.material.dispose();
    await renderer.dispose();
  }
}
