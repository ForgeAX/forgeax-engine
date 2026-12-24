// Optional asynchronous GPU page-budget feedback controller and deferred GPU buffer retirement
// queue for multi-level Virtual Shadow Maps (VSM):
// - Zero GPU->CPU readbacks when `dynamicBudget.enabled === false`
// - Bounded multi-slot in-frame pooled readback (`scheduleFrameReadBuffer` / `pollReadBuffer`,
//   0 extra `queue.submit`, 0 steady-state buffer churn) with seamless fallback to
//   `beginReadBuffer` / `readBuffer`
// - 1:1 ticket reclamation across disable, reset, expiry, pressure discontinuity, pool swap,
//   failed frame submit, controller disposal, and WebGPU device recovery
// - Strict decoupling of depth-cache reuse (`projectionGeneration`, zero directional tolerance)
//   from physical pool pressure validity (`pressureEpoch` + bounded `maxFeedbackAgeFrames`)
// - Asymmetric recovery hysteresis deadband (`[loadLimit * recoveryLoadRatio, loadLimit]`) and
//   rebound backoff preventing steady-state threshold limit-cycle flickering
// - Exact physical-pool demand accounting separating unique demand, served pages, physical pool
//   shortage, and window/index-overflow rollbacks without double-counting rolled-back pages

import type {
  KernelAssetApi,
  KernelFrameReadbackPoolStats,
  RenderKernelExecutionTarget,
} from '../kernel-interfaces.js';
import type { BufferId } from '../kernel-primitives.js';
import {
  type NormalizedVirtualShadowMapDynamicBudgetOptions,
  type VirtualShadowMapClipmapLevelCount,
  type VirtualShadowMapDynamicBudgetDiagnostics,
  VSM_COUNTER_ALLOCATED_PAGES,
  VSM_COUNTER_HIT_PAGES,
  VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES,
  VSM_COUNTER_INVALIDATED_REDRAW_PAGES,
  VSM_COUNTER_MISSING_PAGES,
  VSM_COUNTER_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_REQUESTED_PAGES,
  VSM_COUNTER_RETAINED_UNREQUESTED_PAGES,
  VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES,
  VSM_DEFAULT_DYNAMIC_LOAD_LIMIT,
  VSM_DEFAULT_DYNAMIC_MAX_LOD_BIAS,
  VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO,
  VSM_FEEDBACK_READBACK_BYTES,
} from './vsm-types.js';

const DEFAULT_MAX_IN_FLIGHT_SLOTS = 4;
const MAX_DRAINING_ORPHAN_TICKETS = 4;
const MAX_PENDING_PROMISE_FALLBACKS = 4;
const REBOUND_DETECTION_WINDOW_FRAMES = 16;

type TransportMode = 'disabled' | 'pooled-in-frame' | 'legacy-out-of-frame' | 'async-promise';

export interface InFlightFeedbackTag {
  readonly ticketId: number;
  readonly sessionId: number;
  readonly pressureEpoch: number;
  readonly deviceEpoch: number;
  readonly poolBufferId: BufferId;
  readonly poolCapacity: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly projectionGeneration: number;
  readonly submittedFrameIndex: number;
  readonly submittedLodBias: number;
  readonly transport: TransportMode;
}

interface StagedPreSubmitReadback {
  readonly ticketId: number;
  readonly sessionId: number;
  readonly pressureEpoch: number;
  readonly deviceEpoch: number;
  readonly poolBufferId: BufferId;
  readonly poolCapacity: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly submittedLodBias: number;
}

interface DrainingOrphanTicket {
  readonly ticketId: number;
  readonly deviceEpoch: number;
}

type BatchPendingCommit =
  | {
      readonly kind: 'pooled';
      readonly tag: InFlightFeedbackTag;
    }
  | {
      readonly kind: 'fallback';
      readonly ctx: VsmFeedbackCommitContext;
      readonly baseTag: Omit<InFlightFeedbackTag, 'ticketId' | 'transport'>;
    };

export interface VsmBudgetDemandBreakdown {
  readonly uniqueDemandPages: number;
  readonly pairedPages: number;
  readonly servedPages: number;
  readonly poolShortagePages: number;
  readonly windowOverflowRollbackPages: number;
  readonly indexOverflowRollbackPages: number;
  readonly rolledBackPages: number;
  readonly evictableCachedPages: number;
  readonly signedFreePages: number;
  readonly load: number;
}

export function computeVsmBudgetDemandBreakdown(
  words: ArrayLike<number>,
  poolCapacity: number,
): VsmBudgetDemandBreakdown {
  const safeCap = Math.max(1, Math.trunc(poolCapacity));
  const requestedPages = words[VSM_COUNTER_REQUESTED_PAGES] ?? 0;
  const hitPages = words[VSM_COUNTER_HIT_PAGES] ?? 0;
  const allocatedPages = words[VSM_COUNTER_ALLOCATED_PAGES] ?? 0;
  const redrawPages = words[VSM_COUNTER_INVALIDATED_REDRAW_PAGES] ?? 0;
  const evictableCachedPages = words[VSM_COUNTER_RETAINED_UNREQUESTED_PAGES] ?? 0;
  const missingPages = words[VSM_COUNTER_MISSING_PAGES] ?? 0;

  const explicitShortage =
    words.length > VSM_COUNTER_POOL_SHORTAGE_PAGES
      ? (words[VSM_COUNTER_POOL_SHORTAGE_PAGES] ?? 0)
      : 0;
  const explicitWinRb =
    words.length > VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES
      ? (words[VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES] ?? 0)
      : 0;
  const explicitIdxRb =
    words.length > VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES
      ? (words[VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES] ?? 0)
      : 0;

  const pairedPages = hitPages + allocatedPages + redrawPages;
  const hasExplicit = explicitShortage > 0 || explicitWinRb > 0 || explicitIdxRb > 0;
  const uniqueDemandPages = hasExplicit
    ? Math.max(requestedPages, pairedPages + explicitShortage)
    : Math.max(requestedPages, pairedPages);
  const poolShortagePages = hasExplicit
    ? explicitShortage
    : Math.min(missingPages, Math.max(0, uniqueDemandPages - pairedPages));
  const rolledBackPages = hasExplicit
    ? explicitWinRb + explicitIdxRb
    : Math.max(0, missingPages - poolShortagePages);
  const windowOverflowRollbackPages = hasExplicit ? explicitWinRb : rolledBackPages;
  const indexOverflowRollbackPages = hasExplicit ? explicitIdxRb : 0;
  const servedPages = Math.max(0, pairedPages - rolledBackPages);
  const signedFreePages = safeCap - uniqueDemandPages;
  const load = 1 - signedFreePages / safeCap;

  return {
    uniqueDemandPages,
    pairedPages,
    servedPages,
    poolShortagePages,
    windowOverflowRollbackPages,
    indexOverflowRollbackPages,
    rolledBackPages,
    evictableCachedPages,
    signedFreePages,
    load,
  };
}

