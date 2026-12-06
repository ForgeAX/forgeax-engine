//! Union of a NURBS wall solid with a planar plate solid from clipped section branches,
//! matching `@forgeax/engine-modeling`'s `src/brep/nurbs-plane-union.ts` verbatim.
//!
//! Each section becomes one NURBS edge shared by the wall hole loop and the planar plate piece
//! it bounds. Plate edges are pre-split at section ends so chord endpoints are plate vertices.
//! The wall keeps its outer loop and gains one hole per closed chain of sections; plate faces
//! split along their chords and keep the pieces outside the wall. Shapes outside this family
//! are refused by name.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::assembler::{Copier, LoopEdge, ShapeAssembler};
use crate::brep::curves::curve_point;
use crate::brep::split::split_edge_at;
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, PCurve, Surface,
};
use crate::brep::vec::{centroid, dist3, dot3, madd3, sub3, P2, P3};
use crate::nurbs::algebra::split_curve;
use crate::nurbs::basis::domain;
use crate::nurbs::eval::curve_point as nurbs_point;
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

/// Operand side index (`0` or `1`).
pub type Side = usize;

pub const CHORD_SAMPLES: usize = 8;

/// One clipped intersection branch between a NURBS wall face and a planar plate face.
#[derive(Debug, Clone, PartialEq)]
pub struct NurbsSection {
    /// Face index on the wall solid.
    pub wall_face: usize,
    /// Face index on the plate solid.
    pub plate_face: usize,
    /// The 3D section and its trims on the wall and on the plate; parameters are the knot domain.
    pub curve: NurbsCurve,
    pub on_wall: NurbsCurve,
    pub on_plate: NurbsCurve,
    pub t0: f64,
    pub t1: f64,
    pub p0: P3,
    pub p1: P3,
}

/// Inputs to [`union_nurbs_plane`].
pub struct NurbsPlaneUnionInput<'a, F>
where
    F: Fn(Side, P3) -> bool,
{
    pub solids: [&'a BrepShape; 2],
    pub wall_side: Side,
    pub sections: &'a [NurbsSection],
    pub diag: f64,
    pub tol: f64,
    /// Inside test of a point against one input solid (ray parity through its tessellation).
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
        "a NURBS-wall union in the supported family",
        Some(&fields),
    )
}

/// The sub-curve over `[lo, hi]` on the original knot parameters.
pub fn sub_nurbs(c: &NurbsCurve, lo: f64, hi: f64) -> Result<NurbsCurve, BevelError> {
    let (a, b) = domain(c);
    let mut cur = c.clone();
    if hi < b {
        cur = split_curve(&cur, hi)?.0;
    }
    if lo > a {
        cur = split_curve(&cur, lo)?.1;
    }
    let (da, db) = domain(&cur);
    if !((da - lo).abs() <= 1e-9 && (db - hi).abs() <= 1e-9) {
        return refuse(
            "section-domain",
            Some(&format!(
                "\"lo\":{},\"hi\":{},\"da\":{},\"db\":{}",
                fmt_json_f64(lo),
                fmt_json_f64(hi),
                fmt_json_f64(da),
                fmt_json_f64(db)
            )),
        );
    }
    Ok(cur)
}

/// Split the plate's line edge that carries `p` at `p`, unless `p` is already one of its ends.
fn split_plate_at(
    shape: &BrepShape,
    face: usize,
    p: P3,
    tol: f64,
) -> Result<BrepShape, BevelError> {
    let Some(f) = shape.faces.get(face) else {
        return refuse("plate-face-index", Some(&format!("\"face\":{face}")));
    };
    for &l in &f.loops {
        let Some(lp) = shape.loops.get(l) else {
            continue;
        };
        for &c in &lp.coedges {
            let co = &shape.coedges[c];
            let Some(e) = shape.edges.get(co.edge) else {
                continue;
            };
            if e.curve < 0 {
                continue;
            }
            let Curve::Line { o, d } = &shape.curves[e.curve as usize] else {
                continue;
            };
            let t = dot3(sub3(p, *o), *d);
            if t < e.t0 - tol || t > e.t1 + tol {
                continue;
            }
            if dist3(madd3(*o, *d, t), p) > tol {
                continue;
            }
            if t <= e.t0 + tol || t >= e.t1 - tol {
                return Ok(shape.clone());
            }
            let r = split_edge_at(shape, co.edge, t)?;
            return Ok(r.shape);
        }
    }
    refuse("section-off-plate-edge", Some(&format!("\"face\":{face}")))
}

