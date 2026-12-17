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
//! - 208-byte `SceneRtInstance` carrying world/prev_world transforms, IDs, PBR albedo/roughness,
//!   emissive/metallic (with linear average base-color texture tint), and triangle offset metadata
//! - Optional camera distance & solid-angle TLAS culling + opaque/masked/transparent RT masks

#[cfg(not(target_arch = "wasm32"))]
use crate::executor::executor_types::{NativeMaterial, NativeMesh, NativeTex, SlotVec};
#[cfg(not(target_arch = "wasm32"))]
use forgeax_render_kernel_core::scene::{
    RetainedRenderScene, OBJ_FLAG_MASKED, OBJ_FLAG_TRANSPARENT, OBJ_FLAG_VISIBLE,
};
#[cfg(not(target_arch = "wasm32"))]
use std::collections::HashMap;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

/// Hardware ray-query capability and limit snapshot exposed to host runtimes and telemetry.
#[derive(Debug, Clone, Copy, Default)]
pub struct RayQueryCaps {
    pub supported: bool,
    pub max_blas_primitive_count: u32,
    pub max_blas_geometry_count: u32,
    pub max_tlas_instance_count: u32,
}

/// Optional camera-centered distance and solid-angle TLAS culling policy.
#[derive(Debug, Clone, Copy, Default)]
pub struct SceneRtCullConfig {
    pub camera_pos: [f32; 3],
    /// Maximum world distance from `camera_pos` (0.0 disables distance culling).
    pub max_distance: f32,
    /// Minimum angular diameter in radians (`2 * radius / dist`; 0.0 disables solid-angle culling).
    pub min_solid_angle_rad: f32,
}

/// Live runtime statistics for `SceneAccelerationState`.
#[derive(Debug, Clone, Copy, Default)]
pub struct SceneAccelStats {
    pub blas_count: u32,
    pub compacted_blas_count: u32,
    pub tlas_instance_count: u32,
    pub triangle_count: u32,
    pub instance_buffer_bytes: u64,
    pub triangle_buffer_bytes: u64,
}

/// Byte size of one `SceneRtInstance` entry in the WGSL storage buffer (208 bytes, 16B aligned).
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
///   geom: vec4<u32>,                // 192..208 [first_triangle, triangle_count, material_flags, 0]
/// };
/// ```
pub const SCENE_RT_INSTANCE_STRIDE_BYTES: usize = 208;

/// TLAS instance visibility mask bit for opaque geometry.
pub const RT_INSTANCE_MASK_OPAQUE: u8 = 0x01;
/// TLAS instance visibility mask bit for alpha-masked geometry.
pub const RT_INSTANCE_MASK_MASKED: u8 = 0x02;
/// TLAS instance visibility mask bit for transparent geometry.
pub const RT_INSTANCE_MASK_TRANSPARENT: u8 = 0x04;

