import type { BufferId, MeshId } from '../kernel-primitives.js';
import { CLUSTER_LOD_VISIBLE_RECORD_BYTES } from './cluster-lod-hierarchy.js';
import { CLUSTER_LOD_HZB_MAX_ROWS } from './cluster-lod-hzb.js';
import {
  CLUSTER_LOD_DEBUG_TRI_STRIDE_ALIGN,
  CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES,
  CLUSTER_LOD_DECISION_STRIDE_ALIGN_U32,
  CLUSTER_LOD_DEFAULT_TIER_SAFETY_MULTIPLIER,
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
  CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32,
  CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
  CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES,
  CLUSTER_LOD_TIER_SMALL_MAX_INDICES,
  type ClusterLodRejectionReason,
} from './cluster-lod-types.js';
import { CLUSTER_LOD_SELECT_UNIFORM_BYTES } from './cluster-lod-wgsl.js';

export interface IndexPoolLayout {
  readonly kind: 'budget' | 'tier';
  readonly rowIndices: number;
}

export interface AssetBatchLayout {
  readonly pool: IndexPoolLayout | undefined;
  readonly emitWorkgroupsX: number;
  readonly tierIndex: 0 | 1 | 2 | 3;
  readonly cap: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly debugTriStride: number;
  readonly maxBatchSize: number;
  readonly hardMaxBatchSize: number;
}

export interface TierRowBounds {
  readonly tierIndex: 0 | 1 | 2 | 3;
  readonly slotLogicalCap: number;
  readonly tierStrideU32: number;
}

export interface BatchLayoutAssetRef {
  readonly meshId: MeshId;
  readonly generation: number;
  readonly outputCapacity: number;
  readonly tables: {
    readonly groupCount: number;
    readonly clusterCount: number;
  };
  readonly levelRanges: readonly (readonly [number, number])[];
}

export interface BatchLayoutPoolConfig {
  readonly compactVisibleReferences?: boolean | undefined;
  readonly twoPassOcclusion?: boolean | undefined;
  readonly pooledIndexBytesPerRow?: number | undefined;
  readonly shareTierIndexHeadroom?: boolean | undefined;
  readonly tierSafetyMultiplier?: number | undefined;
  readonly outputCapacityOverride?: number | undefined;
}

export interface BatchLayoutReuseState {
  readonly meshId: MeshId;
  readonly assetGeneration: number;
  readonly batchCapacity: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly pooledIndexCapacity?: number | undefined;
  readonly decisionsBuffer: BufferId;
  readonly outputIndexBuffer: BufferId;
  readonly drawPairsBuffer: BufferId;
}

export function nextPow2(value: number): number {
  let cap = 1;
  while (cap < value) cap *= 2;
  return cap;
}

export function alignUp(value: number, alignment: number): number {
  return Math.ceil(Math.max(0, value) / alignment) * alignment;
}

export function tierSafety(safetyMultiplier: number | undefined): number {
  return safetyMultiplier !== undefined && Number.isFinite(safetyMultiplier) && safetyMultiplier > 0
    ? safetyMultiplier
    : CLUSTER_LOD_DEFAULT_TIER_SAFETY_MULTIPLIER;
}

export function selectCapacityTierForCandidate(
  rawEval: { readonly overflow: boolean; readonly selectedIndices: number },
  assetMaxCap: number,
  safetyMultiplier: number | undefined,
  explicitCapacity: boolean,
): { readonly tierIndex: 0 | 1 | 2 | 3; readonly tierStrideU32: number } {
  const fullStride = alignUp(Math.max(4, assetMaxCap), CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32);
  if (fullStride <= CLUSTER_LOD_TIER_SMALL_MAX_INDICES) {
    return { tierIndex: 0, tierStrideU32: fullStride };
  }
  if (rawEval.overflow) {
    return {
      tierIndex: 0,
      tierStrideU32: Math.min(CLUSTER_LOD_TIER_SMALL_MAX_INDICES, fullStride),
    };
  }
  const mult = tierSafety(safetyMultiplier);
  const est = Math.max(
    CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32,
    Math.ceil(rawEval.selectedIndices * mult),
  );
  if (est <= CLUSTER_LOD_TIER_SMALL_MAX_INDICES) {
    return { tierIndex: 0, tierStrideU32: CLUSTER_LOD_TIER_SMALL_MAX_INDICES };
  }
  if (
    est <= CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES &&
    fullStride > CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES
  ) {
    return { tierIndex: 1, tierStrideU32: CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES };
  }
  if (
    est <= CLUSTER_LOD_TIER_LARGE_MAX_INDICES &&
    fullStride > CLUSTER_LOD_TIER_LARGE_MAX_INDICES
  ) {
    return { tierIndex: 2, tierStrideU32: CLUSTER_LOD_TIER_LARGE_MAX_INDICES };
  }
  // An explicit fourth-tier capacity defines the requested buffer layout.
  if (explicitCapacity) return { tierIndex: 3, tierStrideU32: fullStride };
  // Keep the public fourth tier, coalescing large cuts into power-of-2 multiples
  // of 128K triangles (256K..4096K tris = 3..48 MiB) while falling back to linear
  // 128K steps above 48 MiB so cuts within 64 MiB never round past the hard limit.
  const linearStride = alignUp(est, CLUSTER_LOD_TIER_LARGE_MAX_INDICES);
  const units = Math.ceil(est / CLUSTER_LOD_TIER_LARGE_MAX_INDICES);
  const pow2Stride = nextPow2(units) * CLUSTER_LOD_TIER_LARGE_MAX_INDICES;
  const tierStrideU32 =
    pow2Stride * 4 <= CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES ? pow2Stride : linearStride;
  return {
    tierIndex: 3,
    tierStrideU32: Math.min(fullStride, tierStrideU32),
  };
}

