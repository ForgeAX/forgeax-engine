//! Freeform NURBS surface tessellation (`append_surface`) and shut-line splitting (`split_along`).
//!
//! Direct port of `packages/modeling/src/surface.ts`.
//!
//! Adaptive isoparm grids per patch meet chord and angle criteria; trims and imprints cut
//! cells via `crate::ops::region2d` in the normalized parameter domain; shared seams are
//! owned and sampled once through [`SeamTable`] and welded via [`Welder3`]. Full cells stay
//! quads; cut cells are triangulated with ear clipping and metric-scaled Lawson Delaunay
//! flips. `uv0` carries metric domain coordinates (`s * lu, t * lv`) and `uv1` carries
//! normalized `(s, t)`.

use std::collections::{BTreeMap, BTreeSet};
use std::f64::consts::PI;

use crate::dmath::{atan2, hypot2};
use crate::mesh::{CornerChannelKind, EditMesh, FACE_EDGE_ROUND};
use crate::nurbs::algebra::surface_split;
use crate::nurbs::basis::{check_curve, check_surface, domain as curve_domain, surface_domain};
use crate::nurbs::eval::{curve_derivatives, surface_derivatives, SurfaceLocator};
use crate::nurbs::types::degenerate_geometry;
use crate::ops::cleanup::cleanup_slivers_report;
use crate::ops::primitives::{add_attributed_faces, Attribution};
use crate::ops::region2d::{
    region_bounds, run_region_shapes, signed_area as ring_area, RegionJobParams, RegionOp,
};
use crate::ops::remesh_query::orient2d;
use crate::solve::sparse_full::WorkBudget;

pub use crate::query::watertight::FACE_SURFACE_TRIM;

use super::seams::{
    at, point_segment_distance3, sides_of, unit_side_point, DeclaredSeam, Patch, SeamReportEntry,
    SeamTable, SideSplits, Welder3,
};
use super::types::{
    cross3, dot3, failed_precondition, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg,
    norm3, sub3, unit3, with_detail_kv, BevelError, DomainRegion, DomainRegionKind, OrthoView,
    PatchSide, Point2, Region2, Severity, Shape2, SplitCut, SurfaceDirection, SurfaceImprint,
    SurfacePatch, TransitionKind, P3,
};

const DEG: f64 = PI / 180.0;

/// Box margin around the normalized domain that shut-line offsets extend to before clipping.
const SPLIT_MARGIN: f64 = 0.05;
/// Largest distance between a shut-line offset and its polyline (meters): 1 micrometer.
const SPLIT_CHORD: f64 = 1e-6;
const SPLIT_SAMPLES: usize = 64;
const SPLIT_DEPTH: usize = 10;

// ---- public option & result types -----------------------------------------------------------

/// How `append_surface` handles quads that bend out of plane by more than `5 * tolerance`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum NonPlanarMode {
    /// Split non-planar quads along their shorter diagonal (default).
    #[default]
    Split,
    /// Keep non-planar quads unsplit for later editing or subdivision.
    Keep,
}

/// Isoparm spacing policy for `append_surface`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SurfaceSpacing {
    /// Refine adaptively where chord or angle criteria demand (default).
    #[default]
    Adaptive,
    /// Space isoparms evenly in arc length between C0 knot lines, then refine where needed.
    Even,
}

/// Non-fatal diagnostic reported alongside `append_surface`.
#[derive(Debug, Clone, PartialEq)]
pub struct SurfaceDiagnostic {
    pub severity: Severity,
    pub message: String,
    pub detail_json: String,
}

/// Options for [`append_surface`].
#[derive(Debug, Clone)]
pub struct SurfaceOptions {
    pub patches: Vec<SurfacePatch>,
    /// Largest distance between the surface and its mesh, meters (default `0.001`).
    pub chord: Option<f64>,
    /// Largest tangent turn across one segment, degrees (default `12.0`).
    pub angle: Option<f64>,
    /// Segment cap per direction and patch (default `256`).
    pub max_segments: Option<usize>,
    /// Distance within which coincident vertices of different patches merge (default `tolerance.max(1e-9)`).
    pub weld: Option<f64>,
    /// Within-patch snap distance (default `chord / 4.0`).
    pub snap: Option<f64>,
    /// Largest measured seam gap to sew, meters (capped at 1/10 of seam length).
    pub sew: Option<f64>,
    /// Non-planar quad policy (default `NonPlanarMode::Split`).
    pub non_planar: NonPlanarMode,
    /// Isoparm spacing policy (default `SurfaceSpacing::Adaptive`).
    pub spacing: SurfaceSpacing,
    /// Depth in meters of a ring of quads along every trim loop (default `0.0`).
    pub trim_ring: Option<f64>,
    /// Model tolerance in meters (default `1e-5`).
    pub tolerance: f64,
    /// Face attribution (label, material, tag).
    pub attribution: Attribution,
    /// Optional patch names for seam reporting (defaults to each patch's `name` or `"surface"`).
    pub names: Option<Vec<String>>,
    /// Side pairs declared shared by a patch layout.
    pub declared: Vec<DeclaredSeam>,
    /// Whether to run sliver removal on newly created faces (default `true`).
    pub remove_slivers: bool,
}

impl Default for SurfaceOptions {
    fn default() -> Self {
        Self {
            patches: Vec::new(),
            chord: None,
            angle: None,
            max_segments: None,
            weld: None,
            snap: None,
            sew: None,
            non_planar: NonPlanarMode::Split,
            spacing: SurfaceSpacing::Adaptive,
            trim_ring: None,
            tolerance: 1e-5,
            attribution: Attribution::default(),
            names: None,
            declared: Vec::new(),
            remove_slivers: true,
        }
    }
}

impl SurfaceOptions {
    pub fn new(patches: Vec<SurfacePatch>) -> Self {
        Self {
            patches,
            ..Self::default()
        }
    }
}

/// Output of [`append_surface`]: face counts per role, diagnostics, trim loops, and seam reports.
#[derive(Debug, Clone)]
pub struct AppendSurfaceResult {
    pub counts: BTreeMap<String, usize>,
    pub diagnostics: Vec<SurfaceDiagnostic>,
    pub trim_loops: Vec<Vec<Vec<Point2>>>,
    pub seams: Vec<SeamReportEntry>,
}

/// Options for [`split_along`].
#[derive(Debug, Clone, PartialEq)]
pub struct SplitAlongOptions {
    /// Shut-line gap in meters, measured across the line along the surface.
    pub gap: f64,
    /// Names (role and tag) of the two resulting halves `a` and `b`.
    pub names: [String; 2],
    /// Optional trim ring depth in meters along each half's cut.
    pub ring: Option<f64>,
}

/// Output of [`split_along`].
#[derive(Debug, Clone, PartialEq)]
pub struct SplitAlongResult {
    pub a: SurfacePatch,
    pub b: SurfacePatch,
    /// Largest distance between the cut curve and the patch in meters (`0.0` for an isoparm).
    pub deviation: f64,
}

// ---- internal math & region helpers ---------------------------------------------------------

#[inline]
fn f64_bits(x: f64) -> u64 {
    if x == 0.0 {
        0.0_f64.to_bits()
    } else {
        x.to_bits()
    }
}

#[inline]
fn js_round_usize(x: f64) -> usize {
    (x + 0.5).floor().max(0.0) as usize
}

