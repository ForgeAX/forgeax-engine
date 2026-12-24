/** Standard Khronos `XR_EXT_hand_tracking` 26-joint indices (`XrHandJointEXT`). */
export const XrHandJointIndex = Object.freeze({
  palm: 0,
  wrist: 1,
  thumbMetacarpal: 2,
  thumbProximal: 3,
  thumbDistal: 4,
  thumbTip: 5,
  indexMetacarpal: 6,
  indexProximal: 7,
  indexIntermediate: 8,
  indexDistal: 9,
  indexTip: 10,
  middleTip: 15,
  ringTip: 20,
  littleTip: 25,
} as const);

const FLOATS_PER_JOINT = 8; // pos[3], quat[4], radius
const PINCH_START_METERS = 0.024;
const PINCH_RELEASE_METERS = 0.036;
const PINCH_MAX_RANGE_METERS = 0.08;

export interface XrHandPinchState {
  readonly tracked: boolean;
  readonly pinching: boolean;
  readonly pinchStrength: number; // [0, 1]
  readonly distanceMeters: number;
  readonly midpoint: readonly [number, number, number];
}

/**
 * Evaluates thumb-tip (`5`) to index-tip (`10`) pinch state from an `FXR1` 26-joint
 * hand buffer (`8` floats per joint: `pos[3], quat[4], radius`).
 */
export function evaluateHandPinch(
  joints: Float32Array,
  tracked: boolean,
  prevPinching = false,
): XrHandPinchState {
  if (!tracked || joints.length < 26 * FLOATS_PER_JOINT) {
    return {
      tracked: false,
      pinching: false,
      pinchStrength: 0,
      distanceMeters: Number.POSITIVE_INFINITY,
      midpoint: [0, 0, 0],
    };
  }
  const tBase = XrHandJointIndex.thumbTip * FLOATS_PER_JOINT;
  const iBase = XrHandJointIndex.indexTip * FLOATS_PER_JOINT;
  const tx = joints[tBase] ?? 0;
  const ty = joints[tBase + 1] ?? 0;
  const tz = joints[tBase + 2] ?? 0;
  const ix = joints[iBase] ?? 0;
  const iy = joints[iBase + 1] ?? 0;
  const iz = joints[iBase + 2] ?? 0;

  const dist = Math.hypot(ix - tx, iy - ty, iz - tz);
  const strength = Math.max(
    0,
    Math.min(1, (PINCH_MAX_RANGE_METERS - dist) / (PINCH_MAX_RANGE_METERS - PINCH_START_METERS)),
  );
  const pinching = prevPinching ? dist <= PINCH_RELEASE_METERS : dist <= PINCH_START_METERS;
  return {
    tracked: true,
    pinching,
    pinchStrength: strength,
    distanceMeters: dist,
    midpoint: [(tx + ix) * 0.5, (ty + iy) * 0.5, (tz + iz) * 0.5],
  };
}

/** Writes one joint pose into a 26-joint `FXR1` hand buffer (helper for Tier 1 scripts). */
export function setFxr1HandJoint(
  joints: Float32Array,
  jointIndex: number,
  pos: readonly [number, number, number],
  radius = 0.01,
): void {
  const base = jointIndex * FLOATS_PER_JOINT;
  if (base + 7 >= joints.length) return;
  joints[base] = pos[0];
  joints[base + 1] = pos[1];
  joints[base + 2] = pos[2];
  joints[base + 3] = 0;
  joints[base + 4] = 0;
  joints[base + 5] = 0;
  joints[base + 6] = 1;
  joints[base + 7] = radius;
}

export class XrHandPinchTracker {
  readonly pinching: [boolean, boolean] = [false, false];
}
