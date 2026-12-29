import {
  KERNEL_SSAO_COS_SIN_TURNS_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_WGSL_LOD_COVERAGE,
  KERNEL_WGSL_SPECULAR_AA,
} from './core-pipeline-wgsl.js';
// Forward Screen-Shadow Receiver & Custom Masked Prepass WGSL builders.
import {
  ALPHA_HASH_WGSL,
  GTAO_SLICE_INTEGRAL_WGSL,
  getPhysicalMaterialWgsl,
  PMREM_ARRAY_SAMPLING_WGSL,
} from './shader-deps.js';
import {
  composeCustomDepthCoverage,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  type Kernel4BglCustomShadowCasterOptions,
  kernelPbrBindings,
  kernelPbrDirectLighting,
  kernelPbrLighting,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslTransformUv,
} from './shared-pbr-wgsl.js';
import { FORWARD_SCREEN_SHADOW_WGSL_ASSETS } from './wgsl-slices/forward-screen-shadow.js';
import { FORWARD_SHADOW_PROJECTION_WGSL_ASSETS } from './wgsl-slices/forward-shadow-projection.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';

const projPbrBrdfCache = new Map<number, string>();
function getProjPbrFullLib(): string {
  return kernelPbrLighting('textureSampleCompareLevel').replace(
    KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
    '',
  );
}
function getProjPbrBrdfOnlyLib(): string {
  const iridKey = getPhysicalMaterialWgsl().iridescence ? 1 : 0;
  const cached = projPbrBrdfCache.get(iridKey);
  if (cached !== undefined) return cached;
  const full = getProjPbrFullLib();
  const iridIndex = full.indexOf('fn evaluateIridescenceFresnel(');
  const brdfIndex = iridIndex >= 0 ? iridIndex : full.indexOf('fn d_ggx(');
  const built = brdfIndex >= 0 ? full.slice(brdfIndex) : '';
  projPbrBrdfCache.set(iridKey, built);
  return built;
}
const PROJ_PBR_FULL_LIB = /*#__PURE__*/ getProjPbrFullLib();

const WGSL_CLIP_PLANES_GUARD =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/clip-planes-guard'];

function buildForwardMaterialStructWgsl(extraVec4: number): string {
  const extraField = extraVec4 > 0 ? `\n  extra: array<vec4<f32>, ${extraVec4}>,` : '';
  return FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/extra-field'].replaceAll(
    '__FX_TPL_0__',
    String(extraField),
  );
}

export interface ForwardScreenShadowReceiverCustomOptions {
  readonly surfaceCoverage?: Kernel4BglCustomShadowCasterOptions['surfaceCoverage'];
  readonly skinned?: boolean | undefined;
  readonly extraVec4Count?: number | undefined;
  readonly extraGroup1BindingsWgsl?: string | undefined;
  readonly helperWgsl?: string | undefined;
  readonly vsDeformWgsl?: string | undefined;
  readonly fsSurfaceWgsl?: string | undefined;
}

export function buildForwardScreenShadowReceiverWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);

  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  const fsSurface = custom?.fsSurfaceWgsl ? `\n${custom.fsSurfaceWgsl}\n` : '';

  // Build direct lighting loop using screen-space shadow channels and group(0) binding(12) cookie
  const rawDirectLoop = kernelPbrDirectLighting(false, true, true, false, {
    projectedLocalShadow:
      FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/projected-screen-shadow-channel'],
  });
  // Replace raw directional/contact shadow sampling and add screen-space punctual shadow lookup
  const cleanedDirectLoop = rawDirectLoop
    .replace(
      'let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);',
      'let dir_shadow = select(1.0, select(1.0, screen_vis.r, u_view_skylight.flags.x > 0.5), in.obj_meta.x != 0u);',
    )
    .replace(
      'let dir_sh_int = decode_light_shadow_params(light.extra).x;\n        atten = mix(1.0, dir_shadow, dir_sh_int);',
      'atten = dir_shadow;\n        contact_applied = true;',
    )
    .replace(
      /else if \(\s*in\.obj_meta\.x != 0u &&\s*\(light\.flags_meta\.y & 1u\) != 0u &&\s*light\.flags_meta\.z > 0u &&\s*u_view\.light_meta\.y != 0u\s*\) \{[\s\S]*?\n {6}\}/,
      '',
    )
    .replace(
      /\n {6}if \(!contact_applied\) \{[\s\S]*?\n {6}\}/,
      FORWARD_SCREEN_SHADOW_WGSL_ASSETS[
        'shadows/forward-screen/build-forward-screen-shadow-receiver'
      ],
    )
    .replaceAll(
      'kernel_light_modulation(i, light, in.world_pos)',
      'screen_light_modulation(i, light, in.world_pos)',
    );

  return FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/vs-scene-index']
    .replaceAll(
      '__FX_CHANNELS_MATCH__',
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
    )
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(matStruct))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_3__', String(extraGroup1))
    .replaceAll('__FX_TPL_4__', String(helpers))
    .replaceAll('__FX_TPL_5__', String(vsDeform))
    .replaceAll('__FX_TPL_6__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_7__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_8__',
      String(kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_9__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_10__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_12__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_13__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_14__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_15__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_16__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_17__', String(PMREM_ARRAY_SAMPLING_WGSL))
    .replaceAll('__FX_TPL_18__', String(getProjPbrBrdfOnlyLib()))
    .replaceAll('__FX_TPL_19__', String(fsSurface))
    .replaceAll('__FX_TPL_20__', String(WGSL_CLIP_PLANES_GUARD))
    .replaceAll('__FX_TPL_21__', String(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG))
    .replaceAll('__FX_TPL_22__', String(cleanedDirectLoop));
}

export function buildForwardDepthPrepassCustomWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const skinned = custom?.skinned === true;
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);
  const extraGroup1 = custom?.extraGroup1BindingsWgsl ? `\n${custom.extraGroup1BindingsWgsl}` : '';
  const helpers = custom?.helperWgsl ? `${custom.helperWgsl}\n` : '';
  const vsDeform = custom?.vsDeformWgsl ? `\n${custom.vsDeformWgsl}\n` : '';
  return composeCustomDepthCoverage(
    FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/vs-deform'],
    'prepass',
    custom?.surfaceCoverage,
  )
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(matStruct))
    .replaceAll('__FX_TPL_2__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_3__', String(extraGroup1))
    .replaceAll(
      '__FX_TPL_4__',
      String(
        skinned
          ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
          : '',
      ),
    )
    .replaceAll('__FX_TPL_5__', String(helpers))
    .replaceAll('__FX_TPL_6__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_7__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_8__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_9__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_10__', String(vsDeform))
    .replaceAll('__FX_TPL_11__', String(skinned ? 'skin_mat' : 'obj.world'))
    .replaceAll('__FX_TPL_12__', String(WGSL_CLIP_PLANES_GUARD));
}

export const WGSL_FORWARD_SCREEN_SHADOW_RECEIVER = buildForwardScreenShadowReceiverWgsl();

// ---------------------------------------------------------------------------
// Authoritative Route A (#5368) — Reverse-Z 3-Array Shadow Projection + Inline HDRP SSAO
// Exact port of `7122a08ab8~1:packages/shader/src/forward-directional-shadow.wgsl`
// and `9f09ae2490~1:packages/render/src/pipeline/forward-directional-shadow.ts`
// ready for Phase 2 BCD-Core & Wave D 3-typed-array shadow bindings.
// ---------------------------------------------------------------------------

const WGSL_SPHERE_PROXY_TABLES =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/sphere-proxy-tables'];

export const WGSL_FORWARD_DEPTH_POSITION_ONLY = FORWARD_SCREEN_SHADOW_WGSL_ASSETS[
  'shadows/forward-screen/forward-depth-position-only'
]
  .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
  .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT));

