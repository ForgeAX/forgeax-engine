import alphaHashSource from '../alpha-hash.wgsl?raw';
import brdfSource from '../brdf.wgsl?raw';
import clippingSource from '../clipping.wgsl?raw';
import commonSource from '../common.wgsl?raw';
import fogIntegralSource from '../fog.wgsl?raw';
import iblSamplingSource from '../ibl-sampling.wgsl?raw';
import iblSharedSource from '../ibl-shared.wgsl?raw';
import lightFunctionV1 from '../light-function_v1.wgsl?raw';
import lightFunctionAtlasBake from '../light-function-atlas-bake.wgsl?raw';
import lightFunctionAtlasDebugPip from '../light-function-atlas-debug-pip.wgsl?raw';
import lightFunctionScreen from '../light-function-screen.wgsl?raw';
import lightTextureResampleFragment from '../light-texture-resample-fragment.wgsl?raw';
import lightTextureResampleKernel from '../light-texture-resample-kernel.wgsl?raw';
import lightingAttenuationSource from '../lighting-attenuation.wgsl?raw';
import iesProfile from '../lighting-ies-profile.wgsl?raw';
import lightFunctionProjection from '../lighting-light-function.wgsl?raw';
import spotModifiers from '../lighting-spot-modifiers.wgsl?raw';
import proceduralV1Source from '../procedural_v1.wgsl?raw';
import candidate from '../ray-screen-candidate.wgsl?raw';
import sceneTemporalSource from '../scene-temporal.wgsl?raw';
import specularAa from '../specular-aa.wgsl?raw';
import standardDisplacement from '../standard-displacement.wgsl?raw';
import standardGBufferSource from '../standard-gbuffer.wgsl?raw';
import standardGbufferOutputSource from '../standard-gbuffer-output.wgsl?raw';
import surfaceV1Source from '../surface_v1.wgsl?raw';
import tangentFrame32Source from '../tangent-frame32.wgsl?raw';
import tbnSource from '../tbn.wgsl?raw';
import textureCoordinates from '../texture-coordinates.wgsl?raw';
import {
  joinWgsl,
  preprocessWgslDefines,
  type SurfaceV1PreambleSwitches,
  shaderSection,
  withoutImportPath,
} from './helpers.js';

export const STANDARD_GBUFFER_WGSL = standardGBufferSource;
export const SCENE_TEMPORAL_WGSL = /*#__PURE__*/ (() =>
  sceneTemporalSource.replace(/^#define_import_path[^\n]*\n/, ''))();
export const SURFACE_GEOMETRY_NORMAL_WGSL = /*#__PURE__*/ (() => {
  const start = surfaceV1Source.indexOf('fn surfaceGeometryNormal(');
  const end = surfaceV1Source.indexOf('\nfn surfaceEmissionOnly(', start);
  if (start < 0 || end < 0) throw new Error('Missing surfaceGeometryNormal in surface_v1.wgsl');
  return surfaceV1Source.slice(start, end);
})();
export const SCREEN_PROBE_CANDIDATE_WGSL = /*#__PURE__*/ withoutImportPath(candidate);
export const SPECULAR_AA_WGSL = /*#__PURE__*/ withoutImportPath(specularAa);
export const ENVIRONMENT_MULTI_SCATTERING_WGSL = /*#__PURE__*/ (() => {
  const envMultiScatterMatch = iblSamplingSource.match(
    /fn environmentMultiScattering\([^{}]*\)\s*->\s*vec3<f32>\s*\{[^{}]*\}/,
  );
  if (envMultiScatterMatch === null) {
    throw new Error('ibl-sampling.wgsl missing environmentMultiScattering');
  }
  return envMultiScatterMatch[0];
})();
export const HORIZON_SPECULAR_OCCLUSION_WGSL = /*#__PURE__*/ (() => {
  const horizonSpecOccMatch = iblSharedSource.match(
    /fn standardHorizonSpecularOcclusion\([^{}]*\)\s*->\s*f32\s*\{[^{}]*\}/,
  );
  if (horizonSpecOccMatch === null) {
    throw new Error('ibl-shared.wgsl missing standardHorizonSpecularOcclusion');
  }
  return horizonSpecOccMatch[0];
})();
export const APPROXIMATE_DIRECT_DFG_WGSL = /*#__PURE__*/ shaderSection(
  brdfSource,
  'struct DirectDfgTerms {',
  'fn sampleDirectDfg(',
);
export const DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL = /*#__PURE__*/ shaderSection(
  commonSource,
  'fn directionalShadowCasterBias',
  'struct DirectLightSlot {',
);
export const TBN_NORMAL_BUMP_WGSL = /*#__PURE__*/ shaderSection(
  tbnSource,
  'fn decodeTangentSpaceNormalRg',
  'fn applyTBN',
);
export const ALPHA_HASH_WGSL = /*#__PURE__*/ shaderSection(
  alphaHashSource,
  'var<private> alphaHashTemporalSample',
  'fn applyAlphaHash',
);
export const MATERIAL_OUTPUT_ALPHA_WGSL = /*#__PURE__*/ shaderSection(
  alphaHashSource,
  'fn materialOutputAlpha',
  'fn materialOutputColor',
);
export const VERTEX_DISPLACEMENT_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    withoutImportPath(textureCoordinates),
    shaderSection(standardDisplacement, 'fn displaceVertex', '#endif'),
  ))();
