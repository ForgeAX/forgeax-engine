import {
  applyCustomGroup1Wgsl,
  buildStandardVertexWgsl,
  KERNEL_WGSL_ALPHA_HASH,
  KERNEL_WGSL_SPECULAR_AA,
  KERNEL_WGSL_STANDARD_GBUFFER,
} from './core-pipeline-wgsl.js';
import {
  ATMOSPHERE_BACKGROUND_WGSL,
  BARREL_DISTORTION_WGSL,
  BLOOM_FILTER_WGSL,
  CAPSULE_SHADOW_WGSL,
  DECAL_PROJECT_DEPTH_WGSL,
  DECAL_PROJECT_WGSL,
  GPU_DRIVEN_OCCLUSION_CULL_WGSL,
  HZB_OCCLUSION_DOWNSAMPLE_WGSL,
  HZB_OCCLUSION_MIP0_WGSL,
  LIGHT_FUNCTION_PROJECTION_WGSL,
  LIGHT_MODIFIER_PROJECTION_WGSL,
  PIPELINE_WGSL_ASSETS,
  preprocessWgslDefines,
  SCENE_TEMPORAL_WGSL,
  STANDARD_GBUFFER_WGSL,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_WGSL,
  SURFACE_GEOMETRY_NORMAL_WGSL,
  TBN_NORMAL_BUMP_WGSL,
} from './shader-deps.js';
import {
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelFxaaShader,
  kernelPbrBindings,
  kernelWgslTransformUv,
} from './shared-pbr-wgsl.js';

// --- Analytic Fog ---
export const ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL =
  PIPELINE_WGSL_ASSETS['atmosphere/analytic-fog/reverse-z-linear-depth'];
const ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE = PIPELINE_WGSL_ASSETS[
  'atmosphere/analytic-fog/view-and-math'
].replaceAll('__FX_TPL_0__', String(ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL));
const ANALYTIC_FOG_VIEW_AND_MATH_WGSL = preprocessWgslDefines(
  ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE,
  new Set(),
);
const ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL = preprocessWgslDefines(
  ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE,
  new Set(['LIGHT_SHAFT_OCCLUSION']),
);
export const ANALYTIC_FOG_1X_WGSL = PIPELINE_WGSL_ASSETS['atmosphere/analytic-fog/1-x'].replaceAll(
  '__FX_TPL_0__',
  ANALYTIC_FOG_VIEW_AND_MATH_WGSL,
);
export const ANALYTIC_FOG_MSAA_WGSL = PIPELINE_WGSL_ASSETS[
  'atmosphere/analytic-fog/msaa'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_WGSL);
export const ANALYTIC_FOG_1X_OCCLUSION_WGSL = PIPELINE_WGSL_ASSETS[
  'atmosphere/analytic-fog/1-x'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL);
export const ANALYTIC_FOG_MSAA_OCCLUSION_WGSL = PIPELINE_WGSL_ASSETS[
  'atmosphere/analytic-fog/msaa'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL);

// --- Bloom Kernels ---
export const WGSL_KERNEL_BLOOM_PREFILTER = PIPELINE_WGSL_ASSETS['post/bloom/prefilter']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
  .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL));

// --- Deferred Visible Surface ---
const PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL =
  PIPELINE_WGSL_ASSETS['core/passes/temporal-group3-structs'];

function deferredGbufferVisibleSurfaceShader(
  skinned: boolean,
  untextured: boolean,
  usePrimitiveIndex = true,
): string {
  const bindings = untextured
    ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
        skinned,
        extraVec4Count: 0,
        customGroup1BindingsWgsl: '',
        fsSurfaceWgsl: '',
      })
    : kernelPbrBindings(skinned);

  const textureSamplingBlock = untextured
    ? PIPELINE_WGSL_ASSETS['post/shared/gbuffer-untextured-sample']
    : PIPELINE_WGSL_ASSETS['post/shared/gbuffer-textured-sample'];

  const normalPerturbBlock = untextured
    ? ''
    : PIPELINE_WGSL_ASSETS['post/shared/normal-perturb-block'];

  const vsExtra = skinned
    ? `  out.vs_meta = vec2<u32>(0u, 3u);
  out.clip_delta = (u_temporal_view.curr_vp - u_temporal_view.prev_vp) * wp;`
    : PIPELINE_WGSL_ASSETS['post/shared/vs-extra'];

  const vertexWgsl = buildStandardVertexWgsl(skinned, {
    skinned,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    extraVaryings: [
      { name: 'vs_meta', type: 'vec2<u32>', interpolate: 'flat' },
      { name: 'clip_delta', type: 'vec4<f32>' },
    ],
    vsExtraVaryingsWgsl: vsExtra,
  });

  const emitPrimitiveIndex = !skinned && usePrimitiveIndex;
  const entryPoint = skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer';
  const fragParams = emitPrimitiveIndex
    ? 'in: VsOut, @builtin(front_facing) is_front: bool, @builtin(primitive_index) prim_idx: u32'
    : 'in: VsOut, @builtin(front_facing) is_front: bool';
  const visibleSurfaceExpr = skinned
    ? 'vec4<u32>(0u, 0u, 0u, 0u)'
    : PIPELINE_WGSL_ASSETS['post/shared/visible-surface-expr'].replaceAll(
        '__FX_TPL_0__',
        String(emitPrimitiveIndex ? 'prim_idx' : '0u'),
      );

  return PIPELINE_WGSL_ASSETS['lighting/deferred/visible-surface-expr']
    .replaceAll('__FX_TPL_0__', String(emitPrimitiveIndex ? 'enable primitive_index;\n' : ''))
    .replaceAll('__FX_TPL_1__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_2__', String(PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL))
    .replaceAll('__FX_TPL_3__', String(bindings))
    .replaceAll('__FX_TPL_4__', String(vertexWgsl))
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(untextured ? '' : KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_10__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_STANDARD_GBUFFER))
    .replaceAll('__FX_TPL_12__', String(SCENE_TEMPORAL_WGSL))
    .replaceAll('__FX_TPL_13__', String(SURFACE_GEOMETRY_NORMAL_WGSL))
    .replaceAll('__FX_TPL_14__', String(entryPoint))
    .replaceAll('__FX_TPL_15__', String(fragParams))
    .replaceAll('__FX_TPL_16__', String(textureSamplingBlock))
    .replaceAll('__FX_TPL_17__', String(normalPerturbBlock))
    .replaceAll('__FX_TPL_18__', String(visibleSurfaceExpr));
}

