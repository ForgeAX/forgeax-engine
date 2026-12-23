// Core runtime types, shared GPU table contracts, admission rejection reasons,
// capacity-tier constants, and structuredClone-safe frame diagnostics for GPU-Driven Cluster LOD v2.

import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../kernel-primitives.js';

/** Dedicated opaque queue band keeping Cluster LOD rows in SceneObjectGpu without drawRenderers double-submission. */
export const CLUSTER_LOD_OPAQUE_QUEUE = 6100;

/** 32-byte little-endian Group table stride (`8` x `u32`/`f32` words). */
export const CLUSTER_LOD_GROUP_STRIDE_BYTES = 32;
/** 8-byte little-endian Level table stride (`[firstGroup: u32, groupCount: u32]`). */
export const CLUSTER_LOD_LEVEL_STRIDE_BYTES = 8;
/** 32-byte little-endian Cluster table stride (`8` x `u32`/`f32` words). */
export const CLUSTER_LOD_CLUSTER_STRIDE_BYTES = 32;
/**
 * 40-byte paired DrawIndexedIndirect args (`[selectedDraw: 20B, fallbackDraw: 20B]`) per batched instance slot.
 * `selectedDraw.firstIndex = instIdx * outputStrideU32` (`lcm(64, 3) = 192`-index / `768B`-aligned in `batchOutputIndexBuffer`),
 * `fallbackDraw.firstIndex = 0` (shared `asset.fallbackIndexBuffer`), `baseVertex = 0`, `firstInstance = 0`.
 */
export const CLUSTER_LOD_DRAW_PAIR_BYTES = 40;
/** High-16-bit per-group gate bit in `Group.flags` disabling replacement when set. */
export const CLUSTER_LOD_GROUP_FLAG_DISABLED = 0x1_0000;
/** Local byte offset of the selected compacted-IB indirect draw inside a 40B DrawPair entry. */
export const CLUSTER_LOD_SELECTED_DRAW_OFFSET = 0;
/** Local byte offset of the pre-ready fallback-IB indirect draw inside a 40B DrawPair entry. */
export const CLUSTER_LOD_FALLBACK_DRAW_OFFSET = 20;
/** 16-byte per-instance atomic/read counter stride (`[used, failed, emittedClusters, emittedTris]`). */
export const CLUSTER_LOD_COUNTERS_STRIDE_BYTES = 16;
/** Three scalar words per emitted triangle: clusterIdPlus1, localTriangle:level, errorRatioBits. */
export const CLUSTER_LOD_DEBUG_TRI_STRIDE_BYTES = 12;
/** 256-byte alignment required for WebGPU storage buffer slice bindings (`@group(3)` row slice & level uniform). */
export const CLUSTER_LOD_SLICE_ALIGN_BYTES = 256;
/** 64-MiB hard cap per batched output index / decision / debug storage buffer (well within WebGPU 128-MiB minimum). */
export const CLUSTER_LOD_MAX_BATCH_BUFFER_BYTES = 64 * 1024 * 1024;
/**
 * `lcm(64, 3) = 192` `u32` indices = `64` triangles = `768` bytes (`3 * 256B`).
 * Guarantees every batched output slice is BOTH 256-byte storage-offset aligned AND an exact triangle multiple.
 */
export const CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32 = 192;
/** `64` `u32` words = `256` bytes (`minStorageBufferOffsetAlignment`) per batched group-decision slice alignment. */
export const CLUSTER_LOD_DECISION_STRIDE_ALIGN_U32 = 64;
/** 64 records occupy 768 bytes, matching the aligned output index slice. */
export const CLUSTER_LOD_DEBUG_TRI_STRIDE_ALIGN = CLUSTER_LOD_OUTPUT_STRIDE_ALIGN_U32 / 3;

/** Power-of-2 capacity tier index caps (`Small = 8k tris`, `Medium = 32k tris`, `Large = 128k tris`, all `% 192 === 0`). */
export const CLUSTER_LOD_TIER_SMALL_MAX_INDICES = 8_192 * 3; // 24,576 indices = 96 KiB/slot
export const CLUSTER_LOD_TIER_MEDIUM_MAX_INDICES = 32_768 * 3; // 98,304 indices = 384 KiB/slot
export const CLUSTER_LOD_TIER_LARGE_MAX_INDICES = 131_072 * 3; // 393,216 indices = 1,536 KiB/slot
export const CLUSTER_LOD_DEFAULT_TIER_SAFETY_MULTIPLIER = 2.0;

