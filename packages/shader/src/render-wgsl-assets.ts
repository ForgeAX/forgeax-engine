import R_assembly_ui_compositor from './render-assets/assembly/ui-compositor.wgsl?raw';
import R_assembly_viewport_hit_proxy from './render-assets/assembly/viewport-hit-proxy.wgsl?raw';
import R_cloud_authoring_evaluate_cloud_medium from './render-assets/cloud/authoring/evaluate-cloud-medium.wgsl?raw';
import R_cloud_authoring_reference_probe from './render-assets/cloud/authoring/reference-probe.wgsl?raw';
import R_cloud_authoring_slot from './render-assets/cloud/authoring/slot.wgsl?raw';
import R_cloud_kernel_analytic_medium from './render-assets/cloud/kernel/analytic-medium.wgsl?raw';
import R_cloud_kernel_cloud_compose from './render-assets/cloud/kernel/cloud-compose.wgsl?raw';
import R_cloud_kernel_cloud_shadow_filter from './render-assets/cloud/kernel/cloud-shadow-filter.wgsl?raw';
import R_cloud_kernel_depth_minmax_quarter from './render-assets/cloud/kernel/depth-minmax-quarter.wgsl?raw';
import R_cloud_kernel_depth_size from './render-assets/cloud/kernel/depth-size.wgsl?raw';
import R_cloud_kernel_frame from './render-assets/cloud/kernel/frame.wgsl?raw';
import R_cloud_kernel_kernel_real_atmosphere from './render-assets/cloud/kernel/kernel-real-atmosphere.wgsl?raw';
import R_cloud_kernel_medium from './render-assets/cloud/kernel/medium.wgsl?raw';
import R_cloud_kernel_medium_bindings from './render-assets/cloud/kernel/medium-bindings.wgsl?raw';
import R_cloud_kernel_msaa_depth_resolve from './render-assets/cloud/kernel/msaa-depth-resolve.wgsl?raw';
import R_cloud_kernel_probe_atmo_bindings from './render-assets/cloud/kernel/probe-atmo-bindings.wgsl?raw';
import R_cloud_kernel_procedural_medium from './render-assets/cloud/kernel/procedural-medium.wgsl?raw';
import R_cloud_kernel_program_medium_adapter from './render-assets/cloud/kernel/program-medium-adapter.wgsl?raw';
import R_cloud_kernel_reconstruct_output from './render-assets/cloud/kernel/reconstruct-output.wgsl?raw';
import R_cloud_kernel_single_sample_depth_resolve from './render-assets/cloud/kernel/single-sample-depth-resolve.wgsl?raw';
import R_cloud_kernel_source_pixel from './render-assets/cloud/kernel/source-pixel.wgsl?raw';
import R_cloud_kernel_trace_extra_bindings from './render-assets/cloud/kernel/trace-extra-bindings.wgsl?raw';
import R_cloud_kernel_trace_ray from './render-assets/cloud/kernel/trace-ray.wgsl?raw';
import R_deformation_deform from './render-assets/deformation/deform.wgsl?raw';
import R_deformation_endpoint from './render-assets/deformation/endpoint.wgsl?raw';
import R_deformation_load_vector from './render-assets/deformation/load-vector.wgsl?raw';
import R_deformation_projected from './render-assets/deformation/projected.wgsl?raw';
import R_ecs_custom_surface_build_legacy_module_full from './render-assets/ecs/custom-surface/build-legacy-module-full.wgsl?raw';
import R_ecs_custom_surface_fx_legacy_vs_ecs_custom_surface_sync from './render-assets/ecs/custom-surface/fx-legacy-vs-ecs-custom-surface-sync.wgsl?raw';
import R_ecs_custom_surface_fx_legacy_vs_extract_custom_clip_vertex from './render-assets/ecs/custom-surface/fx-legacy-vs-extract-custom-clip-vertex.wgsl?raw';
import R_ecs_custom_surface_fx_legacy_vs_out from './render-assets/ecs/custom-surface/fx-legacy-vs-out.wgsl?raw';
import R_ecs_custom_surface_fx_surface_params_build_params_struct_and_unpacker from './render-assets/ecs/custom-surface/fx-surface-params-build-params-struct-and-unpacker.wgsl?raw';
import R_ecs_custom_surface_fx_surface_params_forgeax_custom_surface_params from './render-assets/ecs/custom-surface/fx-surface-params-forgeax-custom-surface-params.wgsl?raw';
import R_ecs_custom_surface_legacy_fs_helpers from './render-assets/ecs/custom-surface/legacy-fs-helpers.wgsl?raw';
import R_ecs_custom_surface_legacy_spherical_map_helper from './render-assets/ecs/custom-surface/legacy-spherical-map-helper.wgsl?raw';
import R_ecs_custom_surface_legacy_tbn_helper from './render-assets/ecs/custom-surface/legacy-tbn-helper.wgsl?raw';
import R_ecs_external_texture_external_unlit from './render-assets/ecs/external-texture/external-unlit.wgsl?raw';
import R_ecs_gpu_texture_fs_volume_slice_fragment from './render-assets/ecs/gpu-texture/fs-volume-slice-fragment.wgsl?raw';
import R_ecs_gpu_texture_fs_volume_slice_volume_slice_params from './render-assets/ecs/gpu-texture/fs-volume-slice-volume-slice-params.wgsl?raw';
import R_ecs_gpu_texture_fullscreen_vertex from './render-assets/ecs/gpu-texture/fullscreen-vertex.wgsl?raw';
import R_ecs_gpu_texture_volume_rgba8_unpack from './render-assets/ecs/gpu-texture/volume-rgba8-unpack.wgsl?raw';
import R_ecs_gpu_texture_volume_unpack from './render-assets/ecs/gpu-texture/volume-unpack.wgsl?raw';
import R_ecs_material_variants_parallax_helpers from './render-assets/ecs/material-variants/parallax-helpers.wgsl?raw';
import R_ecs_material_variants_view_normal_helpers from './render-assets/ecs/material-variants/view-normal-helpers.wgsl?raw';
import R_ecs_medium_surface_comps from './render-assets/ecs/medium-surface/comps.wgsl?raw';
import R_ecs_medium_surface_mapped from './render-assets/ecs/medium-surface/mapped.wgsl?raw';
import R_ecs_medium_surface_medium_extra_group1 from './render-assets/ecs/medium-surface/medium-extra-group1.wgsl?raw';
import R_ecs_medium_surface_medium_optical_helpers from './render-assets/ecs/medium-surface/medium-optical-helpers.wgsl?raw';
import R_ecs_medium_surface_single_layer_medium_v1_preamble from './render-assets/ecs/medium-surface/single-layer-medium-v1-preamble.wgsl?raw';
import R_ecs_medium_surface_single_layer_medium_v2_preamble from './render-assets/ecs/medium-surface/single-layer-medium-v2-preamble.wgsl?raw';
import R_ecs_scene_depth_feature_scene_depth from './render-assets/ecs/scene-depth/feature-scene-depth.wgsl?raw';
import R_ecs_terrain_baked_bindings from './render-assets/ecs/terrain/baked-bindings.wgsl?raw';
import R_ecs_terrain_layer_sampling from './render-assets/ecs/terrain/layer-sampling.wgsl?raw';
import R_ecs_water_slw_bindings from './render-assets/ecs/water-slw/bindings.wgsl?raw';
import R_ecs_water_slw_bindings_standard from './render-assets/ecs/water-slw/bindings-standard.wgsl?raw';
import R_ecs_water_slw_fs_surface from './render-assets/ecs/water-slw/fs-surface.wgsl?raw';
import R_ecs_water_slw_hook_asset from './render-assets/ecs/water-slw/hook-asset.wgsl?raw';
import R_ecs_water_slw_output_asset from './render-assets/ecs/water-slw/output-asset.wgsl?raw';
import R_ecs_water_slw_vs_deform from './render-assets/ecs/water-slw/vs-deform.wgsl?raw';
import R_ecs_water_slw_water_info_filtered_sample_at from './render-assets/ecs/water-slw/water-info-filtered-sample-at.wgsl?raw';
import R_ecs_water_slw_water_mesh_tile_vertex from './render-assets/ecs/water-slw/water-mesh-tile-vertex.wgsl?raw';
import R_raytracing_global_sdf_compose from './render-assets/raytracing/global-sdf/compose.wgsl?raw';
import R_raytracing_sdf_instance_instance_accessors from './render-assets/raytracing/sdf-instance/instance-accessors.wgsl?raw';
import R_raytracing_sdf_instance_sdf_instance from './render-assets/raytracing/sdf-instance/sdf-instance.wgsl?raw';
import R_raytracing_sdf_query_sdf_query from './render-assets/raytracing/sdf-query/sdf-query.wgsl?raw';
import R_raytracing_sdf_query_sdf_sample from './render-assets/raytracing/sdf-query/sdf-sample.wgsl?raw';
import R_raytracing_sdf_query_sdf_trace from './render-assets/raytracing/sdf-query/sdf-trace.wgsl?raw';
import R_raytracing_world_bounds_pool from './render-assets/raytracing/world-bounds/pool.wgsl?raw';
import R_viewport_output_rc_probe_spheres from './render-assets/viewport-output/rc-probe-spheres.wgsl?raw';
import R_viewport_output_sc_atlas_vis from './render-assets/viewport-output/sc-atlas-vis.wgsl?raw';
import R_viewport_output_sc_card_bounds_obb from './render-assets/viewport-output/sc-card-bounds-obb.wgsl?raw';
import R_viewport_output_sc_card_quads_build from './render-assets/viewport-output/sc-card-quads-build.wgsl?raw';
import R_viewport_output_sc_card_quads_draw from './render-assets/viewport-output/sc-card-quads-draw.wgsl?raw';
import R_viewport_output_sc_cards_3d_vis from './render-assets/viewport-output/sc-cards-3d-vis.wgsl?raw';
import R_viewport_output_viewport_output_vis from './render-assets/viewport-output/viewport-output-vis.wgsl?raw';
import R_water_fluid_bake_compute from './render-assets/water/fluid/bake-compute.wgsl?raw';
import R_water_fluid_bake_core from './render-assets/water/fluid/bake-core.wgsl?raw';
import R_water_fluid_bake_raster from './render-assets/water/fluid/bake-raster.wgsl?raw';
import R_water_fluid_bed_sampling from './render-assets/water/fluid/bed-sampling.wgsl?raw';
import R_water_fluid_build_shallow_compute from './render-assets/water/fluid/build-shallow-compute.wgsl?raw';
import R_water_fluid_elevation from './render-assets/water/fluid/elevation.wgsl?raw';
import R_water_fluid_field_compute_expand_shader_template from './render-assets/water/fluid/field-compute-expand-shader-template.wgsl?raw';
import R_water_fluid_field_compute_fluid_kernel_feature from './render-assets/water/fluid/field-compute-fluid-kernel-feature.wgsl?raw';
import R_water_fluid_field_eval from './render-assets/water/fluid/field-eval.wgsl?raw';
import R_water_fluid_field_raster_expand_shader_template from './render-assets/water/fluid/field-raster-expand-shader-template.wgsl?raw';
import R_water_fluid_field_raster_fragment from './render-assets/water/fluid/field-raster-fragment.wgsl?raw';
import R_water_fluid_field_struct from './render-assets/water/fluid/field-struct.wgsl?raw';
import R_water_fluid_field_uniforms from './render-assets/water/fluid/field-uniforms.wgsl?raw';
import R_water_fluid_fullscreen_vs from './render-assets/water/fluid/fullscreen-vs.wgsl?raw';
import R_water_fluid_shallow_core from './render-assets/water/fluid/shallow-core.wgsl?raw';
import R_water_fluid_shallow_raster from './render-assets/water/fluid/shallow-raster.wgsl?raw';
import R_water_fluid_step_uniforms from './render-assets/water/fluid/step-uniforms.wgsl?raw';
import R_water_ocean_fft_ocean_field from './render-assets/water/ocean-fft/ocean-field.wgsl?raw';
import R_water_ocean_fft_ocean_hash from './render-assets/water/ocean-fft/ocean-hash.wgsl?raw';
import R_water_ocean_fft_ocean_mul from './render-assets/water/ocean-fft/ocean-mul.wgsl?raw';
import R_water_water_info_compute from './render-assets/water/water-info/compute.wgsl?raw';
import R_water_water_info_merge_common from './render-assets/water/water-info/merge-common.wgsl?raw';
import R_water_water_info_merge_raster from './render-assets/water/water-info/merge-raster.wgsl?raw';
import R_water_water_info_stream_raster from './render-assets/water/water-info/stream-raster.wgsl?raw';

