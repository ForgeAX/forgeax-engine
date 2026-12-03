//! Rolling-ball constant-radius fillet geometry (`fillet_between`, `edge_sides`,
//! `fillet_edge_geometry`) and closed-form filleted solid builders (`fillet_box`,
//! `fillet_cylinder`, `fillet_prism`), matching `@forgeax/engine-modeling`'s `src/brep/fillet.ts`.

use std::collections::BTreeMap;

use crate::brep::adjacency::edge_faces;
use crate::brep::assembler::{LoopEdge, ShapeAssembler};
use crate::brep::blend::{section_of, side_of, swept_curve, BlendFamily, BlendSection, BlendSide};
use crate::brep::section2d::{fillet_corner, fmt_json_f64, normal_at, partial};
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{brep_fail, BrepDetailCode, BrepShape, Curve, Frame, Surface};
use crate::brep::vec::{
    cross3, dot3, madd3, scale3, sub3, unit3, HALF_PI, P2, P3, TWO_PI,
};
use crate::dmath::{atan2, cos, hypot2, hypot3, sin};
use crate::ops::bevel_full::BevelError;

/// Closed-form blend geometry of one edge: the blend surface with its orientation, the spine (the
/// ball-center path, or the corner for a chamfer) and the two contact curves, all parameterized by
/// the edge parameter. `section` keeps the 2D solution for topology rebuilds.
#[derive(Debug, Clone, PartialEq)]
pub struct EdgeBlend {
    pub family: BlendFamily,
    pub convex: bool,
    pub surface: Surface,
    /// The blend face's outward normal is the surface normal flipped.
    pub reversed: bool,
    /// Fillet: ball-center curve, absent when it collapses onto the axis (a sphere cap).
    /// Chamfer: the original edge.
    pub spine: Option<Curve>,
    pub contact_a: Curve,
    pub contact_b: Curve,
    pub section: BlendSection,
    /// Section coordinates of the spine (center) and the two contacts.
    pub center: P2,
    pub a: P2,
    pub b: P2,
}

/// The two sides of a manifold edge of a shape, evaluated at the edge's mid parameter.
#[derive(Debug, Clone, PartialEq)]
pub struct EdgeSides {
    pub edge: Curve,
    pub t: f64,
    pub a: BlendSide,
    pub b: BlendSide,
}

const ON_AXIS: f64 = 1e-9;

const AXES: [P3; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

#[inline]
fn bad_arg<T>(why: &str, extra_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, why, extra_json)
}

/// The constant-radius rolling-ball fillet of an edge between faces `a` and `b` (sides as seen at
/// edge parameter `t`).
pub fn fillet_between(
    edge: &Curve,
    t: f64,
    a: &BlendSide,
    b: &BlendSide,
    radius: f64,
    tol: f64,
) -> Result<EdgeBlend, BevelError> {
    if !(radius.is_finite() && radius > 2.0 * tol) {
        return bad_arg(
            "a fillet radius greater than twice the tolerance",
            Some(&format!(
                "\"radius\":{},\"tol\":{}",
                fmt_json_f64(radius),
                fmt_json_f64(tol)
            )),
        );
    }
    let sec = section_of(edge, t, a, b)?;
    let corner = fillet_corner(&sec.a, sec.ta, &sec.b, sec.tb, sec.at, radius, tol)?;
    let center = corner.center;
    let convex = corner.convex;
    let pa = corner.a;
    let pb = corner.b;

    let (surface, spine) = match sec.family {
        BlendFamily::Extrusion => {
            let line = swept_curve(&sec, center);
            let o = match &line {
                Curve::Line { o, .. } => *o,
                _ => unreachable!("extrusion swept_curve returns a line"),
            };
            (
                Surface::Cylinder {
                    frame: Frame {
                        o,
                        x: sec.x,
                        y: sec.y,
                        z: sec.axis,
                    },
                    radius,
                },
                Some(line),
            )
        }
        BlendFamily::Revolution => {
            let f = match edge {
                Curve::Circle { frame, .. } => *frame,
                _ => unreachable!("revolution section comes from a circle edge"),
            };
            let frame = Frame {
                o: madd3(f.o, f.z, center[1]),
                x: f.x,
                y: f.y,
                z: f.z,
            };
            if center[0].abs() <= ON_AXIS * radius.max(1.0) {
                (Surface::Sphere { frame, radius }, None)
            } else if center[0] > radius {
                (
                    Surface::Torus {
                        frame,
                        major: center[0],
                        minor: radius,
                    },
                    Some(swept_curve(&sec, center)),
                )
            } else {
                return partial(
                    "blend-spindle",
                    "a ball center farther from the axis than the radius",
                    Some(&format!(
                        "\"center\":{},\"radius\":{}",
                        fmt_json_f64(center[0]),
                        fmt_json_f64(radius)
                    )),
                );
            }
        }
    };

    let out = normal_at(&sec.a, pa);
    let reversed = (pa[0] - center[0]) * out[0] + (pa[1] - center[1]) * out[1] < 0.0;
    let contact_a = swept_curve(&sec, pa);
    let contact_b = swept_curve(&sec, pb);
    Ok(EdgeBlend {
        family: sec.family,
        convex,
        surface,
        reversed,
        spine,
        contact_a,
        contact_b,
        section: sec,
        center,
        a: pa,
        b: pb,
    })
}

