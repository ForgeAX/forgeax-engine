// Rig pose stages: base layer, upper layers, one changed-only commit. Every stage
// works on Float64 pose buffers from one per-World scratch sized by the largest rig
// and allocates nothing in steady state.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { Transform } from '@forgeax/engine-scene';
import type { AnimationClip } from '@forgeax/engine-types';
import { animationMaskWeight, type CompiledAnimationMask } from './animation-mask';
import {
  createPose,
  modelRotations,
  type Pose,
  quatConjugateMultiply,
  quatMultiply,
  quatMultiplyConjugate,
  quatNlerp,
  quatNormalize,
  quatScaleAngle,
} from './pose';
import type { RigState } from './rig';
import { loadPlayerMatrix, placeFeet, relaxPelvis } from './rig-feet';
import { JOINT_HELD, JOINT_UNGROUPED } from './rig-groups';
import { applyLimbs, applyLookAt, modelTransforms } from './rig-procedural';
import { applyTransition, startTransition } from './rig-transition';
import { rootMotionPose } from './root-motion';
import { sampleChannelAt } from './sample-channel';

/** One weighted source of the rig evaluation. */
export interface RigSlot {
  readonly clip: AnimationClip;
  readonly clipHandleRaw: number;
  readonly time: number;
  readonly weight: number;
  readonly mask: CompiledAnimationMask | undefined;
  /** 0 is the base layer; k selects `definition.layers[k - 1]`. */
  readonly layer: number;
  /** A graph `add` branch: contributes its delta from time 0 on the base layer. */
  readonly additive: boolean;
}

/** Reports a transform channel whose target is not a rig joint, once per clip and topology. */
export type RigMissingTarget = (slot: RigSlot, channel: number) => void;

interface RigScratch {
  capacity: number;
  /** Accumulator lanes per joint: t3 wT firstQ4 q4 wQ s3 wS (17), as unbound playback. */
  acc: Float64Array;
  src: Pose;
  ref: Pose;
  /** The pose committed two evaluations ago, kept only while a transition starts. */
  before: Pose;
  modelCurrent: Float64Array;
  modelSource: Float64Array;
  modelReference: Float64Array;
  weights: Float64Array;
  readonly sample: number[];
  readonly sampleReference: number[];
  readonly delta: Float64Array;
  /** Sample time cell; see sampleChannelAt. */
  readonly clock: Float64Array;
  readonly referenceClock: Float64Array;
  /** Weight cell for rotation helpers. */
  readonly amount: Float64Array;
  readonly stored: Float32Array;
  readonly pos: number[];
  readonly quat: number[];
  readonly scale: number[];
  readonly partials: readonly { pos?: number[]; quat?: number[]; scale?: number[] }[];
}

const LANES = 17;
const scratchByWorld = new WeakMap<World, RigScratch>();

function rigScratch(world: World, joints: number): RigScratch {
  let scratch = scratchByWorld.get(world);
  if (scratch === undefined) {
    const pos = [0, 0, 0];
    const quat = [0, 0, 0, 1];
    const scale = [1, 1, 1];
    scratch = {
      capacity: -1,
      acc: new Float64Array(0),
      src: createPose(0),
      ref: createPose(0),
      before: createPose(0),
      modelCurrent: new Float64Array(0),
      modelSource: new Float64Array(0),
      modelReference: new Float64Array(0),
      weights: new Float64Array(0),
      sample: [],
      sampleReference: [],
      delta: new Float64Array(8),
      clock: new Float64Array(1),
      referenceClock: new Float64Array(1),
      amount: new Float64Array(1),
      stored: new Float32Array(4),
      pos,
      quat,
      scale,
      partials: [
        {},
        { pos },
        { quat },
        { pos, quat },
        { scale },
        { pos, scale },
        { quat, scale },
        { pos, quat, scale },
      ],
    };
    scratchByWorld.set(world, scratch);
  }
  if (scratch.capacity < joints) {
    const capacity = Math.max(joints, scratch.capacity * 2, 16);
    scratch.capacity = capacity;
    scratch.acc = new Float64Array(capacity * LANES);
    scratch.src = createPose(capacity);
    scratch.ref = createPose(capacity);
    scratch.before = createPose(capacity);
    scratch.modelCurrent = new Float64Array(capacity * 4);
    scratch.modelSource = new Float64Array(capacity * 4);
    scratch.modelReference = new Float64Array(capacity * 4);
    scratch.weights = new Float64Array(capacity);
  }
  return scratch;
}

