//! Opposite-side sample count solver, ring-parity constraint solver, and thin-wall edge detection,
//! matching `@forgeax/engine-modeling`'s `src/brep/quad-counts.ts`.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::faces::{face_loops, grid_of, GridSide};
use crate::brep::types::{BrepShape, Curve, Surface};
use crate::brep::vec::{dot3, len3, scale3, sub3, P3};

/// Fewest rows across a thin wall.
pub const THIN_MIN_ROWS: usize = 2;

/// Disjoint-set union over `0..n` with path compression.
struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            let p = self.parent[x];
            self.parent[x] = self.parent[p];
            x = p;
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent[ra] = rb;
        }
    }
}

/// Opposite-side count solve: paired sides share the max forced count of their union class.
pub fn solve_side_counts(forced: &[usize], pairs: &[(usize, usize)]) -> Vec<usize> {
    let n = forced.len();
    let mut groups = UnionFind::new(n);
    for &(a, b) in pairs {
        if a < n && b < n {
            groups.union(a, b);
        }
    }
    let mut class_max = vec![0usize; n];
    for i in 0..n {
        let r = groups.find(i);
        if forced[i] > class_max[r] {
            class_max[r] = forced[i];
        }
    }
    (0..n).map(|i| class_max[groups.find(i)]).collect()
}

#[inline]
fn is_line_edge(shape: &BrepShape, e: usize) -> bool {
    shape
        .edges
        .get(e)
        .and_then(|edge| edge.curve_index())
        .and_then(|ci| shape.curves.get(ci))
        .is_some_and(|curve| matches!(curve, Curve::Line { .. }))
}

/// Edge pairs that must carry one sample count: opposite single-edge sides of each face.
///
/// A gridded face contributes its bottom/top and right/left sides; a planar four-line loop
/// contributes its opposite edges.
pub fn opposing_edge_pairs(shape: &BrepShape) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    let pair_sides = |pairs: &mut Vec<(usize, usize)>, a: &GridSide, b: &GridSide| {
        if a.degenerate || b.degenerate || a.coedges.len() != 1 || b.coedges.len() != 1 {
            return;
        }
        pairs.push((
            shape.coedges[a.coedges[0]].edge,
            shape.coedges[b.coedges[0]].edge,
        ));
    };

    for f in 0..shape.faces.len() {
        if let Ok(grid) = grid_of(shape, f) {
            pair_sides(&mut pairs, &grid.bottom, &grid.top);
            pair_sides(&mut pairs, &grid.right, &grid.left);
            continue;
        }
        let surface = shape.surfaces.get(shape.faces[f].surface);
        if !matches!(surface, Some(Surface::Plane { .. })) {
            continue;
        }
        let loops = face_loops(shape, f);
        if !loops.holes.is_empty() || loops.outer.len() != 4 {
            continue;
        }
        if !loops
            .outer
            .iter()
            .all(|&c| is_line_edge(shape, shape.coedges[c].edge))
        {
            continue;
        }
        pairs.push((
            shape.coedges[loops.outer[0]].edge,
            shape.coedges[loops.outer[2]].edge,
        ));
        pairs.push((
            shape.coedges[loops.outer[1]].edge,
            shape.coedges[loops.outer[3]].edge,
        ));
    }
    pairs
}

/// A trimmed face whose boundary sample total must be even: triangle pairing needs it (`T = B + 2I + 2h - 2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RingConstraint {
    pub id: String,
    pub face: usize,
    pub edges: Vec<usize>,
}

/// Satisfied parity constraint after [`solve_row_counts`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RingSatisfied {
    pub id: String,
    pub face: usize,
    pub total: usize,
}

/// Closed reason enum matching `CountSolveReason` in `src/brep/quad-counts.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CountSolveReason {
    RingCountParity,
    ConstraintUnsatisfiable,
}

impl CountSolveReason {
    /// Exact kebab-case string matching `CountSolveReason` in `src/brep/quad-counts.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RingCountParity => "ring-count-parity",
            Self::ConstraintUnsatisfiable => "constraint-unsatisfiable",
        }
    }
}

/// Failure details returned by [`solve_row_counts`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CountSolveFailure {
    pub reason: CountSolveReason,
    pub constraint: String,
}

/// Solved per-edge sample counts and verified ring totals.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowCounts {
    pub row_counts: BTreeMap<usize, usize>,
    pub satisfied: Vec<RingSatisfied>,
}

pub type CountSolveResult = Result<RowCounts, CountSolveFailure>;

/// Options for [`solve_row_counts`].
#[derive(Debug, Clone, Default)]
pub struct CountSolveOptions<'a> {
    pub max_raises: Option<usize>,
    pub even_edges: Option<&'a BTreeSet<usize>>,
}

#[inline]
fn edge_total(edges: &[usize], counts: &[usize]) -> usize {
    edges.iter().map(|&e| counts[e]).sum()
}