export type ClusterLodRejectionReason =
  | 'disabled'
  | 'compute-unsupported'
  | 'device-limits-insufficient'
  | 'invalid-view-projection'
  | 'missing-cluster-artifact'
  | 'invalid-cluster-tables'
  | 'stale-asset-generation'
  | 'skinned-or-deformed'
  | 'non-uniform-or-negative-scale'
  | 'non-opaque-or-multi-material'
  | 'non-triangle-list'
  | 'output-capacity-exceeded'
  | 'gpu-resource-allocation-failed';

/**
 * Decoded or direct GPU-ready Cluster LOD hierarchy tables matching `ClusterLodBin v1` byte-for-byte.
 */
export interface ClusterLodMaterialRangeItem {
  readonly materialIndex: number;
  readonly firstTriangle: number;
  readonly triangleCount: number;
}

export interface ClusterLodFallbackSubmeshItem {
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly materialSlot: number;
}

export interface ClusterLodAssetTables {
  readonly generation?: number | undefined;
  readonly groupCount: number;
  readonly levelCount: number;
  readonly clusterCount: number;
  readonly inputCount: number;
  readonly vertexCount: number;
  readonly maxOutputIndices?: number | undefined;
  readonly groupsBytes: Uint8Array;
  readonly levelsBytes: Uint8Array;
  readonly clustersBytes: Uint8Array;
  /** Optional static FXCL raster metadata indexed by the original cluster ID. */
  readonly rasterBoundsBytes?: Uint8Array | undefined;
  readonly inputsBytes: Uint8Array;
  readonly indices: Uint32Array;
  readonly fallbackIndices: Uint32Array;
  readonly boundsMin?: readonly [number, number, number] | undefined;
  readonly boundsMax?: readonly [number, number, number] | undefined;
  readonly boundsSphere?: readonly [number, number, number, number] | undefined;
  readonly materialSlots?: readonly number[] | undefined;
  readonly fallbackSubmeshes?: readonly ClusterLodFallbackSubmeshItem[] | undefined;
  readonly clusterMaterialRanges?: readonly (readonly ClusterLodMaterialRangeItem[])[] | undefined;
}

export type ClusterLodMotionHistoryMode = 'rigid-transform' | 'cut-signature';
export type ClusterLodCpuSelectionMode = 'tier-proxy' | 'full-cpu-cut';
export type ClusterLodGpuTraversalMode = 'flat' | 'hierarchy-frustum';

export interface ClusterLodFrameOptions {
  readonly enabled?: boolean | undefined;
  readonly targetPixelsPerEdge?: number | undefined;
  readonly shadowTargetPixelsPerEdge?: number | undefined;
  readonly maxShadowInstances?: number | undefined;
  /** Reuse submitted flat orthographic shadow index streams with identical selection inputs. */
  readonly reuseShadowCuts?: boolean | undefined;
  readonly overrideProjectedScale?: number | undefined;
  readonly outputCapacityOverride?: number | undefined;
  /** Optional per-batch storage byte budget cap (`<= 64 MiB`) used to force deterministic multi-chunk splitting. */
  readonly maxBatchByteBudgetOverride?: number | undefined;
  /** Safety margin multiplier (`default = 2.0`) applied to CPU-estimated selected indices when choosing capacity tier. */
  readonly tierSafetyMultiplier?: number | undefined;
  /** Motion history invalidation policy: `'cut-signature'` (V2 default) invalidates whole instance on any cut change; `'rigid-transform'` keeps rigid velocity across distant LOD swaps. */
  readonly motionHistoryMode?: ClusterLodMotionHistoryMode | undefined;
  /** CPU pre-dispatch selection estimator: `'full-cpu-cut'` (V2 default exact per-group/cluster walk) or `'tier-proxy'` (lazy O(1) spatial-error proxy, requires `'rigid-transform'`). */
  readonly cpuSelectionMode?: ClusterLodCpuSelectionMode | undefined;
  /** End the main-only compute pass after group decisions, independently of timing. */
  readonly splitSelectionCut?: boolean | undefined;
  /** Split main-only selection into four timing passes. */
  readonly profileSelection?: boolean | undefined;
  /** Optional amortized per-row index pool budget for compact main-view batches. */
  readonly pooledIndexBytesPerRow?: number | undefined;
  /** Share fourth-tier sizing headroom within otherwise fixed compact batches. */
  readonly shareTierIndexHeadroom?: boolean | undefined;
  /** Opt in to per-mesh cluster ID references and fused two-pass validation. */
  readonly compactVisibleReferences?: boolean | undefined;
  readonly twoPassOcclusion?: boolean | undefined;
  /** GPU cluster emission traversal mode: `'flat'` (V2 default full cluster scan) or `'hierarchy-frustum'` (Stage 1C lazy spatial BVH + frustum cull + compact visible-cluster records). */
  readonly gpuTraversalMode?: ClusterLodGpuTraversalMode | undefined;
  /** Optional cap on visible cluster records per instance in `'hierarchy-frustum'` mode (for bounded-queue overflow testing). */
  readonly maxVisibleClustersOverride?: number | undefined;
}

