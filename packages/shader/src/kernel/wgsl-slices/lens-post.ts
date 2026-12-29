import W_post_lens_chromatic_aberration from '../pipeline-assets/post/lens/chromatic-aberration.wgsl?raw';
import W_post_lens_effects from '../pipeline-assets/post/lens/effects.wgsl?raw';
import W_post_lens_flare_blur from '../pipeline-assets/post/lens/flare-blur.wgsl?raw';
import W_post_lens_flare_common from '../pipeline-assets/post/lens/flare-common.wgsl?raw';
import W_post_lens_flare_composite from '../pipeline-assets/post/lens/flare-composite.wgsl?raw';
import W_post_lens_flare_composite_common from '../pipeline-assets/post/lens/flare-composite-common.wgsl?raw';
import W_post_lens_flare_prefilter from '../pipeline-assets/post/lens/flare-prefilter.wgsl?raw';
import W_post_lens_flare_with_bloom from '../pipeline-assets/post/lens/flare-with-bloom.wgsl?raw';
import W_post_lens_fx_tpl_0 from '../pipeline-assets/post/lens/fx-tpl-0.wgsl?raw';
import W_post_lens_group1_fullscreen_header from '../pipeline-assets/post/lens/group1-fullscreen-header.wgsl?raw';
import W_post_lens_group1_fullscreen_nosampler_header from '../pipeline-assets/post/lens/group1-fullscreen-nosampler-header.wgsl?raw';
import W_post_lens_group1_fullscreen_vs from '../pipeline-assets/post/lens/group1-fullscreen-vs.wgsl?raw';

export const LENS_POST_WGSL_ASSETS = {
  'post/lens/chromatic-aberration': W_post_lens_chromatic_aberration,
  'post/lens/effects': W_post_lens_effects,
  'post/lens/flare-blur': W_post_lens_flare_blur,
  'post/lens/flare-common': W_post_lens_flare_common,
  'post/lens/flare-composite': W_post_lens_flare_composite,
  'post/lens/flare-composite-common': W_post_lens_flare_composite_common,
  'post/lens/flare-prefilter': W_post_lens_flare_prefilter,
  'post/lens/flare-with-bloom': W_post_lens_flare_with_bloom,
  'post/lens/fx-tpl-0': W_post_lens_fx_tpl_0,
  'post/lens/group1-fullscreen-header': W_post_lens_group1_fullscreen_header,
  'post/lens/group1-fullscreen-nosampler-header': W_post_lens_group1_fullscreen_nosampler_header,
  'post/lens/group1-fullscreen-vs': W_post_lens_group1_fullscreen_vs,
} as const;