export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE = deferredGbufferVisibleSurfaceShader(
  false,
  false,
  true,
);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED =
  deferredGbufferVisibleSurfaceShader(false, true, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID =
  deferredGbufferVisibleSurfaceShader(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID =
  deferredGbufferVisibleSurfaceShader(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED =
  deferredGbufferVisibleSurfaceShader(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED =
  deferredGbufferVisibleSurfaceShader(true, true, false);

// ---------------------------------------------------------------------------
// Two-Phase Reverse-Z HZB Occlusion Culling Compute Shaders (Single WGSL Authority)
// ---------------------------------------------------------------------------

export const WGSL_GBUFFER_HZB_MIP0 = HZB_OCCLUSION_MIP0_WGSL;
export const WGSL_GBUFFER_HZB_DOWNSAMPLE = HZB_OCCLUSION_DOWNSAMPLE_WGSL;
export const WGSL_GBUFFER_OCCLUSION_CULL = GPU_DRIVEN_OCCLUSION_CULL_WGSL;

// --- Atmosphere Sky ---
const ATMOSPHERE_VISIBILITY_STUB =
  'fn atmosphere_scene_visibility(_m: AtmosphereMedium, _p: vec3<f32>) -> f32 {\n  return 1.0;\n}';
const ATMOSPHERE_INTEGRATE_SOLAR_MULTI =
  '    let solar=atmosphere_solar_transmittance(m,p,sun,transmittance,filtering)*atmosphere_scene_visibility(m,p);\n    let multi=atmosphere_multi_source(m,p,sun,multiple,filtering);';
const ATMOSPHERE_INTEGRATE_CLOUD_ATTENUATED =
  '    let cloud_vis=atmosphere_scene_visibility(m,p);\n    let solar=atmosphere_solar_transmittance(m,p,sun,transmittance,filtering)*cloud_vis;\n    let multi=atmosphere_multi_source(m,p,sun,multiple,filtering)*cloud_vis;';

export function withAtmosphereCloudShadowVisibility(
  source: string,
  viewVar: 'parameters' | 'view',
  binding: number,
): string | undefined {
  if (!source.includes(ATMOSPHERE_VISIBILITY_STUB)) return undefined;
  let impl = PIPELINE_WGSL_ASSETS['atmosphere/sky/impl'].replaceAll(
    '__FX_TPL_0__',
    String(binding),
  );
  for (let i = 1; i <= 9; i++) {
    impl = impl.replaceAll(`__FX_TPL_${i}__`, String(viewVar));
  }
  return source
    .replace(ATMOSPHERE_VISIBILITY_STUB, impl)
    .replace(ATMOSPHERE_INTEGRATE_SOLAR_MULTI, ATMOSPHERE_INTEGRATE_CLOUD_ATTENUATED);
}

export function buildPreOpaqueAtmosphereBackgroundWgsl(
  source = ATMOSPHERE_BACKGROUND_WGSL,
): string {
  return source
    .replace(
      /@group\(0\)\s*@binding\(5\)\s*var\s+atmosphereDepth\s*:\s*texture_depth(?:_multisampled)?_2d\s*;\s*\n?/g,
      '',
    )
    .replace(
      /\n?\s*let\s+_ad_dims\s*=[^\n]*\n\s*let\s+_ad_px\s*=[^\n]*\n\s*if\s*\(\s*textureLoad\(\s*atmosphereDepth[^\n]*\n?/g,
      '\n',
    );
}

// --- Baked Field ---
export type BakedFieldGBufferMode = 'float' | 'packed-full' | 'packed-compact';
const BAKED_FIELD_STANDARD_GBUFFER = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

const WGSL_BAKED_VIEW_STRUCT = PIPELINE_WGSL_ASSETS['lighting/baked-field/baked-view-struct'];

const WGSL_BAKED_FIELD_SAMPLER = PIPELINE_WGSL_ASSETS['lighting/baked-field/sampler'];

function buildNormalDecl(mode: BakedFieldGBufferMode): string {
  return mode === 'float'
    ? '@group(0) @binding(6) var gbufferNormal: texture_2d<f32>;'
    : PIPELINE_WGSL_ASSETS['lighting/baked-field/build-normal-decl'].replaceAll(
        '__FX_TPL_0__',
        String(BAKED_FIELD_STANDARD_GBUFFER),
      );
}

function buildNormalDecodeSnippet(
  mode: BakedFieldGBufferMode,
  pixelVar: string,
  depthVar: string,
  posVar: string,
  normalVar: string,
  abortStmt: string,
): string {
  if (mode === 'packed-compact') {
    return PIPELINE_WGSL_ASSETS['post/shared/abort-stmt']
      .replaceAll('__FX_TPL_0__', String(pixelVar))
      .replaceAll('__FX_TPL_1__', String(pixelVar))
      .replaceAll('__FX_TPL_2__', String(depthVar))
      .replaceAll('__FX_TPL_3__', String(depthVar))
      .replaceAll('__FX_TPL_4__', String(pixelVar))
      .replaceAll('__FX_TPL_5__', String(abortStmt))
      .replaceAll('__FX_TPL_6__', String(posVar))
      .replaceAll('__FX_TPL_7__', String(pixelVar))
      .replaceAll('__FX_TPL_8__', String(depthVar))
      .replaceAll('__FX_TPL_9__', String(normalVar))
      .replaceAll('__FX_TPL_10__', String(pixelVar));
  }
  if (mode === 'packed-full') {
    return PIPELINE_WGSL_ASSETS['post/shared/gbuffer-normal-decode-packed']
      .replaceAll('__FX_TPL_0__', String(pixelVar))
      .replaceAll('__FX_TPL_1__', String(pixelVar))
      .replaceAll('__FX_TPL_2__', String(depthVar))
      .replaceAll('__FX_TPL_3__', String(depthVar))
      .replaceAll('__FX_TPL_4__', String(pixelVar))
      .replaceAll('__FX_TPL_5__', String(abortStmt))
      .replaceAll('__FX_TPL_6__', String(posVar))
      .replaceAll('__FX_TPL_7__', String(pixelVar))
      .replaceAll('__FX_TPL_8__', String(depthVar))
      .replaceAll('__FX_TPL_9__', String(normalVar))
      .replaceAll('__FX_TPL_10__', String(pixelVar));
  }
  return PIPELINE_WGSL_ASSETS['post/shared/gbuffer-normal-decode-float']
    .replaceAll('__FX_TPL_0__', String(pixelVar))
    .replaceAll('__FX_TPL_1__', String(pixelVar))
    .replaceAll('__FX_TPL_2__', String(depthVar))
    .replaceAll('__FX_TPL_3__', String(depthVar))
    .replaceAll('__FX_TPL_4__', String(pixelVar))
    .replaceAll('__FX_TPL_5__', String(abortStmt))
    .replaceAll('__FX_TPL_6__', String(posVar))
    .replaceAll('__FX_TPL_7__', String(pixelVar))
    .replaceAll('__FX_TPL_8__', String(depthVar))
    .replaceAll('__FX_TPL_9__', String(pixelVar))
    .replaceAll('__FX_TPL_10__', String(normalVar))
    .replaceAll('__FX_TPL_11__', String(pixelVar))
    .replaceAll('__FX_TPL_12__', String(pixelVar));
}

export function buildBakedFieldGatherWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodeNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  return PIPELINE_WGSL_ASSETS['lighting/baked-field/decode-normal']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(WGSL_BAKED_FIELD_SAMPLER))
    .replaceAll('__FX_TPL_2__', String(normalDecl))
    .replaceAll('__FX_TPL_3__', String(decodeNormal));
}

export function buildBakedFieldUpsampleWgsl(mode: BakedFieldGBufferMode): string {
  const normalDecl = buildNormalDecl(mode);
  const decodePixelNormal = buildNormalDecodeSnippet(
    mode,
    'pixel',
    'depth',
    'position',
    'normal',
    'return',
  );
  const decodeSourceNormal = buildNormalDecodeSnippet(
    mode,
    'source',
    'sourceDepth',
    'sourcePosition',
    'sourceNormal',
    'continue',
  );
  return PIPELINE_WGSL_ASSETS['lighting/baked-field/decode-source-normal']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(WGSL_BAKED_FIELD_SAMPLER))
    .replaceAll('__FX_TPL_2__', String(normalDecl))
    .replaceAll('__FX_TPL_3__', String(decodePixelNormal))
    .replaceAll('__FX_TPL_4__', String(decodeSourceNormal));
}

function buildCompositeDecodeSurface(mode: BakedFieldGBufferMode): string {
  if (mode === 'packed-compact') {
    return PIPELINE_WGSL_ASSETS['post/shared/compact'];
  }
  if (mode === 'packed-full') {
    return PIPELINE_WGSL_ASSETS['post/shared/build-composite-decode-surface'];
  }
  return PIPELINE_WGSL_ASSETS['post/shared/baked-composite-surface-decode'];
}

export function buildBakedFieldCompositeWgsl(mode: BakedFieldGBufferMode): string {
  const gbufBindings =
    mode === 'float'
      ? PIPELINE_WGSL_ASSETS['lighting/baked-field/gbuf-bindings']
      : PIPELINE_WGSL_ASSETS['lighting/baked-field/gbuf-bindings-packed'].replaceAll(
          '__FX_TPL_0__',
          String(BAKED_FIELD_STANDARD_GBUFFER),
        );
  const decodeSurface = buildCompositeDecodeSurface(mode);
  return PIPELINE_WGSL_ASSETS['lighting/baked-field/decode-surface']
    .replaceAll('__FX_TPL_0__', String(WGSL_BAKED_VIEW_STRUCT))
    .replaceAll('__FX_TPL_1__', String(gbufBindings))
    .replaceAll('__FX_TPL_2__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_3__', String(decodeSurface));
}

// --- Capsule Shadow ---
export const CAPSULE_SHADOW_TILE_SIZE = 16;
export const CAPSULE_SHADOW_TILE_INDEX_CAPACITY = 65536;
export const CAPSULE_SHADOW_TILE_COUNT_BITS = 6;
const CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES = 64;

export function buildCapsuleShadowFallbackWgsl(): string {
  return PIPELINE_WGSL_ASSETS['shadows/capsule/shadow-fallback-uniform']
    .replaceAll('__FX_TPL_0__', String(CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES * 2))
    .replaceAll('__FX_TPL_1__', String(CAPSULE_SHADOW_WGSL))
    .replaceAll('__FX_TPL_2__', String(CAPSULE_SHADOW_FALLBACK_MAX_CAPSULES));
}

export function buildCapsuleShadowWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['shadows/capsule/depth-dims']
    .replaceAll('__FX_TPL_0__', String(CAPSULE_SHADOW_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims))
    .replaceAll('__FX_TPL_3__', String(CAPSULE_SHADOW_TILE_SIZE))
    .replaceAll('__FX_TPL_4__', String(CAPSULE_SHADOW_TILE_SIZE))
    .replaceAll('__FX_TPL_5__', String((1 << CAPSULE_SHADOW_TILE_COUNT_BITS) - 1))
    .replaceAll('__FX_TPL_6__', String(CAPSULE_SHADOW_TILE_COUNT_BITS));
}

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

export const LUMEN_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['lumen/common/fullscreen-vs'];
export const LUMEN_SHARED_COMMON_WGSL = PIPELINE_WGSL_ASSETS['lumen/common/shared-common'];
export const LUMEN_RC_SAMPLING_WGSL = PIPELINE_WGSL_ASSETS['lumen/common/rc-sampling'];
export const LUMEN_RC_HWRT_SAMPLING_WGSL = LUMEN_RC_SAMPLING_WGSL;
export const LUMEN_SURFACE_CACHE_COMMON_WGSL = PIPELINE_WGSL_ASSETS['lumen/surface-cache/common'];
export const LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL =
  PIPELINE_WGSL_ASSETS['lumen/surface-cache/final-sampling'];
export const LUMEN_SC_DIRECT_COMMON_WGSL =
  PIPELINE_WGSL_ASSETS['lumen/surface-cache/direct-common'];
const LUMEN_LIGHT_MOD_HELPERS_WGSL = `${LIGHT_FUNCTION_PROJECTION_WGSL}\n${LIGHT_MODIFIER_PROJECTION_WGSL}`;

export const LUMEN_RT_HELPERS_WGSL = PIPELINE_WGSL_ASSETS['lumen/common/rt-helpers']
  .replaceAll('__FX_TPL_0__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', LUMEN_LIGHT_MOD_HELPERS_WGSL);

const scDirectCommon = String(LUMEN_SC_DIRECT_COMMON_WGSL);

export const WGSL_LUMEN_SC_CLEAR_UPDATE_CTX = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/clear-update-ctx'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_PRIORITY_HIST = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/build-priority-hist'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SELECT_BUCKET = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/select-bucket'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_UPDATE_LIST = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/build-update-list'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SPLICE_TILES = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/splice-tiles'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_TILE_DEPTH_RANGES = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/tile-depth-ranges'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BUILD_LIGHT_TILES = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/build-light-tiles'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_SHADOW_MASK_ATTEN = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/shadow-mask-atten'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_DIRECT_HWRT = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/direct-hwrt'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_BATCH_DIRECT = PIPELINE_WGSL_ASSETS['lumen/surface-cache/batch-direct']
  .replaceAll('__FX_TPL_0__', scDirectCommon)
  .replaceAll('__FX_TPL_1__', LUMEN_LIGHT_MOD_HELPERS_WGSL);

export const WGSL_LUMEN_SC_COMBINE = PIPELINE_WGSL_ASSETS['lumen/surface-cache/combine'].replaceAll(
  '__FX_TPL_0__',
  scDirectCommon,
);

export const WGSL_LUMEN_SC_FEEDBACK_COMPACT = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/feedback-compact'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_WORLD_LIGHT_GRID_INJECT = PIPELINE_WGSL_ASSETS[
  'lumen/common/world-light-grid-inject'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_SC_RAD_TRACE = PIPELINE_WGSL_ASSETS['lumen/surface-cache/radiosity-trace']
  .replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL))
  .replaceAll('__FX_TPL_1__', String(LUMEN_SURFACE_CACHE_FINAL_SAMPLING_WGSL));

