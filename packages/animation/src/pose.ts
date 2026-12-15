// Flat, allocation-free pose storage and the quaternion helpers the rig stages
// share. A pose stores local translation (3n), rotation (4n, x y z w) and scale
// (3n) in Float64 so stages compose without Float32 rounding between them.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Transform } from '@forgeax/engine-scene';

export interface Pose {
  readonly t: Float64Array;
  readonly r: Float64Array;
  readonly s: Float64Array;
}

export function createPose(joints: number): Pose {
  const pose = {
    t: new Float64Array(joints * 3),
    r: new Float64Array(joints * 4),
    s: new Float64Array(joints * 3),
  };
  for (let joint = 0; joint < joints; joint++) {
    pose.r[joint * 4 + 3] = 1;
    pose.s[joint * 3] = 1;
    pose.s[joint * 3 + 1] = 1;
    pose.s[joint * 3 + 2] = 1;
  }
  return pose;
}

export function copyPose(target: Pose, source: Pose): void {
  target.t.set(source.t);
  target.r.set(source.r);
  target.s.set(source.s);
}

const readScratch = new Float32Array(4);

/** Read one joint's local Transform into `out` as [t3, r4, s3]. */
export function readPoseJoint(world: World, entity: EntityHandle, out: Float64Array): boolean {
  const reader = world[worldRead];
  if (reader.copyArray(entity, Transform, 'pos', readScratch) !== 3) return false;
  out[0] = readScratch[0] as number;
  out[1] = readScratch[1] as number;
  out[2] = readScratch[2] as number;
  if (reader.copyArray(entity, Transform, 'quat', readScratch) !== 4) return false;
  out[3] = readScratch[0] as number;
  out[4] = readScratch[1] as number;
  out[5] = readScratch[2] as number;
  out[6] = readScratch[3] as number;
  if (reader.copyArray(entity, Transform, 'scale', readScratch) !== 3) return false;
  out[7] = readScratch[0] as number;
  out[8] = readScratch[1] as number;
  out[9] = readScratch[2] as number;
  return true;
}

/** out[o] = a[ao] * b[bo]; `out` may alias either input. */
export function quatMultiply(
  out: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
): void {
  const ax = a[ao] as number,
    ay = a[ao + 1] as number,
    az = a[ao + 2] as number,
    aw = a[ao + 3] as number;
  const bx = b[bo] as number,
    by = b[bo + 1] as number,
    bz = b[bo + 2] as number,
    bw = b[bo + 3] as number;
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** out[o] = conjugate(a[ao]) * b[bo]: the rotation taking a to b in a's frame. */
export function quatConjugateMultiply(
  out: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
): void {
  const ax = -(a[ao] as number),
    ay = -(a[ao + 1] as number),
    az = -(a[ao + 2] as number),
    aw = a[ao + 3] as number;
  const bx = b[bo] as number,
    by = b[bo + 1] as number,
    bz = b[bo + 2] as number,
    bw = b[bo + 3] as number;
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** out[o] = a[ao] * conjugate(b[bo]). */
export function quatMultiplyConjugate(
  out: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
): void {
  const ax = a[ao] as number,
    ay = a[ao + 1] as number,
    az = a[ao + 2] as number,
    aw = a[ao + 3] as number;
  const bx = -(b[bo] as number),
    by = -(b[bo + 1] as number),
    bz = -(b[bo + 2] as number),
    bw = b[bo + 3] as number;
  out[o] = aw * bx + ax * bw + ay * bz - az * by;
  out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
  out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

export function quatNormalize(q: Float64Array, o: number): void {
  const x = q[o] as number,
    y = q[o + 1] as number,
    z = q[o + 2] as number,
    w = q[o + 3] as number;
  const length = Math.sqrt(x * x + y * y + z * z + w * w);
  if (!(length > 0)) {
    q[o] = 0;
    q[o + 1] = 0;
    q[o + 2] = 0;
    q[o + 3] = 1;
    return;
  }
  q[o] = x / length;
  q[o + 1] = y / length;
  q[o + 2] = z / length;
  q[o + 3] = w / length;
}

/**
 * Normalized lerp from a[ao] toward b[bo] by `cell[0]`, taking the short arc.
 * Writes out[o]; `out` may alias `a`.
 */
export function quatNlerp(
  out: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
  cell: Float64Array,
): void {
  const alpha = cell[0] as number;
  const ax = a[ao] as number,
    ay = a[ao + 1] as number,
    az = a[ao + 2] as number,
    aw = a[ao + 3] as number;
  let bx = b[bo] as number,
    by = b[bo + 1] as number,
    bz = b[bo + 2] as number,
    bw = b[bo + 3] as number;
  if (ax * bx + ay * by + az * bz + aw * bw < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  out[o] = ax + alpha * (bx - ax);
  out[o + 1] = ay + alpha * (by - ay);
  out[o + 2] = az + alpha * (bz - az);
  out[o + 3] = aw + alpha * (bw - aw);
  quatNormalize(out, o);
}

/** Rotate vector v[vo] by unit quaternion q[qo] into out[o]; `out` may alias `v`. */
export function quatRotateVector(
  out: Float64Array,
  o: number,
  q: Float64Array,
  qo: number,
  v: Float64Array,
  vo: number,
): void {
  const qx = q[qo] as number,
    qy = q[qo + 1] as number,
    qz = q[qo + 2] as number,
    qw = q[qo + 3] as number;
  const vx = v[vo] as number,
    vy = v[vo + 1] as number,
    vz = v[vo + 2] as number;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[o] = vx + qw * tx + (qy * tz - qz * ty);
  out[o + 1] = vy + qw * ty + (qz * tx - qx * tz);
  out[o + 2] = vz + qw * tz + (qx * ty - qy * tx);
}

/**
 * Compose model-space rotations from local rotations in parent-first order:
 * model[j] = model[parent[j]] * local[j], roots use their local rotation.
 */
export function modelRotations(parents: Int32Array, local: Float64Array, out: Float64Array): void {
  for (let joint = 0; joint < parents.length; joint++) {
    const parent = parents[joint] as number;
    const o = joint * 4;
    if (parent < 0) {
      out[o] = local[o] as number;
      out[o + 1] = local[o + 1] as number;
      out[o + 2] = local[o + 2] as number;
      out[o + 3] = local[o + 3] as number;
    } else quatMultiply(out, o, out, parent * 4, local, o);
  }
}

/**
 * Scale a unit rotation's angle by `amount[0]` (shortest arc) in place. The
 * amount lives in a typed cell so a non-inlined call does not box a double.
 */
export function quatScaleAngle(out: Float64Array, o: number, cell: Float64Array): void {
  const amount = cell[0] as number;
  let x = out[o] as number,
    y = out[o + 1] as number,
    z = out[o + 2] as number,
    w = out[o + 3] as number;
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  if (amount === 1) {
    out[o] = x;
    out[o + 1] = y;
    out[o + 2] = z;
    out[o + 3] = w;
    return;
  }
  const sinHalf = Math.sqrt(x * x + y * y + z * z);
  if (sinHalf < 1e-12) {
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = 1;
    return;
  }
  const half = Math.atan2(sinHalf, w) * amount;
  const k = Math.sin(half) / sinHalf;
  out[o] = x * k;
  out[o + 1] = y * k;
  out[o + 2] = z * k;
  out[o + 3] = Math.cos(half);
}
