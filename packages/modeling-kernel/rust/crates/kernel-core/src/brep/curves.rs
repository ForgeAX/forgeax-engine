//! 3D curve and 2D face-parameter pcurve evaluation, shifting, closed-form `pcurve_for`,
//! and chord-polyline span length, matching `@forgeax/engine-modeling`'s `src/brep/curves.ts`.

use crate::brep::ops::bump_curve_evals;
use crate::brep::surfaces::{surface_domain, wrap_period};
use crate::brep::types::{brep_fail, BrepDetailCode, Curve, Frame, PCurve, Surface};
use crate::brep::vec::{
    add3, cross3, dist3, dot3, len3, madd3, scale3, sub3, unit3, P2, P3, TWO_PI,
};
use crate::dmath::{atan2, cos, sin};
use crate::nurbs::eval::{curve_derivatives, curve_point as nurbs_point};
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

const PARALLEL: f64 = 1e-9;
const CHORDS: usize = 64;

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Evaluate a 3D curve at parameter `t`.
pub fn curve_point(c: &Curve, t: f64) -> P3 {
    bump_curve_evals(1);
    match c {
        Curve::Line { o, d } => madd3(*o, *d, t),
        Curve::Circle { frame: f, radius } => {
            madd3(madd3(f.o, f.x, *radius * cos(t)), f.y, *radius * sin(t))
        }
        Curve::Ellipse { frame: f, a, b } => {
            madd3(madd3(f.o, f.x, *a * cos(t)), f.y, *b * sin(t))
        }
        Curve::Nurbs(nc) => nurbs_point(nc, t),
    }
}

/// Derivative with respect to the curve parameter.
pub fn curve_tangent(c: &Curve, t: f64) -> P3 {
    bump_curve_evals(1);
    match c {
        Curve::Line { d, .. } => *d,
        Curve::Circle { frame: f, radius } => {
            add3(scale3(f.x, -*radius * sin(t)), scale3(f.y, *radius * cos(t)))
        }
        Curve::Ellipse { frame: f, a, b } => {
            add3(scale3(f.x, -*a * sin(t)), scale3(f.y, *b * cos(t)))
        }
        Curve::Nurbs(nc) => curve_derivatives(nc, t, 1)[1],
    }
}

/// Evaluate a 2D pcurve at parameter `t`.
pub fn pcurve_point(p: &PCurve, t: f64) -> P2 {
    bump_curve_evals(1);
    match p {
        PCurve::Nurbs(nc) => {
            let q = nurbs_point(nc, t);
            [q[0], q[1]]
        }
        PCurve::Line { o, d } => [o[0] + t * d[0], o[1] + t * d[1]],
        PCurve::Circle { c, r, phase, dir } => {
            let a = (*dir as f64) * t + *phase;
            [c[0] + *r * cos(a), c[1] + *r * sin(a)]
        }
    }
}

/// First derivative of a 2D pcurve with respect to `t`.
pub fn pcurve_tangent(p: &PCurve, t: f64) -> P2 {
    match p {
        PCurve::Nurbs(nc) => {
            let d = curve_derivatives(nc, t, 1)[1];
            [d[0], d[1]]
        }
        PCurve::Line { d, .. } => *d,
        PCurve::Circle { r, phase, dir, .. } => {
            let df = *dir as f64;
            let a = df * t + *phase;
            [-*r * df * sin(a), *r * df * cos(a)]
        }
    }
}

/// Translate a pcurve by `(du, dv)` in parameter space.
pub fn shift_pcurve(p: &PCurve, du: f64, dv: f64) -> PCurve {
    if du == 0.0 && dv == 0.0 {
        return p.clone();
    }
    match p {
        PCurve::Nurbs(nc) => {
            let points = nc
                .points
                .iter()
                .map(|q| [q[0] + du, q[1] + dv, q[2]])
                .collect();
            PCurve::Nurbs(NurbsCurve {
                degree: nc.degree,
                points,
                weights: nc.weights.clone(),
                knots: nc.knots.clone(),
            })
        }
        PCurve::Line { o, d } => PCurve::Line {
            o: [o[0] + du, o[1] + dv],
            d: *d,
        },
        PCurve::Circle { c, r, phase, dir } => PCurve::Circle {
            c: [c[0] + du, c[1] + dv],
            r: *r,
            phase: *phase,
            dir: *dir,
        },
    }
}

