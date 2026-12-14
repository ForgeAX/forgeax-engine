// A rig is the compiled, parent-first joint list of one AnimationPlayer with the
// reference pose captured at binding. It is derived runtime state: World keeps the
// player's clocks and weights, and joint Transform rows stay the pose authority
// that the rig's single commit writes once per evaluation.

import { ENTITY_NULL_RAW, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { ChildOf, Name, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, err, ok, type Result } from '@forgeax/engine-types';
import { AnimationPlayer } from './animation-player';
import { AnimationTargetId, AnimationTargets } from './animation-target';
import { AnimationBindingError } from './errors';
import { copyPose, createPose, type Pose, readPoseJoint } from './pose';
import { playOnRig, type RigPlayOptions, type RigStopOptions, stopOnRig } from './rig-control';
import {
  type CompiledFoot,
  compileFeet,
  FEET_SETTING_LANES,
  FOOT_LANES,
  type FootPlacementLike,
  type RigGroundQuery,
  releaseFeet,
  writeFootPlacement,
} from './rig-feet';
import {
  type CompiledGroup,
  compileGroups,
  groupsProblem,
  markHeld,
  type RigGroupDefinition,
} from './rig-groups';
import {
  type CompiledLimb,
  type CompiledLookAt,
  compileLimbs,
  compileLookAt,
  isAncestorLine,
  LIMB_LANES,
  LOOK_LANES,
  limbsProblem,
  lookAtProblem,
  writeLimbTarget,
  writeLookAtTarget,
} from './rig-procedural';
import { createRigTransition, type RigTransition } from './rig-transition';
import { isAnimationTargetId } from './target-id';

/** One upper layer. Slot `i` with `AnimationPlayer.layers[i] = k` belongs to `layers[k - 1]`. */
export interface RigLayerDefinition {
  readonly name: string;
  /** `override` blends toward its pose by weight and mask; `additive` adds its delta. */
  readonly mode: 'override' | 'additive';
  /** `model` composes rotations in character space; `local` in each joint's parent space. */
  readonly space: 'local' | 'model';
  /** Additive layers: source time whose pose is the zero delta. Default 0. */
  readonly referenceTime?: number;
}

/** A named attachment point: an entity parented to `joint` at a fixed local offset. */
export interface RigSocketDefinition {
  readonly name: string;
  /** AnimationTargetId of the joint. */
  readonly joint: string;
  readonly translation?: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number, number];
  readonly scale?: readonly [number, number, number];
}

/** A two-bone limb: upper → lower → end must be consecutive rig joints. */
export interface RigLimbDefinition {
  readonly name: string;
  /** AnimationTargetId values of the three joints. */
  readonly upper: string;
  readonly lower: string;
  readonly end: string;
  /**
   * Bend axis in the upper joint's local frame, used only when the reference pose
   * is straight. The middle joint bends toward `direction × hingeAxis`.
   */
  readonly hingeAxis?: readonly [number, number, number];
}

/** Gaze for an ancestor line of joints, root-most first (e.g. spine, neck, head). */
export interface RigLookAtDefinition {
  /** Weights share the turn: each joint takes its fraction, the last reaches the full turn. */
  readonly chain: readonly { readonly joint: string; readonly weight: number }[];
  /** The character's forward and up in rig model space; the reference head faces `forward`. */
  readonly forward: readonly [number, number, number];
  readonly up?: readonly [number, number, number];
  /** Radians in [0, π/2]. Targets are clamped to the cone; targets behind release the gaze. */
  readonly yawLimit: number;
  readonly pitchLimit: number;
  /** Spring halflife in seconds. Default 0.1. */
  readonly halflife?: number;
  /** Maximum angular speed in radians per second. Default 2π. */
  readonly rate?: number;
}

/** A foot: a declared limb whose end joint is the ankle. */
export interface RigFootDefinition {
  readonly name: string;
  /** Name of a declared limb. */
  readonly limb: string;
}

