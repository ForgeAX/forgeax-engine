//! Zero-copy C-ABI WASM exports for:
//! - Arena-managed 16-bin SAH `TriangleBvh` (`query/tri_bvh.rs`)
//! - Exact orthographic hidden-line removal (`drawing/hlr.rs`)
//! - 2D anti-aliased rasterizer, supersampled box downsampler, and silhouette IoU (`drawing/raster.rs`)
//!
//! Status convention for domain-fallible `-> i32` exports:
//! - `0`: succeeded (`rt.last_blob` or `out_ptr` holds output)
//! - `1`: domain/validation/budget error (`rt.last_blob` holds structured error JSON)
//! - `< 0`: kernel/FFI error (`rt.last_error_*` holds `KernelError`)

use crate::ffi::{BinReader, BinWriter, input_slice, output_slice};
use std::cell::UnsafeCell;
#[cfg(feature = "drawing")]
use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::{Arena, Handle};
#[cfg(feature = "drawing")]
use forgeax_modeling_kernel::drawing::hlr::{
    mesh_view_lines, without_covered, HlrLine, ViewFrame, ViewLinesOptions, HLR_WORK_LIMIT,
};
#[cfg(feature = "drawing")]
use forgeax_modeling_kernel::drawing::raster::{
    downsample, fill_disk, fill_rings, mask_fill, mask_iou, mesh_silhouette_iou, perspective_iou,
    projected_faces, stroke_polyline, stroke_ring, MaskGrid, MaskIoU, PerspectiveView, Rgba,
};
#[cfg(feature = "drawing")]
use forgeax_modeling_kernel::drawing::DrawingError;
use forgeax_modeling_kernel::error::KernelError;
use forgeax_modeling_kernel::query::tri_bvh::{
    NearestPoint, RayHit, RayQuery, SurfaceNearestHit, TriangleBvh, VisibilityQuery,
};

use crate::{kernel_status, RT};

// ---- Wire Flag Constants ------------------------------------------------------------------

const FLAG_BVH_MEDIAN: u32 = 1 << 0;
const FLAG_BVH_FLAT_TRIANGLES: u32 = 1 << 1;
const FLAG_BVH_POSITIONS_F32: u32 = 1 << 2;

const FLAG_RAY_ANY_HIT: u32 = 1 << 0;
const FLAG_RAY_CULL_BACKFACE: u32 = 1 << 1;
const FLAG_RAY_HAS_MIN_T: u32 = 1 << 2;

const FLAG_NEAREST_REF_NORMALS: u32 = 1 << 0;

const FLAG_VISIBILITY_RECORD_SEEN: u32 = 1 << 0;

#[cfg(feature = "drawing")]
const FLAG_HLR_SHARP: u32 = 1 << 0;

#[cfg(feature = "drawing")]
const FLAG_STROKE_CLOSED: u32 = 1 << 0;
#[cfg(feature = "drawing")]
const FLAG_STROKE_HAS_DASH: u32 = 1 << 1;

// ---- Thread-Local TriangleBvh Arena -------------------------------------------------------

struct BvhArenaCell(UnsafeCell<Arena<TriangleBvh>>);

impl BvhArenaCell {
    fn new() -> Self {
        Self(UnsafeCell::new(Arena::new()))
    }

    #[inline]
    fn borrow(&self) -> &Arena<TriangleBvh> {
        // SAFETY: WASM exports never re-enter.
        unsafe { &*self.0.get() }
    }

    #[inline]
    fn borrow_mut(&self) -> &mut Arena<TriangleBvh> {
        // SAFETY: WASM exports never re-enter.
        unsafe { &mut *self.0.get() }
    }
}

thread_local! {
    static TRI_BVH_ARENA: BvhArenaCell = BvhArenaCell::new();
}

// ---- Low-Level Memory & Codec Helpers -----------------------------------------------------

#[inline]
fn malformed(field: &'static str) -> KernelError {
    KernelError::invalid_value(field, "malformed binary payload")
}

#[cfg(feature = "drawing")]
fn write_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(feature = "drawing")]
fn encode_drawing_error_json(err: &DrawingError) -> Vec<u8> {
    let mut out = String::with_capacity(128);
    out.push_str("{\"code\":");
    write_json_str(&mut out, err.code.as_str());
    out.push_str(",\"expected\":");
    write_json_str(&mut out, &err.expected);
    out.push_str(",\"detail\":");
    out.push_str(&err.detail_json);
    out.push_str(",\"hint\":");
    match &err.hint {
        Some(h) => write_json_str(&mut out, h),
        None => out.push_str("null"),
    }
    out.push('}');
    out.into_bytes()
}

fn write_ray_hit(out_ptr: u32, hit: RayHit) {
    let mut buf = [0u8; 80];
    buf[0..4].copy_from_slice(&hit.tri_index.to_le_bytes());
    buf[4..8].copy_from_slice(&0u32.to_le_bytes());
    let vals = [
        hit.t,
        hit.u,
        hit.v,
        hit.point[0],
        hit.point[1],
        hit.point[2],
        hit.normal[0],
        hit.normal[1],
        hit.normal[2],
    ];
    for (k, v) in vals.iter().enumerate() {
        buf[8 + k * 8..16 + k * 8].copy_from_slice(&v.to_le_bytes());
    }
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out_ptr as *mut u8, 80);
    }
}

fn push_ray_hit_opt(w: &mut BinWriter, hit: Option<RayHit>) {
    match hit {
        Some(h) => {
            w.push_i32(h.tri_index as i32);
            w.push_u32(1);
            w.push_f64(h.t);
            w.push_f64(h.u);
            w.push_f64(h.v);
            w.push_f64(h.point[0]);
            w.push_f64(h.point[1]);
            w.push_f64(h.point[2]);
            w.push_f64(h.normal[0]);
            w.push_f64(h.normal[1]);
            w.push_f64(h.normal[2]);
        }
        None => {
            w.push_i32(-1);
            w.push_u32(0);
            for _ in 0..9 {
                w.push_f64(0.0);
            }
        }
    }
}

fn write_nearest(out_ptr: u32, nr: NearestPoint) {
    let mut buf = [0u8; 56];
    buf[0..4].copy_from_slice(&nr.tri_index.to_le_bytes());
    buf[4..8].copy_from_slice(&0u32.to_le_bytes());
    let vals = [nr.dist2, nr.u, nr.v, nr.point[0], nr.point[1], nr.point[2]];
    for (k, v) in vals.iter().enumerate() {
        buf[8 + k * 8..16 + k * 8].copy_from_slice(&v.to_le_bytes());
    }
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out_ptr as *mut u8, 56);
    }
}

