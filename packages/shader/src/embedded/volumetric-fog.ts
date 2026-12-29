import atmosphereOpticsSource from '../atmosphere-optics.wgsl?raw';
import atmosphereTableAccessSource from '../atmosphere-table-access.wgsl?raw';
import cloudShadow from '../cloud/shadow.wgsl?raw';
import commonSource from '../common.wgsl?raw';
import lightingAttenuationSource from '../lighting-attenuation.wgsl?raw';
import lightFunctionProjection from '../lighting-light-function.wgsl?raw';
import volumeCompositeSource from '../volume/volume-composite.wgsl?raw';
import volumeComposite3dSource from '../volume/volume-composite-3d.wgsl?raw';
import volumeInjectSource from '../volume/volume-inject.wgsl?raw';
import volumeInject3dSource from '../volume/volume-inject-3d.wgsl?raw';
import volumeIntegrateSource from '../volume/volume-integrate.wgsl?raw';
import volumeIntegrate3dSource from '../volume/volume-integrate-3d.wgsl?raw';
import volumeScatterTemporal3dSource from '../volume/volume-scatter-temporal-3d.wgsl?raw';
import volumeTemporalSource from '../volume/volume-temporal.wgsl?raw';
import { joinWgsl, preprocessWgslDefines, shaderSection, withoutImportPath } from './helpers.js';

const LIGHT_FUNCTION_PROJECTION_WGSL = /*#__PURE__*/ shaderSection(
  lightFunctionProjection,
  'struct LightFunctionAtlasLightInfo',
  '#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS',
);

const VOLUME_LIGHTING_ATTENUATION_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    shaderSection(lightingAttenuationSource, 'fn decodeSpotDecay(', 'fn evalSpotAttenuation('),
    lightingAttenuationSource.slice(lightingAttenuationSource.indexOf('fn projectSpotUv(')),
  ))();
const VOLUME_DIRECT_LIGHT_SLOT_WGSL = /*#__PURE__*/ shaderSection(
  commonSource,
  'struct DirectLightSlot {',
  '@group(0) @binding(0) var<uniform> view : View;',
);
const VOLUME_VIEW_STRUCT_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(
    shaderSection(
      commonSource,
      'struct AtmosphereMedium {',
      'fn screenSpaceReflectionRoughnessFade(',
    ),
    new Set(['LIGHT_FUNCTION_ATLAS_BINDINGS']),
  ))();
const VOLUME_VIEW_ATMOSPHERE_ENABLED_WGSL = /*#__PURE__*/ shaderSection(
  commonSource,
  'fn view_atmosphere_aerial_enabled(',
  'fn view_atmosphere_light_enabled(',
);
const VOLUME_ATMOSPHERE_TABLE_ACCESS_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(atmosphereTableAccessSource, new Set(['STORAGE_BUFFER_AVAILABLE'])))();
const VOLUME_ATMOSPHERE_OPTICS_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(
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
  ))();

/** Authoritative 4-pass canonical froxel volumetric fog WGSL composed from `volume/volume-*.wgsl`. */
export const VOLUME_INJECT_KERNEL_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    VOLUME_DIRECT_LIGHT_SLOT_WGSL,
    VOLUME_LIGHTING_ATTENUATION_WGSL,
    preprocessWgslDefines(volumeInjectSource, new Set(['VOLUME_KERNEL_PIPELINE'])),
  ))();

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

export const VOLUME_INTEGRATE_KERNEL_WGSL = /*#__PURE__*/ buildVolumeIntegrateKernelWgsl(false);
export const VOLUME_INTEGRATE_KERNEL_MSAA_WGSL = /*#__PURE__*/ buildVolumeIntegrateKernelWgsl(true);
export const VOLUME_TEMPORAL_KERNEL_WGSL = /*#__PURE__*/ withoutImportPath(volumeTemporalSource);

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

export const VOLUME_COMPOSITE_KERNEL_2_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  2,
  false,
);
export const VOLUME_COMPOSITE_KERNEL_4_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  4,
  false,
);
export const VOLUME_COMPOSITE_KERNEL_8_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  8,
  false,
);
export const VOLUME_COMPOSITE_KERNEL_2_MSAA_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  2,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_4_MSAA_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  4,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_8_MSAA_WGSL = /*#__PURE__*/ buildVolumeCompositeKernelWgsl(
  8,
  true,
);
export const VOLUME_COMPOSITE_KERNEL_2_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(2, false, true);

const VOLUME_CLOUD_SHADOW_HELPERS_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    withoutImportPath(cloudShadow),
    `fn cloud_direct_solar_factor(world: vec3f, origin: vec4f, right: vec3f,
    up: vec3f, projection: vec4f) -> f32 {
    return cloud_shadow_visibility(cloudShadowMap,world,origin,right,up,projection.x,projection.y);
  }`,
  ))();

/** UE 5.9 3D froxel Volumetric Fog shaders (MaterialSetup -> LightScattering+Temporal -> FinalIntegration -> Composite). */
export const VOLUME_INJECT_3D_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(VOLUME_VIEW_STRUCT_WGSL, withoutImportPath(volumeInject3dSource)))();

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

export const VOLUME_INTEGRATE_3D_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(VOLUME_VIEW_STRUCT_WGSL, withoutImportPath(volumeIntegrate3dSource)))();

export function buildVolumeComposite3dWgsl(msaaDepth: boolean, occlusion = false): string {
  const defines = new Set<string>();
  if (msaaDepth) defines.add('VOLUME_MSAA_DEPTH');
  if (occlusion) defines.add('LIGHT_SHAFT_OCCLUSION');
  return preprocessWgslDefines(volumeComposite3dSource, defines);
}
export const VOLUME_COMPOSITE_KERNEL_2_MSAA_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(2, true, true);
export const VOLUME_COMPOSITE_KERNEL_4_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(4, false, true);
export const VOLUME_COMPOSITE_KERNEL_4_MSAA_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(4, true, true);
export const VOLUME_COMPOSITE_KERNEL_8_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(8, false, true);
export const VOLUME_COMPOSITE_KERNEL_8_MSAA_OCCLUSION_WGSL =
  /*#__PURE__*/ buildVolumeCompositeKernelWgsl(8, true, true);
