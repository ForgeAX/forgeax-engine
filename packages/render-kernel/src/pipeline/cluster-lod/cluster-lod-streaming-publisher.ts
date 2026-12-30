// Reusable engine consumer path for Stage 2A/2B/S03 Cluster LOD streaming publication:
// - Registers each published snapshot under a generation-versioned GPU mesh key so
//   `ensureMesh` never silently reuses stale root vertex buffers;
// - Preserves the previously active mesh & Cluster LOD tables intact if upload/registration
//   or peak GPU budget admission fails;
// - Isolates multi-asset partial failures in `publishPendingBatch` so succeeded assets remain
//   published and visible to callers while failed assets stay dirty on their prior valid version;
// - Ties Moment 3 -> Moment 4 (`uploaded-pending-fence` -> `resident`) to real GPU queue completion;
// - Tracks exact `lastReaderFrame` per versioned GPU mesh and physical slot, deferring `removeMesh`
//   and slot reclamation until `onFrameCompleted` advances past the last in-flight reader frame;
// - Accounts exact bound GPU consumer bytes (VB + IB + Cluster LOD tables) plus retiring overlap
//   and transient upload staging bytes without double-counting Root Pack data.

import type {
  ClusterLodPublishedStreamingSnapshot,
  ClusterLodStreamingDetailPageView,
  ClusterLodStreamingResidencyManager,
  ClusterLodStreamingRootPackView,
} from '@forgeax/engine-shader/kernel-frame';
import { err, type KernelError, kernelErr, ok, type Result } from '../../errors.js';

export interface ClusterLodStreamingRendererTarget {
  ensureMesh(input: {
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
  }): Result<unknown, KernelError>;
  removeMesh(key: string): void;
  registerMeshClusterLod(
    meshKey: string,
    tables: ClusterLodPublishedStreamingSnapshot['tables'],
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: string; readonly detail: string };
}

export interface ClusterLodStreamingGpuSyncTarget {
  /**
   * Optional real GPU transfer hook executed when a decoded page enters `uploaded-pending-fence`.
   * Returns a cleanup callback invoked once `onSubmittedWorkDone()` resolves (or on failure).
   */
  submitPageTransfer?(
    page: ClusterLodStreamingDetailPageView,
    slotId: number,
  ): (() => void) | undefined;
  onSubmittedWorkDone(): Promise<void>;
}

export interface ClusterLodSnapshotConsumerGpuFootprint {
  readonly meshBuffersBytes: number;
  readonly clusterLodTableBytes: number;
  readonly totalConsumerGpuBytes: number;
  readonly residentGeometryBytes: number;
}

export interface ClusterLodRetiredVersionedMeshRecord {
  readonly meshKey: string;
  readonly assetKey: string;
  readonly lastReaderFrame: number;
  readonly retiredAtFrame: number;
  readonly geometryBytes: number;
  readonly consumerGpuBytes: number;
}

export interface ClusterLodReclaimedVersionedMeshEvent {
  readonly meshKey: string;
  readonly assetKey: string;
  readonly lastReaderFrame: number;
  readonly retiredAtFrame: number;
  readonly reclaimedAtFrame: number;
  readonly consumerGpuBytes: number;
}

export interface ClusterLodStreamingBudgetDeferralInfo {
  readonly assetKey: string;
  readonly candidateKey: string;
  readonly keptMeshKey: string | undefined;
  readonly requiredSimultaneousGpuBytes: number;
  readonly gpuBudgetBytes: number;
  readonly activeConsumerGpuBytes: number;
  readonly retiringConsumerGpuBytes: number;
  readonly uploadStagingGpuBytes: number;
  readonly candidateConsumerGpuBytes: number;
}

export interface ClusterLodStreamingBatchPublishFailure {
  readonly assetKey: string;
  readonly candidateGeneration: number;
  readonly error: KernelError;
}

export interface ClusterLodStreamingBatchPublishResult {
  readonly publishedKeys: readonly string[];
  readonly failures: readonly ClusterLodStreamingBatchPublishFailure[];
}

export interface ClusterLodStreamingPublisherOptions {
  readonly gpuBudgetBytes?: number | undefined;
  readonly useSplitStreams?: boolean | undefined;
}

export interface ClusterLodStreamingPublisherStats {
  readonly activeVersionedAssets: number;
  readonly activePublishedBytes: number;
  readonly activeConsumerMeshBytes: number;
  readonly activeConsumerClusterTableBytes: number;
  readonly activeConsumerTotalGpuBytes: number;
  readonly retiringMeshCount: number;
  readonly retiringMeshBytes: number;
  readonly retiringConsumerTotalGpuBytes: number;
  readonly inFlightUploadCount: number;
  readonly inFlightStagingBytes: number;
  readonly externalUploadStagingBytes: number;
  readonly totalUploadStagingBytes: number;
  readonly reservedPageBudgetBytes?: number | undefined;
  readonly currentSimultaneousLiveGpuBytes: number;
  readonly peakAccountedPublisherBytes: number;
  readonly peakSimultaneousConsumerGpuBytes: number;
  readonly gpuBudgetBytes: number | null;
  readonly budgetDeferredPublications: number;
  readonly failedPublicationRollbacks: number;
  readonly totalReclaimedVersionedMeshes?: number | undefined;
  readonly lastBudgetDeferral?: ClusterLodStreamingBudgetDeferralInfo | undefined;
}

