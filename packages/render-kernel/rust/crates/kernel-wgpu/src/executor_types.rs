//! Internal resource state types, dense slot table, and wgpu state/view parsers for `WgpuKernelExecutor`.

use super::executor_pipelines::{SplitStreamBinding, MAX_SPLIT_VERTEX_STREAMS};
use crate::types::{
    NativeBlendComponent, NativeBlendState, NativeCustomMaterialBinding,
    NativeMeshVertexStreamDesc, NativeShaderProgramDesc, NativeVertexAttribute,
};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_COMPUTE_PASS, PHYS_BEGIN_RENDER_PASS, PHYS_COPY_BUFFER, PHYS_COPY_TEXTURE,
    PHYS_DEF_BINDING_SET, PHYS_GENERATE_MIPS, PHYS_PREPARE_SURFACE_CACHE, PHYS_RASTER_NATIVE_UI,
    PHYS_REQUEST_READBACK, TEMP_TEXTURE_TAG_BIT,
};
use forgeax_render_kernel_core::pso::SURFACE_SWAPCHAIN_HANDLE;
use std::collections::HashMap;

pub(super) const BINDING_KIND_TEXTURE: u32 = 0;
pub(super) const BINDING_KIND_DYNAMIC_TEXTURE: u32 = 1;
pub(super) const BINDING_KIND_TEMP_TEXTURE: u32 = 2;
pub(super) const BINDING_KIND_BUFFER: u32 = 3;
pub(super) const BINDING_KIND_SAMPLER: u32 = 4;
pub(super) const BINDING_KIND_UNIFORM_SLICE: u32 = 5;
pub(super) const BINDING_KIND_SCENE_TLAS: u32 = 6;
pub(super) const BINDING_KIND_SCENE_RT_INSTANCES: u32 = 7;
pub(super) const BINDING_KIND_SCENE_RT_TRIANGLES: u32 = 8;
pub(super) const BINDING_KIND_SCENE_BOUNDS: u32 = 9;
pub(super) const BINDING_KIND_SCENE_INSTANCE_ROWS: u32 = 10;
pub(super) const BINDING_KIND_SCENE_OCCLUSION_ARGS: u32 = 11;
pub(super) const BINDING_KIND_SCENE_SLOT_DRAW: u32 = 12;
pub(super) const BINDING_KIND_SCENE_VISIBLE_ROWS: u32 = 13;
pub(super) const BINDING_KIND_SCENE_RETEST_ARGS: u32 = 14;
pub(super) const BINDING_KIND_SCENE_RETEST_ROWS: u32 = 15;
pub(super) const BINDING_KIND_SCENE_LIGHTS: u32 = 16;
pub(super) const BINDING_KIND_SCENE_LIGHT_TREE: u32 = 17;
pub(super) const BINDING_KIND_SCENE_RT_TEX_TABLE: u32 = 18;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_MESH_CARDS: u32 = 19;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_CARDS: u32 = 20;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_CARD_PAGES: u32 = 21;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_PAGE_TABLE: u32 = 22;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_DEPTH_ATLAS: u32 = 23;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_ALBEDO_ATLAS: u32 = 24;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_NORMAL_ATLAS: u32 = 25;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_EMISSIVE_ATLAS: u32 = 26;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_PARAMS: u32 = 27;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_DIRECT_ATLAS: u32 = 28;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_INDIRECT_ATLAS: u32 = 29;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_FINAL_ATLAS: u32 = 30;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_DIRECT_STORAGE: u32 = 31;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_INDIRECT_STORAGE: u32 = 32;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_FINAL_STORAGE: u32 = 33;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_PAGE_STATE: u32 = 34;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_TILE_SHADOW_DS: u32 = 35;
pub(super) const BINDING_KIND_MESH_VB: u32 = 36;
pub(super) const BINDING_KIND_MESH_IB: u32 = 37;
pub(super) const BINDING_KIND_MATERIAL_SLOT: u32 = 38;
pub(super) const BINDING_KIND_SCENE_OBJECTS: u32 = 39;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_FEEDBACK_RAW: u32 = 40;
#[cfg(not(target_arch = "wasm32"))]
pub(super) const BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED: u32 = 41;
/// UE 5.9.0 `ERayTracingSceneLayer::FarField` dedicated TLAS binding.
pub(super) const BINDING_KIND_SCENE_FAR_FIELD_TLAS: u32 = 42;
/// UE 5.9.0 `ERayTracingSceneLayer::FarField` `SceneRtInstance` storage buffer binding.
pub(super) const BINDING_KIND_SCENE_FAR_FIELD_RT_INSTANCES: u32 = 43;
/// Scene 4-BGL `s_skin_joints` storage buffer binding (for skinned VSM/custom compute & raster passes).
pub(super) const BINDING_KIND_SCENE_SKIN_JOINTS: u32 = 44;
pub(super) const BINDING_TEX_SUBRESOURCE_FLAG: u32 = 1 << 30;
pub(super) const COPY_TEX_TO_BUFFER_FLAG: u32 = 0x8000_0000;
pub(super) const LOAD_OP_LOAD: u32 = 1;
pub(super) const STORE_OP_DISCARD: u32 = 1;

pub(super) const MIPGEN_WGSL: &str = r#"
@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var src_smp: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(src_tex, src_smp, in.uv);
}
"#;

