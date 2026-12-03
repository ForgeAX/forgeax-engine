//! Exact analytic surface offsetting (`offset_surface`),
//! matching `@forgeax/engine-modeling`'s `src/brep/offset.ts`.

use crate::brep::section2d::{fmt_json_f64, partial};
use crate::brep::types::{brep_fail, BrepDetailCode, Frame, Surface};
use crate::brep::vec::madd3;
use crate::dmath::{cos, sin};
use crate::ops::bevel_full::BevelError;

/// Relative size below which an offset radius counts as collapsed onto the axis or center.
const COLLAPSE: f64 = 1e-9;

/// The surface every point of `s` reaches when moved `d` along the oriented outward normal
/// (`reversed` faces flip it). The `(u, v)` parameterization is kept: point `(u, v)` of the result
/// is the offset of point `(u, v)` of the input, so trims transfer unchanged. A radius that shrinks
/// to zero or below, a torus whose tube reaches its axis, and NURBS (E3) are `model-partial`.
pub fn offset_surface(s: &Surface, d: f64, reversed: bool) -> Result<Surface, BevelError> {
    if !d.is_finite() {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a finite offset distance",
            Some(&format!("\"d\":{}", fmt_json_f64(d))),
        );
    }
    let e = if reversed { -d } else { d };
    match s {
        Surface::Plane { frame } => Ok(Surface::Plane {
            frame: Frame {
                o: madd3(frame.o, frame.z, e),
                x: frame.x,
                y: frame.y,
                z: frame.z,
            },
        }),
        Surface::Cylinder { frame, radius } => {
            let new_radius = *radius + e;
            if !(new_radius > COLLAPSE * *radius) {
                return partial(
                    "offset-collapse",
                    "an offset that keeps a positive radius",
                    Some(&format!(
                        "\"surface\":\"cylinder\",\"radius\":{},\"d\":{}",
                        fmt_json_f64(*radius),
                        fmt_json_f64(e)
                    )),
                );
            }
            Ok(Surface::Cylinder {
                frame: *frame,
                radius: new_radius,
            })
        }
        Surface::Sphere { frame, radius } => {
            let new_radius = *radius + e;
            if !(new_radius > COLLAPSE * *radius) {
                return partial(
                    "offset-collapse",
                    "an offset that keeps a positive radius",
                    Some(&format!(
                        "\"surface\":\"sphere\",\"radius\":{},\"d\":{}",
                        fmt_json_f64(*radius),
                        fmt_json_f64(e)
                    )),
                );
            }
            Ok(Surface::Sphere {
                frame: *frame,
                radius: new_radius,
            })
        }
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => {
            // The normal is (cos a) radial - (sin a) axis, so the offset keeps the half-angle and
            // moves the v = 0 circle out by d cos a and down the axis by d sin a; the same (u, v)
            // maps point to point.
            let ca = cos(*half_angle);
            let sa = sin(*half_angle);
            Ok(Surface::Cone {
                frame: Frame {
                    o: madd3(frame.o, frame.z, -e * sa),
                    x: frame.x,
                    y: frame.y,
                    z: frame.z,
                },
                radius: *radius + e * ca,
                half_angle: *half_angle,
            })
        }
        Surface::Torus {
            frame,
            major,
            minor,
        } => {
            let new_minor = *minor + e;
            if !(new_minor > COLLAPSE * *minor) {
                return partial(
                    "offset-collapse",
                    "an offset that keeps a positive tube radius",
                    Some(&format!(
                        "\"surface\":\"torus\",\"minor\":{},\"d\":{}",
                        fmt_json_f64(*minor),
                        fmt_json_f64(e)
                    )),
                );
            }
            if !(new_minor < *major) {
                return partial(
                    "offset-spindle",
                    "an offset tube radius below the major radius",
                    Some(&format!(
                        "\"surface\":\"torus\",\"major\":{},\"minor\":{}",
                        fmt_json_f64(*major),
                        fmt_json_f64(new_minor)
                    )),
                );
            }
            Ok(Surface::Torus {
                frame: *frame,
                major: *major,
                minor: new_minor,
            })
        }
        Surface::Nurbs(_) => partial(
            "offset-nurbs",
            "an analytic surface (NURBS offsets are E3)",
            Some("\"surface\":\"nurbs\""),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::{make_frame, surface_normal, surface_point};
    use crate::brep::vec::dist3;
    use crate::nurbs::types::NurbsSurface;

    #[test]
    fn offset_surface_preserves_uv_point_to_point_for_all_analytics() {
        let f = make_frame([1.0, -2.0, 0.5], [1.0, 2.0, 3.0], Some([0.0, 1.0, 0.0]));
        let cases = [
            Surface::Plane { frame: f },
            Surface::Cylinder {
                frame: f,
                radius: 2.0,
            },
            Surface::Sphere {
                frame: f,
                radius: 3.0,
            },
            Surface::Cone {
                frame: f,
                radius: 1.5,
                half_angle: 0.4,
            },
            Surface::Torus {
                frame: f,
                major: 4.0,
                minor: 1.0,
            },
        ];
        for s in &cases {
            for reversed in [false, true] {
                let d = 0.35;
                let off = offset_surface(s, d, reversed).unwrap();
                let sign = if reversed { -1.0 } else { 1.0 };
                for (u, v) in [(0.0, 0.0), (0.7, 0.4), (2.1, -0.6)] {
                    let p0 = surface_point(s, u, v);
                    let n0 = surface_normal(s, u, v);
                    let expected = madd3(p0, n0, sign * d);
                    let p1 = surface_point(&off, u, v);
                    assert!(
                        dist3(p1, expected) < 1e-12,
                        "kind={:?} rev={reversed} diff={}",
                        s.kind(),
                        dist3(p1, expected)
                    );
                }
            }
        }
    }

    #[test]
    fn offset_surface_rejects_bad_distance_collapse_spindle_and_nurbs() {
        let f = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let cyl = Surface::Cylinder {
            frame: f,
            radius: 1.0,
        };
        let err_nan = offset_surface(&cyl, f64::NAN, false).unwrap_err();
        assert_eq!(err_nan.code, "model-invalid-argument");
        assert!(err_nan.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        let err_col = offset_surface(&cyl, -1.0, false).unwrap_err();
        assert!(err_col.detail_json.contains("\"reason\":\"offset-collapse\""));

        let tor = Surface::Torus {
            frame: f,
            major: 3.0,
            minor: 1.0,
        };
        let err_sp = offset_surface(&tor, 2.0, false).unwrap_err();
        assert!(err_sp.detail_json.contains("\"reason\":\"offset-spindle\""));

        let err_tcol = offset_surface(&tor, 1.0, true).unwrap_err();
        assert!(err_tcol.detail_json.contains("\"reason\":\"offset-collapse\""));

        let ns = Surface::Nurbs(NurbsSurface {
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
        let err_nurbs = offset_surface(&ns, 0.1, false).unwrap_err();
        assert!(err_nurbs.detail_json.contains("\"reason\":\"offset-nurbs\""));
    }
}
