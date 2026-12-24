import { describe, expect, it } from 'vitest';
import {
  requireWaterValue,
  type Vec3,
  type WaterBodyAsset,
  WaterQueryFlags,
} from '../contracts.js';
import { waterDependencyMeshView } from '../dependency-mesh.js';
import { queryWaterBodySnapshot, type WaterQueryBodySnapshot } from '../query.js';
import {
  closingWaterSplinePoint,
  nearestLiveWaterSplineKey,
  nearestPreparedWaterSplineKey,
  prepareWaterQuerySpline,
  WATER_SPLINE_SEGMENT_STRIDE,
  WATER_SPLINE_VOXEL_CELL_SIZE_M,
  type WaterQuerySplinePreparation,
} from '../query-spline.js';

const point = (
  inputKey: number,
  positionM: Vec3,
  interpolationMode: 'linear' | 'curve-custom-tangent',
) => ({
  inputKey,
  positionM,
  interpolationMode,
  arriveTangentM: [8, 0, -16] as const,
  leaveTangentM: [8, 0, 16] as const,
  up: [0, 1, 0] as const,
  rollAngle: 0,
  angleUnit: 'degrees' as const,
  widthM: 4,
  depthM: 3,
  velocityMPerSec: 0,
  audioIntensity: 0,
});

function originalLinearNearestKey(
  preparation: WaterQuerySplinePreparation,
  positionM: Vec3,
): number {
  let bestKey = preparation.points[0]?.inputKey ?? 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  const data = preparation.segmentData;
  for (let seg = 0; seg < preparation.segmentCount; seg++) {
    const base = seg * WATER_SPLINE_SEGMENT_STRIDE;
    const inputKey = requireWaterValue(data[base]);
    const keyDelta = requireWaterValue(data[base + 1]);
    const p0x = requireWaterValue(data[base + 2]);
    const p0y = requireWaterValue(data[base + 3]);
    const p0z = requireWaterValue(data[base + 4]);
    const c1x = requireWaterValue(data[base + 5]);
    const c1y = requireWaterValue(data[base + 6]);
    const c1z = requireWaterValue(data[base + 7]);
    const denominator = c1x ** 2 + c1y ** 2 + c1z ** 2;
    const numerator =
      (p0x - positionM[0]) * c1x + (p0y - positionM[1]) * c1y + (p0z - positionM[2]) * c1z;
    const projected = denominator > 0 ? Math.max(0, Math.min(1, -numerator / denominator)) : 0;
    for (const t of [0, 1, projected]) {
      let distance = 0;
      for (let axis = 0; axis < 3; axis++) {
        const coordinate =
          requireWaterValue(data[base + 2 + axis]) -
          requireWaterValue(positionM[axis]) +
          requireWaterValue(data[base + 5 + axis]) * t +
          requireWaterValue(data[base + 8 + axis]) * t ** 2 +
          requireWaterValue(data[base + 11 + axis]) * t ** 3;
        distance += coordinate * coordinate;
      }
      if (distance < bestDistance) {
        bestDistance = distance;
        bestKey = inputKey + keyDelta * t;
      }
    }
  }
  return bestKey;
}