/** Foot placement options for {@link Rig.setFootPlacement}. */
export interface RigFootPlacement extends FootPlacementLike {
  /** World-space ground ray, e.g. `physicsGroundQuery(world)`. */
  readonly ground: RigGroundQuery;
  /** [0, 1]. Default 1. */
  readonly weight?: number;
  /** Ground search above and below the animated foot, metres in model space. Default 0.5. */
  readonly maxStep?: number;
  /** Largest foot tilt toward the ground normal, radians. Default 0.6. */
  readonly tiltLimit?: number;
  /** Pelvis spring halflife in seconds. Default 0.08. */
  readonly pelvisHalflife?: number;
  /** Hold planted feet at their world position. Default true. */
  readonly lock?: boolean;
  /** A foot lifted at most this far above its flat-ground height can plant. Default 0.03. */
  readonly lockHeight?: number;
  /** World speed below which a low foot plants, m/s. Default 0.25. */
  readonly lockSpeed?: number;
  /** Transition length when a lock releases. Default 0.15 s. */
  readonly releaseDuration?: number;
}

/** A limb request in rig model space (the player's local space). */
export interface RigLimbTarget {
  readonly position: readonly [number, number, number];
  /** [0, 1]. Default 1. */
  readonly weight?: number;
  /** The middle joint bends toward this point instead of the cached hinge. */
  readonly pole?: readonly [number, number, number];
  /** End joint rotation in rig model space; without it the end keeps its local rotation. */
  readonly rotation?: readonly [number, number, number, number];
}

/** A gaze request in rig model space. */
export interface RigLookAtTarget {
  readonly position: readonly [number, number, number];
  /** [0, 1]. Default 1. */
  readonly weight?: number;
}

/**
 * Plain JSON rig configuration keyed by stable AnimationTargetId values.
 * Store it in ordinary plugin configuration; binding takes a detached snapshot.
 */
export interface RigDefinition {
  /** Upper layers in evaluation order. Unlayered slots form the base layer. */
  readonly layers?: readonly RigLayerDefinition[];
  readonly sockets?: readonly RigSocketDefinition[];
  readonly limbs?: readonly RigLimbDefinition[];
  readonly lookAt?: RigLookAtDefinition;
  /**
   * Feet for placement. The reference pose stands on the model ground plane (y = 0
   * in the player's space): each ankle's reference height is its height above flat ground.
   */
  readonly feet?: readonly RigFootDefinition[];
  /** Joint lowered so the lower foot can reach; usually the hips. */
  readonly pelvis?: string;
  /** Joint subtrees that `setGroupEnabled` can stop sampling. */
  readonly groups?: readonly RigGroupDefinition[];
}

/** Read-only view of a bound rig. Arrays change only when the player's targets change. */
export interface Rig {
  readonly player: EntityHandle;
  readonly definition: RigDefinition;
  /** Joint entities in parent-first order. */
  readonly joints: readonly EntityHandle[];
  readonly targetIds: readonly string[];
  /** Parent joint index per joint, -1 at a rig root. */
  readonly parents: Int32Array;
  /** Local reference pose captured when each joint was first bound. */
  readonly reference: Pose;
  /** The last pose the rig committed. */
  readonly output: Pose;
  /** Joint index for a target ID, or -1. */
  jointIndex(targetId: string): number;
  /**
   * Inertialize the next evaluation over `seconds`: the pose continues from the
   * last committed pose and its velocity, then settles on whatever the player
   * evaluates. A new request mid-transition starts from the current output.
   */
  transition(seconds: number): void;
  /**
   * Make `clip` the only source of a layer ('base' or a declared layer name) and
   * inertialize the change. Returns ok(false) while a higher-priority action plays
   * on that layer. Writes the player's slot columns; direct playback only.
   */
  play(
    layer: string | undefined,
    clip: AssetHandle<'animation-clip'>,
    options?: RigPlayOptions,
  ): Result<boolean, AnimationBindingError<'animation-rig-invalid'>>;
  /**
   * Solve a declared limb toward `target` after transitions, every evaluation until
   * cleared with undefined. Two-bone closed form; bone lengths are kept.
   */
  setLimbTarget(
    name: string,
    target: RigLimbTarget | undefined,
  ): Result<undefined, AnimationBindingError<'animation-rig-invalid'>>;
  /** Turn the LookAt chain toward `target`; undefined returns the gaze at the same bounded rate. */
  setLookAtTarget(
    target: RigLookAtTarget | undefined,
  ): Result<undefined, AnimationBindingError<'animation-rig-invalid'>>;
  /**
   * Place the declared feet on the ground every evaluation, or stop with undefined.
   * Placement drives the feet's limbs; their own limb targets are replaced while on.
   */
  setFootPlacement(
    options: RigFootPlacement | undefined,
  ): Result<undefined, AnimationBindingError<'animation-rig-invalid'>>;
  /** The socket entity of that name, or undefined. Parent attachments to it. */
  socket(name: string): EntityHandle | undefined;
  /**
   * Stop (false) or resume (true) sampling a declared group. A stopped group holds
   * its last pose; procedural stages still apply to it. All groups start enabled.
   */
  setGroupEnabled(
    name: string,
    enabled: boolean,
  ): Result<undefined, AnimationBindingError<'animation-rig-invalid'>>;
  /** Joints the stages sample this step: the rig's joints minus held groups. */
  readonly sampledJoints: number;
  /** Remove a layer's slots, release its priority and inertialize the change. */
  stop(
    layer: string | undefined,
    options?: RigStopOptions,
  ): Result<undefined, AnimationBindingError<'animation-rig-invalid'>>;
  /** Stop rig evaluation; the player returns to unbound playback. Idempotent. */
  dispose(): void;
}

