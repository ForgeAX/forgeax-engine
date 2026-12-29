// Scene-level velocity history and active-mover tracker modeled on UE 5.9
// `FSceneVelocityData` / `FComponentVelocityData` (`ScenePrivate.h`) and
// `ResolvePendingTeleports` / `StartFrame` (`RendererScene.cpp`).

/** Default idle frame threshold before reclaiming stationary entries (UE 5.9 `StartFrame` ~100 frames). */
export const DEFAULT_VELOCITY_IDLE_RECLAIM_FRAMES = 100;

/** Element-wise matrix delta threshold matching ForgeAX velocity precision. */
export const DEFAULT_VELOCITY_MATRIX_EPSILON = 1e-5;

/** Bitmask of persistent dynamic/deformable reasons that keep an entity in the active velocity set. */
export const VelocityAlwaysActiveFlags = {
  None: 0,
  Skinned: 1 << 0,
  CustomSurface: 1 << 1,
  ReactiveOrAnimated: 1 << 2,
  UntrackedDisplacement: 1 << 3,
  GpuOverrideOrLod: 1 << 4,
} as const;

export type VelocityMotionPhase = 'idle' | 'moving' | 'settling';

export interface ComponentVelocityEntry {
  /** Committed previous-frame transform (`PreviousLocalToWorld`). */
  previousLocalToWorld: Float32Array;
  /** Committed current-frame transform (`LocalToWorld`). */
  currentLocalToWorld: Float32Array;
  /** Frame counter when this entry last moved or settled. */
  lastFrameUsed: number;
  /** Lifecycle phase: `idle` -> `moving` -> `settling` (1 settle frame) -> `idle`. */
  phase: VelocityMotionPhase;
  /** Bitmask of `VelocityAlwaysActiveFlags` keeping the entity in the active set. */
  alwaysActiveFlags: number;
  /** True once `previousLocalToWorld` holds a committed submitted pose. */
  hasCommittedHistory: boolean;
  /** True when a teleport reset is pending for the next committed frame. */
  pendingTeleport: boolean;
}

export interface SceneVelocityStepResult {
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  /** True when the rigid transform changed relative to the last submitted frame. */
  readonly moved: boolean;
  /** True on the 1-frame settle tail immediately after motion stops (`currModel === prevModel`). */
  readonly settling: boolean;
  /** True when the entity should emit into the velocity pass (`moved || settling`). */
  readonly emitVelocity: boolean;
}

export interface SceneVelocityDataOptions {
  readonly idleReclaimFrames?: number | undefined;
  readonly epsilon?: number | undefined;
}

function matricesDiffer(a: Float32Array, b: Float32Array, eps: number): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] as number) - (b[i] as number)) > eps) return true;
  }
  return false;
}

function copyMat4At(dst: Float32Array, src: ArrayLike<number>, offset: number): void {
  for (let i = 0; i < 16; i++) dst[i] = src[offset + i] as number;
}

/**
 * Single scene-level source of truth for per-entity velocity transform history,
 * O(M) active-mover collection, 1-frame stop settle tails, transactional teleports,
 * skipped-entity history invalidation, and periodic idle-entry reclamation.
 */
export class SceneVelocityData {
  private readonly entries = new Map<number, ComponentVelocityEntry>();
  private readonly dirtyEntities = new Set<number>();
  private readonly settlingEntities = new Set<number>();
  private readonly alwaysActiveEntities = new Set<number>();
  private readonly pendingTeleports = new Set<number>();
  // Tracks entities evicted purely by idle-frame reclamation so their first wake-up
  // can re-seed previousLocalToWorld from the last committed scene row without ever
  // resurrecting history cleared by resetHistory(), skip, teleport, or removal.
  private readonly reclaimedEntities = new Set<number>();

  // Transactional staging cleared on every commitFrame(submitted).
  private readonly pendingPoses = new Map<number, Float32Array>();
  private readonly pendingMoved = new Set<number>();
  private readonly pendingSettled = new Set<number>();
  private readonly pendingSkips = new Set<number>();
  private readonly pendingAlwaysActive = new Map<number, number>();
  private readonly activeSeenScratch = new Set<number>();

  private frameNumber = 0;
  private lastReclaimFrame = 0;
  private fullScanRequired = true;
  private pendingWasFullScan = false;
  private frameInFlight = false;
  private readonly idleReclaimFrames: number;
  private readonly epsilon: number;