/// The two sides of a manifold edge of a shape, at the edge's mid parameter.
pub fn edge_sides(shape: &BrepShape, e: usize) -> Result<EdgeSides, BevelError> {
    let Some(edge) = shape.edges.get(e) else {
        return bad_arg("a regular edge index", Some(&format!("\"edge\":{e}")));
    };
    if edge.curve < 0 {
        return bad_arg("a regular edge index", Some(&format!("\"edge\":{e}")));
    }
    let Some(uses) = edge_faces(shape, e) else {
        return brep_fail(
            BrepDetailCode::EdgeUse,
            "an edge shared by exactly two faces",
            Some(&format!("\"edge\":{e}")),
        );
    };
    let t = (edge.t0 + edge.t1) / 2.0;
    Ok(EdgeSides {
        edge: shape.curves[edge.curve as usize].clone(),
        t,
        a: side_of(shape, uses.faces[0], uses.coedges[0], t),
        b: side_of(shape, uses.faces[1], uses.coedges[1], t),
    })
}

/// [`fillet_between`] for edge `e` of a shape.
pub fn fillet_edge_geometry(
    shape: &BrepShape,
    e: usize,
    radius: f64,
) -> Result<EdgeBlend, BevelError> {
    let sides = edge_sides(shape, e)?;
    fillet_between(&sides.edge, sides.t, &sides.a, &sides.b, radius, shape.tol)
}

// ---- Closed-form filleted primitives (box, cylinder, prism) -------------------------

fn add_loop_face(
    asm: &mut ShapeAssembler,
    faces: &mut Vec<usize>,
    surface: usize,
    edges: &[LoopEdge],
    reversed: bool,
    name: String,
) -> Result<(), BevelError> {
    let lp = asm.add_loop(surface, edges, true)?;
    faces.push(asm.face(surface, vec![lp], reversed, name, ""));
    Ok(())
}

fn cached_edge<K: Ord, F: FnOnce(&mut ShapeAssembler) -> usize>(
    map: &mut BTreeMap<K, usize>,
    asm: &mut ShapeAssembler,
    key: K,
    make: F,
) -> LoopEdge {
    if let Some(&edge) = map.get(&key) {
        return LoopEdge::new(edge);
    }
    let edge = make(asm);
    map.insert(key, edge);
    LoopEdge::new(edge)
}

/// Options for [`fillet_box`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FilletBoxOptions {
    /// Full edge lengths along the world x, y and z.
    pub size: P3,
    /// Radius of every edge fillet and vertex sphere; the box is centered on the origin.
    pub radius: f64,
    pub label: Option<String>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
}

