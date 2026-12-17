//! Direct B-Rep topological and geometric edits: `delete_faces`, `merge_faces`, `merge_edges`,
//! `split_edge`, `split_face`, `replace_face`, `hole_loops`, `remove_hole`, and `simplify`,
//! matching `@forgeax/engine-modeling`'s `src/brep/edit.ts` verbatim.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::{edge_uses, group_edge_at_vertices, shell_of_faces};
use crate::brep::curves::{curve_point, pcurve_for, pcurve_point};
use crate::brep::faces::{coedge_ends, coedge_green, grid_of, UV_TOL};
pub use crate::brep::rebuild::{EditResult, Provenance};
use crate::brep::rebuild::{
    align_ordered, bad_edit, chain_loops, check_editable, compose_provenance, draft_of,
    draft_uses, end_vertex, finish_draft, partial, set_face_loops, Draft, DraftFace,
};
use crate::brep::surfaces::surface_point;
use crate::brep::types::{BrepShape, Coedge, Curve, Edge, Frame, PCurve, Surface, Vertex};
use crate::brep::vec::{add3, cross3, dist3, dot3, madd3, scale3, sub3, unit3, P2, P3};
use crate::dmath::{atan2, cos, sin};
use crate::nurbs::algebra::split_curve;
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

const PARAM_TOL: f64 = 1e-9;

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

fn check_face_index(shape: &BrepShape, f: usize, op: &str) -> Result<(), BevelError> {
    if f < shape.faces.len() {
        Ok(())
    } else {
        Err(bad_edit(
            op,
            "face-out-of-range",
            Some(&format!("\"face\":{f}")),
        ))
    }
}

fn check_edge_index(shape: &BrepShape, e: usize, op: &str) -> Result<(), BevelError> {
    if e < shape.edges.len() {
        Ok(())
    } else {
        Err(bad_edit(
            op,
            "edge-out-of-range",
            Some(&format!("\"edge\":{e}")),
        ))
    }
}

/// Remove faces from their shells; the result is an open shell wherever a deleted face had a neighbor.
pub fn delete_faces(shape: &BrepShape, faces: &[usize]) -> Result<EditResult, BevelError> {
    let op = "deleteFaces";
    if faces.is_empty() {
        return Err(bad_edit(op, "no-faces", None));
    }
    for &f in faces {
        check_face_index(shape, f, op)?;
    }
    let _open = check_editable(shape, op)?;
    let gone: BTreeSet<usize> = faces.iter().copied().collect();
    let mut d = draft_of(shape);
    for s in &mut d.shells {
        s.retain(|f| !gone.contains(f));
    }
    finish_draft(&d, op, true)
}

// ---- co-surface faces -------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Affine {
    m: [f64; 4],
    t: P2,
    flip: bool,
}

fn apply_affine(p: &PCurve, a: &Affine) -> PCurve {
    let [m00, m01, m10, m11] = a.m;
    let map = |x: f64, y: f64| -> P2 { [m00 * x + m01 * y + a.t[0], m10 * x + m11 * y + a.t[1]] };
    let lin = |x: f64, y: f64| -> P2 { [m00 * x + m01 * y, m10 * x + m11 * y] };
    match p {
        PCurve::Line { o, d } => PCurve::Line {
            o: map(o[0], o[1]),
            d: lin(d[0], d[1]),
        },
        PCurve::Circle { c, r, phase, dir } => {
            let gamma = atan2(m10, m00);
            PCurve::Circle {
                c: map(c[0], c[1]),
                r: *r,
                phase: if a.flip { gamma - *phase } else { *phase + gamma },
                dir: if a.flip {
                    if *dir == 1 { -1 } else { 1 }
                } else {
                    *dir
                },
            }
        }
        PCurve::Nurbs(nc) => {
            let points = nc
                .points
                .iter()
                .map(|q| {
                    let [x, y] = map(q[0], q[1]);
                    [x, y, q[2]]
                })
                .collect();
            PCurve::Nurbs(NurbsCurve {
                degree: nc.degree,
                points,
                weights: nc.weights.clone(),
                knots: nc.knots.clone(),
            })
        }
    }
}

/// How to express the coedges of face `b` in the `(u, v)` of face `a`, or why that is not possible.
fn co_surface(d: &Draft, a: usize, b: usize, op: &str) -> Result<Option<Affine>, BevelError> {
    let fa = &d.faces[a];
    let fb = &d.faces[b];
    let sa = &d.surfaces[fa.surface];
    let sb = &d.surfaces[fb.surface];
    if fa.surface == fb.surface || sa == sb {
        return if fa.reversed == fb.reversed {
            Ok(None)
        } else {
            Err(partial(
                op,
                "opposite-orientation",
                Some(&format!("\"faces\":[{a},{b}]")),
            ))
        };
    }
    let (Surface::Plane { frame: f_a }, Surface::Plane { frame: f_b }) = (sa, sb) else {
        return Err(partial(
            op,
            "surfaces-differ",
            Some(&format!(
                "\"faces\":[{a},{b}],\"kinds\":[\"{}\",\"{}\"]",
                sa.kind_str(),
                sb.kind_str()
            )),
        ));
    };
    let na = scale3(f_a.z, if fa.reversed { -1.0 } else { 1.0 });
    let nb = scale3(f_b.z, if fb.reversed { -1.0 } else { 1.0 });
    if dot3(na, nb) < 1.0 - 1e-9 {
        return Err(partial(
            op,
            "not-coplanar",
            Some(&format!("\"faces\":[{a},{b}]")),
        ));
    }
    if dot3(sub3(f_b.o, f_a.o), f_a.z).abs() > d.tol {
        return Err(partial(
            op,
            "not-coplanar",
            Some(&format!("\"faces\":[{a},{b}]")),
        ));
    }
    let od = sub3(f_b.o, f_a.o);
    Ok(Some(Affine {
        m: [
            dot3(f_a.x, f_b.x),
            dot3(f_a.x, f_b.y),
            dot3(f_a.y, f_b.x),
            dot3(f_a.y, f_b.y),
        ],
        t: [dot3(od, f_a.x), dot3(od, f_a.y)],
        flip: dot3(f_a.z, f_b.z) < 0.0,
    }))
}

