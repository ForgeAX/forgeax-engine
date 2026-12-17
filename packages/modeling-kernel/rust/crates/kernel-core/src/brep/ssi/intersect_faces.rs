//! Top-level surface-surface intersection entrypoint (`intersect_faces`) and multi-branch
//! tracer (`trace_all`), matching `src/brep/ssi/intersect-faces.ts`.

use crate::brep::ssi::hull::{clip_to_box, Cover};
use crate::brep::ssi::implicit::{implicit_problem, implicit_seeds, SeedSet};
use crate::brep::ssi::march_fit::{fit_branch, march, with_samples, MarchControl};
use crate::brep::ssi::nurbs_nurbs::{nurbs_nurbs_problem, nurbs_nurbs_seeds};
use crate::brep::ssi::side::{analytic_side, nurbs_side};
use crate::brep::ssi::types::{
    ParamBox, Problem, SsiBranch, SsiEnd, SsiFace, SsiIssue, SsiOptions, SsiReason, SsiResult,
    SsiStats, SsiStatus,
};
use crate::brep::surfaces::frame_defect;
use crate::brep::types::{brep_fail, BrepDetailCode, Surface};
use crate::brep::vec::{dist3, HALF_PI, P3};
use crate::nurbs::basis::{check_surface, surface_domain};
use crate::nurbs::types::NurbsSurface;
use crate::ops::bevel_full::BevelError;

pub const DEFAULT_TOL: f64 = 1e-7;
pub const DEFAULT_MIN_ANGLE: f64 = 1e-3;
pub const DEFAULT_SEED_RESOLUTION: f64 = 1.0 / 512.0;
pub const DEFAULT_SAG: f64 = 2e-6;
pub const DEFAULT_MAX_STEPS: usize = 200_000;

/// Validated, fully resolved SSI options.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedOptions {
    pub tol: f64,
    pub min_angle: f64,
    pub seed_resolution: f64,
    pub sag: f64,
    pub max_steps: usize,
}

impl Default for ResolvedOptions {
    fn default() -> Self {
        Self {
            tol: DEFAULT_TOL,
            min_angle: DEFAULT_MIN_ANGLE,
            seed_resolution: DEFAULT_SEED_RESOLUTION,
            sag: DEFAULT_SAG,
            max_steps: DEFAULT_MAX_STEPS,
        }
    }
}

fn read_options(o: Option<&SsiOptions>) -> Result<ResolvedOptions, &'static str> {
    let mut r = ResolvedOptions::default();
    if let Some(opt) = o {
        if let Some(v) = opt.tol {
            if !v.is_finite() || v <= 0.0 {
                return Err("tol");
            }
            r.tol = v;
        }
        if let Some(v) = opt.min_angle {
            if !v.is_finite() || v <= 0.0 {
                return Err("minAngle");
            }
            r.min_angle = v;
        }
        if let Some(v) = opt.seed_resolution {
            if !v.is_finite() || v <= 0.0 {
                return Err("seedResolution");
            }
            r.seed_resolution = v;
        }
        if let Some(v) = opt.sag {
            if !v.is_finite() || v <= 0.0 {
                return Err("sag");
            }
            r.sag = v;
        }
        if let Some(v) = opt.max_steps {
            if v == 0 {
                return Err("maxSteps");
            }
            r.max_steps = v;
        }
    }
    if r.tol < 1e-9 {
        return Err("tol");
    }
    if r.min_angle >= 1.0 || r.seed_resolution >= 1.0 || r.sag >= 1.0 {
        return Err("range");
    }
    Ok(r)
}

fn box_error(face: &SsiFace) -> Option<&'static str> {
    let b = face.bounds?;
    let pair_ok = |x: [f64; 2]| x[0].is_finite() && x[1].is_finite() && x[0] < x[1];
    if !pair_ok(b[0]) || !pair_ok(b[1]) {
        return Some("bounds");
    }
    if let Surface::Nurbs(ns) = &face.surface {
        let ((u0, u1), (v0, v1)) = surface_domain(ns);
        if b[0][0] < u0 || b[0][1] > u1 || b[1][0] < v0 || b[1][1] > v1 {
            return Some("bounds-outside-domain");
        }
    }
    None
}

