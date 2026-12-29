import W_reflections_ssgi_depth_dims from '../pipeline-assets/reflections/ssgi/depth-dims.wgsl?raw';
import W_reflections_ssgi_fullscreen_vs from '../pipeline-assets/reflections/ssgi/fullscreen-vs.wgsl?raw';
import W_reflections_ssgi_hzb_helpers from '../pipeline-assets/reflections/ssgi/hzb-helpers.wgsl?raw';
import W_reflections_ssgi_multi_bounce_ao from '../pipeline-assets/reflections/ssgi/multi-bounce-ao.wgsl?raw';
import W_reflections_ssgi_reconstruct_view_pos_from_linear_dist from '../pipeline-assets/reflections/ssgi/reconstruct-view-pos-from-linear-dist.wgsl?raw';
import W_reflections_ssgi_sample_step_view_pos from '../pipeline-assets/reflections/ssgi/sample-step-view-pos.wgsl?raw';

export const SSGI_WGSL_ASSETS = {
  'reflections/ssgi/depth-dims': W_reflections_ssgi_depth_dims,
  'reflections/ssgi/fullscreen-vs': W_reflections_ssgi_fullscreen_vs,
  'reflections/ssgi/hzb-helpers': W_reflections_ssgi_hzb_helpers,
  'reflections/ssgi/multi-bounce-ao': W_reflections_ssgi_multi_bounce_ao,
  'reflections/ssgi/reconstruct-view-pos-from-linear-dist':
    W_reflections_ssgi_reconstruct_view_pos_from_linear_dist,
  'reflections/ssgi/sample-step-view-pos': W_reflections_ssgi_sample_step_view_pos,
} as const;
