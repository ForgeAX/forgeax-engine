import W_dynamic_gi_surface_cache_batch_direct from '../pipeline-assets/dynamic-gi/surface-cache/batch-direct.wgsl?raw';
import W_dynamic_gi_surface_cache_build_light_tiles from '../pipeline-assets/dynamic-gi/surface-cache/build-light-tiles.wgsl?raw';
import W_dynamic_gi_surface_cache_build_priority_hist from '../pipeline-assets/dynamic-gi/surface-cache/build-priority-hist.wgsl?raw';
import W_dynamic_gi_surface_cache_build_update_list from '../pipeline-assets/dynamic-gi/surface-cache/build-update-list.wgsl?raw';
import W_dynamic_gi_surface_cache_clear_update_ctx from '../pipeline-assets/dynamic-gi/surface-cache/clear-update-ctx.wgsl?raw';
import W_dynamic_gi_surface_cache_combine from '../pipeline-assets/dynamic-gi/surface-cache/combine.wgsl?raw';
import W_dynamic_gi_surface_cache_common from '../pipeline-assets/dynamic-gi/surface-cache/common.wgsl?raw';
import W_dynamic_gi_surface_cache_direct_common from '../pipeline-assets/dynamic-gi/surface-cache/direct-common.wgsl?raw';
import W_dynamic_gi_surface_cache_direct_hwrt from '../pipeline-assets/dynamic-gi/surface-cache/direct-hwrt.wgsl?raw';
import W_dynamic_gi_surface_cache_feedback_compact from '../pipeline-assets/dynamic-gi/surface-cache/feedback-compact.wgsl?raw';
import W_dynamic_gi_surface_cache_final_sampling from '../pipeline-assets/dynamic-gi/surface-cache/final-sampling.wgsl?raw';
import W_dynamic_gi_surface_cache_radiosity_filter from '../pipeline-assets/dynamic-gi/surface-cache/radiosity-filter.wgsl?raw';
import W_dynamic_gi_surface_cache_radiosity_integrate from '../pipeline-assets/dynamic-gi/surface-cache/radiosity-integrate.wgsl?raw';
import W_dynamic_gi_surface_cache_radiosity_to_sh from '../pipeline-assets/dynamic-gi/surface-cache/radiosity-to-sh.wgsl?raw';
import W_dynamic_gi_surface_cache_radiosity_trace from '../pipeline-assets/dynamic-gi/surface-cache/radiosity-trace.wgsl?raw';
import W_dynamic_gi_surface_cache_select_bucket from '../pipeline-assets/dynamic-gi/surface-cache/select-bucket.wgsl?raw';
import W_dynamic_gi_surface_cache_shadow_mask_atten from '../pipeline-assets/dynamic-gi/surface-cache/shadow-mask-atten.wgsl?raw';
import W_dynamic_gi_surface_cache_splice_tiles from '../pipeline-assets/dynamic-gi/surface-cache/splice-tiles.wgsl?raw';
import W_dynamic_gi_surface_cache_tile_depth_ranges from '../pipeline-assets/dynamic-gi/surface-cache/tile-depth-ranges.wgsl?raw';

export const DYNAMIC_GI_SURFACE_CACHE_WGSL_ASSETS = {
  'dynamic-gi/surface-cache/batch-direct': W_dynamic_gi_surface_cache_batch_direct,
  'dynamic-gi/surface-cache/build-light-tiles': W_dynamic_gi_surface_cache_build_light_tiles,
  'dynamic-gi/surface-cache/build-priority-hist': W_dynamic_gi_surface_cache_build_priority_hist,
  'dynamic-gi/surface-cache/build-update-list': W_dynamic_gi_surface_cache_build_update_list,
  'dynamic-gi/surface-cache/clear-update-ctx': W_dynamic_gi_surface_cache_clear_update_ctx,
  'dynamic-gi/surface-cache/combine': W_dynamic_gi_surface_cache_combine,
  'dynamic-gi/surface-cache/common': W_dynamic_gi_surface_cache_common,
  'dynamic-gi/surface-cache/direct-common': W_dynamic_gi_surface_cache_direct_common,
  'dynamic-gi/surface-cache/direct-hwrt': W_dynamic_gi_surface_cache_direct_hwrt,
  'dynamic-gi/surface-cache/feedback-compact': W_dynamic_gi_surface_cache_feedback_compact,
  'dynamic-gi/surface-cache/final-sampling': W_dynamic_gi_surface_cache_final_sampling,
  'dynamic-gi/surface-cache/radiosity-filter': W_dynamic_gi_surface_cache_radiosity_filter,
  'dynamic-gi/surface-cache/radiosity-integrate': W_dynamic_gi_surface_cache_radiosity_integrate,
  'dynamic-gi/surface-cache/radiosity-to-sh': W_dynamic_gi_surface_cache_radiosity_to_sh,
  'dynamic-gi/surface-cache/radiosity-trace': W_dynamic_gi_surface_cache_radiosity_trace,
  'dynamic-gi/surface-cache/select-bucket': W_dynamic_gi_surface_cache_select_bucket,
  'dynamic-gi/surface-cache/shadow-mask-atten': W_dynamic_gi_surface_cache_shadow_mask_atten,
  'dynamic-gi/surface-cache/splice-tiles': W_dynamic_gi_surface_cache_splice_tiles,
  'dynamic-gi/surface-cache/tile-depth-ranges': W_dynamic_gi_surface_cache_tile_depth_ranges,
} as const;