pub(super) const CUBE_MIPGEN_WGSL: &str = r#"
@group(0) @binding(0) var t_src: texture_cube<f32>;
@group(0) @binding(1) var s_src: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) dir: vec3<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32, @builtin(instance_index) face: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  let u = p.x * 2.0 - 1.0;
  let v = (1.0 - p.y) * 2.0 - 1.0;
  var dir = vec3<f32>(0.0, 0.0, 1.0);
  switch face {
    case 0u: { dir = vec3<f32>(1.0, -v, -u); }
    case 1u: { dir = vec3<f32>(-1.0, -v, u); }
    case 2u: { dir = vec3<f32>(u, 1.0, v); }
    case 3u: { dir = vec3<f32>(u, -1.0, -v); }
    case 4u: { dir = vec3<f32>(u, -v, 1.0); }
    default: { dir = vec3<f32>(-u, -v, -1.0); }
  }
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), dir);
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(t_src, s_src, normalize(in.dir), 0.0);
  // NaN-safe FP16 clamp: prevents NaN/Inf/negative radiance from propagating down cubemap mips.
  let safe_rgb = select(vec3<f32>(0.0), min(c.rgb, vec3<f32>(65504.0)), c.rgb >= vec3<f32>(0.0));
  return vec4<f32>(safe_rgb, c.a);
}
"#;

pub(super) const VOLUME_MIPGEN_WGSL: &str = r#"
@group(0) @binding(0) var t_src: texture_3d<f32>;
@group(0) @binding(1) var s_src: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) slice: u32,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32, @builtin(instance_index) slice: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y), slice);
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let src_dims = textureDimensions(t_src, 0);
  let dst_depth = max(1u, src_dims.z >> 1u);
  let w = (f32(in.slice) + 0.5) / f32(dst_depth);
  return textureSampleLevel(t_src, s_src, vec3<f32>(in.uv, w), 0.0);
}
"#;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum MipgenKind {
    D2,
    Cube,
    Volume,
}

#[derive(Default)]
pub(super) struct MipgenShaders {
    pub(super) d2: Option<wgpu::ShaderModule>,
    pub(super) cube: Option<wgpu::ShaderModule>,
    pub(super) volume: Option<wgpu::ShaderModule>,
}

pub(super) enum PendingReadback {
    Texture {
        staging: wgpu::Buffer,
        width: u32,
        height: u32,
        unpadded_row: u32,
        padded_row: u32,
        format: wgpu::TextureFormat,
        /// Set once the staging buffer's map has been requested; holds the map's outcome.
        map_status: Option<ReadbackMapStatus>,
    },
    Buffer {
        staging: wgpu::Buffer,
        read_len: usize,
        map_status: ReadbackMapStatus,
    },
}

impl PendingReadback {
    pub(super) fn destroy_staging(&self) {
        match self {
            Self::Texture { staging, .. } | Self::Buffer { staging, .. } => staging.destroy(),
        }
    }
}

pub(super) type ReadbackMapStatus =
    std::sync::Arc<std::sync::Mutex<Option<Result<(), wgpu::BufferAsyncError>>>>;

// Shader-local buckets isolate the PSO words and attachment state. Within a
// bucket, compare the actual vertex declarations by value. Buffer offsets and
// byte lengths change with mesh allocation and do not belong to a pipeline.
pub(super) type SplitPassKey = ([u32; 4], u32, Option<wgpu::TextureFormat>);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct SelectedVertexStream {
    pub(super) slot: u32,
    pub(super) stride: u64,
    pub(super) attributes: Vec<NativeVertexAttribute>,
}

/// Canonical layout signature of a mesh's split vertex streams (stride + attributes only,
/// independent of mesh-specific buffer offsets/sizes), interned into a compact `u32` ID.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct SplitStreamSigEntry {
    pub(crate) stride: u64,
    pub(crate) attributes: Vec<NativeVertexAttribute>,
}

pub(crate) type SplitStreamLayoutSig = Vec<SplitStreamSigEntry>;

pub(super) struct SplitPipeline {
    pub(super) colors: Vec<wgpu::TextureFormat>,
    pub(super) layout: Vec<SelectedVertexStream>,
    /// Interned mesh `split_layout_id`s verified to match `layout` under this shader & pass.
    pub(super) layout_ids: Vec<u32>,
    pub(super) bindings: [SplitStreamBinding; MAX_SPLIT_VERTEX_STREAMS],
    pub(super) binding_count: usize,
    pub(super) entry: PsoEntry,
}

pub(super) fn align4_bytes(bytes: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    let aligned = (bytes.len() + 3) & !3;
    if aligned == bytes.len() {
        std::borrow::Cow::Borrowed(bytes)
    } else {
        let mut padded = vec![0u8; aligned];
        padded[..bytes.len()].copy_from_slice(bytes);
        std::borrow::Cow::Owned(padded)
    }
}

