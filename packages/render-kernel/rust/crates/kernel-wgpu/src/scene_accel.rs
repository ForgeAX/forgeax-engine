//! Lazy-activated, single-authority GPU Ray Tracing acceleration structure state (BLAS/TLAS)
//! derived directly from `RetainedRenderScene`, `NativeMesh`, and `NativeMaterial` inside `kernel-wgpu`.
//!
//! Non-RT frames pay zero allocation and zero traversal cost: `SceneAccelerationState` only
//! initializes and updates GPU acceleration structures when a frame's physical command stream
//! binds `BINDING_KIND_SCENE_TLAS`, `BINDING_KIND_SCENE_RT_INSTANCES`, or `BINDING_KIND_SCENE_RT_TRIANGLES`.
//!
//! M3 Runtime Accelerators:
//! - Non-blocking async BLAS compaction for static meshes (`ALLOW_COMPACTION` -> `compact_blas`)
//! - Fast-build path for dynamic / deforming meshes (`version > 1`)
//! - Contiguous GPU face-normal triangle table (`BINDING_KIND_SCENE_RT_TRIANGLES = 8`)
//! - 272-byte `SceneRtInstance` carrying world/prev_world transforms, IDs, PBR albedo/roughness,
//!   emissive/metallic (with linear average base-color texture tint), and triangle offset metadata
//! - Optional camera distance & solid-angle TLAS culling + opaque/masked/transparent RT masks

#[cfg(not(target_arch = "wasm32"))]
use crate::executor::executor_types::{NativeMaterial, NativeMesh, NativeTex, SlotVec};
#[cfg(not(target_arch = "wasm32"))]
use crate::rt_skinning::{
    can_admit_skinned_pose, canonical_mat4_bits, dirty_ranges_overlap_skin,
    resolve_raw_vertex_tri_layout, resolve_skin_source_layout, PendingRawTriDispatch,
    PendingSkinTriDispatch, PendingSkinVertexDispatch, PendingWpoTriDispatch,
    PendingWpoVertexDispatch, RawVertexTriLayout, RtSkinningPipelines, SkinSourceLayout,
    SkinnedBlasSubKey, SkinnedPoseEntry, SkinnedPoseKey, SkinnedRtStats, SkinnedSubmeshBlas,
    WpoBlasSubKey, WpoDeformEntry, WpoDeformKey, MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD,
    MAX_FORCED_FULL_REBUILDS_PER_FRAME, SKINNED_VB_STRIDE_BYTES,
};
#[cfg(not(target_arch = "wasm32"))]
use crate::types::NativeKernelError;
#[cfg(not(target_arch = "wasm32"))]
use forgeax_render_kernel_core::scene::{
    obj_flags_participate_in_rt, RetainedRenderScene, OBJ_FLAG_CAST_SHADOW, OBJ_FLAG_MASKED,
    OBJ_FLAG_RAY_TRACING_FAR_FIELD, OBJ_FLAG_TRANSPARENT,
};
#[cfg(not(target_arch = "wasm32"))]
use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::{atomic::AtomicBool, Arc};

/// Hardware ray-query capability and limit snapshot exposed to host runtimes and telemetry.
#[derive(Debug, Clone, Copy, Default)]
pub struct RayQueryCaps {
    pub supported: bool,
    pub max_blas_primitive_count: u32,
    pub max_blas_geometry_count: u32,
    pub max_tlas_instance_count: u32,
}

pub use crate::scene_accel_cull::{
    compute_dynamic_blas_priority_score, select_dynamic_blas_updates, DynamicBlasCandidate,
    SceneRtCullConfig, DEFAULT_RT_CULL_MAX_DISTANCE, DEFAULT_RT_CULL_MIN_SOLID_ANGLE_RAD,
    DEFAULT_RT_FAR_FIELD_MAX_DISTANCE, DYNAMIC_BLAS_LAST_UPDATE_WEIGHT,
    DYNAMIC_BLAS_MAX_FRAMES_SINCE_LAST_UPDATE, RT_CULL_MODE_BEHIND_CAMERA, RT_CULL_MODE_DISABLED,
    RT_CULL_MODE_DISTANCE_AND_SOLID_ANGLE, RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE,
    RT_MAX_EXTRA_VIEWS, TLAS_BUILD_MODE_FAST_BUILD, TLAS_BUILD_MODE_FAST_TRACE,
};
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use crate::scene_accel_cull::{
    batch_member_local_aabb, count_passing_batch_members, is_tlas_cull_active,
    member_passes_tlas_cull, min_point_dist_sq_views, passes_far_field_tlas_cull,
    passes_tlas_cull, tlas_build_flags,
};
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) use crate::scene_accel_cull::{passes_aabb_tlas_cull, passes_far_field_aabb_cull};

/// Live runtime statistics for `SceneAccelerationState`.
#[derive(Debug, Clone, Copy, Default)]
pub struct SceneAccelStats {
    pub blas_count: u32,
    pub compacted_blas_count: u32,
    pub tlas_instance_count: u32,
    pub far_field_instance_count: u32,
    pub triangle_count: u32,
    pub instance_buffer_bytes: u64,
    pub triangle_buffer_bytes: u64,
}

/// Byte size of one `SceneRtInstance` entry in the WGSL storage buffer (272 bytes, 16B aligned).
///
/// WGSL contract:
/// ```wgsl
/// struct SceneRtInstance {
///   world: mat4x4<f32>,             // 0..64    column-major world transform
///   prev_world: mat4x4<f32>,        // 64..128  previous submitted RT frame world transform
///   ids: vec4<u32>,                 // 128..144 [scene_row, object_id, mesh_id, material_id]
///   flags: vec4<u32>,               // 144..160 [layer_mask, obj_flags, submesh_start, submesh_count]
///   albedo_roughness: vec4<f32>,    // 160..176 [albedo.r, albedo.g, albedo.b, roughness]
///   emissive_metallic: vec4<f32>,   // 176..192 [emissive.r, emissive.g, emissive.b, metallic]
///   geom: vec4<u32>,                // 192..208 [first_triangle, triangle_count, rt_mat_flags, packed_alpha_shading]
///   tex_slots: vec4<u32>,           // 208..224 [base|(emissive<<16), normal|(mr<<16), alpha|(0xFFFF<<16), 0]
///   uv_xform0: vec4<f32>,           // 224..240 [m00, m10, m01, m11]
///   uv_xform1: vec4<f32>,           // 240..256 [tx, ty, normal_scale_x, alpha_cutoff]
///   subsurface: vec4<f32>,          // 256..272 [sss_r, sss_g, sss_b, transmission_factor]
/// };
/// ```
pub const SCENE_RT_INSTANCE_STRIDE_BYTES: usize = 272;

/// Byte size of one packed RT triangle attribute entry (`3 x vec4<u32>` = 48 bytes).
/// - `w0`: `[f32bits(uv0.x), f32bits(uv0.y), f32bits(uv1.x), f32bits(uv1.y)]`
/// - `w1`: `[f32bits(uv2.x), f32bits(uv2.y), oct_snorm2x16(n0), oct_snorm2x16(n1)]`
/// - `w2`: `[oct_snorm2x16(n2), oct_snorm2x16(face_n), oct_snorm2x16(face_t), packed_sign_uv_density]`
pub const SCENE_RT_TRIANGLE_STRIDE_BYTES: usize = 48;

#[cfg(not(target_arch = "wasm32"))]
fn triangle_capacity(total: u64, limits: &wgpu::Limits) -> Result<u32, NativeKernelError> {
    // The frame bind group exposes the entire allocation, including growth slack.
    let stride = SCENE_RT_TRIANGLE_STRIDE_BYTES as u64;
    let max_bytes = limits.max_buffer_size.min(limits.max_storage_buffer_binding_size);
    let max_rows = (max_bytes / stride).min(u64::from(u32::MAX));
    let required = total.max(1); // Empty scenes still bind a dummy triangle.
    if required > max_rows {
        return Err(NativeKernelError::CoreError(format!(
            "kernel.scene-accel.triangles requires {required} rows ({} bytes), max_buffer_size={}, max_storage_buffer_binding_size={}, max_rows={max_rows}",
            u128::from(required) * u128::from(stride),
            limits.max_buffer_size,
            limits.max_storage_buffer_binding_size,
        )));
    }
    let preferred = required.next_power_of_two().max(64);
    let capacity = if preferred <= max_rows { preferred } else { required };
    Ok(capacity as u32)
}

/// Fixed element count of the bindless `binding_array<texture_2d<f32>, 4096>` RT material texture table.
pub const SCENE_RT_TEX_TABLE_SIZE: usize = 4096;
pub const SCENE_RT_TEX_SLOT_NONE: u32 = 0xFFFF;

pub const RT_MAT_FLAG_DOUBLE_SIDED: u32 = 1 << 0;
pub const RT_MAT_FLAG_ALPHA_MASKED: u32 = 1 << 1;
pub const RT_MAT_FLAG_HAS_NORMAL_MAP: u32 = 1 << 2;
pub const RT_MAT_FLAG_UNLIT: u32 = 1 << 3;
pub const RT_MAT_FLAG_FLIP_Y_BASE: u32 = 1 << 4;
pub const RT_MAT_FLAG_TWO_SIDED_FOLIAGE: u32 = 1 << 5;
pub const RT_MAT_FLAG_HAS_ALPHA_TEX: u32 = 1 << 6;
pub const RT_MAT_FLAG_CUSTOM_SURFACE: u32 = 1 << 7;
pub const RT_MAT_FLAG_USE_VERTEX_COLOR: u32 = 1 << 20;
/// 3-bit UE `LightingChannelMask` (`[0..2]`) packed into unused bits `[24..26]` of `rt_mat_flags` (zero byte growth).
pub const RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT: u32 = 24;
pub const RT_MAT_FLAG_LIGHTING_CHANNEL_MASK: u32 = 0x7 << RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT;
pub const RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK: u32 = 1 << 27;
pub const RT_DEFAULT_LIGHTING_CHANNEL_MASK: u32 = 0b001;

/// TLAS instance visibility mask bit for opaque geometry.
pub const RT_INSTANCE_MASK_OPAQUE: u8 = 0x01;
/// TLAS instance visibility mask bit for alpha-masked geometry.
pub const RT_INSTANCE_MASK_MASKED: u8 = 0x02;
/// TLAS instance visibility mask bit for transparent geometry.
pub const RT_INSTANCE_MASK_TRANSPARENT: u8 = 0x04;
/// TLAS instance visibility mask bit for shadow-casting opaque/masked geometry (UE `RAY_TRACING_MASK_OPAQUE_SHADOW`).
pub const RT_INSTANCE_MASK_OPAQUE_SHADOW: u8 = 0x08;

#[path = "scene_accel_pack.rs"]
mod scene_accel_pack;
pub use scene_accel_pack::{decode_tangent_frame32, reinterleave_split_streams_to_standard_48b};
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use scene_accel_pack::{compute_mesh_rt_triangles, pack_oct_snorm2x16};

/// Computes object-space unit face normals + triangle area (`[nx, ny, nz, area]`) for triangle-list meshes.
#[cfg(not(target_arch = "wasm32"))]
#[allow(dead_code)]
pub(crate) fn compute_mesh_face_normals(
    vertex_bytes: &[u8],
    vertex_count: u32,
    vertex_stride: u64,
    indices: Option<&[u32]>,
    topology: u8,
) -> Option<Vec<[f32; 4]>> {
    compute_mesh_face_normals_at(vertex_bytes, vertex_count, 0, vertex_stride, indices, topology)
}

/// Computes object-space unit face normals + triangle area from `@location(0)` positions starting
/// at `vertex_pos_offset` with byte stride `vertex_stride` (supporting 5-Stream `12 B` & `24 B` layouts).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn compute_mesh_face_normals_at(
    vertex_bytes: &[u8],
    vertex_count: u32,
    vertex_pos_offset: u64,
    vertex_stride: u64,
    indices: Option<&[u32]>,
    topology: u8,
) -> Option<Vec<[f32; 4]>> {
    let pos_off = vertex_pos_offset as usize;
    if topology != 0 || vertex_count < 3 || vertex_stride < 12 || pos_off >= vertex_bytes.len() {
        return None;
    }
    let stride = vertex_stride as usize;
    let avail = vertex_bytes.len() - pos_off;
    let max_verts = if avail < 12 {
        0
    } else {
        ((avail - 12) / stride + 1).min(vertex_count as usize)
    };
    if max_verts < 3 {
        return None;
    }
    let read_pos = |vi: usize| -> [f32; 3] {
        let b = pos_off + vi * stride;
        let f = |o: usize| f32::from_le_bytes(vertex_bytes[b + o..b + o + 4].try_into().unwrap_or([0; 4]));
        [f(0), f(4), f(8)]
    };
    let tri_normal = |i0: usize, i1: usize, i2: usize| -> [f32; 4] {
        if i0 >= max_verts || i1 >= max_verts || i2 >= max_verts {
            return [0.0, 1.0, 0.0, 0.0];
        }
        let p0 = read_pos(i0);
        let p1 = read_pos(i1);
        let p2 = read_pos(i2);
        let e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        let e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        let cx = e1[1] * e2[2] - e1[2] * e2[1];
        let cy = e1[2] * e2[0] - e1[0] * e2[2];
        let cz = e1[0] * e2[1] - e1[1] * e2[0];
        let len = (cx * cx + cy * cy + cz * cz).sqrt();
        if len > 1e-12 {
            [cx / len, cy / len, cz / len, 0.5 * len]
        } else {
            [0.0, 1.0, 0.0, 0.0]
        }
    };

    if let Some(idx) = indices {
        let tri_count = idx.len() / 3;
        if tri_count == 0 {
            return None;
        }
        let mut out = Vec::with_capacity(tri_count);
        for t in 0..tri_count {
            out.push(tri_normal(
                idx[t * 3] as usize,
                idx[t * 3 + 1] as usize,
                idx[t * 3 + 2] as usize,
            ));
        }
        Some(out)
    } else {
        let tri_count = max_verts / 3;
        let mut out = Vec::with_capacity(tri_count);
        for t in 0..tri_count {
            out.push(tri_normal(t * 3, t * 3 + 1, t * 3 + 2));
        }
        Some(out)
    }
}

/// Decodes raw index bytes into `Vec<u32>` for fast RT face-normal rebuilds on vertex edits.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn decode_index_u32(
    index_bytes: &[u8], index_count: u32, is_uint32: bool,
) -> Option<Vec<u32>> {
    if index_count < 3 { return None; }
    let count = index_count as usize;
    let step = if is_uint32 { 4 } else { 2 };
    let avail = (index_bytes.len() / step).min(count);
    if avail < 3 { return None; }
    let mut out = Vec::with_capacity(avail);
    for i in 0..avail {
        let b = i * step;
        out.push(if is_uint32 {
            u32::from_le_bytes(index_bytes[b..b + 4].try_into().unwrap_or([0; 4]))
        } else {
            u16::from_le_bytes(index_bytes[b..b + 2].try_into().unwrap_or([0; 2])) as u32
        });
    }
    Some(out)
}

/// Estimates average linear RGB of an uncompressed 8-bit texture via bounded 16x16 strided sampling.
pub(crate) fn estimate_texture_avg_linear_rgb(
    format: wgpu::TextureFormat,
    width: u32,
    height: u32,
    bytes: &[u8],
) -> [f32; 3] {
    let (is_bgra, is_srgb) = match format {
        wgpu::TextureFormat::Rgba8Unorm => (false, false),
        wgpu::TextureFormat::Rgba8UnormSrgb => (false, true),
        wgpu::TextureFormat::Bgra8Unorm => (true, false),
        wgpu::TextureFormat::Bgra8UnormSrgb => (true, true),
        _ => return [1.0, 1.0, 1.0],
    };
    let w = width as usize;
    let h = height as usize;
    if w == 0 || h == 0 || bytes.len() < w.saturating_mul(h).saturating_mul(4) {
        return [1.0, 1.0, 1.0];
    }
    let step_x = (w / 16).max(1);
    let step_y = (h / 16).max(1);
    let mut sum = [0.0f64; 3];
    let mut count = 0u64;
    let mut y = 0usize;
    while y < h {
        let mut x = 0usize;
        while x < w {
            let off = (y * w + x) * 4;
            let (r_u8, g_u8, b_u8) = if is_bgra {
                (bytes[off + 2], bytes[off + 1], bytes[off])
            } else {
                (bytes[off], bytes[off + 1], bytes[off + 2])
            };
            let to_lin = |v: u8| -> f64 {
                let s = (v as f64) / 255.0;
                if is_srgb {
                    s.powf(2.2)
                } else {
                    s
                }
            };
            sum[0] += to_lin(r_u8);
            sum[1] += to_lin(g_u8);
            sum[2] += to_lin(b_u8);
            count += 1;
            x += step_x;
        }
        y += step_y;
    }
    if count == 0 {
        return [1.0, 1.0, 1.0];
    }
    let inv = 1.0 / (count as f64);
    [
        (sum[0] * inv) as f32,
        (sum[1] * inv) as f32,
        (sum[2] * inv) as f32,
    ]
}

#[cfg(not(target_arch = "wasm32"))]
const MIN_TLAS_CAPACITY: u32 = 64;
#[cfg(not(target_arch = "wasm32"))]
const DEFAULT_MAX_BLAS_BUILDS_PER_FRAME: usize = 64;
#[cfg(not(target_arch = "wasm32"))]
const MAX_COMPACTION_PREPS_PER_FRAME: usize = 16;
#[cfg(not(target_arch = "wasm32"))]
const MAX_TLAS_CUSTOM_DATA: usize = (1usize << 24) - 1;

#[cfg(not(target_arch = "wasm32"))]
enum CompactionState {
    NotEligible,
    Idle,
    Pending(Arc<AtomicBool>),
    Compacted,
}

