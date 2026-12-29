//! Lean spatial self-checks (`inspect`, `grounded`, `clearance`, `almost_touch`)
//! and normal-mode render export for solid handles.
//!
//! Reuses `mesh/geom.rs`, `mesh/bvh.rs`, `mesh/triangulate.rs`, `ops/remesh_query.rs`,
//! and `geometry/staging.rs` without pulling in `watertight.rs` or `interference.rs`.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};

use crate::error::KernelError;
use crate::geometry::layout::{AttributeFormat, AttributeKind};
use crate::geometry::staging::{build_from_channels, ChannelBuffer, OutputMode, PrimitiveTopology, SubmeshInput};
use crate::mesh::bvh::{winding_number, Aabb};
use crate::mesh::geom::{
    add, dot, face_newell, face_normal, is_closed, length, normalize, scale, sub, volume_about,
    Vec3,
};
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SHARP, NONE};
use crate::ops::remesh_query::{triangle_contact, triangle_distance2, Contact};

#[derive(Debug, Clone, Copy)]
pub struct SolidInspectReport {
    pub min: Vec3,
    pub max: Vec3,
    pub volume: f64,
    pub centroid: Vec3,
    pub vert_count: u32,
    pub edge_count: u32,
    pub tri_count: u32,
    pub face_count: u32,
    pub watertight: bool,
    pub manifold: bool,
    pub degenerate_count: u32,
    pub euler_char: i32,
}

/// Compute bounds, counts, watertight/manifold flags, degenerate count, volume, centroid, and Euler characteristic.
pub fn inspect_solid(mesh: &EditMesh) -> Result<SolidInspectReport, KernelError> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    let mut vert_count = 0u32;
    for v in 0..mesh.vertex_high_water {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let p = mesh.position(v);
        for i in 0..3 {
            if p[i] < min[i] {
                min[i] = p[i];
            }
            if p[i] > max[i] {
                max[i] = p[i];
            }
        }
        vert_count += 1;
    }
    if vert_count == 0 {
        return Err(KernelError::precondition("mesh", "solid has no vertices"));
    }

    let mut face_count = 0u32;
    let mut tri_count = 0u32;
    let mut degenerate_count = 0u32;
    let mut area_sum = 0.0;
    let mut centroid_acc = [0.0; 3];
    let mut vert_sum = [0.0; 3];

    for f in mesh.faces() {
        let fv = mesh.face_vertices(f);
        if fv.len() < 3 {
            degenerate_count += 1;
            continue;
        }
        face_count += 1;
        tri_count += (fv.len() - 2) as u32;
        let nw = face_newell(mesh, f);
        let area = 0.5 * length(nw);
        let mut fc = [0.0; 3];
        for &v in &fv {
            let p = mesh.position(v);
            fc[0] += p[0];
            fc[1] += p[1];
            fc[2] += p[2];
        }
        let inv = 1.0 / (fv.len() as f64);
        fc = scale(fc, inv);
        vert_sum = add(vert_sum, fc);
        if !area.is_finite() || area <= 1e-12 {
            degenerate_count += 1;
        } else {
            area_sum += area;
            centroid_acc = add(centroid_acc, scale(fc, area));
        }
    }

    let centroid = if area_sum > 1e-12 {
        scale(centroid_acc, 1.0 / area_sum)
    } else if face_count > 0 {
        scale(vert_sum, 1.0 / (face_count as f64))
    } else {
        [
            0.5 * (min[0] + max[0]),
            0.5 * (min[1] + max[1]),
            0.5 * (min[2] + max[2]),
        ]
    };

    let mut edge_count = 0u32;
    let mut boundary_edges = 0u32;
    let mut non_manifold_edges = 0u32;
    let mut seen_undirected: HashMap<u64, u32> = HashMap::new();
    let edge_hw = (mesh.half_high_water / 2) as i32;
    for e in 0..edge_hw {
        if !mesh.is_edge_alive(e) {
            continue;
        }
        edge_count += 1;
        let h0 = (e * 2) as usize;
        let h1 = h0 + 1;
        let f0 = mesh.h_face[h0];
        let f1 = mesh.h_face[h1];
        if f0 == NONE || f1 == NONE {
            boundary_edges += 1;
        }
        if f0 == f1 && f0 != NONE {
            non_manifold_edges += 1;
        }
        let a = mesh.h_vert[h0];
        let b = mesh.h_vert[h1];
        let key = if a < b {
            ((a as u64) << 32) | (b as u64)
        } else {
            ((b as u64) << 32) | (a as u64)
        };
        let entry = seen_undirected.entry(key).or_insert(0);
        *entry += 1;
        if *entry > 1 {
            non_manifold_edges += 1;
        }
    }

    let manifold = non_manifold_edges == 0 && degenerate_count == 0;
    let watertight = boundary_edges == 0 && non_manifold_edges == 0 && face_count > 0;
    let volume = if watertight {
        volume_about(mesh, centroid)
    } else {
        0.0
    };
    let euler_char = (vert_count as i32) - (edge_count as i32) + (face_count as i32);

    Ok(SolidInspectReport {
        min,
        max,
        volume,
        centroid,
        vert_count,
        edge_count,
        tri_count,
        face_count,
        watertight,
        manifold,
        degenerate_count,
        euler_char,
    })
}

