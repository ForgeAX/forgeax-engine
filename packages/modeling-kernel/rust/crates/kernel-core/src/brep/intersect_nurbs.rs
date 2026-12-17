//! NURBS-vs-analytic and NURBS-vs-NURBS surface intersection adapters over the marched SSI solver,
//! matching `@forgeax/engine-modeling`'s `src/brep/intersect-nurbs-analytic.ts`.

use crate::brep::intersect::{
    BranchPCurve, IntersectionBranch, IntersectionPartial, IntersectionPartialCode,
    IntersectionReceipt, IntersectionWindow, SurfaceIntersection,
};
use crate::brep::ssi::intersect_faces;
use crate::brep::ssi::types::{
    ParamBox, SsiBranch, SsiFace, SsiOptions, SsiReason, SsiResult,
};
use crate::brep::types::{Curve, PCurve, Surface};
use crate::brep::vec::{HALF_PI, P3, TWO_PI};
use crate::dmath::hypot3;
use crate::nurbs::types::NurbsSurface;
use crate::ops::bevel_full::BevelError;

/// The window ball when the caller gives one; otherwise the ball around the NURBS control net's
/// axis-aligned box. Rational weights are positive, so the surface lies inside its control hull.
fn covering_ball(nurbs: &NurbsSurface, region: Option<IntersectionWindow>) -> IntersectionWindow {
    if let Some(w) = region {
        return w;
    }
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut z0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    let mut z1 = f64::NEG_INFINITY;
    for &[x, y, z] in &nurbs.points {
        if x < x0 {
            x0 = x;
        }
        if y < y0 {
            y0 = y;
        }
        if z < z0 {
            z0 = z;
        }
        if x > x1 {
            x1 = x;
        }
        if y > y1 {
            y1 = y;
        }
        if z > z1 {
            z1 = z;
        }
    }
    let c: P3 = [(x0 + x1) / 2.0, (y0 + y1) / 2.0, (z0 + z1) / 2.0];
    let r = hypot3(x1 - x0, y1 - y0, z1 - z0) / 2.0;
    IntersectionWindow { c, r }
}

/// Parameter box of an analytic face that covers every point of the ball. A plane's `(x, y)` and a
/// cylinder's axial `v` are bounded by `|c - o| + r`; the angular `u` is the full period. A
/// sphere's `v` is latitude (full range), a torus's `v` is the tube angle (full period), and a
/// cone's `v` is the axial distance (bounded like a cylinder's).
fn analytic_bounds(s: &Surface, ball: IntersectionWindow) -> ParamBox {
    let f = s.frame().expect("analytic surface has frame");
    let dx = ball.c[0] - f.o[0];
    let dy = ball.c[1] - f.o[1];
    let dz = ball.c[2] - f.o[2];
    let m = hypot3(dx, dy, dz) + ball.r;
    match s {
        Surface::Plane { .. } => [[-m, m], [-m, m]],
        Surface::Sphere { .. } => [[0.0, TWO_PI], [-HALF_PI, HALF_PI]],
        Surface::Torus { .. } => [[0.0, TWO_PI], [0.0, TWO_PI]],
        Surface::Cylinder { .. } | Surface::Cone { .. } => [[0.0, TWO_PI], [-m, m]],
        Surface::Nurbs(_) => unreachable!("analytic_bounds called on NURBS surface"),
    }
}

/// Result-shape adapter: one marched SSI branch as the boolean-facing [`IntersectionBranch`].
fn adapt(b: SsiBranch, nurbs_is_a: bool) -> IntersectionBranch {
    // intersect_faces always takes the NURBS face first, so SSI on_a is its pcurve.
    let pc_nurbs = BranchPCurve::Exact(PCurve::Nurbs(b.on_a));
    let pc_analytic = BranchPCurve::Exact(PCurve::Nurbs(b.on_b));
    let (on_a, on_b) = if nurbs_is_a {
        (pc_nurbs, pc_analytic)
    } else {
        (pc_analytic, pc_nurbs)
    };
    IntersectionBranch {
        curve: Curve::Nurbs(b.curve),
        t0: 0.0,
        t1: 1.0,
        closed: b.closed,
        on_a,
        on_b,
        receipt: IntersectionReceipt::Bound { bound: b.bound },
    }
}

