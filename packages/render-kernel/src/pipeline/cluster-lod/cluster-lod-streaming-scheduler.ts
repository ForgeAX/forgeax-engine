// Stage 2B end-to-end on-demand Cluster LOD streaming scheduler, full-accounting byte budget
// enforcer, multi-view/multi-instance demand deduplicator (CPU or GPU request feed),
// bounded download/decode/history queues, and LRU evictor.
//
// Zero overhead when unused: non-streamed Cluster LOD assets never instantiate this scheduler.
// Scoped accounting separates GPU device-side memory (`gpuLedger`) from CPU host-side buffers
// (`cpuLedger`) by actual ownership scope.

import type {
  ClusterLodStreamingDetailPageView,
  ClusterLodStreamingPageDirEntryView,
  ClusterLodStreamingResidencyManager,
  ClusterLodStreamingRootPackView,
} from '@forgeax/engine-shader/kernel-frame';
import { type KernelError, kernelErr, ok, type Result } from '../../errors.js';
import type { ClusterLodStreamingScenePublisher } from './cluster-lod-streaming-publisher.js';

export interface ClusterLodStreamingDemandView {
  readonly viewId: string;
  readonly position: readonly [number, number, number];
  /** Projection scale factor `height / (2 * tan(fovY / 2))` in pixels. */
  readonly lodScale: number;
  readonly targetPixelsPerEdge: number;
  /** Relative priority multiplier (e.g. `1.0` main view, `0.4` shadow view). */
  readonly weight?: number | undefined;
}

export interface ClusterLodStreamingInstance {
  readonly assetKey: string;
  readonly worldCenter: readonly [number, number, number];
  readonly maxScale: number;
}

export interface ClusterLodExternalGpuPageRequest {
  readonly assetKey: string;
  readonly generation: number;
  readonly pageId: number;
  readonly priority: number;
}

export interface ClusterLodStreamingPageFetcher {
  fetchPageBytes(
    assetKey: string,
    generation: number,
    entry: ClusterLodStreamingPageDirEntryView,
  ): Promise<Uint8Array>;
}

export interface ClusterLodStreamingPageDecoder {
  decodePage(bytes: Uint8Array): ClusterLodStreamingDetailPageView | undefined;
}

export interface ClusterLodGpuMemoryLedger {
  readonly budgetBytes: number;
  /** Resident root geometry across admitted assets (also included inside active published meshes). */
  readonly rootGeometryBytes: number;
  /** Root pack directory, group/cluster tables, and page-dependency metadata. */
  readonly directoryAndMetadataBytes: number;
  /** Active generation-versioned GPU meshes (root + repacked active detail geometry). */
  readonly activePublishedMeshBytes: number;
  /** Retired versioned GPU meshes pinned until `onFrameCompleted`. */
  readonly retiringMeshBytes: number;
  /** Active physical detail page pool slot bytes. */
  readonly activeDetailSlotBytes: number;
  /** Retiring physical detail page slots pinned until `onFrameCompleted`. */
  readonly retiringSlotBytes: number;
  /** In-flight GPU staging/copy buffers waiting on `onSubmittedWorkDone`. */
  readonly inFlightStagingBytes: number;
  /** Conservative sum of all GPU-side allocations (directory + active/retiring meshes + slots + staging). */
  readonly totalAccountedGpuBytes: number;
  readonly withinBudget: boolean;
}

export interface ClusterLodCpuMemoryLedger {
  /** Raw downloaded page payloads waiting for CPU decode. */
  readonly downloadedRawQueueBytes: number;
  /** Decoded pages queued on CPU waiting for per-frame upload cap or GPU budget headroom. */
  readonly pendingUploadDecodedBytes: number;
  /** Decoded detail pages retained on CPU by residency manager for snapshot repacking. */
  readonly residentCpuMirrorBytes: number;
  readonly totalAccountedCpuBytes: number;
}

export interface ClusterLodStreamingBudgetSnapshot {
  readonly gpuLedger: ClusterLodGpuMemoryLedger;
  readonly cpuLedger: ClusterLodCpuMemoryLedger;
  // Flat top-level summary fields mirroring the scoped ledgers for convenience
  readonly gpuBudgetBytes: number;
  readonly gpuRootGeometryBytes: number;
  readonly directoryAndMetadataBytes: number;
  readonly gpuActivePublishedBytes: number;
  readonly gpuRetiringMeshBytes: number;
  readonly gpuActiveDetailSlotBytes: number;
  readonly gpuRetiringSlotBytes: number;
  readonly gpuInFlightStagingBytes: number;
  readonly totalGpuAccountedBytes: number;
  readonly cpuDecodeCacheBytes: number;
  readonly cpuDownloadBufferBytes: number;
  readonly totalSystemAccountedBytes: number;
  readonly withinGpuBudget: boolean;
}

