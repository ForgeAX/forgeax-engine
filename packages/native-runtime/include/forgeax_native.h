// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x31bb05006a874002

#ifndef FORGEAX_NATIVE_H
#define FORGEAX_NATIVE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FORGEAX_NATIVE_ABI_VERSION 2u
#define FORGEAX_NATIVE_ABI_HASH UINT64_C(0x31bb05006a874002)

typedef struct ForgeaxByteSlice {
  const uint8_t* ptr;
  size_t len;
} ForgeaxByteSlice;

typedef struct ForgeaxOwnedBytes {
  uint8_t* ptr;
  size_t len;
  void* release_ctx;
} ForgeaxOwnedBytes;

uint32_t forgeax_native_abi_version(void);
uint64_t forgeax_native_abi_hash(void);
ForgeaxByteSlice forgeax_native_last_error(void);
void forgeax_native_bytes_release(void* release_ctx);

// Android zero-unpack APK AssetManager registration (AAssetManager* as void*).
void forgeax_vfs_set_android_asset_manager(void* asset_manager);

int32_t forgeax_runtime_version(ForgeaxOwnedBytes* out_value);
int32_t forgeax_runtime_features_json(ForgeaxOwnedBytes* out_value);
int32_t forgeax_runtime_configure(ForgeaxByteSlice config_json);
int32_t forgeax_kernel_create(uint32_t max_in_flight, ForgeaxByteSlice window_options_json, uint64_t* out_value);
int32_t forgeax_kernel_create_offscreen(uint64_t kernel, uint64_t* out_value);
int32_t forgeax_kernel_import_offscreen_texture(uint64_t kernel, uint64_t source, uint32_t texture, uint32_t* out_value);
int32_t forgeax_kernel_dispose(uint64_t kernel);
int32_t forgeax_kernel_poll_window_events(uint64_t kernel, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_resize_window(uint64_t kernel, uint32_t width, uint32_t height);
int32_t forgeax_kernel_window_facts_json(uint64_t kernel, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_set_window_fullscreen(uint64_t kernel, uint8_t enabled, uint8_t* out_value);
int32_t forgeax_kernel_request_redraw(uint64_t kernel);
int32_t forgeax_kernel_set_pointer_lock(uint64_t kernel, uint8_t locked, uint8_t* out_value);
int32_t forgeax_kernel_set_ime_area(uint64_t kernel, uint8_t has_area, double x, double y, double w, double h, uint32_t* out_value);
int32_t forgeax_kernel_create_mesh(uint64_t kernel, ForgeaxByteSlice desc_json, ForgeaxByteSlice vertex_bytes, ForgeaxByteSlice index_bytes, uint32_t* out_value);
int32_t forgeax_kernel_set_mesh_external_vertex_buffer(uint64_t kernel, uint32_t id, uint32_t buffer_id);
int32_t forgeax_kernel_update_mesh_vertices(uint64_t kernel, uint32_t id, ForgeaxByteSlice bytes);
int32_t forgeax_kernel_update_mesh_indices(uint64_t kernel, uint32_t id, ForgeaxByteSlice bytes, uint32_t byte_offset);
int32_t forgeax_kernel_update_mesh_submeshes(uint64_t kernel, uint32_t id, ForgeaxByteSlice submeshes_json);
int32_t forgeax_kernel_destroy_mesh(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_create_texture(uint64_t kernel, ForgeaxByteSlice desc_json, ForgeaxByteSlice initial_bytes, uint32_t* out_value);
int32_t forgeax_kernel_destroy_texture(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_create_dynamic_texture(uint64_t kernel, uint32_t width, uint32_t height, uint32_t format_code, uint32_t* out_value);
int32_t forgeax_kernel_upload_dynamic_texture(uint64_t kernel, uint32_t id, uint32_t revision, uint32_t width, uint32_t height, ForgeaxByteSlice bytes, uint8_t async_upload, uint8_t* out_value);
int32_t forgeax_kernel_destroy_dynamic_texture(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_create_buffer(uint64_t kernel, ForgeaxByteSlice desc_json, ForgeaxByteSlice initial_bytes, uint32_t* out_value);
int32_t forgeax_kernel_write_buffer(uint64_t kernel, uint32_t id, uint32_t offset, ForgeaxByteSlice bytes);
int32_t forgeax_kernel_destroy_buffer(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_create_sampler(uint64_t kernel, ForgeaxByteSlice desc_json, uint32_t* out_value);
int32_t forgeax_kernel_destroy_sampler(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_register_shader_program(uint64_t kernel, ForgeaxByteSlice desc_json, uint32_t* out_value);
int32_t forgeax_kernel_destroy_shader_program(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_create_material(uint64_t kernel, ForgeaxByteSlice desc_json, ForgeaxByteSlice param_bytes, uint32_t* out_value);
int32_t forgeax_kernel_update_material_params(uint64_t kernel, uint32_t id, ForgeaxByteSlice param_bytes);
int32_t forgeax_kernel_destroy_material(uint64_t kernel, uint32_t id);
int32_t forgeax_kernel_set_skin_joints(uint64_t kernel, uint32_t slot_offset, ForgeaxByteSlice joint_bytes);
int32_t forgeax_kernel_supports_scene_4bgl(uint64_t kernel, uint8_t* out_value);
int32_t forgeax_kernel_commit_scene_delta(uint64_t kernel, ForgeaxByteSlice bytes, uint32_t* out_value);
int32_t forgeax_kernel_begin_frame(uint64_t kernel, uint64_t frame_id, uint32_t width, uint32_t height);
int32_t forgeax_kernel_cull_json(uint64_t kernel, ForgeaxByteSlice view_proj_bytes, double cam_x, double cam_y, double cam_z, uint32_t layer_mask, uint32_t flags, double lod_bias, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_submit_frame_sync_json(uint64_t kernel, ForgeaxByteSlice cmd_bytes, ForgeaxByteSlice uniform_bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_enqueue_frame(uint64_t kernel, uint64_t frame_id, uint32_t width, uint32_t height, ForgeaxByteSlice culls_bytes, ForgeaxByteSlice cmd_bytes, ForgeaxByteSlice uniform_bytes, ForgeaxByteSlice delta_bytes);
int32_t forgeax_kernel_finish_frame_json(uint64_t kernel, uint8_t wait, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_submit_pipelined_frame_async(uint64_t kernel, uint64_t frame_id, uint32_t width, uint32_t height, ForgeaxByteSlice delta_bytes, ForgeaxByteSlice culls_bytes, ForgeaxByteSlice cmd_bytes, ForgeaxByteSlice uniform_bytes, uint64_t* out_value);
int32_t forgeax_kernel_readback_pool_texture(uint64_t kernel, uint32_t slot_id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_readback_buffer(uint64_t kernel, uint32_t buf_id, uint32_t offset, uint32_t size, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_begin_read_buffer(uint64_t kernel, uint32_t buf_id, uint32_t size, uint32_t* out_value);
int32_t forgeax_kernel_poll_read_buffer(uint64_t kernel, uint32_t ticket_id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_readback_ticket(uint64_t kernel, uint32_t ticket_id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_flush(uint64_t kernel);
int32_t forgeax_kernel_trim_pool_textures(uint64_t kernel, uint64_t* out_value);
int32_t forgeax_kernel_recover_device(uint64_t kernel, uint64_t* out_value);
int32_t forgeax_kernel_stats_json(uint64_t kernel, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_set_pass_labels(uint64_t kernel, ForgeaxByteSlice labels_json);
int32_t forgeax_kernel_enable_pass_timing(uint64_t kernel, uint32_t max_passes, uint32_t max_frames, uint8_t* out_value);
int32_t forgeax_kernel_take_pass_timing_json(uint64_t kernel, ForgeaxOwnedBytes* out_value);
int32_t forgeax_kernel_arm_rhi_capture(uint64_t kernel, ForgeaxByteSlice options_json, uint64_t* out_value);
int32_t forgeax_kernel_take_rhi_capture(uint64_t kernel, uint64_t capture_id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_rhi_replay_open(ForgeaxByteSlice tape_bytes, uint64_t* out_value);
int32_t forgeax_rhi_replay_info_json(uint64_t session, ForgeaxOwnedBytes* out_value);
int32_t forgeax_rhi_replay_read_resources(uint64_t session, ForgeaxByteSlice request_json, ForgeaxOwnedBytes* out_value);
int32_t forgeax_rhi_replay_time_frame(uint64_t session, ForgeaxByteSlice options_json, ForgeaxOwnedBytes* out_value);
int32_t forgeax_rhi_replay_close(uint64_t session);
int32_t forgeax_canvas2d_create(uint32_t width, uint32_t height, uint64_t* out_value);
int32_t forgeax_canvas2d_dispose(uint64_t canvas);
int32_t forgeax_canvas2d_flush_commands(uint64_t canvas, ForgeaxByteSlice cmd_bytes, uint64_t* out_value);
int32_t forgeax_canvas2d_measure_text(uint64_t canvas, ForgeaxByteSlice text, double* out_value);
int32_t forgeax_canvas2d_get_image_data(uint64_t canvas, int32_t sx, int32_t sy, uint32_t sw, uint32_t sh, ForgeaxOwnedBytes* out_value);
int32_t forgeax_canvas2d_put_image_data(uint64_t canvas, ForgeaxByteSlice rgba, uint32_t w, uint32_t h, int32_t dx, int32_t dy);
int32_t forgeax_canvas2d_encode_png_data_url(uint64_t canvas, ForgeaxOwnedBytes* out_value);
int32_t forgeax_canvas2d_upload_to_kernel(uint64_t canvas, uint64_t kernel, uint32_t tex_id, uint32_t revision, uint64_t last_uploaded_rev, uint64_t* out_value);
int32_t forgeax_ui_create(ForgeaxByteSlice html, uint32_t width, uint32_t height, double scale, ForgeaxByteSlice font_bytes, ForgeaxByteSlice font_family, ForgeaxByteSlice base_url, uint64_t* out_value);
int32_t forgeax_ui_dispose(uint64_t doc);
int32_t forgeax_ui_add_font(uint64_t doc, ForgeaxByteSlice font_bytes, ForgeaxByteSlice family_name);
int32_t forgeax_ui_resource_response(uint64_t doc, uint32_t id, ForgeaxByteSlice bytes);
int32_t forgeax_ui_batch_geometry(uint64_t doc, ForgeaxByteSlice node_ids_bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_layout_version(uint64_t doc, double* out_value);
int32_t forgeax_ui_rect(uint64_t doc, uint64_t id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_scroll_metrics(uint64_t doc, uint64_t id, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_hit(uint64_t doc, double x, double y, uint64_t* out_value);
int32_t forgeax_ui_focused(uint64_t doc, uint64_t* out_value);
int32_t forgeax_ui_active_modal(uint64_t doc, uint64_t* out_value);
int32_t forgeax_ui_can_focus(uint64_t doc, uint64_t id, uint8_t* out_value);
int32_t forgeax_ui_touch_pan_axes(uint64_t doc, uint64_t id, uint32_t* out_value);
int32_t forgeax_ui_has_detached_candidates(uint64_t doc, uint8_t* out_value);
int32_t forgeax_ui_collect_detached(uint64_t doc, ForgeaxByteSlice retained_ids_bytes, uint32_t* out_value);
int32_t forgeax_ui_query_selector_all(uint64_t doc, uint64_t scope, ForgeaxByteSlice selector, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_matches_selector(uint64_t doc, uint64_t id, ForgeaxByteSlice selector, uint8_t* out_value);
int32_t forgeax_ui_needs_clock_tick(uint64_t doc, uint8_t* out_value);
int32_t forgeax_ui_next_animation_wake_ms(uint64_t doc, double* out_value);
int32_t forgeax_ui_apply_mutations(uint64_t doc, ForgeaxByteSlice mutation_bytes, uint32_t* out_value);
int32_t forgeax_ui_query_json(uint64_t doc, ForgeaxByteSlice op, ForgeaxByteSlice args_json, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_paint_rgba(uint64_t doc, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_paint_into_kernel(uint64_t doc, uint64_t kernel, uint32_t tex_id, uint32_t revision, uint8_t backdrop, uint8_t* out_value);
int32_t forgeax_ui_paint_profile_json(uint64_t doc, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ui_reset_gpu_image_cache(uint64_t doc);
int32_t forgeax_codec_decode_image_rgba(ForgeaxByteSlice bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_codec_transcode_ktx2_sync(ForgeaxByteSlice bytes, ForgeaxByteSlice target_format, ForgeaxOwnedBytes* out_value);
int32_t forgeax_codec_unpack_native_ktx2_sync(ForgeaxByteSlice bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_codec_zstd_decompress_sync(ForgeaxByteSlice bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_codec_decode_meshopt_sync(uint32_t count, uint32_t stride, ForgeaxByteSlice source, ForgeaxByteSlice mode, ForgeaxByteSlice filter, ForgeaxOwnedBytes* out_value);
int32_t forgeax_codec_decode_draco_sync(ForgeaxByteSlice bytes, ForgeaxByteSlice config_json, ForgeaxOwnedBytes* out_value);
int32_t forgeax_video_open(ForgeaxByteSlice path, uint8_t looping, uint64_t* out_value);
int32_t forgeax_video_poll(uint64_t video, double time_ms, ForgeaxOwnedBytes* out_value);
int32_t forgeax_video_poll_into_texture(uint64_t video, double time_ms, uint64_t kernel, uint32_t tex_id, uint32_t revision, ForgeaxOwnedBytes* out_value);
int32_t forgeax_video_close(uint64_t video);
int32_t forgeax_io_mount_asset_root(ForgeaxByteSlice path);
int32_t forgeax_io_mount_data_root(ForgeaxByteSlice path);
int32_t forgeax_io_read_asset(ForgeaxByteSlice rel_path, ForgeaxOwnedBytes* out_value);
int32_t forgeax_io_asset_exists(ForgeaxByteSlice rel_path, uint8_t* out_value);
int32_t forgeax_io_read_data(ForgeaxByteSlice rel_path, ForgeaxOwnedBytes* out_value);
int32_t forgeax_io_write_data_atomic(ForgeaxByteSlice rel_path, ForgeaxByteSlice bytes);
int32_t forgeax_io_delete_data(ForgeaxByteSlice rel_path, uint8_t* out_value);
int32_t forgeax_io_list_data_json(ForgeaxByteSlice rel_dir, ForgeaxOwnedBytes* out_value);
int32_t forgeax_io_gzip_compress(ForgeaxByteSlice bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_io_gzip_decompress(ForgeaxByteSlice bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ext_load_library(ForgeaxByteSlice path, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ext_list_json(ForgeaxOwnedBytes* out_value);
int32_t forgeax_ext_has(ForgeaxByteSlice name, uint8_t* out_value);
int32_t forgeax_ext_invoke(ForgeaxByteSlice name, ForgeaxByteSlice method, ForgeaxByteSlice payload, ForgeaxOwnedBytes* out_value);
int32_t forgeax_ext_unregister(ForgeaxByteSlice name, uint8_t* out_value);
int32_t forgeax_xr_probe_capabilities_json(ForgeaxOwnedBytes* out_value);
int32_t forgeax_xr_session_create(ForgeaxByteSlice config_json, uint64_t* out_value);
int32_t forgeax_xr_session_dispose(uint64_t session);
int32_t forgeax_xr_wait_and_poll_frame_fxr1(uint64_t session, ForgeaxOwnedBytes* out_value);
int32_t forgeax_xr_submit_frame_fxs1(uint64_t session, ForgeaxByteSlice submit_bytes, uint32_t* out_value);
int32_t forgeax_xr_set_reference_space(uint64_t session, uint32_t space_kind, uint32_t* out_value);
int32_t forgeax_xr_set_passthrough(uint64_t session, uint8_t enabled, uint32_t* out_value);
int32_t forgeax_xr_trigger_haptics(uint64_t session, uint32_t hand, double amplitude, uint64_t duration_ns, double frequency_hz, uint32_t* out_value);
int32_t forgeax_xr_ui_layer_create(uint64_t session, uint32_t width, uint32_t height, uint64_t* out_value);
int32_t forgeax_xr_ui_layer_destroy(uint64_t session, uint64_t layer);
int32_t forgeax_physics_create_world(uint32_t dim, ForgeaxByteSlice config_json, uint64_t* out_value);
int32_t forgeax_physics_dispose_world(uint64_t world);
int32_t forgeax_physics_exec_batch_fxp1(uint64_t world, ForgeaxByteSlice cmd_bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_physics_query_fxp1(uint64_t world, ForgeaxByteSlice query_bytes, ForgeaxOwnedBytes* out_value);
int32_t forgeax_physics_snapshot(uint64_t world, ForgeaxOwnedBytes* out_value);
int32_t forgeax_physics_restore(uint64_t world, ForgeaxByteSlice bytes, uint8_t* out_value);
int32_t forgeax_physics_capabilities_json(uint64_t world, ForgeaxOwnedBytes* out_value);
int32_t forgeax_naga_call_json(ForgeaxByteSlice request_json, ForgeaxOwnedBytes* out_value);

#ifdef __cplusplus
}
#endif

#endif  // FORGEAX_NATIVE_H
