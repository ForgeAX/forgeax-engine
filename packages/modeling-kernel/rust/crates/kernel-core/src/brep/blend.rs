//! Closed-form 3D-to-2D blend section extraction (`extrusion` and `revolution` families),
//! section-point curve sweeping, and shape-edge side extraction, matching
//! `@forgeax/engine-modeling`'s `src/brep/blend.ts`.

use crate::brep::curves::{curve_point, curve_tangent};
use crate::brep::section2d::{partial, Element2};
use crate::brep::surfaces::{surface_derivatives, surface_inverse};
use crate::brep::types::{BrepShape, Curve, Frame, Surface};
use crate::brep::vec::{cross3, dot3, len3, madd3, scale3, sub3, unit3, P2, P3};
use crate::dmath::{cos, hypot2, sin};
use crate::ops::bevel_full::BevelError;

/// One side of an edge: the face's surface, its orientation, and the unit direction into the face across the edge.
#[derive(Debug, Clone, PartialEq)]
pub struct BlendSide {
    pub surface: Surface,
    pub reversed: bool,
    pub inward: P3,
}

/// Symmetry family in which a closed-form blend section is constructed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlendFamily {
    Extrusion,
    Revolution,
}

impl BlendFamily {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Extrusion => "extrusion",
            Self::Revolution => "revolution",
        }
    }
}

/// The 2D section in which a blend between two analytic faces is solved in closed form.
///
/// - `Extrusion`: both faces are invariant along the line edge (planes containing it, cylinders
///   parallel to it); the section is the plane through `origin` normal to `axis`, with basis `x`, `y`.
/// - `Revolution`: both faces are invariant about the circle edge's axis; section coordinates are
///   `(radius, height)` in the half plane through `x`, measured from the circle center `origin` along `axis`.
#[derive(Debug, Clone, PartialEq)]
pub struct BlendSection {
    pub family: BlendFamily,
    pub origin: P3,
    pub axis: P3,
    pub x: P3,
    pub y: P3,
    /// The edge curve; every blend curve keeps its parameter.
    pub edge: Curve,
    pub a: Element2,
    pub b: Element2,
    pub ta: P2,
    pub tb: P2,
    /// The edge point in section coordinates.
    pub at: P2,
}

/// Alias matching TypeScript `Section` from `src/brep/blend.ts`.
pub type Section = BlendSection;

/// Angle within which two directions count as parallel (the pcurve closed-form threshold).
const PARALLEL: f64 = 1e-9;

#[inline]
fn parallel(a: P3, b: P3) -> bool {
    len3(cross3(a, b)) < PARALLEL
}

#[inline]
fn on_axis(o: P3, axis_point: P3, axis: P3, scale: f64) -> bool {
    let d = sub3(o, axis_point);
    len3(sub3(d, scale3(axis, dot3(d, axis)))) < PARALLEL * scale.max(1.0)
}

fn non_analytic<T>(side: &str, s: &Surface, family: &str) -> Result<T, BevelError> {
    partial(
        "blend-nonanalytic",
        format!("a face pair with a closed-form {family} blend"),
        Some(&format!(
            "\"side\":\"{side}\",\"surface\":\"{}\"",
            s.kind_str()
        )),
    )
}

fn extrusion_element(
    side: &BlendSide,
    name: &str,
    origin: P3,
    axis: P3,
    x: P3,
    y: P3,
) -> Result<Element2, BevelError> {
    let proj = |q: P3| -> P2 {
        let d = sub3(q, origin);
        [dot3(d, x), dot3(d, y)]
    };
    let sign: i8 = if side.reversed { -1 } else { 1 };
    let sf = sign as f64;
    match &side.surface {
        Surface::Plane { frame } if dot3(frame.z, axis).abs() < PARALLEL => {
            let n = scale3(frame.z, sf);
            Ok(Element2::Line {
                p: proj(frame.o),
                n: [dot3(n, x), dot3(n, y)],
            })
        }
        Surface::Cylinder { frame, radius } if parallel(frame.z, axis) => Ok(Element2::Arc {
            c: proj(frame.o),
            r: *radius,
            sign,
        }),
        _ => non_analytic(name, &side.surface, "extrusion"),
    }
}

