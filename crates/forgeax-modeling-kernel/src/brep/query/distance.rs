//! Exact point-to-shape, shape-to-shape, and signed distance queries plus closed-shell
//! inside classification, matching `@forgeax/engine-modeling`'s `src/brep/query/inside.ts`
//! and `src/brep/query/distance.ts`.

use std::collections::BTreeSet;
use std::sync::Arc;

use crate::brep::adjacency::edge_faces;
use crate::brep::faces::face_loops;
use crate::brep::query::obb::obb_distance;
use crate::brep::query::pair_search::{search_pairs, PairResult, SearchOptions};
use crate::brep::query::pieces::{
    edge_roots, face_roots, point_piece, vertex_roots, Foot, Piece,
};
use crate::brep::query::trim_index::trim_index_of;
use crate::brep::surfaces::{surface_inverse, surface_normal};
use crate::brep::types::{brep_err, brep_fail, BrepDetailCode, BrepShape};
use crate::brep::vec::{add3, cross3, dot3, len3, scale3, P3};
use crate::ops::bevel_full::BevelError;

// ---- closed-shell inside classification (src/brep/query/inside.ts) --------------------------

/// True when every non-degenerate edge has 2 coedges and every degenerate edge has 1 coedge.
pub fn closed_shells(shape: &BrepShape) -> bool {
    let mut uses = vec![0u8; shape.edges.len()];
    for co in &shape.coedges {
        uses[co.edge] = uses[co.edge].saturating_add(1);
    }
    shape
        .edges
        .iter()
        .enumerate()
        .all(|(i, e)| if e.curve < 0 { uses[i] == 1 } else { uses[i] == 2 })
}

fn outward_normal(shape: &BrepShape, f: usize, u: f64, v: f64) -> P3 {
    let face = &shape.faces[f];
    let n = surface_normal(&shape.surfaces[face.surface], u, v);
    if face.reversed {
        scale3(n, -1.0)
    } else {
        n
    }
}

fn no_normal<T>(reason: &str, expected: &str) -> Result<T, BevelError> {
    brep_fail(
        BrepDetailCode::TolExceeded,
        expected,
        Some(&format!("\"reason\":\"{reason}\"")),
    )
}

/// Whether `p` lies inside the closed shape, given its nearest point `near` on the surface: the sign
/// of `(p - foot) . n` at the nearest feature, using the face normal or the edge pseudo-normal (the
/// sum of its two faces' normals). A vertex foot, a seam, or an open edge fails closed.
pub fn inside_at(shape: &BrepShape, p: P3, near: &Closest) -> Result<bool, BevelError> {
    let foot = near.foot;
    let fp = foot.point();
    let away: P3 = [p[0] - fp[0], p[1] - fp[1], p[2] - fp[2]];
    match foot {
        Foot::Face { id, u, v, .. } => Ok(dot3(away, outward_normal(shape, id, u, v)) < 0.0),
        Foot::Vertex { .. } => no_normal(
            "containment-vertex-foot",
            "a nearest feature with a well-defined normal",
        ),
        Foot::Edge { id, t, point } => {
            let wanted = "a nearest feature with a well-defined normal";
            let Some(e) = shape.edges.get(id) else {
                return no_normal("containment-vertex-foot", wanted);
            };
            if e.curve < 0 || t <= e.t0 || t >= e.t1 {
                return no_normal("containment-vertex-foot", wanted);
            }
            let Some(adjacent) = edge_faces(shape, id) else {
                return no_normal("containment-open-edge", "an edge shared by two faces");
            };
            let n0 = {
                let f = adjacent.faces[0];
                let q = surface_inverse(&shape.surfaces[shape.faces[f].surface], point);
                outward_normal(shape, f, q.u, q.v)
            };
            let n1 = {
                let f = adjacent.faces[1];
                let q = surface_inverse(&shape.surfaces[shape.faces[f].surface], point);
                outward_normal(shape, f, q.u, q.v)
            };
            Ok(dot3(away, add3(n0, n1)) < 0.0)
        }
    }
}

// ---- point & shape distance queries (src/brep/query/distance.ts) ----------------------------

