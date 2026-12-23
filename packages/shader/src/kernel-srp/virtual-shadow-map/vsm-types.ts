// Types, constants, flag masks, options, open level-selection policy contracts,
// and per-frame / per-pixel telemetry decoders for optional WebGPU Virtual Shadow Maps (VSM)
// supporting two-level and three-level clipmaps sharing one bounded physical page pool.

import type { KernelFrameReadbackPoolStats } from '../kernel-interfaces.js';
import type { BufferId } from '../kernel-primitives.js';
import type {
  NormalizedVirtualShadowMapSmrtOptions,
  VirtualShadowMapSmrtOptions,
} from './vsm-smrt-wgsl.js';

export type { NormalizedVirtualShadowMapSmrtOptions, VirtualShadowMapSmrtOptions };

/** Texels per virtual/physical page edge (`2^7 = 128`). */
export const VSM_PAGE_SIZE = 128;
/** Virtual pages per fine/middle clipmap page-table edge (`2^7 = 128`). */
export const VSM_PAGE_TABLE_DIM = 128;
/** Total virtual resolution per fine/middle clipmap edge (`128 * 128 = 16,384` texels). */
export const VSM_VIRTUAL_RESOLUTION = VSM_PAGE_SIZE * VSM_PAGE_TABLE_DIM;
/** Total virtual pages in one `128 x 128` clipmap level (`16,384`). */
export const VSM_PAGE_TABLE_COUNT = VSM_PAGE_TABLE_DIM * VSM_PAGE_TABLE_DIM;
/** `u32` depth words per physical page (`128 * 128 = 16,384`). */
export const VSM_PAGE_WORDS = VSM_PAGE_SIZE * VSM_PAGE_SIZE;
/** Byte footprint of one physical page (`16,384 * 4 = 65,536` bytes). */
export const VSM_PAGE_BYTES = VSM_PAGE_WORDS * 4;
/** Maximum page dimension of the outer coverage level (`16` pages wide). */
export const VSM_COARSE_DIM = 16;

export type VirtualShadowMapClipmapLevelCount = 2 | 3;

export const VSM_DEFAULT_CLIPMAP_LEVELS: VirtualShadowMapClipmapLevelCount = 3;
export const VSM_MIN_CLIPMAP_LEVELS = 2;
export const VSM_MAX_CLIPMAP_LEVELS = 3;

export function computeVsmFineLevelCount(
  clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
): 1 | 2 {
  return clipmapLevels === 3 ? 2 : 1;
}

export function computeVsmOuterPageRow(
  clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
): number {
  return computeVsmFineLevelCount(clipmapLevels) * VSM_PAGE_TABLE_DIM;
}

export function computeVsmTableEntries(
  clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
): number {
  return (
    computeVsmFineLevelCount(clipmapLevels) * VSM_PAGE_TABLE_COUNT +
    VSM_COARSE_DIM * VSM_PAGE_TABLE_DIM
  );
}

export function computeVsmPageTableBytes(
  clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
): number {
  return computeVsmTableEntries(clipmapLevels) * 4;
}

/** Default 2-level row-major page-table capacity (`16,384 + 16 * 128 = 18,432`). */
export const VSM_TABLE_ENTRIES = computeVsmTableEntries(2);
export const VSM_PAGE_TABLE_BYTES = VSM_TABLE_ENTRIES * 4;
/** Maximum 3-level row-major page-table capacity (`32,768 + 16 * 128 = 34,816`). */
export const VSM_MAX_TABLE_ENTRIES = computeVsmTableEntries(3);
export const VSM_MAX_PAGE_TABLE_BYTES = VSM_MAX_TABLE_ENTRIES * 4;

/** Coarse dirty-page raster window side in pages (`8 x 8` pages = `1,024 x 1,024` texels). */
export const VSM_WINDOW_PAGES = 8;
/** Coarse window grid dimension (`128 / 8 = 16`, `16 x 16 = 256` coarse tiles per `128x128` level). */
export const VSM_WINDOW_GRID_DIM = VSM_PAGE_TABLE_DIM / VSM_WINDOW_PAGES;
/** Virtual texels covered by one `8 x 8`-page raster window (`1,024` texels, within WebGPU 8192 2D limit). */
export const VSM_WINDOW_TEXELS = VSM_WINDOW_PAGES * VSM_PAGE_SIZE;

/** Default bounded physical page pool capacity (`1024` pages = `64 MiB`, auto-clamped to device/pool limits). */
export const VSM_DEFAULT_MAX_PHYSICAL_PAGES = 1024;
/** Hard upper cap on physical page slots (`4,096` pages = `256 MiB`, subject to device limits). */
export const VSM_HARD_MAX_PHYSICAL_PAGES = 4096;
/** Default near-layer world-space coverage width in meters (`64m` -> `0.50m/page`, `~3.9 mm/texel`). */
export const VSM_DEFAULT_FIRST_LEVEL_EXTENT = 64;
/** Default ratio of middle-layer extent to near-layer extent in 3-level mode (`2.0` -> `64m` for `32m` near). */
export const VSM_DEFAULT_MIDDLE_LEVEL_SCALE = 2;
/** Default base selection radius ratio (`0.21 * firstLevelExtent = 6.72m` around the forward-led clipmap origin for `32m` near). */
export const VSM_DEFAULT_NEAR_SELECTION_RADIUS_RATIO = 0.21;
/** Default middle-level selection radius ratio (`0.45 * middleLevelExtent = 28.8m` for `64m` middle). */
export const VSM_DEFAULT_MIDDLE_SELECTION_RADIUS_RATIO = 0.45;
/** Minimum / maximum clipmap level world-space coverage width in meters (`[1, 8192]`). */
export const VSM_MIN_FIRST_LEVEL_EXTENT = 1;
export const VSM_MAX_FIRST_LEVEL_EXTENT = 8192;
/** Default page-grid snap quantum in pages (`1` page = integer page translation without sub-texel drift). */
export const VSM_DEFAULT_SNAP_PAGES = 1;
export const VSM_MAX_SNAP_PAGES = 64;
/** Default bounded active dirty-page raster windows per frame (`64` windows). */
export const VSM_DEFAULT_MAX_RASTER_WINDOWS = 64;
export const VSM_HARD_MAX_RASTER_WINDOWS = 256;
/** Trailer records appended after `s_windows[0 .. maxRasterWindows - 1]` for `[near, middle, outer]` bounds. */
export const VSM_WINDOW_LEVEL_TRAILER_COUNT = 3;
/** Default compacted index capacity per `(clusterBatchInstance, window)` (`65,536` indices). */
export const VSM_DEFAULT_MAX_WINDOW_CLUSTER_INDICES = 65536;
export const VSM_MIN_WINDOW_CLUSTER_INDICES = 12;
/** Bounded shared global window-index pool byte ceiling (`32 MiB`, strictly within WebGPU 128 MiB storage limit). */
export const VSM_DEFAULT_MAX_WINDOW_INDEX_POOL_BYTES = 33_554_432;
/** Each world-space box can invalidate one rectangle per active clipmap level (`128 * 3 = 384`). */
export const VSM_MAX_INVALID_BOXES = 128;
export const VSM_MAX_INVALID_RECTS = VSM_MAX_INVALID_BOXES * VSM_MAX_CLIPMAP_LEVELS;

/** Logical vertices pulled per level in the existing cluster work header. */
export const VSM_REFERENCED_VERTICES = { outer: 5, near: 6, middle: 7 } as const;

// Third word of each (cluster instance, raster window) reservation.
export const VSM_CLUSTER_PAIR_FAILURE = {
  indexLimit: 1,
  sharedPool: 2,
  sourceRange: 3,
  scatter: 4,
} as const;

// `s_page_flags` bit layout
export const VSM_PAGE_FLAG_REQ_PRIMARY = 1 << 0;
export const VSM_PAGE_FLAG_REQ_NEIGHBOR = 1 << 1;
export const VSM_PAGE_FLAG_REQ_ANY = VSM_PAGE_FLAG_REQ_PRIMARY | VSM_PAGE_FLAG_REQ_NEIGHBOR;
export const VSM_PAGE_FLAG_INVALIDATED = 1 << 2;
export const VSM_PAGE_FLAG_CACHE_HIT = 1 << 3;
export const VSM_PAGE_FLAG_WRITABLE = 1 << 4;
export const VSM_PAGE_FLAG_OVERFLOW_MISSING = 1 << 5;
export const VSM_PAGE_FLAG_STATIC_WRITABLE = 1 << 6;
export const VSM_PAGE_FLAG_INVALIDATED_STATIC = 1 << 7;
export const VSM_PAGE_REASON_SHIFT = 8;
export const VSM_PAGE_REASON_MASK = 0xf << VSM_PAGE_REASON_SHIFT;

