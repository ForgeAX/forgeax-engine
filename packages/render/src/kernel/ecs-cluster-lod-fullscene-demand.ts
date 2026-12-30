// Stage S05 full-scene dual-view (main camera frustum cone + directional light shadow cascade)
// streaming demand driver, deduplicated over-budget (`F > B`) LRU evictor & revisit tracker,
// separated GPU vs CPU demand verifier, GPU-request disconnect negative-control gate, and
// 3-bad-sample first-bad-frame sequence auditor.

import type { ClusterLodRootPack } from '@forgeax/engine-pack';
import {
  computeDetailPageReservationBytes,
  type SceneGeometryInventory,
  validateSceneGeometryInventory,
} from '@forgeax/engine-render-kernel';
import {
  buildClusterLodDualViewStreamingRequestWgsl,
  CLUSTER_LOD_VIEW_BIT_MAIN,
  CLUSTER_LOD_VIEW_BIT_SHADOW,
  type ClusterLodDualViewDemandBatch,
  type ClusterLodDualViewGroupPageInput,
  type ClusterLodDualViewInstanceInput,
  type ClusterLodDualViewPageDemandRecord,
  type ClusterLodDualViewSpec,
  decodeDualViewGpuStreamingPageRequests,
  evaluateDualViewCpuStreamingPageRequests,
} from '@forgeax/engine-shader/feature-cluster-lod';
import type {
  EcsClusterLodPageRequestHandle,
  EcsClusterLodStreamedAssetDiagnostics,
  EcsClusterLodStreamingController,
} from './ecs-cluster-lod-streaming';

export type EcsFullSceneDemandMode = 'gpu' | 'cpu';

export type EcsGpuFeedbackBatchStatus =
  | 'idle'
  | 'disconnected-negative-control'
  | 'pending-readback'
  | 'valid-empty'
  | 'valid-requests'
  | 'overflow-truncated'
  | 'stale-discarded'
  | 'cpu-evaluated';

export interface EcsFullSceneStreamedInstancePlacement {
  readonly meshKey: number;
  readonly worldCenter: readonly [number, number, number];
  readonly worldQuat?: readonly [number, number, number, number] | undefined;
  readonly maxScale: number;
  readonly zoneTag?: string | undefined;
}

export interface EcsFullSceneOverBudgetLedger {
  readonly uniqueStreamedAssetCount: number;
  readonly placedStreamedInstanceCount: number;
  /** Resident Root Pack + directory/table GPU bytes `R` (zero double counting). */
  readonly rootAndDirectoryBytes: number;
  /** Deduplicated full-detail GPU bytes `F` if every unique asset loaded all detail pages. */
  readonly fullDetailDeduplicatedBytes: number;
  /** Active runtime streaming GPU budget `B` (`null` if uncapped). */
  readonly runtimeBudgetBytes: number | null;
  /** True when `B !== null && F > B`. */
  readonly isOverBudgetScene: boolean;
  readonly overBudgetRatio: number | null;
  readonly currentSimultaneousLiveGpuBytes: number;
  readonly peakSimultaneousLiveGpuBytes: number;
  /** Measured maximum replacement overlap `H` (`retiring + uploadStaging`) across handovers. */
  readonly measuredMaxHandoverOverlapBytes: number;
  readonly withinGpuBudget: boolean;
}

export interface EcsFullScenePageReadySample {
  readonly meshKey: number;
  readonly assetKey: string;
  readonly pageId: number;
  readonly demandMode: EcsFullSceneDemandMode;
  readonly viewMask: number;
  readonly isRevisit: boolean;
  readonly requestedAtStep: number;
  readonly firstSubmittedFrameId: number | null;
  readonly firstGpuCompletedFrameId: number | null;
  readonly firstVisibleFrameId: number;
  readonly mainViewHit: boolean;
  readonly shadowViewConsumed: boolean;
  readonly downloadDurationMs: number;
  readonly decodeDurationMs: number;
  readonly gpuUploadDurationMs: number;
  readonly requestToSubmitMs: number | null;
  readonly requestToGpuCompleteMs: number | null;
  readonly requestToFirstVisibleMs: number;
  readonly requestToFirstVisibleFrames: number;
}

export interface EcsFullSceneDemandStepResult {
  readonly stepSeq: number;
  readonly demandMode: EcsFullSceneDemandMode;
  readonly gpuRequestChannelConnected: boolean;
  readonly feedbackStatus: EcsGpuFeedbackBatchStatus;
  readonly emittedDeviceEpoch: number;
  readonly totalRawEmitted: number;
  readonly droppedByCapacity: number;
  readonly mainViewDemandedPages: number;
  readonly shadowViewDemandedPages: number;
  readonly shadowOnlyDemandedPages: number;
  readonly startedFetchesThisStep: number;
  readonly evictedPagesThisStep: number;
  readonly mainViewEvictionsThisStep: number;
  readonly shadowViewEvictionsThisStep: number;
  readonly queuedOrInFlightRequests: number;
  readonly budgetDeferredMissingPages: number;
  readonly unmetGroupCount: number;
  readonly readbackStallMs?: number | undefined;
  /** Strictly false whenever `unmetGroupCount > 0`, disconnected, pending readback, or in-flight. */
  readonly isRefinementComplete: boolean;
  readonly ledger: EcsFullSceneOverBudgetLedger;
}

export interface EcsFullSceneDemandTelemetry {
  readonly demandMode: EcsFullSceneDemandMode;
  readonly gpuRequestChannelConnected: boolean;
  readonly totalSteps: number;
  readonly gpuDispatchCount: number;
  readonly cpuEvaluationCount: number;
  readonly disconnectedNegativeControlSteps: number;
  readonly hiddenCpuFallbackRequestsWhileDisconnected: number;
  readonly validEmptyGpuBatches: number;
  readonly validRequestGpuBatches: number;
  readonly overflowGpuBatches: number;
  readonly overflowDroppedRecords: number;
  readonly lastOverflowRecoveryStep: number | null;
  readonly staleDiscardedGpuBatches: number;
  readonly staleAssetRecordsDiscarded: number;
  readonly totalFetchRequestsStarted: number;
  readonly peakQueuedOrInFlightRequests: number;
  readonly totalTransferFailures: number;
  readonly totalDecodeFailures: number;
  readonly totalUploadFailures: number;
  readonly totalRetryAttempts: number;
  readonly totalRefetchesAfterEviction: number;
  readonly totalEvictions: number;
  readonly mainViewEvictions: number;
  readonly shadowViewEvictions: number;
  readonly shadowOnlyEvictions: number;
  readonly mainViewRevisitRecoveries: number;
  readonly shadowViewRevisitRecoveries: number;
  readonly shadowOnlyEverResidentPages: number;
  readonly reclaimedVersionedMeshes: number;
  readonly reclaimedPhysicalSlots: number;
  readonly totalPageReadySamples: number;
  readonly gpuBuffersCreated: number;
  readonly gpuBufferBytesCreated: number;
  readonly reusedGpuBufferDispatches: number;
  readonly lastReadbackStallMs: number;
  readonly totalReadbackStallMs: number;
  readonly maxReadbackStallMs: number;
  readonly currentUnmetGroupCount: number;
  readonly currentIsRefinementComplete: boolean;
  readonly pageReadySamples: readonly EcsFullScenePageReadySample[];
  readonly ledger: EcsFullSceneOverBudgetLedger;
}

export interface EcsFullSceneDemandDriverOptions {
  readonly demandMode?: EcsFullSceneDemandMode | undefined;
  readonly gpuRequestChannelConnected?: boolean | undefined;
  readonly maxGpuRequestRecords?: number | undefined;
  readonly maxFetchesPerStep?: number | undefined;
  readonly maxConcurrentInFlightRequests?: number | undefined;
  readonly minResidentAgeSteps?: number | undefined;
  readonly useSplitStreams?: boolean | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

function encodeDemandViews(views: readonly ClusterLodDualViewSpec[]) {
  const viewF32 = new Float32Array(Math.max(1, views.length) * 12);
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    if (!v) continue;
    const b = i * 12;
    viewF32[b + 0] = v.position[0];
    viewF32[b + 1] = v.position[1];
    viewF32[b + 2] = v.position[2];
    viewF32[b + 3] = v.lodScale;
    viewF32[b + 4] = v.forward[0];
    viewF32[b + 5] = v.forward[1];
    viewF32[b + 6] = v.forward[2];
    viewF32[b + 7] = v.coneOrCascadeParam;
    viewF32[b + 8] = v.targetPixelsPerEdge;
    viewF32[b + 9] = v.weight;
    viewF32[b + 10] = v.maxDistance;
    viewF32[b + 11] = v.kind === 'shadow' ? 1 : 0;
  }

  return viewF32;
}

interface EvictionCandidate {
  readonly meshKey: number;
  readonly pageId: number;
  readonly bytes: number;
  readonly hist: PageDemandHistory;
}

interface EvictionGroup {
  readonly meshKey: number;
  readonly items: EvictionCandidate[];
  minLastStep: number;
  maxPriority: number;
  minAge: number;
  releaseBytes: number;
}

interface EvictionProgress {
  freeBytes: number;
  evictedTotal: number;
  evictedMain: number;
  evictedShadow: number;
}

interface PageDemandHistory {
  readonly meshKey: number;
  readonly pageId: number;
  everResidentMain: boolean;
  everResidentShadowOnly: boolean;
  everEvictedMain: boolean;
  everEvictedShadow: boolean;
  lastMainDemandedStep: number;
  lastShadowDemandedStep: number;
  lastAnyDemandedStep: number;
  residentSinceStep: number;
  currentViewMask: number;
  currentPriority: number;
  requestedAtStep: number | null;
  requestedAtMs: number | null;
  requestedAtHostFrame: number | null;
  requestedViewMask: number;
  requestedDemandMode: EcsFullSceneDemandMode;
  requestedIsRevisit: boolean;
  recordedFirstVisibleFrame: number | null;
  activeHandle: EcsClusterLodPageRequestHandle | undefined;
}

// Cluster LOD `producer` is 1-based (`0` = finest leaf cluster with no producer group).
const CLUSTER_LOD_LEAF_PRODUCER_SENTINEL = 0;
const MAX_PAGE_READY_SAMPLE_WINDOW = 256;
const PREEMPT_PRIORITY_HYSTERESIS = 2.0;
const GPU_BUF_MAP_READ = 0x0001;
const GPU_BUF_COPY_SRC = 0x0004;
const GPU_BUF_COPY_DST = 0x0008;
const GPU_BUF_STORAGE = 0x0080;
const GPU_MAP_READ_MODE = 0x0001;

function align4(rawBytes: number): number {
  return rawBytes <= 0 ? 0 : Math.max(16, (rawBytes + 3) & ~3);
}

/**
 * Validates that every view parameter sent to GPU/CPU dual-view demand evaluation is finite and
 * well-formed. Prevents NaN FOV / projection scales (R19) from corrupting demand estimation.
 */
