import W_lumen_radiance_cache_alloc_hist from '../pipeline-assets/lumen/radiance-cache/alloc-hist.wgsl?raw';
import W_lumen_radiance_cache_clear from '../pipeline-assets/lumen/radiance-cache/clear.wgsl?raw';
import W_lumen_radiance_cache_compact_far_field from '../pipeline-assets/lumen/radiance-cache/compact-far-field.wgsl?raw';
import W_lumen_radiance_cache_enqueue_traces from '../pipeline-assets/lumen/radiance-cache/enqueue-traces.wgsl?raw';
import W_lumen_radiance_cache_filter from '../pipeline-assets/lumen/radiance-cache/filter.wgsl?raw';
import W_lumen_radiance_cache_finalize from '../pipeline-assets/lumen/radiance-cache/finalize.wgsl?raw';
import W_lumen_radiance_cache_generate_trace_tiles from '../pipeline-assets/lumen/radiance-cache/generate-trace-tiles.wgsl?raw';
import W_lumen_radiance_cache_mark_used from '../pipeline-assets/lumen/radiance-cache/mark-used.wgsl?raw';
import W_lumen_radiance_cache_probe_offset from '../pipeline-assets/lumen/radiance-cache/probe-offset.wgsl?raw';
import W_lumen_radiance_cache_select_bucket from '../pipeline-assets/lumen/radiance-cache/select-bucket.wgsl?raw';
import W_lumen_radiance_cache_setup_indirect from '../pipeline-assets/lumen/radiance-cache/setup-indirect.wgsl?raw';
import W_lumen_radiance_cache_trace from '../pipeline-assets/lumen/radiance-cache/trace.wgsl?raw';
import W_lumen_radiance_cache_trace_far_field from '../pipeline-assets/lumen/radiance-cache/trace-far-field.wgsl?raw';
import W_lumen_radiance_cache_update_used from '../pipeline-assets/lumen/radiance-cache/update-used.wgsl?raw';

export const LUMEN_RADIANCE_CACHE_WGSL_ASSETS = {
  'lumen/radiance-cache/alloc-hist': W_lumen_radiance_cache_alloc_hist,
  'lumen/radiance-cache/clear': W_lumen_radiance_cache_clear,
  'lumen/radiance-cache/compact-far-field': W_lumen_radiance_cache_compact_far_field,
  'lumen/radiance-cache/enqueue-traces': W_lumen_radiance_cache_enqueue_traces,
  'lumen/radiance-cache/filter': W_lumen_radiance_cache_filter,
  'lumen/radiance-cache/finalize': W_lumen_radiance_cache_finalize,
  'lumen/radiance-cache/generate-trace-tiles': W_lumen_radiance_cache_generate_trace_tiles,
  'lumen/radiance-cache/mark-used': W_lumen_radiance_cache_mark_used,
  'lumen/radiance-cache/probe-offset': W_lumen_radiance_cache_probe_offset,
  'lumen/radiance-cache/select-bucket': W_lumen_radiance_cache_select_bucket,
  'lumen/radiance-cache/setup-indirect': W_lumen_radiance_cache_setup_indirect,
  'lumen/radiance-cache/trace': W_lumen_radiance_cache_trace,
  'lumen/radiance-cache/trace-far-field': W_lumen_radiance_cache_trace_far_field,
  'lumen/radiance-cache/update-used': W_lumen_radiance_cache_update_used,
} as const;