interface Versioned<T> {
  version: number;
  readonly value: T;
}
interface ChannelJoints extends Versioned<Int32Array> {
  readonly sampling: number;
}
const channelJointsByRig = new WeakMap<RigState, WeakMap<object, ChannelJoints>>();
const maskWeightsByRig = new WeakMap<RigState, WeakMap<object, Versioned<Float32Array>>>();

/**
 * Rig joint per clip channel; -1 for non-TRS channels, channels outside the rig and
 * joints of a held group.
 */
function channelJoints(rig: RigState, slot: RigSlot, missing: RigMissingTarget): Int32Array {
  let byClip = channelJointsByRig.get(rig);
  if (byClip === undefined) {
    byClip = new WeakMap();
    channelJointsByRig.set(rig, byClip);
  }
  const channels = slot.clip.channels;
  const cached = byClip.get(channels);
  if (
    cached !== undefined &&
    cached.version === rig.topologyVersion &&
    cached.sampling === rig.samplingVersion
  )
    return cached.value;
  const joints = new Int32Array(channels.length).fill(-1);
  for (let index = 0; index < channels.length; index++) {
    const channel = channels[index];
    if (
      channel === undefined ||
      (channel.property !== 'translation' &&
        channel.property !== 'rotation' &&
        channel.property !== 'scale')
    )
      continue;
    const joint = rig.jointIndex(channel.targetId);
    if (joint < 0) missing(slot, index);
    joints[index] = joint >= 0 && rig.held[joint] === JOINT_HELD ? -1 : joint;
  }
  byClip.set(channels, {
    version: rig.topologyVersion,
    sampling: rig.samplingVersion,
    value: joints,
  });
  return joints;
}

/** Per-joint mask weight, 1 when unmasked. */
function maskWeights(rig: RigState, mask: CompiledAnimationMask): Float32Array {
  let byMask = maskWeightsByRig.get(rig);
  if (byMask === undefined) {
    byMask = new WeakMap();
    maskWeightsByRig.set(rig, byMask);
  }
  const cached = byMask.get(mask);
  if (cached !== undefined && cached.version === rig.topologyVersion) return cached.value;
  const weights = new Float32Array(rig.joints.length);
  for (let joint = 0; joint < weights.length; joint++)
    weights[joint] = animationMaskWeight(mask, rig.targetIds[joint] as string);
  byMask.set(mask, { version: rig.topologyVersion, value: weights });
  return weights;
}

function sampleInto(
  slot: RigSlot,
  channel: number,
  clock: Float64Array,
  rootTargetId: string | undefined,
  out: number[],
): number[] | undefined {
  const source = slot.clip.channels[channel];
  if (source === undefined || source.property === 'property' || source.property === 'weights')
    return undefined;
  if (
    rootTargetId !== undefined &&
    source.targetId === rootTargetId &&
    (source.property === 'translation' || source.property === 'rotation')
  )
    return rootMotionPose(slot.clip, source.targetId, source.property);
  return sampleChannelAt(source.sampler, clock, source.property, out);
}

