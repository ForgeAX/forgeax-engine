// Foot placement and lock, part of rig stage 4 before the limbs they drive. Each foot
// is a declared limb. Placement turns the animated foot into an IK target on the ground
// under it, tilts it to the ground normal, lowers the pelvis by a critically damped
// spring so the lower foot can reach, and holds a planted foot at its world position
// until the animation lifts it or the leg would overextend.

import { ENTITY_NULL_RAW, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { ChildOf, GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type Pose, quatMultiply, quatRotateVector, quatScaleAngle } from './pose';
import { type CompiledLimb, LIMB_LANES, modelTransforms } from './rig-procedural';

/**
 * World-space ground ray. `ray` holds origin(3), unit direction(3) and maximum
 * distance. On a hit, write the distance and the unit surface normal into
 * `hit[0..3]` and return true. Called once per placed foot per evaluation.
 */
export interface RigGroundQuery {
  cast(ray: Float64Array, hit: Float64Array): boolean;
}

/** Settings lanes: enabled, weight, maxStep, tiltLimit, halflife, lock, lockHeight, lockSpeed, release. */
export const FEET_SETTING_LANES = 9;
/** Per-foot lanes: locked, lock world(3), previous world(3), hasPrevious. */
export const FOOT_LANES = 8;

export interface CompiledFoot {
  /** Index into the rig's compiled limbs, -1 when unresolved. */
  readonly limb: number;
  /** Model-space height of the end joint in the reference pose: its height on flat ground. */
  readonly sole: number;
}

export interface FeetRig {
  readonly parents: Int32Array;
  readonly output: Pose;
  readonly limbs: readonly CompiledLimb[];
  readonly limbState: Float64Array;
  readonly feet: readonly CompiledFoot[];
  readonly feetState: Float64Array;
  /** Pelvis joint index or -1. */
  readonly pelvis: number;
  /** Pelvis offset and velocity. */
  readonly pelvisState: Float64Array;
  readonly feetSettings: Float64Array;
  transition(seconds: number): void;
}

const RAY = new Float64Array(7);
const HIT = new Float64Array(4);
const M = new Float64Array(16); // player world matrix, column-major
const INV = new Float64Array(12); // inverse linear part (column-major) and translation
const W = new Float64Array(48);
const AMOUNT = new Float64Array(1);
const LOCAL_POS = new Float32Array(3);
const LOCAL_QUAT = new Float32Array(4);
const LOCAL_SCALE = new Float32Array(3);
const PARENT = new Float32Array(16);
const FOOT = 0; // animated foot model position(3), lift
const TARGET = 4; // target model position(3)
const NORMAL = 8; // ground normal in model space(3), hit flag
const WORLD = 12; // placed foot in world(3)
const TILT = 16; // tilt rotation(4)
const TMP = 24; // temporary(4)
const ROT = 28; // end rotation(4)
const UPPER = 32; // upper joint model position(3), limb length
const GROUND = 36; // ground height in model space
// Computed doubles cross calls through W lanes, never as arguments or return values:
// V8 boxes a double argument it has unboxed, once per call.
const PELVIS_GOAL = 37; // pelvis offset goal along model Y

/**
 * Load the player's simulation world matrix and its affine inverse; false when the
 * player has no Transform or a singular one. Animation runs before transform
 * propagation, so the player's own GlobalTransform still holds the previous step:
 * the matrix is its current local Transform under the parent's GlobalTransform.
 * Ground rays live in simulation space, so the interpolated presentation matrix is
 * not used.
 */
export function loadPlayerMatrix(world: World, player: EntityHandle): boolean {
  const read = world[worldRead];
  if (
    read.copyArray(player, Transform, 'pos', LOCAL_POS) !== 3 ||
    read.copyArray(player, Transform, 'quat', LOCAL_QUAT) !== 4 ||
    read.copyArray(player, Transform, 'scale', LOCAL_SCALE) !== 3
  )
    return false;
  composeLocal();
  const parent = read.getFieldValue(player, ChildOf, 'parent');
  if (
    parent !== undefined &&
    parent !== ENTITY_NULL_RAW &&
    read.copyArray(parent as EntityHandle, GlobalTransform, 'world', PARENT) === 16
  )
    applyParent();
  return invertPlayer();
}

/** M = translation · rotation · scale of the player's local Transform. */
function composeLocal(): void {
  const x = LOCAL_QUAT[0] as number,
    y = LOCAL_QUAT[1] as number,
    z = LOCAL_QUAT[2] as number,
    w = LOCAL_QUAT[3] as number;
  const sx = LOCAL_SCALE[0] as number,
    sy = LOCAL_SCALE[1] as number,
    sz = LOCAL_SCALE[2] as number;
  M[0] = (1 - 2 * (y * y + z * z)) * sx;
  M[1] = 2 * (x * y + w * z) * sx;
  M[2] = 2 * (x * z - w * y) * sx;
  M[3] = 0;
  M[4] = 2 * (x * y - w * z) * sy;
  M[5] = (1 - 2 * (x * x + z * z)) * sy;
  M[6] = 2 * (y * z + w * x) * sy;
  M[7] = 0;
  M[8] = 2 * (x * z + w * y) * sz;
  M[9] = 2 * (y * z - w * x) * sz;
  M[10] = (1 - 2 * (x * x + y * y)) * sz;
  M[11] = 0;
  M[12] = LOCAL_POS[0] as number;
  M[13] = LOCAL_POS[1] as number;
  M[14] = LOCAL_POS[2] as number;
  M[15] = 1;
}

/** M = PARENT · M (column-major affine), through W as scratch. */
function applyParent(): void {
  for (let i = 0; i < 16; i++) W[i] = M[i] as number;
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++)
      M[column * 4 + row] =
        (PARENT[row] as number) * (W[column * 4] as number) +
        (PARENT[4 + row] as number) * (W[column * 4 + 1] as number) +
        (PARENT[8 + row] as number) * (W[column * 4 + 2] as number) +
        (PARENT[12 + row] as number) * (W[column * 4 + 3] as number);
}

