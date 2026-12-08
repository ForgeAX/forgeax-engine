//! Exact B-Rep feature constraint derivation for quad meshing and downstream inspection:
//! trim-loop tangent alignment and even-count constraints, sharp-edge alignment, and G1/G2 tangent chains.
//!
//! Matches `@forgeax/engine-modeling`'s `src/brep/feature-constraints.ts` verbatim,
//! using deterministic `BTreeMap` / `BTreeSet` ordering throughout.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::{edge_uses, group_edge_at_vertices, group_members};
use crate::brep::continuity::{measure_continuity, Continuity, ContinuityOptions};
use crate::brep::faces::{face_loops, grid_of};
use crate::brep::types::{json_quote, BrepShape};
use crate::ops::bevel_full::BevelError;

/// What a quad layout must honour along a B-Rep curve. The set is closed on purpose:
/// a consumer switches on `kind` only, never on `origin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ConstraintKind {
    /// The first row of quads runs along the curve, so cross edges meet it at 90 degrees.
    AlignTangent,
    /// The total sample count of the listed edges is even (a trimmed face pairs triangles into quads).
    EvenCount,
    /// Quad rows continue through the listed tangent-continuous edges into the neighbour face.
    ContinueAcross,
}

impl ConstraintKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AlignTangent => "align-tangent",
            Self::EvenCount => "even-count",
            Self::ContinueAcross => "continue-across",
        }
    }
}

/// Which B-Rep fact produced the constraint; informational, for inspection and tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ConstraintOrigin {
    TrimLoop,
    SharpEdge,
    G1Chain,
}

impl ConstraintOrigin {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TrimLoop => "trim-loop",
            Self::SharpEdge => "sharp-edge",
            Self::G1Chain => "g1-chain",
        }
    }
}

/// One derived quad/topology constraint anchored to exact B-Rep edge and face IDs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeatureConstraint {
    /// Stable across runs: `<kind>:<origin>:<key>` built from B-Rep ids.
    pub id: String,
    pub kind: ConstraintKind,
    pub origin: ConstraintOrigin,
    /// B-Rep edge ids; for a trim loop in loop order, degenerate (pole) edges left out.
    pub edges: Vec<usize>,
    /// Every face that uses one of `edges`, ascending.
    pub faces: Vec<usize>,
    /// Set for `TrimLoop`: the loop index in `shape.loops`.
    pub loop_idx: Option<usize>,
    /// Fail closed (`model-partial`) when unmet, instead of dropping the constraint.
    pub hard: bool,
}

/// Derived constraint set and trimmed face indices for a [`BrepShape`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeatureConstraintSet {
    pub constraints: Vec<FeatureConstraint>,
    /// Faces whose boundary is trimmed: holes, or an outer loop that is not an iso-rectangle.
    pub trimmed_faces: Vec<usize>,
}

/// Alias matching downstream terminology.
pub type DerivedConstraints = FeatureConstraintSet;

/// Constraint counts per [`ConstraintKind`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConstraintKindCounts {
    pub align_tangent: usize,
    pub even_count: usize,
    pub continue_across: usize,
}

/// Constraint counts per [`ConstraintOrigin`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ConstraintOriginCounts {
    pub trim_loop: usize,
    pub sharp_edge: usize,
    pub g1_chain: usize,
}

/// JSON-safe summary for callers: the derived constraint set plus counts per kind and origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConstraintInspection {
    pub constraints: Vec<FeatureConstraint>,
    pub by_kind: ConstraintKindCounts,
    pub by_origin: ConstraintOriginCounts,
    pub trimmed_faces: Vec<usize>,
}

fn fmt_usize_list(xs: &[usize]) -> String {
    let parts: Vec<String> = xs.iter().map(ToString::to_string).collect();
    format!("[{}]", parts.join(","))
}

impl FeatureConstraint {
    /// Serialize matching TypeScript `FeatureConstraint` JSON schema verbatim.
    pub fn to_json(&self) -> String {
        let loop_field = match self.loop_idx {
            Some(l) => format!(",\"loop\":{l}"),
            None => String::new(),
        };
        format!(
            "{{\"id\":{},\"kind\":{},\"origin\":{},\"edges\":{},\"faces\":{}{},\"hard\":{}}}",
            json_quote(&self.id),
            json_quote(self.kind.as_str()),
            json_quote(self.origin.as_str()),
            fmt_usize_list(&self.edges),
            fmt_usize_list(&self.faces),
            loop_field,
            self.hard
        )
    }
}

