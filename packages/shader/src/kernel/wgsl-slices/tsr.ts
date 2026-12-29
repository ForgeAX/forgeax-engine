import W_post_tsr_translucent_response_common from '../pipeline-assets/post/tsr/translucent-response-common.wgsl?raw';
import W_post_tsr_translucent_response_compute from '../pipeline-assets/post/tsr/translucent-response-compute.wgsl?raw';
import W_post_tsr_translucent_response_fragment from '../pipeline-assets/post/tsr/translucent-response-fragment.wgsl?raw';

export const TSR_WGSL_ASSETS = {
  'post/tsr/translucent-response-common': W_post_tsr_translucent_response_common,
  'post/tsr/translucent-response-compute': W_post_tsr_translucent_response_compute,
  'post/tsr/translucent-response-fragment': W_post_tsr_translucent_response_fragment,
} as const;
