import type { QuatTuple, Vec3 } from '../contracts/package-guids.ts';
import { PLAYER_JOINT_BY_NAME, WEAPON_GRIP_CONTRACT } from '../contracts/rig-contract.ts';

export type MutableVec3 = [number, number, number];
export type MutableQuat = [number, number, number, number];

export const QUAT_IDENTITY: QuatTuple = Object.freeze([0, 0, 0, 1] as const);

export function vec3Sub(a: Vec3, b: Vec3): MutableVec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function vec3Add(a: Vec3, b: Vec3): MutableVec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function vec3Scale(v: Vec3, s: number): MutableVec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

export function vec3Dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function vec3Cross(a: Vec3, b: Vec3): MutableVec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function vec3Length(v: Vec3): number {
  return Math.hypot(v[0], v[1], v[2]);
}

export function vec3Distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function vec3Normalize(v: Vec3, fallback: Vec3 = [0, -1, 0]): MutableVec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-8) {
    return [fallback[0], fallback[1], fallback[2]];
  }
  const inv = 1 / len;
  return [v[0] * inv, v[1] * inv, v[2] * inv];
}

export function vec3Lerp(a: Vec3, b: Vec3, t: number): MutableVec3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function quatNormalize(q: QuatTuple, out: MutableQuat = [0, 0, 0, 1]): MutableQuat {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-8) {
    out[0] = out[1] = out[2] = 0;
    out[3] = 1;
  } else {
    const inv = 1 / len;
    out[0] = q[0] * inv;
    out[1] = q[1] * inv;
    out[2] = q[2] * inv;
    out[3] = q[3] * inv;
  }
  return out;
}