export interface VsmFeedbackPollContext {
  readonly options: NormalizedVirtualShadowMapDynamicBudgetOptions;
  readonly assets: KernelAssetApi;
  readonly deviceEpoch: number;
  readonly poolBufferId: BufferId;
  readonly poolCapacity: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly committedGeneration: number;
  readonly currentFrameIndex: number;
  readonly onStaleDropped?: (() => void) | undefined;
}

export interface VsmFeedbackStageContext {
  readonly enabled: boolean;
  readonly assets: KernelAssetApi;
  readonly deviceEpoch: number;
  readonly poolBufferId: BufferId;
  readonly poolCapacity: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly submittedLodBias: number;
  readonly onStaleDropped?: (() => void) | undefined;
}

export interface VsmFeedbackCommitContext {
  readonly enabled: boolean;
  readonly assets: KernelAssetApi;
  readonly deviceEpoch: number;
  readonly poolBufferId: BufferId;
  readonly poolCapacity: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly projectionGeneration: number;
  readonly committedFrameIndex: number;
  readonly submittedLodBias: number;
  readonly onStaleDropped?: (() => void) | undefined;
  readonly onAsyncSampleReady?: ((tag: InFlightFeedbackTag, bytes: Uint8Array) => void) | undefined;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function resolveTransportCapabilities(assets: KernelAssetApi | undefined): {
  readonly canPoolInFrame: boolean;
  readonly maxInFlightSlots: number;
  readonly poolStats: KernelFrameReadbackPoolStats | null;
} {
  const poolStats =
    assets !== undefined && typeof assets.getFrameReadbackPoolStats === 'function'
      ? assets.getFrameReadbackPoolStats()
      : null;
  const hasSchedule =
    assets !== undefined &&
    typeof assets.scheduleFrameReadBuffer === 'function' &&
    typeof assets.pollReadBuffer === 'function';
  const poolCapable =
    poolStats === null || (poolStats.maxSlots > 0 && poolStats.capabilityAvailable !== false);
  if (hasSchedule && poolCapable) {
    const cap =
      poolStats !== null
        ? Math.max(1, Math.min(DEFAULT_MAX_IN_FLIGHT_SLOTS, poolStats.maxSlots))
        : DEFAULT_MAX_IN_FLIGHT_SLOTS;
    return { canPoolInFrame: true, maxInFlightSlots: cap, poolStats };
  }
  return { canPoolInFrame: false, maxInFlightSlots: 1, poolStats };
}

export class VsmDynamicBudgetFeedbackController {
  private enabled = false;
  private sessionId = 1;
  private pressureEpoch = 1;
  private loadLimit = VSM_DEFAULT_DYNAMIC_LOAD_LIMIT;
  private recoveryLoadRatio = VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO;
  private maxLodBias = VSM_DEFAULT_DYNAMIC_MAX_LOD_BIAS;
  private lodBias = 0;
  private lastObservedLoad: number | null = null;
  private lastSignedFreePages: number | null = null;
  private lastUniqueDemandPages: number | null = null;
  private lastServedPages: number | null = null;
  private lastPoolShortagePages: number | null = null;
  private lastRollbackPages: number | null = null;
  private lastMustResidentPages: number | null = null;
  private lastEvictableCachedPages: number | null = null;
  private lastUnsatisfiedDemandPages: number | null = null;
  private lastFeedbackFrameIndex: number | null = null;
  private lastFeedbackAgeFrames: number | null = null;
  private lastOverBudgetFrameIndex: number | null = null;
  private lastRecoveryStepFrameIndex: number | null = null;
  private consecutiveRebounds = 0;
  private stagedTicket: StagedPreSubmitReadback | undefined;
  private batchDepth = 0;
  private readonly batchPendingCommits: BatchPendingCommit[] = [];
  private readonly inFlightQueue: InFlightFeedbackTag[] = [];
  private readonly drainingOrphans: DrainingOrphanTicket[] = [];
  private pendingFallbackPromises = 0;
  private pendingAsyncSamples: { readonly tag: InFlightFeedbackTag; readonly bytes: Uint8Array }[] =
    [];
  private peakInFlightCount = 0;
  private lastMaxInFlightSlots = 1;
  private lastTransportMode: TransportMode = 'disabled';
  private lastPoolStats: KernelFrameReadbackPoolStats | null = null;
  private feedbackReadbacksIssued = 0;
  private feedbackTicketsReclaimed = 0;
  private feedbackUpdatesApplied = 0;
  private droppedStaleFeedbacks = 0;

  get currentLodBias(): number {
    return this.enabled ? this.lodBias : 0;
  }

  get currentPressureEpoch(): number {
    return this.pressureEpoch;
  }

  private refreshCachedPoolStats(assets: KernelAssetApi | undefined): void {
    const caps = resolveTransportCapabilities(assets);
    this.lastMaxInFlightSlots = caps.maxInFlightSlots;
    this.lastPoolStats = caps.poolStats;
  }

