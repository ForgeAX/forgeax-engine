//! Defect detection and bounded-tolerance B-Rep healing (`find_defects` and `heal`),
//! matching `@forgeax/engine-modeling`'s `src/brep/heal.ts` verbatim.
//!
//! Covers all 6 defect kinds (`duplicate-vertex`, `vertex-gap`, `edge-gap`, `free-edge`,
//! `sliver-edge`, `sliver-face`) and all 6 repair kinds (`merge-vertices`,
//! `raise-edge-tolerance`, `fit-vertex`, `sew-edges`, `merge-sliver-face`, `merge-sliver-edge`),
//! with cumulative entity provenance, before/after validation issues, and exact JSON serialization.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::adjacency::{edge_uses, group_members};
use crate::brep::curves::{curve_point, pcurve_point};
use crate::brep::edit::{merge_edges, merge_faces};
use crate::brep::measure::measure;
use crate::brep::rebuild::{
    compact, compose_provenance, draft_of, draft_uses, Draft, EditResult, Provenance,
};
use crate::brep::structure::{structure_error, BrepIssue};
use crate::brep::surfaces::surface_point;
use crate::brep::tolerance::TOL_FLOOR;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Coedge, Edge, Face, Vertex,
};
use crate::brep::vec::{dist3, P3};
use crate::brep::validate::validate;
use crate::ops::bevel_full::BevelError;

const SAMPLES: usize = 9;
const CHORDS: usize = 16;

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

fn fmt_json_p3(p: P3) -> String {
    format!(
        "[{},{},{}]",
        fmt_json_f64(p[0]),
        fmt_json_f64(p[1]),
        fmt_json_f64(p[2])
    )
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

fn issue_to_json(issue: &BrepIssue) -> String {
    format!(
        "{{\"code\":{},\"message\":{},\"ids\":{{{}}}}}",
        json_quote(issue.code.as_str()),
        json_quote(&issue.message),
        issue.ids_json_fields()
    )
}

/// Options controlling [`find_defects`] and [`heal`].
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HealOptions {
    /// Vertices closer than this are one vertex, edges shorter than this and faces thinner than this
    /// are slivers, and unsewn edges closer than this are one edge; default `shape.max_tol`.
    pub tol: Option<f64>,
}

/// Discriminant tag for [`Defect`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DefectKind {
    DuplicateVertex,
    VertexGap,
    EdgeGap,
    FreeEdge,
    SliverEdge,
    SliverFace,
}

impl DefectKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DuplicateVertex => "duplicate-vertex",
            Self::VertexGap => "vertex-gap",
            Self::EdgeGap => "edge-gap",
            Self::FreeEdge => "free-edge",
            Self::SliverEdge => "sliver-edge",
            Self::SliverFace => "sliver-face",
        }
    }
}

/// One geometric or topological defect found on a [`BrepShape`].
#[derive(Debug, Clone, PartialEq)]
pub enum Defect {
    /// Two vertices that no edge joins, closer than `tol`.
    DuplicateVertex { vertices: [usize; 2], distance: f64 },
    /// An edge's curve ends farther from its vertex than `max(vertex.tol, edge.tol)`.
    VertexGap {
        vertex: usize,
        edge: usize,
        gap: f64,
    },
    /// An edge's curve leaves its face surface by more than `max(edge.tol, shape.tol)` along a coedge.
    EdgeGap { edge: usize, gap: f64 },
    /// A non-degenerate edge used by one face.
    FreeEdge { edge: usize },
    /// A non-degenerate open edge shorter than `tol`.
    SliverEdge { edge: usize, length: f64 },
    /// `width = 2 area / perimeter < tol`.
    SliverFace { face: usize, width: f64 },
}

impl Defect {
    pub const fn kind(&self) -> DefectKind {
        match self {
            Self::DuplicateVertex { .. } => DefectKind::DuplicateVertex,
            Self::VertexGap { .. } => DefectKind::VertexGap,
            Self::EdgeGap { .. } => DefectKind::EdgeGap,
            Self::FreeEdge { .. } => DefectKind::FreeEdge,
            Self::SliverEdge { .. } => DefectKind::SliverEdge,
            Self::SliverFace { .. } => DefectKind::SliverFace,
        }
    }

    /// Serialize matching TypeScript `JSON.stringify(defect)` verbatim.
    pub fn to_json(&self) -> String {
        match self {
            Self::DuplicateVertex { vertices, distance } => format!(
                "{{\"kind\":\"duplicate-vertex\",\"vertices\":[{},{}],\"distance\":{}}}",
                vertices[0],
                vertices[1],
                fmt_json_f64(*distance)
            ),
            Self::VertexGap { vertex, edge, gap } => format!(
                "{{\"kind\":\"vertex-gap\",\"vertex\":{vertex},\"edge\":{edge},\"gap\":{}}}",
                fmt_json_f64(*gap)
            ),
            Self::EdgeGap { edge, gap } => format!(
                "{{\"kind\":\"edge-gap\",\"edge\":{edge},\"gap\":{}}}",
                fmt_json_f64(*gap)
            ),
            Self::FreeEdge { edge } => format!("{{\"kind\":\"free-edge\",\"edge\":{edge}}}"),
            Self::SliverEdge { edge, length } => format!(
                "{{\"kind\":\"sliver-edge\",\"edge\":{edge},\"length\":{}}}",
                fmt_json_f64(*length)
            ),
            Self::SliverFace { face, width } => format!(
                "{{\"kind\":\"sliver-face\",\"face\":{face},\"width\":{}}}",
                fmt_json_f64(*width)
            ),
        }
    }
}

