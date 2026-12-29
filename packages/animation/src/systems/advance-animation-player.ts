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
  advanceSampleTime,
  type PlaybackInterval,
  playbackInterval,
  sampleTime,
} from '../playback-interval';
import { type RigState, refreshRigTopology, rigState, setRigLodTier } from '../rig';
import { commitRigPose, evaluateRigPose, type RigSlot } from '../rig-evaluate';
import { AnimationRootMotion, prepareRootMotion, rootMotionPose } from '../root-motion';
import { sampleChannelAt } from '../sample-channel';
import { AnimationPlayback } from '../system-order';
import {
  type AnimationTimelineEvent,
  clearAnimationEvents,
  collectTimelineEvents,
  publishTimelineEvents,
} from '../timeline';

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
    query.forEach((row) => {
      scratch.entities.push(row.entity);
    });
    for (let index = 0; index < scratch.entities.length; index++) {
      advanceOnePlayer(world, scratch.entities[index] as EntityHandle, dt, scratch, refresh);
    }
  } finally {
    scratch.entities.length = 0;
    scratch.targets.length = 0;
    available.push(scratch);
  }
}

const EMPTY_TIMELINE_EVENTS: readonly AnimationTimelineEvent[] = Object.freeze([]);
const EMPTY_U32 = new Uint32Array(0);
const EMPTY_F64 = new Float64Array(0);
const EMPTY_F32 = new Float32Array(0);
const EMPTY_U8 = new Uint8Array(0);

function readPlayerColumns(world: World, entity: EntityHandle, scratch: PoseScratch): boolean {
  const read = world[worldRead];
  const clipCount = read.getArrayLength(entity, AnimationPlayer, 'clips');
  if (clipCount === undefined) return false;
  scratch.clipCount = clipCount;
  scratch.timesCount = read.getArrayLength(entity, AnimationPlayer, 'times') ?? 0;
  scratch.weightsCount = read.getArrayLength(entity, AnimationPlayer, 'weights') ?? 0;
  scratch.speedsCount = read.getArrayLength(entity, AnimationPlayer, 'speeds') ?? 0;
  scratch.masksCount = read.getArrayLength(entity, AnimationPlayer, 'masks') ?? 0;
  scratch.layersCount = read.getArrayLength(entity, AnimationPlayer, 'layers') ?? 0;
  scratch.loopsCount = read.getArrayLength(entity, AnimationPlayer, 'loops') ?? 0;
  scratch.paused = read.getFieldValue(entity, AnimationPlayer, 'paused') === 1;
  scratch.looping = read.getFieldValue(entity, AnimationPlayer, 'looping') === 1;
  ensurePlayerScratchCapacity(
    scratch,
    scratch.clipCount,
    scratch.timesCount,
    scratch.weightsCount,
    scratch.speedsCount,
    scratch.masksCount,
    scratch.layersCount,
    scratch.loopsCount,
  );
  copyPlayerColumns(read, entity, scratch);
  return true;
}

function copyPlayerColumns(
  read: World[typeof worldRead],
  entity: EntityHandle,
  scratch: PoseScratch,
): void {
  if (scratch.clipCount > 0) read.copyArray(entity, AnimationPlayer, 'clips', scratch.clips);
  if (scratch.timesCount > 0) read.copyArray(entity, AnimationPlayer, 'times', scratch.times);
  if (scratch.weightsCount > 0) read.copyArray(entity, AnimationPlayer, 'weights', scratch.weights);
  if (scratch.speedsCount > 0) read.copyArray(entity, AnimationPlayer, 'speeds', scratch.speeds);
  if (scratch.masksCount > 0) read.copyArray(entity, AnimationPlayer, 'masks', scratch.masks);
  if (scratch.layersCount > 0) read.copyArray(entity, AnimationPlayer, 'layers', scratch.layers);
  if (scratch.loopsCount > 0) read.copyArray(entity, AnimationPlayer, 'loops', scratch.loops);
}