fn push_nearest_opt(w: &mut BinWriter, nr: Option<NearestPoint>) {
    match nr {
        Some(q) => {
            w.push_i32(q.tri_index as i32);
            w.push_u32(1);
            w.push_f64(q.dist2);
            w.push_f64(q.u);
            w.push_f64(q.v);
            w.push_f64(q.point[0]);
            w.push_f64(q.point[1]);
            w.push_f64(q.point[2]);
        }
        None => {
            w.push_i32(-1);
            w.push_u32(0);
            for _ in 0..6 {
                w.push_f64(0.0);
            }
        }
    }
}

#[cfg(feature = "drawing")]
fn write_mask_iou(out_ptr: u32, res: MaskIoU) {
    let mut buf = [0u8; 24];
    buf[0..8].copy_from_slice(&res.iou.to_le_bytes());
    buf[8..16].copy_from_slice(&(res.only_a as f64).to_le_bytes());
    buf[16..24].copy_from_slice(&(res.only_b as f64).to_le_bytes());
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out_ptr as *mut u8, 24);
    }
}

fn read_f64_vec(ptr: u32, len: u32, field: &'static str) -> Result<Vec<f64>, KernelError> {
    let count = len as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr == 0 {
        return Err(KernelError::invalid_value(field, "null pointer with non-zero length"));
    }
    let byte_len = count
        .checked_mul(8)
        .ok_or_else(|| KernelError::invalid_value(field, "byte length overflow"))?;
    let raw = unsafe { input_slice::<u8>(ptr, byte_len) };
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(8) {
        out.push(f64::from_le_bytes([
            ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7],
        ]));
    }
    Ok(out)
}

fn read_f32_as_f64_vec(ptr: u32, len: u32, field: &'static str) -> Result<Vec<f64>, KernelError> {
    let count = len as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr == 0 {
        return Err(KernelError::invalid_value(field, "null pointer with non-zero length"));
    }
    let byte_len = count
        .checked_mul(4)
        .ok_or_else(|| KernelError::invalid_value(field, "byte length overflow"))?;
    let raw = unsafe { input_slice::<u8>(ptr, byte_len) };
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(4) {
        out.push(f32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]) as f64);
    }
    Ok(out)
}

fn read_u32_vec(ptr: u32, len: u32, field: &'static str) -> Result<Vec<u32>, KernelError> {
    let count = len as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr == 0 {
        return Err(KernelError::invalid_value(field, "null pointer with non-zero length"));
    }
    let byte_len = count
        .checked_mul(4)
        .ok_or_else(|| KernelError::invalid_value(field, "byte length overflow"))?;
    let raw = unsafe { input_slice::<u8>(ptr, byte_len) };
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(4) {
        out.push(u32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
    }
    Ok(out)
}

fn read_i32_vec(ptr: u32, len: u32, field: &'static str) -> Result<Vec<i32>, KernelError> {
    let count = len as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    if ptr == 0 {
        return Err(KernelError::invalid_value(field, "null pointer with non-zero length"));
    }
    let byte_len = count
        .checked_mul(4)
        .ok_or_else(|| KernelError::invalid_value(field, "byte length overflow"))?;
    let raw = unsafe { input_slice::<u8>(ptr, byte_len) };
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(4) {
        out.push(i32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]));
    }
    Ok(out)
}

fn read_points3_vec(ptr: u32, pt_count: u32, field: &'static str) -> Result<Vec<[f64; 3]>, KernelError> {
    let count = pt_count as usize;
    if count == 0 {
        return Ok(Vec::new());
    }
    let floats = pt_count
        .checked_mul(3)
        .ok_or_else(|| KernelError::invalid_value(field, "point count overflow"))?;
    let raw = read_f64_vec(ptr, floats, field)?;
    let mut out = Vec::with_capacity(count);
    for ch in raw.chunks_exact(3) {
        out.push([ch[0], ch[1], ch[2]]);
    }
    Ok(out)
}

fn push_surface_nearest_hit(w: &mut BinWriter, hit: SurfaceNearestHit) {
    w.push_i32(hit.tri_index);
    w.push_i32(hit.group);
    w.push_f64(hit.dist);
    w.push_f64(hit.point[0]);
    w.push_f64(hit.point[1]);
    w.push_f64(hit.point[2]);
    w.push_f64(hit.normal[0]);
    w.push_f64(hit.normal[1]);
    w.push_f64(hit.normal[2]);
}

// ---- 1. Standalone SAH TriangleBvh Arena Exports ------------------------------------------

#[no_mangle]
pub extern "C" fn mk_tri_bvh_live_count() -> u32 {
    TRI_BVH_ARENA.with(|arena| arena.borrow().live_count() as u32)
}

/// Build an arena-managed 16-bin SAH `TriangleBvh`.
///
/// `flags`:
/// - bit 0 (`1`): median splits instead of SAH
/// - bit 1 (`2`): flat triangle vertices (`pos_len = triangles * 9`, `idx_len` ignored)
/// - bit 2 (`4`): `pos_ptr` holds `f32` values instead of `f64`
///
/// Returns non-zero handle on success, or `0` on error.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_create(
    pos_ptr: u32,
    pos_len: u32,
    idx_ptr: u32,
    idx_len: u32,
    flags: u32,
) -> u64 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    let build = || -> Result<TriangleBvh, KernelError> {
        if (flags & !(FLAG_BVH_MEDIAN | FLAG_BVH_FLAT_TRIANGLES | FLAG_BVH_POSITIONS_F32)) != 0 {
            return Err(KernelError::invalid_value("flags", "unknown tri_bvh flags"));
        }
        let median = (flags & FLAG_BVH_MEDIAN) != 0;
        let flat = (flags & FLAG_BVH_FLAT_TRIANGLES) != 0;
        let is_f32 = (flags & FLAG_BVH_POSITIONS_F32) != 0;
        let positions = if is_f32 {
            read_f32_as_f64_vec(pos_ptr, pos_len, "positions")?
        } else {
            read_f64_vec(pos_ptr, pos_len, "positions")?
        };
        let bvh = if flat {
            TriangleBvh::from_flat_triangles(&positions, median)
        } else {
            let indices = read_u32_vec(idx_ptr, idx_len, "indices")?;
            TriangleBvh::new(positions, indices, median)
        };
        bvh.map_err(|e| KernelError::invalid_value(e.field, e.message))
    };
    match build() {
        Ok(bvh) => TRI_BVH_ARENA.with(|arena| arena.borrow_mut().insert(bvh).0),
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn mk_tri_bvh_dispose(handle: u64) -> i32 {
    TRI_BVH_ARENA.with(|arena| {
        if arena.borrow_mut().remove(Handle(handle)).is_some() {
            0
        } else {
            -1
        }
    })
}

/// Write `[nodes: u64, triangles: u64, visits: u64]` (24 bytes) to `out_u64_ptr`.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_info(handle: u64, out_u64_ptr: u32) -> i32 {
    if out_u64_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let info = TRI_BVH_ARENA.with(|arena| {
        arena
            .borrow()
            .get(Handle(handle))
            .map(|b| [b.nodes() as u64, b.triangle_count() as u64, b.visits()])
    });
    let Some(vals) = info else {
        RT.with(|rt| rt.borrow_mut().set_error(KernelError::invalid_handle()));
        return -1;
    };
    let mut buf = [0u8; 24];
    for (k, v) in vals.iter().enumerate() {
        buf[k * 8..(k + 1) * 8].copy_from_slice(&v.to_le_bytes());
    }
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out_u64_ptr as *mut u8, 24);
    }
    0
}