fn unsupported(surface: &Surface, curve: &Curve, why: &str) -> Result<PCurve, BevelError> {
    brep_fail(
        BrepDetailCode::PCurveUnsupported,
        format!("a closed-form pcurve ({why})"),
        Some(&format!(
            "\"surface\":\"{}\",\"curve\":\"{}\"",
            surface.kind_str(),
            curve.kind_str()
        )),
    )
}

#[inline]
fn parallel(a: P3, b: P3) -> bool {
    len3(cross3(a, b)) < PARALLEL
}

#[inline]
fn angle_in(f: &Frame, d: P3) -> f64 {
    wrap_period(atan2(dot3(d, f.y), dot3(d, f.x)))
}

#[inline]
fn horizontal(f: &Frame, p: P3) -> P3 {
    let d = sub3(p, f.o);
    sub3(d, scale3(f.z, dot3(d, f.z)))
}

/// Compute the curve as a closed-form trim on `surface`, parameterized by the curve parameter.
///
/// A pair with no closed form (oblique section, NURBS surface/curve, etc.) fails with
/// `BrepDetailCode::PCurveUnsupported`. The `u` of a periodic result lies in `[0, 2*pi)` at the
/// start; the caller shifts whole periods.
pub fn pcurve_for(
    surface: &Surface,
    curve: &Curve,
    t0: f64,
    t1: f64,
) -> Result<PCurve, BevelError> {
    let f = match surface.frame() {
        Some(f) => f,
        None => return unsupported(surface, curve, "a NURBS surface needs an explicit pcurve"),
    };

    if let Curve::Line { o, d } = curve {
        let od = sub3(*o, f.o);
        return match surface {
            Surface::Plane { .. } => Ok(PCurve::Line {
                o: [dot3(od, f.x), dot3(od, f.y)],
                d: [dot3(*d, f.x), dot3(*d, f.y)],
            }),
            Surface::Cylinder { .. } => {
                if !parallel(*d, f.z) {
                    return unsupported(surface, curve, "line parallel to the axis");
                }
                let mid = madd3(*o, *d, (t0 + t1) / 2.0);
                let h = horizontal(f, mid);
                if len3(h) < PARALLEL {
                    return unsupported(surface, curve, "line off the axis");
                }
                Ok(PCurve::Line {
                    o: [angle_in(f, h), dot3(od, f.z)],
                    d: [0.0, dot3(*d, f.z)],
                })
            }
            Surface::Cone { half_angle, .. } => {
                let sa = sin(*half_angle);
                let ca = cos(*half_angle);
                let mut best = madd3(*o, *d, t0);
                for t in [t1, (t0 + t1) / 2.0] {
                    let p = madd3(*o, *d, t);
                    if len3(horizontal(f, p)) > len3(horizontal(f, best)) {
                        best = p;
                    }
                }
                let h = horizontal(f, best);
                if len3(h) < PARALLEL {
                    return unsupported(surface, curve, "line off the apex");
                }
                let e = unit3(h);
                let g = madd3(scale3(e, sa), f.z, ca);
                if (dot3(*d, g).abs() - 1.0).abs() > PARALLEL {
                    return unsupported(surface, curve, "generatrix of the cone");
                }
                Ok(PCurve::Line {
                    o: [angle_in(f, e), dot3(od, f.z) / ca],
                    d: [0.0, dot3(*d, f.z) / ca],
                })
            }
            _ => unsupported(surface, curve, "line on this surface"),
        };
    }

    let (cf, c_radius) = match curve {
        Curve::Circle { frame, radius } => (frame, *radius),
        _ => return unsupported(surface, curve, "circle or line"),
    };

    let co = sub3(cf.o, f.o);
    if matches!(surface, Surface::Plane { .. }) {
        if !parallel(cf.z, f.z) {
            return unsupported(surface, curve, "circle parallel to the plane");
        }
        return Ok(PCurve::Circle {
            c: [dot3(co, f.x), dot3(co, f.y)],
            r: c_radius,
            phase: atan2(dot3(cf.x, f.y), dot3(cf.x, f.x)),
            dir: if dot3(cf.z, f.z) > 0.0 { 1 } else { -1 },
        });
    }

    let axial = len3(sub3(co, scale3(f.z, dot3(co, f.z)))) < PARALLEL * len3(co).max(1.0);
    if parallel(cf.z, f.z) {
        if !axial {
            return unsupported(surface, curve, "circle centered on the axis");
        }
        let dir: f64 = if dot3(cf.z, f.z) > 0.0 { 1.0 } else { -1.0 };
        let phase = angle_in(f, cf.x);
        let h = dot3(co, f.z);
        let v = match surface {
            Surface::Cylinder { .. } => h,
            Surface::Sphere { .. } => atan2(h, c_radius),
            Surface::Cone { half_angle, .. } => h / cos(*half_angle),
            Surface::Torus { major, .. } => atan2(h, c_radius - *major),
            Surface::Plane { .. } | Surface::Nurbs(_) => unreachable!(),
        };
        return Ok(PCurve::Line {
            o: [phase, v],
            d: [dir, 0.0],
        });
    }

    let (is_sphere, s_scale) = match surface {
        Surface::Sphere { radius, .. } => (true, *radius),
        Surface::Torus { major, .. } => (false, *major),
        _ => return unsupported(surface, curve, "circle about the axis"),
    };

    if dot3(cf.z, f.z).abs() > PARALLEL {
        return unsupported(surface, curve, "meridian circle");
    }

    let e = if is_sphere {
        if len3(co) > PARALLEL * s_scale.max(1.0) {
            return unsupported(surface, curve, "great circle");
        }
        let h = horizontal(f, curve_point(curve, (t0 + t1) / 2.0));
        if len3(h) < PARALLEL {
            return unsupported(surface, curve, "arc away from the poles");
        }
        unit3(h)
    } else {
        let h = horizontal(f, cf.o);
        if len3(h) < PARALLEL || dot3(co, f.z).abs() > PARALLEL * s_scale.max(1.0) {
            return unsupported(surface, curve, "meridian circle of the tube");
        }
        unit3(h)
    };

    let ae = dot3(cf.x, e);
    let az = dot3(cf.x, f.z);
    let be = dot3(cf.y, e);
    let bz = dot3(cf.y, f.z);
    let s: f64 = if ae * bz - az * be > 0.0 { 1.0 } else { -1.0 };
    let mut psi = atan2(az, ae);
    let vm = psi + (s * (t0 + t1)) / 2.0;
    psi -= TWO_PI * js_round(vm / TWO_PI);

    if is_sphere {
        let lim = surface_domain(surface).v_max + PARALLEL;
        let va = psi + s * t0;
        let vb = psi + s * t1;
        if va.abs() > lim || vb.abs() > lim {
            return unsupported(surface, curve, "arc within one half meridian");
        }
    }

    Ok(PCurve::Line {
        o: [angle_in(f, e), psi],
        d: [0.0, s],
    })
}

