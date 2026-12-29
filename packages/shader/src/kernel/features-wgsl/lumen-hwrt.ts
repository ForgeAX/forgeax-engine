import {
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
} from '../../embedded-wgsl.js';
import { LUMEN_COMMON_WGSL_ASSETS } from '../wgsl-slices/lumen-common.js';
import { LUMEN_RADIANCE_CACHE_WGSL_ASSETS } from '../wgsl-slices/lumen-radiance-cache.js';
import { LUMEN_SCREEN_PROBE_WGSL_ASSETS } from '../wgsl-slices/lumen-screen-probe.js';
import { LUMEN_SURFACE_CACHE_WGSL_ASSETS } from '../wgsl-slices/lumen-surface-cache.js';
import { LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS } from '../wgsl-slices/lumen-translucency-volume.js';

// --- Lumen Radiance Cache & Screen Probe Shaders ---
// UE 5.8.1 Sparse Indirection 4-Clipmap World-Space Radiance Cache (`@forgeax/engine-render-kernel`):
//   - 4 center-aligned cubic clipmaps (48^3 cells each, 2x geometric spacing: 1.04m -> +-25m .. 8.32m -> +-200m)
//   - Flat 3D-indexed ping-pong storage buffer indirection tables (1.77 MB each, 100% WebGPU/Metal/DX12/Vulkan portable)
//   - 8,192-probe physical 2D pool (128x64) with LIFO FreeList + LRU eviction + 16-bucket log2 priority budget
//   - Clarberg equal-area 16x16 octahedral radiance (8x8 burst downsample on cold-start Bucket 0)
//   - GBuffer anti-wall ProbeWorldOffset (+-0.25 CellSize)
//   - Indirect-dispatched HWRT trace -> 6-neighbor bidirectional filter -> fused 16x16+2 final radiance /
//     16x16+2 Chebyshev occlusion / 6x6+2 cosine irradiance atlas + ProbeValid (<10% backfaces)
//   - Zero secondary LOS rays: UE parallax correction with exact solid-angle CorrectionFactor.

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

export const LUMEN_FULLSCREEN_VS = LUMEN_COMMON_WGSL_ASSETS['lumen/common/fullscreen-vs'];
export const LUMEN_SHARED_COMMON_WGSL = LUMEN_COMMON_WGSL_ASSETS['lumen/common/shared-common'];
export const LUMEN_RC_SAMPLING_WGSL = LUMEN_COMMON_WGSL_ASSETS['lumen/common/rc-sampling'];
export const LUMEN_RC_HWRT_SAMPLING_WGSL = LUMEN_RC_SAMPLING_WGSL;
export const LUMEN_SURFACE_CACHE_COMMON_WGSL =
  LUMEN_SURFACE_CACHE_WGSL_ASSETS['lumen/surface-cache/common'];
export const LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL =
  LUMEN_SURFACE_CACHE_WGSL_ASSETS['lumen/surface-cache/final-sampling'];
export const LUMEN_SC_DIRECT_COMMON_WGSL =
  LUMEN_SURFACE_CACHE_WGSL_ASSETS['lumen/surface-cache/direct-common'];
const LUMEN_LIGHT_MOD_HELPERS_WGSL = `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`;

export const LUMEN_RT_HELPERS_WGSL = LUMEN_COMMON_WGSL_ASSETS['lumen/common/rt-helpers']
  .replaceAll('__FX_TPL_0__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', LUMEN_LIGHT_MOD_HELPERS_WGSL);

const scDirectCommon = String(LUMEN_SC_DIRECT_COMMON_WGSL);

export const WGSL_LUMEN_SC_CLEAR_UPDATE_CTX = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/clear-update-ctx'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_PRIORITY_HIST = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/build-priority-hist'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SELECT_BUCKET = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/select-bucket'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_UPDATE_LIST = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/build-update-list'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SPLICE_TILES = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/splice-tiles'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_TILE_DEPTH_RANGES = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/tile-depth-ranges'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_LIGHT_TILES = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/build-light-tiles'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SHADOW_MASK_ATTEN = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/shadow-mask-atten'
]
  .replaceAll('__FX_TPL_0__', scDirectCommon)
  .replaceAll('__FX_TPL_1__', LUMEN_LIGHT_MOD_HELPERS_WGSL);

export const WGSL_LUMEN_SC_DIRECT_HWRT = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/direct-hwrt'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BATCH_DIRECT = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/batch-direct'
]
  .replaceAll('__FX_TPL_0__', scDirectCommon)
  .replaceAll('__FX_TPL_1__', LUMEN_LIGHT_MOD_HELPERS_WGSL);

export const WGSL_LUMEN_SC_COMBINE = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/combine'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_FEEDBACK_COMPACT = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/feedback-compact'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_WORLD_LIGHT_GRID_INJECT = LUMEN_COMMON_WGSL_ASSETS[
  'lumen/common/world-light-grid-inject'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_SC_RAD_TRACE = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-trace'
]
  .replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL));