/// The nearest point of a face, an edge, or a shape to a probe point.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Closest {
    pub distance: f64,
    /// The true distance lies in `[distance - error_bound, distance]`.
    pub error_bound: f64,
    pub point: P3,
    pub foot: Foot,
    /// Piece-pair expansions the search spent (a cost figure, not a result).
    pub work: usize,
}

fn range_error(what: &str, id: usize) -> BevelError {
    brep_err(
        BrepDetailCode::IndexRange,
        format!("a {what} index inside the shape"),
        Some(&format!("\"reason\":\"distance-index\",\"{what}\":{id}")),
    )
}

fn vertex_piece(shape: &BrepShape, id: usize) -> Piece {
    let p = shape.vertices[id].p;
    point_piece(
        p,
        Some(Foot::Vertex {
            id: id as i32,
            point: p,
        }),
    )
}

fn face_pieces(shape: &BrepShape, f: usize) -> Result<Vec<Piece>, BevelError> {
    let index = Arc::new(trim_index_of(shape, f)?);
    let mut pieces = face_roots(shape, f, index);
    let fl = face_loops(shape, f);
    let mut seen = BTreeSet::new();
    for ring in std::iter::once(&fl.outer).chain(fl.holes.iter()) {
        for &c in ring {
            let e = shape.coedges[c].edge;
            if !seen.insert(e) {
                continue;
            }
            pieces.extend(edge_roots(shape, e));
            let edge = &shape.edges[e];
            pieces.push(vertex_piece(shape, edge.v0));
            pieces.push(vertex_piece(shape, edge.v1));
        }
    }
    Ok(pieces)
}

#[inline]
fn to_closest(r: PairResult) -> Closest {
    Closest {
        distance: r.distance,
        error_bound: r.error_bound,
        point: r.point_b,
        foot: r.foot_b,
        work: r.expansions,
    }
}

pub(crate) fn closest_on_pieces(
    p: P3,
    pieces: &[Piece],
    options: SearchOptions,
) -> Result<Closest, BevelError> {
    let probe = [point_piece(p, None)];
    let r = search_pairs(&probe, pieces, options)?;
    Ok(to_closest(r))
}

/// Closest point of one face (its trimmed interior and its boundary edges) to `p`.
pub fn closest_on_face(
    shape: &BrepShape,
    face: usize,
    p: P3,
    options: SearchOptions,
) -> Result<Closest, BevelError> {
    if face >= shape.faces.len() {
        return Err(range_error("face", face));
    }
    let pieces = face_pieces(shape, face)?;
    closest_on_pieces(p, &pieces, options)
}

/// Closest point of one edge to `p`.
pub fn closest_on_edge(
    shape: &BrepShape,
    edge: usize,
    p: P3,
    options: SearchOptions,
) -> Result<Closest, BevelError> {
    if edge >= shape.edges.len() {
        return Err(range_error("edge", edge));
    }
    let pieces = edge_roots(shape, edge);
    closest_on_pieces(p, &pieces, options)
}

/// Build all root pieces (faces, edges, vertices) of `shape`.
pub fn shape_pieces(shape: &BrepShape) -> Result<Vec<Piece>, BevelError> {
    let mut out = Vec::new();
    for f in 0..shape.faces.len() {
        let index = Arc::new(trim_index_of(shape, f)?);
        out.extend(face_roots(shape, f, index));
    }
    for e in 0..shape.edges.len() {
        out.extend(edge_roots(shape, e));
    }
    out.extend(vertex_roots(shape));
    Ok(out)
}

/// Closest point of the whole shape (surface, not solid) to `p`.
pub fn closest_on_shape(
    shape: &BrepShape,
    p: P3,
    options: SearchOptions,
) -> Result<Closest, BevelError> {
    let pieces = shape_pieces(shape)?;
    closest_on_pieces(p, &pieces, options)
}

// ---- shape to shape -------------------------------------------------------------------------

/// Which shape lies inside the other when [`Contact::Containment`] holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainmentInner {
    A,
    B,
}

impl ContainmentInner {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::A => "a",
            Self::B => "b",
        }
    }
}

/// Contact relation between two shapes returned by [`shape_distance`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Contact {
    Separate,
    /// The two surfaces meet within the shapes' tolerance; `gap` is the measured closest distance.
    Contact {
        gap: f64,
    },
    /// The surfaces are apart but one closed shape lies inside the other; `clearance` is the gap between them.
    Containment {
        inner: ContainmentInner,
        clearance: f64,
    },
}

