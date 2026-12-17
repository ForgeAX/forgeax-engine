//! Mutable draft representation, loop chaining, periodic alignment, compaction, provenance
//! tracking, and post-edit validation for exact B-Rep direct edits, matching
//! `@forgeax/engine-modeling`'s `src/brep/rebuild.ts` verbatim.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::curves::shift_pcurve;
use crate::brep::faces::{coedge_ends, coedge_green, CoedgeEnds, UV_TOL};
use crate::brep::surfaces::surface_domain;
use crate::brep::types::{
    brep_err, brep_fail, json_quote, BrepDetailCode, BrepShape, Coedge, Curve, Edge, Face, Loop,
    Shell, Surface, Vertex, DEGENERATE_CURVE,
};
use crate::brep::vec::P2;
use crate::ops::bevel_full::BevelError;

const SEARCH_BUDGET: i32 = 20_000;

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn fmt_usize_list(ids: &[usize]) -> String {
    let mut out = String::from("[");
    for (i, &id) in ids.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&id.to_string());
    }
    out.push(']');
    out
}

fn fmt_usize_matrix(rows: &[Vec<usize>]) -> String {
    let mut out = String::from("[");
    for (i, row) in rows.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&fmt_usize_list(row));
    }
    out.push(']');
    out
}

/// For every entity of an edited [`BrepShape`], the ids in the input shape it derives from
/// (empty means created by the edit).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provenance {
    pub faces: Vec<Vec<usize>>,
    pub edges: Vec<Vec<usize>>,
    pub vertices: Vec<Vec<usize>>,
}

impl Provenance {
    /// Identity provenance mapping every face, edge, and vertex of `shape` to `[i]`.
    pub fn identity(shape: &BrepShape) -> Self {
        Self {
            faces: (0..shape.faces.len()).map(|i| vec![i]).collect(),
            edges: (0..shape.edges.len()).map(|i| vec![i]).collect(),
            vertices: (0..shape.vertices.len()).map(|i| vec![i]).collect(),
        }
    }

    /// Serialize matching TypeScript `JSON.stringify(provenance)` verbatim.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"faces\":{},\"edges\":{},\"vertices\":{}}}",
            fmt_usize_matrix(&self.faces),
            fmt_usize_matrix(&self.edges),
            fmt_usize_matrix(&self.vertices)
        )
    }
}

/// Output of a B-Rep direct edit carrying the rebuilt shape and entity provenance.
#[derive(Debug, Clone, PartialEq)]
pub struct EditResult<T = BrepShape> {
    pub shape: T,
    pub provenance: Provenance,
}

/// Mutable face record inside a [`Draft`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftFace {
    pub surface: usize,
    pub loops: Vec<usize>,
    pub reversed: bool,
    pub label: String,
    pub role: String,
}

/// A mutable copy of a [`BrepShape`]. Edits rewrite it freely; [`finish_draft`] compacts and validates.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    pub tol: f64,
    pub max_tol: f64,
    pub vertices: Vec<Vertex>,
    pub curves: Vec<Curve>,
    pub surfaces: Vec<Surface>,
    pub edges: Vec<Edge>,
    pub coedges: Vec<Coedge>,
    pub loops: Vec<Loop>,
    pub faces: Vec<DraftFace>,
    pub shells: Vec<Vec<usize>>,
    pub vertex_from: Vec<Vec<usize>>,
    pub edge_from: Vec<Vec<usize>>,
    pub face_from: Vec<Vec<usize>>,
}

/// Create a mutable [`Draft`] copy of `shape` with identity provenance.
pub fn draft_of(shape: &BrepShape) -> Draft {
    Draft {
        tol: shape.tol,
        max_tol: shape.max_tol,
        vertices: shape.vertices.clone(),
        curves: shape.curves.clone(),
        surfaces: shape.surfaces.clone(),
        edges: shape.edges.clone(),
        coedges: shape.coedges.clone(),
        loops: shape.loops.clone(),
        faces: shape
            .faces
            .iter()
            .map(|f| DraftFace {
                surface: f.surface,
                loops: f.loops.clone(),
                reversed: f.reversed,
                label: f.label.clone(),
                role: f.role.clone(),
            })
            .collect(),
        shells: shape.shells.iter().map(|s| s.faces.clone()).collect(),
        vertex_from: (0..shape.vertices.len()).map(|i| vec![i]).collect(),
        edge_from: (0..shape.edges.len()).map(|i| vec![i]).collect(),
        face_from: (0..shape.faces.len()).map(|i| vec![i]).collect(),
    }
}

