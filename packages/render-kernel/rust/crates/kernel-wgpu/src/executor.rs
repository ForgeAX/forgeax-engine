//! Native wgpu 30 physical GPU resource owner and `PHYS_*` command stream executor.
//! Mirrors `RhiPhysicalExecutor` opcode-for-opcode with zero JS overhead.

use crate::scene_gpu::{Scene4BglState, SceneSyncStats};
use crate::types::{
    bytes_per_pixel, decode_format_code, format_to_webgpu_str, parse_address_mode,
    parse_compare_function, parse_filter_mode, parse_mipmap_filter_mode, NativeBufferDesc,
    NativeKernelError, NativeMaterialDesc, NativeMeshDesc, NativeSamplerDesc,
    NativeShaderProgramDesc, NativeTextureDesc,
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
    BGL_SLOT_MATERIAL, BGL_SLOT_VIEW, SURFACE_SWAPCHAIN_HANDLE,
};
use forgeax_render_kernel_core::scene::RetainedRenderScene;
use std::collections::HashMap;
use std::num::NonZeroU64;


#[path = "executor_pipelines.rs"]
mod executor_pipelines;
#[path = "executor_types.rs"]
mod executor_types;
use executor_types::*;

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
    #[cfg(feature = "vello-gpu")]
    vello_gpu_host: Option<VelloGpuHost>,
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
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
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
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_headless() -> Result<Self, NativeKernelError> {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        if let Some(backends) = wgpu::Backends::from_env() {
            desc.backends = backends;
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
        let present_mode = if caps.present_modes.contains(&wgpu::PresentMode::Fifo) {
            wgpu::PresentMode::Fifo
        } else {
            caps.present_modes
                .first()
                .copied()
                .unwrap_or(wgpu::PresentMode::Fifo)
        };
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
        let compression_mask = wgpu::Features::TEXTURE_COMPRESSION_BC
            | wgpu::Features::TEXTURE_COMPRESSION_ETC2
            | wgpu::Features::TEXTURE_COMPRESSION_ASTC;
        let required_features = adapter.features() & compression_mask;
        let required_limits = adapter.limits();
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let memory_hints = wgpu::MemoryHints::MemoryUsage;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let memory_hints = wgpu::MemoryHints::Performance;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("forgeax-render-kernel-native"),
            required_features,
            required_limits,
            memory_hints,
            ..Default::default()
        }))
        .map_err(|e| NativeKernelError::DeviceCreation(e.to_string()))?;
        device.set_device_lost_callback(|reason, message| {
            eprintln!("[kernel-wgpu] device lost ({reason:?}): {message}");
        });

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

        Ok(Self {
            adapter: Some(adapter),
            device,
            queue,
            adapter_name: info.name,
            backend_name: format!("{:?}", info.backend),
            scene_4bgl,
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
            #[cfg(feature = "vello-gpu")]
            vello_gpu_host: None,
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
        mesh_bytes + tex_bytes + dyn_tex_bytes + buf_bytes + mat_bytes + self.pool_memory_bytes()
    }

    /// Drops all cached transient render-target pool textures and returns the bytes freed.
    /// Subsequent frames re-allocate only the pool slots they actively reference.
    pub fn trim_pool_textures(&mut self) -> u64 {
        self.poll_device_sync();
        let freed = self.pool_memory_bytes();
        self.pool_textures.clear();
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
        let compression_mask = wgpu::Features::TEXTURE_COMPRESSION_BC
            | wgpu::Features::TEXTURE_COMPRESSION_ETC2
            | wgpu::Features::TEXTURE_COMPRESSION_ASTC;
        let required_features = adapter.features() & compression_mask;
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let memory_hints = wgpu::MemoryHints::MemoryUsage;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let memory_hints = wgpu::MemoryHints::Performance;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                label: Some("forgeax-render-kernel-native-recovered"),
                required_features,
                required_limits: adapter.limits(),
                memory_hints,
                ..Default::default()
            }))
            .map_err(|e| NativeKernelError::DeviceCreation(e.to_string()))?;

        self.meshes.clear();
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
        self.mipgen_shader = None;
        self.mipgen_sampler = None;
        self.mipgen_pipelines.clear();
        self.pending_readbacks.clear();
        #[cfg(feature = "vello-gpu")]
        {
            self.vello_gpu_host = None;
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
            Some(s4) => s4.sync_scene_and_instances(&self.device, &self.queue, scene, instance_rows),
            None => SceneSyncStats {
                dirty_rows_uploaded: 0,
                dirty_range_writes: 0,
                material_uploads: 0,
            },
        };
        let device = &self.device;
        let queue = &self.queue;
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
                                            .map(|t| &t.view)
                                    } else {
                                        textures
                                            .get(&tid)
                                            .or_else(|| dynamic_textures.get(&tid))
                                            .map(|t| &t.view)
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
                    native_mat.uniform_buffer = buf;
                    native_mat.uniform_size = needed;
                }
                if !mat.param_bytes.is_empty() {
                    queue.write_buffer(
                        &native_mat.uniform_buffer,
                        0,
                        &align4_bytes(&mat.param_bytes),
                    );
                }
                stats.material_uploads += 1;
            }
            mat.param_dirty = false;
        });
        stats
    }

    pub fn create_mesh(
        &mut self,
        mesh_id: u32,
        desc: &NativeMeshDesc,
        vertex_bytes: &[u8],
        index_bytes: Option<&[u8]>,
    ) {
        let vb_size = ((vertex_bytes.len() + 3) & !3).max(4) as u64;
        let vb_label = desc
            .label
            .as_deref()
            .map(|l| format!("{l}.vb"))
            .unwrap_or_else(|| "kernel.mesh.vb".to_owned());
        let vb = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(&vb_label),
            size: vb_size,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        if !vertex_bytes.is_empty() {
            self.queue.write_buffer(&vb, 0, &align4_bytes(vertex_bytes));
        }

        let ib = index_bytes.and_then(|ib_bytes| {
            if ib_bytes.is_empty() {
                return None;
            }
            let ib_size = ((ib_bytes.len() + 3) & !3).max(4) as u64;
            let ib_label = desc
                .label
                .as_deref()
                .map(|l| format!("{l}.ib"))
                .unwrap_or_else(|| "kernel.mesh.ib".to_owned());
            let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(&ib_label),
                size: ib_size,
                usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.queue.write_buffer(&buf, 0, &align4_bytes(ib_bytes));
            Some(buf)
        });

        self.meshes.insert(mesh_id, NativeMesh { vb, ib });
    }

    pub fn register_mesh_buffers(
        &mut self,
        mesh_id: u32,
        vb: wgpu::Buffer,
        ib: Option<wgpu::Buffer>,
    ) {
        self.meshes.insert(mesh_id, NativeMesh { vb, ib });
    }

    pub fn update_mesh_vertices(
        &mut self,
        mesh_id: u32,
        vertex_bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let Some(mesh) = self.meshes.get_mut(&mesh_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "mesh {mesh_id}"
            )));
        };
        if vertex_bytes.is_empty() {
            return Ok(());
        }
        let aligned = align4_bytes(vertex_bytes);
        let needed = aligned.len() as u64;
        if needed > mesh.vb.size() {
            let vb = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("kernel.mesh.vb.resized"),
                size: needed,
                usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.queue.write_buffer(&vb, 0, &aligned);
            mesh.vb = vb;
        } else {
            self.queue.write_buffer(&mesh.vb, 0, &aligned);
        }
        Ok(())
    }

    pub fn update_mesh_indices(
        &mut self,
        mesh_id: u32,
        index_bytes: &[u8],
        byte_offset: u64,
    ) -> Result<(), NativeKernelError> {
        let Some(mesh) = self.meshes.get_mut(&mesh_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "mesh {mesh_id}"
            )));
        };
        if index_bytes.is_empty() {
            return Ok(());
        }
        if byte_offset % 4 != 0 {
            return Err(NativeKernelError::CoreError(format!(
                "update_mesh_indices byte_offset {byte_offset} must be 4-byte aligned"
            )));
        }
        let aligned = align4_bytes(index_bytes);
        let end = byte_offset.saturating_add(aligned.len() as u64);
        if let Some(ref ib) = mesh.ib {
            if end <= ib.size() {
                self.queue.write_buffer(ib, byte_offset, &aligned);
                return Ok(());
            }
        }
        if byte_offset != 0 {
            return Err(NativeKernelError::CoreError(format!(
                "update_mesh_indices range [{byte_offset}..{end}) exceeds index buffer size"
            )));
        }
        let ib = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.mesh.ib.resized"),
            size: end.max(4),
            usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.queue.write_buffer(&ib, 0, &aligned);
        mesh.ib = Some(ib);
        Ok(())
    }

    pub fn destroy_mesh(&mut self, mesh_id: u32) {
        self.meshes.remove(&mesh_id);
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
                    offset += total_mip_bytes;
                }
            }
        }
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let cube_view = if !is_3d && layers >= 6 {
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
        self.textures.insert(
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
            },
        );
    }

    pub fn destroy_texture(&mut self, tex_id: u32) {
        if self.textures.remove(&tex_id).is_some() {
            self.invalidate_frame_bg_cache();
            if let Some(ref mut s4) = self.scene_4bgl {
                s4.invalidate_shadow_bgs();
            }
            self.rebuild_materials_referencing_texture(tex_id);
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
        self.dynamic_textures.insert(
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
            },
        );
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
            if let Some(tex) = self.dynamic_textures.get(&tex_id) {
                let bpp = bytes_per_pixel(tex.format);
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
                        bytes_per_row: Some(width * bpp),
                        rows_per_image: Some(height),
                    },
                    wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                );
            }
        }
        Ok(())
    }

    pub fn destroy_dynamic_texture(&mut self, tex_id: u32) {
        if self.dynamic_textures.remove(&tex_id).is_some() {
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
                        host.backdrop = None;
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
        }
    }

    #[cfg(feature = "vello-gpu")]
    pub fn init_vello_gpu_pool(
        &mut self,
        width: u32,
        height: u32,
        slots: usize,
    ) -> Vec<(vello_gpu::Scene, vello_gpu::Resources)> {
        let w16 = width.clamp(1, 4096) as u16;
        let h16 = height.clamp(1, 4096) as u16;
        let target_cfg = vello_gpu::RenderTargetConfig {
            format: wgpu::TextureFormat::Rgba8Unorm,
            width: w16,
            height: h16,
        };
        let (renderer, resources) = vello_gpu::Renderer::new(&self.device, &target_cfg);
        let depth_view = vello_gpu::Renderer::create_depth_texture_view(
            &self.device,
            &vello_gpu::RenderSize {
                width: w16,
                height: h16,
            },
        );
        let mut pool = vec![(vello_gpu::Scene::new(w16, h16), resources)];
        for _ in 1..slots {
            pool.push((vello_gpu::Scene::new(w16, h16), renderer.create_recording_resources()));
        }
        self.vello_gpu_host = Some(VelloGpuHost {
            renderer,
            depth_view,
            width: w16,
            height: h16,
            ext_textures: HashMap::new(),
            backdrop: None,
            backdrop_view: None,
            backdrop_is_empty: false,
        });
        pool
    }

    #[cfg(feature = "vello-gpu")]
    #[inline]
    fn match_vello_backdrop<'a>(
        backdrop: Option<&'a wgpu::Texture>,
        width: u32,
        height: u32,
    ) -> Option<&'a wgpu::Texture> {
        backdrop.filter(|texture| {
            texture.width() == width
                && texture.height() == height
                && texture.sample_count() == 1
                && texture.usage().contains(wgpu::TextureUsages::COPY_SRC)
        })
    }

    /// Queues a `vello_gpu` UI scene to be encoded into the next frame's main `CommandEncoder`,
    /// coalescing any superseded un-encoded UI frame and immediately recycling its buffers.
    #[cfg(feature = "vello-gpu")]
    pub fn queue_vello_gpu_ui(&mut self, pending: PendingVelloGpuUi) {
        if let Some(old) = self.pending_vello_ui.replace(pending) {
            let _ = old.recycle_tx.send((old.scene, old.resources));
        }
    }

    #[cfg(feature = "vello-gpu")]
    fn encode_pending_vello_ui(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
    ) -> Result<(), NativeKernelError> {
        if self.pending_vello_ui.as_ref().is_some_and(|ui| ui.scene.has_backdrop_filter()) {
            return Ok(());
        }
        let Some(mut pending) = self.pending_vello_ui.take() else {
            return Ok(());
        };
        if let Some(old) = self.retained_vello_ui.take() {
            let _ = old.recycle_tx.send((old.scene, old.resources));
            self.retained_vello_ui_rasterized = false;
            self.retained_vello_ui_had_live_backdrop = false;
            if let Some(host) = self.vello_gpu_host.as_mut() {
                host.backdrop = None;
                host.backdrop_view = None;
                host.backdrop_is_empty = false;
            }
        }
        let result = self.encode_vello_ui(encoder, &mut pending, None).map(|rasterized| {
            if rasterized {
                self.vello_ui_raster_count += 1;
            }
        });
        let _ = pending.recycle_tx.send((pending.scene, pending.resources));
        result
    }

    #[cfg(feature = "vello-gpu")]
    fn encode_native_ui_pass(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        output: u32,
        source: Option<wgpu::Texture>,
    ) -> Result<bool, NativeKernelError> {
        let ui_updated = self.pending_vello_ui.as_ref().is_some_and(|ui| ui.tex_id == output);
        if ui_updated {
            if let Some(old) = self.retained_vello_ui.take() {
                let _ = old.recycle_tx.send((old.scene, old.resources));
            }
            self.retained_vello_ui = self.pending_vello_ui.take();
            self.retained_vello_ui_rasterized = false;
        }
        let Some(mut ui) = self.retained_vello_ui.take() else {
            return Ok(false);
        };
        let Some(current) = self.dynamic_textures.get(&ui.tex_id) else {
            self.retained_vello_ui = Some(ui);
            return Ok(false);
        };
        if ui.tex_id != output {
            self.retained_vello_ui = Some(ui);
            return Ok(false);
        }
        let width = ui.width.clamp(1, 4096);
        let height = ui.height.clamp(1, 4096);
        let target_needs_realloc = ui.reallocated || current.width != width || current.height != height;
        let matched_backdrop = Self::match_vello_backdrop(source.as_ref(), width, height);
        let has_live_backdrop = ui.scene.has_backdrop_filter() && matched_backdrop.is_some();
        // Skip redundant full-resolution vello_gpu re-rasterization when the retained UI scene
        // has already been rasterized into the target and no live matching-resolution backdrop
        // changed underneath it (e.g. mobile scaled 3D render targets where 3D != UI resolution).
        let needs_raster = ui_updated
            || !self.retained_vello_ui_rasterized
            || target_needs_realloc
            || has_live_backdrop
            || self.retained_vello_ui_had_live_backdrop;
        if !needs_raster {
            self.retained_vello_ui = Some(ui);
            return Ok(false);
        }
        let result = self.encode_vello_ui(encoder, &mut ui, matched_backdrop);
        self.retained_vello_ui = Some(ui);
        if let Ok(true) = result {
            self.retained_vello_ui_rasterized = true;
            self.retained_vello_ui_had_live_backdrop = has_live_backdrop;
            self.vello_ui_raster_count += 1;
        }
        result
    }

    #[cfg(feature = "vello-gpu")]
    fn encode_vello_ui(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        pending: &mut PendingVelloGpuUi,
        backdrop: Option<&wgpu::Texture>,
    ) -> Result<bool, NativeKernelError> {
        // A resize or disposal may retire a preview texture before this queued UI scene is encoded.
        if pending.canvas_textures.iter().any(|id| !self.textures.contains_key(id)) {
            return Ok(false);
        }
        let width = pending.width.clamp(1, 4096);
        let height = pending.height.clamp(1, 4096);
        let w16 = width as u16;
        let h16 = height as u16;
        let Some(current) = self.dynamic_textures.get(&pending.tex_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "dynamic texture {}",
                pending.tex_id
            )));
        };
        if pending.reallocated || current.width != width || current.height != height {
            self.allocate_dynamic_texture(
                pending.tex_id,
                width,
                height,
                current.format,
                "kernel.dynamic-tex.vello-gpu",
            );
            pending.reallocated = false;
            self.invalidate_frame_bg_cache();
        }
        if self.vello_gpu_host.is_none() {
            let _ = self.init_vello_gpu_pool(width, height, 1);
        }
        let host = match self.vello_gpu_host.as_mut() {
            Some(h) => h,
            None => {
                    return Err(NativeKernelError::CoreError(
                    "vello_gpu host not initialized".into(),
                ));
            }
        };
        if host.width != w16 || host.height != h16 {
            host.depth_view = vello_gpu::Renderer::create_depth_texture_view(
                &self.device,
                &vello_gpu::RenderSize {
                    width: w16,
                    height: h16,
                },
            );
            host.width = w16;
            host.height = h16;
        }

        let mut bindings = vello_gpu::TextureBindings::new();
        if pending.scene.has_backdrop_filter() {
            let source = Self::match_vello_backdrop(backdrop, width, height);
            let format = source.map_or(wgpu::TextureFormat::Rgba8Unorm, wgpu::Texture::format);
            if host.backdrop.as_ref().is_none_or(|texture| {
                texture.width() != width || texture.height() != height || texture.format() != format
            }) {
                let tex = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("kernel.native-ui.backdrop"),
                    size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                });
                let view = tex.create_view(&Default::default());
                host.backdrop = Some(tex);
                host.backdrop_view = Some(view);
                host.backdrop_is_empty = false;
            }
            let scratch = host.backdrop.as_ref().unwrap();
            let scratch_view = host.backdrop_view.as_ref().unwrap();
            if let Some(source) = source {
                encoder.copy_texture_to_texture(
                    source.as_image_copy(), scratch.as_image_copy(), scratch.size(),
                );
                host.backdrop_is_empty = false;
            } else if !host.backdrop_is_empty {
                drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.native-ui.empty-backdrop"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: scratch_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    ..Default::default()
                }));
                host.backdrop_is_empty = true;
            }
            bindings.insert(vello_gpu::FRAME_BACKDROP_TEXTURE, scratch_view.clone());
            bindings.set_backdrop_empty(host.backdrop_is_empty);
        }
        for &id in &pending.canvas_textures {
            if let Some(texture) = self.textures.get(&id) {
                bindings.insert(vello_common::TextureId((1u64 << 32) | u64::from(id)), texture.view.clone());
            }
        }
        for (img_id, blob_id, iw, ih, rgba) in &pending.ext_images {
            let iw = (*iw).max(1);
            let ih = (*ih).max(1);
            let mut need_upload = true;
            let recreate = match host.ext_textures.get(img_id) {
                Some((_, _, ew, eh, eblob)) => {
                    if *ew == iw && *eh == ih {
                        if *eblob == *blob_id && *blob_id != 0 {
                            need_upload = false;
                        }
                        false
                    } else {
                        true
                    }
                }
                None => true,
            };
            if recreate {
                let t = self.device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("vello-gpu.ext-image"),
                    size: wgpu::Extent3d {
                        width: iw,
                        height: ih,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                });
                let v = t.create_view(&wgpu::TextureViewDescriptor::default());
                host.ext_textures.insert(*img_id, (t, v, iw, ih, 0));
                need_upload = true;
            }
            if let Some((t, v, _, _, stored_blob)) = host.ext_textures.get_mut(img_id) {
                if need_upload && !rgba.is_empty() {
                    self.queue.write_texture(
                        wgpu::TexelCopyTextureInfo {
                            texture: t,
                            mip_level: 0,
                            origin: wgpu::Origin3d::ZERO,
                            aspect: wgpu::TextureAspect::All,
                        },
                        rgba,
                        wgpu::TexelCopyBufferLayout {
                            offset: 0,
                            bytes_per_row: Some(iw * 4),
                            rows_per_image: Some(ih),
                        },
                        wgpu::Extent3d {
                            width: iw,
                            height: ih,
                            depth_or_array_layers: 1,
                        },
                    );
                    *stored_blob = *blob_id;
                }
                bindings.insert(vello_common::TextureId(u64::from(*img_id)), v.clone());
            }
        }

        let target_view = match self.dynamic_textures.get(&pending.tex_id) {
            Some(t) => &t.view,
            None => {
                    return Err(NativeKernelError::ResourceNotFound(format!(
                    "dynamic texture {}",
                    pending.tex_id
                )));
            }
        };
        let render_size = vello_gpu::RenderSize {
            width: w16,
            height: h16,
        };
        let res = host
            .renderer
            .render(
                &pending.scene,
                &mut pending.resources,
                &self.device,
                &self.queue,
                encoder,
                &render_size,
                target_view,
                Some(&host.depth_view),
                &bindings,
                vello_gpu::TargetInit::Clear(vello_gpu::ClearSettings::default()),
            )
            .map_err(|e| NativeKernelError::CoreError(format!("vello_gpu render error: {e:?}")));
        if res.is_ok() && pending.scene.has_backdrop_filter() {
            for (_, _, _, _, bytes) in &mut pending.ext_images {
                *bytes = Vec::new();
            }
        }
        res.map(|()| true)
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
        if self.buffers.remove(&buf_id).is_some() {
            self.invalidate_frame_bg_cache();
        }
    }

    pub fn create_sampler(&mut self, sampler_id: u32, desc: &NativeSamplerDesc) {
        let sampler = self.device.create_sampler(&wgpu::SamplerDescriptor {
            label: desc.label.as_deref().or(Some("kernel.sampler")),
            address_mode_u: parse_address_mode(desc.address_mode_u.as_deref()),
            address_mode_v: parse_address_mode(desc.address_mode_v.as_deref()),
            address_mode_w: parse_address_mode(desc.address_mode_w.as_deref()),
            mag_filter: parse_filter_mode(desc.mag_filter.as_deref()),
            min_filter: parse_filter_mode(desc.min_filter.as_deref()),
            mipmap_filter: parse_mipmap_filter_mode(desc.mipmap_filter.as_deref()),
            compare: parse_compare_function(desc.compare.as_deref()),
            ..Default::default()
        });
        self.samplers.insert(sampler_id, sampler);
    }

    pub fn destroy_sampler(&mut self, sampler_id: u32) {
        if self.samplers.remove(&sampler_id).is_some() {
            self.invalidate_frame_bg_cache();
        }
    }

    pub fn register_shader_program(&mut self, shader_id: u32, desc: NativeShaderProgramDesc) {
        let label = desc
            .label
            .clone()
            .unwrap_or_else(|| format!("kernel.shader.{shader_id}"));
        let module = self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(&label),
            source: wgpu::ShaderSource::Wgsl(desc.code.as_str().into()),
        });
        self.shaders.insert(
            shader_id,
            NativeShader {
                module,
                desc,
                fullscreen_pipeline: None,
                fullscreen_pipeline_msaa: None,
                compute_pipeline: None,
            },
        );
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
            self.queue
                .write_buffer(&uniform_buffer, 0, &align4_bytes(initial_param_bytes));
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
                                .map(|t| &t.view)
                        } else {
                            textures
                                .get(&tid)
                                .or_else(|| dynamic_textures.get(&tid))
                                .map(|t| &t.view)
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
                        |tid| self.resolve_tex(tid).map(|t| &t.view),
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
        self.materials.remove(&mat_id);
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
        self.upload_frame_uniforms_ring(uniform_data);
        if let Some(ref mut s4) = self.scene_4bgl {
            s4.upload_frame_uniforms(&self.device, &self.queue, uniform_data);
        }

        self.frame_binding_sets.clear();
        if self.frame_bg_cache.len() >= 4096 {
            self.invalidate_frame_bg_cache();
        }
        self.prewarm_stream_pipelines(phys_cmds)?;

        let swapchain_frame: Option<(wgpu::SurfaceTexture, wgpu::TextureView)> =
            if stream_uses_swapchain(phys_cmds) && external_swapchain_view.is_none() {
                let s = match self.surface.as_ref() {
                    Some(s) => s,
                    None if self.surface_suspended => {
                        // Surface is detached during OS background/suspend; skip presentation cleanly
                        // so in-flight pipelined frames drain without faulting the render thread.
                        return Ok(0);
                    }
                    None => {
                        return Err(NativeKernelError::SurfaceError(
                            "command stream targets SURFACE_SWAPCHAIN_HANDLE but no surface is attached"
                                .to_owned(),
                        ));
                    }
                };
                if s.config.width == 0 || s.config.height == 0 {
                    // Window is minimized; skip presentation cleanly without faulting DXGI/Metal.
                    return Ok(0);
                }
                let frame = match s.surface.get_current_texture() {
                    wgpu::CurrentSurfaceTexture::Success(f) => f,
                    wgpu::CurrentSurfaceTexture::Suboptimal(f) => f,
                    wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                        return Ok(0);
                    }
                    wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                        self.poll_device_sync();
                        if Self::configure_surface_checked(&self.device, &s.surface, &s.config)
                            .is_err()
                        {
                            // Mobile OS destroyed the surface in flight before detach completed;
                            // suspend presentation cleanly until the host re-attaches on resume.
                            self.surface_suspended = true;
                            return Ok(0);
                        }
                        match s.surface.get_current_texture() {
                            wgpu::CurrentSurfaceTexture::Success(f)
                            | wgpu::CurrentSurfaceTexture::Suboptimal(f) => f,
                            wgpu::CurrentSurfaceTexture::Timeout
                            | wgpu::CurrentSurfaceTexture::Occluded => return Ok(0),
                            wgpu::CurrentSurfaceTexture::Lost
                            | wgpu::CurrentSurfaceTexture::Outdated => {
                                // Mobile OS destroyed the surface in flight before detach completed;
                                // suspend presentation cleanly until the host re-attaches on resume.
                                self.surface_suspended = true;
                                return Ok(0);
                            }
                            other => {
                                return Err(NativeKernelError::SurfaceError(format!(
                                    "swapchain re-acquire failed: {other:?}"
                                )));
                            }
                        }
                    }
                    other => {
                        return Err(NativeKernelError::SurfaceError(format!(
                            "swapchain acquire failed: {other:?}"
                        )));
                    }
                };
                let view = frame
                    .texture
                    .create_view(&wgpu::TextureViewDescriptor::default());
                Some((frame, view))
            } else {
                None
            };
        let swapchain_view = external_swapchain_view
            .or_else(|| swapchain_frame.as_ref().map(|(_, v)| v));

        // Metal's MTLCommandQueue caps uncommitted command buffers (4096 in wgpu-hal),
        // and wgpu-core allocates 1-2 Metal command buffers per render/compute/copy pass
        // inside CommandEncoder::finish(). Chunking submits every 256 encoded passes keeps
        // steady-state frames at a single queue.submit() while preventing heavy load-burst
        // frames (e.g. hundreds of mipgen passes) from exhausting Metal's CB budget.
        const MAX_OPS_PER_ENCODER: u32 = 256;
        let flush_encoder = |device: &wgpu::Device,
                             queue: &wgpu::Queue,
                             enc: &mut wgpu::CommandEncoder,
                             ops: &mut u32| {
            let finished = std::mem::replace(
                enc,
                device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("forgeax-kernel-frame"),
                }),
            );
            queue.submit(std::iter::once(finished.finish()));
            *ops = 0;
        };

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("forgeax-kernel-frame"),
            });
        let mut ops_in_encoder = 0u32;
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
                        self.pool_textures.insert(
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
                            },
                        );
                        self.invalidate_frame_bg_cache();
                        if let Some(ref mut s4) = self.scene_4bgl {
                            s4.invalidate_shadow_bgs();
                        }
                    }
                }
                PHYS_RETIRE_POOL_TEX => {
                    let slot_id = phys_cmds[cursor + 1];
                    if self.pool_textures.remove(&slot_id).is_some() {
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
                    let mut entries = Vec::with_capacity(count);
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
                    self.frame_binding_sets.insert(set_id, entries);
                }
                PHYS_BEGIN_RENDER_PASS => {
                    executed_passes += 1;
                    let meta = phys_cmds[cursor + 2];
                    let color_count = (meta & 0xFF) as usize;
                    let has_depth = ((meta >> 8) & 1) != 0;

                    let mut color_specs: Vec<(u32, u32, u32, u32, u32, u32, [f64; 4])> =
                        Vec::with_capacity(color_count);
                    let mut owned_att_views: Vec<wgpu::TextureView> = Vec::new();
                    let mut color_view_indices: Vec<(Option<usize>, Option<usize>)> =
                        Vec::with_capacity(color_count);
                    for c in 0..color_count {
                        let base = cursor + 3 + c * 8;
                        let tex_handle = phys_cmds[base];
                        let resolve_handle = phys_cmds[base + 1];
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
                                                rpass.set_bind_group(
                                                    0,
                                                    &s4.view_bind_group,
                                                    &[current_view_offset],
                                                );
                                                if current_material_id != 0 {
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
                                        }
                                    } else {
                                        has_active_pipeline = false;
                                        active_pso_is_4bgl = false;
                                        active_pso_has_custom_mat_layout = false;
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
                                                    rpass.set_bind_group(
                                                        0,
                                                        &s4.view_bind_group,
                                                        &[current_view_offset],
                                                    );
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
                                            if active_pso_is_4bgl {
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
                                        let fi = phys_cmds[cursor + 4];
                                        rpass.draw(fv..fv + vc, fi..fi + ic);
                                    }
                                }
                                PHYS_DRAW_INDEXED => {
                                    if has_active_pipeline {
                                        let icount = phys_cmds[cursor + 1];
                                        let inst = phys_cmds[cursor + 2];
                                        let fi = phys_cmds[cursor + 3];
                                        let bv = phys_cmds[cursor + 4] as i32;
                                        let finst = phys_cmds[cursor + 5];
                                        rpass.draw_indexed(
                                            fi..fi + icount,
                                            bv,
                                            finst..finst + inst,
                                        );
                                    }
                                }
                                PHYS_DRAW_INDIRECT => {
                                    if has_active_pipeline {
                                        let buf_id = phys_cmds[cursor + 1];
                                        let off = phys_cmds[cursor + 2] as u64;
                                        if let Some(buf) = self.buffers.get(&buf_id) {
                                            rpass.draw_indirect(buf, off);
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

        self.queue.submit(std::iter::once(encoder.finish()));
        if let Some((frame, _view)) = swapchain_frame {
            self.queue.present(frame);
            self.surface_presents += 1;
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

    /// Reads back a transient pool texture into tightly packed pixel bytes (handling
    /// wgpu's 256-byte row alignment automatically).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn readback_pool_texture(
        &self,
        slot_id: u32,
    ) -> Result<(u32, u32, Vec<u8>), NativeKernelError> {
        let tex = self
            .pool_textures
            .get(&slot_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("pool texture {slot_id}")))?;
        let width = tex.width;
        let height = tex.height;
        let bpp = bytes_per_pixel(tex.format);
        let unpadded_row = width * bpp;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_row = ((unpadded_row + align - 1) / align) * align;
        let buffer_size = (padded_row as u64) * (height as u64);

        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.readback-staging"),
            size: buffer_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.readback-encoder"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|_| NativeKernelError::ReadbackFailed("map callback dropped".to_owned()))?
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("buffer map failed: {e}")))?;

        let mapped = slice
            .get_mapped_range()
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("get_mapped_range failed: {e}")))?;
        let mut out = vec![0u8; (unpadded_row * height) as usize];
        for row in 0..height as usize {
            let src_off = row * padded_row as usize;
            let dst_off = row * unpadded_row as usize;
            out[dst_off..dst_off + unpadded_row as usize]
                .copy_from_slice(&mapped[src_off..src_off + unpadded_row as usize]);
        }
        drop(mapped);
        staging.unmap();
        Ok((width, height, out))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn readback_buffer(
        &self,
        buf_id: u32,
        offset: u64,
        size: u64,
    ) -> Result<Vec<u8>, NativeKernelError> {
        let src = self
            .buffers
            .get(&buf_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("buffer {buf_id}")))?;
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.buf-readback"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.buf-readback-enc"),
            });
        encoder.copy_buffer_to_buffer(src, offset, &staging, 0, size);
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|_| NativeKernelError::ReadbackFailed("buffer map callback dropped".to_owned()))?
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("buffer map failed: {e}")))?;
        let data = slice
            .get_mapped_range()
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("get_mapped_range failed: {e}")))?
            .to_vec();
        staging.unmap();
        Ok(data)
    }
}

