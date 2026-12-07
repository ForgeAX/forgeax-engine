import bloomPrefilter from './bloom-prefilter.wgsl?raw';
import cloudCompose from './cloud/compose.wgsl?raw';
import cloudCoordinates from './cloud/coordinates.wgsl?raw';
import cloudDepthMinMax from './cloud/depth-minmax.wgsl?raw';
import cloudGeometry from './cloud/geometry.wgsl?raw';
import cloudLighting from './cloud/lighting.wgsl?raw';
import cloudMedium from './cloud/medium.wgsl?raw';
import cloudReconstruct from './cloud/reconstruct.wgsl?raw';
import cloudShadow from './cloud/shadow.wgsl?raw';
import cloudTrace from './cloud/trace.wgsl?raw';
import lightFunctionAtlasDebugPip from './light-function-atlas-debug-pip.wgsl?raw';
import lightTextureResampleFragment from './light-texture-resample-fragment.wgsl?raw';
import lightTextureResampleKernel from './light-texture-resample-kernel.wgsl?raw';
import iesProfile from './lighting-ies-profile.wgsl?raw';
import lightFunctionProjection from './lighting-light-function.wgsl?raw';
import spotModifiers from './lighting-spot-modifiers.wgsl?raw';
import halfSceneColor from './post-scene-color.wgsl?raw';

/** Sources embedded by the Shader build and consumed directly by runtime pipelines. */
export const BLOOM_PREFILTER_WGSL = bloomPrefilter;
export const POST_SCENE_COLOR_HALF_WGSL = halfSceneColor;
const withoutImportPath = (module: string) => module.replace(/^#define_import_path[^\n]*\n/, '');
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL = withoutImportPath(lightFunctionAtlasDebugPip);
function shaderSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) throw new Error(`Missing shared lighting shader section ${first}`);
  return source.slice(start, end);
}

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
    if (directive === '#ifdef') active.push(defines.has(name));
    else if (directive === '#ifndef') active.push(!defines.has(name));
    else if (directive === '#else') active.push(!active.pop());
    else if (directive === '#endif') active.pop();
  }
  return out.join('\n');
}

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
export const CLOUD_KERNEL_TRACE_WGSL = [
  cloudKernel(cloudLighting),
  cloudKernel(cloudShadow),
  cloudKernel(cloudTrace),
  cloudKernel(cloudReconstruct),
  cloudKernel(cloudCompose),
  shaderSection(
    cloudDepthMinMax,
    'fn cloud_mode0_view_sample_phase(',
    'fn cloud_mode0_pack_depth_km(',
  ),
].join('\n');
