//! Edge-first seam discovery, isoparm demand propagation, trim-seam pinning,
//! vertex class linking, and positional welding for freeform NURBS tessellation.
//!
//! Direct port of `packages/modeling/src/surface-seams.ts`.
//!
//! Shared patch sides are found geometrically (and from optional layout-declared
//! seams); the patch emitted first owns each seam and samples it once from both
//! sides' isoparm demand. The partner patch emits the owner's points with the
//! owner's vertex IDs, and its own evaluation there gives the seam's measured gap.
//! A transition patch's contact side running along another patch's trim outline is
//! a trim seam: the face's isoparm crossings pin the band's isoparms, the band
//! samples the seam once, and the face's trim ring is spliced to those exact points.

use std::collections::{BTreeMap, BTreeSet};

use crate::dmath::hypot2;
use crate::mesh::EditMesh;
use crate::nurbs::eval::{curve_derivatives, curve_point, surface_derivatives, surface_point};
use crate::ops::region2d::region_contains;

use super::types::{
    dot3, failed_precondition, fmt_json_f64, fmt_json_slice, fmt_json_str, norm3, sub3, BevelError,
    NurbsCurve, NurbsSurface, PatchSide, Point2, Region2, SeamSideB, Shape2, SurfacePatch,
    SurfaceSeam, TransitionKind, P3, PATCH_SIDES,
};

/// Two side parameters closer than this are treated as one isoparm.
const SAME: f64 = 1e-9;

// ---- internal helpers -----------------------------------------------------------------------

#[inline]
fn f64_bits(x: f64) -> u64 {
    if x == 0.0 {
        0.0_f64.to_bits()
    } else {
        x.to_bits()
    }
}

#[inline]
fn side_ord(side: PatchSide) -> usize {
    match side {
        PatchSide::U0 => 0,
        PatchSide::U1 => 1,
        PatchSide::V0 => 2,
        PatchSide::V1 => 3,
    }
}

#[inline]
fn pair_key(a: usize, b: usize) -> (usize, usize) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}

/// Shortest Euclidean distance from point `p` to 3D segment `[a, b]`.
#[inline]
pub(crate) fn point_segment_distance3(p: P3, a: P3, b: P3) -> f64 {
    let abx = b[0] - a[0];
    let aby = b[1] - a[1];
    let abz = b[2] - a[2];
    let l2 = abx * abx + aby * aby + abz * abz;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / l2).clamp(0.0, 1.0)
    };
    let dx = p[0] - (a[0] + abx * t);
    let dy = p[1] - (a[1] + aby * t);
    let dz = p[2] - (a[2] + abz * t);
    (dx * dx + dy * dy + dz * dz).sqrt()
}

/// Path-halving union-find root lookup matching `mesh-topology.ts`'s `indexRoot`.
#[inline]
fn index_root(parents: &mut [usize], mut index: usize) -> usize {
    loop {
        let next = parents[index];
        if next == index {
            return index;
        }
        let above = parents[next];
        if above == next {
            return next;
        }
        parents[index] = above;
        index = above;
    }
}

fn sort_dedup_f64(vals: &mut Vec<f64>) {
    for v in vals.iter_mut() {
        if *v == 0.0 {
            *v = 0.0;
        }
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    vals.dedup_by(|a, b| f64_bits(*a) == f64_bits(*b));
}

// ---- Patch descriptor & domain helpers ------------------------------------------------------

/// Internal tessellation state for one NURBS patch: normalized isoparm lists `s` and `t`.
#[derive(Debug, Clone)]
pub struct Patch {
    pub spec: SurfacePatch,
    pub surface: NurbsSurface,
    pub u: [f64; 2],
    pub v: [f64; 2],
    pub s: Vec<f64>,
    pub t: Vec<f64>,
}

/// Evaluate `patch` at normalized coordinates `(s, t) in [0, 1]^2`.
#[inline]
pub fn at(patch: &Patch, s: f64, t: f64) -> P3 {
    surface_point(
        &patch.surface,
        patch.u[0] + s * (patch.u[1] - patch.u[0]),
        patch.v[0] + t * (patch.v[1] - patch.v[0]),
    )
}

/// The normalized domain point of a side parameter `x in [0, 1]`.
#[inline]
pub fn unit_side_point(side: PatchSide, x: f64) -> Point2 {
    match side {
        PatchSide::U0 => [0.0, x],
        PatchSide::U1 => [1.0, x],
        PatchSide::V0 => [x, 0.0],
        PatchSide::V1 => [x, 1.0],
    }
}

#[inline]
fn at_clamped(patch: &Patch, p: Point2) -> P3 {
    at(patch, p[0].clamp(0.0, 1.0), p[1].clamp(0.0, 1.0))
}

/// The domain point of `face` closest to `q` (Gauss-Newton from `guess`, clamped to `[0, 1]^2`).
fn inverse(face: &Patch, q: P3, guess: Point2) -> Point2 {
    let du = face.u[1] - face.u[0];
    let dv = face.v[1] - face.v[0];
    let mut x = guess[0];
    let mut y = guess[1];
    for _ in 0..30 {
        let d = surface_derivatives(&face.surface, face.u[0] + x * du, face.v[0] + y * dv, 1);
        let s_pt = d[0][0];
        let su_raw = d[1][0];
        let sv_raw = d[0][1];
        let su = [su_raw[0] * du, su_raw[1] * du, su_raw[2] * du];
        let sv = [sv_raw[0] * dv, sv_raw[1] * dv, sv_raw[2] * dv];
        let r = sub3(q, s_pt);
        let a = dot3(su, su);
        let b = dot3(su, sv);
        let c = dot3(sv, sv);
        let e = dot3(su, r);
        let f = dot3(sv, r);
        let det = a * c - b * b;
        if !(det.abs() > 1e-300) {
            break;
        }
        let nx = (x + (c * e - b * f) / det).clamp(0.0, 1.0);
        let ny = (y + (a * f - b * e) / det).clamp(0.0, 1.0);
        let done = (nx - x).abs() + (ny - y).abs() < 1e-15;
        x = nx;
        y = ny;
        if done {
            break;
        }
    }
    [x, y]
}

/// A patch side and parameter along it for a domain point lying on a patch boundary.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SideParam {
    pub side: PatchSide,
    pub x: f64,
}

/// Every side a normalized domain point lies on, with its parameter there (two at a corner).
pub fn sides_of(p: Point2) -> Vec<SideParam> {
    const E: f64 = 1e-12;
    let mut out = Vec::new();
    if p[0].abs() <= E {
        out.push(SideParam {
            side: PatchSide::U0,
            x: p[1],
        });
    }
    if (p[0] - 1.0).abs() <= E {
        out.push(SideParam {
            side: PatchSide::U1,
            x: p[1],
        });
    }
    if p[1].abs() <= E {
        out.push(SideParam {
            side: PatchSide::V0,
            x: p[0],
        });
    }
    if (p[1] - 1.0).abs() <= E {
        out.push(SideParam {
            side: PatchSide::V1,
            x: p[0],
        });
    }
    out
}

#[inline]
fn list_of(patch: &Patch, side: PatchSide) -> &[f64] {
    match side {
        PatchSide::U0 | PatchSide::U1 => &patch.t,
        PatchSide::V0 | PatchSide::V1 => &patch.s,
    }
}

#[inline]
fn set_list(patch: &mut Patch, side: PatchSide, list: Vec<f64>) {
    match side {
        PatchSide::U0 | PatchSide::U1 => patch.t = list,
        PatchSide::V0 | PatchSide::V1 => patch.s = list,
    }
}

#[inline]
fn nearest(list: &[f64], x: f64) -> Option<usize> {
    for (k, &v) in list.iter().enumerate() {
        if (v - x).abs() <= SAME {
            return Some(k);
        }
    }
    None
}

// ---- boundaries -----------------------------------------------------------------------------

fn boundary_curve(patch: &Patch, side: PatchSide) -> NurbsCurve {
    let s = &patch.surface;
    let along_v = matches!(side, PatchSide::U0 | PatchSide::U1);
    let points = match side {
        PatchSide::U0 => (0..s.nv).map(|j| s.point_at(0, j)).collect(),
        PatchSide::U1 => (0..s.nv).map(|j| s.point_at(s.nu - 1, j)).collect(),
        PatchSide::V0 => (0..s.nu).map(|i| s.point_at(i, 0)).collect(),
        PatchSide::V1 => (0..s.nu).map(|i| s.point_at(i, s.nv - 1)).collect(),
    };
    let weights = s.weights.as_ref().map(|_| match side {
        PatchSide::U0 => (0..s.nv).map(|j| s.weight_at(0, j)).collect(),
        PatchSide::U1 => (0..s.nv).map(|j| s.weight_at(s.nu - 1, j)).collect(),
        PatchSide::V0 => (0..s.nu).map(|i| s.weight_at(i, 0)).collect(),
        PatchSide::V1 => (0..s.nu).map(|i| s.weight_at(i, s.nv - 1)).collect(),
    });
    NurbsCurve {
        degree: if along_v { s.degree_v } else { s.degree_u },
        points,
        weights,
        knots: if along_v {
            s.knots_v.clone()
        } else {
            s.knots_u.clone()
        },
    }
}

#[derive(Debug, Clone)]
struct Boundary {
    patch: usize,
    side: PatchSide,
    curve: NurbsCurve,
    range: [f64; 2],
    samples: Vec<P3>,
    min: P3,
    max: P3,
}

fn boundary_of(patch_idx: usize, patch: &Patch, side: PatchSide) -> Boundary {
    let curve = boundary_curve(patch, side);
    let range = match side {
        PatchSide::U0 | PatchSide::U1 => patch.v,
        PatchSide::V0 | PatchSide::V1 => patch.u,
    };
    let mut samples = Vec::with_capacity(33);
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for k in 0..=32 {
        let p = curve_point(&curve, range[0] + ((range[1] - range[0]) * (k as f64)) / 32.0);
        for c in 0..3 {
            min[c] = min[c].min(p[c]);
            max[c] = max[c].max(p[c]);
        }
        samples.push(p);
    }
    Boundary {
        patch: patch_idx,
        side,
        curve,
        range,
        samples,
        min,
        max,
    }
}

#[inline]
fn boundary_point(b: &Boundary, x: f64) -> P3 {
    curve_point(&b.curve, b.range[0] + x * (b.range[1] - b.range[0]))
}

#[derive(Debug, Clone, Copy)]
struct BoundaryHit {
    x: f64,
    distance: f64,
}

fn newton_on(b: &Boundary, p: P3, start: f64) -> BoundaryHit {
    let mut x = start;
    let span = b.range[1] - b.range[0];
    for _ in 0..30 {
        let derivs = curve_derivatives(&b.curve, b.range[0] + x * span, 2);
        let c = derivs[0];
        let d1 = derivs[1];
        let d2 = derivs[2];
        let r = sub3(c, p);
        let f = dot3(d1, r) * span;
        let fp = (dot3(d1, d1) + dot3(d2, r)) * span * span;
        if fp <= 0.0 {
            break;
        }
        let next = (x - f / fp).clamp(0.0, 1.0);
        let done = (next - x).abs() < 1e-14;
        x = next;
        if done {
            break;
        }
    }
    BoundaryHit {
        x,
        distance: norm3(sub3(boundary_point(b, x), p)),
    }
}

/// Normalized parameter of the closest boundary point to `p`, with its distance.
fn closest_on(b: &Boundary, p: P3) -> BoundaryHit {
    let mut best = 0.0_f64;
    let mut best_d = f64::INFINITY;
    for (k, &q) in b.samples.iter().enumerate() {
        let d = norm3(sub3(q, p));
        if d < best_d {
            best_d = d;
            best = (k as f64) / 32.0;
        }
    }
    let hit = newton_on(b, p, best);
    // A closed curve's first and last samples coincide; its last span is reached only from x = 1.
    let first = b.samples[0];
    let last = b.samples[b.samples.len() - 1];
    if (best == 0.0 || best == 1.0) && norm3(sub3(first, last)) <= 1e-12 * (1.0 + norm3(first)) {
        let other = newton_on(b, p, 1.0 - best);
        if other.distance < hit.distance {
            return other;
        }
    }
    hit
}

#[inline]
fn live(b: &Boundary, reach: f64) -> bool {
    norm3(sub3(b.max, b.min)) > reach
}

