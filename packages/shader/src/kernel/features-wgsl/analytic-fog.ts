import { ATMOSPHERE_FOG_SEGMENT_WGSL } from '../../atmosphere-source.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { ANALYTIC_FOG_WGSL_ASSETS } from '../wgsl-slices/analytic-fog.js';

// --- Analytic Fog ---
export const ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL =
  ANALYTIC_FOG_WGSL_ASSETS['atmosphere/analytic-fog/reverse-z-linear-depth'];

function buildAnalyticFogWgsl(msaa: boolean, lightShaftOcclusion: boolean): string {
  return composeWgslModules(
    [
      ATMOSPHERE_FOG_SEGMENT_WGSL,
      ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL,
      ANALYTIC_FOG_WGSL_ASSETS['atmosphere/analytic-fog/view-and-math'],
      ANALYTIC_FOG_WGSL_ASSETS[
        msaa ? 'atmosphere/analytic-fog/msaa' : 'atmosphere/analytic-fog/1-x'
      ],
    ],
    {
      defines: { LIGHT_SHAFT_OCCLUSION: lightShaftOcclusion },
    },
  );
}

export const ANALYTIC_FOG_1X_WGSL = buildAnalyticFogWgsl(false, false);
export const ANALYTIC_FOG_MSAA_WGSL = buildAnalyticFogWgsl(true, false);
export const ANALYTIC_FOG_1X_OCCLUSION_WGSL = buildAnalyticFogWgsl(false, true);
export const ANALYTIC_FOG_MSAA_OCCLUSION_WGSL = buildAnalyticFogWgsl(true, true);