  private clearBiasAndObservationState(preserveCounters: boolean): void {
    this.sessionId += 1;
    this.pressureEpoch += 1;
    this.lodBias = 0;
    this.lastObservedLoad = null;
    this.lastSignedFreePages = null;
    this.lastUniqueDemandPages = null;
    this.lastServedPages = null;
    this.lastPoolShortagePages = null;
    this.lastRollbackPages = null;
    this.lastMustResidentPages = null;
    this.lastEvictableCachedPages = null;
    this.lastUnsatisfiedDemandPages = null;
    this.lastFeedbackFrameIndex = null;
    this.lastFeedbackAgeFrames = null;
    this.lastOverBudgetFrameIndex = null;
    this.lastRecoveryStepFrameIndex = null;
    this.consecutiveRebounds = 0;
    this.pendingAsyncSamples.length = 0;
    if (!preserveCounters) {
      this.peakInFlightCount = 0;
      this.feedbackReadbacksIssued = 0;
      this.feedbackTicketsReclaimed = 0;
      this.feedbackUpdatesApplied = 0;
      this.droppedStaleFeedbacks = 0;
    }
  }

  private releaseSingleTicket(
    ticketId: number,
    ticketEpoch: number,
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    retireSlot = false,
  ): void {
    if (ticketId <= 0 || ticketEpoch !== currentDeviceEpoch) {
      return;
    }
    if (assets !== undefined && typeof assets.discardReadbackTicket === 'function') {
      assets.discardReadbackTicket(ticketId, retireSlot ? { retireSlot: true } : undefined);
      this.feedbackTicketsReclaimed += 1;
      return;
    }
    if (assets !== undefined && typeof assets.pollReadBuffer === 'function') {
      if (assets.pollReadBuffer(ticketId) !== undefined) {
        this.feedbackTicketsReclaimed += 1;
        return;
      }
      this.drainingOrphans.push({ ticketId, deviceEpoch: ticketEpoch });
    }
  }

  private abandonBatchPending(
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    retireSlot = false,
  ): void {
    if (this.batchPendingCommits.length === 0) return;
    const pending = this.batchPendingCommits.splice(0, this.batchPendingCommits.length);
    for (const entry of pending) {
      if (entry.kind !== 'pooled') continue;
      const { ticketId, deviceEpoch } = entry.tag;
      if (ticketId <= 0 || deviceEpoch !== currentDeviceEpoch || assets === undefined) continue;
      if (retireSlot && typeof assets.discardReadbackTicket === 'function') {
        assets.discardReadbackTicket(ticketId, { retireSlot: true });
      } else if (typeof assets.abandonStagedFrameReadBuffer === 'function') {
        assets.abandonStagedFrameReadBuffer(ticketId);
      } else {
        assets.discardReadbackTicket?.(ticketId);
      }
    }
  }

  beginFrameBatch(): void {
    this.batchDepth += 1;
  }

  endFrameBatch(
    succeeded: boolean,
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
  ): void {
    if (!succeeded) {
      this.abortFrameBatch(assets, currentDeviceEpoch);
      return;
    }
    if (this.batchDepth === 0) return;
    this.batchDepth -= 1;
    if (this.batchDepth > 0) return;
    const pending = this.batchPendingCommits.splice(0, this.batchPendingCommits.length);
    for (const entry of pending) {
      if (entry.kind === 'pooled') {
        const tag = entry.tag;
        const stillValid =
          this.enabled &&
          tag.sessionId === this.sessionId &&
          tag.pressureEpoch === this.pressureEpoch &&
          tag.deviceEpoch === currentDeviceEpoch;
        if (stillValid) {
          this.pushInFlight(tag);
          this.lastTransportMode = 'pooled-in-frame';
          this.feedbackReadbacksIssued += 1;
        } else if (tag.ticketId > 0 && tag.deviceEpoch === currentDeviceEpoch) {
          assets?.discardReadbackTicket?.(tag.ticketId);
        }
      } else {
        const { ctx, baseTag } = entry;
        if (
          !this.enabled ||
          baseTag.sessionId !== this.sessionId ||
          baseTag.pressureEpoch !== this.pressureEpoch ||
          baseTag.deviceEpoch !== currentDeviceEpoch
        ) {
          continue;
        }
        this.issueFallbackReadback(ctx, baseTag);
      }
    }
    this.refreshCachedPoolStats(assets);
  }

  abortFrameBatch(assets: KernelAssetApi | undefined, currentDeviceEpoch: number): void {
    this.batchDepth = 0;
    this.abandonStaged(assets, currentDeviceEpoch);
    this.abandonBatchPending(assets, currentDeviceEpoch, false);
    this.refreshCachedPoolStats(assets);
  }

  abandonStaged(
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    retireSlot = false,
  ): void {
    const st = this.stagedTicket;
    if (st === undefined) return;
    this.stagedTicket = undefined;
    if (st.ticketId > 0 && st.deviceEpoch === currentDeviceEpoch && assets !== undefined) {
      if (retireSlot && typeof assets.discardReadbackTicket === 'function') {
        assets.discardReadbackTicket(st.ticketId, { retireSlot: true });
      } else if (typeof assets.abandonStagedFrameReadBuffer === 'function') {
        assets.abandonStagedFrameReadBuffer(st.ticketId);
      } else if (typeof assets.discardReadbackTicket === 'function') {
        assets.discardReadbackTicket(st.ticketId);
      }
    }
    this.refreshCachedPoolStats(assets);
  }

  private reclaimAllInFlight(
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    countAsStaleDrop: boolean,
    onStaleDropped?: () => void,
    retireSlot = false,
  ): void {
    this.abandonStaged(assets, currentDeviceEpoch, retireSlot);
    if (this.inFlightQueue.length === 0) return;
    const queued = this.inFlightQueue.splice(0, this.inFlightQueue.length);
    this.sessionId += 1;
    for (const active of queued) {
      this.releaseSingleTicket(
        active.ticketId,
        active.deviceEpoch,
        assets,
        currentDeviceEpoch,
        retireSlot,
      );
      if (countAsStaleDrop) {
        this.recordStaleDrop(onStaleDropped);
      }
    }
  }

