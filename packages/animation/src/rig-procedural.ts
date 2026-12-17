// Stage 4 of rig evaluation: LookAt, then closed-form two-bone IK, on the pose buffer
// in rig model space (the player's local space). Runs after transitions, before commit.
// Scalars cross call boundaries in typed arrays so the stage allocates nothing.

import {
  type Pose,
  quatConjugateMultiply,
  quatMultiply,
  quatNlerp,
  quatNormalize,
  quatRotateVector,
  quatScaleAngle,
} from './pose';

/** Per-limb request: active, weight, target(3), hasPole, pole(3), hasRotation, rotation(4). */
export const LIMB_LANES = 14;
/** LookAt request and spring: active, weight, target(3), yaw, pitch, yawVelocity, pitchVelocity. */
export const LOOK_LANES = 9;

export interface CompiledLimb {
  readonly name: string;
  /** Joint indices; -1 when the topology lost one (the limb is skipped). */
  readonly upper: number;
  readonly lower: number;
  readonly end: number;
  /** Bend axis in the upper joint's local frame. */
  readonly hinge: Float64Array;
}

export interface CompiledLookAt {
  /** Ancestor-line joint indices, root-most first; empty when the topology lost one. */
  readonly joints: Int32Array;
  /** Cumulative normalized weights; the last is 1. */
  readonly cumulative: Float64Array;
  /** forward(3), up(3), right(3) in model space; head forward(3) in the head's local frame. */
  readonly frame: Float64Array;
  /** yawLimit, pitchLimit, halflife, rate. */
  readonly limits: Float64Array;
}

/** Model rotations, translations and scales, parent first; scale composes per axis. */
export function modelTransforms(
  parents: Int32Array,
  pose: Pose,
  outR: Float64Array,
  outT: Float64Array,
  outS: Float64Array,
): void {
  for (let joint = 0; joint < parents.length; joint++) {
    const parent = parents[joint] as number;
    const t = joint * 3;
    const r = joint * 4;
    if (parent < 0) {
      for (let i = 0; i < 3; i++) {
        outT[t + i] = pose.t[t + i] as number;
        outS[t + i] = pose.s[t + i] as number;
      }
      for (let i = 0; i < 4; i++) outR[r + i] = pose.r[r + i] as number;
      continue;
    }
    const p = parent * 3;
    for (let i = 0; i < 3; i++) {
      outT[t + i] = (outS[p + i] as number) * (pose.t[t + i] as number);
      outS[t + i] = (outS[p + i] as number) * (pose.s[t + i] as number);
    }
    quatRotateVector(outT, t, outR, parent * 4, outT, t);
    for (let i = 0; i < 3; i++) outT[t + i] = (outT[t + i] as number) + (outT[p + i] as number);
    quatMultiply(outR, r, outR, parent * 4, pose.r, r);
  }
}

/** Shortest-arc rotation taking unit a[ao] to unit b[bo]. */
function fromTo(
  out: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
): void {
  const ax = a[ao] as number,
    ay = a[ao + 1] as number,
    az = a[ao + 2] as number;
  const bx = b[bo] as number,
    by = b[bo + 1] as number,
    bz = b[bo + 2] as number;
  const d = ax * bx + ay * by + az * bz;
  if (d < -1 + 1e-12) {
    // Opposite: half turn about any axis perpendicular to a.
    let px = 0,
      py = -az,
      pz = ay;
    if (px * px + py * py + pz * pz < 1e-12) {
      px = az;
      py = 0;
      pz = -ax;
    }
    out[o] = px;
    out[o + 1] = py;
    out[o + 2] = pz;
    out[o + 3] = 0;
  } else {
    out[o] = ay * bz - az * by;
    out[o + 1] = az * bx - ax * bz;
    out[o + 2] = ax * by - ay * bx;
    out[o + 3] = 1 + d;
  }
  quatNormalize(out, o);
}

/** v[o..o+2] = unit(a[ao] - b[bo]); v[o+3] = the length. */
function directionInto(
  v: Float64Array,
  o: number,
  a: Float64Array,
  ao: number,
  b: Float64Array,
  bo: number,
): void {
  const x = (a[ao] as number) - (b[bo] as number);
  const y = (a[ao + 1] as number) - (b[bo + 1] as number);
  const z = (a[ao + 2] as number) - (b[bo + 2] as number);
  const length = Math.sqrt(x * x + y * y + z * z);
  const inverse = length > 1e-12 ? 1 / length : 0;
  v[o] = x * inverse;
  v[o + 1] = y * inverse;
  v[o + 2] = z * inverse;
  v[o + 3] = length;
}

