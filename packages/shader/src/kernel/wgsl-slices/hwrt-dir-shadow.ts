import W_shadows_hwrt_dir_shadow_filter from '../pipeline-assets/shadows/hwrt-dir-shadow-filter.wgsl?raw';
import W_shadows_hwrt_dir_shadow_trace from '../pipeline-assets/shadows/hwrt-dir-shadow-trace.wgsl?raw';

export const HWRT_DIR_SHADOW_WGSL_ASSETS = {
  'shadows/hwrt-dir-shadow-filter': W_shadows_hwrt_dir_shadow_filter,
  'shadows/hwrt-dir-shadow-trace': W_shadows_hwrt_dir_shadow_trace,
} as const;