fn cheapest_raise(edges: &[usize], counts: &[usize], forced: &[usize]) -> Option<usize> {
    let unique: BTreeSet<usize> = edges.iter().copied().collect();
    let mut best: Option<usize> = None;
    let mut best_cost = f64::INFINITY;
    for e in unique {
        let c = counts[e].max(1) as f64;
        let cost = (forced[e].max(1) as f64) / (c * (c + 1.0));
        if cost < best_cost {
            best_cost = cost;
            best = Some(e);
        }
    }
    best
}

/// The one owner of boundary counts.
///
/// Opposite sides share one count (class maximum), then each odd ring total raises its cheapest
/// edge by one and the classes are re-solved.
pub fn solve_row_counts(
    forced: &[usize],
    pairs: &[(usize, usize)],
    rings: &[RingConstraint],
    options: &CountSolveOptions<'_>,
) -> CountSolveResult {
    let cap = options.max_raises.unwrap_or(2 * forced.len());
    let mut floor = forced.to_vec();
    if let Some(even) = options.even_edges {
        for &e in even {
            if e < floor.len() && floor[e] % 2 == 1 {
                floor[e] += 1;
            }
        }
    }
    let mut counts = solve_side_counts(&floor, pairs);
    for raises in 0.. {
        let odd = rings.iter().find(|r| edge_total(&r.edges, &counts) % 2 != 0);
        let Some(odd_ring) = odd else {
            break;
        };
        if raises >= cap {
            return Err(CountSolveFailure {
                reason: CountSolveReason::ConstraintUnsatisfiable,
                constraint: odd_ring.id.clone(),
            });
        }
        let Some(edge) = cheapest_raise(&odd_ring.edges, &counts, forced) else {
            return Err(CountSolveFailure {
                reason: CountSolveReason::ConstraintUnsatisfiable,
                constraint: odd_ring.id.clone(),
            });
        };
        floor[edge] = counts[edge] + 1;
        counts = solve_side_counts(&floor, pairs);
    }

    let row_counts: BTreeMap<usize, usize> = counts.iter().copied().enumerate().collect();
    let satisfied = rings
        .iter()
        .map(|r| RingSatisfied {
            id: r.id.clone(),
            face: r.face,
            total: edge_total(&r.edges, &counts),
        })
        .collect();
    Ok(RowCounts {
        row_counts,
        satisfied,
    })
}

struct PlaneFace {
    normal: P3,
    origin: P3,
    vertices: BTreeSet<usize>,
    lo: P3,
    hi: P3,
}

fn plane_overlaps(a: &PlaneFace, b: &PlaneFace) -> bool {
    (0..3).all(|i| a.normal[i].abs() > 0.5 || a.hi[i].min(b.hi[i]) > a.lo[i].max(b.lo[i]))
}

