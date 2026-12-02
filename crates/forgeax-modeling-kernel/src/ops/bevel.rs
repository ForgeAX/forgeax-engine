//! Manifold edge bevel: the regular case of `@forgeax/engine-modeling`'s `bevel.ts`, the reference.
//!
//! The reference clamps widths, joins coplanar faces into planar regions, carries corner values
//! and shrinks widths until no written face folds or crosses. This port reproduces the result
//! only where none of that machinery acts, and says so through [`bevel_in_domain`]: an input is
//! in the domain when
//!
//! - the mesh has no corner channels,
//! - no run of flat edges between two bevelled edges of a vertex would merge its faces,
//! - the requested width needs no clamp (every touched face keeps `KEEP` of each edge),
//! - every touched and written face is strictly convex, and non-planar written faces are
//!   triangles or quads with a clear shorter diagonal,
//! - every bevelled edge is replaced by faces with area, and
//! - no written face can cross or touch another face (decided conservatively).
//!
//! Outside the domain the session runs the reference; inside it both give the same mesh.
//! Invalid inputs return the reference's error codes.

use std::collections::{HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::{dmath, EditMesh, EDGE_SEAM, EDGE_SHARP, FACE_EDGE_ROUND, NONE};

use super::primitives::Attribution;

const MAX_SEGMENTS: u32 = 64;
/// Share of every edge a bevel leaves, so moved points never meet or cross.
const KEEP: f64 = 0.02;
/// A point slides along an edge only where the offset line crosses it at this sine or more.
const MIN_SINE: f64 = 0.05;
/// Faces whose normals are this close continue a bevelled face's offset line.
const CONTINUED_COSINE: f64 = 0.98;
/// Faces whose unit normals differ by less than this (1 - cos) are coplanar.
const FLAT_COSINE: f64 = 1e-6;
/// Slightly bent faces within this many tolerances of one plane share a corner point.
const BENT_TOLERANCE: f64 = 5.0;
/// Bevelled edges at a vertex from which its corners may use only half of each edge.
const HIGH_VALENCE: usize = 5;
/// Normalized ear area below which the reference's triangulation treats a corner as straight.
const SLIVER: f64 = 1e-6;
/// Relative band around a reference threshold inside which the port does not decide.
const BAND: f64 = 1e-9;

/// Parameters of one bevel call.
#[derive(Debug, Clone, Copy)]
pub struct BevelParams {
    pub width: f64,
    pub segments: u32,
    pub material: Option<i32>,
    pub attribution: Attribution,
    /// Model tolerance in meters.
    pub tolerance: f64,
}

/// Why a bevel leaves the port: the reference's own error, or an input outside the domain.
enum Stop {
    Error(KernelError),
    Outside(&'static str),
}

impl From<KernelError> for Stop {
    fn from(error: KernelError) -> Self {
        Stop::Error(error)
    }
}

type Step<T> = Result<T, Stop>;

/// Position as `base + sum(width * term)` over bevelled edges.
#[derive(Clone)]
struct Linear {
    base: Vec3,
    terms: Vec<(i32, Vec3)>,
}

impl Linear {
    fn fixed(base: Vec3) -> Self {
        Self { base, terms: Vec::new() }
    }

    fn with(base: Vec3, terms: &[(i32, Vec3)]) -> Self {
        let mut out = Self::fixed(base);
        for &(e, t) in terms {
            match out.terms.iter_mut().find(|(k, _)| *k == e) {
                Some(entry) => entry.1 = add(entry.1, t),
                None => out.terms.push((e, t)),
            }
        }
        out
    }

    fn evaluate(&self, width: f64) -> Vec3 {
        let mut p = self.base;
        for &(_, t) in &self.terms {
            p = add(p, scale(t, width));
        }
        p
    }
}

struct Node {
    id: i32,
    pos: Vec3,
    lin: Option<Linear>,
    vertex: Option<i32>,
    /// Ends of the unbevelled edge a sliding point runs along.
    along: Option<(i32, i32)>,
}

type NodeId = usize;

#[derive(Clone, Copy)]
enum Link {
    Edge(i32),
    Face(usize),
}

struct Profile {
    half: i32,
    /// From the side of face(half ^ 1) to the side of face(half), ends included.
    nodes: Vec<NodeId>,
    /// Halves whose strips share this chain (two at a pass-through vertex).
    halves: Vec<i32>,
    /// Face whose plane the chain lies in, when the chain borders it.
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
    point: Vec<Option<NodeId>>,
    corner: Vec<Option<NodeId>>,
    nodes: Vec<NodeId>,
    links: Vec<Link>,
    /// Face id -> its corner chain at v, in face loop order (insertion ordered).
    chains: Vec<(i32, Vec<NodeId>)>,
}

impl Fan {
    fn chain(&self, f: i32) -> Option<&Vec<NodeId>> {
        self.chains.iter().find(|(g, _)| *g == f).map(|(_, c)| c)
    }

    fn set_chain(&mut self, f: i32, chain: Vec<NodeId>) {
        match self.chains.iter_mut().find(|(g, _)| *g == f) {
            Some(entry) => entry.1 = chain,
            None => self.chains.push((f, chain)),
        }
    }

    fn bevel_count(&self) -> usize {
        self.bevelled.iter().filter(|&&b| b).count()
    }
}

type Form = Vec<(i32, f64)>;

fn mean(forms: &[Form]) -> Form {
    let mut out: Form = Vec::new();
    let share = 1.0 / (forms.len() as f64);
    for form in forms {
        for &(e, c) in form {
            match out.iter_mut().find(|(k, _)| *k == e) {
                Some(entry) => entry.1 += c * share,
                None => out.push((e, c * share)),
            }
        }
    }
    out
}

fn unit(a: Vec3, b: Vec3) -> Vec3 {
    normalize(sub(b, a))
}

fn dedupe<T: PartialEq + Copy>(items: &[T]) -> Vec<T> {
    let mut out: Vec<T> = Vec::with_capacity(items.len());
    for &item in items {
        if out.last() != Some(&item) {
            out.push(item);
        }
    }
    while out.len() > 1 && out.first() == out.last() {
        out.pop();
    }
    out
}

fn loop_area(points: &[Vec3]) -> f64 {
    length(newell(points)) / 2.0
}

/// A polygon the reference's `simple` accepts for certain: it has area and every corner turns
/// by clearly more than the triangulation's straight-corner threshold, so the convex fan applies.
fn clearly_simple(points: &[Vec3], tolerance: f64) -> bool {
    if !(loop_area(points) > tolerance * tolerance * (1.0 + BAND)) {
        return false;
    }
    let n = points.len();
    if n == 3 {
        return true;
    }
    let normal = newell(points);
    let ax = normal[0].abs();
    let ay = normal[1].abs();
    let az = normal[2].abs();
    let drop = if ax >= ay && ax >= az {
        0
    } else if ay >= az {
        1
    } else {
        2
    };
    let (mut u, mut w) = ((drop + 1) % 3, (drop + 2) % 3);
    if normal[drop] < 0.0 {
        std::mem::swap(&mut u, &mut w);
    }
    let at = |i: usize| -> (f64, f64) { (points[i % n][u], points[i % n][w]) };
    for i in 0..n {
        let (ax, ay) = at(i);
        let (bx, by) = at(i + 1);
        let (cx, cy) = at(i + 2);
        let turn = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        let d2 = |p: (f64, f64), q: (f64, f64)| (p.0 - q.0) * (p.0 - q.0) + (p.1 - q.1) * (p.1 - q.1);
        let span = d2((ax, ay), (bx, by)) + d2((bx, by), (cx, cy)) + d2((cx, cy), (ax, ay));
        if span == 0.0 || !(turn / span > 2.0 * SLIVER) {
            return false;
        }
    }
    true
}

/// Quarter-circle arc from `x` to `y` tangent to the planes `(x, nx)` and `(y, ny)`.
fn round_profile(x: Vec3, y: Vec3, nx: Vec3, ny: Vec3, segments: usize) -> (Vec<Vec3>, Option<Vec3>) {
    let straight = || -> (Vec<Vec3>, Option<Vec3>) {
        let points = (0..=segments)
            .map(|i| add(x, scale(sub(y, x), (i as f64) / (segments as f64))))
            .collect();
        (points, None)
    };
    let span = length(sub(y, x));
    if span == 0.0 {
        return straight();
    }
    let tangent_in = |d: Vec3, normal: Vec3| -> Vec3 {
        let n = normalize(normal);
        sub(d, scale(n, dot(d, n)))
    };
    let chord = sub(y, x);
    let tx = tangent_in(chord, nx);
    let ty = tangent_in(scale(chord, -1.0), ny);
    let a = dot(tx, tx);
    let b = dot(tx, ty);
    let c = dot(ty, ty);
    let denominator = a * c - b * b;
    if a < span * span * 1e-12 || c < span * span * 1e-12 || denominator <= a * c * 1e-9 {
        return straight();
    }
    let w0 = sub(x, y);
    let d = dot(tx, w0);
    let e = dot(ty, w0);
    let s = (b * e - c * d) / denominator;
    let t = (a * e - b * d) / denominator;
    if s <= 0.0 || t <= 0.0 {
        return straight();
    }
    let q = scale(add(add(x, scale(tx, s)), add(y, scale(ty, t))), 0.5);
    let leg_x = sub(x, q);
    let leg_y = sub(y, q);
    let mut points = Vec::with_capacity(segments + 1);
    points.push(x);
    for i in 1..segments {
        let phi = std::f64::consts::FRAC_PI_2 * ((i as f64) / (segments as f64));
        points.push(add(
            q,
            add(scale(leg_x, 1.0 - dmath::sin(phi)), scale(leg_y, 1.0 - dmath::cos(phi))),
        ));
    }
    points.push(y);
    (points, Some(add(leg_x, y)))
}

/// Faces of a corner patch over a closed ring of `sides` profiles (`bevel-shape.ts:patchTopology`).
fn patch_topology(sides: usize, segments: usize) -> (usize, Vec<Vec<usize>>) {
    let n = segments;
    let ring_size = sides * n;
    let mut next = ring_size;
    let ring = |s: usize, i: usize| -> usize { (s % sides) * n + i };
    let at = |s: usize, i: usize| -> usize {
        if i == n {
            ring(s + 1, 0)
        } else {
            ring(s, i)
        }
    };
    let mut faces: Vec<Vec<usize>> = Vec::new();

    if sides == 4 {
        let mut grid = vec![vec![0usize; n + 1]; n + 1];
        for i in 0..=n {
            for j in 0..=n {
                grid[i][j] = if j == 0 {
                    at(0, i)
                } else if i == n {
                    at(1, j)
                } else if j == n {
                    at(2, n - i)
                } else if i == 0 {
                    at(3, n - j)
                } else {
                    let id = next;
                    next += 1;
                    id
                };
            }
        }
        for i in 0..n {
            for j in 0..n {
                faces.push(vec![grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]]);
            }
        }
        return (next - ring_size, faces);
    }

    let q = n / 2;
    let odd = n % 2 == 1;
    let center = if odd {
        usize::MAX
    } else {
        let id = next;
        next += 1;
        id
    };
    let mut inner = [center; 3];
    if odd {
        for (s, slot) in inner.iter_mut().enumerate() {
            *slot = if q == 0 {
                at(s, 0)
            } else {
                let id = next;
                next += 1;
                id
            };
        }
    }
    let mut curve = |start: usize, end: usize| -> Vec<usize> {
        let mut out = Vec::with_capacity(q + 1);
        out.push(start);
        for _ in 1..q {
            out.push(next);
            next += 1;
        }
        out.push(end);
        out
    };
    let left: Vec<Vec<usize>> = (0..3).map(|s| curve(at(s, q), inner[s])).collect();
    let right: Vec<Vec<usize>> = if odd {
        (0..3).map(|s| curve(at(s, q + 1), inner[(s + 1) % 3])).collect()
    } else {
        left.clone()
    };
    if q > 0 {
        for s in 0..3 {
            let left_curve = &left[s];
            let right_curve = &right[(s + 2) % 3];
            let mut grid = vec![vec![0usize; q + 1]; q + 1];
            for i in 0..=q {
                for j in 0..=q {
                    grid[i][j] = if j == 0 {
                        at(s, i)
                    } else if i == q {
                        left_curve[j]
                    } else if j == q {
                        right_curve[i]
                    } else if i == 0 {
                        at((s + 2) % 3, n - j)
                    } else {
                        let id = next;
                        next += 1;
                        id
                    };
                }
            }
            for i in 0..q {
                for j in 0..q {
                    faces.push(vec![grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]]);
                }
            }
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
    (next - ring_size, faces)
}

/// Gauss-Seidel umbrella smoothing of the points after `fixed`, over the face edges.
fn relax(points: &mut [Vec3], fixed: usize, faces: &[Vec<usize>], sweeps: usize) {
    let mut neighbours: Vec<Vec<usize>> = vec![Vec::new(); points.len()];
    for face in faces {
        for i in 0..face.len() {
            let a = face[i];
            let b = face[(i + 1) % face.len()];
            if a >= fixed && !neighbours[a].contains(&b) {
                neighbours[a].push(b);
            }
            if b >= fixed && !neighbours[b].contains(&a) {
                neighbours[b].push(a);
            }
        }
    }
    for _ in 0..sweeps {
        for i in fixed..points.len() {
            let list = &neighbours[i];
            if list.is_empty() {
                continue;
            }
            let mut sum = [0.0; 3];
            for &j in list {
                sum = add(sum, points[j]);
            }
            points[i] = scale(sum, 1.0 / (list.len() as f64));
        }
    }
}

/// Interior positions of a corner patch (`bevel-shape.ts:patchPositions`).
fn patch_positions(
    sides: usize,
    segments: usize,
    ring: &[Vec3],
    interior: usize,
    faces: &[Vec<usize>],
    center: Option<Vec3>,
) -> Vec<Vec3> {
    let n = segments;
    let ring_size = ring.len();
    let total = ring_size + interior;
    let mut points: Vec<Vec3> = ring.to_vec();
    let centroid = scale(
        ring.iter().fold([0.0; 3], |sum, &p| add(sum, p)),
        1.0 / (ring_size as f64),
    );
    points.resize(total, centroid);
    if sides == 4 {
        let node = |i: usize, j: usize| -> usize {
            if i < n && j < n {
                faces[i * n + j][0]
            } else if i == n && j < n {
                faces[(n - 1) * n + j][1]
            } else if i < n {
                faces[i * n + (n - 1)][3]
            } else {
                faces[(n - 1) * n + (n - 1)][2]
            }
        };
        for i in 1..n {
            for j in 1..n {
                let u = (i as f64) / (n as f64);
                let v = (j as f64) / (n as f64);
                let p = |a: usize, b: usize| points[node(a, b)];
                let ruled = add(
                    add(scale(p(i, 0), 1.0 - v), scale(p(i, n), v)),
                    add(scale(p(0, j), 1.0 - u), scale(p(n, j), u)),
                );
                let corners = add(
                    add(scale(p(0, 0), (1.0 - u) * (1.0 - v)), scale(p(n, 0), u * (1.0 - v))),
                    add(scale(p(0, n), (1.0 - u) * v), scale(p(n, n), u * v)),
                );
                points[node(i, j)] = sub(ruled, corners);
            }
        }
    } else {
        relax(&mut points, ring_size, faces, 200);
    }
    let Some(center) = center else { return points };
    let radii: Vec<f64> = ring.iter().map(|&p| length(sub(p, center))).collect();
    let lo = radii.iter().copied().fold(f64::INFINITY, f64::min);
    let hi = radii.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if !(lo > 0.0) || hi >= lo * 6.0 {
        return points;
    }
    let by_radius = if hi <= lo * 3.0 { 1.0 } else { (6.0 - hi / lo) / 3.0 };
    let direction = normalize(
        ring.iter().fold([0.0; 3], |sum, &p| add(sum, normalize(sub(p, center)))),
    );
    let spread = ring
        .iter()
        .map(|&p| dot(normalize(sub(p, center)), direction))
        .fold(f64::INFINITY, f64::min);
    if !(spread > 0.1) {
        return points;
    }
    let share = by_radius.min(if spread >= 0.2 { 1.0 } else { (spread - 0.1) / 0.1 });
    let project = |points: &mut Vec<Vec3>| {
        for i in ring_size..total {
            let p = points[i];
            let mut weight = 0.0;
            let mut radius = 0.0;
            for (k, &r) in radii.iter().enumerate() {
                let d = sub(p, ring[k]);
                let w = 1.0 / (dot(d, d) + 1e-30);
                weight += w;
                radius += w * r;
            }
            let projected = add(center, scale(normalize(sub(p, center)), radius / weight));
            points[i] = if share == 1.0 {
                projected
            } else {
                add(p, scale(sub(projected, p), share))
            };
        }
    };
    project(&mut points);
    if sides == 3 {
        for _ in 0..3 {
            relax(&mut points, ring_size, faces, 40);
            project(&mut points);
        }
    }
    points
}

fn face_points(mesh: &EditMesh, f: i32) -> Vec<Vec3> {
    mesh.face_vertices(f).iter().map(|&v| mesh.position(v)).collect()
}

/// Outgoing halves of a vertex in rotation order, or `None` at a pinched vertex.
fn walk_fan(mesh: &EditMesh, outgoing: &[i32]) -> Option<(Vec<i32>, bool)> {
    let open = outgoing.iter().copied().find(|&o| mesh.h_face[(o ^ 1) as usize] == NONE);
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

struct Plan<'a> {
    mesh: &'a EditMesh,
    width: f64,
    tolerance: f64,
    bevelled: HashSet<i32>,
    normals: HashMap<i32, Vec3>,
    nodes: Vec<Node>,
    fixed: HashMap<i32, NodeId>,
}

impl Plan<'_> {
    fn normal(&mut self, f: i32) -> Vec3 {
        if let Some(&n) = self.normals.get(&f) {
            return n;
        }
        let n = normalize(newell(&face_points(self.mesh, f)));
        self.normals.insert(f, n);
        n
    }

    fn fixed_node(&mut self, v: i32) -> NodeId {
        if let Some(&id) = self.fixed.get(&v) {
            return id;
        }
        let p = self.mesh.position(v);
        let id = self.push(Node { id: v, pos: p, lin: Some(Linear::fixed(p)), vertex: Some(v), along: None });
        self.fixed.insert(v, id);
        id
    }

    fn push(&mut self, node: Node) -> NodeId {
        self.nodes.push(node);
        self.nodes.len() - 1
    }

    /// Whether the reference could merge faces of this fan across flat edges (a superset).
    fn may_merge(&mut self, halves: &[i32], closed: bool) -> bool {
        let mesh = self.mesh;
        let bevelled: Vec<bool> = halves.iter().map(|h| self.bevelled.contains(&(h >> 1))).collect();
        if !closed || bevelled.iter().filter(|&&b| b).count() < 2 {
            return false;
        }
        let m = halves.len();
        let mut flat = vec![false; m];
        for (i, &h) in halves.iter().enumerate() {
            if bevelled[i] || mesh.e_flags[(h >> 1) as usize] != 0 {
                continue;
            }
            let a = mesh.h_face[h as usize];
            let b = mesh.h_face[(h ^ 1) as usize];
            if a == NONE || b == NONE || a == b {
                continue;
            }
            let c = dot(self.normal(a), self.normal(b));
            let bend = (2.0 * (1.0 - c)).max(0.0).sqrt();
            flat[i] = c > 1.0 - 2.0 * FLAT_COSINE
                || bend * self.width <= 2.0 * self.tolerance * BENT_TOLERANCE;
        }
        let Some(start) = bevelled.iter().position(|&b| b) else { return false };
        let mut run: Vec<usize> = Vec::new();
        for k in 1..=m {
            let i = (start + k) % m;
            if !bevelled[i] {
                run.push(i);
                continue;
            }
            if !run.is_empty() && run.iter().all(|&j| flat[j]) {
                return true;
            }
            run.clear();
        }
        false
    }

    /// Sliding points, corner points and per-face corner chains of one affected vertex.
    fn build_fan(&mut self, v: i32, halves: Vec<i32>, closed: bool) -> Step<Fan> {
        if self.may_merge(&halves, closed) {
            return Err(Stop::Outside("flat edges between bevelled edges merge faces"));
        }
        let mesh = self.mesh;
        let width = self.width;
        let m = halves.len();
        let slots = if closed { m } else { m - 1 };
        let bevelled: Vec<bool> = halves.iter().map(|h| self.bevelled.contains(&(h >> 1))).collect();
        let p = mesh.position(v);
        let far = |i: usize| mesh.position(mesh.h_vert[(halves[i % m] ^ 1) as usize]);
        let face = |i: usize| mesh.h_face[halves[i % m] as usize];
        let edge_of = |i: usize| halves[i % m] >> 1;
        let slot_normals: Vec<Vec3> = (0..slots).map(|i| self.normal(face(i))).collect();
        let inward = |i: usize, outgoing: bool| -> Vec3 {
            let d = if outgoing { unit(p, far(i)) } else { unit(far((i + 1) % m), p) };
            normalize(cross(slot_normals[i], d))
        };

        let mut corner: Vec<Option<NodeId>> = Vec::with_capacity(slots);
        for i in 0..slots {
            if !(bevelled[i] && bevelled[(i + 1) % m]) {
                corner.push(None);
                continue;
            }
            let io = inward(i, true);
            let ii = inward(i, false);
            let c = dot(io, ii);
            let det = 1.0 - c * c;
            if det < 1e-6 && c < 0.0 {
                return Err(Stop::Error(KernelError::degenerate(
                    "edges",
                    "no face folds back on itself at a bevelled corner",
                )));
            }
            let terms = if det < 1e-6 {
                [(edge_of(i), scale(io, 0.5)), (edge_of(i + 1), scale(ii, 0.5))]
            } else {
                [
                    (edge_of(i), scale(sub(io, scale(ii, c)), 1.0 / det)),
                    (edge_of(i + 1), scale(sub(ii, scale(io, c)), 1.0 / det)),
                ]
            };
            let id = self.push(Node {
                id: NONE,
                pos: p,
                lin: Some(Linear::with(p, &terms)),
                vertex: None,
                along: None,
            });
            corner.push(Some(id));
        }

        // Slide distance along each unbevelled edge, as a linear form of the widths.
        let mut distance: Vec<Option<Form>> = Vec::with_capacity(m);
        for i in 0..m {
            if bevelled[i] {
                distance.push(None);
                continue;
            }
            let t = unit(p, far(i));
            let mut candidates: Vec<Form> = Vec::new();
            let before = (i + m - 1) % m;
            if (closed || i >= 1) && bevelled[before] {
                let s = dot(t, inward(before, true));
                if s > MIN_SINE {
                    candidates.push(vec![(edge_of(before), 1.0 / s)]);
                }
            }
            if i < slots && bevelled[(i + 1) % m] {
                let s = dot(t, inward(i, false));
                if s > MIN_SINE {
                    candidates.push(vec![(edge_of(i + 1), 1.0 / s)]);
                }
            }
            distance.push(if candidates.is_empty() { None } else { Some(mean(&candidates)) });
        }
        let slide = |form: &Form| -> f64 { form.iter().map(|&(_, c)| c * width).sum() };
        if closed && m > 2 {
            for i in 0..m {
                if bevelled[i] || distance[i].is_some() {
                    continue;
                }
                let t = unit(p, far(i));
                let mut continued: Vec<Form> = Vec::new();
                let mut run: Vec<Form> = Vec::new();
                for step in [1isize, -1] {
                    let mut crossed: Vec<usize> = Vec::new();
                    let mut reached = false;
                    let mut j = i as isize + step;
                    for _ in 0..m {
                        let at = j.rem_euclid(m as isize) as usize;
                        let slot = if step > 0 { (at + m - 1) % m } else { at };
                        crossed.push(slot);
                        if bevelled[at] {
                            let plane = slot_normals[slot];
                            let s = dot(t, inward(slot, step < 0));
                            if s > MIN_SINE
                                && crossed.iter().all(|&g| dot(slot_normals[g], plane) >= CONTINUED_COSINE)
                            {
                                continued.push(vec![(edge_of(at), 1.0 / s)]);
                            }
                            break;
                        }
                        if let Some(d) = &distance[at] {
                            if !reached {
                                run.push(d.clone());
                                reached = true;
                            }
                        }
                        j += step;
                    }
                }
                let bevels: Vec<i32> = (0..m).filter(|&j| bevelled[j]).map(|j| halves[j] >> 1).collect();
                let like = if run.is_empty() {
                    bevels.iter().map(|&e| (e, 1.0 / (bevels.len() as f64))).collect()
                } else {
                    mean(&run)
                };
                let room = length(sub(far(i), p)) * (1.0 - KEEP);
                let crossing = if continued.is_empty() { None } else { Some(mean(&continued)) };
                distance[i] = Some(match crossing {
                    Some(line) if slide(&like) > room && slide(&line) <= room => line,
                    _ => like,
                });
            }
        }

        let kept = self.fixed_node(v);
        let mut point: Vec<Option<NodeId>> = Vec::with_capacity(m);
        for i in 0..m {
            if bevelled[i] {
                point.push(None);
                continue;
            }
            let Some(d) = &distance[i] else {
                point.push(Some(kept));
                continue;
            };
            let t = unit(p, far(i));
            let terms: Vec<(i32, Vec3)> = d.iter().map(|&(e, c)| (e, scale(t, c))).collect();
            let id = self.push(Node {
                id: NONE,
                pos: p,
                lin: Some(Linear::with(p, &terms)),
                vertex: None,
                along: Some((v, mesh.h_vert[(halves[i] ^ 1) as usize])),
            });
            point.push(Some(id));
        }

        let mut fan = Fan {
            v,
            closed,
            slots,
            slot_faces: (0..slots).map(face).collect(),
            point,
            corner,
            nodes: Vec::new(),
            links: Vec::new(),
            chains: Vec::new(),
            bevelled,
            halves,
        };
        for i in 0..slots {
            let j = (i + 1) % m;
            let chain: Vec<NodeId> = match (fan.bevelled[i], fan.bevelled[j]) {
                (true, true) => vec![fan.corner[i].unwrap_or(kept)],
                (true, false) => vec![fan.point[j].unwrap_or(kept)],
                (false, true) => vec![fan.point[i].unwrap_or(kept)],
                (false, false) => {
                    let a = fan.point[j].unwrap_or(kept);
                    let b = fan.point[i].unwrap_or(kept);
                    if closed {
                        vec![a, b]
                    } else {
                        vec![a, kept, b]
                    }
                }
            };
            let f = fan.slot_faces[i];
            fan.set_chain(f, dedupe(&chain));
        }
        Ok(fan)
    }
}

enum Item {
    Node(NodeId),
    Link(Link),
}

/// Ring order of a fan and the profiles of its bevelled edges (topology only).
fn link_fan(
    fan: &mut Fan,
    n: usize,
    nodes: &mut Vec<Node>,
    profiles: &mut Vec<Profile>,
    index: &mut HashMap<(i32, i32), usize>,
) {
    let m = fan.halves.len();
    let mut items: Vec<Item> = Vec::new();
    for i in 0..m {
        match (fan.bevelled[i], fan.point[i]) {
            (true, _) => items.push(Item::Link(Link::Edge(fan.halves[i]))),
            (false, Some(id)) => items.push(Item::Node(id)),
            (false, None) => {}
        }
        if i >= fan.slots {
            continue;
        }
        let j = (i + 1) % m;
        if fan.bevelled[i] && fan.bevelled[j] {
            if let Some(id) = fan.corner[i] {
                items.push(Item::Node(id));
            }
        } else if !fan.bevelled[i] && !fan.bevelled[j] {
            items.push(Item::Link(Link::Face(i)));
        }
    }
    if fan.closed {
        if let Some(first) = items.iter().position(|item| matches!(item, Item::Node(_))) {
            items.rotate_left(first);
        }
    }
    fan.nodes = items.iter().filter_map(|item| if let Item::Node(id) = item { Some(*id) } else { None }).collect();
    fan.links = items.iter().filter_map(|item| if let Item::Link(l) = item { Some(*l) } else { None }).collect();
    let k = fan.nodes.len();
    for j in 0..fan.links.len() {
        let Link::Edge(half) = fan.links[j] else { continue };
        let x = fan.nodes[j];
        let y = fan.nodes[(j + 1) % k];
        let e = half >> 1;
        let other = if fan.closed && k == 2 { Some(fan.links[1 - j]) } else { None };
        if let Some(Link::Edge(other_half)) = other {
            if let Some(&shared) = index.get(&(fan.v, other_half >> 1)) {
                let mut reversed = profiles[shared].nodes.clone();
                reversed.reverse();
                let copy = Profile {
                    half,
                    nodes: reversed,
                    halves: profiles[shared].halves.clone(),
                    plane: profiles[shared].plane,
                    center: profiles[shared].center,
                };
                index.insert((fan.v, e), profiles.len());
                profiles.push(copy);
                continue;
            }
        }
        let chain: Vec<NodeId> = if x == y {
            vec![x; n + 1]
        } else {
            let mut chain = Vec::with_capacity(n + 1);
            chain.push(x);
            for _ in 1..n {
                let pos = nodes[x].pos;
                nodes.push(Node { id: NONE, pos, lin: None, vertex: None, along: None });
                chain.push(nodes.len() - 1);
            }
            chain.push(y);
            chain
        };
        let plane = match other {
            Some(Link::Face(slot)) => Some(fan.slot_faces[slot]),
            _ => None,
        };
        if let Some(plane_face) = plane {
            if n > 1 {
                if let Some(existing) = fan.chain(plane_face).cloned() {
                    let mut interior: Vec<NodeId> = chain[1..n].to_vec();
                    if existing.first() != Some(&x) {
                        interior.reverse();
                    }
                    let mut joined = Vec::with_capacity(n + 1);
                    joined.push(existing[0]);
                    joined.extend(interior);
                    joined.push(existing[existing.len() - 1]);
                    fan.set_chain(plane_face, joined);
                }
            }
        }
        index.insert((fan.v, e), profiles.len());
        profiles.push(Profile {
            half,
            nodes: chain,
            halves: match other {
                Some(Link::Edge(other_half)) => vec![half, other_half],
                _ => vec![half],
            },
            plane,
            center: None,
        });
    }
}

/// Corner faces of a closed fan: a patch for round three- and four-sided corners whose sides
/// are all profiles, else one n-gon.
fn cap_faces(
    fan: &Fan,
    n: usize,
    nodes: &mut Vec<Node>,
    profiles: &[Profile],
    index: &HashMap<(i32, i32), usize>,
) -> Vec<Vec<NodeId>> {
    let k = fan.nodes.len();
    let mut ring: Vec<NodeId> = Vec::new();
    for (j, link) in fan.links.iter().enumerate() {
        match *link {
            Link::Face(_) => ring.push(fan.nodes[j]),
            Link::Edge(half) => {
                let side = &profiles[index[&(fan.v, half >> 1)]].nodes;
                ring.extend_from_slice(&side[..side.len() - 1]);
            }
        }
    }
    let patterned =
        n > 1 && (k == 3 || k == 4) && fan.links.iter().all(|l| matches!(l, Link::Edge(_)));
    if !patterned {
        return vec![ring];
    }
    let (interior, faces) = patch_topology(k, n);
    let mut sum = [0.0; 3];
    let mut complete = true;
    for link in &fan.links {
        let Link::Edge(half) = *link else { continue };
        match profiles[index[&(fan.v, half >> 1)]].center {
            Some(c) => sum = add(sum, c),
            None => complete = false,
        }
    }
    let center = if complete { Some(scale(sum, 1.0 / (fan.links.len() as f64))) } else { None };
    let ring_points: Vec<Vec3> = ring.iter().map(|&id| nodes[id].pos).collect();
    let positions = patch_positions(k, n, &ring_points, interior, &faces, center);
    let mut ids = ring.clone();
    for &pos in &positions[ring.len()..] {
        nodes.push(Node { id: NONE, pos, lin: None, vertex: None, along: None });
        ids.push(nodes.len() - 1);
    }
    faces.iter().map(|face| face.iter().map(|&i| ids[i]).collect()).collect()
}

fn pair_key(a: i32, b: i32) -> (i32, i32) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Split a loop that is not planar within ten tolerances: quads along their shorter diagonal.
/// Larger non-planar loops, and thresholds too close to call, are outside the domain.
fn planarize(mesh: &EditMesh, ids: &[i32], tolerance: f64) -> Step<Vec<Vec<i32>>> {
    if ids.len() == 3 {
        return Ok(vec![ids.to_vec()]);
    }
    let points: Vec<Vec3> = ids.iter().map(|&v| mesh.position(v)).collect();
    let nrm = normalize(newell(&points));
    let origin = points[0];
    let deviation = points
        .iter()
        .map(|&q| dot(sub(q, origin), nrm).abs())
        .fold(f64::NEG_INFINITY, f64::max);
    let limit = tolerance * 10.0;
    if (deviation - limit).abs() <= limit * 1e-6 {
        return Err(Stop::Outside("a planarity threshold too close to call"));
    }
    if deviation <= limit {
        return Ok(vec![ids.to_vec()]);
    }
    if ids.len() != 4 {
        return Err(Stop::Outside("a non-planar face with more than four corners"));
    }
    let ac = length(sub(points[2], points[0]));
    let bd = length(sub(points[3], points[1]));
    if (ac - bd).abs() <= ac.max(bd) * BAND {
        return Err(Stop::Outside("a quad with diagonals too close to call"));
    }
    let (a, b, c, d) = (ids[0], ids[1], ids[2], ids[3]);
    Ok(if ac <= bd {
        vec![vec![a, b, c], vec![a, c, d]]
    } else {
        vec![vec![b, c, d], vec![b, d, a]]
    })
}

type Triangle = ([Vec3; 3], [i32; 3]);

fn triangle_normal(t: &[Vec3; 3]) -> Vec3 {
    cross(sub(t[1], t[0]), sub(t[2], t[0]))
}

/// Largest distance of `t`'s corners from the plane of `plane`, or infinity for a degenerate plane.
fn plane_reach(t: &[Vec3; 3], plane: &[Vec3; 3]) -> f64 {
    let n = triangle_normal(plane);
    let l = length(n);
    if l == 0.0 {
        return f64::INFINITY;
    }
    t.iter().map(|&p| (dot(sub(p, plane[0]), n) / l).abs()).fold(0.0, f64::max)
}

/// Effective width of the overlap of two triangles projected into the plane of `a`.
fn overlap_width(a: &[Vec3; 3], b: &[Vec3; 3]) -> f64 {
    let n = triangle_normal(a);
    let l = length(n);
    if l == 0.0 {
        return f64::INFINITY;
    }
    let abs = [n[0].abs(), n[1].abs(), n[2].abs()];
    let drop = if abs[0] >= abs[1] && abs[0] >= abs[2] {
        0
    } else if abs[1] >= abs[2] {
        1
    } else {
        2
    };
    let (i, j) = ((drop + 1) % 3, (drop + 2) % 3);
    let project = |t: &[Vec3; 3]| -> Vec<[f64; 2]> {
        let mut poly: Vec<[f64; 2]> = t.iter().map(|p| [p[i], p[j]]).collect();
        if signed_area(&poly) < 0.0 {
            poly.reverse();
        }
        poly
    };
    let mut clipped = project(a);
    let clip = project(b);
    for k in 0..3 {
        if clipped.is_empty() {
            break;
        }
        let e0 = clip[k];
        let e1 = clip[(k + 1) % 3];
        let side = |p: [f64; 2]| (e1[0] - e0[0]) * (p[1] - e0[1]) - (e1[1] - e0[1]) * (p[0] - e0[0]);
        let mut next: Vec<[f64; 2]> = Vec::new();
        for m in 0..clipped.len() {
            let p = clipped[m];
            let q = clipped[(m + 1) % clipped.len()];
            let sp = side(p);
            let sq = side(q);
            if sp >= 0.0 {
                next.push(p);
            }
            if (sp >= 0.0) != (sq >= 0.0) {
                let s = sp / (sp - sq);
                next.push([p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s]);
            }
        }
        clipped = next;
    }
    if clipped.len() < 3 {
        return 0.0;
    }
    let area = signed_area(&clipped).abs();
    let mut perimeter = 0.0;
    for m in 0..clipped.len() {
        let p = clipped[m];
        let q = clipped[(m + 1) % clipped.len()];
        perimeter += dmath::hypot2(q[0] - p[0], q[1] - p[1]);
    }
    if perimeter == 0.0 {
        return 0.0;
    }
    2.0 * area / perimeter / (abs[drop] / l)
}

fn signed_area(poly: &[[f64; 2]]) -> f64 {
    let mut sum = 0.0;
    for k in 0..poly.len() {
        let p = poly[k];
        let q = poly[(k + 1) % poly.len()];
        sum += p[0] * q[1] - q[0] * p[1];
    }
    sum / 2.0
}

/// Whether segment `p q` could pierce triangle `t` (a superset of the reference's exact test).
fn may_pierce(p: Vec3, q: Vec3, t: &[Vec3; 3], reach: f64) -> bool {
    let n = triangle_normal(t);
    let l = length(n);
    if l == 0.0 {
        return true;
    }
    let dp = dot(sub(p, t[0]), n) / l;
    let dq = dot(sub(q, t[0]), n) / l;
    if (dp > reach && dq > reach) || (dp < -reach && dq < -reach) {
        return false;
    }
    let inside = |x: Vec3| -> bool {
        let margin = -1e-7 * l * l;
        (0..3).all(|k| dot(cross(sub(t[(k + 1) % 3], t[k]), sub(x, t[k])), n) >= margin)
    };
    if dp * dq < 0.0 {
        return inside(add(p, scale(sub(q, p), dp / (dp - dq))));
    }
    // An end within reach of the plane touches it there; only a segment lying in the plane
    // can also meet the triangle between its ends.
    let (near_p, near_q) = (dp.abs() <= reach, dq.abs() <= reach);
    (near_p && inside(p)) || (near_q && inside(q)) || (near_p && near_q && inside(scale(add(p, q), 0.5)))
}

/// Whether two triangles of different faces could be in crossing contact.
fn may_cross(a: &Triangle, b: &Triangle, tolerance: f64) -> bool {
    let shared: Vec<i32> = a.1.iter().copied().filter(|v| b.1.contains(v)).collect();
    if shared.len() == 3 {
        return false;
    }
    let flat = plane_reach(&a.0, &b.0) <= 2.0 * tolerance && plane_reach(&b.0, &a.0) <= 2.0 * tolerance;
    if flat || shared.len() == 2 {
        return flat && overlap_width(&a.0, &b.0) > tolerance * 0.5;
    }
    let reach = tolerance * 1e-3;
    let edges = |t: &Triangle, skip: Option<i32>| -> Vec<(Vec3, Vec3)> {
        (0..3)
            .filter(|&k| skip.is_none_or(|v| t.1[k] != v && t.1[(k + 1) % 3] != v))
            .map(|k| (t.0[k], t.0[(k + 1) % 3]))
            .collect()
    };
    let skip = shared.first().copied();
    edges(a, skip).iter().any(|&(p, q)| may_pierce(p, q, &b.0, reach))
        || edges(b, skip).iter().any(|&(p, q)| may_pierce(p, q, &a.0, reach))
}

/// Whether a written face could touch another part or cross a face of its own (a superset of
/// the reference's contact test, which then shrinks the widths).
fn may_contact(mesh: &EditMesh, written: &HashSet<i32>, tolerance: f64) -> bool {
    let faces = mesh.faces();
    let mut component: HashMap<i32, usize> = HashMap::with_capacity(faces.len());
    let mut count = 0usize;
    for &seed in &faces {
        if component.contains_key(&seed) {
            continue;
        }
        let mut stack = vec![seed];
        component.insert(seed, count);
        while let Some(f) = stack.pop() {
            for h in mesh.face_halves(f) {
                let g = mesh.h_face[(h ^ 1) as usize];
                if g != NONE && !component.contains_key(&g) {
                    component.insert(g, count);
                    stack.push(g);
                }
            }
        }
        count += 1;
    }
    struct Shape {
        f: i32,
        verts: Vec<i32>,
        points: Vec<Vec3>,
        lo: Vec3,
        hi: Vec3,
    }
    let shape = |f: i32| -> Shape {
        let verts = mesh.face_vertices(f);
        let points: Vec<Vec3> = verts.iter().map(|&v| mesh.position(v)).collect();
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for p in &points {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
        Shape { f, verts, points, lo, hi }
    };
    let apart = |alo: &Vec3, ahi: &Vec3, blo: &Vec3, bhi: &Vec3| -> bool {
        (0..3).any(|k| alo[k] > bhi[k] + tolerance || blo[k] > ahi[k] + tolerance)
    };
    let fan = |s: &Shape| -> Vec<Triangle> {
        (1..s.points.len() - 1)
            .map(|i| ([s.points[0], s.points[i], s.points[i + 1]], [s.verts[0], s.verts[i], s.verts[i + 1]]))
            .collect()
    };
    let shapes: Vec<Shape> = faces.iter().map(|&f| shape(f)).collect();
    for a in shapes.iter().filter(|s| written.contains(&s.f)) {
        let mut fan_a: Option<Vec<Triangle>> = None;
        for b in &shapes {
            if b.f == a.f || (written.contains(&b.f) && b.f < a.f) {
                continue;
            }
            if apart(&a.lo, &a.hi, &b.lo, &b.hi) {
                continue;
            }
            if component[&a.f] != component[&b.f] {
                return true;
            }
            let mut sa = a.verts.clone();
            let mut sb = b.verts.clone();
            sa.sort_unstable();
            sb.sort_unstable();
            if sa == sb {
                continue;
            }
            if !clearly_simple(&a.points, tolerance) || !clearly_simple(&b.points, tolerance) {
                return true;
            }
            let ta = fan_a.get_or_insert_with(|| fan(a));
            for tb in fan(b) {
                if ta.iter().any(|t| may_cross(t, &tb, tolerance)) {
                    return true;
                }
            }
        }
    }
    false
}

fn bevel_core(mesh: &mut EditMesh, selected: &[i32], params: &BevelParams) -> Step<(usize, usize)> {
    let BevelParams { width, segments, material, attribution, tolerance } = *params;
    if !(width.is_finite() && width > 0.0) {
        return Err(Stop::Error(KernelError::invalid_value("width", "width is greater than 0")));
    }
    if segments < 1 || segments > MAX_SEGMENTS {
        return Err(Stop::Error(KernelError::invalid_value(
            "segments",
            "segments is an integer from 1 to 64",
        )));
    }
    let n = segments as usize;
    let mut edges: Vec<i32> = selected.iter().copied().filter(|&e| mesh.is_edge_alive(e)).collect();
    edges.sort_unstable();
    edges.dedup();
    if edges.is_empty() {
        return Err(Stop::Error(KernelError::selection_empty("edges", "no edges selected")));
    }
    if edges.iter().any(|&e| mesh.is_boundary_edge(e)) {
        return Err(Stop::Error(KernelError::precondition(
            "edges",
            "every bevelled edge has a face on both sides",
        )));
    }
    if edges.iter().any(|&e| mesh.h_face[(e * 2) as usize] == mesh.h_face[(e * 2 + 1) as usize]) {
        return Err(Stop::Error(KernelError::precondition(
            "edges",
            "every bevelled edge separates two different faces",
        )));
    }
    let backup = mesh.clone();
    let mut affected: Vec<i32> = Vec::new();
    for &e in &edges {
        affected.extend(backup.edge_vertices(e));
    }
    affected.sort_unstable();
    affected.dedup();
    let affected_set: HashSet<i32> = affected.iter().copied().collect();
    let mut outgoing: HashMap<i32, Vec<i32>> = HashMap::new();
    for e in backup.edges() {
        for h in [e * 2, e * 2 + 1] {
            let v = backup.h_vert[h as usize];
            if affected_set.contains(&v) {
                outgoing.entry(v).or_default().push(h);
            }
        }
    }

    // ---- 1. compute: fans, sliding and corner points as linear forms of the width ----
    let mut plan = Plan {
        mesh: &backup,
        width,
        tolerance,
        bevelled: edges.iter().copied().collect(),
        normals: HashMap::new(),
        nodes: Vec::new(),
        fixed: HashMap::new(),
    };
    let mut fans: Vec<Fan> = Vec::with_capacity(affected.len());
    for &v in &affected {
        let mut out = outgoing.remove(&v).unwrap_or_default();
        out.sort_unstable();
        let Some((halves, closed)) = walk_fan(&backup, &out) else {
            return Err(Stop::Error(KernelError::precondition(
                "edges",
                "every bevelled edge ends at a manifold vertex (one fan of faces)",
            )));
        };
        fans.push(plan.build_fan(v, halves, closed)?);
    }
    let fan_of: HashMap<i32, usize> = fans.iter().enumerate().map(|(i, fan)| (fan.v, i)).collect();
    let mut profiles: Vec<Profile> = Vec::new();
    let mut profile_of: HashMap<(i32, i32), usize> = HashMap::new();
    let mut caps: Vec<usize> = Vec::new();
    for (i, fan) in fans.iter_mut().enumerate() {
        link_fan(fan, n, &mut plan.nodes, &mut profiles, &mut profile_of);
        if fan.closed && fan.nodes.len() >= 3 {
            caps.push(i);
        }
    }

    // ---- material inference (before any change) ----
    let same_material = |faces: &[i32]| -> bool {
        faces.iter().all(|&f| backup.f_material[f as usize] == backup.f_material[faces[0] as usize])
    };
    if material.is_none() {
        let mixed = edges
            .iter()
            .any(|&e| !same_material(&[backup.h_face[(e * 2) as usize], backup.h_face[(e * 2 + 1) as usize]]))
            || caps.iter().any(|&i| !same_material(&fans[i].slot_faces));
        if mixed {
            return Err(Stop::Error(KernelError::invalid_value(
                "material",
                "the faces around each bevel use one material slot, or `material` names the slot",
            )));
        }
    }
    if backup.channels.iter().any(|c| c.is_some()) {
        return Err(Stop::Outside("corner channels"));
    }

    let mut touched: Vec<i32> = fans.iter().flat_map(|fan| fan.slot_faces.iter().copied()).collect();
    touched.sort_unstable();
    touched.dedup();

    // ---- 2. the requested width keeps every touched face's edges, orientation and shape ----
    let chain_of = |plan: &mut Plan, f: i32, v: i32| -> Vec<NodeId> {
        match fan_of.get(&v).and_then(|&i| fans[i].chain(f)) {
            Some(chain) => chain.clone(),
            None => vec![plan.fixed_node(v)],
        }
    };
    for &f in &touched {
        let mut moved: Vec<Vec3> = Vec::new();
        for h in backup.face_halves(f) {
            let a = backup.h_vert[h as usize];
            let b = backup.h_vert[backup.h_next[h as usize] as usize];
            let chain_a = chain_of(&mut plan, f, a);
            let chain_b = chain_of(&mut plan, f, b);
            for &id in &chain_a {
                if let Some(lin) = &plan.nodes[id].lin {
                    moved.push(lin.evaluate(width));
                }
            }
            let from = chain_a[chain_a.len() - 1];
            let to = chain_b[0];
            let pa = backup.position(a);
            let pb = backup.position(b);
            let t = unit(pa, pb);
            let l = length(sub(pb, pa));
            let along = |id: NodeId| -> f64 {
                plan.nodes[id].lin.as_ref().map_or(0.0, |lin| lin.terms.iter().map(|&(_, term)| dot(term, t)).sum())
            };
            let retract_from = along(from) * width;
            let retract_to = -along(to) * width;
            if retract_from + retract_to > l * (1.0 - KEEP) * (1.0 - BAND) {
                return Err(Stop::Outside("the width needs a clamp"));
            }
            if plan.bevelled.contains(&(h >> 1)) {
                for (v, retract) in [(a, retract_from), (b, retract_to)] {
                    let crowded = fan_of.get(&v).is_some_and(|&i| fans[i].bevel_count() >= HIGH_VALENCE);
                    if crowded && retract > (l / 2.0) * (1.0 - KEEP) * (1.0 - BAND) {
                        return Err(Stop::Outside("the width needs a clamp at a crowded vertex"));
                    }
                }
            }
        }
        let before = face_points(&backup, f);
        if !clearly_simple(&before, tolerance)
            || !clearly_simple(&moved, tolerance)
            || !(dot(newell(&moved), newell(&before)) > 0.0)
        {
            return Err(Stop::Outside("a touched face that is not strictly convex"));
        }
    }

    // ---- 3. place ----
    let mut nodes = std::mem::take(&mut plan.nodes);
    for node in &mut nodes {
        if let Some(lin) = &node.lin {
            node.pos = lin.evaluate(width);
        }
    }
    for index in 0..profiles.len() {
        let (x, y) = (profiles[index].nodes[0], profiles[index].nodes[n]);
        if x == y || n == 1 || profiles[index].half != profiles[index].halves[0] {
            continue;
        }
        let h0 = profiles[index].halves[0];
        let mut nx = plan.normal(backup.h_face[(h0 ^ 1) as usize]);
        let mut ny = plan.normal(backup.h_face[h0 as usize]);
        if let Some(&h1) = profiles[index].halves.get(1) {
            nx = add(nx, plan.normal(backup.h_face[h1 as usize]));
            ny = add(ny, plan.normal(backup.h_face[(h1 ^ 1) as usize]));
        }
        let (points, center) = round_profile(nodes[x].pos, nodes[y].pos, nx, ny, n);
        if center.is_some() {
            profiles[index].center = center;
        }
        let plane = profiles[index].plane.map(|f| plan.normal(f));
        for i in 1..n {
            let mut p = points[i];
            if let Some(np) = plane {
                p = sub(p, scale(np, dot(sub(p, nodes[x].pos), np)));
            }
            nodes[profiles[index].nodes[i]].pos = p;
        }
    }
    let cap_loops: Vec<(usize, Vec<Vec<NodeId>>)> = caps
        .iter()
        .map(|&i| (i, cap_faces(&fans[i], n, &mut nodes, &profiles, &profile_of)))
        .collect();

    // Every selected edge is replaced by faces with area.
    let end_profiles = |e: i32| -> (Vec<NodeId>, Vec<NodeId>) {
        let [a, b] = backup.edge_vertices(e);
        let mut at_a = profiles[profile_of[&(a, e)]].nodes.clone();
        at_a.reverse();
        (at_a, profiles[profile_of[&(b, e)]].nodes.clone())
    };
    let mut strips: Vec<(i32, Vec<[NodeId; 4]>)> = Vec::with_capacity(edges.len());
    for &e in &edges {
        let (pa, pb) = end_profiles(e);
        let loops: Vec<[NodeId; 4]> = (0..n).map(|i| [pb[i], pa[i], pa[i + 1], pb[i + 1]]).collect();
        let area: f64 = loops
            .iter()
            .map(|lp| loop_area(&lp.iter().map(|&id| nodes[id].pos).collect::<Vec<_>>()))
            .sum();
        if !(area > tolerance * tolerance * (1.0 + BAND)) {
            return Err(Stop::Outside("a bevelled edge without room"));
        }
        strips.push((e, loops));
    }

    // ---- 4. disconnect, displace and fill ----
    let mut order: Vec<NodeId> = Vec::new();
    let mut listed = vec![false; nodes.len()];
    let mut list = |ids: &[NodeId]| {
        for &id in ids {
            if !listed[id] {
                listed[id] = true;
                order.push(id);
            }
        }
    };
    for fan in &fans {
        for (_, chain) in &fan.chains {
            list(chain);
        }
        list(&fan.nodes);
    }
    for profile in &profiles {
        list(&profile.nodes);
    }
    for (_, loops) in &cap_loops {
        for lp in loops {
            list(lp);
        }
    }
    let mut parent: HashMap<i32, (i32, i32)> = HashMap::new();
    for &id in &order {
        if let Some(v) = nodes[id].vertex {
            nodes[id].id = v;
            continue;
        }
        let p = nodes[id].pos;
        let v = mesh.add_vertex(p[0], p[1], p[2])?;
        nodes[id].id = v;
        if let Some(along) = nodes[id].along {
            parent.insert(v, along);
        }
    }

    // Rewrite the touched faces around their corner chains, keeping attributes and edge intent.
    let mut flags: HashMap<(i32, i32), u8> = HashMap::new();
    let mut rewrites: Vec<(i32, Vec<i32>)> = Vec::with_capacity(touched.len());
    for &f in &touched {
        let mut lp: Vec<i32> = Vec::new();
        for h in backup.face_halves(f) {
            let v = backup.h_vert[h as usize];
            let flag = backup.e_flags[(h >> 1) as usize];
            if flag != 0 {
                flags.insert(pair_key(v, backup.h_vert[backup.h_next[h as usize] as usize]), flag);
            }
            match fan_of.get(&v).and_then(|&i| fans[i].chain(f)) {
                Some(chain) => lp.extend(chain.iter().map(|&id| nodes[id].id)),
                None => lp.push(v),
            }
        }
        rewrites.push((f, lp));
    }
    for &(f, _) in &rewrites {
        mesh.remove_face(f);
    }
    let mut written: HashSet<i32> = HashSet::new();
    let mut rewritten: Vec<i32> = Vec::with_capacity(rewrites.len());
    for (f, lp) in &rewrites {
        let Ok(g) = mesh.add_face(lp, 0) else { return Err(Stop::Outside("a rewritten face the mesh refuses")) };
        backup.copy_face_attributes_to(*f, mesh, g);
        written.insert(g);
        rewritten.push(g);
    }
    for &g in &rewritten {
        for h in mesh.face_halves(g) {
            let a = mesh.h_vert[h as usize];
            let b = mesh.h_vert[mesh.h_next[h as usize] as usize];
            let intent = match flags.get(&pair_key(a, b)) {
                Some(&own) => own,
                None => {
                    let pa = parent.get(&a).copied();
                    let pb = parent.get(&b).copied();
                    let source = match (pa, pb) {
                        (Some(x), None) if x.0 == b || x.1 == b => Some(x),
                        (Some(x), Some(y)) if pair_key(x.0, x.1) == pair_key(y.0, y.1) => Some(x),
                        (_, Some(y)) if y.0 == a || y.1 == a => Some(y),
                        _ => None,
                    };
                    source.and_then(|s| flags.get(&pair_key(s.0, s.1)).copied()).unwrap_or(0)
                }
            };
            if intent != 0 {
                mesh.e_flags[(h >> 1) as usize] = intent;
            }
        }
    }

    let labelled = attribution.label != 0;
    let bevel_role = if labelled { mesh.name_index_role("bevel") } else { 0 };
    let corner_role = if labelled { mesh.name_index_role("corner") } else { 0 };
    let tag_count = backup.tag_names.len() as i32;
    let add_new = |mesh: &mut EditMesh,
                       lp: &[NodeId],
                       role: i32,
                       sources: &[i32],
                       written: &mut HashSet<i32>|
     -> Step<usize> {
        let ids = dedupe(&lp.iter().map(|&id| nodes[id].id).collect::<Vec<_>>());
        if ids.len() < 3 {
            return Ok(0);
        }
        let pieces = planarize(mesh, &ids, tolerance)?;
        for piece in &pieces {
            let Ok(g) = mesh.add_face(piece, 0) else { return Err(Stop::Outside("a bevel face the mesh refuses")) };
            backup.copy_face_attributes_to(sources[0], mesh, g);
            let gu = g as usize;
            mesh.f_flags[gu] |= FACE_EDGE_ROUND;
            mesh.f_material[gu] = material.unwrap_or(backup.f_material[sources[0] as usize]);
            let words = mesh.tag_words;
            mesh.f_tags[gu * words..(gu + 1) * words].fill(0);
            for t in 0..tag_count {
                if sources.iter().all(|&f| backup.has_tag(f, t)) {
                    mesh.add_tag(g, t);
                }
            }
            if attribution.tag >= 0 {
                mesh.add_tag(g, attribution.tag);
            }
            mesh.f_label[gu] = attribution.label;
            mesh.f_role[gu] = role;
            written.insert(g);
        }
        Ok(pieces.len())
    };
    let mut bevel_count = 0usize;
    let mut corner_count = 0usize;
    for (e, loops) in &strips {
        let sources = [backup.h_face[(e * 2) as usize], backup.h_face[(e * 2 + 1) as usize]];
        for lp in loops {
            bevel_count += add_new(mesh, lp, bevel_role, &sources, &mut written)?;
        }
    }
    for (i, loops) in &cap_loops {
        for lp in loops {
            corner_count += add_new(mesh, lp, corner_role, &fans[*i].slot_faces, &mut written)?;
        }
    }

    // Edge intent of the bevelled edges moves to the strip rims.
    for &e in &edges {
        let edge_flags = backup.e_flags[e as usize];
        if edge_flags == 0 {
            continue;
        }
        let ends = end_profiles(e);
        let mut set = |a: NodeId, b: NodeId, value: u8| {
            if value != 0 {
                let h = mesh.find_half(nodes[a].id, nodes[b].id);
                if h != NONE {
                    mesh.e_flags[(h >> 1) as usize] = value;
                }
            }
        };
        set(ends.0[0], ends.1[0], if n == 1 { edge_flags } else { edge_flags & EDGE_SEAM });
        if n == 1 {
            set(ends.0[1], ends.1[1], edge_flags);
        }
        let [a, b] = backup.edge_vertices(e);
        for (v, end) in [(a, &ends.0), (b, &ends.1)] {
            let fan = &fans[fan_of[&v]];
            let facing = fan.closed
                && fan.nodes.len() == 2
                && fan.links.iter().any(|l| matches!(l, Link::Face(_)));
            if n > 1 && !facing {
                continue;
            }
            for j in 0..n {
                set(end[j], end[j + 1], edge_flags & EDGE_SHARP);
            }
        }
    }
    let mut used: HashSet<i32> = HashSet::new();
    for f in mesh.faces() {
        used.extend(mesh.face_vertices(f));
    }
    for &v in &affected {
        if !used.contains(&v) {
            mesh.remove_vertex(v);
        }
    }

    // ---- 5. every written face is a simple polygon, and none can cross or touch another ----
    if written.iter().any(|&f| !clearly_simple(&face_points(mesh, f), tolerance)) {
        return Err(Stop::Outside("a written face that is not strictly convex"));
    }
    if may_contact(mesh, &written, tolerance) {
        return Err(Stop::Outside("a written face near another face"));
    }
    Ok((bevel_count, corner_count))
}

/// Whether [`bevel_edges`] reproduces the reference for this input. Inputs the reference
/// rejects count as inside: the kernel reports the same error code.
pub fn bevel_in_domain(mesh: &EditMesh, edges: &[i32], params: &BevelParams) -> bool {
    let mut work = mesh.clone();
    bevel_outside_reason_in(&mut work, edges, params).is_none()
}

/// Why an input is outside the bevel domain, or `None` inside it.
pub fn bevel_outside_reason(
    mesh: &EditMesh,
    edges: &[i32],
    params: &BevelParams,
) -> Option<&'static str> {
    let mut work = mesh.clone();
    bevel_outside_reason_in(&mut work, edges, params)
}

fn bevel_outside_reason_in(
    work: &mut EditMesh,
    edges: &[i32],
    params: &BevelParams,
) -> Option<&'static str> {
    match bevel_core(work, edges, params) {
        Err(Stop::Outside(reason)) => Some(reason),
        _ => None,
    }
}

