//! Soft-selection falloff, rigid/proportional vertex transforms, ellipsoid spherize,
//! and shared deformation validation/reporting.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};

use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{
    cross, dot, face_centroid, faces_volume_about, length, newell, sub, Vec3,
};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{EditMesh, NONE};

pub const MAX_REPORTED: usize = 32;

/// Cooperative cancellation and pre-allocation budget shared across deform, refinement,
/// volumetric, cleanup, and procedural network operators.
pub struct OpBudget<'a> {
    pub face_budget: Option<usize>,
    pub work_budget: f64,
    pub cancel: Option<&'a dyn Fn() -> bool>,
}

impl Default for OpBudget<'_> {
    fn default() -> Self {
        Self::unbounded()
    }
}

impl OpBudget<'_> {
    pub const fn unbounded() -> Self {
        Self {
            face_budget: None,
            work_budget: f64::INFINITY,
            cancel: None,
        }
    }

    pub fn validate(&self, site: &str) -> Result<(), KernelError> {
        if self.work_budget.is_nan() || self.work_budget <= 0.0 {
            return Err(KernelError::invalid_value(
                site,
                "work_budget must be > 0 (finite or Infinity)",
            ));
        }
        Ok(())
    }

    #[inline]
    pub fn check_cancel(&self, site: &str) -> Result<(), KernelError> {
        if self.cancel.is_some_and(|f| f()) {
            return Err(KernelError::new(
                KernelErrorCode::Cancelled,
                site,
                "operation cancelled",
            ));
        }
        Ok(())
    }

    #[inline]
    pub fn check_faces(&self, site: &str, count: usize) -> Result<(), KernelError> {
        if let Some(limit) = self.face_budget {
            if count > limit {
                return Err(KernelError::work_budget(
                    site,
                    format!("faces:{count}:budget:{limit}"),
                ));
            }
        }
        Ok(())
    }

    #[inline]
    pub fn spend_work(
        &self,
        spent: &mut f64,
        site: &str,
        units: usize,
    ) -> Result<(), KernelError> {
        self.check_cancel(site)?;
        *spent += units as f64;
        if *spent > self.work_budget {
            return Err(KernelError::work_budget(
                site,
                format!("work:{}:budget:{}", *spent as u64, self.work_budget),
            ));
        }
        Ok(())
    }
}

/// Run a mutating mesh operator on a clone so the original operand stays untouched for
/// branching or after any error.
pub fn run_non_destructive<R>(
    mesh: &EditMesh,
    op: impl FnOnce(&mut EditMesh) -> Result<R, KernelError>,
) -> Result<(EditMesh, R), KernelError> {
    let mut copy = mesh.clone();
    let report = op(&mut copy)?;
    Ok((copy, report))
}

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
pub struct DecomposedAffine {
    pub matrix: [f64; 12],
    pub det: f64,
    pub explicit_pivot: bool,
    pub pivot: Vec3,
    pub delta_t: Vec3,
    pub rot_axis: Vec3,
    pub rot_rad: f64,
    pub stretch: [f64; 9],
}

fn mat3_det(m: &[f64; 9]) -> f64 {
    m[0] * (m[4] * m[8] - m[5] * m[7])
        - m[1] * (m[3] * m[8] - m[5] * m[6])
        + m[2] * (m[3] * m[7] - m[4] * m[6])
}

fn mat3_inv_transpose(m: &[f64; 9], det: f64) -> [f64; 9] {
    let inv = 1.0 / det;
    [
        (m[4] * m[8] - m[5] * m[7]) * inv,
        (m[5] * m[6] - m[3] * m[8]) * inv,
        (m[3] * m[7] - m[4] * m[6]) * inv,
        (m[2] * m[7] - m[1] * m[8]) * inv,
        (m[0] * m[8] - m[2] * m[6]) * inv,
        (m[1] * m[6] - m[0] * m[7]) * inv,
        (m[1] * m[5] - m[2] * m[4]) * inv,
        (m[2] * m[3] - m[0] * m[5]) * inv,
        (m[0] * m[4] - m[1] * m[3]) * inv,
    ]
}