/// Move a section's clamped end control points onto the plate vertex that coincides with them.
fn snap_to_vertices(c: &NurbsCurve, shape: &BrepShape, tol: f64) -> NurbsCurve {
    let (a, b) = domain(c);
    let mut points = c.points.clone();
    let last = points.len() - 1;
    for (t, at) in [(a, 0usize), (b, last)] {
        let p = nurbs_point(c, t);
        let mut best: Option<P3> = None;
        let mut best_d = 10.0 * tol;
        for v in &shape.vertices {
            let d = dist3(v.p, p);
            if d <= best_d {
                best = Some(v.p);
                best_d = d;
            }
        }
        if let Some(bp) = best {
            points[at] = bp;
        }
    }
    NurbsCurve {
        degree: c.degree,
        points,
        weights: c.weights.clone(),
        knots: c.knots.clone(),
    }
}

#[inline]
fn near(a: P3, b: P3, tol: f64) -> bool {
    dist3(a, b) <= 10.0 * tol
}

/// One boundary item of a planar plate cycle: a copied plate edge, or a section chord.
#[derive(Debug, Clone, Copy)]
enum Item {
    Edge {
        edge: usize,
        from: P3,
    },
    Chord {
        section: usize,
        reversed: bool,
        from: P3,
    },
}

impl Item {
    #[inline]
    fn from(self) -> P3 {
        match self {
            Self::Edge { from, .. } | Self::Chord { from, .. } => from,
        }
    }
}

fn arc(items: &[Item], from: usize, to: usize) -> Vec<Item> {
    let mut out = Vec::new();
    let mut i = from;
    while i != to {
        out.push(items[i]);
        i = (i + 1) % items.len();
    }
    out
}

/// Split a planar cycle along chords whose ends are cycle vertices. A chord cuts the cycle into
/// the arc from its start to its end plus the chord back, and the remaining arc plus the chord
/// forward.
fn split_cycle(
    items: &[Item],
    chords: &[usize],
    sections: &[NurbsSection],
    tol: f64,
) -> Result<Vec<Vec<Item>>, BevelError> {
    if chords.is_empty() {
        return Ok(vec![items.to_vec()]);
    }
    let s = chords[0];
    let sec = &sections[s];
    let a = items.iter().position(|i| near(i.from(), sec.p0, tol));
    let b = items.iter().position(|i| near(i.from(), sec.p1, tol));
    let (Some(a), Some(b)) = (a, b) else {
        return refuse(
            "chord-end-not-on-cycle",
            Some(&format!("\"section\":{s}")),
        );
    };
    let arc_a = arc(items, a, b);
    let arc_b = arc(items, b, a);
    let pts_a: Vec<P3> = arc_a.iter().map(|i| i.from()).collect();
    let pts_b: Vec<P3> = arc_b.iter().map(|i| i.from()).collect();
    let on_arc = |pts: &[P3], q: P3| pts.iter().any(|&x| near(x, q, tol));

    let mut in_a = Vec::new();
    let mut in_b = Vec::new();
    for &c in &chords[1..] {
        let cs = &sections[c];
        let in_a_all = on_arc(&pts_a, cs.p0) && on_arc(&pts_a, cs.p1);
        let in_b_all = on_arc(&pts_b, cs.p0) && on_arc(&pts_b, cs.p1);
        if in_a_all {
            in_a.push(c);
        } else if in_b_all {
            in_b.push(c);
        } else {
            return refuse("chord-crosses-chord", Some(&format!("\"section\":{c}")));
        }
    }

    let back = Item::Chord {
        section: s,
        reversed: true,
        from: sec.p1,
    };
    let fwd = Item::Chord {
        section: s,
        reversed: false,
        from: sec.p0,
    };
    let mut cycle_a = arc_a;
    cycle_a.push(back);
    let mut cycle_b = arc_b;
    cycle_b.push(fwd);

    let mut first = split_cycle(&cycle_a, &in_a, sections, tol)?;
    let second = split_cycle(&cycle_b, &in_b, sections, tol)?;
    first.extend(second);
    Ok(first)
}

