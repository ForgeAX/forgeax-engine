import W_dynamic_gi_radiance_cache_alloc_hist from '../pipeline-assets/dynamic-gi/radiance-cache/alloc-hist.wgsl?raw';
import W_dynamic_gi_radiance_cache_clear from '../pipeline-assets/dynamic-gi/radiance-cache/clear.wgsl?raw';
import W_dynamic_gi_radiance_cache_compact_far_field from '../pipeline-assets/dynamic-gi/radiance-cache/compact-far-field.wgsl?raw';
import W_dynamic_gi_radiance_cache_enqueue_traces from '../pipeline-assets/dynamic-gi/radiance-cache/enqueue-traces.wgsl?raw';
import W_dynamic_gi_radiance_cache_filter from '../pipeline-assets/dynamic-gi/radiance-cache/filter.wgsl?raw';
import W_dynamic_gi_radiance_cache_finalize from '../pipeline-assets/dynamic-gi/radiance-cache/finalize.wgsl?raw';
import W_dynamic_gi_radiance_cache_generate_trace_tiles from '../pipeline-assets/dynamic-gi/radiance-cache/generate-trace-tiles.wgsl?raw';
import W_dynamic_gi_radiance_cache_mark_used from '../pipeline-assets/dynamic-gi/radiance-cache/mark-used.wgsl?raw';
import W_dynamic_gi_radiance_cache_probe_offset from '../pipeline-assets/dynamic-gi/radiance-cache/probe-offset.wgsl?raw';
import W_dynamic_gi_radiance_cache_select_bucket from '../pipeline-assets/dynamic-gi/radiance-cache/select-bucket.wgsl?raw';
import W_dynamic_gi_radiance_cache_setup_indirect from '../pipeline-assets/dynamic-gi/radiance-cache/setup-indirect.wgsl?raw';
import W_dynamic_gi_radiance_cache_trace from '../pipeline-assets/dynamic-gi/radiance-cache/trace.wgsl?raw';
import W_dynamic_gi_radiance_cache_trace_far_field from '../pipeline-assets/dynamic-gi/radiance-cache/trace-far-field.wgsl?raw';
import W_dynamic_gi_radiance_cache_update_used from '../pipeline-assets/dynamic-gi/radiance-cache/update-used.wgsl?raw';

export const DYNAMIC_GI_RADIANCE_CACHE_WGSL_ASSETS = {
  'dynamic-gi/radiance-cache/alloc-hist': W_dynamic_gi_radiance_cache_alloc_hist,
  'dynamic-gi/radiance-cache/clear': W_dynamic_gi_radiance_cache_clear,
  'dynamic-gi/radiance-cache/compact-far-field': W_dynamic_gi_radiance_cache_compact_far_field,
  'dynamic-gi/radiance-cache/enqueue-traces': W_dynamic_gi_radiance_cache_enqueue_traces,
  'dynamic-gi/radiance-cache/filter': W_dynamic_gi_radiance_cache_filter,
  'dynamic-gi/radiance-cache/finalize': W_dynamic_gi_radiance_cache_finalize,
  'dynamic-gi/radiance-cache/generate-trace-tiles':
    W_dynamic_gi_radiance_cache_generate_trace_tiles,
  'dynamic-gi/radiance-cache/mark-used': W_dynamic_gi_radiance_cache_mark_used,
  'dynamic-gi/radiance-cache/probe-offset': W_dynamic_gi_radiance_cache_probe_offset,
  'dynamic-gi/radiance-cache/select-bucket': W_dynamic_gi_radiance_cache_select_bucket,
  'dynamic-gi/radiance-cache/setup-indirect': W_dynamic_gi_radiance_cache_setup_indirect,
  'dynamic-gi/radiance-cache/trace': W_dynamic_gi_radiance_cache_trace,
  'dynamic-gi/radiance-cache/trace-far-field': W_dynamic_gi_radiance_cache_trace_far_field,
  'dynamic-gi/radiance-cache/update-used': W_dynamic_gi_radiance_cache_update_used,
} as const;