/// A box with all twelve edges filleted by one radius (6 planes, 12 quarter cylinders, 8 octant spheres).
pub fn fillet_box(options: &FilletBoxOptions) -> Result<BrepShape, BevelError> {
    let size = options.size;
    let r = options.radius;
    if !size.iter().all(|s| s.is_finite() && *s > 0.0) {
        return bad_arg("size components are finite and greater than 0", None);
    }
    if !(r.is_finite() && r > 0.0) {
        return bad_arg("radius is a finite number greater than 0", None);
    }
    let half: P3 = [size[0] / 2.0, size[1] / 2.0, size[2] / 2.0];
    if half.iter().any(|&h| !(r < h)) {
        return bad_arg(
            "radius below half of every size component",
            Some("\"reason\":\"radius-too-large\""),
        );
    }
    let inner: P3 = [half[0] - r, half[1] - r, half[2] - r];
    let diag = hypot3(size[0], size[1], size[2]);
    let mut asm = ShapeAssembler::create(
        diag,
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let label = options.label.as_deref().unwrap_or("filleted-box");
    let mut arcs: BTreeMap<(usize, usize), usize> = BTreeMap::new();

    let mut make_arc = |asm: &mut ShapeAssembler, center: P3, pa: P3, pb: P3| -> LoopEdge {
        let va = asm.vertex(pa);
        let vb = asm.vertex(pb);
        let key = if va < vb { (va, vb) } else { (vb, va) };
        cached_edge(&mut arcs, asm, key, |a| {
            let sa = sub3(pa, center);
            let normal = unit3(cross3(sa, sub3(pb, center)));
            let x = unit3(sa);
            let frame = Frame {
                o: center,
                x,
                y: cross3(normal, x),
                z: normal,
            };
            let cid = a.curve(Curve::Circle { frame, radius: r });
            a.edge(cid, 0.0, HALF_PI)
        })
    };

    let mut faces: Vec<usize> = Vec::with_capacity(26);
    for k in 0..3 {
        let i = (k + 1) % 3;
        let j = (k + 2) % 3;
        for s in [1_i8, -1_i8] {
            let sf = s as f64;
            let center = scale3(AXES[k], sf * half[k]);
            let x = AXES[i];
            let z = scale3(AXES[k], sf);
            let y = cross3(z, x);
            let pt = |a: f64, b: f64| -> P3 {
                madd3(madd3(center, x, a * inner[i]), y, b * inner[j])
            };
            let corners = [
                pt(-1.0, -1.0),
                pt(1.0, -1.0),
                pt(1.0, 1.0),
                pt(-1.0, 1.0),
            ];
            let surface = asm.surface(Surface::Plane {
                frame: Frame {
                    o: center,
                    x,
                    y,
                    z,
                },
            });
            let lp: Vec<LoopEdge> = (0..4)
                .map(|n| asm.line(corners[n], corners[(n + 1) % 4]))
                .collect();
            let sign_char = if s > 0 { '+' } else { '-' };
            add_loop_face(
                &mut asm,
                &mut faces,
                surface,
                &lp,
                false,
                format!("{label}.p{k}{sign_char}"),
            )?;
        }
        for si in [1_i8, -1_i8] {
            for sj in [1_i8, -1_i8] {
                let sif = si as f64;
                let sjf = sj as f64;
                let o = madd3(scale3(AXES[i], sif * inner[i]), AXES[j], sjf * inner[j]);
                let x2 = scale3(AXES[i], sif);
                let y2 = scale3(AXES[j], sjf);
                let surface = asm.surface(Surface::Cylinder {
                    frame: Frame {
                        o,
                        x: x2,
                        y: y2,
                        z: cross3(x2, y2),
                    },
                    radius: r,
                });
                let ax = AXES[k];
                let pt = |d: P3, sk: f64| -> P3 { madd3(madd3(o, d, r), ax, sk * inner[k]) };
                let e0 = asm.line(pt(x2, -1.0), pt(x2, 1.0));
                let e1 = make_arc(&mut asm, madd3(o, ax, inner[k]), pt(x2, 1.0), pt(y2, 1.0));
                let e2 = asm.line(pt(y2, 1.0), pt(y2, -1.0));
                let e3 = make_arc(
                    &mut asm,
                    madd3(o, ax, -inner[k]),
                    pt(y2, -1.0),
                    pt(x2, -1.0),
                );
                add_loop_face(
                    &mut asm,
                    &mut faces,
                    surface,
                    &[e0, e1, e2, e3],
                    false,
                    format!("{label}.e{k}{si}{sj}"),
                )?;
            }
        }
    }
    for sx in [1_i8, -1_i8] {
        for sy in [1_i8, -1_i8] {
            for sz in [1_i8, -1_i8] {
                let sxf = sx as f64;
                let syf = sy as f64;
                let szf = sz as f64;
                let c: P3 = [sxf * inner[0], syf * inner[1], szf * inner[2]];
                let pa = madd3(c, AXES[0], sxf * r);
                let pb = madd3(c, AXES[1], syf * r);
                let pc = madd3(c, AXES[2], szf * r);
                let z = scale3(AXES[2], szf);
                let x = scale3(AXES[0], sxf);
                let y = cross3(z, x);
                let surface = asm.surface(Surface::Sphere {
                    frame: Frame { o: c, x, y, z },
                    radius: r,
                });
                let vc = asm.vertex(pc);
                let pole = LoopEdge::with_span(asm.degenerate_edge(vc), [-HALF_PI, 0.0]);
                let ab = make_arc(&mut asm, c, pa, pb);
                let bc = make_arc(&mut asm, c, pb, pc);
                let ca = make_arc(&mut asm, c, pc, pa);
                let lp = if dot3(sub3(pb, c), y) > 0.0 {
                    vec![ab, bc, pole, ca]
                } else {
                    vec![ca, pole, bc, ab]
                };
                add_loop_face(
                    &mut asm,
                    &mut faces,
                    surface,
                    &lp,
                    false,
                    format!("{label}.c{sx}{sy}{sz}"),
                )?;
            }
        }
    }
    asm.shell(faces);
    asm.finish()
}

/// Options for [`fillet_cylinder`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FilletCylinderOptions {
    /// Cylinder radius about the z axis.
    pub radius: f64,
    /// Height from `z = 0` to `z = height`.
    pub height: f64,
    /// Radius of the rounded circular edge at both the bottom and the top rim.
    pub fillet: f64,
    pub label: Option<String>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
}