export interface ClusterLodViewInput {
  readonly viewKey: string;
  readonly isShadow: boolean;
  readonly viewMatrix?: Float32Array | undefined;
  readonly projMatrix?: Float32Array | undefined;
  readonly viewProjMatrix: Float32Array;
  /** Optional frustum-cull view-projection (e.g. directional CSM extended-near 5-plane cull matrix). */
  readonly cullViewProjMatrix?: Float32Array | undefined;
  readonly camWorldOrigin?: readonly [number, number, number] | undefined;
  readonly camWorldForward?: readonly [number, number, number] | undefined;
  readonly projYScale?: number | undefined;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly near: number;
  readonly isOrthographic: boolean;
  readonly targetPixelsPerEdge?: number | undefined;
  readonly maxShadowInstances?: number | undefined;
  /** For directional shadow windows. Evaluate the cut in the window culler. */
  readonly orthographicCutOnly?: boolean | undefined;
}

export interface ClusterLodPreparedInstanceDraw {
  /** @internal Frame-local command encoding bits for main-view counter readback. */
  encodedConsumers?: number | undefined;
  readonly instanceKey: string;
  readonly batchKey?: string | undefined;
  readonly capacityTier?: number | undefined;
  readonly objectId: number;
  readonly sceneRow: number;
  readonly objFlags: number;
  readonly meshId: MeshId;
  readonly materialId: MaterialId;
  readonly shaderProgramId: ShaderProgramId;
  readonly baseQueue?: number | undefined;
  readonly renderStateBits: number;
  readonly vertexLayoutId: number;
  readonly vertexStrideBytes: number;
  readonly hasSplitStreams: boolean;
  readonly submeshIndex?: number | undefined;
  readonly materialSlot?: number | undefined;
  readonly outputCapacity: number;
  readonly fallbackFirstIndex?: number | undefined;
  readonly fallbackIndexCount: number;
  readonly selectedIndexBuffer: BufferId;
  /** Shared IB length in indices. When present, use the GPU indirect firstIndex instead of the host placeholder. */
  readonly pooledIndexCapacity?: number | undefined;
  readonly selectedFirstIndex: number;
  readonly fallbackIndexBuffer: BufferId;
  readonly drawPairBuffer: BufferId;
  readonly selectedDrawByteOffset: number;
  readonly fallbackDrawByteOffset: number;
  readonly debugTriMetaBuffer?: BufferId | undefined;
  readonly debugTriOffset: number;
  /** Asset-local normalization for the levels overlay across view membership changes. */
  readonly debugMaxLodLevel?: number | undefined;
  readonly rowSliceBuffer: BufferId;
  readonly rowSliceByteOffset: number;
  readonly cutChanged: boolean;
  /** True when capped shadow views emit a direct fallback draw without GPU compute selection. */
  readonly fallbackOnly?: boolean | undefined;
}

export interface ClusterLodViewDiagnostics {
  readonly view: string;
  readonly isShadow: boolean;
  readonly active: boolean;
  readonly reason?: ClusterLodRejectionReason | undefined;
  readonly batchCount: number;
  readonly reusedShadowBatches?: number;
  readonly tierInstanceCounts: readonly [number, number, number, number];
  readonly viewBatchBufferBytes: number;
  readonly cpuCutEvalMs: number;
  readonly cpuPrepareMs: number;
  readonly admittedInstances: number;
  readonly rejectedInstances: number;
  readonly candidateClusters: number;
  readonly selectedClusters: number;
  readonly submittedTriangles: number;
  readonly overflowFallbacks: number;
  readonly indexCopyBytes: number;
  readonly activeLevelHistogram: readonly number[];
}

export type ClusterLodCounterSource =
  | 'cpu-estimate'
  | 'tier-proxy-estimate'
  | 'gpu-feedback'
  | 'unavailable';
export type ClusterLodTraversalCountSource = 'table-length-estimate' | 'gpu-counter';