export function quatConjugate(q: QuatTuple): MutableQuat {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMultiply(a: QuatTuple, b: QuatTuple): MutableQuat {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const aw = a[3];
  const bx = b[0];
  const by = b[1];
  const bz = b[2];
  const bw = b[3];
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotateVec3(q: QuatTuple, v: Vec3, out: MutableVec3 = [0, 0, 0]): MutableVec3 {
  const qx = q[0];
  const qy = q[1];
  const qz = q[2];
  const qw = q[3];
  const vx = v[0];
  const vy = v[1];
  const vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

export function quatFromAxisAngle(axis: Vec3, angleRad: number): MutableQuat {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  const n = vec3Normalize(axis, [0, 1, 0]);
  return quatNormalize([n[0] * s, n[1] * s, n[2] * s, Math.cos(half)]);
}

/** Intrinsic XYZ / extrinsic ZYX Euler angles in radians -> unit quaternion. */
export function quatFromEulerXYZ(rx: number, ry: number, rz: number): MutableQuat {
  const cx = Math.cos(rx * 0.5);
  const sx = Math.sin(rx * 0.5);
  const cy = Math.cos(ry * 0.5);
  const sy = Math.sin(ry * 0.5);
  const cz = Math.cos(rz * 0.5);
  const sz = Math.sin(rz * 0.5);

  return quatNormalize([
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz + sx * sy * cz,
    cx * cy * cz - sx * sy * sz,
  ]);
}

/** Converts Euler angles in degrees [rxDeg, ryDeg, rzDeg] to a unit quaternion. */
export function quatFromEulerDeg(rxDeg: number, ryDeg: number, rzDeg: number): MutableQuat {
  const k = Math.PI / 180;
  return quatFromEulerXYZ(rxDeg * k, ryDeg * k, rzDeg * k);
}

/** Spherical linear interpolation (shortest arc) between two unit quaternions. */
export function quatSlerp(a: QuatTuple, b: QuatTuple, t: number): MutableQuat {
  const clamped = Math.max(0, Math.min(1, t));
  let bx = b[0];
  let by = b[1];
  let bz = b[2];
  let bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    return quatNormalize([
      a[0] + (bx - a[0]) * clamped,
      a[1] + (by - a[1]) * clamped,
      a[2] + (bz - a[2]) * clamped,
      a[3] + (bw - a[3]) * clamped,
    ]);
  }
  const theta0 = Math.acos(Math.min(1, dot));
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * clamped;
  const s0 = Math.sin(theta0 - theta) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;
  return quatNormalize([
    a[0] * s0 + bx * s1,
    a[1] * s0 + by * s1,
    a[2] * s0 + bz * s1,
    a[3] * s0 + bw * s1,
  ]);
}

/** Builds a unit quaternion from a right-handed orthonormal 3x3 basis (column vectors xAxis, yAxis, zAxis). */
export function quatFromBasis(xAxis: Vec3, yAxis: Vec3, zAxis: Vec3, out: MutableQuat = [0, 0, 0, 1]): MutableQuat {
  const m00 = xAxis[0];
  const m01 = yAxis[0];
  const m02 = zAxis[0];
  const m10 = xAxis[1];
  const m11 = yAxis[1];
  const m12 = zAxis[1];
  const m20 = xAxis[2];
  const m21 = yAxis[2];
  const m22 = zAxis[2];

  const trace = m00 + m11 + m22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    w = 0.25 / s;
    x = (m21 - m12) * s;
    y = (m02 - m20) * s;
    z = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  out[0] = x;
  out[1] = y;
  out[2] = z;
  out[3] = w;
  return quatNormalize(out, out);
}

function buildBoneRotationFromRest(
  restBoneDir: Vec3,
  targetBoneDir: Vec3,
  twistHint: Vec3,
): MutableQuat {
  const b0 = vec3Normalize(restBoneDir, [0, -1, 0]);
  const b1 = vec3Normalize(targetBoneDir, [0, -1, 0]);

  const ref0: Vec3 = Math.abs(vec3Dot(b0, [1, 0, 0])) < 0.9 ? [1, 0, 0] : [0, 0, 1];
  const t0Raw = vec3Sub(ref0, vec3Scale(b0, vec3Dot(ref0, b0)));
  const t0 = vec3Normalize(t0Raw, [1, 0, 0]);
  const n0 = vec3Normalize(vec3Cross(b0, t0), [0, 0, 1]);

  let t1Raw = vec3Sub(twistHint, vec3Scale(b1, vec3Dot(twistHint, b1)));
  if (vec3Length(t1Raw) < 1e-6) {
    const fallbackRef: Vec3 = Math.abs(vec3Dot(b1, [1, 0, 0])) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    t1Raw = vec3Sub(fallbackRef, vec3Scale(b1, vec3Dot(fallbackRef, b1)));
  }
  const t1 = vec3Normalize(t1Raw, [1, 0, 0]);
  const n1 = vec3Normalize(vec3Cross(b1, t1), [0, 0, 1]);

  const qRest = quatFromBasis(b0, t0, n0);
  const qTarget = quatFromBasis(b1, t1, n1);
  return quatNormalize(quatMultiply(qTarget, quatConjugate(qRest)));
}

const DEFAULT_LEFT_UPPER_REST_VEC: Vec3 = vec3Sub(
  PLAYER_JOINT_BY_NAME.forearm_l.restPos,
  PLAYER_JOINT_BY_NAME.upperarm_l.restPos,
);
const DEFAULT_LEFT_LOWER_REST_VEC: Vec3 = vec3Sub(
  PLAYER_JOINT_BY_NAME.hand_l.restPos,
  PLAYER_JOINT_BY_NAME.forearm_l.restPos,
);

export interface TwoBoneIkInput {
  /** Model-space or world-space shoulder joint position (`upperarm_l`). */
  readonly rootPos: Vec3;
  /** Desired end-effector target position (e.g. `leftGripAnchor` in model space). */
  readonly targetPos: Vec3;
  /** Optional pole vector direction biasing elbow bend (defaults to `WEAPON_GRIP_CONTRACT.leftElbowPoleLocal`). */
  readonly poleDir?: Vec3;
  /** Upper segment length in meters (defaults to `WEAPON_GRIP_CONTRACT.leftUpperArmLengthM`). */
  readonly upperLengthM?: number;
  /** Lower segment length in meters (defaults to `WEAPON_GRIP_CONTRACT.leftForearmLengthM`). */
  readonly lowerLengthM?: number;
  /** Rest-pose vector from shoulder to elbow (defaults to `forearm_l - upperarm_l`). */
  readonly upperRestVec?: Vec3;
  /** Rest-pose vector from elbow to hand (defaults to `hand_l - forearm_l`). */
  readonly lowerRestVec?: Vec3;
  /** Parent joint (`clavicle_l`) model/world orientation for computing local shoulder quaternion. */
  readonly parentWorldRot?: QuatTuple;
  /** Optional FK shoulder world rotation used for smooth blending when `0 <= weight < 1`. */
  readonly fkUpperWorldRot?: QuatTuple;
  /** Optional FK forearm world rotation used for smooth blending when `0 <= weight < 1`. */
  readonly fkLowerWorldRot?: QuatTuple;
  /** Blend weight in [0, 1]: 0 = pure FK, 1 = pure analytical IK. Defaults to 1. */
  readonly weight?: number;
}

export interface TwoBoneIkResult {
  readonly elbowPos: Vec3;
  readonly endPos: Vec3;
  readonly upperWorldRot: QuatTuple;
  readonly lowerWorldRot: QuatTuple;
  readonly upperLocalRot: QuatTuple;
  readonly lowerLocalRot: QuatTuple;
  /** Euclidean distance between solved `endPos` and requested `targetPos` in meters. */
  readonly positionErrorM: number;
  /** True when target lies outside `[|L1 - L2|, L1 + L2]` and arm was gracefully clamped to full extension/fold. */
  readonly clamped: boolean;
  /** Effective clamped blend weight in [0, 1]. */
  readonly weight: number;
}

/**
 * Deterministic analytical law-of-cosines 2-Bone IK solver for the left arm gripping the
 * two-handed greatsword lower hilt (`leftGripAnchorLocal`).
 *
 * Guarantees `< 0.002 m` end-effector accuracy across all reachable two-handed poses,
 * gracefully clamps to full extension without NaN when out of reach, and smoothly blends
 * with FK rotations when `weight` transitions in `[0, 1]` (e.g., Estus flask release).
 */
export function solveTwoBoneIk(input: TwoBoneIkInput): TwoBoneIkResult {
  const rootPos = input.rootPos;
  const targetPos = input.targetPos;
  const weight = Math.max(0, Math.min(1, input.weight ?? 1));
  const parentWorldRot = input.parentWorldRot ?? QUAT_IDENTITY;
  const poleDir = input.poleDir ?? WEAPON_GRIP_CONTRACT.leftElbowPoleLocal;
  const upperRestVec = input.upperRestVec ?? DEFAULT_LEFT_UPPER_REST_VEC;
  const lowerRestVec = input.lowerRestVec ?? DEFAULT_LEFT_LOWER_REST_VEC;

  const restUpperLen = vec3Length(upperRestVec);
  const restLowerLen = vec3Length(lowerRestVec);
  const l1 = input.upperLengthM ?? WEAPON_GRIP_CONTRACT.leftUpperArmLengthM;
  const l2 = input.lowerLengthM ?? WEAPON_GRIP_CONTRACT.leftForearmLengthM;

  // Direction from shoulder to target.
  const toTarget = vec3Sub(targetPos, rootPos);
  const rawDist = vec3Length(toTarget);
  const minReach = Math.abs(l1 - l2) + 1e-4;
  const maxReach = l1 + l2;
  const clamped = rawDist > maxReach || rawDist < minReach;
  const d = Math.max(minReach, Math.min(maxReach, rawDist));

  // Primary axis u along shoulder -> target.
  const u = rawDist > 1e-7 ? vec3Scale(toTarget, 1 / rawDist) : vec3Normalize(upperRestVec, [0, -1, 0]);

  // Bend-plane axis v orthogonal to u aligned with poleDir.
  let vRaw = vec3Sub(poleDir, vec3Scale(u, vec3Dot(poleDir, u)));
  if (vec3Length(vRaw) < 1e-6) {
    const fallbackAxis: Vec3 = Math.abs(vec3Dot(u, [1, 0, 0])) < 0.9 ? [1, 0, 0] : [0, 0, -1];
    vRaw = vec3Sub(fallbackAxis, vec3Scale(u, vec3Dot(fallbackAxis, u)));
  }
  const v = vec3Normalize(vRaw, [1, 0, 0]);

  // Analytical law of cosines for shoulder angle alpha between u and upper bone.
  const cosAlphaRaw = (l1 * l1 + d * d - l2 * l2) / Math.max(1e-8, 2 * l1 * d);
  const cosAlpha = Math.max(-1, Math.min(1, cosAlphaRaw));
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));

  const ikElbowPos: MutableVec3 = [
    rootPos[0] + l1 * (cosAlpha * u[0] + sinAlpha * v[0]),
    rootPos[1] + l1 * (cosAlpha * u[1] + sinAlpha * v[1]),
    rootPos[2] + l1 * (cosAlpha * u[2] + sinAlpha * v[2]),
  ];
  const ikEndPos: MutableVec3 = [
    rootPos[0] + d * u[0],
    rootPos[1] + d * u[1],
    rootPos[2] + d * u[2],
  ];

  const upperDir = vec3Normalize(vec3Sub(ikElbowPos, rootPos), u);
  const lowerDir = vec3Normalize(vec3Sub(ikEndPos, ikElbowPos), u);

  // Align segment orientations from rest bone vectors to solved directions with bend-plane twist stability.
  const ikUpperWorldRot = buildBoneRotationFromRest(upperRestVec, upperDir, v);
  const ikLowerWorldRot = buildBoneRotationFromRest(lowerRestVec, lowerDir, v);

  let upperWorldRot: QuatTuple = ikUpperWorldRot;
  let lowerWorldRot: QuatTuple = ikLowerWorldRot;
  let elbowPos: Vec3 = ikElbowPos;
  let endPos: Vec3 = ikEndPos;

  if (weight < 1) {
    const fkUpper = input.fkUpperWorldRot ?? parentWorldRot;
    const fkLower = input.fkLowerWorldRot ?? fkUpper;
    if (weight <= 0) {
      upperWorldRot = quatNormalize(fkUpper);
      lowerWorldRot = quatNormalize(fkLower);
    } else {
      upperWorldRot = quatSlerp(fkUpper, ikUpperWorldRot, weight);
      lowerWorldRot = quatSlerp(fkLower, ikLowerWorldRot, weight);
    }
    const upperStep = vec3Scale(
      vec3Normalize(quatRotateVec3(upperWorldRot, upperRestVec)),
      restUpperLen > 1e-6 ? l1 : l1,
    );
    const lowerStep = vec3Scale(
      vec3Normalize(quatRotateVec3(lowerWorldRot, lowerRestVec)),
      restLowerLen > 1e-6 ? l2 : l2,
    );
    elbowPos = vec3Add(rootPos, upperStep);
    endPos = vec3Add(elbowPos, lowerStep);
  } else {
    // Recompute endPos directly through the solved bone rotations using the actual segment lengths
    // so callers reconstructing FK from upperWorldRot/lowerWorldRot see exact agreement.
    const upperScale = restUpperLen > 1e-6 ? l1 / restUpperLen : 1;
    const lowerScale = restLowerLen > 1e-6 ? l2 / restLowerLen : 1;
    elbowPos = vec3Add(rootPos, vec3Scale(quatRotateVec3(upperWorldRot, upperRestVec), upperScale));
    endPos = vec3Add(elbowPos, vec3Scale(quatRotateVec3(lowerWorldRot, lowerRestVec), lowerScale));
  }

  const upperLocalRot = quatNormalize(quatMultiply(quatConjugate(parentWorldRot), upperWorldRot));
  const lowerLocalRot = quatNormalize(quatMultiply(quatConjugate(upperWorldRot), lowerWorldRot));
  const positionErrorM = vec3Distance(endPos, targetPos);

  return {
    elbowPos,
    endPos,
    upperWorldRot,
    lowerWorldRot,
    upperLocalRot,
    lowerLocalRot,
    positionErrorM,
    clamped,
    weight,
  };
}