/// Discriminant tag for an applied repair action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RepairKind {
    MergeVertices,
    RaiseEdgeTolerance,
    FitVertex,
    SewEdges,
    MergeSliverFace,
    MergeSliverEdge,
}

impl RepairKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MergeVertices => "merge-vertices",
            Self::RaiseEdgeTolerance => "raise-edge-tolerance",
            Self::FitVertex => "fit-vertex",
            Self::SewEdges => "sew-edges",
            Self::MergeSliverFace => "merge-sliver-face",
            Self::MergeSliverEdge => "merge-sliver-edge",
        }
    }
}

/// Alias for [`RepairKind`].
pub type HealActionKind = RepairKind;

/// One applied repair; ids are those of the input [`BrepShape`], `at` is where it happened.
#[derive(Debug, Clone, PartialEq)]
pub struct Repair {
    pub kind: RepairKind,
    pub at: P3,
    /// The gap, merge spread, sliver length or sliver width the repair removed or absorbed.
    pub amount: f64,
    pub vertices: Vec<usize>,
    pub edges: Vec<usize>,
    pub faces: Vec<usize>,
}

/// Alias for [`Repair`].
pub type HealAction = Repair;

impl Repair {
    /// Serialize matching TypeScript `JSON.stringify(repair)` verbatim.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"kind\":{},\"at\":{},\"amount\":{},\"vertices\":{},\"edges\":{},\"faces\":{}}}",
            json_quote(self.kind.as_str()),
            fmt_json_p3(self.at),
            fmt_json_f64(self.amount),
            fmt_usize_list(&self.vertices),
            fmt_usize_list(&self.edges),
            fmt_usize_list(&self.faces)
        )
    }
}

/// A defect remaining after [`heal`] together with the reason no repair absorbed it.
#[derive(Debug, Clone, PartialEq)]
pub struct Unrepaired {
    /// Ids of the healed [`BrepShape`].
    pub defect: Defect,
    pub reason: String,
}

impl Unrepaired {
    /// Serialize matching TypeScript `JSON.stringify(unrepaired)` verbatim.
    pub fn to_json(&self) -> String {
        format!(
            "{{\"defect\":{},\"reason\":{}}}",
            self.defect.to_json(),
            json_quote(&self.reason)
        )
    }
}

/// Full before/after diagnostic report produced by [`heal`].
#[derive(Debug, Clone, PartialEq)]
pub struct HealReport {
    /// Defects of the input [`BrepShape`], by input ids.
    pub before: Vec<Defect>,
    pub repairs: Vec<Repair>,
    pub unrepaired: Vec<Unrepaired>,
    pub issues_before: Vec<BrepIssue>,
    pub issues_after: Vec<BrepIssue>,
    /// The healed [`BrepShape`] passes [`validate`].
    pub valid: bool,
    /// Checks that could not run (a sliver-face check needs measurable faces).
    pub notes: Vec<String>,
}

impl HealReport {
    /// Serialize matching TypeScript `JSON.stringify(report)` verbatim.
    pub fn to_json(&self) -> String {
        let before: Vec<String> = self.before.iter().map(Defect::to_json).collect();
        let repairs: Vec<String> = self.repairs.iter().map(Repair::to_json).collect();
        let unrepaired: Vec<String> = self.unrepaired.iter().map(Unrepaired::to_json).collect();
        let issues_before: Vec<String> = self.issues_before.iter().map(issue_to_json).collect();
        let issues_after: Vec<String> = self.issues_after.iter().map(issue_to_json).collect();
        let notes: Vec<String> = self.notes.iter().map(|n| json_quote(n)).collect();
        format!(
            "{{\"before\":[{}],\"repairs\":[{}],\"unrepaired\":[{}],\"issuesBefore\":[{}],\"issuesAfter\":[{}],\"valid\":{},\"notes\":[{}]}}",
            before.join(","),
            repairs.join(","),
            unrepaired.join(","),
            issues_before.join(","),
            issues_after.join(","),
            self.valid,
            notes.join(",")
        )
    }
}

/// Output of [`heal`] carrying the healed shape, cumulative provenance, and [`HealReport`].
#[derive(Debug, Clone, PartialEq)]
pub struct HealResult {
    pub shape: BrepShape,
    pub provenance: Provenance,
    pub report: HealReport,
}

// ---- union-find -------------------------------------------------------------------------------

struct UnionFind {
    parent: Vec<usize>,
}

impl UnionFind {
    fn new(size: usize) -> Self {
        Self {
            parent: (0..size).collect(),
        }
    }

    fn find(&mut self, mut i: usize) -> usize {
        while self.parent[i] != i {
            self.parent[i] = self.parent[self.parent[i]];
            i = self.parent[i];
        }
        i
    }

    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra < rb {
            self.parent[rb] = ra;
        } else if rb < ra {
            self.parent[ra] = rb;
        }
    }
}

