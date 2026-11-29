import * as THREE from '@forgeax/engine/three';
import { expect } from 'vitest';
import { displayPixels, readyFrames, SIZE } from './render.fixture';

const TARGET = 64;
/** The display quad covers this many pixels, so each one spans 16 target texels. */
const QUAD = 4;

/**
 * A target whose level 0 holds vertical stripes: 4 lit texels in every 16.
 * Minified 16x, a generated chain averages each display pixel to 0.25, while
 * level 0 alone is sampled between unlit texels and stays black.
 */
export async function verifyTargetMips(
  renderer: THREE.WebGPURenderer,
  evidence: (name: string, capture: THREE.ThreeFrameCapture) => Promise<void>,
) {
  const stripes = new Uint8Array(TARGET * 4);
  for (let x = 0; x < TARGET; x++)
    stripes.set(x % 16 < 4 ? [255, 255, 255, 255] : [0, 0, 0, 255], x * 4);
  const pattern = new THREE.DataTexture(stripes, TARGET, 1);
  pattern.magFilter = pattern.minFilter = THREE.NearestFilter;
  pattern.needsUpdate = true;
  const options = { type: THREE.HalfFloatType, depthBuffer: false } as const;
  const mipped = new THREE.RenderTarget(TARGET, TARGET, {
    ...options,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  const single = new THREE.RenderTarget(TARGET, TARGET, { ...options, generateMipmaps: false });
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const fill = new THREE.PlaneGeometry(2, 2);
  const small = new THREE.PlaneGeometry((2 * QUAD) / SIZE, (2 * QUAD) / SIZE);
  const sourceMaterial = new THREE.MeshBasicMaterial({ map: pattern });
  const displayMaterial = new THREE.MeshBasicMaterial({ map: mipped.texture });
  const source = new THREE.Scene();
  source.add(new THREE.Mesh(fill, sourceMaterial));
  const display = new THREE.Scene();
  display.add(new THREE.Mesh(small, displayMaterial));
  /** Linear red of the display pixel just inside the quad's centre. */
  const sample = async (name: string, target: THREE.RenderTarget) => {
    renderer.setRenderTarget(target);
    await renderer.renderAsync(source, camera);
    renderer.setRenderTarget(null);
    displayMaterial.map = target.texture;
    await readyFrames(renderer, display, camera, 1);
    const capture = await renderer.captureFrame(display, camera);
    await evidence(name, capture);
    const pixel = (SIZE / 2 - 1) * SIZE + SIZE / 2 - 1;
    const encoded = (displayPixels(capture)[pixel * 4] ?? 0) / 255;
    return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
  };
  try {
    await renderer.init();
    renderer.setClearColor(0x000000, 1);
    const generated = await sample('target-mips-generated', mipped);
    expect(generated).toBeGreaterThan(0.15);
    expect(generated).toBeLessThan(0.35);
    expect(await sample('target-mips-level-0', single)).toBeLessThan(0.05);
    // A mip filter without a generated chain stays a structured rejection.
    single.texture.minFilter = THREE.LinearMipmapLinearFilter;
    renderer.setRenderTarget(null);
    expect(() => renderer.render(display, camera)).toThrow(/requires generateMipmaps/);
  } finally {
    renderer.setRenderTarget(null);
    mipped.dispose();
    single.dispose();
    pattern.dispose();
    fill.dispose();
    small.dispose();
    sourceMaterial.dispose();
    displayMaterial.dispose();
  }
}
