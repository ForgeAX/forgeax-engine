//! Rigid-body placements and exact rigid transforms over all analytic and NURBS B-Rep entities,
//! matching `@forgeax/engine-modeling`'s `src/brep/transform.ts`.

use crate::brep::types::{
    brep_fail, BrepDetailCode, BrepShape, Curve, Frame, Surface, Vertex,
};
use crate::brep::vec::P3;
use crate::dmath::{cos, sin};
use crate::nurbs::types::{NurbsCurve, NurbsSurface};
use crate::ops::bevel_full::BevelError;

const EPS: f64 = 1e-9;

/// A rigid placement: a proper rotation (rows of `rot` are its axes) followed by a translation.
/// Only rigid motions are accepted, so distances, angles, and every pcurve in face `(u, v)` are preserved.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Placement {
    pub rot: [P3; 3],
    pub t: P3,
}

/// The identity placement.
pub const IDENTITY_PLACEMENT: Placement = Placement {
    rot: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
    t: [0.0, 0.0, 0.0],
};

fn det3(r: &[P3; 3]) -> f64 {
    let [a, b, c] = *r;
    a[0] * (b[1] * c[2] - b[2] * c[1])
        - a[1] * (b[0] * c[2] - b[2] * c[0])
        + a[2] * (b[0] * c[1] - b[1] * c[0])
}

/// True when `rot` is finite, orthonormal (`rot * rot^T == I`), and proper (`det(rot) == +1`) within `1e-9`.
pub fn is_rigid(rot: &[P3; 3]) -> bool {
    for i in 0..3 {
        for j in 0..3 {
            let ri = rot[i];
            let rj = rot[j];
            let d = ri[0] * rj[0] + ri[1] * rj[1] + ri[2] * rj[2];
            let target = if i == j { 1.0 } else { 0.0 };
            if !((d - target).abs() <= EPS) {
                return false;
            }
        }
    }
    (det3(rot) - 1.0).abs() <= EPS
}

/// Rotation about a coordinate axis (`0 = X`, `1 = Y`, `2 = Z`) by `angle` radians (right-handed).
pub fn axis_rotation(axis: usize, angle: f64) -> [P3; 3] {
    let c = cos(angle);
    let s = sin(angle);
    match axis {
        0 => [[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]],
        1 => [[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]],
        _ => [[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]],
    }
}

/// Apply rigid placement to a 3D point (`rot * v + t`).
#[inline]
pub fn apply_point(p: &Placement, v: P3) -> P3 {
    let r = &p.rot;
    [
        r[0][0] * v[0] + r[0][1] * v[1] + r[0][2] * v[2] + p.t[0],
        r[1][0] * v[0] + r[1][1] * v[1] + r[1][2] * v[2] + p.t[1],
        r[2][0] * v[0] + r[2][1] * v[1] + r[2][2] * v[2] + p.t[2],
    ]
}

/// Rotate a direction vector only (`rot * v`); translation does not affect directions.
#[inline]
pub fn apply_dir(p: &Placement, v: P3) -> P3 {
    let r = &p.rot;
    [
        r[0][0] * v[0] + r[0][1] * v[1] + r[0][2] * v[2],
        r[1][0] * v[0] + r[1][1] * v[1] + r[1][2] * v[2],
        r[2][0] * v[0] + r[2][1] * v[1] + r[2][2] * v[2],
    ]
}

fn frame_of(p: &Placement, f: &Frame) -> Frame {
    Frame {
        o: apply_point(p, f.o),
        x: apply_dir(p, f.x),
        y: apply_dir(p, f.y),
        z: apply_dir(p, f.z),
    }
}

fn placed_nurbs_curve(p: &Placement, c: &NurbsCurve) -> NurbsCurve {
    NurbsCurve {
        degree: c.degree,
        points: c.points.iter().map(|&q| apply_point(p, q)).collect(),
        weights: c.weights.clone(),
        knots: c.knots.clone(),
    }
}

