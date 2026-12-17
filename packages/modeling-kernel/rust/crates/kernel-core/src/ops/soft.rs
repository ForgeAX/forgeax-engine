//! Soft-selection falloff, rigid/proportional vertex transforms, ellipsoid spherize,
//! and shared deformation validation/reporting.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{
    cross, dot, face_centroid, faces_volume_about, length, newell, sub, Vec3,
};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, NONE};

pub const MAX_REPORTED: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FalloffCurve {
    Smooth = 0,
    Linear = 1,
    Sharp = 2,
    Constant = 3,
}

impl FalloffCurve {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Smooth),
            1 => Some(Self::Linear),
            2 => Some(Self::Sharp),
            3 => Some(Self::Constant),
            _ => None,
        }
    }

    #[inline]
    pub fn eval(self, x: f64) -> f64 {
        match self {
            Self::Smooth => x * x * (3.0 - 2.0 * x),
            Self::Linear => x,
            Self::Sharp => x * x,
            Self::Constant => 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FalloffDistance {
    Euclidean = 0,
    Connected = 1,
}

impl FalloffDistance {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Euclidean),
            1 => Some(Self::Connected),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FalloffSpec {
    pub radius: f64,
    pub curve: FalloffCurve,
    pub distance: FalloffDistance,
}

#[derive(Debug, Clone, Copy)]
pub enum WeightedTransform {
    Translate {
        offset: Vec3,
    },
    Scale {
        factor: Vec3,
        pivot: Vec3,
    },
    Rotate {
        axis: u8,
        degrees: f64,
        pivot: Vec3,
    },
}

impl WeightedTransform {
    pub fn eval(&self, p: Vec3, w: f64) -> Vec3 {
        match *self {
            Self::Translate { offset } => [
                p[0] + offset[0] * w,
                p[1] + offset[1] * w,
                p[2] + offset[2] * w,
            ],
            Self::Scale { factor, pivot } => {
                let (fx, fy, fz) = if w == 1.0 {
                    (factor[0], factor[1], factor[2])
                } else {
                    (
                        1.0 + (factor[0] - 1.0) * w,
                        1.0 + (factor[1] - 1.0) * w,
                        1.0 + (factor[2] - 1.0) * w,
                    )
                };
                [
                    pivot[0] + (p[0] - pivot[0]) * fx,
                    pivot[1] + (p[1] - pivot[1]) * fy,
                    pivot[2] + (p[2] - pivot[2]) * fz,
                ]
            }
            Self::Rotate {
                axis,
                degrees,
                pivot,
            } => {
                let a = ((degrees * w) % 360.0).to_radians();
                let c = crate::dmath::cos(a);
                let s = crate::dmath::sin(a);
                let x = p[0] - pivot[0];
                let y = p[1] - pivot[1];
                let z = p[2] - pivot[2];
                let q = match axis {
                    0 => [x, c * y - s * z, s * y + c * z],
                    1 => [c * x + s * z, y, -s * x + c * z],
                    _ => [c * x - s * y, s * x + c * y, z],
                };
                [q[0] + pivot[0], q[1] + pivot[1], q[2] + pivot[2]]
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct DeformReport {
    pub moved_vertices: usize,
    pub touched_faces: usize,
    pub max_displacement: f64,
    pub max_at: Vec3,
    pub closed: bool,
    pub volume_before: f64,
    pub volume_after: f64,
    pub inverted: Vec<i32>,
    pub collapsed: Vec<i32>,
    pub folded: Vec<i32>,
    pub flagged_at: Vec<Vec3>,
}

#[derive(Debug, Clone)]
pub struct SoftTransformReport {
    pub deform: DeformReport,
    pub weighted: usize,
    pub symmetry_x: bool,
    pub mirrored: usize,
    pub unmatched_count: usize,
    pub unmatched_verts: Vec<i32>,
    pub unmatched_at: Vec<Vec3>,
}

#[derive(Debug, Clone)]
pub struct SpherizeReport {
    pub deform: DeformReport,
    pub center: Vec3,
    pub radii: Vec3,
    pub weighted: usize,
}

#[derive(Clone, Copy)]
struct HeapItem {
    dist: f64,
    vert: i32,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.dist == other.dist && self.vert == other.vert
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        // Min-heap: smaller distance first, tie-break by smaller vertex id
        other
            .dist
            .total_cmp(&self.dist)
            .then_with(|| other.vert.cmp(&self.vert))
    }
}

fn falloff_euclidean(mesh: &EditMesh, seeds: &[i32], radius: f64) -> BTreeMap<i32, f64> {
    let cell = |x: f64| (x / radius).floor() as i64;
    let mut grid: HashMap<(i64, i64, i64), Vec<i32>> = HashMap::new();
    for &s in seeds {
        if !mesh.is_vertex_alive(s) {
            continue;
        }
        let p = mesh.position(s);
        grid.entry((cell(p[0]), cell(p[1]), cell(p[2])))
            .or_default()
            .push(s);
    }
    let mut out = BTreeMap::new();
    for v in mesh.vertices() {
        let p = mesh.position(v);
        let (ci, cj, ck) = (cell(p[0]), cell(p[1]), cell(p[2]));
        let mut best = f64::INFINITY;
        for di in -1..=1 {
            for dj in -1..=1 {
                for dk in -1..=1 {
                    if let Some(list) = grid.get(&(ci + di, cj + dj, ck + dk)) {
                        for &s in list {
                            let d = length(sub(p, mesh.position(s)));
                            if d < best {
                                best = d;
                            }
                        }
                    }
                }
            }
        }
        if best < radius {
            out.insert(v, best);
        }
    }
    out
}

fn falloff_connected(mesh: &EditMesh, seeds: &[i32], radius: f64) -> BTreeMap<i32, f64> {
    let mut adj: HashMap<i32, Vec<i32>> = HashMap::new();
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        adj.entry(a).or_default().push(b);
        adj.entry(b).or_default().push(a);
    }
    let mut distance: BTreeMap<i32, f64> = BTreeMap::new();
    let mut heap = BinaryHeap::new();
    for &s in seeds {
        if !mesh.is_vertex_alive(s) {
            continue;
        }
        distance.insert(s, 0.0);
        heap.push(HeapItem { dist: 0.0, vert: s });
    }
    let mut done = HashSet::new();
    while let Some(HeapItem { dist, vert }) = heap.pop() {
        if !done.insert(vert) {
            continue;
        }
        let p = mesh.position(vert);
        if let Some(nbrs) = adj.get(&vert) {
            for &w in nbrs {
                let next = dist + length(sub(p, mesh.position(w)));
                if next >= radius {
                    continue;
                }
                if distance.get(&w).is_none_or(|&prev| next < prev) {
                    distance.insert(w, next);
                    heap.push(HeapItem { dist: next, vert: w });
                }
            }
        }
    }
    distance
}

pub fn compute_falloff_weights(
    mesh: &EditMesh,
    seeds: &[i32],
    falloff: Option<FalloffSpec>,
) -> BTreeMap<i32, f64> {
    let mut weights = BTreeMap::new();
    let Some(spec) = falloff else {
        for &s in seeds {
            if mesh.is_vertex_alive(s) {
                weights.insert(s, 1.0);
            }
        }
        return weights;
    };
    let distances = match spec.distance {
        FalloffDistance::Euclidean => falloff_euclidean(mesh, seeds, spec.radius),
        FalloffDistance::Connected => falloff_connected(mesh, seeds, spec.radius),
    };
    for (v, d) in distances {
        let w = if d == 0.0 {
            1.0
        } else {
            spec.curve.eval(1.0 - d / spec.radius)
        };
        if w > 0.0 {
            weights.insert(v, w);
        }
    }
    for &s in seeds {
        if mesh.is_vertex_alive(s) {
            weights.insert(s, 1.0);
        }
    }
    weights
}

pub(crate) fn face_folded(mesh: &EditMesh, f: i32) -> bool {
    let verts = mesh.face_vertices(f);
    let points: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
    let n = newell(&points);
    if length(n) == 0.0 {
        return true;
    }
    let Some(tris) = triangulate_loop(&points) else {
        return true;
    };
    for tri in tris.chunks_exact(3) {
        let a = points[tri[0]];
        let b = points[tri[1]];
        let c = points[tri[2]];
        if dot(cross(sub(b, a), sub(c, a)), n) <= 0.0 {
            return true;
        }
    }
    false
}

fn is_mesh_closed(mesh: &EditMesh) -> bool {
    let faces = mesh.faces();
    !faces.is_empty()
        && faces.iter().all(|&f| {
            mesh.face_halves(f)
                .into_iter()
                .all(|h| mesh.h_face[(h ^ 1) as usize] != NONE)
        })
}

fn mesh_volume(mesh: &EditMesh) -> f64 {
    let faces = mesh.faces();
    if faces.is_empty() {
        return 0.0;
    }
    faces_volume_about(mesh, faces.into_iter(), [0.0, 0.0, 0.0])
}

pub fn apply_vertex_positions(
    mesh: &mut EditMesh,
    proposed: &[(i32, Vec3)],
    tolerance: f64,
) -> Result<DeformReport, KernelError> {
    apply_vertex_positions_oriented(mesh, proposed, tolerance, |_f, n| n)
}

pub fn apply_vertex_positions_oriented(
    mesh: &mut EditMesh,
    proposed: &[(i32, Vec3)],
    tolerance: f64,
    orient: impl Fn(i32, Vec3) -> Vec3,
) -> Result<DeformReport, KernelError> {
    let mut moved: HashMap<i32, Vec3> = HashMap::new();
    let mut max_displacement = 0.0f64;
    let mut max_vertex = -1i32;

    for &(v, q) in proposed {
        if !q.iter().all(|c| c.is_finite()) {
            return Err(KernelError::degenerate(
                "position",
                "deformation yields finite positions",
            ));
        }
        let p = mesh.position(v);
        let d = length(sub(q, p));
        if d > 0.0 {
            moved.insert(v, q);
        }
        if d > max_displacement {
            max_displacement = d;
            max_vertex = v;
        }
    }

    if max_displacement <= tolerance {
        return Err(KernelError::no_effect(
            "deform",
            format!("maxDisplacement:{max_displacement}"),
        ));
    }

    let mut touched = Vec::new();
    for f in mesh.faces() {
        if mesh.face_vertices(f).iter().any(|v| moved.contains_key(v)) {
            touched.push(f);
        }
    }
    let mut before_normals: HashMap<i32, Vec3> = HashMap::with_capacity(touched.len());
    let mut folded_before: HashSet<i32> = HashSet::new();
    for &f in &touched {
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        before_normals.insert(f, newell(&pts));
        if face_folded(mesh, f) {
            folded_before.insert(f);
        }
    }
    let closed = is_mesh_closed(mesh);
    let volume_before = if closed { mesh_volume(mesh) } else { 0.0 };

    for (&v, &q) in &moved {
        mesh.set_position(v, q[0], q[1], q[2]);
    }

    let mut inverted = Vec::new();
    let mut collapsed = Vec::new();
    let mut folded = Vec::new();
    let area_eps = tolerance * tolerance;
    for &f in &touched {
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let n1 = newell(&pts);
        if length(n1) * 0.5 <= area_eps {
            collapsed.push(f);
        } else if dot(orient(f, before_normals[&f]), n1) <= 0.0 {
            inverted.push(f);
        } else if !folded_before.contains(&f) && face_folded(mesh, f) {
            folded.push(f);
        }
    }

    let volume_after = if closed { mesh_volume(mesh) } else { 0.0 };
    let max_at = if max_vertex >= 0 {
        mesh.position(max_vertex)
    } else {
        [0.0, 0.0, 0.0]
    };

    let mut flagged = Vec::new();
    flagged.extend_from_slice(&inverted);
    flagged.extend_from_slice(&collapsed);
    flagged.extend_from_slice(&folded);
    flagged.truncate(MAX_REPORTED);
    let flagged_at = flagged.iter().map(|&f| face_centroid(mesh, f)).collect();
    inverted.truncate(MAX_REPORTED);
    collapsed.truncate(MAX_REPORTED);
    folded.truncate(MAX_REPORTED);

    Ok(DeformReport {
        moved_vertices: moved.len(),
        touched_faces: touched.len(),
        max_displacement,
        max_at,
        closed,
        volume_before,
        volume_after,
        inverted,
        collapsed,
        folded,
        flagged_at,
    })
}

fn jacobian_sign(map: &impl Fn(Vec3) -> Vec3, p: Vec3, h: f64) -> f64 {
    let mut cols = [[0.0f64; 3]; 3];
    for k in 0..3 {
        let mut a = p;
        let mut b = p;
        a[k] += h;
        b[k] -= h;
        cols[k] = sub(map(a), map(b));
    }
    let det = dot(cols[0], cross(cols[1], cols[2]));
    if det > 0.0 {
        1.0
    } else if det < 0.0 {
        -1.0
    } else {
        0.0
    }
}

/// Apply a continuous field deformation `map` to `verts` with central-difference Jacobian
/// orientation checks and full `DeformReport`.
pub fn apply_field_positions(
    mesh: &mut EditMesh,
    verts: &[i32],
    tolerance: f64,
    map: impl Fn(Vec3) -> Vec3,
) -> Result<DeformReport, KernelError> {
    let mut moved: HashMap<i32, Vec3> = HashMap::new();
    let mut max_displacement = 0.0f64;
    let mut max_vertex = -1i32;
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];

    for &v in verts {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let p = mesh.position(v);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
        let q = map(p);
        if !q.iter().all(|c| c.is_finite()) {
            return Err(KernelError::degenerate(
                "position",
                "deformation yields finite positions",
            ));
        }
        let d = length(sub(q, p));
        if d > 0.0 {
            moved.insert(v, q);
        }
        if d > max_displacement {
            max_displacement = d;
            max_vertex = v;
        }
    }

    if max_displacement <= tolerance {
        return Err(KernelError::no_effect(
            "deform",
            format!("maxDisplacement:{max_displacement}"),
        ));
    }

    let mut touched = Vec::new();
    for f in mesh.faces() {
        if mesh.face_vertices(f).iter().any(|v| moved.contains_key(v)) {
            touched.push(f);
        }
    }

    let h = tolerance.max(length(sub(hi, lo)) * 1e-5);
    let mut reversed: HashSet<i32> = HashSet::new();
    for &v in moved.keys() {
        if jacobian_sign(&map, mesh.position(v), h) <= 0.0 {
            reversed.insert(v);
        }
    }

    let mut folded_before: HashSet<i32> = HashSet::new();
    for &f in &touched {
        if face_folded(mesh, f) {
            folded_before.insert(f);
        }
    }
    let closed = is_mesh_closed(mesh);
    let volume_before = if closed { mesh_volume(mesh) } else { 0.0 };

    for (&v, &q) in &moved {
        mesh.set_position(v, q[0], q[1], q[2]);
    }

    let mut inverted = Vec::new();
    let mut collapsed = Vec::new();
    let mut folded = Vec::new();
    let area_eps = tolerance * tolerance;
    for &f in &touched {
        let fv = mesh.face_vertices(f);
        let pts: Vec<Vec3> = fv.iter().map(|&v| mesh.position(v)).collect();
        let n1 = newell(&pts);
        if length(n1) * 0.5 <= area_eps {
            collapsed.push(f);
        } else if fv.iter().any(|v| reversed.contains(v)) {
            inverted.push(f);
        } else if !folded_before.contains(&f) && face_folded(mesh, f) {
            folded.push(f);
        }
    }

    let mut flagged = Vec::new();
    flagged.extend_from_slice(&inverted);
    flagged.extend_from_slice(&collapsed);
    flagged.extend_from_slice(&folded);
    flagged.truncate(MAX_REPORTED);
    let flagged_at = flagged.iter().map(|&f| face_centroid(mesh, f)).collect();
    inverted.truncate(MAX_REPORTED);
    collapsed.truncate(MAX_REPORTED);
    folded.truncate(MAX_REPORTED);

    let volume_after = if closed { mesh_volume(mesh) } else { 0.0 };
    let max_at = if max_vertex >= 0 {
        mesh.position(max_vertex)
    } else {
        [0.0, 0.0, 0.0]
    };
    Ok(DeformReport {
        moved_vertices: moved.len(),
        touched_faces: touched.len(),
        max_displacement,
        max_at,
        closed,
        volume_before,
        volume_after,
        inverted,
        collapsed,
        folded,
        flagged_at,
    })
}

/// Apply a plain (non-soft) rigid/scale transform directly to a list of vertices.
pub fn transform_vertices_plain(
    mesh: &mut EditMesh,
    verts: &[i32],
    transform: WeightedTransform,
) -> Result<usize, KernelError> {
    let mut updates = Vec::with_capacity(verts.len());
    for &v in verts {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let q = transform.eval(mesh.position(v), 1.0);
        if !q.iter().all(|c| c.is_finite()) {
            return Err(KernelError::invalid_value(
                "transform",
                "the transform yields finite positions",
            ));
        }
        updates.push((v, q));
    }
    for (v, q) in &updates {
        mesh.set_position(*v, q[0], q[1], q[2]);
    }
    Ok(updates.len())
}

#[inline]
fn mirror_x(p: Vec3) -> Vec3 {
    [-p[0], p[1], p[2]]
}

fn mirror_seeds(mesh: &EditMesh, seeds: &[i32], tolerance: f64) -> (Vec<i32>, Vec<i32>) {
    let cell = |x: f64| (x / tolerance).floor() as i64;
    let mut buckets: HashMap<(i64, i64, i64), Vec<i32>> = HashMap::new();
    for v in mesh.vertices() {
        let p = mesh.position(v);
        buckets
            .entry((cell(p[0]), cell(p[1]), cell(p[2])))
            .or_default()
            .push(v);
    }
    let mut mirrored = Vec::new();
    let mut unmatched = Vec::new();
    for &s in seeds {
        let m = mirror_x(mesh.position(s));
        let (ci, cj, ck) = (cell(m[0]), cell(m[1]), cell(m[2]));
        let mut best = -1i32;
        let mut best_dist = tolerance;
        for di in -1..=1 {
            for dj in -1..=1 {
                for dk in -1..=1 {
                    if let Some(list) = buckets.get(&(ci + di, cj + dj, ck + dk)) {
                        for &v in list {
                            let q = mesh.position(v);
                            let d = (q[0] - m[0])
                                .abs()
                                .max((q[1] - m[1]).abs())
                                .max((q[2] - m[2]).abs());
                            if d < best_dist || (d == best_dist && best >= 0 && v < best) {
                                best = v;
                                best_dist = d;
                            }
                        }
                    }
                }
            }
        }
        if best < 0 {
            unmatched.push(s);
        } else {
            mirrored.push(best);
        }
    }
    (mirrored, unmatched)
}

pub fn soft_transform_vertices(
    mesh: &mut EditMesh,
    seeds: &[i32],
    transform: WeightedTransform,
    falloff: Option<FalloffSpec>,
    symmetry_x: bool,
    tolerance: f64,
) -> Result<SoftTransformReport, KernelError> {
    if !symmetry_x {
        let weights = compute_falloff_weights(mesh, seeds, falloff);
        let proposed: Vec<(i32, Vec3)> = weights
            .iter()
            .map(|(&v, &w)| (v, transform.eval(mesh.position(v), w)))
            .collect();
        let weighted = weights.len().saturating_sub(seeds.len());
        let deform = apply_vertex_positions(mesh, &proposed, tolerance)?;
        return Ok(SoftTransformReport {
            deform,
            weighted,
            symmetry_x: false,
            mirrored: 0,
            unmatched_count: 0,
            unmatched_verts: Vec::new(),
            unmatched_at: Vec::new(),
        });
    }

    let plane = tolerance.max(1e-9);
    let (mirrored, unmatched) = mirror_seeds(mesh, seeds, plane);
    let unmatched_count = unmatched.len();
    let unmatched_verts: Vec<i32> = unmatched.iter().copied().take(MAX_REPORTED).collect();
    let unmatched_at: Vec<Vec3> = unmatched_verts
        .iter()
        .map(|&v| mesh.position(v))
        .collect();

    let mut all_set = HashSet::with_capacity(seeds.len() + mirrored.len());
    let mut all = Vec::with_capacity(seeds.len() + mirrored.len());
    for &v in seeds.iter().chain(mirrored.iter()) {
        if all_set.insert(v) {
            all.push(v);
        }
    }
    let positive: Vec<i32> = all
        .iter()
        .copied()
        .filter(|&v| mesh.position(v)[0] >= -plane)
        .collect();
    let negative: Vec<i32> = all
        .iter()
        .copied()
        .filter(|&v| mesh.position(v)[0] <= plane)
        .collect();
    let centroid = if seeds.is_empty() {
        0.0
    } else {
        seeds.iter().map(|&v| mesh.position(v)[0]).sum::<f64>() / (seeds.len() as f64)
    };
    let direct_on_pos = centroid >= 0.0;
    let apply_side = |direct: bool, p: Vec3, w: f64| -> Vec3 {
        if direct {
            transform.eval(p, w)
        } else {
            mirror_x(transform.eval(mirror_x(p), w))
        }
    };
    let w_pos = compute_falloff_weights(mesh, &positive, falloff);
    let w_neg = compute_falloff_weights(mesh, &negative, falloff);
    let mut moving: Vec<i32> = w_pos.keys().chain(w_neg.keys()).copied().collect();
    moving.sort_unstable();
    moving.dedup();
    let weighted = moving.len().saturating_sub(all.len());
    let proposed: Vec<(i32, Vec3)> = moving
        .iter()
        .map(|&v| {
            let p = mesh.position(v);
            let q = if p[0] > plane {
                apply_side(direct_on_pos, p, w_pos.get(&v).copied().unwrap_or(0.0))
            } else if p[0] < -plane {
                apply_side(!direct_on_pos, p, w_neg.get(&v).copied().unwrap_or(0.0))
            } else {
                let w = w_pos
                    .get(&v)
                    .copied()
                    .unwrap_or(0.0)
                    .max(w_neg.get(&v).copied().unwrap_or(0.0));
                let a = apply_side(direct_on_pos, p, w);
                let b = apply_side(!direct_on_pos, p, w);
                [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5]
            };
            (v, q)
        })
        .collect();
    let deform = apply_vertex_positions(mesh, &proposed, tolerance)?;
    Ok(SoftTransformReport {
        deform,
        weighted,
        symmetry_x: true,
        mirrored: mirrored.len(),
        unmatched_count,
        unmatched_verts,
        unmatched_at,
    })
}

pub fn spherize_vertices_full(
    mesh: &mut EditMesh,
    seeds: &[i32],
    factor: f64,
    center_opt: Option<Vec3>,
    radii_opt: Option<Vec3>,
    falloff: Option<FalloffSpec>,
    tolerance: f64,
) -> Result<SpherizeReport, KernelError> {
    if !factor.is_finite() {
        return Err(KernelError::invalid_value(
            "factor",
            "factor is a finite number",
        ));
    }
    if seeds.is_empty() {
        return Err(KernelError::no_effect("spherize", "no vertices selected"));
    }
    let mut mn = [f64::INFINITY; 3];
    let mut mx = [f64::NEG_INFINITY; 3];
    for &v in seeds {
        let p = mesh.position(v);
        for k in 0..3 {
            mn[k] = mn[k].min(p[k]);
            mx[k] = mx[k].max(p[k]);
        }
    }
    let center = center_opt.unwrap_or([
        (mn[0] + mx[0]) * 0.5,
        (mn[1] + mx[1]) * 0.5,
        (mn[2] + mx[2]) * 0.5,
    ]);
    let radii = radii_opt.unwrap_or_else(|| {
        let sum: f64 = seeds
            .iter()
            .map(|&v| length(sub(mesh.position(v), center)))
            .sum();
        let r = sum / (seeds.len() as f64);
        [r, r, r]
    });
    let [rx, ry, rz] = radii;
    if !(rx > 0.0 && ry > 0.0 && rz > 0.0 && rx.is_finite() && ry.is_finite() && rz.is_finite()) {
        return Err(KernelError::invalid_value(
            "radii",
            "radii are three lengths > 0",
        ));
    }
    let weights = compute_falloff_weights(mesh, seeds, falloff);
    let weighted = weights.len().saturating_sub(seeds.len());
    let proposed: Vec<(i32, Vec3)> = weights
        .iter()
        .map(|(&v, &weight)| {
            let p = mesh.position(v);
            let q = [
                (p[0] - center[0]) / rx,
                (p[1] - center[1]) / ry,
                (p[2] - center[2]) / rz,
            ];
            let l = length(q);
            let target = if l == 0.0 {
                p
            } else {
                [
                    center[0] + (q[0] / l) * rx,
                    center[1] + (q[1] / l) * ry,
                    center[2] + (q[2] / l) * rz,
                ]
            };
            let w = factor * weight;
            (
                v,
                [
                    p[0] + (target[0] - p[0]) * w,
                    p[1] + (target[1] - p[1]) * w,
                    p[2] + (target[2] - p[2]) * w,
                ],
            )
        })
        .collect();
    let deform = apply_vertex_positions(mesh, &proposed, tolerance)?;
    Ok(SpherizeReport {
        deform,
        center,
        radii,
        weighted,
    })
}
