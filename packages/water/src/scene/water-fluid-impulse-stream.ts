// Zero-allocation 256-slot Float32Array ping-pong stream rows for shallow-water transient impact spheres.
import {
  SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS,
  type ShallowWaterImpactRecord,
} from '../fluid-simulation.js';

export const STREAM_ROW = 10;
export const STREAM_CAPACITY = 256;

export type ShallowWaterStreamImpact = ShallowWaterImpactRecord &
  Readonly<
    {
      readonly lifetimeSeconds: number;
    } & (
      | { readonly kind: 'direct' }
      | {
          readonly kind: 'splash';
          readonly startOffsetSeconds: number;
        }
    )
  >;

export type ShallowWaterStreamImpactInput = ShallowWaterImpactRecord & {
  readonly lifetimeSeconds?: number;
  readonly kind?: 'direct' | 'splash';
  readonly startOffsetSeconds?: number;
};

const STREAM_RING_FLOATS = STREAM_CAPACITY * STREAM_ROW;
const SCRATCH_BUFFERS = [
  new Float32Array(STREAM_RING_FLOATS),
  new Float32Array(STREAM_RING_FLOATS),
] as const;
let activeScratchIndex = 0;

function writeImpactRow(
  target: Float32Array,
  offset: number,
  impact: ShallowWaterStreamImpactInput,
): void {
  const isSplash = impact.kind === 'splash';
  target[offset] = impact.positionM.x;
  target[offset + 1] = impact.positionM.y;
  target[offset + 2] = impact.positionM.z;
  target[offset + 3] = impact.radiusM;
  target[offset + 4] = impact.velocityMps.x;
  target[offset + 5] = impact.velocityMps.y;
  target[offset + 6] = impact.velocityMps.z;
  target[offset + 7] =
    impact.lifetimeSeconds ?? SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS;
  target[offset + 8] = isSplash ? 1 : 0;
  target[offset + 9] = isSplash ? (impact.startOffsetSeconds ?? 0) : 0;
}

function readImpactRow(rows: ArrayLike<number>, offset: number): ShallowWaterStreamImpact {
  const positionM = {
    x: rows[offset] ?? 0,
    y: rows[offset + 1] ?? 0,
    z: rows[offset + 2] ?? 0,
  };
  const radiusM = rows[offset + 3] ?? 0;
  const velocityMps = {
    x: rows[offset + 4] ?? 0,
    y: rows[offset + 5] ?? 0,
    z: rows[offset + 6] ?? 0,
  };
  const lifetimeSeconds =
    rows[offset + 7] ?? SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS;
  if ((rows[offset + 8] ?? 0) !== 1) {
    return { positionM, velocityMps, radiusM, lifetimeSeconds, kind: 'direct' };
  }
  return {
    positionM,
    velocityMps,
    radiusM,
    lifetimeSeconds,
    kind: 'splash',
    startOffsetSeconds: rows[offset + 9] ?? 0,
  };
}

export function appendImpulseRows(
  existingRows: ArrayLike<number>,
  addedImpacts: readonly ShallowWaterStreamImpactInput[],
): Float32Array {
  const previousCount = Math.floor(existingRows.length / STREAM_ROW);
  const addedCount = addedImpacts.length;
  if (addedCount > STREAM_CAPACITY) {
    const burst = new Float32Array(addedCount * STREAM_ROW);
    for (let index = 0; index < addedCount; index++) {
      writeImpactRow(
        burst,
        index * STREAM_ROW,
        addedImpacts[index] as ShallowWaterStreamImpactInput,
      );
    }
    return burst;
  }
  const keptCount = Math.max(0, Math.min(previousCount, STREAM_CAPACITY - addedCount));
  const sourceOffset = (previousCount - keptCount) * STREAM_ROW;
  const keptFloats = keptCount * STREAM_ROW;
  const destination = SCRATCH_BUFFERS[activeScratchIndex] as Float32Array;
  activeScratchIndex ^= 1;
  if (existingRows instanceof Float32Array) {
    destination.set(existingRows.subarray(sourceOffset, sourceOffset + keptFloats), 0);
  } else {
    for (let index = 0; index < keptFloats; index++) {
      destination[index] = existingRows[sourceOffset + index] ?? 0;
    }
  }
  for (let index = 0; index < addedCount; index++) {
    writeImpactRow(
      destination,
      keptFloats + index * STREAM_ROW,
      addedImpacts[index] as ShallowWaterStreamImpactInput,
    );
  }
  return destination.subarray(0, (keptCount + addedCount) * STREAM_ROW);
}

const buoyancyImpulsePublishedWorlds = new WeakSet<object>();

export function markWorldPublishesBuoyancyImpulses(world: object): void {
  buoyancyImpulsePublishedWorlds.add(world);
}

export function worldPublishesBuoyancyImpulses(world: object): boolean {
  return buoyancyImpulsePublishedWorlds.has(world);
}

export function freshImpulses(
  sequence: number,
  rows: ArrayLike<number>,
  appliedSequence: number | undefined,
): ShallowWaterStreamImpact[] {
  const heldCount = Math.floor(rows.length / STREAM_ROW);
  const baselineSequence = appliedSequence ?? sequence - heldCount;
  const freshCount = Math.min(heldCount, (sequence - baselineSequence) >>> 0);
  const out: ShallowWaterStreamImpact[] = [];
  for (let index = 0; index < freshCount; index++) {
    out.push(readImpactRow(rows, (heldCount - freshCount + index) * STREAM_ROW));
  }
  return out;
}
