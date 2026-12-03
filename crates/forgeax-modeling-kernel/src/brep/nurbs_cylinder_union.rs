//! Union of one or more NURBS wall faces with an analytic cylinder whose intersections are
//! closed sections wrapping the cylinder once, matching `@forgeax/engine-modeling`'s
//! `src/brep/nurbs-cylinder-union.ts` verbatim.
//!
//! Each section splits the cylinder lateral into height bands ordered between the two cap
//! circles. A band is kept only when its midpoint lies outside the wall. Each section is cut
//! once at the cylinder seam, so each kept band boundary is a single chain: lower boundary,
//! seam, upper boundary, seam.

use crate::brep::assembler::{Copier, LoopEdge, ShapeAssembler};
use crate::brep::measure::measure;
use crate::brep::nurbs_plane_union::{sub_nurbs, Side};
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface,
};
use crate::brep::vec::{dist3, dot3, sub3, P3, TWO_PI};
use crate::nurbs::basis::domain;
use crate::nurbs::eval::curve_point as nurbs_point;
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

/// Height and edge index of one bounding cap circle on a cylindrical lateral face.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CylinderCapBound {
    pub h: f64,
    pub edge: usize,
}

/// Cylindrical lateral face description for [`union_nurbs_cylinder`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CylinderLateral {
    pub frame: Frame,
    pub radius: f64,
    pub lo: CylinderCapBound,
    pub hi: CylinderCapBound,
    pub face: usize,
}

/// One closed intersection section between a NURBS wall face and the cylinder lateral.
#[derive(Debug, Clone, PartialEq)]
pub struct NurbsCylinderSection {
    pub wall_face: usize,
    /// The 3D section curve; its parameter range is `[t0, t1]` and it wraps the cylinder once.
    pub curve: NurbsCurve,
    pub on_wall: NurbsCurve,
    pub on_cylinder: NurbsCurve,
    pub t0: f64,
    pub t1: f64,
}

