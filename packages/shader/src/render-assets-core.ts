import R_assembly_ui_compositor from './render-assets/assembly/ui-compositor.wgsl?raw';
import R_assembly_viewport_hit_proxy from './render-assets/assembly/viewport-hit-proxy.wgsl?raw';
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
import R_ecs_material_variants_parallax_helpers from './render-assets/ecs/material-variants/parallax-helpers.wgsl?raw';
import R_ecs_material_variants_view_normal_helpers from './render-assets/ecs/material-variants/view-normal-helpers.wgsl?raw';
import R_ecs_scene_depth_feature_scene_depth from './render-assets/ecs/scene-depth/feature-scene-depth.wgsl?raw';
import R_viewport_output_rc_probe_spheres from './render-assets/viewport-output/rc-probe-spheres.wgsl?raw';
import R_viewport_output_sc_atlas_vis from './render-assets/viewport-output/sc-atlas-vis.wgsl?raw';
import R_viewport_output_sc_card_bounds_obb from './render-assets/viewport-output/sc-card-bounds-obb.wgsl?raw';
import R_viewport_output_sc_card_quads_build from './render-assets/viewport-output/sc-card-quads-build.wgsl?raw';
import R_viewport_output_sc_card_quads_draw from './render-assets/viewport-output/sc-card-quads-draw.wgsl?raw';
import R_viewport_output_viewport_output_vis from './render-assets/viewport-output/viewport-output-vis.wgsl?raw';

export const RENDER_CORE_WGSL_ASSETS = {
  'assembly/ui-compositor': R_assembly_ui_compositor,
  'assembly/viewport-hit-proxy': R_assembly_viewport_hit_proxy,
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
  'ecs/material-variants/parallax-helpers': R_ecs_material_variants_parallax_helpers,
  'ecs/material-variants/view-normal-helpers': R_ecs_material_variants_view_normal_helpers,
  'ecs/scene-depth/feature-scene-depth': R_ecs_scene_depth_feature_scene_depth,
  'viewport-output/rc-probe-spheres': R_viewport_output_rc_probe_spheres,
  'viewport-output/sc-atlas-vis': R_viewport_output_sc_atlas_vis,
  'viewport-output/sc-card-bounds-obb': R_viewport_output_sc_card_bounds_obb,
  'viewport-output/sc-card-quads-build': R_viewport_output_sc_card_quads_build,
  'viewport-output/sc-card-quads-draw': R_viewport_output_sc_card_quads_draw,
  'viewport-output/viewport-output-vis': R_viewport_output_viewport_output_vis,
} as const;