fn mat3_mul_vec(m: &[f64; 9], v: Vec3) -> Vec3 {
    [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ]
}

fn polar_decompose_pos(m: &[f64; 9]) -> ([f64; 9], [f64; 9]) {
    let frob = m.iter().map(|&x| x * x).sum::<f64>().sqrt().max(1e-15);
    let scale = (3.0f64).sqrt() / frob;
    let mut r = [
        m[0] * scale, m[1] * scale, m[2] * scale,
        m[3] * scale, m[4] * scale, m[5] * scale,
        m[6] * scale, m[7] * scale, m[8] * scale,
    ];
    for _ in 0..16 {
        let d = mat3_det(&r);
        if d.abs() <= 1e-18 {
            break;
        }
        let it = mat3_inv_transpose(&r, d);
        let mut diff = 0.0f64;
        let mut next = [0.0f64; 9];
        for k in 0..9 {
            next[k] = 0.5 * (r[k] + it[k]);
            diff = diff.max((next[k] - r[k]).abs());
        }
        r = next;
        if diff <= 1e-14 {
            break;
        }
    }
    let mut s = [0.0f64; 9];
    for i in 0..3 {
        for j in 0..3 {
            s[i * 3 + j] = r[i] * m[j] + r[3 + i] * m[3 + j] + r[6 + i] * m[6 + j];
        }
    }
    (r, s)
}

fn rotation_axis_angle(r: &[f64; 9]) -> (Vec3, f64) {
    let trace = r[0] + r[4] + r[8];
    let cos_theta = ((trace - 1.0) * 0.5).clamp(-1.0, 1.0);
    let theta = crate::dmath::acos(cos_theta);
    if theta <= 1e-12 {
        return ([0.0, 0.0, 1.0], 0.0);
    }
    let raw = [r[7] - r[5], r[2] - r[6], r[3] - r[1]];
    let raw_len = (raw[0] * raw[0] + raw[1] * raw[1] + raw[2] * raw[2]).sqrt();
    if raw_len > 1e-7 {
        return ([raw[0] / raw_len, raw[1] / raw_len, raw[2] / raw_len], theta);
    }
    // Near pi: largest column of (R + I) spans the rotation axis.
    let cols = [
        [r[0] + 1.0, r[3], r[6]],
        [r[1], r[4] + 1.0, r[7]],
        [r[2], r[5], r[8] + 1.0],
    ];
    let mut best = cols[0];
    let mut best_n2 = best[0] * best[0] + best[1] * best[1] + best[2] * best[2];
    for c in &cols[1..] {
        let n2 = c[0] * c[0] + c[1] * c[1] + c[2] * c[2];
        if n2 > best_n2 {
            best = *c;
            best_n2 = n2;
        }
    }
    let len = best_n2.sqrt().max(1e-15);
    ([best[0] / len, best[1] / len, best[2] / len], theta)
}

fn rotate_about_unit_axis(v: Vec3, axis: Vec3, rad: f64) -> Vec3 {
    if rad.abs() <= 1e-15 {
        return v;
    }
    let c = crate::dmath::cos(rad);
    let s = crate::dmath::sin(rad);
    let dot = axis[0] * v[0] + axis[1] * v[1] + axis[2] * v[2];
    let cross = [
        axis[1] * v[2] - axis[2] * v[1],
        axis[2] * v[0] - axis[0] * v[2],
        axis[0] * v[1] - axis[1] * v[0],
    ];
    let k = (1.0 - c) * dot;
    [
        v[0] * c + cross[0] * s + axis[0] * k,
        v[1] * c + cross[1] * s + axis[1] * k,
        v[2] * c + cross[2] * s + axis[2] * k,
    ]
}