function alignGpuBytes(rawBytes: number): number {
  return rawBytes <= 0 ? 0 : Math.max(16, (rawBytes + 3) & ~3);
}

/**
 * Computes the exact GPU buffer footprint allocated and bound by `StandardRenderer` +
 * `ClusterLodController` for a published streaming snapshot (zero double-counting of Root R).
 */
export function computeDetailPageReservationBytes(
  pageMeta: {
    readonly vertexCount: number;
    readonly indexCount: number;
    readonly clusterCount: number;
  },
  vertexStrideBytes = 48,
  useSplitStreams = true,
): number {
  const vc = Math.max(0, pageMeta.vertexCount | 0);
  const ic = Math.max(0, pageMeta.indexCount | 0);
  const cc = Math.max(0, pageMeta.clusterCount | 0);
  const vbBytes = useSplitStreams
    ? alignGpuBytes(vc * 12) + alignGpuBytes(vc * 28) + alignGpuBytes(vc * 8)
    : alignGpuBytes(vc * Math.max(12, vertexStrideBytes | 0));
  return vbBytes + alignGpuBytes(ic * 4) + alignGpuBytes(cc * 32);
}

export function computeSnapshotConsumerGpuBytes(
  snapshot: ClusterLodPublishedStreamingSnapshot,
  useSplitStreams = true,
): ClusterLodSnapshotConsumerGpuFootprint {
  const vertexCount = snapshot.vertexCount;
  const vbBytes = useSplitStreams
    ? alignGpuBytes(vertexCount * 12) +
      alignGpuBytes(vertexCount * 28) +
      alignGpuBytes(vertexCount * 8)
    : alignGpuBytes(snapshot.vertexBytes.byteLength);
  const fbByteLen = snapshot.tables.fallbackIndices.byteLength;
  const meshIbBytes = fbByteLen > 0 ? alignGpuBytes(fbByteLen) : 0;
  const meshBuffersBytes = vbBytes + meshIbBytes;

  const t = snapshot.tables;
  const clusterLodTableBytes =
    alignGpuBytes(Math.max(32, t.groupsBytes.byteLength)) +
    alignGpuBytes(t.clustersBytes.byteLength) +
    alignGpuBytes(Math.max(16, t.inputsBytes.byteLength)) +
    alignGpuBytes(t.indices.byteLength) +
    alignGpuBytes(fbByteLen);

  return {
    meshBuffersBytes,
    clusterLodTableBytes,
    totalConsumerGpuBytes: meshBuffersBytes + clusterLodTableBytes,
    residentGeometryBytes: snapshot.residentGeometryBytes,
  };
}

export class ClusterLodStreamingScenePublisher {
  private readonly activeMeshKeyByAsset = new Map<string, string>();
  private readonly activeBytesByAsset = new Map<string, number>();
  private readonly activeFootprintByAsset = new Map<
    string,
    ClusterLodSnapshotConsumerGpuFootprint
  >();
  private readonly activeSnapshotByAsset = new Map<string, ClusterLodPublishedStreamingSnapshot>();
  private readonly lastReaderFrameByAsset = new Map<string, number>();
  private readonly retiringMeshes: ClusterLodRetiredVersionedMeshRecord[] = [];
  private readonly reclaimedMeshHistory: ClusterLodReclaimedVersionedMeshEvent[] = [];
  private totalReclaimedVersionedMeshes = 0;
  private currentFrame = 0;
  private completedFrame = 0;
  private explicitReaderTracking = false;
  private inFlightUploadCount = 0;
  private inFlightStagingBytes = 0;
  private externalUploadStagingBytes = 0;
  private reservedPageBudgetBytes = 0;
  private readonly reservedPageBudgetByAsset = new Map<string, number>();
  private peakAccountedPublisherBytes = 0;
  private peakSimultaneousConsumerGpuBytes = 0;
  private gpuBudgetBytes: number;
  private useSplitStreams: boolean;
  private budgetDeferredPublications = 0;
  private failedPublicationRollbacks = 0;
  private lastBudgetDeferral: ClusterLodStreamingBudgetDeferralInfo | undefined;
  private readonly restoredRebindAssets = new Set<string>();
  private onSnapshotGpuWrittenCallback:
    | ((
        snapshot: ClusterLodPublishedStreamingSnapshot,
        meshKey: string,
        writeStartedAtMs: number,
      ) => void)
    | undefined;

  constructor(
    private readonly renderer: ClusterLodStreamingRendererTarget,
    private readonly gpuSync: ClusterLodStreamingGpuSyncTarget,
    private readonly residency: ClusterLodStreamingResidencyManager,
    options?: ClusterLodStreamingPublisherOptions,
  ) {
    this.gpuBudgetBytes =
      options?.gpuBudgetBytes !== undefined && options.gpuBudgetBytes > 0
        ? options.gpuBudgetBytes
        : Number.POSITIVE_INFINITY;
    this.useSplitStreams = options?.useSplitStreams ?? true;
  }

  setExplicitReaderTracking(enabled: boolean): void {
    this.explicitReaderTracking = enabled;
    this.residency.setExplicitReaderTracking(enabled);
  }