// ---------------------------------------------------------------------------
// WGSL: Alpha-Masked Depth Prepass (queue 2450 static / queue 2490 skinned)
// ---------------------------------------------------------------------------
function buildForwardDepthPrepassMaskedWgsl(skinned: boolean): string {
  const matExpr = skinned ? 'skin_mat' : 'obj.world';
  return FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/mat-expr']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(kernelPbrBindings(skinned)))
    .replaceAll('__FX_TPL_2__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_3__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_4__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_LOD_COVERAGE))
    .replaceAll('__FX_TPL_6__', String(skinned ? KERNEL_SKIN_INPUTS : ''))
    .replaceAll('__FX_TPL_7__', String(skinned ? KERNEL_SKIN_MATRIX : ''))
    .replaceAll('__FX_TPL_8__', String(matExpr))
    .replaceAll('__FX_TPL_9__', String(WGSL_CLIP_PLANES_GUARD));
}

export const WGSL_FORWARD_DEPTH_PREPASS_MASKED = /*#__PURE__*/ (() =>
  buildForwardDepthPrepassMaskedWgsl(false))();
export const WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED = /*#__PURE__*/ (() =>
  buildForwardDepthPrepassMaskedWgsl(true))();

// ---------------------------------------------------------------------------
// WGSL: Screen-Space Forward Shadow Projection (Directional, Contact, AO, Point, Spot)
// ---------------------------------------------------------------------------
const PROJ_PBR_SHADOW_BRDF_INDEX = /*#__PURE__*/ PROJ_PBR_FULL_LIB.indexOf('fn d_ggx(');
const PROJ_PBR_SHADOW_ONLY_LIB = /*#__PURE__*/ (() =>
  PROJ_PBR_SHADOW_BRDF_INDEX >= 0
    ? PROJ_PBR_FULL_LIB.slice(0, PROJ_PBR_SHADOW_BRDF_INDEX)
    : PROJ_PBR_FULL_LIB)();

export const WGSL_FORWARD_SHADOW_PROJECTION = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/forward-shadow-projection']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_2__', String(PROJ_PBR_SHADOW_ONLY_LIB))
    .replaceAll('__FX_TPL_3__', String(GTAO_SLICE_INTEGRAL_WGSL))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SSAO_COS_SIN_TURNS_WGSL))
    .replaceAll('__FX_TPL_5__', String(WGSL_SPHERE_PROXY_TABLES)))();

// ---------------------------------------------------------------------------
// WGSL: Forward Screen-Shadow Receiver (`fs_forward_sun_shadow`)
// Uses LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW:
//   @group(0) binding 0  : u_view (dynamic uniform)
//   @group(0) binding 12 : t_light_cookie (texture_2d_array<f32>)
//   @group(0) binding 29 : forwardScreenSurface (texture_2d<f32>)
//   @group(0) binding 34 : u_sky_sh (uniform)
//   @group(0) binding 35 : u_view_skylight (uniform — directional/AO flags + per-light channel map)
//   @group(1) binding 0..6 (+ optional 7..8 displacement) : material
//   @group(2) binding 0  : s_objects
//   @group(2) binding 1  : s_lights
//   @group(2) binding 6  : s_env_cube (filtering sampler)
//   @group(2) binding 12 : s_light_modifiers (storage)
//   @group(2) binding 13 : s_light_modifier (filtering sampler)
//   @group(2) binding 32 : t_prefilter_map (texture_2d<f32> — ONLY textureView in group 2!)
//   @group(3) binding 0  : s_instance_rows
// ---------------------------------------------------------------------------

export interface ForwardDirectionalShadowRouteAWgslOptions {
  readonly point?: boolean | undefined;
  readonly spot?: boolean | undefined;
  readonly punctual?: boolean | undefined;
  readonly shadowParams?: boolean | undefined;
}

const ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/route-a-fullscreen-and-depth'])();

const ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS[
    'shadows/forward-screen/route-a-structs-and-inline-ssao'
  ])();

const ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS[
    'shadows/forward-screen/route-a-directional-and-contact'
  ])();

const ROUTE_A_PUNCTUAL_COMMON_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS[
    'shadows/forward-screen/route-a-punctual-common'
  ].replaceAll('__FX_TPL_0__', String(WGSL_SPHERE_PROXY_TABLES)))();

const ROUTE_A_POINT_FRAGMENTS_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/route-a-point-fragments'])();

function buildRouteASpotFragmentsWgsl(withShadowParams: boolean): string {
  const fullFilterExpr = withShadowParams
    ? 'shadowParams[8 + tile]'
    : 'spotDefaultShadowParams(light.metadata.x)';
  return FORWARD_SHADOW_PROJECTION_WGSL_ASSETS[
    'shadows/forward-screen/full-filter-expr'
  ].replaceAll('__FX_TPL_0__', String(fullFilterExpr));
}

export interface RouteALayoutFlags {
  readonly point: boolean;
  readonly spot: boolean;
  readonly punctual: boolean;
  readonly shadowParams: boolean;
}

export function resolveRouteALayoutFlags(
  options: ForwardDirectionalShadowRouteAWgslOptions = {},
): RouteALayoutFlags {
  const point = options.point !== false;
  const spot = options.spot !== false;
  const punctual = options.punctual !== false && (point || spot);
  const shadowParams = (options.shadowParams !== false && (point || spot)) || (punctual && point);
  return { point, spot, punctual, shadowParams };
}

/** Builds standalone authoritative Route A `#5368` projection WGSL matching `7122a08ab8~1:forward-directional-shadow.wgsl`. */
export function buildForwardDirectionalShadowRouteAWgsl(
  options: ForwardDirectionalShadowRouteAWgslOptions = {},
): string {
  const {
    point: withPoint,
    spot: withSpot,
    punctual: withPunctual,
    shadowParams: withShadowParams,
  } = resolveRouteALayoutFlags(options);

  const bindings = [
    '@group(0) @binding(0) var<uniform> view : RouteAView;',
    '@group(0) @binding(3) var shadowMap : texture_depth_2d_array;',
    '@group(0) @binding(4) var shadowSampler : sampler_comparison;',
    ...(withPoint ? ['@group(0) @binding(5) var pointShadowMap : texture_depth_cube_array;'] : []),
    ...(withShadowParams
      ? ['@group(0) @binding(6) var<uniform> shadowParams : array<vec4<f32>, 16>;']
      : []),
    '@group(0) @binding(7) var<uniform> shadowCasterCascade : array<vec4<f32>, 4>;',
    ...(withSpot ? ['@group(0) @binding(8) var spotShadowMap : texture_depth_2d_array;'] : []),
    '@group(0) @binding(14) var<uniform> screenSsao : ScreenSsaoUniform;',
    '@group(0) @binding(16) var ssaoFurthestDepth : texture_2d<f32>;',
    '@group(1) @binding(0) var sceneDepth : texture_depth_2d;',
    '@group(1) @binding(1) var<uniform> screenToShadow : ScreenToShadow;',
    ...(withPunctual
      ? ['@group(1) @binding(2) var<storage, read> lights : array<DirectLightSlot>;']
      : []),
    '@group(1) @binding(3) var projectionDepthSampler : sampler;',
  ].join('\n');

  return [
    ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL,
    ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL,
    bindings,
    ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL,
    ...(withPunctual ? [ROUTE_A_PUNCTUAL_COMMON_WGSL] : []),
    ...(withPunctual && withPoint ? [ROUTE_A_POINT_FRAGMENTS_WGSL] : []),
    ...(withPunctual && withSpot ? [buildRouteASpotFragmentsWgsl(withShadowParams)] : []),
  ].join('\n');
}

export const WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A = /*#__PURE__*/ (() =>
  buildForwardDirectionalShadowRouteAWgsl())();