// Scratch lanes (module-owned; the stage is single-threaded per World step).
const V = new Float64Array(64);
const DIR = 0; // dir(3), distance
const AB = 4; // upper direction(3), length
const BC = 8; // lower direction(3), length
const SIDE = 12; // bend side(3)
const NEW_B = 16; // solved middle position(3)
const TMP = 20; // temporary vector(4)
const Q1 = 24;
const Q2 = 28;
const QU = 32; // new upper model rotation
const QL = 36; // new lower model rotation
const QE = 40; // new end model rotation
const TMP2 = 48;
/** One-double cell for helpers that take an amount. */
const AMOUNT = new Float64Array(1);

/** Bend side: toward the pole when given, else dir × hinge (hinge from the upper joint's frame). */
function bendSide(
  limb: CompiledLimb,
  state: Float64Array,
  so: number,
  modelR: Float64Array,
  modelT: Float64Array,
): void {
  const dx = V[DIR] as number,
    dy = V[DIR + 1] as number,
    dz = V[DIR + 2] as number;
  let sx = 0,
    sy = 0,
    sz = 0;
  if ((state[so + 5] as number) > 0) {
    const a = limb.upper * 3;
    const px = (state[so + 6] as number) - (modelT[a] as number);
    const py = (state[so + 7] as number) - (modelT[a + 1] as number);
    const pz = (state[so + 8] as number) - (modelT[a + 2] as number);
    const along = px * dx + py * dy + pz * dz;
    sx = px - along * dx;
    sy = py - along * dy;
    sz = pz - along * dz;
  }
  if (sx * sx + sy * sy + sz * sz < 1e-12) {
    quatRotateVector(V, TMP, modelR, limb.upper * 4, limb.hinge, 0);
    const nx = V[TMP] as number,
      ny = V[TMP + 1] as number,
      nz = V[TMP + 2] as number;
    sx = dy * nz - dz * ny;
    sy = dz * nx - dx * nz;
    sz = dx * ny - dy * nx;
  }
  let length = Math.sqrt(sx * sx + sy * sy + sz * sz);
  if (length < 1e-12) {
    // Target along the hinge: any perpendicular keeps the solve defined.
    sx = -dy;
    sy = dx;
    sz = 0;
    length = Math.sqrt(sx * sx + sy * sy) || 1;
    if (sx * sx + sy * sy < 1e-12) {
      sx = 1;
      length = 1;
    }
  }
  V[SIDE] = sx / length;
  V[SIDE + 1] = sy / length;
  V[SIDE + 2] = sz / length;
}

/** Solve one limb; writes local rotations of upper, lower (and end when a rotation is set). */
export function solveLimb(
  limb: CompiledLimb,
  parents: Int32Array,
  pose: Pose,
  state: Float64Array,
  so: number,
  modelR: Float64Array,
  modelT: Float64Array,
): void {
  const a = limb.upper;
  const b = limb.lower;
  const c = limb.end;
  directionInto(V, DIR, state, so + 2, modelT, a * 3);
  directionInto(V, AB, modelT, b * 3, modelT, a * 3);
  directionInto(V, BC, modelT, c * 3, modelT, b * 3);
  const distance = V[DIR + 3] as number;
  const upperLength = V[AB + 3] as number;
  const lowerLength = V[BC + 3] as number;
  if (distance < 1e-9 || upperLength < 1e-9 || lowerLength < 1e-9) return;
  const reach = Math.min(
    upperLength + lowerLength,
    Math.max(Math.abs(upperLength - lowerLength), distance),
  );
  bendSide(limb, state, so, modelR, modelT);
  let cos =
    (upperLength * upperLength + reach * reach - lowerLength * lowerLength) /
    (2 * upperLength * reach);
  cos = cos < -1 ? -1 : cos > 1 ? 1 : cos;
  const sin = Math.sqrt(1 - cos * cos);
  // Solved middle direction from the upper joint.
  for (let i = 0; i < 3; i++)
    V[NEW_B + i] = cos * (V[DIR + i] as number) + sin * (V[SIDE + i] as number);
  fromTo(V, Q1, V, AB, V, NEW_B);
  // Lower direction after Q1, and its goal: from the solved middle to the clamped target.
  quatRotateVector(V, TMP, V, Q1, V, BC);
  for (let i = 0; i < 3; i++)
    V[TMP2 + i] = reach * (V[DIR + i] as number) - upperLength * (V[NEW_B + i] as number);
  const goal = Math.sqrt(
    (V[TMP2] as number) ** 2 + (V[TMP2 + 1] as number) ** 2 + (V[TMP2 + 2] as number) ** 2,
  );
  if (goal > 1e-12) for (let i = 0; i < 3; i++) V[TMP2 + i] = (V[TMP2 + i] as number) / goal;
  else for (let i = 0; i < 3; i++) V[TMP2 + i] = V[TMP + i] as number;
  fromTo(V, Q2, V, TMP, V, TMP2);
  if ((state[so + 1] as number) < 1) {
    AMOUNT[0] = state[so + 1] as number;
    quatScaleAngle(V, Q1, AMOUNT);
    quatScaleAngle(V, Q2, AMOUNT);
  }
  commitLimb(limb, parents, pose, state, so, modelR);
}

