import * as THREE from '@forgeax/engine/three';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { displayPixels, readyFrames } from './render.fixture';

const SIZE = 128;
const COLUMNS = 4;

// Untextured materials share one bind group per uniform page and select their parameter block
// with a dynamic offset. Each column must keep its own color through in-place edits, texture
// assignment, disposal and block reuse.
it('materials sharing a bind group keep their own parameters on dawn', {
  timeout: 120000,
}, async () => {
  const surface = offscreenCanvas(SIZE);
  const renderer = new THREE.WebGPURenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      headless: true,
      bundler: {
        shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
      },
    },
  });
  try {
    await renderer.init();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0, 0, 0);
    const camera = new THREE.OrthographicCamera(0, COLUMNS, 1, 0, 0.1, 10);
    camera.position.z = 5;
    const geometry = new THREE.PlaneGeometry(0.8, 0.8);
    const meshes = [0xff0000, 0x00ff00, 0x0000ff, 0xffff00].map((color, column) => {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color }));
      mesh.position.set(column + 0.5, 0.5, 0);
      scene.add(mesh);
      return mesh;
    });
    const columns = async () => {
      const pixels = displayPixels(await renderer.captureFrame(scene, camera));
      return meshes.map((_, column) => {
        const x = Math.floor(((column + 0.5) / COLUMNS) * SIZE);
        const o = ((SIZE / 2) * SIZE + x) * 4;
        return [pixels[o], pixels[o + 1], pixels[o + 2]].join(',');
      });
    };
    const RED = '255,0,0';
    const GREEN = '0,255,0';
    const BLUE = '0,0,255';
    const YELLOW = '255,255,0';
    const CYAN = '0,255,255';
    const MAGENTA = '255,0,255';
    const material = (column: number) =>
      (meshes[column] as THREE.Mesh).material as THREE.MeshBasicMaterial;

    await readyFrames(renderer, scene, camera, 4);
    expect(await columns()).toEqual([RED, GREEN, BLUE, YELLOW]);

    // An in-place edit writes only its own block.
    material(1).color.set(0x00ffff);
    expect(await columns()).toEqual([RED, CYAN, BLUE, YELLOW]);

    // A textured material leaves the shared group; its neighbours stay on it.
    const texture = new THREE.DataTexture(new Uint8Array([255, 0, 255, 255]), 1, 1);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
    material(2).color.set(0xffffff);
    material(2).map = texture;
    material(2).needsUpdate = true;
    expect(await columns()).toEqual([RED, CYAN, MAGENTA, YELLOW]);

    // A disposed material's block is reused by its replacement.
    material(0).dispose();
    (meshes[0] as THREE.Mesh).material = new THREE.MeshBasicMaterial({ color: 0x00ff00 });
    expect(await columns()).toEqual([GREEN, CYAN, MAGENTA, YELLOW]);

    // Removing the texture returns the material to the shared group.
    material(2).map = null;
    material(2).color.set(0x0000ff);
    material(2).needsUpdate = true;
    texture.dispose();
    expect(await columns()).toEqual([GREEN, CYAN, BLUE, YELLOW]);
  } finally {
    await renderer.dispose();
    surface.destroy();
  }
});