// `s_slot_meta.stateFlags` bit layout
export const VSM_SLOT_FLAG_OCCUPIED = 1 << 0;
export const VSM_SLOT_FLAG_DIRTY = 1 << 1;
export const VSM_SLOT_FLAG_STATIC_DIRTY = 1 << 2;

// `u_vsm.coarse_meta.w` frame mode bit layout
export const VSM_FRAME_FLAG_DIRTY_NEAR = 1 << 0;
export const VSM_FRAME_FLAG_DIRTY_OUTER = 1 << 1;
export const VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE = 1 << 3;
export const VSM_FRAME_FLAG_DIRTY_MIDDLE = 1 << 4;
export const VSM_FRAME_FLAG_RESET_MIDDLE_ONLY = 1 << 5;
export const VSM_FRAME_FLAG_ATTRIBUTION_STATS = 1 << 6;
export const VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE = 1 << 7;

/** High bit of `s_invalid_rects[i].x` marking a static shadow-caster invalidation rectangle. */
export const VSM_INVALID_RECT_STATIC_BIT = 0x8000_0000;

// Invalidation reason codes (recorded in `s_page_flags` bits 8..11 and CPU telemetry)
export const VSM_INVALIDATION_NONE = 0;
export const VSM_INVALIDATION_COLD_START = 1;
export const VSM_INVALIDATION_LIGHT_DIRECTION = 2;
export const VSM_INVALIDATION_DEPTH_RANGE = 3;
export const VSM_INVALIDATION_BOUNDS_UPDATE = 4;
export const VSM_INVALIDATION_BOUNDS_OVERFLOW = 5;
export const VSM_INVALIDATION_CONFIG_CHANGED = 6;
export const VSM_INVALIDATION_MANUAL = 7;
export const VSM_INVALIDATION_STOP_REBUILD = 8;
export const VSM_INVALIDATION_LEVEL_DIRTY = 9;

/** `s_counters` word offsets (`120` x `u32` = `480` bytes). */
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
export const VSM_COUNTER_COARSE_SAMPLED_PIXELS = 27;

// Near & outer page/window counters (`28..39`)
export const VSM_COUNTER_NEAR_REQUESTED_PAGES = 28;
export const VSM_COUNTER_OUTER_REQUESTED_PAGES = 29;
export const VSM_COUNTER_NEAR_HIT_PAGES = 30;
export const VSM_COUNTER_OUTER_HIT_PAGES = 31;
export const VSM_COUNTER_NEAR_ALLOCATED_PAGES = 32;
export const VSM_COUNTER_OUTER_ALLOCATED_PAGES = 33;
export const VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES = 34;
export const VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES = 35;
export const VSM_COUNTER_NEAR_ACTIVE_WINDOWS = 36;
export const VSM_COUNTER_OUTER_ACTIVE_WINDOWS = 37;
export const VSM_COUNTER_NEAR_OVERFLOW_WINDOWS = 38;
export const VSM_COUNTER_OUTER_OVERFLOW_WINDOWS = 39;

// Near & outer regular caster attribution counters (`40..52`)
export const VSM_COUNTER_REGULAR_NEAR_REJECTED_BOUNDS = 40;
export const VSM_COUNTER_REGULAR_OUTER_REJECTED_BOUNDS = 41;
export const VSM_COUNTER_REGULAR_NEAR_REJECTED_PAGE_TEST = 42;
export const VSM_COUNTER_REGULAR_OUTER_REJECTED_PAGE_TEST = 43;
export const VSM_COUNTER_REGULAR_NEAR_UNIQUE_EMITTED = 44;
export const VSM_COUNTER_REGULAR_OUTER_UNIQUE_EMITTED = 45;
export const VSM_COUNTER_REGULAR_NEAR_WINDOW_PAIRS = 46;
export const VSM_COUNTER_REGULAR_OUTER_WINDOW_PAIRS = 47;
export const VSM_COUNTER_REGULAR_NEAR_WINDOW_CHECKS = 48;
export const VSM_COUNTER_REGULAR_OUTER_WINDOW_CHECKS = 49;
export const VSM_COUNTER_REGULAR_NEAR_DUP_TRIANGLES = 50;
export const VSM_COUNTER_REGULAR_OUTER_DUP_TRIANGLES = 51;
export const VSM_COUNTER_REGULAR_ACTUAL_DRAWS = 52;

// Near & outer Cluster LOD attribution counters (`53..70`)
export const VSM_COUNTER_CLUSTER_NEAR_CANDIDATES = 53;
export const VSM_COUNTER_CLUSTER_OUTER_CANDIDATES = 54;
export const VSM_COUNTER_CLUSTER_NEAR_REJECTED_BOUNDS = 55;
export const VSM_COUNTER_CLUSTER_OUTER_REJECTED_BOUNDS = 56;
export const VSM_COUNTER_CLUSTER_NEAR_REJECTED_PAGE_TEST = 57;
export const VSM_COUNTER_CLUSTER_OUTER_REJECTED_PAGE_TEST = 58;
export const VSM_COUNTER_CLUSTER_NEAR_UNIQUE_EMITTED = 59;
export const VSM_COUNTER_CLUSTER_OUTER_UNIQUE_EMITTED = 60;
export const VSM_COUNTER_CLUSTER_NEAR_WINDOW_PAIRS = 61;
export const VSM_COUNTER_CLUSTER_OUTER_WINDOW_PAIRS = 62;
export const VSM_COUNTER_CLUSTER_NEAR_COPIED_INDICES = 63;
export const VSM_COUNTER_CLUSTER_OUTER_COPIED_INDICES = 64;
export const VSM_COUNTER_CLUSTER_NEAR_UNIQUE_TRIANGLES = 65;
export const VSM_COUNTER_CLUSTER_OUTER_UNIQUE_TRIANGLES = 66;
export const VSM_COUNTER_CLUSTER_NEAR_WINDOW_CHECKS = 67;
export const VSM_COUNTER_CLUSTER_OUTER_WINDOW_CHECKS = 68;
export const VSM_COUNTER_CLUSTER_NEAR_ACTUAL_DRAWS = 69;
export const VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS = 70;

// GPU stop-rotation reuse verification latch (`71..72`)

// Middle-level & per-level missing-page counters (`73..81`)
export const VSM_COUNTER_MIDDLE_REQUESTED_PAGES = 73;
export const VSM_COUNTER_MIDDLE_HIT_PAGES = 74;
export const VSM_COUNTER_MIDDLE_ALLOCATED_PAGES = 75;
export const VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES = 76;
export const VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS = 77;
export const VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS = 78;
export const VSM_COUNTER_NEAR_MISSING_PAGES = 79;
export const VSM_COUNTER_MIDDLE_MISSING_PAGES = 80;
export const VSM_COUNTER_OUTER_MISSING_PAGES = 81;

// Middle-level regular caster attribution counters (`82..87`)
export const VSM_COUNTER_REGULAR_MIDDLE_REJECTED_BOUNDS = 82;
export const VSM_COUNTER_REGULAR_MIDDLE_REJECTED_PAGE_TEST = 83;
export const VSM_COUNTER_REGULAR_MIDDLE_UNIQUE_EMITTED = 84;
export const VSM_COUNTER_REGULAR_MIDDLE_WINDOW_PAIRS = 85;
export const VSM_COUNTER_REGULAR_MIDDLE_WINDOW_CHECKS = 86;
export const VSM_COUNTER_REGULAR_MIDDLE_DUP_TRIANGLES = 87;

// Middle-level Cluster LOD attribution counters (`88..96`)
export const VSM_COUNTER_CLUSTER_MIDDLE_CANDIDATES = 88;
export const VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_BOUNDS = 89;
export const VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_PAGE_TEST = 90;
export const VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_EMITTED = 91;
export const VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_PAIRS = 92;
export const VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES = 93;
export const VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_TRIANGLES = 94;
export const VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_CHECKS = 95;
export const VSM_COUNTER_CLUSTER_MIDDLE_ACTUAL_DRAWS = 96;