#[inline]
fn add3(a: P3, b: P3) -> P3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn scale3(a: P3, s: f64) -> P3 {
    [a[0] * s, a[1] * s, a[2] * s]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParamAxis {
    S,
    T,
}

/// First partial derivatives in normalized domain coordinates.
fn partials(patch: &Patch, s: f64, t: f64) -> (P3, P3, P3) {
    let du = patch.u[1] - patch.u[0];
    let dv = patch.v[1] - patch.v[0];
    let d = surface_derivatives(&patch.surface, patch.u[0] + s * du, patch.v[0] + t * dv, 1);
    let su = d[1][0];
    let sv = d[0][1];
    (
        d[0][0],
        [su[0] * du, su[1] * du, su[2] * du],
        [sv[0] * dv, sv[1] * dv, sv[2] * dv],
    )
}

#[inline]
fn turn_angle(a: P3, b: P3) -> f64 {
    if norm3(a) == 0.0 || norm3(b) == 0.0 {
        return 0.0;
    }
    atan2(norm3(cross3(a, b)), dot3(a, b))
}

fn to_domain(su: P3, sv: P3, d: P3) -> Point2 {
    let e = dot3(su, su);
    let f = dot3(su, sv);
    let g = dot3(sv, sv);
    let a = dot3(su, d);
    let b = dot3(sv, d);
    let det = e * g - f * f;
    if det == 0.0 {
        [0.0, 0.0]
    } else {
        [(g * a - f * b) / det, (e * b - f * a) / det]
    }
}

fn region_binary(op: RegionOp, a: &[Shape2], b: &[Shape2]) -> Result<Region2, BevelError> {
    let mut work = WorkBudget::unlimited();
    let out = run_region_shapes(&[a, b], &RegionJobParams::binary(op, 1e-10), &mut work)?;
    Ok(out.region)
}

// ---- 2D polygon triangulation (port of polygon2d.ts: bridgeHoles + clipEars + delaunayFlips)

#[inline]
fn poly_turn(points: &[Point2], a: usize, b: usize, c: usize) -> f64 {
    let pa = points[a];
    let pb = points[b];
    let pc = points[c];
    orient2d(pa[0], pa[1], pb[0], pb[1], pc[0], pc[1])
}

#[inline]
fn poly_in_triangle(points: &[Point2], a: usize, b: usize, c: usize, p: usize) -> bool {
    poly_turn(points, a, b, p) >= 0.0
        && poly_turn(points, b, c, p) >= 0.0
        && poly_turn(points, c, a, p) >= 0.0
}

fn segments_meet(a: Point2, b: Point2, c: Point2, d: Point2) -> bool {
    let o1 = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
    let o2 = orient2d(a[0], a[1], b[0], b[1], d[0], d[1]);
    let o3 = orient2d(c[0], c[1], d[0], d[1], a[0], a[1]);
    let o4 = orient2d(c[0], c[1], d[0], d[1], b[0], b[1]);
    if ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
    {
        return true;
    }
    let on = |p: Point2, q: Point2, r: Point2| {
        p[0].min(q[0]) <= r[0]
            && r[0] <= p[0].max(q[0])
            && p[1].min(q[1]) <= r[1]
            && r[1] <= p[1].max(q[1])
    };
    (o1 == 0.0 && on(a, b, c))
        || (o2 == 0.0 && on(a, b, d))
        || (o3 == 0.0 && on(c, d, a))
        || (o4 == 0.0 && on(c, d, b))
}

fn poly_bridgeable(
    points: &[Point2],
    ring: &[usize],
    i: usize,
    m: usize,
    holes: &[Vec<usize>],
) -> bool {
    let n = ring.len();
    let q = ring[i];
    let prev = ring[(i + n - 1) % n];
    let next = ring[(i + 1) % n];
    let left = |a: usize, b: usize| poly_turn(points, a, b, m) > 0.0;
    let inside = if poly_turn(points, prev, q, next) > 0.0 {
        left(prev, q) && left(q, next)
    } else {
        left(prev, q) || left(q, next)
    };
    if !inside {
        return false;
    }
    let pm = points[m];
    let pq = points[q];
    for k in 0..n {
        let a = ring[k];
        let b = ring[(k + 1) % n];
        if a == q || b == q || a == m || b == m {
            continue;
        }
        if segments_meet(pm, pq, points[a], points[b]) {
            return false;
        }
    }
    for hole in holes {
        let hn = hole.len();
        for k in 0..hn {
            let a = hole[k];
            let b = hole[(k + 1) % hn];
            if a == q || b == q || a == m || b == m {
                continue;
            }
            if segments_meet(pm, pq, points[a], points[b]) {
                return false;
            }
        }
    }
    true
}

fn poly_bridge_holes(
    points: &[Point2],
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Result<Vec<usize>, BevelError> {
    let mut ring = outer.to_vec();
    let rightmost = |hole: &[usize]| -> usize {
        let mut best = 0usize;
        for i in 1..hole.len() {
            let p = points[hole[i]];
            let q = points[hole[best]];
            if p[0] > q[0] || (p[0] == q[0] && p[1] < q[1]) {
                best = i;
            }
        }
        best
    };
    let mut order: Vec<(usize, usize)> = holes
        .iter()
        .enumerate()
        .map(|(i, hole)| (i, rightmost(hole)))
        .collect();
    order.sort_by(|&(ia, ata), &(ib, atb)| {
        let pa = points[holes[ia][ata]];
        let pb = points[holes[ib][atb]];
        pb[0].total_cmp(&pa[0]).then_with(|| ia.cmp(&ib))
    });

    for (hole_idx, at_pos) in order {
        let hole = &holes[hole_idx];
        let m = hole[at_pos];
        let [mx, my] = points[m];
        let mut best_x = f64::INFINITY;
        let mut candidate: Option<usize> = None;
        let rlen = ring.len();
        for i in 0..rlen {
            let a = points[ring[i]];
            let b = points[ring[(i + 1) % rlen]];
            if a[1] == b[1] || my < a[1].min(b[1]) || my > a[1].max(b[1]) {
                continue;
            }
            let x = a[0] + ((my - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
            if x <= mx || x >= best_x {
                continue;
            }
            best_x = x;
            candidate = Some(if a[0] >= b[0] { i } else { (i + 1) % rlen });
        }
        let Some(candidate) = candidate else {
            return Err(degenerate_geometry(
                "every hole sees the outline",
                format!("{{\"hole\":{at_pos}}}"),
                None,
            ));
        };
        let p = points[ring[candidate]];
        let triangle = if my < p[1] {
            [[mx, my], [best_x, my], p]
        } else {
            [[mx, my], p, [best_x, my]]
        };
        let inside_tri = |q: Point2| {
            orient2d(
                triangle[0][0],
                triangle[0][1],
                triangle[1][0],
                triangle[1][1],
                q[0],
                q[1],
            ) >= 0.0
                && orient2d(
                    triangle[1][0],
                    triangle[1][1],
                    triangle[2][0],
                    triangle[2][1],
                    q[0],
                    q[1],
                ) >= 0.0
                && orient2d(
                    triangle[2][0],
                    triangle[2][1],
                    triangle[0][0],
                    triangle[0][1],
                    q[0],
                    q[1],
                ) >= 0.0
        };
        let mut best_tan = f64::INFINITY;
        let mut chosen = candidate;
        for i in 0..rlen {
            if i == candidate {
                continue;
            }
            let q = points[ring[i]];
            if q[0] < mx || q[0] > p[0] || (q[0] == p[0] && q[1] == p[1]) || !inside_tri(q) {
                continue;
            }
            let prev = ring[(i + rlen - 1) % rlen];
            let next = ring[(i + 1) % rlen];
            if poly_turn(points, prev, ring[i], next) >= 0.0 {
                continue;
            }
            let dx = q[0] - mx;
            let denom = if dx != 0.0 { dx } else { f64::MIN_POSITIVE };
            let tan = (my - q[1]).abs() / denom;
            if tan < best_tan || (tan == best_tan && q[0] > points[ring[chosen]][0]) {
                best_tan = tan;
                chosen = i;
            }
        }
        if !poly_bridgeable(points, &ring, chosen, m, holes) {
            let mut by_dist: Vec<(usize, f64)> = ring
                .iter()
                .enumerate()
                .map(|(i, &v)| {
                    let q = points[v];
                    (i, (q[0] - mx) * (q[0] - mx) + (q[1] - my) * (q[1] - my))
                })
                .collect();
            by_dist.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let Some(&(found_i, _)) = by_dist
                .iter()
                .find(|&&(i, _)| poly_bridgeable(points, &ring, i, m, holes))
            else {
                return Err(degenerate_geometry(
                    "every hole sees the outline",
                    format!("{{\"hole\":{at_pos}}}"),
                    None,
                ));
            };
            chosen = found_i;
        }
        let mut next_ring = Vec::with_capacity(rlen + hole.len() + 2);
        next_ring.extend_from_slice(&ring[..=chosen]);
        for k in 0..=hole.len() {
            next_ring.push(hole[(at_pos + k) % hole.len()]);
        }
        next_ring.push(ring[chosen]);
        next_ring.extend_from_slice(&ring[(chosen + 1)..]);
        ring = next_ring;
    }
    Ok(ring)
}

fn poly_clip_ears(points: &[Point2], ring: &[usize]) -> Result<Vec<[usize; 3]>, BevelError> {
    let n = ring.len();
    if n < 3 {
        return Ok(Vec::new());
    }
    let mut next: Vec<usize> = (0..n).map(|i| (i + 1) % n).collect();
    let mut prev: Vec<usize> = (0..n).map(|i| (i + n - 1) % n).collect();
    let mut blocking = BTreeSet::new();
    let classify = |j: usize, prev: &[usize], next: &[usize], blocking: &mut BTreeSet<usize>| {
        if poly_turn(points, ring[prev[j]], ring[j], ring[next[j]]) > 0.0 {
            blocking.remove(&j);
        } else {
            blocking.insert(j);
        }
    };
    for j in 0..n {
        classify(j, &prev, &next, &mut blocking);
    }
    let mut triangles = Vec::with_capacity(n.saturating_sub(2));
    let mut alive = n;
    let mut i = 0usize;
    let mut stalled = 0usize;
    while alive > 3 {
        let a = prev[i];
        let c = next[i];
        let mut ear = poly_turn(points, ring[a], ring[i], ring[c]) > 0.0;
        if ear {
            for &j in &blocking {
                if j == a || j == i || j == c {
                    continue;
                }
                let v = ring[j];
                if v == ring[a] || v == ring[i] || v == ring[c] {
                    continue;
                }
                if poly_in_triangle(points, ring[a], ring[i], ring[c], v) {
                    ear = false;
                    break;
                }
            }
        }
        if ear {
            triangles.push([ring[a], ring[i], ring[c]]);
            next[a] = c;
            prev[c] = a;
            blocking.remove(&i);
            classify(a, &prev, &next, &mut blocking);
            classify(c, &prev, &next, &mut blocking);
            alive -= 1;
            stalled = 0;
            i = c;
            continue;
        }
        i = c;
        stalled += 1;
        if stalled > alive {
            return Err(degenerate_geometry(
                "the outline with holes is a simple polygon",
                format!("{{\"remaining\":{alive}}}"),
                None,
            ));
        }
    }
    let a = prev[i];
    let c = next[i];
    if poly_turn(points, ring[a], ring[i], ring[c]) > 0.0 {
        triangles.push([ring[a], ring[i], ring[c]]);
    }
    Ok(triangles)
}

#[inline]
fn in_circle(a: Point2, b: Point2, c: Point2, d: Point2) -> f64 {
    let adx = a[0] - d[0];
    let ady = a[1] - d[1];
    let bdx = b[0] - d[0];
    let bdy = b[1] - d[1];
    let cdx = c[0] - d[0];
    let cdy = c[1] - d[1];
    let ad = adx * adx + ady * ady;
    let bd = bdx * bdx + bdy * bdy;
    let cd = cdx * cdx + cdy * cdy;
    adx * (bdy * cd - bd * cdy) - ady * (bdx * cd - bd * cdx) + ad * (bdx * cdy - bdy * cdx)
}

fn poly_delaunay_flips(
    points: &[Point2],
    mut tris: Vec<[usize; 3]>,
    metric: Point2,
) -> Vec<[usize; 3]> {
    let q: Vec<Point2> = points
        .iter()
        .map(|p| [p[0] * metric[0], p[1] * metric[1]])
        .collect();
    let mut owner: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    let index_tri = |owner: &mut BTreeMap<(usize, usize), usize>, tri: [usize; 3], i: usize| {
        for k in 0..3 {
            owner.insert((tri[k], tri[(k + 1) % 3]), i);
        }
    };
    for (i, &t) in tris.iter().enumerate() {
        index_tri(&mut owner, t, i);
    }
    let mut scale = 1e-300_f64;
    for &p in &q {
        scale = scale.max(p[0].abs() + p[1].abs());
    }
    let eps = 1e-12 * scale * scale * scale * scale;
    let mut changed = true;
    let max_passes = 4 * tris.len() + 8;
    for _pass in 0..max_passes {
        if !changed {
            break;
        }
        changed = false;
        for i in 0..tris.len() {
            for k in 0..3 {
                let t = tris[i];
                let a = t[k];
                let b = t[(k + 1) % 3];
                let c = t[(k + 2) % 3];
                let Some(&j) = owner.get(&(b, a)) else {
                    continue;
                };
                let u = tris[j];
                let Some(&d) = u.iter().find(|&&v| v != a && v != b) else {
                    continue;
                };
                let (pa, pb, pc, pd) = (q[a], q[b], q[c], q[d]);
                if in_circle(pa, pb, pc, pd) <= eps {
                    continue;
                }
                if orient2d(pc[0], pc[1], pa[0], pa[1], pd[0], pd[1]) <= 0.0 {
                    continue;
                }
                if orient2d(pd[0], pd[1], pb[0], pb[1], pc[0], pc[1]) <= 0.0 {
                    continue;
                }
                owner.remove(&(a, b));
                owner.remove(&(b, a));
                tris[i] = [c, a, d];
                tris[j] = [d, b, c];
                index_tri(&mut owner, tris[i], i);
                index_tri(&mut owner, tris[j], j);
                changed = true;
                break;
            }
        }
    }
    tris
}

fn triangulate_polygon(
    points: &[Point2],
    outer: &[usize],
    holes: &[Vec<usize>],
    metric: Point2,
) -> Result<Vec<[usize; 3]>, BevelError> {
    let ring = poly_bridge_holes(points, outer, holes)?;
    let triangles = poly_clip_ears(points, &ring)?;
    Ok(poly_delaunay_flips(points, triangles, metric))
}

// ---- adaptive isoparm refinement ------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Criteria {
    chord: f64,
    angle: f64,
    max_segments: usize,
}

fn needs_split(
    patch: &Patch,
    along: ParamAxis,
    a: f64,
    b: f64,
    probe: f64,
    criteria: &Criteria,
) -> bool {
    let point = |x: f64| match along {
        ParamAxis::S => at(patch, x, probe),
        ParamAxis::T => at(patch, probe, x),
    };
    let pa = point(a);
    let pb = point(b);
    for f in [0.25_f64, 0.5, 0.75] {
        if point_segment_distance3(point(a + (b - a) * f), pa, pb) > criteria.chord {
            return true;
        }
    }
    let tangent = |x: f64| match along {
        ParamAxis::S => partials(patch, x, probe).1,
        ParamAxis::T => partials(patch, probe, x).2,
    };
    turn_angle(tangent(a), tangent(b)) > criteria.angle
}

fn probes(list: &[f64]) -> Vec<f64> {
    let mut all = Vec::with_capacity(list.len() * 2);
    all.extend_from_slice(list);
    for i in 1..list.len() {
        all.push((list[i - 1] + list[i]) * 0.5);
    }
    all.sort_by(|x, y| x.total_cmp(y));
    if all.len() <= 17 {
        return all;
    }
    let step = ((all.len() - 1) as f64) / 16.0;
    (0..17)
        .map(|k| all[js_round_usize((k as f64) * step)])
        .collect()
}

fn refine_direction(patch: &mut Patch, along: ParamAxis, criteria: &Criteria) -> bool {
    let list = match along {
        ParamAxis::S => patch.s.clone(),
        ParamAxis::T => patch.t.clone(),
    };
    let across = probes(match along {
        ParamAxis::S => &patch.t,
        ParamAxis::T => &patch.s,
    });
    let mut out = vec![list[0]];
    let mut changed = false;

    fn split_rec(
        patch: &Patch,
        along: ParamAxis,
        across: &[f64],
        list_len: usize,
        criteria: &Criteria,
        a: f64,
        b: f64,
        depth: usize,
        out: &mut Vec<f64>,
        changed: &mut bool,
    ) {
        if depth < 16
            && out.len() + list_len < criteria.max_segments
            && across
                .iter()
                .any(|&probe| needs_split(patch, along, a, b, probe, criteria))
        {
            *changed = true;
            let m = (a + b) * 0.5;
            split_rec(
                patch,
                along,
                across,
                list_len,
                criteria,
                a,
                m,
                depth + 1,
                out,
                changed,
            );
            split_rec(
                patch,
                along,
                across,
                list_len,
                criteria,
                m,
                b,
                depth + 1,
                out,
                changed,
            );
            return;
        }
        out.push(b);
    }

    for i in 0..list.len().saturating_sub(1) {
        split_rec(
            patch,
            along,
            &across,
            list.len(),
            criteria,
            list[i],
            list[i + 1],
            0,
            &mut out,
            &mut changed,
        );
    }
    match along {
        ParamAxis::S => patch.s = out,
        ParamAxis::T => patch.t = out,
    }
    changed
}

fn refine_cells(patch: &mut Patch, criteria: &Criteria) -> bool {
    let mut split_s = BTreeSet::new();
    let mut split_t = BTreeSet::new();
    let ns = patch.s.len();
    let nt = patch.t.len();
    let mut nodes = Vec::with_capacity(ns * nt);
    for &s in &patch.s {
        for &t in &patch.t {
            nodes.push(at(patch, s, t));
        }
    }
    let node = |i: usize, j: usize| nodes[i * nt + j];
    let mid = |a: P3, b: P3| {
        [
            (a[0] + b[0]) * 0.5,
            (a[1] + b[1]) * 0.5,
            (a[2] + b[2]) * 0.5,
        ]
    };
    for i in 0..ns.saturating_sub(1) {
        for j in 0..nt.saturating_sub(1) {
            let (c, su, sv) = partials(
                patch,
                (patch.s[i] + patch.s[i + 1]) * 0.5,
                (patch.t[j] + patch.t[j + 1]) * 0.5,
            );
            let n = cross3(su, sv);
            let nl = norm3(n);
            let off = |q: P3| {
                let d = sub3(c, q);
                if nl == 0.0 {
                    norm3(d)
                } else {
                    dot3(d, n).abs() / nl
                }
            };
            let error = off(mid(node(i, j), node(i + 1, j + 1)))
                .max(off(mid(node(i + 1, j), node(i, j + 1))));
            if error > criteria.chord {
                split_s.insert(i);
                split_t.insert(j);
            }
        }
    }
    let grow = |list: &[f64], marked: &BTreeSet<usize>| -> Vec<f64> {
        if marked.is_empty() || list.len() + marked.len() > criteria.max_segments + 1 {
            return list.to_vec();
        }
        let mut out = Vec::with_capacity(list.len() + marked.len());
        for (i, &val) in list.iter().enumerate() {
            out.push(val);
            if marked.contains(&i) {
                out.push((val + list[i + 1]) * 0.5);
            }
        }
        out
    };
    let s = grow(&patch.s, &split_s);
    let t = grow(&patch.t, &split_t);
    let changed = s.len() != patch.s.len() || t.len() != patch.t.len();
    patch.s = s;
    patch.t = t;
    changed
}

fn initial_list(knots: &[f64], range: [f64; 2]) -> Vec<f64> {
    let mut values = vec![0.0_f64, 1.0];
    let span = range[1] - range[0];
    for &k in knots {
        if k > range[0] && k < range[1] {
            values.push((k - range[0]) / span);
        }
    }
    sort_dedup_f64(&mut values);
    values
}

// ---- domain regions & view projection -------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct ViewSample {
    s: f64,
    t: f64,
    q: P3,
}

fn invert_view(patch: &Patch, view: OrthoView, target: Point2, grid: &[ViewSample]) -> Point2 {
    let mut best = grid[0];
    let mut best_d = f64::INFINITY;
    for &g in grid {
        let d = hypot2(g.q[0] - target[0], g.q[1] - target[1]);
        if d < best_d {
            best_d = d;
            best = g;
        }
    }
    let mut s = best.s;
    let mut t = best.t;
    for _ in 0..40 {
        let (p, su, sv) = partials(patch, s, t);
        let q = view.to_view(p);
        let a = view.to_view(su);
        let b = view.to_view(sv);
        let rx = q[0] - target[0];
        let ry = q[1] - target[1];
        let det = a[0] * b[1] - a[1] * b[0];
        if det == 0.0 {
            break;
        }
        let ds = (b[1] * rx - b[0] * ry) / det;
        let dt = (a[0] * ry - a[1] * rx) / det;
        let ns = (s - ds).clamp(0.0, 1.0);
        let nt = (t - dt).clamp(0.0, 1.0);
        let done = (ns - s).abs() < 1e-14 && (nt - t).abs() < 1e-14;
        s = ns;
        t = nt;
        if done {
            break;
        }
    }
    [s, t]
}

#[inline]
fn at_clamped(patch: &Patch, p: Point2) -> P3 {
    at(patch, p[0].clamp(0.0, 1.0), p[1].clamp(0.0, 1.0))
}

fn refine_ring(patch: &Patch, ring: &[Point2], chord: f64) -> Vec<Point2> {
    let mut out = Vec::with_capacity(ring.len());

    fn split_edge(
        patch: &Patch,
        a: Point2,
        b: Point2,
        chord: f64,
        depth: usize,
        out: &mut Vec<Point2>,
    ) {
        let m = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
        if depth < 12
            && point_segment_distance3(
                at_clamped(patch, m),
                at_clamped(patch, a),
                at_clamped(patch, b),
            ) > chord
        {
            split_edge(patch, a, m, chord, depth + 1, out);
            out.push(m);
            split_edge(patch, m, b, chord, depth + 1, out);
        }
    }

    for i in 0..ring.len() {
        let a = ring[i];
        out.push(a);
        split_edge(patch, a, ring[(i + 1) % ring.len()], chord, 0, &mut out);
    }
    out
}

fn build_view_grid(patch: &Patch, view: OrthoView) -> Vec<ViewSample> {
    let toward = view.frame().toward;
    let flip_sign = if patch.spec.flip { -1.0 } else { 1.0 };
    let mut all = Vec::with_capacity(patch.s.len() * patch.t.len());
    let mut facing = Vec::new();
    for &s in &patch.s {
        for &t in &patch.t {
            let (p, su, sv) = partials(patch, s, t);
            let sample = ViewSample {
                s,
                t,
                q: view.to_view(p),
            };
            if dot3(cross3(su, sv), toward) * flip_sign > 0.0 {
                facing.push(sample);
            }
            all.push(sample);
        }
    }
    if !facing.is_empty() {
        facing
    } else {
        all
    }
}

fn domain_region(
    patch: &Patch,
    spec: &DomainRegion,
    chord: f64,
    view_cache: &mut BTreeMap<OrthoView, Vec<ViewSample>>,
) -> Result<Region2, BevelError> {
    let input: Region2 = match &spec.kind {
        DomainRegionKind::Uv(region) => region.clone(),
        DomainRegionKind::View { view, region } => {
            let samples = view_cache
                .entry(*view)
                .or_insert_with(|| build_view_grid(patch, *view));
            let samples_slice: &[ViewSample] = samples.as_slice();
            region
                .iter()
                .map(|shape| {
                    let map_ring = |ring: &[Point2]| -> Vec<Point2> {
                        ring.iter()
                            .map(|&p| invert_view(patch, *view, p, samples_slice))
                            .collect()
                    };
                    Shape2 {
                        outer: map_ring(&shape.outer),
                        holes: shape.holes.iter().map(|h| map_ring(h)).collect(),
                    }
                })
                .collect()
        }
    };
    for shape in &input {
        for &p in shape
            .outer
            .iter()
            .chain(shape.holes.iter().flat_map(|h| h.iter()))
        {
            if !p[0].is_finite() || !p[1].is_finite() {
                return Err(invalid_arg(
                    "domain region points are finite",
                    format!("{{\"point\":{}}}", fmt_json_slice(&p)),
                ));
            }
        }
    }
    Ok(input
        .iter()
        .map(|shape| Shape2 {
            outer: refine_ring(patch, &shape.outer, chord),
            holes: shape
                .holes
                .iter()
                .map(|h| refine_ring(patch, h, chord))
                .collect(),
        })
        .collect())
}

// ---- spacing & support isoparms -------------------------------------------------------------

fn arc_length(patch: &Patch, along: ParamAxis) -> f64 {
    let mut total = 0.0_f64;
    for across in [0.25_f64, 0.5, 0.75] {
        let mut prev = match along {
            ParamAxis::S => at(patch, 0.0, across),
            ParamAxis::T => at(patch, across, 0.0),
        };
        for k in 1..=32 {
            let x = (k as f64) / 32.0;
            let p = match along {
                ParamAxis::S => at(patch, x, across),
                ParamAxis::T => at(patch, across, x),
            };
            total += norm3(sub3(p, prev));
            prev = p;
        }
    }
    total / 3.0
}

fn breaks(patch: &Patch, along: ParamAxis) -> Vec<f64> {
    let (knots, degree, [a, b]) = match along {
        ParamAxis::S => (&patch.surface.knots_u, patch.surface.degree_u, patch.u),
        ParamAxis::T => (&patch.surface.knots_v, patch.surface.degree_v, patch.v),
    };
    let mut unique = knots.clone();
    sort_dedup_f64(&mut unique);
    let mut out = vec![0.0_f64, 1.0];
    for k in unique {
        if !(k > a && k < b) {
            continue;
        }
        let mult = knots.iter().filter(|&&x| x == k).count();
        if mult >= degree {
            out.push((k - a) / (b - a));
        }
    }
    out.sort_by(|x, y| x.total_cmp(y));
    out
}

fn arc_table(patch: &Patch, along: ParamAxis, samples: usize) -> Vec<f64> {
    let mut table = Vec::with_capacity(samples + 1);
    table.push(0.0);
    let mut prev = match along {
        ParamAxis::S => at(patch, 0.0, 0.5),
        ParamAxis::T => at(patch, 0.5, 0.0),
    };
    for k in 1..=samples {
        let x = (k as f64) / (samples as f64);
        let p = match along {
            ParamAxis::S => at(patch, x, 0.5),
            ParamAxis::T => at(patch, 0.5, x),
        };
        table.push(table[k - 1] + norm3(sub3(p, prev)));
        prev = p;
    }
    table
}

fn param_at(table: &[f64], target: f64) -> f64 {
    let n = table.len() - 1;
    for k in 1..=n {
        let a = table[k - 1];
        let b = table[k];
        if b >= target {
            let frac = if b > a { (target - a) / (b - a) } else { 0.0 };
            return ((k - 1) as f64 + frac) / (n as f64);
        }
    }
    1.0
}

fn even_list(patch: &Patch, along: ParamAxis, cell: f64, max_segments: usize) -> Vec<f64> {
    let list = match along {
        ParamAxis::S => &patch.s,
        ParamAxis::T => &patch.t,
    };
    let table = arc_table(patch, along, 512);
    let total = table[512];
    let lines = breaks(patch, along);
    if !(total > 0.0) {
        return list.clone();
    }
    let mut out = vec![0.0_f64];
    let by_cell = if cell > 0.0 {
        js_round_usize(total / cell)
    } else {
        0
    };
    let intervals = max_segments.min((list.len().saturating_sub(1)).max(by_cell));
    for k in 1..lines.len() {
        let a = lines[k - 1];
        let b = lines[k];
        let la = table[js_round_usize(a * 512.0).min(512)];
        let lb = table[js_round_usize(b * 512.0).min(512)];
        let n = 1usize.max(js_round_usize(((intervals as f64) * (lb - la)) / total));
        for i in 1..n {
            out.push(param_at(&table, la + ((lb - la) * (i as f64)) / (n as f64)));
        }
        out.push(b);
    }
    sort_dedup_f64(&mut out);
    out
}

fn support_param(patch: &Patch, side: PatchSide, d: f64) -> f64 {
    let along = match side {
        PatchSide::U0 | PatchSide::U1 => ParamAxis::S,
        PatchSide::V0 | PatchSide::V1 => ParamAxis::T,
    };
    let reverse = matches!(side, PatchSide::U1 | PatchSide::V1);
    let mut sum = 0.0_f64;
    for across in [0.1_f64, 0.3, 0.5, 0.7, 0.9] {
        let point = |x: f64| {
            let y = if reverse { 1.0 - x } else { x };
            match along {
                ParamAxis::S => at(patch, y, across),
                ParamAxis::T => at(patch, across, y),
            }
        };
        let mut travelled = 0.0_f64;
        let mut prev = point(0.0);
        let mut found = 1.0_f64;
        for k in 1..=1024 {
            let p = point((k as f64) / 1024.0);
            let step = norm3(sub3(p, prev));
            if travelled + step >= d {
                let frac = if step > 0.0 {
                    (d - travelled) / step
                } else {
                    0.0
                };
                found = ((k - 1) as f64 + frac) / 1024.0;
                break;
            }
            travelled += step;
            prev = p;
        }
        sum += found;
    }
    let x = sum / 5.0;
    if reverse {
        1.0 - x
    } else {
        x
    }
}

fn add_support(patch: &mut Patch, index: usize) -> Result<(), BevelError> {
    let Some(support) = patch.spec.support.clone() else {
        return Ok(());
    };
    let offsets = &support.offsets;
    if offsets.is_empty()
        || offsets.len() > 3
        || !offsets.iter().all(|&o| o.is_finite() && o > 0.0)
        || support.sides.is_empty()
    {
        return Err(invalid_arg(
            "support has sides among u0, u1, v0, v1 and one to three positive offsets",
            format!("{{\"patch\":{index}}}"),
        ));
    }
    for &side in &support.sides {
        let along = match side {
            PatchSide::U0 | PatchSide::U1 => ParamAxis::S,
            PatchSide::V0 | PatchSide::V1 => ParamAxis::T,
        };
        let params: Vec<f64> = offsets
            .iter()
            .map(|&o| support_param(patch, side, o))
            .collect();
        if params.iter().any(|&x| !(x > 0.0 && x < 1.0)) {
            return Err(failed_precondition(
                "every support offset lies inside the patch",
                format!(
                    "{{\"patch\":{index},\"side\":{},\"offsets\":{}}}",
                    fmt_json_str(side.as_str()),
                    fmt_json_slice(offsets),
                ),
                None,
            ));
        }
        let is_low = matches!(side, PatchSide::U0 | PatchSide::V0);
        let far = if is_low {
            params.iter().copied().fold(f64::NEG_INFINITY, f64::max)
        } else {
            params.iter().copied().fold(f64::INFINITY, f64::min)
        };
        let list = match along {
            ParamAxis::S => &patch.s,
            ParamAxis::T => &patch.t,
        };
        let mut next: Vec<f64> = list
            .iter()
            .copied()
            .filter(|&x| {
                if is_low {
                    x == 0.0 || x > far * 1.5
                } else {
                    x == 1.0 || 1.0 - x > (1.0 - far) * 1.5
                }
            })
            .collect();
        next.extend(params);
        sort_dedup_f64(&mut next);
        match along {
            ParamAxis::S => patch.s = next,
            ParamAxis::T => patch.t = next,
        }
    }
    Ok(())
}

fn tag_support(mesh: &mut EditMesh, patches: &[Patch], before: &BTreeSet<i32>) {
    let mut sides: Vec<(Vec<P3>, f64)> = Vec::new();
    for patch in patches {
        let Some(support) = &patch.spec.support else {
            continue;
        };
        let reach = support.offsets.iter().copied().fold(0.0_f64, f64::max) * 1.01;
        for &side in &support.sides {
            let fixed = if matches!(side, PatchSide::U0 | PatchSide::V0) {
                0.0
            } else {
                1.0
            };
            let is_u = matches!(side, PatchSide::U0 | PatchSide::U1);
            let pts: Vec<P3> = (0..=128)
                .map(|k| {
                    let x = (k as f64) / 128.0;
                    if is_u {
                        at(patch, fixed, x)
                    } else {
                        at(patch, x, fixed)
                    }
                })
                .collect();
            sides.push((pts, reach));
        }
    }
    if sides.is_empty() {
        return;
    }
    let tag = mesh.tag_index("support", true);
    let faces = mesh.faces();
    for f in faces {
        if before.contains(&f) {
            continue;
        }
        let verts = mesh.face_vertices(f);
        let n = verts.len() as f64;
        let mut c = [0.0_f64; 3];
        for v in verts {
            let p = mesh.position(v);
            c[0] += p[0] / n;
            c[1] += p[1] / n;
            c[2] += p[2] / n;
        }
        let near_side = sides.iter().any(|(pts, reach)| {
            (1..pts.len()).any(|k| point_segment_distance3(c, pts[k - 1], pts[k]) <= *reach)
        });
        if near_side {
            mesh.add_tag(f, tag);
        }
    }
}

// ---- trim rings & domain cutting ------------------------------------------------------------

#[derive(Debug, Clone)]
struct Piece {
    loop_pts: Vec<Point2>,
    imprint: isize,
    trim: bool,
    band: bool,
}

struct Cut {
    pieces: Vec<Piece>,
    trim_loops: Vec<Vec<Point2>>,
    imprints: Vec<(Region2, SurfaceImprint)>,
    lu: f64,
    lv: f64,
}

#[inline]
fn on_side(p: Point2, q: Point2) -> bool {
    (p[0] == q[0] && (p[0] == 0.0 || p[0] == 1.0)) || (p[1] == q[1] && (p[1] == 0.0 || p[1] == 1.0))
}

fn clear_side_ends(
    loop_pts: Vec<Point2>,
    patch: &Patch,
    depth: f64,
    lu: f64,
    lv: f64,
    snap: f64,
) -> Vec<Point2> {
    let n = loop_pts.len();
    let side: Vec<bool> = (0..n)
        .map(|k| on_side(loop_pts[k], loop_pts[(k + 1) % n]))
        .collect();
    let point = |k: usize| at(patch, loop_pts[k][0], loop_pts[k][1]);
    let flat = |k: usize| [loop_pts[k][0] * lu, loop_pts[k][1] * lv, 0.0];
    let mut drop_set = BTreeSet::new();
    for e in 0..n {
        for dir in [1_isize, -1] {
            let away = if dir == 1 {
                side[(e + n - 1) % n]
            } else {
                side[e]
            };
            let toward = if dir == 1 {
                side[e]
            } else {
                side[(e + n - 1) % n]
            };
            if !away || toward {
                continue;
            }
            let end = point(e);
            let mut close = Vec::new();
            let mut j = ((e as isize + dir).rem_euclid(n as isize)) as usize;
            while !side[j]
                && !side[(j + n - 1) % n]
                && close.len() + 3 < n
                && norm3(sub3(point(j), end)) < depth
            {
                close.push(j);
                j = ((j as isize + dir).rem_euclid(n as isize)) as usize;
            }
            if close
                .iter()
                .all(|&k| point_segment_distance3(flat(k), flat(e), flat(j)) <= snap)
            {
                for k in close {
                    drop_set.insert(k);
                }
            }
        }
    }
    if drop_set.is_empty() {
        loop_pts
    } else {
        loop_pts
            .into_iter()
            .enumerate()
            .filter_map(|(k, p)| if drop_set.contains(&k) { None } else { Some(p) })
            .collect()
    }
}

fn ring_loop(
    loop_pts: &[Point2],
    outer: bool,
    depth: f64,
    lu: f64,
    lv: f64,
    patch: &Patch,
    snap: f64,
    out: &mut Vec<Piece>,
) -> Result<Vec<Point2>, BevelError> {
    let area2 = |l: &[Point2]| -> f64 {
        let mut a = 0.0_f64;
        for k in 0..l.len() {
            let p = l[k];
            let q = l[(k + 1) % l.len()];
            a += (p[0] * q[1] - q[0] * p[1]) * lu * lv;
        }
        a
    };
    let mut oriented = loop_pts.to_vec();
    if (area2(&oriented) > 0.0) != outer {
        oriented.reverse();
    }
    let b = clear_side_ends(oriented, patch, depth, lu, lv, snap);
    let n = b.len();
    let right = |su: P3, sv: P3, p: Point2, q: Point2| -> P3 {
        let edge = add3(scale3(su, q[0] - p[0]), scale3(sv, q[1] - p[1]));
        unit3(cross3(edge, cross3(su, sv)))
    };
    let side: Vec<bool> = (0..n).map(|k| on_side(b[k], b[(k + 1) % n])).collect();
    let o: Vec<Point2> = (0..n)
        .map(|k| {
            let p = b[k];
            let before = side[(k + n - 1) % n];
            let after = side[k];
            let prev = b[(k + n - 1) % n];
            let next = b[(k + 1) % n];
            if before && after {
                return p;
            }
            let (_, su, sv) = partials(patch, p[0], p[1]);
            if before || after {
                let normal = if after {
                    right(su, sv, prev, p)
                } else {
                    right(su, sv, p, next)
                };
                let from = if after { next } else { prev };
                let d = [p[0] - from[0], p[1] - from[1]];
                let l = hypot2(d[0], d[1]);
                let along = if l > 0.0 {
                    add3(scale3(su, d[0] / l), scale3(sv, d[1] / l))
                } else {
                    [0.0, 0.0, 0.0]
                };
                let unit = norm3(along);
                let cos_v = if unit > 0.0 {
                    dot3(along, normal) / unit
                } else {
                    0.0
                };
                if !(cos_v > 0.0) {
                    return [f64::NAN, f64::NAN];
                }
                let axis = if d[0] != 0.0 { 0usize } else { 1usize };
                let sign = if d[axis] > 0.0 {
                    1.0
                } else if d[axis] < 0.0 {
                    -1.0
                } else {
                    0.0
                };
                let target = p[axis] + (sign * depth) / cos_v.max(0.25) / unit;
                let mut best = target;
                let mut off = depth / 2.0 / unit;
                let list = if axis == 0 { &patch.s } else { &patch.t };
                for &x in list {
                    let beyond = (x - target) * sign;
                    if beyond >= 0.0 && beyond < off {
                        best = x;
                        off = beyond;
                    }
                }
                return if axis == 0 {
                    [best, p[1]]
                } else {
                    [p[0], best]
                };
            }
            let n1 = right(su, sv, prev, p);
            let n2 = right(su, sv, p, next);
            let c = 1.0 + dot3(n1, n2);
            let mut w = if c > 1e-9 {
                scale3(add3(n1, n2), 1.0 / c)
            } else {
                scale3(n2, 4.0)
            };
            let len = norm3(w);
            if len > 4.0 {
                w = scale3(w, 4.0 / len);
            }
            let q = to_domain(su, sv, scale3(w, depth));
            [p[0] + q[0], p[1] + q[1]]
        })
        .collect();

    let inside = o.iter().enumerate().all(|(k, &p)| {
        if side[k] || side[(k + n - 1) % n] {
            p[0] >= 0.0 && p[0] <= 1.0 && p[1] >= 0.0 && p[1] <= 1.0
        } else {
            p[0] > 0.0 && p[0] < 1.0 && p[1] > 0.0 && p[1] < 1.0
        }
    });
    let crosses = || -> bool {
        let side_fn = |p: Point2, q: Point2, r: Point2| {
            (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
        };
        for i in 0..n {
            for j in (i + 2)..n {
                if i == 0 && j == n - 1 {
                    continue;
                }
                let (a, b2, c, d) = (o[i], o[(i + 1) % n], o[j], o[(j + 1) % n]);
                if side_fn(a, b2, c) * side_fn(a, b2, d) < 0.0
                    && side_fn(c, d, a) * side_fn(c, d, b2) < 0.0
                {
                    return true;
                }
            }
        }
        false
    };
    let sign_f = |v: f64| {
        if v > 0.0 {
            1
        } else if v < 0.0 {
            -1
        } else {
            0
        }
    };
    if !inside || sign_f(area2(&o)) != sign_f(area2(&b)) || crosses() {
        return Err(failed_precondition(
            "the trim ring stays inside the patch and does not fold over",
            format!(
                "{{\"trimRing\":{},\"insidePatch\":{inside}}}",
                fmt_json_f64(depth)
            ),
            Some("lower trimRing, keep trims clear of the patch sides, or round tight concave corners"),
        ));
    }

    let crossings = |p: Point2, q: Point2| -> Vec<f64> {
        let mut us = Vec::new();
        for (axis, list) in [(0usize, &patch.s), (1usize, &patch.t)] {
            let a = p[axis];
            let c = q[axis];
            let lo = a.min(c);
            let hi = a.max(c);
            for &x in list {
                if x > lo && x < hi {
                    us.push((x - a) / (c - a));
                }
            }
        }
        us.sort_by(|x, y| x.total_cmp(y));
        us
    };
    let lerp = |p: Point2, q: Point2, u: f64| [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u];

    for k in 0..n {
        if side[k] {
            continue;
        }
        let k1 = (k + 1) % n;
        let (b0, b1, o0, o1) = (b[k], b[k1], o[k], o[k1]);
        let mut us = vec![0.0_f64];
        us.extend(crossings(o0, o1));
        us.push(1.0);
        let last = us.len() - 2;
        let start = side[(k + n - 1) % n];
        let end = side[k1];
        let mut push_piece = |mut lp: Vec<Point2>, trim: bool| {
            if area2(&lp) < 0.0 {
                lp.reverse();
            }
            out.push(Piece {
                loop_pts: lp,
                imprint: -1,
                trim,
                band: true,
            });
        };
        for i in 0..=last {
            let (ua, ub) = (us[i], us[i + 1]);
            let ba = lerp(b0, b1, ua);
            let oa = lerp(o0, o1, ua);
            let ob = lerp(o0, o1, ub);
            let bb = lerp(b0, b1, ub);
            if i == 0 && start && !(end && last == 0) {
                push_piece(vec![ba, oa, ob], false);
                push_piece(vec![ba, ob, bb], true);
            } else if i == last && end && !(start && last == 0) {
                push_piece(vec![ba, oa, bb], true);
                push_piece(vec![oa, ob, bb], false);
            } else {
                push_piece(vec![ba, oa, ob, bb], true);
            }
        }
    }
    Ok(o)
}

fn clip_to_domain(trim: &Region2) -> Result<Region2, BevelError> {
    let Some(b) = region_bounds(trim) else {
        return Ok(trim.clone());
    };
    if b[0] > 0.0 && b[1] > 0.0 && b[2] < 1.0 && b[3] < 1.0 {
        return Ok(trim.clone());
    }
    let unit = [Shape2::new(vec![
        [0.0, 0.0],
        [1.0, 0.0],
        [1.0, 1.0],
        [0.0, 1.0],
    ])];
    let cut = region_binary(RegionOp::Intersection, trim, &unit)?;
    let snap = |x: f64| {
        if x.abs() <= 1e-9 {
            0.0
        } else if (x - 1.0).abs() <= 1e-9 {
            1.0
        } else {
            x
        }
    };
    let snap_ring =
        |r: &[Point2]| -> Vec<Point2> { r.iter().map(|p| [snap(p[0]), snap(p[1])]).collect() };
    Ok(cut
        .iter()
        .map(|shape| Shape2 {
            outer: snap_ring(&shape.outer),
            holes: shape.holes.iter().map(|h| snap_ring(h)).collect(),
        })
        .collect())
}

fn patch_trims(patch: &Patch, index: usize, chord: f64) -> Result<Vec<Region2>, BevelError> {
    let mut view_cache = BTreeMap::new();
    let mut trims = Vec::with_capacity(patch.spec.trims.len());
    for trim in &patch.spec.trims {
        let r = domain_region(patch, trim, chord, &mut view_cache)
            .map_err(|e| with_detail_kv(e, &format!("\"patch\":{index}")))?;
        trims.push(r);
    }
    Ok(trims)
}

fn seam_quad<F>(shape: &Shape2, is_seam: F) -> bool
where
    F: Fn(Point2) -> bool,
{
    let ring = &shape.outer;
    if !shape.holes.is_empty() || ring.len() != 4 || !ring.iter().copied().any(is_seam) {
        return false;
    }
    let mut sign = 0i32;
    for k in 0..4 {
        let a = ring[k];
        let b = ring[(k + 1) % 4];
        let c = ring[(k + 2) % 4];
        let cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
        let t = if cross > 0.0 {
            1
        } else if cross < 0.0 {
            -1
        } else {
            0
        };
        if t == 0 || (sign != 0 && t != sign) {
            return false;
        }
        sign = t;
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn cut_patch(
    patch: &Patch,
    index: usize,
    conformed: &[Region2],
    given: &[Region2],
    seams: &SeamTable,
    chord: f64,
    ring: f64,
    snap: f64,
) -> Result<Cut, BevelError> {
    let fail = |e: BevelError| with_detail_kv(e, &format!("\"patch\":{index}"));
    let mut view_cache = BTreeMap::new();
    let mut trims = conformed.to_vec();

    // Union of given trims records the exact removed outline for downstream quality checks.
    let mut removed: Region2 = given.first().cloned().unwrap_or_default();
    for trim in given.iter().skip(1) {
        removed = region_binary(RegionOp::Union, &removed, trim).map_err(fail)?;
    }
    let mut trim_loops = Vec::new();
    for shape in &removed {
        trim_loops.push(shape.outer.clone());
        for hole in &shape.holes {
            trim_loops.push(hole.clone());
        }
    }

    let lu = arc_length(patch, ParamAxis::S);
    let lv = arc_length(patch, ParamAxis::T);
    let mut ring_pieces = Vec::new();
    let mut ringed = BTreeSet::new();
    for (k, trim) in trims.iter_mut().enumerate() {
        let depth = if seams.hosts_trim_seam(index, k) {
            0.0
        } else {
            patch.spec.trims.get(k).and_then(|t| t.ring).unwrap_or(ring)
        };
        if !(depth.is_finite() && depth >= 0.0) {
            return Err(fail(invalid_arg(
                "a trim ring is a finite number >= 0",
                format!("{{\"trim\":{k},\"ring\":{}}}", fmt_json_f64(depth)),
            )));
        }
        if depth > 0.0 {
            ringed.insert(k);
            let clipped = clip_to_domain(trim).map_err(fail)?;
            let mut grown = Vec::with_capacity(clipped.len());
            for shape in &clipped {
                let outer = ring_loop(
                    &shape.outer,
                    true,
                    depth,
                    lu,
                    lv,
                    patch,
                    snap,
                    &mut ring_pieces,
                )
                .map_err(fail)?;
                let mut holes = Vec::with_capacity(shape.holes.len());
                for h in &shape.holes {
                    holes.push(
                        ring_loop(h, false, depth, lu, lv, patch, snap, &mut ring_pieces)
                            .map_err(fail)?,
                    );
                }
                grown.push(Shape2 { outer, holes });
            }
            *trim = grown;
        }
    }

    let mut imprints = Vec::with_capacity(patch.spec.imprints.len());
    for imprint in &patch.spec.imprints {
        let r = domain_region(patch, &imprint.region, chord, &mut view_cache).map_err(fail)?;
        imprints.push((r, imprint.clone()));
    }

    let boxes_of = |list: &[Region2]| -> Vec<[f64; 4]> {
        list.iter()
            .map(|r| {
                region_bounds(r).unwrap_or([
                    f64::INFINITY,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::NEG_INFINITY,
                ])
            })
            .collect()
    };
    let trim_boxes = boxes_of(&trims);
    let imprint_regions: Vec<Region2> = imprints.iter().map(|(r, _)| r.clone()).collect();
    let imprint_boxes = boxes_of(&imprint_regions);
    let overlaps = |b: [f64; 4], s0: f64, s1: f64, t0: f64, t1: f64| {
        b[0] <= s1 && b[2] >= s0 && b[1] <= t1 && b[3] >= t0
    };

    let mut pieces = ring_pieces;
    for i in 0..patch.s.len().saturating_sub(1) {
        for j in 0..patch.t.len().saturating_sub(1) {
            let s0 = patch.s[i];
            let s1 = patch.s[i + 1];
            let t0 = patch.t[j];
            let t1 = patch.t[j + 1];
            let cell = vec![[s0, t0], [s1, t0], [s1, t1], [s0, t1]];
            let near: Vec<usize> = (0..trims.len())
                .filter(|&k| overlaps(trim_boxes[k], s0, s1, t0, t1))
                .collect();
            let near_imprints: Vec<usize> = (0..imprints.len())
                .filter(|&k| overlaps(imprint_boxes[k], s0, s1, t0, t1))
                .collect();
            let mut shapes: Region2 = vec![Shape2::new(cell)];
            if !near.is_empty() {
                let flat_trims: Vec<Shape2> = near
                    .iter()
                    .flat_map(|&k| trims[k].iter().cloned())
                    .collect();
                shapes = region_binary(RegionOp::Difference, &shapes, &flat_trims).map_err(fail)?;
            }
            let mut labelled: Vec<(Region2, isize)> = Vec::new();
            let mut rest = shapes.clone();
            for &k in &near_imprints {
                if rest.is_empty() {
                    break;
                }
                let inside =
                    region_binary(RegionOp::Intersection, &rest, &imprints[k].0).map_err(fail)?;
                let outside =
                    region_binary(RegionOp::Difference, &rest, &imprints[k].0).map_err(fail)?;
                labelled.push((inside, k as isize));
                rest = outside;
            }
            labelled.push((rest, -1));

            let intact = shapes.len() == 1
                && shapes[0].holes.is_empty()
                && shapes[0].outer.len() == 4
                && !shapes[0]
                    .outer
                    .iter()
                    .any(|&p| seams.on_trim_seam(index, p));
            let non_empty_groups = labelled.iter().filter(|(g, _)| !g.is_empty()).count();
            let along =
                (near.iter().any(|k| !ringed.contains(k)) && !intact) || non_empty_groups > 1;

            for (group_shapes, imprint_idx) in labelled {
                for shape in group_shapes {
                    let plain = (near.is_empty()
                        || seam_quad(&shape, |p| seams.on_trim_seam(index, p)))
                        && imprint_idx < 0
                        && shape.holes.is_empty()
                        && shape.outer.len() == 4;
                    if plain {
                        pieces.push(Piece {
                            loop_pts: shape.outer,
                            imprint: -1,
                            trim: along,
                            band: false,
                        });
                        continue;
                    }
                    let mut points = shape.outer.clone();
                    let outer_ids: Vec<usize> = (0..shape.outer.len()).collect();
                    let mut hole_ids = Vec::with_capacity(shape.holes.len());
                    for h in &shape.holes {
                        let start = points.len();
                        points.extend_from_slice(h);
                        hole_ids.push((start..(start + h.len())).collect());
                    }
                    let tris = triangulate_polygon(&points, &outer_ids, &hole_ids, [lu, lv])
                        .map_err(fail)?;
                    for tri in tris {
                        pieces.push(Piece {
                            loop_pts: vec![points[tri[0]], points[tri[1]], points[tri[2]]],
                            imprint: imprint_idx,
                            trim: along,
                            band: false,
                        });
                    }
                }
            }
        }
    }

    Ok(Cut {
        pieces,
        trim_loops,
        imprints,
        lu,
        lv,
    })
}

// ---- mesh emission --------------------------------------------------------------------------

fn split_sides(loop_pts: &[Point2], splits: &SideSplits) -> Vec<Vec<Point2>> {
    let mut out = Vec::with_capacity(loop_pts.len());
    let mut inserted = false;
    for k in 0..loop_pts.len() {
        let p = loop_pts[k];
        let q = loop_pts[(k + 1) % loop_pts.len()];
        out.push(p);
        let b = sides_of(q);
        let a_sides = sides_of(p);
        let shared = a_sides
            .iter()
            .find_map(|ax| b.iter().find(|bx| bx.side == ax.side).map(|bx| (*ax, *bx)));
        let Some((ax, bx)) = shared else {
            continue;
        };
        let lo = ax.x.min(bx.x);
        let hi = ax.x.max(bx.x);
        let mut inner: Vec<f64> = splits
            .get(ax.side)
            .iter()
            .copied()
            .filter(|&x| x > lo + 1e-12 && x < hi - 1e-12)
            .collect();
        if inner.is_empty() {
            continue;
        }
        if ax.x < bx.x {
            inner.sort_by(|x, y| x.total_cmp(y));
        } else {
            inner.sort_by(|x, y| y.total_cmp(x));
        }
        for x in inner {
            out.push(unit_side_point(ax.side, x));
        }
        inserted = true;
    }
    if !inserted {
        return vec![loop_pts.to_vec()];
    }
    let n = loop_pts.len() as f64;
    let cx = loop_pts.iter().map(|p| p[0]).sum::<f64>() / n;
    let cy = loop_pts.iter().map(|p| p[1]).sum::<f64>() / n;
    let c = [cx, cy];
    (0..out.len())
        .map(|k| vec![c, out[k], out[(k + 1) % out.len()]])
        .collect()
}

fn flatten(mesh: &EditMesh, ids: &[i32], flatness: f64) -> Vec<Vec<usize>> {
    let all: Vec<usize> = (0..ids.len()).collect();
    if ids.len() != 4 {
        return vec![all];
    }
    let pts = [
        mesh.position(ids[0]),
        mesh.position(ids[1]),
        mesh.position(ids[2]),
        mesh.position(ids[3]),
    ];
    let normal = unit3(cross3(sub3(pts[2], pts[0]), sub3(pts[3], pts[1])));
    let origin = pts[0];
    let deviation = pts
        .iter()
        .map(|&p| dot3(sub3(p, origin), normal).abs())
        .fold(0.0_f64, f64::max);
    if !(deviation > flatness) {
        return vec![all];
    }
    let ac = norm3(sub3(pts[2], pts[0]));
    let bd = norm3(sub3(pts[3], pts[1]));
    if bd < ac {
        vec![vec![0, 1, 3], vec![1, 2, 3]]
    } else {
        vec![vec![0, 1, 2], vec![0, 2, 3]]
    }
}

fn simple_loops(ids: &[i32], uvs: &[Point2]) -> Vec<(Vec<i32>, Vec<Point2>)> {
    let mut out = Vec::new();
    let mut stack_ids: Vec<i32> = Vec::new();
    let mut stack_uvs: Vec<Point2> = Vec::new();
    let mut seen: BTreeMap<i32, usize> = BTreeMap::new();
    for i in 0..ids.len() {
        let id = ids[i];
        if let Some(&pos) = seen.get(&id) {
            let loop_ids: Vec<i32> = stack_ids.drain(pos..).collect();
            let loop_uvs: Vec<Point2> = stack_uvs.drain(pos..).collect();
            for &v in &loop_ids {
                seen.remove(&v);
            }
            if loop_ids.len() >= 3 {
                out.push((loop_ids, loop_uvs));
            }
        }
        seen.insert(id, stack_ids.len());
        stack_ids.push(id);
        stack_uvs.push(uvs[i]);
    }
    if stack_ids.len() >= 3 {
        out.push((stack_ids, stack_uvs));
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn emit_patch(
    mesh: &mut EditMesh,
    patches: &[Patch],
    index: usize,
    patch_id: u32,
    cut: &Cut,
    splits: &SideSplits,
    seams: &mut SeamTable,
    welder: &mut Welder3,
    attribution: Attribution,
    flatness: f64,
    counts: &mut BTreeMap<String, usize>,
) -> Result<(usize, usize), BevelError> {
    let patch = &patches[index];
    let spec = &patch.spec;
    let role = spec.name.as_deref().unwrap_or("surface");
    let patch_tag = match spec.name.as_deref() {
        Some(name) => mesh.tag_index(name, true),
        None => -1,
    };

    struct SubPiece<'a> {
        ring: &'a [Point2],
        loop_pts: Vec<Point2>,
        imprint: isize,
        trim: bool,
        band: bool,
    }

    let mut sub_pieces = Vec::new();
    for piece in &cut.pieces {
        for lp in split_sides(&piece.loop_pts, splits) {
            sub_pieces.push(SubPiece {
                ring: &piece.loop_pts,
                loop_pts: lp,
                imprint: piece.imprint,
                trim: piece.trim,
                band: piece.band,
            });
        }
    }

    let mut st_ids: BTreeMap<(u64, u64), i32> = BTreeMap::new();
    let mut resolve_vertex = |mesh: &mut EditMesh, p: Point2| -> Result<i32, BevelError> {
        let key = (f64_bits(p[0]), f64_bits(p[1]));
        if let Some(&id) = st_ids.get(&key) {
            return Ok(id);
        }
        let id = seams.vertex(mesh, patches, index, p, welder)?;
        st_ids.insert(key, id);
        Ok(id)
    };

    struct EmitGroup {
        loops: Vec<Vec<i32>>,
        uvs: Vec<Vec<Point2>>,
        trim: Vec<bool>,
        band: Vec<bool>,
    }

    let mut by_group: BTreeMap<isize, EmitGroup> = BTreeMap::new();
    let mut split_count = 0usize;
    let mut pinched = 0usize;

    for piece in &sub_pieces {
        let mut ring_set = BTreeSet::new();
        for &p in piece.ring {
            ring_set.insert(resolve_vertex(mesh, p)?);
        }
        if ring_set.len() < 3 {
            continue;
        }
        let mut ids: Vec<i32> = Vec::with_capacity(piece.loop_pts.len());
        let mut uvs: Vec<Point2> = Vec::with_capacity(piece.loop_pts.len());
        for &p in &piece.loop_pts {
            let id = resolve_vertex(mesh, p)?;
            if ids.last().copied() == Some(id) {
                continue;
            }
            ids.push(id);
            uvs.push(p);
        }
        while ids.len() > 1 && ids[0] == *ids.last().unwrap() {
            ids.pop();
            uvs.pop();
        }
        let unique_ids: BTreeSet<i32> = ids.iter().copied().collect();
        let unique_pts: BTreeSet<(u64, u64)> = piece
            .loop_pts
            .iter()
            .map(|p| (f64_bits(p[0]), f64_bits(p[1])))
            .collect();
        if unique_ids.len() < unique_pts.len() {
            pinched += 1;
        }

        let group = by_group.entry(piece.imprint).or_insert_with(|| EmitGroup {
            loops: Vec::new(),
            uvs: Vec::new(),
            trim: Vec::new(),
            band: Vec::new(),
        });

        for (mut part_ids, mut part_uvs) in simple_loops(&ids, &uvs) {
            if spec.flip {
                part_ids.reverse();
                part_uvs.reverse();
            }
            let flat_lim = if piece.band { f64::INFINITY } else { flatness };
            for (k, corner_loop) in flatten(mesh, &part_ids, flat_lim).into_iter().enumerate() {
                if k > 0 {
                    split_count += 1;
                }
                group
                    .loops
                    .push(corner_loop.iter().map(|&c| part_ids[c]).collect());
                group.trim.push(piece.trim);
                group.band.push(piece.band);
                group
                    .uvs
                    .push(corner_loop.iter().map(|&c| part_uvs[c]).collect());
            }
        }
    }

    for (k, group) in by_group {
        let imprint = if k < 0 {
            None
        } else {
            cut.imprints.get(k as usize).map(|(_, sp)| sp)
        };
        let group_attr = match imprint.and_then(|im| im.material.as_deref()) {
            Some(mat_name) => Attribution {
                material: mesh.name_index_material(mat_name),
                ..attribution
            },
            None => attribution,
        };
        let group_role = match imprint {
            Some(im) => im.role.as_deref().unwrap_or("imprint"),
            None => role,
        };
        let faces =
            add_attributed_faces(mesh, &group.loops, group_attr, group_role).map_err(|e| {
                let mut err =
                    with_detail_kv(BevelError::from_kernel(e), &format!("\"patch\":{index}"));
                err.hint = Some(
                    "adjacent patches must agree in orientation: set flip on one of them"
                        .to_string(),
                );
                err
            })?;
        *counts.entry(group_role.to_string()).or_insert(0) += faces.len();

        let imprint_tag = match imprint.and_then(|im| im.tag.as_deref()) {
            Some(tag_name) => mesh.tag_index(tag_name, true),
            None => -1,
        };
        let trim_tag = if group.trim.iter().any(|&v| v) {
            mesh.tag_index("trim", true)
        } else {
            -1
        };
        let support_tag = if group.band.iter().any(|&v| v) {
            mesh.tag_index("support", true)
        } else {
            -1
        };
        let is_blend = spec.transition.map(|t| t.kind) == Some(TransitionKind::Blend);

        for (n, &f) in faces.iter().enumerate() {
            if patch_tag >= 0 {
                mesh.add_tag(f, patch_tag);
            }
            if group.trim[n] {
                mesh.add_tag(f, trim_tag);
                mesh.f_flags[f as usize] |= FACE_SURFACE_TRIM;
            }
            if group.band[n] {
                mesh.add_tag(f, support_tag);
            }
            if is_blend {
                mesh.f_flags[f as usize] |= FACE_EDGE_ROUND;
            }
            if imprint_tag >= 0 {
                mesh.add_tag(f, imprint_tag);
            }
            let face_uvs = &group.uvs[n];
            let halves = mesh.face_halves(f);
            for (c, h) in halves.into_iter().enumerate() {
                let st = face_uvs[c];
                mesh.set_corner(
                    CornerChannelKind::Uv0,
                    h,
                    &[(st[0] * cut.lu) as f32, (st[1] * cut.lv) as f32],
                );
                mesh.set_corner(
                    CornerChannelKind::Domain,
                    h,
                    &[patch_id as f32, st[0] as f32, st[1] as f32],
                );
            }
        }
    }

    Ok((split_count, pinched))
}

// ---- append_surface -------------------------------------------------------------------------

/// Tessellate NURBS patches into `mesh` with adaptive/even isoparm grids, 2D region trims
/// and imprints, edge-first seam welding, `FACE_SURFACE_TRIM` / `FACE_EDGE_ROUND` flags,
/// metric `uv0` / normalized `uv1` channels, and optional sliver removal.
pub fn append_surface(
    mesh: &mut EditMesh,
    options: &SurfaceOptions,
) -> Result<AppendSurfaceResult, BevelError> {
    if options.patches.is_empty() {
        return Err(invalid_arg(
            "patches has at least one patch",
            "{}".to_string(),
        ));
    }
    let tolerance = options.tolerance;
    let chord = options.chord.unwrap_or(0.001);
    let angle = options.angle.unwrap_or(12.0);
    let max_segments = options.max_segments.unwrap_or(256);
    let weld = options.weld.unwrap_or_else(|| tolerance.max(1e-9));
    let snap = options.snap.unwrap_or(chord / 4.0);
    let sew = options.sew;
    let ring = options.trim_ring.unwrap_or(0.0);

    if !(ring.is_finite() && ring >= 0.0) {
        return Err(invalid_arg(
            "trimRing is a finite number >= 0",
            format!("{{\"trimRing\":{}}}", fmt_json_f64(ring)),
        ));
    }
    for (name, value) in [
        ("chord", chord),
        ("angle", angle),
        ("weld", weld),
        ("snap", snap),
        ("sew", sew.unwrap_or(1.0)),
    ] {
        if !(value.is_finite() && value > 0.0) {
            return Err(invalid_arg(
                format!("{name} is a finite number > 0"),
                format!("{{\"{name}\":{}}}", fmt_json_f64(value)),
            ));
        }
    }
    if max_segments < 1 {
        return Err(invalid_arg(
            "maxSegments is an integer >= 1",
            format!("{{\"maxSegments\":{max_segments}}}"),
        ));
    }

    let criteria = Criteria {
        chord,
        angle: angle * DEG,
        max_segments,
    };
    let mut diagnostics = Vec::new();
    let mut patches = Vec::with_capacity(options.patches.len());

    for (index, spec) in options.patches.iter().enumerate() {
        check_surface(&spec.surface)
            .map_err(|e| with_detail_kv(e, &format!("\"patch\":{index}")))?;
        let ((u0, u1), (v0, v1)) = surface_domain(&spec.surface);
        let u = [u0, u1];
        let v = [v0, v1];
        let mut patch = Patch {
            spec: spec.clone(),
            surface: spec.surface.clone(),
            u,
            v,
            s: initial_list(&spec.surface.knots_u, u),
            t: initial_list(&spec.surface.knots_v, v),
        };
        for _round in 0..3 {
            let a = refine_direction(&mut patch, ParamAxis::S, &criteria);
            let b = refine_direction(&mut patch, ParamAxis::T, &criteria);
            if !a && !b {
                break;
            }
        }
        for _round in 0..4 {
            if !refine_cells(&mut patch, &criteria) {
                break;
            }
        }
        patches.push(patch);
    }

    let mut given: Vec<Vec<Region2>> = Vec::with_capacity(patches.len());
    for (index, patch) in patches.iter().enumerate() {
        given.push(patch_trims(patch, index, criteria.chord)?);
    }

    let reach = weld.max(snap);
    let mut seams = SeamTable::find(&patches, reach, &options.declared, &given);

    if options.spacing == SurfaceSpacing::Even {
        let finest = |p: &Patch| {
            let ds = arc_length(p, ParamAxis::S) / ((p.s.len() - 1) as f64);
            let dt = arc_length(p, ParamAxis::T) / ((p.t.len() - 1) as f64);
            ds.min(dt)
        };
        let has_ordinary = patches.iter().any(|p| p.spec.transition.is_none());
        let cell = patches
            .iter()
            .filter(|p| !has_ordinary || p.spec.transition.is_none())
            .map(finest)
            .fold(f64::INFINITY, f64::min);
        for patch in &mut patches {
            let ls = arc_length(patch, ParamAxis::S);
            let lt = arc_length(patch, ParamAxis::T);
            let is_band = patch.spec.transition.is_some();
            if !is_band || ls >= lt {
                patch.s = even_list(patch, ParamAxis::S, cell, max_segments);
            }
            if !is_band || lt > ls {
                patch.t = even_list(patch, ParamAxis::T, cell, max_segments);
            }
            refine_direction(patch, ParamAxis::S, &criteria);
            refine_direction(patch, ParamAxis::T, &criteria);
            for _round in 0..4 {
                if !refine_cells(patch, &criteria) {
                    break;
                }
            }
        }
        seams.adopt(&mut patches);
    }

    for (index, patch) in patches.iter_mut().enumerate() {
        add_support(patch, index)?;
        if patch.s.len() - 1 >= max_segments || patch.t.len() - 1 >= max_segments {
            diagnostics.push(SurfaceDiagnostic {
                severity: Severity::Warn,
                message: "a patch reached maxSegments before meeting the tolerances".to_string(),
                detail_json: format!(
                    "{{\"patch\":{index},\"s\":{},\"t\":{}}}",
                    patch.s.len() - 1,
                    patch.t.len() - 1
                ),
            });
        }
    }

    seams.find_trims(&patches, &given, criteria.chord, weld.max(2.0 * tolerance));
    for round in 0..4 {
        let changed = seams.demand_trims(&mut patches, &given, round == 0);
        if round == 0 {
            for patch in &mut patches {
                if patch.spec.transition.is_some() {
                    refine_direction(patch, ParamAxis::S, &criteria);
                    refine_direction(patch, ParamAxis::T, &criteria);
                }
            }
        }
        seams.refine(&mut patches);
        if !changed && round > 0 {
            break;
        }
    }
    seams.sample(&patches);

    let mut splits: Vec<SideSplits> = vec![SideSplits::default(); patches.len()];
    let conformed = seams.sample_trims(&patches, &given, &mut splits, criteria.chord);

    let mut cuts = Vec::with_capacity(patches.len());
    let mut trim_loops = Vec::with_capacity(patches.len());
    for (index, patch) in patches.iter().enumerate() {
        let cut = cut_patch(
            patch,
            index,
            &conformed[index],
            &given[index],
            &seams,
            criteria.chord,
            ring,
            snap,
        )?;
        trim_loops.push(cut.trim_loops.clone());
        cuts.push(cut);
    }

    let cut_loops: Vec<Vec<Vec<Point2>>> = cuts
        .iter()
        .map(|c| c.pieces.iter().map(|p| p.loop_pts.clone()).collect())
        .collect();
    let off = seams.crossings(&patches, &cut_loops, &mut splits, reach, criteria.chord);
    if off > 0 {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Warn,
            message: format!(
                "{off} trim or imprint crossing(s) lie within the chord of another patch's boundary but off it: that seam may crack"
            ),
            detail_json: format!("{{\"points\":{off}}}"),
        });
    }

    let names: Vec<String> = patches
        .iter()
        .enumerate()
        .map(|(k, p)| {
            options
                .names
                .as_ref()
                .and_then(|ns| ns.get(k))
                .cloned()
                .or_else(|| p.spec.name.clone())
                .unwrap_or_else(|| "surface".to_string())
        })
        .collect();

    let tolerant = seams.check(&patches, &names, tolerance, sew)?;
    seams.link(&patches, tolerance, sew);

    for c in seams.tolerant_chains(&names) {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Warn,
            message: format!(
                "blend {} closes from side parameter {:.4} to its end {}: {} tolerant vertices, moved up to {:.2e} m (narrower than snap)",
                c.band, c.from, c.end, c.vertices, c.move_dist
            ),
            detail_json: format!(
                "{{\"band\":{},\"from\":{},\"end\":{},\"vertices\":{},\"move\":{}}}",
                fmt_json_str(&c.band),
                fmt_json_f64(c.from),
                fmt_json_f64(c.end),
                c.vertices,
                fmt_json_f64(c.move_dist),
            ),
        });
    }
    for v in seams.tolerant_vertices(&names) {
        let mut s_json = String::from("[");
        for (i, s) in v.seams.iter().enumerate() {
            if i > 0 {
                s_json.push(',');
            }
            s_json.push_str(&fmt_json_str(s));
        }
        s_json.push(']');
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Warn,
            message: format!(
                "seams {} converge at a tolerant vertex: ends merged {:.2e} m apart",
                v.seams.join(", "),
                v.move_dist
            ),
            detail_json: format!(
                "{{\"seams\":{s_json},\"move\":{},\"at\":{}}}",
                fmt_json_f64(v.move_dist),
                fmt_json_slice(&v.at),
            ),
        });
    }
    for t in &tolerant {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Warn,
            message: format!(
                "seam {} is tolerant: gap {:.2e} m above the model tolerance {} m (sewn up to {:.2e} m)",
                t.seam, t.gap, tolerance, t.limit
            ),
            detail_json: format!(
                "{{\"seam\":{},\"gap\":{},\"at\":{},\"limit\":{}}}",
                fmt_json_str(&t.seam),
                fmt_json_f64(t.gap),
                fmt_json_slice(&t.at),
                fmt_json_f64(t.limit),
            ),
        });
    }

    let before: BTreeSet<i32> = mesh.faces().into_iter().collect();
    let mut welder = Welder3::new(weld.max(snap), weld.min(tolerance));
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let flatness = match options.non_planar {
        NonPlanarMode::Keep => f64::INFINITY,
        NonPlanarMode::Split => tolerance * 5.0,
    };
    let base_patch = mesh.domain_patch_count();
    let mut split_quads = 0usize;
    let mut pinched = 0usize;
    for index in 0..patches.len() {
        let (sp, pi) = emit_patch(
            mesh,
            &patches,
            index,
            base_patch + index as u32,
            &cuts[index],
            &splits[index],
            &mut seams,
            &mut welder,
            options.attribution,
            flatness,
            &mut counts,
        )?;
        split_quads += sp;
        pinched += pi;
    }

    mesh.patch_count = base_patch + patches.len() as u32;
    let report = seams.report(&patches, &names, &welder);
    if !report.is_empty() {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Info,
            message: format!(
                "{} seam(s), each sampled once by its owner: measured gap and largest weld move per seam",
                report.len()
            ),
            detail_json: format!("{{\"seamCount\":{}}}", report.len()),
        });
    }
    if pinched > 0 {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Warn,
            message: format!(
                "{pinched} cell(s) lost a corner to vertex snapping (snap {snap} m): a quad became a triangle; lower snap or widen the patch"
            ),
            detail_json: format!("{{\"cells\":{pinched},\"snap\":{}}}", fmt_json_f64(snap)),
        });
    }
    if split_quads > 0 {
        diagnostics.push(SurfaceDiagnostic {
            severity: Severity::Info,
            message: format!(
                "{split_quads} non-planar quad(s) were split into triangles along their shorter diagonal"
            ),
            detail_json: format!("{{\"quads\":{split_quads}}}"),
        });
    }

    tag_support(mesh, &patches, &before);
    let band_names: Vec<String> = patches
        .iter()
        .filter_map(|p| {
            if p.spec.transition.is_some() {
                p.spec.name.clone()
            } else {
                None
            }
        })
        .collect();
    if !band_names.is_empty() {
        let sup_tag = mesh.tag_index("support", true);
        let named_tags: Vec<i32> = band_names
            .iter()
            .map(|name| mesh.tag_index(name, true))
            .collect();
        for f in mesh.faces() {
            if !before.contains(&f) && named_tags.iter().any(|&t| mesh.has_tag(f, t)) {
                mesh.add_tag(f, sup_tag);
            }
        }
    }

    if options.remove_slivers {
        let width = snap / 4.0;
        let created: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|f| !before.contains(f))
            .collect();
        if !created.is_empty() {
            let slivers = cleanup_slivers_report(mesh, &created, width, tolerance)
                .map_err(BevelError::from_kernel)?;
            if slivers.changed + slivers.kept_count > 0 {
                let severity = if slivers.kept_count > 0 {
                    Severity::Warn
                } else {
                    Severity::Info
                };
                let suffix = if slivers.kept_count > 0 {
                    format!("; {} stay", slivers.kept_count)
                } else {
                    String::new()
                };
                let mut kept_json = String::from("[");
                for (i, pt) in slivers.kept_at.iter().take(32).enumerate() {
                    if i > 0 {
                        kept_json.push(',');
                    }
                    kept_json.push_str(&fmt_json_slice(pt));
                }
                kept_json.push(']');
                diagnostics.push(SurfaceDiagnostic {
                    severity,
                    message: format!(
                        "surface removed {} sliver face(s) narrower than {width} m{suffix}",
                        slivers.changed
                    ),
                    detail_json: format!(
                        "{{\"width\":{},\"removed\":{},\"kept\":{kept_json}}}",
                        fmt_json_f64(width),
                        slivers.changed
                    ),
                });
            }
        }
    }

    Ok(AppendSurfaceResult {
        counts,
        diagnostics,
        trim_loops,
        seams: report,
    })
}

