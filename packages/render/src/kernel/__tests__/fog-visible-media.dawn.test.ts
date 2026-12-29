import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  ShadowParticipation,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('keeps Forward VSM fog samples stable as another chamber enters and leaves the view', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const assets = new AssetRegistry();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 512,
  }).unwrap();
  try {
    const world = new World({ assets });
    const width = 128,
      height = 96;
    const eye = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        {
          component: Camera,
          data: perspective({ fov: 1, near: 0.1, far: 80, aspect: width / height }),
        },
      )
      .unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.4, -1, -0.1],
          intensity: 16,
          castShadow: true,
          mapSize: 512,
          shadowDistance: 47,
        },
      })
      .unwrap();
    const stone = assets.create(Materials.standard({ baseColor: [0.01, 0.01, 0.01, 1] })).unwrap();
    function rock(y: number, z: number, w: number, h: number, d: number, cast: boolean) {
      const mesh = assets.create(createBoxGeometry(w, h, d).unwrap()).unwrap();
      return world
        .spawn(
          { component: Transform, data: { pos: [0, y, z] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [stone] } },
          { component: ShadowParticipation, data: { cast, receive: false } },
        )
        .unwrap();
    }
    // The wall clips the fog interval. Only the fog receives the slab shadow.
    rock(0, -14, 46, 26, 0.2, false);
    const caster = rock(3, -9, 12, 0.4, 1, true);
    const density = assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '3d', extent: { width: 32, height: 32, depth: 32 } },
        format: 'r8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array(32 ** 3).fill(255),
      })
      .unwrap();
    const chamber = (x: number, z: number) =>
      world
        .spawn({
          component: VolumetricFog,
          data: {
            light: sun,
            density,
            sampling: VolumetricFogSamplingValue.density,
            boundsMin: [x - 9, -5, z - 8],
            boundsMax: [x + 9, 5, z + 8],
            extinction: [0.05, 0.05, 0.05],
            albedo: [0.95, 0.82, 0.64],
            anisotropy: 0.2,
            maxDistance: 40,
          },
        })
        .unwrap();
    let ticket = 0;
    async function draw(x: number, owners: number, history: boolean, culled = false) {
      world.set(eye, Transform, { pos: [x, 0, 0] }).unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      host
        .renderWorld(world, {
          width,
          height,
          renderPath: 'forward',
          mrtGBuffer: true,
          contactShadows: false,
          hwrtDirectionalShadow: false,
          virtualShadowMap: {
            enabled: true,
            clipmapLevels: 3,
            maxPhysicalPages: 256,
            firstLevelExtent: 32,
            maxRasterWindows: 128,
          },
          deltaSeconds: 1 / 60,
          readbackTicketId: ++ticket,
        })
        .unwrap();
      const rb = (await host.readbackTicket(ticket)).unwrap();
      expect(host.getExecutedPassNames().includes('volume-inject')).toBe(!culled);
      expect(host.getExecutedPassNames()).toContain('vsm-directional-projection');
      const info = host.inspectVolumetricFog();
      expect(info?.ownerCount).toBe(owners);
      expect(info?.frustumCulled).toBe(culled);
      expect(info?.historyValid).toBe(history);
      if (!culled && info !== undefined)
        expect
          .soft(info.resourceFacts.scratchBytes)
          .toBe(info.froxelExtent.width * info.froxelExtent.height * info.froxelExtent.depth * 16);
      return new Uint8Array(rb.pixels);
    }
    const changes = (a: Uint8Array, b: Uint8Array, columns = width) => {
      let count = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < columns; x++) {
          const red = (y * width + x) * 4;
          if (Math.abs((a[red] ?? 0) - (b[red] ?? 0)) > 1) count++;
        }
      }
      return count;
    };

    chamber(0, -10);
    const single = await draw(0, 1, false);
    const right = await draw(6, 1, true);
    const back = await draw(0, 1, true);

    // The side box starts beyond the right frustum plane, the third is behind us.
    const side = chamber(23, -10);
    const rear = chamber(0, 15);
    const many = await draw(0, 3, false);
    const entry = await draw(6, 3, true);
    const exit = await draw(0, 3, true);
    expect.soft(changes(single, many)).toBe(0);
    // The side chamber reaches only the right edge. Its light must appear
    // without changing the clipped integral on the left or its history.
    expect.soft(changes(right, entry)).toBeGreaterThan(100);
    expect.soft(changes(right, entry, 88)).toBe(0);
    expect.soft(changes(back, exit)).toBe(0);

    // No visible owner suspends all fog work. Re-entry starts a fresh history.
    await draw(80, 3, false, true);
    expect.soft(changes(single, await draw(0, 3, false))).toBe(0);
    world.despawn(side).unwrap();
    world.despawn(rear).unwrap();
    const restored = await draw(0, 1, false);
    expect.soft(changes(single, restored)).toBe(0);
    world.set(caster, ShadowParticipation, { cast: false }).unwrap();
    const lit = await draw(0, 1, true);
    expect.soft(changes(restored, lit)).toBeGreaterThan(100);

    // Coincident entry and exit planes must accumulate both media.
    chamber(0, -10);
    expect.soft(changes(lit, await draw(0, 2, false))).toBeGreaterThan(100);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
    native.destroy();
    assets.dispose();
  }
});