describe('admitted spline nearest-key preparation and UE 5.8 3m 3D voxel cache', () => {
  it('preserves the borrowed closing key and first-segment seam address on closed loops', () => {
    const corners: Vec3[] = [
      [0, 0, 0],
      [3, 1, 2],
      [7, 1, 4],
      [9, 0, 5],
    ];
    const points = corners.map((positionM, index) => ({
      ...point(index, positionM, 'curve-custom-tangent'),
      arriveTangentM: [1, 1, -1] as const,
      leaveTangentM: [1, 2, 1] as const,
    }));
    expect(closingWaterSplinePoint(points, 1).inputKey).toBe(4);
    expect(nearestLiveWaterSplineKey(points, true, [-0.8, 0, -0.8])).toBe(0);
    expect(
      nearestPreparedWaterSplineKey(
        prepareWaterQuerySpline({ points, closed: true }),
        [-0.8, 0, -0.8],
      ),
    ).toBe(0);
  });

  it.each([
    [0, 0, 0],
    [1e9, -2e9, 3e9],
    [-1e12, 1e12, -1e12],
  ] as const)('keeps the analytic curved midpoint at translated local origin %j', (x, y, z) => {
    const spline: WaterBodyAsset['spline'] = {
      closed: false,
      points: [
        point(0, [x, y, z], 'curve-custom-tangent'),
        point(1, [x + 8, y, z], 'curve-custom-tangent'),
      ],
    };
    expect(
      nearestPreparedWaterSplineKey(prepareWaterQuerySpline(spline), [x + 4, y, z + 3]),
    ).toBeCloseTo(0.5, 12);
  });

  it.each([
    [0, 0, 0],
    [1e9, -2e9, 3e9],
    [-1e12, 1e12, -1e12],
  ] as const)('keeps closed last-edge keys and first equal minimum at translated local origin %j', (x, y, z) => {
    const spline: WaterBodyAsset['spline'] = {
      closed: true,
      points: [
        point(0, [x, y, z], 'linear'),
        point(1, [x + 8, y, z], 'linear'),
        point(2, [x + 8, y, z + 8], 'linear'),
        point(3, [x, y, z + 8], 'linear'),
      ],
    };
    const prepared = prepareWaterQuerySpline(spline);
    expect(nearestPreparedWaterSplineKey(prepared, [x - 1, y, z + 4])).toBe(3.5);
    expect(nearestPreparedWaterSplineKey(prepared, [x + 4, y, z + 4])).toBe(0.5);
  });

  it('keeps the zero-length fallback and first equal-distance linear key', () => {
    const spline: WaterBodyAsset['spline'] = {
      closed: false,
      points: [
        point(0, [0, 0, 0], 'linear'),
        point(1, [0, 0, 0], 'linear'),
        point(2, [10, 0, 0], 'linear'),
      ],
    };
    const prepared = prepareWaterQuerySpline(spline);
    expect(nearestPreparedWaterSplineKey(prepared, [0, 0, 1])).toBe(0);
    expect(nearestPreparedWaterSplineKey(prepared, [10, 0, 0])).toBe(2);
  });

  it('matches the original linear oracle for ties, degeneracy, large coordinates and key seams', () => {
    const fixtures: readonly {
      readonly spline: WaterBodyAsset['spline'];
      readonly queries: readonly Vec3[];
    }[] = [
      {
        spline: {
          closed: false,
          points: [
            point(0.125, [0, 0, 0], 'linear'),
            point(0.75, [0, 0, 0], 'linear'),
            point(2.5, [10, 0, 0], 'linear'),
            point(3.125, [10, 0, 10], 'linear'),
          ],
        },
        queries: [
          [0, 0, 1],
          [10, 0, 0],
          [5, 0, 1],
          [10, 0, 5],
        ],
      },
      {
        spline: {
          closed: true,
          points: [
            point(0.25, [1e9, -2e9, 3e9], 'linear'),
            point(0.75, [1e9 + 8, -2e9, 3e9], 'linear'),
            point(1.25, [1e9 + 8, -2e9, 3e9 + 8], 'linear'),
            point(1.75, [1e9, -2e9, 3e9 + 8], 'linear'),
          ],
        },
        queries: [
          [1e9 - 1, -2e9, 3e9 + 4],
          [1e9 + 4, -2e9, 3e9 + 4],
          [1e9 + 4, -2e9, 3e9],
          [1e9, -2e9, 3e9],
        ],
      },
      {
        spline: {
          closed: false,
          points: [
            point(7.25, [-1e12, 1e12, -1e12], 'linear'),
            point(7.75, [-1e12, 1e12, -1e12], 'linear'),
          ],
        },
        queries: [
          [-1e12, 1e12, -1e12],
          [-1e12 + 4, 1e12, -1e12 + 2],
        ],
      },
    ];
    for (const { spline, queries } of fixtures) {
      const prepared = prepareWaterQuerySpline(spline);
      for (const query of queries) {
        expect(nearestPreparedWaterSplineKey(prepared, query)).toBe(
          originalLinearNearestKey(prepared, query),
        );
      }
    }
  });

  it('evaluates all four flat cubic segment vectors without assuming higher terms are zero', () => {
    const base = prepareWaterQuerySpline({
      closed: false,
      points: [
        point(0, [0, 0, 0], 'linear'),
        point(1, [10, 0, 0], 'linear'),
        point(2, [10, 0, 1], 'linear'),
        point(3, [10, 0, 2], 'linear'),
      ],
    });
    const setSeg = (seg: number, p0: Vec3, c1: Vec3, c2: Vec3, c3: Vec3) => {
      const o = seg * WATER_SPLINE_SEGMENT_STRIDE;
      base.segmentData.set(
        [seg, 1, ...p0, ...c1, ...c2, ...c3, -200, -200, -200, 200, 200, 200],
        o,
      );
    };
    setSeg(0, [0, 0, 0], [10, 0, 0], [100, 0, 0], [0, 0, 0]);
    setSeg(1, [0, 0, 1], [10, 0, 0], [0, 0, 0], [100, 0, 0]);
    setSeg(2, [0, 0, 2], [10, 0, 0], [0, 0, 0], [0, 0, 0]);
    expect(nearestPreparedWaterSplineKey(base, [5, 0, 0])).toBeCloseTo(
      (Math.sqrt(21) - 1) / 20,
      12,
    );
  });

  it('hits 3m 3D voxel cache for continuously moving probes in O(1) without touching non-neighbor segments and keeps < 1e-7 accuracy', () => {
    expect(WATER_SPLINE_VOXEL_CELL_SIZE_M).toBe(3);
    const segmentCount = 48;
    const spline: WaterBodyAsset['spline'] = {
      closed: false,
      points: Array.from({ length: segmentCount + 1 }, (_, index) => {
        const x = index * 12;
        const y = Math.sin(index * 0.35) * 4;
        const z = Math.cos(index * 0.4) * 14;
        return {
          ...point(index, [x, y, z], 'curve-custom-tangent'),
          arriveTangentM: [12, Math.cos(index * 0.35) * 1.4, -Math.sin(index * 0.4) * 5.6],
          leaveTangentM: [12, Math.cos(index * 0.35) * 1.4, -Math.sin(index * 0.4) * 5.6],
        };
      }),
    };
    const prepared = prepareWaterQuerySpline(spline);

    // Pick a 3m voxel near segment 20 (around x = 244..245.5, y = 2.6..3.8, z = -3.. -1.5).
    const origin = prepared.originM;
    const targetVoxel = [81, 0, -1] as const;
    const voxelBase: Vec3 = [
      origin[0] + targetVoxel[0] * 3,
      origin[1] + targetVoxel[1] * 3,
      origin[2] + targetVoxel[2] * 3,
    ];

    // Warm the 3m voxel with the first probe inside it.
    const firstProbe: Vec3 = [voxelBase[0] + 0.25, voxelBase[1] + 0.4, voxelBase[2] + 0.3];
    const firstExact = nearestLiveWaterSplineKey(prepared.points, false, firstProbe);
    const firstCached = nearestPreparedWaterSplineKey(prepared, firstProbe);
    expect(Math.abs(firstCached - firstExact)).toBeLessThan(1e-9);

    // Identify the cached seed segment for this voxel and poison all non-neighbor segments'
    // cubic coefficients so any O(N) scan would immediately return completely wrong distances/keys.
    let activeSlot = -1;
    for (let slot = 0; slot < 256; slot++) {
      if (prepared.cellCoords[slot * 3] === targetVoxel[0]) {
        activeSlot = slot;
        break;
      }
    }
    expect(activeSlot).toBeGreaterThanOrEqual(0);
    const seedSeg = requireWaterValue(prepared.cellSeg[activeSlot]);

    const untouchedPrepared = prepareWaterQuerySpline(spline);
    for (let seg = 0; seg < prepared.segmentCount; seg++) {
      if (Math.abs(seg - seedSeg) <= 1) continue;
      const offset = seg * WATER_SPLINE_SEGMENT_STRIDE;
      prepared.segmentData[offset + 2] = voxelBase[0] + 1.5;
      prepared.segmentData[offset + 3] = voxelBase[1] + 1.5;
      prepared.segmentData[offset + 4] = voxelBase[2] + 1.5;
    }

    // Move a ship pontoon continuously across 30 distinct positions inside the same 3m x 3m x 3m voxel.
    const keys: number[] = [];
    for (let step = 0; step < 30; step++) {
      const alpha = (step + 0.5) / 30;
      const movingProbe: Vec3 = [
        voxelBase[0] + 0.15 + alpha * 2.7,
        voxelBase[1] + 0.2 + Math.sin(alpha * Math.PI) * 2.4,
        voxelBase[2] + 0.2 + alpha * 2.5,
      ];
      const cachedKey = nearestPreparedWaterSplineKey(prepared, movingProbe);
      const exactKey = nearestLiveWaterSplineKey(untouchedPrepared.points, false, movingProbe);
      expect(Math.abs(cachedKey - exactKey)).toBeLessThan(1e-7);
      keys.push(cachedKey);
    }
    // Confirm keys change smoothly for moving probes rather than returning a stepped constant key.
    expect(new Set(keys.map((k) => k.toFixed(6))).size).toBeGreaterThan(20);
  });

  it('maintains < 1e-7 precision across sharp switchback bends and isolates per-spline caches', () => {
    const switchback: WaterBodyAsset['spline'] = {
      closed: true,
      points: [
        {
          ...point(0, [0, 0, 0], 'curve-custom-tangent'),
          arriveTangentM: [0, 1, -24],
          leaveTangentM: [24, 2, 18],
        },
        {
          ...point(1, [14, 3, 2], 'curve-custom-tangent'),
          arriveTangentM: [18, -2, -20],
          leaveTangentM: [-16, 1, 22],
        },
        {
          ...point(2, [3, 1, 8], 'curve-custom-tangent'),
          arriveTangentM: [-20, -1, 14],
          leaveTangentM: [-18, -2, -16],
        },
        {
          ...point(3, [-6, -2, 3], 'curve-custom-tangent'),
          arriveTangentM: [12, 1, -18],
          leaveTangentM: [16, 2, -12],
        },
      ],
    };
    const otherWorldSpline: WaterBodyAsset['spline'] = {
      closed: false,
      points: [
        point(10, [0, 0, 0], 'curve-custom-tangent'),
        point(20, [0, 5, 18], 'curve-custom-tangent'),
      ],
    };
    const prepA = prepareWaterQuerySpline(switchback);
    const prepB = prepareWaterQuerySpline(otherWorldSpline);

    for (let ix = -3; ix <= 6; ix++) {
      for (let iy = -1; iy <= 1; iy++) {
        for (let iz = -2; iz <= 4; iz++) {
          const probe: Vec3 = [ix * 2.1 + 0.37, iy * 1.7 - 0.23, iz * 1.9 + 0.41];
          const exactA = nearestLiveWaterSplineKey(prepA.points, true, probe);
          const exactB = nearestLiveWaterSplineKey(prepB.points, false, probe);
          const gotA1 = nearestPreparedWaterSplineKey(prepA, probe);
          const gotB = nearestPreparedWaterSplineKey(prepB, probe);
          const gotA2 = nearestPreparedWaterSplineKey(prepA, [
            probe[0] + 0.35,
            probe[1] - 0.2,
            probe[2] + 0.25,
          ]);
          const exactA2 = nearestLiveWaterSplineKey(prepA.points, true, [
            probe[0] + 0.35,
            probe[1] - 0.2,
            probe[2] + 0.25,
          ]);
          expect(Math.abs(gotA1 - exactA)).toBeLessThan(1e-7);
          expect(Math.abs(gotB - exactB)).toBeLessThan(1e-7);
          expect(Math.abs(gotA2 - exactA2)).toBeLessThan(1e-7);
        }
      }
    }
  });

  it('wires queryWaterBodySnapshot to WeakMap spline cache, precomputed VALID_FIELD_SETS, and memoized dependency-mesh views', () => {
    const spline: WaterBodyAsset['spline'] = {
      closed: false,
      points: [
        { ...point(0, [0, 2, 0], 'curve-custom-tangent'), velocityMPerSec: 3.5 },
        { ...point(1, [12, 1.5, 4], 'curve-custom-tangent'), velocityMPerSec: 4.0 },
        { ...point(2, [24, 1.0, -2], 'curve-custom-tangent'), velocityMPerSec: 4.5 },
      ],
    };
    const snapshot = {
      guid: '00000000-0000-4000-8000-000000000001',
      sceneGeneration: 1,
      worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      binding: { state: 'admitted' },
      dependencies: {},
      exclusionVolumes: [],
      asset: {
        kind: 'water-body',
        type: 'river',
        spline,
        baseHeightM: 2,
        overlapPriority: 0,
        maxWaveHeightM: 0,
        surfaceMaterialGuid: '00000000-0000-4000-8000-000000000002',
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [0, -4],
          [24, -4],
          [24, 4],
          [0, 4],
        ],
      },
    } as unknown as WaterQueryBodySnapshot;

    const flags =
      WaterQueryFlags.ComputeLocation |
      WaterQueryFlags.ComputeNormal |
      WaterQueryFlags.ComputeVelocity |
      WaterQueryFlags.ComputeDepth |
      WaterQueryFlags.ComputeImmersionDepth;
    const first = queryWaterBodySnapshot(snapshot, {
      positionM: [6.2, 0.5, 1.8],
      flags,
      timeSeconds: 0,
    });
    const second = queryWaterBodySnapshot(snapshot, {
      positionM: [6.9, 0.7, 2.1],
      flags,
      timeSeconds: 0,
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.valid).toBe(second.value.valid);
    expect(Object.isFrozen(first.value.valid)).toBe(true);
    const exactSecondKey = nearestLiveWaterSplineKey(spline.points, false, [6.9, 0.7, 2.1]);
    expect(Math.abs((second.value.splineKey ?? 0) - exactSecondKey)).toBeLessThan(1e-7);

    const meshCandidate = {
      kind: 'mesh',
      vertexLayout: {
        arrayStride: 12,
        attributes: [{ semantic: 'position', shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
      attributes: { position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1]) },
      indices: new Uint32Array([0, 1, 2]),
      submeshes: [{ topology: 'triangle-list', indexOffset: 0, indexCount: 3, materialSlot: 0 }],
    };
    const firstView = waterDependencyMeshView(meshCandidate);
    const secondView = waterDependencyMeshView(meshCandidate);
    expect(firstView).toBeDefined();
    expect(secondView).toBe(firstView);
  });
});
