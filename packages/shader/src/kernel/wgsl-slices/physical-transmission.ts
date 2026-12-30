import iblSamplingSource from '../../ibl-sampling.wgsl?raw';
import standardLightingSource from '../../standard-lighting.wgsl?raw';
import thinTranslucentSource from '../../thin-translucent.wgsl?raw';
import { shaderSection, withoutImportPath } from '../../wgsl-slice-helpers.js';

export { TRANSMISSION_MIP_DOWNSAMPLE_WGSL } from './transmission-mip-downsample.js';

/** Single-authority 2-pass thin-translucent transmission & radiance blend helpers from `thin-translucent.wgsl`. */
export const THIN_TRANSLUCENT_WGSL = /*#__PURE__*/ (() =>
  withoutImportPath(thinTranslucentSource))();

/** Single-authority transmission refraction, thickness, Beer-Lambert, and backdrop sampling WGSL from `standard-lighting.wgsl`. */
export const STANDARD_TRANSMISSION_WGSL = /*#__PURE__*/ (() =>
  [
    shaderSection(
      iblSamplingSource,
      'struct EnvironmentScattering {',
      'fn environmentMultiScattering(',
    ),
    shaderSection(
      iblSamplingSource,
      'fn environmentSingleScatteringFromDfg(',
      'fn environmentDfg(',
    ),
    'fn environmentDfg(NdotV: f32, roughness: f32) -> vec2<f32> {\n  return approximateDirectDfg(roughness, NdotV);\n}',
    shaderSection(
      standardLightingSource,
      'struct StandardRefraction {',
      'struct SkylightUniforms {',
    )
      .replace(/#ifdef ENV_BRDF_LUT[\s\S]*?#endif\s*/g, '')
      .replace(/#endif\s*$/, ''),
  ].join('\n'))();
