import W_pbr_shared_bindings_body from '../pipeline-assets/pbr/shared/bindings-body.wgsl?raw';
import W_pbr_shared_brdf_anisotropy from '../pipeline-assets/pbr/shared/brdf-anisotropy.wgsl?raw';
import W_pbr_shared_brdf_base from '../pipeline-assets/pbr/shared/brdf-base.wgsl?raw';
import W_pbr_shared_brdf_direct_coat from '../pipeline-assets/pbr/shared/brdf-direct-coat.wgsl?raw';
import W_pbr_shared_brdf_direct_sheen from '../pipeline-assets/pbr/shared/brdf-direct-sheen.wgsl?raw';
import W_pbr_shared_brdf_extended from '../pipeline-assets/pbr/shared/brdf-extended.wgsl?raw';
import W_pbr_shared_brdf_sheen from '../pipeline-assets/pbr/shared/brdf-sheen.wgsl?raw';
import W_pbr_shared_brdf_sheen_lighting from '../pipeline-assets/pbr/shared/brdf-sheen-lighting.wgsl?raw';
import W_pbr_shared_build_kernel_unbiased_shadow_cull from '../pipeline-assets/pbr/shared/build-kernel-unbiased-shadow-cull.wgsl?raw';
import W_pbr_shared_channel_filter from '../pipeline-assets/pbr/shared/channel-filter.wgsl?raw';
import W_pbr_shared_cloud_shadow from '../pipeline-assets/pbr/shared/cloud-shadow.wgsl?raw';
import W_pbr_shared_cluster_lookup from '../pipeline-assets/pbr/shared/cluster-lookup.wgsl?raw';
import W_pbr_shared_contact_block from '../pipeline-assets/pbr/shared/contact-block.wgsl?raw';
import W_pbr_shared_contact_shadow_mask from '../pipeline-assets/pbr/shared/contact-shadow-mask.wgsl?raw';
import W_pbr_shared_contact_shadow_route_a from '../pipeline-assets/pbr/shared/contact-shadow-route-a.wgsl?raw';
import W_pbr_shared_contact_shadow_route_b from '../pipeline-assets/pbr/shared/contact-shadow-route-b.wgsl?raw';
import W_pbr_shared_decay_block from '../pipeline-assets/pbr/shared/decay-block.wgsl?raw';
import W_pbr_shared_deform_block from '../pipeline-assets/pbr/shared/deform-block.wgsl?raw';
import W_pbr_shared_depth_material_alpha from '../pipeline-assets/pbr/shared/depth-material-alpha.wgsl?raw';
import W_pbr_shared_dir_shadow_setup from '../pipeline-assets/pbr/shared/dir-shadow-setup.wgsl?raw';
import W_pbr_shared_direct_output_encode from '../pipeline-assets/pbr/shared/direct-output-encode.wgsl?raw';
import W_pbr_shared_direct_radiance from '../pipeline-assets/pbr/shared/direct-radiance.wgsl?raw';
import W_pbr_shared_dist from '../pipeline-assets/pbr/shared/dist.wgsl?raw';
import W_pbr_shared_eval_view_light_probes from '../pipeline-assets/pbr/shared/eval-view-light-probes.wgsl?raw';
import W_pbr_shared_forward_directional from '../pipeline-assets/pbr/shared/forward-directional.wgsl?raw';
import W_pbr_shared_forward_local from '../pipeline-assets/pbr/shared/forward-local.wgsl?raw';
import W_pbr_shared_forward_sun_shadow_eval from '../pipeline-assets/pbr/shared/forward-sun-shadow-eval.wgsl?raw';
import W_pbr_shared_fullscreen_output from '../pipeline-assets/pbr/shared/fullscreen-output.wgsl?raw';
import W_pbr_shared_fullscreen_vertex from '../pipeline-assets/pbr/shared/fullscreen-vertex.wgsl?raw';
import W_pbr_shared_fx_tpl_0 from '../pipeline-assets/pbr/shared/fx-tpl-0.wgsl?raw';
import W_pbr_shared_hdr_guard_d_ggx from '../pipeline-assets/pbr/shared/hdr-guard-d-ggx.wgsl?raw';
import W_pbr_shared_hdr_guard_sanitize_hdr from '../pipeline-assets/pbr/shared/hdr-guard-sanitize-hdr.wgsl?raw';
import W_pbr_shared_ibl_energy_comp from '../pipeline-assets/pbr/shared/ibl-energy-comp.wgsl?raw';
import W_pbr_shared_is_shadow from '../pipeline-assets/pbr/shared/is-shadow.wgsl?raw';
import W_pbr_shared_legacy_contact_build_kernel_dir_shadow_branch from '../pipeline-assets/pbr/shared/legacy-contact-build-kernel-dir-shadow-branch.wgsl?raw';
import W_pbr_shared_legacy_contact_world_pos from '../pipeline-assets/pbr/shared/legacy-contact-world-pos.wgsl?raw';
import W_pbr_shared_light_function_fallback from '../pipeline-assets/pbr/shared/light-function-fallback.wgsl?raw';
import W_pbr_shared_light_walk_open from '../pipeline-assets/pbr/shared/light-walk-open.wgsl?raw';
import W_pbr_shared_lighting from '../pipeline-assets/pbr/shared/lighting.wgsl?raw';
import W_pbr_shared_lighting_channels_match from '../pipeline-assets/pbr/shared/lighting-channels-match.wgsl?raw';
import W_pbr_shared_lighting_compare_sampler from '../pipeline-assets/pbr/shared/lighting-compare-sampler.wgsl?raw';
import W_pbr_shared_mat_struct from '../pipeline-assets/pbr/shared/mat-struct.wgsl?raw';
import W_pbr_shared_material_clip_helper from '../pipeline-assets/pbr/shared/material-clip-helper.wgsl?raw';
import W_pbr_shared_mirror_origin_block from '../pipeline-assets/pbr/shared/mirror-origin-block.wgsl?raw';
import W_pbr_shared_perturb_normal_arb from '../pipeline-assets/pbr/shared/perturb-normal-arb.wgsl?raw';
import W_pbr_shared_physical_setup_clearcoat from '../pipeline-assets/pbr/shared/physical-setup-clearcoat.wgsl?raw';
import W_pbr_shared_physical_setup_standard from '../pipeline-assets/pbr/shared/physical-setup-standard.wgsl?raw';
import W_pbr_shared_point_shadow_binding from '../pipeline-assets/pbr/shared/point-shadow-binding.wgsl?raw';
import W_pbr_shared_precomp_physical from '../pipeline-assets/pbr/shared/precomp-physical.wgsl?raw';
import W_pbr_shared_primary_check from '../pipeline-assets/pbr/shared/primary-check.wgsl?raw';
import W_pbr_shared_pvt_expr from '../pipeline-assets/pbr/shared/pvt-expr.wgsl?raw';
import W_pbr_shared_rect_call from '../pipeline-assets/pbr/shared/rect-call.wgsl?raw';
import W_pbr_shared_reflection_probe_array from '../pipeline-assets/pbr/shared/reflection-probe-array.wgsl?raw';
import W_pbr_shared_reflection_probe_array_disabled from '../pipeline-assets/pbr/shared/reflection-probe-array-disabled.wgsl?raw';
import W_pbr_shared_rigid_surface_alpha from '../pipeline-assets/pbr/shared/rigid-surface-alpha.wgsl?raw';
import W_pbr_shared_sample from '../pipeline-assets/pbr/shared/sample.wgsl?raw';
import W_pbr_shared_scene_object from '../pipeline-assets/pbr/shared/scene-object.wgsl?raw';
import W_pbr_shared_shadow_caster_project from '../pipeline-assets/pbr/shared/shadow-caster-project.wgsl?raw';
import W_pbr_shared_shadow_dir_point_compare from '../pipeline-assets/pbr/shared/shadow-dir-point-compare.wgsl?raw';
import W_pbr_shared_shadow_tile_clear from '../pipeline-assets/pbr/shared/shadow-tile-clear.wgsl?raw';
import W_pbr_shared_skin_bind_fallback_depth_instance_page from '../pipeline-assets/pbr/shared/skin-bind-fallback-depth-instance-page.wgsl?raw';
import W_pbr_shared_skin_bind_fb_depth_load_bone from '../pipeline-assets/pbr/shared/skin-bind-fb-depth-load-bone.wgsl?raw';
import W_pbr_shared_skin_binding from '../pipeline-assets/pbr/shared/skin-binding.wgsl?raw';
import W_pbr_shared_skin_in from '../pipeline-assets/pbr/shared/skin-in.wgsl?raw';
import W_pbr_shared_skin_inputs from '../pipeline-assets/pbr/shared/skin-inputs.wgsl?raw';
import W_pbr_shared_skin_mat from '../pipeline-assets/pbr/shared/skin-mat.wgsl?raw';
import W_pbr_shared_skin_matrix from '../pipeline-assets/pbr/shared/skin-matrix.wgsl?raw';
import W_pbr_shared_skinned from '../pipeline-assets/pbr/shared/skinned.wgsl?raw';
import W_pbr_shared_skybox from '../pipeline-assets/pbr/shared/skybox.wgsl?raw';
import W_pbr_shared_solar from '../pipeline-assets/pbr/shared/solar.wgsl?raw';
import W_pbr_shared_solar_mod_block from '../pipeline-assets/pbr/shared/solar-mod-block.wgsl?raw';
import W_pbr_shared_source_extent_block from '../pipeline-assets/pbr/shared/source-extent-block.wgsl?raw';
import W_pbr_shared_spot_call from '../pipeline-assets/pbr/shared/spot-call.wgsl?raw';
import W_pbr_shared_ssr_linear_depth from '../pipeline-assets/pbr/shared/ssr-linear-depth.wgsl?raw';
import W_pbr_shared_standard_material_uniform from '../pipeline-assets/pbr/shared/standard-material-uniform.wgsl?raw';
import W_pbr_shared_standard_view_uniform from '../pipeline-assets/pbr/shared/standard-view-uniform.wgsl?raw';
import W_pbr_shared_tangent_block_vs_out from '../pipeline-assets/pbr/shared/tangent-block-vs-out.wgsl?raw';
import W_pbr_shared_tangent_block_with_vertex_color from '../pipeline-assets/pbr/shared/tangent-block-with-vertex-color.wgsl?raw';
import W_pbr_shared_tangent_block_without_vertex_color from '../pipeline-assets/pbr/shared/tangent-block-without-vertex-color.wgsl?raw';
import W_pbr_shared_unbiased_shadow_alpha_occlusion from '../pipeline-assets/pbr/shared/unbiased-shadow-alpha-occlusion.wgsl?raw';
import W_pbr_shared_view_fields from '../pipeline-assets/pbr/shared/view-fields.wgsl?raw';
import W_pbr_shared_vs_shadow_fallback_depth_uniform from '../pipeline-assets/pbr/shared/vs-shadow-fallback-depth-uniform.wgsl?raw';
import W_pbr_shared_vs_shadow_fs_shadow from '../pipeline-assets/pbr/shared/vs-shadow-fs-shadow.wgsl?raw';
import W_pbr_shared_vs_shadow_fs_shadow_masked from '../pipeline-assets/pbr/shared/vs-shadow-fs-shadow-masked.wgsl?raw';
import W_pbr_shared_vs_shadow_shadow_view_uniform from '../pipeline-assets/pbr/shared/vs-shadow-shadow-view-uniform.wgsl?raw';
import W_pbr_shared_world_pos from '../pipeline-assets/pbr/shared/world-pos.wgsl?raw';
import { forwardBrdfTemplate, forwardViewTemplate } from './templates.js';