/// A solid cylinder with both circular rim edges rounded by one radius.
pub fn fillet_cylinder(options: &FilletCylinderOptions) -> Result<BrepShape, BevelError> {
    let cap_r = options.radius;
    let cap_h = options.height;
    let r = options.fillet;
    if !(cap_r.is_finite() && cap_r > 0.0) {
        return bad_arg("radius is a finite number greater than 0", None);
    }
    if !(cap_h.is_finite() && cap_h > 0.0) {
        return bad_arg("height is a finite number greater than 0", None);
    }
    if !(r.is_finite() && r > 0.0) {
        return bad_arg("fillet is a finite number greater than 0", None);
    }
    if !(r < cap_r) {
        return bad_arg(
            "fillet is less than radius",
            Some("\"reason\":\"fillet-too-large\""),
        );
    }
    if !(2.0 * r < cap_h) {
        return bad_arg(
            "fillet leaves a straight side",
            Some("\"reason\":\"fillet-too-large\""),
        );
    }

    let a = cap_r - r;
    let mut asm = ShapeAssembler::create(
        2.0 * (cap_r + cap_h),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    let label = options.label.as_deref().unwrap_or("filleted-cylinder");
    let mut cache: BTreeMap<&'static str, usize> = BTreeMap::new();
    let at_z = |z: f64| -> Frame {
        Frame {
            o: [0.0, 0.0, z],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        }
    };

    let c_bot_inner = cached_edge(&mut cache, &mut asm, "c:bot-a", |asm| {
        let cid = asm.curve(Curve::Circle {
            frame: at_z(0.0),
            radius: a,
        });
        asm.edge(cid, 0.0, TWO_PI)
    });
    let c_top_inner = cached_edge(&mut cache, &mut asm, "c:top-a", |asm| {
        let cid = asm.curve(Curve::Circle {
            frame: at_z(cap_h),
            radius: a,
        });
        asm.edge(cid, 0.0, TWO_PI)
    });
    let c_bot_outer = cached_edge(&mut cache, &mut asm, "c:bot-R", |asm| {
        let cid = asm.curve(Curve::Circle {
            frame: at_z(r),
            radius: cap_r,
        });
        asm.edge(cid, 0.0, TWO_PI)
    });
    let c_top_outer = cached_edge(&mut cache, &mut asm, "c:top-R", |asm| {
        let cid = asm.curve(Curve::Circle {
            frame: at_z(cap_h - r),
            radius: cap_r,
        });
        asm.edge(cid, 0.0, TWO_PI)
    });
    let seam = cached_edge(&mut cache, &mut asm, "seam", |asm| {
        let cid = asm.curve(Curve::Line {
            o: [cap_r, 0.0, r],
            d: [0.0, 0.0, 1.0],
        });
        asm.edge(cid, 0.0, cap_h - 2.0 * r)
    });

    let mut faces: Vec<usize> = Vec::with_capacity(5);
    let s_bot = asm.surface(Surface::Plane {
        frame: Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, -1.0, 0.0],
            z: [0.0, 0.0, -1.0],
        },
    });
    add_loop_face(
        &mut asm,
        &mut faces,
        s_bot,
        &[c_bot_inner.clone()],
        false,
        format!("{label}.bottom"),
    )?;

    let s_top = asm.surface(Surface::Plane { frame: at_z(cap_h) });
    add_loop_face(
        &mut asm,
        &mut faces,
        s_top,
        &[c_top_inner.clone()],
        false,
        format!("{label}.top"),
    )?;

    let s_side = asm.surface(Surface::Cylinder {
        frame: at_z(r),
        radius: cap_r,
    });
    add_loop_face(
        &mut asm,
        &mut faces,
        s_side,
        &[
            c_bot_outer.clone(),
            seam.clone(),
            c_top_outer.clone(),
            seam,
        ],
        false,
        format!("{label}.side"),
    )?;

    for (zc, sign, name, rim_key, c_eq, c_rim) in [
        (r, -1.0, "bottom", "m:bottom", c_bot_outer, c_bot_inner),
        (cap_h - r, 1.0, "top", "m:top", c_top_outer, c_top_inner),
    ] {
        let torus = asm.surface(Surface::Torus {
            frame: at_z(zc),
            major: a,
            minor: r,
        });
        let rim = cached_edge(&mut cache, &mut asm, rim_key, |asm| {
            let cid = asm.curve(Curve::Circle {
                frame: Frame {
                    o: [a, 0.0, zc],
                    x: [1.0, 0.0, 0.0],
                    y: [0.0, 0.0, sign],
                    z: [0.0, -sign, 0.0],
                },
                radius: r,
            });
            asm.edge(cid, 0.0, HALF_PI)
        });
        add_loop_face(
            &mut asm,
            &mut faces,
            torus,
            &[c_eq, rim.clone(), c_rim, rim],
            false,
            format!("{label}.{name}-fillet"),
        )?;
    }

    asm.shell(faces);
    asm.finish()
}