/** Affine inverse of M into INV; false when singular. */
function invertPlayer(): boolean {
  const a = M[0] as number,
    b = M[4] as number,
    c = M[8] as number;
  const d = M[1] as number,
    e = M[5] as number,
    f = M[9] as number;
  const g = M[2] as number,
    h = M[6] as number,
    k = M[10] as number;
  const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  if (!(Math.abs(det) > 1e-12)) return false;
  const inv = 1 / det;
  INV[0] = (e * k - f * h) * inv;
  INV[1] = (f * g - d * k) * inv;
  INV[2] = (d * h - e * g) * inv;
  INV[3] = (c * h - b * k) * inv;
  INV[4] = (a * k - c * g) * inv;
  INV[5] = (b * g - a * h) * inv;
  INV[6] = (b * f - c * e) * inv;
  INV[7] = (c * d - a * f) * inv;
  INV[8] = (a * e - b * d) * inv;
  const tx = M[12] as number,
    ty = M[13] as number,
    tz = M[14] as number;
  INV[9] = -((INV[0] as number) * tx + (INV[3] as number) * ty + (INV[6] as number) * tz);
  INV[10] = -((INV[1] as number) * tx + (INV[4] as number) * ty + (INV[7] as number) * tz);
  INV[11] = -((INV[2] as number) * tx + (INV[5] as number) * ty + (INV[8] as number) * tz);
  return true;
}

function toWorld(out: Float64Array, o: number, v: Float64Array, vo: number): void {
  const x = v[vo] as number,
    y = v[vo + 1] as number,
    z = v[vo + 2] as number;
  out[o] = (M[0] as number) * x + (M[4] as number) * y + (M[8] as number) * z + (M[12] as number);
  out[o + 1] =
    (M[1] as number) * x + (M[5] as number) * y + (M[9] as number) * z + (M[13] as number);
  out[o + 2] =
    (M[2] as number) * x + (M[6] as number) * y + (M[10] as number) * z + (M[14] as number);
}

function toModel(out: Float64Array, o: number, v: Float64Array, vo: number): void {
  const x = v[vo] as number,
    y = v[vo + 1] as number,
    z = v[vo + 2] as number;
  out[o] =
    (INV[0] as number) * x + (INV[3] as number) * y + (INV[6] as number) * z + (INV[9] as number);
  out[o + 1] =
    (INV[1] as number) * x + (INV[4] as number) * y + (INV[7] as number) * z + (INV[10] as number);
  out[o + 2] =
    (INV[2] as number) * x + (INV[5] as number) * y + (INV[8] as number) * z + (INV[11] as number);
}