function validatePlayerHeader(
  entityRaw: number,
  scratch: PoseScratch,
  rig: RigState | undefined,
): void {
  const count = scratch.clipCount;
  if (
    scratch.timesCount !== count ||
    scratch.weightsCount !== count ||
    scratch.speedsCount !== count
  ) {
    throw new AnimationPlayerSlotLengthMismatchError({
      entity: entityRaw,
      clips: count,
      times: scratch.timesCount,
      weights: scratch.weightsCount,
      speeds: scratch.speedsCount,
    });
  }
  if (scratch.masksCount !== 0 && scratch.masksCount !== count) {
    throw new AnimationBlendError('animation-player-mask-length-mismatch', {
      entity: entityRaw,
      field: 'masks',
      expectedLength: count,
      actualLength: scratch.masksCount,
    });
  }
  if (scratch.layersCount !== 0)
    validateLayers(entityRaw, count, scratch.layersCount, scratch.layers, rig);
  if (scratch.loopsCount !== 0 && scratch.loopsCount !== count)
    throw new AnimationBlendError('animation-player-slot-invalid', {
      entity: entityRaw,
      reason: 'loops must be empty or match clips.length',
    });
}

function hasTimeline(clip: AnimationClip): boolean {
  const events = clip.events;
  // Route malformed event lists through timeline validation, even if they look empty.
  return events !== undefined && (!Array.isArray(events) || events.length > 0);
}

function collectPlayerEvents(
  entity: EntityHandle,
  activeSlots: readonly ActiveSlot[],
): readonly AnimationTimelineEvent[] {
  let intervals: PlaybackInterval[] | undefined;
  for (let index = 0; index < activeSlots.length; index++) {
    const interval = activeSlots[index]?.interval;
    if (interval === undefined || !hasTimeline(interval.clip)) continue;
    intervals ??= [];
    intervals.push(interval);
  }
  return intervals === undefined ? EMPTY_TIMELINE_EVENTS : collectTimelineEvents(entity, intervals);
}

function preparePlayerRootMotion(
  world: World,
  entity: EntityHandle,
  activeSlots: readonly ActiveSlot[],
  targetId: string,
): ReturnType<typeof prepareRootMotion> {
  const rootSlots: { interval: PlaybackInterval; weight: number }[] = [];
  for (let index = 0; index < activeSlots.length; index++) {
    const slot = activeSlots[index] as ActiveSlot;
    const weight = slot.weight * (slot.mask ? animationMaskWeight(slot.mask, targetId) : 1);
    if (weight > 0 && slot.interval !== undefined)
      rootSlots.push({ interval: slot.interval, weight });
  }
  return prepareRootMotion(world, entity, rootSlots);
}

