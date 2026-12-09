import * as THREE from '@forgeax/engine/three';
import { expect, it } from 'vitest';
import { readyFrames } from './render.fixture';

const SIZE = 128;

/** The canvas as it stands right after a render call. */
function canvasPixels(canvas: HTMLCanvasElement): Uint8ClampedArray {
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  const context = copy.getContext('2d', { willReadFrequently: true });
  if (context === null) throw new Error('2d context unavailable');
  context.drawImage(canvas, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height).data;
}

/** Sixty completed frames of a spinning lit box, then the canvas of one more frame. */
async function spinningBox(renderBackend: 'webgl2' | 'webgpu') {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const renderer = new THREE.WebGPURenderer({
    canvas,
    antialias: false,
    alpha: false,
    forgeax: { rhiDebug: false, renderer: { renderBackend } },
  });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.z = 4;
  const geometry = new THREE.BoxGeometry(1.6, 1.6, 1.6);
  const material = new THREE.MeshStandardMaterial({ color: 0x50bb80, roughness: 0.6 });
  const mesh = new THREE.Mesh(geometry, material);
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(2, 3, 4);
  scene.add(mesh, sun, new THREE.AmbientLight(0xffffff, 0.4));
  try {
    await renderer.init();
    renderer.setSize(SIZE, SIZE, false);
    renderer.setClearColor(0x102030, 1);
    for (let frame = 0; frame < 60; frame++) {
      mesh.rotation.y = frame * 0.05;
      await readyFrames(renderer, scene, camera);
    }
    renderer.render(scene, camera);
    const pixels = canvasPixels(canvas);
    renderer.setClearColor(0xff0000, 1);
    renderer.clear();
    const cleared = canvasPixels(canvas);
    return { isWebGPU: renderer.backend.isWebGPUBackend, pixels, cleared };
  } finally {
    geometry.dispose();
    material.dispose();
    renderer.dispose();
  }
}

it('renders and clears a moving lit scene on WebGL2 like on WebGPU', {
  timeout: 180000,
}, async () => {
  const gl = await spinningBox('webgl2');
  expect(gl.isWebGPU).toBe(false);
  const centre = ((SIZE >> 1) * SIZE + (SIZE >> 1)) * 4;
  // The box covers the centre in its lit green; a corner shows the blue background.
  expect(gl.pixels[centre + 1] ?? 0).toBeGreaterThan(60);
  expect(gl.pixels[centre + 1] ?? 0).toBeGreaterThan(gl.pixels[centre] ?? 0);
  expect(gl.pixels[2] ?? 0).toBeGreaterThan(gl.pixels[0] ?? 0);
  expect(gl.pixels[1] ?? 0).toBeLessThan(60);
  expect([...gl.cleared.slice(centre, centre + 4)]).toEqual([255, 0, 0, 255]);

  const gpu = await spinningBox('webgpu');
  expect(gpu.isWebGPU).toBe(true);
  let error = 0;
  for (let i = 0; i < gl.pixels.length; i++) {
    error += Math.abs((gl.pixels[i] ?? 0) - (gpu.pixels[i] ?? 0));
  }
  expect([...gl.pixels.slice(0, 4)]).toEqual([...gpu.pixels.slice(0, 4)]);
  expect(error / gl.pixels.length / 255).toBeLessThan(0.02);
});
