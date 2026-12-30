// ECS-integrated Cluster LOD Root Pack (`FXCR`) + Detail Page Directory (`FXCP`) streaming
// controller for VG07 S02–S04+. Enforces an explicit 4-stage lifecycle:
//   1. read (async page fetch with token-scoped cancellation, pre-allocation budget reservation, and bounded retry)
//   2. decode (async binary validation + directory checksum verification)
//   3. upload (residency slot assignment + real GPU queue fence, zero redundant unbound staging buffers)
//   4. publish-confirm (pre-submit confirmation gate -> atomic versioned mesh switch)
// Handover, budget, and recovery invariants (S03 + R8–R11):
//   - Pre-allocation budget reservation before fetch/upload + tight-budget zero-reader coarsening consistency;
//   - Contiguous completion watermark tracked strictly by monotonic submission sequence (skipped prepares safe)
//     with explicit faulted-epoch recovery on rejected completion fences;
//   - Drawn-subset reader tracking, idle-cache slot reclamation under fixed slot caps, explicit mesh unload,
//     and full `clear()` across controller + publisher + residency;
//   - Per-asset partial recovery isolation and automatic root retry with root-first post-recovery guarantee.

import {
  deriveVertexLayoutProjection,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import {
  type ClusterLodDetailPage,
  type ClusterLodDetailPageDirectoryEntry,
  type ClusterLodRootPack,
  decodeClusterLodDetailPage,
  decodeClusterLodRootPack,
} from '@forgeax/engine-pack';
import {
  buildAssetBridgeMeshInput,
  type ClusterLodReclaimedVersionedMeshEvent,
  type ClusterLodRetiredVersionedMeshRecord,
  type ClusterLodStreamingPublisherStats,
  ClusterLodStreamingScenePublisher,
  computeDetailPageReservationBytes,
  type KernelAssetApi,
  type KernelBridgeSubmeshMeta,
  type KernelError,
  type KernelSceneSource,
  type KernelStandardMeshInput,
  type Result,
} from '@forgeax/engine-render-kernel';
import {
  type ClusterLodPageResidencyState,
  type ClusterLodReclaimedSlotEvent,
  type ClusterLodStreamingResidencyDiagnostics,
  ClusterLodStreamingResidencyManager,
  type ClusterLodStreamingSlotRecord,
} from '@forgeax/engine-shader/feature-cluster-lod';
import { type AssetHandle, err, type MeshAsset, ok, type Submesh } from '@forgeax/engine-types';
import { buildKernelVerticesFromMeshAsset } from '../bridge/asset-bridge';

function buildMeshInput(key: string, asset: MeshAsset, uv: 'uv', split: boolean) {
  const packed = buildKernelVerticesFromMeshAsset(asset, uv, { includeSplitStreams: split });
  return buildAssetBridgeMeshInput(key, asset, packed, split).meshInput;
}

const STANDARD_CLUSTER_ATTRIBUTE_MASK = 15;
const MAX_FAULTED_EPOCH_OUT_OF_ORDER_BACKLOG = 8;

export type EcsClusterLodPageStage =
  | 'unloaded'
  | 'reading'
  | 'decoding'
  | 'decoded-pending-confirm'
  | 'confirmed-awaiting-gpu-upload'
  | 'uploading'
  | 'uploaded-pending-confirm'
  | 'confirmed-resident'
  | 'evicted';

export interface EcsClusterLodStreamingControllerOptions {
  readonly physicalSlotCount?: number | undefined;
  readonly rootBudgetBytes?: number | undefined;
  readonly gpuBudgetBytes?: number | undefined;
}

export interface EcsClusterLodPageFetchContext {
  readonly meshKey: number;
  readonly assetKey: string;
  readonly generation: number;
  readonly pageId: number;
  readonly entry: ClusterLodDetailPageDirectoryEntry;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export type EcsClusterLodPageFetcher = (
  context: EcsClusterLodPageFetchContext,
) => Promise<Uint8Array>;

export interface EcsClusterLodPageRequestOptions {
  readonly fetcher?: EcsClusterLodPageFetcher | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryDelayMs?: number | undefined;
}

export interface EcsClusterLodPageRequestHandle {
  readonly pageId: number;
  readonly requestToken?: number | undefined;
  readonly decoded: Promise<boolean>;
  readonly uploaded: Promise<boolean>;
  readonly confirmed: Promise<boolean>;
  cancel(): boolean;
}

export interface EcsClusterLodPageStatus {
  readonly pageId: number;
  readonly directoryEntry: ClusterLodDetailPageDirectoryEntry;
  readonly stage: EcsClusterLodPageStage;
  readonly residencyState: ClusterLodPageResidencyState;
  readonly physicalSlotId: number;
  readonly attemptCount: number;
  readonly transportRetryCount: number;
  readonly refetchAfterEvictionCount: number;
  readonly transferFailureCount: number;
  readonly decodeFailureCount: number;
  readonly uploadFailureCount: number;
  readonly cancelCount: number;
  readonly evictionCount: number;
  readonly downloadedBytes: number;
  readonly gpuSlotBufferBytes: number;
  readonly reservedBudgetBytes: number;
  readonly decodedAndReserved: boolean;
  readonly gpuWriteSubmitted: boolean;
  readonly gpuUploadCompleted: boolean;
  readonly publishConfirmHeld: boolean;
  readonly downloadDurationMs: number | null;
  readonly decodeDurationMs: number | null;
  readonly gpuUploadDurationMs: number | null;
  readonly publishedSnapshotGeneration: number | null;
  readonly publishedAtMs: number | null;
  readonly gpuUploadCompletedAtMs: number | null;
  readonly firstSubmittedFrameId: number | null;
  readonly firstSubmittedHostFrameId: number | null;
  readonly firstSubmittedAtMs: number | null;
  readonly firstGpuCompletedFrameId: number | null;
  readonly firstGpuCompletedHostFrameId: number | null;
  readonly firstGpuCompletedAtMs: number | null;
  readonly firstVisibleFrameId: number | null;
  readonly firstVisibleHostFrameId: number | null;
  readonly firstVisibleAtMs: number | null;
  readonly lastError?: string | undefined;
}

export interface EcsClusterLodFrozenAssetFrameBinding {
  readonly meshKey: number;
  readonly assetKey: string;
  readonly kernelMeshKey: string;
  readonly assetGeneration: number;
  readonly publishedGeneration: number;
  readonly usedPageIds: readonly number[];
  readonly usedPhysicalSlots: readonly { readonly pageId: number; readonly slotId: number }[];
  readonly vertexCount: number;
  readonly fallbackIndexCount: number;
  readonly clusterCount: number;
  readonly expandedGroupCount: number;
  readonly consumerTotalGpuBytes: number;
}

export interface EcsClusterLodSubmittedFrameReceipt {
  readonly frameId: number;
  readonly hostFrameId?: number | undefined;
  readonly prepareSeq: number;
  readonly deviceEpoch: number;
  readonly bindings: readonly EcsClusterLodFrozenAssetFrameBinding[];
}

export interface EcsClusterLodHandoverAndBudgetDiagnostics {
  readonly deviceEpoch: number;
  readonly streamingFrameSeq: number;
  readonly prepareFrameSeq: number;
  readonly highestSubmittedFrame: number;
  readonly completedFrameWatermark: number;
  readonly inFlightFrameIds: readonly number[];
  readonly outOfOrderCompletedFrameIds: readonly number[];
  readonly staleOrDuplicateCompletionCount: number;
  readonly failedCompletionCount: number;
  readonly lastCompletionError?: string | undefined;
  readonly awaitingPostRecoveryRootFrame: boolean;
  readonly firstRecoveredRootFrameId: number | null;
  readonly submittedFrameReceipts: readonly EcsClusterLodSubmittedFrameReceipt[];
  readonly retiringMeshes: readonly ClusterLodRetiredVersionedMeshRecord[];
  readonly reclaimedMeshHistory: readonly ClusterLodReclaimedVersionedMeshEvent[];
  readonly totalReclaimedVersionedMeshes: number;
  readonly physicalSlots: readonly ClusterLodStreamingSlotRecord[];
  readonly reclaimedSlotHistory: readonly ClusterLodReclaimedSlotEvent[];
  readonly totalReclaimedPhysicalSlots: number;
  readonly residencyDiagnostics: ClusterLodStreamingResidencyDiagnostics;
  readonly publisherStats: ClusterLodStreamingPublisherStats;
}

export interface EcsClusterLodStreamedAssetDiagnostics {
  readonly entryEpoch: number;
  readonly meshKey: number;
  readonly assetKey: string;
  readonly activeKernelMeshKey: string | undefined;
  readonly activelyDrawn: boolean;
  readonly rootGeneration: number;
  readonly publishedGeneration: number;
  readonly rootPackByteLength: number;
  readonly totalDownloadedSourceBytes: number;
  readonly activePublishedGeometryBytes: number;
  readonly activeConsumerMeshBytes: number;
  readonly activeConsumerClusterTableBytes: number;
  readonly activeConsumerTotalGpuBytes: number;
  readonly activeGpuPageSlotBytes: number;
  readonly transientUploadStagingBytes: number;
  readonly reservedPageBudgetBytes: number;
  readonly retiringMeshCount: number;
  readonly retiringMeshBytes: number;
  readonly retiringConsumerTotalGpuBytes: number;
  readonly inFlightStagingBytes: number;
  readonly peakPublisherBytes: number;
  readonly peakSimultaneousConsumerGpuBytes: number;
  readonly completedFrameWatermark: number;
  readonly inFlightReaderFrames: readonly number[];
  readonly lastReaderFrame: number;
  readonly residentPageIds: readonly number[];
  readonly publishedUsedPageIds: readonly number[];
  readonly expandedGroupCount: number;
  readonly totalGroupCount: number;
  readonly publishedClusterCount: number;
  readonly totalClusterCount: number;
  readonly pageDirectory: readonly ClusterLodDetailPageDirectoryEntry[];
  readonly groupRequiredPages: readonly (readonly number[])[];
  readonly pages: readonly EcsClusterLodPageStatus[];
  readonly lastPublishError?: string | undefined;
}

interface PageRequestExecution {
  readonly deviceEpoch: number;
  readonly entryEpoch: number;
  readonly generation: number;
  readonly requestToken: number;
  readonly pageId: number;
  abort: AbortController | undefined;
  uploadToken: number;
  reservedBudgetBytes: number;
  decodedSettled: boolean;
  settled: boolean;
  uploadedSettled: boolean;
  readonly decodedPromise: Promise<boolean>;
  readonly uploadedPromise: Promise<boolean>;
  readonly confirmedPromise: Promise<boolean>;
  resolveDecoded(ok: boolean): void;
  resolveUploaded(ok: boolean): void;
  resolveConfirmed(ok: boolean): void;
}

interface MutablePageRecord {
  readonly pageId: number;
  readonly directoryEntry: ClusterLodDetailPageDirectoryEntry;
  stage: EcsClusterLodPageStage;
  attemptCount: number;
  transportRetryCount: number;
  refetchAfterEvictionCount: number;
  transferFailureCount: number;
  decodeFailureCount: number;
  uploadFailureCount: number;
  cancelCount: number;
  evictionCount: number;
  downloadedBytes: number;
  reservedBudgetBytes: number;
  decodedAndReserved: boolean;
  gpuWriteSubmitted: boolean;
  gpuWriteSubmittedAtMs: number | null;
  gpuUploadCompleted: boolean;
  publishConfirmHeld: boolean;
  downloadDurationMs: number | null;
  decodeDurationMs: number | null;
  gpuUploadDurationMs: number | null;
  publishedSnapshotGeneration: number | null;
  publishedAtMs: number | null;
  gpuUploadCompletedAtMs: number | null;
  firstSubmittedFrameId: number | null;
  firstSubmittedHostFrameId: number | null;
  firstSubmittedAtMs: number | null;
  firstGpuCompletedFrameId: number | null;
  firstGpuCompletedHostFrameId: number | null;
  firstGpuCompletedAtMs: number | null;
  firstVisibleFrameId: number | null;
  firstVisibleHostFrameId: number | null;
  firstVisibleAtMs: number | null;
  nextRequestToken: number;
  activeRequest: PageRequestExecution | undefined;
  pendingGpuUploadWaiters: PageRequestExecution[];
  lastError: string | undefined;
}

interface StreamedMeshEntry {
  readonly entryEpoch: number;
  readonly meshKey: number;
  readonly assetKey: string;
  readonly rootPack: ClusterLodRootPack;
  readonly rootPackByteLength: number;
  readonly baseAssetTemplate: MeshAsset;
  activeKernelMeshKey: string | undefined;
  lastPublishedGeneration: number;
  lastPublishError: string | undefined;
  readonly publishedPageSlotMap: Map<number, number>;
  fetcher: EcsClusterLodPageFetcher | undefined;
  readonly pages: Map<number, MutablePageRecord>;
}

export interface AdmittedStreamedRootMeshResult {
  readonly activeKernelMeshKey: string;
  readonly syntheticRootAsset: MeshAsset;
  readonly rootMeshInput: KernelStandardMeshInput;
}

function toNumericMeshKey(meshHandleOrKey: AssetHandle<'mesh'> | number): number {
  return Number(meshHandleOrKey);
}

function abortableSleepMs(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function nowMonotonicMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function createPageRequestExecution(args: {
  readonly deviceEpoch: number;
  readonly entryEpoch: number;
  readonly generation: number;
  readonly requestToken: number;
  readonly pageId: number;
  readonly reservedBudgetBytes: number;
}): PageRequestExecution {
  let resolveDecoded!: (ok: boolean) => void;
  let resolveUploaded!: (ok: boolean) => void;
  let resolveConfirmed!: (ok: boolean) => void;
  const decodedPromise = new Promise<boolean>((r) => {
    resolveDecoded = r;
  });
  const uploadedPromise = new Promise<boolean>((r) => {
    resolveUploaded = r;
  });
  const confirmedPromise = new Promise<boolean>((r) => {
    resolveConfirmed = r;
  });
  return {
    deviceEpoch: args.deviceEpoch,
    entryEpoch: args.entryEpoch,
    generation: args.generation,
    requestToken: args.requestToken,
    pageId: args.pageId,
    abort: new AbortController(),
    uploadToken: 0,
    reservedBudgetBytes: args.reservedBudgetBytes,
    decodedSettled: false,
    settled: false,
    uploadedSettled: false,
    decodedPromise,
    uploadedPromise,
    confirmedPromise,
    resolveDecoded,
    resolveUploaded,
    resolveConfirmed,
  };
}

function resolveClusterVertexProjection(template: MeshAsset, expectedStrideBytes?: number) {
  const templateProj = deriveVertexLayoutProjection(template.attributes);
  if (expectedStrideBytes === undefined || templateProj.arrayStride === expectedStrideBytes) {
    return templateProj;
  }
  for (const mask of [
    STANDARD_CLUSTER_ATTRIBUTE_MASK,
    STANDARD_CLUSTER_ATTRIBUTE_MASK | (1 << 13),
  ]) {
    const candidate = deriveVertexLayoutProjectionFromMask(mask);
    if (candidate.ok && candidate.value.arrayStride === expectedStrideBytes) {
      return candidate.value;
    }
  }
  throw new Error(
    `Failed to derive Cluster LOD vertex projection for stride ${expectedStrideBytes}B (template stride ${templateProj.arrayStride}B)`,
  );
}

function buildSyntheticClusterMeshAsset(
  template: MeshAsset,
  verticesF32: Float32Array,
  indicesU32: Uint32Array,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  explicitSubmeshes?: readonly {
    readonly indexOffset: number;
    readonly indexCount: number;
    readonly materialSlot?: number;
  }[],
  expectedStrideBytes?: number,
): MeshAsset {
  const proj = resolveClusterVertexProjection(template, expectedStrideBytes);
  const vertexCount = Math.floor((verticesF32.byteLength ?? 0) / proj.arrayStride);
  const submeshes: Submesh[] =
    explicitSubmeshes !== undefined && explicitSubmeshes.length >= 1
      ? explicitSubmeshes.map((s, idx) => ({
          indexOffset: s.indexOffset,
          indexCount: s.indexCount,
          vertexCount,
          materialSlot: s.materialSlot ?? template.submeshes[idx]?.materialSlot ?? idx,
          topology: 'triangle-list' as const,
        }))
      : [
          {
            indexOffset: 0,
            indexCount: indicesU32.length,
            vertexCount,
            materialSlot: template.submeshes[0]?.materialSlot ?? 0,
            topology: 'triangle-list',
          },
        ];
  const { clusterLod: _dropCl, clusterLodRootPack: _dropRoot, ...restTemplate } = template;
  return {
    ...restTemplate,
    attributeStorage: 'interleaved',
    vertices: verticesF32,
    indices: indicesU32,
    attributes: meshAttributeLayout(proj),
    aabb: Float32Array.of(
      boundsMin[0],
      boundsMin[1],
      boundsMin[2],
      boundsMax[0],
      boundsMax[1],
      boundsMax[2],
    ),
    submeshes,
  };
}

function verifyDecodedDetailPage(
  rawBytes: Uint8Array,
  entry: ClusterLodDetailPageDirectoryEntry,
  expectedGeneration: number,
):
  | { readonly ok: true; readonly page: ClusterLodDetailPage }
  | { readonly ok: false; readonly error: string } {
  if (rawBytes.byteLength !== entry.byteLength) {
    return {
      ok: false,
      error: `page-length-mismatch:${rawBytes.byteLength}!=${entry.byteLength}`,
    };
  }
  const decoded = decodeClusterLodDetailPage(rawBytes);
  if (!decoded.ok) {
    return { ok: false, error: `${decoded.error.code}:${decoded.error.message}` };
  }
  const page = decoded.value;
  if (page.pageId !== entry.pageId) {
    return { ok: false, error: `page-id-mismatch:${page.pageId}!=${entry.pageId}` };
  }
  if (page.generation !== expectedGeneration) {
    return {
      ok: false,
      error: `page-generation-mismatch:${page.generation}!=${expectedGeneration}`,
    };
  }
  if (page.checksum >>> 0 !== entry.checksum >>> 0) {
    return {
      ok: false,
      error: `directory-checksum-mismatch:${page.checksum >>> 0}!=${entry.checksum >>> 0}`,
    };
  }
  return { ok: true, page };
}

export class EcsClusterLodStreamingController {
  private readonly residency: ClusterLodStreamingResidencyManager;
  private readonly publisher: ClusterLodStreamingScenePublisher;
  private readonly entriesByMeshKey = new Map<number, StreamedMeshEntry>();
  private readonly registeredFetchersByMeshKey = new Map<number, EcsClusterLodPageFetcher>();
  private readonly entriesByAssetKey = new Map<string, StreamedMeshEntry>();
  private readonly pendingRepublishKeys = new Set<number>();
  private readonly inFlightFrameReceipts = new Map<number, EcsClusterLodSubmittedFrameReceipt>();
  private readonly outOfOrderCompletedFrames = new Set<number>();
  private readonly submittedReceiptHistory: EcsClusterLodSubmittedFrameReceipt[] = [];
  private gpuOnSubmittedWorkDone: (() => Promise<void>) | undefined;
  private activeMeshUsePredicate: ((meshKey: number) => boolean) | undefined;
  private frameCompletionInterceptor:
    | ((frameId: number, deviceEpoch: number, defaultWait: () => Promise<void>) => Promise<void>)
    | undefined;
  private useSplitStreams = true;
  private prepareFrameSeq = 0;
  private highestSubmittedFrame = 0;
  private completedFrameWatermark = 0;
  private staleOrDuplicateCompletionCount = 0;
  private failedCompletionCount = 0;
  private lastCompletionError: string | undefined;
  private faultedEpochPendingDrain: number | null = null;
  private deviceEpoch = 1;
  private nextEntryEpoch = 1;
  private awaitingPostRecoveryRootFrame = false;
  private firstRecoveredRootFrameId: number | null = null;
  private activeTemplateForEnsure: MeshAsset | undefined;
  private activeVertexStrideForEnsure: number | undefined;

  constructor(
    private readonly source: KernelSceneSource,
    options?: EcsClusterLodStreamingControllerOptions,
  ) {
    this.residency = new ClusterLodStreamingResidencyManager({
      physicalSlotCount: options?.physicalSlotCount ?? 256,
      ...(options?.rootBudgetBytes !== undefined
        ? { rootBudgetBytes: options.rootBudgetBytes }
        : {}),
    });
    this.publisher = new ClusterLodStreamingScenePublisher(
      {
        ensureMesh: (input) => this.ensurePublishedVersionedMesh(input),
        removeMesh: (key) => {
          this.source.unregisterMeshClusterLod(key);
          this.source.removeMesh(key);
        },
        registerMeshClusterLod: (key, tables) => {
          const res = this.source.registerMeshClusterLod(key, tables);
          if (res.ok) return { ok: true };
          return {
            ok: false,
            reason: String(res.reason ?? 'register-failed'),
            detail: res.detail ?? 'registerMeshClusterLod failed',
          };
        },
      },
      {
        onSubmittedWorkDone: () =>
          this.gpuOnSubmittedWorkDone !== undefined
            ? this.gpuOnSubmittedWorkDone()
            : Promise.resolve(),
      },
      this.residency,
      {
        gpuBudgetBytes: options?.gpuBudgetBytes,
        useSplitStreams: true,
      },
    );
    this.publisher.setOnSnapshotGpuWrittenCallback((snapshot, meshKey, writeStartedAtMs) => {
      this.onSnapshotGpuBuffersWritten(snapshot, meshKey, writeStartedAtMs);
    });
  }

  bindGpuDevice(gpu: {
    readonly assets?: KernelAssetApi | undefined;
    readonly onSubmittedWorkDone: () => Promise<void>;
  }): void {
    this.gpuOnSubmittedWorkDone = gpu.onSubmittedWorkDone;
  }

  setActiveMeshUsePredicate(predicate: ((meshKey: number) => boolean) | undefined): void {
    this.activeMeshUsePredicate = predicate;
  }

  setFrameCompletionInterceptor(
    interceptor:
      | ((frameId: number, deviceEpoch: number, defaultWait: () => Promise<void>) => Promise<void>)
      | undefined,
  ): void {
    this.frameCompletionInterceptor = interceptor;
  }

  setActivePhysicalSlotLimit(limit: number | undefined): void {
    this.residency.setActivePhysicalSlotLimit(limit);
  }

  setGpuBudgetBytes(budgetBytes: number | undefined): void {
    this.publisher.setGpuBudgetBytes(budgetBytes);
  }

  getGpuBudgetBytes(): number {
    return this.publisher.getGpuBudgetBytes();
  }

  getDeviceEpoch(): number {
    return this.deviceEpoch;
  }

  get hasStreamedAssets(): boolean {
    return this.entriesByMeshKey.size > 0;
  }

  resolveActiveMeshKey(meshKey: number): string | undefined {
    return this.entriesByMeshKey.get(meshKey)?.activeKernelMeshKey;
  }

  private readonly sectionsBySnapshot = new WeakMap<object, readonly KernelBridgeSubmeshMeta[]>();

  getActiveSubmeshMeta(meshKey: number): readonly KernelBridgeSubmeshMeta[] | undefined {
    const entry = this.entriesByMeshKey.get(meshKey);
    if (!entry) return undefined;
    const snap = this.publisher.getActiveSnapshot(entry.assetKey);
    if (!snap) return undefined;
    const cached = this.sectionsBySnapshot.get(snap);
    if (cached) return cached;
    const sections: KernelBridgeSubmeshMeta[] = [];
    const fallback = snap.tables.fallbackSubmeshes;
    for (let i = 0; i < Math.max(1, fallback?.length ?? 0); i++) {
      const part = fallback?.[i];
      const firstIndex = part?.firstIndex ?? 0;
      const indexCount = part?.indexCount ?? snap.tables.fallbackIndices.length;
      const materialSlot =
        part?.materialSlot ??
        (part ? undefined : snap.tables.materialSlots?.[0]) ??
        entry.baseAssetTemplate.submeshes[i]?.materialSlot ??
        i;
      sections.push({
        indexed: true,
        firstIndex,
        firstElement: firstIndex,
        indexCount,
        elementCount: indexCount,
        materialSlot,
        materialSlotIndex: materialSlot,
      });
    }
    this.sectionsBySnapshot.set(snap, sections);
    return sections;
  }

  peekPendingRepublishMeshKeys(): ReadonlySet<number> {
    return this.pendingRepublishKeys;
  }

  private flushPublisherRestoredRebinds(): void {
    for (const restoredAssetKey of this.publisher.consumeRestoredRebindAssets()) {
      const restoredEntry = this.entriesByAssetKey.get(restoredAssetKey);
      if (restoredEntry !== undefined) {
        this.pendingRepublishKeys.add(restoredEntry.meshKey);
      }
    }
  }

  private isEntryActivelyDrawn(entry: StreamedMeshEntry): boolean {
    if (entry.activeKernelMeshKey === undefined) return false;
    return this.activeMeshUsePredicate === undefined || this.activeMeshUsePredicate(entry.meshKey);
  }

  private syncReservedBudgetToPublisher(): void {
    let total = 0;
    const byAsset = new Map<string, number>();
    for (const entry of this.entriesByMeshKey.values()) {
      const activePages = this.publisher.getActiveSnapshot(entry.assetKey)?.activeDetailPages ?? [];
      let assetReserved = 0;
      for (const rec of entry.pages.values()) {
        if (rec.reservedBudgetBytes > 0 && !activePages.includes(rec.pageId)) {
          assetReserved += rec.reservedBudgetBytes;
        }
      }
      if (assetReserved > 0) {
        total += assetReserved;
        byAsset.set(entry.assetKey, assetReserved);
      }
    }
    this.publisher.setReservedPageBudgetBytes(total, byAsset);
  }

  private releasePageBudgetReservation(rec: MutablePageRecord, req?: PageRequestExecution): void {
    if (req !== undefined) {
      if (rec.activeRequest === req || rec.activeRequest === undefined) {
        rec.reservedBudgetBytes = 0;
      }
      req.reservedBudgetBytes = 0;
    } else {
      rec.reservedBudgetBytes = 0;
    }
    this.syncReservedBudgetToPublisher();
  }

  private isCurrentRequestOwner(
    entry: StreamedMeshEntry,
    rec: MutablePageRecord,
    req: PageRequestExecution,
  ): boolean {
    return (
      !req.settled &&
      this.deviceEpoch === req.deviceEpoch &&
      this.entriesByMeshKey.get(entry.meshKey) === entry &&
      entry.entryEpoch === req.entryEpoch &&
      entry.rootPack.generation === req.generation &&
      rec.activeRequest === req
    );
  }

  private settlePageDecoded(req: PageRequestExecution, decodedOk: boolean): void {
    if (!req.decodedSettled) {
      req.decodedSettled = true;
      req.resolveDecoded(decodedOk);
    }
  }

  private settlePageUploaded(req: PageRequestExecution, uploadedOk: boolean): void {
    if (!req.uploadedSettled) {
      req.uploadedSettled = true;
      req.resolveUploaded(uploadedOk);
    }
  }

  private settlePageConfirmed(req: PageRequestExecution, confirmedOk: boolean): void {
    if (!req.settled) {
      req.settled = true;
      req.abort?.abort();
      req.abort = undefined;
      req.resolveConfirmed(confirmedOk);
    }
  }

  private settlePageRequest(
    req: PageRequestExecution,
    uploadedOk: boolean,
    confirmedOk: boolean,
    decodedOk = uploadedOk || confirmedOk,
  ): void {
    this.settlePageDecoded(req, decodedOk);
    this.settlePageUploaded(req, uploadedOk);
    this.settlePageConfirmed(req, confirmedOk);
  }

  private drainPageUploadWaiters(rec: MutablePageRecord, uploadedOk: boolean): void {
    if (rec.pendingGpuUploadWaiters.length === 0) return;
    const waiters = rec.pendingGpuUploadWaiters.splice(0);
    for (const w of waiters) {
      this.settlePageUploaded(w, uploadedOk);
    }
  }

  private abortAndCleanupRequest(
    entry: StreamedMeshEntry,
    rec: MutablePageRecord,
    req: PageRequestExecution,
  ): void {
    if (rec.activeRequest === req) {
      rec.activeRequest = undefined;
    }
    const uploadTok = req.uploadToken;
    req.uploadToken = 0;
    req.abort?.abort();
    req.abort = undefined;
    this.releasePageBudgetReservation(rec, req);
    const isLiveEntry =
      this.entriesByMeshKey.get(entry.meshKey) === entry &&
      entry.entryEpoch === req.entryEpoch &&
      this.deviceEpoch === req.deviceEpoch;
    if (isLiveEntry) {
      if (uploadTok > 0) {
        this.residency.markPageUploadFailed(entry.assetKey, req.generation, rec.pageId, uploadTok);
      } else if (this.residency.getPageState(entry.assetKey, rec.pageId) === 'fetching') {
        this.residency.markPageFetchFailed(entry.assetKey, req.generation, rec.pageId);
      }
    }
    this.settlePageRequest(req, false, false);
  }

  private ensurePublishedVersionedMesh(input: {
    readonly key: string;
    readonly vertices: Float32Array;
    readonly indices: Uint32Array;
    readonly submeshes?: readonly {
      readonly indexOffset: number;
      readonly indexCount: number;
      readonly materialSlot?: number;
    }[];
    readonly boundsMin?: readonly [number, number, number];
    readonly boundsMax?: readonly [number, number, number];
  }): Result<unknown, KernelError> {
    const assetKey = input.key.split('@g')[0] ?? '';
    const entry = this.entriesByAssetKey.get(assetKey);
    const template = this.activeTemplateForEnsure ?? entry?.baseAssetTemplate;
    if (template === undefined) {
      return this.source.ensureMesh(input);
    }
    const expectedStride = this.activeVertexStrideForEnsure ?? entry?.rootPack.vertexStrideBytes;
    const synthetic = buildSyntheticClusterMeshAsset(
      template,
      input.vertices,
      input.indices,
      input.boundsMin ?? [-1, -1, -1],
      input.boundsMax ?? [1, 1, 1],
      input.submeshes,
      expectedStride,
    );
    const meshInput = buildMeshInput(input.key, synthetic, 'uv', this.useSplitStreams);
    return this.source.ensureMesh(meshInput);
  }

  admitMeshRootPack(
    meshKey: number,
    rootPackBytes: Uint8Array,
    baseAsset: MeshAsset,
    useSplitStreams: boolean,
  ): AdmittedStreamedRootMeshResult | undefined {
    this.useSplitStreams = useSplitStreams;
    this.publisher.setUseSplitStreams(useSplitStreams);
    const decodedRes = decodeClusterLodRootPack(rootPackBytes);
    if (!decodedRes.ok) return undefined;
    const rootPack = decodedRes.value;
    const assetKey = `clstream:${meshKey}`;

    const prev = this.entriesByMeshKey.get(meshKey);
    this.activeTemplateForEnsure = baseAsset;
    this.activeVertexStrideForEnsure = rootPack.vertexStrideBytes;
    const pubRes = this.publisher.admitAndPublishRootPack(assetKey, rootPack);
    this.activeTemplateForEnsure = undefined;
    this.activeVertexStrideForEnsure = undefined;
    if (!pubRes.ok) {
      this.flushPublisherRestoredRebinds();
      return undefined;
    }

    if (prev !== undefined) {
      this.retireEntryRequests(prev);
      this.entriesByMeshKey.delete(meshKey);
      this.entriesByAssetKey.delete(prev.assetKey);
    }

    const pages = new Map<number, MutablePageRecord>();
    for (const dirEntry of rootPack.pageDirectory) {
      pages.set(dirEntry.pageId, {
        pageId: dirEntry.pageId,
        directoryEntry: dirEntry,
        stage: 'unloaded',
        attemptCount: 0,
        transportRetryCount: 0,
        refetchAfterEvictionCount: 0,
        transferFailureCount: 0,
        decodeFailureCount: 0,
        uploadFailureCount: 0,
        cancelCount: 0,
        evictionCount: 0,
        downloadedBytes: 0,
        reservedBudgetBytes: 0,
        decodedAndReserved: false,
        gpuWriteSubmitted: false,
        gpuWriteSubmittedAtMs: null,
        gpuUploadCompleted: false,
        publishConfirmHeld: false,
        downloadDurationMs: null,
        decodeDurationMs: null,
        gpuUploadDurationMs: null,
        publishedSnapshotGeneration: null,
        publishedAtMs: null,
        gpuUploadCompletedAtMs: null,
        firstSubmittedFrameId: null,
        firstSubmittedHostFrameId: null,
        firstSubmittedAtMs: null,
        firstGpuCompletedFrameId: null,
        firstGpuCompletedHostFrameId: null,
        firstGpuCompletedAtMs: null,
        firstVisibleFrameId: null,
        firstVisibleHostFrameId: null,
        firstVisibleAtMs: null,
        nextRequestToken: 0,
        activeRequest: undefined,
        pendingGpuUploadWaiters: [],
        lastError: undefined,
      });
    }

    const entry: StreamedMeshEntry = {
      entryEpoch: ++this.nextEntryEpoch,
      meshKey,
      assetKey,
      rootPack,
      rootPackByteLength: rootPackBytes.byteLength,
      baseAssetTemplate: baseAsset,
      activeKernelMeshKey: pubRes.value.meshKey,
      lastPublishedGeneration: pubRes.value.snapshot.publishedGeneration,
      lastPublishError: undefined,
      publishedPageSlotMap: new Map(),
      fetcher: prev?.fetcher ?? this.registeredFetchersByMeshKey.get(meshKey),
      pages,
    };
    this.entriesByMeshKey.set(meshKey, entry);
    this.entriesByAssetKey.set(assetKey, entry);
    this.syncReservedBudgetToPublisher();

    const snap = pubRes.value.snapshot;
    const vertsF32 = new Float32Array(
      snap.vertexBytes.buffer.slice(
        snap.vertexBytes.byteOffset,
        snap.vertexBytes.byteOffset + snap.vertexBytes.byteLength,
      ),
    );
    const rootSubmeshes = snap.tables.fallbackSubmeshes?.map((s) => ({
      indexOffset: s.firstIndex,
      indexCount: s.indexCount,
      materialSlot: s.materialSlot,
    }));
    const syntheticRootAsset = buildSyntheticClusterMeshAsset(
      baseAsset,
      vertsF32,
      snap.tables.fallbackIndices,
      snap.tables.boundsMin ?? rootPack.boundsMin,
      snap.tables.boundsMax ?? rootPack.boundsMax,
      rootSubmeshes,
      rootPack.vertexStrideBytes,
    );
    const rootMeshInput = buildMeshInput(
      pubRes.value.meshKey,
      syntheticRootAsset,
      'uv',
      useSplitStreams,
    );
    return {
      activeKernelMeshKey: pubRes.value.meshKey,
      syntheticRootAsset,
      rootMeshInput,
    };
  }

  unloadMesh(meshHandleOrKey: AssetHandle<'mesh'> | number): boolean {
    const meshKey = toNumericMeshKey(meshHandleOrKey);
    const entry = this.entriesByMeshKey.get(meshKey);
    this.registeredFetchersByMeshKey.delete(meshKey);
    this.pendingRepublishKeys.delete(meshKey);
    if (entry === undefined) return false;
    this.retireEntryRequests(entry);
    this.entriesByMeshKey.delete(meshKey);
    this.entriesByAssetKey.delete(entry.assetKey);
    this.publisher.removeAsset(entry.assetKey);
    this.syncReservedBudgetToPublisher();
    return true;
  }

  registerPageFetcher(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
    fetcher: EcsClusterLodPageFetcher,
  ): void {
    const key = toNumericMeshKey(meshHandleOrKey);
    this.registeredFetchersByMeshKey.set(key, fetcher);
    const entry = this.entriesByMeshKey.get(key);
    if (entry !== undefined) entry.fetcher = fetcher;
  }

  setHoldPublishConfirmation(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
    pageId: number,
    hold: boolean,
  ): void {
    const rec = this.entriesByMeshKey.get(toNumericMeshKey(meshHandleOrKey))?.pages.get(pageId);
    if (rec === undefined) return;
    rec.publishConfirmHeld = hold;
    if (
      !hold &&
      (rec.stage === 'decoded-pending-confirm' || rec.stage === 'uploaded-pending-confirm')
    ) {
      this.confirmPagePublish(meshHandleOrKey, pageId);
    }
  }

  confirmPagePublish(meshHandleOrKey: AssetHandle<'mesh'> | number, pageId: number): boolean {
    const entry = this.entriesByMeshKey.get(toNumericMeshKey(meshHandleOrKey));
    const rec = entry?.pages.get(pageId);
    if (entry === undefined || rec === undefined) return false;
    rec.publishConfirmHeld = false;
    if (this.residency.getPageState(entry.assetKey, pageId) === 'resident') {
      rec.stage = rec.gpuUploadCompleted ? 'confirmed-resident' : 'confirmed-awaiting-gpu-upload';
      if (rec.activeRequest !== undefined) {
        const req = rec.activeRequest;
        rec.activeRequest = undefined;
        this.settlePageDecoded(req, true);
        this.settlePageConfirmed(req, true);
        if (rec.gpuUploadCompleted) {
          this.settlePageUploaded(req, true);
        } else {
          rec.pendingGpuUploadWaiters.push(req);
        }
      }
      return true;
    }
    const req = rec.activeRequest;
    if (
      req === undefined ||
      !this.isCurrentRequestOwner(entry, rec, req) ||
      (rec.stage !== 'decoded-pending-confirm' && rec.stage !== 'uploaded-pending-confirm') ||
      req.uploadToken === 0
    ) {
      return false;
    }
    const uploadTok = req.uploadToken;
    req.uploadToken = 0;
    rec.activeRequest = undefined;
    const okVis = this.residency.markPageUploadVisible(
      entry.assetKey,
      req.generation,
      pageId,
      uploadTok,
    );
    if (okVis) {
      rec.stage = rec.gpuUploadCompleted ? 'confirmed-resident' : 'confirmed-awaiting-gpu-upload';
      this.settlePageDecoded(req, true);
      this.settlePageConfirmed(req, true);
      if (rec.gpuUploadCompleted) {
        this.settlePageUploaded(req, true);
      } else {
        rec.pendingGpuUploadWaiters.push(req);
      }
      return true;
    }
    rec.stage = 'unloaded';
    rec.decodedAndReserved = false;
    this.releasePageBudgetReservation(rec, req);
    this.settlePageRequest(req, false, false);
    return false;
  }

  cancelPageRequest(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
    pageId: number,
    expectedRequestToken?: number,
  ): boolean {
    const entry = this.entriesByMeshKey.get(toNumericMeshKey(meshHandleOrKey));
    const rec = entry?.pages.get(pageId);
    const req = rec?.activeRequest;
    if (
      entry === undefined ||
      rec === undefined ||
      req === undefined ||
      !this.isCurrentRequestOwner(entry, rec, req)
    ) {
      return false;
    }
    if (expectedRequestToken !== undefined && req.requestToken !== expectedRequestToken) {
      return false;
    }
    rec.cancelCount += 1;
    rec.stage = 'unloaded';
    rec.lastError = 'cancelled';
    this.abortAndCleanupRequest(entry, rec, req);
    return true;
  }

  requestPage(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
    pageId: number,
    options?: EcsClusterLodPageRequestOptions,
  ): EcsClusterLodPageRequestHandle {
    const meshKey = toNumericMeshKey(meshHandleOrKey);
    const entry = this.entriesByMeshKey.get(meshKey);
    const rec = entry?.pages.get(pageId);
    if (entry === undefined || rec === undefined) {
      return {
        pageId,
        decoded: Promise.resolve(false),
        uploaded: Promise.resolve(false),
        confirmed: Promise.resolve(false),
        cancel: () => false,
      };
    }
    if (this.residency.getPageState(entry.assetKey, pageId) === 'resident') {
      if (rec.gpuUploadCompleted) {
        return {
          pageId,
          decoded: Promise.resolve(true),
          uploaded: Promise.resolve(true),
          confirmed: Promise.resolve(true),
          cancel: () => false,
        };
      }
      const waiter = createPageRequestExecution({
        deviceEpoch: this.deviceEpoch,
        entryEpoch: entry.entryEpoch,
        generation: entry.rootPack.generation,
        requestToken: ++rec.nextRequestToken,
        pageId,
        reservedBudgetBytes: 0,
      });
      this.settlePageDecoded(waiter, true);
      this.settlePageConfirmed(waiter, true);
      rec.pendingGpuUploadWaiters.push(waiter);
      return {
        pageId,
        requestToken: waiter.requestToken,
        decoded: waiter.decodedPromise,
        uploaded: waiter.uploadedPromise,
        confirmed: waiter.confirmedPromise,
        cancel: () => false,
      };
    }
    const existing = rec.activeRequest;
    if (existing !== undefined && this.isCurrentRequestOwner(entry, rec, existing)) {
      return {
        pageId,
        requestToken: existing.requestToken,
        decoded: existing.decodedPromise,
        uploaded: existing.uploadedPromise,
        confirmed: existing.confirmedPromise,
        cancel: () => this.cancelPageRequest(meshKey, pageId, existing.requestToken),
      };
    }

    const fetcher = options?.fetcher ?? entry.fetcher;
    if (fetcher === undefined) {
      rec.lastError = 'missing-page-fetcher';
      return {
        pageId,
        decoded: Promise.resolve(false),
        uploaded: Promise.resolve(false),
        confirmed: Promise.resolve(false),
        cancel: () => false,
      };
    }

    const reserveBytes = computeDetailPageReservationBytes(
      rec.directoryEntry,
      entry.rootPack.vertexStrideBytes,
      this.useSplitStreams,
    );
    this.syncReservedBudgetToPublisher();
    if (!this.publisher.canReservePageBudget(reserveBytes)) {
      rec.uploadFailureCount += 1;
      rec.stage = 'unloaded';
      rec.lastError = 'gpu-budget-exceeded';
      return {
        pageId,
        decoded: Promise.resolve(false),
        uploaded: Promise.resolve(false),
        confirmed: Promise.resolve(false),
        cancel: () => false,
      };
    }

    const req = createPageRequestExecution({
      deviceEpoch: this.deviceEpoch,
      entryEpoch: entry.entryEpoch,
      generation: entry.rootPack.generation,
      requestToken: ++rec.nextRequestToken,
      pageId,
      reservedBudgetBytes: reserveBytes,
    });
    rec.reservedBudgetBytes = reserveBytes;
    if (rec.evictionCount > 0) {
      rec.refetchAfterEvictionCount += 1;
    }
    rec.activeRequest = req;
    this.syncReservedBudgetToPublisher();

    void this.executeFourStagePagePipeline(
      entry,
      rec,
      req,
      fetcher,
      Math.max(0, options?.maxRetries ?? 3),
      Math.max(0, options?.retryDelayMs ?? 5),
    );
    return {
      pageId,
      requestToken: req.requestToken,
      decoded: req.decodedPromise,
      uploaded: req.uploadedPromise,
      confirmed: req.confirmedPromise,
      cancel: () => this.cancelPageRequest(meshKey, pageId, req.requestToken),
    };
  }

  private async fetchAndDecodeWithRetries(
    entry: StreamedMeshEntry,
    rec: MutablePageRecord,
    req: PageRequestExecution,
    fetcher: EcsClusterLodPageFetcher,
    maxRetries: number,
    retryDelayMs: number,
  ): Promise<ClusterLodDetailPage | undefined> {
    const signal = req.abort?.signal;
    if (signal === undefined) return undefined;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      if (signal.aborted || !this.isCurrentRequestOwner(entry, rec, req)) return undefined;
      rec.attemptCount += 1;
      if (attempt > 1) {
        rec.transportRetryCount += 1;
      }
      rec.stage = 'reading';
      this.residency.markPageFetching(entry.assetKey, req.generation, rec.pageId);

      const downloadStartedAtMs = nowMonotonicMs();
      let rawBytes: Uint8Array;
      try {
        rawBytes = await fetcher({
          meshKey: entry.meshKey,
          assetKey: entry.assetKey,
          generation: req.generation,
          pageId: rec.pageId,
          entry: rec.directoryEntry,
          attempt,
          signal,
        });
      } catch (errObj) {
        if (signal.aborted || !this.isCurrentRequestOwner(entry, rec, req)) return undefined;
        rec.transferFailureCount += 1;
        rec.lastError = `transfer-failed:${String(errObj)}`;
        this.residency.markPageFetchFailed(entry.assetKey, req.generation, rec.pageId);
        if (attempt <= maxRetries) await abortableSleepMs(retryDelayMs, signal);
        continue;
      }

      if (signal.aborted || !this.isCurrentRequestOwner(entry, rec, req)) return undefined;
      const downloadFinishedAtMs = nowMonotonicMs();
      rec.downloadDurationMs = Math.max(0, downloadFinishedAtMs - downloadStartedAtMs);
      rec.downloadedBytes += rawBytes.byteLength;
      rec.stage = 'decoding';
      await Promise.resolve();
      if (signal.aborted || !this.isCurrentRequestOwner(entry, rec, req)) return undefined;

      const decodeStartedAtMs = nowMonotonicMs();
      const verified = verifyDecodedDetailPage(rawBytes, rec.directoryEntry, req.generation);
      if (!verified.ok) {
        rec.decodeFailureCount += 1;
        rec.lastError = verified.error;
        this.residency.markPageFetchFailed(entry.assetKey, req.generation, rec.pageId);
        if (attempt <= maxRetries) await abortableSleepMs(retryDelayMs, signal);
        continue;
      }
      rec.decodeDurationMs = Math.max(0, nowMonotonicMs() - decodeStartedAtMs);
      rec.lastError = undefined;
      return verified.page;
    }
    if (this.isCurrentRequestOwner(entry, rec, req)) {
      rec.stage = 'unloaded';
    }
    return undefined;
  }

  private tryReclaimIdleCachedDetailSlot(excludeAssetKey: string): boolean {
    if (this.activeMeshUsePredicate === undefined) return false;
    const slotSnap = this.residency.getSlotSnapshot();
    for (const slot of slotSnap) {
      if (
        slot.state !== 'active' ||
        slot.assetKey === undefined ||
        slot.assetKey === excludeAssetKey ||
        slot.lastReaderFrame > this.completedFrameWatermark
      ) {
        continue;
      }
      const idleEntry = this.entriesByAssetKey.get(slot.assetKey);
      if (idleEntry === undefined || this.activeMeshUsePredicate(idleEntry.meshKey)) {
        continue;
      }
      if (this.evictPage(idleEntry.meshKey, slot.pageId)) {
        return true;
      }
    }
    return false;
  }

  private uploadDecodedPageToGpuSlot(
    entry: StreamedMeshEntry,
    rec: MutablePageRecord,
    req: PageRequestExecution,
    decodedPage: ClusterLodDetailPage,
  ): boolean {
    this.syncReservedBudgetToPublisher();
    if (!this.publisher.canReservePageBudget(0)) {
      this.residency.markPageFetchFailed(entry.assetKey, decodedPage.generation, rec.pageId);
      rec.uploadFailureCount += 1;
      rec.lastError = 'gpu-budget-exceeded';
      this.releasePageBudgetReservation(rec, req);
      return false;
    }
    if (!this.residency.onPageDecoded(entry.assetKey, decodedPage)) {
      rec.uploadFailureCount += 1;
      rec.lastError = 'residency-decode-rejected';
      this.releasePageBudgetReservation(rec, req);
      return false;
    }
    let slotAllocated = this.residency.markPageUploadSubmitted(
      entry.assetKey,
      decodedPage.generation,
      rec.pageId,
    );
    if (!slotAllocated && this.tryReclaimIdleCachedDetailSlot(entry.assetKey)) {
      slotAllocated = this.residency.markPageUploadSubmitted(
        entry.assetKey,
        decodedPage.generation,
        rec.pageId,
      );
    }
    if (!slotAllocated) {
      this.residency.markPageFetchFailed(entry.assetKey, decodedPage.generation, rec.pageId);
      rec.uploadFailureCount += 1;
      rec.lastError = 'residency-slot-allocation-failed';
      this.releasePageBudgetReservation(rec, req);
      return false;
    }
    req.uploadToken = this.residency.getActiveUploadToken(entry.assetKey, rec.pageId);
    return true;
  }

  private async executeFourStagePagePipeline(
    entry: StreamedMeshEntry,
    rec: MutablePageRecord,
    req: PageRequestExecution,
    fetcher: EcsClusterLodPageFetcher,
    maxRetries: number,
    retryDelayMs: number,
  ): Promise<void> {
    const decodedPage = await this.fetchAndDecodeWithRetries(
      entry,
      rec,
      req,
      fetcher,
      maxRetries,
      retryDelayMs,
    );
    if (!this.isCurrentRequestOwner(entry, rec, req)) {
      this.releasePageBudgetReservation(rec, req);
      this.settlePageRequest(req, false, false);
      return;
    }
    req.abort = undefined;
    if (decodedPage === undefined) {
      rec.activeRequest = undefined;
      this.releasePageBudgetReservation(rec, req);
      this.settlePageRequest(req, false, false);
      return;
    }

    rec.decodedAndReserved = false;
    rec.gpuWriteSubmitted = false;
    rec.gpuWriteSubmittedAtMs = null;
    rec.gpuUploadCompleted = false;
    rec.gpuUploadDurationMs = null;
    if (!this.uploadDecodedPageToGpuSlot(entry, rec, req, decodedPage)) {
      if (this.isCurrentRequestOwner(entry, rec, req)) {
        rec.activeRequest = undefined;
        rec.stage = 'unloaded';
      }
      this.releasePageBudgetReservation(rec, req);
      this.settlePageRequest(req, false, false);
      return;
    }

    if (!this.isCurrentRequestOwner(entry, rec, req)) {
      this.residency.markPageUploadFailed(
        entry.assetKey,
        req.generation,
        rec.pageId,
        req.uploadToken,
      );
      req.uploadToken = 0;
      this.releasePageBudgetReservation(rec, req);
      this.settlePageRequest(req, false, false);
      return;
    }

    // R14: Strictly separate CPU decode + slot/budget reservation from actual GPU buffer write!
    // No GPU buffer has been created or written yet (zero redundant staging, zero empty-queue waits).
    rec.decodedAndReserved = true;
    rec.stage = 'decoded-pending-confirm';
    this.settlePageDecoded(req, true);

    if (!rec.publishConfirmHeld) {
      this.confirmPagePublish(entry.meshKey, rec.pageId);
    }
  }

  private onSnapshotGpuBuffersWritten(
    snapshot: {
      readonly assetKey: string;
      readonly publishedGeneration: number;
      readonly activeDetailPages: readonly number[];
    },
    _meshKey: string,
    writeStartedAtMs: number,
  ): void {
    const entry = this.entriesByAssetKey.get(snapshot.assetKey);
    if (entry === undefined || snapshot.activeDetailPages.length === 0) return;
    const publishedAtMs = nowMonotonicMs();
    const touchedPages: number[] = [];
    for (const pid of snapshot.activeDetailPages) {
      const rec = entry.pages.get(pid);
      if (rec === undefined) continue;
      rec.publishedSnapshotGeneration = snapshot.publishedGeneration;
      rec.publishedAtMs = publishedAtMs;
      if (rec.gpuUploadCompleted) continue;
      rec.gpuWriteSubmitted = true;
      rec.gpuWriteSubmittedAtMs = writeStartedAtMs;
      rec.stage = 'uploading';
      touchedPages.push(pid);
    }
    if (touchedPages.length === 0) return;

    const capturedDeviceEpoch = this.deviceEpoch;
    const capturedEntryEpoch = entry.entryEpoch;
    const capturedPubGen = snapshot.publishedGeneration;
    const waitFn = this.gpuOnSubmittedWorkDone;
    if (waitFn === undefined) {
      const doneMs = nowMonotonicMs();
      for (const pid of touchedPages) {
        const rec = entry.pages.get(pid);
        if (rec === undefined) continue;
        rec.gpuUploadCompleted = true;
        rec.gpuUploadCompletedAtMs = doneMs;
        rec.gpuUploadDurationMs = Math.max(0, doneMs - writeStartedAtMs);
        rec.stage = 'confirmed-resident';
        if (rec.firstGpuCompletedFrameId !== null && rec.firstVisibleFrameId === null) {
          rec.firstVisibleFrameId = rec.firstGpuCompletedFrameId;
          rec.firstVisibleHostFrameId = rec.firstGpuCompletedHostFrameId;
          rec.firstVisibleAtMs = Math.max(rec.firstGpuCompletedAtMs ?? doneMs, doneMs);
        }
        this.drainPageUploadWaiters(rec, true);
      }
      return;
    }

    void waitFn()
      .then(() => {
        if (
          this.deviceEpoch !== capturedDeviceEpoch ||
          this.entriesByMeshKey.get(entry.meshKey) !== entry ||
          entry.entryEpoch !== capturedEntryEpoch
        ) {
          return;
        }
        const doneMs = nowMonotonicMs();
        for (const pid of touchedPages) {
          const rec = entry.pages.get(pid);
          if (
            rec === undefined ||
            this.residency.getPageState(entry.assetKey, pid) !== 'resident' ||
            rec.publishedSnapshotGeneration !== capturedPubGen
          ) {
            continue;
          }
          rec.gpuUploadCompleted = true;
          rec.gpuUploadCompletedAtMs = doneMs;
          rec.gpuUploadDurationMs = Math.max(0, doneMs - writeStartedAtMs);
          rec.stage = 'confirmed-resident';
          if (rec.firstGpuCompletedFrameId !== null && rec.firstVisibleFrameId === null) {
            rec.firstVisibleFrameId = rec.firstGpuCompletedFrameId;
            rec.firstVisibleHostFrameId = rec.firstGpuCompletedHostFrameId;
            rec.firstVisibleAtMs = Math.max(rec.firstGpuCompletedAtMs ?? doneMs, doneMs);
          }
          this.drainPageUploadWaiters(rec, true);
        }
      })
      .catch((errObj: unknown) => {
        if (
          this.deviceEpoch !== capturedDeviceEpoch ||
          this.entriesByMeshKey.get(entry.meshKey) !== entry ||
          entry.entryEpoch !== capturedEntryEpoch
        ) {
          return;
        }
        this.failedCompletionCount += 1;
        this.lastCompletionError = String(errObj);
        for (const pid of touchedPages) {
          const rec = entry.pages.get(pid);
          if (rec === undefined) continue;
          rec.gpuUploadCompleted = false;
          rec.uploadFailureCount += 1;
          rec.lastError = `gpu-snapshot-upload-fence-failed:${String(errObj)}`;
          this.drainPageUploadWaiters(rec, false);
        }
      });
  }

  evictPages(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
    pageIds: readonly number[],
  ): readonly number[] {
    const meshKey = toNumericMeshKey(meshHandleOrKey);
    const entry = this.entriesByMeshKey.get(meshKey);
    if (entry === undefined || pageIds.length === 0) return [];
    const uniqueIds = [...new Set(pageIds)].filter((pid) => entry.pages.has(pid));
    if (uniqueIds.length === 0) return [];

    const activeSnap = this.publisher.getActiveSnapshot(entry.assetKey);
    if (
      activeSnap !== undefined &&
      uniqueIds.some((pid) => activeSnap.activeDetailPages.includes(pid))
    ) {
      const preview = this.residency.previewSnapshotWithoutPages(
        entry.assetKey,
        new Set(uniqueIds),
      );
      if (
        preview !== undefined &&
        !this.publisher.canCoarsenWithinBudget(entry.assetKey, preview)
      ) {
        for (const pid of uniqueIds) {
          const rec = entry.pages.get(pid);
          if (rec !== undefined) rec.lastError = 'evict-deferred-by-inflight-budget';
        }
        return [];
      }
    }

    const evictedIds: number[] = [];
    for (const pageId of uniqueIds) {
      const rec = entry.pages.get(pageId);
      if (rec === undefined) continue;
      if (rec.activeRequest !== undefined) {
        const req = rec.activeRequest;
        rec.activeRequest = undefined;
        req.uploadToken = 0;
        req.abort?.abort();
        req.abort = undefined;
        if (this.residency.getPageState(entry.assetKey, pageId) === 'fetching') {
          this.residency.markPageFetchFailed(entry.assetKey, req.generation, pageId);
        }
        this.releasePageBudgetReservation(rec, req);
        this.settlePageRequest(req, false, false);
      }
      const evicted = this.residency.evictPage(entry.assetKey, pageId);
      if (!evicted) continue;
      rec.evictionCount += 1;
      rec.decodedAndReserved = false;
      rec.gpuWriteSubmitted = false;
      rec.gpuWriteSubmittedAtMs = null;
      rec.gpuUploadCompleted = false;
      rec.gpuUploadCompletedAtMs = null;
      rec.gpuUploadDurationMs = null;
      rec.publishedSnapshotGeneration = null;
      rec.publishedAtMs = null;
      rec.firstSubmittedFrameId = null;
      rec.firstSubmittedHostFrameId = null;
      rec.firstSubmittedAtMs = null;
      rec.firstGpuCompletedFrameId = null;
      rec.firstGpuCompletedHostFrameId = null;
      rec.firstGpuCompletedAtMs = null;
      rec.firstVisibleFrameId = null;
      rec.firstVisibleHostFrameId = null;
      rec.firstVisibleAtMs = null;
      rec.stage = 'evicted';
      this.drainPageUploadWaiters(rec, false);
      this.releasePageBudgetReservation(rec);
      evictedIds.push(pageId);
    }
    return evictedIds;
  }

  evictPage(meshHandleOrKey: AssetHandle<'mesh'> | number, pageId: number): boolean {
    return this.evictPages(meshHandleOrKey, [pageId]).length > 0;
  }

  private capturePublishedSlotBindings(entry: StreamedMeshEntry): void {
    entry.publishedPageSlotMap.clear();
    const snap = this.publisher.getActiveSnapshot(entry.assetKey);
    if (snap !== undefined) {
      for (const pid of snap.activeDetailPages) {
        const slotId = this.residency.getPhysicalSlotForPage(entry.assetKey, pid);
        if (slotId >= 0) entry.publishedPageSlotMap.set(pid, slotId);
      }
    }
    for (const rec of entry.pages.values()) {
      if (snap?.activeDetailPages.includes(rec.pageId)) {
        rec.reservedBudgetBytes = 0;
      }
    }
    this.syncReservedBudgetToPublisher();
  }

  private retireEntryRequests(entry: StreamedMeshEntry): void {
    for (const rec of entry.pages.values()) {
      if (rec.activeRequest !== undefined) {
        this.abortAndCleanupRequest(entry, rec, rec.activeRequest);
      }
      this.drainPageUploadWaiters(rec, false);
      rec.reservedBudgetBytes = 0;
      rec.decodedAndReserved = false;
      rec.gpuWriteSubmitted = false;
      rec.gpuWriteSubmittedAtMs = null;
      rec.gpuUploadCompleted = false;
    }
  }

  private applyPublishedBatchResult(batch: {
    readonly publishedKeys: readonly string[];
    readonly failures: readonly {
      readonly assetKey: string;
      readonly error: KernelError;
    }[];
  }): void {
    this.flushPublisherRestoredRebinds();
    for (const fail of batch.failures) {
      const failedEntry = this.entriesByAssetKey.get(fail.assetKey);
      if (failedEntry !== undefined) {
        failedEntry.lastPublishError = `${fail.error.code}:${fail.error.message}`;
      }
    }
    for (const nextKernelKey of batch.publishedKeys) {
      const assetKey = nextKernelKey.split('@g')[0] ?? '';
      const entry = this.entriesByAssetKey.get(assetKey);
      if (entry === undefined) continue;
      const snap = this.publisher.getActiveSnapshot(assetKey);
      entry.activeKernelMeshKey = nextKernelKey;
      entry.lastPublishError = undefined;
      if (snap !== undefined) entry.lastPublishedGeneration = snap.publishedGeneration;
      this.capturePublishedSlotBindings(entry);
      this.pendingRepublishKeys.add(entry.meshKey);
    }
  }

  prepareBeforeWorldSync(): void {
    if (this.entriesByMeshKey.size === 0) return;
    this.prepareFrameSeq += 1;

    // Device-recovery root-first invariant: hold detail-page refinements until the first
    // post-recovery frame has been submitted rendering resident Root Pack R, while still
    // retrying any entry whose Root Pack R failed registration during recovery!
    if (this.awaitingPostRecoveryRootFrame) {
      const unrecoveredAssetKeys = new Set<string>();
      for (const entry of this.entriesByMeshKey.values()) {
        if (entry.activeKernelMeshKey === undefined) {
          unrecoveredAssetKeys.add(entry.assetKey);
        }
      }
      if (unrecoveredAssetKeys.size === 0) {
        return;
      }
      const batch = this.publisher.publishPendingBatch({
        onlyAssetKeys: unrecoveredAssetKeys,
        rootOnly: true,
      });
      this.applyPublishedBatchResult(batch);
      return;
    }

    const batch = this.publisher.publishPendingBatch();
    this.applyPublishedBatchResult(batch);
  }

  hasPendingRepublish(): boolean {
    return this.pendingRepublishKeys.size > 0;
  }

  mergeRepublishedMeshKeys(
    existing: ReadonlySet<number> | undefined,
  ): ReadonlySet<number> | undefined {
    if (this.pendingRepublishKeys.size === 0) return existing;
    const merged = new Set<number>(existing ?? []);
    for (const k of this.pendingRepublishKeys) merged.add(k);
    this.pendingRepublishKeys.clear();
    return merged;
  }

  private freezeCurrentFrameBindings(): {
    readonly bindings: readonly EcsClusterLodFrozenAssetFrameBinding[];
    readonly drawnAssetKeys: ReadonlySet<string>;
  } {
    const out: EcsClusterLodFrozenAssetFrameBinding[] = [];
    const drawnAssetKeys = new Set<string>();
    for (const entry of this.entriesByMeshKey.values()) {
      if (!this.isEntryActivelyDrawn(entry) || entry.activeKernelMeshKey === undefined) {
        continue;
      }
      drawnAssetKeys.add(entry.assetKey);
      const snap = this.publisher.getActiveSnapshot(entry.assetKey);
      const fp = this.publisher.getActiveConsumerFootprint(entry.assetKey);
      const usedPages = snap?.activeDetailPages ?? [];
      const usedSlots = usedPages.map((pid) => {
        const liveSlot = this.residency.getPhysicalSlotForPage(entry.assetKey, pid);
        return {
          pageId: pid,
          slotId: liveSlot >= 0 ? liveSlot : (entry.publishedPageSlotMap.get(pid) ?? -1),
        };
      });
      out.push({
        meshKey: entry.meshKey,
        assetKey: entry.assetKey,
        kernelMeshKey: entry.activeKernelMeshKey,
        assetGeneration: entry.rootPack.generation,
        publishedGeneration: snap?.publishedGeneration ?? entry.lastPublishedGeneration,
        usedPageIds: [...usedPages],
        usedPhysicalSlots: usedSlots,
        vertexCount: snap?.vertexCount ?? entry.rootPack.rootVertexCount,
        fallbackIndexCount:
          snap?.tables.fallbackIndices.length ?? entry.rootPack.rootIndices.length,
        clusterCount: snap?.tables.clusterCount ?? entry.rootPack.rootClusters.length,
        expandedGroupCount: snap?.tables.groupCount ?? 0,
        consumerTotalGpuBytes: fp?.totalConsumerGpuBytes ?? 0,
      });
    }
    return { bindings: out, drawnAssetKeys };
  }

  notifyFrameSubmitted(
    onSubmittedWorkDone?: () => Promise<void>,
    explicitHostFrameId?: number,
  ): EcsClusterLodSubmittedFrameReceipt | undefined {
    if (this.entriesByMeshKey.size === 0) return undefined;
    const seq = ++this.highestSubmittedFrame;
    this.publisher.beginFrame(seq);
    const { bindings, drawnAssetKeys } = this.freezeCurrentFrameBindings();
    this.publisher.recordSubmittedReaderFrame(seq, drawnAssetKeys);
    const submittedAtMs = nowMonotonicMs();
    for (const drawnKey of drawnAssetKeys) {
      const drawnEntry = this.entriesByAssetKey.get(drawnKey);
      const activeSnap = this.publisher.getActiveSnapshot(drawnKey);
      if (drawnEntry === undefined || activeSnap === undefined) continue;
      for (const pid of activeSnap.activeDetailPages) {
        const rec = drawnEntry.pages.get(pid);
        if (rec !== undefined && rec.firstSubmittedFrameId === null) {
          rec.firstSubmittedFrameId = seq;
          rec.firstSubmittedHostFrameId =
            explicitHostFrameId !== undefined ? explicitHostFrameId | 0 : null;
          rec.firstSubmittedAtMs = submittedAtMs;
        }
      }
    }

    if (this.awaitingPostRecoveryRootFrame) {
      let allRootsReady = true;
      for (const entry of this.entriesByMeshKey.values()) {
        if (entry.activeKernelMeshKey === undefined) {
          allRootsReady = false;
          break;
        }
      }
      if (allRootsReady) {
        this.awaitingPostRecoveryRootFrame = false;
        this.firstRecoveredRootFrameId = seq;
      }
    }

    const capturedEpoch = this.deviceEpoch;
    const receipt: EcsClusterLodSubmittedFrameReceipt = {
      frameId: seq,
      ...(explicitHostFrameId !== undefined ? { hostFrameId: explicitHostFrameId | 0 } : {}),
      prepareSeq: this.prepareFrameSeq,
      deviceEpoch: capturedEpoch,
      bindings,
    };
    this.inFlightFrameReceipts.set(seq, receipt);
    this.submittedReceiptHistory.push(receipt);
    if (this.submittedReceiptHistory.length > 64) this.submittedReceiptHistory.shift();

    const baseWait = onSubmittedWorkDone ?? this.gpuOnSubmittedWorkDone;
    const interceptor = this.frameCompletionInterceptor;
    if (baseWait === undefined && interceptor === undefined) {
      this.completeSubmittedFrame(seq, capturedEpoch);
      return receipt;
    }
    const defaultWait = () => (baseWait !== undefined ? baseWait() : Promise.resolve());
    const effectivePromise =
      interceptor !== undefined ? interceptor(seq, capturedEpoch, defaultWait) : defaultWait();
    void effectivePromise
      .then(() => {
        this.completeSubmittedFrame(seq, capturedEpoch);
      })
      .catch((errObj: unknown) => {
        this.handleSubmittedFrameCompletionRejected(seq, capturedEpoch, errObj);
      });
    return receipt;
  }

  private handleSubmittedFrameCompletionRejected(
    frameId: number,
    capturedEpoch: number,
    errObj: unknown,
  ): void {
    if (capturedEpoch !== this.deviceEpoch) {
      this.staleOrDuplicateCompletionCount += 1;
      return;
    }
    this.failedCompletionCount += 1;
    this.lastCompletionError = String(errObj);
    this.inFlightFrameReceipts.delete(frameId);
    this.faultedEpochPendingDrain = capturedEpoch;
    if (
      this.inFlightFrameReceipts.size === 0 ||
      this.outOfOrderCompletedFrames.size >= MAX_FAULTED_EPOCH_OUT_OF_ORDER_BACKLOG
    ) {
      this.recoverDeviceRootFirst();
    }
  }

  private recordCompletedBindings(completedReceipt: EcsClusterLodSubmittedFrameReceipt, f: number) {
    const completedAtMs = nowMonotonicMs();
    for (const binding of completedReceipt.bindings) {
      const entry = this.entriesByMeshKey.get(binding.meshKey);
      if (entry === undefined) continue;
      for (const pid of binding.usedPageIds) {
        const rec = entry.pages.get(pid);
        if (rec === undefined) continue;
        if (rec.firstGpuCompletedFrameId === null) {
          rec.firstGpuCompletedFrameId = f;
          rec.firstGpuCompletedHostFrameId = completedReceipt.hostFrameId ?? null;
          rec.firstGpuCompletedAtMs = completedAtMs;
        }
        if (rec.gpuUploadCompleted && rec.firstVisibleFrameId === null) {
          rec.firstVisibleFrameId = f;
          rec.firstVisibleHostFrameId = completedReceipt.hostFrameId ?? null;
          rec.firstVisibleAtMs = Math.max(
            completedAtMs,
            rec.gpuUploadCompletedAtMs ?? completedAtMs,
          );
        }
      }
    }
  }

  completeSubmittedFrame(
    frameId: number,
    expectedDeviceEpoch?: number,
  ): {
    readonly accepted: boolean;
    readonly watermarkAdvancedTo: number;
    readonly reclaimedMeshes: number;
    readonly reclaimedSlots: number;
  } {
    const f = frameId | 0;
    if (expectedDeviceEpoch !== undefined && expectedDeviceEpoch !== this.deviceEpoch) {
      this.staleOrDuplicateCompletionCount += 1;
      return {
        accepted: false,
        watermarkAdvancedTo: this.completedFrameWatermark,
        reclaimedMeshes: 0,
        reclaimedSlots: 0,
      };
    }
    if (
      f <= this.completedFrameWatermark ||
      f > this.highestSubmittedFrame ||
      this.outOfOrderCompletedFrames.has(f) ||
      !this.inFlightFrameReceipts.has(f)
    ) {
      this.staleOrDuplicateCompletionCount += 1;
      return {
        accepted: false,
        watermarkAdvancedTo: this.completedFrameWatermark,
        reclaimedMeshes: 0,
        reclaimedSlots: 0,
      };
    }
    const completedReceipt = this.inFlightFrameReceipts.get(f);
    this.inFlightFrameReceipts.delete(f);
    if (completedReceipt) this.recordCompletedBindings(completedReceipt, f);
    this.outOfOrderCompletedFrames.add(f);
    let advanced = false;
    while (this.outOfOrderCompletedFrames.has(this.completedFrameWatermark + 1)) {
      this.completedFrameWatermark += 1;
      this.outOfOrderCompletedFrames.delete(this.completedFrameWatermark);
      advanced = true;
    }

    if (
      this.faultedEpochPendingDrain === this.deviceEpoch &&
      (this.inFlightFrameReceipts.size === 0 ||
        this.outOfOrderCompletedFrames.size >= MAX_FAULTED_EPOCH_OUT_OF_ORDER_BACKLOG)
    ) {
      this.recoverDeviceRootFirst();
      return {
        accepted: true,
        watermarkAdvancedTo: this.completedFrameWatermark,
        reclaimedMeshes: 0,
        reclaimedSlots: 0,
      };
    }

    if (!advanced) {
      return {
        accepted: true,
        watermarkAdvancedTo: this.completedFrameWatermark,
        reclaimedMeshes: 0,
        reclaimedSlots: 0,
      };
    }
    const reclaimed = this.advanceCompletedWatermarkResources(this.completedFrameWatermark);
    return {
      accepted: true,
      watermarkAdvancedTo: this.completedFrameWatermark,
      reclaimedMeshes: reclaimed.reclaimedMeshes,
      reclaimedSlots: reclaimed.reclaimedSlots,
    };
  }

  private advanceCompletedWatermarkResources(watermark: number): {
    readonly reclaimedMeshes: number;
    readonly reclaimedSlots: number;
  } {
    return this.publisher.onFrameCompleted(watermark);
  }

  onFrameCompleted(completedFrame: number): void {
    const f = completedFrame | 0;
    if (f <= this.completedFrameWatermark) return;
    for (const k of [...this.inFlightFrameReceipts.keys()]) {
      if (k <= f) this.inFlightFrameReceipts.delete(k);
    }
    for (const k of [...this.outOfOrderCompletedFrames]) {
      if (k <= f) this.outOfOrderCompletedFrames.delete(k);
    }
    this.completedFrameWatermark = f;
    this.highestSubmittedFrame = Math.max(this.highestSubmittedFrame, f);
    this.advanceCompletedWatermarkResources(f);
  }

  recoverDeviceRootFirst(options?: {
    readonly deviceLost?: boolean | undefined;
  }): Result<readonly string[], KernelError> {
    this.deviceEpoch += 1;
    this.faultedEpochPendingDrain = null;
    this.inFlightFrameReceipts.clear();
    this.outOfOrderCompletedFrames.clear();
    this.completedFrameWatermark = this.highestSubmittedFrame;

    for (const entry of this.entriesByMeshKey.values()) {
      entry.publishedPageSlotMap.clear();
      for (const rec of entry.pages.values()) {
        if (rec.activeRequest !== undefined) {
          const req = rec.activeRequest;
          rec.activeRequest = undefined;
          req.uploadToken = 0;
          req.reservedBudgetBytes = 0;
          this.settlePageRequest(req, false, false);
        }
        this.drainPageUploadWaiters(rec, false);
        rec.reservedBudgetBytes = 0;
        rec.decodedAndReserved = false;
        rec.gpuWriteSubmitted = false;
        rec.gpuWriteSubmittedAtMs = null;
        rec.gpuUploadCompleted = false;
        rec.gpuUploadCompletedAtMs = null;
        rec.gpuUploadDurationMs = null;
        rec.publishedSnapshotGeneration = null;
        rec.publishedAtMs = null;
        rec.firstSubmittedFrameId = null;
        rec.firstSubmittedHostFrameId = null;
        rec.firstSubmittedAtMs = null;
        rec.firstGpuCompletedFrameId = null;
        rec.firstGpuCompletedHostFrameId = null;
        rec.firstGpuCompletedAtMs = null;
        rec.firstVisibleFrameId = null;
        rec.firstVisibleHostFrameId = null;
        rec.firstVisibleAtMs = null;
        rec.publishConfirmHeld = false;
        rec.stage = 'unloaded';
        rec.lastError = 'device-recovered-root-first';
      }
    }
    this.syncReservedBudgetToPublisher();

    this.awaitingPostRecoveryRootFrame = this.entriesByMeshKey.size > 0;
    this.firstRecoveredRootFrameId = null;

    const batch = this.publisher.recoverRootFirstBatch({
      destroyExistingMeshes: options?.deviceLost !== true,
    });
    const succeededByAsset = new Map<string, string>();
    for (const rootKernelKey of batch.publishedKeys) {
      const assetKey = rootKernelKey.split('@g')[0] ?? '';
      succeededByAsset.set(assetKey, rootKernelKey);
    }
    const failedByAsset = new Map<string, KernelError>();
    for (const fail of batch.failures) {
      failedByAsset.set(fail.assetKey, fail.error);
    }

    for (const entry of this.entriesByMeshKey.values()) {
      const nextRootKey = succeededByAsset.get(entry.assetKey);
      if (nextRootKey !== undefined) {
        const snap = this.publisher.getActiveSnapshot(entry.assetKey);
        entry.activeKernelMeshKey = nextRootKey;
        entry.lastPublishError = undefined;
        if (snap !== undefined) entry.lastPublishedGeneration = snap.publishedGeneration;
        this.pendingRepublishKeys.add(entry.meshKey);
      } else {
        entry.activeKernelMeshKey = undefined;
        const failErr = failedByAsset.get(entry.assetKey);
        entry.lastPublishError =
          failErr !== undefined ? `${failErr.code}:${failErr.message}` : 'root-recovery-failed';
      }
    }

    if (batch.failures.length > 0) {
      const firstErr = batch.failures[0];
      if (firstErr !== undefined) return err(firstErr.error);
    }
    return ok(batch.publishedKeys);
  }

  getHandoverAndBudgetDiagnostics(): EcsClusterLodHandoverAndBudgetDiagnostics {
    return {
      deviceEpoch: this.deviceEpoch,
      streamingFrameSeq: this.highestSubmittedFrame,
      prepareFrameSeq: this.prepareFrameSeq,
      highestSubmittedFrame: this.highestSubmittedFrame,
      completedFrameWatermark: this.completedFrameWatermark,
      inFlightFrameIds: [...this.inFlightFrameReceipts.keys()].sort((a, b) => a - b),
      outOfOrderCompletedFrameIds: [...this.outOfOrderCompletedFrames].sort((a, b) => a - b),
      staleOrDuplicateCompletionCount: this.staleOrDuplicateCompletionCount,
      failedCompletionCount: this.failedCompletionCount,
      ...(this.lastCompletionError !== undefined
        ? { lastCompletionError: this.lastCompletionError }
        : {}),
      awaitingPostRecoveryRootFrame: this.awaitingPostRecoveryRootFrame,
      firstRecoveredRootFrameId: this.firstRecoveredRootFrameId,
      submittedFrameReceipts: [...this.submittedReceiptHistory],
      retiringMeshes: this.publisher.getRetiringMeshes(),
      reclaimedMeshHistory: this.publisher.getReclaimedMeshHistory(),
      totalReclaimedVersionedMeshes: this.publisher.getTotalReclaimedMeshes(),
      physicalSlots: this.residency.getSlotSnapshot(),
      reclaimedSlotHistory: this.residency.getReclaimedSlotHistory(),
      totalReclaimedPhysicalSlots: this.residency.getTotalReclaimedSlots(),
      residencyDiagnostics: this.residency.getDiagnostics(),
      publisherStats: this.publisher.getStats(),
    };
  }

  getAssetDiagnostics(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
  ): EcsClusterLodStreamedAssetDiagnostics | undefined {
    const entry = this.entriesByMeshKey.get(toNumericMeshKey(meshHandleOrKey));
    if (entry === undefined) return undefined;
    const pubStats = this.publisher.getStats();
    const snap = this.publisher.getActiveSnapshot(entry.assetKey);
    const footprint = this.publisher.getActiveConsumerFootprint(entry.assetKey);
    let totalDownloaded = entry.rootPackByteLength;
    let reservedBytes = 0;
    const pages: EcsClusterLodPageStatus[] = [];
    for (const rec of entry.pages.values()) {
      totalDownloaded += rec.downloadedBytes;
      reservedBytes += rec.reservedBudgetBytes;
      pages.push({
        pageId: rec.pageId,
        directoryEntry: rec.directoryEntry,
        stage: rec.stage,
        residencyState: this.residency.getPageState(entry.assetKey, rec.pageId),
        physicalSlotId: this.residency.getPhysicalSlotForPage(entry.assetKey, rec.pageId),
        attemptCount: rec.attemptCount,
        transportRetryCount: rec.transportRetryCount,
        refetchAfterEvictionCount: rec.refetchAfterEvictionCount,
        transferFailureCount: rec.transferFailureCount,
        decodeFailureCount: rec.decodeFailureCount,
        uploadFailureCount: rec.uploadFailureCount,
        cancelCount: rec.cancelCount,
        evictionCount: rec.evictionCount,
        downloadedBytes: rec.downloadedBytes,
        gpuSlotBufferBytes: 0,
        reservedBudgetBytes: rec.reservedBudgetBytes,
        decodedAndReserved: rec.decodedAndReserved,
        gpuWriteSubmitted: rec.gpuWriteSubmitted,
        gpuUploadCompleted: rec.gpuUploadCompleted,
        publishConfirmHeld: rec.publishConfirmHeld,
        downloadDurationMs: rec.downloadDurationMs,
        decodeDurationMs: rec.decodeDurationMs,
        gpuUploadDurationMs: rec.gpuUploadDurationMs,
        publishedSnapshotGeneration: rec.publishedSnapshotGeneration,
        publishedAtMs: rec.publishedAtMs,
        gpuUploadCompletedAtMs: rec.gpuUploadCompletedAtMs,
        firstSubmittedFrameId: rec.firstSubmittedFrameId,
        firstSubmittedHostFrameId: rec.firstSubmittedHostFrameId,
        firstSubmittedAtMs: rec.firstSubmittedAtMs,
        firstGpuCompletedFrameId: rec.firstGpuCompletedFrameId,
        firstGpuCompletedHostFrameId: rec.firstGpuCompletedHostFrameId,
        firstGpuCompletedAtMs: rec.firstGpuCompletedAtMs,
        firstVisibleFrameId: rec.firstVisibleFrameId,
        firstVisibleHostFrameId: rec.firstVisibleHostFrameId,
        firstVisibleAtMs: rec.firstVisibleAtMs,
        ...(rec.lastError !== undefined ? { lastError: rec.lastError } : {}),
      });
    }
    const inFlightReaderFrames = [...this.inFlightFrameReceipts.values()]
      .filter((r) =>
        r.bindings.some(
          (b) => b.meshKey === entry.meshKey && b.kernelMeshKey === entry.activeKernelMeshKey,
        ),
      )
      .map((r) => r.frameId)
      .sort((a, b) => a - b);
    return {
      entryEpoch: entry.entryEpoch,
      meshKey: entry.meshKey,
      assetKey: entry.assetKey,
      activeKernelMeshKey: entry.activeKernelMeshKey,
      activelyDrawn: this.isEntryActivelyDrawn(entry),
      rootGeneration: entry.rootPack.generation,
      publishedGeneration: snap?.publishedGeneration ?? entry.lastPublishedGeneration,
      rootPackByteLength: entry.rootPackByteLength,
      totalDownloadedSourceBytes: totalDownloaded,
      activePublishedGeometryBytes: snap?.residentGeometryBytes ?? 0,
      activeConsumerMeshBytes: footprint?.meshBuffersBytes ?? 0,
      activeConsumerClusterTableBytes: footprint?.clusterLodTableBytes ?? 0,
      activeConsumerTotalGpuBytes: footprint?.totalConsumerGpuBytes ?? 0,
      activeGpuPageSlotBytes: 0,
      transientUploadStagingBytes: 0,
      reservedPageBudgetBytes: reservedBytes,
      retiringMeshCount: pubStats.retiringMeshCount,
      retiringMeshBytes: pubStats.retiringMeshBytes,
      retiringConsumerTotalGpuBytes: pubStats.retiringConsumerTotalGpuBytes,
      inFlightStagingBytes: pubStats.totalUploadStagingBytes,
      peakPublisherBytes: pubStats.peakAccountedPublisherBytes,
      peakSimultaneousConsumerGpuBytes: pubStats.peakSimultaneousConsumerGpuBytes,
      completedFrameWatermark: this.completedFrameWatermark,
      inFlightReaderFrames,
      lastReaderFrame: this.publisher.getLastReaderFrame(entry.assetKey),
      residentPageIds: pages.filter((p) => p.residencyState === 'resident').map((p) => p.pageId),
      publishedUsedPageIds: snap?.activeDetailPages ?? [],
      expandedGroupCount: snap?.tables.groupCount ?? 0,
      totalGroupCount: entry.rootPack.groupCount,
      publishedClusterCount: snap?.tables.clusterCount ?? entry.rootPack.rootClusters.length,
      totalClusterCount: entry.rootPack.totalClusterCount,
      pageDirectory: entry.rootPack.pageDirectory,
      groupRequiredPages: entry.rootPack.groupRequiredPages,
      pages,
      ...(entry.lastPublishError !== undefined ? { lastPublishError: entry.lastPublishError } : {}),
    };
  }

  getAdmittedRootPack(
    meshHandleOrKey: AssetHandle<'mesh'> | number,
  ): ClusterLodRootPack | undefined {
    return this.entriesByMeshKey.get(Number(meshHandleOrKey))?.rootPack;
  }

  listStreamedAssets(): readonly EcsClusterLodStreamedAssetDiagnostics[] {
    const out: EcsClusterLodStreamedAssetDiagnostics[] = [];
    for (const mk of this.entriesByMeshKey.keys()) {
      const diag = this.getAssetDiagnostics(mk);
      if (diag !== undefined) out.push(diag);
    }
    return out;
  }

  clear(): void {
    this.deviceEpoch += 1;
    this.faultedEpochPendingDrain = null;
    this.awaitingPostRecoveryRootFrame = false;
    this.firstRecoveredRootFrameId = null;
    this.inFlightFrameReceipts.clear();
    this.outOfOrderCompletedFrames.clear();
    this.submittedReceiptHistory.length = 0;
    this.completedFrameWatermark = this.highestSubmittedFrame;
    for (const entry of this.entriesByMeshKey.values()) {
      this.retireEntryRequests(entry);
    }
    this.entriesByMeshKey.clear();
    this.registeredFetchersByMeshKey.clear();
    this.entriesByAssetKey.clear();
    this.pendingRepublishKeys.clear();
    this.publisher.clear();
    this.syncReservedBudgetToPublisher();
  }
}
