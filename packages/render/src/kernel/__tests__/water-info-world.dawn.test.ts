// The World's WaterInfo through `renderWorld` on a real device: a Zone with a lake is captured,
// the water system is told so, and the published picture holds the lake where the lake is.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { Transform } from '@forgeax/engine-scene';
import {
  buildWaterPackOutputs,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyAsset,
  WaterSystem,
  type WaterZoneAsset,
} from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { KernelRenderHost } from '../kernel-render-host';

const SIZE = 32;
const ZONE_GENERATION = 3;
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
    rollAngle: 0,
    angleUnit: 'degrees' as const,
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
          maxWaveHeightM: 0,
          surfaceMaterialGuid: AssetGuid.format(AssetGuid.derive(packageId, 'material')),
          flags: { affectsWaterInfo: true, affectsWaterMesh: false, affectsLandscape: false },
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
  const liveZone = {
    guid: zoneGuid,
    generation: ZONE_GENERATION,
    asset: zone,
    worldMatrixM: ZONE_MATRIX,
  };
  let zones = [liveZone];
  const outputByGuid = new Map(
    Object.entries(packed).map(([key, asset]) => [
      AssetGuid.format(AssetGuid.derive(packageId, key)).toLowerCase(),
      asset,
    ]),
  );
  const water = new WaterSystem(
    (guid) => (guid === zoneGuid ? zones[0] : undefined),
    (asset) =>
      ['waterInfoMeshGuid', 'dilatedWaterInfoMeshGuid', 'visibleMeshGuid'].flatMap((field) => {
        const guid = asset[field as keyof typeof asset] as string | undefined;
        const payload = guid === undefined ? undefined : outputByGuid.get(guid.toLowerCase());
        return guid === undefined || payload === undefined
          ? []
          : [
              {
                guid,
                field,
                kind: 'mesh' as const,
                status: 'valid' as const,
                payload: payload as never,
              },
            ];
      }),
    () => zones,
  );
  const body = water.mountBody('body', '1', packed.body as WaterBodyAsset).unwrap();
  water
    .acceptOutput('body', 'geometry', body.outputGenerations.geometry, {
      generation: 1,
      digest: 'water-info-world-geometry',
    })
    .unwrap();
  water.observeZoneGroundInputs(zoneGuid, ZONE_GENERATION, []);

  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const world = new World({ assets: new AssetRegistry() });
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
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
      const published = host.waterInfo(zoneGuid);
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
      zones = [];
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
      expect(scene.host.inspectWaterInfo()).toMatchObject({ active: false, publishedZones: [] });
      expect(scene.water.bodyOutputStatus('body', 'waterInfo')).not.toBe('ready');

      scene.frame();
      const status = scene.host.inspectWaterInfo();
      expect(status, JSON.stringify(status)).toMatchObject({
        active: true,
        issues: [],
        publishedZones: [scene.zoneGuid],
        feature: { captures: 1, pending: 0, rasterised: 1 },
      });
      expect(scene.water.bodyOutputStatus('body', 'waterInfo')).toBe('ready');

      // An unchanged Zone is not rasterised again.
      for (let index = 0; index < 4; index++) scene.frame();
      expect(scene.host.inspectWaterInfo().feature).toMatchObject({ pending: 0, rasterised: 1 });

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
      expect(scene.host.inspectWaterInfo()).toMatchObject({
        active: false,
        publishedZones: [],
        feature: { captures: 0, bytes: 0 },
      });
      expect(scene.host.waterInfo(scene.zoneGuid)).toBeUndefined();
    } finally {
      scene.dispose();
    }
  });
});
