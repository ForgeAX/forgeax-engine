import { describe, expect, it } from 'vitest';
import { compileWaterSpline, type WaterSplinePointInput } from '../body-spline.js';
import { type Vec3, type WaterBodyAsset, WaterQueryFlags } from '../contracts.js';
import { queryWaterBodySnapshot } from '../query.js';
import {
  evaluateWaterSplineWorldAtKey,
  findInputKeyClosestToWorldLocation,
  getWaterSplineKeyFast,
  projectWorldPointToWaterSpline,
  solveQuinticPolynomialRootsInOpenInterval,
} from '../query-spline.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const curvedPoint = (
  inputKey: number,
  positionM: Vec3,
  interpolationMode: 'linear' | 'curve-custom-tangent' = 'curve-custom-tangent',
): WaterSplinePointInput => ({
  inputKey,
  positionM,
  interpolationMode,
  arriveTangentM: [8, 0, -16],
  leaveTangentM: [8, 0, 16],
  up: [0, 1, 0],
  widthM: 8,
  depthM: 4,
  velocityMPerSec: 2.5,
  audioIntensity: 0.5,
});

describe(' quintic spline nearest-key solver, GetWaterSplineKeyFast & cross-section projection', () => {
  it('isolates open-interval quintic roots accurately without endpoint leakage', () => {
    // (t - 0.25)(t - 0.5)(t - 0.75) = t^3 - 1.5 t^2 + 0.6875 t - 0.09375
    const roots = solveQuinticPolynomialRootsInOpenInterval([-0.09375, 0.6875, -1.5, 1, 0, 0]);
    expect(roots).toHaveLength(3);
    expect(roots[0]).toBeCloseTo(0.25, 6);
    expect(roots[1]).toBeCloseTo(0.5, 6);
    expect(roots[2]).toBeCloseTo(0.75, 6);
  });

  it.each([
    0, 1_000_000_000, -1_000_000_000_000,
  ])('preserves LWC-safe analytic curved midpoint and closed-loop seam keys at origin offset %s', (offset) => {
    const openSpline = compileWaterSpline({
      closed: false,
      points: [curvedPoint(0, [offset, 0, offset]), curvedPoint(1, [offset + 16, 0, offset])],
    });
    const mid = evaluateWaterSplineWorldAtKey(openSpline, 0.5, IDENTITY);
    const key = findInputKeyClosestToWorldLocation(openSpline, mid.positionM, IDENTITY);
    expect(key).toBeCloseTo(0.5, 6);

    const closedLoop = compileWaterSpline({
      closed: true,
      points: [
        curvedPoint(0, [offset, 0, offset], 'linear'),
        curvedPoint(1, [offset + 10, 0, offset], 'linear'),
        curvedPoint(2, [offset + 10, 0, offset + 10], 'linear'),
        curvedPoint(3, [offset, 0, offset + 10], 'linear'),
      ],
    });
    // Midpoint on closing edge (point 3 -> point 0) maps to key ~ 3.5 in [3, 4)
    const closingEdgeKey = findInputKeyClosestToWorldLocation(
      closedLoop,
      [offset, 0, offset + 5],
      IDENTITY,
    );
    expect(closingEdgeKey).toBeCloseTo(3.5, 6);
  });

  it('tracks moving probes via getWaterSplineKeyFast segment cache and recovers across sharp switchbacks', () => {
    const switchback = compileWaterSpline({
      closed: false,
      points: [
        curvedPoint(0, [0, 0, 0], 'linear'),
        curvedPoint(1, [20, 0, 0], 'linear'),
        curvedPoint(2, [20, 0, 4], 'linear'),
        curvedPoint(3, [0, 0, 4], 'linear'),
      ],
    });
    const cache = new Map<string, number>();

    for (const x of [2, 5, 9, 14, 18]) {
      const fastKey = getWaterSplineKeyFast([x, 0, 0.2], switchback, cache, 'river', IDENTITY);
      const exactKey = findInputKeyClosestToWorldLocation(switchback, [x, 0, 0.2], IDENTITY);
      expect(fastKey).toBeCloseTo(exactKey, 6);
    }

    // Step through turn segment (z = 2.0, x = 19.8) then along upper switchback leg (z = 4.2, x = 4)
    getWaterSplineKeyFast([19.8, 0, 2.0], switchback, cache, 'river', IDENTITY);
    const jumpedFast = getWaterSplineKeyFast([4, 0, 4.2], switchback, cache, 'river', IDENTITY);
    const jumpedExact = findInputKeyClosestToWorldLocation(switchback, [4, 0, 4.2], IDENTITY);
    expect(jumpedFast).toBeCloseTo(jumpedExact, 6);
  });

  it('projects river cross-sections and evaluates queryWaterBodySnapshot river immersion & velocity', () => {
    const spline = compileWaterSpline({
      closed: false,
      points: [curvedPoint(0, [0, 4, -10], 'linear'), curvedPoint(1, [0, 2, 10], 'linear')],
    });
    const proj = projectWorldPointToWaterSpline(spline, [2, 3.0, 0], IDENTITY);
    expect(proj.inputKey).toBeCloseTo(0.5, 6);
    expect(proj.positionM[1]).toBeCloseTo(3.0, 6);
    expect(Math.abs(proj.lateralOffsetM)).toBeCloseTo(2.0, 6);

    const riverAsset: WaterBodyAsset = {
      kind: 'water-body',
      type: 'river',
      baseHeightM: 0,
      overlapPriority: 0,
      surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
      flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
      collision: { type: 'river-prism', enabled: true },
      queryFootprint: [
        [-4, -10],
        [4, -10],
        [4, 10],
        [-4, 10],
      ],
      spline: {
        closed: false,
        points: [
          {
            inputKey: 0,
            positionM: [0, 3, -10],
            arriveTangentM: [0, 0, 20],
            leaveTangentM: [0, 0, 20],
            rotationQuat: [0, 0, 0, 1],
            up: [0, 1, 0],
            interpolationMode: 'linear',
            widthM: 8,
            depthM: 4,
            velocityMPerSec: 2.5,
            audioIntensity: 0.5,
          },
          {
            inputKey: 1,
            positionM: [0, 3, 10],
            arriveTangentM: [0, 0, 20],
            leaveTangentM: [0, 0, 20],
            rotationQuat: [0, 0, 0, 1],
            up: [0, 1, 0],
            interpolationMode: 'linear',
            widthM: 8,
            depthM: 4,
            velocityMPerSec: 2.5,
            audioIntensity: 0.5,
          },
        ],
      },
    };

    const res = queryWaterBodySnapshot(
      {
        guid: 'river-main',
        sceneGeneration: 1,
        worldMatrixM: IDENTITY,
        asset: riverAsset,
        registered: true,
        exclusionVolumes: [],
        dependencies: [],
      },
      {
        positionM: [1, 2.0, 0],
        flags:
          WaterQueryFlags.ComputeLocation |
          WaterQueryFlags.ComputeDepth |
          WaterQueryFlags.ComputeImmersionDepth |
          WaterQueryFlags.ComputeVelocity,
        timeSeconds: 0,
      },
    ).unwrap();
    expect(res.surfaceM?.[1]).toBeCloseTo(3.0, 5);
    expect(res.immersionM).toBeCloseTo(1.0, 5);
    expect(res.depthM).toBeCloseTo(4.0, 5);
    expect(Math.hypot(...(res.velocityMPerSec ?? [0, 0, 0]))).toBeCloseTo(2.5, 4);
  });
});