export function assertFiniteDualViews(views: readonly ClusterLodDualViewSpec[]): void {
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    if (!v) continue;
    const nums = [
      v.position[0],
      v.position[1],
      v.position[2],
      v.forward[0],
      v.forward[1],
      v.forward[2],
      v.coneOrCascadeParam,
      v.lodScale,
      v.targetPixelsPerEdge,
      v.weight,
      v.maxDistance,
    ];
    for (let j = 0; j < nums.length; j++) {
      if (!Number.isFinite(nums[j])) {
        throw new RangeError(
          `Non-finite dual-view demand parameter in view[${i}] (${v.kind}) at field #${j}`,
        );
      }
    }
    const fwdLen = Math.hypot(v.forward[0], v.forward[1], v.forward[2]);
    if (
      !(fwdLen > 1e-6) ||
      !(v.lodScale > 0) ||
      !(v.targetPixelsPerEdge > 0) ||
      !(v.maxDistance > 0)
    ) {
      throw new RangeError(
        `Invalid dual-view demand parameter in view[${i}] (${v.kind}): fwdLen=${fwdLen}, lodScale=${v.lodScale}, targetPx=${v.targetPixelsPerEdge}, maxDistance=${v.maxDistance}`,
      );
    }
  }
}

export function computeLeafFallbackIndicesByPage(
  rootPack: ClusterLodRootPack,
): Map<number, number> {
  const leafByPage = new Map<number, number>();
  const clusters = rootPack.clusters;
  const pageIds = rootPack.clusterPageIds;
  for (let cid = 0; cid < clusters.length; cid++) {
    const c = clusters[cid];
    if (c === undefined || c.producer !== CLUSTER_LOD_LEAF_PRODUCER_SENTINEL) continue;
    const pid = pageIds[cid] ?? -1;
    if (pid >= 0) {
      leafByPage.set(pid, (leafByPage.get(pid) ?? 0) + c.indexCount);
    }
  }
  return leafByPage;
}

export function computeExactDetailPageConsumerDeltaBytes(
  rootPack: ClusterLodRootPack,
  pageId: number,
  useSplitStreams = true,
  leafIndicesByPage?: ReadonlyMap<number, number>,
): number {
  const dir = rootPack.pageDirectory.find((d) => d.pageId === pageId);
  if (!dir) return 0;
  const baseDelta = computeDetailPageReservationBytes(
    dir,
    rootPack.vertexStrideBytes,
    useSplitStreams,
  );
  const byPage = leafIndicesByPage ?? computeLeafFallbackIndicesByPage(rootPack);
  const leafIdx = byPage.get(pageId) ?? 0;
  if (leafIdx <= 0) return baseDelta;
  let totalLeafIdx = 0;
  for (const cnt of byPage.values()) totalLeafIdx += cnt;
  const rootFbBytes = align4((rootPack.rootFallbackIndices ?? rootPack.rootIndices).byteLength);
  const fullFbBytes = align4(totalLeafIdx * 4);
  const totalExtraFallbackBytes = 2 * Math.max(0, fullFbBytes - rootFbBytes);
  // Published snapshots store finest-cut fallback indices in BOTH mesh IB and cluster-LOD table;
  // distribute only the net growth above root fallback bytes across pages containing leaf clusters.
  const fallbackGrowth =
    totalLeafIdx > 0 && totalExtraFallbackBytes > 0
      ? Math.ceil((totalExtraFallbackBytes * leafIdx) / totalLeafIdx)
      : 0;
  return baseDelta + fallbackGrowth;
}

export function estimateRootPackGpuFootprint(
  rootPack: ClusterLodRootPack,
  useSplitStreams = true,
): { readonly rootGpuBytes: number; readonly fullDetailGpuBytes: number } {
  const rvc = rootPack.rootVertexCount;
  const rootVb = useSplitStreams
    ? align4(rvc * 12) + align4(rvc * 28) + align4(rvc * 8)
    : align4(rootPack.rootVertexBytes.byteLength);
  const rootFbBytes = (rootPack.rootFallbackIndices ?? rootPack.rootIndices).byteLength;
  const rootMeshBytes = rootVb + (rootFbBytes > 0 ? align4(rootFbBytes) : 0);
  const rootTableBytes =
    align4(Math.max(32, rootPack.groupCount * 32)) +
    align4(rootPack.rootClusters.length * 32) +
    align4(Math.max(16, rootPack.inputs.byteLength)) +
    align4(rootPack.rootIndices.byteLength) +
    align4(rootFbBytes);
  const rootGpuBytes = rootMeshBytes + rootTableBytes;

  let detailDeltaBytes = 0;
  for (const dir of rootPack.pageDirectory) {
    detailDeltaBytes += computeDetailPageReservationBytes(
      dir,
      rootPack.vertexStrideBytes,
      useSplitStreams,
    );
  }
  let fullLeafIndexCount = 0;
  for (let cid = 0; cid < rootPack.clusters.length; cid++) {
    const c = rootPack.clusters[cid];
    if (c !== undefined && c.producer === CLUSTER_LOD_LEAF_PRODUCER_SENTINEL) {
      fullLeafIndexCount += c.indexCount;
    }
  }
  const fullFbBytes = align4(fullLeafIndexCount * 4);
  const extraFallbackBytes = 2 * Math.max(0, fullFbBytes - align4(rootFbBytes));
  return {
    rootGpuBytes,
    fullDetailGpuBytes: rootGpuBytes + detailDeltaBytes + extraFallbackBytes,
  };
}

function pageHistKey(meshKey: number, pageId: number): string {
  return `${meshKey}:${pageId}`;
}

interface ReusableGpuDemandBuffers {
  readonly device: GPUDevice;
  viewBuf: GPUBuffer;
  viewCapBytes: number;
  instBuf: GPUBuffer;
  instCapBytes: number;
  gpBuf: GPUBuffer;
  gpCapBytes: number;
  headerBuf: GPUBuffer;
  outBuf: GPUBuffer;
  outCapBytes: number;
  bindGroup: GPUBindGroup;
  uploadedStaticSig: string;
}

interface PendingAsyncGpuFeedback {
  readonly dispatchSeq: number;
  readonly capturedChannelEpoch: number;
  readonly capturedDevice: GPUDevice;
  readonly emittedEpoch: number;
  readonly meshKeyByAssetIndex: ReadonlyMap<number, number>;
  readonly generationByAssetIndex: ReadonlyMap<number, number>;
  readonly entryEpochByAssetIndex: ReadonlyMap<number, number>;
  readonly batch: ClusterLodDualViewDemandBatch;
}

export class EcsClusterLodFullSceneDemandDriver {
  private readonly controller: EcsClusterLodStreamingController;
  private device: GPUDevice | undefined;
  private gpuPipeline: GPUComputePipeline | undefined;
  private gpuPipelineDevice: GPUDevice | undefined;
  private reusableBuffers: ReusableGpuDemandBuffers | undefined;
  private demandMode: EcsFullSceneDemandMode;
  private gpuRequestChannelConnected: boolean;
  private channelEpoch = 1;
  private gpuDispatchSeq = 0;
  private latestAcceptedGpuDispatchSeq = 0;
  private maxGpuRequestRecords: number;
  private maxFetchesPerStep: number;
  private maxConcurrentInFlight: number;
  private minResidentAgeSteps: number;
  private readonly useSplitStreams: boolean;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  private instances: EcsFullSceneStreamedInstancePlacement[] = [];
  private instancesVersion = 1;
  private readonly history = new Map<string, PageDemandHistory>();
  private readonly leafIndexCache = new Map<
    number,
    { readonly entryEpoch: number; readonly byPage: Map<number, number> }
  >();
  private stepSeq = 0;
  private gpuDispatchCount = 0;
  private cpuEvaluationCount = 0;
  private disconnectedSteps = 0;
  private validEmptyGpuBatches = 0;
  private validRequestGpuBatches = 0;
  private overflowGpuBatches = 0;
  private overflowDroppedRecords = 0;
  private hadUnrecoveredOverflow = false;
  private lastOverflowRecoveryStep: number | null = null;
  private staleDiscardedGpuBatches = 0;
  private staleAssetRecordsDiscarded = 0;
  private totalFetchRequestsStarted = 0;
  private peakQueuedOrInFlightRequests = 0;
  private totalEvictions = 0;
  private mainViewEvictions = 0;
  private shadowViewEvictions = 0;
  private shadowOnlyEvictions = 0;
  private mainViewRevisitRecoveries = 0;
  private shadowViewRevisitRecoveries = 0;
  private measuredMaxHandoverOverlapBytes = 0;
  private currentUnmetGroupCount = 0;
  private currentIsRefinementComplete = false;
  private forcedStaleEpochOnce = false;
  private totalPageReadySamples = 0;
  private readonly pageReadySamples: EcsFullScenePageReadySample[] = [];
  private gpuBuffersCreated = 0;
  private gpuBufferBytesCreated = 0;
  private reusedGpuBufferDispatches = 0;
  private lastReadbackStallMs = 0;
  private totalReadbackStallMs = 0;
  private maxReadbackStallMs = 0;
  private inFlightNonBlockingDispatch = false;
  private completedNonBlockingFeedback: PendingAsyncGpuFeedback | undefined;

  constructor(
    controller: EcsClusterLodStreamingController,
    options?: EcsFullSceneDemandDriverOptions,
  ) {
    this.controller = controller;
    this.demandMode = options?.demandMode ?? 'gpu';
    this.gpuRequestChannelConnected = options?.gpuRequestChannelConnected ?? true;
    this.maxGpuRequestRecords = Math.max(16, options?.maxGpuRequestRecords ?? 16384);
    this.maxFetchesPerStep = Math.max(1, options?.maxFetchesPerStep ?? 12);
    this.maxConcurrentInFlight = Math.max(1, options?.maxConcurrentInFlightRequests ?? 18);
    this.minResidentAgeSteps = Math.max(0, options?.minResidentAgeSteps ?? 2);
    this.useSplitStreams = options?.useSplitStreams ?? true;
    this.maxRetries = options?.maxRetries ?? 2;
    this.retryDelayMs = options?.retryDelayMs ?? 5;
  }

  private destroyReusableBuffers(): void {
    const rb = this.reusableBuffers;
    if (!rb) return;
    this.reusableBuffers = undefined;
    for (const b of [rb.viewBuf, rb.instBuf, rb.gpBuf, rb.headerBuf, rb.outBuf]) {
      try {
        b.destroy();
      } catch {
        // Device may already be lost.
      }
    }
  }

  dispose(): void {
    this.channelEpoch++;
    this.completedNonBlockingFeedback = undefined;
    this.inFlightNonBlockingDispatch = false;
    this.destroyReusableBuffers();
    this.gpuPipeline = undefined;
    this.gpuPipelineDevice = undefined;
  }

  bindWebGpuDevice(device: GPUDevice | undefined): void {
    if (this.device !== device) {
      this.channelEpoch++;
      this.completedNonBlockingFeedback = undefined;
      this.inFlightNonBlockingDispatch = false;
      this.destroyReusableBuffers();
    }
    this.device = device;
    if (this.gpuPipelineDevice !== device) {
      this.gpuPipeline = undefined;
      this.gpuPipelineDevice = undefined;
    }
  }

  setInstances(instances: readonly EcsFullSceneStreamedInstancePlacement[]): void {
    this.instances = [...instances];
    this.instancesVersion++;
  }

  getInstances(): readonly EcsFullSceneStreamedInstancePlacement[] {
    return this.instances;
  }

  setDemandMode(mode: EcsFullSceneDemandMode): void {
    if (this.demandMode !== mode) {
      this.channelEpoch++;
      this.completedNonBlockingFeedback = undefined;
    }
    this.demandMode = mode;
  }

  getDemandMode(): EcsFullSceneDemandMode {
    return this.demandMode;
  }

  setGpuRequestChannelConnected(connected: boolean): void {
    if (this.gpuRequestChannelConnected !== connected) {
      this.channelEpoch++;
      this.completedNonBlockingFeedback = undefined;
    }
    this.gpuRequestChannelConnected = connected;
  }