// Per-pixel target level, sampled level, and cross-level fallback reason counters (`97..111`)
export const VSM_COUNTER_WANTED_NEAR_PIXELS = 97;
export const VSM_COUNTER_WANTED_MIDDLE_PIXELS = 98;
export const VSM_COUNTER_WANTED_OUTER_PIXELS = 99;
export const VSM_COUNTER_SAMPLED_NEAR_PIXELS = 100;
export const VSM_COUNTER_SAMPLED_MIDDLE_PIXELS = 101;
export const VSM_COUNTER_SAMPLED_OUTER_PIXELS = 102;
export const VSM_COUNTER_REASON_EXACT_WANTED_PIXELS = 103;
export const VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS = 104;
export const VSM_COUNTER_REASON_CENTER_MISSING_PIXELS = 105;
export const VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS = 106;
export const VSM_COUNTER_REASON_UNMAPPED_CENTER_PIXELS = 107;
export const VSM_COUNTER_REASON_UNMAPPED_NEIGHBOR_PIXELS = 108;
export const VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS = 109;
export const VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS = 110;
export const VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS = 111;

// Explicit physical-pool shortage vs window/index rollback page counters (`112..123`)
export const VSM_COUNTER_POOL_SHORTAGE_PAGES = 112;
export const VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES = 113;
export const VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES = 114;
export const VSM_COUNTER_NEAR_POOL_SHORTAGE_PAGES = 115;
export const VSM_COUNTER_MIDDLE_POOL_SHORTAGE_PAGES = 116;
export const VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES = 117;
export const VSM_COUNTER_NEAR_WINDOW_ROLLBACK_PAGES = 118;
export const VSM_COUNTER_MIDDLE_WINDOW_ROLLBACK_PAGES = 119;
export const VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES = 120;
export const VSM_COUNTER_NEAR_INDEX_ROLLBACK_PAGES = 121;
export const VSM_COUNTER_MIDDLE_INDEX_ROLLBACK_PAGES = 122;
export const VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES = 123;

export const VSM_COUNTERS_WORDS = 124;
export const VSM_COUNTERS_BYTES = VSM_COUNTERS_WORDS * 4;
/** Full counter payload byte length (`124` words = `496` bytes) read by optional async budget feedback, including explicit pool-shortage and window/index-rollback counters (`112..123`). */
export const VSM_FEEDBACK_READBACK_BYTES = VSM_COUNTERS_BYTES;

export type VirtualShadowMapDebugMode =
  | 'vsm-pages'
  | 'vsm-slots'
  | 'vsm-invalidation'
  | 'vsm-fallback'
  | 'vsm-wanted-level'
  | 'vsm-sampled-level'
  | 'vsm-cross-level-reason';

export type VirtualShadowMapCacheMode = 'cached' | 'uncached';

export type VirtualShadowMapLevelId = 'near' | 'middle' | 'outer';

export type VirtualShadowMapDirtyTarget = VirtualShadowMapLevelId | 'all';

export type VirtualShadowMapCrossLevelReason =
  | 'exact-wanted'
  | 'out-of-bounds'
  | 'center-page-missing'
  | 'filter-neighbor-incomplete'
  | 'unmapped'
  | 'outside-clipmap';

export type VirtualShadowMapDistanceMetric = 'radial-3d' | 'light-xy-chebyshev';

export interface VirtualShadowMapLevelSelectionContext {
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly firstLevelExtent: number;
  readonly middleLevelExtent: number;
  readonly outerLevelExtent: number;
  readonly shadowDistance: number;
  readonly cameraPosition: readonly [number, number, number];
  readonly cameraForward: readonly [number, number, number];
  readonly clipmapOrigin: readonly [number, number, number];
  readonly baseLodBias: number;
  readonly dynamicLodBias: number;
  readonly effectiveLodBias: number;
}

export interface VirtualShadowMapLevelSelectionThresholds {
  /** World/light-space distance from `selectionOrigin` within which receivers request `near` (`level 0`). */
  readonly nearMaxDistance: number;
  /** World/light-space distance from `selectionOrigin` within which receivers request `middle` (`level 1`, active when `clipmapLevels === 3`). */
  readonly middleMaxDistance: number;
  /** Origin used for receiver distance evaluation (defaults to `clipmapOrigin`). */
  readonly selectionOrigin?: readonly [number, number, number] | undefined;
  /** Distance metric (`'radial-3d'` default or `'light-xy-chebyshev'`). */
  readonly distanceMetric?: VirtualShadowMapDistanceMetric | undefined;
}

export interface VirtualShadowMapDeclarativeLevelPolicy {
  readonly kind?: 'distance-clipmap' | undefined;
  /** Base near-level selection radius as a fraction of `firstLevelExtent` (default `0.25` in 3-level mode). */
  readonly nearRadiusRatio?: number | undefined;
  /** Base middle-level selection radius as a fraction of `middleLevelExtent` (default `0.45` in 3-level mode). */
  readonly middleRadiusRatio?: number | undefined;
  /** Explicit static resolution LOD bias (`>= 0`, each `+1` halves target selection radii). */
  readonly resolutionLodBias?: number | undefined;
  /** Distance metric (`'radial-3d'` default or `'light-xy-chebyshev'`). */
  readonly distanceMetric?: VirtualShadowMapDistanceMetric | undefined;
}

export type VirtualShadowMapLevelSelectionPolicy =
  | VirtualShadowMapDeclarativeLevelPolicy
  | ((context: VirtualShadowMapLevelSelectionContext) => VirtualShadowMapLevelSelectionThresholds);

export interface VirtualShadowMapDynamicBudgetOptions {
  readonly enabled?: boolean | undefined;
  /** Target pool load factor in `(0, 1]` before biasing resolution downwards (default `0.85`). */
  readonly loadLimit?: number | undefined;
  /** Maximum dynamic LOD bias in `[0, 8]` (default `2.0`). */
  readonly maxLodBias?: number | undefined;
  /** Fast exponential lerp factor in `(0, 1]` when `load > loadLimit` (default `0.5`). */
  readonly overBudgetLerp?: number | undefined;
  /** Slow exponential lerp factor in `(0, 1]` when recovering after hysteresis (default `0.1`). */
  readonly recoveryLerp?: number | undefined;
  /** Minimum frames below `loadLimit` before recovering resolution upwards (default `10`). */
  readonly recoveryDelayFrames?: number | undefined;
  /** Maximum readback age in frames before dropping stale async feedback (default `8`). */
  readonly maxFeedbackAgeFrames?: number | undefined;
  /** Hysteresis ratio in `[0.5, 1.0]` scaling `loadLimit` for downward bias recovery (default `0.90`). */
  readonly recoveryLoadRatio?: number | undefined;
}

export interface NormalizedVirtualShadowMapDynamicBudgetOptions {
  readonly enabled: boolean;
  readonly loadLimit: number;
  readonly maxLodBias: number;
  readonly overBudgetLerp: number;
  readonly recoveryLerp: number;
  readonly recoveryDelayFrames: number;
  readonly maxFeedbackAgeFrames: number;
  readonly recoveryLoadRatio?: number | undefined;
}

export const VSM_DEFAULT_DYNAMIC_LOAD_LIMIT = 0.85;
export const VSM_DEFAULT_DYNAMIC_MAX_LOD_BIAS = 2.0;
export const VSM_DEFAULT_DYNAMIC_OVER_BUDGET_LERP = 0.5;
export const VSM_DEFAULT_DYNAMIC_RECOVERY_LERP = 0.1;
export const VSM_DEFAULT_DYNAMIC_RECOVERY_DELAY_FRAMES = 10;
export const VSM_DEFAULT_DYNAMIC_MAX_FEEDBACK_AGE_FRAMES = 8;
export const VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO = 0.9;

export interface VirtualShadowMapDynamicBudgetDiagnostics {
  readonly enabled: boolean;
  readonly currentLodBias: number;
  readonly loadLimit: number;
  readonly maxLodBias: number;
  readonly lastObservedLoad: number | null;
  readonly lastSignedFreePages: number | null;
  readonly lastUniqueDemandPages: number | null;
  readonly lastServedPages: number | null;
  readonly lastPoolShortagePages: number | null;
  readonly lastRollbackPages: number | null;
  readonly lastMustResidentPages: number | null;
  readonly lastEvictableCachedPages: number | null;
  readonly lastUnsatisfiedDemandPages: number | null;
  readonly lastFeedbackFrameIndex: number | null;
  readonly lastFeedbackAgeFrames: number | null;
  readonly lastOverBudgetFrameIndex: number | null;
  readonly feedbackReadbackInFlight: boolean;
  readonly feedbackReadbacksIssued: number;
  readonly feedbackTicketsReclaimed: number;
  readonly drainingOrphanTickets: number;
  readonly feedbackUpdatesApplied: number;
  readonly droppedStaleFeedbacks: number;
  readonly transportMode?: 'disabled' | 'pooled-in-frame' | 'legacy-out-of-frame' | 'async-promise';
  readonly pressureEpoch?: number;
  readonly inFlightCount?: number;
  readonly peakInFlightCount?: number;
  readonly maxInFlightSlots?: number;
  readonly recoveryLoadLimit?: number;
  readonly poolStats?: KernelFrameReadbackPoolStats | null;
}

