// Machine-readable per-level, per-window, and per-pixel attribution contracts
// and pure GPU buffer / projected-texture decoders for Virtual Shadow Maps (VSM).
// Zero overhead when VSM is disabled or attribution readback is not requested.

import {
  computeVsmOuterPageRow,
  computeVsmTableEntries,
  decodeVirtualShadowMapProjectedPixel,
  type VirtualShadowMapCacheMode,
  type VirtualShadowMapClipmapLevelCount,
  type VirtualShadowMapLevelId,
  VSM_CLUSTER_PAIR_FAILURE,
  VSM_COUNTER_CLUSTER_MIDDLE_ACTUAL_DRAWS,
  VSM_COUNTER_CLUSTER_MIDDLE_CANDIDATES,
  VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES,
  VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_BOUNDS,
  VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_PAGE_TEST,
  VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_EMITTED,
  VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_TRIANGLES,
  VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_CHECKS,
  VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_PAIRS,
  VSM_COUNTER_CLUSTER_NEAR_ACTUAL_DRAWS,
  VSM_COUNTER_CLUSTER_NEAR_CANDIDATES,
  VSM_COUNTER_CLUSTER_NEAR_COPIED_INDICES,
  VSM_COUNTER_CLUSTER_NEAR_REJECTED_BOUNDS,
  VSM_COUNTER_CLUSTER_NEAR_REJECTED_PAGE_TEST,
  VSM_COUNTER_CLUSTER_NEAR_UNIQUE_EMITTED,
  VSM_COUNTER_CLUSTER_NEAR_UNIQUE_TRIANGLES,
  VSM_COUNTER_CLUSTER_NEAR_WINDOW_CHECKS,
  VSM_COUNTER_CLUSTER_NEAR_WINDOW_PAIRS,
  VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS,
  VSM_COUNTER_CLUSTER_OUTER_CANDIDATES,
  VSM_COUNTER_CLUSTER_OUTER_COPIED_INDICES,
  VSM_COUNTER_CLUSTER_OUTER_REJECTED_BOUNDS,
  VSM_COUNTER_CLUSTER_OUTER_REJECTED_PAGE_TEST,
  VSM_COUNTER_CLUSTER_OUTER_UNIQUE_EMITTED,
  VSM_COUNTER_CLUSTER_OUTER_UNIQUE_TRIANGLES,
  VSM_COUNTER_CLUSTER_OUTER_WINDOW_CHECKS,
  VSM_COUNTER_CLUSTER_OUTER_WINDOW_PAIRS,
  VSM_COUNTER_FALLBACK_MISSING_PIXELS,
  VSM_COUNTER_FALLBACK_OUTSIDE_PIXELS,
  VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS,
  VSM_COUNTER_MIDDLE_ALLOCATED_PAGES,
  VSM_COUNTER_MIDDLE_HIT_PAGES,
  VSM_COUNTER_MIDDLE_INDEX_ROLLBACK_PAGES,
  VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES,
  VSM_COUNTER_MIDDLE_MISSING_PAGES,
  VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS,
  VSM_COUNTER_MIDDLE_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_MIDDLE_REQUESTED_PAGES,
  VSM_COUNTER_MIDDLE_WINDOW_ROLLBACK_PAGES,
  VSM_COUNTER_NEAR_ACTIVE_WINDOWS,
  VSM_COUNTER_NEAR_ALLOCATED_PAGES,
  VSM_COUNTER_NEAR_HIT_PAGES,
  VSM_COUNTER_NEAR_INDEX_ROLLBACK_PAGES,
  VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES,
  VSM_COUNTER_NEAR_MISSING_PAGES,
  VSM_COUNTER_NEAR_OVERFLOW_WINDOWS,
  VSM_COUNTER_NEAR_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_NEAR_REQUESTED_PAGES,
  VSM_COUNTER_NEAR_WINDOW_ROLLBACK_PAGES,
  VSM_COUNTER_OUTER_ACTIVE_WINDOWS,
  VSM_COUNTER_OUTER_ALLOCATED_PAGES,
  VSM_COUNTER_OUTER_HIT_PAGES,
  VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES,
  VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES,
  VSM_COUNTER_OUTER_MISSING_PAGES,
  VSM_COUNTER_OUTER_OVERFLOW_WINDOWS,
  VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_OUTER_REQUESTED_PAGES,
  VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES,
  VSM_COUNTER_REASON_CENTER_MISSING_PIXELS,
  VSM_COUNTER_REASON_EXACT_WANTED_PIXELS,
  VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS,
  VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS,
  VSM_COUNTER_RECEIVER_PIXELS,
  VSM_COUNTER_REGULAR_ACTUAL_DRAWS,
  VSM_COUNTER_REGULAR_CASTER_INPUT,
  VSM_COUNTER_REGULAR_MIDDLE_DUP_TRIANGLES,
  VSM_COUNTER_REGULAR_MIDDLE_REJECTED_BOUNDS,
  VSM_COUNTER_REGULAR_MIDDLE_REJECTED_PAGE_TEST,
  VSM_COUNTER_REGULAR_MIDDLE_UNIQUE_EMITTED,
  VSM_COUNTER_REGULAR_MIDDLE_WINDOW_CHECKS,
  VSM_COUNTER_REGULAR_MIDDLE_WINDOW_PAIRS,
  VSM_COUNTER_REGULAR_NEAR_DUP_TRIANGLES,
  VSM_COUNTER_REGULAR_NEAR_REJECTED_BOUNDS,
  VSM_COUNTER_REGULAR_NEAR_REJECTED_PAGE_TEST,
  VSM_COUNTER_REGULAR_NEAR_UNIQUE_EMITTED,
  VSM_COUNTER_REGULAR_NEAR_WINDOW_CHECKS,
  VSM_COUNTER_REGULAR_NEAR_WINDOW_PAIRS,
  VSM_COUNTER_REGULAR_OUTER_DUP_TRIANGLES,
  VSM_COUNTER_REGULAR_OUTER_REJECTED_BOUNDS,
  VSM_COUNTER_REGULAR_OUTER_REJECTED_PAGE_TEST,
  VSM_COUNTER_REGULAR_OUTER_UNIQUE_EMITTED,
  VSM_COUNTER_REGULAR_OUTER_WINDOW_CHECKS,
  VSM_COUNTER_REGULAR_OUTER_WINDOW_PAIRS,
  VSM_COUNTER_SAMPLED_MIDDLE_PIXELS,
  VSM_COUNTER_SAMPLED_NEAR_PIXELS,
  VSM_COUNTER_SAMPLED_OUTER_PIXELS,
  VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS,
  VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS,
  VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS,
  VSM_COUNTER_VSM_SAMPLED_PIXELS,
  VSM_COUNTER_WANTED_MIDDLE_PIXELS,
  VSM_COUNTER_WANTED_NEAR_PIXELS,
  VSM_COUNTER_WANTED_OUTER_PIXELS,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_OVERFLOW_MISSING,
  VSM_PAGE_FLAG_WRITABLE,
  VSM_PAGE_TABLE_COUNT,
  VSM_PAGE_TABLE_DIM,
  VSM_REFERENCED_VERTICES,
  VSM_TABLE_ENTRIES,
} from './vsm-types.js';

export interface VirtualShadowMapPageRectBounds {
  readonly empty: boolean;
  readonly minPageX: number;
  readonly minPageY: number;
  readonly maxPageX: number;
  readonly maxPageY: number;
  readonly tableMinPageY: number;
  readonly tableMaxPageY: number;
  readonly widthPages: number;
  readonly heightPages: number;
  readonly areaPages: number;
}