export const WGSL_LUMEN_SC_RAD_FILTER = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-filter'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_RAD_TO_SH = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-to-sh'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_SC_RAD_INTEGRATE = PIPELINE_WGSL_ASSETS[
  'lumen/surface-cache/radiosity-integrate'
].replaceAll('__FX_TPL_0__', scDirectCommon);

export const WGSL_LUMEN_RC_CLEAR = PIPELINE_WGSL_ASSETS['lumen/radiance-cache/clear'].replaceAll(
  '__FX_TPL_0__',
  String(LUMEN_SHARED_COMMON_WGSL),
);

export const WGSL_LUMEN_RC_MARK_USED = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/mark-used'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_UPDATE_USED = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/update-used'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ALLOC_HIST = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/alloc-hist'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SELECT_BUCKET = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/select-bucket'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_ENQUEUE_TRACES = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/enqueue-traces'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_SETUP_INDIRECT = PIPELINE_WGSL_ASSETS[
  'lumen/radiance-cache/setup-indirect'
].replaceAll('__FX_TPL_0__', String(LUMEN_SHARED_COMMON_WGSL));

export const WGSL_LUMEN_RC_PROBE_OFFSET = PIPELINE_WGSL_ASSETS[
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

export const WGSL_LUMEN_RC_TRACE = PIPELINE_WGSL_ASSETS['lumen/radiance-cache/trace']
  .replaceAll('__FX_TPL_0__', `${String(LUMEN_SHARED_COMMON_WGSL)}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  );

export const WGSL_LUMEN_RC_FILTER = PIPELINE_WGSL_ASSETS['lumen/radiance-cache/filter'].replaceAll(
  '__FX_TPL_0__',
  String(LUMEN_SHARED_COMMON_WGSL),
);

export const WGSL_LUMEN_RC_FINALIZE = PIPELINE_WGSL_ASSETS[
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

const SCREEN_SPACE_TRACE_WGSL = PIPELINE_WGSL_ASSETS['lumen/screen-probe/screen-space-trace'];
const GGX_VNDF_WGSL = PIPELINE_WGSL_ASSETS['lumen/screen-probe/ggx-vndf'];
export const LUMEN_GGX_VNDF_WGSL = GGX_VNDF_WGSL;
const LUMEN_COMMON_WGSL = String(LUMEN_SHARED_COMMON_WGSL);

export const WGSL_LUMEN_HZB_BUILD = PIPELINE_WGSL_ASSETS['lumen/screen-probe/hzb-build'].replaceAll(
  '__FX_TPL_0__',
  LUMEN_COMMON_WGSL,
);

export const WGSL_LUMEN_DEFERRED_GBUF_UNPACK = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/deferred-gbuf-unpack'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SHORT_RANGE_AO = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/short-range-ao'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SHORT_RANGE_AO_TEMPORAL = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/short-range-ao-temporal'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_PLACE_UNIFORM = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/place-uniform'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_ADAPTIVE_SPAWN = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/adaptive-spawn'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_GATHER = PIPELINE_WGSL_ASSETS['lumen/screen-probe/gather']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_SP_SETUP_INDIRECT = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/setup-indirect'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_TRACE_HWRT = PIPELINE_WGSL_ASSETS['lumen/screen-probe/trace-hwrt']
  .replaceAll('__FX_TPL_0__', `${LUMEN_COMMON_WGSL}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  );

export const WGSL_LUMEN_SP_COMPOSITE_OCT = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/composite-oct'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_FILTER_OCT = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/filter-oct'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_PROJECT_SH = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/project-sh'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_SP_OCT_MIP = PIPELINE_WGSL_ASSETS['lumen/screen-probe/oct-mip'].replaceAll(
  '__FX_TPL_0__',
  LUMEN_COMMON_WGSL,
);

