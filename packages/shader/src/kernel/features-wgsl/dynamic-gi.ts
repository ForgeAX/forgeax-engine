import {
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
} from '../../embedded-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { DYNAMIC_GI_COMMON_WGSL_ASSETS } from '../wgsl-slices/dynamic-gi-common.js';
import { DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS } from '../wgsl-slices/dynamic-gi-radiance-cache.js';
import { DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS } from '../wgsl-slices/dynamic-gi-screen-probe.js';
import { DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS } from '../wgsl-slices/dynamic-gi-surface-cache.js';
import { DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS } from '../wgsl-slices/dynamic-gi-translucency-volume.js';

// --- DynamicGi Radiance Cache & Screen Probe Shaders ---
// Sparse Indirection 4-Clipmap World-Space Radiance Cache (`@forgeax/engine-render-kernel`):
//   - 4 center-aligned cubic clipmaps (48^3 cells each, 2x geometric spacing: 1.04m -> +-25m .. 8.32m -> +-200m)
//   - Flat 3D-indexed ping-pong storage buffer indirection tables (1.77 MB each, 100% WebGPU/Metal/DX12/Vulkan portable)
//   - 8,192-probe physical 2D pool (128x64) with LIFO FreeList + LRU eviction + 16-bucket log2 priority budget
//   - Clarberg equal-area 16x16 octahedral radiance (8x8 burst downsample on cold-start Bucket 0)
//   - GBuffer anti-wall ProbeWorldOffset (+-0.25 CellSize)
//   - Indirect-dispatched HWRT trace -> 6-neighbor bidirectional filter -> fused 16x16+2 final radiance /
//     16x16+2 Chebyshev occlusion / 6x6+2 cosine irradiance atlas + ProbeValid (<10% backfaces)
//   - Zero secondary LOS rays: parallax correction with exact solid-angle CorrectionFactor.

export const RC_CLIPMAP_RES = 48;
export const RC_NUM_CLIPMAPS = 4;
export const RC_INDIR_CELLS = RC_NUM_CLIPMAPS * RC_CLIPMAP_RES * RC_CLIPMAP_RES * RC_CLIPMAP_RES; // 442,368
export const RC_INDIR_BYTES = RC_INDIR_CELLS * 4; // 1,769,472 B

export const RC_DEFAULT_MAX_PROBES = 8192;
export const RC_POOL_W = 128;
export const RC_POOL_H = 64;
export const RC_POOL_SHIFT = 7;

export const RC_OCT_RES = 16;
export const RC_FINAL_OCT_RES = RC_OCT_RES + 2; // 18 (16+2 border)
export const RC_IRR_INT_RES = 6;
export const RC_FINAL_IRR_RES = RC_IRR_INT_RES + 2; // 8 (6+2 border)
export const RC_FINAL_OCC_RES = RC_OCT_RES + 2; // 18 (16+2 border)

export const RC_DEFAULT_TRACE_BUDGET = 128;
export const RC_MAX_TRACE_PER_FRAME = 1024;
export const RC_TEMP_POOL_W = 32;
export const RC_TEMP_POOL_H = 32;
export const RC_TEMP_POOL_SHIFT = 5;
export const RC_FRAMES_TO_KEEP = 8;
export const RC_DEFAULT_DOWNSAMPLE_DISTANCE_M = 40.0;

export const RC_RAW_RAD_WIDTH = RC_POOL_W * RC_OCT_RES; // 2048
export const RC_RAW_RAD_HEIGHT = RC_POOL_H * RC_OCT_RES; // 1024
export const RC_TEMP_RAD_WIDTH = RC_TEMP_POOL_W * RC_OCT_RES; // 512
export const RC_TEMP_RAD_HEIGHT = RC_TEMP_POOL_H * RC_OCT_RES; // 512
export const RC_FINAL_RAD_WIDTH = RC_POOL_W * RC_FINAL_OCT_RES; // 2304
export const RC_FINAL_RAD_HEIGHT = RC_POOL_H * RC_FINAL_OCT_RES; // 1152
export const RC_FINAL_IRR_WIDTH = RC_POOL_W * RC_FINAL_IRR_RES; // 1024
export const RC_FINAL_IRR_HEIGHT = RC_POOL_H * RC_FINAL_IRR_RES; // 512
export const RC_FINAL_OCC_WIDTH = RC_POOL_W * RC_FINAL_OCC_RES; // 2304
export const RC_FINAL_OCC_HEIGHT = RC_POOL_H * RC_FINAL_OCC_RES; // 1152