/// Inputs to [`union_nurbs_cylinder`].
pub struct NurbsCylinderUnionInput<'a, F>
where
    F: Fn(Side, P3) -> bool,
{
    pub solids: [&'a BrepShape; 2],
    pub wall_side: Side,
    pub lateral_side: Side,
    pub lateral: CylinderLateral,
    pub sections: &'a [NurbsCylinderSection],
    pub diag: f64,
    pub tol: f64,
    pub inside: F,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if !v.is_finite() {
        "null".to_string()
    } else if v == 0.0 {
        "0".to_string()
    } else {
        format!("{v}")
    }
}

#[inline]
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

#[inline]
fn js_sign_eq(a: f64, b: f64) -> bool {
    if a.is_nan() || b.is_nan() {
        return false;
    }
    let sa: i8 = if a > 0.0 {
        1
    } else if a < 0.0 {
        -1
    } else {
        0
    };
    let sb: i8 = if b > 0.0 {
        1
    } else if b < 0.0 {
        -1
    } else {
        0
    };
    sa == sb
}

fn refuse<T>(reason: &str, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    let mut fields = format!("\"reason\":{}", json_quote(reason));
    if let Some(extra) = extra_detail_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_fail(
        BrepDetailCode::SsiUnsupported,
        "a NURBS-wall union with a cylinder in the supported family",
        Some(&fields),
    )
}

struct Arc {
    curve: NurbsCurve,
    on_wall: NurbsCurve,
    on_cylinder: NurbsCurve,
}

struct Split {
    first: Arc,
    second: Arc,
    h_star: f64,
    h_min: f64,
    h_max: f64,
}

#[derive(Debug, Clone, Copy)]
enum Boundary {
    Circle {
        lo: f64,
        hi: f64,
        root: f64,
        edge: usize,
    },
    Section {
        idx: usize,
        lo: f64,
        hi: f64,
        root: f64,
    },
}

impl Boundary {
    #[inline]
    fn lo(self) -> f64 {
        match self {
            Self::Circle { lo, .. } | Self::Section { lo, .. } => lo,
        }
    }

    #[inline]
    fn hi(self) -> f64 {
        match self {
            Self::Circle { hi, .. } | Self::Section { hi, .. } => hi,
        }
    }

    #[inline]
    fn root(self) -> f64 {
        match self {
            Self::Circle { root, .. } | Self::Section { root, .. } => root,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct SplitEdges {
    first: usize,
    second: usize,
}

/// Assemble the union of a NURBS wall solid and an analytic cylinder solid from closed sections.
pub fn union_nurbs_cylinder<F>(
    input: NurbsCylinderUnionInput<'_, F>,
) -> Result<BrepShape, BevelError>
where
    F: Fn(Side, P3) -> bool,
{
    let NurbsCylinderUnionInput {
        solids,
        wall_side,
        lateral_side,
        lateral,
        sections,
        diag,
        tol,
        inside,
    } = input;

    if sections.is_empty() {
        return refuse("section-count", Some("\"count\":0"));
    }
    if wall_side > 1 || lateral_side > 1 {
        return refuse(
            "invalid-side",
            Some(&format!(
                "\"wallSide\":{wall_side},\"lateralSide\":{lateral_side}"
            )),
        );
    }

    let frame = lateral.frame;
    let radius = lateral.radius;
    let height = |p: P3| -> f64 { dot3(sub3(p, frame.o), frame.z) };
    let seam_point = |h: f64| -> P3 {
        [
            frame.o[0] + h * frame.z[0] + radius * frame.x[0],
            frame.o[1] + h * frame.z[1] + radius * frame.x[1],
            frame.o[2] + h * frame.z[2] + radius * frame.x[2],
        ]
    };

    let mut splits = Vec::with_capacity(sections.len());
    for sec in sections {
        splits.push(split_at_seam(sec, &height)?);
    }

    // Bands run between consecutive boundaries ordered by height; the two cap circles bound the ends.
    let mut boundaries = Vec::with_capacity(splits.len() + 2);
    boundaries.push(Boundary::Circle {
        lo: lateral.lo.h,
        hi: lateral.lo.h,
        root: lateral.lo.h,
        edge: lateral.lo.edge,
    });
    boundaries.push(Boundary::Circle {
        lo: lateral.hi.h,
        hi: lateral.hi.h,
        root: lateral.hi.h,
        edge: lateral.hi.edge,
    });
    for (idx, s) in splits.iter().enumerate() {
        boundaries.push(Boundary::Section {
            idx,
            lo: s.h_min,
            hi: s.h_max,
            root: s.h_star,
        });
    }
    boundaries.sort_by(|a, b| (a.lo() + a.hi()).total_cmp(&(b.lo() + b.hi())));
    for i in 1..boundaries.len() {
        let prev = boundaries[i - 1];
        let cur = boundaries[i];
        if cur.lo() <= prev.hi() {
            return refuse("section-heights-overlap", None);
        }
    }

    let mut out = ShapeAssembler::create(js_max(diag, tol), ToleranceOptions::default())?;
    let mut cw = Copier::new(solids[wall_side]);
    let mut cl = Copier::new(solids[lateral_side]);
    let arcs: Vec<SplitEdges> = splits
        .iter()
        .map(|s| SplitEdges {
            first: edge_of(&mut out, &s.first.curve),
            second: edge_of(&mut out, &s.second.curve),
        })
        .collect();

    let Some(lateral_face) = solids[lateral_side].faces.get(lateral.face) else {
        return refuse(
            "cylinder-lateral-index",
            Some(&format!("\"face\":{}", lateral.face)),
        );
    };
    let lateral_surf = cl.surface(&mut out, lateral_face.surface);
    let mut faces = Vec::new();

    for i in 0..(boundaries.len() - 1) {
        let lower = boundaries[i];
        let upper = boundaries[i + 1];
        let mid = seam_point((lower.hi() + upper.lo()) / 2.0);
        if inside(wall_side, mid) {
            continue;
        }
        let seam_edge = seam_line(&mut out, seam_point(lower.root()), seam_point(upper.root()));
        let mut loop_edges = boundary_edges(lower, &mut cl, &mut out, &arcs, &splits);
        loop_edges.push(LoopEdge::new(seam_edge));
        loop_edges.extend(boundary_edges(upper, &mut cl, &mut out, &arcs, &splits));
        loop_edges.push(LoopEdge::new(seam_edge));
        let id = match out.add_loop(lateral_surf, &loop_edges, true) {
            Ok(id) => id,
            Err(_) => out.add_loop(lateral_surf, &loop_edges, false)?,
        };
        faces.push(out.face(
            lateral_surf,
            vec![id],
            lateral_face.reversed,
            lateral_face.label.clone(),
            lateral_face.role.clone(),
        ));
    }

    for f in 0..solids[wall_side].faces.len() {
        let face = &solids[wall_side].faces[f];
        let surf = cw.surface(&mut out, face.surface);
        let surface_ref = solids[wall_side].surfaces.get(face.surface);
        let mine: Vec<usize> = sections
            .iter()
            .enumerate()
            .filter_map(|(i, s)| (s.wall_face == f).then_some(i))
            .collect();
        if mine.is_empty() {
            if let Some(center) = cw.boundary_center(face) {
                if inside(lateral_side, center) {
                    return refuse(
                        "wall-face-inside-cylinder",
                        Some(&format!("\"face\":{f}")),
                    );
                }
            }
            let preserve = matches!(surface_ref, Some(Surface::Nurbs(_)));
            let copy = cw.face(&mut out, face, face.reversed, preserve)?;
            faces.push(copy);
            continue;
        }
        if !matches!(surface_ref, Some(Surface::Nurbs(_))) || face.loops.len() != 1 {
            return refuse("section-wall-kind", Some(&format!("\"face\":{f}")));
        }
        let outer_edges = cw.loop_edges(&mut out, face.loops[0], true);
        let outer = out.add_loop(surf, &outer_edges, true)?;
        let mut holes = vec![outer];
        for i in mine {
            let sp = &splits[i];
            let hole_edges = [
                LoopEdge::with_pcurve(arcs[i].second, PCurve::Nurbs(sp.second.on_wall.clone())),
                LoopEdge::with_pcurve(arcs[i].first, PCurve::Nurbs(sp.first.on_wall.clone())),
            ];
            let hole = out.add_loop(surf, &hole_edges, false)?;
            holes.push(hole);
        }
        faces.push(out.face(
            surf,
            holes,
            face.reversed,
            face.label.clone(),
            face.role.clone(),
        ));
    }

    for f in 0..solids[lateral_side].faces.len() {
        if f == lateral.face {
            continue;
        }
        let face = &solids[lateral_side].faces[f];
        let surface_ref = solids[lateral_side].surfaces.get(face.surface);
        if !matches!(surface_ref, Some(Surface::Plane { .. })) || face.loops.len() != 1 {
            return refuse("cylinder-cap-kind", Some(&format!("\"face\":{f}")));
        }
        if let Some(center) = cl.boundary_center(face) {
            if inside(wall_side, center) {
                continue;
            }
        }
        let surf = cl.surface(&mut out, face.surface);
        let cap_edges = cl.loop_edges(&mut out, face.loops[0], false);
        let id = out.add_loop(surf, &cap_edges, true)?;
        faces.push(out.face(
            surf,
            vec![id],
            face.reversed,
            face.label.clone(),
            face.role.clone(),
        ));
    }

    out.shell(faces);
    let shape = out.finish()?;
    volume_checked(shape, solids, wall_side, lateral_side, diag, tol)
}

fn boundary_edges(
    b: Boundary,
    cl: &mut Copier<'_>,
    out: &mut ShapeAssembler,
    arcs: &[SplitEdges],
    splits: &[Split],
) -> Vec<LoopEdge> {
    match b {
        Boundary::Circle { edge, .. } => vec![LoopEdge::new(cl.edge(out, edge))],
        Boundary::Section { idx, .. } => vec![
            LoopEdge::with_pcurve(
                arcs[idx].second,
                PCurve::Nurbs(splits[idx].second.on_cylinder.clone()),
            ),
            LoopEdge::with_pcurve(
                arcs[idx].first,
                PCurve::Nurbs(splits[idx].first.on_cylinder.clone()),
            ),
        ],
    }
}

/// Fail closed unless the union volume lies between the larger operand and the operand sum.
/// Both operands are measured with the same kernel so the bound is self-consistent.
fn volume_checked(
    result: BrepShape,
    solids: [&BrepShape; 2],
    wall_side: Side,
    lateral_side: Side,
    diag: f64,
    tol: f64,
) -> Result<BrepShape, BevelError> {
    let va = measure(solids[wall_side])?;
    let vb = measure(solids[lateral_side])?;
    let v = measure(&result)?;
    let slack = js_max(
        js_max(1e-6, diag * diag * diag * 1e-6),
        tol * diag * diag,
    );
    let lo = js_max(va.volume, vb.volume) - slack;
    let hi = va.volume + vb.volume + slack;
    if v.volume < lo || v.volume > hi {
        return refuse(
            "volume-outside-bounds",
            Some(&format!(
                "\"volume\":{},\"lo\":{},\"hi\":{}",
                fmt_json_f64(v.volume),
                fmt_json_f64(lo),
                fmt_json_f64(hi)
            )),
        );
    }
    Ok(result)
}

/// Cut the closed section once where its `u` crosses the seam angle (a multiple of `2 * pi`).
fn split_at_seam<H>(sec: &NurbsCylinderSection, height: &H) -> Result<Split, BevelError>
where
    H: Fn(P3) -> f64,
{
    let u_of = |t: f64| -> f64 { nurbs_point(&sec.on_cylinder, t)[0] };
    let u0 = u_of(sec.t0);
    let u1 = u_of(sec.t1);
    if ((u1 - u0).abs() - TWO_PI).abs() > 1e-6 {
        return refuse(
            "section-not-wrapping",
            Some(&format!(
                "\"u0\":{},\"u1\":{}",
                fmt_json_f64(u0),
                fmt_json_f64(u1)
            )),
        );
    }
    let lo = u0.min(u1);
    let hi = u0.max(u1);
    let target = (lo / TWO_PI).ceil() * TWO_PI;
    if target - lo < 1e-9 || hi - target < 1e-9 {
        return refuse("section-at-seam", None);
    }
    let g = |t: f64| -> f64 { u_of(t) - target };
    const N: usize = 256;
    let at = |i: usize| -> f64 { sec.t0 + ((sec.t1 - sec.t0) * (i as f64)) / (N as f64) };
    let mut root: Option<f64> = None;
    for i in 0..N {
        if root.is_some() {
            break;
        }
        let ta = at(i);
        let tb = at(i + 1);
        let ga = g(ta);
        if js_sign_eq(ga, g(tb)) {
            continue;
        }
        let mut x = ta;
        let mut y = tb;
        for _ in 0..100 {
            let m = (x + y) / 2.0;
            if js_sign_eq(g(m), ga) {
                x = m;
            } else {
                y = m;
            }
        }
        root = Some((x + y) / 2.0);
    }
    let Some(root) = root else {
        return refuse("seam-crossing-missing", None);
    };
    if g(root).abs() > 1e-7 {
        return refuse("seam-crossing-missing", None);
    }
    let first = sub_arc(sec, sec.t0, root)?;
    let second = sub_arc(sec, root, sec.t1)?;
    let mut h_min = f64::INFINITY;
    let mut h_max = f64::NEG_INFINITY;
    let (a0, a1) = domain(&sec.curve);
    for i in 0..=64 {
        let h = height(nurbs_point(&sec.curve, a0 + ((a1 - a0) * (i as f64)) / 64.0));
        if h < h_min {
            h_min = h;
        }
        if h > h_max {
            h_max = h;
        }
    }
    Ok(Split {
        first,
        second,
        h_star: height(nurbs_point(&sec.curve, root)),
        h_min,
        h_max,
    })
}

fn sub_arc(sec: &NurbsCylinderSection, lo: f64, hi: f64) -> Result<Arc, BevelError> {
    let curve = sub_nurbs(&sec.curve, lo, hi)?;
    let on_wall = sub_nurbs(&sec.on_wall, lo, hi)?;
    let on_cylinder = sub_nurbs(&sec.on_cylinder, lo, hi)?;
    Ok(Arc {
        curve,
        on_wall,
        on_cylinder,
    })
}

fn edge_of(out: &mut ShapeAssembler, curve: &NurbsCurve) -> usize {
    let (a, b) = domain(curve);
    let cid = out.curve(Curve::Nurbs(curve.clone()));
    out.edge(cid, a, b)
}

fn seam_line(out: &mut ShapeAssembler, p: P3, q: P3) -> usize {
    let len = dist3(p, q);
    let d: P3 = [(q[0] - p[0]) / len, (q[1] - p[1]) / len, (q[2] - p[2]) / len];
    let cid = out.curve(Curve::Line { o: p, d });
    out.edge(cid, 0.0, len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_cylinder, CylinderOptions};
    use crate::brep::transform::{transform_shape, Placement};
    use crate::brep::validate::validate;
    use crate::brep::vec::PI;
    use crate::dmath::{cos, hypot2, sin};
    use crate::nurbs::construct::interpolate;
    use crate::nurbs::types::{InterpolateOptions, NurbsSurface};

    /// Build `[0, 1] x [0, 4] x [0, 4]` with bilinear NURBS walls at both `x = 0` (`f_mx`) and
    /// `x = 1` (`f_px`), and planar faces on the other four sides.
    fn build_two_nurbs_wall_slab() -> (BrepShape, usize, usize) {
        let mut asm = ShapeAssembler::create(8.0, ToleranceOptions::default()).unwrap();

        let f_my = asm
            .planar_face(
                &[
                    [0.0, 0.0, 0.0],
                    [1.0, 0.0, 0.0],
                    [1.0, 0.0, 4.0],
                    [0.0, 0.0, 4.0],
                ],
                [0.0, -1.0, 0.0],
                "wall.my",
            )
            .unwrap();
        let f_py = asm
            .planar_face(
                &[
                    [0.0, 4.0, 0.0],
                    [0.0, 4.0, 4.0],
                    [1.0, 4.0, 4.0],
                    [1.0, 4.0, 0.0],
                ],
                [0.0, 1.0, 0.0],
                "wall.py",
            )
            .unwrap();
        let f_mz = asm
            .planar_face(
                &[
                    [0.0, 0.0, 0.0],
                    [0.0, 4.0, 0.0],
                    [1.0, 4.0, 0.0],
                    [1.0, 0.0, 0.0],
                ],
                [0.0, 0.0, -1.0],
                "wall.mz",
            )
            .unwrap();
        let f_pz = asm
            .planar_face(
                &[
                    [0.0, 0.0, 4.0],
                    [1.0, 0.0, 4.0],
                    [1.0, 4.0, 4.0],
                    [0.0, 4.0, 4.0],
                ],
                [0.0, 0.0, 1.0],
                "wall.pz",
            )
            .unwrap();

        // +x NURBS face: S_px(u, v) = (1, 4u, 4v), Su x Sv = (+16, 0, 0)
        let s_px = asm.surface(Surface::Nurbs(NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 0.0, 4.0],
                [1.0, 4.0, 0.0],
                [1.0, 4.0, 4.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }));
        let px_loop = [
            LoopEdge::with_pcurve(
                asm.line([1.0, 0.0, 0.0], [1.0, 4.0, 0.0]).edge,
                PCurve::Line {
                    o: [1.0, 0.0],
                    d: [-0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([1.0, 4.0, 0.0], [1.0, 4.0, 4.0]).edge,
                PCurve::Line {
                    o: [1.0, 1.0],
                    d: [0.0, -0.25],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([1.0, 4.0, 4.0], [1.0, 0.0, 4.0]).edge,
                PCurve::Line {
                    o: [0.0, 1.0],
                    d: [0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([1.0, 0.0, 4.0], [1.0, 0.0, 0.0]).edge,
                PCurve::Line {
                    o: [0.0, 0.0],
                    d: [0.0, 0.25],
                },
            ),
        ];
        let l_px = asm.add_loop(s_px, &px_loop, true).unwrap();
        let f_px = asm.face(s_px, vec![l_px], false, "wall.px", "body");

        // -x NURBS face: S_mx(u, v) = (0, 4u, 4(1 - v)), Su x Sv = (-16, 0, 0)
        // Edge orientations from the 4 planar faces:
        // - f_mz: [0,0,0]->[0,4,0] (u: 0->1, v = 1)
        // - f_py: [0,4,0]->[0,4,4] (u = 1, v: 1->0)
        // - f_pz: [0,4,4]->[0,0,4] (u: 1->0, v = 0)
        // - f_my: [0,0,4]->[0,0,0] (u = 0, v: 0->1)
        let s_mx = asm.surface(Surface::Nurbs(NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 4.0],
                [0.0, 0.0, 0.0],
                [0.0, 4.0, 4.0],
                [0.0, 4.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }));
        let mx_loop = [
            LoopEdge::with_pcurve(
                asm.line([0.0, 0.0, 4.0], [0.0, 4.0, 4.0]).edge,
                PCurve::Line {
                    o: [1.0, 0.0],
                    d: [-0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([0.0, 4.0, 4.0], [0.0, 4.0, 0.0]).edge,
                PCurve::Line {
                    o: [1.0, 1.0],
                    d: [0.0, -0.25],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([0.0, 4.0, 0.0], [0.0, 0.0, 0.0]).edge,
                PCurve::Line {
                    o: [0.0, 1.0],
                    d: [0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                asm.line([0.0, 0.0, 0.0], [0.0, 0.0, 4.0]).edge,
                PCurve::Line {
                    o: [0.0, 0.0],
                    d: [0.0, 0.25],
                },
            ),
        ];
        let l_mx = asm.add_loop(s_mx, &mx_loop, true).unwrap();
        let f_mx = asm.face(s_mx, vec![l_mx], false, "wall.mx", "body");

        asm.shell(vec![f_my, f_py, f_mz, f_pz, f_px, f_mx]);
        let shape = asm.finish().unwrap();
        assert!(validate(&shape).ok);
        (shape, f_mx, f_px)
    }

    fn lateral_of_cylinder(shape: &BrepShape) -> CylinderLateral {
        let face = shape
            .faces
            .iter()
            .position(|f| matches!(shape.surfaces[f.surface], Surface::Cylinder { .. }))
            .expect("cylinder face");
        let Surface::Cylinder { frame, radius } = shape.surfaces[shape.faces[face].surface] else {
            panic!("expected cylinder");
        };
        let lp = &shape.loops[shape.faces[face].loops[0]];
        let mut caps = Vec::new();
        for &ci in &lp.coedges {
            let e_idx = shape.coedges[ci].edge;
            let e = shape.edges[e_idx];
            if e.curve >= 0 {
                if let Curve::Circle { frame: cf, .. } = shape.curves[e.curve as usize] {
                    caps.push(CylinderCapBound {
                        h: dot3(sub3(cf.o, frame.o), frame.z),
                        edge: e_idx,
                    });
                }
            }
        }
        assert_eq!(caps.len(), 2);
        let (lo, hi) = if caps[0].h < caps[1].h {
            (caps[0], caps[1])
        } else {
            (caps[1], caps[0])
        };
        CylinderLateral {
            frame,
            radius,
            lo,
            hi,
            face,
        }
    }

    fn make_ring_section(
        wall_face: usize,
        frame: &Frame,
        radius: f64,
        h: f64,
        flip_v: bool,
        u_start: f64,
        u_span: f64,
    ) -> NurbsCylinderSection {
        const M: usize = 128;
        let mut ts = Vec::with_capacity(M + 1);
        let mut pts_3d = Vec::with_capacity(M + 1);
        let mut pts_wall = Vec::with_capacity(M + 1);
        for i in 0..=M {
            let t = (i as f64) / (M as f64);
            let u = u_start + u_span * t;
            let cu = cos(u);
            let su = sin(u);
            let p: P3 = [
                frame.o[0] + h * frame.z[0] + radius * (cu * frame.x[0] + su * frame.y[0]),
                frame.o[1] + h * frame.z[1] + radius * (cu * frame.x[1] + su * frame.y[1]),
                frame.o[2] + h * frame.z[2] + radius * (cu * frame.x[2] + su * frame.y[2]),
            ];
            let wu = p[1] / 4.0;
            let wv = if flip_v { 1.0 - p[2] / 4.0 } else { p[2] / 4.0 };
            ts.push(t);
            pts_3d.push(p);
            pts_wall.push([wu, wv, 0.0]);
        }
        let opts = InterpolateOptions {
            degree: Some(3),
            parametrization: None,
            parameters: Some(ts),
        };
        let curve = interpolate(&pts_3d, &opts).unwrap();
        let on_wall = interpolate(&pts_wall, &opts).unwrap();
        let on_cylinder = NurbsCurve {
            degree: 1,
            points: vec![[u_start, h, 0.0], [u_start + u_span, h, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        NurbsCylinderSection {
            wall_face,
            curve,
            on_wall,
            on_cylinder,
            t0: 0.0,
            t1: 1.0,
        }
    }

    #[test]
    fn union_nurbs_cylinder_unions_transverse_rod_through_two_nurbs_walls() {
        let (wall, f_mx, f_px) = build_two_nurbs_wall_slab();
        assert!((measure(&wall).unwrap().volume - 16.0).abs() < 1e-10);

        // Cylinder of radius 0.5, length 3.0 along +x centered at (0.5, 2.0, 2.0): x in [-1, 2].
        let raw_cyl = build_cylinder(&CylinderOptions {
            radius: 0.5,
            height: 3.0,
            label: Some("rod".into()),
            role: Some("body".into()),
            ..Default::default()
        })
        .unwrap();
        let cyl = transform_shape(
            &raw_cyl,
            &Placement {
                rot: [[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
                t: [0.5, 2.0, 2.0],
            },
        )
        .unwrap();
        let lateral = lateral_of_cylinder(&cyl);

        // Section at x = 0 (h = -0.5) on f_mx, and x = 1 (h = +0.5) on f_px.
        let s_lo = make_ring_section(f_mx, &lateral.frame, lateral.radius, -0.5, true, -PI, TWO_PI);
        let s_hi = make_ring_section(f_px, &lateral.frame, lateral.radius, 0.5, false, -PI, TWO_PI);
        let sections = vec![s_lo, s_hi];

        let inside = |side: Side, p: P3| -> bool {
            if side == 0 {
                p[0] > 0.0 && p[0] < 1.0 && p[1] > 0.0 && p[1] < 4.0 && p[2] > 0.0 && p[2] < 4.0
            } else {
                p[0] > -1.0 && p[0] < 2.0 && hypot2(p[1] - 2.0, p[2] - 2.0) < 0.5
            }
        };

        let union = union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids: [&wall, &cyl],
            wall_side: 0,
            lateral_side: 1,
            lateral,
            sections: &sections,
            diag: 8.0,
            tol: 1e-6,
            inside,
        })
        .unwrap();

        let report = validate(&union);
        assert!(report.ok, "validation issues: {:?}", report.issues);
        let m = measure(&union).unwrap();
        let expected = 16.0 + 0.5 * PI;
        assert!(
            (m.volume - expected).abs() < 1e-4,
            "expected volume {expected}, got {}",
            m.volume
        );
    }

    #[test]
    fn union_nurbs_cylinder_refuses_invalid_sections_by_name() {
        let (wall, _f_mx, f_px) = build_two_nurbs_wall_slab();
        let raw_cyl = build_cylinder(&CylinderOptions {
            radius: 0.5,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let cyl = transform_shape(
            &raw_cyl,
            &Placement {
                rot: [[0.0, 0.0, 1.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
                t: [0.5, 2.0, 2.0],
            },
        )
        .unwrap();
        let lateral = lateral_of_cylinder(&cyl);
        let never = |_side: Side, _p: P3| false;

        // 1. Empty sections -> section-count
        let e_empty = union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids: [&wall, &cyl],
            wall_side: 0,
            lateral_side: 1,
            lateral,
            sections: &[],
            diag: 8.0,
            tol: 1e-6,
            inside: never,
        })
        .unwrap_err();
        assert!(e_empty.detail_json.contains("\"reason\":\"section-count\""));

        // 2. Non-wrapping section -> section-not-wrapping
        let half_sec =
            make_ring_section(f_px, &lateral.frame, lateral.radius, 0.5, false, -PI, PI);
        let e_wrap = union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids: [&wall, &cyl],
            wall_side: 0,
            lateral_side: 1,
            lateral,
            sections: &[half_sec],
            diag: 8.0,
            tol: 1e-6,
            inside: never,
        })
        .unwrap_err();
        assert!(e_wrap
            .detail_json
            .contains("\"reason\":\"section-not-wrapping\""));

        // 3. Section starting right at seam (u = 0..2*pi) -> section-at-seam
        let seam_sec =
            make_ring_section(f_px, &lateral.frame, lateral.radius, 0.5, false, 0.0, TWO_PI);
        let e_seam = union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids: [&wall, &cyl],
            wall_side: 0,
            lateral_side: 1,
            lateral,
            sections: &[seam_sec],
            diag: 8.0,
            tol: 1e-6,
            inside: never,
        })
        .unwrap_err();
        assert!(e_seam
            .detail_json
            .contains("\"reason\":\"section-at-seam\""));

        // 4. Two overlapping-height sections -> section-heights-overlap
        let dup_sec =
            make_ring_section(f_px, &lateral.frame, lateral.radius, 0.5, false, -PI, TWO_PI);
        let e_overlap = union_nurbs_cylinder(NurbsCylinderUnionInput {
            solids: [&wall, &cyl],
            wall_side: 0,
            lateral_side: 1,
            lateral,
            sections: &[dup_sec.clone(), dup_sec],
            diag: 8.0,
            tol: 1e-6,
            inside: never,
        })
        .unwrap_err();
        assert!(e_overlap
            .detail_json
            .contains("\"reason\":\"section-heights-overlap\""));
    }
}