/** @internal Mutable rig state owned by the evaluation stages. */
export interface RigState extends Rig {
  joints: EntityHandle[];
  targetIds: string[];
  parents: Int32Array;
  reference: Pose;
  output: Pose;
  /** The pose committed one evaluation before `output`. */
  previous: Pose;
  transitionState: RigTransition;
  /** Priority of the action playing on each layer (index 0 = base); -Infinity when idle. */
  readonly layerPriority: Float64Array;
  /** Identity of the target map this topology was derived from. */
  topologyKey: object | undefined;
  /** Bumped on every topology refresh; caches keyed by it drop stale entries. */
  topologyVersion: number;
  disposed: boolean;
  readonly indexByTargetId: Map<string, number>;
  readonly referenceById: Map<string, Float64Array>;
  readonly sockets: Map<string, EntityHandle>;
  limbs: CompiledLimb[];
  readonly limbState: Float64Array;
  look: CompiledLookAt | undefined;
  readonly lookState: Float64Array;
  feet: CompiledFoot[];
  readonly feetState: Float64Array;
  pelvis: number;
  readonly pelvisState: Float64Array;
  readonly feetSettings: Float64Array;
  ground: RigGroundQuery | undefined;
  groups: CompiledGroup[];
  readonly disabledGroups: Set<string>;
  /** Group state per joint: JOINT_UNGROUPED, JOINT_HELD or JOINT_RECORDED. */
  held: Uint8Array;
  /** Last animated pose of group joints, before transitions and stage 4. */
  animated: Pose;
  heldCount: number;
  /** Bumped when the held set changes; channel caches key on it. */
  samplingVersion: number;
  /** `AnimationLod` tier the stages run at (0 = full detail). */
  lodTier: number;
  /** Seconds since the last evaluation; the next one advances its stages by this. */
  lodElapsed: number;
  /** Frames counted for the staggered evaluation rate. */
  lodPhase: number;
}

const rigsByWorld = new WeakMap<World, Map<number, RigState>>();

/** The live rig bound to a player, if any. */
export function getRig(world: World, player: EntityHandle): Rig | undefined {
  return rigState(world, player);
}

/** @internal */
export function rigState(world: World, player: EntityHandle): RigState | undefined {
  const rigs = rigsByWorld.get(world);
  const rig = rigs?.get(player as number);
  if (rig === undefined) return undefined;
  if (!world.hasComponent(player, AnimationPlayer)) {
    rigs?.delete(player as number);
    rig.disposed = true;
    return undefined;
  }
  return rig;
}

function invalid(
  reason: string,
  extra: { readonly entity?: number; readonly targetId?: string } = {},
): AnimationBindingError<'animation-rig-invalid'> {
  return new AnimationBindingError('animation-rig-invalid', { reason, ...extra });
}