/// Boundary samples of one piece, used for its interior test in the plate plane.
fn boundary_samples(items: &[Item], sections: &[NurbsSection], curves: &[Curve]) -> Vec<P3> {
    let mut pts = Vec::new();
    for &i in items {
        match i {
            Item::Edge { from, .. } => pts.push(from),
            Item::Chord {
                section, reversed, ..
            } => {
                let c = &curves[section];
                let sec = &sections[section];
                for k in 0..CHORD_SAMPLES {
                    let frac = (k as f64) / (CHORD_SAMPLES as f64);
                    let f = if reversed { 1.0 - frac } else { frac };
                    pts.push(curve_point(c, sec.t0 + (sec.t1 - sec.t0) * f));
                }
            }
        }
    }
    pts
}

/// A point of the piece far from its chords. The solid's tessellation is coarse near a curved
/// wall, so a centroid lying close to a chord can classify wrongly; the plate boundary farthest
/// from the chords classifies reliably.
fn interior_probe(
    piece: &[Item],
    sections: &[NurbsSection],
    curves: &[Curve],
    fallback: P3,
) -> P3 {
    let mut chord_pts = Vec::new();
    for &i in piece {
        if let Item::Chord { section, .. } = i {
            let sec = &sections[section];
            let c = &curves[section];
            for k in 0..=CHORD_SAMPLES {
                let f = (k as f64) / (CHORD_SAMPLES as f64);
                chord_pts.push(curve_point(c, sec.t0 + (sec.t1 - sec.t0) * f));
            }
        }
    }
    let mut best: Option<P3> = None;
    let mut best_d = -1.0_f64;
    for (k, &i) in piece.iter().enumerate() {
        let Item::Edge { from, .. } = i else {
            continue;
        };
        let nxt = piece[(k + 1) % piece.len()].from();
        let mid: P3 = [
            (from[0] + nxt[0]) / 2.0,
            (from[1] + nxt[1]) / 2.0,
            (from[2] + nxt[2]) / 2.0,
        ];
        let d = chord_pts
            .iter()
            .fold(f64::INFINITY, |m, &q| m.min(dist3(q, mid)));
        if d > best_d {
            best_d = d;
            best = Some(mid);
        }
    }
    best.unwrap_or(fallback)
}

/// Ray-parity point-in-polygon in the plane frame of a plate face.
fn in_polygon(frame: &Frame, poly: &[P3], p: P3) -> bool {
    if poly.is_empty() {
        return false;
    }
    let pt = |q: P3| -> P2 {
        let d = sub3(q, frame.o);
        [dot3(d, frame.x), dot3(d, frame.y)]
    };
    let [px, py] = pt(p);
    let mut inside = false;
    let mut j = poly.len() - 1;
    for i in 0..poly.len() {
        let [ax, ay] = pt(poly[i]);
        let [bx, by] = pt(poly[j]);
        if (ay > py) != (by > py) && px < ((bx - ax) * (py - ay)) / (by - ay) + ax {
            inside = !inside;
        }
        j = i;
    }
    inside
}

struct PinEnd {
    i: usize,
    key: usize,
    p: P3,
    uv: P3,
}

