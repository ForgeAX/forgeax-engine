import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { describe, expect, it } from 'vitest';
import { type WaterBodyAsset, WaterQueryFlags, type WaterZoneAsset } from '../contracts.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { WaterSystem } from '../system.js';

const ZONE_GUID = '00000000-0000-7000-8000-000000000301';

const zoneAsset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 128, spanZM: 128 },
  tileSizeM: 16,
  tessellationFactor: 2,
  lodScale: 1,
  waterInfo: {
    resolution: { widthPx: 64, heightPx: 64 },
    format: 'rgba16f',
    blurRadius: 0,
    localTessellation: false,
  },
};

async function cookLakeAsset(): Promise<WaterBodyAsset> {
  const packageId = definePackageId('019a0000-0000-7000-8000-000000000802');
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 2,
    depthM: 5,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          zoneGuid: ZONE_GUID,
          spline: {
            closed: true,
            points: [point(0, -16, -16), point(1, 16, -16), point(2, 16, 16), point(3, -16, 16)],
          },
          baseHeightM: 2,
          overlapPriority: 0,
          surfaceMaterialGuid: AssetGuid.format(AssetGuid.derive(packageId, 'material')),
          flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-16, -16],
            [16, -16],
            [16, 16],
            [-16, 16],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
  return packed.body as WaterBodyAsset;
}

describe('WaterSystem zero-copy steady-state snapshots & boundary baked-grid publication', () => {
  it('reuses cached WaterBodySnapshot and WaterZoneBinding references until body or zone state changes', async () => {
    const water = new WaterSystem();
    water.upsertZone({ guid: ZONE_GUID, asset: zoneAsset, sourceVersion: 1 });
    const lakeAsset = await cookLakeAsset();
    const mounted = water.upsertBody({ guid: 'lake-main', sourceVersion: 'v1', asset: lakeAsset });

    // Steady-state calls and idempotent upserts return identical frozen object & binding references.
    expect(water.snapshot('lake-main')).toBe(mounted);
    expect(water.snapshot('lake-main')?.binding).toBe(mounted.binding);
    expect(water.upsertBody({ guid: 'lake-main', sourceVersion: 'v1', asset: lakeAsset })).toBe(
      mounted,
    );
    expect(
      water.queryBody('lake-main', {
        positionM: [0, 1, 0],
        flags: WaterQueryFlags.ComputeLocation,
        timeSeconds: 0,
      }).ok,
    ).toBe(true);
    expect(water.snapshot('lake-main')).toBe(mounted);

    // Zone generation bump refreshes binding and snapshot cache once, then stabilizes again.
    water.upsertZone({ guid: ZONE_GUID, asset: zoneAsset, sourceVersion: 2 });
    const rebound = water.snapshot('lake-main');
    expect(rebound).not.toBe(mounted);
    expect(rebound?.binding).toMatchObject({
      kind: 'bound',
      zoneGuid: ZONE_GUID,
      zoneGeneration: 2,
    });
    expect(water.snapshot('lake-main')).toBe(rebound);

    // acknowledgeBodyDirty invalidates snapshot cache once, then stabilizes.
    water.acknowledgeBodyDirty('lake-main');
    const clean = water.snapshot('lake-main');
    expect(clean?.dirty).toBe(false);
    expect(water.snapshot('lake-main')).toBe(clean);
  });

  it('snapshots WaterBakedQueryGrid payloads and gates queries on publication validity flags', async () => {
    const water = new WaterSystem();
    const lakeAsset = await cookLakeAsset();

    // Rejects publication against an unregistered body.
    expect(
      water.publishBakedQueryGrid('unregistered-lake', {
        kind: 'live-capture',
        enabled: true,
        componentValid: true,
        dataValid: true,
        grid: {
          width: 3,
          height: 3,
          originY: 0,
          originXZ: [-4, -4],
          spacingXZ: [4, 4],
          samples: new Float32Array(3 * 3 * 4),
        },
      }),
    ).toBe(false);

    const mounted = water.upsertBody({ guid: 'lake-baked', sourceVersion: 'v1', asset: lakeAsset });
    const validSamples = new Float32Array(3 * 3 * 4);
    for (let i = 0; i < 9; i++) {
      validSamples[i * 4 + 2] = 5;
      validSamples[i * 4 + 3] = 1;
    }

    expect(
      water.publishBakedQueryGrid(
        'lake-baked',
        {
          kind: 'live-capture',
          enabled: true,
          componentValid: true,
          dataValid: true,
          grid: {
            width: 3,
            height: 3,
            originY: 0,
            originXZ: [-4, -4],
            spacingXZ: [4, 4],
            samples: validSamples,
          },
        },
        mounted.sceneGeneration,
      ),
    ).toBe(true);
    expect(water.hasBakedQueryGrid('lake-baked', mounted.sceneGeneration)).toBe(true);

    // Caller mutation does not corrupt the published snapshot copy.
    validSamples[2] = -999;
    expect(water.bakedQueryGrid('lake-baked')?.samples[2]).toBe(5);

    // Disabled or invalid publications hide bakedQueryGrid until re-enabled or cleared.
    expect(
      water.publishBakedQueryGrid('lake-baked', {
        kind: 'live-capture',
        enabled: true,
        componentValid: true,
        dataValid: false,
        grid: {
          width: 3,
          height: 3,
          originY: 0,
          originXZ: [-4, -4],
          spacingXZ: [4, 4],
          samples: validSamples,
        },
      }),
    ).toBe(true);
    expect(water.hasBakedQueryGrid('lake-baked')).toBe(false);
    expect(water.bakedQueryGrid('lake-baked')).toBeUndefined();
    expect(water.clearBakedQueryGrid('lake-baked')).toBe(true);
  });
});