pub(crate) struct NativeMesh {
    pub(crate) vb: wgpu::Buffer,
    pub(crate) ib: Option<wgpu::Buffer>,
    pub(crate) vertex_count: u32,
    /// Byte offset of `@location(0)` position within `vb` (0 for interleaved and Stream-0 planar).
    pub(crate) vertex_pos_offset: u64,
    /// Stride in bytes between consecutive vertex positions in `vb` (Stream 0 stride when split-stream).
    pub(crate) vertex_stride: u64,
    /// Original total vertex bytes per vertex across all streams (`vb_bytes / vertex_count`).
    pub(crate) raw_vertex_stride: u64,
    /// Compact interned ID for split vertex stream layout (`0` = interleaved / non-split).
    pub(crate) split_layout_id: u32,
    /// Per-stream `(byte_offset, byte_size)` ranges in `vb` for zero-HashMap draw binding.
    pub(crate) split_stream_ranges: Vec<(u64, u64)>,
    pub(crate) index_count: u32,
    pub(crate) is_uint32_index: bool,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) topology: u8,
    pub(crate) version: u64,
    /// True only when vertex/index contents have been mutated after creation (`update_mesh_vertices`
    /// / `update_mesh_indices`), never on static stream or cooked card metadata registration.
    pub(crate) is_dynamic_geometry: bool,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) rt_indices: Option<Vec<u32>>,
    /// Packed 48-byte (`[u32; 12]`) per-triangle RT attributes (UV0, smooth normals, face normal/tangent, UV density).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) rt_triangles: Option<Vec<[u32; 12]>>,
    /// Tight local-space AABB `(min, max)` per submesh, lazily computed alongside `rt_triangles`
    /// so multi-submesh meshes (e.g. merged glTF scenes) get tight per-submesh Surface Cache cards.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) submesh_local_bounds: Option<Vec<([f32; 3], [f32; 3])>>,
    /// Adaptive multi-card build templates per submesh (or a 1-element list for single-submesh
    /// meshes), lazily computed once during `ensure_rt_mesh_tables` or pre-populated from a cooked
    /// offline `MeshCardLayout` artifact during `create_mesh`.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) submesh_card_templates:
        Option<Vec<crate::surface_cache_card_build::MeshCardBuildTemplate>>,
    /// True when `submesh_card_templates` came from a cooked offline `MeshCardLayout` artifact
    /// so split-stream metadata registration preserves it and runtime voxel-DDA rebuild is skipped.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) has_cooked_card_templates: bool,
}

#[derive(Clone)]
pub(crate) struct NativeTex {
    pub(crate) texture: wgpu::Texture,
    pub(crate) view: wgpu::TextureView,
    pub(super) cube_view: Option<wgpu::TextureView>,
    pub(super) cube_array_view: Option<wgpu::TextureView>,
    pub(super) array_view: Option<wgpu::TextureView>,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(crate) format: wgpu::TextureFormat,
    pub(crate) samples: u32,
    pub(super) mip_level_count: u32,
    pub(crate) array_layer_count: u32,
    pub(crate) is_3d: bool,
    pub(super) label: Option<Box<str>>,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) avg_linear_rgb: [f32; 3],
}

pub(crate) struct NativeShader {
    /// Lazily retained `wgpu::ShaderModule`. Dropped once idle after compiling at least one
    /// PSO or on `trim_pool_textures()` so `wgpu_core` releases parsed `naga::Module` +
    /// validator IR (~1-2 MiB per shader), and transparently recompiled from `desc.code` if a
    /// new PSO variant is later requested.
    pub(super) module: Option<wgpu::ShaderModule>,
    /// Optional separate fragment-stage `wgpu::ShaderModule` used on Vulkan passthrough SPIR-V
    /// so each stage has a single-entry-point `vk::ShaderModule` (matching `SEPARATE_ENTRY_POINTS`).
    pub(super) fragment_module: Option<wgpu::ShaderModule>,
    pub(super) last_module_use_frame: u64,
    pub(super) has_compiled_pso: bool,
    /// Monotonic revision bumped whenever this shader slot is installed or re-specialized so
    /// auto-layout bind-group caches (e.g. RT WPO compute) never reuse a stale pipeline BGL.
    pub(crate) revision: u64,
    pub(super) desc: NativeShaderProgramDesc,
    pub(super) max_vertex_stream_count: Option<u32>,
    pub(super) dynamic_uniform_sizes: HashMap<(u32, u32), u64>,
    pub(super) fullscreen_pipeline: Option<wgpu::RenderPipeline>,
    pub(super) fullscreen_pipeline_msaa: Option<wgpu::RenderPipeline>,
    pub(super) fullscreen_pipelines_fmt:
        HashMap<(u32, Vec<wgpu::TextureFormat>, Option<wgpu::TextureFormat>), wgpu::RenderPipeline>,
    pub(super) split_pso_variants: HashMap<SplitPassKey, Vec<SplitPipeline>>,
    pub(crate) compute_pipeline: Option<wgpu::ComputePipeline>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum PsoLayoutKind {
    Custom,
    Scene4Bgl,
    DeferredLighting,
    ForwardScreenShadow,
    DepthPositionOnly,
    ForwardShadowProject,
    DeferredVisibleSurface,
}

impl PsoLayoutKind {
    #[inline]
    pub(super) fn uses_4bgl_material_slot(self) -> bool {
        matches!(
            self,
            Self::Scene4Bgl
                | Self::ForwardScreenShadow
                | Self::DepthPositionOnly
                | Self::DeferredVisibleSurface
        )
    }