  isGpuRequestChannelConnected(): boolean {
    return this.gpuRequestChannelConnected;
  }

  setMaxGpuRequestRecords(maxRecords: number): void {
    this.maxGpuRequestRecords = Math.max(4, maxRecords | 0);
  }

  injectStaleEpochOnNextGpuBatchOnce(): void {
    this.forcedStaleEpochOnce = true;
  }

  computeOverBudgetLedger(): EcsFullSceneOverBudgetLedger {
    const assets = this.controller.listStreamedAssets();
    let rootBytes = 0;
    let fullBytes = 0;
    for (const asset of assets) {
      const rp = this.controller.getAdmittedRootPack(asset.meshKey);
      if (!rp) continue;
      const est = estimateRootPackGpuFootprint(rp, this.useSplitStreams);
      rootBytes += est.rootGpuBytes;
      fullBytes += est.fullDetailGpuBytes;
    }
    const handover = this.controller.getHandoverAndBudgetDiagnostics();
    const pub = handover.publisherStats;
    const overlap = pub.retiringConsumerTotalGpuBytes + pub.totalUploadStagingBytes;
    if (overlap > this.measuredMaxHandoverOverlapBytes) {
      this.measuredMaxHandoverOverlapBytes = overlap;
    }
    const budget = pub.gpuBudgetBytes;
    const isOver = budget !== null && fullBytes > budget;
    return {
      uniqueStreamedAssetCount: assets.length,
      placedStreamedInstanceCount: this.instances.length,
      rootAndDirectoryBytes: rootBytes,
      fullDetailDeduplicatedBytes: fullBytes,
      runtimeBudgetBytes: budget,
      isOverBudgetScene: isOver,
      overBudgetRatio: budget !== null && budget > 0 ? fullBytes / budget : null,
      currentSimultaneousLiveGpuBytes: pub.currentSimultaneousLiveGpuBytes,
      peakSimultaneousLiveGpuBytes: pub.peakSimultaneousConsumerGpuBytes,
      measuredMaxHandoverOverlapBytes: this.measuredMaxHandoverOverlapBytes,
      withinGpuBudget: budget === null || pub.currentSimultaneousLiveGpuBytes <= budget,
    };
  }

  private getOrCreateHistory(meshKey: number, pageId: number): PageDemandHistory {
    const k = pageHistKey(meshKey, pageId);
    let rec = this.history.get(k);
    if (!rec) {
      rec = {
        meshKey,
        pageId,
        everResidentMain: false,
        everResidentShadowOnly: false,
        everEvictedMain: false,
        everEvictedShadow: false,
        lastMainDemandedStep: 0,
        lastShadowDemandedStep: 0,
        lastAnyDemandedStep: 0,
        residentSinceStep: 0,
        currentViewMask: 0,
        currentPriority: 0,
        requestedAtStep: null,
        requestedAtMs: null,
        requestedAtHostFrame: null,
        requestedViewMask: 0,
        requestedDemandMode: this.demandMode,
        requestedIsRevisit: false,
        recordedFirstVisibleFrame: null,
        activeHandle: undefined,
      };
      this.history.set(k, rec);
    }
    return rec;
  }

  private buildInstanceDemandInputs(): {
    readonly inputs: readonly ClusterLodDualViewInstanceInput[];
    readonly meshKeyByAssetIndex: ReadonlyMap<number, number>;
    readonly generationByAssetIndex: ReadonlyMap<number, number>;
    readonly entryEpochByAssetIndex: ReadonlyMap<number, number>;
    readonly staticSignature: string;
  } {
    const assets = this.controller.listStreamedAssets();
    const assetIdxByMeshKey = new Map<number, number>();
    const meshKeyByAssetIndex = new Map<number, number>();
    const generationByAssetIndex = new Map<number, number>();
    const entryEpochByAssetIndex = new Map<number, number>();
    const groupPagesByMeshKey = new Map<number, readonly ClusterLodDualViewGroupPageInput[]>();
    const sigParts: string[] = [`iv:${this.instancesVersion}`];

    for (let idx = 0; idx < assets.length; idx++) {
      const diag = assets[idx];
      if (!diag) continue;
      const rp = this.controller.getAdmittedRootPack(diag.meshKey);
      if (!rp) continue;
      assetIdxByMeshKey.set(diag.meshKey, idx);
      meshKeyByAssetIndex.set(idx, diag.meshKey);
      generationByAssetIndex.set(idx, rp.generation);
      entryEpochByAssetIndex.set(idx, diag.entryEpoch);
      const publishedSet = new Set<number>(diag.publishedUsedPageIds);
      sigParts.push(
        `${diag.meshKey}:${diag.entryEpoch}:${rp.generation}:${diag.publishedGeneration}:${diag.publishedUsedPageIds.join(',')}`,
      );
      const gps: ClusterLodDualViewGroupPageInput[] = [];
      for (let g = 0; g < rp.groups.length; g++) {
        const grp = rp.groups[g];
        const reqPages = rp.groupRequiredPages[g];
        if (!grp || !reqPages || reqPages.length === 0) continue;
        for (const pid of reqPages) {
          gps.push({
            groupIndex: g,
            sphere: grp.sphere,
            error: grp.error,
            pageId: pid,
            isResident: publishedSet.has(pid),
          });
        }
      }
      groupPagesByMeshKey.set(diag.meshKey, gps);
    }

    const inputs: ClusterLodDualViewInstanceInput[] = [];
    for (const inst of this.instances) {
      const assetIndex = assetIdxByMeshKey.get(inst.meshKey);
      const gps = groupPagesByMeshKey.get(inst.meshKey);
      const gen = assetIndex !== undefined ? generationByAssetIndex.get(assetIndex) : undefined;
      if (assetIndex === undefined || !gps || gen === undefined || gps.length === 0) continue;
      inputs.push({
        assetIndex,
        assetGeneration: gen,
        worldCenter: inst.worldCenter,
        worldQuat: inst.worldQuat,
        maxScale: inst.maxScale,
        groupPages: gps,
      });
    }
    return {
      inputs,
      meshKeyByAssetIndex,
      generationByAssetIndex,
      entryEpochByAssetIndex,
      staticSignature: sigParts.join('|'),
    };
  }

  private ensureGpuComputePipeline(device: GPUDevice): GPUComputePipeline {
    if (this.gpuPipeline && this.gpuPipelineDevice === device) return this.gpuPipeline;
    const module = device.createShaderModule({
      label: 'clod-s05-dual-view-requests-wgsl',
      code: buildClusterLodDualViewStreamingRequestWgsl(),
    });
    this.gpuPipeline = device.createComputePipeline({
      label: 'clod-s05-dual-view-requests-pipe',
      layout: 'auto',
      compute: { module, entryPoint: 'cs_cluster_lod_dual_view_requests' },
    });
    this.gpuPipelineDevice = device;
    return this.gpuPipeline;
  }

  private createTrackedGpuBuffer(device: GPUDevice, desc: GPUBufferDescriptor): GPUBuffer {
    this.gpuBuffersCreated++;
    this.gpuBufferBytesCreated += desc.size;
    return device.createBuffer(desc);
  }