function advanceOnePlayer(
  world: World,
  entityRaw: number,
  dt: number,
  scratch: PoseScratch,
  refresh: boolean,
): void {
  const entity = entityRaw as EntityHandle;
  if (!readPlayerColumns(world, entity, scratch)) return;
  const count = scratch.clipCount;
  const rig = rigState(world, entity);
  validatePlayerHeader(entityRaw, scratch, rig);

  const root = world.hasComponent(entity, AnimationRootMotion)
    ? world.get(entity, AnimationRootMotion)
    : undefined;
  const rootTargetId = root?.ok ? root.value.targetId : undefined;
  const previousTimes = scratch.times;
  const newTimes = scratch.newTimes;
  for (let index = 0; index < count; index++) newTimes[index] = previousTimes[index] as number;
  const activeSlots = collectActiveSlotsAndAdvanceTimes(
    world,
    scratch,
    dt,
    rootTargetId !== undefined,
  );
  const events = collectPlayerEvents(entity, activeSlots);
  const commitRoot =
    rootTargetId !== undefined
      ? preparePlayerRootMotion(world, entity, activeSlots, rootTargetId)
      : undefined;

  let clockChanged = false;
  for (let index = 0; index < count; index++) {
    if (!Object.is(newTimes[index], previousTimes[index])) {
      clockChanged = true;
      break;
    }
  }
  if (clockChanged) {
    if (newTimes.length === count) {
      world.setArrayRange(entity, AnimationPlayer, 'times', 0, newTimes);
    } else {
      world.set(entity, AnimationPlayer, { times: newTimes.subarray(0, count) });
    }
  }

  // A rig evaluates every step (or at its AnimationLod rate): joints without a channel
  // return to the reference pose.
  if (activeSlots.length > 0 || rig !== undefined) {
    const step = rig === undefined ? dt : lodStep(world, entity, rig, dt, refresh);
    if (step >= 0)
      tickEntityTargets(world, entity, entityRaw, activeSlots, scratch, rig, step, rootTargetId);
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
  scratch: PoseScratch,
  dt: number,
  needsRoot: boolean,
): ActiveSlot[] {
  const count = scratch.clipCount;
  const masksCount = scratch.masksCount;
  const layersCount = scratch.layersCount;
  const loopsCount = scratch.loopsCount;
  const paused = scratch.paused;
  const defaultLooping = scratch.looping;
  const newTimes = scratch.newTimes;
  const activeSlots: ActiveSlot[] = [];

  for (let i = 0; i < count; i++) {
    const clipHandleRaw = scratch.clips[i] ?? 0;
    if (clipHandleRaw === 0) continue;
    const clipLookup = runtimeAssets(world.assets).resolveAsset<AnimationClip>(clipHandleRaw);
    if (!clipLookup.ok) throw clipLookup.error;
    const clip = clipLookup.value;
    const mask = masksCount === 0 ? undefined : resolveAnimationMask(world, scratch.masks[i] ?? 0);
    const looping = loopsCount === 0 ? defaultLooping : scratch.loops[i] !== 0;

    const speed = scratch.speeds[i] ?? 0;
    const delta = paused ? 0 : speed * dt;
    const time = scratch.times[i] ?? 0;
    const interval =
      needsRoot || hasTimeline(clip)
        ? playbackInterval(clip, clipHandleRaw, i, time, delta, looping)
        : undefined;
    const newTime =
      interval === undefined
        ? advanceSampleTime(i, time, delta, clip.duration, looping)
        : sampleTime(interval.to, clip.duration, looping);
    newTimes[i] = newTime;

    const wRaw = scratch.weights[i] ?? 0;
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
      layer: layersCount === 0 ? 0 : (scratch.layers[i] ?? 0),
    });
  }

  return activeSlots;
}