impl FeatureConstraintSet {
    pub fn to_json(&self) -> String {
        let constraints: Vec<String> = self
            .constraints
            .iter()
            .map(FeatureConstraint::to_json)
            .collect();
        format!(
            "{{\"constraints\":[{}],\"trimmedFaces\":{}}}",
            constraints.join(","),
            fmt_usize_list(&self.trimmed_faces)
        )
    }
}

impl ConstraintInspection {
    /// Serialize matching TypeScript `JSON.stringify(inspectConstraints(shape).value)` verbatim.
    pub fn to_json(&self) -> String {
        let constraints: Vec<String> = self
            .constraints
            .iter()
            .map(FeatureConstraint::to_json)
            .collect();
        format!(
            "{{\"constraints\":[{}],\"byKind\":{{\"align-tangent\":{},\"even-count\":{},\"continue-across\":{}}},\"byOrigin\":{{\"trim-loop\":{},\"sharp-edge\":{},\"g1-chain\":{}}},\"trimmedFaces\":{}}}",
            constraints.join(","),
            self.by_kind.align_tangent,
            self.by_kind.even_count,
            self.by_kind.continue_across,
            self.by_origin.trim_loop,
            self.by_origin.sharp_edge,
            self.by_origin.g1_chain,
            fmt_usize_list(&self.trimmed_faces)
        )
    }
}

/// Deterministic sparse union-find mirroring `SparseGroups` in `src/mesh-topology.ts`.
struct SparseGroups {
    parents: BTreeMap<usize, usize>,
}

impl SparseGroups {
    fn new() -> Self {
        Self {
            parents: BTreeMap::new(),
        }
    }

    fn find(&mut self, mut key: usize) -> usize {
        let mut root = key;
        while let Some(&next) = self.parents.get(&root) {
            if next == root {
                break;
            }
            root = next;
        }
        while key != root {
            let Some(&next) = self.parents.get(&key) else {
                break;
            };
            if next == root {
                break;
            }
            self.parents.insert(key, root);
            key = next;
        }
        root
    }

    fn include(&mut self, id: usize) -> usize {
        if self.parents.contains_key(&id) {
            self.find(id)
        } else {
            self.parents.insert(id, id);
            id
        }
    }

    fn union(&mut self, a: usize, b: usize) {
        let left = self.include(a);
        let right = self.include(b);
        if left == right {
            return;
        }
        self.parents.insert(left.max(right), left.min(right));
    }
}

fn sorted_unique(values: impl IntoIterator<Item = usize>) -> Vec<usize> {
    let set: BTreeSet<usize> = values.into_iter().collect();
    set.into_iter().collect()
}

/// Tangent edges joined through vertices where exactly two of them meet;
/// a junction of three or more ends a chain.
fn chains(shape: &BrepShape, edges: &[usize]) -> Vec<Vec<usize>> {
    let mut components = SparseGroups::new();
    let mut at: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for &e in edges {
        let Some(edge) = shape.edges.get(e) else {
            continue;
        };
        group_edge_at_vertices(&mut at, e, edge.v0, edge.v1);
    }
    for list in at.values() {
        if list.len() == 2 {
            components.union(list[0], list[1]);
        }
    }
    let mut sorted_edges: Vec<usize> = edges.to_vec();
    sorted_edges.sort_unstable();
    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for e in sorted_edges {
        let root = components.find(e);
        group_members(&mut groups, root).push(e);
    }
    groups.into_values().collect()
}

/// Filter `set.constraints` to those referencing `face`.
pub fn constraints_of_face(set: &FeatureConstraintSet, face: usize) -> Vec<FeatureConstraint> {
    set.constraints
        .iter()
        .filter(|c| c.faces.contains(&face))
        .cloned()
        .collect()
}

/// Derives the constraints from topology and surface kinds only (exact continuity grades from
/// [`measure_continuity`], never a tessellation).
pub fn derive_feature_constraints(shape: &BrepShape) -> Result<FeatureConstraintSet, BevelError> {
    derive_feature_constraints_with_options(shape, ContinuityOptions::default())
}

