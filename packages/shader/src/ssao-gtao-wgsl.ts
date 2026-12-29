import hdrpSsaoSource from './hdrp-ssao.wgsl?raw';
import {
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  FULLSCREEN_COMMON_WGSL,
  preprocessWgsl,
  SCENE_TEMPORAL_BODY,
  STANDARD_GBUFFER_V2_BODY,
  stripBindings,
  wgslSection,
} from './hzb-ssr-common-wgsl.js';

// 3. HDRP SSAO & GTAO (hdrp-ssao.wgsl + hdrp-gtao-compute.wgsl)
// ---------------------------------------------------------------------------

const HDRP_SSAO_CLEAN = stripBindings(preprocessWgsl(hdrpSsaoSource));

const HDRP_SSAO_STRUCT_AND_VS = [
  wgslSection(HDRP_SSAO_CLEAN, 'struct SsaoUniform {', 'fn ssaoSurfaceValid('),
  wgslSection(HDRP_SSAO_CLEAN, 'struct SsaoVsOut {', 'fn gtaoSliceIntegral('),
].join('\n');

const HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS = wgslSection(
  HDRP_SSAO_CLEAN,
  'struct ScreenSsaoUniform {',
  'fn screenSsaoNormalData(',
);

export function buildForwardSsaoUpsampleWgsl(fragment: string): string {
  return [
    FULLSCREEN_COMMON_WGSL,
    HDRP_SSAO_STRUCT_AND_VS,
    wgslSection(
      HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
      'struct ScreenSsaoUniform {',
      'fn screenSsaoPositionAtDistance(',
    ),
    fragment,
  ].join('\n');
}

const HDRP_SCREEN_SSAO_NORMAL_DATA = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoNormalData(',
  'fn screenSsaoDownsample(',
);

const HDRP_SCREEN_SSAO_DOWNSAMPLE = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoDownsample(',
  'fn screenSsaoPattern(',
);

const HDRP_SCREEN_SSAO_CORE = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoPattern(',
  '@fragment\nfn fs_ssao_full_depth(',
);

/**
 * Deferred HDRP Screen SSAO full-normal (`vs_ssao`, `fs_ssao_full_normal`),
 * consuming GBuffer `gbuffer_normal` (`rg32uint`), `hdr_depth`, and shared HZB `ssaoFurthestDepth`.
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32), 3=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoPattern(', 'fn screenSsaoCombine('),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoQuad('),
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_normal(',
    '@fragment\nfn fs_ssao_full_normal_upsample(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO half-res setup (`vs_ssao`, `fs_ssao_setup`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32).
 */
export const HDRP_SCREEN_SSAO_SETUP_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenAoResolvedAtPixel(',
  ),
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup_coarse(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO quarter-res coarse setup (`vs_ssao`, `fs_ssao_setup_coarse`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32).
 */
export const HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    '@fragment\nfn fs_ssao_setup_coarse(',
    '@fragment\nfn fs_ssao_setup_depth(',
  ),
].join('\n');

/**
 * Forward Screen SSAO half-res depth-only setup (`vs_ssao`, `fs_ssao_setup_depth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth).
 */
export const HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenAoResolvedAtPixel(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup(',
  ),
  wgslSection(HDRP_SCREEN_SSAO_DOWNSAMPLE, '@fragment\nfn fs_ssao_setup_depth('),
].join('\n');