  setUseSplitStreams(useSplitStreams: boolean): void {
    this.useSplitStreams = useSplitStreams;
  }

  setOnSnapshotGpuWrittenCallback(
    cb:
      | ((
          snapshot: ClusterLodPublishedStreamingSnapshot,
          meshKey: string,
          writeStartedAtMs: number,
        ) => void)
      | undefined,
  ): void {
    this.onSnapshotGpuWrittenCallback = cb;
  }

  consumeRestoredRebindAssets(): readonly string[] {
    if (this.restoredRebindAssets.size === 0) return [];
    const list = [...this.restoredRebindAssets];
    this.restoredRebindAssets.clear();
    return list;
  }

  setGpuBudgetBytes(budgetBytes: number | undefined): void {
    this.gpuBudgetBytes =
      budgetBytes !== undefined && Number.isFinite(budgetBytes) && budgetBytes > 0
        ? budgetBytes
        : Number.POSITIVE_INFINITY;
  }

  getGpuBudgetBytes(): number {
    return this.gpuBudgetBytes;
  }

  setExternalUploadStagingBytes(bytes: number): void {
    this.externalUploadStagingBytes = Math.max(0, Math.trunc(bytes));
    this.updatePeakBytes();
  }

  setReservedPageBudgetBytes(totalBytes: number, byAsset?: ReadonlyMap<string, number>): void {
    this.reservedPageBudgetBytes = Math.max(0, Math.trunc(totalBytes));
    this.reservedPageBudgetByAsset.clear();
    if (byAsset !== undefined) {
      for (const [k, v] of byAsset) {
        if (v > 0) this.reservedPageBudgetByAsset.set(k, Math.trunc(v));
      }
    }
  }

  getReservedPageBudgetBytes(): number {
    return this.reservedPageBudgetBytes;
  }

  canReservePageBudget(additionalBytes: number): boolean {
    if (!Number.isFinite(this.gpuBudgetBytes)) return true;
    const add = Math.max(0, Math.trunc(additionalBytes));
    let activeBytes = 0;
    for (const fp of this.activeFootprintByAsset.values()) {
      activeBytes += fp.totalConsumerGpuBytes;
    }
    let retiringBytes = 0;
    for (const m of this.retiringMeshes) {
      retiringBytes += m.consumerGpuBytes;
    }
    const stagingBytes = this.inFlightStagingBytes + this.externalUploadStagingBytes;
    return (
      activeBytes + retiringBytes + stagingBytes + this.reservedPageBudgetBytes + add <=
      this.gpuBudgetBytes
    );
  }

  canCoarsenWithinBudget(
    assetKey: string,
    coarsenedCandidate: ClusterLodPublishedStreamingSnapshot,
  ): boolean {
    if (!Number.isFinite(this.gpuBudgetBytes)) return true;
    const candidateFp = computeSnapshotConsumerGpuBytes(coarsenedCandidate, this.useSplitStreams);
    const prevFp = this.activeFootprintByAsset.get(assetKey);
    let activeBytes = 0;
    for (const fp of this.activeFootprintByAsset.values()) {
      activeBytes += fp.totalConsumerGpuBytes;
    }
    let retiringBytes = 0;
    for (const m of this.retiringMeshes) {
      retiringBytes += m.consumerGpuBytes;
    }
    const otherReserved = Math.max(
      0,
      this.reservedPageBudgetBytes - (this.reservedPageBudgetByAsset.get(assetKey) ?? 0),
    );
    const stagingBytes =
      this.inFlightStagingBytes + this.externalUploadStagingBytes + otherReserved;
    if (
      activeBytes + retiringBytes + stagingBytes + candidateFp.totalConsumerGpuBytes <=
      this.gpuBudgetBytes
    ) {
      return true;
    }
    // Only allow an atomic create-before-destroy shrink above the target budget when the budget
    // itself was dynamically lowered below the currently live GPU footprint (never destroy prev first).
    return (
      activeBytes + retiringBytes > this.gpuBudgetBytes &&
      prevFp !== undefined &&
      candidateFp.totalConsumerGpuBytes < prevFp.totalConsumerGpuBytes
    );
  }

  beginFrame(frameId: number): void {
    this.currentFrame = Math.max(this.currentFrame, frameId | 0);
    this.residency.beginFrame(this.currentFrame);
  }

  /**
   * Records that submitted GPU frame `frameId` actually bound the currently active versioned
   * meshes (and their resident detail page slots).
   */
  recordSubmittedReaderFrame(frameId: number, assetKeys?: ReadonlySet<string>): void {
    const f = frameId | 0;
    if (f <= 0) return;
    for (const assetKey of this.activeMeshKeyByAsset.keys()) {
      if (assetKeys === undefined || assetKeys.has(assetKey)) {
        const prev = this.lastReaderFrameByAsset.get(assetKey) ?? 0;
        this.lastReaderFrameByAsset.set(assetKey, Math.max(prev, f));
      }
    }
    this.residency.recordReaderFrame(f, assetKeys);
  }

  getLastReaderFrame(assetKey: string): number {
    return this.lastReaderFrameByAsset.get(assetKey) ?? 0;
  }

  getRetiringMeshes(): readonly ClusterLodRetiredVersionedMeshRecord[] {
    return this.retiringMeshes.map((m) => ({ ...m }));
  }

