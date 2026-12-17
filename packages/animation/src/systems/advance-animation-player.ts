import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  defineSystem,
  defineSystemSet,
  ENTITY_NULL_RAW,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  type ScheduleToken,
  type System,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { createStateProjection, type StateProjection } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  MorphWeights,
  PropagateTransforms,
  Transform,
  TransformFixedSet,
  TransformSet,
} from '@forgeax/engine-scene';
import type { AnimationClip, AnimationTransformChannel } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import {
  emitAnimationDiagnostic,
  hasAnimationDiagnosticSubscribers,
} from '../animation-diagnostic';
import {
  ANIMATION_TIER_SHADOW,
  AnimationLod,
  animationLodStats,
  animationTierRate,
  selectAnimationTier,
  takeAnimationLodRefresh,
} from '../animation-lod';
import {
  animationMaskWeight,
  type CompiledAnimationMask,
  resolveAnimationMask,
} from '../animation-mask';
import { AnimationPlayer } from '../animation-player';
import { AnimatedBy, AnimationTargetId, AnimationTargets } from '../animation-target';
import { AnimationBlendError, AnimationPlayerSlotLengthMismatchError } from '../errors';
import {
  type PlaybackInterval,
  playbackInterval,
  sampleTime,
  takeGraphIntervals,
} from '../playback-interval';
import { quatMultiply, quatMultiplyConjugate, quatNormalize, quatScaleAngle } from '../pose';
import {
  accumulateProperty,
  type PropertyAccumulator,
  reportPropertyFailure,
  writeProperties,
} from '../property-binding';
import { type RigState, refreshRigTopology, rigState, setRigLodTier } from '../rig';
import { commitRigPose, evaluateRigPose, type RigSlot } from '../rig-evaluate';
import { AnimationRootMotion, prepareRootMotion, rootMotionPose } from '../root-motion';
import { sampleChannel } from '../sample-channel';
import { AnimationPlayback } from '../system-order';
import { clearAnimationEvents, collectTimelineEvents, publishTimelineEvents } from '../timeline';

/** The animation owner groups its installed simulation work. */
export const AnimationSet = defineSystemSet({ name: 'animation' });

/** Advance all AnimationPlayer components by dt, blend N active clips, and write one Transform per joint. */
export function advanceAnimationPlayer(world: World, dt: number): void {
  if (!world.frameArena.isActive) {
    world
      .withFrameArena(() => {
        try {
          advanceAnimationPlayer(world, dt);
          return ok(undefined);
        } catch (error) {
          return err(error);
        }
      })
      .unwrap();
    return;
  }
  clearAnimationEvents(world);
  refreshTargetMaps(world);
  const refresh = takeAnimationLodRefresh(world);
  const stats = animationLodStats(world);
  stats.evaluated = 0;
  stats.skipped = 0;
  stats.tiers.fill(0);
  const query = world.query({ with: [AnimationPlayer] }).unwrap();
  let available = poseScratchByWorld.get(world);
  if (available === undefined) {
    available = [];
    poseScratchByWorld.set(world, available);
  }
  const scratch = available.pop() ?? createPoseScratch();
  try {
    // Structural author callbacks can change target membership while a player
    // advances. Collect handles before writes and keep nested evaluations isolated.
    for (const querySpan of query.spans().unwrap()) {
      const queryEntities = querySpan.entities;
      for (let queryIndex = 0; queryIndex < querySpan.length; queryIndex++) {
        const queriedEntity = queryEntities[queryIndex] as EntityHandle;
        scratch.entities.push(queriedEntity);
      }
    }
    for (const entityRaw of scratch.entities)
      advanceOnePlayer(world, entityRaw, dt, scratch, refresh);
  } finally {
    scratch.entities.length = 0;
    scratch.targets.length = 0;
    available.push(scratch);
  }
}

interface PlayerColumns {
  readonly clips: Uint32Array;
  readonly times: Float64Array;
  readonly weights: Float32Array;
  readonly speeds: Float32Array;
  readonly masks: Uint32Array;
  readonly layers: Uint8Array;
  readonly loops: Uint8Array;
  readonly paused: boolean;
  readonly looping: boolean;
  readonly graph: number;
}

