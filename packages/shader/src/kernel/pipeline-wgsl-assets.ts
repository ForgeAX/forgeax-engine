import W_ao_gtao_depth_dims_gtao_multi_bounce from './pipeline-assets/ao/gtao/depth-dims-gtao-multi-bounce.wgsl?raw';
import W_ao_gtao_depth_dims_load_depth_px from './pipeline-assets/ao/gtao/depth-dims-load-depth-px.wgsl?raw';
import W_ao_gtao_final_return from './pipeline-assets/ao/gtao/final-return.wgsl?raw';
import W_ao_gtao_fullscreen_vs from './pipeline-assets/ao/gtao/fullscreen-vs.wgsl?raw';
import W_ao_gtao_history_binding_decl from './pipeline-assets/ao/gtao/history-binding-decl.wgsl?raw';
import W_ao_hdrp_fs_ssao_full_depth from './pipeline-assets/ao/hdrp/fs-ssao-full-depth.wgsl?raw';
import W_ao_hdrp_fs_ssao_scaled_depth from './pipeline-assets/ao/hdrp/fs-ssao-scaled-depth.wgsl?raw';
import W_ao_hdrp_fs_ssao_upsample from './pipeline-assets/ao/hdrp/fs-ssao-upsample.wgsl?raw';
import W_atmosphere_analytic_fog_1_x from './pipeline-assets/atmosphere/analytic-fog/1-x.wgsl?raw';
import W_atmosphere_analytic_fog_msaa from './pipeline-assets/atmosphere/analytic-fog/msaa.wgsl?raw';
import W_atmosphere_analytic_fog_reverse_z_linear_depth from './pipeline-assets/atmosphere/analytic-fog/reverse-z-linear-depth.wgsl?raw';
import W_atmosphere_analytic_fog_view_and_math from './pipeline-assets/atmosphere/analytic-fog/view-and-math.wgsl?raw';
import W_atmosphere_sky_impl from './pipeline-assets/atmosphere/sky/impl.wgsl?raw';
import W_core_aerial from './pipeline-assets/core/aerial.wgsl?raw';
import W_core_clearcoat from './pipeline-assets/core/clearcoat.wgsl?raw';
import W_core_contact_vis_build_uniform_pbr_forward_screen_setup from './pipeline-assets/core/contact-vis-build-uniform-pbr-forward-screen-setup.wgsl?raw';
import W_core_contact_vis_world_pos from './pipeline-assets/core/contact-vis-world-pos.wgsl?raw';
import W_core_discard_tail from './pipeline-assets/core/discard-tail.wgsl?raw';
import W_core_forward_face_normal from './pipeline-assets/core/forward-face-normal.wgsl?raw';
import W_core_forward_material_output from './pipeline-assets/core/forward-material-output.wgsl?raw';
import W_core_forward_screen_mode_build_standard_pbr_forward_scree from './pipeline-assets/core/forward-screen-mode-build-standard-pbr-forward-scree.wgsl?raw';
import W_core_forward_screen_mode_world_pos from './pipeline-assets/core/forward-screen-mode-world-pos.wgsl?raw';
import W_core_forward_smooth_normal from './pipeline-assets/core/forward-smooth-normal.wgsl?raw';
import W_core_forward_surface_normal from './pipeline-assets/core/forward-surface-normal.wgsl?raw';
import W_core_is_no_blending from './pipeline-assets/core/is-no-blending.wgsl?raw';
import W_core_lit_pack_subsurface from './pipeline-assets/core/lit-pack-subsurface.wgsl?raw';
import W_core_lit_pack_transmission from './pipeline-assets/core/lit-pack-transmission.wgsl?raw';
import W_core_ltc_eval from './pipeline-assets/core/ltc-eval.wgsl?raw';
import W_core_normal_perturb_block from './pipeline-assets/core/normal-perturb-block.wgsl?raw';
import W_core_occ_sample from './pipeline-assets/core/occ-sample.wgsl?raw';
import W_core_opaque_fog_expr from './pipeline-assets/core/opaque-fog-expr.wgsl?raw';
import W_core_pack from './pipeline-assets/core/pack.wgsl?raw';
import W_core_passes_4_bgl_depth from './pipeline-assets/core/passes/4-bgl-depth.wgsl?raw';
import W_core_passes_4_bgl_normal from './pipeline-assets/core/passes/4-bgl-normal.wgsl?raw';
import W_core_passes_4_bgl_scene_data_temporal from './pipeline-assets/core/passes/4-bgl-scene-data-temporal.wgsl?raw';
import W_core_passes_4_bgl_scene_data_temporal_scene4_bgl from './pipeline-assets/core/passes/4-bgl-scene-data-temporal-scene4-bgl.wgsl?raw';
import W_core_passes_4_bgl_unlit_primitive from './pipeline-assets/core/passes/4-bgl-unlit-primitive.wgsl?raw';
import W_core_passes_apply_custom_group1 from './pipeline-assets/core/passes/apply-custom-group1.wgsl?raw';
import W_core_passes_bindings from './pipeline-assets/core/passes/bindings.wgsl?raw';
import W_core_passes_bloom_blur_h from './pipeline-assets/core/passes/bloom-blur-h.wgsl?raw';
import W_core_passes_bloom_blur_v from './pipeline-assets/core/passes/bloom-blur-v.wgsl?raw';
import W_core_passes_bloom_extract_h from './pipeline-assets/core/passes/bloom-extract-h.wgsl?raw';
import W_core_passes_build_standard_vertex from './pipeline-assets/core/passes/build-standard-vertex.wgsl?raw';
import W_core_passes_bump_n from './pipeline-assets/core/passes/bump-n.wgsl?raw';
import W_core_passes_deferred_surface_inputs from './pipeline-assets/core/passes/deferred-surface-inputs.wgsl?raw';
import W_core_passes_depth_copy from './pipeline-assets/core/passes/depth-copy.wgsl?raw';
import W_core_passes_depth_resolve_msaa from './pipeline-assets/core/passes/depth-resolve-msaa.wgsl?raw';
import W_core_passes_depth_resolve_msaa_surface from './pipeline-assets/core/passes/depth-resolve-msaa-surface.wgsl?raw';
import W_core_passes_env_background from './pipeline-assets/core/passes/env-background.wgsl?raw';
import W_core_passes_env_background_cube from './pipeline-assets/core/passes/env-background-cube.wgsl?raw';
import W_core_passes_ext_opaque_fog_expr from './pipeline-assets/core/passes/ext-opaque-fog-expr.wgsl?raw';
import W_core_passes_forward_extras_bindings from './pipeline-assets/core/passes/forward-extras-bindings.wgsl?raw';
import W_core_passes_fs_block_build_kernel4_bgl_custom_shadow from './pipeline-assets/core/passes/fs-block-build-kernel4-bgl-custom-shadow.wgsl?raw';
import W_core_passes_fs_block_fs_shadow from './pipeline-assets/core/passes/fs-block-fs-shadow.wgsl?raw';
import W_core_passes_g_buffer_out from './pipeline-assets/core/passes/g-buffer-out.wgsl?raw';
import W_core_passes_hzb_reduce from './pipeline-assets/core/passes/hzb-reduce.wgsl?raw';
import W_core_passes_hzb_seed from './pipeline-assets/core/passes/hzb-seed.wgsl?raw';
import W_core_passes_hzb_seed_msaa from './pipeline-assets/core/passes/hzb-seed-msaa.wgsl?raw';
import W_core_passes_inline_ssr_helper from './pipeline-assets/core/passes/inline-ssr-helper.wgsl?raw';
import W_core_passes_interp from './pipeline-assets/core/passes/interp.wgsl?raw';
import W_core_passes_lod_coverage from './pipeline-assets/core/passes/lod-coverage.wgsl?raw';
import W_core_passes_out_struct_build_deferred_gbuffer_outputs from './pipeline-assets/core/passes/out-struct-build-deferred-gbuffer-outputs.wgsl?raw';
import W_core_passes_out_struct_deferred_g_buffer_out from './pipeline-assets/core/passes/out-struct-deferred-g-buffer-out.wgsl?raw';
import W_core_passes_point_shadow_stub from './pipeline-assets/core/passes/point-shadow-stub.wgsl?raw';
import W_core_passes_present_blit from './pipeline-assets/core/passes/present-blit.wgsl?raw';
import W_core_passes_shadow_tile_extract from './pipeline-assets/core/passes/shadow-tile-extract.wgsl?raw';
import W_core_passes_skin_binding_fallback_instance_page from './pipeline-assets/core/passes/skin-binding-fallback-instance-page.wgsl?raw';
import W_core_passes_skin_binding_fb_load_bone from './pipeline-assets/core/passes/skin-binding-fb-load-bone.wgsl?raw';
import W_core_passes_skin_inputs from './pipeline-assets/core/passes/skin-inputs.wgsl?raw';
import W_core_passes_ssao_cos_sin_turns from './pipeline-assets/core/passes/ssao-cos-sin-turns.wgsl?raw';
import W_core_passes_ssao_full_depth from './pipeline-assets/core/passes/ssao-full-depth.wgsl?raw';
import W_core_passes_ssr_history_copy from './pipeline-assets/core/passes/ssr-history-copy.wgsl?raw';
import W_core_passes_std_normal from './pipeline-assets/core/passes/std-normal.wgsl?raw';
import W_core_passes_std_normal_block from './pipeline-assets/core/passes/std-normal-block.wgsl?raw';
import W_core_passes_temp_field from './pipeline-assets/core/passes/temp-field.wgsl?raw';
import W_core_passes_temporal_cfg from './pipeline-assets/core/passes/temporal-cfg.wgsl?raw';
import W_core_passes_temporal_group3_structs from './pipeline-assets/core/passes/temporal-group3-structs.wgsl?raw';
import W_core_passes_ui_layer_overlay from './pipeline-assets/core/passes/ui-layer-overlay.wgsl?raw';
import W_core_passes_ui_overlay from './pipeline-assets/core/passes/ui-overlay.wgsl?raw';
import W_core_passes_ui_overlay_straight from './pipeline-assets/core/passes/ui-overlay-straight.wgsl?raw';
import W_core_passes_uniform_clip_planes from './pipeline-assets/core/passes/uniform-clip-planes.wgsl?raw';
import W_core_passes_uniform_direct from './pipeline-assets/core/passes/uniform-direct.wgsl?raw';
import W_core_passes_uniform_directional from './pipeline-assets/core/passes/uniform-directional.wgsl?raw';
import W_core_passes_uniform_extra_directionals from './pipeline-assets/core/passes/uniform-extra-directionals.wgsl?raw';
import W_core_passes_uniform_local from './pipeline-assets/core/passes/uniform-local.wgsl?raw';
import W_core_passes_uniform_physical_indirect from './pipeline-assets/core/passes/uniform-physical-indirect.wgsl?raw';
import W_core_passes_uniform_physical_iridescence from './pipeline-assets/core/passes/uniform-physical-iridescence.wgsl?raw';
import W_core_passes_uniform_physical_normal from './pipeline-assets/core/passes/uniform-physical-normal.wgsl?raw';
import W_core_passes_uniform_physical_parameters from './pipeline-assets/core/passes/uniform-physical-parameters.wgsl?raw';
import W_core_planar_eval from './pipeline-assets/core/planar-eval.wgsl?raw';
import W_core_planar_refl_world_pos from './pipeline-assets/core/planar-refl-world-pos.wgsl?raw';
import W_core_pre_brdf_decal from './pipeline-assets/core/pre-brdf-decal.wgsl?raw';
import W_core_screen_ao_build_uniform_pbr_forward_screen_setup from './pipeline-assets/core/screen-ao-build-uniform-pbr-forward-screen-setup.wgsl?raw';
import W_core_screen_ao_stmt_forward_extras from './pipeline-assets/core/screen-ao-stmt-forward-extras.wgsl?raw';
import W_core_screen_ao_stmt_subsurface from './pipeline-assets/core/screen-ao-stmt-subsurface.wgsl?raw';
import W_core_screen_ao_stmt_trace from './pipeline-assets/core/screen-ao-stmt-trace.wgsl?raw';
import W_core_screen_ao_world_pos from './pipeline-assets/core/screen-ao-world-pos.wgsl?raw';
import W_core_skin_transform from './pipeline-assets/core/skin-transform.wgsl?raw';
import W_core_ssr_eval from './pipeline-assets/core/ssr-eval.wgsl?raw';
import W_core_standard_pbr_fragment_alpha from './pipeline-assets/core/standard-pbr-fragment-alpha.wgsl?raw';
import W_core_std_normal from './pipeline-assets/core/std-normal.wgsl?raw';
import W_core_temporal_rigid_vs_extra from './pipeline-assets/core/temporal-rigid-vs-extra.wgsl?raw';
import W_core_texture_sampling_block from './pipeline-assets/core/texture-sampling-block.wgsl?raw';
import W_core_uniform_material_base from './pipeline-assets/core/uniform-material-base.wgsl?raw';
import W_core_uniform_material_output from './pipeline-assets/core/uniform-material-output.wgsl?raw';
import W_core_unlit_out from './pipeline-assets/core/unlit-out.wgsl?raw';
import W_core_vs_replacement from './pipeline-assets/core/vs-replacement.wgsl?raw';
import W_core_vs_target from './pipeline-assets/core/vs-target.wgsl?raw';
import W_core_vs_wgsl from './pipeline-assets/core/vs-wgsl.wgsl?raw';
import W_core_world_pos from './pipeline-assets/core/world-pos.wgsl?raw';
import W_culling_depth_pyramid_fragment from './pipeline-assets/culling/depth-pyramid/fragment.wgsl?raw';
import W_culling_depth_pyramid_ndc_vertex from './pipeline-assets/culling/depth-pyramid/ndc-vertex.wgsl?raw';
import W_culling_depth_pyramid_next_level_ndc from './pipeline-assets/culling/depth-pyramid/next-level-ndc.wgsl?raw';
import W_culling_depth_pyramid_seed_msaa_binding3 from './pipeline-assets/culling/depth-pyramid/seed-msaa-binding3.wgsl?raw';
import W_culling_occlusion_compute_build_occlusion_first_test_main from './pipeline-assets/culling/occlusion/compute-build-occlusion-first-test-main.wgsl?raw';
import W_culling_occlusion_compute_mode_retest from './pipeline-assets/culling/occlusion/compute-mode-retest.wgsl?raw';
import W_culling_occlusion_draw from './pipeline-assets/culling/occlusion/draw.wgsl?raw';
import W_culling_occlusion_draw_args from './pipeline-assets/culling/occlusion/draw-args.wgsl?raw';
import W_culling_occlusion_statistics from './pipeline-assets/culling/occlusion/statistics.wgsl?raw';
import W_culling_occlusion_visible from './pipeline-assets/culling/occlusion/visible.wgsl?raw';
import W_lighting_baked_field_baked_view_struct from './pipeline-assets/lighting/baked-field/baked-view-struct.wgsl?raw';
import W_lighting_baked_field_build_normal_decl from './pipeline-assets/lighting/baked-field/build-normal-decl.wgsl?raw';
import W_lighting_baked_field_decode_normal from './pipeline-assets/lighting/baked-field/decode-normal.wgsl?raw';
import W_lighting_baked_field_decode_source_normal from './pipeline-assets/lighting/baked-field/decode-source-normal.wgsl?raw';
import W_lighting_baked_field_decode_surface from './pipeline-assets/lighting/baked-field/decode-surface.wgsl?raw';
import W_lighting_baked_field_gbuf_bindings from './pipeline-assets/lighting/baked-field/gbuf-bindings.wgsl?raw';
import W_lighting_baked_field_gbuf_bindings_packed from './pipeline-assets/lighting/baked-field/gbuf-bindings-packed.wgsl?raw';
import W_lighting_baked_field_sampler from './pipeline-assets/lighting/baked-field/sampler.wgsl?raw';
import W_lighting_deferred_capsule_shadow_call from './pipeline-assets/lighting/deferred/capsule-shadow-call.wgsl?raw';
import W_lighting_deferred_direct_dfg from './pipeline-assets/lighting/deferred/direct-dfg.wgsl?raw';
import W_lighting_deferred_directional_csm from './pipeline-assets/lighting/deferred/directional-csm.wgsl?raw';
import W_lighting_deferred_directional_vsm from './pipeline-assets/lighting/deferred/directional-vsm.wgsl?raw';
import W_lighting_deferred_final_return_build_deferred_output_signature from './pipeline-assets/lighting/deferred/final-return-build-deferred-output-signature.wgsl?raw';
import W_lighting_deferred_final_return_deferred_lighting from './pipeline-assets/lighting/deferred/final-return-deferred-lighting.wgsl?raw';
import W_lighting_deferred_final_return_subsurface from './pipeline-assets/lighting/deferred/final-return-subsurface.wgsl?raw';
import W_lighting_deferred_final_return_world_pos from './pipeline-assets/lighting/deferred/final-return-world-pos.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_refl_out from './pipeline-assets/lighting/deferred/out-struct-deferred-lighting-refl-out.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_refl_sss_out from './pipeline-assets/lighting/deferred/out-struct-deferred-lighting-refl-sss-out.wgsl?raw';
import W_lighting_deferred_out_struct_deferred_lighting_sss_out from './pipeline-assets/lighting/deferred/out-struct-deferred-lighting-sss-out.wgsl?raw';
import W_lighting_deferred_point_shadow_binding from './pipeline-assets/lighting/deferred/point-shadow-binding.wgsl?raw';
import W_lighting_deferred_visible_surface_expr from './pipeline-assets/lighting/deferred/visible-surface-expr.wgsl?raw';
import W_lighting_deferred_world_pos from './pipeline-assets/lighting/deferred/world-pos.wgsl?raw';
import W_lighting_ltc_planar_cascade_layer from './pipeline-assets/lighting/ltc-planar/cascade-layer.wgsl?raw';
import W_lighting_ltc_planar_cascade_receiver from './pipeline-assets/lighting/ltc-planar/cascade-receiver.wgsl?raw';
import W_lighting_ltc_planar_cascaded_directional from './pipeline-assets/lighting/ltc-planar/cascaded-directional.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_body_compare_texture_sample_compare_level from './pipeline-assets/lighting/ltc-planar/dir-sample-body-compare-texture-sample-compare-level.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_body_lighting_channels_match from './pipeline-assets/lighting/ltc-planar/dir-sample-body-lighting-channels-match.wgsl?raw';
import W_lighting_ltc_planar_dir_sample_compare from './pipeline-assets/lighting/ltc-planar/dir-sample-compare.wgsl?raw';
import W_lighting_ltc_planar_fb_calc_receiver_plane_gradient from './pipeline-assets/lighting/ltc-planar/fb-calc-receiver-plane-gradient.wgsl?raw';
import W_lighting_ltc_planar_fb_cascade_multi from './pipeline-assets/lighting/ltc-planar/fb-cascade-multi.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_cascade from './pipeline-assets/lighting/ltc-planar/fb-dir-cascade.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_filter from './pipeline-assets/lighting/ltc-planar/fb-dir-filter.wgsl?raw';
import W_lighting_ltc_planar_fb_dir_pcss from './pipeline-assets/lighting/ltc-planar/fb-dir-pcss.wgsl?raw';
import W_lighting_ltc_planar_ltc_core from './pipeline-assets/lighting/ltc-planar/ltc-core.wgsl?raw';
import W_lighting_ltc_planar_lumen_translucency_gi from './pipeline-assets/lighting/ltc-planar/lumen-translucency-gi.wgsl?raw';
import W_lighting_ltc_planar_lumen_translucency_gi_disabled from './pipeline-assets/lighting/ltc-planar/lumen-translucency-gi-disabled.wgsl?raw';
import W_lighting_ltc_planar_lumen_translucency_rc_refl from './pipeline-assets/lighting/ltc-planar/lumen-translucency-rc-refl.wgsl?raw';
import W_lighting_ltc_planar_mobile_pcf3 from './pipeline-assets/lighting/ltc-planar/mobile-pcf3.wgsl?raw';
import W_lighting_ltc_planar_point_shadow_sample_point_shadow_pcf from './pipeline-assets/lighting/ltc-planar/point-shadow-sample-point-shadow-pcf.wgsl?raw';
import W_lighting_ltc_planar_point_shadow_sample_shadow_cube_vogel from './pipeline-assets/lighting/ltc-planar/point-shadow-sample-shadow-cube-vogel.wgsl?raw';
import W_lighting_ltc_planar_pvt_expr from './pipeline-assets/lighting/ltc-planar/pvt-expr.wgsl?raw';
import W_lighting_ltc_planar_raw_csm_helpers from './pipeline-assets/lighting/ltc-planar/raw-csm-helpers.wgsl?raw';
import W_lighting_ltc_planar_receiver_plane_gradient from './pipeline-assets/lighting/ltc-planar/receiver-plane-gradient.wgsl?raw';
import W_lighting_ltc_planar_reverse_z_linear_depth from './pipeline-assets/lighting/ltc-planar/reverse-z-linear-depth.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_eval_rect_area_ltc_diffuse from './pipeline-assets/lighting/ltc-planar/sample-helper-eval-rect-area-ltc-diffuse.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_ltc from './pipeline-assets/lighting/ltc-planar/sample-helper-ltc.wgsl?raw';
import W_lighting_ltc_planar_sample_helper_sample_ltc_lut_2d from './pipeline-assets/lighting/ltc-planar/sample-helper-sample-ltc-lut-2d.wgsl?raw';
import W_lighting_ltc_planar_sample_material_biased from './pipeline-assets/lighting/ltc-planar/sample-material-biased.wgsl?raw';
import W_lighting_ltc_planar_shadow_manual_compare_2_d_array from './pipeline-assets/lighting/ltc-planar/shadow-manual-compare-2-d-array.wgsl?raw';
import W_lumen_common_fullscreen_vs from './pipeline-assets/lumen/common/fullscreen-vs.wgsl?raw';
import W_lumen_common_rc_sampling from './pipeline-assets/lumen/common/rc-sampling.wgsl?raw';
import W_lumen_common_rt_helpers from './pipeline-assets/lumen/common/rt-helpers.wgsl?raw';
import W_lumen_common_shared_common from './pipeline-assets/lumen/common/shared-common.wgsl?raw';
import W_lumen_common_world_light_grid_inject from './pipeline-assets/lumen/common/world-light-grid-inject.wgsl?raw';
import W_lumen_radiance_cache_alloc_hist from './pipeline-assets/lumen/radiance-cache/alloc-hist.wgsl?raw';
import W_lumen_radiance_cache_clear from './pipeline-assets/lumen/radiance-cache/clear.wgsl?raw';
import W_lumen_radiance_cache_enqueue_traces from './pipeline-assets/lumen/radiance-cache/enqueue-traces.wgsl?raw';
import W_lumen_radiance_cache_filter from './pipeline-assets/lumen/radiance-cache/filter.wgsl?raw';
import W_lumen_radiance_cache_finalize from './pipeline-assets/lumen/radiance-cache/finalize.wgsl?raw';
import W_lumen_radiance_cache_mark_used from './pipeline-assets/lumen/radiance-cache/mark-used.wgsl?raw';
import W_lumen_radiance_cache_probe_offset from './pipeline-assets/lumen/radiance-cache/probe-offset.wgsl?raw';
import W_lumen_radiance_cache_select_bucket from './pipeline-assets/lumen/radiance-cache/select-bucket.wgsl?raw';
import W_lumen_radiance_cache_setup_indirect from './pipeline-assets/lumen/radiance-cache/setup-indirect.wgsl?raw';
import W_lumen_radiance_cache_trace from './pipeline-assets/lumen/radiance-cache/trace.wgsl?raw';
import W_lumen_radiance_cache_update_used from './pipeline-assets/lumen/radiance-cache/update-used.wgsl?raw';
import W_lumen_screen_probe_adaptive_spawn from './pipeline-assets/lumen/screen-probe/adaptive-spawn.wgsl?raw';
import W_lumen_screen_probe_composite_oct from './pipeline-assets/lumen/screen-probe/composite-oct.wgsl?raw';
import W_lumen_screen_probe_composite_v2 from './pipeline-assets/lumen/screen-probe/composite-v2.wgsl?raw';
import W_lumen_screen_probe_deferred_gbuf_unpack from './pipeline-assets/lumen/screen-probe/deferred-gbuf-unpack.wgsl?raw';
import W_lumen_screen_probe_filter_oct from './pipeline-assets/lumen/screen-probe/filter-oct.wgsl?raw';
import W_lumen_screen_probe_gather from './pipeline-assets/lumen/screen-probe/gather.wgsl?raw';
import W_lumen_screen_probe_ggx_vndf from './pipeline-assets/lumen/screen-probe/ggx-vndf.wgsl?raw';
import W_lumen_screen_probe_gi_resolve from './pipeline-assets/lumen/screen-probe/gi-resolve.wgsl?raw';
import W_lumen_screen_probe_hzb_build from './pipeline-assets/lumen/screen-probe/hzb-build.wgsl?raw';
import W_lumen_screen_probe_oct_mip from './pipeline-assets/lumen/screen-probe/oct-mip.wgsl?raw';
import W_lumen_screen_probe_place_uniform from './pipeline-assets/lumen/screen-probe/place-uniform.wgsl?raw';
import W_lumen_screen_probe_project_sh from './pipeline-assets/lumen/screen-probe/project-sh.wgsl?raw';
import W_lumen_screen_probe_refl_classify_tiles from './pipeline-assets/lumen/screen-probe/refl-classify-tiles.wgsl?raw';
import W_lumen_screen_probe_refl_denoise from './pipeline-assets/lumen/screen-probe/refl-denoise.wgsl?raw';
import W_lumen_screen_probe_refl_resolve from './pipeline-assets/lumen/screen-probe/refl-resolve.wgsl?raw';
import W_lumen_screen_probe_refl_spatial from './pipeline-assets/lumen/screen-probe/refl-spatial.wgsl?raw';
import W_lumen_screen_probe_refl_trace_hwrt from './pipeline-assets/lumen/screen-probe/refl-trace-hwrt.wgsl?raw';
import W_lumen_screen_probe_refl_trace_v2 from './pipeline-assets/lumen/screen-probe/refl-trace-v2.wgsl?raw';
import W_lumen_screen_probe_screen_space_trace from './pipeline-assets/lumen/screen-probe/screen-space-trace.wgsl?raw';
import W_lumen_screen_probe_setup_indirect from './pipeline-assets/lumen/screen-probe/setup-indirect.wgsl?raw';
import W_lumen_screen_probe_short_range_ao from './pipeline-assets/lumen/screen-probe/short-range-ao.wgsl?raw';
import W_lumen_screen_probe_short_range_ao_temporal from './pipeline-assets/lumen/screen-probe/short-range-ao-temporal.wgsl?raw';
import W_lumen_screen_probe_trace_hwrt from './pipeline-assets/lumen/screen-probe/trace-hwrt.wgsl?raw';
import W_lumen_screen_probe_translucency_volume from './pipeline-assets/lumen/screen-probe/translucency-volume.wgsl?raw';
import W_lumen_surface_cache_batch_direct from './pipeline-assets/lumen/surface-cache/batch-direct.wgsl?raw';
import W_lumen_surface_cache_build_light_tiles from './pipeline-assets/lumen/surface-cache/build-light-tiles.wgsl?raw';
import W_lumen_surface_cache_build_priority_hist from './pipeline-assets/lumen/surface-cache/build-priority-hist.wgsl?raw';
import W_lumen_surface_cache_build_update_list from './pipeline-assets/lumen/surface-cache/build-update-list.wgsl?raw';
import W_lumen_surface_cache_clear_update_ctx from './pipeline-assets/lumen/surface-cache/clear-update-ctx.wgsl?raw';
import W_lumen_surface_cache_combine from './pipeline-assets/lumen/surface-cache/combine.wgsl?raw';
import W_lumen_surface_cache_common from './pipeline-assets/lumen/surface-cache/common.wgsl?raw';
import W_lumen_surface_cache_direct_common from './pipeline-assets/lumen/surface-cache/direct-common.wgsl?raw';
import W_lumen_surface_cache_direct_hwrt from './pipeline-assets/lumen/surface-cache/direct-hwrt.wgsl?raw';
import W_lumen_surface_cache_feedback_compact from './pipeline-assets/lumen/surface-cache/feedback-compact.wgsl?raw';
import W_lumen_surface_cache_final_sampling from './pipeline-assets/lumen/surface-cache/final-sampling.wgsl?raw';
import W_lumen_surface_cache_radiosity_filter from './pipeline-assets/lumen/surface-cache/radiosity-filter.wgsl?raw';
import W_lumen_surface_cache_radiosity_integrate from './pipeline-assets/lumen/surface-cache/radiosity-integrate.wgsl?raw';
import W_lumen_surface_cache_radiosity_to_sh from './pipeline-assets/lumen/surface-cache/radiosity-to-sh.wgsl?raw';
import W_lumen_surface_cache_radiosity_trace from './pipeline-assets/lumen/surface-cache/radiosity-trace.wgsl?raw';
import W_lumen_surface_cache_select_bucket from './pipeline-assets/lumen/surface-cache/select-bucket.wgsl?raw';
import W_lumen_surface_cache_shadow_mask_atten from './pipeline-assets/lumen/surface-cache/shadow-mask-atten.wgsl?raw';
import W_lumen_surface_cache_splice_tiles from './pipeline-assets/lumen/surface-cache/splice-tiles.wgsl?raw';
import W_lumen_surface_cache_tile_depth_ranges from './pipeline-assets/lumen/surface-cache/tile-depth-ranges.wgsl?raw';
import W_lumen_translucency_volume_common from './pipeline-assets/lumen/translucency-volume/common.wgsl?raw';
import W_lumen_translucency_volume_integrate from './pipeline-assets/lumen/translucency-volume/integrate.wgsl?raw';
import W_lumen_translucency_volume_mark_rc from './pipeline-assets/lumen/translucency-volume/mark-rc.wgsl?raw';
import W_lumen_translucency_volume_spatial_filter from './pipeline-assets/lumen/translucency-volume/spatial-filter.wgsl?raw';
import W_lumen_translucency_volume_trace_hwrt from './pipeline-assets/lumen/translucency-volume/trace-hwrt.wgsl?raw';
import W_material_decal_deferred_view_struct from './pipeline-assets/material/decal/deferred-view-struct.wgsl?raw';
import W_material_oit_accumulate_helpers from './pipeline-assets/material/oit/accumulate-helpers.wgsl?raw';
import W_material_oit_base_build_oit4_bgl_vertex from './pipeline-assets/material/oit/base-build-oit4-bgl-vertex.wgsl?raw';
import W_material_oit_base_tangent from './pipeline-assets/material/oit/base-tangent.wgsl?raw';
import W_material_oit_dispatch_helper from './pipeline-assets/material/oit/dispatch-helper.wgsl?raw';
import W_material_oit_fs_oit from './pipeline-assets/material/oit/fs-oit.wgsl?raw';
import W_material_oit_ltc_eval from './pipeline-assets/material/oit/ltc-eval.wgsl?raw';
import W_material_oit_lumen_eval_fs_oit from './pipeline-assets/material/oit/lumen-eval-fs-oit.wgsl?raw';
import W_material_oit_lumen_eval_subsurface from './pipeline-assets/material/oit/lumen-eval-subsurface.wgsl?raw';
import W_material_oit_planar_eval from './pipeline-assets/material/oit/planar-eval.wgsl?raw';
import W_material_oit_skin from './pipeline-assets/material/oit/skin.wgsl?raw';
import W_material_oit_uniform_oit_shared_structs from './pipeline-assets/material/oit/uniform-oit-shared-structs.wgsl?raw';
import W_material_standard_actual from './pipeline-assets/material/standard/actual.wgsl?raw';
import W_material_standard_build_compact_vs_out_struct from './pipeline-assets/material/standard/build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_build_forward_indirect_and_finish from './pipeline-assets/material/standard/build-forward-indirect-and-finish.wgsl?raw';
import W_material_standard_build_vs_out_and_uv_unpack from './pipeline-assets/material/standard/build-vs-out-and-uv-unpack.wgsl?raw';
import W_material_standard_clearcoat from './pipeline-assets/material/standard/clearcoat.wgsl?raw';
import W_material_standard_env_lookup_clearcoat from './pipeline-assets/material/standard/env-lookup-clearcoat.wgsl?raw';
import W_material_standard_env_lookup_planar_refl from './pipeline-assets/material/standard/env-lookup-planar-refl.wgsl?raw';
import W_material_standard_eval_compressed_skin_matrix from './pipeline-assets/material/standard/eval-compressed-skin-matrix.wgsl?raw';
import W_material_standard_expected from './pipeline-assets/material/standard/expected.wgsl?raw';
import W_material_standard_extra_uv_input_block from './pipeline-assets/material/standard/extra-uv-input-block.wgsl?raw';
import W_material_standard_extra_uv_inputs from './pipeline-assets/material/standard/extra-uv-inputs.wgsl?raw';
import W_material_standard_extra_uv_struct_build_vs_out_and_uv_unpack from './pipeline-assets/material/standard/extra-uv-struct-build-vs-out-and-uv-unpack.wgsl?raw';
import W_material_standard_extra_uv_struct_standard_material from './pipeline-assets/material/standard/extra-uv-struct-standard-material.wgsl?raw';
import W_material_standard_extra_uvs_build_compact_vs_out_struct from './pipeline-assets/material/standard/extra-uvs-build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_extra_uvs_velocity from './pipeline-assets/material/standard/extra-uvs-velocity.wgsl?raw';
import W_material_standard_finish_hook from './pipeline-assets/material/standard/finish-hook.wgsl?raw';
import W_material_standard_forward_directional from './pipeline-assets/material/standard/forward-directional.wgsl?raw';
import W_material_standard_forward_local from './pipeline-assets/material/standard/forward-local.wgsl?raw';
import W_material_standard_forward_radiance from './pipeline-assets/material/standard/forward-radiance.wgsl?raw';
import W_material_standard_frame_time_expr from './pipeline-assets/material/standard/frame-time-expr.wgsl?raw';
import W_material_standard_fx_tpl_10 from './pipeline-assets/material/standard/fx-tpl-10.wgsl?raw';
import W_material_standard_fx_tpl_11 from './pipeline-assets/material/standard/fx-tpl-11.wgsl?raw';
import W_material_standard_indirect from './pipeline-assets/material/standard/indirect.wgsl?raw';
import W_material_standard_is_filter_transmission from './pipeline-assets/material/standard/is-filter-transmission.wgsl?raw';
import W_material_standard_is_filter_world_pos from './pipeline-assets/material/standard/is-filter-world-pos.wgsl?raw';
import W_material_standard_lit_hdr from './pipeline-assets/material/standard/lit-hdr.wgsl?raw';
import W_material_standard_lobes_base_build_fragment_uv_setup from './pipeline-assets/material/standard/lobes/base-build-fragment-uv-setup.wgsl?raw';
import W_material_standard_lobes_base_eval from './pipeline-assets/material/standard/lobes/base-eval.wgsl?raw';
import W_material_standard_lobes_base_parallax from './pipeline-assets/material/standard/lobes/base-parallax.wgsl?raw';
import W_material_standard_lobes_base_tangent from './pipeline-assets/material/standard/lobes/base-tangent.wgsl?raw';
import W_material_standard_lobes_base_world_pos from './pipeline-assets/material/standard/lobes/base-world-pos.wgsl?raw';
import W_material_standard_lobes_build_per_light_direct_evaluation from './pipeline-assets/material/standard/lobes/build-per-light-direct-evaluation.wgsl?raw';
import W_material_standard_lobes_build_vertex_displacement_block from './pipeline-assets/material/standard/lobes/build-vertex-displacement-block.wgsl?raw';
import W_material_standard_lobes_built from './pipeline-assets/material/standard/lobes/built.wgsl?raw';
import W_material_standard_lobes_bump_block from './pipeline-assets/material/standard/lobes/bump-block.wgsl?raw';
import W_material_standard_lobes_cc_normal_block_clearcoat from './pipeline-assets/material/standard/lobes/cc-normal-block-clearcoat.wgsl?raw';
import W_material_standard_lobes_cc_normal_block_sheen from './pipeline-assets/material/standard/lobes/cc-normal-block-sheen.wgsl?raw';
import W_material_standard_lobes_clearcoat from './pipeline-assets/material/standard/lobes/clearcoat.wgsl?raw';
import W_material_standard_lobes_compact_standard_material_lobes from './pipeline-assets/material/standard/lobes/compact-standard-material-lobes.wgsl?raw';
import W_material_standard_lobes_default_helper from './pipeline-assets/material/standard/lobes/default-helper.wgsl?raw';
import W_material_standard_lobes_extra_bits from './pipeline-assets/material/standard/lobes/extra-bits.wgsl?raw';
import W_material_standard_lobes_far_expr from './pipeline-assets/material/standard/lobes/far-expr.wgsl?raw';
import W_material_standard_lobes_foliage_diffuse_transmission from './pipeline-assets/material/standard/lobes/foliage-diffuse-transmission.wgsl?raw';
import W_material_standard_lobes_gbuffer_temporal_assign from './pipeline-assets/material/standard/lobes/gbuffer-temporal-assign.wgsl?raw';
import W_material_standard_lobes_has_subsurface_anisotropy from './pipeline-assets/material/standard/lobes/has-subsurface-anisotropy.wgsl?raw';
import W_material_standard_lobes_has_subsurface_build_per_light_direct_evaluation from './pipeline-assets/material/standard/lobes/has-subsurface-build-per-light-direct-evaluation.wgsl?raw';
import W_material_standard_lobes_has_subsurface_sheen from './pipeline-assets/material/standard/lobes/has-subsurface-sheen.wgsl?raw';
import W_material_standard_lobes_hlobes from './pipeline-assets/material/standard/lobes/hlobes.wgsl?raw';
import W_material_standard_lobes_ident from './pipeline-assets/material/standard/lobes/ident.wgsl?raw';
import W_material_standard_lobes_pack_rgba8_unorm_u32 from './pipeline-assets/material/standard/lobes/pack-rgba8-unorm-u32.wgsl?raw';
import W_material_standard_lobes_plan from './pipeline-assets/material/standard/lobes/plan.wgsl?raw';
import W_material_standard_lobes_rgba_mode from './pipeline-assets/material/standard/lobes/rgba-mode.wgsl?raw';
import W_material_standard_lobes_sample_expr from './pipeline-assets/material/standard/lobes/sample-expr.wgsl?raw';
import W_material_standard_lobes_shadow_lit_alpha_clip from './pipeline-assets/material/standard/lobes/shadow-lit-alpha-clip.wgsl?raw';
import W_material_standard_lobes_shadow_lit_world_pos from './pipeline-assets/material/standard/lobes/shadow-lit-world-pos.wgsl?raw';
import W_material_standard_lobes_sheen from './pipeline-assets/material/standard/lobes/sheen.wgsl?raw';
import W_material_standard_lobes_smp_ident_build_group1_declarations from './pipeline-assets/material/standard/lobes/smp-ident-build-group1-declarations.wgsl?raw';
import W_material_standard_lobes_smp_ident_build_vertex_displacement_block from './pipeline-assets/material/standard/lobes/smp-ident-build-vertex-displacement-block.wgsl?raw';
import W_material_standard_lobes_subsurface_build_shared_compact_gbuffer_assign from './pipeline-assets/material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign.wgsl?raw';
import W_material_standard_lobes_subsurface_transmission from './pipeline-assets/material/standard/lobes/subsurface-transmission.wgsl?raw';
import W_material_standard_lobes_surf_in from './pipeline-assets/material/standard/lobes/surf-in.wgsl?raw';
import W_material_standard_lobes_tri_block_parallax from './pipeline-assets/material/standard/lobes/tri-block-parallax.wgsl?raw';
import W_material_standard_lobes_tri_block_world_pos from './pipeline-assets/material/standard/lobes/tri-block-world-pos.wgsl?raw';
import W_material_standard_lobes_triplanar_eval_tier1_slot_uv from './pipeline-assets/material/standard/lobes/triplanar-eval-tier1-slot-uv.wgsl?raw';
import W_material_standard_lobes_triplanar_sample_triplanar_biased from './pipeline-assets/material/standard/lobes/triplanar-sample-triplanar-biased.wgsl?raw';
import W_material_standard_lobes_uniform from './pipeline-assets/material/standard/lobes/uniform.wgsl?raw';
import W_material_standard_loc_build_compact_vs_out_struct from './pipeline-assets/material/standard/loc-build-compact-vs-out-struct.wgsl?raw';
import W_material_standard_loc_world_pos from './pipeline-assets/material/standard/loc-world-pos.wgsl?raw';
import W_material_standard_normal_tangent_inputs_build_vertex_frame_decode_and from './pipeline-assets/material/standard/normal-tangent-inputs-build-vertex-frame-decode-and.wgsl?raw';
import W_material_standard_normal_tangent_inputs_float from './pipeline-assets/material/standard/normal-tangent-inputs-float.wgsl?raw';
import W_material_standard_normal_tangent_inputs_key_tangent_frame32 from './pipeline-assets/material/standard/normal-tangent-inputs-key-tangent-frame32.wgsl?raw';
import W_material_standard_opaque_fog_expr from './pipeline-assets/material/standard/opaque-fog-expr.wgsl?raw';
import W_material_standard_per_light from './pipeline-assets/material/standard/per-light.wgsl?raw';
import W_material_standard_reconstruct_world_bitangent from './pipeline-assets/material/standard/reconstruct-world-bitangent.wgsl?raw';
import W_material_standard_shadow_clip from './pipeline-assets/material/standard/shadow-clip.wgsl?raw';
import W_material_standard_shadow_clip_and_alpha from './pipeline-assets/material/standard/shadow-clip-and-alpha.wgsl?raw';
import W_material_standard_skin_inputs_u32 from './pipeline-assets/material/standard/skin-inputs-u32.wgsl?raw';
import W_material_standard_skin_matrix_u32 from './pipeline-assets/material/standard/skin-matrix-u32.wgsl?raw';
import W_material_standard_ssao_ssr_block from './pipeline-assets/material/standard/ssao-ssr-block.wgsl?raw';
import W_material_standard_ssr_helper from './pipeline-assets/material/standard/ssr-helper.wgsl?raw';
import W_material_standard_tangent_build_vertex_frame_decode_and_uv_init from './pipeline-assets/material/standard/tangent-build-vertex-frame-decode-and-uv-init.wgsl?raw';
import W_material_standard_tangent_standard_material from './pipeline-assets/material/standard/tangent-standard-material.wgsl?raw';
import W_material_standard_tier1 from './pipeline-assets/material/standard/tier1.wgsl?raw';
import W_material_standard_transmission from './pipeline-assets/material/standard/transmission.wgsl?raw';
import W_material_standard_unfogged_opaque from './pipeline-assets/material/standard/unfogged-opaque.wgsl?raw';
import W_material_standard_unpack_vs_uvs from './pipeline-assets/material/standard/unpack-vs-uvs.wgsl?raw';
import W_material_standard_vs_out_local_pos from './pipeline-assets/material/standard/vs-out-local-pos.wgsl?raw';
import W_material_standard_world_pos from './pipeline-assets/material/standard/world-pos.wgsl?raw';
import W_pbr_shared_bindings_body from './pipeline-assets/pbr/shared/bindings-body.wgsl?raw';
import W_pbr_shared_brdf_anisotropy from './pipeline-assets/pbr/shared/brdf-anisotropy.wgsl?raw';
import W_pbr_shared_brdf_base from './pipeline-assets/pbr/shared/brdf-base.wgsl?raw';
import W_pbr_shared_brdf_direct_coat from './pipeline-assets/pbr/shared/brdf-direct-coat.wgsl?raw';
import W_pbr_shared_brdf_direct_sheen from './pipeline-assets/pbr/shared/brdf-direct-sheen.wgsl?raw';
import W_pbr_shared_brdf_extended from './pipeline-assets/pbr/shared/brdf-extended.wgsl?raw';
import W_pbr_shared_brdf_sheen from './pipeline-assets/pbr/shared/brdf-sheen.wgsl?raw';
import W_pbr_shared_brdf_sheen_lighting from './pipeline-assets/pbr/shared/brdf-sheen-lighting.wgsl?raw';
import W_pbr_shared_build_kernel_unbiased_shadow_cull from './pipeline-assets/pbr/shared/build-kernel-unbiased-shadow-cull.wgsl?raw';
import W_pbr_shared_channel_filter from './pipeline-assets/pbr/shared/channel-filter.wgsl?raw';
import W_pbr_shared_cloud_shadow from './pipeline-assets/pbr/shared/cloud-shadow.wgsl?raw';
import W_pbr_shared_cluster_lookup from './pipeline-assets/pbr/shared/cluster-lookup.wgsl?raw';
import W_pbr_shared_contact_block from './pipeline-assets/pbr/shared/contact-block.wgsl?raw';
import W_pbr_shared_contact_shadow_mask from './pipeline-assets/pbr/shared/contact-shadow-mask.wgsl?raw';
import W_pbr_shared_contact_shadow_route_a from './pipeline-assets/pbr/shared/contact-shadow-route-a.wgsl?raw';
import W_pbr_shared_contact_shadow_route_b from './pipeline-assets/pbr/shared/contact-shadow-route-b.wgsl?raw';
import W_pbr_shared_debug_view_uniform from './pipeline-assets/pbr/shared/debug-view-uniform.wgsl?raw';
import W_pbr_shared_decay_block from './pipeline-assets/pbr/shared/decay-block.wgsl?raw';
import W_pbr_shared_deform_block from './pipeline-assets/pbr/shared/deform-block.wgsl?raw';
import W_pbr_shared_depth_material_alpha from './pipeline-assets/pbr/shared/depth-material-alpha.wgsl?raw';
import W_pbr_shared_dir_shadow_setup from './pipeline-assets/pbr/shared/dir-shadow-setup.wgsl?raw';
import W_pbr_shared_direct_output_encode from './pipeline-assets/pbr/shared/direct-output-encode.wgsl?raw';
import W_pbr_shared_direct_radiance from './pipeline-assets/pbr/shared/direct-radiance.wgsl?raw';
import W_pbr_shared_dist from './pipeline-assets/pbr/shared/dist.wgsl?raw';
import W_pbr_shared_eval_view_light_probes from './pipeline-assets/pbr/shared/eval-view-light-probes.wgsl?raw';
import W_pbr_shared_forward_directional from './pipeline-assets/pbr/shared/forward-directional.wgsl?raw';
import W_pbr_shared_forward_local from './pipeline-assets/pbr/shared/forward-local.wgsl?raw';
import W_pbr_shared_forward_sun_shadow_eval from './pipeline-assets/pbr/shared/forward-sun-shadow-eval.wgsl?raw';
import W_pbr_shared_fullscreen_output from './pipeline-assets/pbr/shared/fullscreen-output.wgsl?raw';
import W_pbr_shared_fullscreen_vertex from './pipeline-assets/pbr/shared/fullscreen-vertex.wgsl?raw';
import W_pbr_shared_fx_tpl_0 from './pipeline-assets/pbr/shared/fx-tpl-0.wgsl?raw';
import W_pbr_shared_hdr_guard_d_ggx from './pipeline-assets/pbr/shared/hdr-guard-d-ggx.wgsl?raw';
import W_pbr_shared_hdr_guard_sanitize_hdr from './pipeline-assets/pbr/shared/hdr-guard-sanitize-hdr.wgsl?raw';
import W_pbr_shared_ibl_energy_comp from './pipeline-assets/pbr/shared/ibl-energy-comp.wgsl?raw';
import W_pbr_shared_is_shadow from './pipeline-assets/pbr/shared/is-shadow.wgsl?raw';
import W_pbr_shared_legacy_contact_build_kernel_dir_shadow_branch from './pipeline-assets/pbr/shared/legacy-contact-build-kernel-dir-shadow-branch.wgsl?raw';
import W_pbr_shared_legacy_contact_world_pos from './pipeline-assets/pbr/shared/legacy-contact-world-pos.wgsl?raw';
import W_pbr_shared_light_function_fallback from './pipeline-assets/pbr/shared/light-function-fallback.wgsl?raw';
import W_pbr_shared_light_walk_open from './pipeline-assets/pbr/shared/light-walk-open.wgsl?raw';
import W_pbr_shared_lighting from './pipeline-assets/pbr/shared/lighting.wgsl?raw';
import W_pbr_shared_lighting_channels_match from './pipeline-assets/pbr/shared/lighting-channels-match.wgsl?raw';
import W_pbr_shared_lighting_compare_sampler from './pipeline-assets/pbr/shared/lighting-compare-sampler.wgsl?raw';
import W_pbr_shared_mat_struct from './pipeline-assets/pbr/shared/mat-struct.wgsl?raw';
import W_pbr_shared_material_clip_helper from './pipeline-assets/pbr/shared/material-clip-helper.wgsl?raw';
import W_pbr_shared_mirror_origin_block from './pipeline-assets/pbr/shared/mirror-origin-block.wgsl?raw';
import W_pbr_shared_perturb_normal_arb from './pipeline-assets/pbr/shared/perturb-normal-arb.wgsl?raw';
import W_pbr_shared_physical_setup_clearcoat from './pipeline-assets/pbr/shared/physical-setup-clearcoat.wgsl?raw';
import W_pbr_shared_physical_setup_standard from './pipeline-assets/pbr/shared/physical-setup-standard.wgsl?raw';
import W_pbr_shared_point_shadow_binding from './pipeline-assets/pbr/shared/point-shadow-binding.wgsl?raw';
import W_pbr_shared_precomp_physical from './pipeline-assets/pbr/shared/precomp-physical.wgsl?raw';
import W_pbr_shared_primary_check from './pipeline-assets/pbr/shared/primary-check.wgsl?raw';
import W_pbr_shared_pvt_expr from './pipeline-assets/pbr/shared/pvt-expr.wgsl?raw';
import W_pbr_shared_rect_call from './pipeline-assets/pbr/shared/rect-call.wgsl?raw';
import W_pbr_shared_reflection_probe_array from './pipeline-assets/pbr/shared/reflection-probe-array.wgsl?raw';
import W_pbr_shared_reflection_probe_array_disabled from './pipeline-assets/pbr/shared/reflection-probe-array-disabled.wgsl?raw';
import W_pbr_shared_rigid_surface_alpha from './pipeline-assets/pbr/shared/rigid-surface-alpha.wgsl?raw';
import W_pbr_shared_sample from './pipeline-assets/pbr/shared/sample.wgsl?raw';
import W_pbr_shared_scene_object from './pipeline-assets/pbr/shared/scene-object.wgsl?raw';
import W_pbr_shared_shadow_caster_project from './pipeline-assets/pbr/shared/shadow-caster-project.wgsl?raw';
import W_pbr_shared_shadow_dir_point_compare from './pipeline-assets/pbr/shared/shadow-dir-point-compare.wgsl?raw';
import W_pbr_shared_shadow_tile_clear from './pipeline-assets/pbr/shared/shadow-tile-clear.wgsl?raw';
import W_pbr_shared_skin_bind_fallback_depth_instance_page from './pipeline-assets/pbr/shared/skin-bind-fallback-depth-instance-page.wgsl?raw';
import W_pbr_shared_skin_bind_fb_depth_load_bone from './pipeline-assets/pbr/shared/skin-bind-fb-depth-load-bone.wgsl?raw';
import W_pbr_shared_skin_binding from './pipeline-assets/pbr/shared/skin-binding.wgsl?raw';
import W_pbr_shared_skin_in from './pipeline-assets/pbr/shared/skin-in.wgsl?raw';
import W_pbr_shared_skin_inputs from './pipeline-assets/pbr/shared/skin-inputs.wgsl?raw';
import W_pbr_shared_skin_mat from './pipeline-assets/pbr/shared/skin-mat.wgsl?raw';
import W_pbr_shared_skin_matrix from './pipeline-assets/pbr/shared/skin-matrix.wgsl?raw';
import W_pbr_shared_skinned from './pipeline-assets/pbr/shared/skinned.wgsl?raw';
import W_pbr_shared_skybox from './pipeline-assets/pbr/shared/skybox.wgsl?raw';
import W_pbr_shared_solar from './pipeline-assets/pbr/shared/solar.wgsl?raw';
import W_pbr_shared_solar_mod_block from './pipeline-assets/pbr/shared/solar-mod-block.wgsl?raw';
import W_pbr_shared_source_extent_block from './pipeline-assets/pbr/shared/source-extent-block.wgsl?raw';
import W_pbr_shared_spot_call from './pipeline-assets/pbr/shared/spot-call.wgsl?raw';
import W_pbr_shared_ssr_linear_depth from './pipeline-assets/pbr/shared/ssr-linear-depth.wgsl?raw';
import W_pbr_shared_standard_material_uniform from './pipeline-assets/pbr/shared/standard-material-uniform.wgsl?raw';
import W_pbr_shared_standard_view_uniform from './pipeline-assets/pbr/shared/standard-view-uniform.wgsl?raw';
import W_pbr_shared_tangent_block_vs_out from './pipeline-assets/pbr/shared/tangent-block-vs-out.wgsl?raw';
import W_pbr_shared_tangent_block_with_vertex_color from './pipeline-assets/pbr/shared/tangent-block-with-vertex-color.wgsl?raw';
import W_pbr_shared_tangent_block_without_vertex_color from './pipeline-assets/pbr/shared/tangent-block-without-vertex-color.wgsl?raw';
import W_pbr_shared_unbiased_shadow_alpha_occlusion from './pipeline-assets/pbr/shared/unbiased-shadow-alpha-occlusion.wgsl?raw';
import W_pbr_shared_view_fields from './pipeline-assets/pbr/shared/view-fields.wgsl?raw';
import W_pbr_shared_vs_shadow_fallback_depth_uniform from './pipeline-assets/pbr/shared/vs-shadow-fallback-depth-uniform.wgsl?raw';
import W_pbr_shared_vs_shadow_fs_shadow from './pipeline-assets/pbr/shared/vs-shadow-fs-shadow.wgsl?raw';
import W_pbr_shared_vs_shadow_fs_shadow_masked from './pipeline-assets/pbr/shared/vs-shadow-fs-shadow-masked.wgsl?raw';
import W_pbr_shared_vs_shadow_shadow_view_uniform from './pipeline-assets/pbr/shared/vs-shadow-shadow-view-uniform.wgsl?raw';
import W_pbr_shared_world_pos from './pipeline-assets/pbr/shared/world-pos.wgsl?raw';
import W_post_bloom_prefilter from './pipeline-assets/post/bloom/prefilter.wgsl?raw';
import W_post_lens_chromatic_aberration from './pipeline-assets/post/lens/chromatic-aberration.wgsl?raw';
import W_post_lens_effects from './pipeline-assets/post/lens/effects.wgsl?raw';
import W_post_lens_flare_blur from './pipeline-assets/post/lens/flare-blur.wgsl?raw';
import W_post_lens_flare_common from './pipeline-assets/post/lens/flare-common.wgsl?raw';
import W_post_lens_flare_composite from './pipeline-assets/post/lens/flare-composite.wgsl?raw';
import W_post_lens_flare_composite_common from './pipeline-assets/post/lens/flare-composite-common.wgsl?raw';
import W_post_lens_flare_prefilter from './pipeline-assets/post/lens/flare-prefilter.wgsl?raw';
import W_post_lens_flare_with_bloom from './pipeline-assets/post/lens/flare-with-bloom.wgsl?raw';
import W_post_lens_fx_tpl_0 from './pipeline-assets/post/lens/fx-tpl-0.wgsl?raw';
import W_post_lens_group1_fullscreen_header from './pipeline-assets/post/lens/group1-fullscreen-header.wgsl?raw';
import W_post_lens_group1_fullscreen_nosampler_header from './pipeline-assets/post/lens/group1-fullscreen-nosampler-header.wgsl?raw';
import W_post_lens_group1_fullscreen_vs from './pipeline-assets/post/lens/group1-fullscreen-vs.wgsl?raw';
import W_post_motion_blur_depth_dims_fragment from './pipeline-assets/post/motion-blur/depth-dims-fragment.wgsl?raw';
import W_post_motion_blur_depth_dims_velocity from './pipeline-assets/post/motion-blur/depth-dims-velocity.wgsl?raw';
import W_post_motion_blur_fragment from './pipeline-assets/post/motion-blur/fragment.wgsl?raw';
import W_post_motion_blur_read_tile_mask from './pipeline-assets/post/motion-blur/read-tile-mask.wgsl?raw';
import W_post_motion_blur_uniform_header from './pipeline-assets/post/motion-blur/uniform-header.wgsl?raw';
import W_post_shared_abort_stmt from './pipeline-assets/post/shared/abort-stmt.wgsl?raw';
import W_post_shared_baked_composite_surface_decode from './pipeline-assets/post/shared/baked-composite-surface-decode.wgsl?raw';
import W_post_shared_build_composite_decode_surface from './pipeline-assets/post/shared/build-composite-decode-surface.wgsl?raw';
import W_post_shared_build_occlusion_first_test_main from './pipeline-assets/post/shared/build-occlusion-first-test-main.wgsl?raw';
import W_post_shared_compact from './pipeline-assets/post/shared/compact.wgsl?raw';
import W_post_shared_gbuffer_normal_decode_float from './pipeline-assets/post/shared/gbuffer-normal-decode-float.wgsl?raw';
import W_post_shared_gbuffer_normal_decode_packed from './pipeline-assets/post/shared/gbuffer-normal-decode-packed.wgsl?raw';
import W_post_shared_gbuffer_textured_sample from './pipeline-assets/post/shared/gbuffer-textured-sample.wgsl?raw';
import W_post_shared_gbuffer_untextured_sample from './pipeline-assets/post/shared/gbuffer-untextured-sample.wgsl?raw';
import W_post_shared_normal_perturb_block from './pipeline-assets/post/shared/normal-perturb-block.wgsl?raw';
import W_post_shared_visible_surface_expr from './pipeline-assets/post/shared/visible-surface-expr.wgsl?raw';
import W_post_shared_vs_extra from './pipeline-assets/post/shared/vs-extra.wgsl?raw';
import W_post_taa_depth_dims from './pipeline-assets/post/taa/depth-dims.wgsl?raw';
import W_post_tsr_translucent_response_common from './pipeline-assets/post/tsr/translucent-response-common.wgsl?raw';
import W_post_tsr_translucent_response_compute from './pipeline-assets/post/tsr/translucent-response-compute.wgsl?raw';
import W_post_tsr_translucent_response_fragment from './pipeline-assets/post/tsr/translucent-response-fragment.wgsl?raw';
import W_reflections_hzb_ssr_build_ssr_compose_compact from './pipeline-assets/reflections/hzb-ssr/build-ssr-compose-compact.wgsl?raw';
import W_reflections_hzb_ssr_build_ssr_compose_fragment from './pipeline-assets/reflections/hzb-ssr/build-ssr-compose-fragment.wgsl?raw';
import W_reflections_hzb_ssr_fs_ssr_compose_compact from './pipeline-assets/reflections/hzb-ssr/fs-ssr-compose-compact.wgsl?raw';
import W_reflections_hzb_ssr_fs_ssr_compose_fragment_compact from './pipeline-assets/reflections/hzb-ssr/fs-ssr-compose-fragment-compact.wgsl?raw';
import W_reflections_hzb_ssr_ssr_fullscreen_vs from './pipeline-assets/reflections/hzb-ssr/ssr-fullscreen-vs.wgsl?raw';
import W_reflections_hzb_ssr_ssr_reflection_mip_fragment from './pipeline-assets/reflections/hzb-ssr/ssr-reflection-mip-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_temporal_fragment from './pipeline-assets/reflections/hzb-ssr/ssr-temporal-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_trace_fragment from './pipeline-assets/reflections/hzb-ssr/ssr-trace-fragment.wgsl?raw';
import W_reflections_hzb_ssr_ssr_trace_fragment_compact from './pipeline-assets/reflections/hzb-ssr/ssr-trace-fragment-compact.wgsl?raw';
import W_reflections_hzb_ssr_with_compact_build_ssr_trace_compact_compute from './pipeline-assets/reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute.wgsl?raw';
import W_reflections_hzb_ssr_with_compact_ssr_trace_compact from './pipeline-assets/reflections/hzb-ssr/with-compact-ssr-trace-compact.wgsl?raw';
import W_reflections_planar_depth_prefilter from './pipeline-assets/reflections/planar/depth-prefilter.wgsl?raw';
import W_reflections_planar_mip_downsample from './pipeline-assets/reflections/planar/mip-downsample.wgsl?raw';
import W_reflections_ssgi_depth_dims from './pipeline-assets/reflections/ssgi/depth-dims.wgsl?raw';
import W_reflections_ssgi_fullscreen_vs from './pipeline-assets/reflections/ssgi/fullscreen-vs.wgsl?raw';
import W_reflections_ssgi_hzb_helpers from './pipeline-assets/reflections/ssgi/hzb-helpers.wgsl?raw';
import W_reflections_ssgi_multi_bounce_ao from './pipeline-assets/reflections/ssgi/multi-bounce-ao.wgsl?raw';
import W_reflections_ssgi_reconstruct_view_pos_from_linear_dist from './pipeline-assets/reflections/ssgi/reconstruct-view-pos-from-linear-dist.wgsl?raw';
import W_reflections_ssgi_sample_step_view_pos from './pipeline-assets/reflections/ssgi/sample-step-view-pos.wgsl?raw';
import W_shadows_capsule_depth_dims from './pipeline-assets/shadows/capsule/depth-dims.wgsl?raw';
import W_shadows_capsule_shadow_fallback_uniform from './pipeline-assets/shadows/capsule/shadow-fallback-uniform.wgsl?raw';
import W_shadows_forward_screen_build_forward_screen_shadow_receiver from './pipeline-assets/shadows/forward-screen/build-forward-screen-shadow-receiver.wgsl?raw';
import W_shadows_forward_screen_clip_planes_guard from './pipeline-assets/shadows/forward-screen/clip-planes-guard.wgsl?raw';
import W_shadows_forward_screen_compose from './pipeline-assets/shadows/forward-screen/compose.wgsl?raw';
import W_shadows_forward_screen_data_basepass_helpers from './pipeline-assets/shadows/forward-screen/data-basepass-helpers.wgsl?raw';
import W_shadows_forward_screen_extra_field from './pipeline-assets/shadows/forward-screen/extra-field.wgsl?raw';
import W_shadows_forward_screen_forward_contact_shadow from './pipeline-assets/shadows/forward-screen/forward-contact-shadow.wgsl?raw';
import W_shadows_forward_screen_forward_depth_position_only from './pipeline-assets/shadows/forward-screen/forward-depth-position-only.wgsl?raw';
import W_shadows_forward_screen_forward_shadow_projection from './pipeline-assets/shadows/forward-screen/forward-shadow-projection.wgsl?raw';
import W_shadows_forward_screen_fsd_depth_surface_reconstruct from './pipeline-assets/shadows/forward-screen/fsd-depth-surface-reconstruct.wgsl?raw';
import W_shadows_forward_screen_fsd_fullscreen_triangle from './pipeline-assets/shadows/forward-screen/fsd-fullscreen-triangle.wgsl?raw';
import W_shadows_forward_screen_full_filter_expr from './pipeline-assets/shadows/forward-screen/full-filter-expr.wgsl?raw';
import W_shadows_forward_screen_mat_expr from './pipeline-assets/shadows/forward-screen/mat-expr.wgsl?raw';
import W_shadows_forward_screen_projected_screen_shadow_channel from './pipeline-assets/shadows/forward-screen/projected-screen-shadow-channel.wgsl?raw';
import W_shadows_forward_screen_route_a_directional_and_contact from './pipeline-assets/shadows/forward-screen/route-a-directional-and-contact.wgsl?raw';
import W_shadows_forward_screen_route_a_fullscreen_and_depth from './pipeline-assets/shadows/forward-screen/route-a-fullscreen-and-depth.wgsl?raw';
import W_shadows_forward_screen_route_a_point_fragments from './pipeline-assets/shadows/forward-screen/route-a-point-fragments.wgsl?raw';
import W_shadows_forward_screen_route_a_punctual_common from './pipeline-assets/shadows/forward-screen/route-a-punctual-common.wgsl?raw';
import W_shadows_forward_screen_route_a_structs_and_inline_ssao from './pipeline-assets/shadows/forward-screen/route-a-structs-and-inline-ssao.wgsl?raw';
import W_shadows_forward_screen_sphere_proxy_tables from './pipeline-assets/shadows/forward-screen/sphere-proxy-tables.wgsl?raw';
import W_shadows_forward_screen_vs_deform from './pipeline-assets/shadows/forward-screen/vs-deform.wgsl?raw';
import W_shadows_forward_screen_vs_scene_index from './pipeline-assets/shadows/forward-screen/vs-scene-index.wgsl?raw';
import W_shadows_hwrt_dir_shadow_filter from './pipeline-assets/shadows/hwrt-dir-shadow-filter.wgsl?raw';
import W_shadows_hwrt_dir_shadow_trace from './pipeline-assets/shadows/hwrt-dir-shadow-trace.wgsl?raw';
import W_vfx_billboard from './pipeline-assets/vfx/billboard.wgsl?raw';
import W_vfx_billboard_fragment from './pipeline-assets/vfx/billboard-fragment.wgsl?raw';
import W_vfx_billboard_vb from './pipeline-assets/vfx/billboard-vb.wgsl?raw';
import W_vfx_simulate from './pipeline-assets/vfx/simulate.wgsl?raw';