/// Minimum distance and contact witness pair between two shapes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ShapeDistance {
    /// `0.0` when the shapes touch or overlap (see `contact`), else the minimum surface distance.
    pub distance: f64,
    pub error_bound: f64,
    pub contact: Contact,
    pub point_a: P3,
    pub point_b: P3,
    pub foot_a: Foot,
    pub foot_b: Foot,
}

/// A rigorous lower bound of the distance between two shapes: the nearest pair of root bounding boxes.
pub fn shape_lower_bound(a: &BrepShape, b: &BrepShape) -> Result<f64, BevelError> {
    let pa = shape_pieces(a)?;
    let pb = shape_pieces(b)?;
    let mut lb = f64::INFINITY;
    for x in &pa {
        for y in &pb {
            let d = obb_distance(&x.bound, &y.bound);
            if d < lb {
                lb = d;
            }
        }
    }
    Ok(lb)
}

pub(crate) fn shape_distance_with_pieces(
    a: &BrepShape,
    pa: &[Piece],
    b: &BrepShape,
    pb: &[Piece],
    options: SearchOptions,
) -> Result<ShapeDistance, BevelError> {
    let touch = a.tol + b.tol;
    let opts = SearchOptions {
        stop_below: Some(options.stop_below.unwrap_or(touch)),
        ..options
    };
    let v = search_pairs(pa, pb, opts)?;
    if v.distance <= touch {
        return Ok(ShapeDistance {
            distance: 0.0,
            error_bound: v.error_bound,
            contact: Contact::Contact { gap: v.distance },
            point_a: v.point_a,
            point_b: v.point_b,
            foot_a: v.foot_a,
            foot_b: v.foot_b,
        });
    }
    if closed_shells(a) && closed_shells(b) {
        let a_in_b = signed_distance_with_pieces(b, pb, v.point_a, SearchOptions::default())?.value
            < 0.0;
        let b_in_a = signed_distance_with_pieces(a, pa, v.point_b, SearchOptions::default())?.value
            < 0.0;
        if a_in_b || b_in_a {
            return Ok(ShapeDistance {
                distance: 0.0,
                error_bound: v.error_bound,
                contact: Contact::Containment {
                    inner: if a_in_b {
                        ContainmentInner::A
                    } else {
                        ContainmentInner::B
                    },
                    clearance: v.distance,
                },
                point_a: v.point_a,
                point_b: v.point_b,
                foot_a: v.foot_a,
                foot_b: v.foot_b,
            });
        }
    }
    Ok(ShapeDistance {
        distance: v.distance,
        error_bound: v.error_bound,
        contact: Contact::Separate,
        point_a: v.point_a,
        point_b: v.point_b,
        foot_a: v.foot_a,
        foot_b: v.foot_b,
    })
}

/// Exact minimum distance between two shapes, detecting surface contact and solid containment.
pub fn shape_distance(
    a: &BrepShape,
    b: &BrepShape,
    options: SearchOptions,
) -> Result<ShapeDistance, BevelError> {
    let pa = shape_pieces(a)?;
    let pb = shape_pieces(b)?;
    shape_distance_with_pieces(a, &pa, b, &pb, options)
}

// ---- signed distance ------------------------------------------------------------------------

/// Distance to the closed shape's surface, negative inside; `0.0` within the shape's tolerance of the surface.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SignedDistance {
    pub value: f64,
    /// `|true value|` lies in `[|value| - error_bound, |value|]`.
    pub error_bound: f64,
    pub point: P3,
    pub foot: Foot,
}

const NUDGE_DIRECTIONS: [P3; 6] = [
    [1.0, 0.0, 0.0],
    [-1.0, 0.0, 0.0],
    [0.0, 1.0, 0.0],
    [0.0, -1.0, 0.0],
    [0.0, 0.0, 1.0],
    [0.0, 0.0, -1.0],
];

pub const NUDGE_FRACTIONS: [f64; 7] = [0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.85];

fn unit3_opt(v: P3) -> Option<P3> {
    let l = len3(v);
    if l > 0.0 {
        Some([v[0] / l, v[1] / l, v[2] / l])
    } else {
        None
    }
}