function snapshotDefinition(
  definition: RigDefinition,
): Result<RigDefinition, AnimationBindingError<'animation-rig-invalid'>> {
  const source = definition.layers ?? [];
  if (source.length > 254) return err(invalid('a rig declares at most 254 upper layers'));
  const names = new Set<string>();
  const layers: RigLayerDefinition[] = [];
  for (const layer of source) {
    const reason = layerProblem(layer, names);
    if (reason !== undefined) return err(invalid(reason));
    names.add(layer.name);
    const referenceTime = layer.referenceTime ?? 0;
    layers.push(
      Object.freeze({ name: layer.name, mode: layer.mode, space: layer.space, referenceTime }),
    );
  }
  const sockets = snapshotSockets(definition.sockets ?? []);
  if (!sockets.ok) return sockets;
  const procedural =
    limbsProblem(definition.limbs ?? []) ??
    (definition.lookAt === undefined ? undefined : lookAtProblem(definition.lookAt)) ??
    feetProblem(definition) ??
    groupsProblem(definition.groups ?? []);
  if (procedural !== undefined) return err(invalid(procedural));
  return ok(
    Object.freeze({
      layers: Object.freeze(layers),
      sockets: sockets.value,
      limbs: Object.freeze((definition.limbs ?? []).map((limb) => Object.freeze({ ...limb }))),
      ...(definition.lookAt === undefined
        ? {}
        : {
            lookAt: Object.freeze({
              ...definition.lookAt,
              chain: Object.freeze([...definition.lookAt.chain]),
            }),
          }),
      feet: Object.freeze((definition.feet ?? []).map((foot) => Object.freeze({ ...foot }))),
      ...(definition.pelvis === undefined ? {} : { pelvis: definition.pelvis }),
      groups: Object.freeze(
        (definition.groups ?? []).map((group) =>
          Object.freeze({
            name: group.name,
            roots: Object.freeze([...group.roots]),
            ...(group.heldFromTier === undefined ? {} : { heldFromTier: group.heldFromTier }),
          }),
        ),
      ),
    }),
  );
}

function snapshotSockets(
  source: readonly RigSocketDefinition[],
): Result<readonly RigSocketDefinition[], AnimationBindingError<'animation-rig-invalid'>> {
  const socketNames = new Set<string>();
  const sockets: RigSocketDefinition[] = [];
  for (const socket of source) {
    if (typeof socket.name !== 'string' || socket.name.length === 0 || socketNames.has(socket.name))
      return err(
        invalid(`socket names must be unique non-empty strings: '${String(socket.name)}'`),
      );
    socketNames.add(socket.name);
    const numbers = [
      ...(socket.translation ?? []),
      ...(socket.rotation ?? []),
      ...(socket.scale ?? []),
    ];
    if (!numbers.every(Number.isFinite))
      return err(invalid(`socket '${socket.name}' offset must be finite`));
    sockets.push(Object.freeze({ ...socket }));
  }
  return ok(Object.freeze(sockets));
}

function spawnSockets(
  world: World,
  rig: RigState,
): Result<undefined, AnimationBindingError<'animation-rig-invalid'>> {
  for (const socket of rig.definition.sockets ?? []) {
    const joint = rig.jointIndex(socket.joint);
    if (joint < 0)
      return err(
        invalid(`socket '${socket.name}' names a joint outside the rig`, {
          targetId: socket.joint,
        }),
      );
    const spawned = world.spawn(
      {
        component: Transform,
        data: {
          pos: [...(socket.translation ?? [0, 0, 0])],
          quat: [...(socket.rotation ?? [0, 0, 0, 1])],
          scale: [...(socket.scale ?? [1, 1, 1])],
        },
      },
      { component: Name, data: { value: socket.name } },
      { component: ChildOf, data: { parent: rig.joints[joint] as EntityHandle } },
    );
    if (!spawned.ok) return err(invalid(`socket '${socket.name}' could not be spawned`));
    rig.sockets.set(socket.name, spawned.value as EntityHandle);
  }
  return ok(undefined);
}

function layerProblem(layer: RigLayerDefinition, names: ReadonlySet<string>): string | undefined {
  if (typeof layer.name !== 'string' || layer.name.length === 0 || names.has(layer.name))
    return `layer names must be unique non-empty strings: '${String(layer.name)}'`;
  if (layer.mode !== 'override' && layer.mode !== 'additive')
    return `layer '${layer.name}' mode must be override or additive`;
  if (layer.space !== 'local' && layer.space !== 'model')
    return `layer '${layer.name}' space must be local or model`;
  const referenceTime = layer.referenceTime ?? 0;
  if (!Number.isFinite(referenceTime) || referenceTime < 0)
    return `layer '${layer.name}' referenceTime must be finite and non-negative`;
  return undefined;
}

