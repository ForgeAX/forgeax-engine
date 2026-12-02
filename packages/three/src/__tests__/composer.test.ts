import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { PerspectiveCamera, Scene, Vector2 } from 'three/src/Three.Core.js';
import { expect, it, vi } from 'vitest';
import { EffectComposer } from '../addons/postprocessing/EffectComposer';
import { renderThreePostProcessing } from '../post-processing';
import type { WebGPURenderer } from '../renderer';

it('maps the current Three r187 Bloom strength to native HDR gain', () => {
  const render = vi.fn<WebGPURenderer[typeof renderThreePostProcessing]>();
  const renderer = {
    getSize: (size: Vector2) => size.set(32, 32),
    getPixelRatio: () => 1,
    [renderThreePostProcessing]: render,
  } as unknown as WebGPURenderer;
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const composer = new EffectComposer(renderer);
  const bloom = new UnrealBloomPass(new Vector2(32, 32), 0.5, 0.7, 1.1);
  const output = new OutputPass();
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(bloom);
  composer.addPass(output);
  try {
    composer.render();
    expect(render).toHaveBeenNthCalledWith(1, scene, camera, {
      bloom: { intensity: 4.5, radius: 0.7, threshold: 1.1 },
    });
    expect(bloom.strength).toBe(0.5);

    bloom.strength = 0.125;
    composer.render();
    expect(render).toHaveBeenNthCalledWith(2, scene, camera, {
      bloom: { intensity: 1.125, radius: 0.7, threshold: 1.1 },
    });
  } finally {
    composer.dispose();
    bloom.dispose();
    output.dispose();
  }
});

it('orders fullscreen passes on both sides of the output transform', async () => {
  const { ShaderPass } = await import('three/examples/jsm/postprocessing/ShaderPass.js');
  const render = vi.fn<WebGPURenderer[typeof renderThreePostProcessing]>();
  const renderer = {
    getSize: (size: Vector2) => size.set(32, 32),
    getPixelRatio: () => 1,
    [renderThreePostProcessing]: render,
  } as unknown as WebGPURenderer;
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const shader = {
    uniforms: { tDiffuse: { value: null } },
    vertexShader:
      'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }',
    fragmentShader:
      'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tDiffuse, vUv); }',
  };
  const composer = new EffectComposer(renderer);
  const linear = new ShaderPass(shader);
  const skipped = new ShaderPass(shader);
  skipped.enabled = false;
  const display = new ShaderPass(shader);
  const output = new OutputPass();
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(linear);
  composer.addPass(skipped);
  composer.addPass(output);
  composer.addPass(display);
  try {
    composer.render();
    expect(render).toHaveBeenCalledWith(scene, camera, {
      fullscreen: [
        { pass: linear, stage: 'before-output' },
        { pass: display, stage: 'after-output' },
      ],
    });
    // Native Bloom runs before the output transform; after it, it has no place.
    composer.addPass(new UnrealBloomPass(new Vector2(32, 32), 0.5, 0.7, 1.1));
    expect(() => composer.render()).toThrow(/pass or ordering: UnrealBloomPass/);
  } finally {
    composer.dispose();
    for (const pass of [linear, skipped, display, output]) pass.dispose();
  }
});

it('floors fractional pixel extents on setSize and setPixelRatio', () => {
  const renderer = {
    getSize: (size: Vector2) => size.set(1280, 720),
    getPixelRatio: () => 0.77,
    [renderThreePostProcessing]: vi.fn(),
  } as unknown as WebGPURenderer;
  const composer = new EffectComposer(renderer);
  try {
    expect(composer.readBuffer.width).toBe(Math.floor(1280 * 0.77));
    expect(composer.readBuffer.height).toBe(Math.floor(720 * 0.77));
    expect(Number.isInteger(composer.readBuffer.width)).toBe(true);
    expect(Number.isInteger(composer.readBuffer.height)).toBe(true);
    composer.setPixelRatio(0.63);
    expect(composer.writeBuffer.width).toBe(Math.floor(1280 * 0.63));
    expect(composer.writeBuffer.height).toBe(Math.floor(720 * 0.63));
    composer.setSize(1, 1);
    composer.setPixelRatio(0.1);
    expect(composer.readBuffer.width).toBe(1);
    expect(composer.readBuffer.height).toBe(1);
  } finally {
    composer.dispose();
  }
});
