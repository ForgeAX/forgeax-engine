import W_lumen_screen_probe_adaptive_spawn from '../pipeline-assets/lumen/screen-probe/adaptive-spawn.wgsl?raw';
import W_lumen_screen_probe_composite_oct from '../pipeline-assets/lumen/screen-probe/composite-oct.wgsl?raw';
import W_lumen_screen_probe_composite_v2 from '../pipeline-assets/lumen/screen-probe/composite-v2.wgsl?raw';
import W_lumen_screen_probe_deferred_gbuf_unpack from '../pipeline-assets/lumen/screen-probe/deferred-gbuf-unpack.wgsl?raw';
import W_lumen_screen_probe_filter_oct from '../pipeline-assets/lumen/screen-probe/filter-oct.wgsl?raw';
import W_lumen_screen_probe_gather from '../pipeline-assets/lumen/screen-probe/gather.wgsl?raw';
import W_lumen_screen_probe_ggx_vndf from '../pipeline-assets/lumen/screen-probe/ggx-vndf.wgsl?raw';
import W_lumen_screen_probe_gi_resolve from '../pipeline-assets/lumen/screen-probe/gi-resolve.wgsl?raw';
import W_lumen_screen_probe_hzb_build from '../pipeline-assets/lumen/screen-probe/hzb-build.wgsl?raw';
import W_lumen_screen_probe_oct_mip from '../pipeline-assets/lumen/screen-probe/oct-mip.wgsl?raw';
import W_lumen_screen_probe_place_uniform from '../pipeline-assets/lumen/screen-probe/place-uniform.wgsl?raw';
import W_lumen_screen_probe_project_sh from '../pipeline-assets/lumen/screen-probe/project-sh.wgsl?raw';
import W_lumen_screen_probe_refl_classify_tiles from '../pipeline-assets/lumen/screen-probe/refl-classify-tiles.wgsl?raw';
import W_lumen_screen_probe_refl_denoise from '../pipeline-assets/lumen/screen-probe/refl-denoise.wgsl?raw';
import W_lumen_screen_probe_refl_resolve from '../pipeline-assets/lumen/screen-probe/refl-resolve.wgsl?raw';
import W_lumen_screen_probe_refl_spatial from '../pipeline-assets/lumen/screen-probe/refl-spatial.wgsl?raw';
import W_lumen_screen_probe_refl_trace_hwrt from '../pipeline-assets/lumen/screen-probe/refl-trace-hwrt.wgsl?raw';
import W_lumen_screen_probe_refl_trace_v2 from '../pipeline-assets/lumen/screen-probe/refl-trace-v2.wgsl?raw';
import W_lumen_screen_probe_screen_space_trace from '../pipeline-assets/lumen/screen-probe/screen-space-trace.wgsl?raw';
import W_lumen_screen_probe_setup_indirect from '../pipeline-assets/lumen/screen-probe/setup-indirect.wgsl?raw';
import W_lumen_screen_probe_short_range_ao from '../pipeline-assets/lumen/screen-probe/short-range-ao.wgsl?raw';
import W_lumen_screen_probe_short_range_ao_hwrt from '../pipeline-assets/lumen/screen-probe/short-range-ao-hwrt.wgsl?raw';
import W_lumen_screen_probe_short_range_ao_temporal from '../pipeline-assets/lumen/screen-probe/short-range-ao-temporal.wgsl?raw';
import W_lumen_screen_probe_trace_hwrt from '../pipeline-assets/lumen/screen-probe/trace-hwrt.wgsl?raw';
import W_lumen_screen_probe_translucency_volume from '../pipeline-assets/lumen/screen-probe/translucency-volume.wgsl?raw';

export const LUMEN_SCREEN_PROBE_WGSL_ASSETS = {
  'lumen/screen-probe/adaptive-spawn': W_lumen_screen_probe_adaptive_spawn,
  'lumen/screen-probe/composite-oct': W_lumen_screen_probe_composite_oct,
  'lumen/screen-probe/composite-v2': W_lumen_screen_probe_composite_v2,
  'lumen/screen-probe/deferred-gbuf-unpack': W_lumen_screen_probe_deferred_gbuf_unpack,
  'lumen/screen-probe/filter-oct': W_lumen_screen_probe_filter_oct,
  'lumen/screen-probe/gather': W_lumen_screen_probe_gather,
  'lumen/screen-probe/ggx-vndf': W_lumen_screen_probe_ggx_vndf,
  'lumen/screen-probe/gi-resolve': W_lumen_screen_probe_gi_resolve,
  'lumen/screen-probe/hzb-build': W_lumen_screen_probe_hzb_build,
  'lumen/screen-probe/oct-mip': W_lumen_screen_probe_oct_mip,
  'lumen/screen-probe/place-uniform': W_lumen_screen_probe_place_uniform,
  'lumen/screen-probe/project-sh': W_lumen_screen_probe_project_sh,
  'lumen/screen-probe/refl-classify-tiles': W_lumen_screen_probe_refl_classify_tiles,
  'lumen/screen-probe/refl-denoise': W_lumen_screen_probe_refl_denoise,
  'lumen/screen-probe/refl-resolve': W_lumen_screen_probe_refl_resolve,
  'lumen/screen-probe/refl-spatial': W_lumen_screen_probe_refl_spatial,
  'lumen/screen-probe/refl-trace-hwrt': W_lumen_screen_probe_refl_trace_hwrt,
  'lumen/screen-probe/refl-trace-v2': W_lumen_screen_probe_refl_trace_v2,
  'lumen/screen-probe/screen-space-trace': W_lumen_screen_probe_screen_space_trace,
  'lumen/screen-probe/setup-indirect': W_lumen_screen_probe_setup_indirect,
  'lumen/screen-probe/short-range-ao': W_lumen_screen_probe_short_range_ao,
  'lumen/screen-probe/short-range-ao-hwrt': W_lumen_screen_probe_short_range_ao_hwrt,
  'lumen/screen-probe/short-range-ao-temporal': W_lumen_screen_probe_short_range_ao_temporal,
  'lumen/screen-probe/trace-hwrt': W_lumen_screen_probe_trace_hwrt,
  'lumen/screen-probe/translucency-volume': W_lumen_screen_probe_translucency_volume,
} as const;