  // Compact world-epoch watermark owned here instead of scattered on bridge callers.
  private syncedTransformEpoch = -1;
  private syncedGlobalTransformEpoch = -1;
  private syncedInstancesEpoch = -1;
  private syncedStructureEpoch = -1;

  constructor(options: SceneVelocityDataOptions = {}) {
    this.idleReclaimFrames = Math.max(
      0,
      Math.trunc(options.idleReclaimFrames ?? DEFAULT_VELOCITY_IDLE_RECLAIM_FRAMES),
    );
    this.epsilon = options.epsilon ?? DEFAULT_VELOCITY_MATRIX_EPSILON;
  }

  get frameCount(): number {
    return this.frameNumber;
  }

  get trackedCount(): number {
    return this.entries.size;
  }

  get activeCount(): number {
    return (
      this.dirtyEntities.size +
      this.settlingEntities.size +
      this.alwaysActiveEntities.size +
      this.pendingTeleports.size
    );
  }

  get settlingCount(): number {
    return this.settlingEntities.size;
  }

  get needsFullScan(): boolean {
    return this.fullScanRequired;
  }

  hasEntry(eNum: number): boolean {
    return this.entries.has(eNum);
  }

  isActive(eNum: number): boolean {
    return (
      this.dirtyEntities.has(eNum) ||
      this.settlingEntities.has(eNum) ||
      this.alwaysActiveEntities.has(eNum) ||
      this.pendingTeleports.has(eNum)
    );
  }

  isSettling(eNum: number): boolean {
    return this.settlingEntities.has(eNum);
  }

  isPendingSkip(eNum: number): boolean {
    return this.pendingSkips.has(eNum);
  }

  wasVisitedInCurrentFrame(eNum: number): boolean {
    return this.pendingPoses.has(eNum) || this.pendingSkips.has(eNum);
  }

  getPreviousTransform(eNum: number): Float32Array | undefined {
    const entry = this.entries.get(eNum);
    return entry?.hasCommittedHistory ? entry.previousLocalToWorld : undefined;
  }

  markDirty(eNum: number): void {
    this.dirtyEntities.add(eNum);
  }

  /**
   * Seeds `previousLocalToWorld` for an idle-reclaimed entity from its last published
   * scene matrix before the new transform overwrites it (matching UE 5.9 `UpdateTransform`).
   * Intentionally a no-op unless the entity was evicted by idle reclamation so explicit
   * resets, teleports, skips, and fresh spawns never resurrect stale history.
   */
  seedPreviousMatrix(eNum: number, src: ArrayLike<number>, offset = 0): void {
    if (!this.reclaimedEntities.has(eNum)) return;
    this.reclaimedEntities.delete(eNum);
    if (this.entries.has(eNum) || this.pendingTeleports.has(eNum)) return;
    const prev = new Float32Array(16);
    copyMat4At(prev, src, offset);
    this.entries.set(eNum, {
      previousLocalToWorld: prev,
      currentLocalToWorld: prev,
      lastFrameUsed: this.frameNumber,
      phase: 'idle',
      alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
      hasCommittedHistory: true,
      pendingTeleport: false,
    });
  }

  /**
   * Marks an entity as teleported so its next evaluated frame snaps previous history to current
   * without emitting a false motion spike (matching UE 5.9 `ResolvePendingTeleports`).
   */
  markTeleport(eNum: number): void {
    this.reclaimedEntities.delete(eNum);
    this.pendingTeleports.add(eNum);
    this.dirtyEntities.add(eNum);
    const entry = this.entries.get(eNum);
    if (entry !== undefined) entry.pendingTeleport = true;
  }

  /**
   * Resolves queued teleports against existing committed entries (UE 5.9 `ResolvePendingTeleports`).
   * Pending teleport markers remain armed until `commitFrame(true)` so rejected submits stay safe.
   */
  resolvePendingTeleports(): void {
    if (this.pendingTeleports.size === 0) return;
    for (const eNum of this.pendingTeleports) {
      const entry = this.entries.get(eNum);
      if (entry === undefined) continue;
      entry.pendingTeleport = true;
      entry.previousLocalToWorld = entry.currentLocalToWorld;
      entry.phase = 'idle';
      this.settlingEntities.delete(eNum);
    }
  }

  removeEntity(eNum: number): void {
    this.entries.delete(eNum);
    this.reclaimedEntities.delete(eNum);
    this.dirtyEntities.delete(eNum);
    this.settlingEntities.delete(eNum);
    this.alwaysActiveEntities.delete(eNum);
    this.pendingTeleports.delete(eNum);
    this.pendingPoses.delete(eNum);
    this.pendingMoved.delete(eNum);
    this.pendingSettled.delete(eNum);
    this.pendingSkips.delete(eNum);
    this.pendingAlwaysActive.delete(eNum);
  }

