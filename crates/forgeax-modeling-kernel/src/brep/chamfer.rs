//! Equal-distance chamfer geometry (`chamfer_between`, `chamfer_edge_geometry`),
//! matching `@forgeax/engine-modeling`'s `src/brep/chamfer.ts`.

use crate::brep::blend::{section_of, swept_curve, BlendFamily, BlendSide};
use crate::brep::fillet::{edge_sides, EdgeBlend};
use crate::brep::section2d::{chamfer_corner, fmt_json_f64, normal_at};
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Curve, Frame, Surface};
use crate::brep::vec::{cross3, madd3, scale3, unit3, P2};
use crate::dmath::{atan2, cos, hypot2, sin};
use crate::ops::bevel_full::BevelError;

/// The equal-distance chamfer of an edge between faces `a` and `b`: the ruled face through the two
/// setback curves at distance `d` from the edge (chord distance on a curved section). Extrusion
/// pairs give a plane; revolution pairs give a plane, cylinder or cone. `center` is the edge point
/// and the spine is the edge itself.
pub fn chamfer_between(
    edge: &Curve,
    t: f64,
    a: &BlendSide,
    b: &BlendSide,
    d: f64,
    tol: f64,
) -> Result<EdgeBlend, BevelError> {
    if !(d.is_finite() && d > 2.0 * tol) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a chamfer distance greater than twice the tolerance",
            Some(&format!(
                "\"d\":{},\"tol\":{}",
                fmt_json_f64(d),
                fmt_json_f64(tol)
            )),
        );
    }
    let sec = section_of(edge, t, a, b)?;
    let corner = chamfer_corner(&sec.a, sec.ta, &sec.b, sec.tb, sec.at, d)?;
    let pa = corner.a;
    let pb = corner.b;
    let convex = corner.convex;
    let na = normal_at(&sec.a, pa);
    let nb = normal_at(&sec.b, pb);
    // The chamfer is a compromise of the two face normals for a convex and a concave corner alike.
    let bis: P2 = [na[0] + nb[0], na[1] + nb[1]];

    let (surface, natural): (Surface, P2) = match sec.family {
        BlendFamily::Extrusion => {
            let chord = unit3(madd3(scale3(sec.x, pb[0] - pa[0]), sec.y, pb[1] - pa[1]));
            let n = cross3(sec.axis, chord);
            let o = match swept_curve(&sec, pa) {
                Curve::Line { o, .. } => o,
                _ => unreachable!("extrusion swept_curve returns a line"),
            };
            let l = hypot2(pb[0] - pa[0], pb[1] - pa[1]);
            (
                Surface::Plane {
                    frame: Frame {
                        o,
                        x: chord,
                        y: cross3(n, chord),
                        z: n,
                    },
                },
                [-(pb[1] - pa[1]) / l, (pb[0] - pa[0]) / l],
            )
        }
        BlendFamily::Revolution => {
            let f = match edge {
                Curve::Circle { frame, .. } => *frame,
                _ => unreachable!("revolution section comes from a circle edge"),
            };
            let (lo, hi) = if pa[1] <= pb[1] { (pa, pb) } else { (pb, pa) };
            let dr = hi[0] - lo[0];
            let dz = hi[1] - lo[1];
            let frame = Frame {
                o: madd3(f.o, f.z, lo[1]),
                x: f.x,
                y: f.y,
                z: f.z,
            };
            if dz.abs() <= tol {
                (Surface::Plane { frame }, [0.0, 1.0])
            } else if dr.abs() <= tol {
                (
                    Surface::Cylinder {
                        frame: f,
                        radius: lo[0],
                    },
                    [1.0, 0.0],
                )
            } else {
                let half_angle = atan2(dr, dz);
                (
                    Surface::Cone {
                        frame,
                        radius: lo[0],
                        half_angle,
                    },
                    [cos(half_angle), -sin(half_angle)],
                )
            }
        }
    };

    let contact_a = swept_curve(&sec, pa);
    let contact_b = swept_curve(&sec, pb);
    let center = sec.at;
    Ok(EdgeBlend {
        family: sec.family,
        convex,
        surface,
        reversed: natural[0] * bis[0] + natural[1] * bis[1] < 0.0,
        spine: Some(edge.clone()),
        contact_a,
        contact_b,
        section: sec,
        center,
        a: pa,
        b: pb,
    })
}