  getReclaimedMeshHistory(): readonly ClusterLodReclaimedVersionedMeshEvent[] {
    return [...this.reclaimedMeshHistory];
  }

  getTotalReclaimedMeshes(): number {
    return this.totalReclaimedVersionedMeshes;
  }

  resolveMeshKey(assetKey: string): string | undefined {
    return this.activeMeshKeyByAsset.get(assetKey);
  }

  getActiveSnapshot(assetKey: string): ClusterLodPublishedStreamingSnapshot | undefined {
    return this.activeSnapshotByAsset.get(assetKey);
  }

  getActiveConsumerFootprint(assetKey: string): ClusterLodSnapshotConsumerGpuFootprint | undefined {
    return this.activeFootprintByAsset.get(assetKey);
  }

  admitAndPublishRootPack(
    assetKey: string,
    rootPack: ClusterLodStreamingRootPackView | undefined,
    options?: {
      readonly corruptionError?: string | undefined;
      readonly substituteRootPack?: ClusterLodStreamingRootPackView | undefined;
    },
  ): Result<
    {
      readonly meshKey: string;
      readonly usedSubstitute: boolean;
      readonly reason?: string | undefined;
      readonly snapshot: ClusterLodPublishedStreamingSnapshot;
    },
    KernelError
  > {
    const prep = this.residency.prepareRootPackAdmission(assetKey, rootPack, options);
    if (!prep.ok) {
      return kernelErr(
        prep.reason === 'root-budget-exceeded'
          ? 'kernel-budget-exceeded'
          : 'kernel-backend-runtime-error',
        'ClusterLodStreamingScenePublisher.admitAndPublishRootPack',
        `valid root pack within budget for "${assetKey}"`,
        `${prep.reason}: ${prep.detail}`,
      );
    }
    const pub = this.publishSnapshot(prep.snapshot);
    if (!pub.ok) return pub;
    prep.commit();
    return ok({
      meshKey: pub.value,
      usedSubstitute: prep.usedSubstitute,
      ...(prep.usedSubstitute ? { reason: prep.reason } : {}),
      snapshot: prep.snapshot,
    });
  }

  private checkSimultaneousBudgetBeforePublish(
    snapshot: ClusterLodPublishedStreamingSnapshot,
    nextKey: string,
    prevKey: string | undefined,
    candidateFootprint: ClusterLodSnapshotConsumerGpuFootprint,
  ): { readonly error?: KernelError } {
    if (!Number.isFinite(this.gpuBudgetBytes)) {
      return {};
    }
    let activeConsumerGpuBytes = 0;
    for (const fp of this.activeFootprintByAsset.values()) {
      activeConsumerGpuBytes += fp.totalConsumerGpuBytes;
    }
    let retiringConsumerGpuBytes = 0;
    for (const m of this.retiringMeshes) {
      retiringConsumerGpuBytes += m.consumerGpuBytes;
    }
    const prevFp = this.activeFootprintByAsset.get(snapshot.assetKey);
    const sameKeyInPlace = prevKey !== undefined && prevKey === nextKey;
    const effectiveExistingBytes = sameKeyInPlace
      ? activeConsumerGpuBytes - (prevFp?.totalConsumerGpuBytes ?? 0) + retiringConsumerGpuBytes
      : activeConsumerGpuBytes + retiringConsumerGpuBytes;
    const isShrink =
      prevKey !== undefined &&
      prevKey !== nextKey &&
      prevFp !== undefined &&
      candidateFootprint.totalConsumerGpuBytes < prevFp.totalConsumerGpuBytes;
    // Software reservations for other assets' pending downloads are not resident on GPU and
    // must never deadlock an asset trying to coarsen/shrink to free physical GPU memory.
    const otherReserved = isShrink
      ? 0
      : Math.max(
          0,
          this.reservedPageBudgetBytes -
            (this.reservedPageBudgetByAsset.get(snapshot.assetKey) ?? 0),
        );
    const uploadStagingGpuBytes =
      this.inFlightStagingBytes + this.externalUploadStagingBytes + otherReserved;
    const requiredSimultaneousGpuBytes =
      effectiveExistingBytes + uploadStagingGpuBytes + candidateFootprint.totalConsumerGpuBytes;
    if (requiredSimultaneousGpuBytes <= this.gpuBudgetBytes) {
      return {};
    }

    // If the budget was dynamically lowered below current live GPU memory, allow a strict
    // atomic create-before-destroy shrink so live memory can monotonically drain back under budget
    // without ever destroying the prior drawable mesh before the replacement is ready.
    const isDynamicOverBudgetShrink =
      activeConsumerGpuBytes + retiringConsumerGpuBytes > this.gpuBudgetBytes && isShrink;
    if (isDynamicOverBudgetShrink) {
      return {};
    }

    this.budgetDeferredPublications += 1;
    this.lastBudgetDeferral = {
      assetKey: snapshot.assetKey,
      candidateKey: nextKey,
      keptMeshKey: prevKey,
      requiredSimultaneousGpuBytes,
      gpuBudgetBytes: this.gpuBudgetBytes,
      activeConsumerGpuBytes,
      retiringConsumerGpuBytes,
      uploadStagingGpuBytes,
      candidateConsumerGpuBytes: candidateFootprint.totalConsumerGpuBytes,
    };
    const errRes = kernelErr(
      'kernel-budget-exceeded',
      'ClusterLodStreamingScenePublisher.publishSnapshot',
      `simultaneous GPU consumer+retiring+staging bytes <= ${this.gpuBudgetBytes}`,
      `${requiredSimultaneousGpuBytes} bytes required for "${nextKey}" (kept "${prevKey ?? 'none'}")`,
    );
    return {
      ...(errRes.ok ? {} : { error: errRes.error }),
    };
  }