/** Cast from maxStep above the foot's flat-ground contact through maxStep below it. */
function castGround(ground: RigGroundQuery, settings: Float64Array): void {
  const maxStep = settings[2] as number;
  W[TMP] = W[FOOT] as number;
  W[TMP + 1] = maxStep;
  W[TMP + 2] = W[FOOT + 2] as number;
  toWorld(RAY, 0, W, TMP);
  let dx = -(M[4] as number),
    dy = -(M[5] as number),
    dz = -(M[6] as number);
  const scale = Math.sqrt(dx * dx + dy * dy + dz * dz);
  dx /= scale;
  dy /= scale;
  dz /= scale;
  RAY[3] = dx;
  RAY[4] = dy;
  RAY[5] = dz;
  RAY[6] = 2 * maxStep * scale;
  W[GROUND] = 0;
  W[NORMAL] = 0;
  W[NORMAL + 1] = 1;
  W[NORMAL + 2] = 0;
  W[NORMAL + 3] = 0;
  if (!ground.cast(RAY, HIT)) return;
  const distance = HIT[0] as number;
  W[TMP] = (RAY[0] as number) + dx * distance;
  W[TMP + 1] = (RAY[1] as number) + dy * distance;
  W[TMP + 2] = (RAY[2] as number) + dz * distance;
  toModel(W, TMP, W, TMP);
  W[GROUND] = W[TMP + 1] as number;
  // Normals map by the transpose of the linear part.
  const nx = HIT[1] as number,
    ny = HIT[2] as number,
    nz = HIT[3] as number;
  const mx = (M[0] as number) * nx + (M[1] as number) * ny + (M[2] as number) * nz;
  const my = (M[4] as number) * nx + (M[5] as number) * ny + (M[6] as number) * nz;
  const mz = (M[8] as number) * nx + (M[9] as number) * ny + (M[10] as number) * nz;
  const length = Math.sqrt(mx * mx + my * my + mz * mz);
  W[NORMAL + 3] = 1;
  if (length > 0 && my > 0) {
    W[NORMAL] = mx / length;
    W[NORMAL + 1] = my / length;
    W[NORMAL + 2] = mz / length;
  }
}

/** Ground target, then the lock state machine; writes TARGET. */
function placeFoot(rig: FeetRig, f: number, delta: number): void {
  const settings = rig.feetSettings;
  const state = rig.feetState;
  const fo = f * FOOT_LANES;
  W[TARGET] = W[FOOT] as number;
  W[TARGET + 1] = (W[FOOT + 1] as number) + (W[GROUND] as number);
  W[TARGET + 2] = W[FOOT + 2] as number;
  if ((settings[5] as number) <= 0) return;
  toWorld(W, WORLD, W, TARGET);
  let speed = 0;
  if ((state[fo + 7] as number) > 0 && delta > 0) {
    const x = (W[WORLD] as number) - (state[fo + 4] as number);
    const y = (W[WORLD + 1] as number) - (state[fo + 5] as number);
    const z = (W[WORLD + 2] as number) - (state[fo + 6] as number);
    speed = Math.sqrt(x * x + y * y + z * z) / delta;
  }
  state[fo + 4] = W[WORLD] as number;
  state[fo + 5] = W[WORLD + 1] as number;
  state[fo + 6] = W[WORLD + 2] as number;
  state[fo + 7] = 1;
  const lift = W[FOOT + 3] as number;
  const lockHeight = settings[6] as number;
  if ((state[fo] as number) <= 0) {
    if (lift <= lockHeight && speed <= (settings[7] as number) && (W[NORMAL + 3] as number) > 0) {
      state[fo] = 1;
      state[fo + 1] = W[WORLD] as number;
      state[fo + 2] = W[WORLD + 1] as number;
      state[fo + 3] = W[WORLD + 2] as number;
    }
    return;
  }
  W[TMP] = state[fo + 1] as number;
  W[TMP + 1] = state[fo + 2] as number;
  W[TMP + 2] = state[fo + 3] as number;
  toModel(W, TMP, W, TMP);
  const rx = (W[TMP] as number) - (W[UPPER] as number);
  const ry = (W[TMP + 1] as number) - (W[UPPER + 1] as number);
  const rz = (W[TMP + 2] as number) - (W[UPPER + 2] as number);
  const overextended = Math.sqrt(rx * rx + ry * ry + rz * rz) > (W[UPPER + 3] as number) * 0.999;
  if (lift > 2 * lockHeight || overextended) {
    state[fo] = 0;
    rig.transition(settings[8] as number);
    return;
  }
  W[TARGET] = W[TMP] as number;
  W[TARGET + 1] = W[TMP + 1] as number;
  W[TARGET + 2] = W[TMP + 2] as number;
}

