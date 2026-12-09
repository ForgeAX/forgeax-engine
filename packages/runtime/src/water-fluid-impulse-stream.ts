// Row layout of `WaterFluidImpulseStream`: how fluid impulses travel from the World gameplay
// runs in to the World that steps the fluid.

import type { WaterFluidImpulse } from '@forgeax/engine-water';

/** Values per impulse row. */
export const STREAM_ROW = 10;
/**
 * Impulses a stream keeps from earlier frames, for a receiver that applies several source frames
 * as one delta. The impulses of the newest frame are always kept whole.
 */
export const STREAM_CAPACITY = 16;

/**
 * The stream's rows after `taken` joins them, oldest first: all of `taken`, which the source
 * system already bounded by the recipe's capacity, and earlier rows while fewer than
 * `STREAM_CAPACITY` are held.
 */
export function appendImpulseRows(
  rows: ArrayLike<number>,
  taken: readonly WaterFluidImpulse[],
): Float32Array {
  const kept = Array.from(rows);
  for (const impulse of taken)
    kept.push(
      impulse.positionM[0],
      impulse.positionM[1],
      impulse.positionM[2],
      impulse.radiusM,
      impulse.heightDeltaM,
      impulse.foamStrength,
      impulse.lifetimeSeconds,
      impulse.kind === 'splash' ? 1 : 0,
      impulse.kind === 'splash' ? impulse.startOffsetSeconds : 0,
      impulse.kind === 'splash' ? impulse.strengthOverLifePower : 0,
    );
  return new Float32Array(kept.slice(-Math.max(STREAM_CAPACITY, taken.length) * STREAM_ROW));
}

/**
 * The impulses of a stream at `sequence` that a receiver which last applied `applied` has not
 * seen. A stream seen for the first time (`applied` undefined) yields what it holds. Impulses
 * that left the stream between two applied deltas are lost.
 */
export function freshImpulses(
  sequence: number,
  rows: ArrayLike<number>,
  applied: number | undefined,
): WaterFluidImpulse[] {
  const held = Math.floor(rows.length / STREAM_ROW);
  const fresh = Math.min(held, (sequence - (applied ?? sequence - held)) >>> 0);
  const impulses: WaterFluidImpulse[] = [];
  for (let row = held - fresh; row < held; row++) {
    const at = row * STREAM_ROW;
    const value = (offset: number) => rows[at + offset] as number;
    const shared = {
      positionM: [value(0), value(1), value(2)] as const,
      radiusM: value(3),
      heightDeltaM: value(4),
      foamStrength: value(5),
      lifetimeSeconds: value(6),
    };
    impulses.push(
      value(7) === 1
        ? {
            ...shared,
            kind: 'splash',
            startOffsetSeconds: value(8),
            strengthOverLifePower: value(9),
          }
        : { ...shared, kind: 'direct' },
    );
  }
  return impulses;
}
