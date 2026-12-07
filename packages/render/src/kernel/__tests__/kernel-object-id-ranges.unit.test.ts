// Released kernel object id ranges are reused oldest first, per size class.

import { describe, expect, it } from 'vitest';
import { KernelObjectIdRanges } from '../kernel-object-id-ranges';

describe('KernelObjectIdRanges', () => {
  it('hands released ranges back in release order', () => {
    const ids = new KernelObjectIdRanges(1, 1 << 20);
    const [a, b, c] = [ids.allocate(1), ids.allocate(1), ids.allocate(1)] as number[];
    for (const base of [a, b, c]) ids.release(base as number, 1);
    expect([ids.allocate(1), ids.allocate(1), ids.allocate(1)]).toEqual([a, b, c]);
    expect(ids.allocate(1)).toBe((c as number) + 1);
  });

  it('keeps release order through sustained churn and never repeats a live id', () => {
    const ids = new KernelObjectIdRanges(1, 1 << 20);
    const live: number[] = [];
    for (let i = 0; i < 4096; i++) live.push(ids.allocate(1) as number);
    for (let step = 0; step < 20_000; step++) {
      const oldest = live.shift() as number;
      ids.release(oldest, 1);
      const next = ids.allocate(1) as number;
      expect(next).toBe(oldest);
      live.push(next);
    }
    expect(new Set(live).size).toBe(live.length);
  });

  it('keeps size classes apart', () => {
    const ids = new KernelObjectIdRanges(1, 1 << 20);
    const single = ids.allocate(1) as number;
    const quad = ids.allocate(3) as number;
    ids.release(quad, 3);
    ids.release(single, 1);
    expect(ids.allocate(1)).toBe(single);
    expect(ids.allocate(4)).toBe(quad);
  });
});