/// Join two adjacent faces that lie on one surface (or on one plane) into a single face.
pub fn merge_faces(
    shape: &BrepShape,
    face_a: usize,
    face_b: usize,
) -> Result<EditResult, BevelError> {
    let op = "mergeFaces";
    check_face_index(shape, face_a, op)?;
    check_face_index(shape, face_b, op)?;
    if face_a == face_b {
        return Err(bad_edit(
            op,
            "same-face",
            Some(&format!("\"face\":{face_a}")),
        ));
    }
    let open = check_editable(shape, op)?;
    merge_faces_in(shape, face_a, face_b, open)
}

/// Merge body for a shape the caller has already checked with [`check_editable`]; `allow_open` is that check's result.
fn merge_faces_in(
    shape: &BrepShape,
    face_a: usize,
    face_b: usize,
    allow_open: bool,
) -> Result<EditResult, BevelError> {
    let op = "mergeFaces";
    let shells = shell_of_faces(shape);
    if shells[face_a] != shells[face_b] {
        return Err(bad_edit(
            op,
            "faces-in-different-shells",
            Some(&format!("\"faces\":[{face_a},{face_b}]")),
        ));
    }
    let mut d = draft_of(shape);
    let uses = draft_uses(&d);
    let mut shared: BTreeSet<usize> = BTreeSet::new();
    for (&edge, list) in &uses {
        if list.len() == 2
            && list.iter().any(|u| u.face == face_a)
            && list.iter().any(|u| u.face == face_b)
        {
            shared.insert(edge);
        }
    }
    if shared.is_empty() {
        return Err(bad_edit(
            op,
            "faces-not-adjacent",
            Some(&format!("\"faces\":[{face_a},{face_b}]")),
        ));
    }
    let how = co_surface(&d, face_a, face_b, op)?;
    // A seam is shared by the two faces too, but its two pcurves sit a whole period apart; only the cut coincides in (u, v).
    let shared_snapshot: Vec<usize> = shared.iter().copied().collect();
    for edge in shared_snapshot {
        let e = d.edges[edge];
        let Some(list) = uses.get(&edge) else {
            continue;
        };
        let a = list.iter().find(|u| u.face == face_a);
        let b = list.iter().find(|u| u.face == face_b);
        let (Some(a), Some(b)) = (a, b) else {
            continue;
        };
        if e.curve < 0 {
            continue;
        }
        let pa = &d.coedges[a.coedge].pcurve;
        let moved = match how {
            None => d.coedges[b.coedge].pcurve.clone(),
            Some(ref aff) => apply_affine(&d.coedges[b.coedge].pcurve, aff),
        };
        let t = 0.5 * (e.t0 + e.t1);
        let x = pcurve_point(pa, t);
        let y = pcurve_point(&moved, t);
        if (x[0] - y[0]).abs() > 1e-7 || (x[1] - y[1]).abs() > 1e-7 {
            shared.remove(&edge);
        }
    }
    if shared.is_empty() {
        return Err(partial(
            op,
            "only-seams-shared",
            Some(&format!("\"faces\":[{face_a},{face_b}]")),
        ));
    }
    let mut keep: Vec<usize> = Vec::new();
    let mut take = |d: &mut Draft, face: usize, move_face: bool| {
        let mut flat: Vec<usize> = Vec::new();
        for &l in &d.faces[face].loops {
            flat.extend_from_slice(&d.loops[l].coedges);
        }
        for c in flat {
            let co = d.coedges[c].clone();
            if shared.contains(&co.edge) {
                continue;
            }
            if !move_face {
                keep.push(c);
                continue;
            }
            match how {
                None => keep.push(c),
                Some(ref aff) => {
                    d.coedges.push(Coedge {
                        edge: co.edge,
                        reversed: if aff.flip { !co.reversed } else { co.reversed },
                        pcurve: apply_affine(&co.pcurve, aff),
                    });
                    keep.push(d.coedges.len() - 1);
                }
            }
        }
    };
    take(&mut d, face_a, false);
    take(&mut d, face_b, true);
    if keep.is_empty() {
        return Err(bad_edit(
            op,
            "nothing-left",
            Some(&format!("\"faces\":[{face_a},{face_b}]")),
        ));
    }
    let surface = d.surfaces[d.faces[face_a].surface].clone();
    let chains = chain_loops(&mut d, &surface, &keep, op)?;
    set_face_loops(&mut d, face_a, &chains, op)?;
    for s in &mut d.shells {
        s.retain(|&f| f != face_b);
    }
    let mut merged_from: BTreeSet<usize> = d.face_from[face_a].iter().copied().collect();
    merged_from.extend(d.face_from[face_b].iter().copied());
    d.face_from[face_a] = merged_from.into_iter().collect();
    finish_draft(&d, op, allow_open)
}

// ---- edges -----------------------------------------------------------------------------------

/// Where `b`'s parameter lands on `a`'s curve (`t = s + delta`), or `None` when the two do not lie on one curve.
fn join_delta(d: &Draft, a: &Edge, b: &Edge) -> Option<f64> {
    if a.curve == b.curve {
        return Some(0.0);
    }
    let ca = &d.curves[a.curve as usize];
    let cb = &d.curves[b.curve as usize];
    if ca == cb {
        return Some(0.0);
    }
    if let (Curve::Line { o: oa, d: da }, Curve::Line { o: ob, d: db }) = (ca, cb) {
        if dot3(*da, *db) > 1.0 - 1e-12 {
            let diff = sub3(*ob, *oa);
            let delta = dot3(diff, *da);
            let off = sub3(diff, scale3(*da, delta));
            if dist3(off, [0.0, 0.0, 0.0]) <= d.tol {
                return Some(delta);
            }
        }
    }
    None
}

/// Join two edges that continue one curve through a vertex no other edge touches into a single edge.
pub fn merge_edges(
    shape: &BrepShape,
    edge_a: usize,
    edge_b: usize,
) -> Result<EditResult, BevelError> {
    let op = "mergeEdges";
    check_edge_index(shape, edge_a, op)?;
    check_edge_index(shape, edge_b, op)?;
    if edge_a == edge_b {
        return Err(bad_edit(
            op,
            "same-edge",
            Some(&format!("\"edge\":{edge_a}")),
        ));
    }
    let open = check_editable(shape, op)?;
    merge_edges_in(draft_of(shape), edge_a, edge_b, op, open)
}

