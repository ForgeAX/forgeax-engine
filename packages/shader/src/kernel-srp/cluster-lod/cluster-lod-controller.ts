// Runtime GPU-Driven Cluster LOD v2 controller:
// - Strict ClusterLodAssetTables validation & generation-guarded immutable GPU uploads
// - Section 06 view/instance admission (single topology, single opaque material, rigid + uniform positive scale)
// - Per-(view, asset, capacityTier, chunk) 2D-batched dynamic GPU buffer pooling, 192-index stride alignment & recovery
// - Zero-latency CPU cut-signature mirror keyed per (view, objectId, meshId, generation) + split CPU/memory diagnostics

import { analyzeSurfaceV1Module } from '../../kernel/standard-material-lobes-wgsl.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  RenderKernelExecutionTarget,
} from '../kernel-interfaces.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../kernel-primitives.js';
import {
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '../scene-delta.js';
import { extractFrustumPlanes } from '../shadow-cache.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import { snapshotClusterLodConsumers } from './cluster-lod-consumers.js';
import {
  buildClusterLodHierarchy,
  buildOrthographicGroupErrors,
  CLUSTER_LOD_VISIBLE_RECORD_BYTES,
  type ClusterLodHierarchyData,
} from './cluster-lod-hierarchy.js';
import { CLUSTER_LOD_HZB_MAX_ROWS, ClusterLodHzb, canOcclude } from './cluster-lod-hzb.js';
import {
  groupMultiMaterialCandidatesIntoTuples,
  type ValidatedClusterLodMaterialPack,
  validateAndPackClusterLodMaterialTables,
} from './cluster-lod-multimaterial.js';
import {
  buildOrthographicSummaryTable,
  type OrthographicSummaryTable,
  selectOrthographicSummary,
} from './cluster-lod-orthographic-summary.js';
import {
  buildClusterLodAssetTierProxy,
  type ClusterLodAssetTierProxy,
  estimateInstanceCutFromTierProxy,
} from './cluster-lod-tier-proxy.js';
import {
  buildClusterLodEmitVisibleWgsl,
  buildClusterLodTraverseWgsl,
  CLUSTER_LOD_EMIT_VISIBLE_BGL,
  CLUSTER_LOD_INDEX_POOL_BGL,
  CLUSTER_LOD_INDEX_POOL_WGSL,
  CLUSTER_LOD_TRAVERSE_BGL,
  CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES,
  packClusterLodFrustumUniform,
} from './cluster-lod-traversal-wgsl.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_COUNTERS_STRIDE_BYTES,
  CLUSTER_LOD_DEBUG_TRI_STRIDE_ALIGN,
  CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES,
  CLUSTER_LOD_DECISION_STRIDE_ALIGN_U32,
  CLUSTER_LOD_DEFAULT_TIER_SAFETY_MULTIPLIER,
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
  CLUSTER_LOD_GROUP_FLAG_DISABLED,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  CLUSTER_LOD_LEVEL_STRIDE_BYTES,
  CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32,
  CLUSTER_LOD_SELECTED_DRAW_OFFSET,
  CLUSTER_LOD_SLICE_ALIGN_BYTES,
  CLUSTER_LOD_TIER_LARGE_MAX_INDICES,
  CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES,
  CLUSTER_LOD_TIER_SMALL_MAX_INDICES,
  type ClusterLodAssetTables,
  type ClusterLodCpuSelectionMode,
  type ClusterLodFrameDiagnostics,
  type ClusterLodGpuBatchReadback,
  type ClusterLodGpuInstanceReadback,
  type ClusterLodGpuReadbackSnapshot,
  type ClusterLodGpuTraversalMode,
  type ClusterLodGpuViewReadback,
  type ClusterLodMotionHistoryMode,
  type ClusterLodPreparedInstanceDraw,
  type ClusterLodRejectionReason,
  type ClusterLodViewDiagnostics,
  type ClusterLodViewInput,
} from './cluster-lod-types.js';
import {
  buildClusterLodDebugRasterWgsl,
  buildClusterLodDecideWgsl,
  buildClusterLodEmitWgsl,
  buildClusterLodFinishWgsl,
  buildClusterLodInitWgsl,
  CLUSTER_LOD_DEBUG_HIT_BGL,
  CLUSTER_LOD_DEBUG_RASTER_BGL,
  CLUSTER_LOD_DECIDE_BGL,
  CLUSTER_LOD_EMIT_BGL,
  CLUSTER_LOD_FINISH_BGL,
  CLUSTER_LOD_INIT_BGL,
  CLUSTER_LOD_SELECT_UNIFORM_BYTES,
  packClusterLodBatchUniform,
  packClusterLodLevelUniform,
  packClusterLodSelectUniform,
  projectClusterLodSphereCpu,
} from './cluster-lod-wgsl.js';

const GPU_USAGE_STORAGE_COPY_DST_SRC = 0x0080 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_INDEX_COPY_DST_SRC = 0x0080 | 0x0010 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC = 0x0080 | 0x0100 | 0x0008 | 0x0004;

const DEFAULT_TARGET_PIXELS_PER_EDGE = 1.5;
const DEFAULT_SHADOW_TARGET_PIXELS_PER_EDGE = 3.0;
const DEFAULT_MAX_WORKGROUPS_PER_DIM = 65535;
const RIGID_SCALE_EPS = 1e-3;
const RIGID_ORTHO_EPS = 1e-3;
const CUT_SIG_OVERFLOW = -1;

export interface RegisteredClusterLodHierarchyGpu {
  readonly data: ClusterLodHierarchyData;
  readonly nodesBuffer: BufferId;
  readonly leafIdsBuffer: BufferId;
  readonly bufferBytes: number;
}

export interface RegisteredClusterLodAsset {
  readonly meshId: MeshId;
  readonly generation: number;
  readonly tables: ClusterLodAssetTables;
  readonly sectionCount: number;
  readonly materialSlots: readonly number[];
  readonly fallbackSubmeshes: ValidatedClusterLodMaterialPack['fallbackSubmeshes'];
  readonly groupLevelZeroBased: boolean;
  readonly maxLodLevel: number;
  readonly outputCapacity: number;
  staticBufferBytes: number;
  tierProxy?: ClusterLodAssetTierProxy | undefined;
  hierarchy?: RegisteredClusterLodHierarchyGpu | undefined;
  readonly levelRanges: readonly (readonly [number, number])[];
  readonly levelUniformBytes: readonly Uint8Array[];
  readonly groupsBuffer: BufferId;
  readonly clustersBuffer: BufferId;
  readonly inputsBuffer: BufferId;
  readonly sourceIndicesBuffer: BufferId;
  readonly fallbackIndexBuffer: BufferId;
}

// The selection shader ignores the world transform and camera for flat orthographic
// views. Its remaining inputs are the exact packed words from uniformScale through
// overrideProjectedScale, including material leader, fallback range and capacity.
const SHADOW_CUT_KEY_OFFSET = 23 * 4;
const SHADOW_CUT_KEY_BYTES = CLUSTER_LOD_SELECT_UNIFORM_BYTES - SHADOW_CUT_KEY_OFFSET;
const MAX_SHADOW_KEY_BYTES_PER_BATCH = 64 * 1024;

interface ShadowCutRecord {
  readonly key: Uint8Array;
  size: number;
  status: 'prepared' | 'encoded' | 'submitted';
}

function stageShadowCut(
  st: DynamicBatchState,
  input: ClusterLodPrepareViewInput,
  packed: Uint8Array,
  batchSize: number,
): boolean {
  if (
    !input.reuseShadowCuts ||
    !input.view.isShadow ||
    !input.view.isOrthographic ||
    input.view.orthographicCutOnly ||
    input.gpuTraversalMode === 'hierarchy-frustum' ||
    batchSize * SHADOW_CUT_KEY_BYTES > MAX_SHADOW_KEY_BYTES_PER_BATCH
  ) {
    st.shadowCut = undefined;
    return false;
  }
  const record = st.shadowCut ?? {
    key: new Uint8Array(
      Math.min(MAX_SHADOW_KEY_BYTES_PER_BATCH, st.batchCapacity * SHADOW_CUT_KEY_BYTES),
    ),
    size: 0,
    status: 'prepared',
  };
  let matches = record.status === 'submitted' && record.size === batchSize;
  for (let i = 0; i < batchSize; i++) {
    const offset = i * CLUSTER_LOD_SELECT_UNIFORM_BYTES + SHADOW_CUT_KEY_OFFSET;
    const slot = i * SHADOW_CUT_KEY_BYTES;
    for (let j = 0; j < SHADOW_CUT_KEY_BYTES; j++) {
      const value = packed[offset + j] as number;
      if (value !== record.key[slot + j]) {
        matches = false;
        record.key[slot + j] = value;
      }
    }
  }
  if (!matches) record.status = 'prepared';
  record.size = batchSize;
  st.shadowCut = record;
  return matches;
}

interface DynamicBatchState {
  readonly viewKey: string;
  groupKey: string;
  chunkStart: number;
  shadowCut?: ShadowCutRecord | undefined;
  meshId: MeshId;
  assetGeneration: number;
  tierIndex: number;
  batchCapacity: number;
  decisionStrideU32: number;
  outputStrideU32: number;
  pooledIndexCapacity?: number | undefined;
  debugTriStride: number;
  visibleRecordStride: number;
  compactReferences: boolean;
  coreBufferBytes: number;
  debugBufferBytes: number;
  traverseBufferBytes: number;
  selectParamsBuffer: BufferId;
  decisionsBuffer: BufferId;
  countersBuffer: BufferId;
  outputIndexBuffer: BufferId;
  drawPairsBuffer: BufferId;
  debugTriMetaBuffer: BufferId | undefined;
  traverseCountersBuffer: BufferId | undefined;
  visibleRecordsBuffer: BufferId | undefined;
  lastDebugFrame: number;
  lastSeenFrame: number;
}

interface InstanceCutHistoryEntry {
  meshId: MeshId;
  assetGeneration: number;
  signature: number;
  overflowed: boolean;
  lastSeenFrame: number;
}

export interface ClusterLodHierarchyTraverseDispatch {
  readonly traverseShaderId: ShaderProgramId;
  readonly compactReferences?: boolean | undefined;
  readonly emitVisibleShaderId: ShaderProgramId;
  readonly frustumUniformBytes: Uint8Array;
  readonly nodesBuffer: BufferId;
  readonly leafIdsBuffer: BufferId;
  readonly traverseCountersBuffer: BufferId;
  readonly visibleRecordsBuffer: BufferId;
  readonly visibleRecordStride: number;
}

export interface ClusterLodBatchDispatchPlan {
  readonly indexPool?: { readonly shader: ShaderProgramId; readonly capacity: number } | undefined;
  readonly reuseSelection?: boolean;
  readonly shadowCut?: ShadowCutRecord | undefined;
  readonly emitWorkgroupsX?: number;
  readonly batchKey: string;
  readonly tierIndex: number;
  readonly asset: RegisteredClusterLodAsset;
  readonly batchSize: number;
  readonly decisionStrideU32: number;
  readonly outputStrideU32: number;
  readonly debugTriStride: number;
  readonly emitDebugMeta: boolean;
  /** Nonzero for an orthographic window consumer that owns selection and emission. */
  readonly orthographicErrorsBuffer: BufferId;
  readonly batchUniformBytes: Uint8Array;
  readonly selectParamsBuffer: BufferId;
  readonly decisionsBuffer: BufferId;
  readonly countersBuffer: BufferId;
  readonly outputIndexBuffer: BufferId;
  readonly drawPairsBuffer: BufferId;
  readonly debugBufferForEmit: BufferId;
  readonly hierarchyTraverse?: ClusterLodHierarchyTraverseDispatch | undefined;
}

export type ClusterLodInstanceDispatchPlan = ClusterLodBatchDispatchPlan;

export interface ClusterLodPreparedViewPlan {
  readonly occlusion?: ClusterLodHzb | undefined;
  readonly viewKey: string;
  readonly isShadow: boolean;
  readonly active: boolean;
  readonly initShaderId: ShaderProgramId;
  readonly decideShaderId: ShaderProgramId;
  readonly emitShaderId: ShaderProgramId;
  readonly finishShaderId: ShaderProgramId;
  readonly debugRasterShaderId: ShaderProgramId;
  readonly debugHitShaderId?: ShaderProgramId | undefined;
  readonly dummyDebugBuffer: BufferId;
  readonly maxLodLevel: number;
  readonly draws: readonly ClusterLodPreparedInstanceDraw[];
  readonly dispatches: readonly ClusterLodBatchDispatchPlan[];
  /** Admitted rigid rows rejected by this view's bounds test. Other missing rows need fallback. */
  readonly frustumCulledObjectIds?: readonly number[] | undefined;
  readonly failedObjectIds: readonly number[];
  readonly diagnostics: ClusterLodViewDiagnostics;
}

export interface ClusterLodPrepareViewInput {
  readonly enabled: boolean;
  readonly emitDebugMeta: boolean;
  readonly view: ClusterLodViewInput;
  readonly layerMask: number;
  /** Reuse submitted flat orthographic shadow index streams with identical selection inputs. */
  readonly reuseShadowCuts?: boolean | undefined;
  readonly overrideProjectedScale?: number | undefined;
  readonly outputCapacityOverride?: number | undefined;
  readonly maxBatchByteBudgetOverride?: number | undefined;
  readonly tierSafetyMultiplier?: number | undefined;
  readonly motionHistoryMode?: ClusterLodMotionHistoryMode | undefined;
  readonly cpuSelectionMode?: ClusterLodCpuSelectionMode | undefined;
  readonly pooledIndexBytesPerRow?: number | undefined;
  readonly shareTierIndexHeadroom?: boolean | undefined;
  readonly compactVisibleReferences?: boolean | undefined;
  readonly twoPassOcclusion?: boolean | undefined;
  readonly gpuTraversalMode?: ClusterLodGpuTraversalMode | undefined;
  readonly maxVisibleClustersOverride?: number | undefined;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
}

interface CutEvalSummary {
  readonly signature: number;
  readonly selectedClusters: number;
  readonly selectedIndices: number;
  readonly overflow: boolean;
  readonly levelHistogram: number[];
}

interface OrthographicCut {
  readonly errors: Float32Array;
  buffer: BufferId;
  bytes: number;
  lastSeenFrame: number;
  table?: OrthographicSummaryTable | null;
  overflow?: CutEvalSummary;
  lastScale?: number;
  lastSummary?: CutEvalSummary;
}

interface CandidateClusterRow {
  readonly sceneRow: number;
  readonly objectId: number;
  readonly obj: DirectRowIndirectObjectInfo;
  readonly mesh: CachedMeshRecord;
  readonly matMeta: DirectRowIndirectMaterialMeta;
  readonly asset: RegisteredClusterLodAsset;
  readonly uniformScale: number;
  readonly shadowFallbackOnly: boolean;
}

interface EvaluatedCandidateRow {
  readonly candidate: CandidateClusterRow;
  readonly evalStats: CutEvalSummary;
  readonly tierIndex: 0 | 1 | 2 | 3;
  readonly tierStrideU32: number;
  readonly slotLogicalCap: number;
  readonly countInstanceStats?: boolean | undefined;
}

interface IndexPoolLayout {
  readonly kind: 'budget' | 'tier';
  readonly rowIndices: number;
}

