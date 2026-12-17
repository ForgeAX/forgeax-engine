// Inertialized transitions (Bollo, "Inertialization", GDC 2018; Unreal's
// CalcInertialFloat). A request records the gap between the last committed pose
// and the new stage output, then decays it with a quintic whose value, velocity
// and acceleration reach zero together. Only one source per layer is ever sampled,
// so interruptions cost nothing extra: the next request starts from the current output.

import type { Pose } from './pose';
import { quatMultiply, quatMultiplyConjugate, quatNormalize } from './pose';

/** Per joint: three curves (translation, rotation, scale) of 10 lanes each. */
export const TRANSITION_LANES = 30;
// Curve lanes: dir/axis(0..2) x0(3) v0(4) a0(5) A(6) B(7) C(8) t1(9).

/** Per-rig transition state. */
export interface RigTransition {
  /** Seconds since the active request; negative when idle. */
  elapsed: number;
  /** Requested duration of the pending request, or -1. */
  pending: number;
  /** Step length of the last evaluation, for source velocity. */
  lastDelta: number;
  curves: Float64Array;
}

export function createRigTransition(joints: number): RigTransition {
  return {
    elapsed: -1,
    pending: -1,
    lastDelta: 0,
    curves: new Float64Array(joints * TRANSITION_LANES),
  };
}

/** Fit inputs: x0, v0, duration, inverse step. Doubles cross calls in this cell, unboxed. */
const FIT = new Float64Array(4);

/**
 * Fit one decay curve at curves[o] from FIT: offset magnitude x0 >= 0 and velocity v0
 * along the offset direction. Velocity moving away from zero is clamped (no overshoot)
 * and a fast approach shortens the duration so the curve never crosses zero.
 */
function fitCurve(curves: Float64Array, o: number): void {
  const x0 = FIT[0] as number;
  const duration = FIT[2] as number;
  let v0 = (FIT[1] as number) > 0 ? 0 : (FIT[1] as number);
  if (!(x0 > 1e-9) || !(duration > 0)) {
    curves[o + 9] = 0;
    return;
  }
  let t1 = duration;
  if (v0 < 0) t1 = Math.min(duration, (-5 * x0) / v0);
  if (!(t1 > 1e-6)) {
    curves[o + 9] = 0;
    return;
  }
  if (!Number.isFinite(v0)) v0 = 0;
  const t2 = t1 * t1;
  let a0 = (-8 * v0 * t1 - 20 * x0) / t2;
  if (a0 < 0) a0 = 0;
  curves[o + 3] = x0;
  curves[o + 4] = v0;
  curves[o + 5] = a0;
  curves[o + 6] = -(a0 * t2 + 6 * v0 * t1 + 12 * x0) / (2 * t2 * t2 * t1);
  curves[o + 7] = (3 * a0 * t2 + 16 * v0 * t1 + 30 * x0) / (2 * t2 * t2);
  curves[o + 8] = -(3 * a0 * t2 + 12 * v0 * t1 + 20 * x0) / (2 * t2 * t1);
  curves[o + 9] = t1;
}

function curveValue(curves: Float64Array, o: number, t: number): number {
  const t1 = curves[o + 9] as number;
  if (!(t < t1)) return 0;
  const t2 = t * t;
  return (
    (curves[o + 6] as number) * t2 * t2 * t +
    (curves[o + 7] as number) * t2 * t2 +
    (curves[o + 8] as number) * t2 * t +
    0.5 * (curves[o + 5] as number) * t2 +
    (curves[o + 4] as number) * t +
    (curves[o + 3] as number)
  );
}

function fitVector(
  curves: Float64Array,
  o: number,
  last: Float64Array,
  before: Float64Array,
  target: Float64Array,
  i: number,
): void {
  const dx = (last[i] as number) - (target[i] as number);
  const dy = (last[i + 1] as number) - (target[i + 1] as number);
  const dz = (last[i + 2] as number) - (target[i + 2] as number);
  const x0 = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (!(x0 > 1e-9)) {
    curves[o + 9] = 0;
    return;
  }
  curves[o] = dx / x0;
  curves[o + 1] = dy / x0;
  curves[o + 2] = dz / x0;
  FIT[0] = x0;
  FIT[1] =
    (((last[i] as number) - (before[i] as number)) * (curves[o] as number) +
      ((last[i + 1] as number) - (before[i + 1] as number)) * (curves[o + 1] as number) +
      ((last[i + 2] as number) - (before[i + 2] as number)) * (curves[o + 2] as number)) *
    (FIT[3] as number);
  fitCurve(curves, o);
}