export interface ClusterLodStreamingSchedulerOptions {
  /** Hard total GPU streaming budget in bytes (must cover roots + directory + active/retiring + staging). */
  readonly gpuBudgetBytes: number;
  readonly maxConcurrentFetches?: number | undefined;
  readonly maxFetchesPerFrame?: number | undefined;
  readonly maxDecodesPerFrame?: number | undefined;
  /** Hard per-frame GPU upload byte cap; single pages exceeding this cap are rejected cleanly. */
  readonly maxUploadBytesPerFrame?: number | undefined;
  /** Maximum queued downloaded raw pages awaiting decode. Default `maxConcurrentFetches * 2`. */
  readonly maxQueuedDownloads?: number | undefined;
  /** Maximum queued decoded pages awaiting GPU upload. Default `maxDecodesPerFrame * 2`. */
  readonly maxQueuedDecodes?: number | undefined;
  /** Soft byte cap on queued CPU raw download buffers. Default `16 MiB`. */
  readonly maxCpuDownloadBufferBytes?: number | undefined;
  /** Soft byte cap on queued CPU pending-upload decoded pages. Default `32 MiB`. */
  readonly maxCpuPendingDecodeBytes?: number | undefined;
  /** Maximum bounded history entries retained for repeat-fetch and LRU tracking. Default `4096`. */
  readonly maxTrackedHistoryEntries?: number | undefined;
  /** Minimum frames a resident page is protected from thrashing unless strictly unneeded. Default `2`. */
  readonly minResidentAgeFrames?: number | undefined;
}

export interface ClusterLodStreamingFrameReport {
  readonly frameId: number;
  readonly demandedPages: number;
  readonly unsatisfiedGroups: number;
  readonly unsatisfiedGpuRequestedPages: number;
  readonly maxUnsatisfiedErrorPx: number;
  readonly targetErrorMet: boolean;
  readonly startedFetches: number;
  readonly decodedPages: number;
  readonly submittedUploads: number;
  readonly uploadedBytesThisFrame: number;
  readonly evictedPages: number;
  readonly publishedAssets: number;
  readonly decodeCpuMs: number;
  readonly budget: ClusterLodStreamingBudgetSnapshot;
}

export interface ClusterLodStreamingTelemetrySummary {
  readonly totalFrames: number;
  readonly firstPlayableFrame: number;
  readonly totalFetchStarts: number;
  readonly totalFetchCompletions: number;
  readonly totalFetchFailures: number;
  readonly mismatchedPageRejections: number;
  readonly oversizedUploadRejections: number;
  readonly rootBudgetRejections: number;
  readonly repeatFetchCount: number;
  readonly repeatFetchRate: number;
  readonly totalDecodeCount: number;
  readonly totalDecodeMs: number;
  readonly totalUploadSubmits: number;
  readonly totalUploadVisible: number;
  readonly totalEvictions: number;
  readonly avgPageWaitFrames: number;
  readonly maxPageWaitFrames: number;
  readonly avgPageWaitMs: number;
  readonly maxPageWaitMs: number;
  readonly peakGpuTotalBytes: number;
  readonly peakDirectoryBytes: number;
  readonly peakActivePublishedBytes: number;
  readonly peakRetiringBytes: number;
  readonly peakStagingBytes: number;
  readonly peakCpuDecodeBytes: number;
  readonly peakCpuDownloadBytes: number;
  readonly budgetViolationFrames: number;
}

interface PendingDownloadedPage {
  readonly assetKey: string;
  readonly generation: number;
  readonly pageId: number;
  readonly rawBytes: Uint8Array;
  readonly fetchStartFrame: number;
  readonly fetchStartMs: number;
}

interface PendingDecodedPage {
  readonly assetKey: string;
  readonly generation: number;
  readonly pageId: number;
  readonly decoded: ClusterLodStreamingDetailPageView;
  readonly fetchStartFrame: number;
  readonly fetchStartMs: number;
}

interface AssetMetaRecord {
  readonly assetKey: string;
  rootPack: ClusterLodStreamingRootPackView;
  directoryBytes: number;
  rootGeomBytes: number;
}

export function estimateRootDirectoryAndMetadataBytes(
  rootPack: ClusterLodStreamingRootPackView,
): number {
  let reqPagesInts = 0;
  for (const req of rootPack.groupRequiredPages) reqPagesInts += req.length;
  return (
    128 +
    rootPack.groups.length * 32 +
    rootPack.levels.length * 8 +
    rootPack.clusters.length * 32 +
    rootPack.inputs.byteLength +
    rootPack.pageDirectory.length * 32 +
    reqPagesInts * 4 +
    rootPack.clusterPageIds.byteLength
  );
}

