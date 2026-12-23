// The World's WaterInfo through `renderWorld` on a real device: a Zone with a lake is captured,
// the water system is told so, and the published picture holds the lake where the lake is.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { Camera, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { WaterBodyAsset, WaterZoneAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { WATER_SYSTEM_RESOURCE } from '../../contracts';
import { buildWaterPackOutputs } from '../../pack-cook';
import { WaterSystem } from '../../system';
import { createWaterKernelHost } from './water-host.fixture';

const SIZE = 32;
// The Zone covers 32 m by 48 m around (13, -9); the lake is 4 m square around the origin.
const ZONE_MATRIX = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 3, 0, 13, 0, -9, 1];

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

async function createScene() {
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000489');
  const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'zone'));
  const matGuid = AssetGuid.format(AssetGuid.derive(packageId, 'material'));
  const zone: WaterZoneAsset = {
    kind: 'water-zone',
    extentM: { spanXM: 16, spanZM: 16 },
    tileSizeM: 4,
    tessellationFactor: 1,
    lodScale: 1,
    waterInfo: {
      resolution: { widthPx: SIZE, heightPx: SIZE },
      format: 'rgba16f',
      blurRadius: 0,
      localTessellation: false,
    },
  };
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    widthM: 1,
    depthM: 2,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          zoneGuid,
          spline: {
            closed: true,
            points: [point(0, -2, -2), point(1, 2, -2), point(2, 2, 2), point(3, -2, 2)],
          },
          baseHeightM: 0,
          overlapPriority: 0,
          shapeDilationM: 0,
          surfaceMaterialGuid: matGuid,
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
  const outputByGuid = new Map(
    Object.entries(packed).map(([key, asset]) => [
      AssetGuid.format(AssetGuid.derive(packageId, key)).toLowerCase(),
      asset,
    ]),
  );
  const water = new WaterSystem({
    dependencyResolver: (guid, kind, field) => {
      const payload = outputByGuid.get(guid.toLowerCase());
      return payload !== undefined
        ? { guid, kind, ...(field !== undefined ? { field } : {}), status: 'valid', payload }
        : { guid, kind, ...(field !== undefined ? { field } : {}), status: 'valid' };
    },
  });
  water.upsertZone({ guid: zoneGuid, asset: zone, worldMatrixM: ZONE_MATRIX });
  water.upsertBody({ guid: 'body', sourceVersion: '1', asset: packed.body as WaterBodyAsset });

  const kernel = await createOwnedHeadlessKernel();
  const host = createWaterKernelHost(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const world = new World({ assets: new AssetRegistry() });
  const eye: [number, number, number] = [0, 6, 8];
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: { ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }) },
      },
    )
    .unwrap();
  world.update(1 / 60).unwrap();
  host.renderWorld(world, { width: 32, height: 32 }).unwrap();
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
  let ticket = 9800;
  return {
    host,
    water,
    zoneGuid,
    frame() {
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    },
    /** Water height channel of the published picture; 0 means no water. */
    async waterChannel(): Promise<Float32Array> {
      const published = host.waterSystems.waterInfoSync.published(zoneGuid);
      if (published === undefined) throw Error('no published WaterInfo');
      const id = ++ticket;
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [{ textureId: published.texture, ticketId: id, format: 'rgba16float' }],
        })
        .unwrap();
      const pixels = (await host.readbackTicket(id)).unwrap().pixels;
      const texels = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
      return Float32Array.from({ length: SIZE * SIZE }, (_, at) =>
        halfToFloat(texels[at * 4 + 2] ?? 0),
      );
    },
    removeZone() {
      water.removeZone(zoneGuid);
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

describe('World WaterInfo [dawn]', () => {
  it('captures a Zone, tells the water system and frees the picture when the Zone leaves', async () => {
    const scene = await createScene();
    try {
      expect(scene.host.waterSystems.waterInfoStatus()).toMatchObject({
        active: false,
        activeZones: 0,
      });
      expect(scene.water.snapshot('body')?.dirty).toBe(true);

      scene.frame();
      const status = scene.host.waterSystems.waterInfoStatus();
      expect(status, JSON.stringify(status)).toMatchObject({
        active: true,
        issues: [],
        activeZones: 1,
        feature: { activeZones: 1, totalRenders: 1 },
      });
      scene.water.acknowledgeBodyDirty('body');
      expect(scene.water.snapshot('body')?.dirty).toBe(false);

      // An unchanged Zone is not rasterised again.
      for (let index = 0; index < 4; index++) scene.frame();
      expect(scene.host.waterSystems.waterInfoStatus().feature).toMatchObject({
        scheduledZones: 0,
        totalRenders: 1,
      });

      // The lake covers 4 m of 32 m across and 4 m of 48 m along: about 4 by 2.7 texels.
      const waterChannel = await scene.waterChannel();
      let wet = 0;
      let minX = SIZE;
      let maxX = -1;
      let minY = SIZE;
      let maxY = -1;
      waterChannel.forEach((value, at) => {
        if (value <= 0) return;
        wet++;
        minX = Math.min(minX, at % SIZE);
        maxX = Math.max(maxX, at % SIZE);
        minY = Math.min(minY, Math.floor(at / SIZE));
        maxY = Math.max(maxY, Math.floor(at / SIZE));
      });
      const box = JSON.stringify({ wet, minX, maxX, minY, maxY });
      expect(wet, box).toBeGreaterThanOrEqual(6);
      expect(wet, box).toBeLessThanOrEqual(24);
      // World x = 0 is 3 m from the capture's low edge of 32 m: texel 3.
      expect(minX, box).toBeGreaterThanOrEqual(0);
      expect(maxX, box).toBeLessThanOrEqual(6);
      expect(maxY - minY, box).toBeLessThanOrEqual(4);

      scene.removeZone();
      scene.frame();
      expect(scene.host.waterSystems.waterInfoStatus()).toMatchObject({
        active: false,
        activeZones: 0,
        feature: { activeZones: 0, retainedMeshes: 0 },
      });
      expect(scene.host.waterSystems.waterInfoSync.published(scene.zoneGuid)).toBeUndefined();
    } finally {
      scene.dispose();
    }
  });

  it('publishes single-texture WaterInfo context and zone inspection metadata', async () => {
    const scene = await createScene();
    try {
      scene.frame();
      const published = scene.host.waterSystems.waterInfoSync.published(scene.zoneGuid);
      expect(published).toBeDefined();
      expect('bed' in (published ?? {})).toBe(false);
      expect(published?.context.centerXZ).toEqual([13, -9]);
      expect(published?.context.extentXZ).toEqual([32, 48]);
      const status = scene.host.waterSystems.waterInfoStatus();
      expect(status.activeZones).toBe(1);
      expect(status.feature?.zones[0]).toMatchObject({
        key: scene.zoneGuid,
        widthPx: SIZE,
        heightPx: SIZE,
        renderCount: 1,
      });
    } finally {
      scene.dispose();
    }
  });

  it('stays inactive without allocating GPU textures when no Zone is present', async () => {
    const scene = await createScene();
    try {
      scene.removeZone();
      scene.frame();
      expect(scene.host.waterSystems.waterInfoStatus()).toMatchObject({
        active: false,
        activeZones: 0,
        issues: [],
      });
    } finally {
      scene.dispose();
    }
  });
});