// ---- split_along ----------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct CutSample {
    lambda: f64,
    uv: Point2,
    point: P3,
    distance: f64,
    offsets: [Point2; 2],
}

fn walk_across(patch: &Patch, start: Point2, tangent: P3, side: f64, distance: f64) -> Point2 {
    let (_, su0, sv0) = partials(patch, start[0], start[1]);
    let mut d = scale3(unit3(cross3(cross3(su0, sv0), tangent)), side);
    const STEPS: usize = 8;
    let h = distance / (STEPS as f64);
    let mut uv = start;
    let direction = |p: Point2, prev: P3| -> (Point2, P3) {
        let (_, su, sv) = partials(patch, p[0], p[1]);
        let n = unit3(cross3(su, sv));
        let pn = dot3(prev, n);
        let along = unit3(sub3(prev, scale3(n, pn)));
        let q = to_domain(su, sv, along);
        let l = norm3(add3(scale3(su, q[0]), scale3(sv, q[1])));
        let dir2 = if l > 0.0 {
            [q[0] / l, q[1] / l]
        } else {
            [0.0, 0.0]
        };
        (dir2, along)
    };
    for _ in 0..STEPS {
        let (q1, d1) = direction(uv, d);
        let mid = [uv[0] + q1[0] * h * 0.5, uv[1] + q1[1] * h * 0.5];
        let (q2, d2) = direction(mid, d1);
        uv = [uv[0] + q2[0] * h, uv[1] + q2[1] * h];
        d = d2;
    }
    uv
}

