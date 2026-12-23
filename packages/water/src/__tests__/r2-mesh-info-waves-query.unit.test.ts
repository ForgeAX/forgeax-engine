import { definePackageId } from '@forgeax/engine-pack/source';
import type { WaterBodySource } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildWaterQuadTreeForWindow,
  buildWaterWaveUploadPlan,
  createWaterZoneViewWindow,
  evaluateGerstnerWavesCpuFull,
  evaluateGerstnerWavesCpuSimple,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  traverseWaterQuadTreeForView,
  type WaterBodyAsset,
  WaterQueryFlags,
  WaterSystem,
  type WaterZoneAsset,
} from '../index.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { cookWaterAsset } from '../validate.js';
import { cookGerstnerWaveSet } from '../waves.js';

const guid = (suffix: string) => `00000000-0000-7000-8000-00000000000${suffix}`;
const packageId = definePackageId('019a0000-0000-7000-8000-000000000498');

function lakeBody(zoneGuid: string, waveSetGuid?: string): WaterBodySource {
  return {
    kind: 'water-body',
    type: 'lake',
    zoneGuid,
    ...(waveSetGuid ? { waveSetGuid } : {}),
    surfaceMaterialGuid: guid('1'),
    baseHeightM: 4,
    overlapPriority: 1,
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-16, -16],
      [16, -16],
      [16, 16],
      [-16, 16],
    ],
    spline: {
      closed: true,
      points: [
        [-16, 4, -16],
        [16, 4, -16],
        [16, 4, 16],
        [-16, 4, 16],
      ].map((positionM, inputKey) => ({
        inputKey,
        positionM: positionM as [number, number, number],
        arriveTangentM: [1, 0, 0],
        leaveTangentM: [1, 0, 0],
        up: [0, 1, 0],
        rollAngle: 0,
        angleUnit: 'degrees',
        widthM: 4,
        depthM: 3,
        velocityMPerSec: 0,
        audioIntensity: 0,
      })),
    },
  };
}

const zoneAsset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 64, spanZM: 64 },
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

