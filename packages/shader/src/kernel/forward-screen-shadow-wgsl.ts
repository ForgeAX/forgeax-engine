import { composeWgslModules, preprocessWgsl } from '../wgsl-slice-helpers.js';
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
  PMREM_ARRAY_SAMPLING_WGSL,
} from './shader-deps.js';
import {
  composeCustomDepthCoverage,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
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
  physicalBrdfWgsl,
} from './shared-pbr-wgsl.js';
import { FORWARD_SCREEN_SHADOW_WGSL_ASSETS } from './wgsl-slices/forward-screen-shadow.js';
import { FORWARD_SHADOW_PROJECTION_WGSL_ASSETS } from './wgsl-slices/forward-shadow-projection.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';

const WGSL_CLIP_PLANES_GUARD =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/clip-planes-guard'];

function buildForwardMaterialStructWgsl(extraVec4: number): string {
  return preprocessWgsl(FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/extra-field'], {
    defines: { FORWARD_MATERIAL_HAS_EXTRA: extraVec4 > 0 },
    ...(extraVec4 > 0 ? { macros: { FORWARD_MATERIAL_EXTRA_VEC4_COUNT: extraVec4 } } : {}),
  });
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
  const hasVsDeform = Boolean(custom?.vsDeformWgsl);
  const hasFsSurface = Boolean(custom?.fsSurfaceWgsl);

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

  const macros: Record<string, string> = {
    FORWARD_DIRECT_LIGHTING_LOOP_STMT: cleanedDirectLoop,
  };
  if (custom?.vsDeformWgsl) macros.FORWARD_VS_DEFORM_STMT = custom.vsDeformWgsl;
  if (custom?.fsSurfaceWgsl) macros.FORWARD_FS_SURFACE_STMT = custom.fsSurfaceWgsl;

  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      matStruct,
      KERNEL_SCENE_OBJECT,
      custom?.extraGroup1BindingsWgsl,
      custom?.helperWgsl,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_PERTURB_NORMAL_ARB,
      KERNEL_WGSL_HDR_GUARD,
      ALPHA_HASH_WGSL,
      KERNEL_WGSL_SPECULAR_AA,
      KERNEL_MATERIAL_CLIP_HELPER,
      KERNEL_WGSL_LOD_COVERAGE,
      WGSL_CLIP_PLANES_GUARD,
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
      PMREM_ARRAY_SAMPLING_WGSL,
      physicalBrdfWgsl(-1),
      FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/vs-scene-index'],
    ],
    {
      defines: {
        FORWARD_HAS_VS_DEFORM: hasVsDeform,
        FORWARD_HAS_FS_SURFACE: hasFsSurface,
      },
      constants: {
        FORWARD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG: `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
      },
      macros,
    },
  );
}

export function buildForwardDepthPrepassCustomWgsl(
  custom?: ForwardScreenShadowReceiverCustomOptions,
): string {
  const skinned = custom?.skinned === true;
  const matStruct = buildForwardMaterialStructWgsl(custom?.extraVec4Count ?? 0);
  const prepassBody = composeCustomDepthCoverage(
    FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/vs-deform'],
    'prepass',
    custom?.surfaceCoverage,
  );
  const macros: Record<string, string> = {};
  if (skinned) macros.FORWARD_SKIN_MATRIX_STMT = KERNEL_SKIN_MATRIX;
  if (custom?.vsDeformWgsl) macros.FORWARD_VS_DEFORM_STMT = custom.vsDeformWgsl;

  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      matStruct,
      KERNEL_SCENE_OBJECT,
      custom?.extraGroup1BindingsWgsl,
      custom?.helperWgsl,
      kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
      KERNEL_MATERIAL_CLIP_HELPER,
      WGSL_CLIP_PLANES_GUARD,
      prepassBody,
    ],
    {
      defines: {
        FORWARD_SKINNED: skinned,
        FORWARD_HAS_VS_DEFORM: Boolean(custom?.vsDeformWgsl),
      },
      macros,
    },
  );
}

export const WGSL_FORWARD_SCREEN_SHADOW_RECEIVER = buildForwardScreenShadowReceiverWgsl();

// ---------------------------------------------------------------------------
// Authoritative Route A (#5368) — Reverse-Z 3-Array Shadow Projection + Inline Screen SSAO
// Exact port of `7122a08ab8~1:packages/shader/src/forward-directional-shadow.wgsl`
// and `9f09ae2490~1:packages/render/src/pipeline/forward-directional-shadow.ts`
// ready for Phase 2 BCD-Core & Wave D 3-typed-array shadow bindings.
// ---------------------------------------------------------------------------

const WGSL_SPHERE_PROXY_TABLES =
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/sphere-proxy-tables'];

export const WGSL_FORWARD_DEPTH_POSITION_ONLY = /*#__PURE__*/ composeWgslModules([
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_SCENE_OBJECT,
  FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/forward-depth-position-only'],
]);

// ---------------------------------------------------------------------------
// WGSL: Alpha-Masked Depth Prepass (queue 2450 static / queue 2490 skinned)
// ---------------------------------------------------------------------------
function buildForwardDepthPrepassMaskedWgsl(skinned: boolean): string {
  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      kernelPbrBindings(skinned),
      kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
      KERNEL_MATERIAL_CLIP_HELPER,
      ALPHA_HASH_WGSL,
      KERNEL_WGSL_LOD_COVERAGE,
      WGSL_CLIP_PLANES_GUARD,
      FORWARD_SCREEN_SHADOW_WGSL_ASSETS['shadows/forward-screen/mat-expr'],
    ],
    {
      defines: { FORWARD_SKINNED: skinned },
      ...(skinned ? { macros: { FORWARD_SKIN_MATRIX_STMT: KERNEL_SKIN_MATRIX } } : {}),
    },
  );
}

export const WGSL_FORWARD_DEPTH_PREPASS_MASKED = /*#__PURE__*/ (() =>
  buildForwardDepthPrepassMaskedWgsl(false))();
export const WGSL_FORWARD_DEPTH_PREPASS_MASKED_SKINNED = /*#__PURE__*/ (() =>
  buildForwardDepthPrepassMaskedWgsl(true))();

// ---------------------------------------------------------------------------
// WGSL: Screen-Space Forward Shadow Projection (Directional, Contact, AO, Point, Spot)
// ---------------------------------------------------------------------------
const PROJ_PBR_SHADOW_ONLY_LIB = /*#__PURE__*/ kernelPbrLighting('textureSampleCompareLevel', {
  includeBrdf: false,
  includeLightFunctionFallback: false,
});

export const WGSL_FORWARD_SHADOW_PROJECTION = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_STANDARD_VIEW_UNIFORM,
    KERNEL_FULLSCREEN_TRIANGLE,
    PROJ_PBR_SHADOW_ONLY_LIB,
    GTAO_SLICE_INTEGRAL_WGSL,
    KERNEL_SSAO_COS_SIN_TURNS_WGSL,
    WGSL_SPHERE_PROXY_TABLES,
    FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/forward-shadow-projection'],
  ]))();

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
  composeWgslModules([
    WGSL_SPHERE_PROXY_TABLES,
    FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/route-a-punctual-common'],
  ]))();

const ROUTE_A_POINT_FRAGMENTS_WGSL = /*#__PURE__*/ (() =>
  FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/route-a-point-fragments'])();

function buildRouteASpotFragmentsWgsl(withShadowParams: boolean): string {
  return preprocessWgsl(
    FORWARD_SHADOW_PROJECTION_WGSL_ASSETS['shadows/forward-screen/full-filter-expr'],
    { defines: { ROUTE_A_SHADOW_PARAMS: withShadowParams } },
  );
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

  return composeWgslModules([
    ROUTE_A_FULLSCREEN_AND_DEPTH_WGSL,
    ROUTE_A_STRUCTS_AND_INLINE_SSAO_WGSL,
    bindings,
    ROUTE_A_DIRECTIONAL_AND_CONTACT_WGSL,
    withPunctual && ROUTE_A_PUNCTUAL_COMMON_WGSL,
    withPunctual && withPoint && ROUTE_A_POINT_FRAGMENTS_WGSL,
    withPunctual && withSpot && buildRouteASpotFragmentsWgsl(withShadowParams),
  ]);
}

export const WGSL_FORWARD_DIRECTIONAL_SHADOW_ROUTE_A = /*#__PURE__*/ (() =>
  buildForwardDirectionalShadowRouteAWgsl())();
