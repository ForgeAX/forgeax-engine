//! Native wgpu 30 physical GPU resource owner and `PHYS_*` command stream executor.
//! Mirrors `RhiPhysicalExecutor` opcode-for-opcode with zero JS overhead.

use crate::scene_accel::{estimate_texture_avg_linear_rgb, SceneAccelerationState};
use crate::scene_gpu::{Scene4BglState, SceneSyncStats};
use crate::types::{
    bytes_per_pixel, decode_format_code, format_to_webgpu_str, parse_address_mode,
    parse_compare_function, parse_filter_mode, parse_mipmap_filter_mode,
    resolve_sampler_anisotropy_clamp, NativeBufferDesc, NativeKernelError, NativeMaterialDesc,
    NativeSamplerDesc, NativeShaderProgramDesc, NativeTextureDesc,
};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_COMPUTE_PASS, PHYS_BEGIN_RENDER_PASS, PHYS_COPY_BUFFER, PHYS_COPY_TEXTURE,
    PHYS_DEF_BINDING_SET, PHYS_DISPATCH, PHYS_DISPATCH_INDIRECT, PHYS_DRAW, PHYS_DRAW_FULLSCREEN,
    PHYS_DRAW_INDEXED, PHYS_DRAW_INDIRECT, PHYS_END_COMPUTE_PASS, PHYS_END_RENDER_PASS,
    PHYS_ENSURE_POOL_TEX, PHYS_GENERATE_MIPS, PHYS_REQUEST_READBACK, PHYS_RETIRE_POOL_TEX,
    PHYS_SET_BIND_GROUP, PHYS_SET_IB, PHYS_SET_PSO, PHYS_SET_SCISSOR, PHYS_SET_VB,
    PHYS_SET_VIEWPORT, TEMP_TEXTURE_TAG_BIT,
};
#[cfg(feature = "vello-gpu")]
use forgeax_render_kernel_core::planner::PHYS_RASTER_NATIVE_UI;
use forgeax_render_kernel_core::pso::{
    BGL_SLOT_MATERIAL, BGL_SLOT_VIEW, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_FORWARD_OPAQUE,
    PASS_TAG_FORWARD_TRANSPARENT, SURFACE_SWAPCHAIN_HANDLE,
};
use forgeax_render_kernel_core::scene::{RetainedRenderScene, BATCH_INSTANCE_BIT};
use std::collections::{HashMap, VecDeque};
use std::num::NonZeroU64;

#[path = "executor_pipelines.rs"]
mod executor_pipelines;
#[path = "executor_readback.rs"]
mod executor_readback;
#[path = "executor_rt.rs"]
mod executor_rt;
#[cfg(feature = "vello-gpu")]
#[path = "executor_vello_ui.rs"]
mod executor_vello_ui;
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

/// Cap accumulated `wgpu::Queue::write_*` staging buffers during bulk first-frame uploads
/// (e.g. hundreds of scene textures/meshes before the first render submit) so unified-memory
/// mobile devices stay well below Jetsam limits while steady-state frames never flush early.
const UPLOAD_STAGING_FLUSH_BUDGET_BYTES: u64 = 16 * 1024 * 1024;

/// Once destroyed GPU textures/meshes/buffers reach this threshold, trigger a non-blocking
/// `wgpu::Device::poll(Poll)` so Vulkan/Metal/DX12 backing memory returns promptly without
/// stalling steady frames.
const DESTROY_RECLAIM_BUDGET_BYTES: u64 = 8 * 1024 * 1024;

/// Cumulative destroyed GPU bytes required before invoking a native allocator purge outside
/// explicit scene-switch `trim_pool_textures()` calls. Prevents Android Scudo `M_PURGE_ALL`
/// global shard locks from causing p95 frame spikes during small steady-state churn.
const DESTROY_PURGE_BUDGET_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum number of submitted frames allowed in flight on the GPU simultaneously.
/// Keeps CPU/GPU pipelined (2 frames overlapped) while preventing unthrottled multi-view warm-up,
/// settle bursts, or headless runs from piling up 6-18 frames of Metal IOAccelerator memory.
#[cfg(not(target_arch = "wasm32"))]
const MAX_GPU_SUBMISSIONS_IN_FLIGHT: usize = 2;

#[derive(Clone, Copy, Debug, Default)]
pub struct FrameExecBreakdown {
    pub encode_ns: u64,
    pub vello_ui_ns: u64,
    pub submit_ns: u64,
    pub gpu_wait_ns: u64,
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
struct VelloGpuHost {
    renderer: vello_gpu::Renderer,
    depth_view: wgpu::TextureView,
    width: u16,
    height: u16,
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
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_name: String,
    pub backend_name: String,
    scene_4bgl: Option<Scene4BglState>,
    scene_accel: SceneAccelerationState,
    scene_accel_requested_this_frame: bool,
    scene_accel_ever_used: bool,
    executed_frame_count: u64,
    surface: Option<NativeSurfaceState>,
    surface_suspended: bool,
    surface_presents: u64,
    device_generation: u64,
    recovery_count: u64,
    meshes: SlotVec<NativeMesh>,
    textures: HashMap<u32, NativeTex>,
    dynamic_textures: HashMap<u32, NativeTex>,
    buffers: HashMap<u32, wgpu::Buffer>,
    samplers: HashMap<u32, wgpu::Sampler>,
    shaders: HashMap<u32, NativeShader>,
    materials: SlotVec<NativeMaterial>,
    pool_textures: HashMap<u32, NativeTex>,
    pso_by_key: HashMap<[u32; 4], PsoEntry>,
    pso_by_key_msaa: HashMap<[u32; 4], PsoEntry>,
    pso_by_key_fmt: HashMap<([u32; 4], u32, Vec<wgpu::TextureFormat>), PsoEntry>,
    pso_by_slot: Vec<Option<PsoEntry>>,
    pso_by_slot_overflow: HashMap<u32, PsoEntry>,
    pso_by_slot_msaa: Vec<Option<PsoEntry>>,
    pso_by_slot_msaa_overflow: HashMap<u32, PsoEntry>,
    frame_binding_sets: HashMap<u32, Vec<FrameBindingEntry>>,
    frame_bg_cache: Vec<wgpu::BindGroup>,
    frame_bg_index: HashMap<FrameBgKey, usize>,
    pass_fullscreen_bgs: Vec<(usize, usize)>,
    pass_shadow_bgs: Vec<(usize, usize)>,
    pass_custom_bgs: Vec<(usize, u32, usize)>,
    pass_compute_bgs: Vec<(usize, usize)>,
    frame_uniform_buffer: Option<wgpu::Buffer>,
    frame_uniform_capacity: u64,
    mipgen_shader: Option<wgpu::ShaderModule>,
    mipgen_sampler: Option<wgpu::Sampler>,
    mipgen_pipelines: HashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
    pending_readbacks: HashMap<u32, PendingReadback>,
    pending_staging_bytes: u64,
    pending_destroy_bytes: u64,
    pending_purge_bytes: u64,
    #[cfg(not(target_arch = "wasm32"))]
    in_flight_submissions: VecDeque<wgpu::SubmissionIndex>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) pipeline_cache: Option<crate::pipeline_cache::PersistentPipelineCache>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) spirv_cache: Option<crate::spirv_cache::PersistentSpirvCache>,
    #[cfg(feature = "vello-gpu")]
    vello_gpu_host: Option<VelloGpuHost>,
    #[cfg(feature = "vello-gpu")]
    ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass,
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
    last_exec_breakdown: FrameExecBreakdown,
    #[cfg(feature = "vello-gpu")]
    frame_vello_ui_ns: u64,
    pub(super) frame_uploads: crate::staging_ring::FrameUploadStaging,
    pub(super) observed_opaque_pass: Option<(u16, u32, Vec<wgpu::TextureFormat>)>,
    pub(super) observed_transparent_pass: Option<(u16, u32, Vec<wgpu::TextureFormat>)>,
    pub(super) pso_prewarm_resource_gen: u64,
    pub(super) last_prewarmed_resource_gen: u64,
    pub(super) last_prewarmed_object_count: usize,
}

impl WgpuKernelExecutor {
    #[inline]
    fn poll_device_on(device: &wgpu::Device) {
        #[cfg(not(target_arch = "wasm32"))]
        let _ = device.poll(wgpu::PollType::wait_indefinitely());
        #[cfg(target_arch = "wasm32")]
        let _ = device.poll(wgpu::PollType::Poll);
    }

    #[inline]
    fn poll_device_sync(&self) {
        Self::poll_device_on(&self.device);
    }

    #[inline]
    pub(super) fn note_staging_write(&mut self, bytes: u64) {
        self.pending_staging_bytes = self.pending_staging_bytes.saturating_add(bytes);
        if self.pending_staging_bytes >= UPLOAD_STAGING_FLUSH_BUDGET_BYTES {
            self.flush_pending_staging();
        }
    }

    #[inline]
    pub(super) fn note_destroyed_gpu_bytes(&mut self, bytes: u64) {
        self.pending_destroy_bytes = self.pending_destroy_bytes.saturating_add(bytes);
        self.pending_purge_bytes = self.pending_purge_bytes.saturating_add(bytes);
        if self.pending_destroy_bytes >= DESTROY_RECLAIM_BUDGET_BYTES {
            self.pending_destroy_bytes = 0;
            apple_autoreleasepool(|| {
                let _ = self.device.poll(wgpu::PollType::Poll);
            });
        }
        if self.pending_purge_bytes >= DESTROY_PURGE_BUDGET_BYTES {
            self.pending_purge_bytes = 0;
            purge_native_allocator();
        }
    }

    pub(super) fn flush_pending_staging(&mut self) {
        if self.pending_staging_bytes == 0 {
            return;
        }
        self.pending_staging_bytes = 0;
        apple_autoreleasepool(|| {
            self.queue.submit(std::iter::empty());
            self.poll_device_sync();
        });
        #[cfg(not(target_arch = "wasm32"))]
        self.in_flight_submissions.clear();
    }

    fn init_scene_4bgl(
        adapter: Option<&wgpu::Adapter>,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
    ) -> Option<Scene4BglState> {
        let vertex_storage = adapter
            .map(|a| {
                a.get_downlevel_capabilities()
                    .flags
                    .contains(wgpu::DownlevelFlags::VERTEX_STORAGE)
            })
            .unwrap_or(true);
        if vertex_storage && device.limits().max_storage_buffers_per_shader_stage >= 4 {
            Some(Scene4BglState::new(device, queue))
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
        let scene_4bgl = Self::init_scene_4bgl(None, &device, &queue);
        Self {
            adapter: None,
            device,
            queue,
            adapter_name,
            backend_name,
            scene_4bgl,
            scene_accel: SceneAccelerationState::new(),
            scene_accel_requested_this_frame: false,
            scene_accel_ever_used: false,
            executed_frame_count: 0,
            surface: None,
            surface_suspended: false,
            surface_presents: 0,
            device_generation: 1,
            recovery_count: 0,
            meshes: SlotVec::new(),
            textures: HashMap::new(),
            dynamic_textures: HashMap::new(),
            buffers: HashMap::new(),
            samplers: HashMap::new(),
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
            pass_custom_bgs: Vec::new(),
            pass_compute_bgs: Vec::new(),
            frame_uniform_buffer: None,
            frame_uniform_capacity: 0,
            mipgen_shader: None,
            mipgen_sampler: None,
            mipgen_pipelines: HashMap::new(),
            pending_readbacks: HashMap::new(),
            pending_staging_bytes: 0,
            pending_destroy_bytes: 0,
            pending_purge_bytes: 0,
            #[cfg(not(target_arch = "wasm32"))]
            in_flight_submissions: VecDeque::new(),
            #[cfg(not(target_arch = "wasm32"))]
            pipeline_cache: None,
            #[cfg(not(target_arch = "wasm32"))]
            spirv_cache: None,
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
            #[cfg(feature = "vello-gpu")]
            ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass::default(),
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
            last_exec_breakdown: FrameExecBreakdown::default(),
            #[cfg(feature = "vello-gpu")]
            frame_vello_ui_ns: 0,
            frame_uploads: crate::staging_ring::FrameUploadStaging::new(),
            observed_opaque_pass: None,
            observed_transparent_pass: None,
            pso_prewarm_resource_gen: 0,
            last_prewarmed_resource_gen: 0,
            last_prewarmed_object_count: 0,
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
    fn build_surface_configuration(
        adapter: &wgpu::Adapter,
        surface: &wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<wgpu::SurfaceConfiguration, NativeKernelError> {
        let caps = surface.get_capabilities(adapter);
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|f| !f.is_srgb())
            .or_else(|| caps.formats.first().copied())
            .ok_or_else(|| {
                NativeKernelError::SurfaceError("surface reported no supported formats".to_owned())
            })?;
        let alpha_mode = if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            wgpu::CompositeAlphaMode::Opaque
        } else {
            caps.alpha_modes
                .first()
                .copied()
                .unwrap_or(wgpu::CompositeAlphaMode::Opaque)
        };
        let preferred_present_mode = crate::present_mode::resolve_preferred_present_mode();
        let present_mode = crate::present_mode::select_surface_present_mode(
            &caps.present_modes,
            preferred_present_mode,
        );
        if preferred_present_mode != wgpu::PresentMode::Fifo
            || present_mode != wgpu::PresentMode::Fifo
        {
            eprintln!(
                "[kernel-wgpu] surface present_mode={present_mode:?} (requested={preferred_present_mode:?}, supported={:?})",
                caps.present_modes
            );
        }
        let usage = (wgpu::TextureUsages::RENDER_ATTACHMENT
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC)
            & caps.usages;
        let usage = if usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            usage
        } else {
            wgpu::TextureUsages::RENDER_ATTACHMENT
        };
        let mut config = surface
            .get_default_config(adapter, width.max(1), height.max(1))
            .ok_or_else(|| {
                NativeKernelError::SurfaceError(
                    "adapter cannot present to the native surface".to_owned(),
                )
            })?;
        config.usage = usage;
        config.format = format;
        config.present_mode = present_mode;
        config.desired_maximum_frame_latency = 2;
        config.alpha_mode = alpha_mode;
        config.view_formats = vec![];
        Ok(config)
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
            eprintln!("[kernel-wgpu] device lost ({reason:?}): {message}");
        });
        device.on_uncaptured_error(std::sync::Arc::new(|err| {
            eprintln!("[kernel-wgpu] uncaptured wgpu error: {err}");
        }));