/// Bevel interior manifold edges: strips of `segments` faces (role `bevel`) and corner faces
/// (role `corner`), returned as their counts. The mesh is unchanged on error; an input outside
/// the domain ([`bevel_in_domain`]) is a precondition error, never an approximation.
pub fn bevel_edges(
    mesh: &mut EditMesh,
    edges: &[i32],
    params: &BevelParams,
) -> Result<(usize, usize), KernelError> {
    let mut work = mesh.clone();
    match bevel_core(&mut work, edges, params) {
        Ok(counts) => {
            *mesh = work;
            Ok(counts)
        }
        Err(Stop::Error(error)) => Err(error),
        Err(Stop::Outside(_)) => Err(KernelError::precondition(
            "edges",
            "the bevel is inside the kernel's domain (route it to the reference operator)",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::primitives::append_box;

    fn params(width: f64, segments: u32) -> BevelParams {
        BevelParams {
            width,
            segments,
            material: None,
            attribution: Attribution::default(),
            tolerance: 1e-5,
        }
    }

    fn unit_box() -> EditMesh {
        let mut mesh = EditMesh::new();
        append_box(&mut mesh, [1.0, 1.0, 1.0], [1, 1, 1], [0.0; 3], Attribution::default()).unwrap();
        mesh
    }

    fn edges_along(mesh: &EditMesh, axis: usize) -> Vec<i32> {
        mesh.edges()
            .into_iter()
            .filter(|&e| {
                let [a, b] = mesh.edge_vertices(e);
                let d = sub(mesh.position(b), mesh.position(a));
                (0..3).all(|k| (k == axis) == (d[k].abs() > 0.5))
            })
            .collect()
    }

    fn boundary_edges(mesh: &EditMesh) -> usize {
        mesh.edges().into_iter().filter(|&e| mesh.is_boundary_edge(e)).count()
    }

    #[test]
    fn bevels_an_edge_subset_of_a_box_into_a_closed_mesh() {
        for segments in 1..=4u32 {
            let mut mesh = unit_box();
            let edges = edges_along(&mesh, 1);
            assert_eq!(edges.len(), 4);
            assert_eq!(bevel_outside_reason(&mesh, &edges, &params(0.05, segments)), None);
            let (bevel, corner) = bevel_edges(&mut mesh, &edges, &params(0.05, segments)).unwrap();
            assert_eq!((bevel, corner), (4 * segments as usize, 0));
            assert_eq!(mesh.face_count(), 6 + 4 * segments as usize);
            assert_eq!(boundary_edges(&mesh), 0);
        }
    }

    #[test]
    fn bevels_every_edge_with_corner_patches() {
        let faces = [26usize, 78, 122, 246];
        for segments in 1..=4u32 {
            let mut mesh = unit_box();
            let edges = mesh.edges();
            bevel_edges(&mut mesh, &edges, &params(0.05, segments)).unwrap();
            assert_eq!(mesh.face_count(), faces[segments as usize - 1]);
            assert_eq!(boundary_edges(&mesh), 0);
        }
    }

    #[test]
    fn leaves_a_clamped_width_to_the_reference() {
        let mesh = unit_box();
        let edges = edges_along(&mesh, 1);
        assert_eq!(
            bevel_outside_reason(&mesh, &edges, &params(0.6, 2)),
            Some("the width needs a clamp")
        );
        let mut refused = mesh.clone();
        let error = bevel_edges(&mut refused, &edges, &params(0.6, 2)).unwrap_err();
        assert_eq!(error.code, crate::error::KernelErrorCode::Precondition);
        assert_eq!(refused.face_count(), 6);
    }

    #[test]
    fn reports_the_reference_errors() {
        let mut mesh = unit_box();
        let edges = mesh.edges();
        let zero = bevel_edges(&mut mesh, &edges, &params(0.0, 1)).unwrap_err();
        assert_eq!(zero.code, crate::error::KernelErrorCode::InvalidValue);
        let top = mesh.faces()[0];
        mesh.remove_face(top);
        let all = mesh.edges();
        let open = bevel_edges(&mut mesh, &all, &params(0.05, 1)).unwrap_err();
        assert_eq!(open.code, crate::error::KernelErrorCode::Precondition);
        assert!(bevel_in_domain(&mesh, &all, &params(0.05, 1)));
    }
}