fn revolution_element(
    side: &BlendSide,
    name: &str,
    origin: P3,
    axis: P3,
) -> Result<Element2, BevelError> {
    let surface = &side.surface;
    let Some(f) = surface.frame() else {
        return non_analytic(name, surface, "revolution");
    };
    let sign: i8 = if side.reversed { -1 } else { 1 };
    let sf = sign as f64;
    let h = dot3(sub3(f.o, origin), axis);
    if matches!(surface, Surface::Plane { .. }) {
        if !parallel(f.z, axis) {
            return non_analytic(name, surface, "revolution");
        }
        return Ok(Element2::Line {
            p: [0.0, h],
            n: [0.0, sf * dot3(f.z, axis)],
        });
    }
    let scale = match surface {
        Surface::Cylinder { radius, .. }
        | Surface::Sphere { radius, .. }
        | Surface::Cone { radius, .. } => *radius,
        Surface::Torus { major, .. } => *major,
        Surface::Plane { .. } | Surface::Nurbs(_) => unreachable!(),
    };
    if !on_axis(f.o, origin, axis, scale) {
        return non_analytic(name, surface, "revolution");
    }
    if let Surface::Sphere { radius, .. } = surface {
        return Ok(Element2::Arc {
            c: [0.0, h],
            r: *radius,
            sign,
        });
    }
    if !parallel(f.z, axis) {
        return non_analytic(name, surface, "revolution");
    }
    let up = dot3(f.z, axis);
    match surface {
        Surface::Cylinder { radius, .. } => Ok(Element2::Line {
            p: [*radius, 0.0],
            n: [sf, 0.0],
        }),
        Surface::Torus { major, minor, .. } => Ok(Element2::Arc {
            c: [*major, h],
            r: *minor,
            sign,
        }),
        Surface::Cone {
            radius,
            half_angle,
            ..
        } => {
            let ca = cos(*half_angle);
            let sa = sin(*half_angle);
            Ok(Element2::Line {
                p: [*radius, h],
                n: [sf * ca, -sf * sa * up],
            })
        }
        Surface::Plane { .. } | Surface::Sphere { .. } | Surface::Nurbs(_) => unreachable!(),
    }
}

/// The closed-form section of an edge between two faces at edge parameter `t`, or `model-partial`
/// `blend-nonanalytic` when the pair is neither an extrusion nor a revolution pair.
pub fn section_of(
    edge: &Curve,
    t: f64,
    a: &BlendSide,
    b: &BlendSide,
) -> Result<BlendSection, BevelError> {
    let (family, origin, axis, x, y) = match edge {
        Curve::Line { o, d } => {
            let axis = unit3(*d);
            let x = unit3(sub3(a.inward, scale3(axis, dot3(a.inward, axis))));
            (BlendFamily::Extrusion, *o, axis, x, cross3(axis, x))
        }
        Curve::Circle { frame, .. } => (
            BlendFamily::Revolution,
            frame.o,
            frame.z,
            frame.x,
            frame.y,
        ),
        _ => {
            return partial(
                "blend-nonanalytic",
                "a line or circle edge",
                Some(&format!("\"curve\":\"{}\"", edge.kind_str())),
            );
        }
    };
    let p = curve_point(edge, t);
    let (ea, eb, ta_raw, tb_raw, at) = match family {
        BlendFamily::Extrusion => {
            let ea = extrusion_element(a, "a", origin, axis, x, y)?;
            let eb = extrusion_element(b, "b", origin, axis, x, y)?;
            let proj = |v: P3, is_point: bool| -> P2 {
                let d = if is_point { sub3(v, origin) } else { v };
                [dot3(d, x), dot3(d, y)]
            };
            (
                ea,
                eb,
                proj(a.inward, false),
                proj(b.inward, false),
                proj(p, true),
            )
        }
        BlendFamily::Revolution => {
            let ea = revolution_element(a, "a", origin, axis)?;
            let eb = revolution_element(b, "b", origin, axis)?;
            let rel = sub3(p, origin);
            let radial = unit3(sub3(rel, scale3(axis, dot3(rel, axis))));
            let proj = |v: P3, is_point: bool| -> P2 {
                let d = if is_point { sub3(v, origin) } else { v };
                [dot3(d, radial), dot3(d, axis)]
            };
            (
                ea,
                eb,
                proj(a.inward, false),
                proj(b.inward, false),
                proj(p, true),
            )
        }
    };
    let unit2 = |q: P2| -> P2 {
        let l = hypot2(q[0], q[1]);
        [q[0] / l, q[1] / l]
    };
    Ok(BlendSection {
        family,
        origin,
        axis,
        x,
        y,
        edge: edge.clone(),
        a: ea,
        b: eb,
        ta: unit2(ta_raw),
        tb: unit2(tb_raw),
        at,
    })
}

