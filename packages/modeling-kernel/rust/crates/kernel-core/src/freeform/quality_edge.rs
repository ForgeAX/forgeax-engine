//! Edge continuity measurement, isoparm extraction, side point inversion, and curve fairness,
//! matching the edge and curve primitives of `packages/modeling/src/surface-quality.ts`.

use std::f64::consts::PI;

use crate::dmath::{atan2, hypot3};
use crate::nurbs::algebra::side_parameters as nurbs_side_parameters;
use crate::nurbs::basis::{
    basis_functions, check_curve, check_surface, domain, find_span, surface_domain,
};
use crate::nurbs::eval::{
    curve_curvature, normal_curvature, surface_curvature, surface_derivatives, surface_point,
};
use crate::nurbs::types::degenerate_geometry;

use super::types::{
    cross3, dot3, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg, norm3, sub3, unit3,
    BevelError, Continuity, EdgeResidual, NurbsCurve, NurbsSurface, PatchSide, SurfaceCurvature,
    SurfaceDirection, P3,
};

pub use crate::nurbs::algebra::side_parameters;

const DEGREES: f64 = 180.0 / PI;
/// Number of intervals sampled along a patch side for closest-point initialization.
pub(crate) const SIDE_SAMPLES: usize = 32;
/// Curvature maxima that make a curve rippled: a fair line has at most two.
const RIPPLE_PEAKS: usize = 3;

/// Where the largest deviation of one measure occurs: normalized side parameter and 3D point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Worst {
    pub value: f64,
    pub t: f64,
    pub point: P3,
}

/// Closest point on a patch side: normalized position `f` in `[0, 1]` and Euclidean distance.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SideHit {
    pub f: f64,
    pub distance: f64,
}

/// One neighbour surface and side passed into [`measure_edge_to`].
#[derive(Debug, Clone, Copy)]
pub struct EdgeTarget<'a> {
    pub surface: &'a NurbsSurface,
    pub side: PatchSide,
}

/// A styling feature line checked for fairness and optionally imposing edge continuity.
#[derive(Debug, Clone, PartialEq)]
pub struct FeatureLine {
    pub name: String,
    pub curve: NurbsCurve,
    pub continuity: Option<Continuity>,
    /// Designed S-curves: normalized parameter ranges `[t0, t1]` (`0 <= t0 < t1 <= 1`)
    /// that each hold one designed inflection.
    pub inflections: Option<Vec<[f64; 2]>>,
}

/// Fairness limits and sampling options for [`curve_fairness`] and surface-quality checks.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FairnessOptions {
    /// Curvature samples along each curve (default `256`, `16..=4096`).
    pub samples: Option<usize>,
    /// Inflections allowed per curve (`None` = measure without failing).
    pub max_inflections: Option<usize>,
    /// Spike prominence multiplier over median curvature (measured at `0.5` when omitted; fails only when explicitly set).
    pub spike: Option<f64>,
    /// Largest curvature rate `|dk/ds|` in `1/m^2` (`None` = unbounded).
    pub max_curvature_rate: Option<f64>,
    /// Largest dimensionless rate ratio `|dk/ds| * length / max_curvature` (`None` = unbounded).
    pub max_rate_ratio: Option<f64>,
}

/// Normalized curve parameter and 3D point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CurvePlace {
    pub t: f64,
    pub point: P3,
}

/// Detected curvature spike or ripple peak along a curve.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CurveSpike {
    pub t: f64,
    pub point: P3,
    pub curvature: f64,
    pub prominence: f64,
}

/// Arc length, curvature, and fairness facts of one feature curve.
#[derive(Debug, Clone, PartialEq)]
pub struct CurveFairness {
    pub name: String,
    pub length: f64,
    pub max_curvature: f64,
    /// Inflections not covered by declared ranges.
    pub inflections: Vec<CurvePlace>,
    /// Inflections inside declared ranges (at most one per range).
    pub designed: Vec<CurvePlace>,
    pub spikes: Vec<CurveSpike>,
    /// Largest `|dk/ds|` (`1/m^2`).
    pub curvature_rate: f64,
    /// Dimensionless rate ratio `|dk/ds| * scale / max_curvature`.
    pub rate_ratio: f64,
    /// Where the largest curvature rate occurs.
    pub rate_at: CurvePlace,
    /// `Some(true | false)` when at least one explicit fairness limit was requested; `None` for measurement-only calls.
    pub pass: Option<bool>,
}

/// Derivative along a patch boundary and toward the patch interior.
#[derive(Debug, Clone, Copy)]
pub(crate) struct BoundaryFrame {
    pub along: P3,
    pub inward: P3,
}

/// Pre-sampled patch side for fast closest-point queries and optional control-hull AABB pruning.
#[derive(Debug, Clone)]
pub(crate) struct SideSampler {
    pub side: PatchSide,
    pub box_bounds: Option<[P3; 2]>,
    pub points: Vec<P3>,
    pub length: f64,
}

/// One cross-edge comparison of two curvature frames.
#[derive(Debug, Clone, Copy)]
pub(crate) struct EdgeSample {
    pub gap: f64,
    pub kink: f64,
    pub ka: f64,
    pub kb: f64,
    /// Unit cross-edge directions into each patch, in its tangent plane.
    pub da: P3,
    pub db: P3,
    /// `-1.0` when the two normals face opposite ways (curvatures of `b` are negated).
    pub sign: f64,
}

/// Checked fairness limits.
#[derive(Debug, Clone, Copy)]
pub(crate) struct FairnessLimits {
    pub max_inflections: Option<usize>,
    pub spike_ratio: f64,
    pub enforce_spike: bool,
    pub max_rate: Option<f64>,
    pub max_ratio: Option<f64>,
}

struct CurvatureSamples<'a> {
    ts: &'a [f64],
    ks: &'a [f64],
    ss: &'a [f64],
    points: &'a [P3],
    binormals: &'a [P3],
}