/// One use of an edge by a live face inside a [`Draft`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DraftUse {
    pub coedge: usize,
    pub face: usize,
    pub loop_idx: usize,
}

/// Per edge, the uses by faces that are still in a shell, in deterministic ascending face order.
pub fn draft_uses(d: &Draft) -> BTreeMap<usize, Vec<DraftUse>> {
    let mut out: BTreeMap<usize, Vec<DraftUse>> = BTreeMap::new();
    for face in live_faces(d) {
        for &loop_idx in &d.faces[face].loops {
            for &coedge in &d.loops[loop_idx].coedges {
                let e = d.coedges[coedge].edge;
                out.entry(e).or_default().push(DraftUse {
                    coedge,
                    face,
                    loop_idx,
                });
            }
        }
    }
    out
}

/// Construct a `brep-face-unsupported` (`model-partial`) error with `op`, `reason`, and optional extra JSON fields.
pub fn partial(op: &str, reason: &str, extra_ids_json: Option<&str>) -> BevelError {
    let mut fields = format!(
        "\"op\":{},\"reason\":{}",
        json_quote(op),
        json_quote(reason)
    );
    if let Some(extra) = extra_ids_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_err(
        BrepDetailCode::FaceUnsupported,
        "an edit this module supports",
        Some(&fields),
    )
}

/// Construct a `brep-bad-argument` (`model-invalid-argument`) error with `op`, `reason`, and optional extra JSON fields.
pub fn bad_edit(op: &str, reason: &str, extra_ids_json: Option<&str>) -> BevelError {
    let mut fields = format!(
        "\"op\":{},\"reason\":{}",
        json_quote(op),
        json_quote(reason)
    );
    if let Some(extra) = extra_ids_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_err(
        BrepDetailCode::BadArgument,
        "a valid edit request",
        Some(&fields),
    )
}

/// The face indices still in a shell, sorted ascending.
pub fn live_faces(d: &Draft) -> Vec<usize> {
    let mut out = Vec::new();
    for s in &d.shells {
        out.extend_from_slice(s);
    }
    out.sort_unstable();
    out
}

/// Start vertex of coedge `c` in traversal order.
#[inline]
pub fn start_vertex(d: &Draft, c: &Coedge) -> usize {
    let e = &d.edges[c.edge];
    if c.reversed { e.v1 } else { e.v0 }
}

/// End vertex of coedge `c` in traversal order.
#[inline]
pub fn end_vertex(d: &Draft, c: &Coedge) -> usize {
    let e = &d.edges[c.edge];
    if c.reversed { e.v0 } else { e.v1 }
}

/// `(u, v)` endpoints of coedge `c` in traversal order.
#[inline]
pub fn uv_ends(d: &Draft, c: &Coedge) -> CoedgeEnds {
    coedge_ends(&d.edges[c.edge], c)
}

#[inline]
fn near(a: P2, b: P2) -> bool {
    (a[0] - b[0]).abs() <= UV_TOL && (a[1] - b[1]).abs() <= UV_TOL
}

fn loop_open(op: &str, extra_ids_json: Option<&str>) -> BevelError {
    let mut fields = format!("\"op\":{}", json_quote(op));
    if let Some(extra) = extra_ids_json {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            fields.push(',');
            fields.push_str(trimmed);
        }
    }
    brep_err(
        BrepDetailCode::LoopOpen,
        "coedges that chain head to tail and close in (u, v)",
        Some(&fields),
    )
}