fn merge_edges_in(
    mut d: Draft,
    edge_a: usize,
    edge_b: usize,
    op: &str,
    allow_open: bool,
) -> Result<EditResult, BevelError> {
    let mut first = edge_a;
    let mut second = edge_b;
    let mut delta: Option<f64> = None;
    for [x, y] in [[edge_a, edge_b], [edge_b, edge_a]] {
        let ex = d.edges[x];
        let ey = d.edges[y];
        if ex.curve < 0 || ey.curve < 0 {
            return Err(bad_edit(
                op,
                "degenerate-edge",
                Some(&format!("\"edge\":{x}")),
            ));
        }
        if let Some(j) = join_delta(&d, &ex, &ey) {
            if ex.v1 == ey.v0 && (ex.t1 - (ey.t0 + j)).abs() <= PARAM_TOL * (1.0 + ex.t1.abs()) {
                first = x;
                second = y;
                delta = Some(j);
                break;
            }
        }
    }
    let Some(delta) = delta else {
        return Err(partial(
            op,
            "edges-not-continuous",
            Some(&format!("\"edges\":[{edge_a},{edge_b}]")),
        ));
    };
    let a = d.edges[first];
    let b = d.edges[second];
    let uses = draft_uses(&d);
    let joint = a.v1;
    for (&e, list) in &uses {
        if e == first || e == second || list.is_empty() {
            continue;
        }
        let ed = d.edges[e];
        if ed.v0 == joint || ed.v1 == joint {
            return Err(partial(
                op,
                "vertex-has-other-edges",
                Some(&format!("\"vertex\":{joint},\"edge\":{e}")),
            ));
        }
    }
    let empty_uses = Vec::new();
    let use_a = uses.get(&first).unwrap_or(&empty_uses);
    let use_b = uses.get(&second).unwrap_or(&empty_uses);
    if use_a.len() != use_b.len() {
        return Err(partial(
            op,
            "uneven-uses",
            Some(&format!("\"edges\":[{first},{second}]")),
        ));
    }
    let mut drop: BTreeSet<usize> = BTreeSet::new();
    let mut touched_loops: BTreeSet<usize> = BTreeSet::new();
    for ua in use_a {
        let ca = &d.coedges[ua.coedge];
        let lp = &d.loops[ua.loop_idx];
        let at = lp
            .coedges
            .iter()
            .position(|&c| c == ua.coedge)
            .expect("coedge in loop");
        let n = lp.coedges.len();
        let next_idx = if ca.reversed {
            (at + n - 1) % n
        } else {
            (at + 1) % n
        };
        let next_id = lp.coedges[next_idx];
        let cb = &d.coedges[next_id];
        if cb.edge != second || cb.reversed != ca.reversed {
            return Err(partial(
                op,
                "coedges-not-consecutive",
                Some(&format!("\"edges\":[{first},{second}]")),
            ));
        }
        if matches!(ca.pcurve, PCurve::Nurbs(_)) || matches!(cb.pcurve, PCurve::Nurbs(_)) {
            return Err(partial(
                op,
                "nurbs-pcurve",
                Some(&format!("\"edges\":[{first},{second}]")),
            ));
        }
        for k in 0..=4 {
            let s = b.t0 + ((b.t1 - b.t0) * (k as f64)) / 4.0;
            let p = pcurve_point(&ca.pcurve, s + delta);
            let q = pcurve_point(&cb.pcurve, s);
            if (p[0] - q[0]).abs() > 1e-7 || (p[1] - q[1]).abs() > 1e-7 {
                return Err(partial(
                    op,
                    "pcurves-differ",
                    Some(&format!("\"edges\":[{first},{second}],\"face\":{}", ua.face)),
                ));
            }
        }
        drop.insert(next_id);
        touched_loops.insert(ua.loop_idx);
    }
    for l in touched_loops {
        d.loops[l].coedges.retain(|c| !drop.contains(c));
    }
    d.edges[first] = Edge {
        t1: b.t1 + delta,
        v1: b.v1,
        tol: a.tol.max(b.tol),
        ..a
    };
    let mut merged_from: BTreeSet<usize> = d.edge_from[first].iter().copied().collect();
    merged_from.extend(d.edge_from[second].iter().copied());
    d.edge_from[first] = merged_from.into_iter().collect();
    finish_draft(&d, op, allow_open)
}

/// Split an edge at curve parameter `t` (strictly inside its range); every face using it is split consistently.
pub fn split_edge(shape: &BrepShape, edge: usize, t: f64) -> Result<EditResult, BevelError> {
    let op = "splitEdge";
    check_edge_index(shape, edge, op)?;
    let open = check_editable(shape, op)?;
    let e = shape.edges[edge];
    if e.curve < 0 {
        return Err(bad_edit(
            op,
            "degenerate-edge",
            Some(&format!("\"edge\":{edge}")),
        ));
    }
    if !t.is_finite() || !(t - e.t0 > PARAM_TOL) || !(e.t1 - t > PARAM_TOL) {
        return Err(bad_edit(
            op,
            "parameter-outside-edge",
            Some(&format!(
                "\"edge\":{edge},\"t\":{},\"range\":[{},{}]",
                fmt_json_f64(t),
                fmt_json_f64(e.t0),
                fmt_json_f64(e.t1)
            )),
        ));
    }
    let mut d = draft_of(shape);
    let curve = d.curves[e.curve as usize].clone();
    let p = curve_point(&curve, t);
    if dist3(p, d.vertices[e.v0].p) <= 2.0 * d.tol || dist3(p, d.vertices[e.v1].p) <= 2.0 * d.tol {
        return Err(bad_edit(
            op,
            "parameter-at-vertex",
            Some(&format!("\"edge\":{edge},\"t\":{}", fmt_json_f64(t))),
        ));
    }
    let mut curve_a = e.curve;
    let mut curve_b = e.curve;
    if let Curve::Nurbs(ref nc) = curve {
        let (c0, c1) = split_curve(nc, t)?;
        d.curves.push(Curve::Nurbs(c0));
        d.curves.push(Curve::Nurbs(c1));
        curve_a = (d.curves.len() - 2) as i32;
        curve_b = (d.curves.len() - 1) as i32;
    }
    d.vertices.push(Vertex { p, tol: d.tol });
    d.vertex_from.push(Vec::new());
    let mid = d.vertices.len() - 1;
    d.edges[edge] = Edge {
        curve: curve_a,
        t1: t,
        v1: mid,
        ..e
    };
    d.edges.push(Edge {
        curve: curve_b,
        t0: t,
        v0: mid,
        ..e
    });
    d.edge_from.push(vec![edge]);
    let second = d.edges.len() - 1;
    let edge_use_list = draft_uses(&d).remove(&edge).unwrap_or_default();
    for u in edge_use_list {
        let co = d.coedges[u.coedge].clone();
        let (lead, tail) = match &co.pcurve {
            PCurve::Nurbs(nc) => {
                let (p0, p1) = split_curve(nc, t)?;
                (PCurve::Nurbs(p0), PCurve::Nurbs(p1))
            }
            other => (other.clone(), other.clone()),
        };
        d.coedges[u.coedge] = Coedge {
            edge,
            reversed: co.reversed,
            pcurve: lead,
        };
        d.coedges.push(Coedge {
            edge: second,
            reversed: co.reversed,
            pcurve: tail,
        });
        let added = d.coedges.len() - 1;
        let lp = &mut d.loops[u.loop_idx];
        let at = lp
            .coedges
            .iter()
            .position(|&c| c == u.coedge)
            .expect("coedge in loop");
        lp.coedges.insert(if co.reversed { at } else { at + 1 }, added);
    }
    finish_draft(&d, op, open)
}