    #[inline]
    pub(super) fn uses_4bgl_pass_groups(self) -> bool {
        matches!(
            self,
            Self::Scene4Bgl
                | Self::DeferredLighting
                | Self::ForwardScreenShadow
                | Self::DepthPositionOnly
                | Self::DeferredVisibleSurface
        )
    }
}

pub(crate) struct NativeMaterial {
    pub(super) shader_program_id: u32,
    pub(crate) uniform_buffer: wgpu::Buffer,
    pub(super) uniform_size: u64,
    pub(crate) param_generation: u64,
    pub(crate) base_color_texture_id: Option<u32>,
    pub(crate) normal_texture_id: Option<u32>,
    pub(crate) metallic_roughness_texture_id: Option<u32>,
    pub(crate) emissive_texture_id: Option<u32>,
    pub(crate) occlusion_texture_id: Option<u32>,
    pub(crate) sampler_id: Option<u32>,
    pub(super) dynamic_texture_ids: Vec<u32>,
    pub(crate) custom_bindings: Vec<NativeCustomMaterialBinding>,
    pub(super) bind_group: Option<wgpu::BindGroup>,
    pub(super) custom_bind_group: Option<wgpu::BindGroup>,
    /// Lazily populated per-`custom_mat_layout_idx` bind groups when a pass overrides the
    /// material's base shader with a shader declaring a distinct `custom_material_layout`
    /// (e.g. untextured deferred G-buffer override).
    pub(super) override_custom_bind_groups: HashMap<usize, wgpu::BindGroup>,
}

#[derive(Clone)]
pub(super) struct PsoEntry {
    pub(super) pipeline: wgpu::RenderPipeline,
    #[allow(dead_code)]
    pub(super) is_4bgl: bool,
    pub(super) has_custom_mat_layout: bool,
    pub(super) custom_mat_layout_idx: Option<usize>,
    pub(super) color_formats: Vec<wgpu::TextureFormat>,
    pub(super) depth_format: Option<wgpu::TextureFormat>,
    pub(super) last_used_frame: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl PsoEntry {
    #[inline]
    pub(super) fn touch(&self, frame: u64) {
        self.last_used_frame
            .store(frame, std::sync::atomic::Ordering::Relaxed);
    }

    #[inline]
    pub(super) fn last_used_frame(&self) -> u64 {
        self.last_used_frame
            .load(std::sync::atomic::Ordering::Relaxed)
    }
}

pub(super) fn parse_blend_operation(op: Option<&str>) -> wgpu::BlendOperation {
    match op {
        Some("subtract") => wgpu::BlendOperation::Subtract,
        Some("reverse-subtract") => wgpu::BlendOperation::ReverseSubtract,
        Some("min") => wgpu::BlendOperation::Min,
        Some("max") => wgpu::BlendOperation::Max,
        _ => wgpu::BlendOperation::Add,
    }
}

pub(super) fn parse_blend_factor(factor: Option<&str>, default: wgpu::BlendFactor) -> wgpu::BlendFactor {
    match factor {
        Some("zero") => wgpu::BlendFactor::Zero,
        Some("one") => wgpu::BlendFactor::One,
        Some("src") => wgpu::BlendFactor::Src,
        Some("one-minus-src") => wgpu::BlendFactor::OneMinusSrc,
        Some("src-alpha") => wgpu::BlendFactor::SrcAlpha,
        Some("one-minus-src-alpha") => wgpu::BlendFactor::OneMinusSrcAlpha,
        Some("dst") => wgpu::BlendFactor::Dst,
        Some("one-minus-dst") => wgpu::BlendFactor::OneMinusDst,
        Some("dst-alpha") => wgpu::BlendFactor::DstAlpha,
        Some("one-minus-dst-alpha") => wgpu::BlendFactor::OneMinusDstAlpha,
        Some("src-alpha-saturated") => wgpu::BlendFactor::SrcAlphaSaturated,
        Some("constant") => wgpu::BlendFactor::Constant,
        Some("one-minus-constant") => wgpu::BlendFactor::OneMinusConstant,
        _ => default,
    }
}

pub(super) fn parse_blend_component(c: &NativeBlendComponent) -> wgpu::BlendComponent {
    wgpu::BlendComponent {
        src_factor: parse_blend_factor(c.src_factor.as_deref(), wgpu::BlendFactor::One),
        dst_factor: parse_blend_factor(c.dst_factor.as_deref(), wgpu::BlendFactor::Zero),
        operation: parse_blend_operation(c.operation.as_deref()),
    }
}

pub(super) fn parse_custom_blend_state(bs: &NativeBlendState) -> wgpu::BlendState {
    wgpu::BlendState {
        color: parse_blend_component(&bs.color),
        alpha: parse_blend_component(&bs.alpha),
    }
}

pub(super) fn parse_blend_mode(mode: Option<&str>) -> Option<wgpu::BlendState> {
    match mode {
        Some("alpha") => Some(wgpu::BlendState::ALPHA_BLENDING),
        Some("premultiplied") => Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
        Some("additive") => Some(wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::SrcAlpha,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
        }),
        Some("multiply") => Some(wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::Src,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
        }),
        Some("subtractive") => Some(wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::OneMinusSrc,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::Zero,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
        }),
        _ => None,
    }
}

pub(super) fn parse_primitive_topology(name: Option<&str>) -> wgpu::PrimitiveTopology {
    match name {
        Some("line-list") => wgpu::PrimitiveTopology::LineList,
        Some("line-strip") => wgpu::PrimitiveTopology::LineStrip,
        Some("triangle-strip") => wgpu::PrimitiveTopology::TriangleStrip,
        Some("point-list") => wgpu::PrimitiveTopology::PointList,
        _ => wgpu::PrimitiveTopology::TriangleList,
    }
}

