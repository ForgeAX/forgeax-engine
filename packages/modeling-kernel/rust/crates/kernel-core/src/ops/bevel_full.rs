//! Full-contract manifold edge bevel (`bevel_full`) matching `bevel.ts`, `bevel-region.ts`,
//! and `bevel-shape.ts`:
//! - Per-edge widths & roles, smooth chain grouping, linear-form clamping & uniform floor
//! - Planar region merging across flat partition edges with 2D Hertel-Mehlhorn convex partition
//! - Tangent-plane quarter-circle profiles (`dmath::sin`/`cos`) and 3-/4-sided smooth corner patches
//! - Width-halving loop resolving folded faces and fresh self-intersections (`intersect::face_contacts`)
//! - Exact diagnostic & error reporting (clamped edges, crossings, planarized faces, UV channel note).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use crate::dmath::{cos, sin};
use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, face_centroid, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::rewrite::{
    merge_flags, rewrite_faces_with_parent, triangulate_loop, CornerSource, FaceRewrite,
};
use crate::mesh::{CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_EDGE_ROUND, NONE};
use crate::ops::intersect::{contact_pairs, convex_partition, face_contacts, Contact, P2};
use crate::ops::primitives::Attribution;
use crate::ops::remesh_query::orient2d;

const MAX_SEGMENTS: usize = 64;
const KEEP: f64 = 0.02;
const MIN_SINE: f64 = 0.05;
const SMOOTH_COSINE: f64 = 0.6;
const CONTINUED_COSINE: f64 = 0.98;
const FLAT_COSINE: f64 = 1e-6;
const BENT_TOLERANCE: f64 = 5.0;
const PLANAR_TOLERANCE: f64 = 5.0;
const VALUE_FOLD: f64 = 0.02;
const VALUE_TOLERANCE: f64 = 1e-5;
const STRAIGHT: f64 = 1e-6;
const HIGH_VALENCE: usize = 5;
const MAX_ROUNDS: usize = 16;
const LIST_LIMIT: usize = 16;
const CROSSING_PAIRS: usize = 64;

#[derive(Debug, Clone)]
pub struct PerEdgeBevel {
    pub width: f64,
    pub role: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BevelFullOptions {
    pub width: f64,
    pub segments: usize,
    pub material: Option<i32>,
    pub tolerance: f64,
    pub per_edge: BTreeMap<i32, PerEdgeBevel>,
}

#[derive(Debug, Clone)]
pub struct ClampedEdgeInfo {
    pub from: Vec3,
    pub to: Vec3,
    pub width: f64,
}

#[derive(Debug, Clone)]
pub struct BevelFullReport {
    pub counts: BTreeMap<String, usize>,
    pub created: BTreeMap<String, Vec<i32>>,
    pub requested: f64,
    pub total_edges: usize,
    pub clamped_count: usize,
    pub min_width: f64,
    pub clamped_edges: Vec<ClampedEdgeInfo>,
    pub crossing_total: usize,
    pub crossing_pairs: Vec<[i32; 2]>,
    pub crossing_points: Vec<Vec3>,
    pub planarized_faces: usize,
    pub channels: Vec<&'static str>,
}

#[derive(Debug, Clone)]
pub struct BevelError {
    pub code: &'static str,
    pub message: String,
    pub detail_json: String,
    pub hint: Option<String>,
}

impl BevelError {
    pub(crate) fn from_kernel(err: KernelError) -> Self {
        Self {
            code: err.code.to_modeling_code(),
            message: err.reason,
            detail_json: "{}".to_string(),
            hint: None,
        }
    }
}

fn fmt_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

fn fmt_vec3(v: Vec3) -> String {
    format!("[{},{},{}]", fmt_f64(v[0]), fmt_f64(v[1]), fmt_f64(v[2]))
}

fn fmt_edge_ends(from: Vec3, to: Vec3) -> String {
    format!("{{\"from\":{},\"to\":{}}}", fmt_vec3(from), fmt_vec3(to))
}

fn fmt_edge_ends_list(items: &[(Vec3, Vec3)]) -> String {
    let inner: Vec<String> = items.iter().map(|&(a, b)| fmt_edge_ends(a, b)).collect();
    format!("[{}]", inner.join(","))
}

fn fmt_vec3_list(items: &[Vec3]) -> String {
    let inner: Vec<String> = items.iter().map(|&p| fmt_vec3(p)).collect();
    format!("[{}]", inner.join(","))
}

// ---- bevel-shape.ts -----------------------------------------------------------------------

fn tangent_in(d: Vec3, normal: Vec3) -> Vec3 {
    let n = normalize(normal);
    sub(d, scale(n, dot(d, n)))
}

fn round_profile(
    x: Vec3,
    y: Vec3,
    nx: Vec3,
    ny: Vec3,
    segments: usize,
    chord: Vec3,
) -> (Vec<Vec3>, Option<Vec3>) {
    let straight = || {
        let pts = (0..=segments)
            .map(|i| add(x, scale(sub(y, x), (i as f64) / (segments as f64))))
            .collect();
        (pts, None)
    };
    let span = length(sub(y, x));
    if span == 0.0 {
        return straight();
    }
    let tx = tangent_in(chord, nx);
    let ty = tangent_in(scale(chord, -1.0), ny);
    let a = dot(tx, tx);
    let b = dot(tx, ty);
    let c = dot(ty, ty);
    let denom = a * c - b * b;
    if a < span * span * 1e-12 || c < span * span * 1e-12 || denom <= a * c * 1e-9 {
        return straight();
    }
    let w0 = sub(x, y);
    let d = dot(tx, w0);
    let e = dot(ty, w0);
    let s = (b * e - c * d) / denom;
    let t = (a * e - b * d) / denom;
    if s <= 0.0 || t <= 0.0 {
        return straight();
    }
    let q = scale(add(add(x, scale(tx, s)), add(y, scale(ty, t))), 0.5);
    let leg_x = sub(x, q);
    let leg_y = sub(y, q);
    let mut points = Vec::with_capacity(segments + 1);
    points.push(x);
    for i in 1..segments {
        let phi = (std::f64::consts::PI / 2.0) * ((i as f64) / (segments as f64));
        points.push(add(
            q,
            add(scale(leg_x, 1.0 - sin(phi)), scale(leg_y, 1.0 - cos(phi))),
        ));
    }
    points.push(y);
    (points, Some(add(leg_x, y)))
}

struct PatchTopology {
    interior: usize,
    faces: Vec<Vec<usize>>,
}

fn patch_topology(sides: usize, segments: usize) -> PatchTopology {
    let n = segments;
    let ring_size = sides * n;
    let mut next = ring_size;
    let mut fresh = || {
        let id = next;
        next += 1;
        id
    };
    let ring = |s: isize, i: usize| -> usize {
        ((((s % (sides as isize)) + (sides as isize)) % (sides as isize)) as usize) * n + i
    };
    let at = |s: isize, i: usize| -> usize {
        if i == n {
            ring(s + 1, 0)
        } else {
            ring(s, i)
        }
    };
    let mut faces: Vec<Vec<usize>> = Vec::new();
    let emit_quads = |grid: &[Vec<usize>], size: usize, faces: &mut Vec<Vec<usize>>| {
        for i in 0..size {
            for j in 0..size {
                faces.push(vec![
                    grid[i][j],
                    grid[i + 1][j],
                    grid[i + 1][j + 1],
                    grid[i][j + 1],
                ]);
            }
        }
    };
    if sides == 4 {
        let mut grid = Vec::with_capacity(n + 1);
        for i in 0..=n {
            let mut row = Vec::with_capacity(n + 1);
            for j in 0..=n {
                if j == 0 {
                    row.push(at(0, i));
                } else if i == n {
                    row.push(at(1, j));
                } else if j == n {
                    row.push(at(2, n - i));
                } else if i == 0 {
                    row.push(at(3, n - j));
                } else {
                    row.push(fresh());
                }
            }
            grid.push(row);
        }
        emit_quads(&grid, n, &mut faces);
        return PatchTopology {
            interior: next - ring_size,
            faces,
        };
    }
    let q = n / 2;
    let odd = n % 2 == 1;
    let center = if odd { usize::MAX } else { fresh() };
    let inner: [usize; 3] = [
        if odd {
            if q == 0 { at(0, 0) } else { fresh() }
        } else {
            center
        },
        if odd {
            if q == 0 { at(1, 0) } else { fresh() }
        } else {
            center
        },
        if odd {
            if q == 0 { at(2, 0) } else { fresh() }
        } else {
            center
        },
    ];
    let mut make_curve = |start: usize, end: usize| -> Vec<usize> {
        let mut out = Vec::with_capacity(q + 1);
        out.push(start);
        for _ in 1..q {
            out.push(fresh());
        }
        out.push(end);
        out
    };
    let left: Vec<Vec<usize>> = (0..3)
        .map(|s| make_curve(at(s as isize, q), inner[s]))
        .collect();
    let right: Vec<Vec<usize>> = if odd {
        (0..3)
            .map(|s| make_curve(at(s as isize, q + 1), inner[(s + 1) % 3]))
            .collect()
    } else {
        left.clone()
    };
    if q > 0 {
        for s in 0..3 {
            let left_curve = &left[s];
            let right_curve = &right[(s + 2) % 3];
            let mut grid = Vec::with_capacity(q + 1);
            for i in 0..=q {
                let mut row = Vec::with_capacity(q + 1);
                for j in 0..=q {
                    if j == 0 {
                        row.push(at(s as isize, i));
                    } else if i == q {
                        row.push(left_curve[j]);
                    } else if j == q {
                        row.push(right_curve[i]);
                    } else if i == 0 {
                        row.push(at((s as isize) - 1, n - j));
                    } else {
                        row.push(fresh());
                    }
                }
                grid.push(row);
            }
            emit_quads(&grid, q, &mut faces);
        }
    }
    if odd {
        for s in 0..3 {
            let l = &left[s];
            let r = &right[s];
            for j in 0..q {
                faces.push(vec![l[j], r[j], r[j + 1], l[j + 1]]);
            }
        }
        faces.push(vec![inner[0], inner[1], inner[2]]);
    }
    PatchTopology {
        interior: next - ring_size,
        faces,
    }
}

fn relax_patch(points: &mut [Vec3], fixed: usize, faces: &[Vec<usize>], sweeps: usize) {
    let mut neighbours: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    let mut link = |a: usize, b: usize| {
        if a < fixed {
            return;
        }
        let list = neighbours.entry(a).or_default();
        if !list.contains(&b) {
            list.push(b);
        }
    };
    for face in faces {
        for i in 0..face.len() {
            let a = face[i];
            let b = face[(i + 1) % face.len()];
            link(a, b);
            link(b, a);
        }
    }
    for _ in 0..sweeps {
        for (&i, list) in &neighbours {
            let mut sum = [0.0; 3];
            for &j in list {
                sum = add(sum, points[j]);
            }
            points[i] = scale(sum, 1.0 / (list.len() as f64));
        }
    }
}

fn sphere_fit(ring: &[Vec3], center: Vec3) -> Option<(Vec3, Vec<f64>, f64)> {
    let radii: Vec<f64> = ring.iter().map(|&p| length(sub(p, center))).collect();
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for &r in &radii {
        lo = lo.min(r);
        hi = hi.max(r);
    }
    if !(lo > 0.0) || hi >= lo * 6.0 {
        return None;
    }
    let share = if hi <= lo * 3.0 {
        1.0
    } else {
        (6.0 - hi / lo) / 3.0
    };
    let mut mean_sum = [0.0; 3];
    for &p in ring {
        mean_sum = add(mean_sum, normalize(sub(p, center)));
    }
    let mean = normalize(mean_sum);
    let mut spread = f64::INFINITY;
    for &p in ring {
        spread = spread.min(dot(normalize(sub(p, center)), mean));
    }
    if !(spread > 0.1) {
        return None;
    }
    let spread_share = if spread >= 0.2 {
        1.0
    } else {
        (spread - 0.1) / 0.1
    };
    Some((center, radii, share.min(spread_share)))
}

fn patch_positions(
    sides: usize,
    segments: usize,
    ring_points: &[Vec3],
    topology: &PatchTopology,
    center: Option<Vec3>,
) -> Vec<Vec3> {
    let n = segments;
    let ring_size = ring_points.len();
    let total = ring_size + topology.interior;
    let mut points = Vec::with_capacity(total);
    points.extend_from_slice(ring_points);
    let mut sum = [0.0; 3];
    for &p in ring_points {
        sum = add(sum, p);
    }
    let centroid = scale(sum, 1.0 / (ring_size as f64));
    points.resize(total, centroid);

    if sides == 4 {
        let node = |i: usize, j: usize| -> usize {
            if i < n && j < n {
                topology.faces[i * n + j][0]
            } else if i == n && j < n {
                topology.faces[(n - 1) * n + j][1]
            } else if i < n {
                topology.faces[i * n + (n - 1)][3]
            } else {
                topology.faces[(n - 1) * n + (n - 1)][2]
            }
        };
        for i in 1..n {
            for j in 1..n {
                let u = (i as f64) / (n as f64);
                let v = (j as f64) / (n as f64);
                let p_i0 = points[node(i, 0)];
                let p_in = points[node(i, n)];
                let p_0j = points[node(0, j)];
                let p_nj = points[node(n, j)];
                let p_00 = points[node(0, 0)];
                let p_n0 = points[node(n, 0)];
                let p_0n = points[node(0, n)];
                let p_nn = points[node(n, n)];
                let ruled = add(
                    add(scale(p_i0, 1.0 - v), scale(p_in, v)),
                    add(scale(p_0j, 1.0 - u), scale(p_nj, u)),
                );
                let corners = add(
                    add(
                        scale(p_00, (1.0 - u) * (1.0 - v)),
                        scale(p_n0, u * (1.0 - v)),
                    ),
                    add(scale(p_0n, (1.0 - u) * v), scale(p_nn, u * v)),
                );
                points[node(i, j)] = sub(ruled, corners);
            }
        }
    } else {
        relax_patch(&mut points, ring_size, &topology.faces, 200);
    }

    let Some((sphere_center, radii, share)) = center.and_then(|c| sphere_fit(ring_points, c)) else {
        return points;
    };
    let project_all = |pts: &mut [Vec3]| {
        for i in ring_size..total {
            let p = pts[i];
            let mut weight = 0.0;
            let mut radius = 0.0;
            for (k, &r) in radii.iter().enumerate() {
                let d = sub(p, ring_points[k]);
                let w = 1.0 / (dot(d, d) + 1e-30);
                weight += w;
                radius += w * r;
            }
            let projected = add(
                sphere_center,
                scale(normalize(sub(p, sphere_center)), radius / weight),
            );
            pts[i] = if share == 1.0 {
                projected
            } else {
                add(p, scale(sub(projected, p), share))
            };
        }
    };
    project_all(&mut points);
    if sides == 3 {
        for _ in 0..3 {
            relax_patch(&mut points, ring_size, &topology.faces, 40);
            project_all(&mut points);
        }
    }
    points
}

// ---- bevel-region.ts ----------------------------------------------------------------------

fn corners_match(mesh: &EditMesh, h: i32) -> bool {
    let pairs = [
        (h, mesh.h_next[(h ^ 1) as usize]),
        (mesh.h_next[h as usize], h ^ 1),
    ];
    for ch in CornerChannelKind::ALL {
        if mesh.channels[ch as usize].is_none() {
            continue;
        }
        for (a, b) in pairs {
            match (mesh.corner(ch, a), mesh.corner(ch, b)) {
                (None, None) => {}
                (Some(_), None) | (None, Some(_)) => return false,
                (Some(x), Some(y)) => {
                    for i in 0..x.len() {
                        if (x[i] - y[i]).abs() > VALUE_TOLERANCE as f32 {
                            return false;
                        }
                    }
                }
            }
        }
    }
    true
}

fn region_boundary(mesh: &EditMesh, faces: &[i32], joined: &HashSet<i32>) -> Option<Vec<Vec<i32>>> {
    let mut boundary = Vec::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            if !joined.contains(&(h >> 1)) {
                boundary.push(h);
            }
        }
    }
    let mut visited = HashSet::new();
    let mut starts = HashSet::new();
    let mut loops = Vec::new();
    for &h0 in &boundary {
        if visited.contains(&h0) {
            continue;
        }
        let mut lp = Vec::new();
        let mut h = h0;
        loop {
            let v = mesh.h_vert[h as usize];
            if visited.contains(&h) || starts.contains(&v) || lp.len() > boundary.len() {
                return None;
            }
            visited.insert(h);
            starts.insert(v);
            lp.push(h);
            let mut g = mesh.h_next[h as usize];
            let mut guard = 0usize;
            while joined.contains(&(g >> 1)) {
                if guard > boundary.len() + faces.len() * 8 {
                    return None;
                }
                guard += 1;
                g = mesh.h_next[(g ^ 1) as usize];
            }
            h = g;
            if h == h0 {
                break;
            }
        }
        loops.push(lp);
    }
    if visited.len() == boundary.len() {
        Some(loops)
    } else {
        None
    }
}