fn distinct_points(line: &[Point2]) -> Vec<Point2> {
    let mut out: Vec<Point2> = Vec::with_capacity(line.len());
    for &p in line {
        if let Some(&q) = out.last() {
            if (q[0] - p[0]).abs() <= 1e-12 && (q[1] - p[1]).abs() <= 1e-12 {
                if out.len() > 1 {
                    let last = out.len() - 1;
                    out[last] = p;
                }
                continue;
            }
        }
        out.push(p);
    }
    out
}

fn extend_to_box(line: &[Point2]) -> Vec<Point2> {
    let lo = -SPLIT_MARGIN;
    let hi = 1.0 + SPLIT_MARGIN;
    let to_box = |p: Point2, q: Point2| -> Point2 {
        let dx = p[0] - q[0];
        let dy = p[1] - q[1];
        let mut alpha = f64::INFINITY;
        if dx > 0.0 {
            alpha = alpha.min((hi - p[0]) / dx);
        }
        if dx < 0.0 {
            alpha = alpha.min((lo - p[0]) / dx);
        }
        if dy > 0.0 {
            alpha = alpha.min((hi - p[1]) / dy);
        }
        if dy < 0.0 {
            alpha = alpha.min((lo - p[1]) / dy);
        }
        [p[0] + dx * alpha, p[1] + dy * alpha]
    };
    let mut out = Vec::with_capacity(line.len() + 2);
    out.push(to_box(line[0], line[1]));
    out.extend_from_slice(line);
    out.push(to_box(line[line.len() - 1], line[line.len() - 2]));
    out
}

