// WGSL compute kernels and uniform packers for multi-level Virtual Shadow Map page lifecycle
// (every stage strictly `<= 8` storage buffers per shader stage for baseline WebGPU limits):
// 1. Reset & per-level Old+New AABB invalidation (`cs_vsm_reset_pages`, `cs_vsm_apply_invalidations`, `cs_vsm_shift_slots`)
// 2. Receiver distance level selection & page marking (`cs_vsm_mark_pages`)
// 3. GPU page allocation (`outer -> near primary -> middle primary -> near neighbor -> middle neighbor`),
//    direct uncached pairing, reuse & LRU eviction (`cs_vsm_classify_resident`, `cs_vsm_pair_missing`, `cs_vsm_finalize_windows`)
// 4. Indirect dirty-only physical slot clear (`cs_vsm_clear_dirty_slots`)
// 5. Regular caster & Cluster LOD dirty-page window culling with per-level writable page rect bounds
//    (`cs_vsm_cull_regular_casters`, `cs_vsm_init_cluster_windows`, `cs_vsm_count_clusters_window`,
//    `cs_vsm_reserve_clusters_window`, `cs_vsm_cull_clusters_window`, `cs_vsm_finish_clusters_window`)

import { STANDARD_GBUFFER_WGSL } from '../../kernel/shader-deps.js';
import type { KernelBindGroupLayoutEntry } from '../kernel-interfaces.js';
import { KERNEL_STANDARD_VIEW_UNIFORM, KERNEL_VIEW_FLAG_IS_ORTHO } from '../shared-shaders.js';
import type { VsmPageRect } from './vsm-math.js';
import {
  computeVsmFineLevelCount,
  computeVsmOuterPageRow,
  computeVsmTableEntries,
  type VirtualShadowMapClipmapLevelCount,
  type VirtualShadowMapDistanceMetric,
  VSM_CLUSTER_PAIR_FAILURE,
  VSM_COARSE_DIM,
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
  VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES,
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
  VSM_COUNTER_POOL_SHORTAGE_PAGES,
  VSM_COUNTER_REGULAR_ACTUAL_DRAWS,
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
  VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES,
  VSM_COUNTERS_WORDS,
  VSM_FRAME_FLAG_ATTRIBUTION_STATS,
  VSM_FRAME_FLAG_DIRTY_MIDDLE,
  VSM_FRAME_FLAG_DIRTY_NEAR,
  VSM_FRAME_FLAG_DIRTY_OUTER,
  VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE,
  VSM_FRAME_FLAG_RESET_MIDDLE_ONLY,
  VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE,
  VSM_HARD_MAX_PHYSICAL_PAGES,
  VSM_INVALID_RECT_STATIC_BIT,
  VSM_INVALIDATION_LEVEL_DIRTY,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_INVALIDATED,
  VSM_PAGE_FLAG_INVALIDATED_STATIC,
  VSM_PAGE_FLAG_OVERFLOW_MISSING,
  VSM_PAGE_FLAG_REQ_ANY,
  VSM_PAGE_FLAG_REQ_NEIGHBOR,
  VSM_PAGE_FLAG_REQ_PRIMARY,
  VSM_PAGE_FLAG_STATIC_WRITABLE,
  VSM_PAGE_FLAG_WRITABLE,
  VSM_PAGE_REASON_SHIFT,
  VSM_PAGE_SIZE,
  VSM_PAGE_TABLE_COUNT,
  VSM_PAGE_TABLE_DIM,
  VSM_PAGE_WORDS,
  VSM_REFERENCED_VERTICES,
  VSM_SLOT_FLAG_DIRTY,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_SLOT_FLAG_STATIC_DIRTY,
  VSM_WINDOW_LEVEL_TRAILER_COUNT,
  VSM_WINDOW_PAGES,
} from './vsm-types.js';

const GPU_STAGE_COMPUTE = 0x4;

let cachedDeferredGbufferDecodeWgsl: string | undefined;
function deferredGbufferDecodeWgsl(): string {
  cachedDeferredGbufferDecodeWgsl ??= STANDARD_GBUFFER_WGSL.replace(
    /^\s*#define_import_path\s+[^\n]*\n?/,
    '',
  );
  return cachedDeferredGbufferDecodeWgsl;
}

/** `VsmFrameUniform` byte size (`112` words = `448` bytes: 96 core + 8 SMRT + 8 page-origin words). */
export const VSM_FRAME_UNIFORM_BYTES = 448;
/** 48-byte per-regular-caster descriptor (`12` words: `boundsMin`, `boundsMax`, `drawArgs`). */
export const VSM_REGULAR_CASTER_STRIDE_BYTES = 48;
/** 32-byte per-window descriptor (`8` words). */
export const VSM_WINDOW_STRIDE_BYTES = 32;
/** 32-byte per-cluster-batch window culling uniform (`8` words). */
export const VSM_CLUSTER_CULL_UNIFORM_BYTES = 32;

/** Computes `u32` word count of packed `s_work_lists` (`empty | dirty | missing`). */
export function computeVsmWorkListsWords(
  maxPhysicalPages: number,
  clipmapLevels: VirtualShadowMapClipmapLevelCount = 2,
): number {
  return (
    Math.max(1, maxPhysicalPages) * 2 +
    computeVsmFineLevelCount(clipmapLevels) * VSM_PAGE_TABLE_COUNT +
    VSM_COARSE_DIM ** 2
  );
}

export interface VsmFrameUniformInput {
  readonly coarse: import('./vsm-math.js').VsmProjectionResult;
  readonly lightVp: Float32Array;
  readonly worldPerTexel: number;
  readonly depthSpan: number;
  readonly constantBias: boolean;
  readonly lightDir: readonly [number, number, number];
  readonly depthBias: number;
  readonly normalBias: number;
  readonly filterMarginTexels: number;
  readonly maxPhysicalPages: number;
  readonly maxRasterWindows: number;
  readonly frameIndex: number;
  readonly projectionGeneration: number;
  readonly deltaPageX: number;
  readonly deltaPageY: number;
  readonly projectionReset: boolean;
  readonly fullInvalidationReasonCode: number;
  readonly invalidRectCount: number;
  readonly regularCasterCount: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly debugModeCode: number;
  readonly hasContactShadow: boolean;
  readonly filterProfile: number;
  readonly frameModeFlags?: number | undefined;
  readonly nearMaxDistance?: number | undefined;
  readonly middleMaxDistance?: number | undefined;
  readonly effectiveLodBias?: number | undefined;
  readonly selectionOrigin?: readonly [number, number, number] | undefined;
  readonly distanceMetric?: VirtualShadowMapDistanceMetric | undefined;
  readonly clipToNearLightVp?: boolean | undefined;
  readonly feedbackEnabled?: boolean | undefined;
  readonly smrtEnabled?: boolean | undefined;
  readonly smrtSinHalfAngle?: number | undefined;
  readonly smrtRayLengthScale?: number | undefined;
  readonly smrtExtrapolateMaxSlope?: number | undefined;
  readonly smrtTexelDitherScale?: number | undefined;
  readonly smrtRayCount?: number | undefined;
  readonly smrtSamplesPerRay?: number | undefined;
}

function packVsmMiddleAndSelectionUniform(
  input: VsmFrameUniformInput,
  f32: Float32Array,
  u32: Uint32Array,
  i32: Int32Array,
): void {
  const clipmapLevels: VirtualShadowMapClipmapLevelCount = input.coarse.clipmapLevels === 3 ? 3 : 2;
  const outerRow = input.coarse.outerPageRow ?? computeVsmOuterPageRow(clipmapLevels);
  const tableEntries = input.coarse.tableEntries ?? computeVsmTableEntries(clipmapLevels);
  const midVp = input.coarse.middleLightVp ?? input.lightVp;
  for (let i = 0; i < 16; i++) f32[64 + i] = midVp[i] ?? 0;

  i32[80] = clipmapLevels === 3 ? 1 : 0;
  i32[81] = (input.coarse.middleDeltaPageX ?? 0) | 0;
  i32[82] = (input.coarse.middleDeltaPageY ?? 0) | 0;
  i32[83] = outerRow | 0;

  f32[84] = input.coarse.middleWorldPerTexel ?? input.worldPerTexel;
  f32[85] = input.nearMaxDistance ?? 1e9;
  f32[86] = input.middleMaxDistance ?? 1e9;
  f32[87] = input.effectiveLodBias ?? 0.0;

  const orig = input.selectionOrigin ?? input.coarse.clipmapOrigin ?? [0, 0, 0];
  f32[88] = orig[0];
  f32[89] = orig[1];
  f32[90] = orig[2];
  f32[91] =
    input.clipToNearLightVp === true
      ? 2.0
      : input.distanceMetric === 'light-xy-chebyshev'
        ? 1.0
        : 0.0;

  u32[92] = tableEntries >>> 0;
  u32[93] = clipmapLevels >>> 0;
  u32[94] = outerRow >>> 0;
  u32[95] = input.feedbackEnabled ? 1 : 0;
}

function packVsmSmrtAndPageOrigins(
  input: VsmFrameUniformInput,
  f32: Float32Array,
  u32: Uint32Array,
  i32: Int32Array,
): void {
  // SMRT parameters (words 96..103): zero-overhead when smrtEnabled !== true.
  f32[96] = input.smrtSinHalfAngle ?? 0;
  f32[97] = input.smrtRayLengthScale ?? 1.5;
  f32[98] = input.smrtExtrapolateMaxSlope ?? 5.0;
  f32[99] = input.smrtTexelDitherScale ?? 2.0;
  u32[100] = (input.smrtRayCount ?? 7) >>> 0;
  u32[101] = (input.smrtSamplesPerRay ?? 8) >>> 0;
  u32[102] = (input.frameIndex & 63) >>> 0;
  u32[103] = input.smrtEnabled === true ? 1 : 0;
  // Scroll-invariant integer per-level page origins `(minPageX, maxPageY)` (words 104..111).
  const c = input.coarse;
  i32[104] = (c.minPageX ?? 0) | 0;
  i32[105] = (c.maxPageY ?? 0) | 0;
  i32[106] = (c.middleMinPageX ?? c.minPageX ?? 0) | 0;
  i32[107] = (c.middleMaxPageY ?? c.maxPageY ?? 0) | 0;
  i32[108] = (c.coarseMinPageX ?? 0) | 0;
  i32[109] = (c.coarseMaxPageY ?? 0) | 0;
  i32[110] = 0;
  i32[111] = 0;
}

export function packVsmFrameUniform(input: VsmFrameUniformInput, out?: Uint8Array): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= VSM_FRAME_UNIFORM_BYTES
      ? out
      : new Uint8Array(VSM_FRAME_UNIFORM_BYTES);
  bytes.fill(0, 0, VSM_FRAME_UNIFORM_BYTES);
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, 112);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 112);
  const i32 = new Int32Array(bytes.buffer, bytes.byteOffset, 112);

  for (let i = 0; i < 16; i++) f32[i] = input.lightVp[i] ?? 0;
  f32[16] = input.worldPerTexel;
  f32[17] = input.depthSpan;
  f32[18] = input.coarse.coarseWorldPerTexel;
  f32[19] = input.constantBias ? 1.0 : 0.0;
  f32[20] = input.lightDir[0];
  f32[21] = input.lightDir[1];
  f32[22] = input.lightDir[2];
  f32[23] = input.normalBias;
  f32[24] = input.depthBias;
  f32[25] = input.normalBias;
  f32[26] = input.filterMarginTexels;

  u32[28] = Math.max(1, input.maxPhysicalPages | 0) >>> 0;
  u32[29] = Math.max(1, input.maxRasterWindows | 0) >>> 0;
  u32[30] = (input.frameIndex | 0) >>> 0;
  u32[31] = (input.projectionGeneration | 0) >>> 0;

  i32[32] = input.deltaPageX | 0;
  i32[33] = input.deltaPageY | 0;
  i32[34] = input.projectionReset ? 1 : 0;
  i32[35] = input.fullInvalidationReasonCode | 0;

  u32[36] = Math.min(VSM_MAX_INVALID_RECTS, Math.max(0, input.invalidRectCount | 0)) >>> 0;
  u32[37] = Math.max(0, input.regularCasterCount | 0) >>> 0;
  u32[38] = Math.max(1, input.viewWidth | 0) >>> 0;
  u32[39] = Math.max(1, input.viewHeight | 0) >>> 0;

  u32[40] = (input.debugModeCode | 0) >>> 0;
  u32[41] = input.hasContactShadow ? 1 : 0;
  u32[42] = (input.filterProfile | 0) >>> 0;
  u32[43] = input.constantBias ? 1 : 0;

  i32[44] = input.coarse.coarseSide;
  i32[45] = input.coarse.coarseDeltaX;
  i32[46] = input.coarse.coarseDeltaY;
  i32[47] = (input.frameModeFlags ?? 0) | 0;
  f32.set(input.coarse.coarseLightVp, 48);

  packVsmMiddleAndSelectionUniform(input, f32, u32, i32);
  packVsmSmrtAndPageOrigins(input, f32, u32, i32);
  return bytes;
}

export function packVsmInvalidRects(rects: readonly VsmPageRect[], out?: Uint8Array): Uint8Array {
  const capBytes = VSM_MAX_INVALID_RECTS * 16;
  const bytes = out !== undefined && out.byteLength >= capBytes ? out : new Uint8Array(capBytes);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, VSM_MAX_INVALID_RECTS * 4);
  u32.fill(0);
  const count = Math.min(VSM_MAX_INVALID_RECTS, rects.length);
  for (let i = 0; i < count; i++) {
    const r = rects[i] as VsmPageRect;
    const base = i * 4;
    const staticBit = r.isStatic === false ? 0 : VSM_INVALID_RECT_STATIC_BIT;
    u32[base] = ((r.minPageX & 0x7fff_ffff) | staticBit) >>> 0;
    u32[base + 1] = r.minPageY >>> 0;
    u32[base + 2] = r.maxPageX >>> 0;
    u32[base + 3] = r.maxPageY >>> 0;
  }
  return bytes;
}

export interface VsmClusterWindowCullUniformInput {
  readonly batchSize: number;
  readonly groupCount: number;
  readonly clusterCount: number;
  readonly references?: boolean;
  readonly windowIndexCapacityU32: number;
  readonly maxRasterWindows: number;
  readonly baseDrawOffsetU32: number;
  /** Semantic level index: `0 = near`, `1 = middle`, `2 = outer`. */
  readonly levelIndex?: 0 | 1 | 2 | undefined;
  /** True when every instance in this cluster batch is static (skips dynamic-only dirty pages). */
  readonly isStaticBatch?: boolean | undefined;
  /** Legacy 2-level boolean alias (`true -> 2`, `false -> 0`). */
  readonly coarse?: boolean | undefined;
}

export function packVsmClusterWindowCullUniform(
  input: VsmClusterWindowCullUniformInput,
  out?: Uint8Array,
): Uint8Array {
  const bytes =
    out !== undefined && out.byteLength >= VSM_CLUSTER_CULL_UNIFORM_BYTES
      ? out
      : new Uint8Array(VSM_CLUSTER_CULL_UNIFORM_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, 8);
  const levelIndex = input.levelIndex ?? (input.coarse ? 2 : 0);
  u32[0] = (input.batchSize | 0) >>> 0;
  u32[1] = (input.groupCount | 0) >>> 0;
  u32[2] = (input.clusterCount | 0) >>> 0;
  u32[3] = input.references ? 1 : 0;
  u32[4] = (input.windowIndexCapacityU32 | 0) >>> 0;
  u32[5] = (input.maxRasterWindows | 0) >>> 0;
  u32[6] = (input.baseDrawOffsetU32 | 0) >>> 0;
  u32[7] = ((levelIndex & 0xff) | (input.isStaticBatch === true ? 0x100 : 0)) >>> 0;
  return bytes;
}