/// The coedge moved by whole periods of the surface so it starts at `prev_end`, or `None` when no shift does.
fn align_to(d: &Draft, surface: &Surface, co: &Coedge, prev_end: P2) -> Option<Coedge> {
    let dom = surface_domain(surface);
    let s0 = uv_ends(d, co).start;
    let du = if dom.u_period > 0.0 {
        js_round((prev_end[0] - s0[0]) / dom.u_period) * dom.u_period
    } else {
        0.0
    };
    let dv = if dom.v_period > 0.0 {
        js_round((prev_end[1] - s0[1]) / dom.v_period) * dom.v_period
    } else {
        0.0
    };
    let shifted = if du == 0.0 && dv == 0.0 {
        co.clone()
    } else {
        Coedge {
            edge: co.edge,
            reversed: co.reversed,
            pcurve: shift_pcurve(&co.pcurve, du, dv),
        }
    };
    if near(uv_ends(d, &shifted).start, prev_end) {
        Some(shifted)
    } else {
        None
    }
}

fn extend_chain(
    d: &Draft,
    surface: &Surface,
    ids: &[usize],
    path: &mut Vec<usize>,
    used: &mut BTreeSet<usize>,
    placed: &mut BTreeMap<usize, Coedge>,
    budget: &mut i32,
) -> bool {
    *budget -= 1;
    if *budget < 0 {
        return false;
    }
    let last_id = *path.last().expect("path non-empty");
    let head_id = path[0];
    let last = &placed[&last_id];
    let head = &placed[&head_id];
    let end = uv_ends(d, last).end;
    let last_end_v = end_vertex(d, last);
    if last_end_v == start_vertex(d, head) && near(end, uv_ends(d, head).start) {
        return true;
    }
    // A periodic corner joins many coedges at one vertex; trying the least-shifted one first keeps the natural loop.
    let mut options: Vec<(usize, Coedge, f64)> = Vec::new();
    for &cand in ids {
        if used.contains(&cand) {
            continue;
        }
        let co = &d.coedges[cand];
        if start_vertex(d, co) != last_end_v {
            continue;
        }
        let Some(shifted) = align_to(d, surface, co, end) else {
            continue;
        };
        let from = uv_ends(d, co).start;
        let cost = (end[0] - from[0]).abs() + (end[1] - from[1]).abs();
        options.push((cand, shifted, cost));
    }
    options.sort_by(|a, b| a.2.total_cmp(&b.2));
    for (cand, shifted, _) in options {
        path.push(cand);
        used.insert(cand);
        placed.insert(cand, shifted);
        if extend_chain(d, surface, ids, path, used, placed, budget) {
            return true;
        }
        path.pop();
        used.remove(&cand);
        placed.remove(&cand);
    }
    false
}

/// Partition coedges into closed loops: each coedge starts at the vertex and `(u, v)` where the previous ends,
/// after moving it by whole periods of a periodic surface. Candidates are tried in the given order, so an
/// unambiguous set keeps its order. The shifted pcurves are written back to the draft.
pub fn chain_loops(
    d: &mut Draft,
    surface: &Surface,
    ids: &[usize],
    op: &str,
) -> Result<Vec<Vec<usize>>, BevelError> {
    let mut placed: BTreeMap<usize, Coedge> = BTreeMap::new();
    let mut used: BTreeSet<usize> = BTreeSet::new();
    let mut loops: Vec<Vec<usize>> = Vec::new();
    let mut budget = SEARCH_BUDGET;
    for &first in ids {
        if used.contains(&first) {
            continue;
        }
        let mut path = vec![first];
        used.insert(first);
        placed.insert(first, d.coedges[first].clone());
        if !extend_chain(d, surface, ids, &mut path, &mut used, &mut placed, &mut budget) {
            return Err(loop_open(op, Some(&format!("\"coedge\":{first}"))));
        }
        for &c in &path {
            if let Some(co) = placed.remove(&c) {
                d.coedges[c] = co;
            }
        }
        placed.clear();
        loops.push(path);
    }
    Ok(loops)
}