// ---- faces -----------------------------------------------------------------------------------

/// The constant parameter axis along the new split edge in [`split_face`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SplitAxis {
    U,
    V,
}

/// Options for [`split_face`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SplitFaceOptions {
    /// The parameter that stays constant along the new edge.
    pub axis: SplitAxis,
    pub at: f64,
}

struct IsoCurve {
    curve: Curve,
    t0: f64,
    t1: f64,
}

/// The iso-curve `axis = at` over `[lo, hi]` of the other parameter.
fn iso_curve(s: &Surface, axis: SplitAxis, at: f64, lo: f64, hi: f64) -> Option<IsoCurve> {
    let f = *s.frame()?;
    let radial = add3(scale3(f.x, cos(at)), scale3(f.y, sin(at)));
    let line = |o: P3, dir: P3, span: f64| IsoCurve {
        curve: Curve::Line { o, d: dir },
        t0: 0.0,
        t1: span,
    };
    let circle = |center: P3, radius: f64| IsoCurve {
        curve: Curve::Circle {
            frame: Frame { o: center, ..f },
            radius,
        },
        t0: lo,
        t1: hi,
    };
    let meridian = |center: P3, radius: f64| IsoCurve {
        curve: Curve::Circle {
            frame: Frame {
                o: center,
                x: radial,
                y: f.z,
                z: cross3(radial, f.z),
            },
            radius,
        },
        t0: lo,
        t1: hi,
    };
    match s {
        Surface::Plane { .. } => Some(match axis {
            SplitAxis::V => line(surface_point(s, lo, at), f.x, hi - lo),
            SplitAxis::U => line(surface_point(s, at, lo), f.y, hi - lo),
        }),
        Surface::Cylinder { radius, .. } => Some(match axis {
            SplitAxis::V => circle(madd3(f.o, f.z, at), *radius),
            SplitAxis::U => line(surface_point(s, at, lo), f.z, hi - lo),
        }),
        Surface::Cone {
            radius,
            half_angle,
            ..
        } => match axis {
            SplitAxis::V => {
                let r = *radius + at * sin(*half_angle);
                if r > 0.0 {
                    Some(circle(madd3(f.o, f.z, at * cos(*half_angle)), r))
                } else {
                    None
                }
            }
            SplitAxis::U => {
                let dir = madd3(scale3(radial, sin(*half_angle)), f.z, cos(*half_angle));
                Some(line(surface_point(s, at, lo), unit3(dir), hi - lo))
            }
        },
        Surface::Sphere { radius, .. } => Some(match axis {
            SplitAxis::V => circle(madd3(f.o, f.z, *radius * sin(at)), *radius * cos(at)),
            SplitAxis::U => meridian(f.o, *radius),
        }),
        Surface::Torus { major, minor, .. } => Some(match axis {
            SplitAxis::V => circle(
                madd3(f.o, f.z, *minor * sin(at)),
                *major + *minor * cos(at),
            ),
            SplitAxis::U => meridian(madd3(f.o, radial, *major), *minor),
        }),
        Surface::Nurbs(_) => None,
    }
}

fn side_coordinate(shape: &BrepShape, c: usize, axis: usize) -> (f64, f64) {
    let co = &shape.coedges[c];
    let ends = coedge_ends(&shape.edges[co.edge], co);
    (ends.start[axis], ends.end[axis])
}

enum Crossing {
    Param(f64),
    Vertex,
    None,
    Curved,
}

fn crossing_parameter(shape: &BrepShape, c: usize, axis: usize, at: f64) -> Crossing {
    let (start, end) = side_coordinate(shape, c, axis);
    if (start - at).abs() <= UV_TOL || (end - at).abs() <= UV_TOL {
        return Crossing::Vertex;
    }
    if (start - at) * (end - at) > 0.0 {
        return Crossing::None;
    }
    let co = &shape.coedges[c];
    match &co.pcurve {
        PCurve::Line { o, d } => {
            let slope = d[axis];
            if slope == 0.0 {
                Crossing::Curved
            } else {
                Crossing::Param((at - o[axis]) / slope)
            }
        }
        _ => Crossing::Curved,
    }
}

