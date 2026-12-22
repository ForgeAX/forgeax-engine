// Stage 2A real on-demand Cluster LOD page residency, atomic group publication,
// physical slot pool with in-flight frame retirement fence, generation isolation,
// device-recovery root-first restore, and corrupt/over-budget root substitute fallback.
//
// Zero overhead when unused: non-streamed Cluster LOD assets never instantiate this manager.

import { buildStreamingSnapshotMaterialFallback } from './cluster-lod-multimaterial.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
  type ClusterLodAssetTables,
  type ClusterLodFallbackSubmeshItem,
  type ClusterLodMaterialRangeItem,
} from './cluster-lod-types.js';

export type ClusterLodPageResidencyState =
  | 'absent'
  | 'fetching'
  | 'decoded'
  | 'uploaded-pending-fence'
  | 'resident'
  | 'evicting-in-flight';

export type ClusterLodRootAdmissionFailureReason =
  | 'corrupt-root-pack'
  | 'root-budget-exceeded'
  | 'invalid-root-geometry';

export interface ClusterLodStreamingPageDirEntryView {
  readonly pageId: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly checksum: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly clusterCount: number;
}

export interface ClusterLodStreamingRootClusterView {
  readonly clusterId: number;
  readonly producer: number;
  readonly consumer: number;
  readonly localFirstIndex: number;
  readonly indexCount: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface ClusterLodStreamingGroupView {
  readonly sphere: readonly [number, number, number, number];
  readonly error: number;
  readonly inputFirst: number;
  readonly inputCount: number;
  readonly flags: number;
}

export interface ClusterLodStreamingLevelView {
  readonly firstGroup: number;
  readonly groupCount: number;
}

export interface ClusterLodStreamingClusterView {
  readonly producer: number;
  readonly consumer: number;
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly bounds: readonly [number, number, number, number];
}

export interface ClusterLodStreamingRootPackView {
  readonly generation: number;
  readonly vertexStrideBytes: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly boundsSphere: readonly [number, number, number, number];
  readonly groupCount: number;
  readonly levelCount: number;
  readonly totalClusterCount: number;
  readonly inputCount: number;
  readonly rootVertexCount: number;
  readonly rootIndexCount: number;
  readonly rootClusters: readonly ClusterLodStreamingRootClusterView[];
  readonly rootVertexBytes: Uint8Array;
  readonly rootIndices: Uint32Array;
  readonly groups: readonly ClusterLodStreamingGroupView[];
  readonly levels: readonly ClusterLodStreamingLevelView[];
  readonly clusters: readonly ClusterLodStreamingClusterView[];
  readonly inputs: Uint32Array;
  readonly pageDirectory: readonly ClusterLodStreamingPageDirEntryView[];
  readonly groupRequiredPages: readonly (readonly number[])[];
  readonly clusterPageIds: Int32Array;
  readonly materialSlots?: readonly number[] | undefined;
  readonly rootFallbackIndices?: Uint32Array | undefined;
  readonly rootFallbackSubmeshes?: readonly ClusterLodFallbackSubmeshItem[] | undefined;
  readonly clusterMaterialRanges?: readonly (readonly ClusterLodMaterialRangeItem[])[] | undefined;
}

export interface ClusterLodStreamingDetailPageView {
  readonly generation: number;
  readonly pageId: number;
  readonly vertexStrideBytes: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly checksum: number;
  readonly clusters: readonly {
    readonly clusterId: number;
    readonly localFirstIndex: number;
    readonly indexCount: number;
  }[];
  readonly vertexBytes: Uint8Array;
  readonly indices: Uint32Array;
}

export interface ClusterLodPublishedStreamingSnapshot {
  readonly assetKey: string;
  readonly assetGeneration: number;
  readonly publishedGeneration: number;
  readonly activeDetailPages: readonly number[];
  readonly expandedGroupCount: number;
  readonly totalGroupCount: number;
  readonly vertexCount: number;
  readonly vertexBytes: Uint8Array;
  readonly tables: ClusterLodAssetTables;
  readonly residentGeometryBytes: number;
}

export interface ClusterLodStreamingSlotRecord {
  readonly slotId: number;
  assetKey: string | undefined;
  assetGeneration: number;
  pageId: number;
  bytes: number;
  state: 'free' | 'active' | 'retiring';
  lastReaderFrame: number;
  retiredAtFrame: number;
}

export interface ClusterLodReclaimedSlotEvent {
  readonly slotId: number;
  readonly prevAssetKey: string | undefined;
  readonly prevAssetGeneration: number;
  readonly prevPageId: number;
  readonly lastReaderFrame: number;
  readonly retiredAtFrame: number;
  readonly reclaimedAtFrame: number;
}

export interface ClusterLodStreamingResidencyDiagnostics {
  readonly rootBudgetBytes: number;
  readonly rootResidentBytes: number;
  readonly detailSlotCapacity: number;
  readonly activeSlots: number;
  readonly retiringSlots: number;
  readonly freeSlots: number;
  readonly activeDetailBytes: number;
  readonly retiringDetailBytes: number;
  readonly peakResidentGeometryBytes: number;
  readonly completedFrame: number;
  readonly stalePageRejections: number;
  readonly staleFenceRejections: number;
  readonly duplicateOrInvalidStateRejections: number;
  readonly failedUploadFences: number;
  readonly checksumOrDecodeRejections: number;
  readonly substituteActivations: number;
  readonly deviceRecoveries: number;
  readonly lastSubstituteReason?: string | undefined;
}

interface TrackedPageEntry {
  readonly pageId: number;
  state: ClusterLodPageResidencyState;
  decoded?: ClusterLodStreamingDetailPageView | undefined;
  slotId: number;
  uploadToken: number;
  bytes: number;
  failedAttempts: number;
  lastTouchedFrame: number;
}

interface TrackedStreamedAsset {
  readonly assetKey: string;
  rootPack: ClusterLodStreamingRootPackView;
  readonly rootBytes: number;
  readonly pages: Map<number, TrackedPageEntry>;
  publishedGeneration: number;
  dirtyPublication: boolean;
  lastPublished?: ClusterLodPublishedStreamingSnapshot | undefined;
  usingSubstitute: boolean;
  substituteReason?: string | undefined;
}

export interface ClusterLodStreamingResidencyOptions {
  /** Maximum root pack geometry budget in bytes. Default 64 MiB. */
  readonly rootBudgetBytes?: number | undefined;
  /** Number of physical detail page slots managed with in-flight retirement fencing. Default 128. */
  readonly physicalSlotCount?: number | undefined;
}

export type ClusterLodRootAdmissionResult =
  | {
      readonly ok: true;
      readonly usedSubstitute: false;
      readonly snapshot: ClusterLodPublishedStreamingSnapshot;
    }
  | {
      readonly ok: true;
      readonly usedSubstitute: true;
      readonly reason: ClusterLodRootAdmissionFailureReason;
      readonly detail: string;
      readonly snapshot: ClusterLodPublishedStreamingSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason: ClusterLodRootAdmissionFailureReason;
      readonly detail: string;
    };

export type ClusterLodPreparedRootAdmission =
  | {
      readonly ok: true;
      readonly usedSubstitute: false;
      readonly snapshot: ClusterLodPublishedStreamingSnapshot;
      commit(): void;
    }
  | {
      readonly ok: true;
      readonly usedSubstitute: true;
      readonly reason: ClusterLodRootAdmissionFailureReason;
      readonly detail: string;
      readonly snapshot: ClusterLodPublishedStreamingSnapshot;
      commit(): void;
    }
  | {
      readonly ok: false;
      readonly reason: ClusterLodRootAdmissionFailureReason;
      readonly detail: string;
    };

/**
 * Real GPU-synchronized page residency, atomic group publication, and safe physical-slot
 * retirement manager for Stage 2A/2B Cluster LOD streaming.
 */
export class ClusterLodStreamingResidencyManager {
  private readonly rootBudgetBytes: number;
  private readonly slots: ClusterLodStreamingSlotRecord[];
  private activeSlotLimit: number;
  private readonly reclaimedSlotHistory: ClusterLodReclaimedSlotEvent[] = [];
  private totalReclaimedPhysicalSlots = 0;
  private readonly assets = new Map<string, TrackedStreamedAsset>();
  private currentFrame = 0;
  private completedFrame = 0;
  private explicitReaderTracking = false;
  private globalPublishedGen = 0;
  private nextUploadToken = 0;
  private rootResidentBytes = 0;
  private peakResidentGeometryBytes = 0;
  private stalePageRejections = 0;
  private staleFenceRejections = 0;
  private duplicateOrInvalidStateRejections = 0;
  private failedUploadFences = 0;
  private checksumOrDecodeRejections = 0;
  private substituteActivations = 0;
  private deviceRecoveries = 0;
  private lastSubstituteReason: string | undefined;

