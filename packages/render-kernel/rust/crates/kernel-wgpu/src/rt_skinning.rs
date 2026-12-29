//! GPU compute skinning -> dynamic BLAS (`PREFER_FAST_BUILD`) and posed RT triangle attributes
//! for hardware ray tracing (`EXPERIMENTAL_RAY_QUERY`).
//!
//! Two compute passes run inside the frame's main `CommandEncoder` right after `frame_uploads`
//! and right before `encoder.build_acceleration_structures`:
//! 1. `cs_rt_skin_vertices` (`@workgroup_size(64)`): evaluates LBS and Dual-Quaternion skinning
//!    from raw mesh vertex buffers (`LEGACY_SKINNED_80`, `SKINNED_PACKED_36`,
//!    `SKINNED_PACKED_U16_40`, `SKINNED_DEPTH_24`, or custom split-stream layouts) into a tightly
//!    packed 24 B/vtx `skinned_vb` (`STORAGE | BLAS_INPUT`).
//! 2. `cs_rt_skin_triangles` (`@workgroup_size(64)`): computes posed 48 B `SceneRtTriangle`
//!    records (preserving bind-pose UVs from the static prefix of `triangle_buffer`) into the
//!    disjoint dynamic tail of `triangle_buffer`.

use crate::types::NativeMeshVertexStreamDesc;
use forgeax_render_kernel_core::pso::{
    VERTEX_LAYOUT_ID_LEGACY_SKINNED_80, VERTEX_LAYOUT_ID_SKINNED_DEPTH_24,
    VERTEX_LAYOUT_ID_SKINNED_PACKED_36, VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40,
};
#[cfg(not(target_arch = "wasm32"))]
use std::collections::HashMap;

/// Tightly packed output vertex stride written by `cs_rt_skin_vertices` and consumed by dynamic BLAS.
/// Layout: `[px: f32, py: f32, pz: f32, norm_oct: u32, tan_oct: u32, tan_flags: u32]`.
pub const SKINNED_VB_STRIDE_BYTES: u64 = 24;

/// Maximum number of concurrently retained dynamic skinned RT poses.
pub const MAX_SKINNED_RT_INSTANCES: usize = 256;

/// Maximum retained GPU byte budget for dynamic skinned RT vertex buffers and dynamic triangle tails.
pub const MAX_SKINNED_RT_BYTES: u64 = 64 * 1024 * 1024;

/// Number of RT frames an unseen skinned pose is kept before automatic retirement.
pub const SKINNED_POSE_RETIRE_FRAMES: u64 = 120;

/// Minimum dynamic uniform offset stride for skinning parameter slots.
pub const MIN_SKIN_PARAM_STRIDE_BYTES: u64 = 256;

/// UE 5.9.0 `RayTracingDynamicGeometryCollection.cpp` periodic full-rebuild policy:
/// force a clean full BLAS rebuild after this many consecutive hardware refits so BVH
/// traversal quality does not degrade on large skeletal/cloth/morph/WPO deformations.
pub const MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD: u32 = 64;

/// Maximum forced periodic full BLAS rebuilds per frame to keep frame times bounded.
pub const MAX_FORCED_FULL_REBUILDS_PER_FRAME: usize = 4;

/// Resolved word-addressed source layout for reading arbitrary non-skinned or external
/// vertex buffers directly in `cs_rt_skin_triangles` (raw-VB mode) or `cs_rt_wpo_deform`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawVertexTriLayout {
    pub pos_base_word: u32,
    pub pos_stride_words: u32,
    pub normal_mode: SkinNormalMode,
    pub norm_base_word: u32,
    pub norm_stride_words: u32,
    pub has_tangent: bool,
    pub tan_base_word: u32,
    pub tan_stride_words: u32,
    pub has_uv: bool,
    pub uv_base_word: u32,
    pub uv_stride_words: u32,
}

/// Resolves word-addressed vertex attribute offsets/strides for raw-VB GPU triangle updates
/// (Morph/Cloth `external_vb`, dynamic CPU VB `update_mesh_vertices`) and WPO compute deformation.
pub fn resolve_raw_vertex_tri_layout(
    streams: Option<&[NativeMeshVertexStreamDesc]>,
    vertex_pos_offset: u64,
    vertex_stride: u64,
    raw_vertex_stride: u64,
    vertex_count: u32,
    vb_size_bytes: u64,
) -> Option<RawVertexTriLayout> {
    if vertex_count < 3 || vb_size_bytes < 12 {
        return None;
    }
    if let Some(ss) = streams.filter(|s| !s.is_empty()) {
        let mut pos: Option<(u32, u32)> = None;
        let mut normal_mode = SkinNormalMode::None;
        let mut norm_base_word = 0u32;
        let mut norm_stride_words = 0u32;
        let mut has_tangent = false;
        let mut tan_base_word = 0u32;
        let mut tan_stride_words = 0u32;
        let mut has_uv = false;
        let mut uv_base_word = 0u32;
        let mut uv_stride_words = 0u32;
        for stream in ss {
            let s_off = stream.offset;
            let stride = stream.array_stride;
            if stride == 0 || (s_off & 3) != 0 || (stride & 3) != 0 {
                continue;
            }
            for attr in &stream.attributes {
                if (attr.offset & 3) != 0 {
                    continue;
                }
                let abs_bytes = s_off.checked_add(attr.offset)?;
                let base_word = u32::try_from(abs_bytes / 4).ok()?;
                let stride_words = u32::try_from(stride / 4).ok()?;
                match attr.shader_location {
                    0 if attr.format.starts_with("float32x3")
                        || attr.format.starts_with("float32x4") =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 12, vertex_count, vb_size_bytes) {
                            pos = Some((base_word, stride_words));
                        }
                    }
                    14 if attr.format == "uint32" => {
                        if check_stream_bounds(abs_bytes, stride, 4, vertex_count, vb_size_bytes) {
                            normal_mode = SkinNormalMode::TangentFrame32;
                            norm_base_word = base_word;
                            norm_stride_words = stride_words;
                            has_tangent = true;
                        }
                    }
                    1 if normal_mode != SkinNormalMode::TangentFrame32
                        && (attr.format.starts_with("float32x3")
                            || attr.format.starts_with("float32x4")) =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 12, vertex_count, vb_size_bytes) {
                            normal_mode = SkinNormalMode::Float32x3;
                            norm_base_word = base_word;
                            norm_stride_words = stride_words;
                        }
                    }
                    2 if attr.format.starts_with("float32x2") => {
                        if check_stream_bounds(abs_bytes, stride, 8, vertex_count, vb_size_bytes) {
                            has_uv = true;
                            uv_base_word = base_word;
                            uv_stride_words = stride_words;
                        }
                    }
                    3 if normal_mode != SkinNormalMode::TangentFrame32
                        && attr.format.starts_with("float32x4") =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 16, vertex_count, vb_size_bytes) {
                            has_tangent = true;
                            tan_base_word = base_word;
                            tan_stride_words = stride_words;
                        }
                    }
                    _ => {}
                }
            }
        }
        let (pos_base_word, pos_stride_words) = pos?;
        return Some(RawVertexTriLayout {
            pos_base_word,
            pos_stride_words,
            normal_mode,
            norm_base_word,
            norm_stride_words,
            has_tangent,
            tan_base_word,
            tan_stride_words,
            has_uv,
            uv_base_word,
            uv_stride_words,
        });
    }

    let stride = if raw_vertex_stride >= 12 {
        raw_vertex_stride
    } else {
        vertex_stride
    };
    if stride < 12 || (vertex_pos_offset & 3) != 0 || (stride & 3) != 0 {
        return None;
    }
    if !check_stream_bounds(vertex_pos_offset, stride, 12, vertex_count, vb_size_bytes) {
        return None;
    }
    let pos_base_word = u32::try_from(vertex_pos_offset / 4).ok()?;
    let stride_words = u32::try_from(stride / 4).ok()?;
    let has_norm = stride >= 24
        && check_stream_bounds(vertex_pos_offset + 12, stride, 12, vertex_count, vb_size_bytes);
    let has_uv = stride >= 32
        && check_stream_bounds(vertex_pos_offset + 24, stride, 8, vertex_count, vb_size_bytes);
    let has_tan = stride >= 48
        && check_stream_bounds(vertex_pos_offset + 32, stride, 16, vertex_count, vb_size_bytes);
    Some(RawVertexTriLayout {
        pos_base_word,
        pos_stride_words: stride_words,
        normal_mode: if has_norm {
            SkinNormalMode::Float32x3
        } else {
            SkinNormalMode::None
        },
        norm_base_word: if has_norm { pos_base_word + 3 } else { 0 },
        norm_stride_words: if has_norm { stride_words } else { 0 },
        has_tangent: has_tan,
        tan_base_word: if has_tan { pos_base_word + 8 } else { 0 },
        tan_stride_words: if has_tan { stride_words } else { 0 },
        has_uv,
        uv_base_word: if has_uv { pos_base_word + 6 } else { 0 },
        uv_stride_words: if has_uv { stride_words } else { 0 },
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum SkinJointsFormat {
    F32x4 = 0,
    U16x4 = 1,
    U8x4 = 2,
    U32x4 = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum SkinWeightsFormat {
    F32x4 = 0,
    Unorm8x4 = 1,
    Unorm16x4 = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum SkinNormalMode {
    None = 0,
    Float32x3 = 1,
    TangentFrame32 = 2,
}

/// Resolved word-addressed source layout for reading bind-pose vertex attributes in `cs_rt_skin_vertices`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SkinSourceLayout {
    pub pos_base_word: u32,
    pub pos_stride_words: u32,
    pub joints_base_word: u32,
    pub joints_stride_words: u32,
    pub joints_format: SkinJointsFormat,
    pub weights_base_word: u32,
    pub weights_stride_words: u32,
    pub weights_format: SkinWeightsFormat,
    pub normal_mode: SkinNormalMode,
    pub norm_base_word: u32,
    pub norm_stride_words: u32,
    pub has_tangent: bool,
    pub tan_base_word: u32,
    pub tan_stride_words: u32,
}

impl SkinSourceLayout {
    #[inline]
    pub fn pack_flags(self, skin_local: bool) -> u32 {
        (u32::from(skin_local))
            | ((self.joints_format as u32) << 1)
            | ((self.weights_format as u32) << 3)
            | ((self.normal_mode as u32) << 5)
            | (u32::from(self.has_tangent) << 7)
    }
}

#[inline]
fn check_stream_bounds(
    base_bytes: u64,
    stride_bytes: u64,
    elem_bytes: u64,
    vertex_count: u32,
    vb_size_bytes: u64,
) -> bool {
    if vertex_count == 0 || stride_bytes == 0 || (base_bytes & 3) != 0 || (stride_bytes & 3) != 0 {
        return false;
    }
    let last_off = (vertex_count as u64 - 1)
        .checked_mul(stride_bytes)
        .and_then(|o| o.checked_add(base_bytes))
        .and_then(|o| o.checked_add(elem_bytes));
    matches!(last_off, Some(end) if end <= vb_size_bytes)
}

/// Resolves the GPU skinning source attribute layout from explicit split-stream descriptors,
/// `MeshMeta.vertex_layout_id`, or canonical `raw_vertex_stride == 80`.
pub fn resolve_skin_source_layout(
    streams: Option<&[NativeMeshVertexStreamDesc]>,
    vertex_layout_id: Option<u16>,
    raw_vertex_stride: u64,
    vertex_count: u32,
    vb_size_bytes: u64,
) -> Option<SkinSourceLayout> {
    if vertex_count < 3 || vb_size_bytes < 12 {
        return None;
    }

    if let Some(ss) = streams.filter(|s| !s.is_empty()) {
        let mut pos: Option<(u32, u32)> = None;
        let mut joints: Option<(u32, u32, SkinJointsFormat)> = None;
        let mut weights: Option<(u32, u32, SkinWeightsFormat)> = None;
        let mut normal_mode = SkinNormalMode::None;
        let mut norm_base_word = 0u32;
        let mut norm_stride_words = 0u32;
        let mut has_tangent = false;
        let mut tan_base_word = 0u32;
        let mut tan_stride_words = 0u32;

        for stream in ss {
            let s_off = stream.offset;
            let stride = stream.array_stride;
            if stride == 0 || (s_off & 3) != 0 || (stride & 3) != 0 {
                continue;
            }
            for attr in &stream.attributes {
                if (attr.offset & 3) != 0 {
                    continue;
                }
                let abs_bytes = s_off.checked_add(attr.offset)?;
                let base_word = u32::try_from(abs_bytes / 4).ok()?;
                let stride_words = u32::try_from(stride / 4).ok()?;
                match attr.shader_location {
                    0 if attr.format.starts_with("float32x3")
                        || attr.format.starts_with("float32x4") =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 12, vertex_count, vb_size_bytes) {
                            pos = Some((base_word, stride_words));
                        }
                    }
                    4 => {
                        let parsed = match attr.format.as_str() {
                            "float32x4" => Some((SkinJointsFormat::F32x4, 16u64)),
                            "uint16x4" => Some((SkinJointsFormat::U16x4, 8u64)),
                            "uint8x4" => Some((SkinJointsFormat::U8x4, 4u64)),
                            "uint32x4" => Some((SkinJointsFormat::U32x4, 16u64)),
                            _ => None,
                        };
                        if let Some((fmt, elem_bytes)) = parsed {
                            if check_stream_bounds(
                                abs_bytes,
                                stride,
                                elem_bytes,
                                vertex_count,
                                vb_size_bytes,
                            ) {
                                joints = Some((base_word, stride_words, fmt));
                            }
                        }
                    }
                    5 => {
                        let parsed = match attr.format.as_str() {
                            "float32x4" => Some((SkinWeightsFormat::F32x4, 16u64)),
                            "unorm8x4" => Some((SkinWeightsFormat::Unorm8x4, 4u64)),
                            "unorm16x4" => Some((SkinWeightsFormat::Unorm16x4, 8u64)),
                            _ => None,
                        };
                        if let Some((fmt, elem_bytes)) = parsed {
                            if check_stream_bounds(
                                abs_bytes,
                                stride,
                                elem_bytes,
                                vertex_count,
                                vb_size_bytes,
                            ) {
                                weights = Some((base_word, stride_words, fmt));
                            }
                        }
                    }
                    14 if attr.format == "uint32" => {
                        if check_stream_bounds(abs_bytes, stride, 4, vertex_count, vb_size_bytes) {
                            normal_mode = SkinNormalMode::TangentFrame32;
                            norm_base_word = base_word;
                            norm_stride_words = stride_words;
                            has_tangent = true;
                        }
                    }
                    1 if normal_mode != SkinNormalMode::TangentFrame32
                        && (attr.format.starts_with("float32x3")
                            || attr.format.starts_with("float32x4")) =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 12, vertex_count, vb_size_bytes) {
                            normal_mode = SkinNormalMode::Float32x3;
                            norm_base_word = base_word;
                            norm_stride_words = stride_words;
                        }
                    }
                    3 if normal_mode != SkinNormalMode::TangentFrame32
                        && attr.format.starts_with("float32x4") =>
                    {
                        if check_stream_bounds(abs_bytes, stride, 16, vertex_count, vb_size_bytes) {
                            has_tangent = true;
                            tan_base_word = base_word;
                            tan_stride_words = stride_words;
                        }
                    }
                    _ => {}
                }
            }
        }

        let (pos_base_word, pos_stride_words) = pos?;
        let (joints_base_word, joints_stride_words, joints_format) = joints?;
        let (weights_base_word, weights_stride_words, weights_format) = weights?;
        return Some(SkinSourceLayout {
            pos_base_word,
            pos_stride_words,
            joints_base_word,
            joints_stride_words,
            joints_format,
            weights_base_word,
            weights_stride_words,
            weights_format,
            normal_mode,
            norm_base_word,
            norm_stride_words,
            has_tangent,
            tan_base_word,
            tan_stride_words,
        });
    }

    let layout_id = vertex_layout_id.unwrap_or(0);
    let n = vertex_count as u64;
    if layout_id == u16::from(VERTEX_LAYOUT_ID_SKINNED_PACKED_36) {
        let total = n.checked_mul(36)?;
        if vb_size_bytes < total {
            return None;
        }
        let tf_base_word = u32::try_from(n.checked_mul(32)? / 4).ok()?;
        return Some(SkinSourceLayout {
            pos_base_word: 0,
            pos_stride_words: 6,
            joints_base_word: 3,
            joints_stride_words: 6,
            joints_format: SkinJointsFormat::U16x4,
            weights_base_word: 5,
            weights_stride_words: 6,
            weights_format: SkinWeightsFormat::Unorm8x4,
            normal_mode: SkinNormalMode::TangentFrame32,
            norm_base_word: tf_base_word,
            norm_stride_words: 1,
            has_tangent: true,
            tan_base_word: 0,
            tan_stride_words: 0,
        });
    }
    if layout_id == u16::from(VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40) {
        let total = n.checked_mul(40)?;
        if vb_size_bytes < total {
            return None;
        }
        let tf_base_word = u32::try_from(n.checked_mul(36)? / 4).ok()?;
        return Some(SkinSourceLayout {
            pos_base_word: 0,
            pos_stride_words: 7,
            joints_base_word: 3,
            joints_stride_words: 7,
            joints_format: SkinJointsFormat::U16x4,
            weights_base_word: 5,
            weights_stride_words: 7,
            weights_format: SkinWeightsFormat::Unorm16x4,
            normal_mode: SkinNormalMode::TangentFrame32,
            norm_base_word: tf_base_word,
            norm_stride_words: 1,
            has_tangent: true,
            tan_base_word: 0,
            tan_stride_words: 0,
        });
    }
    if layout_id == u16::from(VERTEX_LAYOUT_ID_SKINNED_DEPTH_24) {
        let total = n.checked_mul(24)?;
        if vb_size_bytes < total {
            return None;
        }
        return Some(SkinSourceLayout {
            pos_base_word: 0,
            pos_stride_words: 6,
            joints_base_word: 3,
            joints_stride_words: 6,
            joints_format: SkinJointsFormat::U16x4,
            weights_base_word: 5,
            weights_stride_words: 6,
            weights_format: SkinWeightsFormat::Unorm8x4,
            normal_mode: SkinNormalMode::None,
            norm_base_word: 0,
            norm_stride_words: 0,
            has_tangent: false,
            tan_base_word: 0,
            tan_stride_words: 0,
        });
    }
    if (layout_id == u16::from(VERTEX_LAYOUT_ID_LEGACY_SKINNED_80) && raw_vertex_stride == 80)
        || raw_vertex_stride == 80
    {
        let total = n.checked_mul(80)?;
        if vb_size_bytes < total {
            return None;
        }
        return Some(SkinSourceLayout {
            pos_base_word: 0,
            pos_stride_words: 20,
            joints_base_word: 12,
            joints_stride_words: 20,
            joints_format: SkinJointsFormat::F32x4,
            weights_base_word: 16,
            weights_stride_words: 20,
            weights_format: SkinWeightsFormat::F32x4,
            normal_mode: SkinNormalMode::Float32x3,
            norm_base_word: 3,
            norm_stride_words: 20,
            has_tangent: true,
            tan_base_word: 8,
            tan_stride_words: 20,
        });
    }

    None
}

