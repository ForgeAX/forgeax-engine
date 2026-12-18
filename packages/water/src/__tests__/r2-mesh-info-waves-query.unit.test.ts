import { definePackageId } from '@forgeax/engine-pack/source';
import { describe, expect, it } from 'vitest';
import {
  buildWaterMeshView,
  buildWaterWaveUploadBody,
  buildWaterWaveUploadPlan,
  createWaterInfoContext,
  decodeWaterInfoGroundHeight,
  evaluateGerstnerWavesCpuFull,
  evaluateGerstnerWavesCpuSimple,
  queryWaterBodySnapshot,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  type WaterBodySourceAsset,
  WaterQueryFlags,
  WaterSystem,
  type WaterZoneAsset,
} from '../index.js';
import { buildWaterPackOutputs } from '../pack-cook.js';
import { cookWaterAsset } from '../validate.js';
import { cookGerstnerWaveSet } from '../waves.js';

const guid = (suffix: string) => `00000000-0000-7000-8000-00000000000${suffix}`;
const packageId = definePackageId('019a0000-0000-7000-8000-000000000498');

function lakeBody(zoneGuid: string, waveSetGuid?: string): WaterBodySourceAsset {
  return {
    kind: 'water-body',
    type: 'lake',
    zoneGuid,
    ...(waveSetGuid ? { waveSetGuid } : {}),
    surfaceMaterialGuid: guid('1'),
    baseHeightM: 4,
    overlapPriority: 1,
    maxWaveHeightM: 1,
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
    const water = new WaterSystem((id) =>
      id === zoneId ? { generation: 1, asset: zoneAsset } : undefined,
    );
    water.mountBody('lake-0', '1', outputs.lake).unwrap();

    const pub = water
      .buildZoneMeshView(zoneId, 1, zoneAsset, { viewId: 'main', observerM: [0, 10, 0] })
      .unwrap();
    expect(pub.current).toBe(true);
    expect(pub.receipt.instances.length).toBeGreaterThan(0);
    expect(water.acceptWaterMeshView(zoneId, 'main', pub.publicationGeneration)).toBe(true);
    expect(water.zoneMeshView(zoneId, 'main')?.publicationGeneration).toBe(
      pub.publicationGeneration,
    );

    const standalone = buildWaterMeshView(
      {
        zoneGuid: zoneId,
        zoneGeneration: 1,
        originXZ: [0, 0],
        extentM: [64, 64],
        tileSizeM: 16,
        tessellationFactor: 2,
        lodScale: 1,
        bodies: [
          {
            guid: 'lake-0',
            generation: 1,
            type: 'lake',
            visible: true,
            affectsWaterMesh: true,
            priority: 1,
            materialKey: guid('1'),
            waveOriginXZ: [0, 0],
            baseHeightM: 4,
            maxWaveHeightM: 1,
            polygon: {
              outer: [
                [-16, -16],
                [16, -16],
                [16, 16],
                [-16, 16],
              ],
            },
          },
        ],
      },
      { viewId: 'main', observerM: [0, 10, 0] },
    );
    expect(standalone.ok).toBe(true);

    water.retireWaterMeshView('main');
    expect(water.zoneMeshView(zoneId, 'main')).toBeUndefined();
  });

  it('cooks generated Gerstner waves, builds wave upload plans, and decodes WaterInfo ground height', async () => {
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
      depthMaskM: 2,
      maxWaveHeightM: 1,
      timeSource: 'scene-clock',
    }).unwrap();
    if (cookedWaveAsset.kind !== 'water-wave-set') throw new Error('Expected water-wave-set');
    const waveSet = cookGerstnerWaveSet(cookedWaveAsset).unwrap();
    const evalInput = {
      waves: waveSet.waves,
      positionXZ: [2, 3] as const,
      timeSeconds: 1.25,
      depthM: 4,
      depthMaskM: waveSet.depthMaskM,
    };
    const simple = evaluateGerstnerWavesCpuSimple(evalInput);
    const full = evaluateGerstnerWavesCpuFull(evalInput);
    expect(Number.isFinite(simple)).toBe(true);
    expect(Number.isFinite(full.displacementM[1])).toBe(true);

    const zoneId = guid('2');
    const outputs = (
      await buildWaterPackOutputs({ lake: lakeBody(zoneId, waveId) }, { packageId })
    ).unwrap();
    const water = new WaterSystem(
      (id) => (id === zoneId ? { generation: 1, asset: zoneAsset } : undefined),
      () => [
        {
          guid: waveId,
          field: 'waveSetGuid',
          kind: 'water-wave-set',
          status: 'valid',
          payload: cookedWaveAsset,
        },
      ],
    );
    const snap = water.mountBody('lake-waves', '1', outputs.lake).unwrap();
    const uploadBody = buildWaterWaveUploadBody(snap, {
      worldId: 0,
      worldIdentity: 'world-0',
      timeSeconds: 1.25,
      previousTimeSeconds: 1.2,
      heightSource: { kind: 'fixed' },
    }).unwrap();
    const plan = buildWaterWaveUploadPlan([uploadBody]).unwrap();
    expect(plan.bodyData).toHaveLength(1);

    const info = createWaterInfoContext(
      {
        zone: zoneAsset,
        zoneGuid: zoneId,
        viewId: 'shared',
        centerXZ: [0, 0],
        waterYMinM: 0,
        waterYMaxM: 10,
        groundYMinM: -10,
        maxVelocityMPerSec: 10,
        zoneGeneration: 1,
        deviceGeneration: 1,
        frameGeneration: 1,
        sourceDigest: 'v1',
      },
      {
        zoneGuid: zoneId,
        viewId: 'shared',
        slice: 0,
        deviceGeneration: 1,
        reservationGeneration: 1,
      },
    );
    expect(info).toBeDefined();
    if (info) expect(decodeWaterInfoGroundHeight([0, 0, 0, 0.5], info)).toBeCloseTo(0, 5);
  });

  it('evaluates WaterSystem queries, baked query grids, and generation checks cleanly', async () => {
    const zoneId = guid('2');
    const outputs = (
      await buildWaterPackOutputs({ lake: lakeBody(zoneId) }, { packageId })
    ).unwrap();
    const water = new WaterSystem((id) =>
      id === zoneId ? { generation: 1, asset: zoneAsset } : undefined,
    );
    const snap = water.mountBody('lake-q', '1', outputs.lake).unwrap();

    const baseQuery = water
      .queryBody('lake-q', {
        positionM: [0, 3, 0],
        timeSeconds: 0,
        flags: WaterQueryFlags.ComputeLocation | WaterQueryFlags.ComputeImmersionDepth,
      })
      .unwrap();
    expect(baseQuery.immersionM).toBeCloseTo(1, 5);
    expect(
      queryWaterBodySnapshot(snap, {
        positionM: [0, 3, 0],
        timeSeconds: 0,
        flags: WaterQueryFlags.ComputeLocation,
      }).ok,
    ).toBe(true);

    water
      .publishBakedQueryGrid('lake-q', snap.sceneGeneration, {
        kind: 'live-capture',
        enabled: true,
        componentValid: true,
        dataValid: true,
        grid: {
          originXZ: [-4, -4],
          originY: 4,
          spacingXZ: [4, 4],
          width: 3,
          height: 3,
          samples: new Float32Array(3 * 3 * 4).fill(0.5),
        },
      })
      .unwrap();
    expect(water.hasBakedQueryGrid('lake-q', snap.sceneGeneration)).toBe(true);
    expect(water.clearBakedQueryGrid('lake-q', snap.sceneGeneration)).toMatchObject({
      ok: true,
      value: true,
    });
    expect(water.hasBakedQueryGrid('lake-q', snap.sceneGeneration)).toBe(false);
  });
});
