import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  Fog,
  MeshFilter,
  MeshRenderer,
  perspective,
  TONEMAP_NONE,
  VolumetricFog,
  VolumetricFogSamplingValue,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

it('excludes the occupied view depth from analytical height fog as the receiver moves', async () => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 128,
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  try {
    const camera = world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 100 }),
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    const mesh = assets.create(createBoxGeometry(60, 60, 1).unwrap()).unwrap();
    const material = assets.create(Materials.unlit([1, 1, 1, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(0, 0, -11.5) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    const volume = {
      component: VolumetricFog,
      data: {
        extinction: Float32Array.of(0.1, 0.1, 0.1),
        albedo: Float32Array.of(0, 0, 0),
        sampling: VolumetricFogSamplingValue.uniform,
        maxDistance: 10,
        heightFalloff: 0,
      },
    };
    const medium = world.spawn(volume).unwrap();
    let ticket = 300;
    const sample = async (depth: number) => {
      world.set(camera, Transform, { pos: Float32Array.of(0, 0, depth - 11) }).unwrap();
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          readbackTicketId: ++ticket,
          renderPath: 'deferred',
        })
        .unwrap();
      const result = (await host.readbackTicket(ticket)).unwrap();
      return [32, 58].map((x) => result.pixels[(32 * 64 + x) * 4] ?? 0);
    };
    // Match the history input to each approach, including the return from behind the plane.
    await sample(20);
    const near = await sample(5);
    const boundary = await sample(10);
    const beyond = await sample(20);
    world
      .addComponent(medium, {
        component: Fog,
        data: { density: 0.2 * Math.LN2 * Math.LN2, heightFalloff: 0 },
      })
      .unwrap();
    const inside = await sample(5);
    const at = await sample(10);
    const outside = await sample(20);
    const back = await sample(5);
    world.set(medium, VolumetricFog, { maxDistance: 5 }).unwrap();
    const changed = await sample(10);
    world.set(medium, VolumetricFog, { maxDistance: 10 }).unwrap();
    const reset = await sample(10);
    world.removeComponent(medium, VolumetricFog).unwrap();
    const fallback = await sample(5);
    const full = await sample(10);
    world.addComponent(medium, volume).unwrap();
    const restored = await sample(10);
    expect(inside).toEqual(near);
    expect(at).toEqual(boundary);
    expect(back).toEqual(near);
    // White receiver, pure absorption, no lights. Convert Beer transmittance to the output code.
    const red = (opticalDepth: number) =>
      Math.round(255 * (1.055 * Math.exp(-opticalDepth / 2.4) - 0.055));
    const check = (pixels: number[], depth: number) => {
      for (const [i, x] of [32, 58].entries()) {
        const ray = Math.hypot(1, (x + 0.5) / 32 - 1, 0.5 / 32);
        expect(Math.abs((pixels[i] ?? 0) - red(ray * depth))).toBeLessThanOrEqual(1);
      }
    };
    const analytic = 0.2 * Math.LN2 * Math.LN2;
    // Reset and reattachment have different history from the moving approach.
    // Compare each readback to the same physical boundary transmittance.
    check(boundary, 0.1 * (10 - 0.1));
    check(reset, 0.1 * (10 - 0.1));
    check(restored, 0.1 * (10 - 0.1));
    check(beyond, 0.1 * (10 - 0.1));
    check(outside, 0.1 * (10 - 0.1) + 10 * analytic);
    check(changed, 0.1 * (5 - 0.1) + 5 * analytic);
    check(fallback, 5 * analytic);
    check(full, 10 * analytic);
    const local = world
      .spawn({
        component: VolumetricFog,
        data: {
          ...volume.data,
          boundsMin: Float32Array.of(-6, -6, -4),
          boundsMax: Float32Array.of(6, 6, -2),
        },
      })
      .unwrap();
    const mixed = await sample(10);
    check(mixed, 0.1 * (10 - 0.1) + 0.1 * 2);
    world.removeComponent(medium, VolumetricFog).unwrap();
    const localOnly = await sample(10);
    check(localOnly, analytic * 10 + 0.1 * 2);
    world.removeComponent(local, VolumetricFog).unwrap();
    world.addComponent(medium, volume).unwrap();
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const airAt = await sample(10);
    const airOutside = await sample(20);
    world.set(medium, Fog, { maxOpacity: 0 }).unwrap();
    const airNone = await sample(20);
    check(airAt, 0.1 * (10 - 0.1));
    for (const [i, v] of airOutside.entries()) expect(v).toBeLessThan(airNone[i] ?? 0);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
    assets.dispose();
  }
});

