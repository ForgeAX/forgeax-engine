import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import type { WaterBodySnapshot, WaterQueryResult } from '../contracts.js';
import { selectWaterView, type WaterViewInput } from '../view-state.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const RIVER_POINTS = [
  {
    inputKey: 0,
    positionM: [0, 12, -20] as const,
    arriveTangentM: [0, 0, 40] as const,
    leaveTangentM: [0, 0, 40] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 20,
    depthM: 6,
    velocityMPerSec: 1,
    audioIntensity: 0,
  },
  {
    inputKey: 1,
    positionM: [0, 12, 20] as const,
    arriveTangentM: [0, 0, 40] as const,
    leaveTangentM: [0, 0, 40] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 20,
    depthM: 6,
    velocityMPerSec: 1,
    audioIntensity: 0,
  },
];

function makeBody(
  guid: string,
  overrides: Partial<WaterBodySnapshot['asset']> = {},
  worldMatrixM: readonly number[] = IDENTITY,
): WaterBodySnapshot {
  const bodyType = overrides.type ?? 'lake';
  const defaultCollision: WaterBodySnapshot['asset']['collision'] =
    bodyType === 'ocean'
      ? {
          type: 'ocean-volume',
          enabled: true,
          collisionHalfExtentsM: [20, 20],
          collisionHalfHeightM: 10,
        }
      : bodyType === 'river'
        ? { type: 'river-prism', enabled: true, channelDepthM: 6 }
        : { type: 'lake-volume', enabled: true, channelDepthM: 8 };
  return {
    guid,
    sourceAssetGuid: guid,
    worldMatrixM,
    sourceVersion: '1',
    sceneGeneration: 3,
    collisionGeneration: 1,
    exclusionVolumes: [],
    binding: { kind: 'zone-unbound', retryOnCatalogChange: true },
    dependencies: [],
    dirty: false,
    asset: {
      kind: 'water-body',
      type: 'lake',
      baseHeightM: 10,
      channelDepthM: 8,
      overlapPriority: 1,
      surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
      underwaterPostProcessMaterialGuid: '00000000-0000-7000-8000-000000000009',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: defaultCollision,
      queryFootprint: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
      spline: { closed: true, points: [] },
      ...overrides,
    },
  };
}

function makeView(
  positionM: readonly [number, number, number],
  nearPlaneCornerDistanceM = 0.05,
  postProcessEnabled = true,
): WaterViewInput {
  return {
    viewId: 'camera-main',
    traceGeneration: 5,
    positionM,
    timeSeconds: 1.5,
    nearPlaneCornerDistanceM,
    postProcessEnabled,
  };
}

function makeQueryResult(
  bodyGuid: string,
  surfaceY: number,
  camY: number,
  waveHeightM = 0,
  maxHeightM = 0.4,
): WaterQueryResult {
  return {
    bodyGuid,
    bodyGeneration: 3,
    adjustedFlags: 0,
    valid: new Set(['location', 'immersion', 'waves']),
    surfaceM: [0, surfaceY, 0],
    locationM: [0, surfaceY - waveHeightM, 0],
    immersionM: surfaceY - camY,
    excluded: false,
    source: 'plane',
    waveInfo: {
      timeSeconds: 1.5,
      heightM: waveHeightM,
      maxHeightM,
      attenuation: 1,
      normalYUp: [0, 1, 0],
    },
  };
}