  private ensureReusableGpuDemandBuffers(
    device: GPUDevice,
    pipe: GPUComputePipeline,
    viewBytes: number,
    instBytes: number,
    gpBytes: number,
    outBytes: number,
  ): ReusableGpuDemandBuffers {
    const rb = this.reusableBuffers;
    if (
      rb !== undefined &&
      rb.device === device &&
      rb.viewCapBytes >= viewBytes &&
      rb.instCapBytes >= instBytes &&
      rb.gpCapBytes >= gpBytes &&
      rb.outCapBytes >= outBytes
    ) {
      this.reusedGpuBufferDispatches++;
      return rb;
    }
    this.destroyReusableBuffers();
    const viewCapBytes = Math.max(96, viewBytes);
    const instCapBytes = Math.max(48, instBytes);
    const gpCapBytes = Math.max(32, gpBytes);
    const outCapBytes = Math.max(16, outBytes);
    const viewBuf = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-buf',
      size: viewCapBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
    });
    const instBuf = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-inst-buf',
      size: instCapBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
    });
    const gpBuf = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-gp-buf',
      size: gpCapBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
    });
    const headerBuf = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-hdr-buf',
      size: 32,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
    });
    const outBuf = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-out-buf',
      size: outCapBytes,
      usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC,
    });
    const bindGroup = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: viewBuf } },
        { binding: 1, resource: { buffer: instBuf } },
        { binding: 2, resource: { buffer: gpBuf } },
        { binding: 3, resource: { buffer: headerBuf } },
        { binding: 4, resource: { buffer: outBuf } },
      ],
    });
    const created: ReusableGpuDemandBuffers = {
      device,
      viewBuf,
      viewCapBytes,
      instBuf,
      instCapBytes,
      gpBuf,
      gpCapBytes,
      headerBuf,
      outBuf,
      outCapBytes,
      bindGroup,
      uploadedStaticSig: '',
    };
    this.reusableBuffers = created;
    return created;
  }

  private async dispatchGpuDualViewRequests(
    device: GPUDevice,
    views: readonly ClusterLodDualViewSpec[],
    instances: readonly ClusterLodDualViewInstanceInput[],
    staticSignature: string,
  ): Promise<{
    readonly emittedEpoch: number;
    readonly batch: ClusterLodDualViewDemandBatch;
    readonly readbackStallMs: number;
  }> {
    const emittedEpoch = this.forcedStaleEpochOnce
      ? this.controller.getDeviceEpoch() - 1
      : this.controller.getDeviceEpoch();
    this.forcedStaleEpochOnce = false;
    this.gpuDispatchCount++;

    const pipe = this.ensureGpuComputePipeline(device);
    const viewF32 = encodeDemandViews(views);
    let totalGroupPages = 0;
    for (let i = 0; i < instances.length; i++) {
      totalGroupPages += instances[i]?.groupPages.length ?? 0;
    }
    const instBytes = Math.max(48, instances.length * 48);
    const gpBytes = Math.max(32, totalGroupPages * 32);
    const maxReq = this.maxGpuRequestRecords;
    const outBytes = Math.max(16, maxReq * 16);

    const rb = this.ensureReusableGpuDemandBuffers(
      device,
      pipe,
      viewF32.byteLength,
      instBytes,
      gpBytes,
      outBytes,
    );

    device.queue.writeBuffer(rb.viewBuf, 0, viewF32.buffer, viewF32.byteOffset, viewF32.byteLength);

    if (rb.uploadedStaticSig !== staticSignature) {
      const flatGps: ClusterLodDualViewGroupPageInput[] = [];
      const instBufAb = new ArrayBuffer(instBytes);
      const instDv = new DataView(instBufAb);
      for (let i = 0; i < instances.length; i++) {
        const inst = instances[i];
        if (!inst) continue;
        const first = flatGps.length;
        for (const gp of inst.groupPages) flatGps.push(gp);
        const q = inst.worldQuat ?? [0, 0, 0, 1];
        const off = i * 48;
        instDv.setFloat32(off + 0, inst.worldCenter[0], true);
        instDv.setFloat32(off + 4, inst.worldCenter[1], true);
        instDv.setFloat32(off + 8, inst.worldCenter[2], true);
        instDv.setFloat32(off + 12, inst.maxScale, true);
        instDv.setFloat32(off + 16, q[0], true);
        instDv.setFloat32(off + 20, q[1], true);
        instDv.setFloat32(off + 24, q[2], true);
        instDv.setFloat32(off + 28, q[3], true);
        instDv.setUint32(off + 32, inst.assetIndex >>> 0, true);
        instDv.setUint32(off + 36, inst.assetGeneration >>> 0, true);
        instDv.setUint32(off + 40, first >>> 0, true);
        instDv.setUint32(off + 44, inst.groupPages.length >>> 0, true);
      }

      const gpBufAb = new ArrayBuffer(gpBytes);
      const gpDv = new DataView(gpBufAb);
      for (let i = 0; i < flatGps.length; i++) {
        const gp = flatGps[i];
        if (!gp) continue;
        const off = i * 32;
        gpDv.setFloat32(off + 0, gp.sphere[0], true);
        gpDv.setFloat32(off + 4, gp.sphere[1], true);
        gpDv.setFloat32(off + 8, gp.sphere[2], true);
        gpDv.setFloat32(off + 12, gp.sphere[3], true);
        gpDv.setFloat32(off + 16, gp.error, true);
        gpDv.setUint32(off + 20, gp.pageId >>> 0, true);
        gpDv.setUint32(off + 24, gp.isResident ? 1 : 0, true);
        gpDv.setUint32(off + 28, gp.groupIndex >>> 0, true);
      }
      device.queue.writeBuffer(rb.instBuf, 0, instBufAb);
      device.queue.writeBuffer(rb.gpBuf, 0, gpBufAb);
      rb.uploadedStaticSig = staticSignature;
    }

    const headerInit = new Uint32Array([
      0,
      0,
      maxReq >>> 0,
      views.length >>> 0,
      instances.length >>> 0,
      0,
      0,
      0,
    ]);
    device.queue.writeBuffer(
      rb.headerBuf,
      0,
      headerInit.buffer,
      headerInit.byteOffset,
      headerInit.byteLength,
    );

    const headerRead = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-hdr-read',
      size: 32,
      usage: GPU_BUF_COPY_DST | GPU_BUF_MAP_READ,
    });
    const outRead = this.createTrackedGpuBuffer(device, {
      label: 'clod-s05-req-out-read',
      size: outBytes,
      usage: GPU_BUF_COPY_DST | GPU_BUF_MAP_READ,
    });

    let headerMapped = false;
    let outMapped = false;
    const stallStart = performance.now();
    try {
      const enc = device.createCommandEncoder({ label: 'clod-s05-req-enc' });
      const cp = enc.beginComputePass({ label: 'clod-s05-req-pass' });
      cp.setPipeline(pipe);
      cp.setBindGroup(0, rb.bindGroup);
      cp.dispatchWorkgroups(
        Math.max(1, Math.ceil(instances.length / 64)),
        Math.max(1, views.length),
        1,
      );
      cp.end();
      enc.copyBufferToBuffer(rb.headerBuf, 0, headerRead, 0, 32);
      enc.copyBufferToBuffer(rb.outBuf, 0, outRead, 0, outBytes);
      device.queue.submit([enc.finish()]);

      await Promise.all([
        headerRead.mapAsync(GPU_MAP_READ_MODE).then(() => {
          headerMapped = true;
        }),
        outRead.mapAsync(GPU_MAP_READ_MODE).then(() => {
          outMapped = true;
        }),
      ]);
      const readbackStallMs = Math.max(0, performance.now() - stallStart);
      const hU32 = new Uint32Array(headerRead.getMappedRange().slice(0));
      const rU32 = new Uint32Array(outRead.getMappedRange().slice(0));
      return {
        emittedEpoch,
        batch: decodeDualViewGpuStreamingPageRequests(hU32, rU32),
        readbackStallMs,
      };
    } finally {
      if (headerMapped) {
        try {
          headerRead.unmap();
        } catch {
          // Ignore unmap on lost device.
        }
      }
      if (outMapped) {
        try {
          outRead.unmap();
        } catch {
          // Ignore unmap on lost device.
        }
      }
      try {
        headerRead.destroy();
      } catch {
        // Ignore destroy on lost device.
      }
      try {
        outRead.destroy();
      } catch {
        // Ignore destroy on lost device.
      }
    }
  }

  private recordReadySample(
    asset: EcsClusterLodStreamedAssetDiagnostics,
    page: EcsClusterLodStreamedAssetDiagnostics['pages'][number],
    hist: PageDemandHistory,
    requestedAtStep: number,
    visibleFrameId: number,
    mainHit: boolean,
    shadowConsumed: boolean,
  ): void {
    const dlMs = page.downloadDurationMs ?? 0;
    const decMs = page.decodeDurationMs ?? 0;
    const upMs = page.gpuUploadDurationMs ?? 0;
    const visibleAtMs = Math.max(
      page.firstVisibleAtMs ?? performance.now(),
      page.gpuUploadCompletedAtMs ?? 0,
    );
    const reqMs = hist.requestedAtMs ?? visibleAtMs;
    const reqFrame = hist.requestedAtHostFrame ?? visibleFrameId;
    const reqToSubmitMs =
      page.firstSubmittedAtMs !== null ? Math.max(0, page.firstSubmittedAtMs - reqMs) : null;
    const reqToGpuCompleteMs =
      page.firstGpuCompletedAtMs !== null ? Math.max(0, page.firstGpuCompletedAtMs - reqMs) : null;
    const reqToVisibleMs = Math.max(dlMs + decMs + upMs, visibleAtMs - reqMs);
    this.totalPageReadySamples++;
    this.pageReadySamples.push({
      meshKey: asset.meshKey,
      assetKey: asset.assetKey,
      pageId: page.pageId,
      demandMode: hist.requestedDemandMode,
      viewMask: hist.requestedViewMask,
      isRevisit: hist.requestedIsRevisit,
      requestedAtStep: requestedAtStep,
      firstSubmittedFrameId: page.firstSubmittedFrameId,
      firstGpuCompletedFrameId: page.firstGpuCompletedFrameId,
      firstVisibleFrameId: visibleFrameId,
      mainViewHit: mainHit,
      shadowViewConsumed: shadowConsumed,
      downloadDurationMs: dlMs,
      decodeDurationMs: decMs,
      gpuUploadDurationMs: upMs,
      requestToSubmitMs: reqToSubmitMs,
      requestToGpuCompleteMs: reqToGpuCompleteMs,
      requestToFirstVisibleMs: reqToVisibleMs,
      requestToFirstVisibleFrames: Math.max(0, visibleFrameId - reqFrame),
    });
    if (this.pageReadySamples.length > MAX_PAGE_READY_SAMPLE_WINDOW) {
      this.pageReadySamples.shift();
    }
  }

  private harvestCompletedSamplesAndCleanHandles(): number {
    let activeInFlight = 0;
    for (const asset of this.controller.listStreamedAssets()) {
      for (const page of asset.pages) {
        const hist = this.getOrCreateHistory(asset.meshKey, page.pageId);
        if (
          page.stage === 'reading' ||
          page.stage === 'decoding' ||
          page.stage === 'decoded-pending-confirm' ||
          page.stage === 'uploading' ||
          page.stage === 'uploaded-pending-confirm'
        ) {
          activeInFlight++;
        } else {
          hist.activeHandle = undefined;
        }
        if (
          page.residencyState === 'resident' &&
          page.gpuUploadCompleted &&
          page.firstVisibleFrameId !== null &&
          hist.recordedFirstVisibleFrame !== page.firstVisibleFrameId &&
          hist.requestedAtStep !== null
        ) {
          hist.recordedFirstVisibleFrame = page.firstVisibleFrameId;
          if (hist.residentSinceStep === 0) hist.residentSinceStep = this.stepSeq;
          const mainHit = (hist.requestedViewMask & CLUSTER_LOD_VIEW_BIT_MAIN) !== 0;
          const shadowConsumed = (hist.requestedViewMask & CLUSTER_LOD_VIEW_BIT_SHADOW) !== 0;
          if (mainHit) {
            hist.everResidentMain = true;
          } else if (hist.requestedViewMask === CLUSTER_LOD_VIEW_BIT_SHADOW) {
            hist.everResidentShadowOnly = true;
          }
          if (hist.requestedIsRevisit) {
            if (mainHit) this.mainViewRevisitRecoveries++;
            if (shadowConsumed) this.shadowViewRevisitRecoveries++;
          }
          this.recordReadySample(
            asset,
            page,
            hist,
            hist.requestedAtStep,
            page.firstVisibleFrameId,
            mainHit,
            shadowConsumed,
          );
          hist.requestedAtStep = null;
        }
      }
    }
    if (activeInFlight > this.peakQueuedOrInFlightRequests) {
      this.peakQueuedOrInFlightRequests = activeInFlight;
    }
    return activeInFlight;
  }

  private updateDemandAttribution(
    batch: ClusterLodDualViewDemandBatch,
    meshKeyByAssetIndex: ReadonlyMap<number, number>,
  ): void {
    for (const hist of this.history.values()) {
      hist.currentViewMask = 0;
      hist.currentPriority = 0;
    }
    const touch = (rec: ClusterLodDualViewPageDemandRecord) => {
      const mk = meshKeyByAssetIndex.get(rec.assetIndex);
      if (mk === undefined) return;
      const hist = this.getOrCreateHistory(mk, rec.pageId);
      hist.currentViewMask = rec.viewMask;
      hist.currentPriority = rec.priority;
      hist.lastAnyDemandedStep = this.stepSeq;
      if ((rec.viewMask & CLUSTER_LOD_VIEW_BIT_MAIN) !== 0) {
        hist.lastMainDemandedStep = this.stepSeq;
        if (rec.isResident) hist.everResidentMain = true;
      }
      if ((rec.viewMask & CLUSTER_LOD_VIEW_BIT_SHADOW) !== 0) {
        hist.lastShadowDemandedStep = this.stepSeq;
        if (rec.isResident && rec.viewMask === CLUSTER_LOD_VIEW_BIT_SHADOW) {
          hist.everResidentShadowOnly = true;
        }
      }
    };
    for (const r of batch.activeResidentDemands) touch(r);
    for (const m of batch.missingPageRequests) touch(m);
  }

  private getLeafIndicesByPage(
    meshKey: number,
    rp: ClusterLodRootPack,
  ): ReadonlyMap<number, number> {
    const diag = this.controller.getAssetDiagnostics(meshKey);
    const epoch = diag?.entryEpoch ?? 0;
    const cached = this.leafIndexCache.get(meshKey);
    if (cached !== undefined && cached.entryEpoch === epoch) return cached.byPage;
    const byPage = computeLeafFallbackIndicesByPage(rp);
    this.leafIndexCache.set(meshKey, { entryEpoch: epoch, byPage });
    return byPage;
  }

  private estimatePageBytes(meshKey: number, pageId: number): number {
    const rp = this.controller.getAdmittedRootPack(meshKey);
    if (!rp) return 0;
    return computeExactDetailPageConsumerDeltaBytes(
      rp,
      pageId,
      this.useSplitStreams,
      this.getLeafIndicesByPage(meshKey, rp),
    );
  }

  private computePendingCoarsenReleaseBytes(): number {
    let releaseBytes = 0;
    for (const asset of this.controller.listStreamedAssets()) {
      const residentSet = new Set<number>(asset.residentPageIds);
      for (const pid of asset.publishedUsedPageIds) {
        if (!residentSet.has(pid)) {
          releaseBytes += this.estimatePageBytes(asset.meshKey, pid);
        }
      }
    }
    return releaseBytes;
  }

  private collectUnusedAndActiveEvictionCandidates(): {
    readonly unused: EvictionCandidate[];
    readonly active: EvictionCandidate[];
  } {
    const unused: EvictionCandidate[] = [];
    const active: EvictionCandidate[] = [];
    for (const asset of this.controller.listStreamedAssets()) {
      for (const page of asset.pages) {
        if (page.residencyState !== 'resident') continue;
        const hist = this.getOrCreateHistory(asset.meshKey, page.pageId);
        const item = {
          meshKey: asset.meshKey,
          pageId: page.pageId,
          bytes: this.estimatePageBytes(asset.meshKey, page.pageId),
          hist,
        };
        if (hist.currentViewMask === 0) unused.push(item);
        else active.push(item);
      }
    }
    unused.sort((a, b) => a.hist.lastAnyDemandedStep - b.hist.lastAnyDemandedStep);
    active.sort((a, b) => a.hist.currentPriority - b.hist.currentPriority);
    return { unused, active };
  }

  private computeMinRootCoarsenHeadroom(): number {
    let minHeadroom = 0;
    for (const asset of this.controller.listStreamedAssets()) {
      if (asset.residentPageIds.length === 0) continue;
      const rp = this.controller.getAdmittedRootPack(asset.meshKey);
      if (!rp) continue;
      const rootB = estimateRootPackGpuFootprint(rp, this.useSplitStreams).rootGpuBytes;
      if (rootB > minHeadroom) minHeadroom = rootB;
    }
    return minHeadroom;
  }

  private computeDesiredRefinementHeadroom(
    missing: readonly ClusterLodDualViewPageDemandRecord[],
    meshKeyByAssetIndex: ReadonlyMap<number, number>,
  ): {
    readonly desiredBytes: number;
    readonly topSingleNeedBytes: number;
    readonly topPrio: number;
    readonly topMeshKey: number | undefined;
  } {
    let pageDeltaSum = 0;
    let maxAssetOverlap = 0;
    let minAwaitingPublishHeadroom = 0;
    let topSingleNeedBytes = 0;
    let topPrio = 0;
    let topMeshKey: number | undefined;
    const pub = this.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    const minRootCoarsenHeadroom = this.computeMinRootCoarsenHeadroom();
    const countedAwaitingKeys = new Set<string>();

    const computeAwaitingCandidateHeadroom = (
      mk: number,
      assetKey: string,
      activeBytes: number,
      awaitingPageIds: readonly number[],
      assetOwnReserved: number,
    ): number => {
      const rp = this.controller.getAdmittedRootPack(mk);
      let estCandidate = activeBytes;
      if (rp) {
        let rawDelta = 0;
        for (const pid of awaitingPageIds) rawDelta += this.estimatePageBytes(mk, pid);
        const fp = estimateRootPackGpuFootprint(rp, this.useSplitStreams);
        const byPage = this.getLeafIndicesByPage(mk, rp);
        let totalLeafIdx = 0;
        for (const cnt of byPage.values()) totalLeafIdx += cnt;
        const rootFbBytes = align4((rp.rootFallbackIndices ?? rp.rootIndices).byteLength);
        const totalExtraFb = 2 * Math.max(0, align4(totalLeafIdx * 4) - rootFbBytes);
        estCandidate = Math.min(fp.fullDetailGpuBytes, activeBytes + rawDelta + totalExtraFb);
      }
      if (pub.lastBudgetDeferral?.assetKey === assetKey) {
        estCandidate = Math.max(estCandidate, pub.lastBudgetDeferral.candidateConsumerGpuBytes);
      }
      return Math.max(0, estCandidate - assetOwnReserved);
    };

    for (let i = 0; i < Math.min(this.maxFetchesPerStep, missing.length); i++) {
      const m = missing[i];
      const mk = m ? meshKeyByAssetIndex.get(m.assetIndex) : undefined;
      if (mk === undefined || m === undefined) continue;
      const diag = this.controller.getAssetDiagnostics(mk);
      const page = diag?.pages.find((p) => p.pageId === m.pageId);
      if (!page) continue;
      if (
        page.stage !== 'unloaded' &&
        page.stage !== 'evicted' &&
        page.stage !== 'confirmed-awaiting-gpu-upload'
      ) {
        continue;
      }
      if (page.stage === 'confirmed-awaiting-gpu-upload' && diag !== undefined) {
        countedAwaitingKeys.add(pageHistKey(mk, m.pageId));
        const awaitingPages = diag.pages.filter((p) => p.stage === 'confirmed-awaiting-gpu-upload');
        const assetOwnReserved = awaitingPages.reduce((acc, p) => acc + p.reservedBudgetBytes, 0);
        const exactNeed = computeAwaitingCandidateHeadroom(
          mk,
          diag.assetKey,
          diag.activeConsumerTotalGpuBytes,
          awaitingPages.map((p) => p.pageId),
          assetOwnReserved,
        );
        if (exactNeed > minAwaitingPublishHeadroom) minAwaitingPublishHeadroom = exactNeed;
        if (topMeshKey === undefined) {
          topMeshKey = mk;
          topPrio = m.priority;
          topSingleNeedBytes = exactNeed;
        }
        continue;
      }
      const deltaB = this.estimatePageBytes(mk, m.pageId);
      const rpReq = this.controller.getAdmittedRootPack(mk);
      const reqRootBytes = rpReq
        ? estimateRootPackGpuFootprint(rpReq, this.useSplitStreams).rootGpuBytes
        : 0;
      const overlapB = Math.max(
        diag?.activeConsumerTotalGpuBytes ?? 0,
        minRootCoarsenHeadroom,
        reqRootBytes,
      );
      pageDeltaSum += deltaB;
      if (overlapB > maxAssetOverlap) maxAssetOverlap = overlapB;
      if (topMeshKey === undefined) {
        topMeshKey = mk;
        topPrio = m.priority;
        topSingleNeedBytes = deltaB + overlapB;
      }
    }

    const includeUnbatchedUploads = () => {
      for (const asset of this.controller.listStreamedAssets()) {
        const awaitingPages: number[] = [];
        let assetOwnReserved = 0;
        let anyDemanded = false;
        for (const page of asset.pages) {
          if (page.stage !== 'confirmed-awaiting-gpu-upload') continue;
          assetOwnReserved += page.reservedBudgetBytes;
          awaitingPages.push(page.pageId);
          if (countedAwaitingKeys.has(pageHistKey(asset.meshKey, page.pageId))) continue;
          const hist = this.getOrCreateHistory(asset.meshKey, page.pageId);
          if (hist.currentViewMask !== 0) {
            anyDemanded = true;
          }
        }
        if (anyDemanded && awaitingPages.length > 0) {
          const exactNeed = computeAwaitingCandidateHeadroom(
            asset.meshKey,
            asset.assetKey,
            asset.activeConsumerTotalGpuBytes,
            awaitingPages,
            assetOwnReserved,
          );
          if (exactNeed > minAwaitingPublishHeadroom) minAwaitingPublishHeadroom = exactNeed;
          if (topMeshKey === undefined) {
            topMeshKey = asset.meshKey;
            topSingleNeedBytes = exactNeed;
            topPrio = 1;
          }
        }
      }
    };
    includeUnbatchedUploads();

    // Assets publish sequentially and reclaim zero-reader previous meshes immediately, so the
    // realistic headroom needed for a batch is the max of new-fetch batch headroom and exact
    // candidate publish headroom for any confirmed-awaiting-gpu-upload asset.
    return {
      desiredBytes: Math.max(pageDeltaSum + maxAssetOverlap, minAwaitingPublishHeadroom),
      topSingleNeedBytes,
      topPrio,
      topMeshKey,
    };
  }

  private recordEvictedCandidate(cand: {
    meshKey: number;
    pageId: number;
    hist: PageDemandHistory;
  }): { readonly main: number; readonly shadow: number } {
    cand.hist.residentSinceStep = 0;
    cand.hist.recordedFirstVisibleFrame = null;
    this.totalEvictions++;
    let main = 0;
    let shadow = 0;
    if (cand.hist.lastMainDemandedStep > 0) {
      cand.hist.everEvictedMain = true;
      main = 1;
      this.mainViewEvictions++;
    }
    if (cand.hist.lastShadowDemandedStep > 0) {
      cand.hist.everEvictedShadow = true;
      shadow = 1;
      this.shadowViewEvictions++;
      if (cand.hist.lastMainDemandedStep === 0) this.shadowOnlyEvictions++;
    }
    return { main, shadow };
  }

  private evictUnderPressureForMissing(
    missing: readonly ClusterLodDualViewPageDemandRecord[],
    meshKeyByAssetIndex: ReadonlyMap<number, number>,
  ): {
    readonly evictedTotal: number;
    readonly evictedMain: number;
    readonly evictedShadow: number;
  } {
    const pub = this.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    const budget = pub.gpuBudgetBytes;
    if (budget === null) return { evictedTotal: 0, evictedMain: 0, evictedShadow: 0 };

    const { desiredBytes, topSingleNeedBytes, topPrio, topMeshKey } =
      this.computeDesiredRefinementHeadroom(missing, meshKeyByAssetIndex);
    const pendingCoarsenBytes = this.computePendingCoarsenReleaseBytes();
    const freeHeadroom =
      budget -
      (pub.currentSimultaneousLiveGpuBytes + (pub.reservedPageBudgetBytes ?? 0)) +
      pendingCoarsenBytes;
    if (freeHeadroom >= 0 && (desiredBytes === 0 || freeHeadroom >= desiredBytes)) {
      return { evictedTotal: 0, evictedMain: 0, evictedShadow: 0 };
    }

    const { unused, active } = this.collectUnusedAndActiveEvictionCandidates();
    const progress: EvictionProgress = {
      freeBytes: freeHeadroom,
      evictedTotal: 0,
      evictedMain: 0,
      evictedShadow: 0,
    };
    // Release whole groups so a cold asset can swap straight to its root.
    const cold = this.groupEvictionCandidates(unused);
    cold.sort((a, b) => a.minLastStep - b.minLastStep);
    this.releaseEvictionGroups(cold, Math.max(0, desiredBytes), progress);

    if (progress.freeBytes < 0) {
      // A reduced budget can force active assets back to their roots.
      const hot = this.groupEvictionCandidates(active);
      hot.sort((a, b) => a.maxPriority - b.maxPriority);
      this.releaseEvictionGroups(hot, 0, progress);
    } else if (topSingleNeedBytes > progress.freeBytes && topPrio > 0) {
      const victims = this.selectPreemptionVictims(
        active,
        topMeshKey,
        topPrio,
        budget - pub.currentSimultaneousLiveGpuBytes,
      );
      // Never evict active pages for a request that would still be unsatisfiable.
      const available = victims.reduce((sum, g) => sum + g.releaseBytes, progress.freeBytes);
      if (available >= topSingleNeedBytes)
        this.releaseEvictionGroups(victims, topSingleNeedBytes, progress);
    }
    const { evictedTotal, evictedMain, evictedShadow } = progress;
    return { evictedTotal, evictedMain, evictedShadow };
  }

  private groupEvictionCandidates(candidates: readonly EvictionCandidate[]): EvictionGroup[] {
    const groups = new Map<number, EvictionGroup>();
    for (const item of candidates) {
      let group = groups.get(item.meshKey);
      if (!group) {
        group = {
          meshKey: item.meshKey,
          items: [],
          minLastStep: Infinity,
          maxPriority: item.hist.currentPriority,
          minAge: Infinity,
          releaseBytes: 0,
        };
        groups.set(item.meshKey, group);
      }
      group.minLastStep = Math.min(group.minLastStep, item.hist.lastAnyDemandedStep);
      group.maxPriority = Math.max(group.maxPriority, item.hist.currentPriority);
      group.minAge = Math.min(group.minAge, this.stepSeq - item.hist.residentSinceStep);
      group.items.push(item);
    }
    return [...groups.values()];
  }

  private selectPreemptionVictims(
    active: readonly EvictionCandidate[],
    protectedKey: number | undefined,
    priority: number,
    rootHeadroom: number,
  ): EvictionGroup[] {
    const eligible: EvictionGroup[] = [];
    for (const group of this.groupEvictionCandidates(active)) {
      if (group.meshKey === protectedKey || group.minAge < this.minResidentAgeSteps) continue;
      if (!(priority > group.maxPriority * PREEMPT_PRIORITY_HYSTERESIS)) continue;
      const diag = this.controller.getAssetDiagnostics(group.meshKey);
      const root = this.controller.getAdmittedRootPack(group.meshKey);
      if (!diag || !root || group.items.length !== diag.residentPageIds.length) continue;
      const rootBytes = estimateRootPackGpuFootprint(root, this.useSplitStreams).rootGpuBytes;
      if (rootBytes > rootHeadroom || rootBytes >= diag.activeConsumerTotalGpuBytes) continue;
      group.releaseBytes = diag.activeConsumerTotalGpuBytes - rootBytes;
      eligible.push(group);
    }
    return eligible.sort((a, b) => a.maxPriority - b.maxPriority);
  }

  private releaseEvictionGroups(
    groups: readonly EvictionGroup[],
    target: number,
    progress: EvictionProgress,
  ): void {
    for (const group of groups) {
      if (progress.freeBytes >= target) break;
      const removed = this.controller.evictPages(
        group.meshKey,
        group.items.map((item) => item.pageId),
      );
      if (removed.length === 0) continue;
      const ids = new Set(removed);
      let released = 0;
      for (const item of group.items) {
        if (!ids.has(item.pageId)) continue;
        released += item.bytes;
        const delta = this.recordEvictedCandidate(item);
        progress.evictedTotal++;
        progress.evictedMain += delta.main;
        progress.evictedShadow += delta.shadow;
      }
      progress.freeBytes +=
        group.releaseBytes > 0 && ids.size === group.items.length ? group.releaseBytes : released;
    }
  }

  private scheduleMissingFetches(
    missing: readonly ClusterLodDualViewPageDemandRecord[],
    meshKeyByAssetIndex: ReadonlyMap<number, number>,
    initialInFlight: number,
    currentHostFrameId: number,
  ): { readonly started: number; readonly budgetDeferred: number; readonly totalInFlight: number } {
    let started = 0;
    let budgetDeferred = 0;
    let inFlight = initialInFlight;
    const pub = this.controller.getHandoverAndBudgetDiagnostics().publisherStats;
    const budget = pub.gpuBudgetBytes;
    let projectedLive = pub.currentSimultaneousLiveGpuBytes + (pub.reservedPageBudgetBytes ?? 0);
    // Reserve enough atomic coarsen headroom so any refined asset can always shrink back to Root R
    // without violating R16 create-before-destroy when switching zones.
    const minRootCoarsenHeadroom = budget !== null ? this.computeMinRootCoarsenHeadroom() : 0;
    let blockedByHigherPriorityDeferral = false;

    for (const req of missing) {
      if (started >= this.maxFetchesPerStep || inFlight >= this.maxConcurrentInFlight) break;
      const mk = meshKeyByAssetIndex.get(req.assetIndex);
      if (mk === undefined) continue;
      const diag = this.controller.getAssetDiagnostics(mk);
      const page = diag?.pages.find((p) => p.pageId === req.pageId);
      if (!page || (page.stage !== 'unloaded' && page.stage !== 'evicted')) continue;

      // Never allow lower-priority pages to steal headroom from a higher-priority budget-deferred
      // page (prevents stationary evict-then-refetch ping-pong under tight over-budget views).
      if (blockedByHigherPriorityDeferral) {
        budgetDeferred++;
        continue;
      }

      const estBytes = this.estimatePageBytes(mk, req.pageId);
      const curAssetBytes = diag?.activeConsumerTotalGpuBytes ?? 0;
      const rpReq = this.controller.getAdmittedRootPack(mk);
      const reqRootBytes = rpReq
        ? estimateRootPackGpuFootprint(rpReq, this.useSplitStreams).rootGpuBytes
        : 0;
      const effectiveCoarsenReserve = Math.max(minRootCoarsenHeadroom, reqRootBytes);
      if (
        budget !== null &&
        (projectedLive + estBytes + effectiveCoarsenReserve > budget ||
          projectedLive + estBytes + curAssetBytes > budget)
      ) {
        budgetDeferred++;
        blockedByHigherPriorityDeferral = true;
        continue;
      }
      const hist = this.getOrCreateHistory(mk, req.pageId);
      hist.requestedAtStep = this.stepSeq;
      hist.requestedAtMs = performance.now();
      hist.requestedAtHostFrame = currentHostFrameId;
      hist.requestedViewMask = req.viewMask;
      hist.requestedDemandMode = this.demandMode;
      hist.requestedIsRevisit = hist.everEvictedMain || hist.everEvictedShadow;
      hist.activeHandle = this.controller.requestPage(mk, req.pageId, {
        maxRetries: this.maxRetries,
        retryDelayMs: this.retryDelayMs,
      });
      projectedLive += estBytes;
      started++;
      inFlight++;
      this.totalFetchRequestsStarted++;
    }
    if (inFlight > this.peakQueuedOrInFlightRequests) {
      this.peakQueuedOrInFlightRequests = inFlight;
    }
    return { started, budgetDeferred, totalInFlight: inFlight };
  }

  private filterBatchForLiveAssetGenerations(
    batch: ClusterLodDualViewDemandBatch,
    meshKeyByAssetIndex: ReadonlyMap<number, number>,
    entryEpochByAssetIndex: ReadonlyMap<number, number>,
  ): {
    readonly batch: ClusterLodDualViewDemandBatch;
    readonly droppedStaleRecords: number;
    readonly allInvalidated: boolean;
  } {
    let droppedStaleRecords = 0;
    const isRecordLive = (rec: ClusterLodDualViewPageDemandRecord): boolean => {
      const mk = meshKeyByAssetIndex.get(rec.assetIndex);
      if (mk === undefined) {
        droppedStaleRecords++;
        return false;
      }
      const liveRp = this.controller.getAdmittedRootPack(mk);
      const liveDiag = this.controller.getAssetDiagnostics(mk);
      const expectedEntryEpoch = entryEpochByAssetIndex.get(rec.assetIndex);
      if (
        liveRp === undefined ||
        liveDiag === undefined ||
        (rec.assetGeneration & 0x00ffffff) !== (liveRp.generation & 0x00ffffff) ||
        (expectedEntryEpoch !== undefined && liveDiag.entryEpoch !== expectedEntryEpoch)
      ) {
        droppedStaleRecords++;
        return false;
      }
      return true;
    };

    const liveMissing = batch.missingPageRequests.filter(isRecordLive);
    const liveActive = batch.activeResidentDemands.filter(isRecordLive);
    if (droppedStaleRecords === 0) {
      return { batch, droppedStaleRecords: 0, allInvalidated: false };
    }
    this.staleAssetRecordsDiscarded += droppedStaleRecords;
    const hadAny = batch.missingPageRequests.length > 0 || batch.activeResidentDemands.length > 0;
    const allInvalidated = hadAny && liveMissing.length === 0 && liveActive.length === 0;
    const allLive = [...liveMissing, ...liveActive];
    let mainCount = 0;
    let shadowCount = 0;
    let shadowOnlyCount = 0;
    for (const r of allLive) {
      if ((r.viewMask & CLUSTER_LOD_VIEW_BIT_MAIN) !== 0) mainCount++;
      if ((r.viewMask & CLUSTER_LOD_VIEW_BIT_SHADOW) !== 0) {
        shadowCount++;
        if (r.viewMask === CLUSTER_LOD_VIEW_BIT_SHADOW) shadowOnlyCount++;
      }
    }
    return {
      batch: {
        ...batch,
        missingPageRequests: liveMissing,
        activeResidentDemands: liveActive,
        unsatisfiedGroupCount: liveMissing.length === 0 ? 0 : batch.unsatisfiedGroupCount,
        mainViewDemandedPageCount: mainCount,
        shadowViewDemandedPageCount: shadowCount,
        shadowOnlyDemandedPageCount: shadowOnlyCount,
      },
      droppedStaleRecords,
      allInvalidated,
    };
  }

  private buildStaleDiscardedResult(
    emittedEpoch: number,
    rawEmitted: number,
    droppedByCapacity: number,
    inFlightBefore: number,
    readbackStallMs: number,
  ): EcsFullSceneDemandStepResult {
    this.staleDiscardedGpuBatches++;
    this.currentIsRefinementComplete = false;
    return {
      stepSeq: this.stepSeq,
      demandMode: this.demandMode,
      gpuRequestChannelConnected: this.gpuRequestChannelConnected,
      feedbackStatus: 'stale-discarded',
      emittedDeviceEpoch: emittedEpoch,
      totalRawEmitted: rawEmitted,
      droppedByCapacity,
      mainViewDemandedPages: 0,
      shadowViewDemandedPages: 0,
      shadowOnlyDemandedPages: 0,
      startedFetchesThisStep: 0,
      evictedPagesThisStep: 0,
      mainViewEvictionsThisStep: 0,
      shadowViewEvictionsThisStep: 0,
      queuedOrInFlightRequests: inFlightBefore,
      budgetDeferredMissingPages: 0,
      unmetGroupCount: this.currentUnmetGroupCount,
      readbackStallMs,
      isRefinementComplete: false,
      ledger: this.computeOverBudgetLedger(),
    };
  }

  private consumeValidatedBatch(args: {
    readonly batch: ClusterLodDualViewDemandBatch;
    readonly feedbackStatus: EcsGpuFeedbackBatchStatus;
    readonly emittedEpoch: number;
    readonly meshKeyByAssetIndex: ReadonlyMap<number, number>;
    readonly inFlightBefore: number;
    readonly currentHostFrameId: number;
    readonly readbackStallMs: number;
  }): EcsFullSceneDemandStepResult {
    this.updateDemandAttribution(args.batch, args.meshKeyByAssetIndex);
    const ev = this.evictUnderPressureForMissing(
      args.batch.missingPageRequests,
      args.meshKeyByAssetIndex,
    );
    const sched = this.scheduleMissingFetches(
      args.batch.missingPageRequests,
      args.meshKeyByAssetIndex,
      args.inFlightBefore,
      args.currentHostFrameId,
    );

    this.currentUnmetGroupCount =
      args.batch.unsatisfiedGroupCount + (args.batch.droppedByCapacity > 0 ? 1 : 0);
    const anyAwaitingPublish = this.controller
      .listStreamedAssets()
      .some((a) => a.pages.some((p) => p.stage === 'confirmed-awaiting-gpu-upload'));
    this.currentIsRefinementComplete =
      this.currentUnmetGroupCount === 0 &&
      sched.totalInFlight === 0 &&
      !anyAwaitingPublish &&
      !this.controller.hasPendingRepublish();

    return {
      stepSeq: this.stepSeq,
      demandMode: this.demandMode,
      gpuRequestChannelConnected: this.gpuRequestChannelConnected,
      feedbackStatus: args.feedbackStatus,
      emittedDeviceEpoch: args.emittedEpoch,
      totalRawEmitted: args.batch.totalEmitted,
      droppedByCapacity: args.batch.droppedByCapacity,
      mainViewDemandedPages: args.batch.mainViewDemandedPageCount,
      shadowViewDemandedPages: args.batch.shadowViewDemandedPageCount,
      shadowOnlyDemandedPages: args.batch.shadowOnlyDemandedPageCount,
      startedFetchesThisStep: sched.started,
      evictedPagesThisStep: ev.evictedTotal,
      mainViewEvictionsThisStep: ev.evictedMain,
      shadowViewEvictionsThisStep: ev.evictedShadow,
      queuedOrInFlightRequests: sched.totalInFlight,
      budgetDeferredMissingPages: sched.budgetDeferred,
      unmetGroupCount: this.currentUnmetGroupCount,
      readbackStallMs: args.readbackStallMs,
      isRefinementComplete: this.currentIsRefinementComplete,
      ledger: this.computeOverBudgetLedger(),
    };
  }

  private validateAndClassifyGpuBatch(args: {
    readonly dispatchSeq: number;
    readonly capturedChannelEpoch: number;
    readonly capturedDevice: GPUDevice;
    readonly emittedEpoch: number;
    readonly rawBatch: ClusterLodDualViewDemandBatch;
    readonly meshKeyByAssetIndex: ReadonlyMap<number, number>;
    readonly entryEpochByAssetIndex: ReadonlyMap<number, number>;
    readonly inFlightBefore: number;
    readonly currentHostFrameId: number;
    readonly readbackStallMs: number;
  }): EcsFullSceneDemandStepResult {
    // R17 invariant: stale batches arriving after disconnect, reconnect, mode change, device
    // change, device-epoch bump, or out-of-order newer completion MUST NOT issue fetches,
    // evict pages, or count as valid batches.
    if (
      !this.gpuRequestChannelConnected ||
      this.demandMode !== 'gpu' ||
      this.channelEpoch !== args.capturedChannelEpoch ||
      this.device !== args.capturedDevice ||
      args.emittedEpoch !== this.controller.getDeviceEpoch() ||
      args.dispatchSeq < this.latestAcceptedGpuDispatchSeq
    ) {
      return this.buildStaleDiscardedResult(
        args.emittedEpoch,
        args.rawBatch.totalEmitted,
        args.rawBatch.droppedByCapacity,
        args.inFlightBefore,
        args.readbackStallMs,
      );
    }

    const filtered = this.filterBatchForLiveAssetGenerations(
      args.rawBatch,
      args.meshKeyByAssetIndex,
      args.entryEpochByAssetIndex,
    );
    if (filtered.allInvalidated) {
      return this.buildStaleDiscardedResult(
        args.emittedEpoch,
        args.rawBatch.totalEmitted,
        args.rawBatch.droppedByCapacity,
        args.inFlightBefore,
        args.readbackStallMs,
      );
    }

    this.latestAcceptedGpuDispatchSeq = args.dispatchSeq;
    const batch = filtered.batch;
    let feedbackStatus: EcsGpuFeedbackBatchStatus;
    if (batch.droppedByCapacity > 0) {
      feedbackStatus = 'overflow-truncated';
      this.overflowGpuBatches++;
      this.overflowDroppedRecords += batch.droppedByCapacity;
      this.hadUnrecoveredOverflow = true;
    } else if (batch.totalEmitted === 0) {
      feedbackStatus = 'valid-empty';
      this.validEmptyGpuBatches++;
      if (this.hadUnrecoveredOverflow) {
        this.hadUnrecoveredOverflow = false;
        this.lastOverflowRecoveryStep = this.stepSeq;
      }
    } else {
      feedbackStatus = 'valid-requests';
      this.validRequestGpuBatches++;
      if (this.hadUnrecoveredOverflow) {
        this.hadUnrecoveredOverflow = false;
        this.lastOverflowRecoveryStep = this.stepSeq;
      }
    }

    return this.consumeValidatedBatch({
      batch,
      feedbackStatus,
      emittedEpoch: args.emittedEpoch,
      meshKeyByAssetIndex: args.meshKeyByAssetIndex,
      inFlightBefore: args.inFlightBefore,
      currentHostFrameId: args.currentHostFrameId,
      readbackStallMs: args.readbackStallMs,
    });
  }

  /**
   * Non-blocking per-frame streaming step (Design L83-L90): consumes any already-completed async
   * GPU demand batch without stalling on `mapAsync`, and launches the next async GPU feedback pass
   * when none is in flight. Keeps readback stall at 0 ms on the main render loop.
   */
  stepNonBlocking(
    views: readonly ClusterLodDualViewSpec[],
    currentHostFrameId = 0,
  ): EcsFullSceneDemandStepResult {
    assertFiniteDualViews(views);
    this.stepSeq++;
    const inFlightBefore = this.harvestCompletedSamplesAndCleanHandles();

    if (this.demandMode === 'gpu' && !this.gpuRequestChannelConnected) {
      this.disconnectedSteps++;
      this.completedNonBlockingFeedback = undefined;
      this.currentIsRefinementComplete = false;
      return {
        stepSeq: this.stepSeq,
        demandMode: 'gpu',
        gpuRequestChannelConnected: false,
        feedbackStatus: 'disconnected-negative-control',
        emittedDeviceEpoch: this.controller.getDeviceEpoch(),
        totalRawEmitted: 0,
        droppedByCapacity: 0,
        mainViewDemandedPages: 0,
        shadowViewDemandedPages: 0,
        shadowOnlyDemandedPages: 0,
        startedFetchesThisStep: 0,
        evictedPagesThisStep: 0,
        mainViewEvictionsThisStep: 0,
        shadowViewEvictionsThisStep: 0,
        queuedOrInFlightRequests: inFlightBefore,
        budgetDeferredMissingPages: 0,
        unmetGroupCount: this.currentUnmetGroupCount,
        readbackStallMs: 0,
        isRefinementComplete: false,
        ledger: this.computeOverBudgetLedger(),
      };
    }

    if (this.demandMode === 'cpu') {
      const { inputs, meshKeyByAssetIndex } = this.buildInstanceDemandInputs();
      this.cpuEvaluationCount++;
      const batch = evaluateDualViewCpuStreamingPageRequests(
        views,
        inputs,
        this.maxGpuRequestRecords,
      );
      return this.consumeValidatedBatch({
        batch,
        feedbackStatus: 'cpu-evaluated',
        emittedEpoch: this.controller.getDeviceEpoch(),
        meshKeyByAssetIndex,
        inFlightBefore,
        currentHostFrameId,
        readbackStallMs: 0,
      });
    }

    if (!this.device) {
      throw new Error('GPU demand mode requires a bound GPUDevice (no CPU fallback permitted)');
    }

    const ready = this.completedNonBlockingFeedback;
    this.completedNonBlockingFeedback = undefined;
    let result: EcsFullSceneDemandStepResult | undefined;
    if (ready !== undefined) {
      result = this.validateAndClassifyGpuBatch({
        dispatchSeq: ready.dispatchSeq,
        capturedChannelEpoch: ready.capturedChannelEpoch,
        capturedDevice: ready.capturedDevice,
        emittedEpoch: ready.emittedEpoch,
        rawBatch: ready.batch,
        meshKeyByAssetIndex: ready.meshKeyByAssetIndex,
        entryEpochByAssetIndex: ready.entryEpochByAssetIndex,
        inFlightBefore,
        currentHostFrameId,
        readbackStallMs: 0,
      });
    }

    if (!this.inFlightNonBlockingDispatch) {
      const capturedDevice = this.device;
      const capturedChannelEpoch = this.channelEpoch;
      const dispatchSeq = ++this.gpuDispatchSeq;
      const {
        inputs,
        meshKeyByAssetIndex,
        generationByAssetIndex,
        entryEpochByAssetIndex,
        staticSignature,
      } = this.buildInstanceDemandInputs();
      this.inFlightNonBlockingDispatch = true;
      void this.dispatchGpuDualViewRequests(capturedDevice, views, inputs, staticSignature)
        .then((gpuOut) => {
          this.inFlightNonBlockingDispatch = false;
          if (
            this.gpuRequestChannelConnected &&
            this.demandMode === 'gpu' &&
            this.channelEpoch === capturedChannelEpoch &&
            this.device === capturedDevice &&
            gpuOut.emittedEpoch === this.controller.getDeviceEpoch() &&
            dispatchSeq >= this.latestAcceptedGpuDispatchSeq
          ) {
            this.completedNonBlockingFeedback = {
              dispatchSeq,
              capturedChannelEpoch,
              capturedDevice,
              emittedEpoch: gpuOut.emittedEpoch,
              meshKeyByAssetIndex,
              generationByAssetIndex,
              entryEpochByAssetIndex,
              batch: gpuOut.batch,
            };
          } else {
            this.staleDiscardedGpuBatches++;
          }
        })
        .catch(() => {
          this.inFlightNonBlockingDispatch = false;
        });
    }

    if (result !== undefined) return result;
    this.lastReadbackStallMs = 0;
    return {
      stepSeq: this.stepSeq,
      demandMode: 'gpu',
      gpuRequestChannelConnected: true,
      feedbackStatus: 'pending-readback',
      emittedDeviceEpoch: this.controller.getDeviceEpoch(),
      totalRawEmitted: 0,
      droppedByCapacity: 0,
      mainViewDemandedPages: 0,
      shadowViewDemandedPages: 0,
      shadowOnlyDemandedPages: 0,
      startedFetchesThisStep: 0,
      evictedPagesThisStep: 0,
      mainViewEvictionsThisStep: 0,
      shadowViewEvictionsThisStep: 0,
      queuedOrInFlightRequests: inFlightBefore,
      budgetDeferredMissingPages: 0,
      unmetGroupCount: this.currentUnmetGroupCount,
      readbackStallMs: 0,
      isRefinementComplete: false,
      ledger: this.computeOverBudgetLedger(),
    };
  }

  async stepAsync(
    views: readonly ClusterLodDualViewSpec[],
    currentHostFrameId = 0,
  ): Promise<EcsFullSceneDemandStepResult> {
    assertFiniteDualViews(views);
    this.stepSeq++;
    const inFlightBefore = this.harvestCompletedSamplesAndCleanHandles();

    if (this.demandMode === 'gpu' && !this.gpuRequestChannelConnected) {
      this.disconnectedSteps++;
      this.currentIsRefinementComplete = false;
      return {
        stepSeq: this.stepSeq,
        demandMode: 'gpu',
        gpuRequestChannelConnected: false,
        feedbackStatus: 'disconnected-negative-control',
        emittedDeviceEpoch: this.controller.getDeviceEpoch(),
        totalRawEmitted: 0,
        droppedByCapacity: 0,
        mainViewDemandedPages: 0,
        shadowViewDemandedPages: 0,
        shadowOnlyDemandedPages: 0,
        startedFetchesThisStep: 0,
        evictedPagesThisStep: 0,
        mainViewEvictionsThisStep: 0,
        shadowViewEvictionsThisStep: 0,
        queuedOrInFlightRequests: inFlightBefore,
        budgetDeferredMissingPages: 0,
        unmetGroupCount: this.currentUnmetGroupCount,
        readbackStallMs: 0,
        isRefinementComplete: false,
        ledger: this.computeOverBudgetLedger(),
      };
    }

    const { inputs, meshKeyByAssetIndex, entryEpochByAssetIndex, staticSignature } =
      this.buildInstanceDemandInputs();

    if (this.demandMode === 'gpu') {
      if (!this.device) {
        throw new Error('GPU demand mode requires a bound GPUDevice (no CPU fallback permitted)');
      }
      const capturedDevice = this.device;
      const capturedChannelEpoch = this.channelEpoch;
      const dispatchSeq = ++this.gpuDispatchSeq;
      const gpuOut = await this.dispatchGpuDualViewRequests(
        capturedDevice,
        views,
        inputs,
        staticSignature,
      );
      this.lastReadbackStallMs = gpuOut.readbackStallMs;
      this.totalReadbackStallMs += gpuOut.readbackStallMs;
      if (gpuOut.readbackStallMs > this.maxReadbackStallMs) {
        this.maxReadbackStallMs = gpuOut.readbackStallMs;
      }
      return this.validateAndClassifyGpuBatch({
        dispatchSeq,
        capturedChannelEpoch,
        capturedDevice,
        emittedEpoch: gpuOut.emittedEpoch,
        rawBatch: gpuOut.batch,
        meshKeyByAssetIndex,
        entryEpochByAssetIndex,
        inFlightBefore,
        currentHostFrameId,
        readbackStallMs: gpuOut.readbackStallMs,
      });
    }

    this.cpuEvaluationCount++;
    const batch = evaluateDualViewCpuStreamingPageRequests(
      views,
      inputs,
      this.maxGpuRequestRecords,
    );
    return this.consumeValidatedBatch({
      batch,
      feedbackStatus: 'cpu-evaluated',
      emittedEpoch: this.controller.getDeviceEpoch(),
      meshKeyByAssetIndex,
      inFlightBefore,
      currentHostFrameId,
      readbackStallMs: 0,
    });
  }

  getTelemetry(): EcsFullSceneDemandTelemetry {
    this.harvestCompletedSamplesAndCleanHandles();
    let transferFailures = 0;
    let decodeFailures = 0;
    let uploadFailures = 0;
    let retryAttempts = 0;
    let refetchesAfterEviction = 0;
    for (const asset of this.controller.listStreamedAssets()) {
      for (const p of asset.pages) {
        transferFailures += p.transferFailureCount;
        decodeFailures += p.decodeFailureCount;
        uploadFailures += p.uploadFailureCount;
        retryAttempts += p.transportRetryCount;
        refetchesAfterEviction += p.refetchAfterEvictionCount;
      }
    }
    let shadowOnlyEverResident = 0;
    for (const hist of this.history.values()) {
      if (hist.everResidentShadowOnly) shadowOnlyEverResident++;
    }
    const handover = this.controller.getHandoverAndBudgetDiagnostics();
    return {
      demandMode: this.demandMode,
      gpuRequestChannelConnected: this.gpuRequestChannelConnected,
      totalSteps: this.stepSeq,
      gpuDispatchCount: this.gpuDispatchCount,
      cpuEvaluationCount: this.cpuEvaluationCount,
      disconnectedNegativeControlSteps: this.disconnectedSteps,
      hiddenCpuFallbackRequestsWhileDisconnected: 0,
      validEmptyGpuBatches: this.validEmptyGpuBatches,
      validRequestGpuBatches: this.validRequestGpuBatches,
      overflowGpuBatches: this.overflowGpuBatches,
      overflowDroppedRecords: this.overflowDroppedRecords,
      lastOverflowRecoveryStep: this.lastOverflowRecoveryStep,
      staleDiscardedGpuBatches: this.staleDiscardedGpuBatches,
      staleAssetRecordsDiscarded: this.staleAssetRecordsDiscarded,
      totalFetchRequestsStarted: this.totalFetchRequestsStarted,
      peakQueuedOrInFlightRequests: this.peakQueuedOrInFlightRequests,
      totalTransferFailures: transferFailures,
      totalDecodeFailures: decodeFailures,
      totalUploadFailures: uploadFailures,
      totalRetryAttempts: retryAttempts,
      totalRefetchesAfterEviction: refetchesAfterEviction,
      totalEvictions: this.totalEvictions,
      mainViewEvictions: this.mainViewEvictions,
      shadowViewEvictions: this.shadowViewEvictions,
      shadowOnlyEvictions: this.shadowOnlyEvictions,
      mainViewRevisitRecoveries: this.mainViewRevisitRecoveries,
      shadowViewRevisitRecoveries: this.shadowViewRevisitRecoveries,
      shadowOnlyEverResidentPages: shadowOnlyEverResident,
      reclaimedVersionedMeshes: handover.totalReclaimedVersionedMeshes,
      reclaimedPhysicalSlots: handover.totalReclaimedPhysicalSlots,
      totalPageReadySamples: this.totalPageReadySamples,
      gpuBuffersCreated: this.gpuBuffersCreated,
      gpuBufferBytesCreated: this.gpuBufferBytesCreated,
      reusedGpuBufferDispatches: this.reusedGpuBufferDispatches,
      lastReadbackStallMs: this.lastReadbackStallMs,
      totalReadbackStallMs: this.totalReadbackStallMs,
      maxReadbackStallMs: this.maxReadbackStallMs,
      currentUnmetGroupCount: this.currentUnmetGroupCount,
      currentIsRefinementComplete: this.currentIsRefinementComplete,
      pageReadySamples: [...this.pageReadySamples],
      ledger: this.computeOverBudgetLedger(),
    };
  }
}