/// The public section of one SSI result whose first face is the NURBS face (`nurbs_is_a` puts its
/// pcurve on `on_a` of the caller's order). Any SSI `issue` is a partial with its code: tangent
/// contacts keep the tangent code and every other stop is unsupported, never dropped.
fn section_from_ssi(r: SsiResult, ids: [usize; 2], nurbs_is_a: bool) -> SurfaceIntersection {
    let partials = r
        .issues
        .into_iter()
        .map(|issue| {
            let code = match issue.reason {
                SsiReason::SsiTangentContact | SsiReason::SsiNearTangent => {
                    IntersectionPartialCode::SsiTangent
                }
                _ => IntersectionPartialCode::SsiUnsupported,
            };
            IntersectionPartial {
                code,
                surfaces: ids,
                gap: None,
                contact: None,
                reason: Some(issue.reason),
            }
        })
        .collect();
    let branches = r
        .branches
        .into_iter()
        .map(|b| adapt(b, nurbs_is_a))
        .collect();
    SurfaceIntersection { branches, partials }
}

/// NURBS vs analytic surface through the marched SSI route. `nurbs_is_a` says which operand of the
/// public call the NURBS face is, so the pcurves land on the matching `on_a` / `on_b`. Without a
/// window, the trace covers the NURBS control net. Any SSI issue is returned as a partial with its
/// code, never as an empty success.
pub fn nurbs_analytic_section(
    nurbs: &NurbsSurface,
    analytic: &Surface,
    nurbs_is_a: bool,
    region: Option<IntersectionWindow>,
    tol: f64,
    ids: [usize; 2],
) -> Result<SurfaceIntersection, BevelError> {
    // A patch wholly in the plane has no sign change for the marcher to find. Its control hull is
    // the surface's hull, so every control point on the plane within tol is a coincident contact.
    if let Surface::Plane { frame } = analytic {
        let [ox, oy, oz] = frame.o;
        let [nx, ny, nz] = frame.z;
        let mut gap = 0.0_f64;
        for &[x, y, z] in &nurbs.points {
            let d = ((x - ox) * nx + (y - oy) * ny + (z - oz) * nz).abs();
            if d > gap {
                gap = d;
            }
        }
        if !nurbs.points.is_empty() && gap <= tol {
            return Ok(SurfaceIntersection {
                branches: Vec::new(),
                partials: vec![IntersectionPartial {
                    code: IntersectionPartialCode::SsiCoincident,
                    surfaces: ids,
                    gap: Some(gap),
                    contact: None,
                    reason: None,
                }],
            });
        }
    }
    let ball = covering_ball(nurbs, region);
    let fa = SsiFace {
        surface: Surface::Nurbs(nurbs.clone()),
        bounds: None,
    };
    let fb = SsiFace {
        surface: analytic.clone(),
        bounds: Some(analytic_bounds(analytic, ball)),
    };
    let opts = SsiOptions {
        tol: Some(tol),
        ..SsiOptions::default()
    };
    let r = intersect_faces(&fa, &fb, Some(&opts))?;
    Ok(section_from_ssi(r, ids, nurbs_is_a))
}