/// Minimum-norm Moore-Penrose solution `c = (I - M)^+ t` via 3x3 Jacobi eigendecomposition.
fn solve_min_norm_fixed_point(m: &[f64; 9], t: Vec3) -> Vec3 {
    let a = [
        1.0 - m[0], -m[1], -m[2],
        -m[3], 1.0 - m[4], -m[5],
        -m[6], -m[7], 1.0 - m[8],
    ];
    let at_t = [
        a[0] * t[0] + a[3] * t[1] + a[6] * t[2],
        a[1] * t[0] + a[4] * t[1] + a[7] * t[2],
        a[2] * t[0] + a[5] * t[1] + a[8] * t[2],
    ];
    let mut h = [[0.0f64; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            h[i][j] = a[i] * a[j] + a[3 + i] * a[3 + j] + a[6 + i] * a[6 + j];
        }
    }
    let mut v = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for _ in 0..24 {
        let mut p = 0usize;
        let mut q = 1usize;
        let mut max_off = h[0][1].abs();
        for &(i, j) in &[(0, 2), (1, 2)] {
            if h[i][j].abs() > max_off {
                max_off = h[i][j].abs();
                p = i;
                q = j;
            }
        }
        if max_off <= 1e-16 {
            break;
        }
        let tau = (h[q][q] - h[p][p]) / (2.0 * h[p][q]);
        let t_rot = if tau >= 0.0 {
            1.0 / (tau + (1.0 + tau * tau).sqrt())
        } else {
            -1.0 / (-tau + (1.0 + tau * tau).sqrt())
        };
        let c = 1.0 / (1.0 + t_rot * t_rot).sqrt();
        let s = t_rot * c;
        let h_pp = h[p][p];
        let h_qq = h[q][q];
        let h_pq = h[p][q];
        h[p][p] = c * c * h_pp - 2.0 * s * c * h_pq + s * s * h_qq;
        h[q][q] = s * s * h_pp + 2.0 * s * c * h_pq + c * c * h_qq;
        h[p][q] = 0.0;
        h[q][p] = 0.0;
        for r in 0..3 {
            if r != p && r != q {
                let h_rp = h[r][p];
                let h_rq = h[r][q];
                h[r][p] = c * h_rp - s * h_rq;
                h[p][r] = h[r][p];
                h[r][q] = s * h_rp + c * h_rq;
                h[q][r] = h[r][q];
            }
            let v_rp = v[r][p];
            let v_rq = v[r][q];
            v[r][p] = c * v_rp - s * v_rq;
            v[r][q] = s * v_rp + c * v_rq;
        }
    }
    let eigs = [h[0][0], h[1][1], h[2][2]];
    let max_eig = eigs[0].max(eigs[1]).max(eigs[2]);
    if max_eig <= 1e-20 {
        return [0.0, 0.0, 0.0];
    }
    let cutoff = 1e-14 * max_eig;
    let mut c_out = [0.0f64; 3];
    for k in 0..3 {
        if eigs[k] > cutoff {
            let vk = [v[0][k], v[1][k], v[2][k]];
            let coeff = (vk[0] * at_t[0] + vk[1] * at_t[1] + vk[2] * at_t[2]) / eigs[k];
            c_out[0] += coeff * vk[0];
            c_out[1] += coeff * vk[1];
            c_out[2] += coeff * vk[2];
        }
    }
    c_out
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
    Matrix(DecomposedAffine),
}