#[cfg(not(target_arch = "wasm32"))]
const FULL_MESH_SUBMESH_KEY: u32 = u32::MAX;

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct BlasKey {
    mesh_id: u32,
    submesh_index: u32,
    is_masked: bool,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BlasSlice {
    key: BlasKey,
    first_vertex: u32,
    vertex_count: u32,
    first_index: u32,
    index_count: u32,
    submesh_tri_offset: u32,
    submesh_tri_count: u32,
}

#[cfg(not(target_arch = "wasm32"))]
fn is_row_rt_masked(scene: &RetainedRenderScene, row: usize) -> bool {
    if (scene.obj_flags[row] & OBJ_FLAG_MASKED) != 0 {
        return true;
    }
    scene.materials.get(scene.material_ids[row]).is_ok_and(|meta| {
        meta.param_bytes.len() >= 32 && ((read_f32_le(&meta.param_bytes, 28, 0.0) as u32) & 2) != 0
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn resolve_row_blas_slice(
    scene: &RetainedRenderScene,
    mesh: &NativeMesh,
    mesh_id: u32,
    row: usize,
) -> BlasSlice {
    let is_masked = is_row_rt_masked(scene, row);
    let sm_start = scene.submesh_start[row] as usize;
    let sm_count = scene.submesh_count[row] as usize;
    if sm_count == 1 {
        if let Ok(meta) = scene.meshes.get(mesh_id) {
            if meta.submeshes.len() > 1 {
                if let Some(sm) = meta.submeshes.get(sm_start) {
                    if mesh.index_count > 0 && sm.index_count >= 3 {
                        let first_vertex = sm.base_vertex.max(0) as u32;
                        let vertex_count = mesh.vertex_count.saturating_sub(first_vertex);
                        return BlasSlice {
                            key: BlasKey {
                                mesh_id,
                                submesh_index: sm_start as u32,
                                is_masked,
                            },
                            first_vertex,
                            vertex_count,
                            first_index: sm.first_index,
                            index_count: sm.index_count,
                            submesh_tri_offset: sm.first_index / 3,
                            submesh_tri_count: sm.index_count / 3,
                        };
                    } else if mesh.index_count == 0 && sm.vertex_count >= 3 {
                        return BlasSlice {
                            key: BlasKey {
                                mesh_id,
                                submesh_index: sm_start as u32,
                                is_masked,
                            },
                            first_vertex: sm.first_vertex,
                            vertex_count: sm.vertex_count,
                            first_index: 0,
                            index_count: 0,
                            submesh_tri_offset: sm.first_vertex / 3,
                            submesh_tri_count: sm.vertex_count / 3,
                        };
                    }
                }
            }
        }
    }
    let tri_count = if mesh.index_count > 0 {
        mesh.index_count / 3
    } else {
        mesh.vertex_count / 3
    };
    BlasSlice {
        key: BlasKey {
            mesh_id,
            submesh_index: FULL_MESH_SUBMESH_KEY,
            is_masked,
        },
        first_vertex: 0,
        vertex_count: mesh.vertex_count,
        first_index: 0,
        index_count: mesh.index_count,
        submesh_tri_offset: 0,
        submesh_tri_count: tri_count,
    }
}

#[cfg(not(target_arch = "wasm32"))]
struct CachedBlas {
    blas: wgpu::Blas,
    /// Retains the traced pre-compaction BLAS under `rhi-debug` so `.rhitape` v7 capture/replay
    /// stays valid even after `queue.compact_blas` swaps in an untraced compacted handle.
    #[cfg(feature = "rhi-debug")]
    uncompacted_blas: Option<wgpu::Blas>,
    size_desc: wgpu::BlasTriangleGeometrySizeDescriptor,
    mesh_version: u64,
    ext_buf_id: Option<u32>,
    ext_vb_gen: u64,
    vertex_stride: u64,
    first_vertex: u32,
    vertex_count: u32,
    first_index: u32,
    index_count: u32,
    submesh_tri_offset: u32,
    submesh_tri_count: u32,
    is_uint32_index: bool,
    is_masked: bool,
    is_dynamic: bool,
    built: bool,
    updates_since_build: u32,
    frames_since_last_update: u32,
    compaction: CompactionState,
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn mat4_col_to_tlas_row3x4(m: &[f32; 16]) -> [f32; 12] {
    [
        m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14],
    ]
}

#[cfg(not(target_arch = "wasm32"))]
struct ExtractedRtMaterial {
    albedo_roughness: [f32; 4],
    emissive_metallic: [f32; 4],
    rt_mat_flags: u32,
    packed_alpha_shading: u32,
    tex_slots: [u32; 4],
    uv_xform0: [f32; 4],
    uv_xform1: [f32; 4],
    subsurface: [f32; 4],
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn extract_rt_lighting_channel_mask(
    scene: &RetainedRenderScene,
    row: usize,
    batch: Option<&forgeax_render_kernel_core::scene::InstanceBatch>,
) -> u32 {
    let inv_bits = batch
        .map(|b| b.param_y)
        .or_else(|| scene.draw_params.get(row).map(|p| p[5]))
        .unwrap_or(0.0)
        .to_bits();
    (!inv_bits) & 0x7
}

#[inline]
pub(crate) fn pack_rt_lighting_channel_mask(rt_mat_flags: u32, channel_mask: u32) -> u32 {
    (rt_mat_flags & !RT_MAT_FLAG_LIGHTING_CHANNEL_MASK)
        | ((channel_mask & 0x7) << RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT)
        | RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn apply_instance_batch_color_tint(
    albedo_roughness: [f32; 4],
    batch: Option<&forgeax_render_kernel_core::scene::InstanceBatch>,
    member_index: usize,
) -> [f32; 4] {
    let Some(c) = batch.and_then(|b| b.colors.get(member_index)) else {
        return albedo_roughness;
    };
    let s = |v: f32| if v.is_finite() { v.max(0.0) } else { 1.0 };
    [
        albedo_roughness[0] * s(c[0]),
        albedo_roughness[1] * s(c[1]),
        albedo_roughness[2] * s(c[2]),
        albedo_roughness[3],
    ]
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
#[allow(clippy::too_many_arguments)]
fn push_rt_instance_bytes(
    out: &mut Vec<u8>, world: &[f32; 16], prev_world: &[f32; 16], ids: [u32; 4], flags: [u32; 4],
    albedo_roughness: [f32; 4], emissive_metallic: [f32; 4], geom: [u32; 4], tex_slots: [u32; 4],
    uv_xform0: [f32; 4], uv_xform1: [f32; 4], subsurface: [f32; 4],
) {
    for &f in world { out.extend_from_slice(&f.to_le_bytes()); }
    for &f in prev_world { out.extend_from_slice(&f.to_le_bytes()); }
    for v in ids { out.extend_from_slice(&v.to_le_bytes()); }
    for v in flags { out.extend_from_slice(&v.to_le_bytes()); }
    for f in albedo_roughness { out.extend_from_slice(&f.to_le_bytes()); }
    for f in emissive_metallic { out.extend_from_slice(&f.to_le_bytes()); }
    for v in geom { out.extend_from_slice(&v.to_le_bytes()); }
    for v in tex_slots { out.extend_from_slice(&v.to_le_bytes()); }
    for f in uv_xform0 { out.extend_from_slice(&f.to_le_bytes()); }
    for f in uv_xform1 { out.extend_from_slice(&f.to_le_bytes()); }
    for f in subsurface { out.extend_from_slice(&f.to_le_bytes()); }
}

#[cfg(not(target_arch = "wasm32"))]
fn read_f32_le(bytes: &[u8], off: usize, default: f32) -> f32 {
    if off + 4 <= bytes.len() {
        f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap_or([0; 4]))
    } else {
        default
    }
}

/// Packs a signed `f32` into IEEE-754 binary16 bits (matching WGSL `unpack2x16float`).
#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub(crate) fn f32_to_signed_f16_bits(val: f32) -> u16 {
    if !val.is_finite() || val == 0.0 {
        return 0;
    }
    let sign = if val.is_sign_negative() { 0x8000u16 } else { 0u16 };
    let mag = forgeax_render_kernel_core::light_bvh::f32_to_f16_bits(val.abs());
    sign | (mag & 0x7FFF)
}

/// Semantic + distance-prioritized bindless RT texture table allocation.
/// Fast path when unique textures <= `capacity` inserts directly without sorting.
/// On overflow (> `capacity`), prioritizes alpha-cutout > baseColor > emissive > normal > MR,
/// ordered nearest-to-camera within each tier.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn populate_prioritized_rt_tex_table(
    candidates: &[(u32, u8, f32)],
    capacity: usize,
    slot_by_id: &mut HashMap<u32, u32>,
    tex_ids_out: &mut Vec<u32>,
) {
    slot_by_id.clear();
    tex_ids_out.clear();
    let mut best_by_id: HashMap<u32, (u8, f32)> = HashMap::with_capacity(candidates.len().min(capacity));
    for &(tid, tier, dist_sq) in candidates {
        best_by_id
            .entry(tid)
            .and_modify(|cur| {
                if tier < cur.0 || (tier == cur.0 && dist_sq < cur.1) {
                    *cur = (tier, dist_sq);
                }
            })
            .or_insert((tier, dist_sq));
    }
    if best_by_id.len() <= capacity {
        // Preserve deterministic scene insertion order when no overflow occurs.
        for &(tid, _, _) in candidates {
            if !slot_by_id.contains_key(&tid) && tex_ids_out.len() < capacity {
                let slot = tex_ids_out.len() as u32;
                tex_ids_out.push(tid);
                slot_by_id.insert(tid, slot);
            }
        }
        return;
    }
    let mut ranked: Vec<(u8, f32, u32)> = best_by_id
        .into_iter()
        .map(|(tid, (tier, dist_sq))| (tier, dist_sq, tid))
        .collect();
    ranked.sort_unstable_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.total_cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    for (_, _, tid) in ranked.into_iter().take(capacity) {
        let slot = tex_ids_out.len() as u32;
        tex_ids_out.push(tid);
        slot_by_id.insert(tid, slot);
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn is_rt_bindless_2d_sampleable(tex: &NativeTex) -> bool {
    !tex.is_3d
        && tex.samples == 1
        && tex.array_layer_count == 1
        && !tex.format.has_depth_aspect()
        && !tex.format.has_stencil_aspect()
        && matches!(
            tex.format.sample_type(None, None),
            Some(wgpu::TextureSampleType::Float { filterable: true })
        )
}

#[cfg(not(target_arch = "wasm32"))]
fn alloc_rt_tex_slot(
    tex_id: Option<u32>,
    textures: &HashMap<u32, NativeTex>,
    slot_by_id: &mut HashMap<u32, u32>,
    tex_ids_out: &mut Vec<u32>,
) -> u32 {
    let Some(tid) = tex_id else {
        return SCENE_RT_TEX_SLOT_NONE;
    };
    let Some(tex) = textures.get(&tid) else {
        return SCENE_RT_TEX_SLOT_NONE;
    };
    if !is_rt_bindless_2d_sampleable(tex) {
        return SCENE_RT_TEX_SLOT_NONE;
    }
    if let Some(&slot) = slot_by_id.get(&tid) {
        return slot;
    }
    if tex_ids_out.len() >= SCENE_RT_TEX_TABLE_SIZE {
        return SCENE_RT_TEX_SLOT_NONE;
    }
    let slot = tex_ids_out.len() as u32;
    tex_ids_out.push(tid);
    slot_by_id.insert(tid, slot);
    slot
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::too_many_arguments)]
fn extract_material_rt_surface(
    scene: &RetainedRenderScene,
    materials: &SlotVec<NativeMaterial>,
    textures: &HashMap<u32, NativeTex>,
    sampler_address_modes: &HashMap<u32, (u8, u8)>,
    material_id: u32,
    bindless_enabled: bool,
    custom_card_queues: Option<&HashMap<u16, u32>>,
    slot_by_id: &mut HashMap<u32, u32>,
    tex_ids_out: &mut Vec<u32>,
) -> ExtractedRtMaterial {
    let mut albedo = [0.8f32, 0.8, 0.8];
    let mut emissive = [0.0f32, 0.0, 0.0];
    let mut metallic = 0.0f32;
    let mut roughness = 0.6f32;
    let mut alpha_cutoff = 0.5f32;
    let mut pbr_flags = 0u32;
    let mut normal_scale_x = 1.0f32;
    let mut normal_scale_y = 1.0f32;
    let mut uv_xform0 = [1.0f32, 0.0, 0.0, 1.0];
    let mut uv_tx = 0.0f32;
    let mut uv_ty = 0.0f32;
    let mut flip_y_mask = 0u32;
    let mut shading_model = 0u32;
    let mut double_sided = false;
    let mut is_custom_surface = false;
    let mut sss_color = [0.0f32, 0.0, 0.0];
    let mut transmission_factor = 0.0f32;
    let mut clearcoat_factor = 0.0f32;
    let mut clearcoat_rough = 0.045f32;

    if let Ok(meta) = scene.materials.get(material_id) {
        // Real doubleSided lives in MaterialMeta.render_state_bits: cull mode bits 3..5 == 0 (CULL_NONE).
        double_sided = ((meta.render_state_bits >> 3) & 3) == 0;
        is_custom_surface = custom_card_queues
            .is_some_and(|m| !m.is_empty() && m.contains_key(&meta.queue));
        let p = &meta.param_bytes;
        if p.len() >= 48 {
            albedo = [
                read_f32_le(p, 0, 0.8),
                read_f32_le(p, 4, 0.8),
                read_f32_le(p, 8, 0.8),
            ];
            let albedo_a = read_f32_le(p, 12, 1.0).clamp(0.0, 1.0);
            roughness = read_f32_le(p, 16, 0.6).clamp(0.04, 1.0);
            metallic = read_f32_le(p, 20, 0.0).clamp(0.0, 1.0);
            let raw_cutoff = read_f32_le(p, 24, 0.5).clamp(0.0, 1.0);
            alpha_cutoff = if albedo_a <= 1e-4 {
                2.0
            } else {
                (raw_cutoff / albedo_a).clamp(0.0, 2.0)
            };
            pbr_flags = read_f32_le(p, 28, 0.0) as u32;
            emissive = [
                read_f32_le(p, 32, 0.0),
                read_f32_le(p, 36, 0.0),
                read_f32_le(p, 40, 0.0),
            ];
        }
        if p.len() >= 96 {
            normal_scale_x = read_f32_le(p, 48, 1.0);
            normal_scale_y = read_f32_le(p, 52, normal_scale_x);
            let m00 = read_f32_le(p, 64, 1.0);
            let m10 = read_f32_le(p, 68, 0.0);
            let m01 = read_f32_le(p, 72, 0.0);
            let m11 = read_f32_le(p, 76, 1.0);
            if m00.abs() + m10.abs() + m01.abs() + m11.abs() > 1e-5 {
                uv_xform0 = [m00, m10, m01, m11];
            }
            uv_tx = read_f32_le(p, 80, 0.0);
            uv_ty = read_f32_le(p, 84, 0.0);
            flip_y_mask = read_f32_le(p, 88, 0.0) as u32;
            // `shadingModelMeta` is written into a Float32Array slot (`u_mat.uv_xform1.w`); decode as float -> u32.
            shading_model = (read_f32_le(p, 92, 0.0).max(0.0) + 0.5) as u32 & 0xFF;
        }
        if p.len() >= 112 {
            clearcoat_factor = read_f32_le(p, 96, 0.0).clamp(0.0, 1.0);
            clearcoat_rough = read_f32_le(p, 100, 0.045).clamp(0.04, 1.0);
        }
        if p.len() >= 176 {
            transmission_factor = read_f32_le(p, 172, 0.0).clamp(0.0, 1.0);
        }
        if p.len() >= 320 {
            sss_color = [
                read_f32_le(p, 304, 0.0).max(0.0),
                read_f32_le(p, 308, 0.0).max(0.0),
                read_f32_le(p, 312, 0.0).max(0.0),
            ];
            let sss_alpha = read_f32_le(p, 316, 0.0).clamp(0.0, 1.0);
            if matches!(shading_model, 2 | 3 | 6) {
                transmission_factor = transmission_factor.max(sss_alpha);
            }
        }
    }

    let mut base_slot = SCENE_RT_TEX_SLOT_NONE;
    let mut emissive_slot = SCENE_RT_TEX_SLOT_NONE;
    let mut normal_slot = SCENE_RT_TEX_SLOT_NONE;
    let mut mr_slot = SCENE_RT_TEX_SLOT_NONE;
    let mut alpha_slot = SCENE_RT_TEX_SLOT_NONE;
    // Default material sampler is Repeat (0=repeat, 1=clamp-to-edge, 2=mirror-repeat).
    let mut addr_uv: (u8, u8) = (0, 0);

    if let Some(native_mat) = materials.get(&material_id) {
        if let Some(sid) = native_mat.sampler_id {
            if let Some(&modes) = sampler_address_modes.get(&sid) {
                addr_uv = modes;
            }
        }
        if bindless_enabled {
            base_slot = alloc_rt_tex_slot(native_mat.base_color_texture_id, textures, slot_by_id, tex_ids_out);
            emissive_slot = alloc_rt_tex_slot(native_mat.emissive_texture_id, textures, slot_by_id, tex_ids_out);
            normal_slot = alloc_rt_tex_slot(native_mat.normal_texture_id, textures, slot_by_id, tex_ids_out);
            mr_slot = alloc_rt_tex_slot(native_mat.metallic_roughness_texture_id, textures, slot_by_id, tex_ids_out);
            if (pbr_flags & 32768) != 0 {
                // Separate alphaMap shares the Tier-0 occlusion texture slot (matching standard_material_shader).
                alpha_slot = alloc_rt_tex_slot(
                    native_mat.occlusion_texture_id,
                    textures,
                    slot_by_id,
                    tex_ids_out,
                );
            }
        }
        // Fallback average-color tint only when bindless texture sampling is unavailable for baseColor.
        if base_slot == SCENE_RT_TEX_SLOT_NONE {
            if let Some(tex_id) = native_mat.base_color_texture_id {
                if let Some(tex) = textures.get(&tex_id) {
                    albedo[0] *= tex.avg_linear_rgb[0];
                    albedo[1] *= tex.avg_linear_rgb[1];
                    albedo[2] *= tex.avg_linear_rgb[2];
                }
            }
        }
    }

    let is_masked = (pbr_flags & 2) != 0;
    let has_normal_map = ((pbr_flags & 4) != 0) && normal_slot != SCENE_RT_TEX_SLOT_NONE;
    let is_unlit = (pbr_flags & 8) != 0;
    let flip_y_base = ((pbr_flags & 16) != 0) || ((flip_y_mask & 1) != 0);
    let is_foliage = shading_model == 6 || transmission_factor > 0.001;
    let has_alpha_tex = alpha_slot != SCENE_RT_TEX_SLOT_NONE;
    let alpha_channel = (pbr_flags >> 16) & 3;

    let mut rt_mat_flags = 0u32;
    if double_sided {
        rt_mat_flags |= RT_MAT_FLAG_DOUBLE_SIDED;
    }
    if is_masked {
        rt_mat_flags |= RT_MAT_FLAG_ALPHA_MASKED;
    }
    if has_normal_map {
        rt_mat_flags |= RT_MAT_FLAG_HAS_NORMAL_MAP;
    }
    if is_unlit {
        rt_mat_flags |= RT_MAT_FLAG_UNLIT;
    }
    if flip_y_base {
        rt_mat_flags |= RT_MAT_FLAG_FLIP_Y_BASE;
    }
    if is_foliage {
        rt_mat_flags |= RT_MAT_FLAG_TWO_SIDED_FOLIAGE;
    }
    if has_alpha_tex {
        rt_mat_flags |= RT_MAT_FLAG_HAS_ALPHA_TEX;
    }
    if is_custom_surface {
        rt_mat_flags |= RT_MAT_FLAG_CUSTOM_SURFACE;
    }
    if (pbr_flags & 32) != 0 {
        rt_mat_flags |= RT_MAT_FLAG_USE_VERTEX_COLOR;
    }
    rt_mat_flags |= (flip_y_mask & 0xFF) << 8;
    rt_mat_flags |= (u32::from(addr_uv.0 & 3) << 16) | (u32::from(addr_uv.1 & 3) << 18);

    let normal_scale_y_f16 = u32::from(f32_to_signed_f16_bits(normal_scale_y));
    let clearcoat_packed = if clearcoat_factor > 0.001 {
        let cc_u8 = (clearcoat_factor * 255.0).round().clamp(1.0, 255.0) as u32;
        let ccr_u8 = (clearcoat_rough * 255.0).round().clamp(10.0, 255.0) as u32;
        (cc_u8 | (ccr_u8 << 8)) << 16
    } else {
        0u32
    };
    ExtractedRtMaterial {
        albedo_roughness: [albedo[0], albedo[1], albedo[2], roughness],
        emissive_metallic: [emissive[0], emissive[1], emissive[2], metallic],
        rt_mat_flags,
        packed_alpha_shading: alpha_channel
            | ((shading_model & 0xFF) << 8)
            | (normal_scale_y_f16 << 16),
        tex_slots: [
            base_slot | (emissive_slot << 16),
            normal_slot | (mr_slot << 16),
            alpha_slot | clearcoat_packed,
            0,
        ],
        uv_xform0,
        uv_xform1: [uv_tx, uv_ty, normal_scale_x, alpha_cutoff],
        subsurface: [sss_color[0], sss_color[1], sss_color[2], transmission_factor],
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn mesh_blas_geometry_size(
    mesh: &NativeMesh,
    vb_override: Option<&wgpu::Buffer>,
    slice: BlasSlice,
    max_primitives: u32,
    is_masked: bool,
) -> Option<(wgpu::BlasTriangleGeometrySizeDescriptor, u32)> {
    let active_vb = vb_override.unwrap_or(&mesh.vb);
    let active_pos_offset = if vb_override.is_some() { 0 } else { mesh.vertex_pos_offset };
    let active_stride = if vb_override.is_some() && mesh.raw_vertex_stride >= 12 {
        mesh.raw_vertex_stride
    } else {
        mesh.vertex_stride
    };
    if mesh.topology != 0
        || slice.vertex_count < 3
        || active_stride < 12
        || (active_pos_offset % active_stride) != 0
    {
        return None;
    }
    let end_vertex = slice.first_vertex.checked_add(slice.vertex_count)?;
    if end_vertex > mesh.vertex_count {
        return None;
    }
    let min_vb_bytes = active_pos_offset
        .checked_add((end_vertex as u64).checked_mul(active_stride)?)?;
    if active_vb.size() < min_vb_bytes {
        return None;
    }
    let geom_flags = if is_masked {
        wgpu::AccelerationStructureGeometryFlags::empty()
    } else {
        wgpu::AccelerationStructureGeometryFlags::OPAQUE
    };
    if slice.index_count > 0 {
        let ib = mesh.ib.as_ref()?;
        let tri_indices = (slice.index_count / 3) * 3;
        if tri_indices < 3 {
            return None;
        }
        let end_index = slice.first_index.checked_add(tri_indices)?;
        if end_index > mesh.index_count {
            return None;
        }
        let prim_count = tri_indices / 3;
        if prim_count == 0 || prim_count > max_primitives {
            return None;
        }
        let idx_bytes: u64 = if mesh.is_uint32_index { 4 } else { 2 };
        let min_ib_bytes = (end_index as u64).checked_mul(idx_bytes)?;
        if ib.size() < min_ib_bytes {
            return None;
        }
        Some((
            wgpu::BlasTriangleGeometrySizeDescriptor {
                vertex_format: wgpu::VertexFormat::Float32x3,
                vertex_count: slice.vertex_count,
                index_format: Some(if mesh.is_uint32_index {
                    wgpu::IndexFormat::Uint32
                } else {
                    wgpu::IndexFormat::Uint16
                }),
                index_count: Some(tri_indices),
                flags: geom_flags,
            },
            tri_indices,
        ))
    } else {
        let tri_verts = (slice.vertex_count / 3) * 3;
        let prim_count = tri_verts / 3;
        if prim_count == 0 || prim_count > max_primitives {
            return None;
        }
        Some((
            wgpu::BlasTriangleGeometrySizeDescriptor {
                vertex_format: wgpu::VertexFormat::Float32x3,
                vertex_count: tri_verts,
                index_format: None,
                index_count: None,
                flags: geom_flags,
            },
            0,
        ))
    }
}

#[cfg(not(target_arch = "wasm32"))]
const IDENTITY_MAT4: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0,
    0.0, 1.0, 0.0, 0.0,
    0.0, 0.0, 1.0, 0.0,
    0.0, 0.0, 0.0, 1.0,
];

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn retire_accel_buffer(buf: wgpu::Buffer, deferred: &mut Option<&mut Vec<wgpu::Buffer>>) {
    if let Some(list) = deferred.as_deref_mut() {
        list.push(buf);
    } else {
        buf.destroy();
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn skinned_blas_geometry_size(
    mesh: &NativeMesh,
    slice: BlasSlice,
    max_primitives: u32,
    is_masked: bool,
) -> Option<(wgpu::BlasTriangleGeometrySizeDescriptor, u32)> {
    if mesh.topology != 0 || slice.vertex_count < 3 {
        return None;
    }
    let end_vertex = slice.first_vertex.checked_add(slice.vertex_count)?;
    if end_vertex > mesh.vertex_count {
        return None;
    }
    let geom_flags = if is_masked {
        wgpu::AccelerationStructureGeometryFlags::empty()
    } else {
        wgpu::AccelerationStructureGeometryFlags::OPAQUE
    };
    if slice.index_count > 0 {
        let ib = mesh.ib.as_ref()?;
        let tri_indices = (slice.index_count / 3) * 3;
        if tri_indices < 3 {
            return None;
        }
        let end_index = slice.first_index.checked_add(tri_indices)?;
        if end_index > mesh.index_count {
            return None;
        }
        let prim_count = tri_indices / 3;
        if prim_count == 0 || prim_count > max_primitives {
            return None;
        }
        let idx_bytes: u64 = if mesh.is_uint32_index { 4 } else { 2 };
        let min_ib_bytes = (end_index as u64).checked_mul(idx_bytes)?;
        if ib.size() < min_ib_bytes {
            return None;
        }
        Some((
            wgpu::BlasTriangleGeometrySizeDescriptor {
                vertex_format: wgpu::VertexFormat::Float32x3,
                vertex_count: slice.vertex_count,
                index_format: Some(if mesh.is_uint32_index {
                    wgpu::IndexFormat::Uint32
                } else {
                    wgpu::IndexFormat::Uint16
                }),
                index_count: Some(tri_indices),
                flags: geom_flags,
            },
            tri_indices,
        ))
    } else {
        let tri_verts = (slice.vertex_count / 3) * 3;
        let prim_count = tri_verts / 3;
        if prim_count == 0 || prim_count > max_primitives {
            return None;
        }
        Some((
            wgpu::BlasTriangleGeometrySizeDescriptor {
                vertex_format: wgpu::VertexFormat::Float32x3,
                vertex_count: tri_verts,
                index_format: None,
                index_count: None,
                flags: geom_flags,
            },
            0,
        ))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn next_skin_base(sorted_bases: &[u32], base_joint: u32) -> u32 {
    match sorted_bases.binary_search(&base_joint) {
        Ok(idx) => sorted_bases.get(idx + 1).copied().unwrap_or(u32::MAX),
        Err(idx) => sorted_bases.get(idx).copied().unwrap_or(u32::MAX),
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn row_camera_dist_sq_and_radius(
    scene: &RetainedRenderScene,
    row: usize,
    cfg: &SceneRtCullConfig,
) -> (f32, f32) {
    if row >= scene.world_aabb_min.len() || row >= scene.world_aabb_max.len() {
        return (0.0, 1.0);
    }
    let mn = scene.world_aabb_min[row];
    let mx = scene.world_aabb_max[row];
    let c = [
        0.5 * (mn[0] + mx[0]),
        0.5 * (mn[1] + mx[1]),
        0.5 * (mn[2] + mx[2]),
    ];
    let hx = 0.5 * (mx[0] - mn[0]).abs();
    let hy = 0.5 * (mx[1] - mn[1]).abs();
    let hz = 0.5 * (mx[2] - mn[2]).abs();
    (min_point_dist_sq_views(c, cfg), (hx * hx + hy * hy + hz * hz).sqrt())
}

#[cfg(not(target_arch = "wasm32"))]
struct PendingRawDynamicRefit {
    blas_key: BlasKey,
    mesh_id: u32,
    mesh_version: u64,
    ext_buf_id: Option<u32>,
    ext_vb_gen: u64,
    size_desc: wgpu::BlasTriangleGeometrySizeDescriptor,
    dist_sq: f32,
    radius: f32,
    prim_count: u32,
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy)]
enum DynBlasTarget {
    Raw(usize),
    Skinned(SkinnedPoseKey),
    Wpo(WpoDeformKey),
}

/// Native GPU acceleration structure owner for `WgpuKernelExecutor`.
#[cfg(not(target_arch = "wasm32"))]
pub struct SceneAccelerationState {
    blas_by_key: HashMap<BlasKey, CachedBlas>,
    tlas: Option<wgpu::Tlas>,
    tlas_capacity: u32,
    tlas_build_mode: u32,
    instance_buffer: Option<wgpu::Buffer>,
    instance_buffer_capacity: u32,
    /// UE 5.9.0 `ERayTracingSceneLayer::FarField` dedicated TLAS & instance metadata.
    far_field_tlas: Option<wgpu::Tlas>,
    far_field_tlas_capacity: u32,
    far_field_tlas_pending_build: bool,
    far_field_instance_buffer: Option<wgpu::Buffer>,
    far_field_instance_capacity: u32,
    scratch_far_field_instance_bytes: Vec<u8>,
    last_far_field_instance_count: u32,
    triangle_buffer: Option<wgpu::Buffer>,
    triangle_buffer_capacity: u32,
    triangle_buffer_version: u64,
    triangle_range_by_mesh: HashMap<u32, (u32, u32)>,
    static_triangle_count: u32,
    total_triangle_count: u32,
    triangle_table_generation: u64,
    static_tri_table_generation: u64,
    prev_worlds_by_member: HashMap<(u32, u32), [f32; 16]>,
    staged_worlds_by_member: Vec<((u32, u32), [f32; 16])>,
    pending_blas_keys: Vec<BlasKey>,
    scratch_instance_bytes: Vec<u8>,
    scratch_triangle_bytes: Vec<u8>,
    tlas_pending_build: bool,
    had_motion_last_frame: bool,
    has_staged_submit: bool,
    initialized: bool,
    last_scene_epoch: u32,
    last_scene_revision: u32,
    last_instance_count: u32,
    last_sc_mapping_gen: Option<u64>,
    compacted_blas_count: u32,
    blas_generation: u64,
    last_built_blas_generation: u64,
    max_blas_builds_per_frame: usize,
    cull_config: SceneRtCullConfig,
    cull_dirty: bool,
    last_cull_membership_hash: Option<u64>,
    rt_tex_ids: Vec<u32>,
    prev_rt_tex_ids: Vec<u32>,
    rt_tex_dirty: bool,
    rt_material_params_dirty: bool,
    last_cull_mask: u32,
    last_custom_card_queues_hash: u64,
    fallback_white_tex: Option<(wgpu::Texture, wgpu::TextureView)>,
    // Dynamic GPU skinning, raw-VB (Morph/Cloth/Dynamic CPU VB), and WPO -> BLAS state
    rt_skinning: Option<RtSkinningPipelines>,
    skinned_poses: HashMap<SkinnedPoseKey, SkinnedPoseEntry>,
    wpo_entries: HashMap<WpoDeformKey, WpoDeformEntry>,
    pending_skin_vertex_dispatches: Vec<PendingSkinVertexDispatch>,
    pending_skin_tri_dispatches: Vec<PendingSkinTriDispatch>,
    pending_raw_tri_dispatches: Vec<PendingRawTriDispatch>,
    pending_wpo_vertex_dispatches: Vec<PendingWpoVertexDispatch>,
    pending_wpo_tri_dispatches: Vec<PendingWpoTriDispatch>,
    pending_skinned_blas_keys: Vec<SkinnedBlasSubKey>,
    pending_wpo_blas_keys: Vec<WpoBlasSubKey>,
    scratch_skin_bases: Vec<u32>,
    scratch_row_poses: Vec<Option<SkinnedPoseKey>>,
    scratch_row_wpo: Vec<Option<WpoDeformKey>>,
    scratch_ws_worlds: Vec<((u32, u32), [u32; 16], u32)>,
    scratch_pose_frame_info: HashMap<
        SkinnedPoseKey,
        (SkinSourceLayout, [f32; 16], [u32; 16], Option<u32>, u64, f32, f32),
    >,
    scratch_wpo_frame_info:
        HashMap<WpoDeformKey, (RawVertexTriLayout, u32, Option<u32>, u64, f32, f32)>,
    frame_counter: u64,
    total_skinned_bytes: u64,
    skinned_stats: SkinnedRtStats,
}

#[cfg(not(target_arch = "wasm32"))]
impl Default for SceneAccelerationState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl SceneAccelerationState {
    pub fn new() -> Self {
        Self {
            blas_by_key: HashMap::new(),
            tlas: None,
            tlas_capacity: 0,
            tlas_build_mode: TLAS_BUILD_MODE_FAST_BUILD,
            instance_buffer: None,
            instance_buffer_capacity: 0,
            far_field_tlas: None,
            far_field_tlas_capacity: 0,
            far_field_tlas_pending_build: false,
            far_field_instance_buffer: None,
            far_field_instance_capacity: 0,
            scratch_far_field_instance_bytes: Vec::new(),
            last_far_field_instance_count: 0,
            triangle_buffer: None,
            triangle_buffer_capacity: 0,
            triangle_buffer_version: 0,
            triangle_range_by_mesh: HashMap::new(),
            static_triangle_count: 0,
            total_triangle_count: 0,
            triangle_table_generation: u64::MAX,
            static_tri_table_generation: 0,
            prev_worlds_by_member: HashMap::new(),
            staged_worlds_by_member: Vec::new(),
            pending_blas_keys: Vec::new(),
            scratch_instance_bytes: Vec::new(),
            scratch_triangle_bytes: Vec::new(),
            tlas_pending_build: false,
            had_motion_last_frame: false,
            has_staged_submit: false,
            initialized: false,
            last_scene_epoch: 0,
            last_scene_revision: 0,
            last_instance_count: 0,
            last_sc_mapping_gen: None,
            compacted_blas_count: 0,
            blas_generation: 0,
            last_built_blas_generation: 0,
            max_blas_builds_per_frame: DEFAULT_MAX_BLAS_BUILDS_PER_FRAME,
            cull_config: SceneRtCullConfig::default(),
            cull_dirty: false,
            last_cull_membership_hash: None,
            rt_tex_ids: Vec::new(),
            prev_rt_tex_ids: Vec::new(),
            rt_tex_dirty: false,
            rt_material_params_dirty: false,
            last_cull_mask: 0xFFFF_FFFF,
            last_custom_card_queues_hash: 0,
            fallback_white_tex: None,
            rt_skinning: None,
            skinned_poses: HashMap::new(),
            wpo_entries: HashMap::new(),
            pending_skin_vertex_dispatches: Vec::new(),
            pending_skin_tri_dispatches: Vec::new(),
            pending_raw_tri_dispatches: Vec::new(),
            pending_wpo_vertex_dispatches: Vec::new(),
            pending_wpo_tri_dispatches: Vec::new(),
            pending_skinned_blas_keys: Vec::new(),
            pending_wpo_blas_keys: Vec::new(),
            scratch_skin_bases: Vec::new(),
            scratch_row_poses: Vec::new(),
            scratch_row_wpo: Vec::new(),
            scratch_ws_worlds: Vec::new(),
            scratch_pose_frame_info: HashMap::new(),
            scratch_wpo_frame_info: HashMap::new(),
            frame_counter: 0,
            total_skinned_bytes: 0,
            skinned_stats: SkinnedRtStats::default(),
        }
    }

    pub fn set_cull_config(&mut self, config: SceneRtCullConfig) {
        if self.cull_config == config {
            return;
        }
        let was_active = is_tlas_cull_active(&self.cull_config);
        let now_active = is_tlas_cull_active(&config);
        let skin_or_budget_changed = self.cull_config.rt_skinning_enabled
            != config.rt_skinning_enabled
            || self.cull_config.max_dynamic_blas_updates_per_frame
                != config.max_dynamic_blas_updates_per_frame
            || self.cull_config.tlas_build_mode != config.tlas_build_mode;
        self.cull_config = config;
        if was_active || now_active || skin_or_budget_changed {
            self.cull_dirty = true;
        }
    }

    pub fn cull_config(&self) -> SceneRtCullConfig {
        self.cull_config
    }

    pub fn mark_textures_dirty(&mut self) {
        self.rt_tex_dirty = true;
    }

    pub fn mark_material_params_dirty(&mut self) {
        self.rt_material_params_dirty = true;
    }

    pub(crate) fn rt_tex_ids(&self) -> &[u32] {
        &self.rt_tex_ids
    }

    pub(crate) fn fallback_white_view(&self) -> Option<&wgpu::TextureView> {
        self.fallback_white_tex.as_ref().map(|(_, v)| v)
    }

    pub fn skinned_stats(&self) -> SkinnedRtStats {
        let mut s = self.skinned_stats;
        s.active_pose_count = (self.skinned_poses.len() + self.wpo_entries.len()) as u32;
        s.skinned_vb_bytes = self
            .skinned_poses
            .values()
            .map(|e| e.skinned_vb_bytes)
            .sum::<u64>()
            .saturating_add(
                self.wpo_entries
                    .values()
                    .map(|e| e.deformed_vb_bytes)
                    .sum::<u64>(),
            );
        s
    }

    pub fn clear(&mut self, mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>) {
        self.blas_by_key.clear();
        self.tlas = None;
        self.tlas_capacity = 0;
        if let Some(buf) = self.instance_buffer.take() {
            retire_accel_buffer(buf, &mut deferred_buffers);
        }
        self.instance_buffer_capacity = 0;
        self.far_field_tlas = None;
        self.far_field_tlas_capacity = 0;
        self.far_field_tlas_pending_build = false;
        if let Some(buf) = self.far_field_instance_buffer.take() {
            retire_accel_buffer(buf, &mut deferred_buffers);
        }
        self.far_field_instance_capacity = 0;
        self.scratch_far_field_instance_bytes.clear();
        self.last_far_field_instance_count = 0;
        if let Some(buf) = self.triangle_buffer.take() {
            retire_accel_buffer(buf, &mut deferred_buffers);
        }
        self.triangle_buffer_capacity = 0;
        self.triangle_buffer_version = self.triangle_buffer_version.wrapping_add(1);
        self.triangle_range_by_mesh.clear();
        self.static_triangle_count = 0;
        self.total_triangle_count = 0;
        self.triangle_table_generation = u64::MAX;
        self.static_tri_table_generation = self.static_tri_table_generation.wrapping_add(1);
        self.prev_worlds_by_member.clear();
        self.staged_worlds_by_member.clear();
        self.pending_blas_keys.clear();
        self.scratch_instance_bytes.clear();
        self.scratch_triangle_bytes.clear();
        self.tlas_pending_build = false;
        self.had_motion_last_frame = false;
        self.has_staged_submit = false;
        self.initialized = false;
        self.last_scene_epoch = 0;
        self.last_scene_revision = 0;
        self.last_instance_count = 0;
        self.last_sc_mapping_gen = None;
        self.compacted_blas_count = 0;
        self.blas_generation = self.blas_generation.wrapping_add(1);
        self.last_built_blas_generation = 0;
        self.cull_dirty = false;
        self.last_cull_membership_hash = None;
        self.rt_tex_ids.clear();
        self.prev_rt_tex_ids.clear();
        self.rt_tex_dirty = false;
        self.rt_material_params_dirty = false;
        self.last_cull_mask = 0xFFFF_FFFF;
        self.last_custom_card_queues_hash = 0;
        self.fallback_white_tex = None;
        for (_, entry) in self.skinned_poses.drain() {
            retire_accel_buffer(entry.skinned_vb, &mut deferred_buffers);
        }
        for (_, entry) in self.wpo_entries.drain() {
            retire_accel_buffer(entry.deformed_vb, &mut deferred_buffers);
        }
        if let Some(pipes) = self.rt_skinning.take() {
            pipes.retire_all(&mut deferred_buffers);
        }
        self.pending_skin_vertex_dispatches.clear();
        self.pending_skin_tri_dispatches.clear();
        self.pending_raw_tri_dispatches.clear();
        self.pending_wpo_vertex_dispatches.clear();
        self.pending_wpo_tri_dispatches.clear();
        self.pending_skinned_blas_keys.clear();
        self.pending_wpo_blas_keys.clear();
        self.scratch_skin_bases.clear();
        self.scratch_row_poses.clear();
        self.scratch_row_wpo.clear();
        self.scratch_ws_worlds.clear();
        self.scratch_pose_frame_info.clear();
        self.scratch_wpo_frame_info.clear();
        self.total_skinned_bytes = 0;
    }

    pub fn invalidate_wpo_shader(&mut self, shader_id: u32) {
        let masked = shader_id & 0x000F_FFFF;
        for entry in self.wpo_entries.values_mut() {
            if entry.last_wpo_shader_id == shader_id
                || (entry.last_wpo_shader_id & 0x000F_FFFF) == masked
                || entry
                    .cached_wpo_bg
                    .as_ref()
                    .is_some_and(|c| c.shader_id == shader_id || (c.shader_id & 0x000F_FFFF) == masked)
            {
                entry.cached_wpo_bg = None;
            }
        }
    }

    pub fn remove_material(
        &mut self,
        material_id: u32,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
    ) {
        let removed_keys: Vec<WpoDeformKey> = self
            .wpo_entries
            .keys()
            .copied()
            .filter(|k| k.material_id == material_id)
            .collect();
        let mut removed_any = false;
        for key in removed_keys {
            if let Some(entry) = self.wpo_entries.remove(&key) {
                let entry_bytes = entry
                    .deformed_vb_bytes
                    .saturating_add((entry.mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64));
                self.total_skinned_bytes = self.total_skinned_bytes.saturating_sub(entry_bytes);
                retire_accel_buffer(entry.deformed_vb, &mut deferred_buffers);
                removed_any = true;
            }
        }
        if removed_any {
            self.blas_generation = self.blas_generation.wrapping_add(1);
            self.static_tri_table_generation = self.static_tri_table_generation.wrapping_add(1);
        }
    }

    pub fn remove_mesh(&mut self, mesh_id: u32, mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>) {
        let mut removed_any = false;
        let mut removed_compacted = 0u32;
        self.blas_by_key.retain(|key, entry| {
            if key.mesh_id == mesh_id {
                removed_any = true;
                if matches!(entry.compaction, CompactionState::Compacted) {
                    removed_compacted = removed_compacted.saturating_add(1);
                }
                false
            } else {
                true
            }
        });
        let removed_skinned_keys: Vec<SkinnedPoseKey> = self
            .skinned_poses
            .keys()
            .copied()
            .filter(|k| k.mesh_id == mesh_id)
            .collect();
        for key in removed_skinned_keys {
            if let Some(entry) = self.skinned_poses.remove(&key) {
                let entry_bytes = entry
                    .skinned_vb_bytes
                    .saturating_add((entry.mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64));
                self.total_skinned_bytes = self.total_skinned_bytes.saturating_sub(entry_bytes);
                retire_accel_buffer(entry.skinned_vb, &mut deferred_buffers);
                removed_any = true;
            }
        }
        let removed_wpo_keys: Vec<WpoDeformKey> = self
            .wpo_entries
            .keys()
            .copied()
            .filter(|k| k.mesh_id == mesh_id)
            .collect();
        for key in removed_wpo_keys {
            if let Some(entry) = self.wpo_entries.remove(&key) {
                let entry_bytes = entry
                    .deformed_vb_bytes
                    .saturating_add((entry.mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64));
                self.total_skinned_bytes = self.total_skinned_bytes.saturating_sub(entry_bytes);
                retire_accel_buffer(entry.deformed_vb, &mut deferred_buffers);
                removed_any = true;
            }
        }
        if removed_any {
            self.compacted_blas_count = self.compacted_blas_count.saturating_sub(removed_compacted);
            self.blas_generation = self.blas_generation.wrapping_add(1);
            self.static_tri_table_generation = self.static_tri_table_generation.wrapping_add(1);
        }
    }

    pub fn stats(&self) -> SceneAccelStats {
        let skinned_blas_count: usize = self
            .skinned_poses
            .values()
            .map(|e| e.submesh_blases.len())
            .sum::<usize>()
            + self
                .wpo_entries
                .values()
                .map(|e| e.submesh_blases.len())
                .sum::<usize>();
        SceneAccelStats {
            blas_count: (self.blas_by_key.len() + skinned_blas_count) as u32,
            compacted_blas_count: self.compacted_blas_count,
            tlas_instance_count: self.last_instance_count,
            far_field_instance_count: self.last_far_field_instance_count,
            triangle_count: self.total_triangle_count,
            instance_buffer_bytes: self.instance_buffer.as_ref().map_or(0, |b| b.size()),
            triangle_buffer_bytes: self.triangle_buffer.as_ref().map_or(0, |b| b.size()),
        }
    }

    pub fn tlas(&self) -> Option<&wgpu::Tlas> {
        self.tlas.as_ref()
    }

    pub fn far_field_tlas(&self) -> Option<&wgpu::Tlas> {
        self.far_field_tlas.as_ref()
    }

    pub fn instance_buffer(&self) -> Option<&wgpu::Buffer> {
        self.instance_buffer.as_ref()
    }

    pub fn far_field_instance_buffer(&self) -> Option<&wgpu::Buffer> {
        self.far_field_instance_buffer.as_ref()
    }

    pub fn far_field_instance_count(&self) -> u32 {
        self.last_far_field_instance_count
    }

    pub fn triangle_buffer(&self) -> Option<&wgpu::Buffer> {
        self.triangle_buffer.as_ref()
    }

    /// A retained buffer was already validated on this device. Recovery clears its capacity.
    fn plan_triangle_growth(
        &self,
        static_rows: u64,
        dynamic_rows: u64,
        limits: impl FnOnce() -> wgpu::Limits,
    ) -> Result<(u32, Option<u32>), NativeKernelError> {
        let total = static_rows.saturating_add(dynamic_rows);
        let growth = if total.max(1) > u64::from(self.triangle_buffer_capacity) {
            Some(triangle_capacity(total, &limits())?)
        } else {
            None
        };
        Ok((total as u32, growth))
    }

    /// Rebuilds the packed 48-byte GPU triangle attribute storage buffer's static prefix
    /// `[0..static_triangle_count)` when static/skinned mesh membership changes, and ensures the
    /// disjoint dynamic tail `[static_triangle_count..total_triangle_count)` has capacity and
    /// deterministic offsets for all live `SkinnedPoseEntry` entries.
    /// Returns `(buffer_reallocated, static_rebuilt, any_dyn_offset_changed)`.
    fn sync_triangle_buffer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        meshes: &SlotVec<NativeMesh>,
        deferred_buffers: &mut Option<&mut Vec<wgpu::Buffer>>,
    ) -> Result<(bool, bool, bool), NativeKernelError> {
        let mut need_static_rebuild = self.triangle_buffer.is_none()
            || self.triangle_table_generation != self.static_tri_table_generation;

        // Deterministic sorted skinned pose & WPO keys so dynamic tail offsets stay stable across frames.
        let mut sorted_pose_keys: Vec<SkinnedPoseKey> =
            self.skinned_poses.keys().copied().collect();
        sorted_pose_keys.sort_unstable();
        let mut sorted_wpo_keys: Vec<WpoDeformKey> = self.wpo_entries.keys().copied().collect();
        sorted_wpo_keys.sort_unstable();
        let dyn_tri_total: u64 = sorted_pose_keys
            .iter()
            .map(|k| u64::from(self.skinned_poses[k].mesh_tri_count))
            .sum::<u64>()
            .saturating_add(
                sorted_wpo_keys
                    .iter()
                    .map(|k| u64::from(self.wpo_entries[k].mesh_tri_count))
                    .sum::<u64>(),
            );

        // Count the deduplicated bind-pose prefix before changing any published ranges or
        // packing bytes. A rejected layout leaves the previous table intact for a retry.
        let mut mesh_ids = Vec::new();
        let static_total = if need_static_rebuild {
            mesh_ids.extend(self.blas_by_key.keys().map(|k| k.mesh_id));
            mesh_ids.extend(self.skinned_poses.keys().map(|k| k.mesh_id));
            mesh_ids.extend(self.wpo_entries.keys().map(|k| k.mesh_id));
            mesh_ids.sort_unstable();
            mesh_ids.dedup();
            mesh_ids
                .iter()
                .filter_map(|id| meshes.get(id)?.rt_triangles.as_ref())
                .map(|tris| tris.len() as u64)
                .sum::<u64>()
        } else {
            u64::from(self.static_triangle_count)
        };
        let (total, growth) =
            self.plan_triangle_growth(static_total, dyn_tri_total, || device.limits())?;

        if need_static_rebuild {
            self.triangle_range_by_mesh.clear();
            self.scratch_triangle_bytes.clear();
            self.scratch_triangle_bytes
                .reserve_exact(static_total as usize * SCENE_RT_TRIANGLE_STRIDE_BYTES);
            let mut cursor_tri = 0u32;
            for mesh_id in mesh_ids {
                let Some(mesh) = meshes.get(&mesh_id) else {
                    continue;
                };
                let Some(ref tris) = mesh.rt_triangles else {
                    continue;
                };
                let count = tris.len() as u32;
                self.triangle_range_by_mesh
                    .insert(mesh_id, (cursor_tri, count));
                for tri in tris {
                    for &word in tri {
                        self.scratch_triangle_bytes
                            .extend_from_slice(&word.to_le_bytes());
                    }
                }
                cursor_tri = cursor_tri.saturating_add(count);
            }

            if self.scratch_triangle_bytes.is_empty() {
                // Keep at least one valid 48-byte triangle so WGSL storage binding is always >= 48 bytes.
                let up = pack_oct_snorm2x16([0.0, 1.0, 0.0]);
                let right = pack_oct_snorm2x16([1.0, 0.0, 0.0]);
                let dummy: [u32; 12] = [0, 0, 0, 0, 0, 0, up, up, up, up, right, 0];
                for word in dummy {
                    self.scratch_triangle_bytes
                        .extend_from_slice(&word.to_le_bytes());
                }
            }
            self.static_triangle_count = cursor_tri;
        }

        let static_count = self.static_triangle_count;
        if let Some(required_tris) = growth {
            let byte_size = (required_tris as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64);
            let new_buf = crate::executor::create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.scene-accel.triangles"),
                    size: byte_size,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            );
            if let Some(old_buf) = self.triangle_buffer.replace(new_buf) {
                retire_accel_buffer(old_buf, deferred_buffers);
            }
            self.triangle_buffer_capacity = required_tris;
            self.triangle_buffer_version = self.triangle_buffer_version.wrapping_add(1).max(1);
            // New buffer needs static prefix uploaded even if static_tri_table_generation hadn't changed.
            if !need_static_rebuild {
                need_static_rebuild = true;
                if self.scratch_triangle_bytes.is_empty() {
                    let up = pack_oct_snorm2x16([0.0, 1.0, 0.0]);
                    let right = pack_oct_snorm2x16([1.0, 0.0, 0.0]);
                    let dummy: [u32; 12] = [0, 0, 0, 0, 0, 0, up, up, up, up, right, 0];
                    for word in dummy {
                        self.scratch_triangle_bytes
                            .extend_from_slice(&word.to_le_bytes());
                    }
                }
            }
        }

        if need_static_rebuild {
            if let Some(ref buf) = self.triangle_buffer {
                if !self.scratch_triangle_bytes.is_empty() {
                    queue.write_buffer(buf, 0, &self.scratch_triangle_bytes);
                }
            }
            self.triangle_table_generation = self.static_tri_table_generation;
        }

        // Assign contiguous dynamic tail ranges `[static_count .. static_count + dyn_tri_total)`.
        let mut dyn_cursor = static_count;
        let mut any_dyn_offset_changed = false;
        for key in sorted_pose_keys {
            if let Some(entry) = self.skinned_poses.get_mut(&key) {
                if entry.dyn_tri_offset != dyn_cursor {
                    entry.dyn_tri_offset = dyn_cursor;
                    any_dyn_offset_changed = true;
                }
                dyn_cursor = dyn_cursor.saturating_add(entry.mesh_tri_count);
            }
        }
        for key in sorted_wpo_keys {
            if let Some(entry) = self.wpo_entries.get_mut(&key) {
                if entry.dyn_tri_offset != dyn_cursor {
                    entry.dyn_tri_offset = dyn_cursor;
                    any_dyn_offset_changed = true;
                }
                dyn_cursor = dyn_cursor.saturating_add(entry.mesh_tri_count);
            }
        }

        self.total_triangle_count = total;
        Ok((growth.is_some(), need_static_rebuild, any_dyn_offset_changed))
    }

    /// Stages BLAS creation, async compaction, GPU compute skinning -> dynamic BLAS, packed
    /// triangle attributes, TLAS instances, `SceneRtInstance` GPU buffer writes, and the bindless
    /// RT texture slot table for the current frame. Returns `true` if any bound GPU handle
    /// (`tlas`, `instance_buffer`, `triangle_buffer`, or bindless `rt_tex_ids`) changed.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn stage_from_scene(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        meshes: &SlotVec<NativeMesh>,
        buffers: &HashMap<u32, wgpu::Buffer>,
        buffer_write_gen: &HashMap<u32, u64>,
        materials: &SlotVec<NativeMaterial>,
        textures: &HashMap<u32, NativeTex>,
        sampler_address_modes: &HashMap<u32, (u8, u8)>,
        wpo_shaders: &HashMap<u32, u32>,
        scene: &RetainedRenderScene,
        caps: RayQueryCaps,
        bindless_enabled: bool,
        allow_blas_compaction: bool,
        skin_joints_gen: u64,
        last_dirty_skin_ranges: &[(u32, u32)],
        skin_available: bool,
        row_to_mesh_cards: &[u32],
        sc_mapping_gen: u64,
        cull_mask: u32,
        custom_card_queues: Option<&HashMap<u16, u32>>,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
    ) -> Result<bool, NativeKernelError> {
        self.frame_counter = self.frame_counter.wrapping_add(1);
        self.pending_blas_keys.clear();
        self.pending_skin_vertex_dispatches.clear();
        self.pending_skin_tri_dispatches.clear();
        self.pending_raw_tri_dispatches.clear();
        self.pending_wpo_vertex_dispatches.clear();
        self.pending_wpo_tri_dispatches.clear();
        self.pending_skinned_blas_keys.clear();
        self.pending_wpo_blas_keys.clear();
        if let Some(ref mut pipes) = self.rt_skinning {
            pipes.scratch_vertex_params.clear();
            pipes.scratch_tri_params.clear();
            pipes.scratch_wpo_params.clear();
        }
        let mut bindings_reallocated = false;

        if self.fallback_white_tex.is_none() {
            let tex = crate::executor::create_traceable_texture(
                device,
                &wgpu::TextureDescriptor {
                    label: Some("kernel.scene-accel.fallback-white"),
                    size: wgpu::Extent3d {
                        width: 1,
                        height: 1,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: wgpu::TextureFormat::Rgba8Unorm,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                },
            );
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &[255u8, 255, 255, 255],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
            let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
            self.fallback_white_tex = Some((tex, view));
            bindings_reallocated = true;
        }

        // 0. Swap in any static BLASes whose async compaction has finished on GPU.
        if allow_blas_compaction {
            self.finalize_ready_compactions(queue);
        }

        let obj_count = scene.object_count();
        let max_tlas = (caps.max_tlas_instance_count as usize)
            .min(MAX_TLAS_CUSTOM_DATA)
            .max(1);

        // Collect sorted distinct 0-based skin bases across all scene rows for disjoint dirty-range tests.
        self.scratch_skin_bases.clear();
        if skin_available {
            for &slot in &scene.skin_slots[..obj_count] {
                if slot != 0 {
                    self.scratch_skin_bases.push(slot - 1);
                }
            }
            self.scratch_skin_bases.sort_unstable();
            self.scratch_skin_bases.dedup();
        }

        self.scratch_row_poses.clear();
        self.scratch_row_poses.resize(obj_count, None);
        self.scratch_row_wpo.clear();
        self.scratch_row_wpo.resize(obj_count, None);
        self.scratch_ws_worlds.clear();
        self.scratch_pose_frame_info.clear();
        self.scratch_wpo_frame_info.clear();

        // 1. Ensure static BLASes, dynamic Morph/Cloth/CPU-VB BLASes, WPO entries, and skinned
        //    pose entries/BLASes exist for visible rows.
        let mut blas_builds_this_frame = 0usize;
        let mut forced_rebuilds_this_frame = 0usize;
        let mut skinned_poses_added_or_resized = false;
        let mut raw_tri_refresh_meshes: Vec<(u32, Option<u32>)> = Vec::new();
        let mut pending_raw_dyn_refits: Vec<PendingRawDynamicRefit> = Vec::new();
        let cull_cfg = self.cull_config;
        for row in 0..obj_count {
            let obj_flags = scene.obj_flags[row];
            if !obj_flags_participate_in_rt(obj_flags) || (scene.layer_masks[row] & cull_mask) == 0 {
                continue;
            }
            let is_far_field = (obj_flags & OBJ_FLAG_RAY_TRACING_FAR_FIELD) != 0;
            let in_near = !is_far_field && passes_tlas_cull(scene, row, &self.cull_config);
            let in_far = is_far_field && passes_far_field_tlas_cull(scene, row, &self.cull_config);
            if !in_near && !in_far {
                continue;
            }
            let mesh_id = scene.mesh_ids[row];
            let Some(mesh) = meshes.get(&mesh_id) else {
                continue;
            };
            let slice = resolve_row_blas_slice(scene, mesh, mesh_id, row);
            let ext_buf_id = meshes
                .external_vb
                .get(&mesh_id)
                .copied()
                .filter(|bid| {
                    buffers.get(bid).is_some_and(|b| {
                        b.usage().contains(wgpu::BufferUsages::BLAS_INPUT)
                            && b.usage().contains(wgpu::BufferUsages::STORAGE)
                    })
                });
            let ext_buf_ref = ext_buf_id.and_then(|bid| buffers.get(&bid));
            let ext_vb_gen = ext_buf_id
                .and_then(|bid| buffer_write_gen.get(&bid).copied())
                .unwrap_or(0);
            let src_vb = ext_buf_ref.unwrap_or(&mesh.vb);

            // Check whether this row qualifies for GPU compute skinning -> dynamic BLAS
            // (including Morph + Skinning when `ext_buf_ref` is bound on a skinned mesh).
            // FarField proxies stay on `blas_by_key` so they are never dropped from `far_field_tlas`.
            let skin_slot = scene.skin_slots[row];
            let skinned_layout = if !is_far_field
                && skin_available
                && skin_slot != 0
                && mesh.topology == 0
                && mesh.vertex_count >= 3
                && src_vb.usage().contains(wgpu::BufferUsages::STORAGE)
                && (mesh.index_count == 0
                    || mesh
                        .ib
                        .as_ref()
                        .is_some_and(|ib| ib.usage().contains(wgpu::BufferUsages::STORAGE)))
            {
                let vertex_layout_id = scene.meshes.get(mesh_id).ok().map(|m| m.vertex_layout_id);
                let raw_stride = if mesh.raw_vertex_stride > 0 {
                    mesh.raw_vertex_stride
                } else {
                    mesh.vertex_stride
                };
                // Morph outputs interleaved vertices (20 floats = 80B for skinned); ignore split
                // streams when reading `external_vb`.
                let streams = if ext_buf_ref.is_some() {
                    None
                } else {
                    meshes.vertex_streams.get(&mesh_id).map(|v| v.as_slice())
                };
                resolve_skin_source_layout(
                    streams,
                    vertex_layout_id,
                    raw_stride,
                    mesh.vertex_count,
                    src_vb.size(),
                )
            } else {
                None
            };

            if let Some(layout) = skinned_layout {
                if let Some((size_desc, _)) = skinned_blas_geometry_size(
                    mesh,
                    slice,
                    caps.max_blas_primitive_count,
                    slice.key.is_masked,
                ) {
                    let skin_local = scene.draw_params[row][6] > 0.5;
                    let world = scene.transforms[row];
                    let world_bits = canonical_mat4_bits(&world);
                    let world_slot = if skin_local {
                        0u32
                    } else if let Some(&(_, _, existing_slot)) = self
                        .scratch_ws_worlds
                        .iter()
                        .find(|&&(k, wb, _)| k == (mesh_id, skin_slot) && wb == world_bits)
                    {
                        existing_slot
                    } else {
                        let next_slot = self
                            .scratch_ws_worlds
                            .iter()
                            .filter(|&&(k, _, _)| k == (mesh_id, skin_slot))
                            .count() as u32;
                        self.scratch_ws_worlds
                            .push(((mesh_id, skin_slot), world_bits, next_slot));
                        next_slot
                    };

                    let pose_key = SkinnedPoseKey {
                        mesh_id,
                        skin_slot,
                        skin_local,
                        world_slot,
                    };
                    let mesh_tri_count = if mesh.index_count > 0 {
                        mesh.index_count / 3
                    } else {
                        mesh.vertex_count / 3
                    };
                    let vb_bytes =
                        (mesh.vertex_count as u64).saturating_mul(SKINNED_VB_STRIDE_BYTES).max(SKINNED_VB_STRIDE_BYTES);
                    let entry_total_bytes = vb_bytes.saturating_add(
                        (mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                    );

                    let mut admitted = true;
                    if let Some(existing) = self.skinned_poses.get_mut(&pose_key) {
                        if existing.vertex_count != mesh.vertex_count
                            || existing.mesh_tri_count != mesh_tri_count
                        {
                            let old_total = existing.skinned_vb_bytes.saturating_add(
                                (existing.mesh_tri_count as u64)
                                    * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                            );
                            let new_vb = crate::executor::create_traceable_buffer(
                                device,
                                &wgpu::BufferDescriptor {
                                    label: Some("kernel.rt-skin.skinned-vb"),
                                    size: vb_bytes,
                                    usage: wgpu::BufferUsages::STORAGE
                                        | wgpu::BufferUsages::BLAS_INPUT,
                                    mapped_at_creation: false,
                                },
                            );
                            let old_vb = std::mem::replace(&mut existing.skinned_vb, new_vb);
                            retire_accel_buffer(old_vb, &mut deferred_buffers);
                            self.total_skinned_bytes = self
                                .total_skinned_bytes
                                .saturating_sub(old_total)
                                .saturating_add(entry_total_bytes);
                            existing.skinned_vb_bytes = vb_bytes;
                            existing.vertex_count = mesh.vertex_count;
                            existing.mesh_tri_count = mesh_tri_count;
                            existing.mesh_version = 0;
                            existing.last_skin_generation = u64::MAX;
                            existing.last_ext_buf_id = None;
                            existing.last_ext_vb_gen = 0;
                            existing.submesh_blases.clear();
                            existing.cached_vtx_bg = None;
                            existing.cached_tri_bg = None;
                            skinned_poses_added_or_resized = true;
                        }
                        existing.last_seen_frame = self.frame_counter;
                    } else {
                        if !can_admit_skinned_pose(
                            self.skinned_poses.len() + self.wpo_entries.len(),
                            self.total_skinned_bytes,
                            entry_total_bytes,
                        ) {
                            self.prune_skinned_poses(
                                false,
                                entry_total_bytes,
                                &mut deferred_buffers,
                            );
                        }
                        if can_admit_skinned_pose(
                            self.skinned_poses.len() + self.wpo_entries.len(),
                            self.total_skinned_bytes,
                            entry_total_bytes,
                        ) {
                            let skinned_vb = crate::executor::create_traceable_buffer(
                                device,
                                &wgpu::BufferDescriptor {
                                    label: Some("kernel.rt-skin.skinned-vb"),
                                    size: vb_bytes,
                                    usage: wgpu::BufferUsages::STORAGE
                                        | wgpu::BufferUsages::BLAS_INPUT,
                                    mapped_at_creation: false,
                                },
                            );
                            self.skinned_poses.insert(
                                pose_key,
                                SkinnedPoseEntry {
                                    skinned_vb,
                                    skinned_vb_bytes: vb_bytes,
                                    vertex_count: mesh.vertex_count,
                                    mesh_tri_count,
                                    dyn_tri_offset: u32::MAX,
                                    mesh_version: 0,
                                    last_skin_generation: u64::MAX,
                                    last_ext_buf_id: None,
                                    last_ext_vb_gen: 0,
                                    last_world_bits: [0u32; 16],
                                    last_seen_frame: self.frame_counter,
                                    frames_since_last_update: 0,
                                    submesh_blases: HashMap::new(),
                                    cached_vtx_bg: None,
                                    cached_tri_bg: None,
                                },
                            );
                            self.total_skinned_bytes =
                                self.total_skinned_bytes.saturating_add(entry_total_bytes);
                            skinned_poses_added_or_resized = true;
                        } else {
                            admitted = false;
                        }
                    }

                    if admitted {
                        if let Some(entry) = self.skinned_poses.get_mut(&pose_key) {
                            let sub_key = (slice.key.submesh_index, slice.key.is_masked);
                            let needs_new_sub_blas = match entry.submesh_blases.get(&sub_key) {
                                Some(sub) => {
                                    sub.first_vertex != slice.first_vertex
                                        || sub.vertex_count != slice.vertex_count
                                        || sub.first_index != slice.first_index
                                        || sub.index_count != slice.index_count
                                        || sub.is_uint32_index != mesh.is_uint32_index
                                        || sub.is_masked != slice.key.is_masked
                                }
                                None => true,
                            };
                            if needs_new_sub_blas {
                                let blas = device.create_blas(
                                    &wgpu::CreateBlasDescriptor {
                                        label: Some("kernel.rt-skin.dynamic-blas"),
                                        flags: wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                                            | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                                        update_mode:
                                            wgpu::AccelerationStructureUpdateMode::PreferUpdate,
                                    },
                                    wgpu::BlasGeometrySizeDescriptors::Triangles {
                                        descriptors: vec![size_desc.clone()],
                                    },
                                );
                                entry.submesh_blases.insert(
                                    sub_key,
                                    SkinnedSubmeshBlas {
                                        blas,
                                        size_desc,
                                        first_vertex: slice.first_vertex,
                                        vertex_count: slice.vertex_count,
                                        first_index: slice.first_index,
                                        index_count: slice.index_count,
                                        submesh_tri_offset: slice.submesh_tri_offset,
                                        submesh_tri_count: slice.submesh_tri_count,
                                        is_uint32_index: mesh.is_uint32_index,
                                        is_masked: slice.key.is_masked,
                                        built: false,
                                        updates_since_build: 0,
                                    },
                                );
                            }
                            let (row_dist_sq, row_radius) =
                                row_camera_dist_sq_and_radius(scene, row, &cull_cfg);
                            self.scratch_pose_frame_info.entry(pose_key).or_insert((
                                layout,
                                world,
                                world_bits,
                                ext_buf_id,
                                ext_vb_gen,
                                row_dist_sq,
                                row_radius,
                            ));
                            self.scratch_row_poses[row] = Some(pose_key);
                            continue;
                        }
                    }
                }
            }

            // Custom Surface WPO (`deform_vertex`) dynamic local-space deformation -> BLAS refit.
            // FarField proxies stay on `blas_by_key` so they are never dropped from `far_field_tlas`.
            let row_mat_id = scene.material_ids[row];
            if let Some(&wpo_shader_id) = (!is_far_field)
                .then(|| wpo_shaders.get(&row_mat_id))
                .flatten()
            {
                let raw_stride = if mesh.raw_vertex_stride > 0 {
                    mesh.raw_vertex_stride
                } else {
                    mesh.vertex_stride
                };
                let streams = if ext_buf_ref.is_some() {
                    None
                } else {
                    meshes.vertex_streams.get(&mesh_id).map(|v| v.as_slice())
                };
                let wpo_layout = if mesh.topology == 0
                    && mesh.vertex_count >= 3
                    && src_vb.usage().contains(wgpu::BufferUsages::STORAGE)
                    && (mesh.index_count == 0
                        || mesh
                            .ib
                            .as_ref()
                            .is_some_and(|ib| ib.usage().contains(wgpu::BufferUsages::STORAGE)))
                {
                    resolve_raw_vertex_tri_layout(
                        streams,
                        if ext_buf_ref.is_some() { 0 } else { mesh.vertex_pos_offset },
                        mesh.vertex_stride,
                        raw_stride,
                        mesh.vertex_count,
                        src_vb.size(),
                    )
                } else {
                    None
                };
                if let (Some(wpo_layout), Some((size_desc, _))) = (
                    wpo_layout,
                    skinned_blas_geometry_size(
                        mesh,
                        slice,
                        caps.max_blas_primitive_count,
                        slice.key.is_masked,
                    ),
                ) {
                    let wpo_key = WpoDeformKey {
                        mesh_id,
                        material_id: row_mat_id,
                    };
                    let mesh_tri_count = if mesh.index_count > 0 {
                        mesh.index_count / 3
                    } else {
                        mesh.vertex_count / 3
                    };
                    let vb_bytes = (mesh.vertex_count as u64)
                        .saturating_mul(SKINNED_VB_STRIDE_BYTES)
                        .max(SKINNED_VB_STRIDE_BYTES);
                    let entry_total_bytes = vb_bytes.saturating_add(
                        (mesh_tri_count as u64) * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                    );
                    let mut admitted = true;
                    if let Some(existing) = self.wpo_entries.get_mut(&wpo_key) {
                        if existing.vertex_count != mesh.vertex_count
                            || existing.mesh_tri_count != mesh_tri_count
                        {
                            let old_total = existing.deformed_vb_bytes.saturating_add(
                                (existing.mesh_tri_count as u64)
                                    * (SCENE_RT_TRIANGLE_STRIDE_BYTES as u64),
                            );
                            let new_vb = crate::executor::create_traceable_buffer(
                                device,
                                &wgpu::BufferDescriptor {
                                    label: Some("kernel.rt-wpo.deformed-vb"),
                                    size: vb_bytes,
                                    usage: wgpu::BufferUsages::STORAGE
                                        | wgpu::BufferUsages::BLAS_INPUT,
                                    mapped_at_creation: false,
                                },
                            );
                            let old_vb = std::mem::replace(&mut existing.deformed_vb, new_vb);
                            retire_accel_buffer(old_vb, &mut deferred_buffers);
                            self.total_skinned_bytes = self
                                .total_skinned_bytes
                                .saturating_sub(old_total)
                                .saturating_add(entry_total_bytes);
                            existing.deformed_vb_bytes = vb_bytes;
                            existing.vertex_count = mesh.vertex_count;
                            existing.mesh_tri_count = mesh_tri_count;
                            existing.mesh_version = 0;
                            existing.last_mat_param_gen = 0;
                            existing.last_ext_buf_id = None;
                            existing.last_ext_vb_gen = 0;
                            existing.submesh_blases.clear();
                            existing.cached_wpo_bg = None;
                            existing.cached_tri_bg = None;
                            skinned_poses_added_or_resized = true;
                        }
                        existing.last_seen_frame = self.frame_counter;
                    } else {
                        if !can_admit_skinned_pose(
                            self.skinned_poses.len() + self.wpo_entries.len(),
                            self.total_skinned_bytes,
                            entry_total_bytes,
                        ) {
                            self.prune_skinned_poses(
                                false,
                                entry_total_bytes,
                                &mut deferred_buffers,
                            );
                        }
                        if can_admit_skinned_pose(
                            self.skinned_poses.len() + self.wpo_entries.len(),
                            self.total_skinned_bytes,
                            entry_total_bytes,
                        ) {
                            let deformed_vb = crate::executor::create_traceable_buffer(
                                device,
                                &wgpu::BufferDescriptor {
                                    label: Some("kernel.rt-wpo.deformed-vb"),
                                    size: vb_bytes,
                                    usage: wgpu::BufferUsages::STORAGE
                                        | wgpu::BufferUsages::BLAS_INPUT,
                                    mapped_at_creation: false,
                                },
                            );
                            self.wpo_entries.insert(
                                wpo_key,
                                WpoDeformEntry {
                                    deformed_vb,
                                    deformed_vb_bytes: vb_bytes,
                                    vertex_count: mesh.vertex_count,
                                    mesh_tri_count,
                                    dyn_tri_offset: u32::MAX,
                                    mesh_version: 0,
                                    last_mat_param_gen: 0,
                                    last_ext_buf_id: None,
                                    last_ext_vb_gen: 0,
                                    last_wpo_shader_id: 0,
                                    last_seen_frame: self.frame_counter,
                                    frames_since_last_update: 0,
                                    submesh_blases: HashMap::new(),
                                    cached_wpo_bg: None,
                                    cached_tri_bg: None,
                                },
                            );
                            self.total_skinned_bytes =
                                self.total_skinned_bytes.saturating_add(entry_total_bytes);
                            skinned_poses_added_or_resized = true;
                        } else {
                            admitted = false;
                        }
                    }

                    if admitted {
                        if let Some(entry) = self.wpo_entries.get_mut(&wpo_key) {
                            let sub_key = (slice.key.submesh_index, slice.key.is_masked);
                            let needs_new_sub_blas = match entry.submesh_blases.get(&sub_key) {
                                Some(sub) => {
                                    sub.first_vertex != slice.first_vertex
                                        || sub.vertex_count != slice.vertex_count
                                        || sub.first_index != slice.first_index
                                        || sub.index_count != slice.index_count
                                        || sub.is_uint32_index != mesh.is_uint32_index
                                        || sub.is_masked != slice.key.is_masked
                                }
                                None => true,
                            };
                            if needs_new_sub_blas {
                                let blas = device.create_blas(
                                    &wgpu::CreateBlasDescriptor {
                                        label: Some("kernel.rt-wpo.dynamic-blas"),
                                        flags: wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                                            | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                                        update_mode:
                                            wgpu::AccelerationStructureUpdateMode::PreferUpdate,
                                    },
                                    wgpu::BlasGeometrySizeDescriptors::Triangles {
                                        descriptors: vec![size_desc.clone()],
                                    },
                                );
                                entry.submesh_blases.insert(
                                    sub_key,
                                    SkinnedSubmeshBlas {
                                        blas,
                                        size_desc,
                                        first_vertex: slice.first_vertex,
                                        vertex_count: slice.vertex_count,
                                        first_index: slice.first_index,
                                        index_count: slice.index_count,
                                        submesh_tri_offset: slice.submesh_tri_offset,
                                        submesh_tri_count: slice.submesh_tri_count,
                                        is_uint32_index: mesh.is_uint32_index,
                                        is_masked: slice.key.is_masked,
                                        built: false,
                                        updates_since_build: 0,
                                    },
                                );
                            }
                            let (row_dist_sq, row_radius) =
                                row_camera_dist_sq_and_radius(scene, row, &cull_cfg);
                            self.scratch_wpo_frame_info.entry(wpo_key).or_insert((
                                wpo_layout,
                                wpo_shader_id,
                                ext_buf_id,
                                ext_vb_gen,
                                row_dist_sq,
                                row_radius,
                            ));
                            self.scratch_row_wpo[row] = Some(wpo_key);
                            continue;
                        }
                    }
                }
            }

            // Static or non-skinned dynamic (Morph/Cloth `external_vb` / Dynamic CPU VB) path.
            let blas_key = slice.key;
            let is_masked = blas_key.is_masked;
            let active_stride = if ext_buf_ref.is_some() && mesh.raw_vertex_stride >= 12 {
                mesh.raw_vertex_stride
            } else {
                mesh.vertex_stride
            };
            let is_dynamic_mesh = mesh.is_dynamic_geometry || ext_buf_id.is_some();
            let needs_create_or_rebuild = match self.blas_by_key.get(&blas_key) {
                Some(entry) => {
                    entry.mesh_version != mesh.version
                        || entry.ext_buf_id != ext_buf_id
                        || (ext_buf_id.is_some() && entry.ext_vb_gen != ext_vb_gen)
                        || entry.first_vertex != slice.first_vertex
                        || entry.vertex_count != slice.vertex_count
                        || entry.first_index != slice.first_index
                        || entry.index_count != slice.index_count
                        || entry.vertex_stride != active_stride
                        || entry.is_uint32_index != mesh.is_uint32_index
                        || entry.is_masked != is_masked
                        || !entry.built
                }
                None => true,
            };
            if !needs_create_or_rebuild {
                if let Some(entry) = self.blas_by_key.get_mut(&blas_key) {
                    entry.frames_since_last_update = 0;
                }
                continue;
            }
            let Some((size_desc, _)) = mesh_blas_geometry_size(
                mesh,
                ext_buf_ref,
                slice,
                caps.max_blas_primitive_count,
                is_masked,
            ) else {
                if let Some(removed) = self.blas_by_key.remove(&blas_key) {
                    if matches!(removed.compaction, CompactionState::Compacted) {
                        self.compacted_blas_count = self.compacted_blas_count.saturating_sub(1);
                    }
                    self.blas_generation = self.blas_generation.wrapping_add(1);
                    self.static_tri_table_generation =
                        self.static_tri_table_generation.wrapping_add(1);
                }
                continue;
            };
            let periodic_rebuild = blas_builds_this_frame < self.max_blas_builds_per_frame
                && self.blas_by_key.get(&blas_key).is_some_and(|e| {
                    e.is_dynamic
                        && e.built
                        && e.updates_since_build >= MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD
                        && forced_rebuilds_this_frame < MAX_FORCED_FULL_REBUILDS_PER_FRAME
                });
            let had_existing_blas = self.blas_by_key.contains_key(&blas_key);
            let needs_new_blas_object = match self.blas_by_key.get(&blas_key) {
                Some(entry) => {
                    entry.first_vertex != slice.first_vertex
                        || entry.vertex_count != slice.vertex_count
                        || entry.first_index != slice.first_index
                        || entry.index_count != slice.index_count
                        || entry.is_uint32_index != mesh.is_uint32_index
                        || entry.vertex_stride != active_stride
                        || entry.is_masked != is_masked
                        || (is_dynamic_mesh && !entry.is_dynamic)
                        || periodic_rebuild
                }
                None => true,
            };
            // Only gate brand-new / initial BLAS builds on `max_blas_builds_per_frame`;
            // already-built dynamic raw-VB / external_vb BLAS refits are budgeted separately
            // by `max_dynamic_blas_updates_per_frame`.
            let is_raw_dyn_refit = !needs_new_blas_object
                && self
                    .blas_by_key
                    .get(&blas_key)
                    .is_some_and(|e| e.is_dynamic && e.built);
            if !is_raw_dyn_refit && blas_builds_this_frame >= self.max_blas_builds_per_frame {
                continue;
            }
            if needs_new_blas_object {
                if periodic_rebuild {
                    forced_rebuilds_this_frame += 1;
                    self.skinned_stats.total_periodic_rebuilds =
                        self.skinned_stats.total_periodic_rebuilds.saturating_add(1);
                }
                if let Some(prev) = self.blas_by_key.get(&blas_key) {
                    if matches!(prev.compaction, CompactionState::Compacted) {
                        self.compacted_blas_count = self.compacted_blas_count.saturating_sub(1);
                    }
                }
                let (blas_flags, update_mode) = if is_dynamic_mesh {
                    (
                        wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                            | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                        wgpu::AccelerationStructureUpdateMode::PreferUpdate,
                    )
                } else if allow_blas_compaction {
                    (
                        wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
                            | wgpu::AccelerationStructureFlags::ALLOW_COMPACTION,
                        wgpu::AccelerationStructureUpdateMode::Build,
                    )
                } else {
                    (
                        wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
                        wgpu::AccelerationStructureUpdateMode::Build,
                    )
                };
                let blas = device.create_blas(
                    &wgpu::CreateBlasDescriptor {
                        label: Some("kernel.scene-accel.blas"),
                        flags: blas_flags,
                        update_mode,
                    },
                    wgpu::BlasGeometrySizeDescriptors::Triangles {
                        descriptors: vec![size_desc.clone()],
                    },
                );
                self.blas_by_key.insert(
                    blas_key,
                    CachedBlas {
                        blas,
                        #[cfg(feature = "rhi-debug")]
                        uncompacted_blas: None,
                        size_desc,
                        mesh_version: mesh.version,
                        ext_buf_id,
                        ext_vb_gen,
                        vertex_stride: active_stride,
                        first_vertex: slice.first_vertex,
                        vertex_count: slice.vertex_count,
                        first_index: slice.first_index,
                        index_count: slice.index_count,
                        submesh_tri_offset: slice.submesh_tri_offset,
                        submesh_tri_count: slice.submesh_tri_count,
                        is_uint32_index: mesh.is_uint32_index,
                        is_masked,
                        is_dynamic: is_dynamic_mesh,
                        built: false,
                        updates_since_build: 0,
                        frames_since_last_update: 0,
                        compaction: if is_dynamic_mesh || !allow_blas_compaction {
                            CompactionState::NotEligible
                        } else {
                            CompactionState::Idle
                        },
                    },
                );
            } else if let Some(entry) = self.blas_by_key.get_mut(&blas_key) {
                if entry.is_dynamic && entry.built {
                    // Defer dynamic raw-VB / external_vb BLAS refits into the unified UE 5.9.0
                    // `MaxUpdatePrimitivesPerFrame` priority budget evaluated across all dynamic BLASes.
                    if !pending_raw_dyn_refits.iter().any(|r| r.blas_key == blas_key) {
                        let (dist_sq, radius) =
                            row_camera_dist_sq_and_radius(scene, row, &cull_cfg);
                        let prim_count = entry.submesh_tri_count.max(1);
                        pending_raw_dyn_refits.push(PendingRawDynamicRefit {
                            blas_key,
                            mesh_id,
                            mesh_version: mesh.version,
                            ext_buf_id,
                            ext_vb_gen,
                            size_desc,
                            dist_sq,
                            radius,
                            prim_count,
                        });
                    }
                    continue;
                } else {
                    entry.size_desc = size_desc;
                    entry.mesh_version = mesh.version;
                    entry.ext_buf_id = ext_buf_id;
                    entry.ext_vb_gen = ext_vb_gen;
                    entry.built = false;
                    entry.frames_since_last_update = 0;
                }
            }
            if !self.pending_blas_keys.contains(&blas_key) {
                self.pending_blas_keys.push(blas_key);
                blas_builds_this_frame += 1;
                if is_dynamic_mesh {
                    self.skinned_stats.total_dynamic_blas_builds =
                        self.skinned_stats.total_dynamic_blas_builds.saturating_add(1);
                    if !raw_tri_refresh_meshes.iter().any(|&(m, _)| m == mesh_id) {
                        raw_tri_refresh_meshes.push((mesh_id, ext_buf_id));
                    }
                }
                self.blas_generation = self.blas_generation.wrapping_add(1);
                // Only rebuild the entire static triangle table when a brand-new mesh BLAS is
                // inserted or recreated from a non-dynamic state; in-place dynamic VB / Morph
                // updates refresh their existing triangle slice directly on GPU.
                if !had_existing_blas || !is_dynamic_mesh {
                    self.static_tri_table_generation =
                        self.static_tri_table_generation.wrapping_add(1);
                }
            }
        }

        if skinned_poses_added_or_resized {
            self.static_tri_table_generation = self.static_tri_table_generation.wrapping_add(1);
        }

        // Prune expired skinned poses before laying out triangle_buffer dynamic tail.
        self.prune_skinned_poses(true, 0, &mut deferred_buffers);

        // 2. Sync packed GPU triangle attribute buffer (static prefix + dynamic skinned tail).
        let (tri_buf_reallocated, static_rebuilt, dyn_offsets_changed) =
            self.sync_triangle_buffer(device, queue, meshes, &mut deferred_buffers)?;
        if tri_buf_reallocated {
            bindings_reallocated = true;
        }

        // 2b. Unified UE 5.9.0 `MaxUpdatePrimitivesPerFrame` priority throttling across all
        //     dynamic BLAS categories (raw-VB / Morph / Cloth, skinned poses, and Custom WPO).
        let mut any_skinned_blas_dirty = false;
        let mut active_pose_keys: Vec<SkinnedPoseKey> =
            self.scratch_pose_frame_info.keys().copied().collect();
        active_pose_keys.sort_unstable();
        let mut active_wpo_keys: Vec<WpoDeformKey> =
            self.scratch_wpo_frame_info.keys().copied().collect();
        active_wpo_keys.sort_unstable();

        let dyn_budget = self.cull_config.max_dynamic_blas_updates_per_frame;
        let mut dyn_targets: Vec<DynBlasTarget> = Vec::new();
        let mut dyn_candidates: Vec<DynamicBlasCandidate> = Vec::new();

        for (idx, raw_refit) in pending_raw_dyn_refits.iter().enumerate() {
            let frames = self
                .blas_by_key
                .get(&raw_refit.blas_key)
                .map_or(0, |e| e.frames_since_last_update);
            dyn_targets.push(DynBlasTarget::Raw(idx));
            dyn_candidates.push(DynamicBlasCandidate {
                world_dist_sq: raw_refit.dist_sq,
                approx_radius: raw_refit.radius,
                frames_since_last_update: frames,
                primitive_count: raw_refit.prim_count,
                must_build: false,
            });
        }

        let mut pose_dirty_flags: HashMap<SkinnedPoseKey, (bool, bool, bool)> =
            HashMap::with_capacity(active_pose_keys.len());
        for &pose_key in &active_pose_keys {
            let Some(&(_, _, world_bits, ext_buf_id, ext_vb_gen, dist_sq, radius)) =
                self.scratch_pose_frame_info.get(&pose_key)
            else {
                continue;
            };
            let Some(mesh) = meshes.get(&pose_key.mesh_id) else {
                continue;
            };
            let Some(entry) = self.skinned_poses.get_mut(&pose_key) else {
                continue;
            };
            let base_joint = pose_key.skin_slot.saturating_sub(1);
            let next_base = next_skin_base(&self.scratch_skin_bases, base_joint);
            let skin_changed = if entry.last_skin_generation == u64::MAX {
                true
            } else if entry.last_skin_generation == skin_joints_gen {
                false
            } else if skin_joints_gen == entry.last_skin_generation.wrapping_add(1)
                && !last_dirty_skin_ranges.is_empty()
            {
                dirty_ranges_overlap_skin(base_joint, next_base, last_dirty_skin_ranges)
            } else {
                true
            };
            let world_changed = !pose_key.skin_local && entry.last_world_bits != world_bits;
            let mesh_changed = entry.mesh_version != mesh.version;
            let ext_changed = entry.last_ext_buf_id != ext_buf_id
                || (ext_buf_id.is_some() && entry.last_ext_vb_gen != ext_vb_gen);
            let any_unbuilt_submesh = entry.submesh_blases.values().any(|s| !s.built);
            let needs_skin_vertices = mesh_changed || skin_changed || world_changed || ext_changed;
            let needs_blas_build = needs_skin_vertices || any_unbuilt_submesh;
            pose_dirty_flags.insert(
                pose_key,
                (needs_skin_vertices, any_unbuilt_submesh, needs_blas_build),
            );
            if needs_blas_build {
                dyn_targets.push(DynBlasTarget::Skinned(pose_key));
                dyn_candidates.push(DynamicBlasCandidate {
                    world_dist_sq: dist_sq,
                    approx_radius: radius,
                    frames_since_last_update: entry.frames_since_last_update,
                    primitive_count: entry.mesh_tri_count.max(1),
                    must_build: any_unbuilt_submesh,
                });
            } else {
                entry.frames_since_last_update = 0;
            }
        }

        let mut wpo_dirty_flags: HashMap<WpoDeformKey, (bool, bool, bool)> =
            HashMap::with_capacity(active_wpo_keys.len());
        for &wpo_key in &active_wpo_keys {
            let Some(&(_, wpo_shader_id, ext_buf_id, ext_vb_gen, dist_sq, radius)) =
                self.scratch_wpo_frame_info.get(&wpo_key)
            else {
                continue;
            };
            let Some(mesh) = meshes.get(&wpo_key.mesh_id) else {
                continue;
            };
            let Some(mat) = materials.get(&wpo_key.material_id) else {
                continue;
            };
            let Some(entry) = self.wpo_entries.get_mut(&wpo_key) else {
                continue;
            };
            let mesh_changed = entry.mesh_version != mesh.version;
            let mat_changed = entry.last_mat_param_gen != mat.param_generation;
            let ext_changed = entry.last_ext_buf_id != ext_buf_id
                || (ext_buf_id.is_some() && entry.last_ext_vb_gen != ext_vb_gen);
            let shader_changed = entry.last_wpo_shader_id != wpo_shader_id;
            let any_unbuilt_submesh = entry.submesh_blases.values().any(|s| !s.built);
            let needs_wpo_vertices = mesh_changed || mat_changed || ext_changed || shader_changed;
            let needs_blas_build = needs_wpo_vertices || any_unbuilt_submesh;
            wpo_dirty_flags.insert(
                wpo_key,
                (needs_wpo_vertices, any_unbuilt_submesh, needs_blas_build),
            );
            if needs_blas_build {
                dyn_targets.push(DynBlasTarget::Wpo(wpo_key));
                dyn_candidates.push(DynamicBlasCandidate {
                    world_dist_sq: dist_sq,
                    approx_radius: radius,
                    frames_since_last_update: entry.frames_since_last_update,
                    primitive_count: entry.mesh_tri_count.max(1),
                    must_build: any_unbuilt_submesh,
                });
            } else {
                entry.frames_since_last_update = 0;
            }
        }

        let admitted = select_dynamic_blas_updates(
            &dyn_candidates,
            dyn_budget,
            self.cull_config.max_distance,
        );
        let mut admitted_poses: std::collections::HashSet<SkinnedPoseKey> =
            std::collections::HashSet::new();
        let mut admitted_wpos: std::collections::HashSet<WpoDeformKey> =
            std::collections::HashSet::new();
        for (idx, target) in dyn_targets.into_iter().enumerate() {
            let allow = admitted.get(idx).copied().unwrap_or(true);
            let prims = u64::from(dyn_candidates[idx].primitive_count);
            match target {
                DynBlasTarget::Raw(raw_idx) => {
                    let raw = &pending_raw_dyn_refits[raw_idx];
                    if allow {
                        if let Some(entry) = self.blas_by_key.get_mut(&raw.blas_key) {
                            entry.size_desc = raw.size_desc.clone();
                            entry.mesh_version = raw.mesh_version;
                            entry.ext_buf_id = raw.ext_buf_id;
                            entry.ext_vb_gen = raw.ext_vb_gen;
                            entry.frames_since_last_update = 0;
                            entry.updates_since_build = entry.updates_since_build.saturating_add(1);
                            self.skinned_stats.total_blas_refits =
                                self.skinned_stats.total_blas_refits.saturating_add(1);
                        }
                        if !self.pending_blas_keys.contains(&raw.blas_key) {
                            self.pending_blas_keys.push(raw.blas_key);
                            self.skinned_stats.total_dynamic_blas_builds =
                                self.skinned_stats.total_dynamic_blas_builds.saturating_add(1);
                            if !raw_tri_refresh_meshes.iter().any(|&(m, _)| m == raw.mesh_id) {
                                raw_tri_refresh_meshes.push((raw.mesh_id, raw.ext_buf_id));
                            }
                            self.blas_generation = self.blas_generation.wrapping_add(1);
                        }
                    } else {
                        if let Some(entry) = self.blas_by_key.get_mut(&raw.blas_key) {
                            entry.frames_since_last_update =
                                entry.frames_since_last_update.saturating_add(1);
                        }
                        self.skinned_stats.total_dynamic_blas_skipped =
                            self.skinned_stats.total_dynamic_blas_skipped.saturating_add(1);
                        self.skinned_stats.total_dynamic_primitives_skipped = self
                            .skinned_stats
                            .total_dynamic_primitives_skipped
                            .saturating_add(prims);
                    }
                }
                DynBlasTarget::Skinned(pose_key) => {
                    if allow {
                        admitted_poses.insert(pose_key);
                    } else {
                        if let Some(entry) = self.skinned_poses.get_mut(&pose_key) {
                            entry.frames_since_last_update =
                                entry.frames_since_last_update.saturating_add(1);
                        }
                        self.skinned_stats.total_dynamic_blas_skipped =
                            self.skinned_stats.total_dynamic_blas_skipped.saturating_add(1);
                        self.skinned_stats.total_dynamic_primitives_skipped = self
                            .skinned_stats
                            .total_dynamic_primitives_skipped
                            .saturating_add(prims);
                    }
                }
                DynBlasTarget::Wpo(wpo_key) => {
                    if allow {
                        admitted_wpos.insert(wpo_key);
                    } else {
                        if let Some(entry) = self.wpo_entries.get_mut(&wpo_key) {
                            entry.frames_since_last_update =
                                entry.frames_since_last_update.saturating_add(1);
                        }
                        self.skinned_stats.total_dynamic_blas_skipped =
                            self.skinned_stats.total_dynamic_blas_skipped.saturating_add(1);
                        self.skinned_stats.total_dynamic_primitives_skipped = self
                            .skinned_stats
                            .total_dynamic_primitives_skipped
                            .saturating_add(prims);
                    }
                }
            }
        }

        // Schedule Pass 1 (vertex skinning), Pass 2 (triangle attributes), and dynamic BLAS
        // builds/refits ONLY for admitted dirty entries (idle & throttled characters pay 0 GPU work).
        for pose_key in active_pose_keys {
            let Some(&(layout, world, world_bits, ext_buf_id, ext_vb_gen, _, _)) =
                self.scratch_pose_frame_info.get(&pose_key)
            else {
                continue;
            };
            let Some(mesh) = meshes.get(&pose_key.mesh_id) else {
                continue;
            };
            let Some(entry) = self.skinned_poses.get_mut(&pose_key) else {
                continue;
            };
            let base_joint = pose_key.skin_slot.saturating_sub(1);
            let (raw_needs_skin_vertices, any_unbuilt_submesh, raw_needs_blas) = pose_dirty_flags
                .get(&pose_key)
                .copied()
                .unwrap_or((false, false, false));
            let blas_admitted = !raw_needs_blas || admitted_poses.contains(&pose_key);
            let needs_skin_vertices = raw_needs_skin_vertices && blas_admitted;
            let needs_blas_build = raw_needs_blas && blas_admitted;
            let needs_skin_tris =
                needs_skin_vertices || tri_buf_reallocated || dyn_offsets_changed || any_unbuilt_submesh;

            if needs_blas_build {
                entry.frames_since_last_update = 0;
            }
            if !raw_needs_skin_vertices && entry.last_skin_generation != skin_joints_gen {
                entry.last_skin_generation = skin_joints_gen;
            }

            if needs_skin_vertices || needs_skin_tris {
                let pipes = self
                    .rt_skinning
                    .get_or_insert_with(|| RtSkinningPipelines::new(device));

                if needs_skin_vertices {
                    let src_vb_size = ext_buf_id
                        .and_then(|bid| buffers.get(&bid))
                        .map_or(mesh.vb.size(), |b| b.size());
                    let vb_word_count = ((src_vb_size / 4) as u32).max(1);
                    let slot_idx = pipes.push_vertex_param_slot(
                        mesh.vertex_count,
                        base_joint,
                        layout,
                        pose_key.skin_local,
                        vb_word_count,
                        &world,
                    );
                    self.pending_skin_vertex_dispatches.push(PendingSkinVertexDispatch {
                        pose_key,
                        param_slot_index: slot_idx,
                        workgroups: mesh.vertex_count.div_ceil(64).max(1),
                        ext_buf_id,
                        ext_vb_gen,
                    });
                    entry.mesh_version = mesh.version;
                    entry.last_skin_generation = skin_joints_gen;
                    entry.last_ext_buf_id = ext_buf_id;
                    entry.last_ext_vb_gen = ext_vb_gen;
                    entry.last_world_bits = world_bits;
                    self.skinned_stats.total_vertex_dispatches =
                        self.skinned_stats.total_vertex_dispatches.saturating_add(1);
                }

                if needs_skin_tris && entry.mesh_tri_count > 0 {
                    let static_range = self.triangle_range_by_mesh.get(&pose_key.mesh_id).copied();
                    let (static_tri_base, has_static_uvs) = match static_range {
                        Some((base, cnt)) if cnt >= entry.mesh_tri_count => (base, true),
                        _ => (0, false),
                    };
                    let is_indexed = mesh.index_count > 0 && mesh.ib.is_some();
                    let any_nonzero_base_vertex =
                        entry.submesh_blases.values().any(|s| s.first_vertex > 0);
                    if any_nonzero_base_vertex {
                        let mut sub_keys: Vec<(u32, bool)> =
                            entry.submesh_blases.keys().copied().collect();
                        sub_keys.sort_unstable();
                        for sub_k in sub_keys {
                            let Some(sub) = entry.submesh_blases.get(&sub_k) else {
                                continue;
                            };
                            if sub.submesh_tri_count == 0 {
                                continue;
                            }
                            let slot_idx = pipes.push_tri_param_slot(
                                sub.submesh_tri_count,
                                if is_indexed {
                                    sub.first_index
                                } else {
                                    sub.first_vertex
                                },
                                static_tri_base.saturating_add(sub.submesh_tri_offset),
                                entry.dyn_tri_offset.saturating_add(sub.submesh_tri_offset),
                                mesh.vertex_count,
                                if is_indexed { sub.first_vertex } else { 0 },
                                is_indexed,
                                mesh.is_uint32_index,
                                has_static_uvs,
                                None,
                            );
                            self.pending_skin_tri_dispatches.push(PendingSkinTriDispatch {
                                pose_key,
                                param_slot_index: slot_idx,
                                workgroups: sub.submesh_tri_count.div_ceil(64).max(1),
                            });
                            self.skinned_stats.total_triangle_dispatches =
                                self.skinned_stats.total_triangle_dispatches.saturating_add(1);
                        }
                    } else {
                        let slot_idx = pipes.push_tri_param_slot(
                            entry.mesh_tri_count,
                            0,
                            static_tri_base,
                            entry.dyn_tri_offset,
                            mesh.vertex_count,
                            0,
                            is_indexed,
                            mesh.is_uint32_index,
                            has_static_uvs,
                            None,
                        );
                        self.pending_skin_tri_dispatches.push(PendingSkinTriDispatch {
                            pose_key,
                            param_slot_index: slot_idx,
                            workgroups: entry.mesh_tri_count.div_ceil(64).max(1),
                        });
                        self.skinned_stats.total_triangle_dispatches =
                            self.skinned_stats.total_triangle_dispatches.saturating_add(1);
                    }
                }
            }

            if needs_blas_build {
                let mut sub_keys: Vec<(u32, bool)> = entry.submesh_blases.keys().copied().collect();
                sub_keys.sort_unstable();
                for (submesh_index, is_masked) in sub_keys {
                    if let Some(sub) = entry.submesh_blases.get_mut(&(submesh_index, is_masked)) {
                        if needs_skin_vertices || !sub.built {
                            if sub.built {
                                if sub.updates_since_build >= MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD
                                    && forced_rebuilds_this_frame < MAX_FORCED_FULL_REBUILDS_PER_FRAME
                                {
                                    sub.blas = device.create_blas(
                                        &wgpu::CreateBlasDescriptor {
                                            label: Some("kernel.rt-skin.dynamic-blas"),
                                            flags: wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                                                | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                                            update_mode:
                                                wgpu::AccelerationStructureUpdateMode::PreferUpdate,
                                        },
                                        wgpu::BlasGeometrySizeDescriptors::Triangles {
                                            descriptors: vec![sub.size_desc.clone()],
                                        },
                                    );
                                    sub.built = false;
                                    sub.updates_since_build = 0;
                                    forced_rebuilds_this_frame += 1;
                                    self.blas_generation = self.blas_generation.wrapping_add(1);
                                    self.skinned_stats.total_periodic_rebuilds =
                                        self.skinned_stats.total_periodic_rebuilds.saturating_add(1);
                                } else {
                                    sub.updates_since_build =
                                        sub.updates_since_build.saturating_add(1);
                                    self.skinned_stats.total_blas_refits =
                                        self.skinned_stats.total_blas_refits.saturating_add(1);
                                }
                            }
                            self.pending_skinned_blas_keys.push(SkinnedBlasSubKey {
                                pose_key,
                                submesh_index,
                                is_masked,
                            });
                            any_skinned_blas_dirty = true;
                            self.skinned_stats.total_dynamic_blas_builds =
                                self.skinned_stats.total_dynamic_blas_builds.saturating_add(1);
                        }
                    }
                }
            }
        }

        // 2c. Schedule Custom Surface WPO (`deform_vertex`) dispatches + dynamic BLAS builds/refits.
        for wpo_key in active_wpo_keys {
            let Some(&(wpo_layout, wpo_shader_id, ext_buf_id, ext_vb_gen, _, _)) =
                self.scratch_wpo_frame_info.get(&wpo_key)
            else {
                continue;
            };
            let Some(mesh) = meshes.get(&wpo_key.mesh_id) else {
                continue;
            };
            let Some(mat) = materials.get(&wpo_key.material_id) else {
                continue;
            };
            let Some(entry) = self.wpo_entries.get_mut(&wpo_key) else {
                continue;
            };
            let (raw_needs_wpo_vertices, any_unbuilt_submesh, raw_needs_blas) = wpo_dirty_flags
                .get(&wpo_key)
                .copied()
                .unwrap_or((false, false, false));
            let blas_admitted = !raw_needs_blas || admitted_wpos.contains(&wpo_key);
            let needs_wpo_vertices = raw_needs_wpo_vertices && blas_admitted;
            let needs_blas_build = raw_needs_blas && blas_admitted;
            let needs_wpo_tris =
                needs_wpo_vertices || tri_buf_reallocated || dyn_offsets_changed || any_unbuilt_submesh;
            if needs_blas_build {
                entry.frames_since_last_update = 0;
            }

            if needs_wpo_vertices || needs_wpo_tris {
                let pipes = self
                    .rt_skinning
                    .get_or_insert_with(|| RtSkinningPipelines::new(device));

                if needs_wpo_vertices {
                    let src_vb_size = ext_buf_id
                        .and_then(|bid| buffers.get(&bid))
                        .map_or(mesh.vb.size(), |b| b.size());
                    let vb_word_count = ((src_vb_size / 4) as u32).max(1);
                    let slot_idx =
                        pipes.push_wpo_param_slot(mesh.vertex_count, wpo_layout, vb_word_count);
                    self.pending_wpo_vertex_dispatches.push(PendingWpoVertexDispatch {
                        wpo_key,
                        shader_id: wpo_shader_id,
                        param_slot_index: slot_idx,
                        workgroups: mesh.vertex_count.div_ceil(64).max(1),
                        ext_buf_id,
                        ext_vb_gen,
                    });
                    entry.mesh_version = mesh.version;
                    entry.last_mat_param_gen = mat.param_generation;
                    entry.last_ext_buf_id = ext_buf_id;
                    entry.last_ext_vb_gen = ext_vb_gen;
                    entry.last_wpo_shader_id = wpo_shader_id;
                    self.skinned_stats.total_wpo_dispatches =
                        self.skinned_stats.total_wpo_dispatches.saturating_add(1);
                }

                if needs_wpo_tris && entry.mesh_tri_count > 0 {
                    let static_range = self.triangle_range_by_mesh.get(&wpo_key.mesh_id).copied();
                    let (static_tri_base, has_static_uvs) = match static_range {
                        Some((base, cnt)) if cnt >= entry.mesh_tri_count => (base, true),
                        _ => (0, false),
                    };
                    let is_indexed = mesh.index_count > 0 && mesh.ib.is_some();
                    let any_nonzero_base_vertex =
                        entry.submesh_blases.values().any(|s| s.first_vertex > 0);
                    if any_nonzero_base_vertex {
                        let mut sub_keys: Vec<(u32, bool)> =
                            entry.submesh_blases.keys().copied().collect();
                        sub_keys.sort_unstable();
                        for sub_k in sub_keys {
                            let Some(sub) = entry.submesh_blases.get(&sub_k) else {
                                continue;
                            };
                            if sub.submesh_tri_count == 0 {
                                continue;
                            }
                            let slot_idx = pipes.push_tri_param_slot(
                                sub.submesh_tri_count,
                                if is_indexed {
                                    sub.first_index
                                } else {
                                    sub.first_vertex
                                },
                                static_tri_base.saturating_add(sub.submesh_tri_offset),
                                entry.dyn_tri_offset.saturating_add(sub.submesh_tri_offset),
                                mesh.vertex_count,
                                if is_indexed { sub.first_vertex } else { 0 },
                                is_indexed,
                                mesh.is_uint32_index,
                                has_static_uvs,
                                None,
                            );
                            self.pending_wpo_tri_dispatches.push(PendingWpoTriDispatch {
                                wpo_key,
                                param_slot_index: slot_idx,
                                workgroups: sub.submesh_tri_count.div_ceil(64).max(1),
                            });
                            self.skinned_stats.total_triangle_dispatches =
                                self.skinned_stats.total_triangle_dispatches.saturating_add(1);
                        }
                    } else {
                        let slot_idx = pipes.push_tri_param_slot(
                            entry.mesh_tri_count,
                            0,
                            static_tri_base,
                            entry.dyn_tri_offset,
                            mesh.vertex_count,
                            0,
                            is_indexed,
                            mesh.is_uint32_index,
                            has_static_uvs,
                            None,
                        );
                        self.pending_wpo_tri_dispatches.push(PendingWpoTriDispatch {
                            wpo_key,
                            param_slot_index: slot_idx,
                            workgroups: entry.mesh_tri_count.div_ceil(64).max(1),
                        });
                        self.skinned_stats.total_triangle_dispatches =
                            self.skinned_stats.total_triangle_dispatches.saturating_add(1);
                    }
                }
            }

            if needs_blas_build {
                let mut sub_keys: Vec<(u32, bool)> = entry.submesh_blases.keys().copied().collect();
                sub_keys.sort_unstable();
                for (submesh_index, is_masked) in sub_keys {
                    if let Some(sub) = entry.submesh_blases.get_mut(&(submesh_index, is_masked)) {
                        if needs_wpo_vertices || !sub.built {
                            if sub.built {
                                if sub.updates_since_build >= MAX_BLAS_UPDATES_BEFORE_FULL_REBUILD
                                    && forced_rebuilds_this_frame < MAX_FORCED_FULL_REBUILDS_PER_FRAME
                                {
                                    sub.blas = device.create_blas(
                                        &wgpu::CreateBlasDescriptor {
                                            label: Some("kernel.rt-wpo.dynamic-blas"),
                                            flags: wgpu::AccelerationStructureFlags::ALLOW_UPDATE
                                                | wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                                            update_mode:
                                                wgpu::AccelerationStructureUpdateMode::PreferUpdate,
                                        },
                                        wgpu::BlasGeometrySizeDescriptors::Triangles {
                                            descriptors: vec![sub.size_desc.clone()],
                                        },
                                    );
                                    sub.built = false;
                                    sub.updates_since_build = 0;
                                    forced_rebuilds_this_frame += 1;
                                    self.blas_generation = self.blas_generation.wrapping_add(1);
                                    self.skinned_stats.total_periodic_rebuilds =
                                        self.skinned_stats.total_periodic_rebuilds.saturating_add(1);
                                } else {
                                    sub.updates_since_build =
                                        sub.updates_since_build.saturating_add(1);
                                    self.skinned_stats.total_blas_refits =
                                        self.skinned_stats.total_blas_refits.saturating_add(1);
                                }
                            }
                            self.pending_wpo_blas_keys.push(WpoBlasSubKey {
                                wpo_key,
                                submesh_index,
                                is_masked,
                            });
                            any_skinned_blas_dirty = true;
                            self.skinned_stats.total_dynamic_blas_builds =
                                self.skinned_stats.total_dynamic_blas_builds.saturating_add(1);
                        }
                    }
                }
            }
        }

        // 2d. Schedule in-place GPU triangle attribute refreshes (`cs_rt_skin_triangles` raw-VB
        //     mode) for Morph/Cloth `external_vb` and dynamic CPU VB (`update_mesh_vertices`).
        //     Whenever `triangle_buffer` reallocated or its static prefix was re-uploaded, also
        //     re-enqueue every active dynamic raw-VB / external-VB mesh so deformed GPU normals
        //     overwrite the bind-pose CPU static prefix.
        if tri_buf_reallocated || static_rebuilt {
            let mut active_dyn_meshes: Vec<(u32, Option<u32>)> = self
                .blas_by_key
                .iter()
                .filter(|(_, entry)| entry.is_dynamic)
                .map(|(key, entry)| {
                    (
                        key.mesh_id,
                        entry.ext_buf_id.filter(|bid| buffers.contains_key(bid)),
                    )
                })
                .collect();
            active_dyn_meshes.sort_unstable();
            active_dyn_meshes.dedup_by_key(|(m, _)| *m);
            for (m_id, ext_id) in active_dyn_meshes {
                if !raw_tri_refresh_meshes.iter().any(|&(m, _)| m == m_id) {
                    raw_tri_refresh_meshes.push((m_id, ext_id));
                }
            }
        }
        for (mesh_id, ext_buf_id) in raw_tri_refresh_meshes {
            let Some(mesh) = meshes.get(&mesh_id) else {
                continue;
            };
            let Some(&(tri_base, tri_count)) = self.triangle_range_by_mesh.get(&mesh_id) else {
                continue;
            };
            if tri_count == 0 || mesh.topology != 0 || mesh.vertex_count < 3 {
                continue;
            }
            let src_vb = ext_buf_id
                .and_then(|bid| buffers.get(&bid))
                .unwrap_or(&mesh.vb);
            if !src_vb.usage().contains(wgpu::BufferUsages::STORAGE)
                || (mesh.index_count > 0
                    && !mesh
                        .ib
                        .as_ref()
                        .is_some_and(|ib| ib.usage().contains(wgpu::BufferUsages::STORAGE)))
            {
                continue;
            }
            let raw_stride = if mesh.raw_vertex_stride > 0 {
                mesh.raw_vertex_stride
            } else {
                mesh.vertex_stride
            };
            let streams = if ext_buf_id.is_some() {
                None
            } else {
                meshes.vertex_streams.get(&mesh_id).map(|v| v.as_slice())
            };
            let Some(raw_layout) = resolve_raw_vertex_tri_layout(
                streams,
                if ext_buf_id.is_some() { 0 } else { mesh.vertex_pos_offset },
                mesh.vertex_stride,
                raw_stride,
                mesh.vertex_count,
                src_vb.size(),
            ) else {
                continue;
            };
            let pipes = self
                .rt_skinning
                .get_or_insert_with(|| RtSkinningPipelines::new(device));
            let is_indexed = mesh.index_count > 0 && mesh.ib.is_some();
            let vb_word_count = ((src_vb.size() / 4) as u32).max(1);
            let submeshes_with_base_vtx = is_indexed
                .then(|| scene.meshes.get(mesh_id).ok())
                .flatten()
                .filter(|meta| {
                    !meta.submeshes.is_empty()
                        && meta.submeshes.iter().any(|sm| sm.base_vertex > 0)
                });
            if let Some(meta) = submeshes_with_base_vtx {
                for sm in &meta.submeshes {
                    let sm_tri_count = sm.index_count / 3;
                    if sm_tri_count == 0 {
                        continue;
                    }
                    let sm_tri_offset = sm.first_index / 3;
                    if sm_tri_offset >= tri_count {
                        continue;
                    }
                    let clamped_tris = sm_tri_count.min(tri_count.saturating_sub(sm_tri_offset));
                    let slot_idx = pipes.push_tri_param_slot(
                        clamped_tris,
                        sm.first_index,
                        tri_base.saturating_add(sm_tri_offset),
                        tri_base.saturating_add(sm_tri_offset),
                        mesh.vertex_count,
                        sm.base_vertex.max(0) as u32,
                        true,
                        mesh.is_uint32_index,
                        true,
                        Some((raw_layout, vb_word_count)),
                    );
                    self.pending_raw_tri_dispatches.push(PendingRawTriDispatch {
                        mesh_id,
                        ext_buf_id,
                        param_slot_index: slot_idx,
                        workgroups: clamped_tris.div_ceil(64).max(1),
                    });
                    self.skinned_stats.total_raw_tri_dispatches =
                        self.skinned_stats.total_raw_tri_dispatches.saturating_add(1);
                }
            } else {
                let slot_idx = pipes.push_tri_param_slot(
                    tri_count,
                    0,
                    tri_base,
                    tri_base,
                    mesh.vertex_count,
                    0,
                    is_indexed,
                    mesh.is_uint32_index,
                    true,
                    Some((raw_layout, vb_word_count)),
                );
                self.pending_raw_tri_dispatches.push(PendingRawTriDispatch {
                    mesh_id,
                    ext_buf_id,
                    param_slot_index: slot_idx,
                    workgroups: tri_count.div_ceil(64).max(1),
                });
                self.skinned_stats.total_raw_tri_dispatches =
                    self.skinned_stats.total_raw_tri_dispatches.saturating_add(1);
            }
        }

        if let Some(ref mut pipes) = self.rt_skinning {
            pipes.upload_vertex_params(
                device,
                queue,
                &mut deferred_buffers,
                self.pending_skin_vertex_dispatches.len(),
            );
            pipes.upload_wpo_params(
                device,
                queue,
                &mut deferred_buffers,
                self.pending_wpo_vertex_dispatches.len(),
            );
            pipes.upload_tri_params(
                device,
                queue,
                &mut deferred_buffers,
                self.pending_skin_tri_dispatches.len()
                    + self.pending_wpo_tri_dispatches.len()
                    + self.pending_raw_tri_dispatches.len(),
            );
        }

        // 3. Determine whether TLAS and/or instance storage buffer need updating.
        let custom_queues_hash = custom_card_queues.map_or(0u64, |m| {
            let mut h = m.len() as u64;
            for (&q, &sid) in m {
                h ^= u64::from(q).wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ u64::from(sid);
            }
            h
        });
        let static_batch = |row: usize| {
            if scene.instance_batches.is_empty() {
                None
            } else {
                scene.instance_batches.get(&scene.object_ids[row])
            }
        };
        let structural_scene_changed = !self.initialized
            || cull_mask != self.last_cull_mask
            || scene.epoch != self.last_scene_epoch
            || scene.revision != self.last_scene_revision
            || self.tlas_build_mode != self.cull_config.tlas_build_mode;
        let blas_changed = self.blas_generation != self.last_built_blas_generation;
        #[cfg(feature = "rhi-debug")]
        let capture_swaps_compacted = !allow_blas_compaction
            && self
                .blas_by_key
                .values()
                .any(|e| e.uncompacted_blas.is_some());
        #[cfg(not(feature = "rhi-debug"))]
        let capture_swaps_compacted = false;

        // Compute an exact membership fingerprint whenever culling is active so camera motion
        // that does not change which instances pass near/far-field culling avoids spurious TLAS
        // rebuilds and instance-buffer re-uploads.
        let cull_active = is_tlas_cull_active(&self.cull_config);
        let current_cull_membership_hash = if cull_active
            && (self.cull_dirty || structural_scene_changed || self.last_cull_membership_hash.is_none())
        {
            let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ (obj_count as u64);
            for row in 0..obj_count {
                let obj_flags = scene.obj_flags[row];
                if !obj_flags_participate_in_rt(obj_flags)
                    || (scene.layer_masks[row] & cull_mask) == 0
                {
                    continue;
                }
                let is_far_field = (obj_flags & OBJ_FLAG_RAY_TRACING_FAR_FIELD) != 0;
                let in_near = !is_far_field && passes_tlas_cull(scene, row, &self.cull_config);
                let in_far =
                    is_far_field && passes_far_field_tlas_cull(scene, row, &self.cull_config);
                if !in_near && !in_far {
                    continue;
                }
                let tag = ((row as u64) << 2) | (u64::from(in_near) << 1) | u64::from(in_far);
                h = (h ^ tag).wrapping_mul(0x0000_0100_0000_01b3);
                if let Some(batch) = static_batch(row) {
                    if self.cull_config.per_instance_culling {
                        let (lmin, lmax) = batch_member_local_aabb(scene, row, batch);
                        let root = scene.transforms[row];
                        for (idx, world) in crate::scene_gpu::batch_worlds(&root, batch).enumerate()
                        {
                            if member_passes_tlas_cull(
                                lmin,
                                lmax,
                                &world,
                                &self.cull_config,
                                is_far_field,
                            ) {
                                h = (h ^ (idx as u64).wrapping_add(1))
                                    .wrapping_mul(0x0000_0100_0000_01b3);
                            }
                        }
                    } else {
                        h = (h ^ u64::from(batch.count)).wrapping_mul(0x0000_0100_0000_01b3);
                    }
                }
            }
            Some(h)
        } else {
            self.last_cull_membership_hash
        };
        let cull_membership_changed = self.cull_dirty
            && (!cull_active || current_cull_membership_hash != self.last_cull_membership_hash);
        let scene_changed = structural_scene_changed || cull_membership_changed;
        let need_tlas_rebuild = scene_changed
            || blas_changed
            || any_skinned_blas_dirty
            || !self.pending_blas_keys.is_empty()
            || dyn_offsets_changed
            || capture_swaps_compacted
            || self.tlas.is_none();
        // A cache request can disappear and return without changing its retained generation.
        let sc_mapping_gen = (!row_to_mesh_cards.is_empty()).then_some(sc_mapping_gen);
        let need_instance_upload = need_tlas_rebuild
            || self.had_motion_last_frame
            || self.rt_tex_dirty
            || self.rt_material_params_dirty
            || sc_mapping_gen != self.last_sc_mapping_gen
            || custom_queues_hash != self.last_custom_card_queues_hash
            || self.instance_buffer.is_none();

        let mut active_count = 0usize;
        let mut far_field_count = 0usize;
        if need_tlas_rebuild || need_instance_upload {
            for row in 0..obj_count {
                if !obj_flags_participate_in_rt(scene.obj_flags[row])
                    || (scene.layer_masks[row] & cull_mask) == 0
                {
                    continue;
                }
                let is_far_field = (scene.obj_flags[row] & OBJ_FLAG_RAY_TRACING_FAR_FIELD) != 0;
                // UE 5.9.0 FarField isolation: FarField proxies live ONLY in far_field_tlas,
                // never duplicated in near-field scene_tlas.
                let in_near = !is_far_field && passes_tlas_cull(scene, row, &self.cull_config);
                let in_far =
                    is_far_field && passes_far_field_tlas_cull(scene, row, &self.cull_config);
                if !in_near && !in_far {
                    continue;
                }
                let mesh_id = scene.mesh_ids[row];
                let Some(mesh) = meshes.get(&mesh_id) else {
                    continue;
                };
                let slice = resolve_row_blas_slice(scene, mesh, mesh_id, row);
                if let Some(pose_key) = self.scratch_row_poses[row] {
                    if in_near && active_count < max_tlas {
                        if let Some(pose) = self.skinned_poses.get(&pose_key) {
                            let sub_k = (slice.key.submesh_index, slice.key.is_masked);
                            let sub_pending = SkinnedBlasSubKey {
                                pose_key,
                                submesh_index: slice.key.submesh_index,
                                is_masked: slice.key.is_masked,
                            };
                            if let Some(sub) = pose.submesh_blases.get(&sub_k) {
                                if sub.built
                                    || self.pending_skinned_blas_keys.contains(&sub_pending)
                                {
                                    active_count += 1;
                                }
                            }
                        }
                    }
                    continue;
                }
                if let Some(wpo_key) = self.scratch_row_wpo[row] {
                    if in_near && active_count < max_tlas {
                        if let Some(wpo) = self.wpo_entries.get(&wpo_key) {
                            let sub_k = (slice.key.submesh_index, slice.key.is_masked);
                            let sub_pending = WpoBlasSubKey {
                                wpo_key,
                                submesh_index: slice.key.submesh_index,
                                is_masked: slice.key.is_masked,
                            };
                            if let Some(sub) = wpo.submesh_blases.get(&sub_k) {
                                if sub.built || self.pending_wpo_blas_keys.contains(&sub_pending) {
                                    let count = static_batch(row).map_or(1, |batch| {
                                        count_passing_batch_members(
                                            scene,
                                            row,
                                            &scene.transforms[row],
                                            batch,
                                            &self.cull_config,
                                            false,
                                        )
                                    });
                                    active_count += count.min(max_tlas - active_count);
                                }
                            }
                        }
                    }
                    continue;
                }
                let blas_key = slice.key;
                if let Some(entry) = self.blas_by_key.get(&blas_key) {
                    if entry.built || self.pending_blas_keys.contains(&blas_key) {
                        let batch = static_batch(row);
                        if in_near && active_count < max_tlas {
                            let count = batch.map_or(1, |b| {
                                count_passing_batch_members(
                                    scene,
                                    row,
                                    &scene.transforms[row],
                                    b,
                                    &self.cull_config,
                                    false,
                                )
                            });
                            active_count += count.min(max_tlas - active_count);
                        }
                        if in_far && far_field_count < max_tlas {
                            let count = batch.map_or(1, |b| {
                                count_passing_batch_members(
                                    scene,
                                    row,
                                    &scene.transforms[row],
                                    b,
                                    &self.cull_config,
                                    true,
                                )
                            });
                            far_field_count += count.min(max_tlas - far_field_count);
                        }
                    }
                }
            }
        }

        // 4. Ensure TLAS & SceneRtInstance storage buffer capacities (power-of-2, min 64)
        //    plus dedicated UE 5.9.0 `ERayTracingSceneLayer::FarField` TLAS (1-slot idle dummy when empty).
        let required_cap = (active_count as u32)
            .max(MIN_TLAS_CAPACITY)
            .next_power_of_two()
            .min(max_tlas as u32)
            .max(1);

        let desired_tlas_build_mode = self.cull_config.tlas_build_mode;
        let tlas_mode_changed = self.tlas_build_mode != desired_tlas_build_mode;
        let active_tlas_flags = tlas_build_flags(desired_tlas_build_mode);

        if self.tlas.is_none() || self.tlas_capacity < (active_count as u32) || tlas_mode_changed {
            self.tlas = Some(device.create_tlas(&wgpu::CreateTlasDescriptor {
                label: Some("kernel.scene-accel.tlas"),
                max_instances: required_cap,
                flags: active_tlas_flags,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            }));
            self.tlas_capacity = required_cap;
            bindings_reallocated = true;
            self.tlas_pending_build = true;
        }

        if self.instance_buffer.is_none() || self.instance_buffer_capacity < (active_count as u32) {
            let byte_size = (required_cap as u64) * (SCENE_RT_INSTANCE_STRIDE_BYTES as u64);
            let new_buf = crate::executor::create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.scene-accel.instances"),
                    size: byte_size,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            );
            if let Some(old_buf) = self.instance_buffer.replace(new_buf) {
                retire_accel_buffer(old_buf, &mut deferred_buffers);
            }
            self.instance_buffer_capacity = required_cap;
            bindings_reallocated = true;
        }

        let ff_required_cap = if far_field_count == 0 {
            1u32
        } else {
            (far_field_count as u32)
                .max(16)
                .next_power_of_two()
                .min(max_tlas as u32)
                .max(1)
        };
        let ff_created = self.far_field_tlas.is_none();
        if ff_created || self.far_field_tlas_capacity < (far_field_count as u32) || tlas_mode_changed
        {
            self.far_field_tlas = Some(device.create_tlas(&wgpu::CreateTlasDescriptor {
                label: Some("kernel.scene-accel.far-field-tlas"),
                max_instances: ff_required_cap,
                flags: active_tlas_flags,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            }));
            self.far_field_tlas_capacity = ff_required_cap;
            bindings_reallocated = true;
            self.far_field_tlas_pending_build = true;
        }
        self.tlas_build_mode = desired_tlas_build_mode;
        if self.far_field_instance_buffer.is_none()
            || self.far_field_instance_capacity < (far_field_count as u32)
        {
            let byte_size = (ff_required_cap as u64) * (SCENE_RT_INSTANCE_STRIDE_BYTES as u64);
            let new_buf = crate::executor::create_traceable_buffer(
                device,
                &wgpu::BufferDescriptor {
                    label: Some("kernel.scene-accel.far-field-instances"),
                    size: byte_size,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                },
            );
            if let Some(old_buf) = self.far_field_instance_buffer.replace(new_buf) {
                retire_accel_buffer(old_buf, &mut deferred_buffers);
            }
            self.far_field_instance_capacity = ff_required_cap;
            bindings_reallocated = true;
        }

        if !need_tlas_rebuild && !need_instance_upload {
            self.cull_dirty = false;
            self.last_cull_membership_hash = current_cull_membership_hash;
            self.tlas_pending_build = false;
            if !ff_created {
                self.far_field_tlas_pending_build = false;
            }
            return Ok(bindings_reallocated);
        }

        // 5. Populate TLAS slots, bindless RT texture table, and 272-byte SceneRtInstance storage buffer.
        self.scratch_instance_bytes.clear();
        self.scratch_instance_bytes
            .reserve(active_count * SCENE_RT_INSTANCE_STRIDE_BYTES);
        self.staged_worlds_by_member.clear();
        self.staged_worlds_by_member.reserve(active_count);
        self.rt_tex_ids.clear();
        let mut slot_by_tex_id: HashMap<u32, u32> = HashMap::new();
        if bindless_enabled {
            let cull_cfg = self.cull_config;
            let mut tex_candidates: Vec<(u32, u8, f32)> = Vec::new();
            let push_cand = |cands: &mut Vec<(u32, u8, f32)>,
                             tid: Option<u32>,
                             tier: u8,
                             dist_sq: f32| {
                if let Some(id) = tid {
                    if textures.get(&id).is_some_and(is_rt_bindless_2d_sampleable) {
                        cands.push((id, tier, dist_sq));
                    }
                }
            };
            // Include all RT-participating rows matching `cull_mask` (not just currently unculled
            // near-field rows) so normal scenes within `SCENE_RT_TEX_TABLE_SIZE` keep a stable
            // texture table across camera motion and avoid invalidating the frame bind-group cache
            // whenever a distant object crosses the TLAS culling threshold. On overflow (> 4096),
            // `populate_prioritized_rt_tex_table` still ranks by semantic tier and camera distance.
            for row in 0..obj_count {
                let obj_flags = scene.obj_flags[row];
                if !obj_flags_participate_in_rt(obj_flags)
                    || (scene.layer_masks[row] & cull_mask) == 0
                {
                    continue;
                }
                let material_id = scene.material_ids[row];
                let Some(native_mat) = materials.get(&material_id) else {
                    continue;
                };
                let bmin = scene.world_aabb_min[row];
                let bmax = scene.world_aabb_max[row];
                let center = [
                    0.5 * (bmin[0] + bmax[0]),
                    0.5 * (bmin[1] + bmax[1]),
                    0.5 * (bmin[2] + bmax[2]),
                ];
                let dist_sq = min_point_dist_sq_views(center, &cull_cfg);
                let pbr_flags = scene
                    .materials
                    .get(material_id)
                    .ok()
                    .filter(|m| m.param_bytes.len() >= 32)
                    .map_or(0u32, |m| read_f32_le(&m.param_bytes, 28, 0.0) as u32);
                let is_masked = ((obj_flags & OBJ_FLAG_MASKED) != 0) || ((pbr_flags & 2) != 0);
                // Priority tiers: 0=alpha-cutout/masked-base, 1=baseColor, 2=emissive, 3=normal, 4=MR.
                if (pbr_flags & 32768) != 0 {
                    push_cand(&mut tex_candidates, native_mat.occlusion_texture_id, 0, dist_sq);
                }
                push_cand(
                    &mut tex_candidates,
                    native_mat.base_color_texture_id,
                    if is_masked { 0 } else { 1 },
                    dist_sq,
                );
                push_cand(&mut tex_candidates, native_mat.emissive_texture_id, 2, dist_sq);
                push_cand(&mut tex_candidates, native_mat.normal_texture_id, 3, dist_sq);
                push_cand(
                    &mut tex_candidates,
                    native_mat.metallic_roughness_texture_id,
                    4,
                    dist_sq,
                );
            }
            populate_prioritized_rt_tex_table(
                &tex_candidates,
                SCENE_RT_TEX_TABLE_SIZE,
                &mut slot_by_tex_id,
                &mut self.rt_tex_ids,
            );
        }

        let mut any_motion = false;
        let mut slot = 0usize;
        if let Some(ref mut tlas) = self.tlas {
            let cap = tlas.get().len();
            for row in 0..obj_count {
                if slot >= cap || slot >= max_tlas {
                    break;
                }
                let obj_flags = scene.obj_flags[row];
                if !obj_flags_participate_in_rt(obj_flags)
                    || (obj_flags & OBJ_FLAG_RAY_TRACING_FAR_FIELD) != 0
                    || (scene.layer_masks[row] & cull_mask) == 0
                {
                    continue;
                }
                if !passes_tlas_cull(scene, row, &self.cull_config) {
                    continue;
                }
                let mesh_id = scene.mesh_ids[row];
                let Some(mesh) = meshes.get(&mesh_id) else {
                    continue;
                };
                let slice = resolve_row_blas_slice(scene, mesh, mesh_id, row);
                let object_id = scene.object_ids[row];
                let material_id = scene.material_ids[row];
                let rt_mask = if (obj_flags & OBJ_FLAG_TRANSPARENT) != 0 {
                    RT_INSTANCE_MASK_TRANSPARENT
                } else {
                    let base_mask = if (obj_flags & OBJ_FLAG_MASKED) != 0 {
                        RT_INSTANCE_MASK_MASKED
                    } else {
                        RT_INSTANCE_MASK_OPAQUE
                    };
                    if (obj_flags & OBJ_FLAG_CAST_SHADOW) != 0 {
                        base_mask | RT_INSTANCE_MASK_OPAQUE_SHADOW
                    } else {
                        base_mask
                    }
                };

                let (blas_ref, root, batch, first_tri, tri_count) =
                    if let Some(pose_key) = self.scratch_row_poses[row] {
                        let Some(pose) = self.skinned_poses.get(&pose_key) else {
                            continue;
                        };
                        let sub_k = (slice.key.submesh_index, slice.key.is_masked);
                        let sub_pending = SkinnedBlasSubKey {
                            pose_key,
                            submesh_index: slice.key.submesh_index,
                            is_masked: slice.key.is_masked,
                        };
                        let Some(sub) = pose.submesh_blases.get(&sub_k) else {
                            continue;
                        };
                        if !sub.built && !self.pending_skinned_blas_keys.contains(&sub_pending) {
                            continue;
                        }
                        let w = if pose_key.skin_local { scene.transforms[row] } else { IDENTITY_MAT4 };
                        let f_tri = pose.dyn_tri_offset.saturating_add(sub.submesh_tri_offset);
                        let t_cnt = sub
                            .submesh_tri_count
                            .min(pose.mesh_tri_count.saturating_sub(sub.submesh_tri_offset));
                        (&sub.blas, w, None, f_tri, t_cnt)
                    } else if let Some(wpo_key) = self.scratch_row_wpo[row] {
                        let Some(wpo) = self.wpo_entries.get(&wpo_key) else {
                            continue;
                        };
                        let sub_k = (slice.key.submesh_index, slice.key.is_masked);
                        let sub_pending = WpoBlasSubKey {
                            wpo_key,
                            submesh_index: slice.key.submesh_index,
                            is_masked: slice.key.is_masked,
                        };
                        let Some(sub) = wpo.submesh_blases.get(&sub_k) else {
                            continue;
                        };
                        if !sub.built && !self.pending_wpo_blas_keys.contains(&sub_pending) {
                            continue;
                        }
                        let f_tri = wpo.dyn_tri_offset.saturating_add(sub.submesh_tri_offset);
                        let t_cnt = sub
                            .submesh_tri_count
                            .min(wpo.mesh_tri_count.saturating_sub(sub.submesh_tri_offset));
                        (&sub.blas, scene.transforms[row], static_batch(row), f_tri, t_cnt)
                    } else {
                        let blas_key = slice.key;
                        let Some(blas_entry) = self.blas_by_key.get(&blas_key) else {
                            continue;
                        };
                        if !blas_entry.built && !self.pending_blas_keys.contains(&blas_key) {
                            continue;
                        }
                        let (mesh_first_tri, mesh_tri_count) = self
                            .triangle_range_by_mesh
                            .get(&mesh_id)
                            .copied()
                            .unwrap_or((0, 0));
                        let f_tri =
                            mesh_first_tri.saturating_add(blas_entry.submesh_tri_offset);
                        let t_cnt = blas_entry
                            .submesh_tri_count
                            .min(mesh_tri_count.saturating_sub(blas_entry.submesh_tri_offset));
                        #[cfg(feature = "rhi-debug")]
                        let static_blas_ref = if !allow_blas_compaction {
                            blas_entry.uncompacted_blas.as_ref().unwrap_or(&blas_entry.blas)
                        } else {
                            &blas_entry.blas
                        };
                        #[cfg(not(feature = "rhi-debug"))]
                        let static_blas_ref = &blas_entry.blas;
                        (static_blas_ref, scene.transforms[row], static_batch(row), f_tri, t_cnt)
                    };

                let mat_rt = extract_material_rt_surface(
                    scene,
                    materials,
                    textures,
                    sampler_address_modes,
                    material_id,
                    bindless_enabled,
                    custom_card_queues,
                    &mut slot_by_tex_id,
                    &mut self.rt_tex_ids,
                );

                let mut tex_slots = mat_rt.tex_slots;
                // Singles are followed by the current retained batch layout, including holes.
                // A missing member never borrows its spatial parent's card group.
                let cards = match batch {
                    Some(b) => row_to_mesh_cards.get(obj_count + b.batch_row_offset as usize..),
                    None => row_to_mesh_cards.get(row..),
                }
                .unwrap_or_default();
                let world_space_skin = self.scratch_row_poses[row].is_some_and(|pose| !pose.skin_local);
                let member_bounds = batch.map(|b| batch_member_local_aabb(scene, row, b));
                let slot_limit = cap.min(max_tlas);
                let worlds = batch
                    .into_iter()
                    .flat_map(|members| crate::scene_gpu::batch_worlds(&root, members))
                    .chain(batch.is_none().then_some(root));
                for (index, world) in worlds.enumerate() {
                    if slot >= slot_limit {
                        break;
                    }
                    if let Some((lmin, lmax)) = member_bounds {
                        if !member_passes_tlas_cull(lmin, lmax, &world, &self.cull_config, false) {
                            continue;
                        }
                    }
                    tex_slots[3] = cards.get(index).copied().unwrap_or(u32::MAX);
                    // Reserve zero for an ordinary row across batch/row transitions.
                    let key = (object_id, if batch.is_some() { index as u32 + 1 } else { 0 });
                    let prev_world = if world_space_skin {
                        IDENTITY_MAT4
                    } else {
                        self.prev_worlds_by_member.get(&key).copied().unwrap_or(world)
                    };
                    if prev_world != world {
                        any_motion = true;
                    }
                    self.staged_worlds_by_member.push((key, world));

                    if need_tlas_rebuild || bindings_reallocated {
                        tlas[slot] = Some(wgpu::TlasInstance::new(
                            blas_ref,
                            mat4_col_to_tlas_row3x4(&world),
                            slot as u32,
                            rt_mask,
                        ));
                    }

                    let rt_mat_flags = pack_rt_lighting_channel_mask(
                        mat_rt.rt_mat_flags,
                        extract_rt_lighting_channel_mask(scene, row, batch),
                    );
                    let albedo_rough = apply_instance_batch_color_tint(mat_rt.albedo_roughness, batch, index);
                    push_rt_instance_bytes(
                        &mut self.scratch_instance_bytes, &world, &prev_world,
                        [row as u32, object_id, mesh_id, material_id],
                        [scene.layer_masks[row], obj_flags, scene.submesh_start[row] as u32, scene.submesh_count[row] as u32],
                        albedo_rough, mat_rt.emissive_metallic,
                        [first_tri, tri_count, rt_mat_flags, mat_rt.packed_alpha_shading],
                        tex_slots, mat_rt.uv_xform0, mat_rt.uv_xform1, mat_rt.subsurface,
                    );
                    slot += 1;
                }
            }
            if need_tlas_rebuild || bindings_reallocated {
                for empty_slot in slot..cap {
                    tlas[empty_slot] = None;
                }
                self.tlas_pending_build = true;
            }
        }

        // 5b. Populate dedicated UE 5.9.0 `ERayTracingSceneLayer::FarField` TLAS & instance buffer.
        //     Zero per-frame TLAS rebuild cost when `far_field_count == 0` and previously empty.
        self.scratch_far_field_instance_bytes.clear();
        let mut ff_slot = 0usize;
        let ff_needs_update = far_field_count > 0 || self.last_far_field_instance_count > 0 || ff_created;
        if ff_needs_update {
            self.scratch_far_field_instance_bytes
                .reserve(far_field_count * SCENE_RT_INSTANCE_STRIDE_BYTES);
            if let Some(ref mut ff_tlas) = self.far_field_tlas {
                let ff_cap = ff_tlas.get().len();
                for row in 0..obj_count {
                    if ff_slot >= ff_cap || ff_slot >= max_tlas {
                        break;
                    }
                    let obj_flags = scene.obj_flags[row];
                    if !obj_flags_participate_in_rt(obj_flags)
                        || (obj_flags & OBJ_FLAG_RAY_TRACING_FAR_FIELD) == 0
                        || (scene.layer_masks[row] & cull_mask) == 0
                        || self.scratch_row_poses[row].is_some()
                        || !passes_far_field_tlas_cull(scene, row, &self.cull_config)
                    {
                        continue;
                    }
                    let mesh_id = scene.mesh_ids[row];
                    let Some(mesh) = meshes.get(&mesh_id) else {
                        continue;
                    };
                    let slice = resolve_row_blas_slice(scene, mesh, mesh_id, row);
                    let blas_key = slice.key;
                    let Some(blas_entry) = self.blas_by_key.get(&blas_key) else {
                        continue;
                    };
                    if !blas_entry.built && !self.pending_blas_keys.contains(&blas_key) {
                        continue;
                    }
                    let (mesh_first_tri, mesh_tri_count) = self
                        .triangle_range_by_mesh
                        .get(&mesh_id)
                        .copied()
                        .unwrap_or((0, 0));
                    let first_tri = mesh_first_tri.saturating_add(blas_entry.submesh_tri_offset);
                    let tri_count = blas_entry
                        .submesh_tri_count
                        .min(mesh_tri_count.saturating_sub(blas_entry.submesh_tri_offset));
                    #[cfg(feature = "rhi-debug")]
                    let blas_ref = if !allow_blas_compaction {
                        blas_entry.uncompacted_blas.as_ref().unwrap_or(&blas_entry.blas)
                    } else {
                        &blas_entry.blas
                    };
                    #[cfg(not(feature = "rhi-debug"))]
                    let blas_ref = &blas_entry.blas;
                    let object_id = scene.object_ids[row];
                    let material_id = scene.material_ids[row];
                    let rt_mask = if (obj_flags & OBJ_FLAG_TRANSPARENT) != 0 {
                        RT_INSTANCE_MASK_TRANSPARENT
                    } else {
                        let base_mask = if (obj_flags & OBJ_FLAG_MASKED) != 0 {
                            RT_INSTANCE_MASK_MASKED
                        } else {
                            RT_INSTANCE_MASK_OPAQUE
                        };
                        if (obj_flags & OBJ_FLAG_CAST_SHADOW) != 0 {
                            base_mask | RT_INSTANCE_MASK_OPAQUE_SHADOW
                        } else {
                            base_mask
                        }
                    };
                    let mat_rt = extract_material_rt_surface(
                        scene,
                        materials,
                        textures,
                        sampler_address_modes,
                        material_id,
                        bindless_enabled,
                        custom_card_queues,
                        &mut slot_by_tex_id,
                        &mut self.rt_tex_ids,
                    );
                    let mut tex_slots = mat_rt.tex_slots;
                    let batch = static_batch(row);
                    let root = scene.transforms[row];
                    let cards = match batch {
                        Some(b) => row_to_mesh_cards.get(obj_count + b.batch_row_offset as usize..),
                        None => row_to_mesh_cards.get(row..),
                    }
                    .unwrap_or_default();
                    let member_bounds = batch.map(|b| batch_member_local_aabb(scene, row, b));
                    let ff_slot_limit = ff_cap.min(max_tlas);
                    let worlds = batch
                        .into_iter()
                        .flat_map(|members| crate::scene_gpu::batch_worlds(&root, members))
                        .chain(batch.is_none().then_some(root));
                    for (index, world) in worlds.enumerate() {
                        if ff_slot >= ff_slot_limit {
                            break;
                        }
                        if let Some((lmin, lmax)) = member_bounds {
                            if !member_passes_tlas_cull(
                                lmin,
                                lmax,
                                &world,
                                &self.cull_config,
                                true,
                            ) {
                                continue;
                            }
                        }
                        tex_slots[3] = cards.get(index).copied().unwrap_or(u32::MAX);
                        if need_tlas_rebuild || bindings_reallocated || ff_created {
                            ff_tlas[ff_slot] = Some(wgpu::TlasInstance::new(
                                blas_ref,
                                mat4_col_to_tlas_row3x4(&world),
                                ff_slot as u32,
                                rt_mask,
                            ));
                        }
                        let rt_mat_flags = pack_rt_lighting_channel_mask(
                            mat_rt.rt_mat_flags,
                            extract_rt_lighting_channel_mask(scene, row, batch),
                        );
                        let albedo_rough = apply_instance_batch_color_tint(mat_rt.albedo_roughness, batch, index);
                        push_rt_instance_bytes(
                            &mut self.scratch_far_field_instance_bytes, &world, &world,
                            [row as u32, object_id, mesh_id, material_id],
                            [scene.layer_masks[row], obj_flags, scene.submesh_start[row] as u32, scene.submesh_count[row] as u32],
                            albedo_rough, mat_rt.emissive_metallic,
                            [first_tri, tri_count, rt_mat_flags, mat_rt.packed_alpha_shading],
                            tex_slots, mat_rt.uv_xform0, mat_rt.uv_xform1, mat_rt.subsurface,
                        );
                        ff_slot += 1;
                    }
                }
                if need_tlas_rebuild || bindings_reallocated || ff_created {
                    for empty_slot in ff_slot..ff_cap {
                        ff_tlas[empty_slot] = None;
                    }
                    self.far_field_tlas_pending_build = true;
                }
            }
            if let Some(ref buf) = self.far_field_instance_buffer {
                if !self.scratch_far_field_instance_bytes.is_empty() {
                    queue.write_buffer(buf, 0, &self.scratch_far_field_instance_bytes);
                }
            }
        }
        self.last_far_field_instance_count = ff_slot as u32;

        if let Some(ref buf) = self.instance_buffer {
            if !self.scratch_instance_bytes.is_empty() {
                queue.write_buffer(buf, 0, &self.scratch_instance_bytes);
            }
        }

        if self.rt_tex_dirty || self.rt_tex_ids != self.prev_rt_tex_ids {
            self.prev_rt_tex_ids.clear();
            self.prev_rt_tex_ids.extend_from_slice(&self.rt_tex_ids);
            bindings_reallocated = true;
        }
        self.rt_tex_dirty = false;
        self.rt_material_params_dirty = false;

        self.had_motion_last_frame = any_motion;
        self.has_staged_submit = true;
        self.initialized = true;
        self.cull_dirty = false;
        self.last_cull_membership_hash = current_cull_membership_hash;
        self.last_cull_mask = cull_mask;
        self.last_custom_card_queues_hash = custom_queues_hash;
        self.last_scene_epoch = scene.epoch;
        self.last_scene_revision = scene.revision;
        self.last_sc_mapping_gen = sc_mapping_gen;
        self.last_instance_count = slot as u32;
        self.last_built_blas_generation = self.blas_generation;

        Ok(bindings_reallocated)
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[path = "scene_accel_encode.rs"]
mod scene_accel_encode;

/// Zero-overhead stub on wasm32 where hardware Ray Query is unavailable.
#[cfg(target_arch = "wasm32")]
#[derive(Default)]
pub struct SceneAccelerationState;

#[cfg(target_arch = "wasm32")]
impl SceneAccelerationState {
    pub fn new() -> Self { Self }
    pub fn set_cull_config(&mut self, _config: SceneRtCullConfig) {}
    pub fn cull_config(&self) -> SceneRtCullConfig { SceneRtCullConfig::default() }
    pub fn mark_textures_dirty(&mut self) {}
    pub fn mark_material_params_dirty(&mut self) {}
    pub fn clear(&mut self, _deferred_buffers: Option<&mut Vec<wgpu::Buffer>>) {}
    pub fn remove_mesh(&mut self, _mesh_id: u32, _deferred_buffers: Option<&mut Vec<wgpu::Buffer>>) {}
    pub fn invalidate_wpo_shader(&mut self, _shader_id: u32) {}
    pub fn remove_material(&mut self, _material_id: u32, _deferred_buffers: Option<&mut Vec<wgpu::Buffer>>) {}
    pub fn stats(&self) -> SceneAccelStats { SceneAccelStats::default() }
    pub fn has_pending_skinning(&self) -> bool { false }
    pub fn has_pending_gpu_build(&self) -> bool { false }
    pub fn mark_frame_submitted(&mut self) {}
}

#[cfg(test)]
#[path = "scene_accel_tests.rs"]
mod tests;

#[cfg(all(test, not(target_arch = "wasm32")))]
mod r5_p0_10_tests {
    use super::*;
    use forgeax_render_kernel_core::scene::InstanceBatch;

    #[test]
    fn lighting_channel_mask_packs_zero_byte_into_rt_mat_flags() {
        assert_eq!(SCENE_RT_INSTANCE_STRIDE_BYTES, 272);
        let mut scene = RetainedRenderScene::new();
        scene.draw_params.push([0.0; 8]);
        assert_eq!(extract_rt_lighting_channel_mask(&scene, 0, None), 0b111);
        scene.draw_params[0][5] = f32::from_bits(!0b010u32);
        assert_eq!(extract_rt_lighting_channel_mask(&scene, 0, None), 0b010);
        let base_flags = RT_MAT_FLAG_DOUBLE_SIDED | RT_MAT_FLAG_USE_VERTEX_COLOR;
        let packed = pack_rt_lighting_channel_mask(base_flags, 0b010);
        assert_eq!(packed & base_flags, base_flags);
        assert_eq!((packed >> RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT) & 0x7, 0b010);
        assert_ne!(packed & RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK, 0);
        let packed_zero = pack_rt_lighting_channel_mask(base_flags, 0);
        assert_eq!((packed_zero >> RT_MAT_FLAG_LIGHTING_CHANNEL_SHIFT) & 0x7, 0);
        assert_ne!(packed_zero & RT_MAT_FLAG_HAS_LIGHTING_CHANNEL_MASK, 0);
    }

    #[test]
    fn instance_batch_colors_and_param_y_propagate_to_hwrt_instance() {
        let mut scene = RetainedRenderScene::new();
        scene.draw_params.push([0.0; 8]);
        let batch = InstanceBatch {
            member_bounds: None, count: 2, batch_row_offset: 0, batch_row_capacity: 2,
            dirty: false, matrices_local: false, write_instance_index: false,
            param_y: f32::from_bits(!0b100u32), param_z: 0.0, matrices: vec![],
            colors: vec![[0.5, 0.25, 1.0], [f32::NAN, -0.2, 2.0]],
            num_custom_data_floats: 0, custom_data: vec![], randoms: vec![],
        };
        assert_eq!(extract_rt_lighting_channel_mask(&scene, 0, Some(&batch)), 0b100);
        assert_eq!(apply_instance_batch_color_tint([0.8, 0.4, 0.2, 0.6], Some(&batch), 0), [0.4, 0.1, 0.2, 0.6]);
        assert_eq!(apply_instance_batch_color_tint([0.8, 0.4, 0.2, 0.6], Some(&batch), 1), [0.8, 0.0, 0.4, 0.6]);
        assert_eq!(apply_instance_batch_color_tint([0.8, 0.4, 0.2, 0.6], None, 0), [0.8, 0.4, 0.2, 0.6]);
    }
}