function advanceOnePlayer(
  world: World,
  entityRaw: number,
  dt: number,
  scratch: PoseScratch,
  refresh: boolean,
): void {
  const entity = entityRaw as EntityHandle;
  const apRes = world.get(entity, AnimationPlayer);
  if (!apRes.ok) return;
  const ap = apRes.value as unknown as PlayerColumns;

  const count = ap.clips.length;
  if (ap.times.length !== count || ap.weights.length !== count || ap.speeds.length !== count) {
    throw new AnimationPlayerSlotLengthMismatchError({
      entity: entityRaw,
      clips: count,
      times: ap.times.length,
      weights: ap.weights.length,
      speeds: ap.speeds.length,
    });
  }
  if (ap.masks.length !== 0 && ap.masks.length !== count) {
    throw new AnimationBlendError('animation-player-mask-length-mismatch', {
      entity: entityRaw,
      field: 'masks',
      expectedLength: count,
      actualLength: ap.masks.length,
    });
  }

  const rig = rigState(world, entity);
  if (ap.layers.length !== 0) validateLayers(entityRaw, ap, rig);
  if (ap.loops.length !== 0 && ap.loops.length !== count)
    throw new AnimationBlendError('animation-player-slot-invalid', {
      entity: entityRaw,
      reason: 'loops must be empty or match clips.length',
    });

  const previousTimes = ap.times;
  const newTimes = world.frameArena.alloc(Float64Array, previousTimes.length).unwrap();
  newTimes.set(previousTimes);
  const activeSlots = collectActiveSlotsAndAdvanceTimes(
    world,
    ap,
    newTimes,
    dt,
    takeGraphIntervals(world, entity),
  );

  const events = collectTimelineEvents(
    entity,
    activeSlots.map((slot) => slot.interval),
  );
  const root = world.hasComponent(entity, AnimationRootMotion)
    ? world.get(entity, AnimationRootMotion)
    : undefined;
  const commitRoot = root?.ok
    ? prepareRootMotion(
        world,
        entity,
        activeSlots
          .map((slot) => ({
            interval: slot.interval,
            weight:
              slot.weight *
              (root?.ok && slot.mask ? animationMaskWeight(slot.mask, root.value.targetId) : 1),
          }))
          .filter((slot) => slot.weight > 0),
      )
    : undefined;

  let clockChanged = false;
  for (let index = 0; index < newTimes.length; index++) {
    if (!Object.is(newTimes[index], previousTimes[index])) {
      clockChanged = true;
      break;
    }
  }
  if (clockChanged) world.set(entity, AnimationPlayer, { times: newTimes });

  // A rig evaluates every step (or at its AnimationLod rate): joints without a channel
  // return to the reference pose.
  if (activeSlots.length > 0 || rig !== undefined) {
    const step = rig === undefined ? dt : lodStep(world, entity, rig, dt, refresh);
    if (step >= 0) tickEntityTargets(world, entity, entityRaw, activeSlots, scratch, rig, step);
  }
  commitRoot?.();
  publishTimelineEvents(world, entity, events);
}

const lodThresholds = new Float32Array(3);
const lodRates = new Uint8Array(4);
const NO_LIST = new Float32Array(0);

/**
 * The seconds a rig's stages advance this frame, or -1 to skip it. Without
 * `AnimationLod` the rig evaluates every frame. A skipped frame carries its time to the
 * next evaluation; a move to a finer tier, such as re-entering a view, evaluates at once.
 * Fields are read in place: a hidden crowd costs no allocation per frame.
 */
function lodStep(
  world: World,
  entity: EntityHandle,
  rig: RigState,
  dt: number,
  refresh: boolean,
): number {
  const read = world[worldRead];
  const fraction = read.getFieldValue(entity, AnimationLod, 'screenFraction');
  if (fraction === undefined) return dt;
  const previous = read.getFieldValue(entity, AnimationLod, 'tier') as number;
  const shadowVisible = read.getFieldValue(entity, AnimationLod, 'shadowVisible') === 1;
  const thresholds =
    read.copyArray(entity, AnimationLod, 'thresholds', lodThresholds) === 3
      ? lodThresholds
      : NO_LIST;
  const tier = selectAnimationTier(
    fraction,
    shadowVisible,
    previous,
    thresholds,
    read.getFieldValue(entity, AnimationLod, 'hysteresis') as number,
  );
  if (tier !== previous) world.set(entity, AnimationLod, { tier }).unwrap();
  const stats = animationLodStats(world);
  stats.tiers[tier] = (stats.tiers[tier] as number) + 1;
  rig.lodElapsed += dt;
  rig.lodPhase += 1;
  const rates = read.copyArray(entity, AnimationLod, 'rates', lodRates) === 4 ? lodRates : NO_LIST;
  const shadowRate = read.getFieldValue(entity, AnimationLod, 'shadowRate') as number;
  const rate = animationTierRate(tier, rates, shadowRate);
  if (!refresh && tier >= previous && !(rate > 0 && rig.lodPhase % rate === 0)) {
    stats.skipped += 1;
    return -1;
  }
  // A refresh follows a camera cut, where last frame's tier may be wrong: full detail.
  setRigLodTier(rig, refresh ? 0 : tier === ANIMATION_TIER_SHADOW ? 3 : tier);
  stats.evaluated += 1;
  const elapsed = rig.lodElapsed;
  rig.lodElapsed = 0;
  return elapsed;
}