export const RC_CELL_SPACING_0 = 1.04;
export const RC_CELL_SPACING_1 = RC_CELL_SPACING_0 * 2; // 2.08
export const RC_CELL_SPACING_2 = RC_CELL_SPACING_0 * 4; // 4.16
export const RC_CELL_SPACING_3 = RC_CELL_SPACING_0 * 8; // 8.32
export const RC_CLIPMAP_SPACINGS: readonly [number, number, number, number] = [
  RC_CELL_SPACING_0,
  RC_CELL_SPACING_1,
  RC_CELL_SPACING_2,
  RC_CELL_SPACING_3,
];

export const DYNAMIC_GI_FULLSCREEN_VS =
  DYNAMIC_GI_COMMON_WGSL_ASSETS['dynamic-gi/common/fullscreen-vs'];
export const DYNAMIC_GI_SHARED_COMMON_WGSL =
  DYNAMIC_GI_COMMON_WGSL_ASSETS['dynamic-gi/common/shared-common'];
export const DYNAMIC_GI_RC_SAMPLING_WGSL =
  DYNAMIC_GI_COMMON_WGSL_ASSETS['dynamic-gi/common/rc-sampling'];
export const DYNAMIC_GI_RC_HWRT_SAMPLING_WGSL = DYNAMIC_GI_RC_SAMPLING_WGSL;
export const DYNAMIC_GI_SURFACE_CACHE_COMMON_WGSL =
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/common'];
export const DYNAMIC_GI_SURFACE_CACHE_FINAL_SAMPLING_WGSL =
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/final-sampling'];
export const DYNAMIC_GI_SC_DIRECT_COMMON_WGSL =
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-common'];
const DYNAMIC_GI_LIGHT_MOD_HELPERS_WGSL = composeWgslModules([
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
]);

export const DYNAMIC_GI_RT_HELPERS_WGSL = composeWgslModules([
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_FINAL_SAMPLING_WGSL,
  DYNAMIC_GI_LIGHT_MOD_HELPERS_WGSL,
  DYNAMIC_GI_COMMON_WGSL_ASSETS['dynamic-gi/common/rt-helpers'],
]);

export const WGSL_DYNAMIC_GI_SC_CLEAR_UPDATE_CTX = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/clear-update-ctx'],
]);

export const WGSL_DYNAMIC_GI_SC_BUILD_PRIORITY_HIST = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/build-priority-hist'],
]);

export const WGSL_DYNAMIC_GI_SC_SELECT_BUCKET = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/select-bucket'],
]);

export const WGSL_DYNAMIC_GI_SC_BUILD_UPDATE_LIST = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/build-update-list'],
]);

export const WGSL_DYNAMIC_GI_SC_SPLICE_TILES = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/splice-tiles'],
]);

export const WGSL_DYNAMIC_GI_SC_TILE_DEPTH_RANGES = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/tile-depth-ranges'],
]);

export const WGSL_DYNAMIC_GI_SC_BUILD_LIGHT_TILES = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/build-light-tiles'],
]);

export const WGSL_DYNAMIC_GI_SC_SHADOW_MASK_ATTEN = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_LIGHT_MOD_HELPERS_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/shadow-mask-atten'],
]);

export const WGSL_DYNAMIC_GI_SC_DIRECT_HWRT = composeWgslModules([
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/direct-hwrt'],
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
]);

export const WGSL_DYNAMIC_GI_SC_BATCH_DIRECT = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_LIGHT_MOD_HELPERS_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/batch-direct'],
]);

export const WGSL_DYNAMIC_GI_SC_COMBINE = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/combine'],
]);

export const WGSL_DYNAMIC_GI_SC_FEEDBACK_COMPACT = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/feedback-compact'],
]);

export const WGSL_DYNAMIC_GI_WORLD_LIGHT_GRID_INJECT = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_COMMON_WGSL_ASSETS['dynamic-gi/common/world-light-grid-inject'],
]);

export const WGSL_DYNAMIC_GI_SC_RAD_TRACE = composeWgslModules([
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/radiosity-trace'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_FINAL_SAMPLING_WGSL,
]);

export const WGSL_DYNAMIC_GI_SC_RAD_FILTER = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/radiosity-filter'],
]);

export const WGSL_DYNAMIC_GI_SC_RAD_TO_SH = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/radiosity-to-sh'],
]);

export const WGSL_DYNAMIC_GI_SC_RAD_INTEGRATE = composeWgslModules([
  DYNAMIC_GI_SC_DIRECT_COMMON_WGSL,
  DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS['dynamic-gi/surface-cache/radiosity-integrate'],
]);

export const WGSL_DYNAMIC_GI_RC_CLEAR = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/clear'],
]);

export const WGSL_DYNAMIC_GI_RC_MARK_USED = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/mark-used'],
]);

export const WGSL_DYNAMIC_GI_RC_UPDATE_USED = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/update-used'],
]);

