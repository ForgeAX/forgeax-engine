//! Native wgpu 30 physical GPU resource owner and `PHYS_*` command stream executor.
//! Mirrors `RhiPhysicalExecutor` opcode-for-opcode with zero JS overhead.

use crate::hzb_occlusion::{
    supports_hzb_occlusion, HzbOcclusionController, HzbPyramidInfo, TwoPhaseHzbPending,
};
use crate::scene_accel::{estimate_texture_avg_linear_rgb, SceneAccelerationState};
use crate::scene_gpu::{Scene4BglState, SceneSyncStats};
use crate::types::{
    bytes_per_pixel, decode_format_code, format_to_webgpu_str, parse_address_mode,
    parse_compare_function, parse_filter_mode, parse_mipmap_filter_mode,
    resolve_sampler_anisotropy_clamp, NativeBufferDesc, NativeCustomMaterialBinding,
    NativeCustomMaterialLayoutEntry, NativeKernelError, NativeMaterialDesc,
    NativeMeshVertexStreamDesc, NativeSamplerDesc, NativeShaderProgramDesc, NativeTextureDesc,
};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_COMPUTE_PASS, PHYS_BEGIN_RENDER_PASS, PHYS_COPY_BUFFER, PHYS_COPY_TEXTURE,
    PHYS_DEF_BINDING_SET, PHYS_DISPATCH, PHYS_DISPATCH_INDIRECT, PHYS_DRAW, PHYS_DRAW_FULLSCREEN,
    PHYS_DRAW_INDEXED, PHYS_DRAW_INDIRECT, PHYS_DRAW_OCCLUDED, PHYS_END_COMPUTE_PASS,
    PHYS_END_RENDER_PASS, PHYS_SET_ROWS_SOURCE,
    PHYS_ENSURE_POOL_TEX, PHYS_GENERATE_MIPS, PHYS_PREPARE_SURFACE_CACHE, PHYS_REQUEST_READBACK,
    PHYS_RETIRE_POOL_TEX,
    PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO, PHYS_SET_SCISSOR,
    PHYS_SET_STENCIL_REF, PHYS_SET_VB, PHYS_SET_VIEWPORT, TEMP_TEXTURE_TAG_BIT,
};
#[cfg(feature = "vello-gpu")]
use forgeax_render_kernel_core::planner::PHYS_RASTER_NATIVE_UI;
use forgeax_render_kernel_core::pso::{
    BGL_SLOT_INSTANCES, BGL_SLOT_MATERIAL, BGL_SLOT_VIEW, LAYOUT_FAMILY_SCENE_4BGL, PsoKey,
    SURFACE_DEPTH_SWAPCHAIN_HANDLE, SURFACE_SWAPCHAIN_HANDLE,
};
use forgeax_render_kernel_core::scene::{RetainedRenderScene, BATCH_INSTANCE_BIT};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};

#[path = "executor_bindings.rs"]
mod executor_bindings;
#[path = "executor_dispatch.rs"]
mod executor_dispatch;
#[path = "executor_memory.rs"]
mod executor_memory;
#[path = "executor_pipelines.rs"]
mod executor_pipelines;
pub use executor_pipelines::SPLIT_STREAM_MASK_TAG_BIT;
#[path = "executor_readback.rs"]
mod executor_readback;
#[path = "executor_rhi_capture.rs"]
mod executor_rhi_capture;
pub(crate) use executor_rhi_capture::{create_traceable_buffer, create_traceable_texture};
#[path = "executor_rt.rs"]
mod executor_rt;
#[cfg(not(target_arch = "wasm32"))]
#[path = "surface_cache_capture.rs"]
mod surface_cache_capture;
#[path = "executor_surface.rs"]
mod executor_surface;
#[path = "executor_textures.rs"]
mod executor_textures;
#[path = "executor_xr.rs"]
mod executor_xr;
#[cfg(feature = "vello-gpu")]
#[path = "executor_vello_ui.rs"]
pub(crate) mod executor_vello_ui;
#[cfg(feature = "vello-gpu")]
#[path = "executor_ui_oracle.rs"]
mod executor_ui_oracle;
#[path = "executor_types.rs"]
pub(crate) mod executor_types;
use executor_types::*;

#[inline]
pub(crate) fn apple_autoreleasepool<R>(f: impl FnOnce() -> R) -> R {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        objc2::rc::autoreleasepool(|_| f())
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        f()
    }
}

#[inline]
pub(crate) fn purge_native_allocator() {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        unsafe {
            let _ = malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }
    #[cfg(target_os = "android")]
    {
        // Android Bionic Scudo constants from <malloc.h>: M_PURGE_ALL = -104 (API 34+), M_PURGE = -101.
        const ANDROID_M_PURGE_ALL: i32 = -104;
        const ANDROID_M_PURGE: i32 = -101;
        extern "C" {
            fn mallopt(param: i32, value: i32) -> i32;
        }
        unsafe {
            if mallopt(ANDROID_M_PURGE_ALL, 0) == 0 {
                let _ = mallopt(ANDROID_M_PURGE, 0);
            }
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        unsafe {
            let _ = malloc_trim(0);
        }
    }
}

/// Maximum number of submitted frames allowed in flight on the GPU simultaneously.
/// Keeps CPU/GPU pipelined (2 frames overlapped) while preventing unthrottled multi-view warm-up,
/// settle bursts, or headless runs from piling up 6-18 frames of Metal IOAccelerator memory.
#[cfg(not(target_arch = "wasm32"))]
const MAX_GPU_SUBMISSIONS_IN_FLIGHT: usize = 2;

#[derive(Clone, Copy, Debug, Default)]
pub struct FrameExecBreakdown {
    pub encode_ns: u64,
    pub vello_ui_ns: u64,
    pub acquire_ns: u64,
    pub hal_encode_ns: u64,
    pub submit_ns: u64,
    pub present_ns: u64,
    pub gpu_wait_ns: u64,
    pub gpu_in_flight_count: u32,
    pub pass_count: u32,
    pub draw_count: u32,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct GpuResourceCounts {
    pub meshes: u32,
    pub textures: u32,
    pub materials: u32,
    pub pool_textures: u32,
    pub frame_bg_cache_len: u32,
    pub vello_ui_raster_count: u64,
}

#[cfg(feature = "vello-gpu")]
struct VelloUiDepth {
    output: u32,
    view: wgpu::TextureView,
}

#[cfg(feature = "vello-gpu")]
struct VelloGpuHost {
    renderer: vello_gpu::Renderer,
    // Only full-scene Vello uses depth. Recording slots and retained layers have no depth target.
    depth: Option<VelloUiDepth>,
    /// Cached external UI textures keyed by slot id, storing `(texture, view, width, height, blob_id)`
    /// so unchanged images and canvases skip redundant `queue.write_texture` uploads.
    ext_textures: HashMap<u32, (wgpu::Texture, wgpu::TextureView, u32, u32, u64)>,
    backdrop: Option<wgpu::Texture>,
    backdrop_view: Option<wgpu::TextureView>,
    backdrop_is_empty: bool,
}

#[cfg(feature = "vello-gpu")]
pub struct PendingVelloGpuUi {
    pub tex_id: u32,
    pub width: u32,
    pub height: u32,
    pub reallocated: bool,
    pub scene: vello_gpu::Scene,
    pub resources: vello_gpu::Resources,
    pub ext_images: Vec<(u32, u64, u32, u32, Vec<u8>)>,
    pub canvas_textures: Vec<u32>,
    pub backdrop_blur_rects: Vec<crate::ui_backdrop_blur::UiBackdropBlurRect>,
    pub recycle_tx: std::sync::mpsc::Sender<(vello_gpu::Scene, vello_gpu::Resources)>,
}

/// Native wgpu 30 executor owning Device, Queue, persistent GPU buffers/textures,
/// fixed 4-BGL scene GPU state, optional native swapchain surface, lazy PSO cache,
/// and transient RT pool. Executes resolved `PHYS_*` streams directly with zero JS.

pub struct WgpuKernelExecutor {
    adapter: Option<wgpu::Adapter>,
    // Cache negotiated backend capabilities per executor: the enabled features are immutable
    // for one device. On WebGPU, Device::features() otherwise crosses into JS for every query.
    device_features: wgpu::Features,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_name: String,
    pub backend_name: String,
    pub adapter_driver: String,
    pub adapter_driver_info: String,
    pass_timing: Option<crate::pass_timing::PassTiming>,
    // Preserve the ticket sequence across timing pool replacement and device recovery.
    next_pass_timing_ticket: u32,
    /// Pass names indexed by the label id a pass begins with; shown by GPU debuggers.
    pass_labels: std::sync::Arc<Vec<String>>,
    scene_4bgl: Option<Scene4BglState>,
    hzb_occlusion: Option<HzbOcclusionController>,
    hzb_two_phase_pending: Option<TwoPhaseHzbPending>,
    scene_accel: SceneAccelerationState,
    scene_accel_requested_this_frame: bool,
    scene_accel_ever_used: bool,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) surface_cache: crate::surface_cache::SurfaceCacheState,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) runtime_card_template_builds: u64,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) rt_sync_readbacks: u64,
    executed_frame_count: u64,
    surface: Option<NativeSurfaceState>,
    xr_presentation: Option<crate::xr_presentation::OpenXrPresentationState>,
    xr_color_format: Option<wgpu::TextureFormat>,
    /// Format of the texture a host hands in as this frame's presentation target when the
    /// executor owns no surface.
    host_surface_format: Option<wgpu::TextureFormat>,
    surface_suspended: bool,
    surface_presents: u64,
    device_generation: u64,
    recovery_count: u64,
    meshes: SlotVec<NativeMesh>,
    textures: HashMap<u32, NativeTex>,
    /// Ids in `textures` whose GPU texture a caller owns; they are never destroyed or counted here.
    borrowed_textures: HashSet<u32>,
    dynamic_textures: HashMap<u32, NativeTex>,
    buffers: HashMap<u32, wgpu::Buffer>,
    buffer_write_gen: HashMap<u32, u64>,
    next_buffer_write_gen: u64,
    material_rt_wpo_shaders: HashMap<u32, u32>,
    samplers: HashMap<u32, wgpu::Sampler>,
    /// Per-sampler RT texture wrap mode `(addr_u, addr_v)`: 0=repeat, 1=clamp-to-edge, 2=mirror-repeat.
    sampler_address_modes: HashMap<u32, (u8, u8)>,
    shaders: HashMap<u32, NativeShader>,
    materials: SlotVec<NativeMaterial>,
    pool_textures: HashMap<u32, NativeTex>,
    pso_by_key: HashMap<[u32; 4], PsoEntry>,
    pso_by_key_msaa: HashMap<[u32; 4], PsoEntry>,
    pso_by_key_fmt: HashMap<
        (
            [u32; 4],
            u32,
            Vec<wgpu::TextureFormat>,
            Option<wgpu::TextureFormat>,
        ),
        PsoEntry,
    >,
    pso_by_slot: Vec<Option<PsoEntry>>,
    pso_by_slot_overflow: HashMap<u32, PsoEntry>,
    pso_by_slot_msaa: Vec<Option<PsoEntry>>,
    pso_by_slot_msaa_overflow: HashMap<u32, PsoEntry>,
    frame_binding_sets: HashMap<u32, Vec<FrameBindingEntry>>,
    frame_bg_cache: Vec<wgpu::BindGroup>,
    frame_bg_index: HashMap<FrameBgKey<'static>, usize>,
    pass_fullscreen_bgs: Vec<(usize, usize)>,
    pass_shadow_bgs: Vec<(usize, usize)>,
    pass_fss_view_bgs: Vec<(usize, usize)>,
    pass_custom_bgs: Vec<(usize, u32, usize)>,
    pass_compute_bgs: Vec<(usize, usize)>,
    frame_uniform_buffer: Option<wgpu::Buffer>,
    frame_uniform_capacity: u64,
    mipgen_shader: Option<MipgenShaders>,
    mipgen_sampler: Option<wgpu::Sampler>,
    mipgen_pipelines: HashMap<(MipgenKind, wgpu::TextureFormat), wgpu::RenderPipeline>,
    pending_readbacks: HashMap<u32, PendingReadback>,
    /// Serial of the last `begin_submitted_work_done` request.
    work_done_requested: u32,
    /// Highest request serial whose submitted work the device has finished.
    work_done_completed: std::sync::Arc<std::sync::atomic::AtomicU32>,
    pending_staging_bytes: u64,
    pending_destroy_bytes: u64,
    pending_purge_bytes: u64,
    pub(super) peak_mesh_retiring_bytes: u64,
    #[cfg(not(target_arch = "wasm32"))]
    in_flight_submissions: VecDeque<wgpu::SubmissionIndex>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) pipeline_cache: Option<crate::pipeline_cache::PersistentPipelineCache>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) shader_compiler: std::sync::Arc<SharedShaderCompiler>,
    #[cfg(feature = "vello-gpu")]
    vello_gpu_host: Option<VelloGpuHost>,
    #[cfg(feature = "vello-gpu")]
    ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass,
    #[cfg(feature = "vello-gpu")]
    pub(crate) ui_compositor: crate::ui_compositor::UiCompositorHost,
    #[cfg(feature = "vello-gpu")]
    pending_vello_ui: Option<PendingVelloGpuUi>,
    #[cfg(feature = "vello-gpu")]
    retained_vello_ui: Option<PendingVelloGpuUi>,
    #[cfg(feature = "vello-gpu")]
    retained_vello_ui_rasterized: bool,
    #[cfg(feature = "vello-gpu")]
    retained_vello_ui_had_live_backdrop: bool,
    #[cfg(feature = "vello-gpu")]
    vello_ui_raster_count: u64,
    #[cfg(feature = "vello-gpu")]
    ui_oracle_config: crate::ui_oracle::KernelUiOracleConfig,
    last_exec_breakdown: FrameExecBreakdown,
    #[cfg(feature = "vello-gpu")]
    frame_vello_ui_ns: u64,
    pub(super) frame_uploads: crate::staging_ring::FrameUploadStaging,
    pub(super) observed_opaque_pass:
        Option<(u16, u32, Vec<wgpu::TextureFormat>, Option<wgpu::TextureFormat>)>,
    pub(super) observed_transparent_pass:
        Option<(u16, u32, Vec<wgpu::TextureFormat>, Option<wgpu::TextureFormat>)>,
    pub(super) pso_prewarm_resource_gen: u64,
    pub(super) last_prewarmed_resource_gen: u64,
    pub(super) last_prewarmed_object_count: usize,
    pub(super) compiled_psos_this_frame: u32,
    #[cfg(test)]
    pub(super) debug_bind_counts: std::cell::Cell<(u32, u32, u32)>,
    #[cfg(test)]
    pub(super) debug_compute_bg_binds: std::cell::Cell<u32>,
    pub(super) mobile_post_trim_sync_frames: u8,
    pub(super) split_layout_intern: HashMap<SplitStreamLayoutSig, u32>,
    pub(super) next_split_layout_id: u32,
    pub(super) prewarm_scratch: executor_memory::PrewarmScratch,
    pub(super) frame_batch: FrameBatchState,
    #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
    pub(crate) rhi_tape_recorder: Option<forgeax_rhi_tape_recorder::RhiTapeRecorderController>,
    #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
    pub(crate) rhi_capture_scope_depth: u32,
}

/// Accumulates sub-frame command buffers across nested `begin_frame_batch` / `end_frame_batch`
/// scopes so multi-camera, CubeCamera, and stereo frames submit in one `queue.submit(...)`.
#[derive(Default)]
pub(crate) struct FrameBatchState {
    binding_retirements: executor_bindings::FrameBindingRetirements,
    pub(crate) depth: u32,
    pub(crate) command_buffers: Vec<wgpu::CommandBuffer>,
    pub(crate) deferred_destroy_textures: Vec<wgpu::Texture>,
    pub(crate) deferred_destroy_buffers: Vec<wgpu::Buffer>,
    pub(super) upload_ring_slots: Vec<usize>,
    pub(super) swapchain_frames: Vec<wgpu::SurfaceTexture>,
    pub(super) timing_active: bool,
    pub(super) has_hzb_commit: bool,
    pub(super) compiled_psos: u32,
    pub(super) surface_unavailable_seen: bool,
}

impl FrameBatchState {
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    #[inline]
    pub(crate) fn is_active(&self) -> bool {
        self.depth > 0
    }

    #[inline]
    pub(crate) fn deferred_buffers_mut(&mut self) -> Option<&mut Vec<wgpu::Buffer>> {
        (self.depth > 0).then_some(&mut self.deferred_destroy_buffers)
    }

    #[inline]
    pub(crate) fn deferred_textures_mut(&mut self) -> Option<&mut Vec<wgpu::Texture>> {
        (self.depth > 0).then_some(&mut self.deferred_destroy_textures)
    }

    #[inline]
    pub(crate) fn defer_or_destroy_buffer(&mut self, buf: wgpu::Buffer) {
        if self.depth > 0 {
            self.deferred_destroy_buffers.push(buf);
        } else {
            buf.destroy();
        }
    }

    #[inline]
    pub(crate) fn defer_or_destroy_texture(&mut self, tex: wgpu::Texture) {
        if self.depth > 0 {
            self.deferred_destroy_textures.push(tex);
        } else {
            tex.destroy();
        }
    }

    /// Submits `cmd` immediately when outside a batch, or appends it to the batch's ordered
    /// submission queue when inside a batch. Any `retired_buffers` referenced by `cmd` (or by
    /// earlier sub-frames in the batch) are strictly retired AFTER submission: deferred until
    /// `end_frame_batch` when inside a batch, or destroyed strictly after `queue.submit` when
    /// outside a batch.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) fn submit_or_enqueue(
        &mut self,
        queue: &wgpu::Queue,
        cmd: wgpu::CommandBuffer,
        retired_buffers: impl IntoIterator<Item = wgpu::Buffer>,
    ) {
        if self.depth > 0 {
            self.command_buffers.push(cmd);
            self.deferred_destroy_buffers.extend(retired_buffers);
        } else {
            queue.submit(std::iter::once(cmd));
            for buf in retired_buffers {
                buf.destroy();
            }
        }
    }
}

/// Thread-safe WGSL/SPIR-V shader module compiler shared between `WgpuKernelExecutor` and
/// `DedicatedNativeRenderThread`. Allows `register_shader_program` on the caller thread to parse
/// and validate WGSL directly against the cloned `wgpu::Device` (and AOT `.spvpack` cache)
/// without stalling behind queued frames/uploads in the render-thread FIFO, while serializing
/// `wgpu::Device` error-scope usage cleanly across threads.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct SharedShaderCompiler {
    device: std::sync::Mutex<wgpu::Device>,
    backend: std::sync::Mutex<Option<wgpu::Backend>>,
    spirv_cache: std::sync::Mutex<Option<crate::spirv_cache::PersistentSpirvCache>>,
    error_scope_lock: std::sync::Mutex<()>,
}

