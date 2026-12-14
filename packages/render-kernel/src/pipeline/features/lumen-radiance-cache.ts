import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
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

export const LUMEN_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['features__lumen_radiance_cache/001'];
export const LUMEN_SHARED_COMMON_WGSL = PIPELINE_WGSL_ASSETS['features__lumen_radiance_cache/002'];
export const LUMEN_RC_SAMPLING_WGSL = PIPELINE_WGSL_ASSETS['features__lumen_radiance_cache/003'];
export const LUMEN_RC_HWRT_SAMPLING_WGSL = LUMEN_RC_SAMPLING_WGSL;
export const LUMEN_RT_HELPERS_WGSL = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/004'
].replaceAll('__FX_TPL_0__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_RC_CLEAR = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/005'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_MARK_USED = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/006'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_UPDATE_USED = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/007'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ALLOC_HIST = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/008'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SELECT_BUCKET = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/009'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ENQUEUE_TRACES = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/010'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SETUP_INDIRECT = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/011'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_PROBE_OFFSET = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/012'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_TRACE = PIPELINE_WGSL_ASSETS['features__lumen_radiance_cache/013']
  .replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL));

export const WGSL_LUMEN_RC_FILTER = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/014'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_FINALIZE = PIPELINE_WGSL_ASSETS[
  'features__lumen_radiance_cache/015'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

// Compatibility aliases for existing test imports.
export const WGSL_LUMEN_RC_UPDATE = WGSL_LUMEN_RC_TRACE;
export const WGSL_LUMEN_RC_SH = WGSL_LUMEN_RC_FINALIZE;

export function computeSnappedRcOrigin(
  camPos: readonly [number, number, number],
  spacing: number,
  out: [number, number, number],
): void {
  const half = RC_CLIPMAP_RES >> 1;
  out[0] = Math.floor(camPos[0] / spacing) - half;
  out[1] = Math.floor(camPos[1] / spacing) - half;
  out[2] = Math.floor(camPos[2] / spacing) - half;
}
