// Types, constants, flag masks, options, and per-frame telemetry contracts for
// optional WebGPU near-layer Virtual Shadow Maps (VSM) with covering CSM fallback.

import type { BufferId } from '../kernel-primitives.js';

/** Texels per virtual/physical page edge (`2^7 = 128`). */
export const VSM_PAGE_SIZE = 128;
/** Virtual pages per single-level page-table edge (`2^7 = 128`). */
export const VSM_PAGE_TABLE_DIM = 128;
/** Total virtual resolution per edge (`128 * 128 = 16,384` texels). */
export const VSM_VIRTUAL_RESOLUTION = VSM_PAGE_SIZE * VSM_PAGE_TABLE_DIM;
/** Total virtual pages in the single near-layer page table (`128 * 128 = 16,384`). */
export const VSM_PAGE_TABLE_COUNT = VSM_PAGE_TABLE_DIM * VSM_PAGE_TABLE_DIM;
/** `u32` depth words per physical page (`128 * 128 = 16,384`). */
export const VSM_PAGE_WORDS = VSM_PAGE_SIZE * VSM_PAGE_SIZE;
/** Byte footprint of one physical page (`16,384 * 4 = 65,536` bytes). */
export const VSM_PAGE_BYTES = VSM_PAGE_WORDS * 4;
/** Byte footprint of the single-level `ShadowPageTable` (`16,384 * 4 = 65,536` bytes). */
export const VSM_PAGE_TABLE_BYTES = VSM_PAGE_TABLE_COUNT * 4;

/** Coarse dirty-page raster window side in pages (`8 x 8` pages = `1,024 x 1,024` texels). */
export const VSM_WINDOW_PAGES = 8;
/** Coarse window grid dimension (`128 / 8 = 16`, `16 x 16 = 256` coarse tiles). */
export const VSM_WINDOW_GRID_DIM = VSM_PAGE_TABLE_DIM / VSM_WINDOW_PAGES;
/** Virtual texels covered by one `8 x 8`-page raster window (`1,024` texels, well within WebGPU 8192 2D limit). */
export const VSM_WINDOW_TEXELS = VSM_WINDOW_PAGES * VSM_PAGE_SIZE;

/** Default bounded physical page pool capacity (`256` pages = `16 MiB`). */
export const VSM_DEFAULT_MAX_PHYSICAL_PAGES = 256;
/** Hard upper cap on single-layer physical page slots (`2,048` pages = `128 MiB`). */
export const VSM_HARD_MAX_PHYSICAL_PAGES = 2048;
/** Default near-layer world-space coverage width in meters (`32m` -> `~1.95 mm/texel`). */
export const VSM_DEFAULT_FIRST_LEVEL_EXTENT = 32;
/** Minimum / maximum near-layer world-space coverage width in meters (`[1, 8192]`). */
export const VSM_MIN_FIRST_LEVEL_EXTENT = 1;
export const VSM_MAX_FIRST_LEVEL_EXTENT = 8192;
/** Default page-grid snap quantum in pages (`1` page = integer page translation without sub-texel drift). */
export const VSM_DEFAULT_SNAP_PAGES = 1;
export const VSM_MAX_SNAP_PAGES = 64;
/** Default bounded active dirty-page raster windows per frame (`32` windows). */
export const VSM_DEFAULT_MAX_RASTER_WINDOWS = 32;
export const VSM_HARD_MAX_RASTER_WINDOWS = 256;
/** Default compacted index capacity per `(clusterBatchInstance, window)` (`65,536` indices). */
export const VSM_DEFAULT_MAX_WINDOW_CLUSTER_INDICES = 65536;
export const VSM_MIN_WINDOW_CLUSTER_INDICES = 12;
/** Bounded shared global window-index pool byte ceiling (`32 MiB`, strictly within WebGPU 128 MiB storage limit). */
export const VSM_DEFAULT_MAX_WINDOW_INDEX_POOL_BYTES = 33_554_432;
/** Maximum per-frame invalidated light-space page rectangles uploaded before full-layer invalidation fallback. */
export const VSM_MAX_INVALID_RECTS = 128;