/// Returns true if any dirty joint range `(start, count)` overlaps `[base_joint, next_base_joint)`.
#[inline]
pub fn dirty_ranges_overlap_skin(
    base_joint: u32,
    next_base_joint: u32,
    dirty_ranges: &[(u32, u32)],
) -> bool {
    for &(start, count) in dirty_ranges {
        if count == 0 {
            continue;
        }
        let end = start.saturating_add(count);
        if base_joint < end && start < next_base_joint {
            return true;
        }
    }
    false
}

/// Canonicalizes a 4x4 matrix to bit representation (normalizing `-0.0` to `+0.0`).
#[inline]
pub fn canonical_mat4_bits(m: &[f32; 16]) -> [u32; 16] {
    let mut bits = [0u32; 16];
    for (dst, &v) in bits.iter_mut().zip(m.iter()) {
        *dst = if v == 0.0 { 0.0f32.to_bits() } else { v.to_bits() };
    }
    bits
}

/// Returns true when a cached skinned pose has exceeded the idle frame-age retirement window.
#[inline]
pub fn should_retire_skinned_pose(current_frame: u64, last_seen_frame: u64) -> bool {
    current_frame.saturating_sub(last_seen_frame) >= SKINNED_POSE_RETIRE_FRAMES
}

/// Returns true when admitting an additional skinned pose stays within both instance and byte caps.
#[inline]
pub fn can_admit_skinned_pose(current_count: usize, current_bytes: u64, add_bytes: u64) -> bool {
    current_count < MAX_SKINNED_RT_INSTANCES
        && current_bytes.saturating_add(add_bytes) <= MAX_SKINNED_RT_BYTES
}

/// Pass 1 WGSL: GPU vertex skinning (LBS + Dual-Quaternion, all 4 canonical layouts + split SOA).
pub const WGSL_RT_SKIN_VERTICES: &str = r#"
struct SkinVertexParams {
  // x=vertex_count, y=skin_base_joint, z=flags, w=pos_base_word
  meta0: vec4<u32>,
  // x=pos_stride_words, y=joints_base_word, z=joints_stride_words, w=weights_base_word
  meta1: vec4<u32>,
  // x=weights_stride_words, y=norm_base_word, z=norm_stride_words, w=tan_base_word
  meta2: vec4<u32>,
  // x=tan_stride_words, y=vb_word_count, z=0, w=0
  meta3: vec4<u32>,
  world: mat4x4<f32>,
};

struct SkinnedVertex {
  px: f32,
  py: f32,
  pz: f32,
  norm_oct: u32,
  tan_oct: u32,
  tan_flags: u32,
};

@group(0) @binding(0) var<uniform> u_skin: SkinVertexParams;
@group(0) @binding(1) var<storage, read> s_raw_vb: array<u32>;
@group(0) @binding(2) var<storage, read> s_skin_joints: array<mat4x4<f32>>;
@group(0) @binding(3) var<storage, read_write> s_skinned_vb: array<SkinnedVertex>;

fn pack_oct_snorm2x16(v: vec3<f32>) -> u32 {
  let len2 = dot(v, v);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), v * inverseSqrt(len2), len2 > 1e-12);
  let l1 = max(abs(n.x) + abs(n.y) + abs(n.z), 1e-8);
  var ox = n.x / l1;
  var oy = n.y / l1;
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, ox >= 0.0);
    let sy = select(-1.0, 1.0, oy >= 0.0);
    let tx = (1.0 - abs(oy)) * sx;
    let ty = (1.0 - abs(ox)) * sy;
    ox = tx;
    oy = ty;
  }
  return pack2x16snorm(vec2<f32>(clamp(ox, -1.0, 1.0), clamp(oy, -1.0, 1.0)));
}

struct DecodedFrame {
  n: vec3<f32>,
  t: vec4<f32>,
};

