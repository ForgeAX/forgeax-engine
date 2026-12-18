import { bench, describe } from 'vitest';
import type { Vec3, WaterBodyAsset } from '../src/contracts.js';
import {
  nearestLiveWaterSplineKey,
  nearestPreparedWaterSplineKey,
  prepareWaterQuerySpline,
  WATER_SPLINE_SEGMENT_STRIDE,
} from '../src/query-spline.js';
import { requireWaterValue } from '../src/contracts.js';

const PROBE_COUNT = 88;
const SEGMENT_COUNT = 32;
const SAMPLE_COUNT = 30;
const point = (inputKey: number, positionM: Vec3) => ({
  inputKey,
  positionM,
  interpolationMode: 'linear' as const,
  arriveTangentM: [0, 0, 0] as const,
  leaveTangentM: [0, 0, 0] as const,
  up: [0, 1, 0] as const,
  rollAngle: 0,
  angleUnit: 'degrees' as const,
  widthM: 4,
  depthM: 3,
  velocityMPerSec: 0,
  audioIntensity: 0,
});

const spline: WaterBodyAsset['spline'] = {
  closed: true,
  points: Array.from({ length: SEGMENT_COUNT }, (_, index) => {
    const angle = (index / SEGMENT_COUNT) * Math.PI * 2;
    return point(index * 0.75 + 0.125, [
      Math.cos(angle) * 100,
      Math.sin(angle * 3) * 2,
      Math.sin(angle) * 100,
    ]);
  }),
};
const preparation = prepareWaterQuerySpline(spline);
const probes: readonly Vec3[] = Array.from({ length: PROBE_COUNT }, (_, index) => {
  const angle = (index / PROBE_COUNT) * Math.PI * 2;
  const radius = 94 + (index % 7) * 2;
  return [Math.cos(angle) * radius, ((index % 9) - 4) * 0.35, Math.sin(angle) * radius];
});

const curvedRiverSpline: WaterBodyAsset['spline'] = {
  closed: false,
  points: Array.from({ length: SEGMENT_COUNT + 1 }, (_, index) => {
    const x = index * 12;
    const y = Math.sin(index * 0.35) * 3;
    const z = Math.cos(index * 0.4) * 14;
    return {
      ...point(index, [x, y, z]),
      interpolationMode: 'curve-custom-tangent' as const,
      arriveTangentM: [12, Math.cos(index * 0.35) * 1.05, -Math.sin(index * 0.4) * 5.6] as const,
      leaveTangentM: [12, Math.cos(index * 0.35) * 1.05, -Math.sin(index * 0.4) * 5.6] as const,
    };
  }),
};
const curvedPreparation = prepareWaterQuerySpline(curvedRiverSpline);
let motionTick = 0;

function originalLinearNearestKey(positionM: Vec3): number {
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

function runBatch(evaluate: (positionM: Vec3) => number): number {
  let checksum = 0;
  for (const probe of probes) checksum += evaluate(probe);
  return checksum;
}

function runMovingCurvedBatch(evaluate: (positionM: Vec3) => number): number {
  motionTick = (motionTick + 1) & 1023;
  const drift = (motionTick % 20) * 0.08;
  let checksum = 0;
  for (let i = 0; i < PROBE_COUNT; i++) {
    const baseX = 24 + (i % 22) * 14 + drift;
    const baseY = Math.sin(i * 0.25) * 1.2 + drift * 0.2;
    const baseZ = Math.cos(i * 0.3) * 10 - drift * 0.3;
    checksum += evaluate([baseX, baseY, baseZ]);
  }
  return checksum;
}

describe('Water linear nearest-query owner (88 probes × 32 closed segments)', () => {
  bench(
    'original full-polynomial evaluation on linear segments',
    () => {
      runBatch(originalLinearNearestKey);
    },
    { iterations: SAMPLE_COUNT, time: 0, warmupIterations: 5, warmupTime: 0 },
  );

  bench(
    'prepared 3m 3D voxel-cached nearest key',
    () => {
      runBatch((positionM) => nearestPreparedWaterSplineKey(preparation, positionM));
    },
    { iterations: SAMPLE_COUNT, time: 0, warmupIterations: 5, warmupTime: 0 },
  );
});

describe('Water curved Hermite river moving probes (88 moving probes × 32 cubic segments)', () => {
  bench(
    'uncached live degree-5 polynomial root solver',
    () => {
      runMovingCurvedBatch((positionM) =>
        nearestLiveWaterSplineKey(curvedPreparation.points, false, positionM),
      );
    },
    { iterations: SAMPLE_COUNT, time: 0, warmupIterations: 5, warmupTime: 0 },
  );

  bench(
    'UE 5.8 3m 3D voxel cache + local Newton-Raphson',
    () => {
      runMovingCurvedBatch((positionM) =>
        nearestPreparedWaterSplineKey(curvedPreparation, positionM),
      );
    },
    { iterations: SAMPLE_COUNT, time: 0, warmupIterations: 5, warmupTime: 0 },
  );
});
