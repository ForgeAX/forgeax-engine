import { halfFloat } from '@forgeax/engine-math';
import { IES_PROFILE_HEIGHT, IES_PROFILE_WIDTH, type IesProfileAsset } from '@forgeax/engine-types';
import type { Lm63TypeC } from './parse-lm63.js';

function bracket(angles: readonly number[], target: number) {
  let lower = 0;
  while (lower + 1 < angles.length && (angles[lower + 1] ?? 0) < target) lower++;
  const upper = Math.min(lower + 1, angles.length - 1);
  const left = angles[lower] ?? 0,
    right = angles[upper] ?? 0;
  return { lower, upper, factor: right === left ? 0 : (target - left) / (right - left) };
}

function interpolateHorizontal(source: Lm63TypeC, angle: number, verticalIndex: number): number {
  const { horizontalAnglesDeg: angles, candela: values, verticalAnglesDeg } = source;
  const verticalCount = verticalAnglesDeg.length;
  const lastAngle = angles.at(-1) ?? 0;
  if (angles.length === 1) return values[verticalIndex] ?? 0;

  // Fold the lookup into the measured photometric planes without copying rows.
  if (angles[0] === 90) {
    if (angle < 90) angle = 180 - angle;
    else if (angle > 270) angle = 540 - angle;
  } else if (lastAngle < 360) {
    angle %= 2 * lastAngle;
    if (angle > lastAngle) angle = 2 * lastAngle - angle;
  }
  const { lower, upper, factor } = bracket(angles, angle);
  const a = values[lower * verticalCount + verticalIndex] ?? 0;
  return a + ((values[upper * verticalCount + verticalIndex] ?? 0) - a) * factor;
}

export function readFloat16LE(bytes: Uint8Array, offset: number): number {
  return halfFloat.f16ToF32((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8));
}

export function resampleTypeC(source: Lm63TypeC): Uint8Array {
  const output = new Uint8Array(IES_PROFILE_WIDTH * IES_PROFILE_HEIGHT * 2);
  let peak = 0;
  const samples: number[] = [];
  for (let y = 0; y < IES_PROFILE_HEIGHT; y++) {
    const vertical = (y / (IES_PROFILE_HEIGHT - 1)) * 180;
    const measured =
      vertical >= (source.verticalAnglesDeg[0] ?? 0) &&
      vertical <= (source.verticalAnglesDeg.at(-1) ?? 180);
    const { lower, upper, factor } = bracket(source.verticalAnglesDeg, vertical);
    for (let x = 0; x < IES_PROFILE_WIDTH; x++) {
      const horizontal = (x / IES_PROFILE_WIDTH) * 360;
      const low = interpolateHorizontal(source, horizontal, lower);
      const value = measured
        ? low + (interpolateHorizontal(source, horizontal, upper) - low) * factor
        : 0;
      samples.push(Math.max(0, value));
      peak = Math.max(peak, value);
    }
  }
  const divisor = peak > 0 ? peak : 1;
  for (let index = 0; index < samples.length; index++) {
    const bits = halfFloat.f32ToF16((samples[index] ?? 0) / divisor);
    output[index * 2] = bits & 0xff;
    output[index * 2 + 1] = bits >>> 8;
  }
  return output satisfies IesProfileAsset['data'];
}