// ---- defect scanning --------------------------------------------------------------------------

fn edge_length(shape: &BrepShape, e: &Edge) -> f64 {
    if e.curve < 0 {
        return 0.0;
    }
    let c = &shape.curves[e.curve as usize];
    let mut len = 0.0;
    let mut prev = curve_point(c, e.t0);
    for k in 1..=CHORDS {
        let p = curve_point(c, e.t0 + ((e.t1 - e.t0) * (k as f64)) / (CHORDS as f64));
        len += dist3(prev, p);
        prev = p;
    }
    len
}

fn mean(points: &[P3]) -> P3 {
    let mut x = 0.0;
    let mut y = 0.0;
    let mut z = 0.0;
    for p in points {
        x += p[0];
        y += p[1];
        z += p[2];
    }
    let n = points.len() as f64;
    [x / n, y / n, z / n]
}

fn max_of(vals: impl IntoIterator<Item = f64>) -> f64 {
    let mut best = 0.0_f64;
    let mut any = false;
    for v in vals {
        if !any || v > best {
            best = v;
            any = true;
        }
    }
    best
}

struct VertexEnd {
    p: P3,
    edge: usize,
    tol: f64,
}

/// Curve end points attached to each vertex, with the tolerance of the edge that owns the end.
fn ends_by_vertex(shape: &BrepShape) -> Vec<Vec<VertexEnd>> {
    let mut out: Vec<Vec<VertexEnd>> = (0..shape.vertices.len()).map(|_| Vec::new()).collect();
    for (i, e) in shape.edges.iter().enumerate() {
        if e.curve < 0 {
            continue;
        }
        let c = &shape.curves[e.curve as usize];
        out[e.v0].push(VertexEnd {
            p: curve_point(c, e.t0),
            edge: i,
            tol: e.tol,
        });
        out[e.v1].push(VertexEnd {
            p: curve_point(c, e.t1),
            edge: i,
            tol: e.tol,
        });
    }
    out
}

fn face_coedges<'a>(shape: &'a BrepShape, f: &Face) -> Vec<&'a Coedge> {
    let mut out = Vec::new();
    for &l in &f.loops {
        for &c in &shape.loops[l].coedges {
            out.push(&shape.coedges[c]);
        }
    }
    out
}

fn duplicate_pairs(shape: &BrepShape, tol: f64) -> Vec<Defect> {
    let mut joined: BTreeSet<(usize, usize)> = BTreeSet::new();
    for e in &shape.edges {
        if e.curve >= 0 && e.v0 != e.v1 {
            joined.insert((e.v0.min(e.v1), e.v0.max(e.v1)));
        }
    }
    let mut order: Vec<usize> = (0..shape.vertices.len()).collect();
    order.sort_by(|&a, &b| {
        shape.vertices[a].p[0]
            .total_cmp(&shape.vertices[b].p[0])
            .then_with(|| a.cmp(&b))
    });
    let mut pairs: Vec<([usize; 2], f64)> = Vec::new();
    for i in 0..order.len() {
        let a = order[i];
        let ax = shape.vertices[a].p[0];
        for &b in &order[(i + 1)..] {
            if shape.vertices[b].p[0] - ax > tol {
                break;
            }
            let distance = dist3(shape.vertices[a].p, shape.vertices[b].p);
            let lo = a.min(b);
            let hi = a.max(b);
            if distance <= tol && !joined.contains(&(lo, hi)) {
                pairs.push(([lo, hi], distance));
            }
        }
    }
    pairs.sort_by_key(|(v, _)| (v[0], v[1]));
    pairs
        .into_iter()
        .map(|(vertices, distance)| Defect::DuplicateVertex { vertices, distance })
        .collect()
}

fn vertex_gaps(shape: &BrepShape) -> Vec<Defect> {
    let mut out = Vec::new();
    let ends = ends_by_vertex(shape);
    for (i, v) in shape.vertices.iter().enumerate() {
        let mut worst: Option<(usize, f64)> = None;
        for end in &ends[i] {
            let gap = dist3(end.p, v.p);
            if gap > v.tol.max(end.tol) && worst.map_or(true, |(_, w)| gap > w) {
                worst = Some((end.edge, gap));
            }
        }
        if let Some((edge, gap)) = worst {
            out.push(Defect::VertexGap {
                vertex: i,
                edge,
                gap,
            });
        }
    }
    out
}

fn edge_gaps(shape: &BrepShape) -> Vec<Defect> {
    let mut worst: BTreeMap<usize, f64> = BTreeMap::new();
    for f in &shape.faces {
        let surface = &shape.surfaces[f.surface];
        for co in face_coedges(shape, f) {
            let e = &shape.edges[co.edge];
            let mut gap = 0.0_f64;
            for k in 0..=SAMPLES {
                let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / (SAMPLES as f64);
                let [u, v] = pcurve_point(&co.pcurve, t);
                let target = if e.curve < 0 {
                    shape.vertices[e.v0].p
                } else {
                    curve_point(&shape.curves[e.curve as usize], t)
                };
                gap = gap.max(dist3(surface_point(surface, u, v), target));
            }
            let entry = worst.entry(co.edge).or_insert(0.0);
            if gap > *entry {
                *entry = gap;
            }
        }
    }
    let mut out = Vec::new();
    for (edge, gap) in worst {
        if gap > shape.edges[edge].tol.max(shape.tol) {
            out.push(Defect::EdgeGap { edge, gap });
        }
    }
    out
}