export const WGSL_LUMEN_SC_RAD_FILTER = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-filter'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_RAD_TO_SH = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-to-sh'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_RAD_INTEGRATE = LUMEN_SURFACE_CACHE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-integrate'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_RC_CLEAR = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/clear'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_MARK_USED = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/mark-used'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_UPDATE_USED = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/update-used'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ALLOC_HIST = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/alloc-hist'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SELECT_BUCKET = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/select-bucket'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ENQUEUE_TRACES = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/enqueue-traces'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SETUP_INDIRECT = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/setup-indirect'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_GENERATE_TRACE_TILES = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/generate-trace-tiles'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_COMPACT_FAR_FIELD = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/compact-far-field'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_PROBE_OFFSET = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/probe-offset'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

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

export const WGSL_LUMEN_RC_TRACE = LUMEN_RADIANCE_CACHE_WGSL_ASSETS['lumen/radiance-cache/trace']
  .replaceAll('__FX_TPL_0__', `${String(LUMEN_SHARED_COMMON_WGSL)}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  );

export const WGSL_LUMEN_RC_TRACE_FAR_FIELD = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/trace-far-field'
]
  .replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL));

export const WGSL_LUMEN_RC_FILTER = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/filter'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_FINALIZE = LUMEN_RADIANCE_CACHE_WGSL_ASSETS[
  'lumen/radiance-cache/finalize'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

// Compatibility aliases for existing test imports.
export const WGSL_LUMEN_RC_UPDATE = WGSL_LUMEN_RC_TRACE;
export const WGSL_LUMEN_RC_SH = WGSL_LUMEN_RC_FINALIZE;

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

// Modular WGSL compute & raster shaders for UE 5.8.1-grounded Lumen HWRT Screen-Probe GI,
// HZB Screen-Space Tracing, Short-Range GTAO, 6x6+2 Octahedral Irradiance, Mipmapped Rough
// Specular, Velocity-Aware FastUpdateMode, and Dual-Reprojection GGX Reflections.

export const SP_TILE_SIZE = 16;
export const SP_OCT_RES = 8;
export const SP_OCT_MIP_TILE = 16; // 8x8 inner + 4px octahedral border at mip0; 8/4 tiles at mip1/mip2
export const HZB_MIP_COUNT = 4;

const SCREEN_SPACE_TRACE_WGSL =
  LUMEN_SCREEN_PROBE_WGSL_ASSETS['lumen/screen-probe/screen-space-trace'];
const GGX_VNDF_WGSL = LUMEN_SCREEN_PROBE_WGSL_ASSETS['lumen/screen-probe/ggx-vndf'];
export const LUMEN_GGX_VNDF_WGSL = GGX_VNDF_WGSL;
const LUMEN_COMMON_WGSL = String(LUMEN_SHARED_COMMON_WGSL);

export const WGSL_LUMEN_HZB_BUILD = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/hzb-build'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_DEFERRED_GBUF_UNPACK = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/deferred-gbuf-unpack'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SHORT_RANGE_AO = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/short-range-ao'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SHORT_RANGE_AO_HWRT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/short-range-ao-hwrt'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/short-range-ao-temporal'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_PLACE_UNIFORM = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/place-uniform'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_ADAPTIVE_SPAWN = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/adaptive-spawn'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_GATHER = LUMEN_SCREEN_PROBE_WGSL_ASSETS['lumen/screen-probe/gather']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_SP_SETUP_INDIRECT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/setup-indirect'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_TRACE_HWRT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/trace-hwrt'
]
  .replaceAll('__FX_TPL_0__', `${LUMEN_COMMON_WGSL}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  );

export const WGSL_LUMEN_SP_COMPOSITE_OCT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/composite-oct'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_FILTER_OCT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/filter-oct'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_PROJECT_SH = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/project-sh'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_OCT_MIP = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/oct-mip'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_GI_RESOLVE = LUMEN_SCREEN_PROBE_WGSL_ASSETS['lumen/screen-probe/gi-resolve']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', String(GGX_VNDF_WGSL));

export const WGSL_LUMEN_REFL_CLASSIFY_TILES = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-classify-tiles'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_TRACE_V2 = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-trace-v2'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_REFL_TRACE_HWRT = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-trace-hwrt'
]
  .replaceAll('__FX_TPL_0__', `${LUMEN_COMMON_WGSL}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  )
  .replaceAll('__FX_TPL_2__', String(GGX_VNDF_WGSL));

export const WGSL_LUMEN_REFL_RESOLVE = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-resolve'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_DENOISE = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-denoise'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_SPATIAL = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/refl-spatial'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_COMPOSITE_V2 = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/composite-v2'
]
  .replaceAll('__FX_TPL_0__', String(LUMEN_FULLSCREEN_VS))
  .replaceAll('__FX_TPL_1__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_TRANSLUCENCY_VOLUME = LUMEN_SCREEN_PROBE_WGSL_ASSETS[
  'lumen/screen-probe/translucency-volume'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL));

export const LUMEN_TV_COMMON_WGSL =
  LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS['lumen/translucency-volume/common'];

export const WGSL_LUMEN_TV_MARK_RC = LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS[
  'lumen/translucency-volume/mark-rc'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_TRACE_HWRT = LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS[
  'lumen/translucency-volume/trace-hwrt'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_INTERPOLATE_RC = LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS[
  'lumen/translucency-volume/interpolate-rc'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_SPATIAL_FILTER = LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS[
  'lumen/translucency-volume/spatial-filter'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_INTEGRATE = LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS[
  'lumen/translucency-volume/integrate'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));