fn is_singular_foot(e: &BevelError) -> bool {
    e.detail_json
        .contains("\"reason\":\"containment-vertex-foot\"")
}

/// Axes, then the directions along and across the edges meeting at the vertex foot (diagonal ribs).
fn nudge_directions(shape: &BrepShape, foot: Foot) -> Vec<P3> {
    let mut out = NUDGE_DIRECTIONS.to_vec();
    let Some(vid) = foot.vertex_index() else {
        return out;
    };
    let at = shape.vertices[vid].p;
    let mut along: Vec<P3> = Vec::new();
    for e in &shape.edges {
        let other = if e.v0 == vid {
            Some(e.v1)
        } else if e.v1 == vid {
            Some(e.v0)
        } else {
            None
        };
        let Some(other) = other else {
            continue;
        };
        if other == vid {
            continue;
        }
        let w = shape.vertices[other].p;
        if let Some(d) = unit3_opt([w[0] - at[0], w[1] - at[1], w[2] - at[2]]) {
            along.push(d);
        }
    }
    for &d in &along {
        out.push(d);
        out.push([-d[0], -d[1], -d[2]]);
    }
    for i in 0..along.len() {
        for j in (i + 1)..along.len() {
            let c = cross3(along[i], along[j]);
            if let Some(u) = unit3_opt(c) {
                out.push(u);
                out.push([-u[0], -u[1], -u[2]]);
            }
        }
    }
    out
}

/// A vertex foot has no normal, but the surface is at least `distance - error_bound` from `p`, so every
/// point within that radius is on the same side. Nudge `p` inside that ball until its own nearest
/// feature is an edge or face, and read the side there.
fn inside_nearby(
    shape: &BrepShape,
    pieces: &[Piece],
    p: P3,
    n: &Closest,
    options: SearchOptions,
    failure: BevelError,
) -> Result<bool, BevelError> {
    let clear = n.distance - n.error_bound;
    let directions = nudge_directions(shape, n.foot);
    for &k in &NUDGE_FRACTIONS {
        for &d in &directions {
            let q: P3 = [
                p[0] + d[0] * k * clear,
                p[1] + d[1] * k * clear,
                p[2] + d[2] * k * clear,
            ];
            let Ok(m) = closest_on_pieces(q, pieces, options) else {
                continue;
            };
            if matches!(m.foot, Foot::Vertex { .. }) {
                continue;
            }
            if let Ok(inside) = inside_at(shape, q, &m) {
                return Ok(inside);
            }
        }
    }
    Err(failure)
}

pub(crate) fn signed_distance_with_pieces(
    shape: &BrepShape,
    pieces: &[Piece],
    p: P3,
    options: SearchOptions,
) -> Result<SignedDistance, BevelError> {
    if !closed_shells(shape) {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "a closed shape (every edge used by two faces)",
            Some("\"reason\":\"containment-open-shape\""),
        );
    }
    let n = closest_on_pieces(p, pieces, options)?;
    if n.distance <= shape.tol {
        return Ok(SignedDistance {
            value: 0.0,
            error_bound: n.error_bound,
            point: n.point,
            foot: n.foot,
        });
    }
    let inside = match inside_at(shape, p, &n) {
        Ok(v) => v,
        Err(err) if is_singular_foot(&err) => inside_nearby(shape, pieces, p, &n, options, err)?,
        Err(err) => return Err(err),
    };
    Ok(SignedDistance {
        value: if inside { -n.distance } else { n.distance },
        error_bound: n.error_bound,
        point: n.point,
        foot: n.foot,
    })
}

/// Signed distance from `p` to a closed shape (`< 0` inside, `0` on surface within `shape.tol`, `> 0` outside).
pub fn signed_distance(
    shape: &BrepShape,
    p: P3,
    options: SearchOptions,
) -> Result<SignedDistance, BevelError> {
    if !closed_shells(shape) {
        return brep_fail(
            BrepDetailCode::TolExceeded,
            "a closed shape (every edge used by two faces)",
            Some("\"reason\":\"containment-open-shape\""),
        );
    }
    let pieces = shape_pieces(shape)?;
    signed_distance_with_pieces(shape, &pieces, p, options)
}