export interface VirtualShadowMapRegularLevelAttribution {
  readonly candidateInstances: number;
  readonly rejectedByBounds: number;
  readonly rejectedByPageTest: number;
  readonly uniqueInstancesEmitted: number;
  readonly instanceWindowPairs: number;
  readonly windowChecks: number;
  readonly unconvergedWindowChecks: number;
  readonly copiedIndexBytes: number;
  readonly duplicatedTriangles: number;
  readonly actualDepthRasterDraws: number;
}

export interface VirtualShadowMapClusterLevelAttribution {
  readonly candidateInstances: number;
  readonly candidateClusters: number;
  readonly rejectedByBounds: number;
  readonly rejectedByPageTest: number;
  readonly uniqueClustersEmitted: number;
  readonly uniqueClusterTriangles: number;
  readonly clusterWindowPairs: number;
  readonly crossWindowExtraPairs: number;
  readonly crossWindowReplicationRatio: number;
  readonly windowChecks: number;
  readonly unconvergedWindowChecks: number;
  readonly copiedIndices: number;
  readonly copiedIndexBytes: number;
  /** Two-word records in the same storage pool, excluded from copiedIndexBytes. */
  readonly referenceBytes: number;
  /** Source triangles including referenced spans, excluding padded vertex lanes. */
  readonly duplicatedTriangles: number;
  readonly actualDepthRasterDraws: number;
}

export interface VirtualShadowMapLevelAttribution {
  readonly level: VirtualShadowMapLevelId;
  readonly requestedPages: number;
  readonly uniqueDemandPages: number;
  readonly servedPages: number;
  readonly poolShortagePages: number;
  readonly windowOverflowRollbackPages: number;
  readonly indexOverflowRollbackPages: number;
  readonly hitPages: number;
  readonly allocatedPages: number;
  readonly invalidatedRedrawPages: number;
  readonly writablePages: number;
  /** Resident valid pages usable for sampling this frame (`hitPages + writablePages`). */
  readonly validResidentPages: number;
  readonly missingPages: number;
  readonly wantedReceiverPixels: number;
  readonly wantedReceiverPixelRatio: number;
  readonly sampledReceiverPixels: number;
  readonly sampledReceiverPixelRatio: number;
  readonly writablePageBounds: VirtualShadowMapPageRectBounds;
  readonly activeWindowCount: number;
  readonly overflowWindows: number;
  readonly regular: VirtualShadowMapRegularLevelAttribution;
  readonly cluster: VirtualShadowMapClusterLevelAttribution;
  readonly candidateInstances: number;
  readonly candidateClusters: number;
  readonly rejectedByPageTest: number;
  readonly uniqueClustersEmitted: number;
  readonly clusterWindowPairs: number;
  readonly copiedIndexBytes: number;
  readonly actualDepthRasterDraws: number;
}

type ClusterPairFailures = Record<keyof typeof VSM_CLUSTER_PAIR_FAILURE, number>;

export interface VirtualShadowMapWindowAttribution {
  readonly windowIndex: number;
  readonly level: VirtualShadowMapLevelId;
  readonly originPageX: number;
  readonly originPageY: number;
  readonly levelOriginPageY: number;
  readonly writablePageBounds: VirtualShadowMapPageRectBounds;
  readonly writablePageCount: number;
  readonly regularInstancesEmitted: number;
  readonly clusterInstancesEmitted: number;
  readonly copiedIndices: number;
  readonly copiedIndexBytes: number;
  readonly copiedTriangles: number;
  readonly clusterReferences: number;
  /** A failed pair can leave other writable pages in this window intact. */
  readonly rolledBackByOverflow: boolean;
  /** Failed instance/window reservations by cause, when present. These are not page counts. */
  readonly clusterPairFailures?: Readonly<ClusterPairFailures> | undefined;
}

export interface VirtualShadowMapPixelAttributionSummary {
  readonly receiverPixels: number;
  readonly resolvedPixels: number;
  readonly unmappedPixels: number;
  readonly outsideClipmapPixels: number;
  readonly wantedByLevel: {
    readonly near: number;
    readonly middle: number;
    readonly outer: number;
  };
  readonly sampledByLevel: {
    readonly near: number;
    readonly middle: number;
    readonly outer: number;
  };
  readonly sampledShareByLevel: {
    readonly near: number;
    readonly middle: number;
    readonly outer: number;
  };
  readonly crossLevelReasons: {
    readonly exactWanted: number;
    readonly outOfBounds: number;
    readonly centerPageMissing: number;
    readonly filterNeighborIncomplete: number;
    readonly unmapped: number;
    readonly outsideClipmap: number;
  };
  readonly transitions: {
    readonly nearToMiddle: number;
    readonly nearToOuter: number;
    readonly middleToOuter: number;
  };
}

export interface VirtualShadowMapProjectedRoiSummary
  extends VirtualShadowMapPixelAttributionSummary {
  readonly roi: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly totalRoiPixels: number;
  readonly meanVisibility: number;
  readonly cacheHitReceiverPixels: number;
}

export interface VirtualShadowMapWebGpuSubmitTradeoff {
  readonly indirectDrawCommandCount: number;
  readonly nonEmptyClusterIndirectDrawCount: number;
  readonly copiedIndices: number;
  readonly currentCopiedIndexBytes: number;
  readonly currentRasterStorageBindings: number;
  /** Exact count of distinct `(windowIdx << 24) | vertexId` keys per draw when compacted indices are read back (`null` otherwise); lower bound on indexed vertex shader invocations. */
  readonly distinctVertexIndicesLowerBound: number | null;
  /** Exact `3 * duplicatedTriangles` vertex pulls required by a non-indexed triangle-list puller (excluding any fixed-max-triangle padding). */
  readonly hypotheticalNonIndexedVertexInvocations: number;
  readonly hypotheticalClusterRecordBytes: number;
  readonly hypotheticalExtraVertexStorageBindings: number;
  /** Fragment atomic-max depth write wins are not instrumented (`null` = unmeasured/unknown). */
  readonly actualDepthWriteCount: null;
}

export type VirtualShadowMapCoverageFailureReason =
  | 'outer-coverage-exceeds-pool-capacity'
  | 'outer-window-overflow'
  | 'outer-index-overflow'
  | 'outside-outer-clipmap'
  | 'unmapped-receiver-pages';

export interface VirtualShadowMapCoverageAssessment {
  readonly poolCapacityPages: number | null;
  readonly minimumOuterCoveragePagesRequired: number;
  readonly coverageSatisfied: boolean;
  readonly coverageFailureReason: VirtualShadowMapCoverageFailureReason | null;
}

export interface VirtualShadowMapAttributionSnapshot {
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly cacheMode: VirtualShadowMapCacheMode;
  readonly boundsConvergenceEnabled: boolean;
  readonly near: VirtualShadowMapLevelAttribution;
  readonly middle: VirtualShadowMapLevelAttribution | null;
  readonly outer: VirtualShadowMapLevelAttribution;
  readonly levels: readonly VirtualShadowMapLevelAttribution[];
  readonly pixelAttribution: VirtualShadowMapPixelAttributionSummary;
  readonly windows: readonly VirtualShadowMapWindowAttribution[];
  readonly totalRequestedPages: number;
  readonly totalUniqueDemandPages: number;
  readonly totalServedPages: number;
  readonly totalPoolShortagePages: number;
  readonly totalWindowOverflowRollbackPages: number;
  readonly totalIndexOverflowRollbackPages: number;
  readonly totalActiveWindowCount: number;
  readonly totalOverflowWindows: number;
  readonly totalUniqueClustersEmitted: number;
  readonly totalClusterWindowPairs: number;
  readonly totalCopiedIndexBytes: number;
  readonly indirectDrawCommandCount: number;
  readonly nonEmptyIndirectDrawCount: number;
  readonly actualDepthWriteCount: null;
  readonly totalActualDepthRasterDraws: number;
  readonly totalRegularActualDraws: number;
  readonly coverageAssessment: VirtualShadowMapCoverageAssessment;
  readonly projectedShadow?:
    | {
        readonly width: number;
        readonly height: number;
        readonly rgba: Uint8Array;
      }
    | undefined;
  readonly submitTradeoff: VirtualShadowMapWebGpuSubmitTradeoff;
}