  /**
   * Atomically registers a new generation-versioned GPU mesh + Cluster LOD tables.
   * On any budget/upload/validation failure, removes the partial candidate and keeps the prior
   * active mesh key completely intact (zero broken frame).
   */
  private recordReclaimedActiveMesh(
    assetKey: string,
    prevKey: string,
    recordedLastReader: number,
    prevConsumerGpu: number,
  ): void {
    this.totalReclaimedVersionedMeshes += 1;
    if (recordedLastReader <= 0) return;
    this.reclaimedMeshHistory.push({
      meshKey: prevKey,
      assetKey,
      lastReaderFrame: recordedLastReader,
      retiredAtFrame: recordedLastReader,
      reclaimedAtFrame: this.completedFrame,
      consumerGpuBytes: prevConsumerGpu,
    });
    if (this.reclaimedMeshHistory.length > 128) this.reclaimedMeshHistory.shift();
  }

  private materializeSnapshotOnRenderer(
    meshKey: string,
    snapshot: ClusterLodPublishedStreamingSnapshot,
  ): Result<number, KernelError> {
    const writeStartedAtMs =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    const vertsF32 = new Float32Array(
      snapshot.vertexBytes.buffer.slice(
        snapshot.vertexBytes.byteOffset,
        snapshot.vertexBytes.byteOffset + snapshot.vertexBytes.byteLength,
      ),
    );
    const fbSubs = snapshot.tables.fallbackSubmeshes;
    const meshRes = this.renderer.ensureMesh({
      key: meshKey,
      vertices: vertsF32,
      indices: snapshot.tables.fallbackIndices,
      ...(fbSubs !== undefined && fbSubs.length >= 1
        ? {
            submeshes: fbSubs.map((s) => ({
              indexOffset: s.firstIndex,
              indexCount: s.indexCount,
              materialSlot: s.materialSlot,
            })),
          }
        : {}),
      boundsMin: snapshot.tables.boundsMin ?? [-1, -1, -1],
      boundsMax: snapshot.tables.boundsMax ?? [1, 1, 1],
    });
    if (!meshRes.ok) {
      return meshRes;
    }
    const clRes = this.renderer.registerMeshClusterLod(meshKey, snapshot.tables);
    if (!clRes.ok) {
      this.renderer.removeMesh(meshKey);
      return kernelErr(
        'kernel-backend-runtime-error',
        'ClusterLodStreamingScenePublisher.publishSnapshot',
        `valid Cluster LOD tables for "${meshKey}"`,
        `${clRes.reason}: ${clRes.detail}`,
      );
    }
    return ok(writeStartedAtMs);
  }

  private commitActiveSnapshotState(
    snapshot: ClusterLodPublishedStreamingSnapshot,
    nextKey: string,
    candidateFootprint: ClusterLodSnapshotConsumerGpuFootprint,
    writeStartedAtMs: number,
  ): void {
    this.activeMeshKeyByAsset.set(snapshot.assetKey, nextKey);
    this.activeBytesByAsset.set(snapshot.assetKey, snapshot.residentGeometryBytes);
    this.activeFootprintByAsset.set(snapshot.assetKey, candidateFootprint);
    this.activeSnapshotByAsset.set(snapshot.assetKey, snapshot);
    this.lastReaderFrameByAsset.set(snapshot.assetKey, 0);
    this.onSnapshotGpuWrittenCallback?.(snapshot, nextKey, writeStartedAtMs);
  }