/**
 * Compile a rig from the player's bound Transform targets and capture their
 * current local Transforms as the reference pose. Bind before the first
 * evaluation so the reference is the authored rest pose, not an animated frame.
 */
export function bindRig(
  world: World,
  player: EntityHandle,
  definition: RigDefinition = {},
): Result<Rig, AnimationBindingError<'animation-rig-invalid'>> {
  if (!world.hasComponent(player, AnimationPlayer))
    return err(invalid('bind a rig to a live entity carrying AnimationPlayer', { entity: player }));
  const snapshot = snapshotDefinition(definition);
  if (!snapshot.ok) return snapshot;
  let rigs = rigsByWorld.get(world);
  if (rigs === undefined) {
    rigs = new Map();
    rigsByWorld.set(world, rigs);
  }
  if (rigState(world, player) !== undefined)
    return err(invalid('the player already has a rig; dispose it first', { entity: player }));
  const state: RigState = {
    player,
    definition: snapshot.value,
    joints: [],
    targetIds: [],
    parents: new Int32Array(0),
    reference: createPose(0),
    output: createPose(0),
    previous: createPose(0),
    transitionState: createRigTransition(0),
    layerPriority: new Float64Array((snapshot.value.layers?.length ?? 0) + 1).fill(
      Number.NEGATIVE_INFINITY,
    ),
    topologyKey: undefined,
    topologyVersion: 0,
    disposed: false,
    indexByTargetId: new Map(),
    referenceById: new Map(),
    sockets: new Map(),
    limbs: [],
    limbState: new Float64Array((snapshot.value.limbs?.length ?? 0) * LIMB_LANES),
    look: undefined,
    lookState: new Float64Array(LOOK_LANES),
    feet: [],
    feetState: new Float64Array((snapshot.value.feet?.length ?? 0) * FOOT_LANES),
    pelvis: -1,
    pelvisState: new Float64Array(2),
    feetSettings: new Float64Array(FEET_SETTING_LANES),
    ground: undefined,
    groups: [],
    disabledGroups: new Set(),
    held: new Uint8Array(0),
    animated: createPose(0),
    heldCount: 0,
    samplingVersion: 0,
    lodTier: 0,
    lodElapsed: 0,
    // Spread players over the rate's frames so a crowd evaluates evenly.
    lodPhase: (player as unknown as number) & 7,
    get sampledJoints() {
      return state.joints.length - state.heldCount;
    },
    jointIndex: (targetId) => state.indexByTargetId.get(targetId) ?? -1,
    transition: (seconds) => {
      if (!Number.isFinite(seconds) || seconds < 0)
        throw invalid(`transition duration must be finite and non-negative: ${seconds}`);
      state.transitionState.pending = seconds;
    },
    socket: (name) => state.sockets.get(name),
    setGroupEnabled: (name, enabled) => {
      if (!state.groups.some((group) => group.name === name))
        return err(invalid(`undeclared group '${name}'`, { entity: player }));
      if (enabled === !state.disabledGroups.has(name)) return ok(undefined);
      if (enabled) state.disabledGroups.delete(name);
      else state.disabledGroups.add(name);
      state.heldCount = markHeld(state.groups, state.disabledGroups, state.held, state.lodTier);
      state.samplingVersion += 1;
      return ok(undefined);
    },
    setLimbTarget: (name, target) => {
      let index = -1;
      for (let l = 0; l < state.limbs.length && index < 0; l++)
        if ((state.limbs[l] as CompiledLimb).name === name) index = l;
      if (index < 0) return err(invalid(`undeclared limb '${name}'`, { entity: player }));
      const problem = writeLimbTarget(state.limbState, index * LIMB_LANES, target);
      return problem === undefined ? ok(undefined) : err(invalid(problem, { entity: player }));
    },
    setFootPlacement: (options) => {
      if (state.feet.length === 0)
        return err(invalid('the rig declares no feet', { entity: player }));
      const problem = writeFootPlacement(state, options);
      if (problem !== undefined) return err(invalid(problem, { entity: player }));
      state.ground = options?.ground;
      return ok(undefined);
    },
    setLookAtTarget: (target) => {
      if (state.look === undefined)
        return err(invalid('the rig declares no lookAt', { entity: player }));
      const problem = writeLookAtTarget(state.lookState, target);
      return problem === undefined ? ok(undefined) : err(invalid(problem, { entity: player }));
    },
    play: (layer, clip, options = {}) => playOnRig(world, state, layer, clip, options),
    stop: (layer, options = {}) => stopOnRig(world, state, layer, options),
    dispose: () => {
      if (state.disposed) return;
      state.disposed = true;
      const live = rigsByWorld.get(world);
      if (live?.get(player as number) === state) live.delete(player as number);
      // Sockets belong to the rig; ECS despawn rules apply to anything parented to them.
      for (const socket of state.sockets.values()) world.despawn(socket);
      state.sockets.clear();
    },
  };
  const compiled = refreshRigTopology(world, state, undefined);
  if (!compiled.ok) return compiled;
  const unresolved =
    state.limbs.find((limb) => limb.upper < 0)?.name ??
    (state.look !== undefined && state.look.joints.length === 0 ? 'lookAt' : undefined) ??
    (snapshot.value.pelvis !== undefined && state.pelvis < 0 ? 'pelvis' : undefined) ??
    state.groups.find((group) => group.joints.length === 0)?.name;
  if (unresolved !== undefined) {
    state.dispose();
    return err(
      invalid(`'${unresolved}' names joints outside the rig or out of chain order`, {
        entity: player,
      }),
    );
  }
  const socketed = spawnSockets(world, state);
  if (!socketed.ok) {
    state.dispose();
    return socketed;
  }
  rigs.set(player as number, state);
  return ok(state);
}