pub(super) fn parse_cull_mode(name: Option<&str>) -> Option<wgpu::Face> {
    match name {
        Some("front") => Some(wgpu::Face::Front),
        Some("back") => Some(wgpu::Face::Back),
        _ => None,
    }
}

pub(super) fn parse_front_face(name: Option<&str>) -> wgpu::FrontFace {
    match name {
        Some("cw") => wgpu::FrontFace::Cw,
        _ => wgpu::FrontFace::Ccw,
    }
}

pub(super) fn decode_binding_subresource_view(
    tex: &NativeTex,
    packed: u32,
    supports_cube_array_depth: bool,
) -> Option<wgpu::TextureView> {
    const BINDING_TEX_CUBE_VIEW_FLAG: u32 = 1 << 31;
    let raw_aspect_code = (packed >> 28) & 0x3;
    let depth_aspect_if_stencil = if tex.format.has_stencil_aspect() {
        wgpu::TextureAspect::DepthOnly
    } else {
        wgpu::TextureAspect::All
    };
    if (packed & BINDING_TEX_CUBE_VIEW_FLAG) != 0
        && tex.array_layer_count >= 6
        && tex.width == tex.height
    {
        if raw_aspect_code == 3 {
            if supports_cube_array_depth {
                let cube_layers = tex
                    .array_layer_count
                    .saturating_sub(tex.array_layer_count % 6)
                    .max(6);
                return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
                    label: Some("kernel.cube-array-view"),
                    format: None,
                    dimension: Some(wgpu::TextureViewDimension::CubeArray),
                    usage: None,
                    aspect: depth_aspect_if_stencil,
                    base_mip_level: 0,
                    mip_level_count: Some(tex.mip_level_count),
                    base_array_layer: 0,
                    array_layer_count: Some(cube_layers),
                }));
            }
            if tex.array_layer_count > 6 {
                return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
                    label: Some("kernel.cube-array-fallback-d2array-view"),
                    format: None,
                    dimension: Some(wgpu::TextureViewDimension::D2Array),
                    usage: None,
                    aspect: depth_aspect_if_stencil,
                    base_mip_level: 0,
                    mip_level_count: Some(tex.mip_level_count),
                    base_array_layer: 0,
                    array_layer_count: Some(tex.array_layer_count),
                }));
            }
        }
        return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("kernel.cube-view"),
            format: None,
            dimension: Some(wgpu::TextureViewDimension::Cube),
            usage: None,
            aspect: depth_aspect_if_stencil,
            base_mip_level: 0,
            mip_level_count: Some(tex.mip_level_count),
            base_array_layer: 0,
            array_layer_count: Some(6),
        }));
    }
    if (packed & BINDING_TEX_SUBRESOURCE_FLAG) == 0 {
        return None;
    }
    let base_mip = (packed & 0xFF).min(tex.mip_level_count.saturating_sub(1));
    let raw_mip_count = (packed >> 8) & 0xFF;
    let mip_level_count = if raw_mip_count == 0 {
        None
    } else {
        Some(raw_mip_count.min(tex.mip_level_count.saturating_sub(base_mip).max(1)))
    };
    if raw_aspect_code == 3 {
        return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("kernel.array-subresource-view"),
            format: None,
            dimension: Some(wgpu::TextureViewDimension::D2Array),
            usage: None,
            aspect: depth_aspect_if_stencil,
            base_mip_level: base_mip,
            mip_level_count,
            base_array_layer: 0,
            array_layer_count: Some(tex.array_layer_count.max(1)),
        }));
    }
    let base_layer = ((packed >> 16) & 0xFFF).min(tex.array_layer_count.saturating_sub(1));
    let aspect = match raw_aspect_code {
        1 => wgpu::TextureAspect::DepthOnly,
        2 => wgpu::TextureAspect::StencilOnly,
        _ => depth_aspect_if_stencil,
    };
    let dimension = if tex.array_layer_count > 1 {
        Some(wgpu::TextureViewDimension::D2)
    } else {
        None
    };
    let array_layer_count = if tex.array_layer_count > 1 {
        Some(1)
    } else {
        None
    };
    Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
        label: Some("kernel.subresource-view"),
        format: None,
        dimension,
        usage: None,
        aspect,
        base_mip_level: base_mip,
        mip_level_count,
        base_array_layer: base_layer,
        array_layer_count,
    }))
}

pub(super) fn create_attachment_subresource_view(
    tex: &NativeTex,
    mip_level: u32,
    array_layer: u32,
) -> Option<wgpu::TextureView> {
    if tex.is_3d {
        // A 3D texture is attached through a 3D view of one mip; the slice is selected by the
        // attachment's depth_slice, not by the view.
        if mip_level == 0 && tex.mip_level_count <= 1 {
            return None;
        }
        return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("kernel.attachment-view"),
            format: None,
            dimension: Some(wgpu::TextureViewDimension::D3),
            usage: None,
            aspect: wgpu::TextureAspect::All,
            base_mip_level: mip_level.min(tex.mip_level_count.saturating_sub(1)),
            mip_level_count: Some(1),
            base_array_layer: 0,
            array_layer_count: None,
        }));
    }
    if mip_level == 0
        && array_layer == 0
        && tex.mip_level_count <= 1
        && tex.array_layer_count <= 1
    {
        return None;
    }
    let base_mip = mip_level.min(tex.mip_level_count.saturating_sub(1));
    let base_layer = array_layer.min(tex.array_layer_count.saturating_sub(1));
    Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
        label: Some("kernel.attachment-view"),
        format: None,
        dimension: Some(wgpu::TextureViewDimension::D2),
        usage: None,
        aspect: wgpu::TextureAspect::All,
        base_mip_level: base_mip,
        mip_level_count: Some(1),
        base_array_layer: base_layer,
        array_layer_count: Some(1),
    }))
}