/** Write a slot's full local pose at `time`; joints it does not key take the reference. */
function sampleFullPose(
  rig: RigState,
  slot: RigSlot,
  clock: Float64Array,
  joints: Int32Array,
  rootTargetId: string | undefined,
  out: Pose,
  sample: number[],
): void {
  // The reference holds exactly the rig's joints; scratch may be larger.
  out.t.set(rig.reference.t);
  out.r.set(rig.reference.r);
  out.s.set(rig.reference.s);
  const channels = slot.clip.channels;
  for (let index = 0; index < channels.length; index++) {
    const joint = joints[index] as number;
    if (joint < 0) continue;
    const property = (channels[index] as { property: string }).property;
    const value = sampleInto(slot, index, clock, rootTargetId, sample);
    if (value === undefined) continue;
    if (property === 'translation' && value.length >= 3) {
      out.t[joint * 3] = value[0] as number;
      out.t[joint * 3 + 1] = value[1] as number;
      out.t[joint * 3 + 2] = value[2] as number;
    } else if (property === 'rotation' && value.length >= 4) {
      out.r[joint * 4] = value[0] as number;
      out.r[joint * 4 + 1] = value[1] as number;
      out.r[joint * 4 + 2] = value[2] as number;
      out.r[joint * 4 + 3] = value[3] as number;
    } else if (property === 'scale' && value.length >= 3) {
      out.s[joint * 3] = value[0] as number;
      out.s[joint * 3 + 1] = value[1] as number;
      out.s[joint * 3 + 2] = value[2] as number;
    }
  }
}

/** Apply one local additive channel delta (sample minus reference) at `weight`. */
function applyLocalAdditive(
  pose: Pose,
  joint: number,
  property: string,
  value: number[],
  reference: number[],
  delta: Float64Array,
  amount: Float64Array,
): void {
  // The weight arrives in amount[0] so the call does not box a double.
  const weight = amount[0] as number;
  if (property === 'translation') {
    for (let axis = 0; axis < 3; axis++)
      pose.t[joint * 3 + axis] =
        (pose.t[joint * 3 + axis] as number) +
        weight * ((value[axis] as number) - (reference[axis] as number));
  } else if (property === 'rotation') {
    // delta = sample * conj(reference), pre-multiplied onto the pose (parent space).
    delta[0] = value[0] as number;
    delta[1] = value[1] as number;
    delta[2] = value[2] as number;
    delta[3] = value[3] as number;
    const rx = -(reference[0] as number),
      ry = -(reference[1] as number),
      rz = -(reference[2] as number),
      rw = reference[3] as number;
    const ax = delta[0],
      ay = delta[1],
      az = delta[2],
      aw = delta[3];
    delta[0] = aw * rx + ax * rw + ay * rz - az * ry;
    delta[1] = aw * ry - ax * rz + ay * rw + az * rx;
    delta[2] = aw * rz + ax * ry - ay * rx + az * rw;
    delta[3] = aw * rw - ax * rx - ay * ry - az * rz;
    quatNormalize(delta, 0);
    quatScaleAngle(delta, 0, amount);
    quatMultiply(pose.r, joint * 4, delta, 0, pose.r, joint * 4);
    quatNormalize(pose.r, joint * 4);
  } else {
    for (let axis = 0; axis < 3; axis++) {
      const base = reference[axis] as number;
      const ratio = base === 0 ? 1 : (value[axis] as number) / base;
      pose.s[joint * 3 + axis] = (pose.s[joint * 3 + axis] as number) * (1 + weight * (ratio - 1));
    }
  }
}

function evaluateBase(
  rig: RigState,
  slots: readonly RigSlot[],
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  scratch.acc.fill(0, 0, rig.joints.length * LANES);
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as RigSlot;
    if (slot.layer === 0 && !slot.additive)
      accumulateBaseSlot(rig, slot, rootTargetId, scratch, missing);
  }
  resolveBase(rig, scratch.acc);
  // Graph `add` branches: each clip adds its delta from time 0 at its effective weight.
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as RigSlot;
    if (slot.layer !== 0 || !slot.additive) continue;
    scratch.referenceClock[0] = 0;
    applyChannelAdditive(rig, slot, rootTargetId, scratch, missing);
  }
}

