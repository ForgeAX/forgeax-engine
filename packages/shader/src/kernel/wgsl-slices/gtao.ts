import W_ao_gtao_depth_dims_gtao_multi_bounce from '../pipeline-assets/ao/gtao/depth-dims-gtao-multi-bounce.wgsl?raw';
import W_ao_gtao_depth_dims_load_depth_px from '../pipeline-assets/ao/gtao/depth-dims-load-depth-px.wgsl?raw';
import W_ao_gtao_final_return from '../pipeline-assets/ao/gtao/final-return.wgsl?raw';
import W_ao_gtao_fullscreen_vs from '../pipeline-assets/ao/gtao/fullscreen-vs.wgsl?raw';
import W_ao_gtao_history_binding_decl from '../pipeline-assets/ao/gtao/history-binding-decl.wgsl?raw';

export const GTAO_WGSL_ASSETS = {
  'ao/gtao/depth-dims-gtao-multi-bounce': W_ao_gtao_depth_dims_gtao_multi_bounce,
  'ao/gtao/depth-dims-load-depth-px': W_ao_gtao_depth_dims_load_depth_px,
  'ao/gtao/final-return': W_ao_gtao_final_return,
  'ao/gtao/fullscreen-vs': W_ao_gtao_fullscreen_vs,
  'ao/gtao/history-binding-decl': W_ao_gtao_history_binding_decl,
} as const;