#[no_mangle]
pub extern "C" fn mk_tri_bvh_reset_visits(handle: u64) -> i32 {
    let ok = TRI_BVH_ARENA.with(|arena| match arena.borrow().get(Handle(handle)) {
        Some(b) => {
            b.reset_visits();
            true
        }
        None => false,
    });
    if ok {
        0
    } else {
        RT.with(|rt| rt.borrow_mut().set_error(KernelError::invalid_handle()));
        -1
    }
}

/// Single raycast query against a retained `TriangleBvh`.
///
/// Returns `1` on hit (writes 80-byte record to `out_ptr`), `0` on miss, `-1` on error.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_raycast(
    handle: u64,
    ox: f64,
    oy: f64,
    oz: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    min_t: f64,
    max_t: f64,
    flags: u32,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
    let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
    let min_opt = if (flags & FLAG_RAY_HAS_MIN_T) != 0 {
        Some(min_t)
    } else {
        None
    };
    let res = TRI_BVH_ARENA.with(|arena| {
        arena
            .borrow()
            .get(Handle(handle))
            .map(|bvh| bvh.raycast([ox, oy, oz], [dx, dy, dz], min_opt, max_t, any_hit, cull_backface))
    });
    match res {
        None => {
            RT.with(|rt| rt.borrow_mut().set_error(KernelError::invalid_handle()));
            -1
        }
        Some(None) => 0,
        Some(Some(hit)) => {
            write_ray_hit(out_ptr, hit);
            1
        }
    }
}

/// Vectorized batch raycast against a retained `TriangleBvh`.
///
/// Input payload: `[ray_count: u32, flags: u32, has_groups: u32, group_count: u32]`
/// + optional `tri_groups: [i32; group_count]`
/// + `ray_count` records of `[ox, oy, oz, dx, dy, dz, min_t, max_t: 8*f64]` + optional `[excl_a: i32, excl_b: i32]`.
/// Output (`rt.last_blob`): `ray_count` records of 80 bytes each.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_raycast_batch(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let ray_count = r.u32().ok_or_else(|| malformed("raycast_batch"))? as usize;
        let flags = r.u32().ok_or_else(|| malformed("raycast_batch"))?;
        let has_groups = r.u32().ok_or_else(|| malformed("raycast_batch"))? != 0;
        let group_count = r.u32().ok_or_else(|| malformed("raycast_batch"))? as usize;

        let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
        let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
        let has_min_t = (flags & FLAG_RAY_HAS_MIN_T) != 0;

        let groups = if has_groups {
            let mut g = Vec::with_capacity(group_count);
            for _ in 0..group_count {
                g.push(r.i32().ok_or_else(|| malformed("raycast_batch"))?);
            }
            Some(g)
        } else {
            None
        };

        let stride = if has_groups { 72 } else { 64 };
        let expected = ray_count
            .checked_mul(stride)
            .ok_or_else(|| malformed("raycast_batch"))?;
        if r.remaining() != expected {
            return Err(malformed("raycast_batch"));
        }

        let mut rays = Vec::with_capacity(ray_count);
        for _ in 0..ray_count {
            let origin = r.p3().ok_or_else(|| malformed("raycast_batch"))?;
            let dir = r.p3().ok_or_else(|| malformed("raycast_batch"))?;
            let min_raw = r.f64().ok_or_else(|| malformed("raycast_batch"))?;
            let max_t = r.f64().ok_or_else(|| malformed("raycast_batch"))?;
            let (exclude_a, exclude_b) = if has_groups {
                (
                    r.i32().ok_or_else(|| malformed("raycast_batch"))?,
                    r.i32().ok_or_else(|| malformed("raycast_batch"))?,
                )
            } else {
                (-1, -1)
            };
            rays.push(RayQuery {
                origin,
                dir,
                min_t: if has_min_t { Some(min_raw) } else { None },
                max_t,
                any_hit,
                cull_backface,
                exclude_a,
                exclude_b,
            });
        }

        let hits = TRI_BVH_ARENA.with(|arena| {
            arena
                .borrow()
                .get(Handle(handle))
                .map(|bvh| bvh.raycast_batch(&rays, groups.as_deref()))
        });
        let Some(hits) = hits else {
            return Err(KernelError::invalid_handle());
        };
        let mut w = BinWriter::with_capacity(hits.len() * 80);
        for hit in hits {
            push_ray_hit_opt(&mut w, hit);
        }
        rt.last_blob = w.finish();
        Ok(0)
    })
}

/// Single nearest-point query against a retained `TriangleBvh`.
///
/// Returns `1` on hit (writes 56-byte record to `out_ptr`), `0` on miss, `-1` on error.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_nearest(
    handle: u64,
    px: f64,
    py: f64,
    pz: f64,
    max_dist2: f64,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let res = TRI_BVH_ARENA.with(|arena| {
        arena
            .borrow()
            .get(Handle(handle))
            .map(|bvh| bvh.nearest([px, py, pz], max_dist2))
    });
    match res {
        None => {
            RT.with(|rt| rt.borrow_mut().set_error(KernelError::invalid_handle()));
            -1
        }
        Some(None) => 0,
        Some(Some(nr)) => {
            write_nearest(out_ptr, nr);
            1
        }
    }
}