#[inline]
fn near(a: &Boundary, b: &Boundary, reach: f64) -> bool {
    (0..3).all(|k| a.min[k] <= b.max[k] + reach && b.min[k] <= a.max[k] + reach)
}

#[derive(Debug, Clone, Copy)]
struct Overlap {
    range: [f64; 2],
    other_range: [f64; 2],
    distance: f64,
}

/// The part of side `a` that `b` shares within `reach`: one contiguous overlap per side pair.
fn overlap(a: &Boundary, b: &Boundary, reach: f64) -> Option<Overlap> {
    let mut ends: Vec<(f64, f64)> = Vec::new();
    let mut distance = 0.0_f64;
    let add = |ends: &mut Vec<(f64, f64)>, x: f64, y: f64, exact_x: bool| {
        let p = boundary_point(a, x);
        if let Some(same) = ends
            .iter_mut()
            .find(|e| norm3(sub3(boundary_point(a, e.0), p)) <= reach)
        {
            if exact_x {
                same.0 = x;
            } else {
                same.1 = y;
            }
        } else {
            ends.push((x, y));
        }
    };
    for x in [0.0_f64, 1.0] {
        let hit = closest_on(b, boundary_point(a, x));
        if hit.distance <= reach {
            add(&mut ends, x, hit.x, true);
            distance = distance.max(hit.distance);
        }
    }
    for y in [0.0_f64, 1.0] {
        let hit = closest_on(a, boundary_point(b, y));
        if hit.distance <= reach {
            add(&mut ends, hit.x, y, false);
            distance = distance.max(hit.distance);
        }
    }
    if ends.len() != 2 {
        return None;
    }
    ends.sort_by(|p, q| p.0.total_cmp(&q.0));
    let (e0, e1) = (ends[0], ends[1]);
    if norm3(sub3(boundary_point(a, e1.0), boundary_point(a, e0.0))) <= reach {
        return None;
    }
    let lo = e0.1.min(e1.1);
    let hi = e0.1.max(e1.1);
    for f in [0.25_f64, 0.5, 0.75] {
        let hit = closest_on(b, boundary_point(a, e0.0 + (e1.0 - e0.0) * f));
        if hit.distance > reach || hit.x < lo - SAME || hit.x > hi + SAME {
            return None;
        }
        distance = distance.max(hit.distance);
    }
    Some(Overlap {
        range: [e0.0, e1.0],
        other_range: [lo, hi],
        distance,
    })
}

/// The parts of `range` where `present` holds (`(vec![range], true)` when it holds throughout).
fn present_runs<F>(range: [f64; 2], mut present: F) -> (Vec<[f64; 2]>, bool)
where
    F: FnMut(f64) -> bool,
{
    const N: usize = 64;
    let xs: Vec<f64> = (0..=N)
        .map(|k| range[0] + ((range[1] - range[0]) * (k as f64)) / (N as f64))
        .collect();
    let on: Vec<bool> = xs.iter().map(|&x| present(x)).collect();
    if on.iter().all(|&v| v) {
        return (vec![range], true);
    }
    let mut edge = |inside: f64, outside: f64| -> f64 {
        let mut a = inside;
        let mut b = outside;
        for _ in 0..40 {
            let m = (a + b) * 0.5;
            if present(m) {
                a = m;
            } else {
                b = m;
            }
        }
        a
    };
    let mut out = Vec::new();
    let mut k = 0usize;
    while k <= N {
        if !on[k] {
            k += 1;
            continue;
        }
        let start = k;
        while k + 1 <= N && on[k + 1] {
            k += 1;
        }
        let lo = if start == 0 {
            range[0]
        } else {
            edge(xs[start], xs[start - 1])
        };
        let hi = if k == N {
            range[1]
        } else {
            edge(xs[k], xs[k + 1])
        };
        if hi > lo + SAME {
            out.push([lo, hi]);
        }
        k += 1;
    }
    (out, false)
}

// ---- SideSplits & DeclaredSeam --------------------------------------------------------------

/// Side parameters inserted where a trim or imprint of another patch meets a seam.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SideSplits {
    pub u0: Vec<f64>,
    pub u1: Vec<f64>,
    pub v0: Vec<f64>,
    pub v1: Vec<f64>,
}

impl SideSplits {
    #[inline]
    pub fn get(&self, side: PatchSide) -> &[f64] {
        match side {
            PatchSide::U0 => &self.u0,
            PatchSide::U1 => &self.u1,
            PatchSide::V0 => &self.v0,
            PatchSide::V1 => &self.v1,
        }
    }

    #[inline]
    pub fn get_mut(&mut self, side: PatchSide) -> &mut Vec<f64> {
        match side {
            PatchSide::U0 => &mut self.u0,
            PatchSide::U1 => &mut self.u1,
            PatchSide::V0 => &mut self.v0,
            PatchSide::V1 => &mut self.v1,
        }
    }
}

/// A side pair a patch layout declares shared (`LayoutEdge`), by patch index.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeclaredSeam {
    pub a: usize,
    pub side_a: PatchSide,
    pub b: usize,
    pub side_b: PatchSide,
}

// ---- seam reporting records -----------------------------------------------------------------

/// A seam whose gap exceeds the model tolerance but stays within its sew limit.
#[derive(Debug, Clone, PartialEq)]
pub struct TolerantSeam {
    pub seam: String,
    pub gap: f64,
    pub at: P3,
    pub limit: f64,
}

/// A blend band closed to a point from `from` to its end `end`.
#[derive(Debug, Clone, PartialEq)]
pub struct TolerantChain {
    pub band: String,
    pub from: f64,
    pub end: f64,
    pub vertices: usize,
    pub move_dist: f64,
}

/// A vertex where seams converge at their ends and merged within `reach`.
#[derive(Debug, Clone, PartialEq)]
pub struct TolerantVertex {
    pub seams: Vec<String>,
    pub move_dist: f64,
    pub at: P3,
}

/// One seam report entry, carrying its owner patch index and [`SurfaceSeam`] metrics.
#[derive(Debug, Clone, PartialEq)]
pub struct SeamReportEntry {
    pub owner: usize,
    pub seam: SurfaceSeam,
}

/// Largest positional weld move recorded between two patches by [`Welder3`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WeldMove {
    pub distance: f64,
    pub at: P3,
}

// ---- internal Seam & TrimSeam ---------------------------------------------------------------

#[derive(Debug, Clone)]
struct Seam {
    owner: usize,
    owner_side: PatchSide,
    other: usize,
    other_side: PatchSide,
    a: Boundary,
    b: Boundary,
    range: [f64; 2],
    other_range: [f64; 2],
    params: Vec<f64>,
    points: Vec<P3>,
    mapped: Vec<f64>,
    raw: Vec<f64>,
    cls: Vec<i32>,
}

#[derive(Debug, Clone, Copy)]
struct PinnedCrossing {
    x: f64,
    uv: Point2,
    at: f64,
}

#[derive(Debug, Clone)]
struct TrimSeam {
    band: usize,
    side: PatchSide,
    bound: Boundary,
    face: usize,
    trim: usize,
    shape: usize,
    /// `-1` for the shape's outer ring; `>= 0` for `shape.holes[hole]`.
    hole: isize,
    range: [f64; 2],
    pinned: Vec<PinnedCrossing>,
    params: Vec<f64>,
    points: Vec<P3>,
    uv: Vec<Point2>,
    gap: Vec<f64>,
    move_dist: Vec<f64>,
    cls: Vec<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum OwnerRef {
    Side(usize),
    Trim(usize),
}

#[derive(Debug, Clone, Copy)]
struct VertexClass {
    point: P3,
    id: i32,
}

#[derive(Debug, Clone)]
struct ConvergedEntry {
    class_idx: usize,
    at: P3,
    move_dist: f64,
    seams: BTreeSet<OwnerRef>,
}

#[derive(Debug, Clone, Copy)]
struct ChainEntry {
    band: usize,
    from: f64,
    end: f64,
    count: usize,
    move_dist: f64,
}

#[derive(Debug, Clone, Copy)]
struct GapMeasure {
    gap: f64,
    at: P3,
}

fn ring_of<'a>(trims: &'a [Vec<Region2>], seam: &TrimSeam) -> &'a [Point2] {
    let shape = &trims[seam.face][seam.trim][seam.shape];
    if seam.hole < 0 {
        &shape.outer
    } else {
        &shape.holes[seam.hole as usize]
    }
}

struct SpliceResult {
    ring: Vec<Point2>,
    forward: bool,
}