  /** Non-blockingly drains or discards orphaned tickets on the current device epoch. */
  drainOrphanTickets(
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    retireSlot = false,
  ): void {
    if (this.drainingOrphans.length === 0) return;
    let writeIdx = 0;
    for (let i = 0; i < this.drainingOrphans.length; i++) {
      const entry = this.drainingOrphans[i];
      if (entry === undefined || entry.deviceEpoch !== currentDeviceEpoch) {
        continue;
      }
      if (assets !== undefined && typeof assets.discardReadbackTicket === 'function') {
        assets.discardReadbackTicket(entry.ticketId, retireSlot ? { retireSlot: true } : undefined);
        this.feedbackTicketsReclaimed += 1;
        continue;
      }
      if (
        assets !== undefined &&
        typeof assets.pollReadBuffer === 'function' &&
        assets.pollReadBuffer(entry.ticketId) !== undefined
      ) {
        this.feedbackTicketsReclaimed += 1;
        continue;
      }
      this.drainingOrphans[writeIdx++] = entry;
    }
    this.drainingOrphans.length = writeIdx;
  }

  /** Reclaims only this controller's owned tickets, trims strictly idle pool capacity, and resets state.
   *  Preserves `batchDepth` by default so mid-batch option toggles cannot break an active outer batch. */
  reclaimAndReset(
    assets: KernelAssetApi | undefined,
    currentDeviceEpoch: number,
    preserveCounters = false,
    resetBatchDepth = false,
  ): void {
    this.enabled = false;
    this.lastTransportMode = 'disabled';
    if (resetBatchDepth) {
      this.batchDepth = 0;
    }
    this.abandonBatchPending(assets, currentDeviceEpoch, true);
    this.reclaimAllInFlight(assets, currentDeviceEpoch, false, undefined, true);
    this.drainOrphanTickets(assets, currentDeviceEpoch, true);
    assets?.trimIdleFrameReadbackPool?.();
    this.clearBiasAndObservationState(preserveCounters);
    this.refreshCachedPoolStats(assets);
  }

  /** Drops old-device handles after WebGPU device loss without calling discard on the new device. */
  dropOnDeviceRecovery(): void {
    this.enabled = false;
    this.lastTransportMode = 'disabled';
    this.batchDepth = 0;
    this.stagedTicket = undefined;
    this.batchPendingCommits.length = 0;
    this.inFlightQueue.length = 0;
    this.drainingOrphans.length = 0;
    this.lastPoolStats = null;
    this.clearBiasAndObservationState(false);
  }

  reset(
    preserveCounters = false,
    assets?: KernelAssetApi | undefined,
    currentDeviceEpoch?: number | undefined,
  ): void {
    if (currentDeviceEpoch !== undefined) {
      this.reclaimAndReset(assets, currentDeviceEpoch, preserveCounters);
      return;
    }
    this.enabled = false;
    this.lastTransportMode = 'disabled';
    this.batchDepth = 0;
    this.stagedTicket = undefined;
    this.batchPendingCommits.length = 0;
    this.inFlightQueue.length = 0;
    this.drainingOrphans.length = 0;
    this.clearBiasAndObservationState(preserveCounters);
  }

  /**
   * Advances `pressureEpoch` and discards all pre-discontinuity tickets BEFORE `pollBeforePrepare`
   * can apply a ready pre-cut/pre-clear sample (`camera-cut`, `manual-invalidation`, pool/config reset).
   */
  onPressureDiscontinuity(
    assets?: KernelAssetApi | undefined,
    currentDeviceEpoch?: number | undefined,
    onStaleDropped?: () => void,
  ): void {
    if (currentDeviceEpoch !== undefined) {
      this.abandonStaged(assets, currentDeviceEpoch);
      this.abandonBatchPending(assets, currentDeviceEpoch, false);
      if (this.inFlightQueue.length > 0) {
        this.reclaimAllInFlight(assets, currentDeviceEpoch, true, onStaleDropped);
      }
      this.drainOrphanTickets(assets, currentDeviceEpoch);
    } else {
      this.stagedTicket = undefined;
      this.batchPendingCommits.length = 0;
      this.inFlightQueue.length = 0;
    }
    if (this.pendingAsyncSamples.length > 0) {
      const dropped = this.pendingAsyncSamples.length;
      this.pendingAsyncSamples.length = 0;
      for (let i = 0; i < dropped; i++) this.recordStaleDrop(onStaleDropped);
    }
    this.sessionId += 1;
    this.pressureEpoch += 1;
    this.lodBias = 0;
    this.lastOverBudgetFrameIndex = null;
    this.lastRecoveryStepFrameIndex = null;
    this.consecutiveRebounds = 0;
    this.refreshCachedPoolStats(assets);
  }

  onPoolOrConfigReset(
    assets?: KernelAssetApi | undefined,
    currentDeviceEpoch?: number | undefined,
    onStaleDropped?: () => void,
  ): void {
    this.onPressureDiscontinuity(assets, currentDeviceEpoch, onStaleDropped);
  }

  private recordStaleDrop(onStaleDropped?: () => void): void {
    this.droppedStaleFeedbacks += 1;
    onStaleDropped?.();
  }

  private isTagValid(tag: InFlightFeedbackTag, ctx: VsmFeedbackPollContext): boolean {
    if (
      tag.sessionId !== this.sessionId ||
      tag.pressureEpoch !== this.pressureEpoch ||
      tag.deviceEpoch !== ctx.deviceEpoch ||
      tag.poolBufferId !== ctx.poolBufferId ||
      tag.poolCapacity !== ctx.poolCapacity ||
      tag.clipmapLevels !== ctx.clipmapLevels
    ) {
      return false;
    }
    const age = ctx.currentFrameIndex - tag.submittedFrameIndex;
    if (age < 0 || age > ctx.options.maxFeedbackAgeFrames) {
      return false;
    }
    if (
      this.lastFeedbackFrameIndex !== null &&
      tag.submittedFrameIndex <= this.lastFeedbackFrameIndex
    ) {
      return false;
    }
    return true;
  }

