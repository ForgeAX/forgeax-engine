import atmosphereBackgroundRaw from './atmosphere-background.wgsl?raw';
import atmosphereComposeRaw from './atmosphere-compose.wgsl?raw';
import atmosphereCoordinatesRaw from './atmosphere-coordinates.wgsl?raw';
import atmosphereCubemapRaw from './atmosphere-cubemap.wgsl?raw';
import atmosphereIblPrefilterRaw from './atmosphere-ibl-prefilter.wgsl?raw';
import atmosphereLutsRaw from './atmosphere-luts.wgsl?raw';
import atmosphereLutsFragmentRaw from './atmosphere-luts-fragment.wgsl?raw';
import atmosphereOpticsRaw from './atmosphere-optics.wgsl?raw';
import atmosphereSamplingRaw from './atmosphere-sampling.wgsl?raw';
import atmosphereTableAccessRaw from './atmosphere-table-access.wgsl?raw';
import atmosphereTableKernelsRaw from './atmosphere-table-kernels.wgsl?raw';
import cloudMapRaw from './cloud/shadow.wgsl?raw';
import commonRaw from './common.wgsl?raw';
import fogRaw from './fog.wgsl?raw';
import cloudVisibilityRaw from './kernel/pipeline-assets/atmosphere/sky/impl.wgsl?raw';

function extractSection(source: string, startMarker: string, endMarker?: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`Missing atmosphere WGSL section starting at ${JSON.stringify(startMarker)}`);
  }
  if (endMarker === undefined) return source.slice(start);
  const end = source.indexOf(endMarker, start);
  if (end < 0) {
    throw new Error(`Missing atmosphere WGSL section ending at ${JSON.stringify(endMarker)}`);
  }
  return source.slice(start, end);
}

function preprocessWgsl(source: string, defines: Readonly<Record<string, boolean>>): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('#define_import_path') || line.startsWith('#import')) {
      continue;
    }
    if (line.startsWith('#ifdef ')) {
      const name = line.slice('#ifdef '.length).trim();
      stack.push(defines[name] === true);
      continue;
    }
    if (line.startsWith('#ifndef ')) {
      const name = line.slice('#ifndef '.length).trim();
      stack.push(defines[name] !== true);
      continue;
    }
    if (line === '#else') {
      if (stack.length > 0) stack[stack.length - 1] = !stack[stack.length - 1];
      continue;
    }
    if (line === '#endif') {
      stack.pop();
      continue;
    }
    if (stack.every(Boolean)) {
      out.push(rawLine);
    }
  }
  return out.join('\n');
}

const STANDARD_DEFINES: Readonly<Record<string, boolean>> = Object.freeze({
  STORAGE_BUFFER_AVAILABLE: true,
  CLUSTER_FORWARD_AVAILABLE: false,
  ATMOSPHERE_UTILITY_SHADOWS: false,
  ATMOSPHERE_AVAILABLE: false,
  LIGHT_FUNCTION_ATLAS_BINDINGS: false,
});

const ATMOSPHERE_VIEW_COMMON_WGSL = [
  extractSection(commonRaw, 'fn clampLinearHdr(', '\nfn linearToSrgbOetf('),
  preprocessWgsl(
    extractSection(
      commonRaw,
      'struct AtmosphereMedium',
      '\nfn screenSpaceReflectionRoughnessFade(',
    ),
    STANDARD_DEFINES,
  ),
  extractSection(commonRaw, 'fn view_atmosphere_fast_ap(', '\nfn view_atmosphere_light_direction('),
  extractSection(commonRaw, 'struct FullscreenOutput', '\nfn applyLodCoverage('),
].join('\n');

const ATMOSPHERE_VISIBILITY_STUB_WGSL = /* wgsl */ `
fn atmosphere_scene_visibility(_m: AtmosphereMedium, _p: vec3<f32>) -> f32 {
  return 1.0;
}
`;

function buildOptics(visibility: string, shadows = false, cloudPass = false): string {
  return [
    ATMOSPHERE_VIEW_COMMON_WGSL,
    preprocessWgsl(atmosphereTableAccessRaw, STANDARD_DEFINES),
    visibility,
    preprocessWgsl(atmosphereOpticsRaw, {
      ...STANDARD_DEFINES,
      ATMOSPHERE_TABLE_SHADOW: shadows,
      ATMOSPHERE_CLOUD_PASS: cloudPass,
    }),
    preprocessWgsl(atmosphereCoordinatesRaw, STANDARD_DEFINES),
  ].join('\n');
}
// Cloud AP supplies its own receiver projection and textures. Keep the same
// integration and secondary-shadow / SkyAO terms as the atmosphere tables.
export const ATMOSPHERE_CLOUD_AERIAL_CORE_WGSL = buildOptics('', true, true);
const ATMOSPHERE_OPTICS_CORE_WGSL = buildOptics(ATMOSPHERE_VISIBILITY_STUB_WGSL);
export const ATMOSPHERE_SAMPLING_CORE_WGSL = [
  ATMOSPHERE_OPTICS_CORE_WGSL,
  preprocessWgsl(atmosphereSamplingRaw, STANDARD_DEFINES),
].join('\n');

const ATMOSPHERE_TABLE_KERNELS_CORE_WGSL = [
  ATMOSPHERE_SAMPLING_CORE_WGSL,
  preprocessWgsl(atmosphereTableKernelsRaw, STANDARD_DEFINES),
].join('\n');

