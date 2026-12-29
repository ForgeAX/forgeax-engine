import W_core_passes_ssr_history_copy from '../pipeline-assets/core/passes/ssr-history-copy.wgsl?raw';
import W_reflections_hzb_ssr_build_ssr_compose_compact from '../pipeline-assets/reflections/hzb-ssr/build-ssr-compose-compact.wgsl?raw';
import W_reflections_hzb_ssr_build_ssr_compose_fragment from '../pipeline-assets/reflections/hzb-ssr/build-ssr-compose-fragment.wgsl?raw';
import W_reflections_hzb_ssr_fs_ssr_compose_compact from '../pipeline-assets/reflections/hzb-ssr/fs-ssr-compose-compact.wgsl?raw';
import W_reflections_hzb_ssr_fs_ssr_compose_fragment_compact from '../pipeline-assets/reflections/hzb-ssr/fs-ssr-compose-fragment-compact.wgsl?raw';
import W_reflections_hzb_ssr_ssr_fullscreen_vs from '../pipeline-assets/reflections/hzb-ssr/ssr-fullscreen-vs.wgsl?raw';
import W_reflections_hzb_ssr_ssr_reflection_mip_fragment from '../pipeline-assets/reflections/hzb-ssr/ssr-reflection-mip-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_temporal_fragment from '../pipeline-assets/reflections/hzb-ssr/ssr-temporal-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_trace_fragment from '../pipeline-assets/reflections/hzb-ssr/ssr-trace-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_trace_fragment_compact from '../pipeline-assets/reflections/hzb-ssr/ssr-trace-fragment-compact.wgsl?raw';
import W_reflections_hzb_ssr_with_compact_build_ssr_trace_compact_compute from '../pipeline-assets/reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute.wgsl?raw';
import W_reflections_hzb_ssr_with_compact_ssr_trace_compact from '../pipeline-assets/reflections/hzb-ssr/with-compact-ssr-trace-compact.wgsl?raw';

export const SSR_WGSL_ASSETS = {
  'core/passes/ssr-history-copy': W_core_passes_ssr_history_copy,
  'reflections/hzb-ssr/build-ssr-compose-compact': W_reflections_hzb_ssr_build_ssr_compose_compact,
  'reflections/hzb-ssr/build-ssr-compose-fragment':
    W_reflections_hzb_ssr_build_ssr_compose_fragment,
  'reflections/hzb-ssr/fs-ssr-compose-compact': W_reflections_hzb_ssr_fs_ssr_compose_compact,
  'reflections/hzb-ssr/fs-ssr-compose-fragment-compact':
    W_reflections_hzb_ssr_fs_ssr_compose_fragment_compact,
  'reflections/hzb-ssr/ssr-fullscreen-vs': W_reflections_hzb_ssr_ssr_fullscreen_vs,
  'reflections/hzb-ssr/ssr-reflection-mip-fragment':
    W_reflections_hzb_ssr_ssr_reflection_mip_fragment,
  'reflections/hzb-ssr/ssr-temporal-fragment': W_reflections_hzb_ssr_ssr_temporal_fragment,
  'reflections/hzb-ssr/ssr-trace-fragment': W_reflections_hzb_ssr_ssr_trace_fragment,
  'reflections/hzb-ssr/ssr-trace-fragment-compact':
    W_reflections_hzb_ssr_ssr_trace_fragment_compact,
  'reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute':
    W_reflections_hzb_ssr_with_compact_build_ssr_trace_compact_compute,
  'reflections/hzb-ssr/with-compact-ssr-trace-compact':
    W_reflections_hzb_ssr_with_compact_ssr_trace_compact,
} as const;