export const WGSL_VSM_COMMON_STRUCTS = /* wgsl */ `
struct VsmFrameUniform {
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  depth_bias_params: vec4<f32>,
  grid_meta: vec4<u32>,
  delta_and_reset: vec4<i32>,
  counts_meta: vec4<u32>,
  debug_meta: vec4<u32>,
  coarse_meta: vec4<i32>,
  coarse_vp: mat4x4<f32>,
  middle_vp: mat4x4<f32>,
  middle_meta: vec4<i32>,
  level_scale_meta: vec4<f32>,
  selection_origin: vec4<f32>,
  table_meta: vec4<u32>,
  smrt_params: vec4<f32>,
  smrt_meta: vec4<u32>,
  page_origin_near_mid: vec4<i32>,
  page_origin_outer: vec4<i32>,
}

struct VsmSlotMeta {
  stateFlags: u32,
  packedPageXY: u32,
  lastRequestedFrame: u32,
  allocGeneration: u32,
}

struct VsmRasterWindow {
  originPageX: u32,
  originPageY: u32,
  minWritablePageX: u32,
  minWritablePageY: u32,
  maxWritablePageX: u32,
  maxWritablePageY: u32,
  isActive: u32,
  pad0: u32,
}

fn vsmPackPageXY(px: u32, py: u32) -> u32 {
  return (px & 0xffffu) | ((py & 0xffffu) << 16u);
}

fn vsmUnpackPageXY(packed: u32) -> vec2<u32> {
  return vec2<u32>(packed & 0xffffu, (packed >> 16u) & 0xffffu);
}

fn vsmRowLevelIndexFromUniform(page_y: u32, has_middle: bool, outer_row: u32) -> u32 {
  if (page_y < 128u) {
    return 0u;
  }
  if (has_middle && page_y < outer_row) {
    return 1u;
  }
  return 2u;
}
`;

export const WGSL_VSM_LEVEL_HELPERS = /* wgsl */ `
fn vsmHasMiddleLevel() -> bool {
  return u_vsm.middle_meta.x != 0;
}

fn vsmOuterPageRow() -> u32 {
  return max(128u, u_vsm.table_meta.z);
}

fn vsmRowLevelIndex(page_y: u32) -> u32 {
  return vsmRowLevelIndexFromUniform(page_y, vsmHasMiddleLevel(), vsmOuterPageRow());
}

fn vsmLevelMatrix(level_idx: u32) -> mat4x4<f32> {
  if (level_idx == 0u) {
    return u_vsm.light_vp;
  }
  if (level_idx == 1u) {
    return u_vsm.middle_vp;
  }
  return u_vsm.coarse_vp;
}

fn vsmLevelSidePages(level_idx: u32) -> i32 {
  return select(128, u_vsm.coarse_meta.x, level_idx == 2u);
}

fn vsmLevelRowOffset(level_idx: u32) -> u32 {
  if (level_idx == 0u) {
    return 0u;
  }
  if (level_idx == 1u) {
    return 128u;
  }
  return vsmOuterPageRow();
}

fn vsmLevelWorldPerTexel(level_idx: u32) -> f32 {
  if (level_idx == 0u) {
    return u_vsm.caster_meta.x;
  }
  if (level_idx == 1u) {
    return u_vsm.level_scale_meta.x;
  }
  return u_vsm.caster_meta.z;
}

struct VsmLevelProj {
  levelPage: vec2<f32>,
  uv: vec2<f32>,
  ndcZ: f32,
}

fn vsmLevelPageOrigin(level_idx: u32) -> vec2<i32> {
  if (level_idx == 0u) {
    return u_vsm.page_origin_near_mid.xy;
  }
  if (level_idx == 1u) {
    return u_vsm.page_origin_near_mid.zw;
  }
  return u_vsm.page_origin_outer.xy;
}

fn vsmProjectLevelScrollInvariant(level_idx: u32, world_pos: vec4<f32>) -> VsmLevelProj {
  let m = vsmLevelMatrix(level_idx);
  let side = vsmLevelSidePages(level_idx);
  if (level_idx == 2u && side < 4) {
    let clip = m * world_pos;
    let ndc = clip.xyz / max(abs(clip.w), 1e-6);
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    return VsmLevelProj(uv * f32(side), uv, ndc.z);
  }
  let inv_w = 1.0 / max(abs(world_pos.w), 1e-6);
  let wp = world_pos.xyz * inv_w;
  let rot_clip = m[0].xyz * wp.x + m[1].xyz * wp.y + m[2].xyz * wp.z;
  let half_side = f32(side) * 0.5;
  let rot_page = vec2<f32>(rot_clip.x * half_side, -rot_clip.y * half_side);
  let origin = vsmLevelPageOrigin(level_idx);
  let ndc_z = rot_clip.z + m[3].z;
  var level_page: vec2<f32>;
  if (all(abs(rot_page) < vec2<f32>(16777216.0))) {
    let i_page = vec2<i32>(floor(rot_page));
    let frac_page = rot_page - vec2<f32>(i_page);
    let rel_page = vec2<i32>(i_page.x - origin.x, i_page.y + origin.y);
    level_page = vec2<f32>(rel_page) + frac_page;
  } else {
    level_page = vec2<f32>(rot_page.x - f32(origin.x), rot_page.y + f32(origin.y));
  }
  return VsmLevelProj(level_page, level_page * (1.0 / f32(side)), ndc_z);
}

fn vsmSelectWantedLevel(world_pos: vec3<f32>) -> u32 {
  if (u_vsm.selection_origin.w > 1.5) {
    let sh_proj = vsmProjectLevelScrollInvariant(0u, vec4<f32>(world_pos, 1.0));
    let sh_uv = sh_proj.uv;
    let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) / 16384.0;
    if (
      sh_uv.x < margin_uv || sh_uv.x > 1.0 - margin_uv ||
      sh_uv.y < margin_uv || sh_uv.y > 1.0 - margin_uv ||
      sh_proj.ndcZ < 0.0 || sh_proj.ndcZ > 1.0
    ) {
      return select(2u, 1u, vsmHasMiddleLevel());
    }
  }
  let delta = world_pos - u_vsm.selection_origin.xyz;
  var dist = length(delta);
  if (u_vsm.selection_origin.w > 0.5) {
    let r0 = vec3<f32>(u_vsm.light_vp[0].x, u_vsm.light_vp[1].x, u_vsm.light_vp[2].x);
    let r1 = vec3<f32>(u_vsm.light_vp[0].y, u_vsm.light_vp[1].y, u_vsm.light_vp[2].y);
    let ax = r0 * inverseSqrt(max(dot(r0, r0), 1e-12));
    let ay = r1 * inverseSqrt(max(dot(r1, r1), 1e-12));
    dist = max(abs(dot(ax, delta)), abs(dot(ay, delta)));
  }
  if (dist <= u_vsm.level_scale_meta.y) {
    return 0u;
  }
  if (vsmHasMiddleLevel() && dist <= u_vsm.level_scale_meta.z) {
    return 1u;
  }
  return 2u;
}
`;

// 1 uniform + 6 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_PREPARE_INVALIDATE_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmPrepareAndInvalidateWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_invalid_rects: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(5) var<storage, read_write> s_counters: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> s_windows: array<VsmRasterWindow>;