/// Computes object-space unit face normals + triangle area (`[nx, ny, nz, area]`) for triangle-list meshes.
#[cfg(not(target_arch = "wasm32"))]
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
        let base = pos_off + vi * stride;
        let x = f32::from_le_bytes(vertex_bytes[base..base + 4].try_into().unwrap_or([0; 4]));
        let y = f32::from_le_bytes(
            vertex_bytes[base + 4..base + 8]
                .try_into()
                .unwrap_or([0; 4]),
        );
        let z = f32::from_le_bytes(
            vertex_bytes[base + 8..base + 12]
                .try_into()
                .unwrap_or([0; 4]),
        );
        [x, y, z]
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
    index_bytes: &[u8],
    index_count: u32,
    is_uint32: bool,
) -> Option<Vec<u32>> {
    if index_count < 3 {
        return None;
    }
    let count = index_count as usize;
    if is_uint32 {
        let avail = (index_bytes.len() / 4).min(count);
        if avail < 3 {
            return None;
        }
        let mut out = Vec::with_capacity(avail);
        for i in 0..avail {
            let b = i * 4;
            out.push(u32::from_le_bytes(
                index_bytes[b..b + 4].try_into().unwrap_or([0; 4]),
            ));
        }
        Some(out)
    } else {
        let avail = (index_bytes.len() / 2).min(count);
        if avail < 3 {
            return None;
        }
        let mut out = Vec::with_capacity(avail);
        for i in 0..avail {
            let b = i * 2;
            out.push(u16::from_le_bytes(index_bytes[b..b + 2].try_into().unwrap_or([0; 2])) as u32);
        }
        Some(out)
    }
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
fn resolve_row_blas_slice(
    scene: &RetainedRenderScene,
    mesh: &NativeMesh,
    mesh_id: u32,
    row: usize,
) -> BlasSlice {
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
    size_desc: wgpu::BlasTriangleGeometrySizeDescriptor,
    mesh_version: u64,
    vertex_stride: u64,
    first_vertex: u32,
    vertex_count: u32,
    first_index: u32,
    index_count: u32,
    submesh_tri_offset: u32,
    submesh_tri_count: u32,
    is_uint32_index: bool,
    is_masked: bool,
    built: bool,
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
#[inline]
#[allow(clippy::too_many_arguments)]
fn push_rt_instance_bytes(
    out: &mut Vec<u8>,
    world: &[f32; 16],
    prev_world: &[f32; 16],
    ids: [u32; 4],
    flags: [u32; 4],
    albedo_roughness: [f32; 4],
    emissive_metallic: [f32; 4],
    geom: [u32; 4],
) {
    for &f in world {
        out.extend_from_slice(&f.to_le_bytes());
    }
    for &f in prev_world {
        out.extend_from_slice(&f.to_le_bytes());
    }
    for v in ids {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for v in flags {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for f in albedo_roughness {
        out.extend_from_slice(&f.to_le_bytes());
    }
    for f in emissive_metallic {
        out.extend_from_slice(&f.to_le_bytes());
    }
    for v in geom {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn read_f32_le(bytes: &[u8], off: usize, default: f32) -> f32 {
    if off + 4 <= bytes.len() {
        f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap_or([0; 4]))
    } else {
        default
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn extract_material_rt_surface(
    scene: &RetainedRenderScene,
    materials: &SlotVec<NativeMaterial>,
    textures: &HashMap<u32, NativeTex>,
    material_id: u32,
) -> ([f32; 4], [f32; 4], u32) {
    let mut albedo = [0.8f32, 0.8, 0.8];
    let mut emissive = [0.0f32, 0.0, 0.0];
    let mut metallic = 0.0f32;
    let mut roughness = 0.6f32;
    let mut mat_flags = 0u32;

    if let Ok(meta) = scene.materials.get(material_id) {
        let p = &meta.param_bytes;
        if p.len() >= 48 {
            // Matches `KERNEL_STANDARD_MATERIAL_UNIFORM` in `packages/render-kernel/src/pipeline/shared-shaders.ts`:
            //   0..16:  albedo: vec4<f32>       [r, g, b, a]
            //   16..32: pbr_params: vec4<f32>   [roughness, metallic, alpha_cutoff, flags]
            //   32..48: emissive_occ: vec4<f32> [emissive.r, emissive.g, emissive.b, occlusion_strength]
            albedo = [
                read_f32_le(p, 0, 0.8),
                read_f32_le(p, 4, 0.8),
                read_f32_le(p, 8, 0.8),
            ];
            roughness = read_f32_le(p, 16, 0.6).clamp(0.04, 1.0);
            metallic = read_f32_le(p, 20, 0.0).clamp(0.0, 1.0);
            mat_flags = read_f32_le(p, 28, 0.0) as u32;
            emissive = [
                read_f32_le(p, 32, 0.0),
                read_f32_le(p, 36, 0.0),
                read_f32_le(p, 40, 0.0),
            ];
        }
    }

    if let Some(native_mat) = materials.get(&material_id) {
        if let Some(tex_id) = native_mat.base_color_texture_id {
            if let Some(tex) = textures.get(&tex_id) {
                albedo[0] *= tex.avg_linear_rgb[0];
                albedo[1] *= tex.avg_linear_rgb[1];
                albedo[2] *= tex.avg_linear_rgb[2];
            }
        }
    }

    (
        [albedo[0], albedo[1], albedo[2], roughness],
        [emissive[0], emissive[1], emissive[2], metallic],
        mat_flags,
    )
}

#[cfg(not(target_arch = "wasm32"))]
fn passes_tlas_cull(scene: &RetainedRenderScene, row: usize, cfg: &SceneRtCullConfig) -> bool {
    if cfg.max_distance <= 0.0 && cfg.min_solid_angle_rad <= 0.0 {
        return true;
    }
    let bmin = scene.world_aabb_min[row];
    let bmax = scene.world_aabb_max[row];
    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let cz = 0.5 * (bmin[2] + bmax[2]);
    let hx = 0.5 * (bmax[0] - bmin[0]).abs();
    let hy = 0.5 * (bmax[1] - bmin[1]).abs();
    let hz = 0.5 * (bmax[2] - bmin[2]).abs();
    let radius = (hx * hx + hy * hy + hz * hz).sqrt();
    if !radius.is_finite() {
        return true;
    }
    let dx = cx - cfg.camera_pos[0];
    let dy = cy - cfg.camera_pos[1];
    let dz = cz - cfg.camera_pos[2];
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();
    if cfg.max_distance > 0.0 && (dist - radius) > cfg.max_distance {
        return false;
    }
    if cfg.min_solid_angle_rad > 0.0 && dist > radius {
        let angular_diam = (2.0 * radius) / dist.max(1e-3);
        if angular_diam < cfg.min_solid_angle_rad {
            return false;
        }
    }
    true
}

#[cfg(not(target_arch = "wasm32"))]
fn mesh_blas_geometry_size(
    mesh: &NativeMesh,
    slice: BlasSlice,
    max_primitives: u32,
    is_masked: bool,
) -> Option<(wgpu::BlasTriangleGeometrySizeDescriptor, u32)> {
    if mesh.topology != 0
        || slice.vertex_count < 3
        || mesh.vertex_stride < 12
        || (mesh.vertex_pos_offset % mesh.vertex_stride) != 0
    {
        return None;
    }
    let end_vertex = slice.first_vertex.checked_add(slice.vertex_count)?;
    if end_vertex > mesh.vertex_count {
        return None;
    }
    let min_vb_bytes = mesh
        .vertex_pos_offset
        .checked_add((end_vertex as u64).checked_mul(mesh.vertex_stride)?)?;
    if mesh.vb.size() < min_vb_bytes {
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

/// Native GPU acceleration structure owner for `WgpuKernelExecutor`.
#[cfg(not(target_arch = "wasm32"))]
pub struct SceneAccelerationState {
    blas_by_key: HashMap<BlasKey, CachedBlas>,
    tlas: Option<wgpu::Tlas>,
    tlas_capacity: u32,
    instance_buffer: Option<wgpu::Buffer>,
    instance_buffer_capacity: u32,
    triangle_buffer: Option<wgpu::Buffer>,
    triangle_buffer_capacity: u32,
    triangle_range_by_mesh: HashMap<u32, (u32, u32)>,
    total_triangle_count: u32,
    triangle_table_generation: u64,
    prev_worlds_by_object_id: HashMap<u32, [f32; 16]>,
    staged_worlds_by_object_id: Vec<(u32, [f32; 16])>,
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
    compacted_blas_count: u32,
    blas_generation: u64,
    last_built_blas_generation: u64,
    max_blas_builds_per_frame: usize,
    cull_config: SceneRtCullConfig,
    cull_dirty: bool,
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
            instance_buffer: None,
            instance_buffer_capacity: 0,
            triangle_buffer: None,
            triangle_buffer_capacity: 0,
            triangle_range_by_mesh: HashMap::new(),
            total_triangle_count: 0,
            triangle_table_generation: u64::MAX,
            prev_worlds_by_object_id: HashMap::new(),
            staged_worlds_by_object_id: Vec::new(),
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
            compacted_blas_count: 0,
            blas_generation: 0,
            last_built_blas_generation: 0,
            max_blas_builds_per_frame: DEFAULT_MAX_BLAS_BUILDS_PER_FRAME,
            cull_config: SceneRtCullConfig::default(),
            cull_dirty: false,
        }
    }

    pub fn set_cull_config(&mut self, config: SceneRtCullConfig) {
        self.cull_config = config;
        self.cull_dirty = true;
    }

    pub fn clear(&mut self) {
        self.blas_by_key.clear();
        self.tlas = None;
        self.tlas_capacity = 0;
        self.instance_buffer = None;
        self.instance_buffer_capacity = 0;
        self.triangle_buffer = None;
        self.triangle_buffer_capacity = 0;
        self.triangle_range_by_mesh.clear();
        self.total_triangle_count = 0;
        self.triangle_table_generation = u64::MAX;
        self.prev_worlds_by_object_id.clear();
        self.staged_worlds_by_object_id.clear();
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
        self.compacted_blas_count = 0;
        self.blas_generation = self.blas_generation.wrapping_add(1);
        self.last_built_blas_generation = 0;
        self.cull_dirty = false;
    }

    pub fn remove_mesh(&mut self, mesh_id: u32) {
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
        if removed_any {
            self.compacted_blas_count = self.compacted_blas_count.saturating_sub(removed_compacted);
            self.blas_generation = self.blas_generation.wrapping_add(1);
        }
    }

    pub fn stats(&self) -> SceneAccelStats {
        SceneAccelStats {
            blas_count: self.blas_by_key.len() as u32,
            compacted_blas_count: self.compacted_blas_count,
            tlas_instance_count: self.last_instance_count,
            triangle_count: self.total_triangle_count,
            instance_buffer_bytes: self.instance_buffer.as_ref().map_or(0, |b| b.size()),
            triangle_buffer_bytes: self.triangle_buffer.as_ref().map_or(0, |b| b.size()),
        }
    }

    pub fn tlas(&self) -> Option<&wgpu::Tlas> {
        self.tlas.as_ref()
    }

    pub fn instance_buffer(&self) -> Option<&wgpu::Buffer> {
        self.instance_buffer.as_ref()
    }

    pub fn triangle_buffer(&self) -> Option<&wgpu::Buffer> {
        self.triangle_buffer.as_ref()
    }

    pub fn has_pending_gpu_build(&self) -> bool {
        self.tlas_pending_build || !self.pending_blas_keys.is_empty()
    }

    /// Completes any ready non-blocking BLAS compactions on `queue`.
    fn finalize_ready_compactions(&mut self, queue: &wgpu::Queue) {
        for entry in self.blas_by_key.values_mut() {
            let ready = match &entry.compaction {
                CompactionState::Pending(flag) => {
                    flag.load(Ordering::Acquire) && entry.blas.ready_for_compaction()
                }
                _ => false,
            };
            if ready {
                let compacted = queue.compact_blas(&entry.blas);
                entry.blas = compacted;
                entry.compaction = CompactionState::Compacted;
                self.compacted_blas_count = self.compacted_blas_count.saturating_add(1);
                self.blas_generation = self.blas_generation.wrapping_add(1);
            }
        }
    }

    /// Rebuilds the packed GPU triangle face-normal storage buffer when mesh BLASes change.
    /// Returns `true` if `triangle_buffer` was newly allocated or resized.
    fn sync_triangle_buffer(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        meshes: &SlotVec<NativeMesh>,
    ) -> bool {
        if self.triangle_buffer.is_some() && self.triangle_table_generation == self.blas_generation
        {
            return false;
        }
        self.triangle_range_by_mesh.clear();
        self.scratch_triangle_bytes.clear();
        let mut cursor_tri = 0u32;

        // Deterministic deduplicated mesh_id ordering (multi-submesh meshes pack face normals once).
        let mut mesh_ids: Vec<u32> = self.blas_by_key.keys().map(|k| k.mesh_id).collect();
        mesh_ids.sort_unstable();
        mesh_ids.dedup();
        for mesh_id in mesh_ids {
            let Some(mesh) = meshes.get(&mesh_id) else {
                continue;
            };
            let Some(ref normals) = mesh.rt_face_normals else {
                continue;
            };
            let count = normals.len() as u32;
            self.triangle_range_by_mesh
                .insert(mesh_id, (cursor_tri, count));
            self.scratch_triangle_bytes.reserve(normals.len() * 16);
            for n in normals {
                for &f in n {
                    self.scratch_triangle_bytes
                        .extend_from_slice(&f.to_le_bytes());
                }
            }
            cursor_tri = cursor_tri.saturating_add(count);
        }

        if self.scratch_triangle_bytes.is_empty() {
            // Keep at least one valid unit normal so WGSL storage binding is always >= 16 bytes.
            for &f in &[0.0f32, 1.0, 0.0, 0.0] {
                self.scratch_triangle_bytes
                    .extend_from_slice(&f.to_le_bytes());
            }
        }

        let required_tris = cursor_tri.max(1).next_power_of_two().max(64);
        let mut reallocated = false;
        if self.triangle_buffer.is_none() || self.triangle_buffer_capacity < cursor_tri.max(1) {
            let byte_size = (required_tris as u64) * 16;
            self.triangle_buffer = Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("kernel.scene-accel.triangles"),
                size: byte_size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
            self.triangle_buffer_capacity = required_tris;
            reallocated = true;
        }
        if let Some(ref buf) = self.triangle_buffer {
            queue.write_buffer(buf, 0, &self.scratch_triangle_bytes);
        }
        self.total_triangle_count = cursor_tri;
        self.triangle_table_generation = self.blas_generation;
        reallocated
    }

    /// Stages BLAS creation, async compaction, triangle face normals, TLAS instances, and
    /// `SceneRtInstance` GPU buffer writes for the current frame. Returns `true` if any bound
    /// GPU handle (`tlas`, `instance_buffer`, `triangle_buffer`) was created or reallocated.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn stage_from_scene(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        meshes: &SlotVec<NativeMesh>,
        materials: &SlotVec<NativeMaterial>,
        textures: &HashMap<u32, NativeTex>,
        scene: &RetainedRenderScene,
        caps: RayQueryCaps,
    ) -> bool {
        self.pending_blas_keys.clear();
        let mut bindings_reallocated = false;

        // 0. Swap in any static BLASes whose async compaction has finished on GPU.
        self.finalize_ready_compactions(queue);

        let obj_count = scene.object_count();
        let max_tlas = (caps.max_tlas_instance_count as usize)
            .min(MAX_TLAS_CUSTOM_DATA)
            .max(1);

        // 1. Ensure BLAS exists (up to per-frame build budget) for visible, non-culled scene meshes/submeshes.
        let mut blas_builds_this_frame = 0usize;
        for row in 0..obj_count {
            let obj_flags = scene.obj_flags[row];
            if (obj_flags & OBJ_FLAG_VISIBLE) == 0 {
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
            let blas_key = slice.key;
            let is_masked = (obj_flags & OBJ_FLAG_MASKED) != 0;
            let needs_create_or_rebuild = match self.blas_by_key.get(&blas_key) {
                Some(entry) => {
                    entry.mesh_version != mesh.version
                        || entry.first_vertex != slice.first_vertex
                        || entry.vertex_count != slice.vertex_count
                        || entry.first_index != slice.first_index
                        || entry.index_count != slice.index_count
                        || entry.vertex_stride != mesh.vertex_stride
                        || entry.is_uint32_index != mesh.is_uint32_index
                        || entry.is_masked != is_masked
                        || !entry.built
                }
                None => true,
            };
            if !needs_create_or_rebuild {
                continue;
            }
            if blas_builds_this_frame >= self.max_blas_builds_per_frame {
                continue;
            }
            let Some((size_desc, _)) =
                mesh_blas_geometry_size(mesh, slice, caps.max_blas_primitive_count, is_masked)
            else {
                if let Some(removed) = self.blas_by_key.remove(&blas_key) {
                    if matches!(removed.compaction, CompactionState::Compacted) {
                        self.compacted_blas_count = self.compacted_blas_count.saturating_sub(1);
                    }
                    self.blas_generation = self.blas_generation.wrapping_add(1);
                }
                continue;
            };
            let is_dynamic_mesh = mesh.version > 1;
            let needs_new_blas_object = match self.blas_by_key.get(&blas_key) {
                Some(entry) => {
                    entry.first_vertex != slice.first_vertex
                        || entry.vertex_count != slice.vertex_count
                        || entry.first_index != slice.first_index
                        || entry.index_count != slice.index_count
                        || entry.is_uint32_index != mesh.is_uint32_index
                        || entry.vertex_stride != mesh.vertex_stride
                        || entry.is_masked != is_masked
                        || (is_dynamic_mesh
                            && !matches!(entry.compaction, CompactionState::NotEligible))
                }
                None => true,
            };
            if needs_new_blas_object {
                if let Some(prev) = self.blas_by_key.get(&blas_key) {
                    if matches!(prev.compaction, CompactionState::Compacted) {
                        self.compacted_blas_count = self.compacted_blas_count.saturating_sub(1);
                    }
                }
                let blas_flags = if is_dynamic_mesh {
                    wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD
                } else {
                    wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE
                        | wgpu::AccelerationStructureFlags::ALLOW_COMPACTION
                };
                let blas = device.create_blas(
                    &wgpu::CreateBlasDescriptor {
                        label: Some("kernel.scene-accel.blas"),
                        flags: blas_flags,
                        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
                    },
                    wgpu::BlasGeometrySizeDescriptors::Triangles {
                        descriptors: vec![size_desc.clone()],
                    },
                );
                self.blas_by_key.insert(
                    blas_key,
                    CachedBlas {
                        blas,
                        size_desc,
                        mesh_version: mesh.version,
                        vertex_stride: mesh.vertex_stride,
                        first_vertex: slice.first_vertex,
                        vertex_count: slice.vertex_count,
                        first_index: slice.first_index,
                        index_count: slice.index_count,
                        submesh_tri_offset: slice.submesh_tri_offset,
                        submesh_tri_count: slice.submesh_tri_count,
                        is_uint32_index: mesh.is_uint32_index,
                        is_masked,
                        built: false,
                        compaction: if is_dynamic_mesh {
                            CompactionState::NotEligible
                        } else {
                            CompactionState::Idle
                        },
                    },
                );
            } else if let Some(entry) = self.blas_by_key.get_mut(&blas_key) {
                entry.size_desc = size_desc;
                entry.mesh_version = mesh.version;
                entry.built = false;
            }
            if !self.pending_blas_keys.contains(&blas_key) {
                self.pending_blas_keys.push(blas_key);
                blas_builds_this_frame += 1;
                self.blas_generation = self.blas_generation.wrapping_add(1);
            }
        }

        // 2. Sync packed GPU triangle face-normal storage buffer when BLAS table changed.
        if self.sync_triangle_buffer(device, queue, meshes) {
            bindings_reallocated = true;
        }

        // 3. Determine whether TLAS and/or instance storage buffer need updating.
        let scene_changed = !self.initialized
            || self.cull_dirty
            || scene.epoch != self.last_scene_epoch
            || scene.revision != self.last_scene_revision;
        let blas_changed = self.blas_generation != self.last_built_blas_generation;
        let need_tlas_rebuild = scene_changed || blas_changed || self.tlas.is_none();
        let need_instance_upload =
            need_tlas_rebuild || self.had_motion_last_frame || self.instance_buffer.is_none();

        let mut active_count = 0usize;
        if need_tlas_rebuild || need_instance_upload {
            for row in 0..obj_count {
                if active_count >= max_tlas {
                    break;
                }
                if (scene.obj_flags[row] & OBJ_FLAG_VISIBLE) == 0 {
                    continue;
                }
                if !passes_tlas_cull(scene, row, &self.cull_config) {
                    continue;
                }
                let mesh_id = scene.mesh_ids[row];
                let Some(mesh) = meshes.get(&mesh_id) else {
                    continue;
                };
                let blas_key = resolve_row_blas_slice(scene, mesh, mesh_id, row).key;
                if let Some(entry) = self.blas_by_key.get(&blas_key) {
                    if entry.built || self.pending_blas_keys.contains(&blas_key) {
                        active_count += 1;
                    }
                }
            }
        }

        // 4. Ensure TLAS & SceneRtInstance storage buffer capacities (power-of-2, min 64).
        let required_cap = (active_count as u32)
            .max(MIN_TLAS_CAPACITY)
            .next_power_of_two()
            .min(max_tlas as u32)
            .max(1);

        if self.tlas.is_none() || self.tlas_capacity < (active_count as u32) {
            self.tlas = Some(device.create_tlas(&wgpu::CreateTlasDescriptor {
                label: Some("kernel.scene-accel.tlas"),
                max_instances: required_cap,
                flags: wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            }));
            self.tlas_capacity = required_cap;
            bindings_reallocated = true;
            self.tlas_pending_build = true;
        }

        if self.instance_buffer.is_none() || self.instance_buffer_capacity < (active_count as u32) {
            let byte_size = (required_cap as u64) * (SCENE_RT_INSTANCE_STRIDE_BYTES as u64);
            self.instance_buffer = Some(crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("kernel.scene-accel.instances"),
                size: byte_size,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
            self.instance_buffer_capacity = required_cap;
            bindings_reallocated = true;
        }

        if !need_tlas_rebuild && !need_instance_upload {
            self.tlas_pending_build = false;
            return bindings_reallocated;
        }

        // 5. Populate TLAS slots and 208-byte SceneRtInstance storage buffer.
        self.scratch_instance_bytes.clear();
        self.scratch_instance_bytes
            .reserve(active_count * SCENE_RT_INSTANCE_STRIDE_BYTES);
        self.staged_worlds_by_object_id.clear();
        self.staged_worlds_by_object_id.reserve(active_count);

        let mut any_motion = false;
        let mut slot = 0usize;
        if let Some(ref mut tlas) = self.tlas {
            let cap = tlas.get().len();
            for row in 0..obj_count {
                if slot >= cap || slot >= max_tlas {
                    break;
                }
                let obj_flags = scene.obj_flags[row];
                if (obj_flags & OBJ_FLAG_VISIBLE) == 0 {
                    continue;
                }
                if !passes_tlas_cull(scene, row, &self.cull_config) {
                    continue;
                }
                let mesh_id = scene.mesh_ids[row];
                let Some(mesh) = meshes.get(&mesh_id) else {
                    continue;
                };
                let blas_key = resolve_row_blas_slice(scene, mesh, mesh_id, row).key;
                let Some(blas_entry) = self.blas_by_key.get(&blas_key) else {
                    continue;
                };
                if !blas_entry.built && !self.pending_blas_keys.contains(&blas_key) {
                    continue;
                }
                let object_id = scene.object_ids[row];
                let material_id = scene.material_ids[row];
                let world = scene.transforms[row];
                let prev_world = self
                    .prev_worlds_by_object_id
                    .get(&object_id)
                    .copied()
                    .unwrap_or(world);
                if prev_world != world {
                    any_motion = true;
                }
                self.staged_worlds_by_object_id.push((object_id, world));

                let rt_mask = if (obj_flags & OBJ_FLAG_TRANSPARENT) != 0 {
                    RT_INSTANCE_MASK_TRANSPARENT
                } else if (obj_flags & OBJ_FLAG_MASKED) != 0 {
                    RT_INSTANCE_MASK_MASKED
                } else {
                    RT_INSTANCE_MASK_OPAQUE
                };
                if need_tlas_rebuild || bindings_reallocated {
                    tlas[slot] = Some(wgpu::TlasInstance::new(
                        &blas_entry.blas,
                        mat4_col_to_tlas_row3x4(&world),
                        slot as u32,
                        rt_mask,
                    ));
                }

                let (albedo_roughness, emissive_metallic, mat_flags) =
                    extract_material_rt_surface(scene, materials, textures, material_id);
                let (mesh_first_tri, mesh_tri_count) = self
                    .triangle_range_by_mesh
                    .get(&mesh_id)
                    .copied()
                    .unwrap_or((0, 0));
                let first_tri = mesh_first_tri.saturating_add(blas_entry.submesh_tri_offset);
                let tri_count = blas_entry
                    .submesh_tri_count
                    .min(mesh_tri_count.saturating_sub(blas_entry.submesh_tri_offset));

                push_rt_instance_bytes(
                    &mut self.scratch_instance_bytes,
                    &world,
                    &prev_world,
                    [row as u32, object_id, mesh_id, material_id],
                    [
                        scene.layer_masks[row],
                        obj_flags,
                        scene.submesh_start[row] as u32,
                        scene.submesh_count[row] as u32,
                    ],
                    albedo_roughness,
                    emissive_metallic,
                    [first_tri, tri_count, mat_flags, 0],
                );
                slot += 1;
            }
            if need_tlas_rebuild || bindings_reallocated {
                for empty_slot in slot..cap {
                    tlas[empty_slot] = None;
                }
                self.tlas_pending_build = true;
            }
        }

        if let Some(ref buf) = self.instance_buffer {
            if !self.scratch_instance_bytes.is_empty() {
                queue.write_buffer(buf, 0, &self.scratch_instance_bytes);
            }
        }

        self.had_motion_last_frame = any_motion;
        self.has_staged_submit = true;
        self.initialized = true;
        self.cull_dirty = false;
        self.last_scene_epoch = scene.epoch;
        self.last_scene_revision = scene.revision;
        self.last_instance_count = slot as u32;
        self.last_built_blas_generation = self.blas_generation;

        bindings_reallocated
    }

    /// Encodes all pending BLAS and TLAS builds into `encoder` before compute/render passes.
    pub(crate) fn encode_pending_builds(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        meshes: &SlotVec<NativeMesh>,
    ) {
        if !self.has_pending_gpu_build() {
            return;
        }
        let mut blas_entries: Vec<wgpu::BlasBuildEntry<'_>> =
            Vec::with_capacity(self.pending_blas_keys.len());
        for &blas_key in &self.pending_blas_keys {
            let (Some(cached), Some(mesh)) = (
                self.blas_by_key.get(&blas_key),
                meshes.get(&blas_key.mesh_id),
            ) else {
                continue;
            };
            let geom = wgpu::BlasTriangleGeometry {
                size: &cached.size_desc,
                vertex_buffer: &mesh.vb,
                first_vertex: cached.first_vertex.saturating_add(if cached.vertex_stride > 0 { (mesh.vertex_pos_offset / cached.vertex_stride) as u32 } else { 0 }),
                vertex_stride: cached.vertex_stride,
                index_buffer: if cached.index_count > 0 {
                    mesh.ib.as_ref()
                } else {
                    None
                },
                first_index: if cached.index_count > 0 {
                    Some(cached.first_index)
                } else {
                    None
                },
                transform_buffer: None,
                transform_buffer_offset: None,
            };
            blas_entries.push(wgpu::BlasBuildEntry {
                blas: &cached.blas,
                geometry: wgpu::BlasGeometries::TriangleGeometries(vec![geom]),
            });
        }
        let tlas_opt = if self.tlas_pending_build {
            self.tlas.as_ref()
        } else {
            None
        };
        if !blas_entries.is_empty() || tlas_opt.is_some() {
            encoder.build_acceleration_structures(blas_entries.iter(), tlas_opt.into_iter());
        }
        for &blas_key in &self.pending_blas_keys {
            if let Some(cached) = self.blas_by_key.get_mut(&blas_key) {
                cached.built = true;
            }
        }
        self.pending_blas_keys.clear();
        self.tlas_pending_build = false;
    }

    /// Advances `prev_world` motion history and kicks off bounded non-blocking BLAS compaction
    /// preparations AFTER the frame's command buffer has been submitted to the GPU queue.
    pub fn mark_frame_submitted(&mut self) {
        if self.has_staged_submit {
            self.prev_worlds_by_object_id.clear();
            for &(object_id, world) in &self.staged_worlds_by_object_id {
                self.prev_worlds_by_object_id.insert(object_id, world);
            }
            self.has_staged_submit = false;
        }
        let mut preps_started = 0usize;
        for entry in self.blas_by_key.values_mut() {
            if preps_started >= MAX_COMPACTION_PREPS_PER_FRAME {
                break;
            }
            if entry.built && matches!(entry.compaction, CompactionState::Idle) {
                let flag = Arc::new(AtomicBool::new(false));
                let flag_cb = Arc::clone(&flag);
                entry.blas.prepare_compaction_async(move |res| {
                    if res.is_ok() {
                        flag_cb.store(true, Ordering::Release);
                    }
                });
                entry.compaction = CompactionState::Pending(flag);
                preps_started += 1;
            }
        }
    }
}

/// Zero-overhead stub on wasm32 where hardware Ray Query is unavailable.
#[cfg(target_arch = "wasm32")]
#[derive(Default)]
pub struct SceneAccelerationState;

#[cfg(target_arch = "wasm32")]
impl SceneAccelerationState {
    pub fn new() -> Self {
        Self
    }
    pub fn set_cull_config(&mut self, _config: SceneRtCullConfig) {}
    pub fn clear(&mut self) {}
    pub fn remove_mesh(&mut self, _mesh_id: u32) {}
    pub fn stats(&self) -> SceneAccelStats {
        SceneAccelStats::default()
    }
    pub fn has_pending_gpu_build(&self) -> bool {
        false
    }
    pub fn mark_frame_submitted(&mut self) {}
}

/// Decodes a 32-bit `tangentFrame32` word (`oct11x2 + diamond9 + bit-31 handedness`) into
/// orthonormal `(normal_xyz, tangent_xyzw)` matching `packages/geometry/src/tangent-frame32.ts`
/// and `TANGENT_FRAME32_WGSL`.
pub fn decode_tangent_frame32(word: u32) -> ([f32; 3], [f32; 4]) {
    let mut nx = ((word & 2047) as f32 / 2047.0) * 2.0 - 1.0;
    let mut ny = (((word >> 11) & 2047) as f32 / 2047.0) * 2.0 - 1.0;
    let mut nz = 1.0 - nx.abs() - ny.abs();
    let fold = (-nz).max(0.0);
    nx += if nx >= 0.0 { -fold } else { fold };
    ny += if ny >= 0.0 { -fold } else { fold };
    let inv = 1.0 / (nx * nx + ny * ny + nz * nz).sqrt().max(1e-12);
    nx *= inv;
    ny *= inv;
    nz *= inv;
    let sign = if nz >= 0.0 { 1.0f32 } else { -1.0f32 };
    let a = -1.0 / (sign + nz);
    let b = nx * ny * a;
    let ax = 1.0 + sign * nx * nx * a;
    let ay = sign * b;
    let az = -sign * nx;
    let bx = b;
    let by = sign + ny * ny * a;
    let bz = -ny;
    let diamond = ((word >> 22) & 511) as f32 / 512.0;
    let x = if diamond < 0.5 {
        1.0 - 4.0 * diamond
    } else {
        4.0 * diamond - 3.0
    };
    let y = (1.0 - x.abs()) * if diamond < 0.5 { 1.0 } else { -1.0 };
    let scale = 1.0 / (x * x + y * y).sqrt().max(1e-12);
    let tx = (ax * x + bx * y) * scale;
    let ty = (ay * x + by * y) * scale;
    let tz = (az * x + bz * y) * scale;
    let tw = if (word >> 31) != 0 { -1.0 } else { 1.0 };
    ([nx, ny, nz], [tx, ty, tz, tw])
}

/// Re-interleaves a split-stream mesh buffer (including Wave E 5-Stream `24 B/vtx` static and
/// `36 B/vtx` skinned `tangentFrame32` layouts) into canonical 48-byte `[pos(3), normal(3), uv0(2), tangent(4)]`
/// surface rows for HWRT / native surface parity inspection.
pub fn reinterleave_split_streams_to_standard_48b(
    vertex_bytes: &[u8],
    vertex_count: u32,
    streams: &[crate::types::NativeMeshVertexStreamDesc],
) -> Option<Vec<[f32; 12]>> {
    if vertex_count == 0 || streams.is_empty() {
        return None;
    }
    let n = vertex_count as usize;
    let mut rows = vec![[0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]; n];
    let read_f32 = |off: usize| -> Option<f32> {
        vertex_bytes
            .get(off..off + 4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let read_u32 = |off: usize| -> Option<u32> {
        vertex_bytes
            .get(off..off + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let mut saw_position = false;
    for stream in streams {
        let s_off = stream.offset as usize;
        let stride = stream.array_stride as usize;
        if stride == 0 {
            continue;
        }
        for attr in &stream.attributes {
            let a_off = attr.offset as usize;
            match attr.shader_location {
                0 if attr.format.starts_with("float32x3") || attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[0] = read_f32(base)?;
                        row[1] = read_f32(base + 4)?;
                        row[2] = read_f32(base + 8)?;
                    }
                    saw_position = true;
                }
                1 if attr.format.starts_with("float32x3") || attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[3] = read_f32(base)?;
                        row[4] = read_f32(base + 4)?;
                        row[5] = read_f32(base + 8)?;
                    }
                }
                2 if attr.format.starts_with("float32x2") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[6] = read_f32(base)?;
                        row[7] = read_f32(base + 4)?;
                    }
                }
                3 if attr.format.starts_with("float32x4") => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        row[8] = read_f32(base)?;
                        row[9] = read_f32(base + 4)?;
                        row[10] = read_f32(base + 8)?;
                        row[11] = read_f32(base + 12)?;
                    }
                }
                14 if attr.format == "uint32" => {
                    for (vi, row) in rows.iter_mut().enumerate() {
                        let base = s_off + vi * stride + a_off;
                        let (nrm, tan) = decode_tangent_frame32(read_u32(base)?);
                        row[3] = nrm[0];
                        row[4] = nrm[1];
                        row[5] = nrm[2];
                        row[8] = tan[0];
                        row[9] = tan[1];
                        row[10] = tan[2];
                        row[11] = tan[3];
                    }
                }
                _ => {}
            }
        }
    }
    if saw_position {
        Some(rows)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{NativeMeshVertexStreamDesc, NativeVertexAttribute};

    fn encode_tf32_for_test(n: [f32; 3], t: [f32; 3], h: f32) -> u32 {
        let nl = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
        let (mut nx, mut ny, mut nz) = (n[0] / nl, n[1] / nl, n[2] / nl);
        let proj = nx * t[0] + ny * t[1] + nz * t[2];
        let (tx, ty, tz) = (t[0] - nx * proj, t[1] - ny * proj, t[2] - nz * proj);
        let l1 = nx.abs() + ny.abs() + nz.abs();
        let (mut u, mut v) = (nx / l1, ny / l1);
        if nz < 0.0 {
            let prev = u;
            u = (1.0 - v.abs()) * if prev >= 0.0 { 1.0 } else { -1.0 };
            v = (1.0 - prev.abs()) * if v >= 0.0 { 1.0 } else { -1.0 };
        }
        let qu = ((u * 0.5 + 0.5) * 2047.0).round().clamp(0.0, 2047.0) as u32;
        let qv = ((v * 0.5 + 0.5) * 2047.0).round().clamp(0.0, 2047.0) as u32;
        nx = (qu as f32 / 2047.0) * 2.0 - 1.0;
        ny = (qv as f32 / 2047.0) * 2.0 - 1.0;
        nz = 1.0 - nx.abs() - ny.abs();
        let fold = (-nz).max(0.0);
        nx += if nx >= 0.0 { -fold } else { fold };
        ny += if ny >= 0.0 { -fold } else { fold };
        let inv = 1.0 / (nx * nx + ny * ny + nz * nz).sqrt();
        nx *= inv;
        ny *= inv;
        nz *= inv;
        let sign = if nz >= 0.0 { 1.0 } else { -1.0 };
        let a = -1.0 / (sign + nz);
        let b = nx * ny * a;
        let x = tx * (1.0 + sign * nx * nx * a) + ty * sign * b - tz * sign * nx;
        let y = tx * b + ty * (sign + ny * ny * a) - tz * ny;
        let len = x.abs() + y.abs();
        let diamond = if y >= 0.0 {
            (1.0 - x / len) * 0.25
        } else {
            (3.0 + x / len) * 0.25
        };
        let qt = ((diamond * 512.0).round() as u32) & 511;
        qu | (qv << 11) | (qt << 22) | if h < 0.0 { 0x8000_0000 } else { 0 }
    }

    #[test]
    fn five_stream_24b_tangent_frame32_matches_48b_face_normals_and_surface_frame() {
        let positions = [[0.0f32, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        let uvs = [[0.0f32, 0.0], [1.0, 0.0], [0.0, 1.0]];
        let normal = [0.0f32, 0.0, 1.0];
        let tangent = [1.0f32, 0.0, 0.0];
        let tf_word = encode_tf32_for_test(normal, tangent, -1.0);

        let mut split_24b = Vec::with_capacity(3 * 24);
        for p in &positions {
            for c in p {
                split_24b.extend_from_slice(&c.to_le_bytes());
            }
        }
        for uv in &uvs {
            for c in uv {
                split_24b.extend_from_slice(&c.to_le_bytes());
            }
        }
        for _ in 0..3 {
            split_24b.extend_from_slice(&tf_word.to_le_bytes());
        }
        assert_eq!(split_24b.len(), 72);

        let streams = vec![
            NativeMeshVertexStreamDesc {
                offset: 0,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 0,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 36,
                size: 24,
                array_stride: 8,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x2".to_owned(),
                    offset: 0,
                    shader_location: 2,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 60,
                size: 12,
                array_stride: 4,
                attributes: vec![NativeVertexAttribute {
                    format: "uint32".to_owned(),
                    offset: 0,
                    shader_location: 14,
                }],
            },
        ];

        let rows = reinterleave_split_streams_to_standard_48b(&split_24b, 3, &streams)
            .expect("reinterleave 24B 5-stream");
        assert_eq!(rows.len(), 3);
        for vi in 0..3 {
            assert_eq!(&rows[vi][0..3], &positions[vi]);
            assert_eq!(&rows[vi][6..8], &uvs[vi]);
            let n_dot = rows[vi][3] * normal[0] + rows[vi][4] * normal[1] + rows[vi][5] * normal[2];
            let t_dot =
                rows[vi][8] * tangent[0] + rows[vi][9] * tangent[1] + rows[vi][10] * tangent[2];
            assert!(n_dot > 0.999, "decoded normal dot={n_dot}");
            assert!(t_dot > 0.999, "decoded tangent dot={t_dot}");
            assert_eq!(rows[vi][11], -1.0);
        }

        #[cfg(not(target_arch = "wasm32"))]
        {
            let mut interleaved_48b = Vec::with_capacity(3 * 48);
            for row in &rows {
                for f in row {
                    interleaved_48b.extend_from_slice(&f.to_le_bytes());
                }
            }
            let idx = [0u32, 1, 2];
            let fn_split =
                compute_mesh_face_normals_at(&split_24b, 3, 0, 12, Some(&idx), 0).expect("split fn");
            let fn_48b =
                compute_mesh_face_normals(&interleaved_48b, 3, 48, Some(&idx), 0).expect("48b fn");
            assert_eq!(fn_split.len(), 1);
            for k in 0..4 {
                assert!((fn_split[0][k] - fn_48b[0][k]).abs() < 1e-6);
            }
            assert!((fn_split[0][2] - 1.0).abs() < 1e-6);
            assert!((fn_split[0][3] - 2.0).abs() < 1e-6);
        }
    }
}