export const WGSL_DYNAMIC_GI_RC_ALLOC_HIST = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/alloc-hist'],
]);

export const WGSL_DYNAMIC_GI_RC_SELECT_BUCKET = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/select-bucket'],
]);

export const WGSL_DYNAMIC_GI_RC_ENQUEUE_TRACES = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/enqueue-traces'],
]);

export const WGSL_DYNAMIC_GI_RC_SETUP_INDIRECT = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/setup-indirect'],
]);

export const WGSL_DYNAMIC_GI_RC_GENERATE_TRACE_TILES = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/generate-trace-tiles'],
]);

export const WGSL_DYNAMIC_GI_RC_COMPACT_FAR_FIELD = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/compact-far-field'],
]);

export const WGSL_DYNAMIC_GI_RC_PROBE_OFFSET = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/probe-offset'],
]);

export const RT_CUSTOM_HIT_SHARED_WGSL = /* wgsl */ `
const RT_CUSTOM_MAX_BINS: u32 = 64u;
const RT_CUSTOM_LUT_OFFSET: u32 = 128u;
const RT_CUSTOM_BIN_NONE: u32 = 0xffffffffu;

struct RtCustomHitRecord {
  origin_hit_t: vec4<f32>,
  rd_cone: vec4<f32>,
  meta0: vec4<u32>,
  target_info: vec4<u32>,
  throughput_hitd: vec4<f32>,
  accum_rad_maxd: vec4<f32>,
};

struct RtEvalSurface {
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  normal_flags: vec4<u32>,
  subsurface: vec4<f32>,
  clearcoat_aniso: vec4<f32>,
};
`;

export const RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL = /* wgsl */ `
fn rt_lookup_custom_bin(mat_id: u32) -> u32 {
  let lut_len = atomicLoad(&s_custom_ctrl[3]);
  if (mat_id >= lut_len) {
    return RT_CUSTOM_BIN_NONE;
  }
  let idx = RT_CUSTOM_LUT_OFFSET + mat_id;
  if (idx >= arrayLength(&s_custom_ctrl)) {
    return RT_CUSTOM_BIN_NONE;
  }
  let bin = atomicLoad(&s_custom_ctrl[idx]);
  let num_bins = min(atomicLoad(&s_custom_ctrl[2]), RT_CUSTOM_MAX_BINS);
  return select(RT_CUSTOM_BIN_NONE, bin, bin < num_bins);
}

fn rt_enqueue_custom_hit(bin_id: u32, rec: RtCustomHitRecord) -> bool {
  let max_hits = min(atomicLoad(&s_custom_ctrl[1]), arrayLength(&s_custom_hits));
  if (max_hits == 0u || bin_id >= RT_CUSTOM_MAX_BINS) {
    return false;
  }
  let slot = atomicAdd(&s_custom_ctrl[0], 1u);
  if (slot >= max_hits) {
    return false;
  }
  s_custom_hits[slot] = rec;
  atomicAdd(&s_custom_ctrl[4u + bin_id], 1u);
  return true;
}
`;

export const WGSL_DYNAMIC_GI_RC_TRACE = composeWgslModules([
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/trace'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RT_CUSTOM_HIT_SHARED_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL,
]);

export const WGSL_DYNAMIC_GI_RC_TRACE_FAR_FIELD = composeWgslModules([
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/trace-far-field'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
]);

export const WGSL_DYNAMIC_GI_RC_FILTER = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/filter'],
]);

export const WGSL_DYNAMIC_GI_RC_FINALIZE = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS['dynamic-gi/radiance-cache/finalize'],
]);

// Compatibility aliases for existing test imports.
export const WGSL_DYNAMIC_GI_RC_UPDATE = WGSL_DYNAMIC_GI_RC_TRACE;
export const WGSL_DYNAMIC_GI_RC_SH = WGSL_DYNAMIC_GI_RC_FINALIZE;

export function computeSnappedRcOrigin(
  camPos: readonly [number, number, number],
  spacing: number,
  out: [number, number, number],
  clipmapRes = RC_CLIPMAP_RES,
): void {
  const half = clipmapRes >> 1;
  out[0] = Math.floor(camPos[0] / spacing) - half;
  out[1] = Math.floor(camPos[1] / spacing) - half;
  out[2] = Math.floor(camPos[2] / spacing) - half;
}

// Modular WGSL compute & raster shaders for DynamicGi HWRT Screen-Probe GI,
// HZB Screen-Space Tracing, Short-Range GTAO, 6x6+2 Octahedral Irradiance, Mipmapped Rough
// Specular, Velocity-Aware FastUpdateMode, and Dual-Reprojection GGX Reflections.