export type VirtualShadowMapTelemetryState = 'disabled' | 'enabled-unattributed' | 'attributing';

export interface VirtualShadowMapCostAccounting {
  readonly state: VirtualShadowMapTelemetryState;
  readonly residentCounterWords: number;
  readonly residentCounterBytes: number;
  readonly residentWindowTrailerBytes: number;
  readonly fineAttributionAtomicsActive: boolean;
  readonly backgroundReadbackActive: boolean;
}

export type VirtualShadowMapFallbackReason =
  | 'disabled'
  | 'compute-unsupported'
  | 'non-deferred-path'
  | 'msaa-unsupported'
  | 'no-directional-shadow-light'
  | 'multiple-directional-shadow-lights'
  | 'unsupported-caster-skinning'
  | 'unsupported-caster-custom-shadow'
  | 'below-minimum-coverage-capacity'
  | 'storage-limit-exceeded'
  | 'resource-allocation-failed';

export type VirtualShadowMapInvalidationKind =
  | 'cold-start'
  | 'light-direction-changed'
  | 'uncached-stop-rebuild'
  | 'depth-range-shift'
  | 'bounds-update'
  | 'bounds-history-overflow'
  | 'config-changed'
  | 'manual-invalidation'
  | 'level-dirty';

export interface VirtualShadowMapOptions {
  readonly enabled?: boolean | undefined;
  /** Number of directional clipmap levels sharing the physical pool (`2` default or `3` with middle clipmap). */
  readonly clipmapLevels?: VirtualShadowMapClipmapLevelCount | undefined;
  /** Maximum physical pages in `ShadowDepthPool` (`128x128` `u32` each = `64 KiB/page`, default `256` = `16 MiB`). */
  readonly maxPhysicalPages?: number | undefined;
  /** Optional explicit byte ceiling on `ShadowDepthPool` (clamped alongside WebGPU storage binding limits). */
  readonly maxPoolBytes?: number | undefined;
  /** World-space full width (meters) of the near-layer `16,384 x 16,384` virtual shadow grid (default `32`). */
  readonly firstLevelExtent?: number | undefined;
  /** World-space full width (meters) of the middle-layer `16,384 x 16,384` virtual shadow grid when `clipmapLevels === 3` (default `2 * firstLevelExtent`). */
  readonly middleLevelExtent?: number | undefined;
  /** Integer page snap step for camera light-space translation (default `1` page). */
  readonly snapPages?: number | undefined;
  /** Maximum `8x8`-page dirty raster windows processed per frame before overflow leaves pages unmapped (default `32`). */
  readonly maxRasterWindows?: number | undefined;
  /** Explicitly cap packed indices per instance/window and retain indexed draws.
   * The default budget is 65536 u32 words. Overflow leaves affected pages unmapped. */
  readonly maxWindowClusterIndices?: number | undefined;
  /** Allow dense casters to use two-word source references on all virtual levels.
   * Off by default. Explicit maxWindowClusterIndices always forces indexed draws. */
  readonly fineClusterReferences?: boolean | undefined;
  /** Optional debug visualization mode rendered through the viewport output pipeline. */
  readonly debugMode?: VirtualShadowMapDebugMode | undefined;
  /** Enables fine-grained per-caster, per-cluster, and per-pixel attribution atomic counters on the GPU (default `false`). */
  readonly attributionStats?: boolean | undefined;
  /** Optional diagnostic readback of raw `vsm-projected-shadow` `rgba8unorm` pixels inside `readGpuAttribution()` (`false` by default; zero extra buffer/pass when omitted). */
  readonly captureProjectedShadow?: boolean | undefined;
  /** Diagnostic A/B toggle to bypass per-level writable page rect bounds and compact window slice clipping. */
  readonly disablePageRectBoundsConvergence?: boolean | undefined;
  /** Open receiver level-selection policy (declarative parameters or custom game callback). */
  readonly levelSelectionPolicy?: VirtualShadowMapLevelSelectionPolicy | undefined;
  /** Optional asynchronous GPU page-budget feedback controller (disabled by default; zero readbacks when disabled). */
  readonly dynamicBudget?: boolean | VirtualShadowMapDynamicBudgetOptions | undefined;
  /** Optional UE 5.9 Shadow Map Ray Tracing (SMRT) penumbra settings (auto-enabled on `shadowFilter` 4/5). */
  readonly smrt?: boolean | VirtualShadowMapSmrtOptions | undefined;
  /** Enables UE 5.9 separate static/dynamic physical depth caching when both static and dynamic casters exist (default `true`). */
  readonly separateStaticCache?: boolean | undefined;
}

export interface NormalizedVirtualShadowMapOptions {
  readonly enabled: boolean;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly firstLevelExtent: number;
  readonly middleLevelExtent: number;
  readonly middleLevelExtentExplicit: boolean;
  readonly snapPages: number;
  readonly maxPhysicalPages: number;
  readonly maxPoolBytes: number | undefined;
  readonly maxRasterWindows: number;
  readonly maxWindowClusterIndices: number;
  readonly fineClusterReferences: boolean;
  readonly belowMinimumCoverageCapacity: boolean;
  readonly debugMode: VirtualShadowMapDebugMode | undefined;
  readonly boundsConvergenceEnabled: boolean;
  readonly attributionStatsEnabled: boolean;
  readonly captureProjectedShadowEnabled: boolean;
  readonly levelSelectionPolicy: VirtualShadowMapLevelSelectionPolicy | undefined;
  readonly dynamicBudget: NormalizedVirtualShadowMapDynamicBudgetOptions;
  readonly smrt: boolean | VirtualShadowMapSmrtOptions | undefined;
  readonly separateStaticCache: boolean;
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
  /** Subset of `vsmSampledPixels` resolved by the outer coverage level. */
  readonly coarseSampledPixels: number;
  /** Receivers with no usable page at any active clipmap level. No other shadow map is sampled. */
  readonly unmappedPixels: number;
  readonly outsideClipmapPixels: number;
  /** Legacy diagnostics below count uncovered receivers, never CSM samples. */
  readonly fallbackPixelsOutsideLayer: number;
  readonly fallbackPixelsMissingPage: number;
  readonly fallbackPixelRatioOutsideLayer: number;
  readonly fallbackPixelRatioMissingPage: number;
  readonly bidirectionalConsistencyErrors: number;
  readonly nearRequestedPages: number;
  readonly middleRequestedPages: number;
  readonly outerRequestedPages: number;
  readonly nearHitPages: number;
  readonly middleHitPages: number;
  readonly outerHitPages: number;
  readonly nearAllocatedPages: number;
  readonly middleAllocatedPages: number;
  readonly outerAllocatedPages: number;
  readonly nearInvalidatedRedrawPages: number;
  readonly middleInvalidatedRedrawPages: number;
  readonly outerInvalidatedRedrawPages: number;
  readonly uniqueDemandPages: number;
  readonly servedPages: number;
  readonly poolShortagePages: number;
  readonly windowOverflowRollbackPages: number;
  readonly indexOverflowRollbackPages: number;
  readonly nearMissingPages: number;
  readonly middleMissingPages: number;
  readonly outerMissingPages: number;
  readonly nearPoolShortagePages: number;
  readonly middlePoolShortagePages: number;
  readonly outerPoolShortagePages: number;
  readonly nearWindowOverflowRollbackPages: number;
  readonly middleWindowOverflowRollbackPages: number;
  readonly outerWindowOverflowRollbackPages: number;
  readonly nearIndexOverflowRollbackPages: number;
  readonly middleIndexOverflowRollbackPages: number;
  readonly outerIndexOverflowRollbackPages: number;
  readonly nearActiveWindowCount: number;
  readonly middleActiveWindowCount: number;
  readonly outerActiveWindowCount: number;
  readonly nearOverflowWindows: number;
  readonly middleOverflowWindows: number;
  readonly outerOverflowWindows: number;
  readonly wantedNearPixels: number;
  readonly wantedMiddlePixels: number;
  readonly wantedOuterPixels: number;
  readonly sampledNearPixels: number;
  readonly sampledMiddlePixels: number;
  readonly sampledOuterPixels: number;
  readonly exactWantedPixels: number;
  readonly crossLevelOutOfBoundsPixels: number;
  readonly crossLevelCenterMissingPixels: number;
  readonly crossLevelNeighborIncompletePixels: number;
  readonly nearToMiddlePixels: number;
  readonly nearToOuterPixels: number;
  readonly middleToOuterPixels: number;
  readonly actualDepthRasterDraws: number;
}