function collectActiveSlotsAndAdvanceTimes(
  world: World,
  ap: PlayerColumns,
  newTimes: Float64Array,
  dt: number,
  graphIntervals: readonly PlaybackInterval[],
): ActiveSlot[] {
  const paused = ap.paused;
  const count = ap.clips.length;

  const activeSlots: ActiveSlot[] = [];

  for (let i = 0; i < count; i++) {
    const clipHandleRaw = ap.clips[i] ?? 0;
    if (clipHandleRaw === 0) continue;
    const clipLookup = runtimeAssets(world.assets).resolveAsset<AnimationClip>(clipHandleRaw);
    if (!clipLookup.ok) throw clipLookup.error;
    const clip = clipLookup.value;
    const mask = resolveAnimationMask(world, ap.masks[i] ?? 0);
    const looping = ap.loops.length === 0 ? ap.looping : ap.loops[i] !== 0;

    const speed = ap.speeds[i] ?? 0;
    const interval =
      ap.graph !== 0
        ? ((graphIntervals[i]?.clipHandle === clipHandleRaw ? graphIntervals[i] : undefined) ??
          playbackInterval(clip, clipHandleRaw, i, ap.times[i] ?? 0, 0, looping))
        : playbackInterval(
            clip,
            clipHandleRaw,
            i,
            ap.times[i] ?? 0,
            paused ? 0 : speed * dt,
            looping,
          );
    const newTime = sampleTime(interval.to, clip.duration, looping);
    newTimes[i] = newTime;

    const wRaw = ap.weights[i] ?? 0;
    const w = wRaw > 0 ? wRaw : 0;
    if (w === 0) continue;

    activeSlots.push({
      clip,
      clipHandleRaw,
      weight: w,
      time: newTime,
      slotIdx: i,
      mask,
      interval,
      layer: ap.layers[i] ?? 0,
      additive: interval.additive === true,
    });
  }

  return activeSlots;
}

function validateLayers(entity: number, ap: PlayerColumns, rig: RigState | undefined): void {
  const fail = (reason: string, slot?: number): never => {
    throw new AnimationBlendError('animation-player-slot-invalid', {
      entity,
      reason,
      ...(slot === undefined ? {} : { slot }),
    });
  };
  if (ap.graph !== 0) fail('layers apply to direct playback; graph players compose with add nodes');
  if (rig === undefined) fail('layered slots need a rig bound with bindRig');
  if (ap.layers.length !== ap.clips.length) fail('layers must be empty or match clips.length');
  const count = rig?.definition.layers?.length ?? 0;
  for (let slot = 0; slot < ap.layers.length; slot++)
    if ((ap.layers[slot] as number) > count) fail('slot names an undeclared rig layer', slot);
}

interface ResolvedTarget {
  readonly entity: EntityHandle;
  readonly transform: boolean;
  readonly index: number;
}

interface TargetMap {
  /** Null marks an ambiguous ID; each unique ID retains its binding snapshot. */
  readonly bindings: ReadonlyMap<string, ResolvedTarget | null>;
  readonly hasStaleTarget: boolean;
  readonly resolvedClips: WeakMap<
    AnimationClip['channels'],
    readonly (ResolvedTarget | undefined)[]
  >;
}

interface TargetBinding {
  readonly entity: EntityHandle;
  readonly player: EntityHandle | undefined;
  readonly id: string | undefined;
  readonly transform: boolean;
}

interface WorldTargetMapCache {
  readonly projection: StateProjection;
  readonly bindings: Map<number, TargetBinding>;
  readonly players: Map<number, TargetMap>;
}

const targetMapCacheByWorld = new WeakMap<World, WorldTargetMapCache>();

/** Collect binding changes once before advancing any player. */
function refreshTargetMaps(world: World): void {
  let cache = targetMapCacheByWorld.get(world);
  if (cache === undefined) {
    cache = {
      projection: createStateProjection(world, [AnimationTargets, AnimationTargetId, AnimatedBy]),
      bindings: new Map(),
      players: new Map(),
    };
    targetMapCacheByWorld.set(world, cache);
  }
  const batch = cache.projection.read();
  for (const index of batch.indices) {
    const old = cache.bindings.get(index);
    const entity = cache.projection.entity(index);
    if (entity === undefined) {
      if (old?.player !== undefined) cache.players.delete(old.player);
      if (old !== undefined) cache.players.delete(old.entity);
      cache.bindings.delete(index);
      continue;
    }
    const bindingChanged =
      batch.membershipChanged ||
      old?.entity !== entity ||
      cache.projection.changed(entity, AnimatedBy) ||
      cache.projection.changed(entity, AnimationTargetId);
    const by = bindingChanged ? world.get(entity, AnimatedBy) : undefined;
    const id = bindingChanged ? world.get(entity, AnimationTargetId) : undefined;
    const next: TargetBinding = {
      entity,
      player: bindingChanged ? (by?.ok ? (by.value.player ?? undefined) : undefined) : old?.player,
      id: bindingChanged ? (id?.ok ? id.value.value : undefined) : old?.id,
      transform: world.hasComponent(entity, Transform),
    };
    if (
      old?.entity !== entity ||
      old.player !== next.player ||
      old.id !== next.id ||
      old.transform !== next.transform
    ) {
      if (old?.player !== undefined) cache.players.delete(old.player);
      if (next.player !== undefined) cache.players.delete(next.player);
    }
    if (batch.membershipChanged || cache.projection.changed(entity, AnimationTargets))
      cache.players.delete(entity);
    cache.bindings.set(index, next);
  }
  batch.accept();
}

