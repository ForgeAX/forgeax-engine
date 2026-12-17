import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { XrHandSide } from './components.js';
import type { Fxr1FrameState } from './fxr1.js';
import { XrGrabbable, type XrGrabEventLog, type XrGrabTracker } from './grab.js';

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

function transformPointByMat4(
  m: ArrayLike<number>,
  p: readonly [number, number, number],
): [number, number, number] {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  return [
    (m[0] ?? 1) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0),
    (m[1] ?? 0) * x + (m[5] ?? 1) * y + (m[9] ?? 0) * z + (m[13] ?? 0),
    (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 1) * z + (m[14] ?? 0),
  ];
}

/**
 * Hands-free 26-joint pinch grabbing & velocity-preserving release of `XrGrabbable`
 * entities, composing the hand's pinch midpoint through `XrOrigin`'s world transform.
 */
function findNearestPinchGrabbable(
  world: World,
  worldPos: readonly [number, number, number],
): EntityHandle | null {
  const q = world.query({ read: [XrGrabbable, Transform] });
  if (!q.ok) return null;
  const spans = q.value.spans();
  if (!spans.ok) return null;

  let bestEntity: EntityHandle | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const span of spans.value) {
    const grabbableCols = span.get(XrGrabbable);
    const posCol = span.get(Transform).pos;
    for (let i = 0; i < span.length; i++) {
      if (grabbableCols.grabbedByHand[i] !== -1) continue;
      const base = i * 3;
      const dx = (posCol[base] ?? 0) - worldPos[0];
      const dy = (posCol[base + 1] ?? 0) - worldPos[1];
      const dz = (posCol[base + 2] ?? 0) - worldPos[2];
      const dSq = dx * dx + dy * dy + dz * dz;
      const maxR = grabbableCols.grabRadius[i] ?? 0;
      if (dSq <= maxR * maxR && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestEntity = span.entities[i] as EntityHandle;
      }
    }
  }
  return bestEntity;
}

export function stepXrHandPinchGrab(
  world: World,
  originEntity: EntityHandle,
  frame: Fxr1FrameState,
  pinchTracker: XrHandPinchTracker,
  grabTracker: XrGrabTracker,
  dtSeconds: number,
): XrGrabEventLog {
  const events: XrGrabEventLog = { grabbed: [], released: [] };
  const originGtr = world.get(originEntity, GlobalTransform);
  const originMat = originGtr.ok ? originGtr.value.world : null;

  const hands: readonly [0 | 1, Float32Array, boolean][] = [
    [0, frame.leftHandJoints, frame.leftHandTracked],
    [1, frame.rightHandJoints, frame.rightHandTracked],
  ];

  for (const [handIdx, joints, tracked] of hands) {
    const evalState = evaluateHandPinch(joints, tracked, pinchTracker.pinching[handIdx]);
    pinchTracker.pinching[handIdx] = evalState.pinching;
    if (!evalState.tracked) continue;

    const worldPos = originMat
      ? transformPointByMat4(originMat, evalState.midpoint)
      : ([evalState.midpoint[0], evalState.midpoint[1], evalState.midpoint[2]] as [
          number,
          number,
          number,
        ]);
    grabTracker.recordPosition(
      handIdx,
      worldPos[0],
      worldPos[1],
      worldPos[2],
      Math.max(dtSeconds, 1 / 240),
    );
    const handSide: XrHandSide = handIdx === 0 ? 'left' : 'right';
    const held = grabTracker.heldEntity[handIdx];

    if (held !== null) {
      if (!evalState.pinching) {
        const gRes = world.get(held, XrGrabbable);
        const scale = gRes.ok ? gRes.value.throwVelocityScale : 1.0;
        if (gRes.ok) {
          world.set(held, XrGrabbable, { grabbedByHand: -1 });
        }
        grabTracker.heldEntity[handIdx] = null;
        events.released.push({
          entity: held,
          hand: handSide,
          linearVelocity: grabTracker.computeReleaseVelocity(handIdx, scale),
        });
      } else {
        world.set(held, Transform, { pos: new Float32Array(worldPos) });
      }
      continue;
    }

    if (evalState.pinching) {
      const bestEntity = findNearestPinchGrabbable(world, worldPos);
      if (bestEntity !== null) {
        grabTracker.heldEntity[handIdx] = bestEntity;
        grabTracker.resetHistory(handIdx, worldPos[0], worldPos[1], worldPos[2]);
        world.set(bestEntity, XrGrabbable, { grabbedByHand: handIdx });
        world.set(bestEntity, Transform, { pos: new Float32Array(worldPos) });
        events.grabbed.push({ entity: bestEntity, hand: handSide });
      }
    }
  }

  return events;
}