export const PBR_SHARED_WGSL_ASSETS = {
  'pbr/shared/bindings-body': W_pbr_shared_bindings_body,
  'pbr/shared/brdf-anisotropy': W_pbr_shared_brdf_anisotropy,
  'pbr/shared/brdf-base': W_pbr_shared_brdf_base,
  'pbr/shared/brdf-direct-coat': W_pbr_shared_brdf_direct_coat,
  'pbr/shared/brdf-direct-sheen': W_pbr_shared_brdf_direct_sheen,
  'pbr/shared/brdf-extended': W_pbr_shared_brdf_extended,
  'pbr/shared/brdf-sheen': W_pbr_shared_brdf_sheen,
  'pbr/shared/brdf-sheen-lighting': W_pbr_shared_brdf_sheen_lighting,
  'pbr/shared/build-kernel-unbiased-shadow-cull': W_pbr_shared_build_kernel_unbiased_shadow_cull,
  'pbr/shared/channel-filter': W_pbr_shared_channel_filter,
  'pbr/shared/cloud-shadow': forwardViewTemplate(W_pbr_shared_cloud_shadow),
  'pbr/shared/cluster-lookup': W_pbr_shared_cluster_lookup,
  'pbr/shared/contact-block': W_pbr_shared_contact_block,
  'pbr/shared/contact-shadow-mask': W_pbr_shared_contact_shadow_mask,
  'pbr/shared/contact-shadow-route-a': W_pbr_shared_contact_shadow_route_a,
  'pbr/shared/contact-shadow-route-b': W_pbr_shared_contact_shadow_route_b,
  'pbr/shared/decay-block': W_pbr_shared_decay_block,
  'pbr/shared/deform-block': W_pbr_shared_deform_block,
  'pbr/shared/depth-material-alpha': W_pbr_shared_depth_material_alpha,
  'pbr/shared/dir-shadow-setup': forwardViewTemplate(W_pbr_shared_dir_shadow_setup),
  'pbr/shared/direct-output-encode': forwardViewTemplate(W_pbr_shared_direct_output_encode),
  'pbr/shared/direct-radiance': W_pbr_shared_direct_radiance,
  'pbr/shared/dist': W_pbr_shared_dist,
  'pbr/shared/eval-view-light-probes': W_pbr_shared_eval_view_light_probes,
  'pbr/shared/forward-directional': W_pbr_shared_forward_directional,
  'pbr/shared/forward-local': W_pbr_shared_forward_local,
  'pbr/shared/forward-sun-shadow-eval': W_pbr_shared_forward_sun_shadow_eval,
  'pbr/shared/fullscreen-output': W_pbr_shared_fullscreen_output,
  'pbr/shared/fullscreen-vertex': W_pbr_shared_fullscreen_vertex,
  'pbr/shared/fx-tpl-0': W_pbr_shared_fx_tpl_0,
  'pbr/shared/hdr-guard-d-ggx': forwardBrdfTemplate(W_pbr_shared_hdr_guard_d_ggx),
  'pbr/shared/hdr-guard-sanitize-hdr': W_pbr_shared_hdr_guard_sanitize_hdr,
  'pbr/shared/ibl-energy-comp': forwardBrdfTemplate(W_pbr_shared_ibl_energy_comp),
  'pbr/shared/is-shadow': W_pbr_shared_is_shadow,
  'pbr/shared/legacy-contact-build-kernel-dir-shadow-branch': forwardViewTemplate(
    W_pbr_shared_legacy_contact_build_kernel_dir_shadow_branch,
  ),
  'pbr/shared/legacy-contact-world-pos': W_pbr_shared_legacy_contact_world_pos,
  'pbr/shared/light-function-fallback': W_pbr_shared_light_function_fallback,
  'pbr/shared/light-walk-open': W_pbr_shared_light_walk_open,
  'pbr/shared/lighting': W_pbr_shared_lighting,
  'pbr/shared/lighting-channels-match': W_pbr_shared_lighting_channels_match,
  'pbr/shared/lighting-compare-sampler': W_pbr_shared_lighting_compare_sampler,
  'pbr/shared/mat-struct': W_pbr_shared_mat_struct,
  'pbr/shared/material-clip-helper': W_pbr_shared_material_clip_helper,
  'pbr/shared/mirror-origin-block': W_pbr_shared_mirror_origin_block,
  'pbr/shared/perturb-normal-arb': W_pbr_shared_perturb_normal_arb,
  'pbr/shared/physical-setup-clearcoat': W_pbr_shared_physical_setup_clearcoat,
  'pbr/shared/physical-setup-standard': W_pbr_shared_physical_setup_standard,
  'pbr/shared/point-shadow-binding': W_pbr_shared_point_shadow_binding,
  'pbr/shared/precomp-physical': W_pbr_shared_precomp_physical,
  'pbr/shared/primary-check': W_pbr_shared_primary_check,
  'pbr/shared/pvt-expr': W_pbr_shared_pvt_expr,
  'pbr/shared/rect-call': W_pbr_shared_rect_call,
  'pbr/shared/reflection-probe-array': W_pbr_shared_reflection_probe_array,
  'pbr/shared/reflection-probe-array-disabled': W_pbr_shared_reflection_probe_array_disabled,
  'pbr/shared/rigid-surface-alpha': W_pbr_shared_rigid_surface_alpha,
  'pbr/shared/sample': W_pbr_shared_sample,
  'pbr/shared/scene-object': W_pbr_shared_scene_object,
  'pbr/shared/shadow-caster-project': W_pbr_shared_shadow_caster_project,
  'pbr/shared/shadow-dir-point-compare': W_pbr_shared_shadow_dir_point_compare,
  'pbr/shared/shadow-tile-clear': W_pbr_shared_shadow_tile_clear,
  'pbr/shared/skin-bind-fallback-depth-instance-page':
    W_pbr_shared_skin_bind_fallback_depth_instance_page,
  'pbr/shared/skin-bind-fb-depth-load-bone': W_pbr_shared_skin_bind_fb_depth_load_bone,
  'pbr/shared/skin-binding': W_pbr_shared_skin_binding,
  'pbr/shared/skin-in': W_pbr_shared_skin_in,
  'pbr/shared/skin-inputs': W_pbr_shared_skin_inputs,
  'pbr/shared/skin-mat': W_pbr_shared_skin_mat,
  'pbr/shared/skin-matrix': W_pbr_shared_skin_matrix,
  'pbr/shared/skinned': W_pbr_shared_skinned,
  'pbr/shared/skybox': W_pbr_shared_skybox,
  'pbr/shared/solar': W_pbr_shared_solar,
  'pbr/shared/solar-mod-block': W_pbr_shared_solar_mod_block,
  'pbr/shared/source-extent-block': W_pbr_shared_source_extent_block,
  'pbr/shared/spot-call': W_pbr_shared_spot_call,
  'pbr/shared/ssr-linear-depth': W_pbr_shared_ssr_linear_depth,
  'pbr/shared/standard-material-uniform': W_pbr_shared_standard_material_uniform,
  'pbr/shared/standard-view-uniform': W_pbr_shared_standard_view_uniform,
  'pbr/shared/tangent-block-vs-out': W_pbr_shared_tangent_block_vs_out,
  'pbr/shared/tangent-block-with-vertex-color': W_pbr_shared_tangent_block_with_vertex_color,
  'pbr/shared/tangent-block-without-vertex-color': W_pbr_shared_tangent_block_without_vertex_color,
  'pbr/shared/unbiased-shadow-alpha-occlusion': W_pbr_shared_unbiased_shadow_alpha_occlusion,
  'pbr/shared/view-fields': W_pbr_shared_view_fields,
  'pbr/shared/vs-shadow-fallback-depth-uniform': W_pbr_shared_vs_shadow_fallback_depth_uniform,
  'pbr/shared/vs-shadow-fs-shadow': W_pbr_shared_vs_shadow_fs_shadow,
  'pbr/shared/vs-shadow-fs-shadow-masked': W_pbr_shared_vs_shadow_fs_shadow_masked,
  'pbr/shared/vs-shadow-shadow-view-uniform': W_pbr_shared_vs_shadow_shadow_view_uniform,
  'pbr/shared/world-pos': W_pbr_shared_world_pos,
} as const;