fn plane_frame(n: Vec3) -> (Vec3, Vec3) {
    let axis = if n[0].abs() < 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 1.0, 0.0]
    };
    let u = normalize(cross(axis, n));
    (u, cross(n, u))
}

fn project_pts(points: &[Vec3], frame: (Vec3, Vec3)) -> Vec<P2> {
    let (u, w) = frame;
    points.iter().map(|&p| [dot(p, u), dot(p, w)]).collect()
}

fn signed_area_2d(lp: &[P2]) -> f64 {
    let mut a = 0.0;
    for i in 0..lp.len() {
        let p = lp[i];
        let q = lp[(i + 1) % lp.len()];
        a += p[0] * q[1] - q[0] * p[1];
    }
    a * 0.5
}

#[inline]
fn turn_p2(a: P2, b: P2, c: P2) -> f64 {
    orient2d(a[0], a[1], b[0], b[1], c[0], c[1])
}

#[inline]
fn within_2d(a: P2, b: P2, p: P2) -> bool {
    a[0].min(b[0]) <= p[0]
        && p[0] <= a[0].max(b[0])
        && a[1].min(b[1]) <= p[1]
        && p[1] <= a[1].max(b[1])
}

fn meet_2d(a: P2, b: P2, c: P2, d: P2) -> bool {
    let d1 = turn_p2(c, d, a);
    let d2 = turn_p2(c, d, b);
    let d3 = turn_p2(a, b, c);
    let d4 = turn_p2(a, b, d);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
    {
        return true;
    }
    (d1 == 0.0 && within_2d(c, d, a))
        || (d2 == 0.0 && within_2d(c, d, b))
        || (d3 == 0.0 && within_2d(a, b, c))
        || (d4 == 0.0 && within_2d(a, b, d))
}

fn folds_back_2d(p: P2, corner: P2, q: P2) -> bool {
    if turn_p2(p, corner, q) != 0.0 {
        return false;
    }
    (p[0] - corner[0]) * (q[0] - corner[0]) + (p[1] - corner[1]) * (q[1] - corner[1]) > 0.0
}

fn sign_f(v: f64) -> i8 {
    if v > 0.0 {
        1
    } else if v < 0.0 {
        -1
    } else {
        0
    }
}

fn region_holds(loops: &[Vec<P2>], signs: &[i8], min_area: f64) -> bool {
    for (i, lp) in loops.iter().enumerate() {
        let a = signed_area_2d(lp);
        if a.abs() <= min_area || sign_f(a) != signs[i] {
            return false;
        }
    }
    struct Seg {
        lp: usize,
        index: usize,
        a: P2,
        b: P2,
        lo: f64,
        hi: f64,
    }
    let mut segs = Vec::new();
    for (l, lp) in loops.iter().enumerate() {
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            segs.push(Seg {
                lp: l,
                index: i,
                a,
                b,
                lo: a[0].min(b[0]),
                hi: a[0].max(b[0]),
            });
        }
    }
    segs.sort_by(|x, y| x.lo.total_cmp(&y.lo));
    for i in 0..segs.len() {
        let s = &segs[i];
        for t in &segs[i + 1..] {
            if t.lo > s.hi {
                break;
            }
            if s.lp == t.lp {
                let n = loops[s.lp].len();
                let gap = s.index.abs_diff(t.index);
                if gap == 1 || gap == n - 1 {
                    let (first, second) = if (s.index + 1) % n == t.index {
                        (s, t)
                    } else {
                        (t, s)
                    };
                    if n > 2 && folds_back_2d(first.a, first.b, second.b) {
                        return false;
                    }
                    continue;
                }
            }
            if s.a[1].max(s.b[1]) < t.a[1].min(t.b[1]) {
                continue;
            }
            if t.a[1].max(t.b[1]) < s.a[1].min(s.b[1]) {
                continue;
            }
            if meet_2d(s.a, s.b, t.a, t.b) {
                return false;
            }
        }
    }
    true
}

fn near_chord(q: P2, a: P2, b: P2, tolerance: f64) -> bool {
    let ab = [b[0] - a[0], b[1] - a[1]];
    let aq = [q[0] - a[0], q[1] - a[1]];
    let l2 = ab[0] * ab[0] + ab[1] * ab[1];
    let t = ab[0] * aq[0] + ab[1] * aq[1];
    if l2 == 0.0 || t <= 0.0 || t >= l2 {
        return false;
    }
    let off = ab[0] * aq[1] - ab[1] * aq[0];
    off * off <= tolerance * tolerance * l2
}

fn partition_region(loops: &[Vec<P2>], tolerance: f64) -> Result<Vec<Vec<usize>>, KernelError> {
    let mut points: Vec<P2> = Vec::new();
    let mut indexed: Vec<Vec<usize>> = Vec::with_capacity(loops.len());
    for lp in loops {
        let mut idx = Vec::with_capacity(lp.len());
        for &p in lp {
            idx.push(points.len());
            points.push(p);
        }
        indexed.push(idx);
    }
    let mut between: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut essential: Vec<Vec<usize>> = Vec::with_capacity(indexed.len());
    for lp in &indexed {
        let n = lp.len();
        let point_at = |k: isize| -> P2 {
            let idx = ((k % (n as isize)) + (n as isize)) as usize % n;
            points[lp[idx]]
        };
        let bend = |k: isize| -> (f64, bool) {
            let a = point_at(k - 1);
            let b = point_at(k);
            let c = point_at(k + 1);
            let ab = [a[0] - b[0], a[1] - b[1]];
            let cb = [c[0] - b[0], c[1] - b[1]];
            let span = ab[0] * ab[0] + ab[1] * ab[1] + cb[0] * cb[0] + cb[1] * cb[1];
            let turn = if span > 0.0 {
                turn_p2(a, b, c).abs() / span
            } else {
                0.0
            };
            let back = ab[0] * cb[0] + ab[1] * cb[1] >= 0.0;
            (turn, back)
        };
        let mut first = 0usize;
        let mut best_turn = bend(0).0;
        for k in 1..n {
            let t = bend(k as isize).0;
            if t > best_turn {
                best_turn = t;
                first = k;
            }
        }
        let mut kept: Vec<usize> = vec![lp[first]];
        let mut anchor = point_at(first as isize);
        let mut run: Vec<P2> = Vec::new();
        for j in 1..n {
            let k = (first + j) as isize;
            let (t, back) = bend(k);
            let b = point_at(k);
            let next_pt = point_at(k + 1);
            let straight = !back
                && (t <= STRAIGHT
                    || (run.iter().all(|&q| near_chord(q, anchor, next_pt, tolerance))
                        && near_chord(b, anchor, next_pt, tolerance)));
            if straight {
                run.push(b);
                continue;
            }
            kept.push(lp[(k as usize) % n]);
            anchor = b;
            run.clear();
        }
        if kept.len() < 3 {
            essential.push(lp.clone());
            continue;
        }
        let at_set: HashSet<usize> = kept.iter().copied().collect();
        let mut last = *kept.last().unwrap();
        let start = lp.iter().position(|&x| x == kept[0]).unwrap();
        for k in 0..lp.len() {
            let i = lp[(start + k) % lp.len()];
            if at_set.contains(&i) {
                last = i;
            } else {
                between.entry(last).or_default().push(i);
            }
        }
        essential.push(kept);
    }

    let mut next_map: HashMap<usize, usize> = HashMap::new();
    for lp in &essential {
        for k in 0..lp.len() {
            next_map.insert(lp[k], lp[(k + 1) % lp.len()]);
        }
    }
    let outer = essential
        .iter()
        .position(|lp| {
            let pts: Vec<P2> = lp.iter().map(|&i| points[i]).collect();
            signed_area_2d(&pts) > 0.0
        })
        .ok_or_else(|| {
            KernelError::degenerate("region", "every face the bevel writes is a simple polygon")
        })?;
    let holes: Vec<Vec<usize>> = essential
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != outer)
        .map(|(_, lp)| lp.clone())
        .collect();
    let pieces = convex_partition(&points, &essential[outer], &holes)?;
    let mut out = Vec::with_capacity(pieces.len());
    for piece in pieces {
        let mut expanded = Vec::with_capacity(piece.len());
        for (k, &i) in piece.iter().enumerate() {
            expanded.push(i);
            let nxt = piece[(k + 1) % piece.len()];
            if next_map.get(&i).copied() == Some(nxt) {
                if let Some(mid) = between.get(&i) {
                    expanded.extend_from_slice(mid);
                }
            }
        }
        out.push(expanded);
    }
    Ok(out)
}

// ---- bevel.ts core data structures --------------------------------------------------------

type NodeId = usize;

#[derive(Clone)]
struct Linear {
    base: Vec3,
    terms: Vec<(i32, Vec3)>,
}

impl Linear {
    fn constant(base: Vec3) -> Self {
        Self {
            base,
            terms: Vec::new(),
        }
    }

    fn from_terms(base: Vec3, items: impl IntoIterator<Item = (i32, Vec3)>) -> Self {
        let mut terms: Vec<(i32, Vec3)> = Vec::new();
        for (e, t) in items {
            if let Some((_, existing)) = terms.iter_mut().find(|(k, _)| *k == e) {
                *existing = add(*existing, t);
            } else {
                terms.push((e, t));
            }
        }
        Self { base, terms }
    }

    fn eval(&self, widths: &BTreeMap<i32, f64>) -> Vec3 {
        let mut p = self.base;
        for &(e, t) in &self.terms {
            let w = widths.get(&e).copied().unwrap_or(0.0);
            p = add(p, scale(t, w));
        }
        p
    }
}

#[derive(Clone)]
struct NodeData {
    id: i32,
    pos: Vec3,
    lin: Option<Linear>,
    vertex: Option<i32>,
    along: Option<(i32, i32)>,
}