// `s_page_flags` bit layout
export const VSM_PAGE_FLAG_REQ_PRIMARY = 1 << 0;
export const VSM_PAGE_FLAG_REQ_NEIGHBOR = 1 << 1;
export const VSM_PAGE_FLAG_REQ_ANY = VSM_PAGE_FLAG_REQ_PRIMARY | VSM_PAGE_FLAG_REQ_NEIGHBOR;
export const VSM_PAGE_FLAG_INVALIDATED = 1 << 2;
export const VSM_PAGE_FLAG_CACHE_HIT = 1 << 3;
export const VSM_PAGE_FLAG_WRITABLE = 1 << 4;
export const VSM_PAGE_FLAG_OVERFLOW_MISSING = 1 << 5;
export const VSM_PAGE_REASON_SHIFT = 8;
export const VSM_PAGE_REASON_MASK = 0xf << VSM_PAGE_REASON_SHIFT;

// `s_slot_meta.stateFlags` bit layout
export const VSM_SLOT_FLAG_OCCUPIED = 1 << 0;
export const VSM_SLOT_FLAG_DIRTY = 1 << 1;

// Invalidation reason codes (recorded in `s_page_flags` bits 8..11 and CPU telemetry)
export const VSM_INVALIDATION_NONE = 0;
export const VSM_INVALIDATION_COLD_START = 1;
export const VSM_INVALIDATION_LIGHT_DIRECTION = 2;
export const VSM_INVALIDATION_DEPTH_RANGE = 3;
export const VSM_INVALIDATION_BOUNDS_UPDATE = 4;
export const VSM_INVALIDATION_BOUNDS_OVERFLOW = 5;
export const VSM_INVALIDATION_CONFIG_CHANGED = 6;

/** `s_counters` word offsets (`28` x `u32` = `112` bytes). */
export const VSM_COUNTER_REQUESTED_PAGES = 0;
export const VSM_COUNTER_HIT_PAGES = 1;
export const VSM_COUNTER_ALLOCATED_PAGES = 2;
export const VSM_COUNTER_INVALIDATED_REDRAW_PAGES = 3;
export const VSM_COUNTER_RETAINED_UNREQUESTED_PAGES = 4;
export const VSM_COUNTER_EVICTED_PAGES = 5;
export const VSM_COUNTER_MISSING_PAGES = 6;
export const VSM_COUNTER_DIRTY_SLOTS_TO_CLEAR = 7;
export const VSM_COUNTER_EMPTY_SLOTS = 8;
export const VSM_COUNTER_EVICTABLE_SLOTS = 9;
export const VSM_COUNTER_MISSING_REQUESTS = 10;
export const VSM_COUNTER_ACTIVE_WINDOWS = 11;
export const VSM_COUNTER_WINDOW_OVERFLOW = 12;
export const VSM_COUNTER_REGULAR_CASTER_INPUT = 13;
export const VSM_COUNTER_REGULAR_CASTER_OUTPUT = 14;
export const VSM_COUNTER_REGULAR_DUP_VERTICES = 15;
export const VSM_COUNTER_REGULAR_DUP_TRIANGLES = 16;
export const VSM_COUNTER_CLUSTER_INPUT = 17;
export const VSM_COUNTER_CLUSTER_OUTPUT = 18;
export const VSM_COUNTER_CLUSTER_DUP_VERTICES = 19;
export const VSM_COUNTER_CLUSTER_DUP_TRIANGLES = 20;
export const VSM_COUNTER_CLUSTER_WINDOW_OVERFLOW = 21;
export const VSM_COUNTER_RECEIVER_PIXELS = 22;
export const VSM_COUNTER_VSM_SAMPLED_PIXELS = 23;
export const VSM_COUNTER_FALLBACK_OUTSIDE_PIXELS = 24;
export const VSM_COUNTER_FALLBACK_MISSING_PIXELS = 25;
export const VSM_COUNTER_BIDIRECTIONAL_ERRORS = 26;
export const VSM_COUNTERS_WORDS = 28;
export const VSM_COUNTERS_BYTES = VSM_COUNTERS_WORDS * 4;