/// Shift each coedge of a loop given in order by whole periods so it follows the previous one, and check it closes.
pub fn align_ordered(
    d: &mut Draft,
    surface: &Surface,
    ids: &[usize],
    op: &str,
) -> Result<Vec<usize>, BevelError> {
    let Some(&first) = ids.first() else {
        return Err(loop_open(op, None));
    };
    let mut prev_end = uv_ends(d, &d.coedges[first]).end;
    let mut prev_vertex = end_vertex(d, &d.coedges[first]);
    for &c in &ids[1..] {
        let co = d.coedges[c].clone();
        let shifted = if start_vertex(d, &co) == prev_vertex {
            align_to(d, surface, &co, prev_end)
        } else {
            None
        };
        let Some(shifted) = shifted else {
            return Err(loop_open(op, Some(&format!("\"coedge\":{c}"))));
        };
        prev_end = uv_ends(d, &shifted).end;
        prev_vertex = end_vertex(d, &shifted);
        d.coedges[c] = shifted;
    }
    let head = &d.coedges[first];
    if prev_vertex != start_vertex(d, head) || !near(prev_end, uv_ends(d, head).start) {
        return Err(loop_open(op, Some(&format!("\"coedge\":{first}"))));
    }
    Ok(ids.to_vec())
}

fn min_uv(d: &Draft, ids: &[usize]) -> P2 {
    let mut u = f64::INFINITY;
    let mut v = f64::INFINITY;
    for &c in ids {
        let s = uv_ends(d, &d.coedges[c]).start;
        u = u.min(s[0]);
        v = v.min(s[1]);
    }
    [u, v]
}

fn shift_loop(d: &mut Draft, ids: &[usize], du: f64, dv: f64) {
    if du == 0.0 && dv == 0.0 {
        return;
    }
    for &c in ids {
        let co = &mut d.coedges[c];
        co.pcurve = shift_pcurve(&co.pcurve, du, dv);
    }
}

/// Give a face the closed loops `chains`: the one with positive `(u, v)` area is the outer loop, the rest are
/// holes. Periodic loops are shifted so the outer one starts in the first period and holes sit in its period.
pub fn set_face_loops(
    d: &mut Draft,
    face: usize,
    chains: &[Vec<usize>],
    op: &str,
) -> Result<(), BevelError> {
    let surface = d.surfaces[d.faces[face].surface].clone();
    let areas: Vec<f64> = chains
        .iter()
        .map(|ids| {
            ids.iter().fold(0.0, |a, &c| {
                let co = &d.coedges[c];
                a + coedge_green(&d.edges[co.edge], co)
            })
        })
        .collect();
    let mut outer_at = 0usize;
    for (i, &a) in areas.iter().enumerate() {
        if a > areas[outer_at] {
            outer_at = i;
        }
    }
    let positive = areas.iter().filter(|&&a| a > 0.0).count();
    if positive != 1 {
        return brep_fail(
            BrepDetailCode::Orientation,
            "exactly one counter-clockwise outer loop",
            Some(&format!(
                "\"op\":{},\"face\":{face},\"outerLoops\":{positive}",
                json_quote(op)
            )),
        );
    }
    let dom = surface_domain(&surface);
    let outer = &chains[outer_at];
    let base = min_uv(d, outer);
    let du_outer = if dom.u_period > 0.0 {
        -((base[0] + UV_TOL) / dom.u_period).floor() * dom.u_period
    } else {
        0.0
    };
    let dv_outer = if dom.v_period > 0.0 {
        -((base[1] + UV_TOL) / dom.v_period).floor() * dom.v_period
    } else {
        0.0
    };
    shift_loop(d, outer, du_outer, dv_outer);
    let anchor = min_uv(d, outer);
    let mut ordered = Vec::with_capacity(chains.len());
    ordered.push(outer_at);
    for i in 0..chains.len() {
        if i != outer_at {
            ordered.push(i);
        }
    }
    let mut created = Vec::with_capacity(chains.len());
    for i in ordered {
        let ids = &chains[i];
        if i != outer_at {
            let m = min_uv(d, ids);
            let du = if dom.u_period > 0.0 {
                -((m[0] - anchor[0] + UV_TOL) / dom.u_period).floor() * dom.u_period
            } else {
                0.0
            };
            let dv = if dom.v_period > 0.0 {
                -((m[1] - anchor[1] + UV_TOL) / dom.v_period).floor() * dom.v_period
            } else {
                0.0
            };
            shift_loop(d, ids, du, dv);
        }
        d.loops.push(Loop {
            coedges: ids.clone(),
            outer: i == outer_at,
        });
        created.push(d.loops.len() - 1);
    }
    d.faces[face].loops = created;
    Ok(())
}

