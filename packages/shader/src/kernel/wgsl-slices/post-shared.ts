import W_post_shared_abort_stmt from '../pipeline-assets/post/shared/abort-stmt.wgsl?raw';
import W_post_shared_baked_composite_surface_decode from '../pipeline-assets/post/shared/baked-composite-surface-decode.wgsl?raw';
import W_post_shared_build_composite_decode_surface from '../pipeline-assets/post/shared/build-composite-decode-surface.wgsl?raw';
import W_post_shared_build_occlusion_first_test_main from '../pipeline-assets/post/shared/build-occlusion-first-test-main.wgsl?raw';
import W_post_shared_compact from '../pipeline-assets/post/shared/compact.wgsl?raw';
import W_post_shared_gbuffer_normal_decode_float from '../pipeline-assets/post/shared/gbuffer-normal-decode-float.wgsl?raw';
import W_post_shared_gbuffer_normal_decode_packed from '../pipeline-assets/post/shared/gbuffer-normal-decode-packed.wgsl?raw';
import W_post_shared_gbuffer_textured_sample from '../pipeline-assets/post/shared/gbuffer-textured-sample.wgsl?raw';
import W_post_shared_gbuffer_untextured_sample from '../pipeline-assets/post/shared/gbuffer-untextured-sample.wgsl?raw';
import W_post_shared_normal_perturb_block from '../pipeline-assets/post/shared/normal-perturb-block.wgsl?raw';
import W_post_shared_visible_surface_expr from '../pipeline-assets/post/shared/visible-surface-expr.wgsl?raw';
import W_post_shared_vs_extra from '../pipeline-assets/post/shared/vs-extra.wgsl?raw';

export const POST_SHARED_WGSL_ASSETS = {
  'post/shared/abort-stmt': W_post_shared_abort_stmt,
  'post/shared/baked-composite-surface-decode': W_post_shared_baked_composite_surface_decode,
  'post/shared/build-composite-decode-surface': W_post_shared_build_composite_decode_surface,
  'post/shared/build-occlusion-first-test-main': W_post_shared_build_occlusion_first_test_main,
  'post/shared/compact': W_post_shared_compact,
  'post/shared/gbuffer-normal-decode-float': W_post_shared_gbuffer_normal_decode_float,
  'post/shared/gbuffer-normal-decode-packed': W_post_shared_gbuffer_normal_decode_packed,
  'post/shared/gbuffer-textured-sample': W_post_shared_gbuffer_textured_sample,
  'post/shared/gbuffer-untextured-sample': W_post_shared_gbuffer_untextured_sample,
  'post/shared/normal-perturb-block': W_post_shared_normal_perturb_block,
  'post/shared/visible-surface-expr': W_post_shared_visible_surface_expr,
  'post/shared/vs-extra': W_post_shared_vs_extra,
} as const;
