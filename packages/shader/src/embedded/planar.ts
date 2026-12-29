import planarReflectionSource from '../planar-reflection.wgsl?raw';
import planarReflectionCompositeSource from '../planar-reflection-composite.wgsl?raw';
import standardGBufferSource from '../standard-gbuffer.wgsl?raw';
import { HEIGHT_FOG_INTEGRAL_WGSL } from './core.js';
import { preprocessWgslDefines, withoutImportPath } from './helpers.js';

export const PLANAR_REFLECTION_WGSL = /*#__PURE__*/ withoutImportPath(planarReflectionSource);

function buildPlanarReflectionCompositeWgsl(msaaDepth: boolean, packedGbuffer: boolean): string {
  const defines = new Set<string>();
  if (msaaDepth) defines.add('PLANAR_MSAA_DEPTH');
  if (packedGbuffer) defines.add('PLANAR_PACKED_GBUFFER');
  return [
    ...(packedGbuffer ? [withoutImportPath(standardGBufferSource)] : []),
    PLANAR_REFLECTION_WGSL,
    HEIGHT_FOG_INTEGRAL_WGSL,
    preprocessWgslDefines(planarReflectionCompositeSource, defines),
  ].join('\n');
}

/** Single-authority Planar Reflection composite WGSL composed from `planar-reflection.wgsl` + `planar-reflection-composite.wgsl`. */
export const PLANAR_REFLECTION_COMPOSITE_WGSL = /*#__PURE__*/ buildPlanarReflectionCompositeWgsl(
  false,
  false,
);
export const PLANAR_REFLECTION_COMPOSITE_MSAA_WGSL =
  /*#__PURE__*/ buildPlanarReflectionCompositeWgsl(true, false);
export const PLANAR_REFLECTION_COMPOSITE_PACKED_WGSL =
  /*#__PURE__*/ buildPlanarReflectionCompositeWgsl(false, true);