fn decode_tangent_frame32(word: u32) -> DecodedFrame {
  var nx = (f32(word & 2047u) / 2047.0) * 2.0 - 1.0;
  var ny = (f32((word >> 11u) & 2047u) / 2047.0) * 2.0 - 1.0;
  let nz = 1.0 - abs(nx) - abs(ny);
  let fold = max(-nz, 0.0);
  nx += select(fold, -fold, nx >= 0.0);
  ny += select(fold, -fold, ny >= 0.0);
  let n_raw = vec3<f32>(nx, ny, nz);
  let n_inv = inverseSqrt(max(dot(n_raw, n_raw), 1e-24));
  let n = n_raw * n_inv;

  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let ax = vec3<f32>(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bx = vec3<f32>(b, sign_z + n.y * n.y * a, -n.y);

  let diamond = f32((word >> 22u) & 511u) / 512.0;
  let dx = select(4.0 * diamond - 3.0, 1.0 - 4.0 * diamond, diamond < 0.5);
  let dy = (1.0 - abs(dx)) * select(-1.0, 1.0, diamond < 0.5);
  let scale = inverseSqrt(max(dx * dx + dy * dy, 1e-24));
  let t_xyz = (ax * dx + bx * dy) * scale;
  let t_w = select(1.0, -1.0, (word >> 31u) != 0u);
  return DecodedFrame(n, vec4<f32>(t_xyz, t_w));
}

@compute @workgroup_size(64)
fn cs_rt_skin_vertices(@builtin(global_invocation_id) gid: vec3<u32>) {
  let v = gid.x;
  let vertex_count = u_skin.meta0.x;
  if (v >= vertex_count) {
    return;
  }

  let base_j = u_skin.meta0.y;
  let flags = u_skin.meta0.z;
  let skin_local = (flags & 1u) != 0u;
  let joints_fmt = (flags >> 1u) & 3u;
  let weights_fmt = (flags >> 3u) & 3u;
  let normal_mode = (flags >> 5u) & 3u;
  let has_tangent_attr = (flags & 128u) != 0u;

  let vb_max = max(u_skin.meta3.y, 1u) - 1u;

  let pb = u_skin.meta0.w + v * u_skin.meta1.x;
  let pos = vec3<f32>(
    bitcast<f32>(s_raw_vb[min(pb + 0u, vb_max)]),
    bitcast<f32>(s_raw_vb[min(pb + 1u, vb_max)]),
    bitcast<f32>(s_raw_vb[min(pb + 2u, vb_max)]),
  );

  let jb = u_skin.meta1.y + v * u_skin.meta1.z;
  var joints = vec4<u32>(0u, 0u, 0u, 0u);
  if (joints_fmt == 0u) {
    let jf0 = bitcast<f32>(s_raw_vb[min(jb + 0u, vb_max)]);
    let jf1 = bitcast<f32>(s_raw_vb[min(jb + 1u, vb_max)]);
    let jf2 = bitcast<f32>(s_raw_vb[min(jb + 2u, vb_max)]);
    let jf3 = bitcast<f32>(s_raw_vb[min(jb + 3u, vb_max)]);
    joints = vec4<u32>(
      u32(max(jf0, 0.0) + 0.5),
      u32(max(jf1, 0.0) + 0.5),
      u32(max(jf2, 0.0) + 0.5),
      u32(max(jf3, 0.0) + 0.5),
    );
  } else if (joints_fmt == 1u) {
    let jw0 = s_raw_vb[min(jb + 0u, vb_max)];
    let jw1 = s_raw_vb[min(jb + 1u, vb_max)];
    joints = vec4<u32>(jw0 & 0xffffu, jw0 >> 16u, jw1 & 0xffffu, jw1 >> 16u);
  } else if (joints_fmt == 2u) {
    let jw0 = s_raw_vb[min(jb, vb_max)];
    joints = vec4<u32>(
      jw0 & 0xffu,
      (jw0 >> 8u) & 0xffu,
      (jw0 >> 16u) & 0xffu,
      (jw0 >> 24u) & 0xffu,
    );
  } else {
    joints = vec4<u32>(
      s_raw_vb[min(jb + 0u, vb_max)],
      s_raw_vb[min(jb + 1u, vb_max)],
      s_raw_vb[min(jb + 2u, vb_max)],
      s_raw_vb[min(jb + 3u, vb_max)],
    );
  }

  let wb = u_skin.meta1.w + v * u_skin.meta2.x;
  var weights = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  if (weights_fmt == 0u) {
    weights = vec4<f32>(
      bitcast<f32>(s_raw_vb[min(wb + 0u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(wb + 1u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(wb + 2u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(wb + 3u, vb_max)]),
    );
  } else if (weights_fmt == 1u) {
    weights = unpack4x8unorm(s_raw_vb[min(wb, vb_max)]);
  } else {
    let w_lo = unpack2x16unorm(s_raw_vb[min(wb + 0u, vb_max)]);
    let w_hi = unpack2x16unorm(s_raw_vb[min(wb + 1u, vb_max)]);
    weights = vec4<f32>(w_lo.x, w_lo.y, w_hi.x, w_hi.y);
  }

  var raw_n = vec3<f32>(0.0, 1.0, 0.0);
  var raw_t = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  var has_normal = false;
  var has_tangent = false;
  if (normal_mode == 2u) {
    let nb = u_skin.meta2.y + v * u_skin.meta2.z;
    let decoded = decode_tangent_frame32(s_raw_vb[min(nb, vb_max)]);
    raw_n = decoded.n;
    raw_t = decoded.t;
    has_normal = true;
    has_tangent = true;
  } else if (normal_mode == 1u) {
    let nb = u_skin.meta2.y + v * u_skin.meta2.z;
    raw_n = vec3<f32>(
      bitcast<f32>(s_raw_vb[min(nb + 0u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(nb + 1u, vb_max)]),
      bitcast<f32>(s_raw_vb[min(nb + 2u, vb_max)]),
    );
    has_normal = dot(raw_n, raw_n) > 1e-8;
    if (has_tangent_attr) {
      let tb = u_skin.meta2.w + v * u_skin.meta3.x;
      raw_t = vec4<f32>(
        bitcast<f32>(s_raw_vb[min(tb + 0u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 1u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 2u, vb_max)]),
        bitcast<f32>(s_raw_vb[min(tb + 3u, vb_max)]),
      );
      has_tangent = dot(raw_t.xyz, raw_t.xyz) > 1e-8 && abs(raw_t.w) <= 1.5;
    }
  }

  let ident = mat4x4<f32>(
    vec4<f32>(1.0, 0.0, 0.0, 0.0),
    vec4<f32>(0.0, 1.0, 0.0, 0.0),
    vec4<f32>(0.0, 0.0, 1.0, 0.0),
    vec4<f32>(0.0, 0.0, 0.0, 1.0),
  );
  var skin_mat = u_skin.world;
  if (skin_local) {
    skin_mat = ident;
  }
  let w_sum = weights.x + weights.y + weights.z + weights.w;
  let joint_len = arrayLength(&s_skin_joints);
  if (w_sum > 1e-5 && joint_len > 0u) {
    let max_j = joint_len - 1u;
    let slot_a = s_skin_joints[min(base_j + joints.x, max_j)];
    let slot_b = s_skin_joints[min(base_j + joints.y, max_j)];
    let slot_c = s_skin_joints[min(base_j + joints.z, max_j)];
    let slot_d = s_skin_joints[min(base_j + joints.w, max_j)];

    var blended =
      slot_a * weights.x +
      slot_b * weights.y +
      slot_c * weights.z +
      slot_d * weights.w;

    if (slot_a[3].w < -0.5) {
      let dq_w = vec4<f32>(
        weights.x,
        select(weights.y, -weights.y, dot(slot_a[0], slot_b[0]) < 0.0),
        select(weights.z, -weights.z, dot(slot_a[0], slot_c[0]) < 0.0),
        select(weights.w, -weights.w, dot(slot_a[0], slot_d[0]) < 0.0),
      );
      let dq_real =
        slot_a[0] * dq_w.x +
        slot_b[0] * dq_w.y +
        slot_c[0] * dq_w.z +
        slot_d[0] * dq_w.w;
      let dq_len = length(dq_real);
      if (dq_len > 1e-8) {
        let dq_q = dq_real / dq_len;
        let dq_t4 = (
          slot_a[1] * dq_w.x +
          slot_b[1] * dq_w.y +
          slot_c[1] * dq_w.z +
          slot_d[1] * dq_w.w
        ) / dq_len;
        let dq_s = (
          slot_a[2].x * weights.x +
          slot_b[2].x * weights.y +
          slot_c[2].x * weights.z +
          slot_d[2].x * weights.w
        ) / w_sum;
        let dq_t = 2.0 * (dq_q.w * dq_t4.xyz - dq_t4.w * dq_q.xyz + cross(dq_q.xyz, dq_t4.xyz));
        let dq_2 = dq_q.xyz * 2.0;
        let dq_xx = dq_q.x * dq_2.x;
        let dq_yy = dq_q.y * dq_2.y;
        let dq_zz = dq_q.z * dq_2.z;
        let dq_xy = dq_q.x * dq_2.y;
        let dq_xz = dq_q.x * dq_2.z;
        let dq_yz = dq_q.y * dq_2.z;
        let dq_wx = dq_q.w * dq_2.x;
        let dq_wy = dq_q.w * dq_2.y;
        let dq_wz = dq_q.w * dq_2.z;
        blended = mat4x4<f32>(
          vec4<f32>(dq_s * vec3<f32>(1.0 - dq_yy - dq_zz, dq_xy + dq_wz, dq_xz - dq_wy), 0.0),
          vec4<f32>(dq_s * vec3<f32>(dq_xy - dq_wz, 1.0 - dq_xx - dq_zz, dq_yz + dq_wx), 0.0),
          vec4<f32>(dq_s * vec3<f32>(dq_xz + dq_wy, dq_yz - dq_wx, 1.0 - dq_xx - dq_yy), 0.0),
          vec4<f32>(dq_t, 1.0),
        );
      }
    }

    if (skin_local) {
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz, 0.0),
        vec4<f32>(blended[1].xyz, 0.0),
        vec4<f32>(blended[2].xyz, 0.0),
        vec4<f32>(blended[3].xyz, 1.0),
      );
    } else {
      let translation = u_skin.world[3].xyz;
      skin_mat = mat4x4<f32>(
        vec4<f32>(blended[0].xyz - translation * blended[0].w, 0.0),
        vec4<f32>(blended[1].xyz - translation * blended[1].w, 0.0),
        vec4<f32>(blended[2].xyz - translation * blended[2].w, 0.0),
        vec4<f32>(blended[3].xyz + translation * (1.0 - blended[3].w), 1.0),
      );
    }
  }

  let posed_pos = (skin_mat * vec4<f32>(pos, 1.0)).xyz;
  let c0 = skin_mat[0].xyz;
  let c1 = skin_mat[1].xyz;
  let c2 = skin_mat[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);

  var norm_oct = pack_oct_snorm2x16(vec3<f32>(0.0, 1.0, 0.0));
  var tan_oct = pack_oct_snorm2x16(vec3<f32>(1.0, 0.0, 0.0));
  var tan_flags = 0u;

  if (has_normal) {
    let wn = (cross(c1, c2) * raw_n.x + cross(c2, c0) * raw_n.y + cross(c0, c1) * raw_n.z) * det_sign;
    let wn_len2 = dot(wn, wn);
    if (wn_len2 > 1e-12) {
      norm_oct = pack_oct_snorm2x16(wn * inverseSqrt(wn_len2));
      tan_flags |= 2u;
    }
  }

  if (has_tangent) {
    let wt = (skin_mat * vec4<f32>(raw_t.xyz, 0.0)).xyz;
    let wt_len2 = dot(wt, wt);
    if (wt_len2 > 1e-12) {
      tan_oct = pack_oct_snorm2x16(wt * inverseSqrt(wt_len2));
      tan_flags |= 4u;
      let t_sign = select(1.0, raw_t.w, abs(raw_t.w) > 0.5) * det_sign;
      if (t_sign < 0.0) {
        tan_flags |= 1u;
      }
    }
  }

  s_skinned_vb[v] = SkinnedVertex(
    posed_pos.x,
    posed_pos.y,
    posed_pos.z,
    norm_oct,
    tan_oct,
    tan_flags,
  );
}
"#;

/// Pass 2 WGSL: builds posed/deformed 48 B `SceneRtTriangle` records in `triangle_buffer`.
/// Supports BOTH 24 B packed `SkinnedVertex` (skinning & WPO) AND raw strided vertex buffers
/// (`external_vb` Morph/Cloth and dynamic CPU VB `update_mesh_vertices`) with zero copies.
pub const WGSL_RT_SKIN_TRIANGLES: &str = r#"
struct SkinTriParams {
  // x=tri_count, y=first_index, z=static_tri_base, w=dyn_tri_base
  meta0: vec4<u32>,
  // x=vertex_count, y=base_vertex, z=flags, w=pos_base_word
  // flags: bit0=indexed, bit1=u32_idx, bit2=has_static_uvs, bit3=raw_vb_mode,
  //        bits4..5=raw_normal_mode (0=none,1=f32x3,2=tangentFrame32), bit6=raw_has_tangent
  meta1: vec4<u32>,
  // x=pos_stride_words, y=norm_base_word, z=norm_stride_words, w=tan_base_word
  meta2: vec4<u32>,
  // x=tan_stride_words, y=vb_word_count, z=0, w=0
  meta3: vec4<u32>,
};

struct LoadedRtVertex {
  pos: vec3<f32>,
  norm_oct: u32,
  tan_oct: u32,
  tan_flags: u32,
};

struct SceneRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u_tri: SkinTriParams;
@group(0) @binding(1) var<storage, read> s_vtx_words: array<u32>;
@group(0) @binding(2) var<storage, read> s_raw_ib: array<u32>;
@group(0) @binding(3) var<storage, read_write> s_rt_tris: array<SceneRtTriangle>;

fn pack_oct_snorm2x16(v: vec3<f32>) -> u32 {
  let len2 = dot(v, v);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), v * inverseSqrt(len2), len2 > 1e-12);
  let l1 = max(abs(n.x) + abs(n.y) + abs(n.z), 1e-8);
  var ox = n.x / l1;
  var oy = n.y / l1;
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, ox >= 0.0);
    let sy = select(-1.0, 1.0, oy >= 0.0);
    let tx = (1.0 - abs(oy)) * sx;
    let ty = (1.0 - abs(ox)) * sy;
    ox = tx;
    oy = ty;
  }
  return pack2x16snorm(vec2<f32>(clamp(ox, -1.0, 1.0), clamp(oy, -1.0, 1.0)));
}

fn oct_unpack_snorm2x16(packed: u32) -> vec3<f32> {
  let e = unpack2x16snorm(packed);
  var n = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  return normalize(n);
}

struct DecodedTriFrame {
  n: vec3<f32>,
  t: vec4<f32>,
};

fn decode_tri_tangent_frame32(word: u32) -> DecodedTriFrame {
  var nx = (f32(word & 2047u) / 2047.0) * 2.0 - 1.0;
  var ny = (f32((word >> 11u) & 2047u) / 2047.0) * 2.0 - 1.0;
  let nz = 1.0 - abs(nx) - abs(ny);
  let fold = max(-nz, 0.0);
  nx += select(fold, -fold, nx >= 0.0);
  ny += select(fold, -fold, ny >= 0.0);
  let n_raw = vec3<f32>(nx, ny, nz);
  let n = n_raw * inverseSqrt(max(dot(n_raw, n_raw), 1e-24));

  let sign_z = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sign_z + n.z);
  let b = n.x * n.y * a;
  let ax = vec3<f32>(1.0 + sign_z * n.x * n.x * a, sign_z * b, -sign_z * n.x);
  let bx = vec3<f32>(b, sign_z + n.y * n.y * a, -n.y);

  let diamond = f32((word >> 22u) & 511u) / 512.0;
  let dx = select(4.0 * diamond - 3.0, 1.0 - 4.0 * diamond, diamond < 0.5);
  let dy = (1.0 - abs(dx)) * select(-1.0, 1.0, diamond < 0.5);
  let scale = inverseSqrt(max(dx * dx + dy * dy, 1e-24));
  let t_xyz = (ax * dx + bx * dy) * scale;
  let t_w = select(1.0, -1.0, (word >> 31u) != 0u);
  return DecodedTriFrame(n, vec4<f32>(t_xyz, t_w));
}