  publishSnapshot(snapshot: ClusterLodPublishedStreamingSnapshot): Result<string, KernelError> {
    const nextKey = `${snapshot.assetKey}@g${snapshot.publishedGeneration}`;
    const prevKey = this.activeMeshKeyByAsset.get(snapshot.assetKey);
    const prevBytes = this.activeBytesByAsset.get(snapshot.assetKey) ?? 0;
    const prevFootprint = this.activeFootprintByAsset.get(snapshot.assetKey);
    const candidateFootprint = computeSnapshotConsumerGpuBytes(snapshot, this.useSplitStreams);

    const budgetCheck = this.checkSimultaneousBudgetBeforePublish(
      snapshot,
      nextKey,
      prevKey,
      candidateFootprint,
    );
    if (budgetCheck.error !== undefined) {
      return err(budgetCheck.error);
    }

    const prevConsumerGpu = prevFootprint?.totalConsumerGpuBytes ?? prevBytes;
    const recordedLastReader = this.lastReaderFrameByAsset.get(snapshot.assetKey) ?? 0;

    // R16 invariant: NEVER destroy the currently bound drawable GPU mesh `prevKey` before
    // `nextKey` is fully created and registered on the renderer. On any consecutive create or
    // cluster-table failure, `prevKey` remains untouched and immediately drawable on GPU.
    const matRes = this.materializeSnapshotOnRenderer(nextKey, snapshot);
    if (!matRes.ok) {
      this.failedPublicationRollbacks++;
      return matRes;
    }

    if (prevKey !== undefined && prevKey !== nextKey) {
      const effectiveRetireFrame =
        this.explicitReaderTracking || recordedLastReader > 0
          ? recordedLastReader
          : this.currentFrame;
      if (effectiveRetireFrame <= this.completedFrame) {
        this.commitActiveSnapshotState(snapshot, nextKey, candidateFootprint, matRes.value);
        this.retiringMeshes.push({
          meshKey: prevKey,
          assetKey: snapshot.assetKey,
          lastReaderFrame: recordedLastReader,
          retiredAtFrame: recordedLastReader,
          geometryBytes: prevBytes,
          consumerGpuBytes: prevConsumerGpu,
        });
        this.updatePeakBytes();
        this.retiringMeshes.pop();
        this.renderer.removeMesh(prevKey);
        this.recordReclaimedActiveMesh(
          snapshot.assetKey,
          prevKey,
          recordedLastReader,
          prevConsumerGpu,
        );
        return ok(nextKey);
      }
      this.retiringMeshes.push({
        meshKey: prevKey,
        assetKey: snapshot.assetKey,
        lastReaderFrame: recordedLastReader,
        retiredAtFrame: effectiveRetireFrame,
        geometryBytes: prevBytes,
        consumerGpuBytes: prevConsumerGpu,
      });
    }
    this.commitActiveSnapshotState(snapshot, nextKey, candidateFootprint, matRes.value);
    this.updatePeakBytes();
    return ok(nextKey);
  }

  private updatePeakBytes(): void {
    let activePublishedBytes = 0;
    for (const b of this.activeBytesByAsset.values()) activePublishedBytes += b;
    let retiringMeshBytes = 0;
    for (const m of this.retiringMeshes) retiringMeshBytes += m.geometryBytes;
    const totalStaging = this.inFlightStagingBytes + this.externalUploadStagingBytes;
    const totalGeom = activePublishedBytes + retiringMeshBytes + totalStaging;
    if (totalGeom > this.peakAccountedPublisherBytes) {
      this.peakAccountedPublisherBytes = totalGeom;
    }

    let activeConsumerTotal = 0;
    for (const fp of this.activeFootprintByAsset.values()) {
      activeConsumerTotal += fp.totalConsumerGpuBytes;
    }
    let retiringConsumerTotal = 0;
    for (const m of this.retiringMeshes) {
      retiringConsumerTotal += m.consumerGpuBytes;
    }
    const simultaneousConsumer = activeConsumerTotal + retiringConsumerTotal + totalStaging;
    if (simultaneousConsumer > this.peakSimultaneousConsumerGpuBytes) {
      this.peakSimultaneousConsumerGpuBytes = simultaneousConsumer;
    }
  }

  /**
   * Publishes all dirty residency snapshots with per-asset failure isolation:
   * - Every asset whose GPU publication succeeds is committed and returned in `publishedKeys`
   *   (never lost if another asset fails in the same batch!);
   * - Every asset whose GPU publication fails preserves its prior valid mesh key and stays
   *   marked `dirtyPublication = true` in residency for retry on subsequent frames.
   */
  publishPendingBatch(options?: {
    readonly onlyAssetKeys?: ReadonlySet<string>;
    readonly rootOnly?: boolean;
  }): ClusterLodStreamingBatchPublishResult {
    const snaps = this.residency.preparePendingSnapshots(options);
    const publishedKeys: string[] = [];
    const failures: ClusterLodStreamingBatchPublishFailure[] = [];
    for (const snap of snaps) {
      const r = this.publishSnapshot(snap);
      if (!r.ok) {
        failures.push({
          assetKey: snap.assetKey,
          candidateGeneration: snap.publishedGeneration,
          error: r.error,
        });
        continue;
      }
      this.residency.commitPublishedSnapshot(snap, {
        keepDirtyIfResidentPagesPending: options?.rootOnly === true,
      });
      publishedKeys.push(r.value);
    }
    return { publishedKeys, failures };
  }

  /**
   * Single-result wrapper over `publishPendingBatch()`. Callers managing multiple independent
   * streamed assets should prefer `publishPendingBatch()` so partial successes are never dropped.
   */
  publishPending(): Result<readonly string[], KernelError> {
    const batch = this.publishPendingBatch();
    if (batch.failures.length > 0 && batch.publishedKeys.length === 0) {
      const firstErr = batch.failures[0];
      if (firstErr !== undefined) return err(firstErr.error);
    }
    return ok(batch.publishedKeys);
  }