  /**
   * Transactionally marks a skipped entity (hidden/transparent/non-surface) so stale
   * previous-transform history is cleared on `commitFrame(true)` without breaking retry on failure.
   */
  stageSkip(eNum: number): void {
    this.pendingSkips.add(eNum);
    this.pendingPoses.delete(eNum);
    this.pendingMoved.delete(eNum);
    this.pendingSettled.delete(eNum);
    this.pendingAlwaysActive.delete(eNum);
  }

  requestFullScan(): void {
    this.fullScanRequired = true;
  }

  recordSyncedEpochs(tr: number, gt: number, inst: number, struct: number): void {
    this.syncedTransformEpoch = tr;
    this.syncedGlobalTransformEpoch = gt;
    this.syncedInstancesEpoch = inst;
    this.syncedStructureEpoch = struct;
  }

  hasUnsyncedEpochs(tr: number, gt: number, inst: number, struct: number): boolean {
    return (
      tr !== this.syncedTransformEpoch ||
      gt !== this.syncedGlobalTransformEpoch ||
      inst !== this.syncedInstancesEpoch ||
      struct !== this.syncedStructureEpoch
    );
  }

  resetHistory(): void {
    this.entries.clear();
    this.reclaimedEntities.clear();
    this.settlingEntities.clear();
    this.pendingTeleports.clear();
    this.clearStaging();
    this.frameInFlight = false;
    this.fullScanRequired = true;
  }

  clear(): void {
    this.resetHistory();
    this.dirtyEntities.clear();
    this.alwaysActiveEntities.clear();
    this.frameNumber = 0;
    this.lastReclaimFrame = 0;
    this.syncedTransformEpoch = -1;
    this.syncedGlobalTransformEpoch = -1;
    this.syncedInstancesEpoch = -1;
    this.syncedStructureEpoch = -1;
  }

  beginCollection(fullScan: boolean): void {
    this.clearStaging();
    this.resolvePendingTeleports();
    this.pendingWasFullScan = fullScan;
    this.frameInFlight = true;
  }

  /**
   * Builds the O(M) active entity list for incremental velocity collection without scanning
   * settled idle entities. Missing entities are staged for skip cleanup on commit.
   */
  collectActiveEntries<TEntry>(
    entities: ReadonlyMap<number, TEntry>,
    forEachExtra?: (push: (eNum: number) => void) => void,
  ): [number, TEntry][] {
    const out: [number, TEntry][] = [];
    const seen = this.activeSeenScratch;
    seen.clear();
    const push = (eNum: number): void => {
      if (seen.has(eNum)) return;
      seen.add(eNum);
      const entry = entities.get(eNum);
      if (entry === undefined) {
        this.stageSkip(eNum);
        return;
      }
      out.push([eNum, entry]);
    };
    for (const eNum of this.dirtyEntities) push(eNum);
    for (const eNum of this.settlingEntities) push(eNum);
    for (const eNum of this.alwaysActiveEntities) push(eNum);
    for (const eNum of this.pendingTeleports) push(eNum);
    forEachExtra?.(push);
    seen.clear();
    return out;
  }

  /**
   * Evaluates one entity's current pose against its committed `previousLocalToWorld`,
   * staging the current pose transactionally until `commitFrame(submitted)`.
   */
  stepEntity(eNum: number, currPose: Float32Array): SceneVelocityStepResult {
    let currModel = this.pendingPoses.get(eNum);
    if (currModel !== undefined) currModel.set(currPose);
    else {
      currModel = new Float32Array(currPose);
      this.pendingPoses.set(eNum, currModel);
    }
    this.pendingSkips.delete(eNum);
    const entry = this.entries.get(eNum);
    const teleported = this.pendingTeleports.has(eNum) || entry?.pendingTeleport === true;
    if (teleported || entry === undefined || !entry.hasCommittedHistory) {
      return {
        currModel,
        prevModel: currModel,
        moved: false,
        settling: false,
        emitVelocity: false,
      };
    }
    const moved = matricesDiffer(currModel, entry.previousLocalToWorld, this.epsilon);
    if (moved) {
      return {
        currModel,
        prevModel: entry.previousLocalToWorld,
        moved: true,
        settling: false,
        emitVelocity: true,
      };
    }
    const settling = entry.phase === 'settling' || this.settlingEntities.has(eNum);
    return {
      currModel,
      prevModel: currModel,
      moved: false,
      settling,
      emitVelocity: settling,
    };
  }