fn face_error(face: &SsiFace) -> Option<&'static str> {
    match &face.surface {
        Surface::Nurbs(ns) => {
            if check_surface(ns).is_err() {
                return Some("nurbs-surface");
            }
        }
        Surface::Plane { frame } => {
            if let Some(d) = frame_defect(frame) {
                return Some(d);
            }
        }
        Surface::Cylinder { frame, radius } | Surface::Sphere { frame, radius } => {
            if let Some(d) = frame_defect(frame) {
                return Some(d);
            }
            if !(radius.is_finite() && *radius > 0.0) {
                return Some("radius");
            }
        }
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => {
            if let Some(d) = frame_defect(frame) {
                return Some(d);
            }
            if !(radius.is_finite()
                && *radius >= 0.0
                && half_angle.is_finite()
                && half_angle.abs() > 0.0
                && half_angle.abs() < HALF_PI)
            {
                return Some("cone-parameters");
            }
        }
        Surface::Torus {
            frame,
            major,
            minor,
        } => {
            if let Some(d) = frame_defect(frame) {
                return Some(d);
            }
            if !(major.is_finite() && *major > 0.0 && minor.is_finite() && *minor > 0.0) {
                return Some("torus-parameters");
            }
        }
    }
    box_error(face)
}

fn swap_branch(mut b: SsiBranch) -> SsiBranch {
    std::mem::swap(&mut b.uv_a, &mut b.uv_b);
    std::mem::swap(&mut b.on_a, &mut b.on_b);
    b
}

fn diagonal_of(points: &[P3]) -> f64 {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &p in points {
        for k in 0..3 {
            if p[k] < lo[k] {
                lo[k] = p[k];
            }
            if p[k] > hi[k] {
                hi[k] = p[k];
            }
        }
    }
    dist3(lo, hi)
}

/// March every seed not already on a traced branch; fit each branch; collect every stop as an issue.
pub fn trace_all<P: Problem>(
    problem: &P,
    seeds: &SeedSet,
    scale: f64,
    o: ResolvedOptions,
) -> SsiResult {
    let sag = o.sag * scale;
    let mut control = MarchControl {
        h_max: scale / 40.0,
        h_min: 1e-7 * scale,
        sag,
        min_angle: o.min_angle,
        budget_left: o.max_steps,
    };
    let resolution = o.seed_resolution * scale;
    let mut cover = Cover::new(
        resolution.max(64.0 * sag),
        2.0 * sag + 10.0 * problem.pt_tol(),
    );
    let mut touched = Cover::new(resolution, 4.0 * resolution);
    let mut branches: Vec<SsiBranch> = Vec::new();
    let mut issues: Vec<SsiIssue> = Vec::new();
    let mut push_issue = |reason: SsiReason, point: Option<P3>, branch: Option<usize>| {
        issues.push(SsiIssue {
            code: "model-partial",
            reason,
            point,
            branch,
        });
    };
    if seeds.truncated {
        push_issue(SsiReason::SsiSeedBudget, None, None);
    }
    let mut steps = 0usize;
    for seed in &seeds.seeds {
        let p = problem.point(seed);
        if cover.covers(p) || touched.covers(p) {
            continue;
        }
        let l = problem.local(seed);
        if l.as_ref().is_none_or(|loc| loc.sin < o.min_angle) {
            let reason = if l.is_none() {
                SsiReason::SsiSingular
            } else {
                SsiReason::SsiTangentContact
            };
            push_issue(reason, Some(p), None);
            touched.add(&[p], false);
            continue;
        }
        if control.budget_left == 0 {
            push_issue(SsiReason::SsiStepLimit, Some(p), None);
            break;
        }
        let before = control.budget_left;
        let t = march(problem, seed, &mut control);
        steps += before - control.budget_left;
        cover.add(&t.points, t.closed);
        let index = branches.len();
        for (k, &end) in t.ends.iter().enumerate() {
            if end == SsiEnd::Closed || end == SsiEnd::Boundary {
                continue;
            }
            let at = if k == 0 {
                t.points.first().copied()
            } else {
                t.points.last().copied()
            };
            let reason = match end {
                SsiEnd::NearTangent => SsiReason::SsiNearTangent,
                SsiEnd::Singular => SsiReason::SsiSingular,
                SsiEnd::StepLimit => SsiReason::SsiStepLimit,
                SsiEnd::Closed | SsiEnd::Boundary => unreachable!(),
            };
            push_issue(reason, at, Some(index));
            if let Some(pt) = at {
                touched.add(&[pt], false);
            }
        }
        if t.points.len() < 2 {
            continue;
        }
        let samples = with_samples(problem, t.xs, t.closed, t.kinks);
        let Some(fitted) = fit_branch(problem, &samples, o.tol) else {
            push_issue(SsiReason::SsiFitTolerance, Some(p), Some(index));
            continue;
        };
        if !fitted.ok {
            push_issue(SsiReason::SsiFitTolerance, Some(p), Some(index));
        }
        branches.push(SsiBranch {
            closed: t.closed,
            points: samples.points,
            uv_a: samples.uv_a,
            uv_b: samples.uv_b,
            curve: fitted.fit.curve,
            on_a: fitted.fit.on_a,
            on_b: fitted.fit.on_b,
            bound: fitted.fit.bound,
            ends: t.ends,
        });
    }
    let status = if issues.is_empty() {
        SsiStatus::Ok
    } else {
        SsiStatus::Partial
    };
    SsiResult {
        status,
        branches,
        issues,
        stats: SsiStats {
            leaves: seeds.leaves,
            seeds: seeds.seeds.len(),
            steps,
        },
    }
}

