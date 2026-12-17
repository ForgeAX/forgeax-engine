//! Pure B-Rep edge, planar polygon, and planar face-chord splitting primitives, matching
//! `@forgeax/engine-modeling`'s `src/brep/edge-split.ts`, `src/brep/planar-split.ts`,
//! and `src/brep/face-chord.ts` verbatim.

use std::collections::BTreeMap;

use crate::brep::curves::curve_point;
use crate::brep::profile::{contains_point_2d, signed_area_2d};
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Coedge, Curve, Edge, Face, Loop, PCurve,
    Shell, Surface, Vertex,
};
use crate::brep::vec::{cross3, dist3, dot3, len3, sub3, unit3, P2, P3};
use crate::ops::bevel_full::BevelError;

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

// ---- edge-split.ts ----------------------------------------------------------------------------

/// Result of inserting a vertex in the interior of one edge via [`split_edge_at`].
#[derive(Debug, Clone, PartialEq)]
pub struct EdgeSplit {
    pub shape: BrepShape,
    /// Index of the inserted vertex in `shape.vertices`.
    pub vertex: usize,
}

/// Insert a vertex in the interior of one edge. Pure: the input [`BrepShape`] is never mutated and
/// every face that uses the edge is split in the same result, so both sides stay conforming.
///
/// Accepts `Line`, `Circle`, and `Ellipse` edges with `Line` or `Circle` pcurves; refuses NURBS
/// curves and NURBS pcurves (use [`crate::brep::edit::split_edge`] for NURBS).
pub fn split_edge_at(shape: &BrepShape, edge: usize, t: f64) -> Result<EdgeSplit, BevelError> {
    let Some(&e) = shape.edges.get(edge) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "an edge index inside the shape",
            Some(&format!("\"edge\":{edge}")),
        );
    };
    if e.curve < 0 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a non-degenerate edge to split",
            Some(&format!("\"edge\":{edge}")),
        );
    }
    let curve = &shape.curves[e.curve as usize];
    if matches!(curve, Curve::Nurbs(_)) {
        return brep_fail(
            BrepDetailCode::PCurveUnsupported,
            "a line, circle or ellipse edge",
            Some(&format!(
                "\"reason\":\"edge-split-curve-kind\",\"kind\":{}",
                json_quote(curve.kind_str())
            )),
        );
    }
    if !(e.t0 < t && t < e.t1) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a split parameter strictly inside the edge",
            Some(&format!("\"edge\":{edge},\"t\":{}", fmt_json_f64(t))),
        );
    }

    let p = curve_point(curve, t);
    let v0 = shape.vertices[e.v0];
    let v1 = shape.vertices[e.v1];
    if dist3(p, v0.p) <= shape.tol || dist3(p, v1.p) <= shape.tol {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a split point away from the edge ends",
            Some(&format!("\"edge\":{edge},\"t\":{}", fmt_json_f64(t))),
        );
    }

    for (ci, co) in shape.coedges.iter().enumerate() {
        if co.edge != edge {
            continue;
        }
        if matches!(co.pcurve, PCurve::Nurbs(_)) {
            return brep_fail(
                BrepDetailCode::PCurveUnsupported,
                "a line or circle pcurve on the split edge",
                Some(&format!(
                    "\"reason\":\"edge-split-pcurve-kind\",\"kind\":{},\"coedge\":{ci}",
                    json_quote(co.pcurve.kind_str())
                )),
            );
        }
    }

    let vertex = shape.vertices.len();
    let tail = shape.edges.len();
    let mut vertices = shape.vertices.clone();
    vertices.push(Vertex { p, tol: shape.tol });

    let mut edges = shape.edges.clone();
    edges[edge] = Edge {
        t1: t,
        v1: vertex,
        ..e
    };
    edges.push(Edge {
        curve: e.curve,
        t0: t,
        t1: e.t1,
        v0: vertex,
        v1: e.v1,
        tol: e.tol,
    });

    // Each old coedge becomes two in traversal order. A reversed coedge walks t1 -> t0, so its first
    // half is the tail edge reversed; a forward coedge's first half is the original edge.
    let mut coedges: Vec<Coedge> = Vec::with_capacity(shape.coedges.len() + 2);
    let mut replaced: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (ci, co) in shape.coedges.iter().enumerate() {
        if co.edge != edge {
            replaced.insert(ci, vec![coedges.length_idx()]);
            coedges.push(co.clone());
            continue;
        }
        let first = if co.reversed {
            Coedge {
                edge: tail,
                reversed: true,
                pcurve: co.pcurve.clone(),
            }
        } else {
            Coedge {
                edge,
                reversed: false,
                pcurve: co.pcurve.clone(),
            }
        };
        let second = if co.reversed {
            Coedge {
                edge,
                reversed: true,
                pcurve: co.pcurve.clone(),
            }
        } else {
            Coedge {
                edge: tail,
                reversed: false,
                pcurve: co.pcurve.clone(),
            }
        };
        let idx = coedges.len();
        replaced.insert(ci, vec![idx, idx + 1]);
        coedges.push(first);
        coedges.push(second);
    }

    let loops: Vec<Loop> = shape
        .loops
        .iter()
        .map(|lp| Loop {
            coedges: lp
                .coedges
                .iter()
                .flat_map(|ci| replaced.get(ci).into_iter().flatten().copied())
                .collect(),
            outer: lp.outer,
        })
        .collect();

    Ok(EdgeSplit {
        shape: BrepShape {
            tol: shape.tol,
            max_tol: shape.max_tol,
            vertices,
            curves: shape.curves.clone(),
            surfaces: shape.surfaces.clone(),
            edges,
            coedges,
            loops,
            faces: shape.faces.clone(),
            shells: shape.shells.clone(),
        },
        vertex,
    })
}

