import W_dynamic_gi_translucency_volume_common from '../pipeline-assets/dynamic-gi/translucency-volume/common.wgsl?raw';
import W_dynamic_gi_translucency_volume_integrate from '../pipeline-assets/dynamic-gi/translucency-volume/integrate.wgsl?raw';
import W_dynamic_gi_translucency_volume_interpolate_rc from '../pipeline-assets/dynamic-gi/translucency-volume/interpolate-rc.wgsl?raw';
import W_dynamic_gi_translucency_volume_mark_rc from '../pipeline-assets/dynamic-gi/translucency-volume/mark-rc.wgsl?raw';
import W_dynamic_gi_translucency_volume_spatial_filter from '../pipeline-assets/dynamic-gi/translucency-volume/spatial-filter.wgsl?raw';
import W_dynamic_gi_translucency_volume_trace_hwrt from '../pipeline-assets/dynamic-gi/translucency-volume/trace-hwrt.wgsl?raw';

export const DYNAMIC_GI_TRANSLUCENCY_VOLUME_WGSL_ASSETS = {
  'dynamic-gi/translucency-volume/common': W_dynamic_gi_translucency_volume_common,
  'dynamic-gi/translucency-volume/integrate': W_dynamic_gi_translucency_volume_integrate,
  'dynamic-gi/translucency-volume/interpolate-rc': W_dynamic_gi_translucency_volume_interpolate_rc,
  'dynamic-gi/translucency-volume/mark-rc': W_dynamic_gi_translucency_volume_mark_rc,
  'dynamic-gi/translucency-volume/spatial-filter': W_dynamic_gi_translucency_volume_spatial_filter,
  'dynamic-gi/translucency-volume/trace-hwrt': W_dynamic_gi_translucency_volume_trace_hwrt,
} as const;
