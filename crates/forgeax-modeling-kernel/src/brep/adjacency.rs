//! Topological incidence and adjacency queries over an indexed [`BrepShape`],
//! matching `@forgeax/engine-modeling`'s `src/brep/adjacency.ts`.
//!
//! Uses `BTreeMap` and index-ordered `Vec` traversals for guaranteed determinism.

use std::collections::BTreeMap;

use crate::brep::types::BrepShape;

/// One use of an edge by a face loop. `sense` is the traversal sense of the edge
/// as seen from outside the solid (`coedge.reversed != face.reversed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EdgeUse {
    pub coedge: usize,
    pub face: usize,
    pub loop_idx: usize,
    pub sense: bool,
}

/// The two faces and coedges incident on a manifold edge, in face/loop/coedge traversal order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EdgeFaces {
    pub faces: [usize; 2],
    pub coedges: [usize; 2],
}

/// Per edge, the uses by faces in face/loop/coedge order; coedges outside every face loop are ignored.
pub fn edge_uses(shape: &BrepShape) -> Vec<Vec<EdgeUse>> {
    let mut uses: Vec<Vec<EdgeUse>> = vec![Vec::new(); shape.edges.len()];
    for (face, f) in shape.faces.iter().enumerate() {
        for &l in &f.loops {
            for &c in &shape.loops[l].coedges {
                let co = &shape.coedges[c];
                uses[co.edge].push(EdgeUse {
                    coedge: c,
                    face,
                    loop_idx: l,
                    sense: co.reversed != f.reversed,
                });
            }
        }
    }
    uses
}

/// The shell index of every face (`None` if a face is not referenced by any shell).
pub fn shell_of_faces(shape: &BrepShape) -> Vec<Option<usize>> {
    let mut out = vec![None; shape.faces.len()];
    for (i, s) in shape.shells.iter().enumerate() {
        for &f in &s.faces {
            out[f] = Some(i);
        }
    }
    out
}

/// Return the owned list for one incidence group in a deterministic `BTreeMap`,
/// preserving insertion order within each group.
pub fn group_members<K: Ord, V>(groups: &mut BTreeMap<K, Vec<V>>, key: K) -> &mut Vec<V> {
    groups.entry(key).or_default()
}

/// Record edge `id` at its endpoint vertices in traversal order.
/// A periodic/closed edge (`v0 == v1`) contributes once at its single endpoint.
pub fn group_edge_at_vertices(
    at: &mut BTreeMap<usize, Vec<usize>>,
    id: usize,
    v0: usize,
    v1: usize,
) {
    group_members(at, v0).push(id);
    if v0 != v1 {
        group_members(at, v1).push(id);
    }
}

/// The two faces and coedges using edge `e`, in traversal order, or `None` when the edge is not manifold.
pub fn edge_faces(shape: &BrepShape, e: usize) -> Option<EdgeFaces> {
    let mut first_face: Option<usize> = None;
    let mut first_coedge: usize = 0;
    let mut second_face: Option<usize> = None;
    let mut second_coedge: usize = 0;

    for (face, f) in shape.faces.iter().enumerate() {
        for &l in &f.loops {
            for &coedge in &shape.loops[l].coedges {
                if shape.coedges[coedge].edge != e {
                    continue;
                }
                if first_face.is_none() {
                    first_face = Some(face);
                    first_coedge = coedge;
                } else if second_face.is_none() {
                    second_face = Some(face);
                    second_coedge = coedge;
                } else {
                    return None;
                }
            }
        }
    }

    match (first_face, second_face) {
        (Some(f0), Some(f1)) => Some(EdgeFaces {
            faces: [f0, f1],
            coedges: [first_coedge, second_coedge],
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::types::{Coedge, Curve, Edge, Face, Frame, Loop, PCurve, Shell, Surface, Vertex};

    fn minimal_two_face_shape() -> BrepShape {
        let frame = Frame {
            o: [0.0, 0.0, 0.0],
            x: [1.0, 0.0, 0.0],
            y: [0.0, 1.0, 0.0],
            z: [0.0, 0.0, 1.0],
        };
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices: vec![
                Vertex { p: [0.0, 0.0, 0.0], tol: 1e-6 },
                Vertex { p: [1.0, 0.0, 0.0], tol: 1e-6 },
            ],
            curves: vec![Curve::Line {
                o: [0.0, 0.0, 0.0],
                d: [1.0, 0.0, 0.0],
            }],
            surfaces: vec![Surface::Plane { frame }],
            edges: vec![
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 1, tol: 1e-6 },
                Edge { curve: 0, t0: 0.0, t1: 1.0, v0: 0, v1: 0, tol: 1e-6 },
            ],
            coedges: vec![
                Coedge { edge: 0, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 0, reversed: true, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
                Coedge { edge: 1, reversed: false, pcurve: PCurve::Line { o: [0.0, 0.0], d: [1.0, 0.0] } },
            ],
            loops: vec![
                Loop { coedges: vec![0, 2], outer: true },
                Loop { coedges: vec![1], outer: true },
            ],
            faces: vec![
                Face { surface: 0, loops: vec![0], reversed: false, label: String::new(), role: String::new() },
                Face { surface: 0, loops: vec![1], reversed: true, label: String::new(), role: String::new() },
            ],
            shells: vec![Shell { faces: vec![0, 1] }],
        }
    }

    #[test]
    fn edge_uses_shell_of_faces_and_edge_faces_work() {
        let s = minimal_two_face_shape();
        let uses = edge_uses(&s);
        assert_eq!(uses.len(), 2);
        assert_eq!(
            uses[0],
            vec![
                EdgeUse { coedge: 0, face: 0, loop_idx: 0, sense: false },
                // co.reversed = true, face.reversed = true => sense = (true != true) = false
                EdgeUse { coedge: 1, face: 1, loop_idx: 1, sense: false },
            ]
        );
        assert_eq!(
            uses[1],
            vec![EdgeUse { coedge: 2, face: 0, loop_idx: 0, sense: false }]
        );

        assert_eq!(shell_of_faces(&s), vec![Some(0), Some(0)]);
        assert_eq!(
            edge_faces(&s, 0),
            Some(EdgeFaces {
                faces: [0, 1],
                coedges: [0, 1],
            })
        );
        assert_eq!(edge_faces(&s, 1), None);
    }

    #[test]
    fn group_edge_at_vertices_handles_periodic_and_open_edges() {
        let mut at = BTreeMap::new();
        group_edge_at_vertices(&mut at, 10, 0, 1);
        group_edge_at_vertices(&mut at, 11, 1, 1); // periodic edge contributes once
        group_edge_at_vertices(&mut at, 12, 0, 2);

        let keys: Vec<usize> = at.keys().copied().collect();
        assert_eq!(keys, vec![0, 1, 2]);
        assert_eq!(at[&0], vec![10, 12]);
        assert_eq!(at[&1], vec![10, 11]);
        assert_eq!(at[&2], vec![12]);
    }
}
