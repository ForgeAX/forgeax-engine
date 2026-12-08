//! Internal resource state types, dense slot table, and wgpu state/view parsers for `WgpuKernelExecutor`.

use crate::types::{
    NativeBlendComponent, NativeBlendState, NativeCustomMaterialBinding, NativeShaderProgramDesc,
};
use forgeax_render_kernel_core::planner::{
    PHYS_BEGIN_COMPUTE_PASS, PHYS_BEGIN_RENDER_PASS, PHYS_COPY_BUFFER, PHYS_COPY_TEXTURE,
    PHYS_DEF_BINDING_SET, PHYS_GENERATE_MIPS, PHYS_RASTER_NATIVE_UI, PHYS_REQUEST_READBACK,
    TEMP_TEXTURE_TAG_BIT,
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
pub(super) const BINDING_TEX_SUBRESOURCE_FLAG: u32 = 1 << 30;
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

pub(super) struct PendingReadback {
    pub(super) staging: wgpu::Buffer,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) unpadded_row: u32,
    pub(super) padded_row: u32,
    pub(super) format: wgpu::TextureFormat,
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
    pub(crate) vertex_stride: u64,
    pub(crate) index_count: u32,
    pub(crate) is_uint32_index: bool,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) topology: u8,
    pub(crate) version: u64,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) rt_indices: Option<Vec<u32>>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) rt_face_normals: Option<Vec<[f32; 4]>>,
}

#[derive(Clone)]
pub(crate) struct NativeTex {
    pub(super) texture: wgpu::Texture,
    pub(super) view: wgpu::TextureView,
    pub(super) cube_view: Option<wgpu::TextureView>,
    pub(super) array_view: Option<wgpu::TextureView>,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) format: wgpu::TextureFormat,
    pub(super) samples: u32,
    pub(super) mip_level_count: u32,
    pub(super) array_layer_count: u32,
    pub(super) is_3d: bool,
    pub(super) label: Option<Box<str>>,
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    pub(crate) avg_linear_rgb: [f32; 3],
}

pub(super) struct NativeShader {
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
    pub(super) desc: NativeShaderProgramDesc,
    pub(super) fullscreen_pipeline: Option<wgpu::RenderPipeline>,
    pub(super) fullscreen_pipeline_msaa: Option<wgpu::RenderPipeline>,
    pub(super) compute_pipeline: Option<wgpu::ComputePipeline>,
}

pub(crate) struct NativeMaterial {
    pub(super) shader_program_id: u32,
    pub(super) uniform_buffer: wgpu::Buffer,
    pub(super) uniform_size: u64,
    pub(crate) base_color_texture_id: Option<u32>,
    pub(super) normal_texture_id: Option<u32>,
    pub(super) metallic_roughness_texture_id: Option<u32>,
    pub(super) emissive_texture_id: Option<u32>,
    pub(super) occlusion_texture_id: Option<u32>,
    pub(super) sampler_id: Option<u32>,
    pub(super) dynamic_texture_ids: Vec<u32>,
    pub(super) custom_bindings: Vec<NativeCustomMaterialBinding>,
    pub(super) bind_group: Option<wgpu::BindGroup>,
    pub(super) custom_bind_group: Option<wgpu::BindGroup>,
}

#[derive(Clone)]
pub(super) struct PsoEntry {
    pub(super) pipeline: wgpu::RenderPipeline,
    pub(super) is_4bgl: bool,
    pub(super) has_custom_mat_layout: bool,
    pub(super) color_formats: Vec<wgpu::TextureFormat>,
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

pub(super) fn decode_binding_subresource_view(tex: &NativeTex, packed: u32) -> Option<wgpu::TextureView> {
    const BINDING_TEX_CUBE_VIEW_FLAG: u32 = 1 << 31;
    if (packed & BINDING_TEX_CUBE_VIEW_FLAG) != 0
        && tex.array_layer_count >= 6
        && tex.width == tex.height
    {
        return Some(tex.texture.create_view(&wgpu::TextureViewDescriptor {
            label: Some("kernel.cube-view"),
            format: None,
            dimension: Some(wgpu::TextureViewDimension::Cube),
            usage: None,
            aspect: wgpu::TextureAspect::All,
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
    let base_layer = ((packed >> 16) & 0xFFF).min(tex.array_layer_count.saturating_sub(1));
    let aspect = match (packed >> 28) & 0x3 {
        1 => wgpu::TextureAspect::DepthOnly,
        2 => wgpu::TextureAspect::StencilOnly,
        _ => wgpu::TextureAspect::All,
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
            PHYS_RASTER_NATIVE_UI if word_len == 3 => {
                if phys_cmds[cursor + 1] == SURFACE_SWAPCHAIN_HANDLE {
                    return true;
                }
            }
            PHYS_COPY_TEXTURE if word_len >= 4 => {
                if phys_cmds[cursor + 3] == SURFACE_SWAPCHAIN_HANDLE {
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
            | PHYS_REQUEST_READBACK => {
                return true;
            }
            PHYS_COPY_TEXTURE if word_len >= 4 => {
                if is_persistent_tex(phys_cmds[cursor + 3]) {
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
                if kind == BINDING_KIND_SCENE_TLAS
                    || kind == BINDING_KIND_SCENE_RT_INSTANCES
                    || kind == BINDING_KIND_SCENE_RT_TRIANGLES
                {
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

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct FrameBgKey {
    pub(super) owner_tag: u64,
    pub(super) group_slot: u32,
    pub(super) entries: Vec<FrameBindingEntry>,
}

pub(super) const MAX_DENSE_SLOT: usize = 65_536;
pub(super) const HANDLE_SLOT_MASK: u32 = 0x000F_FFFF;

/// O(1) slot-indexed storage keyed by generational 32-bit kernel handles (`gen:12 | slot:20`).
/// Eliminates SipHash overhead on hot render-pass resource lookups while preserving generation checks.
pub(crate) struct SlotVec<T> {
    pub(crate) dense: Vec<Option<(u32, T)>>,
    pub(crate) overflow: HashMap<u32, T>,
}

impl<T> SlotVec<T> {
    pub(crate) fn new() -> Self {
        Self {
            dense: Vec::new(),
            overflow: HashMap::new(),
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