/// Cut a face of an analytic surface along `u = at` or `v = at`; the face must be a rectangle in `(u, v)`.
pub fn split_face(
    shape: &BrepShape,
    face: usize,
    options: SplitFaceOptions,
) -> Result<EditResult, BevelError> {
    let op = "splitFace";
    check_face_index(shape, face, op)?;
    let open = check_editable(shape, op)?;
    let surface = &shape.surfaces[shape.faces[face].surface];
    if matches!(surface, Surface::Nurbs(_)) {
        return Err(partial(op, "nurbs-face", Some(&format!("\"face\":{face}"))));
    }
    let g = grid_of(shape, face)?;
    let v_axis = options.axis == SplitAxis::V;
    let (lo, hi) = if v_axis { (g.v0, g.v1) } else { (g.u0, g.u1) };
    if !options.at.is_finite() || !(options.at - lo > UV_TOL) || !(hi - options.at > UV_TOL) {
        return Err(bad_edit(
            op,
            "parameter-outside-face",
            Some(&format!(
                "\"face\":{face},\"at\":{},\"range\":[{},{}]",
                fmt_json_f64(options.at),
                fmt_json_f64(lo),
                fmt_json_f64(hi)
            )),
        ));
    }
    let mut crossing: Vec<usize> = Vec::new();
    if v_axis {
        crossing.extend_from_slice(&g.right.coedges);
        crossing.extend_from_slice(&g.left.coedges);
    } else {
        crossing.extend_from_slice(&g.bottom.coedges);
        crossing.extend_from_slice(&g.top.coedges);
    }
    let axis_idx = if v_axis { 1 } else { 0 };
    // Preserve crossing traversal order (matching JS Map insertion order).
    let mut cuts: Vec<(usize, f64)> = Vec::new();
    let mut seen_edges: BTreeSet<usize> = BTreeSet::new();
    for c in crossing {
        match crossing_parameter(shape, c, axis_idx, options.at) {
            Crossing::Curved => {
                return Err(partial(
                    op,
                    "side-not-straight",
                    Some(&format!("\"face\":{face},\"coedge\":{c}")),
                ));
            }
            Crossing::Param(t) => {
                let e = shape.coedges[c].edge;
                if shape.edges[e].curve < 0 {
                    return Err(partial(
                        op,
                        "cut-through-pole",
                        Some(&format!("\"face\":{face}")),
                    ));
                }
                if seen_edges.insert(e) {
                    cuts.push((e, t));
                }
            }
            Crossing::Vertex | Crossing::None => {}
        }
    }
    let mut current = shape.clone();
    let mut provenance = Provenance::identity(shape);
    for (e, t) in cuts {
        let cut = split_edge(&current, e, t)?;
        current = cut.shape;
        provenance = compose_provenance(&provenance, &cut.provenance);
    }
    let done = cut_grid(&current, face, options, op, open)?;
    Ok(EditResult {
        shape: done.shape,
        provenance: compose_provenance(&provenance, &done.provenance),
    })
}

fn cut_grid(
    shape: &BrepShape,
    face: usize,
    options: SplitFaceOptions,
    op: &str,
    allow_open: bool,
) -> Result<EditResult, BevelError> {
    let g = grid_of(shape, face)?;
    let mut d = draft_of(shape);
    let surface_idx = d.faces[face].surface;
    let surface = d.surfaces[surface_idx].clone();
    let v_axis = options.axis == SplitAxis::V;
    let axis_idx = if v_axis { 1 } else { 0 };
    let at = options.at;

    let stop = |run: &[usize]| -> Option<usize> {
        run.iter()
            .position(|&c| (side_coordinate(shape, c, axis_idx).1 - at).abs() <= UV_TOL)
    };
    let (run_a, run_b) = if v_axis {
        (&g.right.coedges, &g.left.coedges)
    } else {
        (&g.bottom.coedges, &g.top.coedges)
    };
    let (Some(ia), Some(ib)) = (stop(run_a), stop(run_b)) else {
        return Err(partial(
            op,
            "no-vertex-at-parameter",
            Some(&format!("\"face\":{face}")),
        ));
    };
    let vertex_after = |d: &Draft, c: usize| end_vertex(d, &d.coedges[c]);
    let iso = if v_axis {
        iso_curve(&surface, SplitAxis::V, at, g.u0, g.u1)
    } else {
        iso_curve(&surface, SplitAxis::U, at, g.v0, g.v1)
    };
    let Some(iso) = iso else {
        return Err(partial(
            op,
            "no-iso-curve",
            Some(&format!("\"face\":{face}")),
        ));
    };
    // New edge runs +u at v = at (left to right) or +v at u = at (bottom to top).
    let from = if v_axis {
        vertex_after(&d, run_b[ib])
    } else {
        vertex_after(&d, run_a[ia])
    };
    let to = if v_axis {
        vertex_after(&d, run_a[ia])
    } else {
        vertex_after(&d, run_b[ib])
    };
    d.curves.push(iso.curve.clone());
    d.edges.push(Edge {
        curve: (d.curves.len() - 1) as i32,
        t0: iso.t0,
        t1: iso.t1,
        v0: from,
        v1: to,
        tol: d.tol,
    });
    d.edge_from.push(Vec::new());
    let edge = d.edges.len() - 1;
    let pc = pcurve_for(&surface, &iso.curve, iso.t0, iso.t1)?;
    d.coedges.push(Coedge {
        edge,
        reversed: false,
        pcurve: pc.clone(),
    });
    let forward = d.coedges.len() - 1;
    d.coedges.push(Coedge {
        edge,
        reversed: true,
        pcurve: pc,
    });
    let backward = d.coedges.len() - 1;

    let (lower, upper) = if v_axis {
        let mut lower = Vec::new();
        lower.extend_from_slice(&g.bottom.coedges);
        lower.extend_from_slice(&g.right.coedges[..=ia]);
        lower.push(backward);
        lower.extend_from_slice(&g.left.coedges[(ib + 1)..]);

        let mut upper = Vec::new();
        upper.extend_from_slice(&g.right.coedges[(ia + 1)..]);
        upper.extend_from_slice(&g.top.coedges);
        upper.extend_from_slice(&g.left.coedges[..=ib]);
        upper.push(forward);
        (lower, upper)
    } else {
        let mut lower = Vec::new();
        lower.extend_from_slice(&g.bottom.coedges[..=ia]);
        lower.push(forward);
        lower.extend_from_slice(&g.top.coedges[(ib + 1)..]);
        lower.extend_from_slice(&g.left.coedges);

        let mut upper = Vec::new();
        upper.extend_from_slice(&g.bottom.coedges[(ia + 1)..]);
        upper.extend_from_slice(&g.right.coedges);
        upper.extend_from_slice(&g.top.coedges[..=ib]);
        upper.push(backward);
        (lower, upper)
    };

    let f_clone = d.faces[face].clone();
    d.faces.push(DraftFace {
        loops: Vec::new(),
        ..f_clone
    });
    d.face_from.push(vec![face]);
    let added = d.faces.len() - 1;
    let shell = d
        .shells
        .iter_mut()
        .find(|s| s.contains(&face))
        .expect("face in shell");
    shell.push(added);

    for (target, ids) in [(face, lower), (added, upper)] {
        let aligned = align_ordered(&mut d, &surface, &ids, op)?;
        set_face_loops(&mut d, target, &[aligned], op)?;
    }
    finish_draft(&d, op, allow_open)
}

