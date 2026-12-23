import { describe, expect, it } from 'vitest';
import {
  computeWaterPontoonCoefficients,
  WaterBuoyancyCoefficientCache,
  type WaterPontoonCoefficientPoint,
} from '../buoyancy.js';
import type { Vec3 } from '../contracts.js';

const point = (
  index: number,
  localLocationM: Vec3,
  enabled = true,
  useCenterSocket = true,
  fallbackCoefficient?: number,
): WaterPontoonCoefficientPoint => ({
  index,
  enabled,
  useCenterSocket,
  localLocationM,
  ...(fallbackCoefficient !== undefined ? { fallbackCoefficient } : {}),
});

const solve = (positions: readonly Vec3[], com: Vec3 = [0, 0, 0]) =>
  computeWaterPontoonCoefficients(
    positions.map((pos, idx) => point(idx, pos, true, true)),
    com,
    true,
  );

describe(' UpdatePontoonCoefficients & ComputeSprungMasses in SI meters', () => {
  it('retains 1, 4, and 16 symmetric support fractions and preserves fallback coefficients on disabled pontoons', () => {
    const single = computeWaterPontoonCoefficients(
      [point(0, [-2, 0, 0], true, false, 1.0), point(1, [9, 8, 7], false, true, 0.75)],
      [0, 0, 0],
      true,
    );
    expect(single.valid).toBe(true);
    expect(single.configurationMask).toBe(1);
    expect(single.coefficients).toEqual([1.0, 0.75]);

    const quad = solve([
      [-2, 0, -2],
      [2, 0, -2],
      [-2, 0, 2],
      [2, 0, 2],
    ]);
    expect(quad.valid).toBe(true);
    expect(quad.configurationMask).toBe(0b1111);
    for (const c of quad.coefficients) {
      expect(c).toBeCloseTo(0.25, 6);
    }

    const grid16Positions: Vec3[] = [];
    for (const x of [-3, -1, 1, 3]) {
      for (const z of [-3, -1, 1, 3]) {
        grid16Positions.push([x, 0, z]);
      }
    }
    const sixteen = solve(grid16Positions);
    expect(sixteen.valid).toBe(true);
    expect(sixteen.coefficients).toHaveLength(16);
    expect(sixteen.coefficients.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);
  });

  it('handles N=2 lever distribution, planar <= 1e-10m coincidence split, and outside-COM fallback', () => {
    const two = solve(
      [
        [-1, 0, 0],
        [3, 0, 0],
      ],
      [0, 0, 0],
    );
    expect(two.valid).toBe(true);
    expect(two.coefficients[0]).toBeCloseTo(0.25, 6);
    expect(two.coefficients[1]).toBeCloseTo(0.75, 6);

    // Coincident in XZ despite large vertical Y difference -> 0.5 / 0.5 split
    const coincidentXZ = solve([
      [0, -10, 0],
      [0, 25, 0],
    ]);
    expect(coincidentXZ.valid).toBe(true);
    expect(coincidentXZ.coefficients).toEqual([0.5, 0.5]);

    // COM outside N=2 segment -> valid: false with center-of-mass-outside-support diagnostic & fallback 1.0
    const outsideTwo = solve(
      [
        [1, 0, 0],
        [3, 0, 0],
      ],
      [0, 0, 0],
    );
    expect(outsideTwo.valid).toBe(false);
    expect(outsideTwo.diagnostic?.reason).toBe('center-of-mass-outside-support');
    expect(outsideTwo.coefficients).toEqual([1.0, 1.0]);
  });

  it('distinguishes relative double-COM shift from socket single-COM shift per BuoyancyComponent.cpp:397-411', () => {
    // Relative pontoons shift by -LocalCOM when centerPontoonsOnCOM=true, then ComputeSprungMasses shifts by -LocalCOM again.
    // With LocalCOM = [1, 0, 0], relative points at [1, 0, 0] and [3, 0, 0] become [-1, 0] and [1, 0] in mass-spring space -> 0.5 / 0.5!
    const relativeCentered = computeWaterPontoonCoefficients(
      [point(0, [1, 0, 0], true, false), point(1, [3, 0, 0], true, false)],
      [1, 0, 0],
      true,
    );
    expect(relativeCentered.valid).toBe(true);
    expect(relativeCentered.coefficients[0]).toBeCloseTo(0.5, 6);
    expect(relativeCentered.coefficients[1]).toBeCloseTo(0.5, 6);

    // Socket pontoons only shift once by -LocalCOM: [0, 0, 0] and [2, 0, 0] around LocalCOM [1, 0, 0] -> 0.5 / 0.5
    const socketCentered = computeWaterPontoonCoefficients(
      [point(0, [0, 0, 0], true, true), point(1, [2, 0, 0], true, true)],
      [1, 0, 0],
      true,
    );
    expect(socketCentered.valid).toBe(true);
    expect(socketCentered.coefficients[0]).toBeCloseTo(0.5, 6);
    expect(socketCentered.coefficients[1]).toBeCloseTo(0.5, 6);
  });

  it('solves constant-Z aligned, general planar triangles, and caches results by enabled-mask & geometry', () => {
    const alignedZ = solve([
      [-2, 0, 0.0004],
      [0, 0, -0.0004],
      [2, 0, 0.0002],
    ]);
    expect(alignedZ.valid).toBe(true);
    expect(alignedZ.coefficients.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);

    const triangle = solve([
      [-2, 0, -1],
      [2, 0, -1],
      [0, 0, 2],
    ]);
    expect(triangle.valid).toBe(true);
    expect(triangle.coefficients[0]).toBeCloseTo(1 / 3, 5);
    expect(triangle.coefficients[1]).toBeCloseTo(1 / 3, 5);
    expect(triangle.coefficients[2]).toBeCloseTo(1 / 3, 5);

    // Collinear diagonal points -> singular-planar-determinant fallback
    const collinearDiagonal = solve([
      [-1, 0, -1],
      [0, 0, 0],
      [1, 0, 1],
    ]);
    expect(collinearDiagonal.valid).toBe(false);
    expect(collinearDiagonal.diagnostic?.reason).toBe('singular-planar-determinant');

    const cache = new WaterBuoyancyCoefficientCache();
    const pts = [
      point(0, [-1, 0, -1]),
      point(1, [1, 0, -1]),
      point(2, [-1, 0, 1]),
      point(3, [1, 0, 1]),
    ];
    const first = cache.resolve(pts, [0, 0, 0], true);
    const second = cache.resolve(pts, [0, 0, 0], true);
    expect(second).toBe(first);
  });
});