fn inside_runs(line: &[Point2]) -> Vec<Vec<Point2>> {
    struct Clipped {
        t0: f64,
        t1: f64,
        a: Point2,
        b: Point2,
    }
    let clip = |p: Point2, q: Point2| -> Option<Clipped> {
        let mut t0 = 0.0_f64;
        let mut t1 = 1.0_f64;
        let mut at0: Option<(usize, f64)> = None;
        let mut at1: Option<(usize, f64)> = None;
        for axis in 0..2 {
            let d = q[axis] - p[axis];
            for (bound, sign) in [(0.0_f64, -1.0_f64), (1.0_f64, 1.0_f64)] {
                let room = sign * (bound - p[axis]);
                let rate = sign * d;
                if rate == 0.0 {
                    if room < 0.0 {
                        return None;
                    }
                    continue;
                }
                let t = room / rate;
                if rate < 0.0 {
                    if t > t0 {
                        t0 = t;
                        at0 = Some((axis, bound));
                    }
                } else if t < t1 {
                    t1 = t;
                    at1 = Some((axis, bound));
                }
            }
        }
        if t0 > t1 {
            return None;
        }
        let point = |t: f64, on: Option<(usize, f64)>| -> Point2 {
            if t == 0.0 {
                return p;
            }
            if t == 1.0 {
                return q;
            }
            let mut x = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
            if let Some((axis, bound)) = on {
                x[axis] = bound;
            }
            [x[0].clamp(0.0, 1.0), x[1].clamp(0.0, 1.0)]
        };
        Some(Clipped {
            t0,
            t1,
            a: point(t0, at0),
            b: point(t1, at1),
        })
    };

    let mut runs: Vec<Vec<Point2>> = Vec::new();
    let mut run: Option<Vec<Point2>> = None;
    for k in 0..line.len().saturating_sub(1) {
        let Some(c) = clip(line[k], line[k + 1]) else {
            if let Some(r) = run.take() {
                runs.push(r);
            }
            continue;
        };
        if run.is_none() || c.t0 > 0.0 {
            if let Some(r) = run.take() {
                runs.push(r);
            }
            run = Some(vec![c.a]);
        }
        if let Some(r) = run.as_mut() {
            r.push(c.b);
        }
        if c.t1 < 1.0 {
            if let Some(r) = run.take() {
                runs.push(r);
            }
        }
    }
    if let Some(r) = run.take() {
        runs.push(r);
    }
    runs.into_iter()
        .map(|r| distinct_points(&r))
        .filter(|r| r.len() > 1)
        .collect()
}

