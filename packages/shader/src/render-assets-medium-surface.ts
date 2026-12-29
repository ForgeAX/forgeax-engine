import R_ecs_medium_surface_comps from './render-assets/ecs/medium-surface/comps.wgsl?raw';
import R_ecs_medium_surface_mapped from './render-assets/ecs/medium-surface/mapped.wgsl?raw';
import R_ecs_medium_surface_medium_extra_group1 from './render-assets/ecs/medium-surface/medium-extra-group1.wgsl?raw';
import R_ecs_medium_surface_medium_optical_helpers from './render-assets/ecs/medium-surface/medium-optical-helpers.wgsl?raw';
import R_ecs_medium_surface_single_layer_medium_v1_preamble from './render-assets/ecs/medium-surface/single-layer-medium-v1-preamble.wgsl?raw';
import R_ecs_medium_surface_single_layer_medium_v2_preamble from './render-assets/ecs/medium-surface/single-layer-medium-v2-preamble.wgsl?raw';

export const RENDER_MEDIUM_SURFACE_WGSL_ASSETS = {
  'ecs/medium-surface/comps': R_ecs_medium_surface_comps,
  'ecs/medium-surface/mapped': R_ecs_medium_surface_mapped,
  'ecs/medium-surface/medium-extra-group1': R_ecs_medium_surface_medium_extra_group1,
  'ecs/medium-surface/medium-optical-helpers': R_ecs_medium_surface_medium_optical_helpers,
  'ecs/medium-surface/single-layer-medium-v1-preamble':
    R_ecs_medium_surface_single_layer_medium_v1_preamble,
  'ecs/medium-surface/single-layer-medium-v2-preamble':
    R_ecs_medium_surface_single_layer_medium_v2_preamble,
} as const;
