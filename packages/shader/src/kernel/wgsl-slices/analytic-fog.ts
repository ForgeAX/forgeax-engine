import W_atmosphere_analytic_fog_1_x from '../pipeline-assets/atmosphere/analytic-fog/1-x.wgsl?raw';
import W_atmosphere_analytic_fog_msaa from '../pipeline-assets/atmosphere/analytic-fog/msaa.wgsl?raw';
import W_atmosphere_analytic_fog_reverse_z_linear_depth from '../pipeline-assets/atmosphere/analytic-fog/reverse-z-linear-depth.wgsl?raw';
import W_atmosphere_analytic_fog_view_and_math from '../pipeline-assets/atmosphere/analytic-fog/view-and-math.wgsl?raw';

export const ANALYTIC_FOG_WGSL_ASSETS = {
  'atmosphere/analytic-fog/1-x': W_atmosphere_analytic_fog_1_x,
  'atmosphere/analytic-fog/msaa': W_atmosphere_analytic_fog_msaa,
  'atmosphere/analytic-fog/reverse-z-linear-depth':
    W_atmosphere_analytic_fog_reverse_z_linear_depth,
  'atmosphere/analytic-fog/view-and-math': W_atmosphere_analytic_fog_view_and_math,
} as const;