// ---------------------------------------------------------------------------
// Full-Scene Sequence First-Bad-Frame Auditor (Design L150: Wrong Material,
// Premature Fine Cut Missing Page, Missing Thin Contact Wire / Ordinary Line)
// ---------------------------------------------------------------------------

export type FullSceneBadSampleDefectKind =
  | 'inventory-validation-failed'
  | 'wrong-material-slot'
  | 'missing-page-premature-fine-cut'
  | 'missing-thin-line-object';

export interface FullSceneFrameAuditInput {
  readonly frameId: number;
  readonly inventory: SceneGeometryInventory;
  readonly expectedObjectKeys: readonly string[];
  readonly expectedMaterialBindings?: ReadonlyMap<string, readonly string[]> | undefined;
  readonly requiredVisibleOrdinaryObjectKeys?: readonly string[] | undefined;
  readonly streamedAssets?: readonly EcsClusterLodStreamedAssetDiagnostics[] | undefined;
  /** Optional explicit group-cut assertion `(assetKey -> activeExpandedGroupIds)` for cut validation. */
  readonly activeExpandedGroupIdsByAsset?: ReadonlyMap<string, readonly number[]> | undefined;
}

export interface FullSceneSequenceAuditResult {
  readonly ok: boolean;
  readonly checkedFrameCount: number;
  readonly firstBadFrameId: number | null;
  readonly firstDefectKind: FullSceneBadSampleDefectKind | null;
  readonly detail: string | null;
}

