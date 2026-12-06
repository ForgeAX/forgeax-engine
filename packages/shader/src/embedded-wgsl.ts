import bloomPrefilter from './bloom-prefilter.wgsl?raw';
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
