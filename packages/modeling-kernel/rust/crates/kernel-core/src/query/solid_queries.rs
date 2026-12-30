//! Lean spatial self-checks (`inspect`, `grounded`, `clearance`, `almost_touch`)
//! and normal-flag helper for solid handles.
//!
//! Reuses `mesh/geom.rs`, `mesh/bvh.rs`, and `ops/remesh_query.rs`
//! without pulling in `watertight.rs` or `interference.rs`.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};

use crate::error::KernelError;
use crate::mesh::bvh::{winding_number, Aabb};
use crate::mesh::geom::{
    add, cross, dot, face_newell, face_normal, length, scale, sub, volume_about, Vec3,
};
use crate::mesh::triangulate::triangulate_loop;
use crate::mesh::{EditMesh, EDGE_SHARP, NONE};
use crate::ops::remesh_query::{triangle_contact, triangle_distance2, Contact};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum VolumeUnavailableReason {
    OpenShell = 1,
    NonManifold = 2,
    DegenerateFaces = 3,
    NonPositiveVolume = 4,
    NonFiniteVolume = 5,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(i32)]
pub enum SpatialRelation {
    Disjoint = 1,
    Penetrating = 2,
    Touching = 3,
    Contained = 4,
}

#[derive(Debug, Clone, Copy)]
pub struct SolidInspectReport {
    pub min: Vec3,
    pub max: Vec3,
    /// Positive signed volume when `valid_solid`, signed volume for non-positive closed shells,
    /// or `f64::NAN` when unavailable (open shell, degenerate, non-manifold, non-finite).
    pub volume: f64,
    pub volume_unavailable_reason: Option<VolumeUnavailableReason>,
    /// Area-weighted surface face-vertex average (NOT volumetric center of mass).
    pub area_centroid: Vec3,
    pub vert_count: u32,
    pub edge_count: u32,
    pub tri_count: u32,
    pub face_count: u32,
    /// Closed topological shell (zero boundary edges, zero non-manifold edges, >= 1 face).
    pub watertight: bool,
    /// Zero non-manifold edges, zero non-manifold pinch vertices, and zero degenerate faces.
    pub manifold: bool,
    /// True iff `watertight && manifold && degenerate_count == 0` and volume is finite and > 0.
    pub valid_solid: bool,
    pub degenerate_count: u32,
    pub euler_char: i32,
}

