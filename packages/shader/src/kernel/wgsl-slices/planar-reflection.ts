import W_reflections_planar_depth_prefilter from '../pipeline-assets/reflections/planar/depth-prefilter.wgsl?raw';
import W_reflections_planar_mip_downsample from '../pipeline-assets/reflections/planar/mip-downsample.wgsl?raw';

export const PLANAR_REFLECTION_WGSL_ASSETS = {
  'reflections/planar/depth-prefilter': W_reflections_planar_depth_prefilter,
  'reflections/planar/mip-downsample': W_reflections_planar_mip_downsample,
} as const;