/**
 * Deferred HDRP Screen SSAO coarse (`vs_ssao`, `fs_ssao_coarse`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32), 2=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_SSAO_COARSE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoPattern(', 'fn screenSsaoCombine('),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoQuad('),
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_coarse(',
    '@fragment\nfn fs_ssao_coarse_upsample(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO coarse with quarter-res upsample (`vs_ssao`, `fs_ssao_coarse_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32), 2=ssaoFurthestDepth(f32),
 *                 3=ssaoCoarseSetup(f32), 4=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_COARSE_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_coarse_upsample(',
    '@fragment\nfn fs_ssao_full_depth_upsample(',
  ),
].join('\n');

/**
 * Forward Screen SSAO full-depth with half-res coarse upsample (`vs_ssao`, `fs_ssao_full_depth_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32),
 *                 3=ssaoCoarseSetup(f32), 4=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseVisibility : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_depth_upsample(',
    '@fragment\nfn fs_ssao_smooth(',
  ),
].join('\n');

/**
 * Screen SSAO plane-predicted 5x5 depth-aware smooth filter (`vs_ssao`, `fs_ssao_smooth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_SMOOTH_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, '@fragment\nfn fs_ssao_smooth(', 'fn screenAoPixel('),
].join('\n');

/**
 * Deferred HDRP Screen SSAO full-normal with coarse upsample (`vs_ssao`, `fs_ssao_full_normal_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32),
 *                 3=ssaoFurthestDepth(f32), 4=ssaoCoarseSetup(f32), 5=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(5) var ssaoCoarseVisibility : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_normal_upsample(',
    '@fragment\nfn fs_ssao_coarse(',
  ),
].join('\n');

const HDRP_GTAO_RAW_DEPTH_SECTION = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenAoPixel(',
  'fn screenGtaoNormal(',
);

const HDRP_GTAO_RAW_SECTION = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenAoPixel(',
  'fn screenGtaoDepthAt(',
);

/**
 * Deferred HDRP Screen GTAO depth-only raw calculation (`vs_ssao`, `fs_gtao_depth`),
 * consuming `hdr_depth` and shared HZB `ssaoFurthestDepth` (no GBuffer normals).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_GTAO_RAW_DEPTH_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_gtao_depth(',
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_depth(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO depth-only compute calculation (`cs_gtao_depth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32),
 *                 3=gtaoRawOutput(rgba8unorm storage).
 */
