//! Unified analytic + NURBS surface-surface intersection router, pcurve lifting,
//! receipt verification, and structured partial reporting, matching
//! `@forgeax/engine-modeling`'s `src/brep/intersect.ts`.

use crate::brep::curves::{curve_point, pcurve_for, pcurve_point};
use crate::brep::intersect_nurbs::{nurbs_analytic_section, nurbs_nurbs_section};
use crate::brep::intersect_plane::{plane_section, RawBranch};
use crate::brep::intersect_quadric::quadric_section;
use crate::brep::ssi::types::SsiReason;
use crate::brep::surfaces::{frame_defect, surface_domain, surface_inverse, surface_point};
use crate::brep::tolerance::TOL_FLOOR;
use crate::brep::types::{brep_fail, BrepDetailCode, Curve, PCurve, Surface};
use crate::brep::vec::{dist3, HALF_PI, P2, P3};
use crate::ops::bevel_full::BevelError;

pub use crate::brep::intersect_plane::IntersectionWindow;

pub const BOUND_SAFETY: f64 = 1.25;
const BOUND_FLOOR: f64 = 1e-12;
const LIFT_SAMPLES: usize = 512;
const CLOSED_SAMPLES: usize = 256;
const FITTED_SAMPLES: usize = 2048;
const PCURVE_SAMPLES: usize = 33;

/// Options for [`intersect_surfaces`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct IntersectOptions {
    pub window: Option<IntersectionWindow>,
    /// Identities carried by a partial result; default `[0, 1]`.
    pub ids: Option<[usize; 2]>,
}

/// A trim on one surface: a closed-form / NURBS [`PCurve`], or a lifted unwrap table when the pair has none.
#[derive(Debug, Clone, PartialEq)]
pub enum BranchPCurve {
    Exact(PCurve),
    Lifted {
        surface: Surface,
        curve: Curve,
        t0: f64,
        span: f64,
        u_period: f64,
        v_period: f64,
        us: Vec<f64>,
        vs: Vec<f64>,
    },
}

/// `ClosedForm`: a line, circle or ellipse lying on both surfaces by construction, every sample
/// within tolerance. `Bound`: a fitted curve; `bound` is the largest sampled distance from either
/// surface, widened by [`BOUND_SAFETY`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum IntersectionReceipt {
    ClosedForm,
    Bound { bound: f64 },
}

/// One traced intersection branch between two surfaces.
#[derive(Debug, Clone, PartialEq)]
pub struct IntersectionBranch {
    pub curve: Curve,
    pub t0: f64,
    pub t1: f64,
    pub closed: bool,
    pub on_a: BranchPCurve,
    pub on_b: BranchPCurve,
    pub receipt: IntersectionReceipt,
}

/// Closed subset of [`BrepDetailCode`] carried by [`IntersectionPartial`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum IntersectionPartialCode {
    SsiTangent,
    SsiCoincident,
    SsiUnsupported,
}

impl IntersectionPartialCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SsiTangent => "brep-ssi-tangent",
            Self::SsiCoincident => "brep-ssi-coincident",
            Self::SsiUnsupported => "brep-ssi-unsupported",
        }
    }

    pub const fn as_detail_code(self) -> BrepDetailCode {
        match self {
            Self::SsiTangent => BrepDetailCode::SsiTangent,
            Self::SsiCoincident => BrepDetailCode::SsiCoincident,
            Self::SsiUnsupported => BrepDetailCode::SsiUnsupported,
        }
    }
}

/// A pair the analytic or marched route does not trace as branches: never a silent drop.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IntersectionPartial {
    pub code: IntersectionPartialCode,
    pub surfaces: [usize; 2],
    /// Distance to the tangent or coincident configuration; `None` when none applies.
    pub gap: Option<f64>,
    pub contact: Option<P3>,
    /// The exact SSI stop reason behind a marched-route partial, when one was reported.
    pub reason: Option<SsiReason>,
}

/// Output of [`intersect_surfaces`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SurfaceIntersection {
    pub branches: Vec<IntersectionBranch>,
    pub partials: Vec<IntersectionPartial>,
}

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[inline]
fn shift_period(reference: f64, x: f64, period: f64) -> f64 {
    if period > 0.0 {
        x + period * js_round((reference - x) / period)
    } else {
        x
    }
}

