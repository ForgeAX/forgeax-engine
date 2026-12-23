import type { BufferId } from '../kernel-primitives.js';
import type { ClusterLodPreparedViewPlan } from './cluster-lod-controller.js';
import {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
  type ClusterLodGpuInstanceReadback,
  type ClusterLodPreparedInstanceDraw,
} from './cluster-lod-types.js';

// One bit per encoder family, independently for each half of a draw pair.
// Recording an indirect call does not imply that its instance count is nonzero.
const consumers = {
  depth: 1,
  recovery: 2,
  velocity: 4,
  forward: 8,
  gbuffer: 16,
  coverage: 32,
  materialClass: 64,
  sceneData: 128,
} as const;
export type ClusterLodConsumer = keyof typeof consumers;
const names = Object.keys(consumers) as ClusterLodConsumer[];

export function recordClusterLodConsumer(
  draw: ClusterLodPreparedInstanceDraw,
  consumer: ClusterLodConsumer,
  fallback: boolean,
): void {
  if (draw.encodedConsumers === undefined) return;
  draw.encodedConsumers |= consumers[consumer] << (fallback ? 8 : 0);
}

type MainDraw = NonNullable<ClusterLodGpuInstanceReadback['mainDraw']>;

// Called only on explicit counter readback, before the first await. Match by
// buffer and byte offset, not scene order or an asset shared by several batches.
export function snapshotClusterLodConsumers(
  draws: readonly ClusterLodPreparedInstanceDraw[],
  occlusion?: ClusterLodPreparedViewPlan['occlusion'],
) {
  const byBuffer = new Map<BufferId, MainDraw[]>();
  for (const d of draws) {
    if (d.fallbackOnly) continue;
    const slot = d.selectedDrawByteOffset / CLUSTER_LOD_DRAW_PAIR_BYTES;
    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      d.fallbackDrawByteOffset !== d.selectedDrawByteOffset + CLUSTER_LOD_FALLBACK_DRAW_OFFSET
    )
      continue;
    let slots = byBuffer.get(d.drawPairBuffer);
    if (!slots) {
      slots = [];
      byBuffer.set(d.drawPairBuffer, slots);
    }
    const mask = d.encodedConsumers ?? 0;
    slots[slot] = {
      objectId: d.objectId,
      sceneRow: d.sceneRow,
      submeshIndex: d.submeshIndex ?? 0,
      fallbackRangeIndexCount: d.fallbackIndexCount,
      hzbEligible: occlusion?.isCandidate(d.objectId) ?? false,
      outputCapacity: d.outputCapacity,
      ...(d.pooledIndexCapacity !== undefined
        ? { pooledIndexCapacity: d.pooledIndexCapacity }
        : {}),
      selectedPasses: names.filter((name) => (mask & consumers[name]) !== 0),
      fallbackPasses: names.filter((name) => (mask & (consumers[name] << 8)) !== 0),
    };
  }
  return byBuffer;
}