/// [`chamfer_between`] for edge `e` of a shape.
pub fn chamfer_edge_geometry(
    shape: &BrepShape,
    e: usize,
    d: f64,
) -> Result<EdgeBlend, BevelError> {
    let sides = edge_sides(shape, e)?;
    chamfer_between(&sides.edge, sides.t, &sides.a, &sides.b, d, shape.tol)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::curves::curve_point;
    use crate::brep::surfaces::surface_inverse;
    use crate::brep::vec::PI;

    #[test]
    fn chamfer_edge_geometry_on_box_and_cylinder() {
        let bx = build_box(&BoxOptions {
            size: [4.0, 4.0, 4.0],
            ..Default::default()
        })
        .unwrap();
        let ch = chamfer_edge_geometry(&bx, 0, 0.5).unwrap();
        assert_eq!(ch.family, BlendFamily::Extrusion);
        assert!(ch.convex);
        assert!(matches!(ch.surface, Surface::Plane { .. }));
        assert!(ch.spine.is_some());
        // Both contact lines lie on the chamfer plane
        let pa = curve_point(&ch.contact_a, 0.0);
        let pb = curve_point(&ch.contact_b, 0.0);
        assert!(surface_inverse(&ch.surface, pa).dist < 1e-12);
        assert!(surface_inverse(&ch.surface, pb).dist < 1e-12);

        // Distance <= 2*tol rejected
        let err = chamfer_edge_geometry(&bx, 0, 0.0).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Cylinder rim -> 45-degree cone chamfer
        let cyl = build_cylinder(&CylinderOptions {
            radius: 3.0,
            height: 6.0,
            ..Default::default()
        })
        .unwrap();
        let circ_edge = cyl
            .edges
            .iter()
            .position(|e| e.curve >= 0 && matches!(cyl.curves[e.curve as usize], Curve::Circle { .. }))
            .unwrap();
        let ch_cyl = chamfer_edge_geometry(&cyl, circ_edge, 0.5).unwrap();
        assert_eq!(ch_cyl.family, BlendFamily::Revolution);
        assert!(ch_cyl.convex);
        match ch_cyl.surface {
            Surface::Cone { half_angle, .. } => {
                assert!((half_angle.abs() - PI / 4.0).abs() < 1e-12);
            }
            other => panic!("expected cone, got {other:?}"),
        }
        // Contact circles sit on the chamfer cone
        let ca0 = curve_point(&ch_cyl.contact_a, 0.3);
        let cb0 = curve_point(&ch_cyl.contact_b, 0.3);
        assert!(surface_inverse(&ch_cyl.surface, ca0).dist < 1e-12);
        assert!(surface_inverse(&ch_cyl.surface, cb0).dist < 1e-12);
    }

    #[test]
    fn chamfer_between_revolution_plane_and_cylinder_cases() {
        use crate::brep::blend::BlendSide;
        use crate::brep::surfaces::make_frame;

        let f = make_frame([0.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let circle = Curve::Circle { frame: f, radius: 3.0 };

        // Two symmetric cones meeting at z=0, r=3 -> setbacks have equal z -> Plane chamfer
        let ha = PI / 4.0;
        let cone_up = Surface::Cone {
            frame: f,
            radius: 3.0,
            half_angle: ha,
        };
        let cone_dn = Surface::Cone {
            frame: f,
            radius: 3.0,
            half_angle: -ha,
        };
        let side_a = BlendSide {
            surface: cone_up,
            reversed: false,
            inward: [cos(ha), 0.0, sin(ha)],
        };
        let side_b = BlendSide {
            surface: cone_dn,
            reversed: false,
            inward: [cos(ha), 0.0, -sin(ha)],
        };
        // Setbacks have identical r (3 + d*cos(45)) and opposite z (+-d*sin(45)) -> Cylinder chamfer
        let ch_cyl = chamfer_between(&circle, 0.0, &side_a, &side_b, 0.5, 1e-6).unwrap();
        assert!(matches!(ch_cyl.surface, Surface::Cylinder { .. }));

        // Two cones opening away in +z with symmetric +-half_angle: setbacks at equal z -> Plane chamfer
        let side_a2 = BlendSide {
            surface: Surface::Cone {
                frame: f,
                radius: 3.0,
                half_angle: ha,
            },
            reversed: false,
            inward: [sin(ha), 0.0, cos(ha)],
        };
        let side_b2 = BlendSide {
            surface: Surface::Cone {
                frame: f,
                radius: 3.0,
                half_angle: -ha,
            },
            reversed: true,
            inward: [-sin(ha), 0.0, cos(ha)],
        };
        let ch_plane = chamfer_between(&circle, 0.0, &side_a2, &side_b2, 0.5, 1e-6).unwrap();
        assert!(matches!(ch_plane.surface, Surface::Plane { .. }));
    }
}