export type VirtualShadowMapDebugMode =
  | 'vsm-pages'
  | 'vsm-slots'
  | 'vsm-invalidation'
  | 'vsm-fallback';

export type VirtualShadowMapFallbackReason =
  | 'disabled'
  | 'compute-unsupported'
  | 'non-deferred-path'
  | 'msaa-unsupported'
  | 'no-directional-shadow-light'
  | 'multiple-directional-shadow-lights'
  | 'unsupported-caster-skinning'
  | 'unsupported-caster-custom-shadow'
  | 'storage-limit-exceeded'
  | 'resource-allocation-failed';

export type VirtualShadowMapInvalidationKind =
  | 'cold-start'
  | 'light-direction-changed'
  | 'depth-range-shift'
  | 'bounds-update'
  | 'bounds-history-overflow'
  | 'config-changed'
  | 'manual-invalidation';

export interface VirtualShadowMapOptions {
  readonly enabled?: boolean | undefined;
  /** Maximum physical pages in `ShadowDepthPool` (`128x128` `u32` each = `64 KiB/page`, default `256` = `16 MiB`). */
  readonly maxPhysicalPages?: number | undefined;
  /** Optional explicit byte ceiling on `ShadowDepthPool` (clamped alongside WebGPU storage binding limits). */
  readonly maxPoolBytes?: number | undefined;
  /** World-space full width (meters) of the near-layer `16,384 x 16,384` virtual shadow grid (default `32`). */
  readonly firstLevelExtent?: number | undefined;
  /** Integer page snap step for camera light-space translation (default `1` page). */
  readonly snapPages?: number | undefined;
  /** Maximum `8x8`-page dirty raster windows processed per frame before safe CSM fallback (default `32`). */
  readonly maxRasterWindows?: number | undefined;
  /** Maximum compacted `u32` indices per `(clusterInstance, window)` before safe CSM fallback (default `65536`). */
  readonly maxWindowClusterIndices?: number | undefined;
  /** Optional debug visualization mode rendered through the viewport output pipeline. */
  readonly debugMode?: VirtualShadowMapDebugMode | undefined;
}

export interface NormalizedVirtualShadowMapOptions {
  readonly enabled: boolean;
  readonly firstLevelExtent: number;
  readonly snapPages: number;
  readonly maxPhysicalPages: number;
  readonly maxPoolBytes: number | undefined;
  readonly maxRasterWindows: number;
  readonly maxWindowClusterIndices: number;
  readonly debugMode: VirtualShadowMapDebugMode | undefined;
}

export interface VirtualShadowMapInspectionBuffers {
  readonly pageTableBuffer: BufferId;
  readonly pageFlagsBuffer: BufferId;
  readonly slotMetaBuffer: BufferId;
  readonly depthPoolBuffer: BufferId;
  readonly countersBuffer: BufferId;
  readonly windowsBuffer: BufferId;
  readonly clearIndirectBuffer: BufferId;
}

export interface VirtualShadowMapGpuTelemetry {
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly requestedPages: number;
  readonly hitPages: number;
  readonly allocatedPages: number;
  readonly invalidatedRedrawPages: number;
  readonly retainedUnrequestedPages: number;
  readonly evictedPages: number;
  readonly missingPages: number;
  readonly dirtySlotsCleared: number;
  readonly activeWindowCount: number;
  readonly windowOverflowCount: number;
  readonly regularCasterInputCount: number;
  readonly regularCasterOutputCount: number;
  readonly regularDuplicatedVertices: number;
  readonly regularDuplicatedTriangles: number;
  readonly clusterInputCount: number;
  readonly clusterOutputCount: number;
  readonly clusterDuplicatedVertices: number;
  readonly clusterDuplicatedTriangles: number;
  readonly clusterWindowOverflowCount: number;
  readonly receiverPixels: number;
  readonly vsmSampledPixels: number;
  readonly fallbackPixelsOutsideLayer: number;
  readonly fallbackPixelsMissingPage: number;
  readonly fallbackPixelRatioOutsideLayer: number;
  readonly fallbackPixelRatioMissingPage: number;
  readonly bidirectionalConsistencyErrors: number;
}