/// Derives feature constraints using explicit [`ContinuityOptions`].
pub fn derive_feature_constraints_with_options(
    shape: &BrepShape,
    options: ContinuityOptions,
) -> Result<FeatureConstraintSet, BevelError> {
    let continuity = measure_continuity(shape, options)?;
    let uses = edge_uses(shape);
    let faces_of = |edges: &[usize]| -> Vec<usize> {
        sorted_unique(
            edges
                .iter()
                .flat_map(|&e| uses.get(e).into_iter().flatten().map(|u| u.face)),
        )
    };

    let mut constraints: Vec<FeatureConstraint> = Vec::new();
    let mut trimmed_faces: Vec<usize> = Vec::new();

    for (f, face) in shape.faces.iter().enumerate() {
        let loops = face_loops(shape, f);
        if loops.holes.is_empty() && grid_of(shape, f).is_ok() {
            continue;
        }
        trimmed_faces.push(f);
        for &l in &face.loops {
            let edges: Vec<usize> = shape
                .loops
                .get(l)
                .map(|lp| {
                    lp.coedges
                        .iter()
                        .map(|&c| shape.coedges[c].edge)
                        .filter(|&e| shape.edges.get(e).is_some_and(|edge| edge.curve >= 0))
                        .collect()
                })
                .unwrap_or_default();
            if edges.is_empty() {
                continue;
            }
            let faces = faces_of(&edges);
            constraints.push(FeatureConstraint {
                id: format!("align-tangent:trim-loop:f{f}:l{l}"),
                kind: ConstraintKind::AlignTangent,
                origin: ConstraintOrigin::TrimLoop,
                edges: edges.clone(),
                faces: faces.clone(),
                loop_idx: Some(l),
                hard: false,
            });
            constraints.push(FeatureConstraint {
                id: format!("even-count:trim-loop:f{f}:l{l}"),
                kind: ConstraintKind::EvenCount,
                origin: ConstraintOrigin::TrimLoop,
                edges,
                faces,
                loop_idx: Some(l),
                hard: true,
            });
        }
    }

    // A trim loop already aligns its edges on both faces; a sharp-edge constraint would only restate it.
    let looped: BTreeSet<usize> = constraints
        .iter()
        .flat_map(|c| c.edges.iter().copied())
        .collect();
    let mut tangent: Vec<usize> = Vec::new();
    for c in &continuity.edges {
        if c.seam {
            continue;
        }
        match c.grade {
            Continuity::G0 => {
                if looped.contains(&c.edge) {
                    continue;
                }
                constraints.push(FeatureConstraint {
                    id: format!("align-tangent:sharp-edge:e{}", c.edge),
                    kind: ConstraintKind::AlignTangent,
                    origin: ConstraintOrigin::SharpEdge,
                    edges: vec![c.edge],
                    faces: sorted_unique(c.faces),
                    loop_idx: None,
                    hard: false,
                });
            }
            Continuity::G1 | Continuity::G2 => {
                tangent.push(c.edge);
            }
            Continuity::Open => {}
        }
    }
    for edges in chains(shape, &tangent) {
        let faces = faces_of(&edges);
        constraints.push(FeatureConstraint {
            id: format!("continue-across:g1-chain:e{}", edges[0]),
            kind: ConstraintKind::ContinueAcross,
            origin: ConstraintOrigin::G1Chain,
            edges,
            faces,
            loop_idx: None,
            hard: false,
        });
    }
    constraints.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(FeatureConstraintSet {
        constraints,
        trimmed_faces,
    })
}

