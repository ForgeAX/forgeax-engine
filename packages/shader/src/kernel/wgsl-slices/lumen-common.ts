import W_lumen_common_fullscreen_vs from '../pipeline-assets/lumen/common/fullscreen-vs.wgsl?raw';
import W_lumen_common_rc_sampling from '../pipeline-assets/lumen/common/rc-sampling.wgsl?raw';
import W_lumen_common_rt_helpers from '../pipeline-assets/lumen/common/rt-helpers.wgsl?raw';
import W_lumen_common_shared_common from '../pipeline-assets/lumen/common/shared-common.wgsl?raw';
import W_lumen_common_world_light_grid_inject from '../pipeline-assets/lumen/common/world-light-grid-inject.wgsl?raw';

export const LUMEN_COMMON_WGSL_ASSETS = {
  'lumen/common/fullscreen-vs': W_lumen_common_fullscreen_vs,
  'lumen/common/rc-sampling': W_lumen_common_rc_sampling,
  'lumen/common/rt-helpers': W_lumen_common_rt_helpers,
  'lumen/common/shared-common': W_lumen_common_shared_common,
  'lumen/common/world-light-grid-inject': W_lumen_common_world_light_grid_inject,
} as const;