/** End rotation tilted to the ground normal, limited and faded out as the foot lifts. */
function tiltFoot(rig: FeetRig, end: number, modelR: Float64Array): void {
  const settings = rig.feetSettings;
  const nx = W[NORMAL] as number,
    ny = W[NORMAL + 1] as number,
    nz = W[NORMAL + 2] as number;
  // fromTo(up, n) for up = +Y: axis (nz, 0, -nx), angle acos(ny).
  const angle = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny);
  const limit = settings[3] as number;
  const lift = W[FOOT + 3] as number;
  const lockHeight = settings[6] as number;
  const fade =
    lift <= lockHeight
      ? 1
      : lift >= 4 * lockHeight
        ? 0
        : 1 - (lift - lockHeight) / (3 * lockHeight);
  const turn = Math.min(angle, limit) * fade;
  const axis = Math.sqrt(nz * nz + nx * nx);
  if (axis < 1e-9 || turn <= 0) {
    W[TILT] = 0;
    W[TILT + 1] = 0;
    W[TILT + 2] = 0;
    W[TILT + 3] = 1;
  } else {
    const s = Math.sin(turn / 2) / axis;
    W[TILT] = nz * s;
    W[TILT + 1] = 0;
    W[TILT + 2] = -nx * s;
    W[TILT + 3] = Math.cos(turn / 2);
  }
  quatMultiply(W, ROT, W, TILT, modelR, end * 4);
}

/**
 * Write each foot's limb request from the animated pose and move the pelvis. Call
 * after `modelTransforms` of the evaluated pose and `loadPlayerMatrix`; the limb
 * solve that follows recomputes model transforms.
 */
export function placeFeet(
  rig: FeetRig,
  ground: RigGroundQuery,
  modelR: Float64Array,
  modelT: Float64Array,
  modelS: Float64Array,
  delta: number,
): void {
  const settings = rig.feetSettings;
  const weight = settings[1] as number;
  W[PELVIS_GOAL] = 0;
  for (let f = 0; f < rig.feet.length; f++) {
    const foot = rig.feet[f] as CompiledFoot;
    const limb = foot.limb < 0 ? undefined : rig.limbs[foot.limb];
    if (limb === undefined || limb.upper < 0) continue;
    const c = limb.end;
    for (let i = 0; i < 3; i++) {
      W[FOOT + i] = modelT[c * 3 + i] as number;
      W[UPPER + i] = modelT[limb.upper * 3 + i] as number;
    }
    W[FOOT + 3] = (W[FOOT + 1] as number) - foot.sole;
    limbReach(modelT, limb.upper, limb.lower, c);
    castGround(ground, settings);
    placeFoot(rig, f, delta);
    tiltFoot(rig, c, modelR);
    const offset = (W[TARGET + 1] as number) - (W[FOOT + 1] as number);
    if (offset < (W[PELVIS_GOAL] as number)) W[PELVIS_GOAL] = offset;
    const so = foot.limb * LIMB_LANES;
    const state = rig.limbState;
    state[so] = 1;
    state[so + 1] = 1;
    for (let i = 0; i < 3; i++)
      state[so + 2 + i] =
        (W[FOOT + i] as number) + weight * ((W[TARGET + i] as number) - (W[FOOT + i] as number));
    state[so + 5] = 0;
    state[so + 9] = 1;
    for (let i = 0; i < 4; i++) W[TMP + i] = W[TILT + i] as number;
    AMOUNT[0] = weight;
    quatScaleAngle(W, TMP, AMOUNT);
    quatMultiply(state, so + 10, W, TMP, modelR, c * 4);
  }
  W[PELVIS_GOAL] = (W[PELVIS_GOAL] as number) * weight;
  movePelvis(rig, modelR, modelS, delta);
}

/** Upper plus lower bone length of the evaluated pose into W[UPPER + 3]. */
function limbReach(t: Float64Array, a: number, b: number, c: number): void {
  let x = (t[b * 3] as number) - (t[a * 3] as number);
  let y = (t[b * 3 + 1] as number) - (t[a * 3 + 1] as number);
  let z = (t[b * 3 + 2] as number) - (t[a * 3 + 2] as number);
  const upper = Math.sqrt(x * x + y * y + z * z);
  x = (t[c * 3] as number) - (t[b * 3] as number);
  y = (t[c * 3 + 1] as number) - (t[b * 3 + 1] as number);
  z = (t[c * 3 + 2] as number) - (t[b * 3 + 2] as number);
  W[UPPER + 3] = upper + Math.sqrt(x * x + y * y + z * z);
}

/**
 * Critically damped pelvis offset toward W[PELVIS_GOAL] along model Y, applied in the
 * pelvis parent's frame.
 */
