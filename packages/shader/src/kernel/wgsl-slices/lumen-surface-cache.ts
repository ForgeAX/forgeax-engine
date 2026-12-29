import W_lumen_surface_cache_batch_direct from '../pipeline-assets/lumen/surface-cache/batch-direct.wgsl?raw';
import W_lumen_surface_cache_build_light_tiles from '../pipeline-assets/lumen/surface-cache/build-light-tiles.wgsl?raw';
import W_lumen_surface_cache_build_priority_hist from '../pipeline-assets/lumen/surface-cache/build-priority-hist.wgsl?raw';
import W_lumen_surface_cache_build_update_list from '../pipeline-assets/lumen/surface-cache/build-update-list.wgsl?raw';
import W_lumen_surface_cache_clear_update_ctx from '../pipeline-assets/lumen/surface-cache/clear-update-ctx.wgsl?raw';
import W_lumen_surface_cache_combine from '../pipeline-assets/lumen/surface-cache/combine.wgsl?raw';
import W_lumen_surface_cache_common from '../pipeline-assets/lumen/surface-cache/common.wgsl?raw';
import W_lumen_surface_cache_direct_common from '../pipeline-assets/lumen/surface-cache/direct-common.wgsl?raw';
import W_lumen_surface_cache_direct_hwrt from '../pipeline-assets/lumen/surface-cache/direct-hwrt.wgsl?raw';
import W_lumen_surface_cache_feedback_compact from '../pipeline-assets/lumen/surface-cache/feedback-compact.wgsl?raw';
import W_lumen_surface_cache_final_sampling from '../pipeline-assets/lumen/surface-cache/final-sampling.wgsl?raw';
import W_lumen_surface_cache_radiosity_filter from '../pipeline-assets/lumen/surface-cache/radiosity-filter.wgsl?raw';
import W_lumen_surface_cache_radiosity_integrate from '../pipeline-assets/lumen/surface-cache/radiosity-integrate.wgsl?raw';
import W_lumen_surface_cache_radiosity_to_sh from '../pipeline-assets/lumen/surface-cache/radiosity-to-sh.wgsl?raw';
import W_lumen_surface_cache_radiosity_trace from '../pipeline-assets/lumen/surface-cache/radiosity-trace.wgsl?raw';
import W_lumen_surface_cache_select_bucket from '../pipeline-assets/lumen/surface-cache/select-bucket.wgsl?raw';
import W_lumen_surface_cache_shadow_mask_atten from '../pipeline-assets/lumen/surface-cache/shadow-mask-atten.wgsl?raw';
import W_lumen_surface_cache_splice_tiles from '../pipeline-assets/lumen/surface-cache/splice-tiles.wgsl?raw';
import W_lumen_surface_cache_tile_depth_ranges from '../pipeline-assets/lumen/surface-cache/tile-depth-ranges.wgsl?raw';

export const LUMEN_SURFACE_CACHE_WGSL_ASSETS = {
  'lumen/surface-cache/batch-direct': W_lumen_surface_cache_batch_direct,
  'lumen/surface-cache/build-light-tiles': W_lumen_surface_cache_build_light_tiles,
  'lumen/surface-cache/build-priority-hist': W_lumen_surface_cache_build_priority_hist,
  'lumen/surface-cache/build-update-list': W_lumen_surface_cache_build_update_list,
  'lumen/surface-cache/clear-update-ctx': W_lumen_surface_cache_clear_update_ctx,
  'lumen/surface-cache/combine': W_lumen_surface_cache_combine,
  'lumen/surface-cache/common': W_lumen_surface_cache_common,
  'lumen/surface-cache/direct-common': W_lumen_surface_cache_direct_common,
  'lumen/surface-cache/direct-hwrt': W_lumen_surface_cache_direct_hwrt,
  'lumen/surface-cache/feedback-compact': W_lumen_surface_cache_feedback_compact,
  'lumen/surface-cache/final-sampling': W_lumen_surface_cache_final_sampling,
  'lumen/surface-cache/radiosity-filter': W_lumen_surface_cache_radiosity_filter,
  'lumen/surface-cache/radiosity-integrate': W_lumen_surface_cache_radiosity_integrate,
  'lumen/surface-cache/radiosity-to-sh': W_lumen_surface_cache_radiosity_to_sh,
  'lumen/surface-cache/radiosity-trace': W_lumen_surface_cache_radiosity_trace,
  'lumen/surface-cache/select-bucket': W_lumen_surface_cache_select_bucket,
  'lumen/surface-cache/shadow-mask-atten': W_lumen_surface_cache_shadow_mask_atten,
  'lumen/surface-cache/splice-tiles': W_lumen_surface_cache_splice_tiles,
  'lumen/surface-cache/tile-depth-ranges': W_lumen_surface_cache_tile_depth_ranges,
} as const;