/// Evaluate a [`BranchPCurve`] at curve parameter `t`.
pub fn branch_pcurve_point(p: &BranchPCurve, t: f64) -> P2 {
    match p {
        BranchPCurve::Exact(pc) => pcurve_point(pc, t),
        BranchPCurve::Lifted {
            surface,
            curve,
            t0,
            span,
            u_period,
            v_period,
            us,
            vs,
        } => {
            let inv = surface_inverse(surface, curve_point(curve, t));
            if us.is_empty() || vs.is_empty() {
                return [inv.u, inv.v];
            }
            let max_idx = us.len().min(vs.len()) - 1;
            let raw_idx = if *span == 0.0 {
                0.0
            } else {
                js_round(((t - *t0) / *span) * (LIFT_SAMPLES as f64))
            };
            let idx = if raw_idx <= 0.0 || !raw_idx.is_finite() {
                0
            } else {
                (raw_idx as usize).min(max_idx)
            };
            [
                shift_period(us[idx], inv.u, *u_period),
                shift_period(vs[idx], inv.v, *v_period),
            ]
        }
    }
}

fn surface_error(s: &Surface) -> Option<&'static str> {
    if matches!(s, Surface::Nurbs(_)) {
        return None;
    }
    let f = s.frame()?;
    if let Some(defect) = frame_defect(f) {
        return Some(defect);
    }
    match *s {
        Surface::Plane { .. } => None,
        Surface::Cylinder { radius, .. } | Surface::Sphere { radius, .. } => {
            if radius.is_finite() && radius > 0.0 {
                None
            } else {
                Some("radius")
            }
        }
        Surface::Cone {
            radius, half_angle, ..
        } => {
            if radius.is_finite()
                && radius >= 0.0
                && half_angle.is_finite()
                && half_angle.abs() > 0.0
                && half_angle.abs() < HALF_PI
            {
                None
            } else {
                Some("cone-parameters")
            }
        }
        Surface::Torus { major, minor, .. } => {
            if major.is_finite() && minor.is_finite() && minor > 0.0 && major > 0.0 {
                None
            } else {
                Some("torus-parameters")
            }
        }
        Surface::Nurbs(_) => None,
    }
}

fn sample_distance(
    curve: &Curve,
    t0: f64,
    t1: f64,
    n: usize,
    a: &Surface,
    b: &Surface,
) -> f64 {
    let mut worst = 0.0_f64;
    let nf = n as f64;
    for i in 0..=n {
        let p = curve_point(curve, t0 + ((t1 - t0) * (i as f64)) / nf);
        let da = surface_inverse(a, p).dist;
        let db = surface_inverse(b, p).dist;
        if da.is_nan() || db.is_nan() {
            return f64::NAN;
        }
        if da > worst {
            worst = da;
        }
        if db > worst {
            worst = db;
        }
    }
    worst
}

fn closed_pcurve(s: &Surface, raw: &RawBranch, tol: f64) -> Option<PCurve> {
    let pc = pcurve_for(s, &raw.curve, raw.t0, raw.t1).ok()?;
    for i in 0..PCURVE_SAMPLES {
        let t = raw.t0 + ((raw.t1 - raw.t0) * (i as f64)) / ((PCURVE_SAMPLES - 1) as f64);
        let uv = pcurve_point(&pc, t);
        if dist3(surface_point(s, uv[0], uv[1]), curve_point(&raw.curve, t)) > tol {
            return None;
        }
    }
    Some(pc)
}

/// Build a lifted pcurve unwrap table over `LIFT_SAMPLES` intervals for continuous evaluation
/// via [`branch_pcurve_point`].
fn lifted(s: &Surface, raw: &RawBranch) -> BranchPCurve {
    let dom = surface_domain(s);
    let span = raw.t1 - raw.t0;
    let mut us = Vec::with_capacity(LIFT_SAMPLES + 1);
    let mut vs = Vec::with_capacity(LIFT_SAMPLES + 1);
    for i in 0..=LIFT_SAMPLES {
        let inv = surface_inverse(
            s,
            curve_point(&raw.curve, raw.t0 + (span * (i as f64)) / (LIFT_SAMPLES as f64)),
        );
        if i == 0 {
            us.push(inv.u);
            vs.push(inv.v);
        } else {
            let prev_u = us[i - 1];
            let prev_v = vs[i - 1];
            us.push(shift_period(prev_u, inv.u, dom.u_period));
            vs.push(shift_period(prev_v, inv.v, dom.v_period));
        }
    }
    BranchPCurve::Lifted {
        surface: s.clone(),
        curve: raw.curve.clone(),
        t0: raw.t0,
        span,
        u_period: dom.u_period,
        v_period: dom.v_period,
        us,
        vs,
    }
}