function doesAssetExceedWorkgroupLimits(asset: BatchLayoutAssetRef, maxWg: number): boolean {
  if (Math.ceil(asset.tables.groupCount / 64) > maxWg) return true;
  if (Math.ceil(asset.tables.clusterCount / 64) > maxWg) return true;
  for (let l = 0; l < asset.levelRanges.length; l++) {
    const count = asset.levelRanges[l]?.[1] ?? 0;
    if (Math.ceil(count / 64) > maxWg) return true;
  }
  return false;
}

export function indexPoolKey(input: BatchLayoutPoolConfig, debug: boolean): string {
  return !debug &&
    input.compactVisibleReferences &&
    input.twoPassOcclusion &&
    input.pooledIndexBytesPerRow
    ? `:p${input.pooledIndexBytesPerRow}${input.shareTierIndexHeadroom ? `:h${tierSafety(input.tierSafetyMultiplier)}` : ''}`
    : '';
}

export function sharedTierLayout(
  input: BatchLayoutPoolConfig,
  asset: Pick<BatchLayoutAssetRef, 'outputCapacity'>,
  tier: number,
  stride: number,
): IndexPoolLayout | undefined {
  // Below the full-asset clamp, the tier rounded the estimate *up* after
  // multiplying it. Inverting that same multiplier bounds the CPU estimate,
  // not the GPU cut. The GPU still validates each row against its full stride.
  if (
    !input.shareTierIndexHeadroom ||
    tier !== 3 ||
    input.outputCapacityOverride !== undefined ||
    stride >= asset.outputCapacity
  )
    return undefined;
  const rowIndices = Math.ceil(stride / tierSafety(input.tierSafetyMultiplier));
  return rowIndices < stride ? { kind: 'tier', rowIndices } : undefined;
}

export function indexCapacity(
  pool: IndexPoolLayout | undefined,
  rows: number,
  stride: number,
): number {
  if (!pool) return rows * stride;
  // Keep one complete slot's headroom in addition to every row's estimate.
  if (pool.kind === 'tier') return stride + (rows - 1) * pool.rowIndices;
  return Math.max(stride, rows * pool.rowIndices);
}

export function buildClusterLodGroupKey(
  meshId: MeshId,
  generation: number,
  row: Pick<TierRowBounds, 'tierIndex' | 'tierStrideU32'>,
  poolKey: string,
  budgetPoolBytes: number,
  hardMaxBytes: number,
): string {
  const coalescedBudget =
    budgetPoolBytes > 0 &&
    budgetPoolBytes < row.tierStrideU32 * 4 &&
    row.tierStrideU32 * 4 <= hardMaxBytes;
  return coalescedBudget
    ? `${meshId}:${generation}:pool-budget${poolKey}`
    : `${meshId}:${generation}:${row.tierIndex}:${row.tierStrideU32}${poolKey}`;
}

export function buildClusterLodBatchKey(
  viewKey: string,
  meshId: MeshId,
  generation: number,
  layout: Pick<AssetBatchLayout, 'pool' | 'tierIndex' | 'outputStrideU32'>,
  chunkIdx: number,
): string {
  const pool = layout.pool;
  if (pool?.kind === 'budget') {
    return `${viewKey}:m${meshId}:g${generation}:pb${pool.rowIndices}:c${chunkIdx}`;
  }
  const suffix = pool ? `:h${pool.rowIndices}` : '';
  return `${viewKey}:m${meshId}:g${generation}:t${layout.tierIndex}:s${layout.outputStrideU32}${suffix}:c${chunkIdx}`;
}