/// Drop every entity no shell reaches and renumber the rest in ascending order.
pub fn compact(d: &Draft) -> Result<EditResult, BevelError> {
    let faces = live_faces(d);
    let mut loop_set: BTreeSet<usize> = BTreeSet::new();
    let mut coedge_set: BTreeSet<usize> = BTreeSet::new();
    let mut edge_set: BTreeSet<usize> = BTreeSet::new();
    let mut vertex_set: BTreeSet<usize> = BTreeSet::new();
    let mut curve_set: BTreeSet<usize> = BTreeSet::new();
    let mut surface_set: BTreeSet<usize> = BTreeSet::new();

    for &f in &faces {
        let face = &d.faces[f];
        surface_set.insert(face.surface);
        for &l in &face.loops {
            loop_set.insert(l);
            for &c in &d.loops[l].coedges {
                coedge_set.insert(c);
                let e = d.coedges[c].edge;
                edge_set.insert(e);
                let edge = &d.edges[e];
                vertex_set.insert(edge.v0);
                vertex_set.insert(edge.v1);
                if edge.curve >= 0 {
                    curve_set.insert(edge.curve as usize);
                }
            }
        }
    }

    let vs: Vec<usize> = vertex_set.into_iter().collect();
    let cs: Vec<usize> = curve_set.into_iter().collect();
    let ss: Vec<usize> = surface_set.into_iter().collect();
    let es: Vec<usize> = edge_set.into_iter().collect();
    let cos: Vec<usize> = coedge_set.into_iter().collect();
    let ls: Vec<usize> = loop_set.into_iter().collect();

    let index = |ids: &[usize]| -> BTreeMap<usize, usize> {
        ids.iter().enumerate().map(|(i, &id)| (id, i)).collect()
    };
    let vi = index(&vs);
    let ci = index(&cs);
    let si = index(&ss);
    let ei = index(&es);
    let coi = index(&cos);
    let li = index(&ls);
    let fi = index(&faces);

    let shells: Vec<Shell> = d
        .shells
        .iter()
        .map(|s| {
            let mut remapped: Vec<usize> = s.iter().map(|f| fi[f]).collect();
            remapped.sort_unstable();
            Shell { faces: remapped }
        })
        .filter(|s| !s.faces.is_empty())
        .collect();

    if shells.is_empty() {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "an edit that leaves at least one face",
            Some("\"op\":\"compact\""),
        );
    }

    let shape = BrepShape {
        tol: d.tol,
        max_tol: d.max_tol,
        vertices: vs.iter().map(|&v| d.vertices[v]).collect(),
        curves: cs.iter().map(|&c| d.curves[c].clone()).collect(),
        surfaces: ss.iter().map(|&s| d.surfaces[s].clone()).collect(),
        edges: es
            .iter()
            .map(|&e| {
                let edge = &d.edges[e];
                Edge {
                    curve: if edge.curve < 0 {
                        DEGENERATE_CURVE
                    } else {
                        ci[&(edge.curve as usize)] as i32
                    },
                    t0: edge.t0,
                    t1: edge.t1,
                    v0: vi[&edge.v0],
                    v1: vi[&edge.v1],
                    tol: edge.tol,
                }
            })
            .collect(),
        coedges: cos
            .iter()
            .map(|&c| {
                let co = &d.coedges[c];
                Coedge {
                    edge: ei[&co.edge],
                    reversed: co.reversed,
                    pcurve: co.pcurve.clone(),
                }
            })
            .collect(),
        loops: ls
            .iter()
            .map(|&l| {
                let lp = &d.loops[l];
                Loop {
                    coedges: lp.coedges.iter().map(|c| coi[c]).collect(),
                    outer: lp.outer,
                }
            })
            .collect(),
        faces: faces
            .iter()
            .map(|&f| {
                let face = &d.faces[f];
                Face {
                    surface: si[&face.surface],
                    loops: face.loops.iter().map(|l| li[l]).collect(),
                    reversed: face.reversed,
                    label: face.label.clone(),
                    role: face.role.clone(),
                }
            })
            .collect(),
        shells,
    };

    Ok(EditResult {
        shape,
        provenance: Provenance {
            faces: faces.iter().map(|&f| d.face_from[f].clone()).collect(),
            edges: es.iter().map(|&e| d.edge_from[e].clone()).collect(),
            vertices: vs.iter().map(|&v| d.vertex_from[v].clone()).collect(),
        },
    })
}