function movePelvis(rig: FeetRig, modelR: Float64Array, modelS: Float64Array, delta: number): void {
  const pelvis = rig.pelvis;
  if (pelvis < 0) return;
  const goal = W[PELVIS_GOAL] as number;
  const state = rig.pelvisState;
  const damping = (2 * Math.LN2) / ((rig.feetSettings[4] as number) + 1e-5);
  const decay = Math.exp(-damping * delta);
  const offset = (state[0] as number) - goal;
  const jerk = (state[1] as number) + offset * damping;
  state[0] = decay * (offset + jerk * delta) + goal;
  state[1] = decay * ((state[1] as number) - jerk * damping * delta);
  const parent = rig.parents[pelvis] as number;
  W[TMP] = 0;
  W[TMP + 1] = state[0] as number;
  W[TMP + 2] = 0;
  if (parent >= 0) {
    // Model offset into the parent's local frame: conj(R) · v / s.
    W[TMP + 4] = -(modelR[parent * 4] as number);
    W[TMP + 5] = -(modelR[parent * 4 + 1] as number);
    W[TMP + 6] = -(modelR[parent * 4 + 2] as number);
    W[TMP + 7] = modelR[parent * 4 + 3] as number;
    quatRotateVector(W, TMP, W, TMP + 4, W, TMP);
    for (let i = 0; i < 3; i++)
      W[TMP + i] = (W[TMP + i] as number) / (modelS[parent * 3 + i] as number);
  }
  for (let i = 0; i < 3; i++)
    rig.output.t[pelvis * 3 + i] =
      (rig.output.t[pelvis * 3 + i] as number) + (W[TMP + i] as number);
}

/** Clear placement-owned limb requests and history; the pelvis spring decays on its own. */
export function releaseFeet(rig: FeetRig): void {
  for (const foot of rig.feet) if (foot.limb >= 0) rig.limbState[foot.limb * LIMB_LANES] = 0;
  rig.feetState.fill(0);
}

/** Foot → limb index and the end joint's reference height above the model ground. */
export function compileFeet(
  feet: readonly { readonly name: string; readonly limb: string }[],
  limbs: readonly CompiledLimb[],
  parents: Int32Array,
  reference: Pose,
): CompiledFoot[] {
  if (feet.length === 0) return [];
  const n = parents.length;
  const r = new Float64Array(n * 4);
  const t = new Float64Array(n * 3);
  modelTransforms(parents, reference, r, t, new Float64Array(n * 3));
  return feet.map((foot) => {
    const limb = limbs.findIndex((entry) => entry.name === foot.limb);
    const end = limb < 0 ? -1 : (limbs[limb] as CompiledLimb).end;
    return { limb, sole: end < 0 ? 0 : (t[end * 3 + 1] as number) };
  });
}

/** Return a displaced pelvis to its animated height when placement is off. */
export function relaxPelvis(
  rig: FeetRig,
  modelR: Float64Array,
  modelS: Float64Array,
  delta: number,
): void {
  W[PELVIS_GOAL] = 0;
  movePelvis(rig, modelR, modelS, delta);
}

/** Placement options as accepted by `Rig.setFootPlacement`. */
export interface FootPlacementLike {
  readonly ground: RigGroundQuery;
  readonly weight?: number;
  readonly maxStep?: number;
  readonly tiltLimit?: number;
  readonly pelvisHalflife?: number;
  readonly lock?: boolean;
  readonly lockHeight?: number;
  readonly lockSpeed?: number;
  readonly releaseDuration?: number;
}

/** Validate and store placement settings; undefined disables placement. */
export function writeFootPlacement(
  rig: FeetRig,
  options: FootPlacementLike | undefined,
): string | undefined {
  const settings = rig.feetSettings;
  if (options === undefined) {
    settings[0] = 0;
    releaseFeet(rig);
    return undefined;
  }
  if (typeof options.ground?.cast !== 'function')
    return 'foot placement needs a ground query with cast(ray, hit)';
  const values = [
    options.weight ?? 1,
    options.maxStep ?? 0.5,
    options.tiltLimit ?? 0.6,
    options.pelvisHalflife ?? 0.08,
    options.lockHeight ?? 0.03,
    options.lockSpeed ?? 0.25,
    options.releaseDuration ?? 0.15,
  ];
  if (!values.every((value) => Number.isFinite(value) && value >= 0))
    return 'foot placement values must be finite and non-negative';
  if (
    (values[0] as number) > 1 ||
    (values[1] as number) <= 0 ||
    (values[2] as number) > Math.PI / 2
  )
    return 'foot placement needs weight in [0, 1], maxStep > 0 and tiltLimit ≤ π/2';
  settings[0] = 1;
  settings[1] = values[0] as number;
  settings[2] = values[1] as number;
  settings[3] = values[2] as number;
  settings[4] = values[3] as number;
  settings[5] = options.lock === false ? 0 : 1;
  settings[6] = values[4] as number;
  settings[7] = values[5] as number;
  settings[8] = values[6] as number;
  return undefined;
}