fn placed_nurbs_surface(p: &Placement, s: &NurbsSurface) -> NurbsSurface {
    NurbsSurface {
        degree_u: s.degree_u,
        degree_v: s.degree_v,
        nu: s.nu,
        nv: s.nv,
        points: s.points.iter().map(|&q| apply_point(p, q)).collect(),
        weights: s.weights.clone(),
        knots_u: s.knots_u.clone(),
        knots_v: s.knots_v.clone(),
    }
}

fn surface_of(p: &Placement, s: &Surface) -> Surface {
    match s {
        Surface::Plane { frame } => Surface::Plane {
            frame: frame_of(p, frame),
        },
        Surface::Cylinder { frame, radius } => Surface::Cylinder {
            frame: frame_of(p, frame),
            radius: *radius,
        },
        Surface::Sphere { frame, radius } => Surface::Sphere {
            frame: frame_of(p, frame),
            radius: *radius,
        },
        Surface::Cone {
            frame,
            radius,
            half_angle,
        } => Surface::Cone {
            frame: frame_of(p, frame),
            radius: *radius,
            half_angle: *half_angle,
        },
        Surface::Torus {
            frame,
            major,
            minor,
        } => Surface::Torus {
            frame: frame_of(p, frame),
            major: *major,
            minor: *minor,
        },
        Surface::Nurbs(ns) => Surface::Nurbs(placed_nurbs_surface(p, ns)),
    }
}

fn curve_of(p: &Placement, c: &Curve) -> Curve {
    match c {
        Curve::Line { o, d } => Curve::Line {
            o: apply_point(p, *o),
            d: apply_dir(p, *d),
        },
        Curve::Circle { frame, radius } => Curve::Circle {
            frame: frame_of(p, frame),
            radius: *radius,
        },
        Curve::Ellipse { frame, a, b } => Curve::Ellipse {
            frame: frame_of(p, frame),
            a: *a,
            b: *b,
        },
        Curve::Nurbs(nc) => Curve::Nurbs(placed_nurbs_curve(p, nc)),
    }
}

fn vertex_of(p: &Placement, v: &Vertex) -> Vertex {
    Vertex {
        p: apply_point(p, v.p),
        tol: v.tol,
    }
}

