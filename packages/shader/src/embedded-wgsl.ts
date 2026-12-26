import alphaHashSource from './alpha-hash.wgsl?raw';
import atmosphereOpticsSource from './atmosphere-optics.wgsl?raw';
import atmosphereTableAccessSource from './atmosphere-table-access.wgsl?raw';
import exposure from './auto-exposure-common.wgsl?raw';
import exposureFragment from './auto-exposure-fragment.wgsl?raw';
import exposureCompute from './auto-exposure-meter.wgsl?raw';
import bloomComposite from './bloom-composite.wgsl?raw';
import bloomFilter from './bloom-filter.wgsl?raw';
import bloomHorizontal from './bloom-horizontal.wgsl?raw';
import bloomPrefilter from './bloom-prefilter.wgsl?raw';
import bloomVertical from './bloom-vertical.wgsl?raw';
import brdfSource from './brdf.wgsl?raw';
import capsuleShadow from './capsule-shadow.wgsl?raw';
// --- Wave E Authoritative Material & Surface WGSL Raw Sources ---
import clippingSource from './clipping.wgsl?raw';
import cloudCompose from './cloud/compose.wgsl?raw';
import cloudCoordinates from './cloud/coordinates.wgsl?raw';
import cloudDepthMinMax from './cloud/depth-minmax.wgsl?raw';
import cloudGeometry from './cloud/geometry.wgsl?raw';
import cloudLighting from './cloud/lighting.wgsl?raw';
import cloudMedium from './cloud/medium.wgsl?raw';
import cloudReconstruct from './cloud/reconstruct.wgsl?raw';
import cloudShadow from './cloud/shadow.wgsl?raw';
import cloudShadowFilter from './cloud/shadow-filter.wgsl?raw';
import cloudTrace from './cloud/trace.wgsl?raw';
import commonSource from './common.wgsl?raw';
import decalApply from './decal-apply.wgsl?raw';
import decalApplyHdrSource from './decal-apply-hdr.wgsl?raw';
import decalProject from './decal-project.wgsl?raw';
import depthOfFieldSource from './depth-of-field.wgsl?raw';
import tileHelpers from './depth-of-field-tiles.wgsl?raw';
import tileCompute from './depth-of-field-tiles-compute.wgsl?raw';
import depthPyramidSampleSource from './depth-pyramid-sample.wgsl?raw';
import editorAssistanceCopy from './editor-assistance-copy.wgsl?raw';
import editorAssistanceTri from './editor-assistance-tri.wgsl?raw';
import gpuDrivenOcclusionCullSource from './gpu-driven-occlusion-cull.wgsl?raw';
import hdrpSsaoSource from './hdrp-ssao.wgsl?raw';
import hzbOcclusionDownsampleSource from './hzb-occlusion-downsample.wgsl?raw';
import hzbOcclusionMip0Source from './hzb-occlusion-mip0.wgsl?raw';
import iblPmremSource from './ibl-pmrem.wgsl?raw';
import iblPrefilterSource from './ibl-prefilter.wgsl?raw';
import iblSamplingSource from './ibl-sampling.wgsl?raw';
import iblSharedSource from './ibl-shared.wgsl?raw';
import lightFunctionV1 from './light-function_v1.wgsl?raw';
import lightFunctionAtlasBake from './light-function-atlas-bake.wgsl?raw';
import lightFunctionAtlasDebugPip from './light-function-atlas-debug-pip.wgsl?raw';
import lightFunctionScreen from './light-function-screen.wgsl?raw';
import lightShaftsSource from './light-shafts.wgsl?raw';
import lightTextureResampleFragment from './light-texture-resample-fragment.wgsl?raw';
import lightTextureResampleKernel from './light-texture-resample-kernel.wgsl?raw';
import lightingAttenuationSource from './lighting-attenuation.wgsl?raw';
import iesProfile from './lighting-ies-profile.wgsl?raw';
import lightFunctionProjection from './lighting-light-function.wgsl?raw';
import spotModifiers from './lighting-spot-modifiers.wgsl?raw';
import localExposureSource from './local-exposure.wgsl?raw';
import physicalAnisotropySource from './material/physical/anisotropy.wgsl?raw';
import physicalClearcoatSource from './material/physical/clearcoat.wgsl?raw';
import physicalIridescenceSource from './material/physical/iridescence.wgsl?raw';
import physicalSheenSource from './material/physical/sheen.wgsl?raw';
import morphGeometryComputeSource from './morph-geometry-compute.wgsl?raw';
import oitSource from './oit.wgsl?raw';
import oitCompositeSource from './oit-composite.wgsl?raw';
import oitKernelSource from './oit-kernel.wgsl?raw';
import planarReflectionSource from './planar-reflection.wgsl?raw';
import planarReflectionCompositeSource from './planar-reflection-composite.wgsl?raw';
import pointsLinesSource from './points-lines.wgsl?raw';
import halfSceneColor from './post-scene-color.wgsl?raw';
import candidate from './ray-screen-candidate.wgsl?raw';
import sceneTemporalSource from './scene-temporal.wgsl?raw';
import singleLayerWaterSource from './single-layer-water.wgsl?raw';
import singleLayerWaterSurfaceV1Source from './single-layer-water-surface_v1.wgsl?raw';
import skyProjection from './sky-sh.wgsl?raw';
import skyPolynomial from './sky-sh-polynomial.wgsl?raw';
import smaaBlend from './smaa-blend.wgsl?raw';
import smaaBlendPass from './smaa-blend-pass.wgsl?raw';
import smaaEdges from './smaa-edges.wgsl?raw';
import smaaWeights from './smaa-weights.wgsl?raw';
import specularAa from './specular-aa.wgsl?raw';
import ssrRaySource from './ssr-ray.wgsl?raw';
import ssrTraceSource from './ssr-trace.wgsl?raw';
import standardDisplacement from './standard-displacement.wgsl?raw';
import standardGBufferSource from './standard-gbuffer.wgsl?raw';
import standardGbufferOutputSource from './standard-gbuffer-output.wgsl?raw';
import standardLightingSource from './standard-lighting.wgsl?raw';
import stereoComposite from './stereo-composite.wgsl?raw';
import stereoEyeBlit from './stereo-eye-blit.wgsl?raw';
import surfaceV1Source from './surface_v1.wgsl?raw';
import tangentFrame32Source from './tangent-frame32.wgsl?raw';
import tbnSource from './tbn.wgsl?raw';
import textureCoordinates from './texture-coordinates.wgsl?raw';
import thinTranslucentSource from './thin-translucent.wgsl?raw';
import volumeCompositeSource from './volume/volume-composite.wgsl?raw';
import volumeComposite3dSource from './volume/volume-composite-3d.wgsl?raw';
import volumeInjectSource from './volume/volume-inject.wgsl?raw';
import volumeInject3dSource from './volume/volume-inject-3d.wgsl?raw';
import volumeIntegrateSource from './volume/volume-integrate.wgsl?raw';
import volumeIntegrate3dSource from './volume/volume-integrate-3d.wgsl?raw';
import volumeScatterTemporal3dSource from './volume/volume-scatter-temporal-3d.wgsl?raw';
import volumeTemporalSource from './volume/volume-temporal.wgsl?raw';
import waterReflectionCompositeSource from './water-reflection-composite.wgsl?raw';
import waterTileClassifySource from './water-tile-classify.wgsl?raw';