/** Authoritative externalized WGSL assets for `@forgeax/engine-shader` kernel pipelines. */
// The raw WGSL loader removes comments before template instantiation. Supply
// the valid standalone default only at composition time. A specialized pass
// replaces this exact token, never a user-authored expression.
function forwardViewTemplate(source: string): string {
  return source.replaceAll('__FX_SIMPLE_VIEW__', '/*__FX_SIMPLE_VIEW__*/false');
}

function forwardBrdfTemplate(source: string): string {
  return source.replaceAll('__FX_MOBILE_BRDF__', '/*__FX_MOBILE_BRDF__*/false');
}

export const PIPELINE_WGSL_ASSETS = {
  'ao/gtao/depth-dims-gtao-multi-bounce': W_ao_gtao_depth_dims_gtao_multi_bounce,
  'ao/gtao/depth-dims-load-depth-px': W_ao_gtao_depth_dims_load_depth_px,
  'ao/gtao/final-return': W_ao_gtao_final_return,
  'ao/gtao/fullscreen-vs': W_ao_gtao_fullscreen_vs,
  'ao/gtao/history-binding-decl': W_ao_gtao_history_binding_decl,
  'ao/hdrp/fs-ssao-full-depth': W_ao_hdrp_fs_ssao_full_depth,
  'ao/hdrp/fs-ssao-scaled-depth': W_ao_hdrp_fs_ssao_scaled_depth,
  'ao/hdrp/fs-ssao-upsample': W_ao_hdrp_fs_ssao_upsample,
  'atmosphere/analytic-fog/1-x': W_atmosphere_analytic_fog_1_x,
  'atmosphere/analytic-fog/msaa': W_atmosphere_analytic_fog_msaa,
  'atmosphere/analytic-fog/reverse-z-linear-depth':
    W_atmosphere_analytic_fog_reverse_z_linear_depth,
  'atmosphere/analytic-fog/view-and-math': W_atmosphere_analytic_fog_view_and_math,
  'atmosphere/sky/impl': W_atmosphere_sky_impl,
  'core/aerial': W_core_aerial,
  'core/clearcoat': W_core_clearcoat,
  'core/contact-vis-build-uniform-pbr-forward-screen-setup':
    W_core_contact_vis_build_uniform_pbr_forward_screen_setup,
  'core/contact-vis-world-pos': W_core_contact_vis_world_pos,
  'core/discard-tail': W_core_discard_tail,
  'core/forward-material-output': W_core_forward_material_output,
  'core/uniform-material-base': W_core_uniform_material_base,
  'core/uniform-material-output': W_core_uniform_material_output,
  'core/forward-face-normal': W_core_forward_face_normal,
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
  'core/passes/bloom-blur-h': W_core_passes_bloom_blur_h,
  'core/passes/bloom-blur-v': W_core_passes_bloom_blur_v,
  'core/passes/bloom-extract-h': W_core_passes_bloom_extract_h,
  'core/passes/build-standard-vertex': W_core_passes_build_standard_vertex,
  'core/passes/bump-n': W_core_passes_bump_n,
  'core/passes/deferred-surface-inputs': W_core_passes_deferred_surface_inputs,
  'core/passes/depth-copy': W_core_passes_depth_copy,
  'core/passes/depth-resolve-msaa': W_core_passes_depth_resolve_msaa,
  'core/passes/depth-resolve-msaa-surface': W_core_passes_depth_resolve_msaa_surface,
  'core/passes/env-background': W_core_passes_env_background,
  'core/passes/env-background-cube': W_core_passes_env_background_cube,
  'core/passes/uniform-physical-iridescence': W_core_passes_uniform_physical_iridescence,
  'core/passes/uniform-physical-parameters': W_core_passes_uniform_physical_parameters,
  'core/passes/uniform-physical-normal': W_core_passes_uniform_physical_normal,
  'core/passes/uniform-physical-indirect': W_core_passes_uniform_physical_indirect,
  'core/passes/uniform-clip-planes': W_core_passes_uniform_clip_planes,
  'core/passes/uniform-direct': W_core_passes_uniform_direct,
  'core/passes/uniform-directional': W_core_passes_uniform_directional,
  'core/passes/uniform-extra-directionals': W_core_passes_uniform_extra_directionals,
  'core/passes/uniform-local': W_core_passes_uniform_local,
  'core/passes/ext-opaque-fog-expr': W_core_passes_ext_opaque_fog_expr,
  'core/passes/forward-extras-bindings': W_core_passes_forward_extras_bindings,
  'core/passes/fs-block-build-kernel4-bgl-custom-shadow':
    W_core_passes_fs_block_build_kernel4_bgl_custom_shadow,
  'core/passes/fs-block-fs-shadow': W_core_passes_fs_block_fs_shadow,
  'core/passes/g-buffer-out': W_core_passes_g_buffer_out,
  'core/passes/hzb-reduce': W_core_passes_hzb_reduce,
  'core/passes/hzb-seed': W_core_passes_hzb_seed,
  'core/passes/hzb-seed-msaa': W_core_passes_hzb_seed_msaa,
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
  'core/passes/ssao-full-depth': W_core_passes_ssao_full_depth,
  'core/passes/ssr-history-copy': W_core_passes_ssr_history_copy,
  'core/passes/std-normal': W_core_passes_std_normal,
  'core/passes/std-normal-block': W_core_passes_std_normal_block,
  'core/passes/temp-field': W_core_passes_temp_field,
  'core/passes/temporal-cfg': W_core_passes_temporal_cfg,
  'core/passes/temporal-group3-structs': W_core_passes_temporal_group3_structs,
  'core/passes/ui-layer-overlay': W_core_passes_ui_layer_overlay,
  'core/passes/ui-overlay': W_core_passes_ui_overlay,
  'core/passes/ui-overlay-straight': W_core_passes_ui_overlay_straight,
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
  'core/unlit-out': W_core_unlit_out,
  'core/vs-replacement': W_core_vs_replacement,
  'core/vs-target': W_core_vs_target,
  'core/vs-wgsl': W_core_vs_wgsl,
  'core/world-pos': W_core_world_pos,
  'culling/depth-pyramid/fragment': W_culling_depth_pyramid_fragment,
  'culling/depth-pyramid/ndc-vertex': W_culling_depth_pyramid_ndc_vertex,
  'culling/depth-pyramid/next-level-ndc': W_culling_depth_pyramid_next_level_ndc,
  'culling/depth-pyramid/seed-msaa-binding3': W_culling_depth_pyramid_seed_msaa_binding3,
  'culling/occlusion/compute-build-occlusion-first-test-main':
    W_culling_occlusion_compute_build_occlusion_first_test_main,
  'culling/occlusion/compute-mode-retest': W_culling_occlusion_compute_mode_retest,
  'culling/occlusion/draw': W_culling_occlusion_draw,
  'culling/occlusion/draw-args': W_culling_occlusion_draw_args,
  'culling/occlusion/statistics': W_culling_occlusion_statistics,
  'culling/occlusion/visible': W_culling_occlusion_visible,
  'lighting/baked-field/baked-view-struct': W_lighting_baked_field_baked_view_struct,
  'lighting/baked-field/build-normal-decl': W_lighting_baked_field_build_normal_decl,
  'lighting/baked-field/decode-normal': W_lighting_baked_field_decode_normal,
  'lighting/baked-field/decode-source-normal': W_lighting_baked_field_decode_source_normal,
  'lighting/baked-field/decode-surface': W_lighting_baked_field_decode_surface,
  'lighting/baked-field/gbuf-bindings': W_lighting_baked_field_gbuf_bindings,
  'lighting/baked-field/gbuf-bindings-packed': W_lighting_baked_field_gbuf_bindings_packed,
  'lighting/baked-field/sampler': W_lighting_baked_field_sampler,
  'lighting/deferred/capsule-shadow-call': W_lighting_deferred_capsule_shadow_call,
  'lighting/deferred/direct-dfg': W_lighting_deferred_direct_dfg,
  'lighting/deferred/final-return-build-deferred-output-signature':
    W_lighting_deferred_final_return_build_deferred_output_signature,
  'lighting/deferred/final-return-deferred-lighting':
    W_lighting_deferred_final_return_deferred_lighting,
  'lighting/deferred/final-return-subsurface': W_lighting_deferred_final_return_subsurface,
  'lighting/deferred/final-return-world-pos': W_lighting_deferred_final_return_world_pos,
  'lighting/deferred/out-struct-deferred-lighting-refl-out':
    W_lighting_deferred_out_struct_deferred_lighting_refl_out,
  'lighting/deferred/out-struct-deferred-lighting-refl-sss-out':
    W_lighting_deferred_out_struct_deferred_lighting_refl_sss_out,
  'lighting/deferred/out-struct-deferred-lighting-sss-out':
    W_lighting_deferred_out_struct_deferred_lighting_sss_out,
  'lighting/deferred/directional-csm': W_lighting_deferred_directional_csm,
  'lighting/deferred/directional-vsm': W_lighting_deferred_directional_vsm,
  'lighting/ltc-planar/cascade-layer': W_lighting_ltc_planar_cascade_layer,
  'lighting/ltc-planar/cascade-receiver': W_lighting_ltc_planar_cascade_receiver,
  'lighting/ltc-planar/cascaded-directional': W_lighting_ltc_planar_cascaded_directional,
  'lighting/deferred/point-shadow-binding': W_lighting_deferred_point_shadow_binding,
  'lighting/deferred/visible-surface-expr': W_lighting_deferred_visible_surface_expr,
  'lighting/deferred/world-pos': W_lighting_deferred_world_pos,
  'lighting/ltc-planar/dir-sample-body-compare-texture-sample-compare-level':
    W_lighting_ltc_planar_dir_sample_body_compare_texture_sample_compare_level,
  'lighting/ltc-planar/dir-sample-body-lighting-channels-match':
    W_lighting_ltc_planar_dir_sample_body_lighting_channels_match,
  'lighting/ltc-planar/dir-sample-compare': W_lighting_ltc_planar_dir_sample_compare,
  'lighting/ltc-planar/fb-calc-receiver-plane-gradient':
    W_lighting_ltc_planar_fb_calc_receiver_plane_gradient,
  'lighting/ltc-planar/fb-cascade-multi': W_lighting_ltc_planar_fb_cascade_multi,
  'lighting/ltc-planar/fb-dir-cascade': W_lighting_ltc_planar_fb_dir_cascade,
  'lighting/ltc-planar/fb-dir-filter': W_lighting_ltc_planar_fb_dir_filter,
  'lighting/ltc-planar/fb-dir-pcss': W_lighting_ltc_planar_fb_dir_pcss,
  'lighting/ltc-planar/ltc-core': W_lighting_ltc_planar_ltc_core,
  'lighting/ltc-planar/lumen-translucency-gi': W_lighting_ltc_planar_lumen_translucency_gi,
  'lighting/ltc-planar/lumen-translucency-gi-disabled':
    W_lighting_ltc_planar_lumen_translucency_gi_disabled,
  'lighting/ltc-planar/lumen-translucency-rc-refl':
    W_lighting_ltc_planar_lumen_translucency_rc_refl,
  'lighting/ltc-planar/mobile-pcf3': W_lighting_ltc_planar_mobile_pcf3,
  'lighting/ltc-planar/point-shadow-sample-point-shadow-pcf':
    W_lighting_ltc_planar_point_shadow_sample_point_shadow_pcf,
  'lighting/ltc-planar/point-shadow-sample-shadow-cube-vogel':
    W_lighting_ltc_planar_point_shadow_sample_shadow_cube_vogel,
  'lighting/ltc-planar/pvt-expr': forwardViewTemplate(W_lighting_ltc_planar_pvt_expr),
  'lighting/ltc-planar/raw-csm-helpers': W_lighting_ltc_planar_raw_csm_helpers,
  'lighting/ltc-planar/receiver-plane-gradient': W_lighting_ltc_planar_receiver_plane_gradient,
  'lighting/ltc-planar/reverse-z-linear-depth': W_lighting_ltc_planar_reverse_z_linear_depth,
  'lighting/ltc-planar/sample-helper-eval-rect-area-ltc-diffuse':
    W_lighting_ltc_planar_sample_helper_eval_rect_area_ltc_diffuse,
  'lighting/ltc-planar/sample-helper-ltc': W_lighting_ltc_planar_sample_helper_ltc,
  'lighting/ltc-planar/sample-helper-sample-ltc-lut-2d':
    W_lighting_ltc_planar_sample_helper_sample_ltc_lut_2d,
  'lighting/ltc-planar/sample-material-biased': W_lighting_ltc_planar_sample_material_biased,
  'lighting/ltc-planar/shadow-manual-compare-2-d-array':
    W_lighting_ltc_planar_shadow_manual_compare_2_d_array,
  'lumen/common/fullscreen-vs': W_lumen_common_fullscreen_vs,
  'lumen/common/rc-sampling': W_lumen_common_rc_sampling,
  'lumen/common/rt-helpers': W_lumen_common_rt_helpers,
  'lumen/common/shared-common': W_lumen_common_shared_common,
  'lumen/radiance-cache/alloc-hist': W_lumen_radiance_cache_alloc_hist,
  'lumen/radiance-cache/clear': W_lumen_radiance_cache_clear,
  'lumen/radiance-cache/enqueue-traces': W_lumen_radiance_cache_enqueue_traces,
  'lumen/radiance-cache/filter': W_lumen_radiance_cache_filter,
  'lumen/radiance-cache/finalize': W_lumen_radiance_cache_finalize,
  'lumen/radiance-cache/mark-used': W_lumen_radiance_cache_mark_used,
  'lumen/radiance-cache/probe-offset': W_lumen_radiance_cache_probe_offset,
  'lumen/radiance-cache/select-bucket': W_lumen_radiance_cache_select_bucket,
  'lumen/radiance-cache/setup-indirect': W_lumen_radiance_cache_setup_indirect,
  'lumen/radiance-cache/trace': W_lumen_radiance_cache_trace,
  'lumen/radiance-cache/update-used': W_lumen_radiance_cache_update_used,
  'lumen/screen-probe/adaptive-spawn': W_lumen_screen_probe_adaptive_spawn,
  'lumen/screen-probe/composite-oct': W_lumen_screen_probe_composite_oct,
  'lumen/screen-probe/composite-v2': W_lumen_screen_probe_composite_v2,
  'lumen/screen-probe/deferred-gbuf-unpack': W_lumen_screen_probe_deferred_gbuf_unpack,
  'lumen/screen-probe/filter-oct': W_lumen_screen_probe_filter_oct,
  'lumen/screen-probe/gather': W_lumen_screen_probe_gather,
  'lumen/screen-probe/ggx-vndf': W_lumen_screen_probe_ggx_vndf,
  'lumen/screen-probe/gi-resolve': W_lumen_screen_probe_gi_resolve,
  'lumen/screen-probe/hzb-build': W_lumen_screen_probe_hzb_build,
  'lumen/screen-probe/oct-mip': W_lumen_screen_probe_oct_mip,
  'lumen/screen-probe/place-uniform': W_lumen_screen_probe_place_uniform,
  'lumen/screen-probe/project-sh': W_lumen_screen_probe_project_sh,
  'lumen/screen-probe/refl-classify-tiles': W_lumen_screen_probe_refl_classify_tiles,
  'lumen/screen-probe/refl-denoise': W_lumen_screen_probe_refl_denoise,
  'lumen/screen-probe/refl-resolve': W_lumen_screen_probe_refl_resolve,
  'lumen/screen-probe/refl-spatial': W_lumen_screen_probe_refl_spatial,
  'lumen/screen-probe/refl-trace-hwrt': W_lumen_screen_probe_refl_trace_hwrt,
  'lumen/screen-probe/refl-trace-v2': W_lumen_screen_probe_refl_trace_v2,
  'lumen/screen-probe/screen-space-trace': W_lumen_screen_probe_screen_space_trace,
  'lumen/screen-probe/setup-indirect': W_lumen_screen_probe_setup_indirect,
  'lumen/screen-probe/short-range-ao': W_lumen_screen_probe_short_range_ao,
  'lumen/screen-probe/short-range-ao-temporal': W_lumen_screen_probe_short_range_ao_temporal,
  'lumen/screen-probe/trace-hwrt': W_lumen_screen_probe_trace_hwrt,
  'lumen/screen-probe/translucency-volume': W_lumen_screen_probe_translucency_volume,
  'lumen/translucency-volume/common': W_lumen_translucency_volume_common,
  'lumen/translucency-volume/integrate': W_lumen_translucency_volume_integrate,
  'lumen/translucency-volume/mark-rc': W_lumen_translucency_volume_mark_rc,
  'lumen/translucency-volume/spatial-filter': W_lumen_translucency_volume_spatial_filter,
  'lumen/translucency-volume/trace-hwrt': W_lumen_translucency_volume_trace_hwrt,
  'lumen/surface-cache/batch-direct': W_lumen_surface_cache_batch_direct,
  'lumen/surface-cache/build-light-tiles': W_lumen_surface_cache_build_light_tiles,
  'lumen/surface-cache/build-priority-hist': W_lumen_surface_cache_build_priority_hist,
  'lumen/surface-cache/build-update-list': W_lumen_surface_cache_build_update_list,
  'lumen/surface-cache/clear-update-ctx': W_lumen_surface_cache_clear_update_ctx,
  'lumen/surface-cache/combine': W_lumen_surface_cache_combine,
  'lumen/surface-cache/common': W_lumen_surface_cache_common,
  'lumen/surface-cache/direct-common': W_lumen_surface_cache_direct_common,
  'lumen/surface-cache/direct-hwrt': W_lumen_surface_cache_direct_hwrt,
  'lumen/surface-cache/feedback-compact': W_lumen_surface_cache_feedback_compact,
  'lumen/common/world-light-grid-inject': W_lumen_common_world_light_grid_inject,
  'lumen/surface-cache/final-sampling': W_lumen_surface_cache_final_sampling,
  'lumen/surface-cache/radiosity-filter': W_lumen_surface_cache_radiosity_filter,
  'lumen/surface-cache/radiosity-integrate': W_lumen_surface_cache_radiosity_integrate,
  'lumen/surface-cache/radiosity-to-sh': W_lumen_surface_cache_radiosity_to_sh,
  'lumen/surface-cache/radiosity-trace': W_lumen_surface_cache_radiosity_trace,
  'lumen/surface-cache/select-bucket': W_lumen_surface_cache_select_bucket,
  'lumen/surface-cache/shadow-mask-atten': W_lumen_surface_cache_shadow_mask_atten,
  'lumen/surface-cache/splice-tiles': W_lumen_surface_cache_splice_tiles,
  'lumen/surface-cache/tile-depth-ranges': W_lumen_surface_cache_tile_depth_ranges,
  'material/decal/deferred-view-struct': W_material_decal_deferred_view_struct,
  'material/oit/accumulate-helpers': W_material_oit_accumulate_helpers,
  'material/oit/base-build-oit4-bgl-vertex': W_material_oit_base_build_oit4_bgl_vertex,
  'material/oit/base-tangent': W_material_oit_base_tangent,
  'material/oit/dispatch-helper': W_material_oit_dispatch_helper,
  'material/oit/fs-oit': W_material_oit_fs_oit,
  'material/oit/ltc-eval': W_material_oit_ltc_eval,
  'material/oit/lumen-eval-fs-oit': W_material_oit_lumen_eval_fs_oit,
  'material/oit/lumen-eval-subsurface': W_material_oit_lumen_eval_subsurface,
  'material/oit/planar-eval': W_material_oit_planar_eval,
  'material/oit/skin': W_material_oit_skin,
  'material/oit/uniform-oit-shared-structs': W_material_oit_uniform_oit_shared_structs,
  'material/standard/actual': W_material_standard_actual,
  'material/standard/build-compact-vs-out-struct': W_material_standard_build_compact_vs_out_struct,
  'material/standard/build-forward-indirect-and-finish':
    W_material_standard_build_forward_indirect_and_finish,
  'material/standard/build-vs-out-and-uv-unpack': W_material_standard_build_vs_out_and_uv_unpack,
  'material/standard/clearcoat': W_material_standard_clearcoat,
  'material/standard/env-lookup-clearcoat': W_material_standard_env_lookup_clearcoat,
  'material/standard/env-lookup-planar-refl': forwardViewTemplate(
    W_material_standard_env_lookup_planar_refl,
  ),
  'material/standard/eval-compressed-skin-matrix': W_material_standard_eval_compressed_skin_matrix,
  'material/standard/expected': W_material_standard_expected,
  'material/standard/extra-uv-input-block': W_material_standard_extra_uv_input_block,
  'material/standard/extra-uv-inputs': W_material_standard_extra_uv_inputs,
  'material/standard/extra-uv-struct-build-vs-out-and-uv-unpack':
    W_material_standard_extra_uv_struct_build_vs_out_and_uv_unpack,
  'material/standard/extra-uv-struct-standard-material':
    W_material_standard_extra_uv_struct_standard_material,
  'material/standard/extra-uvs-build-compact-vs-out-struct':
    W_material_standard_extra_uvs_build_compact_vs_out_struct,
  'material/standard/extra-uvs-velocity': W_material_standard_extra_uvs_velocity,
  'material/standard/finish-hook': W_material_standard_finish_hook,
  'material/standard/frame-time-expr': W_material_standard_frame_time_expr,
  'material/standard/fx-tpl-10': W_material_standard_fx_tpl_10,
  'material/standard/fx-tpl-11': W_material_standard_fx_tpl_11,
  'material/standard/indirect': W_material_standard_indirect,
  'material/standard/is-filter-transmission': W_material_standard_is_filter_transmission,
  'material/standard/is-filter-world-pos': W_material_standard_is_filter_world_pos,
  'material/standard/lit-hdr': W_material_standard_lit_hdr,
  'material/standard/lobes/base-build-fragment-uv-setup':
    W_material_standard_lobes_base_build_fragment_uv_setup,
  'material/standard/lobes/base-eval': W_material_standard_lobes_base_eval,
  'material/standard/lobes/base-parallax': W_material_standard_lobes_base_parallax,
  'material/standard/lobes/base-tangent': W_material_standard_lobes_base_tangent,
  'material/standard/lobes/base-world-pos': W_material_standard_lobes_base_world_pos,
  'material/standard/lobes/build-per-light-direct-evaluation':
    W_material_standard_lobes_build_per_light_direct_evaluation,
  'material/standard/lobes/build-vertex-displacement-block':
    W_material_standard_lobes_build_vertex_displacement_block,
  'material/standard/lobes/built': W_material_standard_lobes_built,
  'material/standard/lobes/bump-block': W_material_standard_lobes_bump_block,
  'material/standard/lobes/cc-normal-block-clearcoat':
    W_material_standard_lobes_cc_normal_block_clearcoat,
  'material/standard/lobes/cc-normal-block-sheen': W_material_standard_lobes_cc_normal_block_sheen,
  'material/standard/lobes/clearcoat': W_material_standard_lobes_clearcoat,
  'material/standard/lobes/compact-standard-material-lobes':
    W_material_standard_lobes_compact_standard_material_lobes,
  'material/standard/lobes/default-helper': W_material_standard_lobes_default_helper,
  'material/standard/lobes/extra-bits': W_material_standard_lobes_extra_bits,
  'material/standard/lobes/far-expr': W_material_standard_lobes_far_expr,
  'material/standard/lobes/foliage-diffuse-transmission':
    W_material_standard_lobes_foliage_diffuse_transmission,
  'material/standard/lobes/gbuffer-temporal-assign':
    W_material_standard_lobes_gbuffer_temporal_assign,
  'material/standard/lobes/has-subsurface-anisotropy':
    W_material_standard_lobes_has_subsurface_anisotropy,
  'material/standard/lobes/has-subsurface-build-per-light-direct-evaluation':
    W_material_standard_lobes_has_subsurface_build_per_light_direct_evaluation,
  'material/standard/lobes/has-subsurface-sheen': W_material_standard_lobes_has_subsurface_sheen,
  'material/standard/lobes/hlobes': W_material_standard_lobes_hlobes,
  'material/standard/lobes/ident': W_material_standard_lobes_ident,
  'material/standard/lobes/pack-rgba8-unorm-u32': W_material_standard_lobes_pack_rgba8_unorm_u32,
  'material/standard/lobes/plan': W_material_standard_lobes_plan,
  'material/standard/lobes/rgba-mode': W_material_standard_lobes_rgba_mode,
  'material/standard/lobes/sample-expr': W_material_standard_lobes_sample_expr,
  'material/standard/lobes/shadow-lit-alpha-clip': forwardViewTemplate(
    W_material_standard_lobes_shadow_lit_alpha_clip,
  ),
  'material/standard/lobes/shadow-lit-world-pos': W_material_standard_lobes_shadow_lit_world_pos,
  'material/standard/lobes/sheen': W_material_standard_lobes_sheen,
  'material/standard/lobes/smp-ident-build-group1-declarations':
    W_material_standard_lobes_smp_ident_build_group1_declarations,
  'material/standard/lobes/smp-ident-build-vertex-displacement-block':
    W_material_standard_lobes_smp_ident_build_vertex_displacement_block,
  'material/standard/lobes/subsurface-build-shared-compact-gbuffer-assign':
    W_material_standard_lobes_subsurface_build_shared_compact_gbuffer_assign,
  'material/standard/lobes/subsurface-transmission':
    W_material_standard_lobes_subsurface_transmission,
  'material/standard/lobes/surf-in': W_material_standard_lobes_surf_in,
  'material/standard/lobes/tri-block-parallax': W_material_standard_lobes_tri_block_parallax,
  'material/standard/lobes/tri-block-world-pos': W_material_standard_lobes_tri_block_world_pos,
  'material/standard/lobes/triplanar-eval-tier1-slot-uv':
    W_material_standard_lobes_triplanar_eval_tier1_slot_uv,
  'material/standard/lobes/triplanar-sample-triplanar-biased':
    W_material_standard_lobes_triplanar_sample_triplanar_biased,
  'material/standard/lobes/uniform': W_material_standard_lobes_uniform,
  'material/standard/loc-build-compact-vs-out-struct':
    W_material_standard_loc_build_compact_vs_out_struct,
  'material/standard/loc-world-pos': W_material_standard_loc_world_pos,
  'material/standard/forward-directional': forwardViewTemplate(
    W_material_standard_forward_directional,
  ),
  'material/standard/forward-local': W_material_standard_forward_local,
  'material/standard/forward-radiance': W_material_standard_forward_radiance,
  'material/standard/normal-tangent-inputs-build-vertex-frame-decode-and':
    W_material_standard_normal_tangent_inputs_build_vertex_frame_decode_and,
  'material/standard/normal-tangent-inputs-float': W_material_standard_normal_tangent_inputs_float,
  'material/standard/normal-tangent-inputs-key-tangent-frame32':
    W_material_standard_normal_tangent_inputs_key_tangent_frame32,
  'material/standard/opaque-fog-expr': forwardViewTemplate(W_material_standard_opaque_fog_expr),
  'material/standard/per-light': W_material_standard_per_light,
  'material/standard/reconstruct-world-bitangent': W_material_standard_reconstruct_world_bitangent,
  'material/standard/shadow-clip': W_material_standard_shadow_clip,
  'material/standard/shadow-clip-and-alpha': W_material_standard_shadow_clip_and_alpha,
  'material/standard/skin-inputs-u32': W_material_standard_skin_inputs_u32,
  'material/standard/skin-matrix-u32': W_material_standard_skin_matrix_u32,
  'material/standard/ssao-ssr-block': forwardViewTemplate(W_material_standard_ssao_ssr_block),
  'material/standard/ssr-helper': W_material_standard_ssr_helper,
  'material/standard/tangent-build-vertex-frame-decode-and-uv-init':
    W_material_standard_tangent_build_vertex_frame_decode_and_uv_init,
  'material/standard/tangent-standard-material': W_material_standard_tangent_standard_material,
  'material/standard/tier1': W_material_standard_tier1,
  'material/standard/transmission': W_material_standard_transmission,
  'material/standard/unfogged-opaque': W_material_standard_unfogged_opaque,
  'material/standard/unpack-vs-uvs': W_material_standard_unpack_vs_uvs,
  'material/standard/vs-out-local-pos': W_material_standard_vs_out_local_pos,
  'material/standard/world-pos': W_material_standard_world_pos,
  'pbr/shared/bindings-body': W_pbr_shared_bindings_body,
  'pbr/shared/build-kernel-unbiased-shadow-cull': W_pbr_shared_build_kernel_unbiased_shadow_cull,
  'pbr/shared/channel-filter': W_pbr_shared_channel_filter,
  'pbr/shared/cloud-shadow': forwardViewTemplate(W_pbr_shared_cloud_shadow),
  'pbr/shared/cluster-lookup': W_pbr_shared_cluster_lookup,
  'pbr/shared/contact-block': W_pbr_shared_contact_block,
  'pbr/shared/contact-shadow-mask': W_pbr_shared_contact_shadow_mask,
  'pbr/shared/contact-shadow-route-a': W_pbr_shared_contact_shadow_route_a,
  'pbr/shared/contact-shadow-route-b': W_pbr_shared_contact_shadow_route_b,
  'pbr/shared/debug-view-uniform': W_pbr_shared_debug_view_uniform,
  'pbr/shared/decay-block': W_pbr_shared_decay_block,
  'pbr/shared/deform-block': W_pbr_shared_deform_block,
  'pbr/shared/rigid-surface-alpha': W_pbr_shared_rigid_surface_alpha,
  'pbr/shared/depth-material-alpha': W_pbr_shared_depth_material_alpha,
  'pbr/shared/dir-shadow-setup': forwardViewTemplate(W_pbr_shared_dir_shadow_setup),
  'pbr/shared/direct-output-encode': forwardViewTemplate(W_pbr_shared_direct_output_encode),
  'pbr/shared/dist': W_pbr_shared_dist,
  'pbr/shared/eval-view-light-probes': W_pbr_shared_eval_view_light_probes,
  'pbr/shared/forward-sun-shadow-eval': W_pbr_shared_forward_sun_shadow_eval,
  'pbr/shared/fullscreen-output': W_pbr_shared_fullscreen_output,
  'pbr/shared/fullscreen-vertex': W_pbr_shared_fullscreen_vertex,
  'pbr/shared/fx-tpl-0': W_pbr_shared_fx_tpl_0,
  'pbr/shared/brdf-anisotropy': W_pbr_shared_brdf_anisotropy,
  'pbr/shared/brdf-sheen': W_pbr_shared_brdf_sheen,
  'pbr/shared/brdf-extended': W_pbr_shared_brdf_extended,
  'pbr/shared/brdf-sheen-lighting': W_pbr_shared_brdf_sheen_lighting,
  'pbr/shared/brdf-base': W_pbr_shared_brdf_base,
  'pbr/shared/brdf-direct-sheen': W_pbr_shared_brdf_direct_sheen,
  'pbr/shared/brdf-direct-coat': W_pbr_shared_brdf_direct_coat,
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
  'pbr/shared/direct-radiance': W_pbr_shared_direct_radiance,
  'pbr/shared/forward-directional': W_pbr_shared_forward_directional,
  'pbr/shared/forward-local': W_pbr_shared_forward_local,
  'pbr/shared/world-pos': W_pbr_shared_world_pos,
  'post/bloom/prefilter': W_post_bloom_prefilter,
  'post/lens/chromatic-aberration': W_post_lens_chromatic_aberration,
  'post/lens/effects': W_post_lens_effects,
  'post/lens/flare-blur': W_post_lens_flare_blur,
  'post/lens/flare-common': W_post_lens_flare_common,
  'post/lens/flare-composite': W_post_lens_flare_composite,
  'post/lens/flare-composite-common': W_post_lens_flare_composite_common,
  'post/lens/flare-prefilter': W_post_lens_flare_prefilter,
  'post/lens/flare-with-bloom': W_post_lens_flare_with_bloom,
  'post/lens/fx-tpl-0': W_post_lens_fx_tpl_0,
  'post/lens/group1-fullscreen-header': W_post_lens_group1_fullscreen_header,
  'post/lens/group1-fullscreen-nosampler-header': W_post_lens_group1_fullscreen_nosampler_header,
  'post/lens/group1-fullscreen-vs': W_post_lens_group1_fullscreen_vs,
  'post/motion-blur/depth-dims-fragment': W_post_motion_blur_depth_dims_fragment,
  'post/motion-blur/depth-dims-velocity': W_post_motion_blur_depth_dims_velocity,
  'post/motion-blur/fragment': W_post_motion_blur_fragment,
  'post/motion-blur/read-tile-mask': W_post_motion_blur_read_tile_mask,
  'post/motion-blur/uniform-header': W_post_motion_blur_uniform_header,
  'post/shared/abort-stmt': W_post_shared_abort_stmt,
  'post/shared/baked-composite-surface-decode': W_post_shared_baked_composite_surface_decode,
  'post/shared/build-composite-decode-surface': W_post_shared_build_composite_decode_surface,
  'post/shared/build-occlusion-first-test-main': W_post_shared_build_occlusion_first_test_main,
  'post/shared/compact': W_post_shared_compact,
  'post/shared/gbuffer-normal-decode-float': W_post_shared_gbuffer_normal_decode_float,
  'post/shared/gbuffer-normal-decode-packed': W_post_shared_gbuffer_normal_decode_packed,
  'post/shared/gbuffer-textured-sample': W_post_shared_gbuffer_textured_sample,
  'post/shared/gbuffer-untextured-sample': W_post_shared_gbuffer_untextured_sample,
  'post/shared/normal-perturb-block': W_post_shared_normal_perturb_block,
  'post/shared/visible-surface-expr': W_post_shared_visible_surface_expr,
  'post/shared/vs-extra': W_post_shared_vs_extra,
  'post/taa/depth-dims': W_post_taa_depth_dims,
  'post/tsr/translucent-response-common': W_post_tsr_translucent_response_common,
  'post/tsr/translucent-response-compute': W_post_tsr_translucent_response_compute,
  'post/tsr/translucent-response-fragment': W_post_tsr_translucent_response_fragment,
  'reflections/hzb-ssr/build-ssr-compose-compact': W_reflections_hzb_ssr_build_ssr_compose_compact,
  'reflections/hzb-ssr/build-ssr-compose-fragment':
    W_reflections_hzb_ssr_build_ssr_compose_fragment,
  'reflections/hzb-ssr/fs-ssr-compose-compact': W_reflections_hzb_ssr_fs_ssr_compose_compact,
  'reflections/hzb-ssr/fs-ssr-compose-fragment-compact':
    W_reflections_hzb_ssr_fs_ssr_compose_fragment_compact,
  'reflections/hzb-ssr/ssr-fullscreen-vs': W_reflections_hzb_ssr_ssr_fullscreen_vs,
  'reflections/hzb-ssr/ssr-reflection-mip-fragment':
    W_reflections_hzb_ssr_ssr_reflection_mip_fragment,
  'reflections/hzb-ssr/ssr-temporal-fragment': W_reflections_hzb_ssr_ssr_temporal_fragment,
  'reflections/hzb-ssr/ssr-trace-fragment': W_reflections_hzb_ssr_ssr_trace_fragment,
  'reflections/hzb-ssr/ssr-trace-fragment-compact':
    W_reflections_hzb_ssr_ssr_trace_fragment_compact,
  'reflections/hzb-ssr/with-compact-build-ssr-trace-compact-compute':
    W_reflections_hzb_ssr_with_compact_build_ssr_trace_compact_compute,
  'reflections/hzb-ssr/with-compact-ssr-trace-compact':
    W_reflections_hzb_ssr_with_compact_ssr_trace_compact,
  'reflections/planar/depth-prefilter': W_reflections_planar_depth_prefilter,
  'reflections/planar/mip-downsample': W_reflections_planar_mip_downsample,
  'reflections/ssgi/depth-dims': W_reflections_ssgi_depth_dims,
  'reflections/ssgi/fullscreen-vs': W_reflections_ssgi_fullscreen_vs,
  'reflections/ssgi/hzb-helpers': W_reflections_ssgi_hzb_helpers,
  'reflections/ssgi/multi-bounce-ao': W_reflections_ssgi_multi_bounce_ao,
  'reflections/ssgi/reconstruct-view-pos-from-linear-dist':
    W_reflections_ssgi_reconstruct_view_pos_from_linear_dist,
  'reflections/ssgi/sample-step-view-pos': W_reflections_ssgi_sample_step_view_pos,
  'shadows/capsule/depth-dims': W_shadows_capsule_depth_dims,
  'shadows/capsule/shadow-fallback-uniform': W_shadows_capsule_shadow_fallback_uniform,
  'shadows/forward-screen/build-forward-screen-shadow-receiver':
    W_shadows_forward_screen_build_forward_screen_shadow_receiver,
  'shadows/forward-screen/clip-planes-guard': W_shadows_forward_screen_clip_planes_guard,
  'shadows/forward-screen/compose': W_shadows_forward_screen_compose,
  'shadows/forward-screen/data-basepass-helpers': W_shadows_forward_screen_data_basepass_helpers,
  'shadows/forward-screen/extra-field': W_shadows_forward_screen_extra_field,
  'shadows/forward-screen/forward-contact-shadow': W_shadows_forward_screen_forward_contact_shadow,
  'shadows/forward-screen/forward-depth-position-only':
    W_shadows_forward_screen_forward_depth_position_only,
  'shadows/forward-screen/forward-shadow-projection':
    W_shadows_forward_screen_forward_shadow_projection,
  'shadows/forward-screen/fsd-depth-surface-reconstruct':
    W_shadows_forward_screen_fsd_depth_surface_reconstruct,
  'shadows/forward-screen/fsd-fullscreen-triangle':
    W_shadows_forward_screen_fsd_fullscreen_triangle,
  'shadows/forward-screen/full-filter-expr': W_shadows_forward_screen_full_filter_expr,
  'shadows/forward-screen/mat-expr': W_shadows_forward_screen_mat_expr,
  'shadows/forward-screen/projected-screen-shadow-channel':
    W_shadows_forward_screen_projected_screen_shadow_channel,
  'shadows/forward-screen/route-a-directional-and-contact':
    W_shadows_forward_screen_route_a_directional_and_contact,
  'shadows/forward-screen/route-a-fullscreen-and-depth':
    W_shadows_forward_screen_route_a_fullscreen_and_depth,
  'shadows/forward-screen/route-a-point-fragments':
    W_shadows_forward_screen_route_a_point_fragments,
  'shadows/forward-screen/route-a-punctual-common':
    W_shadows_forward_screen_route_a_punctual_common,
  'shadows/forward-screen/route-a-structs-and-inline-ssao':
    W_shadows_forward_screen_route_a_structs_and_inline_ssao,
  'shadows/forward-screen/sphere-proxy-tables': W_shadows_forward_screen_sphere_proxy_tables,
  'shadows/forward-screen/vs-deform': W_shadows_forward_screen_vs_deform,
  'shadows/forward-screen/vs-scene-index': W_shadows_forward_screen_vs_scene_index,
  'shadows/hwrt-dir-shadow-filter': W_shadows_hwrt_dir_shadow_filter,
  'shadows/hwrt-dir-shadow-trace': W_shadows_hwrt_dir_shadow_trace,
  'vfx/billboard': W_vfx_billboard,
  'vfx/billboard-fragment': W_vfx_billboard_fragment,
  'vfx/billboard-vb': W_vfx_billboard_vb,
  'vfx/simulate': W_vfx_simulate,
} as const;