export function computeAssetBatchLayout(
  asset: BatchLayoutAssetRef,
  tierIndex: 0 | 1 | 2 | 3,
  slotLogicalCap: number,
  tierStrideU32: number,
  needDebug: boolean,
  maxWg: number,
  hardMaxBytes: number,
  overrideBudgetBytes: number | undefined,
  visibleRecords: number,
  pool: IndexPoolLayout | undefined,
): AssetBatchLayout | ClusterLodRejectionReason {
  if (doesAssetExceedWorkgroupLimits(asset, maxWg)) {
    return 'device-limits-insufficient';
  }
  const cap = Math.max(4, slotLogicalCap);
  const outputStrideU32 = alignUp(
    Math.max(cap, tierStrideU32),
    CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32,
  );
  const decisionStrideU32 = alignUp(
    Math.max(2, asset.tables.groupCount + 2),
    CLUSTER_LOD_DECISION_STRIDE_ALIGN_U32,
  );
  const debugTriStride = needDebug
    ? alignUp(Math.max(1, Math.ceil(outputStrideU32 / 3)), CLUSTER_LOD_DEBUG_TRI_STRIDE_ALIGN)
    : 0;

  const outBytes = Math.max(outputStrideU32 * 4, visibleRecords * CLUSTER_LOD_VISIBLE_RECORD_BYTES);
  const decBytes = decisionStrideU32 * 4;
  const dbgBytes = debugTriStride * CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES;
  if (outBytes > hardMaxBytes || decBytes > hardMaxBytes || dbgBytes > hardMaxBytes) {
    return 'output-capacity-exceeded';
  }

  const computeCap = (budget: number): number => {
    const rowBytes =
      pool?.kind === 'budget'
        ? Math.max(4 * pool.rowIndices, visibleRecords * CLUSTER_LOD_VISIBLE_RECORD_BYTES)
        : outBytes;
    const byOut = Math.min(
      pool ? CLUSTER_LOD_HZB_MAX_ROWS : maxWg,
      Math.max(1, Math.floor(budget / rowBytes)),
    );
    const byDec = Math.max(1, Math.floor(budget / decBytes));
    const byDbg = dbgBytes > 0 ? Math.max(1, Math.floor(budget / dbgBytes)) : maxWg;
    const bySel = Math.max(1, Math.floor(hardMaxBytes / CLUSTER_LOD_SELECT_UNIFORM_BYTES));
    const byDraw = Math.max(1, Math.floor(hardMaxBytes / CLUSTER_LOD_DRAW_PAIR_BYTES));
    return Math.max(1, Math.min(maxWg, byOut, byDec, byDbg, bySel, byDraw));
  };

  const hardMaxBatchSize = computeCap(hardMaxBytes);
  const effBudget =
    overrideBudgetBytes !== undefined && overrideBudgetBytes > 0
      ? Math.min(hardMaxBytes, Math.floor(overrideBudgetBytes))
      : hardMaxBytes;
  return {
    tierIndex,
    pool,
    cap,
    decisionStrideU32,
    outputStrideU32,
    debugTriStride,
    emitWorkgroupsX: Math.min(maxWg, Math.max(1, Math.ceil(asset.tables.clusterCount / 4))),
    maxBatchSize: computeCap(effBudget),
    hardMaxBatchSize,
  };
}

export function summarizeRowBounds(rows: readonly TierRowBounds[]): TierRowBounds {
  const first = rows[0] as TierRowBounds;
  let tierIndex = first.tierIndex;
  let slotLogicalCap = first.slotLogicalCap;
  let tierStrideU32 = first.tierStrideU32;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i] as TierRowBounds;
    if (row.tierIndex > tierIndex) tierIndex = row.tierIndex;
    if (row.slotLogicalCap > slotLogicalCap) slotLogicalCap = row.slotLogicalCap;
    if (row.tierStrideU32 > tierStrideU32) tierStrideU32 = row.tierStrideU32;
  }
  return { tierIndex, slotLogicalCap, tierStrideU32 };
}

export function tightenBudgetChunkLayout(
  groupLayout: AssetBatchLayout,
  chunk: readonly TierRowBounds[],
): AssetBatchLayout {
  if (groupLayout.pool?.kind !== 'budget') return groupLayout;
  const bounds = summarizeRowBounds(chunk);
  const cap = Math.max(4, bounds.slotLogicalCap);
  const outputStrideU32 = alignUp(
    Math.max(cap, bounds.tierStrideU32),
    CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32,
  );
  if (
    bounds.tierIndex === groupLayout.tierIndex &&
    cap === groupLayout.cap &&
    outputStrideU32 === groupLayout.outputStrideU32
  ) {
    return groupLayout;
  }
  return { ...groupLayout, tierIndex: bounds.tierIndex, cap, outputStrideU32 };
}

export function canReuseBatchCoreBuffers(
  st: BatchLayoutReuseState,
  asset: Pick<BatchLayoutAssetRef, 'meshId' | 'generation'>,
  batchSize: number,
  layout: AssetBatchLayout,
  orthographicCutOnly: boolean,
): boolean {
  const outputFits =
    layout.pool?.kind === 'budget'
      ? st.pooledIndexCapacity !== undefined &&
        st.pooledIndexCapacity >= indexCapacity(layout.pool, batchSize, layout.outputStrideU32)
      : st.outputStrideU32 >= layout.outputStrideU32;
  return (
    st.meshId === asset.meshId &&
    st.assetGeneration === asset.generation &&
    st.batchCapacity >= batchSize &&
    // Lazy debug allocation covers every cached slot, including spare capacity.
    st.batchCapacity <= layout.hardMaxBatchSize &&
    st.decisionStrideU32 >= layout.decisionStrideU32 &&
    (orthographicCutOnly
      ? st.decisionsBuffer === 0
      : st.outputIndexBuffer !== 0 && st.drawPairsBuffer !== 0 && outputFits)
  );
}