/** Sources embedded by the Shader build and consumed directly by runtime pipelines. */
export const BLOOM_PREFILTER_WGSL = bloomPrefilter;
export const BLOOM_FILTER_WGSL = bloomFilter.replace(/^#define_import_path[^\n]*\n/, '');
export const BLOOM_HORIZONTAL_WGSL = bloomHorizontal;
export const BLOOM_VERTICAL_WGSL = bloomVertical;
export const BLOOM_COMPOSITE_WGSL = bloomComposite;
export const STANDARD_GBUFFER_WGSL = standardGBufferSource;
export const SCENE_TEMPORAL_WGSL = sceneTemporalSource.replace(/^#define_import_path[^\n]*\n/, '');
export const SURFACE_GEOMETRY_NORMAL_WGSL = (() => {
  const start = surfaceV1Source.indexOf('fn surfaceGeometryNormal(');
  const end = surfaceV1Source.indexOf('\nfn surfaceEmissionOnly(', start);
  if (start < 0 || end < 0) throw new Error('Missing surfaceGeometryNormal in surface_v1.wgsl');
  return surfaceV1Source.slice(start, end);
})();
export const POST_SCENE_COLOR_HALF_WGSL = halfSceneColor;
export const AUTO_EXPOSURE_COMMON_WGSL = exposure;
export const LOCAL_EXPOSURE_WGSL = localExposureSource;
export const AUTO_EXPOSURE_METER_WGSL = `${exposure}\n${exposureCompute}`;
export const AUTO_EXPOSURE_FRAGMENT_WGSL = `${exposure}\n${exposureFragment}`;
export const DEPTH_OF_FIELD_TILES_WGSL = [tileHelpers.replace(/^#.*$/gm, ''), tileCompute].join(
  '\n',
);
const DOF_FULLSCREEN_HEADER_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}
`;
function preprocessDofWgsl(source: string, msaa: boolean, standardZ: boolean): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '#ifndef DOF_MSAA') {
      stack.push(!msaa);
      continue;
    }
    if (trimmed === '#ifdef DOF_MSAA') {
      stack.push(msaa);
      continue;
    }
    if (trimmed === '#ifdef DOF_STANDARD_Z') {
      stack.push(standardZ);
      continue;
    }
    if (trimmed === '#ifndef DOF_STANDARD_Z') {
      stack.push(!standardZ);
      continue;
    }
    if (trimmed === '#else') {
      if (stack.length > 0) stack[stack.length - 1] = !stack[stack.length - 1];
      continue;
    }
    if (trimmed === '#endif') {
      stack.pop();
      continue;
    }
    if (trimmed.startsWith('#define_import_path') || trimmed.startsWith('#import')) {
      continue;
    }
    if (stack.every(Boolean)) out.push(line);
  }
  return out.join('\n');
}
export const DEPTH_OF_FIELD_WGSL = [
  DOF_FULLSCREEN_HEADER_WGSL,
  tileHelpers.replace(/^#.*$/gm, ''),
  preprocessDofWgsl(depthOfFieldSource, false, false),
].join('\n');
export const DEPTH_OF_FIELD_MSAA_WGSL = [
  DOF_FULLSCREEN_HEADER_WGSL,
  tileHelpers.replace(/^#.*$/gm, ''),
  preprocessDofWgsl(depthOfFieldSource, true, false),
].join('\n');
export const SKY_SH_WGSL = skyPolynomial.slice(skyPolynomial.indexOf('\n') + 1) + skyProjection;
const withoutImportPath = (module: string) => module.replace(/^#define_import_path[^\n]*\n/, '');
export const SCREEN_PROBE_CANDIDATE_WGSL = withoutImportPath(candidate);
export const SMAA_BLEND_WGSL = withoutImportPath(smaaBlend);
export const SPECULAR_AA_WGSL = withoutImportPath(specularAa);
export const PLANAR_REFLECTION_WGSL = withoutImportPath(planarReflectionSource);
const envMultiScatterMatch = iblSamplingSource.match(
  /fn environmentMultiScattering\([^{}]*\)\s*->\s*vec3<f32>\s*\{[^{}]*\}/,
);
if (envMultiScatterMatch === null) {
  throw new Error('ibl-sampling.wgsl missing environmentMultiScattering');
}
export const ENVIRONMENT_MULTI_SCATTERING_WGSL = envMultiScatterMatch[0];
export const APPROXIMATE_DIRECT_DFG_WGSL = shaderSection(
  brdfSource,
  'struct DirectDfgTerms {',
  'fn sampleDirectDfg(',
);
const gtaoSliceMatch = hdrpSsaoSource.match(
  /fn gtaoSliceIntegral\([^{}]*\)\s*->\s*f32\s*\{[^{}]*\}/,
);
if (gtaoSliceMatch === null) {
  throw new Error('hdrp-ssao.wgsl missing gtaoSliceIntegral');
}
export const GTAO_SLICE_INTEGRAL_WGSL = gtaoSliceMatch[0];
export const CAPSULE_SHADOW_WGSL = withoutImportPath(capsuleShadow);
export const DECAL_PROJECT_WGSL = decalProject;

const DECAL_VIEW_STRUCT_WGSL = /* wgsl */ `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
};
struct ReconstructedDepthSurface {
  position : vec3<f32>,
  normal : vec3<f32>,
};
`;

function shaderSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) throw new Error(`Missing shared lighting shader section ${first}`);
  return source.slice(start, end);
}

const DECAL_DEPTH_HELPERS_WGSL = shaderSection(
  commonSource,
  'fn depthSurfaceCameraFacing',
  'fn sampleMaterialTextureLinear',
);

const DECAL_TBN_HELPERS_WGSL = shaderSection(
  tbnSource,
  'fn decodeTangentSpaceNormalRg',
  'fn perturbBumpNormal',
);

const DECAL_PROJECT_BODY_WGSL = decalProject
  .replace(/^\s*#import[^\n]*\n/gm, '')
  .replace(/^\s*@group\(1\)\s*@binding\(2\)\s*var\s+sceneNormal[^\n]*\n/m, '')
  .replace(/@fragment\s+fn\s+fs_main[\s\S]*?(?=@fragment\s+fn\s+fs_depth)/m, '');

export const DECAL_PROJECT_DEPTH_WGSL = [
  DECAL_VIEW_STRUCT_WGSL,
  DECAL_TBN_HELPERS_WGSL,
  DECAL_DEPTH_HELPERS_WGSL,
  DECAL_PROJECT_BODY_WGSL,
].join('\n');
export const DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL = shaderSection(
  commonSource,
  'fn directionalShadowCasterBias',
  'struct DirectLightSlot {',
);
export const TBN_NORMAL_BUMP_WGSL = shaderSection(
  tbnSource,
  'fn decodeTangentSpaceNormalRg',
  'fn applyTBN',
);
export const ALPHA_HASH_WGSL = shaderSection(
  alphaHashSource,
  'var<private> alphaHashTemporalSample',
  'fn applyAlphaHash',
);
export const MATERIAL_OUTPUT_ALPHA_WGSL = shaderSection(
  alphaHashSource,
  'fn materialOutputAlpha',
  'fn materialOutputColor',
);
export const VERTEX_DISPLACEMENT_WGSL = [
  withoutImportPath(textureCoordinates),
  shaderSection(standardDisplacement, 'fn displaceVertex', '#endif'),
].join('\n');
export const EVAL_DISTANCE_ATTENUATION_WGSL = shaderSection(
  lightingAttenuationSource,
  'fn evalDistanceAttenuation',
  'fn evalSpotCone',
);
export const LIGHT_FUNCTION_V1_WGSL = lightFunctionV1;
export const LIGHT_FUNCTION_ATLAS_BAKE_WGSL = lightFunctionAtlasBake;
export const LIGHT_FUNCTION_SCREEN_WGSL = lightFunctionScreen;
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL = withoutImportPath(lightFunctionAtlasDebugPip);

export const LIGHT_FUNCTION_PROJECTION_WGSL = shaderSection(
  lightFunctionProjection,
  'struct LightFunctionAtlasLightInfo',
  '#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS',
);
export const LIGHT_MODIFIER_PROJECTION_WGSL = [
  shaderSection(iesProfile, 'fn sampleIesTexture(', 'fn sampleIesProfile('),
  shaderSection(spotModifiers, 'fn spotModifierLocalDirection(', 'fn spotModifierProduct('),
].join('\n');
export const LIGHT_TEXTURE_RESAMPLE_RASTER_WGSL = `${withoutImportPath(lightTextureResampleKernel)}\n${lightTextureResampleFragment.slice(lightTextureResampleFragment.indexOf('\n') + 1)}`;

/** Shared volumetric cloud planetary shell, multi-scattering phase/octaves, Beer integral, and shadow segment math. */
export const CLOUD_GEOMETRY_WGSL = withoutImportPath(cloudGeometry);
export const CLOUD_LIGHTING_MATH_WGSL = (() => {
  const start = cloudLighting.indexOf('const CLOUD_ISOTROPIC_PHASE');
  if (start < 0) throw new Error('Missing CLOUD_ISOTROPIC_PHASE in cloud/lighting.wgsl');
  return cloudLighting.slice(start);
})();
export const CLOUD_ONE_MINUS_BEER_WGSL = shaderSection(
  cloudTrace,
  'fn cloud_one_minus_beer(',
  'fn cloud_segment_transfer(',
);
export const CLOUD_SHADOW_SEGMENT_WGSL = shaderSection(
  cloudShadow,
  'fn cloud_shadow_segment(',
  'fn cloud_shadow_accumulate(',
);
export const CLOUD_SHADOW_WGSL = cloudShadow
  .replace(/^\s*#define_import_path[^\n]*\n/gm, '')
  .replace(/^\s*#import[^\n]*\n/gm, '');
export const CLOUD_SHADOW_FILTER_WGSL = [
  DOF_FULLSCREEN_HEADER_WGSL,
  CLOUD_GEOMETRY_WGSL,
  CLOUD_SHADOW_WGSL,
  cloudShadowFilter
    .replace(/^\s*#define_import_path[^\n]*\n/gm, '')
    .replace(/^\s*#import[^\n]*\n/gm, '')
    .replace('@group(1) @binding(0)', '@group(0) @binding(0)'),
].join('\n');
export const CLOUD_RECONSTRUCT_WGSL = cloudReconstruct.replace(
  /^\s*#define_import_path[^\n]*\n/gm,
  '',
);
export const CLOUD_COMPOSE_WGSL = cloudCompose
  .replace(/^\s*#define_import_path[^\n]*\n/gm, '')
  .replace(/^\s*#import[^\n]*\n/gm, '');

/**
 * Authoritative display-to-scene barrel distortion coordinate function shared
 * between the GPU post-process pass and f32 device precision probes.
 */
export const BARREL_DISTORTION_WGSL_COORDINATE = /* wgsl */ `
struct BarrelDistortionParams {
  strength : f32,
  centerX : f32,
  centerY : f32,
  radiusSquared : f32,
};

fn barrel_distortion_display_to_scene_uv(
  inputUv : vec2<f32>,
  params : BarrelDistortionParams,
  dimensions : vec2<f32>,
) -> vec2<f32> {
  let aspect = dimensions.x / max(dimensions.y, 1.0);
  let p = vec2<f32>(
    2.0 * aspect * (inputUv.x - params.centerX),
    2.0 * (inputUv.y - params.centerY),
  );
  let t = dot(p, p) / max(params.radiusSquared, 1e-6);
  let scale = (1.0 - params.strength) / (1.0 - params.strength * t);
  return saturate(
    vec2<f32>(
      params.centerX + (inputUv.x - params.centerX) * scale,
      params.centerY + (inputUv.y - params.centerY) * scale,
    ),
  );
}
`;

/** Authoritative fullscreen barrel distortion WGSL pass (group 1 bindings 0..2). */
export const BARREL_DISTORTION_WGSL = /* wgsl */ `${BARREL_DISTORTION_WGSL_COORDINATE}
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

@group(1) @binding(0) var sceneColor : texture_2d<f32>;
@group(1) @binding(1) var sceneSampler : sampler;
@group(1) @binding(2) var<uniform> params : BarrelDistortionParams;

@vertex
fn vs_main(@builtin(vertex_index) vertex_index : u32) -> FullscreenOutput {
  return fullscreen_triangle(vertex_index);
}

@fragment
fn fs_main(input : FullscreenOutput) -> @location(0) vec4<f32> {
  let dimensions = vec2<f32>(textureDimensions(sceneColor));
  let sampleUv = barrel_distortion_display_to_scene_uv(input.uv, params, dimensions);
  return textureSampleLevel(sceneColor, sceneSampler, sampleUv, 0.0);
}
`;

const POINTS_LINES_KERNEL_PREAMBLE = /* wgsl */ `
const view : u32 = 0u;
fn applyViewClipping(_worldPos : vec3<f32>, _invert : bool) {}
fn vertex_height_fog(_v : u32, _worldPos : vec3<f32>) -> f32 { return 0.0; }
fn forward_fog(_v : u32, _worldPos : vec3<f32>, _vh : f32, color : vec3<f32>, _alpha : f32) -> vec3<f32> { return color; }
`;

/** Authoritative standalone kernel WGSL composed directly from points-lines.wgsl + texture-coordinates.wgsl. */
export const POINTS_LINES_KERNEL_WGSL = [
  textureCoordinates.replace(/^#.*$/gm, ''),
  POINTS_LINES_KERNEL_PREAMBLE,
  pointsLinesSource.replace(/^#.*$/gm, ''),
].join('\n');

const BLOOM_DOWNSAMPLE_TILE_SIZE = 8;

/** Single-dispatch compute box-reduction pyramid for standard compute bloom (`reduce_bloom`). */
export function buildBloomDownsampleWgsl(levelCount: number): string {
  const levels = Array.from({ length: Math.max(1, levelCount | 0) }, (_, i) => i + 1);
  return /* wgsl */ `
@group(0) @binding(0) var scene: texture_2d<f32>;
${levels.map((level) => `@group(0) @binding(${level}) var level${level}: texture_storage_2d<rgba16float, write>;`).join('\n')}
var<workgroup> tile: array<vec4<f32>, 64>;

fn bloomMipPrecision(value: vec4<f32>) -> vec4<f32> {
  const stepsPerUnit = 16777216.0;
  let subnormal = round(value * stepsPerUnit) / stepsPerUnit;
  return select(quantizeToF16(value), subnormal, abs(value) < vec4<f32>(1.0 / 16384.0));
}

@compute @workgroup_size(8, 8)
fn reduce_bloom(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(local_invocation_id) local: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  if (all(id.xy < textureDimensions(level1))) {
    let p = vec2<i32>(id.xy * 2u);
    let edge = vec2<i32>(textureDimensions(scene)) - 1;
    let color = (textureLoad(scene, p, 0) +
      textureLoad(scene, min(p + vec2<i32>(1, 0), edge), 0) +
      textureLoad(scene, min(p + vec2<i32>(0, 1), edge), 0) +
      textureLoad(scene, min(p + 1, edge), 0)) * 0.25;
    let stored = bloomMipPrecision(color);
    tile[lane] = stored;
    textureStore(level1, vec2<i32>(id.xy), stored);
  }
${levels
  .slice(1)
  .map((level) => {
    const size = 2 ** (level - 1);
    const priorSize = size >> 1;
    return /* wgsl */ `
  workgroupBarrier();
  if (all(local.xy % ${size}u == vec2<u32>(0u))) {
    let pixel = id.xy / ${size}u;
    if (all(pixel < textureDimensions(level${level}))) {
      let prior = textureDimensions(level${level - 1});
      let x = select(0u, ${priorSize}u, pixel.x * 2u + 1u < prior.x);
      let y = select(0u, ${BLOOM_DOWNSAMPLE_TILE_SIZE * priorSize}u, pixel.y * 2u + 1u < prior.y);
      let color = (tile[lane] + tile[lane + x] + tile[lane + y] + tile[lane + x + y]) * 0.25;
      let stored = bloomMipPrecision(color);
      ${level === levels.length ? '' : 'tile[lane] = stored;'}
      textureStore(level${level}, vec2<i32>(pixel), stored);
    }
  }`;
  })
  .join('\n')}
}
`;
}

export const BLOOM_DOWNSAMPLE_4_WGSL = buildBloomDownsampleWgsl(4);

/**
 * Resolves `#ifdef` / `#ifndef` / `#else` / `#endif` against `defines` and drops every other
 * directive line, so an import-composed module can be embedded in a self-contained program.
 */
export function stripShaderDirectives(source: string, defines: ReadonlySet<string>): string {
  const out: string[] = [];
  const active: boolean[] = [];
  for (const line of source.split('\n')) {
    const text = line.trimStart();
    if (!text.startsWith('#')) {
      if (active.every(Boolean)) out.push(line);
      continue;
    }
    const [directive, name = ''] = text.split(/\s+/);
    if (directive === '#if') {
      const negated = name.startsWith('!');
      const token = negated ? name.slice(1) : name;
      active.push(negated ? !defines.has(token) : defines.has(token));
    } else if (directive === '#ifdef') active.push(defines.has(name));
    else if (directive === '#ifndef') active.push(!defines.has(name));
    else if (directive === '#else') active.push(!active.pop());
    else if (directive === '#endif') active.pop();
  }
  return out.join('\n');
}

export function preprocessWgslDefines(source: string, defines: ReadonlySet<string>): string {
  return stripShaderDirectives(source, defines);
}

const VOLUME_LIGHTING_ATTENUATION_WGSL = [
  shaderSection(lightingAttenuationSource, 'fn decodeSpotDecay(', 'fn evalSpotAttenuation('),
  lightingAttenuationSource.slice(lightingAttenuationSource.indexOf('fn projectSpotUv(')),
].join('\n');
const VOLUME_DIRECT_LIGHT_SLOT_WGSL = shaderSection(
  commonSource,
  'struct DirectLightSlot {',
  '@group(0) @binding(0) var<uniform> view : View;',
);
const VOLUME_VIEW_STRUCT_WGSL = preprocessWgslDefines(
  shaderSection(
    commonSource,
    'struct AtmosphereMedium {',
    'fn screenSpaceReflectionRoughnessFade(',
  ),
  new Set(['LIGHT_FUNCTION_ATLAS_BINDINGS']),
);
const VOLUME_VIEW_ATMOSPHERE_ENABLED_WGSL = shaderSection(
  commonSource,
  'fn view_atmosphere_aerial_enabled(',
  'fn view_atmosphere_ue5(',
);
const VOLUME_ATMOSPHERE_TABLE_ACCESS_WGSL = preprocessWgslDefines(
  atmosphereTableAccessSource,
  new Set(['STORAGE_BUFFER_AVAILABLE']),
);
const VOLUME_ATMOSPHERE_OPTICS_WGSL = preprocessWgslDefines(
  [
    shaderSection(atmosphereOpticsSource, 'fn atmosphere_position(', 'fn atmosphere_medium('),
    shaderSection(atmosphereOpticsSource, 'fn atmosphere_sphere(', 'fn atmosphere_interval('),
    shaderSection(
      atmosphereOpticsSource,
      'fn atmosphere_planet_visibility(',
      'fn atmosphere_rayleigh_phase(',
    ),
    shaderSection(
      atmosphereOpticsSource,
      'fn atmosphere_sub_uv(',
      'fn atmosphere_transmittance_ray(',
    ),
    shaderSection(
      atmosphereOpticsSource,
      'fn atmosphere_solar_transmittance(',
      'fn atmosphere_ground_solar_transmittance(',
    ),
  ].join('\n'),
  new Set(['STORAGE_BUFFER_AVAILABLE']),
);

/** Authoritative 4-pass canonical froxel volumetric fog WGSL composed from `volume/volume-*.wgsl`. */
export const VOLUME_INJECT_KERNEL_WGSL = [
  VOLUME_DIRECT_LIGHT_SLOT_WGSL,
  VOLUME_LIGHTING_ATTENUATION_WGSL,
  preprocessWgslDefines(volumeInjectSource, new Set(['VOLUME_KERNEL_PIPELINE'])),
].join('\n');

export function volumeVirtualShadowInjectWgsl(virtualSampling: string): string {
  return [
    VOLUME_DIRECT_LIGHT_SLOT_WGSL,
    VOLUME_LIGHTING_ATTENUATION_WGSL,
    virtualSampling,
    preprocessWgslDefines(
      volumeInjectSource,
      new Set(['VOLUME_KERNEL_PIPELINE', 'VOLUME_VIRTUAL_SHADOW']),
    ),
  ].join('\n');
}

function buildVolumeIntegrateKernelWgsl(msaaDepth: boolean): string {
  const defines = new Set(['VOLUME_KERNEL_PIPELINE']);
  if (msaaDepth) defines.add('VOLUME_MSAA_DEPTH');
  return [
    VOLUME_VIEW_STRUCT_WGSL,
    VOLUME_DIRECT_LIGHT_SLOT_WGSL,
    VOLUME_VIEW_ATMOSPHERE_ENABLED_WGSL,
    VOLUME_LIGHTING_ATTENUATION_WGSL,
    VOLUME_ATMOSPHERE_TABLE_ACCESS_WGSL,
    VOLUME_ATMOSPHERE_OPTICS_WGSL,
    LIGHT_FUNCTION_PROJECTION_WGSL,
    preprocessWgslDefines(volumeIntegrateSource, defines),
  ].join('\n');
}

export const VOLUME_INTEGRATE_KERNEL_WGSL = buildVolumeIntegrateKernelWgsl(false);
export const VOLUME_INTEGRATE_KERNEL_MSAA_WGSL = buildVolumeIntegrateKernelWgsl(true);
export const VOLUME_TEMPORAL_KERNEL_WGSL = withoutImportPath(volumeTemporalSource);

function buildVolumeCompositeKernelWgsl(
  neighbors: 2 | 4 | 8,
  msaaDepth: boolean,
  occlusion = false,
): string {
  const defines = new Set([`VOLUME_COMPOSITE_NEIGHBORS_${neighbors}`]);
  if (occlusion) defines.add('LIGHT_SHAFT_OCCLUSION');
  if (msaaDepth) defines.add('VOLUME_MSAA_DEPTH');
  return preprocessWgslDefines(volumeCompositeSource, defines);
}

export const VOLUME_COMPOSITE_KERNEL_2_WGSL = buildVolumeCompositeKernelWgsl(2, false);
export const VOLUME_COMPOSITE_KERNEL_4_WGSL = buildVolumeCompositeKernelWgsl(4, false);
export const VOLUME_COMPOSITE_KERNEL_8_WGSL = buildVolumeCompositeKernelWgsl(8, false);
export const VOLUME_COMPOSITE_KERNEL_2_MSAA_WGSL = buildVolumeCompositeKernelWgsl(2, true);
export const VOLUME_COMPOSITE_KERNEL_4_MSAA_WGSL = buildVolumeCompositeKernelWgsl(4, true);
export const VOLUME_COMPOSITE_KERNEL_8_MSAA_WGSL = buildVolumeCompositeKernelWgsl(8, true);
export const VOLUME_COMPOSITE_KERNEL_2_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  2,
  false,
  true,
);

