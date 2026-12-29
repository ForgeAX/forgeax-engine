import { ATMOSPHERE_FOG_SEGMENT_WGSL } from '../../atmosphere-source.js';
import { preprocessWgslDefines } from '../../embedded-wgsl.js';
import { ANALYTIC_FOG_WGSL_ASSETS } from '../wgsl-slices/analytic-fog.js';

// --- Analytic Fog ---
export const ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL =
  ANALYTIC_FOG_WGSL_ASSETS['atmosphere/analytic-fog/reverse-z-linear-depth'];
const ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE = `${ATMOSPHERE_FOG_SEGMENT_WGSL}\n${ANALYTIC_FOG_WGSL_ASSETS[
  'atmosphere/analytic-fog/view-and-math'
].replaceAll('__FX_TPL_0__', String(ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL))}`;
const ANALYTIC_FOG_VIEW_AND_MATH_WGSL = preprocessWgslDefines(
  ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE,
  new Set(),
);
const ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL = preprocessWgslDefines(
  ANALYTIC_FOG_VIEW_AND_MATH_TEMPLATE,
  new Set(['LIGHT_SHAFT_OCCLUSION']),
);
export const ANALYTIC_FOG_1X_WGSL = ANALYTIC_FOG_WGSL_ASSETS[
  'atmosphere/analytic-fog/1-x'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_WGSL);
export const ANALYTIC_FOG_MSAA_WGSL = ANALYTIC_FOG_WGSL_ASSETS[
  'atmosphere/analytic-fog/msaa'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_WGSL);
export const ANALYTIC_FOG_1X_OCCLUSION_WGSL = ANALYTIC_FOG_WGSL_ASSETS[
  'atmosphere/analytic-fog/1-x'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL);
export const ANALYTIC_FOG_MSAA_OCCLUSION_WGSL = ANALYTIC_FOG_WGSL_ASSETS[
  'atmosphere/analytic-fog/msaa'
].replaceAll('__FX_TPL_0__', ANALYTIC_FOG_VIEW_AND_MATH_OCCLUSION_WGSL);
