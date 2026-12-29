import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_NONE,
  Camera,
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it, vi } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import testQuality from '../../../../scripts/test/render-quality.json' with { type: 'json' };
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { testAssets } from './helpers/runtime-assets';

it('presents empty, populated, then empty instance holders across completed frames', async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const errors: unknown[] = [];
  const consoleError = vi
    .spyOn(console, 'error')
    .mockImplementation((...args) => errors.push(args));
  try {
    const host = await createKernelCompatRenderer(canvas, {
      renderPlugins: [standard3dBrowserPlugin()],
      bundler: { shaderManifestUrl: '/shaders/manifest.json' },
    });
    if (!host.ok) throw host.error;
    const renderer = host.value.renderer;
    const world = new World();
    const transforms = registerPropagateTransforms(world);
    const mesh = testAssets(world)
      .create(createBoxGeometry(1, 1, 1).unwrap())
      .unwrap();
    const material = testAssets(world)
      .create(Materials.unlit([1, 0, 0, 1]))
      .unwrap();
    const holder = world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
        { component: Instances, data: { transforms: new Float32Array(0) } },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          castShadow: true,
          mapSize: testQuality.shadowMapSize,
          cascadeCount: testQuality.cascadeCount,
          direction: [0, -1, -1],
          intensity: 1,
          color: [1, 1, 1],
        },
      })
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100, antialias: ANTIALIAS_NONE },
        },
      )
      .unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;
    const lease = attached.value;
    const unsubscribe = renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    try {
      for (const matrices of [
        new Float32Array(0),
        new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        new Float32Array(0),
      ]) {
        world.set(holder, Instances, { transforms: matrices }).unwrap();
        let presentation: string | undefined;
        for (let frame = 0; frame < 60; frame++) {
          world.update(1 / 60).unwrap();
          const receipt = await drawReadyFrame(renderer, {
            source: lease,
            camera: { entityKey: camera },
          });
          presentation = receipt.presentation;
        }
        expect(presentation).toBe('ready');
      }
      expect(errors).toEqual([]);
    } finally {
      unsubscribe();
      lease.dispose();
      transforms();
      await renderer.dispose();
    }
  } finally {
    canvas.remove();
    consoleError.mockRestore();
  }
}, 60_000);