/**
 * @internal Derive joints, parents and reference pose from the player's current
 * targets. Target IDs seen before keep the reference captured when first bound.
 */
export function refreshRigTopology(
  world: World,
  rig: RigState,
  key: object | undefined,
): Result<undefined, AnimationBindingError<'animation-rig-invalid'>> {
  const targets = world.get(rig.player, AnimationTargets);
  const reader = world[worldRead];
  const members = new Map<number, string>();
  if (targets.ok) {
    for (const raw of targets.value.targets) {
      if (raw === ENTITY_NULL_RAW) continue;
      const entity = raw as EntityHandle;
      if (!world.hasComponent(entity, Transform)) continue;
      const id = world.get(entity, AnimationTargetId);
      if (!id.ok || !isAnimationTargetId(id.value.value)) continue;
      members.set(raw, id.value.value);
    }
  }
  const joints: EntityHandle[] = [];
  const ids: string[] = [];
  const parents: number[] = [];
  const indexByEntity = new Map<number, number>();
  const indexById = new Map<string, number>();
  const visiting = new Set<number>();
  let failure: AnimationBindingError<'animation-rig-invalid'> | undefined;
  const visit = (raw: number): number => {
    const existing = indexByEntity.get(raw);
    if (existing !== undefined) return existing;
    if (visiting.has(raw)) {
      failure ??= invalid('joint hierarchy contains a cycle', { entity: raw });
      return -1;
    }
    visiting.add(raw);
    let parent = -1;
    // The nearest ancestor that is itself a rig joint is the parent; the player ends the walk.
    let ancestor = reader.getFieldValue(raw as EntityHandle, ChildOf, 'parent');
    for (let depth = 0; ancestor !== undefined && ancestor !== ENTITY_NULL_RAW; depth++) {
      if (ancestor === (rig.player as number) || depth > 65536) break;
      if (members.has(ancestor)) {
        parent = visit(ancestor);
        break;
      }
      ancestor = reader.getFieldValue(ancestor as EntityHandle, ChildOf, 'parent');
    }
    visiting.delete(raw);
    const id = members.get(raw) as string;
    if (indexById.has(id)) {
      failure ??= invalid('target IDs must be unique within one rig', {
        entity: raw,
        targetId: id,
      });
      return -1;
    }
    const index = joints.length;
    joints.push(raw as EntityHandle);
    ids.push(id);
    parents.push(parent);
    indexByEntity.set(raw, index);
    indexById.set(id, index);
    return index;
  };
  for (const raw of members.keys()) visit(raw);
  if (failure !== undefined) return err(failure);

  const reference = createPose(joints.length);
  for (let joint = 0; joint < joints.length; joint++) {
    const id = ids[joint] as string;
    let values = rig.referenceById.get(id);
    if (values === undefined) {
      values = new Float64Array(10);
      const entity = joints[joint] as EntityHandle;
      if (!readPoseJoint(world, entity, values))
        return err(invalid('a rig joint has no readable Transform', { entity }));
      rig.referenceById.set(id, values);
    }
    reference.t.set(values.subarray(0, 3), joint * 3);
    reference.r.set(values.subarray(3, 7), joint * 4);
    reference.s.set(values.subarray(7, 10), joint * 3);
  }
  const output = createPose(joints.length);
  copyPose(output, reference);
  const previous = createPose(joints.length);
  copyPose(previous, reference);
  rig.joints = joints;
  rig.previous = previous;
  rig.transitionState = createRigTransition(joints.length);
  rig.targetIds = ids;
  rig.parents = Int32Array.from(parents);
  rig.reference = reference;
  rig.output = output;
  rig.indexByTargetId.clear();
  for (const [id, index] of indexById) rig.indexByTargetId.set(id, index);
  rig.topologyKey = key;
  rig.topologyVersion += 1;
  rig.limbs = compileLimbs(rig.definition.limbs ?? [], rig);
  rig.look = compileLookAt(rig.definition.lookAt, rig);
  rig.feet = compileFeet(rig.definition.feet ?? [], rig.limbs, rig.parents, reference);
  const pelvis = rig.definition.pelvis === undefined ? -1 : rig.jointIndex(rig.definition.pelvis);
  // Lowering the pelvis helps a foot reach only when it leads that foot's limb.
  rig.pelvis =
    pelvis >= 0 &&
    rig.feet.every(
      (foot) =>
        foot.limb < 0 ||
        isAncestorLine([pelvis, (rig.limbs[foot.limb] as CompiledLimb).upper], rig.parents),
    )
      ? pelvis
      : -1;
  rig.groups = compileGroups(rig.definition.groups ?? [], rig.parents, rig.jointIndex);
  if (rig.held.length !== rig.joints.length) {
    rig.held = new Uint8Array(rig.joints.length);
    rig.animated = createPose(rig.joints.length);
    rig.animated.t.set(rig.reference.t);
    rig.animated.r.set(rig.reference.r);
    rig.animated.s.set(rig.reference.s);
  }
  rig.heldCount = markHeld(rig.groups, rig.disabledGroups, rig.held, rig.lodTier);
  rig.samplingVersion += 1;
  return ok(undefined);
}

