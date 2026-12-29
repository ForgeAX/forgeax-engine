import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_SMAA,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('autowires UE 5.9 SMAA 3-pass pipeline from ECS Camera.antialias = ANTIALIAS_SMAA on Forward and Deferred with zero validation errors', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const width = 64;
  const height = 64;
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    autoSyncAssets: true,
    autoSyncEcsFeatures: true,
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const meshHandle = assets.create(createBoxGeometry(1.4, 1.4, 1.4).unwrap()).unwrap();
    const matHandle = assets
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], emissive: [1, 1, 1], roughness: 0.8 }))
      .unwrap();

    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [0, 0, 0],
            // 35-degree Z rotation to produce clear diagonal edges
            quat: [0, 0, Math.sin(0.3), Math.cos(0.3)],
          },
        },
        { component: MeshFilter, data: { assetHandle: meshHandle } },
        { component: MeshRenderer, data: { materials: [matHandle] } },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, 0, -1], color: [1, 1, 1], intensity: 2 },
      })
      .unwrap();

    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 3.2] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
            clearColor: new Float32Array([0, 0, 0, 1]),
            antialias: ANTIALIAS_SMAA,
            tonemap: 0,
          },
        },
      )
      .unwrap();

    propagateTransforms(world).unwrap();

    let ticket = 700;
    async function render(renderPath: 'forward' | 'deferred') {
      const id = ++ticket;
      host.renderWorld(world, { width, height, renderPath, readbackTicketId: id }).unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      const passes = host.getExecutedPassNames();
      return { passes, pixels };
    }

    for (const renderPath of ['forward', 'deferred'] as const) {
      const smaa = await render(renderPath);
      expect(smaa.passes).toContain('standard-grade');
      expect(smaa.passes).toContain('kernel.smaa.edges-pass');
      expect(smaa.passes).toContain('kernel.smaa.weights-pass');
      expect(smaa.passes).toContain('kernel.smaa.blend-pass');
      expect(smaa.passes.indexOf('standard-grade')).toBeLessThan(
        smaa.passes.indexOf('kernel.smaa.edges-pass'),
      );
      expect(smaa.passes.indexOf('kernel.smaa.edges-pass')).toBeLessThan(
        smaa.passes.indexOf('kernel.smaa.weights-pass'),
      );
      expect(smaa.passes.indexOf('kernel.smaa.weights-pass')).toBeLessThan(
        smaa.passes.indexOf('kernel.smaa.blend-pass'),
      );

      let intermediateCount = 0;
      for (let i = 0; i < smaa.pixels.length; i += 4) {
        const r = smaa.pixels[i] ?? 0;
        if (r > 15 && r < 240) intermediateCount += 1;
      }
      expect(intermediateCount).toBeGreaterThan(10);
    }

    // Switching back to ANTIALIAS_NONE disables kernel.smaa cleanly
    world.set(cameraEntity, Camera, { antialias: ANTIALIAS_NONE }).unwrap();
    const off = await render('forward');
    expect(off.passes).not.toContain('kernel.smaa.edges-pass');
    expect(off.passes).not.toContain('kernel.smaa.weights-pass');
    expect(off.passes).not.toContain('kernel.smaa.blend-pass');

    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
});