/// Replace the surface under a face's boundary; pcurves come from closed forms unless given per coedge.
#[derive(Debug, Clone, PartialEq)]
pub struct ReplaceFaceOptions {
    pub surface: Surface,
    /// Required for a NURBS surface (and any edge without a closed form), keyed by input coedge index.
    pub pcurves: Option<BTreeMap<usize, PCurve>>,
}

/// Move a face onto another surface that contains its boundary. The outward normal is kept: when the new frame
/// mirrors the old `(u, v)` winding, every coedge and the face flag flip together.
pub fn replace_face(
    shape: &BrepShape,
    face: usize,
    options: &ReplaceFaceOptions,
) -> Result<EditResult, BevelError> {
    let op = "replaceFace";
    check_face_index(shape, face, op)?;
    let open = check_editable(shape, op)?;
    let mut d = draft_of(shape);
    d.surfaces.push(options.surface.clone());
    let new_surface_idx = d.surfaces.len() - 1;
    d.faces[face].surface = new_surface_idx;

    let face_loop_ids = d.faces[face].loops.clone();
    let mut fresh: Vec<usize> = Vec::new();
    let mut outer_coedge: Option<usize> = None;
    for l in face_loop_ids {
        let lp_outer = d.loops[l].outer;
        let lp_coedges = d.loops[l].coedges.clone();
        for c in lp_coedges {
            let co = d.coedges[c].clone();
            let e = d.edges[co.edge];
            let pcurve = match options.pcurves.as_ref().and_then(|m| m.get(&c)) {
                Some(pc) => pc.clone(),
                None => {
                    if e.curve < 0 {
                        return Err(partial(
                            op,
                            "degenerate-edge-needs-pcurve",
                            Some(&format!("\"coedge\":{c}")),
                        ));
                    }
                    pcurve_for(&options.surface, &d.curves[e.curve as usize], e.t0, e.t1)?
                }
            };
            d.coedges.push(Coedge {
                edge: co.edge,
                reversed: co.reversed,
                pcurve,
            });
            let idx = d.coedges.len() - 1;
            fresh.push(idx);
            if lp_outer && outer_coedge.is_none() {
                outer_coedge = Some(idx);
            }
        }
    }
    let mut chains = chain_loops(&mut d, &options.surface, &fresh, op)?;
    if let Some(oc) = outer_coedge {
        if let Some(outer_chain) = chains.iter().find(|ch| ch.contains(&oc)) {
            let winding: f64 = outer_chain.iter().fold(0.0, |a, &c| {
                let co = &d.coedges[c];
                a + coedge_green(&d.edges[co.edge], co)
            });
            if winding < 0.0 {
                for &c in &fresh {
                    d.coedges[c].reversed = !d.coedges[c].reversed;
                }
                d.faces[face].reversed = !d.faces[face].reversed;
                chains = chain_loops(&mut d, &options.surface, &fresh, op)?;
            }
        }
    }
    set_face_loops(&mut d, face, &chains, op)?;
    finish_draft(&d, op, open)
}

// ---- holes -----------------------------------------------------------------------------------

/// The hole loops of a face as shape loop indices.
pub fn hole_loops(shape: &BrepShape, face: usize) -> Vec<usize> {
    let Some(f) = shape.faces.get(face) else {
        return Vec::new();
    };
    f.loops
        .iter()
        .copied()
        .filter(|&l| !shape.loops[l].outer)
        .collect()
}

/// Fill a hole: drop the hole loop, delete the faces that make its wall (everything reached across the loop's
/// edges), and drop the matching hole loop on the far side of a through hole. A wall that meets any outer
/// boundary is not a hole and the edit fails.
pub fn remove_hole(
    shape: &BrepShape,
    face: usize,
    loop_idx: usize,
) -> Result<EditResult, BevelError> {
    let op = "removeHole";
    check_face_index(shape, face, op)?;
    let Some(target) = shape.loops.get(loop_idx) else {
        return Err(bad_edit(
            op,
            "loop-not-on-face",
            Some(&format!("\"face\":{face},\"loop\":{loop_idx}")),
        ));
    };
    if !shape.faces[face].loops.contains(&loop_idx) {
        return Err(bad_edit(
            op,
            "loop-not-on-face",
            Some(&format!("\"face\":{face},\"loop\":{loop_idx}")),
        ));
    }
    if target.outer {
        return Err(bad_edit(
            op,
            "loop-is-outer",
            Some(&format!("\"face\":{face},\"loop\":{loop_idx}")),
        ));
    }
    let open = check_editable(shape, op)?;
    let uses = edge_uses(shape);
    let mut walls: BTreeSet<usize> = BTreeSet::new();
    let mut dropped: BTreeMap<usize, usize> = BTreeMap::new();
    dropped.insert(loop_idx, face);
    let mut queue: Vec<usize> = Vec::new();

    let cross = |l: usize,
                 walls: &mut BTreeSet<usize>,
                 dropped: &mut BTreeMap<usize, usize>,
                 queue: &mut Vec<usize>|
     -> Option<BevelError> {
        for &c in &shape.loops[l].coedges {
            let e = shape.coedges[c].edge;
            let others: Vec<_> = uses[e].iter().filter(|u| u.coedge != c).collect();
            if others.len() != 1 {
                return Some(partial(
                    op,
                    "open-or-nonmanifold-wall",
                    Some(&format!("\"edge\":{e}")),
                ));
            }
            let next = others[0];
            if dropped.contains_key(&next.loop_idx) || walls.contains(&next.face) {
                continue;
            }
            if next.face == face {
                return Some(partial(
                    op,
                    "wall-returns-to-face",
                    Some(&format!("\"face\":{face},\"edge\":{e}")),
                ));
            }
            if shape.loops[next.loop_idx].outer {
                walls.insert(next.face);
                queue.push(next.face);
            } else {
                dropped.insert(next.loop_idx, next.face);
            }
        }
        None
    };

    let mut failure = cross(loop_idx, &mut walls, &mut dropped, &mut queue);
    while failure.is_none() {
        let Some(wf) = queue.pop() else {
            break;
        };
        for &l in &shape.faces[wf].loops {
            if failure.is_none() {
                failure = cross(l, &mut walls, &mut dropped, &mut queue);
            }
        }
    }
    if let Some(err) = failure {
        return Err(err);
    }
    if walls.is_empty() {
        return Err(partial(
            op,
            "hole-has-no-wall",
            Some(&format!("\"face\":{face},\"loop\":{loop_idx}")),
        ));
    }
    let mut d = draft_of(shape);
    for (l, owner) in dropped {
        if walls.contains(&owner) {
            continue;
        }
        d.faces[owner].loops.retain(|&x| x != l);
    }
    for s in &mut d.shells {
        s.retain(|x| !walls.contains(x));
    }
    finish_draft(&d, op, open)
}