function accumulateBaseSlot(
  rig: RigState,
  slot: RigSlot,
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  const joints = channelJoints(rig, slot, missing);
  const mask = slot.mask === undefined ? undefined : maskWeights(rig, slot.mask);
  const channels = slot.clip.channels;
  for (let index = 0; index < channels.length; index++) {
    const joint = joints[index] as number;
    if (joint < 0) continue;
    const weight = mask === undefined ? slot.weight : slot.weight * (mask[joint] as number);
    if (weight <= 0) continue;
    scratch.clock[0] = slot.time;
    const value = sampleInto(slot, index, scratch.clock, rootTargetId, scratch.sample);
    if (value === undefined) continue;
    const property = (channels[index] as { property: string }).property;
    const o = joint * LANES;
    if (property === 'translation' && value.length >= 3)
      accumulateVector(scratch.acc, o, value, weight);
    else if (property === 'rotation' && value.length >= 4)
      accumulateRotation(scratch.acc, o, value, weight);
    else if (property === 'scale' && value.length >= 3)
      accumulateVector(scratch.acc, o + 13, value, weight);
  }
}

/** Lanes o..o+2 take the weighted vector, o+3 the weight. */
function accumulateVector(
  acc: Float64Array,
  o: number,
  value: ArrayLike<number>,
  weight: number,
): void {
  acc[o] = (acc[o] as number) + weight * (value[0] as number);
  acc[o + 1] = (acc[o + 1] as number) + weight * (value[1] as number);
  acc[o + 2] = (acc[o + 2] as number) + weight * (value[2] as number);
  acc[o + 3] = (acc[o + 3] as number) + weight;
}

/** The first rotation fixes the hemisphere, as unbound playback does. */
function accumulateRotation(
  acc: Float64Array,
  o: number,
  value: ArrayLike<number>,
  weight: number,
): void {
  let signed = weight;
  if ((acc[o + 12] as number) === 0) {
    acc[o + 4] = value[0] as number;
    acc[o + 5] = value[1] as number;
    acc[o + 6] = value[2] as number;
    acc[o + 7] = value[3] as number;
  } else if (
    (acc[o + 4] as number) * (value[0] as number) +
      (acc[o + 5] as number) * (value[1] as number) +
      (acc[o + 6] as number) * (value[2] as number) +
      (acc[o + 7] as number) * (value[3] as number) <
    0
  )
    signed = -weight;
  acc[o + 8] = (acc[o + 8] as number) + signed * (value[0] as number);
  acc[o + 9] = (acc[o + 9] as number) + signed * (value[1] as number);
  acc[o + 10] = (acc[o + 10] as number) + signed * (value[2] as number);
  acc[o + 11] = (acc[o + 11] as number) + signed * (value[3] as number);
  acc[o + 12] = (acc[o + 12] as number) + weight;
}

/** Normalize the base accumulator; joints no slot reached take the reference pose. */
function resolveBase(rig: RigState, acc: Float64Array): void {
  const pose = rig.output;
  const reference = rig.reference;
  for (let joint = 0; joint < rig.joints.length; joint++) {
    const o = joint * LANES;
    const wT = acc[o + 3] as number;
    const wS = acc[o + 16] as number;
    for (let axis = 0; axis < 3; axis++) {
      pose.t[joint * 3 + axis] =
        wT > 0 ? (acc[o + axis] as number) / wT : (reference.t[joint * 3 + axis] as number);
      pose.s[joint * 3 + axis] =
        wS > 0 ? (acc[o + 13 + axis] as number) / wS : (reference.s[joint * 3 + axis] as number);
    }
    const wQ = acc[o + 12] as number;
    if (wQ > 0) {
      // Divide before normalizing, as unbound playback does, so Float32 results match.
      for (let axis = 0; axis < 4; axis++)
        pose.r[joint * 4 + axis] = (acc[o + 8 + axis] as number) / wQ;
      quatNormalize(pose.r, joint * 4);
    } else
      for (let axis = 0; axis < 4; axis++)
        pose.r[joint * 4 + axis] = reference.r[joint * 4 + axis] as number;
  }
}

