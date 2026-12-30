import W_dynamic_gi_common_fullscreen_vs from '../pipeline-assets/dynamic-gi/common/fullscreen-vs.wgsl?raw';
import W_dynamic_gi_common_rc_sampling from '../pipeline-assets/dynamic-gi/common/rc-sampling.wgsl?raw';
import W_dynamic_gi_common_rt_helpers from '../pipeline-assets/dynamic-gi/common/rt-helpers.wgsl?raw';
import W_dynamic_gi_common_shared_common from '../pipeline-assets/dynamic-gi/common/shared-common.wgsl?raw';
import W_dynamic_gi_common_world_light_grid_inject from '../pipeline-assets/dynamic-gi/common/world-light-grid-inject.wgsl?raw';

export const DYNAMIC_GI_COMMON_WGSL_ASSETS = {
  'dynamic-gi/common/fullscreen-vs': W_dynamic_gi_common_fullscreen_vs,
  'dynamic-gi/common/rc-sampling': W_dynamic_gi_common_rc_sampling,
  'dynamic-gi/common/rt-helpers': W_dynamic_gi_common_rt_helpers,
  'dynamic-gi/common/shared-common': W_dynamic_gi_common_shared_common,
  'dynamic-gi/common/world-light-grid-inject': W_dynamic_gi_common_world_light_grid_inject,
} as const;