export const EVAL_DISTANCE_ATTENUATION_WGSL = /*#__PURE__*/ shaderSection(
  lightingAttenuationSource,
  'fn evalDistanceAttenuation',
  'fn evalSpotCone',
);
export const LIGHT_FUNCTION_V1_WGSL = lightFunctionV1;
export const LIGHT_FUNCTION_ATLAS_BAKE_WGSL = lightFunctionAtlasBake;
export const LIGHT_FUNCTION_SCREEN_WGSL = lightFunctionScreen;
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL = /*#__PURE__*/ withoutImportPath(
  lightFunctionAtlasDebugPip,
);

export const LIGHT_FUNCTION_PROJECTION_WGSL = /*#__PURE__*/ shaderSection(
  lightFunctionProjection,
  'struct LightFunctionAtlasLightInfo',
  '#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS',
);
export const LIGHT_MODIFIER_PROJECTION_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    shaderSection(iesProfile, 'fn sampleIesTexture(', 'fn sampleIesProfile('),
    shaderSection(spotModifiers, 'fn spotModifierLocalDirection(', 'fn spotModifierProduct('),
  ))();
export const LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL = /*#__PURE__*/ (() =>
  `${withoutImportPath(lightTextureResampleKernel)}\n${lightTextureResampleFragment.slice(lightTextureResampleFragment.indexOf('\n') + 1)}`)();
/** Single-authority pure stage-agnostic procedural material & texture math atoms (`forgeax_material::procedural_v1`). */
export const PROCEDURAL_V1_WGSL = /*#__PURE__*/ withoutImportPath(proceduralV1Source);
export const HEIGHT_FOG_INTEGRAL_WGSL = /*#__PURE__*/ shaderSection(
  fogIntegralSource,
  'const FOG_LN2',
  'fn fogOpticalDepth(',
);

/** Single-authority 32-bit packed tangent frame decoder (`TangentFrame32`, `decodeTangentFrame32`). */
export const TANGENT_FRAME32_WGSL = /*#__PURE__*/ withoutImportPath(tangentFrame32Source);

/** Single-authority TBN normal/bump decoding and Gram-Schmidt basis helpers from `tbn.wgsl`. */
export const TBN_FULL_WGSL = /*#__PURE__*/ withoutImportPath(tbnSource);

/** Single-authority per-slot UV linear transform and scrolled offset helpers from `texture-coordinates.wgsl`. */
export const TEXTURE_COORDINATES_WGSL = /*#__PURE__*/ withoutImportPath(textureCoordinates);

/**
 * Single-authority 6-plane view & local material clipping helpers derived from `clipping.wgsl`.
 * Exposes binding-free `clippedByPlanes`, `applyLocalClipping`, `applyViewClipping`,
 * `viewClippingRejected`, `ViewClippingCap`, and `viewClippingCap` accepting explicit 6-plane arrays.
 */