/** Reads the reference time from `scratch.referenceClock`. */
function applyChannelAdditive(
  rig: RigState,
  slot: RigSlot,
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  const joints = channelJoints(rig, slot, missing);
  const mask = slot.mask === undefined ? undefined : maskWeights(rig, slot.mask);
  const channels = slot.clip.channels;
  for (let index = 0; index < channels.length; index++) {
    const joint = joints[index] as number;
    if (joint < 0) continue;
    const weight = mask === undefined ? slot.weight : slot.weight * (mask[joint] as number);
    if (weight <= 0) continue;
    scratch.clock[0] = slot.time;
    const value = sampleInto(slot, index, scratch.clock, rootTargetId, scratch.sample);
    const reference = sampleInto(
      slot,
      index,
      scratch.referenceClock,
      rootTargetId,
      scratch.sampleReference,
    );
    if (value === undefined || reference === undefined) continue;
    scratch.amount[0] = weight;
    applyLocalAdditive(
      rig.output,
      joint,
      (channels[index] as { property: string }).property,
      value,
      reference,
      scratch.delta,
      scratch.amount,
    );
  }
}

/** Rebuild local rotations from model rotations, parent first. */
function localFromModel(parents: Int32Array, model: Float64Array, local: Float64Array): void {
  for (let joint = 0; joint < parents.length; joint++) {
    const parent = parents[joint] as number;
    const o = joint * 4;
    if (parent < 0) {
      local[o] = model[o] as number;
      local[o + 1] = model[o + 1] as number;
      local[o + 2] = model[o + 2] as number;
      local[o + 3] = model[o + 3] as number;
    } else quatConjugateMultiply(local, o, model, parent * 4, model, o);
    quatNormalize(local, o);
  }
}

function evaluateLayer(
  rig: RigState,
  layer: number,
  slots: readonly RigSlot[],
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  const definition = rig.definition.layers?.[layer - 1];
  if (definition === undefined || !layerActive(slots, layer)) return;
  const model = definition.space === 'model';
  const referenceTime = definition.referenceTime ?? 0;
  if (definition.mode === 'override') {
    overrideLayer(rig, layer, model, slots, rootTargetId, scratch, missing);
    return;
  }
  if (model) {
    scratch.referenceClock[0] = referenceTime;
    modelAdditiveLayer(rig, layer, slots, rootTargetId, scratch, missing);
    return;
  }
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as RigSlot;
    if (slot.layer !== layer) continue;
    scratch.referenceClock[0] = referenceTime;
    applyChannelAdditive(rig, slot, rootTargetId, scratch, missing);
  }
}

function layerActive(slots: readonly RigSlot[], layer: number): boolean {
  for (let s = 0; s < slots.length; s++) if ((slots[s] as RigSlot).layer === layer) return true;
  return false;
}

/**
 * Additive in character space: rotations compose in model space, then convert back.
 * The layer's reference time arrives in scratch.referenceClock.
 */
function modelAdditiveLayer(
  rig: RigState,
  layer: number,
  slots: readonly RigSlot[],
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  const pose = rig.output;
  modelRotations(rig.parents, pose.r, scratch.modelCurrent);
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as RigSlot;
    if (slot.layer !== layer) continue;
    const joints = channelJoints(rig, slot, missing);
    const mask = slot.mask === undefined ? undefined : maskWeights(rig, slot.mask);
    scratch.clock[0] = slot.time;
    sampleFullPose(rig, slot, scratch.clock, joints, rootTargetId, scratch.src, scratch.sample);
    sampleFullPose(
      rig,
      slot,
      scratch.referenceClock,
      joints,
      rootTargetId,
      scratch.ref,
      scratch.sample,
    );
    modelRotations(rig.parents, scratch.src.r, scratch.modelSource);
    modelRotations(rig.parents, scratch.ref.r, scratch.modelReference);
    for (let joint = 0; joint < rig.joints.length; joint++) {
      const weight = mask === undefined ? slot.weight : slot.weight * (mask[joint] as number);
      if (weight > 0) {
        scratch.amount[0] = weight;
        addModelJoint(pose, joint, scratch);
      }
    }
  }
  localFromModel(rig.parents, scratch.modelCurrent, pose.r);
}