fn free_edges(shape: &BrepShape) -> Vec<Defect> {
    let mut out = Vec::new();
    for (edge, u) in edge_uses(shape).iter().enumerate() {
        if u.len() == 1 && shape.edges[edge].curve >= 0 {
            out.push(Defect::FreeEdge { edge });
        }
    }
    out
}

fn sliver_edges(shape: &BrepShape, tol: f64) -> Vec<(usize, f64)> {
    let mut out = Vec::new();
    for (edge, e) in shape.edges.iter().enumerate() {
        if e.curve < 0 || e.v0 == e.v1 {
            continue;
        }
        let length = edge_length(shape, e);
        if length < tol {
            out.push((edge, length));
        }
    }
    out
}

fn sliver_faces(shape: &BrepShape, tol: f64) -> Option<Vec<(usize, f64)>> {
    let m = measure(shape).ok()?;
    let mut out = Vec::new();
    for (face, f) in shape.faces.iter().enumerate() {
        let mut perimeter = 0.0;
        for co in face_coedges(shape, f) {
            perimeter += edge_length(shape, &shape.edges[co.edge]);
        }
        let area = m.faces[face].area;
        let width = if perimeter > 0.0 {
            (2.0 * area) / perimeter
        } else {
            0.0
        };
        if width < tol {
            out.push((face, width));
        }
    }
    Some(out)
}

struct Found {
    defects: Vec<Defect>,
    skipped: bool,
}

fn scan(shape: &BrepShape, tol: f64) -> Found {
    let faces = sliver_faces(shape, tol);
    let skipped = faces.is_none();
    let mut defects = Vec::new();
    defects.extend(duplicate_pairs(shape, tol));
    defects.extend(vertex_gaps(shape));
    defects.extend(edge_gaps(shape));
    defects.extend(free_edges(shape));
    defects.extend(
        sliver_edges(shape, tol)
            .into_iter()
            .map(|(edge, length)| Defect::SliverEdge { edge, length }),
    );
    if let Some(sf) = faces {
        defects.extend(
            sf.into_iter()
                .map(|(face, width)| Defect::SliverFace { face, width }),
        );
    }
    Found { defects, skipped }
}

fn resolve_tol(shape: &BrepShape, options: HealOptions) -> Result<f64, BevelError> {
    let tol = options.tol.unwrap_or(shape.max_tol);
    if !tol.is_finite() || tol < TOL_FLOOR {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "finite tol >= 1e-9",
            Some(&format!("\"op\":\"heal\",\"tol\":{}", fmt_json_f64(tol))),
        );
    }
    Ok(tol)
}

/// Every defect [`heal`] knows how to look for, by the ids of `shape`; never panics on a damaged shape.
pub fn find_defects(shape: &BrepShape, options: HealOptions) -> Result<Vec<Defect>, BevelError> {
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let tol = resolve_tol(shape, options)?;
    Ok(scan(shape, tol).defects)
}

// ---- repairs ----------------------------------------------------------------------------------

struct State {
    shape: BrepShape,
    /// Current entities -> input entities.
    cum: Provenance,
    repairs: Vec<Repair>,
}

fn map_input_ids(ids: &[Vec<usize>], picked: &[usize]) -> Vec<usize> {
    let mut out = BTreeSet::new();
    for &i in picked {
        if let Some(src) = ids.get(i) {
            for &x in src {
                out.insert(x);
            }
        }
    }
    out.into_iter().collect()
}

fn record(
    s: &mut State,
    kind: RepairKind,
    at: P3,
    amount: f64,
    vertices: &[usize],
    edges: &[usize],
    faces: &[usize],
) {
    s.repairs.push(Repair {
        kind,
        at,
        amount,
        vertices: map_input_ids(&s.cum.vertices, vertices),
        edges: map_input_ids(&s.cum.edges, edges),
        faces: map_input_ids(&s.cum.faces, faces),
    });
}

fn adopt(s: &mut State, out: EditResult) {
    s.shape = out.shape;
    s.cum = compose_provenance(&s.cum, &out.provenance);
}

fn edge_mid(shape: &BrepShape, edge: usize) -> P3 {
    let e = &shape.edges[edge];
    if e.curve < 0 {
        shape.vertices[e.v0].p
    } else {
        curve_point(&shape.curves[e.curve as usize], 0.5 * (e.t0 + e.t1))
    }
}

/// Rebuild without validating: a pass leaves a shape that later passes and `validate` judge.
fn rebuild(s: &mut State, d: &Draft) {
    if let Ok(out) = compact(d) {
        adopt(s, out);
    }
}

fn raise_edge_tolerance(s: &mut State, nondegenerate: bool) {
    let mut d = draft_of(&s.shape);
    let mut changed = false;
    let gaps = edge_gaps(&s.shape);
    for defect in gaps {
        let Defect::EdgeGap { edge, gap } = defect else {
            continue;
        };
        if gap > s.shape.max_tol {
            continue;
        }
        let e = s.shape.edges[edge];
        if (e.curve >= 0) != nondegenerate {
            continue;
        }
        d.edges[edge] = Edge { tol: gap, ..e };
        let mid = edge_mid(&s.shape, edge);
        record(s, RepairKind::RaiseEdgeTolerance, mid, gap, &[], &[edge], &[]);
        changed = true;
    }
    if changed {
        rebuild(s, &d);
    }
}

