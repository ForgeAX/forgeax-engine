//! Platform-independent binary RPC adapters for:
//! - Arena-managed 16-bin SAH `TriangleBvh` (`query/tri_bvh.rs`)
//! - Exact orthographic hidden-line removal (`drawing/hlr.rs`)
//! - 2D anti-aliased rasterizer, supersampled box downsampler, and silhouette IoU (`drawing/raster.rs`)
//! (`rpc.bvh_draw.*`).

#[cfg(feature = "drawing")]
use std::fmt::Write as _;

use forgeax_modeling_kernel::arena::Handle;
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
use forgeax_modeling_kernel::error::{KernelError, KernelErrorCode};
use forgeax_modeling_kernel::query::tri_bvh::{
    NearestPoint, RayHit, RayQuery, SurfaceNearestHit, TriangleBvh, VisibilityQuery,
};

#[cfg(feature = "drawing")]
use crate::rpc::pack_rpc_reply;
use crate::wire::{BinReader, BinWriter};
use crate::ProtocolRuntime;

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

fn encode_ray_hit(hit: RayHit) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(80);
    w.push_u32(hit.tri_index);
    w.push_u32(0);
    w.push_f64(hit.t);
    w.push_f64(hit.u);
    w.push_f64(hit.v);
    w.push_f64(hit.point[0]);
    w.push_f64(hit.point[1]);
    w.push_f64(hit.point[2]);
    w.push_f64(hit.normal[0]);
    w.push_f64(hit.normal[1]);
    w.push_f64(hit.normal[2]);
    w.finish()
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

fn encode_nearest(nr: NearestPoint) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(56);
    w.push_u32(nr.tri_index);
    w.push_u32(0);
    w.push_f64(nr.dist2);
    w.push_f64(nr.u);
    w.push_f64(nr.v);
    w.push_f64(nr.point[0]);
    w.push_f64(nr.point[1]);
    w.push_f64(nr.point[2]);
    w.finish()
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
fn encode_mask_iou(res: MaskIoU) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(24);
    w.push_f64(res.iou);
    w.push_f64(res.only_a as f64);
    w.push_f64(res.only_b as f64);
    w.finish()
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

#[cfg(feature = "drawing")]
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

#[cfg(feature = "drawing")]
fn check_rgba_len(width: u32, height: u32, actual_len: usize) -> Result<usize, KernelError> {
    let byte_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| KernelError::invalid_value("canvas", "canvas byte length overflow"))?;
    if byte_len > 0 && actual_len < byte_len {
        return Err(KernelError::invalid_value(
            "rgba",
            "RGBA buffer smaller than width * height * 4",
        ));
    }
    Ok(byte_len)
}