const VOLUME_CLOUD_SHADOW_HELPERS_WGSL = [
  (() => {
    const start = cloudShadow.indexOf('const CLOUD_SHADOW_METERS_PER_KM');
    if (start < 0) throw new Error('Missing CLOUD_SHADOW_METERS_PER_KM in cloud/shadow.wgsl');
    return cloudShadow.slice(start);
  })(),
  `fn cloud_direct_solar_factor(
  worldPosition: vec3<f32>,
  shadowOrigin: vec4<f32>,
  shadowRight: vec3<f32>,
  shadowUp: vec3<f32>,
  shadowProjection: vec4<f32>,
) -> f32 {
  let available = (shadowProjection.w > 0.5 || shadowProjection.y > 0.5) && shadowProjection.z < 0.5 && shadowProjection.x > 0.0;
  if (!available) { return 1.0; }
  let offset = worldPosition - shadowOrigin.xyz;
  let uv = cloud_shadow_uv(offset, shadowRight, shadowUp, shadowProjection.x);
  if (shadowProjection.w > 0.5) {
    let depthMeters = dot(offset, -normalize(cross(shadowRight, shadowUp)));
    let farMeters = select(0.0, shadowOrigin.w, shadowProjection.w > 1.5);
    return cloud_shadow_receiver_beer_factor(cloudShadowMap, uv, depthMeters, farMeters, shadowProjection.y);
  }
  return 1.0;
}`,
].join('\n');