impl WeightedTransform {
    pub fn from_matrix(
        matrix: [f64; 12],
        explicit_pivot: Option<Vec3>,
    ) -> Result<Self, KernelError> {
        if !matrix.iter().all(|c| c.is_finite()) {
            return Err(KernelError::invalid_value(
                "matrix",
                "all 12 affine matrix entries must be finite numbers",
            ));
        }
        if let Some(p) = explicit_pivot {
            if !p.iter().all(|c| c.is_finite()) {
                return Err(KernelError::invalid_value(
                    "pivot",
                    "pivot coordinates must be finite numbers",
                ));
            }
        }
        let m = [
            matrix[0], matrix[1], matrix[2],
            matrix[4], matrix[5], matrix[6],
            matrix[8], matrix[9], matrix[10],
        ];
        let t = [matrix[3], matrix[7], matrix[11]];
        let det = mat3_det(&m);
        if !det.is_finite() || det.abs() <= 1e-12 {
            return Err(KernelError::invalid_value(
                "matrix",
                "transform matrix must be non-singular (|det| > 1e-12)",
            ));
        }
        let has_explicit = explicit_pivot.is_some();
        let snap_zero = |v: f64, scale: f64| if v.abs() <= 4.0 * f64::EPSILON * (1.0 + scale.abs()) { 0.0 } else { v };
        if det > 0.0 {
            let (r, stretch) = polar_decompose_pos(&m);
            let (rot_axis, rot_rad) = rotation_axis_angle(&r);
            let pivot = explicit_pivot.unwrap_or_else(|| solve_min_norm_fixed_point(&m, t));
            let mc = mat3_mul_vec(&m, pivot);
            let delta_t = [
                snap_zero(mc[0] + t[0] - pivot[0], pivot[0]),
                snap_zero(mc[1] + t[1] - pivot[1], pivot[1]),
                snap_zero(mc[2] + t[2] - pivot[2], pivot[2]),
            ];
            Ok(Self::Matrix(DecomposedAffine {
                matrix,
                det,
                explicit_pivot: has_explicit,
                pivot,
                delta_t,
                rot_axis,
                rot_rad,
                stretch,
            }))
        } else {
            let pivot = explicit_pivot.unwrap_or([0.0, 0.0, 0.0]);
            let mc = mat3_mul_vec(&m, pivot);
            let delta_t = [
                snap_zero(mc[0] + t[0] - pivot[0], pivot[0]),
                snap_zero(mc[1] + t[1] - pivot[1], pivot[1]),
                snap_zero(mc[2] + t[2] - pivot[2], pivot[2]),
            ];
            Ok(Self::Matrix(DecomposedAffine {
                matrix,
                det,
                explicit_pivot: has_explicit,
                pivot,
                delta_t,
                rot_axis: [0.0, 0.0, 1.0],
                rot_rad: 0.0,
                stretch: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            }))
        }
    }