function targetMapForPlayer(world: World, player: EntityHandle): TargetMap {
  const cache = targetMapCacheByWorld.get(world);
  const cached = cache?.players.get(player);
  if (cached !== undefined) return cached;
  const built = buildTargetMap(world, player);
  cache?.players.set(player, built);
  return built;
}

function buildTargetMap(world: World, player: EntityHandle): TargetMap {
  const targets = world.get(player, AnimationTargets);
  if (!targets.ok) {
    return {
      bindings: new Map(),
      hasStaleTarget: false,
      resolvedClips: new WeakMap(),
    };
  }
  const bindings = new Map<string, ResolvedTarget | null>();
  let hasStaleTarget = false;
  for (const raw of targets.value.targets) {
    if (raw === ENTITY_NULL_RAW) continue;
    const target = raw as EntityHandle;
    const id = world.get(target, AnimationTargetId);
    if (!id.ok) {
      hasStaleTarget = true;
      continue;
    }
    const targetId = id.value.value;
    if (bindings.has(targetId)) bindings.set(targetId, null);
    else
      bindings.set(targetId, {
        entity: target,
        transform: world.hasComponent(target, Transform),
        index: bindings.size,
      });
  }
  return {
    bindings,
    hasStaleTarget,
    resolvedClips: new WeakMap(),
  };
}

function tickEntityTargets(
  world: World,
  entity: EntityHandle,
  entityRaw: number,
  activeSlots: ActiveSlot[],
  scratch: PoseScratch,
  rig: RigState | undefined,
  dt: number,
): void {
  const targetMap = targetMapForPlayer(world, entity);
  const root = world.hasComponent(entity, AnimationRootMotion)
    ? world.get(entity, AnimationRootMotion)
    : undefined;
  if (rig !== undefined && rig.topologyKey !== targetMap)
    refreshRigTopology(world, rig, targetMap).unwrap();

  const { channelSample } = scratch;
  const morphAccumulators = new Map<number, MorphWeightAccumulator>();
  const propertyAccumulators = new Map<string, PropertyAccumulator>();
  scratch.generation += 1;
  scratch.targets.length = 0;
  // Per-slot signature of (joint, channel-kind) coverage — used to detect
  // channel-missing-on-some-slot once at the end of the channel walk. Build it
  // only when an explicit diagnostic observer is attached.
  const slotCoverage: SlotCoverage | undefined =
    activeSlots.length >= 2 && hasAnimationDiagnosticSubscribers() ? new Map() : undefined;

  for (let slotIdx = 0; slotIdx < activeSlots.length; slotIdx++) {
    // biome-ignore lint/style/noNonNullAssertion: bounded by activeSlots.length
    const slot = activeSlots[slotIdx]!;
    const mask = slot.mask;
    const resolvedTargets =
      mask === undefined ? resolveClipTargets(world, entityRaw, slot, targetMap) : undefined;
    for (let chIdx = 0; chIdx < slot.clip.channels.length; chIdx++) {
      // biome-ignore lint/style/noNonNullAssertion: bounded by channels.length
      const channel = slot.clip.channels[chIdx]!;
      const weight =
        mask === undefined
          ? slot.weight
          : slot.weight * animationMaskWeight(mask, channel.targetId);
      if (weight <= 0) continue;
      if (channel.property === 'property') {
        try {
          accumulateProperty(
            world,
            entity,
            channel,
            slot.time,
            weight,
            propertyAccumulators,
            slot.clipHandleRaw,
            chIdx,
            sampleChannel,
          );
        } catch (failure) {
          reportPropertyFailure(world, entity, channel, slot.clipHandleRaw, chIdx, failure);
        }
        continue;
      }
      // Rig stages own every TRS channel; this loop keeps morph and property tracks.
      if (rig !== undefined && channel.property !== 'weights') continue;
      const rootTargetId = root?.ok ? root.value.targetId : undefined;
      const sampled = sampleSlotChannel(slot.clip, channel, slot.time, rootTargetId, channelSample);
      if (sampled === undefined) continue;
      const target =
        channel.property === 'weights'
          ? resolveChannelTarget(
              world,
              entityRaw,
              slot.clipHandleRaw,
              chIdx,
              channel.targetId,
              channel.property,
              sampled.length,
              targetMap,
            )
          : resolvedTargets === undefined
            ? resolveChannelTarget(
                world,
                entityRaw,
                slot.clipHandleRaw,
                chIdx,
                channel.targetId,
                channel.property,
                undefined,
                targetMap,
              )
            : resolvedTargets[chIdx];
      if (target === undefined) continue;
      const targetRaw = target.entity as number;

      if (channel.property === 'weights') {
        if (
          foldMorphWeights(world, morphAccumulators, targetRaw, sampled, weight) &&
          slotCoverage !== undefined
        )
          recordSlotCoverage(slotCoverage, slotIdx, channel.targetId, channel.property, chIdx);
        continue;
      }

      const acc = jointAccumulator(scratch, target);
      if (slot.additive) {
        const reference = sampleSlotChannel(
          slot.clip,
          channel,
          0,
          rootTargetId,
          scratch.channelReference,
        );
        if (reference !== undefined)
          foldAdditiveIntoAccumulator(acc, channel.property, sampled, reference, weight);
      } else foldChannelIntoAccumulator(acc, channel.property, sampled, weight);

      if (slotCoverage !== undefined) {
        recordSlotCoverage(slotCoverage, slotIdx, channel.targetId, channel.property, chIdx);
      }
    }
  }

  if (slotCoverage !== undefined) {
    emitMissingOnSomeSlotWarns(world, entityRaw, activeSlots, slotCoverage);
  }

  if (rig !== undefined)
    evaluateRig(
      world,
      rig,
      entityRaw,
      activeSlots,
      root?.ok ? root.value.targetId : undefined,
      targetMap,
      dt,
    );
  writeProperties(world, entity, propertyAccumulators);
  for (let index = 0; index < scratch.targets.length; index++) {
    const targetIndex = scratch.targets[index];
    const acc = targetIndex === undefined ? undefined : scratch.joints[targetIndex];
    if (acc !== undefined) writeAccumulator(world, acc.target, acc, scratch);
  }
  for (const [targetRaw, acc] of morphAccumulators) {
    if (acc.sumW <= 0) continue;
    const target = targetRaw as EntityHandle;
    const weights = world.get(target, MorphWeights);
    if (weights.ok && weights.value.weights.length === acc.values.length) {
      // No later reader needs the unnormalized accumulator. World.set copies
      // these query-local bytes into the managed component before scope close.
      for (let i = 0; i < acc.values.length; i++) acc.values[i] = (acc.values[i] ?? 0) / acc.sumW;
      world.set(target, MorphWeights, { weights: acc.values });
    }
  }
}