/// NURBS vs NURBS through the marched SSI route over both parameter boxes. Unlike the analytic
/// pairing there is no covering window: both faces are bounded by their own knot domains.
pub fn nurbs_nurbs_section(
    a: &NurbsSurface,
    b: &NurbsSurface,
    tol: f64,
    ids: [usize; 2],
) -> Result<SurfaceIntersection, BevelError> {
    let fa = SsiFace {
        surface: Surface::Nurbs(a.clone()),
        bounds: None,
    };
    let fb = SsiFace {
        surface: Surface::Nurbs(b.clone()),
        bounds: None,
    };
    let opts = SsiOptions {
        tol: Some(tol),
        ..SsiOptions::default()
    };
    let r = intersect_faces(&fa, &fb, Some(&opts))?;
    Ok(section_from_ssi(r, ids, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::curves::curve_point;
    use crate::brep::intersect::branch_pcurve_point;
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::vec::dist3;

    fn bilinear_patch(c00: P3, c01: P3, c10: P3, c11: P3) -> NurbsSurface {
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

    fn parabolic_dome(height: f64) -> NurbsSurface {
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

    #[test]
    fn nurbs_plane_coincident_disjoint_and_transverse() {
        let patch = bilinear_patch(
            [0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
        );
        let z0 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let coin = nurbs_analytic_section(&patch, &z0, false, None, 1e-6, [7, 8]).unwrap();
        assert!(coin.branches.is_empty());
        assert_eq!(coin.partials.len(), 1);
        assert_eq!(coin.partials[0].code, IntersectionPartialCode::SsiCoincident);
        assert_eq!(coin.partials[0].surfaces, [7, 8]);
        assert_eq!(coin.partials[0].gap, Some(0.0));
        assert_eq!(coin.partials[0].reason, None);

        let z1 = Surface::Plane {
            frame: make_frame([0.0, 0.0, 1.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
        };
        let miss = nurbs_analytic_section(&patch, &z1, true, None, 1e-6, [7, 8]).unwrap();
        assert!(miss.branches.is_empty());
        assert!(miss.partials.is_empty());

        let vplane = Surface::Plane {
            frame: make_frame([0.5, 0.0, 0.0], [1.0, 0.0, 0.0], Some([0.0, 1.0, 0.0])),
        };
        let cut = nurbs_analytic_section(&patch, &vplane, true, None, 1e-6, [2, 3]).unwrap();
        assert!(cut.partials.is_empty());
        assert_eq!(cut.branches.len(), 1);
        let br = &cut.branches[0];
        assert!(!br.closed);
        assert_eq!((br.t0, br.t1), (0.0, 1.0));
        match br.receipt {
            IntersectionReceipt::Bound { bound } => assert!(bound <= 1e-6),
            IntersectionReceipt::ClosedForm => panic!("expected bounded receipt for NURBS SSI"),
        }
        let s_nurbs = Surface::Nurbs(patch.clone());
        for i in 0..=16 {
            let t = (i as f64) / 16.0;
            let p = curve_point(&br.curve, t);
            let uva = branch_pcurve_point(&br.on_a, t);
            let uvb = branch_pcurve_point(&br.on_b, t);
            assert!(dist3(surface_point(&s_nurbs, uva[0], uva[1]), p) <= 1e-5);
            assert!(dist3(surface_point(&vplane, uvb[0], uvb[1]), p) <= 1e-5);
        }
    }

    #[test]
    fn nurbs_analytic_swaps_pcurves_when_nurbs_is_second() {
        let dome = parabolic_dome(1.5);
        let cyl = Surface::Cylinder {
            frame: make_frame([0.2, -0.1, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
            radius: 0.9,
        };
        let fwd = nurbs_analytic_section(&dome, &cyl, true, None, 1e-6, [1, 2]).unwrap();
        let rev = nurbs_analytic_section(&dome, &cyl, false, None, 1e-6, [2, 1]).unwrap();
        assert_eq!(fwd.branches.len(), 1);
        assert_eq!(rev.branches.len(), 1);
        assert!(fwd.branches[0].closed);
        assert_eq!(fwd.branches[0].on_a, rev.branches[0].on_b);
        assert_eq!(fwd.branches[0].on_b, rev.branches[0].on_a);
    }

    #[test]
    fn nurbs_nurbs_section_traces_plate_and_wall() {
        let plate = bilinear_patch(
            [-2.0, -2.0, 0.0],
            [2.0, -2.0, 0.0],
            [-2.0, 2.0, 0.0],
            [2.0, 2.0, 0.0],
        );
        let wall = bilinear_patch(
            [0.0, -2.0, -1.0],
            [0.0, 2.0, -1.0],
            [0.0, -2.0, 1.0],
            [0.0, 2.0, 1.0],
        );
        let sec = nurbs_nurbs_section(&plate, &wall, 1e-6, [4, 5]).unwrap();
        assert!(sec.partials.is_empty());
        assert_eq!(sec.branches.len(), 1);
        let br = &sec.branches[0];
        assert!(!br.closed);
        let sa = Surface::Nurbs(plate);
        let sb = Surface::Nurbs(wall);
        for i in 0..=16 {
            let t = (i as f64) / 16.0;
            let p = curve_point(&br.curve, t);
            assert!(p[0].abs() <= 1e-6);
            assert!(p[2].abs() <= 1e-6);
            let uva = branch_pcurve_point(&br.on_a, t);
            let uvb = branch_pcurve_point(&br.on_b, t);
            assert!(dist3(surface_point(&sa, uva[0], uva[1]), p) <= 1e-5);
            assert!(dist3(surface_point(&sb, uvb[0], uvb[1]), p) <= 1e-5);
        }
    }
}
