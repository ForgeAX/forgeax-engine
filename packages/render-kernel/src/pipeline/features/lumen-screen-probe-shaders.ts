import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Modular WGSL compute & raster shaders for UE 5.8.1-grounded Lumen HWRT Screen-Probe GI,
// Multi-Mip Closest-HZB, Bent-Normal Short-Range GTAO, Adaptive Screen Probes, Wave-Compacted
// HWRT with Sparse RC 2*sqrt(3)*CellSize Cutoff, SH3 -> 6x6+2 Octahedral Irradiance, Mipmapped
// Rough Specular, Velocity-Aware FastUpdateMode, and Dual-Reprojection GGX Reflections.

import {
  LUMEN_FULLSCREEN_VS,
  LUMEN_RC_SAMPLING_WGSL,
  LUMEN_RT_HELPERS_WGSL,
  LUMEN_SHARED_COMMON_WGSL,
} from './lumen-radiance-cache.js';

export const SP_TILE_SIZE = 16;
export const SP_OCT_RES = 8;
export const SP_OCT_MIP_TILE = 16; // 8x8 inner + 4px octahedral border at mip0; 8/4 tiles at mip1/mip2
export const HZB_MIP_COUNT = 4;

const SCREEN_SPACE_TRACE_WGSL = PIPELINE_WGSL_ASSETS['features__lumen_screen_probe_shaders/001'];
const GGX_VNDF_WGSL = PIPELINE_WGSL_ASSETS['features__lumen_screen_probe_shaders/002'];
const common = String(LUMEN_SHARED_COMMON_WGSL);

export const WGSL_LUMEN_HZB_BUILD = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/003'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SHORT_RANGE_AO = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/013'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/014'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_PLACE_UNIFORM = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/015'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_ADAPTIVE_SPAWN = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/016'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_GATHER = PIPELINE_WGSL_ASSETS['features__lumen_screen_probe_shaders/004']
  .replaceAll('__FX_TPL_0__', common)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_SP_SETUP_INDIRECT = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/017'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_TRACE_HWRT = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/018'
]
  .replaceAll('__FX_TPL_0__', common)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL));

export const WGSL_LUMEN_SP_COMPOSITE_OCT = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/019'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_FILTER_OCT = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/005'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_PROJECT_SH = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/006'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_SP_OCT_MIP = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/007'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_GI_RESOLVE = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/008'
]
  .replaceAll('__FX_TPL_0__', common)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', String(GGX_VNDF_WGSL));

export const WGSL_LUMEN_REFL_TRACE_V2 = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/009'
]
  .replaceAll('__FX_TPL_0__', common)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_REFL_TRACE_HWRT = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/020'
]
  .replaceAll('__FX_TPL_0__', common)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL));

export const WGSL_LUMEN_REFL_RESOLVE = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/021'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_REFL_DENOISE = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/010'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_REFL_SPATIAL = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/011'
].replaceAll('__FX_TPL_0__', common);

export const WGSL_LUMEN_COMPOSITE_V2 = PIPELINE_WGSL_ASSETS[
  'features__lumen_screen_probe_shaders/012'
]
  .replaceAll('__FX_TPL_0__', String(LUMEN_FULLSCREEN_VS))
  .replaceAll('__FX_TPL_1__', common);
