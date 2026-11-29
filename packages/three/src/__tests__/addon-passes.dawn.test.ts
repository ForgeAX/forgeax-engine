import * as THREE from '@forgeax/engine/three';
import { BloomPass } from '@forgeax/engine/three/addons/postprocessing/BloomPass.js';
import { BokehPass } from '@forgeax/engine/three/addons/postprocessing/BokehPass.js';
import { ClearPass } from '@forgeax/engine/three/addons/postprocessing/ClearPass.js';
import { DotScreenPass } from '@forgeax/engine/three/addons/postprocessing/DotScreenPass.js';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { FilmPass } from '@forgeax/engine/three/addons/postprocessing/FilmPass.js';
import { FXAAPass } from '@forgeax/engine/three/addons/postprocessing/FXAAPass.js';
import { GlitchPass } from '@forgeax/engine/three/addons/postprocessing/GlitchPass.js';
import { HalftonePass } from '@forgeax/engine/three/addons/postprocessing/HalftonePass.js';
import { LUTPass } from '@forgeax/engine/three/addons/postprocessing/LUTPass.js';
import { OutlinePass } from '@forgeax/engine/three/addons/postprocessing/OutlinePass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import type { Pass } from '@forgeax/engine/three/addons/postprocessing/Pass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { RenderPixelatedPass } from '@forgeax/engine/three/addons/postprocessing/RenderPixelatedPass.js';
import { SAOPass } from '@forgeax/engine/three/addons/postprocessing/SAOPass.js';
import { SavePass } from '@forgeax/engine/three/addons/postprocessing/SavePass.js';
import { SSAOPass } from '@forgeax/engine/three/addons/postprocessing/SSAOPass.js';
import { SSRPass } from '@forgeax/engine/three/addons/postprocessing/SSRPass.js';
import { TexturePass } from '@forgeax/engine/three/addons/postprocessing/TexturePass.js';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';

/**
 * r187 passes the native frame does not express run as written, each a chain
 * of render targets and GLSL programs drawn by the compatibility renderer.
 * This gate covers that they compile and run frame after frame; their pixels
 * are r187's own programs and are not compared here.
 */
it('runs r187 post-processing passes as written on dawn', { timeout: 300000 }, async () => {
  const surface = offscreenCanvas(64);
  const renderer = new THREE.WebGLRenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  renderer.setSize(64, 64, false);
  const lut = new THREE.Data3DTexture(new Uint8Array(32).fill(255), 2, 2, 2);
  lut.needsUpdate = true;
  const image = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
  image.needsUpdate = true;
  const passes: [string, (scene: THREE.Scene, camera: THREE.Camera) => Pass][] = [
    ['FilmPass', () => new FilmPass(0.5, true)],
    ['DotScreenPass', () => new DotScreenPass()],
    ['GlitchPass', () => new GlitchPass()],
    ['HalftonePass', () => new HalftonePass({})],
    ['RenderPixelatedPass', (scene, camera) => new RenderPixelatedPass(4, scene, camera)],
    ['TexturePass', () => new TexturePass(image)],
    ['ClearPass', () => new ClearPass()],
    ['SavePass', () => new SavePass()],
    ['BloomPass', () => new BloomPass()],
    ['LUTPass', () => new LUTPass({ lut, intensity: 1 })],
    ['FXAAPass', () => new FXAAPass()],
    [
      'BokehPass',
      (scene, camera) => new BokehPass(scene, camera, { focus: 3, aperture: 0.025, maxblur: 0.01 }),
    ],
    ['SSAOPass', (scene, camera) => new SSAOPass(scene, camera, 64, 64)],
    ['SAOPass', (scene, camera) => new SAOPass(scene, camera)],
    [
      'SSRPass',
      (scene, camera) =>
        new SSRPass({
          renderer: renderer as never,
          scene,
          camera,
          width: 64,
          height: 64,
          selects: null,
          groundReflector: null,
        }),
    ],
    [
      'OutlinePass',
      (scene, camera) =>
        new OutlinePass(new THREE.Vector2(64, 64), scene, camera, [...scene.children]),
    ],
  ];
  const results: Record<string, string> = {};
  try {
    for (const [name, make] of passes) {
      renderer.autoClear = true;
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
      camera.position.z = 3;
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshStandardMaterial({ color: 0xffffff }),
      );
      scene.add(
        box,
        new THREE.DirectionalLight(0xffffff, 2),
        new THREE.AmbientLight(0xffffff, 0.3),
      );
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(scene, camera));
      composer.addPass(make(scene, camera));
      composer.addPass(new OutputPass());
      try {
        for (let frame = 0; frame < 60; frame++) {
          composer.render();
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        results[name] = 'ran';
      } catch (error) {
        results[name] = String(error instanceof Error ? error.message : error).split('\n')[0] ?? '';
      } finally {
        composer.dispose();
        box.geometry.dispose();
        box.material.dispose();
      }
    }
    expect(results).toEqual(Object.fromEntries(passes.map(([name]) => [name, 'ran'])));
  } finally {
    lut.dispose();
    image.dispose();
    await renderer.dispose();
    surface.destroy();
  }
});

/**
 * r187 draws a MeshDepthMaterial with ShaderLib's depth program: with basic
 * packing a fragment's color is one minus its WebGL window depth.
 */
it('draws MeshDepthMaterial as r187 depth on dawn', { timeout: 120000 }, async () => {
  const surface = offscreenCanvas(16);
  const renderer = new THREE.WebGLRenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  renderer.setSize(16, 16, false);
  const target = new THREE.RenderTarget(16, 16, { type: THREE.FloatType });
  const near = 1;
  const far = 10;
  const distance = 4;
  const camera = new THREE.PerspectiveCamera(60, 1, near, far);
  const scene = new THREE.Scene();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshBasicMaterial());
  plane.position.z = -distance;
  scene.add(plane);
  scene.overrideMaterial = new THREE.MeshDepthMaterial();
  try {
    // The program compiles off the frame; the plane joins once it exists.
    let pixels: ArrayLike<number> = new Float32Array(4);
    for (let frame = 0; frame < 200 && pixels[0] === 0; frame++) {
      renderer.setRenderTarget(target);
      await renderer.renderAsync(scene, camera);
      renderer.setRenderTarget(null);
      pixels = (await renderer.readRenderTargetPixelsAsync(
        target,
        8,
        8,
        1,
        1,
      )) as ArrayLike<number>;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const ndc = (far + near) / (far - near) - (2 * far * near) / ((far - near) * distance);
    const expected = 1 - (0.5 * ndc + 0.5);
    expect(pixels[0]).toBeCloseTo(expected, 3);
    expect(pixels[3]).toBeCloseTo(1, 5);
  } finally {
    scene.overrideMaterial.dispose();
    plane.geometry.dispose();
    target.dispose();
    await renderer.dispose();
    surface.destroy();
  }
});