describe('selectWaterView zero-FFI stateless camera underwater & Split-Lens selection', () => {
  it('culls out-of-bounds XZ points, concave bays, and island holes before querying', () => {
    const queryBody = vi.fn(() =>
      err({ code: 'body-unregistered' as const, expected: 'none', hint: 'none' }),
    );
    const concaveBay = makeBody('bay-concave', {
      queryFootprint: [
        [-20, -20],
        [20, -20],
        [20, 0],
        [0, 0],
        [0, 20],
        [-20, 20],
      ],
      geometrySnapshot: {
        queryFootprint: {
          outer: [
            [-20, -20],
            [20, -20],
            [20, 0],
            [0, 0],
            [0, 20],
            [-20, 20],
          ],
          holes: [
            [
              [-14, -14],
              [-6, -14],
              [-6, -6],
              [-14, -6],
            ],
          ],
        },
      } as never,
    });

    for (const dryPoint of [
      [50, 5, 0],
      [10, 5, 10],
      [-10, 5, -10],
    ] as const) {
      const state = selectWaterView({
        view: makeView(dryPoint),
        sceneGeneration: 3,
        bodies: [concaveBay],
        queryBody,
      }).unwrap();
      expect(state.visualPpActive).toBe(false);
      expect(state.audioUnderwater).toBe(false);
      expect(state.intersection).toBe('above-water');
    }
    expect(queryBody).not.toHaveBeenCalled();
  });

  it('activates stateless visualPpActive inside the wave/10cm fudge box while keeping audioUnderwater gated on submersion', () => {
    const body = makeBody('ocean-main', {
      type: 'ocean',
      oceanExtentM: [40, 40],
      waveSetGuid: '00000000-0000-7000-8000-000000000099',
    });
    const surfaceY = 10.2;
    const maxWaveHeightM = 0.4;
    const nearRadiusM = 0.06;
    const queryBody = (_guid: string, query: { positionM: readonly [number, number, number] }) =>
      ok(makeQueryResult('ocean-main', surfaceY, query.positionM[1], 0.2, maxWaveHeightM));

    // Above collision sweep trace distance (10.0 + 1.0m = 11.0m) -> completely dry
    const aboveFrustum = selectWaterView({
      view: makeView([0, 11.2, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      queryBody,
    }).unwrap();
    expect(aboveFrustum.visualPpActive).toBe(false);
    expect(aboveFrustum.audioUnderwater).toBe(false);
    expect(aboveFrustum.intersection).toBe('above-water');
    expect(aboveFrustum.selectedBody).toBeUndefined();

    // Split-Lens / fudge box (+0.03m above surface, immersion <= 0 but inside wave/10cm box): visualPpActive true, audioUnderwater false
    const splitLens = selectWaterView({
      view: makeView([0, surfaceY + 0.03, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      queryBody,
    }).unwrap();
    expect(splitLens.visualPpActive).toBe(true);
    expect(splitLens.audioUnderwater).toBe(false);
    expect(splitLens.depthUnderwaterM).toBeLessThanOrEqual(0);
    expect(splitLens.intersection).toBe('possibly-intersecting');
    expect(splitLens.selectedBody).toBe('ocean-main');

    // Camera center submerged (-0.08m below surface) -> both visualPpActive and audioUnderwater true
    const submerged = selectWaterView({
      view: makeView([0, surfaceY - 0.08, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      queryBody,
    }).unwrap();
    expect(submerged.visualPpActive).toBe(true);
    expect(submerged.audioUnderwater).toBe(true);
    expect(submerged.depthUnderwaterM).toBeCloseTo(0.08, 5);

    // Flat calm body (maxWaveHeightM = 0): 10cm (0.10m) box activates at +0.08m and deactivates statelessly at +0.12m
    const calmLake = makeBody('calm-lake');
    const calmQuery = (_guid: string, query: { positionM: readonly [number, number, number] }) =>
      ok(makeQueryResult('calm-lake', 10, query.positionM[1], 0, 0));
    const inside10cm = selectWaterView({
      view: makeView([0, 10.08, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [calmLake],
      queryBody: calmQuery,
    }).unwrap();
    expect(inside10cm.visualPpActive).toBe(true);
    expect(inside10cm.audioUnderwater).toBe(false);

    const outside10cm = selectWaterView({
      view: makeView([0, 10.12, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [calmLake],
      queryBody: calmQuery,
    }).unwrap();
    expect(outside10cm.visualPpActive).toBe(false);
    expect(outside10cm.selectedBody).toBeUndefined();
  });

  it('orders candidates by HasWaves > overlapPriority > maxSurfaceY and skips hidden or excluded bodies', () => {
    const lowLake = makeBody('lake-low', { overlapPriority: 1 });
    const highRiver = makeBody('river-high', {
      type: 'river',
      baseHeightM: 12,
      overlapPriority: 10,
      spline: { closed: false, points: RIVER_POINTS },
      underwaterPostProcessMaterialGuid: '00000000-0000-7000-8000-00000000000a',
    });
    const waveLake = makeBody('lake-waves', {
      overlapPriority: 0,
      waveSetGuid: '00000000-0000-7000-8000-000000000088',
      underwaterPostProcessMaterialGuid: '00000000-0000-7000-8000-00000000000b',
    });
    const hiddenTop = makeBody('hidden-top', {
      overlapPriority: 100,
      renderOptions: { castShadow: false, receiveShadow: false, visible: false },
    });

    // At Y=9.5, waveLake (HasWaves=true, surface 10) outranks non-wave lake-low; highRiver (surface 12 > 10.4) is also enqueued,
    // and first underwater hit in priority order (waveLake) locks selection.
    const submergedBoth = selectWaterView({
      view: makeView([0, 9.5, 0]),
      sceneGeneration: 3,
      bodies: [lowLake, highRiver, waveLake, hiddenTop],
      queryBody: (guid, query) =>
        ok(
          makeQueryResult(
            guid,
            guid === 'river-high' ? 12 : 10,
            query.positionM[1],
            0,
            guid === 'lake-waves' ? 0.4 : 0,
          ),
        ),
    }).unwrap();
    expect(submergedBoth.selectedBody).toBe('lake-waves');
    expect(submergedBoth.postProcess?.materialGuid).toBe('00000000-0000-7000-8000-00000000000b');

    // At Y=11.0 (above waveLake 10+0.4, inside river-high 12), river-high is selected while hiddenTop is skipped.
    const elevatedRiver = selectWaterView({
      view: makeView([0, 11.0, 0]),
      sceneGeneration: 3,
      bodies: [lowLake, highRiver, waveLake, hiddenTop],
      queryBody: (guid, query) =>
        ok(
          makeQueryResult(
            guid,
            guid === 'river-high' ? 12 : 10,
            query.positionM[1],
            0,
            guid === 'lake-waves' ? 0.4 : 0,
          ),
        ),
    }).unwrap();
    expect(elevatedRiver.selectedBody).toBe('river-high');
    expect(elevatedRiver.depthUnderwaterM).toBeCloseTo(1.0, 5);
    expect(elevatedRiver.postProcess?.materialGuid).toBe('00000000-0000-7000-8000-00000000000a');
  });

  it('rejects invalid non-finite view inputs with invalid-view', () => {
    const invalid = selectWaterView({
      view: makeView([0, Number.NaN, 0]),
      sceneGeneration: 1,
      bodies: [],
      queryBody: () => err({ code: 'invalid-source', expected: 'x', hint: 'x' }),
    });
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: 'invalid-view' },
    });
  });

  it('respects authored spline depthM on overhanging river aqueducts and bounds dry air below the 0.10 m precise collision sweep', () => {
    const aqueductPoints = [
      {
        inputKey: 0,
        positionM: [0, 12, -20] as const,
        arriveTangentM: [0, 0, 40] as const,
        leaveTangentM: [0, 0, 40] as const,
        up: [0, 1, 0] as const,
        rollAngle: 0,
        angleUnit: 'degrees' as const,
        widthM: 8,
        depthM: 1.2,
        velocityMPerSec: 1,
        audioIntensity: 0,
      },
      {
        inputKey: 1,
        positionM: [0, 12, 20] as const,
        arriveTangentM: [0, 0, 40] as const,
        leaveTangentM: [0, 0, 40] as const,
        up: [0, 1, 0] as const,
        rollAngle: 0,
        angleUnit: 'degrees' as const,
        widthM: 8,
        depthM: 1.2,
        velocityMPerSec: 1,
        audioIntensity: 0,
      },
    ];
    const aqueduct = makeBody('river-aqueduct', {
      type: 'river',
      baseHeightM: 12,
      channelDepthM: 12.8,
      collision: { type: 'river-prism', enabled: true, channelDepthM: 12.8 },
      spline: { closed: false, points: aqueductPoints },
    });

    // 4.5 m in dry air below the 1.2 m-deep aqueduct floor (segmentBottomYM = 10.8 m -> cameraY = 6.3 m)
    const dryWalkwayBelow = selectWaterView({
      view: makeView([0, 6.3, 0], 0.25),
      sceneGeneration: 3,
      bodies: [aqueduct],
      queryBody: (_guid, query) =>
        ok(makeQueryResult('river-aqueduct', 12, query.positionM[1], 0, 0)),
    }).unwrap();
    expect(dryWalkwayBelow.intersection).toBe('above-water');
    expect(dryWalkwayBelow.visualPpActive).toBe(false);
    expect(dryWalkwayBelow.audioUnderwater).toBe(false);
    expect(dryWalkwayBelow.overlappedBodies).toEqual([]);

    // 15 cm below the 1.2 m prism bottom (cameraY = 10.65 m < 10.80 m - 0.10 m precise sweep) rejects immersion
    const belowSweepSlab = selectWaterView({
      view: makeView([0, 10.65, 0], 0.25),
      sceneGeneration: 3,
      bodies: [aqueduct],
      queryBody: (_guid, query) =>
        ok(makeQueryResult('river-aqueduct', 12, query.positionM[1], 0, 0)),
    }).unwrap();
    expect(belowSweepSlab.intersection).toBe('above-water');
    expect(belowSweepSlab.visualPpActive).toBe(false);
    expect(belowSweepSlab.audioUnderwater).toBe(false);

    // Inside the flume (cameraY = 11.4 m) and 6 cm laterally beside the flume side wall (x = 4.06 m, within 10 cm sweep) still activate!
    const insideFlume = selectWaterView({
      view: makeView([0, 11.4, 0], 0.25),
      sceneGeneration: 3,
      bodies: [aqueduct],
      queryBody: (_guid, query) =>
        ok(makeQueryResult('river-aqueduct', 12, query.positionM[1], 0, 0)),
    }).unwrap();
    expect(insideFlume.visualPpActive).toBe(true);
    expect(insideFlume.audioUnderwater).toBe(true);

    const lateralNearSweep = selectWaterView({
      view: makeView([4.06, 11.95, 0], 0.25),
      sceneGeneration: 3,
      bodies: [aqueduct],
      queryBody: (_guid, query) =>
        ok(makeQueryResult('river-aqueduct', 12, query.positionM[1], 0, 0)),
    }).unwrap();
    expect(lateralNearSweep.visualPpActive).toBe(true);

    // Disabled collision continues to reject hits
    const disabledAqueduct = makeBody('river-disabled', {
      type: 'river',
      baseHeightM: 12,
      collision: { type: 'none', enabled: false },
      spline: { closed: false, points: aqueductPoints },
    });
    const disabledRes = selectWaterView({
      view: makeView([0, 11.4, 0], 0.25),
      sceneGeneration: 3,
      bodies: [disabledAqueduct],
    }).unwrap();
    expect(disabledRes.visualPpActive).toBe(false);
  });
});