/// Arc length of an edge parameter span, by a fixed 64-chord polyline.
/// Depends only on the edge, so both incident faces agree.
pub fn curve_span_length(curve: &Curve, t0: f64, t1: f64) -> f64 {
    let mut length = 0.0;
    let mut prev = curve_point(curve, t0);
    for k in 1..=CHORDS {
        let next = curve_point(curve, t0 + ((t1 - t0) * (k as f64)) / (CHORDS as f64));
        length += dist3(prev, next);
        prev = next;
    }
    length
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ops::count_ops;
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::vec::{HALF_PI, PI};

    #[test]
    fn curve_point_tangent_and_span_length() {
        let f = make_frame([0.3, -1.2, 2.5], [1.0, 2.0, -0.5], Some([0.2, 0.1, 1.0]));
        let circle = Curve::Circle { frame: f, radius: 1.7 };
        let h = 1e-6;
        for t in [0.1, 1.3, 4.2] {
            let a = curve_point(&circle, t + h);
            let b = curve_point(&circle, t - h);
            let d = curve_tangent(&circle, t);
            for k in 0..3 {
                assert!(((a[k] - b[k]) / (2.0 * h) - d[k]).abs() < 1e-6);
            }
        }
        let (len, counts) = count_ops(|| curve_span_length(&circle, 0.0, TWO_PI));
        assert_eq!(counts.curve_evals, 65);
        // Exact 64-chord inscribed polygon perimeter for radius 1.7
        let exact_64_gon = 128.0 * 1.7 * sin(PI / 64.0);
        assert!((len - exact_64_gon).abs() < 1e-12);
        assert!((len - TWO_PI * 1.7).abs() < 5e-3);
    }

    #[test]
    fn pcurve_for_round_trips_on_analytic_surfaces_and_rejects_oblique() {
        let f = make_frame([0.3, -1.2, 2.5], [1.0, 2.0, -0.5], Some([0.2, 0.1, 1.0]));
        let cyl = Surface::Cylinder { frame: f, radius: 1.7 };
        let circle = Curve::Circle { frame: f, radius: 1.7 };

        let cases: Vec<(Surface, Curve, f64, f64)> = vec![
            (cyl.clone(), circle.clone(), 0.0, TWO_PI),
            (
                Surface::Sphere { frame: f, radius: 2.0 },
                Curve::Circle { frame: f, radius: 2.0 },
                0.0,
                TWO_PI,
            ),
            (
                Surface::Plane { frame: f },
                Curve::Circle { frame: f, radius: 1.5 },
                0.0,
                TWO_PI,
            ),
            (
                cyl.clone(),
                Curve::Line {
                    o: madd3(f.o, f.x, 1.7),
                    d: f.z,
                },
                0.0,
                2.0,
            ),
            // Meridian great circle on sphere
            (
                Surface::Sphere { frame: f, radius: 2.0 },
                Curve::Circle {
                    frame: make_frame(f.o, f.y, Some(f.x)),
                    radius: 2.0,
                },
                -HALF_PI * 0.8,
                HALF_PI * 0.8,
            ),
            // Tube meridian circle on torus
            (
                Surface::Torus { frame: f, major: 3.0, minor: 0.8 },
                Curve::Circle {
                    frame: make_frame(madd3(f.o, f.x, 3.0), f.y, Some(f.x)),
                    radius: 0.8,
                },
                0.0,
                TWO_PI,
            ),
            // Generatrix on cone
            (
                Surface::Cone { frame: f, radius: 1.0, half_angle: 0.3 },
                Curve::Line {
                    o: madd3(f.o, f.x, 1.0),
                    d: madd3(scale3(f.x, sin(0.3)), f.z, cos(0.3)),
                },
                0.0,
                2.0,
            ),
        ];

        for (s, c, t0, t1) in &cases {
            let pc = pcurve_for(s, c, *t0, *t1).expect("closed-form pcurve");
            for i in 0..=16 {
                let t = *t0 + ((*t1 - *t0) * (i as f64)) / 16.0;
                let [u, v] = pcurve_point(&pc, t);
                assert!(dist3(surface_point(s, u, v), curve_point(c, t)) < 1e-9);
            }
        }

        // Oblique ellipse on cylinder fails with brep-pcurve-unsupported
        let oblique = Curve::Ellipse { frame: f, a: 2.0, b: 1.0 };
        let err = pcurve_for(&cyl, &oblique, 0.0, 1.0).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"brep\":\"brep-pcurve-unsupported\""));
        assert!(err.detail_json.contains("\"surface\":\"cylinder\""));
        assert!(err.detail_json.contains("\"curve\":\"ellipse\""));
    }

    #[test]
    fn shift_pcurve_and_pcurve_tangent() {
        let pc = PCurve::Circle { c: [1.0, 2.0], r: 3.0, phase: 0.5, dir: -1 };
        let shifted = shift_pcurve(&pc, 2.0, -4.0);
        let p0 = pcurve_point(&pc, 0.7);
        let p1 = pcurve_point(&shifted, 0.7);
        assert!((p1[0] - (p0[0] + 2.0)).abs() < 1e-14);
        assert!((p1[1] - (p0[1] - 4.0)).abs() < 1e-14);

        let h = 1e-6;
        let a = pcurve_point(&pc, 0.7 + h);
        let b = pcurve_point(&pc, 0.7 - h);
        let d = pcurve_tangent(&pc, 0.7);
        assert!(((a[0] - b[0]) / (2.0 * h) - d[0]).abs() < 1e-6);
        assert!(((a[1] - b[1]) / (2.0 * h) - d[1]).abs() < 1e-6);
    }
}