/// Give the pcurve ends that meet at one 3D joint a single `(u, v)`. Marched sections meeting at
/// a corner carry ends that differ by solver noise, which the assembler's `(u, v)` chain test
/// rejects.
fn pin_shared_ends<E>(
    pcs: &[NurbsCurve],
    pts: &[[P3; 2]],
    keys: &[usize],
    tol: f64,
    exact: E,
) -> Vec<NurbsCurve>
where
    E: Fn(usize, P3) -> Option<P2>,
{
    let mut ends = Vec::with_capacity(pcs.len() * 2);
    for (i, pc) in pcs.iter().enumerate() {
        let (a, b) = domain(pc);
        ends.push(PinEnd {
            i,
            key: keys[i],
            p: pts[i][0],
            uv: nurbs_point(pc, a),
        });
        ends.push(PinEnd {
            i,
            key: keys[i],
            p: pts[i][1],
            uv: nurbs_point(pc, b),
        });
    }
    let mut target: BTreeMap<usize, P2> = BTreeMap::new();
    for (k, e) in ends.iter().enumerate() {
        if target.contains_key(&k) {
            continue;
        }
        if let Some(closed) = exact(e.i, e.p) {
            target.insert(k, closed);
            continue;
        }
        let mut group = Vec::new();
        let mut sum_u = 0.0;
        let mut sum_v = 0.0;
        for (j, f) in ends.iter().enumerate() {
            if f.key != e.key || !near(f.p, e.p, tol) {
                continue;
            }
            group.push(j);
            sum_u += f.uv[0];
            sum_v += f.uv[1];
        }
        let uv = [sum_u / (group.len() as f64), sum_v / (group.len() as f64)];
        for j in group {
            target.insert(j, uv);
        }
    }
    pcs.iter()
        .enumerate()
        .map(|(i, pc)| {
            let mut points = pc.points.clone();
            let last = points.len() - 1;
            for w in [0usize, 1usize] {
                let j = 2 * i + w;
                let uv = target[&j];
                let at = if w == 0 { 0 } else { last };
                points[at] = [uv[0], uv[1], points[at][2]];
            }
            NurbsCurve {
                degree: pc.degree,
                points,
                weights: pc.weights.clone(),
                knots: pc.knots.clone(),
            }
        })
        .collect()
}