function checkSingleFrameForBadSample(
  input: FullSceneFrameAuditInput,
): { readonly kind: FullSceneBadSampleDefectKind; readonly detail: string } | null {
  const invCheck = validateSceneGeometryInventory(input.inventory, {
    expectedObjectKeys: input.expectedObjectKeys,
  });
  if (!invCheck.ok) {
    const missingReq = (input.requiredVisibleOrdinaryObjectKeys ?? []).find(
      (k) => !input.inventory.objects.some((o) => o.objectKey === k),
    );
    if (missingReq !== undefined) {
      return {
        kind: 'missing-thin-line-object',
        detail: `required thin-line/ordinary object ${missingReq} missing from frame ${input.frameId}`,
      };
    }
    return {
      kind: 'inventory-validation-failed',
      detail: invCheck.failures.map((f) => f.detail).join('; '),
    };
  }

  for (const reqKey of input.requiredVisibleOrdinaryObjectKeys ?? []) {
    const obj = input.inventory.objects.find((o) => o.objectKey === reqKey);
    if (!obj || obj.cost.submittedTriangles <= 0 || obj.drawRecords.length === 0) {
      return {
        kind: 'missing-thin-line-object',
        detail: `required thin-line/ordinary object ${reqKey} submitted 0 triangles on frame ${input.frameId}`,
      };
    }
  }

  if (input.expectedMaterialBindings) {
    for (const [objKey, expectedMatKeys] of input.expectedMaterialBindings) {
      const obj = input.inventory.objects.find((o) => o.objectKey === objKey);
      if (!obj || obj.drawRecords.length === 0) continue;
      const actual = obj.drawRecords.map((r) => `${r.materialSlot}:${r.materialId}`);
      if (
        actual.length !== expectedMatKeys.length ||
        actual.some((val, idx) => val !== expectedMatKeys[idx])
      ) {
        return {
          kind: 'wrong-material-slot',
          detail: `object ${objKey} material binding mismatch on frame ${input.frameId}: expected [${expectedMatKeys.join(',')}], got [${actual.join(',')}]`,
        };
      }
    }
  }

  return checkPageDependencies(input);
}