pub(super) struct NativeSurfaceState {
    pub(super) surface: wgpu::Surface<'static>,
    pub(super) config: wgpu::SurfaceConfiguration,
    pub(super) format: wgpu::TextureFormat,
}

pub(super) fn format_to_webgpu_name(format: wgpu::TextureFormat) -> String {
    match format {
        wgpu::TextureFormat::Bgra8Unorm => "bgra8unorm",
        wgpu::TextureFormat::Bgra8UnormSrgb => "bgra8unorm-srgb",
        wgpu::TextureFormat::Rgba8Unorm => "rgba8unorm",
        wgpu::TextureFormat::Rgba8UnormSrgb => "rgba8unorm-srgb",
        wgpu::TextureFormat::Rgba16Float => "rgba16float",
        wgpu::TextureFormat::Rgb10a2Unorm => "rgb10a2unorm",
        _ => "bgra8unorm",
    }
    .to_owned()
}

pub(super) fn stream_uses_swapchain(phys_cmds: &[u32]) -> bool {
    let mut cursor = 0usize;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            return false;
        }
        match opcode {
            PHYS_BEGIN_RENDER_PASS if word_len >= 3 => {
                let color_count = (phys_cmds[cursor + 2] & 0xFF) as usize;
                for c in 0..color_count {
                    let base = cursor + 3 + c * 8;
                    if base + 1 < cursor + word_len
                        && (phys_cmds[base] == SURFACE_SWAPCHAIN_HANDLE
                            || phys_cmds[base + 1] == SURFACE_SWAPCHAIN_HANDLE)
                    {
                        return true;
                    }
                }
            }
            PHYS_RASTER_NATIVE_UI if word_len == 3 || word_len == 4 => {
                if phys_cmds[cursor + 1] == SURFACE_SWAPCHAIN_HANDLE {
                    return true;
                }
            }
            PHYS_COPY_TEXTURE if word_len >= 5 => {
                if (phys_cmds[cursor + 4] & COPY_TEX_TO_BUFFER_FLAG) == 0
                    && phys_cmds[cursor + 3] == SURFACE_SWAPCHAIN_HANDLE
                {
                    return true;
                }
            }
            _ => {}
        }
        cursor += word_len;
    }
    false
}

/// Returns true when `phys_cmds` contains GPU work with persistent side effects that survive
/// beyond swapchain presentation (e.g. shadow atlas depth passes, mipmap generation, offscreen
/// render-target/buffer writes, compute passes, or readbacks). When swapchain acquisition returns
/// `Occluded` / `Timeout` / suspended / zero-sized, these persistent operations must still execute
/// so cached shadow maps and generated mip chains are never left zero-initialized.
pub(super) fn stream_has_persistent_side_effects(phys_cmds: &[u32]) -> bool {
    let is_persistent_tex = |h: u32| -> bool {
        h != 0 && h != SURFACE_SWAPCHAIN_HANDLE && (h & TEMP_TEXTURE_TAG_BIT) == 0
    };
    let mut cursor = 0usize;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            return false;
        }
        match opcode {
            PHYS_GENERATE_MIPS | PHYS_COPY_BUFFER | PHYS_BEGIN_COMPUTE_PASS
            | PHYS_REQUEST_READBACK | PHYS_PREPARE_SURFACE_CACHE => {
                return true;
            }
            PHYS_COPY_TEXTURE if word_len >= 5 => {
                if (phys_cmds[cursor + 4] & COPY_TEX_TO_BUFFER_FLAG) != 0
                    || is_persistent_tex(phys_cmds[cursor + 3])
                {
                    return true;
                }
            }
            PHYS_BEGIN_RENDER_PASS if word_len >= 3 => {
                let meta = phys_cmds[cursor + 2];
                let color_count = (meta & 0xFF) as usize;
                let has_depth = ((meta >> 8) & 1) != 0;
                for c in 0..color_count {
                    let base = cursor + 3 + c * 8;
                    if base + 1 < cursor + word_len
                        && (is_persistent_tex(phys_cmds[base])
                            || is_persistent_tex(phys_cmds[base + 1]))
                    {
                        return true;
                    }
                }
                if has_depth {
                    let base = cursor + 3 + color_count * 8;
                    if base < cursor + word_len && is_persistent_tex(phys_cmds[base]) {
                        return true;
                    }
                }
            }
            _ => {}
        }
        cursor += word_len;
    }
    false
}

#[inline]
pub(super) fn is_scene_accel_binding_kind(kind: u32) -> bool {
    kind == BINDING_KIND_SCENE_TLAS
        || kind == BINDING_KIND_SCENE_RT_INSTANCES
        || kind == BINDING_KIND_SCENE_RT_TRIANGLES
        || kind == BINDING_KIND_SCENE_RT_TEX_TABLE
        || kind == BINDING_KIND_SCENE_FAR_FIELD_TLAS
        || kind == BINDING_KIND_SCENE_FAR_FIELD_RT_INSTANCES
}

pub(super) fn binding_set_uses_scene_accel(entries: &[FrameBindingEntry]) -> bool {
    entries.iter().any(|e| is_scene_accel_binding_kind(e.kind))
}