#[inline]
pub(crate) fn angle_between(a: P3, b: P3) -> f64 {
    atan2(norm3(cross3(a, b)), dot3(a, b)) * DEGREES
}

#[inline]
pub(crate) fn finite_positive(v: f64) -> bool {
    v.is_finite() && v > 0.0
}

#[inline]
pub(crate) fn fmt_curve_place(p: &CurvePlace) -> String {
    format!(
        "{{\"t\":{},\"point\":{}}}",
        fmt_json_f64(p.t),
        fmt_json_slice(&p.point)
    )
}

pub(crate) fn fmt_curve_places(ps: &[CurvePlace]) -> String {
    let mut out = String::from("[");
    for (i, p) in ps.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&fmt_curve_place(p));
    }
    out.push(']');
    out
}

pub(crate) fn fmt_curve_spikes(ss: &[CurveSpike]) -> String {
    let mut out = String::from("[");
    for (i, s) in ss.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!(
            "{{\"t\":{},\"point\":{},\"curvature\":{},\"prominence\":{}}}",
            fmt_json_f64(s.t),
            fmt_json_slice(&s.point),
            fmt_json_f64(s.curvature),
            fmt_json_f64(s.prominence)
        ));
    }
    out.push(']');
    out
}

#[inline]
pub(crate) fn fmt_worst(w: &Worst) -> String {
    format!(
        "{{\"value\":{},\"t\":{},\"point\":{}}}",
        fmt_json_f64(w.value),
        fmt_json_f64(w.t),
        fmt_json_slice(&w.point)
    )
}

/// The exact isoparm of `s` at normalized `f` across direction `along`
/// (`SurfaceDirection::U` runs along `u` with `v` fixed; `SurfaceDirection::V` runs along `v` with `u` fixed).
pub fn isoparm(s: &NurbsSurface, along: SurfaceDirection, f: f64) -> NurbsCurve {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let nu = s.nu;
    let nv = s.nv;
    // Fix the other parameter: combine the rows (or columns) with its basis functions.
    let fixed_u = along == SurfaceDirection::V;
    let p = if fixed_u { s.degree_u } else { s.degree_v };
    let knots = if fixed_u { &s.knots_u } else { &s.knots_v };
    let n = if fixed_u { nu } else { nv };
    let x = if fixed_u {
        u0 + (u1 - u0) * f
    } else {
        v0 + (v1 - v0) * f
    };
    let span = find_span(n, p, x, knots);
    let basis = basis_functions(span, x, p, knots);
    let count = if fixed_u { nv } else { nu };
    let mut points = Vec::with_capacity(count);
    let mut weights = Vec::with_capacity(count);
    for k in 0..count {
        let mut w = 0.0;
        let mut h = [0.0; 3];
        for (r, &b_val) in basis.iter().enumerate() {
            let i = span - p + r;
            let (a, b) = if fixed_u { (i, k) } else { (k, i) };
            let q = s.point_at(a, b);
            let wq = s.weight_at(a, b);
            let c = b_val * wq;
            h[0] += c * q[0];
            h[1] += c * q[1];
            h[2] += c * q[2];
            w += c;
        }
        points.push([h[0] / w, h[1] / w, h[2] / w]);
        weights.push(w);
    }
    let rational = s.weights.is_some();
    NurbsCurve {
        degree: if fixed_u { s.degree_v } else { s.degree_u },
        points,
        weights: if rational { Some(weights) } else { None },
        knots: if fixed_u {
            s.knots_v.clone()
        } else {
            s.knots_u.clone()
        },
    }
}

/// Derivative along the side and toward the patch interior at a curvature frame.
pub(crate) fn side_vectors(c: &SurfaceCurvature, side: PatchSide) -> BoundaryFrame {
    match side {
        PatchSide::U0 => BoundaryFrame {
            along: c.sv,
            inward: c.su,
        },
        PatchSide::U1 => BoundaryFrame {
            along: c.sv,
            inward: [-c.su[0], -c.su[1], -c.su[2]],
        },
        PatchSide::V0 => BoundaryFrame {
            along: c.su,
            inward: c.sv,
        },
        PatchSide::V1 => BoundaryFrame {
            along: c.su,
            inward: [-c.sv[0], -c.sv[1], -c.sv[2]],
        },
    }
}