fn nurbs_nurbs(
    fa: &NurbsSurface,
    bounds_a: Option<ParamBox>,
    fb: &NurbsSurface,
    bounds_b: Option<ParamBox>,
    o: ResolvedOptions,
) -> Result<SsiResult, BevelError> {
    let a = nurbs_side(fa, bounds_a);
    let b = nurbs_side(fb, bounds_b);
    let ca = clip_to_box(&a.surface, a.box_);
    let cb = clip_to_box(&b.surface, b.box_);
    let scale = match (ca.as_ref(), cb.as_ref()) {
        (Some(sa), Some(sb)) => diagonal_of(&sa.points).max(diagonal_of(&sb.points)),
        _ => 0.0,
    };
    if !(scale > 0.0) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "NURBS faces of positive extent",
            Some("\"reason\":\"degenerate-face\""),
        );
    }
    let problem = nurbs_nurbs_problem(a, b, o.tol / 100.0);
    let seeds = nurbs_nurbs_seeds(&problem.a, &problem.b, &problem, o.seed_resolution * scale);
    Ok(trace_all(&problem, &seeds, scale, o))
}

fn nurbs_analytic(
    surface: &NurbsSurface,
    bounds_a: Option<ParamBox>,
    b: &Surface,
    bounds_b: Option<ParamBox>,
    o: ResolvedOptions,
) -> Result<SsiResult, BevelError> {
    let side = match analytic_side(b, bounds_b) {
        Ok(s) => s,
        Err(dir) => {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "an analytic face bounded in every infinite direction",
                Some(&format!("\"reason\":\"unbounded-face\",\"direction\":\"{dir}\"")),
            );
        }
    };
    let a = nurbs_side(surface, bounds_a);
    let clipped = clip_to_box(&a.surface, a.box_);
    let scale = clipped.as_ref().map_or(0.0, |c| diagonal_of(&c.points));
    if !(scale > 0.0) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a NURBS face of positive extent",
            Some("\"reason\":\"degenerate-face\""),
        );
    }
    let problem = implicit_problem(a, side, o.tol / 100.0);
    let seeds = implicit_seeds(&problem.a, &problem.b, &problem, o.seed_resolution * scale);
    Ok(trace_all(&problem, &seeds, scale, o))
}

