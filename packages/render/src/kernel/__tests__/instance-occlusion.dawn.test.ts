import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { expect, it, vi } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight, Instances, Materials, MeshFilter, MeshRenderer } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

async function uncover(draw: boolean) {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  try {
    host.enableTemporalUpscaler({ renderScale: 0.5 }).unwrap();
    if (draw) host.enableOcclusionCull({ draw: true, capacity: 256 }).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 10] } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: 1, aspect: 2, near: 0.1, far: 100 }),
            clearColor: Float32Array.of(0, 0, 0, 1),
          },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: Float32Array.of(0, 0, -1), intensity: 3, castShadow: true },
      })
      .unwrap();
    const material = assets.create(Materials.standard({ baseColor: [0.9, 0.4, 0.1, 1] })).unwrap();
    const renderer = { component: MeshRenderer, data: { materials: [material] } };
    const tile = assets.create(createBoxGeometry(0.5, 0.5, 0.2).unwrap()).unwrap();
    const wall = assets.create(createBoxGeometry(24, 14, 0.2).unwrap()).unwrap();
    const blocker = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 4] } },
        { component: MeshFilter, data: { assetHandle: wall } },
        renderer,
      )
      .unwrap();
    const transforms = new Float32Array(300 * 16);
    for (let i = 0; i < 300; i++) {
      const x = ((i % 20) - 9.5) * 0.8;
      const y = (Math.floor(i / 20) - 7) * 0.65;
      transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1], 16 * i);
    }
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: tile } },
        renderer,
        { component: Instances, data: { transforms } },
      )
      .unwrap();
    async function render(ticket: number) {
      const previous = draw ? host.occlusionStatistics() : undefined;
      host
        .renderWorld(world, {
          width: 256,
          height: 128,
          renderPath: 'forward',
          mrtGBuffer: true,
          // Casting streams use per-member scene rows shared with the opaque draw list.
          virtualShadowMap: {
            enabled: true,
            clipmapLevels: 3,
            maxPhysicalPages: 64,
            firstLevelExtent: 32,
            maxRasterWindows: 16,
          },
          deltaSeconds: 1 / 60,
          elapsedSeconds: ticket / 60,
          readbackTicketId: ticket,
        })
        .unwrap();
      const pixels = (await host.readbackTicket(ticket)).unwrap().pixels;
      // Color and statistics use separate readbacks. Finish both before requesting the next frame.
      if (draw) {
        await vi.waitFor(() => expect(host.occlusionStatistics()).not.toBe(previous), {
          timeout: 5000,
        });
      }
      return pixels;
    }
    await render(1);
    await render(2);
    if (draw) expect(host.occlusionStatistics()?.culled).toBeGreaterThan(0);
    world.despawn(blocker).unwrap();
    const revealed = await render(3);
    if (draw) {
      const stats = host.occlusionStatistics();
      expect(stats?.candidates).toBe(300);
      expect(stats?.rejectedByFirstTest).toBeGreaterThan(0);
      expect(stats?.culled).toBe(0);
    }
    return revealed.slice();
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

it.skipIf(process.env.FORGEAX_SKIP_DAWN === '1')(
  'retests instances on velocity depth and keeps rows beyond verdict capacity',
  async () => {
    const direct = await uncover(false);
    const indirect = await uncover(true);
    expect(direct.some((value, i) => i % 4 === 0 && value > 0)).toBe(true);
    expect(indirect.every((value, i) => value === direct[i])).toBe(true);
  },
  60000,
);
