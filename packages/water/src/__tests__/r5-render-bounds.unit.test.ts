import { describe, expect, it } from 'vitest';
import { WATER_OCEAN_DEFAULT_EXTENT_M, waterBodyRenderBounds } from '../body-geometry.js';
import type { WaterBodyAsset } from '../contracts.js';
import { validateWaterAsset } from '../validate.js';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const affine = [1, 0.5, 0, 0, 0, 2, 0, 0, 0, -0.25, 1, 0, 0, 10, 0, 1];
const mesh = { data: [0, 1, 0, 4, 2, 4, 0, 2, 4], offset: 0, stride: 3, components: 3, count: 3 };
const DYNAMIC_WAVE_HEIGHT_M = 3.25;

const body = (type: WaterBodyAsset['type']): WaterBodyAsset => ({
  kind: 'water-body',
  type,
  baseHeightM: 1,
  overlapPriority: 0,
  ...(type === 'lake' || type === 'river' ? { maxWaveHeightOffsetM: 0.75 } : {}),
  channelDepthM: 4,
  ...(type === 'ocean'
    ? {
        oceanExtentM: [20, 40] as const,
        oceanCenterM: [2, 3] as const,
      }
    : {}),
  ...(type === 'custom' ? { customMeshOverrideGuid: '00000000-0000-7000-8000-000000000008' } : {}),
  surfaceMaterialGuid: '00000000-0000-7000-8000-000000000001',
  flags: { affectsWaterInfo: false, affectsWaterMesh: type !== 'custom', affectsLandscape: false },
  collision: { type: 'none', enabled: false },
  queryFootprint: [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ],
  spline: {
    closed: type === 'lake' || type === 'ocean',
    points: [
      [0, 1, 0],
      [4, 2, 0],
      [4, 2, 4],
      [0, 1, 4],
    ].map((positionM, inputKey) => ({
      inputKey,
      positionM: positionM as [number, number, number],
      arriveTangentM: [0, 0, 0],
      leaveTangentM: [0, 0, 0],
      rotationQuat: [0, 0, 0, 1] as const,
      up: [0, 1, 0],
      widthM: 1,
      depthM: 1.5,
      velocityMPerSec: 0,
      audioIntensity: 0,
    })),
  },
});

const closeVec3 = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((value, index) => {
    expect(actual[index]).toBeCloseTo(value, 6);
  });
};

describe(' waterBodyRenderBounds 3D world AABB authorities', () => {
  it('expands Lake render bounds downward by channelDepthM and upward by max(maxWaveHeightM, maxWaveHeightOffsetM)', () => {
    const bounds = waterBodyRenderBounds(body('lake'), identity, [], DYNAMIC_WAVE_HEIGHT_M);
    // baseHeightM = 1, channelDepthM = 4 -> minY = -3; wavePadM = max(3.25, 0.75) = 3.25 -> maxY = 4.25
    expect(bounds.minM[1]).toBeCloseTo(-3, 6);
    expect(bounds.maxM[1]).toBeCloseTo(4.25, 6);

    const staticOnly = waterBodyRenderBounds(body('lake'), identity, [], 0);
    expect(staticOnly.minM[1]).toBeCloseTo(-3, 6);
    expect(staticOnly.maxM[1]).toBeCloseTo(1.75, 6);

    const moved = waterBodyRenderBounds(body('lake'), affine, [], DYNAMIC_WAVE_HEIGHT_M);
    expect(moved.minM[1]).toBeLessThan(moved.maxM[1]);
    expect(moved.maxM[1]).toBeGreaterThan(18);
  });

  it('unions River spline floor/channel depth with mesh vertex windows under affine transforms', () => {
    const bounds = waterBodyRenderBounds(body('river'), affine, [mesh], DYNAMIC_WAVE_HEIGHT_M);
    expect(bounds.minM[1]).toBeLessThan(10);
    expect(bounds.maxM[1]).toBeGreaterThan(20);
  });

  it('computes Ocean bounds around oceanCenterM + heightOffsetM and Custom bounds from static mesh windows', () => {
    const scaled = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 7, 10, -8, 1];
    const ocean = waterBodyRenderBounds(
      { ...body('ocean'), heightOffsetM: 0.75 },
      scaled,
      [],
      DYNAMIC_WAVE_HEIGHT_M,
    );
    // Local: X in [2-10, 2+10] = [-8, 12], Y in [1.75-4, 1.75+3.25] = [-2.25, 5.0], Z in [3-20, 3+20] = [-17, 23]
    closeVec3(ocean.minM, [2 * -8 + 7, 3 * -2.25 + 10, 4 * -17 - 8]);
    closeVec3(ocean.maxM, [2 * 12 + 7, 3 * 5.0 + 10, 4 * 23 - 8]);

    const custom = waterBodyRenderBounds(body('custom'), affine, [mesh], DYNAMIC_WAVE_HEIGHT_M);
    // Local mesh: X in [0..4], Y in [1..2], Z in [0..4]; affine Y' = 0.5*X + 2*Y - 0.25*Z + 10 -> min at (0,1,4)=11, max at (4,2,0)=16
    expect(custom.minM[1]).toBeCloseTo(11, 6);
    expect(custom.maxM[1]).toBeCloseTo(16, 6);
  });

  it('admits dynamic maxWaveHeightOffsetM defaults and rejects retired static maxWaveHeightM or negative channelDepthM', () => {
    const { maxWaveHeightOffsetM: _offset, channelDepthM: _depth, ...minimalLake } = body('lake');
    expect(validateWaterAsset(minimalLake).ok).toBe(true);
    const minimalBounds = waterBodyRenderBounds(minimalLake, identity);
    expect(minimalBounds.minM[1]).toBeCloseTo(1, 6);
    expect(minimalBounds.maxM[1]).toBeCloseTo(1, 6);
    expect(validateWaterAsset({ ...minimalLake, maxWaveHeightOffsetM: 4 }).ok).toBe(true);
    expect(validateWaterAsset({ ...minimalLake, maxWaveHeightM: 3.25 }).ok).toBe(false);
    expect(validateWaterAsset({ ...minimalLake, channelDepthM: -1 }).ok).toBe(false);
  });

  it('falls back to [512, 512] m OceanExtents default in render bounds and rejects negative Ocean heightOffsetM', () => {
    expect(WATER_OCEAN_DEFAULT_EXTENT_M).toEqual([512, 512]);
    const { oceanExtentM: _omitted, ...oceanWithoutExtent } = body('ocean');
    expect(validateWaterAsset(oceanWithoutExtent).ok).toBe(true);
    expect(validateWaterAsset({ ...oceanWithoutExtent, heightOffsetM: 0 }).ok).toBe(true);
    expect(validateWaterAsset({ ...oceanWithoutExtent, heightOffsetM: -0.5 }).ok).toBe(false);
    expect(validateWaterAsset({ ...oceanWithoutExtent, oceanExtentM: [0, 512] }).ok).toBe(false);
    const defaultOceanBounds = waterBodyRenderBounds(
      oceanWithoutExtent,
      affine,
      [],
      DYNAMIC_WAVE_HEIGHT_M,
    );
    const explicit512Bounds = waterBodyRenderBounds(
      { ...oceanWithoutExtent, oceanExtentM: [512, 512] },
      affine,
      [],
      DYNAMIC_WAVE_HEIGHT_M,
    );
    expect(defaultOceanBounds).toEqual(explicit512Bounds);
  });
});
