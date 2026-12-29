import type { AnimationSampler, AnimationTransformChannel } from '@forgeax/engine-types';

/**
 * Sample an animation sampler at the given time.
 *
 * Returns an array of floats whose length matches the property element count:
 *   - translation / scale: 3 floats (vec3)
 *   - rotation: 4 floats (quat)
 * A supplied result is overwritten; omitted results remain independent arrays.
 */
export function sampleChannel(
  sampler: AnimationSampler,
  time: number,
  property: AnimationTransformChannel['property'],
  result: number[] = [],
): number[] | undefined {
  clock[0] = time;
  return sampleChannelAt(sampler, clock, property, result);
}

const clock = new Float64Array(1);
// Bracket parameters shared with the interpolation helpers: [alpha, t1 - t0].
// Typed cells keep non-inlined helper calls from boxing doubles.
const bracket = new Float64Array(2);

/**
 * {@link sampleChannel} reading its time from `clock[0]`. Hot callers keep the
 * time in a typed cell so a non-inlined call does not box the double argument.
 */
export function sampleChannelAt(
  sampler: AnimationSampler,
  clock: Float64Array,
  property: AnimationTransformChannel['property'],
  result: number[],
): number[] | undefined {
  const time = clock[0] as number;
  const { input, output, interpolation } = sampler;
  if (input.length === 0) return undefined;

  const cubic = interpolation === 'CUBICSPLINE';
  const elementCount = output.length / input.length / (cubic ? 3 : 1);
  const lastIdx = input.length - 1;
  result.length = Math.ceil(elementCount);
  if (time <= (input[0] as number) || time >= (input[lastIdx] as number)) {
    const key = time <= (input[0] as number) ? 0 : lastIdx;
    return copyKey(output, (cubic ? key * 3 + 1 : key) * elementCount, elementCount, result);
  }
  const prev = bracketStart(input, clock);
  const next = prev + 1;
  const prevBase = (cubic ? prev * 3 + 1 : prev) * elementCount;
  if (interpolation === 'STEP') return copyKey(output, prevBase, elementCount, result);

  const t0 = input[prev] as number;
  const t1 = input[next] as number;
  bracket[0] = (time - t0) / (t1 - t0);
  bracket[1] = t1 - t0;
  if (cubic) return sampleCubic(output, prev, next, elementCount, property, result);
  const nextBase = next * elementCount;
  if (property === 'rotation') return slerpKeys(output, prevBase, nextBase, result);
  return lerpKeys(output, prevBase, nextBase, elementCount, result);
}

function copyKey(
  output: ArrayLike<number>,
  base: number,
  elementCount: number,
  result: number[],
): number[] {
  for (let i = 0; i < elementCount; i++) result[i] = output[base + i] as number;
  return result;
}

/** Largest key index whose time is <= `clock[0]`, for a time strictly inside the keys. */
function bracketStart(input: ArrayLike<number>, clock: Float64Array): number {
  const time = clock[0] as number;
  let lo = 0;
  let hi = input.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((input[mid] as number) <= time) lo = mid;
    else hi = mid;
  }
  return lo;
}

function sampleCubic(
  output: ArrayLike<number>,
  prev: number,
  next: number,
  elementCount: number,
  property: AnimationTransformChannel['property'],
  result: number[],
): number[] | undefined {
  const alpha = bracket[0] as number;
  const dt = bracket[1] as number;
  const a2 = alpha * alpha,
    a3 = a2 * alpha;
  const prevBase = (prev * 3 + 1) * elementCount;
  const nextBase = (next * 3 + 1) * elementCount;
  for (let c = 0; c < elementCount; c++) {
    result[c] =
      (2 * a3 - 3 * a2 + 1) * (output[prevBase + c] as number) +
      (a3 - 2 * a2 + alpha) * dt * (output[(prev * 3 + 2) * elementCount + c] ?? 0) +
      (-2 * a3 + 3 * a2) * (output[nextBase + c] ?? 0) +
      (a3 - a2) * dt * (output[next * 3 * elementCount + c] ?? 0);
  }
  if (property !== 'rotation') return result;
  let squared = 0;
  for (let i = 0; i < result.length; i++) squared += (result[i] as number) ** 2;
  const length = Math.sqrt(squared);
  if (!(length > 0)) return undefined;
  for (let i = 0; i < result.length; i++) result[i] = (result[i] as number) / length;
  return result;
}

/**
 * Per-sampler quaternion slerp at the bracket level. Multi-slot blending is a
 * separate stage (nlerp at the entity level, in advanceAnimationPlayer).
 */
function slerpKeys(
  output: ArrayLike<number>,
  prevBase: number,
  nextBase: number,
  result: number[],
): number[] {
  let source = output;
  let pBase = prevBase;
  let nBase = nextBase;
  if (result.length !== 4 || prevBase + 4 > output.length || nextBase + 4 > output.length) {
    loadKeyQuat(output, prevBase, result.length, 0);
    loadKeyQuat(output, nextBase, result.length, 4);
    source = keys;
    pBase = 0;
    nBase = 4;
    result.length = 4;
  }
  const alpha = bracket[0] as number;
  const px = source[pBase] as number;
  const py = source[pBase + 1] as number;
  const pz = source[pBase + 2] as number;
  const pw = source[pBase + 3] as number;
  let nx = source[nBase] as number;
  let ny = source[nBase + 1] as number;
  let nz = source[nBase + 2] as number;
  let nw = source[nBase + 3] as number;
  let dot = px * nx + py * ny + pz * nz + pw * nw;
  if (dot < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    nw = -nw;
    dot = -dot;
  }
  if (dot > 0.9995) {
    // Near-parallel — fall back to nlerp to avoid sin(theta) -> 0 blowup.
    const lx = px + alpha * (nx - px);
    const ly = py + alpha * (ny - py);
    const lz = pz + alpha * (nz - pz);
    const lw = pw + alpha * (nw - pw);
    const len = Math.sqrt(lx * lx + ly * ly + lz * lz + lw * lw);
    result[0] = len > 0 ? lx / len : 0;
    result[1] = len > 0 ? ly / len : 0;
    result[2] = len > 0 ? lz / len : 0;
    result[3] = len > 0 ? lw / len : 1;
    return result;
  }
  const theta = Math.acos(dot);
  const sinTheta = Math.sin(theta);
  const sa = Math.sin((1 - alpha) * theta) / sinTheta;
  const sb = Math.sin(alpha * theta) / sinTheta;
  result[0] = px * sa + nx * sb;
  result[1] = py * sa + ny * sb;
  result[2] = pz * sa + nz * sb;
  result[3] = pw * sa + nw * sb;
  return result;
}

const keys = new Float64Array(8);

/** Load a key quaternion into `keys[o..o+3]`; components beyond `width` read as identity. */
function loadKeyQuat(output: ArrayLike<number>, base: number, width: number, o: number): void {
  for (let axis = 0; axis < 4; axis++)
    keys[o + axis] =
      axis < width ? (output[base + axis] ?? (axis === 3 ? 1 : 0)) : axis === 3 ? 1 : 0;
}

function lerpKeys(
  output: ArrayLike<number>,
  prevBase: number,
  nextBase: number,
  elementCount: number,
  result: number[],
): number[] {
  const alpha = bracket[0] as number;
  for (let i = 0; i < elementCount; i++) {
    const value = output[prevBase + i] as number;
    result[i] = value + alpha * ((output[nextBase + i] ?? value) - value);
  }
  return result;
}