export interface VirtualShadowMapLifecycleTelemetry {
  readonly poolAllocations: number;
  readonly poolRetirements: number;
  readonly pendingRetirements: number;
  readonly retiringBufferBytes: number;
  readonly deviceRecoveryResets: number;
  readonly droppedLateReadbacks: number;
}

export type VirtualShadowMapSubmissionState = 'prepared' | 'committed' | 'discarded';

export interface VirtualShadowMapOwnershipSnapshot {
  readonly frameIndex: number;
  readonly committedSubmissionSerial: number;
  readonly projectionGeneration: number;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly maxPhysicalPages: number;
  readonly occupiedSlots: number;
  readonly currentGenerationOccupiedSlots: number;
  readonly staleGenerationOccupiedSlots: number;
  readonly dirtyOccupiedSlots: number;
  readonly mappedTableEntries: number;
  /** Sum of `mappedNearPages + mappedMiddlePages` (`128x128` virtual clipmap grids). */
  readonly mappedFinePages: number;
  readonly mappedNearPages: number;
  readonly mappedMiddlePages: number;
  readonly mappedOuterPages: number;
  readonly writablePages: number;
  readonly cacheHitPages: number;
  /** Mapped page-table entries whose physical slot belongs to a different projection generation (any page flag). */
  readonly staleProjectionMappedPages: number;
  /** Subset of `staleProjectionMappedPages` whose page flags also carry `VSM_PAGE_FLAG_CACHE_HIT`. */
  readonly oldProjectionValidHits: number;
  readonly bidirectionalOwnershipErrors: number;
}

export interface VirtualShadowMapLevelSummary {
  readonly level: VirtualShadowMapLevelId;
  readonly fullWidth: number;
  readonly worldPerPage: number;
  readonly worldPerTexel: number;
  readonly pageDim: number;
  readonly pageTableRowOffset: number;
  readonly pageTableEntryOffset: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
}

export interface VirtualShadowMapFrameDiagnostics {
  readonly enabled: boolean;
  readonly active: boolean;
  /** Reason this VSM request could not be served. It never enables CSM. */
  readonly fallbackReason?: VirtualShadowMapFallbackReason | undefined;
  readonly debugMode?: VirtualShadowMapDebugMode | undefined;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly levels: readonly VirtualShadowMapLevelSummary[];
  readonly selectionThresholds: {
    readonly nearMaxDistance: number;
    readonly middleMaxDistance: number;
    readonly effectiveLodBias: number;
    readonly distanceMetric: VirtualShadowMapDistanceMetric;
  };
  readonly dynamicBudget: VirtualShadowMapDynamicBudgetDiagnostics;
  readonly cacheMode: VirtualShadowMapCacheMode;
  /** True when UE 5.9 separate static/dynamic physical depth caching is active on this frame. */
  readonly separateStaticCacheActive?: boolean | undefined;
  readonly dirtyLevelMask: number;
  readonly boundsConvergenceEnabled: boolean;
  readonly costAccounting: VirtualShadowMapCostAccounting;
  readonly frameIndex: number;
  readonly committedSubmissionSerial: number;
  readonly projectionGeneration: number;
  readonly committedProjectionGeneration: number;
  readonly submissionState: VirtualShadowMapSubmissionState;
  readonly lightDirection: readonly [number, number, number];
  readonly committedLightDirection: readonly [number, number, number] | null;
  readonly shadowLayerMask: number;
  readonly committedShadowLayerMask: number | null;
  readonly middleShadowLayerMask: number;
  readonly committedMiddleShadowLayerMask: number | null;
  readonly outerShadowLayerMask: number;
  readonly committedOuterShadowLayerMask: number | null;
  readonly resetReason: VirtualShadowMapInvalidationKind | null;
  readonly fullWidth: number;
  readonly middleFullWidth: number;
  readonly outerFullWidth: number;
  readonly worldPerTexel: number;
  readonly worldPerPage: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  readonly middleDeltaPageX: number;
  readonly middleDeltaPageY: number;
  readonly outerDeltaPageX: number;
  readonly outerDeltaPageY: number;
  readonly poolPages: number;
  readonly poolBytes: number;
  readonly activeBufferBytes: number;
  readonly retiringBufferBytes: number;
  readonly peakBufferBytes: number;
  readonly replacementPeakBytes: number;
  /** @deprecated Always zero. VSM does not allocate a cascade atlas. */
  readonly csmFallbackBytes: number;
  readonly invalidationReasons: readonly VirtualShadowMapInvalidationKind[];
  readonly invalidRectCount: number;
  readonly fullLayerInvalidated: boolean;
  readonly regularCasterCandidateCount: number;
  readonly clusterInstanceCandidateCount: number;
  readonly clusterInputCandidateCount: number;
  /** CPU caster rows per clipmap before GPU page and window culling. */
  readonly clusterAdmission?:
    | readonly {
        readonly view: string;
        readonly admitted: number;
        readonly fallbackOnly: number;
        readonly rejected: number;
      }[]
    | undefined;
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

function clampFiniteFloat(
  raw: number | undefined,
  fallback: number,
  lo: number,
  hi: number,
): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(lo, Math.min(hi, raw));
}

function isExplicitBelowMinInt(raw: number | undefined, minVal: number): boolean {
  return raw !== undefined && (!Number.isFinite(raw) || Math.trunc(raw) < minVal);
}

function resolveMaxPoolBytes(raw: number | undefined): {
  readonly bytes: number | undefined;
  readonly belowMin: boolean;
} {
  if (raw === undefined) return { bytes: undefined, belowMin: false };
  if (!Number.isFinite(raw)) return { bytes: undefined, belowMin: true };
  const truncated = Math.trunc(raw);
  return { bytes: Math.max(0, truncated), belowMin: truncated < VSM_PAGE_BYTES };
}

function resolveClipmapLevelCount(
  raw: VirtualShadowMapClipmapLevelCount | undefined,
): VirtualShadowMapClipmapLevelCount {
  return raw === 2 ? 2 : VSM_DEFAULT_CLIPMAP_LEVELS;
}

export function normalizeVirtualShadowMapDynamicBudgetOptions(
  raw: boolean | VirtualShadowMapDynamicBudgetOptions | undefined,
): NormalizedVirtualShadowMapDynamicBudgetOptions {
  const enabled =
    typeof raw === 'boolean'
      ? raw
      : raw !== undefined && typeof raw === 'object'
        ? raw.enabled !== false
        : false;
  const rec: VirtualShadowMapDynamicBudgetOptions =
    raw !== undefined && typeof raw === 'object' ? raw : {};
  return {
    enabled,
    loadLimit: clampFiniteFloat(rec.loadLimit, VSM_DEFAULT_DYNAMIC_LOAD_LIMIT, 0.05, 1.0),
    maxLodBias: clampFiniteFloat(rec.maxLodBias, VSM_DEFAULT_DYNAMIC_MAX_LOD_BIAS, 0.0, 8.0),
    overBudgetLerp: clampFiniteFloat(
      rec.overBudgetLerp,
      VSM_DEFAULT_DYNAMIC_OVER_BUDGET_LERP,
      0.01,
      1.0,
    ),
    recoveryLerp: clampFiniteFloat(rec.recoveryLerp, VSM_DEFAULT_DYNAMIC_RECOVERY_LERP, 0.01, 1.0),
    recoveryDelayFrames: clampFiniteInt(
      rec.recoveryDelayFrames,
      VSM_DEFAULT_DYNAMIC_RECOVERY_DELAY_FRAMES,
      0,
      240,
    ),
    maxFeedbackAgeFrames: clampFiniteInt(
      rec.maxFeedbackAgeFrames,
      VSM_DEFAULT_DYNAMIC_MAX_FEEDBACK_AGE_FRAMES,
      1,
      64,
    ),
    recoveryLoadRatio: clampFiniteFloat(
      rec.recoveryLoadRatio,
      VSM_DEFAULT_DYNAMIC_RECOVERY_LOAD_RATIO,
      0.5,
      1.0,
    ),
  };
}