#[cfg(all(test, feature = "vello-gpu", not(target_arch = "wasm32")))]
mod vello_ui_pass_tests {
    use super::*;
    use vello_common::color::{AlphaColor, Srgb};
    use vello_common::filter_effects::{EdgeMode, Filter, FilterGraph, FilterPrimitive};
    use vello_common::kurbo::{BezPath, Rect, Shape};
    use vello_common::peniko::BlendMode;

    fn make_backdrop_ui(
        exec: &mut WgpuKernelExecutor,
        tex_id: u32,
        w: u32,
        h: u32,
    ) -> PendingVelloGpuUi {
        let mut pool = exec.init_vello_gpu_pool(w, h, 1);
        let (mut scene, resources) = pool.pop().expect("pool slot");
        let clip_rect = Rect::new(0.0, 0.0, w as f64, h as f64);
        let clip_path: BezPath = clip_rect.to_path(0.1);
        let backdrop_filter = Filter::from_primitive(FilterPrimitive::GaussianBlur {
            std_deviation: 2.0,
            edge_mode: EdgeMode::Duplicate,
        });
        let _ = FilterGraph::new;
        scene.push_backdrop_layer(
            &clip_path,
            BlendMode::default(),
            1.0,
            None,
            backdrop_filter,
        );
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 64));
        scene.fill_rect(&clip_rect);
        scene.pop_layer();
        scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
        assert!(scene.has_backdrop_filter());
        let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
        PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            recycle_tx,
        }
    }

    fn make_source_tex(
        device: &wgpu::Device,
        w: u32,
        h: u32,
        usage: wgpu::TextureUsages,
    ) -> wgpu::Texture {
        device.create_texture(&wgpu::TextureDescriptor {
            label: Some("test.backdrop.src"),
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage,
            view_formats: &[],
        })
    }

    fn run_pass(
        exec: &mut WgpuKernelExecutor,
        tex_id: u32,
        source: Option<wgpu::Texture>,
    ) -> bool {
        let mut encoder = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("test.ui") });
        let ran = exec
            .encode_native_ui_pass(&mut encoder, tex_id, source)
            .expect("encode_native_ui_pass");
        exec.queue.submit(std::iter::once(encoder.finish()));
        ran
    }

    #[test]
    fn native_ui_pass_always_rasterizes_when_ui_is_dirty() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 64, 64, 0);

        let ui1 = make_backdrop_ui(&mut exec, tex_id, 64, 64);
        exec.queue_vello_gpu_ui(ui1);
        assert!(run_pass(&mut exec, tex_id, None));
        assert_eq!(exec.vello_ui_raster_count, 1);

        let ui2 = make_backdrop_ui(&mut exec, tex_id, 64, 64);
        exec.queue_vello_gpu_ui(ui2);
        assert!(run_pass(&mut exec, tex_id, None));
        assert_eq!(exec.vello_ui_raster_count, 2);
    }

    #[test]
    fn native_ui_pass_skips_when_clean_without_matching_backdrop() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 64, 64, 0);

        let ui = make_backdrop_ui(&mut exec, tex_id, 64, 64);
        exec.queue_vello_gpu_ui(ui);

        // First dirty pass with mismatched-resolution 3D source (mobile 950x436 vs UI 2772x1272)
        let mismatched = make_source_tex(
            &exec.device,
            32,
            32,
            wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
        );
        assert!(run_pass(&mut exec, tex_id, Some(mismatched.clone())));
        assert_eq!(exec.vello_ui_raster_count, 1);
        assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

        // Subsequent clean passes with mismatched size, None, or non-COPY_SRC must all skip
        assert!(!run_pass(&mut exec, tex_id, Some(mismatched)));
        assert!(!run_pass(&mut exec, tex_id, None));
        let no_copy_src =
            make_source_tex(&exec.device, 64, 64, wgpu::TextureUsages::RENDER_ATTACHMENT);
        assert!(!run_pass(&mut exec, tex_id, Some(no_copy_src)));
        assert_eq!(exec.vello_ui_raster_count, 1);
    }

    #[test]
    fn native_ui_pass_updates_when_clean_with_matching_live_backdrop() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 64, 64, 0);

        let ui = make_backdrop_ui(&mut exec, tex_id, 64, 64);
        exec.queue_vello_gpu_ui(ui);

        let live = make_source_tex(
            &exec.device,
            64,
            64,
            wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
        );
        assert!(run_pass(&mut exec, tex_id, Some(live.clone())));
        assert_eq!(exec.vello_ui_raster_count, 1);
        assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

        // Clean UI + matching live backdrop (desktop frosted glass) MUST keep re-rasterizing
        assert!(run_pass(&mut exec, tex_id, Some(live)));
        assert_eq!(exec.vello_ui_raster_count, 2);
        assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);

        // Dropping back to no matching backdrop re-rasterizes once to clear stale backdrop, then skips
        assert!(run_pass(&mut exec, tex_id, None));
        assert_eq!(exec.vello_ui_raster_count, 3);
        assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
        assert!(!run_pass(&mut exec, tex_id, None));
        assert_eq!(exec.vello_ui_raster_count, 3);
    }

    fn make_custom_backdrop_ui(
        exec: &mut WgpuKernelExecutor,
        tex_id: u32,
        w: u32,
        h: u32,
        build: impl FnOnce(&mut vello_gpu::Scene),
    ) -> PendingVelloGpuUi {
        let mut pool = exec.init_vello_gpu_pool(w, h, 1);
        let (mut scene, resources) = pool.pop().expect("pool slot");
        build(&mut scene);
        scene.prepend_backdrop_image(vello_gpu::FRAME_BACKDROP_TEXTURE);
        assert!(scene.has_backdrop_filter());
        let (recycle_tx, _recycle_rx) = std::sync::mpsc::channel();
        PendingVelloGpuUi {
            tex_id,
            width: w,
            height: h,
            reallocated: false,
            scene,
            resources,
            ext_images: Vec::new(),
            canvas_textures: Vec::new(),
            recycle_tx,
        }
    }

    fn push_hud_backdrop_box(scene: &mut vello_gpu::Scene, rect: Rect, filter: Filter) {
        let clip_path: BezPath = rect.to_path(0.1);
        scene.push_clip_path(&clip_path);
        scene.push_backdrop_layer(&clip_path, BlendMode::default(), 1.0, None, filter);
        scene.set_paint(AlphaColor::<Srgb>::from_rgba8(255, 255, 255, 80));
        scene.fill_rect(&rect);
        scene.pop_layer();
        scene.pop_clip();
    }

    #[test]
    fn empty_backdrop_elides_floating_blur_and_preserves_live_desktop_blur() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 128, 128, 0);

        let build_buttons = |scene: &mut vello_gpu::Scene| {
            let blur = || {
                Filter::from_primitive(FilterPrimitive::GaussianBlur {
                    std_deviation: 6.0,
                    edge_mode: EdgeMode::Duplicate,
                })
            };
            push_hud_backdrop_box(scene, Rect::new(4.0, 4.0, 28.0, 28.0), blur());
            push_hud_backdrop_box(scene, Rect::new(96.0, 96.0, 120.0, 120.0), blur());
        };

        // 1. Mobile mismatched/absent 3D backdrop -> backdrop_is_empty=true -> 0 blur filter ops
        let ui_mobile = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, build_buttons);
        exec.queue_vello_gpu_ui(ui_mobile);
        assert!(run_pass(&mut exec, tex_id, None));
        assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
        assert_eq!(
            exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
            0,
            "floating HUD buttons over empty transparent backdrop must skip blur filter ops"
        );

        // 2. Desktop matching live 3D backdrop -> backdrop_is_empty=false -> both blur ops run
        let live = make_source_tex(
            &exec.device,
            128,
            128,
            wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::RENDER_ATTACHMENT,
        );
        let ui_desktop = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, build_buttons);
        exec.queue_vello_gpu_ui(ui_desktop);
        assert!(run_pass(&mut exec, tex_id, Some(live)));
        assert!(!exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
        assert_eq!(
            exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
            2,
            "desktop live backdrop must still schedule both blur filter ops"
        );
    }

    #[test]
    fn empty_backdrop_preserves_blur_for_overlapping_ui_layers_and_skips_disjoint_sibling() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 128, 128, 0);

        let ui = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, |scene| {
            // Prior UI panel in top-left quadrant
            scene.set_paint(AlphaColor::<Srgb>::from_rgba8(20, 80, 220, 255));
            scene.fill_rect(&Rect::new(0.0, 0.0, 48.0, 48.0));
            let blur = || {
                Filter::from_primitive(FilterPrimitive::GaussianBlur {
                    std_deviation: 4.0,
                    edge_mode: EdgeMode::Duplicate,
                })
            };
            // Modal overlapping prior UI panel -> MUST blur
            push_hud_backdrop_box(scene, Rect::new(16.0, 16.0, 56.0, 56.0), blur());
            // Disjoint HUD button in bottom-right -> MUST skip blur
            push_hud_backdrop_box(scene, Rect::new(96.0, 96.0, 124.0, 124.0), blur());
        });
        exec.queue_vello_gpu_ui(ui);
        assert!(run_pass(&mut exec, tex_id, None));
        assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
        assert_eq!(
            exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
            1,
            "only the UI-over-UI overlapping modal should run a backdrop blur pass"
        );
    }

    #[test]
    fn empty_backdrop_preserves_non_zero_preserving_filters() {
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let tex_id = 1;
        exec.create_dynamic_texture(tex_id, 128, 128, 0);

        let filters = [
            Filter::from_primitive(FilterPrimitive::Flood {
                color: AlphaColor::<Srgb>::from_rgba8(255, 0, 0, 255),
            }),
            Filter::from_primitive(FilterPrimitive::ColorMatrix {
                matrix: [
                    -1.0, 0.0, 0.0, 0.0, 1.0, //
                    0.0, -1.0, 0.0, 0.0, 1.0, //
                    0.0, 0.0, -1.0, 0.0, 1.0, //
                    0.0, 0.0, 0.0, 1.0, 0.0, //
                ],
            }),
        ];

        for filter in filters {
            let ui = make_custom_backdrop_ui(&mut exec, tex_id, 128, 128, |scene| {
                push_hud_backdrop_box(scene, Rect::new(16.0, 16.0, 48.0, 48.0), filter);
            });
            exec.queue_vello_gpu_ui(ui);
            assert!(run_pass(&mut exec, tex_id, None));
            assert!(exec.vello_gpu_host.as_ref().unwrap().backdrop_is_empty);
            assert_eq!(
                exec.vello_gpu_host.as_ref().unwrap().renderer.last_scheduled_filter_op_count(),
                1,
                "non-zero-preserving backdrop filter must never be elided"
            );
        }
    }
}