/// Vectorized batch nearest-point query against a retained `TriangleBvh`.
///
/// Input payload: `[point_count: u32, flags: u32, max_dist2: f64]`
/// + `point_count` records of `[px, py, pz]` (or `[px, py, pz, rnx, rny, rnz]` when `flags & 1 != 0`).
/// Output (`rt.last_blob`): `point_count` records of 56 bytes each.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_nearest_batch(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let point_count = r.u32().ok_or_else(|| malformed("nearest_batch"))? as usize;
        let flags = r.u32().ok_or_else(|| malformed("nearest_batch"))?;
        let max_dist2 = r.f64().ok_or_else(|| malformed("nearest_batch"))?;
        let has_normals = (flags & FLAG_NEAREST_REF_NORMALS) != 0;
        let stride = if has_normals { 48 } else { 24 };
        let expected = point_count
            .checked_mul(stride)
            .ok_or_else(|| malformed("nearest_batch"))?;
        if r.remaining() != expected {
            return Err(malformed("nearest_batch"));
        }

        let mut points = Vec::with_capacity(point_count);
        let mut normals = if has_normals {
            Vec::with_capacity(point_count)
        } else {
            Vec::new()
        };
        for _ in 0..point_count {
            points.push(r.p3().ok_or_else(|| malformed("nearest_batch"))?);
            if has_normals {
                normals.push(r.p3().ok_or_else(|| malformed("nearest_batch"))?);
            }
        }

        let results = TRI_BVH_ARENA.with(|arena| {
            arena.borrow().get(Handle(handle)).map(|bvh| {
                if has_normals {
                    bvh.nearest_batch_normal_aligned(&points, &normals, max_dist2)
                } else {
                    bvh.nearest_batch(&points, max_dist2)
                }
            })
        });
        let Some(results) = results else {
            return Err(KernelError::invalid_handle());
        };
        let mut w = BinWriter::with_capacity(results.len() * 56);
        for nr in results {
            push_nearest_opt(&mut w, nr);
        }
        rt.last_blob = w.finish();
        Ok(0)
    })
}

/// Attach per-triangle group ids (e.g., source face indices) to a retained `TriangleBvh`.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_set_groups(handle: u64, groups_ptr: u32, groups_len: u32) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let groups = read_i32_vec(groups_ptr, groups_len, "groups")?;
        let ok = TRI_BVH_ARENA.with(|arena| {
            let arena = arena.borrow_mut();
            match arena.get_mut(Handle(handle)) {
                Some(bvh) => {
                    bvh.set_groups(groups);
                    true
                }
                None => false,
            }
        });
        if ok {
            Ok(0)
        } else {
            Err(KernelError::invalid_handle())
        }
    })
}

/// Single raycast query with up to two excluded group ids (or triangle indices if groups unset).
///
/// `flags`: bit0 = `any_hit`, bit1 = `cull_backface`, bit2 = `has_min_t`.
/// Writes `[hit: i32, tri: i32, t: f64, u: f64, v: f64]` (32 bytes) to `out_ptr`.
/// Returns `0` on ok (both hit and miss), or `-1` on error.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_raycast_exclude(
    handle: u64,
    ox: f64,
    oy: f64,
    oz: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    min_t: f64,
    max_t: f64,
    flags: u32,
    exclude_a: i32,
    exclude_b: i32,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
    let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
    let min_opt = if (flags & FLAG_RAY_HAS_MIN_T) != 0 {
        Some(min_t)
    } else {
        None
    };
    let res = TRI_BVH_ARENA.with(|arena| {
        arena.borrow().get(Handle(handle)).map(|bvh| {
            bvh.raycast_exclude(
                [ox, oy, oz],
                [dx, dy, dz],
                min_opt,
                max_t,
                any_hit,
                cull_backface,
                exclude_a,
                exclude_b,
            )
        })
    });
    let Some(hit_opt) = res else {
        RT.with(|rt| rt.borrow_mut().set_error(KernelError::invalid_handle()));
        return -1;
    };
    let mut buf = [0u8; 32];
    match hit_opt {
        Some(h) => {
            buf[0..4].copy_from_slice(&1i32.to_le_bytes());
            buf[4..8].copy_from_slice(&(h.tri_index as i32).to_le_bytes());
            buf[8..16].copy_from_slice(&h.t.to_le_bytes());
            buf[16..24].copy_from_slice(&h.u.to_le_bytes());
            buf[24..32].copy_from_slice(&h.v.to_le_bytes());
        }
        None => {
            buf[0..4].copy_from_slice(&0i32.to_le_bytes());
            buf[4..8].copy_from_slice(&(-1i32).to_le_bytes());
        }
    }
    unsafe {
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out_ptr as *mut u8, 32);
    }
    0
}