/// Check whether `mesh`'s minimum Y lies within `tol` of `target_y`.
/// Returns `(is_grounded, min_y, gap = min_y - target_y)`.
pub fn grounded_solid(
    mesh: &EditMesh,
    target_y: f64,
    tol: f64,
) -> Result<(bool, f64, f64), KernelError> {
    if !target_y.is_finite() || !tol.is_finite() || tol < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "targetY must be finite and tol must be finite and >= 0",
        ));
    }
    let mut min_y = f64::INFINITY;
    for v in 0..mesh.vertex_high_water {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let y = mesh.position(v)[1];
        if y < min_y {
            min_y = y;
        }
    }
    if !min_y.is_finite() {
        return Err(KernelError::precondition("mesh", "solid has no vertices"));
    }
    let gap = min_y - target_y;
    Ok((gap.abs() <= tol, min_y, gap))
}

// ---- Triangle-soup BVH distance for exact clearance / almost_touch ------------------------

struct TriNode {
    bounds: Aabb,
    left: usize,
    right: usize,
    start: usize,
    count: usize,
}

struct TriBvh {
    tris: Vec<[Vec3; 3]>,
    order: Vec<usize>,
    nodes: Vec<TriNode>,
}

fn extract_tris(mesh: &EditMesh) -> Vec<[Vec3; 3]> {
    let mut tris = Vec::new();
    for f in mesh.faces() {
        let fv = mesh.face_vertices(f);
        if fv.len() < 3 {
            continue;
        }
        let pts: Vec<Vec3> = fv.iter().map(|&v| mesh.position(v)).collect();
        if fv.len() == 3 {
            tris.push([pts[0], pts[1], pts[2]]);
        } else if let Some(idx) = triangulate_loop(&pts) {
            for ch in idx.chunks_exact(3) {
                tris.push([pts[ch[0]], pts[ch[1]], pts[ch[2]]]);
            }
        } else {
            for i in 1..(pts.len() - 1) {
                tris.push([pts[0], pts[i], pts[i + 1]]);
            }
        }
    }
    tris
}

fn tri_centroid_axis(t: &[Vec3; 3], axis: usize) -> f64 {
    (t[0][axis] + t[1][axis] + t[2][axis]) / 3.0
}

fn aabb_pair_dist_sq(a: &Aabb, b: &Aabb) -> f64 {
    let mut d2 = 0.0;
    for i in 0..3 {
        if a.max[i] < b.min[i] {
            let d = b.min[i] - a.max[i];
            d2 += d * d;
        } else if b.max[i] < a.min[i] {
            let d = a.min[i] - b.max[i];
            d2 += d * d;
        }
    }
    d2
}

fn aabb_contains_aabb(outer: &Aabb, inner: &Aabb) -> bool {
    (0..3).all(|i| outer.min[i] <= inner.min[i] && inner.max[i] <= outer.max[i])
}

impl TriBvh {
    fn build(tris: Vec<[Vec3; 3]>) -> Self {
        let n = tris.len();
        let order: Vec<usize> = (0..n).collect();
        let mut bvh = Self {
            tris,
            order,
            nodes: Vec::with_capacity(n.saturating_mul(2).max(1)),
        };
        if n > 0 {
            bvh.build_node(0, n);
        }
        bvh
    }

