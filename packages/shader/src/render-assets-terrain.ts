import R_ecs_terrain_baked_bindings from './render-assets/ecs/terrain/baked-bindings.wgsl?raw';
import R_ecs_terrain_layer_sampling from './render-assets/ecs/terrain/layer-sampling.wgsl?raw';
import R_ecs_terrain_surface_contract from './terrain-surface_v1.wgsl?raw';

export const RENDER_TERRAIN_WGSL_ASSETS = {
  'ecs/terrain/baked-bindings': R_ecs_terrain_baked_bindings,
  'ecs/terrain/layer-sampling': R_ecs_terrain_layer_sampling,
  'ecs/terrain/surface-contract': R_ecs_terrain_surface_contract,
} as const;