export interface DecodeVirtualShadowMapAttributionInput {
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly clipmapLevels?: VirtualShadowMapClipmapLevelCount | undefined;
  readonly cacheMode: VirtualShadowMapCacheMode;
  readonly boundsConvergenceEnabled: boolean;
  readonly poolCapacityPages?: number | undefined;
  readonly maxRasterWindows: number;
  readonly regularCasterCount: number;
  readonly nearClusterInstanceCount: number;
  readonly middleClusterInstanceCount?: number | undefined;
  readonly outerClusterInstanceCount: number;
  readonly clusterBatchSlices: readonly {
    readonly baseDrawOffsetU32: number;
    readonly batchSize: number;
    readonly references?: boolean;
    readonly levelIndex?: 0 | 1 | 2 | undefined;
    readonly coarse?: boolean | undefined;
  }[];
  readonly countersWords: Uint32Array;
  readonly windowsWords: Uint32Array;
  readonly pageFlagsWords: Uint32Array;
  readonly regularIndirectWords?: Uint32Array | undefined;
  readonly clusterWinCountersWords?: Uint32Array | undefined;
  readonly clusterWindowIndicesWords?: Uint32Array | undefined;
  readonly clusterWinCountersHeaderWords: number;
  readonly projectedShadow?:
    | {
        readonly width: number;
        readonly height: number;
        readonly rgba: Uint8Array;
      }
    | undefined;
}

interface LevelCounterIndices {
  readonly level: VirtualShadowMapLevelId;
  readonly trailerIndex: 0 | 1 | 2;
  readonly rowOffset: number;
  readonly requestedPages: number;
  readonly hitPages: number;
  readonly allocatedPages: number;
  readonly invalidatedRedrawPages: number;
  readonly missingPages: number;
  readonly poolShortagePages: number;
  readonly windowRollbackPages: number;
  readonly indexRollbackPages: number;
  readonly activeWindows: number;
  readonly overflowWindows: number;
  readonly wantedPixels: number;
  readonly sampledPixels: number;
  readonly regRejBounds: number;
  readonly regRejPage: number;
  readonly regUnique: number;
  readonly regPairs: number;
  readonly regChecks: number;
  readonly regDupTris: number;
  readonly clCandidates: number;
  readonly clRejBounds: number;
  readonly clRejPage: number;
  readonly clUnique: number;
  readonly clPairs: number;
  readonly clCopiedIdx: number;
  readonly clUniqueTris: number;
  readonly clChecks: number;
  readonly clDraws: number;
}

function getLevelCounterIndices(
  level: VirtualShadowMapLevelId,
  outerRow: number,
  outerTrailerIndex: 1 | 2 = 2,
): LevelCounterIndices {
  if (level === 'near') {
    return {
      level,
      trailerIndex: 0,
      rowOffset: 0,
      requestedPages: VSM_COUNTER_NEAR_REQUESTED_PAGES,
      hitPages: VSM_COUNTER_NEAR_HIT_PAGES,
      allocatedPages: VSM_COUNTER_NEAR_ALLOCATED_PAGES,
      invalidatedRedrawPages: VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES,
      missingPages: VSM_COUNTER_NEAR_MISSING_PAGES,
      poolShortagePages: VSM_COUNTER_NEAR_POOL_SHORTAGE_PAGES,
      windowRollbackPages: VSM_COUNTER_NEAR_WINDOW_ROLLBACK_PAGES,
      indexRollbackPages: VSM_COUNTER_NEAR_INDEX_ROLLBACK_PAGES,
      activeWindows: VSM_COUNTER_NEAR_ACTIVE_WINDOWS,
      overflowWindows: VSM_COUNTER_NEAR_OVERFLOW_WINDOWS,
      wantedPixels: VSM_COUNTER_WANTED_NEAR_PIXELS,
      sampledPixels: VSM_COUNTER_SAMPLED_NEAR_PIXELS,
      regRejBounds: VSM_COUNTER_REGULAR_NEAR_REJECTED_BOUNDS,
      regRejPage: VSM_COUNTER_REGULAR_NEAR_REJECTED_PAGE_TEST,
      regUnique: VSM_COUNTER_REGULAR_NEAR_UNIQUE_EMITTED,
      regPairs: VSM_COUNTER_REGULAR_NEAR_WINDOW_PAIRS,
      regChecks: VSM_COUNTER_REGULAR_NEAR_WINDOW_CHECKS,
      regDupTris: VSM_COUNTER_REGULAR_NEAR_DUP_TRIANGLES,
      clCandidates: VSM_COUNTER_CLUSTER_NEAR_CANDIDATES,
      clRejBounds: VSM_COUNTER_CLUSTER_NEAR_REJECTED_BOUNDS,
      clRejPage: VSM_COUNTER_CLUSTER_NEAR_REJECTED_PAGE_TEST,
      clUnique: VSM_COUNTER_CLUSTER_NEAR_UNIQUE_EMITTED,
      clPairs: VSM_COUNTER_CLUSTER_NEAR_WINDOW_PAIRS,
      clCopiedIdx: VSM_COUNTER_CLUSTER_NEAR_COPIED_INDICES,
      clUniqueTris: VSM_COUNTER_CLUSTER_NEAR_UNIQUE_TRIANGLES,
      clChecks: VSM_COUNTER_CLUSTER_NEAR_WINDOW_CHECKS,
      clDraws: VSM_COUNTER_CLUSTER_NEAR_ACTUAL_DRAWS,
    };
  }
  if (level === 'middle') {
    return {
      level,
      trailerIndex: 1,
      rowOffset: VSM_PAGE_TABLE_DIM,
      requestedPages: VSM_COUNTER_MIDDLE_REQUESTED_PAGES,
      hitPages: VSM_COUNTER_MIDDLE_HIT_PAGES,
      allocatedPages: VSM_COUNTER_MIDDLE_ALLOCATED_PAGES,
      invalidatedRedrawPages: VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES,
      missingPages: VSM_COUNTER_MIDDLE_MISSING_PAGES,
      poolShortagePages: VSM_COUNTER_MIDDLE_POOL_SHORTAGE_PAGES,
      windowRollbackPages: VSM_COUNTER_MIDDLE_WINDOW_ROLLBACK_PAGES,
      indexRollbackPages: VSM_COUNTER_MIDDLE_INDEX_ROLLBACK_PAGES,
      activeWindows: VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS,
      overflowWindows: VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS,
      wantedPixels: VSM_COUNTER_WANTED_MIDDLE_PIXELS,
      sampledPixels: VSM_COUNTER_SAMPLED_MIDDLE_PIXELS,
      regRejBounds: VSM_COUNTER_REGULAR_MIDDLE_REJECTED_BOUNDS,
      regRejPage: VSM_COUNTER_REGULAR_MIDDLE_REJECTED_PAGE_TEST,
      regUnique: VSM_COUNTER_REGULAR_MIDDLE_UNIQUE_EMITTED,
      regPairs: VSM_COUNTER_REGULAR_MIDDLE_WINDOW_PAIRS,
      regChecks: VSM_COUNTER_REGULAR_MIDDLE_WINDOW_CHECKS,
      regDupTris: VSM_COUNTER_REGULAR_MIDDLE_DUP_TRIANGLES,
      clCandidates: VSM_COUNTER_CLUSTER_MIDDLE_CANDIDATES,
      clRejBounds: VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_BOUNDS,
      clRejPage: VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_PAGE_TEST,
      clUnique: VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_EMITTED,
      clPairs: VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_PAIRS,
      clCopiedIdx: VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES,
      clUniqueTris: VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_TRIANGLES,
      clChecks: VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_CHECKS,
      clDraws: VSM_COUNTER_CLUSTER_MIDDLE_ACTUAL_DRAWS,
    };
  }
  return {
    level,
    trailerIndex: outerTrailerIndex,
    rowOffset: outerRow,
    requestedPages: VSM_COUNTER_OUTER_REQUESTED_PAGES,
    hitPages: VSM_COUNTER_OUTER_HIT_PAGES,
    allocatedPages: VSM_COUNTER_OUTER_ALLOCATED_PAGES,
    invalidatedRedrawPages: VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES,
    missingPages: VSM_COUNTER_OUTER_MISSING_PAGES,
    poolShortagePages: VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES,
    windowRollbackPages: VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES,
    indexRollbackPages: VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES,
    activeWindows: VSM_COUNTER_OUTER_ACTIVE_WINDOWS,
    overflowWindows: VSM_COUNTER_OUTER_OVERFLOW_WINDOWS,
    wantedPixels: VSM_COUNTER_WANTED_OUTER_PIXELS,
    sampledPixels: VSM_COUNTER_SAMPLED_OUTER_PIXELS,
    regRejBounds: VSM_COUNTER_REGULAR_OUTER_REJECTED_BOUNDS,
    regRejPage: VSM_COUNTER_REGULAR_OUTER_REJECTED_PAGE_TEST,
    regUnique: VSM_COUNTER_REGULAR_OUTER_UNIQUE_EMITTED,
    regPairs: VSM_COUNTER_REGULAR_OUTER_WINDOW_PAIRS,
    regChecks: VSM_COUNTER_REGULAR_OUTER_WINDOW_CHECKS,
    regDupTris: VSM_COUNTER_REGULAR_OUTER_DUP_TRIANGLES,
    clCandidates: VSM_COUNTER_CLUSTER_OUTER_CANDIDATES,
    clRejBounds: VSM_COUNTER_CLUSTER_OUTER_REJECTED_BOUNDS,
    clRejPage: VSM_COUNTER_CLUSTER_OUTER_REJECTED_PAGE_TEST,
    clUnique: VSM_COUNTER_CLUSTER_OUTER_UNIQUE_EMITTED,
    clPairs: VSM_COUNTER_CLUSTER_OUTER_WINDOW_PAIRS,
    clCopiedIdx: VSM_COUNTER_CLUSTER_OUTER_COPIED_INDICES,
    clUniqueTris: VSM_COUNTER_CLUSTER_OUTER_UNIQUE_TRIANGLES,
    clChecks: VSM_COUNTER_CLUSTER_OUTER_WINDOW_CHECKS,
    clDraws: VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS,
  };
}

