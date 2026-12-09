import * as THREE from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from '@forgeax/engine/three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '@forgeax/engine/three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from '@forgeax/engine/three/addons/postprocessing/UnrealBloomPass.js';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';

/**
 * Direct-Kernel EffectComposer runs built-in native post-processing passes
 * (RenderPass + GTAOPass + UnrealBloomPass + OutputPass) and rejects legacy
 * GLSL ShaderPass cleanly with a structured error.
 */
it('runs native EffectComposer passes and rejects GLSL ShaderPass on dawn', {
  timeout: 120000,
}, async () => {
  const surface = offscreenCanvas(64);
  const renderer = new THREE.WebGLRenderer({
    canvas: surface.canvas as unknown as OffscreenCanvas,
    forgeax: {
      headless: true,
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  renderer.setSize(64, 64, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 50);
  camera.position.z = 3;
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(),
    new THREE.MeshStandardMaterial({ color: 0xffffff }),
  );
  scene.add(box, new THREE.DirectionalLight(0xffffff, 2), new THREE.AmbientLight(0xffffff, 0.3));
  const nativeComposer = new EffectComposer(renderer);
  nativeComposer.addPass(new RenderPass(scene, camera));
  nativeComposer.addPass(new GTAOPass(scene, camera, 64, 64));
  nativeComposer.addPass(new UnrealBloomPass(new THREE.Vector2(64, 64), 0.35, 0.4, 0.8));
  nativeComposer.addPass(new OutputPass());

  const glslComposer = new EffectComposer(renderer);
  glslComposer.addPass(new RenderPass(scene, camera));
  glslComposer.addPass(
    new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader:
        'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader:
        'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tDiffuse, vUv); }',
    }),
  );
  glslComposer.addPass(new OutputPass());
  try {
    for (let frame = 0; frame < 60; frame++) {
      nativeComposer.render();
      await renderer.waitForGPU();
    }
    expect(renderer.inspect().receipt?.presentation).toBe('ready');
    expect(() => glslComposer.render()).toThrow(/EffectComposer GLSL ShaderPass is not supported/);
  } finally {
    nativeComposer.dispose();
    glslComposer.dispose();
    box.geometry.dispose();
    box.material.dispose();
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
      headless: true,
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