fn find_uf(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn count_non_manifold_vertices(mesh: &EditMesh) -> u32 {
    // Track incident faces per vertex and union face pairs sharing an alive edge incident to that vertex.
    let mut vert_faces: HashMap<i32, Vec<i32>> = HashMap::new();
    for f in mesh.faces() {
        for v in mesh.face_vertices(f) {
            vert_faces.entry(v).or_default().push(f);
        }
    }
    let mut face_slot: HashMap<(i32, i32), usize> = HashMap::new();
    let mut parents: HashMap<i32, Vec<usize>> = HashMap::new();
    for (&v, faces) in &vert_faces {
        if faces.len() <= 1 {
            continue;
        }
        for (idx, &f) in faces.iter().enumerate() {
            face_slot.insert((v, f), idx);
        }
        parents.insert(v, (0..faces.len()).collect());
    }
    let edge_hw = (mesh.half_high_water / 2) as i32;
    for e in 0..edge_hw {
        if !mesh.is_edge_alive(e) {
            continue;
        }
        let h0 = (e * 2) as usize;
        let h1 = h0 + 1;
        let f0 = mesh.h_face[h0];
        let f1 = mesh.h_face[h1];
        if f0 == NONE || f1 == NONE || f0 == f1 {
            continue;
        }
        for v in [mesh.h_vert[h0], mesh.h_vert[h1]] {
            if let (Some(&i0), Some(&i1), Some(p)) = (
                face_slot.get(&(v, f0)),
                face_slot.get(&(v, f1)),
                parents.get_mut(&v),
            ) {
                let r0 = find_uf(p, i0);
                let r1 = find_uf(p, i1);
                if r0 != r1 {
                    p[r1] = r0;
                }
            }
        }
    }
    let mut bad = 0u32;
    for p in parents.values_mut() {
        let root0 = find_uf(p, 0);
        if (1..p.len()).any(|i| find_uf(p, i) != root0) {
            bad += 1;
        }
    }
    bad
}

/// Compute bounds, counts, watertight/manifold/validSolid flags, degenerate count, volume,
/// area-weighted surface centroid, and Euler characteristic.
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

    let area_centroid = if area_sum > 1e-12 {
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

    let non_manifold_verts = count_non_manifold_vertices(mesh);
    let manifold = non_manifold_edges == 0 && non_manifold_verts == 0 && degenerate_count == 0;
    let watertight = boundary_edges == 0 && non_manifold_edges == 0 && face_count > 0;
    let (volume, volume_unavailable_reason) = if !watertight {
        (f64::NAN, Some(VolumeUnavailableReason::OpenShell))
    } else if degenerate_count > 0 {
        (f64::NAN, Some(VolumeUnavailableReason::DegenerateFaces))
    } else if !manifold {
        (f64::NAN, Some(VolumeUnavailableReason::NonManifold))
    } else {
        let v = volume_about(mesh, area_centroid);
        if !v.is_finite() {
            (f64::NAN, Some(VolumeUnavailableReason::NonFiniteVolume))
        } else if v <= 0.0 {
            (v, Some(VolumeUnavailableReason::NonPositiveVolume))
        } else {
            (v, None)
        }
    };
    let valid_solid = watertight && manifold && volume_unavailable_reason.is_none();
    let euler_char = (vert_count as i32) - (edge_count as i32) + (face_count as i32);

    Ok(SolidInspectReport {
        min,
        max,
        volume,
        volume_unavailable_reason,
        area_centroid,
        vert_count,
        edge_count,
        tri_count,
        face_count,
        watertight,
        manifold,
        valid_solid,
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

fn consider_witness(
    cand: Vec3,
    t1: &[Vec3; 3],
    t2: &[Vec3; 3],
    scratch: &mut [f64; 6],
    best: &mut (f64, Vec3, Vec3),
) {
    let d1 = triangle_distance2(cand, t1[0], t1[1], t1[2], scratch);
    let p1 = [scratch[0], scratch[1], scratch[2]];
    let d2 = triangle_distance2(cand, t2[0], t2[1], t2[2], scratch);
    let p2 = [scratch[0], scratch[1], scratch[2]];
    let err = d1.max(d2);
    if err < best.0 {
        *best = (err, p1, p2);
    }
}

fn edge_plane_hit(p: Vec3, q: Vec3, tri: &[Vec3; 3]) -> Option<Vec3> {
    let n = cross(sub(tri[1], tri[0]), sub(tri[2], tri[0]));
    if dot(n, n) <= 1e-30 {
        return None;
    }
    let dp = dot(n, sub(p, tri[0]));
    let dq = dot(n, sub(q, tri[0]));
    let denom = dp - dq;
    if denom.abs() <= 1e-30 {
        return None;
    }
    let t = dp / denom;
    if !t.is_finite() || !(-1e-9..=1.0 + 1e-9).contains(&t) {
        return None;
    }
    let tc = t.clamp(0.0, 1.0);
    Some(add(p, scale(sub(q, p), tc)))
}

/// Compute witness points on `t1` and `t2` for a pair already known to touch or cross.
fn exact_contact_witness(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> (Vec3, Vec3) {
    let mut scratch = [0.0; 6];
    let mut best = (f64::INFINITY, t1[0], t2[0]);
    for i in 0..3 {
        consider_witness(t1[i], t1, t2, &mut scratch, &mut best);
        consider_witness(t2[i], t1, t2, &mut scratch, &mut best);
    }
    for i in 0..3 {
        let p0 = t1[i];
        let p1 = t1[(i + 1) % 3];
        if let Some(hit) = edge_plane_hit(p0, p1, t2) {
            consider_witness(hit, t1, t2, &mut scratch, &mut best);
        }
        let q0 = t2[i];
        let q1 = t2[(i + 1) % 3];
        if let Some(hit) = edge_plane_hit(q0, q1, t1) {
            consider_witness(hit, t1, t2, &mut scratch, &mut best);
        }
        for j in 0..3 {
            let e0 = t2[j];
            let e1 = t2[(j + 1) % 3];
            let (_, ca, cb) = segment_segment_closest(p0, p1, e0, e1);
            consider_witness(scale(add(ca, cb), 0.5), t1, t2, &mut scratch, &mut best);
        }
    }
    (best.1, best.2)
}

fn tri_pair_closest(t1: &[Vec3; 3], t2: &[Vec3; 3]) -> (Contact, f64, Vec3, Vec3) {
    let contact = triangle_contact(t1, t2);
    if contact != Contact::None {
        let (pa, pb) = exact_contact_witness(t1, t2);
        return (contact, 0.0, pa, pb);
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
            best_b = [scratch[0], scratch[1], scratch[2]];
        }
        let d2b = triangle_distance2(t2[i], t1[0], t1[1], t1[2], &mut scratch);
        if d2b < best_d2 {
            best_d2 = d2b;
            best_a = [scratch[0], scratch[1], scratch[2]];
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
    (Contact::None, best_d2, best_a, best_b)
}

struct MeshComponent {
    faces: Vec<i32>,
    bounds: Aabb,
    closed: bool,
    samples: Vec<Vec3>,
}

fn face_components(mesh: &EditMesh) -> Vec<MeshComponent> {
    let all_faces = mesh.faces();
    let mut visited: HashSet<i32> = HashSet::with_capacity(all_faces.len());
    let mut out = Vec::new();
    let mut queue = VecDeque::new();
    for start in all_faces {
        if !visited.insert(start) {
            continue;
        }
        queue.push_back(start);
        let mut faces = Vec::new();
        let mut bounds = Aabb::empty();
        let mut samples = Vec::new();
        let mut closed = true;
        while let Some(f) = queue.pop_front() {
            faces.push(f);
            let mut fc = [0.0; 3];
            let mut vc = 0usize;
            for h in mesh.face_halves(f) {
                let p = mesh.position(mesh.h_vert[h as usize]);
                bounds = bounds.union(Aabb::from_tri(p, p, p));
                fc = add(fc, p);
                vc += 1;
                if samples.len() < 8 {
                    samples.push(p);
                }
                let tf = mesh.h_face[(h ^ 1) as usize];
                if tf == NONE {
                    closed = false;
                } else if visited.insert(tf) {
                    queue.push_back(tf);
                }
            }
            if vc >= 3 && samples.len() < 16 {
                samples.push(scale(fc, 1.0 / vc as f64));
            }
        }
        out.push(MeshComponent {
            faces,
            bounds,
            closed,
            samples,
        });
    }
    out
}

fn bvh_point_dist_sq(bvh: &TriBvh, p: Vec3) -> f64 {
    if bvh.nodes.is_empty() {
        return f64::INFINITY;
    }
    let pt_box = Aabb::from_tri(p, p, p);
    let mut stack = vec![(0usize, aabb_pair_dist_sq(&bvh.nodes[0].bounds, &pt_box))];
    let mut best = f64::INFINITY;
    let mut scratch = [0.0; 6];
    while let Some((node_idx, lb)) = stack.pop() {
        if lb >= best {
            continue;
        }
        let n = &bvh.nodes[node_idx];
        if n.count > 0 {
            for &ti in &bvh.order[n.start..n.start + n.count] {
                let t = &bvh.tris[ti];
                let d2 = triangle_distance2(p, t[0], t[1], t[2], &mut scratch);
                if d2 < best {
                    best = d2;
                }
            }
        } else {
            let dl = aabb_pair_dist_sq(&bvh.nodes[n.left].bounds, &pt_box);
            let dr = aabb_pair_dist_sq(&bvh.nodes[n.right].bounds, &pt_box);
            if dl < dr {
                if dr < best {
                    stack.push((n.right, dr));
                }
                if dl < best {
                    stack.push((n.left, dl));
                }
            } else {
                if dl < best {
                    stack.push((n.left, dl));
                }
                if dr < best {
                    stack.push((n.right, dr));
                }
            }
        }
    }
    best
}

fn has_strict_containment(
    outer_mesh: &EditMesh,
    outer_comps: &[MeshComponent],
    outer_bvh: &TriBvh,
    inner_comps: &[MeshComponent],
) -> bool {
    let closed_outer_faces: Vec<i32> = outer_comps
        .iter()
        .filter(|c| c.closed)
        .flat_map(|c| c.faces.iter().copied())
        .collect();
    if closed_outer_faces.is_empty() {
        return false;
    }
    let scale_ref = outer_bvh.nodes[0]
        .bounds
        .min
        .iter()
        .chain(outer_bvh.nodes[0].bounds.max.iter())
        .fold(1.0f64, |acc, &v| acc.max(v.abs()));
    let surf_eps2 = (1e-9 * scale_ref).powi(2);

    for inner in inner_comps {
        let inside_any_box = outer_comps
            .iter()
            .any(|o| o.closed && aabb_contains_aabb(&o.bounds, &inner.bounds));
        if !inside_any_box {
            continue;
        }
        let Some(&sample) = inner
            .samples
            .iter()
            .find(|&&p| bvh_point_dist_sq(outer_bvh, p) > surf_eps2)
        else {
            continue;
        };
        if winding_number(outer_mesh, &closed_outer_faces, sample).abs() > 0.5 {
            return true;
        }
    }
    false
}

/// Exact surface distance & spatial relation between solids `a` and `b`.
/// Returns `(relation, dist, pt_a, pt_b)` where `pt_a` lies on `a`, `pt_b` lies on `b`,
/// and `||pt_a - pt_b|| == dist` across `Disjoint`, `Touching`, `Penetrating`, and `Contained`.
pub fn clearance_solid(
    a: &EditMesh,
    b: &EditMesh,
) -> Result<(SpatialRelation, f64, Vec3, Vec3), KernelError> {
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
    let mut saw_touch = false;
    let mut saw_cross = false;

    while let Some(entry) = heap.pop() {
        // Keep scanning zero-distance pairs after Touch so any Cross upgrades the relation.
        if entry.dist_sq > best_d2 || (saw_touch && entry.dist_sq > 0.0) {
            break;
        }
        let na = &bvh_a.nodes[entry.a];
        let nb = &bvh_b.nodes[entry.b];
        if na.count > 0 && nb.count > 0 {
            for &ia in &bvh_a.order[na.start..na.start + na.count] {
                for &ib in &bvh_b.order[nb.start..nb.start + nb.count] {
                    let (contact, d2, pa, pb) = tri_pair_closest(&bvh_a.tris[ia], &bvh_b.tris[ib]);
                    match contact {
                        Contact::Cross => {
                            saw_cross = true;
                            best_d2 = 0.0;
                            best_pt_a = pa;
                            best_pt_b = pb;
                            break;
                        }
                        Contact::Touch => {
                            if !saw_touch {
                                saw_touch = true;
                                best_d2 = 0.0;
                                best_pt_a = pa;
                                best_pt_b = pb;
                            }
                        }
                        Contact::None => {
                            if !saw_touch && d2 < best_d2 {
                                best_d2 = d2;
                                best_pt_a = pa;
                                best_pt_b = pb;
                            }
                        }
                    }
                }
                if saw_cross {
                    break;
                }
            }
            if saw_cross {
                break;
            }
        } else if na.count == 0 && (nb.count > 0 || aabb_volume(&na.bounds) >= aabb_volume(&nb.bounds)) {
            for child in [na.left, na.right] {
                let lb = aabb_pair_dist_sq(&bvh_a.nodes[child].bounds, &nb.bounds);
                if lb <= best_d2 {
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
                if lb <= best_d2 {
                    heap.push(HeapEntry {
                        dist_sq: lb,
                        a: entry.a,
                        b: child,
                    });
                }
            }
        }
    }

    if saw_cross {
        return Ok((SpatialRelation::Penetrating, 0.0, best_pt_a, best_pt_b));
    }

    // Per-component strict containment (handles multi-component join() solids and hollow cavities).
    let comps_a = face_components(a);
    let comps_b = face_components(b);
    let contained = has_strict_containment(a, &comps_a, &bvh_a, &comps_b)
        || has_strict_containment(b, &comps_b, &bvh_b, &comps_a);
    let relation = if contained {
        SpatialRelation::Contained
    } else if saw_touch {
        SpatialRelation::Touching
    } else {
        SpatialRelation::Disjoint
    };
    Ok((relation, best_d2.sqrt(), best_pt_a, best_pt_b))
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
        let (st, dist, pa, pb) = clearance_solid(&a, &b).unwrap();
        assert_eq!(st, SpatialRelation::Disjoint);
        assert!((dist - 0.08).abs() < 1e-6);
        assert!((length(sub(pa, pb)) - dist).abs() < 1e-6);

        let inner = make_box([0.2, 0.2, 0.2], [0.0, 0.5, 0.0]);
        let (st_in, dist_in, pa_in, pb_in) = clearance_solid(&a, &inner).unwrap();
        assert_eq!(st_in, SpatialRelation::Contained);
        assert!((dist_in - 0.4).abs() < 1e-6);
        assert!((length(sub(pa_in, pb_in)) - dist_in).abs() < 1e-6);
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
        let built = crate::query::export_mesh::export_mesh_to_built(
            &jaw,
            &crate::query::export_mesh::ExportMeshOptions {
                normals: crate::query::export_mesh::NormalMode {
                    shading: crate::query::export_mesh::NormalShading::Weighted {
                        bevel_borrow: None,
                        face_weight: BTreeMap::new(),
                    },
                    split: None,
                    sharp_angle_deg: Some(35.0),
                },
                ..Default::default()
            },
            crate::geometry::staging::OutputMode::Separate,
            crate::query::export_mesh::MissingUvPolicy::Error,
        )
        .unwrap();
        assert!(built.vertex_count > 0);
        assert_eq!(inspect_solid(&jaw).unwrap().degenerate_count, 0);
    }

    #[test]
    fn p0_05_geometry_validation_segments_cone_capsule_and_closed_loft() {
        use crate::ops::primitives::{append_cylinder, append_sphere, append_torus};
        use crate::ops::shapes::append_loft_ext;

        let mut m = EditMesh::new();
        // G02: reject invalid counts & overflow budgets before allocation
        assert!(append_box(&mut m, [1.0, 1.0, 1.0], [0, 1, 1], [0.0; 3], Attribution::default()).is_err());
        assert!(append_cylinder(&mut m, 0.5, 0.5, 1.0, 2, 1, false, [0.0; 3], Attribution::default()).is_err());
        assert!(append_cylinder(&mut m, 0.5, 0.5, 1.0, 8, 0, false, [0.0; 3], Attribution::default()).is_err());
        assert!(append_cylinder(&mut m, 0.5, 0.5, 1.0, 8, u32::MAX, false, [0.0; 3], Attribution::default()).is_err());
        assert!(append_sphere(&mut m, 1.0, 2, 8, [0.0; 3], Attribution::default()).is_err());
        assert!(append_sphere(&mut m, 1.0, 8, 1, [0.0; 3], Attribution::default()).is_err());
        assert!(append_sphere(&mut m, 1.0, 8, u32::MAX, [0.0; 3], Attribution::default()).is_err());
        assert!(append_torus(&mut m, 1.0, 0.2, 2, 8, 360.0, [0.0; 3], Attribution::default()).is_err());
        assert!(append_torus(&mut m, 1.0, 0.2, 8, 2, 360.0, [0.0; 3], Attribution::default()).is_err());
        // G10: capsule rejects negative length and invalid segment counts; 0 length yields sphere
        assert!(append_capsule(&mut m, 0.5, -0.1, 6, 16, [0.0; 3], Attribution::default()).is_err());
        assert!(append_capsule(&mut m, 0.5, 0.5, 1, 16, [0.0; 3], Attribution::default()).is_err());
        assert!(append_capsule(&mut m, 0.5, 0.5, 6, 2, [0.0; 3], Attribution::default()).is_err());
        let mut cap_sph = EditMesh::new();
        append_capsule(&mut cap_sph, 0.5, 0.0, 6, 16, [0.0; 3], Attribution::default()).unwrap();
        assert!(inspect_solid(&cap_sph).unwrap().valid_solid);

        // G03: segmented box [2, 3, 4] -> 2 * (6 + 8 + 12) = 52 faces
        let mut sbox = EditMesh::new();
        append_box(&mut sbox, [1.0, 2.0, 3.0], [2, 3, 4], [0.0; 3], Attribution::default()).unwrap();
        assert_eq!(inspect_solid(&sbox).unwrap().face_count, 52);

        // G07: cone via cylinder(0, r, ..., height_segs=5) -> 121 faces
        let mut cone5 = EditMesh::new();
        append_cylinder(&mut cone5, 0.0, 1.0, 2.0, 24, 5, false, [0.0; 3], Attribution::default()).unwrap();
        assert_eq!(inspect_solid(&cone5).unwrap().face_count, 121);

        // G20: closed torus loft (8 x 6) -> 48V / 48F watertight valid solid, euler = 0
        let mut rings = Vec::new();
        for r in 0..8 {
            let theta = (r as f64) * std::f64::consts::TAU / 8.0;
            let (st, ct) = theta.sin_cos();
            let mut ring = Vec::new();
            for k in 0..6 {
                let phi = (k as f64) * std::f64::consts::TAU / 6.0;
                let (sp, cp) = phi.sin_cos();
                let rad = 1.0 + 0.25 * cp;
                ring.push([rad * ct, 0.25 * sp, rad * st]);
            }
            rings.push(ring);
        }
        let mut torus_loft = EditMesh::new();
        append_loft_ext(&mut torus_loft, &rings, false, true, Attribution::default()).unwrap();
        let ti = inspect_solid(&torus_loft).unwrap();
        assert_eq!(ti.vert_count, 48);
        assert_eq!(ti.face_count, 48);
        assert!(ti.watertight && ti.manifold && ti.valid_solid);
        assert_eq!(ti.euler_char, 0);
        assert!(ti.volume > 0.0);
        assert!(append_loft_ext(&mut EditMesh::new(), &rings[..2], false, true, Attribution::default()).is_err());
    }

    #[test]
    fn p0_06_inspect_valid_solid_witnesses_and_spatial_relations() {
        use crate::ops::assembly::append_mesh;
        use crate::ops::primitives::append_cylinder;
        use crate::ops::shell_full::{shell_full, ShellDirection, ShellFullOptions};
        use crate::ops::wave2::flip_faces;

        // Q04: zero-scaled box is watertight topologically but NOT valid_solid
        let mut zero_box = make_box([1.0, 1.0, 1.0], [0.0; 3]);
        for v in 0..zero_box.vertex_high_water {
            if zero_box.is_vertex_alive(v) {
                zero_box.set_position(v, 0.0, 0.0, 0.0);
            }
        }
        let zi = inspect_solid(&zero_box).unwrap();
        assert!(zi.watertight);
        assert!(!zi.manifold);
        assert!(!zi.valid_solid);
        assert_eq!(zi.degenerate_count, 6);
        assert!(zi.volume.is_nan());
        assert_eq!(zi.volume_unavailable_reason, Some(VolumeUnavailableReason::DegenerateFaces));

        // Q04: inverted box fails valid_solid with NonPositiveVolume
        let mut inv_box = make_box([1.0, 1.0, 1.0], [0.0; 3]);
        let all_f = inv_box.faces();
        flip_faces(&mut inv_box, &all_f).unwrap();
        let ii = inspect_solid(&inv_box).unwrap();
        assert!(ii.watertight && ii.manifold && !ii.valid_solid);
        assert!(ii.volume < 0.0);
        assert_eq!(ii.volume_unavailable_reason, Some(VolumeUnavailableReason::NonPositiveVolume));

        // Q04: open cylinder reports NaN volume + OpenShell
        let mut open_cyl = EditMesh::new();
        append_cylinder(&mut open_cyl, 0.5, 0.5, 1.0, 16, 1, true, [0.0; 3], Attribution::default()).unwrap();
        let oi = inspect_solid(&open_cyl).unwrap();
        assert!(!oi.watertight && !oi.valid_solid);
        assert!(oi.volume.is_nan());
        assert_eq!(oi.volume_unavailable_reason, Some(VolumeUnavailableReason::OpenShell));

        // Q04: pinch vertex (two tetrahedra sharing a single vertex ID) is non-manifold
        let mut pinch = EditMesh::new();
        let apex = pinch.add_vertex(0.0, 0.0, 0.0).unwrap();
        let a1 = pinch.add_vertex(1.0, 0.0, 0.0).unwrap();
        let a2 = pinch.add_vertex(0.0, 1.0, 0.0).unwrap();
        let a3 = pinch.add_vertex(0.0, 0.0, 1.0).unwrap();
        let b1 = pinch.add_vertex(-1.0, 0.0, 0.0).unwrap();
        let b2 = pinch.add_vertex(0.0, -1.0, 0.0).unwrap();
        let b3 = pinch.add_vertex(0.0, 0.0, -1.0).unwrap();
        for lp in [
            [apex, a2, a1], [apex, a1, a3], [apex, a3, a2], [a1, a2, a3],
            [apex, b1, b2], [apex, b3, b1], [apex, b2, b3], [b1, b3, b2],
        ] {
            pinch.add_face(&lp, 0).unwrap();
        }
        let pi = inspect_solid(&pinch).unwrap();
        assert!(pi.watertight);
        assert!(!pi.manifold);
        assert!(!pi.valid_solid);
        assert_eq!(pi.volume_unavailable_reason, Some(VolumeUnavailableReason::NonManifold));

        // Q05: exact witness coordinates on disjoint pair + symmetry
        let a = make_box([1.0, 1.0, 1.0], [0.0, 0.0, 0.0]);
        let b = make_box([1.0, 1.0, 1.0], [2.0, 0.0, 0.0]);
        let (rel_ab, d_ab, pa, pb) = clearance_solid(&a, &b).unwrap();
        let (rel_ba, d_ba, pba, pbb) = clearance_solid(&b, &a).unwrap();
        assert_eq!(rel_ab, SpatialRelation::Disjoint);
        assert_eq!(rel_ba, SpatialRelation::Disjoint);
        assert!((d_ab - 1.0).abs() < 1e-6);
        assert!((d_ba - 1.0).abs() < 1e-6);
        assert!((pa[0] - 0.5).abs() < 1e-6);
        assert!((pb[0] - 1.5).abs() < 1e-6);
        assert!((length(sub(pa, pb)) - d_ab).abs() < 1e-6);
        assert!((pba[0] - 1.5).abs() < 1e-6);
        assert!((pbb[0] - 0.5).abs() < 1e-6);

        // Q05: piercing triangle pair witness lies strictly on BOTH triangles
        let t1 = [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 2.0, 0.0]];
        let t2 = [[0.5, 0.5, -1.0], [0.5, 0.5, 1.0], [1.5, 0.5, 0.0]];
        let (ct, cd, cw1, cw2) = tri_pair_closest(&t1, &t2);
        assert_eq!(ct, Contact::Cross);
        assert_eq!(cd, 0.0);
        let mut sc = [0.0; 6];
        assert!(triangle_distance2(cw1, t1[0], t1[1], t1[2], &mut sc).sqrt() < 1e-9);
        assert!(triangle_distance2(cw2, t2[0], t2[1], t2[2], &mut sc).sqrt() < 1e-9);
        assert!(length(sub(cw1, cw2)) < 1e-9);

        // Q06: flush touching boxes MUST report Touching (not Penetrating)
        let touch = make_box([1.0, 1.0, 1.0], [1.0, 0.0, 0.0]);
        let (rt, dt, pta, ptb) = clearance_solid(&a, &touch).unwrap();
        assert_eq!(rt, SpatialRelation::Touching);
        assert_eq!(dt, 0.0);
        assert!((pta[0] - 0.5).abs() < 1e-6 && (ptb[0] - 0.5).abs() < 1e-6);

        // Q06: overlapping boxes sharing a coplanar face still upgrade Touch -> Penetrating
        let flush_overlap = make_box([0.5, 1.0, 1.0], [0.25, 0.0, 0.0]);
        let (ro, do_, poa, pob) = clearance_solid(&a, &flush_overlap).unwrap();
        assert_eq!(ro, SpatialRelation::Penetrating);
        assert_eq!(do_, 0.0);
        assert!(length(sub(poa, pob)) < 1e-6);

        // Q06: multi-component join() containment + hollow shell non-containment
        let big = make_box([4.0, 4.0, 4.0], [0.0; 3]);
        let mut multi = make_box([1.0, 1.0, 1.0], [0.0; 3]);
        let far = make_box([1.0, 1.0, 1.0], [5.0, 0.0, 0.0]);
        append_mesh(&mut multi, &far, [0.0; 3], Attribution::default()).unwrap();
        let (rm, dm, pma, pmb) = clearance_solid(&big, &multi).unwrap();
        assert_eq!(rm, SpatialRelation::Contained);
        assert!((dm - 1.5).abs() < 1e-6);
        assert!((length(sub(pma, pmb)) - dm).abs() < 1e-6);

        let mut hollow = make_box([4.0, 4.0, 4.0], [0.0; 3]);
        let hf = hollow.faces();
        shell_full(
            &mut hollow,
            &hf,
            &[],
            &ShellFullOptions {
                thickness: 0.2,
                direction: ShellDirection::In,
                clamp: true,
                taper: None,
                folds: Vec::new(),
                label: 0,
                tolerance: 1e-5,
            },
        )
        .unwrap();
        assert_eq!(clearance_solid(&hollow, &a).unwrap().0, SpatialRelation::Disjoint);
        let wall_chip = make_box([0.05, 0.05, 0.05], [1.9, 0.0, 0.0]);
        assert_eq!(clearance_solid(&hollow, &wall_chip).unwrap().0, SpatialRelation::Contained);
    }
}
