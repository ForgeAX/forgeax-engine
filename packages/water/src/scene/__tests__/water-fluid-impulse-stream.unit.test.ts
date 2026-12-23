import { describe, expect, it } from 'vitest';
import {
  appendImpulseRows,
  freshImpulses,
  markWorldPublishesBuoyancyImpulses,
  type ShallowWaterStreamImpact,
  STREAM_CAPACITY,
  STREAM_ROW,
  worldPublishesBuoyancyImpulses,
} from '../water-fluid-impulse-stream';

const direct = (x: number): ShallowWaterStreamImpact => ({
  kind: 'direct',
  positionM: { x, y: 0, z: 1 },
  velocityMps: { x: 0, y: -2, z: 0 },
  radiusM: 0.5,
  lifetimeSeconds: 1.5,
});
const splash: ShallowWaterStreamImpact = {
  kind: 'splash',
  positionM: { x: 2, y: 0, z: 3 },
  velocityMps: { x: 1, y: -4, z: 0.5 },
  radiusM: 1,
  lifetimeSeconds: 2,
  startOffsetSeconds: 0.25,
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

  it('tracks plugin-managed buoyancy impulse publication per world', () => {
    const localWorld = {};
    const splitWorld = {};
    expect(worldPublishesBuoyancyImpulses(localWorld)).toBe(false);
    expect(worldPublishesBuoyancyImpulses(splitWorld)).toBe(false);
    markWorldPublishesBuoyancyImpulses(splitWorld);
    expect(worldPublishesBuoyancyImpulses(localWorld)).toBe(false);
    expect(worldPublishesBuoyancyImpulses(splitWorld)).toBe(true);
  });
});
