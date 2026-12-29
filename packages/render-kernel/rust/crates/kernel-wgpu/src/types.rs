//! Data types, descriptors, and error enums for the native wgpu RenderKernel backend.

use forgeax_render_kernel_core::cull::VisibleLightSummary;

#[derive(Debug, Clone)]
pub enum NativeKernelError {
    AdapterUnavailable,
    DeviceCreation(String),
    CoreError(String),
    SceneDeltaRejected(&'static str),
    MalformedPhysicalStream(String),
    ResourceNotFound(String),
    ReadbackFailed(String),
    SurfaceError(String),
    ChannelClosed,
}

impl std::fmt::Display for NativeKernelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AdapterUnavailable => write!(f, "no native wgpu adapter available"),
            Self::DeviceCreation(msg) => write!(f, "wgpu device creation failed: {msg}"),
            Self::SceneDeltaRejected(code) => write!(f, "scene delta rejected: {code}"),
            Self::CoreError(msg) => write!(f, "render kernel core error: {msg}"),
            Self::MalformedPhysicalStream(msg) => write!(f, "malformed physical stream: {msg}"),
            Self::ResourceNotFound(msg) => write!(f, "resource not found: {msg}"),
            Self::ReadbackFailed(msg) => write!(f, "texture readback failed: {msg}"),
            Self::SurfaceError(msg) => write!(f, "native surface error: {msg}"),
            Self::ChannelClosed => write!(f, "dedicated native render thread channel closed"),
        }
    }
}

impl std::error::Error for NativeKernelError {}

mod wire_descriptors {
    use serde::Deserialize;

    fn default_queue() -> u16 {
        2000
    }

    fn default_one() -> u32 {
        1
    }