export const WGSL_LUMEN_GI_RESOLVE = PIPELINE_WGSL_ASSETS['lumen/screen-probe/gi-resolve']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL))
  .replaceAll('__FX_TPL_2__', String(GGX_VNDF_WGSL));

export const WGSL_LUMEN_REFL_CLASSIFY_TILES = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/refl-classify-tiles'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_TRACE_V2 = PIPELINE_WGSL_ASSETS['lumen/screen-probe/refl-trace-v2']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(SCREEN_SPACE_TRACE_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_RC_SAMPLING_WGSL));

export const WGSL_LUMEN_REFL_TRACE_HWRT = PIPELINE_WGSL_ASSETS['lumen/screen-probe/refl-trace-hwrt']
  .replaceAll('__FX_TPL_0__', `${LUMEN_COMMON_WGSL}\n${RT_CUSTOM_HIT_SHARED_WGSL}`)
  .replaceAll(
    '__FX_TPL_1__',
    `${String(LUMEN_RT_HELPERS_WGSL)}\n${RT_CUSTOM_HIT_ENQUEUE_HELPER_WGSL}`,
  )
  .replaceAll('__FX_TPL_2__', String(GGX_VNDF_WGSL));

export const WGSL_LUMEN_REFL_RESOLVE = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/refl-resolve'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_DENOISE = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/refl-denoise'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_REFL_SPATIAL = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/refl-spatial'
].replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_COMPOSITE_V2 = PIPELINE_WGSL_ASSETS['lumen/screen-probe/composite-v2']
  .replaceAll('__FX_TPL_0__', String(LUMEN_FULLSCREEN_VS))
  .replaceAll('__FX_TPL_1__', LUMEN_COMMON_WGSL);