/** Compose the limb's new model rotations and write them back as local rotations. */
function commitLimb(
  limb: CompiledLimb,
  parents: Int32Array,
  pose: Pose,
  state: Float64Array,
  so: number,
  modelR: Float64Array,
): void {
  const a = limb.upper;
  const b = limb.lower;
  const c = limb.end;
  quatMultiply(V, QU, V, Q1, modelR, a * 4);
  quatMultiply(V, QL, V, Q1, modelR, b * 4);
  quatMultiply(V, QL, V, Q2, V, QL);
  quatMultiply(V, QE, V, Q1, modelR, c * 4);
  quatMultiply(V, QE, V, Q2, V, QE);
  const parent = parents[a] as number;
  if (parent < 0) for (let i = 0; i < 4; i++) pose.r[a * 4 + i] = V[QU + i] as number;
  else quatConjugateMultiply(pose.r, a * 4, modelR, parent * 4, V, QU);
  quatConjugateMultiply(pose.r, b * 4, V, QU, V, QL);
  quatNormalize(pose.r, a * 4);
  quatNormalize(pose.r, b * 4);
  if ((state[so + 9] as number) > 0) {
    // End rotation in model space, blended by the request weight.
    AMOUNT[0] = state[so + 1] as number;
    quatNlerp(V, QE, V, QE, state, so + 10, AMOUNT);
    quatConjugateMultiply(pose.r, c * 4, V, QL, V, QE);
    quatNormalize(pose.r, c * 4);
  }
}

const LOOK = 52; // look direction(3)
const HEAD = 56; // animated head forward(3)
const DELTA = 60; // look delta rotation(4)
const HEAD_ANGLES = 44; // animated head yaw, pitch
const TARGET_ANGLES = 46; // target yaw, pitch from the head
const QP = new Float64Array(8); // previous chain joint's partial rotation(4), scratch(4)

function yawPitchInto(
  out: Float64Array,
  o: number,
  frame: Float64Array,
  v: Float64Array,
  vo: number,
): void {
  const x = v[vo] as number,
    y = v[vo + 1] as number,
    z = v[vo + 2] as number;
  const f = x * (frame[0] as number) + y * (frame[1] as number) + z * (frame[2] as number);
  const u = x * (frame[3] as number) + y * (frame[4] as number) + z * (frame[5] as number);
  const r = x * (frame[6] as number) + y * (frame[7] as number) + z * (frame[8] as number);
  out[o] = Math.atan2(r, f);
  out[o + 1] = Math.atan2(u, Math.sqrt(r * r + f * f));
}

/**
 * Advance the look offset (state lanes 5..8) toward its goal with a critically damped
 * spring, then bound its angular speed by `rate`. Goal: the clamped target direction
 * minus the animated head direction; zero without a target or behind the character.
 */