/** Shortest-arc axis of q[qo] into axis[ao..ao+2] and its angle into axis[ao+3]. */
function axisAngle(q: Float64Array, qo: number, axis: Float64Array, ao: number): void {
  let x = q[qo] as number,
    y = q[qo + 1] as number,
    z = q[qo + 2] as number,
    w = q[qo + 3] as number;
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const s = Math.sqrt(x * x + y * y + z * z);
  if (!(s > 1e-12)) {
    axis[ao] = 1;
    axis[ao + 1] = 0;
    axis[ao + 2] = 0;
    axis[ao + 3] = 0;
    return;
  }
  axis[ao] = x / s;
  axis[ao + 1] = y / s;
  axis[ao + 2] = z / s;
  axis[ao + 3] = 2 * Math.atan2(s, w);
}

/**
 * Record offsets from `last` (the previous committed pose) to the new stage output,
 * with source velocity from `before` (the pose committed one step earlier), over
 * `transition.pending` seconds. `skip` names a joint excluded from offsets (the
 * root-motion joint), or -1. `scratch` holds at least 8 lanes.
 */
export function startTransition(
  transition: RigTransition,
  output: Pose,
  last: Pose,
  before: Pose,
  joints: number,
  skip: number,
  scratch: Float64Array,
): void {
  const curves = transition.curves;
  FIT[2] = transition.pending;
  FIT[3] = transition.lastDelta > 0 ? 1 / transition.lastDelta : 0;
  for (let joint = 0; joint < joints; joint++) {
    const o = joint * TRANSITION_LANES;
    if (joint === skip) {
      curves[o + 9] = 0;
      curves[o + 19] = 0;
      curves[o + 29] = 0;
      continue;
    }
    fitVector(curves, o, last.t, before.t, output.t, joint * 3);
    fitVector(curves, o + 20, last.s, before.s, output.s, joint * 3);
    // Rotation offset q = last * conj(target), applied by pre-multiplication.
    quatMultiplyConjugate(scratch, 0, last.r, joint * 4, output.r, joint * 4);
    quatNormalize(scratch, 0);
    // Axis into curve lanes 0..2, angle into lane 3 (x0), read back before fitting.
    axisAngle(scratch, 0, curves, o + 10);
    FIT[0] = curves[o + 13] as number;
    // Source angular velocity: last * conj(before), projected on the offset axis.
    quatMultiplyConjugate(scratch, 0, last.r, joint * 4, before.r, joint * 4);
    quatNormalize(scratch, 0);
    axisAngle(scratch, 0, scratch, 4);
    FIT[1] =
      (scratch[7] as number) *
      (FIT[3] as number) *
      ((scratch[4] as number) * (curves[o + 10] as number) +
        (scratch[5] as number) * (curves[o + 11] as number) +
        (scratch[6] as number) * (curves[o + 12] as number));
    fitCurve(curves, o + 10);
  }
  transition.elapsed = 0;
}

/** Add the decaying offsets to `output`; returns false once every curve has ended. */
export function applyTransition(
  transition: RigTransition,
  output: Pose,
  joints: number,
  scratch: Float64Array,
): boolean {
  const t = transition.elapsed;
  const curves = transition.curves;
  let live = false;
  for (let joint = 0; joint < joints; joint++) {
    const o = joint * TRANSITION_LANES;
    const xt = curveValue(curves, o, t);
    if (xt !== 0) {
      live = true;
      for (let axis = 0; axis < 3; axis++)
        output.t[joint * 3 + axis] =
          (output.t[joint * 3 + axis] as number) + (curves[o + axis] as number) * xt;
    }
    const xs = curveValue(curves, o + 20, t);
    if (xs !== 0) {
      live = true;
      for (let axis = 0; axis < 3; axis++)
        output.s[joint * 3 + axis] =
          (output.s[joint * 3 + axis] as number) + (curves[o + 20 + axis] as number) * xs;
    }
    const xr = curveValue(curves, o + 10, t);
    if (xr !== 0) {
      live = true;
      const half = 0.5 * xr;
      const s = Math.sin(half);
      scratch[0] = (curves[o + 10] as number) * s;
      scratch[1] = (curves[o + 11] as number) * s;
      scratch[2] = (curves[o + 12] as number) * s;
      scratch[3] = Math.cos(half);
      quatMultiply(output.r, joint * 4, scratch, 0, output.r, joint * 4);
      quatNormalize(output.r, joint * 4);
    }
  }
  return live;
}