export const WGSL_LUMEN_TRANSLUCENCY_VOLUME = PIPELINE_WGSL_ASSETS[
  'lumen/screen-probe/translucency-volume'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RC_SAMPLING_WGSL));

export const LUMEN_TV_COMMON_WGSL = PIPELINE_WGSL_ASSETS['lumen/translucency-volume/common'];

export const WGSL_LUMEN_TV_MARK_RC = PIPELINE_WGSL_ASSETS['lumen/translucency-volume/mark-rc']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_TRACE_HWRT = PIPELINE_WGSL_ASSETS['lumen/translucency-volume/trace-hwrt']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_RT_HELPERS_WGSL))
  .replaceAll('__FX_TPL_2__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_SPATIAL_FILTER = PIPELINE_WGSL_ASSETS[
  'lumen/translucency-volume/spatial-filter'
]
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));

export const WGSL_LUMEN_TV_INTEGRATE = PIPELINE_WGSL_ASSETS['lumen/translucency-volume/integrate']
  .replaceAll('__FX_TPL_0__', LUMEN_COMMON_WGSL)
  .replaceAll('__FX_TPL_1__', String(LUMEN_TV_COMMON_WGSL));

// --- Occlusion Cull ---
const OCCLUSION_GROUP = 64;
export const OCCLUSION_VISIBLE_WGSL = PIPELINE_WGSL_ASSETS['culling/occlusion/visible'];
export const OCCLUSION_STATISTICS_WGSL = PIPELINE_WGSL_ASSETS['culling/occlusion/statistics'];