describe('water R2 mesh, WaterInfo, waves, and body query', () => {
  it('builds and retires WaterZone mesh views directly on WaterSystem without Base64/SHA-256 receipts', async () => {
    const zoneId = guid('2');
    const outputs = (
      await buildWaterPackOutputs({ lake: lakeBody(zoneId) }, { packageId })
    ).unwrap();
    const water = new WaterSystem();
    const zoneSnap = water.upsertZone({ guid: zoneId, asset: zoneAsset });
    water.upsertBody({ guid: 'lake-0', sourceVersion: '1', asset: outputs.lake as WaterBodyAsset });

    const pub = water.buildZoneMeshView(zoneId, 'main', [0, 10, 0]);
    expect(pub).toBeDefined();
    expect(pub?.traversal.instanceCount).toBeGreaterThan(0);

    const window = createWaterZoneViewWindow(zoneSnap, 'main', [0, 10, 0], 1);
    const quadTree = buildWaterQuadTreeForWindow(window, [
      {
        bodyType: 'lake',
        waterBodyIndex: 1,
        materialKey: guid('1'),
        overlapMaterialPriority: 1,
        surfaceBaseHeightM: 4,
        maxWaveHeightM: 1,
        boundsM: { minM: [-16, 1, -16], maxM: [16, 5, 16] },
        polygonBatchesXZ: [
          [
            [-16, -16],
            [16, -16],
            [16, 16],
            [-16, 16],
          ],
        ],
      },
    ]);
    const standalone = traverseWaterQuadTreeForView({
      quadTree,
      observerPositionM: [0, 10, 0],
      tessellationFactor: 2,
      lodScale: 1,
    });
    expect(standalone.instanceCount).toBeGreaterThan(0);

    expect(water.removeZone(zoneId)).toBe(true);
    expect(water.buildZoneMeshView(zoneId, 'main', [0, 10, 0])).toBeUndefined();
  });

  it('cooks generated Gerstner waves, builds wave upload plans, and evaluates Gerstner displacements', async () => {
    const waveId = guid('7');
    const cookedWaveAsset = cookWaterAsset({
      kind: 'water-wave-set',
      waveSource: {
        kind: 'generated',
        seed: 42,
        generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
        generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
        generatorConfig: {
          count: 4,
          randomness: 0.2,
          wavelengthMinM: 4,
          wavelengthMaxM: 16,
          wavelengthFalloff: 1.5,
          amplitudeMinM: 0.05,
          amplitudeMaxM: 0.2,
          amplitudeFalloff: 1.5,
          windAngleDegrees: 30,
          directionAngularSpreadDegrees: 15,
          largeWaveSteepness: 0.3,
          smallWaveSteepness: 0.1,
          steepnessFalloff: 1,
        },
      },
      maxWaveHeightM: 1,
      timeSource: 'scene-clock',
    }).unwrap();
    if (cookedWaveAsset.kind !== 'water-wave-set') throw new Error('Expected water-wave-set');
    const waveSet = cookGerstnerWaveSet(cookedWaveAsset);
    const simple = evaluateGerstnerWavesCpuSimple(waveSet.waves, [2, 3], 1.25);
    const full = evaluateGerstnerWavesCpuFull(waveSet.waves, [2, 3], 1.25);
    expect(Number.isFinite(simple)).toBe(true);
    expect(Number.isFinite(full.heightM)).toBe(true);
    expect(Number.isFinite(full.normalYUp[1])).toBe(true);

    const zoneId = guid('2');
    const outputs = (
      await buildWaterPackOutputs({ lake: lakeBody(zoneId, waveId) }, { packageId })
    ).unwrap();
    const water = new WaterSystem();
    water.upsertZone({ guid: zoneId, asset: zoneAsset });
    const snap = water.upsertBody({
      guid: 'lake-waves',
      sourceVersion: '1',
      asset: outputs.lake as WaterBodyAsset,
      dependencies: [
        {
          guid: waveId,
          field: 'waveSetGuid',
          kind: 'water-wave-set',
          status: 'valid',
          payload: cookedWaveAsset,
        },
      ],
    });
    const plan = buildWaterWaveUploadPlan([
      {
        bodyKey: snap.guid,
        bodyType: snap.asset.type,
        waterZoneIndex: 0,
        bodyFlags: 1,
        targetWaveMaskDepthM: 20.48,
        fixedZHeightM: snap.asset.baseHeightM,
        fixedWaterDepthM: 3,
        fixedVelocityMPerSec: [0, 0, 0],
        timeSeconds: 1.25,
        prevTimeSeconds: 1.2,
        waveSet,
      },
    ]).unwrap();
    expect(plan.bodyCount).toBe(1);
    expect(plan.totalWaves).toBe(4);
  });

  it('evaluates WaterSystem queries, baked query grids, and generation checks cleanly', async () => {
    const zoneId = guid('2');
    const outputs = (
      await buildWaterPackOutputs({ lake: lakeBody(zoneId) }, { packageId })
    ).unwrap();
    const water = new WaterSystem();
    water.upsertZone({ guid: zoneId, asset: zoneAsset });
    const snap = water.upsertBody({
      guid: 'lake-q',
      sourceVersion: '1',
      asset: outputs.lake as WaterBodyAsset,
    });

    const baseQuery = water
      .queryBody('lake-q', {
        positionM: [0, 3, 0],
        flags: WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeImmersionDepth,
        timeSeconds: 0,
      })
      .unwrap();
    expect(baseQuery.immersionM).toBeCloseTo(1, 5);

    const staleQuery = water.queryBody('lake-q', {
      positionM: [0, 3, 0],
      flags: WaterQueryFlags.ComputeLocation,
      timeSeconds: 0,
      expectedBodyGeneration: snap.sceneGeneration + 99,
    });
    expect(staleQuery.ok).toBe(false);

    const bakedSamples = new Float32Array(3 * 3 * 4);
    for (let i = 0; i < 9; i++) {
      bakedSamples[i * 4 + 0] = 6; // surface Y = 6m
      bakedSamples[i * 4 + 1] = 4; // depth = 4m
    }
    expect(
      water.publishBakedQueryGrid(
        'lake-q',
        {
          kind: 'live-capture',
          enabled: true,
          componentValid: true,
          dataValid: true,
          grid: {
            width: 3,
            height: 3,
            originXZ: [-4, -4],
            originY: 4,
            spacingXZ: [4, 4],
            samples: bakedSamples,
          },
        },
        snap.sceneGeneration,
      ),
    ).toBe(true);
    expect(water.hasBakedQueryGrid('lake-q', snap.sceneGeneration)).toBe(true);
    expect(water.clearBakedQueryGrid('lake-q')).toBe(true);
    expect(water.hasBakedQueryGrid('lake-q', snap.sceneGeneration)).toBe(false);
  });
});