#[cfg(not(target_arch = "wasm32"))]
impl SharedShaderCompiler {
    pub(crate) fn new(
        device: wgpu::Device,
        backend: Option<wgpu::Backend>,
        spirv_cache: Option<crate::spirv_cache::PersistentSpirvCache>,
    ) -> Self {
        Self {
            device: std::sync::Mutex::new(device),
            backend: std::sync::Mutex::new(backend),
            spirv_cache: std::sync::Mutex::new(spirv_cache),
            error_scope_lock: std::sync::Mutex::new(()),
        }
    }

    pub(crate) fn replace_device(
        &self,
        device: wgpu::Device,
        backend: Option<wgpu::Backend>,
        spirv_cache: Option<crate::spirv_cache::PersistentSpirvCache>,
    ) {
        if let Ok(mut guard) = self.device.lock() {
            *guard = device;
        }
        if let Ok(mut guard) = self.backend.lock() {
            *guard = backend;
        }
        if let Ok(mut guard) = self.spirv_cache.lock() {
            *guard = spirv_cache;
        }
    }

    pub(crate) fn lock_error_scope(&self) -> std::sync::MutexGuard<'_, ()> {
        self.error_scope_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn compile_shader_modules(
        &self,
        raw_label: &str,
        module_label: &str,
        desc: &NativeShaderProgramDesc,
        validate_wgsl: bool,
    ) -> Result<(wgpu::ShaderModule, Option<wgpu::ShaderModule>), NativeKernelError> {
        // Wrap the entire compilation path in an autoreleasepool because caller-thread
        // `register_shader_program` calls on iOS/macOS run outside the render thread's per-message
        // pool; Metal compiler temporaries and error-scope wrappers would otherwise accumulate
        // across 100+ scene shader registrations.
        apple_autoreleasepool(|| {
            self.compile_shader_modules_inner(raw_label, module_label, desc, validate_wgsl)
        })
    }

    /// Whether a shader program is eligible for the Vulkan `PASSTHROUGH_SHADERS` cache
    /// (`spirv_cache.rs`), which remaps canonical `@group(2)` and assumes standard dense
    /// Groups 0/1/3 without custom material or explicit `bind_group_layouts` overrides.
    pub(crate) fn can_use_scene_4bgl_spirv_passthrough(desc: &NativeShaderProgramDesc) -> bool {
        desc.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL as u32
            && desc.compute_entry_point.is_none()
            && desc.custom_material_layout.is_none()
            && desc.bind_group_layouts.as_ref().is_none_or(Vec::is_empty)
    }

    fn compile_shader_modules_inner(
        &self,
        raw_label: &str,
        module_label: &str,
        desc: &NativeShaderProgramDesc,
        validate_wgsl: bool,
    ) -> Result<(wgpu::ShaderModule, Option<wgpu::ShaderModule>), NativeKernelError> {
        let device = self
            .device
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        // `.rhitape` v7 captures portable WGSL (`Action::CreateShaderModule`), whereas
        // `create_shader_module_passthrough` hands raw SPIR-V words to Vulkan without WGSL.
        if !cfg!(feature = "rhi-debug") && Self::can_use_scene_4bgl_spirv_passthrough(desc) {
            let vs_ep = desc.vertex_entry_point.as_deref().unwrap_or("vs_main");
            let fs_ep = desc.fragment_entry_point.as_deref().or_else(|| {
                if desc.code.contains("@fragment") {
                    Some("fs_main")
                } else {
                    None
                }
            });
            let spv_result = {
                let mut spv_guard = self
                    .spirv_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                spv_guard
                    .as_mut()
                    .map(|spv_cache| spv_cache.get_or_compile(&desc.code, vs_ep, fs_ep))
            };
            if let Some(res) = spv_result {
                match res {
                    Ok(Some(pair)) => {
                        let vs_label = format!("{module_label}.vs");
                        let vs_entry = [wgpu::PassthroughShaderEntryPoint {
                            name: std::borrow::Cow::Borrowed(vs_ep),
                            workgroup_size: (0, 0, 0),
                        }];
                        // SAFETY: SPIR-V words were produced by Naga after full WGSL validation
                        // and verified by FSPV magic + key hash + FNV-1a checksum before load.
                        let vs_module = unsafe {
                            device.create_shader_module_passthrough(
                                wgpu::ShaderModuleDescriptorPassthrough {
                                    label: Some(vs_label.as_str()),
                                    entry_points: std::borrow::Cow::Borrowed(&vs_entry),
                                    spirv: Some(std::borrow::Cow::Borrowed(&pair.vs_words)),
                                    ..Default::default()
                                },
                            )
                        };
                        let fs_module = match (fs_ep, pair.fs_words.as_deref()) {
                            (Some(ep), Some(words)) => {
                                let fs_label = format!("{module_label}.fs");
                                let fs_entry = [wgpu::PassthroughShaderEntryPoint {
                                    name: std::borrow::Cow::Borrowed(ep),
                                    workgroup_size: (0, 0, 0),
                                }];
                                Some(unsafe {
                                    device.create_shader_module_passthrough(
                                        wgpu::ShaderModuleDescriptorPassthrough {
                                            label: Some(fs_label.as_str()),
                                            entry_points: std::borrow::Cow::Borrowed(&fs_entry),
                                            spirv: Some(std::borrow::Cow::Borrowed(words)),
                                            ..Default::default()
                                        },
                                    )
                                })
                            }
                            _ => None,
                        };
                        return Ok((vs_module, fs_module));
                    }
                    Ok(None) => {}
                    Err(err) => {
                        return Err(NativeKernelError::CoreError(format!(
                            "create_shader_module '{raw_label}' failed: {err}"
                        )));
                    }
                }
            }
        }

        let module = if validate_wgsl {
            let _scope_guard = self.lock_error_scope();
            let val_scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
            let module = apple_autoreleasepool(|| {
                device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some(module_label),
                    source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
                })
            });
            if let Some(err) = pollster::block_on(val_scope.pop()) {
                return Err(NativeKernelError::CoreError(format!(
                    "create_shader_module '{raw_label}' failed: {err}"
                )));
            }
            module
        } else {
            apple_autoreleasepool(|| {
                device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some(module_label),
                    source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
                })
            })
        };
        let backend = *self.backend.lock().unwrap_or_else(|e| e.into_inner());
        let needs_fs_strip = matches!(backend, Some(wgpu::Backend::Vulkan | wgpu::Backend::Gl))
            && desc.compute_entry_point.is_none()
            && (desc.fragment_entry_point.is_some() || desc.code.contains("@fragment"));
        let fs_module = if needs_fs_strip {
            crate::spirv_cache::strip_wgsl_invariant_attribute(&desc.code).map(|fs_wgsl| {
                let fs_label = format!("{module_label}.fs");
                apple_autoreleasepool(|| {
                    device.create_shader_module(wgpu::ShaderModuleDescriptor {
                        label: Some(fs_label.as_str()),
                        source: wgpu::ShaderSource::Wgsl(fs_wgsl.into()),
                    })
                })
            })
        } else {
            None
        };
        Ok((module, fs_module))
    }
}

impl WgpuKernelExecutor {
    pub(crate) fn supports_compute_for_caps(
        downlevel_flags: Option<wgpu::DownlevelFlags>,
        limits: &wgpu::Limits,
    ) -> bool {
        let downlevel_ok = downlevel_flags
            .map(|flags| flags.contains(wgpu::DownlevelFlags::COMPUTE_SHADERS))
            .unwrap_or(true);
        downlevel_ok && limits.max_compute_workgroups_per_dimension > 0
    }

    pub(crate) fn supports_scene_4bgl_for_caps(
        downlevel_flags: Option<wgpu::DownlevelFlags>,
        limits: &wgpu::Limits,
        max_vertex_ssbos: Option<u32>,
        max_fragment_ssbos: Option<u32>,
    ) -> bool {
        let (vertex_storage, fragment_storage) = downlevel_flags
            .map(|flags| {
                (
                    flags.contains(wgpu::DownlevelFlags::VERTEX_STORAGE),
                    flags.contains(wgpu::DownlevelFlags::FRAGMENT_STORAGE),
                )
            })
            .unwrap_or((true, true));
        let eff_vertex = max_vertex_ssbos.unwrap_or(limits.max_storage_buffers_per_shader_stage);
        let eff_fragment =
            max_fragment_ssbos.unwrap_or(limits.max_storage_buffers_per_shader_stage);
        vertex_storage
            && fragment_storage
            && limits.max_storage_buffers_per_shader_stage
                >= crate::scene_gpu::SCENE_4BGL_MIN_FRAGMENT_SSBOS
            && eff_vertex >= crate::scene_gpu::SCENE_4BGL_MIN_VERTEX_SSBOS
            && eff_fragment >= crate::scene_gpu::SCENE_4BGL_MIN_FRAGMENT_SSBOS
    }

    pub(crate) fn supports_cube_array_depth_for_caps(
        downlevel_flags: Option<wgpu::DownlevelFlags>,
        limits: &wgpu::Limits,
    ) -> bool {
        let downlevel_ok = downlevel_flags
            .map(|flags| flags.contains(wgpu::DownlevelFlags::CUBE_ARRAY_TEXTURES))
            .unwrap_or(true);
        downlevel_ok && limits.max_texture_array_layers >= 6
    }

    fn init_scene_4bgl(
        adapter: Option<&wgpu::Adapter>,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        max_vertex_ssbos: Option<u32>,
        max_fragment_ssbos: Option<u32>,
    ) -> Option<Scene4BglState> {
        let downlevel_flags = adapter.map(|a| a.get_downlevel_capabilities().flags);
        let limits = device.limits();
        let is_gl = adapter.is_some_and(|a| a.get_info().backend == wgpu::Backend::Gl);
        let extended_lighting =
            crate::scene_gpu::supports_extended_lighting_for_limits(is_gl, &limits);
        let forward_extras = crate::scene_gpu::supports_forward_extras_for_limits(&limits);
        let point_shadow = Self::supports_cube_array_depth_for_caps(downlevel_flags, &limits);
        let filterable_f16 = adapter
            .map(|a| {
                a.get_texture_format_features(wgpu::TextureFormat::Rgba16Float)
                    .flags
                    .contains(wgpu::TextureFormatFeatureFlags::FILTERABLE)
            })
            .unwrap_or(true);
        if Self::supports_scene_4bgl_for_caps(
            downlevel_flags,
            &limits,
            max_vertex_ssbos,
            max_fragment_ssbos,
        ) {
            Some(Scene4BglState::new(
                device,
                queue,
                extended_lighting,
                forward_extras,
                point_shadow,
                filterable_f16,
            ))
        } else {
            None
        }
    }

    pub fn from_device_and_queue(
        device: wgpu::Device,
        queue: wgpu::Queue,
        adapter_name: String,
        backend_name: String,
    ) -> Self {
        Self::from_optional_adapter_device_and_queue(
            None,
            device,
            queue,
            adapter_name,
            backend_name,
            None,
            None,
        )
    }

    pub fn from_adapter_device_and_queue(
        adapter: wgpu::Adapter,
        device: wgpu::Device,
        queue: wgpu::Queue,
    ) -> Self {
        Self::from_adapter_device_and_queue_with_stage_limits(adapter, device, queue, None, None)
    }

    pub fn from_adapter_device_and_queue_with_stage_limits(
        adapter: wgpu::Adapter,
        device: wgpu::Device,
        queue: wgpu::Queue,
        max_vertex_ssbos: Option<u32>,
        max_fragment_ssbos: Option<u32>,
    ) -> Self {
        let info = adapter.get_info();
        Self::from_optional_adapter_device_and_queue(
            Some(adapter),
            device,
            queue,
            info.name,
            format!("{:?}", info.backend),
            max_vertex_ssbos,
            max_fragment_ssbos,
        )
    }