function advanceLookSpring(look: CompiledLookAt, state: Float64Array, delta: number): void {
  const limits = look.limits;
  let goalYaw = 0;
  let goalPitch = 0;
  const targetYaw = V[TARGET_ANGLES] as number;
  if ((state[0] as number) > 0 && targetYaw <= Math.PI / 2 && targetYaw >= -Math.PI / 2) {
    const yawLimit = limits[0] as number;
    const pitchLimit = limits[1] as number;
    const yaw = Math.max(-yawLimit, Math.min(yawLimit, targetYaw));
    const pitch = Math.max(-pitchLimit, Math.min(pitchLimit, V[TARGET_ANGLES + 1] as number));
    goalYaw = yaw - (V[HEAD_ANGLES] as number);
    goalPitch = pitch - (V[HEAD_ANGLES + 1] as number);
  }
  const yawBefore = state[5] as number;
  const pitchBefore = state[6] as number;
  // Holden's exact critically damped spring with the configured halflife.
  const damping = (2 * Math.LN2) / ((limits[2] as number) + 1e-5);
  const decay = Math.exp(-damping * delta);
  const yawOffset = yawBefore - goalYaw;
  const yawJerk = (state[7] as number) + yawOffset * damping;
  let yaw = decay * (yawOffset + yawJerk * delta) + goalYaw;
  let yawVelocity = decay * ((state[7] as number) - yawJerk * damping * delta);
  const pitchOffset = pitchBefore - goalPitch;
  const pitchJerk = (state[8] as number) + pitchOffset * damping;
  let pitch = decay * (pitchOffset + pitchJerk * delta) + goalPitch;
  let pitchVelocity = decay * ((state[8] as number) - pitchJerk * damping * delta);
  // A spring carrying velocity toward its goal overshoots once; stop at the goal so a
  // gaze inside the cone never leaves it.
  if ((goalYaw - yawBefore) * (goalYaw - yaw) <= 0) {
    yaw = goalYaw;
    yawVelocity = 0;
  }
  if ((goalPitch - pitchBefore) * (goalPitch - pitch) <= 0) {
    pitch = goalPitch;
    pitchVelocity = 0;
  }
  // Bound the angular speed; the clamped motion becomes the carried velocity.
  const step = Math.sqrt((yaw - yawBefore) ** 2 + (pitch - pitchBefore) ** 2);
  const bound = (limits[3] as number) * delta;
  if (step > bound) {
    yaw = yawBefore + ((yaw - yawBefore) * bound) / step;
    pitch = pitchBefore + ((pitch - pitchBefore) * bound) / step;
    yawVelocity = (yaw - yawBefore) / delta;
    pitchVelocity = (pitch - pitchBefore) / delta;
  }
  state[5] = yaw;
  state[6] = pitch;
  state[7] = yawVelocity;
  state[8] = pitchVelocity;
}

/** Turn the LookAt chain so the head forward follows the smoothed look direction. */
export function solveLookAt(
  look: CompiledLookAt,
  parents: Int32Array,
  pose: Pose,
  state: Float64Array,
  delta: number,
  modelR: Float64Array,
  modelT: Float64Array,
): void {
  const joints = look.joints;
  if (joints.length === 0) return;
  const head = joints[joints.length - 1] as number;
  const frame = look.frame;
  quatRotateVector(V, HEAD, modelR, head * 4, frame, 9);
  yawPitchInto(V, HEAD_ANGLES, frame, V, HEAD);
  directionInto(V, LOOK, state, 2, modelT, head * 3);
  yawPitchInto(V, TARGET_ANGLES, frame, V, LOOK);
  advanceLookSpring(look, state, delta);
  const yaw = (V[HEAD_ANGLES] as number) + (state[5] as number);
  const pitch = (V[HEAD_ANGLES + 1] as number) + (state[6] as number);
  const cosPitch = Math.cos(pitch);
  for (let i = 0; i < 3; i++)
    V[LOOK + i] =
      cosPitch * (Math.cos(yaw) * (frame[i] as number) + Math.sin(yaw) * (frame[6 + i] as number)) +
      Math.sin(pitch) * (frame[3 + i] as number);
  fromTo(V, DELTA, V, HEAD, V, LOOK);
  AMOUNT[0] = state[1] as number;
  quatScaleAngle(V, DELTA, AMOUNT);
  distributeLook(look, parents, pose, modelR);
}