export const CLIPPING_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    shaderSection(clippingSource, 'fn clippedByPlanes(', 'fn viewClippingRejected('),
    /* wgsl */ `fn viewClippingRejected(positionWS: vec3<f32>, shadow: bool, planes: array<vec4<f32>, 6>, control: vec4<f32>) -> bool {
  return (!shadow || control.z > 0.5) && clippedByPlanes(positionWS, planes, control);
}

fn applyViewClipping(positionWS: vec3<f32>, shadow: bool, planes: array<vec4<f32>, 6>, control: vec4<f32>) {
  applyLocalClipping(positionWS, shadow, planes, control);
}
`,
    shaderSection(clippingSource, 'struct ViewClippingCap {', 'fn viewClippingCap('),
    /* wgsl */ `fn viewClippingCap(
  positionWS: vec3<f32>,
  frontFacing: bool,
  towardCamera: vec3<f32>,
  planes: array<vec4<f32>, 6>,
  control: vec4<f32>,
) -> ViewClippingCap {
  var cap = ViewClippingCap(false, positionWS, vec3<f32>(0.0));
  let count = min(u32(max(control.x, 0.0)), 6u);
  if (frontFacing || control.w < 0.5 || count == 0u) { return cap; }
  let intersection = control.y > 0.5;
  var reach = select(3.4e38, -3.4e38, intersection);
  var normal = vec3<f32>(0.0);
  for (var index = 0u; index < count; index++) {
    let plane = planes[index];
    let side = dot(plane.xyz, positionWS) + plane.w;
    let rate = dot(plane.xyz, towardCamera);
    if (side < 0.0) { continue; }
    if (rate >= 0.0) {
      if (intersection) { return cap; }
      continue;
    }
    let travel = -side / rate;
    if (select((travel < reach), (travel > reach), intersection)) {
      reach = travel;
      normal = plane.xyz;
    }
  }
  if (dot(normal, normal) == 0.0) { return cap; }
  cap.capped = true;
  cap.positionWS = positionWS + towardCamera * reach + normal * max(1e-5, 1e-6 * length(positionWS));
  cap.normalWS = -normal;
  return cap;
}`,
  ))();

/** Single-authority UE 5.8.1 `SphereMaxNoH` / `sunDiscSpecularTerms` directional disc specular from `brdf.wgsl`. */
export const BRDF_SUN_DISC_WGSL = /*#__PURE__*/ [
  /*#__PURE__*/ shaderSection(brdfSource, 'fn halfVectorTerms(', 'const DIRECT_MIN_ROUGHNESS'),
  /*#__PURE__*/ shaderSection(brdfSource, 'fn sphereMaxNoH(', 'fn standardDielectricF0('),
].join('\n');

/**
 * Single-authority Full & Compact GBuffer encoders (`GBufferOutput`, `CompactGBufferOutput`,
 * `encodeStandardSubsurfaceRadius`, `compactSubsurfaceCustomData`, `encodeStandardGBuffer`,
 * `encodeCompactStandardGBuffer`) from `standard-gbuffer-output.wgsl`.
 */
export const STANDARD_GBUFFER_OUTPUT_WGSL = /*#__PURE__*/ preprocessWgslDefines(
  withoutImportPath(standardGbufferOutputSource),
  new Set(),
);

/** Builds the complete `surface_v1.wgsl` preamble (`SurfaceInput`, `SurfaceData`, `SurfaceVertexInput`, `SurfaceLighting`, helpers) for active shading switches. */
export function buildSurfaceV1PreambleWgsl(
  switches: SurfaceV1PreambleSwitches = {},
  view: 'scene' | 'shadow' | 'uniform' | 'absolute' = 'absolute',
): string {
  const defines = new Set<string>();
  if (view === 'scene') defines.add('KERNEL_SURFACE_SCENE_VIEW');
  if (view === 'shadow') defines.add('KERNEL_SURFACE_SHADOW_VIEW');
  if (view === 'uniform') defines.add('KERNEL_SURFACE_UNIFORM_VIEW');
  if (switches.eye) defines.add('EYE_SHADING_MODEL');
  if (switches.hair) defines.add('HAIR_SHADING_MODEL');
  if (switches.thinTranslucent) defines.add('THIN_TRANSLUCENT');
  if (switches.subsurface) defines.add('SUBSURFACE_SHADING_MODEL');
  if (switches.diffuseTransmission) defines.add('SURFACE_DIFFUSE_TRANSMISSION');
  if (switches.instancePayload) defines.add('KERNEL_INSTANCE_PAYLOAD_AVAILABLE');
  if (switches.fragmentDerivatives) defines.add('KERNEL_FRAGMENT_DERIVATIVES_AVAILABLE');
  return preprocessWgslDefines(withoutImportPath(surfaceV1Source), defines);
}

/**
 * Single-authority `ENV_BRDF_LUT` and `DIRECT_DFG_LUT` texture lookup helpers composed from
 * `ibl-sampling.wgsl` and `brdf.wgsl` (designed to pair cleanly with `APPROXIMATE_DIRECT_DFG_WGSL`).
 */
export const STANDARD_ENV_BRDF_LUT_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    preprocessWgslDefines(
      shaderSection(iblSamplingSource, 'fn environmentDfg(', 'fn environmentScattering('),
      new Set(['ENV_BRDF_LUT']),
    ),
    preprocessWgslDefines(
      shaderSection(brdfSource, 'fn sampleDirectDfg(', 'fn directMultiScatter('),
      new Set(['DIRECT_DFG_LUT_AVAILABLE']),
    ),
  ))();