function wordAt(words: Uint32Array | undefined, index: number): number {
  return words !== undefined ? (words[index] ?? 0) : 0;
}

function emptyPageRectBounds(): VirtualShadowMapPageRectBounds {
  return {
    empty: true,
    minPageX: 0,
    minPageY: 0,
    maxPageX: 0,
    maxPageY: 0,
    tableMinPageY: 0,
    tableMaxPageY: 0,
    widthPages: 0,
    heightPages: 0,
    areaPages: 0,
  };
}

function buildPageRectBounds(
  hasActive: boolean,
  minX: number,
  tableMinY: number,
  maxX: number,
  tableMaxY: number,
  rowOffset: number,
): VirtualShadowMapPageRectBounds {
  if (!hasActive || minX > maxX || tableMinY > tableMaxY) {
    return emptyPageRectBounds();
  }
  const localMinY = Math.max(0, tableMinY - rowOffset);
  const localMaxY = Math.max(localMinY, tableMaxY - rowOffset);
  const widthPages = maxX - minX + 1;
  const heightPages = localMaxY - localMinY + 1;
  return {
    empty: false,
    minPageX: minX,
    minPageY: localMinY,
    maxPageX: maxX,
    maxPageY: localMaxY,
    tableMinPageY: tableMinY,
    tableMaxPageY: tableMaxY,
    widthPages,
    heightPages,
    areaPages: widthPages * heightPages,
  };
}

function countPageFlagsInRange(
  pageFlagsWords: Uint32Array,
  startIdx: number,
  endIdx: number,
): { readonly hit: number; readonly writable: number; readonly missing: number } {
  let hit = 0;
  let writable = 0;
  let missing = 0;
  const cap = Math.min(endIdx, pageFlagsWords.length);
  for (let p = startIdx; p < cap; p++) {
    const f = pageFlagsWords[p] ?? 0;
    if ((f & VSM_PAGE_FLAG_CACHE_HIT) !== 0) hit += 1;
    if ((f & VSM_PAGE_FLAG_WRITABLE) !== 0) writable += 1;
    if ((f & VSM_PAGE_FLAG_OVERFLOW_MISSING) !== 0) missing += 1;
  }
  return { hit, writable, missing };
}

function countWritablePagesInRect(
  pageFlagsWords: Uint32Array,
  bounds: VirtualShadowMapPageRectBounds,
): number {
  if (bounds.empty) return 0;
  let count = 0;
  for (let py = bounds.tableMinPageY; py <= bounds.tableMaxPageY; py++) {
    const rowBase = py * VSM_PAGE_TABLE_DIM;
    for (let px = bounds.minPageX; px <= bounds.maxPageX; px++) {
      const pf = pageFlagsWords[rowBase + px] ?? 0;
      if ((pf & VSM_PAGE_FLAG_WRITABLE) !== 0) count += 1;
    }
  }
  return count;
}

function classifyOriginPageRowLevel(
  originY: number,
  clipmapLevels: VirtualShadowMapClipmapLevelCount,
  outerRow: number,
): VirtualShadowMapLevelId {
  if (originY < VSM_PAGE_TABLE_DIM) return 'near';
  if (clipmapLevels === 3 && originY < outerRow) return 'middle';
  return 'outer';
}

function accumulateRegularWindowEmissions(
  regularIndirectWords: Uint32Array | undefined,
  regularCasterCount: number,
  maxRasterWindows: number,
  activeWindowCount: number,
  windowLevels: readonly VirtualShadowMapLevelId[],
): {
  readonly perWindowRegular: Uint32Array;
  readonly nearActualDraws: number;
  readonly middleActualDraws: number;
  readonly outerActualDraws: number;
} {
  const perWindowRegular = new Uint32Array(activeWindowCount);
  if (regularIndirectWords === undefined || regularCasterCount <= 0) {
    return { perWindowRegular, nearActualDraws: 0, middleActualDraws: 0, outerActualDraws: 0 };
  }
  let nearActualDraws = 0;
  let middleActualDraws = 0;
  let outerActualDraws = 0;
  const listHeader = regularCasterCount * 5;
  for (let c = 0; c < regularCasterCount; c++) {
    const emitted = wordAt(regularIndirectWords, c * 5 + 1);
    if (emitted === 0) continue;
    let hitNear = false;
    let hitMiddle = false;
    let hitOuter = false;
    const base = listHeader + c * maxRasterWindows;
    const lim = Math.min(emitted, maxRasterWindows);
    for (let k = 0; k < lim; k++) {
      const w = wordAt(regularIndirectWords, base + k);
      if (w >= activeWindowCount) continue;
      perWindowRegular[w] = (perWindowRegular[w] ?? 0) + 1;
      const lvl = windowLevels[w];
      if (lvl === 'outer') hitOuter = true;
      else if (lvl === 'middle') hitMiddle = true;
      else hitNear = true;
    }
    if (hitNear) nearActualDraws += 1;
    if (hitMiddle) middleActualDraws += 1;
    if (hitOuter) outerActualDraws += 1;
  }
  return { perWindowRegular, nearActualDraws, middleActualDraws, outerActualDraws };
}

