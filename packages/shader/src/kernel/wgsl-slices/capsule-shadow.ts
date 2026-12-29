import W_shadows_capsule_depth_dims from '../pipeline-assets/shadows/capsule/depth-dims.wgsl?raw';
import W_shadows_capsule_shadow_fallback_uniform from '../pipeline-assets/shadows/capsule/shadow-fallback-uniform.wgsl?raw';

export const CAPSULE_SHADOW_WGSL_ASSETS = {
  'shadows/capsule/depth-dims': W_shadows_capsule_depth_dims,
  'shadows/capsule/shadow-fallback-uniform': W_shadows_capsule_shadow_fallback_uniform,
} as const;