/// Vectorized batch visibility audit against a retained `TriangleBvh`.
///
/// Input payload:
/// - `[eye_count: u32, query_count: u32, group_count: u32, flags: u32, facing_cos: f64]` (24 bytes)
/// - `tri_groups: [i32; group_count]` (empty => use attached BVH groups / triangle indices)
/// - `eyes: [f64; eye_count * 3]`
/// - `queries`: `query_count` records of 88 bytes:
///   `[point: 3*f64, normal: 3*f64, other_normal: 3*f64, exclude_a: i32, exclude_b: i32, has_other: u32, pad: u32]`.
///
/// Output (`rt.last_blob`):
/// - `[query_count: u32, seen_len: u32]`
/// - `exposures: query_count * [facing: u32, seen: u32]`
/// - `seen_views: [u8; seen_len]` (`eye_count` when `flags & 1 != 0`, else `0`).
#[no_mangle]
pub extern "C" fn mk_tri_bvh_visibility_batch(
    handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let eye_count = r.u32().ok_or_else(|| malformed("visibility_batch"))? as usize;
        let query_count = r.u32().ok_or_else(|| malformed("visibility_batch"))? as usize;
        let group_count = r.u32().ok_or_else(|| malformed("visibility_batch"))? as usize;
        let flags = r.u32().ok_or_else(|| malformed("visibility_batch"))?;
        let facing_cos = r.f64().ok_or_else(|| malformed("visibility_batch"))?;
        let record_seen = (flags & FLAG_VISIBILITY_RECORD_SEEN) != 0;

        let expected = group_count
            .checked_mul(4)
            .and_then(|v| eye_count.checked_mul(24).and_then(|e| v.checked_add(e)))
            .and_then(|v| query_count.checked_mul(88).and_then(|q| v.checked_add(q)))
            .ok_or_else(|| malformed("visibility_batch"))?;
        if r.remaining() != expected {
            return Err(malformed("visibility_batch"));
        }

        let mut groups = Vec::with_capacity(group_count);
        for _ in 0..group_count {
            groups.push(r.i32().ok_or_else(|| malformed("visibility_batch"))?);
        }
        let mut eyes = Vec::with_capacity(eye_count);
        for _ in 0..eye_count {
            eyes.push(r.p3().ok_or_else(|| malformed("visibility_batch"))?);
        }
        let mut queries = Vec::with_capacity(query_count);
        for _ in 0..query_count {
            let point = r.p3().ok_or_else(|| malformed("visibility_batch"))?;
            let normal = r.p3().ok_or_else(|| malformed("visibility_batch"))?;
            let other_normal = r.p3().ok_or_else(|| malformed("visibility_batch"))?;
            let exclude_a = r.i32().ok_or_else(|| malformed("visibility_batch"))?;
            let exclude_b = r.i32().ok_or_else(|| malformed("visibility_batch"))?;
            let has_other_normal = r.u32().ok_or_else(|| malformed("visibility_batch"))? != 0;
            let _pad = r.u32().ok_or_else(|| malformed("visibility_batch"))?;
            queries.push(VisibilityQuery {
                point,
                normal,
                other_normal,
                exclude_a,
                exclude_b,
                has_other_normal,
            });
        }

        let result = TRI_BVH_ARENA.with(|arena| {
            arena.borrow().get(Handle(handle)).map(|bvh| {
                bvh.visibility_batch(&groups, &eyes, &queries, facing_cos, record_seen)
            })
        });
        let Some((exposures, seen_views)) = result else {
            return Err(KernelError::invalid_handle());
        };
        let mut w = BinWriter::with_capacity(8 + exposures.len() * 8 + seen_views.len());
        w.push_u32(exposures.len() as u32);
        w.push_u32(seen_views.len() as u32);
        for [facing, seen] in exposures {
            w.push_u32(facing);
            w.push_u32(seen);
        }
        w.push_bytes(&seen_views);
        rt.last_blob = w.finish();
        Ok(0)
    })
}

/// Vectorized surface-nearest batch query returning angle-weighted barycentric normals.
///
/// Output (`rt.last_blob`): `pt_count` records of 64 bytes:
/// `[tri: i32, group: i32, dist: f64, px: f64, py: f64, pz: f64, nx: f64, ny: f64, nz: f64]`.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_surface_nearest_batch(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let points = read_points3_vec(pts_ptr, pt_count, "points")?;
        let results = TRI_BVH_ARENA.with(|arena| {
            arena
                .borrow()
                .get(Handle(handle))
                .map(|bvh| bvh.surface_nearest_batch(&points))
        });
        let Some(results) = results else {
            return Err(KernelError::invalid_handle());
        };
        let mut w = BinWriter::with_capacity(results.len() * 64);
        for hit in results {
            push_surface_nearest_hit(&mut w, hit);
        }
        rt.last_blob = w.finish();
        Ok(0)
    })
}

/// Maximum nearest-surface distance across `pt_count` 3D points (directed Hausdorff helper).
/// Writes LE `f64` to `out_f64_ptr`.
#[no_mangle]
pub extern "C" fn mk_tri_bvh_max_nearest_dist(
    handle: u64,
    pts_ptr: u32,
    pt_count: u32,
    out_f64_ptr: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        if out_f64_ptr == 0 {
            return Err(KernelError::invalid_value("out", "null output pointer"));
        }
        let points = read_points3_vec(pts_ptr, pt_count, "points")?;
        let dist = TRI_BVH_ARENA.with(|arena| {
            arena
                .borrow()
                .get(Handle(handle))
                .map(|bvh| bvh.max_nearest_dist(&points))
        });
        let Some(dist) = dist else {
            return Err(KernelError::invalid_handle());
        };
        unsafe {
            std::ptr::copy_nonoverlapping(dist.to_le_bytes().as_ptr(), out_f64_ptr as *mut u8, 8);
        }
        Ok(0)
    })
}

// ---- 2. Hidden-Line Removal Exports -------------------------------------------------------

#[cfg(feature = "drawing")]
mod drawing_exports {
    use super::*;

fn encode_hlr_lines(lines: &[HlrLine]) -> Vec<u8> {
    let mut cap = 4usize;
    for l in lines {
        cap += 12 + l.id.len() + l.points.len() * 16;
    }
    let mut w = BinWriter::with_capacity(cap);
    w.push_u32(lines.len() as u32);
    for l in lines {
        w.push_u8(l.kind as u8);
        w.push_u8(l.role as u8);
        w.push_u8(u8::from(l.closed));
        w.push_u8(0);
        w.push_u32(l.id.len() as u32);
        w.push_u32(l.points.len() as u32);
        w.push_bytes(l.id.as_bytes());
        for p in &l.points {
            w.push_f64(p[0]);
            w.push_f64(p[1]);
        }
    }
    w.finish()
}

/// Exact orthographic hidden-line removal on a retained `EditMesh`.
///
/// Input payload:
/// `[right: 3*f64, up: 3*f64, toward: 3*f64, crease_angle: f64, work_limit: u32, flags: u32, id_len: u32, id_utf8: [u8; id_len]]`.
/// `work_limit == 0` uses `HLR_WORK_LIMIT`; `flags & 1` enables sharp-edge creases.
///
/// Status `0`: binary lines in `rt.last_blob`; status `1`: error JSON; `< 0`: kernel error.
#[no_mangle]
pub extern "C" fn mk_drawing_hlr_mesh_view_lines(
    mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let right = r.p3().ok_or_else(|| malformed("hlr"))?;
        let up = r.p3().ok_or_else(|| malformed("hlr"))?;
        let toward = r.p3().ok_or_else(|| malformed("hlr"))?;
        let crease_angle = r.f64().ok_or_else(|| malformed("hlr"))?;
        let work_limit_u32 = r.u32().ok_or_else(|| malformed("hlr"))?;
        let flags = r.u32().ok_or_else(|| malformed("hlr"))?;
        let id_len = r.u32().ok_or_else(|| malformed("hlr"))? as usize;
        if r.remaining() != id_len {
            return Err(malformed("hlr"));
        }
        let id_bytes = r.take(id_len).ok_or_else(|| malformed("hlr"))?;
        let id = std::str::from_utf8(id_bytes)
            .map_err(|_| KernelError::invalid_value("id", "invalid UTF-8"))?
            .to_string();

        let frame = ViewFrame { right, up, toward };
        let opts = ViewLinesOptions {
            id,
            crease_angle,
            sharp: (flags & FLAG_HLR_SHARP) != 0,
            work_limit: if work_limit_u32 == 0 {
                HLR_WORK_LIMIT
            } else {
                work_limit_u32 as usize
            },
        };

        let result = {
            let mesh = rt.mesh(mesh_handle)?;
            mesh_view_lines(mesh, &frame, &opts)
        };
        match result {
            Ok(lines) => {
                rt.last_blob = encode_hlr_lines(&lines);
                Ok(0)
            }
            Err(domain_err) => {
                rt.last_blob = encode_drawing_error_json(&domain_err);
                Ok(1)
            }
        }
    })
}