#[derive(Default)]
struct NodeArena {
    nodes: Vec<NodeData>,
    fixed_map: HashMap<i32, NodeId>,
}

impl NodeArena {
    fn add_node(&mut self, data: NodeData) -> NodeId {
        let id = self.nodes.len();
        self.nodes.push(data);
        id
    }

    fn fixed(&mut self, mesh: &EditMesh, v: i32) -> NodeId {
        if let Some(&nid) = self.fixed_map.get(&v) {
            return nid;
        }
        let p = mesh.position(v);
        let nid = self.add_node(NodeData {
            id: v,
            pos: p,
            lin: Some(Linear::constant(p)),
            vertex: Some(v),
            along: None,
        });
        self.fixed_map.insert(v, nid);
        nid
    }
}

#[derive(Clone, Copy)]
enum Link {
    Edge(i32),
    Face(usize),
}

#[derive(Clone)]
struct Profile {
    half: i32,
    nodes: Vec<NodeId>,
    halves: Vec<i32>,
    plane: Option<i32>,
    center: Option<Vec3>,
}

struct Fan {
    v: i32,
    halves: Vec<i32>,
    closed: bool,
    bevelled: Vec<bool>,
    slots: usize,
    slot_faces: Vec<i32>,
    faces: Vec<i32>,
    smooth: Vec<(i32, i32)>,
    dissolve: Vec<i32>,
    point: Vec<Option<NodeId>>,
    corner: Vec<Option<NodeId>>,
    nodes: Vec<NodeId>,
    links: Vec<Link>,
    chains: BTreeMap<i32, Vec<NodeId>>,
}

struct Region {
    faces: Vec<i32>,
    loops: Vec<Vec<(NodeId, i32)>>,
    frame: (Vec3, Vec3),
    signs: Vec<i8>,
    terms: BTreeSet<i32>,
    sound: bool,
}

#[inline]
fn unit_dir(a: Vec3, b: Vec3) -> Vec3 {
    normalize(sub(b, a))
}

fn face_normal_newell(mesh: &EditMesh, f: i32) -> Vec3 {
    let pts: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    normalize(newell(&pts))
}

fn edge_ends(mesh: &EditMesh, e: i32) -> (Vec3, Vec3) {
    let [a, b] = mesh.edge_vertices(e);
    (mesh.position(a), mesh.position(b))
}

fn attr_key(mesh: &EditMesh, f: i32) -> (i32, i32, i32, u8, Vec<u32>) {
    let fu = f as usize;
    let w = mesh.tag_words;
    let tags = mesh.f_tags[fu * w..(fu + 1) * w].to_vec();
    (
        mesh.f_material[fu],
        mesh.f_label[fu],
        mesh.f_role[fu],
        mesh.f_flags[fu],
        tags,
    )
}

fn walk_fan(mesh: &EditMesh, outgoing: &[i32]) -> Option<(Vec<i32>, bool)> {
    let open = outgoing
        .iter()
        .copied()
        .find(|&o| mesh.h_face[(o ^ 1) as usize] == NONE);
    let start = open.unwrap_or(outgoing[0]);
    let mut halves = vec![start];
    let mut o = start;
    while mesh.h_face[o as usize] != NONE {
        let next = mesh.h_prev[o as usize] ^ 1;
        if next == start {
            break;
        }
        if halves.len() >= outgoing.len() {
            return None;
        }
        halves.push(next);
        o = next;
    }
    if halves.len() != outgoing.len() {
        return None;
    }
    Some((halves, open.is_none()))
}

fn dedupe_vec<T: PartialEq + Copy>(items: &[T]) -> Vec<T> {
    let mut out: Vec<T> = Vec::with_capacity(items.len());
    for &item in items {
        if out.last() != Some(&item) {
            out.push(item);
        }
    }
    while out.len() > 1 && out[0] == *out.last().unwrap() {
        out.pop();
    }
    out
}

fn mean_forms(forms: &[Vec<(i32, f64)>]) -> Vec<(i32, f64)> {
    let mut out: Vec<(i32, f64)> = Vec::new();
    let inv = forms.len() as f64;
    for form in forms {
        for &(e, c) in form {
            if let Some((_, existing)) = out.iter_mut().find(|(k, _)| *k == e) {
                *existing += c / inv;
            } else {
                out.push((e, c / inv));
            }
        }
    }
    out
}

fn loop_area(points: &[Vec3]) -> f64 {
    length(newell(points)) * 0.5
}

fn is_simple_poly(points: &[Vec3], tolerance: f64) -> bool {
    loop_area(points) > tolerance * tolerance && triangulate_loop(points).is_some()
}

fn merge_flat(
    mesh: &EditMesh,
    all: &[i32],
    closed: bool,
    selected: &HashSet<i32>,
    normals: &mut HashMap<i32, Vec3>,
    reach: f64,
    tolerance: f64,
) -> (Vec<i32>, Vec<Vec<i32>>, Vec<Vec<i32>>) {
    let m = all.len();
    let bevelled: Vec<bool> = all.iter().map(|&h| selected.contains(&(h >> 1))).collect();
    let face_of = |i: usize| mesh.h_face[all[i] as usize];
    let single = || {
        (
            all.to_vec(),
            (0..m).map(|i| vec![face_of(i)]).collect::<Vec<_>>(),
            (0..m).map(|_| Vec::new()).collect::<Vec<_>>(),
        )
    };
    if !closed || bevelled.iter().filter(|&&b| b).count() < 2 {
        return single();
    }
    let mut get_n = |f: i32| -> Vec3 {
        *normals
            .entry(f)
            .or_insert_with(|| face_normal_newell(mesh, f))
    };
    let mut bent = vec![false; m];
    let mut flat = vec![false; m];
    for i in 0..m {
        let h = all[i];
        if bevelled[i] || mesh.e_flags[(h >> 1) as usize] != 0 {
            continue;
        }
        let a = mesh.h_face[h as usize];
        let b = mesh.h_face[(h ^ 1) as usize];
        if a == NONE || b == NONE || a == b || attr_key(mesh, a) != attr_key(mesh, b) {
            continue;
        }
        let c = dot(get_n(a), get_n(b));
        if c <= 1.0 - FLAT_COSINE {
            bent[i] = true;
            let bend = (2.0 * (1.0 - c)).max(0.0).sqrt();
            if bend * reach > tolerance * BENT_TOLERANCE {
                continue;
            }
        }
        flat[i] = corners_match(mesh, h);
    }
    let mut merged = vec![false; m];
    let start = bevelled.iter().position(|&b| b).unwrap();
    let mut run = Vec::new();
    for k in 1..=m {
        let i = (start + k) % m;
        if !bevelled[i] {
            run.push(i);
            continue;
        }
        if !run.is_empty() && run.iter().all(|&j| flat[j]) {
            for &j in &run {
                merged[j] = true;
            }
        }
        run.clear();
    }
    if !merged.iter().any(|&b| b) {
        return single();
    }
    let mut halves = Vec::new();
    let mut groups = Vec::new();
    let mut flats = Vec::new();
    for i in 0..m {
        if merged[i] {
            continue;
        }
        halves.push(all[i]);
        let mut group = vec![face_of(i)];
        let mut fl = Vec::new();
        let mut j = (i + 1) % m;
        while merged[j] {
            group.push(face_of(j));
            if !bent[j] {
                fl.push(all[j]);
            }
            j = (j + 1) % m;
        }
        groups.push(group);
        flats.push(fl);
    }
    (halves, groups, flats)
}

fn flat_ends(
    mesh: &EditMesh,
    v: i32,
    flats: &[Vec<i32>],
    corner: &[Option<NodeId>],
    arena: &NodeArena,
) -> Vec<i32> {
    let mut dissolve = Vec::new();
    let p = mesh.position(v);
    for (i, run) in flats.iter().enumerate() {
        let Some(cid) = corner.get(i).copied().flatten() else {
            continue;
        };
        let Some(lin) = &arena.nodes[cid].lin else {
            continue;
        };
        let mut d = [0.0; 3];
        for &(_, t) in &lin.terms {
            d = add(d, t);
        }
        let dir = normalize(d);
        for &h in run {
            let t = unit_dir(p, mesh.position(mesh.h_vert[(h ^ 1) as usize]));
            let on = dot(dir, t) > 0.0 && length(cross(dir, t)) < 1e-9;
            if !on {
                dissolve.push(h >> 1);
            }
        }
    }
    dissolve
}

#[allow(clippy::too_many_arguments)]
fn build_fan(
    mesh: &EditMesh,
    v: i32,
    walked: (Vec<i32>, bool),
    selected: &HashSet<i32>,
    normals: &mut HashMap<i32, Vec3>,
    arena: &mut NodeArena,
    requested: &impl Fn(i32) -> f64,
    tolerance: f64,
) -> Result<Fan, BevelError> {
    let (all_halves, closed) = walked;
    let mut reach = 0.0f64;
    for &h in &all_halves {
        if selected.contains(&(h >> 1)) {
            reach = reach.max(requested(h >> 1));
        }
    }
    let (halves, groups, flats) =
        merge_flat(mesh, &all_halves, closed, selected, normals, reach, tolerance);

    let slide_val = |form: &[(i32, f64)]| -> f64 {
        let mut s = 0.0;
        for &(e, c) in form {
            s += c * requested(e);
        }
        s
    };

    let m = halves.len();
    let slots = if closed { m } else { m - 1 };
    let bevelled: Vec<bool> = halves.iter().map(|&h| selected.contains(&(h >> 1))).collect();
    let p = mesh.position(v);
    let far = |i: usize| mesh.position(mesh.h_vert[(halves[i] ^ 1) as usize]);
    let face_at = |i: usize| mesh.h_face[halves[i % m] as usize];
    let edge_of = |i: usize| halves[i % m] >> 1;
    let mut get_n = |f: i32| -> Vec3 {
        *normals
            .entry(f)
            .or_insert_with(|| face_normal_newell(mesh, f))
    };
    let inward_with = |i: usize, outgoing: bool, fnrm: Vec3| -> Vec3 {
        let d = if outgoing {
            unit_dir(p, far(i))
        } else {
            unit_dir(far((i + 1) % m), p)
        };
        normalize(cross(fnrm, d))
    };

    let mut corner: Vec<Option<NodeId>> = Vec::with_capacity(slots);
    let mut smooth: Vec<(i32, i32)> = Vec::new();
    for i in 0..slots {
        if !(bevelled[i] && bevelled[(i + 1) % m]) {
            corner.push(None);
            continue;
        }
        let fnrm = get_n(face_at(i));
        let io = inward_with(i, true, fnrm);
        let ii = inward_with(i, false, fnrm);
        let c = dot(io, ii);
        let det = 1.0 - c * c;
        if det < 1e-6 && c < 0.0 {
            return Err(BevelError {
                code: "model-degenerate",
                message: "no face folds back on itself at a bevelled corner".to_string(),
                detail_json: format!("{{\"vertex\":{},\"face\":{}}}", fmt_vec3(p), face_at(i)),
                hint: None,
            });
        }
        let terms = if det < 1e-6 {
            vec![(edge_of(i), scale(io, 0.5)), (edge_of(i + 1), scale(ii, 0.5))]
        } else {
            vec![
                (edge_of(i), scale(sub(io, scale(ii, c)), 1.0 / det)),
                (edge_of(i + 1), scale(sub(ii, scale(io, c)), 1.0 / det)),
            ]
        };
        let nid = arena.add_node(NodeData {
            id: NONE,
            pos: p,
            lin: Some(Linear::from_terms(p, terms)),
            vertex: None,
            along: None,
        });
        corner.push(Some(nid));
        if c > SMOOTH_COSINE {
            smooth.push((edge_of(i), edge_of(i + 1)));
        }
    }

    let mut distance: Vec<Option<Vec<(i32, f64)>>> = Vec::with_capacity(m);
    for i in 0..m {
        if bevelled[i] {
            distance.push(None);
            continue;
        }
        let t = unit_dir(p, far(i));
        let mut cands: Vec<Vec<(i32, f64)>> = Vec::new();
        let before = (i + m - 1) % m;
        if (closed || i >= 1) && bevelled[before] {
            let fnrm = get_n(face_at(before));
            let s = dot(t, inward_with(before, true, fnrm));
            if s > MIN_SINE {
                cands.push(vec![(edge_of(before), 1.0 / s)]);
            }
        }
        if i < slots && bevelled[(i + 1) % m] {
            let fnrm = get_n(face_at(i));
            let s = dot(t, inward_with(i, false, fnrm));
            if s > MIN_SINE {
                cands.push(vec![(edge_of(i + 1), 1.0 / s)]);
            }
        }
        distance.push(if cands.is_empty() {
            None
        } else {
            Some(mean_forms(&cands))
        });
    }

    if closed && m > 2 {
        for i in 0..m {
            if bevelled[i] || distance[i].is_some() {
                continue;
            }
            let t = unit_dir(p, far(i));
            let mut continued: Vec<Vec<(i32, f64)>> = Vec::new();
            let mut run_forms: Vec<Vec<(i32, f64)>> = Vec::new();
            for step in [1isize, -1isize] {
                let mut crossed = Vec::new();
                let mut reached = false;
                let mut j = (i as isize) + step;
                for _ in 0..m {
                    let at = (((j % (m as isize)) + (m as isize)) % (m as isize)) as usize;
                    let slot = if step > 0 { (at + m - 1) % m } else { at };
                    crossed.push(face_at(slot));
                    if bevelled[at] {
                        let plane = get_n(face_at(slot));
                        let s = dot(t, inward_with(slot, step < 0, plane));
                        if s > MIN_SINE
                            && crossed
                                .iter()
                                .all(|&cf| dot(get_n(cf), plane) >= CONTINUED_COSINE)
                        {
                            continued.push(vec![(edge_of(at), 1.0 / s)]);
                        }
                        break;
                    }
                    if let Some(d) = &distance[at] {
                        if !reached {
                            run_forms.push(d.clone());
                            reached = true;
                        }
                    }
                    j += step;
                }
            }
            let bevels: Vec<i32> = halves
                .iter()
                .enumerate()
                .filter(|&(j, _)| bevelled[j])
                .map(|(_, &h)| h >> 1)
                .collect();
            let like = if !run_forms.is_empty() {
                mean_forms(&run_forms)
            } else {
                let inv = 1.0 / (bevels.len() as f64);
                bevels.into_iter().map(|e| (e, inv)).collect()
            };
            let room = length(sub(far(i), p)) * (1.0 - KEEP);
            let crossing = if !continued.is_empty() {
                Some(mean_forms(&continued))
            } else {
                None
            };
            distance[i] = match crossing {
                Some(cr) if slide_val(&like) > room && slide_val(&cr) <= room => Some(cr),
                _ => Some(like),
            };
        }
    }

    let kept = arena.fixed(mesh, v);
    let mut point: Vec<Option<NodeId>> = Vec::with_capacity(m);
    for (i, &h) in halves.iter().enumerate() {
        if bevelled[i] {
            point.push(None);
            continue;
        }
        let Some(d) = &distance[i] else {
            point.push(Some(kept));
            continue;
        };
        let t = unit_dir(p, far(i));
        let terms: Vec<(i32, Vec3)> = d.iter().map(|&(e, c)| (e, scale(t, c))).collect();
        let nid = arena.add_node(NodeData {
            id: NONE,
            pos: p,
            lin: Some(Linear::from_terms(p, terms)),
            vertex: None,
            along: Some((v, mesh.h_vert[(h ^ 1) as usize])),
        });
        point.push(Some(nid));
    }

    let mut chains: BTreeMap<i32, Vec<NodeId>> = BTreeMap::new();
    for i in 0..slots {
        let j = (i + 1) % m;
        let chain = if bevelled[i] && bevelled[j] {
            vec![corner[i].unwrap()]
        } else if bevelled[i] {
            vec![point[j].unwrap()]
        } else if bevelled[j] {
            vec![point[i].unwrap()]
        } else if closed {
            vec![point[j].unwrap(), point[i].unwrap()]
        } else {
            vec![point[j].unwrap(), kept, point[i].unwrap()]
        };
        let nodes = dedupe_vec(&chain);
        for &f in &groups[i] {
            chains.insert(f, nodes.clone());
        }
    }
    let slot_faces: Vec<i32> = (0..slots).map(face_at).collect();
    let faces: Vec<i32> = groups[..slots].iter().flat_map(|g| g.iter().copied()).collect();
    let dissolve = flat_ends(mesh, v, &flats, &corner, arena);
    Ok(Fan {
        v,
        halves,
        closed,
        bevelled,
        slots,
        slot_faces,
        faces,
        smooth,
        dissolve,
        point,
        corner,
        nodes: Vec::new(),
        links: Vec::new(),
        chains,
    })
}

