import physicalClearcoatSource from '../../material/physical/clearcoat.wgsl?raw';
import { withoutImportPath } from '../../wgsl-slice-helpers.js';

/** Single-authority ClearCoatBxDF direct & IBL attenuation helpers from `material/physical/clearcoat.wgsl`. */
export const PHYSICAL_CLEARCOAT_WGSL = /*#__PURE__*/ (() =>
  [
    withoutImportPath(physicalClearcoatSource),
    /* wgsl */ `fn evaluateClearcoatEnvironment(
  baseRadiance: vec3<f32>,
  coatRadiance: vec3<f32>,
  dfg: vec2<f32>,
  clearcoatFactor: f32,
) -> vec3<f32> {
  return evaluateClearcoatIblLayer(baseRadiance, coatRadiance, dfg, clearcoatFactor);
}`,
  ].join('\n'))();