  constructor(options?: ClusterLodStreamingResidencyOptions) {
    this.rootBudgetBytes = Math.max(1024, options?.rootBudgetBytes ?? 64 * 1024 * 1024);
    const slotCount = Math.max(1, options?.physicalSlotCount ?? 128);
    this.activeSlotLimit = slotCount;
    this.slots = Array.from({ length: slotCount }, (_, slotId) => ({
      slotId,
      assetKey: undefined,
      assetGeneration: 0,
      pageId: -1,
      bytes: 0,
      state: 'free',
      lastReaderFrame: 0,
      retiredAtFrame: 0,
    }));
  }

  setActivePhysicalSlotLimit(limit: number | undefined): void {
    this.activeSlotLimit =
      limit !== undefined && Number.isFinite(limit) && limit >= 1
        ? Math.min(this.slots.length, Math.trunc(limit))
        : this.slots.length;
  }

  getActivePhysicalSlotLimit(): number {
    return this.activeSlotLimit;
  }

  beginFrame(frameId: number): void {
    this.currentFrame = Math.max(this.currentFrame, frameId | 0);
  }

  /**
   * Records that submitted GPU frame `frameId` actually bound the currently published
   * snapshots (and their active detail page slots).
   */
  setExplicitReaderTracking(enabled: boolean): void {
    this.explicitReaderTracking = enabled;
  }

  recordReaderFrame(frameId: number, assetKeys?: ReadonlySet<string>): void {
    this.explicitReaderTracking = true;
    const f = frameId | 0;
    if (f <= 0) return;
    for (const slot of this.slots) {
      if (
        slot.state === 'active' &&
        slot.assetKey !== undefined &&
        (assetKeys === undefined || assetKeys.has(slot.assetKey))
      ) {
        const snap = this.assets.get(slot.assetKey)?.lastPublished;
        if (snap?.activeDetailPages.includes(slot.pageId)) {
          slot.lastReaderFrame = Math.max(slot.lastReaderFrame, f);
        }
      }
    }
  }

  getReclaimedSlotHistory(): readonly ClusterLodReclaimedSlotEvent[] {
    return [...this.reclaimedSlotHistory];
  }

  getTotalReclaimedSlots(): number {
    return this.totalReclaimedPhysicalSlots;
  }

  /**
   * Advances GPU completion fence: retiring physical slots pinned by in-flight frames
   * `<= completedFrame` become free for safe reuse only after this notification.
   */
  onFrameCompleted(completedFrame: number): number {
    this.completedFrame = Math.max(this.completedFrame, completedFrame | 0);
    let reclaimed = 0;
    for (const slot of this.slots) {
      if (slot.state === 'retiring' && slot.retiredAtFrame <= this.completedFrame) {
        this.totalReclaimedPhysicalSlots += 1;
        this.reclaimedSlotHistory.push({
          slotId: slot.slotId,
          prevAssetKey: slot.assetKey,
          prevAssetGeneration: slot.assetGeneration,
          prevPageId: slot.pageId,
          lastReaderFrame: slot.lastReaderFrame,
          retiredAtFrame: slot.retiredAtFrame,
          reclaimedAtFrame: this.completedFrame,
        });
        if (this.reclaimedSlotHistory.length > 128) this.reclaimedSlotHistory.shift();
        slot.state = 'free';
        slot.assetKey = undefined;
        slot.assetGeneration = 0;
        slot.pageId = -1;
        slot.bytes = 0;
        slot.lastReaderFrame = 0;
        slot.retiredAtFrame = 0;
        reclaimed++;
      }
    }
    return reclaimed;
  }

  private retireSlot(slotId: number, retireFrame: number): void {
    const slot = this.slots[slotId];
    if (slot === undefined || slot.state !== 'active') return;
    const effectiveLastReader =
      this.explicitReaderTracking || slot.lastReaderFrame > 0 ? slot.lastReaderFrame : retireFrame;
    if (effectiveLastReader <= this.completedFrame) {
      if (effectiveLastReader > 0) {
        this.totalReclaimedPhysicalSlots += 1;
        this.reclaimedSlotHistory.push({
          slotId: slot.slotId,
          prevAssetKey: slot.assetKey,
          prevAssetGeneration: slot.assetGeneration,
          prevPageId: slot.pageId,
          lastReaderFrame: slot.lastReaderFrame,
          retiredAtFrame: effectiveLastReader,
          reclaimedAtFrame: this.completedFrame,
        });
        if (this.reclaimedSlotHistory.length > 128) this.reclaimedSlotHistory.shift();
      }
      slot.state = 'free';
      slot.assetKey = undefined;
      slot.assetGeneration = 0;
      slot.pageId = -1;
      slot.bytes = 0;
      slot.lastReaderFrame = 0;
      slot.retiredAtFrame = 0;
      return;
    }
    slot.state = 'retiring';
    slot.retiredAtFrame = effectiveLastReader;
  }

