//! Analytic and NURBS surface evaluation, derivatives, normals, frame construction/validation,
//! parameter domains, period wrapping, and closed-form / Newton point inversion,
//! matching `@forgeax/engine-modeling`'s `src/brep/surfaces.ts`.

use crate::brep::ops::bump_surface_evals;
use crate::brep::types::{Frame, Surface};
use crate::brep::vec::{
    add3, cross3, dot3, madd3, scale3, sub3, unit3, HALF_PI, P3, TWO_PI,
};
use crate::dmath::{atan2, cos, hypot2, hypot3, sin};
use crate::nurbs::basis::surface_domain as nurbs_domain;
use crate::nurbs::eval::{
    surface_closest, surface_derivatives as nurbs_derivatives, surface_point as nurbs_point,
    DEFAULT_LOCATOR_SAMPLES,
};

const SEAM_SNAP: f64 = 1e-9;

/// Largest deviation of a frame axis from unit length, or of two axes from orthogonal.
pub const FRAME_TOL: f64 = 1e-9;

/// Period (`0.0` = non-periodic) and parameter bounds of each surface parameter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceDomain {
    pub u_period: f64,
    pub v_period: f64,
    pub u_min: f64,
    pub u_max: f64,
    pub v_min: f64,
    pub v_max: f64,
}

/// First partial derivatives `dp/du` and `dp/dv`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceDerivatives {
    pub du: P3,
    pub dv: P3,
}

/// Closest-point parameters and Euclidean distance from the query point to the surface.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceInverse {
    pub u: f64,
    pub v: f64,
    pub dist: f64,
}

/// Right-handed orthonormal frame at `o` with axis `z`; `x` is `x_hint` made orthogonal to `z`
/// (a deterministic perpendicular when absent or parallel to `z`).
pub fn make_frame(o: P3, z: P3, x_hint: Option<P3>) -> Frame {
    let zz = unit3(z);
    let mut x: Option<P3> = None;
    if let Some(hint) = x_hint {
        let t = sub3(hint, scale3(zz, dot3(hint, zz)));
        if dot3(t, t) > 1e-24 {
            x = Some(unit3(t));
        }
    }
    let x = match x {
        Some(v) => v,
        None => {
            let ax = zz[0].abs();
            let ay = zz[1].abs();
            let az = zz[2].abs();
            let helper: P3 = if ax <= ay && ax <= az {
                [1.0, 0.0, 0.0]
            } else if ay <= az {
                [0.0, 1.0, 0.0]
            } else {
                [0.0, 0.0, 1.0]
            };
            unit3(cross3(helper, zz))
        }
    };
    Frame {
        o,
        x,
        y: cross3(zz, x),
        z: zz,
    }
}

/// Why a frame is not a right-handed orthonormal one, or `None`:
/// `"non-finite-frame"`, `"non-unit-axis"`, `"non-orthogonal-axes"`, or `"left-handed"`.
pub fn frame_defect(f: &Frame) -> Option<&'static str> {
    let triples = [f.o, f.x, f.y, f.z];
    if !triples
        .iter()
        .all(|v| v[0].is_finite() && v[1].is_finite() && v[2].is_finite())
    {
        return Some("non-finite-frame");
    }
    let axes = [f.x, f.y, f.z];
    if axes.iter().any(|&a| (dot3(a, a) - 1.0).abs() > FRAME_TOL) {
        return Some("non-unit-axis");
    }
    if dot3(f.x, f.y).abs() > FRAME_TOL
        || dot3(f.y, f.z).abs() > FRAME_TOL
        || dot3(f.z, f.x).abs() > FRAME_TOL
    {
        return Some("non-orthogonal-axes");
    }
    if dot3(cross3(f.x, f.y), f.z) > 0.0 {
        None
    } else {
        Some("left-handed")
    }
}

/// Parameter periods and domain bounds for `s`.
pub fn surface_domain(s: &Surface) -> SurfaceDomain {
    match s {
        Surface::Plane { .. } => SurfaceDomain {
            u_period: 0.0,
            v_period: 0.0,
            u_min: f64::NEG_INFINITY,
            u_max: f64::INFINITY,
            v_min: f64::NEG_INFINITY,
            v_max: f64::INFINITY,
        },
        Surface::Cylinder { .. } | Surface::Cone { .. } => SurfaceDomain {
            u_period: TWO_PI,
            v_period: 0.0,
            u_min: f64::NEG_INFINITY,
            u_max: f64::INFINITY,
            v_min: f64::NEG_INFINITY,
            v_max: f64::INFINITY,
        },
        Surface::Sphere { .. } => SurfaceDomain {
            u_period: TWO_PI,
            v_period: 0.0,
            u_min: f64::NEG_INFINITY,
            u_max: f64::INFINITY,
            v_min: -HALF_PI,
            v_max: HALF_PI,
        },
        Surface::Torus { .. } => SurfaceDomain {
            u_period: TWO_PI,
            v_period: TWO_PI,
            u_min: f64::NEG_INFINITY,
            u_max: f64::INFINITY,
            v_min: f64::NEG_INFINITY,
            v_max: f64::INFINITY,
        },
        Surface::Nurbs(ns) => {
            let ((u0, u1), (v0, v1)) = nurbs_domain(ns);
            SurfaceDomain {
                u_period: 0.0,
                v_period: 0.0,
                u_min: u0,
                u_max: u1,
                v_min: v0,
                v_max: v1,
            }
        }
    }
}