fn link_fan(
    fan: &mut Fan,
    n: usize,
    profiles: &mut BTreeMap<(i32, i32), Profile>,
    arena: &mut NodeArena,
) {
    enum Item {
        Node(NodeId),
        Link(Link),
    }
    let m = fan.halves.len();
    let mut items: Vec<Item> = Vec::new();
    for i in 0..m {
        let h = fan.halves[i];
        if fan.bevelled[i] {
            items.push(Item::Link(Link::Edge(h)));
        } else {
            items.push(Item::Node(fan.point[i].unwrap()));
        }
        if i >= fan.slots {
            continue;
        }
        let j = (i + 1) % m;
        if fan.bevelled[i] && fan.bevelled[j] {
            items.push(Item::Node(fan.corner[i].unwrap()));
        } else if !fan.bevelled[i] && !fan.bevelled[j] {
            items.push(Item::Link(Link::Face(i)));
        }
    }
    if fan.closed {
        if let Some(first) = items.iter().position(|it| matches!(it, Item::Node(_))) {
            items.rotate_left(first);
        }
    }
    fan.nodes.clear();
    fan.links.clear();
    for it in items {
        match it {
            Item::Node(nid) => fan.nodes.push(nid),
            Item::Link(l) => fan.links.push(l),
        }
    }
    let k = fan.nodes.len();
    for j in 0..fan.links.len() {
        let Link::Edge(half) = fan.links[j] else {
            continue;
        };
        let x = fan.nodes[j];
        let y = fan.nodes[(j + 1) % k];
        let e = half >> 1;
        let other = if fan.closed && k == 2 {
            Some(fan.links[1 - j])
        } else {
            None
        };
        let shared = match other {
            Some(Link::Edge(oh)) => profiles.get(&(fan.v, oh >> 1)).cloned(),
            _ => None,
        };
        if let Some(sh) = shared {
            let mut rev = sh.nodes.clone();
            rev.reverse();
            profiles.insert(
                (fan.v, e),
                Profile {
                    half,
                    nodes: rev,
                    halves: sh.halves,
                    plane: sh.plane,
                    center: sh.center,
                },
            );
            continue;
        }
        let nodes = if x == y {
            vec![x; n + 1]
        } else {
            let xpos = arena.nodes[x].pos;
            let mut v = Vec::with_capacity(n + 1);
            v.push(x);
            for _ in 1..n {
                v.push(arena.add_node(NodeData {
                    id: NONE,
                    pos: xpos,
                    lin: None,
                    vertex: None,
                    along: None,
                }));
            }
            v.push(y);
            v
        };
        let halves = match other {
            Some(Link::Edge(oh)) => vec![half, oh],
            _ => vec![half],
        };
        let plane = match other {
            Some(Link::Face(slot)) => Some(fan.slot_faces[slot]),
            _ => None,
        };
        if let Some(pf) = plane {
            if n > 1 {
                if let Some(chain) = fan.chains.get(&pf).cloned() {
                    let mut interior: Vec<NodeId> = nodes[1..nodes.len() - 1].to_vec();
                    if chain[0] != x {
                        interior.reverse();
                    }
                    let mut next_chain = Vec::with_capacity(interior.len() + 2);
                    next_chain.push(chain[0]);
                    next_chain.extend(interior);
                    next_chain.push(*chain.last().unwrap());
                    fan.chains.insert(pf, next_chain);
                }
            }
        }
        profiles.insert(
            (fan.v, e),
            Profile {
                half,
                nodes,
                halves,
                plane,
                center: None,
            },
        );
    }
}

#[inline]
fn cross2(a: P2, b: P2) -> f64 {
    a[0] * b[1] - a[1] * b[0]
}