pub(super) fn pass_uses_scene_accel(
    phys_cmds: &[u32],
    pass_body_start: usize,
    end_opcode: u16,
    binding_sets: &HashMap<u32, Vec<FrameBindingEntry>>,
) -> bool {
    use forgeax_render_kernel_core::planner::{
        PHYS_DISPATCH, PHYS_DISPATCH_INDIRECT, PHYS_DRAW_FULLSCREEN, PHYS_SET_BIND_GROUP,
    };
    let mut c = pass_body_start;
    while c < phys_cmds.len() {
        let hdr = phys_cmds[c];
        let op = (hdr & 0xFFFF) as u16;
        let len = (hdr >> 16) as usize;
        if len == 0 || c + len > phys_cmds.len() {
            return false;
        }
        if op == end_opcode {
            return false;
        }
        let set_id = match op {
            PHYS_DISPATCH | PHYS_DISPATCH_INDIRECT if len >= 3 => Some(phys_cmds[c + 2]),
            PHYS_DRAW_FULLSCREEN if len >= 3 => Some(phys_cmds[c + 2]),
            PHYS_SET_BIND_GROUP if len >= 3 => Some(phys_cmds[c + 2]),
            _ => None,
        };
        if let Some(sid) = set_id {
            if binding_sets
                .get(&sid)
                .is_some_and(|entries| binding_set_uses_scene_accel(entries))
            {
                return true;
            }
        }
        c += len;
    }
    false
}

/// Scans `phys_cmds` prior to the first RT-binding pass and returns every `external_vb` buffer ID
/// referenced by a `PHYS_DISPATCH` / `PHYS_DISPATCH_INDIRECT` binding set (`BINDING_KIND_BUFFER`),
/// so same-frame Morph / Cloth compute writes trigger BLAS refit & triangle updates immediately.
pub(super) fn scan_pre_rt_written_external_vbs(
    phys_cmds: &[u32],
    external_vb: &HashMap<u32, u32>,
) -> Vec<u32> {
    use forgeax_render_kernel_core::planner::{
        PHYS_DISPATCH, PHYS_DISPATCH_INDIRECT, PHYS_END_COMPUTE_PASS, PHYS_END_RENDER_PASS,
    };
    if external_vb.is_empty() {
        return Vec::new();
    }
    let watched: std::collections::HashSet<u32> = external_vb.values().copied().collect();
    let mut set_watched_bufs: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut rt_sets: std::collections::HashSet<u32> = std::collections::HashSet::new();
    let mut written: Vec<u32> = Vec::new();
    let mut cursor = 0usize;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let op = (hdr & 0xFFFF) as u16;
        let len = (hdr >> 16) as usize;
        if len == 0 || cursor + len > phys_cmds.len() {
            break;
        }
        match op {
            PHYS_DEF_BINDING_SET if len >= 3 => {
                let set_id = phys_cmds[cursor + 1];
                let count = phys_cmds[cursor + 2] as usize;
                let end = (cursor + 3 + count.saturating_mul(3)).min(cursor + len);
                let mut off = cursor + 3;
                let mut is_rt = false;
                let mut bufs = Vec::new();
                while off + 2 < end {
                    let kind = (phys_cmds[off] >> 16) & 0xFFFF;
                    let handle = phys_cmds[off + 1];
                    if is_scene_accel_binding_kind(kind) {
                        is_rt = true;
                    } else if kind == BINDING_KIND_BUFFER && watched.contains(&handle) {
                        bufs.push(handle);
                    }
                    off += 3;
                }
                if is_rt {
                    rt_sets.insert(set_id);
                } else {
                    rt_sets.remove(&set_id);
                }
                if !bufs.is_empty() {
                    set_watched_bufs.insert(set_id, bufs);
                } else {
                    set_watched_bufs.remove(&set_id);
                }
            }
            PHYS_BEGIN_COMPUTE_PASS => {
                let mut c = cursor + len;
                let mut hit_rt = false;
                while c < phys_cmds.len() {
                    let ch = phys_cmds[c];
                    let cop = (ch & 0xFFFF) as u16;
                    let clen = (ch >> 16) as usize;
                    if clen == 0 || c + clen > phys_cmds.len() {
                        break;
                    }
                    if cop == PHYS_END_COMPUTE_PASS {
                        c += clen;
                        break;
                    }
                    if (cop == PHYS_DISPATCH || cop == PHYS_DISPATCH_INDIRECT) && clen >= 3 {
                        let sid = phys_cmds[c + 2];
                        if rt_sets.contains(&sid) {
                            hit_rt = true;
                            break;
                        }
                        if let Some(bufs) = set_watched_bufs.get(&sid) {
                            for &bid in bufs {
                                if !written.contains(&bid) {
                                    written.push(bid);
                                }
                            }
                        }
                    }
                    c += clen;
                }
                if hit_rt {
                    break;
                }
                cursor = c;
                continue;
            }
            PHYS_BEGIN_RENDER_PASS => {
                let mut c = cursor + len;
                while c < phys_cmds.len() {
                    let ch = phys_cmds[c];
                    let cop = (ch & 0xFFFF) as u16;
                    let clen = (ch >> 16) as usize;
                    if clen == 0 || c + clen > phys_cmds.len() {
                        break;
                    }
                    c += clen;
                    if cop == PHYS_END_RENDER_PASS {
                        break;
                    }
                }
                cursor = c;
                continue;
            }
            _ => {}
        }
        cursor += len;
    }
    written
}