/** @internal Release every rig of a World at plugin teardown. */
/**
 * Run the rig's stages at `tier`: from 1 the groups declared with `heldFromTier` hold,
 * from 2 foot placement and LookAt stop, at 3 only the base layer runs.
 */
export function setRigLodTier(rig: RigState, tier: number): void {
  if (rig.lodTier === tier) return;
  const before = rig.lodTier;
  rig.lodTier = tier;
  if (rig.groups.some((group) => group.heldFromTier !== Number.POSITIVE_INFINITY)) {
    rig.heldCount = markHeld(rig.groups, rig.disabledGroups, rig.held, tier);
    rig.samplingVersion += 1;
  }
  // Placement stops writing the feet's limb requests; drop them instead of replaying.
  if (before < 2 && tier >= 2) releaseFeet(rig);
}

export function clearRigs(world: World): void {
  const rigs = rigsByWorld.get(world);
  if (rigs === undefined) return;
  for (const rig of rigs.values()) rig.disposed = true;
  rigsByWorld.delete(world);
}

function feetProblem(definition: RigDefinition): string | undefined {
  const limbs = new Set((definition.limbs ?? []).map((limb) => limb.name));
  const names = new Set<string>();
  for (const foot of definition.feet ?? []) {
    if (typeof foot.name !== 'string' || foot.name.length === 0 || names.has(foot.name))
      return `foot names must be unique non-empty strings: '${String(foot.name)}'`;
    names.add(foot.name);
    if (!limbs.has(foot.limb))
      return `foot '${foot.name}' names undeclared limb '${String(foot.limb)}'`;
  }
  if (definition.pelvis !== undefined && typeof definition.pelvis !== 'string')
    return 'pelvis must be a target ID';
  return undefined;
}