// ---- simplify --------------------------------------------------------------------------------

/// Merge every pair of adjacent co-surface faces, then every pair of edges that continue one curve
/// through a bare vertex.
pub fn simplify(shape: &BrepShape) -> Result<EditResult, BevelError> {
    let mut current = shape.clone();
    let mut provenance = Provenance::identity(shape);

    loop {
        let Ok(open) = check_editable(&current, "mergeFaces") else {
            break;
        };
        let uses = edge_uses(&current);
        let mut merged_one = false;
        for list in &uses {
            if list.len() != 2 || list[0].face == list[1].face {
                continue;
            }
            if let Ok(merged) = merge_faces_in(&current, list[0].face, list[1].face, open) {
                current = merged.shape;
                provenance = compose_provenance(&provenance, &merged.provenance);
                merged_one = true;
                break;
            }
        }
        if !merged_one {
            break;
        }
    }

    loop {
        let Ok(open) = check_editable(&current, "mergeEdges") else {
            break;
        };
        let mut by_vertex: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for (i, e) in current.edges.iter().enumerate() {
            if e.curve < 0 {
                continue;
            }
            group_edge_at_vertices(&mut by_vertex, i, e.v0, e.v1);
        }
        let mut merged_one = false;
        for list in by_vertex.values() {
            if list.len() != 2 {
                continue;
            }
            if let Ok(merged) =
                merge_edges_in(draft_of(&current), list[0], list[1], "mergeEdges", open)
            {
                current = merged.shape;
                provenance = compose_provenance(&provenance, &merged.provenance);
                merged_one = true;
                break;
            }
        }
        if !merged_one {
            break;
        }
    }

    Ok(EditResult {
        shape: current,
        provenance,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::measure::test_fixtures::{
        make_box, make_box_with_bore, make_cylinder, make_sphere, make_torus,
    };
    use crate::brep::validate::validate;

    fn assert_valid_and_same_size(a: &BrepShape, b: &BrepShape) {
        let v = validate(b);
        assert!(v.ok, "validation issues: {:?}", v.issues);
        let ma = measure(a).expect("measure a");
        let mb = measure(b).expect("measure b");
        assert!((mb.area - ma.area).abs() < 1e-9, "area {} != {}", mb.area, ma.area);
        assert!(
            (mb.volume - ma.volume).abs() < 1e-9,
            "volume {} != {}",
            mb.volume,
            ma.volume
        );
    }

    #[test]
    fn delete_faces_opens_shell_and_tracks_provenance() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let r = delete_faces(&b, &[4]).expect("delete face 4");
        assert_eq!(r.shape.faces.len(), 5);
        let v = validate(&r.shape);
        assert!(!v.ok);
        assert_eq!(v.issues.len(), 4);
        for issue in &v.issues {
            assert_eq!(issue.code, crate::brep::types::BrepDetailCode::EdgeUse);
            assert_eq!(issue.ids.get("uses"), Some(&1));
        }

        let r2 = delete_faces(&b, &[0, 1]).expect("delete 2 faces");
        assert_eq!(
            r2.provenance.faces,
            vec![vec![2], vec![3], vec![4], vec![5]]
        );
        assert!(delete_faces(&b, &[]).is_err());
        assert!(delete_faces(&b, &[99]).is_err());
        assert!(delete_faces(&b, &[0, 1, 2, 3, 4, 5]).is_err());
    }

    #[test]
    fn split_edge_and_merge_edges_round_trip_box_cylinder_and_nurbs() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let e = b.edges[0];
        let cut = split_edge(&b, 0, 0.5 * (e.t0 + e.t1)).expect("split edge");
        assert_valid_and_same_size(&b, &cut.shape);
        assert_eq!(cut.shape.vertices.len(), b.vertices.len() + 1);
        assert_eq!(cut.shape.edges.len(), b.edges.len() + 1);
        assert_eq!(cut.provenance.vertices[cut.shape.vertices.len() - 1], Vec::<usize>::new());

        let added = cut.shape.edges.len() - 1;
        let back = merge_edges(&cut.shape, 0, added).expect("merge edges");
        assert_valid_and_same_size(&b, &back.shape);
        assert_eq!(back.shape.edges.len(), b.edges.len());
        assert_eq!(back.provenance.edges[0], vec![0, added]);

        // Cylinder circle edge
        let cyl = make_cylinder(1.5, 3.0, 0.0);
        let circle_e = cyl
            .edges
            .iter()
            .position(|ed| ed.curve >= 0 && matches!(cyl.curves[ed.curve as usize], Curve::Circle { .. }))
            .expect("circle edge");
        let ce = cyl.edges[circle_e];
        let cut_c = split_edge(&cyl, circle_e, 0.5 * (ce.t0 + ce.t1)).expect("split circle edge");
        assert_valid_and_same_size(&cyl, &cut_c.shape);

        // NURBS edge + NURBS pcurve split
        let mut nurbs_box = make_box(2.0, 2.0, 2.0, [0.0; 3], "nb", "body");
        let e0 = nurbs_box.edges[0];
        let p0 = nurbs_box.vertices[e0.v0].p;
        let p1 = nurbs_box.vertices[e0.v1].p;
        let pm = [
            0.5 * (p0[0] + p1[0]),
            0.5 * (p0[1] + p1[1]),
            0.5 * (p0[2] + p1[2]),
        ];
        nurbs_box.curves[e0.curve as usize] = Curve::Nurbs(NurbsCurve {
            degree: 2,
            points: vec![p0, pm, p1],
            weights: None,
            knots: vec![e0.t0, e0.t0, e0.t0, e0.t1, e0.t1, e0.t1],
        });
        for co in &mut nurbs_box.coedges {
            if co.edge == 0 {
                let a = pcurve_point(&co.pcurve, e0.t0);
                let b_pt = pcurve_point(&co.pcurve, e0.t1);
                co.pcurve = PCurve::Nurbs(NurbsCurve {
                    degree: 1,
                    points: vec![[a[0], a[1], 0.0], [b_pt[0], b_pt[1], 0.0]],
                    weights: None,
                    knots: vec![e0.t0, e0.t0, e0.t1, e0.t1],
                });
            }
        }
        assert!(validate(&nurbs_box).ok);
        let cut_n = split_edge(&nurbs_box, 0, 0.5 * (e0.t0 + e0.t1)).expect("split nurbs edge");
        assert!(validate(&cut_n.shape).ok);
        assert_eq!(cut_n.shape.edges.len(), nurbs_box.edges.len() + 1);

        // Reject invalid parameters
        let err = split_edge(&b, 0, e.t0).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"parameter-outside-edge\""));
        assert!(split_edge(&b, 99, 0.5).is_err());
        assert!(merge_edges(&b, 0, 0).is_err());
    }

    #[test]
    fn split_face_merge_faces_and_replace_face_round_trip_analytics() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let cyl = make_cylinder(1.5, 3.0, 0.0);
        let sph = make_sphere(2.0);
        let tor = make_torus(3.0, 1.0);

        let cyl_side = cyl
            .faces
            .iter()
            .position(|f| matches!(cyl.surfaces[f.surface], Surface::Cylinder { .. }))
            .unwrap();

        let cases: Vec<(&str, &BrepShape, usize, SplitAxis, f64)> = vec![
            ("box u", &b, 4, SplitAxis::U, 0.3),
            ("box v", &b, 4, SplitAxis::V, -0.7),
            ("cyl u", &cyl, cyl_side, SplitAxis::U, 2.0),
            ("cyl v", &cyl, cyl_side, SplitAxis::V, 0.4),
            ("sphere v", &sph, 0, SplitAxis::V, 0.5),
            ("torus u", &tor, 0, SplitAxis::U, 1.1),
            ("torus v", &tor, 0, SplitAxis::V, 2.2),
        ];

        for (name, shape, face, axis, at) in cases {
            let cut = split_face(shape, face, SplitFaceOptions { axis, at })
                .unwrap_or_else(|e| panic!("{name} split failed: {e:?}"));
            assert_valid_and_same_size(shape, &cut.shape);
            assert_eq!(cut.shape.faces.len(), shape.faces.len() + 1, "{name}");
            let added = cut.shape.faces.len() - 1;
            assert_eq!(cut.provenance.faces[face], vec![face]);
            assert_eq!(cut.provenance.faces[added], vec![face]);

            let back = merge_faces(&cut.shape, face, added)
                .unwrap_or_else(|e| panic!("{name} merge failed: {e:?}"));
            assert_valid_and_same_size(shape, &back.shape);
            assert_eq!(back.shape.faces.len(), shape.faces.len(), "{name}");
        }

        // Pole cut refused
        let err = split_face(&sph, 0, SplitFaceOptions { axis: SplitAxis::U, at: 0.5 }).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"cut-through-pole\""));

        // Mirrored plane frame replace_face + merge_faces
        let cut = split_face(&b, 4, SplitFaceOptions { axis: SplitAxis::V, at: 0.2 }).unwrap();
        let added = cut.shape.faces.len() - 1;
        let Surface::Plane { frame: f } = cut.shape.surfaces[cut.shape.faces[added].surface] else {
            panic!("plane expected");
        };
        let mirrored = replace_face(
            &cut.shape,
            added,
            &ReplaceFaceOptions {
                surface: Surface::Plane {
                    frame: Frame {
                        o: f.o,
                        x: f.y,
                        y: f.x,
                        z: [-f.z[0], -f.z[1], -f.z[2]],
                    },
                },
                pcurves: None,
            },
        )
        .expect("replace mirrored plane");
        assert_valid_and_same_size(&b, &mirrored.shape);
        let merged = merge_faces(&mirrored.shape, 4, added).expect("merge mirrored planes");
        assert_valid_and_same_size(&b, &merged.shape);
        assert_eq!(merged.shape.faces.len(), 6);

        // Displaced surface rejected by replace_face
        let bad = replace_face(
            &b,
            4,
            &ReplaceFaceOptions {
                surface: Surface::Plane {
                    frame: Frame {
                        o: [0.0, 0.0, 99.0],
                        x: [1.0, 0.0, 0.0],
                        y: [0.0, 1.0, 0.0],
                        z: [0.0, 0.0, 1.0],
                    },
                },
                pcurves: None,
            },
        );
        assert!(bad.is_err());
    }

    #[test]
    fn remove_hole_fills_through_bore_and_simplify_collapses_splits() {
        let bore = make_box_with_bore(0.35);
        let face_with_hole = bore
            .faces
            .iter()
            .position(|f| f.loops.len() == 2)
            .expect("face with hole");
        let holes = hole_loops(&bore, face_with_hole);
        assert_eq!(holes.len(), 1);

        let filled = remove_hole(&bore, face_with_hole, holes[0]).expect("remove hole");
        let v = validate(&filled.shape);
        assert!(v.ok, "issues: {:?}", v.issues);
        assert_eq!(filled.shape.faces.len(), 6);
        assert_eq!(v.shells[0].genus, 0.0);
        let m = measure(&filled.shape).unwrap();
        assert!((m.volume - 8.0).abs() < 1e-9);

        // Outer loop refused
        let outer = bore.faces[face_with_hole]
            .loops
            .iter()
            .copied()
            .find(|&l| bore.loops[l].outer)
            .unwrap();
        let err = remove_hole(&bore, face_with_hole, outer).unwrap_err();
        assert!(err.detail_json.contains("\"reason\":\"loop-is-outer\""));

        // Simplify collapses chained face + edge splits back to 6-face 12-edge box
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "b", "body");
        let r1 = split_face(&b, 4, SplitFaceOptions { axis: SplitAxis::U, at: 0.3 }).unwrap();
        let r2 = split_face(&r1.shape, 4, SplitFaceOptions { axis: SplitAxis::V, at: 0.2 }).unwrap();
        let e0 = r2.shape.edges[0];
        let r3 = split_edge(&r2.shape, 0, 0.5 * (e0.t0 + e0.t1)).unwrap();
        let simp = simplify(&r3.shape).expect("simplify");
        assert_valid_and_same_size(&b, &simp.shape);
        assert_eq!(simp.shape.faces.len(), 6);
        assert_eq!(simp.shape.edges.len(), 12);
        assert_eq!(simp.shape.vertices.len(), 8);
    }
}