export const SP_TILE_SIZE = 16;
export const SP_OCT_RES = 8;
export const SP_OCT_MIP_TILE = 16; // 8x8 inner + 4px octahedral border at mip0; 8/4 tiles at mip1/mip2
export const HZB_MIP_COUNT = 4;

const SCREEN_SPACE_TRACE_WGSL =
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/screen-space-trace'];
const GGX_VNDF_WGSL = DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/ggx-vndf'];
export const DYNAMIC_GI_GGX_VNDF_WGSL = GGX_VNDF_WGSL;

export const WGSL_DYNAMIC_GI_HZB_BUILD = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/hzb-build'],
]);

export const WGSL_DYNAMIC_GI_DEFERRED_GBUF_UNPACK = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/deferred-gbuf-unpack'],
]);

export const WGSL_DYNAMIC_GI_SHORT_RANGE_AO = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/short-range-ao'],
]);

export const WGSL_DYNAMIC_GI_SHORT_RANGE_AO_HWRT = composeWgslModules([
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/short-range-ao-hwrt'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
]);

export const WGSL_DYNAMIC_GI_SHORT_RANGE_AO_TEMPORAL = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/short-range-ao-temporal'],
]);

export const WGSL_DYNAMIC_GI_SP_PLACE_UNIFORM = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/place-uniform'],
]);

export const WGSL_DYNAMIC_GI_SP_ADAPTIVE_SPAWN = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/adaptive-spawn'],
]);

export const WGSL_DYNAMIC_GI_SP_GATHER = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  SCREEN_SPACE_TRACE_WGSL,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/gather'],
]);

export const WGSL_DYNAMIC_GI_SP_SETUP_INDIRECT = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/setup-indirect'],
]);

export const WGSL_DYNAMIC_GI_SP_TRACE_HWRT = composeWgslModules([
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/trace-hwrt'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RT_CUSTOM_HIT_SHARED_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL,
]);

export const WGSL_DYNAMIC_GI_SP_COMPOSITE_OCT = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/composite-oct'],
]);

export const WGSL_DYNAMIC_GI_SP_FILTER_OCT = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/filter-oct'],
]);

export const WGSL_DYNAMIC_GI_SP_PROJECT_SH = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/project-sh'],
]);

export const WGSL_DYNAMIC_GI_SP_OCT_MIP = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/oct-mip'],
]);

export const WGSL_DYNAMIC_GI_GI_RESOLVE = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  GGX_VNDF_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/gi-resolve'],
]);

export const WGSL_DYNAMIC_GI_REFL_CLASSIFY_TILES = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-classify-tiles'],
]);

export const WGSL_DYNAMIC_GI_REFL_TRACE_V2 = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  SCREEN_SPACE_TRACE_WGSL,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-trace-v2'],
]);

export const WGSL_DYNAMIC_GI_REFL_TRACE_HWRT = composeWgslModules([
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-trace-hwrt'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  RT_CUSTOM_HIT_SHARED_WGSL,
  GGX_VNDF_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL,
]);

export const WGSL_DYNAMIC_GI_REFL_RESOLVE = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-resolve'],
]);

export const WGSL_DYNAMIC_GI_REFL_DENOISE = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-denoise'],
]);

export const WGSL_DYNAMIC_GI_REFL_SPATIAL = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/refl-spatial'],
]);

export const WGSL_DYNAMIC_GI_COMPOSITE_V2 = composeWgslModules([
  DYNAMIC_GI_FULLSCREEN_VS,
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/composite-v2'],
]);

export const WGSL_DYNAMIC_GI_TRANSLUCENCY_VOLUME = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS['dynamic-gi/screen-probe/translucency-volume'],
]);

export const DYNAMIC_GI_TV_COMMON_WGSL =
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/common'];

export const WGSL_DYNAMIC_GI_TV_MARK_RC = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_TV_COMMON_WGSL,
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/mark-rc'],
]);

export const WGSL_DYNAMIC_GI_TV_TRACE_HWRT = composeWgslModules([
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/trace-hwrt'],
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RT_HELPERS_WGSL,
  DYNAMIC_GI_TV_COMMON_WGSL,
]);

export const WGSL_DYNAMIC_GI_TV_INTERPOLATE_RC = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_RC_SAMPLING_WGSL,
  DYNAMIC_GI_TV_COMMON_WGSL,
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/interpolate-rc'],
]);

export const WGSL_DYNAMIC_GI_TV_SPATIAL_FILTER = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_TV_COMMON_WGSL,
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/spatial-filter'],
]);

export const WGSL_DYNAMIC_GI_TV_INTEGRATE = composeWgslModules([
  DYNAMIC_GI_SHARED_COMMON_WGSL,
  DYNAMIC_GI_TV_COMMON_WGSL,
  DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS['dynamic-gi/translucency-volume/integrate'],
]);