interface AssetBatchLayout {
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

interface ViewPlanAccumulator {
  reusedShadowBatches: number;
  readonly draws: ClusterLodPreparedInstanceDraw[];
  readonly dispatches: ClusterLodBatchDispatchPlan[];
  readonly failedObjectIds: number[];
  readonly levelHist: number[];
  readonly tierCounts: [number, number, number, number];
  readonly countedBatchKeys: Set<string>;
  viewBatchBufferBytes: number;
  cpuCutEvalMs: number;
  rejected: number;
  candidateClusters: number;
  selectedClusters: number;
  submittedTriangles: number;
  overflowFallbacks: number;
  indexCopyBytes: number;
  maxLodLevel: number;
}

function alignUp(value: number, alignment: number): number {
  return Math.ceil(Math.max(0, value) / alignment) * alignment;
}

function alignedGpuBufferBytes(size: number): number {
  return Math.max(16, (size + 3) & ~3);
}

function isFiniteArray(arr: ArrayLike<number>, start: number, count: number): boolean {
  if (arr.length < start + count) return false;
  for (let i = 0; i < count; i++) {
    if (!Number.isFinite(arr[start + i])) return false;
  }
  return true;
}

function isAffine3x4HeaderValid(world: Float32Array, off: number): boolean {
  return (
    isFiniteArray(world, off, 16) &&
    Math.abs((world[off + 3] as number) - 0) <= 1e-4 &&
    Math.abs((world[off + 7] as number) - 0) <= 1e-4 &&
    Math.abs((world[off + 11] as number) - 0) <= 1e-4 &&
    Math.abs((world[off + 15] as number) - 1) <= 1e-4
  );
}

export function extractRigidUniformPositiveScale(world: Float32Array, off = 0): number | undefined {
  if (!isAffine3x4HeaderValid(world, off)) return undefined;
  const c0x = world[off] as number;
  const c0y = world[off + 1] as number;
  const c0z = world[off + 2] as number;
  const c1x = world[off + 4] as number;
  const c1y = world[off + 5] as number;
  const c1z = world[off + 6] as number;
  const c2x = world[off + 8] as number;
  const c2y = world[off + 9] as number;
  const c2z = world[off + 10] as number;

  const s0 = Math.hypot(c0x, c0y, c0z);
  const s1 = Math.hypot(c1x, c1y, c1z);
  const s2 = Math.hypot(c2x, c2y, c2z);
  const minS = Math.min(s0, s1, s2);
  const maxS = Math.max(s0, s1, s2);
  if (!(minS > 1e-6) || maxS / minS - 1 > RIGID_SCALE_EPS) return undefined;

  const sSq = minS * maxS;
  const d01 = Math.abs(c0x * c1x + c0y * c1y + c0z * c1z) / sSq;
  const d02 = Math.abs(c0x * c2x + c0y * c2y + c0z * c2z) / sSq;
  const d12 = Math.abs(c1x * c2x + c1y * c2y + c1z * c2z) / sSq;
  if (d01 > RIGID_ORTHO_EPS || d02 > RIGID_ORTHO_EPS || d12 > RIGID_ORTHO_EPS) return undefined;

  const det =
    c0x * (c1y * c2z - c1z * c2y) - c1x * (c0y * c2z - c0z * c2y) + c2x * (c0y * c1z - c0z * c1y);
  return det > 0 ? (s0 + s1 + s2) / 3 : undefined;
}

function resolveViewCameraBasis(view: ClusterLodViewInput):
  | {
      readonly origin: readonly [number, number, number];
      readonly forward: readonly [number, number, number];
    }
  | undefined {
  if (view.camWorldOrigin !== undefined && view.camWorldForward !== undefined) {
    if (!isFiniteArray(view.camWorldOrigin, 0, 3) || !isFiniteArray(view.camWorldForward, 0, 3)) {
      return undefined;
    }
    const fl = Math.hypot(
      view.camWorldForward[0],
      view.camWorldForward[1],
      view.camWorldForward[2],
    );
    if (!(fl > 1e-8)) return undefined;
    return {
      origin: view.camWorldOrigin,
      forward: [
        view.camWorldForward[0] / fl,
        view.camWorldForward[1] / fl,
        view.camWorldForward[2] / fl,
      ],
    };
  }
  if (view.viewMatrix === undefined || view.projMatrix === undefined) return undefined;
  return extractCameraOriginAndForward(view.viewMatrix, view.projMatrix);
}

function extractCameraOriginAndForward(
  viewMatrix: Float32Array,
  projMatrix: Float32Array,
):
  | {
      readonly origin: readonly [number, number, number];
      readonly forward: readonly [number, number, number];
    }
  | undefined {
  if (!isFiniteArray(viewMatrix, 0, 16) || !isFiniteArray(projMatrix, 0, 16)) return undefined;
  const m00 = viewMatrix[0] as number;
  const m01 = viewMatrix[1] as number;
  const m02 = viewMatrix[2] as number;
  const m10 = viewMatrix[4] as number;
  const m11 = viewMatrix[5] as number;
  const m12 = viewMatrix[6] as number;
  const m20 = viewMatrix[8] as number;
  const m21 = viewMatrix[9] as number;
  const m22 = viewMatrix[10] as number;
  const tx = viewMatrix[12] as number;
  const ty = viewMatrix[13] as number;
  const tz = viewMatrix[14] as number;

  const ox = -(m00 * tx + m01 * ty + m02 * tz);
  const oy = -(m10 * tx + m11 * ty + m12 * tz);
  const oz = -(m20 * tx + m21 * ty + m22 * tz);

  const forwardSign = (projMatrix[11] as number) > 0 ? 1 : -1;
  const fx = forwardSign * m02;
  const fy = forwardSign * m12;
  const fz = forwardSign * m22;
  const flen = Math.hypot(fx, fy, fz);
  if (!(flen > 1e-8)) return undefined;
  return { origin: [ox, oy, oz], forward: [fx / flen, fy / flen, fz / flen] };
}

function computeViewLodScale(view: ClusterLodViewInput): number | undefined {
  const projYScale = Math.abs(view.projYScale ?? view.projMatrix?.[5] ?? 0);
  if (!(projYScale > 1e-8) || !(view.viewportHeight >= 1) || !(view.viewportWidth >= 1)) {
    return undefined;
  }
  if (!view.isOrthographic && !(view.near > 0)) return undefined;
  const targetPx = Math.max(
    0.1,
    view.targetPixelsPerEdge ??
      (view.isShadow ? DEFAULT_SHADOW_TARGET_PIXELS_PER_EDGE : DEFAULT_TARGET_PIXELS_PER_EDGE),
  );
  return (0.5 * view.viewportHeight * projYScale) / targetPx;
}

function isSingleGroupRecordValid(
  grpDv: DataView,
  g: number,
  inputCount: number,
): number | undefined {
  const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
  const sr = grpDv.getFloat32(base + 12, true);
  const err = grpDv.getFloat32(base + 16, true);
  const inFirst = grpDv.getUint32(base + 20, true);
  const inCount = grpDv.getUint32(base + 24, true);
  const spheresFinite =
    Number.isFinite(grpDv.getFloat32(base, true)) &&
    Number.isFinite(grpDv.getFloat32(base + 4, true)) &&
    Number.isFinite(grpDv.getFloat32(base + 8, true)) &&
    Number.isFinite(sr) &&
    Number.isFinite(err);
  if (
    !spheresFinite ||
    sr < 0 ||
    err < 0 ||
    inFirst > inputCount ||
    inCount > inputCount - inFirst
  ) {
    return undefined;
  }
  return grpDv.getUint32(base + 28, true) & 0xffff;
}

function validateLevelsAndGroups(t: ClusterLodAssetTables):
  | {
      readonly ok: true;
      readonly ranges: [number, number][];
      readonly groupLevelIndex: Int32Array;
      readonly zeroBased: boolean;
      readonly maxLvl: number;
    }
  | { readonly ok: false; readonly detail: string } {
  if (t.groupCount === 0 && t.levelCount === 0 && t.inputCount === 0) {
    return {
      ok: true,
      ranges: [],
      groupLevelIndex: new Int32Array(0),
      zeroBased: false,
      maxLvl: 0,
    };
  }
  if (t.groupCount < 1 || t.levelCount < 1) {
    return { ok: false, detail: 'Non-empty groupCount requires levelCount >= 1' };
  }
  const lvlDv = new DataView(
    t.levelsBytes.buffer,
    t.levelsBytes.byteOffset,
    t.levelsBytes.byteLength,
  );
  const grpDv = new DataView(
    t.groupsBytes.buffer,
    t.groupsBytes.byteOffset,
    t.groupsBytes.byteLength,
  );
  const ranges: [number, number][] = [];
  const groupLevelIndex = new Int32Array(t.groupCount);
  let expectedFirst = 0;
  for (let l = 0; l < t.levelCount; l++) {
    const first = lvlDv.getUint32(l * 8, true);
    const count = lvlDv.getUint32(l * 8 + 4, true);
    if (first !== expectedFirst || count === 0 || first + count > t.groupCount) {
      return { ok: false, detail: `Level ${l} range [${first}, +${count}) is non-contiguous` };
    }
    ranges.push([first, count]);
    for (let i = 0; i < count; i++) groupLevelIndex[first + i] = l;
    expectedFirst += count;
  }
  if (expectedFirst !== t.groupCount) {
    return { ok: false, detail: `Level group sum ${expectedFirst} !== groupCount ${t.groupCount}` };
  }
  let minRaw = 0xffff_ffff;
  let maxRaw = 0;
  for (let g = 0; g < t.groupCount; g++) {
    const rawLvl = isSingleGroupRecordValid(grpDv, g, t.inputCount);
    if (rawLvl === undefined) {
      return { ok: false, detail: `Group ${g} has invalid bounds/error/input range` };
    }
    if (rawLvl < minRaw) minRaw = rawLvl;
    if (rawLvl > maxRaw) maxRaw = rawLvl;
  }
  const zeroBased = minRaw === 0;
  return { ok: true, ranges, groupLevelIndex, zeroBased, maxLvl: zeroBased ? maxRaw + 1 : maxRaw };
}

function isSingleClusterRecordValid(
  clDv: DataView,
  c: number,
  t: ClusterLodAssetTables,
  groupLevelIndex: Int32Array,
): number | undefined {
  const base = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
  const prod = clDv.getUint32(base, true);
  const cons = clDv.getUint32(base + 4, true);
  const firstIdx = clDv.getUint32(base + 8, true);
  const idxCount = clDv.getUint32(base + 12, true);
  const br = clDv.getFloat32(base + 28, true);
  const boundsOk =
    Number.isFinite(clDv.getFloat32(base + 16, true)) &&
    Number.isFinite(clDv.getFloat32(base + 20, true)) &&
    Number.isFinite(clDv.getFloat32(base + 24, true)) &&
    Number.isFinite(br) &&
    br >= 0;
  const beyondRoot = t.groupCount + 1;
  if (!boundsOk || prod > t.groupCount || cons < 1 || cons > beyondRoot) return undefined;
  if (prod >= 1 && cons <= t.groupCount) {
    if (
      prod >= cons ||
      (groupLevelIndex[prod - 1] as number) >= (groupLevelIndex[cons - 1] as number)
    ) {
      return undefined;
    }
  }
  if (
    idxCount < 3 ||
    idxCount % 3 !== 0 ||
    firstIdx > t.indices.length ||
    idxCount > t.indices.length - firstIdx
  ) {
    return undefined;
  }
  return idxCount;
}

function validateGroupInputGraph(
  t: ClusterLodAssetTables,
  clDv: DataView,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const seen = new Uint8Array(t.clusterCount);
  const grpDv = new DataView(
    t.groupsBytes.buffer,
    t.groupsBytes.byteOffset,
    t.groupsBytes.byteLength,
  );
  const inDv = new DataView(
    t.inputsBytes.buffer,
    t.inputsBytes.byteOffset,
    t.inputsBytes.byteLength,
  );
  for (let g = 0; g < t.groupCount; g++) {
    const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
    const inFirst = grpDv.getUint32(base + 20, true);
    const inCount = grpDv.getUint32(base + 24, true);
    for (let i = 0; i < inCount; i++) {
      const cid = inDv.getUint32((inFirst + i) * 4, true);
      if (cid >= t.clusterCount || seen[cid] !== 0) {
        return {
          ok: false,
          detail: `Group ${g} references out-of-range or duplicate cluster ${cid}`,
        };
      }
      seen[cid] = 1;
      const cons = clDv.getUint32(cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES + 4, true);
      if (cons !== g + 1) {
        return { ok: false, detail: `Cluster ${cid} consumer ${cons} !== group ${g + 1}` };
      }
    }
  }
  for (let c = 0; c < t.clusterCount; c++) {
    const cons = clDv.getUint32(c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES + 4, true);
    if (cons <= t.groupCount && seen[c] === 0) {
      return {
        ok: false,
        detail: `Cluster ${c} has consumer ${cons} but is missing from group inputs`,
      };
    }
  }
  return { ok: true };
}

function validateVertexIndexArrays(
  indices: Uint32Array,
  fallbackIndices: Uint32Array,
  vertexCount: number,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  for (let i = 0; i < indices.length; i++) {
    if ((indices[i] as number) >= vertexCount) {
      return { ok: false, detail: `Hierarchy index[${i}] out of vertexCount ${vertexCount}` };
    }
  }
  for (let i = 0; i < fallbackIndices.length; i++) {
    if ((fallbackIndices[i] as number) >= vertexCount) {
      return { ok: false, detail: `Fallback index[${i}] out of vertexCount ${vertexCount}` };
    }
  }
  return { ok: true };
}

function validateClustersInputsAndIndices(
  t: ClusterLodAssetTables,
  groupLevelIndex: Int32Array,
):
  | { readonly ok: true; readonly maxPossibleIndices: number }
  | { readonly ok: false; readonly detail: string } {
  const clDv = new DataView(
    t.clustersBytes.buffer,
    t.clustersBytes.byteOffset,
    t.clustersBytes.byteLength,
  );
  let totalIndexSum = 0;
  for (let c = 0; c < t.clusterCount; c++) {
    const idxCount = isSingleClusterRecordValid(clDv, c, t, groupLevelIndex);
    if (idxCount === undefined) {
      return { ok: false, detail: `Cluster ${c} failed topology or index bounds check` };
    }
    totalIndexSum += idxCount;
    if (!Number.isSafeInteger(totalIndexSum) || totalIndexSum > 0x7fff_ffff) {
      return { ok: false, detail: 'Cluster index count sum overflows 32-bit capacity' };
    }
  }
  const graphCheck = validateGroupInputGraph(t, clDv);
  if (!graphCheck.ok) return graphCheck;
  const idxCheck = validateVertexIndexArrays(t.indices, t.fallbackIndices, t.vertexCount);
  if (!idxCheck.ok) return idxCheck;
  return { ok: true, maxPossibleIndices: Math.max(t.fallbackIndices.length, totalIndexSum) };
}

export function validateClusterLodAssetTables(t: ClusterLodAssetTables):
  | {
      readonly ok: true;
      readonly levelRanges: readonly (readonly [number, number])[];
      readonly groupLevelZeroBased: boolean;
      readonly maxLodLevel: number;
      readonly defaultCapacity: number;
      readonly materialPack: ValidatedClusterLodMaterialPack;
    }
  | { readonly ok: false; readonly detail: string } {
  const sizesMatch =
    t.groupCount >= 0 &&
    t.levelCount >= 0 &&
    t.clusterCount >= 1 &&
    t.vertexCount >= 3 &&
    t.fallbackIndices.length >= 3 &&
    t.fallbackIndices.length % 3 === 0 &&
    t.groupsBytes.byteLength === t.groupCount * CLUSTER_LOD_GROUP_STRIDE_BYTES &&
    t.levelsBytes.byteLength === t.levelCount * CLUSTER_LOD_LEVEL_STRIDE_BYTES &&
    t.clustersBytes.byteLength === t.clusterCount * CLUSTER_LOD_CLUSTER_STRIDE_BYTES &&
    t.inputsBytes.byteLength === t.inputCount * 4;
  if (!sizesMatch) {
    return { ok: false, detail: 'Cluster LOD table counts or byte sizes are malformed' };
  }
  const lv = validateLevelsAndGroups(t);
  if (!lv.ok) return lv;
  const cv = validateClustersInputsAndIndices(t, lv.groupLevelIndex);
  if (!cv.ok) return cv;
  const matPack = validateAndPackClusterLodMaterialTables(t);
  if (!matPack.ok) return matPack;
  return {
    ok: true,
    materialPack: matPack,
    levelRanges: lv.ranges,
    groupLevelZeroBased: lv.zeroBased,
    maxLodLevel: lv.maxLvl,
    defaultCapacity: Math.max(3, t.maxOutputIndices ?? t.fallbackIndices.length),
  };
}

function evaluateGroupAcceptDecisions(
  asset: RegisteredClusterLodAsset,
  accept: Uint8Array,
  world: Float32Array,
  worldOff: number,
  camOrigin: readonly [number, number, number],
  camForward: readonly [number, number, number],
  uniformScale: number,
  near: number,
  isOrtho: boolean,
  viewLodScale: number,
  overrideProjectedScale: number,
): void {
  const t = asset.tables;
  accept.fill(0, 0, t.groupCount + 2);
  accept[0] = 1;
  if (t.groupCount === 0) return;

  const grpDv = new DataView(
    t.groupsBytes.buffer,
    t.groupsBytes.byteOffset,
    t.groupsBytes.byteLength,
  );
  const clDv = new DataView(
    t.clustersBytes.buffer,
    t.clustersBytes.byteOffset,
    t.clustersBytes.byteLength,
  );
  const inDv = new DataView(
    t.inputsBytes.buffer,
    t.inputsBytes.byteOffset,
    t.inputsBytes.byteLength,
  );
  const k = overrideProjectedScale > 0 ? 1.0 : Math.fround(viewLodScale * uniformScale);

  for (const [firstGroup, count] of asset.levelRanges) {
    for (let idx = 0; idx < count; idx++) {
      const g = firstGroup + idx;
      const base = g * CLUSTER_LOD_GROUP_STRIDE_BYTES;
      let priorOk = (grpDv.getUint32(base + 28, true) & CLUSTER_LOD_GROUP_FLAG_DISABLED) === 0;
      const inFirst = grpDv.getUint32(base + 20, true);
      const inCount = grpDv.getUint32(base + 24, true);
      for (let i = 0; priorOk && i < inCount; i++) {
        const cid = inDv.getUint32((inFirst + i) * 4, true);
        const prod = clDv.getUint32(cid * CLUSTER_LOD_CLUSTER_STRIDE_BYTES, true);
        if (accept[prod] === 0) priorOk = false;
      }
      if (!priorOk) continue;
      const sc = projectClusterLodSphereCpu(
        [
          grpDv.getFloat32(base, true),
          grpDv.getFloat32(base + 4, true),
          grpDv.getFloat32(base + 8, true),
        ],
        grpDv.getFloat32(base + 12, true),
        world,
        worldOff,
        camOrigin,
        camForward,
        uniformScale,
        near,
        isOrtho,
        overrideProjectedScale,
      );
      const threshold = Math.fround(k * grpDv.getFloat32(base + 16, true));
      if (Math.fround(sc[0]) > threshold) accept[g + 1] = 1;
    }
  }
}

function summarizeSelectedClusters(
  asset: RegisteredClusterLodAsset,
  accept: Uint8Array,
  capacity: number,
  computeSignature: boolean,
): CutEvalSummary {
  const t = asset.tables;
  const grpDv = new DataView(
    t.groupsBytes.buffer,
    t.groupsBytes.byteOffset,
    t.groupsBytes.byteLength,
  );
  const clDv = new DataView(
    t.clustersBytes.buffer,
    t.clustersBytes.byteOffset,
    t.clustersBytes.byteLength,
  );
  const hist = new Array<number>(asset.maxLodLevel + 1).fill(0);
  let selectedClusters = 0;
  let used = 0;
  let overflow = false;
  let hashHi = 0x811c_9dc5 >>> 0;
  let hashLo = 0x9e37_79b9 >>> 0;

  for (let c = 0; c < t.clusterCount; c++) {
    const base = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const prod = clDv.getUint32(base, true);
    const cons = clDv.getUint32(base + 4, true);
    if (accept[prod] === 0 || accept[cons] !== 0) continue;
    const idxCount = clDv.getUint32(base + 12, true);
    if (used > capacity || idxCount > capacity - used) overflow = true;
    used += idxCount;
    selectedClusters++;
    if (computeSignature) {
      hashLo = Math.imul(hashLo ^ (c + 1), 0x0100_0193) >>> 0;
      hashHi = Math.imul(hashHi ^ (c + 1 + selectedClusters), 0x85eb_ca6b) >>> 0;
    }
    let lvl = 0;
    if (prod > 0) {
      const rawLvl =
        grpDv.getUint32((prod - 1) * CLUSTER_LOD_GROUP_STRIDE_BYTES + 28, true) & 0xffff;
      lvl = asset.groupLevelZeroBased ? rawLvl + 1 : rawLvl;
    }
    if (lvl < hist.length) hist[lvl] = (hist[lvl] ?? 0) + 1;
  }

  const signature = overflow ? CUT_SIG_OVERFLOW : (hashHi & 0x1f_ffff) * 0x1_0000_0000 + hashLo;
  return {
    signature,
    selectedClusters: overflow ? 0 : selectedClusters,
    selectedIndices: overflow ? 0 : used,
    overflow,
    levelHistogram: overflow ? hist.fill(0) : hist,
  };
}

function worldAabbIntersectsFrustum(
  world: Float32Array,
  off: number,
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  planes24: Float32Array,
): boolean {
  const m0 = world[off] as number;
  const m1 = world[off + 1] as number;
  const m2 = world[off + 2] as number;
  const m4 = world[off + 4] as number;
  const m5 = world[off + 5] as number;
  const m6 = world[off + 6] as number;
  const m8 = world[off + 8] as number;
  const m9 = world[off + 9] as number;
  const m10 = world[off + 10] as number;
  const m12 = world[off + 12] as number;
  const m13 = world[off + 13] as number;
  const m14 = world[off + 14] as number;

  const cx = (bMin[0] + bMax[0]) * 0.5;
  const cy = (bMin[1] + bMax[1]) * 0.5;
  const cz = (bMin[2] + bMax[2]) * 0.5;
  const hx = (bMax[0] - bMin[0]) * 0.5;
  const hy = (bMax[1] - bMin[1]) * 0.5;
  const hz = (bMax[2] - bMin[2]) * 0.5;

  const wcx = m0 * cx + m4 * cy + m8 * cz + m12;
  const wcy = m1 * cx + m5 * cy + m9 * cz + m13;
  const wcz = m2 * cx + m6 * cy + m10 * cz + m14;

  const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
  const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
  const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;

  for (let p = 0; p < 24; p += 4) {
    const nx = planes24[p] as number;
    const ny = planes24[p + 1] as number;
    const nz = planes24[p + 2] as number;
    const d = planes24[p + 3] as number;
    const dist = nx * wcx + ny * wcy + nz * wcz + d;
    const radius = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
    if (dist + radius < 0) return false;
  }
  return true;
}

function resolveVertexStrideBytes(mesh: CachedMeshRecord): number {
  return mesh.hasSplitStreams === true
    ? (mesh.vertexStreams?.[0]?.arrayStride ?? 12)
    : (mesh.vertexStrideBytes ?? 48);
}

function tierSafety(safetyMultiplier: number | undefined): number {
  return safetyMultiplier !== undefined && Number.isFinite(safetyMultiplier) && safetyMultiplier > 0
    ? safetyMultiplier
    : CLUSTER_LOD_DEFAULT_TIER_SAFETY_MULTIPLIER;
}

function selectCapacityTierForCandidate(
  rawEval: CutEvalSummary,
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
  // Keep the public fourth tier, but pool large cuts in aligned 128K-triangle
  // increments. The safety multiplier and the asset limit still apply.
  return {
    tierIndex: 3,
    tierStrideU32: Math.min(fullStride, alignUp(est, CLUSTER_LOD_TIER_LARGE_MAX_INDICES)),
  };
}

function doesAssetExceedWorkgroupLimits(asset: RegisteredClusterLodAsset, maxWg: number): boolean {
  if (Math.ceil(asset.tables.groupCount / 64) > maxWg) return true;
  if (Math.ceil(asset.tables.clusterCount / 64) > maxWg) return true;
  for (let l = 0; l < asset.levelRanges.length; l++) {
    const count = asset.levelRanges[l]?.[1] ?? 0;
    if (Math.ceil(count / 64) > maxWg) return true;
  }
  return false;
}

function visibleStride(
  asset: RegisteredClusterLodAsset,
  input: ClusterLodPrepareViewInput,
): number {
  if (input.view.orthographicCutOnly || input.gpuTraversalMode !== 'hierarchy-frustum') return 0;
  return Math.max(
    1,
    Math.min(
      asset.tables.clusterCount,
      input.maxVisibleClustersOverride ?? asset.tables.clusterCount,
    ),
  );
}

function indexPoolKey(input: ClusterLodPrepareViewInput, debug: boolean): string {
  return !debug &&
    input.compactVisibleReferences &&
    input.twoPassOcclusion &&
    input.pooledIndexBytesPerRow
    ? `:p${input.pooledIndexBytesPerRow}${input.shareTierIndexHeadroom ? `:h${tierSafety(input.tierSafetyMultiplier)}` : ''}`
    : '';
}

function sharedTierLayout(
  input: ClusterLodPrepareViewInput,
  asset: RegisteredClusterLodAsset,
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

function indexCapacity(pool: IndexPoolLayout | undefined, rows: number, stride: number): number {
  if (!pool) return rows * stride;
  // Keep one complete slot's headroom in addition to every row's estimate.
  if (pool.kind === 'tier') return stride + (rows - 1) * pool.rowIndices;
  return Math.max(stride, rows * pool.rowIndices);
}

function computeAssetBatchLayout(
  asset: RegisteredClusterLodAsset,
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

function canReuseBatchCoreBuffers(
  st: DynamicBatchState,
  asset: RegisteredClusterLodAsset,
  batchSize: number,
  layout: AssetBatchLayout,
  orthographicCutOnly: boolean,
): boolean {
  return (
    st.meshId === asset.meshId &&
    st.assetGeneration === asset.generation &&
    st.batchCapacity >= batchSize &&
    // Lazy debug allocation covers every cached slot, including spare capacity.
    st.batchCapacity <= layout.hardMaxBatchSize &&
    st.decisionStrideU32 >= layout.decisionStrideU32 &&
    (orthographicCutOnly
      ? st.decisionsBuffer === 0
      : st.outputIndexBuffer !== 0 &&
        st.drawPairsBuffer !== 0 &&
        st.outputStrideU32 >= layout.outputStrideU32)
  );
}

export class ClusterLodController {
  private hzb?: ClusterLodHzb | undefined;
  private readonly assetsByMeshId = new Map<MeshId, RegisteredClusterLodAsset>();
  private readonly orthographicCuts = new Map<RegisteredClusterLodAsset, OrthographicCut>();
  private readonly batchStates = new Map<string, DynamicBatchState>();
  private readonly cutHistory = new Map<string, InstanceCutHistoryEntry>();
  private readonly stagedCuts = new Map<string, InstanceCutHistoryEntry>();
  private submittedFrame = 0;
  private cutsPending = false;
  private readonly retiredBuffers: BufferId[] = [];

  private initShader: ShaderProgramId | undefined;
  private decideShader: ShaderProgramId | undefined;
  private emitShader: ShaderProgramId | undefined;
  private finishShader: ShaderProgramId | undefined;
  private traverseShader: ShaderProgramId | undefined;
  private referenceTraverse: ShaderProgramId | undefined;
  private reserveIndices: ShaderProgramId | undefined;
  private referenceEmit: ShaderProgramId | undefined;
  private emitVisibleShader: ShaderProgramId | undefined;
  private debugRasterShader: ShaderProgramId | undefined;
  private debugHitShader: ShaderProgramId | undefined;
  private dummyDebugBuffer: BufferId | undefined;
  private rowSliceBuffer: BufferId | undefined;
  private rowSliceCapacity = 0;
  private rowSliceScratch = new Uint8Array(16 * CLUSTER_LOD_SLICE_ALIGN_BYTES);
  private rowSliceWords = new Uint32Array(this.rowSliceScratch.buffer);
  private selectParamsScratch = new Uint8Array(16 * CLUSTER_LOD_SELECT_UNIFORM_BYTES);
  private acceptScratch = new Uint8Array(256);

  private readonly frustumScratch = new Float32Array(24);
  private rowToObjScratch: Uint32Array | undefined;
  private frameCounter = 0;
  private inBatch = false;
  private inExternalBatch = false;
  private frameEnabled = false;
  private frameMotionHistoryMode: ClusterLodMotionHistoryMode = 'cut-signature';
  private frameCpuSelectionMode: ClusterLodCpuSelectionMode = 'full-cpu-cut';
  private frameGpuTraversalMode: ClusterLodGpuTraversalMode = 'flat';
  private staticAssetBufferBytes = 0;
  private peakDynamicBufferBytes = 0;

  private pendingReadbacks: { active: number; expired: Set<number> } | undefined;
  private readonly framePlans: ClusterLodPreparedViewPlan[] = [];
  private mainViewPlan: ClusterLodPreparedViewPlan | undefined;
  private lastFrameDiagnostics: ClusterLodFrameDiagnostics | undefined;
  private frameCpuCutEvalMs = 0;
  private frameCpuPrepareMs = 0;
  private readonly frameFallbackReasons = new Map<string, number>();

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi,
    private readonly supportsComputeGetter: () => boolean = () => true,
  ) {}

  get hasRegisteredAssets(): boolean {
    return this.assetsByMeshId.size > 0;
  }

  get diagnostics(): ClusterLodFrameDiagnostics | undefined {
    return this.lastFrameDiagnostics;
  }

  get activePlans(): readonly ClusterLodPreparedViewPlan[] {
    return this.framePlans;
  }

  get currentMainPlan(): ClusterLodPreparedViewPlan | undefined {
    return this.mainViewPlan;
  }

  hasAsset(meshId: MeshId): boolean {
    return this.assetsByMeshId.has(meshId);
  }

  getAsset(meshId: MeshId): RegisteredClusterLodAsset | undefined {
    return this.assetsByMeshId.get(meshId);
  }

  canRunOnDevice(supportsCompute: boolean): boolean {
    return this.checkDeviceCapabilities(supportsCompute) === undefined && this.ensureShaders(false);
  }

  canRunView(view: ClusterLodViewInput, supportsCompute: boolean): boolean {
    if (!this.canRunOnDevice(supportsCompute)) return false;
    return (
      resolveViewCameraBasis(view) !== undefined &&
      computeViewLodScale(view) !== undefined &&
      isFiniteArray(view.viewProjMatrix, 0, 16)
    );
  }

  beginBatch(): void {
    this.inExternalBatch = true;
    this.beginFrameInternal(false);
  }

  // Recording a compute pass alone cannot publish its buffers. For composite
  // submissions wait for the outer batch to succeed before publishing any cuts.
  commitSubmittedShadowCuts(): void {
    if (this.inExternalBatch || !this.cutsPending) return;
    this.cutsPending = false;
    this.submittedFrame++;
    for (const [key, entry] of this.stagedCuts) this.cutHistory.set(key, entry);
    this.stagedCuts.clear();
    if (this.cutHistory.size > 0) {
      for (const [key, entry] of this.cutHistory) {
        if (this.submittedFrame - entry.lastSeenFrame > 2) this.cutHistory.delete(key);
      }
    }
    this.hzb?.commit();
    for (const plan of this.framePlans) {
      if (!plan.isShadow) continue;
      for (const batch of plan.dispatches) {
        const cut = batch.shadowCut;
        if (cut?.status === 'encoded') cut.status = 'submitted';
      }
    }
  }

  discardPreparedCuts(): void {
    this.stagedCuts.clear();
    this.cutsPending = false;
    for (const plan of this.framePlans) {
      if (!plan.isShadow) continue;
      for (const batch of plan.dispatches) {
        if (batch.shadowCut?.status === 'encoded') batch.shadowCut.status = 'prepared';
      }
    }
  }

  endBatch(submitted = false): void {
    this.inExternalBatch = false;
    if (submitted) this.commitSubmittedShadowCuts();
    else this.discardPreparedCuts();
    this.endFrameInternal();
  }

  beginFrame(enabled: boolean): void {
    if (!this.inExternalBatch) {
      this.beginFrameInternal(enabled);
    } else if (enabled) {
      this.frameEnabled = true;
    }
  }

  endFrame(): void {
    if (!this.inExternalBatch) {
      this.endFrameInternal();
    } else {
      this.finalizeFrameDiagnostics();
    }
  }

  private beginFrameInternal(enabled: boolean): void {
    this.stagedCuts.clear();
    this.cutsPending = true;
    this.flushRetiredBuffers();
    this.inBatch = true;
    this.frameEnabled = enabled;
    this.frameCounter++;
    this.hzb?.beginFrame();
    this.framePlans.length = 0;
    this.mainViewPlan = undefined;
    this.frameCpuCutEvalMs = 0;
    this.frameCpuPrepareMs = 0;
    this.frameFallbackReasons.clear();
  }

  private endFrameInternal(): void {
    this.pruneStaleDynamicStates();
    this.finalizeFrameDiagnostics();
    this.inBatch = false;
  }

  private recordFallbackReason(reason: string, count = 1): void {
    this.frameFallbackReasons.set(reason, (this.frameFallbackReasons.get(reason) ?? 0) + count);
  }

  private retireBuffer(id: BufferId | undefined, lastUse = this.frameCounter): void {
    if (id === undefined || id === 0) return;
    if (this.inBatch && lastUse === this.frameCounter) this.retiredBuffers.push(id);
    else this.assets.destroyBuffer(id);
  }

  private flushRetiredBuffers(): void {
    for (const id of this.retiredBuffers) this.assets.destroyBuffer(id);
    this.retiredBuffers.length = 0;
  }

  // Selection initializes the active decision slots. Traversal writes the visible
  // prefix before consumers read it. Neither range needs a host-side zero upload.
  private createGpuScratch(size: number, label: string): BufferId | undefined {
    const buffer = this.assets.createBuffer({
      size: alignedGpuBufferBytes(size),
      usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
      label,
    });
    return buffer.ok ? buffer.value : undefined;
  }

  private createSeededBuffer(
    size: number,
    usage: number,
    label: string,
    seed?: Uint8Array,
  ): BufferId | undefined {
    const byteSize = alignedGpuBufferBytes(size);
    let initialData: Uint8Array;
    if (seed !== undefined && seed.byteLength === byteSize) {
      initialData = seed;
    } else {
      initialData = new Uint8Array(byteSize);
      if (seed !== undefined)
        initialData.set(seed.subarray(0, Math.min(seed.byteLength, byteSize)));
    }
    const r = this.assets.createBuffer({ size: byteSize, usage, label }, initialData);
    return r.ok ? r.value : undefined;
  }

  private computeActiveDynamicBufferBytes(): number {
    let sum =
      this.rowSliceBuffer !== undefined ? this.rowSliceCapacity * CLUSTER_LOD_SLICE_ALIGN_BYTES : 0;
    if (this.dummyDebugBuffer !== undefined) sum += 16;
    sum += this.hzb?.bufferBytes ?? 0;
    for (const st of this.batchStates.values()) {
      sum += st.coreBufferBytes + st.debugBufferBytes + st.traverseBufferBytes;
    }
    if (sum > this.peakDynamicBufferBytes) this.peakDynamicBufferBytes = sum;
    return sum;
  }

  private registerCpuOnlyAsset(
    meshId: MeshId,
    nextGen: number,
    tables: ClusterLodAssetTables,
    val: Extract<ReturnType<typeof validateClusterLodAssetTables>, { readonly ok: true }>,
    existing: RegisteredClusterLodAsset | undefined,
  ): void {
    if (existing !== undefined) {
      this.staticAssetBufferBytes = Math.max(
        0,
        this.staticAssetBufferBytes - existing.staticBufferBytes,
      );
      this.destroyRegisteredAssetBuffers(existing);
    }
    this.assetsByMeshId.set(meshId, {
      meshId,
      generation: nextGen,
      tables,
      sectionCount: val.materialPack.sectionCount,
      materialSlots: val.materialPack.materialSlots,
      fallbackSubmeshes: val.materialPack.fallbackSubmeshes,
      groupLevelZeroBased: val.groupLevelZeroBased,
      maxLodLevel: val.maxLodLevel,
      outputCapacity: val.defaultCapacity,
      staticBufferBytes: 0,
      levelRanges: val.levelRanges,
      levelUniformBytes: val.levelRanges.map(([first, count]) =>
        packClusterLodLevelUniform(first, count),
      ),
      groupsBuffer: 0 as BufferId,
      clustersBuffer: 0 as BufferId,
      inputsBuffer: 0 as BufferId,
      sourceIndicesBuffer: 0 as BufferId,
      fallbackIndexBuffer: 0 as BufferId,
    });
  }

  registerAsset(
    meshId: MeshId,
    tables: ClusterLodAssetTables,
  ): {
    readonly ok: boolean;
    readonly reason?: ClusterLodRejectionReason;
    readonly detail?: string;
  } {
    const existing = this.assetsByMeshId.get(meshId);
    const nextGen = tables.generation ?? (existing !== undefined ? existing.generation + 1 : 1);
    if (
      existing !== undefined &&
      tables.generation !== undefined &&
      tables.generation < existing.generation
    ) {
      this.recordFallbackReason('stale-asset-generation');
      return {
        ok: false,
        reason: 'stale-asset-generation',
        detail: `Stale Cluster LOD generation ${tables.generation} < active ${existing.generation}`,
      };
    }
    const val = validateClusterLodAssetTables(tables);
    if (!val.ok) {
      this.recordFallbackReason('invalid-cluster-tables');
      return { ok: false, reason: 'invalid-cluster-tables', detail: val.detail };
    }
    if (!this.supportsComputeGetter()) {
      this.registerCpuOnlyAsset(meshId, nextGen, tables, val, existing);
      return { ok: true };
    }
    return this.allocateAndInstallAssetBuffers(meshId, nextGen, tables, val, existing);
  }

  private allocateAndInstallAssetBuffers(
    meshId: MeshId,
    nextGen: number,
    tables: ClusterLodAssetTables,
    val: Extract<ReturnType<typeof validateClusterLodAssetTables>, { readonly ok: true }>,
    existing: RegisteredClusterLodAsset | undefined,
  ): {
    readonly ok: boolean;
    readonly reason?: ClusterLodRejectionReason;
    readonly detail?: string;
  } {
    const srcIdxBytes = val.materialPack.gpuSourceIndicesBytes;
    const fbIdxBytes = new Uint8Array(
      tables.fallbackIndices.buffer,
      tables.fallbackIndices.byteOffset,
      tables.fallbackIndices.byteLength,
    );
    const groupsBuf = this.createSeededBuffer(
      Math.max(32, tables.groupsBytes.byteLength),
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.groups.m${meshId}`,
      tables.groupsBytes,
    );
    const clustersBuf = this.createSeededBuffer(
      tables.clustersBytes.byteLength,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.clusters.m${meshId}`,
      tables.clustersBytes,
    );
    const inputsBuf = this.createSeededBuffer(
      Math.max(16, tables.inputsBytes.byteLength),
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.inputs.m${meshId}`,
      tables.inputsBytes,
    );
    const srcBuf = this.createSeededBuffer(
      srcIdxBytes.byteLength,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.src-indices.m${meshId}`,
      srcIdxBytes,
    );
    const fbBuf = this.createSeededBuffer(
      fbIdxBytes.byteLength,
      GPU_USAGE_STORAGE_INDEX_COPY_DST_SRC,
      `cluster-lod.fallback-ib.m${meshId}`,
      fbIdxBytes,
    );
    if (!groupsBuf || !clustersBuf || !inputsBuf || !srcBuf || !fbBuf) {
      for (const b of [groupsBuf, clustersBuf, inputsBuf, srcBuf, fbBuf]) this.retireBuffer(b);
      return {
        ok: false,
        reason: 'gpu-resource-allocation-failed',
        detail: 'Failed to allocate immutable Cluster LOD GPU buffers',
      };
    }
    if (existing !== undefined) {
      this.staticAssetBufferBytes = Math.max(
        0,
        this.staticAssetBufferBytes - existing.staticBufferBytes,
      );
      this.destroyRegisteredAssetBuffers(existing);
    }
    const staticBufferBytes =
      alignedGpuBufferBytes(Math.max(32, tables.groupsBytes.byteLength)) +
      alignedGpuBufferBytes(tables.clustersBytes.byteLength) +
      alignedGpuBufferBytes(Math.max(16, tables.inputsBytes.byteLength)) +
      alignedGpuBufferBytes(srcIdxBytes.byteLength) +
      alignedGpuBufferBytes(fbIdxBytes.byteLength);
    this.staticAssetBufferBytes += staticBufferBytes;
    this.assetsByMeshId.set(meshId, {
      meshId,
      generation: nextGen,
      tables,
      sectionCount: val.materialPack.sectionCount,
      materialSlots: val.materialPack.materialSlots,
      fallbackSubmeshes: val.materialPack.fallbackSubmeshes,
      groupLevelZeroBased: val.groupLevelZeroBased,
      maxLodLevel: val.maxLodLevel,
      outputCapacity: val.defaultCapacity,
      staticBufferBytes,
      tierProxy: undefined,
      levelRanges: val.levelRanges,
      levelUniformBytes: val.levelRanges.map(([first, count]) =>
        packClusterLodLevelUniform(first, count),
      ),
      groupsBuffer: groupsBuf,
      clustersBuffer: clustersBuf,
      inputsBuffer: inputsBuf,
      sourceIndicesBuffer: srcBuf,
      fallbackIndexBuffer: fbBuf,
    });
    return { ok: true };
  }

  private destroyRegisteredAssetBuffers(rec: RegisteredClusterLodAsset): void {
    this.retireBuffer(this.orthographicCuts.get(rec)?.buffer);
    this.orthographicCuts.delete(rec);
    this.retireBuffer(rec.groupsBuffer);
    this.retireBuffer(rec.clustersBuffer);
    this.retireBuffer(rec.inputsBuffer);
    this.retireBuffer(rec.sourceIndicesBuffer);
    this.retireBuffer(rec.fallbackIndexBuffer);
    if (rec.hierarchy !== undefined) {
      this.retireBuffer(rec.hierarchy.nodesBuffer);
      this.retireBuffer(rec.hierarchy.leafIdsBuffer);
      rec.hierarchy = undefined;
    }
  }

  unregisterAsset(meshId: MeshId): void {
    const existing = this.assetsByMeshId.get(meshId);
    if (existing !== undefined) {
      this.staticAssetBufferBytes = Math.max(
        0,
        this.staticAssetBufferBytes - existing.staticBufferBytes,
      );
      this.destroyRegisteredAssetBuffers(existing);
      this.assetsByMeshId.delete(meshId);
    }
    for (const [key, st] of this.batchStates) {
      if (st.meshId === meshId) {
        this.destroyBatchState(st);
        this.batchStates.delete(key);
      }
    }
    for (const [key, entry] of this.cutHistory) {
      if (entry.meshId === meshId) {
        this.cutHistory.set(key, { ...entry, assetGeneration: -1 });
      }
    }
  }

  private destroyBatchState(st: DynamicBatchState): void {
    this.retireBuffer(st.selectParamsBuffer, st.lastSeenFrame);
    this.retireBuffer(st.decisionsBuffer, st.lastSeenFrame);
    this.retireBuffer(st.countersBuffer, st.lastSeenFrame);
    this.retireBuffer(st.outputIndexBuffer, st.lastSeenFrame);
    this.retireBuffer(st.drawPairsBuffer, st.lastSeenFrame);
    this.retireBuffer(st.debugTriMetaBuffer, st.lastSeenFrame);
    this.retireBuffer(st.traverseCountersBuffer, st.lastSeenFrame);
    this.retireBuffer(st.visibleRecordsBuffer, st.lastSeenFrame);
  }

  // Previous submissions have already consumed their plans. Free cold chunks
  // before reserving a different stride, preserving earlier views in this batch.
  private trimUnusedViewBatches(
    viewKey: string,
    grouped: ReadonlyMap<string, readonly EvaluatedCandidateRow[]>,
  ): void {
    let idleBytesLeft = CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES;
    for (const [key, st] of this.batchStates) {
      if (st.viewKey !== viewKey) continue;
      // Repeating a view in a composite submission must not overwrite its
      // previous draw pairs. Defer destruction until that submission is over.
      if (st.lastSeenFrame === this.frameCounter) {
        this.destroyBatchState(st);
        this.batchStates.delete(key);
        continue;
      }
      if ((grouped.get(st.groupKey)?.length ?? 0) > st.chunkStart) continue;
      const bytes = st.coreBufferBytes + st.debugBufferBytes + st.traverseBufferBytes;
      if (bytes <= idleBytesLeft) {
        idleBytesLeft -= bytes;
        continue;
      }
      this.destroyBatchState(st);
      this.batchStates.delete(key);
    }
  }

  private pruneStaleDynamicStates(): void {
    if (this.orthographicCuts.size > 0) {
      for (const [asset, cut] of this.orthographicCuts) {
        if (this.frameCounter - cut.lastSeenFrame <= 2) continue;
        this.retireBuffer(cut.buffer);
        asset.staticBufferBytes -= cut.bytes;
        this.staticAssetBufferBytes -= cut.bytes;
        this.orthographicCuts.delete(asset);
      }
    }
    // A new stride creates a different pool key. Bound all cold tiers together
    // while retaining small batches for brief camera reversals.
    if (this.batchStates.size > 0) {
      let idleBytesLeft = CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES;
      for (const [key, st] of this.batchStates) {
        const age = this.frameCounter - st.lastSeenFrame;
        const bytes = st.coreBufferBytes + st.debugBufferBytes + st.traverseBufferBytes;
        if (age > 2 || (age > 0 && bytes > idleBytesLeft)) {
          this.destroyBatchState(st);
          this.batchStates.delete(key);
          continue;
        }
        if (age > 0) idleBytesLeft -= bytes;
        if (st.debugTriMetaBuffer !== undefined && this.frameCounter - st.lastDebugFrame > 2) {
          this.retireBuffer(st.debugTriMetaBuffer);
          st.debugTriMetaBuffer = undefined;
          st.debugTriStride = 0;
          st.debugBufferBytes = 0;
        }
      }
    }
  }

  resetForRecovery(): void {
    this.initShader = undefined;
    this.decideShader = undefined;
    this.emitShader = undefined;
    this.finishShader = undefined;
    this.traverseShader = undefined;
    this.referenceTraverse = undefined;
    this.referenceEmit = undefined;
    this.reserveIndices = undefined;
    this.emitVisibleShader = undefined;
    this.debugRasterShader = undefined;
    this.debugHitShader = undefined;
    this.dummyDebugBuffer = undefined;
    this.rowSliceBuffer = undefined;
    this.rowSliceCapacity = 0;
    this.staticAssetBufferBytes = 0;
    this.peakDynamicBufferBytes = 0;
    this.pendingReadbacks = undefined;
    this.retiredBuffers.length = 0;
    this.orthographicCuts.clear();
    this.batchStates.clear();
    this.cutHistory.clear();
    this.discardPreparedCuts();
    this.assetsByMeshId.clear();
    this.framePlans.length = 0;
    this.mainViewPlan = undefined;
    this.inBatch = false;
    this.inExternalBatch = false;
    this.frameEnabled = false;
  }

  dispose(): void {
    this.hzb?.dispose();
    this.hzb = undefined;
    this.flushRetiredBuffers();
    for (const rec of this.assetsByMeshId.values()) this.destroyRegisteredAssetBuffers(rec);
    this.assetsByMeshId.clear();
    for (const st of this.batchStates.values()) this.destroyBatchState(st);
    this.batchStates.clear();
    this.cutHistory.clear();
    this.discardPreparedCuts();
    this.retireBuffer(this.dummyDebugBuffer);
    this.dummyDebugBuffer = undefined;
    this.retireBuffer(this.rowSliceBuffer);
    this.rowSliceBuffer = undefined;
    this.rowSliceCapacity = 0;
    this.staticAssetBufferBytes = 0;
    this.peakDynamicBufferBytes = 0;
    this.pendingReadbacks = undefined;
    this.flushRetiredBuffers();
    for (const s of [
      this.initShader,
      this.decideShader,
      this.emitShader,
      this.finishShader,
      this.traverseShader,
      this.emitVisibleShader,
      this.referenceTraverse,
      this.referenceEmit,
      this.reserveIndices,
      this.debugRasterShader,
      this.debugHitShader,
    ]) {
      if (s !== undefined) this.assets.destroyShaderProgram(s);
    }
    this.initShader = undefined;
    this.decideShader = undefined;
    this.emitShader = undefined;
    this.finishShader = undefined;
    this.traverseShader = undefined;
    this.referenceTraverse = undefined;
    this.referenceEmit = undefined;
    this.reserveIndices = undefined;
    this.emitVisibleShader = undefined;
    this.debugRasterShader = undefined;
    this.debugHitShader = undefined;
  }

  private checkMaterialRejection(
    objFlags: number,
    mat: CachedMaterialRecord,
  ): ClusterLodRejectionReason | undefined {
    if (
      (mat.input.displacementMode ?? 0) !== 0 ||
      mat.input.extendedMaps?.displacementTexture !== undefined
    ) {
      return 'skinned-or-deformed';
    }
    const customWgsl =
      mat.input.visibilitySurfaceSpec?.surfaceModuleWgsl ?? mat.input.surfaceModuleWgsl;
    let effectiveCanDiscard = mat.canDiscard;
    if (typeof customWgsl === 'string' && customWgsl.length > 0) {
      const surfaceInfo = analyzeSurfaceV1Module(
        customWgsl,
        mat.input.shadingModel ?? 'standard',
        mat.input.surfaceSwitches,
      );
      if (surfaceInfo.hasDeformVertex) return 'skinned-or-deformed';
      if (surfaceInfo.hasFinishSurface) return 'non-opaque-or-multi-material';
      effectiveCanDiscard = /\bdiscard\b/.test(customWgsl);
    }
    const nonOpaqueFlags = OBJ_FLAG_TRANSPARENT | OBJ_FLAG_MASKED;
    const isNonOpaqueMat =
      mat.transparent || mat.masked || effectiveCanDiscard || (mat.input.alphaCutoff ?? 0) > 0;
    return (objFlags & nonOpaqueFlags) !== 0 || isNonOpaqueMat
      ? 'non-opaque-or-multi-material'
      : undefined;
  }

  checkObjectAdmission(
    obj: DirectRowIndirectObjectInfo,
    mesh: CachedMeshRecord | undefined,
    mat: CachedMaterialRecord | undefined,
  ):
    | {
        readonly eligible: true;
        readonly asset: RegisteredClusterLodAsset;
        readonly uniformScale: number;
      }
    | { readonly eligible: false; readonly reason: ClusterLodRejectionReason } {
    const asset = this.assetsByMeshId.get(obj.meshId);
    if (asset === undefined || mesh === undefined || mat === undefined) {
      return { eligible: false, reason: 'missing-cluster-artifact' };
    }
    if (mesh.vertexCount < asset.tables.vertexCount) {
      return { eligible: false, reason: 'invalid-cluster-tables' };
    }
    if (obj.skinned || mesh.skinned || mesh.hasExternalVb === true) {
      return { eligible: false, reason: 'skinned-or-deformed' };
    }
    if ((mesh.topologyCode ?? 0) !== 0) {
      return { eligible: false, reason: 'non-triangle-list' };
    }
    const expectedSubs = Math.max(1, asset.sectionCount);
    if (
      mesh.submeshes.length !== expectedSubs ||
      obj.submeshStart < 0 ||
      obj.submeshStart >= expectedSubs
    ) {
      return {
        eligible: false,
        reason:
          expectedSubs === 1 && mesh.submeshes.length > 1
            ? 'non-opaque-or-multi-material'
            : 'invalid-cluster-tables',
      };
    }
    const matDisq = this.checkMaterialRejection(obj.objFlags, mat);
    if (matDisq !== undefined) {
      return { eligible: false, reason: matDisq };
    }
    const uniformScale = extractRigidUniformPositiveScale(obj.world, obj.offset);
    if (uniformScale === undefined) {
      return { eligible: false, reason: 'non-uniform-or-negative-scale' };
    }
    return { eligible: true, asset, uniformScale };
  }

  private registerComputeOnce(
    existing: ShaderProgramId | undefined,
    code: string,
    entry: string,
    bgl: readonly KernelBindGroupLayoutEntry[],
    label: string,
  ): ShaderProgramId | undefined {
    if (existing !== undefined) return existing;
    const r = this.assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      bindGroupLayouts: [bgl],
      label,
    });
    return r.ok ? r.value : undefined;
  }