function checkPageDependencies(
  input: FullSceneFrameAuditInput,
): { readonly kind: FullSceneBadSampleDefectKind; readonly detail: string } | null {
  for (const asset of input.streamedAssets ?? []) {
    const usedSet = new Set<number>(asset.publishedUsedPageIds);
    const expandedIds = input.activeExpandedGroupIdsByAsset?.get(asset.assetKey);
    if (expandedIds) {
      for (const gid of expandedIds) {
        const reqPages = asset.groupRequiredPages[gid] ?? [];
        const missingPage = reqPages.find((pid) => !usedSet.has(pid));
        if (missingPage !== undefined) {
          return {
            kind: 'missing-page-premature-fine-cut',
            detail: `asset ${asset.assetKey} expanded group ${gid} on frame ${input.frameId} while required page ${missingPage} is not published`,
          };
        }
      }
    }
    const detailClusters = (asset.pageDirectory ?? []).reduce((acc, p) => acc + p.clusterCount, 0);
    const rootOnlyClusters = Math.max(0, asset.totalClusterCount - detailClusters);
    if (asset.publishedClusterCount > rootOnlyClusters && asset.publishedUsedPageIds.length === 0) {
      return {
        kind: 'missing-page-premature-fine-cut',
        detail: `asset ${asset.assetKey} published ${asset.publishedClusterCount} clusters (> root ${rootOnlyClusters}) with 0 published detail pages on frame ${input.frameId}`,
      };
    }
  }
  return null;
}

export function auditFullSceneFrameSequence(
  frames: readonly FullSceneFrameAuditInput[],
): FullSceneSequenceAuditResult {
  for (const frame of frames) {
    const defect = checkSingleFrameForBadSample(frame);
    if (defect !== null) {
      return {
        ok: false,
        checkedFrameCount: frames.length,
        firstBadFrameId: frame.frameId,
        firstDefectKind: defect.kind,
        detail: defect.detail,
      };
    }
  }
  return {
    ok: true,
    checkedFrameCount: frames.length,
    firstBadFrameId: null,
    firstDefectKind: null,
    detail: null,
  };
}

export {
  CLUSTER_LOD_VIEW_BIT_MAIN,
  CLUSTER_LOD_VIEW_BIT_SHADOW,
  type ClusterLodDualViewSpec,
} from '@forgeax/engine-shader/feature-cluster-lod';