fn merge_vertices(s: &mut State, tol: f64) {
    let pairs = duplicate_pairs(&s.shape, tol);
    if pairs.is_empty() {
        return;
    }
    let mut groups = UnionFind::new(s.shape.vertices.len());
    for p in &pairs {
        if let Defect::DuplicateVertex { vertices, .. } = p {
            groups.union(vertices[0], vertices[1]);
        }
    }
    let mut clusters: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for v in 0..s.shape.vertices.len() {
        let r = groups.find(v);
        group_members(&mut clusters, r).push(v);
    }
    let ends = ends_by_vertex(&s.shape);
    let mut d = draft_of(&s.shape);
    let mut redirect: BTreeMap<usize, usize> = BTreeMap::new();
    for (rep, members) in clusters {
        if members.len() < 2 {
            continue;
        }
        let pts: Vec<P3> = members.iter().map(|&m| s.shape.vertices[m].p).collect();
        let p = mean(&pts);
        let mut vtol = s.shape.tol;
        for &m in &members {
            for end in &ends[m] {
                let gap = dist3(end.p, p);
                if gap > end.tol {
                    vtol = vtol.max(gap);
                }
            }
        }
        if vtol > s.shape.max_tol {
            continue;
        }
        let spread = max_of(members.iter().map(|&m| dist3(s.shape.vertices[m].p, p)));
        d.vertices[rep] = Vertex { p, tol: vtol };
        let mut merged_from = BTreeSet::new();
        for &m in &members {
            for &src in &d.vertex_from[m] {
                merged_from.insert(src);
            }
            if m != rep {
                redirect.insert(m, rep);
            }
        }
        d.vertex_from[rep] = merged_from.into_iter().collect();
        record(s, RepairKind::MergeVertices, p, spread, &members, &[], &[]);
    }
    if redirect.is_empty() {
        return;
    }
    for e in &mut d.edges {
        if let Some(&r0) = redirect.get(&e.v0) {
            e.v0 = r0;
        }
        if let Some(&r1) = redirect.get(&e.v1) {
            e.v1 = r1;
        }
    }
    rebuild(s, &d);
}

fn fit_vertices(s: &mut State) {
    let ends = ends_by_vertex(&s.shape);
    let mut d = draft_of(&s.shape);
    let mut changed = false;
    let gaps = vertex_gaps(&s.shape);
    for defect in gaps {
        let Defect::VertexGap { vertex, gap, .. } = defect else {
            continue;
        };
        let at: Vec<P3> = ends[vertex].iter().map(|end| end.p).collect();
        let p = mean(&at);
        let spread = max_of(at.iter().map(|&q| dist3(q, p)));
        let tol = s.shape.tol.max(spread);
        if tol > s.shape.max_tol {
            continue;
        }
        d.vertices[vertex] = Vertex { p, tol };
        record(s, RepairKind::FitVertex, p, gap, &[vertex], &[], &[]);
        changed = true;
    }
    if changed {
        rebuild(s, &d);
    }
}

/// Why two free edges cannot be sewn, or `Ok(gap)` when they can.
fn sew_mismatch(shape: &BrepShape, a: &Edge, b: &Edge, tol: f64) -> Result<f64, &'static str> {
    if (a.t0 - b.t0).abs() > 1e-9 || (a.t1 - b.t1).abs() > 1e-9 {
        return Err("parameter-ranges-differ");
    }
    let mut gap = 0.0_f64;
    let ca = &shape.curves[a.curve as usize];
    let cb = &shape.curves[b.curve as usize];
    for k in 0..=SAMPLES {
        let t = a.t0 + ((a.t1 - a.t0) * (k as f64)) / (SAMPLES as f64);
        gap = gap.max(dist3(curve_point(ca, t), curve_point(cb, t)));
    }
    if gap <= tol {
        Ok(gap)
    } else {
        Err("curves-differ")
    }
}

fn sew_edges(s: &mut State, tol: f64) {
    let mut d = draft_of(&s.shape);
    let uses = draft_uses(&d);
    let free: Vec<usize> = free_edges(&s.shape)
        .into_iter()
        .filter_map(|x| match x {
            Defect::FreeEdge { edge } => Some(edge),
            _ => None,
        })
        .collect();
    let mut by_key: BTreeMap<(usize, usize), Vec<usize>> = BTreeMap::new();
    for e in free {
        let ed = s.shape.edges[e];
        group_members(&mut by_key, (ed.v0, ed.v1)).push(e);
    }
    let mut changed = false;
    for list in by_key.values() {
        let mut i = 0;
        while i + 1 < list.len() {
            let a = list[i];
            let b = list[i + 1];
            i += 2;
            let ea = s.shape.edges[a];
            let eb = s.shape.edges[b];
            let Some(ua) = uses.get(&a).and_then(|v| v.first()) else {
                continue;
            };
            let Some(ub) = uses.get(&b).and_then(|v| v.first()) else {
                continue;
            };
            let sense_a = d.coedges[ua.coedge].reversed != d.faces[ua.face].reversed;
            let sense_b = d.coedges[ub.coedge].reversed != d.faces[ub.face].reversed;
            let Ok(gap) = sew_mismatch(&s.shape, &ea, &eb, tol) else {
                continue;
            };
            if sense_a == sense_b {
                continue;
            }
            d.coedges[ub.coedge].edge = a;
            d.edges[a] = Edge {
                tol: ea.tol.max(eb.tol).max(gap),
                ..ea
            };
            let mut merged_from: BTreeSet<usize> = d.edge_from[a].iter().copied().collect();
            merged_from.extend(d.edge_from[b].iter().copied());
            d.edge_from[a] = merged_from.into_iter().collect();
            let mid = edge_mid(&s.shape, a);
            record(s, RepairKind::SewEdges, mid, gap, &[], &[a, b], &[]);
            changed = true;
        }
    }
    if changed {
        rebuild(s, &d);
    }
}