/// Move a shape rigidly across all 6 surface kinds, 4 curve kinds, and vertices.
/// Topology, pcurves, and tolerances are preserved unchanged.
pub fn transform_shape(shape: &BrepShape, placement: &Placement) -> Result<BrepShape, BevelError> {
    if !is_rigid(&placement.rot) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a proper rotation (orthonormal, det +1)",
            None,
        );
    }
    Ok(BrepShape {
        tol: shape.tol,
        max_tol: shape.max_tol,
        vertices: shape.vertices.iter().map(|v| vertex_of(placement, v)).collect(),
        curves: shape.curves.iter().map(|c| curve_of(placement, c)).collect(),
        surfaces: shape.surfaces.iter().map(|s| surface_of(placement, s)).collect(),
        edges: shape.edges.clone(),
        coedges: shape.coedges.clone(),
        loops: shape.loops.clone(),
        faces: shape.faces.clone(),
        shells: shape.shells.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::curves::curve_point;
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::types::{Coedge, Edge, Face, Loop, PCurve, Shell};
    use crate::brep::vec::dist3;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn mat_mul(a: &[P3; 3], b: &[P3; 3]) -> [P3; 3] {
        let mut out = [[0.0; 3]; 3];
        for i in 0..3 {
            for j in 0..3 {
                out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
            }
        }
        out
    }

    #[test]
    fn rigid_transform_preserves_all_surface_and_curve_kinds_and_rational_nurbs() {
        let f = make_frame([0.2, -0.5, 1.1], [0.3, 1.0, 0.2], Some([1.0, 0.0, 0.0]));
        let s2 = FRAC_1_SQRT_2;
        let rational_arc_surf = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 0.0, 1.0],
                [1.0, 1.0, 0.0],
                [1.0, 1.0, 1.0],
                [0.0, 1.0, 0.0],
                [0.0, 1.0, 1.0],
            ],
            weights: Some(vec![1.0, 1.0, s2, s2, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let rational_curve = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [0.0, 1.0, 0.0]],
            weights: Some(vec![1.0, s2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };

        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![Vertex { p: [1.0, -2.0, 3.0], tol: 1e-6 }],
            curves: vec![
                Curve::Line { o: [0.0, 1.0, 0.0], d: [1.0, 0.0, 0.0] },
                Curve::Circle { frame: f, radius: 1.5 },
                Curve::Ellipse { frame: f, a: 2.0, b: 1.0 },
                Curve::Nurbs(rational_curve),
            ],
            surfaces: vec![
                Surface::Plane { frame: f },
                Surface::Cylinder { frame: f, radius: 1.5 },
                Surface::Sphere { frame: f, radius: 2.0 },
                Surface::Cone { frame: f, radius: 1.0, half_angle: 0.3 },
                Surface::Torus { frame: f, major: 3.0, minor: 0.7 },
                Surface::Nurbs(rational_arc_surf),
            ],
            edges: vec![Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 0, tol: 1e-6 }],
            coedges: vec![Coedge {
                edge: 0,
                reversed: false,
                pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] },
            }],
            loops: vec![Loop { coedges: vec![0], outer: true }],
            faces: vec![Face {
                surface: 0,
                loops: vec![0],
                reversed: false,
                label: "a".to_string(),
                role: "b".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        };

        let rot = mat_mul(&axis_rotation(2, 0.7), &mat_mul(&axis_rotation(1, -0.4), &axis_rotation(0, 1.1)));
        let placement = Placement { rot, t: [3.2, -1.7, 5.4] };
        let moved = transform_shape(&shape, &placement).expect("rigid transform");

        assert_eq!(moved.coedges, shape.coedges);
        assert_eq!(moved.tol, shape.tol);
        assert_eq!(moved.max_tol, shape.max_tol);
        assert!(dist3(moved.vertices[0].p, apply_point(&placement, shape.vertices[0].p)) < 1e-14);

        for (s0, s1) in shape.surfaces.iter().zip(moved.surfaces.iter()) {
            for (u, v) in [(0.2, 0.3), (0.7, 0.5), (0.9, 0.8)] {
                let p0 = apply_point(&placement, surface_point(s0, u, v));
                let p1 = surface_point(s1, u, v);
                assert!(dist3(p0, p1) < 1e-12, "surface {:?} mismatch", s0.kind());
            }
        }
        for (c0, c1) in shape.curves.iter().zip(moved.curves.iter()) {
            for t in [0.0, 0.35, 0.8] {
                let p0 = apply_point(&placement, curve_point(c0, t));
                let p1 = curve_point(c1, t);
                assert!(dist3(p0, p1) < 1e-12, "curve {} mismatch", c0.kind_str());
            }
        }
    }

    #[test]
    fn rejects_reflection_and_non_orthonormal_matrices() {
        let shape = BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![],
            curves: vec![],
            surfaces: vec![],
            edges: vec![],
            coedges: vec![],
            loops: vec![],
            faces: vec![],
            shells: vec![],
        };
        let reflection = Placement {
            rot: [[-1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            t: [0.0; 3],
        };
        let err = transform_shape(&shape, &reflection).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        let scaled = Placement {
            rot: [[2.0, 0.0, 0.0], [0.0, 2.0, 0.0], [0.0, 0.0, 2.0]],
            t: [0.0; 3],
        };
        assert!(transform_shape(&shape, &scaled).is_err());

        let nan_rot = Placement {
            rot: [[f64::NAN, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            t: [0.0; 3],
        };
        assert!(transform_shape(&shape, &nan_rot).is_err());
    }
}