/** Add one weighted morph sample; false when the target's weight count differs. */
function foldMorphWeights(
  world: World,
  accumulators: Map<number, MorphWeightAccumulator>,
  target: number,
  sampled: readonly number[],
  weight: number,
): boolean {
  let weights = accumulators.get(target);
  if (weights === undefined) {
    const values = world.frameArena.alloc(Float32Array, sampled.length).unwrap();
    values.fill(0);
    weights = { values, sumW: 0 };
    accumulators.set(target, weights);
  }
  if (weights.values.length !== sampled.length) return false;
  for (let i = 0; i < sampled.length; i++)
    weights.values[i] = (weights.values[i] ?? 0) + weight * (sampled[i] ?? 0);
  weights.sumW += weight;
  return true;
}

/** Sample one TRS or weights channel; root-motion channels hold the clip's reference pose. */
function sampleSlotChannel(
  clip: AnimationClip,
  channel: AnimationClip['channels'][number],
  time: number,
  rootTargetId: string | undefined,
  out: number[],
): number[] | undefined {
  if (channel.property === 'property') return undefined;
  if (
    rootTargetId !== undefined &&
    channel.targetId === rootTargetId &&
    (channel.property === 'translation' || channel.property === 'rotation')
  )
    return rootMotionPose(clip, channel.targetId, channel.property);
  return sampleChannel(channel.sampler, time, channel.property, out);
}

function jointAccumulator(scratch: PoseScratch, target: ResolvedTarget): JointAccumulator {
  let acc = scratch.joints[target.index];
  if (acc === undefined) {
    acc = createAccumulator();
    scratch.joints[target.index] = acc;
  }
  if (acc.generation !== scratch.generation) {
    resetAccumulator(acc);
    acc.generation = scratch.generation;
    acc.target = target.entity;
    scratch.targets.push(target.index);
  }
  return acc;
}

/** Run the rig stages; channels outside the rig report through the target diagnostics. */
function evaluateRig(
  world: World,
  rig: RigState,
  entityRaw: number,
  activeSlots: readonly ActiveSlot[],
  rootTargetId: string | undefined,
  targetMap: TargetMap,
  dt: number,
): void {
  const missing = (slot: RigSlot, channel: number): void => {
    const source = slot.clip.channels[channel];
    if (source !== undefined && source.property !== 'property')
      resolveChannelTarget(
        world,
        entityRaw,
        slot.clipHandleRaw,
        channel,
        source.targetId,
        source.property,
        undefined,
        targetMap,
      );
  };
  evaluateRigPose(world, rig, activeSlots, rootTargetId, missing, dt);
  commitRigPose(world, rig);
}

