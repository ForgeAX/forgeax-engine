import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import type { WaterBodySnapshot, WaterQueryResult } from '../contracts.js';
import {
  selectWaterView,
  WATER_VIEW_ENTER_OFFSET_M,
  WATER_VIEW_EXIT_OFFSET_M,
  type WaterViewInput,
} from '../view-state.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function makeBody(
  guid: string,
  overrides: Partial<WaterBodySnapshot['asset']> = {},
  worldMatrixM: readonly number[] = IDENTITY,
): WaterBodySnapshot {
  return {
    guid,
    sourceAssetGuid: guid,
    worldMatrixM,
    sourceVersion: '1',
    sceneGeneration: 3,
    exclusionVolumes: [],
    binding: { kind: 'zone-unbound', retryOnCatalogChange: true },
    dependencies: [],
    dirty: false,
    asset: {
      kind: 'water-body',
      type: 'lake',
      baseHeightM: 10,
      overlapPriority: 1,
      maxWaveHeightM: 0.4,
      surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
      underwaterPostProcessMaterialGuid: '00000000-0000-7000-8000-000000000009',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'none', enabled: false },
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
    locationM: [0, surfaceY, 0],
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

describe('selectWaterView zero-FFI geometric camera underwater & Split-Lens state', () => {
  it('culls out-of-bounds XZ points, concave bays, and island holes before querying', () => {
    const queryBody = vi.fn(() =>
      err({ code: 'body-unregistered' as const, expected: 'none', hint: 'none' }),
    );
    // L-shaped bay inside [-20, 20]^2 AABB with dry land in the upper-right quadrant (x > 0, z > 0)
    // and an island hole at [-12, -8] x [-12, -8].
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
              [-12, -12],
              [-8, -12],
              [-8, -8],
              [-12, -8],
            ],
          ],
        },
      } as never,
    });

    for (const dryPoint of [
      [50, 5, 0], // outside AABB
      [10, 5, 10], // inside AABB, outside L-shaped polygon
      [-10, 5, -10], // inside outer polygon, inside island hole
    ] as const) {
      const state = selectWaterView({
        view: makeView(dryPoint),
        sceneGeneration: 3,
        bodies: [concaveBay],
        queryBody,
      }).unwrap();
      expect(state.visualPpActive).toBe(false);
      expect(state.audioUnderwater).toBe(false);
      expect(state.intersection).toBe('none');
    }
    expect(queryBody).not.toHaveBeenCalled();
  });

  it('activates visualPpActive on Split-Lens near-plane intersection while keeping audioUnderwater gated on submersion', () => {
    const body = makeBody('ocean-main');
    const surfaceY = 10.2;
    const nearRadiusM = 0.06;
    const queryBody = (_guid: string, query: { positionM: readonly [number, number, number] }) =>
      ok(makeQueryResult('ocean-main', surfaceY, query.positionM[1], 0.2, 0.4));

    // Above +nearPlaneCornerDistanceM -> camera frustum completely above water
    const aboveFrustum = selectWaterView({
      view: makeView([0, surfaceY + nearRadiusM + 0.02, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      previouslyUnderwater: false,
      queryBody,
    }).unwrap();
    expect(aboveFrustum.visualPpActive).toBe(false);
    expect(aboveFrustum.audioUnderwater).toBe(false);

    // Split-Lens (+0.03m <= +0.06m): near plane slices water -> visualPpActive true, audioUnderwater false!
    const splitLens = selectWaterView({
      view: makeView([0, surfaceY + 0.03, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      previouslyUnderwater: false,
      queryBody,
    }).unwrap();
    expect(splitLens.visualPpActive).toBe(true);
    expect(splitLens.audioUnderwater).toBe(false);
    expect(splitLens.selectedBody).toBe('ocean-main');

    // Camera center submerged (-0.08m < 0) -> both visualPpActive and audioUnderwater true
    const submerged = selectWaterView({
      view: makeView([0, surfaceY + WATER_VIEW_ENTER_OFFSET_M, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      previouslyUnderwater: false,
      queryBody,
    }).unwrap();
    expect(submerged.visualPpActive).toBe(true);
    expect(submerged.audioUnderwater).toBe(true);

    // Exit hysteresis holds below nearRadiusM + WATER_VIEW_EXIT_OFFSET_M (+0.11m) and exits at +0.11m
    const heldNearExit = selectWaterView({
      view: makeView([0, surfaceY + nearRadiusM + 0.03, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      previouslyUnderwater: true,
      queryBody,
    }).unwrap();
    expect(heldNearExit.visualPpActive).toBe(true);

    const exited = selectWaterView({
      view: makeView([0, surfaceY + nearRadiusM + WATER_VIEW_EXIT_OFFSET_M, 0], nearRadiusM),
      sceneGeneration: 3,
      bodies: [body],
      previouslyUnderwater: true,
      queryBody,
    }).unwrap();
    expect(exited.visualPpActive).toBe(false);
    expect(exited.selectedBody).toBeUndefined();
  });

  it('selects the highest overlapping water surface and skips hidden or excluded bodies', () => {
    const lowLake = makeBody('lake-low', { overlapPriority: 10 });
    const highRiver = makeBody('river-high', {
      overlapPriority: 1,
      underwaterPostProcessMaterialGuid: '00000000-0000-7000-8000-00000000000a',
    });
    const hiddenTop = makeBody('hidden-top', {
      renderOptions: { castShadow: false, receiveShadow: false, visible: false },
    });

    const state = selectWaterView({
      view: makeView([0, 9.5, 0]),
      sceneGeneration: 3,
      bodies: [lowLake, highRiver, hiddenTop],
      queryBody: (guid, query) =>
        ok(makeQueryResult(guid, guid === 'river-high' ? 12 : 10, query.positionM[1])),
    }).unwrap();
    expect(state.selectedBody).toBe('river-high');
    expect(state.immersionDepthM).toBeCloseTo(2.5, 5);
    expect(state.postProcess?.materialGuid).toBe('00000000-0000-7000-8000-00000000000a');
  });

  it('rejects invalid non-finite view inputs with water-view-input-invalid', () => {
    const invalid = selectWaterView({
      view: makeView([0, Number.NaN, 0]),
      sceneGeneration: 1,
      bodies: [],
      queryBody: () => err({ code: 'invalid-source', expected: 'x', hint: 'x' }),
    });
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: 'water-view-input-invalid' },
    });
  });
});