/** Adds one joint's model-space delta at the weight in scratch.amount[0]. */
function addModelJoint(pose: Pose, joint: number, scratch: RigScratch): void {
  const weight = scratch.amount[0] as number;
  for (let axis = 0; axis < 3; axis++) {
    const i = joint * 3 + axis;
    pose.t[i] =
      (pose.t[i] as number) +
      weight * ((scratch.src.t[i] as number) - (scratch.ref.t[i] as number));
    const base = scratch.ref.s[i] as number;
    const ratio = base === 0 ? 1 : (scratch.src.s[i] as number) / base;
    pose.s[i] = (pose.s[i] as number) * (1 + weight * (ratio - 1));
  }
  const delta = scratch.delta;
  quatMultiplyConjugate(
    delta,
    0,
    scratch.modelSource,
    joint * 4,
    scratch.modelReference,
    joint * 4,
  );
  quatNormalize(delta, 0);
  quatScaleAngle(delta, 0, scratch.amount);
  quatMultiply(scratch.modelCurrent, joint * 4, delta, 0, scratch.modelCurrent, joint * 4);
}

/** Override: blend toward the weighted average of the layer's full poses. */
function overrideLayer(
  rig: RigState,
  layer: number,
  model: boolean,
  slots: readonly RigSlot[],
  rootTargetId: string | undefined,
  scratch: RigScratch,
  missing: RigMissingTarget,
): void {
  const n = rig.joints.length;
  scratch.acc.fill(0, 0, n * LANES);
  scratch.weights.fill(0, 0, n);
  if (model) modelRotations(rig.parents, rig.output.r, scratch.modelCurrent);
  const hemisphere = model ? scratch.modelCurrent : rig.output.r;
  for (let s = 0; s < slots.length; s++) {
    const slot = slots[s] as RigSlot;
    if (slot.layer !== layer) continue;
    const joints = channelJoints(rig, slot, missing);
    scratch.clock[0] = slot.time;
    sampleFullPose(rig, slot, scratch.clock, joints, rootTargetId, scratch.src, scratch.sample);
    if (model) modelRotations(rig.parents, scratch.src.r, scratch.modelSource);
    accumulateOverrideSlot(
      rig,
      slot,
      model ? scratch.modelSource : scratch.src.r,
      hemisphere,
      scratch,
    );
  }
  applyOverride(rig, hemisphere, scratch);
  if (model) localFromModel(rig.parents, scratch.modelCurrent, rig.output.r);
}

function accumulateOverrideSlot(
  rig: RigState,
  slot: RigSlot,
  rotations: Float64Array,
  hemisphere: Float64Array,
  scratch: RigScratch,
): void {
  const acc = scratch.acc;
  const total = scratch.weights;
  const mask = slot.mask === undefined ? undefined : maskWeights(rig, slot.mask);
  for (let joint = 0; joint < rig.joints.length; joint++) {
    const weight = mask === undefined ? slot.weight : slot.weight * (mask[joint] as number);
    if (weight <= 0) continue;
    const o = joint * LANES;
    for (let axis = 0; axis < 3; axis++) {
      acc[o + axis] =
        (acc[o + axis] as number) + weight * (scratch.src.t[joint * 3 + axis] as number);
      acc[o + 13 + axis] =
        (acc[o + 13 + axis] as number) + weight * (scratch.src.s[joint * 3 + axis] as number);
    }
    const q = joint * 4;
    const signed =
      (hemisphere[q] as number) * (rotations[q] as number) +
        (hemisphere[q + 1] as number) * (rotations[q + 1] as number) +
        (hemisphere[q + 2] as number) * (rotations[q + 2] as number) +
        (hemisphere[q + 3] as number) * (rotations[q + 3] as number) <
      0
        ? -weight
        : weight;
    for (let axis = 0; axis < 4; axis++)
      acc[o + 8 + axis] = (acc[o + 8 + axis] as number) + signed * (rotations[q + axis] as number);
    total[joint] = (total[joint] as number) + weight;
  }
}