fn repair_key_face(s: &State, face: usize) -> String {
    let ids = s.cum.faces.get(face).map(Vec::as_slice).unwrap_or(&[]);
    let joined: Vec<String> = ids.iter().map(usize::to_string).collect();
    format!("f{}", joined.join(","))
}

fn repair_key_edge(s: &State, edge: usize) -> String {
    let ids = s.cum.edges.get(edge).map(Vec::as_slice).unwrap_or(&[]);
    let joined: Vec<String> = ids.iter().map(usize::to_string).collect();
    format!("e{}", joined.join(","))
}

fn face_center(shape: &BrepShape, face: usize) -> P3 {
    let f = &shape.faces[face];
    let pts: Vec<P3> = face_coedges(shape, f)
        .into_iter()
        .map(|co| shape.vertices[shape.edges[co.edge].v0].p)
        .collect();
    mean(&pts)
}

/// The sliver face merged into the coplanar neighbour it shares most edges with; `false` when none merges.
fn merge_sliver_face(s: &mut State, face: usize, width: f64) -> bool {
    let uses = edge_uses(&s.shape);
    let mut shared: BTreeMap<usize, usize> = BTreeMap::new();
    for list in &uses {
        if list.len() != 2 {
            continue;
        }
        let p = list[0];
        let q = list[1];
        if p.face == face && q.face != face {
            *shared.entry(q.face).or_insert(0) += 1;
        }
        if q.face == face && p.face != face {
            *shared.entry(p.face).or_insert(0) += 1;
        }
    }
    let at = face_center(&s.shape, face);
    let mut ranked: Vec<(usize, usize)> = shared.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    for (other, _) in ranked {
        let Ok(out) = merge_faces(&s.shape, face, other) else {
            continue;
        };
        record(
            s,
            RepairKind::MergeSliverFace,
            at,
            width,
            &[],
            &[],
            &[face, other],
        );
        adopt(s, out);
        return true;
    }
    false
}

/// The sliver edge joined with the one edge continuing it through a vertex nothing else touches.
fn merge_sliver_edge(s: &mut State, edge: usize, length: f64) -> bool {
    let e = s.shape.edges[edge];
    for v in [e.v0, e.v1] {
        let others: Vec<usize> = s
            .shape
            .edges
            .iter()
            .enumerate()
            .filter_map(|(i, o)| (i != edge && (o.v0 == v || o.v1 == v)).then_some(i))
            .collect();
        if others.len() != 1 {
            continue;
        }
        let other = others[0];
        let Ok(out) = merge_edges(&s.shape, edge, other) else {
            continue;
        };
        let mid = edge_mid(&s.shape, edge);
        record(
            s,
            RepairKind::MergeSliverEdge,
            mid,
            length,
            &[],
            &[edge, other],
            &[],
        );
        adopt(s, out);
        return true;
    }
    false
}

fn merge_slivers(s: &mut State, tol: f64) {
    let mut stuck: BTreeSet<String> = BTreeSet::new();
    let mut guard = 0usize;
    while guard < 4 * (s.shape.faces.len() + s.shape.edges.len()) + 8 {
        guard += 1;
        let mut faces: Vec<(usize, f64)> = sliver_faces(&s.shape, tol)
            .unwrap_or_default()
            .into_iter()
            .filter(|&(face, _)| !stuck.contains(&repair_key_face(s, face)))
            .collect();
        faces.sort_by(|a, b| a.1.total_cmp(&b.1));

        let mut edges: Vec<(usize, f64)> = sliver_edges(&s.shape, tol)
            .into_iter()
            .filter(|&(edge, _)| !stuck.contains(&repair_key_edge(s, edge)))
            .collect();
        edges.sort_by(|a, b| a.1.total_cmp(&b.1));

        if let Some(&(face, width)) = faces.first() {
            if !merge_sliver_face(s, face, width) {
                stuck.insert(repair_key_face(s, face));
            }
            continue;
        }
        let Some(&(edge, length)) = edges.first() else {
            return;
        };
        if !merge_sliver_edge(s, edge, length) {
            stuck.insert(repair_key_edge(s, edge));
        }
    }
}