trait VecLenExt {
    fn length_idx(&self) -> usize;
}

impl<T> VecLenExt for Vec<T> {
    #[inline]
    fn length_idx(&self) -> usize {
        self.len()
    }
}

// ---- planar-split.ts --------------------------------------------------------------------------

/// Two simple sub-polygons produced by splitting a planar polygon along chord `i -> j`.
#[derive(Debug, Clone, PartialEq)]
pub struct PlanarSplit {
    /// Sub-polygon on the `i -> j` side: the boundary from `i` to `j`, then the chord back to `i`.
    pub first: Vec<P3>,
    /// Sub-polygon on the `j -> i` side: the boundary from `j` to `i`, then the chord back to `j`.
    pub second: Vec<P3>,
}

/// Split `poly` along the chord `i -> j`. Returns the two sub-polygons, or a structured failure when
/// the chord is not a valid section: indices out of range, adjacent or equal vertices, the chord
/// leaving the polygon, or a degenerate (zero-area) side.
pub fn split_planar_polygon(
    poly: &[P3],
    i: usize,
    j: usize,
    tol: f64,
) -> Result<PlanarSplit, BevelError> {
    let n = poly.len();
    if n < 3 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a polygon with at least three vertices",
            None,
        );
    }
    if i >= n || j >= n {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "chord vertices inside the polygon",
            Some(&format!("\"i\":{i},\"j\":{j},\"n\":{n}")),
        );
    }
    if i == j {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a chord between two distinct vertices",
            None,
        );
    }
    if (i + 1) % n == j || (j + 1) % n == i {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a chord joining non-adjacent vertices",
            Some(&format!("\"i\":{i},\"j\":{j}")),
        );
    }

    let pi = poly[i];
    let pj = poly[j];
    if dist3(pi, pj) <= tol {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "chord endpoints further apart than tol",
            Some(&format!("\"i\":{i},\"j\":{j}")),
        );
    }

    // Newell's normal: the plane of the whole loop, stable even when the first corner is collinear.
    let origin = poly[0];
    let mut normal: P3 = [0.0, 0.0, 0.0];
    for k in 0..n {
        let p = sub3(poly[k], origin);
        let q = sub3(poly[(k + 1) % n], origin);
        let c = cross3(p, q);
        normal = [normal[0] + c[0], normal[1] + c[1], normal[2] + c[2]];
    }
    let nl = len3(normal);
    if !(nl > 0.0) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a non-degenerate polygon",
            None,
        );
    }
    let nn: P3 = [normal[0] / nl, normal[1] / nl, normal[2] / nl];
    let ax = sub3(poly[1], origin);
    let axl = len3(ax);
    let ex: P3 = [ax[0] / axl, ax[1] / axl, ax[2] / axl];
    let ey = cross3(nn, ex);
    let to2 = |p: P3| -> P2 {
        let d = sub3(p, origin);
        [dot3(d, ex), dot3(d, ey)]
    };
    let flat: Vec<P2> = poly.iter().copied().map(to2).collect();

    // The chord's midpoint must lie strictly inside the polygon, or the chord leaves the face.
    let mid = to2([
        (pi[0] + pj[0]) / 2.0,
        (pi[1] + pj[1]) / 2.0,
        (pi[2] + pj[2]) / 2.0,
    ]);
    if !contains_point_2d(&flat, mid) {
        return brep_fail(
            BrepDetailCode::SsiUnsupported,
            "a chord that leaves the polygon",
            Some(&format!("\"i\":{i},\"j\":{j}")),
        );
    }

    let mut first: Vec<P3> = Vec::new();
    let mut first_2d: Vec<P2> = Vec::new();
    let mut k = i;
    loop {
        first.push(poly[k]);
        first_2d.push(flat[k]);
        if k == j {
            break;
        }
        k = (k + 1) % n;
    }

    let mut second: Vec<P3> = Vec::new();
    let mut second_2d: Vec<P2> = Vec::new();
    let mut k = j;
    loop {
        second.push(poly[k]);
        second_2d.push(flat[k]);
        if k == i {
            break;
        }
        k = (k + 1) % n;
    }

    let a1 = signed_area_2d(&first_2d);
    let a2 = signed_area_2d(&second_2d);
    if !(a1.abs() > tol * tol) || !(a2.abs() > tol * tol) {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "a chord that leaves two non-degenerate sides",
            None,
        );
    }
    Ok(PlanarSplit { first, second })
}

