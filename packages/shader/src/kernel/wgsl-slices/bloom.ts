import W_core_passes_bloom_blur_h from '../pipeline-assets/core/passes/bloom-blur-h.wgsl?raw';
import W_core_passes_bloom_blur_v from '../pipeline-assets/core/passes/bloom-blur-v.wgsl?raw';
import W_core_passes_bloom_extract_h from '../pipeline-assets/core/passes/bloom-extract-h.wgsl?raw';
import W_post_bloom_prefilter from '../pipeline-assets/post/bloom/prefilter.wgsl?raw';

export const BLOOM_WGSL_ASSETS = {
  'core/passes/bloom-blur-h': W_core_passes_bloom_blur_h,
  'core/passes/bloom-blur-v': W_core_passes_bloom_blur_v,
  'core/passes/bloom-extract-h': W_core_passes_bloom_extract_h,
  'post/bloom/prefilter': W_post_bloom_prefilter,
} as const;