    #[derive(Debug, Clone, Copy, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsSubmeshDesc {
        #[serde(default)]
        pub first_index: u32,
        #[serde(default)]
        pub index_count: u32,
        #[serde(default)]
        pub base_vertex: i32,
        #[serde(default)]
        pub first_vertex: u32,
        #[serde(default)]
        pub vertex_count: u32,
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[derive(Debug, Clone, Copy, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMeshCardBounds {
        pub min: [f32; 3],
        pub max: [f32; 3],
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[derive(Debug, Clone, Copy, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMeshCardProjection {
        pub origin: [f32; 3],
        pub u: [f32; 3],
        pub v: [f32; 3],
        pub n: [f32; 3],
        pub width: f32,
        pub height: f32,
        pub depth: f32,
        #[serde(default)]
        pub is_split_layer: Option<bool>,
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMeshCardLayout {
        pub bounds: JsMeshCardBounds,
        #[serde(default)]
        pub cards: Vec<JsMeshCardProjection>,
        #[serde(default)]
        pub mostly_two_sided: bool,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMeshDesc {
        pub vertex_layout_id: u32,
        pub vertex_count: u32,
        pub index_count: u32,
        #[serde(default)]
        pub is_uint32_index: bool,
        #[serde(default)]
        pub topology: u8,
        #[serde(default)]
        pub submeshes: Vec<JsSubmeshDesc>,
        #[serde(default)]
        pub vertex_streams: Vec<JsMeshVertexStreamDesc>,
        pub label: Option<String>,
        #[cfg(not(any(
            target_arch = "wasm32",
            feature = "wasm-webgl",
            feature = "wasm-webgpu"
        )))]
        #[serde(default)]
        pub card_layout: Option<JsMeshCardLayout>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsTextureDesc {
        pub width: u32,
        pub height: u32,
        #[serde(rename = "format")]
        pub format_code: u8,
        #[serde(default)]
        pub usage: u32,
        #[serde(default = "default_one")]
        pub mip_level_count: u32,
        #[serde(default = "default_one")]
        pub array_layer_count: u32,
        #[serde(default = "default_one")]
        pub sample_count: u32,
        #[serde(default)]
        pub dimension: Option<String>,
        #[serde(default)]
        pub update_texture_id: Option<u32>,
        #[serde(default)]
        pub prefilter_env_cubemap: bool,
        #[serde(default)]
        pub prefilter_blur_sigma: f32,
        pub label: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsBufferDesc {
        pub size: u32,
        pub usage: u32,
        pub label: Option<String>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsSamplerDesc {
        pub mag_filter: Option<String>,
        pub min_filter: Option<String>,
        pub mipmap_filter: Option<String>,
        pub address_mode_u: Option<String>,
        pub address_mode_v: Option<String>,
        pub address_mode_w: Option<String>,
        pub compare: Option<String>,
        #[serde(default)]
        pub max_anisotropy: Option<u16>,
        pub label: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize, PartialEq, Eq, Hash)]
    #[serde(rename_all = "camelCase")]
    pub struct JsVertexAttribute {
        pub format: String,
        pub offset: u64,
        pub shader_location: u32,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsVertexBufferLayout {
        pub array_stride: u64,
        pub step_mode: Option<String>,
        pub attributes: Vec<JsVertexAttribute>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMeshVertexStreamDesc {
        pub offset: u64,
        pub size: u64,
        pub array_stride: u64,
        pub attributes: Vec<JsVertexAttribute>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsBlendComponent {
        #[serde(default)]
        pub operation: Option<String>,
        #[serde(default)]
        pub src_factor: Option<String>,
        #[serde(default)]
        pub dst_factor: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsBlendState {
        pub color: JsBlendComponent,
        pub alpha: JsBlendComponent,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsColorTargetDesc {
        pub format: String,
        #[serde(default)]
        pub blend_mode: Option<String>,
        #[serde(default)]
        pub blend_state: Option<JsBlendState>,
        #[serde(default)]
        pub write_mask: Option<u32>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsStencilFaceState {
        #[serde(default)]
        pub compare: Option<String>,
        #[serde(default)]
        pub fail_op: Option<String>,
        #[serde(default)]
        pub depth_fail_op: Option<String>,
        #[serde(default)]
        pub pass_op: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsDepthStencilDesc {
        pub format: String,
        #[serde(default)]
        pub depth_write_enabled: Option<bool>,
        #[serde(default)]
        pub depth_compare: Option<String>,
        #[serde(default)]
        pub depth_bias: Option<i32>,
        #[serde(default)]
        pub depth_bias_slope_scale: Option<f32>,
        #[serde(default)]
        pub depth_bias_clamp: Option<f32>,
        #[serde(default)]
        pub stencil_front: Option<JsStencilFaceState>,
        #[serde(default)]
        pub stencil_back: Option<JsStencilFaceState>,
        #[serde(default)]
        pub stencil_read_mask: Option<u32>,
        #[serde(default)]
        pub stencil_write_mask: Option<u32>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsCustomMaterialLayoutEntry {
        pub binding: u32,
        pub visibility: String,
        pub kind: String,
    }

    /// One entry of a program's declared bind group layout, in WebGPU's
    /// `GPUBindGroupLayoutEntry` shape. Exactly one of the four members is present.
    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsBindGroupLayoutEntry {
        pub binding: u32,
        /// `GPUShaderStage` flags. Absent: every stage of the program.
        #[serde(default)]
        pub visibility: Option<u32>,
        #[serde(default)]
        pub buffer: Option<JsLayoutBuffer>,
        #[serde(default)]
        pub sampler: Option<JsLayoutSampler>,
        #[serde(default)]
        pub texture: Option<JsLayoutTexture>,
        #[serde(default)]
        pub storage_texture: Option<JsLayoutStorageTexture>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsLayoutBuffer {
        /// `uniform` (default), `storage` or `read-only-storage`.
        #[serde(default, rename = "type")]
        pub ty: Option<String>,
        #[serde(default)]
        pub has_dynamic_offset: bool,
        #[serde(default)]
        pub min_binding_size: Option<u64>,
        #[serde(default)]
        pub size: Option<u64>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsLayoutSampler {
        /// `filtering` (default), `non-filtering` or `comparison`.
        #[serde(default, rename = "type")]
        pub ty: Option<String>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsLayoutTexture {
        /// `float` (default), `unfilterable-float`, `depth`, `sint` or `uint`.
        #[serde(default)]
        pub sample_type: Option<String>,
        #[serde(default)]
        pub view_dimension: Option<String>,
        #[serde(default)]
        pub multisampled: Option<bool>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsLayoutStorageTexture {
        /// `write-only` (default), `read-only`, `read-write` or native `atomic`.
        #[serde(default)]
        pub access: Option<String>,
        pub format: String,
        #[serde(default)]
        pub view_dimension: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsCustomMaterialBinding {
        pub binding: u32,
        pub kind: String,
        #[serde(default)]
        pub texture_id: Option<u32>,
        #[serde(default)]
        pub cube_view: Option<bool>,
        /// Id of an imported external texture, for bindings of kind `external-texture`.
        #[serde(default)]
        pub external_id: Option<u32>,
        #[serde(default)]
        pub sampler_id: Option<u32>,
        #[serde(default)]
        pub buffer_id: Option<u32>,
        #[serde(default)]
        pub offset: Option<u64>,
        #[serde(default)]
        pub size: Option<u64>,
    }

    #[derive(Debug, Clone, Default, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsShaderProgramDesc {
        pub code: String,
        pub vertex_entry_point: Option<String>,
        pub fragment_entry_point: Option<String>,
        pub compute_entry_point: Option<String>,
        pub layout_family_id: u32,
        #[serde(default)]
        pub custom_material_layout: Option<Vec<JsCustomMaterialLayoutEntry>>,
        /// Declared layout of every bind group, for programs outside the scene layout family.
        /// Absent: the pipeline derives its layout from the bindings its entry points
        /// statically use.
        #[serde(default)]
        pub bind_group_layouts: Option<Vec<Vec<JsBindGroupLayoutEntry>>>,
        #[serde(default)]
        pub vertex_buffer_layouts: Vec<JsVertexBufferLayout>,
        #[serde(default)]
        pub color_formats: Vec<String>,
        #[serde(default)]
        pub color_targets: Vec<JsColorTargetDesc>,
        /// The program declared an empty colour list: it writes depth only. An absent list
        /// instead means the default single target.
        #[serde(default)]
        pub no_color_targets: bool,
        pub depth_format: Option<String>,
        #[serde(default)]
        pub depth_stencil: Option<JsDepthStencilDesc>,
        #[serde(default = "default_one")]
        pub sample_count: u32,
        #[serde(default)]
        pub alpha_to_coverage: Option<bool>,
        #[serde(default)]
        pub blend_mode: Option<String>,
        #[serde(default)]
        pub blend_state: Option<JsBlendState>,
        #[serde(default)]
        pub cull_mode: Option<String>,
        #[serde(default)]
        pub front_face: Option<String>,
        #[serde(default)]
        pub primitive_topology: Option<String>,
        #[serde(default)]
        pub max_vertex_stream_count: Option<u32>,
        #[serde(default)]
        pub vertex_stream_mask: Option<u32>,
        pub label: Option<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct JsMaterialDesc {
        pub shader_program_id: u32,
        pub layout_family_id: u32,
        pub render_state_bits: u32,
        #[serde(default)]
        pub variant_flags: u32,
        #[serde(default = "default_queue")]
        pub queue: u16,
        #[serde(default)]
        pub base_color_texture_id: Option<u32>,
        #[serde(default)]
        pub normal_texture_id: Option<u32>,
        #[serde(default)]
        pub metallic_roughness_texture_id: Option<u32>,
        #[serde(default)]
        pub emissive_texture_id: Option<u32>,
        #[serde(default)]
        pub occlusion_texture_id: Option<u32>,
        #[serde(default)]
        pub sampler_id: Option<u32>,
        #[serde(default)]
        pub dynamic_texture_ids: Vec<u32>,
        #[serde(default)]
        pub custom_bindings: Vec<JsCustomMaterialBinding>,
        pub label: Option<String>,
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use wire_descriptors::{
    JsMeshCardBounds as NativeMeshCardBounds, JsMeshCardLayout as NativeMeshCardLayout,
    JsMeshCardProjection as NativeMeshCardProjection,
};

// The JS wire names also appear in serde validation errors. Native callers use the same values.
pub use wire_descriptors::{
    JsBlendComponent as NativeBlendComponent, JsBlendState as NativeBlendState,
    JsBufferDesc as NativeBufferDesc, JsColorTargetDesc as NativeColorTargetDesc,
    JsBindGroupLayoutEntry as NativeBindGroupLayoutEntry,
    JsCustomMaterialBinding as NativeCustomMaterialBinding,
    JsCustomMaterialLayoutEntry as NativeCustomMaterialLayoutEntry,
    JsDepthStencilDesc as NativeDepthStencilDesc, JsMaterialDesc as NativeMaterialDesc,
    JsMeshDesc as NativeMeshDesc, JsSamplerDesc as NativeSamplerDesc,
    JsShaderProgramDesc as NativeShaderProgramDesc, JsStencilFaceState as NativeStencilFaceState,
    JsSubmeshDesc as NativeSubmeshDesc,
    JsTextureDesc as NativeTextureDesc, JsVertexAttribute as NativeVertexAttribute,
    JsMeshVertexStreamDesc as NativeMeshVertexStreamDesc,
    JsVertexBufferLayout as NativeVertexBufferLayout,
};

#[cfg(test)]
pub(crate) use wire_descriptors::JsLayoutStorageTexture as NativeLayoutStorageTexture;

#[derive(Debug, Clone)]
pub struct NativeCullRequest {
    pub view_proj: [f32; 16],
    pub camera_pos: [f32; 3],
    pub layer_mask: u32,
    pub flags: u32,
    pub lod_bias: f32,
}

#[derive(Debug, Clone)]
pub struct NativeCullSummary {
    pub cull_id: u32,
    pub candidate_count: u32,
    pub visible_opaque_count: u32,
    pub visible_masked_count: u32,
    pub visible_transparent_count: u32,
    pub visible_shadow_caster_count: u32,
    pub visible_bounds_min: [f32; 3],
    pub visible_bounds_max: [f32; 3],
    pub visible_lights: Vec<VisibleLightSummary>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFrameReceipt {
    pub frame_id: u64,
    pub scene_revision: u32,
    pub submitted_pass_count: u32,
    pub merged_pass_count: u32,
    pub submitted_draw_count: u32,
    pub submitted_scene_draw_count: u32,
    pub submitted_triangle_count: u64,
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
    pub resolved_physical_commands: Vec<u32>,
    pub submitted_bitmap: Vec<u32>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeThreadStats {
    pub submitted_frames: u64,
    pub completed_frames: u64,
    pub last_completed_frame_id: u64,
    pub in_flight_frames: u64,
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
    pub last_pass_count: u32,
    pub last_draw_count: u32,
    pub last_scene_draw_count: u32,
    pub last_triangle_count: u64,
    pub vello_ui_raster_count: u64,
    pub gpu_mesh_count: u32,
    pub gpu_texture_count: u32,
    pub gpu_material_count: u32,
    pub gpu_pool_texture_count: u32,
    pub frame_bg_cache_len: u32,
    pub dirty_rows_uploaded: u64,
    pub dirty_range_writes: u64,
    pub material_uploads: u64,
    pub surface_presents: u64,
    pub gpu_memory_bytes: u64,
    pub pool_memory_bytes: u64,
    pub peak_mesh_retiring_bytes: u64,
    pub device_generation: u64,
    pub recovery_count: u64,
    pub surface_format: Option<String>,
    pub adapter_name: String,
    pub backend_name: String,
    pub adapter_driver: String,
    pub adapter_driver_info: String,
    pub texture_compression_bc: bool,
    pub texture_compression_etc2: bool,
    pub texture_compression_astc: bool,
    pub timestamp_query: bool,
    pub timestamp_period_ns: f32,
    pub max_texture_array_layers: u32,
    pub shader_f16: bool,
    pub ray_query: bool,
    pub texture_atomic64: bool,
    pub float16_storage_load_mask: u32,
    pub max_blas_primitive_count: u32,
    pub supports_fused_native_ui_bg: bool,
    pub max_blas_geometry_count: u32,
    pub max_tlas_instance_count: u32,
    pub rt_blas_count: u32,
    pub rt_compacted_blas_count: u32,
    pub rt_tlas_instance_count: u32,
    pub rt_far_field_instance_count: u32,
    pub rt_triangle_count: u32,
    #[cfg(not(target_arch = "wasm32"))]
    pub surface_cache: crate::surface_cache::SurfaceCacheStats,
    pub skinned_rt: crate::rt_skinning::SkinnedRtStats,
}

pub(crate) const TEXTURE_FORMAT_R64_UINT: u8 = 43;

pub fn decode_format_code(code: u8) -> wgpu::TextureFormat {
    match code {
        1 => wgpu::TextureFormat::Rgba8Unorm,
        2 => wgpu::TextureFormat::Rgba8UnormSrgb,
        3 => wgpu::TextureFormat::Bgra8Unorm,
        4 => wgpu::TextureFormat::Bgra8UnormSrgb,
        5 => wgpu::TextureFormat::Rgba16Float,
        6 => wgpu::TextureFormat::Depth32Float,
        7 => wgpu::TextureFormat::Rg11b10Ufloat,
        8 => wgpu::TextureFormat::R8Unorm,
        9 => wgpu::TextureFormat::Rg8Unorm,
        10 => wgpu::TextureFormat::R16Float,
        11 => wgpu::TextureFormat::Rg16Float,
        12 => wgpu::TextureFormat::R32Float,
        13 => wgpu::TextureFormat::Rgba32Float,
        14 => wgpu::TextureFormat::Depth24Plus,
        15 => wgpu::TextureFormat::Depth24PlusStencil8,
        16 => wgpu::TextureFormat::Rgb10a2Unorm,
        17 => wgpu::TextureFormat::Rg32Float,
        18 => wgpu::TextureFormat::Bc7RgbaUnorm,
        19 => wgpu::TextureFormat::Bc7RgbaUnormSrgb,
        20 => wgpu::TextureFormat::Bc5RgUnorm,
        21 => wgpu::TextureFormat::Bc4RUnorm,
        22 => wgpu::TextureFormat::Bc6hRgbUfloat,
        23 => wgpu::TextureFormat::Etc2Rgba8Unorm,
        24 => wgpu::TextureFormat::Etc2Rgba8UnormSrgb,
        25 => wgpu::TextureFormat::EacR11Unorm,
        26 => wgpu::TextureFormat::EacRg11Unorm,
        27 => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B4x4,
            channel: wgpu::AstcChannel::Unorm,
        },
        28 => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B4x4,
            channel: wgpu::AstcChannel::UnormSrgb,
        },
        29 => wgpu::TextureFormat::Bc1RgbaUnorm,
        30 => wgpu::TextureFormat::Bc1RgbaUnormSrgb,
        31 => wgpu::TextureFormat::Bc2RgbaUnorm,
        32 => wgpu::TextureFormat::Bc2RgbaUnormSrgb,
        33 => wgpu::TextureFormat::Bc3RgbaUnorm,
        34 => wgpu::TextureFormat::Bc3RgbaUnormSrgb,
        35 => wgpu::TextureFormat::Etc2Rgb8Unorm,
        36 => wgpu::TextureFormat::Etc2Rgb8UnormSrgb,
        37 => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            channel: wgpu::AstcChannel::Unorm,
        },
        38 => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            channel: wgpu::AstcChannel::UnormSrgb,
        },
        39 => wgpu::TextureFormat::Depth32FloatStencil8,
        40 => wgpu::TextureFormat::R32Uint,
        41 => wgpu::TextureFormat::Rg32Uint,
        42 => wgpu::TextureFormat::Rgba32Uint,
        TEXTURE_FORMAT_R64_UINT => wgpu::TextureFormat::R64Uint,
        _ => wgpu::TextureFormat::Rgba8Unorm,
    }
}

pub fn parse_texture_format(name: &str) -> wgpu::TextureFormat {
    match name {
        "rgba8unorm" => wgpu::TextureFormat::Rgba8Unorm,
        "rgba8unorm-srgb" => wgpu::TextureFormat::Rgba8UnormSrgb,
        "bgra8unorm" => wgpu::TextureFormat::Bgra8Unorm,
        "bgra8unorm-srgb" => wgpu::TextureFormat::Bgra8UnormSrgb,
        "rgba16float" => wgpu::TextureFormat::Rgba16Float,
        "rgba32float" => wgpu::TextureFormat::Rgba32Float,
        "rg11b10ufloat" => wgpu::TextureFormat::Rg11b10Ufloat,
        "rgb10a2unorm" => wgpu::TextureFormat::Rgb10a2Unorm,
        "depth32float" => wgpu::TextureFormat::Depth32Float,
        "depth24plus" => wgpu::TextureFormat::Depth24Plus,
        "depth24plus-stencil8" => wgpu::TextureFormat::Depth24PlusStencil8,
        "depth32float-stencil8" => wgpu::TextureFormat::Depth32FloatStencil8,
        "r8unorm" => wgpu::TextureFormat::R8Unorm,
        "rg8unorm" => wgpu::TextureFormat::Rg8Unorm,
        "r16float" => wgpu::TextureFormat::R16Float,
        "r16unorm" => wgpu::TextureFormat::R16Unorm,
        "r16snorm" => wgpu::TextureFormat::R16Snorm,
        "rg16float" => wgpu::TextureFormat::Rg16Float,
        "r32float" => wgpu::TextureFormat::R32Float,
        "rg32float" => wgpu::TextureFormat::Rg32Float,
        "r32uint" => wgpu::TextureFormat::R32Uint,
        "rg32uint" => wgpu::TextureFormat::Rg32Uint,
        "r64uint" => wgpu::TextureFormat::R64Uint,
        "rgba32uint" => wgpu::TextureFormat::Rgba32Uint,
        "bc7-rgba-unorm" => wgpu::TextureFormat::Bc7RgbaUnorm,
        "bc7-rgba-unorm-srgb" => wgpu::TextureFormat::Bc7RgbaUnormSrgb,
        "bc5-rg-unorm" => wgpu::TextureFormat::Bc5RgUnorm,
        "bc4-r-unorm" => wgpu::TextureFormat::Bc4RUnorm,
        "bc6h-rgb-ufloat" => wgpu::TextureFormat::Bc6hRgbUfloat,
        "etc2-rgba8unorm" => wgpu::TextureFormat::Etc2Rgba8Unorm,
        "etc2-rgba8unorm-srgb" => wgpu::TextureFormat::Etc2Rgba8UnormSrgb,
        "eac-r11unorm" => wgpu::TextureFormat::EacR11Unorm,
        "eac-rg11unorm" => wgpu::TextureFormat::EacRg11Unorm,
        "astc-4x4-unorm" => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B4x4,
            channel: wgpu::AstcChannel::Unorm,
        },
        "astc-4x4-unorm-srgb" => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B4x4,
            channel: wgpu::AstcChannel::UnormSrgb,
        },
        "bc1-rgba-unorm" => wgpu::TextureFormat::Bc1RgbaUnorm,
        "bc1-rgba-unorm-srgb" => wgpu::TextureFormat::Bc1RgbaUnormSrgb,
        "bc2-rgba-unorm" => wgpu::TextureFormat::Bc2RgbaUnorm,
        "bc2-rgba-unorm-srgb" => wgpu::TextureFormat::Bc2RgbaUnormSrgb,
        "bc3-rgba-unorm" => wgpu::TextureFormat::Bc3RgbaUnorm,
        "bc3-rgba-unorm-srgb" => wgpu::TextureFormat::Bc3RgbaUnormSrgb,
        "etc2-rgb8unorm" => wgpu::TextureFormat::Etc2Rgb8Unorm,
        "etc2-rgb8unorm-srgb" => wgpu::TextureFormat::Etc2Rgb8UnormSrgb,
        "astc-6x6-unorm" => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            channel: wgpu::AstcChannel::Unorm,
        },
        "astc-6x6-unorm-srgb" => wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            channel: wgpu::AstcChannel::UnormSrgb,
        },
        _ => wgpu::TextureFormat::Rgba8Unorm,
    }
}

pub fn format_to_webgpu_str(format: wgpu::TextureFormat) -> &'static str {
    match format {
        wgpu::TextureFormat::Rgba8Unorm => "rgba8unorm",
        wgpu::TextureFormat::Rgba8UnormSrgb => "rgba8unorm-srgb",
        wgpu::TextureFormat::Bgra8Unorm => "bgra8unorm",
        wgpu::TextureFormat::Bgra8UnormSrgb => "bgra8unorm-srgb",
        wgpu::TextureFormat::Rgba16Float => "rgba16float",
        wgpu::TextureFormat::Rgba32Float => "rgba32float",
        wgpu::TextureFormat::Rg11b10Ufloat => "rg11b10ufloat",
        wgpu::TextureFormat::Rgb10a2Unorm => "rgb10a2unorm",
        wgpu::TextureFormat::Depth32Float => "depth32float",
        wgpu::TextureFormat::Depth24Plus => "depth24plus",
        wgpu::TextureFormat::Depth24PlusStencil8 => "depth24plus-stencil8",
        wgpu::TextureFormat::Depth32FloatStencil8 => "depth32float-stencil8",
        wgpu::TextureFormat::R8Unorm => "r8unorm",
        wgpu::TextureFormat::Rg8Unorm => "rg8unorm",
        wgpu::TextureFormat::R16Float => "r16float",
        wgpu::TextureFormat::R16Unorm => "r16unorm",
        wgpu::TextureFormat::R16Snorm => "r16snorm",
        wgpu::TextureFormat::Rg16Float => "rg16float",
        wgpu::TextureFormat::R32Float => "r32float",
        wgpu::TextureFormat::Rg32Float => "rg32float",
        wgpu::TextureFormat::R32Uint => "r32uint",
        wgpu::TextureFormat::Rg32Uint => "rg32uint",
        wgpu::TextureFormat::R64Uint => "r64uint",
        wgpu::TextureFormat::Rgba32Uint => "rgba32uint",
        wgpu::TextureFormat::Bc7RgbaUnorm => "bc7-rgba-unorm",
        wgpu::TextureFormat::Bc7RgbaUnormSrgb => "bc7-rgba-unorm-srgb",
        wgpu::TextureFormat::Bc6hRgbUfloat => "bc6h-rgb-ufloat",
        wgpu::TextureFormat::Bc5RgUnorm => "bc5-rg-unorm",
        wgpu::TextureFormat::Bc4RUnorm => "bc4-r-unorm",
        wgpu::TextureFormat::Bc1RgbaUnorm => "bc1-rgba-unorm",
        wgpu::TextureFormat::Bc1RgbaUnormSrgb => "bc1-rgba-unorm-srgb",
        wgpu::TextureFormat::Bc2RgbaUnorm => "bc2-rgba-unorm",
        wgpu::TextureFormat::Bc2RgbaUnormSrgb => "bc2-rgba-unorm-srgb",
        wgpu::TextureFormat::Bc3RgbaUnorm => "bc3-rgba-unorm",
        wgpu::TextureFormat::Bc3RgbaUnormSrgb => "bc3-rgba-unorm-srgb",
        wgpu::TextureFormat::Etc2Rgb8Unorm => "etc2-rgb8unorm",
        wgpu::TextureFormat::Etc2Rgb8UnormSrgb => "etc2-rgb8unorm-srgb",
        wgpu::TextureFormat::Etc2Rgba8Unorm => "etc2-rgba8unorm",
        wgpu::TextureFormat::Etc2Rgba8UnormSrgb => "etc2-rgba8unorm-srgb",
        wgpu::TextureFormat::EacR11Unorm => "eac-r11unorm",
        wgpu::TextureFormat::EacRg11Unorm => "eac-rg11unorm",
        wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            channel: wgpu::AstcChannel::UnormSrgb,
        } => "astc-6x6-unorm-srgb",
        wgpu::TextureFormat::Astc {
            block: wgpu::AstcBlock::B6x6,
            ..
        } => "astc-6x6-unorm",
        wgpu::TextureFormat::Astc {
            channel: wgpu::AstcChannel::UnormSrgb,
            ..
        } => "astc-4x4-unorm-srgb",
        wgpu::TextureFormat::Astc { .. } => "astc-4x4-unorm",
        _ => "rgba8unorm",
    }
}

pub fn bytes_per_pixel(format: wgpu::TextureFormat) -> u32 {
    match format {
        wgpu::TextureFormat::R8Unorm => 1,
        wgpu::TextureFormat::Rg8Unorm
        | wgpu::TextureFormat::R16Float
        | wgpu::TextureFormat::R16Unorm
        | wgpu::TextureFormat::R16Snorm => 2,
        wgpu::TextureFormat::Rgba8Unorm
        | wgpu::TextureFormat::Rgba8UnormSrgb
        | wgpu::TextureFormat::Bgra8Unorm
        | wgpu::TextureFormat::Bgra8UnormSrgb
        | wgpu::TextureFormat::Rg11b10Ufloat
        | wgpu::TextureFormat::Rgb10a2Unorm
        | wgpu::TextureFormat::R32Float
        | wgpu::TextureFormat::R32Uint
        | wgpu::TextureFormat::Rg16Float
        | wgpu::TextureFormat::Depth32Float
        | wgpu::TextureFormat::Depth24Plus
        | wgpu::TextureFormat::Depth24PlusStencil8 => 4,
        wgpu::TextureFormat::Rgba16Float
        | wgpu::TextureFormat::Rg32Float
        | wgpu::TextureFormat::Rg32Uint
        | wgpu::TextureFormat::R64Uint
        | wgpu::TextureFormat::Depth32FloatStencil8 => 8,
        wgpu::TextureFormat::Rgba32Float | wgpu::TextureFormat::Rgba32Uint => 16,
        _ => 4,
    }
}

pub fn parse_vertex_format(name: &str) -> wgpu::VertexFormat {
    match name {
        "float32" => wgpu::VertexFormat::Float32,
        "float32x2" => wgpu::VertexFormat::Float32x2,
        "float32x3" => wgpu::VertexFormat::Float32x3,
        "float32x4" => wgpu::VertexFormat::Float32x4,
        "uint32" => wgpu::VertexFormat::Uint32,
        "uint32x2" => wgpu::VertexFormat::Uint32x2,
        "uint32x3" => wgpu::VertexFormat::Uint32x3,
        "uint32x4" => wgpu::VertexFormat::Uint32x4,
        "sint32" => wgpu::VertexFormat::Sint32,
        "sint32x2" => wgpu::VertexFormat::Sint32x2,
        "sint32x3" => wgpu::VertexFormat::Sint32x3,
        "sint32x4" => wgpu::VertexFormat::Sint32x4,
        "uint8x2" => wgpu::VertexFormat::Uint8x2,
        "uint8x4" => wgpu::VertexFormat::Uint8x4,
        "sint8x2" => wgpu::VertexFormat::Sint8x2,
        "sint8x4" => wgpu::VertexFormat::Sint8x4,
        "unorm8x2" => wgpu::VertexFormat::Unorm8x2,
        "unorm8x4" => wgpu::VertexFormat::Unorm8x4,
        "snorm8x2" => wgpu::VertexFormat::Snorm8x2,
        "snorm8x4" => wgpu::VertexFormat::Snorm8x4,
        "uint16x2" => wgpu::VertexFormat::Uint16x2,
        "uint16x4" => wgpu::VertexFormat::Uint16x4,
        "sint16x2" => wgpu::VertexFormat::Sint16x2,
        "sint16x4" => wgpu::VertexFormat::Sint16x4,
        "unorm16x2" => wgpu::VertexFormat::Unorm16x2,
        "unorm16x4" => wgpu::VertexFormat::Unorm16x4,
        "snorm16x2" => wgpu::VertexFormat::Snorm16x2,
        "snorm16x4" => wgpu::VertexFormat::Snorm16x4,
        "float16x2" => wgpu::VertexFormat::Float16x2,
        "float16x4" => wgpu::VertexFormat::Float16x4,
        "unorm10-10-10-2" => wgpu::VertexFormat::Unorm10_10_10_2,
        "unorm8x4-bgra" => wgpu::VertexFormat::Unorm8x4Bgra,
        _ => wgpu::VertexFormat::Float32x3,
    }
}

pub fn parse_filter_mode(name: Option<&str>) -> wgpu::FilterMode {
    match name {
        Some("linear") => wgpu::FilterMode::Linear,
        _ => wgpu::FilterMode::Nearest,
    }
}

pub fn parse_mipmap_filter_mode(name: Option<&str>) -> wgpu::MipmapFilterMode {
    match name {
        Some("linear") => wgpu::MipmapFilterMode::Linear,
        _ => wgpu::MipmapFilterMode::Nearest,
    }
}

pub fn parse_address_mode(name: Option<&str>) -> wgpu::AddressMode {
    match name {
        Some("repeat") => wgpu::AddressMode::Repeat,
        Some("mirror-repeat") => wgpu::AddressMode::MirrorRepeat,
        _ => wgpu::AddressMode::ClampToEdge,
    }
}

pub fn parse_compare_function(name: Option<&str>) -> Option<wgpu::CompareFunction> {
    match name? {
        "never" => Some(wgpu::CompareFunction::Never),
        "less" => Some(wgpu::CompareFunction::Less),
        "equal" => Some(wgpu::CompareFunction::Equal),
        "less-equal" => Some(wgpu::CompareFunction::LessEqual),
        "greater" => Some(wgpu::CompareFunction::Greater),
        "not-equal" => Some(wgpu::CompareFunction::NotEqual),
        "greater-equal" => Some(wgpu::CompareFunction::GreaterEqual),
        "always" => Some(wgpu::CompareFunction::Always),
        _ => None,
    }
}

pub fn parse_stencil_operation(name: Option<&str>) -> wgpu::StencilOperation {
    match name {
        Some("zero") => wgpu::StencilOperation::Zero,
        Some("replace") => wgpu::StencilOperation::Replace,
        Some("invert") => wgpu::StencilOperation::Invert,
        Some("increment-clamp") => wgpu::StencilOperation::IncrementClamp,
        Some("decrement-clamp") => wgpu::StencilOperation::DecrementClamp,
        Some("increment-wrap") => wgpu::StencilOperation::IncrementWrap,
        Some("decrement-wrap") => wgpu::StencilOperation::DecrementWrap,
        _ => wgpu::StencilOperation::Keep,
    }
}

/// Pipeline stencil state of a shader's depth-stencil descriptor. WebGPU defaults apply to
/// every omitted member: compare always, every operation keep, both masks all ones.
pub fn stencil_state(ds: &NativeDepthStencilDesc) -> wgpu::StencilState {
    let face = |f: &Option<NativeStencilFaceState>| match f {
        None => wgpu::StencilFaceState::IGNORE,
        Some(f) => wgpu::StencilFaceState {
            compare: parse_compare_function(f.compare.as_deref())
                .unwrap_or(wgpu::CompareFunction::Always),
            fail_op: parse_stencil_operation(f.fail_op.as_deref()),
            depth_fail_op: parse_stencil_operation(f.depth_fail_op.as_deref()),
            pass_op: parse_stencil_operation(f.pass_op.as_deref()),
        },
    };
    wgpu::StencilState {
        front: face(&ds.stencil_front),
        back: face(&ds.stencil_back),
        read_mask: ds.stencil_read_mask.unwrap_or(!0),
        write_mask: ds.stencil_write_mask.unwrap_or(!0),
    }
}

pub fn format_has_stencil(format: wgpu::TextureFormat) -> bool {
    matches!(
        format,
        wgpu::TextureFormat::Depth24PlusStencil8
            | wgpu::TextureFormat::Depth32FloatStencil8
            | wgpu::TextureFormat::Stencil8
    )
}

/// Resolves `wgpu::SamplerDescriptor::anisotropy_clamp` from a `NativeSamplerDesc`.
/// Matches UE 5.8.1 `RHIUtilities.h::ComputeAnisotropyRT` (`Clamp(..., 1, 16)`) and
/// `RHI.h::FSamplerStateInitializerRHI::MaxAnisotropy`, plus the WebGPU/wgpu rule that
/// `anisotropy_clamp > 1` requires mag, min and mipmap filters to all be Linear.
pub fn resolve_sampler_anisotropy_clamp(
    max_anisotropy: Option<u16>,
    mag_filter: wgpu::FilterMode,
    min_filter: wgpu::FilterMode,
    mipmap_filter: wgpu::MipmapFilterMode,
) -> u16 {
    let requested = max_anisotropy.unwrap_or(1).clamp(1, 16);
    if requested > 1
        && mag_filter == wgpu::FilterMode::Linear
        && min_filter == wgpu::FilterMode::Linear
        && mipmap_filter == wgpu::MipmapFilterMode::Linear
    {
        requested
    } else {
        1
    }
}

#[cfg(test)]
mod sampler_anisotropy_tests {
    use super::*;
    use serde::de::value::{Error as DeError, MapDeserializer};
    use serde::de::{Deserialize, Deserializer, IntoDeserializer, Visitor};
    use serde::forward_to_deserialize_any;

    struct OptU16Val(u16);

    impl<'de> Deserializer<'de> for OptU16Val {
        type Error = DeError;
        fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
            visitor.visit_u16(self.0)
        }
        fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
            visitor.visit_some(self.0.into_deserializer())
        }
        forward_to_deserialize_any! {
            bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char str string bytes byte_buf
            unit unit_struct newtype_struct seq tuple tuple_struct map struct enum identifier ignored_any
        }
    }

    impl<'de> IntoDeserializer<'de, DeError> for OptU16Val {
        type Deserializer = Self;
        fn into_deserializer(self) -> Self::Deserializer {
            self
        }
    }

    #[test]
    fn deserializes_max_anisotropy_from_camel_case_key() {
        let with_aniso = NativeSamplerDesc::deserialize(MapDeserializer::<_, DeError>::new(
            vec![("maxAnisotropy", OptU16Val(8))].into_iter(),
        ))
        .expect("deserialize camelCase maxAnisotropy");
        assert_eq!(with_aniso.max_anisotropy, Some(8));

        let omitted = NativeSamplerDesc::deserialize(MapDeserializer::<_, DeError>::new(
            std::iter::empty::<(&str, OptU16Val)>(),
        ))
        .expect("deserialize with default max_anisotropy");
        assert_eq!(omitted.max_anisotropy, None);
    }

    #[test]
    fn gates_and_clamps_anisotropy_per_webgpu_filter_contract() {
        assert_eq!(
            resolve_sampler_anisotropy_clamp(
                Some(16),
                wgpu::FilterMode::Linear,
                wgpu::FilterMode::Linear,
                wgpu::MipmapFilterMode::Linear,
            ),
            16
        );
        assert_eq!(
            resolve_sampler_anisotropy_clamp(
                Some(64),
                wgpu::FilterMode::Linear,
                wgpu::FilterMode::Linear,
                wgpu::MipmapFilterMode::Linear,
            ),
            16
        );
        assert_eq!(
            resolve_sampler_anisotropy_clamp(
                Some(0),
                wgpu::FilterMode::Linear,
                wgpu::FilterMode::Linear,
                wgpu::MipmapFilterMode::Linear,
            ),
            1
        );
        // Nearest mag/min/mipmap must clamp anisotropy back to 1 per WebGPU spec.
        assert_eq!(
            resolve_sampler_anisotropy_clamp(
                Some(8),
                wgpu::FilterMode::Nearest,
                wgpu::FilterMode::Linear,
                wgpu::MipmapFilterMode::Linear,
            ),
            1
        );
        assert_eq!(
            resolve_sampler_anisotropy_clamp(
                Some(8),
                wgpu::FilterMode::Linear,
                wgpu::FilterMode::Linear,
                wgpu::MipmapFilterMode::Nearest,
            ),
            1
        );
    }

    #[test]
    fn r16unorm_and_r16snorm_format_roundtrip_and_bpp() {
        assert_eq!(parse_texture_format("r16unorm"), wgpu::TextureFormat::R16Unorm);
        assert_eq!(parse_texture_format("r16snorm"), wgpu::TextureFormat::R16Snorm);
        assert_eq!(format_to_webgpu_str(wgpu::TextureFormat::R16Unorm), "r16unorm");
        assert_eq!(format_to_webgpu_str(wgpu::TextureFormat::R16Snorm), "r16snorm");
        assert_eq!(bytes_per_pixel(wgpu::TextureFormat::R16Unorm), 2);
        assert_eq!(bytes_per_pixel(wgpu::TextureFormat::R16Snorm), 2);
    }
}