function buildOcclusionFirstTestMainWgsl(draw: boolean): string {
  return PIPELINE_WGSL_ASSETS['culling/occlusion/compute-build-occlusion-first-test-main']
    .replaceAll('__FX_TPL_0__', String(OCCLUSION_GROUP))
    .replaceAll(
      '__FX_TPL_1__',
      String(draw ? PIPELINE_WGSL_ASSETS['post/shared/build-occlusion-first-test-main'] : ''),
    );
}

export function buildOcclusionCullWgsl(mode: 'test' | 'draw' | 'retest'): string {
  const draw = mode !== 'test';
  return PIPELINE_WGSL_ASSETS['culling/occlusion/draw']
    .replaceAll(
      '__FX_TPL_0__',
      String(
        mode === 'retest'
          ? '@group(0) @binding(4) var t_first: texture_2d<f32>;'
          : '@group(0) @binding(4) var t_verdict: texture_storage_2d<rgba8unorm, write>;',
      ),
    )
    .replaceAll(
      '__FX_TPL_1__',
      String(draw ? PIPELINE_WGSL_ASSETS['culling/occlusion/draw-args'] : ''),
    )
    .replaceAll('__FX_TPL_2__', String(OCCLUSION_VISIBLE_WGSL))
    .replaceAll(
      '__FX_TPL_3__',
      String(
        mode === 'retest'
          ? PIPELINE_WGSL_ASSETS['culling/occlusion/compute-mode-retest'].replaceAll(
              '__FX_TPL_0__',
              String(OCCLUSION_GROUP),
            )
          : buildOcclusionFirstTestMainWgsl(mode === 'draw'),
      ),
    );
}

// --- Planar Reflection ---
export const PLANAR_DEPTH_PREFILTER_WGSL =
  PIPELINE_WGSL_ASSETS['reflections/planar/depth-prefilter'];
export const PLANAR_MIP_DOWNSAMPLE_WGSL = PIPELINE_WGSL_ASSETS['reflections/planar/mip-downsample'];

// --- Projected Decal ---
const DECAL_DEFERRED_VIEW_STRUCT_WGSL = PIPELINE_WGSL_ASSETS['material/decal/deferred-view-struct'];

function buildDeferredDecalProjectWgsl(normalLayout: 1 | 2): string {
  const gbufferBody = STANDARD_GBUFFER_WGSL.replace(/^#define_import_path[^\n]*\n/, '').replace(
    /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
    `const standardSceneNormalLayout : u32 = ${normalLayout}u;`,
  );
  const projectBody = DECAL_PROJECT_WGSL.replace(/^\s*#import[^\n]*\n/gm, '')
    .replace(
      'depth < 1.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
      'depth > 0.0 && loadStandardSceneSurfaceValid(sceneNormal, coord)',
    )
    .replace(/@fragment\s+fn\s+fs_depth[\s\S]*$/m, '');
  return [DECAL_DEFERRED_VIEW_STRUCT_WGSL, TBN_NORMAL_BUMP_WGSL, gbufferBody, projectBody].join(
    '\n',
  );
}

export const WGSL_DECAL_PROJECT_DEPTH = DECAL_PROJECT_DEPTH_WGSL;
export const WGSL_DECAL_PROJECT_DEFERRED_FULL = buildDeferredDecalProjectWgsl(1);
export const WGSL_DECAL_PROJECT_DEFERRED_COMPACT = buildDeferredDecalProjectWgsl(2);

// --- SSGI ---
// Single-authority WGSL builders for native Screen-Space Global Illumination (SSGI):
//   - Pass 1 (Trace): SSILVB 32-bit visibility bitmask AO (@location(0)) + 1-bounce diffuse GI (@location(1))
//     * Automatic Standard-Z & Reverse-Z depth handling (zero hardcoded sky-depth assumption)
//     * Non-MSAA (`texture_depth_2d`) & 4x MSAA (`texture_depth_multisampled_2d`) variants
//     * Optional HZB depth-pyramid mip-selected sampling (linear-view-distance & raw-device-depth modes)
//     * Portable across WebGPU/Dawn, Metal, DX12, Vulkan without `rg11b10ufloat-renderable` or `textureGather`
//   - Pass 2 (Temporal): Optional motion-vector / camera-reprojection MRT temporal filter with 3x3 variance clamp
//   - Pass 3 (Apply): Multi-bounce AO + diffuse indirect GI composite into scene HDR color

const SSGI_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['reflections/ssgi/fullscreen-vs'];

export interface BuildSsgiTraceWgslOptions {
  readonly msaaDepth: boolean;
  readonly hasHzb: boolean;
}

function buildHzbSamplingHelpers(hasHzb: boolean): string {
  if (!hasHzb) {
    return PIPELINE_WGSL_ASSETS['reflections/ssgi/sample-step-view-pos'];
  }

  return PIPELINE_WGSL_ASSETS['reflections/ssgi/reconstruct-view-pos-from-linear-dist'];
}

export function buildSsgiTraceWgsl(options: BuildSsgiTraceWgslOptions): string {
  const depthType = options.msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = options.msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  const hzbHelpers = buildHzbSamplingHelpers(options.hasHzb);

  return PIPELINE_WGSL_ASSETS['reflections/ssgi/hzb-helpers']
    .replaceAll('__FX_TPL_0__', String(SSGI_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(hzbHelpers))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

export function buildSsgiTemporalWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';

  return PIPELINE_WGSL_ASSETS['reflections/ssgi/depth-dims']
    .replaceAll('__FX_TPL_0__', String(SSGI_FULLSCREEN_VS))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(depthDims));
}

export function buildSsgiApplyWgsl(): string {
  return PIPELINE_WGSL_ASSETS['reflections/ssgi/multi-bounce-ao'].replaceAll(
    '__FX_TPL_0__',
    String(SSGI_FULLSCREEN_VS),
  );
}

// --- TAA & TSR ---
export function buildTaaResolveWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['post/taa/depth-dims']
    .replaceAll('__FX_TPL_0__', String(depthType))
    .replaceAll('__FX_TPL_1__', String(depthDims));
}

const WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON =
  PIPELINE_WGSL_ASSETS['post/tsr/translucent-response-common'];
export const WGSL_TSR_TRANSLUCENT_RESPONSE_COMPUTE = PIPELINE_WGSL_ASSETS[
  'post/tsr/translucent-response-compute'
].replaceAll('__FX_TPL_0__', String(WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON));
export const WGSL_TSR_TRANSLUCENT_RESPONSE_FRAGMENT = PIPELINE_WGSL_ASSETS[
  'post/tsr/translucent-response-fragment'
].replaceAll('__FX_TPL_0__', String(WGSL_TSR_TRANSLUCENT_RESPONSE_COMMON));

export interface ReflectedGroup0BindingEntry {
  readonly binding: number;
  readonly buffer?: { readonly type: 'uniform' | 'storage' | 'read-only-storage' };
  readonly sampler?: { readonly type: 'filtering' | 'comparison' };
  readonly storageTexture?: {
    readonly access: 'write-only';
    readonly format: GPUTextureFormat;
    readonly viewDimension: '2d';
  };
  readonly texture?: {
    readonly sampleType: 'depth' | 'uint' | 'float';
    readonly viewDimension: '2d';
    readonly multisampled?: boolean;
  };
}

export function deriveGroup0LayoutFromWgsl(code: string): ReflectedGroup0BindingEntry[] {
  const entries: ReflectedGroup0BindingEntry[] = [];
  const re = /@group\(0\)\s*@binding\((\d+)\)\s*var(?:<([^>]+)>)?\s+\w+\s*:\s*([^;]+);/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    const binding = Number(m[1]);
    const addr = (m[2] ?? '').trim();
    const ty = (m[3] ?? '').trim();
    if (addr.startsWith('uniform')) {
      entries.push({ binding, buffer: { type: 'uniform' } });
    } else if (addr.startsWith('storage')) {
      entries.push({
        binding,
        buffer: { type: addr.includes('read_write') ? 'storage' : 'read-only-storage' },
      });
    } else if (ty === 'sampler') {
      entries.push({ binding, sampler: { type: 'filtering' } });
    } else if (ty === 'sampler_comparison') {
      entries.push({ binding, sampler: { type: 'comparison' } });
    } else if (ty.startsWith('texture_storage_2d<')) {
      const inner = ty.slice('texture_storage_2d<'.length, ty.indexOf('>'));
      const format = inner.split(',')[0]?.trim() as GPUTextureFormat;
      entries.push({
        binding,
        storageTexture: { access: 'write-only', format, viewDimension: '2d' },
      });
    } else if (ty.startsWith('texture_depth_multisampled_2d')) {
      entries.push({
        binding,
        texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
      });
    } else if (ty.startsWith('texture_depth_2d')) {
      entries.push({ binding, texture: { sampleType: 'depth', viewDimension: '2d' } });
    } else if (ty.startsWith('texture_2d<u32>')) {
      entries.push({ binding, texture: { sampleType: 'uint', viewDimension: '2d' } });
    } else {
      entries.push({ binding, texture: { sampleType: 'float', viewDimension: '2d' } });
    }
  }
  entries.sort((a, b) => a.binding - b.binding);
  return entries;
}

// --- VFX ---
export const VFX_SIMULATE_WGSL = PIPELINE_WGSL_ASSETS['vfx/simulate'];
const VFX_BILLBOARD_FRAGMENT_WGSL = PIPELINE_WGSL_ASSETS['vfx/billboard-fragment'];
export const VFX_BILLBOARD_WGSL = PIPELINE_WGSL_ASSETS['vfx/billboard'].replaceAll(
  '__FX_TPL_0__',
  String(VFX_BILLBOARD_FRAGMENT_WGSL),
);
export const VFX_BILLBOARD_VB_WGSL = PIPELINE_WGSL_ASSETS['vfx/billboard-vb'].replaceAll(
  '__FX_TPL_0__',
  String(VFX_BILLBOARD_FRAGMENT_WGSL),
);