${WGSL_VSM_LEVEL_HELPERS}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_reset_pages(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  if (idx < ${VSM_COUNTERS_WORDS}u && idx < arrayLength(&s_counters)) {
    atomicStore(&s_counters[idx], 0u);
  }

  let win_clear_cap = min(
    u_vsm.grid_meta.y + ${VSM_WINDOW_LEVEL_TRAILER_COUNT}u,
    arrayLength(&s_windows),
  );
  if (idx < win_clear_cap) {
    s_windows[idx] = VsmRasterWindow(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
  }
  let table_entries = min(max(18432u, u_vsm.table_meta.x), arrayLength(&s_page_table));
  if (idx >= table_entries || idx >= arrayLength(&s_page_flags)) {
    return;
  }
  s_page_table[idx] = 0u;
  let full_reason = u32(max(u_vsm.delta_and_reset.w, 0));
  let lvl = vsmRowLevelIndex(idx >> 7u);
  var level_dirty = false;
  if (lvl == 0u) {
    level_dirty = (mode_flags & ${VSM_FRAME_FLAG_DIRTY_NEAR}u) != 0u;
  } else if (lvl == 1u) {
    level_dirty = (mode_flags & (${VSM_FRAME_FLAG_DIRTY_MIDDLE}u | ${VSM_FRAME_FLAG_RESET_MIDDLE_ONLY}u)) != 0u;
  } else {
    level_dirty = (mode_flags & ${VSM_FRAME_FLAG_DIRTY_OUTER}u) != 0u;
  }
  var init_flags = 0u;
  if (full_reason != 0u) {
    init_flags = ${VSM_PAGE_FLAG_INVALIDATED | VSM_PAGE_FLAG_INVALIDATED_STATIC}u | ((full_reason & 0xfu) << ${VSM_PAGE_REASON_SHIFT}u);
  } else if (level_dirty) {
    init_flags = ${VSM_PAGE_FLAG_INVALIDATED | VSM_PAGE_FLAG_INVALIDATED_STATIC}u | (${VSM_INVALIDATION_LEVEL_DIRTY}u << ${VSM_PAGE_REASON_SHIFT}u);
  }
  atomicStore(&s_page_flags[idx], init_flags);
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_apply_invalidations(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = gid.x;
  let table_entries = min(max(18432u, u_vsm.table_meta.x), arrayLength(&s_page_flags));
  if (p >= table_entries) {
    return;
  }
  let rect_count = min(u_vsm.counts_meta.x, arrayLength(&s_invalid_rects));
  if (rect_count == 0u) {
    return;
  }
  let px = p & 127u;
  let py = p >> 7u;
  var add_flags = 0u;
  for (var i = 0u; i < rect_count; i = i + 1u) {
    let r = s_invalid_rects[i];
    let min_x = r.x & 0x7fffffffu;
    if (px >= min_x && px <= r.z && py >= r.y && py <= r.w) {
      add_flags = add_flags | ${VSM_PAGE_FLAG_INVALIDATED}u | (4u << ${VSM_PAGE_REASON_SHIFT}u);
      if ((r.x & ${VSM_INVALID_RECT_STATIC_BIT}u) != 0u) {
        add_flags = add_flags | ${VSM_PAGE_FLAG_INVALIDATED_STATIC}u;
        break;
      }
    }
  }
  if (add_flags != 0u) {
    atomicOr(&s_page_flags[p], add_flags);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_shift_slots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  if (slot >= max_slots) {
    return;
  }
  var slot_rec = s_slot_meta[slot];
  if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
    return;
  }
  let proj_gen = u_vsm.grid_meta.w;
  if (u_vsm.delta_and_reset.z != 0 || slot_rec.allocGeneration != proj_gen) {
    slot_rec.stateFlags = 0u;
    s_slot_meta[slot] = slot_rec;
    return;
  }
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let prev_xy = vsmUnpackPageXY(slot_rec.packedPageXY);
  let lvl = vsmRowLevelIndex(prev_xy.y);
  if (lvl == 1u && (mode_flags & ${VSM_FRAME_FLAG_RESET_MIDDLE_ONLY}u) != 0u) {
    slot_rec.stateFlags = 0u;
    s_slot_meta[slot] = slot_rec;
    return;
  }
  let row = i32(vsmLevelRowOffset(lvl));
  let side = vsmLevelSidePages(lvl);
  var shift = u_vsm.delta_and_reset.xy;
  if (lvl == 1u) {
    shift = u_vsm.middle_meta.yz;
  } else if (lvl == 2u) {
    shift = u_vsm.coarse_meta.yz;
  }
  let nx = i32(prev_xy.x) + shift.x;
  let ny = i32(prev_xy.y) + shift.y;
  if (nx < 0 || nx >= side || ny < row || ny >= row + side) {
    slot_rec.stateFlags = 0u;
    s_slot_meta[slot] = slot_rec;
    return;
  }
  let ux = u32(nx);
  let uy = u32(ny);
  slot_rec.packedPageXY = vsmPackPageXY(ux, uy);
  let p_idx = uy * ${VSM_PAGE_TABLE_DIM}u + ux;
  if (p_idx < arrayLength(&s_page_flags)) {
    let p_flags = atomicLoad(&s_page_flags[p_idx]);
    if ((p_flags & ${VSM_PAGE_FLAG_INVALIDATED}u) != 0u) {
      slot_rec.stateFlags = slot_rec.stateFlags | ${VSM_SLOT_FLAG_DIRTY}u;
    }
    if ((p_flags & ${VSM_PAGE_FLAG_INVALIDATED_STATIC}u) != 0u) {
      slot_rec.stateFlags = slot_rec.stateFlags | ${VSM_SLOT_FLAG_STATIC_DIRTY}u;
    }
  }
  s_slot_meta[slot] = slot_rec;
}
`;
}

// 2 uniform + 5 textures + 1 storage buffer (<= 8 baseline WebGPU limit)
export const VSM_MARK_PAGES_BGL: readonly KernelBindGroupLayoutEntry[] = [
  {
    binding: 0,
    visibility: GPU_STAGE_COMPUTE,
    buffer: { type: 'uniform' },
  },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  {
    binding: 2,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'depth', viewDimension: '2d' },
  },
  {
    binding: 3,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 4,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 5,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  {
    binding: 6,
    visibility: GPU_STAGE_COMPUTE,
    texture: { sampleType: 'uint', viewDimension: '2d' },
  },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

// Mark and sample must agree at silhouette edges and clipmap boundaries. Forward
// has depth here, but its optional GBuffer is written only after opaque shading.
const FORWARD_NORMAL_WGSL = /* wgsl */ `
fn vsmDepthEdge(px: vec2<i32>, axis: vec2<i32>, dims: vec2<i32>, depth: f32, center: vec3<f32>) -> vec3<f32> {
  let lo = max(px - axis, vec2<i32>(0));
  let hi = min(px + axis, dims - vec2<i32>(1));
  let dl = textureLoad(t_scene_depth, lo, 0);
  let dh = textureLoad(t_scene_depth, hi, 0);
  let use_hi = all(lo == px) || dl <= 0.0 ||
    (any(hi != px) && dh > 0.0 && abs(dh - depth) < abs(dl - depth));
  let d = select(dl, dh, use_hi);
  if (d <= 0.0) { return vec3<f32>(0.0); }
  let neighbor = vsmWorldPosition(select(lo, hi, use_hi), dims, d);
  return select(center - neighbor, neighbor - center, use_hi);
}
`;

const FORWARD_RECEIVER_WGSL = /* wgsl */ `
  if (depth <= 0.0) { return VsmReceiver(); }
  let dx = vsmDepthEdge(px, vec2<i32>(1, 0), dims, depth, world_pos);
  let dy = vsmDepthEdge(px, vec2<i32>(0, 1), dims, depth, world_pos);
  let face = cross(dy, dx);
  let length_sq = dot(face, face);
  let shadow_n = select(-u_vsm.light_dir_pad.xyz, face * inverseSqrt(max(length_sq, 1e-24)), length_sq > 1e-24);
  let projected_receiver = (u_view.view_flags.x & 2048u) != 0u && u_vsm.debug_meta.z == 6u;
`;

const DEFERRED_RECEIVER_WGSL = /* wgsl */ `
  let is_compact = (u_view.view_flags.x & 1024u) != 0u;
  let packed_normal = textureLoad(t_gbuf_normal, px, 0).rg;
  let b_word = textureLoad(t_gbuf_specular, px, 0).r;
  if (is_compact) {
    if (!compactGBufferLit(b_word)) {
      return vsmNonReceiver();
    }
  } else if (!standardGBufferValid(packed_normal) || fullGBufferSingleLayerWater(packed_normal)) {
    return vsmNonReceiver();
  }
  if (depth <= 0.0) { return VsmReceiver(); }
  var recv_shadow = true;
  var n: vec3<f32>;
  var geom_n: vec3<f32>;
  var transmits = false;
  if (is_compact) {
    let a_word = packed_normal.x;
    n = decodeStandardGBufferNormal(vec2<u32>(a_word, 0u)).xyz;
    geom_n = n;
    let obj_flags = (a_word >> 30u) & 3u;
    recv_shadow = (obj_flags & 1u) != 0u;
    let compact_shading_model = (b_word >> 24u) & 15u;
    transmits = compact_shading_model == COMPACT_TWO_SIDED_FOLIAGE;
  } else {
    n = decodeStandardGBufferNormal(packed_normal).xyz;
    let ctx = textureLoad(t_gbuf_context, px, 0).r;
    recv_shadow = (ctx & STANDARD_GBUFFER_NO_RECEIVE_BIT) == 0u;
    let recv_raw = textureLoad(t_gbuf_receiver, px, 0).rg;
    geom_n = decodeStandardReceiverNormal(recv_raw.x);
    transmits = (packed_normal.y & STANDARD_GBUFFER_SUBSURFACE_BIT) != 0u;
  }
  if (!recv_shadow) {
    return vsmNonReceiver();
  }

  let l_dir = -u_vsm.light_dir_pad.xyz;
  let dir_recv_n = select(geom_n, -geom_n, transmits && dot(geom_n, l_dir) < 0.0);
  let surf_n = select(n, -n, transmits && dot(n, l_dir) < 0.0);
  let projected_receiver = (u_view.view_flags.x & 2048u) != 0u && u_vsm.debug_meta.z == 6u;
  let shadow_n = select(dir_recv_n, surf_n, projected_receiver);
`;

// Continuous receiver normal-bias scale (`0.5 / 1000` of view frustum half-width) and `0.2 mm` floor in meters.
const VSM_DEFAULT_NORMAL_BIAS_SCALE = 0.0005;
const VSM_DEFAULT_NORMAL_BIAS_MIN_METERS = 0.0002;

export function buildVsmReceiverWgsl(forward: boolean): string {
  return /* wgsl */ `
${
  forward
    ? FORWARD_NORMAL_WGSL
    : deferredGbufferDecodeWgsl() +
      `
@group(0) @binding(3) var t_gbuf_normal: texture_2d<u32>;
@group(0) @binding(4) var t_gbuf_specular: texture_2d<u32>;
@group(0) @binding(5) var t_gbuf_context: texture_2d<u32>;
@group(0) @binding(6) var t_gbuf_receiver: texture_2d<u32>;
`
}
struct VsmReceiver {
  position: vec4<f32>,
  normal: vec3<f32>,
  projected: bool,
  valid: bool,
  nonReceiverMeta: u32,
}

fn vsmNonReceiver() -> VsmReceiver {
  var sample_data: VsmReceiver;
  sample_data.nonReceiverMeta = 1u;
  return sample_data;
}

fn vsmWorldPosition(px: vec2<i32>, dims: vec2<i32>, depth: f32) -> vec3<f32> {
  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / vec2<f32>(dims);
  let h = u_view.inv_view_proj * vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  return h.xyz / max(abs(h.w), 1e-6) * select(-1.0, 1.0, h.w >= 0.0);
}

// Continuous receiver normal bias (view-distance / frustum scaled):
// max(0.02 cm, (0.5 / 1000) * DistanceToCamera / CotanHalfFOV.x), converted to meters.
// Perspective views approximate |P[0][0]| via VP row-0 length; orthographic views use this
// engine's half-view-width convention (1 / |P[0][0]|). There is no hard upper cap, so thin-occluder retention
// holds while (auto_bias + depth_bias_world) stays below the occluder thickness for the
// active FOV and distance. Automatic bias applies only to light-facing receivers
// (dot(N, L) > 1e-3) in 'receiverPlane' mode so perpendicular/back-facing thin walls are not
// pushed sideways into sunlight; in 'constant' mode (caster_meta.w >= 0.5) auto is 0 so
// explicit shadowNormalBias === 0 yields literally zero offset. Positive shadowNormalBias
// acts as an authored floor: max(auto, authored).
fn vsmReceiverNormalBias(
  world_pos: vec3<f32>,
  shadow_n: vec3<f32>,
  projected_receiver: bool,
) -> f32 {
  if (projected_receiver) {
    return 0.0;
  }
  let authored = max(u_vsm.depth_bias_params.y, 0.0);
  if (u_vsm.caster_meta.w >= 0.5) {
    return authored;
  }
  let l_raw = -u_vsm.light_dir_pad.xyz;
  let l_unit = l_raw * inverseSqrt(max(dot(l_raw, l_raw), 1e-12));
  if (dot(shadow_n, l_unit) <= 1e-3) {
    return authored;
  }
  let is_ortho = (u_view.view_flags.x & ${KERNEL_VIEW_FLAG_IS_ORTHO}u) != 0u;
  let vp_r0 = vec3<f32>(u_view.view_proj[0].x, u_view.view_proj[1].x, u_view.view_proj[2].x);
  let cotan_half_fov_x = max(length(vp_r0), 1e-4);
  let cam_dist = length(world_pos - u_view.camera_pos_exposure.xyz);
  let half_view_width = select(cam_dist, 1.0, is_ortho) / cotan_half_fov_x;
  let auto_bias = max(${VSM_DEFAULT_NORMAL_BIAS_MIN_METERS}, ${VSM_DEFAULT_NORMAL_BIAS_SCALE} * half_view_width);
  return max(auto_bias, authored);
}

fn vsmLoadReceiver(px: vec2<i32>) -> VsmReceiver {
  let depth = textureLoad(t_scene_depth, px, 0);
  let dims = vec2<i32>(textureDimensions(t_scene_depth, 0));
  let world_pos = vsmWorldPosition(px, dims, depth);
${forward ? FORWARD_RECEIVER_WGSL : DEFERRED_RECEIVER_WGSL}
  return VsmReceiver(vec4<f32>(world_pos, 1.0), shadow_n, projected_receiver, true, 0u);
}
`;
}

/** The outer level fits in one group, even for the largest physical pool.
 * Froxels need coverage where the camera sees no opaque surface. */
export function buildVsmMarkCoarsePagesWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}
@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read_write> s_page_flags: array<atomic<u32>>;
${WGSL_VSM_LEVEL_HELPERS}
@compute @workgroup_size(16, 16, 1)
fn cs_vsm_mark_coarse(@builtin(local_invocation_id) tid: vec3<u32>) {
  if (any(tid.xy >= vec2<u32>(u32(u_vsm.coarse_meta.x)))) { return; }
  let page = (vsmOuterPageRow() + tid.y) * ${VSM_PAGE_TABLE_DIM}u + tid.x;
  if (page < arrayLength(&s_page_flags)) {
    atomicOr(&s_page_flags[page], ${VSM_PAGE_FLAG_REQ_PRIMARY}u);
  }
}
`;
}

export function buildVsmMarkPagesWgsl(forward = false): string {
  return /* wgsl */ `${KERNEL_STANDARD_VIEW_UNIFORM}
${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(0) @binding(1) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(2) var t_scene_depth: texture_depth_2d;
${buildVsmReceiverWgsl(forward)}
@group(0) @binding(7) var<storage, read_write> s_page_flags: array<atomic<u32>>;

${WGSL_VSM_LEVEL_HELPERS}

// A screen tile typically hits one or two outer pages. Collapse all 64
// coverage requests into a shared bitmap, including PCF neighbors and edge pixels.
var<workgroup> wg_outer: array<atomic<u32>, 8>;

@compute @workgroup_size(8, 8, 1)
fn cs_vsm_mark_pages(@builtin(global_invocation_id) gid: vec3<u32>,
                     @builtin(local_invocation_index) lane: u32) {
  vsmMarkReceiver(gid);
  workgroupBarrier();
  if (lane < 8u) {
    let outer_base = vsmOuterPageRow() * ${VSM_PAGE_TABLE_DIM}u;
    var bits = atomicLoad(&wg_outer[lane]);
    while (bits != 0u) {
      let id = lane * 32u + firstTrailingBit(bits);
      let page = outer_base + (id >> 4u) * ${VSM_PAGE_TABLE_DIM}u + (id & 15u);
      if (page < arrayLength(&s_page_flags)) {
        atomicOr(&s_page_flags[page], ${VSM_PAGE_FLAG_REQ_PRIMARY}u);
      }
      bits &= bits - 1u;
    }
  }
}

fn vsmMarkReceiver(gid: vec3<u32>) {
  let w = u_vsm.counts_meta.z;
  let h = u_vsm.counts_meta.w;
  if (gid.x >= w || gid.y >= h) {
    return;
  }
  let px = vec2<i32>(i32(gid.x), i32(gid.y));
  let sample_data = vsmLoadReceiver(px);
  if (!sample_data.valid) { return; }
  // Mark unbiased surface position for virtual page residency before applying receiver bias.
  // (plus any explicitly authored shadowNormalBias) rather than camera-distance auto bias.
  let mark_bias = select(max(u_vsm.depth_bias_params.y, 0.0), 0.0, sample_data.projected);
  let receiver = vec4<f32>(sample_data.position.xyz + sample_data.normal * mark_bias, 1.0);
  let wanted = vsmSelectWantedLevel(receiver.xyz);
  if (wanted == 0u) {
    let ok_near = vsmRequestLevel(0u, receiver, false);
    if (!ok_near && vsmHasMiddleLevel()) {
      _ = vsmRequestLevel(1u, receiver, false);
    }
  } else if (wanted == 1u) {
    _ = vsmRequestLevel(1u, receiver, false);
  }
  _ = vsmRequestLevel(2u, receiver, true);
}

fn vsmRequestLevel(level_idx: u32, receiver: vec4<f32>, is_outer: bool) -> bool {
  let side = vsmLevelSidePages(level_idx);
  let row = vsmLevelRowOffset(level_idx);
  let proj = vsmProjectLevelScrollInvariant(level_idx, receiver);
  let sh_uv = proj.uv;
  let margin_uv = max(u_vsm.depth_bias_params.z + 1.5, 2.5) / f32(side * 128);
  if (
    sh_uv.x < margin_uv || sh_uv.x > 1.0 - margin_uv ||
    sh_uv.y < margin_uv || sh_uv.y > 1.0 - margin_uv ||
    proj.ndcZ < 0.0 || proj.ndcZ > 1.0
  ) {
    return false;
  }

  let vtex = proj.levelPage * 128.0;
  let cpx = clamp(i32(floor(vtex.x)) >> 7, 0, side - 1);
  let cpy = clamp(i32(floor(vtex.y)) >> 7, 0, side - 1);

  let radius = max(u_vsm.depth_bias_params.z, 1.5);
  let min_px = clamp(i32(floor(vtex.x - radius)) >> 7, 0, side - 1);
  let max_px = clamp(i32(floor(vtex.x + radius)) >> 7, 0, side - 1);
  let min_py = clamp(i32(floor(vtex.y - radius)) >> 7, 0, side - 1);
  let max_py = clamp(i32(floor(vtex.y + radius)) >> 7, 0, side - 1);
  for (var py = min_py; py <= max_py; py = py + 1) {
    for (var px_i = min_px; px_i <= max_px; px_i = px_i + 1) {
      if (is_outer) {
        let id = u32(py) * 16u + u32(px_i);
        atomicOr(&wg_outer[id >> 5u], 1u << (id & 31u));
      } else {
        let flag = select(${VSM_PAGE_FLAG_REQ_NEIGHBOR}u, ${VSM_PAGE_FLAG_REQ_PRIMARY}u, px_i == cpx && py == cpy);
        let p_idx = (row + u32(py)) * ${VSM_PAGE_TABLE_DIM}u + u32(px_i);
        if (p_idx < arrayLength(&s_page_flags)) {
          atomicOr(&s_page_flags[p_idx], flag);
        }
      }
    }
  }
  return true;
}
`;
}

// 1 uniform + 7 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_ALLOCATE_PAGES_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmAllocatePagesWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(4) var<storage, read_write> s_counters: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> s_work_lists: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_windows: array<VsmRasterWindow>;
@group(0) @binding(7) var<storage, read_write> s_clear_indirect: array<u32>;

${WGSL_VSM_LEVEL_HELPERS}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_classify_resident(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  if (slot >= max_slots) {
    return;
  }
  let dirty_base = max_slots;
  let c_len = arrayLength(&s_counters);
  var slot_rec = s_slot_meta[slot];
  if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
    return;
  }
  let xy = vsmUnpackPageXY(slot_rec.packedPageXY);
  let lvl = vsmRowLevelIndex(xy.y);
  let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
  if (p_idx >= arrayLength(&s_page_flags) || p_idx >= arrayLength(&s_page_table)) {
    return;
  }
  let p_flags = atomicLoad(&s_page_flags[p_idx]);
  if ((p_flags & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u) {
    s_page_table[p_idx] = slot + 1u;
    slot_rec.lastRequestedFrame = u_vsm.grid_meta.z;
    if ((slot_rec.stateFlags & ${VSM_SLOT_FLAG_DIRTY}u) != 0u) {
      let static_dirty = (slot_rec.stateFlags & ${VSM_SLOT_FLAG_STATIC_DIRTY}u) != 0u;
      slot_rec.stateFlags = slot_rec.stateFlags & ~${VSM_SLOT_FLAG_DIRTY | VSM_SLOT_FLAG_STATIC_DIRTY}u;
      let write_flags = select(
        ${VSM_PAGE_FLAG_WRITABLE}u,
        ${VSM_PAGE_FLAG_WRITABLE | VSM_PAGE_FLAG_STATIC_WRITABLE}u,
        static_dirty,
      );
      atomicOr(&s_page_flags[p_idx], write_flags);
      let d_idx = atomicAdd(&s_counters[7], 1u);
      if (d_idx < max_slots && dirty_base + d_idx < arrayLength(&s_work_lists)) {
        s_work_lists[dirty_base + d_idx] = slot;
      }
      atomicAdd(&s_counters[3], 1u);
      var redraw_counter = ${VSM_COUNTER_NEAR_INVALIDATED_REDRAW_PAGES}u;
      if (lvl == 1u) {
        redraw_counter = ${VSM_COUNTER_MIDDLE_INVALIDATED_REDRAW_PAGES}u;
      } else if (lvl == 2u) {
        redraw_counter = ${VSM_COUNTER_OUTER_INVALIDATED_REDRAW_PAGES}u;
      }
      if (redraw_counter < c_len) {
        atomicAdd(&s_counters[redraw_counter], 1u);
      }
    } else {
      atomicOr(&s_page_flags[p_idx], ${VSM_PAGE_FLAG_CACHE_HIT}u);
      atomicAdd(&s_counters[1], 1u);
      var hit_counter = ${VSM_COUNTER_NEAR_HIT_PAGES}u;
      if (lvl == 1u) {
        hit_counter = ${VSM_COUNTER_MIDDLE_HIT_PAGES}u;
      } else if (lvl == 2u) {
        hit_counter = ${VSM_COUNTER_OUTER_HIT_PAGES}u;
      }
      if (hit_counter < c_len) {
        atomicAdd(&s_counters[hit_counter], 1u);
      }
    }
    s_slot_meta[slot] = slot_rec;
  }
}

// Prefix scans and the later LRU sort never overlap. Share the 16 KiB
// WebGPU workgroup budget. The final inclusive lane holds the scan total.
var<workgroup> wg_scan_sort: array<u32, ${VSM_HARD_MAX_PHYSICAL_PAGES}>;

fn vsmWgExclusiveScanOffset256(tid: u32, val: u32) -> u32 {
  wg_scan_sort[tid] = val;
  workgroupBarrier();
  for (var step = 1u; step < 256u; step = step << 1u) {
    var add_v = 0u;
    if (tid >= step) {
      add_v = wg_scan_sort[tid - step];
    }
    workgroupBarrier();
    wg_scan_sort[tid] = wg_scan_sort[tid] + add_v;
    workgroupBarrier();
  }
  let inclusive = wg_scan_sort[tid];
  workgroupBarrier();
  return inclusive - val;
}

fn vsmSlotEvictLess(a: u32, b: u32) -> bool {
  if (a == 0xffffffffu) {
    return false;
  }
  if (b == 0xffffffffu) {
    return true;
  }
  let fa = s_slot_meta[a].lastRequestedFrame;
  let fb = s_slot_meta[b].lastRequestedFrame;
  if (fa != fb) {
    return fa < fb;
  }
  return a < b;
}

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_pair_missing(@builtin(local_invocation_index) tid: u32) {
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  let dirty_base = max_slots;
  let missing_base = max_slots * 2u;
  let wl_len = arrayLength(&s_work_lists);
  let pf_len = arrayLength(&s_page_flags);
  let is_uncached = u_vsm.delta_and_reset.z != 0 && u_vsm.delta_and_reset.w != 0;
  let has_middle = vsmHasMiddleLevel();
  let outer_row = vsmOuterPageRow();

  var empty_count = 0u;
  var evict_count = 0u;
  if (is_uncached) {
    empty_count = max_slots;
  } else {
    let slot_iters = (max_slots + 255u) / 256u;
    for (var it = 0u; it < slot_iters; it = it + 1u) {
      let s = it * 256u + tid;
      var is_empty = 0u;
      var is_evict = 0u;
      if (s < max_slots) {
        let rec = s_slot_meta[s];
        if ((rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u) {
          is_empty = 1u;
        } else {
          let xy = vsmUnpackPageXY(rec.packedPageXY);
          let p_idx = xy.y * ${VSM_PAGE_TABLE_DIM}u + xy.x;
          if (p_idx < pf_len && (atomicLoad(&s_page_flags[p_idx]) & ${VSM_PAGE_FLAG_REQ_ANY}u) == 0u) {
            is_evict = 1u;
          }
        }
      }
      let e_off = vsmWgExclusiveScanOffset256(tid, is_empty);
      let e_sum = workgroupUniformLoad(&wg_scan_sort[255]);
      if (is_empty != 0u && empty_count + e_off < wl_len) {
        s_work_lists[empty_count + e_off] = s;
      }
      empty_count = empty_count + e_sum;

      let v_off = vsmWgExclusiveScanOffset256(tid, is_evict);
      let v_sum = workgroupUniformLoad(&wg_scan_sort[255]);
      // Empty and evictable slots are disjoint. Fill opposite ends of
      // the free list until the last prefix scan releases workgroup memory.
      if (is_evict != 0u) {
        s_work_lists[max_slots - 1u - (evict_count + v_off)] = s;
      }
      evict_count = evict_count + v_sum;
    }
  }

  // Scan near (rows 0..127), optional middle (rows 128..255), and outer coverage.
  // Center-out priority prevents far light-space corners from starving foreground camera pages:
  // outer -> near inner primary -> near inner neighbor -> middle inner primary
  // -> near outer primary -> middle outer primary -> near outer neighbor -> middle neighbor.
  let near_first = tid * 64u;
  var near_inner_prim = vec2<u32>(0u);
  var near_outer_prim = vec2<u32>(0u);
  var near_inner_nbr = vec2<u32>(0u);
  var near_outer_nbr = vec2<u32>(0u);
  var near_requests = 0u;
  for (var word = 0u; word < 2u; word++) {
    var ip = 0u;
    var op = 0u;
    var inbr = 0u;
    var onbr = 0u;
    for (var bit = 0u; bit < 32u; bit++) {
      let p = near_first + word * 32u + bit;
      let flags = atomicLoad(&s_page_flags[p]);
      if ((flags & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u) {
        near_requests++;
        if (is_uncached || s_page_table[p] == 0u) {
          let px = i32(p & 127u);
          let py = i32(p >> 7u);
          let cdist = max(abs(px - 64), abs(py - 64));
          if ((flags & ${VSM_PAGE_FLAG_REQ_PRIMARY}u) != 0u) {
            if (cdist < 24) {
              ip |= 1u << bit;
            } else {
              op |= 1u << bit;
            }
          } else if (cdist < 26) {
            inbr |= 1u << bit;
          } else {
            onbr |= 1u << bit;
          }
        }
      }
    }
    near_inner_prim[word] = ip;
    near_outer_prim[word] = op;
    near_inner_nbr[word] = inbr;
    near_outer_nbr[word] = onbr;
  }

  let mid_first = 16384u + tid * 64u;
  var mid_inner_prim = vec2<u32>(0u);
  var mid_outer_prim = vec2<u32>(0u);
  var mid_neighbor = vec2<u32>(0u);
  var mid_requests = 0u;
  if (has_middle) {
    for (var word = 0u; word < 2u; word++) {
      var mip = 0u;
      var mop = 0u;
      var nbr = 0u;
      for (var bit = 0u; bit < 32u; bit++) {
        let p = mid_first + word * 32u + bit;
        if (p < pf_len) {
          let flags = atomicLoad(&s_page_flags[p]);
          if ((flags & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u) {
            mid_requests++;
            if (is_uncached || s_page_table[p] == 0u) {
              if ((flags & ${VSM_PAGE_FLAG_REQ_PRIMARY}u) != 0u) {
                let lp = p - 16384u;
                let px = i32(lp & 127u);
                let py = i32(lp >> 7u);
                let cdist = max(abs(px - 64), abs(py - 64));
                if (cdist < 32) {
                  mip |= 1u << bit;
                } else {
                  mop |= 1u << bit;
                }
              } else {
                nbr |= 1u << bit;
              }
            }
          }
        }
      }
      mid_inner_prim[word] = mip;
      mid_outer_prim[word] = mop;
      mid_neighbor[word] = nbr;
    }
  }

  let cx = tid & 15u;
  let cy = tid >> 4u;
  let coarse_valid = i32(cx) < u_vsm.coarse_meta.x && i32(cy) < u_vsm.coarse_meta.x;
  let coarse_page = outer_row * ${VSM_PAGE_TABLE_DIM}u + cy * ${VSM_PAGE_TABLE_DIM}u + cx;
  let coarse_requested =
    coarse_valid &&
    coarse_page < pf_len &&
    (atomicLoad(&s_page_flags[coarse_page]) & ${VSM_PAGE_FLAG_REQ_ANY}u) != 0u;
  let coarse_missing = coarse_requested && (is_uncached || s_page_table[coarse_page] == 0u);
  let coarse_rank = vsmWgExclusiveScanOffset256(tid, select(0u, 1u, coarse_missing));
  let coarse_total = workgroupUniformLoad(&wg_scan_sort[255]);
  if (coarse_missing && missing_base + coarse_rank < wl_len) {
    s_work_lists[missing_base + coarse_rank] = coarse_page;
  }

  let nipc = countOneBits(near_inner_prim);
  let ninc = countOneBits(near_inner_nbr);
  let near_in_off = vsmWgExclusiveScanOffset256(tid, (nipc.x + nipc.y) | ((ninc.x + ninc.y) << 16u));
  let near_in_tot = workgroupUniformLoad(&wg_scan_sort[255]);
  let near_in_prim_total = near_in_tot & 65535u;
  let near_in_nbr_total = near_in_tot >> 16u;

  let nopc = countOneBits(near_outer_prim);
  let nonc = countOneBits(near_outer_nbr);
  let near_out_off = vsmWgExclusiveScanOffset256(tid, (nopc.x + nopc.y) | ((nonc.x + nonc.y) << 16u));
  let near_out_tot = workgroupUniformLoad(&wg_scan_sort[255]);
  let near_out_prim_total = near_out_tot & 65535u;
  let near_out_nbr_total = near_out_tot >> 16u;

  let mipc = countOneBits(mid_inner_prim);
  let mopc = countOneBits(mid_outer_prim);
  let mid_prim_off = vsmWgExclusiveScanOffset256(tid, (mipc.x + mipc.y) | ((mopc.x + mopc.y) << 16u));
  let mid_prim_tot = workgroupUniformLoad(&wg_scan_sort[255]);
  let mid_in_prim_total = mid_prim_tot & 65535u;
  let mid_out_prim_total = mid_prim_tot >> 16u;

  let mnc = countOneBits(mid_neighbor);
  let mid_nbr_off = vsmWgExclusiveScanOffset256(tid, mnc.x + mnc.y);
  let mid_nbr_total = workgroupUniformLoad(&wg_scan_sort[255]);

  let t1_near_in_prim = coarse_total;
  let t2_near_in_nbr = t1_near_in_prim + near_in_prim_total;
  let t3_mid_in_prim = t2_near_in_nbr + near_in_nbr_total;
  let t4_near_out_prim = t3_mid_in_prim + mid_in_prim_total;
  let t5_mid_out_prim = t4_near_out_prim + near_out_prim_total;
  let t6_near_out_nbr = t5_mid_out_prim + mid_out_prim_total;
  let t7_mid_nbr = t6_near_out_nbr + near_out_nbr_total;
  let missing_count = t7_mid_nbr + mid_nbr_total;

  _ = vsmWgExclusiveScanOffset256(tid, (near_requests & 0xffffu) | (select(0u, 1u, coarse_requested) << 16u));
  let req_sums_no = workgroupUniformLoad(&wg_scan_sort[255]);
  let near_req_total = req_sums_no & 0xffffu;
  let outer_req_total = req_sums_no >> 16u;

  _ = vsmWgExclusiveScanOffset256(tid, mid_requests);
  let mid_req_total = workgroupUniformLoad(&wg_scan_sort[255]);
  let req_total = near_req_total + mid_req_total + outer_req_total;

  var near_in_prim_dst = missing_base + t1_near_in_prim + (near_in_off & 65535u);
  var near_in_nbr_dst = missing_base + t2_near_in_nbr + (near_in_off >> 16u);
  var near_out_prim_dst = missing_base + t4_near_out_prim + (near_out_off & 65535u);
  var near_out_nbr_dst = missing_base + t6_near_out_nbr + (near_out_off >> 16u);
  for (var word = 0u; word < 2u; word++) {
    let base = near_first + word * 32u;
    var a = near_inner_prim[word];
    while (a != 0u) {
      if (near_in_prim_dst < wl_len) {
        s_work_lists[near_in_prim_dst] = base + firstTrailingBit(a);
      }
      near_in_prim_dst++;
      a &= a - 1u;
    }
    var b = near_inner_nbr[word];
    while (b != 0u) {
      if (near_in_nbr_dst < wl_len) {
        s_work_lists[near_in_nbr_dst] = base + firstTrailingBit(b);
      }
      near_in_nbr_dst++;
      b &= b - 1u;
    }
    var c = near_outer_prim[word];
    while (c != 0u) {
      if (near_out_prim_dst < wl_len) {
        s_work_lists[near_out_prim_dst] = base + firstTrailingBit(c);
      }
      near_out_prim_dst++;
      c &= c - 1u;
    }
    var d = near_outer_nbr[word];
    while (d != 0u) {
      if (near_out_nbr_dst < wl_len) {
        s_work_lists[near_out_nbr_dst] = base + firstTrailingBit(d);
      }
      near_out_nbr_dst++;
      d &= d - 1u;
    }
  }

  if (has_middle) {
    var mid_in_prim_dst = missing_base + t3_mid_in_prim + (mid_prim_off & 65535u);
    var mid_out_prim_dst = missing_base + t5_mid_out_prim + (mid_prim_off >> 16u);
    var mid_nbr_dst = missing_base + t7_mid_nbr + mid_nbr_off;
    for (var word = 0u; word < 2u; word++) {
      let base = mid_first + word * 32u;
      var a = mid_inner_prim[word];
      while (a != 0u) {
        if (mid_in_prim_dst < wl_len) {
          s_work_lists[mid_in_prim_dst] = base + firstTrailingBit(a);
        }
        mid_in_prim_dst++;
        a &= a - 1u;
      }
      var c = mid_outer_prim[word];
      while (c != 0u) {
        if (mid_out_prim_dst < wl_len) {
          s_work_lists[mid_out_prim_dst] = base + firstTrailingBit(c);
        }
        mid_out_prim_dst++;
        c &= c - 1u;
      }
      var b = mid_neighbor[word];
      while (b != 0u) {
        if (mid_nbr_dst < wl_len) {
          s_work_lists[mid_nbr_dst] = base + firstTrailingBit(b);
        }
        mid_nbr_dst++;
        b &= b - 1u;
      }
    }
  }

  // Workgroup-SRAM bitonic LRU sort of evictable slots (never triggered on uncached frames).
  if (!is_uncached && missing_count > empty_count && evict_count > 0u) {
    storageBarrier();
    for (var rank = tid; rank < evict_count; rank += 256u) {
      wg_scan_sort[rank] = s_work_lists[max_slots - 1u - rank];
    }
    var sort_n = 2u;
    loop {
      if (sort_n >= evict_count || sort_n >= ${VSM_HARD_MAX_PHYSICAL_PAGES}u) {
        break;
      }
      sort_n = sort_n << 1u;
    }
    for (var pad_i = evict_count + tid; pad_i < sort_n; pad_i = pad_i + 256u) {
      wg_scan_sort[pad_i] = 0xffffffffu;
    }
    workgroupBarrier();

    let num_pairs = sort_n >> 1u;
    for (var k = 2u; k <= sort_n; k = k << 1u) {
      for (var j = k >> 1u; j > 0u; j = j >> 1u) {
        let low_mask = j - 1u;
        for (var pair = tid; pair < num_pairs; pair = pair + 256u) {
          let ix0 = ((pair & ~low_mask) << 1u) | (pair & low_mask);
          let ix1 = ix0 | j;
          let s0 = wg_scan_sort[ix0];
          let s1 = wg_scan_sort[ix1];
          let ascending = (ix0 & k) == 0u;
          let swap_needed = select(vsmSlotEvictLess(s0, s1), vsmSlotEvictLess(s1, s0), ascending);
          if (swap_needed) {
            wg_scan_sort[ix0] = s1;
            wg_scan_sort[ix1] = s0;
          }
        }
        workgroupBarrier();
      }
    }
  }

  let available = empty_count + evict_count;
  let alloc_count = min(missing_count, available);
  let unserved_missing = missing_count - alloc_count;
  let evicted = select(0u, alloc_count - empty_count, alloc_count > empty_count);
  let prev_dirty = select(min(atomicLoad(&s_counters[7]), max_slots), 0u, is_uncached);
  workgroupBarrier();
  storageBarrier();

  for (var i = tid; i < alloc_count; i = i + 256u) {
    if (missing_base + i >= wl_len) {
      continue;
    }
    let p = s_work_lists[missing_base + i];
    var slot = i;
    if (!is_uncached) {
      if (i < empty_count) {
        slot = s_work_lists[i];
      } else {
        slot = wg_scan_sort[i - empty_count];
      }
    }
    let px = p & 127u;
    let py = p >> 7u;
    s_slot_meta[slot] = VsmSlotMeta(
      ${VSM_SLOT_FLAG_OCCUPIED}u,
      vsmPackPageXY(px, py),
      u_vsm.grid_meta.z,
      u_vsm.grid_meta.w,
    );
    s_page_table[p] = slot + 1u;
    atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_WRITABLE | VSM_PAGE_FLAG_STATIC_WRITABLE}u);
    let d_pos = prev_dirty + i;
    if (d_pos < max_slots && dirty_base + d_pos < wl_len) {
      s_work_lists[dirty_base + d_pos] = slot;
    }
  }
  if (is_uncached) {
    for (var s = alloc_count + tid; s < max_slots; s = s + 256u) {
      s_slot_meta[s] = VsmSlotMeta(0u, 0u, 0u, 0u);
    }
  }
  for (var i = alloc_count + tid; i < missing_count; i = i + 256u) {
    if (missing_base + i < wl_len) {
      let unserved_p = s_work_lists[missing_base + i];
      if (unserved_p < pf_len) {
        atomicOr(&s_page_flags[unserved_p], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
      }
    }
  }
  workgroupBarrier();

  if (tid == 0u) {
    let outer_alloc = min(alloc_count, coarse_total);
    let rem1 = alloc_count - outer_alloc;
    let near_in_prim_alloc = min(rem1, near_in_prim_total);
    let rem2 = rem1 - near_in_prim_alloc;
    let near_in_nbr_alloc = min(rem2, near_in_nbr_total);
    let rem3 = rem2 - near_in_nbr_alloc;
    let mid_in_prim_alloc = min(rem3, mid_in_prim_total);
    let rem4 = rem3 - mid_in_prim_alloc;
    let near_out_prim_alloc = min(rem4, near_out_prim_total);
    let rem5 = rem4 - near_out_prim_alloc;
    let mid_out_prim_alloc = min(rem5, mid_out_prim_total);
    let rem6 = rem5 - mid_out_prim_alloc;
    let near_out_nbr_alloc = min(rem6, near_out_nbr_total);
    let rem7 = rem6 - near_out_nbr_alloc;
    let mid_nbr_alloc = min(rem7, mid_nbr_total);
    let near_alloc =
      near_in_prim_alloc + near_in_nbr_alloc + near_out_prim_alloc + near_out_nbr_alloc;
    let mid_alloc = mid_in_prim_alloc + mid_out_prim_alloc + mid_nbr_alloc;
    let outer_unserved = coarse_total - outer_alloc;
    let near_unserved =
      (near_in_prim_total + near_in_nbr_total + near_out_prim_total + near_out_nbr_total) -
      near_alloc;
    let mid_unserved = (mid_in_prim_total + mid_out_prim_total + mid_nbr_total) - mid_alloc;

    let c_len = arrayLength(&s_counters);
    atomicStore(&s_counters[0], req_total);
    atomicStore(&s_counters[2], alloc_count);
    atomicStore(&s_counters[4], select(0u, evict_count - evicted, evict_count > evicted));
    atomicStore(&s_counters[5], evicted);
    if (unserved_missing > 0u) {
      atomicAdd(&s_counters[6], unserved_missing);
    }
    atomicStore(&s_counters[7], min(prev_dirty + alloc_count, max_slots));
    atomicStore(&s_counters[8], empty_count);
    atomicStore(&s_counters[9], evict_count);
    atomicStore(&s_counters[10], missing_count);
    if (${VSM_COUNTER_OUTER_ALLOCATED_PAGES}u < c_len) {
      atomicStore(&s_counters[${VSM_COUNTER_NEAR_REQUESTED_PAGES}u], near_req_total);
      atomicStore(&s_counters[${VSM_COUNTER_OUTER_REQUESTED_PAGES}u], outer_req_total);
      atomicStore(&s_counters[${VSM_COUNTER_NEAR_ALLOCATED_PAGES}u], near_alloc);
      atomicStore(&s_counters[${VSM_COUNTER_OUTER_ALLOCATED_PAGES}u], outer_alloc);
    }
    if (${VSM_COUNTER_OUTER_MISSING_PAGES}u < c_len) {
      atomicStore(&s_counters[${VSM_COUNTER_MIDDLE_REQUESTED_PAGES}u], mid_req_total);
      atomicStore(&s_counters[${VSM_COUNTER_MIDDLE_ALLOCATED_PAGES}u], mid_alloc);
      if (near_unserved > 0u) {
        atomicAdd(&s_counters[${VSM_COUNTER_NEAR_MISSING_PAGES}u], near_unserved);
      }
      if (mid_unserved > 0u) {
        atomicAdd(&s_counters[${VSM_COUNTER_MIDDLE_MISSING_PAGES}u], mid_unserved);
      }
      if (outer_unserved > 0u) {
        atomicAdd(&s_counters[${VSM_COUNTER_OUTER_MISSING_PAGES}u], outer_unserved);
      }
    }
    if (${VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES}u < c_len) {
      atomicStore(&s_counters[${VSM_COUNTER_POOL_SHORTAGE_PAGES}u], unserved_missing);
      atomicStore(&s_counters[${VSM_COUNTER_NEAR_POOL_SHORTAGE_PAGES}u], near_unserved);
      atomicStore(&s_counters[${VSM_COUNTER_MIDDLE_POOL_SHORTAGE_PAGES}u], mid_unserved);
      atomicStore(&s_counters[${VSM_COUNTER_OUTER_POOL_SHORTAGE_PAGES}u], outer_unserved);
    }
  }
}

var<workgroup> wg_tile_active: array<u32, 516>;

fn vsmWindowBounds(tile_x: u32, tile_y: u32) -> VsmRasterWindow {
  var has_writable = 0u;
  var min_x = 999u;
  var min_y = 999u;
  var max_x = 0u;
  var max_y = 0u;
  var bi_err = 0u;
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  let proj_gen = u_vsm.grid_meta.w;
  let pt_len = arrayLength(&s_page_table);
  let pf_len = arrayLength(&s_page_flags);

  for (var ly = 0u; ly < ${VSM_WINDOW_PAGES}u; ly = ly + 1u) {
    let py = tile_y + ly;
    for (var lx = 0u; lx < ${VSM_WINDOW_PAGES}u; lx = lx + 1u) {
      let px = tile_x + lx;
      let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
      if (p >= pt_len || p >= pf_len) {
        continue;
      }
      let entry = s_page_table[p];
      if (entry != 0u) {
        let slot = entry - 1u;
        if (slot >= max_slots) {
          bi_err = bi_err + 1u;
        } else {
          let slot_rec = s_slot_meta[slot];
          let mxy = vsmUnpackPageXY(slot_rec.packedPageXY);
          if (
            (slot_rec.stateFlags & ${VSM_SLOT_FLAG_OCCUPIED}u) == 0u ||
            slot_rec.allocGeneration != proj_gen ||
            mxy.x != px ||
            mxy.y != py
          ) {
            bi_err = bi_err + 1u;
          }
        }
      }
      let p_flags = atomicLoad(&s_page_flags[p]);
      if ((p_flags & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
        has_writable = 1u;
        min_x = min(min_x, px);
        min_y = min(min_y, py);
        max_x = max(max_x, px);
        max_y = max(max_y, py);
      }
    }
  }
  if (bi_err > 0u) {
    atomicAdd(&s_counters[26], bi_err);
  }
  return VsmRasterWindow(tile_x, tile_y, min_x, min_y, max_x, max_y, has_writable, 0u);
}

fn vsmEmitWindow(win: VsmRasterWindow, tile_slot: u32, max_windows: u32) {
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  let tile_x = win.originPageX;
  let tile_y = win.originPageY;
  let lvl = vsmRowLevelIndex(tile_y);
  let c_len = arrayLength(&s_counters);
  if (win.isActive != 0u) {
    var rank = 0u;
    for (var k = 0u; k < tile_slot; k = k + 1u) {
      rank = rank + wg_tile_active[k];
    }
    if (rank < max_windows) {
      s_windows[rank] = win;
    } else {
      atomicAdd(&s_counters[12], 1u);
      var miss_counter = ${VSM_COUNTER_NEAR_MISSING_PAGES}u;
      var win_rb_counter = ${VSM_COUNTER_NEAR_WINDOW_ROLLBACK_PAGES}u;
      if (lvl == 1u) {
        miss_counter = ${VSM_COUNTER_MIDDLE_MISSING_PAGES}u;
        win_rb_counter = ${VSM_COUNTER_MIDDLE_WINDOW_ROLLBACK_PAGES}u;
      } else if (lvl == 2u) {
        miss_counter = ${VSM_COUNTER_OUTER_MISSING_PAGES}u;
        win_rb_counter = ${VSM_COUNTER_OUTER_WINDOW_ROLLBACK_PAGES}u;
      }
      for (var ly = 0u; ly < ${VSM_WINDOW_PAGES}u; ly = ly + 1u) {
        let py = tile_y + ly;
        for (var lx = 0u; lx < ${VSM_WINDOW_PAGES}u; lx = lx + 1u) {
          let px = tile_x + lx;
          let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
          let prev_pf = atomicAnd(&s_page_flags[p], ~${VSM_PAGE_FLAG_WRITABLE | VSM_PAGE_FLAG_STATIC_WRITABLE}u);
          if ((prev_pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
            let entry = s_page_table[p];
            s_page_table[p] = 0u;
            atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
            if (entry != 0u && entry - 1u < max_slots) {
              let rb_flags = select(
                ${VSM_SLOT_FLAG_DIRTY}u,
                ${VSM_SLOT_FLAG_DIRTY | VSM_SLOT_FLAG_STATIC_DIRTY}u,
                (prev_pf & ${VSM_PAGE_FLAG_STATIC_WRITABLE}u) != 0u,
              );
              s_slot_meta[entry - 1u].stateFlags =
                s_slot_meta[entry - 1u].stateFlags | rb_flags;
            }
            atomicAdd(&s_counters[6], 1u);
            if (miss_counter < c_len) {
              atomicAdd(&s_counters[miss_counter], 1u);
            }
            if (${VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES}u < c_len) {
              atomicAdd(&s_counters[${VSM_COUNTER_WINDOW_OVERFLOW_ROLLBACK_PAGES}u], 1u);
            }
            if (win_rb_counter < c_len) {
              atomicAdd(&s_counters[win_rb_counter], 1u);
            }
          }
        }
      }
    }
  }
}

fn vsmSummarizeWindowRange(begin_idx: u32, end_idx: u32, overflow_count: u32) -> VsmRasterWindow {
  let count = select(0u, end_idx - begin_idx, end_idx > begin_idx);
  if (count == 0u) {
    return VsmRasterWindow(begin_idx, 0u, 0u, 0u, 0u, 0u, 0u, overflow_count);
  }
  var min_x = 999u;
  var min_y = 999u;
  var max_x = 0u;
  var max_y = 0u;
  for (var r = begin_idx; r < end_idx; r = r + 1u) {
    let w = s_windows[r];
    min_x = min(min_x, w.minWritablePageX);
    min_y = min(min_y, w.minWritablePageY);
    max_x = max(max_x, w.maxWritablePageX);
    max_y = max(max_y, w.maxWritablePageY);
  }
  return VsmRasterWindow(begin_idx, count, min_x, min_y, max_x, max_y, 1u, overflow_count);
}

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_finalize_windows(@builtin(local_invocation_index) tid: u32) {
  let has_middle = vsmHasMiddleLevel();
  let outer_row = vsmOuterPageRow();

  let near_win = vsmWindowBounds((tid & 15u) * 8u, (tid >> 4u) * 8u);
  wg_tile_active[4u + tid] = near_win.isActive;

  var mid_win = VsmRasterWindow(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
  if (has_middle) {
    mid_win = vsmWindowBounds((tid & 15u) * 8u, 128u + (tid >> 4u) * 8u);
  }
  wg_tile_active[260u + tid] = mid_win.isActive;

  var coarse_win = VsmRasterWindow(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
  if (tid < 4u) {
    coarse_win = vsmWindowBounds((tid & 1u) * 8u, outer_row + (tid >> 1u) * 8u);
    wg_tile_active[tid] = coarse_win.isActive;
  }
  workgroupBarrier();
  storageBarrier();

  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  let win_len = arrayLength(&s_windows);
  let max_windows = min(u_vsm.grid_meta.y, win_len);
  if (tid < 4u) {
    vsmEmitWindow(coarse_win, tid, max_windows);
  }
  vsmEmitWindow(near_win, 4u + tid, max_windows);
  if (has_middle) {
    vsmEmitWindow(mid_win, 260u + tid, max_windows);
  }
  workgroupBarrier();
  storageBarrier();

  if (tid == 0u) {
    var outer_total = 0u;
    for (var k = 0u; k < 4u; k = k + 1u) {
      outer_total = outer_total + wg_tile_active[k];
    }
    var near_total = 0u;
    for (var k = 4u; k < 260u; k = k + 1u) {
      near_total = near_total + wg_tile_active[k];
    }
    var mid_total = 0u;
    if (has_middle) {
      for (var k = 260u; k < 516u; k = k + 1u) {
        mid_total = mid_total + wg_tile_active[k];
      }
    }
    let outer_admitted = min(outer_total, max_windows);
    let outer_overflow = outer_total - outer_admitted;
    let near_admitted = min(near_total, max_windows - outer_admitted);
    let near_overflow = near_total - near_admitted;
    let mid_admitted = min(mid_total, max_windows - outer_admitted - near_admitted);
    let mid_overflow = mid_total - mid_admitted;
    let total_admitted = outer_admitted + near_admitted + mid_admitted;

    if (max_windows + 2u < win_len) {
      s_windows[max_windows + 0u] = vsmSummarizeWindowRange(
        outer_admitted,
        outer_admitted + near_admitted,
        near_overflow,
      );
      s_windows[max_windows + 1u] = vsmSummarizeWindowRange(
        outer_admitted + near_admitted,
        total_admitted,
        mid_overflow,
      );
      s_windows[max_windows + 2u] = vsmSummarizeWindowRange(
        0u,
        outer_admitted,
        outer_overflow,
      );
    }

    atomicStore(&s_counters[11], total_admitted);
    let c_len = arrayLength(&s_counters);
    if (${VSM_COUNTER_OUTER_OVERFLOW_WINDOWS}u < c_len) {
      atomicStore(&s_counters[${VSM_COUNTER_NEAR_ACTIVE_WINDOWS}u], near_admitted);
      atomicStore(&s_counters[${VSM_COUNTER_OUTER_ACTIVE_WINDOWS}u], outer_admitted);
      atomicStore(&s_counters[${VSM_COUNTER_NEAR_OVERFLOW_WINDOWS}u], near_overflow);
      atomicStore(&s_counters[${VSM_COUNTER_OUTER_OVERFLOW_WINDOWS}u], outer_overflow);
    }
    if (${VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS}u < c_len) {
      atomicStore(&s_counters[${VSM_COUNTER_MIDDLE_ACTIVE_WINDOWS}u], mid_admitted);
      atomicStore(&s_counters[${VSM_COUNTER_MIDDLE_OVERFLOW_WINDOWS}u], mid_overflow);
    }
    let dirty_slots = min(atomicLoad(&s_counters[7]), max_slots);
    let wg_per_page = ${VSM_PAGE_WORDS / 256}u;
    s_clear_indirect[0] = wg_per_page;
    s_clear_indirect[1] = dirty_slots;
    s_clear_indirect[2] = 1u;
  }
}
`;
}

// 1 uniform + 3 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_CLEAR_DIRTY_SLOTS_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmClearDirtySlotsWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_counters_ro: array<u32>;
@group(0) @binding(2) var<storage, read> s_work_lists_ro: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_depth_pool: array<atomic<u32>>;

@compute @workgroup_size(256, 1, 1)
fn cs_vsm_clear_dirty_slots(@builtin(global_invocation_id) gid: vec3<u32>) {
  let max_slots = u_vsm.grid_meta.x;
  let dirty_base = max_slots;
  let dirty_count = min(s_counters_ro[7], max_slots);
  let list_idx = gid.y;
  if (list_idx >= dirty_count || dirty_base + list_idx >= arrayLength(&s_work_lists_ro)) {
    return;
  }
  let texel_in_page = gid.x;
  let slot = s_work_lists_ro[dirty_base + list_idx];
  let pool_idx = slot * ${VSM_PAGE_WORDS}u + texel_in_page;
  if (pool_idx < arrayLength(&s_depth_pool)) {
    atomicStore(&s_depth_pool[pool_idx], 0u);
  }
}
`;
}

const WGSL_VSM_PAGE_RECT_HELPER = /* wgsl */ `
struct VsmPageRectCheck {
  valid: u32,
  minX: u32,
  minY: u32,
  maxX: u32,
  maxY: u32,
}

fn vsmProjectAabbToPageRect(
  bmin: vec3<f32>,
  bmax: vec3<f32>,
  level_idx: u32,
) -> VsmPageRectCheck {
  let light_vp = vsmLevelMatrix(level_idx);
  let side = vsmLevelSidePages(level_idx);
  let row = vsmLevelRowOffset(level_idx);

  let center = 0.5 * (bmin + bmax);
  let extent = 0.5 * abs(bmax - bmin);
  let ndc_c = (light_vp * vec4<f32>(center, 1.0)).xyz;
  let r0 = vec3<f32>(abs(light_vp[0].x), abs(light_vp[1].x), abs(light_vp[2].x));
  let r1 = vec3<f32>(abs(light_vp[0].y), abs(light_vp[1].y), abs(light_vp[2].y));
  let r2 = vec3<f32>(abs(light_vp[0].z), abs(light_vp[1].z), abs(light_vp[2].z));
  let ndc_e = vec3<f32>(dot(r0, extent), dot(r1, extent), dot(r2, extent));
  if (ndc_c.z + ndc_e.z < -1e-4) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  let uv_min_x = (ndc_c.x - ndc_e.x) * 0.5 + 0.5;
  let uv_max_x = (ndc_c.x + ndc_e.x) * 0.5 + 0.5;
  let uv_min_y = 0.5 - (ndc_c.y + ndc_e.y) * 0.5;
  let uv_max_y = 0.5 - (ndc_c.y - ndc_e.y) * 0.5;
  let tex_min_x = uv_min_x * f32(side * 128) - 2.0;
  let tex_max_x = uv_max_x * f32(side * 128) + 2.0;
  let tex_min_y = uv_min_y * f32(side * 128) - 2.0;
  let tex_max_y = uv_max_y * f32(side * 128) + 2.0;
  if (
    tex_max_x < 0.0 || tex_min_x >= f32(side * 128) ||
    tex_max_y < 0.0 || tex_min_y >= f32(side * 128)
  ) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  let px0 = u32(clamp(i32(floor(tex_min_x / f32(${VSM_PAGE_SIZE}.0))), 0, side - 1));
  let px1 = u32(clamp(i32(floor(tex_max_x / f32(${VSM_PAGE_SIZE}.0))), 0, side - 1));
  let py0 = u32(clamp(i32(floor(tex_min_y / f32(${VSM_PAGE_SIZE}.0))), 0, side - 1));
  let py1 = u32(clamp(i32(floor(tex_max_y / f32(${VSM_PAGE_SIZE}.0))), 0, side - 1));
  return VsmPageRectCheck(1u, px0, row + py0, px1, row + py1);
}

fn vsmClipPageRectToBounds(rect: VsmPageRectCheck, bounds: VsmRasterWindow) -> VsmPageRectCheck {
  if (rect.valid == 0u || bounds.isActive == 0u) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  let cx0 = max(rect.minX, bounds.minWritablePageX);
  let cy0 = max(rect.minY, bounds.minWritablePageY);
  let cx1 = min(rect.maxX, bounds.maxWritablePageX);
  let cy1 = min(rect.maxY, bounds.maxWritablePageY);
  if (cx0 > cx1 || cy0 > cy1) {
    return VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
  }
  return VsmPageRectCheck(1u, cx0, cy0, cx1, cy1);
}
`;

// 1 uniform + 5 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_CULL_REGULAR_CASTERS_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmCullRegularCastersWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

struct VsmRegularCasterInput {
  boundsMin: vec4<f32>,
  boundsMax: vec4<f32>,
  drawArgs: vec4<u32>,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<storage, read> s_casters: array<VsmRegularCasterInput>;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_indirect_args: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_counters: array<atomic<u32>>;

${WGSL_VSM_LEVEL_HELPERS}
${WGSL_VSM_PAGE_RECT_HELPER}

fn vsmRectOverlapsWindowWritablePages(rect: VsmPageRectCheck, win: VsmRasterWindow, need_flag: u32) -> bool {
  let ix0 = max(rect.minX, win.minWritablePageX);
  let iy0 = max(rect.minY, win.minWritablePageY);
  let ix1 = min(rect.maxX, win.maxWritablePageX);
  let iy1 = min(rect.maxY, win.maxWritablePageY);
  if (ix0 > ix1 || iy0 > iy1) {
    return false;
  }
  for (var py = iy0; py <= iy1; py = py + 1u) {
    for (var px = ix0; px <= ix1; px = px + 1u) {
      let pf = s_page_flags_ro[py * ${VSM_PAGE_TABLE_DIM}u + px];
      if ((pf & need_flag) != 0u) {
        return true;
      }
    }
  }
  return false;
}

fn vsmRecordRegularLevelAttribution(
  level_idx: u32,
  rej_bounds: bool,
  level_emitted: u32,
  win_checks: u32,
  tris_per_inst: u32,
) {
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let c_len = arrayLength(&s_counters);
  if (
    (mode_flags & ${VSM_FRAME_FLAG_ATTRIBUTION_STATS}u) == 0u ||
    ${VSM_COUNTER_REGULAR_ACTUAL_DRAWS}u >= c_len
  ) {
    return;
  }
  if (level_idx == 1u && ${VSM_COUNTER_REGULAR_MIDDLE_DUP_TRIANGLES}u >= c_len) {
    return;
  }
  var chk_idx = ${VSM_COUNTER_REGULAR_NEAR_WINDOW_CHECKS}u;
  var rb_idx = ${VSM_COUNTER_REGULAR_NEAR_REJECTED_BOUNDS}u;
  var rp_idx = ${VSM_COUNTER_REGULAR_NEAR_REJECTED_PAGE_TEST}u;
  var u_idx = ${VSM_COUNTER_REGULAR_NEAR_UNIQUE_EMITTED}u;
  var p_idx = ${VSM_COUNTER_REGULAR_NEAR_WINDOW_PAIRS}u;
  var t_idx = ${VSM_COUNTER_REGULAR_NEAR_DUP_TRIANGLES}u;
  if (level_idx == 1u) {
    chk_idx = ${VSM_COUNTER_REGULAR_MIDDLE_WINDOW_CHECKS}u;
    rb_idx = ${VSM_COUNTER_REGULAR_MIDDLE_REJECTED_BOUNDS}u;
    rp_idx = ${VSM_COUNTER_REGULAR_MIDDLE_REJECTED_PAGE_TEST}u;
    u_idx = ${VSM_COUNTER_REGULAR_MIDDLE_UNIQUE_EMITTED}u;
    p_idx = ${VSM_COUNTER_REGULAR_MIDDLE_WINDOW_PAIRS}u;
    t_idx = ${VSM_COUNTER_REGULAR_MIDDLE_DUP_TRIANGLES}u;
  } else if (level_idx == 2u) {
    chk_idx = ${VSM_COUNTER_REGULAR_OUTER_WINDOW_CHECKS}u;
    rb_idx = ${VSM_COUNTER_REGULAR_OUTER_REJECTED_BOUNDS}u;
    rp_idx = ${VSM_COUNTER_REGULAR_OUTER_REJECTED_PAGE_TEST}u;
    u_idx = ${VSM_COUNTER_REGULAR_OUTER_UNIQUE_EMITTED}u;
    p_idx = ${VSM_COUNTER_REGULAR_OUTER_WINDOW_PAIRS}u;
    t_idx = ${VSM_COUNTER_REGULAR_OUTER_DUP_TRIANGLES}u;
  }
  if (win_checks > 0u) {
    atomicAdd(&s_counters[chk_idx], win_checks);
  }
  if (rej_bounds) {
    atomicAdd(&s_counters[rb_idx], 1u);
  }
  if (level_emitted == 0u) {
    atomicAdd(&s_counters[rp_idx], 1u);
  } else {
    atomicAdd(&s_counters[u_idx], 1u);
    atomicAdd(&s_counters[p_idx], level_emitted);
    atomicAdd(&s_counters[t_idx], tris_per_inst * level_emitted);
  }
}

fn vsmCullRegularCasterConvergedLevel(
  bmin: vec3<f32>,
  bmax: vec3<f32>,
  level_idx: u32,
  max_windows: u32,
  list_base: u32,
  emitted_offset: u32,
  tris_per_inst: u32,
  need_flag: u32,
) -> u32 {
  let lb = s_windows[max_windows + level_idx];
  if (lb.isActive == 0u) {
    vsmRecordRegularLevelAttribution(level_idx, true, 0u, 0u, tris_per_inst);
    return 0u;
  }
  let raw_rect = vsmProjectAabbToPageRect(bmin, bmax, level_idx);
  let clipped = vsmClipPageRectToBounds(raw_rect, lb);
  if (clipped.valid == 0u) {
    vsmRecordRegularLevelAttribution(level_idx, true, 0u, 0u, tris_per_inst);
    return 0u;
  }
  let win_start = lb.originPageX;
  let win_end = min(max_windows, win_start + lb.originPageY);
  var level_emitted = 0u;
  var checks = 0u;
  for (var w = win_start; w < win_end; w = w + 1u) {
    let win = s_windows[w];
    if (win.isActive == 0u) {
      break;
    }
    checks = checks + 1u;
    if (vsmRectOverlapsWindowWritablePages(clipped, win, need_flag)) {
      s_indirect_args[list_base + emitted_offset + level_emitted] = w;
      level_emitted = level_emitted + 1u;
    }
  }
  vsmRecordRegularLevelAttribution(level_idx, false, level_emitted, checks, tris_per_inst);
  return level_emitted;
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_cull_regular_casters(@builtin(global_invocation_id) gid: vec3<u32>) {
  let caster_idx = gid.x;
  let caster_count = min(u_vsm.counts_meta.y, arrayLength(&s_casters));
  if (caster_idx >= caster_count) {
    return;
  }
  atomicAdd(&s_counters[13], 1u);
  let arg_base = caster_idx * 5u;
  let win_len = arrayLength(&s_windows);
  let max_windows = min(u_vsm.grid_meta.y, win_len);
  let list_base = caster_count * 5u + caster_idx * max_windows;
  let caster = s_casters[caster_idx];
  let idx_count = caster.drawArgs.x;
  let first_index = caster.drawArgs.y;
  let base_vertex = caster.drawArgs.z;
  let vert_count = caster.drawArgs.w;
  let raw_accept = bitcast<u32>(caster.boundsMin.w);
  let level_accept = select(raw_accept, 7u, raw_accept == 0u);
  let allow_near = (level_accept & 1u) != 0u;
  let allow_outer = (level_accept & 2u) != 0u;
  let allow_middle = (level_accept & 4u) != 0u;
  let tris = idx_count / 3u;
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let is_static_caster = (bitcast<u32>(caster.boundsMax.w) & 1u) != 0u;
  let separate_static = (mode_flags & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  let need_flag = select(${VSM_PAGE_FLAG_WRITABLE}u, ${VSM_PAGE_FLAG_STATIC_WRITABLE}u, separate_static && is_static_caster);
  let has_middle = vsmHasMiddleLevel();
  let converge =
    (mode_flags & ${VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE}u) == 0u &&
    (max_windows + 2u < win_len);

  var emitted = 0u;
  if (idx_count > 0u && max_windows > 0u) {
    if (converge) {
      var outer_emitted = 0u;
      if (allow_outer) {
        outer_emitted = vsmCullRegularCasterConvergedLevel(
          caster.boundsMin.xyz,
          caster.boundsMax.xyz,
          2u,
          max_windows,
          list_base,
          0u,
          tris,
          need_flag,
        );
      }
      var near_emitted = 0u;
      if (allow_near) {
        near_emitted = vsmCullRegularCasterConvergedLevel(
          caster.boundsMin.xyz,
          caster.boundsMax.xyz,
          0u,
          max_windows,
          list_base,
          outer_emitted,
          tris,
          need_flag,
        );
      }
      var mid_emitted = 0u;
      if (has_middle && allow_middle) {
        mid_emitted = vsmCullRegularCasterConvergedLevel(
          caster.boundsMin.xyz,
          caster.boundsMax.xyz,
          1u,
          max_windows,
          list_base,
          outer_emitted + near_emitted,
          tris,
          need_flag,
        );
      }
      emitted = outer_emitted + near_emitted + mid_emitted;
    } else {
      var near_emitted = 0u;
      var mid_emitted = 0u;
      var outer_emitted = 0u;
      var near_checks = 0u;
      var mid_checks = 0u;
      var outer_checks = 0u;
      if (s_windows[0].isActive != 0u) {
        var cur_lvl = 99u;
        var rect = VsmPageRectCheck(0u, 0u, 0u, 0u, 0u);
        for (var w = 0u; w < max_windows; w++) {
          let win = s_windows[w];
          if (win.isActive == 0u) {
            break;
          }
          let win_lvl = vsmRowLevelIndex(win.originPageY);
          if (win_lvl != cur_lvl) {
            cur_lvl = win_lvl;
            rect = vsmProjectAabbToPageRect(caster.boundsMin.xyz, caster.boundsMax.xyz, cur_lvl);
          }
          let allow_lvl = select(
            select(allow_outer, allow_middle, cur_lvl == 1u),
            allow_near,
            cur_lvl == 0u,
          );
          if (!allow_lvl) {
            continue;
          }
          if (cur_lvl == 0u) {
            near_checks = near_checks + 1u;
          } else if (cur_lvl == 1u) {
            mid_checks = mid_checks + 1u;
          } else {
            outer_checks = outer_checks + 1u;
          }
          if (rect.valid != 0u && vsmRectOverlapsWindowWritablePages(rect, win, need_flag)) {
            s_indirect_args[list_base + emitted] = w;
            emitted = emitted + 1u;
            if (cur_lvl == 0u) {
              near_emitted = near_emitted + 1u;
            } else if (cur_lvl == 1u) {
              mid_emitted = mid_emitted + 1u;
            } else {
              outer_emitted = outer_emitted + 1u;
            }
          }
        }
      }
      if (allow_outer) {
        vsmRecordRegularLevelAttribution(2u, false, outer_emitted, outer_checks, tris);
      }
      if (allow_near) {
        vsmRecordRegularLevelAttribution(0u, false, near_emitted, near_checks, tris);
      }
      if (has_middle && allow_middle) {
        vsmRecordRegularLevelAttribution(1u, false, mid_emitted, mid_checks, tris);
      }
    }
  }

  s_indirect_args[arg_base] = idx_count;
  s_indirect_args[arg_base + 1u] = emitted;
  s_indirect_args[arg_base + 2u] = first_index;
  s_indirect_args[arg_base + 3u] = base_vertex;
  s_indirect_args[arg_base + 4u] = 0u;

  if (emitted != 0u) {
    atomicAdd(&s_counters[14], emitted);
    atomicAdd(&s_counters[15], vert_count * emitted);
    atomicAdd(&s_counters[16], tris * emitted);
    if (
      (mode_flags & ${VSM_FRAME_FLAG_ATTRIBUTION_STATS}u) != 0u &&
      ${VSM_COUNTER_REGULAR_ACTUAL_DRAWS}u < arrayLength(&s_counters)
    ) {
      atomicAdd(&s_counters[${VSM_COUNTER_REGULAR_ACTUAL_DRAWS}u], 1u);
    }
  }
}
`;
}

// Each cluster reference occupies two words: first source index, then
// [length:12 | window:8 | minX:3 | minY:3 | maxX:3 | maxY:3] (low bits first).
// Split unusually large clusters only on triangle boundaries.
export const VSM_REFERENCE_VERTICES = 384;

// 2 uniform + 8 storage buffers (<= 8 baseline WebGPU storage buffers per stage)
// `s_win_counters` layout (`40` header words + `3` words per `(instance, window)` slot):
// - `[0..3]`: global `candidateClusters`, `clusterWindowPairs`, `duplicatedVertices`, `duplicatedTriangles`
// - `[4]`: shared `s_dst_indices` contiguous reservation cursor
// - `[5..7]`: logical vertices pulled via outer, near and middle references (attribution only)
// - `[16..23]`: near-level (`0`) `candidates..windowChecks`
// - `[24..31]`: middle-level (`1`) `candidates..windowChecks`
// - `[32..39]`: outer-level (`2`) `candidates..windowChecks`
// Slots hold [words, offset, status]. Status bits 0..7 are the failure code,
// 8..31 are the expected reference word count. A failed reservation has
// no index range. Reuse its two words for the 8x8 page mask during scatter.
export const VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS = 40;
export const VSM_CLUSTER_WIN_COUNTERS_SLOT_WORDS = 3;

export const VSM_CULL_CLUSTERS_EMIT_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 9, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

const WGSL_VSM_PAIR_FAILURES = /* wgsl */ `
const VSM_FAIL_PAIR_LIMIT = ${VSM_CLUSTER_PAIR_FAILURE.indexLimit}u;
const VSM_FAIL_POOL = ${VSM_CLUSTER_PAIR_FAILURE.sharedPool}u;
const VSM_FAIL_SOURCE = ${VSM_CLUSTER_PAIR_FAILURE.sourceRange}u;
const VSM_FAIL_SCATTER = ${VSM_CLUSTER_PAIR_FAILURE.scatter}u;
`;

export function buildVsmCullClustersEmitWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

${WGSL_VSM_PAIR_FAILURES}
struct VsmClusterCullUniform {
  batchSize: u32,
  groupCount: u32,
  clusterCount: u32,
  references: u32,
  windowIndexCapacityU32: u32,
  maxRasterWindows: u32,
  baseDrawOffsetU32: u32,
  levelIndex: u32,
}

struct ClusterSelectParam {
  worldMatrix: mat4x4<f32>,
  camOriginAndNear: vec4<f32>,
  camForwardAndScale: vec4<f32>,
  lodParamsU: vec4<u32>,
  drawParamsU: vec4<u32>,
}

struct ClusterRecord {
  producer: u32,
  consumer: u32,
  firstIndex: u32,
  indexCount: u32,
  bounds: vec4<f32>,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<uniform> u_cull: VsmClusterCullUniform;
@group(0) @binding(2) var<storage, read> s_select_params: array<ClusterSelectParam>;
@group(0) @binding(3) var<storage, read> s_clusters: array<ClusterRecord>;
@group(0) @binding(4) var<storage, read> s_src_indices: array<u32>;
@group(0) @binding(5) var<storage, read> s_group_errors: array<f32>;
@group(0) @binding(6) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(7) var<storage, read> s_page_flags_ro: array<u32>;
@group(0) @binding(8) var<storage, read_write> s_win_counters: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> s_dst_indices: array<u32>;

${WGSL_VSM_LEVEL_HELPERS}
${WGSL_VSM_PAGE_RECT_HELPER}

fn vsmIsClusterAcceptedForInstance(c: ClusterRecord, inst: u32) -> bool {
  let sel = s_select_params[inst];
  let k = bitcast<f32>(sel.lodParamsU.x) * sel.camForwardAndScale.w;
  let producer = s_group_errors[c.producer];
  let consumer = s_group_errors[c.consumer];
  return producer >= 0.0 && 1.0 > k * producer &&
         (consumer < 0.0 || !(1.0 > k * consumer));
}

fn vsmClusterPageRect(c: ClusterRecord, inst: u32, level_idx: u32) -> VsmPageRectCheck {
  let sel = s_select_params[inst];
  let world_center = (sel.worldMatrix * vec4<f32>(c.bounds.xyz, 1.0)).xyz;
  let radius = max(0.0, c.bounds.w * sel.camForwardAndScale.w);
  return vsmProjectAabbToPageRect(
    world_center - vec3<f32>(radius),
    world_center + vec3<f32>(radius),
    level_idx,
  );
}

fn vsmClusterWritableRange(rect: VsmPageRectCheck, win: VsmRasterWindow, pack_range: bool, need_flag: u32) -> u32 {
  let ix0 = max(rect.minX, win.minWritablePageX);
  let iy0 = max(rect.minY, win.minWritablePageY);
  let ix1 = min(rect.maxX, win.maxWritablePageX);
  let iy1 = min(rect.maxY, win.maxWritablePageY);
  if (ix0 > ix1 || iy0 > iy1) {
    return 0xffffffffu;
  }
  var lo = vec2<u32>(8u);
  var hi = vec2<u32>(0u);
  for (var py = iy0; py <= iy1; py = py + 1u) {
    for (var px = ix0; px <= ix1; px = px + 1u) {
      let pf = s_page_flags_ro[py * ${VSM_PAGE_TABLE_DIM}u + px];
      if ((pf & need_flag) != 0u) {
        if (!pack_range) { return 0u; }
        let local = vec2<u32>(px - win.originPageX, py - win.originPageY);
        lo = min(lo, local);
        hi = max(hi, local);
      }
    }
  }
  if (lo.x > hi.x) { return 0xffffffffu; }
  return (lo.x << 20u) | (lo.y << 23u) | (hi.x << 26u) | (hi.y << 29u);
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_init_cluster_windows(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx = gid.x;
  if (
    u_cull.baseDrawOffsetU32 == 0u &&
    pair_idx < ${VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS}u &&
    pair_idx < arrayLength(&s_win_counters)
  ) {
    atomicStore(&s_win_counters[pair_idx], 0u);
  }
  let total_pairs = u_cull.batchSize * u_cull.maxRasterWindows;
  if (pair_idx >= total_pairs) {
    return;
  }
  let slot_idx = u_cull.baseDrawOffsetU32 + pair_idx;
  let word_base = ${VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS}u + slot_idx * 3u;
  if (word_base + 2u < arrayLength(&s_win_counters)) {
    atomicStore(&s_win_counters[word_base], 0u);
    atomicStore(&s_win_counters[word_base + 1u], 0u);
    atomicStore(&s_win_counters[word_base + 2u], 0u);
  }
}

fn vsmClusterWordBase(inst: u32, w: u32) -> u32 {
  return ${VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS}u + (u_cull.baseDrawOffsetU32 + w * u_cull.batchSize + inst) * 3u;
}

// Revisit *all* clusters of a failed pair, including the ones counted before
// overflow. Keep page flags stable until every batch has finished scattering.
fn vsmMarkFailedClusterPages(base: u32, rect: VsmPageRectCheck, win: VsmRasterWindow) {
  let x0 = max(rect.minX, win.minWritablePageX) - win.originPageX;
  let x1 = min(rect.maxX, win.maxWritablePageX) - win.originPageX;
  let y0 = max(rect.minY, win.minWritablePageY) - win.originPageY;
  let y1 = min(rect.maxY, win.maxWritablePageY) - win.originPageY;
  let row = ((1u << (x1 - x0 + 1u)) - 1u) << x0;
  var mask = vec2<u32>(0u);
  for (var y = y0; y <= y1; y++) {
    let bit = y * ${VSM_WINDOW_PAGES}u;
    mask[bit >> 5u] |= row << (bit & 31u);
  }
  if (mask.x != 0u) { atomicOr(&s_win_counters[base], mask.x); }
  if (mask.y != 0u) { atomicOr(&s_win_counters[base + 1u], mask.y); }
}

fn vsmResolveClusterLevelWindowSlice(level_idx: u32) -> vec2<u32> {
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let win_len = arrayLength(&s_windows);
  let converge =
    (mode_flags & ${VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE}u) == 0u &&
    (u_cull.maxRasterWindows + 2u < win_len);
  if (converge) {
    let lb = s_windows[u_cull.maxRasterWindows + min(level_idx, 2u)];
    if (lb.isActive == 0u) {
      return vec2<u32>(0u, 0u);
    }
    return vec2<u32>(lb.originPageX, min(u_cull.maxRasterWindows, lb.originPageX + lb.originPageY));
  }
  return vec2<u32>(0u, min(u_cull.maxRasterWindows, win_len));
}

fn vsmVisitCluster(cid: u32, inst: u32, scatter: bool) {
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let attr_stats = (mode_flags & ${VSM_FRAME_FLAG_ATTRIBUTION_STATS}u) != 0u;
  let level_idx = min(u_cull.levelIndex & 0xffu, 2u);
  let win_len = arrayLength(&s_windows);
  let converge =
    (mode_flags & ${VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE}u) == 0u &&
    (u_cull.maxRasterWindows + 2u < win_len);
  var lb = VsmRasterWindow(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
  if (converge) {
    lb = s_windows[u_cull.maxRasterWindows + level_idx];
    if (lb.isActive == 0u && !attr_stats) {
      return;
    }
  } else if (win_len == 0u || s_windows[0].isActive == 0u) {
    if (!attr_stats) {
      return;
    }
  }
  if (cid >= u_cull.clusterCount || inst >= u_cull.batchSize ||
      cid >= arrayLength(&s_clusters) || inst >= arrayLength(&s_select_params)) {
    return;
  }
  let c = s_clusters[cid];
  if (!vsmIsClusterAcceptedForInstance(c, inst)) {
    return;
  }
  let is_static_batch = (u_cull.levelIndex & 0x100u) != 0u;
  let separate_static_c = (mode_flags & ${VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE}u) != 0u;
  let cluster_need_flag = select(${VSM_PAGE_FLAG_WRITABLE}u, ${VSM_PAGE_FLAG_STATIC_WRITABLE}u, separate_static_c && is_static_batch);
  let h_base = 16u + level_idx * 8u;
  if (!scatter) {
    atomicAdd(&s_win_counters[0], 1u);
    if (attr_stats) {
      atomicAdd(&s_win_counters[h_base], 1u);
    }
  }
  if (c.indexCount == 0u) {
    if (!scatter && attr_stats) {
      atomicAdd(&s_win_counters[h_base + 2u], 1u);
    }
    return;
  }

  var rect: VsmPageRectCheck;
  var win_start = 0u;
  var win_end = min(u_cull.maxRasterWindows, win_len);
  if (converge) {
    if (lb.isActive == 0u) {
      if (!scatter && attr_stats) {
        atomicAdd(&s_win_counters[h_base + 1u], 1u);
        atomicAdd(&s_win_counters[h_base + 2u], 1u);
      }
      return;
    }
    let raw = vsmClusterPageRect(c, inst, level_idx);
    rect = vsmClipPageRectToBounds(raw, lb);
    if (rect.valid == 0u) {
      if (!scatter && attr_stats) {
        atomicAdd(&s_win_counters[h_base + 1u], 1u);
        atomicAdd(&s_win_counters[h_base + 2u], 1u);
      }
      return;
    }
    win_start = lb.originPageX;
    win_end = min(u_cull.maxRasterWindows, win_start + lb.originPageY);
  } else {
    if (win_len == 0u || s_windows[0].isActive == 0u) {
      if (!scatter && attr_stats) {
        atomicAdd(&s_win_counters[h_base + 2u], 1u);
      }
      return;
    }
    rect = vsmClusterPageRect(c, inst, level_idx);
    if (rect.valid == 0u) {
      if (!scatter && attr_stats) {
        atomicAdd(&s_win_counters[h_base + 2u], 1u);
      }
      return;
    }
  }

  var win_checks = 0u;
  var hit_page_test = false;
  var emitted_pairs = 0u;
  let references = u_cull.references != 0u;
  let span = ${VSM_REFERENCE_VERTICES}u;
  let words = select(c.indexCount, 2u * (1u + (c.indexCount - 1u) / span), references);
  for (var w = win_start; w < win_end; w++) {
    let win = s_windows[w];
    if (win.isActive == 0u) {
      break;
    }
    if (!scatter) {
      win_checks = win_checks + 1u;
    }
    let win_lvl = vsmRowLevelIndex(win.originPageY);
    if (win_lvl != level_idx) {
      continue;
    }
    let page_range = vsmClusterWritableRange(rect, win, references && scatter, cluster_need_flag);
    if (page_range == 0xffffffffu) {
      continue;
    }
    hit_page_test = true;
    let word_base = vsmClusterWordBase(inst, w);
    let status = atomicLoad(&s_win_counters[word_base + 2u]);
    let failure = status & 255u;
    if (failure != 0u) {
      if (scatter && failure != VSM_FAIL_SCATTER) {
        vsmMarkFailedClusterPages(word_base, rect, win);
      }
      continue;
    }
    let start = atomicAdd(&s_win_counters[word_base], words);
    let src_len = arrayLength(&s_src_indices);
    let invalid_src = c.firstIndex > src_len || c.indexCount > src_len - c.firstIndex ||
      c.indexCount % 3u != 0u;
    let limit = select(u_cull.windowIndexCapacityU32, status >> 8u, references && scatter);
    if (invalid_src || words > limit || start > limit - words) {
      let reason = select(VSM_FAIL_PAIR_LIMIT, VSM_FAIL_SOURCE, invalid_src);
      if (scatter) {
        atomicStore(&s_win_counters[word_base + 2u], VSM_FAIL_SCATTER);
      } else {
        atomicMax(&s_win_counters[word_base + 2u], reason);
      }
      continue;
    }
    if (scatter) {
      let dst = atomicLoad(&s_win_counters[word_base + 1u]) + start;
      let dst_len = arrayLength(&s_dst_indices);
      if (dst > dst_len || words > dst_len - dst) {
        atomicStore(&s_win_counters[word_base + 2u], VSM_FAIL_SCATTER);
        continue;
      }
      if (references) {
        for (var k = 0u; k < words; k += 2u) {
          let offset = (k / 2u) * span;
          s_dst_indices[dst + k] = c.firstIndex + offset;
          s_dst_indices[dst + k + 1u] = page_range | (w << 12u) | min(span, c.indexCount - offset);
        }
      } else {
        for (var k = 0u; k < words; k++) {
          s_dst_indices[dst + k] = (w << 24u) | s_src_indices[c.firstIndex + k];
        }
      }
      emitted_pairs = emitted_pairs + 1u;
    }
  }

  if (!scatter) {
    if (attr_stats) {
      if (win_checks > 0u) {
        atomicAdd(&s_win_counters[h_base + 7u], win_checks);
      }
      if (!hit_page_test) {
        atomicAdd(&s_win_counters[h_base + 2u], 1u);
      }
    }
  } else if (emitted_pairs > 0u) {
    atomicAdd(&s_win_counters[1], emitted_pairs);
    let vertices = emitted_pairs * c.indexCount;
    atomicAdd(&s_win_counters[2], vertices);
    atomicAdd(&s_win_counters[3], vertices / 3u);
    if (attr_stats) {
      atomicAdd(&s_win_counters[h_base + 3u], 1u);
      atomicAdd(&s_win_counters[h_base + 4u], emitted_pairs);
      let reference_word = array<u32, 3>(${VSM_REFERENCED_VERTICES.near}u, ${VSM_REFERENCED_VERTICES.middle}u, ${VSM_REFERENCED_VERTICES.outer}u)[level_idx];
      atomicAdd(&s_win_counters[select(h_base + 5u, reference_word, references)], vertices);
      atomicAdd(&s_win_counters[h_base + 6u], c.indexCount / 3u);
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_count_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  vsmVisitCluster(gid.x, gid.y, false);
}

fn vsmReserveContiguous(count: u32, capacity: u32) -> u32 {
  var first = atomicLoad(&s_win_counters[4]);
  while (first < capacity) {
    let next = first + min(count, capacity - first);
    let claim = atomicCompareExchangeWeak(&s_win_counters[4], first, next);
    if (claim.exchanged) {
      break;
    }
    first = claim.old_value;
  }
  return first;
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_reserve_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  let inst = gid.x;
  if (inst >= u_cull.batchSize) {
    return;
  }
  let slice = vsmResolveClusterLevelWindowSlice(min(u_cull.levelIndex & 0xffu, 2u));
  if (slice.x >= slice.y) {
    return;
  }
  let capacity = arrayLength(&s_dst_indices);
  var count = 0u;
  for (var w = slice.x; w < slice.y && s_windows[w].isActive != 0u; w++) {
    let base = vsmClusterWordBase(inst, w);
    if (atomicLoad(&s_win_counters[base + 2u]) != 0u) {
      atomicStore(&s_win_counters[base], 0u);
    } else {
      count = min(capacity, count + atomicLoad(&s_win_counters[base]));
    }
  }
  if (count == 0u) {
    return;
  }
  var cursor = vsmReserveContiguous(count, capacity);
  for (var w = slice.x; w < slice.y && s_windows[w].isActive != 0u; w++) {
    let base = vsmClusterWordBase(inst, w);
    let used = atomicLoad(&s_win_counters[base]);
    if (used == 0u || atomicLoad(&s_win_counters[base + 2u]) != 0u) {
      continue;
    }
    if (used > capacity - cursor) {
      atomicStore(&s_win_counters[base], 0u);
      atomicStore(&s_win_counters[base + 2u], VSM_FAIL_POOL);
    } else {
      if (u_cull.references != 0u) {
        atomicStore(&s_win_counters[base + 2u], used << 8u);
      }
      atomicStore(&s_win_counters[base + 1u], cursor);
      atomicStore(&s_win_counters[base], 0u);
      cursor += used;
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_cull_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  vsmVisitCluster(gid.x, gid.y, true);
}
`;
}

// 2 uniform + 7 storage buffers (<= 8 baseline WebGPU limit)
export const VSM_FINISH_CLUSTERS_WINDOW_BGL: readonly KernelBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 1, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'uniform' } },
  { binding: 2, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 3, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
  { binding: 4, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 5, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 6, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 7, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
  { binding: 8, visibility: GPU_STAGE_COMPUTE, buffer: { type: 'storage' } },
];

export function buildVsmFinishClustersWindowWgsl(): string {
  return /* wgsl */ `${WGSL_VSM_COMMON_STRUCTS}

${WGSL_VSM_PAIR_FAILURES}
struct VsmClusterCullUniform {
  batchSize: u32,
  groupCount: u32,
  clusterCount: u32,
  references: u32,
  windowIndexCapacityU32: u32,
  maxRasterWindows: u32,
  baseDrawOffsetU32: u32,
  levelIndex: u32,
}

@group(0) @binding(0) var<uniform> u_vsm: VsmFrameUniform;
@group(0) @binding(1) var<uniform> u_cull: VsmClusterCullUniform;
@group(0) @binding(2) var<storage, read> s_windows: array<VsmRasterWindow>;
@group(0) @binding(3) var<storage, read> s_win_counters_ro: array<u32>;
@group(0) @binding(4) var<storage, read_write> s_indirect_args: array<u32>;
@group(0) @binding(5) var<storage, read_write> s_page_table: array<u32>;
@group(0) @binding(6) var<storage, read_write> s_page_flags: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> s_slot_meta: array<VsmSlotMeta>;
@group(0) @binding(8) var<storage, read_write> s_counters: array<atomic<u32>>;

${WGSL_VSM_LEVEL_HELPERS}

fn vsmRollbackWindow(win_idx: u32, mask: vec2<u32>) {
  atomicAdd(&s_counters[21], 1u);
  let max_slots = min(u_vsm.grid_meta.x, arrayLength(&s_slot_meta));
  let win = s_windows[win_idx];
  let lvl = vsmRowLevelIndex(win.originPageY);
  let c_len = arrayLength(&s_counters);
  var miss_counter = ${VSM_COUNTER_NEAR_MISSING_PAGES}u;
  var idx_rb_counter = ${VSM_COUNTER_NEAR_INDEX_ROLLBACK_PAGES}u;
  if (lvl == 1u) {
    miss_counter = ${VSM_COUNTER_MIDDLE_MISSING_PAGES}u;
    idx_rb_counter = ${VSM_COUNTER_MIDDLE_INDEX_ROLLBACK_PAGES}u;
  } else if (lvl == 2u) {
    miss_counter = ${VSM_COUNTER_OUTER_MISSING_PAGES}u;
    idx_rb_counter = ${VSM_COUNTER_OUTER_INDEX_ROLLBACK_PAGES}u;
  }
  if (win.isActive != 0u) {
    for (var py = win.minWritablePageY; py <= win.maxWritablePageY; py = py + 1u) {
      for (var px = win.minWritablePageX; px <= win.maxWritablePageX; px = px + 1u) {
        let bit = (py - win.originPageY) * ${VSM_WINDOW_PAGES}u + (px - win.originPageX);
        if ((mask[bit >> 5u] & (1u << (bit & 31u))) == 0u) { continue; }
        let p = py * ${VSM_PAGE_TABLE_DIM}u + px;
        let prev_pf = atomicAnd(&s_page_flags[p], ~${VSM_PAGE_FLAG_WRITABLE | VSM_PAGE_FLAG_STATIC_WRITABLE}u);
        if ((prev_pf & ${VSM_PAGE_FLAG_WRITABLE}u) != 0u) {
          let entry = s_page_table[p];
          s_page_table[p] = 0u;
          atomicOr(&s_page_flags[p], ${VSM_PAGE_FLAG_OVERFLOW_MISSING}u);
          if (entry != 0u && entry - 1u < max_slots) {
            let rb_flags = select(
              ${VSM_SLOT_FLAG_DIRTY}u,
              ${VSM_SLOT_FLAG_DIRTY | VSM_SLOT_FLAG_STATIC_DIRTY}u,
              (prev_pf & ${VSM_PAGE_FLAG_STATIC_WRITABLE}u) != 0u,
            );
            s_slot_meta[entry - 1u].stateFlags =
              s_slot_meta[entry - 1u].stateFlags | rb_flags;
          }
          atomicAdd(&s_counters[6], 1u);
          if (miss_counter < c_len) {
            atomicAdd(&s_counters[miss_counter], 1u);
          }
          if (${VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES}u < c_len) {
            atomicAdd(&s_counters[${VSM_COUNTER_INDEX_OVERFLOW_ROLLBACK_PAGES}u], 1u);
          }
          if (idx_rb_counter < c_len) {
            atomicAdd(&s_counters[idx_rb_counter], 1u);
          }
        }
      }
    }
  }
}

fn vsmCopyClusterHeaderCounters() {
  let c_len = arrayLength(&s_counters);
  if (
    arrayLength(&s_win_counters_ro) < ${VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS}u ||
    ${VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS}u >= c_len
  ) {
    return;
  }
  atomicStore(&s_counters[17], s_win_counters_ro[0]);
  atomicStore(&s_counters[18], s_win_counters_ro[1]);
  atomicStore(&s_counters[19], s_win_counters_ro[2]);
  atomicStore(&s_counters[20], s_win_counters_ro[3]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_CANDIDATES}u], s_win_counters_ro[16]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_REJECTED_BOUNDS}u], s_win_counters_ro[17]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_REJECTED_PAGE_TEST}u], s_win_counters_ro[18]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_UNIQUE_EMITTED}u], s_win_counters_ro[19]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_WINDOW_PAIRS}u], s_win_counters_ro[20]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_COPIED_INDICES}u], s_win_counters_ro[21]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_UNIQUE_TRIANGLES}u], s_win_counters_ro[22]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_NEAR_WINDOW_CHECKS}u], s_win_counters_ro[23]);
  if (${VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_CHECKS}u < c_len) {
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_CANDIDATES}u], s_win_counters_ro[24]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_BOUNDS}u], s_win_counters_ro[25]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_REJECTED_PAGE_TEST}u], s_win_counters_ro[26]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_EMITTED}u], s_win_counters_ro[27]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_PAIRS}u], s_win_counters_ro[28]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_COPIED_INDICES}u], s_win_counters_ro[29]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_UNIQUE_TRIANGLES}u], s_win_counters_ro[30]);
    atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_MIDDLE_WINDOW_CHECKS}u], s_win_counters_ro[31]);
  }
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_CANDIDATES}u], s_win_counters_ro[32]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_REJECTED_BOUNDS}u], s_win_counters_ro[33]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_REJECTED_PAGE_TEST}u], s_win_counters_ro[34]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_UNIQUE_EMITTED}u], s_win_counters_ro[35]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_WINDOW_PAIRS}u], s_win_counters_ro[36]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_COPIED_INDICES}u], s_win_counters_ro[37]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_UNIQUE_TRIANGLES}u], s_win_counters_ro[38]);
  atomicStore(&s_counters[${VSM_COUNTER_CLUSTER_OUTER_WINDOW_CHECKS}u], s_win_counters_ro[39]);
}

@compute @workgroup_size(64, 1, 1)
fn cs_vsm_finish_clusters_window(@builtin(global_invocation_id) gid: vec3<u32>) {
  let inst = gid.x;
  if (u_cull.baseDrawOffsetU32 == 0u && inst == 0u) {
    vsmCopyClusterHeaderCounters();
  }
  if (inst >= u_cull.batchSize) {
    return;
  }
  let level_idx = min(u_cull.levelIndex & 0xffu, 2u);
  let mode_flags = u32(max(u_vsm.coarse_meta.w, 0));
  let win_len = arrayLength(&s_windows);
  let converge =
    (mode_flags & ${VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE}u) == 0u &&
    (u_cull.maxRasterWindows + 2u < win_len);
  var win_start = 0u;
  var win_end = min(u_cull.maxRasterWindows, win_len);
  if (converge) {
    let lb = s_windows[u_cull.maxRasterWindows + level_idx];
    if (lb.isActive == 0u) {
      win_end = 0u;
    } else {
      win_start = lb.originPageX;
      win_end = min(u_cull.maxRasterWindows, win_start + lb.originPageY);
    }
  }

  let arg_base = (u_cull.baseDrawOffsetU32 / u_cull.maxRasterWindows + inst) * 5u;
  var first = 0u;
  var count = 0u;
  for (var w = win_start; w < win_end && s_windows[w].isActive != 0u; w++) {
    let base = ${VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS}u + (u_cull.baseDrawOffsetU32 + w * u_cull.batchSize + inst) * 3u;
    let used = s_win_counters_ro[base];
    let begin = s_win_counters_ro[base + 1u];
    let status = s_win_counters_ro[base + 2u];
    var failure = status & 255u;
    if (u_cull.references != 0u && failure == 0u && used != status >> 8u) {
      failure = VSM_FAIL_SCATTER;
    }
    if (failure != 0u || (used > 0u && count > 0u && begin != first + count)) {
      // Late failures cannot provide a complete footprint. Fail closed.
      let known = failure > 0u && failure < VSM_FAIL_SCATTER && (used | begin) != 0u;
      vsmRollbackWindow(w, select(vec2<u32>(0xffffffffu), vec2<u32>(used, begin), known));
    } else if (used > 0u) {
      if (count == 0u) {
        first = begin;
      }
      count += used;
    }
  }
  if (u_cull.references != 0u) {
    // drawIndirect in the same 20-byte slot. Encode the word offset in
    // firstVertex (32 MiB / 4 * 384 fits u32), never in firstInstance.
    s_indirect_args[arg_base] = select(0u, ${VSM_REFERENCE_VERTICES}u, count != 0u);
    s_indirect_args[arg_base + 1u] = count / 2u;
    s_indirect_args[arg_base + 2u] = first * ${VSM_REFERENCE_VERTICES}u;
  } else {
    s_indirect_args[arg_base] = count;
    s_indirect_args[arg_base + 1u] = select(0u, 1u, count != 0u);
    s_indirect_args[arg_base + 2u] = first;
  }
  s_indirect_args[arg_base + 3u] = 0u;
  s_indirect_args[arg_base + 4u] = 0u;
  let c_len = arrayLength(&s_counters);
  if (count != 0u && ${VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS}u < c_len) {
    var draw_idx = ${VSM_COUNTER_CLUSTER_NEAR_ACTUAL_DRAWS}u;
    if (level_idx == 1u) {
      draw_idx = ${VSM_COUNTER_CLUSTER_MIDDLE_ACTUAL_DRAWS}u;
    } else if (level_idx == 2u) {
      draw_idx = ${VSM_COUNTER_CLUSTER_OUTER_ACTUAL_DRAWS}u;
    }
    if (draw_idx < c_len) {
      atomicAdd(&s_counters[draw_idx], 1u);
    }
  }
}
`;
}