/// Replace the part of `ring` where `along` holds (between the positions nearest
/// `samples[0]` and `samples[last]`) with `samples`.
fn splice<F>(ring: &[Point2], samples: &[Point2], mut along: F) -> SpliceResult
where
    F: FnMut(Point2) -> bool,
{
    let n = ring.len();
    let locate = |p: Point2| -> (usize, f64) {
        let mut best_k = 0usize;
        let mut best_w = 0.0_f64;
        let mut best_d = f64::INFINITY;
        for k in 0..n {
            let a = ring[k];
            let b = ring[(k + 1) % n];
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let l2 = dx * dx + dy * dy;
            let w = if l2 == 0.0 {
                0.0
            } else {
                (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2).clamp(0.0, 1.0)
            };
            let d = hypot2(a[0] + dx * w - p[0], a[1] + dy * w - p[1]);
            if d < best_d {
                best_k = k;
                best_w = w;
                best_d = d;
            }
        }
        (best_k, best_w)
    };
    let s = locate(samples[0]);
    let e = locate(samples[samples.len() - 1]);
    let between = |from: (usize, f64), to: (usize, f64)| -> Vec<usize> {
        let mut out = Vec::new();
        if from.0 == to.0 && from.1 <= to.1 {
            return out;
        }
        for m in 1..=n {
            let k = (from.0 + m) % n;
            out.push(k);
            if k == to.0 {
                break;
            }
        }
        out
    };
    let fwd = between(s, e);
    let bwd = between(e, s);
    let point = |p: (usize, f64)| -> Point2 {
        let a = ring[p.0];
        let b = ring[(p.0 + 1) % n];
        [a[0] + (b[0] - a[0]) * p.1, a[1] + (b[1] - a[1]) * p.1]
    };
    let mut holds = |from: (usize, f64), list: &[usize], to: (usize, f64)| -> f64 {
        let mut path = Vec::with_capacity(list.len() + 2);
        path.push(point(from));
        for &k in list {
            path.push(ring[k]);
        }
        path.push(point(to));
        let mut yes = 0usize;
        for m in 0..(path.len() - 1) {
            let a = path[m];
            let b = path[m + 1];
            if along([(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]) {
                yes += 1;
            }
        }
        (yes as f64) / ((path.len() - 1).max(1) as f64)
    };
    let forward = holds(s, &fwd, e) >= holds(e, &bwd, s);
    let drop_set: BTreeSet<usize> = if forward {
        fwd.iter().copied().collect()
    } else {
        bwd.iter().copied().collect()
    };
    let kept = if forward {
        between(e, s)
    } else {
        between(s, e)
    };
    let mut out = Vec::with_capacity(samples.len() + kept.len());
    if forward {
        out.extend_from_slice(samples);
    } else {
        out.extend(samples.iter().rev().copied());
    }
    for k in kept {
        if !drop_set.contains(&k) {
            out.push(ring[k]);
        }
    }
    SpliceResult { ring: out, forward }
}

fn seam_label(names: &[String], seam: &Seam) -> String {
    format!(
        "{}:{}|{}:{}",
        names[seam.owner],
        seam.owner_side.as_str(),
        names[seam.other],
        seam.other_side.as_str()
    )
}

fn trim_label(names: &[String], seam: &TrimSeam) -> String {
    format!(
        "{}:{}|{}:trim{}",
        names[seam.band],
        seam.side.as_str(),
        names[seam.face],
        seam.trim
    )
}

// ---- SeamTable ------------------------------------------------------------------------------

/// Edge-first seam ownership table for one freeform surface tessellation call.
#[derive(Debug, Clone)]
pub struct SeamTable {
    touching: BTreeMap<(usize, usize), Vec<(usize, bool)>>,
    seams: Vec<Seam>,
    /// How far a seam sample may pair with a nearby isoparm of a side: the finder's reach.
    slide: f64,
    trim_seams: Vec<TrimSeam>,
    /// Exact face domain point `(face, bits(s), bits(t)) -> (trim_seam_idx, sample_k)`.
    trim_at: BTreeMap<(usize, u64, u64), (usize, usize)>,
    /// Per-face trim seam samples for recomputed trim crossings within `1e-9`.
    trim_near: BTreeMap<usize, Vec<(Point2, usize, usize)>>,
    classes: Vec<VertexClass>,
    converged: Vec<ConvergedEntry>,
    chains: Vec<ChainEntry>,
}

impl SeamTable {
    /// Discover side seams within `reach` (layout-declared pairs first, then all pairs).
    ///
    /// A side part joins at most one partner (the closest); the lower patch index owns
    /// the seam (or the lower side for a patch's own closed seam).
    pub fn find(
        patches: &[Patch],
        reach: f64,
        declared: &[DeclaredSeam],
        trims: &[Vec<Region2>],
    ) -> Self {
        let present = |patch: usize, side: PatchSide, x: f64| -> bool {
            let p = unit_side_point(side, x);
            let list = trims.get(patch).map(Vec::as_slice).unwrap_or(&[]);
            !list.iter().any(|r| region_contains(r, p))
        };
        let bounds: Vec<[Boundary; 4]> = patches
            .iter()
            .enumerate()
            .map(|(i, p)| {
                [
                    boundary_of(i, p, PatchSide::U0),
                    boundary_of(i, p, PatchSide::U1),
                    boundary_of(i, p, PatchSide::V0),
                    boundary_of(i, p, PatchSide::V1),
                ]
            })
            .collect();
        let mut found: Vec<(Seam, f64)> = Vec::new();
        let mut seen: BTreeSet<(usize, usize, usize, usize)> = BTreeSet::new();

        let mut try_pair = |mut i: usize, mut si: usize, mut j: usize, mut sj: usize| {
            if i > j || (i == j && si > sj) {
                std::mem::swap(&mut i, &mut j);
                std::mem::swap(&mut si, &mut sj);
            }
            if i == j && si == sj {
                return;
            }
            let key = (i, si, j, sj);
            if seen.contains(&key) {
                return;
            }
            // A band narrower than the reach is not closed on itself.
            if i == j && patches[i].spec.transition.is_some() {
                return;
            }
            seen.insert(key);
            let a = &bounds[i][si];
            let b = &bounds[j][sj];
            if !live(a, reach) || !live(b, reach) || !near(a, b, reach) {
                return;
            }
            let Some(shared) = overlap(a, b, reach) else {
                return;
            };
            let side_i = PATCH_SIDES[si];
            let side_j = PATCH_SIDES[sj];
            let (ranges, is_full) = present_runs(shared.range, |x| {
                if !present(i, side_i, x) {
                    return false;
                }
                present(j, side_j, closest_on(b, boundary_point(a, x)).x)
            });
            for range in ranges {
                let other_range = if is_full {
                    shared.other_range
                } else {
                    let y0 = closest_on(b, boundary_point(a, range[0])).x;
                    let y1 = closest_on(b, boundary_point(a, range[1])).x;
                    [y0.min(y1), y0.max(y1)]
                };
                found.push((
                    Seam {
                        owner: i,
                        owner_side: side_i,
                        other: j,
                        other_side: side_j,
                        a: a.clone(),
                        b: b.clone(),
                        range,
                        other_range,
                        params: Vec::new(),
                        points: Vec::new(),
                        mapped: Vec::new(),
                        raw: Vec::new(),
                        cls: Vec::new(),
                    },
                    shared.distance,
                ));
            }
        };

        for d in declared {
            if d.a < patches.len() && d.b < patches.len() {
                try_pair(d.a, side_ord(d.side_a), d.b, side_ord(d.side_b));
            }
        }
        for i in 0..patches.len() {
            for si in 0..4 {
                for j in i..patches.len() {
                    let sj_start = if j == i { si + 1 } else { 0 };
                    for sj in sj_start..4 {
                        try_pair(i, si, j, sj);
                    }
                }
            }
        }

        found.sort_by(|p, q| p.1.total_cmp(&q.1));
        let mut claims: BTreeMap<(usize, usize), Vec<[f64; 2]>> = BTreeMap::new();
        let is_free =
            |claims: &BTreeMap<(usize, usize), Vec<[f64; 2]>>,
             patch: usize,
             side: PatchSide,
             r: [f64; 2]| {
                claims
                    .get(&(patch, side_ord(side)))
                    .map(|list| {
                        list.iter()
                            .all(|c| c[0].max(r[0]) >= c[1].min(r[1]) - 1e-6)
                    })
                    .unwrap_or(true)
            };
        let mut seams = Vec::new();
        for (seam, _) in found {
            if !is_free(&claims, seam.owner, seam.owner_side, seam.range) {
                continue;
            }
            if !is_free(&claims, seam.other, seam.other_side, seam.other_range) {
                continue;
            }
            claims
                .entry((seam.owner, side_ord(seam.owner_side)))
                .or_default()
                .push(seam.range);
            claims
                .entry((seam.other, side_ord(seam.other_side)))
                .or_default()
                .push(seam.other_range);
            seams.push(seam);
        }
        seams.sort_by(|p, q| {
            p.owner
                .cmp(&q.owner)
                .then_with(|| side_ord(p.owner_side).cmp(&side_ord(q.owner_side)))
                .then_with(|| p.other.cmp(&q.other))
                .then_with(|| side_ord(p.other_side).cmp(&side_ord(q.other_side)))
        });

        let mut touching: BTreeMap<(usize, usize), Vec<(usize, bool)>> = BTreeMap::new();
        for (idx, seam) in seams.iter().enumerate() {
            touching
                .entry((seam.owner, side_ord(seam.owner_side)))
                .or_default()
                .push((idx, true));
            touching
                .entry((seam.other, side_ord(seam.other_side)))
                .or_default()
                .push((idx, false));
        }

        Self {
            touching,
            seams,
            slide: reach,
            trim_seams: Vec::new(),
            trim_at: BTreeMap::new(),
            trim_near: BTreeMap::new(),
            classes: Vec::new(),
            converged: Vec::new(),
            chains: Vec::new(),
        }
    }

    #[inline]
    fn to_other(seam: &Seam, x: f64) -> f64 {
        closest_on(&seam.b, boundary_point(&seam.a, x)).x
    }

    #[inline]
    fn to_owner(seam: &Seam, y: f64) -> f64 {
        closest_on(&seam.a, boundary_point(&seam.b, y)).x
    }

    /// Number of side seams discovered.
    #[inline]
    pub fn seam_count(&self) -> usize {
        self.seams.len()
    }

    /// Number of trim seams discovered.
    #[inline]
    pub fn trim_seam_count(&self) -> usize {
        self.trim_seams.len()
    }

    /// Even spacing: propagate isoparms breadth-first across whole shared sides so a chain
    /// of panels and blends meets vertex to vertex.
    pub fn adopt(&self, patches: &mut [Patch]) {
        let whole = |r: [f64; 2]| r[0] <= SAME && r[1] >= 1.0 - SAME;
        let mut reached = BTreeSet::new();
        for root in 0..patches.len() {
            if reached.contains(&root) {
                continue;
            }
            reached.insert(root);
            let mut queue = std::collections::VecDeque::new();
            queue.push_back(root);
            while let Some(i) = queue.pop_front() {
                for side in PATCH_SIDES {
                    let Some(entries) = self.touching.get(&(i, side_ord(side))) else {
                        continue;
                    };
                    for &(seam_idx, owner) in entries {
                        let seam = &self.seams[seam_idx];
                        let to = if owner { seam.other } else { seam.owner };
                        if reached.contains(&to)
                            || !whole(seam.range)
                            || !whole(seam.other_range)
                        {
                            continue;
                        }
                        let from = if owner {
                            seam.owner_side
                        } else {
                            seam.other_side
                        };
                        let target = if owner { &seam.b } else { &seam.a };
                        let ends = [boundary_point(target, 0.0), boundary_point(target, 1.0)];
                        let mut next_list = vec![0.0_f64, 1.0];
                        for &x in list_of(&patches[i], from) {
                            let y = if owner {
                                Self::to_other(seam, x)
                            } else {
                                Self::to_owner(seam, x)
                            };
                            let q = boundary_point(target, y);
                            if ends.iter().all(|&e| norm3(sub3(e, q)) > self.slide) {
                                next_list.push(y);
                            }
                        }
                        sort_dedup_f64(&mut next_list);
                        set_list(&mut patches[to], target.side, next_list);
                        reached.insert(to);
                        queue.push_back(to);
                    }
                }
            }
        }
    }

    /// Propagate isoparm demand across both sides of every seam until settled (up to 8 rounds).
    pub fn refine(&self, patches: &mut [Patch]) {
        let merge = |patches: &mut [Patch], b: &Boundary, xs: &[f64]| -> bool {
            let list: Vec<f64> = list_of(&patches[b.patch], b.side).to_vec();
            let points: Vec<P3> = list.iter().map(|&x| boundary_point(b, x)).collect();
            let mut near_entries: Vec<(f64, usize, f64)> = Vec::new();
            for &x in xs {
                if nearest(&list, x).is_some() {
                    continue;
                }
                let q = boundary_point(b, x);
                let mut best_k = 0usize;
                let mut best_d = f64::INFINITY;
                for (j, &p) in points.iter().enumerate() {
                    let e = norm3(sub3(p, q));
                    if e < best_d {
                        best_k = j;
                        best_d = e;
                    }
                }
                near_entries.push((x, best_k, best_d));
            }
            let mut closest: BTreeMap<usize, f64> = BTreeMap::new();
            for &(_, k, d) in &near_entries {
                if d <= self.slide {
                    let cur = closest.get(&k).copied().unwrap_or(f64::INFINITY);
                    if d < cur {
                        closest.insert(k, d);
                    }
                }
            }
            let mut added: Vec<f64> = Vec::new();
            for &(x, k, d) in &near_entries {
                if closest.get(&k).copied() != Some(d) && nearest(&added, x).is_none() {
                    added.push(x.clamp(0.0, 1.0));
                }
            }
            if !added.is_empty() {
                let mut next = list;
                next.extend(added);
                next.sort_by(|p, q| p.total_cmp(q));
                set_list(&mut patches[b.patch], b.side, next);
                true
            } else {
                false
            }
        };

        for _round in 0..8 {
            let mut changed = false;
            for seam in &self.seams {
                let [x0, x1] = seam.range;
                let [y0, y1] = seam.other_range;
                let demand: Vec<f64> = list_of(&patches[seam.other], seam.other_side)
                    .iter()
                    .copied()
                    .filter(|&y| y >= y0 - SAME && y <= y1 + SAME)
                    .map(|y| Self::to_owner(seam, y))
                    .filter(|&x| x >= x0 - SAME && x <= x1 + SAME)
                    .collect();
                if merge(patches, &seam.a, &demand) {
                    changed = true;
                }
                let owned: Vec<f64> = list_of(&patches[seam.owner], seam.owner_side)
                    .iter()
                    .copied()
                    .filter(|&x| x >= x0 - SAME && x <= x1 + SAME)
                    .map(|x| Self::to_other(seam, x))
                    .collect();
                if merge(patches, &seam.b, &owned) {
                    changed = true;
                }
            }
            if !changed {
                return;
            }
        }
    }

    /// Record each side seam's samples from the final isoparm lists, pairing each owner
    /// sample with at most one partner isoparm within `slide` (closest pairs first).
    pub fn sample(&mut self, patches: &[Patch]) {
        for seam in &mut self.seams {
            let owner = &patches[seam.owner];
            let [x0, x1] = seam.range;
            let [y0, y1] = seam.other_range;
            seam.params = list_of(owner, seam.owner_side)
                .iter()
                .copied()
                .filter(|&x| x >= x0 - SAME && x <= x1 + SAME)
                .collect();
            seam.points = seam
                .params
                .iter()
                .map(|&x| {
                    let p = unit_side_point(seam.owner_side, x);
                    at(owner, p[0], p[1])
                })
                .collect();
            seam.raw = seam.params.iter().map(|&x| Self::to_other(seam, x)).collect();
            let other: Vec<f64> = list_of(&patches[seam.other], seam.other_side)
                .iter()
                .copied()
                .filter(|&y| y >= y0 - SAME && y <= y1 + SAME)
                .collect();
            let targets: Vec<P3> = other.iter().map(|&y| boundary_point(&seam.b, y)).collect();
            let mut pairs: Vec<(usize, usize, f64)> = Vec::new();
            for (k, &y) in seam.raw.iter().enumerate() {
                let q = boundary_point(&seam.b, y);
                for (j, &r) in targets.iter().enumerate() {
                    let d = norm3(sub3(r, q));
                    if d <= self.slide {
                        pairs.push((k, j, d));
                    }
                }
            }
            pairs.sort_by(|p, q| {
                p.2.total_cmp(&q.2)
                    .then_with(|| p.0.cmp(&q.0))
                    .then_with(|| p.1.cmp(&q.1))
            });
            seam.mapped = vec![f64::NAN; seam.params.len()];
            let mut used = BTreeSet::new();
            for (k, j, _) in pairs {
                if !seam.mapped[k].is_nan() || used.contains(&j) {
                    continue;
                }
                seam.mapped[k] = other[j];
                used.insert(j);
            }
            seam.cls = vec![-1; seam.params.len()];
        }
    }

    fn insert_sample(patches: &[Patch], seam: &mut Seam, x: f64, y: f64) {
        let mut k = 0usize;
        while k < seam.params.len() && seam.params[k] < x {
            k += 1;
        }
        let p = unit_side_point(seam.owner_side, x);
        seam.params.insert(k, x);
        seam.points.insert(k, at(&patches[seam.owner], p[0], p[1]));
        seam.mapped.insert(k, y);
        seam.raw.insert(k, y);
        seam.cls.insert(k, -1);
    }

    /// Insert trim and imprint crossings of patch sides into seams and partner `SideSplits`.
    ///
    /// `cut_loops[i]` holds every cut piece's domain loop for patch `i`.
    /// Returns the number of crossings that lie within `chord` of another boundary but outside `reach`.
    pub fn crossings(
        &mut self,
        patches: &[Patch],
        cut_loops: &[Vec<Vec<Point2>>],
        splits: &mut [SideSplits],
        reach: f64,
        chord: f64,
    ) -> usize {
        let alive: Vec<Boundary> = patches
            .iter()
            .enumerate()
            .flat_map(|(i, p)| PATCH_SIDES.into_iter().map(move |side| boundary_of(i, p, side)))
            .filter(|b| live(b, reach))
            .collect();
        let split_side = |splits: &mut [SideSplits], patch: usize, side: PatchSide, x: f64| {
            let target = splits[patch].get_mut(side);
            if nearest(list_of(&patches[patch], side), x).is_none() && nearest(target, x).is_none() {
                target.push(x);
            }
        };
        let mut off = 0usize;
        for (i, patch) in patches.iter().enumerate() {
            let mut seen: BTreeSet<(usize, u64)> = BTreeSet::new();
            for loop_pts in &cut_loops[i] {
                for &p in loop_pts {
                    for on in sides_of(p) {
                        let key = (side_ord(on.side), f64_bits(on.x));
                        if nearest(list_of(patch, on.side), on.x).is_some() || seen.contains(&key) {
                            continue;
                        }
                        seen.insert(key);
                        let mut paired = false;
                        if let Some(entries) = self.touching.get(&(i, side_ord(on.side))) {
                            for &(seam_idx, owner) in entries {
                                let seam = &mut self.seams[seam_idx];
                                let [lo, hi] = if owner { seam.range } else { seam.other_range };
                                if on.x < lo - SAME || on.x > hi + SAME {
                                    continue;
                                }
                                paired = true;
                                let list = if owner { &seam.params } else { &seam.mapped };
                                if nearest(list, on.x).is_some() {
                                    continue;
                                }
                                if owner {
                                    let y = Self::to_other(seam, on.x);
                                    let other_patch = seam.other;
                                    let other_side = seam.other_side;
                                    Self::insert_sample(patches, seam, on.x, y);
                                    split_side(splits, other_patch, other_side, y);
                                } else {
                                    let x = Self::to_owner(seam, on.x);
                                    let owner_patch = seam.owner;
                                    let owner_side = seam.owner_side;
                                    Self::insert_sample(patches, seam, x, on.x);
                                    split_side(splits, owner_patch, owner_side, x);
                                }
                            }
                        }
                        if paired {
                            continue;
                        }
                        let q = at(patch, p[0], p[1]);
                        for b in &alive {
                            if b.patch == i && b.side == on.side {
                                continue;
                            }
                            if (0..3).any(|k| q[k] < b.min[k] - chord || q[k] > b.max[k] + chord) {
                                continue;
                            }
                            let hit = closest_on(b, q);
                            if hit.distance > reach {
                                if hit.distance <= chord && hit.x > SAME && hit.x < 1.0 - SAME {
                                    off += 1;
                                }
                                continue;
                            }
                            if hit.x <= SAME || hit.x >= 1.0 - SAME {
                                continue;
                            }
                            split_side(splits, b.patch, b.side, hit.x);
                        }
                    }
                }
            }
        }
        off
    }

    fn present_on(trims: &[Vec<Region2>], face: usize, trim: usize, p: Point2) -> bool {
        if !(p[0] >= 0.0 && p[0] <= 1.0 && p[1] >= 0.0 && p[1] <= 1.0) {
            return false;
        }
        let list = trims.get(face).map(Vec::as_slice).unwrap_or(&[]);
        !list
            .iter()
            .enumerate()
            .any(|(k, r)| k != trim && region_contains(r, p))
    }

    /// Discover trim seams where a transition patch's unpaired side runs along a trim ring
    /// of an ordinary patch.
    pub fn find_trims(
        &mut self,
        patches: &[Patch],
        trims: &[Vec<Region2>],
        tol: f64,
        on_face: f64,
    ) {
        let mut images: BTreeMap<(usize, usize, usize, usize), Vec<P3>> = BTreeMap::new();
        const N: usize = 64;
        for (i, band) in patches.iter().enumerate() {
            let Some(transition) = band.spec.transition else {
                continue;
            };
            let sides: &[PatchSide] = if transition.kind == TransitionKind::Blend {
                &[PatchSide::V0, PatchSide::V1]
            } else {
                &PATCH_SIDES
            };
            for &side in sides {
                let claimed: Vec<[f64; 2]> = self
                    .touching
                    .get(&(i, side_ord(side)))
                    .map(|entries| {
                        entries
                            .iter()
                            .map(|&(seam_idx, owner)| {
                                let seam = &self.seams[seam_idx];
                                if owner {
                                    seam.range
                                } else {
                                    seam.other_range
                                }
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let bound = boundary_of(i, band, side);
                if !live(&bound, self.slide) {
                    continue;
                }
                let lies = on_face.max(20.0 * transition.gap.unwrap_or(0.0));

                #[derive(Clone, Copy)]
                struct RingCandidate {
                    face: usize,
                    trim: usize,
                    shape: usize,
                    hole: isize,
                    d: f64,
                }

                let mut probes: Vec<Option<(RingCandidate, bool)>> = Vec::with_capacity(N + 1);
                for k in 0..=N {
                    let x = (k as f64) / (N as f64);
                    if claimed.iter().any(|&[lo, hi]| x > lo + SAME && x < hi - SAME) {
                        probes.push(None);
                        continue;
                    }
                    let q = boundary_point(&bound, x);
                    let mut by_face: BTreeMap<usize, RingCandidate> = BTreeMap::new();
                    for (j, face) in patches.iter().enumerate() {
                        if j == i || face.spec.transition.is_some() {
                            continue;
                        }
                        let face_trims = trims.get(j).map(Vec::as_slice).unwrap_or(&[]);
                        for (r, region) in face_trims.iter().enumerate() {
                            for (sh, shape) in region.iter().enumerate() {
                                let ring_count = 1 + shape.holes.len();
                                for h in 0..ring_count {
                                    let ring: &[Point2] = if h == 0 {
                                        &shape.outer
                                    } else {
                                        &shape.holes[h - 1]
                                    };
                                    if ring.is_empty() {
                                        continue;
                                    }
                                    let image = images
                                        .entry((j, r, sh, h))
                                        .or_insert_with(|| {
                                            ring.iter().map(|&p| at_clamped(face, p)).collect()
                                        });
                                    let mut d = f64::INFINITY;
                                    let mut near_idx = 0usize;
                                    for m in 0..image.len() {
                                        let e = point_segment_distance3(
                                            q,
                                            image[m],
                                            image[(m + 1) % image.len()],
                                        );
                                        if e < d {
                                            d = e;
                                            near_idx = m;
                                        }
                                    }
                                    let prev_d = by_face
                                        .get(&j)
                                        .map(|c| c.d)
                                        .unwrap_or(f64::INFINITY);
                                    if !(d <= tol) || d >= prev_d {
                                        continue;
                                    }
                                    let g = ring[near_idx];
                                    let own =
                                        inverse(face, q, [g[0].clamp(0.0, 1.0), g[1].clamp(0.0, 1.0)]);
                                    if !(norm3(sub3(at(face, own[0], own[1]), q)) <= lies) {
                                        continue;
                                    }
                                    if !Self::present_on(trims, j, r, own) {
                                        continue;
                                    }
                                    by_face.insert(
                                        j,
                                        RingCandidate {
                                            face: j,
                                            trim: r,
                                            shape: sh,
                                            hole: (h as isize) - 1,
                                            d,
                                        },
                                    );
                                }
                            }
                        }
                    }
                    let mut vals: Vec<RingCandidate> = by_face.into_values().collect();
                    vals.sort_by(|a, b| a.d.total_cmp(&b.d));
                    if let Some(&best) = vals.first() {
                        let second_d = vals.get(1).map(|c| c.d).unwrap_or(f64::INFINITY);
                        probes.push(Some((best, !(second_d <= lies))));
                    } else {
                        probes.push(None);
                    }
                }

                // Disambiguate probes where two rings meet by taking the nearest unambiguous probe.
                let pick: Vec<Option<RingCandidate>> = (0..=N)
                    .map(|k| {
                        let (best, sure) = probes[k]?;
                        if sure {
                            return Some(best);
                        }
                        for r in 1..=N {
                            if k >= r {
                                if let Some((o_best, true)) = probes[k - r] {
                                    return Some(o_best);
                                }
                            }
                            if k + r <= N {
                                if let Some((o_best, true)) = probes[k + r] {
                                    return Some(o_best);
                                }
                            }
                        }
                        Some(best)
                    })
                    .collect();

                let mut k = 0usize;
                while k <= N {
                    let Some(p) = pick[k] else {
                        k += 1;
                        continue;
                    };
                    let start = k;
                    while k + 1 <= N {
                        let same = pick[k + 1].is_some_and(|o| {
                            o.face == p.face
                                && o.trim == p.trim
                                && o.shape == p.shape
                                && o.hole == p.hole
                        });
                        if same {
                            k += 1;
                        } else {
                            break;
                        }
                    }
                    if k > start {
                        let lo = if start == 0 {
                            0.0
                        } else {
                            ((start - 1) as f64) / (N as f64)
                        };
                        let hi = (((k + 1) as f64) / (N as f64)).min(1.0);
                        self.trim_seams.push(TrimSeam {
                            band: i,
                            side,
                            bound: bound.clone(),
                            face: p.face,
                            trim: p.trim,
                            shape: p.shape,
                            hole: p.hole,
                            range: [lo, hi],
                            pinned: Vec::new(),
                            params: Vec::new(),
                            points: Vec::new(),
                            uv: Vec::new(),
                            gap: Vec::new(),
                            move_dist: Vec::new(),
                            cls: Vec::new(),
                        });
                    }
                    k += 1;
                }
            }
        }
    }

    /// Whether trim `trim` of patch `face` carries a trim seam (it takes no trim ring).
    pub fn hosts_trim_seam(&self, face: usize, trim: usize) -> bool {
        self.trim_seams
            .iter()
            .any(|t| t.face == face && t.trim == trim)
    }

    fn trace(
        patches: &[Patch],
        trims: &[Vec<Region2>],
        seam: &TrimSeam,
    ) -> Vec<(f64, Point2)> {
        let face = &patches[seam.face];
        let ring = ring_of(trims, seam);
        let [lo, hi] = seam.range;
        const N: usize = 128;
        let mut out = Vec::with_capacity(N + 1);
        let mut guess: Option<Point2> = None;
        for k in 0..=N {
            let x = lo + ((hi - lo) * (k as f64)) / (N as f64);
            let q = boundary_point(&seam.bound, x);
            let g = match guess {
                Some(prev) => prev,
                None => {
                    let mut best = ring[0];
                    let mut best_d = f64::INFINITY;
                    for &p in ring {
                        let e = norm3(sub3(at_clamped(face, p), q));
                        if e < best_d {
                            best = p;
                            best_d = e;
                        }
                    }
                    [best[0].clamp(0.0, 1.0), best[1].clamp(0.0, 1.0)]
                }
            };
            let uv = inverse(face, q, g);
            out.push((x, uv));
            guess = Some(uv);
        }
        out
    }

    fn crossings_of(
        patches: &[Patch],
        trims: &[Vec<Region2>],
        seam: &TrimSeam,
        path: &[(f64, Point2)],
    ) -> Vec<(Point2, f64, bool)> {
        let face = &patches[seam.face];
        let mut out = Vec::new();
        let inner = |x: f64| x > SAME && x < 1.0 - SAME;
        let mut others: Vec<&[Point2]> = Vec::new();
        if let Some(face_trims) = trims.get(seam.face) {
            for (r, region) in face_trims.iter().enumerate() {
                if r != seam.trim {
                    for shape in region {
                        others.push(&shape.outer);
                        for hole in &shape.holes {
                            others.push(hole);
                        }
                    }
                }
            }
        }
        let exact = |p: Point2| closest_on(&seam.bound, at(face, p[0], p[1])).x;
        for m in 0..path.len().saturating_sub(1) {
            let a = path[m].1;
            let b = path[m + 1].1;
            let mut found: Vec<(f64, Point2, bool)> = Vec::new();
            for axis in 0..2 {
                let list = if axis == 0 { &face.s } else { &face.t };
                let (pa, pb) = (a[axis], b[axis]);
                if pa == pb {
                    continue;
                }
                for &x in list {
                    if !inner(x) || (x - pa) * (x - pb) > 0.0 || x == pb {
                        continue;
                    }
                    let w = (x - pa) / (pb - pa);
                    let o = 1 - axis;
                    let y = a[o] + (b[o] - a[o]) * w;
                    if !(0.0..=1.0).contains(&y) {
                        continue;
                    }
                    let pt = if axis == 0 { [x, y] } else { [y, x] };
                    found.push((w, pt, false));
                }
            }
            for other in &others {
                let olen = other.len();
                for e in 0..olen {
                    let c = other[e];
                    let d = other[(e + 1) % olen];
                    let den = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
                    if den == 0.0 {
                        continue;
                    }
                    let w = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / den;
                    let v = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / den;
                    if !(0.0..1.0).contains(&w) || !(0.0..=1.0).contains(&v) {
                        continue;
                    }
                    let pt = [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
                    if pt[0] >= 0.0 && pt[0] <= 1.0 && pt[1] >= 0.0 && pt[1] <= 1.0 {
                        found.push((w, pt, true));
                    }
                }
            }
            found.sort_by(|p, q| p.0.total_cmp(&q.0));
            for (_, p, edge) in found {
                if edge || Self::present_on(trims, seam.face, seam.trim, p) {
                    out.push((p, exact(p), edge));
                }
            }
        }
        out
    }

    /// Pin band isoparms along each trim seam to the face's isoparm and other-trim crossings.
    /// Returns whether any isoparm list changed.
    pub fn demand_trims(
        &mut self,
        patches: &mut [Patch],
        trims: &[Vec<Region2>],
        first: bool,
    ) -> bool {
        let mut changed = false;
        if first {
            for seam in &self.trim_seams {
                let [lo, hi] = seam.range;
                let filtered: Vec<f64> = list_of(&patches[seam.band], seam.side)
                    .iter()
                    .copied()
                    .filter(|&x| x == 0.0 || x == 1.0 || x < lo || x > hi)
                    .collect();
                set_list(&mut patches[seam.band], seam.side, filtered);
                changed = true;
            }
        }
        let slide = self.slide;
        for seam in &mut self.trim_seams {
            let path = Self::trace(patches, trims, seam);
            let points = Self::crossings_of(patches, trims, seam, &path);
            let image: Vec<P3> = points
                .iter()
                .map(|&(p, _, _)| at(&patches[seam.face], p[0], p[1]))
                .collect();
            for (m, &(c, x, edge)) in points.iter().enumerate() {
                if seam
                    .pinned
                    .iter()
                    .any(|p| p.uv[0] == c[0] && p.uv[1] == c[1])
                {
                    continue;
                }
                let list = list_of(&patches[seam.band], seam.side).to_vec();
                let here = boundary_point(&seam.bound, x);
                let mut spacing = f64::INFINITY;
                if m > 0 {
                    spacing = spacing.min(norm3(sub3(image[m - 1], image[m])));
                }
                if m + 1 < image.len() {
                    spacing = spacing.min(norm3(sub3(image[m + 1], image[m])));
                }
                let mut best_k: Option<usize> = None;
                let mut best_d = f64::INFINITY;
                for (j, &y) in list.iter().enumerate() {
                    if edge || seam.pinned.iter().any(|p| p.x == y) {
                        continue;
                    }
                    let reach = if y == 0.0 || y == 1.0 {
                        slide
                    } else {
                        slide.max(0.3 * spacing)
                    };
                    let e = norm3(sub3(boundary_point(&seam.bound, y), here));
                    if e <= reach && e < best_d {
                        best_k = Some(j);
                        best_d = e;
                    }
                }
                if let Some(k) = best_k {
                    seam.pinned.push(PinnedCrossing {
                        x: list[k],
                        uv: c,
                        at: x,
                    });
                } else {
                    let mut next = list;
                    next.push(x);
                    next.sort_by(|p, r| p.total_cmp(r));
                    set_list(&mut patches[seam.band], seam.side, next);
                    seam.pinned.push(PinnedCrossing { x, uv: c, at: x });
                    changed = true;
                }
            }
        }
        changed
    }

    /// Sample each trim seam from the final band isoparm lists and splice the samples into
    /// each face's trim rings.
    pub fn sample_trims(
        &mut self,
        patches: &[Patch],
        trims: &[Vec<Region2>],
        splits: &mut [SideSplits],
        tol: f64,
    ) -> Vec<Vec<Region2>> {
        let mut rings: BTreeMap<(usize, usize, usize, usize), Vec<Point2>> = BTreeMap::new();
        let slide = self.slide;
        for seam_idx in 0..self.trim_seams.len() {
            let seam = &mut self.trim_seams[seam_idx];
            let band = &patches[seam.band];
            let face = &patches[seam.face];
            let path = Self::trace(patches, trims, seam);
            for (c, x, _) in Self::crossings_of(patches, trims, seam, &path) {
                if seam
                    .pinned
                    .iter()
                    .any(|p| p.uv[0] == c[0] && p.uv[1] == c[1])
                {
                    continue;
                }
                seam.pinned.push(PinnedCrossing { x, uv: c, at: x });
                let target = splits[seam.band].get_mut(seam.side);
                if nearest(list_of(band, seam.side), x).is_none() && nearest(target, x).is_none() {
                    target.push(x);
                }
            }
            // A pin whose isoparm another isoparm passed between crossing and pin takes its own split.
            let list = list_of(band, seam.side);
            for pin in &mut seam.pinned {
                let a = pin.x.min(pin.at);
                let b = pin.x.max(pin.at);
                if !list.iter().any(|&z| z != pin.x && z > a && z < b) {
                    continue;
                }
                pin.x = pin.at;
                let target = splits[seam.band].get_mut(seam.side);
                if nearest(list, pin.at).is_none() && nearest(target, pin.at).is_none() {
                    target.push(pin.at);
                }
            }
            let [lo, hi] = seam.range;
            let mut candidates: Vec<f64> = list_of(band, seam.side)
                .iter()
                .chain(splits[seam.band].get(seam.side).iter())
                .copied()
                .filter(|&x| x >= lo - SAME && x <= hi + SAME)
                .collect();
            sort_dedup_f64(&mut candidates);

            let guess_at = |x: f64| -> Point2 {
                let mut best = path[0].1;
                let mut best_d = f64::INFINITY;
                for &(px, uv) in &path {
                    let d = (px - x).abs();
                    if d < best_d {
                        best = uv;
                        best_d = d;
                    }
                }
                best
            };

            seam.params.clear();
            seam.points.clear();
            seam.uv.clear();
            seam.gap.clear();
            seam.move_dist.clear();

            for x in candidates {
                let sp = unit_side_point(seam.side, x);
                let q = at(band, sp[0], sp[1]);
                let raw_own = inverse(face, q, guess_at(x));
                let own = [
                    if raw_own[0].abs() <= 1e-9 {
                        0.0
                    } else if (raw_own[0] - 1.0).abs() <= 1e-9 {
                        1.0
                    } else {
                        raw_own[0]
                    },
                    if raw_own[1].abs() <= 1e-9 {
                        0.0
                    } else if (raw_own[1] - 1.0).abs() <= 1e-9 {
                        1.0
                    } else {
                        raw_own[1]
                    },
                ];
                let pin = seam.pinned.iter().find(|p| p.x == x).copied();
                let gap = norm3(sub3(at(face, own[0], own[1]), q));
                if pin.is_none()
                    && (gap > tol || !Self::present_on(trims, seam.face, seam.trim, own))
                {
                    continue;
                }
                let uv = pin.map(|p| p.uv).unwrap_or(own);
                seam.params.push(x);
                seam.points.push(q);
                seam.uv.push(uv);
                seam.gap.push(gap);
            }
            seam.cls = vec![-1; seam.params.len()];
            if seam.uv.len() < 2 {
                continue;
            }
            let key = (seam.face, seam.trim, seam.shape, (seam.hole + 1) as usize);
            let ring_vec = rings
                .get(&key)
                .cloned()
                .unwrap_or_else(|| ring_of(trims, seam).to_vec());
            let mut spliced = splice(&ring_vec, &seam.uv, |p| {
                if !(p[0] >= 0.0 && p[0] <= 1.0 && p[1] >= 0.0 && p[1] <= 1.0) {
                    return false;
                }
                let hit = closest_on(&seam.bound, at_clamped(face, p));
                hit.distance <= tol && hit.x >= lo - SAME && hit.x <= hi + SAME
            });

            // Track endpoint positions inside `spliced.ring` without relying on pointer identity.
            let m = seam.uv.len();
            let mut end_pos = if spliced.forward {
                [0usize, m - 1]
            } else {
                [m - 1, 0]
            };
            let end_indices = [0usize, m - 1];
            for (slot, &end) in end_indices.iter().enumerate() {
                let p = seam.uv[end];
                if p[0] == 0.0 || p[0] == 1.0 || p[1] == 0.0 || p[1] == 1.0 {
                    continue;
                }
                let dir: isize = if (end == 0) == spliced.forward { -1 } else { 1 };
                let max_guard = spliced.ring.len();
                for _ in 0..max_guard {
                    let rlen = spliced.ring.len();
                    if rlen <= 1 {
                        break;
                    }
                    let at0 = end_pos[slot];
                    let next_idx = ((at0 as isize + dir).rem_euclid(rlen as isize)) as usize;
                    if next_idx == at0 {
                        break;
                    }
                    let next = spliced.ring[next_idx];
                    let q = seam.points[end];
                    if next[0] >= 0.0 && next[0] <= 1.0 && next[1] >= 0.0 && next[1] <= 1.0 {
                        let near_d = norm3(sub3(at(face, next[0], next[1]), q));
                        if (next[0] == 0.0 || next[0] == 1.0 || next[1] == 0.0 || next[1] == 1.0)
                            && near_d <= tol
                        {
                            spliced.ring.remove(next_idx);
                            for ep in &mut end_pos {
                                if next_idx < *ep {
                                    *ep -= 1;
                                }
                            }
                            spliced.ring[end_pos[slot]] = next;
                            seam.uv[end] = next;
                            break;
                        }
                        if near_d <= slide {
                            spliced.ring.remove(next_idx);
                            for ep in &mut end_pos {
                                if next_idx < *ep {
                                    *ep -= 1;
                                }
                            }
                            continue;
                        }
                        break;
                    }
                    let from = seam.uv[end];
                    let mut w = 1.0_f64;
                    for c in 0..2 {
                        if next[c] < 0.0 {
                            w = w.min(from[c] / (from[c] - next[c]));
                        }
                        if next[c] > 1.0 {
                            w = w.min((1.0 - from[c]) / (next[c] - from[c]));
                        }
                    }
                    let raw_e = [
                        from[0] + (next[0] - from[0]) * w,
                        from[1] + (next[1] - from[1]) * w,
                    ];
                    let e = [
                        if raw_e[0].abs() < 1e-12 {
                            0.0
                        } else if (raw_e[0] - 1.0).abs() < 1e-12 {
                            1.0
                        } else {
                            raw_e[0]
                        },
                        if raw_e[1].abs() < 1e-12 {
                            0.0
                        } else if (raw_e[1] - 1.0).abs() < 1e-12 {
                            1.0
                        } else {
                            raw_e[1]
                        },
                    ];
                    if norm3(sub3(at(face, e[0], e[1]), q)) <= tol {
                        spliced.ring[at0] = e;
                        seam.uv[end] = e;
                    }
                    break;
                }
            }
            rings.insert(key, spliced.ring);
            let face_idx = seam.face;
            for (k, &uv) in seam.uv.iter().enumerate() {
                seam.move_dist
                    .push(norm3(sub3(at(face, uv[0], uv[1]), seam.points[k])));
                self.trim_at
                    .insert((face_idx, f64_bits(uv[0]), f64_bits(uv[1])), (seam_idx, k));
                self.trim_near
                    .entry(face_idx)
                    .or_default()
                    .push((uv, seam_idx, k));
            }
        }

        trims
            .iter()
            .enumerate()
            .map(|(j, list)| {
                list.iter()
                    .enumerate()
                    .map(|(r, region)| {
                        region
                            .iter()
                            .enumerate()
                            .map(|(sh, shape)| {
                                let outer = rings
                                    .get(&(j, r, sh, 0))
                                    .cloned()
                                    .unwrap_or_else(|| shape.outer.clone());
                                let holes = shape
                                    .holes
                                    .iter()
                                    .enumerate()
                                    .map(|(k, h)| {
                                        rings
                                            .get(&(j, r, sh, k + 1))
                                            .cloned()
                                            .unwrap_or_else(|| h.clone())
                                    })
                                    .collect();
                                Shape2 { outer, holes }
                            })
                            .collect()
                    })
                    .collect()
            })
            .collect()
    }

    /// Whether a domain point of patch `face` is a trim seam sample.
    pub fn on_trim_seam(&self, face: usize, p: Point2) -> bool {
        self.trim_at
            .contains_key(&(face, f64_bits(p[0]), f64_bits(p[1])))
    }

    fn gaps(&self, patches: &[Patch]) -> Vec<GapMeasure> {
        self.seams
            .iter()
            .map(|seam| {
                let other = &patches[seam.other];
                let mut gap = 0.0_f64;
                let mut where_pt = seam.points.first().copied().unwrap_or([0.0, 0.0, 0.0]);
                for (k, &point) in seam.points.iter().enumerate() {
                    let p = unit_side_point(seam.other_side, seam.raw[k]);
                    let d = norm3(sub3(at(other, p[0], p[1]), point));
                    if d > gap {
                        gap = d;
                        where_pt = point;
                    }
                }
                GapMeasure { gap, at: where_pt }
            })
            .collect()
    }

    fn trim_gaps(&self) -> Vec<GapMeasure> {
        self.trim_seams
            .iter()
            .map(|seam| {
                let mut gap = 0.0_f64;
                let mut where_pt = seam.points.first().copied().unwrap_or([0.0, 0.0, 0.0]);
                for (k, &point) in seam.points.iter().enumerate() {
                    if seam.gap[k] > gap {
                        gap = seam.gap[k];
                        where_pt = point;
                    }
                }
                GapMeasure { gap, at: where_pt }
            })
            .collect()
    }

    fn owner_points(&self, owner: OwnerRef) -> &[P3] {
        match owner {
            OwnerRef::Side(idx) => &self.seams[idx].points,
            OwnerRef::Trim(idx) => &self.trim_seams[idx].points,
        }
    }

    fn limit(
        &self,
        patches: &[Patch],
        owner: OwnerRef,
        tolerance: f64,
        sew: Option<f64>,
    ) -> f64 {
        let pts = self.owner_points(owner);
        let mut total = 0.0_f64;
        for k in 1..pts.len() {
            total += norm3(sub3(pts[k], pts[k - 1]));
        }
        let fit = match owner {
            OwnerRef::Side(_) => 0.0,
            OwnerRef::Trim(idx) => {
                20.0 * patches[self.trim_seams[idx].band]
                    .spec
                    .transition
                    .and_then(|t| t.gap)
                    .unwrap_or(0.0)
            }
        };
        (2.0 * tolerance)
            .max(fit)
            .max(sew.unwrap_or(0.0).min(0.1 * total))
    }

    /// Judge every seam's measured gap against `tolerance` and optional `sew`.
    pub fn check(
        &self,
        patches: &[Patch],
        names: &[String],
        tolerance: f64,
        sew: Option<f64>,
    ) -> Result<Vec<TolerantSeam>, BevelError> {
        let mut tolerant = Vec::new();
        let mut failing = Vec::new();
        let side_gaps = self.gaps(patches);
        for (k, measured) in side_gaps.iter().enumerate() {
            let seam = &self.seams[k];
            let limit = self.limit(patches, OwnerRef::Side(k), tolerance, sew);
            let entry = TolerantSeam {
                seam: seam_label(names, seam),
                gap: measured.gap,
                at: measured.at,
                limit,
            };
            if measured.gap > limit {
                failing.push(entry);
            } else if measured.gap > tolerance {
                tolerant.push(entry);
            }
        }
        let trim_gaps = self.trim_gaps();
        for (k, measured) in trim_gaps.iter().enumerate() {
            let seam = &self.trim_seams[k];
            let limit = self.limit(patches, OwnerRef::Trim(k), tolerance, sew);
            let entry = TolerantSeam {
                seam: trim_label(names, seam),
                gap: measured.gap,
                at: measured.at,
                limit,
            };
            if measured.gap > limit {
                failing.push(entry);
            } else if measured.gap > tolerance {
                tolerant.push(entry);
            }
        }
        if !failing.is_empty() {
            let mut seams_json = String::from("[");
            for (i, e) in failing.iter().enumerate() {
                if i > 0 {
                    seams_json.push(',');
                }
                seams_json.push_str(&format!(
                    "{{\"seam\":{},\"gap\":{},\"at\":{},\"limit\":{}}}",
                    fmt_json_str(&e.seam),
                    fmt_json_f64(e.gap),
                    fmt_json_slice(&e.at),
                    fmt_json_f64(e.limit),
                ));
            }
            seams_json.push(']');
            let sew_part = match sew {
                Some(s) => format!(",\"sew\":{}", fmt_json_f64(s)),
                None => String::new(),
            };
            return Err(failed_precondition(
                "patch sides found shared meet within the sew tolerance",
                format!(
                    "{{\"seams\":{seams_json},\"tolerance\":{}{sew_part}}}",
                    fmt_json_f64(tolerance)
                ),
                Some("match the sides of every listed seam (layout continuity, nurbs.match), or pass sew (m) to sew them as tolerant seams; it is capped at a tenth of the seam length"),
            ));
        }
        Ok(tolerant)
    }

    /// Blend bands closed at an end (`link`).
    pub fn tolerant_chains(&self, names: &[String]) -> Vec<TolerantChain> {
        self.chains
            .iter()
            .map(|c| TolerantChain {
                band: names[c.band].clone(),
                from: c.from,
                end: c.end,
                vertices: c.count,
                move_dist: c.move_dist,
            })
            .collect()
    }

    /// Vertices where seams converge at their ends and merged within `slide` (`link`).
    pub fn tolerant_vertices(&self, names: &[String]) -> Vec<TolerantVertex> {
        self.converged
            .iter()
            .map(|v| TolerantVertex {
                seams: v
                    .seams
                    .iter()
                    .map(|&owner| match owner {
                        OwnerRef::Side(idx) => seam_label(names, &self.seams[idx]),
                        OwnerRef::Trim(idx) => trim_label(names, &self.trim_seams[idx]),
                    })
                    .collect(),
                move_dist: v.move_dist,
                at: v.at,
            })
            .collect()
    }

    /// Link seam samples into shared vertex classes, closing narrow blend ends and
    /// merging converging seam endpoints. Call after `crossings`.
    pub fn link(&mut self, patches: &[Patch], tolerance: f64, sew: Option<f64>) {
        struct Node {
            owner: OwnerRef,
            k: usize,
            at: Vec<(usize, P3)>,
        }

        let mut nodes: Vec<Node> = Vec::new();
        let mut parent: Vec<usize> = Vec::new();
        let mut first: BTreeMap<(usize, u64, u64), usize> = BTreeMap::new();

        for (seam_idx, seam) in self.seams.iter().enumerate() {
            for k in 0..seam.params.len() {
                let n = nodes.len();
                let mut at_pts = Vec::new();
                parent.push(n);
                let sides = [
                    (seam.owner, seam.owner_side, seam.params[k], true),
                    (seam.other, seam.other_side, seam.mapped[k], false),
                ];
                for (patch, side, x, is_owner) in sides {
                    if !x.is_finite() {
                        continue;
                    }
                    let p = unit_side_point(side, x);
                    let q = if is_owner {
                        seam.points[k]
                    } else {
                        at(&patches[patch], p[0], p[1])
                    };
                    at_pts.push((patch, q));
                    let key = (patch, f64_bits(p[0]), f64_bits(p[1]));
                    if let Some(&m) = first.get(&key) {
                        let a = index_root(&mut parent, n);
                        let b = index_root(&mut parent, m);
                        if a != b {
                            parent[a.max(b)] = a.min(b);
                        }
                    } else {
                        first.insert(key, n);
                    }
                }
                nodes.push(Node {
                    owner: OwnerRef::Side(seam_idx),
                    k,
                    at: at_pts,
                });
            }
        }

        for (seam_idx, seam) in self.trim_seams.iter().enumerate() {
            for k in 0..seam.params.len() {
                let n = nodes.len();
                let mut at_pts = Vec::new();
                parent.push(n);
                let uv = seam.uv[k];
                let entries = [
                    (
                        seam.band,
                        unit_side_point(seam.side, seam.params[k]),
                        seam.points[k],
                    ),
                    (seam.face, uv, at(&patches[seam.face], uv[0], uv[1])),
                ];
                for (patch, p, q) in entries {
                    at_pts.push((patch, q));
                    let key = (patch, f64_bits(p[0]), f64_bits(p[1]));
                    if let Some(&m) = first.get(&key) {
                        let a = index_root(&mut parent, n);
                        let b = index_root(&mut parent, m);
                        if a != b {
                            parent[a.max(b)] = a.min(b);
                        }
                    } else {
                        first.insert(key, n);
                    }
                }
                nodes.push(Node {
                    owner: OwnerRef::Trim(seam_idx),
                    k,
                    at: at_pts,
                });
            }
        }

        // Close blend bands from where their width drops below `slide` to their ends.
        self.chains.clear();
        let mut base: BTreeMap<OwnerRef, usize> = BTreeMap::new();
        for (n, node) in nodes.iter().enumerate() {
            if node.k == 0 {
                base.insert(node.owner, n);
            }
        }
        let node_at = |patch: usize, side: PatchSide, x: f64| -> Option<usize> {
            if let Some(entries) = self.touching.get(&(patch, side_ord(side))) {
                for &(seam_idx, owner) in entries {
                    let seam = &self.seams[seam_idx];
                    let list = if owner { &seam.params } else { &seam.mapped };
                    if let Some(k) = nearest(list, x) {
                        return Some(base[&OwnerRef::Side(seam_idx)] + k);
                    }
                }
            }
            for (seam_idx, seam) in self.trim_seams.iter().enumerate() {
                if seam.band != patch || seam.side != side {
                    continue;
                }
                if let Some(k) = nearest(&seam.params, x) {
                    return Some(base[&OwnerRef::Trim(seam_idx)] + k);
                }
            }
            None
        };

        for (b, band) in patches.iter().enumerate() {
            if band.spec.transition.map(|t| t.kind) != Some(TransitionKind::Blend) {
                continue;
            }
            for [sa, sb] in [
                [PatchSide::U0, PatchSide::U1],
                [PatchSide::V0, PatchSide::V1],
            ] {
                let joined = |side: PatchSide| {
                    self.touching.contains_key(&(b, side_ord(side)))
                        || self
                            .trim_seams
                            .iter()
                            .any(|t| t.band == b && t.side == side)
                };
                if !joined(sa) || !joined(sb) {
                    continue;
                }
                let list = list_of(band, sa);
                let width = |x: f64| {
                    let p = unit_side_point(sa, x);
                    let q = unit_side_point(sb, x);
                    norm3(sub3(at(band, p[0], p[1]), at(band, q[0], q[1])))
                };
                let fwd: Vec<f64> = list.to_vec();
                let rev: Vec<f64> = list.iter().rev().copied().collect();
                for order in [&fwd, &rev] {
                    if order.is_empty() {
                        continue;
                    }
                    let mut count = 0usize;
                    let mut move_dist = 0.0_f64;
                    let mut from = order[0];
                    for &x in order {
                        let w = width(x);
                        if !(w < self.slide) {
                            break;
                        }
                        let (Some(na), Some(nb)) = (node_at(b, sa, x), node_at(b, sb, x)) else {
                            break;
                        };
                        let r = index_root(&mut parent, na);
                        let t = index_root(&mut parent, nb);
                        if r != t {
                            parent[r.max(t)] = r.min(t);
                        }
                        count += 1;
                        move_dist = move_dist.max(w);
                        from = x;
                    }
                    if count > 0 && move_dist > 0.0 {
                        self.chains.push(ChainEntry {
                            band: b,
                            from,
                            end: order[0],
                            count,
                            move_dist,
                        });
                    }
                }
            }
        }

        let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for n in 0..nodes.len() {
            let r = index_root(&mut parent, n);
            groups.entry(r).or_default().push(n);
        }

        self.classes.clear();
        self.converged.clear();
        let side_lens: Vec<usize> = self.seams.iter().map(|s| s.params.len()).collect();
        let trim_lens: Vec<usize> = self.trim_seams.iter().map(|s| s.params.len()).collect();
        let side_limits: Vec<f64> = (0..self.seams.len())
            .map(|idx| self.limit(patches, OwnerRef::Side(idx), tolerance, sew))
            .collect();
        let trim_limits: Vec<f64> = (0..self.trim_seams.len())
            .map(|idx| self.limit(patches, OwnerRef::Trim(idx), tolerance, sew))
            .collect();
        let mut seams_of: Vec<BTreeSet<OwnerRef>> = Vec::new();
        let mut ends: Vec<bool> = Vec::new();
        let is_end = |n: usize| -> bool {
            let node = &nodes[n];
            let len = match node.owner {
                OwnerRef::Side(idx) => side_lens[idx],
                OwnerRef::Trim(idx) => trim_lens[idx],
            };
            node.k == 0 || node.k + 1 == len
        };
        let cap = |a: &BTreeSet<OwnerRef>, b: &BTreeSet<OwnerRef>| -> f64 {
            let mut m = f64::INFINITY;
            for &x in a.iter().chain(b.iter()) {
                let lim = match x {
                    OwnerRef::Side(idx) => side_limits[idx],
                    OwnerRef::Trim(idx) => trim_limits[idx],
                };
                m = m.min(lim);
            }
            m
        };
        let cell_size = if self.slide > 0.0 { self.slide } else { 1e-9 };
        let cell_key = |patch: usize, q: P3, d: [i64; 3]| -> (usize, i64, i64, i64) {
            (
                patch,
                (q[0] / cell_size).floor() as i64 + d[0],
                (q[1] / cell_size).floor() as i64 + d[1],
                (q[2] / cell_size).floor() as i64 + d[2],
            )
        };
        let mut cells: BTreeMap<(usize, i64, i64, i64), Vec<(usize, P3)>> = BTreeMap::new();

        for members in groups.values() {
            let mine: BTreeSet<OwnerRef> = members.iter().map(|&n| nodes[n].owner).collect();
            let end = members.iter().all(|&n| is_end(n));
            let points: Vec<(usize, P3)> = members
                .iter()
                .flat_map(|&n| nodes[n].at.iter().copied())
                .collect();
            let mut best: Option<usize> = None;
            let mut best_d = f64::INFINITY;
            for &(patch, q) in &points {
                for dx in -1..=1 {
                    for dy in -1..=1 {
                        for dz in -1..=1 {
                            let Some(bucket) = cells.get(&cell_key(patch, q, [dx, dy, dz])) else {
                                continue;
                            };
                            for &(oc, oq) in bucket {
                                let d = norm3(sub3(oq, q));
                                let theirs = &seams_of[oc];
                                let reach = if end && ends[oc] {
                                    self.slide
                                } else {
                                    cap(&mine, theirs)
                                };
                                if d <= reach
                                    && d < best_d
                                    && !mine.iter().any(|x| theirs.contains(x))
                                {
                                    best = Some(oc);
                                    best_d = d;
                                }
                            }
                        }
                    }
                }
            }
            let c = match best {
                None => {
                    let head = &nodes[members[0]];
                    let pt = self.owner_points(head.owner)[head.k];
                    let idx = self.classes.len();
                    self.classes.push(VertexClass { point: pt, id: -1 });
                    seams_of.push(BTreeSet::new());
                    ends.push(end);
                    idx
                }
                Some(c) => {
                    ends[c] = ends[c] && end;
                    let theirs = &seams_of[c];
                    if best_d > cap(&mine, theirs) {
                        let pt = self.classes[c].point;
                        if let Some(v) = self.converged.iter_mut().find(|x| x.class_idx == c) {
                            v.move_dist = v.move_dist.max(best_d);
                            for &x in &mine {
                                v.seams.insert(x);
                            }
                        } else {
                            let mut combined: BTreeSet<OwnerRef> = theirs.clone();
                            for &x in &mine {
                                combined.insert(x);
                            }
                            self.converged.push(ConvergedEntry {
                                class_idx: c,
                                at: pt,
                                move_dist: best_d,
                                seams: combined,
                            });
                        }
                    }
                    c
                }
            };
            for &x in &mine {
                seams_of[c].insert(x);
            }
            for &n in members {
                let node = &nodes[n];
                match node.owner {
                    OwnerRef::Side(idx) => self.seams[idx].cls[node.k] = c as i32,
                    OwnerRef::Trim(idx) => self.trim_seams[idx].cls[node.k] = c as i32,
                }
            }
            for &(patch, q) in &points {
                cells
                    .entry(cell_key(patch, q, [0, 0, 0]))
                    .or_default()
                    .push((c, q));
            }
        }
    }

    /// Resolve the mesh vertex ID of domain point `p` on patch `i`: its seam samples'
    /// shared vertex class, or a positional weld through `welder`.
    pub fn vertex(
        &mut self,
        mesh: &mut EditMesh,
        patches: &[Patch],
        i: usize,
        p: Point2,
        welder: &mut Welder3,
    ) -> Result<i32, BevelError> {
        let mut cls_idx: Option<usize> = None;

        let trim_hit = self
            .trim_at
            .get(&(i, f64_bits(p[0]), f64_bits(p[1])))
            .copied()
            .or_else(|| {
                self.trim_near.get(&i).and_then(|list| {
                    list.iter()
                        .find(|(uv, _, _)| (uv[0] - p[0]).abs() + (uv[1] - p[1]).abs() <= 1e-9)
                        .map(|&(_, seam_idx, k)| (seam_idx, k))
                })
            });
        if let Some((seam_idx, k)) = trim_hit {
            let c = self.trim_seams[seam_idx].cls[k];
            if c >= 0 {
                cls_idx = Some(c as usize);
            }
        }

        let on_sides = sides_of(p);
        for on in &on_sides {
            for seam in &self.trim_seams {
                if seam.band != i || seam.side != on.side {
                    continue;
                }
                if let Some(k) = nearest(&seam.params, on.x) {
                    let c = seam.cls[k];
                    if c >= 0 {
                        let cu = c as usize;
                        if cls_idx.is_none()
                            || (self.classes[cls_idx.unwrap()].id < 0 && self.classes[cu].id >= 0)
                        {
                            cls_idx = Some(cu);
                        }
                    }
                }
            }
        }

        for on in &on_sides {
            if let Some(entries) = self.touching.get(&(i, side_ord(on.side))) {
                for &(seam_idx, owner) in entries {
                    let seam = &self.seams[seam_idx];
                    let list = if owner { &seam.params } else { &seam.mapped };
                    if let Some(k) = nearest(list, on.x) {
                        let c = seam.cls[k];
                        if c >= 0 {
                            let cu = c as usize;
                            if cls_idx.is_none()
                                || (self.classes[cls_idx.unwrap()].id < 0
                                    && self.classes[cu].id >= 0)
                            {
                                cls_idx = Some(cu);
                            }
                        }
                    }
                }
            }
        }

        let Some(ci) = cls_idx else {
            return welder.id(mesh, at(&patches[i], p[0], p[1]), i, false);
        };
        if self.classes[ci].id < 0 {
            let pt = self.classes[ci].point;
            let id = welder.id(mesh, pt, i, true)?;
            self.classes[ci].id = id;
        } else {
            welder.use_vertex(self.classes[ci].id, i);
        }
        Ok(self.classes[ci].id)
    }

    /// Build per-seam gap and weld-move report entries for downstream quality checks.
    pub fn report(
        &self,
        patches: &[Patch],
        names: &[String],
        welder: &Welder3,
    ) -> Vec<SeamReportEntry> {
        let side_gaps = self.gaps(patches);
        let mut out = Vec::with_capacity(self.seams.len() + self.trim_seams.len());
        for (k, seam) in self.seams.iter().enumerate() {
            let mut move_rec = welder.moves.get(&pair_key(seam.owner, seam.other)).copied();
            let other = &patches[seam.other];
            let own = |y: f64| {
                let p = unit_side_point(seam.other_side, y);
                at(other, p[0], p[1])
            };
            for (j, &point) in seam.points.iter().enumerate() {
                let ci = seam.cls.get(j).copied().unwrap_or(-1);
                if ci < 0 || (ci as usize) >= self.classes.len() {
                    continue;
                }
                let c = self.classes[ci as usize];
                let y = seam.mapped.get(j).copied().unwrap_or(f64::NAN);
                let slide_d = if y.is_nan() {
                    0.0
                } else {
                    norm3(sub3(own(y), own(seam.raw[j])))
                };
                let d = norm3(sub3(c.point, point)).max(slide_d);
                if d > move_rec.map(|m| m.distance).unwrap_or(0.0) {
                    move_rec = Some(WeldMove {
                        distance: d,
                        at: c.point,
                    });
                }
            }
            out.push(SeamReportEntry {
                owner: seam.owner,
                seam: SurfaceSeam {
                    a: names[seam.owner].clone(),
                    side_a: seam.owner_side,
                    b: names[seam.other].clone(),
                    side_b: SeamSideB::Side(seam.other_side),
                    gap: side_gaps[k].gap,
                    weld_move: move_rec.map(|m| m.distance).unwrap_or(0.0),
                    weld_at: move_rec.map(|m| m.at),
                },
            });
        }
        let trim_gaps = self.trim_gaps();
        for (k, seam) in self.trim_seams.iter().enumerate() {
            let mut move_rec = welder.moves.get(&pair_key(seam.band, seam.face)).copied();
            for (j, &point) in seam.points.iter().enumerate() {
                let ci = seam.cls.get(j).copied().unwrap_or(-1);
                let Some(&mv) = seam.move_dist.get(j) else {
                    continue;
                };
                if ci < 0 || (ci as usize) >= self.classes.len() {
                    continue;
                }
                let c = self.classes[ci as usize];
                let d = norm3(sub3(c.point, point)).max(mv);
                if d > move_rec.map(|m| m.distance).unwrap_or(0.0) {
                    move_rec = Some(WeldMove {
                        distance: d,
                        at: c.point,
                    });
                }
            }
            out.push(SeamReportEntry {
                owner: seam.band,
                seam: SurfaceSeam {
                    a: names[seam.band].clone(),
                    side_a: seam.side,
                    b: names[seam.face].clone(),
                    side_b: SeamSideB::Trim(seam.trim),
                    gap: trim_gaps[k].gap,
                    weld_move: move_rec.map(|m| m.distance).unwrap_or(0.0),
                    weld_at: move_rec.map(|m| m.at),
                },
            });
        }
        out
    }
}

// ---- Welder3 --------------------------------------------------------------------------------

/// Spatial 3D vertex welder with distinct within-patch (`own`) and across-patch (`cross`)
/// merge radii, tracking the largest cross-patch weld move per patch pair.
#[derive(Debug, Clone)]
pub struct Welder3 {
    pub moves: BTreeMap<(usize, usize), WeldMove>,
    cells: BTreeMap<(i64, i64, i64), Vec<i32>>,
    users: BTreeMap<i32, Vec<usize>>,
    own: f64,
    cross: f64,
}

impl Welder3 {
    pub fn new(own: f64, cross: f64) -> Self {
        Self {
            moves: BTreeMap::new(),
            cells: BTreeMap::new(),
            users: BTreeMap::new(),
            own,
            cross,
        }
    }

    /// Record that `patch` uses existing vertex `v` (a seam vertex created by another patch).
    pub fn use_vertex(&mut self, v: i32, patch: usize) {
        let list = self.users.entry(v).or_default();
        if !list.contains(&patch) {
            list.push(patch);
        }
    }

    /// Return the welded vertex ID for position `p` on `patch` (`seam = true` disables `own` snapping).
    pub fn id(
        &mut self,
        mesh: &mut EditMesh,
        p: P3,
        patch: usize,
        seam: bool,
    ) -> Result<i32, BevelError> {
        let size = self.own.max(self.cross);
        let cx = (p[0] / size).floor() as i64;
        let cy = (p[1] / size).floor() as i64;
        let cz = (p[2] / size).floor() as i64;
        let mut best: i32 = -1;
        let mut best_d = f64::INFINITY;
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    let Some(bucket) = self.cells.get(&(cx + dx, cy + dy, cz + dz)) else {
                        continue;
                    };
                    for &v in bucket {
                        let d = norm3(sub3(mesh.position(v), p));
                        let same_patch = self
                            .users
                            .get(&v)
                            .is_some_and(|list| list.contains(&patch));
                        let limit = if !seam && same_patch {
                            self.own
                        } else {
                            self.cross
                        };
                        if d <= limit && d < best_d {
                            best = v;
                            best_d = d;
                        }
                    }
                }
            }
        }
        if best >= 0 {
            let best_pos = mesh.position(best);
            let users = self.users.entry(best).or_default();
            if !users.contains(&patch) {
                if best_d > 0.0 {
                    for &from in users.iter() {
                        let key = pair_key(from, patch);
                        let prev = self.moves.get(&key).map(|m| m.distance).unwrap_or(0.0);
                        if best_d > prev {
                            self.moves.insert(
                                key,
                                WeldMove {
                                    distance: best_d,
                                    at: best_pos,
                                },
                            );
                        }
                    }
                }
                users.push(patch);
            }
            return Ok(best);
        }
        let v = mesh
            .add_vertex(p[0], p[1], p[2])
            .map_err(BevelError::from_kernel)?;
        self.users.insert(v, vec![patch]);
        self.cells.entry((cx, cy, cz)).or_default().push(v);
        Ok(v)
    }
}

// ---- unit tests -----------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::freeform::types::{DomainRegion, DomainRegionKind, PatchTransition, TransitionContinuity};
    use crate::nurbs::basis::surface_domain;

    fn bilinear_patch(p00: P3, p10: P3, p01: P3, p11: P3, name: &str) -> Patch {
        let surface = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![p00, p01, p10, p11],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let ((u0, u1), (v0, v1)) = surface_domain(&surface);
        Patch {
            spec: SurfacePatch {
                surface: surface.clone(),
                name: Some(name.to_string()),
                trims: Vec::new(),
                imprints: Vec::new(),
                flip: false,
                inflections: None,
                transition: None,
                support: None,
            },
            surface,
            u: [u0, u1],
            v: [v0, v1],
            s: vec![0.0, 0.5, 1.0],
            t: vec![0.0, 0.5, 1.0],
        }
    }

    #[test]
    fn unit_side_point_and_sides_of_corners_and_edges() {
        assert_eq!(unit_side_point(PatchSide::U0, 0.3), [0.0, 0.3]);
        assert_eq!(unit_side_point(PatchSide::U1, 0.7), [1.0, 0.7]);
        assert_eq!(unit_side_point(PatchSide::V0, 0.2), [0.2, 0.0]);
        assert_eq!(unit_side_point(PatchSide::V1, 0.8), [0.8, 1.0]);

        let corner = sides_of([0.0, 1.0]);
        assert_eq!(corner.len(), 2);
        assert_eq!(corner[0].side, PatchSide::U0);
        assert_eq!(corner[0].x, 1.0);
        assert_eq!(corner[1].side, PatchSide::V1);
        assert_eq!(corner[1].x, 0.0);

        assert!(sides_of([0.5, 0.5]).is_empty());
    }

    #[test]
    fn seam_table_discovers_refines_and_links_shared_edge_between_two_patches() {
        let mut p0 = bilinear_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            "left",
        );
        let mut p1 = bilinear_patch(
            [1.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            "right",
        );
        // Deliberately mismatched V isoparms across the shared x=1 seam.
        p0.t = vec![0.0, 0.25, 1.0];
        p1.t = vec![0.0, 0.75, 1.0];
        let mut patches = vec![p0, p1];
        let names = vec!["left".to_string(), "right".to_string()];

        let mut table = SeamTable::find(&patches, 1e-4, &[], &[]);
        assert_eq!(table.seam_count(), 1);
        table.refine(&mut patches);
        // Both sides now contain 0.25 and 0.75.
        assert!(patches[0].t.iter().any(|&v| (v - 0.75).abs() < 1e-9));
        assert!(patches[1].t.iter().any(|&v| (v - 0.25).abs() < 1e-9));

        table.sample(&patches);
        let tol_seams = table.check(&patches, &names, 1e-5, None).unwrap();
        assert!(tol_seams.is_empty());
        table.link(&patches, 1e-5, None);

        let mut mesh = EditMesh::new();
        let mut welder = Welder3::new(1e-4, 1e-5);
        for &v in &[0.0, 0.25, 0.75, 1.0] {
            let v_left = table.vertex(&mut mesh, &patches, 0, [1.0, v], &mut welder).unwrap();
            let v_right = table.vertex(&mut mesh, &patches, 1, [0.0, v], &mut welder).unwrap();
            assert_eq!(v_left, v_right, "shared seam point at v={v} must share vertex ID");
        }
        let report = table.report(&patches, &names, &welder);
        assert_eq!(report.len(), 1);
        assert_eq!(report[0].owner, 0);
        assert_eq!(report[0].seam.a, "left");
        assert_eq!(report[0].seam.side_a, PatchSide::U1);
        assert_eq!(report[0].seam.b, "right");
        assert_eq!(report[0].seam.side_b, SeamSideB::Side(PatchSide::U0));
        assert!(report[0].seam.gap < 1e-12);
    }

    #[test]
    fn seam_table_checks_gap_limits_and_reports_tolerant_or_failing() {
        let p0 = bilinear_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            "a",
        );
        // Gap of 1e-4 m (above tolerance 1e-5, within reach 5e-4)
        let p1 = bilinear_patch(
            [1.0001, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [1.0001, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            "b",
        );
        let patches = vec![p0, p1];
        let names = vec!["a".to_string(), "b".to_string()];
        let mut table = SeamTable::find(&patches, 5e-4, &[], &[]);
        assert_eq!(table.seam_count(), 1);
        table.sample(&patches);

        // Without `sew`, gap 1e-4 > 2 * tolerance (2e-5) fails precondition.
        let err = table.check(&patches, &names, 1e-5, None).unwrap_err();
        assert_eq!(err.code, "model-precondition");

        // With `sew = 2e-4`, seam passes as a tolerant seam warning.
        let tolerant = table.check(&patches, &names, 1e-5, Some(2e-4)).unwrap();
        assert_eq!(tolerant.len(), 1);
        assert!((tolerant[0].gap - 1e-4).abs() < 1e-9);
    }

    #[test]
    fn seam_table_trim_seam_pins_band_isoparms_and_shares_vertices() {
        // Face covers [0, 1] x [0, 1] on z=0, trimmed over x in [0.8, 1.0] (vertical trim edge at x=0.8).
        let mut face = bilinear_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            "face",
        );
        face.t = vec![0.0, 0.25, 0.5, 0.75, 1.0];
        let trim_region: Region2 = vec![Shape2::new(vec![
            [0.8, -0.05],
            [1.05, -0.05],
            [1.05, 1.05],
            [0.8, 1.05],
        ])];
        face.spec.trims.push(DomainRegion {
            kind: DomainRegionKind::Uv(trim_region.clone()),
            ring: None,
        });

        // Blend band runs along y (u parameter of band), contact v0 at x=0.8 on z=0,
        // lifting off to v1 at x=1.0, z=0.2 (as a real fillet band toward an adjacent wall).
        let mut band = bilinear_patch(
            [0.8, 0.0, 0.0],
            [0.8, 1.0, 0.0],
            [1.0, 0.0, 0.2],
            [1.0, 1.0, 0.2],
            "blend",
        );
        band.s = vec![0.0, 0.5, 1.0];
        band.t = vec![0.0, 1.0];
        band.spec.transition = Some(PatchTransition {
            kind: TransitionKind::Blend,
            continuity: TransitionContinuity::G1,
            gap: Some(1e-5),
        });

        let mut patches = vec![face, band];
        let trims = vec![vec![trim_region], Vec::new()];
        let names = vec!["face".to_string(), "blend".to_string()];

        let mut table = SeamTable::find(&patches, 1e-4, &[], &trims);
        table.find_trims(&patches, &trims, 1e-3, 1e-4);
        assert_eq!(table.trim_seam_count(), 1);
        assert!(table.hosts_trim_seam(0, 0));

        assert!(table.demand_trims(&mut patches, &trims, true));
        // Band s list should now be pinned at face's t crossings: 0.25, 0.5, 0.75.
        for &expected in &[0.25, 0.5, 0.75] {
            assert!(
                patches[1].s.iter().any(|&x| (x - expected).abs() < 1e-6),
                "band s={:?} missing pinned crossing {expected}",
                patches[1].s
            );
        }

        table.sample(&patches);
        let mut splits = vec![SideSplits::default(), SideSplits::default()];
        let conformed = table.sample_trims(&patches, &trims, &mut splits, 1e-3);
        assert_eq!(conformed.len(), 2);
        assert!(table.on_trim_seam(0, [0.8, 0.5]));

        let tol_seams = table.check(&patches, &names, 1e-5, None).unwrap();
        assert!(tol_seams.is_empty());
        table.link(&patches, 1e-5, None);

        let mut mesh = EditMesh::new();
        let mut welder = Welder3::new(1e-4, 1e-5);
        let v_face = table.vertex(&mut mesh, &patches, 0, [0.8, 0.5], &mut welder).unwrap();
        let v_band = table.vertex(&mut mesh, &patches, 1, [0.5, 0.0], &mut welder).unwrap();
        assert_eq!(v_face, v_band);

        let report = table.report(&patches, &names, &welder);
        assert_eq!(report.len(), 1);
        assert_eq!(report[0].owner, 1);
        assert_eq!(report[0].seam.side_b, SeamSideB::Trim(0));
    }

    #[test]
    fn welder3_enforces_own_vs_cross_limits_and_records_moves() {
        let mut mesh = EditMesh::new();
        let mut welder = Welder3::new(1e-2, 1e-4);

        let v0 = welder.id(&mut mesh, [0.0, 0.0, 0.0], 0, false).unwrap();
        // Same patch within `own` (5e-3 <= 1e-2) welds to v0.
        let v1 = welder.id(&mut mesh, [5e-3, 0.0, 0.0], 0, false).unwrap();
        assert_eq!(v0, v1);

        // Different patch at 5e-3 (> cross 1e-4) does NOT weld.
        let v2 = welder.id(&mut mesh, [5e-3, 0.0, 0.0], 1, false).unwrap();
        assert_ne!(v0, v2);

        // Different patch at 5e-5 (<= cross 1e-4) DOES weld and records the move.
        let v3 = welder.id(&mut mesh, [5e-5, 0.0, 0.0], 2, false).unwrap();
        assert_eq!(v0, v3);
        let mv = welder.moves.get(&(0, 2)).expect("expected recorded move");
        assert!((mv.distance - 5e-5).abs() < 1e-12);
    }
}