/** alpha = min(1, Σw·m); value = the weighted average of the layer's poses. */
function applyOverride(rig: RigState, hemisphere: Float64Array, scratch: RigScratch): void {
  const pose = rig.output;
  const acc = scratch.acc;
  for (let joint = 0; joint < rig.joints.length; joint++) {
    const weight = scratch.weights[joint] as number;
    if (!(weight > 0)) continue;
    const alpha = weight < 1 ? weight : 1;
    const o = joint * LANES;
    for (let axis = 0; axis < 3; axis++) {
      const t = pose.t[joint * 3 + axis] as number;
      pose.t[joint * 3 + axis] = t + alpha * ((acc[o + axis] as number) / weight - t);
      const sc = pose.s[joint * 3 + axis] as number;
      pose.s[joint * 3 + axis] = sc + alpha * ((acc[o + 13 + axis] as number) / weight - sc);
    }
    quatNormalize(acc, o + 8);
    scratch.amount[0] = alpha;
    quatNlerp(hemisphere, joint * 4, hemisphere, joint * 4, acc, o + 8, scratch.amount);
  }
}

/**
 * Evaluate the rig's stages into a fresh `rig.output`; the last committed pose
 * moves to `rig.previous`. `delta` is this step's length in seconds.
 */
export function evaluateRigPose(
  world: World,
  rig: RigState,
  slots: readonly RigSlot[],
  rootTargetId: string | undefined,
  missing: RigMissingTarget,
  delta: number,
): void {
  const n = rig.joints.length;
  const scratch = rigScratch(world, n);
  const transition = rig.transitionState;
  const starting = transition.pending >= 0;
  // Rotate buffers: the oldest pose becomes the output being evaluated.
  const last = rig.output;
  if (starting) copyPoseRange(scratch.before, rig.previous, n);
  rig.output = rig.previous;
  rig.previous = last;

  evaluateBase(rig, slots, rootTargetId, scratch, missing);
  // AnimationLod tier 3 keeps the base layer only.
  const tier = rig.lodTier;
  const layers = tier >= 3 ? 0 : (rig.definition.layers?.length ?? 0);
  for (let layer = 1; layer <= layers; layer++)
    evaluateLayer(rig, layer, slots, rootTargetId, scratch, missing);
  if (rig.groups.length > 0) holdGroups(rig);

  if (starting) {
    const root = rootTargetId === undefined ? -1 : rig.jointIndex(rootTargetId);
    // The curve's origin is the last committed step, so this step is already `delta`
    // along it: position and velocity continue without a one-step stall.
    if (transition.pending > 0) {
      startTransition(transition, rig.output, last, scratch.before, n, root, scratch.delta);
      transition.elapsed = delta;
    } else transition.elapsed = -1;
    transition.pending = -1;
  }
  if (transition.elapsed >= 0) {
    if (applyTransition(transition, rig.output, n, scratch.delta)) transition.elapsed += delta;
    else transition.elapsed = -1;
  }
  transition.lastDelta = delta;
  // Stage 4. The layer scratch is free here: model rotations reuse `modelCurrent`,
  // model translations and scales reuse the reference-sample pose.
  const modelR = scratch.modelCurrent;
  const modelT = scratch.ref.t;
  const modelS = scratch.ref.s;
  if (tier >= 3) return;
  if (tier < 2) {
    applyLookAt(rig, modelR, modelT, modelS, delta);
    applyFeet(world, rig, modelR, modelT, modelS, delta);
  }
  applyLimbs(rig, modelR, modelT, modelS);
}