fn load_rt_vertex(v: u32, flags: u32) -> LoadedRtVertex {
  let vb_max = max(arrayLength(&s_vtx_words), 1u) - 1u;
  if ((flags & 8u) == 0u) {
    let base = v * 6u;
    let pos = vec3<f32>(
      bitcast<f32>(s_vtx_words[min(base + 0u, vb_max)]),
      bitcast<f32>(s_vtx_words[min(base + 1u, vb_max)]),
      bitcast<f32>(s_vtx_words[min(base + 2u, vb_max)]),
    );
    return LoadedRtVertex(
      pos,
      s_vtx_words[min(base + 3u, vb_max)],
      s_vtx_words[min(base + 4u, vb_max)],
      s_vtx_words[min(base + 5u, vb_max)],
    );
  }
  let pb = u_tri.meta1.w + v * u_tri.meta2.x;
  let pos = vec3<f32>(
    bitcast<f32>(s_vtx_words[min(pb + 0u, vb_max)]),
    bitcast<f32>(s_vtx_words[min(pb + 1u, vb_max)]),
    bitcast<f32>(s_vtx_words[min(pb + 2u, vb_max)]),
  );
  let raw_norm_mode = (flags >> 4u) & 3u;
  let raw_has_tan = (flags & 64u) != 0u;
  var norm_oct = pack_oct_snorm2x16(vec3<f32>(0.0, 1.0, 0.0));
  var tan_oct = pack_oct_snorm2x16(vec3<f32>(1.0, 0.0, 0.0));
  var tan_flags = 0u;
  if (raw_norm_mode == 2u) {
    let nb = u_tri.meta2.y + v * u_tri.meta2.z;
    let dec = decode_tri_tangent_frame32(s_vtx_words[min(nb, vb_max)]);
    norm_oct = pack_oct_snorm2x16(dec.n);
    tan_oct = pack_oct_snorm2x16(dec.t.xyz);
    tan_flags = 6u | select(0u, 1u, dec.t.w < 0.0);
  } else if (raw_norm_mode == 1u) {
    let nb = u_tri.meta2.y + v * u_tri.meta2.z;
    let rn = vec3<f32>(
      bitcast<f32>(s_vtx_words[min(nb + 0u, vb_max)]),
      bitcast<f32>(s_vtx_words[min(nb + 1u, vb_max)]),
      bitcast<f32>(s_vtx_words[min(nb + 2u, vb_max)]),
    );
    if (dot(rn, rn) > 1e-8) {
      norm_oct = pack_oct_snorm2x16(rn);
      tan_flags |= 2u;
    }
    if (raw_has_tan) {
      let tb = u_tri.meta2.w + v * u_tri.meta3.x;
      let rt = vec4<f32>(
        bitcast<f32>(s_vtx_words[min(tb + 0u, vb_max)]),
        bitcast<f32>(s_vtx_words[min(tb + 1u, vb_max)]),
        bitcast<f32>(s_vtx_words[min(tb + 2u, vb_max)]),
        bitcast<f32>(s_vtx_words[min(tb + 3u, vb_max)]),
      );
      if (dot(rt.xyz, rt.xyz) > 1e-8 && abs(rt.w) <= 1.5) {
        tan_oct = pack_oct_snorm2x16(rt.xyz);
        tan_flags |= 4u | select(0u, 1u, rt.w < 0.0);
      }
    }
  }
  return LoadedRtVertex(pos, norm_oct, tan_oct, tan_flags);
}

fn fallback_onb_tangent(n: vec3<f32>) -> vec3<f32> {
  let up = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(n.y) < 0.99);
  let c = cross(up, n);
  let l = max(length(c), 1e-8);
  return c / l;
}

fn read_index(idx_pos: u32, is_indexed: bool, is_u32: bool) -> u32 {
  if (!is_indexed) {
    return idx_pos;
  }
  let ib_max = max(arrayLength(&s_raw_ib), 1u) - 1u;
  if (is_u32) {
    return s_raw_ib[min(idx_pos, ib_max)];
  }
  let word = s_raw_ib[min(idx_pos >> 1u, ib_max)];
  return select(word & 0xffffu, word >> 16u, (idx_pos & 1u) != 0u);
}

@compute @workgroup_size(64)
fn cs_rt_skin_triangles(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x;
  let tri_count = u_tri.meta0.x;
  if (t >= tri_count) {
    return;
  }

  let dst_idx = u_tri.meta0.w + t;
  let tri_buf_len = arrayLength(&s_rt_tris);
  if (dst_idx >= tri_buf_len) {
    return;
  }

  let flags = u_tri.meta1.z;
  let is_indexed = (flags & 1u) != 0u;
  let is_u32 = (flags & 2u) != 0u;
  let has_static_uvs = (flags & 4u) != 0u;
  let max_v = max(u_tri.meta1.x, 1u) - 1u;
  let base_v = u_tri.meta1.y;

  let idx_base = u_tri.meta0.y + t * 3u;
  let i0 = min(read_index(idx_base + 0u, is_indexed, is_u32) + base_v, max_v);
  let i1 = min(read_index(idx_base + 1u, is_indexed, is_u32) + base_v, max_v);
  let i2 = min(read_index(idx_base + 2u, is_indexed, is_u32) + base_v, max_v);

  let v0 = load_rt_vertex(i0, flags);
  let v1 = load_rt_vertex(i1, flags);
  let v2 = load_rt_vertex(i2, flags);

  let p0 = v0.pos;
  let p1 = v1.pos;
  let p2 = v2.pos;

  let e1 = p1 - p0;
  let e2 = p2 - p0;
  let cr = cross(e1, e2);
  let cr_len = length(cr);
  let face_n = select(vec3<f32>(0.0, 1.0, 0.0), cr / cr_len, cr_len > 1e-12);
  let world_area = 0.5 * cr_len;
  let face_n_oct = pack_oct_snorm2x16(face_n);

  let n0_oct = select(face_n_oct, v0.norm_oct, (v0.tan_flags & 2u) != 0u);
  let n1_oct = select(face_n_oct, v1.norm_oct, (v1.tan_flags & 2u) != 0u);
  let n2_oct = select(face_n_oct, v2.norm_oct, (v2.tan_flags & 2u) != 0u);

  var w0_uv = vec4<u32>(0u, 0u, 0u, 0u);
  var uv0 = vec2<f32>(0.0, 0.0);
  var uv1 = vec2<f32>(0.0, 0.0);
  var uv2 = vec2<f32>(0.0, 0.0);
  var preserved_vcol_bits = 0x7fffu << 17u;
  if (has_static_uvs) {
    let src_idx = u_tri.meta0.z + t;
    if (src_idx < tri_buf_len) {
      let st = s_rt_tris[src_idx];
      w0_uv = st.w0;
      uv0 = vec2<f32>(bitcast<f32>(st.w0.x), bitcast<f32>(st.w0.y));
      uv1 = vec2<f32>(bitcast<f32>(st.w0.z), bitcast<f32>(st.w0.w));
      uv2 = vec2<f32>(bitcast<f32>(st.w1.x), bitcast<f32>(st.w1.y));
      preserved_vcol_bits = st.w2.w & 0xfffe0000u;
    }
  }

  let du1 = uv1.x - uv0.x;
  let dv1 = uv1.y - uv0.y;
  let du2 = uv2.x - uv0.x;
  let dv2 = uv2.y - uv0.y;
  let det = du1 * dv2 - du2 * dv1;
  let uv_area = 0.5 * abs(det);

  var face_t = fallback_onb_tangent(face_n);
  var t_sign_neg = false;
  let has_vert_tan = ((v0.tan_flags | v1.tan_flags | v2.tan_flags) & 4u) != 0u;
  if (has_vert_tan) {
    let t0 = select(vec3<f32>(0.0), oct_unpack_snorm2x16(v0.tan_oct), (v0.tan_flags & 4u) != 0u);
    let t1 = select(vec3<f32>(0.0), oct_unpack_snorm2x16(v1.tan_oct), (v1.tan_flags & 4u) != 0u);
    let t2 = select(vec3<f32>(0.0), oct_unpack_snorm2x16(v2.tan_oct), (v2.tan_flags & 4u) != 0u);
    let t_avg = t0 + t1 + t2;
    let t_len = length(t_avg);
    if (t_len > 0.25) {
      let t_dir = t_avg / t_len;
      let ortho = t_dir - face_n * dot(t_dir, face_n);
      let o_len = length(ortho);
      if (o_len > 1e-4) {
        face_t = ortho / o_len;
      }
      let s0 = select(1.0, -1.0, (v0.tan_flags & 1u) != 0u);
      let s1 = select(1.0, -1.0, (v1.tan_flags & 1u) != 0u);
      let s2 = select(1.0, -1.0, (v2.tan_flags & 1u) != 0u);
      t_sign_neg = (s0 + s1 + s2) < 0.0;
    }
  } else if (abs(det) > 1e-10) {
    let inv_det = 1.0 / det;
    let t_raw = (e1 * dv2 - e2 * dv1) * inv_det;
    let tl = length(t_raw);
    if (tl > 1e-6) {
      face_t = t_raw / tl;
      let b_raw = (e2 * du1 - e1 * du2) * inv_det;
      t_sign_neg = dot(cross(face_n, face_t), b_raw) < 0.0;
    }
  }

  let uv_density = select(
    0.0,
    clamp(0.5 * log2(uv_area / world_area), -32.0, 32.0),
    uv_area > 1e-10 && world_area > 1e-10,
  );
  let uv_q_i = i32(round(clamp(uv_density * 256.0, -32767.0, 32767.0)));
  let uv_q = bitcast<u32>(uv_q_i) & 0xffffu;
  let packed_meta = uv_q | select(0u, 1u << 16u, t_sign_neg) | preserved_vcol_bits;

  s_rt_tris[dst_idx] = SceneRtTriangle(
    w0_uv,
    vec4<u32>(bitcast<u32>(uv2.x), bitcast<u32>(uv2.y), n0_oct, n1_oct),
    vec4<u32>(n2_oct, face_n_oct, pack_oct_snorm2x16(face_t), packed_meta),
  );
}
"#;

