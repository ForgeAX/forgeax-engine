//! Node-API (napi-rs v3) binding exposing `DedicatedNativeRenderThread` (Rust `kernel-core`
//! + native `wgpu 30` Metal/DX12/Vulkan executor on a dedicated OS thread) to Node.js.
//! Every export uses `catch_unwind` so Rust errors convert cleanly into JS exceptions.

#[cfg(feature = "canvas2d")]
pub mod canvas2d;
#[cfg(feature = "codec")]
pub mod codec_native;
#[cfg(feature = "ui")]
pub mod ui_blitz;
#[cfg(feature = "video")]
pub mod video;

use forgeax_render_kernel_wgpu::{
    DedicatedNativeRenderThread, NativeBufferDesc, NativeCullRequest, NativeKernelError,
    NativeMaterialDesc, NativeMeshDesc, NativeSamplerDesc, NativeShaderProgramDesc,
    NativeSubmeshDesc, NativeTextureDesc,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use crate::window::{JsWindowEvent, JsWindowFacts, KernelNativeWindow, NativeWindowOptions};

fn map_err(err: NativeKernelError) -> Error {
    Error::from_reason(err.to_string())
}

#[napi(object)]
pub struct JsVisibleLight {
    pub light_id: u32,
    pub kind: u32,
    pub cast_shadow: bool,
    pub cascade_count: u32,
    pub screen_coverage: f64,
}

#[napi(object)]
pub struct JsCullSummary {
    pub cull_id: u32,
    pub candidate_count: u32,
    pub visible_opaque_count: u32,
    pub visible_masked_count: u32,
    pub visible_transparent_count: u32,
    pub visible_shadow_caster_count: u32,
    pub visible_bounds_min: Vec<f64>,
    pub visible_bounds_max: Vec<f64>,
    pub visible_lights: Vec<JsVisibleLight>,
}

#[napi(object)]
pub struct JsFrameReceipt {
    pub frame_id: f64,
    pub scene_revision: u32,
    pub submitted_pass_count: u32,
    pub merged_pass_count: u32,
    pub submitted_draw_count: u32,
    pub submitted_scene_draw_count: u32,
    pub submitted_triangle_count: f64,
    pub submitted_indirect_count: u32,
    pub pending_pipeline_count: u32,
    pub first_missing_object_id: u32,
    pub first_missing_submesh: u32,
    pub pool_texture_count: u32,
    pub pool_allocations: u32,
    pub pool_reuses: u32,
    pub executed_passes: u32,
    pub plan_us: f64,
    pub encode_submit_us: f64,
    pub resolved_physical_commands: Uint32Array,
    pub submitted_bitmap: Uint32Array,
}

#[napi(object)]
pub struct JsReadbackTexture {
    pub width: u32,
    pub height: u32,
    pub pixels: Buffer,
}

#[napi(object)]
pub struct JsReadbackTicket {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub pixels: Buffer,
}

#[napi(object)]
pub struct JsSurfaceCacheStats {
    pub atlas_size: u32,
    pub mesh_cards_count: u32,
    pub cards_count: u32,
    pub pages_count: u32,
    pub captured_this_frame: u32,
    pub culled_cards: u32,
    pub downgraded_cards: u32,
    pub evicted_pages: u32,
    pub feedback_requests_received: u32,
    pub feedback_hires_upgrades: u32,
    pub feedback_hires_downgrades: u32,
    pub exposure_epoch_recaches: u32,
    pub occupied_texels: f64,
    pub total_texels: f64,
    pub estimated_atlas_vram_bytes: f64,
    pub atlas_occupancy: f64,
    pub oversubscribed: bool,
}

#[napi(object)]
pub struct JsSkinnedRtStats {
    pub active_pose_count: u32,
    pub skinned_vb_bytes: f64,
    pub total_vertex_dispatches: f64,
    pub total_triangle_dispatches: f64,
    pub total_dynamic_blas_builds: f64,
    pub total_blas_refits: f64,
    pub total_periodic_rebuilds: f64,
    pub total_raw_tri_dispatches: f64,
    pub total_wpo_dispatches: f64,
    pub total_dynamic_blas_skipped: f64,
    pub total_dynamic_primitives_skipped: f64,
}

#[napi(object)]
pub struct JsThreadStats {
    pub submitted_frames: f64,
    pub completed_frames: f64,
    pub last_completed_frame_id: f64,
    pub in_flight_frames: f64,
    pub total_plan_us: f64,
    pub total_encode_submit_us: f64,
    pub last_plan_us: f64,
    pub last_encode_submit_us: f64,
    pub total_sync_gpu_us: f64,
    pub total_encode_us: f64,
    pub total_vello_ui_us: f64,
    pub total_acquire_us: f64,
    pub total_hal_encode_us: f64,
    pub total_submit_us: f64,
    pub total_present_us: f64,
    pub total_gpu_wait_us: f64,
    pub last_sync_gpu_us: f64,
    pub last_encode_us: f64,
    pub last_vello_ui_us: f64,
    pub last_acquire_us: f64,
    pub last_hal_encode_us: f64,
    pub last_submit_us: f64,
    pub last_present_us: f64,
    pub last_gpu_wait_us: f64,
    pub gpu_in_flight_count: u32,
    pub dirty_rows_uploaded: f64,
    pub dirty_range_writes: f64,
    pub material_uploads: f64,
    pub surface_presents: f64,
    pub gpu_memory_bytes: f64,
    pub pool_memory_bytes: f64,
    pub peak_mesh_retiring_bytes: f64,
    pub device_generation: f64,
    pub recovery_count: f64,
    pub surface_format: Option<String>,
    pub adapter_name: String,
    pub backend_name: String,
    pub adapter_driver: String,
    pub adapter_driver_info: String,
    pub texture_compression_bc: bool,
    pub texture_compression_etc2: bool,
    pub texture_compression_astc: bool,
    pub max_texture_array_layers: u32,
    pub shader_f16: bool,
    pub ray_query: bool,
    pub texture_atomic64: bool,
    pub float16_storage_load_mask: u32,
    pub max_blas_primitive_count: u32,
    pub max_blas_geometry_count: u32,
    pub max_tlas_instance_count: u32,
    pub rt_blas_count: u32,
    pub rt_compacted_blas_count: u32,
    pub rt_tlas_instance_count: u32,
    pub rt_far_field_instance_count: u32,
    pub rt_triangle_count: u32,
    pub surface_cache: JsSurfaceCacheStats,
    pub skinned_rt: JsSkinnedRtStats,
}

#[napi]
pub fn native_kernel_version() -> String {
    "forgeax-render-kernel-wgpu/30.0.1".to_owned()
}

#[napi(object)]
pub struct JsDecodedImage {
    pub width: u32,
    pub height: u32,
    pub data: Buffer,
}

/// Decodes PNG or JPEG bytes to tightly packed RGBA8 pixels in Rust (zero WASM, works on iOS `--jitless`).
#[napi(catch_unwind)]
pub fn decode_image_rgba(bytes: Uint8Array) -> Result<JsDecodedImage> {
    let img = image::load_from_memory(bytes.as_ref())
        .map_err(|e| Error::from_reason(format!("decode_image_rgba failed: {e}")))?;
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(JsDecodedImage {
        width,
        height,
        data: Buffer::from(rgba.into_raw()),
    })
}

#[napi]
pub struct NativeRenderKernelHandle {
    // Field drop order is safety-critical: `thread` MUST drop (releasing wgpu::Surface)
    // before `window` drops `Arc<winit::window::Window>`.
    thread: Option<DedicatedNativeRenderThread>,
    window: Option<KernelNativeWindow>,
}

impl NativeRenderKernelHandle {
    fn rt(&self) -> Result<&DedicatedNativeRenderThread> {
        self.thread
            .as_ref()
            .ok_or_else(|| Error::from_reason("NativeRenderKernelHandle has been disposed"))
    }

    pub(crate) fn upload_ui_rgba_async(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    ) -> Result<()> {
        self.rt()?
            .upload_dynamic_texture_async(id, revision, width, height, bytes)
            .map_err(map_err)
    }

    pub(crate) fn init_vello_gpu_pool(
        &self,
        width: u32,
        height: u32,
        slots: usize,
    ) -> Result<
        Vec<(
            forgeax_ui_blitz::vello_gpu::Scene,
            forgeax_ui_blitz::vello_gpu::Resources,
        )>,
    > {
        self.rt()?
            .init_vello_gpu_pool(width, height, slots)
            .map_err(map_err)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn queue_ui_vello_gpu(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        scene: forgeax_ui_blitz::vello_gpu::Scene,
        resources: forgeax_ui_blitz::vello_gpu::Resources,
        ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)>,
        canvas_textures: Vec<u32>,
        backdrop_blur_rects: Vec<forgeax_render_kernel_wgpu::UiBackdropBlurRect>,
        recycle_tx: std::sync::mpsc::Sender<(
            forgeax_ui_blitz::vello_gpu::Scene,
            forgeax_ui_blitz::vello_gpu::Resources,
        )>,
    ) -> Result<()> {
        self.rt()?
            .queue_vello_gpu_ui(
                id,
                revision,
                width,
                height,
                scene,
                resources,
                ext_images,
                canvas_textures,
                backdrop_blur_rects,
                recycle_tx,
            )
            .map_err(map_err)
    }

    pub(crate) fn queue_ui_compositor_raster(
        &self,
        revision: u32,
        pending: forgeax_render_kernel_wgpu::PendingUiCompositorRaster,
    ) -> Result<()> {
        self.rt()?
            .queue_vello_compositor_raster(revision, pending)
            .map_err(map_err)
    }

    pub(crate) fn queue_ui_compositor_only(
        &self,
        id: u32,
        revision: u32,
        plan: forgeax_render_kernel_wgpu::UiCompositorPlan,
    ) -> Result<()> {
        self.rt()?
            .queue_vello_compositor_only(id, revision, plan)
            .map_err(map_err)
    }
}

#[napi]
impl NativeRenderKernelHandle {
    #[napi(constructor, catch_unwind)]
    pub fn new(max_in_flight: Option<u32>, window_options_json: Option<String>) -> Result<Self> {
        crate::abi_impl::init_native_error_logger();
        let depth = max_in_flight.unwrap_or(2) as usize;
        if let Some(win_json) = window_options_json {
            let win_opts: NativeWindowOptions = serde_json::from_str(&win_json)
                .map_err(|e| Error::from_reason(format!("invalid window options: {e}")))?;
            forgeax_render_kernel_wgpu::set_preferred_present_mode_str(
                win_opts.present_mode.as_deref(),
            );
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let (win, thread) = KernelNativeWindow::open_and_spawn(win_opts, depth).map_err(Error::from_reason)?;
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let (win, thread) = {
                let (win, instance, surface, width, height) = KernelNativeWindow::open(win_opts).map_err(Error::from_reason)?;
                let thread = DedicatedNativeRenderThread::spawn_with_surface(
                    &instance, surface, width, height, depth,
                )
                .map_err(map_err)?;
                (win, thread)
            };
            Ok(Self {
                thread: Some(thread),
                window: Some(win),
            })
        } else {
            let thread = DedicatedNativeRenderThread::spawn_headless(depth).map_err(map_err)?;
            Ok(Self {
                thread: Some(thread),
                window: None,
            })
        }
    }

    #[napi(catch_unwind)]
    pub fn create_offscreen<'scope>(&self, env: &'scope Env) -> Result<ClassInstance<'scope, Self>> {
        Self {
            thread: Some(self.rt()?.create_offscreen().map_err(map_err)?),
            window: None,
        }
        .into_instance(env)
    }

    #[napi(catch_unwind)]
    pub fn import_offscreen_texture(&self, source: &NativeRenderKernelHandle, texture: u32) -> Result<u32> {
        self.rt()?.import_offscreen_texture(source.rt()?, texture).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn poll_window_events(&self) -> Result<Vec<JsWindowEvent>> {
        let Some(win) = self.window.as_ref() else {
            return Ok(Vec::new());
        };
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let mut events = win.sync_surface_lifecycle(self.rt()?).map_err(Error::from_reason)?;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let mut events = Vec::new();
        events.extend(win.poll_events().map_err(Error::from_reason)?);
        // Auto-reconfigure swapchain surface on the render thread when OS resizes the window.
        for ev in &events {
            if ev.kind == "resized" {
                if let (Some(w), Some(h)) = (ev.width, ev.height) {
                    if w > 0 && h > 0 {
                        let _ = self.rt()?.resize_surface(w, h);
                    }
                }
            }
        }
        Ok(events)
    }

    #[napi(catch_unwind)]
    pub fn resize_window(&self, width: u32, height: u32) -> Result<()> {
        let (pw, ph) = if let Some(win) = self.window.as_ref() {
            win.resize(width, height).map_err(Error::from_reason)?
        } else {
            (width, height)
        };
        self.rt()?.resize_surface(pw, ph).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn window_size(&self) -> Vec<u32> {
        let (w, h) = self
            .window
            .as_ref()
            .map(|win| win.physical_size())
            .unwrap_or((0, 0));
        vec![w, h]
    }

    #[napi(catch_unwind)]
    pub fn window_facts(&self) -> JsWindowFacts {
        self.window
            .as_ref()
            .map(|win| win.facts())
            .unwrap_or_default()
    }

    #[napi(catch_unwind)]
    pub fn set_window_fullscreen(&self, _enabled: bool) -> bool {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        return false;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        self.window
            .as_ref()
            .is_some_and(|window| window.set_fullscreen(_enabled))
    }

    #[napi(catch_unwind)]
    pub fn request_redraw(&self) {
        if let Some(win) = self.window.as_ref() {
            win.request_redraw();
        }
    }

    #[napi(catch_unwind)]
    pub fn set_pointer_lock(&self, locked: bool) -> bool {
        self.window
            .as_ref()
            .map(|win| win.set_pointer_lock(locked))
            .unwrap_or(false)
    }

    #[napi(catch_unwind)]
    pub fn set_fullscreen(&self, fullscreen: bool) -> bool {
        self.window
            .as_ref()
            .map(|win| win.set_fullscreen(fullscreen))
            .unwrap_or(false)
    }

    #[napi(catch_unwind)]
    pub fn set_ime_area(&self, area: Option<Vec<f64>>) -> u32 {
        let parsed = area.and_then(|v| {
            if v.len() >= 4 {
                Some([v[0], v[1], v[2], v[3]])
            } else {
                None
            }
        });
        self.window
            .as_ref()
            .map(|win| win.set_ime_area(parsed))
            .unwrap_or(0)
    }

    #[napi(catch_unwind)]
    pub fn create_mesh(
        &self,
        desc_json: String,
        vertex_bytes: Uint8Array,
        index_bytes: Option<Uint8Array>,
    ) -> Result<u32> {
        let descriptor: NativeMeshDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid mesh descriptor: {e}")))?;
        self.rt()?
            .create_mesh(
                descriptor,
                vertex_bytes.as_ref().to_vec(),
                index_bytes.map(|b| b.as_ref().to_vec()),
            )
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_mesh_external_vertex_buffer(&self, id: u32, buffer_id: u32) -> Result<()> {
        self.rt()?
            .set_mesh_external_vertex_buffer(id, (buffer_id != 0).then_some(buffer_id))
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn update_mesh_vertices(&self, id: u32, bytes: Uint8Array) -> Result<()> {
        self.rt()?
            .update_mesh_vertices(id, bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn update_mesh_indices(
        &self,
        id: u32,
        bytes: Uint8Array,
        byte_offset: Option<u32>,
    ) -> Result<()> {
        self.rt()?
            .update_mesh_indices(id, bytes.as_ref().to_vec(), byte_offset.unwrap_or(0) as u64)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn update_mesh_submeshes(&self, id: u32, submeshes_json: String) -> Result<()> {
        let submeshes: Vec<NativeSubmeshDesc> = serde_json::from_str(&submeshes_json)
            .map_err(|e| Error::from_reason(format!("invalid submeshes descriptor: {e}")))?;
        self.rt()?
            .update_mesh_submeshes(id, submeshes)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_mesh(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_mesh(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn create_texture(
        &self,
        desc_json: String,
        initial_bytes: Option<Uint8Array>,
    ) -> Result<u32> {
        let descriptor: NativeTextureDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid texture descriptor: {e}")))?;
        self.rt()?
            .create_texture(
                descriptor,
                initial_bytes.map(|b| b.as_ref().to_vec()),
            )
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_texture(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_texture(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn create_dynamic_texture(&self, width: u32, height: u32, format_code: u32) -> Result<u32> {
        self.rt()?
            .create_dynamic_texture(width, height, format_code as u8)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn upload_dynamic_texture(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Uint8Array,
    ) -> Result<bool> {
        self.rt()?
            .upload_dynamic_texture(id, revision, width, height, bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn upload_dynamic_texture_async(
        &self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        bytes: Uint8Array,
    ) -> Result<()> {
        self.rt()?
            .upload_dynamic_texture_async(id, revision, width, height, bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_dynamic_texture(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_dynamic_texture(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn create_buffer(
        &self,
        desc_json: String,
        initial_bytes: Option<Uint8Array>,
    ) -> Result<u32> {
        let descriptor: NativeBufferDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid buffer descriptor: {e}")))?;
        self.rt()?
            .create_buffer(
                descriptor,
                initial_bytes.map(|b| b.as_ref().to_vec()),
            )
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn write_buffer(&self, id: u32, offset: u32, bytes: Uint8Array) -> Result<()> {
        self.rt()?
            .write_buffer(id, offset as u64, bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_buffer(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_buffer(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn create_sampler(&self, desc_json: String) -> Result<u32> {
        let descriptor: NativeSamplerDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid sampler descriptor: {e}")))?;
        self.rt()?.create_sampler(descriptor).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_sampler(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_sampler(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn register_shader_program(&self, desc_json: String) -> Result<u32> {
        let descriptor: NativeShaderProgramDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid shader descriptor: {e}")))?;
        self.rt()?
            .register_shader_program(descriptor)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_shader_program(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_shader_program(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn create_material(
        &self,
        desc_json: String,
        initial_param_bytes: Uint8Array,
    ) -> Result<u32> {
        let descriptor: NativeMaterialDesc = serde_json::from_str(&desc_json)
            .map_err(|e| Error::from_reason(format!("invalid material descriptor: {e}")))?;
        self.rt()?
            .create_material(
                descriptor,
                initial_param_bytes.as_ref().to_vec(),
            )
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn update_material_params(&self, id: u32, param_bytes: Uint8Array) -> Result<()> {
        self.rt()?
            .update_material_params(id, param_bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn destroy_material(&self, id: u32) -> Result<()> {
        self.rt()?.destroy_material(id).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_skin_joints(&self, slot_offset: u32, joint_matrices: Float32Array) -> Result<()> {
        self.rt()?
            .set_skin_joints(slot_offset, joint_matrices.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn upload_visible_surface_data(
        &self,
        visible_surface_rows: napi::bindgen_prelude::Uint32Array,
        prev_objects_bytes: Uint8Array,
        temporal_view_bytes: Uint8Array,
    ) -> Result<()> {
        self.rt()?
            .upload_visible_surface_data(
                visible_surface_rows.as_ref().to_vec(),
                prev_objects_bytes.as_ref().to_vec(),
                temporal_view_bytes.as_ref().to_vec(),
            )
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_scene_light_modifiers(
        &self,
        ies: u32,
        cookie: u32,
        sampler: u32,
        info: u32,
    ) -> Result<()> {
        let opt = |id: u32| (id != 0).then_some(id);
        self.rt()?
            .set_scene_light_modifiers(opt(ies), opt(cookie), opt(sampler), opt(info))
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_scene_light_function_atlas(&self, atlas: u32, info: u32) -> Result<()> {
        let opt = |id: u32| (id != 0).then_some(id);
        self.rt()?
            .set_scene_light_function_atlas(opt(atlas), opt(info))
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_scene_cloud_shadow(&self, map: u32) -> Result<()> {
        self.rt()?
            .set_scene_cloud_shadow((map != 0).then_some(map))
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn write_texture_layer(
        &self,
        id: u32,
        mip_level: u32,
        layer: u32,
        bytes: Uint8Array,
    ) -> Result<()> {
        self.rt()?
            .write_texture_layer(id, mip_level, layer, bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn supports_occlusion_draws(&self) -> Result<bool> {
        self.rt()?.supports_occlusion_draws().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn set_scene_bounds_enabled(&self, enabled: bool) -> Result<()> {
        self.rt()?.set_scene_bounds_enabled(enabled).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn scene_bounds_bytes(&self) -> Result<f64> {
        Ok(self.rt()?.scene_bounds_bytes().map_err(map_err)? as f64)
    }

    #[napi(catch_unwind)]
    pub fn set_scene_occlusion_draws_enabled(&self, enabled: bool) -> Result<()> {
        self.rt()?.set_scene_occlusion_draws_enabled(enabled).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn scene_occlusion_draws_bytes(&self) -> Result<f64> {
        Ok(self.rt()?.scene_occlusion_draws_bytes().map_err(map_err)? as f64)
    }

    #[napi(catch_unwind)]
    pub fn supports_scene_4bgl(&self) -> Result<bool> {
        self.rt()?.supports_scene_4bgl().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn supports_extended_lighting(&self) -> Result<bool> {
        self.rt()?.supports_extended_lighting().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn supports_split_vertex_streams(&self) -> bool {
        true
    }

    #[napi(catch_unwind)]
    pub fn supports_primitive_index(&self) -> Result<bool> {
        self.rt()?.supports_primitive_index().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn device_limits(&self) -> Result<Vec<u32>> {
        self.rt()?.device_limits().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn commit_scene_delta(&self, bytes: Uint8Array) -> Result<u32> {
        self.rt()?
            .commit_scene_delta(bytes.as_ref().to_vec())
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn begin_frame(&self, frame_id: f64, width: u32, height: u32) -> Result<()> {
        self.rt()?
            .begin_frame(frame_id as u64, width, height)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn cull(
        &self,
        view_proj: Float32Array,
        camera_pos: Float32Array,
        layer_mask: u32,
        flags: u32,
        lod_bias: f64,
    ) -> Result<JsCullSummary> {
        let vp_slice = view_proj.as_ref();
        let cam_slice = camera_pos.as_ref();
        if vp_slice.len() < 16 || cam_slice.len() < 3 {
            return Err(Error::from_reason(
                "cull requires 16-float viewProj and 3-float cameraPos",
            ));
        }
        let mut vp = [0.0f32; 16];
        vp.copy_from_slice(&vp_slice[..16]);
        let cam = [cam_slice[0], cam_slice[1], cam_slice[2]];
        let s = self
            .rt()?
            .cull(NativeCullRequest {
                view_proj: vp,
                camera_pos: cam,
                layer_mask,
                flags,
                lod_bias: lod_bias as f32,
            })
            .map_err(map_err)?;
        Ok(JsCullSummary {
            cull_id: s.cull_id,
            candidate_count: s.candidate_count,
            visible_opaque_count: s.visible_opaque_count,
            visible_masked_count: s.visible_masked_count,
            visible_transparent_count: s.visible_transparent_count,
            visible_shadow_caster_count: s.visible_shadow_caster_count,
            visible_bounds_min: s.visible_bounds_min.iter().map(|&v| v as f64).collect(),
            visible_bounds_max: s.visible_bounds_max.iter().map(|&v| v as f64).collect(),
            visible_lights: s
                .visible_lights
                .into_iter()
                .map(|l| JsVisibleLight {
                    light_id: l.light_id,
                    kind: l.kind as u32,
                    cast_shadow: l.cast_shadow,
                    cascade_count: l.cascade_count as u32,
                    screen_coverage: l.screen_coverage as f64,
                })
                .collect(),
        })
    }

    #[napi(catch_unwind)]
    pub fn submit_frame_sync(
        &self,
        input_cmds: Uint32Array,
        uniform_bytes: Uint8Array,
    ) -> Result<JsFrameReceipt> {
        let r = self
            .rt()?
            .submit_frame_sync(input_cmds.as_ref().to_vec(), uniform_bytes.as_ref().to_vec())
            .map_err(map_err)?;
        Ok(JsFrameReceipt {
            frame_id: r.frame_id as f64,
            scene_revision: r.scene_revision,
            submitted_pass_count: r.submitted_pass_count,
            merged_pass_count: r.merged_pass_count,
            submitted_draw_count: r.submitted_draw_count,
            submitted_scene_draw_count: r.submitted_scene_draw_count,
            submitted_triangle_count: r.submitted_triangle_count as f64,
            submitted_indirect_count: r.submitted_indirect_count,
            pending_pipeline_count: r.pending_pipeline_count,
            first_missing_object_id: r.first_missing_object_id,
            first_missing_submesh: r.first_missing_submesh,
            pool_texture_count: r.pool_texture_count,
            pool_allocations: r.pool_allocations,
            pool_reuses: r.pool_reuses,
            executed_passes: r.executed_passes,
            plan_us: r.plan_us,
            encode_submit_us: r.encode_submit_us,
            resolved_physical_commands: Uint32Array::new(r.resolved_physical_commands),
            submitted_bitmap: Uint32Array::new(r.submitted_bitmap),
        })
    }

    /// Fire-and-forget pipelined frame handoff to the dedicated OS render thread.
    /// Returns immediately once queued (bounded by `max_in_flight`) so JS gameplay/ECS
    /// overlaps with Rust culling, pass planning, and native wgpu encoding/submission.
    #[napi(catch_unwind)]
    pub fn submit_pipelined_frame_async(
        &self,
        frame_id: f64,
        width: u32,
        height: u32,
        delta_bytes: Option<Uint8Array>,
        culls_payload: Either<Uint8Array, String>,
        input_cmds: Uint32Array,
        uniform_bytes: Uint8Array,
    ) -> Result<f64> {
        let culls = match &culls_payload {
            Either::A(bytes) => crate::abi_impl::decode_culls_binary(bytes.as_ref()),
            Either::B(json) => crate::abi_impl::decode_culls_json(json),
        }
        .map_err(Error::from_reason)?;
        let seq = self
            .rt()?
            .submit_pipelined_frame_async(
                frame_id as u64,
                width,
                height,
                delta_bytes.map(|b| b.as_ref().to_vec()),
                culls,
                input_cmds.as_ref().to_vec(),
                uniform_bytes.as_ref().to_vec(),
            )
            .map_err(map_err)?;
        Ok(seq as f64)
    }

    #[napi(catch_unwind)]
    pub fn readback_pool_texture(&self, slot_id: u32) -> Result<JsReadbackTexture> {
        let (width, height, pixels) = self.rt()?.readback_pool_texture(slot_id).map_err(map_err)?;
        Ok(JsReadbackTexture {
            width,
            height,
            pixels: Buffer::from(pixels),
        })
    }

    #[napi(catch_unwind)]
    pub fn readback_buffer(&self, buf_id: u32, offset: u32, size: u32) -> Result<Buffer> {
        let bytes = self
            .rt()?
            .readback_buffer(buf_id, offset as u64, size as u64)
            .map_err(map_err)?;
        Ok(Buffer::from(bytes))
    }

    #[napi(catch_unwind)]
    pub fn begin_read_buffer(&self, buf_id: u32, size: u32) -> Result<u32> {
        self.rt()?.begin_read_buffer(buf_id, size).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn poll_read_buffer(&self, ticket_id: u32) -> Result<Buffer> {
        let opt = self.rt()?.poll_read_buffer(ticket_id).map_err(map_err)?;
        Ok(Buffer::from(opt.unwrap_or_default()))
    }

    #[napi(catch_unwind)]
    pub fn readback_ticket(&self, ticket_id: u32) -> Result<JsReadbackTicket> {
        let (width, height, format, pixels) =
            self.rt()?.readback_ticket(ticket_id).map_err(map_err)?;
        Ok(JsReadbackTicket {
            width,
            height,
            format,
            pixels: Buffer::from(pixels),
        })
    }

    #[napi(catch_unwind)]
    pub fn flush(&self) -> Result<()> {
        self.rt()?.flush().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn trim_pool_textures(&self) -> Result<f64> {
        let freed = self.rt()?.trim_pool_textures().map_err(map_err)?;
        Ok(freed as f64)
    }

    #[napi(catch_unwind)]
    pub fn recover_device(&self) -> Result<f64> {
        let gen = self.rt()?.recover_device().map_err(map_err)?;
        Ok(gen as f64)
    }

    #[napi(catch_unwind)]
    pub fn stats(&self) -> Result<JsThreadStats> {
        let s = self.rt()?.stats();
        Ok(JsThreadStats {
            submitted_frames: s.submitted_frames as f64,
            completed_frames: s.completed_frames as f64,
            last_completed_frame_id: s.last_completed_frame_id as f64,
            in_flight_frames: s.in_flight_frames as f64,
            total_plan_us: s.total_plan_us,
            total_encode_submit_us: s.total_encode_submit_us,
            last_plan_us: s.last_plan_us,
            last_encode_submit_us: s.last_encode_submit_us,
            total_sync_gpu_us: s.total_sync_gpu_us,
            total_encode_us: s.total_encode_us,
            total_vello_ui_us: s.total_vello_ui_us,
            total_acquire_us: s.total_acquire_us,
            total_hal_encode_us: s.total_hal_encode_us,
            total_submit_us: s.total_submit_us,
            total_present_us: s.total_present_us,
            total_gpu_wait_us: s.total_gpu_wait_us,
            last_sync_gpu_us: s.last_sync_gpu_us,
            last_encode_us: s.last_encode_us,
            last_vello_ui_us: s.last_vello_ui_us,
            last_acquire_us: s.last_acquire_us,
            last_hal_encode_us: s.last_hal_encode_us,
            last_submit_us: s.last_submit_us,
            last_present_us: s.last_present_us,
            last_gpu_wait_us: s.last_gpu_wait_us,
            gpu_in_flight_count: s.gpu_in_flight_count,
            dirty_rows_uploaded: s.dirty_rows_uploaded as f64,
            dirty_range_writes: s.dirty_range_writes as f64,
            material_uploads: s.material_uploads as f64,
            surface_presents: s.surface_presents as f64,
            gpu_memory_bytes: s.gpu_memory_bytes as f64,
            pool_memory_bytes: s.pool_memory_bytes as f64,
            peak_mesh_retiring_bytes: s.peak_mesh_retiring_bytes as f64,
            device_generation: s.device_generation as f64,
            recovery_count: s.recovery_count as f64,
            surface_format: s.surface_format,
            adapter_name: s.adapter_name,
            backend_name: s.backend_name,
            adapter_driver: s.adapter_driver,
            adapter_driver_info: s.adapter_driver_info,
            texture_compression_bc: s.texture_compression_bc,
            texture_compression_etc2: s.texture_compression_etc2,
            texture_compression_astc: s.texture_compression_astc,
            max_texture_array_layers: s.max_texture_array_layers,
            shader_f16: s.shader_f16,
            ray_query: s.ray_query,
            texture_atomic64: s.texture_atomic64,
            float16_storage_load_mask: s.float16_storage_load_mask,
            max_blas_primitive_count: s.max_blas_primitive_count,
            max_blas_geometry_count: s.max_blas_geometry_count,
            max_tlas_instance_count: s.max_tlas_instance_count,
            rt_blas_count: s.rt_blas_count,
            rt_compacted_blas_count: s.rt_compacted_blas_count,
            rt_tlas_instance_count: s.rt_tlas_instance_count,
            rt_far_field_instance_count: s.rt_far_field_instance_count,
            rt_triangle_count: s.rt_triangle_count,
            surface_cache: JsSurfaceCacheStats {
                atlas_size: s.surface_cache.atlas_size,
                mesh_cards_count: s.surface_cache.mesh_cards_count,
                cards_count: s.surface_cache.cards_count,
                pages_count: s.surface_cache.pages_count,
                captured_this_frame: s.surface_cache.captured_this_frame,
                culled_cards: s.surface_cache.culled_cards,
                downgraded_cards: s.surface_cache.downgraded_cards,
                evicted_pages: s.surface_cache.evicted_pages,
                feedback_requests_received: s.surface_cache.feedback_requests_received,
                feedback_hires_upgrades: s.surface_cache.feedback_hires_upgrades,
                feedback_hires_downgrades: s.surface_cache.feedback_hires_downgrades,
                exposure_epoch_recaches: s.surface_cache.exposure_epoch_recaches,
                occupied_texels: s.surface_cache.occupied_texels as f64,
                total_texels: s.surface_cache.total_texels as f64,
                estimated_atlas_vram_bytes: s.surface_cache.estimated_atlas_vram_bytes as f64,
                atlas_occupancy: f64::from(s.surface_cache.atlas_occupancy),
                oversubscribed: s.surface_cache.oversubscribed,
            },
            skinned_rt: JsSkinnedRtStats {
                active_pose_count: s.skinned_rt.active_pose_count,
                skinned_vb_bytes: s.skinned_rt.skinned_vb_bytes as f64,
                total_vertex_dispatches: s.skinned_rt.total_vertex_dispatches as f64,
                total_triangle_dispatches: s.skinned_rt.total_triangle_dispatches as f64,
                total_dynamic_blas_builds: s.skinned_rt.total_dynamic_blas_builds as f64,
                total_blas_refits: s.skinned_rt.total_blas_refits as f64,
                total_periodic_rebuilds: s.skinned_rt.total_periodic_rebuilds as f64,
                total_raw_tri_dispatches: s.skinned_rt.total_raw_tri_dispatches as f64,
                total_wpo_dispatches: s.skinned_rt.total_wpo_dispatches as f64,
                total_dynamic_blas_skipped: s.skinned_rt.total_dynamic_blas_skipped as f64,
                total_dynamic_primitives_skipped: s.skinned_rt.total_dynamic_primitives_skipped
                    as f64,
            },
        })
    }


    #[napi(catch_unwind)]
    pub fn set_pass_labels(&self, labels: Vec<String>) -> Result<()> {
        self.rt()?.set_pass_labels(labels).map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn enable_pass_timing(&self, max_passes: u32, max_frames: u32) -> Result<bool> {
        self.rt()?
            .enable_pass_timing(max_passes, max_frames)
            .map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn take_pass_timing_json(&self) -> Result<String> {
        self.rt()?.take_pass_timing_json().map_err(map_err)
    }

    #[napi(catch_unwind)]
    pub fn arm_rhi_capture(&self, options_json: Option<String>) -> Result<f64> {
        let rt = self
            .thread
            .as_ref()
            .ok_or_else(|| Error::from_reason("NativeRenderKernelHandle has been disposed"))?;
        let id = rt
            .arm_rhi_capture(options_json.unwrap_or_default())
            .map_err(map_err)?;
        Ok(id as f64)
    }

    #[napi(catch_unwind)]
    pub fn take_rhi_capture(&self, capture_id: f64) -> Result<Buffer> {
        let rt = self
            .thread
            .as_ref()
            .ok_or_else(|| Error::from_reason("NativeRenderKernelHandle has been disposed"))?;
        let taken = rt.take_rhi_capture(capture_id as u64).map_err(map_err)?;
        Ok(Buffer::from(taken.unwrap_or_default()))
    }

    #[napi(catch_unwind)]
    pub fn dispose(&mut self) {
        if let (Some(_), Some(rt)) = (&self.window, &self.thread) {
            let _ = rt.detach_surface();
        }
        self.thread.take();
        self.window.take();
    }
}


// ============================================================================
// Phase 1a unified native-runtime metadata & System I/O VFS exports
// ============================================================================

#[napi]
pub fn native_runtime_version() -> String {
    crate::abi_impl::runtime_version().unwrap_or_default()
}

#[napi]
pub fn native_runtime_abi_version() -> u32 {
    crate::abi_generated::FORGEAX_NATIVE_ABI_VERSION
}

#[napi]
pub fn native_runtime_abi_hash() -> BigInt {
    BigInt::from(crate::abi_generated::FORGEAX_NATIVE_ABI_HASH)
}

#[napi]
pub fn native_runtime_features_json() -> String {
    crate::abi_impl::runtime_features_json().unwrap_or_else(|_| "{}".to_owned())
}

#[napi(catch_unwind)]
pub fn io_mount_asset_root(path: String) -> Result<()> {
    crate::io_vfs::mount_asset_root(&path).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_mount_data_root(path: String) -> Result<()> {
    crate::io_vfs::mount_data_root(&path).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_read_asset(rel_path: String) -> Result<Buffer> {
    crate::io_vfs::read_asset(&rel_path)
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_asset_exists(rel_path: String) -> Result<bool> {
    crate::io_vfs::asset_exists(&rel_path).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_read_data(rel_path: String) -> Result<Buffer> {
    crate::io_vfs::read_data(&rel_path)
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_write_data_atomic(rel_path: String, bytes: Uint8Array) -> Result<()> {
    crate::io_vfs::write_data_atomic(&rel_path, bytes.as_ref()).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_delete_data(rel_path: String) -> Result<bool> {
    crate::io_vfs::delete_data(&rel_path).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_list_data_json(rel_dir: String) -> Result<String> {
    crate::io_vfs::list_data_json(&rel_dir).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_gzip_compress(bytes: Uint8Array) -> Result<Buffer> {
    crate::io_vfs::gzip_compress(bytes.as_ref())
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn io_gzip_decompress(bytes: Uint8Array) -> Result<Buffer> {
    crate::io_vfs::gzip_decompress(bytes.as_ref())
        .map(Buffer::from)
        .map_err(Error::from_reason)
}


#[napi(catch_unwind)]
pub fn rhi_replay_open(tape_bytes: Uint8Array) -> Result<f64> {
    crate::abi_impl::rhi_replay_open(tape_bytes.as_ref())
        .map(|id| id as f64)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn rhi_replay_info_json(session: f64) -> Result<String> {
    crate::abi_impl::rhi_replay_info_json(session as u64).map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn rhi_replay_read_resources(session: f64, request_json: String) -> Result<Buffer> {
    crate::abi_impl::rhi_replay_read_resources(session as u64, &request_json)
        .map(Buffer::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn rhi_replay_time_frame(session: f64, options_json: Option<String>) -> Result<Buffer> {
    crate::abi_impl::rhi_replay_time_frame(
        session as u64,
        options_json.as_deref().unwrap_or("{}"),
    )
    .map(Buffer::from)
    .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn rhi_replay_close(session: f64) -> Result<()> {
    crate::abi_impl::rhi_replay_close(session as u64).map_err(Error::from_reason)
}


fn parse_world_handle(world: Either<BigInt, f64>) -> u64 {
    match world {
        Either::A(bi) => bi.get_u64().1,
        Either::B(n) => if n >= 0.0 { n as u64 } else { 0 },
    }
}

#[napi(catch_unwind)]
pub fn physics_create_world(dim: u32, config_json: Option<String>) -> Result<BigInt> {
    crate::abi_impl::physics_create_world(dim, config_json.as_deref().unwrap_or("{}"))
        .map(BigInt::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_dispose_world(world: Either<BigInt, f64>) -> Result<()> {
    crate::abi_impl::physics_dispose_world(parse_world_handle(world))
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_exec_batch_fxp1(world: Either<BigInt, f64>, cmd_bytes: Uint8Array) -> Result<Uint8Array> {
    crate::abi_impl::physics_exec_batch_fxp1(parse_world_handle(world), cmd_bytes.as_ref())
        .map(Uint8Array::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_query_fxp1(world: Either<BigInt, f64>, query_bytes: Uint8Array) -> Result<Uint8Array> {
    crate::abi_impl::physics_query_fxp1(parse_world_handle(world), query_bytes.as_ref())
        .map(Uint8Array::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_snapshot(world: Either<BigInt, f64>) -> Result<Uint8Array> {
    crate::abi_impl::physics_snapshot(parse_world_handle(world))
        .map(Uint8Array::from)
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_restore(world: Either<BigInt, f64>, bytes: Uint8Array) -> Result<bool> {
    crate::abi_impl::physics_restore(parse_world_handle(world), bytes.as_ref())
        .map_err(Error::from_reason)
}

#[napi(catch_unwind)]
pub fn physics_capabilities_json(world: Either<BigInt, f64>) -> Result<String> {
    crate::abi_impl::physics_capabilities_json(parse_world_handle(world))
        .map_err(Error::from_reason)
}