#[inline(never)]
pub fn dispatch(
    rt: &mut ProtocolRuntime,
    submethod: &str,
    payload: &[u8],
) -> Result<Vec<u8>, KernelError> {
    match submethod {
        "tri_bvh_live_count" => Ok((rt.tri_bvhs.live_count() as u32).to_le_bytes().to_vec()),
        "tri_bvh_create" => {
            let mut r = BinReader::new(payload);
            let flags = r.read_u32()?;
            let pos_len = r.read_u32()? as usize;
            let idx_len = r.read_u32()? as usize;
            if (flags & !(FLAG_BVH_MEDIAN | FLAG_BVH_FLAT_TRIANGLES | FLAG_BVH_POSITIONS_F32)) != 0
            {
                return Err(KernelError::invalid_value("flags", "unknown tri_bvh flags"));
            }
            let median = (flags & FLAG_BVH_MEDIAN) != 0;
            let flat = (flags & FLAG_BVH_FLAT_TRIANGLES) != 0;
            let is_f32 = (flags & FLAG_BVH_POSITIONS_F32) != 0;
            let positions: Vec<f64> = if is_f32 {
                r.read_f32_vec(pos_len)?
                    .into_iter()
                    .map(|v| v as f64)
                    .collect()
            } else {
                r.read_f64_vec(pos_len)?
            };
            let bvh = if flat {
                TriangleBvh::from_flat_triangles(&positions, median)
            } else {
                let indices = r.read_u32_vec(idx_len)?;
                TriangleBvh::new(positions, indices, median)
            }
            .map_err(|e| KernelError::invalid_value(e.field, e.message))?;
            let handle = rt.tri_bvhs.insert(bvh).0;
            Ok(handle.to_le_bytes().to_vec())
        }
        "tri_bvh_dispose" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let removed = rt.tri_bvhs.remove(Handle(handle)).is_some();
            Ok(vec![u8::from(removed)])
        }
        "tri_bvh_info" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let mut w = BinWriter::with_capacity(24);
            w.push_u64(bvh.nodes() as u64);
            w.push_u64(bvh.triangle_count() as u64);
            w.push_u64(bvh.visits());
            Ok(w.finish())
        }
        "tri_bvh_reset_visits" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            bvh.reset_visits();
            Ok(Vec::new())
        }
        "tri_bvh_raycast" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let origin = r.read_vec3()?;
            let dir = r.read_vec3()?;
            let min_t = r.read_f64()?;
            let max_t = r.read_f64()?;
            let flags = r.read_u32()?;
            let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
            let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
            let min_opt = if (flags & FLAG_RAY_HAS_MIN_T) != 0 {
                Some(min_t)
            } else {
                None
            };
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            match bvh.raycast(origin, dir, min_opt, max_t, any_hit, cull_backface) {
                Some(hit) => Ok(encode_ray_hit(hit)),
                None => Ok(Vec::new()),
            }
        }
        "tri_bvh_raycast_batch" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let ray_count = r.read_u32()? as usize;
            let flags = r.read_u32()?;
            let has_groups = r.read_u32()? != 0;
            let group_count = r.read_u32()? as usize;

            let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
            let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
            let has_min_t = (flags & FLAG_RAY_HAS_MIN_T) != 0;

            let groups = if has_groups {
                Some(r.read_i32_vec(group_count)?)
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
                let origin = r.read_vec3()?;
                let dir = r.read_vec3()?;
                let min_raw = r.read_f64()?;
                let max_t = r.read_f64()?;
                let (exclude_a, exclude_b) = if has_groups {
                    (r.read_i32()?, r.read_i32()?)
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

            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let hits = bvh.raycast_batch(&rays, groups.as_deref());
            let mut w = BinWriter::with_capacity(hits.len() * 80);
            for hit in hits {
                push_ray_hit_opt(&mut w, hit);
            }
            Ok(w.finish())
        }
        "tri_bvh_nearest" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let pt = r.read_vec3()?;
            let max_dist2 = r.read_f64()?;
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            match bvh.nearest(pt, max_dist2) {
                Some(nr) => Ok(encode_nearest(nr)),
                None => Ok(Vec::new()),
            }
        }
        "tri_bvh_nearest_batch" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let point_count = r.read_u32()? as usize;
            let flags = r.read_u32()?;
            let max_dist2 = r.read_f64()?;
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
                points.push(r.read_vec3()?);
                if has_normals {
                    normals.push(r.read_vec3()?);
                }
            }

            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let results = if has_normals {
                bvh.nearest_batch_normal_aligned(&points, &normals, max_dist2)
            } else {
                bvh.nearest_batch(&points, max_dist2)
            };
            let mut w = BinWriter::with_capacity(results.len() * 56);
            for nr in results {
                push_nearest_opt(&mut w, nr);
            }
            Ok(w.finish())
        }
        "tri_bvh_set_groups" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let groups_len = r.read_u32()? as usize;
            let groups = r.read_i32_vec(groups_len)?;
            let bvh = rt
                .tri_bvhs
                .get_mut(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            bvh.set_groups(groups);
            Ok(Vec::new())
        }
        "tri_bvh_raycast_exclude" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let origin = r.read_vec3()?;
            let dir = r.read_vec3()?;
            let min_t = r.read_f64()?;
            let max_t = r.read_f64()?;
            let flags = r.read_u32()?;
            let exclude_a = r.read_i32()?;
            let exclude_b = r.read_i32()?;
            let any_hit = (flags & FLAG_RAY_ANY_HIT) != 0;
            let cull_backface = (flags & FLAG_RAY_CULL_BACKFACE) != 0;
            let min_opt = if (flags & FLAG_RAY_HAS_MIN_T) != 0 {
                Some(min_t)
            } else {
                None
            };
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            match bvh.raycast_exclude(
                origin,
                dir,
                min_opt,
                max_t,
                any_hit,
                cull_backface,
                exclude_a,
                exclude_b,
            ) {
                Some(h) => {
                    let mut w = BinWriter::with_capacity(32);
                    w.push_i32(h.tri_index as i32);
                    w.push_i32(0);
                    w.push_f64(h.t);
                    w.push_f64(h.u);
                    w.push_f64(h.v);
                    Ok(w.finish())
                }
                None => Ok(Vec::new()),
            }
        }
        "tri_bvh_visibility_batch" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let eye_count = r.read_u32()? as usize;
            let query_count = r.read_u32()? as usize;
            let group_count = r.read_u32()? as usize;
            let flags = r.read_u32()?;
            let facing_cos = r.read_f64()?;
            let record_seen = (flags & FLAG_VISIBILITY_RECORD_SEEN) != 0;

            let expected = group_count
                .checked_mul(4)
                .and_then(|v| eye_count.checked_mul(24).and_then(|e| v.checked_add(e)))
                .and_then(|v| query_count.checked_mul(88).and_then(|q| v.checked_add(q)))
                .ok_or_else(|| malformed("visibility_batch"))?;
            if r.remaining() != expected {
                return Err(malformed("visibility_batch"));
            }

            let groups = r.read_i32_vec(group_count)?;
            let mut eyes = Vec::with_capacity(eye_count);
            for _ in 0..eye_count {
                eyes.push(r.read_vec3()?);
            }
            let mut queries = Vec::with_capacity(query_count);
            for _ in 0..query_count {
                let point = r.read_vec3()?;
                let normal = r.read_vec3()?;
                let other_normal = r.read_vec3()?;
                let exclude_a = r.read_i32()?;
                let exclude_b = r.read_i32()?;
                let has_other_normal = r.read_u32()? != 0;
                let _pad = r.read_u32()?;
                queries.push(VisibilityQuery {
                    point,
                    normal,
                    other_normal,
                    exclude_a,
                    exclude_b,
                    has_other_normal,
                });
            }

            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let (exposures, seen_views) =
                bvh.visibility_batch(&groups, &eyes, &queries, facing_cos, record_seen);
            let mut w = BinWriter::with_capacity(8 + exposures.len() * 8 + seen_views.len());
            w.push_u32(exposures.len() as u32);
            w.push_u32(seen_views.len() as u32);
            for [facing, seen] in exposures {
                w.push_u32(facing);
                w.push_u32(seen);
            }
            w.push_bytes(&seen_views);
            Ok(w.finish())
        }
        "tri_bvh_surface_nearest_batch" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let pt_count = r.read_u32()? as usize;
            let floats = pt_count
                .checked_mul(3)
                .ok_or_else(|| KernelError::invalid_value("points", "point count overflow"))?;
            let raw = r.read_f64_vec(floats)?;
            let points: Vec<[f64; 3]> = raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let results = bvh.surface_nearest_batch(&points);
            let mut w = BinWriter::with_capacity(results.len() * 64);
            for hit in results {
                push_surface_nearest_hit(&mut w, hit);
            }
            Ok(w.finish())
        }
        "tri_bvh_max_nearest_dist" => {
            let mut r = BinReader::new(payload);
            let handle = r.read_u64()?;
            let pt_count = r.read_u32()? as usize;
            let floats = pt_count
                .checked_mul(3)
                .ok_or_else(|| KernelError::invalid_value("points", "point count overflow"))?;
            let raw = r.read_f64_vec(floats)?;
            let points: Vec<[f64; 3]> = raw.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect();
            let bvh = rt
                .tri_bvhs
                .get(Handle(handle))
                .ok_or_else(KernelError::invalid_handle)?;
            let dist = bvh.max_nearest_dist(&points);
            Ok(dist.to_le_bytes().to_vec())
        }
        #[cfg(feature = "drawing")]
        "hlr_mesh_view_lines" => {
            let mut r = BinReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let right = r.read_vec3()?;
            let up = r.read_vec3()?;
            let toward = r.read_vec3()?;
            let crease_angle = r.read_f64()?;
            let work_limit_u32 = r.read_u32()?;
            let flags = r.read_u32()?;
            let id_len = r.read_u32()? as usize;
            if r.remaining() != id_len {
                return Err(malformed("hlr"));
            }
            let id_bytes = r.read_bytes(id_len)?;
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

            let mesh = rt.mesh(mesh_handle)?;
            Ok(match mesh_view_lines(mesh, &frame, &opts) {
                Ok(lines) => pack_rpc_reply(0, encode_hlr_lines(&lines)),
                Err(domain_err) => pack_rpc_reply(1, encode_drawing_error_json(&domain_err)),
            })
        }
        #[cfg(feature = "drawing")]
        "hlr_without_covered" => {
            let mut r = BinReader::new(payload);
            let ax = r.read_f64()?;
            let ay = r.read_f64()?;
            let bx = r.read_f64()?;
            let by = r.read_f64()?;
            let tol = r.read_f64()?;
            let vis_count = r.read_u32()? as usize;
            if !tol.is_finite() || tol < 0.0 {
                return Err(KernelError::invalid_value(
                    "tol",
                    "tolerance must be finite and >= 0",
                ));
            }
            let byte_len = vis_count
                .checked_mul(32)
                .ok_or_else(|| KernelError::invalid_value("visible", "byte length overflow"))?;
            let raw = r.read_bytes(byte_len)?;
            let mut vis = Vec::with_capacity(vis_count);
            for ch in raw.chunks_exact(32) {
                let mut seg = [0.0f64; 4];
                for k in 0..4 {
                    let b = &ch[k * 8..(k + 1) * 8];
                    seg[k] = f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
                }
                vis.push(seg);
            }
            let out = without_covered([ax, ay, bx, by], &vis, tol);
            let mut w = BinWriter::with_capacity(out.len() * 32);
            for seg in out {
                w.push_f64(seg[0]);
                w.push_f64(seg[1]);
                w.push_f64(seg[2]);
                w.push_f64(seg[3]);
            }
            Ok(w.finish())
        }
        #[cfg(feature = "drawing")]
        "raster2d_fill_rings" => {
            let mut r = BinReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let rgba_in = r.read_blob()?;
            let byte_len = check_rgba_len(width, height, rgba_in.len())?;
            let color = Rgba {
                r: r.read_f64()?,
                g: r.read_f64()?,
                b: r.read_f64()?,
                a: r.read_f64()?,
            };
            let ring_count = r.read_u32()? as usize;
            let mut lens = Vec::with_capacity(ring_count);
            let mut total = 0usize;
            for _ in 0..ring_count {
                let n = r.read_u32()? as usize;
                total = total
                    .checked_add(n)
                    .ok_or_else(|| malformed("fill_rings"))?;
                lens.push(n);
            }
            let expected = total
                .checked_mul(16)
                .ok_or_else(|| malformed("fill_rings"))?;
            if r.remaining() != expected {
                return Err(malformed("fill_rings"));
            }
            let mut owned_rings: Vec<Vec<[f64; 2]>> = Vec::with_capacity(ring_count);
            for len in lens {
                let mut ring = Vec::with_capacity(len);
                for _ in 0..len {
                    ring.push([r.read_f64()?, r.read_f64()?]);
                }
                owned_rings.push(ring);
            }
            if byte_len == 0 {
                return Ok(Vec::new());
            }
            let mut rgba = rgba_in.to_vec();
            let ring_slices: Vec<&[[f64; 2]]> = owned_rings.iter().map(Vec::as_slice).collect();
            fill_rings(
                &mut rgba[..byte_len],
                width as usize,
                height as usize,
                &ring_slices,
                color,
            );
            Ok(rgba)
        }
        #[cfg(feature = "drawing")]
        "raster2d_stroke_polyline" => {
            let mut r = BinReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let rgba_in = r.read_blob()?;
            let byte_len = check_rgba_len(width, height, rgba_in.len())?;
            let color = Rgba {
                r: r.read_f64()?,
                g: r.read_f64()?,
                b: r.read_f64()?,
                a: r.read_f64()?,
            };
            let stroke_width = r.read_f64()?;
            let point_count = r.read_u32()? as usize;
            let dash_count = r.read_u32()? as usize;
            let flags = r.read_u32()?;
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
                points.push([r.read_f64()?, r.read_f64()?]);
            }
            let dash = r.read_f64_vec(dash_count)?;
            if byte_len == 0 {
                return Ok(Vec::new());
            }
            let mut rgba = rgba_in.to_vec();
            stroke_polyline(
                &mut rgba[..byte_len],
                width as usize,
                height as usize,
                &points,
                stroke_width,
                color,
                if has_dash { Some(&dash) } else { None },
                closed,
            );
            Ok(rgba)
        }
        #[cfg(feature = "drawing")]
        "raster2d_fill_disk" => {
            let mut r = BinReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let cx = r.read_f64()?;
            let cy = r.read_f64()?;
            let radius = r.read_f64()?;
            let color = Rgba {
                r: r.read_f64()?,
                g: r.read_f64()?,
                b: r.read_f64()?,
                a: r.read_f64()?,
            };
            let rgba_in = r.read_blob()?;
            let byte_len = check_rgba_len(width, height, rgba_in.len())?;
            if byte_len == 0 {
                return Ok(Vec::new());
            }
            let mut rgba = rgba_in.to_vec();
            fill_disk(
                &mut rgba[..byte_len],
                width as usize,
                height as usize,
                cx,
                cy,
                radius,
                color,
            );
            Ok(rgba)
        }
        #[cfg(feature = "drawing")]
        "raster2d_stroke_ring" => {
            let mut r = BinReader::new(payload);
            let width = r.read_u32()?;
            let height = r.read_u32()?;
            let cx = r.read_f64()?;
            let cy = r.read_f64()?;
            let radius = r.read_f64()?;
            let stroke_width = r.read_f64()?;
            let color = Rgba {
                r: r.read_f64()?,
                g: r.read_f64()?,
                b: r.read_f64()?,
                a: r.read_f64()?,
            };
            let rgba_in = r.read_blob()?;
            let byte_len = check_rgba_len(width, height, rgba_in.len())?;
            if byte_len == 0 {
                return Ok(Vec::new());
            }
            let mut rgba = rgba_in.to_vec();
            stroke_ring(
                &mut rgba[..byte_len],
                width as usize,
                height as usize,
                cx,
                cy,
                radius,
                stroke_width,
                color,
            );
            Ok(rgba)
        }
        #[cfg(feature = "drawing")]
        "raster2d_downsample" => {
            let mut r = BinReader::new(payload);
            let src_width = r.read_u32()? as usize;
            let out_width = r.read_u32()? as usize;
            let out_height = r.read_u32()? as usize;
            let factor = r.read_u32()? as usize;
            if factor == 0 {
                return Err(KernelError::invalid_value("factor", "factor must be >= 1"));
            }
            let sh = out_height
                .checked_mul(factor)
                .ok_or_else(|| KernelError::invalid_value("height", "source height overflow"))?;
            let req_w = out_width
                .checked_mul(factor)
                .ok_or_else(|| KernelError::invalid_value("width", "source width overflow"))?;
            if src_width < req_w {
                return Err(KernelError::invalid_value(
                    "srcWidth",
                    "source width smaller than outWidth * factor",
                ));
            }
            let src_bytes = src_width
                .checked_mul(sh)
                .and_then(|px| px.checked_mul(4))
                .ok_or_else(|| KernelError::invalid_value("src", "source byte length overflow"))?;
            let src_in = r.read_blob()?;
            if src_in.len() < src_bytes {
                return Err(KernelError::invalid_value(
                    "src",
                    "source RGBA buffer smaller than required dimensions",
                ));
            }
            Ok(downsample(
                &src_in[..src_bytes],
                src_width,
                out_width,
                out_height,
                factor,
            ))
        }
        #[cfg(feature = "drawing")]
        "mask_fill" => {
            let mut r = BinReader::new(payload);
            let width = r.read_u32()? as usize;
            let height = r.read_u32()? as usize;
            let u0 = r.read_f64()?;
            let v0 = r.read_f64()?;
            let cell = r.read_f64()?;
            let pts_n = r.read_u32()? as usize;
            let mask_len = width
                .checked_mul(height)
                .ok_or_else(|| KernelError::invalid_value("mask", "mask size overflow"))?;
            let mask_in = r.read_blob()?;
            if mask_len > 0 && mask_in.len() < mask_len {
                return Err(KernelError::invalid_value(
                    "mask",
                    "mask buffer smaller than width * height",
                ));
            }
            let mut poly = Vec::with_capacity(pts_n);
            for _ in 0..pts_n {
                poly.push([r.read_f64()?, r.read_f64()?]);
            }
            if mask_len == 0 {
                return Ok(Vec::new());
            }
            let mut mask = mask_in.to_vec();
            mask_fill(
                &mut mask[..mask_len],
                MaskGrid {
                    u0,
                    v0,
                    w: width,
                    h: height,
                    cell,
                },
                &poly,
            );
            Ok(mask)
        }
        #[cfg(feature = "drawing")]
        "mask_iou" => {
            let mut r = BinReader::new(payload);
            let a = r.read_blob()?;
            let b = r.read_blob()?;
            Ok(match mask_iou(a, b) {
                Ok(res) => pack_rpc_reply(0, encode_mask_iou(res)),
                Err(domain_err) => pack_rpc_reply(1, encode_drawing_error_json(&domain_err)),
            })
        }
        #[cfg(feature = "drawing")]
        "silhouette_iou" => {
            let mut r = BinReader::new(payload);
            let mesh_handle = r.read_u64()?;
            let other_mesh_handle = r.read_u64()?;
            let right = r.read_vec3()?;
            let up = r.read_vec3()?;
            let toward = r.read_vec3()?;
            let cell = r.read_f64()?;
            let outline_count = r.read_u32()? as usize;
            let mut lens = Vec::with_capacity(outline_count);
            let mut total = 0usize;
            for _ in 0..outline_count {
                let n = r.read_u32()? as usize;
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
                    ring.push([r.read_f64()?, r.read_f64()?]);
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
            Ok(match res {
                Ok(val) => pack_rpc_reply(0, encode_mask_iou(val)),
                Err(domain_err) => pack_rpc_reply(1, encode_drawing_error_json(&domain_err)),
            })
        }
        #[cfg(feature = "drawing")]
        "perspective_iou" => {
            let mut r = BinReader::new(payload);
            let mesh_a_handle = r.read_u64()?;
            let mesh_b_handle = r.read_u64()?;
            let eye = r.read_vec3()?;
            let target = r.read_vec3()?;
            let up = r.read_vec3()?;
            let fov_y = r.read_f64()?;
            let pixels = r.read_u32()? as usize;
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
            Ok(match perspective_iou(mesh_a, mesh_b, &view) {
                Ok(val) => pack_rpc_reply(0, encode_mask_iou(val)),
                Err(domain_err) => pack_rpc_reply(1, encode_drawing_error_json(&domain_err)),
            })
        }
        _ => Err(KernelError::new(
            KernelErrorCode::CapabilityUnavailable,
            "method",
            format!("unknown or disabled BVH/drawing RPC method 'rpc.bvh_draw.{submethod}'"),
        )),
    }
}
