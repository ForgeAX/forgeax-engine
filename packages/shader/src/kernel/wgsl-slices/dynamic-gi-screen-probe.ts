import W_dynamic_gi_screen_probe_adaptive_spawn from '../pipeline-assets/dynamic-gi/screen-probe/adaptive-spawn.wgsl?raw';
import W_dynamic_gi_screen_probe_composite_oct from '../pipeline-assets/dynamic-gi/screen-probe/composite-oct.wgsl?raw';
import W_dynamic_gi_screen_probe_composite_v2 from '../pipeline-assets/dynamic-gi/screen-probe/composite-v2.wgsl?raw';
import W_dynamic_gi_screen_probe_deferred_gbuf_unpack from '../pipeline-assets/dynamic-gi/screen-probe/deferred-gbuf-unpack.wgsl?raw';
import W_dynamic_gi_screen_probe_filter_oct from '../pipeline-assets/dynamic-gi/screen-probe/filter-oct.wgsl?raw';
import W_dynamic_gi_screen_probe_gather from '../pipeline-assets/dynamic-gi/screen-probe/gather.wgsl?raw';
import W_dynamic_gi_screen_probe_ggx_vndf from '../pipeline-assets/dynamic-gi/screen-probe/ggx-vndf.wgsl?raw';
import W_dynamic_gi_screen_probe_gi_resolve from '../pipeline-assets/dynamic-gi/screen-probe/gi-resolve.wgsl?raw';
import W_dynamic_gi_screen_probe_hzb_build from '../pipeline-assets/dynamic-gi/screen-probe/hzb-build.wgsl?raw';
import W_dynamic_gi_screen_probe_oct_mip from '../pipeline-assets/dynamic-gi/screen-probe/oct-mip.wgsl?raw';
import W_dynamic_gi_screen_probe_place_uniform from '../pipeline-assets/dynamic-gi/screen-probe/place-uniform.wgsl?raw';
import W_dynamic_gi_screen_probe_project_sh from '../pipeline-assets/dynamic-gi/screen-probe/project-sh.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_classify_tiles from '../pipeline-assets/dynamic-gi/screen-probe/refl-classify-tiles.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_denoise from '../pipeline-assets/dynamic-gi/screen-probe/refl-denoise.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_resolve from '../pipeline-assets/dynamic-gi/screen-probe/refl-resolve.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_spatial from '../pipeline-assets/dynamic-gi/screen-probe/refl-spatial.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_trace_hwrt from '../pipeline-assets/dynamic-gi/screen-probe/refl-trace-hwrt.wgsl?raw';
import W_dynamic_gi_screen_probe_refl_trace_v2 from '../pipeline-assets/dynamic-gi/screen-probe/refl-trace-v2.wgsl?raw';
import W_dynamic_gi_screen_probe_screen_space_trace from '../pipeline-assets/dynamic-gi/screen-probe/screen-space-trace.wgsl?raw';
import W_dynamic_gi_screen_probe_setup_indirect from '../pipeline-assets/dynamic-gi/screen-probe/setup-indirect.wgsl?raw';
import W_dynamic_gi_screen_probe_short_range_ao from '../pipeline-assets/dynamic-gi/screen-probe/short-range-ao.wgsl?raw';
import W_dynamic_gi_screen_probe_short_range_ao_hwrt from '../pipeline-assets/dynamic-gi/screen-probe/short-range-ao-hwrt.wgsl?raw';
import W_dynamic_gi_screen_probe_short_range_ao_temporal from '../pipeline-assets/dynamic-gi/screen-probe/short-range-ao-temporal.wgsl?raw';
import W_dynamic_gi_screen_probe_trace_hwrt from '../pipeline-assets/dynamic-gi/screen-probe/trace-hwrt.wgsl?raw';
import W_dynamic_gi_screen_probe_translucency_volume from '../pipeline-assets/dynamic-gi/screen-probe/translucency-volume.wgsl?raw';

export const DYNAMIC_GI_SCREEN_PROBE_WGSL_ASSETS = {
  'dynamic-gi/screen-probe/adaptive-spawn': W_dynamic_gi_screen_probe_adaptive_spawn,
  'dynamic-gi/screen-probe/composite-oct': W_dynamic_gi_screen_probe_composite_oct,
  'dynamic-gi/screen-probe/composite-v2': W_dynamic_gi_screen_probe_composite_v2,
  'dynamic-gi/screen-probe/deferred-gbuf-unpack': W_dynamic_gi_screen_probe_deferred_gbuf_unpack,
  'dynamic-gi/screen-probe/filter-oct': W_dynamic_gi_screen_probe_filter_oct,
  'dynamic-gi/screen-probe/gather': W_dynamic_gi_screen_probe_gather,
  'dynamic-gi/screen-probe/ggx-vndf': W_dynamic_gi_screen_probe_ggx_vndf,
  'dynamic-gi/screen-probe/gi-resolve': W_dynamic_gi_screen_probe_gi_resolve,
  'dynamic-gi/screen-probe/hzb-build': W_dynamic_gi_screen_probe_hzb_build,
  'dynamic-gi/screen-probe/oct-mip': W_dynamic_gi_screen_probe_oct_mip,
  'dynamic-gi/screen-probe/place-uniform': W_dynamic_gi_screen_probe_place_uniform,
  'dynamic-gi/screen-probe/project-sh': W_dynamic_gi_screen_probe_project_sh,
  'dynamic-gi/screen-probe/refl-classify-tiles': W_dynamic_gi_screen_probe_refl_classify_tiles,
  'dynamic-gi/screen-probe/refl-denoise': W_dynamic_gi_screen_probe_refl_denoise,
  'dynamic-gi/screen-probe/refl-resolve': W_dynamic_gi_screen_probe_refl_resolve,
  'dynamic-gi/screen-probe/refl-spatial': W_dynamic_gi_screen_probe_refl_spatial,
  'dynamic-gi/screen-probe/refl-trace-hwrt': W_dynamic_gi_screen_probe_refl_trace_hwrt,
  'dynamic-gi/screen-probe/refl-trace-v2': W_dynamic_gi_screen_probe_refl_trace_v2,
  'dynamic-gi/screen-probe/screen-space-trace': W_dynamic_gi_screen_probe_screen_space_trace,
  'dynamic-gi/screen-probe/setup-indirect': W_dynamic_gi_screen_probe_setup_indirect,
  'dynamic-gi/screen-probe/short-range-ao': W_dynamic_gi_screen_probe_short_range_ao,
  'dynamic-gi/screen-probe/short-range-ao-hwrt': W_dynamic_gi_screen_probe_short_range_ao_hwrt,
  'dynamic-gi/screen-probe/short-range-ao-temporal':
    W_dynamic_gi_screen_probe_short_range_ao_temporal,
  'dynamic-gi/screen-probe/trace-hwrt': W_dynamic_gi_screen_probe_trace_hwrt,
  'dynamic-gi/screen-probe/translucency-volume': W_dynamic_gi_screen_probe_translucency_volume,
} as const;