  private applyFeedbackBytes(
    tag: InFlightFeedbackTag,
    bytes: Uint8Array,
    ctx: VsmFeedbackPollContext,
  ): void {
    if (bytes.byteLength < 28 || tag.poolCapacity <= 0) {
      this.recordStaleDrop(ctx.onStaleDropped);
      return;
    }
    if (!this.isTagValid(tag, ctx)) {
      this.recordStaleDrop(ctx.onStaleDropped);
      return;
    }

    const wordLen = Math.floor(bytes.byteLength / 4);
    const words =
      (bytes.byteOffset & 3) === 0
        ? new Uint32Array(bytes.buffer, bytes.byteOffset, wordLen)
        : new Uint32Array(bytes.slice(0, wordLen * 4).buffer);
    const breakdown = computeVsmBudgetDemandBreakdown(words, tag.poolCapacity);
    const {
      uniqueDemandPages,
      pairedPages,
      servedPages,
      poolShortagePages,
      rolledBackPages,
      evictableCachedPages,
      signedFreePages,
      load,
    } = breakdown;
    const ageFrames = ctx.currentFrameIndex - tag.submittedFrameIndex;

    this.lastObservedLoad = load;
    this.lastSignedFreePages = signedFreePages;
    this.lastUniqueDemandPages = uniqueDemandPages;
    this.lastServedPages = servedPages;
    this.lastPoolShortagePages = poolShortagePages;
    this.lastRollbackPages = rolledBackPages;
    this.lastMustResidentPages = pairedPages;
    this.lastEvictableCachedPages = evictableCachedPages;
    this.lastUnsatisfiedDemandPages = poolShortagePages;
    this.lastFeedbackFrameIndex = tag.submittedFrameIndex;
    this.lastFeedbackAgeFrames = ageFrames;
    this.feedbackUpdatesApplied += 1;

    const opts = ctx.options;
    const recoveryRatio = clamp(
      opts.recoveryLoadRatio ?? VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO,
      0.5,
      1.0,
    );
    this.recoveryLoadRatio = recoveryRatio;
    const recoveryLoadLimit = opts.loadLimit * recoveryRatio;
    const isOverBudget = load > opts.loadLimit || poolShortagePages > 0;

    if (isOverBudget) {
      if (
        this.lastRecoveryStepFrameIndex !== null &&
        ctx.currentFrameIndex - this.lastRecoveryStepFrameIndex <= REBOUND_DETECTION_WINDOW_FRAMES
      ) {
        this.consecutiveRebounds = Math.min(4, this.consecutiveRebounds + 1);
      }
      this.lastRecoveryStepFrameIndex = null;
      this.lastOverBudgetFrameIndex = ctx.currentFrameIndex;
      const effectiveOverLoad = Math.max(
        load,
        poolShortagePages > 0 ? opts.loadLimit * 1.02 : load,
      );
      const target = Math.max(
        0,
        tag.submittedLodBias + Math.log2(effectiveOverLoad / opts.loadLimit),
      );
      this.lodBias = lerp(this.lodBias, target, opts.overBudgetLerp);
    } else if (load < recoveryLoadLimit) {
      if (load < recoveryLoadLimit * 0.85) {
        this.consecutiveRebounds = 0;
      }
      const effectiveDelay = opts.recoveryDelayFrames * 2 ** this.consecutiveRebounds;
      if (
        this.lastOverBudgetFrameIndex === null ||
        ctx.currentFrameIndex - this.lastOverBudgetFrameIndex > effectiveDelay
      ) {
        const prevBias = this.lodBias;
        const target =
          load > 0 ? Math.max(0, tag.submittedLodBias + Math.log2(load / recoveryLoadLimit)) : 0;
        this.lodBias = lerp(this.lodBias, target, opts.recoveryLerp);
        if (this.lodBias < prevBias) {
          this.lastRecoveryStepFrameIndex = ctx.currentFrameIndex;
        }
      }
    }

    this.lodBias = clamp(this.lodBias, 0, opts.maxLodBias);
    if (this.lodBias < 1e-4) this.lodBias = 0;
    if (this.lodBias === 0 && load < recoveryLoadLimit * 0.85) {
      this.consecutiveRebounds = 0;
      this.lastRecoveryStepFrameIndex = null;
    }
  }

  private applyNewestSample(
    samples: readonly { readonly tag: InFlightFeedbackTag; readonly bytes: Uint8Array }[],
    ctx: VsmFeedbackPollContext,
  ): void {
    if (samples.length === 0) return;
    let newestIdx = 0;
    for (let i = 1; i < samples.length; i++) {
      const cand = samples[i];
      const best = samples[newestIdx];
      if (cand && best && cand.tag.submittedFrameIndex >= best.tag.submittedFrameIndex) {
        newestIdx = i;
      }
    }
    for (let i = 0; i < samples.length; i++) {
      if (i !== newestIdx) this.recordStaleDrop(ctx.onStaleDropped);
    }
    const winner = samples[newestIdx];
    if (winner !== undefined) {
      this.applyFeedbackBytes(winner.tag, winner.bytes, ctx);
    }
  }

  private pollInFlightTickets(ctx: VsmFeedbackPollContext): void {
    if (this.inFlightQueue.length === 0) return;
    const stillPending: InFlightFeedbackTag[] = [];
    const readySamples: { readonly tag: InFlightFeedbackTag; readonly bytes: Uint8Array }[] = [];
    const pollFn = ctx.assets.pollReadBuffer;
    for (const active of this.inFlightQueue) {
      if (!this.isTagValid(active, ctx)) {
        this.releaseSingleTicket(active.ticketId, active.deviceEpoch, ctx.assets, ctx.deviceEpoch);
        this.recordStaleDrop(ctx.onStaleDropped);
        continue;
      }
      const bytes =
        active.ticketId > 0 && typeof pollFn === 'function' ? pollFn(active.ticketId) : undefined;
      if (bytes !== undefined) {
        this.feedbackTicketsReclaimed += 1;
        readySamples.push({ tag: active, bytes });
      } else {
        stillPending.push(active);
      }
    }
    this.applyNewestSample(readySamples, ctx);
    this.inFlightQueue.length = 0;
    for (const pending of stillPending) {
      if (!this.isTagValid(pending, ctx)) {
        this.releaseSingleTicket(
          pending.ticketId,
          pending.deviceEpoch,
          ctx.assets,
          ctx.deviceEpoch,
        );
        this.recordStaleDrop(ctx.onStaleDropped);
      } else {
        this.inFlightQueue.push(pending);
      }
    }
  }