function resolveClipTargets(
  world: World,
  player: number,
  slot: ActiveSlot,
  targetMap: TargetMap,
): readonly (ResolvedTarget | undefined)[] {
  const cached = targetMap.resolvedClips.get(slot.clip.channels);
  if (cached !== undefined) return cached;

  const targets = slot.clip.channels.map((channel, channelIndex) =>
    channel.property === 'weights' || channel.property === 'property'
      ? undefined
      : resolveChannelTarget(
          world,
          player,
          slot.clipHandleRaw,
          channelIndex,
          channel.targetId,
          channel.property,
          undefined,
          targetMap,
        ),
  );
  targetMap.resolvedClips.set(slot.clip.channels, targets);
  return targets;
}

function resolveChannelTarget(
  world: World,
  player: number,
  clip: number,
  channel: number,
  targetId: string,
  property: AnimationTransformChannel['property'],
  expectedWeightCount: number | undefined,
  targetMap: TargetMap,
): ResolvedTarget | undefined {
  const fail = (
    reason:
      | 'target-missing'
      | 'transform-missing'
      | 'target-id-duplicate'
      | 'target-stale'
      | 'morph-weights-missing'
      | 'morph-weight-count-mismatch',
    hint: string,
    extra?: {
      readonly target?: number;
      readonly property?: AnimationTransformChannel['property'];
      readonly expectedWeightCount?: number;
      readonly actualWeightCount?: number;
    },
  ): undefined => {
    emitAnimationDiagnostic(world, { player, clip, channel, targetId, reason, ...extra }, hint);
  };
  const binding = targetMap.bindings.get(targetId);
  if (binding === null)
    return fail(
      'target-id-duplicate',
      'assign a unique AnimationTargetId to each target owned by this player',
    );
  if (binding !== undefined && !binding.transform)
    return fail('transform-missing', 'attach Transform to the bound animation target', {
      target: binding.entity as number,
    });
  if (binding === undefined)
    return fail(
      targetMap.hasStaleTarget ? 'target-stale' : 'target-missing',
      targetMap.hasStaleTarget
        ? 'remove the stale target relation or bind a live replacement'
        : 'bind the matching AnimationTargetId to this player',
    );
  const target = binding.entity;
  if (property === 'weights') {
    const weights = world.get(target, MorphWeights);
    if (!weights.ok)
      return fail(
        'morph-weights-missing',
        'attach MorphWeights to the morph target entity before playing a weights channel',
        {
          target: target as number,
          property,
          ...(expectedWeightCount === undefined ? {} : { expectedWeightCount }),
        },
      );
    if (expectedWeightCount !== undefined && weights.value.weights.length !== expectedWeightCount)
      return fail(
        'morph-weight-count-mismatch',
        'make MorphWeights.length equal the animation channel output width',
        {
          target: target as number,
          property,
          expectedWeightCount,
          actualWeightCount: weights.value.weights.length,
        },
      );
    return binding;
  }
  if (!world.hasComponent(target, Transform))
    return fail('transform-missing', 'attach Transform to the bound animation target', {
      target: target as number,
    });
  return binding;
}

type SlotCoverage = Map<string, Map<AnimationTransformChannel['property'], Map<number, number>>>;

function recordSlotCoverage(
  cov: SlotCoverage,
  slot: number,
  targetId: string,
  kind: AnimationTransformChannel['property'],
  channel: number,
): void {
  let perTarget = cov.get(targetId);
  if (perTarget === undefined) {
    perTarget = new Map();
    cov.set(targetId, perTarget);
  }
  let coveringSlots = perTarget.get(kind);
  if (coveringSlots === undefined) {
    coveringSlots = new Map();
    perTarget.set(kind, coveringSlots);
  }
  if (!coveringSlots.has(slot)) coveringSlots.set(slot, channel);
}

/** Emit once at the first covering channel when any active slot lacks that kind. */
function emitMissingOnSomeSlotWarns(
  world: World,
  entityRaw: number,
  activeSlots: ActiveSlot[],
  coverage: SlotCoverage,
): void {
  for (const [targetId, kinds] of coverage) {
    // Keep diagnostic observation in missing-slot order. The diagnostic owner
    // deduplicates repeated facts when more than one slot lacks the channel.
    for (let missingSlot = 0; missingSlot < activeSlots.length; missingSlot++) {
      const mask = activeSlots[missingSlot]?.mask;
      if (mask !== undefined && animationMaskWeight(mask, targetId) === 0) continue;
      for (const [kind, coveringSlots] of kinds) {
        if (coveringSlots.has(missingSlot)) continue;
        const anchor = coveringSlots.entries().next().value;
        if (anchor === undefined) continue;
        const [slotIndex, channel] = anchor;
        const slot = activeSlots[slotIndex];
        if (slot === undefined) continue;
        emitAnimationDiagnostic(
          world,
          {
            player: entityRaw,
            clip: slot.clipHandleRaw,
            channel,
            targetId,
            reason: 'channel-missing',
            property: kind,
          },
          `author the missing ${kind} channel on the slot whose clip lacks it`,
        );
      }
    }
  }
}

