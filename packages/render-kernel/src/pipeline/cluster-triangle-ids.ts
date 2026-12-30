import {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_SELECTED_DRAW_OFFSET,
  type ClusterLodBatchDispatchPlan,
  type ClusterLodPreparedViewPlan,
  type PreparedVisibilityViewPlan,
} from '@forgeax/engine-shader/kernel-frame';
import type { BufferId } from '../handles.js';

// Internal viewport request. Keep it out of the public frame and readback contracts.
export const clusterTriangleIds = Symbol('clusterTriangleIds');

export function forEachClusterTriangleRange(
  vb: PreparedVisibilityViewPlan,
  cl: ClusterLodPreparedViewPlan,
  batches: Map<BufferId, ClusterLodBatchDispatchPlan>,
  visit: (
    firstHit: number,
    count: number,
    firstMeta: number,
    batch: ClusterLodBatchDispatchPlan,
  ) => void,
): void {
  // Selected indirect draws are contiguous per batch. Split a run whenever
  // filtering skipped a slot. Never address fallback rows or retained metadata.
  batches.clear();
  for (const d of cl.dispatches) if (d.emitDebugMeta) batches.set(d.outputIndexBuffer, d);
  for (let i = 0; i < vb.rasterDraws.length; i++) {
    const draw = vb.rasterDraws[i];
    if (!draw?.rawIndexBufferId || draw.indirectByteOffset === undefined) continue;
    const batch = batches.get(draw.rawIndexBufferId);
    if (!batch || draw.indirectBuffer !== batch.drawPairsBuffer) continue;
    const slot =
      (draw.indirectByteOffset - CLUSTER_LOD_SELECTED_DRAW_OFFSET) / CLUSTER_LOD_DRAW_PAIR_BYTES;
    if (!Number.isInteger(slot) || slot < 0 || slot >= batch.batchSize) continue;
    let count = 1;
    while (i + count < vb.rasterDraws.length) {
      const next = vb.rasterDraws[i + count];
      if (
        next?.rawIndexBufferId !== draw.rawIndexBufferId ||
        next.indirectBuffer !== draw.indirectBuffer ||
        next.indirectByteOffset !== draw.indirectByteOffset + count * CLUSTER_LOD_DRAW_PAIR_BYTES
      )
        break;
      count++;
    }
    visit(draw.drawRowIndex + 1, count, slot * batch.debugTriStride, batch);
    i += count - 1;
  }
  batches.clear();
}