fn window_error(w: Option<IntersectionWindow>) -> bool {
    let Some(w) = w else {
        return false;
    };
    !(w.c[0].is_finite()
        && w.c[1].is_finite()
        && w.c[2].is_finite()
        && w.r.is_finite()
        && w.r > 0.0)
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

/// Intersection of two surfaces (analytic-analytic in closed/Hermite form, NURBS-analytic and
/// NURBS-NURBS via marched SSI). Every unsupported pair and tangent or coincident contact returns
/// a partial with its code and surface ids rather than guessing. An unbounded branch needs
/// `options.window` and covers its ball.
pub fn intersect_surfaces(
    a: &Surface,
    b: &Surface,
    tol: f64,
    options: Option<&IntersectOptions>,
) -> Result<SurfaceIntersection, BevelError> {
    let window = options.and_then(|o| o.window);
    let ids = options.and_then(|o| o.ids).unwrap_or([0, 1]);
    if !tol.is_finite() || tol < TOL_FLOOR {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a finite tolerance >= 1e-9",
            Some(&format!("\"tol\":{}", fmt_json_f64(tol))),
        );
    }
    if window_error(window) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a window with a finite centre and radius > 0",
            None,
        );
    }
    for (name, s) in [("a", a), ("b", b)] {
        if let Some(why) = surface_error(s) {
            return brep_fail(
                BrepDetailCode::BadArgument,
                "a valid analytic surface",
                Some(&format!("\"surface\":\"{name}\",\"reason\":\"{why}\"")),
            );
        }
    }
    match (a, b) {
        (Surface::Nurbs(na), Surface::Nurbs(nb)) => {
            return nurbs_nurbs_section(na, nb, tol, ids);
        }
        (Surface::Nurbs(na), _) => {
            return nurbs_analytic_section(na, b, true, window, tol, ids);
        }
        (_, Surface::Nurbs(nb)) => {
            return nurbs_analytic_section(nb, a, false, window, tol, ids);
        }
        _ => {}
    }
    let section = match (a, b) {
        (Surface::Plane { .. }, _) => plane_section(a, b, tol, window)?,
        (_, Surface::Plane { .. }) => plane_section(b, a, tol, window)?,
        _ => quadric_section(a, b, tol, window)?,
    };
    if section.unsupported {
        return Ok(SurfaceIntersection {
            branches: Vec::new(),
            partials: vec![IntersectionPartial {
                code: IntersectionPartialCode::SsiUnsupported,
                surfaces: ids,
                gap: None,
                contact: None,
                reason: None,
            }],
        });
    }
    let mut branches = Vec::with_capacity(section.raws.len());
    let offset = section.offset.unwrap_or(0.0);
    for raw in section.raws {
        let fitted = matches!(raw.curve, Curve::Nurbs(_));
        let worst = sample_distance(
            &raw.curve,
            raw.t0,
            raw.t1,
            if fitted {
                FITTED_SAMPLES
            } else {
                CLOSED_SAMPLES
            },
            a,
            b,
        );
        let bound = (worst * BOUND_SAFETY).max(BOUND_FLOOR);
        if worst > tol {
            return brep_fail(
                BrepDetailCode::TolExceeded,
                "a section within tolerance of both surfaces",
                Some(&format!(
                    "\"curve\":\"{}\",\"deviation\":{},\"tol\":{}",
                    raw.curve.kind_str(),
                    fmt_json_f64(worst),
                    fmt_json_f64(tol),
                )),
            );
        }
        let on_a = closed_pcurve(a, &raw, tol)
            .map(BranchPCurve::Exact)
            .unwrap_or_else(|| lifted(a, &raw));
        let on_b = closed_pcurve(b, &raw, tol)
            .map(BranchPCurve::Exact)
            .unwrap_or_else(|| lifted(b, &raw));
        let receipt = if fitted || offset > 0.0 {
            IntersectionReceipt::Bound {
                bound: bound.max(offset),
            }
        } else {
            IntersectionReceipt::ClosedForm
        };
        branches.push(IntersectionBranch {
            curve: raw.curve,
            t0: raw.t0,
            t1: raw.t1,
            closed: raw.closed,
            on_a,
            on_b,
            receipt,
        });
    }
    let partials = section
        .touches
        .into_iter()
        .map(|t| {
            let code = match t.code {
                BrepDetailCode::SsiTangent => IntersectionPartialCode::SsiTangent,
                BrepDetailCode::SsiCoincident => IntersectionPartialCode::SsiCoincident,
                _ => IntersectionPartialCode::SsiUnsupported,
            };
            IntersectionPartial {
                code,
                surfaces: ids,
                gap: t.gap,
                contact: t.contact,
                reason: None,
            }
        })
        .collect();
    Ok(SurfaceIntersection { branches, partials })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::make_frame;
    use crate::brep::vec::PI;
    use crate::nurbs::types::NurbsSurface;

    const E1_TOL: f64 = 1e-6;

    fn world_plane(z: f64) -> Surface {
        Surface::Plane {
            frame: make_frame([0.0, 0.0, z], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        }
    }

    fn default_win() -> IntersectionWindow {
        IntersectionWindow {
            c: [0.0, 0.0, 0.0],
            r: 5.0,
        }
    }

    fn verify_branch_pcurves(a: &Surface, b: &Surface, br: &IntersectionBranch, tol: f64) {
        for (surf, pc) in [(a, &br.on_a), (b, &br.on_b)] {
            let mut prev: Option<P2> = None;
            for i in 0..=128 {
                let t = br.t0 + ((br.t1 - br.t0) * (i as f64)) / 128.0;
                let uv = branch_pcurve_point(pc, t);
                let sp = surface_point(surf, uv[0], uv[1]);
                let cp = curve_point(&br.curve, t);
                assert!(
                    dist3(sp, cp) <= tol,
                    "pcurve mismatch at t={t}: dist={}",
                    dist3(sp, cp)
                );
                if let Some(p_uv) = prev {
                    if !matches!(surf, Surface::Plane { .. }) {
                        assert!(
                            (uv[0] - p_uv[0]).abs() < PI,
                            "u jump across seam: {} -> {}",
                            p_uv[0],
                            uv[0]
                        );
                        assert!(
                            (uv[1] - p_uv[1]).abs() < PI,
                            "v jump across seam: {} -> {}",
                            p_uv[1],
                            uv[1]
                        );
                    }
                }
                prev = Some(uv);
            }
        }
    }

    #[test]
    fn plane_plane_and_operand_swap_and_validation() {
        let p1 = world_plane(0.0);
        let p2 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], Some([1.0, 0.0, 0.0])),
        };
        let opts = IntersectOptions {
            window: Some(default_win()),
            ids: Some([3, 7]),
        };
        let res = intersect_surfaces(&p1, &p2, E1_TOL, Some(&opts)).unwrap();
        assert!(res.partials.is_empty());
        assert_eq!(res.branches.len(), 1);
        assert_eq!(res.branches[0].receipt, IntersectionReceipt::ClosedForm);
        assert!(matches!(res.branches[0].on_a, BranchPCurve::Exact(_)));
        assert!(matches!(res.branches[0].on_b, BranchPCurve::Exact(_)));
        verify_branch_pcurves(&p1, &p2, &res.branches[0], E1_TOL);

        // Coincident planes carry ids and gap
        let p_coin = world_plane(1e-8);
        let coin = intersect_surfaces(&p1, &p_coin, E1_TOL, Some(&opts)).unwrap();
        assert!(coin.branches.is_empty());
        assert_eq!(coin.partials.len(), 1);
        assert_eq!(coin.partials[0].code, IntersectionPartialCode::SsiCoincident);
        assert_eq!(coin.partials[0].surfaces, [3, 7]);
        assert!(coin.partials[0].gap.unwrap() <= 2e-8);

        // Bad tolerance
        let bad_tol = intersect_surfaces(&p1, &p2, 1e-12, Some(&opts)).unwrap_err();
        assert_eq!(bad_tol.code, "model-invalid-argument");
        assert!(bad_tol.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Bad window
        let bad_win = IntersectOptions {
            window: Some(IntersectionWindow {
                c: [0.0, 0.0, 0.0],
                r: -1.0,
            }),
            ids: None,
        };
        let err_win = intersect_surfaces(&p1, &p2, E1_TOL, Some(&bad_win)).unwrap_err();
        assert_eq!(err_win.code, "model-invalid-argument");
        assert!(err_win.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Invalid surface radius
        let bad_cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 0.0,
        };
        let err_cyl = intersect_surfaces(&p1, &bad_cyl, E1_TOL, Some(&opts)).unwrap_err();
        assert_eq!(err_cyl.code, "model-invalid-argument");
        assert!(err_cyl.detail_json.contains("\"surface\":\"b\""));
        assert!(err_cyl.detail_json.contains("\"reason\":\"radius\""));

        // Invalid cone half_angle and torus minor radius
        let bad_cone = Surface::Cone {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            radius: 1.0,
            half_angle: HALF_PI,
        };
        let err_cone = intersect_surfaces(&bad_cone, &p1, E1_TOL, Some(&opts)).unwrap_err();
        assert!(err_cone.detail_json.contains("\"surface\":\"a\""));
        assert!(err_cone.detail_json.contains("\"reason\":\"cone-parameters\""));

        let bad_torus = Surface::Torus {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], None),
            major: 2.0,
            minor: -0.5,
        };
        let err_torus = intersect_surfaces(&p1, &bad_torus, E1_TOL, Some(&opts)).unwrap_err();
        assert!(err_torus.detail_json.contains("\"reason\":\"torus-parameters\""));
    }

    #[test]
    fn near_coaxial_receipt_carries_offset_bound_and_branch_pcurve_point_covers_all_variants() {
        // Two nearly coaxial cylinders offset by 1e-7 < tol * 0.5 with tol = 1e-5
        let s1 = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 3.0,
        };
        let cyl = Surface::Cylinder {
            frame: make_frame([1e-7, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let res = intersect_surfaces(&s1, &cyl, 1e-5, None).unwrap();
        assert!(res.partials.is_empty());
        assert_eq!(res.branches.len(), 2);
        for br in &res.branches {
            match br.receipt {
                IntersectionReceipt::Bound { bound } => {
                    assert!(bound >= 1e-7 - 1e-12);
                    assert!(bound <= 1e-5);
                }
                IntersectionReceipt::ClosedForm => {
                    panic!("expected bounded receipt for near-coaxial offset")
                }
            }
            verify_branch_pcurves(&s1, &cyl, br, 1e-5);
        }

        // Exact PCurve::Line evaluation through branch_pcurve_point
        let exact_line = BranchPCurve::Exact(PCurve::Line {
            o: [1.0, 2.0],
            d: [0.5, -1.0],
        });
        assert_eq!(branch_pcurve_point(&exact_line, 2.0), [2.0, 0.0]);
    }

    #[test]
    fn plane_against_cylinder_sphere_cone_torus_exact_and_lifted_pcurves() {
        let opts = IntersectOptions {
            window: Some(default_win()),
            ids: Some([4, 5]),
        };

        // Oblique plane x cylinder -> ellipse, closed-form receipt, Lifted pcurves!
        let oblique = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.6, 0.8], Some([1.0, 0.0, 0.0])),
        };
        let cyl = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 2.0,
        };
        let res_oc = intersect_surfaces(&oblique, &cyl, E1_TOL, Some(&opts)).unwrap();
        assert_eq!(res_oc.branches.len(), 1);
        assert!(matches!(res_oc.branches[0].curve, Curve::Ellipse { .. }));
        assert_eq!(res_oc.branches[0].receipt, IntersectionReceipt::ClosedForm);
        assert!(matches!(res_oc.branches[0].on_a, BranchPCurve::Lifted { .. }));
        assert!(matches!(res_oc.branches[0].on_b, BranchPCurve::Lifted { .. }));
        verify_branch_pcurves(&oblique, &cyl, &res_oc.branches[0], E1_TOL);

        // Operand swap exchanges on_a and on_b
        let res_co = intersect_surfaces(&cyl, &oblique, E1_TOL, Some(&opts)).unwrap();
        assert_eq!(res_co.branches.len(), 1);
        assert_eq!(res_co.branches[0].curve, res_oc.branches[0].curve);
        let tm = 0.5 * (res_co.branches[0].t0 + res_co.branches[0].t1);
        assert_eq!(
            branch_pcurve_point(&res_co.branches[0].on_a, tm),
            branch_pcurve_point(&res_oc.branches[0].on_b, tm)
        );

        // Plane x sphere (circle + tangent)
        let sphere = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 3.0,
        };
        let res_ps = intersect_surfaces(&world_plane(1.8), &sphere, E1_TOL, Some(&opts)).unwrap();
        assert_eq!(res_ps.branches.len(), 1);
        assert!(matches!(res_ps.branches[0].on_a, BranchPCurve::Exact(_)));
        assert!(matches!(res_ps.branches[0].on_b, BranchPCurve::Exact(_)));
        verify_branch_pcurves(&world_plane(1.8), &sphere, &res_ps.branches[0], E1_TOL);

        let res_tan = intersect_surfaces(&world_plane(3.0), &sphere, E1_TOL, Some(&opts)).unwrap();
        assert!(res_tan.branches.is_empty());
        assert_eq!(res_tan.partials.len(), 1);
        assert_eq!(res_tan.partials[0].code, IntersectionPartialCode::SsiTangent);
        assert_eq!(res_tan.partials[0].surfaces, [4, 5]);
        assert!(res_tan.partials[0].contact.is_some());

        // Plane x cone (parabola / hyperbola -> fitted NURBS with bounded receipt)
        let cone = Surface::Cone {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
            half_angle: PI / 4.0,
        };
        let vplane = Surface::Plane {
            frame: make_frame([0.5, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let res_pc = intersect_surfaces(&vplane, &cone, E1_TOL, Some(&opts)).unwrap();
        assert_eq!(res_pc.branches.len(), 2);
        for br in &res_pc.branches {
            assert!(matches!(br.receipt, IntersectionReceipt::Bound { .. }));
            verify_branch_pcurves(&vplane, &cone, br, E1_TOL);
        }

        // Plane x torus: horizontal -> 2 circles, oblique -> unsupported partial
        let torus = Surface::Torus {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            major: 2.0,
            minor: 0.5,
        };
        let res_pt = intersect_surfaces(&world_plane(0.25), &torus, E1_TOL, Some(&opts)).unwrap();
        assert_eq!(res_pt.branches.len(), 2);
        for br in &res_pt.branches {
            verify_branch_pcurves(&world_plane(0.25), &torus, br, E1_TOL);
        }

        let res_unsup = intersect_surfaces(&oblique, &torus, E1_TOL, Some(&opts)).unwrap();
        assert!(res_unsup.branches.is_empty());
        assert_eq!(res_unsup.partials.len(), 1);
        assert_eq!(
            res_unsup.partials[0].code,
            IntersectionPartialCode::SsiUnsupported
        );
        assert_eq!(res_unsup.partials[0].surfaces, [4, 5]);
        assert_eq!(res_unsup.partials[0].gap, None);
    }

    #[test]
    fn quadric_quadric_and_nurbs_routes_through_unified_intersect_surfaces() {
        let opts = IntersectOptions {
            window: Some(default_win()),
            ids: Some([10, 11]),
        };

        // Perpendicular cylinders -> 2 fitted closed loops with lifted pcurves
        let c1 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        let c2 = Surface::Cylinder {
            frame: make_frame([0.0, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
            radius: 2.0,
        };
        let res_qq = intersect_surfaces(&c1, &c2, 1e-5, Some(&opts)).unwrap();
        assert!(res_qq.partials.is_empty());
        assert_eq!(res_qq.branches.len(), 2);
        for br in &res_qq.branches {
            assert!(br.closed);
            assert!(matches!(br.curve, Curve::Nurbs(_)));
            match br.receipt {
                IntersectionReceipt::Bound { bound } => assert!(bound <= 1e-5 * BOUND_SAFETY),
                IntersectionReceipt::ClosedForm => panic!("expected bounded receipt"),
            }
            verify_branch_pcurves(&c1, &c2, br, 1e-5);
        }

        // NURBS x sphere (both orders)
        let patch = Surface::Nurbs(NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        });
        let unit_sphere = Surface::Sphere {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 1.0,
        };
        for (a, b) in [(&patch, &unit_sphere), (&unit_sphere, &patch)] {
            let res = intersect_surfaces(a, b, E1_TOL, Some(&opts)).unwrap();
            assert!(res.partials.is_empty());
            assert_eq!(res.branches.len(), 1);
            let br = &res.branches[0];
            assert!(!br.closed);
            assert!(matches!(br.curve, Curve::Nurbs(_)));
            assert!(matches!(br.on_a, BranchPCurve::Exact(PCurve::Nurbs(_))));
            assert!(matches!(br.on_b, BranchPCurve::Exact(PCurve::Nurbs(_))));
            verify_branch_pcurves(a, b, br, 5e-6);
        }

        // NURBS x NURBS
        let wall = Surface::Nurbs(NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.5, -1.0, -1.0],
                [0.5, 2.0, -1.0],
                [0.5, -1.0, 1.0],
                [0.5, 2.0, 1.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        });
        let res_nn = intersect_surfaces(&patch, &wall, E1_TOL, Some(&opts)).unwrap();
        assert!(res_nn.partials.is_empty());
        assert_eq!(res_nn.branches.len(), 1);
        verify_branch_pcurves(&patch, &wall, &res_nn.branches[0], 5e-6);
    }
}