  /**
   * Submits a decoded detail page to the GPU upload pipeline (`uploaded-pending-fence`)
   * and binds its transition to `'resident'` strictly to real GPU queue completion
   * (`gpuSync.onSubmittedWorkDone()`) keyed by a monotonic per-upload fence token.
   */
  submitDecodedPageWithGpuFence(
    assetKey: string,
    page: ClusterLodStreamingDetailPageView,
    onUploadSubmitted?: () => void,
  ): {
    readonly accepted: boolean;
    readonly visiblePromise: Promise<boolean>;
  } {
    if (!this.residency.onPageDecoded(assetKey, page)) {
      return { accepted: false, visiblePromise: Promise.resolve(false) };
    }
    if (!this.residency.markPageUploadSubmitted(assetKey, page.generation, page.pageId)) {
      this.residency.markPageFetchFailed(assetKey, page.generation, page.pageId);
      return { accepted: false, visiblePromise: Promise.resolve(false) };
    }
    const slotId = this.residency.getPhysicalSlotForPage(assetKey, page.pageId);
    const uploadToken = this.residency.getActiveUploadToken(assetKey, page.pageId);
    const stagingBytes = page.vertexBytes.byteLength + page.indices.byteLength;
    let cleanupTransfer: (() => void) | undefined;
    try {
      cleanupTransfer = this.gpuSync.submitPageTransfer?.(page, slotId);
      onUploadSubmitted?.();
    } catch {
      cleanupTransfer?.();
      this.residency.markPageUploadFailed(assetKey, page.generation, page.pageId, uploadToken);
      return { accepted: false, visiblePromise: Promise.resolve(false) };
    }
    this.inFlightUploadCount++;
    this.inFlightStagingBytes += stagingBytes;
    this.updatePeakBytes();
    const visiblePromise = this.gpuSync
      .onSubmittedWorkDone()
      .then(() =>
        this.residency.markPageUploadVisible(assetKey, page.generation, page.pageId, uploadToken),
      )
      .catch(() => {
        this.residency.markPageUploadFailed(assetKey, page.generation, page.pageId, uploadToken);
        return false;
      })
      .finally(() => {
        cleanupTransfer?.();
        this.inFlightUploadCount = Math.max(0, this.inFlightUploadCount - 1);
        this.inFlightStagingBytes = Math.max(0, this.inFlightStagingBytes - stagingBytes);
      });
    return { accepted: true, visiblePromise };
  }

  /**
   * Advances GPU completion fence: reclaims both retired versioned GPU meshes (`removeMesh`)
   * and retiring physical page slots whose last reader frame `<= completedFrame` has finished.
   */
  onFrameCompleted(completedFrame: number): {
    readonly reclaimedSlots: number;
    readonly reclaimedMeshes: number;
  } {
    this.completedFrame = Math.max(this.completedFrame, completedFrame | 0);
    let reclaimedMeshes = 0;
    for (let i = this.retiringMeshes.length - 1; i >= 0; i--) {
      const m = this.retiringMeshes[i];
      if (m !== undefined && m.retiredAtFrame <= this.completedFrame) {
        this.renderer.removeMesh(m.meshKey);
        this.totalReclaimedVersionedMeshes += 1;
        this.reclaimedMeshHistory.push({
          meshKey: m.meshKey,
          assetKey: m.assetKey,
          lastReaderFrame: m.lastReaderFrame,
          retiredAtFrame: m.retiredAtFrame,
          reclaimedAtFrame: this.completedFrame,
          consumerGpuBytes: m.consumerGpuBytes,
        });
        if (this.reclaimedMeshHistory.length > 128) this.reclaimedMeshHistory.shift();
        this.retiringMeshes.splice(i, 1);
        reclaimedMeshes++;
      }
    }
    const reclaimedSlots = this.residency.onFrameCompleted(this.completedFrame);
    return { reclaimedSlots, reclaimedMeshes };
  }

  /**
   * Device-loss root-first recovery: clears retired keys, resets residency to Root Pack R only,
   * and republishes each Root Pack onto the recovered renderer immediately.
   */
  recoverRootFirstBatch(options?: {
    readonly destroyExistingMeshes?: boolean;
  }): ClusterLodStreamingBatchPublishResult {
    if (options?.destroyExistingMeshes !== false) {
      for (const activeKey of this.activeMeshKeyByAsset.values()) {
        this.renderer.removeMesh(activeKey);
      }
      for (const retiring of this.retiringMeshes) {
        this.renderer.removeMesh(retiring.meshKey);
      }
    }
    this.retiringMeshes.length = 0;
    this.activeMeshKeyByAsset.clear();
    this.activeBytesByAsset.clear();
    this.activeFootprintByAsset.clear();
    this.activeSnapshotByAsset.clear();
    this.lastReaderFrameByAsset.clear();
    this.externalUploadStagingBytes = 0;
    this.reservedPageBudgetBytes = 0;
    this.reservedPageBudgetByAsset.clear();

    const rootSnaps = this.residency.prepareDeviceRecoveryRootSnapshots();
    const publishedKeys: string[] = [];
    const failures: ClusterLodStreamingBatchPublishFailure[] = [];
    for (const snap of rootSnaps) {
      const r = this.publishSnapshot(snap);
      if (!r.ok) {
        failures.push({
          assetKey: snap.assetKey,
          candidateGeneration: snap.publishedGeneration,
          error: r.error,
        });
        continue;
      }
      this.residency.commitPublishedSnapshot(snap);
      publishedKeys.push(r.value);
    }
    return { publishedKeys, failures };
  }

  recoverRootFirst(options?: {
    readonly destroyExistingMeshes?: boolean;
  }): Result<readonly string[], KernelError> {
    const batch = this.recoverRootFirstBatch(options);
    if (batch.failures.length > 0) {
      const firstErr = batch.failures[0];
      if (firstErr !== undefined) return err(firstErr.error);
    }
    return ok(batch.publishedKeys);
  }