/// Edges that cross a thin planar wall (floored at [`THIN_MIN_ROWS`], kept even).
pub fn thin_wall_edges(shape: &BrepShape, size: f64) -> BTreeSet<usize> {
    let mut planes: Vec<PlaneFace> = Vec::new();
    'faces: for (f, face) in shape.faces.iter().enumerate() {
        let Surface::Plane { frame } = &shape.surfaces[face.surface] else {
            continue;
        };
        let loops = face_loops(shape, f);
        if loops.outer.is_empty() || !loops.holes.is_empty() {
            continue;
        }
        let mut vertices = BTreeSet::new();
        for &c in &loops.outer {
            let ei = shape.coedges[c].edge;
            if !is_line_edge(shape, ei) {
                continue 'faces;
            }
            let Some(e) = shape.edges.get(ei) else {
                continue 'faces;
            };
            vertices.insert(e.v0);
            vertices.insert(e.v1);
        }
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &v in &vertices {
            let p = shape.vertices[v].p;
            for i in 0..3 {
                if p[i] < lo[i] {
                    lo[i] = p[i];
                }
                if p[i] > hi[i] {
                    hi[i] = p[i];
                }
            }
        }
        let sign = if face.reversed { -1.0 } else { 1.0 };
        planes.push(PlaneFace {
            normal: scale3(frame.z, sign / len3(frame.z)),
            origin: frame.o,
            vertices,
            lo,
            hi,
        });
    }

    let mut out = BTreeSet::new();
    for i in 0..planes.len() {
        let a = &planes[i];
        for b in &planes[(i + 1)..] {
            if dot3(a.normal, b.normal) > -1.0 + 1e-9 {
                continue;
            }
            let gap = dot3(sub3(a.origin, b.origin), a.normal);
            if !(gap > 0.0) || gap >= (THIN_MIN_ROWS as f64) * size || !plane_overlaps(a, b) {
                continue;
            }
            for (ei, e) in shape.edges.iter().enumerate() {
                if !is_line_edge(shape, ei) {
                    continue;
                }
                let across = (a.vertices.contains(&e.v0) && b.vertices.contains(&e.v1))
                    || (a.vertices.contains(&e.v1) && b.vertices.contains(&e.v0));
                if !across {
                    continue;
                }
                let p0 = shape.vertices[e.v0].p;
                let p1 = shape.vertices[e.v1].p;
                if dot3(sub3(p1, p0), a.normal).abs() > gap * (1.0 - 1e-6) {
                    out.insert(ei);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::build::{build_box, BoxOptions};

    #[test]
    fn solve_side_counts_propagates_class_maximums() {
        let forced = [2, 5, 3, 1, 4];
        let pairs = [(0, 2), (2, 3), (1, 4)];
        let solved = solve_side_counts(&forced, &pairs);
        assert_eq!(solved, vec![3, 5, 3, 3, 5]);
    }

    #[test]
    fn solve_row_counts_fixes_odd_rings_and_respects_even_edges() {
        // Ring has 3 edges with forced counts [1, 2, 2] -> total 5 (odd).
        // Cheapest raise:
        // e=0: 1 / (1*2) = 0.5
        // e=1: 2 / (2*3) = 0.333... (cheapest)
        // e=2: 2 / (2*3) = 0.333... (tie goes to lower edge id e=1)
        let forced = [1, 2, 2];
        let rings = [RingConstraint {
            id: "face:0".to_string(),
            face: 0,
            edges: vec![0, 1, 2],
        }];
        let res = solve_row_counts(&forced, &[], &rings, &CountSolveOptions::default())
            .expect("solvable");
        assert_eq!(res.row_counts[&0], 1);
        assert_eq!(res.row_counts[&1], 3);
        assert_eq!(res.row_counts[&2], 2);
        assert_eq!(res.satisfied.len(), 1);
        assert_eq!(res.satisfied[0].total, 6);

        // With even_edges forcing edge 0 even: floor becomes [2, 2, 2], already even total = 6.
        let even: BTreeSet<usize> = [0].into_iter().collect();
        let res_even = solve_row_counts(
            &forced,
            &[],
            &rings,
            &CountSolveOptions {
                max_raises: None,
                even_edges: Some(&even),
            },
        )
        .expect("solvable with even_edges");
        assert_eq!(res_even.row_counts[&0], 2);
        assert_eq!(res_even.row_counts[&1], 2);
        assert_eq!(res_even.row_counts[&2], 2);
    }

    #[test]
    fn solve_row_counts_fails_closed_when_unsatisfiable() {
        // Single edge paired with itself is harmless, but a ring with two copies of one edge
        // is always even. Instead, an edge paired with another edge that BOTH appear in a
        // 3-edge ring where all 3 edges are in one equivalence class: if all 3 are equal and
        // forced odd, raising any one raises all 3 by 1 (3*k -> 3*(k+1), parity flips!).
        // To make it truly unsatisfiable: a 2-edge ring cannot be odd if equal, whereas a
        // 1-edge ring whose single edge is paired with another edge is always solvable;
        // unsatisfiable case: two rings R0=[0,1,2] and R1=[0,1] where (0,1) are paired AND
        // (0,2) is NOT paired? No, R1=[0,1] is always even when 0==1.
        // Truly unsatisfiable: max_raises = 0 with an odd ring!
        let forced = [1, 2, 2];
        let rings = [RingConstraint {
            id: "face:odd".to_string(),
            face: 0,
            edges: vec![0, 1, 2],
        }];
        let err = solve_row_counts(
            &forced,
            &[],
            &rings,
            &CountSolveOptions {
                max_raises: Some(0),
                even_edges: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.reason, CountSolveReason::ConstraintUnsatisfiable);
        assert_eq!(err.reason.as_str(), "constraint-unsatisfiable");
        assert_eq!(err.constraint, "face:odd");
    }

    #[test]
    fn opposing_edge_pairs_and_thin_wall_edges_on_thin_box() {
        // Box 10 x 10 x 0.5: thin along Z when size = 1.0 (gap 0.5 < THIN_MIN_ROWS * 1.0 = 2.0).
        let shape = build_box(&BoxOptions {
            size: [10.0, 10.0, 0.5],
            ..Default::default()
        })
        .expect("thin box");
        let pairs = opposing_edge_pairs(&shape);
        // 6 quad faces * 2 opposing edge pairs each = 12 pairs
        assert_eq!(pairs.len(), 12);

        let thin = thin_wall_edges(&shape, 1.0);
        // Exactly the 4 vertical Z-spanning edges cross the thin Z wall
        assert_eq!(thin.len(), 4);
        for &ei in &thin {
            let e = &shape.edges[ei];
            let p0 = shape.vertices[e.v0].p;
            let p1 = shape.vertices[e.v1].p;
            assert!(((p1[2] - p0[2]).abs() - 0.5).abs() < 1e-9);
        }

        // At fine size = 0.1, gap 0.5 >= 2 * 0.1 = 0.2 -> not thin
        assert!(thin_wall_edges(&shape, 0.1).is_empty());
    }
}
