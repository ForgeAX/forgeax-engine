import W_post_temporal_upscaler_translucent_response_common from '../pipeline-assets/post/temporal-upscaler/translucent-response-common.wgsl?raw';
import W_post_temporal_upscaler_translucent_response_compute from '../pipeline-assets/post/temporal-upscaler/translucent-response-compute.wgsl?raw';
import W_post_temporal_upscaler_translucent_response_fragment from '../pipeline-assets/post/temporal-upscaler/translucent-response-fragment.wgsl?raw';

export const TEMPORAL_UPSCALER_WGSL_ASSETS = {
  'post/temporal-upscaler/translucent-response-common':
    W_post_temporal_upscaler_translucent_response_common,
  'post/temporal-upscaler/translucent-response-compute':
    W_post_temporal_upscaler_translucent_response_compute,
  'post/temporal-upscaler/translucent-response-fragment':
    W_post_temporal_upscaler_translucent_response_fragment,
} as const;