fn right_of(line: &[Point2]) -> Vec<Point2> {
    let position = |p: Point2| -> f64 {
        if p[1] == 0.0 {
            p[0]
        } else if p[0] == 1.0 {
            1.0 + p[1]
        } else if p[1] == 1.0 {
            3.0 - p[0]
        } else {
            4.0 - p[1]
        }
    };
    let corners: [(Point2, f64); 4] = [
        ([0.0, 0.0], 0.0),
        ([1.0, 0.0], 1.0),
        ([1.0, 1.0], 2.0),
        ([0.0, 1.0], 3.0),
    ];
    let e = position(*line.last().unwrap());
    let span = (e - position(line[0]) + 4.0) % 4.0;
    let mut walk: Vec<(Point2, f64)> = corners
        .iter()
        .map(|&(c, pos)| (c, (e - pos + 4.0) % 4.0))
        .filter(|&(_, away)| away > 0.0 && away < span)
        .collect();
    walk.sort_by(|x, y| x.1.total_cmp(&y.1));
    let mut raw = Vec::with_capacity(line.len() + walk.len());
    raw.extend_from_slice(line);
    for (c, _) in walk {
        raw.push(c);
    }
    let mut ring = distinct_points(&raw);
    if ring_area(&ring) < 0.0 {
        ring.reverse();
    }
    ring
}

fn self_crossing(line: &[Point2]) -> Option<Point2> {
    let n = line.len().saturating_sub(1);
    if n < 3 {
        return None;
    }
    let cells = 1usize.max((n as f64).sqrt().floor() as usize);
    let mut grid: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    let cell_of = |x: f64| -> usize {
        ((x * (cells as f64)).floor().clamp(0.0, (cells - 1) as f64)) as usize
    };
    for k in 0..n {
        let p = line[k];
        let q = line[k + 1];
        for i in cell_of(p[0].min(q[0]))..=cell_of(p[0].max(q[0])) {
            for j in cell_of(p[1].min(q[1]))..=cell_of(p[1].max(q[1])) {
                grid.entry(i * cells + j).or_default().push(k);
            }
        }
    }
    let sign_o = |a: Point2, b: Point2, c: Point2| -> i32 {
        let v = orient2d(a[0], a[1], b[0], b[1], c[0], c[1]);
        if v > 0.0 {
            1
        } else if v < 0.0 {
            -1
        } else {
            0
        }
    };
    for list in grid.values() {
        for x in 0..list.len() {
            for y in (x + 1)..list.len() {
                let i = list[x];
                let j = list[y];
                if i.abs_diff(j) < 2 {
                    continue;
                }
                let (a, b, c, d) = (line[i], line[i + 1], line[j], line[j + 1]);
                if sign_o(a, b, c) * sign_o(a, b, d) < 0 && sign_o(c, d, a) * sign_o(c, d, b) < 0 {
                    return Some(a);
                }
            }
        }
    }
    None
}

fn map_region<F>(region: &DomainRegion, map: F) -> DomainRegion
where
    F: Fn(Point2) -> Point2,
{
    match &region.kind {
        DomainRegionKind::View { .. } => region.clone(),
        DomainRegionKind::Uv(shapes) => DomainRegion {
            kind: DomainRegionKind::Uv(
                shapes
                    .iter()
                    .map(|shape| Shape2 {
                        outer: shape.outer.iter().copied().map(&map).collect(),
                        holes: shape
                            .holes
                            .iter()
                            .map(|h| h.iter().copied().map(&map).collect())
                            .collect(),
                    })
                    .collect(),
            ),
            ring: region.ring,
        },
    }
}