function accumulateClusterWindowEmissions(
  input: DecodeVirtualShadowMapAttributionInput,
  activeWindowCount: number,
): {
  readonly perWindowClusterInstances: Uint32Array;
  readonly perWindowCopiedIndices: Uint32Array;
  readonly perWindowReferences: Uint32Array;
  readonly perWindowFailures: readonly (ClusterPairFailures | undefined)[];
} {
  const perWindowClusterInstances = new Uint32Array(activeWindowCount);
  const perWindowCopiedIndices = new Uint32Array(activeWindowCount);
  const perWindowReferences = new Uint32Array(activeWindowCount);
  const perWindowFailures = new Array<ClusterPairFailures | undefined>(activeWindowCount);
  const words = input.clusterWinCountersWords;
  if (words === undefined || activeWindowCount === 0) {
    return {
      perWindowClusterInstances,
      perWindowCopiedIndices,
      perWindowFailures,
      perWindowReferences,
    };
  }
  const hdr = input.clusterWinCountersHeaderWords;
  for (const slice of input.clusterBatchSlices) {
    for (let w = 0; w < activeWindowCount; w++) {
      for (let inst = 0; inst < slice.batchSize; inst++) {
        const base = hdr + (slice.baseDrawOffsetU32 + w * slice.batchSize + inst) * 3;
        const used = wordAt(words, base);
        const status = wordAt(words, base + 2);
        const failed =
          status & 255 ||
          (slice.references && status >>> 8 !== used ? VSM_CLUSTER_PAIR_FAILURE.scatter : 0);
        if (failed !== 0) {
          // Failed slots hold a page mask, never a range of copied indices.
          const failures = perWindowFailures[w] ?? {
            indexLimit: 0,
            sharedPool: 0,
            sourceRange: 0,
            scatter: 0,
          };
          perWindowFailures[w] = failures;
          if (failed === VSM_CLUSTER_PAIR_FAILURE.indexLimit) failures.indexLimit++;
          else if (failed === VSM_CLUSTER_PAIR_FAILURE.sharedPool) failures.sharedPool++;
          else if (failed === VSM_CLUSTER_PAIR_FAILURE.sourceRange) failures.sourceRange++;
          else if (failed === VSM_CLUSTER_PAIR_FAILURE.scatter) failures.scatter++;
          continue;
        }
        if (used > 0) {
          perWindowClusterInstances[w] = (perWindowClusterInstances[w] ?? 0) + 1;
          if (slice.references) {
            perWindowReferences[w] = (perWindowReferences[w] ?? 0) + used / 2;
          } else {
            perWindowCopiedIndices[w] = (perWindowCopiedIndices[w] ?? 0) + used;
          }
        }
      }
    }
  }
  return {
    perWindowClusterInstances,
    perWindowCopiedIndices,
    perWindowFailures,
    perWindowReferences,
  };
}

function buildLevelAttribution(args: {
  readonly idx: LevelCounterIndices;
  readonly counters: Uint32Array;
  readonly maxRasterWindows: number;
  readonly windowsWords: Uint32Array;
  readonly pageCounts: {
    readonly hit: number;
    readonly writable: number;
    readonly missing: number;
  };
  readonly totalActiveWindows: number;
  readonly receiverPixels: number;
  readonly regularCandidateCount: number;
  readonly regularLevelDraws: number;
  readonly clusterInstanceCount: number;
  readonly referenceBytes?: number;
  readonly referencedVertices?: number;
}): VirtualShadowMapLevelAttribution {
  const { idx, counters: c } = args;
  const t = (args.maxRasterWindows + idx.trailerIndex) * 8;
  const hasTrailer = t + 7 < args.windowsWords.length;
  const hasWritable = hasTrailer && wordAt(args.windowsWords, t + 6) !== 0;
  const writablePageBounds = buildPageRectBounds(
    hasWritable,
    wordAt(args.windowsWords, t + 2),
    wordAt(args.windowsWords, t + 3),
    wordAt(args.windowsWords, t + 4),
    wordAt(args.windowsWords, t + 5),
    idx.rowOffset,
  );
  const activeWindowCount = wordAt(c, idx.activeWindows);
  const overflowWindows = wordAt(c, idx.overflowWindows);
  const regular: VirtualShadowMapRegularLevelAttribution = {
    candidateInstances: args.regularCandidateCount,
    rejectedByBounds: wordAt(c, idx.regRejBounds),
    rejectedByPageTest: wordAt(c, idx.regRejPage),
    uniqueInstancesEmitted: wordAt(c, idx.regUnique),
    instanceWindowPairs: wordAt(c, idx.regPairs),
    windowChecks: wordAt(c, idx.regChecks),
    unconvergedWindowChecks: args.regularCandidateCount * args.totalActiveWindows,
    copiedIndexBytes: 0,
    duplicatedTriangles: wordAt(c, idx.regDupTris),
    actualDepthRasterDraws: args.regularLevelDraws,
  };

  const candClusters = wordAt(c, idx.clCandidates);
  const uniqueClusters = wordAt(c, idx.clUnique);
  const clusterPairs = wordAt(c, idx.clPairs);
  const copiedIndices = wordAt(c, idx.clCopiedIdx);
  const uniqueTris = wordAt(c, idx.clUniqueTris);
  const clusterDraws = wordAt(c, idx.clDraws);
  const extraPairs = Math.max(0, clusterPairs - uniqueClusters);
  const cluster: VirtualShadowMapClusterLevelAttribution = {
    candidateInstances: args.clusterInstanceCount,
    candidateClusters: candClusters,
    rejectedByBounds: wordAt(c, idx.clRejBounds),
    rejectedByPageTest: wordAt(c, idx.clRejPage),
    uniqueClustersEmitted: uniqueClusters,
    uniqueClusterTriangles: uniqueTris,
    clusterWindowPairs: clusterPairs,
    crossWindowExtraPairs: extraPairs,
    crossWindowReplicationRatio: uniqueClusters > 0 ? clusterPairs / uniqueClusters : 0,
    windowChecks: wordAt(c, idx.clChecks),
    unconvergedWindowChecks: candClusters * args.totalActiveWindows,
    copiedIndices,
    copiedIndexBytes: copiedIndices * 4,
    referenceBytes: args.referenceBytes ?? 0,
    duplicatedTriangles: Math.floor((copiedIndices + (args.referencedVertices ?? 0)) / 3),
    actualDepthRasterDraws: clusterDraws,
  };

  const requestedPages = wordAt(c, idx.requestedPages);
  const hitPages = wordAt(c, idx.hitPages);
  const allocatedPages = wordAt(c, idx.allocatedPages);
  const invalidatedRedrawPages = wordAt(c, idx.invalidatedRedrawPages);
  const missingPages = Math.max(args.pageCounts.missing, wordAt(c, idx.missingPages));
  const explicitShortage = wordAt(c, idx.poolShortagePages);
  const explicitWinRb = wordAt(c, idx.windowRollbackPages);
  const explicitIdxRb = wordAt(c, idx.indexRollbackPages);
  const pairedPages = hitPages + allocatedPages + invalidatedRedrawPages;
  const hasExplicit = explicitShortage > 0 || explicitWinRb > 0 || explicitIdxRb > 0;
  const uniqueDemandPages = hasExplicit
    ? Math.max(requestedPages, pairedPages + explicitShortage)
    : Math.max(requestedPages, pairedPages);
  const poolShortagePages = hasExplicit
    ? explicitShortage
    : Math.min(missingPages, Math.max(0, uniqueDemandPages - pairedPages));
  const windowOverflowRollbackPages = hasExplicit
    ? explicitWinRb
    : overflowWindows > 0
      ? Math.max(0, missingPages - poolShortagePages)
      : 0;
  const indexOverflowRollbackPages = hasExplicit
    ? explicitIdxRb
    : Math.max(0, missingPages - poolShortagePages - windowOverflowRollbackPages);
  const servedPages = Math.max(
    0,
    pairedPages - windowOverflowRollbackPages - indexOverflowRollbackPages,
  );
  const invRx = args.receiverPixels > 0 ? 1 / args.receiverPixels : 0;
  const wantedRx = wordAt(c, idx.wantedPixels);
  const sampledRx = wordAt(c, idx.sampledPixels);

  return {
    level: idx.level,
    requestedPages,
    uniqueDemandPages,
    servedPages,
    poolShortagePages,
    windowOverflowRollbackPages,
    indexOverflowRollbackPages,
    hitPages,
    allocatedPages,
    invalidatedRedrawPages,
    writablePages: args.pageCounts.writable,
    validResidentPages: hitPages + args.pageCounts.writable,
    missingPages,
    wantedReceiverPixels: wantedRx,
    wantedReceiverPixelRatio: wantedRx * invRx,
    sampledReceiverPixels: sampledRx,
    sampledReceiverPixelRatio: sampledRx * invRx,
    writablePageBounds,
    activeWindowCount,
    overflowWindows,
    regular,
    cluster,
    candidateInstances: regular.candidateInstances + cluster.candidateInstances,
    candidateClusters: cluster.candidateClusters,
    rejectedByPageTest: regular.rejectedByPageTest + cluster.rejectedByPageTest,
    uniqueClustersEmitted: cluster.uniqueClustersEmitted,
    clusterWindowPairs: cluster.clusterWindowPairs,
    copiedIndexBytes: cluster.copiedIndexBytes,
    actualDepthRasterDraws: regular.actualDepthRasterDraws + cluster.actualDepthRasterDraws,
  };
}