  private allocatePhysicalSlot(
    assetKey: string,
    assetGeneration: number,
    pageId: number,
    bytes: number,
  ): number {
    for (let i = 0; i < this.activeSlotLimit; i++) {
      const slot = this.slots[i];
      if (slot !== undefined && slot.state === 'free') {
        slot.state = 'active';
        slot.assetKey = assetKey;
        slot.assetGeneration = assetGeneration;
        slot.pageId = pageId;
        slot.bytes = bytes;
        slot.lastReaderFrame = 0;
        slot.retiredAtFrame = 0;
        return slot.slotId;
      }
    }
    return -1;
  }

  private computeRootPackBytes(root: ClusterLodStreamingRootPackView): number {
    return root.rootVertexBytes.byteLength + root.rootIndices.byteLength;
  }

  /**
   * Two-phase transactional Root Pack admission: validates budget/corruption and builds the
   * candidate snapshot WITHOUT mutating active asset generation, slots, or upload tokens until
   * `commit()` is invoked (after GPU publication succeeds). If publication fails and `commit()`
   * is not called, the previous generation and all its slots/requests stay completely intact.
   */
  prepareRootPackAdmission(
    assetKey: string,
    rootPack: ClusterLodStreamingRootPackView | undefined,
    options?: {
      readonly corruptionError?: string | undefined;
      readonly substituteRootPack?: ClusterLodStreamingRootPackView | undefined;
    },
  ): ClusterLodPreparedRootAdmission {
    const failWithSubstitute = (
      reason: ClusterLodRootAdmissionFailureReason,
      detail: string,
    ): ClusterLodPreparedRootAdmission => {
      if (options?.substituteRootPack !== undefined) {
        const subBytes = this.computeRootPackBytes(options.substituteRootPack);
        const existing = this.assets.get(assetKey);
        const oldBytes = existing?.rootBytes ?? 0;
        if (this.rootResidentBytes - oldBytes + subBytes <= this.rootBudgetBytes) {
          const prepared = this.prepareRootInternal(
            assetKey,
            options.substituteRootPack,
            true,
            `${reason}: ${detail}`,
          );
          return {
            ok: true,
            usedSubstitute: true,
            reason,
            detail,
            snapshot: prepared.snapshot,
            commit: () => {
              this.lastSubstituteReason = `${reason}: ${detail}`;
              this.substituteActivations++;
              prepared.commit();
            },
          };
        }
      }
      this.lastSubstituteReason = `${reason}: ${detail}`;
      return { ok: false, reason, detail };
    };

    if (rootPack === undefined || options?.corruptionError !== undefined) {
      return failWithSubstitute(
        'corrupt-root-pack',
        options?.corruptionError ?? 'Missing or undecodable root pack',
      );
    }
    if (rootPack.rootVertexCount <= 0 || rootPack.rootClusters.length === 0) {
      return failWithSubstitute(
        'invalid-root-geometry',
        'Root pack contains zero drawable root vertices or clusters',
      );
    }
    const newBytes = this.computeRootPackBytes(rootPack);
    const existing = this.assets.get(assetKey);
    const oldBytes = existing?.rootBytes ?? 0;
    if (this.rootResidentBytes - oldBytes + newBytes > this.rootBudgetBytes) {
      return failWithSubstitute(
        'root-budget-exceeded',
        `Root bytes ${newBytes} exceeds remaining budget ${this.rootBudgetBytes - (this.rootResidentBytes - oldBytes)}`,
      );
    }
    const prepared = this.prepareRootInternal(assetKey, rootPack, false, undefined);
    return {
      ok: true,
      usedSubstitute: false,
      snapshot: prepared.snapshot,
      commit: prepared.commit,
    };
  }

  /**
   * Admits an independently decoded Root Pack (`R`) so the asset can render immediately
   * without touching any detail page. Rejects corrupt or over-budget root packs and
   * optionally activates an explicit substitute root pack while reporting the failure reason.
   */
  admitRootPack(
    assetKey: string,
    rootPack: ClusterLodStreamingRootPackView | undefined,
    options?: {
      readonly corruptionError?: string | undefined;
      readonly substituteRootPack?: ClusterLodStreamingRootPackView | undefined;
    },
  ): ClusterLodRootAdmissionResult {
    const prep = this.prepareRootPackAdmission(assetKey, rootPack, options);
    if (!prep.ok) return prep;
    prep.commit();
    if (prep.usedSubstitute) {
      return {
        ok: true,
        usedSubstitute: true,
        reason: prep.reason,
        detail: prep.detail,
        snapshot: prep.snapshot,
      };
    }
    return { ok: true, usedSubstitute: false, snapshot: prep.snapshot };
  }

  private prepareRootInternal(
    assetKey: string,
    rootPack: ClusterLodStreamingRootPackView,
    usingSubstitute: boolean,
    substituteReason: string | undefined,
  ): {
    readonly snapshot: ClusterLodPublishedStreamingSnapshot;
    commit(): void;
  } {
    const rootBytes = this.computeRootPackBytes(rootPack);
    const pages = new Map<number, TrackedPageEntry>();
    for (const dir of rootPack.pageDirectory) {
      pages.set(dir.pageId, {
        pageId: dir.pageId,
        state: 'absent',
        slotId: -1,
        uploadToken: 0,
        bytes: 0,
        failedAttempts: 0,
        lastTouchedFrame: this.currentFrame,
      });
    }
    const rec: TrackedStreamedAsset = {
      assetKey,
      rootPack,
      rootBytes,
      pages,
      publishedGeneration: this.globalPublishedGen + 1,
      dirtyPublication: true,
      usingSubstitute,
      substituteReason,
    };
    const snap = this.buildAssetSnapshot(rec);
    return {
      snapshot: snap,
      commit: () => {
        const existing = this.assets.get(assetKey);
        if (existing !== undefined) {
          for (const p of existing.pages.values()) {
            if (p.slotId >= 0) {
              this.retireSlot(p.slotId, this.currentFrame);
            }
          }
          this.rootResidentBytes = Math.max(0, this.rootResidentBytes - existing.rootBytes);
        }
        this.rootResidentBytes += rootBytes;
        this.nextUploadToken++;
        this.assets.set(assetKey, rec);
        this.commitPublishedSnapshot(snap);
        const totalNow = this.computeCurrentResidentGeometryBytes();
        if (totalNow > this.peakResidentGeometryBytes) {
          this.peakResidentGeometryBytes = totalNow;
        }
      },
    };
  }