// ---- face-chord.ts ----------------------------------------------------------------------------

/// A point on a boundary edge, by the edge's own parameter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EdgeSite {
    pub edge: usize,
    pub t: f64,
}

/// An infinite 3D section line `o + s d` (unit `d`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SectionLine {
    pub o: P3,
    pub d: P3,
}

/// Two faces that replace a split planar face, in the returned [`BrepShape`].
#[derive(Debug, Clone, PartialEq)]
pub struct FaceChordSplit {
    pub shape: BrepShape,
    pub faces: [usize; 2],
}

fn refuse<T>(reason: &str, extra_ids_json: Option<&str>) -> Result<T, BevelError> {
    let mut fields = String::from("\"reason\":\"face-chord\"");
    if let Some(extra) = extra_ids_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_fail(BrepDetailCode::SsiUnsupported, reason, Some(&fields))
}

#[inline]
fn start_vertex_of(shape: &BrepShape, ci: usize) -> usize {
    let co = &shape.coedges[ci];
    let e = &shape.edges[co.edge];
    if co.reversed { e.v1 } else { e.v0 }
}

/// Where the infinite section line `o + s d` (unit `d`) crosses the straight boundary of planar face
/// `face_index`. Exactly two crossings at interior edge points are required; a crossing at an edge
/// end (a vertex) or any curved boundary edge is refused, as is a section collinear with an edge.
pub fn boundary_sites(
    shape: &BrepShape,
    face_index: usize,
    section: SectionLine,
) -> Result<[EdgeSite; 2], BevelError> {
    let Some(face) = shape.faces.get(face_index) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "a face index inside the shape",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    };
    if face.loops.len() != 1 {
        return refuse(
            "chord-face-with-holes",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    }
    let lp = &shape.loops[face.loops[0]];
    let mut sites: Vec<EdgeSite> = Vec::new();
    for &ci in &lp.coedges {
        let co = &shape.coedges[ci];
        let e = &shape.edges[co.edge];
        if e.curve < 0 {
            return refuse("chord-degenerate-boundary", Some(&format!("\"coedge\":{ci}")));
        }
        let edge_curve = &shape.curves[e.curve as usize];
        let Curve::Line { o: eo, d: ed } = edge_curve else {
            return refuse(
                "chord-boundary-kind",
                Some(&format!("\"kind\":{}", json_quote(edge_curve.kind_str()))),
            );
        };
        // Closest approach of the section line and the edge line; both lie in the face plane.
        let w = sub3(section.o, *eo);
        let b = dot3(section.d, *ed);
        let dd = dot3(section.d, w);
        let ee = dot3(*ed, w);
        let denom = 1.0 - b * b;
        if denom.abs() < 1e-12 {
            if len3(cross3(w, section.d)) <= shape.tol {
                return refuse("chord-collinear-edge", Some(&format!("\"coedge\":{ci}")));
            }
            continue;
        }
        let s = (b * ee - dd) / denom;
        let t = (ee - b * dd) / denom;
        let p_on_section: P3 = [
            section.o[0] + s * section.d[0],
            section.o[1] + s * section.d[1],
            section.o[2] + s * section.d[2],
        ];
        if dist3(p_on_section, curve_point(edge_curve, t)) > shape.tol {
            continue;
        }
        if t < e.t0 - shape.tol || t > e.t1 + shape.tol {
            continue;
        }
        if (t - e.t0).abs() <= shape.tol || (t - e.t1).abs() <= shape.tol {
            return refuse("chord-through-vertex", Some(&format!("\"coedge\":{ci}")));
        }
        sites.push(EdgeSite { edge: co.edge, t });
    }
    if sites.len() != 2 {
        return refuse(
            "chord-boundary-count",
            Some(&format!(
                "\"count\":{},\"faceIndex\":{face_index}",
                sites.len()
            )),
        );
    }
    let a = sites[0];
    let c = sites[1];
    if a.edge == c.edge {
        return refuse(
            "chord-both-ends-on-one-edge",
            Some(&format!("\"edge\":{}", a.edge)),
        );
    }
    Ok([a, c])
}