function computeDistinctVertexIndicesLowerBound(
  input: DecodeVirtualShadowMapAttributionInput,
  activeWindowCount: number,
): number | null {
  if (input.clusterBatchSlices.some((slice) => slice.references)) return null;
  const idxWords = input.clusterWindowIndicesWords;
  const cntWords = input.clusterWinCountersWords;
  if (idxWords === undefined || cntWords === undefined || activeWindowCount === 0) {
    return null;
  }
  const hdr = input.clusterWinCountersHeaderWords;
  let totalDistinct = 0;
  const seen = new Set<number>();
  for (const slice of input.clusterBatchSlices) {
    for (let inst = 0; inst < slice.batchSize; inst++) {
      seen.clear();
      for (let w = 0; w < activeWindowCount; w++) {
        const base = hdr + (slice.baseDrawOffsetU32 + w * slice.batchSize + inst) * 3;
        const used = wordAt(cntWords, base);
        const start = wordAt(cntWords, base + 1);
        const failed = wordAt(cntWords, base + 2);
        if (failed !== 0 || used === 0) continue;
        const end = Math.min(idxWords.length, start + used);
        for (let k = start; k < end; k++) {
          seen.add(idxWords[k] ?? 0);
        }
      }
      totalDistinct += seen.size;
    }
  }
  return totalDistinct;
}

function buildWebGpuSubmitTradeoff(args: {
  readonly levels: readonly VirtualShadowMapLevelAttribution[];
  readonly indirectDrawCommandCount: number;
  readonly distinctVertexIndicesLowerBound: number | null;
}): VirtualShadowMapWebGpuSubmitTradeoff {
  let clusterDraws = 0;
  let totalPairs = 0;
  let totalCopiedIndices = 0;
  let totalCopiedBytes = 0;
  let totalDupTris = 0;
  for (const l of args.levels) {
    clusterDraws += l.cluster.actualDepthRasterDraws;
    totalPairs += l.cluster.clusterWindowPairs;
    totalCopiedIndices += l.cluster.copiedIndices;
    totalCopiedBytes += l.cluster.copiedIndexBytes;
    totalDupTris += l.cluster.duplicatedTriangles;
  }
  return {
    indirectDrawCommandCount: args.indirectDrawCommandCount,
    nonEmptyClusterIndirectDrawCount: clusterDraws,
    copiedIndices: totalCopiedIndices,
    currentCopiedIndexBytes: totalCopiedBytes,
    currentRasterStorageBindings: 5,
    distinctVertexIndicesLowerBound: args.distinctVertexIndicesLowerBound,
    hypotheticalNonIndexedVertexInvocations: totalDupTris * 3,
    hypotheticalClusterRecordBytes: totalPairs * 8,
    hypotheticalExtraVertexStorageBindings: 3,
    actualDepthWriteCount: null,
  };
}

function decodePixelAttributionFromCounters(
  c: Uint32Array,
): VirtualShadowMapPixelAttributionSummary {
  const receiverPixels = wordAt(c, VSM_COUNTER_RECEIVER_PIXELS);
  const resolvedPixels = wordAt(c, VSM_COUNTER_VSM_SAMPLED_PIXELS);
  const outsideClipmapPixels = wordAt(c, VSM_COUNTER_FALLBACK_OUTSIDE_PIXELS);
  const unmappedPixels = wordAt(c, VSM_COUNTER_FALLBACK_MISSING_PIXELS);
  const invRx = receiverPixels > 0 ? 1 / receiverPixels : 0;
  const sampledNear = wordAt(c, VSM_COUNTER_SAMPLED_NEAR_PIXELS);
  const sampledMiddle = wordAt(c, VSM_COUNTER_SAMPLED_MIDDLE_PIXELS);
  const sampledOuter = wordAt(c, VSM_COUNTER_SAMPLED_OUTER_PIXELS);
  return {
    receiverPixels,
    resolvedPixels,
    unmappedPixels,
    outsideClipmapPixels,
    wantedByLevel: {
      near: wordAt(c, VSM_COUNTER_WANTED_NEAR_PIXELS),
      middle: wordAt(c, VSM_COUNTER_WANTED_MIDDLE_PIXELS),
      outer: wordAt(c, VSM_COUNTER_WANTED_OUTER_PIXELS),
    },
    sampledByLevel: {
      near: sampledNear,
      middle: sampledMiddle,
      outer: sampledOuter,
    },
    sampledShareByLevel: {
      near: sampledNear * invRx,
      middle: sampledMiddle * invRx,
      outer: sampledOuter * invRx,
    },
    crossLevelReasons: {
      exactWanted: wordAt(c, VSM_COUNTER_REASON_EXACT_WANTED_PIXELS),
      outOfBounds: wordAt(c, VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS),
      centerPageMissing: wordAt(c, VSM_COUNTER_REASON_CENTER_MISSING_PIXELS),
      filterNeighborIncomplete: wordAt(c, VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS),
      unmapped: unmappedPixels,
      outsideClipmap: outsideClipmapPixels,
    },
    transitions: {
      nearToMiddle: wordAt(c, VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS),
      nearToOuter: wordAt(c, VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS),
      middleToOuter: wordAt(c, VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS),
    },
  };
}

function buildCoverageAssessment(
  poolCapacityPages: number | null,
  outer: VirtualShadowMapLevelAttribution,
  pixels: VirtualShadowMapPixelAttributionSummary,
): VirtualShadowMapCoverageAssessment {
  const minOuter = outer.requestedPages;
  let reason: VirtualShadowMapCoverageFailureReason | null = null;
  if (outer.poolShortagePages > 0 || (poolCapacityPages !== null && minOuter > poolCapacityPages)) {
    reason = 'outer-coverage-exceeds-pool-capacity';
  } else if (outer.overflowWindows > 0 || outer.windowOverflowRollbackPages > 0) {
    reason = 'outer-window-overflow';
  } else if (outer.indexOverflowRollbackPages > 0) {
    reason = 'outer-index-overflow';
  } else if (pixels.outsideClipmapPixels > 0) {
    reason = 'outside-outer-clipmap';
  } else if (pixels.unmappedPixels > 0) {
    reason = 'unmapped-receiver-pages';
  }
  return {
    poolCapacityPages,
    minimumOuterCoveragePagesRequired: minOuter,
    coverageSatisfied: reason === null,
    coverageFailureReason: reason,
  };
}