#[inline]
fn is_free_edge_issue(issue: &crate::brep::structure::BrepIssue) -> bool {
    issue.code == BrepDetailCode::EdgeUse && issue.ids.get("uses") == Some(&1)
}

/// True when `shape` validates except for free boundary edges; the error names the first other issue.
pub fn check_editable(shape: &BrepShape, op: &str) -> Result<bool, BevelError> {
    let report = crate::brep::validate::validate(shape);
    if let Some(first) = report.issues.iter().find(|i| !is_free_edge_issue(i)) {
        let mut fields = format!("\"op\":{},\"reason\":\"input-invalid\"", json_quote(op));
        let ids = first.ids_json_fields();
        if !ids.is_empty() {
            fields.push(',');
            fields.push_str(&ids);
        }
        return brep_fail(first.code, first.message.clone(), Some(&fields));
    }
    Ok(!report.issues.is_empty())
}

/// Compact the draft and validate the result. A free boundary edge is accepted only when the input already
/// had one or the edit is allowed to open the shell; anything else fails with the validation issue.
pub fn finish_draft(d: &Draft, op: &str, allow_open: bool) -> Result<EditResult, BevelError> {
    let out = compact(d)?;
    let report = crate::brep::validate::validate(&out.shape);
    let first = if allow_open {
        report.issues.iter().find(|i| !is_free_edge_issue(i))
    } else {
        report.issues.first()
    };
    if let Some(first) = first {
        let mut fields = format!("\"op\":{},\"reason\":\"result-invalid\"", json_quote(op));
        let ids = first.ids_json_fields();
        if !ids.is_empty() {
            fields.push(',');
            fields.push_str(&ids);
        }
        return brep_fail(first.code, first.message.clone(), Some(&fields));
    }
    Ok(out)
}

