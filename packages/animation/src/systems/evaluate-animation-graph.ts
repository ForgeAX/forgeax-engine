import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, System, World } from '@forgeax/engine-ecs';
import {
  defineSystem,
  FixedTime,
  FixedUpdate,
  type ScheduleToken,
  Time,
  Update,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import type { AnimationClip, AnimationGraph, AssetHandle } from '@forgeax/engine-types';
import { err, ok, toShared } from '@forgeax/engine-types';
import { resolveAnimationMask } from '../animation-mask';
import { AnimationPlayer } from '../animation-player';
import { AnimationBlendError } from '../errors';
import {
  clearPlaybackIntervals,
  type PlaybackInterval,
  playbackInterval,
  sampleTime,
  stageGraphIntervals,
} from '../playback-interval';
import { resolveAnimationAsset } from '../resolve-animation-asset';
import { AnimationGraphEvaluation, AnimationPlayback } from '../system-order';
import { collectTimelineEvents } from '../timeline';

function readAt(arr: ArrayLike<number>, i: number, dflt: number): number {
  return i >= 0 && i < arr.length ? (arr[i] ?? dflt) : dflt;
}

/** Evaluate every graph-carrying AnimationPlayer for one frame into derived N-slot columns. */
export function evaluateAnimationGraph(world: World, dt: number): void {
  if (!world.frameArena.isActive) {
    world
      .withFrameArena(() => {
        try {
          evaluateAnimationGraph(world, dt);
          return ok(undefined);
        } catch (error) {
          return err(error);
        }
      })
      .unwrap();
    return;
  }
  clearPlaybackIntervals(world);
  const query = world.query({ with: [AnimationPlayer] }).unwrap();

  const entities: EntityHandle[] = [];
  for (const span of query.spans().unwrap()) {
    for (let i = 0; i < span.length; i++) entities.push(span.entities[i] as EntityHandle);
  }
  for (const entity of entities) evaluateOneEntity(world, entity, dt);
}

function evaluateOneEntity(world: World, entityRaw: number, dt: number): void {
  const entity = entityRaw as EntityHandle;
  const graphRaw = world[worldRead].getFieldValue(entity, AnimationPlayer, 'graph');
  if (graphRaw === undefined || graphRaw === 0) return;
  const apRes = world.get(entity, AnimationPlayer);
  if (!apRes.ok) return;
  const ap = apRes.value;

  const graphLookup = runtimeAssets(world.assets).resolveAsset<AnimationGraph>(graphRaw);
  if (!graphLookup.ok) throw graphLookup.error;
  const graph = graphLookup.value;
  const nodes = graph.nodes;
  if (nodes.length === 0) return;

  if (ap.nodeMasks.length > nodes.length) {
    throw new AnimationBlendError('animation-player-mask-length-mismatch', {
      entity: entityRaw,
      field: 'nodeMasks',
      expectedLength: nodes.length,
      actualLength: ap.nodeMasks.length,
    });
  }
  for (let i = 0; i < ap.nodeMasks.length; i++) {
    const handle = ap.nodeMasks[i] ?? 0;
    if (handle === 0) continue;
    if (nodes[i]?.type !== 'clip') {
      throw new AnimationBlendError('animation-mask-invalid', {
        reason: 'nodeMasks may only name clip nodes',
        index: i,
      });
    }
    resolveAnimationMask(world, handle);
  }

  const clipNodeIndices: number[] = [];
  const clipHandles: AssetHandle<'animation-clip'>[] = [];
  const clips: AnimationClip[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node?.type !== 'clip') continue;
    const clipLookup = resolveAnimationAsset<AnimationClip>(world, node.clip, 'animation-clip');
    if (!clipLookup.ok) throw clipLookup.error;
    clipNodeIndices.push(i);
    clipHandles.push(clipLookup.value.handle);
    clips.push(clipLookup.value.asset);
  }

  const effByNode = world.frameArena.alloc(Float64Array, nodes.length).unwrap();
  effByNode.fill(0);
  const reach = world.frameArena.alloc(Uint8Array, nodes.length).unwrap();
  reach.fill(0);
  foldGraphWeights(nodes, ap.nodeWeights, graph.root, effByNode, reach);

  const newNodeTimes = world.frameArena.alloc(Float64Array, nodes.length).unwrap();
  for (let i = 0; i < nodes.length; i++) newNodeTimes[i] = readAt(ap.nodeTimes, i, 0);
  const intervals: PlaybackInterval[] = [];
  for (let k = 0; k < clipNodeIndices.length; k++) {
    const nodeIndex = clipNodeIndices[k] as number;
    const clip = clips[k] as AnimationClip;
    const interval = playbackInterval(
      clip,
      clipHandles[k] ?? 0,
      k,
      readAt(ap.nodeTimes, nodeIndex, 0),
      ap.paused ? 0 : readAt(ap.nodeSpeeds, nodeIndex, 0) * dt,
      ap.looping,
    );
    intervals.push(markAdditive(interval, reach[nodeIndex] === 1));
    newNodeTimes[nodeIndex] = sampleTime(interval.to, clip.duration, ap.looping);
  }

  const slotCount = clipNodeIndices.length;
  const times = world.frameArena.alloc(Float64Array, slotCount).unwrap();
  const weights = world.frameArena.alloc(Float32Array, slotCount).unwrap();
  const speeds = world.frameArena.alloc(Float32Array, slotCount).unwrap();
  const masks =
    ap.nodeMasks.length === 0
      ? []
      : clipNodeIndices.map((nodeIndex) => ap.nodeMasks[nodeIndex] ?? toShared<'AnimationMask'>(0));
  for (let k = 0; k < slotCount; k++) {
    const nodeIndex = clipNodeIndices[k] as number;
    weights[k] = effByNode[nodeIndex] ?? 0;
    times[k] = newNodeTimes[nodeIndex] ?? 0;
    speeds[k] = 0;
  }

  collectTimelineEvents(
    entity,
    intervals.filter((_, slot) => (weights[slot] ?? 0) > 0),
  );
  stageGraphIntervals(world, entity, intervals);
  world.set(entity, AnimationPlayer, {
    clips: clipHandles,
    times,
    weights,
    speeds,
    masks,
    nodeTimes: newNodeTimes,
  });
}