/// Options for [`fillet_prism`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FilletPrismOptions {
    /// Simple polygon in the world xy plane, either winding, without collinear vertices.
    pub profile: Vec<P2>,
    /// Extent along `+z` from `z = 0` to `z = height`.
    pub height: f64,
    /// One radius per profile vertex; `0` leaves that vertex sharp. Reflex vertices get a concave fillet.
    pub radii: Vec<f64>,
    pub label: Option<String>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
}

struct PrismCorner {
    r: f64,
    delta: f64,
    tin: P2,
    tout: P2,
    centre: P2,
    axis: P2,
}

#[inline]
fn twice_signed_area(ring: &[P2]) -> f64 {
    let mut sum = 0.0;
    let n = ring.len();
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    sum
}

#[inline]
fn sub2(a: P2, b: P2) -> P2 {
    [a[0] - b[0], a[1] - b[1]]
}

#[inline]
fn len2(a: P2) -> f64 {
    hypot2(a[0], a[1])
}

#[inline]
fn unit2(a: P2) -> P2 {
    let l = len2(a);
    [a[0] / l, a[1] / l]
}

#[inline]
fn lift(p: P2, z: f64) -> P3 {
    [p[0], p[1], z]
}

/// A prism whose selected vertical edges are rounded by per-vertex radii.
pub fn fillet_prism(options: &FilletPrismOptions) -> Result<BrepShape, BevelError> {
    let cap_h = options.height;
    let profile = &options.profile;
    if !(cap_h.is_finite() && cap_h > 0.0) {
        return bad_arg("height is a finite number greater than 0", None);
    }
    if profile.len() < 3 {
        return bad_arg("profile of at least 3 points", None);
    }
    if !profile.iter().all(|p| p[0].is_finite() && p[1].is_finite()) {
        return bad_arg("profile points are finite", None);
    }
    if options.radii.len() != profile.len() {
        return bad_arg("one radius per profile vertex", None);
    }
    if !options.radii.iter().all(|r| r.is_finite() && *r >= 0.0) {
        return bad_arg("radii are finite and not negative", None);
    }
    let twice_area = twice_signed_area(profile);
    if twice_area == 0.0 {
        return bad_arg("profile with non-zero area", None);
    }
    let mut ccw: Vec<P2> = profile.clone();
    let mut radii: Vec<f64> = options.radii.clone();
    if twice_area < 0.0 {
        ccw.reverse();
        radii.reverse();
    }
    let n = ccw.len();
    let at = |i: isize| -> P2 { ccw[i.rem_euclid(n as isize) as usize] };

    let mut corners: Vec<PrismCorner> = Vec::with_capacity(n);
    for i in 0..n {
        let ii = i as isize;
        let v = at(ii);
        let ein = unit2(sub2(v, at(ii - 1)));
        let eout = unit2(sub2(at(ii + 1), v));
        let delta = atan2(
            ein[0] * eout[1] - ein[1] * eout[0],
            ein[0] * eout[0] + ein[1] * eout[1],
        );
        if delta.abs() < 1e-12 {
            return bad_arg(
                "profile without collinear vertices",
                Some("\"reason\":\"profile-not-convex\""),
            );
        }
        let r = radii[i];
        let t = if r > 0.0 {
            (r * sin(delta / 2.0).abs()) / cos(delta / 2.0)
        } else {
            0.0
        };
        let tin: P2 = [v[0] - t * ein[0], v[1] - t * ein[1]];
        let tout: P2 = [v[0] + t * eout[0], v[1] + t * eout[1]];
        let s = if delta > 0.0 { 1.0 } else { -1.0 };
        let centre: P2 = [tin[0] - s * r * ein[1], tin[1] + s * r * ein[0]];
        let axis = if r > 0.0 {
            unit2(sub2(tin, centre))
        } else {
            [1.0, 0.0]
        };
        corners.push(PrismCorner {
            r,
            delta,
            tin,
            tout,
            centre,
            axis,
        });
    }
    for i in 0..n {
        let c = &corners[i];
        let d = &corners[(i + 1) % n];
        let vi = ccw[i];
        let vj = ccw[(i + 1) % n];
        if len2(sub2(vi, c.tout)) + len2(sub2(d.tin, vj)) >= len2(sub2(vj, vi)) {
            return bad_arg(
                "fillets overlap along an edge",
                Some("\"reason\":\"fillet-too-large\""),
            );
        }
    }

    let label = options.label.as_deref().unwrap_or("filleted-prism");
    let mut lo = ccw[0];
    let mut hi = lo;
    for &p in &ccw {
        lo = [lo[0].min(p[0]), lo[1].min(p[1])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1])];
    }
    let ex = hi[0] - lo[0];
    let ey = hi[1] - lo[1];
    let mut asm = ShapeAssembler::create(
        hypot3(ex, ey, cap_h),
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;

    let mut arcs: BTreeMap<(usize, bool), usize> = BTreeMap::new();
    let mut make_arc = |asm: &mut ShapeAssembler, k: usize, top: bool| -> LoopEdge {
        let h = if top { cap_h } else { 0.0 };
        cached_edge(&mut arcs, asm, (k, top), |a| {
            let c = &corners[k];
            let sigma = if c.delta > 0.0 { 1.0 } else { -1.0 };
            let frame = Frame {
                o: [c.centre[0], c.centre[1], h],
                x: [c.axis[0], c.axis[1], 0.0],
                y: [-sigma * c.axis[1], sigma * c.axis[0], 0.0],
                z: [0.0, 0.0, sigma],
            };
            let cid = a.curve(Curve::Circle { frame, radius: c.r });
            a.edge(cid, 0.0, c.delta.abs())
        })
    };

    let mut faces: Vec<usize> = Vec::new();
    let mut top_edges: Vec<LoopEdge> = Vec::new();
    let mut bot_edges: Vec<LoopEdge> = Vec::new();
    for i in 0..n {
        let next = (i + 1) % n;
        let c = &corners[i];
        let d = &corners[next];
        top_edges.push(asm.line(lift(c.tout, cap_h), lift(d.tin, cap_h)));
        bot_edges.push(asm.line(lift(c.tout, 0.0), lift(d.tin, 0.0)));
        if d.r > 0.0 {
            top_edges.push(make_arc(&mut asm, next, true));
            bot_edges.push(make_arc(&mut asm, next, false));
        }
    }

    let s_top = asm.surface(Surface::Plane {
        frame: Frame {
            o: [0.0, 0.0, cap_h],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        },
    });
    add_loop_face(
        &mut asm,
        &mut faces,
        s_top,
        &top_edges,
        false,
        format!("{label}.top"),
    )?;

    bot_edges.reverse();
    let s_bot = asm.surface(Surface::Plane {
        frame: Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, -1.0, 0.0],
            z: [0.0, 0.0, -1.0],
        },
    });
    add_loop_face(
        &mut asm,
        &mut faces,
        s_bot,
        &bot_edges,
        false,
        format!("{label}.bottom"),
    )?;

    for i in 0..n {
        let c = &corners[i];
        let d = &corners[(i + 1) % n];
        let p = lift(c.tout, 0.0);
        let q = lift(d.tin, 0.0);
        let dir = unit3(sub3(q, p));
        let surface = asm.surface(Surface::Plane {
            frame: Frame {
                o: p,
                x: dir,
                y: [0.0, 0.0, 1.0],
                z: cross3(dir, [0.0, 0.0, 1.0]),
            },
        });
        let e0 = asm.line(p, q);
        let e1 = asm.line(q, lift(d.tin, cap_h));
        let e2 = asm.line(lift(d.tin, cap_h), lift(c.tout, cap_h));
        let e3 = asm.line(lift(c.tout, cap_h), p);
        add_loop_face(
            &mut asm,
            &mut faces,
            surface,
            &[e0, e1, e2, e3],
            false,
            format!("{label}.side{i}"),
        )?;
    }

    for (k, c) in corners.iter().enumerate() {
        if c.r == 0.0 {
            continue;
        }
        let surface = asm.surface(Surface::Cylinder {
            frame: Frame {
                o: [c.centre[0], c.centre[1], 0.0],
                x: [c.axis[0], c.axis[1], 0.0],
                y: [-c.axis[1], c.axis[0], 0.0],
                z: [0.0, 0.0, 1.0],
            },
            radius: c.r,
        });
        let e0 = make_arc(&mut asm, k, false);
        let e1 = asm.line(lift(c.tout, 0.0), lift(c.tout, cap_h));
        let e2 = make_arc(&mut asm, k, true);
        let e3 = asm.line(lift(c.tin, cap_h), lift(c.tin, 0.0));
        add_loop_face(
            &mut asm,
            &mut faces,
            surface,
            &[e0, e1, e2, e3],
            c.delta < 0.0,
            format!("{label}.round{k}"),
        )?;
    }

    asm.shell(faces);
    asm.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, build_cylinder, BoxOptions, CylinderOptions};
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;

    #[test]
    fn fillet_edge_geometry_on_box_and_cylinder() {
        let bx = build_box(&BoxOptions {
            size: [4.0, 4.0, 4.0],
            ..Default::default()
        })
        .unwrap();
        let b = fillet_edge_geometry(&bx, 0, 0.5).unwrap();
        assert_eq!(b.family, BlendFamily::Extrusion);
        assert!(b.convex);
        assert!(!b.reversed);
        assert!(b.spine.is_some());
        match b.surface {
            Surface::Cylinder { radius, .. } => assert!((radius - 0.5).abs() < 1e-12),
            other => panic!("expected cylinder, got {other:?}"),
        }

        // Radius <= 2*tol rejected
        let err = fillet_edge_geometry(&bx, 0, 1e-7).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        // Cylinder rim -> torus fillet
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
        let fc = fillet_edge_geometry(&cyl, circ_edge, 0.5).unwrap();
        assert_eq!(fc.family, BlendFamily::Revolution);
        assert!(fc.convex);
        match fc.surface {
            Surface::Torus { major, minor, .. } => {
                assert!((major - 2.5).abs() < 1e-12);
                assert!((minor - 0.5).abs() < 1e-12);
            }
            other => panic!("expected torus, got {other:?}"),
        }

        // Spindle torus when center[0] <= radius (radius >= R/2)
        let err_spindle = fillet_edge_geometry(&cyl, circ_edge, 2.0).unwrap_err();
        assert!(err_spindle.detail_json.contains("\"reason\":\"blend-spindle\""));

        // Sphere cap when center[0] == 0 (radius == R)
        let cap = fillet_edge_geometry(&cyl, circ_edge, 3.0).unwrap();
        assert!(matches!(cap.surface, Surface::Sphere { radius, .. } if (radius - 3.0).abs() < 1e-12));
        assert!(cap.spine.is_none());
    }

    #[test]
    fn fillet_box_validates_and_matches_exact_volume_and_area() {
        let (sx, sy, sz, r) = (4.0, 6.0, 8.0, 0.5);
        let shape = fillet_box(&FilletBoxOptions {
            size: [sx, sy, sz],
            radius: r,
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&shape).ok);
        assert_eq!(shape.faces.len(), 26);

        let m = measure(&shape).unwrap();
        let ix = sx - 2.0 * r;
        let iy = sy - 2.0 * r;
        let iz = sz - 2.0 * r;
        // Exact Minkowski sum of [ix, iy, iz] box and ball of radius r:
        let exact_vol = ix * iy * iz
            + 2.0 * r * (ix * iy + iy * iz + iz * ix)
            + PI * r * r * (ix + iy + iz)
            + (4.0 / 3.0) * PI * r * r * r;
        let exact_area = 2.0 * (ix * iy + iy * iz + iz * ix)
            + 2.0 * PI * r * (ix + iy + iz)
            + 4.0 * PI * r * r;
        assert!((m.volume - exact_vol).abs() < 1e-7, "vol={} exact={}", m.volume, exact_vol);
        assert!((m.area - exact_area).abs() < 1e-7, "area={} exact={}", m.area, exact_area);

        // Radius too large rejected
        let err = fillet_box(&FilletBoxOptions {
            size: [2.0, 2.0, 2.0],
            radius: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"radius-too-large\""));
    }

    #[test]
    fn fillet_cylinder_validates_and_matches_exact_volume() {
        let (cap_r, cap_h, r) = (3.0, 5.0, 0.5);
        let shape = fillet_cylinder(&FilletCylinderOptions {
            radius: cap_r,
            height: cap_h,
            fillet: r,
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&shape).ok);
        assert_eq!(shape.faces.len(), 5);
        assert_eq!(shape.faces[0].label, "filleted-cylinder.bottom");
        assert_eq!(shape.faces[4].label, "filleted-cylinder.top-fillet");

        let m = measure(&shape).unwrap();
        let a = cap_r - r;
        // Volume = cylinder(R, H-2r) + 2 * (cylinder(a, r) + quarter-torus revolution)
        // Quarter torus outer half-ring (v in [0, pi/2], rho = a + r cos v, z = r sin v):
        // Integral 0..r of pi*((a + sqrt(r^2 - z^2))^2 - a^2) dz = pi*(a*pi*r^2/2 + 2*r^3/3)
        let exact_vol = PI * cap_r * cap_r * (cap_h - 2.0 * r)
            + 2.0 * (PI * a * a * r + PI * (0.5 * PI * a * r * r + (2.0 / 3.0) * r * r * r));
        assert!((m.volume - exact_vol).abs() < 1e-7, "vol={} exact={}", m.volume, exact_vol);

        let err = fillet_cylinder(&FilletCylinderOptions {
            radius: 2.0,
            height: 2.0,
            fillet: 1.0,
            ..Default::default()
        })
        .unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"fillet-too-large\""));
    }

    #[test]
    fn fillet_prism_convex_and_l_shape_with_reflex_corner_validate() {
        // Square with 2 rounded corners and 2 sharp corners
        let sq = fillet_prism(&FilletPrismOptions {
            profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
            height: 3.0,
            radii: vec![0.5, 0.0, 1.0, 0.0],
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&sq).ok);
        let m = measure(&sq).unwrap();
        let lost = (1.0 - PI / 4.0) * (0.5 * 0.5 + 1.0 * 1.0);
        let exact_vol = (16.0 - lost) * 3.0;
        assert!((m.volume - exact_vol).abs() < 1e-7);

        // L-shape with a reflex (concave) corner rounded
        let l_shape = fillet_prism(&FilletPrismOptions {
            profile: vec![
                [0.0, 0.0],
                [4.0, 0.0],
                [4.0, 2.0],
                [2.0, 2.0],
                [2.0, 4.0],
                [0.0, 4.0],
            ],
            height: 2.0,
            radii: vec![0.3, 0.0, 0.0, 0.4, 0.0, 0.0],
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&l_shape).ok);
        let ml = measure(&l_shape).unwrap();
        // Convex corner (r=0.3) removes (1 - pi/4)*0.3^2, concave corner (r=0.4) adds (1 - pi/4)*0.4^2
        let exact_l_vol = (12.0 - (1.0 - PI / 4.0) * 0.09 + (1.0 - PI / 4.0) * 0.16) * 2.0;
        assert!(
            (ml.volume - exact_l_vol).abs() < 1e-7,
            "vol={} exact={}",
            ml.volume,
            exact_l_vol
        );

        // Clockwise input profile produces the exact same volume
        let cw = fillet_prism(&FilletPrismOptions {
            profile: vec![[0.0, 0.0], [0.0, 4.0], [4.0, 4.0], [4.0, 0.0]],
            height: 3.0,
            radii: vec![0.5, 0.0, 1.0, 0.0],
            ..Default::default()
        })
        .unwrap();
        assert!(validate(&cw).ok);
        assert!((measure(&cw).unwrap().volume - exact_vol).abs() < 1e-7);
    }
}