it.each([
  false,
  true,
])('keeps the 60 m plane fixed for moving receivers at the default height profile (sun=%s)', async (sun) => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 128,
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  try {
    const camera = world
      .spawn(
        { component: Transform, data: { pos: Float32Array.of(0, 0, 0) } },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 2, aspect: 1, near: 0.1, far: 250 }),
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    const mesh = assets.create(createBoxGeometry(150, 300, 1).unwrap()).unwrap();
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    // Same overhead source as height-fog.dawn.test.ts. Its direction is
    // tangent to the receiver faces, so it illuminates the air without
    // adding a diffuse term on the Standard card.
    if (sun) {
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: Float32Array.of(0, -1, 0),
            intensity: 4,
          },
        })
        .unwrap();
    }
    const materials = [
      Materials.unlit([1, 1, 1, 1]),
      Materials.standard({ baseColor: [1, 1, 1, 1] }),
    ];
    for (const [i, material] of materials.entries()) {
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(i === 0 ? -75 : 75, 0, -65.5) } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [assets.create(material).unwrap()] } },
        )
        .unwrap();
    }
    const medium = world
      .spawn({
        component: VolumetricFog,
        data: {
          sampling: VolumetricFogSamplingValue.uniform,
          extinction: Float32Array.of(0.001, 0.001, 0.001),
          heightFalloff: 0.02 * Math.LN2,
          albedo: Float32Array.of(1, 1, 1),
          anisotropy: 0.2,
          maxDistance: 60,
        },
      })
      .unwrap();
    let ticket = 500;
    const sample = async (depth: number) => {
      world.set(camera, Transform, { pos: Float32Array.of(0, 0, depth - 65) }).unwrap();
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          readbackTicketId: ++ticket,
        })
        .unwrap();
      const { pixels } = (await host.readbackTicket(ticket)).unwrap();
      return [12, 32, 51].flatMap((y) => [8, 55].map((x) => pixels[(y * 64 + x) * 4] ?? 0));
    };
    const move = async () => {
      await sample(120);
      const rows = [];
      for (const depth of [30, 60, 120, 60, 30]) rows.push(await sample(depth));
      return rows;
    };
    const finite = await move();
    world.addComponent(medium, { component: Fog, data: {} }).unwrap();
    const paired = await move();
    world.removeComponent(medium, Fog).unwrap();
    world.spawn({ component: Fog, data: {} }).unwrap();
    const independent = await move();
    // Each row contains unlit and Standard pixels above, on and below the horizon.
    // With neither a sun nor authored fog luminance the analytic segment
    // only attenuates the white card. The dark card has no incident sky
    // radiance to scatter. Both still receive the same finite front volume.
    const evidence = JSON.stringify({ finite, paired, independent });
    const beyond = (rows: number[][], lane: number) => rows[2]?.[lane] ?? 0;
    for (const index of [0, 1, 3, 4]) expect(paired[index], evidence).toEqual(finite[index]);
    for (const lane of [0, 2, 4]) {
      expect(beyond(paired, lane), evidence).toBeLessThan(beyond(finite, lane));
      const standard = expect(beyond(paired, lane + 1), evidence);
      if (sun) standard.toBeGreaterThan(beyond(finite, lane + 1));
      else standard.toBe(beyond(finite, lane + 1));
    }
    expect(beyond(finite, 4) - beyond(paired, 4), evidence).toBeGreaterThan(
      beyond(finite, 0) - beyond(paired, 0),
    );
    expect(independent[1]?.[2], evidence).toBeLessThan(paired[1]?.[2] ?? 0);
    const independentStandard = expect(independent[1]?.[3], evidence);
    if (sun) independentStandard.toBeGreaterThan(paired[1]?.[3] ?? 0);
    else independentStandard.toBe(paired[1]?.[3]);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
    assets.dispose();
  }
}, 120_000);
