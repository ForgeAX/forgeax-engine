import W_core_aerial from '../pipeline-assets/core/aerial.wgsl?raw';
import W_core_clearcoat from '../pipeline-assets/core/clearcoat.wgsl?raw';
import W_core_contact_vis_build_uniform_pbr_forward_screen_setup from '../pipeline-assets/core/contact-vis-build-uniform-pbr-forward-screen-setup.wgsl?raw';
import W_core_contact_vis_world_pos from '../pipeline-assets/core/contact-vis-world-pos.wgsl?raw';
import W_core_discard_tail from '../pipeline-assets/core/discard-tail.wgsl?raw';
import W_core_forward_face_normal from '../pipeline-assets/core/forward-face-normal.wgsl?raw';
import W_core_forward_material_output from '../pipeline-assets/core/forward-material-output.wgsl?raw';
import W_core_forward_screen_mode_build_standard_pbr_forward_scree from '../pipeline-assets/core/forward-screen-mode-build-standard-pbr-forward-scree.wgsl?raw';
import W_core_forward_screen_mode_world_pos from '../pipeline-assets/core/forward-screen-mode-world-pos.wgsl?raw';
import W_core_forward_smooth_normal from '../pipeline-assets/core/forward-smooth-normal.wgsl?raw';
import W_core_forward_surface_normal from '../pipeline-assets/core/forward-surface-normal.wgsl?raw';
import W_core_is_no_blending from '../pipeline-assets/core/is-no-blending.wgsl?raw';
import W_core_lit_pack_subsurface from '../pipeline-assets/core/lit-pack-subsurface.wgsl?raw';
import W_core_lit_pack_transmission from '../pipeline-assets/core/lit-pack-transmission.wgsl?raw';
import W_core_ltc_eval from '../pipeline-assets/core/ltc-eval.wgsl?raw';
import W_core_normal_perturb_block from '../pipeline-assets/core/normal-perturb-block.wgsl?raw';
import W_core_occ_sample from '../pipeline-assets/core/occ-sample.wgsl?raw';
import W_core_opaque_fog_expr from '../pipeline-assets/core/opaque-fog-expr.wgsl?raw';
import W_core_pack from '../pipeline-assets/core/pack.wgsl?raw';
import W_core_passes_4_bgl_depth from '../pipeline-assets/core/passes/4-bgl-depth.wgsl?raw';
import W_core_passes_4_bgl_normal from '../pipeline-assets/core/passes/4-bgl-normal.wgsl?raw';
import W_core_passes_4_bgl_scene_data_temporal from '../pipeline-assets/core/passes/4-bgl-scene-data-temporal.wgsl?raw';
import W_core_passes_4_bgl_scene_data_temporal_scene4_bgl from '../pipeline-assets/core/passes/4-bgl-scene-data-temporal-scene4-bgl.wgsl?raw';
import W_core_passes_4_bgl_unlit_primitive from '../pipeline-assets/core/passes/4-bgl-unlit-primitive.wgsl?raw';
import W_core_passes_apply_custom_group1 from '../pipeline-assets/core/passes/apply-custom-group1.wgsl?raw';
import W_core_passes_bindings from '../pipeline-assets/core/passes/bindings.wgsl?raw';
import W_core_passes_build_standard_vertex from '../pipeline-assets/core/passes/build-standard-vertex.wgsl?raw';
import W_core_passes_bump_n from '../pipeline-assets/core/passes/bump-n.wgsl?raw';
import W_core_passes_deferred_surface_inputs from '../pipeline-assets/core/passes/deferred-surface-inputs.wgsl?raw';
import W_core_passes_depth_copy from '../pipeline-assets/core/passes/depth-copy.wgsl?raw';
import W_core_passes_depth_resolve_msaa from '../pipeline-assets/core/passes/depth-resolve-msaa.wgsl?raw';
import W_core_passes_depth_resolve_msaa_surface from '../pipeline-assets/core/passes/depth-resolve-msaa-surface.wgsl?raw';
import W_core_passes_env_background from '../pipeline-assets/core/passes/env-background.wgsl?raw';
import W_core_passes_env_background_cube from '../pipeline-assets/core/passes/env-background-cube.wgsl?raw';
import W_core_passes_ext_opaque_fog_expr from '../pipeline-assets/core/passes/ext-opaque-fog-expr.wgsl?raw';
import W_core_passes_forward_extras_bindings from '../pipeline-assets/core/passes/forward-extras-bindings.wgsl?raw';
import W_core_passes_fs_block_build_kernel4_bgl_custom_shadow from '../pipeline-assets/core/passes/fs-block-build-kernel4-bgl-custom-shadow.wgsl?raw';
import W_core_passes_fs_block_fs_shadow from '../pipeline-assets/core/passes/fs-block-fs-shadow.wgsl?raw';
import W_core_passes_g_buffer_emissive from '../pipeline-assets/core/passes/g-buffer-emissive.wgsl?raw';
import W_core_passes_g_buffer_out from '../pipeline-assets/core/passes/g-buffer-out.wgsl?raw';
import W_core_passes_inline_ssr_helper from '../pipeline-assets/core/passes/inline-ssr-helper.wgsl?raw';
import W_core_passes_interp from '../pipeline-assets/core/passes/interp.wgsl?raw';
import W_core_passes_lod_coverage from '../pipeline-assets/core/passes/lod-coverage.wgsl?raw';
import W_core_passes_out_struct_build_deferred_gbuffer_outputs from '../pipeline-assets/core/passes/out-struct-build-deferred-gbuffer-outputs.wgsl?raw';
import W_core_passes_out_struct_deferred_g_buffer_out from '../pipeline-assets/core/passes/out-struct-deferred-g-buffer-out.wgsl?raw';
import W_core_passes_point_shadow_stub from '../pipeline-assets/core/passes/point-shadow-stub.wgsl?raw';
import W_core_passes_present_blit from '../pipeline-assets/core/passes/present-blit.wgsl?raw';
import W_core_passes_shadow_tile_extract from '../pipeline-assets/core/passes/shadow-tile-extract.wgsl?raw';
import W_core_passes_skin_binding_fallback_instance_page from '../pipeline-assets/core/passes/skin-binding-fallback-instance-page.wgsl?raw';
import W_core_passes_skin_binding_fb_load_bone from '../pipeline-assets/core/passes/skin-binding-fb-load-bone.wgsl?raw';
import W_core_passes_skin_inputs from '../pipeline-assets/core/passes/skin-inputs.wgsl?raw';
import W_core_passes_ssao_cos_sin_turns from '../pipeline-assets/core/passes/ssao-cos-sin-turns.wgsl?raw';
import W_core_passes_std_normal from '../pipeline-assets/core/passes/std-normal.wgsl?raw';
import W_core_passes_std_normal_block from '../pipeline-assets/core/passes/std-normal-block.wgsl?raw';
import W_core_passes_temp_field from '../pipeline-assets/core/passes/temp-field.wgsl?raw';
import W_core_passes_temporal_cfg from '../pipeline-assets/core/passes/temporal-cfg.wgsl?raw';
import W_core_passes_temporal_group3_structs from '../pipeline-assets/core/passes/temporal-group3-structs.wgsl?raw';
import W_core_passes_ui_layer_overlay from '../pipeline-assets/core/passes/ui-layer-overlay.wgsl?raw';
import W_core_passes_ui_overlay from '../pipeline-assets/core/passes/ui-overlay.wgsl?raw';
import W_core_passes_ui_overlay_straight from '../pipeline-assets/core/passes/ui-overlay-straight.wgsl?raw';
import W_core_passes_uniform_clip_planes from '../pipeline-assets/core/passes/uniform-clip-planes.wgsl?raw';
import W_core_passes_uniform_direct from '../pipeline-assets/core/passes/uniform-direct.wgsl?raw';
import W_core_passes_uniform_directional from '../pipeline-assets/core/passes/uniform-directional.wgsl?raw';
import W_core_passes_uniform_extra_directionals from '../pipeline-assets/core/passes/uniform-extra-directionals.wgsl?raw';
import W_core_passes_uniform_local from '../pipeline-assets/core/passes/uniform-local.wgsl?raw';
import W_core_passes_uniform_physical_indirect from '../pipeline-assets/core/passes/uniform-physical-indirect.wgsl?raw';
import W_core_passes_uniform_physical_iridescence from '../pipeline-assets/core/passes/uniform-physical-iridescence.wgsl?raw';
import W_core_passes_uniform_physical_normal from '../pipeline-assets/core/passes/uniform-physical-normal.wgsl?raw';
import W_core_passes_uniform_physical_parameters from '../pipeline-assets/core/passes/uniform-physical-parameters.wgsl?raw';
import W_core_planar_eval from '../pipeline-assets/core/planar-eval.wgsl?raw';
import W_core_planar_refl_world_pos from '../pipeline-assets/core/planar-refl-world-pos.wgsl?raw';
import W_core_pre_brdf_decal from '../pipeline-assets/core/pre-brdf-decal.wgsl?raw';
import W_core_screen_ao_build_uniform_pbr_forward_screen_setup from '../pipeline-assets/core/screen-ao-build-uniform-pbr-forward-screen-setup.wgsl?raw';
import W_core_screen_ao_stmt_forward_extras from '../pipeline-assets/core/screen-ao-stmt-forward-extras.wgsl?raw';
import W_core_screen_ao_stmt_subsurface from '../pipeline-assets/core/screen-ao-stmt-subsurface.wgsl?raw';
import W_core_screen_ao_stmt_trace from '../pipeline-assets/core/screen-ao-stmt-trace.wgsl?raw';
import W_core_screen_ao_world_pos from '../pipeline-assets/core/screen-ao-world-pos.wgsl?raw';
import W_core_skin_transform from '../pipeline-assets/core/skin-transform.wgsl?raw';
import W_core_ssr_eval from '../pipeline-assets/core/ssr-eval.wgsl?raw';
import W_core_standard_pbr_fragment_alpha from '../pipeline-assets/core/standard-pbr-fragment-alpha.wgsl?raw';
import W_core_std_normal from '../pipeline-assets/core/std-normal.wgsl?raw';
import W_core_temporal_rigid_vs_extra from '../pipeline-assets/core/temporal-rigid-vs-extra.wgsl?raw';
import W_core_texture_sampling_block from '../pipeline-assets/core/texture-sampling-block.wgsl?raw';
import W_core_uniform_material_base from '../pipeline-assets/core/uniform-material-base.wgsl?raw';
import W_core_uniform_material_output from '../pipeline-assets/core/uniform-material-output.wgsl?raw';
import W_core_unlit_out from '../pipeline-assets/core/unlit-out.wgsl?raw';
import W_core_vs_replacement from '../pipeline-assets/core/vs-replacement.wgsl?raw';
import W_core_vs_target from '../pipeline-assets/core/vs-target.wgsl?raw';
import W_core_vs_wgsl from '../pipeline-assets/core/vs-wgsl.wgsl?raw';
import W_core_world_pos from '../pipeline-assets/core/world-pos.wgsl?raw';
import { forwardViewTemplate } from './templates.js';