// Flat Float64Array(17) lane layout: [pos(0..2), wPos(3), refQ(4..7), quat(8..11), wQuat(12), scale(13..15), wScale(16)]
function foldChannelIntoAccumulator(
  acc: JointAccumulator,
  property: AnimationTransformChannel['property'],
  sampled: number[],
  weight: number,
): void {
  const v = acc.v;
  if (property === 'translation' && sampled.length >= 3) {
    v[0] = (v[0] as number) + weight * (sampled[0] as number);
    v[1] = (v[1] as number) + weight * (sampled[1] as number);
    v[2] = (v[2] as number) + weight * (sampled[2] as number);
    v[3] = (v[3] as number) + weight;
    return;
  }
  if (property === 'rotation' && sampled.length >= 4) {
    const qx = sampled[0] as number,
      qy = sampled[1] as number,
      qz = sampled[2] as number,
      qw = sampled[3] as number;
    let s = weight;
    if (v[12] === 0) {
      v[4] = qx;
      v[5] = qy;
      v[6] = qz;
      v[7] = qw;
    } else if (
      (v[4] as number) * qx +
        (v[5] as number) * qy +
        (v[6] as number) * qz +
        (v[7] as number) * qw <
      0
    ) {
      s = -weight;
    }
    v[8] = (v[8] as number) + s * qx;
    v[9] = (v[9] as number) + s * qy;
    v[10] = (v[10] as number) + s * qz;
    v[11] = (v[11] as number) + s * qw;
    v[12] = (v[12] as number) + weight;
    return;
  }
  if (property === 'scale' && sampled.length >= 3) {
    v[13] = (v[13] as number) + weight * (sampled[0] as number);
    v[14] = (v[14] as number) + weight * (sampled[1] as number);
    v[15] = (v[15] as number) + weight * (sampled[2] as number);
    v[16] = (v[16] as number) + weight;
  }
}

// Additive lanes: [17..19] translation sum, [20..23] rotation product, [24..26] scale
// product, [27] additive contributions. Deltas apply only where the base blend wrote.
function foldAdditiveIntoAccumulator(
  acc: JointAccumulator,
  property: AnimationTransformChannel['property'],
  sampled: number[],
  reference: number[],
  weight: number,
): void {
  const v = acc.v;
  if ((v[27] as number) === 0) {
    v[23] = 1;
    v[24] = 1;
    v[25] = 1;
    v[26] = 1;
  }
  v[27] = (v[27] as number) + 1;
  if (property === 'translation' && sampled.length >= 3 && reference.length >= 3) {
    for (let axis = 0; axis < 3; axis++)
      v[17 + axis] =
        (v[17 + axis] as number) +
        weight * ((sampled[axis] as number) - (reference[axis] as number));
    return;
  }
  if (property === 'rotation' && sampled.length >= 4 && reference.length >= 4) {
    const delta = additiveDelta;
    for (let axis = 0; axis < 4; axis++) {
      delta[axis] = sampled[axis] as number;
      delta[4 + axis] = reference[axis] as number;
    }
    quatMultiplyConjugate(delta, 0, delta, 0, delta, 4);
    quatNormalize(delta, 0);
    additiveAmount[0] = weight;
    quatScaleAngle(delta, 0, additiveAmount);
    quatMultiply(v, 20, delta, 0, v, 20);
    return;
  }
  if (property === 'scale' && sampled.length >= 3 && reference.length >= 3) {
    for (let axis = 0; axis < 3; axis++) {
      const base = reference[axis] as number;
      const ratio = base === 0 ? 1 : (sampled[axis] as number) / base;
      v[24 + axis] = (v[24 + axis] as number) * (1 + weight * (ratio - 1));
    }
  }
}

const additiveDelta = new Float64Array(8);
const additiveAmount = new Float64Array(1);