export interface ClusterLodGpuInstanceReadback {
  /** Host command attribution. The paired GPU arguments below determine the actual ranges. */
  readonly mainDraw?:
    | {
        readonly objectId: number;
        readonly sceneRow: number;
        readonly submeshIndex: number;
        readonly fallbackRangeIndexCount: number;
        readonly hzbEligible: boolean;
        readonly outputCapacity: number;
        readonly pooledIndexCapacity?: number | undefined;
        readonly selectedPasses: readonly import('./cluster-lod-consumers.js').ClusterLodConsumer[];
        readonly fallbackPasses: readonly import('./cluster-lod-consumers.js').ClusterLodConsumer[];
      }
    | undefined;
  readonly batchSlot: number;
  /** Appended hierarchy records before HZB. A traversal overflow clears this count. */
  readonly visibleRecordCount?: number | undefined;
  /** Granted range before HZB, in indices. Zero on a failed reservation. */
  readonly pooledReservedIndices?: number | undefined;
  readonly usedIndices: number;
  /** 2 means the shared range did not fit. Other nonzero values indicate selection failure. */
  readonly failedFlag: number;
  readonly selectedClusters: number;
  readonly emittedTriangles: number;
  readonly selectedIndexCount: number;
  readonly selectedInstanceCount: number;
  readonly selectedFirstIndex: number;
  readonly selectedTriangles: number;
  readonly fallbackIndexCount: number;
  readonly fallbackInstanceCount: number;
  readonly fallbackFirstIndex: number;
  readonly fallbackTriangles: number;
  readonly overflowed: boolean;
}

export interface ClusterLodGpuBatchReadback {
  readonly compactReferences?: boolean | undefined;
  readonly deferredExpansion?: boolean | undefined;
  readonly view: string;
  readonly batchKey: string;
  readonly meshId: MeshId;
  readonly generation: number;
  readonly tierIndex: number;
  readonly instanceCount: number;
  readonly traversalCountSource: ClusterLodTraversalCountSource;
  readonly estimatedVisitedNodes: number;
  readonly estimatedCandidateClusters: number;
  readonly gpuVisitedNodes?: number | undefined;
  readonly gpuCandidateClusters?: number | undefined;
  readonly selectedClusters: number;
  readonly emittedTriangles: number;
  readonly submittedIndices: number;
  readonly fallbackIndices: number;
  readonly fallbackInstances: number;
  readonly queuePeak: number;
  readonly selectedIndexBytes: number;
  readonly instances?: readonly ClusterLodGpuInstanceReadback[] | undefined;
}

export interface ClusterLodGpuViewReadback {
  readonly view: string;
  readonly isShadow: boolean;
  readonly traversalCountSource: ClusterLodTraversalCountSource;
  readonly estimatedVisitedNodes: number;
  readonly estimatedCandidateClusters: number;
  readonly gpuVisitedNodes?: number | undefined;
  readonly gpuCandidateClusters?: number | undefined;
  readonly selectedClusters: number;
  readonly emittedTriangles: number;
  readonly submittedIndices: number;
  readonly fallbackIndices: number;
  readonly fallbackInstances: number;
  readonly queuePeak: number;
  readonly selectedIndexBytes: number;
  readonly batches: readonly ClusterLodGpuBatchReadback[];
}

export interface ClusterLodGpuReadbackSnapshot {
  readonly frameCounter: number;
  readonly traversalCountSource: ClusterLodTraversalCountSource;
  readonly estimatedVisitedNodes: number;
  readonly estimatedCandidateClusters: number;
  readonly gpuVisitedNodes?: number | undefined;
  readonly gpuCandidateClusters?: number | undefined;
  readonly selectedClusters: number;
  readonly emittedTriangles: number;
  readonly submittedIndices: number;
  readonly fallbackIndices: number;
  readonly fallbackInstances: number;
  readonly queuePeak: number;
  readonly selectedIndexBytes: number;
  readonly views: readonly ClusterLodGpuViewReadback[];
}

export interface ClusterLodFrameDiagnostics {
  readonly frameCounter: number;
  readonly counterSource: ClusterLodCounterSource;
  readonly motionHistoryMode: ClusterLodMotionHistoryMode;
  readonly cpuSelectionMode: ClusterLodCpuSelectionMode;
  readonly gpuTraversalMode: ClusterLodGpuTraversalMode;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly registeredAssets: number;
  readonly activeViews: number;
  readonly batchCount: number;
  readonly tierInstanceCounts: readonly [number, number, number, number];
  readonly staticAssetBufferBytes: number;
  readonly activeDynamicBufferBytes: number;
  readonly peakDynamicBufferBytes: number;
  readonly admittedInstances: number;
  readonly rejectedInstances: number;
  readonly candidateClusters: number;
  readonly selectedClusters: number;
  readonly submittedTriangles: number;
  readonly fallbackCount: number;
  readonly fallbackReasons: Readonly<Record<string, number>>;
  readonly indexCopyBytes: number;
  readonly activeLevelHistogram: readonly number[];
  readonly maxLodLevel: number;
  readonly cpuCutEvalMs: number;
  readonly cpuPrepareMs: number;
  readonly gpuTimingAvailable: boolean;
  readonly gpuSelectMs: number;
  readonly views: readonly ClusterLodViewDiagnostics[];
}
