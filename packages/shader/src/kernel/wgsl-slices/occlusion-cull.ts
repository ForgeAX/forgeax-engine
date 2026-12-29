import W_culling_occlusion_compute_build_occlusion_first_test_main from '../pipeline-assets/culling/occlusion/compute-build-occlusion-first-test-main.wgsl?raw';
import W_culling_occlusion_compute_mode_retest from '../pipeline-assets/culling/occlusion/compute-mode-retest.wgsl?raw';
import W_culling_occlusion_draw from '../pipeline-assets/culling/occlusion/draw.wgsl?raw';
import W_culling_occlusion_draw_args from '../pipeline-assets/culling/occlusion/draw-args.wgsl?raw';
import W_culling_occlusion_statistics from '../pipeline-assets/culling/occlusion/statistics.wgsl?raw';
import W_culling_occlusion_visible from '../pipeline-assets/culling/occlusion/visible.wgsl?raw';

export const OCCLUSION_CULL_WGSL_ASSETS = {
  'culling/occlusion/compute-build-occlusion-first-test-main':
    W_culling_occlusion_compute_build_occlusion_first_test_main,
  'culling/occlusion/compute-mode-retest': W_culling_occlusion_compute_mode_retest,
  'culling/occlusion/draw': W_culling_occlusion_draw,
  'culling/occlusion/draw-args': W_culling_occlusion_draw_args,
  'culling/occlusion/statistics': W_culling_occlusion_statistics,
  'culling/occlusion/visible': W_culling_occlusion_visible,
} as const;