// --- Lens Post ---
const LENS_FLARE_GHOST_COUNT = 8;
const LENS_FLARE_BOKEH_TAPS = 64;
const LENS_FLARE_GUARD_BAND = 1.25;
const LENS_GROUP1_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['post/lens/group1-fullscreen-vs'];
const LENS_GROUP1_FULLSCREEN_HEADER = PIPELINE_WGSL_ASSETS[
  'post/lens/group1-fullscreen-header'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_VS));
const LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER = PIPELINE_WGSL_ASSETS[
  'post/lens/group1-fullscreen-nosampler-header'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_VS));
export const WGSL_CHROMATIC_ABERRATION = PIPELINE_WGSL_ASSETS[
  'post/lens/chromatic-aberration'
].replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_HEADER));
export const WGSL_LENS_EFFECTS = PIPELINE_WGSL_ASSETS['post/lens/effects'].replaceAll(
  '__FX_TPL_0__',
  String(LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER),
);
export const WGSL_BARREL_DISTORTION = BARREL_DISTORTION_WGSL;
const LENS_FLARE_COMMON = PIPELINE_WGSL_ASSETS['post/lens/flare-common']
  .replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT));
export const WGSL_LENS_FLARE_PREFILTER = PIPELINE_WGSL_ASSETS[
  'post/lens/flare-prefilter'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMMON));
export const WGSL_LENS_FLARE_BLUR = PIPELINE_WGSL_ASSETS['post/lens/flare-blur']
  .replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMMON))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_BOKEH_TAPS));
const LENS_FLARE_COMPOSITE_COMMON = PIPELINE_WGSL_ASSETS['post/lens/flare-composite-common']
  .replaceAll('__FX_TPL_0__', String(LENS_GROUP1_FULLSCREEN_NOSAMPLER_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_GHOST_COUNT));
export const WGSL_LENS_FLARE_COMPOSITE = PIPELINE_WGSL_ASSETS[
  'post/lens/flare-composite'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMPOSITE_COMMON));
export const WGSL_LENS_FLARE_WITH_BLOOM = PIPELINE_WGSL_ASSETS[
  'post/lens/flare-with-bloom'
].replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMPOSITE_COMMON));
export const WGSL_FXAA_LINEAR_HDR = kernelFxaaShader(true);

export function buildPortableGlareWgsl(
  entryPoint: string,
  glareBinding: 3 | 4,
  hasColorLut: boolean,
): string {
  let code = STANDARD_OUTPUT_V2_WGSL;
  if (glareBinding === 3) {
    code = code.replace(
      /@group\(0\)\s+@binding\(3\)\s+var<uniform>\s+candidate:\s*vec4<f32>;\r?\n@group\(0\)\s+@binding\(4\)\s+var\s+secondaryImage:\s*texture_2d<f32>;/,
      '@group(0) @binding(3) var secondaryImage: texture_2d<f32>;\n@group(0) @binding(4) var<uniform> candidate: vec4<f32>;',
    );
  }
  const baseEntry = hasColorLut
    ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom
    : STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom;
  if (entryPoint !== baseEntry) {
    code = code.replace(
      PIPELINE_WGSL_ASSETS['post/lens/fx-tpl-0'].replaceAll('__FX_TPL_0__', String(baseEntry)),
      PIPELINE_WGSL_ASSETS['post/lens/fx-tpl-0'].replaceAll('__FX_TPL_0__', String(entryPoint)),
    );
  }
  return code;
}

// --- Motion Blur ---
export const MOTION_BLUR_MAX_OBJECTS = 32;
export const MOTION_BLUR_TILE_GRID_DIM = 16;
export const MOTION_BLUR_TILE_COUNT = MOTION_BLUR_TILE_GRID_DIM * MOTION_BLUR_TILE_GRID_DIM;
const MOTION_BLUR_UNIFORM_HEADER_WGSL = PIPELINE_WGSL_ASSETS['post/motion-blur/uniform-header']
  .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_MAX_OBJECTS))
  .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_COUNT / 4));

function buildMotionBlurHelpersWgsl(): string {
  return PIPELINE_WGSL_ASSETS['post/motion-blur/read-tile-mask']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_TILE_GRID_DIM))
    .replaceAll('__FX_TPL_1__', String(MOTION_BLUR_TILE_GRID_DIM - 1))
    .replaceAll('__FX_TPL_2__', String(MOTION_BLUR_TILE_GRID_DIM));
}

export function buildMotionBlurTileMaxWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['post/motion-blur/depth-dims-velocity']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}

export function buildMotionBlurNeighborMaxWgsl(): string {
  return PIPELINE_WGSL_ASSETS['post/motion-blur/fragment'].replaceAll(
    '__FX_TPL_0__',
    String(MOTION_BLUR_UNIFORM_HEADER_WGSL),
  );
}

export function buildMotionBlurGatherWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return PIPELINE_WGSL_ASSETS['post/motion-blur/depth-dims-fragment']
    .replaceAll('__FX_TPL_0__', String(MOTION_BLUR_UNIFORM_HEADER_WGSL))
    .replaceAll('__FX_TPL_1__', String(depthType))
    .replaceAll('__FX_TPL_2__', String(buildMotionBlurHelpersWgsl()))
    .replaceAll('__FX_TPL_3__', String(depthDims));
}