    fn build_node(&mut self, start: usize, end: usize) -> usize {
        let mut bounds = Aabb::empty();
        for &ti in &self.order[start..end] {
            let t = &self.tris[ti];
            bounds = bounds.union(Aabb::from_tri(t[0], t[1], t[2]));
        }
        let idx = self.nodes.len();
        let count = end - start;
        if count <= 4 {
            self.nodes.push(TriNode {
                bounds,
                left: 0,
                right: 0,
                start,
                count,
            });
            return idx;
        }
        let ex = bounds.max[0] - bounds.min[0];
        let ey = bounds.max[1] - bounds.min[1];
        let ez = bounds.max[2] - bounds.min[2];
        let axis = if ex >= ey && ex >= ez {
            0
        } else if ey >= ez {
            1
        } else {
            2
        };
        let mid = start + count / 2;
        let tris = &self.tris;
        self.order[start..end].select_nth_unstable_by(mid - start, |&a, &b| {
            tri_centroid_axis(&tris[a], axis).total_cmp(&tri_centroid_axis(&tris[b], axis))
        });
        self.nodes.push(TriNode {
            bounds,
            left: 0,
            right: 0,
            start,
            count: 0,
        });
        let left = self.build_node(start, mid);
        let right = self.build_node(mid, end);
        self.nodes[idx].left = left;
        self.nodes[idx].right = right;
        idx
    }
}

#[derive(Clone, Copy)]
struct HeapEntry {
    dist_sq: f64,
    a: usize,
    b: usize,
}

impl PartialEq for HeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.dist_sq == other.dist_sq
    }
}
impl Eq for HeapEntry {}
impl PartialOrd for HeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        other.dist_sq.total_cmp(&self.dist_sq)
    }
}

