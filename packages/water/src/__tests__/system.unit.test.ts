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
          maxWaveHeightM: 0,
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

describe('WaterSystem zero-copy steady-state snapshots & boundary baked-grid validation', () => {
  it('reuses cached WaterBodySnapshot and WaterZoneBinding references until body or zone state changes', async () => {
    let zoneGeneration = 1;
    const water = new WaterSystem((guid) =>
      guid === ZONE_GUID ? { generation: zoneGeneration, asset: zoneAsset } : undefined,
    );
    const lakeAsset = await cookLakeAsset();
    const mounted = water.mountBody('lake-main', 'v1', lakeAsset).unwrap();

    // Steady-state calls return identical frozen object & binding references (zero allocations).
    expect(water.snapshot('lake-main')).toBe(mounted);
    expect(water.snapshot('lake-main')?.binding).toBe(mounted.binding);
    expect(
      water.queryBody('lake-main', {
        positionM: [0, 1, 0],
        flags: WaterQueryFlags.ComputeLocation,
        timeSeconds: 0,
      }).ok,
    ).toBe(true);
    expect(water.snapshot('lake-main')).toBe(mounted);

    // Zone generation bump refreshes binding and snapshot cache once, then stabilizes again.
    zoneGeneration = 2;
    const rebound = water.snapshot('lake-main');
    expect(rebound).not.toBe(mounted);
    expect(rebound?.binding).toMatchObject({ kind: 'bound', zoneGeneration: 2 });
    expect(water.snapshot('lake-main')).toBe(rebound);

    // clearDirty invalidates snapshot cache once, then stabilizes.
    water.clearDirty('lake-main');
    const clean = water.snapshot('lake-main');
    expect(clean?.dirty).toBe(false);
    expect(water.snapshot('lake-main')).toBe(clean);
  });

  it('validates WaterBakedQueryGrid once at publishBakedQueryGrid boundary', async () => {
    const water = new WaterSystem(() => undefined);
    const lakeAsset = await cookLakeAsset();
    const mounted = water.mountBody('lake-baked', 'v1', lakeAsset).unwrap();

    const invalidResult = water.publishBakedQueryGrid('lake-baked', mounted.sceneGeneration, {
      enabled: true,
      componentValid: true,
      dataValid: true,
      grid: {
        width: 2,
        height: 3,
        originY: 0,
        originXZ: [-4, -4],
        spacingXZ: [2, 2],
        samples: new Float32Array(2 * 3 * 4),
      },
    });
    expect(invalidResult.ok).toBe(false);
    if (!invalidResult.ok) {
      expect(invalidResult.error.code).toBe('invalid-source');
    }

    const validSamples = new Float32Array(3 * 3 * 4);
    for (let i = 0; i < 9; i++) {
      validSamples[i * 4 + 2] = 5;
      validSamples[i * 4 + 3] = 1;
    }
    const validResult = water.publishBakedQueryGrid('lake-baked', mounted.sceneGeneration, {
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
    });
    expect(validResult.ok).toBe(true);
    expect(water.hasBakedQueryGrid('lake-baked', mounted.sceneGeneration)).toBe(true);
  });
});