export const HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoRawOutput : texture_storage_2d<rgba8unorm, write>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_GTAO_RAW_DEPTH_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_depth(',
    '@fragment\nfn fs_gtao_normal(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO raw calculation (`vs_ssao`, `fs_gtao_normal`, `cs_gtao_normal`),
 * consuming GBuffer `gbuffer_normal` (`rg32uint`), `hdr_depth`, and shared HZB `ssaoFurthestDepth`.
 * Dense bindings (raster): 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32), 3=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_GTAO_RAW_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_gtao_normal(',
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_normal(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO compute calculation (`cs_gtao_normal`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32),
 *                 3=ssaoFurthestDepth(f32), 4=gtaoRawOutput(rgba8unorm storage).
 */
export const HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoRawOutput : texture_storage_2d<rgba8unorm, write>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_GTAO_RAW_SECTION,
  wgslSection(HDRP_SSAO_CLEAN, '@compute @workgroup_size(8, 8)\nfn cs_gtao_normal('),
].join('\n');

/**
 * HDRP Screen GTAO spatial bilateral filter (`vs_ssao`, `fs_gtao_spatial`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_GTAO_SPATIAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoDepthAt(', 'fn screenAoBilinear('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with camera-only motion (`vs_ssao`, `fs_gtao_temporal`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32), 3=gtaoPrevious(f32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', 'fn screenGtaoPackedMotion('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with GBuffer scene-data temporal velocity (`vs_ssao`, `fs_gtao_temporal_scene_data`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32),
 *                 3=gtaoPrevious(f32), 4=gtaoSceneData(f32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoSceneData : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', '@fragment\nfn fs_gtao_temporal('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoSceneDataMotion(', '@fragment\nfn fs_gtao_resolve('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with packed `r32uint` velocity (`vs_ssao`, `fs_gtao_temporal_velocity`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32),
 *                 3=gtaoPrevious(f32), 4=gtaoVelocity(u32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_VELOCITY_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  SCENE_TEMPORAL_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoVelocity : texture_2d<u32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', '@fragment\nfn fs_gtao_temporal('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoPackedMotion(', 'fn screenGtaoSceneDataMotion('),
].join('\n');

/**
 * Screen GTAO depth-aware 4-tap bilateral upsample (`vs_ssao`, `fs_gtao_resolve`),
 * used only when `downsample === true`.
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_GTAO_RESOLVE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, '@fragment\nfn fs_gtao_resolve(', '@fragment\nfn fs_gtao_depth('),
].join('\n');

// Forward-path depth-only HDRP SSAO (UE bandwidth-cut #3498: half-res rgba8unorm
// visibility + packed octahedral world normal -> 5x5 bilateral blur -> r8unorm,
// preserving #5763 exact half-texel-center depth reconstruction).
const HDRP_DEPTH_CALC_BASE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> ssao_uniform : SsaoUniform;',
  '@group(0) @binding(1) var<uniform> ssao_kernel : array<vec4<f32>, 64>;',
  '@group(0) @binding(2) var ssao_noise_texture : texture_2d<f32>;',
  '@group(0) @binding(3) var ssao_noise_sampler : sampler;',
  '@group(0) @binding(4) var hdr_depth : texture_depth_2d;',
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoDepth(', 'struct SsaoVsOut {'),
  wgslSection(HDRP_SSAO_CLEAN, 'fn gtaoSliceIntegral(', 'fn gtaoVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoAxisDelta(', 'fn hemisphereVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn hemisphereVisibilityAt(', 'fn gtaoRawVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoIntensity(', 'fn ssaoBlurDepth('),
].join('\n');

/**
 * Forward HDRP depth-only AO calc (`vs_ssao`, `fs_ssao_calc_depth`), outputting
 * `rgba8unorm` (R = visibility, GB = encoded world normal, A = 1.0) per `#3498`
 * and preserving `#5763` half-texel-center depth reconstruction.
 * Dense bindings: 0=ssao_uniform, 1=ssao_kernel, 2=ssao_noise_texture, 3=ssao_noise_sampler, 4=hdr_depth.
 */
export const HDRP_SSAO_DEPTH_CALC_WGSL = HDRP_DEPTH_CALC_BASE_WGSL;

/** Multisampled depth variant of `HDRP_SSAO_DEPTH_CALC_WGSL` (4x MSAA forward depth). */
export const HDRP_SSAO_DEPTH_CALC_MSAA_WGSL = HDRP_DEPTH_CALC_BASE_WGSL.replace(
  'var hdr_depth : texture_depth_2d;',
  'var hdr_depth : texture_depth_multisampled_2d;',
);

const HDRP_DEPTH_BLUR_BASE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> ssao_uniform : SsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoRaw : texture_2d<f32>;',
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoDepth(', 'struct SsaoVsOut {'),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoBlurDepth(', 'fn ssaoViewZ('),
].join('\n');

/**
 * Forward HDRP 5x5 depth-plane bilateral blur (`vs_ssao`, `fs_ssao_blur_depth`) -> `r8unorm`.
 * Dense bindings: 0=ssao_uniform, 1=hdr_depth, 2=ssaoRaw.
 */
export const HDRP_SSAO_DEPTH_BLUR_WGSL = HDRP_DEPTH_BLUR_BASE_WGSL;

/** Multisampled depth variant of `HDRP_SSAO_DEPTH_BLUR_WGSL`. */
export const HDRP_SSAO_DEPTH_BLUR_MSAA_WGSL = HDRP_DEPTH_BLUR_BASE_WGSL.replace(
  'var hdr_depth : texture_depth_2d;',
  'var hdr_depth : texture_depth_multisampled_2d;',
);

/**
 * Forward HDRP AO modulate pass (`vs_ssao`, `fs_ao_modulate`) for forward scenes without
 * `forwardScreenShadow` (when `forwardScreenShadow` is active, AO is packed into channel A per `#5353`).
 * Dense bindings: 0=t_hdr, 1=t_ao, 2=s_lin.
 */
export const HDRP_AO_MODULATE_WGSL = /* wgsl */ `
${FULLSCREEN_COMMON_WGSL}
@group(0) @binding(0) var t_hdr : texture_2d<f32>;
@group(0) @binding(1) var t_ao : texture_2d<f32>;
@group(0) @binding(2) var s_lin : sampler;

@vertex
fn vs_ssao(@builtin(vertex_index) vertex_index : u32) -> FullscreenOutput {
  return fullscreen_triangle(vertex_index);
}

@fragment
fn fs_ao_modulate(in : FullscreenOutput) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_hdr, 0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), dims - 1);
  let hdr = textureLoad(t_hdr, px, 0);
  let ao = textureSampleLevel(t_ao, s_lin, in.uv, 0.0).r;
  return vec4<f32>(hdr.rgb * ao, hdr.a);
}
`;