/** Authoritative externalized `.wgsl` assets formerly inlined inside `packages/render/src/` (including Water & Cloud). */
export const RENDER_WGSL_ASSETS = {
  'assembly/ui-compositor': R_assembly_ui_compositor,
  'assembly/viewport-hit-proxy': R_assembly_viewport_hit_proxy,
  'cloud/authoring/evaluate-cloud-medium': R_cloud_authoring_evaluate_cloud_medium,
  'cloud/authoring/reference-probe': R_cloud_authoring_reference_probe,
  'cloud/authoring/slot': R_cloud_authoring_slot,
  'cloud/kernel/analytic-medium': R_cloud_kernel_analytic_medium,
  'cloud/kernel/cloud-compose': R_cloud_kernel_cloud_compose,
  'cloud/kernel/cloud-shadow-filter': R_cloud_kernel_cloud_shadow_filter,
  'cloud/kernel/depth-minmax-quarter': R_cloud_kernel_depth_minmax_quarter,
  'cloud/kernel/depth-size': R_cloud_kernel_depth_size,
  'cloud/kernel/frame': R_cloud_kernel_frame,
  'cloud/kernel/kernel-real-atmosphere': R_cloud_kernel_kernel_real_atmosphere,
  'cloud/kernel/medium': R_cloud_kernel_medium,
  'cloud/kernel/medium-bindings': R_cloud_kernel_medium_bindings,
  'cloud/kernel/msaa-depth-resolve': R_cloud_kernel_msaa_depth_resolve,
  'cloud/kernel/probe-atmo-bindings': R_cloud_kernel_probe_atmo_bindings,
  'cloud/kernel/procedural-medium': R_cloud_kernel_procedural_medium,
  'cloud/kernel/program-medium-adapter': R_cloud_kernel_program_medium_adapter,
  'cloud/kernel/reconstruct-output': R_cloud_kernel_reconstruct_output,
  'cloud/kernel/single-sample-depth-resolve': R_cloud_kernel_single_sample_depth_resolve,
  'cloud/kernel/source-pixel': R_cloud_kernel_source_pixel,
  'cloud/kernel/trace-extra-bindings': R_cloud_kernel_trace_extra_bindings,
  'cloud/kernel/trace-ray': R_cloud_kernel_trace_ray,
  'deformation/deform': R_deformation_deform,
  'deformation/endpoint': R_deformation_endpoint,
  'deformation/load-vector': R_deformation_load_vector,
  'deformation/projected': R_deformation_projected,
  'ecs/custom-surface/build-legacy-module-full': R_ecs_custom_surface_build_legacy_module_full,
  'ecs/custom-surface/fx-legacy-vs-ecs-custom-surface-sync':
    R_ecs_custom_surface_fx_legacy_vs_ecs_custom_surface_sync,
  'ecs/custom-surface/fx-legacy-vs-extract-custom-clip-vertex':
    R_ecs_custom_surface_fx_legacy_vs_extract_custom_clip_vertex,
  'ecs/custom-surface/fx-legacy-vs-out': R_ecs_custom_surface_fx_legacy_vs_out,
  'ecs/custom-surface/fx-surface-params-build-params-struct-and-unpacker':
    R_ecs_custom_surface_fx_surface_params_build_params_struct_and_unpacker,
  'ecs/custom-surface/fx-surface-params-forgeax-custom-surface-params':
    R_ecs_custom_surface_fx_surface_params_forgeax_custom_surface_params,
  'ecs/custom-surface/legacy-fs-helpers': R_ecs_custom_surface_legacy_fs_helpers,
  'ecs/custom-surface/legacy-spherical-map-helper':
    R_ecs_custom_surface_legacy_spherical_map_helper,
  'ecs/custom-surface/legacy-tbn-helper': R_ecs_custom_surface_legacy_tbn_helper,
  'ecs/external-texture/external-unlit': R_ecs_external_texture_external_unlit,
  'ecs/gpu-texture/fs-volume-slice-fragment': R_ecs_gpu_texture_fs_volume_slice_fragment,
  'ecs/gpu-texture/fs-volume-slice-volume-slice-params':
    R_ecs_gpu_texture_fs_volume_slice_volume_slice_params,
  'ecs/gpu-texture/fullscreen-vertex': R_ecs_gpu_texture_fullscreen_vertex,
  'ecs/gpu-texture/volume-rgba8-unpack': R_ecs_gpu_texture_volume_rgba8_unpack,
  'ecs/gpu-texture/volume-unpack': R_ecs_gpu_texture_volume_unpack,
  'ecs/material-variants/parallax-helpers': R_ecs_material_variants_parallax_helpers,
  'ecs/material-variants/view-normal-helpers': R_ecs_material_variants_view_normal_helpers,
  'ecs/medium-surface/comps': R_ecs_medium_surface_comps,
  'ecs/medium-surface/mapped': R_ecs_medium_surface_mapped,
  'ecs/medium-surface/medium-extra-group1': R_ecs_medium_surface_medium_extra_group1,
  'ecs/medium-surface/medium-optical-helpers': R_ecs_medium_surface_medium_optical_helpers,
  'ecs/medium-surface/single-layer-medium-v1-preamble':
    R_ecs_medium_surface_single_layer_medium_v1_preamble,
  'ecs/medium-surface/single-layer-medium-v2-preamble':
    R_ecs_medium_surface_single_layer_medium_v2_preamble,
  'ecs/scene-depth/feature-scene-depth': R_ecs_scene_depth_feature_scene_depth,
  'ecs/terrain/baked-bindings': R_ecs_terrain_baked_bindings,
  'ecs/terrain/layer-sampling': R_ecs_terrain_layer_sampling,
  'ecs/water-slw/bindings': R_ecs_water_slw_bindings,
  'ecs/water-slw/bindings-standard': R_ecs_water_slw_bindings_standard,
  'ecs/water-slw/fs-surface': R_ecs_water_slw_fs_surface,
  'ecs/water-slw/hook-asset': R_ecs_water_slw_hook_asset,
  'ecs/water-slw/output-asset': R_ecs_water_slw_output_asset,
  'ecs/water-slw/vs-deform': R_ecs_water_slw_vs_deform,
  'ecs/water-slw/water-info-filtered-sample-at': R_ecs_water_slw_water_info_filtered_sample_at,
  'ecs/water-slw/water-mesh-tile-vertex': R_ecs_water_slw_water_mesh_tile_vertex,
  'raytracing/global-sdf/compose': R_raytracing_global_sdf_compose,
  'raytracing/sdf-instance/instance-accessors': R_raytracing_sdf_instance_instance_accessors,
  'raytracing/sdf-instance/sdf-instance': R_raytracing_sdf_instance_sdf_instance,
  'raytracing/sdf-query/sdf-query': R_raytracing_sdf_query_sdf_query,
  'raytracing/sdf-query/sdf-sample': R_raytracing_sdf_query_sdf_sample,
  'raytracing/sdf-query/sdf-trace': R_raytracing_sdf_query_sdf_trace,
  'raytracing/world-bounds/pool': R_raytracing_world_bounds_pool,
  'viewport-output/rc-probe-spheres': R_viewport_output_rc_probe_spheres,
  'viewport-output/sc-atlas-vis': R_viewport_output_sc_atlas_vis,
  'viewport-output/sc-card-bounds-obb': R_viewport_output_sc_card_bounds_obb,
  'viewport-output/sc-card-quads-build': R_viewport_output_sc_card_quads_build,
  'viewport-output/sc-card-quads-draw': R_viewport_output_sc_card_quads_draw,
  'viewport-output/sc-cards-3d-vis': R_viewport_output_sc_cards_3d_vis,
  'viewport-output/viewport-output-vis': R_viewport_output_viewport_output_vis,
  'water/fluid/bake-compute': R_water_fluid_bake_compute,
  'water/fluid/bake-core': R_water_fluid_bake_core,
  'water/fluid/bake-raster': R_water_fluid_bake_raster,
  'water/fluid/bed-sampling': R_water_fluid_bed_sampling,
  'water/fluid/build-shallow-compute': R_water_fluid_build_shallow_compute,
  'water/fluid/elevation': R_water_fluid_elevation,
  'water/fluid/field-compute-expand-shader-template':
    R_water_fluid_field_compute_expand_shader_template,
  'water/fluid/field-compute-fluid-kernel-feature':
    R_water_fluid_field_compute_fluid_kernel_feature,
  'water/fluid/field-eval': R_water_fluid_field_eval,
  'water/fluid/field-raster-expand-shader-template':
    R_water_fluid_field_raster_expand_shader_template,
  'water/fluid/field-raster-fragment': R_water_fluid_field_raster_fragment,
  'water/fluid/field-struct': R_water_fluid_field_struct,
  'water/fluid/field-uniforms': R_water_fluid_field_uniforms,
  'water/fluid/fullscreen-vs': R_water_fluid_fullscreen_vs,
  'water/fluid/shallow-core': R_water_fluid_shallow_core,
  'water/fluid/shallow-raster': R_water_fluid_shallow_raster,
  'water/fluid/step-uniforms': R_water_fluid_step_uniforms,
  'water/ocean-fft/ocean-field': R_water_ocean_fft_ocean_field,
  'water/ocean-fft/ocean-hash': R_water_ocean_fft_ocean_hash,
  'water/ocean-fft/ocean-mul': R_water_ocean_fft_ocean_mul,
  'water/water-info/compute': R_water_water_info_compute,
  'water/water-info/merge-common': R_water_water_info_merge_common,
  'water/water-info/merge-raster': R_water_water_info_merge_raster,
  'water/water-info/stream-raster': R_water_water_info_stream_raster,
} as const;
