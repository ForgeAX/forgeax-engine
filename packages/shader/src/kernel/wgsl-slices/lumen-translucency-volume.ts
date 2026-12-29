import W_lumen_translucency_volume_common from '../pipeline-assets/lumen/translucency-volume/common.wgsl?raw';
import W_lumen_translucency_volume_integrate from '../pipeline-assets/lumen/translucency-volume/integrate.wgsl?raw';
import W_lumen_translucency_volume_interpolate_rc from '../pipeline-assets/lumen/translucency-volume/interpolate-rc.wgsl?raw';
import W_lumen_translucency_volume_mark_rc from '../pipeline-assets/lumen/translucency-volume/mark-rc.wgsl?raw';
import W_lumen_translucency_volume_spatial_filter from '../pipeline-assets/lumen/translucency-volume/spatial-filter.wgsl?raw';
import W_lumen_translucency_volume_trace_hwrt from '../pipeline-assets/lumen/translucency-volume/trace-hwrt.wgsl?raw';

export const LUMEN_TRANSLUCENCY_VOLUME_WGSL_ASSETS = {
  'lumen/translucency-volume/common': W_lumen_translucency_volume_common,
  'lumen/translucency-volume/integrate': W_lumen_translucency_volume_integrate,
  'lumen/translucency-volume/interpolate-rc': W_lumen_translucency_volume_interpolate_rc,
  'lumen/translucency-volume/mark-rc': W_lumen_translucency_volume_mark_rc,
  'lumen/translucency-volume/spatial-filter': W_lumen_translucency_volume_spatial_filter,
  'lumen/translucency-volume/trace-hwrt': W_lumen_translucency_volume_trace_hwrt,
} as const;