/** Joint k turns by the delta scaled to its cumulative weight, relative to its parent's turn. */
function distributeLook(
  look: CompiledLookAt,
  parents: Int32Array,
  pose: Pose,
  modelR: Float64Array,
): void {
  QP[0] = 0;
  QP[1] = 0;
  QP[2] = 0;
  QP[3] = 1;
  for (let k = 0; k < look.joints.length; k++) {
    const joint = look.joints[k] as number;
    const parent = parents[joint] as number;
    // New model rotation of the joint: partial(cumulative) * animated.
    for (let i = 0; i < 4; i++) V[Q1 + i] = V[DELTA + i] as number;
    AMOUNT[0] = look.cumulative[k] as number;
    quatScaleAngle(V, Q1, AMOUNT);
    quatMultiply(V, QU, V, Q1, modelR, joint * 4);
    if (parent < 0) for (let i = 0; i < 4; i++) pose.r[joint * 4 + i] = V[QU + i] as number;
    else {
      // The parent turned by the previous chain joint's partial rotation.
      quatMultiply(QP, 4, QP, 0, modelR, parent * 4);
      quatConjugateMultiply(pose.r, joint * 4, QP, 4, V, QU);
    }
    quatNormalize(pose.r, joint * 4);
    for (let i = 0; i < 4; i++) QP[i] = V[Q1 + i] as number;
  }
}

export interface LimbDefinitionLike {
  readonly name: string;
  readonly upper: string;
  readonly lower: string;
  readonly end: string;
  readonly hingeAxis?: readonly [number, number, number];
}

export interface LookAtDefinitionLike {
  readonly chain: readonly { readonly joint: string; readonly weight: number }[];
  readonly forward: readonly [number, number, number];
  readonly up?: readonly [number, number, number];
  readonly yawLimit: number;
  readonly pitchLimit: number;
  readonly halflife?: number;
  readonly rate?: number;
}

interface TopologyView {
  readonly parents: Int32Array;
  readonly reference: Pose;
  jointIndex(targetId: string): number;
}

function referenceModel(topology: TopologyView): { r: Float64Array; t: Float64Array } {
  const n = topology.parents.length;
  const r = new Float64Array(n * 4);
  const t = new Float64Array(n * 3);
  modelTransforms(topology.parents, topology.reference, r, t, new Float64Array(n * 3));
  return { r, t };
}

/** Joint indices and the cached hinge; a lost joint compiles to an inactive limb. */
export function compileLimbs(
  limbs: readonly LimbDefinitionLike[],
  topology: TopologyView,
): CompiledLimb[] {
  if (limbs.length === 0) return [];
  const model = referenceModel(topology);
  return limbs.map((limb) => {
    const upper = topology.jointIndex(limb.upper);
    const lower = topology.jointIndex(limb.lower);
    const end = topology.jointIndex(limb.end);
    const hinge = new Float64Array(3);
    const chained =
      upper >= 0 &&
      lower >= 0 &&
      end >= 0 &&
      topology.parents[lower] === upper &&
      topology.parents[end] === lower;
    if (!chained) return { name: limb.name, upper: -1, lower: -1, end: -1, hinge };
    const scratch = new Float64Array(12);
    directionInto(scratch, 0, model.t, lower * 3, model.t, upper * 3);
    directionInto(scratch, 4, model.t, end * 3, model.t, lower * 3);
    // Reference bend axis u × l, expressed in the upper joint's frame.
    scratch[8] =
      (scratch[1] as number) * (scratch[6] as number) -
      (scratch[2] as number) * (scratch[5] as number);
    scratch[9] =
      (scratch[2] as number) * (scratch[4] as number) -
      (scratch[0] as number) * (scratch[6] as number);
    scratch[10] =
      (scratch[0] as number) * (scratch[5] as number) -
      (scratch[1] as number) * (scratch[4] as number);
    const bent = Math.hypot(scratch[8] as number, scratch[9] as number, scratch[10] as number);
    if (bent > 1e-4) {
      const conjugate = Float64Array.of(
        -(model.r[upper * 4] as number),
        -(model.r[upper * 4 + 1] as number),
        -(model.r[upper * 4 + 2] as number),
        model.r[upper * 4 + 3] as number,
      );
      for (let i = 0; i < 3; i++) scratch[8 + i] = (scratch[8 + i] as number) / bent;
      quatRotateVector(hinge, 0, conjugate, 0, scratch, 8);
    } else if (limb.hingeAxis !== undefined) {
      const length = Math.hypot(...limb.hingeAxis) || 1;
      for (let i = 0; i < 3; i++) hinge[i] = (limb.hingeAxis[i] as number) / length;
    }
    return { name: limb.name, upper, lower, end, hinge };
  });
}

