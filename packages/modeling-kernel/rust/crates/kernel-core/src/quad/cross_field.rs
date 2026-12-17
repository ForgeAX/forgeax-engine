//! Feature-aligned smoothest 4-RoSy cross field (Knoeppel, Crane, Pinkall, Schroeder,
//! "Globally Optimal Direction Fields", ACM TOG 32(4):59, 2013), plus pure-`TriMesh`
//! no-singularity zone pinning from `constrained-field.ts`.

use std::collections::{HashSet, VecDeque};

use crate::dmath::atan2;
use crate::ops::bevel_full::BevelError;
use crate::solve::sparse_full::{
    multiply, solve_sparse_full, RectCsr, SolveMethod, SolveOutcome, SolveParams, TripletBuilder,
    WorkBudget,
};

use super::field::{CrossField, FieldSite, Singularity};
use super::trimesh::{
    angle_defects, cross3, dot3, face_areas, face_normals, feature_edges, fmt_f64_json, head_of,
    js_round, prev_halfedge, quad_err, sub3, tri_topology, unit3, vec, FeatureOptions, TriMesh,
    TriTopology, Vec3,
};

/// Default work budget matching `DEFAULT_WORK_BUDGET` in `compute/job.ts`.
const DEFAULT_WORK_BUDGET: f64 = 200_000_000.0;
/// Index rounding tolerance in quarter turns; larger means the solve or topology is wrong.
const INDEX_TOLERANCE: f64 = 1e-6;
/// Two feature directions agree in a triangle when their 4th powers differ by at most this.
const AGREE: f64 = 1e-9;

