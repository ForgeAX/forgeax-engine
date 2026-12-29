import {
  GPU_DRIVEN_OCCLUSION_CULL_WGSL,
  HZB_OCCLUSION_DOWNSAMPLE_WGSL,
  HZB_OCCLUSION_MIP0_WGSL,
} from '../../embedded-wgsl.js';

// ---------------------------------------------------------------------------
// Two-Phase Reverse-Z HZB Occlusion Culling Compute Shaders (Single WGSL Authority)
// ---------------------------------------------------------------------------

export const WGSL_GBUFFER_HZB_MIP0 = HZB_OCCLUSION_MIP0_WGSL;
export const WGSL_GBUFFER_HZB_DOWNSAMPLE = HZB_OCCLUSION_DOWNSAMPLE_WGSL;
export const WGSL_GBUFFER_OCCLUSION_CULL = GPU_DRIVEN_OCCLUSION_CULL_WGSL;