/** UE 5.9 3D froxel Volumetric Fog shaders (MaterialSetup -> LightScattering+Temporal -> FinalIntegration -> Composite). */
export const VOLUME_INJECT_3D_WGSL = [
  VOLUME_VIEW_STRUCT_WGSL,
  withoutImportPath(volumeInject3dSource),
].join('\n');

export function buildVolumeScatterTemporal3dWgsl(options?: {
  readonly pointShadow?: boolean;
  readonly virtualSampling?: string;
}): string {
  const defines = new Set<string>();
  if (options?.pointShadow === true) defines.add('VOLUME_POINT_SHADOW');
  if (options?.virtualSampling !== undefined) defines.add('VOLUME_VIRTUAL_SHADOW');
  return [
    VOLUME_VIEW_STRUCT_WGSL,
    VOLUME_DIRECT_LIGHT_SLOT_WGSL,
    VOLUME_VIEW_ATMOSPHERE_ENABLED_WGSL,
    VOLUME_LIGHTING_ATTENUATION_WGSL,
    VOLUME_ATMOSPHERE_TABLE_ACCESS_WGSL,
    VOLUME_ATMOSPHERE_OPTICS_WGSL,
    LIGHT_FUNCTION_PROJECTION_WGSL,
    VOLUME_CLOUD_SHADOW_HELPERS_WGSL,
    ...(options?.virtualSampling !== undefined ? [options.virtualSampling] : []),
    preprocessWgslDefines(volumeScatterTemporal3dSource, defines),
  ].join('\n');
}