/// Intersection curves of two untrimmed faces where at least one is NURBS, by subdivision seeding and
/// marching along `n1 x n2` with Newton correction to `tol / 100`. Each branch carries its marched
/// points, a cubic fit and the `(u, v)` pcurves on both faces with a measured receipt `bound <= tol`.
/// Tangent and near-tangent contacts, singular points and exhausted budgets make the result
/// `partial` with an issue; nothing is dropped silently.
pub fn intersect_faces(
    fa: &SsiFace,
    fb: &SsiFace,
    options: Option<&SsiOptions>,
) -> Result<SsiResult, BevelError> {
    let o = match read_options(options) {
        Ok(r) => r,
        Err(key) => {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "tol >= 1e-9 and positive finite options below 1",
                Some(&format!("\"reason\":\"options\",\"option\":\"{key}\"")),
            );
        }
    };
    for (name, face) in [("a", fa), ("b", fb)] {
        if let Some(why) = face_error(face) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a valid face",
                Some(&format!("\"face\":\"{name}\",\"reason\":\"{why}\"")),
            );
        }
    }
    match (&fa.surface, &fb.surface) {
        (Surface::Nurbs(na), Surface::Nurbs(nb)) => nurbs_nurbs(na, fa.bounds, nb, fb.bounds, o),
        (Surface::Nurbs(na), b) => nurbs_analytic(na, fa.bounds, b, fb.bounds, o),
        (a, Surface::Nurbs(nb)) => {
            let mut res = nurbs_analytic(nb, fb.bounds, a, fa.bounds, o)?;
            res.branches = res.branches.into_iter().map(swap_branch).collect();
            Ok(res)
        }
        _ => Ok(SsiResult {
            status: SsiStatus::Partial,
            branches: Vec::new(),
            issues: vec![SsiIssue {
                code: "model-partial",
                reason: SsiReason::SsiPairUnsupported,
                point: None,
                branch: None,
            }],
            stats: SsiStats {
                leaves: 0,
                seeds: 0,
                steps: 0,
            },
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ssi::march_fit::SSI_BOUND_SAFETY;
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::vec::{dist3, TWO_PI};
    use crate::dmath::{cos, hypot2, hypot3, sin};
    use crate::nurbs::eval::curve_point;
    use std::f64::consts::FRAC_1_SQRT_2;

    /// Bilinear NURBS patch over corners `c00, c01 (v), c10 (u), c11`.
    fn bilinear_nurbs(c00: P3, c01: P3, c10: P3, c11: P3) -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![c00, c01, c10, c11],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    /// Exact rational NURBS cylinder of `radius`, axis along Z from `z0` to `z1` (periodic seam in `u`).
    fn rational_cylinder_nurbs(radius: f64, z0: f64, z1: f64) -> NurbsSurface {
        let h = FRAC_1_SQRT_2;
        let ring: [(f64, f64, f64); 9] = [
            (1.0, 0.0, 1.0),
            (1.0, 1.0, h),
            (0.0, 1.0, 1.0),
            (-1.0, 1.0, h),
            (-1.0, 0.0, 1.0),
            (-1.0, -1.0, h),
            (0.0, -1.0, 1.0),
            (1.0, -1.0, h),
            (1.0, 0.0, 1.0),
        ];
        let mut points = Vec::with_capacity(18);
        let mut weights = Vec::with_capacity(18);
        for &(x, y, w) in &ring {
            points.push([radius * x, radius * y, z0]);
            points.push([radius * x, radius * y, z1]);
            weights.push(w);
            weights.push(w);
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 9,
            nv: 2,
            points,
            weights: Some(weights),
            knots_u: vec![
                0.0, 0.0, 0.0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1.0, 1.0, 1.0,
            ],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    /// Exact rational NURBS sphere of `radius` centered at `center` (periodic in `u`).
    fn rational_sphere_nurbs(center: P3, radius: f64) -> NurbsSurface {
        let h = FRAC_1_SQRT_2;
        let ring: [(f64, f64, f64); 9] = [
            (1.0, 0.0, 1.0),
            (1.0, 1.0, h),
            (0.0, 1.0, 1.0),
            (-1.0, 1.0, h),
            (-1.0, 0.0, 1.0),
            (-1.0, -1.0, h),
            (0.0, -1.0, 1.0),
            (1.0, -1.0, h),
            (1.0, 0.0, 1.0),
        ];
        // Meridian from south pole (v=0) to north pole (v=1): 5 quadratic points.
        let meridian: [(f64, f64, f64); 5] = [
            (0.0, -1.0, 1.0),
            (1.0, -1.0, h),
            (1.0, 0.0, 1.0),
            (1.0, 1.0, h),
            (0.0, 1.0, 1.0),
        ];
        let mut points = Vec::with_capacity(9 * 5);
        let mut weights = Vec::with_capacity(9 * 5);
        for &(cx, cy, wu) in &ring {
            for &(mr, mz, wv) in &meridian {
                points.push([
                    center[0] + radius * mr * cx,
                    center[1] + radius * mr * cy,
                    center[2] + radius * mz,
                ]);
                weights.push(wu * wv);
            }
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 9,
            nv: 5,
            points,
            weights: Some(weights),
            knots_u: vec![
                0.0, 0.0, 0.0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1.0, 1.0, 1.0,
            ],
            knots_v: vec![0.0, 0.0, 0.0, 0.5, 0.5, 1.0, 1.0, 1.0],
        }
    }

    /// Bicubic parabolic dome `z = height * (1 - x^2/4 - y^2/4)` over `[-2, 2]^2`.
    fn parabolic_dome_nurbs(height: f64) -> NurbsSurface {
        // Quadratic Bezier in u and v represents `z = h*(1 - x^2/4 - y^2/4)` exactly!
        // For x in [-2, 2]: control points at x = -2, 0, 2 give x(u) = -2 + 4u;
        // 1 - x^2/4 has Bernstein coeffs [0, 2, 0] -> wait: (1-u)^2*0 + 2u(1-u)*2 + u^2*0 = 4u(1-u) = 1 - (2u-1)^2!
        // Sum in u and v: z(u,v) = height * (4u(1-u) + 4v(1-v) - 1) = height * (1 - x^2/4 - y^2/4).
        let xs = [-2.0, 0.0, 2.0];
        let ys = [-2.0, 0.0, 2.0];
        let bu = [0.0, 2.0, 0.0];
        let bv = [0.0, 2.0, 0.0];
        let mut points = Vec::with_capacity(9);
        for i in 0..3 {
            for j in 0..3 {
                points.push([xs[i], ys[j], height * (bu[i] + bv[j] - 1.0)]);
            }
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    fn verify_pcurves_and_bound(
        fa: &SsiFace,
        fb: &SsiFace,
        branch: &SsiBranch,
        tol: f64,
        sync_tol: f64,
    ) {
        assert!(
            branch.bound <= tol * SSI_BOUND_SAFETY,
            "bound={} exceeded tol*safety={}",
            branch.bound,
            tol * SSI_BOUND_SAFETY
        );
        assert!(branch.bound <= tol, "bound={} exceeded tol={}", branch.bound, tol);
        for i in 0..=64 {
            let t = (i as f64) / 64.0;
            let c = curve_point(&branch.curve, t);
            let uva = curve_point(&branch.on_a, t);
            let uvb = curve_point(&branch.on_b, t);
            let pa = eval_wrapped(&fa.surface, uva[0], uva[1]);
            let pb = eval_wrapped(&fb.surface, uvb[0], uvb[1]);
            assert!(
                dist3(c, pa) <= sync_tol,
                "pcurve A mismatch at t={t}: dist={}",
                dist3(c, pa)
            );
            assert!(
                dist3(c, pb) <= sync_tol,
                "pcurve B mismatch at t={t}: dist={}",
                dist3(c, pb)
            );
        }
    }

    fn eval_wrapped(s: &Surface, u: f64, v: f64) -> P3 {
        if let Surface::Nurbs(ns) = s {
            let side = nurbs_side(ns, None);
            side.jet(u, v).p
        } else {
            surface_point(s, u, v)
        }
    }

    #[test]
    fn nurbs_plane_open_closed_and_seam_crossing() {
        // 1) Closed loop crossing periodic seam of rational NURBS cylinder cut by oblique plane.
        let cyl_face = SsiFace {
            surface: Surface::Nurbs(rational_cylinder_nurbs(1.5, -3.0, 3.0)),
            bounds: None,
        };
        let oblique_plane = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 0.2], [0.3, -0.2, 1.0], None),
            },
            bounds: Some([[-5.0, 5.0], [-5.0, 5.0]]),
        };
        let res = intersect_faces(&cyl_face, &oblique_plane, None).expect("ok");
        assert_eq!(res.status, SsiStatus::Ok);
        assert!(res.issues.is_empty());
        assert_eq!(res.branches.len(), 1);
        let br = &res.branches[0];
        assert!(br.closed);
        assert_eq!(br.ends, [SsiEnd::Closed, SsiEnd::Closed]);
        verify_pcurves_and_bound(&cyl_face, &oblique_plane, br, DEFAULT_TOL, 5.0 * DEFAULT_TOL);
        // Verify seam crossing: u spans ~1 full period continuously without jumping.
        let u_span = (br.uv_a.last().unwrap()[0] - br.uv_a[0][0]).abs();
        assert!(u_span > 0.7, "expected continuous u traversal around seam, got {u_span}");

        // 2) Open branch: parabolic dome cut by vertical plane x = 0.5.
        let dome = SsiFace {
            surface: Surface::Nurbs(parabolic_dome_nurbs(1.5)),
            bounds: None,
        };
        let vplane = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.5, 0.0, 0.0], [1.0, 0.0, 0.0], None),
            },
            bounds: Some([[-5.0, 5.0], [-5.0, 5.0]]),
        };
        let res_open = intersect_faces(&dome, &vplane, None).expect("ok");
        assert_eq!(res_open.status, SsiStatus::Ok);
        assert_eq!(res_open.branches.len(), 1);
        assert!(!res_open.branches[0].closed);
        assert_eq!(res_open.branches[0].ends, [SsiEnd::Boundary, SsiEnd::Boundary]);
        verify_pcurves_and_bound(
            &dome,
            &vplane,
            &res_open.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );
        for &p in &res_open.branches[0].points {
            assert!((p[0] - 0.5).abs() <= 1e-8);
        }

        // 3) Disjoint plane returns empty ok result.
        let far_plane = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 10.0], [0.0, 0.0, 1.0], None),
            },
            bounds: Some([[-5.0, 5.0], [-5.0, 5.0]]),
        };
        let res_far = intersect_faces(&dome, &far_plane, None).expect("ok");
        assert_eq!(res_far.status, SsiStatus::Ok);
        assert!(res_far.branches.is_empty());
        assert!(res_far.issues.is_empty());
    }

    #[test]
    fn nurbs_cylinder_sphere_cone_torus_and_symmetry() {
        let dome = SsiFace {
            surface: Surface::Nurbs(parabolic_dome_nurbs(2.0)),
            bounds: None,
        };

        // NURBS x Cylinder: vertical cylinder of radius 0.9 cuts the dome in 1 closed loop.
        let cyl = SsiFace {
            surface: Surface::Cylinder {
                frame: make_frame([0.2, -0.1, 0.0], [0.0, 0.0, 1.0], None),
                radius: 0.9,
            },
            bounds: Some([[0.0, TWO_PI], [-5.0, 5.0]]),
        };
        let r_cyl = intersect_faces(&dome, &cyl, None).expect("ok");
        assert_eq!(r_cyl.status, SsiStatus::Ok);
        assert_eq!(r_cyl.branches.len(), 1);
        assert!(r_cyl.branches[0].closed);
        verify_pcurves_and_bound(&dome, &cyl, &r_cyl.branches[0], DEFAULT_TOL, 5.0 * DEFAULT_TOL);

        // Symmetry check: swapping face A and face B swaps pcurves/uvs cleanly.
        let r_cyl_swapped = intersect_faces(&cyl, &dome, None).expect("ok");
        assert_eq!(r_cyl_swapped.status, SsiStatus::Ok);
        assert_eq!(r_cyl_swapped.branches.len(), 1);
        assert_eq!(r_cyl_swapped.branches[0].uv_b[0], r_cyl.branches[0].uv_a[0]);
        assert_eq!(r_cyl_swapped.branches[0].uv_a[0], r_cyl.branches[0].uv_b[0]);
        verify_pcurves_and_bound(
            &cyl,
            &dome,
            &r_cyl_swapped.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );

        // NURBS x Sphere: sphere centered at [0, 0, 1.0] radius 1.2 cuts the dome in 1 closed loop.
        let sphere = SsiFace {
            surface: Surface::Sphere {
                frame: make_frame([0.0, 0.0, 1.0], [0.0, 0.0, 1.0], None),
                radius: 1.2,
            },
            bounds: None,
        };
        let r_sph = intersect_faces(&dome, &sphere, None).expect("ok");
        assert_eq!(r_sph.status, SsiStatus::Ok);
        assert_eq!(r_sph.branches.len(), 1);
        assert!(r_sph.branches[0].closed);
        verify_pcurves_and_bound(
            &dome,
            &sphere,
            &r_sph.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );
        for &p in &r_sph.branches[0].points {
            assert!((hypot3(p[0], p[1], p[2] - 1.0) - 1.2).abs() <= 1e-8);
        }

        // NURBS x Cone: upward-flaring cone centered at [0, 0, -1] cuts the dome in 1 closed loop.
        let cone = SsiFace {
            surface: Surface::Cone {
                frame: make_frame([0.0, 0.0, -1.0], [0.0, 0.0, 1.0], None),
                radius: 0.4,
                half_angle: 0.35,
            },
            bounds: Some([[0.0, TWO_PI], [-1.0, 6.0]]),
        };
        let r_cone = intersect_faces(&dome, &cone, None).expect("ok");
        assert_eq!(r_cone.status, SsiStatus::Ok);
        assert_eq!(r_cone.branches.len(), 1);
        assert!(r_cone.branches[0].closed);
        verify_pcurves_and_bound(
            &dome,
            &cone,
            &r_cone.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );
        let sa = sin(0.35);
        let ca = cos(0.35);
        for &p in &r_cone.branches[0].points {
            let f = (hypot2(p[0], p[1]) - 0.4) * ca - (p[2] + 1.0) * sa;
            assert!(f.abs() <= 1e-8, "cone residual={f}");
        }

        // NURBS x Torus: horizontal torus centered at [0, 0, 1.0] (major=1.2, minor=0.45) cuts the dome
        // through both its top and bottom tube surfaces, producing 2 concentric closed loops.
        let torus = SsiFace {
            surface: Surface::Torus {
                frame: make_frame([0.0, 0.0, 1.0], [0.0, 0.0, 1.0], None),
                major: 1.2,
                minor: 0.45,
            },
            bounds: None,
        };
        let r_tor = intersect_faces(&dome, &torus, None).expect("ok");
        assert_eq!(r_tor.status, SsiStatus::Ok);
        assert_eq!(r_tor.branches.len(), 2);
        for br in &r_tor.branches {
            assert!(br.closed);
            verify_pcurves_and_bound(&dome, &torus, br, DEFAULT_TOL, 5.0 * DEFAULT_TOL);
            for &p in &br.points {
                let f = hypot2(hypot2(p[0], p[1]) - 1.2, p[2] - 1.0) - 0.45;
                assert!(f.abs() <= 1e-8, "torus residual={f}");
            }
        }
    }

    #[test]
    fn nurbs_nurbs_open_closed_disjoint_and_symmetric() {
        let plate = SsiFace {
            surface: Surface::Nurbs(bilinear_nurbs(
                [-2.0, -2.0, 0.0],
                [2.0, -2.0, 0.0],
                [-2.0, 2.0, 0.0],
                [2.0, 2.0, 0.0],
            )),
            bounds: None,
        };
        let wall = SsiFace {
            surface: Surface::Nurbs(bilinear_nurbs(
                [0.0, -2.0, -1.0],
                [0.0, 2.0, -1.0],
                [0.0, -2.0, 1.0],
                [0.0, 2.0, 1.0],
            )),
            bounds: None,
        };

        let ab = intersect_faces(&plate, &wall, None).expect("ok");
        assert_eq!(ab.status, SsiStatus::Ok);
        assert!(ab.issues.is_empty());
        assert_eq!(ab.branches.len(), 1);
        assert!(!ab.branches[0].closed);
        verify_pcurves_and_bound(&plate, &wall, &ab.branches[0], DEFAULT_TOL, 5.0 * DEFAULT_TOL);
        for &p in &ab.branches[0].points {
            assert!(p[0].abs() <= 1e-7);
            assert!(p[2].abs() <= 1e-7);
        }

        // Disjoint NURBS x NURBS
        let above = SsiFace {
            surface: Surface::Nurbs(bilinear_nurbs(
                [0.0, -2.0, 2.0],
                [0.0, 2.0, 2.0],
                [0.0, -2.0, 4.0],
                [0.0, 2.0, 4.0],
            )),
            bounds: None,
        };
        let empty = intersect_faces(&plate, &above, None).expect("ok");
        assert_eq!(empty.status, SsiStatus::Ok);
        assert!(empty.branches.is_empty());
        assert!(empty.issues.is_empty());

        // Symmetric operand order
        let ba = intersect_faces(&wall, &plate, None).expect("ok");
        assert_eq!(ba.status, SsiStatus::Ok);
        assert_eq!(ba.branches.len(), 1);
        verify_pcurves_and_bound(&wall, &plate, &ba.branches[0], DEFAULT_TOL, 5.0 * DEFAULT_TOL);

        // Closed loop NURBS x NURBS: rational NURBS cylinder x horizontal bilinear plate.
        // Note: rational quadratic cylinder has C1-not-C2 parametric speed across double knots, so
        // geometric distance of curve & both pcurve images to both surfaces is <= tol while
        // tangential parameter slip is O(3e-5).
        let cyl = SsiFace {
            surface: Surface::Nurbs(rational_cylinder_nurbs(1.0, -2.0, 2.0)),
            bounds: None,
        };
        let cyl_plate = intersect_faces(&cyl, &plate, None).expect("ok");
        assert_eq!(cyl_plate.status, SsiStatus::Ok);
        assert_eq!(cyl_plate.branches.len(), 1);
        assert!(cyl_plate.branches[0].closed);
        let br = &cyl_plate.branches[0];
        verify_pcurves_and_bound(&cyl, &plate, br, DEFAULT_TOL, 1e-4);
        for i in 0..=64 {
            let t = (i as f64) / 64.0;
            for q in [
                curve_point(&br.curve, t),
                {
                    let uv = curve_point(&br.on_a, t);
                    eval_wrapped(&cyl.surface, uv[0], uv[1])
                },
                {
                    let uv = curve_point(&br.on_b, t);
                    eval_wrapped(&plate.surface, uv[0], uv[1])
                },
            ] {
                assert!((hypot2(q[0], q[1]) - 1.0).abs() <= DEFAULT_TOL);
                assert!(q[2].abs() <= DEFAULT_TOL);
            }
        }

        // Smooth curved NURBS x NURBS: parabolic dome x tilted bilinear NURBS plate -> 1 closed loop.
        let dome = SsiFace {
            surface: Surface::Nurbs(parabolic_dome_nurbs(2.0)),
            bounds: None,
        };
        let tilted = SsiFace {
            surface: Surface::Nurbs(bilinear_nurbs(
                [-2.5, -2.5, 0.7],
                [2.5, -2.5, 1.1],
                [-2.5, 2.5, 0.9],
                [2.5, 2.5, 1.3],
            )),
            bounds: None,
        };
        let dome_tilted = intersect_faces(&dome, &tilted, None).expect("ok");
        assert_eq!(dome_tilted.status, SsiStatus::Ok);
        assert_eq!(dome_tilted.branches.len(), 1);
        assert!(dome_tilted.branches[0].closed);
        verify_pcurves_and_bound(
            &dome,
            &tilted,
            &dome_tilted.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );
    }

    #[test]
    fn detects_kink_tangent_contact_step_limit_and_invalid_args() {
        // 1) Creased (C0) NURBS tent with full-multiplicity interior knot u = 0.5 cut by z = 0.5 plane.
        let tent = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [-2.0, -2.0, 0.0],
                [-2.0, 2.0, 0.0],
                [0.0, -2.0, 1.5],
                [0.0, 2.0, 1.5],
                [2.0, -2.0, 0.0],
                [2.0, 2.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.5, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let side = nurbs_side(&tent, None);
        assert_eq!(side.kinks.len(), 1);
        assert_eq!(side.kinks[0].dir, 0);
        assert!((side.kinks[0].value - 0.5).abs() < 1e-12);

        let tent_face = SsiFace {
            surface: Surface::Nurbs(tent),
            bounds: None,
        };
        let y_plane = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], None),
            },
            bounds: Some([[-4.0, 4.0], [-4.0, 4.0]]),
        };
        let r_kink = intersect_faces(&tent_face, &y_plane, None).expect("ok");
        assert_eq!(r_kink.status, SsiStatus::Ok);
        assert_eq!(r_kink.branches.len(), 1);
        verify_pcurves_and_bound(
            &tent_face,
            &y_plane,
            &r_kink.branches[0],
            DEFAULT_TOL,
            5.0 * DEFAULT_TOL,
        );
        // Must hit the exact ridge point [0, 0, 1.5] on the kink line!
        assert!(
            r_kink.branches[0]
                .points
                .iter()
                .any(|&p| dist3(p, [0.0, 0.0, 1.5]) < 1e-6),
            "expected kink ridge point [0, 0, 1.5] in marched points"
        );

        // 2) Tangent sphere-plane contact reports partial (never silent empty ok).
        let sphere_face = SsiFace {
            surface: Surface::Nurbs(rational_sphere_nurbs([0.0, 0.0, 0.0], 2.0)),
            bounds: None,
        };
        let tangent_plane = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 2.0], [0.0, 0.0, 1.0], None),
            },
            bounds: Some([[-5.0, 5.0], [-5.0, 5.0]]),
        };
        let r_tan = intersect_faces(&sphere_face, &tangent_plane, None).expect("ok");
        assert_eq!(r_tan.status, SsiStatus::Partial);
        assert!(!r_tan.issues.is_empty());
        assert!(r_tan.issues.iter().all(|i| i.code == "model-partial"));

        // 3) Tight step budget produces SsiStepLimit partial.
        let dome = SsiFace {
            surface: Surface::Nurbs(parabolic_dome_nurbs(2.0)),
            bounds: None,
        };
        let cyl = SsiFace {
            surface: Surface::Cylinder {
                frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
                radius: 0.9,
            },
            bounds: Some([[0.0, TWO_PI], [-5.0, 5.0]]),
        };
        let tight = SsiOptions {
            max_steps: Some(10),
            ..SsiOptions::default()
        };
        let r_budget = intersect_faces(&dome, &cyl, Some(&tight)).expect("ok");
        assert_eq!(r_budget.status, SsiStatus::Partial);
        assert!(r_budget
            .issues
            .iter()
            .any(|i| i.reason == SsiReason::SsiStepLimit));

        // 4) Analytic x Analytic returns partial with SsiPairUnsupported.
        let p_a = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            },
            bounds: Some([[-1.0, 1.0], [-1.0, 1.0]]),
        };
        let p_b = SsiFace {
            surface: Surface::Plane {
                frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], None),
            },
            bounds: Some([[-1.0, 1.0], [-1.0, 1.0]]),
        };
        let r_aa = intersect_faces(&p_a, &p_b, None).expect("ok");
        assert_eq!(r_aa.status, SsiStatus::Partial);
        assert_eq!(r_aa.issues[0].reason, SsiReason::SsiPairUnsupported);

        // 5) Malformed arguments return brep-bad-argument.
        let bad_tol = intersect_faces(
            &dome,
            &y_plane,
            Some(&SsiOptions {
                tol: Some(-1.0),
                ..SsiOptions::default()
            }),
        )
        .unwrap_err();
        assert!(bad_tol.detail_json.contains("brep-bad-argument"));

        let small_tol = intersect_faces(
            &dome,
            &y_plane,
            Some(&SsiOptions {
                tol: Some(1e-12),
                ..SsiOptions::default()
            }),
        )
        .unwrap_err();
        assert!(small_tol.detail_json.contains("\"option\":\"tol\""));

        let nan_sphere = SsiFace {
            surface: Surface::Sphere {
                frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
                radius: f64::NAN,
            },
            bounds: None,
        };
        assert!(intersect_faces(&dome, &nan_sphere, None)
            .unwrap_err()
            .detail_json
            .contains("brep-bad-argument"));

        let unbounded_cyl = SsiFace {
            surface: Surface::Cylinder {
                frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
                radius: 1.0,
            },
            bounds: None,
        };
        assert!(intersect_faces(&dome, &unbounded_cyl, None)
            .unwrap_err()
            .detail_json
            .contains("unbounded-face"));
    }
}