function validateLayers(
  entity: number,
  clipCount: number,
  layersCount: number,
  layers: Uint8Array,
  rig: RigState | undefined,
): void {
  const fail = (reason: string, slot?: number): never => {
    throw new AnimationBlendError('animation-player-slot-invalid', {
      entity,
      reason,
      ...(slot === undefined ? {} : { slot }),
    });
  };
  if (rig === undefined) fail('layered slots need a rig bound with bindRig');
  if (layersCount !== clipCount) fail('layers must be empty or match clips.length');
  const count = rig?.definition.layers?.length ?? 0;
  for (let slot = 0; slot < layersCount; slot++)
    if ((layers[slot] as number) > count) fail('slot names an undeclared rig layer', slot);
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
  const indices = batch.indices;
  for (let cursor = 0; cursor < indices.length; cursor++) {
    const index = indices[cursor] as number;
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
  rootTargetId: string | undefined,
): void {
  const targetMap = targetMapForPlayer(world, entity);
  if (rig !== undefined && rig.topologyKey !== targetMap)
    refreshRigTopology(world, rig, targetMap).unwrap();

  const { channelSample, clock, weightCell } = scratch;
  let morphAccumulators: Map<number, MorphWeightAccumulator> | undefined;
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
    clock[0] = slot.time;
    const channels = slot.clip.channels;
    for (let chIdx = 0; chIdx < channels.length; chIdx++) {
      // biome-ignore lint/style/noNonNullAssertion: bounded by channels.length
      const channel = channels[chIdx]!;
      const property = channel.property;
      // Custom property tracks are sampled explicitly by game code via sampleChannel (D44).
      if (property === 'property') continue;
      // Rig stages own every TRS channel; this loop keeps morph tracks.
      if (rig !== undefined && property !== 'weights') continue;
      const weight =
        mask === undefined
          ? slot.weight
          : slot.weight * animationMaskWeight(mask, channel.targetId);
      if (weight <= 0) continue;
      const sampled = sampleSlotChannel(slot.clip, channel, clock, rootTargetId, channelSample);
      if (sampled === undefined) continue;
      const target = resolveChannelTargetForSlot(
        world,
        entityRaw,
        slot,
        chIdx,
        channel.targetId,
        property,
        sampled.length,
        targetMap,
        resolvedTargets,
      );
      if (target === undefined) continue;
      const targetRaw = target.entity as number;

      if (property === 'weights') {
        morphAccumulators ??= new Map();
        if (
          foldMorphWeights(world, morphAccumulators, targetRaw, sampled, weight) &&
          slotCoverage !== undefined
        )
          recordSlotCoverage(slotCoverage, slotIdx, channel.targetId, property, chIdx);
        continue;
      }

      const acc = jointAccumulator(scratch, target);
      weightCell[0] = weight;
      if (property === 'rotation') foldRotation(acc, sampled, weightCell);
      else if (property === 'translation') foldTranslation(acc, sampled, weightCell);
      else foldScale(acc, sampled, weightCell);

      if (slotCoverage !== undefined) {
        recordSlotCoverage(slotCoverage, slotIdx, channel.targetId, property, chIdx);
      }
    }
  }

  if (slotCoverage !== undefined) {
    emitMissingOnSomeSlotWarns(world, entityRaw, activeSlots, slotCoverage);
  }

  if (rig !== undefined)
    evaluateRig(world, rig, entityRaw, activeSlots, rootTargetId, targetMap, dt);
  for (let index = 0; index < scratch.targets.length; index++) {
    const targetIndex = scratch.targets[index];
    const acc = targetIndex === undefined ? undefined : scratch.joints[targetIndex];
    if (acc !== undefined) writeAccumulator(world, acc.target, acc, scratch);
  }
  flushMorphAccumulators(world, morphAccumulators);
}