pub(super) fn stream_requests_scene_accel(phys_cmds: &[u32]) -> bool {
    let mut cursor = 0usize;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            return false;
        }
        if opcode == PHYS_DEF_BINDING_SET && word_len >= 3 {
            let count = phys_cmds[cursor + 2] as usize;
            let entries_end = (cursor + 3 + count.saturating_mul(3)).min(cursor + word_len);
            let mut off = cursor + 3;
            while off + 2 < entries_end {
                let kind = (phys_cmds[off] >> 16) & 0xFFFF;
                if is_scene_accel_binding_kind(kind) {
                    return true;
                }
                off += 3;
            }
        }
        cursor += word_len;
    }
    false
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct FrameBindingEntry {
    pub(super) slot: u32,
    pub(super) kind: u32,
    pub(super) handle: u32,
    pub(super) offset: u32,
}

// Automatic layouts are exclusive to a pipeline, including variants of the
// same shader compiled for different attachments. Borrow the resolved handle
// for lookup and retain its identity only on insertion (never a pointer tag).
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum FrameBgOwner<'a> {
    Render(std::borrow::Cow<'a, wgpu::RenderPipeline>),
    Compute(std::borrow::Cow<'a, wgpu::ComputePipeline>),
    Explicit(std::borrow::Cow<'a, wgpu::BindGroupLayout>),
    PreviousObjects(u64),
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct FrameBgKey<'a> {
    pub(super) owner: FrameBgOwner<'a>,
    pub(super) group_slot: u32,
    pub(super) entries: std::borrow::Cow<'a, [FrameBindingEntry]>,
}

pub(super) const MAX_DENSE_SLOT: usize = 65_536;
pub(super) const HANDLE_SLOT_MASK: u32 = 0x000F_FFFF;

/// O(1) slot-indexed storage keyed by generational 32-bit kernel handles (`gen:12 | slot:20`).
/// Eliminates SipHash overhead on hot render-pass resource lookups while preserving generation checks.
pub(crate) struct SlotVec<T> {
    pub(crate) dense: Vec<Option<(u32, T)>>,
    pub(crate) overflow: HashMap<u32, T>,
    pub(crate) vertex_streams: HashMap<u32, Vec<NativeMeshVertexStreamDesc>>,
    pub(crate) external_vb: HashMap<u32, u32>,
}

impl<T> SlotVec<T> {
    pub(crate) fn new() -> Self {
        Self {
            dense: Vec::new(),
            overflow: HashMap::new(),
            vertex_streams: HashMap::new(),
            external_vb: HashMap::new(),
        }
    }

    #[inline]
    pub(crate) fn insert(&mut self, id: u32, value: T) {
        let slot = (id & HANDLE_SLOT_MASK) as usize;
        if slot < MAX_DENSE_SLOT {
            if slot >= self.dense.len() {
                self.dense.resize_with(slot + 1, || None);
            }
            self.dense[slot] = Some((id, value));
        } else {
            self.overflow.insert(id, value);
        }
    }

    #[inline(always)]
    pub(crate) fn get(&self, id: &u32) -> Option<&T> {
        let id = *id;
        let slot = (id & HANDLE_SLOT_MASK) as usize;
        if slot < MAX_DENSE_SLOT {
            match self.dense.get(slot) {
                Some(Some((stored_id, v))) if *stored_id == id => Some(v),
                _ => None,
            }
        } else {
            self.overflow.get(&id)
        }
    }

    #[inline(always)]
    pub(super) fn get_mut(&mut self, id: &u32) -> Option<&mut T> {
        let id = *id;
        let slot = (id & HANDLE_SLOT_MASK) as usize;
        if slot < MAX_DENSE_SLOT {
            match self.dense.get_mut(slot) {
                Some(Some((stored_id, v))) if *stored_id == id => Some(v),
                _ => None,
            }
        } else {
            self.overflow.get_mut(&id)
        }
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = (&u32, &T)> {
        self.dense
            .iter()
            .filter_map(|entry| entry.as_ref().map(|(id, v)| (id, v)))
            .chain(self.overflow.iter())
    }

    #[inline]
    pub(super) fn remove(&mut self, id: &u32) -> Option<T> {
        let id = *id;
        self.vertex_streams.remove(&id);
        self.external_vb.remove(&id);
        let slot = (id & HANDLE_SLOT_MASK) as usize;
        if slot < MAX_DENSE_SLOT {
            if let Some(cell) = self.dense.get_mut(slot) {
                if matches!(cell, Some((stored_id, _)) if *stored_id == id) {
                    return cell.take().map(|(_, v)| v);
                }
            }
            None
        } else {
            self.overflow.remove(&id)
        }
    }

    pub(super) fn clear(&mut self) {
        self.dense.clear();
        self.overflow.clear();
        self.vertex_streams.clear();
        self.external_vb.clear();
    }

    pub(super) fn values(&self) -> impl Iterator<Item = &T> {
        self.dense
            .iter()
            .filter_map(|e| e.as_ref().map(|(_, v)| v))
            .chain(self.overflow.values())
    }

    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut T> {
        self.dense
            .iter_mut()
            .filter_map(|e| e.as_mut().map(|(_, v)| v))
            .chain(self.overflow.values_mut())
    }
}