function markAdditive(interval: PlaybackInterval, additive: boolean): PlaybackInterval {
  return additive ? { ...interval, additive } : interval;
}

/**
 * Fold effective clip weights from the root. `reach` marks 1 for clips reached only
 * through additive branches and 2 for clips reached by a base path.
 */
function foldGraphWeights(
  nodes: AnimationGraph['nodes'],
  nodeWeights: ArrayLike<number>,
  root: number,
  effByNode: Float64Array,
  reach: Uint8Array,
): void {
  const runtimeWeight = (n: number): number => readAt(nodeWeights, n, 1);
  const evalNode = (nodeIndex: number, incoming: number, additive: boolean): void => {
    const node = nodes[nodeIndex];
    if (node === undefined) return;
    const eff = incoming * runtimeWeight(nodeIndex) * node.weight;
    if (node.type === 'clip') {
      effByNode[nodeIndex] = (effByNode[nodeIndex] ?? 0) + eff;
      reach[nodeIndex] = additive ? Math.max(reach[nodeIndex] ?? 0, 1) : 2;
    } else if (node.type === 'blend') {
      let total = 0;
      for (const child of node.children)
        total += runtimeWeight(child) * (nodes[child]?.weight ?? 0);
      if (total > 0) for (const child of node.children) evalNode(child, eff / total, additive);
    } else {
      // An additive branch contributes its delta from time 0 on top of the base.
      evalNode(node.base, eff, additive);
      for (const layer of node.additive) evalNode(layer, eff, true);
    }
  };
  evalNode(root, 1, false);
}

export const EvaluateAnimationGraph: System<readonly []> = defineSystem({
  name: 'evaluateAnimationGraph',
  sets: [AnimationGraphEvaluation],
  queries: [],
  before: [AnimationPlayback],
  fn: (world) => {
    evaluateAnimationGraph(world, world.getResource(Time).delta);
  },
});

export function registerEvaluateAnimationGraph(
  world: World,
  schedule: ScheduleToken = Update,
): () => void {
  world.addSystem(schedule, EvaluateAnimationGraph).unwrap();
  if (schedule === FixedUpdate) {
    world
      .replaceSystem(schedule, EvaluateAnimationGraph, {
        ...EvaluateAnimationGraph,
        fn: (world) => evaluateAnimationGraph(world, world.getResource(FixedTime).delta),
      })
      .unwrap();
  }
  return () => {
    world.removeSystem(schedule, EvaluateAnimationGraph);
  };
}