/// Assemble the union of a NURBS wall solid and a planar plate solid from clipped sections.
pub fn union_nurbs_plane<F>(input: NurbsPlaneUnionInput<'_, F>) -> Result<BrepShape, BevelError>
where
    F: Fn(Side, P3) -> bool,
{
    let NurbsPlaneUnionInput {
        solids,
        wall_side,
        sections,
        diag,
        tol,
        inside,
    } = input;
    if wall_side > 1 {
        return refuse("wall-side", Some(&format!("\"wallSide\":{wall_side}")));
    }
    let plate_side: Side = 1 - wall_side;
    let wall = solids[wall_side];
    let mut plate = solids[plate_side].clone();
    for s in sections {
        for p in [s.p0, s.p1] {
            plate = split_plate_at(&plate, s.plate_face, p, tol)?;
        }
    }

    let mut out = ShapeAssembler::create(js_max(diag, tol), ToleranceOptions::default())?;
    let mut cw = Copier::new(wall);
    let mut cp = Copier::new(&plate);

    // Each section is one edge, shared by the wall hole loop and the plate piece it bounds.
    let mut sec_edge = Vec::with_capacity(sections.len());
    let mut sec_curve = Vec::with_capacity(sections.len());
    let mut sec_wall = Vec::with_capacity(sections.len());
    let mut sec_plate = Vec::with_capacity(sections.len());
    let mut sec_span = Vec::with_capacity(sections.len());
    for s in sections {
        let c3raw = sub_nurbs(&s.curve, s.t0, s.t1)?;
        let c3 = snap_to_vertices(&c3raw, &plate, tol);
        let w = sub_nurbs(&s.on_wall, s.t0, s.t1)?;
        let p = sub_nurbs(&s.on_plate, s.t0, s.t1)?;
        let span = [nurbs_point(&c3, s.t0), nurbs_point(&c3, s.t1)];
        let curve = Curve::Nurbs(c3);
        let cid = out.curve(curve.clone());
        sec_edge.push(out.edge(cid, s.t0, s.t1));
        sec_curve.push(curve);
        sec_span.push(span);
        sec_wall.push(w);
        sec_plate.push(p);
    }

    let wall_keys: Vec<usize> = sections.iter().map(|s| s.wall_face).collect();
    let plate_keys: Vec<usize> = sections.iter().map(|s| s.plate_face).collect();
    let sec_wall = pin_shared_ends(&sec_wall, &sec_span, &wall_keys, tol, |_, _| None);
    let sec_plate = pin_shared_ends(&sec_plate, &sec_span, &plate_keys, tol, |i, p| {
        let face = plate.faces.get(sections[i].plate_face)?;
        let Surface::Plane { frame } = plate.surfaces.get(face.surface)? else {
            return None;
        };
        let d = sub3(p, frame.o);
        Some([dot3(d, frame.x), dot3(d, frame.y)])
    });

    let mut faces = Vec::new();

    for f in 0..wall.faces.len() {
        let face = &wall.faces[f];
        let surf = cw.surface(&mut out, face.surface);
        let mine: Vec<usize> = sections
            .iter()
            .enumerate()
            .filter_map(|(i, s)| (s.wall_face == f).then_some(i))
            .collect();
        if mine.is_empty() {
            if let Some(center) = cw.boundary_center(face) {
                if inside(plate_side, center) {
                    return refuse("wall-face-inside-plate", Some(&format!("\"face\":{f}")));
                }
            }
            let copy = cw.face(&mut out, face, face.reversed, true)?;
            faces.push(copy);
            continue;
        }
        if face.loops.len() != 1 {
            return refuse("section-on-multi-loop-wall", Some(&format!("\"face\":{f}")));
        }
        // Chain the sections into one closed hole loop on the wall.
        let first = mine[0];
        let mut hole = vec![LoopEdge::with_pcurve(
            sec_edge[first],
            PCurve::Nurbs(sec_wall[first].clone()),
        )];
        let mut used = BTreeSet::new();
        used.insert(first);
        let start = sections[first].p0;
        let mut cur = sections[first].p1;
        while used.len() < mine.len() {
            let fwd = mine
                .iter()
                .copied()
                .find(|&i| !used.contains(&i) && near(sections[i].p0, cur, tol));
            let rev = mine
                .iter()
                .copied()
                .find(|&i| !used.contains(&i) && near(sections[i].p1, cur, tol));
            let Some(pick) = fwd.or(rev) else {
                return refuse("hole-chain-open", Some(&format!("\"face\":{f}")));
            };
            used.insert(pick);
            hole.push(LoopEdge::with_pcurve(
                sec_edge[pick],
                PCurve::Nurbs(sec_wall[pick].clone()),
            ));
            cur = if fwd.is_some() {
                sections[pick].p1
            } else {
                sections[pick].p0
            };
        }
        if !near(cur, start, tol) {
            return refuse("hole-chain-open", Some(&format!("\"face\":{f}")));
        }
        let outer_edges = cw.loop_edges(&mut out, face.loops[0], true);
        let outer = out.add_loop(surf, &outer_edges, true)?;
        let hole_id = out.add_loop(surf, &hole, false)?;
        faces.push(out.face(
            surf,
            vec![outer, hole_id],
            face.reversed,
            face.label.clone(),
            face.role.clone(),
        ));
    }

    for f in 0..plate.faces.len() {
        let face = &plate.faces[f];
        let surf = cp.surface(&mut out, face.surface);
        let plate_surf = plate.surfaces.get(face.surface);
        let (Some(Surface::Plane { frame }), true) = (plate_surf, face.loops.len() == 1) else {
            return refuse("plate-face-kind", Some(&format!("\"face\":{f}")));
        };
        let frame = *frame;
        let mine: Vec<usize> = sections
            .iter()
            .enumerate()
            .filter_map(|(i, s)| (s.plate_face == f).then_some(i))
            .collect();
        let lp = face.loops[0];
        let items: Vec<Item> = plate
            .loops
            .get(lp)
            .map(|l| l.coedges.as_slice())
            .unwrap_or(&[])
            .iter()
            .map(|&c| {
                let co = &plate.coedges[c];
                let e = &plate.edges[co.edge];
                let vi = if co.reversed { e.v1 } else { e.v0 };
                Item::Edge {
                    edge: co.edge,
                    from: plate.vertices[vi].p,
                }
            })
            .collect();
        if mine.is_empty() {
            let pts: Vec<P3> = items.iter().map(|i| i.from()).collect();
            if inside(wall_side, centroid(&pts)) {
                continue;
            }
            let loop_edges = cp.loop_edges(&mut out, lp, false);
            let id = out.add_loop(surf, &loop_edges, true)?;
            faces.push(out.face(
                surf,
                vec![id],
                face.reversed,
                face.label.clone(),
                face.role.clone(),
            ));
            continue;
        }
        let pieces = split_cycle(&items, &mine, sections, tol)?;
        for piece in pieces {
            let poly = boundary_samples(&piece, sections, &sec_curve);
            let c = centroid(&poly);
            if !in_polygon(&frame, &poly, c) {
                return refuse("piece-interior", Some(&format!("\"face\":{f}")));
            }
            if inside(wall_side, interior_probe(&piece, sections, &sec_curve, c)) {
                continue;
            }
            let edges: Vec<LoopEdge> = piece
                .iter()
                .map(|i| match *i {
                    Item::Edge { edge, .. } => LoopEdge::new(cp.edge(&mut out, edge)),
                    Item::Chord { section, .. } => LoopEdge::with_pcurve(
                        sec_edge[section],
                        PCurve::Nurbs(sec_plate[section].clone()),
                    ),
                })
                .collect();
            let lid = out.add_loop(surf, &edges, true)?;
            faces.push(out.face(
                surf,
                vec![lid],
                face.reversed,
                face.label.clone(),
                face.role.clone(),
            ));
        }
    }

    out.shell(faces);
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, BoxOptions};
    use crate::brep::measure::measure;
    use crate::brep::transform::{transform_shape, Placement};
    use crate::brep::validate::validate;
    use crate::nurbs::types::NurbsSurface;

    /// Build a closed solid `[0, 1 + B1(y/4)*B1(z/4)] x [0, 4] x [0, 4]` whose `+x` face
    /// is a curved degree-(2,2) NURBS bump patch and whose other 5 faces are planar rectangles.
    fn build_curved_nurbs_wall() -> (BrepShape, usize) {
        let mut asm = ShapeAssembler::create(8.0, ToleranceOptions::default()).unwrap();

        // 5 planar faces: x=0, y=0, y=4, z=0, z=4
        let f_mx = asm
            .planar_face(
                &[
                    [0.0, 0.0, 0.0],
                    [0.0, 0.0, 4.0],
                    [0.0, 4.0, 4.0],
                    [0.0, 4.0, 0.0],
                ],
                [-1.0, 0.0, 0.0],
                "wall.mx",
            )
            .unwrap();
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

        // Curved +x face: S(u, v) = (1 + B1(u)*B1(v), 4u, 4v), outward normal = Su x Sv along +x.
        let mut pts = Vec::with_capacity(9);
        for i in 0..3 {
            let y = 2.0 * (i as f64);
            for j in 0..3 {
                let z = 2.0 * (j as f64);
                let x = if i == 1 && j == 1 { 2.0 } else { 1.0 };
                pts.push([x, y, z]);
            }
        }
        let nurbs_surf = NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: pts,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let s_px = asm.surface(Surface::Nurbs(nurbs_surf));

        // Reuse the welded boundary edges of the planar faces with exact linear pcurves.
        let e_bot = asm.line([1.0, 0.0, 0.0], [1.0, 4.0, 0.0]).edge;
        let e_right = asm.line([1.0, 4.0, 0.0], [1.0, 4.0, 4.0]).edge;
        let e_top = asm.line([1.0, 4.0, 4.0], [1.0, 0.0, 4.0]).edge;
        let e_left = asm.line([1.0, 0.0, 4.0], [1.0, 0.0, 0.0]).edge;

        // Note: planar_face builds edges from point[i] -> point[i+1] when area > 0:
        // - f_mz: [0,0,0]->[0,4,0]->[1,4,0]->[1,0,0] (area > 0), so e_bot runs (1,4,0)->(1,0,0): u = 1 - t/4, v = 0
        // - f_py: [0,4,0]->[0,4,4]->[1,4,4]->[1,4,0] (area > 0), so e_right runs (1,4,4)->(1,4,0): u = 1, v = 1 - t/4
        // - f_pz: [0,0,4]->[1,0,4]->[1,4,4]->[0,4,4] (area > 0), so e_top runs (1,0,4)->(1,4,4): u = t/4, v = 1
        // - f_my: [0,0,0]->[1,0,0]->[1,0,4]->[0,0,4] (area > 0), so e_left runs (1,0,0)->(1,0,4): u = 0, v = t/4
        let wall_loop = [
            LoopEdge::with_pcurve(
                e_bot,
                PCurve::Line {
                    o: [1.0, 0.0],
                    d: [-0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                e_right,
                PCurve::Line {
                    o: [1.0, 1.0],
                    d: [0.0, -0.25],
                },
            ),
            LoopEdge::with_pcurve(
                e_top,
                PCurve::Line {
                    o: [0.0, 1.0],
                    d: [0.25, 0.0],
                },
            ),
            LoopEdge::with_pcurve(
                e_left,
                PCurve::Line {
                    o: [0.0, 0.0],
                    d: [0.0, 0.25],
                },
            ),
        ];
        let l_px = asm.add_loop(s_px, &wall_loop, true).unwrap();
        let f_px = asm.face(s_px, vec![l_px], false, "wall.px", "body");

        asm.shell(vec![f_mx, f_my, f_py, f_mz, f_pz, f_px]);
        let shape = asm.finish().unwrap();
        assert!(validate(&shape).ok);
        (shape, f_px)
    }

    fn project_curve_to_plane(c: &NurbsCurve, frame: &Frame) -> NurbsCurve {
        let points = c
            .points
            .iter()
            .map(|&p| {
                let d = sub3(p, frame.o);
                [dot3(d, frame.x), dot3(d, frame.y), 0.0]
            })
            .collect();
        NurbsCurve {
            degree: c.degree,
            points,
            weights: c.weights.clone(),
            knots: c.knots.clone(),
        }
    }

    #[test]
    fn sub_nurbs_trims_interior_subspan_and_refuses_out_of_domain() {
        let c = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 1.0], [1.375, 2.0, 1.0], [1.0, 4.0, 1.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let trimmed = sub_nurbs(&c, 0.25, 0.75).unwrap();
        assert_eq!(domain(&trimmed), (0.25, 0.75));
        for k in 0..=8 {
            let t = 0.25 + 0.5 * (k as f64) / 8.0;
            assert!(dist3(nurbs_point(&c, t), nurbs_point(&trimmed, t)) < 1e-12);
        }
        // Full domain is a no-op
        let full = sub_nurbs(&c, 0.0, 1.0).unwrap();
        assert_eq!(domain(&full), (0.0, 1.0));
        // Out-of-domain bounds fail cleanly
        assert!(sub_nurbs(&c, -0.1, 0.5).is_err());
        assert!(sub_nurbs(&c, 0.5, 1.2).is_err());
    }

    #[test]
    fn union_nurbs_plane_unions_curved_nurbs_wall_and_plate_with_exact_volume() {
        let (wall, wall_face) = build_curved_nurbs_wall();
        let wall_meas = measure(&wall).unwrap();
        assert!((wall_meas.volume - (16.0 + 16.0 / 9.0)).abs() < 1e-9);

        // Plate: x in [0.5, 2.0], y in [1.0, 3.0], z in [1.0, 3.0]
        let raw_plate = build_box(&BoxOptions {
            size: [1.5, 2.0, 2.0],
            label: Some("plate".into()),
            role: Some("body".into()),
            ..Default::default()
        })
        .unwrap();
        let plate = transform_shape(
            &raw_plate,
            &Placement {
                rot: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
                t: [1.25, 2.0, 2.0],
            },
        )
        .unwrap();

        let find_plate_face = |normal: P3| -> (usize, Frame) {
            let fi = plate
                .faces
                .iter()
                .position(|f| {
                    let Surface::Plane { frame } = plate.surfaces[f.surface] else {
                        return false;
                    };
                    let sign = if f.reversed { -1.0 } else { 1.0 };
                    dot3(
                        [frame.z[0] * sign, frame.z[1] * sign, frame.z[2] * sign],
                        normal,
                    ) > 0.999
                })
                .expect("plate face");
            let Surface::Plane { frame } = plate.surfaces[plate.faces[fi].surface] else {
                panic!("expected plane");
            };
            (fi, frame)
        };

        let (f_mz, fr_mz) = find_plate_face([0.0, 0.0, -1.0]); // z = 1.0
        let (f_pz, fr_pz) = find_plate_face([0.0, 0.0, 1.0]); // z = 3.0
        let (f_my, fr_my) = find_plate_face([0.0, -1.0, 0.0]); // y = 1.0
        let (f_py, fr_py) = find_plate_face([0.0, 1.0, 0.0]); // y = 3.0

        let make_sec = |plate_face: usize,
                        frame: &Frame,
                        curve: NurbsCurve,
                        on_wall: NurbsCurve|
         -> NurbsSection {
            let on_plate = project_curve_to_plane(&curve, frame);
            let p0 = nurbs_point(&curve, 0.25);
            let p1 = nurbs_point(&curve, 0.75);
            NurbsSection {
                wall_face,
                plate_face,
                curve,
                on_wall,
                on_plate,
                t0: 0.25,
                t1: 0.75,
                p0,
                p1,
            }
        };

        let c_mz = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 1.0], [1.375, 2.0, 1.0], [1.0, 4.0, 1.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let w_mz = NurbsCurve {
            degree: 1,
            points: vec![[0.0, 0.25, 0.0], [1.0, 0.25, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let c_pz = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 0.0, 3.0], [1.375, 2.0, 3.0], [1.0, 4.0, 3.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let w_pz = NurbsCurve {
            degree: 1,
            points: vec![[0.0, 0.75, 0.0], [1.0, 0.75, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let c_my = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 1.0, 0.0], [1.375, 1.0, 2.0], [1.0, 1.0, 4.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let w_my = NurbsCurve {
            degree: 1,
            points: vec![[0.25, 0.0, 0.0], [0.25, 1.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let c_py = NurbsCurve {
            degree: 2,
            points: vec![[1.0, 3.0, 0.0], [1.375, 3.0, 2.0], [1.0, 3.0, 4.0]],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let w_py = NurbsCurve {
            degree: 1,
            points: vec![[0.75, 0.0, 0.0], [0.75, 1.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };

        let sections = vec![
            make_sec(f_mz, &fr_mz, c_mz, w_mz),
            make_sec(f_py, &fr_py, c_py, w_py),
            make_sec(f_pz, &fr_pz, c_pz, w_pz),
            make_sec(f_my, &fr_my, c_my, w_my),
        ];

        let inside = |side: Side, p: P3| -> bool {
            if side == 0 {
                let u = p[1] / 4.0;
                let v = p[2] / 4.0;
                let x_max = 1.0 + (2.0 * u * (1.0 - u)) * (2.0 * v * (1.0 - v));
                p[0] > 0.0 && p[0] < x_max && p[1] > 0.0 && p[1] < 4.0 && p[2] > 0.0 && p[2] < 4.0
            } else {
                p[0] > 0.5 && p[0] < 2.0 && p[1] > 1.0 && p[1] < 3.0 && p[2] > 1.0 && p[2] < 3.0
            }
        };

        let union = union_nurbs_plane(NurbsPlaneUnionInput {
            solids: [&wall, &plate],
            wall_side: 0,
            sections: &sections,
            diag: 8.0,
            tol: 1e-6,
            inside,
        })
        .unwrap();

        let report = validate(&union);
        assert!(report.ok, "validation issues: {:?}", report.issues);
        let m = measure(&union).unwrap();
        // Exact volume = (16 + 16/9) + 6 - (2 + 121/144) = 20.9375
        assert!(
            (m.volume - 20.9375).abs() < 1e-6,
            "expected volume 20.9375, got {}",
            m.volume
        );

        // Refusal test: open hole chain (drop one of the 4 sections)
        let err = union_nurbs_plane(NurbsPlaneUnionInput {
            solids: [&wall, &plate],
            wall_side: 0,
            sections: &sections[..3],
            diag: 8.0,
            tol: 1e-6,
            inside,
        })
        .unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err
            .detail_json
            .contains("\"brep\":\"brep-ssi-unsupported\""));
        assert!(err.detail_json.contains("\"reason\":\"hole-chain-open\""));

        // Symmetry test: wall on side 1, plate on side 0 gives identical volume
        let swapped_inside = |side: Side, p: P3| inside(1 - side, p);
        let union_swapped = union_nurbs_plane(NurbsPlaneUnionInput {
            solids: [&plate, &wall],
            wall_side: 1,
            sections: &sections,
            diag: 8.0,
            tol: 1e-6,
            inside: swapped_inside,
        })
        .unwrap();
        assert!(validate(&union_swapped).ok);
        let m_swapped = measure(&union_swapped).unwrap();
        assert!((m_swapped.volume - 20.9375).abs() < 1e-6);

        // Refusal test: section endpoint off plate edge
        let mut off_sec = sections[0].clone();
        off_sec.p0 = [99.0, 99.0, 99.0];
        let err_off = union_nurbs_plane(NurbsPlaneUnionInput {
            solids: [&wall, &plate],
            wall_side: 0,
            sections: &[off_sec],
            diag: 8.0,
            tol: 1e-6,
            inside,
        })
        .unwrap_err();
        assert!(err_off
            .detail_json
            .contains("\"reason\":\"section-off-plate-edge\""));
    }
}