function pageKey(assetKey: string, generation: number, pageId: number): string {
  return `${assetKey}#${generation}:${pageId}`;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function addBoundedSet<K>(set: Set<K>, key: K, limit: number): void {
  if (set.has(key)) {
    set.delete(key);
  } else if (set.size >= limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

export class ClusterLodStreamingScheduler {
  private readonly gpuBudgetBytes: number;
  private readonly maxConcurrentFetches: number;
  private readonly maxFetchesPerFrame: number;
  private readonly maxDecodesPerFrame: number;
  private readonly maxUploadBytesPerFrame: number;
  private readonly maxQueuedDownloads: number;
  private readonly maxQueuedDecodes: number;
  private readonly maxCpuDownloadBufferBytes: number;
  private readonly maxCpuPendingDecodeBytes: number;
  private readonly maxTrackedHistoryEntries: number;
  private readonly minResidentAgeFrames: number;

  private readonly assets = new Map<string, AssetMetaRecord>();
  private readonly inFlightFetches = new Set<string>();
  private readonly fetchedHistory = new Set<string>();
  private readonly downloadedQueue: PendingDownloadedPage[] = [];
  private readonly decodedQueue: PendingDecodedPage[] = [];
  private readonly lastNeededFrameByPage = new Map<string, number>();
  private readonly lastPriorityByPage = new Map<string, number>();
  private readonly residentSinceFrameByPage = new Map<string, number>();
  private readonly activeUploadPromises = new Set<Promise<void>>();
  private readonly activeFetchPromises = new Set<Promise<void>>();

  private currentFrame = 0;
  private totalFrames = 0;
  private firstPlayableFrame = 0;
  private totalFetchStarts = 0;
  private totalFetchCompletions = 0;
  private totalFetchFailures = 0;
  private mismatchedPageRejections = 0;
  private oversizedUploadRejections = 0;
  private rootBudgetRejections = 0;
  private repeatFetchCount = 0;
  private totalDecodeCount = 0;
  private totalDecodeMs = 0;
  private totalUploadSubmits = 0;
  private totalUploadVisible = 0;
  private totalEvictions = 0;
  private sumPageWaitFrames = 0;
  private maxPageWaitFrames = 0;
  private sumPageWaitMs = 0;
  private maxPageWaitMs = 0;

  private peakGpuTotalBytes = 0;
  private peakDirectoryBytes = 0;
  private peakActivePublishedBytes = 0;
  private peakRetiringBytes = 0;
  private peakStagingBytes = 0;
  private peakCpuDecodeBytes = 0;
  private peakCpuDownloadBytes = 0;
  private budgetViolationFrames = 0;

  constructor(
    private readonly residency: ClusterLodStreamingResidencyManager,
    private readonly publisher: ClusterLodStreamingScenePublisher,
    private readonly fetcher: ClusterLodStreamingPageFetcher,
    private readonly decoder: ClusterLodStreamingPageDecoder,
    options: ClusterLodStreamingSchedulerOptions,
  ) {
    this.gpuBudgetBytes = Math.max(1024, options.gpuBudgetBytes);
    this.maxConcurrentFetches = Math.max(1, options.maxConcurrentFetches ?? 6);
    this.maxFetchesPerFrame = Math.max(1, options.maxFetchesPerFrame ?? 4);
    this.maxDecodesPerFrame = Math.max(1, options.maxDecodesPerFrame ?? 4);
    this.maxUploadBytesPerFrame = Math.max(1024, options.maxUploadBytesPerFrame ?? 4 * 1024 * 1024);
    this.maxQueuedDownloads = Math.max(
      1,
      options.maxQueuedDownloads ?? this.maxConcurrentFetches * 2,
    );
    this.maxQueuedDecodes = Math.max(1, options.maxQueuedDecodes ?? this.maxDecodesPerFrame * 2);
    this.maxCpuDownloadBufferBytes = Math.max(
      4096,
      options.maxCpuDownloadBufferBytes ?? 16 * 1024 * 1024,
    );
    this.maxCpuPendingDecodeBytes = Math.max(
      4096,
      options.maxCpuPendingDecodeBytes ?? 32 * 1024 * 1024,
    );
    this.maxTrackedHistoryEntries = Math.max(64, options.maxTrackedHistoryEntries ?? 4096);
    this.minResidentAgeFrames = Math.max(0, options.minResidentAgeFrames ?? 2);
  }

  private pruneStaleGenerationEntries(
    assetKey: string,
    oldGeneration: number,
    newGeneration: number,
  ): void {
    const oldPrefix = `${assetKey}#${oldGeneration}:`;
    for (let i = this.downloadedQueue.length - 1; i >= 0; i--) {
      const it = this.downloadedQueue[i];
      if (it !== undefined && it.assetKey === assetKey && it.generation !== newGeneration) {
        this.downloadedQueue.splice(i, 1);
      }
    }
    for (let i = this.decodedQueue.length - 1; i >= 0; i--) {
      const it = this.decodedQueue[i];
      if (it !== undefined && it.assetKey === assetKey && it.generation !== newGeneration) {
        this.decodedQueue.splice(i, 1);
      }
    }
    for (const map of [
      this.lastNeededFrameByPage,
      this.lastPriorityByPage,
      this.residentSinceFrameByPage,
    ]) {
      for (const k of map.keys()) {
        if (k.startsWith(oldPrefix)) map.delete(k);
      }
    }
  }

  /**
   * Admits a Root Pack strictly within `gpuBudgetBytes`, accounting for full root geometry,
   * directory/metadata tables, and any prior active mesh moving into `retiringMeshes` on swap.
   */
  admitRootPack(
    assetKey: string,
    rootPack: ClusterLodStreamingRootPackView,
  ): Result<{ readonly meshKey: string }, KernelError> {
    const newDirBytes = estimateRootDirectoryAndMetadataBytes(rootPack);
    const newRootGeomBytes = rootPack.rootVertexBytes.byteLength + rootPack.rootIndices.byteLength;
    const prevRec = this.assets.get(assetKey);
    const oldDirBytes = prevRec?.directoryBytes ?? 0;
    const curBudget = this.captureBudgetSnapshot();
    const projectedGpuBytes =
      curBudget.totalGpuAccountedBytes - oldDirBytes + newDirBytes + newRootGeomBytes;
    if (projectedGpuBytes > this.gpuBudgetBytes) {
      this.rootBudgetRejections++;
      return kernelErr(
        'kernel-budget-exceeded',
        'ClusterLodStreamingScheduler.admitRootPack',
        `root pack + directory <= gpuBudgetBytes (${this.gpuBudgetBytes})`,
        `Admitting "${assetKey}" requires ${projectedGpuBytes} accounted GPU bytes (root=${newRootGeomBytes}, dir=${newDirBytes}) > budget ${this.gpuBudgetBytes}`,
      );
    }

    const res = this.publisher.admitAndPublishRootPack(assetKey, rootPack);
    if (!res.ok) return res;

    if (prevRec !== undefined && prevRec.rootPack.generation !== rootPack.generation) {
      this.pruneStaleGenerationEntries(assetKey, prevRec.rootPack.generation, rootPack.generation);
    }

    this.assets.set(assetKey, {
      assetKey,
      rootPack,
      directoryBytes: newDirBytes,
      rootGeomBytes: newRootGeomBytes,
    });
    if (this.firstPlayableFrame === 0) {
      this.firstPlayableFrame = Math.max(1, this.currentFrame);
    }
    this.captureBudgetSnapshot();
    return ok({ meshKey: res.value.meshKey });
  }

  /** Waits for any currently in-flight async file reads and GPU upload fences to settle. */
  async drainInFlightAsyncWork(): Promise<void> {
    if (this.activeFetchPromises.size > 0) {
      await Promise.allSettled(Array.from(this.activeFetchPromises));
    }
    if (this.activeUploadPromises.size > 0) {
      await Promise.allSettled(Array.from(this.activeUploadPromises));
    }
  }

  onFrameCompleted(completedFrame: number): {
    readonly reclaimedSlots: number;
    readonly reclaimedMeshes: number;
  } {
    const out = this.publisher.onFrameCompleted(completedFrame);
    this.captureBudgetSnapshot();
    return out;
  }

  captureBudgetSnapshot(): ClusterLodStreamingBudgetSnapshot {
    const rDiag = this.residency.getDiagnostics();
    const pStats = this.publisher.getStats();
    let directoryAndMetadataBytes = 0;
    for (const a of this.assets.values()) directoryAndMetadataBytes += a.directoryBytes;

    let downloadedRawQueueBytes = 0;
    for (const q of this.downloadedQueue) downloadedRawQueueBytes += q.rawBytes.byteLength;

    let pendingUploadDecodedBytes = 0;
    for (const d of this.decodedQueue) {
      pendingUploadDecodedBytes += d.decoded.vertexBytes.byteLength + d.decoded.indices.byteLength;
    }
    const residentCpuMirrorBytes = rDiag.activeDetailBytes;
    const totalAccountedCpuBytes =
      downloadedRawQueueBytes + pendingUploadDecodedBytes + residentCpuMirrorBytes;

    const gpuRetiringTotal = pStats.retiringMeshBytes + rDiag.retiringDetailBytes;
    const totalAccountedGpuBytes =
      directoryAndMetadataBytes +
      pStats.activePublishedBytes +
      pStats.retiringMeshBytes +
      rDiag.activeDetailBytes +
      rDiag.retiringDetailBytes +
      pStats.inFlightStagingBytes;

    const totalSystemAccountedBytes = totalAccountedGpuBytes + totalAccountedCpuBytes;

    if (totalAccountedGpuBytes > this.peakGpuTotalBytes) {
      this.peakGpuTotalBytes = totalAccountedGpuBytes;
    }
    if (directoryAndMetadataBytes > this.peakDirectoryBytes) {
      this.peakDirectoryBytes = directoryAndMetadataBytes;
    }
    if (pStats.activePublishedBytes > this.peakActivePublishedBytes) {
      this.peakActivePublishedBytes = pStats.activePublishedBytes;
    }
    if (gpuRetiringTotal > this.peakRetiringBytes) {
      this.peakRetiringBytes = gpuRetiringTotal;
    }
    if (pStats.inFlightStagingBytes > this.peakStagingBytes) {
      this.peakStagingBytes = pStats.inFlightStagingBytes;
    }
    if (pendingUploadDecodedBytes + residentCpuMirrorBytes > this.peakCpuDecodeBytes) {
      this.peakCpuDecodeBytes = pendingUploadDecodedBytes + residentCpuMirrorBytes;
    }
    if (downloadedRawQueueBytes > this.peakCpuDownloadBytes) {
      this.peakCpuDownloadBytes = downloadedRawQueueBytes;
    }

    const withinBudget = totalAccountedGpuBytes <= this.gpuBudgetBytes;
    const gpuLedger: ClusterLodGpuMemoryLedger = {
      budgetBytes: this.gpuBudgetBytes,
      rootGeometryBytes: rDiag.rootResidentBytes,
      directoryAndMetadataBytes,
      activePublishedMeshBytes: pStats.activePublishedBytes,
      retiringMeshBytes: pStats.retiringMeshBytes,
      activeDetailSlotBytes: rDiag.activeDetailBytes,
      retiringSlotBytes: rDiag.retiringDetailBytes,
      inFlightStagingBytes: pStats.inFlightStagingBytes,
      totalAccountedGpuBytes,
      withinBudget,
    };
    const cpuLedger: ClusterLodCpuMemoryLedger = {
      downloadedRawQueueBytes,
      pendingUploadDecodedBytes,
      residentCpuMirrorBytes,
      totalAccountedCpuBytes,
    };

    return {
      gpuLedger,
      cpuLedger,
      gpuBudgetBytes: this.gpuBudgetBytes,
      gpuRootGeometryBytes: rDiag.rootResidentBytes,
      directoryAndMetadataBytes,
      gpuActivePublishedBytes: pStats.activePublishedBytes,
      gpuRetiringMeshBytes: pStats.retiringMeshBytes,
      gpuActiveDetailSlotBytes: rDiag.activeDetailBytes,
      gpuRetiringSlotBytes: rDiag.retiringDetailBytes,
      gpuInFlightStagingBytes: pStats.inFlightStagingBytes,
      totalGpuAccountedBytes: totalAccountedGpuBytes,
      cpuDecodeCacheBytes: pendingUploadDecodedBytes + residentCpuMirrorBytes,
      cpuDownloadBufferBytes: downloadedRawQueueBytes,
      totalSystemAccountedBytes,
      withinGpuBudget: withinBudget,
    };
  }

  private recordPageDemand(
    demandPriority: Map<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >,
    assetKey: string,
    generation: number,
    pageId: number,
    priority: number,
  ): void {
    const k = pageKey(assetKey, generation, pageId);
    setBoundedMap(this.lastNeededFrameByPage, k, this.currentFrame, this.maxTrackedHistoryEntries);
    const prev = demandPriority.get(k);
    if (prev === undefined || priority > prev.priority) {
      demandPriority.set(k, { assetKey, generation, pageId, priority });
      setBoundedMap(this.lastPriorityByPage, k, priority, this.maxTrackedHistoryEntries);
    }
  }

  private evaluateGroupViewsDemand(
    views: readonly ClusterLodStreamingDemandView[],
    worldCenter: readonly [number, number, number],
    maxScale: number,
    sphere: readonly [number, number, number, number],
    error: number,
  ): { readonly needed: boolean; readonly maxScore: number; readonly maxErrPx: number } {
    let maxScore = 0;
    let maxErrPx = 0;
    let needed = false;
    const wx = worldCenter[0] + sphere[0] * maxScale;
    const wy = worldCenter[1] + sphere[1] * maxScale;
    const wz = worldCenter[2] + sphere[2] * maxScale;
    const rad = sphere[3] * maxScale;
    for (const view of views) {
      const dist = Math.max(
        0.25,
        Math.hypot(wx - view.position[0], wy - view.position[1], wz - view.position[2]) - rad,
      );
      const errPx = (error * maxScale * view.lodScale) / dist;
      if (errPx <= view.targetPixelsPerEdge) continue;
      needed = true;
      const score = (errPx / Math.max(0.05, view.targetPixelsPerEdge)) * (view.weight ?? 1.0);
      maxScore = Math.max(maxScore, score);
      maxErrPx = Math.max(maxErrPx, errPx);
    }
    return { needed, maxScore, maxErrPx };
  }

  private evaluateCpuViewDemand(
    views: readonly ClusterLodStreamingDemandView[],
    instances: readonly ClusterLodStreamingInstance[],
    demandPriority: Map<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >,
  ): { readonly unsatisfiedGroups: number; readonly maxUnsatisfiedErrorPx: number } {
    let unsatisfiedGroups = 0;
    let maxUnsatisfiedErrorPx = 0;
    for (const inst of instances) {
      const rec = this.assets.get(inst.assetKey);
      if (rec === undefined) continue;
      const root = rec.rootPack;
      const residentPages = new Set<number>(
        this.publisher.getActiveSnapshot(inst.assetKey)?.activeDetailPages ?? [],
      );
      for (let g = 0; g < root.groups.length; g++) {
        const grp = root.groups[g];
        const reqPages = root.groupRequiredPages[g] ?? [];
        if (grp === undefined || reqPages.length === 0) continue;
        const evalRes = this.evaluateGroupViewsDemand(
          views,
          inst.worldCenter,
          inst.maxScale,
          grp.sphere,
          grp.error,
        );
        if (!evalRes.needed) continue;
        let allResident = true;
        for (const pid of reqPages) {
          if (!residentPages.has(pid)) allResident = false;
          this.recordPageDemand(
            demandPriority,
            inst.assetKey,
            root.generation,
            pid,
            evalRes.maxScore,
          );
        }
        if (!allResident) {
          unsatisfiedGroups++;
          maxUnsatisfiedErrorPx = Math.max(maxUnsatisfiedErrorPx, evalRes.maxErrPx);
        }
      }
    }
    return { unsatisfiedGroups, maxUnsatisfiedErrorPx };
  }

  private mergeExternalGpuRequests(
    gpuRequests: readonly ClusterLodExternalGpuPageRequest[] | undefined,
    demandPriority: Map<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >,
  ): number {
    if (gpuRequests === undefined) return 0;
    const unsatisfiedGpuPageKeys = new Set<string>();
    for (const req of gpuRequests) {
      const rec = this.assets.get(req.assetKey);
      if (rec === undefined || rec.rootPack.generation !== req.generation) continue;
      const k = pageKey(req.assetKey, req.generation, req.pageId);
      const isAlreadyActive =
        this.publisher.getActiveSnapshot(req.assetKey)?.activeDetailPages.includes(req.pageId) ===
        true;
      if (!isAlreadyActive) unsatisfiedGpuPageKeys.add(k);
      this.recordPageDemand(demandPriority, req.assetKey, req.generation, req.pageId, req.priority);
    }
    return unsatisfiedGpuPageKeys.size;
  }

  private decodeBoundedDownloadedPages(): {
    readonly decodedPages: number;
    readonly decodeCpuMs: number;
  } {
    let decodedPages = 0;
    let decodeCpuMs = 0;
    while (
      this.downloadedQueue.length > 0 &&
      decodedPages < this.maxDecodesPerFrame &&
      this.decodedQueue.length < this.maxQueuedDecodes
    ) {
      const item = this.downloadedQueue.shift();
      if (item === undefined) break;
      const rec = this.assets.get(item.assetKey);
      if (rec === undefined || rec.rootPack.generation !== item.generation) continue;
      if (this.residency.getPageState(item.assetKey, item.pageId) !== 'fetching') continue;
      const expectedDir = rec.rootPack.pageDirectory.find((d) => d.pageId === item.pageId);
      const t0 = performance.now();
      let decoded: ClusterLodStreamingDetailPageView | undefined;
      if (expectedDir !== undefined) {
        try {
          decoded = this.decoder.decodePage(item.rawBytes);
        } catch {
          decoded = undefined;
        }
      }
      const dt = performance.now() - t0;
      decodeCpuMs += dt;
      this.totalDecodeMs += dt;
      const matchesRequest =
        expectedDir !== undefined &&
        decoded !== undefined &&
        decoded.generation === item.generation &&
        decoded.pageId === item.pageId &&
        decoded.checksum === expectedDir.checksum &&
        decoded.vertexStrideBytes === rec.rootPack.vertexStrideBytes;
      if (!matchesRequest || decoded === undefined) {
        this.residency.markPageFetchFailed(item.assetKey, item.generation, item.pageId);
        this.totalFetchFailures++;
        this.mismatchedPageRejections++;
        continue;
      }
      decodedPages++;
      this.totalDecodeCount++;
      this.decodedQueue.push({
        assetKey: item.assetKey,
        generation: item.generation,
        pageId: item.pageId,
        decoded,
        fetchStartFrame: item.fetchStartFrame,
        fetchStartMs: item.fetchStartMs,
      });
    }
    return { decodedPages, decodeCpuMs };
  }

  private evictLruCandidate(
    demandPriority: ReadonlyMap<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >,
    minPriorityToBeat?: number,
  ): boolean {
    const candidates: {
      assetKey: string;
      pageId: number;
      neededNow: boolean;
      lastNeededFrame: number;
      priority: number;
    }[] = [];
    for (const rec of this.assets.values()) {
      for (const dir of rec.rootPack.pageDirectory) {
        if (this.residency.getPageState(rec.assetKey, dir.pageId) !== 'resident') continue;
        const k = pageKey(rec.assetKey, rec.rootPack.generation, dir.pageId);
        const neededNow = demandPriority.has(k);
        const lastNeededFrame = this.lastNeededFrameByPage.get(k) ?? 0;
        const resSince = this.residentSinceFrameByPage.get(k) ?? 0;
        const priority = demandPriority.get(k)?.priority ?? this.lastPriorityByPage.get(k) ?? 0;
        if (
          neededNow &&
          (minPriorityToBeat === undefined ||
            this.currentFrame - resSince < this.minResidentAgeFrames ||
            priority * 1.25 >= minPriorityToBeat)
        ) {
          continue;
        }
        candidates.push({
          assetKey: rec.assetKey,
          pageId: dir.pageId,
          neededNow,
          lastNeededFrame,
          priority,
        });
      }
    }
    candidates.sort((a, b) => {
      if (a.neededNow !== b.neededNow) return a.neededNow ? 1 : -1;
      if (a.lastNeededFrame !== b.lastNeededFrame) return a.lastNeededFrame - b.lastNeededFrame;
      return a.priority - b.priority;
    });
    const victim = candidates[0];
    if (victim === undefined || !this.residency.evictPage(victim.assetKey, victim.pageId)) {
      return false;
    }
    this.totalEvictions++;
    return true;
  }

  private trackUploadCompletion(
    visiblePromise: Promise<boolean>,
    k: string,
    fetchStartFrame: number,
    fetchStartMs: number,
  ): void {
    const p = visiblePromise
      .then((becameVisible) => {
        if (!becameVisible) return;
        this.totalUploadVisible++;
        setBoundedMap(
          this.residentSinceFrameByPage,
          k,
          this.currentFrame,
          this.maxTrackedHistoryEntries,
        );
        const waitFrames = Math.max(0, this.currentFrame - fetchStartFrame);
        const waitMs = Math.max(0, performance.now() - fetchStartMs);
        this.sumPageWaitFrames += waitFrames;
        this.maxPageWaitFrames = Math.max(this.maxPageWaitFrames, waitFrames);
        this.sumPageWaitMs += waitMs;
        this.maxPageWaitMs = Math.max(this.maxPageWaitMs, waitMs);
      })
      .finally(() => {
        this.activeUploadPromises.delete(p);
      });
    this.activeUploadPromises.add(p);
  }

  private submitBudgetedGpuUploads(
    demandPriority: ReadonlyMap<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >,
  ): {
    readonly submittedUploads: number;
    readonly uploadedBytesThisFrame: number;
    readonly evictedPages: number;
  } {
    let submittedUploads = 0;
    let uploadedBytesThisFrame = 0;
    let evictedPages = 0;
    const stillQueuedDecoded: PendingDecodedPage[] = [];

    this.decodedQueue.sort((a, b) => {
      const pa = demandPriority.get(pageKey(a.assetKey, a.generation, a.pageId))?.priority ?? 0;
      const pb = demandPriority.get(pageKey(b.assetKey, b.generation, b.pageId))?.priority ?? 0;
      return pb - pa;
    });

    while (this.decodedQueue.length > 0) {
      const item = this.decodedQueue.shift();
      if (item === undefined) break;
      const rec = this.assets.get(item.assetKey);
      if (rec === undefined || rec.rootPack.generation !== item.generation) continue;

      const k = pageKey(item.assetKey, item.generation, item.pageId);
      const itemDemand = demandPriority.get(k);
      if (itemDemand === undefined) {
        this.residency.markPageFetchFailed(item.assetKey, item.generation, item.pageId);
        continue;
      }

      const pageGeomBytes = item.decoded.vertexBytes.byteLength + item.decoded.indices.byteLength;
      if (pageGeomBytes > this.maxUploadBytesPerFrame) {
        this.residency.markPageFetchFailed(item.assetKey, item.generation, item.pageId);
        this.oversizedUploadRejections++;
        continue;
      }
      if (uploadedBytesThisFrame + pageGeomBytes > this.maxUploadBytesPerFrame) {
        stillQueuedDecoded.push(item);
        continue;
      }

      const activeSnapBytes =
        this.publisher.getActiveSnapshot(item.assetKey)?.residentGeometryBytes ?? 0;
      const projectedPeakAdd = pageGeomBytes * 3 + activeSnapBytes + rec.rootGeomBytes;
      while (
        (this.captureBudgetSnapshot().totalGpuAccountedBytes + projectedPeakAdd >
          this.gpuBudgetBytes ||
          this.residency.getDiagnostics().freeSlots === 0) &&
        this.evictLruCandidate(demandPriority, itemDemand.priority)
      ) {
        evictedPages++;
      }

      if (
        this.captureBudgetSnapshot().totalGpuAccountedBytes + projectedPeakAdd >
          this.gpuBudgetBytes ||
        this.residency.getDiagnostics().freeSlots === 0
      ) {
        stillQueuedDecoded.push(item);
        continue;
      }

      const sub = this.publisher.submitDecodedPageWithGpuFence(item.assetKey, item.decoded);
      if (!sub.accepted) {
        if (this.residency.getDiagnostics().freeSlots === 0) {
          stillQueuedDecoded.push(item);
        } else {
          this.residency.markPageFetchFailed(item.assetKey, item.generation, item.pageId);
          this.totalFetchFailures++;
        }
        continue;
      }
      submittedUploads++;
      this.totalUploadSubmits++;
      uploadedBytesThisFrame += pageGeomBytes;
      this.trackUploadCompletion(sub.visiblePromise, k, item.fetchStartFrame, item.fetchStartMs);
    }
    this.decodedQueue.push(...stillQueuedDecoded);
    return { submittedUploads, uploadedBytesThisFrame, evictedPages };
  }

  private publishBudgetedSnapshots(): number {
    let publishedAssets = 0;
    const candidates = this.residency.preparePendingSnapshots();
    for (const cand of candidates) {
      const curBudget = this.captureBudgetSnapshot();
      if (curBudget.totalGpuAccountedBytes + cand.residentGeometryBytes > this.gpuBudgetBytes) {
        continue;
      }
      if (this.publisher.publishSnapshot(cand).ok) {
        this.residency.commitPublishedSnapshot(cand);
        publishedAssets++;
      }
    }
    return publishedAssets;
  }

  private enqueueAsyncPageFetch(
    assetKey: string,
    generation: number,
    dir: ClusterLodStreamingPageDirEntryView,
    k: string,
  ): void {
    if (this.fetchedHistory.has(k)) {
      this.repeatFetchCount++;
    } else {
      addBoundedSet(this.fetchedHistory, k, this.maxTrackedHistoryEntries);
    }
    this.inFlightFetches.add(k);
    this.totalFetchStarts++;
    const fetchStartFrame = this.currentFrame;
    const fetchStartMs = performance.now();

    const fp = this.fetcher
      .fetchPageBytes(assetKey, generation, dir)
      .then((rawBytes) => {
        this.totalFetchCompletions++;
        if (this.downloadedQueue.length >= this.maxQueuedDownloads) {
          this.residency.markPageFetchFailed(assetKey, generation, dir.pageId);
          this.totalFetchFailures++;
          return;
        }
        this.downloadedQueue.push({
          assetKey,
          generation,
          pageId: dir.pageId,
          rawBytes,
          fetchStartFrame,
          fetchStartMs,
        });
      })
      .catch(() => {
        this.totalFetchFailures++;
        this.residency.markPageFetchFailed(assetKey, generation, dir.pageId);
      })
      .finally(() => {
        this.inFlightFetches.delete(k);
        this.activeFetchPromises.delete(fp);
      });
    this.activeFetchPromises.add(fp);
  }

  private startBoundedAsyncFetches(
    sortedDemand: readonly {
      readonly assetKey: string;
      readonly generation: number;
      readonly pageId: number;
      readonly priority: number;
    }[],
  ): number {
    const preFetchBudget = this.captureBudgetSnapshot();
    const backlogFull =
      this.downloadedQueue.length >= this.maxQueuedDownloads ||
      preFetchBudget.cpuLedger.downloadedRawQueueBytes >= this.maxCpuDownloadBufferBytes ||
      this.decodedQueue.length >= this.maxQueuedDecodes ||
      preFetchBudget.cpuLedger.pendingUploadDecodedBytes >= this.maxCpuPendingDecodeBytes;
    if (backlogFull) return 0;

    let startedFetches = 0;
    for (const req of sortedDemand) {
      if (
        startedFetches >= this.maxFetchesPerFrame ||
        this.inFlightFetches.size >= this.maxConcurrentFetches ||
        this.downloadedQueue.length + this.inFlightFetches.size >= this.maxQueuedDownloads
      ) {
        break;
      }
      const k = pageKey(req.assetKey, req.generation, req.pageId);
      if (
        this.inFlightFetches.has(k) ||
        this.residency.getPageState(req.assetKey, req.pageId) !== 'absent'
      ) {
        continue;
      }
      const rec = this.assets.get(req.assetKey);
      const dir = rec?.rootPack.pageDirectory.find((d) => d.pageId === req.pageId);
      if (rec === undefined || dir === undefined) continue;
      if (
        dir.vertexCount * rec.rootPack.vertexStrideBytes + dir.indexCount * 4 >
        this.maxUploadBytesPerFrame
      ) {
        this.oversizedUploadRejections++;
        continue;
      }
      if (!this.residency.markPageFetching(req.assetKey, req.generation, req.pageId)) continue;
      this.enqueueAsyncPageFetch(req.assetKey, req.generation, dir, k);
      startedFetches++;
    }
    return startedFetches;
  }

  /**
   * Executes one streaming tick:
   * 1. Evaluates deduplicated multi-view/multi-instance page demand (plus optional GPU request feed);
   * 2. Decodes bounded downloaded pages while verifying requested `(generation, pageId, checksum)`;
   * 3. Runs LRU eviction of unneeded/lower-priority detail pages within full GPU budget;
   * 4. Submits bounded GPU transfers strictly respecting hard `maxUploadBytesPerFrame` and
   *    full GPU peak budget (including expansion & subsequent shrink-republish peak);
   * 5. Atomically publishes dirty assets only when peak GPU bytes fit `gpuBudgetBytes`;
   * 6. Starts bounded async fetches respecting download/decode backlog caps.
   */
  stepFrame(input: {
    readonly frameId: number;
    readonly views: readonly ClusterLodStreamingDemandView[];
    readonly instances: readonly ClusterLodStreamingInstance[];
    /** Optional deduplicated page requests emitted by the GPU multi-view request kernel. */
    readonly gpuRequests?: readonly ClusterLodExternalGpuPageRequest[] | undefined;
  }): ClusterLodStreamingFrameReport {
    this.currentFrame = Math.max(this.currentFrame, input.frameId | 0);
    this.totalFrames++;
    this.publisher.beginFrame(this.currentFrame);
    if (this.firstPlayableFrame === 0 && this.assets.size > 0) {
      this.firstPlayableFrame = this.currentFrame;
    }

    const demandPriority = new Map<
      string,
      { assetKey: string; generation: number; pageId: number; priority: number }
    >();
    const { unsatisfiedGroups, maxUnsatisfiedErrorPx } = this.evaluateCpuViewDemand(
      input.views,
      input.instances,
      demandPriority,
    );
    const unsatisfiedGpuRequestedPages = this.mergeExternalGpuRequests(
      input.gpuRequests,
      demandPriority,
    );
    const sortedDemand = Array.from(demandPriority.values()).sort(
      (a, b) => b.priority - a.priority,
    );

    const { decodedPages, decodeCpuMs } = this.decodeBoundedDownloadedPages();

    let evictedPages = 0;
    if (this.decodedQueue.length > 0 || unsatisfiedGroups > 0 || unsatisfiedGpuRequestedPages > 0) {
      while (this.evictLruCandidate(demandPriority, undefined)) evictedPages++;
    }

    const uploadRes = this.submitBudgetedGpuUploads(demandPriority);
    evictedPages += uploadRes.evictedPages;
    const publishedAssets = this.publishBudgetedSnapshots();
    const startedFetches = this.startBoundedAsyncFetches(sortedDemand);

    const budget = this.captureBudgetSnapshot();
    if (!budget.withinGpuBudget) this.budgetViolationFrames++;

    return {
      frameId: this.currentFrame,
      demandedPages: sortedDemand.length,
      unsatisfiedGroups,
      unsatisfiedGpuRequestedPages,
      maxUnsatisfiedErrorPx,
      targetErrorMet: unsatisfiedGroups === 0 && unsatisfiedGpuRequestedPages === 0,
      startedFetches,
      decodedPages,
      submittedUploads: uploadRes.submittedUploads,
      uploadedBytesThisFrame: uploadRes.uploadedBytesThisFrame,
      evictedPages,
      publishedAssets,
      decodeCpuMs,
      budget,
    };
  }

  getSummary(): ClusterLodStreamingTelemetrySummary {
    const waitDiv = Math.max(1, this.totalUploadVisible);
    return {
      totalFrames: this.totalFrames,
      firstPlayableFrame: this.firstPlayableFrame,
      totalFetchStarts: this.totalFetchStarts,
      totalFetchCompletions: this.totalFetchCompletions,
      totalFetchFailures: this.totalFetchFailures,
      mismatchedPageRejections: this.mismatchedPageRejections,
      oversizedUploadRejections: this.oversizedUploadRejections,
      rootBudgetRejections: this.rootBudgetRejections,
      repeatFetchCount: this.repeatFetchCount,
      repeatFetchRate:
        this.totalFetchStarts > 0
          ? Number((this.repeatFetchCount / this.totalFetchStarts).toFixed(4))
          : 0,
      totalDecodeCount: this.totalDecodeCount,
      totalDecodeMs: Number(this.totalDecodeMs.toFixed(3)),
      totalUploadSubmits: this.totalUploadSubmits,
      totalUploadVisible: this.totalUploadVisible,
      totalEvictions: this.totalEvictions,
      avgPageWaitFrames: Number((this.sumPageWaitFrames / waitDiv).toFixed(2)),
      maxPageWaitFrames: this.maxPageWaitFrames,
      avgPageWaitMs: Number((this.sumPageWaitMs / waitDiv).toFixed(3)),
      maxPageWaitMs: this.maxPageWaitMs,
      peakGpuTotalBytes: this.peakGpuTotalBytes,
      peakDirectoryBytes: this.peakDirectoryBytes,
      peakActivePublishedBytes: this.peakActivePublishedBytes,
      peakRetiringBytes: this.peakRetiringBytes,
      peakStagingBytes: this.peakStagingBytes,
      peakCpuDecodeBytes: this.peakCpuDecodeBytes,
      peakCpuDownloadBytes: this.peakCpuDownloadBytes,
      budgetViolationFrames: this.budgetViolationFrames,
    };
  }
}