type Complex = [f64; 2];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SolveKind {
    Eigen,
    Dirichlet,
    Aligned,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ComponentSolveReport {
    pub kind: SolveKind,
    pub triangles: usize,
    pub iterations: usize,
    pub residual: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FeatureAngleError {
    pub max: f64,
    pub samples: usize,
}

/// Optional pure-`TriMesh` no-singularity zone pinning around hard-constraint loops
/// (matching `constrainedFaceField` in `constrained-field.ts` with zero callbacks).
#[derive(Debug, Clone)]
pub struct ZonePinOptions {
    /// Hard-loop edges as input-mesh vertex-id pairs.
    pub hard_loop_edges: Vec<[u32; 2]>,
    /// Half-width of the no-singularity zone in median hard-loop segment lengths (`0.0` disables the zone).
    pub zone_width: f64,
    /// Largest mod-90 disagreement in degrees between neighboring zone pins, in `(0, 45]`.
    pub max_pin_jump_degrees: f64,
    /// Optional source face id per input triangle, propagated across 1-to-3 splits for diagnostics.
    pub input_face_of: Option<Vec<u32>>,
}

impl ZonePinOptions {
    pub fn new(hard_loop_edges: Vec<[u32; 2]>) -> Self {
        Self {
            hard_loop_edges,
            zone_width: 2.0,
            max_pin_jump_degrees: 40.0,
            input_face_of: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ZonePinReport {
    /// `1` for every triangle in the no-singularity zone (including loop-edge triangles).
    pub zone: Vec<u8>,
    /// `1` for every free triangle pinned by the zone flood (excluding loop-edge triangles).
    pub added: Vec<u8>,
    /// Zone half-width in mesh units: `zone_width * median(hard_loop_edge_lengths)`.
    pub zone_distance: f64,
    pub zone_triangles: usize,
    /// Largest mod-90 disagreement between neighboring pinned zone triangles, in degrees.
    pub max_pin_jump_degrees: f64,
    pub singularities_in_zone: usize,
}

#[derive(Debug, Clone)]
pub struct CrossFieldOptions {
    /// Dihedral angle in degrees above which an edge is a feature (default `30.0`).
    pub sharp_degrees: Option<f64>,
    /// Extra feature edges as input-mesh vertex-id pairs.
    pub edges: Vec<[u32; 2]>,
    /// Hold feature triangles at their edge direction (default `true`).
    pub constrain: bool,
    /// Inverse power iterations for unconstrained components (default `300`).
    pub max_eigen_iterations: usize,
    /// Curvature alignment weight `w > 0` (Knoeppel et al. sections 5 & 6.1.2).
    pub curvature_alignment: Option<f64>,
    /// Explicit extra Dirichlet pins `(refined_triangle_id, 3D direction)`.
    pub pin_triangles: Vec<(u32, Vec3)>,
    /// Optional no-singularity zone pinning around hard-constraint loops.
    pub zone_pin: Option<ZonePinOptions>,
}

impl Default for CrossFieldOptions {
    fn default() -> Self {
        Self {
            sharp_degrees: None,
            edges: Vec::new(),
            constrain: true,
            max_eigen_iterations: 300,
            curvature_alignment: None,
            pin_triangles: Vec::new(),
            zone_pin: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CrossFieldReport {
    /// Triangles split 1-to-3 at their centroid because two feature edges disagree mod 90 deg.
    pub split_triangles: usize,
    /// Original input triangle id for each refined triangle in `field.mesh`.
    pub split_map: Vec<u32>,
    pub feature_edges: usize,
    pub constrained_triangles: usize,
    pub components: usize,
    pub solves: Vec<ComponentSolveReport>,
    /// `E(u)` for the normalized field.
    pub energy: f64,
    pub chi: Option<i64>,
    pub index_sum: Option<i64>,
    /// Largest `|index - nearest integer|` before rounding (quarter turns).
    pub index_rounding: f64,
    /// Angle between the field and each feature edge, over the triangles beside that edge (radians).
    pub feature_angle_error: FeatureAngleError,
    /// Present when `CrossFieldOptions::zone_pin` was enabled.
    pub zone_pin: Option<ZonePinReport>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CrossFieldResult {
    pub field: CrossField,
    pub report: CrossFieldReport,
}

#[inline]
fn cmul(a: Complex, b: Complex) -> Complex {
    [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]]
}

#[inline]
fn conj(a: Complex) -> Complex {
    [a[0], -a[1]]
}

#[inline]
fn pow4(a: Complex) -> Complex {
    let s = cmul(a, a);
    cmul(s, s)
}

/// Principal square root of a unit complex number, without cancellation near -1 or +1.
#[inline]
fn sqrt_unit(z: Complex) -> Complex {
    if z[0] >= 0.0 {
        let c = ((1.0 + z[0]) / 2.0).sqrt();
        [c, z[1] / (2.0 * c)]
    } else {
        let s = ((1.0 - z[0]) / 2.0).sqrt();
        [z[1].abs() / (2.0 * s), if z[1] < 0.0 { -s } else { s }]
    }
}

struct Frames {
    normal: Vec<f64>,
    e1: Vec<f64>,
    e2: Vec<f64>,
}

fn frames_of(mesh: &TriMesh) -> Frames {
    let normal = face_normals(mesh);
    let faces = mesh.triangles.len() / 3;
    let mut e1 = vec![0.0; 3 * faces];
    let mut e2 = vec![0.0; 3 * faces];
    for t in 0..faces {
        let a = vec(&mesh.positions, mesh.triangles[3 * t] as usize);
        let b = vec(&mesh.positions, mesh.triangles[3 * t + 1] as usize);
        let x = unit3(sub3(b, a));
        let y = cross3(vec(&normal, t), x);
        e1[3 * t..3 * t + 3].copy_from_slice(&x);
        e2[3 * t..3 * t + 3].copy_from_slice(&y);
    }
    Frames { normal, e1, e2 }
}

#[inline]
fn in_frame(frames: &Frames, t: usize, v: Vec3) -> Complex {
    [dot3(v, vec(&frames.e1, t)), dot3(v, vec(&frames.e2, t))]
}

#[inline]
fn edge_unit(mesh: &TriMesh, h: usize) -> Vec3 {
    unit3(sub3(
        vec(&mesh.positions, head_of(mesh, h)),
        vec(&mesh.positions, mesh.triangles[h] as usize),
    ))
}

struct SplitResult {
    mesh: TriMesh,
    split: usize,
    features: Vec<[u32; 2]>,
    split_map: Vec<u32>,
}

/// Split every triangle whose feature edges disagree mod 90 deg; preserves the input when none does.
fn split_conflicts(mesh: &TriMesh, marks: &[u8]) -> SplitResult {
    let faces = mesh.triangles.len() / 3;
    let mut features: Vec<[u32; 2]> = Vec::new();
    let mut conflicted = vec![0u8; faces];
    let mut split = 0usize;
    for t in 0..faces {
        let mut first: Option<Vec3> = None;
        for k in 0..3 {
            let h = 3 * t + k;
            if marks[h] != 1 {
                continue;
            }
            features.push([mesh.triangles[h], head_of(mesh, h) as u32]);
            let e = edge_unit(mesh, h);
            let Some(f0) = first else {
                first = Some(e);
                continue;
            };
            let n = cross3(f0, e);
            let w = pow4([dot3(f0, e), dot3(n, n).sqrt()]);
            if (w[0] - 1.0).abs() + w[1].abs() > AGREE {
                conflicted[t] = 1;
            }
        }
        if conflicted[t] == 1 {
            split += 1;
        }
    }
    if split == 0 {
        return SplitResult {
            mesh: mesh.clone(),
            split: 0,
            features,
            split_map: (0..faces as u32).collect(),
        };
    }
    let mut positions = mesh.positions.clone();
    positions.reserve(3 * split);
    let mut triangles = Vec::with_capacity(3 * (faces + 2 * split));
    let mut split_map = Vec::with_capacity(faces + 2 * split);
    for t in 0..faces {
        let a = mesh.triangles[3 * t];
        let b = mesh.triangles[3 * t + 1];
        let c = mesh.triangles[3 * t + 2];
        if conflicted[t] != 1 {
            triangles.extend_from_slice(&[a, b, c]);
            split_map.push(t as u32);
            continue;
        }
        let m = (positions.len() / 3) as u32;
        let au = a as usize;
        let bu = b as usize;
        let cu = c as usize;
        for k in 0..3 {
            positions.push((positions[3 * au + k] + positions[3 * bu + k] + positions[3 * cu + k]) / 3.0);
        }
        triangles.extend_from_slice(&[a, b, m, b, c, m, c, a, m]);
        split_map.push(t as u32);
        split_map.push(t as u32);
        split_map.push(t as u32);
    }
    SplitResult {
        mesh: TriMesh {
            positions,
            triangles,
        },
        split,
        features,
        split_map,
    }
}

struct Connection {
    /// 4th power of the Levi-Civita transport from `face(h)` to `face(twin[h])`, per half-edge.
    r: Vec<f64>,
}

fn connection_of(mesh: &TriMesh, topo: &TriTopology, frames: &Frames) -> Connection {
    let mut r = vec![0.0; 2 * topo.twin.len()];
    for (h, &o) in topo.twin.iter().enumerate() {
        if o == -1 {
            continue;
        }
        let e = edge_unit(mesh, h);
        let cf = in_frame(frames, h / 3, e);
        let cg = in_frame(frames, (o as usize) / 3, e);
        let t = pow4(cmul(cg, conj(cf)));
        r[2 * h] = t[0];
        r[2 * h + 1] = t[1];
    }
    Connection { r }
}

#[inline]
fn transport(c: &Connection, h: usize) -> Complex {
    [c.r[2 * h], c.r[2 * h + 1]]
}

/// Connected components of the triangle adjacency graph (exact DFS order).
fn components_of(topo: &TriTopology) -> (Vec<usize>, usize) {
    let mut label = vec![usize::MAX; topo.face_count];
    let mut next = 0usize;
    let mut stack = Vec::new();
    for s in 0..topo.face_count {
        if label[s] != usize::MAX {
            continue;
        }
        stack.clear();
        stack.push(s);
        label[s] = next;
        while let Some(t) = stack.pop() {
            for k in 0..3 {
                let o = topo.twin[3 * t + k];
                if o == -1 {
                    continue;
                }
                let g = (o as usize) / 3;
                if label[g] == usize::MAX {
                    label[g] = next;
                    stack.push(g);
                }
            }
        }
        next += 1;
    }
    (label, next)
}

struct Alignment {
    lambda: f64,
    psi: Vec<f64>,
}

/// Face-based Hopf differential (Knoeppel et al. 6.1.2 with Cohen-Steiner and Morvan 2003).
/// Returns `None` for a developable mesh (`q = 0` everywhere).
fn curvature_guidance(
    mesh: &TriMesh,
    topo: &TriTopology,
    frames: &Frames,
    areas: &[f64],
) -> Option<Vec<f64>> {
    let mut psi = vec![0.0; 2 * topo.face_count];
    for (h, &o) in topo.twin.iter().enumerate() {
        if o == -1 {
            continue;
        }
        let f = h / 3;
        let g = (o as usize) / 3;
        let e = sub3(
            vec(&mesh.positions, head_of(mesh, h)),
            vec(&mesh.positions, mesh.triangles[h] as usize),
        );
        let length = dot3(e, e).sqrt();
        let nf = vec(&frames.normal, f);
        let ng = vec(&frames.normal, g);
        let theta = atan2(dot3(cross3(nf, ng), e) / length, dot3(nf, ng));
        let c = in_frame(frames, f, unit3(e));
        let sq = cmul(c, c);
        let w = (-0.5 * theta * length) / areas[f];
        psi[2 * f] += w * sq[0];
        psi[2 * f + 1] += w * sq[1];
    }
    let mut norm = 0.0;
    for t in 0..topo.face_count {
        let q = cmul([psi[2 * t], psi[2 * t + 1]], [psi[2 * t], psi[2 * t + 1]]);
        psi[2 * t] = q[0];
        psi[2 * t + 1] = q[1];
        norm += areas[t] * (q[0] * q[0] + q[1] * q[1]);
    }
    if !(norm > 0.0) {
        return None;
    }
    let inv = 1.0 / norm.sqrt();
    for v in &mut psi {
        *v *= inv;
    }
    Some(psi)
}

fn solve_pcg(
    csr: &RectCsr,
    b: &[f64],
    tolerance: f64,
    initial: Option<&[f64]>,
) -> Result<SolveOutcome, BevelError> {
    let params = SolveParams {
        method: SolveMethod::PcgJacobi,
        tolerance: Some(tolerance),
        max_iterations: Some(20 * csr.rows + 100),
        jacobi_precondition: true,
    };
    let mut work = WorkBudget::new(DEFAULT_WORK_BUDGET);
    solve_sparse_full(csr, b, &params, &mut work, initial)
}

#[inline]
fn add_complex(a: &mut TripletBuilder, i: usize, j: usize, p: f64, q: f64) {
    a.add(2 * i, 2 * j, p);
    a.add(2 * i, 2 * j + 1, -q);
    a.add(2 * i + 1, 2 * j, q);
    a.add(2 * i + 1, 2 * j + 1, p);
}

fn has_guidance(psi: &[f64], local_faces: &[usize]) -> bool {
    local_faces
        .iter()
        .any(|&t| psi[2 * t] != 0.0 || psi[2 * t + 1] != 0.0)
}

/// Inverse power iteration `(A + eps M) x_{k+1} = M x_k` for the smallest eigenvector of `A u = lambda M u`.
fn inverse_power(
    a: &mut TripletBuilder,
    areas: &[f64],
    local_faces: &[usize],
    u: &mut [f64],
    max_eigen: usize,
) -> Result<ComponentSolveReport, BevelError> {
    let n = local_faces.len();
    let mut mass = vec![0.0; 2 * n];
    let mut mass_sum = 0.0;
    for (i, &t) in local_faces.iter().enumerate() {
        let area = areas[t];
        mass[2 * i] = area;
        mass[2 * i + 1] = area;
        mass_sum += area;
    }
    let plain = a.to_csr();
    let mut trace = 0.0;
    for r in 0..plain.rows {
        let from = plain.row_ptr[r] as usize;
        let to = plain.row_ptr[r + 1] as usize;
        for k in from..to {
            if plain.col_idx[k] as usize == r {
                trace += plain.values[k];
            }
        }
    }
    let eps = (1e-8 * trace) / (2.0 * mass_sum);
    for (i, &m) in mass.iter().enumerate() {
        a.add(i, i, eps * m);
    }
    let shifted = a.to_csr();

    // Exact 32-bit xorshift-mul hashed start vector matching cross-field.ts bit-for-bit.
    let mut x = vec![0.0; 2 * n];
    let mut state: u32 = 0x9e37_79b9;
    for (i, slot) in x.iter_mut().enumerate() {
        state = (state ^ (state >> 15)).wrapping_mul(0x2c1b_3c6d) ^ (i as u32);
        state = (state ^ (state >> 12)).wrapping_mul(0x297a_2d39);
        *slot = ((state as f64) / 4_294_967_296.0) * 2.0 - 1.0;
    }
    let normalize = |v: &mut [f64]| {
        let mut s = 0.0;
        for i in 0..v.len() {
            s += mass[i] * v[i] * v[i];
        }
        let inv = 1.0 / s.sqrt();
        for val in v.iter_mut() {
            *val *= inv;
        }
    };
    normalize(&mut x);

    let mut rhs = vec![0.0; 2 * n];
    let mut ax = vec![0.0; 2 * n];
    let mut iterations = 0usize;
    let mut residual = f64::INFINITY;
    let min_subnormal = f64::from_bits(1);
    while iterations < max_eigen {
        for i in 0..(2 * n) {
            rhs[i] = mass[i] * x[i];
        }
        let solved = solve_pcg(&shifted, &rhs, 1e-12, Some(&x))?;
        x = solved.x;
        normalize(&mut x);
        multiply(&plain, &x, &mut ax);
        let mut lambda = 0.0;
        for i in 0..(2 * n) {
            lambda += x[i] * ax[i];
        }
        let mut r2 = 0.0;
        let mut a2 = 0.0;
        for i in 0..(2 * n) {
            let d = ax[i] - lambda * mass[i] * x[i];
            r2 += d * d;
            a2 += ax[i] * ax[i];
        }
        residual = (r2 / a2.max(min_subnormal)).sqrt();
        iterations += 1;
        if residual <= 1e-8 {
            break;
        }
    }
    for (i, &t) in local_faces.iter().enumerate() {
        u[2 * t] = x[2 * i];
        u[2 * t + 1] = x[2 * i + 1];
    }
    Ok(ComponentSolveReport {
        kind: SolveKind::Eigen,
        triangles: n,
        iterations,
        residual,
    })
}

#[allow(clippy::too_many_arguments)]
fn solve_component(
    topo: &TriTopology,
    conn: &Connection,
    areas: &[f64],
    members: &[usize],
    fixed: &[u8],
    u: &mut [f64],
    max_eigen: usize,
    align: Option<&Alignment>,
    local_of: &mut [i32],
) -> Result<ComponentSolveReport, BevelError> {
    let mut local_faces: Vec<usize> = Vec::new();
    for &t in members {
        if fixed[t] != 1 {
            local_of[t] = local_faces.len() as i32;
            local_faces.push(t);
        }
    }
    let n = local_faces.len();
    let constrained = members.len() != n;
    if n == 0 {
        return Ok(ComponentSolveReport {
            kind: SolveKind::Dirichlet,
            triangles: 0,
            iterations: 0,
            residual: 0.0,
        });
    }
    let mut a = TripletBuilder::new(2 * n, 2 * n);
    let mut b = vec![0.0; 2 * n];
    for &f in members {
        let li = local_of[f];
        if li < 0 {
            continue;
        }
        let i = li as usize;
        for k in 0..3 {
            let h = 3 * f + k;
            let o = topo.twin[h];
            if o == -1 {
                continue;
            }
            let g = (o as usize) / 3;
            add_complex(&mut a, i, i, 1.0, 0.0);
            let r = conj(transport(conn, h));
            let lj = local_of[g];
            if lj >= 0 {
                add_complex(&mut a, i, lj as usize, -r[0], -r[1]);
            } else {
                let v = cmul(r, [u[2 * g], u[2 * g + 1]]);
                b[2 * i] += v[0];
                b[2 * i + 1] += v[1];
            }
        }
    }
    let aligned = align.is_some_and(|al| has_guidance(&al.psi, &local_faces));
    if let Some(al) = align {
        if aligned {
            for (i, &f) in local_faces.iter().enumerate() {
                let m = areas[f];
                add_complex(&mut a, i, i, -al.lambda * m, 0.0);
                b[2 * i] += m * al.psi[2 * f];
                b[2 * i + 1] += m * al.psi[2 * f + 1];
            }
        }
    }
    let result = if constrained || aligned {
        let csr = a.to_csr();
        let solved = solve_pcg(&csr, &b, 1e-13, None)?;
        for (i, &t) in local_faces.iter().enumerate() {
            u[2 * t] = solved.x[2 * i];
            u[2 * t + 1] = solved.x[2 * i + 1];
        }
        Ok(ComponentSolveReport {
            kind: if constrained {
                SolveKind::Dirichlet
            } else {
                SolveKind::Aligned
            },
            triangles: n,
            iterations: solved.iterations,
            residual: solved.residual,
        })
    } else {
        inverse_power(&mut a, areas, &local_faces, u, max_eigen)
    };
    for &t in &local_faces {
        local_of[t] = -1;
    }
    result
}

#[inline]
fn edge_key(a: u32, b: u32) -> (u32, u32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Remove normal component and normalize; `None` when no in-plane part remains.
fn in_plane(v: Vec3, n: Vec3) -> Option<Vec3> {
    let k = dot3(v, n);
    let flat = [v[0] - k * n[0], v[1] - k * n[1], v[2] - k * n[2]];
    let len = dot3(flat, flat).sqrt();
    if len > 1e-9 {
        Some([flat[0] / len, flat[1] / len, flat[2] / len])
    } else {
        None
    }
}

/// Angle between two directions in one tangent plane, mod 90 degrees, in `[0, 45]` degrees.
fn mod90_degrees(a: Vec3, b: Vec3, n: Vec3) -> f64 {
    let angle = atan2(dot3(cross3(a, b), n), dot3(a, b));
    let quarter = std::f64::consts::FRAC_PI_2;
    let r = angle.abs() % quarter;
    (if r > quarter * 0.5 { quarter - r } else { r }) * 180.0 / std::f64::consts::PI
}

fn point_segment(p: Vec3, a: Vec3, b: Vec3) -> (f64, Vec3) {
    let ab = sub3(b, a);
    let len2 = dot3(ab, ab);
    let t = if len2 > 0.0 {
        (dot3(sub3(p, a), ab) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let d = sub3(p, [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]);
    (dot3(d, d).sqrt(), unit3(ab))
}

fn nearest_segment(positions: &[f64], segments: &[[u32; 2]], p: Vec3) -> (f64, Vec3) {
    let mut best_dist = f64::INFINITY;
    let mut best_tan: Vec3 = [1.0, 0.0, 0.0];
    for &[a, b] in segments {
        let pa = vec(positions, a as usize);
        let pb = vec(positions, b as usize);
        let (dist, tan) = point_segment(p, pa, pb);
        if dist < best_dist {
            best_dist = dist;
            best_tan = tan;
        }
    }
    (best_dist, best_tan)
}

struct ZoneFloodOutput {
    pins: Vec<(usize, Vec3)>,
    zone: Vec<u8>,
    added: Vec<u8>,
    zone_distance: f64,
    max_pin_jump_degrees: f64,
}

fn compute_zone_pins(
    input_positions: &[f64],
    mesh: &TriMesh,
    topo: &TriTopology,
    normals: &[f64],
    aligned_edges: &[[u32; 2]],
    zp: &ZonePinOptions,
    split_map: &[u32],
) -> Result<ZoneFloodOutput, BevelError> {
    let faces = topo.face_count;
    let hard = &zp.hard_loop_edges;
    let mut lengths: Vec<f64> = hard
        .iter()
        .map(|&[a, b]| {
            let d = sub3(
                vec(input_positions, a as usize),
                vec(input_positions, b as usize),
            );
            dot3(d, d).sqrt()
        })
        .collect();
    lengths.sort_by(|x, y| x.total_cmp(y));
    let median = if lengths.is_empty() {
        0.0
    } else {
        lengths[lengths.len() / 2]
    };
    let zone_distance = zp.zone_width * median;
    let mut zone = vec![0u8; faces];
    let mut added = vec![0u8; faces];
    if hard.is_empty() || zp.zone_width == 0.0 {
        return Ok(ZoneFloodOutput {
            pins: Vec::new(),
            zone,
            added,
            zone_distance,
            max_pin_jump_degrees: 0.0,
        });
    }

    let face_id_of = |t: usize| -> u32 {
        let orig = split_map[t] as usize;
        match &zp.input_face_of {
            Some(v) if orig < v.len() => v[orig],
            _ => orig as u32,
        }
    };

    let mut hard_keys: HashSet<(u32, u32)> = HashSet::with_capacity(hard.len());
    let mut stop: HashSet<(u32, u32)> = HashSet::with_capacity(hard.len() + aligned_edges.len());
    for &[a, b] in aligned_edges {
        stop.insert(edge_key(a, b));
    }
    for &[a, b] in hard {
        let k = edge_key(a, b);
        hard_keys.insert(k);
        stop.insert(k);
    }

    let own_edge = |t: usize| -> Option<Vec3> {
        for k in 0..3 {
            let h = 3 * t + k;
            let a = mesh.triangles[h];
            let b = head_of(mesh, h) as u32;
            if !hard_keys.contains(&edge_key(a, b)) {
                continue;
            }
            return Some(unit3(sub3(
                vec(&mesh.positions, b as usize),
                vec(&mesh.positions, a as usize),
            )));
        }
        None
    };

    let centroid = |t: usize| -> Vec3 {
        let mut c = [0.0; 3];
        for k in 0..3 {
            let p = vec(&mesh.positions, mesh.triangles[3 * t + k] as usize);
            c[0] += p[0] / 3.0;
            c[1] += p[1] / 3.0;
            c[2] += p[2] / 3.0;
        }
        c
    };

    let mut queue: VecDeque<usize> = VecDeque::new();
    let mut seen = vec![0u8; faces];
    for t in 0..faces {
        if own_edge(t).is_some() {
            seen[t] = 1;
            queue.push_back(t);
        }
    }

    let mut targets: Vec<Option<Vec3>> = vec![None; faces];
    let mut target_order: Vec<usize> = Vec::new();
    let mut free = vec![false; faces];

    while let Some(t) = queue.pop_front() {
        if let Some(own) = own_edge(t) {
            if targets[t].is_none() {
                target_order.push(t);
            }
            targets[t] = Some(own);
        } else {
            let (dist, tan) = nearest_segment(&mesh.positions, hard, centroid(t));
            if dist > zone_distance {
                continue;
            }
            if targets[t].is_none() {
                target_order.push(t);
            }
            targets[t] = Some(tan);
            free[t] = true;
        }
        for k in 0..3 {
            let h = 3 * t + k;
            let o = topo.twin[h];
            if o == -1 {
                continue;
            }
            let g = (o as usize) / 3;
            if seen[g] == 1 {
                continue;
            }
            let a = mesh.triangles[h];
            let b = head_of(mesh, h) as u32;
            if stop.contains(&edge_key(a, b)) {
                continue;
            }
            seen[g] = 1;
            queue.push_back(g);
        }
    }

    let mut pins: Vec<(usize, Vec3)> = Vec::new();
    for &t in &target_order {
        let tangent = targets[t].unwrap();
        let Some(d) = in_plane(tangent, vec(normals, t)) else {
            return Err(quad_err(
                "model-partial",
                "a feature-constrained cross field",
                format!(
                    "{{\"reason\":\"zone-pin-degenerate\",\"triangle\":{t},\"face\":{}}}",
                    face_id_of(t)
                ),
            ));
        };
        targets[t] = Some(d);
        if free[t] {
            pins.push((t, d));
        }
    }
    for t in 0..faces {
        zone[t] = u8::from(targets[t].is_some());
        added[t] = u8::from(free[t]);
    }

    let mut max_pin = 0.0f64;
    for &t in &target_order {
        let d = targets[t].unwrap();
        for k in 0..3 {
            let o = topo.twin[3 * t + k];
            if o == -1 {
                continue;
            }
            let g = (o as usize) / 3;
            let Some(e) = targets[g] else {
                continue;
            };
            if g < t || (!free[t] && !free[g]) {
                continue;
            }
            let n = vec(normals, t);
            let jump = match in_plane(e, n) {
                None => 45.0,
                Some(proj) => mod90_degrees(d, proj, n),
            };
            if jump > max_pin {
                max_pin = jump;
            }
            if jump > zp.max_pin_jump_degrees {
                return Err(quad_err(
                    "model-partial",
                    "a feature-constrained cross field",
                    format!(
                        "{{\"reason\":\"no-singularity-zone-infeasible\",\"triangles\":[{t},{g}],\"faces\":[{},{}],\"pinJumpDegrees\":{},\"maxPinJumpDegrees\":{}}}",
                        face_id_of(t),
                        face_id_of(g),
                        fmt_f64_json(jump),
                        fmt_f64_json(zp.max_pin_jump_degrees),
                    ),
                ));
            }
        }
    }

    Ok(ZoneFloodOutput {
        pins,
        zone,
        added,
        zone_distance,
        max_pin_jump_degrees: max_pin,
    })
}

fn singularities_of(
    mesh: &TriMesh,
    topo: &TriTopology,
    conn: &Connection,
    u: &[f64],
) -> Result<(Vec<Singularity>, i64, f64), BevelError> {
    let defects = angle_defects(mesh, topo);
    let mut singularities: Vec<Singularity> = Vec::new();
    let mut index_sum: i64 = 0;
    let mut rounding = 0.0f64;
    let two_pi = 2.0 * std::f64::consts::PI;
    for v in 0..topo.vertex_count {
        let start = topo.ring_start[v] as usize;
        let end = topo.ring_start[v + 1] as usize;
        if topo.boundary[v] == 1 || start == end {
            continue;
        }
        let mut sum = 0.0;
        for i in start..end {
            let h = topo.ring[i] as usize;
            let across = prev_halfedge(h);
            let o = topo.twin[across] as usize;
            let f = h / 3;
            let g = o / 3;
            let ru = cmul(transport(conn, across), [u[2 * f], u[2 * f + 1]]);
            let d = cmul([u[2 * g], u[2 * g + 1]], conj(ru));
            sum += atan2(d[1], d[0]);
        }
        let index = (sum + 4.0 * defects[v]) / two_pi;
        let k = js_round(index);
        let diff = (index - k).abs();
        rounding = rounding.max(diff);
        if diff > INDEX_TOLERANCE {
            return Err(quad_err(
                "model-partial",
                "integral singularity indices",
                format!(
                    "{{\"reason\":\"index-not-integral\",\"vertex\":{v},\"index\":{}}}",
                    fmt_f64_json(index)
                ),
            ));
        }
        let ki = k as i32;
        if ki != 0 {
            singularities.push(Singularity {
                at: v as u32,
                index: ki,
            });
        }
        index_sum += ki as i64;
    }
    Ok((singularities, index_sum, rounding))
}

/// Max angle (mod 90 deg) between the field and each feature edge, over triangles beside it.
pub fn feature_angle_error_of(field: &CrossField, marks: &[u8]) -> FeatureAngleError {
    let mut max = 0.0f64;
    let mut samples = 0usize;
    for (h, &mark) in marks.iter().enumerate() {
        if mark != 1 {
            continue;
        }
        let t = h / 3;
        let e = edge_unit(&field.mesh, h);
        let d = vec(&field.direction, t);
        let w = pow4([dot3(d, e), dot3(cross3(e, d), vec(&field.normal, t))]);
        let err = atan2(w[1], w[0]).abs() / 4.0;
        if err > max {
            max = err;
        }
        samples += 1;
    }
    FeatureAngleError { max, samples }
}

/// Smoothest feature-aligned cross field on a closed or open triangle mesh, with optional
/// curvature alignment, explicit triangle pins, and no-singularity zone pinning.
pub fn cross_field(
    input: &TriMesh,
    options: &CrossFieldOptions,
) -> Result<CrossFieldResult, BevelError> {
    if let Some(ref zp) = options.zone_pin {
        if !(zp.zone_width.is_finite() && zp.zone_width >= 0.0) {
            return Err(quad_err(
                "model-invalid-argument",
                "zoneWidth is a finite number >= 0",
                format!(
                    "{{\"reason\":\"bad-zone-width\",\"zoneWidth\":{}}}",
                    fmt_f64_json(zp.zone_width)
                ),
            ));
        }
        if !(zp.max_pin_jump_degrees > 0.0 && zp.max_pin_jump_degrees <= 45.0) {
            return Err(quad_err(
                "model-invalid-argument",
                "maxPinJumpDegrees in (0, 45]",
                format!(
                    "{{\"reason\":\"bad-pin-jump\",\"maxPinJumpDegrees\":{}}}",
                    fmt_f64_json(zp.max_pin_jump_degrees)
                ),
            ));
        }
    }

    let input_topo = tri_topology(input)?;
    if let Some(ref zp) = options.zone_pin {
        for &[a, b] in &zp.hard_loop_edges {
            if (a as usize) >= input_topo.vertex_count || (b as usize) >= input_topo.vertex_count {
                return Err(quad_err(
                    "model-invalid-argument",
                    "feature edges are mesh edges",
                    format!("{{\"reason\":\"unknown-feature-edge\",\"edge\":[{a},{b}]}}"),
                ));
            }
        }
    }

    let input_marks = feature_edges(
        input,
        &input_topo,
        &FeatureOptions {
            sharp_degrees: options.sharp_degrees,
            edges: options.edges.clone(),
        },
    )?;

    let refined = if options.constrain {
        split_conflicts(input, &input_marks)
    } else {
        SplitResult {
            mesh: input.clone(),
            split: 0,
            features: Vec::new(),
            split_map: (0..input_topo.face_count as u32).collect(),
        }
    };
    let mesh = refined.mesh;
    let topo = if refined.split == 0 {
        input_topo
    } else {
        tri_topology(&mesh)?
    };
    let feature_marks = if refined.split > 0 {
        feature_edges(
            &mesh,
            &topo,
            &FeatureOptions {
                sharp_degrees: Some(180.0),
                edges: refined.features,
            },
        )?
    } else {
        input_marks
    };

    let frames = frames_of(&mesh);
    let conn = connection_of(&mesh, &topo, &frames);
    let areas = face_areas(&mesh);
    let faces = topo.face_count;
    let mut u = vec![0.0; 2 * faces];
    let mut fixed = vec![0u8; faces];
    let mut feature_count = 0usize;

    for (h, &mark) in feature_marks.iter().enumerate() {
        if mark != 1 {
            continue;
        }
        let o = topo.twin[h];
        if o == -1 || h < o as usize {
            feature_count += 1;
        }
        let t = h / 3;
        if !options.constrain || fixed[t] == 1 {
            continue;
        }
        let c = pow4(in_frame(&frames, t, edge_unit(&mesh, h)));
        u[2 * t] = c[0];
        u[2 * t + 1] = c[1];
        fixed[t] = 1;
    }

    let mut apply_pin = |t: usize, direction: Vec3| -> Result<(), BevelError> {
        if t >= faces || fixed[t] == 1 {
            return Ok(());
        }
        let d = in_frame(&frames, t, direction);
        let m = (d[0] * d[0] + d[1] * d[1]).sqrt();
        if !(m > 1e-9) {
            return Err(quad_err(
                "model-partial",
                "a pinned direction with an in-plane part",
                format!("{{\"reason\":\"pin-degenerate\",\"triangle\":{t}}}"),
            ));
        }
        let c = pow4([d[0] / m, d[1] / m]);
        u[2 * t] = c[0];
        u[2 * t + 1] = c[1];
        fixed[t] = 1;
        Ok(())
    };

    let mut zone_flood: Option<ZoneFloodOutput> = None;
    if options.constrain {
        if let Some(ref zp) = options.zone_pin {
            let flood = compute_zone_pins(
                &input.positions,
                &mesh,
                &topo,
                &frames.normal,
                &options.edges,
                zp,
                &refined.split_map,
            )?;
            for &(t, dir) in &flood.pins {
                apply_pin(t, dir)?;
            }
            zone_flood = Some(flood);
        }
        for &(t, direction) in &options.pin_triangles {
            apply_pin(t as usize, direction)?;
        }
    }

    let (label, comp_count) = components_of(&topo);
    let mut groups: Vec<Vec<usize>> = vec![Vec::new(); comp_count];
    for t in 0..faces {
        groups[label[t]].push(t);
    }

    if let Some(weight) = options.curvature_alignment {
        if !(weight > 0.0 && weight.is_finite()) {
            return Err(quad_err(
                "model-invalid-argument",
                "curvatureAlignment is a finite number > 0",
                format!(
                    "{{\"reason\":\"bad-curvature-alignment\",\"curvatureAlignment\":{}}}",
                    fmt_f64_json(weight)
                ),
            ));
        }
    }
    let align = match options.curvature_alignment {
        Some(weight) => {
            let total: f64 = areas.iter().sum();
            curvature_guidance(&mesh, &topo, &frames, &areas).map(|psi| Alignment {
                lambda: -weight / total,
                psi,
            })
        }
        None => None,
    };

    let mut solves = Vec::with_capacity(groups.len());
    let mut local_of = vec![-1i32; faces];
    for members in &groups {
        let s = solve_component(
            &topo,
            &conn,
            &areas,
            members,
            &fixed,
            &mut u,
            options.max_eigen_iterations,
            align.as_ref(),
            &mut local_of,
        )?;
        solves.push(s);
    }

    for t in 0..faces {
        let m = (u[2 * t] * u[2 * t] + u[2 * t + 1] * u[2 * t + 1]).sqrt();
        if !(m > 1e-300) {
            return Err(quad_err(
                "model-partial",
                "a nonzero field on every triangle",
                format!("{{\"reason\":\"zero-field\",\"face\":{t}}}"),
            ));
        }
        u[2 * t] /= m;
        u[2 * t + 1] /= m;
    }

    let (singularities, index_sum, rounding) = singularities_of(&mesh, &topo, &conn, &u)?;

    let mut direction = vec![0.0; 3 * faces];
    for t in 0..faces {
        let z = sqrt_unit(sqrt_unit([u[2 * t], u[2 * t + 1]]));
        for k in 0..3 {
            direction[3 * t + k] = z[0] * frames.e1[3 * t + k] + z[1] * frames.e2[3 * t + k];
        }
    }

    let mut energy = 0.0;
    for (h, &o) in topo.twin.iter().enumerate() {
        if o == -1 || (o as usize) < h {
            continue;
        }
        let f = h / 3;
        let g = (o as usize) / 3;
        let ru = cmul(transport(&conn, h), [u[2 * f], u[2 * f + 1]]);
        let d0 = u[2 * g] - ru[0];
        let d1 = u[2 * g + 1] - ru[1];
        energy += d0 * d0 + d1 * d1;
    }

    let constrained_triangles = fixed.iter().map(|&x| x as usize).sum();
    let field = CrossField {
        site: FieldSite::Face,
        mesh,
        normal: frames.normal,
        direction,
        fixed,
        singularities,
    };
    let feature_angle_error = feature_angle_error_of(&field, &feature_marks);
    if topo.closed && index_sum != 4 * topo.chi {
        return Err(quad_err(
            "model-partial",
            "singularity indices summing to 4 chi",
            format!(
                "{{\"reason\":\"index-sum\",\"indexSum\":{index_sum},\"chi\":{}}}",
                topo.chi
            ),
        ));
    }

    let zone_report = if let (Some(zp), Some(flood)) = (&options.zone_pin, zone_flood) {
        let mut trapped: Vec<Singularity> = Vec::new();
        if zp.zone_width > 0.0 && !zp.hard_loop_edges.is_empty() {
            let mut in_zone_vert = vec![0u8; field.mesh.positions.len() / 3];
            for t in 0..faces {
                if flood.added[t] == 1 {
                    for k in 0..3 {
                        in_zone_vert[field.mesh.triangles[3 * t + k] as usize] = 1;
                    }
                }
            }
            for &sing in &field.singularities {
                let v = sing.at as usize;
                let near_dist = nearest_segment(
                    &field.mesh.positions,
                    &zp.hard_loop_edges,
                    vec(&field.mesh.positions, v),
                )
                .0;
                if in_zone_vert[v] == 1 || near_dist <= flood.zone_distance {
                    trapped.push(sing);
                }
            }
        }
        if !trapped.is_empty() {
            let verts: Vec<String> = trapped.iter().map(|s| s.at.to_string()).collect();
            let idxs: Vec<String> = trapped.iter().map(|s| s.index.to_string()).collect();
            return Err(quad_err(
                "model-partial",
                "a feature-constrained cross field",
                format!(
                    "{{\"reason\":\"singularity-in-zone\",\"vertices\":[{}],\"indices\":[{}]}}",
                    verts.join(","),
                    idxs.join(",")
                ),
            ));
        }
        let zone_triangles = flood.zone.iter().map(|&x| x as usize).sum();
        Some(ZonePinReport {
            zone: flood.zone,
            added: flood.added,
            zone_distance: flood.zone_distance,
            zone_triangles,
            max_pin_jump_degrees: flood.max_pin_jump_degrees,
            singularities_in_zone: 0,
        })
    } else {
        None
    };

    Ok(CrossFieldResult {
        field,
        report: CrossFieldReport {
            split_triangles: refined.split,
            split_map: refined.split_map,
            feature_edges: feature_count,
            constrained_triangles,
            components: groups.len(),
            solves,
            energy,
            chi: if topo.closed { Some(topo.chi) } else { None },
            index_sum: if topo.closed { Some(index_sum) } else { None },
            index_rounding: rounding,
            feature_angle_error,
            zone_pin: zone_report,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dmath::{cos, sin};

    fn tetra() -> TriMesh {
        TriMesh {
            positions: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            triangles: vec![0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3],
        }
    }

    fn uv_sphere(stacks: usize, slices: usize) -> TriMesh {
        let mut positions = Vec::new();
        let mut triangles = Vec::new();
        positions.extend_from_slice(&[0.0, 0.0, 1.0]);
        for i in 1..stacks {
            let phi = std::f64::consts::PI * (i as f64) / (stacks as f64);
            let sp = sin(phi);
            let cp = cos(phi);
            for j in 0..slices {
                let theta = 2.0 * std::f64::consts::PI * (j as f64) / (slices as f64);
                positions.extend_from_slice(&[sp * cos(theta), sp * sin(theta), cp]);
            }
        }
        let south = (positions.len() / 3) as u32;
        positions.extend_from_slice(&[0.0, 0.0, -1.0]);
        for j in 0..slices {
            triangles.extend_from_slice(&[0, (1 + j) as u32, (1 + (j + 1) % slices) as u32]);
        }
        for i in 0..(stacks - 2) {
            let r0 = 1 + i * slices;
            let r1 = 1 + (i + 1) * slices;
            for j in 0..slices {
                let jn = (j + 1) % slices;
                let a = (r0 + j) as u32;
                let b = (r1 + j) as u32;
                let c = (r1 + jn) as u32;
                let d = (r0 + jn) as u32;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let last = 1 + (stacks - 2) * slices;
        for j in 0..slices {
            triangles.extend_from_slice(&[(last + j) as u32, south, (last + (j + 1) % slices) as u32]);
        }
        TriMesh {
            positions,
            triangles,
        }
    }

    fn uv_torus(major: f64, minor: f64, nu: usize, nv: usize) -> TriMesh {
        let mut positions = Vec::with_capacity(3 * nu * nv);
        for i in 0..nu {
            let u = 2.0 * std::f64::consts::PI * (i as f64) / (nu as f64);
            let cu = cos(u);
            let su = sin(u);
            for j in 0..nv {
                let v = 2.0 * std::f64::consts::PI * (j as f64) / (nv as f64);
                let r = major + minor * cos(v);
                positions.extend_from_slice(&[r * cu, r * su, minor * sin(v)]);
            }
        }
        let mut triangles = Vec::with_capacity(6 * nu * nv);
        for i in 0..nu {
            let i1 = (i + 1) % nu;
            for j in 0..nv {
                let j1 = (j + 1) % nv;
                let a = (i * nv + j) as u32;
                let b = (i1 * nv + j) as u32;
                let c = (i1 * nv + j1) as u32;
                let d = (i * nv + j1) as u32;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        TriMesh {
            positions,
            triangles,
        }
    }

    /// Flat rectangular grid `(nx x ny)` with an optional rectangular hole removed from the interior.
    fn grid_with_hole(nx: usize, ny: usize, hole: Option<(usize, usize, usize, usize)>) -> (TriMesh, Vec<[u32; 2]>) {
        let mut positions = Vec::new();
        let mut vert_id = vec![vec![u32::MAX; nx + 1]; ny + 1];
        let mut triangles = Vec::new();
        let in_hole = |ix: usize, iy: usize| -> bool {
            match hole {
                Some((x0, x1, y0, y1)) => ix >= x0 && ix < x1 && iy >= y0 && iy < y1,
                None => false,
            }
        };
        let mut get_v = |ix: usize, iy: usize| -> u32 {
            if vert_id[iy][ix] == u32::MAX {
                let id = (positions.len() / 3) as u32;
                positions.extend_from_slice(&[ix as f64, iy as f64, 0.0]);
                vert_id[iy][ix] = id;
            }
            vert_id[iy][ix]
        };
        for iy in 0..ny {
            for ix in 0..nx {
                if in_hole(ix, iy) {
                    continue;
                }
                let a = get_v(ix, iy);
                let b = get_v(ix + 1, iy);
                let c = get_v(ix + 1, iy + 1);
                let d = get_v(ix, iy + 1);
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let mesh = TriMesh {
            positions,
            triangles,
        };
        let topo = tri_topology(&mesh).unwrap();
        let mut boundary_edges = Vec::new();
        for (h, &o) in topo.twin.iter().enumerate() {
            if o == -1 {
                boundary_edges.push([mesh.triangles[h], head_of(&mesh, h) as u32]);
            }
        }
        (mesh, boundary_edges)
    }

    #[test]
    fn poincare_hopf_sphere_and_torus_with_curvature_alignment() {
        let sphere = cross_field(&uv_sphere(12, 20), &CrossFieldOptions::default()).unwrap();
        assert_eq!(sphere.report.chi, Some(2));
        assert_eq!(sphere.report.index_sum, Some(8));
        assert!(sphere.report.index_rounding < 1e-9);
        assert_eq!(
            sphere.field.singularities.iter().map(|s| s.index).sum::<i32>(),
            8
        );
        // Unit and tangent on every triangle
        let faces = sphere.field.direction.len() / 3;
        for t in 0..faces {
            let d = vec(&sphere.field.direction, t);
            let n = vec(&sphere.field.normal, t);
            assert!((dot3(d, d) - 1.0).abs() < 1e-12);
            assert!(dot3(d, n).abs() < 1e-12);
        }

        let torus_mesh = uv_torus(1.0, 0.3, 24, 16);
        let smooth = cross_field(&torus_mesh, &CrossFieldOptions::default()).unwrap();
        assert_eq!(smooth.report.chi, Some(0));
        assert_eq!(smooth.report.index_sum, Some(0));

        let aligned = cross_field(
            &torus_mesh,
            &CrossFieldOptions {
                curvature_alignment: Some(1.0),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        assert_eq!(aligned.report.solves.len(), 1);
        assert_eq!(aligned.report.solves[0].kind, SolveKind::Aligned);
        assert!(aligned.field.singularities.is_empty());
    }

    #[test]
    fn tetra_splits_conflicts_and_aligns_features_and_falsifier_drops_constraints() {
        let m = tetra();
        let held = cross_field(&m, &CrossFieldOptions::default()).unwrap();
        assert_eq!(held.report.split_triangles, 4);
        assert_eq!(held.report.feature_edges, 6);
        assert_eq!(held.field.mesh.triangles.len() / 3, 12);
        assert_eq!(held.report.split_map, vec![0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3]);
        assert!(held.report.feature_angle_error.max <= 1e-9);
        assert_eq!(held.report.index_sum, Some(8));

        let free = cross_field(
            &m,
            &CrossFieldOptions {
                constrain: false,
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        assert_eq!(free.report.constrained_triangles, 0);
        assert_eq!(free.report.split_triangles, 0);
        assert!(free.report.feature_angle_error.max > 1e-3);
    }

    #[test]
    fn explicit_pins_and_degenerate_pin_error() {
        let m = uv_sphere(8, 12);
        let pinned = cross_field(
            &m,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                pin_triangles: vec![(0, [1.0, 0.0, 0.0])],
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        assert_eq!(pinned.report.constrained_triangles, 1);
        assert_eq!(pinned.report.solves[0].kind, SolveKind::Dirichlet);

        let n0 = vec(&face_normals(&m), 0);
        let err = cross_field(
            &m,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                pin_triangles: vec![(0, n0)],
                ..CrossFieldOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"pin-degenerate\""));
    }

    #[test]
    fn zone_pinning_pins_band_and_validates_bounds_and_conflicts() {
        let (mesh, boundary_edges) = grid_with_hole(12, 12, Some((4, 8, 4, 8)));

        let with_zone = cross_field(
            &mesh,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                edges: boundary_edges.clone(),
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: boundary_edges.clone(),
                    zone_width: 1.5,
                    max_pin_jump_degrees: 40.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        let zr = with_zone.report.zone_pin.as_ref().unwrap();
        assert!(zr.zone_triangles > 0);
        assert_eq!(zr.singularities_in_zone, 0);
        for (t, &z) in zr.zone.iter().enumerate() {
            if z == 1 {
                assert_eq!(with_zone.field.fixed[t], 1);
            }
        }

        // Falsifier: zone_width = 0 disables extra zone pinning
        let without_zone = cross_field(
            &mesh,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                edges: boundary_edges.clone(),
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: boundary_edges.clone(),
                    zone_width: 0.0,
                    max_pin_jump_degrees: 40.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        let zr0 = without_zone.report.zone_pin.as_ref().unwrap();
        assert_eq!(zr0.zone_triangles, 0);
        assert!(with_zone.report.constrained_triangles > without_zone.report.constrained_triangles);

        // Validation errors
        let bad_w = cross_field(
            &mesh,
            &CrossFieldOptions {
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: boundary_edges.clone(),
                    zone_width: -1.0,
                    max_pin_jump_degrees: 40.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_w.code, "model-invalid-argument");
        assert!(bad_w.detail_json.contains("\"bad-zone-width\""));

        let bad_j = cross_field(
            &mesh,
            &CrossFieldOptions {
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: boundary_edges,
                    zone_width: 2.0,
                    max_pin_jump_degrees: 90.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_j.code, "model-invalid-argument");
        assert!(bad_j.detail_json.contains("\"bad-pin-jump\""));
    }

    #[test]
    fn zone_pinning_detects_infeasible_pin_jump_and_singularity_in_zone() {
        // Slanted inner diamond hole inside an axis-aligned outer square forces a ~45-deg pin jump
        // when the zone spans across the gap, and forces singularities inside the plate.
        let mut positions = Vec::new();
        // Outer square (8x8) around a 45-degree octagonal/diamond hole via two concentric rings
        let n = 16usize;
        let r_in = 1.0;
        let r_mid = 2.0;
        let r_out = 4.0;
        for ring_r in [r_in, r_mid, r_out] {
            for i in 0..n {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (n as f64);
                positions.extend_from_slice(&[ring_r * cos(a), ring_r * sin(a), 0.0]);
            }
        }
        let mut triangles = Vec::new();
        for ring in 0..2 {
            let base0 = ring * n;
            let base1 = (ring + 1) * n;
            for i in 0..n {
                let i1 = (i + 1) % n;
                let a = (base0 + i) as u32;
                let b = (base1 + i) as u32;
                let c = (base1 + i1) as u32;
                let d = (base0 + i1) as u32;
                triangles.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let mesh = TriMesh {
            positions,
            triangles,
        };
        let topo = tri_topology(&mesh).unwrap();
        let mut boundary_edges = Vec::new();
        for (h, &o) in topo.twin.iter().enumerate() {
            if o == -1 {
                boundary_edges.push([mesh.triangles[h], head_of(&mesh, h) as u32]);
            }
        }
        // On a 16-gon annulus, adjacent boundary segments rotate by 22.5 deg; max_pin_jump_degrees = 5 triggers infeasible.
        let err = cross_field(
            &mesh,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                edges: boundary_edges.clone(),
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: boundary_edges,
                    zone_width: 4.0,
                    max_pin_jump_degrees: 5.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(
            err.detail_json.contains("\"no-singularity-zone-infeasible\""),
            "got {}",
            err.detail_json
        );

        // A circular disk with boundary tangent alignment has forced interior singularities
        // summing to 4 * chi = +4. A small zone around the rim succeeds; a huge zone traps them.
        let mut disk_pos = vec![0.0, 0.0, 0.0];
        let mut disk_tri = Vec::new();
        let rings = 6usize;
        let segs = 24usize;
        for r in 1..=rings {
            let rad = (r as f64) / (rings as f64) * 6.0;
            for i in 0..segs {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                disk_pos.extend_from_slice(&[rad * cos(a), rad * sin(a), 0.0]);
            }
        }
        for i in 0..segs {
            let a = (1 + i) as u32;
            let b = (1 + (i + 1) % segs) as u32;
            disk_tri.extend_from_slice(&[0, a, b]);
        }
        for r in 0..(rings - 1) {
            let b0 = 1 + r * segs;
            let b1 = 1 + (r + 1) * segs;
            for i in 0..segs {
                let i1 = (i + 1) % segs;
                let a = (b0 + i) as u32;
                let b = (b1 + i) as u32;
                let c = (b1 + i1) as u32;
                let d = (b0 + i1) as u32;
                disk_tri.extend_from_slice(&[a, b, c, a, c, d]);
            }
        }
        let disk = TriMesh {
            positions: disk_pos,
            triangles: disk_tri,
        };
        let dtopo = tri_topology(&disk).unwrap();
        let mut rim = Vec::new();
        for (h, &o) in dtopo.twin.iter().enumerate() {
            if o == -1 {
                rim.push([disk.triangles[h], head_of(&disk, h) as u32]);
            }
        }
        let ok_disk = cross_field(
            &disk,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                edges: rim.clone(),
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: rim.clone(),
                    zone_width: 1.0,
                    max_pin_jump_degrees: 45.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap();
        assert!(!ok_disk.field.singularities.is_empty());
        assert_eq!(ok_disk.report.zone_pin.as_ref().unwrap().singularities_in_zone, 0);

        let trapped_err = cross_field(
            &disk,
            &CrossFieldOptions {
                sharp_degrees: Some(180.0),
                edges: rim.clone(),
                zone_pin: Some(ZonePinOptions {
                    hard_loop_edges: rim,
                    zone_width: 24.0,
                    max_pin_jump_degrees: 45.0,
                    input_face_of: None,
                }),
                ..CrossFieldOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(trapped_err.code, "model-partial");
        assert!(
            trapped_err.detail_json.contains("\"singularity-in-zone\""),
            "got {}",
            trapped_err.detail_json
        );
    }

    #[test]
    fn determinism_across_runs() {
        let m = uv_sphere(10, 16);
        let a = cross_field(&m, &CrossFieldOptions::default()).unwrap();
        let b = cross_field(&m, &CrossFieldOptions::default()).unwrap();
        assert_eq!(a.field.direction, b.field.direction);
        assert_eq!(a.field.singularities, b.field.singularities);
    }
}