#[inline]
fn dot2(a: P2, b: P2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

fn same_value_map(
    mesh: &EditMesh,
    a: i32,
    b: i32,
    normals: &mut HashMap<i32, Vec3>,
) -> bool {
    let any_ch = CornerChannelKind::ALL
        .iter()
        .any(|&c| mesh.channels[c as usize].is_some());
    if !any_ch {
        return true;
    }
    let na = *normals
        .entry(a)
        .or_insert_with(|| face_normal_newell(mesh, a));
    let frame = plane_frame(na);
    let corners_of = |f: i32| -> Vec<(i32, P2)> {
        let hs = mesh.face_halves(f);
        let pts: Vec<Vec3> = hs.iter().map(|&h| mesh.position(mesh.h_vert[h as usize])).collect();
        let proj = project_pts(&pts, frame);
        hs.into_iter().zip(proj).collect()
    };
    let area2 = |lp: &[P2]| -> f64 {
        let mut s = 0.0;
        for i in 0..lp.len() {
            s += cross2(lp[i], lp[(i + 1) % lp.len()]);
        }
        s.abs()
    };
    let ca = corners_of(a);
    let cb = corners_of(b);
    let pa: Vec<P2> = ca.iter().map(|&(_, p)| p).collect();
    let pb: Vec<P2> = cb.iter().map(|&(_, p)| p).collect();
    let (base, other) = if area2(&pb) > area2(&pa) {
        (cb, ca)
    } else {
        (ca, cb)
    };
    let o = base[0];
    let rel = |c: (i32, P2)| -> P2 { [c.1[0] - o.1[0], c.1[1] - o.1[1]] };
    let mut x = base[0];
    let mut best_x = dot2(rel(x), rel(x));
    for &c in &base[1..] {
        let s = dot2(rel(c), rel(c));
        if s > best_x {
            best_x = s;
            x = c;
        }
    }
    let rx = rel(x);
    let mut y = base[0];
    let mut best_y = cross2(rx, rel(y)).abs();
    for &c in &base[1..] {
        let s = cross2(rx, rel(c)).abs();
        if s > best_y {
            best_y = s;
            y = c;
        }
    }
    let ry = rel(y);
    let det = cross2(rx, ry);
    if det == 0.0 {
        return true;
    }
    for ch in CornerChannelKind::ALL {
        if mesh.channels[ch as usize].is_none() {
            continue;
        }
        let uv = |c: (i32, P2)| -> Option<P2> {
            let v = mesh.corner(ch, c.0)?;
            if v.len() != 2 {
                return None;
            }
            Some([v[0] as f64, v[1] as f64])
        };
        let (Some(uo), Some(ux), Some(uy)) = (uv(o), uv(x), uv(y)) else {
            continue;
        };
        let mut own = Vec::with_capacity(other.len());
        let mut all_ok = true;
        for &c in &other {
            match uv(c) {
                Some(v) => own.push(v),
                None => {
                    all_ok = false;
                    break;
                }
            }
        }
        if !all_ok {
            continue;
        }
        let mut longest = 0.0f64;
        for i in 0..own.len() {
            let p = own[i];
            let q = own[(i + 1) % own.len()];
            let d = [q[0] - p[0], q[1] - p[1]];
            longest = longest.max(dot2(d, d).sqrt());
        }
        if longest == 0.0 {
            continue;
        }
        let width = area2(&own) / longest;
        for (k, &c) in other.iter().enumerate() {
            let rc = rel(c);
            let s = cross2(rc, ry) / det;
            let t = cross2(rx, rc) / det;
            let v = own[k];
            let off0 = uo[0] + s * (ux[0] - uo[0]) + t * (uy[0] - uo[0]) - v[0];
            let off1 = uo[1] + s * (ux[1] - uo[1]) + t * (uy[1] - uo[1]) - v[1];
            if (off0 * off0 + off1 * off1).sqrt() > width * VALUE_FOLD {
                return false;
            }
        }
    }
    true
}

fn planar_regions(
    mesh: &EditMesh,
    touched: &[i32],
    joined: &mut HashSet<i32>,
    fans: &BTreeMap<i32, Fan>,
    arena: &mut NodeArena,
    normals: &mut HashMap<i32, Vec3>,
    tolerance: f64,
) -> Vec<Region> {
    let mut root: HashMap<i32, i32> = touched.iter().map(|&f| (f, f)).collect();
    let find = |root: &mut HashMap<i32, i32>, f: i32| -> i32 {
        let mut r = f;
        while root[&r] != r {
            r = root[&r];
        }
        root.insert(f, r);
        r
    };
    let mut members: HashMap<i32, Vec<i32>> = touched
        .iter()
        .map(|&f| (f, mesh.face_vertices(f)))
        .collect();
    let mut joined_sorted: Vec<i32> = joined.iter().copied().collect();
    joined_sorted.sort_unstable();
    for e in joined_sorted {
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        let a = find(&mut root, fa);
        let b = find(&mut root, fb);
        if a == b {
            continue;
        }
        let (keep, join) = if a < b { (a, b) } else { (b, a) };
        let mut verts = members.get(&keep).cloned().unwrap_or_default();
        if let Some(jv) = members.get(&join) {
            verts.extend_from_slice(jv);
        }
        let nk = *normals
            .entry(keep)
            .or_insert_with(|| face_normal_newell(mesh, keep));
        let origin = mesh.position(mesh.face_vertices(keep)[0]);
        let is_flat = verts
            .iter()
            .all(|&v| dot(sub(mesh.position(v), origin), nk).abs() <= tolerance * PLANAR_TOLERANCE);
        if !is_flat || !same_value_map(mesh, fa, fb, normals) {
            joined.remove(&e);
            continue;
        }
        root.insert(join, keep);
        members.insert(keep, verts);
    }
    let mut groups: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &f in touched {
        let r = find(&mut root, f);
        groups.entry(r).or_default().push(f);
    }
    let mut regions = Vec::new();
    for faces in groups.into_values() {
        if faces.len() < 2 {
            continue;
        }
        let Some(boundary) = region_boundary(mesh, &faces, joined) else {
            for &f in &faces {
                for h in mesh.face_halves(f) {
                    joined.remove(&(h >> 1));
                }
            }
            continue;
        };
        let n0 = *normals
            .entry(faces[0])
            .or_insert_with(|| face_normal_newell(mesh, faces[0]));
        let frame = plane_frame(n0);
        let mut loops: Vec<Vec<(NodeId, i32)>> = Vec::with_capacity(boundary.len());
        for lp in &boundary {
            let mut out_lp = Vec::new();
            for &h in lp {
                let f = mesh.h_face[h as usize];
                let v = mesh.h_vert[h as usize];
                let chain = fans
                    .get(&v)
                    .and_then(|fan| fan.chains.get(&f).cloned())
                    .unwrap_or_else(|| vec![arena.fixed(mesh, v)]);
                for nid in chain {
                    out_lp.push((nid, h));
                }
            }
            loops.push(out_lp);
        }
        let original: Vec<Vec<P2>> = boundary
            .iter()
            .map(|lp| {
                let pts: Vec<Vec3> = lp
                    .iter()
                    .map(|&h| mesh.position(mesh.h_vert[h as usize]))
                    .collect();
                project_pts(&pts, frame)
            })
            .collect();
        let signs: Vec<i8> = original.iter().map(|lp| sign_f(signed_area_2d(lp))).collect();
        let mut terms = BTreeSet::new();
        for lp in &loops {
            for &(nid, _) in lp {
                if let Some(lin) = &arena.nodes[nid].lin {
                    for &(e, _) in &lin.terms {
                        terms.insert(e);
                    }
                }
            }
        }
        let sound = region_holds(&original, &signs, tolerance * tolerance);
        regions.push(Region {
            faces,
            loops,
            frame,
            signs,
            terms,
            sound,
        });
    }
    regions
}

fn build_chains(edges: &[i32], pairs: &[(i32, i32)]) -> HashMap<i32, Vec<i32>> {
    let mut root: HashMap<i32, i32> = edges.iter().map(|&e| (e, e)).collect();
    let find = |root: &mut HashMap<i32, i32>, e: i32| -> i32 {
        let mut r = e;
        while root[&r] != r {
            r = root[&r];
        }
        root.insert(e, r);
        r
    };
    for &(a, b) in pairs {
        let ra = find(&mut root, a);
        let rb = find(&mut root, b);
        if ra != rb {
            root.insert(ra.max(rb), ra.min(rb));
        }
    }
    let mut members: HashMap<i32, Vec<i32>> = HashMap::new();
    for &e in edges {
        let r = find(&mut root, e);
        members.entry(r).or_default().push(e);
    }
    edges
        .iter()
        .map(|&e| {
            let r = find(&mut root, e);
            (e, members[&r].clone())
        })
        .collect()
}

fn even_chord(
    x: &NodeData,
    y: &NodeData,
    e: i32,
    widths: &BTreeMap<i32, f64>,
) -> Option<Vec3> {
    let w = widths.get(&e).copied()?;
    let (Some(lx), Some(ly)) = (&x.lin, &y.lin) else {
        return None;
    };
    let uneven = |lin: &Linear| {
        lin.terms
            .iter()
            .any(|(k, _)| widths.get(k).copied().unwrap_or(0.0) != w)
    };
    if !uneven(lx) && !uneven(ly) {
        return None;
    }
    let mut even: BTreeMap<i32, f64> = widths.keys().map(|&k| (k, w)).collect();
    for &(k, _) in lx.terms.iter().chain(ly.terms.iter()) {
        even.insert(k, w);
    }
    Some(sub(ly.eval(&even), lx.eval(&even)))
}

fn end_profiles(
    mesh: &EditMesh,
    e: i32,
    profiles: &BTreeMap<(i32, i32), Profile>,
) -> (Vec<NodeId>, Vec<NodeId>) {
    let [a, b] = mesh.edge_vertices(e);
    let mut pa = profiles[&(a, e)].nodes.clone();
    pa.reverse();
    let pb = profiles[&(b, e)].nodes.clone();
    (pa, pb)
}

fn strip_loops(
    mesh: &EditMesh,
    e: i32,
    n: usize,
    profiles: &BTreeMap<(i32, i32), Profile>,
) -> Vec<[NodeId; 4]> {
    let (pa, pb) = end_profiles(mesh, e, profiles);
    let mut loops = Vec::with_capacity(n);
    for i in 0..n {
        loops.push([pb[i], pa[i], pa[i + 1], pb[i + 1]]);
    }
    loops
}

fn cap_faces(
    fan: &Fan,
    n: usize,
    profiles: &BTreeMap<(i32, i32), Profile>,
    arena: &mut NodeArena,
) -> Vec<Vec<NodeId>> {
    let k = fan.nodes.len();
    let mut ring: Vec<NodeId> = Vec::new();
    for (j, link) in fan.links.iter().enumerate() {
        match *link {
            Link::Face(_) => {
                ring.push(fan.nodes[j]);
            }
            Link::Edge(h) => {
                let pnodes = &profiles[&(fan.v, h >> 1)].nodes;
                ring.extend_from_slice(&pnodes[..pnodes.len() - 1]);
            }
        }
    }
    let patterned = n > 1
        && (k == 3 || k == 4)
        && fan.links.iter().all(|l| matches!(l, Link::Edge(_)));
    if !patterned {
        return vec![ring];
    }
    let topo = patch_topology(k, n);
    let mut center_sum = [0.0; 3];
    let mut all_centers = true;
    for link in &fan.links {
        if let Link::Edge(h) = *link {
            if let Some(c) = profiles[&(fan.v, h >> 1)].center {
                center_sum = add(center_sum, c);
            } else {
                all_centers = false;
                break;
            }
        }
    }
    let center = if all_centers {
        Some(scale(center_sum, 1.0 / (fan.links.len() as f64)))
    } else {
        None
    };
    let ring_pts: Vec<Vec3> = ring.iter().map(|&nid| arena.nodes[nid].pos).collect();
    let positions = patch_positions(k, n, &ring_pts, &topo, center);
    let mut nodes = ring.clone();
    for &p in &positions[ring.len()..] {
        nodes.push(arena.add_node(NodeData {
            id: NONE,
            pos: p,
            lin: None,
            vertex: None,
            along: None,
        }));
    }
    topo.faces
        .into_iter()
        .map(|f| f.into_iter().map(|i| nodes[i]).collect())
        .collect()
}

fn corner_source(mesh: &EditMesh, h: i32, node: &NodeData) -> CornerSource {
    let next = mesh.h_next[h as usize];
    let prev = mesh.h_prev[h as usize];
    let o = mesh.position(mesh.h_vert[h as usize]);
    let e1 = sub(mesh.position(mesh.h_vert[next as usize]), o);
    let e2 = sub(mesh.position(mesh.h_vert[prev as usize]), o);
    let d = sub(node.pos, o);
    let a = dot(e1, e1);
    let b = dot(e1, e2);
    let c = dot(e2, e2);
    let det = a * c - b * b;
    if det <= a * c * 1e-12 {
        return CornerSource::from_corner(node.id, h);
    }
    let alpha = (dot(d, e1) * c - dot(d, e2) * b) / det;
    let beta = (dot(d, e2) * a - dot(d, e1) * b) / det;
    CornerSource::from_weights(
        node.id,
        [(h, 1.0 - alpha - beta), (next, alpha), (prev, beta)],
    )
}

fn planarize_loop(
    mesh: &EditMesh,
    ids: &[i32],
    tolerance: f64,
    planarized: &mut usize,
) -> Vec<Vec<i32>> {
    let points: Vec<Vec3> = ids.iter().map(|&v| mesh.position(v)).collect();
    let nrm = normalize(newell(&points));
    let origin = points[0];
    let mut dev = 0.0f64;
    for &q in &points {
        dev = dev.max(dot(sub(q, origin), nrm).abs());
    }
    if ids.len() == 3 || dev <= tolerance * 10.0 {
        return vec![ids.to_vec()];
    }
    *planarized += 1;
    if ids.len() == 4 {
        let ac = length(sub(points[2], points[0]));
        let bd = length(sub(points[3], points[1]));
        return if ac <= bd {
            vec![vec![ids[0], ids[1], ids[2]], vec![ids[0], ids[2], ids[3]]]
        } else {
            vec![vec![ids[1], ids[2], ids[3]], vec![ids[1], ids[3], ids[0]]]
        };
    }
    let Some(tris) = triangulate_loop(&points) else {
        return vec![ids.to_vec()];
    };
    tris.chunks_exact(3)
        .map(|c| vec![ids[c[0]], ids[c[1]], ids[c[2]]])
        .collect()
}

fn set_edge_flags(mesh: &mut EditMesh, a: i32, b: i32, flags: u8) {
    let h = mesh.find_half(a, b);
    let h = if h == NONE { mesh.find_half(b, a) } else { h };
    if h != NONE {
        let e = (h >> 1) as usize;
        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], flags);
    }
}

fn has_export_safe_triangulation(pts: &[Vec3]) -> bool {
    if pts.len() < 3 {
        return false;
    }
    let fnrm = normalize(newell(pts));
    let Some(tris) = triangulate_loop(pts) else {
        return false;
    };
    let mut reach = 0.0f64;
    for p in pts {
        for &c in p {
            reach = reach.max(c.abs());
        }
    }
    // Match export_mesh::drop_slivers_and_check_inversions so bevel never leaves f32-inverted faces.
    let sliver_alt = 4.0 * reach * (f32::EPSILON as f64);
    for tri in tris.chunks_exact(3) {
        let a = [
            pts[tri[0]][0] as f32 as f64,
            pts[tri[0]][1] as f32 as f64,
            pts[tri[0]][2] as f32 as f64,
        ];
        let b = [
            pts[tri[1]][0] as f32 as f64,
            pts[tri[1]][1] as f32 as f64,
            pts[tri[1]][2] as f32 as f64,
        ];
        let c = [
            pts[tri[2]][0] as f32 as f64,
            pts[tri[2]][1] as f32 as f64,
            pts[tri[2]][2] as f32 as f64,
        ];
        if dot(cross(sub(b, a), sub(c, a)), fnrm) > 0.0 {
            continue;
        }
        let exact = [pts[tri[0]], pts[tri[1]], pts[tri[2]]];
        let longest = length(sub(exact[1], exact[0]))
            .max(length(sub(exact[2], exact[1])))
            .max(length(sub(exact[0], exact[2])));
        let alt = if longest > 0.0 {
            length(cross(sub(exact[1], exact[0]), sub(exact[2], exact[0]))) / longest
        } else {
            0.0
        };
        if alt > sliver_alt {
            return false;
        }
    }
    true
}