/// Subtract collinear overlapping visible segments from a hidden segment `[ax, ay, bx, by]`.
///
/// `vis_ptr` points to flat `[f64; vis_count * 4]`.
/// Output (`rt.last_blob`): flat `[f64; out_count * 4]`.
#[no_mangle]
pub extern "C" fn mk_drawing_hlr_without_covered(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    vis_ptr: u32,
    vis_count: u32,
    tol: f64,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        if !tol.is_finite() || tol < 0.0 {
            return Err(KernelError::invalid_value(
                "tol",
                "tolerance must be finite and >= 0",
            ));
        }
        let count = vis_count as usize;
        let mut vis = Vec::with_capacity(count);
        if count > 0 {
            if vis_ptr == 0 {
                return Err(KernelError::invalid_value("visible", "null pointer"));
            }
            let byte_len = count
                .checked_mul(32)
                .ok_or_else(|| KernelError::invalid_value("visible", "byte length overflow"))?;
            let raw = unsafe { input_slice::<u8>(vis_ptr, byte_len) };
            for ch in raw.chunks_exact(32) {
                let mut seg = [0.0f64; 4];
                for k in 0..4 {
                    let b = &ch[k * 8..(k + 1) * 8];
                    seg[k] = f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                }
                vis.push(seg);
            }
        }
        let out = without_covered([ax, ay, bx, by], &vis, tol);
        let mut w = BinWriter::with_capacity(out.len() * 32);
        for seg in out {
            w.push_f64(seg[0]);
            w.push_f64(seg[1]);
            w.push_f64(seg[2]);
            w.push_f64(seg[3]);
        }
        rt.last_blob = w.finish();
        Ok(0)
    })
}

// ---- 3. Raster2D + Downsample Exports -----------------------------------------------------

fn check_rgba_buf(rgba_ptr: u32, width: u32, height: u32) -> Result<usize, KernelError> {
    let w = width as usize;
    let h = height as usize;
    let byte_len = w
        .checked_mul(h)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| KernelError::invalid_value("canvas", "canvas byte length overflow"))?;
    if byte_len > 0 && rgba_ptr == 0 {
        return Err(KernelError::invalid_value("rgba", "null RGBA pointer"));
    }
    Ok(byte_len)
}

/// Fill one or more rings (even-odd, 4 sub-scanlines) in-place into RGBA8 buffer at `rgba_ptr`.
///
/// Payload: `[r, g, b, a: 4*f64, ring_count: u32, lens: [u32; ring_count], points: [f64; total*2]]`.
#[no_mangle]
pub extern "C" fn mk_raster2d_fill_rings(
    rgba_ptr: u32,
    width: u32,
    height: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    let run = || -> Result<(), KernelError> {
        let byte_len = check_rgba_buf(rgba_ptr, width, height)?;
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let color = Rgba {
            r: r.f64().ok_or_else(|| malformed("fill_rings"))?,
            g: r.f64().ok_or_else(|| malformed("fill_rings"))?,
            b: r.f64().ok_or_else(|| malformed("fill_rings"))?,
            a: r.f64().ok_or_else(|| malformed("fill_rings"))?,
        };
        let ring_count = r.u32().ok_or_else(|| malformed("fill_rings"))? as usize;
        let mut lens = Vec::with_capacity(ring_count);
        let mut total = 0usize;
        for _ in 0..ring_count {
            let n = r.u32().ok_or_else(|| malformed("fill_rings"))? as usize;
            total = total.checked_add(n).ok_or_else(|| malformed("fill_rings"))?;
            lens.push(n);
        }
        let expected = total.checked_mul(16).ok_or_else(|| malformed("fill_rings"))?;
        if r.remaining() != expected {
            return Err(malformed("fill_rings"));
        }
        let mut owned_rings: Vec<Vec<[f64; 2]>> = Vec::with_capacity(ring_count);
        for len in lens {
            let mut ring = Vec::with_capacity(len);
            for _ in 0..len {
                ring.push(r.p2().ok_or_else(|| malformed("fill_rings"))?);
            }
            owned_rings.push(ring);
        }
        if byte_len == 0 {
            return Ok(());
        }
        let ring_slices: Vec<&[[f64; 2]]> = owned_rings.iter().map(Vec::as_slice).collect();
        // SAFETY: payload has been copied into owned_rings, RT is not borrowed.
        let rgba = unsafe { output_slice::<u8>(rgba_ptr, byte_len) };
        fill_rings(rgba, width as usize, height as usize, &ring_slices, color);
        Ok(())
    };
    match run() {
        Ok(()) => 0,
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            -1
        }
    }
}