  recordEvaluatedEntity(
    eNum: number,
    outcome: { readonly moved: boolean; readonly alwaysActiveFlags: number },
  ): void {
    if (outcome.moved) {
      this.pendingMoved.add(eNum);
      this.pendingSettled.delete(eNum);
    } else {
      this.pendingSettled.add(eNum);
      this.pendingMoved.delete(eNum);
    }
    this.pendingAlwaysActive.set(eNum, outcome.alwaysActiveFlags);
  }

  stagePruneUnseen(seen: ReadonlySet<number>): void {
    for (const eNum of this.entries.keys()) {
      if (!seen.has(eNum)) this.pendingSkips.add(eNum);
    }
  }

  /**
   * Commits or rolls back staged velocity state (matching UE 5.9 `StartFrame` history roll,
   * 1-frame settle tail promotion, skip reclamation, and periodic ~100-frame idle cleanup).
   */
  commitFrame(submitted: boolean): void {
    if (!this.frameInFlight) return;
    this.frameInFlight = false;
    if (submitted) {
      this.frameNumber += 1;
      this.applyPendingSkips();
      this.applyPendingPoses();
      this.applyPendingAlwaysActive();
      if (this.pendingWasFullScan) this.fullScanRequired = false;
      this.maybeReclaimIdleEntries();
    }
    this.clearStaging();
  }

  private applyPendingSkips(): void {
    for (const eNum of this.pendingSkips) {
      this.entries.delete(eNum);
      this.reclaimedEntities.delete(eNum);
      this.dirtyEntities.delete(eNum);
      this.settlingEntities.delete(eNum);
      this.alwaysActiveEntities.delete(eNum);
      this.pendingTeleports.delete(eNum);
    }
  }

  private applyPendingPoses(): void {
    for (const [eNum, pose] of this.pendingPoses) {
      const moved = this.pendingMoved.has(eNum);
      let entry = this.entries.get(eNum);
      if (entry === undefined) {
        entry = {
          previousLocalToWorld: pose,
          currentLocalToWorld: pose,
          lastFrameUsed: this.frameNumber,
          phase: 'idle',
          alwaysActiveFlags: VelocityAlwaysActiveFlags.None,
          hasCommittedHistory: true,
          pendingTeleport: false,
        };
        this.entries.set(eNum, entry);
      } else {
        entry.previousLocalToWorld = pose;
        entry.currentLocalToWorld = pose;
        entry.lastFrameUsed = this.frameNumber;
        entry.hasCommittedHistory = true;
        entry.pendingTeleport = false;
      }
      this.dirtyEntities.delete(eNum);
      this.pendingTeleports.delete(eNum);
      if (moved) {
        entry.phase = 'settling';
        this.settlingEntities.add(eNum);
      } else {
        entry.phase = 'idle';
        this.settlingEntities.delete(eNum);
      }
    }
  }

  private applyPendingAlwaysActive(): void {
    for (const [eNum, flags] of this.pendingAlwaysActive) {
      const entry = this.entries.get(eNum);
      if (entry !== undefined) entry.alwaysActiveFlags = flags;
      if (flags !== VelocityAlwaysActiveFlags.None) this.alwaysActiveEntities.add(eNum);
      else this.alwaysActiveEntities.delete(eNum);
    }
  }

  private maybeReclaimIdleEntries(): void {
    if (this.idleReclaimFrames <= 0) return;
    if (this.frameNumber - this.lastReclaimFrame < this.idleReclaimFrames) return;
    this.lastReclaimFrame = this.frameNumber;
    for (const [eNum, entry] of this.entries) {
      if (
        entry.phase === 'idle' &&
        entry.alwaysActiveFlags === VelocityAlwaysActiveFlags.None &&
        !this.dirtyEntities.has(eNum) &&
        !this.settlingEntities.has(eNum) &&
        !this.pendingTeleports.has(eNum) &&
        this.frameNumber - entry.lastFrameUsed >= this.idleReclaimFrames
      ) {
        this.entries.delete(eNum);
        this.reclaimedEntities.add(eNum);
      }
    }
  }

  private clearStaging(): void {
    this.pendingPoses.clear();
    this.pendingMoved.clear();
    this.pendingSettled.clear();
    this.pendingSkips.clear();
    this.pendingAlwaysActive.clear();
    this.pendingWasFullScan = false;
  }
}