export const CORE_WGSL_ASSETS = {
  'core/aerial': W_core_aerial,
  'core/clearcoat': W_core_clearcoat,
  'core/contact-vis-build-uniform-pbr-forward-screen-setup':
    W_core_contact_vis_build_uniform_pbr_forward_screen_setup,
  'core/contact-vis-world-pos': W_core_contact_vis_world_pos,
  'core/discard-tail': W_core_discard_tail,
  'core/forward-face-normal': W_core_forward_face_normal,
  'core/forward-material-output': W_core_forward_material_output,
  'core/forward-screen-mode-build-standard-pbr-forward-scree':
    W_core_forward_screen_mode_build_standard_pbr_forward_scree,
  'core/forward-screen-mode-world-pos': W_core_forward_screen_mode_world_pos,
  'core/forward-smooth-normal': W_core_forward_smooth_normal,
  'core/forward-surface-normal': W_core_forward_surface_normal,
  'core/is-no-blending': W_core_is_no_blending,
  'core/lit-pack-subsurface': W_core_lit_pack_subsurface,
  'core/lit-pack-transmission': W_core_lit_pack_transmission,
  'core/ltc-eval': W_core_ltc_eval,
  'core/normal-perturb-block': W_core_normal_perturb_block,
  'core/occ-sample': W_core_occ_sample,
  'core/opaque-fog-expr': forwardViewTemplate(W_core_opaque_fog_expr),
  'core/pack': W_core_pack,
  'core/passes/4-bgl-depth': W_core_passes_4_bgl_depth,
  'core/passes/4-bgl-normal': W_core_passes_4_bgl_normal,
  'core/passes/4-bgl-scene-data-temporal': W_core_passes_4_bgl_scene_data_temporal,
  'core/passes/4-bgl-scene-data-temporal-scene4-bgl':
    W_core_passes_4_bgl_scene_data_temporal_scene4_bgl,
  'core/passes/4-bgl-unlit-primitive': W_core_passes_4_bgl_unlit_primitive,
  'core/passes/apply-custom-group1': W_core_passes_apply_custom_group1,
  'core/passes/bindings': W_core_passes_bindings,
  'core/passes/build-standard-vertex': W_core_passes_build_standard_vertex,
  'core/passes/bump-n': W_core_passes_bump_n,
  'core/passes/deferred-surface-inputs': W_core_passes_deferred_surface_inputs,
  'core/passes/depth-copy': W_core_passes_depth_copy,
  'core/passes/depth-resolve-msaa': W_core_passes_depth_resolve_msaa,
  'core/passes/depth-resolve-msaa-surface': W_core_passes_depth_resolve_msaa_surface,
  'core/passes/env-background': W_core_passes_env_background,
  'core/passes/env-background-cube': W_core_passes_env_background_cube,
  'core/passes/ext-opaque-fog-expr': W_core_passes_ext_opaque_fog_expr,
  'core/passes/forward-extras-bindings': W_core_passes_forward_extras_bindings,
  'core/passes/fs-block-build-kernel4-bgl-custom-shadow':
    W_core_passes_fs_block_build_kernel4_bgl_custom_shadow,
  'core/passes/fs-block-fs-shadow': W_core_passes_fs_block_fs_shadow,
  'core/passes/g-buffer-emissive': W_core_passes_g_buffer_emissive,
  'core/passes/g-buffer-out': W_core_passes_g_buffer_out,
  'core/passes/inline-ssr-helper': W_core_passes_inline_ssr_helper,
  'core/passes/interp': W_core_passes_interp,
  'core/passes/lod-coverage': W_core_passes_lod_coverage,
  'core/passes/out-struct-build-deferred-gbuffer-outputs':
    W_core_passes_out_struct_build_deferred_gbuffer_outputs,
  'core/passes/out-struct-deferred-g-buffer-out': W_core_passes_out_struct_deferred_g_buffer_out,
  'core/passes/point-shadow-stub': W_core_passes_point_shadow_stub,
  'core/passes/present-blit': W_core_passes_present_blit,
  'core/passes/shadow-tile-extract': W_core_passes_shadow_tile_extract,
  'core/passes/skin-binding-fallback-instance-page':
    W_core_passes_skin_binding_fallback_instance_page,
  'core/passes/skin-binding-fb-load-bone': W_core_passes_skin_binding_fb_load_bone,
  'core/passes/skin-inputs': W_core_passes_skin_inputs,
  'core/passes/ssao-cos-sin-turns': W_core_passes_ssao_cos_sin_turns,
  'core/passes/std-normal': W_core_passes_std_normal,
  'core/passes/std-normal-block': W_core_passes_std_normal_block,
  'core/passes/temp-field': W_core_passes_temp_field,
  'core/passes/temporal-cfg': W_core_passes_temporal_cfg,
  'core/passes/temporal-group3-structs': W_core_passes_temporal_group3_structs,
  'core/passes/ui-layer-overlay': W_core_passes_ui_layer_overlay,
  'core/passes/ui-overlay': W_core_passes_ui_overlay,
  'core/passes/ui-overlay-straight': W_core_passes_ui_overlay_straight,
  'core/passes/uniform-clip-planes': W_core_passes_uniform_clip_planes,
  'core/passes/uniform-direct': W_core_passes_uniform_direct,
  'core/passes/uniform-directional': W_core_passes_uniform_directional,
  'core/passes/uniform-extra-directionals': W_core_passes_uniform_extra_directionals,
  'core/passes/uniform-local': W_core_passes_uniform_local,
  'core/passes/uniform-physical-indirect': W_core_passes_uniform_physical_indirect,
  'core/passes/uniform-physical-iridescence': W_core_passes_uniform_physical_iridescence,
  'core/passes/uniform-physical-normal': W_core_passes_uniform_physical_normal,
  'core/passes/uniform-physical-parameters': W_core_passes_uniform_physical_parameters,
  'core/planar-eval': W_core_planar_eval,
  'core/planar-refl-world-pos': forwardViewTemplate(W_core_planar_refl_world_pos),
  'core/pre-brdf-decal': W_core_pre_brdf_decal,
  'core/screen-ao-build-uniform-pbr-forward-screen-setup':
    W_core_screen_ao_build_uniform_pbr_forward_screen_setup,
  'core/screen-ao-stmt-forward-extras': forwardViewTemplate(W_core_screen_ao_stmt_forward_extras),
  'core/screen-ao-stmt-subsurface': W_core_screen_ao_stmt_subsurface,
  'core/screen-ao-stmt-trace': W_core_screen_ao_stmt_trace,
  'core/screen-ao-world-pos': W_core_screen_ao_world_pos,
  'core/skin-transform': W_core_skin_transform,
  'core/ssr-eval': W_core_ssr_eval,
  'core/standard-pbr-fragment-alpha': W_core_standard_pbr_fragment_alpha,
  'core/std-normal': W_core_std_normal,
  'core/temporal-rigid-vs-extra': W_core_temporal_rigid_vs_extra,
  'core/texture-sampling-block': W_core_texture_sampling_block,
  'core/uniform-material-base': W_core_uniform_material_base,
  'core/uniform-material-output': W_core_uniform_material_output,
  'core/unlit-out': W_core_unlit_out,
  'core/vs-replacement': W_core_vs_replacement,
  'core/vs-target': W_core_vs_target,
  'core/vs-wgsl': W_core_vs_wgsl,
  'core/world-pos': W_core_world_pos,
} as const;