function sumReferenceBytesByLevel(
  windowLevels: readonly VirtualShadowMapLevelId[],
  counts: Uint32Array,
) {
  const bytes = { near: 0, middle: 0, outer: 0 };
  for (const [w, level] of windowLevels.entries()) {
    bytes[level] += (counts[w] ?? 0) * 8;
  }
  return bytes;
}

export function decodeVirtualShadowMapAttribution(
  input: DecodeVirtualShadowMapAttributionInput,
): VirtualShadowMapAttributionSnapshot {
  const clipmapLevels: VirtualShadowMapClipmapLevelCount =
    input.clipmapLevels ?? (input.pageFlagsWords.length > VSM_TABLE_ENTRIES ? 3 : 2);
  const outerRow = computeVsmOuterPageRow(clipmapLevels);
  const tableEntries = computeVsmTableEntries(clipmapLevels);
  const c = input.countersWords;
  const nearActive = wordAt(c, VSM_COUNTER_NEAR_ACTIVE_WINDOWS);
  const middleActive = clipmapLevels === 3 ? wordAt(c, VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS) : 0;
  const outerActive = wordAt(c, VSM_COUNTER_OUTER_ACTIVE_WINDOWS);
  const totalActive = Math.min(input.maxRasterWindows, nearActive + middleActive + outerActive);

  const windowLevels: VirtualShadowMapLevelId[] = [];
  for (let w = 0; w < totalActive; w++) {
    const originY = wordAt(input.windowsWords, w * 8 + 1);
    windowLevels.push(classifyOriginPageRowLevel(originY, clipmapLevels, outerRow));
  }

  const regCandidates = Math.max(
    input.regularCasterCount,
    wordAt(c, VSM_COUNTER_REGULAR_CASTER_INPUT),
  );
  const regWin = accumulateRegularWindowEmissions(
    input.regularIndirectWords,
    input.regularCasterCount,
    input.maxRasterWindows,
    totalActive,
    windowLevels,
  );
  const clWin = accumulateClusterWindowEmissions(input, totalActive);
  const referenceBytes = sumReferenceBytesByLevel(windowLevels, clWin.perWindowReferences);

  const nearFlags = countPageFlagsInRange(input.pageFlagsWords, 0, VSM_PAGE_TABLE_COUNT);
  const midFlags =
    clipmapLevels === 3
      ? countPageFlagsInRange(input.pageFlagsWords, VSM_PAGE_TABLE_COUNT, 2 * VSM_PAGE_TABLE_COUNT)
      : { hit: 0, writable: 0, missing: 0 };
  const outerFlags = countPageFlagsInRange(
    input.pageFlagsWords,
    outerRow * VSM_PAGE_TABLE_DIM,
    tableEntries,
  );

  const pixelAttribution = decodePixelAttributionFromCounters(c);
  const rxPixels = pixelAttribution.receiverPixels;

  const near = buildLevelAttribution({
    idx: getLevelCounterIndices('near', outerRow),
    counters: c,
    maxRasterWindows: input.maxRasterWindows,
    windowsWords: input.windowsWords,
    pageCounts: nearFlags,
    totalActiveWindows: totalActive,
    receiverPixels: rxPixels,
    regularCandidateCount: regCandidates,
    regularLevelDraws: regWin.nearActualDraws,
    referenceBytes: referenceBytes.near,
    referencedVertices: wordAt(input.clusterWinCountersWords, VSM_REFERENCED_VERTICES.near),
    clusterInstanceCount: input.nearClusterInstanceCount,
  });

  const middle =
    clipmapLevels === 3
      ? buildLevelAttribution({
          idx: getLevelCounterIndices('middle', outerRow),
          counters: c,
          maxRasterWindows: input.maxRasterWindows,
          windowsWords: input.windowsWords,
          pageCounts: midFlags,
          totalActiveWindows: totalActive,
          receiverPixels: rxPixels,
          regularCandidateCount: regCandidates,
          regularLevelDraws: regWin.middleActualDraws,
          referenceBytes: referenceBytes.middle,
          referencedVertices: wordAt(input.clusterWinCountersWords, VSM_REFERENCED_VERTICES.middle),
          clusterInstanceCount: input.middleClusterInstanceCount ?? 0,
        })
      : null;

  const outerTrailerIdx: 1 | 2 =
    input.windowsWords.length >= (input.maxRasterWindows + 3) * 8 ? 2 : 1;
  const outer = buildLevelAttribution({
    idx: getLevelCounterIndices('outer', outerRow, outerTrailerIdx),
    counters: c,
    maxRasterWindows: input.maxRasterWindows,
    windowsWords: input.windowsWords,
    pageCounts: outerFlags,
    totalActiveWindows: totalActive,
    receiverPixels: rxPixels,
    regularCandidateCount: regCandidates,
    regularLevelDraws: regWin.outerActualDraws,
    referenceBytes: referenceBytes.outer,
    referencedVertices: wordAt(input.clusterWinCountersWords, VSM_REFERENCED_VERTICES.outer),
    clusterInstanceCount: input.outerClusterInstanceCount,
  });

  const levels: readonly VirtualShadowMapLevelAttribution[] =
    middle !== null ? [near, middle, outer] : [near, outer];

  const windows: VirtualShadowMapWindowAttribution[] = [];
  for (let w = 0; w < totalActive; w++) {
    const base = w * 8;
    const isActive = wordAt(input.windowsWords, base + 6) !== 0;
    if (!isActive) break;
    const originX = wordAt(input.windowsWords, base);
    const originY = wordAt(input.windowsWords, base + 1);
    const level = classifyOriginPageRowLevel(originY, clipmapLevels, outerRow);
    const rowOff = level === 'near' ? 0 : level === 'middle' ? VSM_PAGE_TABLE_DIM : outerRow;
    const bounds = buildPageRectBounds(
      true,
      wordAt(input.windowsWords, base + 2),
      wordAt(input.windowsWords, base + 3),
      wordAt(input.windowsWords, base + 4),
      wordAt(input.windowsWords, base + 5),
      rowOff,
    );
    const copiedIndices = clWin.perWindowCopiedIndices[w] ?? 0;
    windows.push({
      windowIndex: w,
      level,
      originPageX: originX,
      originPageY: originY,
      levelOriginPageY: Math.max(0, originY - rowOff),
      writablePageBounds: bounds,
      writablePageCount: countWritablePagesInRect(input.pageFlagsWords, bounds),
      regularInstancesEmitted: regWin.perWindowRegular[w] ?? 0,
      clusterInstancesEmitted: clWin.perWindowClusterInstances[w] ?? 0,
      copiedIndices,
      copiedIndexBytes: copiedIndices * 4,
      copiedTriangles: Math.floor(copiedIndices / 3),
      clusterReferences: wordAt(clWin.perWindowReferences, w),
      rolledBackByOverflow: clWin.perWindowFailures[w] !== undefined,
      clusterPairFailures: clWin.perWindowFailures[w],
    });
  }

  const totalRegularActualDraws = wordAt(c, VSM_COUNTER_REGULAR_ACTUAL_DRAWS);
  const totalClusterActualDraws = levels.reduce(
    (sum, l) => sum + l.cluster.actualDepthRasterDraws,
    0,
  );
  const nonEmptyIndirectDrawCount = totalRegularActualDraws + totalClusterActualDraws;
  const clusterIndirectCommands = input.clusterBatchSlices.reduce((sum, s) => sum + s.batchSize, 0);
  const indirectDrawCommandCount = input.regularCasterCount + clusterIndirectCommands;
  const distinctVertexIndicesLowerBound = computeDistinctVertexIndicesLowerBound(
    input,
    windows.length,
  );

  return {
    frameIndex: input.frameIndex,
    projectionGeneration: input.projectionGeneration,
    clipmapLevels,
    cacheMode: input.cacheMode,
    boundsConvergenceEnabled: input.boundsConvergenceEnabled,
    near,
    middle,
    outer,
    levels,
    pixelAttribution,
    windows,
    totalRequestedPages: levels.reduce((sum, l) => sum + l.requestedPages, 0),
    totalUniqueDemandPages: levels.reduce((sum, l) => sum + l.uniqueDemandPages, 0),
    totalServedPages: levels.reduce((sum, l) => sum + l.servedPages, 0),
    totalPoolShortagePages: levels.reduce((sum, l) => sum + l.poolShortagePages, 0),
    totalWindowOverflowRollbackPages: levels.reduce(
      (sum, l) => sum + l.windowOverflowRollbackPages,
      0,
    ),
    totalIndexOverflowRollbackPages: levels.reduce(
      (sum, l) => sum + l.indexOverflowRollbackPages,
      0,
    ),
    totalActiveWindowCount: windows.length,
    totalOverflowWindows: levels.reduce((sum, l) => sum + l.overflowWindows, 0),
    totalUniqueClustersEmitted: levels.reduce((sum, l) => sum + l.cluster.uniqueClustersEmitted, 0),
    totalClusterWindowPairs: levels.reduce((sum, l) => sum + l.cluster.clusterWindowPairs, 0),
    totalCopiedIndexBytes: levels.reduce((sum, l) => sum + l.cluster.copiedIndexBytes, 0),
    indirectDrawCommandCount,
    nonEmptyIndirectDrawCount,
    actualDepthWriteCount: null,
    totalActualDepthRasterDraws: nonEmptyIndirectDrawCount,
    totalRegularActualDraws,
    coverageAssessment: buildCoverageAssessment(
      input.poolCapacityPages ?? null,
      outer,
      pixelAttribution,
    ),
    ...(input.projectedShadow !== undefined ? { projectedShadow: input.projectedShadow } : {}),
    submitTradeoff: buildWebGpuSubmitTradeoff({
      levels,
      indirectDrawCommandCount,
      distinctVertexIndicesLowerBound,
    }),
  };
}