export function normalizeVirtualShadowMapOptions(
  opt: boolean | VirtualShadowMapOptions | undefined,
): NormalizedVirtualShadowMapOptions {
  const enabled = isVirtualShadowMapOptionEnabled(opt);
  const rec: VirtualShadowMapOptions = opt !== undefined && typeof opt === 'object' ? opt : {};
  const clipmapLevels = resolveClipmapLevelCount(rec.clipmapLevels);
  const firstLevelExtent = clampFiniteFloat(
    rec.firstLevelExtent,
    VSM_DEFAULT_FIRST_LEVEL_EXTENT,
    VSM_MIN_FIRST_LEVEL_EXTENT,
    VSM_MAX_FIRST_LEVEL_EXTENT,
  );
  const middleLevelExtentExplicit =
    rec.middleLevelExtent !== undefined && Number.isFinite(rec.middleLevelExtent);
  const defaultMiddle = Math.min(
    VSM_MAX_FIRST_LEVEL_EXTENT,
    firstLevelExtent * VSM_DEFAULT_MIDDLE_LEVEL_SCALE,
  );
  const middleLevelExtent = middleLevelExtentExplicit
    ? Math.max(
        firstLevelExtent,
        Math.min(VSM_MAX_FIRST_LEVEL_EXTENT, rec.middleLevelExtent as number),
      )
    : defaultMiddle;
  const poolBytesRes = resolveMaxPoolBytes(rec.maxPoolBytes);
  const belowMinimumCoverageCapacity =
    poolBytesRes.belowMin ||
    isExplicitBelowMinInt(rec.maxPhysicalPages, 1) ||
    isExplicitBelowMinInt(rec.maxRasterWindows, 1);

  return {
    enabled,
    clipmapLevels,
    firstLevelExtent,
    middleLevelExtent,
    middleLevelExtentExplicit,
    snapPages: clampFiniteInt(rec.snapPages, VSM_DEFAULT_SNAP_PAGES, 1, VSM_MAX_SNAP_PAGES),
    maxPhysicalPages: clampFiniteInt(
      rec.maxPhysicalPages,
      VSM_DEFAULT_MAX_PHYSICAL_PAGES,
      1,
      VSM_HARD_MAX_PHYSICAL_PAGES,
    ),
    maxPoolBytes: poolBytesRes.bytes,
    maxRasterWindows: clampFiniteInt(
      rec.maxRasterWindows,
      VSM_DEFAULT_MAX_RASTER_WINDOWS,
      1,
      VSM_HARD_MAX_RASTER_WINDOWS,
    ),
    fineClusterReferences:
      rec.fineClusterReferences === true && rec.maxWindowClusterIndices === undefined,
    maxWindowClusterIndices: clampFiniteInt(
      rec.maxWindowClusterIndices,
      VSM_DEFAULT_MAX_WINDOW_CLUSTER_INDICES,
      VSM_MIN_WINDOW_CLUSTER_INDICES,
      16_777_216,
    ),
    belowMinimumCoverageCapacity,
    debugMode: rec.debugMode,
    boundsConvergenceEnabled: rec.disablePageRectBoundsConvergence !== true,
    attributionStatsEnabled: rec.attributionStats === true || rec.captureProjectedShadow === true,
    captureProjectedShadowEnabled: rec.captureProjectedShadow === true,
    levelSelectionPolicy: rec.levelSelectionPolicy,
    dynamicBudget: normalizeVirtualShadowMapDynamicBudgetOptions(rec.dynamicBudget),
    smrt: rec.smrt,
    separateStaticCache: rec.separateStaticCache !== false,
  };
}

function counterWord(words: Uint32Array, index: number): number {
  return words[index] ?? 0;
}

