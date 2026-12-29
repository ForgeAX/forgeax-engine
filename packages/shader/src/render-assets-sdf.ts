import R_raytracing_global_sdf_compose from './render-assets/raytracing/global-sdf/compose.wgsl?raw';
import R_raytracing_sdf_instance_instance_accessors from './render-assets/raytracing/sdf-instance/instance-accessors.wgsl?raw';
import R_raytracing_sdf_instance_sdf_instance from './render-assets/raytracing/sdf-instance/sdf-instance.wgsl?raw';
import R_raytracing_sdf_query_sdf_sample from './render-assets/raytracing/sdf-query/sdf-sample.wgsl?raw';
import R_raytracing_world_bounds_pool from './render-assets/raytracing/world-bounds/pool.wgsl?raw';

export const RENDER_SDF_WGSL_ASSETS = {
  'raytracing/global-sdf/compose': R_raytracing_global_sdf_compose,
  'raytracing/sdf-instance/instance-accessors': R_raytracing_sdf_instance_instance_accessors,
  'raytracing/sdf-instance/sdf-instance': R_raytracing_sdf_instance_sdf_instance,
  'raytracing/sdf-query/sdf-sample': R_raytracing_sdf_query_sdf_sample,
  'raytracing/world-bounds/pool': R_raytracing_world_bounds_pool,
} as const;