  removeAsset(assetKey: string): boolean {
    const activeKey = this.activeMeshKeyByAsset.get(assetKey);
    const prevBytes = this.activeBytesByAsset.get(assetKey) ?? 0;
    const prevFp = this.activeFootprintByAsset.get(assetKey);
    const recordedLastReader = this.lastReaderFrameByAsset.get(assetKey) ?? 0;
    if (activeKey !== undefined) {
      const consumerGpu = prevFp?.totalConsumerGpuBytes ?? prevBytes;
      if (recordedLastReader <= this.completedFrame) {
        this.renderer.removeMesh(activeKey);
        this.totalReclaimedVersionedMeshes += 1;
        if (recordedLastReader > 0) {
          this.reclaimedMeshHistory.push({
            meshKey: activeKey,
            assetKey,
            lastReaderFrame: recordedLastReader,
            retiredAtFrame: recordedLastReader,
            reclaimedAtFrame: this.completedFrame,
            consumerGpuBytes: consumerGpu,
          });
          if (this.reclaimedMeshHistory.length > 128) this.reclaimedMeshHistory.shift();
        }
      } else {
        this.retiringMeshes.push({
          meshKey: activeKey,
          assetKey,
          lastReaderFrame: recordedLastReader,
          retiredAtFrame: recordedLastReader,
          geometryBytes: prevBytes,
          consumerGpuBytes: consumerGpu,
        });
      }
    }
    this.activeMeshKeyByAsset.delete(assetKey);
    this.activeBytesByAsset.delete(assetKey);
    this.activeFootprintByAsset.delete(assetKey);
    this.activeSnapshotByAsset.delete(assetKey);
    this.lastReaderFrameByAsset.delete(assetKey);
    this.reservedPageBudgetByAsset.delete(assetKey);
    return this.residency.removeAsset(assetKey) || activeKey !== undefined;
  }

  clear(): void {
    for (const activeKey of this.activeMeshKeyByAsset.values()) {
      this.renderer.removeMesh(activeKey);
    }
    for (const retiring of this.retiringMeshes) {
      this.renderer.removeMesh(retiring.meshKey);
    }
    this.retiringMeshes.length = 0;
    this.activeMeshKeyByAsset.clear();
    this.activeBytesByAsset.clear();
    this.activeFootprintByAsset.clear();
    this.activeSnapshotByAsset.clear();
    this.lastReaderFrameByAsset.clear();
    this.inFlightUploadCount = 0;
    this.inFlightStagingBytes = 0;
    this.externalUploadStagingBytes = 0;
    this.reservedPageBudgetBytes = 0;
    this.reservedPageBudgetByAsset.clear();
    this.residency.clear();
  }

  getStats(): ClusterLodStreamingPublisherStats {
    let activePublishedBytes = 0;
    for (const b of this.activeBytesByAsset.values()) activePublishedBytes += b;
    let activeConsumerMeshBytes = 0;
    let activeConsumerClusterTableBytes = 0;
    for (const fp of this.activeFootprintByAsset.values()) {
      activeConsumerMeshBytes += fp.meshBuffersBytes;
      activeConsumerClusterTableBytes += fp.clusterLodTableBytes;
    }
    const activeConsumerTotalGpuBytes = activeConsumerMeshBytes + activeConsumerClusterTableBytes;
    let retiringMeshBytes = 0;
    let retiringConsumerTotalGpuBytes = 0;
    for (const m of this.retiringMeshes) {
      retiringMeshBytes += m.geometryBytes;
      retiringConsumerTotalGpuBytes += m.consumerGpuBytes;
    }
    const totalUploadStagingBytes = this.inFlightStagingBytes + this.externalUploadStagingBytes;
    return {
      activeVersionedAssets: this.activeMeshKeyByAsset.size,
      activePublishedBytes,
      activeConsumerMeshBytes,
      activeConsumerClusterTableBytes,
      activeConsumerTotalGpuBytes,
      retiringMeshCount: this.retiringMeshes.length,
      retiringMeshBytes,
      retiringConsumerTotalGpuBytes,
      inFlightUploadCount: this.inFlightUploadCount,
      inFlightStagingBytes: this.inFlightStagingBytes,
      externalUploadStagingBytes: this.externalUploadStagingBytes,
      totalUploadStagingBytes,
      reservedPageBudgetBytes: this.reservedPageBudgetBytes,
      currentSimultaneousLiveGpuBytes:
        activeConsumerTotalGpuBytes + retiringConsumerTotalGpuBytes + totalUploadStagingBytes,
      peakAccountedPublisherBytes: this.peakAccountedPublisherBytes,
      peakSimultaneousConsumerGpuBytes: this.peakSimultaneousConsumerGpuBytes,
      gpuBudgetBytes: Number.isFinite(this.gpuBudgetBytes) ? this.gpuBudgetBytes : null,
      budgetDeferredPublications: this.budgetDeferredPublications,
      failedPublicationRollbacks: this.failedPublicationRollbacks,
      totalReclaimedVersionedMeshes: this.totalReclaimedVersionedMeshes,
      ...(this.lastBudgetDeferral !== undefined
        ? { lastBudgetDeferral: this.lastBudgetDeferral }
        : {}),
    };
  }
}
