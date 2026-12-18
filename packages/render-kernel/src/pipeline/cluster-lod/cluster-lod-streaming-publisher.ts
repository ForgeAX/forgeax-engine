// Reusable engine consumer path for Stage 2A/2B Cluster LOD streaming publication:
// - Registers each published snapshot under a generation-versioned GPU mesh key so
//   `ensureMesh` never silently reuses stale root vertex buffers;
// - Preserves the previously active mesh & Cluster LOD tables intact if upload/registration fails;
// - Ties Moment 3 -> Moment 4 (`uploaded-pending-fence` -> `resident`) to real GPU queue completion;
// - Defers GPU mesh destruction (`removeMesh`) until `onFrameCompleted` confirms the last in-flight
//   reader frame has finished, matching the residency manager's physical slot retirement fence.

import type {
  ClusterLodPublishedStreamingSnapshot,
  ClusterLodStreamingDetailPageView,
  ClusterLodStreamingResidencyManager,
  ClusterLodStreamingRootPackView,
} from '@forgeax/engine-shader/kernel-srp';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';

export interface ClusterLodStreamingRendererTarget {
  ensureMesh(input: {
    readonly key: string;
    readonly vertices: Float32Array;
    readonly indices: Uint32Array;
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

interface RetiredVersionedMesh {
  readonly meshKey: string;
  readonly assetKey: string;
  readonly retiredAtFrame: number;
  readonly geometryBytes: number;
}

export interface ClusterLodStreamingPublisherStats {
  readonly activeVersionedAssets: number;
  readonly activePublishedBytes: number;
  readonly retiringMeshCount: number;
  readonly retiringMeshBytes: number;
  readonly inFlightUploadCount: number;
  readonly inFlightStagingBytes: number;
  readonly peakAccountedPublisherBytes: number;
  readonly failedPublicationRollbacks: number;
}

export class ClusterLodStreamingScenePublisher {
  private readonly activeMeshKeyByAsset = new Map<string, string>();
  private readonly activeBytesByAsset = new Map<string, number>();
  private readonly activeSnapshotByAsset = new Map<string, ClusterLodPublishedStreamingSnapshot>();
  private readonly retiringMeshes: RetiredVersionedMesh[] = [];
  private currentFrame = 0;
  private inFlightUploadCount = 0;
  private inFlightStagingBytes = 0;
  private peakAccountedPublisherBytes = 0;
  private failedPublicationRollbacks = 0;

  constructor(
    private readonly renderer: ClusterLodStreamingRendererTarget,
    private readonly gpuSync: ClusterLodStreamingGpuSyncTarget,
    private readonly residency: ClusterLodStreamingResidencyManager,
  ) {}

  beginFrame(frameId: number): void {
    this.currentFrame = Math.max(this.currentFrame, frameId | 0);
    this.residency.beginFrame(this.currentFrame);
  }

  resolveMeshKey(assetKey: string): string | undefined {
    return this.activeMeshKeyByAsset.get(assetKey);
  }

  getActiveSnapshot(assetKey: string): ClusterLodPublishedStreamingSnapshot | undefined {
    return this.activeSnapshotByAsset.get(assetKey);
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

  /**
   * Atomically registers a new generation-versioned GPU mesh + Cluster LOD tables.
   * On any upload/validation failure, removes the partial candidate and keeps the prior
   * active mesh key completely intact (zero broken frame).
   */
  publishSnapshot(snapshot: ClusterLodPublishedStreamingSnapshot): Result<string, KernelError> {
    const nextKey = `${snapshot.assetKey}@g${snapshot.publishedGeneration}`;
    const prevKey = this.activeMeshKeyByAsset.get(snapshot.assetKey);
    const prevBytes = this.activeBytesByAsset.get(snapshot.assetKey) ?? 0;

    const vertsF32 = new Float32Array(
      snapshot.vertexBytes.buffer.slice(
        snapshot.vertexBytes.byteOffset,
        snapshot.vertexBytes.byteOffset + snapshot.vertexBytes.byteLength,
      ),
    );
    const meshRes = this.renderer.ensureMesh({
      key: nextKey,
      vertices: vertsF32,
      indices: snapshot.tables.fallbackIndices,
      boundsMin: snapshot.tables.boundsMin ?? [-1, -1, -1],
      boundsMax: snapshot.tables.boundsMax ?? [1, 1, 1],
    });
    if (!meshRes.ok) {
      this.failedPublicationRollbacks++;
      return meshRes;
    }
    const clRes = this.renderer.registerMeshClusterLod(nextKey, snapshot.tables);
    if (!clRes.ok) {
      this.failedPublicationRollbacks++;
      this.renderer.removeMesh(nextKey);
      return kernelErr(
        'kernel-backend-runtime-error',
        'ClusterLodStreamingScenePublisher.publishSnapshot',
        `valid Cluster LOD tables for "${nextKey}"`,
        `${clRes.reason}: ${clRes.detail}`,
      );
    }

    if (prevKey !== undefined && prevKey !== nextKey) {
      this.retiringMeshes.push({
        meshKey: prevKey,
        assetKey: snapshot.assetKey,
        retiredAtFrame: this.currentFrame,
        geometryBytes: prevBytes,
      });
    }
    this.activeMeshKeyByAsset.set(snapshot.assetKey, nextKey);
    this.activeBytesByAsset.set(snapshot.assetKey, snapshot.residentGeometryBytes);
    this.activeSnapshotByAsset.set(snapshot.assetKey, snapshot);
    this.updatePeakBytes();
    return ok(nextKey);
  }

  private updatePeakBytes(): void {
    let activePublishedBytes = 0;
    for (const b of this.activeBytesByAsset.values()) activePublishedBytes += b;
    let retiringMeshBytes = 0;
    for (const m of this.retiringMeshes) retiringMeshBytes += m.geometryBytes;
    const total = activePublishedBytes + retiringMeshBytes + this.inFlightStagingBytes;
    if (total > this.peakAccountedPublisherBytes) {
      this.peakAccountedPublisherBytes = total;
    }
  }

  /**
   * Publishes all dirty residency snapshots atomically; preserves the prior valid mesh on any
   * failure and leaves failed assets marked dirty so subsequent `publishPending()` calls retry.
   */
  publishPending(): Result<readonly string[], KernelError> {
    const snaps = this.residency.preparePendingSnapshots();
    const publishedKeys: string[] = [];
    for (const snap of snaps) {
      const r = this.publishSnapshot(snap);
      if (!r.ok) return r;
      this.residency.commitPublishedSnapshot(snap);
      publishedKeys.push(r.value);
    }
    return ok(publishedKeys);
  }

  /**
   * Submits a decoded detail page to the GPU upload pipeline (`uploaded-pending-fence`)
   * and binds its transition to `'resident'` strictly to real GPU queue completion
   * (`gpuSync.onSubmittedWorkDone()`) keyed by a monotonic per-upload fence token.
   * - Stale fences from evicted or device-recovered uploads of the same generation are rejected.
   * - Rejected fences roll back slot ownership cleanly via `markPageUploadFailed` so retry succeeds.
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
    let reclaimedMeshes = 0;
    for (let i = this.retiringMeshes.length - 1; i >= 0; i--) {
      const m = this.retiringMeshes[i];
      if (m !== undefined && m.retiredAtFrame <= completedFrame) {
        this.renderer.removeMesh(m.meshKey);
        this.retiringMeshes.splice(i, 1);
        reclaimedMeshes++;
      }
    }
    const reclaimedSlots = this.residency.onFrameCompleted(completedFrame);
    return { reclaimedSlots, reclaimedMeshes };
  }

  /**
   * Device-loss root-first recovery: clears retired keys, resets residency to Root Pack R only,
   * and republishes each Root Pack onto the recovered renderer immediately.
   */
  recoverRootFirst(): Result<readonly string[], KernelError> {
    this.retiringMeshes.length = 0;
    this.activeMeshKeyByAsset.clear();
    this.activeBytesByAsset.clear();
    this.activeSnapshotByAsset.clear();
    const rootSnaps = this.residency.recoverDeviceRootFirst();
    const keys: string[] = [];
    for (const snap of rootSnaps) {
      const r = this.publishSnapshot(snap);
      if (!r.ok) return r;
      keys.push(r.value);
    }
    return ok(keys);
  }

  getStats(): ClusterLodStreamingPublisherStats {
    let activePublishedBytes = 0;
    for (const b of this.activeBytesByAsset.values()) activePublishedBytes += b;
    let retiringMeshBytes = 0;
    for (const m of this.retiringMeshes) retiringMeshBytes += m.geometryBytes;
    return {
      activeVersionedAssets: this.activeMeshKeyByAsset.size,
      activePublishedBytes,
      retiringMeshCount: this.retiringMeshes.length,
      retiringMeshBytes,
      inFlightUploadCount: this.inFlightUploadCount,
      inFlightStagingBytes: this.inFlightStagingBytes,
      peakAccountedPublisherBytes: this.peakAccountedPublisherBytes,
      failedPublicationRollbacks: this.failedPublicationRollbacks,
    };
  }
}