    fn from_optional_adapter_device_and_queue(
        adapter: Option<wgpu::Adapter>,
        device: wgpu::Device,
        queue: wgpu::Queue,
        adapter_name: String,
        backend_name: String,
        max_vertex_ssbos: Option<u32>,
        max_fragment_ssbos: Option<u32>,
    ) -> Self {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        let rhi_tape_recorder = Some(
            forgeax_rhi_tape_recorder::RhiTapeRecorderController::install(
                &device,
                wgpu::TextureFormat::Bgra8Unorm,
            ),
        );
        Self::from_optional_adapter_device_and_queue_inner(
            adapter,
            device,
            queue,
            adapter_name,
            backend_name,
            max_vertex_ssbos,
            max_fragment_ssbos,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn from_optional_adapter_device_and_queue_inner(
        adapter: Option<wgpu::Adapter>,
        device: wgpu::Device,
        queue: wgpu::Queue,
        adapter_name: String,
        backend_name: String,
        max_vertex_ssbos: Option<u32>,
        max_fragment_ssbos: Option<u32>,
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        rhi_tape_recorder: Option<forgeax_rhi_tape_recorder::RhiTapeRecorderController>,
    ) -> Self {
        let scene_4bgl = Self::init_scene_4bgl(
            adapter.as_ref(),
            &device,
            &queue,
            max_vertex_ssbos,
            max_fragment_ssbos,
        );
        #[cfg(not(target_arch = "wasm32"))]
        let pipeline_cache = adapter
            .as_ref()
            .and_then(|a| crate::pipeline_cache::PersistentPipelineCache::load(a, &device));
        #[cfg(not(target_arch = "wasm32"))]
        let spirv_cache = adapter
            .as_ref()
            .and_then(|a| crate::spirv_cache::PersistentSpirvCache::new_for_adapter(a, &device));
        #[cfg(not(target_arch = "wasm32"))]
        let shader_compiler = std::sync::Arc::new(SharedShaderCompiler::new(
            device.clone(),
            adapter.as_ref().map(|a| a.get_info().backend),
            spirv_cache,
        ));
        let (adapter_driver, adapter_driver_info) = match adapter.as_ref() {
            Some(a) => {
                let info = a.get_info();
                (info.driver, info.driver_info)
            }
            None => (String::new(), String::new()),
        };
        Self {
            adapter,
            device_features: device.features(),
            device,
            queue,
            adapter_name,
            backend_name,
            adapter_driver,
            adapter_driver_info,
            pass_timing: None,
            next_pass_timing_ticket: 1,
            pass_labels: std::sync::Arc::default(),
            scene_4bgl,
            hzb_occlusion: None,
            hzb_two_phase_pending: None,
            scene_accel: SceneAccelerationState::new(),
            scene_accel_requested_this_frame: false,
            scene_accel_ever_used: false,
            #[cfg(not(target_arch = "wasm32"))]
            surface_cache: crate::surface_cache::SurfaceCacheState::new(),
            #[cfg(not(target_arch = "wasm32"))]
            runtime_card_template_builds: 0,
            #[cfg(not(target_arch = "wasm32"))]
            rt_sync_readbacks: 0,
            executed_frame_count: 0,
            surface: None,
            xr_presentation: None,
            xr_color_format: None,
            surface_suspended: false,
            host_surface_format: None,
            surface_presents: 0,
            device_generation: 1,
            recovery_count: 0,
            meshes: SlotVec::new(),
            textures: HashMap::new(),
            borrowed_textures: HashSet::new(),
            dynamic_textures: HashMap::new(),
            buffers: HashMap::new(),
            buffer_write_gen: HashMap::new(),
            next_buffer_write_gen: 1,
            material_rt_wpo_shaders: HashMap::new(),
            samplers: HashMap::new(),
            sampler_address_modes: HashMap::new(),
            shaders: HashMap::new(),
            materials: SlotVec::new(),
            pool_textures: HashMap::new(),
            pso_by_key: HashMap::new(),
            pso_by_key_msaa: HashMap::new(),
            pso_by_key_fmt: HashMap::new(),
            pso_by_slot: Vec::new(),
            pso_by_slot_overflow: HashMap::new(),
            pso_by_slot_msaa: Vec::new(),
            pso_by_slot_msaa_overflow: HashMap::new(),
            frame_binding_sets: HashMap::new(),
            frame_bg_cache: Vec::new(),
            frame_bg_index: HashMap::new(),
            pass_fullscreen_bgs: Vec::new(),
            pass_shadow_bgs: Vec::new(),
            pass_fss_view_bgs: Vec::new(),
            pass_custom_bgs: Vec::new(),
            pass_compute_bgs: Vec::new(),
            frame_uniform_buffer: None,
            frame_uniform_capacity: 0,
            mipgen_shader: None,
            mipgen_sampler: None,
            mipgen_pipelines: HashMap::new(),
            pending_readbacks: HashMap::new(),
            work_done_requested: 0,
            work_done_completed: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
            pending_staging_bytes: 0,
            pending_destroy_bytes: 0,
            pending_purge_bytes: 0,
            peak_mesh_retiring_bytes: 0,
            #[cfg(not(target_arch = "wasm32"))]
            in_flight_submissions: VecDeque::new(),
            #[cfg(not(target_arch = "wasm32"))]
            pipeline_cache,
            #[cfg(not(target_arch = "wasm32"))]
            shader_compiler,
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
            #[cfg(feature = "vello-gpu")]
            ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass::default(),
            #[cfg(feature = "vello-gpu")]
            ui_compositor: crate::ui_compositor::UiCompositorHost::default(),
            #[cfg(feature = "vello-gpu")]
            pending_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_rasterized: false,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_had_live_backdrop: false,
            #[cfg(feature = "vello-gpu")]
            vello_ui_raster_count: 0,
            #[cfg(feature = "vello-gpu")]
            ui_oracle_config: crate::ui_oracle::KernelUiOracleConfig::from_env(),
            last_exec_breakdown: FrameExecBreakdown::default(),
            #[cfg(feature = "vello-gpu")]
            frame_vello_ui_ns: 0,
            frame_uploads: crate::staging_ring::FrameUploadStaging::new(),
            observed_opaque_pass: None,
            observed_transparent_pass: None,
            pso_prewarm_resource_gen: 0,
            last_prewarmed_resource_gen: 0,
            last_prewarmed_object_count: 0,
            compiled_psos_this_frame: 0,
            #[cfg(test)]
            debug_bind_counts: std::cell::Cell::new((0, 0, 0)),
            #[cfg(test)]
            debug_compute_bg_binds: std::cell::Cell::new(0),
            mobile_post_trim_sync_frames: 0,
            split_layout_intern: HashMap::new(),
            next_split_layout_id: 1,
            prewarm_scratch: executor_memory::PrewarmScratch::default(),
            frame_batch: FrameBatchState::default(),
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_capture_scope_depth: 0,
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_headless() -> Result<Self, NativeKernelError> {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        if let Some(backends) = wgpu::Backends::from_env() {
            desc.backends = backends;
        }
        #[cfg(target_os = "windows")]
        {
            desc.flags = desc.flags.with_env();
            Self::configure_windows_dx12_options(&mut desc.backend_options.dx12);
        }
        let instance = wgpu::Instance::new(desc);
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: None,
            force_fallback_adapter: false,
            ..Default::default()
        }))
        .map_err(|_| NativeKernelError::AdapterUnavailable)?;
        Self::from_adapter(adapter, None)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_with_surface(
        instance: &wgpu::Instance,
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<Self, NativeKernelError> {
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: Some(&surface),
            force_fallback_adapter: false,
            ..Default::default()
        }))
        .map_err(|_| NativeKernelError::AdapterUnavailable)?;
        let config = Self::build_surface_configuration(&adapter, &surface, width, height)?;
        Self::from_adapter(adapter, Some((surface, config)))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn run_one_frame_selftest(&self) -> Result<(), String> {
        crate::android_policy::run_one_frame_selftest(&self.device, &self.queue)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn from_adapter(
        adapter: wgpu::Adapter,
        surface_init: Option<(wgpu::Surface<'static>, wgpu::SurfaceConfiguration)>,
    ) -> Result<Self, NativeKernelError> {
        let info = adapter.get_info();
        let (required_features, experimental_features) = Self::select_device_features(&adapter);
        let required_limits = adapter.limits();
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let memory_hints = wgpu::MemoryHints::MemoryUsage;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let memory_hints = wgpu::MemoryHints::Performance;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("forgeax-render-kernel-native"),
            required_features,
            required_limits,
            experimental_features,
            memory_hints,
            ..Default::default()
        }))
        .map_err(|e| NativeKernelError::DeviceCreation(e.to_string()))?;
        device.set_device_lost_callback(|reason, message| {
            crate::platform_log::log_error(
                "ForgeaxWgpu",
                &format!("[kernel-wgpu] device lost ({reason:?}): {message}"),
            );
        });
        device.on_uncaptured_error(std::sync::Arc::new(|err| {
            crate::platform_log::log_error(
                "ForgeaxWgpu",
                &format!("[kernel-wgpu] uncaptured wgpu error: {err}"),
            );
        }));

        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        let default_trace_fmt = surface_init
            .as_ref()
            .map(|(_, cfg)| cfg.format)
            .unwrap_or(wgpu::TextureFormat::Bgra8Unorm);
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        let rhi_tape_recorder = Some(
            forgeax_rhi_tape_recorder::RhiTapeRecorderController::install(
                &device,
                default_trace_fmt,
            ),
        );

        let surface = surface_init.map(|(surface, config)| {
            let format = config.format;
            surface.configure(&device, &config);
            NativeSurfaceState {
                surface,
                config,
                format,
            }
        });
        let scene_4bgl = Self::init_scene_4bgl(Some(&adapter), &device, &queue, None, None);
        #[cfg(not(target_arch = "wasm32"))]
        let pipeline_cache = crate::pipeline_cache::PersistentPipelineCache::load(&adapter, &device);
        #[cfg(not(target_arch = "wasm32"))]
        let spirv_cache = crate::spirv_cache::PersistentSpirvCache::new_for_adapter(&adapter, &device);
        #[cfg(not(target_arch = "wasm32"))]
        let shader_compiler = std::sync::Arc::new(SharedShaderCompiler::new(
            device.clone(),
            Some(info.backend),
            spirv_cache,
        ));

        Ok(Self {
            adapter: Some(adapter),
            device_features: device.features(),
            device,
            queue,
            adapter_name: info.name,
            backend_name: format!("{:?}", info.backend),
            adapter_driver: info.driver,
            adapter_driver_info: info.driver_info,
            pass_timing: None,
            next_pass_timing_ticket: 1,
            pass_labels: std::sync::Arc::default(),
            scene_4bgl,
            hzb_occlusion: None,
            hzb_two_phase_pending: None,
            scene_accel: SceneAccelerationState::new(),
            scene_accel_requested_this_frame: false,
            scene_accel_ever_used: false,
            #[cfg(not(target_arch = "wasm32"))]
            surface_cache: crate::surface_cache::SurfaceCacheState::new(),
            #[cfg(not(target_arch = "wasm32"))]
            runtime_card_template_builds: 0,
            #[cfg(not(target_arch = "wasm32"))]
            rt_sync_readbacks: 0,
            executed_frame_count: 0,
            surface,
            xr_presentation: None,
            xr_color_format: None,
            surface_suspended: false,
            host_surface_format: None,
            surface_presents: 0,
            device_generation: 1,
            recovery_count: 0,
            meshes: SlotVec::new(),
            textures: HashMap::new(),
            borrowed_textures: HashSet::new(),
            dynamic_textures: HashMap::new(),
            buffers: HashMap::new(),
            buffer_write_gen: HashMap::new(),
            next_buffer_write_gen: 1,
            material_rt_wpo_shaders: HashMap::new(),
            samplers: HashMap::new(),
            sampler_address_modes: HashMap::new(),
            shaders: HashMap::new(),
            materials: SlotVec::new(),
            pool_textures: HashMap::new(),
            pso_by_key: HashMap::new(),
            pso_by_key_msaa: HashMap::new(),
            pso_by_key_fmt: HashMap::new(),
            pso_by_slot: Vec::new(),
            pso_by_slot_overflow: HashMap::new(),
            pso_by_slot_msaa: Vec::new(),
            pso_by_slot_msaa_overflow: HashMap::new(),
            frame_binding_sets: HashMap::new(),
            frame_bg_cache: Vec::new(),
            frame_bg_index: HashMap::new(),
            pass_fullscreen_bgs: Vec::new(),
            pass_shadow_bgs: Vec::new(),
            pass_fss_view_bgs: Vec::new(),
            pass_custom_bgs: Vec::new(),
            pass_compute_bgs: Vec::new(),
            frame_uniform_buffer: None,
            frame_uniform_capacity: 0,
            mipgen_shader: None,
            mipgen_sampler: None,
            mipgen_pipelines: HashMap::new(),
            pending_readbacks: HashMap::new(),
            work_done_requested: 0,
            work_done_completed: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
            pending_staging_bytes: 0,
            pending_destroy_bytes: 0,
            pending_purge_bytes: 0,
            peak_mesh_retiring_bytes: 0,
            #[cfg(not(target_arch = "wasm32"))]
            in_flight_submissions: VecDeque::new(),
            #[cfg(not(target_arch = "wasm32"))]
            pipeline_cache,
            #[cfg(not(target_arch = "wasm32"))]
            shader_compiler,
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
            #[cfg(feature = "vello-gpu")]
            ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass::default(),
            #[cfg(feature = "vello-gpu")]
            ui_compositor: crate::ui_compositor::UiCompositorHost::default(),
            #[cfg(feature = "vello-gpu")]
            pending_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui: None,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_rasterized: false,
            #[cfg(feature = "vello-gpu")]
            retained_vello_ui_had_live_backdrop: false,
            #[cfg(feature = "vello-gpu")]
            vello_ui_raster_count: 0,
            #[cfg(feature = "vello-gpu")]
            ui_oracle_config: crate::ui_oracle::KernelUiOracleConfig::from_env(),
            last_exec_breakdown: FrameExecBreakdown::default(),
            #[cfg(feature = "vello-gpu")]
            frame_vello_ui_ns: 0,
            frame_uploads: crate::staging_ring::FrameUploadStaging::new(),
            observed_opaque_pass: None,
            observed_transparent_pass: None,
            pso_prewarm_resource_gen: 0,
            last_prewarmed_resource_gen: 0,
            last_prewarmed_object_count: 0,
            compiled_psos_this_frame: 0,
            #[cfg(test)]
            debug_bind_counts: std::cell::Cell::new((0, 0, 0)),
            #[cfg(test)]
            debug_compute_bg_binds: std::cell::Cell::new(0),
            mobile_post_trim_sync_frames: 0,
            split_layout_intern: HashMap::new(),
            next_split_layout_id: 1,
            prewarm_scratch: executor_memory::PrewarmScratch::default(),
            frame_batch: FrameBatchState::default(),
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_tape_recorder,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            rhi_capture_scope_depth: 0,
        })
    }

    /// The format swapchain passes draw in: OpenXR color format, else the owned surface's,
    /// else the host's, else RGBA8.
    pub(crate) fn swapchain_format(&self) -> wgpu::TextureFormat {
        self.xr_color_format
            .or_else(|| self.surface.as_ref().map(|s| s.format))
            .or(self.host_surface_format)
            .unwrap_or(wgpu::TextureFormat::Rgba8Unorm)
    }

    /// Names the passes of the current graph; index 0 is the unnamed pass.
    pub fn set_pass_labels(&mut self, labels: Vec<String>) {
        self.pass_labels = std::sync::Arc::new(labels);
    }

    /// Starts timing every executed pass with timestamp queries. Returns false, and times
    /// nothing, when the device lacks the timestamp-query feature.
    pub fn enable_pass_timing(&mut self, max_passes: u32, max_frames: u32) -> bool {
        if !self.device_features.contains(wgpu::Features::TIMESTAMP_QUERY) {
            return false;
        }
        self.disable_pass_timing();
        let mut timing = crate::pass_timing::PassTiming::new(
            &self.device,
            &self.queue,
            max_passes,
            max_frames,
        );
        timing.next_ticket = self.next_pass_timing_ticket;
        self.pass_timing = Some(timing);
        true
    }

    pub fn disable_pass_timing(&mut self) {
        if let Some(timing) = self.pass_timing.take() {
            self.next_pass_timing_ticket = timing.next_ticket;
            self.frame_batch.timing_active = false;
        }
    }

    /// Nanoseconds per timestamp tick, or `None` when the device cannot time passes.
    pub fn timestamp_period_ns(&self) -> Option<f32> {
        self.device_features
            .contains(wgpu::Features::TIMESTAMP_QUERY)
            .then(|| self.queue.get_timestamp_period())
    }

    /// The timing ticket of the frame submitted last, or 0 when it was not timed.
    pub fn take_pass_timing_ticket(&mut self) -> u32 {
        self.pass_timing
            .as_mut()
            .map_or(0, |timing| timing.take_last_ticket())
    }

    /// `[dropped, label, kind, begin tick, end tick, ...]` for a ticket, or `None` while the
    /// result is still mapping.
    pub fn poll_pass_timing(&mut self, ticket: u32) -> Result<Option<Vec<u64>>, NativeKernelError> {
        let _ = self.device.poll(wgpu::PollType::Poll);
        self.pass_timing
            .as_mut()
            .ok_or_else(|| NativeKernelError::CoreError("pass timing is not enabled".to_owned()))?
            .poll(ticket)
            .map_err(NativeKernelError::CoreError)
    }

    pub fn release_pass_timing(&mut self, ticket: u32) {
        if let Some(timing) = self.pass_timing.as_mut() {
            timing.release(ticket);
        }
    }

    /// Whether scene shaders can read a light-function atlas and IES/cookie arrays.
    pub fn supports_extended_lighting(&self) -> bool {
        self.scene_4bgl
            .as_ref()
            .is_some_and(|scene| scene.supports_extended_lighting())
    }

    /// Whether scene shaders carry the forward-extras bindings (`17..=21`: HZB, SSR history,
    /// SSAO mask, and reflection probes).
    pub fn supports_forward_extras(&self) -> bool {
        self.scene_4bgl
            .as_ref()
            .is_some_and(|scene| scene.supports_forward_extras())
    }

    /// Whether the device supports compute shaders (`DownlevelFlags::COMPUTE_SHADERS` and
    /// `max_compute_workgroups_per_dimension > 0`).
    pub fn supports_compute(&self) -> bool {
        let downlevel_flags = self
            .adapter
            .as_ref()
            .map(|a| a.get_downlevel_capabilities().flags);
        Self::supports_compute_for_caps(downlevel_flags, &self.device.limits())
    }

    /// Whether the active device negotiated `primitive-index` (`@builtin(primitive_index)`).
    pub fn supports_primitive_index(&self) -> bool {
        self.device_features.contains(wgpu::Features::PRIMITIVE_INDEX)
    }

    /// Device limits ordered identically to `KERNEL_DEVICE_LIMIT_NAMES`.
    pub fn device_limits_vec(&self) -> Vec<u32> {
        let limits = self.device.limits();
        vec![
            limits.max_texture_dimension_2d,
            limits.max_texture_array_layers,
            limits.max_sampled_textures_per_shader_stage,
            limits.max_samplers_per_shader_stage,
            limits.max_uniform_buffers_per_shader_stage,
            limits.max_storage_buffers_per_shader_stage,
            limits.max_bind_groups,
            limits.max_vertex_attributes,
            limits.max_color_attachments,
            limits.max_color_attachment_bytes_per_sample,
            limits.max_storage_textures_per_shader_stage,
            limits.max_compute_workgroups_per_dimension,
            limits.max_storage_buffer_binding_size.min(u64::from(u32::MAX)) as u32,
            limits.max_buffer_size.min(u64::from(u32::MAX)) as u32,
        ]
    }

    /// Whether the adapter supports `texture_depth_cube_array` (`DownlevelFlags::CUBE_ARRAY_TEXTURES`
    /// and `max_texture_array_layers >= 6`).
    pub fn supports_cube_array_depth(&self) -> bool {
        let downlevel_flags = self
            .adapter
            .as_ref()
            .map(|a| a.get_downlevel_capabilities().flags);
        Self::supports_cube_array_depth_for_caps(downlevel_flags, &self.device.limits())
    }

    /// Whether `rgba16float` textures support linear filtering (hardware bilinear LTC LUTs).
    pub fn supports_float16_filterable(&self) -> bool {
        self.adapter
            .as_ref()
            .map(|a| {
                a.get_texture_format_features(wgpu::TextureFormat::Rgba16Float)
                    .flags
                    .contains(wgpu::TextureFormatFeatureFlags::FILTERABLE)
            })
            .unwrap_or(true)
    }

    fn format_renderable(&self, fmt: wgpu::TextureFormat) -> bool {
        self.adapter
            .as_ref()
            .map(|a| {
                a.get_texture_format_features(fmt)
                    .allowed_usages
                    .contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
            })
            .unwrap_or(true)
    }

    /// Bits use the channel count (1, 2, 4). Only report *enabled* storage reads.
    /// An adapter may offer more formats than the device negotiated.
    pub fn float16_storage_load_mask(&self) -> u32 {
        use wgpu::{Features, TextureFormat as F, TextureFormatFeatureFlags as Flags, TextureUsages};
        if !self.supports_compute() {
            return 0;
        }
        let extended = self.device_features
            .contains(Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES);
        let mut mask = 0;
        for (format, channels) in [(F::R16Float, 1), (F::Rg16Float, 2), (F::Rgba16Float, 4)] {
            let caps = match &self.adapter {
                Some(adapter) if extended => adapter.get_texture_format_features(format),
                _ => format.guaranteed_format_features(self.device_features),
            };
            if caps.allowed_usages.contains(TextureUsages::STORAGE_BINDING)
                && caps.flags.contains(Flags::STORAGE_READ_ONLY | Flags::STORAGE_WRITE_ONLY)
            {
                mask |= channels;
            }
        }
        mask
    }

    pub fn supports_r16float_renderable(&self) -> bool {
        self.format_renderable(wgpu::TextureFormat::R16Float)
    }

    pub fn supports_rg16float_renderable(&self) -> bool {
        self.format_renderable(wgpu::TextureFormat::Rg16Float)
    }

    pub fn supports_rgba16float_renderable(&self) -> bool {
        self.format_renderable(wgpu::TextureFormat::Rgba16Float)
    }

    pub fn supports_rgba32float_renderable(&self) -> bool {
        self.format_renderable(wgpu::TextureFormat::Rgba32Float)
    }

    pub fn max_color_attachments(&self) -> u32 {
        self.device.limits().max_color_attachments
    }

    pub fn max_color_attachment_bytes_per_sample(&self) -> u32 {
        self.device.limits().max_color_attachment_bytes_per_sample
    }

    /// Binds kernel texture `atlas` and buffer `info` as the scene's light-function atlas;
    /// `None` restores the fallback that leaves every light unmodulated.
    pub fn set_scene_light_function_atlas(&mut self, atlas: Option<u32>, info: Option<u32>) {
        let atlas = atlas.and_then(|id| self.textures.get(&id).map(|tex| (id, tex.view.clone())));
        let info = info.and_then(|id| self.buffers.get(&id).cloned().map(|buf| (id, buf)));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_light_function_atlas(&self.device, atlas, info);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Binds kernel texture `map` as the scene's cloud shadow map; `None` restores the
    /// fallback.
    /// Creates or frees the per-row world-bounds buffer that occlusion tests bind.
    pub fn set_scene_bounds_enabled(&mut self, enabled: bool) {
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_bounds_enabled(
                &self.device,
                self.frame_batch.deferred_buffers_mut(),
                enabled,
            );
        }
    }

    /// Bytes of the world-bounds buffer; 0 while it is not enabled.
    pub fn scene_bounds_bytes(&self) -> u64 {
        self.scene_4bgl.as_ref().map_or(0, |scene| scene.bounds_bytes())
    }

