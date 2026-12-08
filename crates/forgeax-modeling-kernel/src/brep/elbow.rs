//! Hollow 90-degree pipe elbow builder (`pipe_elbow`), matching `@forgeax/engine-modeling`'s
//! `src/brep/elbow.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Curve, Frame, Surface};
use crate::brep::vec::{HALF_PI, P3, TWO_PI};
use crate::ops::bevel_full::BevelError;

/// Options for [`pipe_elbow`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PipeElbowOptions {
    /// Centreline bend radius about the z axis; must exceed `outer`.
    pub bend: f64,
    /// Outer tube radius.
    pub outer: f64,
    /// Bore radius, `0 < inner < outer`.
    pub inner: f64,
    /// Length of each straight leg measured from the bend tangent point.
    pub leg: f64,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub label: Option<String>,
}

fn bad<T>(why: &str) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, None)
}

/// A hollow 90 degree pipe elbow in the xy plane.
///
/// The centreline runs along `-y` from `(R, 0, 0)` into a quarter bend of radius `R` about the z
/// axis, ending at `(0, R, 0)`, then along `-x`. Built from six bands (two straight legs and one
/// quarter torus, for the outer wall and the bore) and two planar annular end caps; the bore faces
/// are reversed so their normals point into the bore.
///
/// Volume follows Pappus on the annulus: `A (2 L + pi R / 2)`.
pub fn pipe_elbow(options: &PipeElbowOptions) -> Result<BrepShape, BevelError> {
    let r = options.bend;
    let ro = options.outer;
    let ri = options.inner;
    let l = options.leg;
    if !(ri.is_finite() && ri > 0.0) {
        return bad("inner is a finite number greater than 0");
    }
    if !(ro.is_finite() && ri < ro) {
        return bad("outer is greater than inner");
    }
    if !(r.is_finite() && ro < r) {
        return bad("bend is greater than outer");
    }
    if !(l.is_finite() && l > 0.0) {
        return bad("leg is a finite number greater than 0");
    }

    let mut asm = ShapeAssembler::create(
        2.0 * (r + ro + l),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let label = options.label.as_deref().unwrap_or("pipe-elbow");

    let mut lines: BTreeMap<String, usize> = BTreeMap::new();
    let mut circles: BTreeMap<String, usize> = BTreeMap::new();
    let mut arcs: BTreeMap<String, usize> = BTreeMap::new();

    let mut circle = |asm: &mut ShapeAssembler, key: String, frame: Frame, radius: f64| -> LoopEdge {
        let edge = *circles.entry(key).or_insert_with(|| {
            let c = asm.curve(Curve::Circle { frame, radius });
            asm.edge(c, 0.0, TWO_PI)
        });
        LoopEdge::new(edge)
    };
    let mut seam = |asm: &mut ShapeAssembler, key: String, a: P3, d: P3, length: f64| -> LoopEdge {
        let edge = *lines.entry(key).or_insert_with(|| {
            let c = asm.curve(Curve::Line { o: a, d });
            asm.edge(c, 0.0, length)
        });
        LoopEdge::new(edge)
    };
    let mut arc = |asm: &mut ShapeAssembler, key: String, radius: f64| -> LoopEdge {
        let edge = *arcs.entry(key).or_insert_with(|| {
            let frame = Frame {
                o: [0.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            };
            let c = asm.curve(Curve::Circle { frame, radius });
            asm.edge(c, 0.0, HALF_PI)
        });
        LoopEdge::new(edge)
    };

    // Leg A: joint at y = 0, far end at y = -L; axis is frame z = -y. Leg B mirrors it: joint at
    // x = 0, far end at x = -L; axis is frame z = -x.
    let frame_a = Frame {
        o: [r, 0.0, 0.0],
        x: [1.0, 0.0, 0.0],
        y: [0.0, 0.0, 1.0],
        z: [0.0, -1.0, 0.0],
    };
    let frame_b = Frame {
        o: [0.0, r, 0.0],
        x: [0.0, 1.0, 0.0],
        y: [0.0, 0.0, -1.0],
        z: [-1.0, 0.0, 0.0],
    };
    let far_a = Frame {
        o: [r, -l, 0.0],
        ..frame_a
    };
    let far_b = Frame {
        o: [-l, r, 0.0],
        ..frame_b
    };
    let frame_torus = Frame {
        o: [0.0, 0.0, 0.0],
        x: [1.0, 0.0, 0.0],
        y: [0.0, 1.0, 0.0],
        z: [0.0, 0.0, 1.0],
    };

    let mut faces: Vec<usize> = Vec::with_capacity(8);
    let mut first_err: Option<BevelError> = None;

    for &(inside, radius, tag) in &[(false, ro, "o"), (true, ri, "i")] {
        let reversed = inside;
        for &(near, far, name) in &[(frame_a, far_a, "a"), (frame_b, far_b, "b")] {
            let surface = asm.surface(Surface::Cylinder {
                frame: near,
                radius,
            });
            let d = near.z;
            let start: P3 = [
                near.o[0] + near.x[0] * radius,
                near.o[1] + near.x[1] * radius,
                near.o[2] + near.x[2] * radius,
            ];
            let loop_edges = [
                circle(&mut asm, format!("joint-{tag}-{name}"), near, radius),
                seam(&mut asm, format!("seam-{tag}-{name}"), start, d, l),
                circle(&mut asm, format!("far-{tag}-{name}"), far, radius),
                seam(&mut asm, format!("seam-{tag}-{name}"), start, d, l),
            ];
            match asm.add_loop(surface, &loop_edges, true) {
                Ok(lp) => {
                    faces.push(asm.face(surface, vec![lp], reversed, format!("{label}.{tag}.{name}"), ""));
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }
        let torus = asm.surface(Surface::Torus {
            frame: frame_torus,
            major: r,
            minor: radius,
        });
        let loop_edges = [
            circle(&mut asm, format!("joint-{tag}-a"), frame_a, radius),
            arc(&mut asm, format!("arc-{tag}"), r + radius),
            circle(&mut asm, format!("joint-{tag}-b"), frame_b, radius),
            arc(&mut asm, format!("arc-{tag}"), r + radius),
        ];
        match asm.add_loop(torus, &loop_edges, true) {
            Ok(lp) => {
                faces.push(asm.face(torus, vec![lp], reversed, format!("{label}.{tag}.bend"), ""));
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }

    for &(far, name) in &[(far_a, "a"), (far_b, "b")] {
        let cap = asm.surface(Surface::Plane { frame: far });
        let outer_edge = circle(&mut asm, format!("far-o-{name}"), far, ro);
        let inner_edge = circle(&mut asm, format!("far-i-{name}"), far, ri);
        let outer_loop = asm.add_loop(cap, &[outer_edge], true);
        let inner_loop = asm.add_loop(cap, &[inner_edge], false);
        match (outer_loop, inner_loop) {
            (Ok(ol), Ok(il)) => {
                faces.push(asm.face(cap, vec![ol, il], false, format!("{label}.cap.{name}"), ""));
            }
            (Err(e), _) | (Ok(_), Err(e)) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }

    if let Some(err) = first_err {
        return Err(err);
    }
    asm.shell(faces);
    asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;

    #[test]
    fn pipe_elbow_matches_pappus_volume_and_area() {
        let bend = 5.0;
        let outer = 1.5;
        let inner = 1.0;
        let leg = 3.0;
        let shape = pipe_elbow(&PipeElbowOptions {
            bend,
            outer,
            inner,
            leg,
            ..Default::default()
        })
        .unwrap();
        let report = validate(&shape);
        assert!(report.ok, "issues: {:?}", report.issues);
        assert_eq!(shape.faces.len(), 8);
        assert_eq!(shape.faces[0].label, "pipe-elbow.o.a");
        assert_eq!(shape.faces[2].label, "pipe-elbow.o.bend");
        assert_eq!(shape.faces[3].label, "pipe-elbow.i.a");
        assert_eq!(shape.faces[6].label, "pipe-elbow.cap.a");
        assert_eq!(shape.faces[7].label, "pipe-elbow.cap.b");

        let annulus = PI * (outer * outer - inner * inner);
        let path_len = 2.0 * leg + (PI * bend) / 2.0;
        let expected_vol = annulus * path_len;
        let expected_area = 2.0 * annulus + 2.0 * PI * (outer + inner) * path_len;
        let m = measure(&shape).unwrap();
        assert!((m.volume - expected_vol).abs() < 1e-9);
        assert!((m.area - expected_area).abs() < 1e-9);
    }

    #[test]
    fn pipe_elbow_rejects_bad_radii() {
        assert_eq!(
            pipe_elbow(&PipeElbowOptions {
                bend: 5.0,
                outer: 1.0,
                inner: 1.0,
                leg: 2.0,
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            pipe_elbow(&PipeElbowOptions {
                bend: 1.5,
                outer: 1.5,
                inner: 1.0,
                leg: 2.0,
                ..Default::default()
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }
}