/// Key identifying one shared posed vertex buffer (`skinned_vb`) for a skinned character.
/// Multi-submesh characters with identical `(mesh_id, skin_slot, skin_local)` (and same world
/// matrix when `!skin_local`) share one `SkinnedPoseEntry` and one vertex skinning dispatch.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct SkinnedPoseKey {
    pub(crate) mesh_id: u32,
    pub(crate) skin_slot: u32,
    pub(crate) skin_local: bool,
    pub(crate) world_slot: u32,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct SkinnedBlasSubKey {
    pub(crate) pose_key: SkinnedPoseKey,
    pub(crate) submesh_index: u32,
    pub(crate) is_masked: bool,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct SkinnedSubmeshBlas {
    pub(crate) blas: wgpu::Blas,
    pub(crate) size_desc: wgpu::BlasTriangleGeometrySizeDescriptor,
    pub(crate) first_vertex: u32,
    pub(crate) vertex_count: u32,
    pub(crate) first_index: u32,
    pub(crate) index_count: u32,
    pub(crate) submesh_tri_offset: u32,
    pub(crate) submesh_tri_count: u32,
    pub(crate) is_uint32_index: bool,
    pub(crate) is_masked: bool,
    pub(crate) built: bool,
    pub(crate) updates_since_build: u32,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct SkinnedPoseEntry {
    pub(crate) skinned_vb: wgpu::Buffer,
    pub(crate) skinned_vb_bytes: u64,
    pub(crate) vertex_count: u32,
    pub(crate) mesh_tri_count: u32,
    pub(crate) dyn_tri_offset: u32,
    pub(crate) mesh_version: u64,
    pub(crate) last_skin_generation: u64,
    pub(crate) last_ext_buf_id: Option<u32>,
    pub(crate) last_ext_vb_gen: u64,
    pub(crate) last_world_bits: [u32; 16],
    pub(crate) last_seen_frame: u64,
    /// Consecutive frames this dirty pose was deferred by `max_dynamic_blas_updates_per_frame`.
    pub(crate) frames_since_last_update: u32,
    pub(crate) submesh_blases: HashMap<(u32, bool), SkinnedSubmeshBlas>,
    pub(crate) cached_vtx_bg: Option<(u64, u64, u64, Option<u32>, u64, wgpu::BindGroup)>,
    pub(crate) cached_tri_bg: Option<(u64, u64, u64, wgpu::BindGroup)>,
}

/// Key identifying one shared WPO-deformed local vertex buffer (`deformed_vb`) for a
/// Custom Surface material defining `deform_vertex`.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct WpoDeformKey {
    pub(crate) mesh_id: u32,
    pub(crate) material_id: u32,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct WpoBlasSubKey {
    pub(crate) wpo_key: WpoDeformKey,
    pub(crate) submesh_index: u32,
    pub(crate) is_masked: bool,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct CachedWpoBindGroup {
    pub(crate) mesh_version: u64,
    pub(crate) mat_param_gen: u64,
    pub(crate) wpo_params_ver: u64,
    pub(crate) param_slot_index: u32,
    pub(crate) ext_buf_id: Option<u32>,
    pub(crate) ext_vb_gen: u64,
    pub(crate) shader_id: u32,
    pub(crate) shader_revision: u64,
    pub(crate) bg: wgpu::BindGroup,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct WpoDeformEntry {
    pub(crate) deformed_vb: wgpu::Buffer,
    pub(crate) deformed_vb_bytes: u64,
    pub(crate) vertex_count: u32,
    pub(crate) mesh_tri_count: u32,
    pub(crate) dyn_tri_offset: u32,
    pub(crate) mesh_version: u64,
    pub(crate) last_mat_param_gen: u64,
    pub(crate) last_ext_buf_id: Option<u32>,
    pub(crate) last_ext_vb_gen: u64,
    pub(crate) last_wpo_shader_id: u32,
    pub(crate) last_seen_frame: u64,
    /// Consecutive frames this dirty WPO entry was deferred by `max_dynamic_blas_updates_per_frame`.
    pub(crate) frames_since_last_update: u32,
    pub(crate) submesh_blases: HashMap<(u32, bool), SkinnedSubmeshBlas>,
    pub(crate) cached_wpo_bg: Option<CachedWpoBindGroup>,
    pub(crate) cached_tri_bg: Option<(u64, u64, u64, wgpu::BindGroup)>,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingSkinVertexDispatch {
    pub(crate) pose_key: SkinnedPoseKey,
    pub(crate) param_slot_index: u32,
    pub(crate) workgroups: u32,
    pub(crate) ext_buf_id: Option<u32>,
    pub(crate) ext_vb_gen: u64,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingSkinTriDispatch {
    pub(crate) pose_key: SkinnedPoseKey,
    pub(crate) param_slot_index: u32,
    pub(crate) workgroups: u32,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingRawTriDispatch {
    pub(crate) mesh_id: u32,
    pub(crate) ext_buf_id: Option<u32>,
    pub(crate) param_slot_index: u32,
    pub(crate) workgroups: u32,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingWpoVertexDispatch {
    pub(crate) wpo_key: WpoDeformKey,
    pub(crate) shader_id: u32,
    pub(crate) param_slot_index: u32,
    pub(crate) workgroups: u32,
    pub(crate) ext_buf_id: Option<u32>,
    pub(crate) ext_vb_gen: u64,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub(crate) struct PendingWpoTriDispatch {
    pub(crate) wpo_key: WpoDeformKey,
    pub(crate) param_slot_index: u32,
    pub(crate) workgroups: u32,
}

/// Telemetry snapshot for GPU dynamic RT geometry (skinning, morph/cloth, dynamic VB, WPO, BLAS refit).
#[derive(Debug, Clone, Copy, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinnedRtStats {
    pub active_pose_count: u32,
    pub skinned_vb_bytes: u64,
    pub total_vertex_dispatches: u64,
    pub total_triangle_dispatches: u64,
    pub total_dynamic_blas_builds: u64,
    pub total_blas_refits: u64,
    pub total_periodic_rebuilds: u64,
    pub total_raw_tri_dispatches: u64,
    pub total_wpo_dispatches: u64,
    pub total_dynamic_blas_skipped: u64,
    pub total_dynamic_primitives_skipped: u64,
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn retire_buffer(buf: wgpu::Buffer, deferred: &mut Option<&mut Vec<wgpu::Buffer>>) {
    if let Some(list) = deferred.as_deref_mut() {
        list.push(buf);
    } else {
        buf.destroy();
    }
}

/// Lazy-initialized GPU compute pipelines and dynamic-offset uniform parameter rings for RT skinning,
/// raw-VB dynamic triangle updates (Morph/Cloth/Dynamic CPU VB), and Custom Surface WPO deformation.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct RtSkinningPipelines {
    pub(crate) bgl_vertices: wgpu::BindGroupLayout,
    pub(crate) pipeline_vertices: wgpu::ComputePipeline,
    pub(crate) bgl_triangles: wgpu::BindGroupLayout,
    pub(crate) pipeline_triangles: wgpu::ComputePipeline,
    pub(crate) vertex_params_buf: wgpu::Buffer,
    pub(crate) vertex_params_cap: usize,
    pub(crate) vertex_params_ver: u64,
    pub(crate) tri_params_buf: wgpu::Buffer,
    pub(crate) tri_params_cap: usize,
    pub(crate) tri_params_ver: u64,
    pub(crate) wpo_params_buf: wgpu::Buffer,
    pub(crate) wpo_params_cap: usize,
    pub(crate) wpo_params_ver: u64,
    pub(crate) dummy_ib: wgpu::Buffer,
    pub(crate) param_stride_bytes: u64,
    pub(crate) scratch_vertex_params: Vec<u8>,
    pub(crate) scratch_tri_params: Vec<u8>,
    pub(crate) scratch_wpo_params: Vec<u8>,
}

#[cfg(not(target_arch = "wasm32"))]
impl RtSkinningPipelines {
    pub(crate) fn new(device: &wgpu::Device) -> Self {
        let param_stride_bytes = u64::from(
            device
                .limits()
                .min_uniform_buffer_offset_alignment
                .max(MIN_SKIN_PARAM_STRIDE_BYTES as u32),
        );

        let bgl_vertices = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.rt-skin.vertices.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: std::num::NonZeroU64::new(128),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });

        let vtx_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.rt-skin.vertices.layout"),
            bind_group_layouts: &[Some(&bgl_vertices)],
            immediate_size: 0,
        });
        let vtx_mod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("kernel.rt-skin.vertices.wgsl"),
            source: wgpu::ShaderSource::Wgsl(WGSL_RT_SKIN_VERTICES.into()),
        });
        let pipeline_vertices = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("kernel.rt-skin.vertices.pso"),
            layout: Some(&vtx_layout),
            module: &vtx_mod,
            entry_point: Some("cs_rt_skin_vertices"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });

        let bgl_triangles = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.rt-skin.triangles.bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: std::num::NonZeroU64::new(64),
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });

        let tri_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.rt-skin.triangles.layout"),
            bind_group_layouts: &[Some(&bgl_triangles)],
            immediate_size: 0,
        });
        let tri_mod = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("kernel.rt-skin.triangles.wgsl"),
            source: wgpu::ShaderSource::Wgsl(WGSL_RT_SKIN_TRIANGLES.into()),
        });
        let pipeline_triangles = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("kernel.rt-skin.triangles.pso"),
            layout: Some(&tri_layout),
            module: &tri_mod,
            entry_point: Some("cs_rt_skin_triangles"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        });

        let initial_cap = 16usize;
        let vertex_params_buf = crate::executor::create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.rt-skin.vertex-params"),
                size: (initial_cap as u64) * param_stride_bytes,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let tri_params_buf = crate::executor::create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.rt-skin.tri-params"),
                size: (initial_cap as u64) * param_stride_bytes,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let wpo_params_buf = crate::executor::create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.rt-wpo.params"),
                size: (initial_cap as u64) * param_stride_bytes,
                usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );
        let dummy_ib = crate::executor::create_traceable_buffer(
            device,
            &wgpu::BufferDescriptor {
                label: Some("kernel.rt-skin.dummy-ib"),
                size: 16,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            },
        );

        Self {
            bgl_vertices,
            pipeline_vertices,
            bgl_triangles,
            pipeline_triangles,
            vertex_params_buf,
            vertex_params_cap: initial_cap,
            vertex_params_ver: 1,
            tri_params_buf,
            tri_params_cap: initial_cap,
            tri_params_ver: 1,
            wpo_params_buf,
            wpo_params_cap: initial_cap,
            wpo_params_ver: 1,
            dummy_ib,
            param_stride_bytes,
            scratch_vertex_params: Vec::new(),
            scratch_tri_params: Vec::new(),
            scratch_wpo_params: Vec::new(),
        }
    }

    pub(crate) fn upload_vertex_params(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        deferred: &mut Option<&mut Vec<wgpu::Buffer>>,
        slot_count: usize,
    ) -> bool {
        if slot_count == 0 || self.scratch_vertex_params.is_empty() {
            return false;
        }
        let mut grew = false;
        if slot_count > self.vertex_params_cap {
            let cap = slot_count.next_power_of_two().max(16);
            let old = std::mem::replace(
                &mut self.vertex_params_buf,
                crate::executor::create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.rt-skin.vertex-params"),
                        size: (cap as u64) * self.param_stride_bytes,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                ),
            );
            retire_buffer(old, deferred);
            self.vertex_params_cap = cap;
            self.vertex_params_ver = self.vertex_params_ver.wrapping_add(1).max(1);
            grew = true;
        }
        queue.write_buffer(&self.vertex_params_buf, 0, &self.scratch_vertex_params);
        grew
    }

    pub(crate) fn upload_tri_params(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        deferred: &mut Option<&mut Vec<wgpu::Buffer>>,
        slot_count: usize,
    ) -> bool {
        if slot_count == 0 || self.scratch_tri_params.is_empty() {
            return false;
        }
        let mut grew = false;
        if slot_count > self.tri_params_cap {
            let cap = slot_count.next_power_of_two().max(16);
            let old = std::mem::replace(
                &mut self.tri_params_buf,
                crate::executor::create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.rt-skin.tri-params"),
                        size: (cap as u64) * self.param_stride_bytes,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                ),
            );
            retire_buffer(old, deferred);
            self.tri_params_cap = cap;
            self.tri_params_ver = self.tri_params_ver.wrapping_add(1).max(1);
            grew = true;
        }
        queue.write_buffer(&self.tri_params_buf, 0, &self.scratch_tri_params);
        grew
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn push_vertex_param_slot(
        &mut self,
        vertex_count: u32,
        skin_base_joint: u32,
        layout: SkinSourceLayout,
        skin_local: bool,
        vb_word_count: u32,
        world: &[f32; 16],
    ) -> u32 {
        let stride = self.param_stride_bytes as usize;
        let slot_index = (self.scratch_vertex_params.len() / stride) as u32;
        let start = self.scratch_vertex_params.len();
        self.scratch_vertex_params.resize(start + stride, 0u8);
        let dst = &mut self.scratch_vertex_params[start..start + 128];
        let words: [u32; 16] = [
            vertex_count,
            skin_base_joint,
            layout.pack_flags(skin_local),
            layout.pos_base_word,
            layout.pos_stride_words,
            layout.joints_base_word,
            layout.joints_stride_words,
            layout.weights_base_word,
            layout.weights_stride_words,
            layout.norm_base_word,
            layout.norm_stride_words,
            layout.tan_base_word,
            layout.tan_stride_words,
            vb_word_count,
            0,
            0,
        ];
        for (i, w) in words.iter().enumerate() {
            dst[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        for (i, f) in world.iter().enumerate() {
            dst[64 + i * 4..64 + i * 4 + 4].copy_from_slice(&f.to_le_bytes());
        }
        slot_index
    }

    pub(crate) fn upload_wpo_params(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        deferred: &mut Option<&mut Vec<wgpu::Buffer>>,
        slot_count: usize,
    ) -> bool {
        if slot_count == 0 || self.scratch_wpo_params.is_empty() {
            return false;
        }
        let mut grew = false;
        if slot_count > self.wpo_params_cap {
            let cap = slot_count.next_power_of_two().max(16);
            let old = std::mem::replace(
                &mut self.wpo_params_buf,
                crate::executor::create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.rt-wpo.params"),
                        size: (cap as u64) * self.param_stride_bytes,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                ),
            );
            retire_buffer(old, deferred);
            self.wpo_params_cap = cap;
            self.wpo_params_ver = self.wpo_params_ver.wrapping_add(1).max(1);
            grew = true;
        }
        queue.write_buffer(&self.wpo_params_buf, 0, &self.scratch_wpo_params);
        grew
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn push_wpo_param_slot(
        &mut self,
        vertex_count: u32,
        layout: RawVertexTriLayout,
        vb_word_count: u32,
    ) -> u32 {
        let stride = self.param_stride_bytes as usize;
        let slot_index = (self.scratch_wpo_params.len() / stride) as u32;
        let start = self.scratch_wpo_params.len();
        self.scratch_wpo_params.resize(start + stride, 0u8);
        let dst = &mut self.scratch_wpo_params[start..start + 64];
        let flags = (layout.normal_mode as u32)
            | (u32::from(layout.has_tangent) << 2)
            | (u32::from(layout.has_uv) << 3);
        let words: [u32; 16] = [
            vertex_count,
            flags,
            layout.pos_base_word,
            layout.pos_stride_words,
            layout.norm_base_word,
            layout.norm_stride_words,
            layout.uv_base_word,
            layout.uv_stride_words,
            layout.tan_base_word,
            layout.tan_stride_words,
            vb_word_count,
            0,
            0,
            0,
            0,
            0,
        ];
        for (i, w) in words.iter().enumerate() {
            dst[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        slot_index
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn push_tri_param_slot(
        &mut self,
        tri_count: u32,
        first_index: u32,
        static_tri_base: u32,
        dyn_tri_base: u32,
        vertex_count: u32,
        base_vertex: u32,
        is_indexed: bool,
        is_uint32_index: bool,
        has_static_uvs: bool,
        raw_layout: Option<(RawVertexTriLayout, u32)>,
    ) -> u32 {
        let stride = self.param_stride_bytes as usize;
        let slot_index = (self.scratch_tri_params.len() / stride) as u32;
        let start = self.scratch_tri_params.len();
        self.scratch_tri_params.resize(start + stride, 0u8);
        let dst = &mut self.scratch_tri_params[start..start + 64];
        let mut flags = u32::from(is_indexed)
            | (u32::from(is_uint32_index) << 1)
            | (u32::from(has_static_uvs) << 2);
        let (
            pos_base_word,
            pos_stride_words,
            norm_base_word,
            norm_stride_words,
            tan_base_word,
            tan_stride_words,
            vb_word_count,
        ) = if let Some((rl, vb_words)) = raw_layout {
            flags |= (1u32 << 3)
                | ((rl.normal_mode as u32) << 4)
                | (u32::from(rl.has_tangent) << 6);
            (
                rl.pos_base_word,
                rl.pos_stride_words,
                rl.norm_base_word,
                rl.norm_stride_words,
                rl.tan_base_word,
                rl.tan_stride_words,
                vb_words,
            )
        } else {
            (0, 0, 0, 0, 0, 0, 0)
        };
        let words: [u32; 16] = [
            tri_count,
            first_index,
            static_tri_base,
            dyn_tri_base,
            vertex_count,
            base_vertex,
            flags,
            pos_base_word,
            pos_stride_words,
            norm_base_word,
            norm_stride_words,
            tan_base_word,
            tan_stride_words,
            vb_word_count,
            0,
            0,
        ];
        for (i, w) in words.iter().enumerate() {
            dst[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        slot_index
    }

    pub(crate) fn retire_all(self, deferred: &mut Option<&mut Vec<wgpu::Buffer>>) {
        retire_buffer(self.vertex_params_buf, deferred);
        retire_buffer(self.tri_params_buf, deferred);
        retire_buffer(self.wpo_params_buf, deferred);
        retire_buffer(self.dummy_ib, deferred);
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute};

    fn assert_wgsl_lowers_all_three_backends(name: &str, src: &str) {
        use naga::back::{hlsl, msl, pipeline_constants, spv};
        use naga::front::wgsl;
        use naga::valid::{Capabilities, ValidationFlags, Validator};

        let module = wgsl::parse_str(src)
            .unwrap_or_else(|e| panic!("[{name}] WGSL parse failed:\n{}", e.emit_to_string(src)));
        let info = Validator::new(ValidationFlags::all(), Capabilities::all())
            .validate(&module)
            .unwrap_or_else(|e| {
                panic!("[{name}] Naga validation failed:\n{}", e.emit_to_string(src))
            });
        let (module, info) = pipeline_constants::process_overrides(
            &module,
            &info,
            None,
            &naga::back::PipelineConstants::default(),
        )
        .unwrap_or_else(|e| panic!("[{name}] override resolution failed: {e}"));

        // 1. Vulkan SPIR-V 1.4
        let spv_opts = spv::Options {
            lang_version: (1, 4),
            fake_missing_bindings: true,
            ..spv::Options::default()
        };
        let spv_words = spv::write_vec(module.as_ref(), info.as_ref(), &spv_opts, None)
            .unwrap_or_else(|e| panic!("[{name}] SPIR-V 1.4 lowering failed: {e}"));
        assert!(!spv_words.is_empty(), "[{name}] SPIR-V output empty");

        // 2. Metal MSL 2.4
        let msl_opts = msl::Options {
            lang_version: (2, 4),
            fake_missing_bindings: true,
            ..msl::Options::default()
        };
        let (msl_src, _) = msl::write_string(
            module.as_ref(),
            info.as_ref(),
            &msl_opts,
            &msl::PipelineOptions::default(),
        )
        .unwrap_or_else(|e| panic!("[{name}] Metal MSL 2.4 lowering failed: {e}"));
        assert!(msl_src.contains(name), "[{name}] MSL missing entry point");

        // 3. DirectX HLSL SM 6.5
        let hlsl_opts = hlsl::Options {
            shader_model: hlsl::ShaderModel::V6_5,
            fake_missing_bindings: true,
            ..hlsl::Options::default()
        };
        let hlsl_pipe = hlsl::PipelineOptions::default();
        let mut hlsl_src = String::new();
        let mut writer = hlsl::Writer::new(&mut hlsl_src, &hlsl_opts, &hlsl_pipe);
        writer
            .write(module.as_ref(), info.as_ref(), None)
            .unwrap_or_else(|e| panic!("[{name}] HLSL SM 6.5 lowering failed: {e}"));
        assert!(hlsl_src.contains(name), "[{name}] HLSL missing entry point");
    }

    #[test]
    fn rt_skinning_compute_shaders_lower_to_spirv_msl_and_hlsl() {
        assert_wgsl_lowers_all_three_backends("cs_rt_skin_vertices", WGSL_RT_SKIN_VERTICES);
        assert_wgsl_lowers_all_three_backends("cs_rt_skin_triangles", WGSL_RT_SKIN_TRIANGLES);
    }

    #[test]
    fn resolve_skin_source_layout_handles_all_four_canonical_layouts() {
        let vcount = 16u32;

        // 1. LEGACY_SKINNED_80 (id=2)
        let l80 = resolve_skin_source_layout(
            None,
            Some(u16::from(VERTEX_LAYOUT_ID_LEGACY_SKINNED_80)),
            80,
            vcount,
            u64::from(vcount) * 80,
        )
        .expect("80B legacy skinned layout");
        assert_eq!(l80.pos_stride_words, 20);
        assert_eq!(l80.joints_base_word, 12);
        assert_eq!(l80.joints_format, SkinJointsFormat::F32x4);
        assert_eq!(l80.weights_base_word, 16);
        assert_eq!(l80.weights_format, SkinWeightsFormat::F32x4);
        assert_eq!(l80.normal_mode, SkinNormalMode::Float32x3);
        assert_eq!(l80.norm_base_word, 3);
        assert!(l80.has_tangent);
        assert_eq!(l80.tan_base_word, 8);

        // 2. SKINNED_PACKED_36 (id=5) both via split streams and via layout_id fallback
        let streams_36 = vec![
            NativeMeshVertexStreamDesc {
                offset: 0,
                size: u64::from(vcount) * 24,
                array_stride: 24,
                attributes: vec![
                    NativeVertexAttribute {
                        format: "float32x3".to_owned(),
                        offset: 0,
                        shader_location: 0,
                    },
                    NativeVertexAttribute {
                        format: "uint16x4".to_owned(),
                        offset: 12,
                        shader_location: 4,
                    },
                    NativeVertexAttribute {
                        format: "unorm8x4".to_owned(),
                        offset: 20,
                        shader_location: 5,
                    },
                ],
            },
            NativeMeshVertexStreamDesc {
                offset: u64::from(vcount) * 24,
                size: u64::from(vcount) * 8,
                array_stride: 8,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x2".to_owned(),
                    offset: 0,
                    shader_location: 2,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: u64::from(vcount) * 32,
                size: u64::from(vcount) * 4,
                array_stride: 4,
                attributes: vec![NativeVertexAttribute {
                    format: "uint32".to_owned(),
                    offset: 0,
                    shader_location: 14,
                }],
            },
        ];
        let l36_streams = resolve_skin_source_layout(
            Some(&streams_36),
            Some(u16::from(VERTEX_LAYOUT_ID_LEGACY_SKINNED_80)),
            36,
            vcount,
            u64::from(vcount) * 36,
        )
        .expect("36B packed split-stream layout");
        let l36_id = resolve_skin_source_layout(
            None,
            Some(u16::from(VERTEX_LAYOUT_ID_SKINNED_PACKED_36)),
            36,
            vcount,
            u64::from(vcount) * 36,
        )
        .expect("36B packed id fallback");
        assert_eq!(l36_streams, l36_id);
        assert_eq!(l36_streams.joints_format, SkinJointsFormat::U16x4);
        assert_eq!(l36_streams.weights_format, SkinWeightsFormat::Unorm8x4);
        assert_eq!(l36_streams.normal_mode, SkinNormalMode::TangentFrame32);
        assert_eq!(l36_streams.norm_base_word, vcount * 8);

        // 3. SKINNED_PACKED_U16_40 (id=6) both via split streams and via layout_id fallback
        let streams_40 = vec![
            NativeMeshVertexStreamDesc {
                offset: 0,
                size: u64::from(vcount) * 28,
                array_stride: 28,
                attributes: vec![
                    NativeVertexAttribute {
                        format: "float32x3".to_owned(),
                        offset: 0,
                        shader_location: 0,
                    },
                    NativeVertexAttribute {
                        format: "uint16x4".to_owned(),
                        offset: 12,
                        shader_location: 4,
                    },
                    NativeVertexAttribute {
                        format: "unorm16x4".to_owned(),
                        offset: 20,
                        shader_location: 5,
                    },
                ],
            },
            NativeMeshVertexStreamDesc {
                offset: u64::from(vcount) * 28,
                size: u64::from(vcount) * 8,
                array_stride: 8,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x2".to_owned(),
                    offset: 0,
                    shader_location: 2,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: u64::from(vcount) * 36,
                size: u64::from(vcount) * 4,
                array_stride: 4,
                attributes: vec![NativeVertexAttribute {
                    format: "uint32".to_owned(),
                    offset: 0,
                    shader_location: 14,
                }],
            },
        ];
        let l40_streams = resolve_skin_source_layout(
            Some(&streams_40),
            None,
            40,
            vcount,
            u64::from(vcount) * 40,
        )
        .expect("40B packed u16 split-stream layout");
        let l40_id = resolve_skin_source_layout(
            None,
            Some(u16::from(VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40)),
            40,
            vcount,
            u64::from(vcount) * 40,
        )
        .expect("40B packed u16 id fallback");
        assert_eq!(l40_streams, l40_id);
        assert_eq!(l40_streams.weights_format, SkinWeightsFormat::Unorm16x4);
        assert_eq!(l40_streams.norm_base_word, vcount * 9);

        // 4. SKINNED_DEPTH_24 (id=9)
        let l24 = resolve_skin_source_layout(
            None,
            Some(u16::from(VERTEX_LAYOUT_ID_SKINNED_DEPTH_24)),
            24,
            vcount,
            u64::from(vcount) * 24,
        )
        .expect("24B skinned depth layout");
        assert_eq!(l24.pos_stride_words, 6);
        assert_eq!(l24.joints_format, SkinJointsFormat::U16x4);
        assert_eq!(l24.weights_format, SkinWeightsFormat::Unorm8x4);
        assert_eq!(l24.normal_mode, SkinNormalMode::None);
        assert!(!l24.has_tangent);

        // Non-skinned 48B static mesh must return None.
        assert!(resolve_skin_source_layout(None, Some(1), 48, vcount, u64::from(vcount) * 48).is_none());
        // Undersized legacy id=2 buffer (24B static test quad) must return None.
        assert!(resolve_skin_source_layout(None, Some(2), 24, vcount, u64::from(vcount) * 24).is_none());
    }

    #[test]
    fn dirty_range_overlap_and_budget_retirement_invariants() {
        // Two characters: A owns [0, 32), B owns [32, u32::MAX)
        assert!(!dirty_ranges_overlap_skin(0, 32, &[]));
        assert!(!dirty_ranges_overlap_skin(0, 32, &[(32, 16)]));
        assert!(dirty_ranges_overlap_skin(0, 32, &[(0, 16)]));
        assert!(dirty_ranges_overlap_skin(0, 32, &[(31, 4)]));
        assert!(!dirty_ranges_overlap_skin(32, u32::MAX, &[(0, 32)]));
        assert!(dirty_ranges_overlap_skin(32, u32::MAX, &[(31, 2)]));
        assert!(dirty_ranges_overlap_skin(32, u32::MAX, &[(40, 8)]));
        assert!(!dirty_ranges_overlap_skin(0, 32, &[(0, 0)]));

        // Retirement age invariant
        assert!(!should_retire_skinned_pose(100, 100));
        assert!(!should_retire_skinned_pose(100 + SKINNED_POSE_RETIRE_FRAMES - 1, 100));
        assert!(should_retire_skinned_pose(100 + SKINNED_POSE_RETIRE_FRAMES, 100));

        // Budget invariants
        assert!(can_admit_skinned_pose(0, 0, 1024));
        assert!(!can_admit_skinned_pose(MAX_SKINNED_RT_INSTANCES, 0, 1024));
        assert!(!can_admit_skinned_pose(1, MAX_SKINNED_RT_BYTES - 512, 1024));
        assert!(can_admit_skinned_pose(
            MAX_SKINNED_RT_INSTANCES - 1,
            MAX_SKINNED_RT_BYTES - 1024,
            1024
        ));
    }

    #[test]
    fn gpu_skinned_blas_tracks_bone_motion_skips_idle_frames_and_cleans_up() {
        use crate::executor::WgpuKernelExecutor;
        use crate::run_core_frame_on_wgpu;
        use crate::types::{NativeBufferDesc, NativeMeshDesc, NativeShaderProgramDesc};
        use forgeax_render_kernel_core::planner::{
            cmd_header, CMD_BEGIN_COMPUTE_PASS, CMD_DEF_BINDING_SET, CMD_DISPATCH,
            CMD_END_COMPUTE_PASS,
        };
        use forgeax_render_kernel_core::scene::{
            MaterialMeta, MeshMeta, DELTA_FLAG_BASELINE, OBJ_FLAG_VISIBLE, OP_SET_DRAW_PARAMS,
            OP_SET_SKIN_JOINTS, OP_SET_TRANSFORMS, OP_UPSERT_OBJECTS, SCENE_DELTA_MAGIC,
            SCENE_DELTA_VERSION,
        };
        use forgeax_render_kernel_core::RenderKernelCore;

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }
        let mut core = RenderKernelCore::new();

        // 80B legacy skinned quad centered at (0, 0, 0) in XY plane, facing +Z, bound to joint 0 (weight 1).
        let raw_verts: [[f32; 20]; 4] = [
            [-0.5, -0.5, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
            [ 0.5, -0.5, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
            [ 0.5,  0.5, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
            [-0.5,  0.5, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
        ];
        let mut vbytes = Vec::with_capacity(4 * 80);
        for v in &raw_verts {
            for f in v {
                vbytes.extend_from_slice(&f.to_le_bytes());
            }
        }
        let indices: [u16; 6] = [0, 1, 2, 0, 2, 3];
        let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();

        let mesh_id = core
            .register_mesh(MeshMeta {
                vertex_layout_id: u16::from(VERTEX_LAYOUT_ID_LEGACY_SKINNED_80),
                index_count: 6,
                vertex_count: 4,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
            })
            .unwrap();
        exec.create_mesh(
            mesh_id,
            &NativeMeshDesc {
                vertex_layout_id: u32::from(VERTEX_LAYOUT_ID_LEGACY_SKINNED_80),
                vertex_count: 4,
                index_count: 6,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
                vertex_streams: Vec::new(),
                label: Some("skinned-quad".to_owned()),
                ..Default::default()
            },
            &vbytes,
            Some(&ibytes),
        );

        let mat_id = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 2,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 1000,
                param_bytes: vec![0u8; 48],
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();

        // Ray-query probe shader: casts 2 rays along -Z from (0, 0, 2) and (3, 0, 2).
        const WGSL_PROBE: &str = r#"
enable wgpu_ray_query;
@group(0) @binding(0) var scene_tlas: acceleration_structure;
@group(0) @binding(1) var<storage, read_write> out_hits: array<u32>;

fn probe(ox: f32) -> u32 {
  var rq: ray_query;
  rayQueryInitialize(&rq, scene_tlas, RayDesc(0u, 0xffu, 0.01, 10.0, vec3<f32>(ox, 0.0, 2.0), vec3<f32>(0.0, 0.0, -1.0)));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(0u, 1u, hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE);
}

@compute @workgroup_size(1)
fn cs_probe() {
  out_hits[0] = probe(0.0);
  out_hits[1] = probe(3.0);
}
"#;
        let shader_id = core.register_shader(0).unwrap();
        exec.register_shader_program(
            shader_id,
            NativeShaderProgramDesc {
                code: WGSL_PROBE.to_owned(),
                vertex_entry_point: None,
                fragment_entry_point: None,
                compute_entry_point: Some("cs_probe".to_owned()),
                layout_family_id: 0,
                vertex_buffer_layouts: Vec::new(),
                color_formats: Vec::new(),
                depth_format: None,
                sample_count: 1,
                blend_mode: None,
                primitive_topology: None,
                label: Some("rt-skin-probe".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();

        let out_buf_id = core.register_buffer(16).unwrap();
        exec.create_buffer(
            out_buf_id,
            &NativeBufferDesc {
                size: 16,
                usage: (wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST)
                    .bits(),
                label: Some("rt-skin-probe-out".to_owned()),
            },
            Some(&[0u8; 16]),
        );

        let pack_delta = |rev: u32, base_rev: u32, flags: u32, op_count: u32, payload: &[u8]| {
            let mut out = Vec::with_capacity(64 + payload.len());
            out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&rev.to_le_bytes());
            out.extend_from_slice(&base_rev.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&op_count.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&[0u8; 32]);
            out.extend_from_slice(payload);
            out
        };

        let make_tx_mat = |tx: f32| -> [f32; 16] {
            [
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                tx, 0.0, 0.0, 1.0,
            ]
        };

        // Baseline: object 1 with skin_slot=1, skinLocal=true (draw_params[6] = 1.0), joint 0 = identity.
        let mut p1 = Vec::new();
        p1.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes()); // object_id
        p1.extend_from_slice(&mesh_id.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&mat_id.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&OBJ_FLAG_VISIBLE.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes()); // skin_slot = 1
        p1.extend_from_slice(&((1000u32 << 16) | 1u32).to_le_bytes());
        for f in [-5.0f32, -5.0, -5.0, 5.0, 5.0, 5.0] {
            p1.extend_from_slice(&f.to_le_bytes());
        }
        p1.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        for f in make_tx_mat(0.0) {
            p1.extend_from_slice(&f.to_le_bytes());
        }
        p1.extend_from_slice(&(OP_SET_DRAW_PARAMS as u32).to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        p1.extend_from_slice(&1u32.to_le_bytes());
        for f in [1.0f32, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0] {
            p1.extend_from_slice(&f.to_le_bytes());
        }
        p1.extend_from_slice(&(OP_SET_SKIN_JOINTS as u32).to_le_bytes());
        p1.extend_from_slice(&(8u32 + 64u32).to_le_bytes()); // payload bytes
        p1.extend_from_slice(&0u32.to_le_bytes()); // joint_offset
        p1.extend_from_slice(&1u32.to_le_bytes()); // joint_count
        for f in make_tx_mat(0.0) {
            p1.extend_from_slice(&f.to_le_bytes());
        }
        core.commit_scene_delta(&pack_delta(1, 0, DELTA_FLAG_BASELINE, 4, &p1))
            .unwrap();

        let cmds = vec![
            cmd_header(CMD_DEF_BINDING_SET, 9),
            1,
            2,
            0 | (6 << 16), // binding 0 = SCENE_TLAS (kind=6)
            0,
            0,
            1 | (3 << 16), // binding 1 = out_buf (kind=3)
            out_buf_id,
            0,
            cmd_header(CMD_BEGIN_COMPUTE_PASS, 2),
            1,
            cmd_header(CMD_DISPATCH, 8),
            shader_id,
            1,
            0,
            0,
            1,
            1,
            1,
            cmd_header(CMD_END_COMPUTE_PASS, 1),
        ];

        let run_probe = |core: &mut RenderKernelCore, exec: &mut WgpuKernelExecutor, fid: u64| {
            core.begin_frame(fid, 16, 16).unwrap();
            run_core_frame_on_wgpu(core, exec, &cmds, &[]).unwrap();
            let raw = exec.readback_buffer(out_buf_id, 0, 8).unwrap();
            [
                u32::from_le_bytes(raw[0..4].try_into().unwrap()),
                u32::from_le_bytes(raw[4..8].try_into().unwrap()),
            ]
        };

        // Frame 1: bone at X=0 -> hit at X=0, miss at X=3.
        assert_eq!(run_probe(&mut core, &mut exec, 1), [1, 0]);
        let st1 = exec.scene_accel_skinned_stats();
        assert_eq!(st1.active_pose_count, 1);
        assert_eq!(st1.total_vertex_dispatches, 1);
        assert_eq!(st1.total_dynamic_blas_builds, 1);

        // Frame 2: IDLE (joints unchanged) -> ZERO extra skinning dispatches or BLAS builds!
        assert_eq!(run_probe(&mut core, &mut exec, 2), [1, 0]);
        let st2 = exec.scene_accel_skinned_stats();
        assert_eq!(
            st2.total_vertex_dispatches, 1,
            "idle frame must skip GPU vertex skinning"
        );
        assert_eq!(
            st2.total_dynamic_blas_builds, 1,
            "idle frame must skip dynamic BLAS rebuild"
        );

        // Frame 3: move joint 0 to X=+3.0 -> miss at X=0, hit at X=3 via hardware BLAS refit!
        let mut p3 = Vec::new();
        p3.extend_from_slice(&(OP_SET_SKIN_JOINTS as u32).to_le_bytes());
        p3.extend_from_slice(&(8u32 + 64u32).to_le_bytes()); // payload bytes
        p3.extend_from_slice(&0u32.to_le_bytes()); // joint_offset
        p3.extend_from_slice(&1u32.to_le_bytes()); // joint_count
        for f in make_tx_mat(3.0) {
            p3.extend_from_slice(&f.to_le_bytes());
        }
        core.commit_scene_delta(&pack_delta(2, 1, 0, 1, &p3))
            .unwrap();
        assert_eq!(run_probe(&mut core, &mut exec, 3), [0, 1]);
        let st3 = exec.scene_accel_skinned_stats();
        assert_eq!(st3.total_vertex_dispatches, 2);
        assert_eq!(st3.total_dynamic_blas_builds, 2);
        assert_eq!(
            st3.total_blas_refits, 1,
            "second dynamic update must refit BLAS instead of rebuilding"
        );
        assert_eq!(st3.total_periodic_rebuilds, 0);

        // UE 5.9.0 periodic full rebuild: after MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD (64)
        // consecutive refits, the 65th update forces a clean full BLAS rebuild while tracking pose.
        let mut rev = 2u32;
        for step in 0..MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD {
            let tx = if step % 2 == 0 { 0.0 } else { 3.0 };
            let mut p = Vec::new();
            p.extend_from_slice(&(OP_SET_SKIN_JOINTS as u32).to_le_bytes());
            p.extend_from_slice(&(8u32 + 64u32).to_le_bytes());
            p.extend_from_slice(&0u32.to_le_bytes());
            p.extend_from_slice(&1u32.to_le_bytes());
            for f in make_tx_mat(tx) {
                p.extend_from_slice(&f.to_le_bytes());
            }
            rev += 1;
            core.commit_scene_delta(&pack_delta(rev, rev - 1, 0, 1, &p))
                .unwrap();
            let hits = run_probe(&mut core, &mut exec, u64::from(rev + 1));
            let expected = if step % 2 == 0 { [1, 0] } else { [0, 1] };
            assert_eq!(hits, expected, "refit/rebuild step {step} missed moved skinned mesh");
        }
        let st_periodic = exec.scene_accel_skinned_stats();
        assert_eq!(
            st_periodic.total_periodic_rebuilds, 1,
            "must trigger 1 periodic full rebuild after 64 refits"
        );
        assert_eq!(
            st_periodic.total_blas_refits,
            u64::from(MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD),
        );

        // Cleanup check: destroying the mesh immediately frees skinned poses and skinned_vb bytes.
        exec.destroy_mesh(mesh_id);
        let st4 = exec.scene_accel_skinned_stats();
        assert_eq!(st4.active_pose_count, 0);
        assert_eq!(st4.skinned_vb_bytes, 0);
    }

    #[test]
    fn gpu_dynamic_rt_morph_cpu_vb_and_wpo_track_deformation_same_frame() {
        use crate::executor::WgpuKernelExecutor;
        use crate::run_core_frame_on_wgpu;
        use crate::types::{
            NativeBufferDesc, NativeMaterialDesc, NativeMeshDesc, NativeShaderProgramDesc,
        };
        use forgeax_render_kernel_core::planner::{
            cmd_header, CMD_BEGIN_COMPUTE_PASS, CMD_DEF_BINDING_SET, CMD_DISPATCH,
            CMD_END_COMPUTE_PASS,
        };
        use forgeax_render_kernel_core::scene::{
            MaterialMeta, MeshMeta, DELTA_FLAG_BASELINE, OBJ_FLAG_VISIBLE, OP_SET_TRANSFORMS,
            OP_UPSERT_OBJECTS, SCENE_DELTA_MAGIC, SCENE_DELTA_VERSION,
        };
        use forgeax_render_kernel_core::RenderKernelCore;

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }
        let mut core = RenderKernelCore::new();

        // Standard 48B interleaved quad at X=0 in XY plane.
        let make_quad_bytes = |dx: f32| -> Vec<u8> {
            let verts: [[f32; 12]; 4] = [
                [-0.5 + dx, -0.5, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
                [ 0.5 + dx, -0.5, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0],
                [ 0.5 + dx,  0.5, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0],
                [-0.5 + dx,  0.5, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0],
            ];
            let mut out = Vec::with_capacity(4 * 48);
            for v in &verts {
                for f in v {
                    out.extend_from_slice(&f.to_le_bytes());
                }
            }
            out
        };
        let indices: [u16; 6] = [0, 1, 2, 0, 2, 3];
        let ibytes: Vec<u8> = indices.iter().flat_map(|i| i.to_le_bytes()).collect();
        let base_vb = make_quad_bytes(0.0);

        let create_quad_mesh = |core: &mut RenderKernelCore, exec: &mut WgpuKernelExecutor, label: &str| {
            let mid = core
                .register_mesh(MeshMeta {
                    vertex_layout_id: 1,
                    index_count: 6,
                    vertex_count: 4,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                })
                .unwrap();
            exec.create_mesh(
                mid,
                &NativeMeshDesc {
                    vertex_layout_id: 1,
                    vertex_count: 4,
                    index_count: 6,
                    is_uint32_index: false,
                    topology: 0,
                    submeshes: Vec::new(),
                    vertex_streams: Vec::new(),
                    label: Some(label.to_owned()),
                    ..Default::default()
                },
                &base_vb,
                Some(&ibytes),
            );
            mid
        };

        let morph_mesh_id = create_quad_mesh(&mut core, &mut exec, "morph-quad");
        let cpu_mesh_id = create_quad_mesh(&mut core, &mut exec, "cpu-vb-quad");
        let wpo_mesh_id = create_quad_mesh(&mut core, &mut exec, "wpo-quad");

        // Materials: plain mat for morph/cpu, dedicated mat for WPO.
        let plain_mat_id = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 2,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 1000,
                param_bytes: vec![0u8; 48],
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();
        let wpo_mat_id = core
            .register_material(MaterialMeta {
                shader_program_id: 1,
                layout_family_id: 2,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 1001,
                param_bytes: vec![0u8; 48],
                param_dirty: false,
                dynamic_tex_refs: Vec::new(),
                bind_group_generation: 0,
            })
            .unwrap();
        let make_mat_params = |dx: f32| -> Vec<u8> {
            let mut b = vec![0u8; 48];
            b[0..4].copy_from_slice(&dx.to_le_bytes());
            b
        };
        exec.create_material(
            wpo_mat_id,
            &NativeMaterialDesc {
                shader_program_id: 1,
                layout_family_id: 2,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 1001,
                base_color_texture_id: None,
                normal_texture_id: None,
                metallic_roughness_texture_id: None,
                emissive_texture_id: None,
                occlusion_texture_id: None,
                sampler_id: None,
                dynamic_texture_ids: Vec::new(),
                custom_bindings: Vec::new(),
                label: Some("wpo-mat".to_owned()),
            },
            &make_mat_params(4.0),
        );

        // External VB for Morph (created with VERTEX | STORAGE; executor auto-adds BLAS_INPUT).
        let morph_ext_buf = core.register_buffer(base_vb.len() as u32).unwrap();
        exec.create_buffer(
            morph_ext_buf,
            &NativeBufferDesc {
                size: base_vb.len() as u32,
                usage: (wgpu::BufferUsages::VERTEX
                    | wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST)
                    .bits(),
                label: Some("morph-ext-vb".to_owned()),
            },
            Some(&base_vb),
        );
        exec.set_mesh_external_vertex_buffer(morph_mesh_id, Some(morph_ext_buf))
            .unwrap();

        // Compute shader that translates morph_ext_buf by +3.0 along X in the SAME frame.
        const WGSL_MORPH_SHIFT: &str = r#"
@group(0) @binding(0) var<storage, read_write> vb: array<f32>;
@compute @workgroup_size(4)
fn cs_morph(@builtin(global_invocation_id) gid: vec3<u32>) {
  let v = gid.x;
  if (v < 4u) {
    vb[v * 12u + 0u] = vb[v * 12u + 0u] + 3.0;
  }
}
"#;
        let morph_shader_id = core.register_shader(0).unwrap();
        exec.register_shader_program(
            morph_shader_id,
            NativeShaderProgramDesc {
                code: WGSL_MORPH_SHIFT.to_owned(),
                compute_entry_point: Some("cs_morph".to_owned()),
                layout_family_id: 0,
                label: Some("rt-morph-shift".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();

        // Custom Surface WPO compute shader (`cs_rt_wpo_deform`) translating X by `u_mat.albedo.x`.
        const WGSL_WPO_TEST: &str = r#"
struct WpoParams { meta0: vec4<u32>, meta1: vec4<u32>, meta2: vec4<u32>, meta3: vec4<u32> };
struct SkinnedVertex { px: f32, py: f32, pz: f32, norm_oct: u32, tan_oct: u32, tan_flags: u32 };
struct MatUbo { albedo: vec4<f32>, pbr: vec4<f32>, em: vec4<f32> };
@group(0) @binding(0) var<uniform> u_wpo: WpoParams;
@group(0) @binding(1) var<storage, read> s_raw_vb: array<u32>;
@group(0) @binding(2) var<storage, read_write> s_deformed_vb: array<SkinnedVertex>;
@group(0) @binding(3) var<uniform> u_mat: MatUbo;

@compute @workgroup_size(64)
fn cs_rt_wpo_deform(@builtin(global_invocation_id) gid: vec3<u32>) {
  let v = gid.x;
  if (v >= u_wpo.meta0.x) { return; }
  let pb = u_wpo.meta0.z + v * u_wpo.meta0.w;
  let px = bitcast<f32>(s_raw_vb[pb + 0u]) + u_mat.albedo.x;
  let py = bitcast<f32>(s_raw_vb[pb + 1u]);
  let pz = bitcast<f32>(s_raw_vb[pb + 2u]);
  s_deformed_vb[v] = SkinnedVertex(px, py, pz, 0u, 0u, 0u);
}
"#;
        let wpo_shader_id = core.register_shader(0).unwrap();
        exec.register_shader_program(
            wpo_shader_id,
            NativeShaderProgramDesc {
                code: WGSL_WPO_TEST.to_owned(),
                compute_entry_point: Some("cs_rt_wpo_deform".to_owned()),
                layout_family_id: 0,
                label: Some("rt-wpo-test".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        exec.set_material_rt_wpo_shader(wpo_mat_id, Some(wpo_shader_id));

        // Ray-query probe shader testing 6 X-coordinates: [-3, 0, 3, 4, 6, 7].
        const WGSL_PROBE6: &str = r#"
enable wgpu_ray_query;
@group(0) @binding(0) var scene_tlas: acceleration_structure;
@group(0) @binding(1) var<storage, read_write> out_hits: array<u32>;
fn probe(ox: f32) -> u32 {
  var rq: ray_query;
  rayQueryInitialize(&rq, scene_tlas, RayDesc(0u, 0xffu, 0.01, 10.0, vec3<f32>(ox, 0.0, 2.0), vec3<f32>(0.0, 0.0, -1.0)));
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(0u, 1u, hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE);
}
@compute @workgroup_size(1)
fn cs_probe6() {
  out_hits[0] = probe(-3.0);
  out_hits[1] = probe(0.0);
  out_hits[2] = probe(3.0);
  out_hits[3] = probe(4.0);
  out_hits[4] = probe(6.0);
  out_hits[5] = probe(7.0);
}
"#;
        let probe_shader_id = core.register_shader(0).unwrap();
        exec.register_shader_program(
            probe_shader_id,
            NativeShaderProgramDesc {
                code: WGSL_PROBE6.to_owned(),
                compute_entry_point: Some("cs_probe6".to_owned()),
                layout_family_id: 0,
                label: Some("rt-probe6".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        let out_buf_id = core.register_buffer(32).unwrap();
        exec.create_buffer(
            out_buf_id,
            &NativeBufferDesc {
                size: 32,
                usage: (wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::COPY_SRC
                    | wgpu::BufferUsages::COPY_DST)
                    .bits(),
                label: Some("rt-probe6-out".to_owned()),
            },
            Some(&[0u8; 32]),
        );

        let pack_delta = |rev: u32, base_rev: u32, flags: u32, op_count: u32, payload: &[u8]| {
            let mut out = Vec::with_capacity(64 + payload.len());
            out.extend_from_slice(&SCENE_DELTA_MAGIC.to_le_bytes());
            out.extend_from_slice(&SCENE_DELTA_VERSION.to_le_bytes());
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&rev.to_le_bytes());
            out.extend_from_slice(&base_rev.to_le_bytes());
            out.extend_from_slice(&flags.to_le_bytes());
            out.extend_from_slice(&op_count.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&[0u8; 32]);
            out.extend_from_slice(payload);
            out
        };
        let ident: [f32; 16] = [
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ];
        let mut p1 = Vec::new();
        p1.extend_from_slice(&(OP_UPSERT_OBJECTS as u32).to_le_bytes());
        p1.extend_from_slice(&3u32.to_le_bytes());
        for (oid, mid, mat) in [
            (1u32, morph_mesh_id, plain_mat_id),
            (2u32, cpu_mesh_id, plain_mat_id),
            (3u32, wpo_mesh_id, wpo_mat_id),
        ] {
            p1.extend_from_slice(&oid.to_le_bytes());
            p1.extend_from_slice(&mid.to_le_bytes());
            p1.extend_from_slice(&1u32.to_le_bytes());
            p1.extend_from_slice(&mat.to_le_bytes());
            p1.extend_from_slice(&1u32.to_le_bytes());
            p1.extend_from_slice(&OBJ_FLAG_VISIBLE.to_le_bytes());
            p1.extend_from_slice(&0u32.to_le_bytes());
            p1.extend_from_slice(&((1000u32 << 16) | 1u32).to_le_bytes());
            for f in [-10.0f32, -10.0, -10.0, 10.0, 10.0, 10.0] {
                p1.extend_from_slice(&f.to_le_bytes());
            }
        }
        for oid in [1u32, 2u32, 3u32] {
            p1.extend_from_slice(&(OP_SET_TRANSFORMS as u32).to_le_bytes());
            p1.extend_from_slice(&1u32.to_le_bytes());
            p1.extend_from_slice(&oid.to_le_bytes());
            for f in ident {
                p1.extend_from_slice(&f.to_le_bytes());
            }
        }
        core.commit_scene_delta(&pack_delta(1, 0, DELTA_FLAG_BASELINE, 4, &p1))
            .unwrap();

        let cmds_with_morph = vec![
            // Pass 0: Morph compute shifts morph_ext_buf by +3.0 BEFORE RT pass in the SAME frame!
            cmd_header(CMD_DEF_BINDING_SET, 6),
            2,
            1,
            0 | (3 << 16), // binding 0 = morph_ext_buf
            morph_ext_buf,
            0,
            cmd_header(CMD_BEGIN_COMPUTE_PASS, 2),
            1,
            cmd_header(CMD_DISPATCH, 8),
            morph_shader_id,
            2,
            0,
            0,
            1,
            1,
            1,
            cmd_header(CMD_END_COMPUTE_PASS, 1),
            // Pass 1: RT Probe reads TLAS (must see +3.0 morph immediately on this frame!)
            cmd_header(CMD_DEF_BINDING_SET, 9),
            1,
            2,
            0 | (6 << 16),
            0,
            0,
            1 | (3 << 16),
            out_buf_id,
            0,
            cmd_header(CMD_BEGIN_COMPUTE_PASS, 2),
            2,
            cmd_header(CMD_DISPATCH, 8),
            probe_shader_id,
            1,
            0,
            0,
            1,
            1,
            1,
            cmd_header(CMD_END_COMPUTE_PASS, 1),
        ];
        let cmds_probe_only = vec![
            cmd_header(CMD_DEF_BINDING_SET, 9),
            1,
            2,
            0 | (6 << 16),
            0,
            0,
            1 | (3 << 16),
            out_buf_id,
            0,
            cmd_header(CMD_BEGIN_COMPUTE_PASS, 2),
            2,
            cmd_header(CMD_DISPATCH, 8),
            probe_shader_id,
            1,
            0,
            0,
            1,
            1,
            1,
            cmd_header(CMD_END_COMPUTE_PASS, 1),
        ];

        let run = |core: &mut RenderKernelCore, exec: &mut WgpuKernelExecutor, fid: u64, c: &[u32]| {
            core.begin_frame(fid, 16, 16).unwrap();
            run_core_frame_on_wgpu(core, exec, c, &[]).unwrap();
            let raw = exec.readback_buffer(out_buf_id, 0, 24).unwrap();
            let mut hits = [0u32; 6];
            for i in 0..6 {
                hits[i] = u32::from_le_bytes(raw[i * 4..i * 4 + 4].try_into().unwrap());
            }
            hits
        };

        // Frame 1: Morph shifts to +3.0 SAME FRAME, CPU VB at 0.0, WPO at +4.0.
        // Probes [-3, 0, 3, 4, 6, 7] => [0, 1, 1, 1, 0, 0]
        assert_eq!(run(&mut core, &mut exec, 1, &cmds_with_morph), [0, 1, 1, 1, 0, 0]);
        let st1 = exec.scene_accel_skinned_stats();
        assert_eq!(st1.total_wpo_dispatches, 1);
        assert!(st1.total_raw_tri_dispatches >= 1);

        // Frame 2: IDLE (no morph dispatch, no CPU VB update, no WPO param change) -> 0 extra dispatches!
        assert_eq!(run(&mut core, &mut exec, 2, &cmds_probe_only), [0, 1, 1, 1, 0, 0]);
        let st2 = exec.scene_accel_skinned_stats();
        assert_eq!(st2.total_wpo_dispatches, 1, "idle WPO must skip compute dispatch");
        assert_eq!(st2.total_blas_refits, st1.total_blas_refits, "idle frame must not refit BLAS");

        // Frame 3: Morph shifts again (+3.0 -> +6.0 SAME FRAME), CPU VB updates to -3.0, WPO updates to +7.0!
        exec.update_mesh_vertices(cpu_mesh_id, &make_quad_bytes(-3.0))
            .unwrap();
        exec.update_material_params(wpo_mat_id, &make_mat_params(7.0))
            .unwrap();
        // Probes [-3, 0, 3, 4, 6, 7] => [1, 0, 0, 0, 1, 1]
        assert_eq!(run(&mut core, &mut exec, 3, &cmds_with_morph), [1, 0, 0, 0, 1, 1]);
        let st3 = exec.scene_accel_skinned_stats();
        assert_eq!(st3.total_wpo_dispatches, 2);
        assert!(
            st3.total_blas_refits >= 2,
            "morph + WPO updates must use hardware BLAS refit (got {})",
            st3.total_blas_refits
        );
        assert!(st3.total_raw_tri_dispatches >= 3);

        // Frame 4: CPU VB updates again (-3.0 -> 0.0) -> refits dynamic CPU VB BLAS!
        let refits_before = st3.total_blas_refits;
        exec.update_mesh_vertices(cpu_mesh_id, &make_quad_bytes(0.0))
            .unwrap();
        assert_eq!(run(&mut core, &mut exec, 4, &cmds_probe_only), [0, 1, 0, 0, 1, 1]);
        let st4 = exec.scene_accel_skinned_stats();
        assert!(
            st4.total_blas_refits > refits_before,
            "dynamic CPU VB update must refit BLAS"
        );
    }
}