export interface VirtualShadowMapLifecycleTelemetry {
  readonly poolAllocations: number;
  readonly poolRetirements: number;
  readonly deviceRecoveryResets: number;
  readonly droppedLateReadbacks: number;
}

export interface VirtualShadowMapFrameDiagnostics {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly fallbackReason?: VirtualShadowMapFallbackReason | undefined;
  readonly debugMode?: VirtualShadowMapDebugMode | undefined;
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly fullWidth: number;
  readonly worldPerTexel: number;
  readonly worldPerPage: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  readonly poolPages: number;
  readonly poolBytes: number;
  readonly activeBufferBytes: number;
  readonly peakBufferBytes: number;
  readonly replacementPeakBytes: number;
  readonly csmFallbackBytes: number;
  readonly invalidationReasons: readonly VirtualShadowMapInvalidationKind[];
  readonly invalidRectCount: number;
  readonly fullLayerInvalidated: boolean;
  readonly regularCasterCandidateCount: number;
  readonly clusterInstanceCandidateCount: number;
  readonly clusterInputCandidateCount: number;
  readonly maxRasterWindows: number;
  readonly cpuPrepMs: number;
  /** Explicit `null` when GPU timestamp queries are unavailable on the current execution path (never fake `0`). */
  readonly gpuPassTimingsMs: Record<string, number> | null;
  readonly gpuTimingUnavailableReason: string | null;
  readonly lifecycle: VirtualShadowMapLifecycleTelemetry;
  readonly buffers?: VirtualShadowMapInspectionBuffers | undefined;
  readonly lastCompletedGpuTelemetry?: VirtualShadowMapGpuTelemetry | undefined;
}

export function isVirtualShadowMapOptionEnabled(
  opt: boolean | VirtualShadowMapOptions | undefined,
): boolean {
  if (typeof opt === 'boolean') return opt;
  if (opt !== undefined && typeof opt === 'object') return opt.enabled !== false;
  return false;
}

function clampFiniteInt(raw: number | undefined, fallback: number, lo: number, hi: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(raw)));
}

export function normalizeVirtualShadowMapOptions(
  opt: boolean | VirtualShadowMapOptions | undefined,
): NormalizedVirtualShadowMapOptions {
  const enabled = isVirtualShadowMapOptionEnabled(opt);
  const rec: VirtualShadowMapOptions = opt !== undefined && typeof opt === 'object' ? opt : {};
  const rawExtent = rec.firstLevelExtent;
  const firstLevelExtent =
    rawExtent !== undefined && Number.isFinite(rawExtent)
      ? Math.max(VSM_MIN_FIRST_LEVEL_EXTENT, Math.min(VSM_MAX_FIRST_LEVEL_EXTENT, rawExtent))
      : VSM_DEFAULT_FIRST_LEVEL_EXTENT;
  const maxPoolBytes =
    rec.maxPoolBytes !== undefined &&
    Number.isFinite(rec.maxPoolBytes) &&
    rec.maxPoolBytes >= VSM_PAGE_BYTES
      ? Math.trunc(rec.maxPoolBytes)
      : rec.maxPoolBytes !== undefined && Number.isFinite(rec.maxPoolBytes) && rec.maxPoolBytes > 0
        ? Math.trunc(rec.maxPoolBytes)
        : undefined;
  return {
    enabled,
    firstLevelExtent,
    snapPages: clampFiniteInt(rec.snapPages, VSM_DEFAULT_SNAP_PAGES, 1, VSM_MAX_SNAP_PAGES),
    maxPhysicalPages: clampFiniteInt(
      rec.maxPhysicalPages,
      VSM_DEFAULT_MAX_PHYSICAL_PAGES,
      1,
      VSM_HARD_MAX_PHYSICAL_PAGES,
    ),
    maxPoolBytes,
    maxRasterWindows: clampFiniteInt(
      rec.maxRasterWindows,
      VSM_DEFAULT_MAX_RASTER_WINDOWS,
      1,
      VSM_HARD_MAX_RASTER_WINDOWS,
    ),
    maxWindowClusterIndices: clampFiniteInt(
      rec.maxWindowClusterIndices,
      VSM_DEFAULT_MAX_WINDOW_CLUSTER_INDICES,
      VSM_MIN_WINDOW_CLUSTER_INDICES,
      16_777_216,
    ),
    debugMode: rec.debugMode,
  };
}