/// Closest points between line segments `p0..p1` and `q0..q1` (Ericson RTCD §5.1.9).
fn segment_segment_closest(p0: Vec3, p1: Vec3, q0: Vec3, q1: Vec3) -> (f64, Vec3, Vec3) {
    let d1 = sub(p1, p0);
    let d2 = sub(q1, q0);
    let r = sub(p0, q0);
    let a = dot(d1, d1);
    let e = dot(d2, d2);
    let f = dot(d2, r);
    const EPS: f64 = 1e-18;
    let (s, t) = if a <= EPS && e <= EPS {
        (0.0, 0.0)
    } else if a <= EPS {
        (0.0, (f / e).clamp(0.0, 1.0))
    } else {
        let c = dot(d1, r);
        if e <= EPS {
            ((-c / a).clamp(0.0, 1.0), 0.0)
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            let mut s_val = if denom != 0.0 {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let mut t_val = (b * s_val + f) / e;
            if t_val < 0.0 {
                t_val = 0.0;
                s_val = (-c / a).clamp(0.0, 1.0);
            } else if t_val > 1.0 {
                t_val = 1.0;
                s_val = ((b - c) / a).clamp(0.0, 1.0);
            }
            (s_val, t_val)
        }
    };
    let c1 = add(p0, scale(d1, s));
    let c2 = add(q0, scale(d2, t));
    let diff = sub(c1, c2);
    (dot(diff, diff), c1, c2)
}

fn tri_pair_closest(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> (bool, f64, Vec3, Vec3) {
    if triangle_contact(t1, t2) != Contact::None {
        let m1 = scale(add(add(t1[0], t1[1]), t1[2]), 1.0 / 3.0);
        return (true, 0.0, m1, m1);
    }
    let mut best_d2 = f64::INFINITY;
    let mut best_a = t1[0];
    let mut best_b = t2[0];
    let mut scratch = [0.0; 6];
    for i in 0..3 {
        let d2 = triangle_distance2(t1[i], t2[0], t2[1], t2[2], &mut scratch);
        if d2 < best_d2 {
            best_d2 = d2;
            best_a = t1[i];
            best_b = [scratch[3], scratch[4], scratch[5]];
        }
        let d2b = triangle_distance2(t2[i], t1[0], t1[1], t1[2], &mut scratch);
        if d2b < best_d2 {
            best_d2 = d2b;
            best_a = [scratch[3], scratch[4], scratch[5]];
            best_b = t2[i];
        }
    }
    for i in 0..3 {
        let p0 = t1[i];
        let p1 = t1[(i + 1) % 3];
        for j in 0..3 {
            let q0 = t2[j];
            let q1 = t2[(j + 1) % 3];
            let (d2, ca, cb) = segment_segment_closest(p0, p1, q0, q1);
            if d2 < best_d2 {
                best_d2 = d2;
                best_a = ca;
                best_b = cb;
            }
        }
    }
    (false, best_d2, best_a, best_b)
}

/// Exact distance & overlap status between solids `a` and `b`.
/// Returns `(status, dist, pt_a, pt_b)` where `status`: `1` = clear/touching, `2` = overlapping/penetrating.
pub fn clearance_solid(a: &EditMesh, b: &EditMesh) -> Result<(i32, f64, Vec3, Vec3), KernelError> {
    let tris_a = extract_tris(a);
    let tris_b = extract_tris(b);
    if tris_a.is_empty() || tris_b.is_empty() {
        return Err(KernelError::precondition(
            "mesh",
            "both solids must have at least one face",
        ));
    }
    let bvh_a = TriBvh::build(tris_a);
    let bvh_b = TriBvh::build(tris_b);

    let mut heap = BinaryHeap::new();
    heap.push(HeapEntry {
        dist_sq: aabb_pair_dist_sq(&bvh_a.nodes[0].bounds, &bvh_b.nodes[0].bounds),
        a: 0,
        b: 0,
    });

    let mut best_d2 = f64::INFINITY;
    let mut best_pt_a = bvh_a.tris[0][0];
    let mut best_pt_b = bvh_b.tris[0][0];
    let mut overlapped = false;

    while let Some(entry) = heap.pop() {
        if entry.dist_sq >= best_d2 {
            break;
        }
        let na = &bvh_a.nodes[entry.a];
        let nb = &bvh_b.nodes[entry.b];
        if na.count > 0 && nb.count > 0 {
            for &ia in &bvh_a.order[na.start..na.start + na.count] {
                for &ib in &bvh_b.order[nb.start..nb.start + nb.count] {
                    let (hit, d2, pa, pb) = tri_pair_closest(&bvh_a.tris[ia], &bvh_b.tris[ib]);
                    if hit {
                        overlapped = true;
                        best_d2 = 0.0;
                        best_pt_a = pa;
                        best_pt_b = pb;
                        break;
                    }
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best_pt_a = pa;
                        best_pt_b = pb;
                    }
                }
                if overlapped {
                    break;
                }
            }
            if overlapped {
                break;
            }
        } else if na.count == 0 && (nb.count > 0 || aabb_volume(&na.bounds) >= aabb_volume(&nb.bounds)) {
            for child in [na.left, na.right] {
                let lb = aabb_pair_dist_sq(&bvh_a.nodes[child].bounds, &nb.bounds);
                if lb < best_d2 {
                    heap.push(HeapEntry {
                        dist_sq: lb,
                        a: child,
                        b: entry.b,
                    });
                }
            }
        } else {
            for child in [nb.left, nb.right] {
                let lb = aabb_pair_dist_sq(&na.bounds, &bvh_b.nodes[child].bounds);
                if lb < best_d2 {
                    heap.push(HeapEntry {
                        dist_sq: lb,
                        a: entry.a,
                        b: child,
                    });
                }
            }
        }
    }

    // Strict containment check (no surface crossing, one closed solid completely inside the other).
    if !overlapped {
        let ba = &bvh_a.nodes[0].bounds;
        let bb = &bvh_b.nodes[0].bounds;
        if aabb_contains_aabb(bb, ba) && is_closed(b) {
            let sample = bvh_a.tris[0][0];
            if winding_number(b, &b.faces(), sample).abs() > 0.5 {
                overlapped = true;
                best_d2 = 0.0;
                best_pt_a = sample;
                best_pt_b = sample;
            }
        } else if aabb_contains_aabb(ba, bb) && is_closed(a) {
            let sample = bvh_b.tris[0][0];
            if winding_number(a, &a.faces(), sample).abs() > 0.5 {
                overlapped = true;
                best_d2 = 0.0;
                best_pt_a = sample;
                best_pt_b = sample;
            }
        }
    }

    let status = if overlapped { 2 } else { 1 };
    Ok((status, best_d2.sqrt(), best_pt_a, best_pt_b))
}

#[inline]
fn aabb_volume(b: &Aabb) -> f64 {
    (b.max[0] - b.min[0]).max(0.0)
        * (b.max[1] - b.min[1]).max(0.0)
        * (b.max[2] - b.min[2]).max(0.0)
}

// ---- Normals persistence & normal-mode render export --------------------------------------

/// Mark/clear `EDGE_SHARP` across alive edges according to `normal_mode`:
/// - `0`: flat (mark all edges sharp)
/// - `1`: smooth (clear all `EDGE_SHARP`)
/// - `2`: weighted/auto-sharp (mark edges whose dihedral angle exceeds `sharp_angle_deg`)
pub fn apply_solid_normals(
    mesh: &mut EditMesh,
    normal_mode: u8,
    sharp_angle_deg: f64,
) -> Result<(), KernelError> {
    if normal_mode > 2 {
        return Err(KernelError::invalid_value(
            "normalMode",
            "expected 0 (flat), 1 (smooth), or 2 (weighted)",
        ));
    }
    if normal_mode == 2
        && (!sharp_angle_deg.is_finite() || !(0.0..=180.0).contains(&sharp_angle_deg))
    {
        return Err(KernelError::invalid_value(
            "sharpAngleDeg",
            "must be finite and within [0, 180]",
        ));
    }
    let cos_thresh = sharp_angle_deg.to_radians().cos();
    let edge_hw = (mesh.half_high_water / 2) as i32;
    for e in 0..edge_hw {
        if !mesh.is_edge_alive(e) {
            continue;
        }
        let eu = e as usize;
        match normal_mode {
            0 => mesh.e_flags[eu] |= EDGE_SHARP,
            1 => mesh.e_flags[eu] &= !EDGE_SHARP,
            2 => {
                let f0 = mesh.h_face[eu * 2];
                let f1 = mesh.h_face[eu * 2 + 1];
                if f0 != NONE && f1 != NONE {
                    let n0 = face_normal(mesh, f0);
                    let n1 = face_normal(mesh, f1);
                    if dot(n0, n1) < cos_thresh {
                        mesh.e_flags[eu] |= EDGE_SHARP;
                    } else {
                        mesh.e_flags[eu] &= !EDGE_SHARP;
                    }
                }
            }
            _ => unreachable!(),
        }
    }
    Ok(())
}

/// Build `EditMesh.last_built` respecting `normal_mode`:
/// - `0`: flat (delegates to `EditMesh::build_render_mesh`)
/// - `1`: smooth (unit-averaged normals across non-sharp incident faces within `sharp_angle_deg`)
/// - `2`: weighted (area-weighted normals across non-sharp incident faces within `sharp_angle_deg`)
pub fn build_solid_render_mesh(
    mesh: &mut EditMesh,
    output_mode: OutputMode,
    normal_mode: u8,
    sharp_angle_deg: f64,
) -> Result<(), KernelError> {
    if normal_mode == 0 {
        return mesh.build_render_mesh(output_mode).map(|_| ());
    }
    if normal_mode > 2 {
        return Err(KernelError::invalid_value(
            "normalMode",
            "expected 0 (flat), 1 (smooth), or 2 (weighted)",
        ));
    }
    if !sharp_angle_deg.is_finite() || !(0.0..=180.0).contains(&sharp_angle_deg) {
        return Err(KernelError::invalid_value(
            "sharpAngleDeg",
            "must be finite and within [0, 180]",
        ));
    }
    let alive_faces = mesh.faces();
    if alive_faces.is_empty() {
        return Err(KernelError::invalid_value(
            "mesh",
            "cannot build render mesh from empty solid",
        ));
    }

    let has_uv0 = mesh.channels[CornerChannelKind::Uv0 as usize]
        .as_ref()
        .is_some_and(|c| c.set.iter().any(|&s| s != 0));
    let has_color = mesh.channels[CornerChannelKind::Color as usize]
        .as_ref()
        .is_some_and(|c| c.set.iter().any(|&s| s != 0));

    let cos_thresh = sharp_angle_deg.to_radians().cos();
    let mut face_n: HashMap<i32, Vec3> = HashMap::with_capacity(alive_faces.len());
    let mut face_w: HashMap<i32, f64> = HashMap::with_capacity(alive_faces.len());
    let mut vert_faces: HashMap<i32, Vec<i32>> = HashMap::new();
    for &f in &alive_faces {
        let nw = face_newell(mesh, f);
        let len = length(nw);
        let n = if len > 1e-12 {
            scale(nw, 1.0 / len)
        } else {
            [0.0, 1.0, 0.0]
        };
        face_n.insert(f, n);
        face_w.insert(f, if normal_mode == 2 { 0.5 * len } else { 1.0 });
        for v in mesh.face_vertices(f) {
            vert_faces.entry(v).or_default().push(f);
        }
    }

    let slot_count = mesh.material_names.len().max(1);
    let mut by_slot: Vec<Vec<i32>> = vec![Vec::new(); slot_count];
    for &f in &alive_faces {
        let slot = (mesh.f_material[f as usize].max(0) as usize).min(slot_count - 1);
        by_slot[slot].push(f);
    }

    let mut pos_bytes: Vec<u8> = Vec::new();
    let mut norm_bytes: Vec<u8> = Vec::new();
    let mut uv_bytes: Vec<u8> = Vec::new();
    let mut color_bytes: Vec<u8> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut submeshes: Vec<SubmeshInput> = Vec::new();
    let mut slot_names: Vec<String> = Vec::new();
    let mut vertex_count: u32 = 0;

    for (slot_idx, slot_faces) in by_slot.iter().enumerate() {
        if slot_faces.is_empty() {
            continue;
        }
        let compact_slot = slot_names.len() as u32;
        let index_offset = indices.len() as u32;
        let mut slot_vert_count: u32 = 0;
        for &f in slot_faces {
            let halves = mesh.face_halves(f);
            if halves.len() < 3 {
                continue;
            }
            let fn_f = face_n[&f];
            let base = vertex_count;
            let pts: Vec<Vec3> = halves
                .iter()
                .map(|&h| mesh.position(mesh.h_vert[h as usize]))
                .collect();
            for (k, &h) in halves.iter().enumerate() {
                let v = mesh.h_vert[h as usize];
                let p = pts[k];
                let mut acc = scale(fn_f, face_w[&f]);
                if let Some(inc) = vert_faces.get(&v) {
                    for &g in inc {
                        if g == f {
                            continue;
                        }
                        let ng = face_n[&g];
                        if dot(fn_f, ng) >= cos_thresh {
                            // Respect explicit EDGE_SHARP on edges shared directly between f and g.
                            let shared_sharp = halves.iter().any(|&fh| {
                                let twin = (fh ^ 1) as usize;
                                mesh.h_face[twin] == g
                                    && (mesh.e_flags[(fh >> 1) as usize] & EDGE_SHARP) != 0
                            });
                            if !shared_sharp {
                                acc = add(acc, scale(ng, face_w[&g]));
                            }
                        }
                    }
                }
                let n = {
                    let nn = normalize(acc);
                    if dot(nn, nn) > 0.5 { nn } else { fn_f }
                };
                for &c in &p {
                    pos_bytes.extend_from_slice(&(c as f32).to_le_bytes());
                }
                for &c in &n {
                    norm_bytes.extend_from_slice(&(c as f32).to_le_bytes());
                }
                if has_uv0 {
                    let uv = mesh
                        .corner(CornerChannelKind::Uv0, h)
                        .unwrap_or(&[0.0, 0.0]);
                    uv_bytes.extend_from_slice(&uv[0].to_le_bytes());
                    uv_bytes.extend_from_slice(&uv[1].to_le_bytes());
                }
                if has_color {
                    let col = mesh
                        .corner(CornerChannelKind::Color, h)
                        .unwrap_or(&[1.0, 1.0, 1.0, 1.0]);
                    for &c in col {
                        color_bytes.extend_from_slice(&c.to_le_bytes());
                    }
                }
                vertex_count += 1;
                slot_vert_count += 1;
            }
            if halves.len() == 3 {
                indices.extend_from_slice(&[base, base + 1, base + 2]);
            } else if let Some(tri) = triangulate_loop(&pts) {
                for idx in tri {
                    indices.push(base + (idx as u32));
                }
            } else {
                for i in 1..(halves.len() - 1) {
                    indices.extend_from_slice(&[base, base + (i as u32), base + (i as u32) + 1]);
                }
            }
        }
        let index_count = (indices.len() as u32) - index_offset;
        if index_count > 0 {
            submeshes.push(SubmeshInput {
                index_offset: Some(index_offset),
                index_count: Some(index_count),
                vertex_count: Some(slot_vert_count),
                topology: PrimitiveTopology::TriangleList,
                material_slot: Some(compact_slot),
            });
            slot_names.push(
                mesh.material_names
                    .get(slot_idx)
                    .cloned()
                    .unwrap_or_else(|| "Default".to_string()),
            );
        }
    }

    let mut channels = vec![
        ChannelBuffer {
            kind: AttributeKind::Position,
            format: AttributeFormat::Float32x3,
            bytes: pos_bytes,
        },
        ChannelBuffer {
            kind: AttributeKind::Normal,
            format: AttributeFormat::Float32x3,
            bytes: norm_bytes,
        },
    ];
    if has_uv0 {
        channels.push(ChannelBuffer {
            kind: AttributeKind::Uv,
            format: AttributeFormat::Float32x2,
            bytes: uv_bytes,
        });
    }
    if has_color {
        channels.push(ChannelBuffer {
            kind: AttributeKind::Color,
            format: AttributeFormat::Float32x4,
            bytes: color_bytes,
        });
    }
    let mut built = build_from_channels(
        vertex_count,
        &channels,
        &indices,
        &submeshes,
        slot_names.len().max(1) as u32,
        output_mode,
    )?;
    built.material_slots = if slot_names.is_empty() {
        vec!["Default".to_string()]
    } else {
        slot_names
    };
    mesh.last_built = Some(built);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::bevel_full::{bevel_full, BevelFullOptions};
    use crate::ops::boolean_full::{boolean_op_full, BooleanFullOptions, BooleanOnPartial};
    use crate::ops::boolean_job::BooleanJobOp;
    use crate::ops::panel_full::{panel_line_full, PanelLineOptions, PanelProfile, PanelTarget};
    use crate::ops::primitives::{append_box, Attribution};
    use crate::ops::shapes::append_loft;
    use crate::ops::solid_dir::{
        resolve_dir_edges, resolve_dir_faces, DIR_ALL, DIR_BACK, DIR_BOTTOM, DIR_FRONT, DIR_LEFT,
        DIR_RIGHT, DIR_SHARP_ONLY, DIR_SIDES, DIR_TOP, DIR_VERTICAL,
    };
    use crate::ops::solid_shapes::{append_capsule, append_extrude2d};
    use std::collections::BTreeMap;

    fn make_box(size: [f64; 3], center: [f64; 3]) -> EditMesh {
        let mut m = EditMesh::new();
        append_box(&mut m, size, [1, 1, 1], center, Attribution::default()).unwrap();
        m
    }

    fn dome_ring(y: f64, rx: f64, rz: f64, n: usize) -> Vec<Vec3> {
        // CCW viewed from +Y in Y-up right-handed coordinates so append_loft is outward-facing.
        (0..n)
            .map(|i| {
                let a = (i as f64) * std::f64::consts::TAU / (n as f64);
                [rx * a.cos(), y, -rz * a.sin()]
            })
            .collect()
    }

    #[test]
    fn dir_selector_covers_all_9_directions_and_sharp_edges() {
        let box_m = make_box([1.0, 2.0, 3.0], [0.0, 1.0, 0.0]);
        for mask in [DIR_TOP, DIR_BOTTOM, DIR_LEFT, DIR_RIGHT, DIR_FRONT, DIR_BACK] {
            assert_eq!(resolve_dir_faces(&box_m, mask, 35.0).unwrap().len(), 1);
        }
        assert_eq!(resolve_dir_faces(&box_m, DIR_SIDES, 35.0).unwrap().len(), 4);
        assert_eq!(resolve_dir_faces(&box_m, DIR_VERTICAL, 35.0).unwrap().len(), 2);
        assert_eq!(resolve_dir_faces(&box_m, DIR_ALL, 35.0).unwrap().len(), 6);
        assert_eq!(
            resolve_dir_edges(&box_m, DIR_TOP | DIR_SHARP_ONLY, 35.0, 25.0)
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            resolve_dir_edges(&box_m, DIR_VERTICAL | DIR_SHARP_ONLY, 35.0, 25.0)
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            resolve_dir_edges(&box_m, DIR_ALL | DIR_SHARP_ONLY, 35.0, 25.0)
                .unwrap()
                .len(),
            12
        );
    }

    #[test]
    fn capsule_extrude2d_and_spatial_checks_hold() {
        let mut cap = EditMesh::new();
        append_capsule(&mut cap, 0.25, 1.0, 6, 16, [0.0, 0.75, 0.0], Attribution::default()).unwrap();
        let ci = inspect_solid(&cap).unwrap();
        assert!(ci.watertight && ci.manifold && ci.degenerate_count == 0);
        assert!((ci.min[1] - 0.0).abs() < 1e-6);
        assert!(grounded_solid(&cap, 0.0, 1e-4).unwrap().0);

        let mut frame = EditMesh::new();
        let pts = [
            [-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0],
            [-0.4, -0.4], [-0.4, 0.4], [0.4, 0.4], [0.4, -0.4],
        ];
        append_extrude2d(&mut frame, &pts, &[4, 4], 0.5, 2, Attribution::default()).unwrap();
        let fi = inspect_solid(&frame).unwrap();
        assert!(fi.watertight && fi.manifold);
        assert!((fi.volume - (4.0 - 0.64) * 0.5).abs() < 1e-4);

        let a = make_box([1.0, 1.0, 1.0], [0.0, 0.5, 0.0]);
        let b = make_box([1.0, 1.0, 1.0], [1.08, 0.5, 0.0]);
        let (st, dist, _, _) = clearance_solid(&a, &b).unwrap();
        assert_eq!(st, 1);
        assert!((dist - 0.08).abs() < 1e-6);

        let inner = make_box([0.2, 0.2, 0.2], [0.0, 0.5, 0.0]);
        let (st_in, dist_in, _, _) = clearance_solid(&a, &inner).unwrap();
        assert_eq!(st_in, 2);
        assert_eq!(dist_in, 0.0);
    }

    /// Regression test for curved loft `panel_line_full` V/U groove miter & safe-depth clamping.
    #[test]
    fn panel_full_vu_curved_loft_repro() {
        let mut curved = EditMesh::new();
        let c_rings = vec![
            dome_ring(0.0, 0.14, 0.16, 16),
            dome_ring(0.05, 0.148, 0.168, 16),
            dome_ring(0.10, 0.135, 0.15, 16),
            dome_ring(0.145, 0.102, 0.112, 16),
            dome_ring(0.15, 0.095, 0.105, 16),
            dome_ring(0.19, 0.04, 0.05, 16),
        ];
        append_loft(&mut curved, &c_rings, true, Attribution::default()).unwrap();
        let faces = curved.faces();
        let res = panel_line_full(
            &mut curved,
            PanelTarget::Plane {
                faces,
                point: [0.0, 0.145, 0.0],
                normal: [0.25, 0.92, 0.3],
            },
            &PanelLineOptions {
                width: 0.0032,
                depth: 0.006,
                profile: PanelProfile::V,
                material: None,
                tolerance: 1e-5,
            },
            Attribution::default(),
        );
        assert!(
            res.is_ok(),
            "expected curved V groove to succeed without flipped faces, got: {:?}",
            res.err().map(|e| (e.code, e.message, e.detail_json))
        );
    }

    #[test]
    fn dir_selector_bool_and_bevel_baseline_ok() {
        // Sanity check for PR 1 core operators (synthetic curved dome/jaw baseline).
        use crate::ops::shell_full::{shell_full, ShellDirection, ShellFullOptions};
        use crate::ops::solid_dir::DIR_BOTTOM;
        use crate::uv::auto_uv;
        use crate::mesh::CornerChannelKind;

        let mut dome = EditMesh::new();
        let dome_rings = vec![
            dome_ring(0.0, 0.14, 0.16, 16),
            dome_ring(0.06, 0.15, 0.17, 16),
            dome_ring(0.14, 0.12, 0.13, 16),
            dome_ring(0.18, 0.04, 0.05, 16),
        ];
        append_loft(&mut dome, &dome_rings, true, Attribution::default()).unwrap();
        let all_f = dome.faces();
        let open_f = resolve_dir_faces(&dome, DIR_BOTTOM, 20.0).unwrap();
        shell_full(
            &mut dome,
            &all_f,
            &open_f,
            &ShellFullOptions {
                thickness: 0.012,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        let mut visor_cut = EditMesh::new();
        let cut_rings = vec![
            dome_ring(0.04, 0.11, 0.10, 12)
                .into_iter()
                .map(|p| [p[0], p[1], p[2] + 0.13])
                .collect(),
            dome_ring(0.11, 0.12, 0.10, 12)
                .into_iter()
                .map(|p| [p[0], p[1], p[2] + 0.13])
                .collect(),
        ];
        append_loft(&mut visor_cut, &cut_rings, true, Attribution::default()).unwrap();
        let res6 = boolean_op_full(
            &mut dome,
            Some(&visor_cut),
            BooleanJobOp::Difference,
            &BooleanFullOptions {
                on_partial: BooleanOnPartial::Error,
                ..Default::default()
            },
        );
        assert!(res6.is_ok());

        let mut jaw = make_box([0.22, 0.10, 0.14], [0.0, 0.0, 0.0]);
        let pocket = make_box([0.08, 0.06, 0.08], [0.0, 0.020001, 0.05]);
        boolean_op_full(
            &mut jaw,
            Some(&pocket),
            BooleanJobOp::Difference,
            &BooleanFullOptions::default(),
        )
        .unwrap();
        let edges = resolve_dir_edges(&jaw, DIR_ALL | DIR_SHARP_ONLY, 35.0, 25.0).unwrap();
        bevel_full(
            &mut jaw,
            &edges,
            &BevelFullOptions {
                width: 0.008,
                segments: 2,
                material: None,
                tolerance: 1e-5,
                per_edge: BTreeMap::new(),
            },
            Attribution::default(),
        )
        .unwrap();
        let jf = jaw.faces();
        auto_uv(&mut jaw, &jf, 45.0, true, 512, 2.0, true, CornerChannelKind::Uv0).unwrap();
        build_solid_render_mesh(&mut jaw, OutputMode::Separate, 2, 35.0).unwrap();
        assert_eq!(inspect_solid(&jaw).unwrap().degenerate_count, 0);
    }
}