export const VOLUME_INTEGRATE_3D_WGSL = [
  VOLUME_VIEW_STRUCT_WGSL,
  withoutImportPath(volumeIntegrate3dSource),
].join('\n');

export function buildVolumeComposite3dWgsl(msaaDepth: boolean, occlusion = false): string {
  const defines = new Set<string>();
  if (msaaDepth) defines.add('VOLUME_MSAA_DEPTH');
  if (occlusion) defines.add('LIGHT_SHAFT_OCCLUSION');
  return preprocessWgslDefines(volumeComposite3dSource, defines);
}
export const VOLUME_COMPOSITE_KERNEL_2_MSAA_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  2,
  true,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_4_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  4,
  false,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_4_MSAA_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  4,
  true,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_8_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  8,
  false,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_8_MSAA_OCCLUSION_WGSL = buildVolumeCompositeKernelWgsl(
  8,
  true,
  true,
);

/** Single-authority CubeUV PMREM array sampling helpers from `ibl-pmrem.wgsl`. */
export const PMREM_ARRAY_SAMPLING_WGSL = withoutImportPath(iblPmremSource);

/** Single-authority reflection probe box projection helper from `ibl-sampling.wgsl`. */
export const IBL_BOX_PROJECT_WGSL = (() => {
  const start = iblSamplingSource.indexOf('fn box_project(');
  if (start < 0) throw new Error('ibl-sampling.wgsl missing box_project');
  return iblSamplingSource.slice(start);
})();

const IBL_SHARED_PREFILTER_HELPERS_WGSL = [
  'const PI: f32 = 3.14159265;',
  shaderSection(iblSharedSource, 'fn radicalInverseVdC(', 'fn iblDGGX('),
  shaderSection(iblSharedSource, 'fn importanceSampleGGX(', 'fn fresnelSchlickRoughness('),
].join('\n');