    /// Creates or frees the buffers behind occluded draws.
    pub fn set_scene_occlusion_draws_enabled(&mut self, enabled: bool) {
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_occlusion_draws_enabled(
                &self.device,
                self.frame_batch.deferred_buffers_mut(),
                enabled,
            );
        }
    }

    /// Bytes of the occluded draws' buffers; 0 while they are not enabled.
    pub fn scene_occlusion_draws_bytes(&self) -> u64 {
        self.scene_4bgl.as_ref().map_or(0, |scene| scene.occlusion_draws_bytes())
    }

    /// Whether the device can draw indirectly with a first instance, which occluded draws need.
    pub fn supports_occlusion_draws(&self) -> bool {
        self.scene_4bgl.is_some() && self.supports_indirect_first_instance()
    }

    /// The planned frame's occlusion candidates and occluded draws, for the next scene sync.
    pub fn set_occlusion_plan(
        &mut self,
        slots: [u32; 2],
        draws: &forgeax_render_kernel_core::draw_list::OcclusionDraws,
    ) {
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_occlusion_slots(slots, draws.args.len() / 5);
            scene.upload_occlusion_draws(
                &self.device,
                &mut self.frame_uploads,
                self.frame_batch.deferred_buffers_mut(),
                slots,
                &draws.args,
                &draws.slot_draw,
            );
        }
    }

    pub fn set_scene_cloud_shadow(&mut self, map: Option<u32>) {
        let map = map.and_then(|id| self.textures.get(&id).map(|tex| (id, tex.view.clone())));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_cloud_shadow(&self.device, map);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Binds the IES and cookie array textures, their sampler and the per-light modifier
    /// buffer; `None` restores the matching fallback.
    pub fn set_scene_light_modifiers(
        &mut self,
        ies: Option<u32>,
        cookie: Option<u32>,
        sampler: Option<u32>,
        info: Option<u32>,
    ) {
        let array_view = |textures: &HashMap<u32, NativeTex>, id: Option<u32>| {
            id.and_then(|id| {
                textures
                    .get(&id)
                    .and_then(|tex| tex.array_view.clone())
                    .map(|view| (id, view))
            })
        };
        let ies = array_view(&self.textures, ies);
        let cookie = array_view(&self.textures, cookie);
        let sampler = sampler.and_then(|id| self.samplers.get(&id).cloned().map(|s| (id, s)));
        let info = info.and_then(|id| self.buffers.get(&id).cloned().map(|b| (id, b)));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_light_modifiers(&self.device, ies, cookie, sampler, info);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Binds the scene's multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table UBO;
    /// `None` restores the fallbacks.
    pub fn set_scene_reflection_probes(
        &mut self,
        pmrem_array: Option<u32>,
        table: Option<u32>,
    ) {
        let pmrem = pmrem_array.and_then(|id| {
            self.textures
                .get(&id)
                .and_then(|tex| tex.array_view.clone())
                .map(|view| (id, view))
        });
        let table = table.and_then(|id| self.buffers.get(&id).cloned().map(|b| (id, b)));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_reflection_probes(&self.device, pmrem, table);
        }
        self.invalidate_frame_bg_cache();
    }

    fn lookup_scene_tex(&self, id: u32) -> Option<&NativeTex> {
        if (id & TEMP_TEXTURE_TAG_BIT) != 0 {
            self.pool_textures.get(&(id & !TEMP_TEXTURE_TAG_BIT))
        } else {
            self.textures
                .get(&id)
                .or_else(|| self.dynamic_textures.get(&id))
        }
    }

    /// Binds the 3 typed shadow arrays (`@binding(2)` CSM `2d-array`, `@binding(22)` Spot `2d-array`,
    /// `@binding(23)` Point `cube-array` when supported); `None` restores the Reverse-Z `0.0` fallback.
    pub fn set_scene_shadow_arrays(
        &mut self,
        csm_tex_id: Option<u32>,
        spot_tex_id: Option<u32>,
        point_tex_id: Option<u32>,
    ) {
        let csm = csm_tex_id.and_then(|id| {
            self.lookup_scene_tex(id)
                .and_then(|tex| tex.array_view.clone())
                .map(|view| (id, view))
        });
        let spot = spot_tex_id.and_then(|id| {
            self.lookup_scene_tex(id)
                .and_then(|tex| tex.array_view.clone())
                .map(|view| (id, view))
        });
        let point = point_tex_id.and_then(|id| {
            self.lookup_scene_tex(id)
                .and_then(|tex| tex.cube_array_view.clone())
                .map(|view| (id, view))
        });
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_shadow_arrays(&self.device, csm, spot, point);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Phase-1 compatibility wrapper forwarding single CSM shadow map binding to `set_scene_shadow_arrays`.
    pub fn set_scene_shadow_map(&mut self, tex_id: Option<u32>) {
        self.set_scene_shadow_arrays(tex_id, None, None);
    }

    /// Binds the Heitz 64x64 `rgba16float` LTC LUT textures (`@binding(24)` Lambert, `@binding(25)` GGX);
    /// `None` restores the 1x1 identity fallback.
    pub fn set_scene_ltc_textures(
        &mut self,
        lambert_tex_id: Option<u32>,
        ggx_tex_id: Option<u32>,
    ) {
        let lambert = lambert_tex_id
            .and_then(|id| self.textures.get(&id).map(|tex| (id, tex.view.clone())));
        let ggx = ggx_tex_id
            .and_then(|id| self.textures.get(&id).map(|tex| (id, tex.view.clone())));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_ltc_textures(&self.device, lambert, ggx);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Binds the inline planar reflection HDR texture (`@binding(26)`) and 112-byte
    /// `PlanarReflectionUniform` UBO (`@binding(27)`); `None` restores disabled black fallbacks.
    pub fn set_scene_planar_reflection(
        &mut self,
        reflection_tex_id: Option<u32>,
        uniform_buf_id: Option<u32>,
    ) {
        let reflection = reflection_tex_id
            .and_then(|id| self.lookup_scene_tex(id).map(|tex| (id, tex.view.clone())));
        let uniform = uniform_buf_id
            .and_then(|id| self.buffers.get(&id).cloned().map(|b| (id, b)));
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_planar_reflection(&self.device, reflection, uniform);
        }
        self.invalidate_frame_bg_cache();
    }

    /// Uploads the 80-byte forward screen-shadow skylight uniform buffer (plus optional trailing
    /// 112-byte `SkyShPolynomial` payload when `bytes.len() > 80`).
    pub fn set_forward_screen_skylight(&mut self, bytes: &[u8]) {
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.upload_forward_screen_skylight(&self.device, &self.queue, bytes);
        }
    }

    /// Uploads the 112-byte L2 `SkyShPolynomial` uniform for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`.
    pub fn set_forward_screen_sky_sh(&mut self, bytes: &[u8]) {
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.upload_forward_screen_sky_sh(&self.device, &self.queue, bytes);
        }
    }

    /// Sets the active 2D environment prefilter texture id for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`
    /// (`@group(2) @binding(32)`). `None` clears the explicit override.
    pub fn set_forward_screen_prefilter(&mut self, tex_id: Option<u32>) {
        // Only the dedicated forward-screen scene group reads this override.
        // Scene4BglState invalidates that group when the selected ID changes.
        if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.set_forward_screen_prefilter_tex_id(tex_id);
        }
    }

    /// Uploads deferred visible-surface indirection rows, previous-frame object transforms,
    /// and the 144-byte temporal view uniform.
    pub fn upload_visible_surface_data(
        &mut self,
        visible_surface_rows: &[u32],
        prev_objects_bytes: &[u8],
        temporal_view_bytes: &[u8],
    ) {
        let reallocated = if let Some(scene) = self.scene_4bgl.as_mut() {
            scene.upload_visible_surface_data(
                &self.device,
                &self.queue,
                self.frame_batch.deferred_buffers_mut(),
                visible_surface_rows,
                prev_objects_bytes,
                temporal_view_bytes,
            )
        } else {
            false
        };
        if reallocated {
            self.invalidate_frame_bg_cache();
        }
    }

    /// Returns true when this device supports compute-driven Reverse-Z HZB occlusion culling.
    pub fn supports_hzb_occlusion(&self) -> bool {
        self.scene_4bgl.is_some() && supports_hzb_occlusion(&self.device, &self.backend_name)
    }

    /// Returns true when the device enabled WebGPU `indirect-first-instance`.
    pub fn supports_indirect_first_instance(&self) -> bool {
        self.device_features
            .contains(wgpu::Features::INDIRECT_FIRST_INSTANCE)
    }

    /// Arms or disarms visible-surface two-phase HZB culling (`bounds_mode = 0`).
    pub fn set_visible_surface_two_phase(&mut self, pending: Option<TwoPhaseHzbPending>) {
        if pending.is_some() && self.supports_hzb_occlusion() {
            self.hzb_two_phase_pending = pending;
        } else {
            self.hzb_two_phase_pending = None;
        }
    }

    /// Uploads compute-only per-object temporal bounds (`PrevObjectTemporalGpu`, 112 B/row)
    /// and arms general two-phase HZB occlusion culling (`bounds_mode = 1`).
    pub fn upload_occlusion_culling_data(
        &mut self,
        object_bounds_bytes: &[u8],
        byte_len: usize,
        pending: Option<TwoPhaseHzbPending>,
    ) {
        let Some(tp) = pending else {
            self.hzb_two_phase_pending = None;
            return;
        };
        if !self.supports_hzb_occlusion() {
            self.hzb_two_phase_pending = None;
            return;
        }
        let hzb = self
            .hzb_occlusion
            .get_or_insert_with(HzbOcclusionController::new);
        hzb.upload_object_bounds_table(
            &self.device,
            &self.queue,
            self.frame_batch.deferred_buffers_mut(),
            object_bounds_bytes,
            byte_len,
        );
        self.hzb_two_phase_pending = Some(tp);
    }

    /// Resets HZB temporal history so the next frame runs conservative early visibility.
    pub fn reset_visible_surface_hzb(&mut self) {
        if let Some(ref mut hzb) = self.hzb_occlusion {
            hzb.reset_history();
        }
        self.hzb_two_phase_pending = None;
    }

    pub fn hzb_prev_info(&self) -> Option<HzbPyramidInfo> {
        self.hzb_occlusion.as_ref().and_then(|h| h.prev_hzb_info())
    }

    pub fn hzb_pyramid_memory_bytes(&self) -> u64 {
        self.hzb_occlusion
            .as_ref()
            .map_or(0, |h| h.pyramid_memory_bytes())
    }

    pub fn hzb_is_history_valid(&self) -> bool {
        self.hzb_occlusion
            .as_ref()
            .is_some_and(|h| h.is_history_valid())
    }

    /// Attaches split vertex stream descriptors to a live mesh, updating `mesh.vertex_stride`
    /// to Stream 0's position stride (e.g. `12` bytes for planar `splitVertexData`) so HWRT
    /// `BlasTriangleGeometry` and `compute_mesh_face_normals` read Stream 0 positions accurately.
    /// Resolves `(pos_byte_offset, pos_array_stride)` for `@location(0)` across split vertex streams.
    pub fn resolve_split_stream_position_layout(
        streams: &[NativeMeshVertexStreamDesc],
    ) -> Option<(u64, u64)> {
        for s in streams {
            if s.array_stride < 12 {
                continue;
            }
            if let Some(attr) = s.attributes.iter().find(|a| a.shader_location == 0) {
                if attr.offset.saturating_add(12) <= s.array_stride {
                    return Some((s.offset.saturating_add(attr.offset), s.array_stride));
                }
            }
        }
        streams
            .first()
            .filter(|s| s.array_stride >= 12 && s.attributes.is_empty())
            .map(|s| (s.offset, s.array_stride))
    }

    pub(super) fn intern_split_layout(&mut self, streams: &[NativeMeshVertexStreamDesc]) -> u32 {
        let sig: SplitStreamLayoutSig = streams
            .iter()
            .map(|s| SplitStreamSigEntry {
                stride: s.array_stride,
                attributes: s.attributes.clone(),
            })
            .collect();
        if let Some(&id) = self.split_layout_intern.get(&sig) {
            return id;
        }
        let id = self.next_split_layout_id.max(1);
        self.next_split_layout_id = id.wrapping_add(1).max(1);
        self.split_layout_intern.insert(sig, id);
        id
    }

    pub fn set_mesh_vertex_streams(
        &mut self,
        mesh_id: u32,
        streams: Vec<NativeMeshVertexStreamDesc>,
    ) {
        if streams.is_empty() {
            self.meshes.vertex_streams.remove(&mesh_id);
            let mut layout_changed = false;
            if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
                mesh.split_layout_id = 0;
                mesh.split_stream_ranges.clear();
                if mesh.vertex_stride != mesh.raw_vertex_stride || mesh.vertex_pos_offset != 0 {
                    mesh.vertex_pos_offset = 0;
                    mesh.vertex_stride = mesh.raw_vertex_stride;
                    mesh.version = mesh.version.wrapping_add(1);
                    #[cfg(not(target_arch = "wasm32"))]
                    {
                        mesh.rt_triangles = None;
                        mesh.submesh_local_bounds = None;
                        if !mesh.has_cooked_card_templates {
                            mesh.submesh_card_templates = None;
                        }
                    }
                    layout_changed = true;
                } else {
                    #[cfg(not(target_arch = "wasm32"))]
                    {
                        mesh.rt_triangles = None;
                        mesh.submesh_local_bounds = None;
                        if !mesh.has_cooked_card_templates {
                            mesh.submesh_card_templates = None;
                        }
                    }
                    layout_changed = true;
                }
            }
            if layout_changed {
                self.scene_accel
                    .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
            }
        } else if self.meshes.get(&mesh_id).is_some() {
            let layout_id = self.intern_split_layout(&streams);
            let ranges: Vec<(u64, u64)> = streams.iter().map(|s| (s.offset, s.size)).collect();
            let pos_layout = Self::resolve_split_stream_position_layout(&streams);
            if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
                mesh.split_layout_id = layout_id;
                mesh.split_stream_ranges = ranges;
                if let Some((pos_offset, stride)) = pos_layout {
                    if mesh.vertex_stride != stride || mesh.vertex_pos_offset != pos_offset {
                        mesh.vertex_pos_offset = pos_offset;
                        mesh.vertex_stride = stride;
                        mesh.version = mesh.version.wrapping_add(1);
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                {
                    mesh.rt_triangles = None;
                    mesh.submesh_local_bounds = None;
                    if !mesh.has_cooked_card_templates {
                        mesh.submesh_card_templates = None;
                    }
                }
            }
            self.meshes.vertex_streams.insert(mesh_id, streams);
            self.scene_accel
                .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
        }
    }

    /// Overrides or clears a mesh's slot-0 GPU vertex buffer (e.g. Cloth/Flesh/Morph output).
    pub fn set_mesh_external_vertex_buffer(
        &mut self,
        mesh_id: u32,
        buffer_id: Option<u32>,
    ) -> Result<(), NativeKernelError> {
        if self.meshes.get(&mesh_id).is_none() {
            return Err(NativeKernelError::ResourceNotFound(format!("mesh {mesh_id}")));
        }
        let old = match buffer_id {
            Some(bid) => {
                self.bump_buffer_write_gen(bid);
                self.meshes.external_vb.insert(mesh_id, bid)
            }
            None => self.meshes.external_vb.remove(&mesh_id),
        };
        if old != buffer_id {
            self.retire_mesh_vertex_binding(mesh_id);
        }
        Ok(())
    }

    /// Registers or clears a Custom Surface RT WPO compute shader (`cs_rt_wpo_deform`) for `mat_id`.
    pub fn set_material_rt_wpo_shader(&mut self, mat_id: u32, shader_id: Option<u32>) {
        match shader_id {
            Some(sid) if sid != 0 => {
                self.material_rt_wpo_shaders.insert(mat_id, sid);
            }
            _ => {
                self.material_rt_wpo_shaders.remove(&mat_id);
            }
        }
    }

    #[inline]
    pub(super) fn bump_buffer_write_gen(&mut self, buf_id: u32) {
        let g = self.next_buffer_write_gen;
        self.next_buffer_write_gen = self.next_buffer_write_gen.wrapping_add(1).max(1);
        self.buffer_write_gen.insert(buf_id, g);
    }

    /// Sets the optional split vertex stream cap for a registered shader program.
    /// Sets an explicit bitmask of mesh split vertex stream indices (bits 0..30) bound by `shader_id`,
    /// preserving any `step_mode == "instance"` vertex buffer slots declared on the shader.
    pub fn set_shader_vertex_stream_mask(&mut self, shader_id: u32, mask: Option<u32>) {
        let selector = mask.map(|m| {
            self::executor_pipelines::SPLIT_STREAM_MASK_TAG_BIT | (m & 0x7FFF_FFFF)
        });
        self.set_shader_max_vertex_stream_count(shader_id, selector);
    }

    /// Sets the `f64` camera-relative `TranslatedWorld` shift (`-cameraPos`) applied on CPU before
    /// casting object, instance-batch, and punctual-light positions to `f32`.
    pub fn set_pre_view_translation(&mut self, tx: f64, ty: f64, tz: f64) {
        if let Some(ref mut s) = self.scene_4bgl {
            s.set_pre_view_translation([tx, ty, tz]);
        }
    }

    #[inline]
    pub fn pre_view_translation(&self) -> [f64; 3] {
        self.scene_4bgl.as_ref().map_or([0.0, 0.0, 0.0], |s| s.pre_view_translation())
    }

    /// Registers an authoritative `f64` world-space origin for `object_id` so large-world
    /// `TranslatedWorld` subtraction (`origin_f64 + pre_view_translation_f64`) preserves sub-mm precision.
    pub fn set_object_world_origin_f64(&mut self, object_id: u32, ox: f64, oy: f64, oz: f64) {
        if let Some(ref mut s) = self.scene_4bgl {
            s.set_object_world_origin_f64(object_id, [ox, oy, oz]);
        }
    }

    pub fn remove_object_world_origin_f64(&mut self, object_id: u32) {
        if let Some(ref mut s) = self.scene_4bgl {
            s.remove_object_world_origin_f64(object_id);
        }
    }

    pub fn set_shader_max_vertex_stream_count(
        &mut self,
        shader_id: u32,
        max_streams: Option<u32>,
    ) {
        let key = Self::shader_map_key(shader_id);
        if let Some(shader) = self.shaders.get_mut(&key) {
            shader.max_vertex_stream_count = max_streams;
        }
    }

    /// The device this executor submits to.
    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    /// Returns the `wgpu::Buffer` owned by kernel handle `id`, if live.
    pub fn buffer(&self, id: u32) -> Option<&wgpu::Buffer> {
        self.buffers.get(&id)
    }

    pub fn device_generation(&self) -> u64 {
        self.device_generation
    }

    pub fn recovery_count(&self) -> u64 {
        self.recovery_count
    }

    pub fn supports_scene_4bgl(&self) -> bool {
        self.scene_4bgl.is_some()
    }

    pub fn supports_rg11b10ufloat_renderable(&self) -> bool {
        self.device_features
            .contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE)
    }

    pub fn supports_depth32float_stencil8(&self) -> bool {
        self.device_features
            .contains(wgpu::Features::DEPTH32FLOAT_STENCIL8)
    }






    /// Recreates `wgpu::Device`, `wgpu::Queue`, `Scene4BglState`, and reconfigures any attached
    /// swapchain surface from the retained adapter after a device loss. Clears all old GPU handles
    /// and returns the incremented `device_generation`.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn recover_device(&mut self) -> Result<u64, NativeKernelError> {
        self.poll_device_sync();
        let adapter = self.adapter.as_ref().ok_or_else(|| {
            NativeKernelError::DeviceCreation("no adapter retained for recovery".to_owned())
        })?;
        let (required_features, experimental_features) = Self::select_device_features(adapter);
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let memory_hints = wgpu::MemoryHints::MemoryUsage;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let memory_hints = wgpu::MemoryHints::Performance;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                label: Some("forgeax-render-kernel-native-recovered"),
                required_features,
                required_limits: adapter.limits(),
                experimental_features,
                memory_hints,
                ..Default::default()
            }))
            .map_err(|e| NativeKernelError::DeviceCreation(e.to_string()))?;
        device.set_device_lost_callback(|reason, message| {
            crate::platform_log::log_error(
                "ForgeaxWgpu",
                &format!("[kernel-wgpu] recovered device lost ({reason:?}): {message}"),
            );
        });
        device.on_uncaptured_error(std::sync::Arc::new(|err| {
            crate::platform_log::log_error(
                "ForgeaxWgpu",
                &format!("[kernel-wgpu] uncaptured wgpu error (recovered): {err}"),
            );
        }));

        // The new device was acquired. Drop old query sets and mapped results
        // together; callers re-enable profiling against the negotiated features.
        if self.frame_batch.is_active() {
            self.abort_frame_batch();
        }
        self.disable_pass_timing();
        // HZB pipelines, pyramid history and pending bounds belong to the old device.
        self.hzb_occlusion = None;
        self.hzb_two_phase_pending = None;
        self.meshes.clear();
        self.split_layout_intern.clear();
        self.next_split_layout_id = 1;
        self.prewarm_scratch = executor_memory::PrewarmScratch::default();
        self.scene_accel.clear(None);
        self.scene_accel_requested_this_frame = false;
        self.scene_accel_ever_used = false;
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.surface_cache.dispose();
            self.runtime_card_template_builds = 0;
            self.rt_sync_readbacks = 0;
        }
        self.textures.clear();
        self.borrowed_textures.clear();
        self.dynamic_textures.clear();
        self.buffers.clear();
        self.buffer_write_gen.clear();
        self.samplers.clear();
        self.sampler_address_modes.clear();
        self.shaders.clear();
        self.materials.clear();
        self.material_rt_wpo_shaders.clear();
        self.pool_textures.clear();
        self.pso_by_key.clear();
        self.pso_by_key_msaa.clear();
        self.pso_by_key_fmt.clear();
        self.pso_by_slot.clear();
        self.pso_by_slot_overflow.clear();
        self.pso_by_slot_msaa.clear();
        self.pso_by_slot_msaa_overflow.clear();
        self.frame_binding_sets.clear();
        self.invalidate_frame_bg_cache();
        self.frame_uniform_buffer = None;
        self.frame_uniform_capacity = 0;
        self.frame_uploads.clear_and_destroy();
        self.observed_opaque_pass = None;
        self.observed_transparent_pass = None;
        self.last_prewarmed_resource_gen = 0;
        self.last_prewarmed_object_count = 0;
        self.compiled_psos_this_frame = 0;
        self.mipgen_shader = None;
        self.mipgen_sampler = None;
        self.mipgen_pipelines.clear();
        self.pending_readbacks.clear();
        self.pending_staging_bytes = 0;
        self.pending_destroy_bytes = 0;
        self.peak_mesh_retiring_bytes = 0;
        #[cfg(not(target_arch = "wasm32"))]
        self.in_flight_submissions.clear();
        #[cfg(feature = "vello-gpu")]
        {
            self.vello_gpu_host = None;
            self.ui_backdrop_blur.clear_and_destroy();
            self.ui_compositor.clear_and_destroy();
            if let Some(old) = self.pending_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            if let Some(old) = self.retained_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            self.retained_vello_ui_rasterized = false;
            self.retained_vello_ui_had_live_backdrop = false;
        }

        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            let default_fmt = self
                .surface
                .as_ref()
                .map(|s| s.format)
                .unwrap_or(wgpu::TextureFormat::Bgra8Unorm);
            if let Some(ref rec) = self.rhi_tape_recorder {
                rec.reinstall_after_recovery(&device, default_fmt);
            }
        }
        self.scene_4bgl = Self::init_scene_4bgl(self.adapter.as_ref(), &device, &queue, None, None);
        #[cfg(not(target_arch = "wasm32"))]
        {
            if let Some(mut old_pc) = self.pipeline_cache.take() {
                old_pc.flush_to_disk(false);
            }
            self.pipeline_cache = self
                .adapter
                .as_ref()
                .and_then(|adp| crate::pipeline_cache::PersistentPipelineCache::load(adp, &device));
            let spirv_cache = self
                .adapter
                .as_ref()
                .and_then(|adp| crate::spirv_cache::PersistentSpirvCache::new_for_adapter(adp, &device));
            self.shader_compiler.replace_device(
                device.clone(),
                self.adapter.as_ref().map(|adp| adp.get_info().backend),
                spirv_cache,
            );
        }
        if let Some(ref mut s) = self.surface {
            if s.config.width > 0 && s.config.height > 0 {
                s.surface.configure(&device, &s.config);
            }
        }
        self.device_features = device.features();
        self.device = device;
        self.queue = queue;
        self.device_generation += 1;
        self.recovery_count += 1;
        Ok(self.device_generation)
    }

    #[allow(clippy::too_many_arguments)]
    fn merge_custom_material_bindings(
        layout_entries: &[NativeCustomMaterialLayoutEntry],
        custom_bindings: &[NativeCustomMaterialBinding],
        base_color_texture_id: Option<u32>,
        sampler_id: Option<u32>,
        normal_texture_id: Option<u32>,
        metallic_roughness_texture_id: Option<u32>,
        emissive_texture_id: Option<u32>,
        occlusion_texture_id: Option<u32>,
    ) -> Vec<NativeCustomMaterialBinding> {
        let mut merged = Vec::with_capacity(custom_bindings.len() + 6);
        let mut seen = HashSet::with_capacity(custom_bindings.len());
        for b in custom_bindings {
            seen.insert(b.binding);
            merged.push(b.clone());
        }
        for entry in layout_entries {
            if seen.contains(&entry.binding) {
                continue;
            }
            if entry.binding == 2 && entry.kind == "sampler-filtering" {
                if let Some(sid) = sampler_id {
                    merged.push(NativeCustomMaterialBinding {
                        binding: 2,
                        kind: "sampler".to_owned(),
                        texture_id: None,
                        cube_view: None,
                        external_id: None,
                        sampler_id: Some(sid),
                        buffer_id: None,
                        offset: None,
                        size: None,
                    });
                }
            } else if entry.kind == "texture-2d" {
                let tex_id = match entry.binding {
                    1 => base_color_texture_id,
                    3 => normal_texture_id,
                    4 => metallic_roughness_texture_id,
                    5 => emissive_texture_id,
                    6 => occlusion_texture_id,
                    _ => None,
                };
                if let Some(tid) = tex_id {
                    merged.push(NativeCustomMaterialBinding {
                        binding: entry.binding,
                        kind: "texture".to_owned(),
                        texture_id: Some(tid),
                        cube_view: None,
                        external_id: None,
                        sampler_id: None,
                        buffer_id: None,
                        offset: None,
                        size: None,
                    });
                }
            }
        }
        merged
    }

    /// Incrementally synchronizes dirty scene object transforms, lights, instance-row
    /// indirections, and dirty material UBOs into native GPU buffers.
    pub fn sync_scene_gpu_buffers(
        &mut self,
        scene: &mut RetainedRenderScene,
        instance_rows: &[u32],
    ) -> SceneSyncStats {
        let mut objects_buf_replaced = false;
        let mut joints_replaced = false;
        let mut stats = match self.scene_4bgl.as_mut() {
            Some(s4) => {
                let prev_ver = s4.scene_objects_buffer().1;
                let joint_version = s4.skin_joints_buffer_version();
                let st = s4.sync_scene_and_instances(
                    &self.device,
                    &self.queue,
                    &mut self.frame_uploads,
                    self.frame_batch.deferred_buffers_mut(),
                    scene,
                    instance_rows,
                );
                objects_buf_replaced = s4.scene_objects_buffer().1 != prev_ver;
                joints_replaced = s4.skin_joints_buffer_version() != joint_version;
                st
            }
            None => SceneSyncStats {
                dirty_rows_uploaded: 0,
                dirty_range_writes: 0,
                material_uploads: 0,
            },
        };
        let buffers_replaced = self
            .scene_4bgl
            .as_mut()
            .is_some_and(|s| s.take_scene_buffers_replaced());
        if objects_buf_replaced || buffers_replaced {
            self.invalidate_frame_bg_cache();
        } else if joints_replaced {
            self.invalidate_frame_skin_bindings();
        }
        let device = &self.device;
        let frame_uploads = &mut self.frame_uploads;
        let scene_4bgl = &mut self.scene_4bgl;
        let textures = &self.textures;
        let dynamic_textures = &self.dynamic_textures;
        let pool_textures = &self.pool_textures;
        let buffers = &self.buffers;
        let samplers = &self.samplers;
        let shaders = &self.shaders;
        let materials = &mut self.materials;
        let frame_batch = &mut self.frame_batch;
        let mut mat_ubo_resized = false;
        scene.materials.for_each_live_mut(|mat_id, mat| {
            if !mat.param_dirty {
                return;
            }
            if let Some(native_mat) = materials.get_mut(&mat_id) {
                let needed = ((mat.param_bytes.len() + 15) & !15).max(16) as u64;
                if needed > native_mat.uniform_size {
                    let buf = create_traceable_buffer(device, &wgpu::BufferDescriptor {
                        label: Some("kernel.material.ubo.resized"),
                        size: needed,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    });
                    let resolve_mat_view = |id: Option<u32>| {
                        id.and_then(|tid| {
                            textures
                                .get(&tid)
                                .or_else(|| dynamic_textures.get(&tid))
                                .map(|t| &t.view)
                        })
                    };
                    let tex_view = resolve_mat_view(native_mat.base_color_texture_id);
                    let normal_view = resolve_mat_view(native_mat.normal_texture_id);
                    let mr_view = resolve_mat_view(native_mat.metallic_roughness_texture_id);
                    let emissive_view = resolve_mat_view(native_mat.emissive_texture_id);
                    let occlusion_view = resolve_mat_view(native_mat.occlusion_texture_id);
                    let sampler = native_mat.sampler_id.and_then(|sid| samplers.get(&sid));
                    native_mat.bind_group = scene_4bgl.as_ref().map(|s4| {
                        s4.create_material_bind_group(
                            device,
                            &buf,
                            tex_view,
                            sampler,
                            normal_view,
                            mr_view,
                            emissive_view,
                            occlusion_view,
                        )
                    });
                    let custom_layout = shaders
                        .get(&Self::shader_map_key(native_mat.shader_program_id))
                        .and_then(|s| s.desc.custom_material_layout.as_deref());
                    native_mat.override_custom_bind_groups.clear();
                    native_mat.custom_bind_group = match (scene_4bgl.as_mut(), custom_layout) {
                        (Some(s4), Some(layout_entries)) => {
                            let layout_idx = s4.get_or_create_custom_material_layout_index(
                                device,
                                layout_entries,
                            );
                            let merged = Self::merge_custom_material_bindings(
                                layout_entries,
                                &native_mat.custom_bindings,
                                native_mat.base_color_texture_id,
                                native_mat.sampler_id,
                                native_mat.normal_texture_id,
                                native_mat.metallic_roughness_texture_id,
                                native_mat.emissive_texture_id,
                                native_mat.occlusion_texture_id,
                            );
                            Some(s4.create_custom_material_bind_group_with_layout(
                                device,
                                layout_idx,
                                layout_entries,
                                &buf,
                                &merged,
                                |tid| {
                                    if (tid & TEMP_TEXTURE_TAG_BIT) != 0 {
                                        pool_textures
                                            .get(&(tid & !TEMP_TEXTURE_TAG_BIT))
                                            .map(|t| (&t.view, t.format))
                                    } else {
                                        textures
                                            .get(&tid)
                                            .or_else(|| dynamic_textures.get(&tid))
                                            .map(|t| (&t.view, t.format))
                                    }
                                },
                                |tid| textures.get(&tid).and_then(|t| t.cube_view.as_ref()),
                                |tid| textures.get(&tid).and_then(|t| t.array_view.as_ref()),
                                |sid| samplers.get(&sid),
                                |bid| buffers.get(&bid),
                            ))
                        }
                        _ => None,
                    };
                    if let Some(s4) = scene_4bgl.as_mut() {
                        s4.invalidate_depth_pos_only_mat_bg(mat_id);
                    }
                    let old_buf = std::mem::replace(&mut native_mat.uniform_buffer, buf);
                    if frame_batch.depth > 0 {
                        frame_batch.deferred_destroy_buffers.push(old_buf);
                    } else {
                        old_buf.destroy();
                    }
                    native_mat.uniform_size = needed;
                    mat_ubo_resized = true;
                }
                if !mat.param_bytes.is_empty() {
                    frame_uploads.push(&native_mat.uniform_buffer, 0, &mat.param_bytes);
                }
                native_mat.param_generation = native_mat.param_generation.wrapping_add(1).max(1);
                stats.material_uploads += 1;
            }
            mat.param_dirty = false;
        });
        if stats.material_uploads > 0 {
            self.scene_accel.mark_material_params_dirty();
        }
        if mat_ubo_resized {
            self.invalidate_frame_bg_cache();
        }
        stats
    }

    pub fn compression_caps(&self) -> (bool, bool, bool) {
        let f = self.device_features;
        (
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_BC),
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_ETC2),
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC),
        )
    }

    pub fn supports_shader_f16(&self) -> bool {
        self.device_features.contains(wgpu::Features::SHADER_F16)
    }

    pub fn max_texture_array_layers(&self) -> u32 {
        self.device.limits().max_texture_array_layers
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn shader_compiler(&self) -> std::sync::Arc<SharedShaderCompiler> {
        std::sync::Arc::clone(&self.shader_compiler)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn offscreen(&self) -> Self {
        let mut target = Self::from_optional_adapter_device_and_queue_inner(
            self.adapter.clone(),
            self.device.clone(),
            self.queue.clone(),
            self.adapter_name.clone(),
            self.backend_name.clone(),
            None,
            None,
            #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
            self.rhi_tape_recorder.clone(),
        );
        target.device_generation = self.device_generation;
        target.shader_compiler = std::sync::Arc::clone(&self.shader_compiler);
        target
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn texture_for_import(&self, id: u32) -> Option<NativeTex> {
        self.textures.get(&id).cloned()
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn import_texture(&mut self, id: u32, texture: NativeTex) {
        self.textures.insert(id, texture);
    }

    pub fn create_buffer(
        &mut self,
        buf_id: u32,
        desc: &NativeBufferDesc,
        initial_bytes: Option<&[u8]>,
    ) {
        let size = ((desc.size as usize + 3) & !3).max(4) as u64;
        let mut usage =
            wgpu::BufferUsages::from_bits_truncate(desc.usage) | wgpu::BufferUsages::COPY_DST;
        if self.ray_query_supported() && usage.contains(wgpu::BufferUsages::VERTEX) {
            usage |= wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::STORAGE;
        }
        if let Some(old) = self.buffers.remove(&buf_id) {
            let old_bytes = old.size();
            self.defer_or_destroy_buffer(old);
            self.invalidate_frame_buffer_bindings(buf_id);
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_buffer(&self.device, buf_id);
            }
            self.note_destroyed_gpu_bytes(old_bytes);
        }
        let buf = create_traceable_buffer(&self.device, &wgpu::BufferDescriptor {
            label: desc.label.as_deref().or(Some("kernel.buffer")),
            size,
            usage,
            mapped_at_creation: false,
        });
        if let Some(bytes) = initial_bytes {
            if !bytes.is_empty() {
                self.queue.write_buffer(&buf, 0, &align4_bytes(bytes));
                self.note_staging_write(size);
            }
        }
        self.buffers.insert(buf_id, buf);
        // A still-mapped ID may have used the mesh's own VB while the buffer was absent.
        self.retire_resolved_vertex_bindings(buf_id);
        self.bump_buffer_write_gen(buf_id);
    }

    pub fn write_buffer(
        &mut self,
        buf_id: u32,
        offset: u64,
        bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let Some(buf) = self.buffers.get(&buf_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "buffer {buf_id}"
            )));
        };
        if !bytes.is_empty() {
            let aligned = align4_bytes(bytes);
            let write_len = aligned.len() as u64;
            if self.frame_batch.depth > 0 && offset % 4 == 0 {
                self.frame_uploads.push(buf, offset, &aligned);
            } else {
                self.queue.write_buffer(buf, offset, &aligned);
            }
            self.note_staging_write(write_len);
            self.bump_buffer_write_gen(buf_id);
        }
        Ok(())
    }

    pub(super) fn defer_or_destroy_buffer(&mut self, buf: wgpu::Buffer) {
        self.frame_batch.defer_or_destroy_buffer(buf);
    }

    pub(super) fn defer_or_destroy_texture(&mut self, tex: wgpu::Texture) {
        self.frame_batch.defer_or_destroy_texture(tex);
    }

    pub fn destroy_buffer(&mut self, buf_id: u32) {
        self.buffer_write_gen.remove(&buf_id);
        if let Some(buf) = self.buffers.remove(&buf_id) {
            let bytes = buf.size();
            self.defer_or_destroy_buffer(buf);
            self.invalidate_frame_buffer_bindings(buf_id);
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_buffer(&self.device, buf_id);
            }
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    pub fn create_sampler(&mut self, sampler_id: u32, desc: &NativeSamplerDesc) {
        let mag_filter = parse_filter_mode(desc.mag_filter.as_deref());
        let min_filter = parse_filter_mode(desc.min_filter.as_deref());
        let mipmap_filter = parse_mipmap_filter_mode(desc.mipmap_filter.as_deref());
        let anisotropy_clamp = resolve_sampler_anisotropy_clamp(
            desc.max_anisotropy,
            mag_filter,
            min_filter,
            mipmap_filter,
        );
        let address_mode_u = parse_address_mode(desc.address_mode_u.as_deref());
        let address_mode_v = parse_address_mode(desc.address_mode_v.as_deref());
        let sampler = self.device.create_sampler(&wgpu::SamplerDescriptor {
            label: desc.label.as_deref().or(Some("kernel.sampler")),
            address_mode_u,
            address_mode_v,
            address_mode_w: parse_address_mode(desc.address_mode_w.as_deref()),
            mag_filter,
            min_filter,
            mipmap_filter,
            compare: parse_compare_function(desc.compare.as_deref()),
            anisotropy_clamp,
            ..Default::default()
        });
        let enc = |m: wgpu::AddressMode| -> u8 {
            match m {
                wgpu::AddressMode::Repeat => 0,
                wgpu::AddressMode::ClampToEdge | wgpu::AddressMode::ClampToBorder => 1,
                wgpu::AddressMode::MirrorRepeat => 2,
            }
        };
        let new_modes = (enc(address_mode_u), enc(address_mode_v));
        let replaced = self.samplers.insert(sampler_id, sampler).is_some();
        let prev_modes = self.sampler_address_modes.insert(sampler_id, new_modes);
        if replaced {
            self.invalidate_frame_sampler_bindings(sampler_id);
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_sampler(&self.device, sampler_id);
            }
            let affected_mats: Vec<u32> = self
                .materials
                .iter()
                .filter_map(|(&mat_id, mat)| {
                    let uses = mat.sampler_id == Some(sampler_id)
                        || mat
                            .custom_bindings
                            .iter()
                            .any(|b| b.kind == "sampler" && b.sampler_id == Some(sampler_id));
                    uses.then_some(mat_id)
                })
                .collect();
            if !affected_mats.is_empty() {
                #[cfg(not(target_arch = "wasm32"))]
                for &mat_id in &affected_mats {
                    self.surface_cache.mark_material_dirty(mat_id);
                }
                self.rebuild_material_bind_groups(affected_mats);
            }
            if prev_modes != Some(new_modes) {
                self.scene_accel.mark_material_params_dirty();
            }
        }
    }

    pub fn destroy_sampler(&mut self, sampler_id: u32) {
        self.sampler_address_modes.remove(&sampler_id);
        if self.samplers.remove(&sampler_id).is_some() {
            self.invalidate_frame_sampler_bindings(sampler_id);
            self.scene_accel.mark_material_params_dirty();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.clear_bound_sampler(&self.device, sampler_id);
            }
        }
    }

    fn create_shader_modules_for_desc(
        &mut self,
        raw_label: &str,
        module_label: &str,
        desc: &NativeShaderProgramDesc,
        validate_wgsl: bool,
    ) -> Result<(wgpu::ShaderModule, Option<wgpu::ShaderModule>), NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.shader_compiler
                .compile_shader_modules(raw_label, module_label, desc, validate_wgsl)
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (raw_label, validate_wgsl);
            let module = self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(module_label),
                source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
            });
            Ok((module, None))
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn json_escape_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Opt-in WGSL harvester, active only after the host calls `set_wgsl_harvest_dir`.
/// Records every unique 4-BGL scene shader (built-in PBR, shadow, post-process, and TSL)
/// with its exact runtime entry points for offline AOT `.spvpack` baking.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn harvest_wgsl_if_enabled(raw_label: &str, desc: &NativeShaderProgramDesc) {
    let dir = WGSL_HARVEST_DIR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(dir) = dir.as_ref() else {
        return;
    };
    if !SharedShaderCompiler::can_use_scene_4bgl_spirv_passthrough(desc) {
        return;
    }
    let vs_ep = desc.vertex_entry_point.as_deref().unwrap_or("vs_main");
    let fs_ep = desc.fragment_entry_point.as_deref().or_else(|| {
        if desc.code.contains("@fragment") {
            Some("fs_main")
        } else {
            None
        }
    });
    let key = crate::spirv_cache::SpirvCacheKey::compute_for_profile(
        crate::spirv_cache::SpirvTargetProfile::vulkan_portable_v1_3(),
        &desc.code,
        vs_ep,
        fs_ep,
    );
    let path = dir.join(format!("{:016x}{:016x}.json", key.lo, key.hi));
    if path.exists() {
        return;
    }
    let _ = std::fs::create_dir_all(dir);
        let fs_json = match fs_ep {
            Some(ep) => format!("\"{}\"", Self::json_escape_str(ep)),
            None => "null".to_owned(),
        };
        let payload = format!(
            "{{\"label\":\"{}\",\"vsEntry\":\"{}\",\"fsEntry\":{},\"wgsl\":\"{}\"}}\n",
            Self::json_escape_str(raw_label),
            Self::json_escape_str(vs_ep),
            fs_json,
            Self::json_escape_str(&desc.code),
        );
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    if std::fs::write(&tmp, payload.as_bytes()).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

    pub fn register_shader_program(
        &mut self,
        shader_id: u32,
        desc: NativeShaderProgramDesc,
    ) -> Result<(), NativeKernelError> {
        let raw_label = desc
            .label
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("kernel.shader.{shader_id}"));
        #[cfg(not(target_arch = "wasm32"))]
        Self::harvest_wgsl_if_enabled(&raw_label, &desc);
        let module_label = crate::shader_label::sanitize_shader_module_label(&raw_label);
        let (module, fragment_module) =
            self.create_shader_modules_for_desc(&raw_label, module_label.as_ref(), &desc, true)?;
        self.install_compiled_shader_program(shader_id, desc, module, fragment_module);
        Ok(())
    }

    /// Installs an already-compiled `wgpu::ShaderModule` pair produced off the render thread
    /// without re-running WGSL parsing or validation on the render loop.
    pub fn install_compiled_shader_program(
        &mut self,
        shader_id: u32,
        desc: NativeShaderProgramDesc,
        module: wgpu::ShaderModule,
        fragment_module: Option<wgpu::ShaderModule>,
    ) {
        let key = Self::shader_map_key(shader_id);
        if self.shaders.contains_key(&key) {
            let same =
                |words: [u32; 4]| Self::shader_map_key(PsoKey::shader_program_id(words)) == key;
            self.pso_by_key.retain(|k, _| !same(*k));
            self.pso_by_key_msaa.retain(|k, _| !same(*k));
            self.pso_by_key_fmt.retain(|(k, _, _, _), _| !same(*k));
            self.pso_by_slot.clear();
            self.pso_by_slot_overflow.clear();
            self.pso_by_slot_msaa.clear();
            self.pso_by_slot_msaa_overflow.clear();
            self.scene_accel.invalidate_wpo_shader(shader_id);
            self.invalidate_frame_bg_cache();
        }
        let mut dynamic_uniform_sizes = HashMap::new();
        if let Some(ref groups) = desc.bind_group_layouts {
            for (g_idx, entries) in groups.iter().enumerate() {
                for entry in entries {
                    if let Some(ref buf) = entry.buffer {
                        if let Some(sz) = buf.size.filter(|&s| s > 0) {
                            dynamic_uniform_sizes.insert((g_idx as u32, entry.binding), sz);
                        } else if buf.has_dynamic_offset {
                            if let Some(ms) = buf.min_binding_size.filter(|&s| s > 0) {
                                dynamic_uniform_sizes.insert((g_idx as u32, entry.binding), ms);
                            }
                        }
                    }
                }
            }
        }
        let initial_stream_selector =
            self::executor_pipelines::encode_vertex_stream_mask_selector(
                desc.vertex_stream_mask,
                desc.max_vertex_stream_count,
            );
        self.pso_prewarm_resource_gen = self.pso_prewarm_resource_gen.wrapping_add(1);
        let revision = self.pso_prewarm_resource_gen.max(1);
        self.shaders.insert(
            key,
            NativeShader {
                module: Some(module),
                fragment_module,
                last_module_use_frame: self.executed_frame_count,
                has_compiled_pso: false,
                revision,
                desc,
                max_vertex_stream_count: initial_stream_selector,
                dynamic_uniform_sizes,
                fullscreen_pipeline: None,
                fullscreen_pipeline_msaa: None,
                fullscreen_pipelines_fmt: HashMap::new(),
                split_pso_variants: HashMap::new(),
                compute_pipeline: None,
            },
        );
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            const MAX_MOBILE_LIVE_SHADER_MODULES: usize = 4;
            let _ = self.enforce_live_shader_module_budget(
                MAX_MOBILE_LIVE_SHADER_MODULES,
                Some(key),
            );
        }
    }



    pub fn destroy_shader_program(&mut self, shader_id: u32) {
        // The PSO key holds the whole handle; the shader map is keyed by `shader_map_key`.
        let key = Self::shader_map_key(shader_id);
        let same = |words: [u32; 4]| Self::shader_map_key(PsoKey::shader_program_id(words)) == key;
        self.shaders.remove(&key);
        self.pso_by_key.retain(|k, _| !same(*k));
        self.pso_by_key_msaa.retain(|k, _| !same(*k));
        self.pso_by_key_fmt.retain(|(k, _, _, _), _| !same(*k));
        self.pso_by_slot.clear();
        self.pso_by_slot_overflow.clear();
        self.pso_by_slot_msaa.clear();
        self.pso_by_slot_msaa_overflow.clear();
        self.scene_accel.invalidate_wpo_shader(shader_id);
        self.invalidate_frame_bg_cache();
    }

    pub fn create_material(
        &mut self,
        mat_id: u32,
        desc: &NativeMaterialDesc,
        initial_param_bytes: &[u8],
    ) {
        let size = ((initial_param_bytes.len() + 15) & !15).max(16) as u64;
        let label = desc
            .label
            .as_deref()
            .map(|l| format!("{l}.ubo"))
            .unwrap_or_else(|| format!("kernel.material.{mat_id}.ubo"));
        let uniform_buffer = create_traceable_buffer(&self.device, &wgpu::BufferDescriptor {
            label: Some(&label),
            size,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        if !initial_param_bytes.is_empty() {
            let aligned = align4_bytes(initial_param_bytes);
            let write_len = aligned.len() as u64;
            self.queue.write_buffer(&uniform_buffer, 0, &aligned);
            self.note_staging_write(write_len);
        }
        let tex_view = desc
            .base_color_texture_id
            .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
        let normal_view = desc
            .normal_texture_id
            .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
        let mr_view = desc
            .metallic_roughness_texture_id
            .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
        let emissive_view = desc
            .emissive_texture_id
            .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
        let occlusion_view = desc
            .occlusion_texture_id
            .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
        let sampler = desc.sampler_id.and_then(|sid| self.samplers.get(&sid));
        let bind_group = self.scene_4bgl.as_ref().map(|s4| {
            s4.create_material_bind_group(
                &self.device,
                &uniform_buffer,
                tex_view,
                sampler,
                normal_view,
                mr_view,
                emissive_view,
                occlusion_view,
            )
        });
        let custom_layout = self
            .shaders
            .get(&Self::shader_map_key(desc.shader_program_id))
            .and_then(|s| s.desc.custom_material_layout.clone());
        let custom_bind_group = match (self.scene_4bgl.as_mut(), custom_layout.as_deref()) {
            (Some(s4), Some(layout_entries)) => {
                let layout_idx =
                    s4.get_or_create_custom_material_layout_index(&self.device, layout_entries);
                let merged = Self::merge_custom_material_bindings(
                    layout_entries,
                    &desc.custom_bindings,
                    desc.base_color_texture_id,
                    desc.sampler_id,
                    desc.normal_texture_id,
                    desc.metallic_roughness_texture_id,
                    desc.emissive_texture_id,
                    desc.occlusion_texture_id,
                );
                let textures = &self.textures;
                let dynamic_textures = &self.dynamic_textures;
                let pool_textures = &self.pool_textures;
                let samplers = &self.samplers;
                let buffers = &self.buffers;
                Some(s4.create_custom_material_bind_group_with_layout(
                    &self.device,
                    layout_idx,
                    layout_entries,
                    &uniform_buffer,
                    &merged,
                    |tid| {
                        if (tid & TEMP_TEXTURE_TAG_BIT) != 0 {
                            pool_textures
                                .get(&(tid & !TEMP_TEXTURE_TAG_BIT))
                                .map(|t| (&t.view, t.format))
                        } else {
                            textures
                                .get(&tid)
                                .or_else(|| dynamic_textures.get(&tid))
                                .map(|t| (&t.view, t.format))
                        }
                    },
                    |tid| textures.get(&tid).and_then(|t| t.cube_view.as_ref()),
                    |tid| textures.get(&tid).and_then(|t| t.array_view.as_ref()),
                    |sid| samplers.get(&sid),
                    |bid| buffers.get(&bid),
                ))
            }
            _ => None,
        };
        if let Some(prev_mat) = self.materials.remove(&mat_id) {
            let prev_bytes = prev_mat.uniform_size;
            self.scene_accel
                .remove_material(mat_id, self.frame_batch.deferred_buffers_mut());
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_depth_pos_only_mat_bg(mat_id);
            }
            #[cfg(not(target_arch = "wasm32"))]
            self.surface_cache.mark_material_dirty(mat_id);
            self.defer_or_destroy_buffer(prev_mat.uniform_buffer);
            self.invalidate_frame_bg_cache_for_material(mat_id);
            self.note_destroyed_gpu_bytes(prev_bytes);
        }
        self.materials.insert(
            mat_id,
            NativeMaterial {
                shader_program_id: desc.shader_program_id,
                uniform_buffer,
                uniform_size: size,
                param_generation: 1,
                base_color_texture_id: desc.base_color_texture_id,
                normal_texture_id: desc.normal_texture_id,
                metallic_roughness_texture_id: desc.metallic_roughness_texture_id,
                emissive_texture_id: desc.emissive_texture_id,
                occlusion_texture_id: desc.occlusion_texture_id,
                sampler_id: desc.sampler_id,
                dynamic_texture_ids: desc.dynamic_texture_ids.clone(),
                custom_bindings: desc.custom_bindings.clone(),
                bind_group,
                custom_bind_group,
                override_custom_bind_groups: HashMap::new(),
            },
        );
        // Material creation updates material->texture mappings without recreating GPU texture
        // handles; mark RT material params dirty so `stage_from_scene` re-evaluates `rt_tex_ids`
        // and only invalidates `frame_bg_cache` when the bindless texture table actually changes.
        self.scene_accel.mark_material_params_dirty();
        self.pso_prewarm_resource_gen = self.pso_prewarm_resource_gen.wrapping_add(1);
    }

    fn rebuild_materials_referencing_texture(&mut self, tex_id: u32) {
        let affected: Vec<u32> = self
            .materials
            .iter()
            .filter_map(|(&mat_id, mat)| {
                let uses = mat.base_color_texture_id == Some(tex_id)
                    || mat.normal_texture_id == Some(tex_id)
                    || mat.metallic_roughness_texture_id == Some(tex_id)
                    || mat.emissive_texture_id == Some(tex_id)
                    || mat.occlusion_texture_id == Some(tex_id)
                    || mat.dynamic_texture_ids.contains(&tex_id)
                    || mat
                        .custom_bindings
                        .iter()
                        .any(|b| b.kind == "texture" && b.texture_id == Some(tex_id));
                uses.then_some(mat_id)
            })
            .collect();
        #[cfg(not(target_arch = "wasm32"))]
        for &mat_id in &affected {
            self.surface_cache.mark_material_dirty(mat_id);
        }
        self.rebuild_material_bind_groups(affected);
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn invalidate_surface_cache_for_texture(&mut self, tex_id: u32) {
        let affected: Vec<u32> = self
            .materials
            .iter()
            .filter_map(|(&mat_id, mat)| {
                let uses = mat.base_color_texture_id == Some(tex_id)
                    || mat.normal_texture_id == Some(tex_id)
                    || mat.metallic_roughness_texture_id == Some(tex_id)
                    || mat.emissive_texture_id == Some(tex_id)
                    || mat.occlusion_texture_id == Some(tex_id)
                    || mat.dynamic_texture_ids.contains(&tex_id)
                    || mat
                        .custom_bindings
                        .iter()
                        .any(|b| b.kind == "texture" && b.texture_id == Some(tex_id));
                uses.then_some(mat_id)
            })
            .collect();
        for mat_id in affected {
            self.surface_cache.mark_material_dirty(mat_id);
        }
    }

    /// Sets or clears the external texture bound under `id` and rebuilds the bind groups of the
    /// materials that sample it.
    pub fn set_external_texture(&mut self, id: u32, texture: Option<wgpu::ExternalTexture>) {
        let Some(s4) = self.scene_4bgl.as_mut() else {
            return;
        };
        s4.set_external_texture(id, texture);
        let affected: Vec<u32> = self
            .materials
            .iter()
            .filter_map(|(&mat_id, mat)| {
                mat.custom_bindings
                    .iter()
                    .any(|b| b.kind == "external-texture" && b.external_id == Some(id))
                    .then_some(mat_id)
            })
            .collect();
        self.rebuild_material_bind_groups(affected);
    }

    fn rebuild_material_bind_groups(&mut self, affected: Vec<u32>) {
        if affected.is_empty() || self.scene_4bgl.is_none() {
            return;
        }
        for mat_id in affected {
            let (shader_program_id, custom_layout) = match self.materials.get(&mat_id) {
                Some(mat) => (
                    mat.shader_program_id,
                    self.shaders
                        .get(&Self::shader_map_key(mat.shader_program_id))
                        .and_then(|s| s.desc.custom_material_layout.clone()),
                ),
                None => continue,
            };
            let custom_layout_idx = match (self.scene_4bgl.as_mut(), custom_layout.as_deref()) {
                (Some(s4), Some(entries)) => {
                    Some(s4.get_or_create_custom_material_layout_index(&self.device, entries))
                }
                _ => None,
            };
            let _ = shader_program_id;
            let Some(mat) = self.materials.get(&mat_id) else {
                continue;
            };
            let tex_view = mat
                .base_color_texture_id
                .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
            let normal_view = mat
                .normal_texture_id
                .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
            let mr_view = mat
                .metallic_roughness_texture_id
                .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
            let emissive_view = mat
                .emissive_texture_id
                .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
            let occlusion_view = mat
                .occlusion_texture_id
                .and_then(|tid| self.resolve_tex(tid).map(|t| &t.view));
            let sampler = mat.sampler_id.and_then(|sid| self.samplers.get(&sid));
            let new_bg = self.scene_4bgl.as_ref().map(|s4| {
                s4.create_material_bind_group(
                    &self.device,
                    &mat.uniform_buffer,
                    tex_view,
                    sampler,
                    normal_view,
                    mr_view,
                    emissive_view,
                    occlusion_view,
                )
            });
            let new_custom_bg = match (
                self.scene_4bgl.as_ref(),
                custom_layout_idx,
                custom_layout.as_deref(),
            ) {
                (Some(s4), Some(layout_idx), Some(layout_entries)) => {
                    let merged = Self::merge_custom_material_bindings(
                        layout_entries,
                        &mat.custom_bindings,
                        mat.base_color_texture_id,
                        mat.sampler_id,
                        mat.normal_texture_id,
                        mat.metallic_roughness_texture_id,
                        mat.emissive_texture_id,
                        mat.occlusion_texture_id,
                    );
                    Some(s4.create_custom_material_bind_group_with_layout(
                        &self.device,
                        layout_idx,
                        layout_entries,
                        &mat.uniform_buffer,
                        &merged,
                        |tid| self.resolve_tex(tid).map(|t| (&t.view, t.format)),
                        |tid| self.textures.get(&tid).and_then(|t| t.cube_view.as_ref()),
                        |tid| self.textures.get(&tid).and_then(|t| t.array_view.as_ref()),
                        |sid| self.samplers.get(&sid),
                        |bid| self.buffers.get(&bid),
                    ))
                }
                _ => None,
            };
            if let Some(mat_mut) = self.materials.get_mut(&mat_id) {
                mat_mut.bind_group = new_bg;
                mat_mut.custom_bind_group = new_custom_bg;
                mat_mut.override_custom_bind_groups.clear();
            }
        }
        self.invalidate_frame_bg_cache();
    }

    pub fn update_material_params(
        &mut self,
        mat_id: u32,
        param_bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let mat = self
            .materials
            .get_mut(&mat_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("material {mat_id}")))?;
        if !param_bytes.is_empty() {
            let aligned = align4_bytes(param_bytes);
            let write_len = aligned.len().min(mat.uniform_size as usize);
            if write_len > 0 {
                self.queue
                    .write_buffer(&mat.uniform_buffer, 0, &aligned[..write_len]);
            }
        }
        mat.param_generation = mat.param_generation.wrapping_add(1).max(1);
        self.scene_accel.mark_material_params_dirty();
        #[cfg(not(target_arch = "wasm32"))]
        self.surface_cache.mark_material_dirty(mat_id);
        Ok(())
    }

    pub fn upload_skin_joints(
        &mut self,
        slot_offset: u32,
        joint_matrices: &[f32],
    ) -> Result<(), NativeKernelError> {
        if let Some(ref mut s4) = self.scene_4bgl {
            let joint_version = s4.skin_joints_buffer_version();
            s4.upload_skin_joints(
                &self.device,
                &self.queue,
                self.frame_batch.deferred_buffers_mut(),
                slot_offset,
                joint_matrices,
            );
            if s4.skin_joints_buffer_version() != joint_version {
                self.invalidate_frame_skin_bindings();
            }
        }
        Ok(())
    }

    pub fn destroy_material(&mut self, mat_id: u32) {
        self.material_rt_wpo_shaders.remove(&mat_id);
        self.scene_accel
            .remove_material(mat_id, self.frame_batch.deferred_buffers_mut());
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.invalidate_depth_pos_only_mat_bg(mat_id);
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.surface_cache.mark_material_dirty(mat_id);
        if let Some(mat) = self.materials.remove(&mat_id) {
            let bytes = mat.uniform_size;
            self.defer_or_destroy_buffer(mat.uniform_buffer);
            self.invalidate_frame_bg_cache_for_material(mat_id);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    fn ensure_fss_view_bg_for_set(&mut self, set_id: u32) -> Option<usize> {
        let backdrop_spec = if set_id != 0 {
            self.frame_binding_sets.get(&set_id).and_then(|entries| {
                entries.iter().find_map(|e| {
                    if e.slot == 2
                        && matches!(
                            e.kind,
                            BINDING_KIND_TEXTURE
                                | BINDING_KIND_DYNAMIC_TEXTURE
                                | BINDING_KIND_TEMP_TEXTURE
                        )
                    {
                        Some((e.handle, e.offset))
                    } else {
                        None
                    }
                })
            })
        } else {
            None
        };
        let supports_cube_array = self.supports_cube_array_depth();
        let s4 = self.scene_4bgl.as_mut()?;
        let mask_tex = backdrop_spec.and_then(|(bh, _)| {
            if (bh & TEMP_TEXTURE_TAG_BIT) != 0 {
                self.pool_textures.get(&(bh & !TEMP_TEXTURE_TAG_BIT))
            } else {
                self.textures
                    .get(&bh)
                    .or_else(|| self.dynamic_textures.get(&bh))
            }
        });
        let owned_sub = backdrop_spec.and_then(|(_, packed)| {
            mask_tex.and_then(|t| decode_binding_subresource_view(t, packed, supports_cube_array))
        });
        let mask_view = owned_sub.as_ref().or_else(|| mask_tex.map(|t| &t.view));
        let mask_key = backdrop_spec
            .map(|(h, packed)| h ^ packed.rotate_left(13))
            .unwrap_or(0);
        Some(s4.get_or_create_forward_screen_shadow_view_bg_idx(
            &self.device,
            &self.queue,
            mask_key,
            mask_view,
        ))
    }

    fn ensure_fss_scene_bg_for_set(&mut self, set_id: u32) {
        let (slot6_spec, slot1_spec) = if set_id != 0 {
            self.frame_binding_sets
                .get(&set_id)
                .map(|entries| {
                    let mut s6 = None;
                    let mut s1 = None;
                    for e in entries {
                        if matches!(
                            e.kind,
                            BINDING_KIND_TEXTURE
                                | BINDING_KIND_DYNAMIC_TEXTURE
                                | BINDING_KIND_TEMP_TEXTURE
                        ) {
                            match e.slot {
                                6 => s6 = Some((e.handle, e.offset)),
                                1 => s1 = Some((e.handle, e.offset)),
                                _ => {}
                            }
                        }
                    }
                    (s6, s1)
                })
                .unwrap_or((None, None))
        } else {
            (None, None)
        };
        let explicit_prefilter = self
            .scene_4bgl
            .as_ref()
            .and_then(|s4| s4.forward_screen_prefilter_tex_id())
            .map(|id| (id, 0u32));
        let lookup_prefilter = |spec: Option<(u32, u32)>| -> Option<((u32, u32), &NativeTex)> {
            let (h, packed) = spec?;
            let tex = if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                self.pool_textures.get(&(h & !TEMP_TEXTURE_TAG_BIT))
            } else {
                self.textures
                    .get(&h)
                    .or_else(|| self.dynamic_textures.get(&h))
            }?;
            if tex.is_3d || tex.format.has_depth_aspect() || tex.samples > 1 {
                None
            } else {
                Some(((h, packed), tex))
            }
        };
        let resolved = lookup_prefilter(slot6_spec)
            .or_else(|| lookup_prefilter(explicit_prefilter))
            .or_else(|| lookup_prefilter(slot1_spec));
        let prefilter_key = match resolved {
            Some(((h, packed), _)) => (h ^ packed.rotate_left(13)).max(1),
            None => 0,
        };
        let supports_cube_array = self.supports_cube_array_depth();
        let Some(ref mut s4) = self.scene_4bgl else {
            return;
        };
        if !s4.forward_screen_shadow_scene_bg_needs_rebuild(prefilter_key) {
            return;
        }
        let owned_view = match resolved {
            Some(((_, packed), tex)) if packed != 0 => {
                decode_binding_subresource_view(tex, packed, supports_cube_array)
            }
            Some((_, tex)) if tex.array_layer_count > 1 => {
                // Multi-layer / cubemap texture: extract a D2 single-layer view so `@binding(32)`
                // (`texture_2d<f32>`) always matches `TextureViewDimension::D2` without validation failure.
                Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
                    label: Some("kernel.forward-screen-shadow.prefilter-d2-view"),
                    format: None,
                    dimension: Some(wgpu::TextureViewDimension::D2),
                    usage: None,
                    aspect: wgpu::TextureAspect::All,
                    base_mip_level: 0,
                    mip_level_count: Some(tex.mip_level_count),
                    base_array_layer: 0,
                    array_layer_count: Some(1),
                }))
            }
            _ => None,
        };
        let prefilter_view = owned_view
            .as_ref()
            .or_else(|| resolved.map(|(_, t)| &t.view));
        s4.ensure_forward_screen_shadow_scene_bg_with_prefilter(
            &self.device,
            prefilter_key,
            prefilter_view,
        );
    }

    /// Ensures all cached BindGroups referenced inside a render pass exist in `self` before
    /// `begin_render_pass` borrows `self` immutably. Steady-state frames do zero allocations.
    fn prepare_render_pass_bind_groups(
        &mut self,
        phys_cmds: &[u32],
        pass_start: usize,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
        pass_depth_format: Option<wgpu::TextureFormat>,
    ) {
        self.pass_fullscreen_bgs.clear();
        self.pass_shadow_bgs.clear();
        self.pass_fss_view_bgs.clear();
        self.pass_custom_bgs.clear();

        let supports_cube_array = self.supports_cube_array_depth();
        let mut scan = pass_start;
        let mut scan_pso_cmd: Option<[u32; 5]> = None;
        let mut scan_layout_kind = PsoLayoutKind::Custom;
        let mut scan_last_view_set_id = 0u32;
        let mut scan_vb0_split_mesh: Option<u32> = None;
        while scan < phys_cmds.len() {
            let shdr = phys_cmds[scan];
            let sop = (shdr & 0xFFFF) as u16;
            let slen = (shdr >> 16) as usize;
            if slen == 0 || scan + slen > phys_cmds.len() || sop == PHYS_END_RENDER_PASS {
                break;
            }
            if sop == PHYS_SET_PSO && slen >= 6 {
                let w0 = phys_cmds[scan + 1];
                let w1 = phys_cmds[scan + 2];
                let w2 = phys_cmds[scan + 3];
                let w3 = phys_cmds[scan + 4];
                let slot_id = phys_cmds[scan + 5];
                scan_pso_cmd = Some([w0, w1, w2, w3, slot_id]);
                scan_layout_kind = if self
                    .resolve_pso_for_pass(
                        w0,
                        w1,
                        w2,
                        w3,
                        slot_id,
                        pass_sample_count,
                        pass_color_formats,
                        pass_depth_format,
                    )
                    .is_some()
                    || self
                        .resolve_any_split_stream_pso_for_pass(
                            w0,
                            w1,
                            w2,
                            w3,
                            pass_sample_count,
                            pass_color_formats,
                            pass_depth_format,
                        )
                        .is_some()
                {
                    self.resolve_pso_layout_kind(w0, w1, w2, w3)
                } else {
                    PsoLayoutKind::Custom
                };
                if let Some(ref mut s4) = self.scene_4bgl {
                    match scan_layout_kind {
                        PsoLayoutKind::DepthPositionOnly => {
                            s4.ensure_depth_pos_only_scene_bg(&self.device);
                        }
                        PsoLayoutKind::DeferredVisibleSurface => {
                            s4.ensure_visible_surface_instances_bg(&self.device);
                        }
                        _ => {}
                    }
                }
                if scan_layout_kind == PsoLayoutKind::ForwardScreenShadow {
                    self.ensure_fss_scene_bg_for_set(scan_last_view_set_id);
                    if let Some(idx) = self.ensure_fss_view_bg_for_set(scan_last_view_set_id) {
                        self.pass_fss_view_bgs.push((scan, idx));
                    }
                }
            } else if sop == PHYS_SET_BIND_GROUP && slen >= 3 {
                let slot = phys_cmds[scan + 1];
                let set_id = phys_cmds[scan + 2];
                // `emit_draw_renderers` leads its 4BGL draw list with a 6-word
                // `PHYS_SET_BIND_GROUP(BGL_SLOT_VIEW, extra_bindings, 2, view_off, view_slot_mode)`
                // before the first 4BGL `PHYS_SET_PSO`. When the planner batches a 4BGL scene pass
                // onto a preceding custom raster pass (e.g. `points-lines` + `standard-transparent`),
                // `scan_pso_cmd` / `scan_layout_kind` still reflect the custom pipeline; route this
                // 4BGL view bind to the 4BGL view/scene path instead of binding it against the
                // preceding custom pipeline's group-0 layout.
                let is_4bgl_draw_list_view_bind =
                    slot == BGL_SLOT_VIEW && slen == 6 && phys_cmds[scan + 3] == 2;
                if !is_4bgl_draw_list_view_bind
                    && scan_layout_kind == PsoLayoutKind::ForwardShadowProject
                {
                    if set_id != 0 {
                        if slot == 0 {
                            let (csm_spec, spot_spec, point_spec, proj_len) = self
                                .frame_binding_sets
                                .get(&set_id)
                                .map(|entries| {
                                    let mut csm = None;
                                    let mut spot = None;
                                    let mut point = None;
                                    let mut plen = 0u64;
                                    for e in entries {
                                        if matches!(
                                            e.kind,
                                            BINDING_KIND_TEXTURE
                                                | BINDING_KIND_DYNAMIC_TEXTURE
                                                | BINDING_KIND_TEMP_TEXTURE
                                        ) {
                                            match e.slot {
                                                0 => csm = Some((e.handle, e.offset)),
                                                2 => spot = Some((e.handle, e.offset)),
                                                3 => point = Some((e.handle, e.offset)),
                                                _ => {}
                                            }
                                        } else if e.slot == 1
                                            && e.kind == BINDING_KIND_UNIFORM_SLICE
                                        {
                                            plen = e.offset as u64;
                                        }
                                    }
                                    (csm, spot, point, plen)
                                })
                                .unwrap_or((None, None, None, 0));
                            if proj_len > 0 {
                                if let (Some(ref mut s4), Some(ref u_buf)) =
                                    (self.scene_4bgl.as_mut(), self.frame_uniform_buffer.as_ref())
                                {
                                    let lookup_tex = |sh: u32| {
                                        if (sh & TEMP_TEXTURE_TAG_BIT) != 0 {
                                            self.pool_textures.get(&(sh & !TEMP_TEXTURE_TAG_BIT))
                                        } else {
                                            self.textures
                                                .get(&sh)
                                                .or_else(|| self.dynamic_textures.get(&sh))
                                        }
                                    };
                                    let csm_tex = csm_spec.and_then(|(sh, _)| lookup_tex(sh));
                                    let owned_csm_sub = csm_spec.and_then(|(_, packed)| {
                                        csm_tex.and_then(|t| {
                                            decode_binding_subresource_view(
                                                t,
                                                packed,
                                                supports_cube_array,
                                            )
                                        })
                                    });
                                    let csm_view = owned_csm_sub
                                        .as_ref()
                                        .or_else(|| csm_tex.and_then(|t| t.array_view.as_ref()));

                                    let spot_tex = spot_spec.and_then(|(sh, _)| lookup_tex(sh));
                                    let owned_spot_sub = spot_spec.and_then(|(_, packed)| {
                                        spot_tex.and_then(|t| {
                                            decode_binding_subresource_view(
                                                t,
                                                packed,
                                                supports_cube_array,
                                            )
                                        })
                                    });
                                    let spot_view = owned_spot_sub
                                        .as_ref()
                                        .or_else(|| spot_tex.and_then(|t| t.array_view.as_ref()));

                                    let point_tex = point_spec.and_then(|(sh, _)| lookup_tex(sh));
                                    let owned_point_sub = point_spec.and_then(|(_, packed)| {
                                        point_tex.and_then(|t| {
                                            decode_binding_subresource_view(
                                                t,
                                                packed,
                                                supports_cube_array,
                                            )
                                        })
                                    });
                                    let point_view = owned_point_sub.as_ref().or_else(|| {
                                        point_tex.and_then(|t| t.cube_array_view.as_ref())
                                    });

                                    let key_of = |spec: Option<(u32, u32)>| {
                                        spec.map(|(h, packed)| h ^ packed.rotate_left(13))
                                            .unwrap_or(0)
                                    };
                                    if let Some(idx) = s4
                                        .get_or_create_forward_shadow_project_view_bg_idx(
                                            &self.device,
                                            key_of(csm_spec),
                                            csm_view,
                                            key_of(spot_spec),
                                            spot_view,
                                            key_of(point_spec),
                                            point_view,
                                            u_buf,
                                            proj_len,
                                        )
                                    {
                                        self.pass_custom_bgs.push((scan, 0, idx));
                                    }
                                }
                            }
                        } else if slot == 1 {
                            let depth_spec = self.frame_binding_sets.get(&set_id).and_then(|entries| {
                                entries.iter().find_map(|e| {
                                    if e.slot == 0
                                        && matches!(
                                            e.kind,
                                            BINDING_KIND_TEXTURE
                                                | BINDING_KIND_DYNAMIC_TEXTURE
                                                | BINDING_KIND_TEMP_TEXTURE
                                        )
                                    {
                                        Some((e.handle, e.offset))
                                    } else {
                                        None
                                    }
                                })
                            });
                            if let (Some(ref mut s4), Some((dh, packed))) =
                                (self.scene_4bgl.as_mut(), depth_spec)
                            {
                                let d_tex = if (dh & TEMP_TEXTURE_TAG_BIT) != 0 {
                                    self.pool_textures.get(&(dh & !TEMP_TEXTURE_TAG_BIT))
                                } else {
                                    self.textures
                                        .get(&dh)
                                        .or_else(|| self.dynamic_textures.get(&dh))
                                };
                                let owned_sub = d_tex.and_then(|t| {
                                    decode_binding_subresource_view(t, packed, supports_cube_array)
                                });
                                if let Some(d_view) =
                                    owned_sub.as_ref().or_else(|| d_tex.map(|t| &t.view))
                                {
                                    let d_key = dh ^ packed.rotate_left(13);
                                    if let Some(idx) = s4
                                        .get_or_create_forward_shadow_project_depth_bg_idx(
                                            &self.device,
                                            d_key,
                                            d_view,
                                        )
                                    {
                                        self.pass_custom_bgs.push((scan, 1, idx));
                                    }
                                }
                            }
                        }
                    }
                } else if scan_pso_cmd.is_none()
                    || scan_layout_kind.uses_4bgl_pass_groups()
                    || is_4bgl_draw_list_view_bind
                {
                    if slot == BGL_SLOT_MATERIAL
                        && scan_layout_kind == PsoLayoutKind::DepthPositionOnly
                    {
                        if set_id != 0 {
                            if let (Some(ref mut s4), Some(mat)) =
                                (self.scene_4bgl.as_mut(), self.materials.get(&set_id))
                            {
                                s4.ensure_depth_pos_only_mat_bg(
                                    &self.device,
                                    set_id,
                                    &mat.uniform_buffer,
                                );
                            }
                        }
                    } else if slot == BGL_SLOT_MATERIAL
                        && scan_layout_kind.uses_4bgl_material_slot()
                        && set_id != 0
                    {
                        if let Some([_, w1, ..]) = scan_pso_cmd {
                            let override_layout = self
                                .shaders
                                .get(&Self::shader_map_key(w1))
                                .and_then(|s| s.desc.custom_material_layout.clone());
                            if let (Some(layout_entries), Some(ref mut s4)) =
                                (override_layout.as_deref(), self.scene_4bgl.as_mut())
                            {
                                let layout_idx = s4.get_or_create_custom_material_layout_index(
                                    &self.device,
                                    layout_entries,
                                );
                                let need_create = self
                                    .materials
                                    .get(&set_id)
                                    .is_some_and(|m| {
                                        !m.override_custom_bind_groups.contains_key(&layout_idx)
                                    });
                                if need_create {
                                    if let Some(mat) = self.materials.get(&set_id) {
                                        let merged = Self::merge_custom_material_bindings(
                                            layout_entries,
                                            &mat.custom_bindings,
                                            mat.base_color_texture_id,
                                            mat.sampler_id,
                                            mat.normal_texture_id,
                                            mat.metallic_roughness_texture_id,
                                            mat.emissive_texture_id,
                                            mat.occlusion_texture_id,
                                        );
                                        let textures = &self.textures;
                                        let dynamic_textures = &self.dynamic_textures;
                                        let pool_textures = &self.pool_textures;
                                        let samplers = &self.samplers;
                                        let buffers = &self.buffers;
                                        let bg = s4.create_custom_material_bind_group_with_layout(
                                            &self.device,
                                            layout_idx,
                                            layout_entries,
                                            &mat.uniform_buffer,
                                            &merged,
                                            |tid| {
                                                if (tid & TEMP_TEXTURE_TAG_BIT) != 0 {
                                                    pool_textures
                                                        .get(&(tid & !TEMP_TEXTURE_TAG_BIT))
                                                        .map(|t| (&t.view, t.format))
                                                } else {
                                                    textures
                                                        .get(&tid)
                                                        .or_else(|| dynamic_textures.get(&tid))
                                                        .map(|t| (&t.view, t.format))
                                                }
                                            },
                                            |tid| {
                                                textures
                                                    .get(&tid)
                                                    .and_then(|t| t.cube_view.as_ref())
                                            },
                                            |tid| {
                                                textures
                                                    .get(&tid)
                                                    .and_then(|t| t.array_view.as_ref())
                                            },
                                            |sid| samplers.get(&sid),
                                            |bid| buffers.get(&bid),
                                        );
                                        if let Some(mat_mut) = self.materials.get_mut(&set_id) {
                                            mat_mut
                                                .override_custom_bind_groups
                                                .insert(layout_idx, bg);
                                        }
                                    }
                                }
                            }
                        }
                    } else if slot == BGL_SLOT_MATERIAL
                        && scan_layout_kind == PsoLayoutKind::DeferredLighting
                        && set_id != 0
                    {
                        if let Some([w0, w1, w2, w3, pso_slot]) = scan_pso_cmd {
                            let shader_key = Self::shader_map_key(w1);
                            if let Some(entry) = self.resolve_pso_for_pass(
                                w0,
                                w1,
                                w2,
                                w3,
                                pso_slot,
                                pass_sample_count,
                                pass_color_formats,
                                pass_depth_format,
                            ) {
                                if let Some(bg) = self.prepare_frame_bg_slot(
                                    FrameBgOwner::Render(Cow::Borrowed(&entry.pipeline)),
                                    slot,
                                    set_id,
                                    Some(shader_key),
                                ) {
                                    let idx = self.commit_frame_bg_slot(bg);
                                    self.pass_custom_bgs.push((scan, slot, idx));
                                }
                            }
                        }
                    } else if slot == BGL_SLOT_INSTANCES
                        && scan_layout_kind.uses_4bgl_pass_groups()
                        && set_id != 0
                    {
                        if scan_layout_kind == PsoLayoutKind::DeferredVisibleSurface {
                            if let Some(idx) =
                                self.get_or_create_visible_surface_custom_g3_slot(set_id)
                            {
                                self.pass_custom_bgs.push((scan, slot, idx));
                            }
                        } else if let Some(s4) = &self.scene_4bgl {
                            if let Some(bg) = self.prepare_frame_bg_slot(
                                FrameBgOwner::Explicit(Cow::Borrowed(&s4.bgl_instances)),
                                slot,
                                set_id,
                                None,
                            ) {
                                let idx = self.commit_frame_bg_slot(bg);
                                self.pass_custom_bgs.push((scan, slot, idx));
                            }
                        }
                    } else if slot == BGL_SLOT_VIEW {
                        scan_last_view_set_id = set_id;
                        if scan_layout_kind == PsoLayoutKind::ForwardScreenShadow {
                            self.ensure_fss_scene_bg_for_set(set_id);
                            if let Some(idx) = self.ensure_fss_view_bg_for_set(set_id) {
                                self.pass_fss_view_bgs.push((scan, idx));
                            }
                        }
                        if set_id != 0 {
                        let (
                            shadow_spec,
                            env_handle,
                            backdrop_spec,
                            hzb_spec,
                            ssr_spec,
                            ssao_spec,
                            spot_spec,
                            point_spec,
                            planar_spec,
                            vol_fog_spec,
                        ) = self
                            .frame_binding_sets
                            .get(&set_id)
                            .map(|entries| {
                                let mut sh = None;
                                let mut env = None;
                                let mut backdrop = None;
                                let mut hzb = None;
                                let mut ssr = None;
                                let mut ssao = None;
                                let mut spot = None;
                                let mut point = None;
                                let mut planar = None;
                                let mut vol_fog = None;
                                for e in entries {
                                    if matches!(
                                        e.kind,
                                        BINDING_KIND_TEXTURE
                                            | BINDING_KIND_DYNAMIC_TEXTURE
                                            | BINDING_KIND_TEMP_TEXTURE
                                    ) {
                                        match e.slot {
                                            0 => sh = Some((e.handle, e.offset)),
                                            1 => env = Some(e.handle),
                                            2 => backdrop = Some((e.handle, e.offset)),
                                            3 => hzb = Some((e.handle, e.offset)),
                                            4 => ssr = Some((e.handle, e.offset)),
                                            5 => ssao = Some((e.handle, e.offset)),
                                            6 => spot = Some((e.handle, e.offset)),
                                            7 => point = Some((e.handle, e.offset)),
                                            8 => planar = Some((e.handle, e.offset)),
                                            9 => vol_fog = Some((e.handle, e.offset)),
                                            _ => {}
                                        }
                                    }
                                }
                                (sh, env, backdrop, hzb, ssr, ssao, spot, point, planar, vol_fog)
                            })
                            .unwrap_or((None, None, None, None, None, None, None, None, None, None));
                        if shadow_spec.is_some()
                            || env_handle.is_some()
                            || backdrop_spec.is_some()
                            || hzb_spec.is_some()
                            || ssr_spec.is_some()
                            || ssao_spec.is_some()
                            || spot_spec.is_some()
                            || point_spec.is_some()
                            || planar_spec.is_some()
                            || vol_fog_spec.is_some()
                        {
                            let bg_idx = if let Some(ref mut s4) = self.scene_4bgl {
                                let lookup_tex = |h: u32| {
                                    if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                                        self.pool_textures.get(&(h & !TEMP_TEXTURE_TAG_BIT))
                                    } else {
                                        self.textures
                                            .get(&h)
                                            .or_else(|| self.dynamic_textures.get(&h))
                                    }
                                };
                                let sh_tex = shadow_spec.and_then(|(h, _)| lookup_tex(h));
                                let sh_sub = shadow_spec.and_then(|(_, p)| {
                                    sh_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                // `@binding(2) t_shadow_csm` is `texture_depth_2d_array`; default to `array_view`.
                                let sh_view = sh_sub
                                    .as_ref()
                                    .or_else(|| sh_tex.and_then(|t| t.array_view.as_ref()));

                                let env_view = env_handle.and_then(|eh| {
                                    self.textures.get(&eh).and_then(|t| t.cube_view.as_ref())
                                });

                                let bd_tex = backdrop_spec.and_then(|(h, _)| lookup_tex(h));
                                let bd_sub = backdrop_spec.and_then(|(_, p)| {
                                    bd_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let bd_view = bd_sub.as_ref().or_else(|| bd_tex.map(|t| &t.view));

                                let hzb_tex = hzb_spec.and_then(|(h, _)| lookup_tex(h));
                                let hzb_sub = hzb_spec.and_then(|(_, p)| {
                                    hzb_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let hzb_view =
                                    hzb_sub.as_ref().or_else(|| hzb_tex.map(|t| &t.view));

                                let ssr_tex = ssr_spec.and_then(|(h, _)| lookup_tex(h));
                                let ssr_sub = ssr_spec.and_then(|(_, p)| {
                                    ssr_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let ssr_view =
                                    ssr_sub.as_ref().or_else(|| ssr_tex.map(|t| &t.view));

                                let ssao_tex = ssao_spec.and_then(|(h, _)| lookup_tex(h));
                                let ssao_sub = ssao_spec.and_then(|(_, p)| {
                                    ssao_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let ssao_view =
                                    ssao_sub.as_ref().or_else(|| ssao_tex.map(|t| &t.view));

                                let spot_tex = spot_spec.and_then(|(h, _)| lookup_tex(h));
                                let spot_sub = spot_spec.and_then(|(_, p)| {
                                    spot_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let spot_view = spot_sub
                                    .as_ref()
                                    .or_else(|| spot_tex.and_then(|t| t.array_view.as_ref()));

                                let point_tex = point_spec.and_then(|(h, _)| lookup_tex(h));
                                let point_sub = point_spec.and_then(|(_, p)| {
                                    point_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let point_view = point_sub
                                    .as_ref()
                                    .or_else(|| point_tex.and_then(|t| t.cube_array_view.as_ref()));

                                let pl_tex = planar_spec.and_then(|(h, _)| lookup_tex(h));
                                let pl_sub = planar_spec.and_then(|(_, p)| {
                                    pl_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let pl_view = pl_sub.as_ref().or_else(|| pl_tex.map(|t| &t.view));

                                let vf_tex = vol_fog_spec.and_then(|(h, _)| lookup_tex(h));
                                let vf_sub = vol_fog_spec.and_then(|(_, p)| {
                                    vf_tex.and_then(|t| {
                                        decode_binding_subresource_view(t, p, supports_cube_array)
                                    })
                                });
                                let vf_view = vf_sub.as_ref().or_else(|| vf_tex.map(|t| &t.view));

                                let key_of = |spec: Option<(u32, u32)>| {
                                    spec.map(|(h, p)| h ^ p.rotate_left(13)).unwrap_or(0)
                                };
                                if sh_view.is_some()
                                    || env_view.is_some()
                                    || bd_view.is_some()
                                    || hzb_view.is_some()
                                    || ssr_view.is_some()
                                    || ssao_view.is_some()
                                    || spot_view.is_some()
                                    || point_view.is_some()
                                    || pl_view.is_some()
                                    || vf_view.is_some()
                                {
                                    Some(s4.get_or_create_scene_bg_index_full(
                                        &self.device,
                                        key_of(shadow_spec),
                                        sh_view,
                                        env_handle.unwrap_or(0),
                                        env_view,
                                        key_of(backdrop_spec),
                                        bd_view,
                                        key_of(hzb_spec),
                                        hzb_view,
                                        key_of(ssr_spec),
                                        ssr_view,
                                        key_of(ssao_spec),
                                        ssao_view,
                                        key_of(spot_spec),
                                        spot_view,
                                        key_of(point_spec),
                                        point_view,
                                        key_of(planar_spec),
                                        pl_view,
                                        key_of(vol_fog_spec),
                                        vf_view,
                                    ))
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            if let Some(idx) = bg_idx {
                                self.pass_shadow_bgs.push((scan, idx));
                            }
                        }
                        }
                    }
                } else if set_id != 0 {
                    if let Some([w0, w1, w2, w3, pso_slot]) = scan_pso_cmd {
                        let shader_key = Self::shader_map_key(w1);
                        let mut effective_split_mesh = scan_vb0_split_mesh;
                        let mut look = scan + slen;
                        while look < phys_cmds.len() {
                            let lhdr = phys_cmds[look];
                            let lop = (lhdr & 0xFFFF) as u16;
                            let llen = (lhdr >> 16) as usize;
                            if llen == 0 || look + llen > phys_cmds.len() {
                                break;
                            }
                            if lop == PHYS_SET_VB && llen >= 4 {
                                let raw_slot = phys_cmds[look + 1];
                                if (raw_slot & 0x7fff_ffff) == 0 {
                                    let is_buf = (raw_slot & 0x8000_0000) != 0;
                                    let mid = phys_cmds[look + 2];
                                    effective_split_mesh = if !is_buf
                                        && (self.meshes.external_vb.is_empty()
                                            || !self.meshes.external_vb.contains_key(&mid))
                                        && self
                                            .meshes
                                            .get(&mid)
                                            .is_some_and(|m| m.split_layout_id != 0)
                                    {
                                        Some(mid)
                                    } else {
                                        None
                                    };
                                    break;
                                }
                            } else if matches!(
                                lop,
                                PHYS_END_RENDER_PASS
                                    | PHYS_SET_PSO
                                    | PHYS_DRAW
                                    | PHYS_DRAW_INDEXED
                                    | PHYS_DRAW_INDIRECT
                                    | PHYS_DRAW_OCCLUDED
                                    | PHYS_DRAW_FULLSCREEN
                            ) {
                                break;
                            }
                            look += llen;
                        }
                        let resolved_pipeline = effective_split_mesh
                            .and_then(|mid| {
                                let layout_id = self.meshes.get(&mid)?.split_layout_id;
                                self.resolve_split_stream_pso_by_layout(
                                    w0,
                                    w1,
                                    w2,
                                    w3,
                                    pass_sample_count,
                                    pass_color_formats,
                                    pass_depth_format,
                                    layout_id,
                                    Some(mid),
                                    None,
                                )
                            })
                            .map(|(entry, _, _)| &entry.pipeline)
                            .or_else(|| {
                                self.resolve_pso_for_pass(
                                    w0,
                                    w1,
                                    w2,
                                    w3,
                                    pso_slot,
                                    pass_sample_count,
                                    pass_color_formats,
                                    pass_depth_format,
                                )
                                .map(|entry| &entry.pipeline)
                            });
                        if let Some(pipeline) = resolved_pipeline {
                            if let Some(bg) = self.prepare_frame_bg_slot(
                                FrameBgOwner::Render(Cow::Borrowed(pipeline)),
                                slot,
                                set_id,
                                Some(shader_key),
                            ) {
                                let idx = self.commit_frame_bg_slot(bg);
                                self.pass_custom_bgs.push((scan, slot, idx));
                            }
                        }
                    }
                }
            } else if sop == PHYS_SET_VB && slen >= 4 {
                let raw_slot = phys_cmds[scan + 1];
                if (raw_slot & 0x7fff_ffff) == 0 {
                    let is_buf = (raw_slot & 0x8000_0000) != 0;
                    let mid = phys_cmds[scan + 2];
                    scan_vb0_split_mesh = if !is_buf
                        && !self.meshes.external_vb.contains_key(&mid)
                        && self
                            .meshes
                            .get(&mid)
                            .is_some_and(|m| m.split_layout_id != 0)
                    {
                        Some(mid)
                    } else {
                        None
                    };
                }
            } else if sop == PHYS_DRAW_FULLSCREEN && slen >= 3 {
                scan_pso_cmd = None;
                scan_layout_kind = PsoLayoutKind::Custom;
                let shader_id = phys_cmds[scan + 1];
                let binding_set_id = phys_cmds[scan + 2];
                if binding_set_id != 0 {
                    let shader_key = Self::shader_map_key(shader_id);
                    if let Some(pipeline) = self.resolve_fullscreen_pipeline(
                        shader_id,
                        pass_sample_count,
                        pass_color_formats,
                        pass_depth_format,
                    ) {
                        if let Some(bg) = self.prepare_frame_bg_slot(
                            FrameBgOwner::Render(Cow::Borrowed(pipeline)),
                            0,
                            binding_set_id,
                            Some(shader_key),
                        ) {
                            let idx = self.commit_frame_bg_slot(bg);
                            self.pass_fullscreen_bgs.push((scan, idx));
                        }
                    }
                }
            }
            scan += slen;
        }
    }

    fn prepare_compute_pass_bind_groups(&mut self, phys_cmds: &[u32], pass_start: usize) {
        self.pass_compute_bgs.clear();
        let mut scan = pass_start;
        while scan < phys_cmds.len() {
            let shdr = phys_cmds[scan];
            let sop = (shdr & 0xFFFF) as u16;
            let slen = (shdr >> 16) as usize;
            if slen == 0 || scan + slen > phys_cmds.len() || sop == PHYS_END_COMPUTE_PASS {
                break;
            }
            if (sop == PHYS_DISPATCH || sop == PHYS_DISPATCH_INDIRECT) && slen >= 3 {
                let shader_id = phys_cmds[scan + 1];
                let binding_set_id = phys_cmds[scan + 2];
                if binding_set_id != 0 {
                    let shader_key = Self::shader_map_key(shader_id);
                    if let Some(pipeline) = self
                        .shaders
                        .get(&shader_key)
                        .and_then(|s| s.compute_pipeline.as_ref())
                    {
                        if let Some(bg) = self.prepare_frame_bg_slot(
                            FrameBgOwner::Compute(Cow::Borrowed(pipeline)),
                            0,
                            binding_set_id,
                            Some(shader_key),
                        ) {
                            let idx = self.commit_frame_bg_slot(bg);
                            self.pass_compute_bgs.push((scan, idx));
                        }
                    }
                }
            }
            scan += slen;
        }
    }
}


/// Derives concrete `wgpu::TextureUsages` for a `PHYS_ENSURE_POOL_TEX` pool slot.
///
/// On WebGL2 (`is_gl_backend`), `PHYS_GENERATE_MIPS` renders each mip level into a disjoint
/// scratch texture and copies it back via `copy_texture_to_texture` (WebGL2 forbids sampling
/// mip `M - 1` while attaching mip `M` of the same texture), so multi-mip 2D pool textures
/// require `COPY_DST`.
fn pool_texture_usages(
    raw_usage: u32,
    is_3d: bool,
    samples: u32,
    mips: u32,
    is_gl_backend: bool,
) -> wgpu::TextureUsages {
    let base = wgpu::TextureUsages::from_bits_truncate(raw_usage);
    if is_3d {
        base | wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::TEXTURE_BINDING
    } else if samples > 1 {
        base | wgpu::TextureUsages::RENDER_ATTACHMENT
    } else {
        let mut usage =
            base | wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT;
        if is_gl_backend && mips > 1 {
            usage |= wgpu::TextureUsages::COPY_DST;
        }
        usage
    }
}

#[cfg(test)]
mod pool_texture_usage_tests {
    use super::pool_texture_usages;

    #[test]
    fn gl_multi_mip_2d_pool_texture_includes_copy_dst() {
        let raw = (wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT)
            .bits();
        let gl_mips = pool_texture_usages(raw, false, 1, 3, true);
        assert!(gl_mips.contains(wgpu::TextureUsages::COPY_DST));
        let gl_single_mip = pool_texture_usages(raw, false, 1, 1, true);
        assert!(!gl_single_mip.contains(wgpu::TextureUsages::COPY_DST));
        let webgpu_mips = pool_texture_usages(raw, false, 1, 3, false);
        assert!(!webgpu_mips.contains(wgpu::TextureUsages::COPY_DST));
    }
}

#[cfg(all(test, feature = "vello-gpu", not(target_arch = "wasm32")))]
#[path = "executor_vello_tests.rs"]
mod vello_ui_pass_tests;

#[cfg(test)]
#[path = "executor_memory_tests.rs"]
mod memory_reclamation_tests;
#[cfg(test)]
#[path = "executor_vb_tests.rs"]
mod executor_vb_tests;
#[cfg(test)]
#[path = "executor_layout_dedup_tests.rs"]
mod executor_layout_dedup_tests;
#[cfg(test)]
#[path = "executor_mipgen_tests.rs"]
mod executor_mipgen_tests;

#[cfg(all(test, not(target_arch = "wasm32")))]
#[path = "__tests__/frame_device.rs"]
mod frame_device;

#[cfg(not(target_arch = "wasm32"))]
static WGSL_HARVEST_DIR: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// Sets (or clears) the directory that receives harvested scene WGSL for offline AOT baking.
#[cfg(not(target_arch = "wasm32"))]
pub fn set_wgsl_harvest_dir(dir: Option<std::path::PathBuf>) {
    *WGSL_HARVEST_DIR.lock().unwrap_or_else(|e| e.into_inner()) =
        dir.filter(|path| !path.as_os_str().is_empty());
}