/// The provenance of applying `second` to the output of `first`, expressed on `first`'s input.
pub fn compose_provenance(first: &Provenance, second: &Provenance) -> Provenance {
    let through = |a: &[Vec<usize>], b: &[Vec<usize>]| -> Vec<Vec<usize>> {
        b.iter()
            .map(|ids| {
                let mut set = BTreeSet::new();
                for &i in ids {
                    if let Some(src) = a.get(i) {
                        for &x in src {
                            set.insert(x);
                        }
                    }
                }
                set.into_iter().collect()
            })
            .collect()
    };
    Provenance {
        faces: through(&first.faces, &second.faces),
        edges: through(&first.edges, &second.edges),
        vertices: through(&first.vertices, &second.vertices),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::test_fixtures::{make_box, make_cylinder};
    use crate::brep::vec::TWO_PI;

    #[test]
    fn draft_compact_and_finish_preserve_valid_box_and_provenance() {
        let b = make_box(2.0, 3.0, 4.0, [0.0; 3], "box", "body");
        assert_eq!(check_editable(&b, "noop").unwrap(), false);

        let d = draft_of(&b);
        let out = finish_draft(&d, "noop", false).expect("valid box");
        assert_eq!(out.shape.faces.len(), 6);
        assert_eq!(out.shape.edges.len(), 12);
        assert_eq!(out.shape.vertices.len(), 8);
        assert_eq!(out.provenance, Provenance::identity(&b));
        assert_eq!(
            out.provenance.to_json(),
            format!(
                "{{\"faces\":[[0],[1],[2],[3],[4],[5]],\"edges\":[[0],[1],[2],[3],[4],[5],[6],[7],[8],[9],[10],[11]],\"vertices\":[[0],[1],[2],[3],[4],[5],[6],[7]]}}"
            )
        );
    }

    #[test]
    fn compact_drops_unreachable_entities_and_refuses_empty_shell() {
        let b = make_box(1.0, 1.0, 1.0, [0.0; 3], "box", "body");
        let mut d = draft_of(&b);
        // Remove faces 0 and 1 from shell 0; finish_draft allows open shells when requested.
        d.shells[0].retain(|&f| f != 0 && f != 1);
        let out = finish_draft(&d, "drop", true).expect("open shell allowed");
        assert_eq!(out.shape.faces.len(), 4);
        assert_eq!(out.provenance.faces, vec![vec![2], vec![3], vec![4], vec![5]]);

        // Without allow_open, free boundary edges are rejected.
        let err = finish_draft(&d, "drop", false).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.detail_json.contains("\"brep\":\"brep-edge-use\""));
        assert!(err.detail_json.contains("\"reason\":\"result-invalid\""));

        // Dropping every face fails in compact.
        d.shells[0].clear();
        let err = compact(&d).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"op\":\"compact\""));
    }

    #[test]
    fn chain_loops_align_ordered_and_set_face_loops_handle_periodic_cylinder() {
        let cyl = make_cylinder(1.5, 2.0, 0.0);
        let mut d = draft_of(&cyl);
        // Cylinder side face is face 0 in test_fixtures::make_cylinder.
        let side = d
            .faces
            .iter()
            .position(|f| matches!(d.surfaces[f.surface], Surface::Cylinder { .. }))
            .expect("cylinder side face");
        let lp = d.faces[side].loops[0];
        let ids = d.loops[lp].coedges.clone();
        let surf = d.surfaces[d.faces[side].surface].clone();

        // Shift one coedge by +2*pi in u; chain_loops and align_ordered must re-align it.
        d.coedges[ids[1]].pcurve = shift_pcurve(&d.coedges[ids[1]].pcurve, TWO_PI, 0.0);
        let chains = chain_loops(&mut d, &surf, &ids, "test").expect("chains close");
        assert_eq!(chains.len(), 1);
        assert_eq!(chains[0].len(), ids.len());

        // Shift again and test align_ordered + set_face_loops.
        d.coedges[ids[2]].pcurve = shift_pcurve(&d.coedges[ids[2]].pcurve, -TWO_PI, 0.0);
        let aligned = align_ordered(&mut d, &surf, &ids, "test").expect("aligned");
        set_face_loops(&mut d, side, &[aligned], "test").expect("set loops");
        let rebuilt = finish_draft(&d, "test", false).expect("valid cylinder");
        assert_eq!(rebuilt.shape.faces.len(), cyl.faces.len());
    }

    #[test]
    fn compose_provenance_deduplicates_and_sorts_sources() {
        let first = Provenance {
            faces: vec![vec![0, 2], vec![1], vec![2, 3]],
            edges: vec![vec![0], vec![1], vec![]],
            vertices: vec![vec![0], vec![1]],
        };
        let second = Provenance {
            faces: vec![vec![2, 0], vec![1]],
            edges: vec![vec![0, 2], vec![1]],
            vertices: vec![vec![], vec![1, 0]],
        };
        let composed = compose_provenance(&first, &second);
        assert_eq!(composed.faces, vec![vec![0, 2, 3], vec![1]]);
        assert_eq!(composed.edges, vec![vec![0], vec![1]]);
        assert_eq!(composed.vertices, vec![vec![], vec![0, 1]]);
    }
}