/** Standalone single-authority GPU PMREM prefilter shader composed from `ibl-prefilter.wgsl`. */
export const IBL_PREFILTER_PMREM_WGSL = [
  IBL_SHARED_PREFILTER_HELPERS_WGSL,
  PMREM_ARRAY_SAMPLING_WGSL,
  iblPrefilterSource.replace(/^\s*#(define_import_path|import)[^\n]*\n/gm, ''),
].join('\n');

/** Single-authority transmission refraction, thickness, Beer-Lambert, and backdrop sampling WGSL from `standard-lighting.wgsl`. */
export const STANDARD_TRANSMISSION_WGSL = [
  shaderSection(
    iblSamplingSource,
    'struct EnvironmentScattering {',
    'fn environmentMultiScattering(',
  ),
  shaderSection(iblSamplingSource, 'fn environmentSingleScatteringFromDfg(', 'fn environmentDfg('),
  'fn environmentDfg(NdotV: f32, roughness: f32) -> vec2<f32> {\n  return approximateDirectDfg(roughness, NdotV);\n}',
  shaderSection(standardLightingSource, 'struct StandardRefraction {', 'struct SkylightUniforms {')
    .replace(/#ifdef ENV_BRDF_LUT[\s\S]*?#endif\s*/g, '')
    .replace(/#endif\s*$/, ''),
].join('\n');

/**
 * Canonical McGuire-Bavoil eq.(9) constants, `OitOutput`, and `oitDepthWeight`
 * extracted directly from `packages/shader/src/oit.wgsl` (single WGSL authority).
 */
export const OIT_COMMON_WGSL = shaderSection(
  oitSource,
  'const OIT_WEIGHT_MIN',
  'fn oitAccumulate(',
);

/** Authoritative RenderKernel WBOIT accumulation WGSL (`vs_main`, `fs_oit`). */
export const OIT_ACCUM_KERNEL_WGSL = [OIT_COMMON_WGSL, oitKernelSource].join('\n');

/** Authoritative RenderKernel WBOIT in-place composite WGSL (`vs_oit_composite`, `fs_oit_composite`). */
export const OIT_COMPOSITE_KERNEL_WGSL = [OIT_COMMON_WGSL, oitCompositeSource].join('\n');

type LightShaftStage =
  | 'OCCLUSION_DOWNSAMPLE'
  | 'BLOOM_DOWNSAMPLE'
  | 'BLUR_OCCLUSION'
  | 'BLUR_OCCLUSION_FINISH'
  | 'BLUR_BLOOM'
  | 'OCCLUSION_FINISH'
  | 'BLOOM_APPLY';

function buildLightShafts(stage: LightShaftStage, msaa = false, fixed12 = false): string {
  const defines = new Set([`LIGHT_SHAFTS_STAGE_${stage}`]);
  if (stage.endsWith('_DOWNSAMPLE')) defines.add('LIGHT_SHAFTS_DOWNSAMPLE');
  if (stage.startsWith('BLOOM_')) defines.add('LIGHT_SHAFTS_EXPOSURE');
  if (stage.startsWith('BLUR_')) defines.add('LIGHT_SHAFTS_BLUR');
  if (stage === 'OCCLUSION_FINISH' || stage === 'BLUR_OCCLUSION_FINISH') {
    defines.add('LIGHT_SHAFTS_FINISH');
  }
  if (stage === 'BLUR_OCCLUSION' || stage === 'BLUR_OCCLUSION_FINISH') {
    defines.add('LIGHT_SHAFTS_BLUR_SCALAR');
  }
  if (msaa) defines.add('LIGHT_SHAFTS_MSAA_DEPTH');
  if (fixed12) defines.add('LIGHT_SHAFTS_FIXED_12_SAMPLES');
  return preprocessWgslDefines(lightShaftsSource, defines);
}

export const LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL = buildLightShafts('OCCLUSION_DOWNSAMPLE');
export const LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL = buildLightShafts(
  'OCCLUSION_DOWNSAMPLE',
  true,
);
export const LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL = buildLightShafts('BLOOM_DOWNSAMPLE');
export const LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL = buildLightShafts('BLOOM_DOWNSAMPLE', true);
export const LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL = buildLightShafts('BLUR_OCCLUSION');
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL = buildLightShafts(
  'BLUR_OCCLUSION',
  false,
  true,
);
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL = buildLightShafts('BLUR_OCCLUSION_FINISH');
export const LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL = buildLightShafts(
  'BLUR_OCCLUSION_FINISH',
  false,
  true,
);
export const LIGHT_SHAFTS_BLUR_BLOOM_WGSL = buildLightShafts('BLUR_BLOOM');
export const LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL = buildLightShafts('BLUR_BLOOM', false, true);
export const LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL = buildLightShafts('OCCLUSION_FINISH');
export const LIGHT_SHAFTS_BLOOM_APPLY_WGSL = buildLightShafts('BLOOM_APPLY');

/** Authoritative GPU compute morph-target vertex deformation kernel (`morphPositions`). */
export const MORPH_GEOMETRY_COMPUTE_WGSL = morphGeometryComputeSource;

/** Authoritative Reverse-Z HZB occlusion pyramid + two-phase GPU compute culling shaders. */
export const HZB_OCCLUSION_MIP0_WGSL = hzbOcclusionMip0Source;
export const HZB_OCCLUSION_DOWNSAMPLE_WGSL = hzbOcclusionDownsampleSource;
export const GPU_DRIVEN_OCCLUSION_CULL_WGSL = gpuDrivenOcclusionCullSource;

const DECAL_APPLY_DEFERRED_FULL_BODY_WGSL = decalApply.replace(/^\s*#import[^\n]*\n/gm, '');

const DECAL_APPLY_DEFERRED_BODY_WGSL = DECAL_APPLY_DEFERRED_FULL_BODY_WGSL.replace(
  /\nstruct DefaultDecalSurfaceOutput[\s\S]*$/m,
  '',
);

/** Single-authority Deferred G-Buffer DBuffer decal apply WGSL composed from `decal-apply.wgsl`. */
export const DECAL_APPLY_DEFERRED_WGSL = [
  withoutImportPath(standardGBufferSource),
  DECAL_APPLY_DEFERRED_BODY_WGSL,
].join('\n');

/** Single-authority Compact Deferred (`standard-gbuffer/4`, `r32uint` `gbuffer-a`) DBuffer decal apply WGSL. */
export const DECAL_APPLY_DEFERRED_COMPACT_WGSL = [
  withoutImportPath(standardGBufferSource),
  DECAL_APPLY_DEFERRED_FULL_BODY_WGSL,
].join('\n');

/** Single-authority Forward/Float-GBuffer HDR DBuffer decal apply WGSL composed from `decal-apply-hdr.wgsl`. */
export const DECAL_APPLY_HDR_FORWARD_WGSL = preprocessWgslDefines(decalApplyHdrSource, new Set());
export const DECAL_APPLY_HDR_GBUFFER_WGSL = preprocessWgslDefines(
  decalApplyHdrSource,
  new Set(['DECAL_APPLY_GBUFFER']),
);

function buildPlanarReflectionCompositeWgsl(msaaDepth: boolean, packedGbuffer: boolean): string {
  const defines = new Set<string>();
  if (msaaDepth) defines.add('PLANAR_MSAA_DEPTH');
  if (packedGbuffer) defines.add('PLANAR_PACKED_GBUFFER');
  return [
    ...(packedGbuffer ? [withoutImportPath(standardGBufferSource)] : []),
    PLANAR_REFLECTION_WGSL,
    preprocessWgslDefines(planarReflectionCompositeSource, defines),
  ].join('\n');
}

/** Single-authority Planar Reflection composite WGSL composed from `planar-reflection.wgsl` + `planar-reflection-composite.wgsl`. */
export const PLANAR_REFLECTION_COMPOSITE_WGSL = buildPlanarReflectionCompositeWgsl(false, false);
export const PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL = buildPlanarReflectionCompositeWgsl(
  true,
  false,
);
export const PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL = buildPlanarReflectionCompositeWgsl(
  false,
  true,
);

/** Single-authority UE 5.9 SMAA edge, weight, and neighborhood-blend WGSL passes. */
export const SMAA_EDGES_WGSL = smaaEdges;
export const SMAA_WEIGHTS_WGSL = smaaWeights;
export const SMAA_BLEND_PASS_WGSL = smaaBlendPass;

/** Single-authority Stereo composite and eye-blit WGSL passes. */
export const STEREO_EYE_BLIT_WGSL = stereoEyeBlit;
export const STEREO_COMPOSITE_WGSL = stereoComposite;

/** Single-authority Editor Assistance overlay copy and triangle WGSL passes. */
export const EDITOR_ASSISTANCE_COPY_WGSL = editorAssistanceCopy;
export const EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL = preprocessWgslDefines(
  editorAssistanceTri,
  new Set(),
);
export const EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL = preprocessWgslDefines(
  editorAssistanceTri,
  new Set(['EDITOR_ASSISTANCE_OCCLUDED']),
);
export const EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL = preprocessWgslDefines(
  editorAssistanceTri,
  new Set(['EDITOR_ASSISTANCE_OCCLUDED', 'EDITOR_ASSISTANCE_MSAA']),
);

const CLOUD_KERNEL_DEFINES: ReadonlySet<string> = new Set();
const cloudKernel = (source: string) => stripShaderDirectives(source, CLOUD_KERNEL_DEFINES);

/**
 * Atmosphere inputs the cloud lighting kernel names. The kernel pipeline supplies ground-level
 * solar transmittance through `CloudTraceLighting.groundSolar`; per-sample lookups are not bound.
 */
const CLOUD_KERNEL_ATMOSPHERE_WGSL = /* wgsl */ `
struct AtmosphereMedium { planet: vec4f }
fn atmosphere_position(medium: AtmosphereMedium, worldPosition: vec3f) -> vec3f {
  return worldPosition;
}
fn atmosphere_solar_transmittance(medium: AtmosphereMedium, position: vec3f,
  directionToLight: vec3f, transmittance: texture_2d<f32>, filtering: sampler) -> vec3f {
  return vec3f(1.0);
}`;

/**
 * Cloud shell geometry, lighting, Beer shadow map, trace, reconstruction and upsample kernels
 * composed in dependency order. A program places one medium between the prelude and the trace:
 * the cooked reference medium, or its own `evaluate_reference_conservative` and
 * `evaluate_reference_medium` with the same signatures.
 */
export const CLOUD_KERNEL_PRELUDE_WGSL = [
  cloudKernel(cloudGeometry),
  cloudKernel(cloudCoordinates),
  CLOUD_KERNEL_ATMOSPHERE_WGSL,
  shaderSection(cloudKernel(cloudMedium), 'struct MediumSample', 'const REFERENCE_MASK_STRENGTH'),
].join('\n');
/** The cooked reference medium: layout, mask, height profile and body noise textures. */
export const CLOUD_KERNEL_REFERENCE_MEDIUM_WGSL = cloudMedium.slice(
  cloudMedium.indexOf('const REFERENCE_MASK_STRENGTH'),
);
const CLOUD_KERNEL_NO_SECONDARY_DEFINES: ReadonlySet<string> = new Set([
  'CLOUD_NO_SECONDARY_MARCH',
]);

const CLOUD_KERNEL_TRACE_PREFIX_WGSL = [cloudKernel(cloudLighting), cloudKernel(cloudShadow)].join(
  '\n',
);
const CLOUD_KERNEL_TRACE_SUFFIX_WGSL = [
  cloudKernel(cloudReconstruct),
  cloudKernel(cloudCompose),
  shaderSection(
    cloudDepthMinMax,
    'fn cloud_mode0_view_sample_phase(',
    'fn cloud_mode0_pack_depth_km(',
  ),
].join('\n');

export const CLOUD_KERNEL_TRACE_WGSL = [
  CLOUD_KERNEL_TRACE_PREFIX_WGSL,
  cloudKernel(cloudTrace),
  CLOUD_KERNEL_TRACE_SUFFIX_WGSL,
].join('\n');

/**
 * Cloud trace kernel compiled with `CLOUD_NO_SECONDARY_MARCH`, replacing the nested secondary
 * shadow march body with `return 0.0;`. Used on WebGL2 (`!supportsCompute`) where clouds
 * self-shadow via the Beer Shadow Map instead of a nested secondary density march.
 */
export const CLOUD_KERNEL_TRACE_NO_SECONDARY_WGSL = [
  CLOUD_KERNEL_TRACE_PREFIX_WGSL,
  stripShaderDirectives(cloudTrace, CLOUD_KERNEL_NO_SECONDARY_DEFINES),
  CLOUD_KERNEL_TRACE_SUFFIX_WGSL,
].join('\n');

export {
  buildStandardOutputV2KernelWgsl,
  createNeutralStandardOutputCandidateBytes,
  packStandardOutputCandidate,
  STANDARD_OUTPUT_CANDIDATE_BYTE_SIZE,
  STANDARD_OUTPUT_CANDIDATE_FLOATS,
  STANDARD_OUTPUT_NEUTRAL_CANDIDATE,
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_GAMUT,
  STANDARD_OUTPUT_V2_PARAMS_FLOATS,
  STANDARD_OUTPUT_V2_WGSL,
  type StandardOutputV2EntryPoint,
  type StandardOutputV2KernelOptions,
  type StandardOutputV2StageSelection,
  selectStandardOutputV2EntryPoint,
} from './standard-output-source.js';

// --- Authoritative Water WGSL ---

/** Single-source authoritative Single-Layer Water WGSL module (`single-layer-water.wgsl`). */
export const SINGLE_LAYER_WATER_WGSL = withoutImportPath(singleLayerWaterSource);

/** Single-source authoritative `SingleLayerWaterSurfaceInput` / `SingleLayerWaterSurfaceData` ABI. */
export const SINGLE_LAYER_WATER_SURFACE_V1_WGSL = withoutImportPath(
  singleLayerWaterSurfaceV1Source,
);

// --- Wave E Authoritative Material & Surface WGSL ---

export interface SurfaceV1PreambleSwitches {
  readonly diffuseTransmission?: boolean | undefined;
  readonly eye?: boolean | undefined;
  readonly hair?: boolean | undefined;
  readonly thinTranslucent?: boolean | undefined;
  readonly subsurface?: boolean | undefined;
  readonly instancePayload?: boolean | undefined;
  readonly fragmentDerivatives?: boolean | undefined;
}

/** Single-authority 32-bit packed tangent frame decoder (`TangentFrame32`, `decodeTangentFrame32`). */
export const TANGENT_FRAME32_WGSL = withoutImportPath(tangentFrame32Source);

/** Single-authority TBN normal/bump decoding and Gram-Schmidt basis helpers from `tbn.wgsl`. */
export const TBN_FULL_WGSL = withoutImportPath(tbnSource);

/** Single-authority per-slot UV linear transform and scrolled offset helpers from `texture-coordinates.wgsl`. */
export const TEXTURE_COORDINATES_WGSL = withoutImportPath(textureCoordinates);

/**
 * Single-authority 6-plane view & local material clipping helpers derived from `clipping.wgsl`.
 * Exposes binding-free `clippedByPlanes`, `applyLocalClipping`, `applyViewClipping`,
 * `viewClippingRejected`, `ViewClippingCap`, and `viewClippingCap` accepting explicit 6-plane arrays.
 */
export const CLIPPING_WGSL = [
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
].join('\n');

/** Single-authority UE 5.8.1 ClearCoatBxDF direct & IBL attenuation helpers from `material/physical/clearcoat.wgsl`. */
export const PHYSICAL_CLEARCOAT_WGSL = [
  withoutImportPath(physicalClearcoatSource),
  /* wgsl */ `fn evaluateClearcoatEnvironment(
  baseRadiance: vec3<f32>,
  coatRadiance: vec3<f32>,
  dfg: vec2<f32>,
  clearcoatFactor: f32,
) -> vec3<f32> {
  return evaluateClearcoatIblLayer(baseRadiance, coatRadiance, dfg, clearcoatFactor);
}`,
].join('\n');

/** Single-authority KHR Charlie sheen lobe (`CLOTH_SHADING_MODEL` off) from `material/physical/sheen.wgsl`. */
export const PHYSICAL_SHEEN_WGSL = preprocessWgslDefines(
  withoutImportPath(physicalSheenSource),
  new Set(),
);

/** Single-authority UE `ClothBxDF` inverse-GGX fuzz lobe (`CLOTH_SHADING_MODEL` on) from `material/physical/sheen.wgsl`. */
export const PHYSICAL_CLOTH_WGSL = preprocessWgslDefines(
  withoutImportPath(physicalSheenSource),
  new Set(['CLOTH_SHADING_MODEL']),
);

/** Single-authority dual-basis anisotropic GGX & bent reflection normal helpers from `material/physical/anisotropy.wgsl`. */
export const PHYSICAL_ANISOTROPY_WGSL = withoutImportPath(physicalAnisotropySource);

/** Single-authority thin-film Airy iridescence Fresnel from `material/physical/iridescence.wgsl`. */
export const PHYSICAL_IRIDESCENCE_WGSL = withoutImportPath(physicalIridescenceSource);

/** Single-authority 2-pass thin-translucent transmission & radiance blend helpers from `thin-translucent.wgsl`. */
export const THIN_TRANSLUCENT_WGSL = withoutImportPath(thinTranslucentSource);

const BRDF_DIRECT_LOBES_WGSL = shaderSection(
  brdfSource,
  'struct DirectLobes {',
  'fn standardOpaqueSpecularFromView(',
);

const BRDF_FRESNEL_SCHLICK_WGSL = shaderSection(
  brdfSource,
  'fn specularF90(',
  'struct DirectDfgTerms {',
);

/** Single-authority UE Marschner R/TT/TRT hair fiber scattering from `brdf.wgsl`. */
export const HAIR_SHADING_WGSL = [
  BRDF_DIRECT_LOBES_WGSL,
  preprocessWgslDefines(
    brdfSource.slice(brdfSource.indexOf('#ifdef HAIR_SHADING_MODEL')),
    new Set(['HAIR_SHADING_MODEL']),
  ),
].join('\n');

/** Single-authority cornea reflection + iris caustic eye shading model from `brdf.wgsl`. */
export const EYE_SHADING_WGSL = [
  BRDF_FRESNEL_SCHLICK_WGSL,
  BRDF_DIRECT_LOBES_WGSL,
  preprocessWgslDefines(
    shaderSection(brdfSource, '#ifdef EYE_SHADING_MODEL', '#ifdef HAIR_SHADING_MODEL'),
    new Set(['EYE_SHADING_MODEL']),
  ),
].join('\n');

/** Single-authority wrap + back-scatter subsurface transmission (`PREINTEGRATED_SKIN` off) from `brdf.wgsl`. */
export const SUBSURFACE_SHADING_WGSL = preprocessWgslDefines(
  shaderSection(brdfSource, 'struct SubsurfaceMaterial {', 'struct DirectLobes {'),
  new Set(),
);

/** Single-authority 297-entry preintegrated skin transfer LUT + subsurface transmission from `brdf.wgsl`. */
export const PREINTEGRATED_SKIN_WGSL = preprocessWgslDefines(
  shaderSection(brdfSource, 'struct SubsurfaceMaterial {', 'struct DirectLobes {'),
  new Set(['PREINTEGRATED_SKIN_SHADING_MODEL']),
);

/** Single-authority UE 5.8.1 `SphereMaxNoH` / `sunDiscSpecularTerms` directional disc specular from `brdf.wgsl`. */
export const BRDF_SUN_DISC_WGSL = [
  shaderSection(brdfSource, 'fn halfVectorTerms(', 'const DIRECT_MIN_ROUGHNESS'),
  shaderSection(brdfSource, 'fn sphereMaxNoH(', 'fn standardDielectricF0('),
].join('\n');

/**
 * Single-authority Full & Compact GBuffer encoders (`GBufferOutput`, `CompactGBufferOutput`,
 * `encodeStandardSubsurfaceRadius`, `compactSubsurfaceCustomData`, `encodeStandardGBuffer`,
 * `encodeCompactStandardGBuffer`) from `standard-gbuffer-output.wgsl`.
 */
export const STANDARD_GBUFFER_OUTPUT_WGSL = preprocessWgslDefines(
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
export const STANDARD_ENV_BRDF_LUT_WGSL = [
  preprocessWgslDefines(
    shaderSection(iblSamplingSource, 'fn environmentDfg(', 'fn environmentScattering('),
    new Set(['ENV_BRDF_LUT']),
  ),
  preprocessWgslDefines(
    shaderSection(brdfSource, 'fn sampleDirectDfg(', 'fn directMultiScatter('),
    new Set(['DIRECT_DFG_LUT_AVAILABLE']),
  ),
].join('\n');
// --- End Wave E Authoritative Material & Surface WGSL ---

// --- Single-Layer Water Deferred Tile Classify, HZB Water SSR & Reflection Composite (RT-U01-B3) ---
const WATER_SLW_STANDARD_GBUFFER_BODY = preprocessWgslDefines(
  withoutImportPath(standardGBufferSource),
  new Set(),
).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);

const WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY = preprocessWgslDefines(
  withoutImportPath(depthPyramidSampleSource),
  new Set(),
);

const WATER_SLW_SSR_RAY_BODY = preprocessWgslDefines(withoutImportPath(ssrRaySource), new Set());

const WATER_SLW_COMMON_SSR_HELPERS_WGSL = shaderSection(
  preprocessWgslDefines(withoutImportPath(commonSource), new Set()),
  'fn screenSpaceReflectionRoughnessFade(',
  'struct Mesh {',
);

const WATER_SLW_SSR_VIEW_STRUCT_WGSL = /* wgsl */ `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalPreviousViewProj : mat4x4<f32>,
  temporalCurrentViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
  cameraPos : vec3<f32>,
  viewportWidth : f32,
  temporalPreviousCameraPos : vec4<f32>,
  ssrParams : vec4<f32>,
  ssrQuality : vec4<f32>,
  viewportHeight : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};
struct WaterSsrParams {
  historyUvScaleBias : vec4<f32>,
  historyUvClamp : vec4<f32>,
  hitColorUvScaleBias : vec4<f32>,
  hitColorUvClamp : vec4<f32>,
  hitColorParams : vec4<f32>,
};
`;

const WATER_SLW_SSR_TRACE_CLEAN = preprocessWgslDefines(
  withoutImportPath(ssrTraceSource),
  new Set(),
).replace(/^@group\(\d+\)\s+@binding\(\d+\)\s+var[^\n]*\n/gm, '');

const WATER_SLW_SSR_TRACE_SHARED_BODY = [
  shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn isFinite(', 'fn ssrSourceReactivity('),
  shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn ssrPreviousHitUv(', 'fn waterSsrReceiver('),
  shaderSection(
    WATER_SLW_SSR_TRACE_CLEAN,
    'fn waterHitHistoryColor(',
    'fn ssrPreviousHitUvFromRawDepth(',
  ),
  shaderSection(
    WATER_SLW_SSR_TRACE_CLEAN,
    'fn waterGBufferReceiver(',
    'fn traceWaterGBufferWorldRay(',
  ),
  shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn waterTiledPixel(', 'fn storeWaterReflection('),
  /* wgsl */ `
fn traceWaterGBufferDepthRay(receiver : WaterSsrReceiver, size : vec2<u32>) -> SsrRayHit {
  let direction = reflect(-receiver.toCamera, receiver.normal);
  if (dot(receiver.normal, direction) <= 0.0) { return SsrRayHit(vec2<f32>(0.0), 0.0, false); }
  return traceSsrRayAtDepth(depthPyramid, sceneDepth, view, size, receiver.origin,
    direction, 0.0, ssrStepCount(0.0), false);
}

fn storeWaterGBufferDepthReflection(
  pixelCoord : vec2<u32>,
  context : texture_2d<u32>,
  compact : bool,
) {
  let size = textureDimensions(waterOriginDepth, 0);
  if (any(pixelCoord >= size)) { return; }
  let pixel = vec2<i32>(pixelCoord);
  let receiver = waterGBufferReceiver(pixel, size, context, compact);
  var reflection = vec4<f32>(0.0);
  if (receiver.valid && screenSpaceReflectionRoughnessFade(receiver.roughness, view.ssrParams.z, false) > 0.0) {
    let hit = traceWaterGBufferDepthRay(receiver, size);
    if (hit.found) {
      reflection = waterHistoryReflection(hit, receiver.roughness);
    }
  }
  textureStore(traceOutput, pixel, reflection);
}
`,
].join('\n');

const WATER_SLW_SSR_TRACE_BASE_BINDINGS = [
  '@group(0) @binding(0) var<uniform> view : View;',
  '@group(0) @binding(1) var<uniform> waterParams : WaterSsrParams;',
  '@group(0) @binding(2) var waterOriginDepth : texture_depth_2d;',
  '@group(0) @binding(3) var sceneDepth : texture_depth_2d;',
  '@group(0) @binding(4) var depthPyramid : texture_2d<f32>;',
  '@group(0) @binding(5) var sceneNormal : texture_2d<u32>;',
  '@group(0) @binding(6) var sceneColor : texture_2d<f32>;',
  '@group(0) @binding(7) var sceneTemporal : texture_2d<f32>;',
  '@group(0) @binding(8) var sceneColorHistory : texture_2d<f32>;',
  '@group(0) @binding(9) var<storage, read> waterTileList : array<u32>;',
  '@group(0) @binding(10) var traceOutput : texture_storage_2d<rgba16float, write>;',
].join('\n');

/**
 * Authoritative 8x8 Single-Layer Water GBuffer tile reset + classification compute WGSL
 * (`water_tile_reset`, `water_tile_classify_compact`, `water_tile_classify_full`),
 * aligned with UE 5.8 `SingleLayerWaterComposite.usf:283-387`.
 */
export const WATER_TILE_CLASSIFY_WGSL = [
  WATER_SLW_STANDARD_GBUFFER_BODY,
  waterTileClassifySource,
].join('\n');

/**
 * Authoritative tiled Single-Layer Water HZB SSR compute shader for Full Water GBuffer
 * (`ssr_water_trace_gbuffer_full_tiled_history`), tracing from `waterOriginDepth` against
 * pre-water opaque HZB `depthPyramid` and `sceneDepth`.
 */
export const WATER_SSR_TRACE_FULL_TILED_WGSL = [
  WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY,
  WATER_SLW_STANDARD_GBUFFER_BODY,
  SCENE_TEMPORAL_WGSL,
  WATER_SLW_SSR_VIEW_STRUCT_WGSL,
  WATER_SLW_COMMON_SSR_HELPERS_WGSL,
  WATER_SLW_SSR_RAY_BODY,
  WATER_SLW_SSR_TRACE_BASE_BINDINGS,
  WATER_SLW_SSR_TRACE_SHARED_BODY,
  /* wgsl */ `
@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_full_tiled_history(
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), sceneNormal, false);
}
`,
].join('\n');

/**
 * Authoritative tiled Single-Layer Water HZB SSR compute shader for Compact Water GBuffer
 * (`ssr_water_trace_gbuffer_compact_tiled_history`), adding `@binding(11) defaultGBufferB`.
 */
export const WATER_SSR_TRACE_COMPACT_TILED_WGSL = [
  WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY,
  WATER_SLW_STANDARD_GBUFFER_BODY,
  SCENE_TEMPORAL_WGSL,
  WATER_SLW_SSR_VIEW_STRUCT_WGSL,
  WATER_SLW_COMMON_SSR_HELPERS_WGSL,
  WATER_SLW_SSR_RAY_BODY,
  WATER_SLW_SSR_TRACE_BASE_BINDINGS,
  '@group(0) @binding(11) var defaultGBufferB : texture_2d<u32>;',
  WATER_SLW_SSR_TRACE_SHARED_BODY,
  /* wgsl */ `
@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_compact_tiled_history(
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), defaultGBufferB, true);
}
`,
].join('\n');

/**
 * Authoritative Deferred Single-Layer Water Reflection Composite WGSL
 * (`vs_water_reflection_composite`, `fs_water_reflection_composite_compact`, `fs_water_reflection_composite_full`),
 * aligned with UE 5.8 `SingleLayerWaterComposite.usf:170-278` & `SingleLayerWaterRendering.cpp:1770-1849`.
 */
export const WATER_REFLECTION_COMPOSITE_WGSL = [
  WATER_SLW_STANDARD_GBUFFER_BODY,
  waterReflectionCompositeSource,
].join('\n');
