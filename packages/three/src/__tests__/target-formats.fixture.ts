import * as THREE from '@forgeax/engine/three';
import { expect } from 'vitest';

/**
 * Render targets in r187's other color storages, each read back in its own
 * component layout, and a readback of a rectangle within a target.
 */
export async function verifyTargetFormats(renderer: THREE.WebGPURenderer) {
  await renderer.init();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;
  const scene = new THREE.Scene();
  const color = new THREE.Color(0.25, 0.5, 0.75);
  // The left half of each target; the right half keeps the clear color.
  const half = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 2),
    new THREE.MeshBasicMaterial({ color }),
  );
  half.position.x = -0.5;
  scene.add(half);
  renderer.setClearColor(0x000000, 0);
  const draw = async (target: THREE.RenderTarget) => {
    renderer.setRenderTarget(target);
    await renderer.renderAsync(scene, camera);
    renderer.setRenderTarget(null);
    return renderer.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height);
  };
  const close = (actual: number, expected: number, tolerance: number) =>
    expect(Math.abs(actual - expected), `${actual} vs ${expected}`).toBeLessThanOrEqual(tolerance);
  const targets: THREE.RenderTarget[] = [];
  const make = (format: THREE.PixelFormat, type: THREE.TextureDataType) => {
    const target = new THREE.RenderTarget(8, 4, { format, type, depthBuffer: false });
    targets.push(target);
    return target;
  };
  try {
    // One half float per texel.
    const red = (await draw(make(THREE.RedFormat, THREE.HalfFloatType))) as Uint16Array;
    expect(red).toBeInstanceOf(Uint16Array);
    expect(red.length).toBe(8 * 4);
    close(THREE.DataUtils.fromHalfFloat(red[0] ?? 0), 0.25, 0.002);
    close(THREE.DataUtils.fromHalfFloat(red[7] ?? 0), 0, 0);
    // Two unsigned bytes per texel.
    const rg = (await draw(make(THREE.RGFormat, THREE.UnsignedByteType))) as Uint8Array;
    expect(rg.length).toBe(8 * 4 * 2);
    close(rg[0] ?? 0, 64, 1);
    close(rg[1] ?? 0, 128, 1);
    close(rg[14] ?? 0, 0, 0);
    // A rectangle straddling the edge of the drawn half, rows from the top.
    const rgba = make(THREE.RGBAFormat, THREE.UnsignedByteType);
    await draw(rgba);
    const rectangle = (await renderer.readRenderTargetPixelsAsync(rgba, 2, 1, 4, 2)) as Uint8Array;
    expect(rectangle.length).toBe(4 * 2 * 4);
    for (const row of [0, 1]) {
      close(rectangle[(row * 4 + 1) * 4] ?? 0, 64, 1);
      close(rectangle[(row * 4 + 2) * 4] ?? 0, 0, 0);
    }
    await expect(renderer.readRenderTargetPixelsAsync(rgba, 6, 0, 4, 1)).rejects.toThrow(
      /readback rectangle/,
    );
    // Full floats, where the device filters and blends them.
    const floats = make(THREE.RGBAFormat, THREE.FloatType);
    const filterable = ['float32-filterable', 'float32-blendable'].every((feature) =>
      renderer.hasFeature(feature),
    );
    if (filterable) {
      const values = (await draw(floats)) as Float32Array;
      expect(values).toBeInstanceOf(Float32Array);
      for (const [index, expected] of [0.25, 0.5, 0.75, 1].entries())
        close(values[index] ?? 0, expected, 1e-6);
    } else {
      await expect(draw(floats)).rejects.toThrow(/float32-filterable/);
    }
    // WebGPU never multisamples 32-bit float color.
    const multisampled = new THREE.RenderTarget(8, 4, {
      type: THREE.FloatType,
      samples: 4,
    });
    targets.push(multisampled);
    expect(() => renderer.setRenderTarget(multisampled)).toThrow(/cannot be multisampled/);
  } finally {
    renderer.setRenderTarget(null);
    for (const target of targets) target.dispose();
    half.geometry.dispose();
    half.material.dispose();
  }
}

/**
 * A target drawn through its own viewport and scissor, counted from its
 * bottom-left corner as in r187: a clear fills the target, the draw its viewport.
 */
export async function verifyTargetViewports(renderer: THREE.WebGPURenderer) {
  await renderer.init();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;
  const material = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  const scene = new THREE.Scene();
  scene.add(quad);
  const target = new THREE.RenderTarget(16, 8, { depthBuffer: false });
  renderer.setClearColor(0x000000, 0);
  const texel = (pixels: Uint8Array, column: number, row: number) =>
    Array.from(pixels.subarray((row * 16 + column) * 4, (row * 16 + column) * 4 + 3));
  try {
    renderer.setRenderTarget(target);
    // The left half; the clear fills the whole target first.
    target.viewport.set(0, 0, 8, 8);
    await renderer.renderAsync(scene, camera);
    // The top-right quadrant only: the scissor box clips the right-half viewport.
    renderer.autoClear = false;
    material.color.set(0x00ff00);
    target.viewport.set(8, 0, 8, 8);
    target.scissor.set(8, 4, 8, 4);
    target.scissorTest = true;
    await renderer.renderAsync(scene, camera);
    const pixels = (await renderer.readRenderTargetPixelsAsync(target, 0, 0, 16, 8)) as Uint8Array;
    // Rows run from the top.
    expect(texel(pixels, 2, 6)).toEqual([255, 0, 0]);
    expect(texel(pixels, 12, 1)).toEqual([0, 255, 0]);
    expect(texel(pixels, 12, 6)).toEqual([0, 0, 0]);
    // A clear inside a scissor box would clear the whole target natively.
    renderer.autoClear = true;
    await expect(renderer.renderAsync(scene, camera)).rejects.toThrow(/inside a scissor box/);
  } finally {
    renderer.autoClear = true;
    renderer.setRenderTarget(null);
    target.dispose();
    quad.geometry.dispose();
    material.dispose();
  }
}