/// A JSON-safe summary for callers: the derived constraint set plus counts per kind and origin.
pub fn inspect_constraints(shape: &BrepShape) -> Result<ConstraintInspection, BevelError> {
    let set = derive_feature_constraints(shape)?;
    let mut by_kind = ConstraintKindCounts::default();
    let mut by_origin = ConstraintOriginCounts::default();
    for c in &set.constraints {
        match c.kind {
            ConstraintKind::AlignTangent => by_kind.align_tangent += 1,
            ConstraintKind::EvenCount => by_kind.even_count += 1,
            ConstraintKind::ContinueAcross => by_kind.continue_across += 1,
        }
        match c.origin {
            ConstraintOrigin::TrimLoop => by_origin.trim_loop += 1,
            ConstraintOrigin::SharpEdge => by_origin.sharp_edge += 1,
            ConstraintOrigin::G1Chain => by_origin.g1_chain += 1,
        }
    }
    Ok(ConstraintInspection {
        constraints: set.constraints,
        by_kind,
        by_origin,
        trimmed_faces: set.trimmed_faces,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::test_fixtures::*;

    #[test]
    fn plain_box_has_twelve_sharp_edges_and_no_trimmed_face() {
        let b = make_box(1.0, 2.0, 3.0, [0.0; 3], "b", "body");
        let set = derive_feature_constraints(&b).expect("constraints");
        assert!(set.trimmed_faces.is_empty());
        assert_eq!(set.constraints.len(), 12);
        for c in &set.constraints {
            assert_eq!(c.origin, ConstraintOrigin::SharpEdge);
            assert_eq!(c.kind, ConstraintKind::AlignTangent);
            assert_eq!(c.faces.len(), 2);
            assert!(!c.hard);
            assert!(c.loop_idx.is_none());
        }
    }

    #[test]
    fn box_with_bore_trims_caps_dedupes_sharp_edges_and_shares_ring_ids() {
        let bored = make_box_with_bore(0.35);
        let set = derive_feature_constraints(&bored).expect("constraints");
        assert_eq!(set.trimmed_faces, vec![4, 5]);

        for &f in &set.trimmed_faces {
            let marker = format!(":trim-loop:f{f}:");
            let own: Vec<FeatureConstraint> = constraints_of_face(&set, f)
                .into_iter()
                .filter(|c| c.id.contains(&marker))
                .collect();
            assert_eq!(
                own.iter()
                    .filter(|c| c.kind == ConstraintKind::AlignTangent)
                    .count(),
                2
            );
            assert_eq!(
                own.iter()
                    .filter(|c| c.kind == ConstraintKind::EvenCount && c.hard)
                    .count(),
                2
            );
        }

        // Trim-loop edges are not restated as sharp-edge constraints: only the 4 vertical box edges remain.
        let looped: BTreeSet<usize> = set
            .constraints
            .iter()
            .filter(|c| c.origin == ConstraintOrigin::TrimLoop)
            .flat_map(|c| c.edges.iter().copied())
            .collect();
        let sharp: Vec<&FeatureConstraint> = set
            .constraints
            .iter()
            .filter(|c| c.origin == ConstraintOrigin::SharpEdge)
            .collect();
        assert_eq!(sharp.len(), 4);
        assert!(sharp.iter().all(|c| !looped.contains(&c.edges[0])));

        // Every trim-loop even-count constraint shares its edges with at least 2 faces, sorted ascending.
        for c in set
            .constraints
            .iter()
            .filter(|c| c.origin == ConstraintOrigin::TrimLoop && c.kind == ConstraintKind::EvenCount)
        {
            assert!(c.faces.len() >= 2);
            let mut sorted = c.faces.clone();
            sorted.sort_unstable();
            assert_eq!(c.faces, sorted);
        }
    }

    #[test]
    fn tangent_join_produces_g1_chain_and_deterministic_inspection_json() {
        let join = make_tangent_plane_cylinder_join(0.5);
        let set = derive_feature_constraints(&join).expect("constraints");
        assert!(set
            .constraints
            .iter()
            .all(|c| c.origin != ConstraintOrigin::SharpEdge));
        let g1_chains: Vec<&FeatureConstraint> = set
            .constraints
            .iter()
            .filter(|c| c.kind == ConstraintKind::ContinueAcross)
            .collect();
        assert_eq!(g1_chains.len(), 1);
        assert_eq!(g1_chains[0].origin, ConstraintOrigin::G1Chain);
        assert_eq!(g1_chains[0].edges, vec![0]);
        assert_eq!(g1_chains[0].faces, vec![0, 1]);
        assert!(!g1_chains[0].hard);

        let bored = make_box_with_bore(0.35);
        let insp_a = inspect_constraints(&bored).expect("inspect a");
        let insp_b = inspect_constraints(&bored).expect("inspect b");
        assert_eq!(insp_a.to_json(), insp_b.to_json());
        assert_eq!(insp_a.by_kind.even_count, 4);
        assert_eq!(insp_a.by_origin.trim_loop, 8);
        assert_eq!(insp_a.by_origin.sharp_edge, 4);
        assert!(insp_a.to_json().contains("\"even-count\":4"));
        assert!(insp_a.to_json().contains("\"trim-loop\":8"));
    }

    #[test]
    fn chains_merges_degree_two_vertices_and_splits_at_degree_three_junctions() {
        // Synthetic shape with 4 edges sharing a T-junction at vertex 1:
        // e0: 0-1, e1: 1-2, e2: 1-3 (degree 3 at v1 -> does NOT merge), e3: 2-4 (degree 2 at v2 -> merges e1 & e3!)
        let mut s = make_box(1.0, 1.0, 1.0, [0.0; 3], "b", "body");
        // Overwrite first 4 edges' endpoints for chain unit test
        s.edges[0].v0 = 0;
        s.edges[0].v1 = 1;
        s.edges[1].v0 = 1;
        s.edges[1].v1 = 2;
        s.edges[2].v0 = 1;
        s.edges[2].v1 = 3;
        s.edges[3].v0 = 2;
        s.edges[3].v1 = 4;

        let groups = chains(&s, &[3, 1, 2, 0]);
        assert_eq!(groups, vec![vec![0], vec![1, 3], vec![2]]);
    }
}