/// Full-contract manifold bevel matching `bevel.ts`.
pub fn bevel_full(
    mesh: &mut EditMesh,
    selected: &[i32],
    opts: &BevelFullOptions,
    attr: Attribution,
) -> Result<BevelFullReport, BevelError> {
    if !opts.width.is_finite() || opts.width <= 0.0 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "width is finite and greater than 0".to_string(),
            detail_json: format!("{{\"width\":{}}}", fmt_f64(opts.width)),
            hint: Some("pass a finite positive bevel width (width > 0)".to_string()),
        });
    }
    if opts.segments < 1 {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: "segments is an integer >= 1".to_string(),
            detail_json: format!("{{\"segments\":{}}}", opts.segments),
            hint: None,
        });
    }
    if opts.segments > MAX_SEGMENTS {
        return Err(BevelError {
            code: "model-invalid-argument",
            message: format!("segments is at most {MAX_SEGMENTS}"),
            detail_json: format!("{{\"segments\":{}}}", opts.segments),
            hint: None,
        });
    }
    let n = opts.segments;
    let tolerance = opts.tolerance;
    let mut edges: Vec<i32> = selected
        .iter()
        .copied()
        .filter(|&e| mesh.is_edge_alive(e))
        .collect();
    edges.sort_unstable();
    edges.dedup();
    let bevelled_set: HashSet<i32> = edges.iter().copied().collect();

    let boundary: Vec<i32> = edges
        .iter()
        .copied()
        .filter(|&e| mesh.is_boundary_edge(e))
        .collect();
    if !boundary.is_empty() {
        let at: Vec<(Vec3, Vec3)> = boundary
            .iter()
            .take(LIST_LIMIT)
            .map(|&e| edge_ends(mesh, e))
            .collect();
        return Err(BevelError {
            code: "model-precondition",
            message: "every bevelled edge has a face on both sides".to_string(),
            detail_json: format!(
                "{{\"boundaryEdges\":{},\"at\":{}}}",
                boundary.len(),
                fmt_edge_ends_list(&at)
            ),
            hint: Some(
                "deselect open boundary edges (for example with .minus(sel.edges.meshBoundary())), or close the hole first".to_string(),
            ),
        });
    }
    let folded_cnt = edges
        .iter()
        .filter(|&&e| mesh.h_face[(e * 2) as usize] == mesh.h_face[(e * 2 + 1) as usize])
        .count();
    if folded_cnt > 0 {
        return Err(BevelError {
            code: "model-precondition",
            message: "every bevelled edge separates two different faces".to_string(),
            detail_json: format!("{{\"edges\":{folded_cnt}}}"),
            hint: None,
        });
    }

    let mut affected: BTreeSet<i32> = BTreeSet::new();
    for &e in &edges {
        let [a, b] = mesh.edge_vertices(e);
        affected.insert(a);
        affected.insert(b);
    }
    let mut outgoing: HashMap<i32, Vec<i32>> = HashMap::new();
    for e in mesh.edges() {
        for h in [e * 2, e * 2 + 1] {
            let v = mesh.h_vert[h as usize];
            if affected.contains(&v) {
                outgoing.entry(v).or_default().push(h);
            }
        }
    }

    let requested = |e: i32| -> f64 {
        opts.per_edge
            .get(&e)
            .map(|p| p.width)
            .unwrap_or(opts.width)
    };
    let mut normals: HashMap<i32, Vec3> = HashMap::new();
    let mut arena = NodeArena::default();

    // 1. Build fans
    let mut fans: BTreeMap<i32, Fan> = BTreeMap::new();
    for &v in &affected {
        let mut outs = outgoing.remove(&v).unwrap_or_default();
        outs.sort_unstable();
        let Some(walked) = walk_fan(mesh, &outs) else {
            return Err(BevelError {
                code: "model-precondition",
                message: "every bevelled edge ends at a manifold vertex (one fan of faces)"
                    .to_string(),
                detail_json: format!("{{\"vertex\":{}}}", fmt_vec3(mesh.position(v))),
                hint: Some("split or weld the pinched vertex first".to_string()),
            });
        };
        let fan = build_fan(
            mesh,
            v,
            walked,
            &bevelled_set,
            &mut normals,
            &mut arena,
            &requested,
            tolerance,
        )?;
        fans.insert(v, fan);
    }

    let mut profiles: BTreeMap<(i32, i32), Profile> = BTreeMap::new();
    let mut cap_verts: Vec<i32> = Vec::new();
    for (&v, fan) in fans.iter_mut() {
        link_fan(fan, n, &mut profiles, &mut arena);
        if fan.closed && fan.nodes.len() >= 3 {
            cap_verts.push(v);
        }
    }

    // Material inference
    let same_mat = |fs: &[i32]| -> bool {
        if fs.is_empty() {
            return true;
        }
        let m0 = mesh.f_material[fs[0] as usize];
        fs.iter().all(|&f| mesh.f_material[f as usize] == m0)
    };
    if opts.material.is_none() {
        let slot_name = |idx: i32| -> String {
            if idx >= 0 {
                if let Some(name) = mesh.material_names.get(idx as usize) {
                    if !name.is_empty() {
                        return name.clone();
                    }
                }
            }
            "Default".to_string()
        };
        let mut conflict_slots: BTreeSet<String> = BTreeSet::new();
        let mut conflict_edges: Vec<(Vec3, Vec3)> = Vec::new();
        let mut mixed_edges = 0usize;
        for &e in &edges {
            let f0 = mesh.h_face[(e * 2) as usize];
            let f1 = mesh.h_face[(e * 2 + 1) as usize];
            if !same_mat(&[f0, f1]) {
                mixed_edges += 1;
                conflict_slots.insert(slot_name(mesh.f_material[f0 as usize]));
                conflict_slots.insert(slot_name(mesh.f_material[f1 as usize]));
                if conflict_edges.len() < LIST_LIMIT {
                    conflict_edges.push(edge_ends(mesh, e));
                }
            }
        }
        let mut mixed_caps = 0usize;
        for &v in &cap_verts {
            let fs = &fans[&v].faces;
            if !same_mat(fs) {
                mixed_caps += 1;
                for &f in fs {
                    conflict_slots.insert(slot_name(mesh.f_material[f as usize]));
                }
            }
        }
        let mixed = mixed_edges + mixed_caps;
        if mixed > 0 {
            let slots_list: Vec<String> = conflict_slots.into_iter().collect();
            let slots_json = slots_list
                .iter()
                .map(|s| crate::error::json_escape(s))
                .collect::<Vec<_>>()
                .join(",");
            let joined_slots = slots_list.join(", ");
            return Err(BevelError {
                code: "model-invalid-argument",
                message:
                    "the faces around each bevel use one material slot, or `material` names the slot"
                        .to_string(),
                detail_json: format!(
                    "{{\"mixed\":{mixed},\"mixedEdges\":{mixed_edges},\"mixedCaps\":{mixed_caps},\"slots\":[{slots_json}],\"edges\":{}}}",
                    fmt_edge_ends_list(&conflict_edges)
                ),
                hint: Some(format!(
                    "pass material: '<slot>' to choose the bevel face slot (conflicting slots: {joined_slots})"
                )),
            });
        }
    }

    // Planar regions
    let mut touched_set: BTreeSet<i32> = BTreeSet::new();
    for fan in fans.values() {
        for &f in &fan.faces {
            touched_set.insert(f);
        }
    }
    let touched: Vec<i32> = touched_set.into_iter().collect();

    let mut joined: HashSet<i32> = HashSet::new();
    for fan in fans.values() {
        for &e in &fan.dissolve {
            let [a, b] = mesh.edge_vertices(e);
            let free = |v: i32| {
                fans.get(&v)
                    .map_or(true, |fn_| fn_.dissolve.contains(&e))
            };
            if free(a) && free(b) {
                joined.insert(e);
            }
        }
    }
    let regions = planar_regions(
        mesh,
        &touched,
        &mut joined,
        &fans,
        &mut arena,
        &mut normals,
        tolerance,
    );
    let in_region: HashSet<i32> = regions
        .iter()
        .flat_map(|r| r.faces.iter().copied())
        .collect();

    // 2. Clamp widths
    let smooth_pairs: Vec<(i32, i32)> = fans
        .values()
        .flat_map(|f| f.smooth.iter().copied())
        .collect();
    let chain = build_chains(&edges, &smooth_pairs);

    struct Constraint {
        length: f64,
        k: BTreeMap<i32, f64>,
    }
    enum CheckKind {
        Region(usize),
        Face {
            lp: Vec<NodeId>,
            before: Vec3,
            sound: bool,
        },
    }
    struct ShapeCheck {
        terms: BTreeSet<i32>,
        kind: CheckKind,
    }

    let mut constraints: Vec<Constraint> = Vec::new();
    let mut checks: Vec<ShapeCheck> = regions
        .iter()
        .enumerate()
        .map(|(idx, r)| ShapeCheck {
            terms: r.terms.clone(),
            kind: CheckKind::Region(idx),
        })
        .collect();

    let mut non_region_touched: Vec<i32> = Vec::new();
    for &f in &touched {
        let mut lp: Vec<NodeId> = Vec::new();
        for h in mesh.face_halves(f) {
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let chain_a = fans
                .get(&a)
                .and_then(|fan| fan.chains.get(&f).cloned())
                .unwrap_or_else(|| vec![arena.fixed(mesh, a)]);
            for &nid in &chain_a {
                if arena.nodes[nid].lin.is_some() {
                    lp.push(nid);
                }
            }
            if joined.contains(&(h >> 1)) {
                continue;
            }
            let chain_b = fans
                .get(&b)
                .and_then(|fan| fan.chains.get(&f).cloned())
                .unwrap_or_else(|| vec![arena.fixed(mesh, b)]);
            let from = *chain_a.last().unwrap();
            let to = chain_b[0];
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let t = unit_dir(pa, pb);
            let mut k: BTreeMap<i32, f64> = BTreeMap::new();
            if let Some(lin) = &arena.nodes[from].lin {
                for &(e, term) in &lin.terms {
                    *k.entry(e).or_insert(0.0) += dot(term, t);
                }
            }
            if let Some(lin) = &arena.nodes[to].lin {
                for &(e, term) in &lin.terms {
                    *k.entry(e).or_insert(0.0) -= dot(term, t);
                }
            }
            let l = length(sub(pb, pa));
            constraints.push(Constraint { length: l, k });
            if bevelled_set.contains(&(h >> 1)) {
                for (nid, v, sign) in [(from, a, 1.0), (to, b, -1.0)] {
                    if let Some(fan) = fans.get(&v) {
                        if fan.bevelled.iter().filter(|&&b| b).count() >= HIGH_VALENCE {
                            let mut half_k = BTreeMap::new();
                            if let Some(lin) = &arena.nodes[nid].lin {
                                for &(e, term) in &lin.terms {
                                    *half_k.entry(e).or_insert(0.0) += sign * dot(term, t);
                                }
                            }
                            constraints.push(Constraint {
                                length: l * 0.5,
                                k: half_k,
                            });
                        }
                    }
                }
            }
        }
        if in_region.contains(&f) {
            continue;
        }
        non_region_touched.push(f);
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let before = newell(&pts);
        let sound = is_simple_poly(&pts, tolerance);
        let mut terms = BTreeSet::new();
        for &nid in &lp {
            if let Some(lin) = &arena.nodes[nid].lin {
                for &(e, _) in &lin.terms {
                    terms.insert(e);
                }
            }
        }
        checks.push(ShapeCheck {
            terms,
            kind: CheckKind::Face { lp, before, sound },
        });
    }

    let keeps = |w: &BTreeMap<i32, f64>, c: &Constraint| -> f64 {
        let mut retract = 0.0;
        for (&e, &coeff) in &c.k {
            retract += coeff * w[&e];
        }
        if retract <= c.length * (1.0 - KEEP) {
            0.0
        } else {
            retract
        }
    };
    let check_holds = |nodes: &[NodeData], chk: &ShapeCheck, w: &BTreeMap<i32, f64>| -> bool {
        match &chk.kind {
            CheckKind::Region(idx) => {
                let r = &regions[*idx];
                if !r.sound {
                    return true;
                }
                let lps: Vec<Vec<P2>> = r
                    .loops
                    .iter()
                    .map(|lp| {
                        let pts: Vec<Vec3> = lp
                            .iter()
                            .filter_map(|&(nid, _)| nodes[nid].lin.as_ref().map(|l| l.eval(w)))
                            .collect();
                        project_pts(&pts, r.frame)
                    })
                    .collect();
                region_holds(&lps, &r.signs, tolerance * tolerance)
            }
            CheckKind::Face { lp, before, sound } => {
                if !*sound {
                    return true;
                }
                let moved: Vec<Vec3> = lp
                    .iter()
                    .map(|&nid| nodes[nid].lin.as_ref().unwrap().eval(w))
                    .collect();
                dot(newell(&moved), *before) > 0.0 && is_simple_poly(&moved, tolerance)
            }
        }
    };

    let uniform = |s: f64| -> BTreeMap<i32, f64> {
        edges.iter().map(|&e| (e, requested(e) * s)).collect()
    };
    let mut scale_floor = 1.0f64;
    let full_w = uniform(1.0);
    for c in &constraints {
        let retract = keeps(&full_w, c);
        if retract > 0.0 {
            scale_floor = scale_floor.min((c.length * (1.0 - KEEP)) / retract);
        }
    }
    for _ in 0..64 {
        let at = uniform(scale_floor);
        if checks.iter().all(|chk| check_holds(&arena.nodes, chk, &at)) {
            break;
        }
        scale_floor *= 0.5;
    }
    let floor_width = |e: i32| requested(e) * scale_floor;

    let clamp_widths = |nodes: &[NodeData], widths: &mut BTreeMap<i32, f64>, floor_fn: &dyn Fn(i32) -> f64| {
        let scale_chains =
            |widths: &mut BTreeMap<i32, f64>, involved: &[i32], factor: f64| {
                let mut members = BTreeSet::new();
                for &e in involved {
                    for &x in &chain[&e] {
                        members.insert(x);
                    }
                }
                for e in members {
                    let cur = widths[&e];
                    widths.insert(e, floor_fn(e).max(cur * factor));
                }
            };
        for _ in 0..64 {
            let mut changed = false;
            for c in &constraints {
                let retract = keeps(widths, c);
                if retract == 0.0 {
                    continue;
                }
                let involved: Vec<i32> = c
                    .k
                    .iter()
                    .filter(|&(&e, &coeff)| coeff != 0.0 && widths[&e] > floor_fn(e))
                    .map(|(&e, _)| e)
                    .collect();
                if involved.is_empty() {
                    continue;
                }
                scale_chains(widths, &involved, (c.length * (1.0 - KEEP)) / retract);
                changed = true;
            }
            for chk in &checks {
                if check_holds(nodes, chk, widths) {
                    continue;
                }
                let involved: Vec<i32> = chk
                    .terms
                    .iter()
                    .copied()
                    .filter(|&e| widths[&e] > floor_fn(e))
                    .collect();
                if involved.is_empty() {
                    continue;
                }
                scale_chains(widths, &involved, 0.5);
                changed = true;
            }
            if !changed {
                break;
            }
        }
        let valid = constraints.iter().all(|c| keeps(widths, c) == 0.0)
            && checks.iter().all(|chk| check_holds(nodes, chk, widths));
        if !valid {
            for &e in &edges {
                let cur = widths[&e];
                widths.insert(e, cur.min(floor_fn(e)));
            }
        }
    };

    let mut widths: BTreeMap<i32, f64> = edges.iter().map(|&e| (e, requested(e))).collect();
    clamp_widths(&arena.nodes, &mut widths, &floor_width);

    // 3-5. Place, fill, and check with width-halving
    let backup = mesh.clone();
    let mut met_before: Option<HashSet<(i32, i32)>> = None;
    let touched_hash: HashSet<i32> = touched.iter().copied().collect();

    for round in 0..=MAX_ROUNDS {
        let collapsed: Vec<i32> = edges
            .iter()
            .copied()
            .filter(|&e| widths[&e] <= tolerance)
            .collect();
        if !collapsed.is_empty() {
            let min_clamped_width = collapsed
                .iter()
                .map(|&e| widths[&e])
                .fold(f64::INFINITY, f64::min);
            *mesh = backup;
            let at: Vec<(Vec3, Vec3)> = collapsed
                .iter()
                .take(LIST_LIMIT)
                .map(|&e| edge_ends(mesh, e))
                .collect();
            return Err(BevelError {
                code: "model-degenerate",
                message: "the clamped bevel width stays above the model tolerance on every edge"
                    .to_string(),
                detail_json: format!(
                    "{{\"width\":{},\"minWidth\":{},\"tolerance\":{},\"edges\":{},\"at\":{}}}",
                    fmt_f64(opts.width),
                    fmt_f64(min_clamped_width),
                    fmt_f64(tolerance),
                    collapsed.len(),
                    fmt_edge_ends_list(&at)
                ),
                hint: Some(
                    "reduce width, or bevel the crowded edges in a separate call".to_string(),
                ),
            });
        }

        let is_final = round == MAX_ROUNDS;
        let base_arena_len = arena.nodes.len();

        // Evaluate fan nodes
        for fan in fans.values() {
            for &nid in fan
                .nodes
                .iter()
                .chain(fan.point.iter().flatten())
                .chain(fan.corner.iter().flatten())
            {
                if let Some(lin) = &arena.nodes[nid].lin {
                    arena.nodes[nid].pos = lin.eval(&widths);
                }
            }
        }

        // Evaluate profile interior nodes
        let profile_keys: Vec<(i32, i32)> = profiles.keys().copied().collect();
        for key in profile_keys {
            let (half, halves, plane, x_id, y_id, pnodes) = {
                let pr = &profiles[&key];
                (
                    pr.half,
                    pr.halves.clone(),
                    pr.plane,
                    pr.nodes[0],
                    *pr.nodes.last().unwrap(),
                    pr.nodes.clone(),
                )
            };
            if x_id == y_id || n == 1 || half != halves[0] {
                continue;
            }
            let h0 = halves[0];
            let f0a = backup.h_face[(h0 ^ 1) as usize];
            let f0b = backup.h_face[h0 as usize];
            let mut nx = *normals
                .entry(f0a)
                .or_insert_with(|| face_normal_newell(&backup, f0a));
            let mut ny = *normals
                .entry(f0b)
                .or_insert_with(|| face_normal_newell(&backup, f0b));
            if let Some(&h1) = halves.get(1) {
                let f1a = backup.h_face[h1 as usize];
                let f1b = backup.h_face[(h1 ^ 1) as usize];
                let n1a = *normals
                    .entry(f1a)
                    .or_insert_with(|| face_normal_newell(&backup, f1a));
                let n1b = *normals
                    .entry(f1b)
                    .or_insert_with(|| face_normal_newell(&backup, f1b));
                nx = add(nx, n1a);
                ny = add(ny, n1b);
            }
            let x_pos = arena.nodes[x_id].pos;
            let y_pos = arena.nodes[y_id].pos;
            let chord = even_chord(&arena.nodes[x_id], &arena.nodes[y_id], half >> 1, &widths)
                .unwrap_or_else(|| sub(y_pos, x_pos));
            let (pts, center) = round_profile(x_pos, y_pos, nx, ny, n, chord);
            if let Some(c) = center {
                profiles.get_mut(&key).unwrap().center = Some(c);
                // Also propagate center if shared with reversed profile? In JS `profiles.set`
                // copied `...shared` BEFORE `fill()`, so reversed profile had `center: undefined`,
                // wait: capFaces only reads profiles at cap_verts where `k >= 3` (never pass-through k=2)!
            }
            for i in 1..n {
                let mut p = pts[i];
                if let Some(pf) = plane {
                    let np = *normals
                        .entry(pf)
                        .or_insert_with(|| face_normal_newell(&backup, pf));
                    p = sub(p, scale(np, dot(sub(p, x_pos), np)));
                }
                arena.nodes[pnodes[i]].pos = p;
            }
        }

        // Cap faces (adds temporary interior nodes beyond base_arena_len)
        let mut cap_loops: BTreeMap<i32, Vec<Vec<NodeId>>> = BTreeMap::new();
        for &v in &cap_verts {
            let loops = cap_faces(&fans[&v], n, &profiles, &mut arena);
            cap_loops.insert(v, loops);
        }

        // Strip loops + hard area assertion
        let strips: Vec<(i32, Vec<[NodeId; 4]>)> = edges
            .iter()
            .map(|&e| (e, strip_loops(&backup, e, n, &profiles)))
            .collect();
        let lost: Vec<i32> = strips
            .iter()
            .filter(|(_, lps)| {
                let area: f64 = lps
                    .iter()
                    .map(|lp| {
                        let pts = [
                            arena.nodes[lp[0]].pos,
                            arena.nodes[lp[1]].pos,
                            arena.nodes[lp[2]].pos,
                            arena.nodes[lp[3]].pos,
                        ];
                        loop_area(&pts)
                    })
                    .sum();
                area <= tolerance * tolerance
            })
            .map(|&(e, _)| e)
            .collect();
        if !lost.is_empty() {
            *mesh = backup;
            let at: Vec<(Vec3, Vec3)> = lost
                .iter()
                .take(LIST_LIMIT)
                .map(|&e| edge_ends(mesh, e))
                .collect();
            return Err(BevelError {
                code: "model-op-no-effect",
                message: "every selected edge is replaced by bevel faces of non-zero area"
                    .to_string(),
                detail_json: format!(
                    "{{\"edges\":{},\"at\":{}}}",
                    lost.len(),
                    fmt_edge_ends_list(&at)
                ),
                hint: Some(
                    "a bevel that ends at vertices with no room to slide collapses; select the whole edge chain or reduce width".to_string(),
                ),
            });
        }

        // Collect all used nodes in deterministic order (matching JS Set insertion order)
        let mut used_nodes_order: Vec<NodeId> = Vec::new();
        let mut used_nodes_seen: HashSet<NodeId> = HashSet::new();
        let mut push_node = |nid: NodeId| {
            if used_nodes_seen.insert(nid) {
                used_nodes_order.push(nid);
            }
        };
        for fan in fans.values() {
            for ch in fan.chains.values() {
                for &nid in ch {
                    push_node(nid);
                }
            }
            for &nid in &fan.nodes {
                push_node(nid);
            }
        }
        for pr in profiles.values() {
            for &nid in &pr.nodes {
                push_node(nid);
            }
        }
        for lps in cap_loops.values() {
            for lp in lps {
                for &nid in lp {
                    push_node(nid);
                }
            }
        }

        for &nid in &used_nodes_order {
            arena.nodes[nid].id = arena.nodes[nid].vertex.unwrap_or(NONE);
        }
        let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
        for &nid in &used_nodes_order {
            if arena.nodes[nid].vertex.is_some() {
                continue;
            }
            let p = arena.nodes[nid].pos;
            let vid = match mesh.add_vertex(p[0], p[1], p[2]) {
                Ok(id) => id,
                Err(e) => {
                    *mesh = backup;
                    return Err(BevelError::from_kernel(e));
                }
            };
            arena.nodes[nid].id = vid;
            if let Some(along) = arena.nodes[nid].along {
                parent.insert(vid, along);
            }
        }

        // Build rewrites
        let mut rewrites: Vec<FaceRewrite> = Vec::new();
        let mut placed_by: Vec<BTreeSet<i32>> = Vec::new();
        for (idx, &f) in non_region_touched.iter().enumerate() {
            let mut lp: Vec<CornerSource> = Vec::new();
            for h in mesh.face_halves(f) {
                let v = mesh.h_vert[h as usize];
                let Some(fan) = fans.get(&v) else {
                    lp.push(CornerSource::from_corner(v, h));
                    continue;
                };
                for &nid in &fan.chains[&f] {
                    let node = &arena.nodes[nid];
                    if node.vertex == Some(v) {
                        lp.push(CornerSource::from_corner(v, h));
                    } else {
                        lp.push(corner_source(mesh, h, node));
                    }
                }
            }
            rewrites.push(FaceRewrite {
                face: f,
                loops: vec![lp],
            });
            placed_by.push(checks[regions.len() + idx].terms.clone());
        }

        let mut shrink_request: Option<(BevelError, Option<BTreeSet<i32>>)> = None;
        for r in &regions {
            let flat: Vec<(NodeId, i32)> = r.loops.iter().flat_map(|lp| lp.iter().copied()).collect();
            let proj_loops: Vec<Vec<P2>> = r
                .loops
                .iter()
                .map(|lp| {
                    let pts: Vec<Vec3> = lp.iter().map(|&(nid, _)| arena.nodes[nid].pos).collect();
                    project_pts(&pts, r.frame)
                })
                .collect();
            let pieces = match partition_region(&proj_loops, tolerance) {
                Ok(p) => p,
                Err(_) => {
                    let cause = BevelError {
                        code: "model-degenerate",
                        message: "every face the bevel writes is a simple polygon with positive area"
                            .to_string(),
                        detail_json: format!(
                            "{{\"faces\":{},\"at\":[{}]}}",
                            r.faces.len(),
                            fmt_vec3(face_centroid(mesh, r.faces[0]))
                        ),
                        hint: None,
                    };
                    shrink_request = Some((
                        cause,
                        if is_final { None } else { Some(r.terms.clone()) },
                    ));
                    break;
                }
            };
            for (i, &f) in r.faces.iter().enumerate() {
                let lps = if i == 0 {
                    pieces
                        .iter()
                        .map(|piece| {
                            piece
                                .iter()
                                .map(|&k| {
                                    let (nid, corner) = flat[k];
                                    let v = mesh.h_vert[corner as usize];
                                    let node = &arena.nodes[nid];
                                    if node.vertex == Some(v) {
                                        CornerSource::from_corner(v, corner)
                                    } else {
                                        corner_source(mesh, corner, node)
                                    }
                                })
                                .collect()
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                rewrites.push(FaceRewrite { face: f, loops: lps });
                placed_by.push(r.terms.clone());
            }
        }

        if let Some((cause, shrink_opt)) = shrink_request {
            *mesh = backup.clone();
            arena.nodes.truncate(base_arena_len);
            let Some(shrink_set) = shrink_opt else {
                return Err(cause);
            };
            halve_widths(&arena.nodes, &mut widths, &shrink_set, &chain, &floor_width, &clamp_widths);
            continue;
        }

        let region_rewrite_count: usize = regions.iter().map(|r| r.faces.len()).sum();
        let first_region_rewrite = rewrites.len() - region_rewrite_count;
        let orig_faces: Vec<i32> = rewrites.iter().map(|r| r.face).collect();

        let rewritten = match rewrite_faces_with_parent(mesh, &rewrites, &parent) {
            Ok(r) => r,
            Err(e) => {
                *mesh = backup;
                return Err(BevelError::from_kernel(e));
            }
        };

        let mut owners: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
        let mut origin: HashMap<i32, Vec<i32>> = HashMap::new();
        let mut piece_faces: HashSet<i32> = HashSet::new();
        for (i, fs) in rewritten.iter().enumerate() {
            for &g in fs {
                owners.insert(g, placed_by[i].clone());
                origin.insert(g, vec![orig_faces[i]]);
                if i >= first_region_rewrite {
                    piece_faces.insert(g);
                }
            }
        }

        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        let mut made: BTreeMap<String, Vec<i32>> = BTreeMap::new();
        let mut planarized_faces = 0usize;
        let mut add_err: Option<BevelError> = None;

        let mut add_new = |mesh: &mut EditMesh,
                           lp_nodes: &[NodeId],
                           role: &str,
                           sources: &[i32],
                           by: &BTreeSet<i32>|
         -> Result<(), BevelError> {
            let raw_ids: Vec<i32> = lp_nodes.iter().map(|&nid| arena.nodes[nid].id).collect();
            let ids = dedupe_vec(&raw_ids);
            if ids.len() < 3 {
                return Ok(());
            }
            for piece in planarize_loop(mesh, &ids, tolerance, &mut planarized_faces) {
                let s0 = sources[0] as usize;
                let mat = opts.material.unwrap_or(backup.f_material[s0]);
                let g = mesh.add_face(&piece, mat).map_err(BevelError::from_kernel)?;
                let gu = g as usize;
                owners.insert(g, by.clone());
                origin.insert(g, sources.to_vec());
                mesh.f_flags[gu] = backup.f_flags[s0] | FACE_EDGE_ROUND;
                mesh.f_material[gu] = mat;
                let w = mesh.tag_words;
                for wi in 0..w {
                    mesh.f_tags[gu * w + wi] = 0;
                }
                for t in 0..backup.tag_names.len() as i32 {
                    if sources.iter().all(|&f| backup.has_tag(f, t)) {
                        mesh.add_tag(g, t);
                    }
                }
                if attr.tag >= 0 {
                    mesh.add_tag(g, attr.tag);
                }
                mesh.f_label[gu] = attr.label;
                mesh.f_role[gu] = if attr.label == 0 {
                    0
                } else {
                    mesh.name_index_role(role)
                };
                *counts.entry(role.to_string()).or_insert(0) += 1;
                made.entry(role.to_string()).or_default().push(g);
            }
            Ok(())
        };

        for (e, lps) in &strips {
            let sources = [
                backup.h_face[(*e * 2) as usize],
                backup.h_face[(*e * 2 + 1) as usize],
            ];
            let mut by = BTreeSet::new();
            by.insert(*e);
            for lp in lps {
                for &nid in lp {
                    if let Some(lin) = &arena.nodes[nid].lin {
                        for &(x, _) in &lin.terms {
                            by.insert(x);
                        }
                    }
                }
            }
            let role = opts
                .per_edge
                .get(e)
                .and_then(|p| p.role.as_deref())
                .unwrap_or("bevel");
            for lp in lps {
                if let Err(err) = add_new(mesh, lp, role, &sources, &by) {
                    add_err = Some(err);
                    break;
                }
            }
            if add_err.is_some() {
                break;
            }
        }
        if add_err.is_none() {
            for (&v, lps) in &cap_loops {
                let fan = &fans[&v];
                let mut by = BTreeSet::new();
                for (i, &h) in fan.halves.iter().enumerate() {
                    if fan.bevelled[i] {
                        by.insert(h >> 1);
                    }
                }
                let mut roles: BTreeSet<Option<&str>> = BTreeSet::new();
                for &e in &by {
                    roles.insert(opts.per_edge.get(&e).and_then(|p| p.role.as_deref()));
                }
                let role = if roles.len() == 1 {
                    roles.into_iter().next().flatten().unwrap_or("corner")
                } else {
                    "corner"
                };
                for lp in lps {
                    if let Err(err) = add_new(mesh, lp, role, &fan.faces, &by) {
                        add_err = Some(err);
                        break;
                    }
                }
                if add_err.is_some() {
                    break;
                }
            }
        }
        if let Some(err) = add_err {
            *mesh = backup;
            return Err(err);
        }

        // Propagate sharp/seam edge flags
        for &e in &edges {
            let flags = backup.e_flags[e as usize];
            if flags == 0 {
                continue;
            }
            let (end0, end1) = end_profiles(&backup, e, &profiles);
            let set_pair = |mesh: &mut EditMesh, a: Option<NodeId>, b: Option<NodeId>, val: u8| {
                if let (Some(na), Some(nb)) = (a, b) {
                    if val != 0 {
                        set_edge_flags(mesh, arena.nodes[na].id, arena.nodes[nb].id, val);
                    }
                }
            };
            set_pair(
                mesh,
                end0.first().copied(),
                end1.first().copied(),
                if n == 1 { flags } else { flags & EDGE_SEAM },
            );
            if n == 1 {
                set_pair(mesh, end0.get(1).copied(), end1.get(1).copied(), flags);
            }
            let verts = backup.edge_vertices(e);
            for (i, &v) in verts.iter().enumerate() {
                let fan = &fans[&v];
                let facing = fan.closed
                    && fan.nodes.len() == 2
                    && fan.links.iter().any(|l| matches!(l, Link::Face(_)));
                if n > 1 && !facing {
                    continue;
                }
                let end = if i == 0 { &end0 } else { &end1 };
                for j in 0..n {
                    set_pair(
                        mesh,
                        end.get(j).copied(),
                        end.get(j + 1).copied(),
                        flags & EDGE_SHARP,
                    );
                }
            }
        }

        // Remove orphaned affected vertices
        let mut used_verts: HashSet<i32> = HashSet::new();
        for f in mesh.faces() {
            for v in mesh.face_vertices(f) {
                used_verts.insert(v);
            }
        }
        for &v in &affected {
            if !used_verts.contains(&v) {
                mesh.remove_vertex(v);
            }
        }

        // Postconditions: simple polygons + export-safe triangulation + crossings
        let broken: Vec<i32> = owners
            .keys()
            .copied()
            .filter(|&f| {
                let pts: Vec<Vec3> = mesh
                    .face_vertices(f)
                    .into_iter()
                    .map(|v| mesh.position(v))
                    .collect();
                !is_simple_poly(&pts, tolerance) || !has_export_safe_triangulation(&pts)
            })
            .collect();
        if !broken.is_empty() {
            let at: Vec<Vec3> = broken
                .iter()
                .take(LIST_LIMIT)
                .map(|&f| face_centroid(mesh, f))
                .collect();
            let cause = BevelError {
                code: "model-degenerate",
                message: "every face the bevel writes is a simple polygon with positive area"
                    .to_string(),
                detail_json: format!("{{\"faces\":{},\"at\":{}}}", broken.len(), fmt_vec3_list(&at)),
                hint: Some(
                    "a narrow face between bevelled edges folds over itself; reduce width or bevel fewer edges at once".to_string(),
                ),
            };
            let mut shrink_set = BTreeSet::new();
            for f in broken {
                if let Some(es) = owners.get(&f) {
                    shrink_set.extend(es.iter().copied());
                }
            }
            *mesh = backup.clone();
            arena.nodes.truncate(base_arena_len);
            if is_final {
                return Err(cause);
            }
            halve_widths(&arena.nodes, &mut widths, &shrink_set, &chain, &floor_width, &clamp_widths);
            continue;
        }

        let seeds: HashSet<i32> = owners
            .keys()
            .copied()
            .filter(|f| !piece_faces.contains(f))
            .collect();
        let (all_contacts, _) = face_contacts(mesh, usize::MAX, tolerance, Some(&seeds));
        let crossings: Vec<[i32; 2]> = all_contacts
            .into_iter()
            .filter(|c| c.contact == Contact::Cross)
            .map(|c| c.faces)
            .collect();

        let mut fresh: Vec<[i32; 2]> = Vec::new();
        if !crossings.is_empty() {
            let met = met_before.get_or_insert_with(|| contact_pairs(&backup, &touched_hash, tolerance));
            for &[fa, fb] in &crossings {
                let def_a = [fa];
                let def_b = [fb];
                let oa = origin.get(&fa).map_or(&def_a[..], Vec::as_slice);
                let ob = origin.get(&fb).map_or(&def_b[..], Vec::as_slice);
                let already = oa.iter().any(|&x| {
                    ob.iter().any(|&y| {
                        let key = if x < y { (x, y) } else { (y, x) };
                        met.contains(&key)
                    })
                });
                if !already {
                    fresh.push([fa, fb]);
                }
            }
        }

        if !fresh.is_empty() {
            let at: Vec<Vec3> = fresh
                .iter()
                .take(LIST_LIMIT)
                .map(|&[a, b]| scale(add(face_centroid(mesh, a), face_centroid(mesh, b)), 0.5))
                .collect();
            let cause = BevelError {
                code: "model-degenerate",
                message: "no bevel face crosses another face".to_string(),
                detail_json: format!("{{\"pairs\":{},\"at\":{}}}", fresh.len(), fmt_vec3_list(&at)),
                hint: Some(
                    "the bevel still crosses nearby geometry at the narrowest width it tries; move the parts apart near detail.at, or bevel fewer edges".to_string(),
                ),
            };
            let mut shrink_set = BTreeSet::new();
            for &[a, b] in &fresh {
                if let Some(es) = owners.get(&a) {
                    shrink_set.extend(es.iter().copied());
                }
                if let Some(es) = owners.get(&b) {
                    shrink_set.extend(es.iter().copied());
                }
            }
            *mesh = backup.clone();
            arena.nodes.truncate(base_arena_len);
            if is_final {
                return Err(cause);
            }
            halve_widths(&arena.nodes, &mut widths, &shrink_set, &chain, &floor_width, &clamp_widths);
            continue;
        }

        // Success! Assemble diagnostics report
        let clamped: Vec<i32> = edges
            .iter()
            .copied()
            .filter(|&e| widths[&e] < requested(e) * (1.0 - 1e-9))
            .collect();
        let min_width = clamped
            .iter()
            .map(|&e| widths[&e])
            .fold(f64::INFINITY, f64::min);
        let clamped_edges: Vec<ClampedEdgeInfo> = clamped
            .iter()
            .take(LIST_LIMIT)
            .map(|&e| {
                let (from, to) = edge_ends(&backup, e);
                ClampedEdgeInfo {
                    from,
                    to,
                    width: widths[&e],
                }
            })
            .collect();

        let crossing_total = crossings.len();
        let crossing_pairs: Vec<[i32; 2]> = crossings.into_iter().take(CROSSING_PAIRS).collect();
        let crossing_points: Vec<Vec3> = crossing_pairs
            .iter()
            .take(LIST_LIMIT)
            .map(|&[a, b]| scale(add(face_centroid(mesh, a), face_centroid(mesh, b)), 0.5))
            .collect();

        let mut channels = Vec::new();
        for ch in CornerChannelKind::ALL {
            if mesh.channels[ch as usize].is_some() {
                channels.push(ch.name());
            }
        }

        return Ok(BevelFullReport {
            counts,
            created: made,
            requested: opts.width,
            total_edges: edges.len(),
            clamped_count: clamped.len(),
            min_width: if clamped.is_empty() { 0.0 } else { min_width },
            clamped_edges,
            crossing_total,
            crossing_pairs,
            crossing_points,
            planarized_faces,
            channels,
        });
    }

    unreachable!()
}

fn halve_widths(
    nodes: &[NodeData],
    widths: &mut BTreeMap<i32, f64>,
    shrink: &BTreeSet<i32>,
    chain: &HashMap<i32, Vec<i32>>,
    floor_width: &dyn Fn(i32) -> f64,
    clamp_widths: &dyn Fn(&[NodeData], &mut BTreeMap<i32, f64>, &dyn Fn(i32) -> f64),
) {
    let before = widths.clone();
    let mut members = BTreeSet::new();
    for &e in shrink {
        if let Some(ch) = chain.get(&e) {
            members.extend(ch.iter().copied());
        }
    }
    if members.is_empty() {
        return;
    }
    let least = members
        .iter()
        .map(|e| widths[e])
        .fold(f64::INFINITY, f64::min);
    let even = members.iter().all(|e| widths[e] <= least * (1.0 + 1e-9));
    for &e in &members {
        let w = widths[&e];
        let next = if even { w * 0.5 } else { least.max(w * 0.5) };
        widths.insert(e, next);
    }
    let after = widths.clone();
    let bound = |e: i32| floor_width(e).min(before[&e]).min(after[&e]);
    clamp_widths(nodes, widths, &bound);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::{append_box, Attribution};

    #[test]
    fn open_fan_bevel_succeeds() {
        let mut mesh = EditMesh::new();
        let attr = Attribution {
            label: 0,
            material: 0,
            tag: -1,
        };
        append_box(&mut mesh, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], attr).unwrap();
        // Delete +y face
        let top: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|&f| crate::mesh::geom::face_normal(&mesh, f)[1] > 0.9)
            .collect();
        for f in top {
            mesh.remove_face(f);
        }
        // Select edges parallel to y
        let y_edges: Vec<i32> = mesh
            .edges()
            .into_iter()
            .filter(|&e| {
                let [a, b] = mesh.edge_vertices(e);
                let d = sub(mesh.position(b), mesh.position(a));
                d[1].abs() > 0.5
            })
            .collect();
        let opts = BevelFullOptions {
            width: 0.1,
            segments: 1,
            material: None,
            tolerance: 1e-6,
            per_edge: BTreeMap::new(),
        };
        let rep = bevel_full(&mut mesh, &y_edges, &opts, attr).unwrap();
        assert_eq!(rep.counts.get("bevel").copied().unwrap_or(0), 4);
    }

    #[test]
    fn mixed_material_bevel_reports_conflicts_or_accepts_explicit_slot() {
        let mut mesh = EditMesh::new();
        let alloy = mesh.name_index_material("alloy");
        let glass = mesh.name_index_material("glass");
        let attr = Attribution {
            label: 0,
            material: alloy,
            tag: -1,
        };
        append_box(&mut mesh, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], attr).unwrap();
        for f in mesh.faces() {
            if crate::mesh::geom::face_normal(&mesh, f)[1] > 0.9 {
                mesh.f_material[f as usize] = glass;
            }
        }
        let top_edges: Vec<i32> = mesh
            .edges()
            .into_iter()
            .filter(|&e| {
                let f0 = mesh.h_face[(e * 2) as usize];
                let f1 = mesh.h_face[(e * 2 + 1) as usize];
                mesh.f_material[f0 as usize] != mesh.f_material[f1 as usize]
            })
            .collect();
        assert_eq!(top_edges.len(), 4);

        let err = bevel_full(
            &mut mesh,
            &top_edges,
            &BevelFullOptions {
                width: 0.05,
                segments: 1,
                material: None,
                tolerance: 1e-6,
                per_edge: BTreeMap::new(),
            },
            attr,
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"alloy\""));
        assert!(err.detail_json.contains("\"glass\""));
        assert!(err.detail_json.contains("\"edges\":["));
        let hint = err.hint.unwrap_or_default();
        assert!(hint.contains("alloy") && hint.contains("glass"));
        assert!(!hint.contains("reduce bevel width"));

        let trim = mesh.name_index_material("trim");
        let rep = bevel_full(
            &mut mesh,
            &top_edges,
            &BevelFullOptions {
                width: 0.05,
                segments: 1,
                material: Some(trim),
                tolerance: 1e-6,
                per_edge: BTreeMap::new(),
            },
            attr,
        )
        .unwrap();
        assert_eq!(rep.counts.get("bevel").copied().unwrap_or(0), 4);
    }

    #[test]
    fn negative_bevel_width_hint_requires_positive_value() {
        let mut mesh = EditMesh::new();
        let attr = Attribution::default();
        append_box(&mut mesh, [1.0, 1.0, 1.0], [1, 1, 1], [0.0, 0.0, 0.0], attr).unwrap();
        let edges = mesh.edges();
        let err = bevel_full(
            &mut mesh,
            &edges,
            &BevelFullOptions {
                width: -1.0,
                segments: 1,
                material: None,
                tolerance: 1e-6,
                per_edge: BTreeMap::new(),
            },
            attr,
        )
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        let hint = err.hint.unwrap_or_default();
        assert!(hint.contains("positive"));
        assert!(!hint.contains("reduce bevel width"));
    }
}