function derivePageDemandBreakdown(args: {
  readonly requested: number;
  readonly hit: number;
  readonly allocated: number;
  readonly redraw: number;
  readonly missing: number;
  readonly explicitShortage: number;
  readonly explicitWinRollback: number;
  readonly explicitIdxRollback: number;
}) {
  const paired = args.hit + args.allocated + args.redraw;
  const hasExplicit =
    args.explicitShortage > 0 || args.explicitWinRollback > 0 || args.explicitIdxRollback > 0;
  const uniqueDemand = hasExplicit
    ? Math.max(args.requested, paired + args.explicitShortage)
    : Math.max(args.requested, paired);
  const poolShortage = hasExplicit
    ? args.explicitShortage
    : Math.min(args.missing, Math.max(0, uniqueDemand - paired));
  const winRollback = args.explicitWinRollback;
  const idxRollback = args.explicitIdxRollback;
  const totalRollback = hasExplicit
    ? winRollback + idxRollback
    : Math.max(0, args.missing - poolShortage);
  const served = Math.max(0, paired - totalRollback);
  return {
    uniqueDemand,
    served,
    poolShortage,
    winRollback: hasExplicit ? winRollback : totalRollback,
    idxRollback,
  };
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
  const actualDraws =
    counterWord(words, VSM_COUNTER_REGULAR_ACTUAL_DRAWS) +
    counterWord(words, VSM_COUNTER_CLUSTER_NEAR_ACTUAL_DRAWS) +
    counterWord(words, VSM_COUNTER_CLUSTER_MIDDLE_ACTUAL_DRAWS) +
    counterWord(words, VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS);
  const requestedPages = counterWord(words, VSM_COUNTER_REQUESTED_PAGES);
  const hitPages = counterWord(words, VSM_COUNTER_HIT_PAGES);
  const allocatedPages = counterWord(words, VSM_COUNTER_ALLOCATED_PAGES);
  const invalidatedRedrawPages = counterWord(words, VSM_COUNTER_INVALIDATED_REDRAW_PAGES);
  const missingPages = counterWord(words, VSM_COUNTER_MISSING_PAGES);
  const globalBreak = derivePageDemandBreakdown({
    requested: requestedPages,
    hit: hitPages,
    allocated: allocatedPages,
    redraw: invalidatedRedrawPages,
    missing: missingPages,
    explicitShortage: counterWord(words, VSM_COUNTER_POOL_SHORTAGE_PAGES),
    explicitWinRollback: counterWord(words, VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES),
    explicitIdxRollback: counterWord(words, VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES),
  });
  const nearReq = counterWord(words, VSM_COUNTER_NEAR_REQUESTED_PAGES);
  const midReq = counterWord(words, VSM_COUNTER_MIDDLE_REQUESTED_PAGES);
  const outerReq = counterWord(words, VSM_COUNTER_OUTER_REQUESTED_PAGES);
  const nearHit = counterWord(words, VSM_COUNTER_NEAR_HIT_PAGES);
  const midHit = counterWord(words, VSM_COUNTER_MIDDLE_HIT_PAGES);
  const outerHit = counterWord(words, VSM_COUNTER_OUTER_HIT_PAGES);
  const nearAlloc = counterWord(words, VSM_COUNTER_NEAR_ALLOCATED_PAGES);
  const midAlloc = counterWord(words, VSM_COUNTER_MIDDLE_ALLOCATED_PAGES);
  const outerAlloc = counterWord(words, VSM_COUNTER_OUTER_ALLOCATED_PAGES);
  const nearRedraw = counterWord(words, VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES);
  const midRedraw = counterWord(words, VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES);
  const outerRedraw = counterWord(words, VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES);
  const nearMiss = counterWord(words, VSM_COUNTER_NEAR_MISSING_PAGES);
  const midMiss = counterWord(words, VSM_COUNTER_MIDDLE_MISSING_PAGES);
  const outerMiss = counterWord(words, VSM_COUNTER_OUTER_MISSING_PAGES);
  const nearBreak = derivePageDemandBreakdown({
    requested: nearReq,
    hit: nearHit,
    allocated: nearAlloc,
    redraw: nearRedraw,
    missing: nearMiss,
    explicitShortage: counterWord(words, VSM_COUNTER_NEAR_POOL_SHORTAGE_PAGES),
    explicitWinRollback: counterWord(words, VSM_COUNTER_NEAR_WINDOW_ROLLBACK_PAGES),
    explicitIdxRollback: counterWord(words, VSM_COUNTER_NEAR_INDEX_ROLLBACK_PAGES),
  });
  const midBreak = derivePageDemandBreakdown({
    requested: midReq,
    hit: midHit,
    allocated: midAlloc,
    redraw: midRedraw,
    missing: midMiss,
    explicitShortage: counterWord(words, VSM_COUNTER_MIDDLE_POOL_SHORTAGE_PAGES),
    explicitWinRollback: counterWord(words, VSM_COUNTER_MIDDLE_WINDOW_ROLLBACK_PAGES),
    explicitIdxRollback: counterWord(words, VSM_COUNTER_MIDDLE_INDEX_ROLLBACK_PAGES),
  });
  const outerBreak = derivePageDemandBreakdown({
    requested: outerReq,
    hit: outerHit,
    allocated: outerAlloc,
    redraw: outerRedraw,
    missing: outerMiss,
    explicitShortage: counterWord(words, VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES),
    explicitWinRollback: counterWord(words, VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES),
    explicitIdxRollback: counterWord(words, VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES),
  });
  return {
    frameIndex,
    projectionGeneration,
    requestedPages,
    uniqueDemandPages: globalBreak.uniqueDemand,
    servedPages: globalBreak.served,
    poolShortagePages: globalBreak.poolShortage,
    windowOverflowRollbackPages: globalBreak.winRollback,
    indexOverflowRollbackPages: globalBreak.idxRollback,
    hitPages,
    allocatedPages,
    invalidatedRedrawPages,
    retainedUnrequestedPages: counterWord(words, VSM_COUNTER_RETAINED_UNREQUESTED_PAGES),
    evictedPages: counterWord(words, VSM_COUNTER_EVICTED_PAGES),
    missingPages,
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
    coarseSampledPixels: counterWord(words, VSM_COUNTER_COARSE_SAMPLED_PIXELS),
    unmappedPixels: fallbackMissing,
    outsideClipmapPixels: fallbackOutside,
    fallbackPixelsOutsideLayer: fallbackOutside,
    fallbackPixelsMissingPage: fallbackMissing,
    fallbackPixelRatioOutsideLayer: fallbackOutside * invPixels,
    fallbackPixelRatioMissingPage: fallbackMissing * invPixels,
    bidirectionalConsistencyErrors: counterWord(words, VSM_COUNTER_BIDIRECTIONAL_ERRORS),
    nearRequestedPages: counterWord(words, VSM_COUNTER_NEAR_REQUESTED_PAGES),
    middleRequestedPages: counterWord(words, VSM_COUNTER_MIDDLE_REQUESTED_PAGES),
    outerRequestedPages: counterWord(words, VSM_COUNTER_OUTER_REQUESTED_PAGES),
    nearHitPages: counterWord(words, VSM_COUNTER_NEAR_HIT_PAGES),
    middleHitPages: counterWord(words, VSM_COUNTER_MIDDLE_HIT_PAGES),
    outerHitPages: counterWord(words, VSM_COUNTER_OUTER_HIT_PAGES),
    nearAllocatedPages: counterWord(words, VSM_COUNTER_NEAR_ALLOCATED_PAGES),
    middleAllocatedPages: counterWord(words, VSM_COUNTER_MIDDLE_ALLOCATED_PAGES),
    outerAllocatedPages: counterWord(words, VSM_COUNTER_OUTER_ALLOCATED_PAGES),
    nearInvalidatedRedrawPages: counterWord(words, VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES),
    middleInvalidatedRedrawPages: counterWord(words, VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES),
    outerInvalidatedRedrawPages: counterWord(words, VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES),
    nearMissingPages: nearMiss,
    middleMissingPages: midMiss,
    outerMissingPages: outerMiss,
    nearPoolShortagePages: nearBreak.poolShortage,
    middlePoolShortagePages: midBreak.poolShortage,
    outerPoolShortagePages: outerBreak.poolShortage,
    nearWindowOverflowRollbackPages: nearBreak.winRollback,
    middleWindowOverflowRollbackPages: midBreak.winRollback,
    outerWindowOverflowRollbackPages: outerBreak.winRollback,
    nearIndexOverflowRollbackPages: nearBreak.idxRollback,
    middleIndexOverflowRollbackPages: midBreak.idxRollback,
    outerIndexOverflowRollbackPages: outerBreak.idxRollback,
    nearActiveWindowCount: counterWord(words, VSM_COUNTER_NEAR_ACTIVE_WINDOWS),
    middleActiveWindowCount: counterWord(words, VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS),
    outerActiveWindowCount: counterWord(words, VSM_COUNTER_OUTER_ACTIVE_WINDOWS),
    nearOverflowWindows: counterWord(words, VSM_COUNTER_NEAR_OVERFLOW_WINDOWS),
    middleOverflowWindows: counterWord(words, VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS),
    outerOverflowWindows: counterWord(words, VSM_COUNTER_OUTER_OVERFLOW_WINDOWS),
    wantedNearPixels: counterWord(words, VSM_COUNTER_WANTED_NEAR_PIXELS),
    wantedMiddlePixels: counterWord(words, VSM_COUNTER_WANTED_MIDDLE_PIXELS),
    wantedOuterPixels: counterWord(words, VSM_COUNTER_WANTED_OUTER_PIXELS),
    sampledNearPixels: counterWord(words, VSM_COUNTER_SAMPLED_NEAR_PIXELS),
    sampledMiddlePixels: counterWord(words, VSM_COUNTER_SAMPLED_MIDDLE_PIXELS),
    sampledOuterPixels: counterWord(words, VSM_COUNTER_SAMPLED_OUTER_PIXELS),
    exactWantedPixels: counterWord(words, VSM_COUNTER_REASON_EXACT_WANTED_PIXELS),
    crossLevelOutOfBoundsPixels: counterWord(words, VSM_COUNTER_REASON_OUT_OF_BOUNDS_PIXELS),
    crossLevelCenterMissingPixels: counterWord(words, VSM_COUNTER_REASON_CENTER_MISSING_PIXELS),
    crossLevelNeighborIncompletePixels: counterWord(
      words,
      VSM_COUNTER_REASON_NEIGHBOR_INCOMPLETE_PIXELS,
    ),
    nearToMiddlePixels: counterWord(words, VSM_COUNTER_TRANSITION_NEAR_TO_MIDDLE_PIXELS),
    nearToOuterPixels: counterWord(words, VSM_COUNTER_TRANSITION_NEAR_TO_OUTER_PIXELS),
    middleToOuterPixels: counterWord(words, VSM_COUNTER_TRANSITION_MIDDLE_TO_OUTER_PIXELS),
    actualDepthRasterDraws: actualDraws,
  };
}

export interface VirtualShadowMapProjectedPixelMeta {
  readonly isReceiver: boolean;
  readonly resolved: boolean;
  readonly visibility: number;
  readonly contactShadow: number;
  readonly wantedLevel: VirtualShadowMapLevelId | null;
  readonly sampledLevel: VirtualShadowMapLevelId | null;
  readonly crossLevelReason: VirtualShadowMapCrossLevelReason | null;
  readonly centerCacheHit: boolean;
}

const LEVEL_BY_CODE: readonly [
  VirtualShadowMapLevelId,
  VirtualShadowMapLevelId,
  VirtualShadowMapLevelId,
] = ['near', 'middle', 'outer'];

function levelToCode(level: VirtualShadowMapLevelId): number {
  if (level === 'near') return 0;
  if (level === 'middle') return 1;
  return 2;
}

function codeToLevel(code: number): VirtualShadowMapLevelId {
  return LEVEL_BY_CODE[code] ?? 'outer';
}

function reasonToCode(reason: VirtualShadowMapCrossLevelReason): number {
  if (reason === 'exact-wanted') return 0;
  if (reason === 'out-of-bounds' || reason === 'outside-clipmap') return 1;
  if (reason === 'center-page-missing') return 2;
  if (reason === 'filter-neighbor-incomplete') return 3;
  return 2;
}

export function encodeVirtualShadowMapProjectedAlphaByte(input: {
  readonly isReceiver: boolean;
  readonly resolved: boolean;
  readonly wantedLevel?: VirtualShadowMapLevelId | undefined;
  readonly sampledLevel?: VirtualShadowMapLevelId | null | undefined;
  readonly crossLevelReason?: VirtualShadowMapCrossLevelReason | undefined;
  readonly centerCacheHit?: boolean | undefined;
}): number {
  if (!input.isReceiver) return 1;
  const wanted = levelToCode(input.wantedLevel ?? 'near') & 0x3;
  const reason = reasonToCode(input.crossLevelReason ?? 'exact-wanted') & 0x3;
  if (!input.resolved || !input.sampledLevel) {
    return (0x40 | wanted | (reason << 4)) >>> 0;
  }
  const sampled = levelToCode(input.sampledLevel) & 0x3;
  const hitBit = input.centerCacheHit ? 0x40 : 0;
  return (0x80 | hitBit | wanted | (sampled << 2) | (reason << 4)) >>> 0;
}

