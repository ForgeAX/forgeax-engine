import type { WaterFluidImpulse } from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import {
  appendImpulseRows,
  freshImpulses,
  STREAM_CAPACITY,
  STREAM_ROW,
} from '../water-fluid-impulse-stream';

const direct = (x: number): WaterFluidImpulse => ({
  kind: 'direct',
  positionM: [x, 0, 1],
  radiusM: 0.5,
  heightDeltaM: 0.25,
  foamStrength: 0,
  lifetimeSeconds: 0,
});
const splash: WaterFluidImpulse = {
  kind: 'splash',
  positionM: [2, 0, 3],
  radiusM: 1,
  heightDeltaM: -0.5,
  foamStrength: 0.5,
  lifetimeSeconds: 2,
  startOffsetSeconds: 0.25,
  strengthOverLifePower: 2,
};

describe('water fluid impulse stream', () => {
  it('carries direct and splash impulses unchanged', () => {
    const rows = appendImpulseRows([], [direct(1), splash]);
    expect(rows).toHaveLength(2 * STREAM_ROW);
    expect(freshImpulses(2, rows, 0)).toEqual([direct(1), splash]);
  });

  it('gives a receiver only what it has not applied', () => {
    let rows = appendImpulseRows([], [direct(1), direct(2)]);
    expect(freshImpulses(2, rows, 2)).toEqual([]);
    rows = appendImpulseRows(rows, [direct(3)]);
    expect(freshImpulses(3, rows, 2)).toEqual([direct(3)]);
    expect(freshImpulses(3, rows, 1)).toEqual([direct(2), direct(3)]);
  });

  it('gives a receiver that sees the stream for the first time what it holds', () => {
    const rows = appendImpulseRows([], [direct(1), direct(2)]);
    expect(freshImpulses(2, rows, undefined)).toEqual([direct(1), direct(2)]);
    expect(freshImpulses(0, [], undefined)).toEqual([]);
  });

  it('keeps a whole frame of impulses however many the source admitted', () => {
    const burst = Array.from({ length: STREAM_CAPACITY + 4 }, (_, index) => direct(index));
    const rows = appendImpulseRows(appendImpulseRows([], [direct(-1)]), burst);
    expect(rows).toHaveLength(burst.length * STREAM_ROW);
    expect(freshImpulses(burst.length + 1, rows, 1)).toEqual(burst);
  });

  it('loses the oldest impulses of earlier frames a late receiver missed', () => {
    let rows: Float32Array = new Float32Array();
    const frames = STREAM_CAPACITY + 4;
    for (let frame = 0; frame < frames; frame++) rows = appendImpulseRows(rows, [direct(frame)]);
    expect(rows).toHaveLength(STREAM_CAPACITY * STREAM_ROW);
    const fresh = freshImpulses(frames, rows, 0);
    expect(fresh).toHaveLength(STREAM_CAPACITY);
    expect(fresh[0]).toEqual(direct(4));
    expect(fresh.at(-1)).toEqual(direct(frames - 1));
  });

  it('counts across the u32 wrap of the sequence', () => {
    const rows = appendImpulseRows([], [direct(1), direct(2)]);
    expect(freshImpulses(1, rows, 0xffff_ffff)).toEqual([direct(1), direct(2)]);
  });
});