function counterWord(words: Uint32Array, index: number): number {
  return words[index] ?? 0;
}

export function decodeVirtualShadowMapCounters(
  words: Uint32Array,
  frameIndex: number,
  projectionGeneration: number,
): VirtualShadowMapGpuTelemetry {
  const receiverPixels = counterWord(words, VSM_COUNTER_RECEIVER_PIXELS);
  const fallbackOutside = counterWord(words, VSM_COUNTER_FALLBACK_OUTSIDE_PIXELS);
  const fallbackMissing = counterWord(words, VSM_COUNTER_FALLBACK_MISSING_PIXELS);
  const invPixels = receiverPixels > 0 ? 1 / receiverPixels : 0;
  return {
    frameIndex,
    projectionGeneration,
    requestedPages: counterWord(words, VSM_COUNTER_REQUESTED_PAGES),
    hitPages: counterWord(words, VSM_COUNTER_HIT_PAGES),
    allocatedPages: counterWord(words, VSM_COUNTER_ALLOCATED_PAGES),
    invalidatedRedrawPages: counterWord(words, VSM_COUNTER_INVALIDATED_REDRAW_PAGES),
    retainedUnrequestedPages: counterWord(words, VSM_COUNTER_RETAINED_UNREQUESTED_PAGES),
    evictedPages: counterWord(words, VSM_COUNTER_EVICTED_PAGES),
    missingPages: counterWord(words, VSM_COUNTER_MISSING_PAGES),
    dirtySlotsCleared: counterWord(words, VSM_COUNTER_DIRTY_SLOTS_TO_CLEAR),
    activeWindowCount: counterWord(words, VSM_COUNTER_ACTIVE_WINDOWS),
    windowOverflowCount: counterWord(words, VSM_COUNTER_WINDOW_OVERFLOW),
    regularCasterInputCount: counterWord(words, VSM_COUNTER_REGULAR_CASTER_INPUT),
    regularCasterOutputCount: counterWord(words, VSM_COUNTER_REGULAR_CASTER_OUTPUT),
    regularDuplicatedVertices: counterWord(words, VSM_COUNTER_REGULAR_DUP_VERTICES),
    regularDuplicatedTriangles: counterWord(words, VSM_COUNTER_REGULAR_DUP_TRIANGLES),
    clusterInputCount: counterWord(words, VSM_COUNTER_CLUSTER_INPUT),
    clusterOutputCount: counterWord(words, VSM_COUNTER_CLUSTER_OUTPUT),
    clusterDuplicatedVertices: counterWord(words, VSM_COUNTER_CLUSTER_DUP_VERTICES),
    clusterDuplicatedTriangles: counterWord(words, VSM_COUNTER_CLUSTER_DUP_TRIANGLES),
    clusterWindowOverflowCount: counterWord(words, VSM_COUNTER_CLUSTER_WINDOW_OVERFLOW),
    receiverPixels,
    vsmSampledPixels: counterWord(words, VSM_COUNTER_VSM_SAMPLED_PIXELS),
    fallbackPixelsOutsideLayer: fallbackOutside,
    fallbackPixelsMissingPage: fallbackMissing,
    fallbackPixelRatioOutsideLayer: fallbackOutside * invPixels,
    fallbackPixelRatioMissingPage: fallbackMissing * invPixels,
    bidirectionalConsistencyErrors: counterWord(words, VSM_COUNTER_BIDIRECTIONAL_ERRORS),
  };
}
