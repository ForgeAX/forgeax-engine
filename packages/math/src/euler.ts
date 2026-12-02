// euler.ts — Euler angle namespace (M4 / T-028)
//
// 6-function surface (≥ 6 lower bound):
//   create / clone / set / fromQuat / toQuat / fromRotationMatrix
//
// Memory layout: plain object `{ x: number, y: number, z: number, order: EulerOrder }`
// (not a Float32Array). Rationale:
//   - need to store length=3 plus a string order; strings cannot live inside a TypedArray
//   - performance-insensitive (euler is only used at the editor/IO boundary; runtime always converts to Quat)
//
// 6 orders (intrinsic rotation; literal order x → y → z):
//   XYZ / YXZ / ZXY / ZYX / YZX / XZY
//
// Degenerate convention (plan-strategy §appendix A degenerate registry #16):
//   - fromQuat(q, order) gimbal-lock (pitch ≈ ±π/2) → pick an equivalent branch; never throws
//   - fromRotationMatrix follows the same convention
//
// Related: requirements §Surface euler lower bound 6 + 6-order full support;
//          plan-strategy §1.1 euler.ts + §appendix A degenerate registry #16 + D-P19 EulerOrder union;
//          wiki/glam-rs-overview Hamilton convention +
//          Three.js Euler.setFromQuaternion / setFromRotationMatrix 6-order formulas.
//
// Degenerate-semantics registry (plan-strategy.md §appendix A; D-P16 dual promise:
// runtime silent + JSDoc `@degrade` + `@example` guard pattern landing together):
//   #16 euler.fromQuat(q, order) gimbal-lock  → pick equivalent branch (no throw)
//   #17 euler.fromRotationMatrix gimbal-lock  → same as above

import * as quat from './quat';
import type { Euler, EulerOrder, Mat3Like, Quat, QuatLike } from './types';

export type { Euler, EulerOrder };

/** Create an Euler, defaulting to (0, 0, 0, 'XYZ'). */
export function create(): Euler {
  return { x: 0, y: 0, z: 0, order: 'XYZ' };
}

/** Allocate a new Euler copy. */
export function clone(a: Euler): Euler {
  return { x: a.x, y: a.y, z: a.z, order: a.order };
}

/** out.x/y/z/order = inputs; returns out (in-place). */
export function set(out: Euler, x: number, y: number, z: number, order: EulerOrder): Euler {
  out.x = x;
  out.y = y;
  out.z = z;
  out.order = order;
  return out;
}

/**
 * out (Quat) = quaternion from euler. Returns out.
 *
 * Routes directly to quat.fromEuler (D-P2 + 6-order coverage already implemented inside quat).
 *
 * @example
 * ```ts
 * euler.toQuat(quatBuf, eulerInstance);
 * ```
 */
export function toQuat(out: Quat, e: Euler): Quat {
  return quat.fromEuler(out, e.x, e.y, e.z, e.order);
}

/**
 * out (Euler) = euler angles from quaternion in given order. Returns out.
 *
 * Implementation path: quat → 3x3 column-major rotation matrix → fromRotationMatrix(order).
 * This concentrates the 6-order formulas in fromRotationMatrix and avoids dual maintenance.
 *
 * @degrade gimbal lock (pitch ≈ ±π/2, sin/cos critical) → set yaw to 0 and let roll absorb the
 *          full rotation (registry #16; same equivalent-branch semantics as Three.js; no throw).
 *
 * @example
 * ```ts
 * euler.fromQuat(out, q, 'XYZ');
 * ```
 */
const SCRATCH_M3 = new Float32Array(9);

export function fromQuat(out: Euler, q: QuatLike, order: EulerOrder): Euler {
  const x = q[0] as number;
  const y = q[1] as number;
  const z = q[2] as number;
  const w = q[3] as number;
  const xx = x * x;
  const xy = x * y;
  const xz = x * z;
  const yy = y * y;
  const yz = y * z;
  const zz = z * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  SCRATCH_M3[0] = 1 - 2 * (yy + zz);
  SCRATCH_M3[1] = 2 * (xy + wz);
  SCRATCH_M3[2] = 2 * (xz - wy);
  SCRATCH_M3[3] = 2 * (xy - wz);
  SCRATCH_M3[4] = 1 - 2 * (xx + zz);
  SCRATCH_M3[5] = 2 * (yz + wx);
  SCRATCH_M3[6] = 2 * (xz + wy);
  SCRATCH_M3[7] = 2 * (yz - wx);
  SCRATCH_M3[8] = 1 - 2 * (xx + yy);
  return fromRotationMatrix(out, SCRATCH_M3, order);
}

type AxisKey = 'x' | 'y' | 'z';
// Column-major index map: _11=0 _21=1 _31=2 _12=3 _22=4 _32=5 _13=6 _23=7 _33=8
// [midAxis, midIdx, midSign, aAxis, aSign, aNum, aDen, bAxis, bSign, bNum, bDen, gAxis, gSign, gNum, gDen, zeroAxis]
type EulerSpec = readonly [
  AxisKey,
  number,
  1 | -1,
  AxisKey,
  1 | -1,
  number,
  number,
  AxisKey,
  1 | -1,
  number,
  number,
  AxisKey,
  1 | -1,
  number,
  number,
  AxisKey,
];

const EULER_SPECS: Readonly<Record<EulerOrder, EulerSpec>> = {
  XYZ: ['y', 6, 1, 'x', -1, 7, 8, 'z', -1, 3, 0, 'x', 1, 5, 4, 'z'],
  YXZ: ['x', 7, -1, 'y', 1, 6, 8, 'z', 1, 1, 4, 'y', -1, 2, 0, 'z'],
  ZXY: ['x', 5, 1, 'y', -1, 2, 8, 'z', -1, 3, 4, 'z', 1, 1, 0, 'y'],
  ZYX: ['y', 2, -1, 'x', 1, 5, 8, 'z', 1, 1, 0, 'z', -1, 3, 4, 'x'],
  YZX: ['z', 1, 1, 'x', -1, 7, 4, 'y', -1, 2, 0, 'y', 1, 6, 8, 'x'],
  XZY: ['z', 3, -1, 'x', 1, 5, 4, 'y', 1, 6, 0, 'x', -1, 7, 8, 'y'],
};

export function fromRotationMatrix(out: Euler, m: Mat3Like, order: EulerOrder): Euler {
  const resolved: EulerOrder = Object.hasOwn(EULER_SPECS, order) ? order : 'XYZ';
  const [midA, midI, midS, aA, aS, aN, aD, bA, bS, bN, bD, gA, gS, gN, gD, zA] =
    EULER_SPECS[resolved];
  const midVal = m[midI] as number;
  out.order = resolved;
  out[midA] = Math.asin(midS * clamp11(midVal));
  if (Math.abs(midVal) < 1 - 1e-7) {
    out[aA] = Math.atan2(aS * (m[aN] as number), m[aD] as number);
    out[bA] = Math.atan2(bS * (m[bN] as number), m[bD] as number);
  } else {
    out[gA] = Math.atan2(gS * (m[gN] as number), m[gD] as number);
    out[zA] = 0;
  }
  return out;
}

/**
 * Internal: clamp to [-1, 1] to keep asin from receiving out-of-range inputs (floating-point error
 * may make |x| slightly > 1; same guard as Three.js; not counted in the surface).
 */
function clamp11(v: number): number {
  if (v < -1) return -1;
  if (v > 1) return 1;
  return v;
}