/// The end of a clamped patch with positive weights lies in its boundary control hull.
fn boundary_box(s: &NurbsSurface, side: PatchSide) -> Option<[P3; 2]> {
    let fixed_u = matches!(side, PatchSide::U0 | PatchSide::U1);
    let start = matches!(side, PatchSide::U0 | PatchSide::V0);
    let nu = s.nu;
    let nv = s.nv;
    let knots = if fixed_u { &s.knots_u } else { &s.knots_v };
    let degree = if fixed_u { s.degree_u } else { s.degree_v };
    let count = if fixed_u { nu } else { nv };
    let clamped = if start {
        knots[0] == knots[degree]
    } else {
        knots[count] == knots[knots.len() - 1]
    };
    if !clamped {
        return None;
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    let fixed = if start { 0 } else { count - 1 };
    let mut min_weight = f64::INFINITY;
    let mut max_weight = 0.0_f64;
    let span_len = if fixed_u { nv } else { nu };
    for k in 0..span_len {
        let (a, b) = if fixed_u { (fixed, k) } else { (k, fixed) };
        let w = s.weight_at(a, b);
        if !(w > 0.0 && w.is_finite()) {
            return None;
        }
        min_weight = min_weight.min(w);
        max_weight = max_weight.max(w);
        let p = s.point_at(a, b);
        for c in 0..3 {
            let x = (p[c] * w) / w;
            lo[c] = lo[c].min(x);
            hi[c] = hi[c].max(x);
        }
    }
    // Expand for rounding in the tensor basis and the final homogeneous division.
    let deg_factor = ((s.degree_u + 1) * (s.degree_v + 1)) as f64;
    let weight_ratio = max_weight / min_weight;
    for c in 0..3 {
        let slack = 1.0_f64.max(lo[c].abs()).max(hi[c].abs())
            * f64::EPSILON
            * 64.0
            * deg_factor
            * weight_ratio;
        lo[c] -= slack;
        hi[c] += slack;
    }
    Some([lo, hi])
}

pub(crate) fn side_sampler(s: &NurbsSurface, side: PatchSide, bound_contacts: bool) -> SideSampler {
    let mut points = Vec::with_capacity(SIDE_SAMPLES + 1);
    let mut length = 0.0;
    for k in 0..=SIDE_SAMPLES {
        let (u, v) = nurbs_side_parameters(s, side, (k as f64) / (SIDE_SAMPLES as f64));
        let p = surface_point(s, u, v);
        if k > 0 {
            length += norm3(sub3(p, points[k - 1]));
        }
        points.push(p);
    }
    let box_bounds = if bound_contacts {
        boundary_box(s, side)
    } else {
        None
    };
    SideSampler {
        side,
        box_bounds,
        points,
        length,
    }
}

/// Closest point of a side to `p`: sampled start, then Newton on the squared distance.
pub(crate) fn closest_on_side(s: &NurbsSurface, sampler: &SideSampler, p: P3) -> SideHit {
    let mut best = 0usize;
    let mut best_d = f64::INFINITY;
    for (k, &q) in sampler.points.iter().enumerate() {
        let d = hypot3(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
        if d < best_d {
            best_d = d;
            best = k;
        }
    }
    let mut f = (best as f64) / (SIDE_SAMPLES as f64);
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let along = matches!(sampler.side, PatchSide::U0 | PatchSide::U1);
    let span = if along { v1 - v0 } else { u1 - u0 };
    let fixed = if along {
        if sampler.side == PatchSide::U0 {
            u0
        } else {
            u1
        }
    } else if sampler.side == PatchSide::V0 {
        v0
    } else {
        v1
    };
    for _ in 0..30 {
        let u = if along { fixed } else { u0 + span * f };
        let v = if along { v0 + span * f } else { fixed };
        let d = surface_derivatives(s, u, v, 2);
        let s_pt = d[0][0];
        let d1 = if along { d[0][1] } else { d[1][0] };
        let d2 = if along { d[0][2] } else { d[2][0] };
        let r = sub3(s_pt, p);
        let g = dot3(d1, r) * span;
        let h = (dot3(d1, d1) + dot3(d2, r)) * span * span;
        if !(h > 0.0) {
            break;
        }
        let next = (f - g / h).clamp(0.0, 1.0);
        let done = (next - f).abs() < 1e-14;
        f = next;
        if done {
            break;
        }
    }
    let u = if along { fixed } else { u0 + span * f };
    let v = if along { v0 + span * f } else { fixed };
    let q = surface_point(s, u, v);
    SideHit {
        f,
        distance: norm3(sub3(q, p)),
    }
}

/// Closest point of `s`'s side to `p`: normalized position along the side and distance.
pub fn closest_side_point(s: &NurbsSurface, side: PatchSide, p: P3) -> SideHit {
    let sampler = side_sampler(s, side, false);
    closest_on_side(s, &sampler, p)
}

/// Polyline of a feature curve for distance queries.
pub(crate) fn curve_polyline(curve: &NurbsCurve, count: usize) -> Vec<P3> {
    let (t0, t1) = domain(curve);
    (0..=count)
        .map(|k| {
            let t = t0 + ((t1 - t0) * (k as f64)) / (count as f64);
            curve_curvature(curve, t).point
        })
        .collect()
}

/// Shortest Euclidean distance from `p` to a polyline.
pub(crate) fn polyline_distance(polyline: &[P3], p: P3) -> f64 {
    let mut best = f64::INFINITY;
    for k in 1..polyline.len() {
        let a = polyline[k - 1];
        let ab = sub3(polyline[k], a);
        let l2 = dot3(ab, ab);
        let t = if l2 == 0.0 {
            0.0
        } else {
            (dot3(sub3(p, a), ab) / l2).clamp(0.0, 1.0)
        };
        let proj = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
        best = best.min(norm3(sub3(p, proj)));
    }
    best
}

/// Control-net axis-aligned bounding box of a NURBS surface.
pub(crate) fn surface_bounds(s: &NurbsSurface) -> [P3; 2] {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &p in &s.points {
        for c in 0..3 {
            lo[c] = lo[c].min(p[c]);
            hi[c] = hi[c].max(p[c]);
        }
    }
    [lo, hi]
}

/// One cross-edge comparison given each side's tangent along the edge and toward its patch.
pub(crate) fn compare_frames(
    ca: &SurfaceCurvature,
    fa: &BoundaryFrame,
    cb: &SurfaceCurvature,
    fb: &BoundaryFrame,
) -> EdgeSample {
    let t_hat = unit3(fa.along);
    let across = |w: P3| -> P3 {
        let along = dot3(w, t_hat);
        unit3([
            w[0] - t_hat[0] * along,
            w[1] - t_hat[1] * along,
            w[2] - t_hat[2] * along,
        ])
    };
    let da = across(fa.inward);
    let db = across(fb.inward);
    let sign = if dot3(ca.normal, cb.normal) < 0.0 {
        -1.0
    } else {
        1.0
    };
    EdgeSample {
        gap: norm3(sub3(ca.point, cb.point)),
        kink: angle_between(da, [-db[0], -db[1], -db[2]]),
        ka: normal_curvature(ca, da),
        kb: normal_curvature(cb, db) * sign,
        da,
        db,
        sign,
    }
}

fn compare_at(
    ca: &SurfaceCurvature,
    side_a: PatchSide,
    cb: &SurfaceCurvature,
    side_b: PatchSide,
) -> EdgeSample {
    let fa = side_vectors(ca, side_a);
    let fb = side_vectors(cb, side_b);
    compare_frames(ca, &fa, cb, &fb)
}

/// Step (m) of the curvature-rate difference along a side of this length.
#[inline]
pub(crate) fn rate_step(sampler: &SideSampler) -> f64 {
    (1e-4 * sampler.length).max(1e-6)
}

/// Rate of the normal curvature along `w` moving into the patch from `(u, v)`, `1/m^2`:
/// a one-sided second-order difference over steps of `h` meters along the surface.
pub(crate) fn curvature_rate(s: &NurbsSurface, u: f64, v: f64, w: P3, h: f64) -> Option<f64> {
    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let at = |step: f64| -> Option<f64> {
        let mut uu = u;
        let mut vv = v;
        // Walk in two half steps so the parameter offset follows the surface.
        for _ in 0..2 {
            let c = surface_curvature(s, uu, vv)?;
            let [e, f_val, g] = c.first;
            let a = dot3(c.su, w) * (step / 2.0);
            let b = dot3(c.sv, w) * (step / 2.0);
            let det = e * g - f_val * f_val;
            uu += (g * a - f_val * b) / det;
            vv += (e * b - f_val * a) / det;
        }
        if uu < u0 - 1e-12 || uu > u1 + 1e-12 || vv < v0 - 1e-12 || vv > v1 + 1e-12 {
            return None;
        }
        let c = surface_curvature(s, uu.clamp(u0, u1), vv.clamp(v0, v1))?;
        Some(normal_curvature(&c, w))
    };
    let k0 = at(0.0)?;
    let k1 = at(h)?;
    let k2 = at(2.0 * h)?;
    Some((-3.0 * k0 + 4.0 * k1 - k2) / (2.0 * h))
}

/// Measure the edge between `a`'s `side_a` and `b`'s `side_b`: each sample of `a`'s side is
/// paired with the closest point of `b`'s side (no adjacency guess), and the worst gap,
/// kink, curvature jump, and curvature-rate jump are reported.
pub fn measure_edge(
    a: &NurbsSurface,
    side_a: PatchSide,
    b: &NurbsSurface,
    side_b: PatchSide,
    samples: Option<usize>,
) -> Result<EdgeResidual, BevelError> {
    measure_edge_to(
        a,
        side_a,
        &[EdgeTarget {
            surface: b,
            side: side_b,
        }],
        samples,
    )
}

/// Measure `a`'s `side_a` against a side made of several neighbour sides (or parts of them):
/// each sample pairs with the closest point over all of them.
pub fn measure_edge_to(
    a: &NurbsSurface,
    side_a: PatchSide,
    targets: &[EdgeTarget<'_>],
    samples: Option<usize>,
) -> Result<EdgeResidual, BevelError> {
    check_surface(a)?;
    for t in targets {
        check_surface(t.surface)?;
    }
    let samples = samples.unwrap_or(32);
    if !(2..=1024).contains(&samples) {
        return Err(invalid_arg(
            "samples is an integer from 2 to 1024",
            format!("{{\"samples\":{samples}}}"),
        ));
    }
    let samplers: Vec<(&NurbsSurface, SideSampler)> = targets
        .iter()
        .map(|t| (t.surface, side_sampler(t.surface, t.side, false)))
        .collect();
    let h = rate_step(&side_sampler(a, side_a, false));
    let mut gap = 0.0_f64;
    let mut angle = 0.0_f64;
    let mut curvature = 0.0_f64;
    let mut curvature_ratio = 0.0_f64;
    let mut rate = 0.0_f64;
    let mut rate_ratio = 0.0_f64;
    let mut measured = 0usize;
    for k in 0..samples {
        let f = (k as f64 + 0.5) / (samples as f64);
        let (u, v) = nurbs_side_parameters(a, side_a, f);
        let Some(ca) = surface_curvature(a, u, v) else {
            continue;
        };
        let mut best: Option<(&NurbsSurface, PatchSide, f64, f64)> = None;
        for (b, sampler) in &samplers {
            let hit = closest_on_side(b, sampler, ca.point);
            if best.map_or(true, |cur| hit.distance < cur.3) {
                best = Some((b, sampler.side, hit.f, hit.distance));
            }
        }
        let Some((b, side_b, bf, _)) = best else {
            continue;
        };
        let (ub, vb) = nurbs_side_parameters(b, side_b, bf);
        let Some(cb) = surface_curvature(b, ub, vb) else {
            continue;
        };
        let e = compare_at(&ca, side_a, &cb, side_b);
        measured += 1;
        gap = gap.max(e.gap);
        angle = angle.max(e.kink);
        let jump = (e.ka - e.kb).abs();
        curvature = curvature.max(jump);
        curvature_ratio = curvature_ratio.max(jump / e.ka.abs().max(e.kb.abs()).max(0.01));
        let (Some(ra), Some(rb)) = (
            curvature_rate(a, u, v, e.da, h),
            curvature_rate(b, ub, vb, e.db, h),
        ) else {
            continue;
        };
        let rate_jump = (ra + e.sign * rb).abs();
        rate = rate.max(rate_jump);
        rate_ratio = rate_ratio.max(rate_jump / ra.abs().max(rb.abs()).max(0.01));
    }
    Ok(EdgeResidual {
        gap,
        angle,
        curvature,
        curvature_ratio,
        rate,
        rate_ratio,
        samples: measured,
    })
}

/// Validate a feature line's designed inflection ranges (`0 <= t0 < t1 <= 1`).
pub fn inflection_ranges(line: &FeatureLine) -> Result<Vec<[f64; 2]>, BevelError> {
    let Some(ranges) = &line.inflections else {
        return Ok(Vec::new());
    };
    let valid = ranges
        .iter()
        .all(|r| r[0].is_finite() && r[1].is_finite() && 0.0 <= r[0] && r[0] < r[1] && r[1] <= 1.0);
    if valid {
        Ok(ranges.clone())
    } else {
        let mut ranges_json = String::from("[");
        for (i, r) in ranges.iter().enumerate() {
            if i > 0 {
                ranges_json.push(',');
            }
            ranges_json.push_str(&fmt_json_slice(r));
        }
        ranges_json.push(']');
        Err(invalid_arg(
            "inflections are ranges [t0, t1] with 0 <= t0 < t1 <= 1",
            format!(
                "{{\"name\":{},\"inflections\":{}}}",
                fmt_json_str(&line.name),
                ranges_json
            ),
        ))
    }
}

pub(crate) fn fairness_limits(options: &FairnessOptions) -> Result<FairnessLimits, BevelError> {
    let spike_ratio = options.spike.unwrap_or(0.5);
    let max_rate_check = options.max_curvature_rate.unwrap_or(f64::INFINITY);
    let max_ratio_check = options.max_rate_ratio.unwrap_or(15.0);
    if !finite_positive(spike_ratio)
        || !finite_positive(max_ratio_check)
        || !(max_rate_check == f64::INFINITY || finite_positive(max_rate_check))
    {
        return Err(invalid_arg(
            "spike, maxCurvatureRate and maxRateRatio are positive",
            format!(
                "{{\"spike\":{},\"maxCurvatureRate\":{},\"maxRateRatio\":{}}}",
                fmt_json_f64(spike_ratio),
                fmt_json_f64(max_rate_check),
                fmt_json_f64(max_ratio_check)
            ),
        ));
    }
    Ok(FairnessLimits {
        max_inflections: options.max_inflections,
        spike_ratio,
        enforce_spike: options.spike.is_some(),
        max_rate: options.max_curvature_rate,
        max_ratio: options.max_rate_ratio,
    })
}

/// Evaluate curvature and fairness of a NURBS feature curve.
pub fn curve_fairness(
    line: &FeatureLine,
    options: &FairnessOptions,
) -> Result<CurveFairness, BevelError> {
    check_curve(&line.curve)?;
    let samples = options.samples.unwrap_or(256);
    if !(16..=4096).contains(&samples) {
        return Err(invalid_arg(
            "fairness samples is an integer from 16 to 4096",
            format!("{{\"samples\":{samples}}}"),
        ));
    }
    let limits = fairness_limits(options)?;
    let ranges = inflection_ranges(line)?;
    let (t0, t1) = domain(&line.curve);
    let mut ts = Vec::with_capacity(samples);
    let mut ks = Vec::with_capacity(samples);
    let mut ss = Vec::with_capacity(samples);
    let mut points = Vec::with_capacity(samples);
    let mut binormals = Vec::with_capacity(samples);
    let mut previous_speed = 0.0;
    let mut previous_t = t0;
    for k in 0..samples {
        let t = t0 + ((t1 - t0) * (k as f64)) / ((samples - 1) as f64);
        let c = curve_curvature(&line.curve, t);
        ts.push((t - t0) / (t1 - t0));
        ks.push(c.curvature);
        points.push(c.point);
        binormals.push(c.binormal);
        let s_val = if k == 0 {
            0.0
        } else {
            ss[k - 1] + ((previous_speed + c.speed) * 0.5) * (t - previous_t)
        };
        ss.push(s_val);
        previous_speed = c.speed;
        previous_t = t;
    }
    judge_fairness(
        &line.name,
        &CurvatureSamples {
            ts: &ts,
            ks: &ks,
            ss: &ss,
            points: &points,
            binormals: &binormals,
        },
        &ranges,
        &limits,
        false,
    )
}

/// Fairness of a traced line judged on its exact points (no fitted curve, whose smoothing
/// rings at curvature steps): curvature and binormal from the circle through each point and
/// its neighbours, positions by chord length, and the rate ratio over the curved length.
pub(crate) fn point_fairness(
    name: &str,
    points: &[P3],
    ranges: &[[f64; 2]],
    limits: &FairnessLimits,
) -> Result<CurveFairness, BevelError> {
    let n = points.len();
    let mut ss = Vec::with_capacity(n);
    if n > 0 {
        ss.push(0.0);
        for k in 1..n {
            ss.push(ss[k - 1] + norm3(sub3(points[k], points[k - 1])));
        }
    }
    let length = ss.last().copied().unwrap_or(0.0);
    let mut ks = Vec::with_capacity(n);
    let mut binormals = Vec::with_capacity(n);
    if n >= 3 {
        let mut inner_ks = Vec::with_capacity(n - 2);
        let mut inner_bs = Vec::with_capacity(n - 2);
        for k in 1..(n - 1) {
            let a = points[k - 1];
            let b = points[k];
            let c = points[k + 1];
            let turn = cross3(sub3(b, a), sub3(c, b));
            let chords = norm3(sub3(b, a)) * norm3(sub3(c, b)) * norm3(sub3(c, a));
            inner_ks.push(if chords > 0.0 {
                (2.0 * norm3(turn)) / chords
            } else {
                0.0
            });
            inner_bs.push(unit3(turn));
        }
        // End points take their neighbour's curvature.
        ks.push(inner_ks[0]);
        ks.extend_from_slice(&inner_ks);
        ks.push(*inner_ks.last().unwrap());
        binormals.push(inner_bs[0]);
        binormals.extend_from_slice(&inner_bs);
        binormals.push(*inner_bs.last().unwrap());
    } else {
        ks.resize(n, 0.0);
        binormals.resize(n, [0.0, 0.0, 0.0]);
    }
    let ts: Vec<f64> = ss
        .iter()
        .map(|&x| if length > 0.0 { x / length } else { 0.0 })
        .collect();
    judge_fairness(
        name,
        &CurvatureSamples {
            ts: &ts,
            ks: &ks,
            ss: &ss,
            points,
            binormals: &binormals,
        },
        ranges,
        limits,
        true,
    )
}

/// Interior curvature maxima that stand more than `swing` above both the trough before and
/// the trough after them (a zigzag with hysteresis), returning `(index, swing)`.
fn swung_maxima(ks: &[f64], swing: f64) -> Vec<(usize, f64)> {
    if ks.is_empty() {
        return Vec::new();
    }
    let mut pivots: Vec<usize> = vec![0];
    let mut extreme = 0usize;
    let mut up: Option<bool> = None;
    for (k, &v) in ks.iter().enumerate().skip(1) {
        let at = ks[extreme];
        match up {
            None => {
                if (v - at).abs() > swing {
                    up = Some(v > at);
                    pivots.push(k);
                    extreme = k;
                }
            }
            Some(is_up) => {
                if if is_up { v >= at } else { v <= at } {
                    extreme = k;
                    *pivots.last_mut().unwrap() = k;
                } else if (v - at).abs() > swing {
                    up = Some(!is_up);
                    pivots.push(k);
                    extreme = k;
                }
            }
        }
    }
    let mut found = Vec::new();
    for i in 1..pivots.len().saturating_sub(1) {
        let k = pivots[i];
        let v = ks[k];
        let before = ks[pivots[i - 1]];
        let after = ks[pivots[i + 1]];
        if v > before && v > after {
            found.push((k, (v - before).min(v - after)));
        }
    }
    found
}

fn judge_fairness(
    name: &str,
    data: &CurvatureSamples<'_>,
    ranges: &[[f64; 2]],
    limits: &FairnessLimits,
    curved: bool,
) -> Result<CurveFairness, BevelError> {
    let samples = data.ks.len();
    let length = if samples > 0 {
        data.ss[samples - 1]
    } else {
        0.0
    };
    if !(length > 0.0) {
        return Err(degenerate_geometry(
            "the curve has length",
            format!("{{\"name\":{}}}", fmt_json_str(name)),
            None,
        ));
    }
    let place = |k: usize| CurvePlace {
        t: data.ts[k],
        point: data.points[k],
    };
    let max_curvature = data
        .ks
        .iter()
        .copied()
        .fold(f64::NEG_INFINITY, f64::max)
        .max(0.0);
    // Curvature below 1% of the maximum is noise around a flat point, not a side.
    let floor = (1e-2 * max_curvature).max(1e-6 / length);
    // A traced line's scale is its curved part: a straight run beside a bend neither
    // dilutes nor inflates how narrow or abrupt the bend is.
    let mut scale = length;
    if curved {
        scale = 0.0;
        for k in 1..samples {
            if data.ks[k] > floor || data.ks[k - 1] > floor {
                scale += data.ss[k] - data.ss[k - 1];
            }
        }
    }
    let mut found: Vec<CurvePlace> = Vec::new();
    let mut last: Option<usize> = None;
    for k in 0..samples {
        if data.ks[k] <= floor {
            continue;
        }
        if let Some(prev) = last {
            if dot3(data.binormals[prev], data.binormals[k]) < 0.0 {
                // Exact match for JS `Math.round((last + k) / 2)` on non-negative integers.
                let mid = place((prev + k + 1) / 2);
                // A flip within 1% of an end is the end's own flat point, not an interior inflection.
                if mid.t > 0.01 && mid.t < 0.99 {
                    found.push(mid);
                }
            }
        }
        last = Some(k);
    }
    let mut used = vec![false; ranges.len()];
    let mut designed = Vec::new();
    let mut inflections = Vec::new();
    for pl in found {
        let matched = ranges
            .iter()
            .enumerate()
            .position(|(i, &[a, b])| !used[i] && a <= pl.t && pl.t <= b);
        match matched {
            None => inflections.push(pl),
            Some(r) => {
                used[r] = true;
                designed.push(pl);
            }
        }
    }
    let mut sorted = data.ks.to_vec();
    sorted.sort_by(|x, y| x.total_cmp(y));
    let median = sorted[samples >> 1];
    let spike_floor = limits.spike_ratio * median.max(1.0 / length);
    let mut spikes: Vec<CurveSpike> = Vec::new();
    for k in 1..(samples - 1) {
        let kv = data.ks[k];
        if !(kv > data.ks[k - 1] && kv >= data.ks[k + 1]) {
            continue;
        }
        let mut l = k;
        while l > 0 && data.ks[l - 1] <= data.ks[l] {
            l -= 1;
        }
        let mut r = k;
        while r < samples - 1 && data.ks[r + 1] <= data.ks[r] {
            r += 1;
        }
        let prominence = kv - data.ks[l].max(data.ks[r]);
        let width = data.ss[r] - data.ss[l];
        if prominence > spike_floor && width < scale / 5.0 {
            let pl = place(k);
            spikes.push(CurveSpike {
                t: pl.t,
                point: pl.point,
                curvature: kv,
                prominence,
            });
        }
    }
    // A ripple of any wavelength: three or more curvature maxima, each swinging the curvature
    // by more than the spike floor, though none need be narrow enough to be a spike alone.
    let maxima = swung_maxima(data.ks, spike_floor);
    if maxima.len() >= RIPPLE_PEAKS {
        for (k, swing) in maxima {
            if !spikes.iter().any(|x| x.t == data.ts[k]) {
                let pl = place(k);
                spikes.push(CurveSpike {
                    t: pl.t,
                    point: pl.point,
                    curvature: data.ks[k],
                    prominence: swing,
                });
            }
        }
    }
    let mut curvature_rate = 0.0_f64;
    let mut rate_index = 0usize;
    for k in 1..(samples - 1) {
        let ds = data.ss[k + 1] - data.ss[k - 1];
        if !(ds > 0.0) {
            continue;
        }
        let rate = (data.ks[k + 1] - data.ks[k - 1]).abs() / ds;
        if rate > curvature_rate {
            curvature_rate = rate;
            rate_index = k;
        }
    }
    let rate_ratio = if max_curvature * scale < 0.05 {
        0.0
    } else {
        (curvature_rate * scale) / max_curvature
    };
    let inflections_ok = limits
        .max_inflections
        .map_or(true, |max_inf| inflections.len() <= max_inf);
    let spikes_ok = !limits.enforce_spike || spikes.is_empty();
    let rate_ok = limits
        .max_rate
        .map_or(true, |max_rate| curvature_rate <= max_rate);
    let ratio_ok = limits
        .max_ratio
        .map_or(true, |max_ratio| rate_ratio <= max_ratio);
    let any_limit = limits.max_inflections.is_some()
        || limits.enforce_spike
        || limits.max_rate.is_some()
        || limits.max_ratio.is_some();
    let pass = any_limit.then_some(inflections_ok && spikes_ok && rate_ok && ratio_ok);
    Ok(CurveFairness {
        name: name.to_string(),
        length,
        max_curvature,
        inflections,
        designed,
        spikes,
        curvature_rate,
        rate_ratio,
        rate_at: place(rate_index),
        pass,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::construct::{interpolate, interpolate_grid};
    use crate::nurbs::eval::curve_point;
    use crate::nurbs::types::{InterpolateGridOptions, InterpolateOptions, Parametrization};
    use std::f64::consts::FRAC_1_SQRT_2;

    fn height_patch<F: Fn(f64, f64) -> f64>(
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        f: F,
        n: usize,
    ) -> NurbsSurface {
        let rows: Vec<Vec<P3>> = (0..n)
            .map(|i| {
                let x = x0 + (x1 - x0) * (i as f64) / ((n - 1) as f64);
                (0..n)
                    .map(|j| {
                        let y = y0 + (y1 - y0) * (j as f64) / ((n - 1) as f64);
                        [x, y, f(x, y)]
                    })
                    .collect()
            })
            .collect();
        interpolate_grid(
            &rows,
            &InterpolateGridOptions {
                degree_u: None,
                degree_v: None,
                parametrization: Some(Parametrization::Uniform),
            },
        )
        .unwrap()
    }

    fn through(points: &[P3]) -> NurbsCurve {
        interpolate(points, &InterpolateOptions::default()).unwrap()
    }

    #[test]
    fn isoparm_matches_rational_and_polynomial_surfaces_exactly() {
        // Rational cylinder: quadratic circle in u, linear in v.
        let h = FRAC_1_SQRT_2;
        let arc = [[1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        let w = [1.0, h, 1.0];
        let mut points = Vec::new();
        let mut weights = Vec::new();
        for i in 0..3 {
            points.push([arc[i][0], arc[i][1], 0.0]);
            points.push([arc[i][0], arc[i][1], 2.0]);
            weights.push(w[i]);
            weights.push(w[i]);
        }
        let cyl = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points,
            weights: Some(weights),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let iso_u = isoparm(&cyl, SurfaceDirection::U, 0.35);
        assert!(iso_u.weights.is_some());
        for k in 0..=10 {
            let t = k as f64 / 10.0;
            let p_iso = curve_point(&iso_u, t);
            let p_surf = surface_point(&cyl, t, 0.35);
            assert!(norm3(sub3(p_iso, p_surf)) < 1e-13);
        }
        let iso_v = isoparm(&cyl, SurfaceDirection::V, 0.5);
        for k in 0..=10 {
            let t = k as f64 / 10.0;
            let p_iso = curve_point(&iso_v, t);
            let p_surf = surface_point(&cyl, 0.5, t);
            assert!(norm3(sub3(p_iso, p_surf)) < 1e-13);
        }
    }

    #[test]
    fn closest_side_point_finds_exact_projection() {
        let s = height_patch(0.0, 2.0, -1.0, 1.0, |x, y| 0.1 * x * x + 0.2 * y * y, 4);
        let (u, v) = side_parameters(&s, PatchSide::U1, 0.73);
        let p = surface_point(&s, u, v);
        let hit = closest_side_point(&s, PatchSide::U1, [p[0] + 0.05, p[1], p[2]]);
        assert!((hit.f - 0.73).abs() < 1e-3);
        assert!(hit.distance <= 0.05 + 1e-12);

        let exact = closest_side_point(&s, PatchSide::U1, p);
        assert!((exact.f - 0.73).abs() < 1e-11);
        assert!(exact.distance < 1e-12);
    }

    #[test]
    fn measure_edge_and_measure_edge_to_detect_g0_g1_g2_and_g3() {
        // Two halves of the same smooth cubic paraboloid: G3 continuous across x = 0.
        let left = height_patch(-1.0, 0.0, -1.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4);
        let right = height_patch(0.0, 1.0, -1.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4);
        let smooth = measure_edge(&left, PatchSide::U1, &right, PatchSide::U0, Some(32)).unwrap();
        assert_eq!(smooth.samples, 32);
        assert!(smooth.gap < 1e-12);
        assert!(smooth.angle < 1e-9);
        assert!(smooth.curvature < 1e-9);
        assert!(smooth.rate < 1e-4);

        // Creased neighbour: G0 continuous, ~16.7 deg kink.
        let flat = height_patch(-1.0, 0.0, -1.0, 1.0, |_, _| 0.0, 4);
        let sloped = height_patch(0.0, 1.0, -1.0, 1.0, |x, _| -0.3 * x, 4);
        let kinked = measure_edge(&flat, PatchSide::U1, &sloped, PatchSide::U0, Some(16)).unwrap();
        assert!(kinked.gap < 1e-12);
        assert!((kinked.angle - (0.3_f64.atan() * DEGREES)).abs() < 1e-6);

        // Multi-target split right side: y in [-1, 0] and [0, 1].
        let right_lo = height_patch(0.0, 1.0, -1.0, 0.0, |x, y| 0.2 * (x * x + y * y), 4);
        let right_hi = height_patch(0.0, 1.0, 0.0, 1.0, |x, y| 0.2 * (x * x + y * y), 4);
        let multi = measure_edge_to(
            &left,
            PatchSide::U1,
            &[
                EdgeTarget {
                    surface: &right_lo,
                    side: PatchSide::U0,
                },
                EdgeTarget {
                    surface: &right_hi,
                    side: PatchSide::U0,
                },
            ],
            Some(32),
        )
        .unwrap();
        assert!(multi.gap < 1e-12);
        assert!(multi.angle < 1e-8);
        assert!(multi.curvature < 1e-8);

        // Invalid sample count returns model-invalid-argument.
        let bad = measure_edge(&left, PatchSide::U1, &right, PatchSide::U0, Some(1));
        assert_eq!(bad.unwrap_err().code, "model-invalid-argument");
    }

    #[test]
    fn inflection_ranges_validates_bounds() {
        let curve = through(&[[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]]);
        let good = FeatureLine {
            name: "s".to_string(),
            curve: curve.clone(),
            continuity: None,
            inflections: Some(vec![[0.2, 0.6], [0.7, 0.9]]),
        };
        assert_eq!(inflection_ranges(&good).unwrap().len(), 2);

        let bad = FeatureLine {
            name: "bad".to_string(),
            curve,
            continuity: None,
            inflections: Some(vec![[0.6, 0.4]]),
        };
        assert_eq!(inflection_ranges(&bad).unwrap_err().code, "model-invalid-argument");
    }

    #[test]
    fn curve_fairness_passes_fair_arc_and_catches_inflections_spikes_and_rate() {
        let arc_pts: Vec<P3> = (0..6)
            .map(|i| {
                let a = (i as f64 / 5.0) * 1.2;
                [2.0 * a.sin(), 0.0, 2.0 * (1.0 - a.cos())]
            })
            .collect();
        let fair_line = FeatureLine {
            name: "arc".to_string(),
            curve: through(&arc_pts),
            continuity: None,
            inflections: None,
        };
        let r = curve_fairness(&fair_line, &FairnessOptions::default()).unwrap();
        assert_eq!(r.pass, None);
        assert!(r.inflections.is_empty());
        assert!(r.spikes.is_empty());
        assert!(r.rate_ratio < 2.0);

        // S-curve with one inflection: returns factual measurement (pass = None) when no limit is set,
        // fails when max_inflections = 0 is explicitly requested, and passes when range declared.
        let s_pts: Vec<P3> = (0..9)
            .map(|i| {
                let x = -1.0 + 2.0 * (i as f64) / 8.0;
                [x, 0.0, 0.2 * x * x * x]
            })
            .collect();
        let s_curve = through(&s_pts);
        let undeclared = FeatureLine {
            name: "s".to_string(),
            curve: s_curve.clone(),
            continuity: None,
            inflections: None,
        };
        let rs_unbounded = curve_fairness(&undeclared, &FairnessOptions::default()).unwrap();
        assert_eq!(rs_unbounded.pass, None);
        assert_eq!(rs_unbounded.inflections.len(), 1);
        assert!(rs_unbounded.designed.is_empty());

        let rs = curve_fairness(
            &undeclared,
            &FairnessOptions {
                max_inflections: Some(0),
                ..FairnessOptions::default()
            },
        )
        .unwrap();
        assert_eq!(rs.pass, Some(false));
        assert_eq!(rs.inflections.len(), 1);
        assert!(rs.designed.is_empty());

        let declared = FeatureLine {
            name: "s".to_string(),
            curve: s_curve,
            continuity: None,
            inflections: Some(vec![[0.35, 0.65]]),
        };
        let rd = curve_fairness(
            &declared,
            &FairnessOptions {
                max_inflections: Some(0),
                ..FairnessOptions::default()
            },
        )
        .unwrap();
        assert_eq!(rd.pass, Some(true));
        assert!(rd.inflections.is_empty());
        assert_eq!(rd.designed.len(), 1);

        // Local bump produces a spike; returns pass = None when unbounded and fails only when caller requests spike checking.
        let dense_arc: Vec<P3> = (0..20)
            .map(|i| {
                let a = (i as f64 / 19.0) * 1.2;
                [2.0 * a.sin(), 0.0, 2.0 * (1.0 - a.cos())]
            })
            .collect();
        let mut bumped = through(&dense_arc);
        bumped.points[10][2] -= 0.003;
        let rb_measure = curve_fairness(
            &FeatureLine {
                name: "bumped".to_string(),
                curve: bumped.clone(),
                continuity: None,
                inflections: None,
            },
            &FairnessOptions::default(),
        )
        .unwrap();
        assert_eq!(rb_measure.pass, None);
        assert!(!rb_measure.spikes.is_empty());
        let rb = curve_fairness(
            &FeatureLine {
                name: "bumped".to_string(),
                curve: bumped,
                continuity: None,
                inflections: None,
            },
            &FairnessOptions {
                spike: Some(0.5),
                ..FairnessOptions::default()
            },
        )
        .unwrap();
        assert_eq!(rb.pass, Some(false));
        assert!(!rb.spikes.is_empty());

        // Quarter ellipse with tight max_curvature_rate fails rate check.
        let quarter_pts: Vec<P3> = (0..7)
            .map(|i| {
                let a = (i as f64 / 6.0) * (PI / 2.0);
                [2.0 * a.cos(), 0.0, 0.6 * a.sin()]
            })
            .collect();
        let rq = curve_fairness(
            &FeatureLine {
                name: "quarter".to_string(),
                curve: through(&quarter_pts),
                continuity: None,
                inflections: None,
            },
            &FairnessOptions {
                max_curvature_rate: Some(5.0),
                ..FairnessOptions::default()
            },
        )
        .unwrap();
        assert_eq!(rq.pass, Some(false));
        assert!(rq.curvature_rate > 5.0);
    }
}