  private hasActiveFeedbackResources(): boolean {
    return (
      this.enabled ||
      this.stagedTicket !== undefined ||
      this.inFlightQueue.length > 0 ||
      this.pendingAsyncSamples.length > 0
    );
  }

  pollBeforePrepare(ctx: VsmFeedbackPollContext): number {
    this.loadLimit = ctx.options.loadLimit;
    this.recoveryLoadRatio = clamp(
      ctx.options.recoveryLoadRatio ?? VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO,
      0.5,
      1.0,
    );
    this.maxLodBias = ctx.options.maxLodBias;
    this.drainOrphanTickets(ctx.assets, ctx.deviceEpoch);
    if (!ctx.options.enabled) {
      if (this.hasActiveFeedbackResources()) {
        this.reclaimAndReset(ctx.assets, ctx.deviceEpoch, true);
      } else {
        this.refreshCachedPoolStats(ctx.assets);
      }
      return 0;
    }
    this.enabled = true;
    this.lodBias = clamp(this.lodBias, 0, ctx.options.maxLodBias);
    if (this.pendingAsyncSamples.length > 0) {
      const queued = this.pendingAsyncSamples.splice(0, this.pendingAsyncSamples.length);
      this.applyNewestSample(queued, ctx);
    }
    this.pollInFlightTickets(ctx);
    this.refreshCachedPoolStats(ctx.assets);
    return this.lodBias;
  }

  private pruneIncompatibleInFlight(
    assets: KernelAssetApi,
    deviceEpoch: number,
    poolBufferId: BufferId,
    poolCapacity: number,
    clipmapLevels: VirtualShadowMapClipmapLevelCount,
    onStaleDropped?: () => void,
  ): void {
    if (this.inFlightQueue.length === 0) return;
    let writeIdx = 0;
    for (let i = 0; i < this.inFlightQueue.length; i++) {
      const cur = this.inFlightQueue[i];
      if (cur === undefined) continue;
      if (
        cur.sessionId !== this.sessionId ||
        cur.pressureEpoch !== this.pressureEpoch ||
        cur.deviceEpoch !== deviceEpoch ||
        cur.poolBufferId !== poolBufferId ||
        cur.poolCapacity !== poolCapacity ||
        cur.clipmapLevels !== clipmapLevels
      ) {
        this.releaseSingleTicket(cur.ticketId, cur.deviceEpoch, assets, deviceEpoch);
        this.recordStaleDrop(onStaleDropped);
      } else {
        this.inFlightQueue[writeIdx++] = cur;
      }
    }
    this.inFlightQueue.length = writeIdx;
  }

  /** Stages an in-frame pooled readback copy BEFORE `submitFrame` encodes commands (`0` extra `queue.submit`). */
  stageBeforeSubmit(ctx: VsmFeedbackStageContext): void {
    this.abandonStaged(ctx.assets, ctx.deviceEpoch);
    this.drainOrphanTickets(ctx.assets, ctx.deviceEpoch);
    if (!ctx.enabled || !this.enabled || ctx.poolBufferId === 0) {
      this.refreshCachedPoolStats(ctx.assets);
      return;
    }
    this.pruneIncompatibleInFlight(
      ctx.assets,
      ctx.deviceEpoch,
      ctx.poolBufferId,
      ctx.poolCapacity,
      ctx.clipmapLevels,
      ctx.onStaleDropped,
    );
    const caps = resolveTransportCapabilities(ctx.assets);
    this.lastMaxInFlightSlots = caps.maxInFlightSlots;
    this.lastPoolStats = caps.poolStats;
    if (
      !caps.canPoolInFrame ||
      this.inFlightQueue.length + this.batchPendingCommits.length >= caps.maxInFlightSlots ||
      this.drainingOrphans.length >= MAX_DRAINING_ORPHAN_TICKETS ||
      typeof ctx.assets.scheduleFrameReadBuffer !== 'function'
    ) {
      return;
    }
    const ticketId = ctx.assets.scheduleFrameReadBuffer(
      ctx.poolBufferId,
      VSM_FEEDBACK_READBACK_BYTES,
    );
    if (ticketId !== undefined && ticketId > 0) {
      this.stagedTicket = {
        ticketId,
        sessionId: this.sessionId,
        pressureEpoch: this.pressureEpoch,
        deviceEpoch: ctx.deviceEpoch,
        poolBufferId: ctx.poolBufferId,
        poolCapacity: ctx.poolCapacity,
        clipmapLevels: ctx.clipmapLevels,
        submittedLodBias: ctx.submittedLodBias,
      };
      this.lastTransportMode = 'pooled-in-frame';
    }
    this.refreshCachedPoolStats(ctx.assets);
  }

  private pushInFlight(tag: InFlightFeedbackTag): void {
    this.inFlightQueue.push(tag);
    if (this.inFlightQueue.length > this.peakInFlightCount) {
      this.peakInFlightCount = this.inFlightQueue.length;
    }
  }