/// Split a patch along an isoparm or 3D surface curve into two named patches with a
/// constant shut-line `gap` (meters).
///
/// An isoparm cut splits the NURBS surface exactly and trims each half back by `gap / 2`,
/// remapping existing UV trims and imprints into each half's domain. A curve cut keeps the
/// original surface in both halves and trims each side plus its half of the gap.
pub fn split_along(
    patch: &SurfacePatch,
    cut: &SplitCut,
    options: &SplitAlongOptions,
) -> Result<SplitAlongResult, BevelError> {
    let gap = options.gap;
    let ring = options.ring;
    if !(gap.is_finite() && gap > 0.0) {
        return Err(invalid_arg(
            "gap is a finite number of meters > 0",
            format!("{{\"gap\":{}}}", fmt_json_f64(gap)),
        ));
    }
    if let Some(r) = ring {
        if !(r.is_finite() && r >= 0.0) {
            return Err(invalid_arg(
                "ring is a finite number of meters >= 0",
                format!("{{\"ring\":{}}}", fmt_json_f64(r)),
            ));
        }
    }
    if options.names[0].is_empty()
        || options.names[1].is_empty()
        || options.names[0] == options.names[1]
    {
        return Err(invalid_arg(
            "names are two distinct non-empty strings",
            format!(
                "{{\"names\":[{},{}]}}",
                fmt_json_str(&options.names[0]),
                fmt_json_str(&options.names[1]),
            ),
        ));
    }
    check_surface(&patch.surface)?;
    let ((u0, u1), (v0, v1)) = surface_domain(&patch.surface);
    let whole = Patch {
        spec: patch.clone(),
        surface: patch.surface.clone(),
        u: [u0, u1],
        v: [v0, v1],
        s: Vec::new(),
        t: Vec::new(),
    };
    let half = gap * 0.5;
    let cut_trim = |line: &[Point2]| DomainRegion {
        kind: DomainRegionKind::Uv(vec![Shape2::new(right_of(line))]),
        ring,
    };

    enum CutKind<'a> {
        Iso {
            dir: SurfaceDirection,
            tau: f64,
            t: f64,
        },
        Curve {
            curve: &'a crate::nurbs::types::NurbsCurve,
            c0: f64,
            c1: f64,
            locator: SurfaceLocator<'a>,
        },
    }

    let (kind, tolerance) = match cut {
        SplitCut::Iso { axis, t } => {
            let range = match axis {
                SurfaceDirection::U => [u0, u1],
                SurfaceDirection::V => [v0, v1],
            };
            if !(t.is_finite() && *t > range[0] && *t < range[1]) {
                return Err(invalid_arg(
                    "the cut parameter lies strictly inside the domain",
                    format!(
                        "{{\"iso\":{},\"t\":{},\"domain\":{}}}",
                        fmt_json_str(axis.as_str()),
                        fmt_json_f64(*t),
                        fmt_json_slice(&range),
                    ),
                ));
            }
            let tau = (*t - range[0]) / (range[1] - range[0]);
            (
                CutKind::Iso {
                    dir: *axis,
                    tau,
                    t: *t,
                },
                0.0_f64,
            )
        }
        SplitCut::Curve { curve, tolerance } => {
            check_curve(curve)?;
            let tol = tolerance.unwrap_or(1e-4);
            if !(tol.is_finite() && tol > 0.0) {
                return Err(invalid_arg(
                    "tolerance is a finite number of meters > 0",
                    format!("{{\"tolerance\":{}}}", fmt_json_f64(tol)),
                ));
            }
            let (c0, c1) = curve_domain(curve);
            let locator = SurfaceLocator::with_default_samples(&patch.surface);
            (
                CutKind::Curve {
                    curve,
                    c0,
                    c1,
                    locator,
                },
                tol,
            )
        }
    };

    let sample = |lambda: f64| -> CutSample {
        let (uv, tangent, point, distance) = match &kind {
            CutKind::Iso { dir, tau, .. } => {
                let uv = match dir {
                    SurfaceDirection::U => [*tau, lambda],
                    SurfaceDirection::V => [1.0 - lambda, *tau],
                };
                let (pt, su, sv) = partials(&whole, uv[0], uv[1]);
                let tan = match dir {
                    SurfaceDirection::U => sv,
                    SurfaceDirection::V => [-su[0], -su[1], -su[2]],
                };
                (uv, tan, pt, 0.0)
            }
            CutKind::Curve {
                curve,
                c0,
                c1,
                locator,
            } => {
                let at3 = c0 + lambda * (c1 - c0);
                let d = curve_derivatives(curve, at3, 1);
                let p = d[0];
                let hit = locator.locate(p);
                let uv = [(hit.u - u0) / (u1 - u0), (hit.v - v0) / (v1 - v0)];
                (uv, d[1], p, hit.distance)
            }
        };
        let offsets = [
            walk_across(&whole, uv, tangent, 1.0, half),
            walk_across(&whole, uv, tangent, -1.0, half),
        ];
        CutSample {
            lambda,
            uv,
            point,
            distance,
            offsets,
        }
    };

    let off_dist = |a: Point2, b: Point2, m: Point2| {
        norm3(sub3(
            at(&whole, (a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5),
            at(&whole, m[0], m[1]),
        ))
    };

    let mut samples = Vec::new();
    fn refine_samples<S, O>(
        sample: &S,
        off_dist: &O,
        a: CutSample,
        b: CutSample,
        depth: usize,
        samples: &mut Vec<CutSample>,
    ) where
        S: Fn(f64) -> CutSample,
        O: Fn(Point2, Point2, Point2) -> f64,
    {
        let m = sample((a.lambda + b.lambda) * 0.5);
        let split = depth < SPLIT_DEPTH
            && (off_dist(a.uv, b.uv, m.uv) > SPLIT_CHORD
                || off_dist(a.offsets[0], b.offsets[0], m.offsets[0]) > SPLIT_CHORD
                || off_dist(a.offsets[1], b.offsets[1], m.offsets[1]) > SPLIT_CHORD);
        if split {
            refine_samples(sample, off_dist, a, m, depth + 1, samples);
        }
        samples.push(m);
        if split {
            refine_samples(sample, off_dist, m, b, depth + 1, samples);
        }
    }

    let mut prev = sample(0.0);
    samples.push(prev);
    for k in 1..=SPLIT_SAMPLES {
        let next = sample((k as f64) / (SPLIT_SAMPLES as f64));
        refine_samples(&sample, &off_dist, prev, next, 0, &mut samples);
        samples.push(next);
        prev = next;
    }

    let on_edge = |uv: Point2| {
        uv[0] <= 1e-12 || uv[0] >= 1.0 - 1e-12 || uv[1] <= 1e-12 || uv[1] >= 1.0 - 1e-12
    };
    let mut start_idx = 0usize;
    while samples.len() - start_idx > 2
        && on_edge(samples[start_idx].uv)
        && on_edge(samples[start_idx + 1].uv)
    {
        start_idx += 1;
    }
    if start_idx > 0 {
        samples.drain(0..start_idx);
    }
    while samples.len() > 2
        && on_edge(samples[samples.len() - 1].uv)
        && on_edge(samples[samples.len() - 2].uv)
    {
        samples.pop();
    }

    let mut deviation = 0.0_f64;
    let mut worst = samples[0];
    for &s in &samples {
        if s.distance > deviation {
            deviation = s.distance;
            worst = s;
        }
    }
    if deviation > tolerance {
        return Err(failed_precondition(
            "the cut curve lies on the patch within tolerance",
            format!(
                "{{\"at\":{},\"distance\":{},\"tolerance\":{},\"curveParameter\":{}}}",
                fmt_json_slice(&worst.point),
                fmt_json_f64(deviation),
                fmt_json_f64(tolerance),
                fmt_json_f64(worst.lambda),
            ),
            Some("build the cut curve on the surface (points from surfacePoint, or an isoparm); splitAlong never projects a curve"),
        ));
    }

    let lu = arc_length(&whole, ParamAxis::S);
    let lv = arc_length(&whole, ParamAxis::T);
    for (end_name, s) in [("start", samples[0]), ("end", *samples.last().unwrap())] {
        let [x, y] = s.uv;
        let away = (x * lu).min((1.0 - x) * lu).min(y * lv).min((1.0 - y) * lv);
        if away > tolerance.max(1e-6) {
            return Err(failed_precondition(
                "the cut runs from patch boundary to patch boundary",
                format!(
                    "{{\"end\":{},\"at\":{},\"uv\":{},\"distanceToBoundary\":{}}}",
                    fmt_json_str(end_name),
                    fmt_json_slice(&s.point),
                    fmt_json_slice(&s.uv),
                    fmt_json_f64(away),
                ),
                Some("extend the cut curve to the patch sides so it divides the patch in two"),
            ));
        }
    }

    let metric = |uv: Point2, d: Point2| -> P3 {
        let (_, su, sv) = partials(&whole, uv[0], uv[1]);
        add3(scale3(su, d[0]), scale3(sv, d[1]))
    };

    for &s in &samples {
        for p in s.offsets {
            if !p[0].is_finite() || !p[1].is_finite() {
                return Err(failed_precondition(
                    "the offset lines beside the cut are finite",
                    format!(
                        "{{\"at\":{},\"gap\":{}}}",
                        fmt_json_slice(&s.point),
                        fmt_json_f64(gap)
                    ),
                    Some("build the cut curve on the surface with a regular parametrization"),
                ));
            }
            let inside = [p[0].clamp(0.0, 1.0), p[1].clamp(0.0, 1.0)];
            let outside = norm3(metric(inside, [p[0] - inside[0], p[1] - inside[1]]));
            if outside > half * 1.01 + tolerance.max(1e-6) {
                return Err(failed_precondition(
                    "half the gap fits inside the patch beside the cut",
                    format!(
                        "{{\"at\":{},\"outside\":{},\"gap\":{}}}",
                        fmt_json_slice(&s.point),
                        fmt_json_f64(outside),
                        fmt_json_f64(gap),
                    ),
                    Some("reduce the gap or cut farther from the patch side"),
                ));
            }
        }
    }

    let mut fold: Option<(CutSample, f64)> = None;
    for k in 0..samples.len().saturating_sub(1) {
        let s0 = samples[k];
        let s1 = samples[k + 1];
        let along = metric(s0.uv, [s1.uv[0] - s0.uv[0], s1.uv[1] - s0.uv[1]]);
        let l2 = dot3(along, along);
        if !(l2 > 0.0) {
            continue;
        }
        for side in 0..2 {
            let a = s0.offsets[side];
            let b = s1.offsets[side];
            let speed = dot3(metric(s0.uv, [b[0] - a[0], b[1] - a[1]]), along) / l2;
            if speed < 0.0 && fold.is_none_or(|(_, fs)| speed < fs) {
                fold = Some((s0, speed));
            }
        }
    }
    if let Some((fsample, fspeed)) = fold {
        return Err(failed_precondition(
            "the cut turns no tighter than half the gap (its offset trims do not fold)",
            format!(
                "{{\"at\":{},\"radius\":{},\"minRadius\":{},\"curveParameter\":{},\"gap\":{}}}",
                fmt_json_slice(&fsample.point),
                fmt_json_f64(half / (1.0 - fspeed)),
                fmt_json_f64(half),
                fmt_json_f64(fsample.lambda),
                fmt_json_f64(gap),
            ),
            Some("round the cut curve to a radius of at least gap / 2 at detail.at, or reduce the gap"),
        ));
    }

    let raw_left: Vec<Point2> = samples.iter().map(|s| s.offsets[0]).collect();
    let raw_right: Vec<Point2> = samples.iter().rev().map(|s| s.offsets[1]).collect();
    let mut lines: Vec<Vec<Point2>> = Vec::with_capacity(2);
    for (k, raw) in [raw_left, raw_right].into_iter().enumerate() {
        let line = distinct_points(&raw);
        let runs = if line.len() < 2 {
            Vec::new()
        } else {
            inside_runs(&extend_to_box(&line))
        };
        let name = &options.names[k];
        if runs.len() != 1 {
            let at_part = match runs.get(1).and_then(|r| r.first()) {
                Some(&p) => format!(",\"at\":{}", fmt_json_slice(&at(&whole, p[0], p[1]))),
                None => String::new(),
            };
            return Err(failed_precondition(
                "each half is one non-empty piece: its trim line crosses the patch once",
                format!(
                    "{{\"name\":{},\"pieces\":{}{at_part},\"gap\":{}}}",
                    fmt_json_str(name),
                    runs.len(),
                    fmt_json_f64(gap),
                ),
                Some("move the cut away from the patch side by more than half the gap, or reduce the gap"),
            ));
        }
        let run = &runs[0];
        if let Some(crossing) = self_crossing(run) {
            return Err(failed_precondition(
                "the trim line beside the cut does not cross itself",
                format!(
                    "{{\"name\":{},\"at\":{},\"gap\":{}}}",
                    fmt_json_str(name),
                    fmt_json_slice(&at(&whole, crossing[0], crossing[1])),
                    fmt_json_f64(gap),
                ),
                Some("keep the cut from coming back within the gap of itself"),
            ));
        }
        let area = ring_area(&right_of(run));
        if !(area > 1e-12 && area < 1.0 - 1e-12) {
            return Err(failed_precondition(
                "each half is one non-empty piece: its trim line crosses the patch once",
                format!(
                    "{{\"name\":{},\"pieces\":0,\"gap\":{}}}",
                    fmt_json_str(name),
                    fmt_json_f64(gap),
                ),
                Some("move the cut away from the patch side by more than half the gap, or reduce the gap"),
            ));
        }
        lines.push(run.clone());
    }
    let right = lines.pop().unwrap();
    let left = lines.pop().unwrap();

    match kind {
        CutKind::Curve { .. } => {
            let mut a = patch.clone();
            a.name = Some(options.names[0].clone());
            a.trims.push(cut_trim(&left));
            let mut b = patch.clone();
            b.name = Some(options.names[1].clone());
            b.trims.push(cut_trim(&right));
            Ok(SplitAlongResult { a, b, deviation })
        }
        CutKind::Iso { dir, tau, t } => {
            let (surf_a, surf_b) = surface_split(&patch.surface, dir, t)?;
            let make_half = |k: usize,
                             surf: crate::nurbs::types::NurbsSurface,
                             line: &[Point2]|
             -> SurfacePatch {
                let map_pt = |p: Point2| -> Point2 {
                    match dir {
                        SurfaceDirection::U => {
                            let x = if k == 0 {
                                p[0] / tau
                            } else {
                                (p[0] - tau) / (1.0 - tau)
                            };
                            [x, p[1]]
                        }
                        SurfaceDirection::V => {
                            let y = if k == 0 {
                                p[1] / tau
                            } else {
                                (p[1] - tau) / (1.0 - tau)
                            };
                            [p[0], y]
                        }
                    }
                };
                let mut trims: Vec<DomainRegion> =
                    patch.trims.iter().map(|r| map_region(r, map_pt)).collect();
                let mapped_line: Vec<Point2> = line.iter().copied().map(map_pt).collect();
                trims.push(cut_trim(&mapped_line));
                let imprints: Vec<SurfaceImprint> = patch
                    .imprints
                    .iter()
                    .map(|im| SurfaceImprint {
                        region: map_region(&im.region, map_pt),
                        role: im.role.clone(),
                        tag: im.tag.clone(),
                        material: im.material.clone(),
                    })
                    .collect();
                SurfacePatch {
                    surface: surf,
                    name: Some(options.names[k].clone()),
                    trims,
                    imprints,
                    flip: patch.flip,
                    inflections: patch.inflections,
                    transition: patch.transition,
                    support: patch.support.clone(),
                }
            };
            Ok(SplitAlongResult {
                a: make_half(0, surf_a, &left),
                b: make_half(1, surf_b, &right),
                deviation: 0.0,
            })
        }
    }
}