        let surface = surface_init.map(|(surface, config)| {
            let format = config.format;
            surface.configure(&device, &config);
            NativeSurfaceState {
                surface,
                config,
                format,
            }
        });
        let scene_4bgl = Self::init_scene_4bgl(Some(&adapter), &device, &queue);
        #[cfg(not(target_arch = "wasm32"))]
        let pipeline_cache = crate::pipeline_cache::PersistentPipelineCache::load(&adapter, &device);
        #[cfg(not(target_arch = "wasm32"))]
        let spirv_cache = crate::spirv_cache::PersistentSpirvCache::new_for_adapter(&adapter, &device);

        Ok(Self {
            adapter: Some(adapter),
            device,
            queue,
            adapter_name: info.name,
            backend_name: format!("{:?}", info.backend),
            scene_4bgl,
            scene_accel: SceneAccelerationState::new(),
            scene_accel_requested_this_frame: false,
            scene_accel_ever_used: false,
            executed_frame_count: 0,
            surface,
            surface_suspended: false,
            surface_presents: 0,
            device_generation: 1,
            recovery_count: 0,
            meshes: SlotVec::new(),
            textures: HashMap::new(),
            dynamic_textures: HashMap::new(),
            buffers: HashMap::new(),
            samplers: HashMap::new(),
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
            pass_custom_bgs: Vec::new(),
            pass_compute_bgs: Vec::new(),
            frame_uniform_buffer: None,
            frame_uniform_capacity: 0,
            mipgen_shader: None,
            mipgen_sampler: None,
            mipgen_pipelines: HashMap::new(),
            pending_readbacks: HashMap::new(),
            pending_staging_bytes: 0,
            pending_destroy_bytes: 0,
            pending_purge_bytes: 0,
            #[cfg(not(target_arch = "wasm32"))]
            in_flight_submissions: VecDeque::new(),
            #[cfg(not(target_arch = "wasm32"))]
            pipeline_cache,
            #[cfg(not(target_arch = "wasm32"))]
            spirv_cache,
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
            #[cfg(feature = "vello-gpu")]
            ui_backdrop_blur: crate::ui_backdrop_blur::UiBackdropBlurPass::default(),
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
            last_exec_breakdown: FrameExecBreakdown::default(),
            #[cfg(feature = "vello-gpu")]
            frame_vello_ui_ns: 0,
            frame_uploads: crate::staging_ring::FrameUploadStaging::new(),
            observed_opaque_pass: None,
            observed_transparent_pass: None,
            pso_prewarm_resource_gen: 0,
            last_prewarmed_resource_gen: 0,
            last_prewarmed_object_count: 0,
        })
    }

    fn configure_surface_checked(
        device: &wgpu::Device,
        surface: &wgpu::Surface<'static>,
        config: &wgpu::SurfaceConfiguration,
    ) -> Result<(), NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let val_scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
            let oom_scope = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let int_scope = device.push_error_scope(wgpu::ErrorFilter::Internal);
            surface.configure(device, config);
            let int_err = pollster::block_on(int_scope.pop());
            let oom_err = pollster::block_on(oom_scope.pop());
            let val_err = pollster::block_on(val_scope.pop());
            if let Some(err) = val_err.or(oom_err).or(int_err) {
                return Err(NativeKernelError::SurfaceError(format!(
                    "surface.configure failed: {err}"
                )));
            }
            Ok(())
        }
        #[cfg(target_arch = "wasm32")]
        {
            surface.configure(device, config);
            Ok(())
        }
    }

    pub fn resize_surface(&mut self, width: u32, height: u32) -> Result<(), NativeKernelError> {
        let mut config_err = None;
        if let Some(ref mut s) = self.surface {
            if width == 0 || height == 0 {
                // Minimized window (especially Windows DXGI): pause presentation without error.
                s.config.width = 0;
                s.config.height = 0;
                return Ok(());
            }
            // Drain GPU work before reconfiguring swapchain (required on Windows DX12/DXGI).
            Self::poll_device_on(&self.device);
            s.config.width = width;
            s.config.height = height;
            if let Err(err) = Self::configure_surface_checked(&self.device, &s.surface, &s.config) {
                config_err = Some(err);
            }
        }
        if let Some(err) = config_err {
            self.surface = None;
            self.surface_suspended = true;
            return Err(err);
        }
        Ok(())
    }

    pub fn detach_surface(&mut self) {
        if self.surface.is_some() {
            self.surface_suspended = true;
        }
        self.surface = None;
    }

    /// Hot-attaches a newly created OS surface (e.g. Android `surfaceCreated` after background
    /// resume or iOS `CAMetalLayer` recreation) onto the existing `wgpu::Device`, preserving all
    /// resident GPU meshes, textures, shaders, and pipelines without reloading the scene.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn attach_surface(
        &mut self,
        surface: wgpu::Surface<'static>,
        width: u32,
        height: u32,
    ) -> Result<String, NativeKernelError> {
        Self::poll_device_on(&self.device);
        self.surface = None;
        self.surface_suspended = true;
        let adapter = self.adapter.as_ref().ok_or_else(|| {
            NativeKernelError::SurfaceError(
                "cannot attach surface without a retained wgpu adapter".to_owned(),
            )
        })?;
        let config = Self::build_surface_configuration(adapter, &surface, width, height)?;
        let format = config.format;
        Self::configure_surface_checked(&self.device, &surface, &config)?;
        self.surface = Some(NativeSurfaceState {
            surface,
            config,
            format,
        });
        self.surface_suspended = false;
        Ok(format_to_webgpu_name(format))
    }

    pub fn surface_format_name(&self) -> Option<String> {
        self.surface.as_ref().map(|s| format_to_webgpu_name(s.format))
    }

    pub fn surface_presents(&self) -> u64 {
        self.surface_presents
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

    fn tex_bytes(t: &NativeTex) -> u64 {
        (t.width as u64)
            .saturating_mul(t.height as u64)
            .saturating_mul(bytes_per_pixel(t.format) as u64)
            .saturating_mul(t.samples.max(1) as u64)
            .saturating_mul(t.array_layer_count.max(1) as u64)
    }

    pub fn pool_memory_bytes(&self) -> u64 {
        self.pool_textures.values().map(Self::tex_bytes).sum()
    }

    pub fn last_exec_breakdown(&self) -> FrameExecBreakdown {
        self.last_exec_breakdown
    }

    pub fn gpu_resource_counts(&self) -> GpuResourceCounts {
        GpuResourceCounts {
            meshes: self.meshes.values().count() as u32,
            textures: (self.textures.len() + self.dynamic_textures.len()) as u32,
            materials: self.materials.values().count() as u32,
            pool_textures: self.pool_textures.len() as u32,
            frame_bg_cache_len: self.frame_bg_cache.len() as u32,
            #[cfg(feature = "vello-gpu")]
            vello_ui_raster_count: self.vello_ui_raster_count,
            #[cfg(not(feature = "vello-gpu"))]
            vello_ui_raster_count: 0,
        }
    }

    pub fn gpu_memory_bytes(&self) -> u64 {
        let mesh_bytes: u64 = self
            .meshes
            .values()
            .map(|m| m.vb.size() + m.ib.as_ref().map_or(0, |b| b.size()))
            .sum();
        let tex_bytes: u64 = self.textures.values().map(Self::tex_bytes).sum();
        let dyn_tex_bytes: u64 = self.dynamic_textures.values().map(Self::tex_bytes).sum();
        let buf_bytes: u64 = self.buffers.values().map(|b| b.size()).sum();
        let mat_bytes: u64 = self.materials.values().map(|m| m.uniform_size).sum();
        let accel_stats = self.scene_accel.stats();
        let accel_bytes = accel_stats.instance_buffer_bytes + accel_stats.triangle_buffer_bytes;
        mesh_bytes
            + tex_bytes
            + dyn_tex_bytes
            + buf_bytes
            + mat_bytes
            + accel_bytes
            + self.pool_memory_bytes()
    }

    /// Drops all cached transient render-target pool textures, idle parsed WGSL shader
    /// modules (rebuilt lazily on future PSO misses), and unused CPU ray-tracing tables,
    /// returning the pool texture bytes freed.
    pub fn trim_pool_textures(&mut self) -> u64 {
        self.poll_device_sync();
        let freed = self.pool_memory_bytes();
        for tex in self.pool_textures.values() {
            tex.texture.destroy();
        }
        self.pool_textures.clear();
        self.frame_uploads.clear_and_destroy();
        #[cfg(feature = "vello-gpu")]
        self.ui_backdrop_blur.clear_and_destroy();
        for shader in self.shaders.values_mut() {
            shader.module = None;
            shader.fragment_module = None;
        }
        self.mipgen_shader = None;
        #[cfg(not(target_arch = "wasm32"))]
        if !self.scene_accel_ever_used && self.scene_accel.stats().blas_count == 0 {
            for mesh in self.meshes.values_mut() {
                mesh.rt_indices = None;
                mesh.rt_face_normals = None;
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref mut pc) = self.pipeline_cache {
            pc.flush_to_disk(false);
        }
        self.poll_device_sync();
        self.pending_destroy_bytes = 0;
        self.pending_purge_bytes = 0;
        purge_native_allocator();
        freed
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
            eprintln!("[kernel-wgpu] recovered device lost ({reason:?}): {message}");
        });
        device.on_uncaptured_error(std::sync::Arc::new(|err| {
            eprintln!("[kernel-wgpu] uncaptured wgpu error (recovered): {err}");
        }));

        self.meshes.clear();
        self.scene_accel.clear();
        self.scene_accel_requested_this_frame = false;
        self.scene_accel_ever_used = false;
        self.textures.clear();
        self.dynamic_textures.clear();
        self.buffers.clear();
        self.samplers.clear();
        self.shaders.clear();
        self.materials.clear();
        self.pool_textures.clear();
        self.pso_by_key.clear();
        self.pso_by_key_msaa.clear();
        self.pso_by_key_fmt.clear();
        self.pso_by_slot.clear();
        self.pso_by_slot_overflow.clear();
        self.pso_by_slot_msaa.clear();
        self.pso_by_slot_msaa_overflow.clear();
        self.frame_binding_sets.clear();
        self.frame_bg_cache.clear();
        self.frame_bg_index.clear();
        self.frame_uniform_buffer = None;
        self.frame_uniform_capacity = 0;
        self.frame_uploads.clear_and_destroy();
        self.observed_opaque_pass = None;
        self.observed_transparent_pass = None;
        self.last_prewarmed_resource_gen = 0;
        self.last_prewarmed_object_count = 0;
        self.mipgen_shader = None;
        self.mipgen_sampler = None;
        self.mipgen_pipelines.clear();
        self.pending_readbacks.clear();
        self.pending_staging_bytes = 0;
        self.pending_destroy_bytes = 0;
        #[cfg(not(target_arch = "wasm32"))]
        self.in_flight_submissions.clear();
        #[cfg(feature = "vello-gpu")]
        {
            self.vello_gpu_host = None;
            self.ui_backdrop_blur.clear_and_destroy();
            if let Some(old) = self.pending_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            if let Some(old) = self.retained_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            self.retained_vello_ui_rasterized = false;
            self.retained_vello_ui_had_live_backdrop = false;
        }

        self.scene_4bgl = Self::init_scene_4bgl(self.adapter.as_ref(), &device, &queue);
        #[cfg(not(target_arch = "wasm32"))]
        {
            if let Some(mut old_pc) = self.pipeline_cache.take() {
                old_pc.flush_to_disk(false);
            }
            self.pipeline_cache = self
                .adapter
                .as_ref()
                .and_then(|adp| crate::pipeline_cache::PersistentPipelineCache::load(adp, &device));
            self.spirv_cache = self
                .adapter
                .as_ref()
                .and_then(|adp| crate::spirv_cache::PersistentSpirvCache::new_for_adapter(adp, &device));
        }
        if let Some(ref mut s) = self.surface {
            if s.config.width > 0 && s.config.height > 0 {
                s.surface.configure(&device, &s.config);
            }
        }
        self.device = device;
        self.queue = queue;
        self.device_generation += 1;
        self.recovery_count += 1;
        Ok(self.device_generation)
    }

    /// Incrementally synchronizes dirty scene object transforms, lights, instance-row
    /// indirections, and dirty material UBOs into native GPU buffers.
    pub fn sync_scene_gpu_buffers(
        &mut self,
        scene: &mut RetainedRenderScene,
        instance_rows: &[u32],
    ) -> SceneSyncStats {
        let mut stats = match self.scene_4bgl.as_mut() {
            Some(s4) => s4.sync_scene_and_instances(
                &self.device,
                &mut self.frame_uploads,
                scene,
                instance_rows,
            ),
            None => SceneSyncStats {
                dirty_rows_uploaded: 0,
                dirty_range_writes: 0,
                material_uploads: 0,
            },
        };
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
        scene.materials.for_each_live_mut(|mat_id, mat| {
            if !mat.param_dirty {
                return;
            }
            if let Some(native_mat) = materials.get_mut(&mat_id) {
                let needed = ((mat.param_bytes.len() + 15) & !15).max(16) as u64;
                if needed > native_mat.uniform_size {
                    let buf = device.create_buffer(&wgpu::BufferDescriptor {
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
                        .get(&native_mat.shader_program_id)
                        .and_then(|s| s.desc.custom_material_layout.as_deref());
                    native_mat.custom_bind_group = match (scene_4bgl.as_mut(), custom_layout) {
                        (Some(s4), Some(layout_entries)) => {
                            let layout_idx = s4.get_or_create_custom_material_layout_index(
                                device,
                                layout_entries,
                            );
                            Some(s4.create_custom_material_bind_group_with_layout(
                                device,
                                layout_idx,
                                layout_entries,
                                &buf,
                                &native_mat.custom_bindings,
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
                    native_mat.uniform_buffer.destroy();
                    native_mat.uniform_buffer = buf;
                    native_mat.uniform_size = needed;
                }
                if !mat.param_bytes.is_empty() {
                    frame_uploads.push(&native_mat.uniform_buffer, 0, &mat.param_bytes);
                }
                stats.material_uploads += 1;
            }
            mat.param_dirty = false;
        });
        stats
    }

    pub fn compression_caps(&self) -> (bool, bool, bool) {
        let f = self.device.features();
        (
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_BC),
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_ETC2),
            f.contains(wgpu::Features::TEXTURE_COMPRESSION_ASTC),
        )
    }

    pub fn max_texture_array_layers(&self) -> u32 {
        self.device.limits().max_texture_array_layers
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn offscreen(&self) -> Self {
        let mut target = Self::from_device_and_queue(
            self.device.clone(),
            self.queue.clone(),
            self.adapter_name.clone(),
            self.backend_name.clone(),
        );
        target.device_generation = self.device_generation;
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

    pub fn create_texture(
        &mut self,
        tex_id: u32,
        desc: &NativeTextureDesc,
        initial_bytes: Option<&[u8]>,
    ) {
        let format = decode_format_code(desc.format_code);
        let (bw, bh) = format.block_dimensions();
        let block_bytes = format
            .block_copy_size(None)
            .unwrap_or_else(|| bytes_per_pixel(format));
        let raw_w = desc.width.max(1);
        let raw_h = desc.height.max(1);
        // WebGPU/wgpu requires block-compressed textures to have physical dimensions divisible by block size.
        let width = raw_w.div_ceil(bw) * bw;
        let height = raw_h.div_ceil(bh) * bh;
        let samples = desc.sample_count.max(1);
        let layers = desc.array_layer_count.max(1);
        let mips = desc.mip_level_count.max(1);
        let is_3d = desc.dimension.as_deref() == Some("3d");
        let sample_count = if is_3d { 1 } else { samples };
        let usage = wgpu::TextureUsages::from_bits_truncate(desc.usage)
            | wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: desc.label.as_deref().or(Some("kernel.tex")),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: layers,
            },
            mip_level_count: mips,
            sample_count,
            dimension: if is_3d {
                wgpu::TextureDimension::D3
            } else {
                wgpu::TextureDimension::D2
            },
            format,
            usage,
            view_formats: &[],
        });
        if let Some(bytes) = initial_bytes {
            if !bytes.is_empty() {
                let mut offset = 0usize;
                for mip in 0..mips {
                    let mw = (raw_w >> mip).max(1);
                    let mh = (raw_h >> mip).max(1);
                    let blocks_x = mw.div_ceil(bw);
                    let blocks_y = mh.div_ceil(bh);
                    let row_bytes = blocks_x * block_bytes;
                    let slice_bytes = (row_bytes as usize) * (blocks_y as usize);
                    if slice_bytes == 0 || offset + slice_bytes > bytes.len() {
                        break;
                    }
                    let upload_layers = if layers > 1
                        && offset + slice_bytes.saturating_mul(layers as usize) <= bytes.len()
                    {
                        layers
                    } else {
                        1
                    };
                    let total_mip_bytes = slice_bytes * (upload_layers as usize);
                    let padded_row = ((row_bytes + 255) & !255) as u64;
                    let stage_bytes = padded_row
                        .saturating_mul(blocks_y as u64)
                        .saturating_mul(upload_layers as u64);
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: &texture,
                            mip_level: mip,
                            origin: wgpu::Origin3d::ZERO,
                            aspect: wgpu::TextureAspect::All,
                        },
                        &bytes[offset..offset + total_mip_bytes],
                        wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(row_bytes),
                            rows_per_image: Some(blocks_y),
                        },
                        wgpu::Extent3d {
                            width: blocks_x * bw,
                            height: blocks_y * bh,
                            depth_or_array_layers: upload_layers,
                        },
                    );
                    self.note_staging_write(stage_bytes);
                    offset += total_mip_bytes;
                }
            }
        }
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        if initial_bytes.is_none()
            && !is_3d
            && layers == 1
            && mips == 1
            && sample_count == 1
            && format.has_depth_aspect()
            && usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT)
        {
            self.clear_depth_texture_to_one(&view, format);
        }
        let cube_view = if !is_3d && layers >= 6 && width == height {
            Some(texture.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::Cube),
                base_array_layer: 0,
                array_layer_count: Some(6),
                base_mip_level: 0,
                mip_level_count: Some(mips),
                ..Default::default()
            }))
        } else {
            None
        };
        let array_view = if !is_3d && samples == 1 {
            Some(texture.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                base_array_layer: 0,
                array_layer_count: Some(layers),
                base_mip_level: 0,
                mip_level_count: Some(mips),
                ..Default::default()
            }))
        } else {
            None
        };
        let avg_linear_rgb = initial_bytes
            .map(|b| estimate_texture_avg_linear_rgb(format, raw_w, raw_h, b))
            .unwrap_or([1.0, 1.0, 1.0]);
        if let Some(old) = self.textures.insert(
            tex_id,
            NativeTex {
                texture,
                view,
                cube_view,
                array_view,
                width,
                height,
                format,
                samples: sample_count,
                mip_level_count: mips,
                array_layer_count: layers,
                is_3d,
                avg_linear_rgb,
            },
        ) {
            let old_bytes = Self::tex_bytes(&old);
            old.texture.destroy();
            drop(old);
            self.note_destroyed_gpu_bytes(old_bytes);
        }
    }

    pub fn destroy_texture(&mut self, tex_id: u32) {
        if let Some(tex) = self.textures.remove(&tex_id) {
            let bytes = Self::tex_bytes(&tex);
            tex.texture.destroy();
            drop(tex);
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_shadow_bgs();
            }
            self.rebuild_materials_referencing_texture(tex_id);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    pub fn create_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        format_code: u8,
    ) {
        self.allocate_dynamic_texture(
            tex_id,
            width.max(1),
            height.max(1),
            decode_format_code(format_code),
            "kernel.dynamic-tex",
        );
    }

    fn clear_depth_texture_to_one(&self, view: &wgpu::TextureView, format: wgpu::TextureFormat) {
        let stencil_ops = if format.has_stencil_aspect() {
            Some(wgpu::Operations {
                load: wgpu::LoadOp::Clear(0),
                store: wgpu::StoreOp::Store,
            })
        } else {
            None
        };
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.init-depth-tex"),
            });
        {
            let _pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.clear-depth-tex"),
                color_attachments: &[],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
        }
        self.queue.submit(std::iter::once(enc.finish()));
    }

    fn allocate_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        label: &str,
    ) {
        let mut usage = wgpu::TextureUsages::TEXTURE_BINDING
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::COPY_SRC;
        if !matches!(
            format,
            wgpu::TextureFormat::Rgba32Float
                | wgpu::TextureFormat::Rg32Float
                | wgpu::TextureFormat::R32Float
        ) {
            usage |= wgpu::TextureUsages::RENDER_ATTACHMENT;
        }
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        if format.has_depth_aspect() && usage.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) {
            self.clear_depth_texture_to_one(&view, format);
        }
        if let Some(old) = self.dynamic_textures.insert(
            tex_id,
            NativeTex {
                texture,
                view,
                cube_view: None,
                array_view: None,
                width,
                height,
                format,
                samples: 1,
                mip_level_count: 1,
                array_layer_count: 1,
                is_3d: false,
                avg_linear_rgb: [1.0, 1.0, 1.0],
            },
        ) {
            let old_bytes = Self::tex_bytes(&old);
            old.texture.destroy();
            drop(old);
            self.note_destroyed_gpu_bytes(old_bytes);
        }
    }

    pub fn upload_dynamic_texture(
        &mut self,
        tex_id: u32,
        width: u32,
        height: u32,
        reallocated: bool,
        bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let width = width.max(1);
        let height = height.max(1);
        let current = self.dynamic_textures.get(&tex_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("dynamic texture {tex_id}"))
        })?;
        if reallocated || current.width != width || current.height != height {
            self.allocate_dynamic_texture(
                tex_id,
                width,
                height,
                current.format,
                "kernel.dynamic-tex",
            );
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_shadow_bgs();
            }
            self.rebuild_materials_referencing_texture(tex_id);
        }
        if !bytes.is_empty() {
            let mut stage_bytes = 0u64;
            if let Some(tex) = self.dynamic_textures.get(&tex_id) {
                let bpp = bytes_per_pixel(tex.format);
                let row_bytes = width * bpp;
                stage_bytes = (((row_bytes + 255) & !255) as u64).saturating_mul(height as u64);
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &tex.texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    bytes,
                    wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(row_bytes),
                        rows_per_image: Some(height),
                    },
                    wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                );
            }
            if stage_bytes > 0 {
                self.note_staging_write(stage_bytes);
            }
        }
        Ok(())
    }

    pub fn destroy_dynamic_texture(&mut self, tex_id: u32) {
        if let Some(tex) = self.dynamic_textures.remove(&tex_id) {
            let bytes = Self::tex_bytes(&tex);
            tex.texture.destroy();
            drop(tex);
            #[cfg(feature = "vello-gpu")]
            {
                let retire_backdrop = self.retained_vello_ui.as_ref().is_some_and(|ui| ui.tex_id == tex_id);
                for slot in [&mut self.pending_vello_ui, &mut self.retained_vello_ui] {
                    if slot.as_ref().is_some_and(|ui| ui.tex_id == tex_id) {
                        if let Some(ui) = slot.take() {
                            let _ = ui.recycle_tx.send((ui.scene, ui.resources));
                        }
                    }
                }
                if retire_backdrop {
                    self.retained_vello_ui_rasterized = false;
                    self.retained_vello_ui_had_live_backdrop = false;
                    if let Some(host) = self.vello_gpu_host.as_mut() {
                        if let Some(old) = host.backdrop.take() {
                            old.destroy();
                        }
                        host.backdrop_view = None;
                        host.backdrop_is_empty = false;
                    }
                }
            }
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_shadow_bgs();
            }
            self.rebuild_materials_referencing_texture(tex_id);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    pub fn create_buffer(
        &mut self,
        buf_id: u32,
        desc: &NativeBufferDesc,
        initial_bytes: Option<&[u8]>,
    ) {
        let size = ((desc.size as usize + 3) & !3).max(4) as u64;
        let usage = wgpu::BufferUsages::from_bits_truncate(desc.usage) | wgpu::BufferUsages::COPY_DST;
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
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
    }

    pub fn write_buffer(
        &mut self,
        buf_id: u32,
        offset: u64,
        bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let buf = self
            .buffers
            .get(&buf_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("buffer {buf_id}")))?;
        if !bytes.is_empty() {
            self.queue.write_buffer(buf, offset, &align4_bytes(bytes));
        }
        Ok(())
    }

    pub fn destroy_buffer(&mut self, buf_id: u32) {
        if let Some(buf) = self.buffers.remove(&buf_id) {
            let bytes = buf.size();
            buf.destroy();
            drop(buf);
            self.invalidate_frame_bg_cache();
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
        let sampler = self.device.create_sampler(&wgpu::SamplerDescriptor {
            label: desc.label.as_deref().or(Some("kernel.sampler")),
            address_mode_u: parse_address_mode(desc.address_mode_u.as_deref()),
            address_mode_v: parse_address_mode(desc.address_mode_v.as_deref()),
            address_mode_w: parse_address_mode(desc.address_mode_w.as_deref()),
            mag_filter,
            min_filter,
            mipmap_filter,
            compare: parse_compare_function(desc.compare.as_deref()),
            anisotropy_clamp,
            ..Default::default()
        });
        self.samplers.insert(sampler_id, sampler);
    }

    pub fn destroy_sampler(&mut self, sampler_id: u32) {
        if self.samplers.remove(&sampler_id).is_some() {
            self.invalidate_frame_bg_cache();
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
        if desc.layout_family_id == LAYOUT_FAMILY_SCENE_4BGL as u32
            && desc.compute_entry_point.is_none()
        {
            let vs_ep = desc.vertex_entry_point.as_deref().unwrap_or("vs_main");
            let fs_ep = desc.fragment_entry_point.as_deref().or_else(|| {
                if desc.code.contains("@fragment") {
                    Some("fs_main")
                } else {
                    None
                }
            });
            if let Some(ref mut spv_cache) = self.spirv_cache {
                match spv_cache.get_or_compile(&desc.code, vs_ep, fs_ep) {
                    Ok(Some(pair)) => {
                        let vs_label = format!("{module_label}.vs");
                        let vs_entry = [wgpu::PassthroughShaderEntryPoint {
                            name: std::borrow::Cow::Borrowed(vs_ep),
                            workgroup_size: (0, 0, 0),
                        }];
                        // SAFETY: SPIR-V words were produced by Naga after full WGSL validation
                        // and verified by FSPV magic + key hash + FNV-1a checksum before load.
                        let vs_module = unsafe {
                            self.device.create_shader_module_passthrough(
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
                                    self.device.create_shader_module_passthrough(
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

        #[cfg(not(target_arch = "wasm32"))]
        let module = if validate_wgsl {
            let val_scope = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
            let module = apple_autoreleasepool(|| {
                self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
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
                self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some(module_label),
                    source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
                })
            })
        };
        #[cfg(target_arch = "wasm32")]
        let module = {
            let _ = (raw_label, validate_wgsl);
            self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some(module_label),
                source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
            })
        };
        Ok((module, None))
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
    fn harvest_wgsl_if_enabled(raw_label: &str, desc: &NativeShaderProgramDesc) {
    let dir = WGSL_HARVEST_DIR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(dir) = dir.as_ref() else {
        return;
    };
    if desc.layout_family_id != LAYOUT_FAMILY_SCENE_4BGL as u32
        || desc.compute_entry_point.is_some()
    {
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
        self.shaders.insert(
            shader_id,
            NativeShader {
                module: Some(module),
                fragment_module,
                last_module_use_frame: self.executed_frame_count,
                has_compiled_pso: false,
                desc,
                fullscreen_pipeline: None,
                fullscreen_pipeline_msaa: None,
                compute_pipeline: None,
            },
        );
        self.pso_prewarm_resource_gen = self.pso_prewarm_resource_gen.wrapping_add(1);
        Ok(())
    }

    pub(super) fn ensure_shader_module(&mut self, shader_id: u32) -> bool {
        let (needs_rebuild, raw_label, desc_clone) = {
            let Some(shader) = self.shaders.get_mut(&shader_id) else {
                return false;
            };
            shader.last_module_use_frame = self.executed_frame_count;
            if shader.module.is_some() {
                return true;
            }
            let raw_label = shader
                .desc
                .label
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("kernel.shader.{shader_id}"));
            (true, raw_label, shader.desc.clone())
        };
        if !needs_rebuild {
            return true;
        }
        let module_label = crate::shader_label::sanitize_shader_module_label(&raw_label);
        let Ok((module, fragment_module)) =
            self.create_shader_modules_for_desc(&raw_label, module_label.as_ref(), &desc_clone, false)
        else {
            return false;
        };
        if let Some(shader) = self.shaders.get_mut(&shader_id) {
            shader.module = Some(module);
            shader.fragment_module = fragment_module;
        }
        true
    }

    /// Reclaims `wgpu::ShaderModule` (and its retained `naga::Module` + validator IR) for
    /// shaders that have already compiled at least one PSO and have been idle for
    /// `POST_PSO_IDLE_SHADER_MODULE_FRAMES` frames (~1s). Shaders registered for off-frustum
    /// materials whose first PSO has not yet been built stay hot until `trim_pool_textures` to
    /// avoid mid-pan WGSL recompilation stalls.
    fn reclaim_idle_shader_modules(&mut self) {
        const POST_PSO_IDLE_SHADER_MODULE_FRAMES: u64 = 60;
        let now = self.executed_frame_count;
        let mut reclaimed = 0usize;
        for shader in self.shaders.values_mut() {
            if shader.has_compiled_pso
                && shader.module.is_some()
                && now.saturating_sub(shader.last_module_use_frame)
                    >= POST_PSO_IDLE_SHADER_MODULE_FRAMES
            {
                shader.module = None;
                shader.fragment_module = None;
                reclaimed += 1;
            }
        }
        // Amortized OS heap release after reclaiming a batch of Naga IR modules (~1-2 MiB of
        // small allocations per shader) so macOS/iOS/Android reclaimable pages drop promptly.
        if reclaimed >= 8 {
            self.pending_purge_bytes = 0;
            purge_native_allocator();
        }
    }

    pub fn destroy_shader_program(&mut self, shader_id: u32) {
        self.shaders.remove(&shader_id);
        self.pso_by_key
            .retain(|key, _| ((key[1] >> 8) & 0x00FF_FFFF) != shader_id);
        self.pso_by_key_msaa
            .retain(|key, _| ((key[1] >> 8) & 0x00FF_FFFF) != shader_id);
        self.pso_by_key_fmt
            .retain(|(key, _, _), _| ((key[1] >> 8) & 0x00FF_FFFF) != shader_id);
        self.pso_by_slot.clear();
        self.pso_by_slot_overflow.clear();
        self.pso_by_slot_msaa.clear();
        self.pso_by_slot_msaa_overflow.clear();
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
        let uniform_buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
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
            .get(&desc.shader_program_id)
            .and_then(|s| s.desc.custom_material_layout.clone());
        let custom_bind_group = match (self.scene_4bgl.as_mut(), custom_layout.as_deref()) {
            (Some(s4), Some(layout_entries)) => {
                let layout_idx =
                    s4.get_or_create_custom_material_layout_index(&self.device, layout_entries);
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
                    &desc.custom_bindings,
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
        self.materials.insert(
            mat_id,
            NativeMaterial {
                shader_program_id: desc.shader_program_id,
                uniform_buffer,
                uniform_size: size,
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
            },
        );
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
        if affected.is_empty() || self.scene_4bgl.is_none() {
            return;
        }
        for mat_id in affected {
            let (shader_program_id, custom_layout) = match self.materials.get(&mat_id) {
                Some(mat) => (
                    mat.shader_program_id,
                    self.shaders
                        .get(&mat.shader_program_id)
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
                    Some(s4.create_custom_material_bind_group_with_layout(
                        &self.device,
                        layout_idx,
                        layout_entries,
                        &mat.uniform_buffer,
                        &mat.custom_bindings,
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
            }
        }
    }

    pub fn update_material_params(
        &mut self,
        mat_id: u32,
        param_bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let mat = self
            .materials
            .get(&mat_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("material {mat_id}")))?;
        if !param_bytes.is_empty() {
            let aligned = align4_bytes(param_bytes);
            let write_len = aligned.len().min(mat.uniform_size as usize);
            if write_len > 0 {
                self.queue
                    .write_buffer(&mat.uniform_buffer, 0, &aligned[..write_len]);
            }
        }
        Ok(())
    }

    pub fn upload_skin_joints(
        &mut self,
        slot_offset: u32,
        joint_matrices: &[f32],
    ) -> Result<(), NativeKernelError> {
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.upload_skin_joints(&self.device, &self.queue, slot_offset, joint_matrices);
        }
        Ok(())
    }

    pub fn destroy_material(&mut self, mat_id: u32) {
        if let Some(mat) = self.materials.remove(&mat_id) {
            let bytes = mat.uniform_size;
            mat.uniform_buffer.destroy();
            drop(mat);
            self.note_destroyed_gpu_bytes(bytes);
        }
    }

    fn create_frame_bind_group(
        &self,
        layout: &wgpu::BindGroupLayout,
        set_id: u32,
    ) -> Option<wgpu::BindGroup> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?;
        if entries_spec.is_empty() {
            return None;
        }
        // Build owned subresource views first so they outlive the `BindGroupEntry` borrows.
        let mut owned_views: Vec<(usize, wgpu::TextureView)> = Vec::new();
        for (idx, e) in entries_spec.iter().enumerate() {
            if matches!(e.kind, BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE) {
                if let Some(tex) = self.resolve_tex(e.handle) {
                    if let Some(view) = decode_binding_subresource_view(tex, e.offset) {
                        owned_views.push((idx, view));
                    }
                }
            }
        }
        let mut entries: Vec<wgpu::BindGroupEntry<'_>> = Vec::with_capacity(entries_spec.len());
        for (idx, e) in entries_spec.iter().enumerate() {
            match e.kind {
                BINDING_KIND_DYNAMIC_TEXTURE => {
                    if let Some(tex) = self.dynamic_textures.get(&e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(&tex.view),
                        });
                    }
                }
                BINDING_KIND_TEXTURE | BINDING_KIND_TEMP_TEXTURE => {
                    if let Some((_, sub_view)) = owned_views.iter().find(|(i, _)| *i == idx) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(sub_view),
                        });
                    } else if let Some(tex) = self.resolve_tex(e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::TextureView(&tex.view),
                        });
                    }
                }
                BINDING_KIND_BUFFER => {
                    if let Some(buf) = self.buffers.get(&e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: e.offset as u64,
                                size: None,
                            }),
                        });
                    }
                }
                BINDING_KIND_SAMPLER => {
                    if let Some(sampler) = self.samplers.get(&e.handle) {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Sampler(sampler),
                        });
                    }
                }
                BINDING_KIND_UNIFORM_SLICE => {
                    if let Some(ref buf) = self.frame_uniform_buffer {
                        let size = NonZeroU64::new(e.offset as u64);
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: e.handle as u64,
                                size,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_TLAS => {
                    if let Some(tlas) = self.scene_accel.tlas() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::AccelerationStructure(tlas),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_RT_INSTANCES => {
                    if let Some(buf) = self.scene_accel.instance_buffer() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                BINDING_KIND_SCENE_RT_TRIANGLES => {
                    if let Some(buf) = self.scene_accel.triangle_buffer() {
                        entries.push(wgpu::BindGroupEntry {
                            binding: e.slot,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: buf,
                                offset: 0,
                                size: None,
                            }),
                        });
                    }
                }
                _ => {}
            }
        }
        if entries.is_empty() {
            return None;
        }
        Some(self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.frame-bg"),
            layout,
            entries: &entries,
        }))
    }

    /// Returns the persistent cache slot for `(owner_tag, group_slot, set_id)`, creating
    /// a `wgpu::BindGroup` only on miss so steady-state frames do zero GPU bind-group creation.
    fn get_or_create_frame_bg_slot(
        &mut self,
        owner_tag: u64,
        group_slot: u32,
        layout: &wgpu::BindGroupLayout,
        set_id: u32,
    ) -> Option<usize> {
        if set_id == 0 {
            return None;
        }
        let entries_spec = self.frame_binding_sets.get(&set_id)?;
        if entries_spec.is_empty() {
            return None;
        }
        let key = FrameBgKey {
            owner_tag,
            group_slot,
            entries: entries_spec.clone(),
        };
        if let Some(&idx) = self.frame_bg_index.get(&key) {
            return Some(idx);
        }
        let bg = self.create_frame_bind_group(layout, set_id)?;
        let idx = self.frame_bg_cache.len();
        self.frame_bg_cache.push(bg);
        self.frame_bg_index.insert(key, idx);
        Some(idx)
    }

    /// Ensures all cached BindGroups referenced inside a render pass exist in `self` before
    /// `begin_render_pass` borrows `self` immutably. Steady-state frames do zero allocations.
    fn prepare_render_pass_bind_groups(
        &mut self,
        phys_cmds: &[u32],
        pass_start: usize,
        pass_sample_count: u32,
        pass_color_formats: &[wgpu::TextureFormat],
    ) {
        self.pass_fullscreen_bgs.clear();
        self.pass_shadow_bgs.clear();
        self.pass_custom_bgs.clear();

        let mut scan = pass_start;
        let mut scan_pso_cmd: Option<[u32; 5]> = None;
        let mut scan_pso_is_4bgl = false;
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
                scan_pso_is_4bgl = self
                    .resolve_pso_for_pass(
                        w0,
                        w1,
                        w2,
                        w3,
                        slot_id,
                        pass_sample_count,
                        pass_color_formats,
                    )
                    .map(|entry| entry.is_4bgl)
                    .unwrap_or(false);
            } else if sop == PHYS_SET_BIND_GROUP && slen >= 3 {
                let slot = phys_cmds[scan + 1];
                let set_id = phys_cmds[scan + 2];
                if scan_pso_cmd.is_none() || scan_pso_is_4bgl {
                    if slot == BGL_SLOT_VIEW && set_id != 0 {
                        let (shadow_spec, env_handle, backdrop_handle) = self
                            .frame_binding_sets
                            .get(&set_id)
                            .map(|entries| {
                                let mut sh = None;
                                let mut env = None;
                                let mut backdrop = None;
                                for e in entries {
                                    if matches!(
                                        e.kind,
                                        BINDING_KIND_TEXTURE
                                            | BINDING_KIND_DYNAMIC_TEXTURE
                                            | BINDING_KIND_TEMP_TEXTURE
                                    ) {
                                        if e.slot == 0 {
                                            sh = Some((e.handle, e.offset));
                                        } else if e.slot == 1 {
                                            env = Some(e.handle);
                                        } else if e.slot == 2 {
                                            backdrop = Some(e.handle);
                                        }
                                    }
                                }
                                (sh, env, backdrop)
                            })
                            .unwrap_or((None, None, None));
                        if shadow_spec.is_some()
                            || env_handle.is_some()
                            || backdrop_handle.is_some()
                        {
                            let bg_idx = if let Some(ref mut s4) = self.scene_4bgl {
                                let sh_tex = shadow_spec.and_then(|(sh, _)| {
                                    if (sh & TEMP_TEXTURE_TAG_BIT) != 0 {
                                        self.pool_textures.get(&(sh & !TEMP_TEXTURE_TAG_BIT))
                                    } else {
                                        self.textures
                                            .get(&sh)
                                            .or_else(|| self.dynamic_textures.get(&sh))
                                    }
                                });
                                let owned_sh_sub = shadow_spec.and_then(|(_, packed)| {
                                    sh_tex.and_then(|t| decode_binding_subresource_view(t, packed))
                                });
                                let sh_view = owned_sh_sub.as_ref().or_else(|| sh_tex.map(|t| &t.view));
                                let env_view = env_handle.and_then(|eh| {
                                    self.textures.get(&eh).and_then(|t| t.cube_view.as_ref())
                                });
                                let backdrop_view = backdrop_handle.and_then(|bh| {
                                    if (bh & TEMP_TEXTURE_TAG_BIT) != 0 {
                                        self.pool_textures
                                            .get(&(bh & !TEMP_TEXTURE_TAG_BIT))
                                            .map(|t| &t.view)
                                    } else {
                                        self.textures
                                            .get(&bh)
                                            .or_else(|| self.dynamic_textures.get(&bh))
                                            .map(|t| &t.view)
                                    }
                                });
                                let sh_key = shadow_spec
                                    .map(|(h, packed)| h ^ packed.rotate_left(13))
                                    .unwrap_or(0);
                                if sh_view.is_some()
                                    || env_view.is_some()
                                    || backdrop_view.is_some()
                                {
                                    Some(s4.get_or_create_scene_bg_index(
                                        &self.device,
                                        sh_key,
                                        sh_view,
                                        env_handle.unwrap_or(0),
                                        env_view,
                                        backdrop_handle.unwrap_or(0),
                                        backdrop_view,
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
                } else if set_id != 0 {
                    if let Some([w0, w1, w2, w3, pso_slot]) = scan_pso_cmd {
                        if let Some(layout) = self
                            .resolve_pso_for_pass(
                                w0,
                                w1,
                                w2,
                                w3,
                                pso_slot,
                                pass_sample_count,
                                pass_color_formats,
                            )
                            .map(|entry| entry.pipeline.get_bind_group_layout(slot))
                        {
                            let msaa_bit = u64::from(pass_sample_count > 1) << 40;
                            let owner_tag = (1u64 << 32) | msaa_bit | (pso_slot as u64);
                            if let Some(idx) =
                                self.get_or_create_frame_bg_slot(owner_tag, slot, &layout, set_id)
                            {
                                self.pass_custom_bgs.push((scan, slot, idx));
                            }
                        }
                    }
                }
            } else if sop == PHYS_DRAW_FULLSCREEN && slen >= 3 {
                scan_pso_cmd = None;
                scan_pso_is_4bgl = false;
                let shader_id = phys_cmds[scan + 1];
                let binding_set_id = phys_cmds[scan + 2];
                if binding_set_id != 0 {
                    if let Some(layout) = self
                        .shaders
                        .get(&shader_id)
                        .and_then(|s| {
                            if pass_sample_count > 1 {
                                s.fullscreen_pipeline_msaa.as_ref()
                            } else {
                                s.fullscreen_pipeline.as_ref()
                            }
                        })
                        .map(|pso| pso.get_bind_group_layout(0))
                    {
                        let msaa_bit = u64::from(pass_sample_count > 1) << 40;
                        let owner_tag = (2u64 << 32) | msaa_bit | (shader_id as u64);
                        if let Some(idx) = self.get_or_create_frame_bg_slot(
                            owner_tag,
                            0,
                            &layout,
                            binding_set_id,
                        ) {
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
                    if let Some(layout) = self
                        .shaders
                        .get(&shader_id)
                        .and_then(|s| s.compute_pipeline.as_ref())
                        .map(|pso| pso.get_bind_group_layout(0))
                    {
                        let owner_tag = (3u64 << 32) | (shader_id as u64);
                        if let Some(idx) = self.get_or_create_frame_bg_slot(
                            owner_tag,
                            0,
                            &layout,
                            binding_set_id,
                        ) {
                            self.pass_compute_bgs.push((scan, idx));
                        }
                    }
                }
            }
            scan += slen;
        }
    }

    /// Pre-warms every pipeline referenced inside a physical command stream so the
    /// render/compute pass recording borrows `self` immutably with zero borrow conflicts.
    fn prewarm_stream_pipelines(&mut self, phys_cmds: &[u32]) -> Result<(), NativeKernelError> {
        let mut cursor = 0usize;
        let mut active_sample_count: u32 = 1;
        let mut active_color_formats: Vec<wgpu::TextureFormat> = Vec::new();
        let mut pool_samples: HashMap<u32, u32> = HashMap::new();
        let mut pool_formats: HashMap<u32, wgpu::TextureFormat> = HashMap::new();
        while cursor < phys_cmds.len() {
            let hdr = phys_cmds[cursor];
            let opcode = (hdr & 0xFFFF) as u16;
            let word_len = (hdr >> 16) as usize;
            if word_len == 0 || cursor + word_len > phys_cmds.len() {
                return Err(NativeKernelError::MalformedPhysicalStream(
                    "invalid word length during pipeline prewarm".to_owned(),
                ));
            }
            match opcode {
                PHYS_ENSURE_POOL_TEX if word_len >= 3 => {
                    let slot_id = phys_cmds[cursor + 1];
                    let fsd = phys_cmds[cursor + 2];
                    let format = decode_format_code((fsd & 0xFF) as u8);
                    let samples = ((fsd >> 8) & 0xFF).max(1);
                    pool_samples.insert(slot_id, samples);
                    pool_formats.insert(slot_id, format);
                }
                PHYS_BEGIN_RENDER_PASS if word_len >= 3 => {
                    let color_count = (phys_cmds[cursor + 2] & 0xFF) as usize;
                    let has_depth = ((phys_cmds[cursor + 2] >> 8) & 1) != 0;
                    let probe_handle = if color_count > 0 && cursor + 3 < phys_cmds.len() {
                        Some(phys_cmds[cursor + 3])
                    } else if has_depth && cursor + 3 + color_count * 8 < phys_cmds.len() {
                        Some(phys_cmds[cursor + 3 + color_count * 8])
                    } else {
                        None
                    };
                    let samples = probe_handle
                        .and_then(|h| {
                            if h == SURFACE_SWAPCHAIN_HANDLE {
                                Some(1)
                            } else if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                                let slot = h & !TEMP_TEXTURE_TAG_BIT;
                                pool_samples
                                    .get(&slot)
                                    .copied()
                                    .or_else(|| self.pool_textures.get(&slot).map(|t| t.samples))
                            } else {
                                self.resolve_tex(h).map(|t| t.samples)
                            }
                        })
                        .unwrap_or(1);
                    active_sample_count = if samples > 1 { 4 } else { 1 };
                    active_color_formats.clear();
                    let mut all_resolved = color_count > 0;
                    for c in 0..color_count {
                        let base = cursor + 3 + c * 8;
                        if base >= phys_cmds.len() {
                            all_resolved = false;
                            break;
                        }
                        let h = phys_cmds[base];
                        let fmt = if h == SURFACE_SWAPCHAIN_HANDLE {
                            Some(
                                self.surface
                                    .as_ref()
                                    .map(|s| s.format)
                                    .unwrap_or(wgpu::TextureFormat::Rgba8Unorm),
                            )
                        } else if (h & TEMP_TEXTURE_TAG_BIT) != 0 {
                            let slot = h & !TEMP_TEXTURE_TAG_BIT;
                            pool_formats
                                .get(&slot)
                                .copied()
                                .or_else(|| self.pool_textures.get(&slot).map(|t| t.format))
                        } else {
                            self.resolve_tex(h).map(|t| t.format)
                        };
                        if let Some(f) = fmt {
                            active_color_formats.push(f);
                        } else {
                            all_resolved = false;
                        }
                    }
                    if !all_resolved {
                        active_color_formats.clear();
                    }
                }
                PHYS_END_RENDER_PASS => {
                    active_sample_count = 1;
                    active_color_formats.clear();
                }
                PHYS_SET_PSO if word_len >= 6 => {
                    if !active_color_formats.is_empty() {
                        let pass_tag = (phys_cmds[cursor + 1] & 0xFF) as u8;
                        let pass_att_id = ((phys_cmds[cursor + 1] >> 8) & 0xFFFF) as u16;
                        let target_samples = if active_sample_count > 1 { 4 } else { 1 };
                        let slot_opt = match pass_tag {
                            PASS_TAG_FORWARD_OPAQUE => Some(&mut self.observed_opaque_pass),
                            PASS_TAG_FORWARD_TRANSPARENT => {
                                Some(&mut self.observed_transparent_pass)
                            }
                            _ => None,
                        };
                        if let Some(slot) = slot_opt {
                            let changed = match slot.as_ref() {
                                Some((id, s, fmts)) => {
                                    *id != pass_att_id
                                        || *s != target_samples
                                        || fmts.as_slice() != active_color_formats.as_slice()
                                }
                                None => true,
                            };
                            if changed {
                                *slot =
                                    Some((pass_att_id, target_samples, active_color_formats.clone()));
                                self.last_prewarmed_resource_gen = 0;
                            }
                        }
                    }
                    self.ensure_render_pipeline(
                        phys_cmds[cursor + 1],
                        phys_cmds[cursor + 2],
                        phys_cmds[cursor + 3],
                        phys_cmds[cursor + 4],
                        phys_cmds[cursor + 5],
                        active_sample_count,
                        &active_color_formats,
                    );
                }
                PHYS_DRAW_FULLSCREEN if word_len >= 3 => {
                    self.ensure_fullscreen_pipeline(phys_cmds[cursor + 1], active_sample_count);
                }
                PHYS_DISPATCH | PHYS_DISPATCH_INDIRECT if word_len >= 3 => {
                    self.ensure_compute_pipeline(phys_cmds[cursor + 1]);
                }
                _ => {}
            }
            cursor += word_len;
        }
        Ok(())
    }

    /// Executes one resolved physical command stream and submits a single `wgpu::CommandBuffer`.
    /// When the stream targets `SURFACE_SWAPCHAIN_HANDLE`, acquires and presents the attached
    /// native `wgpu::Surface` directly on this render thread.
    pub fn execute_physical_stream(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
    ) -> Result<u32, NativeKernelError> {
        self.execute_physical_stream_with_target(phys_cmds, uniform_data, None)
    }

    pub fn execute_physical_stream_with_target(
        &mut self,
        phys_cmds: &[u32],
        uniform_data: &[u8],
        external_swapchain_view: Option<&wgpu::TextureView>,
    ) -> Result<u32, NativeKernelError> {
        #[cfg(not(target_arch = "wasm32"))]
        let t_frame_start = std::time::Instant::now();
        #[cfg(feature = "vello-gpu")]
        {
            self.frame_vello_ui_ns = 0;
        }
        let mut draw_count = 0u32;
        self.upload_frame_uniforms_ring(uniform_data);
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.upload_frame_uniforms(&self.device, &mut self.frame_uploads, uniform_data);
        }

        self.frame_binding_sets.clear();
        if self.frame_bg_cache.len() >= 4096 {
            self.invalidate_frame_bg_cache();
        }
        self.prewarm_stream_pipelines(phys_cmds)?;

        let mut swapchain_unavailable = false;
        let swapchain_frame: Option<(wgpu::SurfaceTexture, wgpu::TextureView)> =
            if stream_uses_swapchain(phys_cmds) && external_swapchain_view.is_none() {
                let s = match self.surface.as_ref() {
                    Some(s) => Some(s),
                    None if self.surface_suspended => {
                        // Surface is detached during OS background/suspend; skip presentation
                        // cleanly while still running any persistent offscreen/shadow/mipgen work.
                        swapchain_unavailable = true;
                        None
                    }
                    None => {
                        return Err(NativeKernelError::SurfaceError(
                            "command stream targets SURFACE_SWAPCHAIN_HANDLE but no surface is attached"
                                .to_owned(),
                        ));
                    }
                };
                if let Some(s) = s {
                    if s.config.width == 0 || s.config.height == 0 {
                        // Window is minimized; skip presentation while preserving persistent work.
                        swapchain_unavailable = true;
                        None
                    } else {
                        let acquired = match s.surface.get_current_texture() {
                            wgpu::CurrentSurfaceTexture::Success(f) => Some(f),
                            wgpu::CurrentSurfaceTexture::Suboptimal(f) => Some(f),
                            wgpu::CurrentSurfaceTexture::Timeout
                            | wgpu::CurrentSurfaceTexture::Occluded => {
                                swapchain_unavailable = true;
                                None
                            }
                            wgpu::CurrentSurfaceTexture::Lost
                            | wgpu::CurrentSurfaceTexture::Outdated => {
                                self.poll_device_sync();
                                if Self::configure_surface_checked(
                                    &self.device,
                                    &s.surface,
                                    &s.config,
                                )
                                .is_err()
                                {
                                    // Mobile OS destroyed the surface in flight before detach completed;
                                    // suspend presentation cleanly until the host re-attaches on resume.
                                    self.surface_suspended = true;
                                    swapchain_unavailable = true;
                                    None
                                } else {
                                    match s.surface.get_current_texture() {
                                        wgpu::CurrentSurfaceTexture::Success(f)
                                        | wgpu::CurrentSurfaceTexture::Suboptimal(f) => Some(f),
                                        wgpu::CurrentSurfaceTexture::Timeout
                                        | wgpu::CurrentSurfaceTexture::Occluded => {
                                            swapchain_unavailable = true;
                                            None
                                        }
                                        wgpu::CurrentSurfaceTexture::Lost
                                        | wgpu::CurrentSurfaceTexture::Outdated => {
                                            // Mobile OS destroyed the surface in flight before detach completed;
                                            // suspend presentation cleanly until the host re-attaches on resume.
                                            self.surface_suspended = true;
                                            swapchain_unavailable = true;
                                            None
                                        }
                                        other => {
                                            return Err(NativeKernelError::SurfaceError(format!(
                                                "swapchain re-acquire failed: {other:?}"
                                            )));
                                        }
                                    }
                                }
                            }
                            other => {
                                return Err(NativeKernelError::SurfaceError(format!(
                                    "swapchain acquire failed: {other:?}"
                                )));
                            }
                        };
                        acquired.map(|frame| {
                            let view = frame
                                .texture
                                .create_view(&wgpu::TextureViewDescriptor::default());
                            (frame, view)
                        })
                    }
                } else {
                    None
                }
            } else {
                None
            };
        if swapchain_unavailable && !stream_has_persistent_side_effects(phys_cmds) {
            self.frame_uploads.flush_via_queue(&self.queue);
            return Ok(0);
        }
        let swapchain_view = external_swapchain_view
            .or_else(|| swapchain_frame.as_ref().map(|(_, v)| v));

        // Metal's MTLCommandQueue caps uncommitted command buffers (4096 in wgpu-hal),
        // and wgpu-core allocates 1-2 Metal command buffers per render/compute/copy pass
        // inside CommandEncoder::finish(). Chunking heavy load-burst frames (e.g. hundreds of
        // frame-0 mipgen passes) and draining the GPU between burst chunks keeps steady-state
        // frames at a single unblocked queue.submit() while preventing Metal IOAccelerator
        // transient memory spikes on unified-memory devices.
        const MAX_OPS_PER_ENCODER: u32 = 128;
        const MAX_MIPGEN_PASSES_PER_SUBMIT: u32 = 32;
        let flush_encoder = |device: &wgpu::Device,
                             queue: &wgpu::Queue,
                             enc: &mut wgpu::CommandEncoder,
                             ops: &mut u32| {
            apple_autoreleasepool(|| {
                let finished = std::mem::replace(
                    enc,
                    device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                        label: Some("forgeax-kernel-frame"),
                    }),
                );
                queue.submit(std::iter::once(finished.finish()));
                Self::poll_device_on(device);
            });
            *ops = 0;
        };
        let mut mipgen_passes_in_encoder = 0u32;

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("forgeax-kernel-frame"),
            });
        let mut ops_in_encoder = 0u32;
        if self.scene_accel_requested_this_frame || stream_requests_scene_accel(phys_cmds) {
            if !self.ray_query_supported() {
                self.scene_accel_requested_this_frame = false;
                self.frame_uploads.flush_via_queue(&self.queue);
                return Err(NativeKernelError::CoreError(
                    "scene acceleration structure binding requires EXPERIMENTAL_RAY_QUERY on the active GPU device"
                        .to_owned(),
                ));
            }
        }
        let upload_ring_slot =
            self.frame_uploads
                .encode_into(&self.device, &self.queue, &mut encoder);
        if self.scene_accel_requested_this_frame || stream_requests_scene_accel(phys_cmds) {
            #[cfg(not(target_arch = "wasm32"))]
            if self.scene_accel.has_pending_gpu_build() {
                self.scene_accel
                    .encode_pending_builds(&mut encoder, &self.meshes);
                ops_in_encoder = ops_in_encoder.saturating_add(4);
            }
        }
        #[cfg(feature = "vello-gpu")]
        {
            self.encode_pending_vello_ui(&mut encoder)?;
            ops_in_encoder = ops_in_encoder.saturating_add(32);
        }
        let mut cursor = 0usize;
        let mut executed_passes = 0u32;

        while cursor < phys_cmds.len() {
            let hdr = phys_cmds[cursor];
            let opcode = (hdr & 0xFFFF) as u16;
            let word_len = (hdr >> 16) as usize;
            if word_len == 0 || cursor + word_len > phys_cmds.len() {
                return Err(NativeKernelError::MalformedPhysicalStream(
                    "command word length out of bounds".to_owned(),
                ));
            }

            match opcode {
                PHYS_ENSURE_POOL_TEX => {
                    let slot_id = phys_cmds[cursor + 1];
                    let fsd = phys_cmds[cursor + 2];
                    let format = decode_format_code((fsd & 0xFF) as u8);
                    let is_3d = ((fsd >> 24) & 1) != 0;
                    let samples = if is_3d { 1 } else { ((fsd >> 8) & 0xFF).max(1) };
                    let width = phys_cmds[cursor + 3].max(1);
                    let height = phys_cmds[cursor + 4].max(1);
                    let layers = (phys_cmds[cursor + 5] & 0xFFFF).max(1);
                    let mips = ((phys_cmds[cursor + 5] >> 16) & 0xFFFF).max(1);
                    let usage = if is_3d {
                        wgpu::TextureUsages::from_bits_truncate(phys_cmds[cursor + 6])
                            | wgpu::TextureUsages::COPY_SRC
                            | wgpu::TextureUsages::TEXTURE_BINDING
                    } else {
                        wgpu::TextureUsages::from_bits_truncate(phys_cmds[cursor + 6])
                            | wgpu::TextureUsages::COPY_SRC
                            | wgpu::TextureUsages::RENDER_ATTACHMENT
                    };

                    let needs_alloc = match self.pool_textures.get(&slot_id) {
                        Some(existing) => {
                            existing.width != width
                                || existing.height != height
                                || existing.format != format
                                || existing.samples != samples
                                || existing.mip_level_count != mips
                                || existing.array_layer_count != layers
                                || existing.is_3d != is_3d
                        }
                        None => true,
                    };
                    if needs_alloc {
                        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                            label: Some("kernel-pool-tex"),
                            size: wgpu::Extent3d {
                                width,
                                height,
                                depth_or_array_layers: layers,
                            },
                            mip_level_count: mips,
                            sample_count: samples,
                            dimension: if is_3d {
                                wgpu::TextureDimension::D3
                            } else {
                                wgpu::TextureDimension::D2
                            },
                            format,
                            usage,
                            view_formats: &[],
                        });
                        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                        if let Some(old) = self.pool_textures.insert(
                            slot_id,
                            NativeTex {
                                texture,
                                view,
                                cube_view: None,
                                array_view: None,
                                width,
                                height,
                                format,
                                samples,
                                mip_level_count: mips,
                                array_layer_count: layers,
                                is_3d,
                                avg_linear_rgb: [1.0, 1.0, 1.0],
                            },
                        ) {
                            let bytes = Self::tex_bytes(&old);
                            old.texture.destroy();
                            drop(old);
                            self.note_destroyed_gpu_bytes(bytes);
                        }
                        self.invalidate_frame_bg_cache();
                        if let Some(ref mut s4) = self.scene_4bgl {
                            s4.invalidate_shadow_bgs();
                        }
                    }
                }
                PHYS_RETIRE_POOL_TEX => {
                    let slot_id = phys_cmds[cursor + 1];
                    if let Some(old) = self.pool_textures.remove(&slot_id) {
                        let bytes = Self::tex_bytes(&old);
                        old.texture.destroy();
                        drop(old);
                        self.note_destroyed_gpu_bytes(bytes);
                        self.invalidate_frame_bg_cache();
                        if let Some(ref mut s4) = self.scene_4bgl {
                            s4.invalidate_shadow_bgs();
                        }
                    }
                }
                PHYS_DEF_BINDING_SET => {
                    if word_len < 3 {
                        return Err(NativeKernelError::MalformedPhysicalStream(
                            "PHYS_DEF_BINDING_SET truncated header".to_owned(),
                        ));
                    }
                    let set_id = phys_cmds[cursor + 1];
                    let count = phys_cmds[cursor + 2] as usize;
                    if 3usize.saturating_add(count.saturating_mul(3)) > word_len {
                        return Err(NativeKernelError::MalformedPhysicalStream(
                            "PHYS_DEF_BINDING_SET count exceeds command length".to_owned(),
                        ));
                    }
                    let entries = self.frame_binding_sets.entry(set_id).or_default();
                    entries.clear();
                    entries.reserve(count);
                    for i in 0..count {
                        let b = cursor + 3 + i * 3;
                        let sk = phys_cmds[b];
                        entries.push(FrameBindingEntry {
                            slot: sk & 0xFFFF,
                            kind: sk >> 16,
                            handle: phys_cmds[b + 1],
                            offset: phys_cmds[b + 2],
                        });
                    }
                }
                PHYS_BEGIN_RENDER_PASS => {
                    let meta = phys_cmds[cursor + 2];
                    let color_count = (meta & 0xFF) as usize;
                    let has_depth = ((meta >> 8) & 1) != 0;

                    let mut color_specs: Vec<(u32, u32, u32, u32, u32, u32, [f64; 4])> =
                        Vec::with_capacity(color_count);
                    let mut owned_att_views: Vec<wgpu::TextureView> = Vec::new();
                    let mut color_view_indices: Vec<(Option<usize>, Option<usize>)> =
                        Vec::with_capacity(color_count);
                    let mut pass_targets_swapchain = false;
                    for c in 0..color_count {
                        let base = cursor + 3 + c * 8;
                        let tex_handle = phys_cmds[base];
                        let resolve_handle = phys_cmds[base + 1];
                        if tex_handle == SURFACE_SWAPCHAIN_HANDLE
                            || resolve_handle == SURFACE_SWAPCHAIN_HANDLE
                        {
                            pass_targets_swapchain = true;
                        }
                        let mip_layer = phys_cmds[base + 2];
                        let mip = mip_layer & 0xFFFF;
                        let layer = (mip_layer >> 16) & 0xFFFF;
                        let ls = phys_cmds[base + 3];
                        let load_op = ls & 0xFF;
                        let store_op = (ls >> 8) & 0xFF;
                        let clear = [
                            f32::from_bits(phys_cmds[base + 4]) as f64,
                            f32::from_bits(phys_cmds[base + 5]) as f64,
                            f32::from_bits(phys_cmds[base + 6]) as f64,
                            f32::from_bits(phys_cmds[base + 7]) as f64,
                        ];
                        let sub_idx = if tex_handle != SURFACE_SWAPCHAIN_HANDLE {
                            self.resolve_tex(tex_handle)
                                .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                                .map(|v| {
                                    let idx = owned_att_views.len();
                                    owned_att_views.push(v);
                                    idx
                                })
                        } else {
                            None
                        };
                        let res_idx = if resolve_handle != 0
                            && resolve_handle != SURFACE_SWAPCHAIN_HANDLE
                        {
                            self.resolve_tex(resolve_handle)
                                .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                                .map(|v| {
                                    let idx = owned_att_views.len();
                                    owned_att_views.push(v);
                                    idx
                                })
                        } else {
                            None
                        };
                        color_view_indices.push((sub_idx, res_idx));
                        color_specs.push((
                            tex_handle,
                            resolve_handle,
                            mip,
                            layer,
                            load_op,
                            store_op,
                            clear,
                        ));
                    }

                    let mut depth_view_idx: Option<usize> = None;
                    let depth_spec = if has_depth {
                        let base = cursor + 3 + color_count * 8;
                        let tex_handle = phys_cmds[base];
                        let mip_layer = phys_cmds[base + 1];
                        let mip = mip_layer & 0xFFFF;
                        let layer = (mip_layer >> 16) & 0xFFFF;
                        let lsr = phys_cmds[base + 2];
                        let load_op = lsr & 0xFF;
                        let store_op = (lsr >> 8) & 0xFF;
                        let read_only = ((lsr >> 16) & 1) != 0;
                        let clear_val = f32::from_bits(phys_cmds[base + 3]);
                        depth_view_idx = self
                            .resolve_tex(tex_handle)
                            .and_then(|t| create_attachment_subresource_view(t, mip, layer))
                            .map(|v| {
                                let idx = owned_att_views.len();
                                owned_att_views.push(v);
                                idx
                            });
                        Some((tex_handle, load_op, store_op, read_only, clear_val))
                    } else {
                        None
                    };

                    cursor += word_len;

                    if pass_targets_swapchain && swapchain_view.is_none() {
                        // Swapchain drawable was unavailable (Occluded/Timeout/minimized/suspended):
                        // skip only the swapchain-targeting pass while preserving persistent passes.
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "render pass inner command out of bounds".to_owned(),
                                ));
                            }
                            cursor += clen;
                            if cop == PHYS_END_RENDER_PASS {
                                break;
                            }
                        }
                        continue;
                    }
                    executed_passes += 1;

                    let pass_sample_count: u32 = {
                        let first_h = color_specs
                            .first()
                            .map(|c| c.0)
                            .or_else(|| depth_spec.map(|d| d.0));
                        let s = first_h
                            .and_then(|h| {
                                if h == SURFACE_SWAPCHAIN_HANDLE {
                                    Some(1)
                                } else {
                                    self.resolve_tex(h).map(|t| t.samples)
                                }
                            })
                            .unwrap_or(1);
                        if s > 1 { 4 } else { 1 }
                    };

                    let pass_color_formats: Vec<wgpu::TextureFormat> = {
                        let mut fmts = Vec::with_capacity(color_specs.len());
                        let mut all_resolved = !color_specs.is_empty();
                        for (tex_h, ..) in &color_specs {
                            let fmt = if *tex_h == SURFACE_SWAPCHAIN_HANDLE {
                                Some(
                                    self.surface
                                        .as_ref()
                                        .map(|s| s.format)
                                        .unwrap_or(wgpu::TextureFormat::Rgba8Unorm),
                                )
                            } else {
                                self.resolve_tex(*tex_h).map(|t| t.format)
                            };
                            if let Some(f) = fmt {
                                fmts.push(f);
                            } else {
                                all_resolved = false;
                            }
                        }
                        if all_resolved {
                            fmts
                        } else {
                            Vec::new()
                        }
                    };

                    // Populate persistent BindGroup caches before borrowing `self` immutably for the pass.
                    self.prepare_render_pass_bind_groups(
                        phys_cmds,
                        cursor,
                        pass_sample_count,
                        &pass_color_formats,
                    );

                    let color_attachments: Vec<Option<wgpu::RenderPassColorAttachment<'_>>> =
                        color_specs
                            .iter()
                            .enumerate()
                            .map(|(i, (tex_h, res_h, _mip, _layer, load_op, store_op, clear))| {
                                let (sub_idx, res_idx) = color_view_indices[i];
                                let target_view: Option<&wgpu::TextureView> =
                                    if *tex_h == SURFACE_SWAPCHAIN_HANDLE {
                                        swapchain_view
                                    } else if let Some(idx) = sub_idx {
                                        Some(&owned_att_views[idx])
                                    } else {
                                        self.resolve_tex(*tex_h).map(|pt| &pt.view)
                                    };
                                target_view.map(|view| {
                                    let resolve_target = if *res_h == SURFACE_SWAPCHAIN_HANDLE {
                                        swapchain_view
                                    } else if let Some(idx) = res_idx {
                                        Some(&owned_att_views[idx])
                                    } else {
                                        self.resolve_tex(*res_h).map(|rt| &rt.view)
                                    };
                                    wgpu::RenderPassColorAttachment {
                                        view,
                                        depth_slice: None,
                                        resolve_target,
                                        ops: wgpu::Operations {
                                            load: if *load_op == LOAD_OP_LOAD {
                                                wgpu::LoadOp::Load
                                            } else {
                                                wgpu::LoadOp::Clear(wgpu::Color {
                                                    r: clear[0],
                                                    g: clear[1],
                                                    b: clear[2],
                                                    a: clear[3],
                                                })
                                            },
                                            store: if *store_op == STORE_OP_DISCARD {
                                                wgpu::StoreOp::Discard
                                            } else {
                                                wgpu::StoreOp::Store
                                            },
                                        },
                                    }
                                })
                            })
                            .collect();

                    let depth_attachment = depth_spec.and_then(
                        |(tex_h, load_op, store_op, read_only, clear_val)| {
                            let dview = if let Some(idx) = depth_view_idx {
                                Some(&owned_att_views[idx])
                            } else {
                                self.resolve_tex(tex_h).map(|dt| &dt.view)
                            };
                            dview.map(|view| wgpu::RenderPassDepthStencilAttachment {
                                view,
                                depth_ops: if read_only {
                                    None
                                } else {
                                    Some(wgpu::Operations {
                                        load: if load_op == LOAD_OP_LOAD {
                                            wgpu::LoadOp::Load
                                        } else {
                                            wgpu::LoadOp::Clear(clear_val)
                                        },
                                        store: if store_op == STORE_OP_DISCARD {
                                            wgpu::StoreOp::Discard
                                        } else {
                                            wgpu::StoreOp::Store
                                        },
                                    })
                                },
                                stencil_ops: None,
                            })
                        },
                    );

                    {
                        let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                            label: Some("kernel-raster-pass"),
                            color_attachments: &color_attachments,
                            depth_stencil_attachment: depth_attachment,
                            timestamp_writes: None,
                            occlusion_query_set: None,
                            multiview_mask: None,
                        });

                        let mut bg_cursor = 0usize;
                        let mut shadow_bg_cursor = 0usize;
                        let mut custom_bg_cursor = 0usize;
                        let mut active_shadow_bg_idx: Option<usize> = None;
                        let mut active_pso_is_4bgl = false;
                        let mut active_pso_has_custom_mat_layout = false;
                        let mut has_active_pipeline = false;
                        let mut bound_scene_groups = false;
                        let mut bound_view_offset: Option<u32> = None;
                        let mut bound_material: Option<(u32, bool)> = None;
                        let mut current_view_offset = 0u32;
                        let mut current_material_id = 0u32;
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "render pass inner command out of bounds".to_owned(),
                                ));
                            }
                            match cop {
                                PHYS_END_RENDER_PASS => {
                                    cursor += clen;
                                    break;
                                }
                                PHYS_SET_PSO => {
                                    let w0 = phys_cmds[cursor + 1];
                                    let w1 = phys_cmds[cursor + 2];
                                    let w2 = phys_cmds[cursor + 3];
                                    let w3 = phys_cmds[cursor + 4];
                                    let slot_id = phys_cmds[cursor + 5];
                                    if let Some(entry) = self.resolve_pso_for_pass(
                                        w0,
                                        w1,
                                        w2,
                                        w3,
                                        slot_id,
                                        pass_sample_count,
                                        &pass_color_formats,
                                    ) {
                                        rpass.set_pipeline(&entry.pipeline);
                                        has_active_pipeline = true;
                                        active_pso_is_4bgl = entry.is_4bgl;
                                        active_pso_has_custom_mat_layout =
                                            entry.has_custom_mat_layout;
                                        if active_pso_is_4bgl {
                                            if let Some(ref s4) = self.scene_4bgl {
                                                if bound_view_offset != Some(current_view_offset) {
                                                    rpass.set_bind_group(
                                                        0,
                                                        &s4.view_bind_group,
                                                        &[current_view_offset],
                                                    );
                                                    bound_view_offset = Some(current_view_offset);
                                                }
                                                let wanted_mat = (
                                                    current_material_id,
                                                    active_pso_has_custom_mat_layout,
                                                );
                                                if current_material_id != 0
                                                    && bound_material != Some(wanted_mat)
                                                {
                                                    if let Some(mat) =
                                                        self.materials.get(&current_material_id)
                                                    {
                                                        let bg = if active_pso_has_custom_mat_layout
                                                        {
                                                            mat.custom_bind_group
                                                                .as_ref()
                                                                .or(mat.bind_group.as_ref())
                                                        } else {
                                                            mat.bind_group.as_ref()
                                                        };
                                                        if let Some(bg) = bg {
                                                            rpass.set_bind_group(1, bg, &[]);
                                                            bound_material = Some(wanted_mat);
                                                        }
                                                    }
                                                }
                                                if !bound_scene_groups {
                                                    let g2 = match active_shadow_bg_idx {
                                                        Some(idx) => s4.shadow_bg(idx),
                                                        None => &s4.mesh_scene_bind_group,
                                                    };
                                                    rpass.set_bind_group(2, g2, &[]);
                                                    rpass.set_bind_group(
                                                        3,
                                                        &s4.instances_bind_group,
                                                        &[],
                                                    );
                                                    bound_scene_groups = true;
                                                }
                                            }
                                        } else {
                                            bound_scene_groups = false;
                                            bound_view_offset = None;
                                            bound_material = None;
                                        }
                                    } else {
                                        has_active_pipeline = false;
                                        active_pso_is_4bgl = false;
                                        active_pso_has_custom_mat_layout = false;
                                        bound_view_offset = None;
                                        bound_material = None;
                                    }
                                }
                                PHYS_SET_BIND_GROUP => {
                                    let slot = phys_cmds[cursor + 1];
                                    let mut handled_custom = false;
                                    if !active_pso_is_4bgl {
                                        if let Some(&(pos, bg_slot, bg_idx)) =
                                            self.pass_custom_bgs.get(custom_bg_cursor)
                                        {
                                            if pos == cursor {
                                                let dyn_len = if clen >= 4 {
                                                    phys_cmds[cursor + 3] as usize
                                                } else {
                                                    0
                                                };
                                                let dyn_slice = if dyn_len > 0
                                                    && cursor + 4 + dyn_len <= phys_cmds.len()
                                                {
                                                    &phys_cmds[cursor + 4..cursor + 4 + dyn_len]
                                                } else {
                                                    &[]
                                                };
                                                rpass.set_bind_group(
                                                    bg_slot,
                                                    &self.frame_bg_cache[bg_idx],
                                                    dyn_slice,
                                                );
                                                custom_bg_cursor += 1;
                                                handled_custom = true;
                                            }
                                        }
                                    }
                                    if !handled_custom {
                                        if slot == BGL_SLOT_VIEW && clen >= 5 {
                                            current_view_offset = phys_cmds[cursor + 4];
                                            if let Some(&(pos, bg_idx)) =
                                                self.pass_shadow_bgs.get(shadow_bg_cursor)
                                            {
                                                if pos == cursor {
                                                    active_shadow_bg_idx = Some(bg_idx);
                                                    shadow_bg_cursor += 1;
                                                    bound_scene_groups = false;
                                                }
                                            } else if phys_cmds[cursor + 2] == 0
                                                && active_shadow_bg_idx.is_some()
                                            {
                                                active_shadow_bg_idx = None;
                                                bound_scene_groups = false;
                                            }
                                            if active_pso_is_4bgl {
                                                if let Some(ref s4) = self.scene_4bgl {
                                                    if bound_view_offset
                                                        != Some(current_view_offset)
                                                    {
                                                        rpass.set_bind_group(
                                                            0,
                                                            &s4.view_bind_group,
                                                            &[current_view_offset],
                                                        );
                                                        bound_view_offset =
                                                            Some(current_view_offset);
                                                    }
                                                    if !bound_scene_groups {
                                                        let g2 = match active_shadow_bg_idx {
                                                            Some(idx) => s4.shadow_bg(idx),
                                                            None => &s4.mesh_scene_bind_group,
                                                        };
                                                        rpass.set_bind_group(2, g2, &[]);
                                                        rpass.set_bind_group(
                                                            3,
                                                            &s4.instances_bind_group,
                                                            &[],
                                                        );
                                                        bound_scene_groups = true;
                                                    }
                                                }
                                            }
                                        } else if slot == BGL_SLOT_MATERIAL && clen >= 3 {
                                            current_material_id = phys_cmds[cursor + 2];
                                            let wanted_mat = (
                                                current_material_id,
                                                active_pso_has_custom_mat_layout,
                                            );
                                            if active_pso_is_4bgl
                                                && bound_material != Some(wanted_mat)
                                            {
                                                if let Some(mat) =
                                                    self.materials.get(&current_material_id)
                                                {
                                                    let bg = if active_pso_has_custom_mat_layout {
                                                        mat.custom_bind_group
                                                            .as_ref()
                                                            .or(mat.bind_group.as_ref())
                                                    } else {
                                                        mat.bind_group.as_ref()
                                                    };
                                                    if let Some(bg) = bg {
                                                        rpass.set_bind_group(1, bg, &[]);
                                                        bound_material = Some(wanted_mat);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                                PHYS_SET_VB => {
                                    let raw_slot = phys_cmds[cursor + 1];
                                    let is_buf = (raw_slot & 0x8000_0000) != 0;
                                    let slot = raw_slot & 0x7fff_ffff;
                                    let mesh_or_buf = phys_cmds[cursor + 2];
                                    let off = phys_cmds[cursor + 3] as u64;
                                    if is_buf {
                                        if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                            rpass.set_vertex_buffer(slot, buf.slice(off..));
                                        }
                                    } else if let Some(mesh) = self.meshes.get(&mesh_or_buf) {
                                        rpass.set_vertex_buffer(slot, mesh.vb.slice(off..));
                                    } else if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                        rpass.set_vertex_buffer(slot, buf.slice(off..));
                                    }
                                }
                                PHYS_SET_IB => {
                                    let mesh_or_buf = phys_cmds[cursor + 1];
                                    let is_u32 = phys_cmds[cursor + 2] != 0;
                                    let off = phys_cmds[cursor + 3] as u64;
                                    let fmt = if is_u32 {
                                        wgpu::IndexFormat::Uint32
                                    } else {
                                        wgpu::IndexFormat::Uint16
                                    };
                                    if let Some(Some(ib)) =
                                        self.meshes.get(&mesh_or_buf).map(|m| m.ib.as_ref())
                                    {
                                        rpass.set_index_buffer(ib.slice(off..), fmt);
                                    } else if let Some(buf) = self.buffers.get(&mesh_or_buf) {
                                        rpass.set_index_buffer(buf.slice(off..), fmt);
                                    }
                                }
                                PHYS_DRAW => {
                                    if has_active_pipeline {
                                        let vc = phys_cmds[cursor + 1];
                                        let ic = phys_cmds[cursor + 2];
                                        let fv = phys_cmds[cursor + 3];
                                        let raw_fi = phys_cmds[cursor + 4];
                                        let fi = if (raw_fi & BATCH_INSTANCE_BIT) != 0 {
                                            let base = self
                                                .scene_4bgl
                                                .as_ref()
                                                .map_or(0, |s4| s4.batch_instance_rows_base());
                                            base + (raw_fi & !BATCH_INSTANCE_BIT)
                                        } else {
                                            raw_fi
                                        };
                                        rpass.draw(fv..fv + vc, fi..fi + ic);
                                        draw_count = draw_count.saturating_add(1);
                                    }
                                }
                                PHYS_DRAW_INDEXED => {
                                    if has_active_pipeline {
                                        let icount = phys_cmds[cursor + 1];
                                        let inst = phys_cmds[cursor + 2];
                                        let fi = phys_cmds[cursor + 3];
                                        let bv = phys_cmds[cursor + 4] as i32;
                                        let raw_finst = phys_cmds[cursor + 5];
                                        let finst = if (raw_finst & BATCH_INSTANCE_BIT) != 0 {
                                            let base = self
                                                .scene_4bgl
                                                .as_ref()
                                                .map_or(0, |s4| s4.batch_instance_rows_base());
                                            base + (raw_finst & !BATCH_INSTANCE_BIT)
                                        } else {
                                            raw_finst
                                        };
                                        rpass.draw_indexed(
                                            fi..fi + icount,
                                            bv,
                                            finst..finst + inst,
                                        );
                                        draw_count = draw_count.saturating_add(1);
                                    }
                                }
                                PHYS_DRAW_INDIRECT => {
                                    if has_active_pipeline {
                                        let buf_id = phys_cmds[cursor + 1];
                                        let off = phys_cmds[cursor + 2] as u64;
                                        if let Some(buf) = self.buffers.get(&buf_id) {
                                            rpass.draw_indirect(buf, off);
                                            draw_count = draw_count.saturating_add(1);
                                        }
                                    }
                                }
                                PHYS_SET_VIEWPORT => {
                                    let x = f32::from_bits(phys_cmds[cursor + 1]);
                                    let y = f32::from_bits(phys_cmds[cursor + 2]);
                                    let w = f32::from_bits(phys_cmds[cursor + 3]);
                                    let h = f32::from_bits(phys_cmds[cursor + 4]);
                                    let min_d = f32::from_bits(phys_cmds[cursor + 5]);
                                    let max_d = f32::from_bits(phys_cmds[cursor + 6]);
                                    rpass.set_viewport(x, y, w, h, min_d, max_d);
                                }
                                PHYS_SET_SCISSOR => {
                                    let x = phys_cmds[cursor + 1];
                                    let y = phys_cmds[cursor + 2];
                                    let w = phys_cmds[cursor + 3];
                                    let h = phys_cmds[cursor + 4];
                                    rpass.set_scissor_rect(x, y, w, h);
                                }
                                PHYS_DRAW_FULLSCREEN => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    if let Some(pso) = self.shaders.get(&shader_id).and_then(|s| {
                                        if pass_sample_count > 1 {
                                            s.fullscreen_pipeline_msaa.as_ref()
                                        } else {
                                            s.fullscreen_pipeline.as_ref()
                                        }
                                    }) {
                                        active_pso_is_4bgl = false;
                                        active_pso_has_custom_mat_layout = false;
                                        bound_scene_groups = false;
                                        rpass.set_pipeline(pso);
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_fullscreen_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                rpass.set_bind_group(
                                                    0,
                                                    &self.frame_bg_cache[bg_idx],
                                                    &[],
                                                );
                                                bg_cursor += 1;
                                            }
                                        }
                                        rpass.draw(0..3, 0..1);
                                        draw_count = draw_count.saturating_add(1);
                                    }
                                }
                                _ => {}
                            }
                            cursor += clen;
                        }
                    }
                    ops_in_encoder += 1;
                    if ops_in_encoder >= MAX_OPS_PER_ENCODER {
                        flush_encoder(&self.device, &self.queue, &mut encoder, &mut ops_in_encoder);
                    }
                    continue;
                }
                PHYS_BEGIN_COMPUTE_PASS => {
                    executed_passes += 1;
                    cursor += word_len;
                    self.prepare_compute_pass_bind_groups(phys_cmds, cursor);

                    {
                        let mut cpass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor {
                            label: Some("kernel-compute-pass"),
                            timestamp_writes: None,
                        });
                        let mut bg_cursor = 0usize;
                        while cursor < phys_cmds.len() {
                            let chdr = phys_cmds[cursor];
                            let cop = (chdr & 0xFFFF) as u16;
                            let clen = (chdr >> 16) as usize;
                            if clen == 0 || cursor + clen > phys_cmds.len() {
                                return Err(NativeKernelError::MalformedPhysicalStream(
                                    "compute pass inner command out of bounds".to_owned(),
                                ));
                            }
                            match cop {
                                PHYS_END_COMPUTE_PASS => {
                                    cursor += clen;
                                    break;
                                }
                                PHYS_DISPATCH => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    if let Some(pso) = self
                                        .shaders
                                        .get(&shader_id)
                                        .and_then(|s| s.compute_pipeline.as_ref())
                                    {
                                        cpass.set_pipeline(pso);
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_compute_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                cpass.set_bind_group(
                                                    0,
                                                    &self.frame_bg_cache[bg_idx],
                                                    &[],
                                                );
                                                bg_cursor += 1;
                                            }
                                        }
                                        cpass.dispatch_workgroups(
                                            phys_cmds[cursor + 5],
                                            phys_cmds[cursor + 6],
                                            phys_cmds[cursor + 7],
                                        );
                                    }
                                }
                                PHYS_DISPATCH_INDIRECT => {
                                    let shader_id = phys_cmds[cursor + 1];
                                    let buf_id = phys_cmds[cursor + 3];
                                    let off = phys_cmds[cursor + 4] as u64;
                                    if let (Some(pso), Some(buf)) = (
                                        self.shaders
                                            .get(&shader_id)
                                            .and_then(|s| s.compute_pipeline.as_ref()),
                                        self.buffers.get(&buf_id),
                                    ) {
                                        cpass.set_pipeline(pso);
                                        if let Some(&(pos, bg_idx)) =
                                            self.pass_compute_bgs.get(bg_cursor)
                                        {
                                            if pos == cursor {
                                                cpass.set_bind_group(
                                                    0,
                                                    &self.frame_bg_cache[bg_idx],
                                                    &[],
                                                );
                                                bg_cursor += 1;
                                            }
                                        }
                                        cpass.dispatch_workgroups_indirect(buf, off);
                                    }
                                }
                                _ => {}
                            }
                            cursor += clen;
                        }
                    }
                    ops_in_encoder += 1;
                    if ops_in_encoder >= MAX_OPS_PER_ENCODER {
                        flush_encoder(&self.device, &self.queue, &mut encoder, &mut ops_in_encoder);
                    }
                    continue;
                }
                #[cfg(feature = "vello-gpu")]
                PHYS_RASTER_NATIVE_UI => {
                    if word_len != 3 {
                        return Err(NativeKernelError::MalformedPhysicalStream("native UI pass".into()));
                    }
                    let handle = phys_cmds[cursor + 1];
                    if handle == SURFACE_SWAPCHAIN_HANDLE && swapchain_view.is_none() {
                        cursor += word_len;
                        continue;
                    }
                    let source = if handle == SURFACE_SWAPCHAIN_HANDLE {
                        swapchain_view.map(|view| view.texture().clone())
                    } else {
                        self.resolve_tex(handle).map(|tex| tex.texture.clone())
                    };
                    if self.encode_native_ui_pass(&mut encoder, phys_cmds[cursor + 2], source)? {
                        ops_in_encoder = ops_in_encoder.saturating_add(32);
                    }
                }
                PHYS_COPY_TEXTURE => {
                    let src_h = phys_cmds[cursor + 1];
                    let src_mip = phys_cmds[cursor + 2] & 0xFFFF;
                    let src_layer = (phys_cmds[cursor + 2] >> 16) & 0xFFFF;
                    let dst_h = phys_cmds[cursor + 3];
                    let dst_mip = phys_cmds[cursor + 4] & 0xFFFF;
                    let dst_layer = (phys_cmds[cursor + 4] >> 16) & 0xFFFF;
                    let w = phys_cmds[cursor + 5].max(1);
                    let h = phys_cmds[cursor + 6].max(1);
                    let d = phys_cmds[cursor + 7].max(1);
                    let dst_tex: Option<&wgpu::Texture> = if dst_h == SURFACE_SWAPCHAIN_HANDLE {
                        swapchain_frame.as_ref().map(|(f, _)| &f.texture)
                    } else {
                        self.resolve_tex(dst_h).map(|t| &t.texture)
                    };
                    if let (Some(src), Some(dst)) = (self.resolve_tex(src_h), dst_tex) {
                        encoder.copy_texture_to_texture(
                            wgpu::TexelCopyTextureInfo {
                                texture: &src.texture,
                                mip_level: src_mip,
                                origin: wgpu::Origin3d {
                                    x: 0,
                                    y: 0,
                                    z: src_layer,
                                },
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::TexelCopyTextureInfo {
                                texture: dst,
                                mip_level: dst_mip,
                                origin: wgpu::Origin3d {
                                    x: 0,
                                    y: 0,
                                    z: dst_layer,
                                },
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::Extent3d {
                                width: w,
                                height: h,
                                depth_or_array_layers: d,
                            },
                        );
                        ops_in_encoder += 1;
                        if ops_in_encoder >= MAX_OPS_PER_ENCODER {
                            flush_encoder(
                                &self.device,
                                &self.queue,
                                &mut encoder,
                                &mut ops_in_encoder,
                            );
                        }
                    }
                }
                PHYS_COPY_BUFFER => {
                    let src_h = phys_cmds[cursor + 1];
                    let src_off = phys_cmds[cursor + 2] as u64;
                    let dst_h = phys_cmds[cursor + 3];
                    let dst_off = phys_cmds[cursor + 4] as u64;
                    let size = phys_cmds[cursor + 5] as u64;
                    if let (Some(src), Some(dst)) = (self.buffers.get(&src_h), self.buffers.get(&dst_h)) {
                        encoder.copy_buffer_to_buffer(src, src_off, dst, dst_off, size);
                        ops_in_encoder += 1;
                        if ops_in_encoder >= MAX_OPS_PER_ENCODER {
                            flush_encoder(
                                &self.device,
                                &self.queue,
                                &mut encoder,
                                &mut ops_in_encoder,
                            );
                        }
                    }
                }
                PHYS_GENERATE_MIPS => {
                    let tex_h = phys_cmds[cursor + 1];
                    if let Some((fmt, mip_count, layer_count)) = self
                        .resolve_tex(tex_h)
                        .map(|t| (t.format, t.mip_level_count, t.array_layer_count))
                    {
                        if mip_count > 1 {
                            self.ensure_mipgen_pipeline(fmt);
                            if let (Some(tex), Some(pso), Some(smp)) = (
                                self.resolve_tex(tex_h),
                                self.mipgen_pipelines.get(&fmt),
                                self.mipgen_sampler.as_ref(),
                            ) {
                                let layout = pso.get_bind_group_layout(0);
                                for layer in 0..layer_count {
                                    for mip in 1..mip_count {
                                        let src_view = tex.texture.create_view(
                                            &wgpu::TextureViewDescriptor {
                                                label: Some("kernel.mipgen.src"),
                                                format: None,
                                                dimension: Some(wgpu::TextureViewDimension::D2),
                                                usage: None,
                                                aspect: wgpu::TextureAspect::All,
                                                base_mip_level: mip - 1,
                                                mip_level_count: Some(1),
                                                base_array_layer: layer,
                                                array_layer_count: Some(1),
                                            },
                                        );
                                        let dst_view = tex.texture.create_view(
                                            &wgpu::TextureViewDescriptor {
                                                label: Some("kernel.mipgen.dst"),
                                                format: None,
                                                dimension: Some(wgpu::TextureViewDimension::D2),
                                                usage: None,
                                                aspect: wgpu::TextureAspect::All,
                                                base_mip_level: mip,
                                                mip_level_count: Some(1),
                                                base_array_layer: layer,
                                                array_layer_count: Some(1),
                                            },
                                        );
                                        let bg = self.device.create_bind_group(
                                            &wgpu::BindGroupDescriptor {
                                                label: Some("kernel.mipgen.bg"),
                                                layout: &layout,
                                                entries: &[
                                                    wgpu::BindGroupEntry {
                                                        binding: 0,
                                                        resource:
                                                            wgpu::BindingResource::TextureView(
                                                                &src_view,
                                                            ),
                                                    },
                                                    wgpu::BindGroupEntry {
                                                        binding: 1,
                                                        resource: wgpu::BindingResource::Sampler(
                                                            smp,
                                                        ),
                                                    },
                                                ],
                                            },
                                        );
                                        {
                                            let mut pass = encoder.begin_render_pass(
                                                &wgpu::RenderPassDescriptor {
                                                    label: Some("kernel.mipgen.pass"),
                                                    color_attachments: &[Some(
                                                        wgpu::RenderPassColorAttachment {
                                                            view: &dst_view,
                                                            depth_slice: None,
                                                            resolve_target: None,
                                                            ops: wgpu::Operations {
                                                                load: wgpu::LoadOp::Clear(
                                                                    wgpu::Color::TRANSPARENT,
                                                                ),
                                                                store: wgpu::StoreOp::Store,
                                                            },
                                                        },
                                                    )],
                                                    depth_stencil_attachment: None,
                                                    timestamp_writes: None,
                                                    occlusion_query_set: None,
                                                    multiview_mask: None,
                                                },
                                            );
                                            pass.set_pipeline(pso);
                                            pass.set_bind_group(0, &bg, &[]);
                                            pass.draw(0..3, 0..1);
                                        }
                                        executed_passes += 1;
                                        ops_in_encoder += 1;
                                        mipgen_passes_in_encoder += 1;
                                        if mipgen_passes_in_encoder >= MAX_MIPGEN_PASSES_PER_SUBMIT
                                            || ops_in_encoder >= MAX_OPS_PER_ENCODER
                                        {
                                            flush_encoder(
                                                &self.device,
                                                &self.queue,
                                                &mut encoder,
                                                &mut ops_in_encoder,
                                            );
                                            mipgen_passes_in_encoder = 0;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                PHYS_REQUEST_READBACK => {
                    let tex_h = phys_cmds[cursor + 1];
                    let ticket_id = phys_cmds[cursor + 2];
                    let layer_mip = phys_cmds[cursor + 3];
                    let mip = layer_mip & 0xFFFF;
                    let layer = (layer_mip >> 16) & 0xFFFF;
                    if let Some(tex) = self.resolve_tex(tex_h) {
                        let w = (tex.width >> mip).max(1);
                        let h = (tex.height >> mip).max(1);
                        let bpp = bytes_per_pixel(tex.format);
                        let unpadded_row = w * bpp;
                        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
                        let padded_row = ((unpadded_row + align - 1) / align) * align;
                        let buffer_size = (padded_row as u64) * (h as u64);
                        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
                            label: Some("kernel.ticket-readback"),
                            size: buffer_size.max(4),
                            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                            mapped_at_creation: false,
                        });
                        encoder.copy_texture_to_buffer(
                            wgpu::TexelCopyTextureInfo {
                                texture: &tex.texture,
                                mip_level: mip,
                                origin: wgpu::Origin3d {
                                    x: 0,
                                    y: 0,
                                    z: layer,
                                },
                                aspect: wgpu::TextureAspect::All,
                            },
                            wgpu::TexelCopyBufferInfo {
                                buffer: &staging,
                                layout: wgpu::TexelCopyBufferLayout {
                                    offset: 0,
                                    bytes_per_row: Some(padded_row),
                                    rows_per_image: Some(h),
                                },
                            },
                            wgpu::Extent3d {
                                width: w,
                                height: h,
                                depth_or_array_layers: 1,
                            },
                        );
                        self.pending_readbacks.insert(
                            ticket_id,
                            PendingReadback {
                                staging,
                                width: w,
                                height: h,
                                unpadded_row,
                                padded_row,
                                format: tex.format,
                            },
                        );
                        ops_in_encoder += 1;
                        if ops_in_encoder >= MAX_OPS_PER_ENCODER {
                            flush_encoder(
                                &self.device,
                                &self.queue,
                                &mut encoder,
                                &mut ops_in_encoder,
                            );
                        }
                    }
                }
                _ => {}
            }

            cursor += word_len;
        }

        self.pending_staging_bytes = 0;
        #[cfg(not(target_arch = "wasm32"))]
        let t_submit_start = std::time::Instant::now();
        #[cfg(not(target_arch = "wasm32"))]
        let pre_submit_ns = t_submit_start.duration_since(t_frame_start).as_nanos() as u64;
        let submission_index = apple_autoreleasepool(|| {
            self.queue.submit(std::iter::once(encoder.finish()))
        });
        self.frame_uploads.finish_submit(upload_ring_slot);
        #[cfg(not(target_arch = "wasm32"))]
        let submit_ns = t_submit_start.elapsed().as_nanos() as u64;
        self.scene_accel.mark_frame_submitted();
        self.scene_accel_requested_this_frame = false;
        self.executed_frame_count = self.executed_frame_count.wrapping_add(1);
        if self.executed_frame_count % 30 == 0 {
            if !self.shaders.is_empty() {
                self.reclaim_idle_shader_modules();
            }
            #[cfg(not(target_arch = "wasm32"))]
            if let Some(ref mut pc) = self.pipeline_cache {
                pc.maybe_flush_async();
            }
        }
        let did_present = if let Some((frame, _view)) = swapchain_frame {
            self.queue.present(frame);
            self.surface_presents += 1;
            true
        } else {
            false
        };
        #[cfg(not(target_arch = "wasm32"))]
        let mut gpu_wait_ns = 0u64;
        #[cfg(not(target_arch = "wasm32"))]
        if did_present || self.surface.is_none() || swapchain_unavailable {
            self.in_flight_submissions.push_back(submission_index);
            while self.in_flight_submissions.len() > MAX_GPU_SUBMISSIONS_IN_FLIGHT {
                if let Some(oldest) = self.in_flight_submissions.pop_front() {
                    let t_wait = std::time::Instant::now();
                    apple_autoreleasepool(|| {
                        let _ = self.device.poll(wgpu::PollType::Wait {
                            submission_index: Some(oldest),
                            timeout: None,
                        });
                    });
                    gpu_wait_ns = gpu_wait_ns.saturating_add(t_wait.elapsed().as_nanos() as u64);
                }
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            #[cfg(feature = "vello-gpu")]
            let vello_ui_ns = self.frame_vello_ui_ns;
            #[cfg(not(feature = "vello-gpu"))]
            let vello_ui_ns = 0u64;
            self.last_exec_breakdown = FrameExecBreakdown {
                encode_ns: pre_submit_ns.saturating_sub(vello_ui_ns),
                vello_ui_ns,
                submit_ns,
                gpu_wait_ns,
                pass_count: executed_passes,
                draw_count,
            };
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = submission_index;
            self.last_exec_breakdown = FrameExecBreakdown {
                encode_ns: 0,
                vello_ui_ns: 0,
                submit_ns: 0,
                gpu_wait_ns: 0,
                pass_count: executed_passes,
                draw_count,
            };
        }
        Ok(executed_passes)
    }

    /// Reads back pixels queued by `PHYS_REQUEST_READBACK` for `ticket_id`.
    /// Works on both native Metal/DX12/Vulkan and wasm32 WebGL2.
    pub fn readback_ticket(
        &mut self,
        ticket_id: u32,
    ) -> Result<(u32, u32, String, Vec<u8>), NativeKernelError> {
        let pending = self.pending_readbacks.remove(&ticket_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("readback ticket {ticket_id}"))
        })?;
        let slice = pending.staging.slice(..);
        let status = std::sync::Arc::new(std::sync::Mutex::new(None::<Result<(), wgpu::BufferAsyncError>>));
        let status_cb = std::sync::Arc::clone(&status);
        slice.map_async(wgpu::MapMode::Read, move |res| {
            if let Ok(mut guard) = status_cb.lock() {
                *guard = Some(res);
            }
        });
        self.poll_device_sync();
        let map_res = status
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .ok_or_else(|| NativeKernelError::ReadbackFailed("ticket map did not complete".to_owned()))?;
        map_res.map_err(|e| NativeKernelError::ReadbackFailed(format!("ticket map failed: {e}")))?;

        let mapped = slice.get_mapped_range().map_err(|e| {
            NativeKernelError::ReadbackFailed(format!("ticket get_mapped_range failed: {e}"))
        })?;
        let mut out = vec![0u8; (pending.unpadded_row * pending.height) as usize];
        for row in 0..pending.height as usize {
            let src_off = row * pending.padded_row as usize;
            let dst_off = row * pending.unpadded_row as usize;
            out[dst_off..dst_off + pending.unpadded_row as usize]
                .copy_from_slice(&mapped[src_off..src_off + pending.unpadded_row as usize]);
        }
        drop(mapped);
        pending.staging.unmap();
        Ok((
            pending.width,
            pending.height,
            format_to_webgpu_str(pending.format).to_owned(),
            out,
        ))
    }
}

#[cfg(all(test, feature = "vello-gpu", not(target_arch = "wasm32")))]
#[path = "executor_vello_tests.rs"]
mod vello_ui_pass_tests;

#[cfg(test)]
#[path = "executor_memory_tests.rs"]
mod memory_reclamation_tests;

#[cfg(not(target_arch = "wasm32"))]
static WGSL_HARVEST_DIR: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// Sets (or clears) the directory that receives harvested scene WGSL for offline AOT baking.
#[cfg(not(target_arch = "wasm32"))]
pub fn set_wgsl_harvest_dir(dir: Option<std::path::PathBuf>) {
    *WGSL_HARVEST_DIR.lock().unwrap_or_else(|e| e.into_inner()) =
        dir.filter(|path| !path.as_os_str().is_empty());
}
