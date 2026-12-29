import W_post_motion_blur_depth_dims_fragment from '../pipeline-assets/post/motion-blur/depth-dims-fragment.wgsl?raw';
import W_post_motion_blur_depth_dims_velocity from '../pipeline-assets/post/motion-blur/depth-dims-velocity.wgsl?raw';
import W_post_motion_blur_fragment from '../pipeline-assets/post/motion-blur/fragment.wgsl?raw';
import W_post_motion_blur_read_tile_mask from '../pipeline-assets/post/motion-blur/read-tile-mask.wgsl?raw';
import W_post_motion_blur_uniform_header from '../pipeline-assets/post/motion-blur/uniform-header.wgsl?raw';

export const MOTION_BLUR_WGSL_ASSETS = {
  'post/motion-blur/depth-dims-fragment': W_post_motion_blur_depth_dims_fragment,
  'post/motion-blur/depth-dims-velocity': W_post_motion_blur_depth_dims_velocity,
  'post/motion-blur/fragment': W_post_motion_blur_fragment,
  'post/motion-blur/read-tile-mask': W_post_motion_blur_read_tile_mask,
  'post/motion-blur/uniform-header': W_post_motion_blur_uniform_header,
} as const;
