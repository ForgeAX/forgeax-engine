import W_core_passes_hzb_reduce from '../pipeline-assets/core/passes/hzb-reduce.wgsl?raw';
import W_core_passes_hzb_seed from '../pipeline-assets/core/passes/hzb-seed.wgsl?raw';
import W_core_passes_hzb_seed_msaa from '../pipeline-assets/core/passes/hzb-seed-msaa.wgsl?raw';
import W_culling_depth_pyramid_fragment from '../pipeline-assets/culling/depth-pyramid/fragment.wgsl?raw';
import W_culling_depth_pyramid_ndc_vertex from '../pipeline-assets/culling/depth-pyramid/ndc-vertex.wgsl?raw';
import W_culling_depth_pyramid_next_level_ndc from '../pipeline-assets/culling/depth-pyramid/next-level-ndc.wgsl?raw';
import W_culling_depth_pyramid_seed_msaa_binding3 from '../pipeline-assets/culling/depth-pyramid/seed-msaa-binding3.wgsl?raw';

export const HZB_WGSL_ASSETS = {
  'culling/depth-pyramid/fragment': W_culling_depth_pyramid_fragment,
  'culling/depth-pyramid/ndc-vertex': W_culling_depth_pyramid_ndc_vertex,
  'culling/depth-pyramid/next-level-ndc': W_culling_depth_pyramid_next_level_ndc,
  'culling/depth-pyramid/seed-msaa-binding3': W_culling_depth_pyramid_seed_msaa_binding3,
  'core/passes/hzb-reduce': W_core_passes_hzb_reduce,
  'core/passes/hzb-seed': W_core_passes_hzb_seed,
  'core/passes/hzb-seed-msaa': W_core_passes_hzb_seed_msaa,
} as const;