export function decodeVirtualShadowMapProjectedPixel(
  rByte: number,
  gByte: number,
  bByte: number,
  aByte: number,
): VirtualShadowMapProjectedPixelMeta {
  const contactShadow = Math.max(0, Math.min(255, rByte)) / 255;
  const visibility =
    ((Math.max(0, Math.min(255, gByte)) << 8) | Math.max(0, Math.min(255, bByte))) / 65535;
  const meta = aByte & 0xff;
  if ((meta & 0xc0) === 0) {
    return {
      isReceiver: false,
      resolved: false,
      visibility: 1,
      contactShadow,
      wantedLevel: null,
      sampledLevel: null,
      crossLevelReason: null,
      centerCacheHit: false,
    };
  }
  const wantedLevel = codeToLevel(meta & 0x3);
  const reasonBits = (meta >>> 4) & 0x3;
  if ((meta & 0x80) === 0) {
    return {
      isReceiver: true,
      resolved: false,
      visibility,
      contactShadow,
      wantedLevel,
      sampledLevel: null,
      crossLevelReason: reasonBits === 1 ? 'outside-clipmap' : 'unmapped',
      centerCacheHit: false,
    };
  }
  const sampledLevel = codeToLevel((meta >>> 2) & 0x3);
  const resolvedReasons: readonly VirtualShadowMapCrossLevelReason[] = [
    'exact-wanted',
    'out-of-bounds',
    'center-page-missing',
    'filter-neighbor-incomplete',
  ];
  return {
    isReceiver: true,
    resolved: true,
    visibility,
    contactShadow,
    wantedLevel,
    sampledLevel,
    crossLevelReason: resolvedReasons[reasonBits] ?? 'exact-wanted',
    centerCacheHit: (meta & 0x40) !== 0,
  };
}

function scanSlotOwnershipMeta(
  slotMetaWords: Uint32Array,
  pageTableWords: Uint32Array,
  maxSlots: number,
  tableEntries: number,
  projectionGeneration: number,
): {
  readonly occupiedSlots: number;
  readonly currentGenerationOccupiedSlots: number;
  readonly staleGenerationOccupiedSlots: number;
  readonly dirtyOccupiedSlots: number;
  readonly slotErrors: number;
} {
  const claimed = new Uint8Array(tableEntries);
  let occupiedSlots = 0;
  let currentGenerationOccupiedSlots = 0;
  let staleGenerationOccupiedSlots = 0;
  let dirtyOccupiedSlots = 0;
  let slotErrors = 0;
  for (let s = 0; s < maxSlots; s++) {
    const base = s * 4;
    const flags = slotMetaWords[base] ?? 0;
    if ((flags & VSM_SLOT_FLAG_OCCUPIED) === 0) continue;
    occupiedSlots += 1;
    if ((flags & VSM_SLOT_FLAG_DIRTY) !== 0) dirtyOccupiedSlots += 1;
    const gen = slotMetaWords[base + 3] ?? 0;
    if (gen === projectionGeneration) {
      currentGenerationOccupiedSlots += 1;
    } else {
      staleGenerationOccupiedSlots += 1;
      slotErrors += 1;
    }
    const packed = slotMetaWords[base + 1] ?? 0;
    const px = packed & 0xffff;
    const py = (packed >>> 16) & 0xffff;
    const pIdx = py * VSM_PAGE_TABLE_DIM + px;
    const inRange = px < VSM_PAGE_TABLE_DIM && pIdx < tableEntries;
    if (!inRange || claimed[pIdx] !== 0) {
      slotErrors += 1;
      continue;
    }
    claimed[pIdx] = 1;
    const entry = pageTableWords[pIdx] ?? 0;
    if (entry !== 0 && entry !== s + 1) slotErrors += 1;
  }
  return {
    occupiedSlots,
    currentGenerationOccupiedSlots,
    staleGenerationOccupiedSlots,
    dirtyOccupiedSlots,
    slotErrors,
  };
}

function isMappedSlotConsistent(
  slotMetaWords: Uint32Array,
  slotIdx: number,
  maxSlots: number,
  pageIdx: number,
): { readonly validOwner: boolean; readonly slotGeneration: number } {
  if (slotIdx < 0 || slotIdx >= maxSlots) {
    return { validOwner: false, slotGeneration: 0 };
  }
  const base = slotIdx * 4;
  const flags = slotMetaWords[base] ?? 0;
  const packed = slotMetaWords[base + 1] ?? 0;
  const slotGen = slotMetaWords[base + 3] ?? 0;
  const px = packed & 0xffff;
  const py = (packed >>> 16) & 0xffff;
  const validOwner =
    (flags & VSM_SLOT_FLAG_OCCUPIED) !== 0 && py * VSM_PAGE_TABLE_DIM + px === pageIdx;
  return { validOwner, slotGeneration: slotGen };
}

export function decodeVirtualShadowMapOwnership(input: {
  readonly pageTableWords: Uint32Array;
  readonly pageFlagsWords: Uint32Array;
  readonly slotMetaWords: Uint32Array;
  readonly maxPhysicalPages: number;
  readonly frameIndex: number;
  readonly committedSubmissionSerial: number;
  readonly projectionGeneration: number;
  readonly clipmapLevels?: VirtualShadowMapClipmapLevelCount | undefined;
}): VirtualShadowMapOwnershipSnapshot {
  const inferredLevels: VirtualShadowMapClipmapLevelCount =
    input.clipmapLevels ?? (input.pageTableWords.length > VSM_TABLE_ENTRIES ? 3 : 2);
  const tableEntries = computeVsmTableEntries(inferredLevels);
  const outerOffset = computeVsmFineLevelCount(inferredLevels) * VSM_PAGE_TABLE_COUNT;
  const maxSlots = Math.max(
    0,
    Math.min(input.maxPhysicalPages, Math.floor(input.slotMetaWords.length / 4)),
  );
  const slotScan = scanSlotOwnershipMeta(
    input.slotMetaWords,
    input.pageTableWords,
    maxSlots,
    tableEntries,
    input.projectionGeneration,
  );
  let mappedTableEntries = 0;
  let mappedNearPages = 0;
  let mappedMiddlePages = 0;
  let mappedOuterPages = 0;
  let writablePages = 0;
  let cacheHitPages = 0;
  let staleProjectionMappedPages = 0;
  let oldProjectionValidHits = 0;
  let tableErrors = 0;
  const entryCount = Math.min(tableEntries, input.pageTableWords.length);
  for (let p = 0; p < entryCount; p++) {
    const pFlags = input.pageFlagsWords[p] ?? 0;
    const isHit = (pFlags & VSM_PAGE_FLAG_CACHE_HIT) !== 0;
    const isWritable = (pFlags & VSM_PAGE_FLAG_WRITABLE) !== 0;
    if (isHit) cacheHitPages += 1;
    if (isWritable) writablePages += 1;
    const entry = input.pageTableWords[p] ?? 0;
    if (entry === 0) {
      if (isHit || isWritable) tableErrors += 1;
      continue;
    }
    mappedTableEntries += 1;
    if (p < VSM_PAGE_TABLE_COUNT) mappedNearPages += 1;
    else if (p < outerOffset) mappedMiddlePages += 1;
    else mappedOuterPages += 1;
    const check = isMappedSlotConsistent(input.slotMetaWords, entry - 1, maxSlots, p);
    if (!check.validOwner) {
      tableErrors += 1;
    } else if (check.slotGeneration !== input.projectionGeneration) {
      staleProjectionMappedPages += 1;
      if (isHit) oldProjectionValidHits += 1;
      tableErrors += 1;
    }
  }
  return {
    frameIndex: input.frameIndex,
    committedSubmissionSerial: input.committedSubmissionSerial,
    projectionGeneration: input.projectionGeneration,
    clipmapLevels: inferredLevels,
    maxPhysicalPages: maxSlots,
    occupiedSlots: slotScan.occupiedSlots,
    currentGenerationOccupiedSlots: slotScan.currentGenerationOccupiedSlots,
    staleGenerationOccupiedSlots: slotScan.staleGenerationOccupiedSlots,
    dirtyOccupiedSlots: slotScan.dirtyOccupiedSlots,
    mappedTableEntries,
    mappedFinePages: mappedNearPages + mappedMiddlePages,
    mappedNearPages,
    mappedMiddlePages,
    mappedOuterPages,
    writablePages,
    cacheHitPages,
    staleProjectionMappedPages,
    oldProjectionValidHits,
    bidirectionalOwnershipErrors: slotScan.slotErrors + tableErrors,
  };
}