fn reason_for(shape: &BrepShape, defect: &Defect) -> &'static str {
    match defect {
        Defect::DuplicateVertex { .. } => {
            "vertex tolerance needed to cover the merged ends exceeds maxTol"
        }
        Defect::VertexGap { gap, .. } => {
            if *gap > shape.max_tol {
                "gap exceeds maxTol"
            } else {
                "incident curve ends disagree by more than maxTol"
            }
        }
        Defect::EdgeGap { .. } => "gap exceeds maxTol",
        Defect::FreeEdge { .. } => {
            "no free edge with the same vertices, parameter range, curve and opposite sense"
        }
        Defect::SliverEdge { .. } => {
            "no neighbouring edge continues it through a vertex nothing else touches"
        }
        Defect::SliverFace { .. } => "no coplanar neighbour face to absorb it",
    }
}

/// Repair what a damaged [`BrepShape`] can be repaired of within `tol`: duplicate vertices are merged,
/// vertex and edge gaps are closed by moving a vertex to its curve ends or raising a tolerance (never
/// above `max_tol`), unsewn coincident free edges are sewn, and sliver faces and edges are absorbed into
/// a neighbour. Healing a healthy shape returns it unchanged.
pub fn heal(shape: &BrepShape, options: HealOptions) -> Result<HealResult, BevelError> {
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }
    let tol = resolve_tol(shape, options)?;
    let found = scan(shape, tol);
    let issues_before = validate(shape).issues;
    let mut s = State {
        shape: shape.clone(),
        cum: Provenance::identity(shape),
        repairs: Vec::new(),
    };
    if !found.defects.is_empty() {
        raise_edge_tolerance(&mut s, true);
        merge_vertices(&mut s, tol);
        fit_vertices(&mut s);
        raise_edge_tolerance(&mut s, false);
        sew_edges(&mut s, tol);
        merge_slivers(&mut s, tol);
    }
    let after = scan(&s.shape, tol);
    let check = validate(&s.shape);
    let notes = if found.skipped || after.skipped {
        vec!["sliver-face check skipped: faces are not measurable".to_string()]
    } else {
        Vec::new()
    };
    let unrepaired = after
        .defects
        .into_iter()
        .map(|defect| {
            let reason = reason_for(&s.shape, &defect).to_string();
            Unrepaired { defect, reason }
        })
        .collect();
    Ok(HealResult {
        shape: s.shape,
        provenance: s.cum,
        report: HealReport {
            before: found.defects,
            repairs: s.repairs,
            unrepaired,
            issues_before,
            issues_after: check.issues,
            valid: check.ok,
            notes,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::edit::{split_edge, split_face, SplitAxis, SplitFaceOptions};
    use crate::brep::measure::measure;
    use crate::brep::measure::test_fixtures::{make_box, make_cylinder, make_sphere, make_torus};
    use crate::brep::types::Curve;

    fn build_unvalidated(d: &Draft) -> BrepShape {
        compact(d).expect("compact").shape
    }

    fn displace_vertex(shape: &BrepShape, v: usize, delta: P3) -> BrepShape {
        let mut d = draft_of(shape);
        d.vertices[v].p = [
            d.vertices[v].p[0] + delta[0],
            d.vertices[v].p[1] + delta[1],
            d.vertices[v].p[2] + delta[2],
        ];
        build_unvalidated(&d)
    }

    fn duplicate_vertex(shape: &BrepShape, v: usize, edges: &[usize]) -> BrepShape {
        let mut d = draft_of(shape);
        let orig = d.vertices[v];
        d.vertices.push(orig);
        d.vertex_from.push(Vec::new());
        let copy = d.vertices.len() - 1;
        for &e in edges {
            if d.edges[e].v0 == v {
                d.edges[e].v0 = copy;
            }
            if d.edges[e].v1 == v {
                d.edges[e].v1 = copy;
            }
        }
        build_unvalidated(&d)
    }

    fn unsew_edge(shape: &BrepShape, edge: usize) -> BrepShape {
        let mut d = draft_of(shape);
        let uses = draft_uses(&d).remove(&edge).expect("edge uses");
        assert!(uses.len() >= 2);
        let second = uses[1];
        let e = d.edges[edge];
        let v0 = d.vertices[e.v0];
        let v1 = d.vertices[e.v1];
        d.vertices.push(v0);
        d.vertices.push(v1);
        d.vertex_from.push(Vec::new());
        d.vertex_from.push(Vec::new());
        let n = d.vertices.len();
        d.edges.push(Edge {
            v0: n - 2,
            v1: n - 1,
            ..e
        });
        d.edge_from.push(Vec::new());
        d.coedges[second.coedge].edge = d.edges.len() - 1;
        build_unvalidated(&d)
    }

    fn shift_edge_curve(shape: &BrepShape, edge: usize, delta: P3) -> BrepShape {
        let mut d = draft_of(shape);
        let e = d.edges[edge];
        let moved = match d.curves[e.curve as usize].clone() {
            Curve::Line { o, d: dir } => Curve::Line {
                o: [o[0] + delta[0], o[1] + delta[1], o[2] + delta[2]],
                d: dir,
            },
            Curve::Circle { mut frame, radius } => {
                frame.o = [
                    frame.o[0] + delta[0],
                    frame.o[1] + delta[1],
                    frame.o[2] + delta[2],
                ];
                Curve::Circle { frame, radius }
            }
            other => panic!("unexpected curve: {other:?}"),
        };
        d.curves.push(moved);
        d.edges[edge].curve = (d.curves.len() - 1) as i32;
        build_unvalidated(&d)
    }

    #[test]
    fn healthy_primitives_have_no_defects_and_heal_is_noop() {
        for shape in [
            make_box(4.0, 5.0, 6.0, [0.0; 3], "b", "body"),
            make_cylinder(3.0, 7.0, 0.0),
            make_sphere(3.0),
            make_torus(5.0, 1.5),
        ] {
            let defects = find_defects(&shape, HealOptions::default()).unwrap();
            assert!(defects.is_empty(), "unexpected defects: {defects:?}");
            let r = heal(&shape, HealOptions::default()).unwrap();
            assert_eq!(r.shape, shape);
            assert!(r.report.repairs.is_empty());
            assert!(r.report.unrepaired.is_empty());
            assert!(r.report.valid);
        }
    }

    #[test]
    fn detects_and_repairs_all_six_defect_and_repair_kinds() {
        // Use a box with max_tol = 1e-2 so small damage fits cleanly inside max_tol.
        let mut clean = make_box(4.0, 5.0, 6.0, [0.0; 3], "b", "body");
        clean.max_tol = 1e-2;
        let clean_vol = measure(&clean).unwrap().volume;

        // 1. Vertex gap -> fit-vertex
        let vg = displace_vertex(&clean, 0, [1e-3, 0.0, 0.0]);
        assert!(find_defects(&vg, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::VertexGap));
        let r = heal(&vg, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::FitVertex));

        // 2. Duplicate vertex -> merge-vertices
        let incident_e = clean
            .edges
            .iter()
            .position(|e| e.v0 == 0 || e.v1 == 0)
            .unwrap();
        let dv = duplicate_vertex(&clean, 0, &[incident_e]);
        assert!(find_defects(&dv, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::DuplicateVertex));
        let r = heal(&dv, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert_eq!(r.shape.vertices.len(), clean.vertices.len());
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::MergeVertices));

        // 3. Edge gap -> raise-edge-tolerance (+ fit-vertex on ends)
        let eg = shift_edge_curve(&clean, 0, [2e-3, 0.0, 0.0]);
        assert!(find_defects(&eg, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::EdgeGap));
        let r = heal(&eg, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::RaiseEdgeTolerance));
        assert!((measure(&r.shape).unwrap().volume - clean_vol).abs() < 1e-6);

        // 4. Unsewn edge (free edges + duplicate vertices) -> sew-edges
        let unsewn = unsew_edge(&clean, 2);
        assert!(find_defects(&unsewn, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::FreeEdge));
        let r = heal(&unsewn, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert_eq!(r.shape.edges.len(), clean.edges.len());
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::SewEdges));

        // 5. Sliver edge -> merge-sliver-edge
        let e0 = clean.edges[0];
        let se = split_edge(&clean, 0, e0.t0 + 2e-3).unwrap().shape;
        assert!(find_defects(&se, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::SliverEdge));
        let r = heal(&se, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert_eq!(r.shape.edges.len(), clean.edges.len());
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::MergeSliverEdge));

        // 6. Sliver face -> merge-sliver-face (box top face u runs in [-2, 2])
        let sf = split_face(
            &clean,
            4,
            SplitFaceOptions {
                axis: SplitAxis::U,
                at: -2.0 + 2e-3,
            },
        )
        .unwrap()
        .shape;
        assert!(find_defects(&sf, HealOptions::default())
            .unwrap()
            .iter()
            .any(|d| d.kind() == DefectKind::SliverFace));
        let r = heal(&sf, HealOptions::default()).unwrap();
        assert!(r.report.valid);
        assert_eq!(r.shape.faces.len(), clean.faces.len());
        assert!(r
            .report
            .repairs
            .iter()
            .any(|a| a.kind == RepairKind::MergeSliverFace));
        // Idempotent second pass
        let r2 = heal(&r.shape, HealOptions::default()).unwrap();
        assert!(r2.report.repairs.is_empty());
        assert!(r2.report.valid);
    }

    #[test]
    fn gap_over_max_tol_is_unrepaired_and_report_serializes_to_json() {
        let clean = make_box(2.0, 2.0, 2.0, [0.0; 3], "b", "body");
        let wide = shift_edge_curve(&clean, 0, [0.05, 0.0, 0.0]);
        let r = heal(&wide, HealOptions::default()).unwrap();
        assert!(r.report.repairs.is_empty());
        assert!(!r.report.valid);
        assert!(!r.report.unrepaired.is_empty());
        for u in &r.report.unrepaired {
            assert!(u.reason.contains("maxTol"));
        }
        let json = r.report.to_json();
        assert!(json.starts_with("{\"before\":["));
        assert!(json.contains(",\"repairs\":[],\"unrepaired\":["));
        assert!(json.contains(",\"issuesBefore\":["));
        assert!(json.contains(",\"issuesAfter\":["));
        assert!(json.contains(",\"valid\":false,\"notes\":[]}"));

        // Invalid tol rejected
        assert!(heal(&clean, HealOptions { tol: Some(0.0) }).is_err());
        assert!(heal(&clean, HealOptions { tol: Some(f64::NAN) }).is_err());
    }
}