/// Split planar face `face_index` along the chord between two boundary sites. The shape is rebuilt
/// without the old face and its loop; the two pieces are appended, and every shell that held the
/// old face now holds both.
pub fn split_face_along_chord(
    shape: &BrepShape,
    face_index: usize,
    a: EdgeSite,
    c: EdgeSite,
) -> Result<FaceChordSplit, BevelError> {
    let Some(face) = shape.faces.get(face_index) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "a face index inside the shape",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    };
    let surface = &shape.surfaces[face.surface];
    if !matches!(surface, Surface::Plane { .. }) {
        return brep_fail(
            BrepDetailCode::PCurveUnsupported,
            "a planar face to split by chord",
            Some(&format!(
                "\"reason\":\"chord-surface-kind\",\"kind\":{}",
                json_quote(surface.kind_str())
            )),
        );
    }
    if face.loops.len() != 1 {
        return refuse(
            "chord-face-with-holes",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    }

    let first = split_edge_at(shape, a.edge, a.t)?;
    let second = split_edge_at(&first.shape, c.edge, c.t)?;
    split_face_at_vertices(&second.shape, face_index, first.vertex, second.vertex)
}

/// Split planar face `face_index` along a chord between two vertices already on its outer loop.
pub fn split_face_at_vertices(
    split: &BrepShape,
    face_index: usize,
    va: usize,
    vb: usize,
) -> Result<FaceChordSplit, BevelError> {
    let Some(face) = split.faces.get(face_index) else {
        return brep_fail(
            BrepDetailCode::IndexRange,
            "a face index inside the shape",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    };
    let surface = &split.surfaces[face.surface];
    let Surface::Plane { frame } = surface else {
        return brep_fail(
            BrepDetailCode::PCurveUnsupported,
            "a planar face to split by chord",
            Some(&format!(
                "\"reason\":\"chord-surface-kind\",\"kind\":{}",
                json_quote(surface.kind_str())
            )),
        );
    };
    if face.loops.len() != 1 {
        return refuse(
            "chord-face-with-holes",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    }

    let loop_index = face.loops[0];
    let lp = &split.loops[loop_index];
    let ia = lp.coedges.iter().position(|&ci| start_vertex_of(split, ci) == va);
    let ib = lp.coedges.iter().position(|&ci| start_vertex_of(split, ci) == vb);
    let (Some(ia), Some(ib)) = (ia, ib) else {
        return refuse(
            "chord-vertex-not-on-loop",
            Some(&format!("\"faceIndex\":{face_index}")),
        );
    };
    let poly: Vec<P3> = lp
        .coedges
        .iter()
        .map(|&ci| split.vertices[start_vertex_of(split, ci)].p)
        .collect();
    let _cut = split_planar_polygon(&poly, ia, ib, split.tol)?;

    let pa = split.vertices[va].p;
    let pb = split.vertices[vb].p;
    let length = dist3(pa, pb);
    if !(length > split.tol) {
        return refuse("chord-too-short", Some(&format!("\"faceIndex\":{face_index}")));
    }
    let dir = unit3(sub3(pb, pa));
    let uv = |p: P3| -> P2 {
        let d = sub3(p, frame.o);
        [dot3(d, frame.x), dot3(d, frame.y)]
    };
    let ua = uv(pa);
    let ub = uv(pb);
    let pcurve = PCurve::Line {
        o: ua,
        d: [(ub[0] - ua[0]) / length, (ub[1] - ua[1]) / length],
    };

    let mut curves = split.curves.clone();
    let chord_curve = curves.len() as i32;
    curves.push(Curve::Line { o: pa, d: dir });

    let mut edges = split.edges.clone();
    let chord = edges.len();
    edges.push(Edge {
        curve: chord_curve,
        t0: 0.0,
        t1: length,
        v0: va,
        v1: vb,
        tol: split.tol,
    });

    let mut coedges = split.coedges.clone();
    let fwd = coedges.len();
    coedges.push(Coedge {
        edge: chord,
        reversed: false,
        pcurve: pcurve.clone(),
    });
    let rev = coedges.len();
    coedges.push(Coedge {
        edge: chord,
        reversed: true,
        pcurve,
    });

    let n = lp.coedges.len();
    let span = |from: usize, to: usize| -> Vec<usize> {
        let mut out = Vec::new();
        let mut k = from;
        while k != to {
            out.push(lp.coedges[k]);
            k = (k + 1) % n;
        }
        out
    };
    let mut piece_a = span(ia, ib);
    piece_a.push(rev);
    let mut piece_b = span(ib, ia);
    piece_b.push(fwd);

    // Drop the old face and its loop, appending the two pieces.
    let mut loop_remap: BTreeMap<usize, usize> = BTreeMap::new();
    let mut loops: Vec<Loop> = Vec::with_capacity(split.loops.len() + 1);
    for (li, l) in split.loops.iter().enumerate() {
        if li == loop_index {
            continue;
        }
        loop_remap.insert(li, loops.len());
        loops.push(l.clone());
    }
    let loop_a = loops.len();
    loops.push(Loop {
        coedges: piece_a,
        outer: true,
    });
    loops.push(Loop {
        coedges: piece_b,
        outer: true,
    });

    let mut face_remap: BTreeMap<usize, usize> = BTreeMap::new();
    let mut faces: Vec<Face> = Vec::with_capacity(split.faces.len() + 1);
    for (fi, f) in split.faces.iter().enumerate() {
        if fi == face_index {
            continue;
        }
        face_remap.insert(fi, faces.len());
        faces.push(Face {
            surface: f.surface,
            loops: f.loops.iter().map(|l| loop_remap[l]).collect(),
            reversed: f.reversed,
            label: f.label.clone(),
            role: f.role.clone(),
        });
    }
    let face_a = faces.len();
    faces.push(Face {
        surface: face.surface,
        loops: vec![loop_a],
        reversed: face.reversed,
        label: face.label.clone(),
        role: face.role.clone(),
    });
    faces.push(Face {
        surface: face.surface,
        loops: vec![loop_a + 1],
        reversed: face.reversed,
        label: face.label.clone(),
        role: face.role.clone(),
    });

    let shells: Vec<Shell> = split
        .shells
        .iter()
        .map(|s| Shell {
            faces: s
                .faces
                .iter()
                .flat_map(|&fi| {
                    if fi == face_index {
                        vec![face_a, face_a + 1]
                    } else {
                        vec![face_remap[&fi]]
                    }
                })
                .collect(),
        })
        .collect();

    Ok(FaceChordSplit {
        shape: BrepShape {
            tol: split.tol,
            max_tol: split.max_tol,
            vertices: split.vertices.clone(),
            curves,
            surfaces: split.surfaces.clone(),
            edges,
            coedges,
            loops,
            faces,
            shells,
        },
        faces: [face_a, face_a + 1],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::measure::test_fixtures::{make_box, make_cylinder};
    use crate::brep::validate::validate;

    fn side_face_at_y1(s: &BrepShape) -> usize {
        s.faces
            .iter()
            .position(|f| {
                let lp = &s.loops[f.loops[0]];
                lp.coedges
                    .iter()
                    .all(|&ci| (s.vertices[start_vertex_of(s, ci)].p[1] - 1.0).abs() < 1e-9)
            })
            .expect("side face at y=1")
    }

    #[test]
    fn split_edge_at_splits_box_and_cylinder_edges_cleanly() {
        let b = make_box(2.0, 2.0, 2.0, [0.0; 3], "b", "body");
        let e = b.edges[0];
        let r = split_edge_at(&b, 0, 0.5 * (e.t0 + e.t1)).expect("split box edge");
        assert!(validate(&r.shape).ok);
        assert_eq!(r.shape.vertices.len(), b.vertices.len() + 1);
        assert_eq!(r.shape.edges.len(), b.edges.len() + 1);

        // Cylinder circle edge
        let c = make_cylinder(3.0, 2.0, 0.0);
        let ce_idx = c
            .edges
            .iter()
            .position(|ed| ed.curve >= 0 && matches!(c.curves[ed.curve as usize], Curve::Circle { .. }))
            .expect("circle edge");
        let ce = c.edges[ce_idx];
        let rc = split_edge_at(&c, ce_idx, 0.5 * (ce.t0 + ce.t1)).expect("split circle edge");
        assert!(validate(&rc.shape).ok);

        // Refuses endpoints and out-of-range edge
        assert!(split_edge_at(&b, 0, e.t0).is_err());
        assert!(split_edge_at(&b, 0, e.t1).is_err());
        assert!(split_edge_at(&b, b.edges.len(), 0.5).is_err());
    }

    #[test]
    fn split_planar_polygon_handles_convex_concave_and_rejects_invalid_chords() {
        let tol = 1e-7;
        let square: [P3; 4] = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [1.0, 1.0, 0.0],
            [0.0, 1.0, 0.0],
        ];
        let r = split_planar_polygon(&square, 0, 2, tol).expect("split square");
        assert_eq!(r.first.len(), 3);
        assert_eq!(r.second.len(), 3);

        // Concave L-shape
        let l_shape: [P3; 6] = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [2.0, 1.0, 0.0],
            [1.0, 1.0, 0.0],
            [1.0, 2.0, 0.0],
            [0.0, 2.0, 0.0],
        ];
        assert!(split_planar_polygon(&l_shape, 0, 4, tol).is_ok());
        // Chord (2,0) -> (0,2) leaves concave notch
        assert!(split_planar_polygon(&l_shape, 1, 5, tol).is_err());

        // Adjacent, equal, out-of-range, <3 vertices, zero-area sliver
        assert!(split_planar_polygon(&square, 0, 1, tol).is_err());
        assert!(split_planar_polygon(&square, 2, 2, tol).is_err());
        assert!(split_planar_polygon(&square, 0, 9, tol).is_err());
        assert!(split_planar_polygon(&square[..2], 0, 1, tol).is_err());

        let sliver: [P3; 4] = [
            [0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [1.0, 0.5, 0.0],
        ];
        assert!(split_planar_polygon(&sliver, 0, 2, tol).is_err());
    }

    #[test]
    fn boundary_sites_and_split_face_along_chord_cut_box_side_face() {
        let b = make_box(2.0, 2.0, 2.0, [0.0; 3], "b", "body");
        let fi = side_face_at_y1(&b);
        let horizontal = SectionLine {
            o: [0.0, 1.0, 0.0],
            d: [1.0, 0.0, 0.0],
        };
        let sites = boundary_sites(&b, fi, horizontal).expect("boundary sites");
        assert_ne!(sites[0].edge, sites[1].edge);

        // Corner & collinear sections refused
        let corner = SectionLine {
            o: [1.0, 1.0, 1.0],
            d: unit3([1.0, 0.0, -1.0]),
        };
        assert!(boundary_sites(&b, fi, corner).is_err());
        let collinear = SectionLine {
            o: [0.0, 1.0, 1.0],
            d: [1.0, 0.0, 0.0],
        };
        assert!(boundary_sites(&b, fi, collinear).is_err());

        let split = split_face_along_chord(&b, fi, sites[0], sites[1]).expect("split face chord");
        let rep = validate(&split.shape);
        assert!(rep.ok, "issues: {:?}", rep.issues);
        assert_eq!(split.shape.faces.len(), b.faces.len() + 1);
        let m = measure(&split.shape).expect("measure split");
        assert!((m.volume - 8.0).abs() < 1e-9);
        assert!((m.faces[split.faces[0]].area - 2.0).abs() < 1e-9);
        assert!((m.faces[split.faces[1]].area - 2.0).abs() < 1e-9);
    }
}