  private ensureShaders(needDebugRaster: boolean): boolean {
    this.initShader = this.registerComputeOnce(
      this.initShader,
      buildClusterLodInitWgsl(),
      'cs_cluster_lod_init',
      CLUSTER_LOD_INIT_BGL,
      'cluster-lod-init',
    );
    this.decideShader = this.registerComputeOnce(
      this.decideShader,
      buildClusterLodDecideWgsl(),
      'cs_cluster_lod_decide',
      CLUSTER_LOD_DECIDE_BGL,
      'cluster-lod-decide',
    );
    this.emitShader = this.registerComputeOnce(
      this.emitShader,
      buildClusterLodEmitWgsl(),
      'cs_cluster_lod_emit',
      CLUSTER_LOD_EMIT_BGL,
      'cluster-lod-emit',
    );
    this.finishShader = this.registerComputeOnce(
      this.finishShader,
      buildClusterLodFinishWgsl(),
      'cs_cluster_lod_finish',
      CLUSTER_LOD_FINISH_BGL,
      'cluster-lod-finish',
    );
    if (this.dummyDebugBuffer === undefined) {
      this.dummyDebugBuffer = this.createSeededBuffer(
        16,
        GPU_USAGE_STORAGE_COPY_DST_SRC,
        'cluster-lod.dummy-debug',
      );
    }
    if (needDebugRaster && (!this.debugRasterShader || !this.debugHitShader)) {
      for (const checkHit of [false, true]) {
        if (checkHit ? this.debugHitShader : this.debugRasterShader) continue;
        const r = this.assets.registerShaderProgram({
          code: buildClusterLodDebugRasterWgsl(checkHit),
          vertexEntryPoint: 'vs_cluster_lod_debug',
          fragmentEntryPoint: 'fs_cluster_lod_debug',
          layoutFamilyId: 0,
          bindGroupLayouts: [checkHit ? CLUSTER_LOD_DEBUG_HIT_BGL : CLUSTER_LOD_DEBUG_RASTER_BGL],
          vertexBufferLayouts: [],
          colorTargets: [{ format: 'rgba32uint', blendMode: 'none' }],
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: false,
            depthCompare: 'greater-equal',
            depthBias: 4,
            depthBiasSlopeScale: 0.75,
          },
          label: checkHit ? 'cluster-lod-debug-hit' : 'cluster-lod-debug-raster',
        });
        if (!r.ok) return false;
        if (checkHit) this.debugHitShader = r.value;
        else this.debugRasterShader = r.value;
      }
    }
    return Boolean(
      this.initShader &&
        this.decideShader &&
        this.emitShader &&
        this.finishShader &&
        this.dummyDebugBuffer,
    );
  }

  private ensureTraversalShaders(): boolean {
    this.traverseShader = this.registerComputeOnce(
      this.traverseShader,
      buildClusterLodTraverseWgsl(),
      'cs_cluster_lod_traverse',
      CLUSTER_LOD_TRAVERSE_BGL,
      'cluster-lod-traverse',
    );
    this.emitVisibleShader = this.registerComputeOnce(
      this.emitVisibleShader,
      buildClusterLodEmitVisibleWgsl(),
      'cs_cluster_lod_emit_visible',
      CLUSTER_LOD_EMIT_VISIBLE_BGL,
      'cluster-lod-emit-visible',
    );
    return Boolean(this.traverseShader && this.emitVisibleShader);
  }

  private orthographicCut(asset: RegisteredClusterLodAsset): OrthographicCut {
    let cut = this.orthographicCuts.get(asset);
    if (!cut) {
      cut = {
        errors: buildOrthographicGroupErrors(asset.tables, asset.levelRanges),
        bytes: 0,
        buffer: 0 as BufferId,
        lastSeenFrame: this.frameCounter,
      };
      this.orthographicCuts.set(asset, cut);
    }
    cut.lastSeenFrame = this.frameCounter;
    return cut;
  }

  private ensureOrthographicCut(asset: RegisteredClusterLodAsset): BufferId {
    const cut = this.orthographicCut(asset);
    if (cut.buffer) return cut.buffer;
    const errors = cut.errors;
    const bytes = alignedGpuBufferBytes(errors.byteLength);
    const buffer = this.createSeededBuffer(
      bytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.orthographic-errors.m${asset.meshId}`,
      new Uint8Array(errors.buffer),
    );
    if (!buffer) return 0 as BufferId;
    cut.buffer = buffer;
    cut.bytes = bytes;
    asset.staticBufferBytes += bytes;
    this.staticAssetBufferBytes += bytes;
    return buffer;
  }

  private ensureAssetHierarchyGpu(
    asset: RegisteredClusterLodAsset,
  ): RegisteredClusterLodHierarchyGpu | undefined {
    if (asset.hierarchy !== undefined) return asset.hierarchy;
    const data = buildClusterLodHierarchy(asset.tables, asset.levelRanges);
    const leafBytes = new Uint8Array(
      data.leafClusterIds.buffer,
      data.leafClusterIds.byteOffset,
      Math.max(4, data.leafClusterIds.byteLength),
    );
    const nodesBuffer = this.createSeededBuffer(
      Math.max(64, data.nodesBytes.byteLength),
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.bvh-nodes.m${asset.meshId}`,
      data.nodesBytes,
    );
    const leafIdsBuffer = this.createSeededBuffer(
      Math.max(16, data.leafClusterIds.byteLength),
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.bvh-leaves.m${asset.meshId}`,
      data.leafClusterIds.byteLength > 0 ? leafBytes : undefined,
    );
    if (!nodesBuffer || !leafIdsBuffer) {
      this.retireBuffer(nodesBuffer);
      this.retireBuffer(leafIdsBuffer);
      return undefined;
    }
    const bufferBytes =
      alignedGpuBufferBytes(Math.max(64, data.nodesBytes.byteLength)) +
      alignedGpuBufferBytes(Math.max(16, data.leafClusterIds.byteLength));
    asset.staticBufferBytes += bufferBytes;
    this.staticAssetBufferBytes += bufferBytes;
    const gpu: RegisteredClusterLodHierarchyGpu = {
      data,
      nodesBuffer,
      leafIdsBuffer,
      bufferBytes,
    };
    asset.hierarchy = gpu;
    return gpu;
  }

  private ensureBatchTraverseBuffers(
    st: DynamicBatchState,
    key: string,
    needVisibleStride: number,
    compact: boolean,
  ): boolean {
    if (
      st.traverseCountersBuffer !== undefined &&
      st.visibleRecordsBuffer !== undefined &&
      st.compactReferences === compact &&
      st.visibleRecordStride >= needVisibleStride
    ) {
      return true;
    }
    const stride = Math.max(1, needVisibleStride, st.visibleRecordStride);
    const tcRaw = st.batchCapacity * CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES;
    const vrRaw = st.batchCapacity * stride * (compact ? 4 : CLUSTER_LOD_VISIBLE_RECORD_BYTES);
    const tcBuf = this.createSeededBuffer(
      tcRaw,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.batch-trav-counters.${key}`,
    );
    const vrBuf = this.createGpuScratch(vrRaw, `cluster-lod.batch-visible-records.${key}`);
    if (!tcBuf || !vrBuf) {
      this.retireBuffer(tcBuf);
      this.retireBuffer(vrBuf);
      return false;
    }
    this.retireBuffer(st.traverseCountersBuffer);
    this.retireBuffer(st.visibleRecordsBuffer);
    st.traverseCountersBuffer = tcBuf;
    st.visibleRecordsBuffer = vrBuf;
    st.visibleRecordStride = stride;
    st.compactReferences = compact;
    st.traverseBufferBytes = alignedGpuBufferBytes(tcRaw) + alignedGpuBufferBytes(vrRaw);
    return true;
  }

  private ensureBatchDebugBuffer(
    st: DynamicBatchState,
    key: string,
    needDebugStride: number,
  ): boolean {
    if (st.debugTriMetaBuffer !== undefined && st.debugTriStride >= needDebugStride) {
      st.lastDebugFrame = this.frameCounter;
      return true;
    }
    const stride = Math.max(needDebugStride, st.debugTriStride);
    const rawBytes = st.batchCapacity * stride * CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES;
    const dbgBuf = this.createSeededBuffer(
      rawBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.batch-debug-tris.${key}`,
    );
    if (dbgBuf === undefined) return false;
    this.retireBuffer(st.debugTriMetaBuffer);
    st.debugTriMetaBuffer = dbgBuf;
    st.debugTriStride = stride;
    st.debugBufferBytes = alignedGpuBufferBytes(rawBytes);
    st.lastDebugFrame = this.frameCounter;
    return true;
  }

  private ensureBatchState(
    key: string,
    viewKey: string,
    groupKey: string,
    chunkStart: number,
    asset: RegisteredClusterLodAsset,
    batchSize: number,
    layout: AssetBatchLayout,
    emitDebugMeta: boolean,
    orthographicCutOnly: boolean,
  ): DynamicBatchState | undefined {
    const existing = this.batchStates.get(key);
    if (
      existing !== undefined &&
      canReuseBatchCoreBuffers(existing, asset, batchSize, layout, orthographicCutOnly)
    ) {
      if (emitDebugMeta && !this.ensureBatchDebugBuffer(existing, key, layout.debugTriStride)) {
        return undefined;
      }
      existing.lastSeenFrame = this.frameCounter;
      existing.groupKey = groupKey;
      existing.chunkStart = chunkStart;
      return existing;
    }

    const sameAsset =
      existing !== undefined &&
      existing.meshId === asset.meshId &&
      existing.assetGeneration === asset.generation;
    const batchCap = sameAsset
      ? Math.min(layout.hardMaxBatchSize, Math.max(batchSize, existing.batchCapacity * 2))
      : batchSize;
    // The hard limit was computed for this layout. Multiplying its capacity
    // by a previous, wider stride can exceed the per-buffer byte limit.
    return this.allocateFreshBatchState(
      key,
      asset,
      layout.tierIndex,
      batchCap,
      layout.decisionStrideU32,
      orthographicCutOnly ? 0 : layout.outputStrideU32,
      layout.debugTriStride,
      layout.pool,
      emitDebugMeta,
      orthographicCutOnly,
      existing,
      viewKey,
      groupKey,
      chunkStart,
    );
  }

  private allocateOptionalEmitBuffers(
    key: string,
    outRaw: number,
    drawRaw: number,
    orthographicCutOnly: boolean,
  ):
    | { readonly outIb: BufferId; readonly drawPairs: BufferId; readonly bytes: number }
    | undefined {
    if (orthographicCutOnly) {
      return { outIb: 0 as BufferId, drawPairs: 0 as BufferId, bytes: 0 };
    }
    // The GPU produces every index reachable through the selected command.
    // Passing a zero-filled host array here stages the entire capacity again
    // on every allocation. Keep the paired indirect buffer initialized.
    const output = this.assets.createBuffer({
      size: alignedGpuBufferBytes(outRaw),
      usage: GPU_USAGE_STORAGE_INDEX_COPY_DST_SRC,
      label: `cluster-lod.batch-output-ib.${key}`,
    });
    const outIb = output.ok ? output.value : undefined;
    const drawPairs = this.createSeededBuffer(
      drawRaw,
      GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC,
      `cluster-lod.batch-draw-pairs.${key}`,
    );
    if (!outIb || !drawPairs) {
      this.retireBuffer(outIb);
      this.retireBuffer(drawPairs);
      return undefined;
    }
    return {
      outIb,
      drawPairs,
      bytes: alignedGpuBufferBytes(outRaw) + alignedGpuBufferBytes(drawRaw),
    };
  }

  private allocateFreshBatchState(
    key: string,
    asset: RegisteredClusterLodAsset,
    tierIndex: number,
    batchCap: number,
    decStride: number,
    outStride: number,
    dbgStride: number,
    pool: IndexPoolLayout | undefined,
    emitDebugMeta: boolean,
    orthographicCutOnly: boolean,
    existing: DynamicBatchState | undefined,
    viewKey: string,
    groupKey: string,
    chunkStart: number,
  ): DynamicBatchState | undefined {
    const selRaw = batchCap * CLUSTER_LOD_SELECT_UNIFORM_BYTES;
    const decRaw = batchCap * decStride * 4;
    const cntRaw = batchCap * CLUSTER_LOD_COUNTERS_STRIDE_BYTES * (pool ? 2 : 1);
    const outputIndices = indexCapacity(pool, batchCap, outStride);
    const dbgRaw = batchCap * dbgStride * CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES;

    const selectBuf = this.createSeededBuffer(
      selRaw,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      `cluster-lod.batch-select.${key}`,
    );
    const decisionBuf = orthographicCutOnly
      ? (0 as BufferId)
      : this.createGpuScratch(decRaw, `cluster-lod.batch-decisions.${key}`);
    const countersBuf = orthographicCutOnly
      ? (0 as BufferId)
      : this.createSeededBuffer(
          cntRaw,
          GPU_USAGE_STORAGE_COPY_DST_SRC,
          `cluster-lod.batch-counters.${key}`,
        );
    const emitSet = this.allocateOptionalEmitBuffers(
      key,
      outputIndices * 4,
      batchCap * CLUSTER_LOD_DRAW_PAIR_BYTES,
      orthographicCutOnly,
    );
    const debugBuf = emitDebugMeta
      ? this.createSeededBuffer(
          dbgRaw,
          GPU_USAGE_STORAGE_COPY_DST_SRC,
          `cluster-lod.batch-debug-tris.${key}`,
        )
      : undefined;

    if (
      !selectBuf ||
      (!orthographicCutOnly && (!decisionBuf || !countersBuf)) ||
      !emitSet ||
      (emitDebugMeta && !debugBuf)
    ) {
      for (const b of [
        selectBuf,
        decisionBuf,
        countersBuf,
        emitSet?.outIb,
        emitSet?.drawPairs,
        debugBuf,
      ]) {
        this.retireBuffer(b);
      }
      return undefined;
    }
    if (existing !== undefined) this.destroyBatchState(existing);
    const coreBufferBytes =
      alignedGpuBufferBytes(selRaw) +
      (orthographicCutOnly ? 0 : alignedGpuBufferBytes(decRaw) + alignedGpuBufferBytes(cntRaw)) +
      emitSet.bytes;
    const debugBufferBytes = emitDebugMeta ? alignedGpuBufferBytes(dbgRaw) : 0;

    const next: DynamicBatchState = {
      viewKey,
      groupKey,
      chunkStart,
      meshId: asset.meshId,
      assetGeneration: asset.generation,
      tierIndex,
      batchCapacity: batchCap,
      decisionStrideU32: decStride,
      outputStrideU32: outStride,
      ...(pool ? { pooledIndexCapacity: outputIndices } : {}),
      debugTriStride: dbgStride,
      visibleRecordStride: 0,
      compactReferences: false,
      coreBufferBytes,
      debugBufferBytes,
      traverseBufferBytes: 0,
      selectParamsBuffer: selectBuf,
      decisionsBuffer: decisionBuf as BufferId,
      countersBuffer: countersBuf as BufferId,
      outputIndexBuffer: emitSet.outIb,
      drawPairsBuffer: emitSet.drawPairs,
      debugTriMetaBuffer: debugBuf,
      traverseCountersBuffer: undefined,
      visibleRecordsBuffer: undefined,
      lastDebugFrame: emitDebugMeta ? this.frameCounter : 0,
      lastSeenFrame: this.frameCounter,
    };
    this.batchStates.set(key, next);
    return next;
  }

  private ensureSelectParamsScratch(batchSize: number): Uint8Array {
    const needBytes = Math.max(1, batchSize) * CLUSTER_LOD_SELECT_UNIFORM_BYTES;
    if (this.selectParamsScratch.byteLength < needBytes) {
      let nextBytes = Math.max(
        16 * CLUSTER_LOD_SELECT_UNIFORM_BYTES,
        this.selectParamsScratch.byteLength,
      );
      while (nextBytes < needBytes) nextBytes *= 2;
      this.selectParamsScratch = new Uint8Array(nextBytes);
    }
    return this.selectParamsScratch;
  }

  private ensureRowSliceBuffer(totalDrawsAcrossFrame: number): BufferId | undefined {
    const needed = Math.max(1, totalDrawsAcrossFrame);
    if (this.rowSliceBuffer !== undefined && this.rowSliceCapacity >= needed) {
      return this.rowSliceBuffer;
    }
    let cap = Math.max(16, this.rowSliceCapacity);
    while (cap < needed) cap *= 2;
    const buf = this.createSeededBuffer(
      cap * CLUSTER_LOD_SLICE_ALIGN_BYTES,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'cluster-lod.instance-row-slices',
    );
    if (buf === undefined) return undefined;
    this.retireBuffer(this.rowSliceBuffer);
    this.rowSliceBuffer = buf;
    this.rowSliceCapacity = cap;
    const byteCap = cap * CLUSTER_LOD_SLICE_ALIGN_BYTES;
    if (this.rowSliceScratch.byteLength < byteCap) {
      this.rowSliceScratch = new Uint8Array(byteCap);
      this.rowSliceWords = new Uint32Array(this.rowSliceScratch.buffer);
    }
    return buf;
  }

  private evaluateInstanceCut(
    asset: RegisteredClusterLodAsset,
    world: Float32Array,
    worldOff: number,
    camOrigin: readonly [number, number, number],
    camForward: readonly [number, number, number],
    uniformScale: number,
    near: number,
    isOrtho: boolean,
    viewLodScale: number,
    capacity: number,
    overrideProjectedScale: number,
    computeSignature: boolean,
  ): CutEvalSummary {
    const needAccept = asset.tables.groupCount + 2;
    if (this.acceptScratch.length < needAccept) {
      this.acceptScratch = new Uint8Array(Math.max(256, needAccept * 2));
    }
    evaluateGroupAcceptDecisions(
      asset,
      this.acceptScratch,
      world,
      worldOff,
      camOrigin,
      camForward,
      uniformScale,
      near,
      isOrtho,
      viewLodScale,
      overrideProjectedScale,
    );
    return summarizeSelectedClusters(asset, this.acceptScratch, capacity, computeSignature);
  }

  private emptyViewPlan(
    view: ClusterLodViewInput,
    reason?: ClusterLodRejectionReason,
    rejectedInstances = 0,
    failedObjectIds: readonly number[] = [],
  ): ClusterLodPreparedViewPlan {
    return {
      viewKey: view.viewKey,
      isShadow: view.isShadow,
      active: false,
      initShaderId: 0 as ShaderProgramId,
      decideShaderId: 0 as ShaderProgramId,
      emitShaderId: 0 as ShaderProgramId,
      finishShaderId: 0 as ShaderProgramId,
      debugRasterShaderId: 0 as ShaderProgramId,
      dummyDebugBuffer: (this.dummyDebugBuffer ?? 0) as BufferId,
      maxLodLevel: 0,
      draws: [],
      dispatches: [],
      failedObjectIds,
      diagnostics: {
        view: view.viewKey,
        isShadow: view.isShadow,
        active: false,
        ...(reason !== undefined ? { reason } : {}),
        batchCount: 0,
        tierInstanceCounts: [0, 0, 0, 0],
        viewBatchBufferBytes: 0,
        cpuCutEvalMs: 0,
        cpuPrepareMs: 0,
        admittedInstances: 0,
        rejectedInstances,
        candidateClusters: 0,
        selectedClusters: 0,
        submittedTriangles: 0,
        overflowFallbacks: 0,
        indexCopyBytes: 0,
        activeLevelHistogram: [],
      },
    };
  }

  private checkDeviceCapabilities(supportsCompute: boolean): ClusterLodRejectionReason | undefined {
    if (!supportsCompute) return 'compute-unsupported';
    const lim = this.kernel.deviceLimits?.();
    if (lim !== undefined && (lim.maxStorageBuffersPerShaderStage ?? 8) < 8) {
      return 'device-limits-insufficient';
    }
    return undefined;
  }

  private resolveDeviceBatchCaps(): { readonly maxWg: number; readonly hardMaxBytes: number } {
    const lim = this.kernel.deviceLimits?.();
    const maxWg = Math.min(
      DEFAULT_MAX_WORKGROUPS_PER_DIM,
      Math.max(
        1,
        Math.trunc(lim?.maxComputeWorkgroupsPerDimension ?? DEFAULT_MAX_WORKGROUPS_PER_DIM),
      ),
    );
    const maxStorageBind = lim?.maxStorageBufferBindingSize ?? CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES;
    const maxBuf = lim?.maxBufferSize ?? CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES;
    const hardMaxBytes = Math.max(
      1024,
      Math.min(CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES, maxStorageBind, maxBuf),
    );
    return { maxWg, hardMaxBytes };
  }

  private attachOcclusion(
    input: ClusterLodPrepareViewInput,
    plan: ClusterLodPreparedViewPlan,
  ): void {
    if (
      input.twoPassOcclusion &&
      !input.view.isShadow &&
      !input.view.orthographicCutOnly &&
      !this.mainViewPlan &&
      canOcclude(plan)
    ) {
      this.hzb ??= new ClusterLodHzb(this.assets, this.resolveDeviceBatchCaps().hardMaxBytes);
      Object.assign(plan, { occlusion: this.hzb });
    }
  }

  prepareView(
    input: ClusterLodPrepareViewInput,
    supportsCompute: boolean,
  ): ClusterLodPreparedViewPlan {
    if (!input.enabled || this.assetsByMeshId.size === 0) {
      return this.emptyViewPlan(input.view, input.enabled ? undefined : 'disabled');
    }
    const t0 = performance.now();
    const capFail = this.checkDeviceCapabilities(supportsCompute);
    if (capFail !== undefined) {
      this.recordFallbackReason(capFail);
      return this.emptyViewPlan(input.view, capFail);
    }
    const camBasis = resolveViewCameraBasis(input.view);
    const viewLodScale = computeViewLodScale(input.view);
    const cullVp = input.view.cullViewProjMatrix ?? input.view.viewProjMatrix;
    if (
      (input.view.orthographicCutOnly &&
        (!input.view.isShadow ||
          !input.view.isOrthographic ||
          input.overrideProjectedScale !== undefined)) ||
      !camBasis ||
      viewLodScale === undefined ||
      !isFiniteArray(input.view.viewProjMatrix, 0, 16) ||
      !isFiniteArray(cullVp, 0, 16)
    ) {
      this.recordFallbackReason('invalid-view-projection');
      return this.emptyViewPlan(input.view, 'invalid-view-projection');
    }
    if (input.rowToObjectId === undefined) return this.emptyViewPlan(input.view);
    const needDebug = !input.view.isShadow && input.emitDebugMeta;
    if (!this.ensureShaders(needDebug)) {
      this.recordFallbackReason('gpu-resource-allocation-failed');
      return this.emptyViewPlan(input.view, 'gpu-resource-allocation-failed');
    }

    extractFrustumPlanes(cullVp, this.frustumScratch, input.view.isShadow);
    const plan = this.collectAndUploadViewPlan(
      input,
      camBasis.origin,
      camBasis.forward,
      viewLodScale,
      needDebug,
      t0,
    );
    this.attachOcclusion(input, plan);
    // activePlans is borrowed by the general selector. Window-owned plans
    // never enter it, including when the frame bundle was already published.
    if (!input.view.orthographicCutOnly) this.framePlans.push(plan);
    if (!input.view.isShadow && this.mainViewPlan === undefined) this.mainViewPlan = plan;
    return plan;
  }

  private snapshotRows(raw: ArrayLike<number>): Uint32Array {
    const n = raw.length;
    if (this.rowToObjScratch === undefined || this.rowToObjScratch.length < n) {
      this.rowToObjScratch = new Uint32Array(Math.max(256, n * 2));
    }
    for (let i = 0; i < n; i++) this.rowToObjScratch[i] = raw[i] ?? 0;
    return this.rowToObjScratch;
  }

  private tryCollectCandidateRow(
    input: ClusterLodPrepareViewInput,
    sceneRow: number,
    objectId: number,
    activeGpuCount: number,
    maxShadow: number,
    out: CandidateClusterRow[],
  ): 'skip' | 'frustum-culled' | 'admitted-gpu' | 'admitted-shadow-fb' | 'rejected' {
    const obj = input.resolveObject(objectId);
    if (
      !obj ||
      (obj.objFlags & OBJ_FLAG_VISIBLE) === 0 ||
      (obj.layerMask & input.layerMask) === 0
    ) {
      return 'skip';
    }
    if (!this.assetsByMeshId.has(obj.meshId) && obj.queue !== CLUSTER_LOD_OPAQUE_QUEUE)
      return 'skip';
    const mesh = input.meshesById.get(obj.meshId);
    const mat = input.materialsById.get(obj.materialId);
    const matMeta = input.materialMetaById.get(obj.materialId);
    const adm = this.checkObjectAdmission(obj, mesh, mat);
    if (!adm.eligible || matMeta === undefined || mesh === undefined) {
      this.recordFallbackReason(adm.eligible ? 'non-opaque-or-multi-material' : adm.reason);
      return 'rejected';
    }
    if (obj.queue !== CLUSTER_LOD_OPAQUE_QUEUE) return 'skip';
    const inFrustum =
      (obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0 ||
      worldAabbIntersectsFrustum(
        obj.world,
        obj.offset,
        obj.localBoundsMin,
        obj.localBoundsMax,
        this.frustumScratch,
      );
    if (!inFrustum) return 'frustum-culled';
    const shadowFallbackOnly = input.view.isShadow && activeGpuCount >= maxShadow;
    if (shadowFallbackOnly) this.recordFallbackReason('output-capacity-exceeded');
    out.push({
      sceneRow,
      objectId,
      obj,
      mesh,
      matMeta,
      asset: adm.asset,
      uniformScale: adm.uniformScale,
      shadowFallbackOnly,
    });
    return shadowFallbackOnly ? 'admitted-shadow-fb' : 'admitted-gpu';
  }

  private collectAndUploadViewPlan(
    input: ClusterLodPrepareViewInput,
    camOrigin: readonly [number, number, number],
    camForward: readonly [number, number, number],
    viewLodScale: number,
    needDebug: boolean,
    viewStartMs: number,
  ): ClusterLodPreparedViewPlan {
    const rawRows = input.rowToObjectId as ArrayLike<number>;
    const rowCount = rawRows.length;
    const rows = this.snapshotRows(rawRows);
    const candidates: CandidateClusterRow[] = [];
    let frustumCulledObjectIds: number[] | undefined;
    let rejected = 0;
    let activeGpuCount = 0;
    const maxShadow = input.view.isShadow
      ? (input.view.maxShadowInstances ?? 256)
      : Number.MAX_SAFE_INTEGER;

    for (let sceneRow = 0; sceneRow < rowCount; sceneRow++) {
      const objectId = rows[sceneRow];
      if (!objectId) continue;
      const status = this.tryCollectCandidateRow(
        input,
        sceneRow,
        objectId,
        activeGpuCount,
        maxShadow,
        candidates,
      );
      if (status === 'admitted-gpu') activeGpuCount++;
      else if (status === 'rejected') rejected++;
      else if (status === 'frustum-culled' && !input.view.isShadow) {
        frustumCulledObjectIds ??= [];
        frustumCulledObjectIds.push(objectId);
      }
    }

    if (candidates.length === 0) {
      this.frameCpuPrepareMs += performance.now() - viewStartMs;
      const empty = this.emptyViewPlan(input.view, undefined, rejected);
      return frustumCulledObjectIds ? { ...empty, frustumCulledObjectIds } : empty;
    }

    const priorDraws = this.framePlans.reduce((acc, p) => acc + p.draws.length, 0);
    // A window draw carries its own scene row. Growing the regular draw
    // buffer here could retire a main-view binding that is still in use.
    const rowSliceBuf = input.view.orthographicCutOnly
      ? (0 as BufferId)
      : this.ensureRowSliceBuffer(priorDraws + candidates.length);
    if (rowSliceBuf === undefined) {
      this.recordFallbackReason('gpu-resource-allocation-failed');
      this.frameCpuPrepareMs += performance.now() - viewStartMs;
      return this.emptyViewPlan(
        input.view,
        'gpu-resource-allocation-failed',
        rejected,
        candidates.map((c) => c.objectId),
      );
    }

    return this.buildBatchedCandidateDispatches(
      input,
      candidates,
      priorDraws,
      rowSliceBuf,
      camOrigin,
      camForward,
      viewLodScale,
      needDebug,
      rejected,
      viewStartMs,
      frustumCulledObjectIds,
    );
  }

  private buildFallbackOnlyDraw(
    c: CandidateClusterRow,
    instKey: string,
    rowSliceBuf: BufferId,
    sliceByteOffset: number,
  ): ClusterLodPreparedInstanceDraw {
    const subIdx = Math.max(0, Math.min(c.asset.sectionCount - 1, c.obj.submeshStart));
    const fbSub = c.asset.fallbackSubmeshes[subIdx] ?? {
      firstIndex: 0,
      indexCount: c.asset.tables.fallbackIndices.length,
      materialSlot: 0,
    };
    return {
      instanceKey: instKey,
      objectId: c.objectId,
      sceneRow: c.sceneRow,
      objFlags: c.obj.objFlags,
      meshId: c.obj.meshId,
      materialId: c.obj.materialId,
      shaderProgramId: c.matMeta.shaderProgramId,
      renderStateBits: c.matMeta.renderStateBits,
      vertexLayoutId: c.mesh.skinned ? 2 : 1,
      vertexStrideBytes: resolveVertexStrideBytes(c.mesh),
      hasSplitStreams: c.mesh.hasSplitStreams === true,
      submeshIndex: subIdx,
      materialSlot: fbSub.materialSlot,
      outputCapacity: 0,
      fallbackFirstIndex: fbSub.firstIndex,
      fallbackIndexCount: fbSub.indexCount,
      selectedIndexBuffer: 0 as BufferId,
      selectedFirstIndex: 0,
      fallbackIndexBuffer: c.asset.fallbackIndexBuffer,
      drawPairBuffer: 0 as BufferId,
      selectedDrawByteOffset: CLUSTER_LOD_SELECTED_DRAW_OFFSET,
      fallbackDrawByteOffset: CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
      debugTriOffset: 0,
      rowSliceBuffer: rowSliceBuf,
      rowSliceByteOffset: sliceByteOffset,
      cutChanged: false,
      fallbackOnly: true,
    };
  }

  private consumeCutSignatureChange(
    instKey: string,
    asset: RegisteredClusterLodAsset,
    signature: number,
    overflowed: boolean,
    isShadow: boolean,
    motionHistoryMode: ClusterLodMotionHistoryMode,
  ): boolean {
    if (isShadow) return false;
    const prev = this.cutHistory.get(instKey);
    const sameAsset =
      prev !== undefined &&
      prev.meshId === asset.meshId &&
      prev.assetGeneration === asset.generation;
    const changed =
      prev !== undefined &&
      (!sameAsset ||
        prev.lastSeenFrame !== this.submittedFrame ||
        prev.overflowed !== overflowed ||
        (motionHistoryMode === 'cut-signature' && prev.signature !== signature));
    this.stagedCuts.set(instKey, {
      meshId: asset.meshId,
      assetGeneration: asset.generation,
      signature,
      overflowed,
      lastSeenFrame: this.submittedFrame + 1,
    });
    return changed;
  }

  private emitShadowFallbackChunk(
    chunk: readonly CandidateClusterRow[],
    viewKey: string,
    priorDraws: number,
    rowSliceBuf: BufferId,
    acc: ViewPlanAccumulator,
  ): void {
    const wordsPerSlice = CLUSTER_LOD_SLICE_ALIGN_BYTES / 4;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i] as CandidateClusterRow;
      const slotIndex = priorDraws + acc.draws.length;
      const sliceByteOffset = slotIndex * CLUSTER_LOD_SLICE_ALIGN_BYTES;
      if (rowSliceBuf) this.rowSliceWords[slotIndex * wordsPerSlice] = c.sceneRow >>> 0;
      acc.draws.push(
        this.buildFallbackOnlyDraw(c, `${viewKey}:${c.objectId}`, rowSliceBuf, sliceByteOffset),
      );
      acc.overflowFallbacks++;
      acc.submittedTriangles += Math.floor(c.asset.tables.fallbackIndices.length / 3);
    }
  }

  private recordFailedChunk(
    chunk: readonly EvaluatedCandidateRow[],
    reason: ClusterLodRejectionReason,
    input: ClusterLodPrepareViewInput,
    priorDraws: number,
    rowSliceBuf: BufferId,
    acc: ViewPlanAccumulator,
  ): void {
    this.recordFallbackReason(reason, chunk.length);
    if (input.view.isShadow) {
      this.emitShadowFallbackChunk(
        chunk.map((e) => e.candidate),
        input.view.viewKey,
        priorDraws,
        rowSliceBuf,
        acc,
      );
      return;
    }
    acc.rejected += chunk.length;
    for (let i = 0; i < chunk.length; i++) {
      acc.failedObjectIds.push((chunk[i] as EvaluatedCandidateRow).candidate.objectId);
    }
  }

  private accumulateEvalStats(
    asset: RegisteredClusterLodAsset,
    evalStats: CutEvalSummary,
    tierIndex: 0 | 1 | 2 | 3,
    acc: ViewPlanAccumulator,
  ): void {
    acc.tierCounts[tierIndex] += 1;
    acc.candidateClusters += asset.tables.clusterCount;
    acc.selectedClusters += evalStats.selectedClusters;
    if (evalStats.overflow) {
      acc.overflowFallbacks++;
      this.recordFallbackReason('output-capacity-exceeded');
      acc.submittedTriangles += Math.floor(asset.tables.fallbackIndices.length / 3);
    } else {
      acc.submittedTriangles += Math.floor(evalStats.selectedIndices / 3);
      acc.indexCopyBytes += evalStats.selectedIndices * 4;
    }
    if (asset.maxLodLevel > acc.maxLodLevel) acc.maxLodLevel = asset.maxLodLevel;
    for (let l = 0; l < evalStats.levelHistogram.length; l++) {
      acc.levelHist[l] = (acc.levelHist[l] ?? 0) + (evalStats.levelHistogram[l] ?? 0);
    }
  }

  private evaluateOrthographicCut(
    asset: RegisteredClusterLodAsset,
    uniformScale: number,
    viewLodScale: number,
    capacity: number,
  ): CutEvalSummary {
    const scale = Math.fround(viewLodScale * uniformScale);
    const cut = this.orthographicCut(asset);
    if (scale !== cut.lastScale || !cut.lastSummary) {
      cut.lastSummary = this.orthographicSummary(asset, cut, scale);
      cut.lastScale = scale;
    }
    // Capacity only gates the completed cut. A small view must never poison a
    // later view with the same decision and enough room for all its indices.
    if (!(cut.lastSummary.selectedIndices > capacity)) return cut.lastSummary;
    cut.overflow ??= {
      signature: CUT_SIG_OVERFLOW,
      selectedClusters: 0,
      selectedIndices: 0,
      overflow: true,
      levelHistogram: new Array<number>(asset.maxLodLevel + 1).fill(0),
    };
    return cut.overflow;
  }

  private orthographicSummary(
    asset: RegisteredClusterLodAsset,
    cut: OrthographicCut,
    scale: number,
  ): CutEvalSummary {
    // Keep a single-scale caster on the direct path. Only build the index
    // after a second distinct scale. Null records a rejected byte budget.
    if (cut.lastSummary && cut.table === undefined) {
      // This path never hashes temporal signatures. Seed every row with the
      // unbounded direct result so overflow signatures cannot leak across rows.
      cut.table = buildOrthographicSummaryTable(asset, cut.errors, cut.lastSummary.signature);
    }
    if (cut.table) return selectOrthographicSummary(cut.table, scale);
    const errors = cut.errors;
    if (this.acceptScratch.length < errors.length)
      this.acceptScratch = new Uint8Array(errors.length * 2);
    for (let i = 0; i < errors.length; i++) {
      const error = errors[i] as number;
      this.acceptScratch[i] = error >= 0 && 1 > Math.fround(scale * error) ? 1 : 0;
    }
    return summarizeSelectedClusters(asset, this.acceptScratch, Infinity, false);
  }

  private evaluateAndTierCandidate(
    c: CandidateClusterRow,
    input: ClusterLodPrepareViewInput,
    camOrigin: readonly [number, number, number],
    camForward: readonly [number, number, number],
    viewLodScale: number,
    acc: ViewPlanAccumulator,
  ): EvaluatedCandidateRow {
    const assetMaxCap = Math.max(4, input.outputCapacityOverride ?? c.asset.outputCapacity);
    const motionMode: ClusterLodMotionHistoryMode = input.motionHistoryMode ?? 'cut-signature';
    const cpuMode: ClusterLodCpuSelectionMode =
      motionMode === 'cut-signature' ? 'full-cpu-cut' : (input.cpuSelectionMode ?? 'full-cpu-cut');

    const tCut0 = performance.now();
    let rawEval: CutEvalSummary;
    if (input.view.orthographicCutOnly) {
      rawEval = this.evaluateOrthographicCut(c.asset, c.uniformScale, viewLodScale, assetMaxCap);
    } else if (cpuMode === 'full-cpu-cut') {
      rawEval = this.evaluateInstanceCut(
        c.asset,
        c.obj.world,
        c.obj.offset,
        camOrigin,
        camForward,
        c.uniformScale,
        input.view.near,
        input.view.isOrthographic,
        viewLodScale,
        assetMaxCap,
        input.overrideProjectedScale ?? 0,
        !input.view.isShadow && motionMode === 'cut-signature',
      );
    } else {
      c.asset.tierProxy ??= buildClusterLodAssetTierProxy(
        c.asset.tables,
        c.asset.levelRanges,
        c.asset.groupLevelZeroBased,
      );
      const fast = estimateInstanceCutFromTierProxy(
        c.asset.tierProxy,
        c.asset.maxLodLevel,
        c.obj.world,
        c.obj.offset,
        camOrigin,
        camForward,
        c.uniformScale,
        input.view.near,
        input.view.isOrthographic,
        viewLodScale,
        assetMaxCap,
        input.overrideProjectedScale ?? 0,
      );
      rawEval = {
        signature: fast.overflow ? CUT_SIG_OVERFLOW : 0,
        selectedClusters: fast.estimatedSelectedClusters,
        selectedIndices: fast.estimatedSelectedIndices,
        overflow: fast.overflow,
        levelHistogram: fast.levelHistogram,
      };
    }
    acc.cpuCutEvalMs += performance.now() - tCut0;

    const { tierIndex, tierStrideU32 } = selectCapacityTierForCandidate(
      rawEval,
      assetMaxCap,
      input.tierSafetyMultiplier,
      input.outputCapacityOverride !== undefined,
    );
    const slotLogicalCap = Math.min(assetMaxCap, tierStrideU32);
    const evalStats: CutEvalSummary =
      !rawEval.overflow && rawEval.selectedIndices > slotLogicalCap
        ? {
            signature: CUT_SIG_OVERFLOW,
            selectedClusters: 0,
            selectedIndices: 0,
            overflow: true,
            levelHistogram: [],
          }
        : rawEval;
    return {
      candidate: c,
      evalStats,
      tierIndex,
      tierStrideU32,
      slotLogicalCap,
    };
  }

  private resolveInstanceSection(
    asset: RegisteredClusterLodAsset,
    instIdx: number,
    submeshStart: number,
  ): {
    readonly subIdx: number;
    readonly leaderSlot: number;
    readonly fbSub: {
      readonly firstIndex: number;
      readonly indexCount: number;
      readonly materialSlot: number;
    };
  } {
    const isMultiMat = asset.sectionCount > 1;
    const subIdx = isMultiMat ? Math.max(0, Math.min(asset.sectionCount - 1, submeshStart)) : 0;
    const leaderSlot = isMultiMat ? Math.max(0, instIdx - subIdx) : instIdx;
    const fbSub = asset.fallbackSubmeshes[subIdx] ?? {
      firstIndex: 0,
      indexCount: asset.tables.fallbackIndices.length,
      materialSlot: 0,
    };
    return { subIdx, leaderSlot, fbSub };
  }

  private canUseCompactReferences(
    input: ClusterLodPrepareViewInput,
    asset: RegisteredClusterLodAsset,
    debug: boolean,
  ): boolean {
    if (
      !input.compactVisibleReferences ||
      !input.twoPassOcclusion ||
      input.view.isShadow ||
      debug ||
      asset.sectionCount !== 1 ||
      !visibleStride(asset, input)
    )
      return false;
    this.referenceTraverse ??= this.registerComputeOnce(
      undefined,
      buildClusterLodTraverseWgsl(true),
      'cs_cluster_lod_traverse',
      [...CLUSTER_LOD_TRAVERSE_BGL, { binding: 9, visibility: 4, buffer: { type: 'storage' } }],
      'cluster-lod-reference-traverse',
    );
    this.referenceEmit ??= this.registerComputeOnce(
      undefined,
      buildClusterLodEmitVisibleWgsl(true),
      'cs_cluster_lod_emit_visible',
      CLUSTER_LOD_EMIT_VISIBLE_BGL,
      'cluster-lod-reference-emit',
    );
    return Boolean(this.referenceTraverse && this.referenceEmit);
  }

  private indexPoolLayout(
    input: ClusterLodPrepareViewInput,
    asset: RegisteredClusterLodAsset,
    debug: boolean,
    row: EvaluatedCandidateRow,
  ): IndexPoolLayout | undefined {
    const bytes = input.pooledIndexBytesPerRow;
    if (bytes === undefined || bytes < 4 || bytes % 4 !== 0) return undefined;
    const pool: IndexPoolLayout | undefined =
      bytes < row.tierStrideU32 * 4
        ? { kind: 'budget', rowIndices: bytes / 4 }
        : sharedTierLayout(input, asset, row.tierIndex, row.tierStrideU32);
    if (!pool || !this.canUseCompactReferences(input, asset, debug)) return undefined;
    this.reserveIndices ??= this.registerComputeOnce(
      undefined,
      CLUSTER_LOD_INDEX_POOL_WGSL,
      'reserveIndexRanges',
      CLUSTER_LOD_INDEX_POOL_BGL,
      'cluster-lod-reserve-indices',
    );
    return this.reserveIndices ? pool : undefined;
  }

  private prepareHierarchyTraversal(
    asset: RegisteredClusterLodAsset,
    st: DynamicBatchState,
    batchKey: string,
    input: ClusterLodPrepareViewInput,
    compact: boolean,
  ): ClusterLodHierarchyTraverseDispatch | undefined {
    const visibleRecordStride = visibleStride(asset, input);
    if (!visibleRecordStride) return;
    if (!compact && !this.ensureTraversalShaders()) return;
    const hierarchy = this.ensureAssetHierarchyGpu(asset);
    if (!hierarchy || !this.ensureBatchTraverseBuffers(st, batchKey, visibleRecordStride, compact))
      return;
    return {
      compactReferences: compact,
      traverseShaderId: (compact ? this.referenceTraverse : this.traverseShader) as ShaderProgramId,
      emitVisibleShaderId: (compact
        ? this.referenceEmit
        : this.emitVisibleShader) as ShaderProgramId,
      frustumUniformBytes: packClusterLodFrustumUniform(
        this.frustumScratch,
        true,
        hierarchy.data.nodeCount,
        visibleRecordStride,
        undefined,
        st.pooledIndexCapacity ? asset.tables.indices.length : 0,
      ),
      nodesBuffer: hierarchy.nodesBuffer,
      leafIdsBuffer: hierarchy.leafIdsBuffer,
      traverseCountersBuffer: st.traverseCountersBuffer as BufferId,
      visibleRecordsBuffer: st.visibleRecordsBuffer as BufferId,
      visibleRecordStride,
    };
  }

  private prepareChunkBuffers(
    asset: RegisteredClusterLodAsset,
    batchSize: number,
    chunkIdx: number,
    groupKey: string,
    chunkStart: number,
    groupLayout: AssetBatchLayout,
    input: ClusterLodPrepareViewInput,
    needDebug: boolean,
  ) {
    const layout =
      batchSize === 1 && groupLayout.pool?.kind === 'tier'
        ? { ...groupLayout, pool: undefined }
        : groupLayout;
    const compact = this.canUseCompactReferences(input, asset, needDebug);
    const pool = layout.pool;
    const suffix = pool ? `:${pool.kind === 'tier' ? 'h' : 'p'}${pool.rowIndices}` : '';
    const batchKey = `${input.view.viewKey}:m${asset.meshId}:g${asset.generation}:t${layout.tierIndex}:s${layout.outputStrideU32}${suffix}:c${chunkIdx}`;
    const orthographicCutOnly = input.view.orthographicCutOnly === true;
    const errors = orthographicCutOnly ? this.ensureOrthographicCut(asset) : (0 as BufferId);
    const st = this.ensureBatchState(
      batchKey,
      input.view.viewKey,
      groupKey,
      chunkStart,
      asset,
      batchSize,
      layout,
      needDebug,
      orthographicCutOnly,
    );
    const hierarchyTraverse =
      st && this.prepareHierarchyTraversal(asset, st, batchKey, input, compact);
    if (
      st === undefined ||
      (orthographicCutOnly && !errors) ||
      (layout.pool && !hierarchyTraverse?.compactReferences)
    ) {
      return undefined;
    }
    return { st, batchKey, hierarchyTraverse, errors };
  }

  private processSingleAssetBatchChunk(
    asset: RegisteredClusterLodAsset,
    chunk: readonly EvaluatedCandidateRow[],
    chunkIdx: number,
    groupKey: string,
    chunkStart: number,
    layout: AssetBatchLayout,
    input: ClusterLodPrepareViewInput,
    priorDraws: number,
    rowSliceBuf: BufferId,
    camOrigin: readonly [number, number, number],
    camForward: readonly [number, number, number],
    viewLodScale: number,
    needDebug: boolean,
    acc: ViewPlanAccumulator,
  ): void {
    const batchSize = chunk.length;
    const prepared = this.prepareChunkBuffers(
      asset,
      batchSize,
      chunkIdx,
      groupKey,
      chunkStart,
      layout,
      input,
      needDebug,
    );
    if (!prepared) {
      this.recordFailedChunk(
        chunk,
        'gpu-resource-allocation-failed',
        input,
        priorDraws,
        rowSliceBuf,
        acc,
      );
      return;
    }
    const { st, batchKey, hierarchyTraverse, errors } = prepared;
    const pool = st.pooledIndexCapacity;
    const bytesBefore = acc.indexCopyBytes;
    const scratch = this.ensureSelectParamsScratch(batchSize);
    const wordsPerSlice = CLUSTER_LOD_SLICE_ALIGN_BYTES / 4;
    const isMultiMat = asset.sectionCount > 1;
    for (let instIdx = 0; instIdx < batchSize; instIdx++) {
      const ev = chunk[instIdx] as EvaluatedCandidateRow;
      const c = ev.candidate;
      const { subIdx, leaderSlot, fbSub } = this.resolveInstanceSection(
        asset,
        instIdx,
        c.obj.submeshStart,
      );
      const instKey = `${input.view.viewKey}:${c.objectId}`;
      const motionMode: ClusterLodMotionHistoryMode = input.motionHistoryMode ?? 'cut-signature';
      const cutChanged = this.consumeCutSignatureChange(
        instKey,
        asset,
        ev.evalStats.signature,
        ev.evalStats.overflow,
        input.view.isShadow,
        motionMode,
      );
      const slotIndex = priorDraws + acc.draws.length;
      const sliceByteOffset = slotIndex * CLUSTER_LOD_SLICE_ALIGN_BYTES;
      if (rowSliceBuf) this.rowSliceWords[slotIndex * wordsPerSlice] = c.sceneRow >>> 0;

      packClusterLodSelectUniform(
        {
          worldMatrix: c.obj.world,
          worldOffset: c.obj.offset,
          camWorldOrigin: camOrigin,
          near: input.view.near,
          camWorldForward: camForward,
          uniformScale: c.uniformScale,
          viewLodScale,
          isOrthographic: input.view.isOrthographic,
          groupCount: asset.tables.groupCount,
          clusterCount: asset.tables.clusterCount,
          outputCapacity: ev.slotLogicalCap,
          fallbackFirstIndex: fbSub.firstIndex,
          fallbackIndexCount: fbSub.indexCount,
          emitDebugMeta: needDebug,
          groupLevelZeroBased: asset.groupLevelZeroBased,
          overrideProjectedScale: input.overrideProjectedScale,
          hasMaterialFilter: isMultiMat,
          materialSectionIndex: subIdx,
          materialSectionCount: asset.sectionCount,
          leaderBatchSlot: leaderSlot,
        },
        scratch.subarray(
          instIdx * CLUSTER_LOD_SELECT_UNIFORM_BYTES,
          (instIdx + 1) * CLUSTER_LOD_SELECT_UNIFORM_BYTES,
        ),
      );

      const pairBase = instIdx * CLUSTER_LOD_DRAW_PAIR_BYTES;
      acc.draws.push({
        encodedConsumers: input.view.isShadow ? undefined : 0,
        instanceKey: instKey,
        batchKey,
        capacityTier: layout.tierIndex,
        objectId: c.objectId,
        sceneRow: c.sceneRow,
        objFlags: c.obj.objFlags,
        meshId: c.obj.meshId,
        materialId: c.obj.materialId,
        shaderProgramId: c.matMeta.shaderProgramId,
        baseQueue: c.obj.baseQueue,
        renderStateBits: c.matMeta.renderStateBits,
        vertexLayoutId: c.mesh.skinned ? 2 : 1,
        vertexStrideBytes: resolveVertexStrideBytes(c.mesh),
        hasSplitStreams: c.mesh.hasSplitStreams === true,
        submeshIndex: subIdx,
        materialSlot: fbSub.materialSlot,
        outputCapacity: ev.slotLogicalCap,
        fallbackFirstIndex: fbSub.firstIndex,
        fallbackIndexCount: fbSub.indexCount,
        selectedIndexBuffer: st.outputIndexBuffer,
        selectedFirstIndex: pool ? 0 : instIdx * st.outputStrideU32,
        ...(pool ? { pooledIndexCapacity: pool } : {}),
        fallbackIndexBuffer: asset.fallbackIndexBuffer,
        drawPairBuffer: st.drawPairsBuffer,
        selectedDrawByteOffset: pairBase + CLUSTER_LOD_SELECTED_DRAW_OFFSET,
        fallbackDrawByteOffset: pairBase + CLUSTER_LOD_FALLBACK_DRAW_OFFSET,
        ...(st.debugTriMetaBuffer !== undefined
          ? { debugTriMetaBuffer: st.debugTriMetaBuffer, debugMaxLodLevel: asset.maxLodLevel }
          : {}),
        debugTriOffset: needDebug ? instIdx * st.debugTriStride : 0,
        rowSliceBuffer: rowSliceBuf,
        rowSliceByteOffset: sliceByteOffset,
        cutChanged,
      });
      if (ev.countInstanceStats !== false) {
        this.accumulateEvalStats(asset, ev.evalStats, layout.tierIndex, acc);
      }
    }

    const reuseSelection = stageShadowCut(st, input, scratch, batchSize);
    if (reuseSelection) {
      acc.reusedShadowBatches++;
      acc.indexCopyBytes = bytesBefore;
    } else {
      this.assets.writeBuffer(
        st.selectParamsBuffer,
        0,
        scratch.subarray(0, batchSize * CLUSTER_LOD_SELECT_UNIFORM_BYTES),
      );
    }

    if (!acc.countedBatchKeys.has(batchKey)) {
      acc.countedBatchKeys.add(batchKey);
      acc.viewBatchBufferBytes += st.coreBufferBytes + st.debugBufferBytes + st.traverseBufferBytes;
    }

    acc.dispatches.push({
      reuseSelection,
      ...(pool
        ? { indexPool: { capacity: pool, shader: this.reserveIndices as ShaderProgramId } }
        : {}),
      shadowCut: st.shadowCut,
      emitWorkgroupsX: layout.emitWorkgroupsX,
      batchKey,
      tierIndex: layout.tierIndex,
      asset,
      batchSize,
      decisionStrideU32: st.decisionStrideU32,
      outputStrideU32: st.outputStrideU32,
      debugTriStride: st.debugTriStride,
      emitDebugMeta: needDebug,
      orthographicErrorsBuffer: errors,
      batchUniformBytes: packClusterLodBatchUniform({
        batchSize,
        groupCount: asset.tables.groupCount,
        clusterCount: asset.tables.clusterCount,
        decisionStrideU32: st.decisionStrideU32,
        outputStrideU32: st.outputStrideU32,
        debugTriStride: st.debugTriStride,
        emitDebugMeta: needDebug,
        pooledIndices: !!pool,
        visibleRecordStride: hierarchyTraverse?.visibleRecordStride ?? 0,
      }),
      selectParamsBuffer: st.selectParamsBuffer,
      decisionsBuffer: st.decisionsBuffer,
      countersBuffer: st.countersBuffer,
      outputIndexBuffer: st.outputIndexBuffer,
      drawPairsBuffer: st.drawPairsBuffer,
      debugBufferForEmit: st.debugTriMetaBuffer ?? (this.dummyDebugBuffer as BufferId),
      ...(hierarchyTraverse !== undefined ? { hierarchyTraverse } : {}),
    });
  }

  private writeRowSlices(buffer: BufferId, first: number, count: number): void {
    if (!buffer || count === 0) return;
    const start = first * CLUSTER_LOD_SLICE_ALIGN_BYTES;
    this.assets.writeBuffer(
      buffer,
      start,
      this.rowSliceScratch.subarray(start, start + count * CLUSTER_LOD_SLICE_ALIGN_BYTES),
    );
  }

  private buildBatchedCandidateDispatches(
    input: ClusterLodPrepareViewInput,
    candidates: readonly CandidateClusterRow[],
    priorDraws: number,
    rowSliceBuf: BufferId,
    camOrigin: readonly [number, number, number],
    camForward: readonly [number, number, number],
    viewLodScale: number,
    needDebug: boolean,
    initialRejected: number,
    viewStartMs: number,
    frustumCulledObjectIds: readonly number[] | undefined,
  ): ClusterLodPreparedViewPlan {
    const acc: ViewPlanAccumulator = {
      reusedShadowBatches: 0,
      draws: [],
      dispatches: [],
      failedObjectIds: [],
      levelHist: [],
      tierCounts: [0, 0, 0, 0],
      countedBatchKeys: new Set<string>(),
      viewBatchBufferBytes: 0,
      cpuCutEvalMs: 0,
      rejected: initialRejected,
      candidateClusters: 0,
      selectedClusters: 0,
      submittedTriangles: 0,
      overflowFallbacks: 0,
      indexCopyBytes: 0,
      maxLodLevel: 0,
    };

    this.frameMotionHistoryMode = input.motionHistoryMode ?? 'cut-signature';
    this.frameCpuSelectionMode =
      this.frameMotionHistoryMode === 'cut-signature'
        ? 'full-cpu-cut'
        : (input.cpuSelectionMode ?? 'full-cpu-cut');
    this.frameGpuTraversalMode = input.gpuTraversalMode ?? 'flat';

    const candidatesByAsset = new Map<string, CandidateClusterRow[]>();
    const shadowFallbacks: CandidateClusterRow[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i] as CandidateClusterRow;
      if (c.shadowFallbackOnly) {
        shadowFallbacks.push(c);
        continue;
      }
      const aKey = `${c.asset.meshId}:${c.asset.generation}`;
      let list = candidatesByAsset.get(aKey);
      if (list === undefined) {
        list = [];
        candidatesByAsset.set(aKey, list);
      }
      list.push(c);
    }

    const poolKey = indexPoolKey(input, needDebug);
    const grouped = new Map<string, EvaluatedCandidateRow[]>();
    for (const assetCandidates of candidatesByAsset.values()) {
      const asset = (assetCandidates[0] as CandidateClusterRow).asset;
      const tuples = groupMultiMaterialCandidatesIntoTuples(assetCandidates, asset.sectionCount);
      for (const tuple of tuples) {
        const leaderEv = this.evaluateAndTierCandidate(
          tuple.leader,
          input,
          camOrigin,
          camForward,
          viewLodScale,
          acc,
        );
        const gKey = `${asset.meshId}:${asset.generation}:${leaderEv.tierIndex}:${leaderEv.tierStrideU32}${poolKey}`;
        let list = grouped.get(gKey);
        if (list === undefined) {
          list = [];
          grouped.set(gKey, list);
        }
        for (let m = 0; m < tuple.members.length; m++) {
          const member = tuple.members[m] as CandidateClusterRow;
          list.push({
            ...leaderEv,
            candidate: member,
            countInstanceStats: m === 0,
          });
        }
      }
    }

    const { maxWg, hardMaxBytes } = this.resolveDeviceBatchCaps();
    this.trimUnusedViewBatches(input.view.viewKey, grouped);
    for (const [groupKey, group] of grouped) {
      const first = group[0] as EvaluatedCandidateRow;
      const asset = first.candidate.asset;
      const layoutOrErr = computeAssetBatchLayout(
        asset,
        first.tierIndex,
        first.slotLogicalCap,
        first.tierStrideU32,
        needDebug,
        maxWg,
        hardMaxBytes,
        input.maxBatchByteBudgetOverride,
        visibleStride(asset, input),
        this.indexPoolLayout(input, asset, needDebug, first),
      );
      if (typeof layoutOrErr === 'string') {
        this.recordFailedChunk(group, layoutOrErr, input, priorDraws, rowSliceBuf, acc);
        continue;
      }
      if (layoutOrErr.maxBatchSize < asset.sectionCount) {
        this.recordFailedChunk(
          group,
          'output-capacity-exceeded',
          input,
          priorDraws,
          rowSliceBuf,
          acc,
        );
        continue;
      }
      const chunkStep = Math.max(
        asset.sectionCount,
        Math.floor(layoutOrErr.maxBatchSize / asset.sectionCount) * asset.sectionCount,
      );
      let chunkIdx = 0;
      for (let start = 0; start < group.length; start += chunkStep) {
        const chunk = group.slice(start, start + chunkStep);
        this.processSingleAssetBatchChunk(
          asset,
          chunk,
          chunkIdx++,
          groupKey,
          start,
          layoutOrErr,
          input,
          priorDraws,
          rowSliceBuf,
          camOrigin,
          camForward,
          viewLodScale,
          needDebug,
          acc,
        );
      }
    }

    if (shadowFallbacks.length > 0) {
      this.emitShadowFallbackChunk(
        shadowFallbacks,
        input.view.viewKey,
        priorDraws,
        rowSliceBuf,
        acc,
      );
    }

    this.writeRowSlices(rowSliceBuf, priorDraws, acc.draws.length);

    const viewPrepareMs = performance.now() - viewStartMs;
    this.frameCpuCutEvalMs += acc.cpuCutEvalMs;
    this.frameCpuPrepareMs += viewPrepareMs;

    return {
      viewKey: input.view.viewKey,
      isShadow: input.view.isShadow,
      active: acc.draws.length > 0,
      initShaderId: this.initShader as ShaderProgramId,
      decideShaderId: this.decideShader as ShaderProgramId,
      emitShaderId: this.emitShader as ShaderProgramId,
      finishShaderId: this.finishShader as ShaderProgramId,
      debugRasterShaderId: (this.debugRasterShader ?? 0) as ShaderProgramId,
      debugHitShaderId: this.debugHitShader,
      dummyDebugBuffer: (this.dummyDebugBuffer ?? 0) as BufferId,
      maxLodLevel: acc.maxLodLevel,
      draws: acc.draws,
      dispatches: acc.dispatches,
      frustumCulledObjectIds,
      failedObjectIds: acc.failedObjectIds,
      diagnostics: {
        view: input.view.viewKey,
        isShadow: input.view.isShadow,
        active: acc.draws.length > 0,
        batchCount: acc.dispatches.length,
        reusedShadowBatches: acc.reusedShadowBatches,
        tierInstanceCounts: acc.tierCounts,
        viewBatchBufferBytes: acc.viewBatchBufferBytes,
        cpuCutEvalMs: Number(acc.cpuCutEvalMs.toFixed(4)),
        cpuPrepareMs: Number(viewPrepareMs.toFixed(4)),
        admittedInstances: acc.draws.length,
        rejectedInstances: acc.rejected,
        candidateClusters: acc.candidateClusters,
        selectedClusters: acc.selectedClusters,
        submittedTriangles: acc.submittedTriangles,
        overflowFallbacks: acc.overflowFallbacks,
        indexCopyBytes: acc.indexCopyBytes,
        activeLevelHistogram: acc.levelHist,
      },
    };
  }

  private finalizeFrameDiagnostics(): void {
    if (this.frameEnabled && this.framePlans.length === 0 && this.frameFallbackReasons.size === 0) {
      const capFail = this.checkDeviceCapabilities(this.supportsComputeGetter());
      if (capFail !== undefined) this.recordFallbackReason(capFail);
    }
    const noReasons = this.frameFallbackReasons.size === 0;
    const noPlans = this.framePlans.length === 0;
    if (!this.frameEnabled && noPlans && noReasons) {
      this.lastFrameDiagnostics = undefined;
      return;
    }
    let activeViews = 0;
    let batchCount = 0;
    let admitted = 0;
    let rejected = 0;
    let candidateClusters = 0;
    let selectedClusters = 0;
    let submittedTriangles = 0;
    let overflowFallbacks = 0;
    let indexCopyBytes = 0;
    let maxLodLevel = 0;
    const tierCounts: [number, number, number, number] = [0, 0, 0, 0];
    const hist: number[] = [];
    const viewDiags: ClusterLodViewDiagnostics[] = [];

    for (const p of this.framePlans) {
      viewDiags.push(p.diagnostics);
      if (p.active) activeViews++;
      batchCount += p.diagnostics.batchCount;
      tierCounts[0] += p.diagnostics.tierInstanceCounts[0];
      tierCounts[1] += p.diagnostics.tierInstanceCounts[1];
      tierCounts[2] += p.diagnostics.tierInstanceCounts[2];
      tierCounts[3] += p.diagnostics.tierInstanceCounts[3];
      admitted += p.diagnostics.admittedInstances;
      rejected += p.diagnostics.rejectedInstances;
      candidateClusters += p.diagnostics.candidateClusters;
      selectedClusters += p.diagnostics.selectedClusters;
      submittedTriangles += p.diagnostics.submittedTriangles;
      overflowFallbacks += p.diagnostics.overflowFallbacks;
      indexCopyBytes += p.diagnostics.indexCopyBytes;
      if (p.maxLodLevel > maxLodLevel) maxLodLevel = p.maxLodLevel;
      for (let l = 0; l < p.diagnostics.activeLevelHistogram.length; l++) {
        hist[l] = (hist[l] ?? 0) + (p.diagnostics.activeLevelHistogram[l] ?? 0);
      }
    }
    const reasonsObj: Record<string, number> = {};
    let totalFallbacks = 0;
    for (const [k, v] of this.frameFallbackReasons) {
      reasonsObj[k] = v;
      totalFallbacks += v;
    }
    let gpuSelectMs = 0;
    let gpuTimingAvailable = false;
    const passTimings = (
      this.kernel as {
        lastPassTimings?: () => ReadonlyArray<{ readonly label: string; readonly gpuMs: number }>;
      }
    ).lastPassTimings?.();
    if (passTimings !== undefined) {
      for (const pt of passTimings) {
        if (pt.label.includes('cluster-lod-select')) {
          gpuSelectMs += pt.gpuMs;
          gpuTimingAvailable = true;
        }
      }
    }
    const activeDynamicBufferBytes = this.computeActiveDynamicBufferBytes();
    const counterSource =
      this.frameCpuSelectionMode === 'full-cpu-cut' ? 'cpu-estimate' : 'tier-proxy-estimate';
    this.lastFrameDiagnostics = {
      frameCounter: this.frameCounter,
      counterSource,
      motionHistoryMode: this.frameMotionHistoryMode,
      cpuSelectionMode: this.frameCpuSelectionMode,
      gpuTraversalMode: this.frameGpuTraversalMode,
      enabled: true,
      active: activeViews > 0,
      registeredAssets: this.assetsByMeshId.size,
      activeViews,
      batchCount,
      tierInstanceCounts: tierCounts,
      staticAssetBufferBytes: this.staticAssetBufferBytes,
      activeDynamicBufferBytes,
      peakDynamicBufferBytes: this.peakDynamicBufferBytes,
      admittedInstances: admitted,
      rejectedInstances: rejected,
      candidateClusters,
      selectedClusters,
      submittedTriangles,
      fallbackCount: Math.max(overflowFallbacks + rejected, totalFallbacks),
      fallbackReasons: reasonsObj,
      indexCopyBytes,
      activeLevelHistogram: hist,
      maxLodLevel,
      cpuCutEvalMs: Number(this.frameCpuCutEvalMs.toFixed(4)),
      cpuPrepareMs: Number(this.frameCpuPrepareMs.toFixed(4)),
      gpuTimingAvailable,
      gpuSelectMs: Number(gpuSelectMs.toFixed(4)),
      views: viewDiags,
    };
  }

  private decodeBatchGpuReadback(
    viewKey: string,
    snap: {
      readonly pooled: boolean;
      readonly compactReferences: boolean;
      readonly deferredExpansion: boolean;
      readonly mainDraws: readonly ClusterLodGpuInstanceReadback['mainDraw'][] | undefined;
      readonly batchKey: string;
      readonly meshId: MeshId;
      readonly generation: number;
      readonly tierIndex: number;
      readonly batchSize: number;
      readonly groupCount: number;
      readonly clusterCount: number;
    },
    cntBytes: Uint8Array,
    pairBytes: Uint8Array,
    travBytes?: Uint8Array | undefined,
  ): ClusterLodGpuBatchReadback | undefined {
    const needCnt = snap.batchSize * CLUSTER_LOD_COUNTERS_STRIDE_BYTES * (snap.pooled ? 2 : 1);
    const needPair = snap.batchSize * CLUSTER_LOD_DRAW_PAIR_BYTES;
    const needTrav = snap.batchSize * CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES;
    if (cntBytes.byteLength < needCnt || pairBytes.byteLength < needPair) return undefined;
    if (travBytes !== undefined && travBytes.byteLength < needTrav) return undefined;
    const cntView = new DataView(cntBytes.buffer, cntBytes.byteOffset, cntBytes.byteLength);
    const pairView = new DataView(pairBytes.buffer, pairBytes.byteOffset, pairBytes.byteLength);
    const travView =
      travBytes !== undefined
        ? new DataView(travBytes.buffer, travBytes.byteOffset, travBytes.byteLength)
        : undefined;
    let selectedClusters = 0;
    let emittedTriangles = 0;
    let submittedIndices = 0;
    let fallbackIndices = 0;
    let fallbackInstances = 0;
    let queuePeak = 0;
    let gpuVisitedNodes = 0;
    let gpuCandidateClusters = 0;
    const instances: ClusterLodGpuInstanceReadback[] = [];

    for (let i = 0; i < snap.batchSize; i++) {
      const cOff = i * CLUSTER_LOD_COUNTERS_STRIDE_BYTES;
      const pOff = i * CLUSTER_LOD_DRAW_PAIR_BYTES;
      const used = cntView.getUint32(cOff, true);
      const failed = cntView.getUint32(cOff + 4, true);
      const emittedClusters = cntView.getUint32(cOff + 8, true);
      const emittedTris = cntView.getUint32(cOff + 12, true);
      const selIdxCount = pairView.getUint32(pOff, true);
      const selInstCount = pairView.getUint32(pOff + 4, true);
      const selFirstIdx = pairView.getUint32(pOff + 8, true);
      const fbIdxCount = pairView.getUint32(pOff + 20, true);
      const fbInstCount = pairView.getUint32(pOff + 24, true);
      const fbFirstIdx = pairView.getUint32(pOff + 28, true);
      const selTris = Math.floor((selIdxCount * selInstCount) / 3);
      const fbTris = Math.floor((fbIdxCount * fbInstCount) / 3);
      const overflowed = failed !== 0 || fbTris > 0;
      if (used > queuePeak) queuePeak = used;
      if (overflowed) {
        fallbackInstances += 1;
      } else {
        selectedClusters += emittedClusters;
        emittedTriangles += emittedTris;
      }
      submittedIndices += selIdxCount * selInstCount;
      fallbackIndices += fbIdxCount * fbInstCount;
      if (travView !== undefined) {
        const tOff = i * CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES;
        gpuVisitedNodes += travView.getUint32(tOff, true);
        gpuCandidateClusters += travView.getUint32(tOff + 4, true);
      }
      instances.push({
        mainDraw: snap.mainDraws?.[i],
        batchSlot: i,
        visibleRecordCount: travView?.getUint32(
          i * CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES + 12,
          true,
        ),
        pooledReservedIndices: snap.pooled
          ? cntView.getUint32((snap.batchSize + i) * CLUSTER_LOD_COUNTERS_STRIDE_BYTES + 8, true)
          : undefined,
        usedIndices: used,
        failedFlag: overflowed ? Math.max(1, failed) : 0,
        selectedClusters: overflowed ? 0 : emittedClusters,
        emittedTriangles: overflowed ? 0 : emittedTris,
        selectedIndexCount: selIdxCount,
        selectedInstanceCount: selInstCount,
        selectedFirstIndex: selFirstIdx,
        selectedTriangles: selTris,
        fallbackIndexCount: fbIdxCount,
        fallbackInstanceCount: fbInstCount,
        fallbackFirstIndex: fbFirstIdx,
        fallbackTriangles: fbTris,
        overflowed,
      });
    }

    return {
      view: viewKey,
      batchKey: snap.batchKey,
      compactReferences: snap.compactReferences,
      deferredExpansion: snap.deferredExpansion,
      meshId: snap.meshId,
      generation: snap.generation,
      tierIndex: snap.tierIndex,
      instanceCount: snap.batchSize,
      traversalCountSource: travView !== undefined ? 'gpu-counter' : 'table-length-estimate',
      estimatedVisitedNodes: snap.batchSize * snap.groupCount,
      estimatedCandidateClusters: snap.batchSize * snap.clusterCount,
      ...(travView !== undefined ? { gpuVisitedNodes, gpuCandidateClusters } : {}),
      selectedClusters,
      emittedTriangles,
      submittedIndices,
      fallbackIndices,
      fallbackInstances,
      queuePeak,
      selectedIndexBytes: submittedIndices * 4,
      instances,
    };
  }

  private aggregateViewGpuReadback(
    viewKey: string,
    isShadow: boolean,
    batches: readonly ClusterLodGpuBatchReadback[],
  ): ClusterLodGpuViewReadback {
    let estimatedVisitedNodes = 0;
    let estimatedCandidateClusters = 0;
    let gpuVisitedNodes = 0;
    let gpuCandidateClusters = 0;
    let hasGpuTrav = batches.length > 0;
    let selectedClusters = 0;
    let emittedTriangles = 0;
    let submittedIndices = 0;
    let fallbackIndices = 0;
    let fallbackInstances = 0;
    let queuePeak = 0;
    let selectedIndexBytes = 0;
    for (const decoded of batches) {
      estimatedVisitedNodes += decoded.estimatedVisitedNodes;
      estimatedCandidateClusters += decoded.estimatedCandidateClusters;
      if (
        decoded.traversalCountSource === 'gpu-counter' &&
        decoded.gpuVisitedNodes !== undefined &&
        decoded.gpuCandidateClusters !== undefined
      ) {
        gpuVisitedNodes += decoded.gpuVisitedNodes;
        gpuCandidateClusters += decoded.gpuCandidateClusters;
      } else {
        hasGpuTrav = false;
      }
      selectedClusters += decoded.selectedClusters;
      emittedTriangles += decoded.emittedTriangles;
      submittedIndices += decoded.submittedIndices;
      fallbackIndices += decoded.fallbackIndices;
      fallbackInstances += decoded.fallbackInstances;
      queuePeak = Math.max(queuePeak, decoded.queuePeak);
      selectedIndexBytes += decoded.selectedIndexBytes;
    }
    return {
      view: viewKey,
      isShadow,
      traversalCountSource: hasGpuTrav ? 'gpu-counter' : 'table-length-estimate',
      estimatedVisitedNodes,
      estimatedCandidateClusters,
      ...(hasGpuTrav ? { gpuVisitedNodes, gpuCandidateClusters } : {}),
      selectedClusters,
      emittedTriangles,
      submittedIndices,
      fallbackIndices,
      fallbackInstances,
      queuePeak,
      selectedIndexBytes,
      batches: [...batches],
    };
  }

  private aggregateFrameGpuReadback(
    frameCounter: number,
    views: readonly ClusterLodGpuViewReadback[],
  ): ClusterLodGpuReadbackSnapshot {
    let estimatedVisitedNodes = 0;
    let estimatedCandidateClusters = 0;
    let gpuVisitedNodes = 0;
    let gpuCandidateClusters = 0;
    let allGpuTrav = views.length > 0;
    let selectedClusters = 0;
    let emittedTriangles = 0;
    let submittedIndices = 0;
    let fallbackIndices = 0;
    let fallbackInstances = 0;
    let queuePeak = 0;
    let selectedIndexBytes = 0;
    for (const v of views) {
      estimatedVisitedNodes += v.estimatedVisitedNodes;
      estimatedCandidateClusters += v.estimatedCandidateClusters;
      if (
        v.traversalCountSource === 'gpu-counter' &&
        v.gpuVisitedNodes !== undefined &&
        v.gpuCandidateClusters !== undefined
      ) {
        gpuVisitedNodes += v.gpuVisitedNodes;
        gpuCandidateClusters += v.gpuCandidateClusters;
      } else {
        allGpuTrav = false;
      }
      selectedClusters += v.selectedClusters;
      emittedTriangles += v.emittedTriangles;
      submittedIndices += v.submittedIndices;
      fallbackIndices += v.fallbackIndices;
      fallbackInstances += v.fallbackInstances;
      queuePeak = Math.max(queuePeak, v.queuePeak);
      selectedIndexBytes += v.selectedIndexBytes;
    }
    return {
      frameCounter,
      traversalCountSource: allGpuTrav ? 'gpu-counter' : 'table-length-estimate',
      estimatedVisitedNodes,
      estimatedCandidateClusters,
      ...(allGpuTrav ? { gpuVisitedNodes, gpuCandidateClusters } : {}),
      selectedClusters,
      emittedTriangles,
      submittedIndices,
      fallbackIndices,
      fallbackInstances,
      queuePeak,
      selectedIndexBytes,
      views: [...views],
    };
  }

  // Native render threads clear their completed ticket table above 64 entries.
  // Leave room for other readers and reject any copy delayed into another frame.
  private ticketReader(): KernelAssetApi['readBuffer'] {
    const { beginReadBuffer, pollReadBuffer } = this.assets;
    if (!beginReadBuffer || !pollReadBuffer) return undefined;
    this.pendingReadbacks ??= { active: 0, expired: new Set<number>() };
    const pending = this.pendingReadbacks;
    if (pending.active) return undefined;
    for (const ticket of pending.expired) {
      if (pollReadBuffer.call(this.assets, ticket) !== undefined) pending.expired.delete(ticket);
    }
    if (pending.expired.size) return undefined;
    const deadline = performance.now() + 10_000;
    const frame = this.frameCounter;
    const lanes: Promise<Uint8Array | undefined>[] = [];
    let next = 0;
    const copy = async (id: BufferId, size: number) => {
      if (
        this.pendingReadbacks !== pending ||
        this.frameCounter !== frame ||
        performance.now() >= deadline
      )
        return undefined;
      const ticket = beginReadBuffer.call(this.assets, id, size);
      if (ticket === undefined) return undefined;
      pending.active++;
      await Promise.resolve();
      while (this.pendingReadbacks === pending) {
        const bytes = pollReadBuffer.call(this.assets, ticket);
        if (bytes !== undefined) {
          pending.active--;
          return bytes;
        }
        // There is no native cancellation API. Do not accumulate more staging
        // buffers if this device stops responding.
        if (performance.now() >= deadline) {
          pending.active--;
          pending.expired.add(ticket);
          return undefined;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      return undefined;
    };
    return (id, size) => {
      const lane = next++ % 32;
      const previous = lanes[lane];
      const job = previous ? previous.then(() => copy(id, size)) : copy(id, size);
      lanes[lane] = job;
      return job;
    };
  }

  /**
   * Opt-in asynchronous GPU diagnostic readback of actual emitted clusters, triangles,
   * indirect draw index counts, overflow fallbacks, and peak per-instance index output.
   * Snapshots the sampled frame's plans synchronously before awaiting GPU readbacks so
   * subsequent `beginFrame()` calls cannot mutate the active snapshot; returns `undefined`
   * if any batch readback is missing or truncated. Never invoked automatically on normal frames.
   */
  async readGpuCounters(): Promise<ClusterLodGpuReadbackSnapshot | undefined> {
    const readBuffer = this.assets.readBuffer ?? this.ticketReader();
    if (readBuffer === undefined || this.framePlans.length === 0) return undefined;
    const frameCounter = this.frameCounter;
    const mainDraws = snapshotClusterLodConsumers(
      this.currentMainPlan?.draws ?? [],
      this.currentMainPlan?.occlusion,
    );
    const planSnapshots = this.framePlans
      .filter((plan) => plan.active && plan.dispatches.length > 0)
      .map((plan) => ({
        viewKey: plan.viewKey,
        isShadow: plan.isShadow,
        batches: plan.dispatches.map((batch) => ({
          pooled: batch.indexPool !== undefined,
          compactReferences: batch.hierarchyTraverse?.compactReferences === true,
          deferredExpansion: plan.occlusion?.defers(batch) === true,
          mainDraws: plan.isShadow ? undefined : mainDraws.get(batch.drawPairsBuffer),
          batchKey: batch.batchKey,
          meshId: batch.asset.meshId,
          generation: batch.asset.generation,
          tierIndex: batch.tierIndex,
          batchSize: batch.batchSize,
          groupCount: batch.asset.tables.groupCount,
          clusterCount: batch.asset.tables.clusterCount,
          countersBuffer: batch.countersBuffer,
          drawPairsBuffer: batch.drawPairsBuffer,
          traverseCountersBuffer: batch.hierarchyTraverse?.traverseCountersBuffer,
        })),
      }));
    if (planSnapshots.length === 0) return undefined;

    const viewJobs = planSnapshots.map((planSnap) => ({
      planSnap,
      batchJobs: planSnap.batches.map((batchSnap) => ({
        batchSnap,
        cntPromise: readBuffer(
          batchSnap.countersBuffer,
          batchSnap.batchSize * CLUSTER_LOD_COUNTERS_STRIDE_BYTES * (batchSnap.pooled ? 2 : 1),
        ),
        pairPromise: readBuffer(
          batchSnap.drawPairsBuffer,
          batchSnap.batchSize * CLUSTER_LOD_DRAW_PAIR_BYTES,
        ),
        travPromise:
          batchSnap.traverseCountersBuffer !== undefined
            ? readBuffer(
                batchSnap.traverseCountersBuffer,
                batchSnap.batchSize * CLUSTER_LOD_TRAVERSE_COUNTERS_STRIDE_BYTES,
              )
            : undefined,
      })),
    }));

    const views: ClusterLodGpuViewReadback[] = [];
    for (const { planSnap, batchJobs } of viewJobs) {
      const batches: ClusterLodGpuBatchReadback[] = [];
      const resolvedBatches = await Promise.all(
        batchJobs.map(async (job) => {
          const [cntBytes, pairBytes, travBytes] = await Promise.all([
            job.cntPromise,
            job.pairPromise,
            job.travPromise ?? Promise.resolve(undefined),
          ]);
          return {
            batchSnap: job.batchSnap,
            cntBytes,
            pairBytes,
            travBytes,
            expectTrav: job.travPromise !== undefined,
          };
        }),
      );
      for (const { batchSnap, cntBytes, pairBytes, travBytes, expectTrav } of resolvedBatches) {
        if (cntBytes === undefined || pairBytes === undefined) return undefined;
        if (expectTrav && travBytes === undefined) return undefined;
        const decoded = this.decodeBatchGpuReadback(
          planSnap.viewKey,
          batchSnap,
          cntBytes,
          pairBytes,
          travBytes,
        );
        if (decoded === undefined) return undefined;
        batches.push(decoded);
      }
      views.push(this.aggregateViewGpuReadback(planSnap.viewKey, planSnap.isShadow, batches));
    }
    return this.aggregateFrameGpuReadback(frameCounter, views);
  }
}