/** Stage 4b: foot placement writes the feet's limb requests and moves the pelvis. */
function applyFeet(
  world: World,
  rig: RigState,
  modelR: Float64Array,
  modelT: Float64Array,
  modelS: Float64Array,
  delta: number,
): void {
  if (rig.feet.length === 0) return;
  const placing = (rig.feetSettings[0] as number) > 0 && rig.ground !== undefined;
  if (!placing && (rig.pelvisState[0] as number) === 0) return;
  modelTransforms(rig.parents, rig.output, modelR, modelT, modelS);
  if (!placing) {
    relaxPelvis(rig, modelR, modelS, delta);
    return;
  }
  if (!loadPlayerMatrix(world, rig.player)) return;
  placeFeet(rig, rig.ground as NonNullable<RigState['ground']>, modelR, modelT, modelS, delta);
}

/**
 * Group joints after the layers: an enabled group records its animated pose, a held
 * group replays the last one recorded. Transitions and stage 4 then apply as usual,
 * so procedural offsets never accumulate on a held joint.
 */
function holdGroups(rig: RigState): void {
  const pose = rig.output;
  const animated = rig.animated;
  for (let joint = 0; joint < rig.held.length; joint++) {
    const state = rig.held[joint] as number;
    if (state === JOINT_UNGROUPED) continue;
    const from = state === JOINT_HELD ? animated : pose;
    const to = state === JOINT_HELD ? pose : animated;
    for (let axis = 0; axis < 3; axis++) {
      to.t[joint * 3 + axis] = from.t[joint * 3 + axis] as number;
      to.s[joint * 3 + axis] = from.s[joint * 3 + axis] as number;
    }
    for (let axis = 0; axis < 4; axis++)
      to.r[joint * 4 + axis] = from.r[joint * 4 + axis] as number;
  }
}

function copyPoseRange(target: Pose, source: Pose, joints: number): void {
  for (let i = 0; i < joints * 3; i++) {
    target.t[i] = source.t[i] as number;
    target.s[i] = source.s[i] as number;
  }
  for (let i = 0; i < joints * 4; i++) target.r[i] = source.r[i] as number;
}

function changed(
  world: World,
  entity: EntityHandle,
  field: 'pos' | 'quat' | 'scale',
  values: number[],
  stored: Float32Array,
): boolean {
  if (world[worldRead].copyArray(entity, Transform, field, stored) !== values.length) return true;
  for (let index = 0; index < values.length; index++) {
    const value = values[index] as number;
    if (Number.isNaN(value) || !Object.is(stored[index], Math.fround(value))) return true;
  }
  return false;
}

/** Commit `rig.output` to joint Transforms, writing only fields that differ after Float32 rounding. */
export function commitRigPose(world: World, rig: RigState): number {
  const scratch = rigScratch(world, rig.joints.length);
  const { pos, quat, scale, stored } = scratch;
  const pose = rig.output;
  let writes = 0;
  for (let joint = 0; joint < rig.joints.length; joint++) {
    const entity = rig.joints[joint] as EntityHandle;
    pos[0] = pose.t[joint * 3] as number;
    pos[1] = pose.t[joint * 3 + 1] as number;
    pos[2] = pose.t[joint * 3 + 2] as number;
    quat[0] = pose.r[joint * 4] as number;
    quat[1] = pose.r[joint * 4 + 1] as number;
    quat[2] = pose.r[joint * 4 + 2] as number;
    quat[3] = pose.r[joint * 4 + 3] as number;
    scale[0] = pose.s[joint * 3] as number;
    scale[1] = pose.s[joint * 3 + 1] as number;
    scale[2] = pose.s[joint * 3 + 2] as number;
    let fields = 0;
    if (changed(world, entity, 'pos', pos, stored)) fields |= 1;
    if (changed(world, entity, 'quat', quat, stored)) fields |= 2;
    if (changed(world, entity, 'scale', scale, stored)) fields |= 4;
    if (fields === 0) continue;
    world.set(entity, Transform as never, scratch.partials[fields] as never);
    writes += 1;
  }
  return writes;
}