export const ATMOSPHERE_FOG_SEGMENT_WGSL = extractSection(
  fogRaw,
  'struct FogViewParams',
  'fn height_fog_from_eye(',
);
const ATMOSPHERE_FOG_CORE_WGSL = extractSection(
  preprocessWgsl(fogRaw, STANDARD_DEFINES),
  'struct FogViewParams',
  '\nfn height_fog(',
);

/** Single-authority compute LUT shaders (`atmosphere-luts.wgsl`). */
export const ATMOSPHERE_LUTS_COMPUTE_WGSL = [
  ATMOSPHERE_TABLE_KERNELS_CORE_WGSL,
  preprocessWgsl(atmosphereLutsRaw, STANDARD_DEFINES),
].join('\n');

/** Single-authority fragment LUT + WebGL2 packed-table shaders (`atmosphere-luts-fragment.wgsl`). */
export const ATMOSPHERE_LUTS_FRAGMENT_WGSL = [
  ATMOSPHERE_TABLE_KERNELS_CORE_WGSL,
  preprocessWgsl(atmosphereLutsFragmentRaw, STANDARD_DEFINES),
].join('\n');

function buildAtmosphereBackgroundSource(
  msaaDepth: boolean,
  lutOnly = false,
  preOpaque = false,
  visibility = ATMOSPHERE_VISIBILITY_STUB_WGSL,
): string {
  return [
    buildOptics(visibility),
    extractSection(
      atmosphereTableKernelsRaw,
      'struct AtmosphereTableView',
      'fn atmosphere_pack_scalar(',
    ),
    preprocessWgsl(atmosphereBackgroundRaw, {
      ...STANDARD_DEFINES,
      SKY_VIEW_LUT_ONLY: lutOnly,
      SKY_PRE_OPAQUE: preOpaque,
      ATMOSPHERE_MSAA: msaaDepth,
    }),
  ].join('\n');
}

export function buildPreOpaqueAtmosphereBackgroundWgsl(): string {
  return buildAtmosphereBackgroundSource(false, false, true);
}

/** Select complete declarations before compilation. Every entry owns a fixed layout. */
export function withAtmosphereCloudShadowVisibility(
  path: 'lut-compute' | 'lut-fragment' | 'background' | 'background-msaa' | 'pre-opaque',
): string {
  const table = path === 'lut-compute' || path === 'lut-fragment';
  const visibility =
    preprocessWgsl(cloudMapRaw, {}) +
    '\n' +
    preprocessWgsl(cloudVisibilityRaw, {
      ATMOSPHERE_COMPUTE_SHADOW: path === 'lut-compute',
      ATMOSPHERE_BACKGROUND_SHADOW: path === 'background' || path === 'background-msaa',
      ATMOSPHERE_TABLE_SHADOW: table,
    });
  if (!table)
    return buildAtmosphereBackgroundSource(
      path === 'background-msaa',
      false,
      path === 'pre-opaque',
      visibility,
    );
  return [
    buildOptics(visibility, true),
    preprocessWgsl(atmosphereSamplingRaw, STANDARD_DEFINES),
    preprocessWgsl(atmosphereTableKernelsRaw, STANDARD_DEFINES),
    preprocessWgsl(
      path === 'lut-compute' ? atmosphereLutsRaw : atmosphereLutsFragmentRaw,
      STANDARD_DEFINES,
    ),
  ].join('\n');
}

/** Single-authority physical sky background shader (`atmosphere-background.wgsl`) with 1x depth guard. */
export const ATMOSPHERE_BACKGROUND_WGSL = buildAtmosphereBackgroundSource(false);

/** Ordinary perspective views can omit the multiple-scattering input and ray march. */
export function buildSkyViewLutBackgroundWgsl(msaaDepth = false): string {
  return buildAtmosphereBackgroundSource(msaaDepth, true);
}

/** Single-authority physical sky background shader (`atmosphere-background.wgsl`) with 4x MSAA depth guard. */
export const ATMOSPHERE_BACKGROUND_MSAA_WGSL = buildAtmosphereBackgroundSource(true);

function buildAtmosphereComposeSource(msaaDepth: boolean, occlusion = false): string {
  const compose = preprocessWgsl(atmosphereComposeRaw, {
    ...STANDARD_DEFINES,
    LIGHT_SHAFT_OCCLUSION: occlusion,
    ATMOSPHERE_MSAA: msaaDepth,
  });
  return [ATMOSPHERE_SAMPLING_CORE_WGSL, ATMOSPHERE_FOG_CORE_WGSL, compose].join('\n');
}

/** Single-authority aerial perspective + height fog compose shader (`atmosphere-compose.wgsl`, 1x depth). */
export const ATMOSPHERE_COMPOSE_WGSL = buildAtmosphereComposeSource(false);

/** Single-authority aerial perspective + height fog compose shader (`atmosphere-compose.wgsl`, 4x MSAA depth). */
export const ATMOSPHERE_COMPOSE_MSAA_WGSL = buildAtmosphereComposeSource(true);
export const ATMOSPHERE_COMPOSE_OCCLUSION_WGSL = buildAtmosphereComposeSource(false, true);
export const ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL = buildAtmosphereComposeSource(true, true);

/** Single-authority 6-face sky IBL cubemap capture shader (`atmosphere-cubemap.wgsl`). */
export const ATMOSPHERE_CUBEMAP_WGSL = [
  ATMOSPHERE_OPTICS_CORE_WGSL,
  preprocessWgsl(atmosphereCubemapRaw, STANDARD_DEFINES),
].join('\n');

/** Single-authority GGX FIS specular + cosine-hemisphere irradiance cubemap prefilter shader. */
export const ATMOSPHERE_IBL_PREFILTER_WGSL = atmosphereIblPrefilterRaw;