  private tryCommitStagedTicket(ctx: VsmFeedbackCommitContext): boolean {
    const st = this.stagedTicket;
    if (st === undefined) return false;
    this.stagedTicket = undefined;
    const matches =
      st.sessionId === this.sessionId &&
      st.pressureEpoch === this.pressureEpoch &&
      st.deviceEpoch === ctx.deviceEpoch &&
      st.poolBufferId === ctx.poolBufferId &&
      st.poolCapacity === ctx.poolCapacity &&
      st.clipmapLevels === ctx.clipmapLevels;
    if (matches) {
      const tag: InFlightFeedbackTag = {
        ticketId: st.ticketId,
        sessionId: st.sessionId,
        pressureEpoch: st.pressureEpoch,
        deviceEpoch: st.deviceEpoch,
        poolBufferId: st.poolBufferId,
        poolCapacity: st.poolCapacity,
        clipmapLevels: st.clipmapLevels,
        projectionGeneration: ctx.projectionGeneration,
        submittedFrameIndex: ctx.committedFrameIndex,
        submittedLodBias: st.submittedLodBias,
        transport: 'pooled-in-frame',
      };
      if (this.batchDepth > 0) {
        this.batchPendingCommits.push({ kind: 'pooled', tag });
        this.lastTransportMode = 'pooled-in-frame';
        this.refreshCachedPoolStats(ctx.assets);
        return true;
      }
      this.pushInFlight(tag);
      this.lastTransportMode = 'pooled-in-frame';
      this.feedbackReadbacksIssued += 1;
      this.refreshCachedPoolStats(ctx.assets);
      return true;
    }
    if (st.ticketId > 0 && st.deviceEpoch === ctx.deviceEpoch) {
      if (typeof ctx.assets.abandonStagedFrameReadBuffer === 'function') {
        ctx.assets.abandonStagedFrameReadBuffer(st.ticketId);
      } else {
        ctx.assets.discardReadbackTicket?.(st.ticketId);
      }
    }
    return false;
  }

  private issuePromiseFallbackReadback(
    ctx: VsmFeedbackCommitContext,
    baseTag: Omit<InFlightFeedbackTag, 'ticketId' | 'transport'>,
  ): void {
    if (
      typeof ctx.assets.readBuffer !== 'function' ||
      this.pendingFallbackPromises >= MAX_PENDING_PROMISE_FALLBACKS
    ) {
      return;
    }
    const tag: InFlightFeedbackTag = { ...baseTag, ticketId: 0, transport: 'async-promise' };
    this.pushInFlight(tag);
    this.lastTransportMode = 'async-promise';
    this.pendingFallbackPromises += 1;
    this.feedbackReadbacksIssued += 1;
    void ctx.assets
      .readBuffer(ctx.poolBufferId, VSM_FEEDBACK_READBACK_BYTES)
      .then((bytes) => {
        this.pendingFallbackPromises = Math.max(0, this.pendingFallbackPromises - 1);
        const qIdx = this.inFlightQueue.indexOf(tag);
        if (
          !this.enabled ||
          qIdx < 0 ||
          tag.sessionId !== this.sessionId ||
          tag.pressureEpoch !== this.pressureEpoch ||
          tag.deviceEpoch !== ctx.deviceEpoch
        ) {
          return;
        }
        this.inFlightQueue.splice(qIdx, 1);
        this.feedbackTicketsReclaimed += 1;
        if (bytes === undefined) return;
        this.pendingAsyncSamples.push({ tag, bytes });
        ctx.onAsyncSampleReady?.(tag, bytes);
      })
      .catch(() => {
        this.pendingFallbackPromises = Math.max(0, this.pendingFallbackPromises - 1);
        const qIdx = this.inFlightQueue.indexOf(tag);
        if (qIdx >= 0) this.inFlightQueue.splice(qIdx, 1);
      });
  }

  private issueFallbackReadback(
    ctx: VsmFeedbackCommitContext,
    baseTag: Omit<InFlightFeedbackTag, 'ticketId' | 'transport'>,
  ): void {
    const caps = resolveTransportCapabilities(ctx.assets);
    this.lastMaxInFlightSlots = caps.maxInFlightSlots;
    this.lastPoolStats = caps.poolStats;
    if (
      this.inFlightQueue.length >= caps.maxInFlightSlots ||
      this.drainingOrphans.length >= MAX_DRAINING_ORPHAN_TICKETS
    ) {
      return;
    }
    if (
      typeof ctx.assets.beginReadBuffer === 'function' &&
      typeof ctx.assets.pollReadBuffer === 'function'
    ) {
      const ticketId = ctx.assets.beginReadBuffer(ctx.poolBufferId, VSM_FEEDBACK_READBACK_BYTES);
      if (ticketId !== undefined && ticketId > 0) {
        this.pushInFlight({ ...baseTag, ticketId, transport: 'legacy-out-of-frame' });
        this.lastTransportMode = 'legacy-out-of-frame';
        this.feedbackReadbacksIssued += 1;
      }
      return;
    }
    this.issuePromiseFallbackReadback(ctx, baseTag);
  }

  /** Commits a pre-staged in-frame readback after `submitFrame` succeeds, or issues fallback readback. */
  commitStagedOrIssue(ctx: VsmFeedbackCommitContext): void {
    this.drainOrphanTickets(ctx.assets, ctx.deviceEpoch);
    if (!ctx.enabled || !this.enabled || ctx.poolBufferId === 0) {
      this.reclaimAllInFlight(ctx.assets, ctx.deviceEpoch, false);
      this.refreshCachedPoolStats(ctx.assets);
      return;
    }
    this.pruneIncompatibleInFlight(
      ctx.assets,
      ctx.deviceEpoch,
      ctx.poolBufferId,
      ctx.poolCapacity,
      ctx.clipmapLevels,
      ctx.onStaleDropped,
    );
    if (this.tryCommitStagedTicket(ctx)) return;

    const caps = resolveTransportCapabilities(ctx.assets);
    this.lastMaxInFlightSlots = caps.maxInFlightSlots;
    this.lastPoolStats = caps.poolStats;
    if (caps.canPoolInFrame && typeof ctx.assets.scheduleFrameReadBuffer === 'function') {
      return;
    }
    if (
      this.inFlightQueue.length + this.batchPendingCommits.length >= caps.maxInFlightSlots ||
      this.drainingOrphans.length >= MAX_DRAINING_ORPHAN_TICKETS
    ) {
      return;
    }
    const baseTag: Omit<InFlightFeedbackTag, 'ticketId' | 'transport'> = {
      sessionId: this.sessionId,
      pressureEpoch: this.pressureEpoch,
      deviceEpoch: ctx.deviceEpoch,
      poolBufferId: ctx.poolBufferId,
      poolCapacity: ctx.poolCapacity,
      clipmapLevels: ctx.clipmapLevels,
      projectionGeneration: ctx.projectionGeneration,
      submittedFrameIndex: ctx.committedFrameIndex,
      submittedLodBias: ctx.submittedLodBias,
    };
    if (this.batchDepth > 0) {
      this.batchPendingCommits.push({ kind: 'fallback', ctx, baseTag });
      return;
    }
    if (
      typeof ctx.assets.beginReadBuffer !== 'function' &&
      typeof ctx.assets.readBuffer !== 'function'
    ) {
      this.lastTransportMode = 'disabled';
      return;
    }
    this.issueFallbackReadback(ctx, baseTag);
  }

