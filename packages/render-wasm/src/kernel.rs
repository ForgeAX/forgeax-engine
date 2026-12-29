//! In-WASM RenderKernel + wgpu-executor closure (`RenderKernelCore` + `WgpuKernelExecutor`).
//! `SceneDelta`, `cull` and `PHYS_*` execution run in a single WASM crossing against the
//! `wgpu::Device` / `wgpu::Queue` the kernel requests and owns.

use forgeax_render_kernel_core::cull::CullParams;
use forgeax_render_kernel_core::scene::{MaterialMeta, MeshMeta, SubmeshRange};
use forgeax_render_kernel_core::{KernelCoreError, RenderKernelCore};
use forgeax_render_kernel_wgpu::types::{
    NativeBlendState, NativeBufferDesc, NativeColorTargetDesc, NativeBindGroupLayoutEntry,
    NativeCustomMaterialLayoutEntry,
    NativeDepthStencilDesc, NativeKernelError, NativeMaterialDesc, NativeMeshDesc,
    NativeMeshVertexStreamDesc, NativeSamplerDesc, NativeShaderProgramDesc, NativeSubmeshDesc,
    NativeTextureDesc, NativeVertexBufferLayout,
};
use forgeax_render_kernel_wgpu::hzb_occlusion::TwoPhaseHzbPending;
use forgeax_render_kernel_wgpu::{WgpuKernelExecutor};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct JsExtraPipelineState {
    #[serde(default)]
    color_targets: Option<Vec<NativeColorTargetDesc>>,
    #[serde(default)]
    depth_stencil: Option<NativeDepthStencilDesc>,
    #[serde(default)]
    alpha_to_coverage: Option<bool>,
    #[serde(default)]
    custom_material_layout: Option<Vec<NativeCustomMaterialLayoutEntry>>,
    #[serde(default)]
    bind_group_layouts: Option<Vec<Vec<NativeBindGroupLayoutEntry>>>,
    #[serde(default)]
    blend_state: Option<NativeBlendState>,
    #[serde(default)]
    cull_mode: Option<String>,
    #[serde(default)]
    front_face: Option<String>,
    #[serde(default)]
    max_vertex_stream_count: Option<u32>,
    #[serde(default)]
    vertex_stream_mask: Option<u32>,
    #[serde(default)]
    prewarm_depth_only: bool,
}

fn map_core_err(e: KernelCoreError) -> JsValue {
    JsValue::from_str(e.code())
}

thread_local! {
    // wasm32 is single-threaded. The first unread error is kept: later ones in the same submit
    // period are usually consequences of it, such as a pass using a resource that failed to
    // create.
    static LAST_UNCAPTURED_ERROR: std::cell::RefCell<Option<String>> =
        const { std::cell::RefCell::new(None) };
}

fn store_uncaptured_error(message: String) {
    LAST_UNCAPTURED_ERROR.with(|slot| {
        slot.borrow_mut().get_or_insert(message);
    });
}

fn take_uncaptured_error() -> Option<String> {
    LAST_UNCAPTURED_ERROR.with(|slot| slot.borrow_mut().take())
}

/// Zero-sized owner of the web display handle that wgpu's GL backend requires on the instance.
#[cfg(feature = "webgl2")]
#[derive(Debug)]
struct WebDisplay;

#[cfg(feature = "webgl2")]
impl wgpu::rwh::HasDisplayHandle for WebDisplay {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        Ok(wgpu::rwh::DisplayHandle::web())
    }
}

fn map_exec_err(e: NativeKernelError) -> JsValue {
    JsValue::from_str(&format!("kernel-wgpu-exec-error:{e}"))
}

#[wasm_bindgen]
pub struct WasmWgpuRenderKernel {
    core: RenderKernelCore,
    executor: WgpuKernelExecutor,
    delta_buf: Vec<u8>,
    cmd_buf: Vec<u32>,
    cull_vp_buf: [f32; 16],
    cull_summary_words: [u32; 14],
    cull_lights_words: Vec<u32>,
    receipt_words: [u32; 10],
    submitted_scene_draw_count: u32,
    submitted_triangle_count: u64,
    capture_resolved: bool,
    /// Whether the owned device renders and filters `rgba16float`; false for a borrowed device,
    /// whose owner reports its own capabilities.
    hdr_color_targets: bool,
    /// Whether the owned surface can present Display P3 in its configured format.
    surface_display_p3: bool,
    /// The host texture frames present to when the kernel owns no surface, with its JS handle.
    host_surface: Option<(JsValue, wgpu::TextureView)>,
    /// Whether this kernel created its device; such a device is destroyed with the kernel.
    owns_device: bool,
}

// Rust-only access for the linked Blitz painter. No device handle is exported to JS.
impl WasmWgpuRenderKernel {
    pub fn ui_executor(&mut self) -> &mut WgpuKernelExecutor {
        &mut self.executor
    }
}

impl Drop for WasmWgpuRenderKernel {
    fn drop(&mut self) {
        // A browser device is otherwise reclaimed only by collection, with everything on it.
        if self.owns_device {
            self.executor.device().destroy();
        }
    }
}

