import { describe, expect, it } from 'vitest';
import type { P3 } from '../vec';
import { relaxOwned } from './helpers/brep-test-wrappers';
import { quadScaledJacobian } from './support';

// A 3x3 grid of quads with the centre vertex (4) owned; the centre sits off-centre so relaxation moves it.
const pos: P3[] = [
  [0, 0, 0],
  [1, 0, 0],
  [2, 0, 0],
  [0, 1, 0],
  [1.9, 1.1, 0],
  [2, 1, 0],
  [0, 2, 0],
  [1, 2, 0],
  [2, 2, 0],
];
const quads = [
  [0, 1, 4, 3],
  [1, 2, 5, 4],
  [3, 4, 7, 6],
  [4, 5, 8, 7],
] as [number, number, number, number][];
const at = (v: number): P3 => pos[v] as P3;

describe('relaxOwned (split-3 interior relaxation)', () => {
  it('moves only owned vertices and keeps shared and ring vertices fixed', () => {
    const moved = relaxOwned(quads, [4], at);
    expect([...moved.keys()]).toEqual([4]);
  });

  it('never lowers the face minimum scaled Jacobian and never folds a quad', () => {
    const moved = relaxOwned(quads, [4], at);
    const p = (v: number): P3 => moved.get(v) ?? at(v);
    const before = Math.min(...quads.map((q) => quadScaledJacobian(q.map(at))));
    const after = Math.min(...quads.map((q) => quadScaledJacobian(q.map(p))));
    expect(after).toBeGreaterThanOrEqual(before);
    expect(after).toBeGreaterThan(0);
  });

  it('returns no moves when the owned set is empty (no interior, nothing to relax)', () => {
    expect(relaxOwned(quads, [], at).size).toBe(0);
  });
});