/// A section point as the 3D curve it sweeps, keeping the edge parameter.
pub fn swept_curve(s: &BlendSection, q: P2) -> Curve {
    match (&s.family, &s.edge) {
        (BlendFamily::Extrusion, Curve::Line { o, d }) => Curve::Line {
            o: madd3(madd3(*o, s.x, q[0]), s.y, q[1]),
            d: *d,
        },
        (BlendFamily::Revolution, Curve::Circle { frame, .. }) => Curve::Circle {
            frame: Frame {
                o: madd3(frame.o, frame.z, q[1]),
                x: frame.x,
                y: frame.y,
                z: frame.z,
            },
            radius: q[0],
        },
        _ => unreachable!("BlendSection family matches edge curve kind"),
    }
}

/// Map a face of a shape to its blend side across a coedge: the inward direction is `(du x dv) x edge tangent`.
pub fn side_of(shape: &BrepShape, face: usize, coedge: usize, t: f64) -> BlendSide {
    let f = &shape.faces[face];
    let co = &shape.coedges[coedge];
    let e = &shape.edges[co.edge];
    let surface = &shape.surfaces[f.surface];
    let curve = &shape.curves[e.curve as usize];
    let pt = curve_point(curve, t);
    let inv = surface_inverse(surface, pt);
    let ders = surface_derivatives(surface, inv.u, inv.v);
    // Loops are counter-clockwise in (u, v) regardless of `reversed`, so the interior lies left of
    // the traversal about du x dv.
    let tangent = scale3(curve_tangent(curve, t), if co.reversed { -1.0 } else { 1.0 });
    BlendSide {
        surface: surface.clone(),
        reversed: f.reversed,
        inward: unit3(cross3(cross3(ders.du, ders.dv), tangent)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::adjacency::edge_faces;
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::vec::dist3;

    #[test]
    fn section_of_box_edge_is_extrusion_and_sweeps_parallel_line() {
        let bx = build_box(&BoxOptions {
            size: [2.0, 2.0, 2.0],
            ..Default::default()
        })
        .unwrap();
        let ef = edge_faces(&bx, 0).unwrap();
        let e = bx.edges[0];
        let t = (e.t0 + e.t1) / 2.0;
        let sa = side_of(&bx, ef.faces[0], ef.coedges[0], t);
        let sb = side_of(&bx, ef.faces[1], ef.coedges[1], t);
        let curve = &bx.curves[e.curve as usize];
        let sec = section_of(curve, t, &sa, &sb).unwrap();
        assert_eq!(sec.family, BlendFamily::Extrusion);
        assert!(matches!(sec.a, Element2::Line { .. }));
        assert!(matches!(sec.b, Element2::Line { .. }));
        let swept = swept_curve(&sec, sec.at);
        assert!(dist3(curve_point(&swept, t), curve_point(curve, t)) < 1e-12);
    }

    #[test]
    fn section_of_cylinder_rim_is_revolution_and_rejects_ellipse_edge() {
        let cyl = build_cylinder(&CylinderOptions {
            radius: 2.0,
            height: 4.0,
            ..Default::default()
        })
        .unwrap();
        // Find a circular edge
        let circ_edge_idx = cyl
            .edges
            .iter()
            .position(|e| e.curve >= 0 && matches!(cyl.curves[e.curve as usize], Curve::Circle { .. }))
            .unwrap();
        let ef = edge_faces(&cyl, circ_edge_idx).unwrap();
        let e = cyl.edges[circ_edge_idx];
        let t = (e.t0 + e.t1) / 2.0;
        let sa = side_of(&cyl, ef.faces[0], ef.coedges[0], t);
        let sb = side_of(&cyl, ef.faces[1], ef.coedges[1], t);
        let curve = &cyl.curves[e.curve as usize];
        let sec = section_of(curve, t, &sa, &sb).unwrap();
        assert_eq!(sec.family, BlendFamily::Revolution);
        assert!((sec.at[0] - 2.0).abs() < 1e-12);
        let swept = swept_curve(&sec, sec.at);
        assert!(dist3(curve_point(&swept, t), curve_point(curve, t)) < 1e-12);

        // Non-line/circle curve fails with blend-nonanalytic
        let ellipse = Curve::Ellipse {
            frame: Frame {
                o: [0.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
            a: 2.0,
            b: 1.0,
        };
        let err = section_of(&ellipse, 0.0, &sa, &sb).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"blend-nonanalytic\""));
        assert!(err.detail_json.contains("\"curve\":\"ellipse\""));
    }
}