function flushMorphAccumulators(
  world: World,
  morphAccumulators: Map<number, MorphWeightAccumulator> | undefined,
): void {
  if (morphAccumulators === undefined) return;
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
  clock: Float64Array,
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
  return sampleChannelAt(channel.sampler, clock, channel.property, out);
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

function resolveChannelTargetForSlot(
  world: World,
  entityRaw: number,
  slot: ActiveSlot,
  chIdx: number,
  targetId: string,
  property: AnimationTransformChannel['property'],
  sampleLength: number,
  targetMap: TargetMap,
  resolvedTargets: readonly (ResolvedTarget | undefined)[] | undefined,
): ResolvedTarget | undefined {
  if (property === 'weights') {
    return resolveChannelTarget(
      world,
      entityRaw,
      slot.clipHandleRaw,
      chIdx,
      targetId,
      property,
      sampleLength,
      targetMap,
    );
  }
  if (resolvedTargets !== undefined) return resolvedTargets[chIdx];
  return resolveChannelTarget(
    world,
    entityRaw,
    slot.clipHandleRaw,
    chIdx,
    targetId,
    property,
    undefined,
    targetMap,
  );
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
// Weight crosses the call in weightCell[0] so non-inlined calls never box a double.
function foldTranslation(acc: JointAccumulator, sampled: number[], weightCell: Float64Array): void {
  if (sampled.length < 3) return;
  const weight = weightCell[0] as number;
  const v = acc.v;
  v[0] = (v[0] as number) + weight * (sampled[0] as number);
  v[1] = (v[1] as number) + weight * (sampled[1] as number);
  v[2] = (v[2] as number) + weight * (sampled[2] as number);
  v[3] = (v[3] as number) + weight;
}

function foldRotation(acc: JointAccumulator, sampled: number[], weightCell: Float64Array): void {
  if (sampled.length < 4) return;
  const weight = weightCell[0] as number;
  const v = acc.v;
  const qx = sampled[0] as number;
  const qy = sampled[1] as number;
  const qz = sampled[2] as number;
  const qw = sampled[3] as number;
  let s = weight;
  if (v[12] === 0) {
    v[4] = qx;
    v[5] = qy;
    v[6] = qz;
    v[7] = qw;
  } else if (
    (v[4] as number) * qx + (v[5] as number) * qy + (v[6] as number) * qz + (v[7] as number) * qw <
    0
  ) {
    s = -weight;
  }
  v[8] = (v[8] as number) + s * qx;
  v[9] = (v[9] as number) + s * qy;
  v[10] = (v[10] as number) + s * qz;
  v[11] = (v[11] as number) + s * qw;
  v[12] = (v[12] as number) + weight;
}

function foldScale(acc: JointAccumulator, sampled: number[], weightCell: Float64Array): void {
  if (sampled.length < 3) return;
  const weight = weightCell[0] as number;
  const v = acc.v;
  v[13] = (v[13] as number) + weight * (sampled[0] as number);
  v[14] = (v[14] as number) + weight * (sampled[1] as number);
  v[15] = (v[15] as number) + weight * (sampled[2] as number);
  v[16] = (v[16] as number) + weight;
}

function writeAccumulator(
  world: World,
  target: EntityHandle,
  acc: JointAccumulator,
  scratch: PoseScratch,
): void {
  const { pos, quat, scale, stored } = scratch;
  const v = acc.v;
  let fields = 0;
  const wPos = v[3] as number;
  if (wPos > 0) {
    if (wPos === 1) {
      pos[0] = v[0] as number;
      pos[1] = v[1] as number;
      pos[2] = v[2] as number;
    } else {
      pos[0] = (v[0] as number) / wPos;
      pos[1] = (v[1] as number) / wPos;
      pos[2] = (v[2] as number) / wPos;
    }
    if (transformValuesChanged(world, target, 'pos', pos, stored)) fields |= 1;
  }
  const wQuat = v[12] as number;
  if (wQuat > 0) {
    let qx = v[8] as number;
    let qy = v[9] as number;
    let qz = v[10] as number;
    let qw = v[11] as number;
    let lenSq = qx * qx + qy * qy + qz * qz + qw * qw;
    if (!(lenSq > 0 && Number.isFinite(lenSq))) {
      qx /= wQuat;
      qy /= wQuat;
      qz /= wQuat;
      qw /= wQuat;
      lenSq = qx * qx + qy * qy + qz * qz + qw * qw;
    }
    if (lenSq > 0) {
      const len = Math.sqrt(lenSq);
      quat[0] = qx / len;
      quat[1] = qy / len;
      quat[2] = qz / len;
      quat[3] = qw / len;
      if (transformValuesChanged(world, target, 'quat', quat, stored)) fields |= 2;
    }
  }
  const wScale = v[16] as number;
  if (wScale > 0) {
    if (wScale === 1) {
      scale[0] = v[13] as number;
      scale[1] = v[14] as number;
      scale[2] = v[15] as number;
    } else {
      scale[0] = (v[13] as number) / wScale;
      scale[1] = (v[14] as number) / wScale;
      scale[2] = (v[15] as number) / wScale;
    }
    if (transformValuesChanged(world, target, 'scale', scale, stored)) fields |= 4;
  }
  // Write directly into Transform inline columns without constructing partial objects or temporary views.
  if (fields & 1) world.setArrayRange(target, Transform, 'pos', 0, pos);
  if (fields & 2) world.setArrayRange(target, Transform, 'quat', 0, quat);
  if (fields & 4) world.setArrayRange(target, Transform, 'scale', 0, scale);
}

function transformValuesChanged(
  world: World,
  target: EntityHandle,
  field: 'pos' | 'quat' | 'scale',
  values: Float32Array,
  stored: Float32Array,
): boolean {
  const length = values.length;
  if (world[worldRead].copyArray(target, Transform, field, stored) !== length) return true;
  for (let index = 0; index < length; index++) {
    const value = values[index] as number;
    const current = stored[index] as number;
    if (!(value === current && (value !== 0 || 1 / value === 1 / current))) return true;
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
  readonly interval: PlaybackInterval | undefined;
  readonly layer: number;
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
  readonly clock: Float64Array;
  readonly weightCell: Float64Array;
  readonly pos: Float32Array;
  readonly quat: Float32Array;
  readonly scale: Float32Array;
  readonly stored: Float32Array;
  clipCount: number;
  timesCount: number;
  weightsCount: number;
  speedsCount: number;
  masksCount: number;
  layersCount: number;
  loopsCount: number;
  paused: boolean;
  looping: boolean;
  clips: Uint32Array;
  times: Float64Array;
  newTimes: Float64Array;
  weights: Float32Array;
  speeds: Float32Array;
  masks: Uint32Array;
  layers: Uint8Array;
  loops: Uint8Array;
}

const poseScratchByWorld = new WeakMap<World, PoseScratch[]>();

function ensurePlayerScratchCapacity(
  scratch: PoseScratch,
  clipCount: number,
  timesCount: number,
  weightsCount: number,
  speedsCount: number,
  masksCount: number,
  layersCount: number,
  loopsCount: number,
): void {
  if (clipCount > scratch.clips.length) scratch.clips = new Uint32Array(clipCount);
  if (timesCount > scratch.times.length) {
    scratch.times = new Float64Array(timesCount);
    scratch.newTimes = new Float64Array(timesCount);
  }
  if (weightsCount > scratch.weights.length) scratch.weights = new Float32Array(weightsCount);
  if (speedsCount > scratch.speeds.length) scratch.speeds = new Float32Array(speedsCount);
  if (masksCount > scratch.masks.length) scratch.masks = new Uint32Array(masksCount);
  if (layersCount > scratch.layers.length) scratch.layers = new Uint8Array(layersCount);
  if (loopsCount > scratch.loops.length) scratch.loops = new Uint8Array(loopsCount);
}

function createPoseScratch(): PoseScratch {
  const pos = new Float32Array(3);
  const quat = new Float32Array([0, 0, 0, 1]);
  const scale = new Float32Array([1, 1, 1]);
  return {
    entities: [],
    targets: [],
    joints: [],
    generation: 0,
    channelSample: [],
    clock: new Float64Array(1),
    weightCell: new Float64Array(1),
    pos,
    quat,
    scale,
    stored: new Float32Array(4),
    clipCount: 0,
    timesCount: 0,
    weightsCount: 0,
    speedsCount: 0,
    masksCount: 0,
    layersCount: 0,
    loopsCount: 0,
    paused: false,
    looping: false,
    clips: EMPTY_U32,
    times: EMPTY_F64,
    newTimes: EMPTY_F64,
    weights: EMPTY_F32,
    speeds: EMPTY_F32,
    masks: EMPTY_U32,
    layers: EMPTY_U8,
    loops: EMPTY_U8,
  };
}

const resetAccumulator = (acc: JointAccumulator): void => {
  acc.v.fill(0);
};

const createAccumulator = (): JointAccumulator => ({
  generation: -1,
  target: 0 as EntityHandle,
  v: new Float64Array(17),
});

export const AdvanceAnimationPlayer: System<readonly []> = defineSystem({
  name: 'advanceAnimationPlayer',
  commands: 'none',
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