/// Classifies a browser object as a source `copy_external_image_to_texture` accepts.
#[cfg(target_arch = "wasm32")]
pub(crate) fn external_image_source(source: JsValue) -> Option<wgpu::ExternalImageSource> {
    use wasm_bindgen::JsCast;
    Some(if source.is_instance_of::<web_sys::HtmlVideoElement>() {
        wgpu::ExternalImageSource::HTMLVideoElement(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::VideoFrame>() {
        wgpu::ExternalImageSource::VideoFrame(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::HtmlCanvasElement>() {
        wgpu::ExternalImageSource::HTMLCanvasElement(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::OffscreenCanvas>() {
        wgpu::ExternalImageSource::OffscreenCanvas(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::ImageBitmap>() {
        wgpu::ExternalImageSource::ImageBitmap(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::HtmlImageElement>() {
        wgpu::ExternalImageSource::HTMLImageElement(source.unchecked_into())
    } else if source.is_instance_of::<web_sys::ImageData>() {
        wgpu::ExternalImageSource::ImageData(source.unchecked_into())
    } else {
        return None;
    })
}

fn new_kernel(executor: WgpuKernelExecutor) -> WasmWgpuRenderKernel {
    WasmWgpuRenderKernel {
        core: RenderKernelCore::new(),
        executor,
        delta_buf: vec![0u8; 64 * 1024],
        cmd_buf: vec![0u32; 8192],
        cull_vp_buf: [0.0; 16],
        cull_summary_words: [0; 14],
        cull_lights_words: Vec::with_capacity(256),
        receipt_words: [0; 10],
        submitted_scene_draw_count: 0,
        submitted_triangle_count: 0,
        capture_resolved: false,
        hdr_color_targets: false,
        surface_display_p3: false,
        host_surface: None,
        owns_device: false,
    }
}

/// The canvas alpha mode. wgpu's WebGPU backend lists only opaque but configures premultiplied,
/// which every WebGPU canvas supports; elsewhere premultiplied must be offered.
#[cfg(target_arch = "wasm32")]
fn surface_alpha_mode(
    offered: &[wgpu::CompositeAlphaMode],
    premultiplied: bool,
    webgpu: bool,
) -> wgpu::CompositeAlphaMode {
    if premultiplied && (webgpu || offered.contains(&wgpu::CompositeAlphaMode::PreMultiplied)) {
        return wgpu::CompositeAlphaMode::PreMultiplied;
    }
    let opaque = wgpu::CompositeAlphaMode::Opaque;
    if !premultiplied && offered.contains(&opaque) {
        return opaque;
    }
    offered.first().copied().unwrap_or(wgpu::CompositeAlphaMode::Auto)
}

/// Creates a kernel that owns its device on the host's WebGPU (`"webgpu"`) or WebGL2
/// (`"webgl2"`) implementation. With a canvas it presents to that canvas itself; with `null`
/// it is headless and renders only into its own textures. On WebGPU, a function passed as
/// `on_device_created` receives the `GPUDevice` before the kernel creates any resource on it; a returned promise
/// is awaited. `premultiplied_alpha` selects how the page composites the canvas.
#[cfg(target_arch = "wasm32")]
#[wasm_bindgen(js_name = createWasmWgpuKernelForCanvas)]
pub async fn create_kernel_for_canvas(
    canvas: JsValue,
    backend: String,
    on_device_lost: js_sys::Function,
    on_device_created: JsValue,
    premultiplied_alpha: Option<bool>,
    disable_indirect_first_instance: Option<bool>,
) -> Result<WasmWgpuRenderKernel, JsValue> {
    let backends = match backend.as_str() {
        "webgpu" => {
            #[cfg(feature = "webgpu")]
            {
                wgpu::Backends::BROWSER_WEBGPU
            }
            #[cfg(not(feature = "webgpu"))]
            {
                return Err(JsValue::from_str("kernel-wgpu-backend-disabled:webgpu"));
            }
        }
        "webgl2" => {
            #[cfg(feature = "webgl2")]
            {
                wgpu::Backends::GL
            }
            #[cfg(not(feature = "webgl2"))]
            {
                return Err(JsValue::from_str("kernel-wgpu-backend-disabled:webgl2"));
            }
        }
        _ => return Err(JsValue::from_str("kernel-wgpu-unknown-backend")),
    };
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends,
        flags: wgpu::InstanceFlags::default(),
        backend_options: wgpu::BackendOptions::default(),
        memory_budget_thresholds: wgpu::MemoryBudgetThresholds::default(),
        #[cfg(feature = "webgl2")]
        display: Some(Box::new(WebDisplay)),
        #[cfg(not(feature = "webgl2"))]
        display: None,
    });
    use wasm_bindgen::JsCast;
    // A page presents to a canvas element; a Worker presents to a transferred OffscreenCanvas.
    let target = if canvas.is_null() || canvas.is_undefined() {
        None
    } else if canvas.is_instance_of::<web_sys::HtmlCanvasElement>() {
        let canvas: web_sys::HtmlCanvasElement = canvas.unchecked_into();
        let (width, height) = (canvas.width(), canvas.height());
        Some((wgpu::SurfaceTarget::Canvas(canvas), width, height))
    } else if canvas.is_instance_of::<web_sys::OffscreenCanvas>() {
        let canvas: web_sys::OffscreenCanvas = canvas.unchecked_into();
        let (width, height) = (canvas.width(), canvas.height());
        Some((wgpu::SurfaceTarget::OffscreenCanvas(canvas), width, height))
    } else if backends == wgpu::Backends::GL
        && js_sys::Reflect::get(&canvas, &JsValue::from_str("getContext"))
            .map(|get_context| get_context.is_function())
            .unwrap_or(false)
    {
        // A host canvas without DOM identity, such as a mini-game canvas. The WebGL2 backend
        // uses only its `getContext`, `width` and `height`.
        let canvas: web_sys::HtmlCanvasElement = canvas.unchecked_into();
        let (width, height) = (canvas.width(), canvas.height());
        Some((wgpu::SurfaceTarget::Canvas(canvas), width, height))
    } else {
        return Err(JsValue::from_str("kernel-wgpu-unsupported-canvas"));
    };
    let create_surface = |target: Option<(wgpu::SurfaceTarget<'static>, u32, u32)>| match target {
        Some((target, width, height)) => instance
            .create_surface(target)
            .map(|surface| Some((surface, width.max(1), height.max(1))))
            .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-surface-unavailable:{e}"))),
        None => Ok(None),
    };
    // A WebGL2 adapter comes from the canvas's context, so its surface is created first. A
    // WebGPU surface is created only after the device exists: a canvas that has handed out a
    // WebGPU context can no longer give a WebGL2 one, and the caller may fall back to WebGL2.
    let mut target = target;
    let mut surface = if backends == wgpu::Backends::GL {
        create_surface(target.take())?
    } else {
        None
    };
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            compatible_surface: surface.as_ref().map(|(surface, _, _)| surface),
            force_fallback_adapter: false,
            ..Default::default()
        })
        .await
        .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-adapter-unavailable:{e:?}")))?;
    let mut optional = wgpu::Features::TEXTURE_COMPRESSION_BC
        | wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D
        | wgpu::Features::TEXTURE_COMPRESSION_ETC2
        | wgpu::Features::TEXTURE_COMPRESSION_ASTC
        | wgpu::Features::FLOAT32_FILTERABLE
        | wgpu::Features::FLOAT32_BLENDABLE
        | wgpu::Features::RG11B10UFLOAT_RENDERABLE
        | wgpu::Features::DEPTH32FLOAT_STENCIL8
        | wgpu::Features::DEPTH_CLIP_CONTROL
        | wgpu::Features::INDIRECT_FIRST_INSTANCE
        | wgpu::Features::PRIMITIVE_INDEX
        | wgpu::Features::TIMESTAMP_QUERY;
    if disable_indirect_first_instance == Some(true) {
        optional.remove(wgpu::Features::INDIRECT_FIRST_INSTANCE);
    }
    let (device, queue) = adapter
        .request_device(&wgpu::DeviceDescriptor {
            label: Some("forgeax-render-kernel-web"),
            required_features: adapter.features() & optional,
            required_limits: adapter.limits(),
            ..Default::default()
        })
        .await
        .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-device-unavailable:{e}")))?;
    #[cfg(feature = "webgpu")]
    if let Some(observe) = on_device_created.dyn_ref::<js_sys::Function>() {
        if let Some(raw) = device.as_webgpu() {
            let value: &JsValue = raw.as_ref();
            // A recorder may need to finish attaching before the first resource exists.
            let attached = observe.call1(&JsValue::NULL, value)?;
            if let Some(pending) = attached.dyn_ref::<js_sys::Promise>() {
                wasm_bindgen_futures::JsFuture::from(pending.clone()).await?;
            }
        }
    }
    #[cfg(not(feature = "webgpu"))]
    let _ = on_device_created;
    // The owner of the device reports its loss; nothing else observes this device.
    device.set_device_lost_callback(move |reason, message| {
        let _ = on_device_lost.call2(
            &JsValue::NULL,
            &JsValue::from_str(&format!("{reason:?}")),
            &JsValue::from_str(&message),
        );
    });
    // Device errors wait for `take_device_error` instead of wgpu's default handler.
    device.on_uncaptured_error(std::sync::Arc::new(|error: wgpu::Error| {
        store_uncaptured_error(format!("{error:?}"));
    }));
    if surface.is_none() {
        surface = create_surface(target.take())?;
    }
    let mut surface_display_p3 = false;
    let surface_setup = if let Some((surface, width, height)) = surface {
        let caps = surface.get_capabilities(&adapter);
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|format| !format.is_srgb())
            .or_else(|| caps.formats.first().copied())
            .ok_or_else(|| JsValue::from_str("kernel-wgpu-surface-format-unavailable"))?;
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width,
            height,
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            color_space: wgpu::SurfaceColorSpace::Auto,
            alpha_mode: surface_alpha_mode(
                &caps.alpha_modes,
                premultiplied_alpha == Some(true),
                backends == wgpu::Backends::BROWSER_WEBGPU,
            ),
            view_formats: Vec::new(),
        };
        surface_display_p3 = caps
            .color_spaces(format)
            .contains(wgpu::SurfaceColorSpaces::DISPLAY_P3);
        Some((surface, config))
    } else {
        None
    };
    let hdr = adapter.get_texture_format_features(wgpu::TextureFormat::Rgba16Float);
    #[cfg(feature = "webgpu")]
    let (max_vertex_ssbos, max_fragment_ssbos) = device
        .as_webgpu()
        .and_then(|raw| {
            let value: &JsValue = raw.as_ref();
            js_sys::Reflect::get(value, &JsValue::from_str("limits")).ok()
        })
        .map(|limits_js| {
            let read_u32 = |key: &str| {
                js_sys::Reflect::get(&limits_js, &JsValue::from_str(key))
                    .ok()
                    .and_then(|v| v.as_f64())
                    .filter(|n| n.is_finite() && *n >= 0.0)
                    .map(|n| n as u32)
            };
            (
                read_u32("maxStorageBuffersInVertexStage"),
                read_u32("maxStorageBuffersInFragmentStage"),
            )
        })
        .unwrap_or((None, None));
    #[cfg(not(feature = "webgpu"))]
    let (max_vertex_ssbos, max_fragment_ssbos) = (None, None);
    let mut executor = WgpuKernelExecutor::from_adapter_device_and_queue_with_stage_limits(
        adapter,
        device,
        queue,
        max_vertex_ssbos,
        max_fragment_ssbos,
    );
    if let Some((surface, config)) = surface_setup {
        executor
            .attach_configured_surface(surface, config)
            .map_err(map_exec_err)?;
    }
    let mut kernel = new_kernel(executor);
    kernel.owns_device = true;
    kernel.surface_display_p3 = surface_display_p3;
    kernel.hdr_color_targets = hdr.allowed_usages.contains(
        wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
    ) && hdr
        .flags
        .contains(wgpu::TextureFormatFeatureFlags::FILTERABLE);
    Ok(kernel)
}

#[wasm_bindgen]
impl WasmWgpuRenderKernel {
    /// Presents the owned surface in Display P3 (`true`) or sRGB. Returns whether the surface
    /// now presents in the requested space; an unsupported request leaves it unchanged.
    pub fn set_surface_display_p3(&mut self, enabled: bool) -> Result<bool, JsValue> {
        if enabled && !self.surface_display_p3 {
            return Ok(false);
        }
        let color_space = if enabled {
            wgpu::SurfaceColorSpace::DisplayP3
        } else {
            wgpu::SurfaceColorSpace::Auto
        };
        self.executor
            .set_surface_color_space(color_space)
            .map_err(map_exec_err)
    }

    pub fn hdr_color_targets(&self) -> bool {
        self.hdr_color_targets
    }

    pub fn surface_format(&self) -> Option<String> {
        self.executor.surface_format_name()
    }

    pub fn resize_surface(&mut self, width: u32, height: u32) -> Result<(), JsValue> {
        self.executor.resize_surface(width, height).map_err(map_exec_err)
    }

    pub fn set_capture_resolved(&mut self, enabled: bool) {
        self.capture_resolved = enabled;
    }

    pub fn supports_compute(&self) -> bool {
        self.executor.supports_compute()
    }

    pub fn supports_scene_4bgl(&self) -> bool {
        self.executor.supports_scene_4bgl()
    }

    pub fn supports_forward_extras(&self) -> bool {
        self.executor.supports_forward_extras()
    }

    pub fn supports_rg11b10ufloat_renderable(&self) -> bool {
        self.executor.supports_rg11b10ufloat_renderable()
    }

    pub fn supports_depth32float_stencil8(&self) -> bool {
        self.executor.supports_depth32float_stencil8()
    }

    pub fn supports_hzb_occlusion(&self) -> bool {
        self.executor.supports_hzb_occlusion()
    }

    pub fn supports_indirect_first_instance(&self) -> bool {
        self.executor.supports_indirect_first_instance()
    }

    pub fn supports_cube_array_depth(&self) -> bool {
        self.executor.supports_cube_array_depth()
    }

    pub fn supports_float16_filterable(&self) -> bool {
        self.executor.supports_float16_filterable()
    }

    pub fn float16_storage_load_mask(&self) -> u32 {
        self.executor.float16_storage_load_mask()
    }

    pub fn supports_r16float_renderable(&self) -> bool {
        self.executor.supports_r16float_renderable()
    }

    pub fn supports_rg16float_renderable(&self) -> bool {
        self.executor.supports_rg16float_renderable()
    }

    pub fn supports_rgba16float_renderable(&self) -> bool {
        self.executor.supports_rgba16float_renderable()
    }

    pub fn supports_rgba32float_renderable(&self) -> bool {
        self.executor.supports_rgba32float_renderable()
    }

    pub fn gpu_memory_bytes(&self) -> f64 {
        self.executor.gpu_memory_bytes() as f64
    }

    pub fn trim_pool_textures(&mut self) -> f64 {
        self.executor.trim_pool_textures() as f64
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_mesh(
        &mut self,
        vertex_layout_id: u32,
        vertex_data: &[u8],
        index_data: Option<Vec<u8>>,
        index_count: u32,
        vertex_count: u32,
        is_uint32_index: bool,
        topology: u8,
        label: Option<String>,
    ) -> Result<u32, JsValue> {
        let id = self
            .core
            .register_mesh(MeshMeta {
                vertex_layout_id: vertex_layout_id as u16,
                index_count,
                vertex_count,
                is_uint32_index,
                topology,
                submeshes: Vec::new(),
            })
            .map_err(map_core_err)?;
        let desc = NativeMeshDesc {
            vertex_layout_id,
            vertex_count,
            index_count,
            is_uint32_index,
            topology,
            submeshes: vec![NativeSubmeshDesc {
                first_index: 0,
                index_count,
                base_vertex: 0,
                first_vertex: 0,
                vertex_count,
            }],
            vertex_streams: Vec::new(),
            label,
        };
        self.executor
            .create_mesh(id, &desc, vertex_data, index_data.as_deref());
        Ok(id)
    }

    pub fn set_mesh_submeshes(&mut self, id: u32, packed: &[u32]) -> Result<(), JsValue> {
        let count = packed.len() / 5;
        let mut ranges = Vec::with_capacity(count);
        for i in 0..count {
            let b = i * 5;
            ranges.push(SubmeshRange {
                first_index: packed[b],
                index_count: packed[b + 1],
                base_vertex: packed[b + 2] as i32,
                first_vertex: packed[b + 3],
                vertex_count: packed[b + 4],
            });
        }
        let mesh = self
            .core
            .scene
            .meshes
            .get_mut(id)
            .map_err(|e| JsValue::from_str(&format!("{e:?}")))?;
        mesh.submeshes = ranges;
        Ok(())
    }

    pub fn update_mesh_vertices(&mut self, id: u32, vertex_data: &[u8]) -> Result<(), JsValue> {
        self.executor
            .update_mesh_vertices(id, vertex_data)
            .map_err(map_exec_err)
    }

    pub fn update_mesh_indices(
        &mut self,
        id: u32,
        index_data: &[u8],
        byte_offset: u32,
    ) -> Result<(), JsValue> {
        self.executor
            .update_mesh_indices(id, index_data, u64::from(byte_offset))
            .map_err(map_exec_err)
    }

    pub fn set_mesh_vertex_streams(
        &mut self,
        id: u32,
        streams_json: &str,
    ) -> Result<(), JsValue> {
        let streams: Vec<NativeMeshVertexStreamDesc> = serde_json::from_str(streams_json)
            .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-bad-vertex-streams:{e}")))?;
        self.executor.set_mesh_vertex_streams(id, streams);
        Ok(())
    }

    pub fn set_mesh_external_vertex_buffer(
        &mut self,
        id: u32,
        buffer_id: u32,
    ) -> Result<(), JsValue> {
        self.executor
            .set_mesh_external_vertex_buffer(id, (buffer_id != 0).then_some(buffer_id))
            .map_err(map_exec_err)
    }

    pub fn destroy_mesh(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_mesh(id).map_err(map_core_err)?;
        self.executor.destroy_mesh(id);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_texture(
        &mut self,
        width: u32,
        height: u32,
        format_code: u8,
        usage: u32,
        data: Option<Vec<u8>>,
        mip_level_count: u32,
        array_layer_count: u32,
        sample_count: u32,
        label: Option<String>,
        dimension: Option<String>,
    ) -> Result<u32, JsValue> {
        let id = self
            .core
            .register_texture(width, height, format_code)
            .map_err(map_core_err)?;
        let desc = NativeTextureDesc {
            prefilter_env_cubemap: false,
            prefilter_blur_sigma: 0.0,
            width,
            height,
            format_code,
            usage,
            mip_level_count: mip_level_count.max(1),
            array_layer_count: array_layer_count.max(1),
            dimension,
            update_texture_id: None,
            sample_count: sample_count.max(1),
            label,
        };
        self.executor.create_texture(id, &desc, data.as_deref());
        Ok(id)
    }

    pub fn unregister_borrowed_texture(&mut self, id: u32) {
        self.executor.unregister_borrowed_texture(id);
    }

    /// The browser `GPUDevice` an owning kernel renders with, or `undefined` on WebGL2. A
    /// caller creates textures on it and hands them back through `import_gpu_texture`.
    #[cfg(target_arch = "wasm32")]
    pub fn native_device(&self) -> JsValue {
        #[cfg(feature = "webgpu")]
        if let Some(device) = self.executor.device().as_webgpu() {
            let value: &JsValue = device.as_ref();
            return value.clone();
        }
        JsValue::UNDEFINED
    }

    /// The browser `GPUBuffer` owned by kernel buffer handle `id`, or `undefined` if `id` is not
    /// live or the kernel is not running on WebGPU.
    #[cfg(target_arch = "wasm32")]
    pub fn native_buffer(&self, id: u32) -> JsValue {
        #[cfg(feature = "webgpu")]
        if let Some(buffer) = self.executor.buffer(id).and_then(|buffer| buffer.as_webgpu()) {
            let value: &JsValue = buffer.as_ref();
            return value.clone();
        }
        #[cfg(not(feature = "webgpu"))]
        let _ = id;
        JsValue::UNDEFINED
    }

    /// Binds a `GPUExternalTexture` imported on `native_device()` under external id `id`, or
    /// clears the id when `external` is `undefined`. The browser expires the handle after the
    /// current task, so the host sets it again before each frame that samples it.
    #[cfg(target_arch = "wasm32")]
    pub fn set_external_texture(&mut self, id: u32, external: JsValue) -> Result<(), JsValue> {
        if external.is_undefined() || external.is_null() {
            self.executor.set_external_texture(id, None);
            return Ok(());
        }
        #[cfg(feature = "webgpu")]
        {
            let device = self.executor.device();
            if device.as_webgpu().is_none() {
                return Err(JsValue::from_str("kernel-wgpu-external-texture-needs-webgpu"));
            }
            let wrapped = device.create_external_texture_from_webgpu_handle(
                wasm_bindgen::JsCast::unchecked_into::<wgpu::webgpu::GpuExternalTexture>(external),
            );
            self.executor.set_external_texture(id, Some(wrapped));
            Ok(())
        }
        #[cfg(not(feature = "webgpu"))]
        {
            let _ = (id, external);
            Err(JsValue::from_str("kernel-wgpu-external-texture-needs-webgpu"))
        }
    }

    /// Binds a 2D `GPUTexture` created on `native_device()` as kernel texture `id`. The caller
    /// allocates `id` outside the kernel's own range and keeps the texture alive while bound.
    #[cfg(target_arch = "wasm32")]
    pub fn import_gpu_texture(&mut self, id: u32, texture: JsValue) -> Result<(), JsValue> {
        let (imported, width, height) = self.wrap_gpu_texture(texture)?;
        let view = imported.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2),
            ..Default::default()
        });
        self.executor
            .register_borrowed_texture(id, view, width, height)
            .map_err(map_exec_err)
    }

    /// Presents the frames that follow to a 2D `GPUTexture` created on `native_device()`, for
    /// a host whose canvas the kernel cannot bind. `null` or `undefined` stops presenting. The
    /// host keeps the texture alive while it is set.
    #[cfg(target_arch = "wasm32")]
    pub fn set_host_surface_texture(&mut self, texture: JsValue) -> Result<(), JsValue> {
        if texture.is_null() || texture.is_undefined() {
            self.host_surface = None;
            return Ok(());
        }
        if matches!(&self.host_surface, Some((current, _)) if *current == texture) {
            return Ok(());
        }
        let (wrapped, _, _) = self.wrap_gpu_texture(texture.clone())?;
        self.executor.set_host_surface_format(Some(wrapped.format()));
        let view = wrapped.create_view(&wgpu::TextureViewDescriptor::default());
        self.host_surface = Some((texture, view));
        Ok(())
    }

    /// Wraps a 2D `GPUTexture` of the kernel's WebGPU device; returns it with its size.
    #[cfg(target_arch = "wasm32")]
    fn wrap_gpu_texture(&self, texture: JsValue) -> Result<(wgpu::Texture, u32, u32), JsValue> {
        #[cfg(not(feature = "webgpu"))]
        {
            let _ = texture;
            Err(JsValue::from_str("kernel-wgpu-gpu-texture-import-needs-webgpu"))
        }
        #[cfg(feature = "webgpu")]
        {
        use wasm_bindgen::JsCast;
        let number = |key: &str| -> Result<u32, JsValue> {
            js_sys::Reflect::get(&texture, &JsValue::from_str(key))?
                .as_f64()
                .map(|value| value as u32)
                .ok_or_else(|| JsValue::from_str("kernel-wgpu-invalid-gpu-texture"))
        };
        let format_name = js_sys::Reflect::get(&texture, &JsValue::from_str("format"))?
            .as_string()
            .ok_or_else(|| JsValue::from_str("kernel-wgpu-invalid-gpu-texture"))?;
        let format: wgpu::TextureFormat =
            serde_json::from_value(serde_json::Value::String(format_name))
                .map_err(|_| JsValue::from_str("kernel-wgpu-unsupported-gpu-texture-format"))?;
        let (width, height) = (number("width")?, number("height")?);
        let desc = wgpu::TextureDescriptor {
            label: Some("kernel.imported-gpu-texture"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: number("depthOrArrayLayers")?,
            },
            mip_level_count: number("mipLevelCount")?,
            sample_count: number("sampleCount")?,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::from_bits_truncate(number("usage")?),
            view_formats: &[],
        };
        let device = self.executor.device();
        if device.as_webgpu().is_none() {
            return Err(JsValue::from_str("kernel-wgpu-gpu-texture-import-needs-webgpu"));
        }
        let imported = device.create_texture_from_webgpu_handle(texture.unchecked_into(), &desc, None);
        Ok((imported, width, height))
        }
    }

    /// Copies a video, canvas, bitmap or image into a kernel texture.
    #[cfg(target_arch = "wasm32")]
    #[allow(clippy::too_many_arguments)]
    pub fn copy_external_image_to_texture(
        &mut self,
        id: u32,
        source: JsValue,
        width: u32,
        height: u32,
        flip_y: Option<bool>,
        premultiplied_alpha: Option<bool>,
    ) -> Result<(), JsValue> {
        let source = external_image_source(source)
            .ok_or_else(|| JsValue::from_str("kernel-wgpu-unsupported-image-source"))?;
        self.executor
            .copy_external_image_to_texture(
                id,
                source,
                width,
                height,
                flip_y.unwrap_or(false),
                premultiplied_alpha.unwrap_or(false),
            )
            .map_err(map_exec_err)
    }

    /// Names the passes of the current graph by label id; index 0 is the unnamed pass.
    pub fn set_pass_labels(&mut self, labels: Vec<String>) {
        self.executor.set_pass_labels(labels);
    }

    /// Starts GPU pass timing; false when the device has no timestamp queries.
    pub fn enable_pass_timing(&mut self, max_passes: u32, max_frames: u32) -> bool {
        self.executor.enable_pass_timing(max_passes, max_frames)
    }

    /// Limits of the device this kernel owns, in the order `KERNEL_DEVICE_LIMIT_NAMES` lists.
    pub fn device_limits(&self) -> Vec<u32> {
        self.executor.device_limits_vec()
    }

    pub fn supports_primitive_index(&self) -> bool {
        self.executor.supports_primitive_index()
    }

    pub fn peak_mesh_retiring_bytes(&self) -> f64 {
        self.executor.peak_mesh_retiring_bytes() as f64
    }

    /// Nanoseconds per timestamp tick, or `undefined` without timestamp queries.
    pub fn timestamp_period_ns(&self) -> Option<f32> {
        self.executor.timestamp_period_ns()
    }

    pub fn take_pass_timing_ticket(&mut self) -> u32 {
        self.executor.take_pass_timing_ticket()
    }

    /// `[dropped, label, kind, begin tick, end tick, ...]`, or `undefined` while mapping.
    pub fn poll_pass_timing(&mut self, ticket: u32) -> Result<Option<Vec<u64>>, JsValue> {
        self.executor.poll_pass_timing(ticket).map_err(map_exec_err)
    }

    pub fn release_pass_timing(&mut self, ticket: u32) {
        self.executor.release_pass_timing(ticket);
    }

    pub fn supports_extended_lighting(&self) -> bool {
        self.executor.supports_extended_lighting()
    }

    /// Binds the scene's light-function atlas texture and info buffer; id 0 means none.
    pub fn set_scene_light_function_atlas(&mut self, atlas: u32, info: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_light_function_atlas(id(atlas), id(info));
    }

    /// Creates or frees the per-row world-bounds buffer that occlusion tests bind.
    pub fn set_scene_bounds_enabled(&mut self, enabled: bool) {
        self.executor.set_scene_bounds_enabled(enabled);
    }

    /// Creates or frees the buffers behind occluded draws.
    pub fn set_scene_occlusion_draws_enabled(&mut self, enabled: bool) {
        self.executor.set_scene_occlusion_draws_enabled(enabled);
    }

    /// Bytes of the occluded draws' buffers; 0 while they are not enabled.
    pub fn scene_occlusion_draws_bytes(&self) -> u32 {
        self.executor.scene_occlusion_draws_bytes() as u32
    }

    /// Whether the device can run occluded draws (indirect draws with a first instance).
    pub fn supports_occlusion_draws(&self) -> bool {
        self.executor.supports_occlusion_draws()
    }

    /// Bytes of the world-bounds buffer; 0 while it is not enabled.
    pub fn scene_bounds_bytes(&self) -> u32 {
        self.executor.scene_bounds_bytes() as u32
    }

    /// Binds the scene's cloud shadow map; id 0 means none.
    pub fn set_scene_cloud_shadow(&mut self, map: u32) {
        self.executor.set_scene_cloud_shadow((map != 0).then_some(map));
    }

    /// Binds the scene's IES and cookie arrays, sampler and modifier buffer; id 0 means none.
    pub fn set_scene_light_modifiers(&mut self, ies: u32, cookie: u32, sampler: u32, info: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_light_modifiers(id(ies), id(cookie), id(sampler), id(info));
    }

    /// Binds the scene's multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table UBO; id 0 means none.
    pub fn set_reflection_probes(&mut self, pmrem_array: u32, table: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_reflection_probes(id(pmrem_array), id(table));
    }

    /// Binds the 3 typed shadow arrays (`@binding(2)` CSM `2d-array`, `@binding(22)` Spot `2d-array`,
    /// `@binding(23)` Point `cube-array`); id 0 restores the Reverse-Z `0.0` fallback.
    pub fn set_scene_shadow_arrays(&mut self, csm_tex_id: u32, spot_tex_id: u32, point_tex_id: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_shadow_arrays(id(csm_tex_id), id(spot_tex_id), id(point_tex_id));
    }

    /// Phase-1 compatibility wrapper forwarding single CSM shadow map binding to `set_scene_shadow_arrays`.
    pub fn set_scene_shadow_map(&mut self, tex_id: u32) {
        self.set_scene_shadow_arrays(tex_id, 0, 0);
    }

    /// Binds the Heitz 64x64 `rgba16float` LTC LUT textures (`@binding(24)` Lambert, `@binding(25)` GGX);
    /// id 0 restores the 1x1 identity fallback.
    pub fn set_scene_ltc_textures(&mut self, lambert_tex_id: u32, ggx_tex_id: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_ltc_textures(id(lambert_tex_id), id(ggx_tex_id));
    }

    /// Binds the inline planar reflection HDR texture (`@binding(26)`) and 112-byte
    /// `PlanarReflectionUniform` UBO (`@binding(27)`); id 0 restores disabled black fallbacks.
    pub fn set_scene_planar_reflection(&mut self, reflection_tex_id: u32, uniform_buf_id: u32) {
        let id = |value: u32| (value != 0).then_some(value);
        self.executor
            .set_scene_planar_reflection(id(reflection_tex_id), id(uniform_buf_id));
    }

    /// Uploads the 80-byte forward screen-shadow skylight uniform buffer (plus optional trailing
    /// 112-byte `SkyShPolynomial` payload when `bytes.len() > 80`).
    pub fn set_forward_screen_skylight(&mut self, bytes: &[u8]) {
        self.executor.set_forward_screen_skylight(bytes);
    }

    /// Uploads the 112-byte L2 `SkyShPolynomial` uniform for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`.
    pub fn set_forward_screen_sky_sh(&mut self, bytes: &[u8]) {
        self.executor.set_forward_screen_sky_sh(bytes);
    }

    /// Binds the active 2D environment prefilter texture for `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`;
    /// id 0 clears the explicit override.
    pub fn set_forward_screen_prefilter(&mut self, tex_id: u32) {
        self.executor
            .set_forward_screen_prefilter((tex_id != 0).then_some(tex_id));
    }

    /// Uploads deferred visible-surface indirection rows, previous-frame object transforms,
    /// and the 144-byte temporal view uniform.
    pub fn upload_visible_surface_data(
        &mut self,
        visible_surface_rows: &[u32],
        prev_objects_bytes: &[u8],
        temporal_view_bytes: &[u8],
    ) {
        self.executor.upload_visible_surface_data(
            visible_surface_rows,
            prev_objects_bytes,
            temporal_view_bytes,
        );
    }

    /// Arms or disarms visible-surface two-phase HZB culling (`bounds_mode = 0`).
    #[allow(clippy::too_many_arguments)]
    pub fn set_visible_surface_two_phase(
        &mut self,
        enabled: bool,
        width: u32,
        height: u32,
        curr_vp: &[f32],
        prev_vp: &[f32],
        reset_hzb: bool,
    ) {
        if !enabled || width == 0 || height == 0 || curr_vp.len() < 16 || prev_vp.len() < 16 {
            self.executor.set_visible_surface_two_phase(None);
            return;
        }
        let mut curr = [0.0f32; 16];
        let mut prev = [0.0f32; 16];
        curr.copy_from_slice(&curr_vp[..16]);
        prev.copy_from_slice(&prev_vp[..16]);
        self.executor
            .set_visible_surface_two_phase(Some(TwoPhaseHzbPending {
                width,
                height,
                curr_vp: curr,
                prev_vp: prev,
                reset_hzb,
                bounds_mode: 0,
                frustum_cull_enabled: true,
                require_visible_surface_target: true,
            }));
    }

    /// Uploads compute-only per-object temporal bounds (`bounds_mode = 1`) and arms two-phase HZB culling.
    #[allow(clippy::too_many_arguments)]
    pub fn upload_occlusion_culling_data(
        &mut self,
        object_bounds_bytes: &[u8],
        byte_len: u32,
        width: u32,
        height: u32,
        curr_vp: &[f32],
        prev_vp: &[f32],
        reset_hzb: bool,
        frustum_cull_enabled: bool,
    ) {
        let pending = if width > 0 && height > 0 && curr_vp.len() >= 16 && prev_vp.len() >= 16 {
            let mut curr = [0.0f32; 16];
            let mut prev = [0.0f32; 16];
            curr.copy_from_slice(&curr_vp[..16]);
            prev.copy_from_slice(&prev_vp[..16]);
            Some(TwoPhaseHzbPending {
                width,
                height,
                curr_vp: curr,
                prev_vp: prev,
                reset_hzb,
                bounds_mode: 1,
                frustum_cull_enabled,
                require_visible_surface_target: false,
            })
        } else {
            None
        };
        self.executor
            .upload_occlusion_culling_data(object_bounds_bytes, byte_len as usize, pending);
    }

    /// Resets HZB temporal history so the next frame runs conservative early visibility.
    pub fn reset_visible_surface_hzb(&mut self) {
        self.executor.reset_visible_surface_hzb();
    }

    pub fn scene_row_to_object_id_ptr(&self) -> *const u32 {
        self.core.scene.object_ids.as_ptr()
    }

    pub fn scene_row_to_object_id_len(&self) -> usize {
        self.core.scene.object_ids.len()
    }

    /// Returns `[width, height, mipCount]` of the committed `prev_hzb` pyramid, or `undefined`.
    pub fn hzb_prev_info(&self) -> Option<Vec<u32>> {
        self.executor
            .hzb_prev_info()
            .map(|info| vec![info.width, info.height, info.mip_count])
    }

    pub fn hzb_pyramid_memory_bytes(&self) -> f64 {
        self.executor.hzb_pyramid_memory_bytes() as f64
    }

    pub fn hzb_is_history_valid(&self) -> bool {
        self.executor.hzb_is_history_valid()
    }

    /// Starts async readback of the 4 atomic GPU cull counters; poll via `poll_read_buffer`.
    pub fn begin_hzb_read_cull_counters(&mut self) -> Result<u32, JsValue> {
        self.executor
            .begin_hzb_read_cull_counters()
            .map_err(map_exec_err)
    }

    /// Starts async readback of one `r32float` mip level of `prev_hzb`; poll via `poll_readback_ticket`.
    pub fn begin_hzb_read_prev_mip(&mut self, mip_level: u32) -> Result<u32, JsValue> {
        self.executor
            .begin_hzb_read_prev_mip(mip_level)
            .map_err(map_exec_err)
    }

    /// Writes tightly packed texels to one mip of one array layer of a kernel texture.
    pub fn write_texture_layer(
        &mut self,
        id: u32,
        mip_level: u32,
        layer: u32,
        bytes: &[u8],
    ) -> Result<(), JsValue> {
        self.executor
            .write_texture_layer(id, mip_level, layer, bytes)
            .map_err(map_exec_err)
    }

    /// Writes a sub-region of an owned texture.
    #[allow(clippy::too_many_arguments)]
    pub fn write_texture_region(
        &mut self,
        id: u32,
        bytes: &[u8],
        offset: u32,
        bytes_per_row: u32,
        rows_per_image: Option<u32>,
        origin_x: u32,
        origin_y: u32,
        origin_z: u32,
        width: u32,
        height: u32,
        depth_or_array_layers: u32,
    ) -> Result<(), JsValue> {
        self.executor
            .write_texture_region(
                id,
                bytes,
                u64::from(offset),
                bytes_per_row,
                rows_per_image,
                origin_x,
                origin_y,
                origin_z,
                width,
                height,
                depth_or_array_layers,
            )
            .map_err(map_exec_err)
    }

    pub fn destroy_texture(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_texture(id).map_err(map_core_err)?;
        self.executor.destroy_texture(id);
        Ok(())
    }

    pub fn create_dynamic_texture(
        &mut self,
        width: u32,
        height: u32,
        format_code: u8,
    ) -> Result<u32, JsValue> {
        let id = self
            .core
            .register_dynamic_texture(width, height, format_code)
            .map_err(map_core_err)?;
        self.executor
            .create_dynamic_texture(id, width, height, format_code);
        Ok(id)
    }

    pub fn upload_dynamic_texture(
        &mut self,
        id: u32,
        revision: u32,
        width: u32,
        height: u32,
        data: &[u8],
    ) -> Result<bool, JsValue> {
        let reallocated = self
            .core
            .update_dynamic_texture(id, revision, width, height)
            .map_err(map_core_err)?;
        self.executor
            .upload_dynamic_texture(id, width, height, reallocated, data)
            .map_err(map_exec_err)?;
        Ok(reallocated)
    }

    pub fn destroy_dynamic_texture(&mut self, id: u32) -> Result<(), JsValue> {
        self.core
            .destroy_dynamic_texture(id)
            .map_err(map_core_err)?;
        self.executor.destroy_dynamic_texture(id);
        Ok(())
    }

    pub fn create_buffer(
        &mut self,
        size: u32,
        usage: u32,
        data: Option<Vec<u8>>,
        label: Option<String>,
    ) -> Result<u32, JsValue> {
        let id = self.core.register_buffer(size).map_err(map_core_err)?;
        let desc = NativeBufferDesc { size, usage, label };
        self.executor.create_buffer(id, &desc, data.as_deref());
        Ok(id)
    }

    pub fn write_buffer(&mut self, id: u32, offset: u32, data: &[u8]) -> Result<(), JsValue> {
        self.core.validate_buffer(id).map_err(map_core_err)?;
        self.executor
            .write_buffer(id, offset as u64, data)
            .map_err(map_exec_err)
    }

    pub fn destroy_buffer(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_buffer(id).map_err(map_core_err)?;
        self.executor.destroy_buffer(id);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_sampler(
        &mut self,
        hash: u32,
        address_mode_u: Option<String>,
        address_mode_v: Option<String>,
        address_mode_w: Option<String>,
        mag_filter: Option<String>,
        min_filter: Option<String>,
        mipmap_filter: Option<String>,
        compare: Option<String>,
        label: Option<String>,
        max_anisotropy: Option<u16>,
    ) -> Result<u32, JsValue> {
        let id = self.core.register_sampler(hash).map_err(map_core_err)?;
        let desc = NativeSamplerDesc {
            mag_filter,
            min_filter,
            mipmap_filter,
            address_mode_u,
            address_mode_v,
            address_mode_w,
            compare,
            max_anisotropy,
            label,
        };
        self.executor.create_sampler(id, &desc);
        Ok(id)
    }

    pub fn destroy_sampler(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_sampler(id).map_err(map_core_err)?;
        self.executor.destroy_sampler(id);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_shader_program(
        &mut self,
        code: &str,
        vertex_entry_point: Option<String>,
        fragment_entry_point: Option<String>,
        compute_entry_point: Option<String>,
        layout_family_id: u32,
        vertex_layouts_json: Option<String>,
        color_formats_json: Option<String>,
        depth_format: Option<String>,
        sample_count: u32,
        blend_mode: Option<String>,
        primitive_topology: Option<String>,
        label: Option<String>,
        extra_state_json: Option<String>,
    ) -> Result<u32, JsValue> {
        let extra: JsExtraPipelineState = match extra_state_json {
            Some(ref s) if !s.is_empty() => serde_json::from_str(s)
                .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-bad-extra-state:{e}")))?,
            _ => JsExtraPipelineState::default(),
        };
        let vertex_buffer_layouts: Vec<NativeVertexBufferLayout> = match vertex_layouts_json {
            Some(ref s) if !s.is_empty() => serde_json::from_str(s)
                .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-bad-vertex-layout:{e}")))?,
            _ => Vec::new(),
        };
        let declared_color_formats = color_formats_json.is_some();
        let color_formats: Vec<String> = match color_formats_json {
            Some(ref s) if !s.is_empty() => serde_json::from_str(s)
                .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-bad-color-formats:{e}")))?,
            _ => Vec::new(),
        };
        let declared_color_targets = extra.color_targets.is_some();
        let color_targets = extra.color_targets.unwrap_or_default();

        let id = self
            .core
            .register_shader(layout_family_id)
            .map_err(map_core_err)?;
        let desc = NativeShaderProgramDesc {
            code: code.to_owned(),
            vertex_entry_point,
            fragment_entry_point,
            compute_entry_point,
            layout_family_id,
            custom_material_layout: extra.custom_material_layout,
            bind_group_layouts: extra.bind_group_layouts,
            vertex_buffer_layouts,
            no_color_targets: (declared_color_formats || declared_color_targets)
                && color_formats.is_empty()
                && color_targets.is_empty(),
            color_formats,
            color_targets,
            depth_format,
            depth_stencil: extra.depth_stencil,
            sample_count: sample_count.max(1),
            alpha_to_coverage: extra.alpha_to_coverage,
            blend_mode,
            blend_state: extra.blend_state,
            cull_mode: extra.cull_mode,
            front_face: extra.front_face,
            primitive_topology,
            max_vertex_stream_count: extra.max_vertex_stream_count,
            vertex_stream_mask: extra.vertex_stream_mask,
            label,
        };
        if let Err(err) = self.executor.register_shader_program(id, desc) {
            let _ = self.core.destroy_shader(id);
            return Err(map_exec_err(err));
        }
        if extra.prewarm_depth_only {
            self.executor.prewarm_depth_only_shader(id);
        }
        Ok(id)
    }

    pub fn destroy_shader_program(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_shader(id).map_err(map_core_err)?;
        self.executor.destroy_shader_program(id);
        Ok(())
    }

    /// Sets the `f64` camera-relative `TranslatedWorld` shift (`-cameraPos`) applied on CPU.
    pub fn set_pre_view_translation(&mut self, tx: f64, ty: f64, tz: f64) {
        self.executor.set_pre_view_translation(tx, ty, tz);
    }

    /// Registers an authoritative `f64` world-space origin for `object_id`.
    pub fn set_object_world_origin_f64(&mut self, object_id: u32, ox: f64, oy: f64, oz: f64) {
        self.executor
            .set_object_world_origin_f64(object_id, ox, oy, oz);
    }

    pub fn remove_object_world_origin_f64(&mut self, object_id: u32) {
        self.executor.remove_object_world_origin_f64(object_id);
    }

    /// Creates a material from the kernel contract's descriptor, serialized as on the native
    /// binding, so custom bindings and dynamic textures reach the executor.
    pub fn create_material(&mut self, desc_json: &str, param_bytes: &[u8]) -> Result<u32, JsValue> {
        let mut desc: NativeMaterialDesc = serde_json::from_str(desc_json)
            .map_err(|e| JsValue::from_str(&format!("kernel-wgpu-invalid-material-desc: {e}")))?;
        // Texture and sampler id 0 is the contract's "unset".
        for slot in [
            &mut desc.base_color_texture_id,
            &mut desc.normal_texture_id,
            &mut desc.metallic_roughness_texture_id,
            &mut desc.emissive_texture_id,
            &mut desc.occlusion_texture_id,
            &mut desc.sampler_id,
        ] {
            if *slot == Some(0) {
                *slot = None;
            }
        }
        let dynamic_tex_refs = desc
            .dynamic_texture_ids
            .iter()
            .map(|&id| {
                let generation = self
                    .core
                    .scene
                    .dynamic_textures
                    .get(id)
                    .map(|meta| meta.view_generation)
                    .unwrap_or(0);
                (id, generation)
            })
            .collect();
        let id = self
            .core
            .register_material(MaterialMeta {
                shader_program_id: desc.shader_program_id,
                layout_family_id: desc.layout_family_id as u16,
                render_state_bits: desc.render_state_bits,
                variant_flags: desc.variant_flags as u16,
                queue: desc.queue,
                param_bytes: param_bytes.to_vec(),
                param_dirty: false,
                dynamic_tex_refs,
                bind_group_generation: 1,
            })
            .map_err(map_core_err)?;
        self.executor.create_material(id, &desc, param_bytes);
        Ok(id)
    }

    pub fn update_material_params(&mut self, id: u32, param_bytes: &[u8]) -> Result<(), JsValue> {
        if let Ok(meta) = self.core.scene.materials.get_mut(id) {
            meta.param_bytes = param_bytes.to_vec();
            meta.param_dirty = false;
        }
        self.executor
            .update_material_params(id, param_bytes)
            .map_err(map_exec_err)
    }

    pub fn set_skin_joints(&mut self, slot_offset: u32, joint_matrices: &[f32]) -> Result<(), JsValue> {
        self.executor
            .upload_skin_joints(slot_offset, joint_matrices)
            .map_err(map_exec_err)
    }

    pub fn destroy_material(&mut self, id: u32) -> Result<(), JsValue> {
        self.core.destroy_material(id).map_err(map_core_err)?;
        self.executor.destroy_material(id);
        Ok(())
    }

    pub fn ensure_delta_buffer(&mut self, min_bytes: usize) -> *mut u8 {
        if self.delta_buf.len() < min_bytes {
            let next = min_bytes.next_power_of_two().max(64 * 1024);
            self.delta_buf.resize(next, 0);
        }
        self.delta_buf.as_mut_ptr()
    }

    pub fn delta_buffer_capacity(&self) -> usize {
        self.delta_buf.len()
    }

    pub fn commit_scene_delta_len(&mut self, byte_len: usize) -> Result<u32, JsValue> {
        let len = byte_len.min(self.delta_buf.len());
        self.core
            .commit_scene_delta(&self.delta_buf[..len])
            .map_err(map_core_err)
    }

    pub fn begin_frame(
        &mut self,
        frame_id: u32,
        surface_width: u32,
        surface_height: u32,
    ) -> Result<(), JsValue> {
        self.core
            .begin_frame(frame_id as u64, surface_width, surface_height)
            .map_err(map_core_err)
    }

    /// Closes the active frame without submitting it; see `KernelCore::abandon_frame`.
    pub fn abandon_frame(&mut self) {
        self.core.abandon_frame();
    }

    /// Opens a frame batch so subsequent `submit_frame_words` calls encode into one command
    /// encoder and submit once on `end_frame_batch`.
    pub fn begin_frame_batch(&mut self) {
        self.executor.begin_frame_batch();
    }

    /// Closes one frame batch level and flushes the batched command buffer when depth reaches 0.
    pub fn end_frame_batch(&mut self) {
        self.executor.end_frame_batch();
    }

    /// Aborts any open frame batch without submitting its recorded GPU commands, and invalidates
    /// incremental scene/material GPU upload caches so the retry frame re-uploads authoritative state.
    pub fn abort_frame_batch(&mut self) {
        self.executor.abort_frame_batch();
        self.core.scene.materials.for_each_live_mut(|_, mat| {
            mat.param_dirty = true;
        });
    }

    pub fn cull_vp_ptr(&mut self) -> *mut f32 {
        self.cull_vp_buf.as_mut_ptr()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn cull(
        &mut self,
        cam_x: f32,
        cam_y: f32,
        cam_z: f32,
        layer_mask: u32,
        flags: u32,
        lod_bias: f32,
    ) -> Result<u32, JsValue> {
        let params = CullParams {
            view_proj: self.cull_vp_buf,
            camera_pos: [cam_x, cam_y, cam_z],
            layer_mask,
            flags,
            lod_bias,
        };
        let rec = self.core.cull(&params).map_err(map_core_err)?;
        rec.write_summary(&mut self.cull_summary_words, &mut self.cull_lights_words);
        Ok(rec.cull_id)
    }

    pub fn cull_summary_ptr(&self) -> *const u32 {
        self.cull_summary_words.as_ptr()
    }

    pub fn cull_lights_ptr(&self) -> *const u32 {
        self.cull_lights_words.as_ptr()
    }

    pub fn ensure_cmd_buffer(&mut self, min_words: usize) -> *mut u32 {
        if self.cmd_buf.len() < min_words {
            let next = min_words.next_power_of_two().max(8192);
            self.cmd_buf.resize(next, 0);
        }
        self.cmd_buf.as_mut_ptr()
    }

    pub fn cmd_buffer_capacity(&self) -> usize {
        self.cmd_buf.len()
    }

    /// Mesh, material and queue triples from explicit loading requests. The frame
    /// just submitted supplies the target formats, never a guessed canvas format.
    pub fn prewarm_surface_pipelines(&mut self, words: &[u32]) -> u32 {
        let bindings = words.chunks_exact(3).filter_map(|row| {
            let queue = u16::try_from(row[2]).ok()?;
            Some((row[0], row[1], queue))
        });
        self.executor.prewarm_surface_bindings(
            &self.core.scene,
            &mut self.core.pso_table,
            bindings,
            false,
        )
    }

    /// Executes `RenderKernelCore::submit_frame` + `WgpuKernelExecutor::sync_scene_gpu_buffers`
    /// + `WgpuKernelExecutor::execute_physical_stream_with_target` in a single WASM call.
    pub fn submit_frame_words(
        &mut self,
        word_len: usize,
        uniform_data: &[u8],
    ) -> Result<u32, JsValue> {
        let len = word_len.min(self.cmd_buf.len());
        let stats = self
            .core
            .submit_frame(&self.cmd_buf[..len])
            .map_err(map_core_err)?;
        self.submitted_scene_draw_count = stats.submitted_scene_draw_count;
        self.submitted_triangle_count = stats.submitted_triangle_count;
        self.receipt_words = stats.receipt_words();

        self.executor
            .set_occlusion_plan(self.core.occlusion_slots, &self.core.occlusion_draws);
        self.executor
            .sync_scene_gpu_buffers(&mut self.core.scene, &self.core.draw_instance_rows);

        let executed = self
            .executor
            .execute_physical_stream_with_target(
                &self.core.resolved_phys_cmds,
                uniform_data,
                self.host_surface.as_ref().map(|(_, view)| view),
            )
            .map_err(map_exec_err)?;
        Ok(executed)
    }

    /// The first validation, out-of-memory or internal error the device reported since the
    /// last call. WebGPU delivers these after the submit that caused them, so the host reads
    /// this after each submit and reports it; the frame loop keeps running.
    pub fn take_device_error(&mut self) -> Option<String> {
        take_uncaptured_error()
    }

    pub fn resolved_cmds_ptr(&self) -> *const u32 {
        self.core.resolved_phys_cmds.as_ptr()
    }

    pub fn resolved_cmds_len(&self) -> usize {
        if self.capture_resolved {
            self.core.resolved_phys_cmds.len()
        } else {
            0
        }
    }

    pub fn receipt_ptr(&self) -> *const u32 {
        self.receipt_words.as_ptr()
    }

    pub fn submitted_scene_draw_count(&self) -> u32 {
        self.submitted_scene_draw_count
    }

    pub fn submitted_triangle_count(&self) -> f64 {
        self.submitted_triangle_count as f64
    }

    pub fn submitted_bitmap_ptr(&self) -> *const u32 {
        self.core.submitted_bitmap.as_ptr()
    }

    pub fn submitted_bitmap_len(&self) -> usize {
        self.core.submitted_bitmap.len()
    }

    pub fn object_count(&self) -> usize {
        self.core.scene.object_count()
    }

    /// Asks the device to report when everything submitted so far has finished; returns the
    /// serial `completed_work_serial` reaches then.
    pub fn begin_submitted_work_done(&mut self) -> u32 {
        self.executor.begin_submitted_work_done()
    }

    /// The highest `begin_submitted_work_done` serial whose work the device has finished.
    pub fn completed_work_serial(&mut self) -> u32 {
        self.executor.completed_work_serial()
    }

    /// Requests the map of a queued readback. Browser WebGPU resolves maps only between tasks,
    /// so the caller yields to the event loop and then polls.
    pub fn begin_readback_ticket(&mut self, ticket_id: u32) -> Result<(), JsValue> {
        self.executor
            .begin_readback_ticket(ticket_id)
            .map_err(map_exec_err)
    }

    /// Returns the readback's pixels, or `undefined` while its map is outstanding.
    pub fn poll_readback_ticket(&mut self, ticket_id: u32) -> Result<JsValue, JsValue> {
        let Some((width, height, format, pixels)) = self
            .executor
            .poll_readback_ticket(ticket_id)
            .map_err(map_exec_err)?
        else {
            return Ok(JsValue::UNDEFINED);
        };
        let obj = js_sys::Object::new();
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("width"), &JsValue::from(width));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("height"), &JsValue::from(height));
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("format"), &JsValue::from_str(&format));
        let arr = js_sys::Uint8Array::from(pixels.as_slice());
        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("pixels"), &arr);
        Ok(obj.into())
    }

    /// Cancels and destroys all pending texture and buffer readbacks.
    pub fn abort_in_flight_readbacks(&mut self) {
        self.executor.abort_in_flight_readbacks();
    }

    /// Discards a single pending readback ticket and destroys its staging buffer.
    pub fn discard_readback_ticket(&mut self, ticket_id: u32) {
        self.executor.discard_readback_ticket(ticket_id);
    }

    /// Copies a GPU buffer into a staging buffer and initiates async mapping; returns a ticket id.
    pub fn begin_read_buffer(&mut self, id: u32, size: u32) -> Result<u32, JsValue> {
        self.core.validate_buffer(id).map_err(map_core_err)?;
        self.executor
            .begin_read_buffer(id, u64::from(size))
            .map_err(map_exec_err)
    }

    /// Returns the mapped buffer bytes as `Uint8Array`, or `undefined` while still mapping.
    pub fn poll_read_buffer(&mut self, ticket_id: u32) -> Result<JsValue, JsValue> {
        let Some(bytes) = self
            .executor
            .poll_read_buffer(ticket_id)
            .map_err(map_exec_err)?
        else {
            return Ok(JsValue::UNDEFINED);
        };
        Ok(js_sys::Uint8Array::from(bytes.as_slice()).into())
    }
}

/// Exposes the render-wasm linear WebAssembly.Memory for zero-copy TypedArray views in JS.
#[wasm_bindgen(js_name = kernelWasmMemory)]
pub fn kernel_wasm_memory() -> JsValue {
    wasm_bindgen::memory()
}