/**
 * Decodes per-pixel target level (`wantedLevel`), actual sampled level (`sampledLevel`),
 * cross-level fallback reason, and 16-bit shadow visibility from a `vsm-projected-shadow`
 * `rgba8unorm` buffer over the full image or a top-left `(x, y, width, height)` ROI.
 */
interface RoiPixelAccumulator {
  receiverPixels: number;
  resolvedPixels: number;
  unmappedPixels: number;
  outsideClipmapPixels: number;
  cacheHitReceiverPixels: number;
  visSum: number;
  readonly wanted: { near: number; middle: number; outer: number };
  readonly sampled: { near: number; middle: number; outer: number };
  exactWanted: number;
  outOfBounds: number;
  centerPageMissing: number;
  filterNeighborIncomplete: number;
  nearToMiddle: number;
  nearToOuter: number;
  middleToOuter: number;
}

function createRoiPixelAccumulator(): RoiPixelAccumulator {
  return {
    receiverPixels: 0,
    resolvedPixels: 0,
    unmappedPixels: 0,
    outsideClipmapPixels: 0,
    cacheHitReceiverPixels: 0,
    visSum: 0,
    wanted: { near: 0, middle: 0, outer: 0 },
    sampled: { near: 0, middle: 0, outer: 0 },
    exactWanted: 0,
    outOfBounds: 0,
    centerPageMissing: 0,
    filterNeighborIncomplete: 0,
    nearToMiddle: 0,
    nearToOuter: 0,
    middleToOuter: 0,
  };
}

function recordResolvedPixelStats(
  acc: RoiPixelAccumulator,
  px: ReturnType<typeof decodeVirtualShadowMapProjectedPixel>,
  sampled: VirtualShadowMapLevelId,
): void {
  acc.resolvedPixels += 1;
  if (px.centerCacheHit) acc.cacheHitReceiverPixels += 1;
  acc.sampled[sampled] += 1;
  if (px.crossLevelReason === 'exact-wanted') acc.exactWanted += 1;
  else if (px.crossLevelReason === 'out-of-bounds') acc.outOfBounds += 1;
  else if (px.crossLevelReason === 'center-page-missing') acc.centerPageMissing += 1;
  else if (px.crossLevelReason === 'filter-neighbor-incomplete') acc.filterNeighborIncomplete += 1;

  if (px.wantedLevel === 'near' && sampled === 'middle') acc.nearToMiddle += 1;
  else if (px.wantedLevel === 'near' && sampled === 'outer') acc.nearToOuter += 1;
  else if (px.wantedLevel === 'middle' && sampled === 'outer') acc.middleToOuter += 1;
}

function accumulateDecodedProjectedPixel(
  acc: RoiPixelAccumulator,
  px: ReturnType<typeof decodeVirtualShadowMapProjectedPixel>,
): void {
  if (!px.isReceiver) return;
  acc.receiverPixels += 1;
  acc.visSum += px.visibility;
  if (px.wantedLevel !== null) {
    acc.wanted[px.wantedLevel] += 1;
  }
  if (!px.resolved || px.sampledLevel === null) {
    if (px.crossLevelReason === 'outside-clipmap') acc.outsideClipmapPixels += 1;
    else acc.unmappedPixels += 1;
    return;
  }
  recordResolvedPixelStats(acc, px, px.sampledLevel);
}

export function summarizeVirtualShadowMapProjectedRoi(
  rgbaBytes: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  roi?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
): VirtualShadowMapProjectedRoiSummary {
  const x0 = Math.max(0, Math.min(imageWidth, Math.trunc(roi?.x ?? 0)));
  const y0 = Math.max(0, Math.min(imageHeight, Math.trunc(roi?.y ?? 0)));
  const x1 = Math.max(x0, Math.min(imageWidth, x0 + Math.trunc(roi?.width ?? imageWidth)));
  const y1 = Math.max(y0, Math.min(imageHeight, y0 + Math.trunc(roi?.height ?? imageHeight)));

  const acc = createRoiPixelAccumulator();
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * imageWidth + x) * 4;
      accumulateDecodedProjectedPixel(
        acc,
        decodeVirtualShadowMapProjectedPixel(
          rgbaBytes[off] ?? 0,
          rgbaBytes[off + 1] ?? 0,
          rgbaBytes[off + 2] ?? 0,
          rgbaBytes[off + 3] ?? 0,
        ),
      );
    }
  }

  const invRx = acc.receiverPixels > 0 ? 1 / acc.receiverPixels : 0;
  return {
    roi: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    totalRoiPixels: (x1 - x0) * (y1 - y0),
    receiverPixels: acc.receiverPixels,
    resolvedPixels: acc.resolvedPixels,
    unmappedPixels: acc.unmappedPixels,
    outsideClipmapPixels: acc.outsideClipmapPixels,
    meanVisibility: acc.receiverPixels > 0 ? acc.visSum * invRx : 1,
    cacheHitReceiverPixels: acc.cacheHitReceiverPixels,
    wantedByLevel: acc.wanted,
    sampledByLevel: acc.sampled,
    sampledShareByLevel: {
      near: acc.sampled.near * invRx,
      middle: acc.sampled.middle * invRx,
      outer: acc.sampled.outer * invRx,
    },
    crossLevelReasons: {
      exactWanted: acc.exactWanted,
      outOfBounds: acc.outOfBounds,
      centerPageMissing: acc.centerPageMissing,
      filterNeighborIncomplete: acc.filterNeighborIncomplete,
      unmapped: acc.unmappedPixels,
      outsideClipmap: acc.outsideClipmapPixels,
    },
    transitions: {
      nearToMiddle: acc.nearToMiddle,
      nearToOuter: acc.nearToOuter,
      middleToOuter: acc.middleToOuter,
    },
  };
}