#[inline]
fn radial_at(f: &Frame, c: f64, s: f64) -> P3 {
    add3(scale3(f.x, c), scale3(f.y, s))
}

#[inline]
fn tangent_at(f: &Frame, c: f64, s: f64) -> P3 {
    add3(scale3(f.x, -s), scale3(f.y, c))
}

/// Evaluate surface point at `(u, v)`.
pub fn surface_point(s: &Surface, u: f64, v: f64) -> P3 {
    bump_surface_evals(1);
    match s {
        Surface::Nurbs(ns) => nurbs_point(ns, u, v),
        Surface::Plane { frame: f } => madd3(madd3(f.o, f.x, u), f.y, v),
        Surface::Cylinder { frame: f, radius } => {
            let r = radial_at(f, cos(u), sin(u));
            madd3(madd3(f.o, r, *radius), f.z, v)
        }
        Surface::Sphere { frame: f, radius } => {
            let cv = cos(v);
            let r = radial_at(f, cos(u), sin(u));
            madd3(madd3(f.o, r, *radius * cv), f.z, *radius * sin(v))
        }
        Surface::Cone {
            frame: f,
            radius,
            half_angle,
        } => {
            let r = radial_at(f, cos(u), sin(u));
            madd3(
                madd3(f.o, r, *radius + v * sin(*half_angle)),
                f.z,
                v * cos(*half_angle),
            )
        }
        Surface::Torus {
            frame: f,
            major,
            minor,
        } => {
            let r = radial_at(f, cos(u), sin(u));
            madd3(
                madd3(f.o, r, *major + *minor * cos(v)),
                f.z,
                *minor * sin(v),
            )
        }
    }
}

/// First partial derivatives `dp/du`, `dp/dv`.
pub fn surface_derivatives(s: &Surface, u: f64, v: f64) -> SurfaceDerivatives {
    bump_surface_evals(1);
    match s {
        Surface::Nurbs(ns) => {
            let ders = nurbs_derivatives(ns, u, v, 1);
            SurfaceDerivatives {
                du: ders[1][0],
                dv: ders[0][1],
            }
        }
        Surface::Plane { frame: f } => SurfaceDerivatives { du: f.x, dv: f.y },
        Surface::Cylinder { frame: f, radius } => {
            let cu = cos(u);
            let su = sin(u);
            SurfaceDerivatives {
                du: scale3(tangent_at(f, cu, su), *radius),
                dv: f.z,
            }
        }
        Surface::Sphere { frame: f, radius } => {
            let cu = cos(u);
            let su = sin(u);
            let cv = cos(v);
            let sv = sin(v);
            SurfaceDerivatives {
                du: scale3(tangent_at(f, cu, su), *radius * cv),
                dv: scale3(madd3(scale3(radial_at(f, cu, su), -sv), f.z, cv), *radius),
            }
        }
        Surface::Cone {
            frame: f,
            radius,
            half_angle,
        } => {
            let cu = cos(u);
            let su = sin(u);
            let sa = sin(*half_angle);
            let ca = cos(*half_angle);
            SurfaceDerivatives {
                du: scale3(tangent_at(f, cu, su), *radius + v * sa),
                dv: madd3(scale3(radial_at(f, cu, su), sa), f.z, ca),
            }
        }
        Surface::Torus {
            frame: f,
            major,
            minor,
        } => {
            let cu = cos(u);
            let su = sin(u);
            let cv = cos(v);
            let sv = sin(v);
            SurfaceDerivatives {
                du: scale3(tangent_at(f, cu, su), *major + *minor * cv),
                dv: scale3(madd3(scale3(radial_at(f, cu, su), -sv), f.z, cv), *minor),
            }
        }
    }
}

