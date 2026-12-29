import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  ANTIALIAS_NONE,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  Outline,
  perspective,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('draws only the selected silhouette and clears it on Forward and Deferred', async () => {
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

    const mesh = world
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
            antialias: ANTIALIAS_NONE,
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

    const reds = (pixels: ArrayLike<number>) => {
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if ((pixels[i] ?? 0) > 128 && (pixels[i + 1] ?? 0) < 48 && (pixels[i + 2] ?? 0) < 48)
          count++;
      }
      return count;
    };
    for (const path of ['forward', 'deferred'] as const) {
      const off = await render(path);
      expect(reds(off.pixels)).toBe(0);
      world
        .addComponent(cameraEntity, {
          component: Outline,
          data: { entities: [mesh], visibleColor: [1, 0, 0], width: 2 },
        })
        .unwrap();
      const selected = await render(path);
      expect(reds(selected.pixels), selected.passes.join(',')).toBeGreaterThan(24);
      expect(reds(selected.pixels)).toBeLessThan((width * height) / 3);
      const cover = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 1.45], scale: [2, 2, 0.2] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      propagateTransforms(world).unwrap();
      expect(reds((await render(path)).pixels)).toBe(0);
      world.set(cameraEntity, Outline, { occlusion: 2, hiddenColor: [1, 0, 0] }).unwrap();
      expect(reds((await render(path)).pixels)).toBeGreaterThan(24);
      world.despawn(cover).unwrap();
      world.removeComponent(cameraEntity, Outline).unwrap();
      const cleared = await render(path);
      expect(reds(cleared.pixels)).toBe(0);
    }
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
});