  issueAfterCommit(ctx: VsmFeedbackCommitContext): void {
    this.commitStagedOrIssue(ctx);
  }

  snapshot(): VirtualShadowMapDynamicBudgetDiagnostics {
    return {
      enabled: this.enabled,
      currentLodBias: this.enabled ? this.lodBias : 0,
      loadLimit: this.loadLimit,
      recoveryLoadLimit: this.loadLimit * this.recoveryLoadRatio,
      maxLodBias: this.maxLodBias,
      lastObservedLoad: this.lastObservedLoad,
      lastSignedFreePages: this.lastSignedFreePages,
      lastUniqueDemandPages: this.lastUniqueDemandPages,
      lastServedPages: this.lastServedPages,
      lastPoolShortagePages: this.lastPoolShortagePages,
      lastRollbackPages: this.lastRollbackPages,
      lastMustResidentPages: this.lastMustResidentPages,
      lastEvictableCachedPages: this.lastEvictableCachedPages,
      lastUnsatisfiedDemandPages: this.lastUnsatisfiedDemandPages,
      lastFeedbackFrameIndex: this.lastFeedbackFrameIndex,
      lastFeedbackAgeFrames: this.lastFeedbackAgeFrames,
      lastOverBudgetFrameIndex: this.lastOverBudgetFrameIndex,
      feedbackReadbackInFlight: this.inFlightQueue.length > 0 || this.stagedTicket !== undefined,
      feedbackReadbacksIssued: this.feedbackReadbacksIssued,
      feedbackTicketsReclaimed: this.feedbackTicketsReclaimed,
      drainingOrphanTickets: this.drainingOrphans.length,
      feedbackUpdatesApplied: this.feedbackUpdatesApplied,
      droppedStaleFeedbacks: this.droppedStaleFeedbacks,
      transportMode: this.enabled ? this.lastTransportMode : 'disabled',
      pressureEpoch: this.pressureEpoch,
      inFlightCount: this.inFlightQueue.length,
      peakInFlightCount: this.peakInFlightCount,
      maxInFlightSlots: this.lastMaxInFlightSlots,
      poolStats: this.lastPoolStats,
    };
  }
}

interface PendingRetirementEntry {
  readonly id: number;
  readonly deviceEpoch: number;
  readonly buffers: readonly BufferId[];
  readonly bytes: number;
  readonly countAsPoolRetirement: boolean;
}

export class VsmDeferredBufferRetirementQueue {
  private nextEntryId = 1;
  private readonly entries = new Map<number, PendingRetirementEntry>();
  private totalRetiringBytes = 0;

  get pendingCount(): number {
    return this.entries.size;
  }

  get retiringBytes(): number {
    return this.totalRetiringBytes;
  }

  retireBuffers(args: {
    readonly kernel: RenderKernelExecutionTarget;
    readonly assets: KernelAssetApi;
    readonly deviceEpoch: number;
    readonly buffers: readonly BufferId[];
    readonly bytes: number;
    readonly usedInSubmittedFrame: boolean;
    readonly countAsPoolRetirement: boolean;
    readonly onRetired: (countAsPoolRetirement: boolean) => void;
  }): void {
    const validBuffers = args.buffers.filter((b) => b !== 0);
    if (validBuffers.length === 0) {
      if (args.countAsPoolRetirement) args.onRetired(true);
      return;
    }

    const waitWorkDone = args.usedInSubmittedFrame ? args.kernel.onSubmittedWorkDone : undefined;
    if (typeof waitWorkDone !== 'function') {
      for (const b of validBuffers) args.assets.destroyBuffer(b);
      args.onRetired(args.countAsPoolRetirement);
      return;
    }

    const id = this.nextEntryId++;
    const entry: PendingRetirementEntry = {
      id,
      deviceEpoch: args.deviceEpoch,
      buffers: validBuffers,
      bytes: Math.max(0, args.bytes),
      countAsPoolRetirement: args.countAsPoolRetirement,
    };
    this.entries.set(id, entry);
    this.totalRetiringBytes += entry.bytes;

    const finalize = (): void => {
      const current = this.entries.get(id);
      if (current === undefined) return;
      this.entries.delete(id);
      this.totalRetiringBytes = Math.max(0, this.totalRetiringBytes - current.bytes);
      for (const b of current.buffers) args.assets.destroyBuffer(b);
      args.onRetired(current.countAsPoolRetirement);
    };

    void waitWorkDone.call(args.kernel).then(finalize, finalize);
  }

  /** Drops handles after device loss without invoking `destroyBuffer` on dead device handles. */
  dropOnDeviceRecovery(): void {
    this.entries.clear();
    this.totalRetiringBytes = 0;
  }

  /** Immediately destroys all remaining queued buffers on controller `dispose()`. */
  flushImmediate(
    assets: KernelAssetApi,
    onRetired: (countAsPoolRetirement: boolean) => void,
  ): void {
    if (this.entries.size === 0) return;
    const remaining = [...this.entries.values()];
    this.entries.clear();
    this.totalRetiringBytes = 0;
    for (const entry of remaining) {
      for (const b of entry.buffers) assets.destroyBuffer(b);
      onRetired(entry.countAsPoolRetirement);
    }
  }
}