  getPageState(assetKey: string, pageId: number): ClusterLodPageResidencyState {
    return this.assets.get(assetKey)?.pages.get(pageId)?.state ?? 'absent';
  }

  getPhysicalSlotForPage(assetKey: string, pageId: number): number {
    return this.assets.get(assetKey)?.pages.get(pageId)?.slotId ?? -1;
  }

  getActiveUploadToken(assetKey: string, pageId: number): number {
    const p = this.assets.get(assetKey)?.pages.get(pageId);
    if (p === undefined || p.state !== 'uploaded-pending-fence') return 0;
    return p.uploadToken;
  }

  getSlotSnapshot(): readonly ClusterLodStreamingSlotRecord[] {
    return this.slots.map((s) => ({ ...s }));
  }

  /** Moment 1: Request/Fetch started for `(assetKey, generation, pageId)`. */
  markPageFetching(assetKey: string, generation: number, pageId: number): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== generation) {
      this.stalePageRejections++;
      return false;
    }
    const p = asset.pages.get(pageId);
    if (p === undefined || p.state !== 'absent') return false;
    p.state = 'fetching';
    p.lastTouchedFrame = this.currentFrame;
    return true;
  }

  /** Records a transient I/O or decode failure and returns page to `'absent'` for retry. */
  markPageFetchFailed(assetKey: string, generation: number, pageId: number): void {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== generation) {
      this.stalePageRejections++;
      return;
    }
    const p = asset.pages.get(pageId);
    if (p === undefined) return;
    p.failedAttempts++;
    if (p.state === 'fetching' || p.state === 'decoded') {
      p.state = 'absent';
      p.decoded = undefined;
    }
  }

  /**
   * Moment 2: Page fetched & decoded on CPU (NOT yet uploaded/visible on GPU -> still draws R!).
   * Rejects stale generations, duplicate deliveries for already-decoded/uploading/resident pages
   * (preventing slot leaks), or mismatched checksums/pageIds cleanly.
   */
  onPageDecoded(assetKey: string, page: ClusterLodStreamingDetailPageView): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== page.generation) {
      this.stalePageRejections++;
      return false;
    }
    const dir = asset.rootPack.pageDirectory.find((d) => d.pageId === page.pageId);
    const p = asset.pages.get(page.pageId);
    if (dir === undefined || p === undefined) {
      this.checksumOrDecodeRejections++;
      return false;
    }
    if ((p.state !== 'absent' && p.state !== 'fetching') || p.slotId >= 0) {
      this.duplicateOrInvalidStateRejections++;
      return false;
    }
    if (
      dir.checksum !== page.checksum ||
      page.vertexStrideBytes !== asset.rootPack.vertexStrideBytes
    ) {
      this.checksumOrDecodeRejections++;
      p.failedAttempts++;
      p.state = 'absent';
      p.decoded = undefined;
      return false;
    }
    p.decoded = page;
    p.state = 'decoded';
    p.lastTouchedFrame = this.currentFrame;
    return true;
  }

  /**
   * Moment 3: GPU buffer/slot upload submitted, waiting for GPU visibility fence
   * (`uploaded-pending-fence` -> STILL draws R until `markPageUploadVisible`!).
   */
  markPageUploadSubmitted(assetKey: string, generation: number, pageId: number): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== generation) {
      this.stalePageRejections++;
      return false;
    }
    const p = asset.pages.get(pageId);
    if (p === undefined || p.state !== 'decoded' || p.decoded === undefined || p.slotId >= 0) {
      this.duplicateOrInvalidStateRejections++;
      return false;
    }
    const bytes = p.decoded.vertexBytes.byteLength + p.decoded.indices.byteLength;
    const slotId = this.allocatePhysicalSlot(assetKey, generation, pageId, bytes);
    if (slotId < 0) return false; // No free physical slot yet (retiring slots still in flight!)
    p.slotId = slotId;
    p.uploadToken = ++this.nextUploadToken;
    p.bytes = bytes;
    p.state = 'uploaded-pending-fence';
    p.lastTouchedFrame = this.currentFrame;
    return true;
  }

  /**
   * Moment 4: GPU upload fence satisfied -> page becomes `'resident'`, making dependent groups
   * eligible for atomic publication on the next `publishPendingSnapshots()` commit.
   * When `expectedUploadToken` is supplied, stale fences from evicted/recovered uploads of the
   * same generation are strictly rejected.
   */
  markPageUploadVisible(
    assetKey: string,
    generation: number,
    pageId: number,
    expectedUploadToken?: number,
  ): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== generation) {
      this.stalePageRejections++;
      return false;
    }
    const p = asset.pages.get(pageId);
    if (p === undefined || p.state !== 'uploaded-pending-fence') {
      if (expectedUploadToken !== undefined) this.staleFenceRejections++;
      return false;
    }
    if (expectedUploadToken !== undefined && p.uploadToken !== expectedUploadToken) {
      this.staleFenceRejections++;
      return false;
    }
    p.state = 'resident';
    p.uploadToken = 0;
    p.lastTouchedFrame = this.currentFrame;
    asset.dirtyPublication = true;
    return true;
  }

  /**
   * Rolls back a rejected/failed GPU upload fence so the never-published physical slot is
   * reclaimed immediately and the page returns to `'absent'` ready for retry.
   * Stale tokens from earlier uploads are ignored so a newer upload is never disturbed.
   */
  markPageUploadFailed(
    assetKey: string,
    generation: number,
    pageId: number,
    expectedUploadToken?: number,
  ): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined || asset.rootPack.generation !== generation) {
      this.stalePageRejections++;
      return false;
    }
    const p = asset.pages.get(pageId);
    if (p === undefined || p.state !== 'uploaded-pending-fence') {
      if (expectedUploadToken !== undefined) this.staleFenceRejections++;
      return false;
    }
    if (expectedUploadToken !== undefined && p.uploadToken !== expectedUploadToken) {
      this.staleFenceRejections++;
      return false;
    }
    if (p.slotId >= 0) {
      const slot = this.slots[p.slotId];
      if (slot !== undefined && slot.state === 'active') {
        // Safe to free immediately: page was never published/resident, so no draw pass read it.
        slot.state = 'free';
        slot.assetKey = undefined;
        slot.assetGeneration = 0;
        slot.pageId = -1;
        slot.bytes = 0;
        slot.lastReaderFrame = 0;
        slot.retiredAtFrame = 0;
      }
      p.slotId = -1;
    }
    p.uploadToken = 0;
    p.bytes = 0;
    p.decoded = undefined;
    p.failedAttempts++;
    p.state = 'absent';
    this.failedUploadFences++;
    return true;
  }

  /**
   * Evicts a resident detail page: next publication immediately reverts dependent groups back to
   * coarse `R`, while pinning the evicted physical slot in `'retiring'` until `onFrameCompleted`
   * confirms the last in-flight frame referencing `currentFrame` has finished reading it.
   */
  evictPage(assetKey: string, pageId: number): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined) return false;
    const p = asset.pages.get(pageId);
    if (p === undefined || (p.state !== 'resident' && p.state !== 'uploaded-pending-fence')) {
      return false;
    }
    if (p.slotId >= 0) {
      this.retireSlot(p.slotId, this.currentFrame);
      p.slotId = -1;
    }
    p.uploadToken = 0;
    this.nextUploadToken++;
    p.bytes = 0;
    p.decoded = undefined;
    p.state = 'absent';
    asset.dirtyPublication = true;
    return true;
  }

  /**
   * Device-loss recovery: drops all GPU detail pages immediately and republishes ONLY Root Packs
   * (`R`) first so rendering resumes immediately while detail pages re-stream cleanly.
   */
  /**
   * Resets detail pages and physical slots for device recovery and returns uncommitted Root Pack
   * snapshots (each asset stays `dirtyPublication = true` until `commitPublishedSnapshot`).
   */
  prepareDeviceRecoveryRootSnapshots(): ClusterLodPublishedStreamingSnapshot[] {
    this.deviceRecoveries++;
    this.nextUploadToken++;
    for (const slot of this.slots) {
      slot.state = 'free';
      slot.assetKey = undefined;
      slot.assetGeneration = 0;
      slot.pageId = -1;
      slot.bytes = 0;
      slot.lastReaderFrame = 0;
      slot.retiredAtFrame = 0;
    }
    const snapshots: ClusterLodPublishedStreamingSnapshot[] = [];
    for (const asset of this.assets.values()) {
      for (const p of asset.pages.values()) {
        p.state = 'absent';
        p.decoded = undefined;
        p.slotId = -1;
        p.uploadToken = 0;
        p.bytes = 0;
      }
      asset.lastPublished = undefined;
      asset.dirtyPublication = true;
      snapshots.push(this.buildAssetSnapshot(asset));
    }
    return snapshots;
  }

  recoverDeviceRootFirst(): ClusterLodPublishedStreamingSnapshot[] {
    const snapshots = this.prepareDeviceRecoveryRootSnapshots();
    for (const snap of snapshots) {
      this.commitPublishedSnapshot(snap);
    }
    return snapshots;
  }

  previewSnapshotWithoutPage(
    assetKey: string,
    excludedPageId: number,
  ): ClusterLodPublishedStreamingSnapshot | undefined {
    const asset = this.assets.get(assetKey);
    if (asset === undefined) return undefined;
    return this.buildAssetSnapshot(asset, { excludedPageId, previewOnly: true });
  }

  previewSnapshotWithoutPages(
    assetKey: string,
    excludedPageIds: ReadonlySet<number>,
  ): ClusterLodPublishedStreamingSnapshot | undefined {
    const asset = this.assets.get(assetKey);
    if (asset === undefined) return undefined;
    return this.buildAssetSnapshot(asset, { excludedPageIds, previewOnly: true });
  }

  removeAsset(assetKey: string): boolean {
    const asset = this.assets.get(assetKey);
    if (asset === undefined) return false;
    this.nextUploadToken++;
    this.rootResidentBytes = Math.max(0, this.rootResidentBytes - asset.rootBytes);
    for (const p of asset.pages.values()) {
      if (p.slotId >= 0) {
        this.retireSlot(p.slotId, this.currentFrame);
        p.slotId = -1;
      }
      p.state = 'absent';
      p.decoded = undefined;
      p.uploadToken = 0;
      p.bytes = 0;
    }
    this.assets.delete(assetKey);
    return true;
  }

  clear(): void {
    this.nextUploadToken++;
    this.rootResidentBytes = 0;
    this.assets.clear();
    for (const slot of this.slots) {
      slot.state = 'free';
      slot.assetKey = undefined;
      slot.assetGeneration = 0;
      slot.pageId = -1;
      slot.bytes = 0;
      slot.lastReaderFrame = 0;
      slot.retiredAtFrame = 0;
    }
  }

  /**
   * Builds candidate snapshots for all dirty assets WITHOUT clearing `dirtyPublication` or
   * replacing `lastPublished`. Consumers that can fail GPU publication must call
   * `commitPublishedSnapshot(snap)` only after registration succeeds, so failed publications
   * preserve the prior version and remain retryable.
   */
  preparePendingSnapshots(options?: {
    readonly onlyAssetKeys?: ReadonlySet<string>;
    readonly rootOnly?: boolean;
  }): ClusterLodPublishedStreamingSnapshot[] {
    const out: ClusterLodPublishedStreamingSnapshot[] = [];
    for (const asset of this.assets.values()) {
      if (!asset.dirtyPublication) continue;
      if (options?.onlyAssetKeys !== undefined && !options.onlyAssetKeys.has(asset.assetKey)) {
        continue;
      }
      out.push(this.buildAssetSnapshot(asset, { rootOnly: options?.rootOnly === true }));
    }
    return out;
  }

  /** Commits a prepared snapshot after GPU publication succeeds. */
  commitPublishedSnapshot(
    snapshot: ClusterLodPublishedStreamingSnapshot,
    options?: { readonly keepDirtyIfResidentPagesPending?: boolean },
  ): boolean {
    const asset = this.assets.get(snapshot.assetKey);
    if (asset === undefined || asset.rootPack.generation !== snapshot.assetGeneration) {
      return false;
    }
    asset.publishedGeneration = snapshot.publishedGeneration;
    asset.lastPublished = snapshot;
    let hasUnpublishedResident = false;
    if (options?.keepDirtyIfResidentPagesPending === true) {
      for (const p of asset.pages.values()) {
        if (p.state === 'resident' && !snapshot.activeDetailPages.includes(p.pageId)) {
          hasUnpublishedResident = true;
          break;
        }
      }
    }
    asset.dirtyPublication = hasUnpublishedResident;
    return true;
  }

  /** Publishes and commits atomic updated snapshots for any assets whose resident page set changed. */
  publishPendingSnapshots(): ClusterLodPublishedStreamingSnapshot[] {
    const out = this.preparePendingSnapshots();
    for (const snap of out) {
      this.commitPublishedSnapshot(snap);
    }
    return out;
  }

  getPublishedSnapshot(assetKey: string): ClusterLodPublishedStreamingSnapshot | undefined {
    return this.assets.get(assetKey)?.lastPublished;
  }

  private computeTopDownExpandedGroups(
    root: ClusterLodStreamingRootPackView,
    residentPages: ReadonlySet<number>,
  ): {
    readonly oldToNewGroup: Int32Array;
    readonly pubLevels: readonly { readonly firstGroup: number; readonly groupCount: number }[];
    readonly pubGroupOrder: readonly number[];
  } {
    const expanded = new Uint8Array(root.groupCount);
    const groupOutputsConsumedBy: number[][] = Array.from({ length: root.groupCount }, () => []);
    for (const c of root.clusters) {
      if (
        c.producer > 0 &&
        c.producer <= root.groupCount &&
        c.consumer > 0 &&
        c.consumer <= root.groupCount
      ) {
        (groupOutputsConsumedBy[c.producer - 1] as number[]).push(c.consumer - 1);
      }
    }
    for (let l = root.levels.length - 1; l >= 0; l--) {
      const lvl = root.levels[l] as ClusterLodStreamingLevelView;
      for (let i = 0; i < lvl.groupCount; i++) {
        const g = lvl.firstGroup + i;
        const parentConsumers = groupOutputsConsumedBy[g] as number[];
        const parentReady = parentConsumers.every((pc) => expanded[pc] !== 0);
        const reqPages = root.groupRequiredPages[g] ?? [];
        const allPagesResident = reqPages.every((pid) => residentPages.has(pid));
        if (parentReady && allPagesResident) expanded[g] = 1;
      }
    }
    const oldToNewGroup = new Int32Array(root.groupCount).fill(-1);
    const pubLevels: { firstGroup: number; groupCount: number }[] = [];
    const pubGroupOrder: number[] = [];
    for (let l = 0; l < root.levels.length; l++) {
      const lvl = root.levels[l] as ClusterLodStreamingLevelView;
      const firstNew = pubGroupOrder.length;
      let cntNew = 0;
      for (let i = 0; i < lvl.groupCount; i++) {
        const g = lvl.firstGroup + i;
        if (expanded[g] !== 0) {
          oldToNewGroup[g] = pubGroupOrder.length;
          pubGroupOrder.push(g);
          cntNew++;
        }
      }
      if (cntNew > 0) pubLevels.push({ firstGroup: firstNew, groupCount: cntNew });
    }
    return { oldToNewGroup, pubLevels, pubGroupOrder };
  }

  private packPublishedVerticesAndLookups(
    asset: TrackedStreamedAsset,
    includedCluster: Uint8Array,
  ): {
    readonly sortedUsedPages: readonly number[];
    readonly totalVerts: number;
    readonly vertexBytes: Uint8Array;
    readonly rootClusterByCid: ReadonlyMap<number, ClusterLodStreamingRootClusterView>;
    readonly detailClusterLookup: ReadonlyMap<
      number,
      {
        readonly page: ClusterLodStreamingDetailPageView;
        readonly localFirstIndex: number;
        readonly indexCount: number;
        readonly vertBase: number;
      }
    >;
  } {
    const root = asset.rootPack;
    const usedDetailPages = new Set<number>();
    for (let cid = 0; cid < root.totalClusterCount; cid++) {
      const pid = includedCluster[cid] !== 0 ? (root.clusterPageIds[cid] ?? -1) : -1;
      if (pid >= 0) usedDetailPages.add(pid);
    }
    const sortedUsedPages = Array.from(usedDetailPages).sort((a, b) => a - b);
    const stride = root.vertexStrideBytes;
    let totalVerts = root.rootVertexCount;
    const pageVertBase = new Map<number, number>();
    for (const pid of sortedUsedPages) {
      const decoded = asset.pages.get(pid)?.decoded;
      if (decoded === undefined) continue;
      pageVertBase.set(pid, totalVerts);
      totalVerts += decoded.vertexCount;
    }
    const vertexBytes = new Uint8Array(totalVerts * stride);
    vertexBytes.set(root.rootVertexBytes, 0);
    const rootClusterByCid = new Map<number, ClusterLodStreamingRootClusterView>();
    for (const rc of root.rootClusters) rootClusterByCid.set(rc.clusterId, rc);
    const detailClusterLookup = new Map<
      number,
      {
        readonly page: ClusterLodStreamingDetailPageView;
        readonly localFirstIndex: number;
        readonly indexCount: number;
        readonly vertBase: number;
      }
    >();
    for (const pid of sortedUsedPages) {
      const page = asset.pages.get(pid)?.decoded;
      const vertBase = pageVertBase.get(pid);
      if (page === undefined || vertBase === undefined) continue;
      vertexBytes.set(page.vertexBytes, vertBase * stride);
      for (const cl of page.clusters) {
        detailClusterLookup.set(cl.clusterId, {
          page,
          localFirstIndex: cl.localFirstIndex,
          indexCount: cl.indexCount,
          vertBase,
        });
      }
    }
    return { sortedUsedPages, totalVerts, vertexBytes, rootClusterByCid, detailClusterLookup };
  }

  private appendPublishedClusterIndices(
    root: ClusterLodStreamingRootPackView,
    cid: number,
    pubProd: number,
    rootClusterByCid: ReadonlyMap<number, ClusterLodStreamingRootClusterView>,
    detailClusterLookup: ReadonlyMap<
      number,
      {
        readonly page: ClusterLodStreamingDetailPageView;
        readonly localFirstIndex: number;
        readonly indexCount: number;
        readonly vertBase: number;
      }
    >,
    allIndices: number[],
    fallbackIndicesArr: number[],
  ): void {
    const rc = rootClusterByCid.get(cid);
    if (rc !== undefined) {
      for (let i = 0; i < rc.indexCount; i++) {
        const v = root.rootIndices[rc.localFirstIndex + i] as number;
        allIndices.push(v);
        if (pubProd === 0) fallbackIndicesArr.push(v);
      }
      return;
    }
    const dInfo = detailClusterLookup.get(cid);
    if (dInfo === undefined) return;
    for (let i = 0; i < dInfo.indexCount; i++) {
      const v = (dInfo.page.indices[dInfo.localFirstIndex + i] as number) + dInfo.vertBase;
      allIndices.push(v);
      if (pubProd === 0) fallbackIndicesArr.push(v);
    }
  }

  private emitPublishedClustersAndIndices(
    root: ClusterLodStreamingRootPackView,
    includedCluster: Uint8Array,
    oldToNewGroup: Int32Array,
    pubBeyondRoot: number,
    rootClusterByCid: ReadonlyMap<number, ClusterLodStreamingRootClusterView>,
    detailClusterLookup: ReadonlyMap<
      number,
      {
        readonly page: ClusterLodStreamingDetailPageView;
        readonly localFirstIndex: number;
        readonly indexCount: number;
        readonly vertBase: number;
      }
    >,
  ): {
    readonly oldToNewCluster: Int32Array;
    readonly pubClusters: readonly {
      readonly sourceClusterId: number;
      readonly producer: number;
      readonly consumer: number;
      readonly firstIndex: number;
      readonly indexCount: number;
      readonly bounds: readonly [number, number, number, number];
    }[];
    readonly indicesU32: Uint32Array;
    readonly fallbackU32: Uint32Array;
  } {
    const beyondRoot = root.groupCount + 1;
    const oldToNewCluster = new Int32Array(root.totalClusterCount).fill(-1);
    const pubClusters: {
      sourceClusterId: number;
      producer: number;
      consumer: number;
      firstIndex: number;
      indexCount: number;
      bounds: readonly [number, number, number, number];
    }[] = [];
    const allIndices: number[] = [];
    const fallbackIndicesArr: number[] = [];

    for (let cid = 0; cid < root.totalClusterCount; cid++) {
      if (includedCluster[cid] === 0) continue;
      const origC = root.clusters[cid] as ClusterLodStreamingClusterView;
      oldToNewCluster[cid] = pubClusters.length;
      const mappedProd =
        origC.producer > 0 && origC.producer <= root.groupCount
          ? (oldToNewGroup[origC.producer - 1] ?? -1)
          : -1;
      const pubProd = mappedProd >= 0 ? mappedProd + 1 : 0;
      const mappedCons =
        origC.consumer !== beyondRoot && origC.consumer > 0 && origC.consumer <= root.groupCount
          ? (oldToNewGroup[origC.consumer - 1] ?? -1)
          : -1;
      const pubCons = mappedCons >= 0 ? mappedCons + 1 : pubBeyondRoot;

      const firstIndex = allIndices.length;
      this.appendPublishedClusterIndices(
        root,
        cid,
        pubProd,
        rootClusterByCid,
        detailClusterLookup,
        allIndices,
        fallbackIndicesArr,
      );
      pubClusters.push({
        sourceClusterId: cid,
        producer: pubProd,
        consumer: pubCons,
        firstIndex,
        indexCount: allIndices.length - firstIndex,
        bounds: origC.bounds,
      });
    }
    return {
      oldToNewCluster,
      pubClusters,
      indicesU32: new Uint32Array(allIndices),
      fallbackU32: new Uint32Array(fallbackIndicesArr),
    };
  }

  private encodePublishedAssetTables(
    root: ClusterLodStreamingRootPackView,
    pubGroupOrder: readonly number[],
    pubLevels: readonly { readonly firstGroup: number; readonly groupCount: number }[],
    pubClusters: readonly {
      readonly sourceClusterId: number;
      readonly producer: number;
      readonly consumer: number;
      readonly firstIndex: number;
      readonly indexCount: number;
      readonly bounds: readonly [number, number, number, number];
    }[],
    oldToNewCluster: Int32Array,
    totalVerts: number,
    indicesU32: Uint32Array,
    fallbackU32: Uint32Array,
    candidatePublishedGen: number,
  ): ClusterLodAssetTables {
    const pubInputsArr: number[] = [];
    const groupsBytes = new Uint8Array(pubGroupOrder.length * CLUSTER_LOD_GROUP_STRIDE_BYTES);
    const gDv = new DataView(groupsBytes.buffer);
    for (let newG = 0; newG < pubGroupOrder.length; newG++) {
      const grp = root.groups[pubGroupOrder[newG] as number] as ClusterLodStreamingGroupView;
      const inFirst = pubInputsArr.length;
      for (let i = 0; i < grp.inputCount; i++) {
        pubInputsArr.push(oldToNewCluster[root.inputs[grp.inputFirst + i] as number] as number);
      }
      const off = newG * CLUSTER_LOD_GROUP_STRIDE_BYTES;
      gDv.setFloat32(off + 0, grp.sphere[0], true);
      gDv.setFloat32(off + 4, grp.sphere[1], true);
      gDv.setFloat32(off + 8, grp.sphere[2], true);
      gDv.setFloat32(off + 12, grp.sphere[3], true);
      gDv.setFloat32(off + 16, grp.error, true);
      gDv.setUint32(off + 20, inFirst >>> 0, true);
      gDv.setUint32(off + 24, grp.inputCount >>> 0, true);
      gDv.setUint32(off + 28, grp.flags >>> 0, true);
    }

    const levelsBytes = new Uint8Array(pubLevels.length * 8);
    const lDv = new DataView(levelsBytes.buffer);
    for (let i = 0; i < pubLevels.length; i++) {
      const lvl = pubLevels[i] as { firstGroup: number; groupCount: number };
      lDv.setUint32(i * 8, lvl.firstGroup >>> 0, true);
      lDv.setUint32(i * 8 + 4, lvl.groupCount >>> 0, true);
    }

    const clustersBytes = new Uint8Array(pubClusters.length * CLUSTER_LOD_CLUSTER_STRIDE_BYTES);
    const cDv = new DataView(clustersBytes.buffer);
    for (let i = 0; i < pubClusters.length; i++) {
      const cl = pubClusters[i] as (typeof pubClusters)[number];
      const off = i * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
      cDv.setUint32(off + 0, cl.producer >>> 0, true);
      cDv.setUint32(off + 4, cl.consumer >>> 0, true);
      cDv.setUint32(off + 8, cl.firstIndex >>> 0, true);
      cDv.setUint32(off + 12, cl.indexCount >>> 0, true);
      cDv.setFloat32(off + 16, cl.bounds[0], true);
      cDv.setFloat32(off + 20, cl.bounds[1], true);
      cDv.setFloat32(off + 24, cl.bounds[2], true);
      cDv.setFloat32(off + 28, cl.bounds[3], true);
    }

    const inputsU32 = new Uint32Array(pubInputsArr);
    const hasExplicitMaterialRanges =
      root.materialSlots !== undefined &&
      root.materialSlots.length >= 1 &&
      root.clusterMaterialRanges !== undefined;
    const multiFb = hasExplicitMaterialRanges
      ? buildStreamingSnapshotMaterialFallback({
          materialSlots: root.materialSlots as readonly number[],
          pubClusters,
          allIndices: indicesU32,
          rootClusterMaterialRanges:
            root.clusterMaterialRanges as readonly (readonly ClusterLodMaterialRangeItem[])[],
        })
      : undefined;
    return {
      generation: candidatePublishedGen,
      groupCount: pubGroupOrder.length,
      levelCount: pubLevels.length,
      clusterCount: pubClusters.length,
      inputCount: inputsU32.length,
      vertexCount: totalVerts,
      groupsBytes,
      levelsBytes,
      clustersBytes,
      inputsBytes: new Uint8Array(inputsU32.buffer, inputsU32.byteOffset, inputsU32.byteLength),
      indices: indicesU32,
      fallbackIndices: multiFb?.fallbackIndices ?? fallbackU32,
      boundsMin: root.boundsMin,
      boundsMax: root.boundsMax,
      boundsSphere: root.boundsSphere,
      ...(multiFb !== undefined
        ? {
            materialSlots: multiFb.materialSlots,
            fallbackSubmeshes: multiFb.fallbackSubmeshes,
            clusterMaterialRanges: multiFb.pubClusterMaterialRanges,
          }
        : {
            materialSlots: root.materialSlots ?? [0],
            fallbackSubmeshes: [
              {
                firstIndex: 0,
                indexCount: fallbackU32.length,
                materialSlot: root.materialSlots?.[0] ?? 0,
              },
            ],
          }),
    };
  }

  private buildAssetSnapshot(
    asset: TrackedStreamedAsset,
    options?: {
      readonly excludedPageId?: number;
      readonly excludedPageIds?: ReadonlySet<number>;
      readonly previewOnly?: boolean;
      readonly rootOnly?: boolean;
    },
  ): ClusterLodPublishedStreamingSnapshot {
    const root = asset.rootPack;
    const residentPages = new Set<number>();
    if (options?.rootOnly !== true) {
      for (const p of asset.pages.values()) {
        if (options?.excludedPageId !== undefined && p.pageId === options.excludedPageId) continue;
        if (options?.excludedPageIds?.has(p.pageId)) continue;
        if (p.state === 'resident' && p.decoded !== undefined) residentPages.add(p.pageId);
      }
    }

    const { oldToNewGroup, pubLevels, pubGroupOrder } = this.computeTopDownExpandedGroups(
      root,
      residentPages,
    );
    const includedCluster = new Uint8Array(root.totalClusterCount);
    for (const rc of root.rootClusters) includedCluster[rc.clusterId] = 1;
    for (const g of pubGroupOrder) {
      const grp = root.groups[g] as ClusterLodStreamingGroupView;
      for (let i = 0; i < grp.inputCount; i++) {
        includedCluster[root.inputs[grp.inputFirst + i] as number] = 1;
      }
    }

    const { sortedUsedPages, totalVerts, vertexBytes, rootClusterByCid, detailClusterLookup } =
      this.packPublishedVerticesAndLookups(asset, includedCluster);
    const { oldToNewCluster, pubClusters, indicesU32, fallbackU32 } =
      this.emitPublishedClustersAndIndices(
        root,
        includedCluster,
        oldToNewGroup,
        pubGroupOrder.length + 1,
        rootClusterByCid,
        detailClusterLookup,
      );

    const candidatePublishedGen =
      options?.previewOnly === true ? this.globalPublishedGen + 1 : ++this.globalPublishedGen;
    const tables = this.encodePublishedAssetTables(
      root,
      pubGroupOrder,
      pubLevels,
      pubClusters,
      oldToNewCluster,
      totalVerts,
      indicesU32,
      fallbackU32,
      candidatePublishedGen,
    );

    const residentGeometryBytes = vertexBytes.byteLength + indicesU32.byteLength;
    if (options?.previewOnly !== true) {
      const totalNow = this.computeCurrentResidentGeometryBytes();
      if (totalNow > this.peakResidentGeometryBytes) {
        this.peakResidentGeometryBytes = totalNow;
      }
    }

    return {
      assetKey: asset.assetKey,
      assetGeneration: root.generation,
      publishedGeneration: candidatePublishedGen,
      activeDetailPages: sortedUsedPages,
      expandedGroupCount: pubGroupOrder.length,
      totalGroupCount: root.groupCount,
      vertexCount: totalVerts,
      vertexBytes,
      tables,
      residentGeometryBytes,
    };
  }

  private computeCurrentResidentGeometryBytes(): number {
    let detailBytes = 0;
    for (const s of this.slots) {
      if (s.state === 'active' || s.state === 'retiring') detailBytes += s.bytes;
    }
    return this.rootResidentBytes + detailBytes;
  }

  getDiagnostics(): ClusterLodStreamingResidencyDiagnostics {
    let activeSlots = 0;
    let retiringSlots = 0;
    let freeSlots = 0;
    let activeDetailBytes = 0;
    let retiringDetailBytes = 0;
    for (const s of this.slots) {
      if (s.state === 'active') {
        activeSlots++;
        activeDetailBytes += s.bytes;
      } else if (s.state === 'retiring') {
        retiringSlots++;
        retiringDetailBytes += s.bytes;
      } else {
        freeSlots++;
      }
    }
    const curTotal = this.rootResidentBytes + activeDetailBytes + retiringDetailBytes;
    if (curTotal > this.peakResidentGeometryBytes) {
      this.peakResidentGeometryBytes = curTotal;
    }
    return {
      rootBudgetBytes: this.rootBudgetBytes,
      rootResidentBytes: this.rootResidentBytes,
      detailSlotCapacity: this.slots.length,
      activeSlots,
      retiringSlots,
      freeSlots,
      activeDetailBytes,
      retiringDetailBytes,
      peakResidentGeometryBytes: this.peakResidentGeometryBytes,
      completedFrame: this.completedFrame,
      stalePageRejections: this.stalePageRejections,
      staleFenceRejections: this.staleFenceRejections,
      duplicateOrInvalidStateRejections: this.duplicateOrInvalidStateRejections,
      failedUploadFences: this.failedUploadFences,
      checksumOrDecodeRejections: this.checksumOrDecodeRejections,
      substituteActivations: this.substituteActivations,
      deviceRecoveries: this.deviceRecoveries,
      ...(this.lastSubstituteReason !== undefined
        ? { lastSubstituteReason: this.lastSubstituteReason }
        : {}),
    };
  }
}
