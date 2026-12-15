import { describe, expect, it } from 'vitest';
import {
  DUAL_QUATERNION_SLOT_MARKER,
  encodeDualQuaternionPalette,
  isDualQuaternionSlot,
} from '../dual-quaternion';
import { skinVertexPosition } from '../plugin';

/** Column-major `translate(t) * rotate(q) * scale(s)` with optional per-axis scale. */
function rigid(
  q: readonly [number, number, number, number],
  t: readonly [number, number, number],
  s: readonly [number, number, number] | number = 1,
): number[] {
  const [x, y, z, w] = q;
  const n = Math.hypot(x, y, z, w);
  const [qx, qy, qz, qw] = [x / n, y / n, z / n, w / n];
  const [sx, sy, sz] = typeof s === 'number' ? [s, s, s] : s;
  return [
    (1 - 2 * (qy * qy + qz * qz)) * sx,
    2 * (qx * qy + qw * qz) * sx,
    2 * (qx * qz - qw * qy) * sx,
    0,
    2 * (qx * qy - qw * qz) * sy,
    (1 - 2 * (qx * qx + qz * qz)) * sy,
    2 * (qy * qz + qw * qx) * sy,
    0,
    2 * (qx * qz + qw * qy) * sz,
    2 * (qy * qz - qw * qx) * sz,
    (1 - 2 * (qx * qx + qy * qy)) * sz,
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function skin(
  palette: Float32Array,
  point: readonly number[],
  indices: number[],
  weights: number[],
) {
  const out = new Float64Array(4);
  const ok = skinVertexPosition(
    out,
    new Float32Array(point),
    new Uint16Array(indices),
    new Float32Array(weights),
    palette,
    0,
  );
  expect(ok).toBe(true);
  return Array.from(out.subarray(0, 3));
}

describe('dual-quaternion palette slots', () => {
  it('reproduces each rigid, uniformly scaled joint exactly at full weight', () => {
    const random = seeded(7);
    for (let trial = 0; trial < 200; trial++) {
      const matrix = rigid(
        [random() - 0.5, random() - 0.5, random() - 0.5, random() - 0.5],
        [random() * 20 - 10, random() * 20 - 10, random() * 20 - 10],
        0.25 + random() * 3,
      );
      const linear = new Float32Array(matrix);
      const dual = new Float32Array(matrix);
      expect(encodeDualQuaternionPalette(dual, 1)).toBe(-1);
      expect(isDualQuaternionSlot(dual, 0)).toBe(true);
      expect(dual[15]).toBe(DUAL_QUATERNION_SLOT_MARKER);
      const point = [random() * 2 - 1, random() * 2 - 1, random() * 2 - 1];
      const expected = skin(linear, point, [0, 0, 0, 0], [1, 0, 0, 0]);
      const actual = skin(dual, point, [0, 0, 0, 0], [1, 0, 0, 0]);
      for (let axis = 0; axis < 3; axis++) {
        expect(Math.abs((actual[axis] as number) - (expected[axis] as number))).toBeLessThan(2e-5);
      }
    }
  });

  it('blends a quaternion and its negation identically', () => {
    const palette = new Float32Array([
      ...rigid([0, 0, 0, 1], [0, 0, 0]),
      ...rigid([Math.sin(0.6), 0, 0, Math.cos(0.6)], [0.5, 0, 0]),
    ]);
    expect(encodeDualQuaternionPalette(palette, 2)).toBe(-1);
    const flipped = palette.slice();
    for (let k = 16; k < 24; k++) flipped[k] = -(flipped[k] as number);
    const point = [0.2, 0.3, -0.1];
    const a = skin(palette, point, [0, 1, 0, 0], [0.4, 0.6, 0, 0]);
    const b = skin(flipped, point, [0, 1, 0, 0], [0.4, 0.6, 0, 0]);
    for (let axis = 0; axis < 3; axis++) expect(b[axis]).toBeCloseTo(a[axis] as number, 6);
  });

  it('interpolates pure translations exactly as linear blending does', () => {
    const matrices = [...rigid([0, 0, 0, 1], [1, 2, 3]), ...rigid([0, 0, 0, 1], [-3, 0, 5])];
    const dual = new Float32Array(matrices);
    expect(encodeDualQuaternionPalette(dual, 2)).toBe(-1);
    const point = [0.5, -0.25, 1];
    const linear = skin(new Float32Array(matrices), point, [0, 1, 0, 0], [0.3, 0.7, 0, 0]);
    const blended = skin(dual, point, [0, 1, 0, 0], [0.3, 0.7, 0, 0]);
    for (let axis = 0; axis < 3; axis++)
      expect(blended[axis]).toBeCloseTo(linear[axis] as number, 5);
  });

  it.each([
    ['non-uniform scale', rigid([0, 0, 0, 1], [0, 0, 0], [1, 1.5, 1])],
    ['reflection', rigid([0, 0, 0, 1], [0, 0, 0], [1, 1, -1])],
    ['shear', [1, 0, 0, 0, 0.3, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]],
    ['projective row', [1, 0, 0, 0.2, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]],
    ['zero scale', rigid([0, 0, 0, 1], [0, 0, 0], 0)],
  ])('keeps the whole palette linear and names the joint with %s', (_name, bad) => {
    const palette = new Float32Array([
      ...rigid([0, 0, 0, 1], [0, 0, 0]),
      ...rigid([0, Math.sin(0.3), 0, Math.cos(0.3)], [0, 1, 0]),
      ...bad,
    ]);
    const before = palette.slice();
    expect(encodeDualQuaternionPalette(palette, 3)).toBe(2);
    expect(Array.from(palette)).toEqual(Array.from(before));
    expect(isDualQuaternionSlot(palette, 0)).toBe(false);
  });

  it('accepts exporter noise in the affine row', () => {
    const matrix = rigid([0, 0, Math.sin(0.4), Math.cos(0.4)], [1, 0, 0]);
    matrix[3] = 1e-7;
    matrix[15] = 1 - 1e-7;
    expect(encodeDualQuaternionPalette(new Float32Array(matrix), 1)).toBe(-1);
  });
});