/// Stroke a polyline with round caps/joins and optional arc-length dashes in-place into RGBA8 buffer.
///
/// Payload: `[r, g, b, a, stroke_width: 5*f64, point_count: u32, dash_count: u32, flags: u32, points, dash]`.
#[no_mangle]
pub extern "C" fn mk_raster2d_stroke_polyline(
    rgba_ptr: u32,
    width: u32,
    height: u32,
    payload_ptr: u32,
    payload_len: u32,
) -> i32 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    let run = || -> Result<(), KernelError> {
        let byte_len = check_rgba_buf(rgba_ptr, width, height)?;
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let color = Rgba {
            r: r.f64().ok_or_else(|| malformed("stroke_polyline"))?,
            g: r.f64().ok_or_else(|| malformed("stroke_polyline"))?,
            b: r.f64().ok_or_else(|| malformed("stroke_polyline"))?,
            a: r.f64().ok_or_else(|| malformed("stroke_polyline"))?,
        };
        let stroke_width = r.f64().ok_or_else(|| malformed("stroke_polyline"))?;
        let point_count = r.u32().ok_or_else(|| malformed("stroke_polyline"))? as usize;
        let dash_count = r.u32().ok_or_else(|| malformed("stroke_polyline"))? as usize;
        let flags = r.u32().ok_or_else(|| malformed("stroke_polyline"))?;
        let closed = (flags & FLAG_STROKE_CLOSED) != 0;
        let has_dash = (flags & FLAG_STROKE_HAS_DASH) != 0;
        let expected = point_count
            .checked_mul(16)
            .and_then(|p| dash_count.checked_mul(8).and_then(|d| p.checked_add(d)))
            .ok_or_else(|| malformed("stroke_polyline"))?;
        if r.remaining() != expected {
            return Err(malformed("stroke_polyline"));
        }
        let mut points = Vec::with_capacity(point_count);
        for _ in 0..point_count {
            points.push(r.p2().ok_or_else(|| malformed("stroke_polyline"))?);
        }
        let mut dash = Vec::with_capacity(dash_count);
        for _ in 0..dash_count {
            dash.push(r.f64().ok_or_else(|| malformed("stroke_polyline"))?);
        }
        if byte_len == 0 {
            return Ok(());
        }
        let rgba = unsafe { output_slice::<u8>(rgba_ptr, byte_len) };
        stroke_polyline(
            rgba,
            width as usize,
            height as usize,
            &points,
            stroke_width,
            color,
            if has_dash { Some(&dash) } else { None },
            closed,
        );
        Ok(())
    };
    match run() {
        Ok(()) => 0,
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            -1
        }
    }
}

/// Fill an anti-aliased disk in-place into RGBA8 buffer at `rgba_ptr`.
#[no_mangle]
pub extern "C" fn mk_raster2d_fill_disk(
    rgba_ptr: u32,
    width: u32,
    height: u32,
    cx: f64,
    cy: f64,
    radius: f64,
    r: f64,
    g: f64,
    b: f64,
    a: f64,
) -> i32 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    match check_rgba_buf(rgba_ptr, width, height) {
        Ok(0) => 0,
        Ok(byte_len) => {
            let rgba = unsafe { output_slice::<u8>(rgba_ptr, byte_len) };
            fill_disk(rgba, width as usize, height as usize, cx, cy, radius, Rgba { r, g, b, a });
            0
        }
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            -1
        }
    }
}

/// Stroke an anti-aliased circle ring in-place into RGBA8 buffer at `rgba_ptr`.
#[no_mangle]
pub extern "C" fn mk_raster2d_stroke_ring(
    rgba_ptr: u32,
    width: u32,
    height: u32,
    cx: f64,
    cy: f64,
    radius: f64,
    stroke_width: f64,
    r: f64,
    g: f64,
    b: f64,
    a: f64,
) -> i32 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    match check_rgba_buf(rgba_ptr, width, height) {
        Ok(0) => 0,
        Ok(byte_len) => {
            let rgba = unsafe { output_slice::<u8>(rgba_ptr, byte_len) };
            stroke_ring(
                rgba,
                width as usize,
                height as usize,
                cx,
                cy,
                radius,
                stroke_width,
                Rgba { r, g, b, a },
            );
            0
        }
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            -1
        }
    }
}

/// Box-average a supersampled RGBA canvas down to `out_width x out_height` into `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_raster2d_downsample(
    src_ptr: u32,
    src_width: u32,
    out_width: u32,
    out_height: u32,
    factor: u32,
) -> i32 {
    kernel_status(|rt| {
        rt.clear_error();
        let sw = src_width as usize;
        let ow = out_width as usize;
        let oh = out_height as usize;
        let f = factor as usize;
        if f == 0 {
            return Err(KernelError::invalid_value("factor", "factor must be >= 1"));
        }
        let sh = oh
            .checked_mul(f)
            .ok_or_else(|| KernelError::invalid_value("height", "source height overflow"))?;
        let req_w = ow
            .checked_mul(f)
            .ok_or_else(|| KernelError::invalid_value("width", "source width overflow"))?;
        if sw < req_w {
            return Err(KernelError::invalid_value(
                "srcWidth",
                "source width smaller than outWidth * factor",
            ));
        }
        let src_bytes = sw
            .checked_mul(sh)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| KernelError::invalid_value("src", "source byte length overflow"))?;
        if src_bytes > 0 && src_ptr == 0 {
            return Err(KernelError::invalid_value("src", "null source RGBA pointer"));
        }
        let src = if src_bytes == 0 {
            &[]
        } else {
            unsafe { input_slice::<u8>(src_ptr, src_bytes) }
        };
        let out = downsample(src, sw, ow, oh, f);
        rt.last_blob = out;
        Ok(0)
    })
}

// ---- 4. Drawing-Check Mask & Silhouette IoU Exports ---------------------------------------

/// Even-odd fill of a polygon into a `width x height` byte mask in-place at `mask_ptr`.
#[no_mangle]
pub extern "C" fn mk_drawing_mask_fill(
    mask_ptr: u32,
    width: u32,
    height: u32,
    u0: f64,
    v0: f64,
    cell: f64,
    poly_ptr: u32,
    point_count: u32,
) -> i32 {
    RT.with(|rt| rt.borrow_mut().clear_error());
    let run = || -> Result<(), KernelError> {
        let w = width as usize;
        let h = height as usize;
        let mask_len = w
            .checked_mul(h)
            .ok_or_else(|| KernelError::invalid_value("mask", "mask size overflow"))?;
        if mask_len > 0 && mask_ptr == 0 {
            return Err(KernelError::invalid_value("mask", "null mask pointer"));
        }
        let pts_n = point_count as usize;
        let mut poly = Vec::with_capacity(pts_n);
        if pts_n > 0 {
            if poly_ptr == 0 {
                return Err(KernelError::invalid_value("poly", "null polygon pointer"));
            }
            let byte_len = pts_n
                .checked_mul(16)
                .ok_or_else(|| KernelError::invalid_value("poly", "byte length overflow"))?;
            let raw = unsafe { input_slice::<u8>(poly_ptr, byte_len) };
            for ch in raw.chunks_exact(16) {
                let x = f64::from_le_bytes([ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7]]);
                let y = f64::from_le_bytes([
                    ch[8], ch[9], ch[10], ch[11], ch[12], ch[13], ch[14], ch[15],
                ]);
                poly.push([x, y]);
            }
        }
        if mask_len == 0 {
            return Ok(());
        }
        let mask = unsafe { output_slice::<u8>(mask_ptr, mask_len) };
        mask_fill(mask, MaskGrid { u0, v0, w, h, cell }, &poly);
        Ok(())
    };
    match run() {
        Ok(()) => 0,
        Err(err) => {
            RT.with(|rt| rt.borrow_mut().set_error(err));
            -1
        }
    }
}

