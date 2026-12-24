// Zero-allocation 256-slot Float32Array ping-pong stream rows for shallow-water impulses.
import type { WaterFluidImpulse } from '../fluid-simulation.js';

export const STREAM_ROW = 10;
export const STREAM_CAPACITY = 256;

const STREAM_RING_FLOATS = STREAM_CAPACITY * STREAM_ROW;
const SCRATCH_BUFFERS = [
  new Float32Array(STREAM_RING_FLOATS),
  new Float32Array(STREAM_RING_FLOATS),
] as const;
let activeScratchIndex = 0;

function writeImpulseRow(target: Float32Array, offset: number, impulse: WaterFluidImpulse): void {
  const isSplash = impulse.kind === 'splash';
  target[offset] = impulse.positionM[0];
  target[offset + 1] = impulse.positionM[1];
  target[offset + 2] = impulse.positionM[2];
  target[offset + 3] = impulse.radiusM;
  target[offset + 4] = impulse.heightDeltaM;
  target[offset + 5] = impulse.foamStrength;
  target[offset + 6] = impulse.lifetimeSeconds;
  target[offset + 7] = isSplash ? 1 : 0;
  target[offset + 8] = isSplash ? impulse.startOffsetSeconds : 0;
  target[offset + 9] = isSplash ? impulse.strengthOverLifePower : 0;
}

function readImpulseRow(rows: ArrayLike<number>, offset: number): WaterFluidImpulse {
  const positionM = [rows[offset] ?? 0, rows[offset + 1] ?? 0, rows[offset + 2] ?? 0] as const;
  const radiusM = rows[offset + 3] ?? 0;
  const heightDeltaM = rows[offset + 4] ?? 0;
  const foamStrength = rows[offset + 5] ?? 0;
  const lifetimeSeconds = rows[offset + 6] ?? 0;
  if ((rows[offset + 7] ?? 0) !== 1) {
    return { positionM, radiusM, heightDeltaM, foamStrength, lifetimeSeconds, kind: 'direct' };
  }
  return {
    positionM,
    radiusM,
    heightDeltaM,
    foamStrength,
    lifetimeSeconds,
    kind: 'splash',
    startOffsetSeconds: rows[offset + 8] ?? 0,
    strengthOverLifePower: rows[offset + 9] ?? 0,
  };
}

export function appendImpulseRows(
  existingRows: ArrayLike<number>,
  addedImpulses: readonly WaterFluidImpulse[],
): Float32Array {
  const previousCount = Math.floor(existingRows.length / STREAM_ROW);
  const addedCount = addedImpulses.length;
  if (addedCount > STREAM_CAPACITY) {
    const burst = new Float32Array(addedCount * STREAM_ROW);
    for (let index = 0; index < addedCount; index++) {
      writeImpulseRow(burst, index * STREAM_ROW, addedImpulses[index] as WaterFluidImpulse);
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
    writeImpulseRow(
      destination,
      keptFloats + index * STREAM_ROW,
      addedImpulses[index] as WaterFluidImpulse,
    );
  }
  return destination.subarray(0, (keptCount + addedCount) * STREAM_ROW);
}

export function freshImpulses(
  sequence: number,
  rows: ArrayLike<number>,
  appliedSequence: number | undefined,
): WaterFluidImpulse[] {
  const heldCount = Math.floor(rows.length / STREAM_ROW);
  const baselineSequence = appliedSequence ?? sequence - heldCount;
  const freshCount = Math.min(heldCount, (sequence - baselineSequence) >>> 0);
  const out: WaterFluidImpulse[] = [];
  for (let index = 0; index < freshCount; index++) {
    out.push(readImpulseRow(rows, (heldCount - freshCount + index) * STREAM_ROW));
  }
  return out;
}