/** Chain indices root-most first, cumulative weights, frame and the head's local forward. */
export function compileLookAt(
  look: LookAtDefinitionLike | undefined,
  topology: TopologyView,
): CompiledLookAt | undefined {
  if (look === undefined) return undefined;
  const indices = look.chain.map((entry) => topology.jointIndex(entry.joint));
  const ordered = indices.every((index) => index >= 0) && isAncestorLine(indices, topology.parents);
  const total = look.chain.reduce((sum, entry) => sum + entry.weight, 0);
  const cumulative = new Float64Array(look.chain.length);
  let running = 0;
  look.chain.forEach((entry, k) => {
    running += entry.weight;
    cumulative[k] = k === look.chain.length - 1 ? 1 : running / total;
  });
  const frame = new Float64Array(12);
  const forward = normalized(look.forward);
  const upGuess = normalized(look.up ?? [0, 1, 0]);
  // Orthonormal frame: up made perpendicular to forward; right = up × forward.
  const along = forward[0] * upGuess[0] + forward[1] * upGuess[1] + forward[2] * upGuess[2];
  const up = normalized([
    upGuess[0] - along * forward[0],
    upGuess[1] - along * forward[1],
    upGuess[2] - along * forward[2],
  ]);
  const right = [
    up[1] * forward[2] - up[2] * forward[1],
    up[2] * forward[0] - up[0] * forward[2],
    up[0] * forward[1] - up[1] * forward[0],
  ];
  frame.set(forward, 0);
  frame.set(up, 3);
  frame.set(right, 6);
  const head = indices[indices.length - 1] ?? -1;
  if (ordered && head >= 0) {
    const model = referenceModel(topology);
    const conjugate = Float64Array.of(
      -(model.r[head * 4] as number),
      -(model.r[head * 4 + 1] as number),
      -(model.r[head * 4 + 2] as number),
      model.r[head * 4 + 3] as number,
    );
    quatRotateVector(frame, 9, conjugate, 0, frame, 0);
  }
  return {
    joints: ordered ? Int32Array.from(indices) : new Int32Array(0),
    cumulative,
    frame,
    limits: Float64Array.of(
      look.yawLimit,
      look.pitchLimit,
      look.halflife ?? 0.1,
      look.rate ?? 2 * Math.PI,
    ),
  };
}

function normalized(v: readonly number[]): [number, number, number] {
  const length = Math.hypot(v[0] as number, v[1] as number, v[2] as number) || 1;
  return [(v[0] as number) / length, (v[1] as number) / length, (v[2] as number) / length];
}

/** Each index is a strict ancestor of the next. */
export function isAncestorLine(indices: readonly number[], parents: Int32Array): boolean {
  for (let k = 1; k < indices.length; k++) {
    let ancestor = parents[indices[k] as number] as number;
    while (ancestor >= 0 && ancestor !== indices[k - 1]) ancestor = parents[ancestor] as number;
    if (ancestor < 0) return false;
  }
  return true;
}

const finite = (values: readonly number[]): boolean => values.every(Number.isFinite);

/** Definition problems, or undefined. */
export function limbsProblem(limbs: readonly LimbDefinitionLike[]): string | undefined {
  const names = new Set<string>();
  for (const limb of limbs) {
    if (typeof limb.name !== 'string' || limb.name.length === 0 || names.has(limb.name))
      return `limb names must be unique non-empty strings: '${String(limb.name)}'`;
    names.add(limb.name);
    if (![limb.upper, limb.lower, limb.end].every((id) => typeof id === 'string'))
      return `limb '${limb.name}' needs upper, lower and end target IDs`;
    if (
      limb.hingeAxis !== undefined &&
      (!finite(limb.hingeAxis) || Math.hypot(...limb.hingeAxis) === 0)
    )
      return `limb '${limb.name}' hingeAxis must be a finite non-zero vector`;
  }
  return undefined;
}