/// Closed-form unit normal `dp/du x dp/dv` direction; defined at poles and the apex.
pub fn surface_normal(s: &Surface, u: f64, v: f64) -> P3 {
    bump_surface_evals(1);
    match s {
        Surface::Nurbs(_) => {
            let d = surface_derivatives(s, u, v);
            let n = cross3(d.du, d.dv);
            let len = dot3(n, n).sqrt();
            if len == 0.0 {
                [0.0, 0.0, 0.0]
            } else {
                scale3(n, 1.0 / len)
            }
        }
        Surface::Plane { frame: f } => f.z,
        Surface::Cylinder { frame: f, .. } => radial_at(f, cos(u), sin(u)),
        Surface::Sphere { frame: f, .. } | Surface::Torus { frame: f, .. } => {
            let r = radial_at(f, cos(u), sin(u));
            madd3(scale3(r, cos(v)), f.z, sin(v))
        }
        Surface::Cone {
            frame: f,
            half_angle,
            ..
        } => madd3(
            scale3(radial_at(f, cos(u), sin(u)), cos(*half_angle)),
            f.z,
            -sin(*half_angle),
        ),
    }
}

/// `u` modulo a full turn in `[0, 2*pi)` for any finite input; values within `1e-9` below the seam snap to `0`.
#[inline]
pub fn wrap_period(u: f64) -> f64 {
    let w = u - TWO_PI * (u / TWO_PI).floor();
    if w >= TWO_PI - SEAM_SNAP || w < 0.0 {
        0.0
    } else {
        w
    }
}