/// Intersection over union of two equal-size byte masks.
///
/// Status `0`: writes `[iou: f64, only_a: f64, only_b: f64]` (24 bytes) to `out_ptr`.
/// Status `1`: structured domain error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_drawing_mask_iou(
    a_ptr: u32,
    a_len: u32,
    b_ptr: u32,
    b_len: u32,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    if (a_len > 0 && a_ptr == 0) || (b_len > 0 && b_ptr == 0) {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("masks", "null mask pointer"));
        });
        return -1;
    }
    let a = unsafe { input_slice::<u8>(a_ptr, a_len as usize) };
    let b = unsafe { input_slice::<u8>(b_ptr, b_len as usize) };
    match mask_iou(a, b) {
        Ok(res) => {
            RT.with(|rt| rt.borrow_mut().clear_error());
            write_mask_iou(out_ptr, res);
            0
        }
        Err(domain_err) => {
            RT.with(|rt| {
                let mut rt = rt.borrow_mut();
                rt.clear_error();
                rt.last_blob = encode_drawing_error_json(&domain_err);
            });
            1
        }
    }
}

/// Orthographic silhouette IoU of `mesh_handle` against drawn outlines (or `other_mesh_handle`
/// when `other_mesh_handle != 0`).
///
/// Payload: `[right: 3*f64, up: 3*f64, toward: 3*f64, cell: f64, outline_count: u32, lens: [u32; outline_count], points: [f64; total*2]]`.
/// Status `0`: writes `[iou: f64, only_a: f64, only_b: f64]` to `out_ptr`.
/// Status `1`: structured domain error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_drawing_silhouette_iou(
    mesh_handle: u64,
    other_mesh_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let mut parsed_out: Option<MaskIoU> = None;
    let status = kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let right = r.p3().ok_or_else(|| malformed("silhouette_iou"))?;
        let up = r.p3().ok_or_else(|| malformed("silhouette_iou"))?;
        let toward = r.p3().ok_or_else(|| malformed("silhouette_iou"))?;
        let cell = r.f64().ok_or_else(|| malformed("silhouette_iou"))?;
        let outline_count = r.u32().ok_or_else(|| malformed("silhouette_iou"))? as usize;
        let mut lens = Vec::with_capacity(outline_count);
        let mut total = 0usize;
        for _ in 0..outline_count {
            let n = r.u32().ok_or_else(|| malformed("silhouette_iou"))? as usize;
            total = total
                .checked_add(n)
                .ok_or_else(|| malformed("silhouette_iou"))?;
            lens.push(n);
        }
        let expected = total
            .checked_mul(16)
            .ok_or_else(|| malformed("silhouette_iou"))?;
        if r.remaining() != expected {
            return Err(malformed("silhouette_iou"));
        }
        let mut outlines: Vec<Vec<[f64; 2]>> = Vec::with_capacity(outline_count);
        for len in lens {
            let mut ring = Vec::with_capacity(len);
            for _ in 0..len {
                ring.push(r.p2().ok_or_else(|| malformed("silhouette_iou"))?);
            }
            outlines.push(ring);
        }

        let frame = ViewFrame { right, up, toward };
        let mesh = rt.mesh(mesh_handle)?;
        let res = if other_mesh_handle != 0 {
            let other = rt.mesh(other_mesh_handle)?;
            let other_faces = projected_faces(other, &frame);
            mesh_silhouette_iou(mesh, &frame, &other_faces, cell)
        } else {
            mesh_silhouette_iou(mesh, &frame, &outlines, cell)
        };
        match res {
            Ok(val) => {
                parsed_out = Some(val);
                Ok(0)
            }
            Err(domain_err) => {
                rt.last_blob = encode_drawing_error_json(&domain_err);
                Ok(1)
            }
        }
    });
    if status == 0 {
        if let Some(val) = parsed_out {
            write_mask_iou(out_ptr, val);
        }
    }
    status
}

/// Perspective silhouette IoU of `mesh_a_handle` (subject) against `mesh_b_handle` (reference).
///
/// Payload (84 bytes): `[eye: 3*f64, target: 3*f64, up: 3*f64, fov_y: f64, pixels: u32]`.
/// Status `0`: writes `[iou: f64, only_a: f64, only_b: f64]` to `out_ptr`.
/// Status `1`: structured domain error JSON in `rt.last_blob`.
#[no_mangle]
pub extern "C" fn mk_drawing_perspective_iou(
    mesh_a_handle: u64,
    mesh_b_handle: u64,
    payload_ptr: u32,
    payload_len: u32,
    out_ptr: u32,
) -> i32 {
    if out_ptr == 0 {
        RT.with(|rt| {
            rt.borrow_mut()
                .set_error(KernelError::invalid_value("out", "null output pointer"));
        });
        return -1;
    }
    let mut parsed_out: Option<MaskIoU> = None;
    let status = kernel_status(|rt| {
        rt.clear_error();
        let raw = unsafe { input_slice::<u8>(payload_ptr, payload_len as usize) };
        let mut r = BinReader::new(raw);
        let eye = r.p3().ok_or_else(|| malformed("perspective_iou"))?;
        let target = r.p3().ok_or_else(|| malformed("perspective_iou"))?;
        let up = r.p3().ok_or_else(|| malformed("perspective_iou"))?;
        let fov_y = r.f64().ok_or_else(|| malformed("perspective_iou"))?;
        let pixels = r.u32().ok_or_else(|| malformed("perspective_iou"))? as usize;
        if r.remaining() != 0 {
            return Err(malformed("perspective_iou"));
        }
        let view = PerspectiveView {
            eye,
            target,
            up,
            fov_y,
            pixels,
        };
        let mesh_a = rt.mesh(mesh_a_handle)?;
        let mesh_b = rt.mesh(mesh_b_handle)?;
        match perspective_iou(mesh_a, mesh_b, &view) {
            Ok(val) => {
                parsed_out = Some(val);
                Ok(0)
            }
            Err(domain_err) => {
                rt.last_blob = encode_drawing_error_json(&domain_err);
                Ok(1)
            }
        }
    });
    if status == 0 {
        if let Some(val) = parsed_out {
            write_mask_iou(out_ptr, val);
        }
    }
    status
}
}

#[cfg(feature = "drawing")]
pub use drawing_exports::*;