export function lookAtProblem(look: LookAtDefinitionLike): string | undefined {
  if (look.chain.length === 0) return 'lookAt.chain needs at least one joint';
  if (
    !look.chain.every(
      (entry) =>
        typeof entry.joint === 'string' && Number.isFinite(entry.weight) && entry.weight > 0,
    )
  )
    return 'lookAt.chain entries need a target ID and a positive weight';
  if (!finite(look.forward) || Math.hypot(...look.forward) === 0)
    return 'lookAt.forward must be a finite non-zero vector';
  if (look.up !== undefined && (!finite(look.up) || Math.hypot(...look.up) === 0))
    return 'lookAt.up must be a finite non-zero vector';
  const inRange = (angle: number) => Number.isFinite(angle) && angle >= 0 && angle <= Math.PI / 2;
  if (!inRange(look.yawLimit) || !inRange(look.pitchLimit))
    return 'lookAt limits must be radians in [0, π/2]';
  if (look.halflife !== undefined && !(Number.isFinite(look.halflife) && look.halflife >= 0))
    return 'lookAt.halflife must be finite and non-negative';
  if (look.rate !== undefined && !(Number.isFinite(look.rate) && look.rate > 0))
    return 'lookAt.rate must be positive';
  return undefined;
}

export interface LimbTargetLike {
  readonly position: readonly [number, number, number];
  readonly weight?: number;
  readonly pole?: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number, number];
}

/** Store a limb request in its lanes; undefined clears it. Returns a problem or undefined. */
export function writeLimbTarget(
  state: Float64Array,
  so: number,
  target: LimbTargetLike | undefined,
): string | undefined {
  if (target === undefined) {
    state[so] = 0;
    return undefined;
  }
  const weight = target.weight ?? 1;
  if (
    !finite(target.position) ||
    (target.pole !== undefined && !finite(target.pole)) ||
    (target.rotation !== undefined && !finite(target.rotation)) ||
    !(weight >= 0 && weight <= 1)
  )
    return 'limb target values must be finite with weight in [0, 1]';
  state[so] = 1;
  state[so + 1] = weight;
  state.set(target.position, so + 2);
  state[so + 5] = target.pole === undefined ? 0 : 1;
  if (target.pole !== undefined) state.set(target.pole, so + 6);
  state[so + 9] = target.rotation === undefined ? 0 : 1;
  if (target.rotation !== undefined) {
    state.set(target.rotation, so + 10);
    quatNormalize(state, so + 10);
  }
  return undefined;
}

/** Store the LookAt request; undefined lets the offset return to zero. */
export function writeLookAtTarget(
  state: Float64Array,
  target:
    | { readonly position: readonly [number, number, number]; readonly weight?: number }
    | undefined,
): string | undefined {
  if (target === undefined) {
    state[0] = 0;
    return undefined;
  }
  const weight = target.weight ?? 1;
  if (!finite(target.position) || !(weight >= 0 && weight <= 1))
    return 'lookAt target values must be finite with weight in [0, 1]';
  state[0] = 1;
  state[1] = weight;
  state.set(target.position, 2);
  return undefined;
}

interface ProceduralRig {
  readonly parents: Int32Array;
  readonly output: Pose;
  readonly limbs: readonly CompiledLimb[];
  readonly limbState: Float64Array;
  readonly look: CompiledLookAt | undefined;
  readonly lookState: Float64Array;
}

/** Stage 4a: LookAt, while a target is set or the gaze is still returning. */
export function applyLookAt(
  rig: ProceduralRig,
  modelR: Float64Array,
  modelT: Float64Array,
  modelS: Float64Array,
  delta: number,
): void {
  const look = rig.look;
  const lookState = rig.lookState;
  const looking =
    look !== undefined &&
    ((lookState[0] as number) > 0 ||
      (lookState[5] as number) !== 0 ||
      (lookState[6] as number) !== 0);
  if (!looking) return;
  modelTransforms(rig.parents, rig.output, modelR, modelT, modelS);
  solveLookAt(look, rig.parents, rig.output, lookState, delta, modelR, modelT);
}

/** Stage 4c: every requested limb, each against the pose the previous ones left. */
export function applyLimbs(
  rig: ProceduralRig,
  modelR: Float64Array,
  modelT: Float64Array,
  modelS: Float64Array,
): void {
  for (let l = 0; l < rig.limbs.length; l++) {
    const limb = rig.limbs[l] as CompiledLimb;
    const so = l * LIMB_LANES;
    if ((rig.limbState[so] as number) <= 0 || limb.upper < 0) continue;
    modelTransforms(rig.parents, rig.output, modelR, modelT, modelS);
    solveLimb(limb, rig.parents, rig.output, rig.limbState, so, modelR, modelT);
  }
}