// ---- unit tests -----------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::types::{NurbsCurve, NurbsSurface};

    fn flat_patch(p00: P3, p10: P3, p01: P3, p11: P3, name: Option<&str>) -> SurfacePatch {
        SurfacePatch {
            surface: NurbsSurface {
                degree_u: 1,
                degree_v: 1,
                nu: 2,
                nv: 2,
                points: vec![p00, p01, p10, p11],
                weights: None,
                knots_u: vec![0.0, 0.0, 1.0, 1.0],
                knots_v: vec![0.0, 0.0, 1.0, 1.0],
            },
            name: name.map(str::to_string),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        }
    }

    fn arched_patch(name: Option<&str>) -> SurfacePatch {
        // Quadratic in u (bulging along +z), linear in v.
        SurfacePatch {
            surface: NurbsSurface {
                degree_u: 2,
                degree_v: 1,
                nu: 3,
                nv: 2,
                points: vec![
                    [0.0, 0.0, 0.0],
                    [0.0, 1.0, 0.0],
                    [0.5, 0.0, 0.25],
                    [0.5, 1.0, 0.25],
                    [1.0, 0.0, 0.0],
                    [1.0, 1.0, 0.0],
                ],
                weights: None,
                knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
                knots_v: vec![0.0, 0.0, 1.0, 1.0],
            },
            name: name.map(str::to_string),
            trims: Vec::new(),
            imprints: Vec::new(),
            flip: false,
            inflections: None,
            transition: None,
            support: None,
        }
    }

    #[test]
    fn append_surface_single_flat_and_curved_patch() {
        let mut mesh = EditMesh::new();
        let patch = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            Some("panel"),
        );
        let res = append_surface(&mut mesh, &SurfaceOptions::new(vec![patch])).unwrap();
        assert_eq!(res.counts.get("panel"), Some(&1));
        assert_eq!(mesh.face_count(), 1);
        assert_eq!(mesh.vertex_count(), 4);

        // Verify UV0 (metric: 2m x 1m) and UV1 (normalized: 1 x 1)
        let f = mesh.faces()[0];
        let mut max_u0 = 0.0_f32;
        let mut max_u1 = 0.0_f32;
        for h in mesh.face_halves(f) {
            let uv0 = mesh.corner(CornerChannelKind::Uv0, h).unwrap();
            let dom = mesh.corner(CornerChannelKind::Domain, h).unwrap();
            let uv1 = &[dom[1], dom[2]];
            max_u0 = max_u0.max(uv0[0]);
            max_u1 = max_u1.max(uv1[0]);
        }
        assert!((max_u0 - 2.0).abs() < 1e-5);
        assert!((max_u1 - 1.0).abs() < 1e-5);

        // Curved patch refines adaptively to satisfy chord/angle.
        let mut curved_mesh = EditMesh::new();
        let curved_res = append_surface(
            &mut curved_mesh,
            &SurfaceOptions::new(vec![arched_patch(Some("arch"))]),
        )
        .unwrap();
        assert!(curved_mesh.face_count() >= 4);
        assert_eq!(
            curved_res.counts.get("arch").copied().unwrap_or(0),
            curved_mesh.face_count()
        );
    }

    #[test]
    fn append_surface_multi_patch_welded_seam_is_watertight_across_join() {
        let mut mesh = EditMesh::new();
        let left = flat_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            Some("left"),
        );
        let right = flat_patch(
            [1.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            Some("right"),
        );
        let res = append_surface(&mut mesh, &SurfaceOptions::new(vec![left, right])).unwrap();
        assert_eq!(res.seams.len(), 1);
        assert!(res.seams[0].seam.gap < 1e-12);
        assert_eq!(mesh.face_count(), 2);
        // Shared edge is internal (non-boundary): 1 internal edge, 6 outer boundary edges.
        let internal = mesh
            .edges()
            .into_iter()
            .filter(|&e| !mesh.is_boundary_edge(e))
            .count();
        assert_eq!(internal, 1);
        assert_eq!(mesh.vertex_count(), 6);
    }

    #[test]
    fn append_surface_trimmed_hole_sets_face_surface_trim_flag_and_leaves_opening() {
        let mut mesh = EditMesh::new();
        let mut patch = flat_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            Some("sheet"),
        );
        // Cut a central square hole [0.25, 0.75]^2 in UV space.
        patch.trims.push(DomainRegion {
            kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                [0.25, 0.25],
                [0.75, 0.25],
                [0.75, 0.75],
                [0.25, 0.75],
            ])]),
            ring: None,
        });
        let res = append_surface(&mut mesh, &SurfaceOptions::new(vec![patch])).unwrap();
        assert_eq!(res.trim_loops.len(), 1);
        assert_eq!(res.trim_loops[0].len(), 1);

        // Total mesh area should be 1.0 - 0.5*0.5 = 0.75.
        let mut area = 0.0_f64;
        let mut trim_flagged = 0usize;
        for f in mesh.faces() {
            area += crate::mesh::geom::face_area(&mesh, f);
            if (mesh.f_flags[f as usize] & FACE_SURFACE_TRIM) != 0 {
                trim_flagged += 1;
            }
        }
        assert!((area - 0.75).abs() < 1e-6, "trimmed area={area}");
        assert!(
            trim_flagged > 0,
            "expected FACE_SURFACE_TRIM faces around hole"
        );
    }

    #[test]
    fn append_surface_imprint_and_ortho_view_projection() {
        let mut mesh = EditMesh::new();
        // Patch lies on z = 0 facing +Z (OrthoView::Front has right=+X, up=+Y, toward=+Z).
        let mut patch = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 2.0, 0.0],
            [2.0, 2.0, 0.0],
            Some("body"),
        );
        // Imprint a 1m x 1m square centered at (1, 1) via OrthoView::Front projection.
        patch.imprints.push(SurfaceImprint {
            region: DomainRegion {
                kind: DomainRegionKind::View {
                    view: OrthoView::Front,
                    region: vec![Shape2::new(vec![
                        [0.5, 0.5],
                        [1.5, 0.5],
                        [1.5, 1.5],
                        [0.5, 1.5],
                    ])],
                },
                ring: None,
            },
            role: Some("badge".to_string()),
            tag: Some("emblem".to_string()),
            material: Some("chrome".to_string()),
        });
        let res = append_surface(&mut mesh, &SurfaceOptions::new(vec![patch])).unwrap();
        assert!(res.counts.get("body").copied().unwrap_or(0) > 0);
        assert!(res.counts.get("badge").copied().unwrap_or(0) > 0);

        let emblem_tag = mesh.find_tag_index("emblem");
        assert!(emblem_tag >= 0);
        let chrome_mat = mesh.name_index_material("chrome");
        let mut emblem_area = 0.0_f64;
        let mut total_area = 0.0_f64;
        for f in mesh.faces() {
            let a = crate::mesh::geom::face_area(&mesh, f);
            total_area += a;
            if mesh.has_tag(f, emblem_tag) {
                assert_eq!(mesh.f_material[f as usize], chrome_mat);
                emblem_area += a;
            }
        }
        assert!(
            (emblem_area - 1.0).abs() < 1e-6,
            "emblem_area={emblem_area}"
        );
        assert!((total_area - 4.0).abs() < 1e-6, "total_area={total_area}");
    }

    #[test]
    fn append_surface_watertight_cube_of_six_patches() {
        // 6 bilinear patches forming a closed 1m cube with outward normals (dS/du x dS/dv).
        let patches = vec![
            // +Z front (z = 1)
            flat_patch(
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 1.0],
                [0.0, 1.0, 1.0],
                [1.0, 1.0, 1.0],
                Some("front"),
            ),
            // -Z back (z = 0)
            flat_patch(
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
                Some("back"),
            ),
            // +X right (x = 1)
            flat_patch(
                [1.0, 0.0, 1.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 1.0],
                [1.0, 1.0, 0.0],
                Some("right"),
            ),
            // -X left (x = 0)
            flat_patch(
                [0.0, 0.0, 0.0],
                [0.0, 0.0, 1.0],
                [0.0, 1.0, 0.0],
                [0.0, 1.0, 1.0],
                Some("left"),
            ),
            // +Y top (y = 1)
            flat_patch(
                [0.0, 1.0, 1.0],
                [1.0, 1.0, 1.0],
                [0.0, 1.0, 0.0],
                [1.0, 1.0, 0.0],
                Some("top"),
            ),
            // -Y bottom (y = 0)
            flat_patch(
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0],
                [1.0, 0.0, 1.0],
                Some("bottom"),
            ),
        ];
        let mut mesh = EditMesh::new();
        let res = append_surface(&mut mesh, &SurfaceOptions::new(patches)).unwrap();
        assert_eq!(res.seams.len(), 12);
        assert_eq!(mesh.face_count(), 6);
        assert_eq!(mesh.vertex_count(), 8);
        assert!(crate::mesh::geom::is_closed(&mesh));
        let vol = crate::mesh::geom::volume_about(&mesh, [0.0, 0.0, 0.0]);
        assert!((vol - 1.0).abs() < 1e-9, "cube volume={vol}");
    }

    #[test]
    fn split_along_u_and_v_isoparms_inherits_trims_and_preserves_gap() {
        let mut patch = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            Some("hood"),
        );
        // Add an existing trim in the left half: u in [0.1, 0.2], v in [0.2, 0.8]
        patch.trims.push(DomainRegion {
            kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                [0.1, 0.2],
                [0.2, 0.2],
                [0.2, 0.8],
                [0.1, 0.8],
            ])]),
            ring: None,
        });

        // Split along U = 0.5 (x = 1.0m) with a 0.02m gap.
        let split_u = split_along(
            &patch,
            &SplitCut::Iso {
                axis: SurfaceDirection::U,
                t: 0.5,
            },
            &SplitAlongOptions {
                gap: 0.02,
                names: ["left_half".to_string(), "right_half".to_string()],
                ring: None,
            },
        )
        .unwrap();
        assert_eq!(split_u.deviation, 0.0);
        assert_eq!(split_u.a.name.as_deref(), Some("left_half"));
        assert_eq!(split_u.b.name.as_deref(), Some("right_half"));
        // Both halves inherit the original trim (remapped) plus the new shut-line trim.
        assert_eq!(split_u.a.trims.len(), 2);
        assert_eq!(split_u.b.trims.len(), 2);

        // Tessellate both halves and verify exact areas:
        // Original area = 2.0, existing trim = 0.2 * 0.6 = 0.12, gap strip = 0.02 * 1.0 = 0.02.
        // Remaining total area = 2.0 - 0.12 - 0.02 = 1.86.
        let mut mesh = EditMesh::new();
        append_surface(
            &mut mesh,
            &SurfaceOptions::new(vec![split_u.a.clone(), split_u.b.clone()]),
        )
        .unwrap();
        let total_area: f64 = mesh
            .faces()
            .into_iter()
            .map(|f| crate::mesh::geom::face_area(&mesh, f))
            .sum();
        assert!(
            (total_area - 1.86).abs() < 1e-5,
            "split U area={total_area}, expected 1.86"
        );

        // Split along V = 0.5 (y = 0.5m) with a 0.02m gap on an untrimmed patch.
        let plain = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            Some("door"),
        );
        let split_v = split_along(
            &plain,
            &SplitCut::Iso {
                axis: SurfaceDirection::V,
                t: 0.5,
            },
            &SplitAlongOptions {
                gap: 0.02,
                names: ["lower".to_string(), "upper".to_string()],
                ring: None,
            },
        )
        .unwrap();
        let mut mesh_v = EditMesh::new();
        append_surface(
            &mut mesh_v,
            &SurfaceOptions::new(vec![split_v.a, split_v.b]),
        )
        .unwrap();
        let area_v: f64 = mesh_v
            .faces()
            .into_iter()
            .map(|f| crate::mesh::geom::face_area(&mesh_v, f))
            .sum();
        // 2.0 - 0.02 * 2.0 = 1.96
        assert!(
            (area_v - 1.96).abs() < 1e-5,
            "split V area={area_v}, expected 1.96"
        );
    }

    #[test]
    fn split_along_3d_curve_trims_both_halves() {
        let patch = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
            Some("fender"),
        );
        // Diagonal line from (0.8, 0, 0) to (1.2, 1, 0) lying on the z=0 plane.
        let curve = NurbsCurve {
            degree: 1,
            points: vec![[0.8, 0.0, 0.0], [1.2, 1.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let split = split_along(
            &patch,
            &SplitCut::Curve {
                curve,
                tolerance: Some(1e-4),
            },
            &SplitAlongOptions {
                gap: 0.02,
                names: ["front_part".to_string(), "rear_part".to_string()],
                ring: None,
            },
        )
        .unwrap();
        assert!(split.deviation < 1e-9);
        let mut mesh = EditMesh::new();
        append_surface(&mut mesh, &SurfaceOptions::new(vec![split.a, split.b])).unwrap();
        let area: f64 = mesh
            .faces()
            .into_iter()
            .map(|f| crate::mesh::geom::face_area(&mesh, f))
            .sum();
        // Diagonal length = sqrt(0.4^2 + 1^2) = sqrt(1.16) ~= 1.07703; gap area ~= 0.02 * 1.07703 ~= 0.02154.
        let expected = 2.0 - 0.02 * (0.16_f64 + 1.0).sqrt();
        assert!(
            (area - expected).abs() < 1e-3,
            "curve split area={area}, expected {expected}"
        );
    }

    #[test]
    fn append_surface_trim_ring_support_loops_and_even_spacing() {
        use crate::freeform::types::PatchSupport;

        let mut patch = flat_patch(
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 2.0, 0.0],
            [2.0, 2.0, 0.0],
            Some("panel"),
        );
        patch.trims.push(DomainRegion {
            kind: DomainRegionKind::Uv(vec![Shape2::new(vec![
                [0.35, 0.35],
                [0.65, 0.35],
                [0.65, 0.65],
                [0.35, 0.65],
            ])]),
            ring: Some(0.05),
        });
        patch.support = Some(PatchSupport {
            sides: vec![PatchSide::U0],
            offsets: vec![0.05],
        });

        let mut opts = SurfaceOptions::new(vec![patch]);
        opts.spacing = SurfaceSpacing::Even;
        let mut mesh = EditMesh::new();
        append_surface(&mut mesh, &opts).unwrap();

        let sup_tag = mesh.find_tag_index("support");
        let trim_tag = mesh.find_tag_index("trim");
        assert!(sup_tag >= 0);
        assert!(trim_tag >= 0);
        let sup_count = mesh
            .faces()
            .into_iter()
            .filter(|&f| mesh.has_tag(f, sup_tag))
            .count();
        let trim_count = mesh
            .faces()
            .into_iter()
            .filter(|&f| mesh.has_tag(f, trim_tag))
            .count();
        assert!(
            sup_count >= 4,
            "expected ring + side support faces, got {sup_count}"
        );
        assert!(
            trim_count >= 4,
            "expected trim ring faces, got {trim_count}"
        );

        // Total area = 4.0 - (0.6 * 0.6) = 3.64
        let total_area: f64 = mesh
            .faces()
            .into_iter()
            .map(|f| crate::mesh::geom::face_area(&mesh, f))
            .sum();
        assert!((total_area - 3.64).abs() < 1e-5, "area={total_area}");
    }

    #[test]
    fn append_surface_blend_transition_marks_edge_round_and_support() {
        use crate::freeform::types::{PatchTransition, TransitionContinuity};

        let mut blend = flat_patch(
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 0.1, 0.1],
            [1.0, 0.1, 0.1],
            Some("fillet"),
        );
        blend.transition = Some(PatchTransition {
            kind: TransitionKind::Blend,
            continuity: TransitionContinuity::G1,
            gap: Some(1e-5),
        });

        let mut mesh = EditMesh::new();
        append_surface(&mut mesh, &SurfaceOptions::new(vec![blend])).unwrap();
        let sup_tag = mesh.find_tag_index("support");
        assert!(sup_tag >= 0);
        for f in mesh.faces() {
            assert_ne!(mesh.f_flags[f as usize] & FACE_EDGE_ROUND, 0);
            assert!(mesh.has_tag(f, sup_tag));
        }
    }
}