/// Closest-point parameters by closed form (analytic surfaces) or Newton refinement (NURBS).
///
/// `u` is in `[0, 2*pi)` for periodic kinds; on an axis (a pole or an axis point) `u` is `0`.
/// Below the cone apex the signed radius is negative, so `u` is the horizontal angle plus a half
/// turn and `v` stays the signed distance along the generatrix.
pub fn surface_inverse(s: &Surface, p: P3) -> SurfaceInverse {
    if let Surface::Nurbs(ns) = s {
        let c = surface_closest(ns, p, DEFAULT_LOCATOR_SAMPLES);
        return SurfaceInverse {
            u: c.u,
            v: c.v,
            dist: c.distance,
        };
    }
    let f = s.frame().expect("analytic surface has frame");
    let d = sub3(p, f.o);
    let lx = dot3(d, f.x);
    let ly = dot3(d, f.y);
    let lz = dot3(d, f.z);
    let rho = hypot2(lx, ly);
    let u = if rho == 0.0 {
        0.0
    } else {
        wrap_period(atan2(ly, lx))
    };
    match s {
        Surface::Plane { .. } => SurfaceInverse {
            u: lx,
            v: ly,
            dist: lz.abs(),
        },
        Surface::Cylinder { radius, .. } => SurfaceInverse {
            u,
            v: lz,
            dist: (rho - *radius).abs(),
        },
        Surface::Sphere { radius, .. } => SurfaceInverse {
            u,
            v: atan2(lz, rho),
            dist: (hypot3(lx, ly, lz) - *radius).abs(),
        },
        Surface::Cone {
            radius, half_angle, ..
        } => {
            let sa = sin(*half_angle);
            let ca = cos(*half_angle);
            let lower = lz * sa + *radius * ca < 0.0;
            let rs = if lower { -rho } else { rho };
            SurfaceInverse {
                u: if lower && rho != 0.0 {
                    wrap_period(atan2(-ly, -lx))
                } else {
                    u
                },
                v: (rs - *radius) * sa + lz * ca,
                dist: ((rs - *radius) * ca - lz * sa).abs(),
            }
        }
        Surface::Torus { major, minor, .. } => SurfaceInverse {
            u,
            v: atan2(lz, rho - *major),
            dist: (hypot2(rho - *major, lz) - *minor).abs(),
        },
        Surface::Nurbs(_) => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::ops::count_ops;
    use crate::brep::vec::{dist3, len3, PI};
    use crate::nurbs::types::NurbsSurface;

    struct Lcg(u64);
    impl Lcg {
        fn next_f64(&mut self) -> f64 {
            self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((self.0 >> 11) as f64) / ((1u64 << 53) as f64)
        }
    }

    fn test_frame() -> Frame {
        make_frame([0.3, -1.2, 2.5], [1.0, 2.0, -0.5], Some([0.2, 0.1, 1.0]))
    }

    #[test]
    fn make_frame_and_frame_defect_checks() {
        let f = test_frame();
        assert_eq!(frame_defect(&f), None);
        assert_eq!(frame_defect(&make_frame([0.0; 3], [0.0, 0.0, 1.0], None)), None);
        // Parallel xHint falls back cleanly
        assert_eq!(
            frame_defect(&make_frame([0.0; 3], [0.0, 0.0, 2.0], Some([0.0, 0.0, -5.0]))),
            None
        );

        let mut bad = f;
        bad.o[0] = f64::NAN;
        assert_eq!(frame_defect(&bad), Some("non-finite-frame"));

        let mut bad_unit = f;
        bad_unit.x = scale3(f.x, 1.1);
        assert_eq!(frame_defect(&bad_unit), Some("non-unit-axis"));

        let mut bad_ortho = f;
        bad_ortho.y = unit3(add3(f.y, scale3(f.x, 0.1)));
        assert_eq!(frame_defect(&bad_ortho), Some("non-orthogonal-axes"));

        let mut left = f;
        left.z = scale3(f.z, -1.0);
        assert_eq!(frame_defect(&left), Some("left-handed"));
    }

    #[test]
    fn analytic_surfaces_derivatives_normals_and_inverse_round_trip() {
        let f = test_frame();
        let surfaces = vec![
            Surface::Plane { frame: f },
            Surface::Cylinder { frame: f, radius: 1.7 },
            Surface::Sphere { frame: f, radius: 2.3 },
            Surface::Cone { frame: f, radius: 1.1, half_angle: 0.45 },
            Surface::Cone { frame: f, radius: 2.5, half_angle: -0.3 },
            Surface::Torus { frame: f, major: 3.1, minor: 0.8 },
        ];

        let mut rng = Lcg(1337);
        let h = 1e-5;
        for s in &surfaces {
            for _ in 0..80 {
                let (u, v) = match s {
                    Surface::Plane { .. } => ((rng.next_f64() - 0.5) * 8.0, (rng.next_f64() - 0.5) * 8.0),
                    Surface::Cylinder { .. } | Surface::Cone { .. } => {
                        (rng.next_f64() * TWO_PI, (rng.next_f64() - 0.5) * 2.0)
                    }
                    Surface::Sphere { .. } => {
                        (rng.next_f64() * TWO_PI, (rng.next_f64() - 0.5) * PI * 0.9)
                    }
                    Surface::Torus { .. } => {
                        (rng.next_f64() * TWO_PI, (rng.next_f64() - 0.5) * TWO_PI)
                    }
                    Surface::Nurbs(_) => unreachable!(),
                };
                if let Surface::Cone { radius, half_angle, .. } = s {
                    if (*radius + v * sin(*half_angle)).abs() < 1e-3 {
                        continue;
                    }
                }
                let p = surface_point(s, u, v);
                let d = surface_derivatives(s, u, v);
                let fu = surface_point(s, u + h, v);
                let bu = surface_point(s, u - h, v);
                let fv = surface_point(s, u, v + h);
                let bv = surface_point(s, u, v - h);
                let ndu = scale3(sub3(fu, bu), 1.0 / (2.0 * h));
                let ndv = scale3(sub3(fv, bv), 1.0 / (2.0 * h));
                assert!(dist3(d.du, ndu) < 1e-6 * len3(d.du).max(1.0));
                assert!(dist3(d.dv, ndv) < 1e-6 * len3(d.dv).max(1.0));

                let c = cross3(d.du, d.dv);
                let n = surface_normal(s, u, v);
                assert!((len3(n) - 1.0).abs() < 1e-12);
                assert!(dot3(c, n) / len3(c) > 1.0 - 1e-12);

                let inv = surface_inverse(s, p);
                assert!(inv.dist < 1e-11, "dist={} for {:?}", inv.dist, s.kind());
                let p2 = surface_point(s, inv.u, inv.v);
                assert!(dist3(p2, p) < 1e-11 * len3(p).max(1.0));
            }
        }

        // Off-surface distance on sphere
        let sp = Surface::Sphere { frame: f, radius: 2.0 };
        let sp_outer = Surface::Sphere { frame: f, radius: 2.5 };
        let p = surface_point(&sp_outer, 1.1, 0.4);
        assert!((surface_inverse(&sp, p).dist - 0.5).abs() < 1e-12);
    }

    #[test]
    fn nurbs_surface_eval_normal_inverse_and_op_counts() {
        let ns = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 2.0, 0.0],
                [3.0, 0.0, 0.0],
                [3.0, 2.0, 1.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let s = Surface::Nurbs(ns);
        let dom = surface_domain(&s);
        assert_eq!((dom.u_min, dom.u_max, dom.v_min, dom.v_max), (0.0, 1.0, 0.0, 1.0));

        let (p, counts) = count_ops(|| {
            let p = surface_point(&s, 0.4, 0.6);
            let _n = surface_normal(&s, 0.4, 0.6); // bumps 1 + 1 inside surface_derivatives
            p
        });
        assert_eq!(counts.surface_evals, 3);
        let inv = surface_inverse(&s, p);
        assert!(inv.dist < 1e-10);
        assert!((inv.u - 0.4).abs() < 1e-9);
        assert!((inv.v - 0.6).abs() < 1e-9);
    }

    #[test]
    fn wrap_period_snaps_seam_and_wraps_negatives() {
        assert_eq!(wrap_period(0.0), 0.0);
        assert_eq!(wrap_period(TWO_PI - 1e-12), 0.0);
        assert_eq!(wrap_period(TWO_PI), 0.0);
        assert!((wrap_period(-HALF_PI) - (1.5 * PI)).abs() < 1e-14);
    }
}