    pub fn determinant(&self) -> f64 {
        match *self {
            Self::Translate { .. } | Self::Rotate { .. } => 1.0,
            Self::Scale { factor, .. } => factor[0] * factor[1] * factor[2],
            Self::Matrix(ref d) => d.det,
        }
    }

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
            Self::Matrix(ref d) => {
                if w == 1.0 {
                    let m = &d.matrix;
                    if d.explicit_pivot {
                        let u = [p[0] - d.pivot[0], p[1] - d.pivot[1], p[2] - d.pivot[2]];
                        return [
                            (m[0] * u[0] + m[1] * u[1] + m[2] * u[2]) + (d.pivot[0] + d.delta_t[0]),
                            (m[4] * u[0] + m[5] * u[1] + m[6] * u[2]) + (d.pivot[1] + d.delta_t[1]),
                            (m[8] * u[0] + m[9] * u[1] + m[10] * u[2]) + (d.pivot[2] + d.delta_t[2]),
                        ];
                    }
                    return [
                        m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3],
                        m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7],
                        m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11],
                    ];
                }
                if w == 0.0 {
                    return p;
                }
                let u = [p[0] - d.pivot[0], p[1] - d.pivot[1], p[2] - d.pivot[2]];
                let su_full = mat3_mul_vec(&d.stretch, u);
                let su = [
                    u[0] + w * (su_full[0] - u[0]),
                    u[1] + w * (su_full[1] - u[1]),
                    u[2] + w * (su_full[2] - u[2]),
                ];
                let rsu = rotate_about_unit_axis(su, d.rot_axis, w * d.rot_rad);
                [
                    d.pivot[0] + w * d.delta_t[0] + rsu[0],
                    d.pivot[1] + w * d.delta_t[1] + rsu[1],
                    d.pivot[2] + w * d.delta_t[2] + rsu[2],
                ]
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct SpherizeOptions {
    pub factor: f64,
    pub center: Option<Vec3>,
    pub radii: Option<Vec3>,
    pub falloff: Option<FalloffSpec>,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct SoftTransformOptions {
    pub falloff: Option<FalloffSpec>,
    pub symmetry_x: bool,
    pub tolerance: f64,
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
    if !spec.radius.is_finite() || spec.radius <= 0.0 {
        for &s in seeds {
            if mesh.is_vertex_alive(s) {
                weights.insert(s, 1.0);
            }
        }
        return weights;
    }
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
    let flip_needed = transform.determinant() < 0.0 && !updates.is_empty();
    let faces_to_flip = if flip_needed {
        let selected_verts: HashSet<i32> = updates.iter().map(|&(v, _)| v).collect();
        let mut touched_faces = Vec::new();
        for f in mesh.faces() {
            let f_verts = mesh.face_vertices(f);
            let hits = f_verts.iter().filter(|v| selected_verts.contains(v)).count();
            if hits > 0 {
                if hits != f_verts.len() {
                    return Err(KernelError::precondition(
                        "selection",
                        "negative-determinant transform requires whole face components so orientation stays consistent",
                    ));
                }
                touched_faces.push(f);
            }
        }
        touched_faces
    } else {
        Vec::new()
    };

    for (v, q) in &updates {
        mesh.set_position(*v, q[0], q[1], q[2]);
    }
    if !faces_to_flip.is_empty() {
        crate::ops::wave2::flip_faces(mesh, &faces_to_flip)?;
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
    if transform.determinant() <= 0.0 {
        return Err(KernelError::invalid_value(
            "matrix",
            "negative-determinant reflection matrices cannot be blended with soft falloff",
        ));
    }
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
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if let Some(c) = center_opt {
        if !c.iter().all(|x| x.is_finite()) {
            return Err(KernelError::invalid_value(
                "center",
                "center is three finite numbers",
            ));
        }
    }
    if let Some(f) = falloff {
        if !f.radius.is_finite() || f.radius <= 0.0 {
            return Err(KernelError::invalid_value(
                "falloff.radius",
                "falloff.radius is a finite length > 0",
            ));
        }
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

pub fn spherize_copy(
    mesh: &EditMesh,
    seeds: &[i32],
    opts: &SpherizeOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, SpherizeReport), KernelError> {
    budget.validate("spherize")?;
    budget.check_cancel("spherize")?;
    budget.check_faces("spherize", mesh.face_count())?;
    run_non_destructive(mesh, |work| {
        let rep = spherize_vertices_full(
            work,
            seeds,
            opts.factor,
            opts.center,
            opts.radii,
            opts.falloff,
            opts.tolerance,
        )?;
        budget.check_cancel("spherize")?;
        Ok(rep)
    })
}

pub fn soft_transform_copy(
    mesh: &EditMesh,
    seeds: &[i32],
    transform: WeightedTransform,
    opts: &SoftTransformOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, SoftTransformReport), KernelError> {
    budget.validate("soft_transform")?;
    budget.check_cancel("soft_transform")?;
    budget.check_faces("soft_transform", mesh.face_count())?;
    if !opts.tolerance.is_finite() || opts.tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if let Some(f) = opts.falloff {
        if !f.radius.is_finite() || f.radius <= 0.0 {
            return Err(KernelError::invalid_value(
                "falloff.radius",
                "falloff.radius is a finite length > 0",
            ));
        }
    }
    run_non_destructive(mesh, |work| {
        let rep = soft_transform_vertices(
            work,
            seeds,
            transform,
            opts.falloff,
            opts.symmetry_x,
            opts.tolerance,
        )?;
        budget.check_cancel("soft_transform")?;
        Ok(rep)
    })
}