function writeAccumulator(
  world: World,
  target: EntityHandle,
  acc: JointAccumulator,
  scratch: PoseScratch,
): void {
  const { pos, quat, scale, stored } = scratch;
  const v = acc.v;
  let fields = 0;
  const additive = (v[27] as number) > 0;
  const wPos = v[3] as number;
  if (wPos > 0) {
    pos[0] = (v[0] as number) / wPos;
    pos[1] = (v[1] as number) / wPos;
    pos[2] = (v[2] as number) / wPos;
    if (additive) {
      pos[0] += v[17] as number;
      pos[1] += v[18] as number;
      pos[2] += v[19] as number;
    }
    if (transformValuesChanged(world, target, 'pos', pos, stored)) fields |= 1;
  }
  const wQuat = v[12] as number;
  if (wQuat > 0) {
    const qx = (v[8] as number) / wQuat,
      qy = (v[9] as number) / wQuat,
      qz = (v[10] as number) / wQuat,
      qw = (v[11] as number) / wQuat;
    const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (len > 0) {
      quat[0] = qx / len;
      quat[1] = qy / len;
      quat[2] = qz / len;
      quat[3] = qw / len;
      if (additive) applyAdditiveRotation(v, quat);
      if (transformValuesChanged(world, target, 'quat', quat, stored)) fields |= 2;
    }
  }
  const wScale = v[16] as number;
  if (wScale > 0) {
    scale[0] = (v[13] as number) / wScale;
    scale[1] = (v[14] as number) / wScale;
    scale[2] = (v[15] as number) / wScale;
    if (additive) {
      scale[0] *= v[24] as number;
      scale[1] *= v[25] as number;
      scale[2] *= v[26] as number;
    }
    if (transformValuesChanged(world, target, 'scale', scale, stored)) fields |= 4;
  }
  // World consumes these numeric arrays synchronously; it owns the stored pose.
  if (fields !== 0) world.set(target, Transform as never, scratch.partials[fields] as never);
}

function applyAdditiveRotation(v: Float64Array, quat: number[]): void {
  const d = additiveDelta;
  d[4] = quat[0] as number;
  d[5] = quat[1] as number;
  d[6] = quat[2] as number;
  d[7] = quat[3] as number;
  quatMultiply(d, 4, v, 20, d, 4);
  quatNormalize(d, 4);
  quat[0] = d[4] as number;
  quat[1] = d[5] as number;
  quat[2] = d[6] as number;
  quat[3] = d[7] as number;
}

function transformValuesChanged(
  world: World,
  target: EntityHandle,
  field: 'pos' | 'quat' | 'scale',
  values: number[],
  stored: Float32Array,
): boolean {
  if (world[worldRead].copyArray(target, Transform, field, stored) !== values.length) return true;
  for (let index = 0; index < values.length; index++) {
    const value = values[index] as number;
    if (Number.isNaN(value) || !Object.is(stored[index], Math.fround(value))) return true;
  }
  return false;
}

interface ActiveSlot {
  readonly clip: AnimationClip;
  readonly clipHandleRaw: number;
  readonly weight: number;
  readonly time: number;
  readonly slotIdx: number;
  readonly mask: CompiledAnimationMask | undefined;
  readonly interval: PlaybackInterval;
  readonly layer: number;
  readonly additive: boolean;
}

interface JointAccumulator {
  generation: number;
  target: EntityHandle;
  readonly v: Float64Array;
}

interface MorphWeightAccumulator {
  readonly values: Float32Array;
  sumW: number;
}

interface PoseScratch {
  readonly entities: EntityHandle[];
  readonly targets: number[];
  generation: number;
  readonly joints: JointAccumulator[];
  readonly channelSample: number[];
  readonly channelReference: number[];
  readonly pos: number[];
  readonly quat: number[];
  readonly scale: number[];
  readonly stored: Float32Array;
  readonly partials: readonly { pos?: number[]; quat?: number[]; scale?: number[] }[];
}

const poseScratchByWorld = new WeakMap<World, PoseScratch[]>();

function createPoseScratch(): PoseScratch {
  const pos = [0, 0, 0];
  const quat = [0, 0, 0, 1];
  const scale = [1, 1, 1];
  return {
    entities: [],
    targets: [],
    joints: [],
    generation: 0,
    channelSample: [],
    channelReference: [],
    pos,
    quat,
    scale,
    stored: new Float32Array(4),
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
}

const resetAccumulator = (acc: JointAccumulator): void => {
  acc.v.fill(0);
};

const createAccumulator = (): JointAccumulator => ({
  generation: -1,
  target: 0 as EntityHandle,
  v: new Float64Array(28),
});

export const AdvanceAnimationPlayer: System<readonly []> = defineSystem({
  name: 'advanceAnimationPlayer',
  sets: [AnimationPlayback],
  queries: [],
  before: [PropagateTransforms],
  fn: (world) => {
    advanceAnimationPlayer(world, world.getResource(Time).delta);
  },
});

/** Register `advanceAnimationPlayer` into the ECS schedule before `propagateTransforms`. */
export function registerAdvanceAnimationPlayer(
  world: World,
  schedule: ScheduleToken = Update,
): () => void {
  world.addSystems(schedule, AnimationSet, [AdvanceAnimationPlayer]).unwrap();
  world
    .replaceSystem(schedule, AdvanceAnimationPlayer, {
      ...AdvanceAnimationPlayer,
      before: [schedule === FixedUpdate ? TransformFixedSet : TransformSet],
      fn: (world) =>
        advanceAnimationPlayer(
          world,
          schedule === FixedUpdate
            ? world.getResource(FixedTime).delta
            : world.getResource(Time).delta,
        ),
    })
    .unwrap();
  return () => {
    world.removeSystem(schedule, AdvanceAnimationPlayer);
  };
}
