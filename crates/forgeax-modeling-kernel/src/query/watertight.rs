//! Watertightness and reference-surface coverage checks with exact semantic parity to
//! `packages/modeling/src/watertight.ts` and `packages/modeling/src/watertight-coverage.ts`.
//!
//! Classifies naked (`free`) and shelled-panel outer (`rim`) boundary edges into chains
//! (`trim`, `shut-line`, `clearance`, `open`, or undesigned), measures facing gaps and
//! cross-part seams, attributes T-junctions per part, and optionally checks reference
//! surface coverage with designed-boundary and edge-round exclusion bands.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{add, cross, dot, face_normal, length, newell, scale, sub, Vec3};
use crate::mesh::{EditMesh, FxBuildHasher, FACE_EDGE_ROUND, NONE};
use crate::ops::bevel_full::BevelError;
use crate::ops::region::{region_groups, RegionMode};

use super::deviation::{
    extract_tri_soup, refine_soup, sample_distances, surface_sample_areas, weighted_quantile,
};
use super::quality_report::{fmt_f64, json_escape, parse_json, JsonValue};
use super::shut_lines::{parse_dts_row_json, DtsRow, ShutLineZone, SHELL_WALL_ROLES};
use super::validate_core::{Severity, ValidationIssue};

/// Face flag marking trim-cut cells from surface construction (matches `packages/modeling/src/mesh.ts`).
pub const FACE_SURFACE_TRIM: u8 = 32;

/// Default gap search radius, meters.
pub const DEFAULT_RADIUS: f64 = 0.04;
/// Facing edges this many radii away are reported as beyond-radius info.
const BEYOND: f64 = 1.5;
/// Default shut-line reach, meters.
const SHUT_REACH: f64 = 0.012;
/// Largest spacing of gap samples along an edge, meters.
const SAMPLE: f64 = 0.005;
/// Facing edges: offset lies within 30 degrees of perpendicular to both (`sin(30 deg) = 0.5`).
const FACING: f64 = 0.5;
/// Same-loop edge faces the sample only this many times farther along the loop than across.
const ALONG: f64 = 4.0;
/// Share of a loop's length on `FACE_SURFACE_TRIM` faces that classifies it as a trim loop.
const TRIM_SHARE: f64 = 0.5;
/// Dihedral cosine above which two tagged faces count as one flat panel surface.
const RIM_FLAT: f64 = 0.9;
/// Located elements / coverage regions listed per issue batch.
const MAX_LISTED: usize = 32;

/// Default reference triangle refinement spacing, meters.
const COVERAGE_SPACING: f64 = 0.01;
/// Largest reference sample count budget (~4.5 samples per refined triangle).
const MAX_SAMPLES: usize = 4_000_000;
/// Distance within which a closest skin point lies on a boundary edge, meters.
const ON_EDGE: f64 = 1e-5;
/// Over-tolerance samples within `LINK * spacing` join one uncovered region.
const LINK: f64 = 1.5;
const NEIGHBORS: [i64; 3] = [0, -1, 1];

/// What declares an open boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DesignedBoundary {
    Trim,
    ShutLine,
    Clearance,
    Open,
}

impl DesignedBoundary {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Trim => "trim",
            Self::ShutLine => "shut-line",
            Self::Clearance => "clearance",
            Self::Open => "open",
        }
    }
}

/// Kind of boundary chain: naked edges (`free`) or shelled-panel outer edges (`rim`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ChainKind {
    Free,
    Rim,
}

impl ChainKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Free => "free",
            Self::Rim => "rim",
        }
    }
}

/// Reference surface coverage parameters (the reference `EditMesh` itself is passed to `check_watertight`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CoverageReferenceOptions {
    /// Largest distance from a reference sample to the skin, meters (> 0).
    pub tolerance: f64,
    /// Largest edge of the refined reference triangles, meters (default `0.01`).
    pub spacing: Option<f64>,
}

/// Options for `check_watertight`.
#[derive(Debug, Clone)]
pub struct WatertightOptions {
    /// Geometric tolerance in meters (default `1e-5`).
    pub tolerance: f64,
    /// Gap search radius in meters (default `0.04`).
    pub radius: Option<f64>,
    /// Effective DTS table (`shutLines.table` if present, else `watertight.table`).
    pub table: Vec<DtsRow>,
    /// Shut-line reach in meters (`shutLines.reach`, default `0.012`).
    pub shut_reach: Option<f64>,
    /// Pre-computed T-junction vertices; if `None`, computed automatically from `mesh` and `tolerance`.
    pub t_junctions: Option<Vec<i32>>,
    /// Reference-surface coverage parameters (requires `ref_mesh: Some(...)`).
    pub reference: Option<CoverageReferenceOptions>,
}

impl Default for WatertightOptions {
    fn default() -> Self {
        Self {
            tolerance: 1e-5,
            radius: None,
            table: Vec::new(),
            shut_reach: None,
            t_junctions: None,
            reference: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainPartner {
    pub part: String,
    pub chain: usize,
}

#[derive(Debug, Clone)]
pub struct BoundaryChain {
    pub id: usize,
    pub kind: ChainKind,
    pub part: String,
    pub edges: usize,
    pub length: f64,
    pub closed: bool,
    pub designed: Option<DesignedBoundary>,
    pub gap: Option<f64>,
    pub partner: Option<ChainPartner>,
    pub at: Vec3,
    pub bounds: [Vec3; 2],
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DesignedCounts {
    pub trim: usize,
    pub shut_line: usize,
    pub clearance: usize,
    pub open: usize,
}

#[derive(Debug, Clone, Default)]
pub struct ChainCounts {
    pub designed: DesignedCounts,
    pub undesigned: usize,
    pub undesigned_length: f64,
    pub seams: usize,
    pub holes: usize,
    pub longest: Option<usize>,
    pub widest: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct WatertightPart {
    pub part: String,
    pub free: ChainCounts,
    pub rim: ChainCounts,
    pub t_junctions: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrossPartDesigned {
    ShutLine,
    Clearance,
}

impl CrossPartDesigned {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ShutLine => "shut-line",
            Self::Clearance => "clearance",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CrossPartGap {
    pub min: f64,
    pub median: f64,
    pub max: f64,
}

#[derive(Debug, Clone)]
pub struct CrossPart {
    pub parts: [String; 2],
    pub designed: Option<CrossPartDesigned>,
    pub gap: CrossPartGap,
    pub lengths: [f64; 2],
    pub worst: Vec3,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct InteriorDistances {
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CoveredDistances {
    pub p95: f64,
    pub max: f64,
}

#[derive(Debug, Clone)]
pub struct PartCoveredDistances {
    pub part: Option<String>,
    pub p95: f64,
    pub max: f64,
}

#[derive(Debug, Clone)]
pub struct CoveredSummary {
    pub p95: f64,
    pub max: f64,
    pub parts: Vec<PartCoveredDistances>,
}

#[derive(Debug, Clone)]
pub struct ExcludedBandSummary {
    pub reason: DesignedBoundary,
    pub row: Option<String>,
    pub area: f64,
    pub share: f64,
}

#[derive(Debug, Clone)]
pub struct CoverageReport {
    pub tolerance: f64,
    pub spacing: f64,
    pub samples: usize,
    pub area: f64,
    pub interior: InteriorDistances,
    pub covered: CoveredSummary,
    pub uncovered: f64,
    pub excluded: Vec<ExcludedBandSummary>,
}

#[derive(Debug, Clone)]
pub struct WatertightReport {
    pub radius: f64,
    pub chains: Vec<BoundaryChain>,
    pub parts: Vec<WatertightPart>,
    pub cross_part: Vec<CrossPart>,
    pub coverage: Option<CoverageReport>,
}

#[derive(Debug, Clone)]
pub struct WatertightOutcome {
    pub report: WatertightReport,
    pub issues: Vec<ValidationIssue>,
}

// ---- Spatial Grid & Geometry Helpers ------------------------------------------------------

#[inline]
fn lerp(a: Vec3, d: Vec3, t: f64) -> Vec3 {
    [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t]
}

#[derive(Debug, Clone, Copy)]
struct Segment {
    a: Vec3,
    b: Vec3,
}

#[inline]
fn closest_on(s: Segment, p: Vec3) -> f64 {
    let d = sub(s.b, s.a);
    let span = dot(d, d);
    if span > 0.0 {
        (dot(sub(p, s.a), d) / span).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

#[inline]
fn cell_coord(x: f64, cell: f64) -> i64 {
    (x / cell).floor() as i64
}

/// Uniform grid bucketing segments; lookups visit cells in deterministic order (`[-1, 0, 1]^3`)
/// with stamp deduplication and never iterate the underlying hash map.
struct SegmentGrid {
    cells: HashMap<(i64, i64, i64), Vec<usize>, FxBuildHasher>,
    stamp: Vec<u32>,
    round: u32,
    segments: Vec<Segment>,
    cell: f64,
}

impl SegmentGrid {
    fn new(segments: Vec<Segment>, cell: f64) -> Self {
        let mut cells: HashMap<(i64, i64, i64), Vec<usize>, FxBuildHasher> =
            HashMap::with_hasher(FxBuildHasher);
        for (i, &s) in segments.iter().enumerate() {
            let d = sub(s.b, s.a);
            let pieces = (length(d) / cell).ceil().max(1.0) as usize;
            let pf = pieces as f64;
            for k in 0..pieces {
                let p = lerp(s.a, d, (k as f64) / pf);
                let q = lerp(s.a, d, ((k + 1) as f64) / pf);
                let lo = [
                    cell_coord(p[0].min(q[0]), cell),
                    cell_coord(p[1].min(q[1]), cell),
                    cell_coord(p[2].min(q[2]), cell),
                ];
                let hi = [
                    cell_coord(p[0].max(q[0]), cell),
                    cell_coord(p[1].max(q[1]), cell),
                    cell_coord(p[2].max(q[2]), cell),
                ];
                for x in lo[0]..=hi[0] {
                    for y in lo[1]..=hi[1] {
                        for z in lo[2]..=hi[2] {
                            let list = cells.entry((x, y, z)).or_default();
                            if list.last().copied() != Some(i) {
                                list.push(i);
                            }
                        }
                    }
                }
            }
        }
        let stamp = vec![0u32; segments.len()];
        Self {
            cells,
            stamp,
            round: 0,
            segments,
            cell,
        }
    }

    fn near(&mut self, p: Vec3, mut visit: impl FnMut(usize, Segment)) {
        self.round = self.round.wrapping_add(1);
        if self.round == 0 {
            self.stamp.fill(0);
            self.round = 1;
        }
        let cx = cell_coord(p[0], self.cell);
        let cy = cell_coord(p[1], self.cell);
        let cz = cell_coord(p[2], self.cell);
        for x in (cx - 1)..=(cx + 1) {
            for y in (cy - 1)..=(cy + 1) {
                for z in (cz - 1)..=(cz + 1) {
                    if let Some(list) = self.cells.get(&(x, y, z)) {
                        for &i in list {
                            if self.stamp[i] == self.round {
                                continue;
                            }
                            self.stamp[i] = self.round;
                            visit(i, self.segments[i]);
                        }
                    }
                }
            }
        }
    }
}

fn invalid(expected: impl Into<String>, detail_json: String) -> BevelError {
    BevelError {
        code: "model-invalid-argument",
        message: expected.into(),
        detail_json,
        hint: None,
    }
}

/// Compute T-junction boundary vertices matching `validate.ts:tJunctionVertices`.
pub fn find_t_junction_vertices(mesh: &EditMesh, tolerance: f64) -> Vec<i32> {
    struct OpenEdge {
        a: i32,
        b: i32,
        lo: f64,
        hi: f64,
        reach: f64,
    }
    let mut edges: Vec<OpenEdge> = Vec::new();
    let mut verts: BTreeSet<i32> = BTreeSet::new();
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        if !mesh.is_vertex_alive(a) || !mesh.is_vertex_alive(b) {
            continue;
        }
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        verts.insert(a);
        verts.insert(b);
        let reach = tolerance.max(0.002 * length(sub(pb, pa)));
        edges.push(OpenEdge {
            a,
            b,
            lo: pa[0].min(pb[0]) - reach,
            hi: pa[0].max(pb[0]) + reach,
            reach,
        });
    }
    if edges.is_empty() {
        return Vec::new();
    }
    edges.sort_by(|x, y| x.lo.total_cmp(&y.lo));
    let max_reach = edges.iter().map(|e| e.reach).fold(0.0_f64, f64::max);
    let mut found = Vec::new();
    for v in verts {
        let p = mesh.position(v);
        for edge in &edges {
            if edge.lo > p[0] + max_reach {
                break;
            }
            if edge.hi < p[0] || edge.lo > p[0] || edge.a == v || edge.b == v {
                continue;
            }
            let pa = mesh.position(edge.a);
            let d = sub(mesh.position(edge.b), pa);
            let span = dot(d, d);
            if !(span > 0.0) {
                continue;
            }
            let t = dot(sub(p, pa), d) / span;
            let len = span.sqrt();
            if t * len <= edge.reach || (1.0 - t) * len <= edge.reach {
                continue;
            }
            let q = sub(p, [pa[0] + d[0] * t, pa[1] + d[1] * t, pa[2] + d[2] * t]);
            if length(q) <= edge.reach {
                found.push(v);
                break;
            }
        }
    }
    found
}

/// The part of every face: its first `part:` tag, else its connected component among untagged faces.
fn face_parts(mesh: &EditMesh) -> BTreeMap<i32, String> {
    let tags: Vec<i32> = mesh
        .tag_names
        .iter()
        .enumerate()
        .filter_map(|(i, name)| {
            if name.starts_with("part:") {
                Some(i as i32)
            } else {
                None
            }
        })
        .collect();
    let mut out: BTreeMap<i32, String> = BTreeMap::new();
    let mut untagged: Vec<i32> = Vec::new();
    for f in mesh.faces() {
        if let Some(&t) = tags.iter().find(|&&k| mesh.has_tag(f, k)) {
            out.insert(f, mesh.tag_names[t as usize].clone());
        } else {
            untagged.push(f);
        }
    }
    for (k, group) in region_groups(mesh, &untagged, RegionMode::PerIsland)
        .into_iter()
        .enumerate()
    {
        let name = format!("component:{k}");
        for f in group {
            out.insert(f, name.clone());
        }
    }
    out
}

#[derive(Debug, Clone)]
struct BoundaryEdge {
    edge: i32,
    kind: ChainKind,
    face: i32,
    part: String,
    designed: Option<DesignedBoundary>,
    row_idx: Option<usize>,
    loop_id: usize,
    start: f64,
    from: Vec3,
    to: Vec3,
    chain: usize,
}

#[derive(Debug, Clone, Copy)]
struct DeclaredPair {
    own: i32,
    other: i32,
    designed: CrossPartDesigned,
    min: f64,
    row_idx: usize,
}

fn declared_pairs(mesh: &EditMesh, table: &[DtsRow]) -> Vec<DeclaredPair> {
    let mut out = Vec::new();
    for (row_idx, row) in table.iter().enumerate() {
        let a = mesh.find_tag_index(&row.parts[0]);
        let b = mesh.find_tag_index(&row.parts[1]);
        if a < 0 || b < 0 {
            continue;
        }
        let designed = if row.clearance.is_none() {
            CrossPartDesigned::ShutLine
        } else {
            CrossPartDesigned::Clearance
        };
        let min = row.clearance.map_or(0.0, |c| c.min);
        out.push(DeclaredPair {
            own: a,
            other: b,
            designed,
            min,
            row_idx,
        });
        out.push(DeclaredPair {
            own: b,
            other: a,
            designed,
            min,
            row_idx,
        });
    }
    out
}

fn build_panel_grid(mesh: &EditMesh, tag: i32, reach: f64, rim_only: bool) -> SegmentGrid {
    let mut segments = Vec::new();
    for e in mesh.edges() {
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        let ta = fa != NONE && mesh.has_tag(fa, tag);
        let tb = fb != NONE && mesh.has_tag(fb, tag);
        if !(ta || tb) {
            continue;
        }
        if rim_only && ta && tb && dot(face_normal(mesh, fa), face_normal(mesh, fb)) > RIM_FLAT {
            continue;
        }
        let [va, vb] = mesh.edge_vertices(e);
        segments.push(Segment {
            a: mesh.position(va),
            b: mesh.position(vb),
        });
    }
    SegmentGrid::new(segments, reach)
}

struct EdgeClassifier<'a> {
    mesh: &'a EditMesh,
    declared: &'a [DeclaredPair],
    reach: f64,
    radius: f64,
    open: &'a BTreeSet<i32>,
    grids: BTreeMap<(i32, u64, bool), SegmentGrid>,
}

impl<'a> EdgeClassifier<'a> {
    fn classify(&mut self, edge: i32, face: i32) -> Option<(DesignedBoundary, Option<usize>)> {
        let [va, vb] = self.mesh.edge_vertices(edge);
        let pa = self.mesh.position(va);
        let pb = self.mesh.position(vb);
        let mid = lerp(pa, sub(pb, pa), 0.5);
        for d in self.declared {
            if !self.mesh.has_tag(face, d.own) {
                continue;
            }
            let is_shut = d.designed == CrossPartDesigned::ShutLine;
            let within = if is_shut { self.reach } else { self.radius };
            let key = (d.other, within.to_bits(), is_shut);
            let grid = self
                .grids
                .entry(key)
                .or_insert_with(|| build_panel_grid(self.mesh, d.other, within, is_shut));
            let mut hit = false;
            grid.near(mid, |_, s| {
                if hit {
                    return;
                }
                let t = closest_on(s, mid);
                let q = lerp(s.a, sub(s.b, s.a), t);
                if length(sub(q, mid)) <= within {
                    hit = true;
                }
            });
            if hit {
                let db = match d.designed {
                    CrossPartDesigned::ShutLine => DesignedBoundary::ShutLine,
                    CrossPartDesigned::Clearance => DesignedBoundary::Clearance,
                };
                return Some((db, Some(d.row_idx)));
            }
        }
        if self.open.contains(&edge) {
            Some((DesignedBoundary::Open, None))
        } else {
            None
        }
    }
}

struct WalkedLoop {
    members: Vec<usize>,
    closed: bool,
}

/// Walk boundary edges vertex to vertex into closed loops or open chains between branch vertices,
/// preserving exact JS `Map` insertion order for determinism.
fn walk_loops(mesh: &EditMesh, edges: &mut [BoundaryEdge]) -> Vec<WalkedLoop> {
    let mut vert_order: Vec<i32> = Vec::new();
    let mut at: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for (i, e) in edges.iter().enumerate() {
        for v in mesh.edge_vertices(e.edge) {
            match at.get_mut(&v) {
                Some(list) => list.push(i),
                None => {
                    vert_order.push(v);
                    at.insert(v, vec![i]);
                }
            }
        }
    }
    let mut used = vec![false; edges.len()];
    let mut out: Vec<WalkedLoop> = Vec::new();

    let walk = |first: usize,
                start: i32,
                used: &mut [bool],
                edges: &mut [BoundaryEdge],
                out: &mut Vec<WalkedLoop>| {
        let loop_id = out.len();
        let mut members = Vec::new();
        let mut i = first;
        let mut v = start;
        let mut arc = 0.0_f64;
        loop {
            used[i] = true;
            let [va, vb] = mesh.edge_vertices(edges[i].edge);
            let forward = va == v;
            let from = mesh.position(v);
            v = if forward { vb } else { va };
            let to = mesh.position(v);
            edges[i].loop_id = loop_id;
            edges[i].start = arc;
            edges[i].from = from;
            edges[i].to = to;
            arc += length(sub(to, from));
            members.push(i);
            let next = &at[&v];
            if next.len() != 2 {
                out.push(WalkedLoop {
                    members,
                    closed: false,
                });
                return;
            }
            let Some(&j) = next.iter().find(|&&k| !used[k]) else {
                out.push(WalkedLoop {
                    members,
                    closed: v == start,
                });
                return;
            };
            i = j;
        }
    };

    for &v in &vert_order {
        let list = &at[&v];
        if list.len() != 2 {
            for &i in list {
                if !used[i] {
                    walk(i, v, &mut used, edges, &mut out);
                }
            }
        }
    }
    for i in 0..edges.len() {
        if !used[i] {
            let v0 = mesh.edge_vertices(edges[i].edge)[0];
            walk(i, v0, &mut used, edges, &mut out);
        }
    }
    out
}

fn split_runs(walked: &WalkedLoop, edges: &[BoundaryEdge]) -> Vec<Vec<usize>> {
    let same = |a: usize, b: usize| {
        let ea = &edges[a];
        let eb = &edges[b];
        ea.kind == eb.kind && ea.part == eb.part && ea.designed == eb.designed
    };
    let m = &walked.members;
    if m.is_empty() {
        return Vec::new();
    }
    let mut first = 0usize;
    if walked.closed {
        match (0..m.len()).find(|&k| !same(m[k], m[(k + m.len() - 1) % m.len()])) {
            Some(idx) => first = idx,
            None => return vec![m.clone()],
        }
    }
    let mut out: Vec<Vec<usize>> = Vec::new();
    for k in 0..m.len() {
        let e = m[(first + k) % m.len()];
        if let Some(last) = out.last_mut() {
            if same(*last.last().unwrap(), e) {
                last.push(e);
                continue;
            }
        }
        out.push(vec![e]);
    }
    out
}

fn halfway(group: &[usize], edges: &[BoundaryEdge], total: f64) -> Vec3 {
    let mut left = total * 0.5;
    for &idx in group {
        let e = &edges[idx];
        let d = sub(e.to, e.from);
        let len = length(d);
        if left <= len && len > 0.0 {
            return lerp(e.from, d, left / len);
        }
        left -= len;
    }
    edges[*group.last().unwrap()].to
}

fn canonical_pair(a: &str, b: &str) -> (String, String) {
    if a < b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

fn pair_reasons(
    mesh: &EditMesh,
    declared: &[DeclaredPair],
    part_of: &BTreeMap<i32, String>,
) -> BTreeMap<(String, String), (CrossPartDesigned, f64)> {
    let mut tag_parts: BTreeMap<i32, BTreeSet<String>> = BTreeMap::new();
    for d in declared {
        tag_parts.entry(d.own).or_default();
        tag_parts.entry(d.other).or_default();
    }
    if !tag_parts.is_empty() {
        for (&f, part) in part_of {
            for (&tag, set) in &mut tag_parts {
                if mesh.has_tag(f, tag) {
                    set.insert(part.clone());
                }
            }
        }
    }
    let mut out: BTreeMap<(String, String), (CrossPartDesigned, f64)> = BTreeMap::new();
    for d in declared {
        let Some(set_a) = tag_parts.get(&d.own) else {
            continue;
        };
        let Some(set_b) = tag_parts.get(&d.other) else {
            continue;
        };
        for a in set_a {
            for b in set_b {
                if a == b {
                    continue;
                }
                let key = canonical_pair(a, b);
                if out
                    .get(&key)
                    .is_some_and(|&(kind, _)| kind == CrossPartDesigned::ShutLine)
                {
                    continue;
                }
                out.insert(key, (d.designed, d.min));
            }
        }
    }
    out
}

fn compute_chain_counts(chains: &[&BoundaryChain]) -> ChainCounts {
    let mut designed = DesignedCounts::default();
    let mut undesigned_list: Vec<&BoundaryChain> = Vec::new();
    for &c in chains {
        match c.designed {
            None => undesigned_list.push(c),
            Some(DesignedBoundary::Trim) => designed.trim += 1,
            Some(DesignedBoundary::ShutLine) => designed.shut_line += 1,
            Some(DesignedBoundary::Clearance) => designed.clearance += 1,
            Some(DesignedBoundary::Open) => designed.open += 1,
        }
    }
    let mut longest: Option<(usize, f64)> = None;
    let mut widest: Option<(usize, f64)> = None;
    let mut undesigned_length = 0.0_f64;
    let mut seams = 0usize;
    for &c in &undesigned_list {
        undesigned_length += c.length;
        if longest.map_or(true, |(_, l)| c.length > l) {
            longest = Some((c.id, c.length));
        }
        if let Some(g) = c.gap {
            seams += 1;
            if widest.map_or(true, |(_, w)| g > w) {
                widest = Some((c.id, g));
            }
        }
    }
    ChainCounts {
        designed,
        undesigned: undesigned_list.len(),
        undesigned_length,
        seams,
        holes: undesigned_list.len() - seams,
        longest: longest.map(|(id, _)| id),
        widest: widest.map(|(id, _)| id),
    }
}

// ---- Main Entrypoint: check_watertight ----------------------------------------------------

/// Run watertightness classification (and optional reference coverage when `options.reference`
/// and `ref_mesh` are supplied), matching `watertight.ts:checkWatertight` and
/// `watertight-coverage.ts:checkCoverage`.
pub fn check_watertight(
    mesh: &EditMesh,
    open_edges: &[i32],
    options: &WatertightOptions,
    ref_mesh: Option<&EditMesh>,
) -> Result<WatertightOutcome, BevelError> {
    let radius = options.radius.unwrap_or(DEFAULT_RADIUS);
    if !(radius.is_finite() && radius > 0.0) {
        return Err(invalid(
            "watertight.radius is a positive number of meters",
            format!("{{\"radius\":{}}}", fmt_f64(radius)),
        ));
    }
    let tolerance = options.tolerance;
    let shut_reach = options.shut_reach.unwrap_or(SHUT_REACH);
    let open: BTreeSet<i32> = open_edges.iter().copied().collect();

    let part_of = face_parts(mesh);
    let declared = declared_pairs(mesh, &options.table);
    let mut classifier = EdgeClassifier {
        mesh,
        declared: &declared,
        reach: shut_reach,
        radius,
        open: &open,
        grids: BTreeMap::new(),
    };

    let wall_roles: BTreeSet<i32> = mesh
        .role_names
        .iter()
        .enumerate()
        .filter_map(|(i, name)| {
            if SHELL_WALL_ROLES.contains(&name.as_str()) {
                Some(i as i32)
            } else {
                None
            }
        })
        .collect();
    let is_wall = |f: i32| wall_roles.contains(&mesh.f_role[f as usize]);

    let mut free: Vec<BoundaryEdge> = Vec::new();
    for e in mesh.edges() {
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        let entry = if fa == NONE || fb == NONE {
            if fa != fb {
                Some((ChainKind::Free, if fa == NONE { fb } else { fa }))
            } else {
                None
            }
        } else if is_wall(fa) != is_wall(fb) && part_of.get(&fa) == part_of.get(&fb) {
            Some((ChainKind::Rim, if is_wall(fa) { fb } else { fa }))
        } else {
            None
        };
        if let Some((kind, face)) = entry {
            let class = classifier.classify(e, face);
            let part = part_of.get(&face).cloned().unwrap_or_default();
            free.push(BoundaryEdge {
                edge: e,
                kind,
                face,
                part,
                designed: class.map(|(d, _)| d),
                row_idx: class.and_then(|(_, r)| r),
                loop_id: 0,
                start: 0.0,
                from: [0.0; 3],
                to: [0.0; 3],
                chain: 0,
            });
        }
    }

    let walked = walk_loops(mesh, &mut free);
    let loop_length: Vec<f64> = walked
        .iter()
        .map(|l| {
            let last = &free[*l.members.last().unwrap()];
            last.start + length(sub(last.to, last.from))
        })
        .collect();

    // Trim loop classification: a loop is a trim loop when `FACE_SURFACE_TRIM` faces own
    // at least `TRIM_SHARE` of its length.
    for (k, l) in walked.iter().enumerate() {
        let trimmed: f64 = l
            .members
            .iter()
            .map(|&idx| {
                let e = &free[idx];
                if (mesh.f_flags[e.face as usize] & FACE_SURFACE_TRIM) != 0 {
                    length(sub(e.to, e.from))
                } else {
                    0.0
                }
            })
            .sum();
        if trimmed >= TRIM_SHARE * loop_length[k] {
            for &idx in &l.members {
                free[idx].designed = Some(DesignedBoundary::Trim);
            }
        }
    }

    let mut groups: Vec<Vec<usize>> = Vec::new();
    for l in &walked {
        groups.extend(split_runs(l, &free));
    }
    for (k, group) in groups.iter().enumerate() {
        for &idx in group {
            free[idx].chain = k;
        }
    }

    let segments: Vec<Segment> = free.iter().map(|e| Segment { a: e.from, b: e.to }).collect();
    let mut grid = SegmentGrid::new(segments, BEYOND * radius);

    struct FacingSample {
        gap: f64,
        at: Vec3,
        first: bool,
        weight: f64,
    }
    let mut facing: BTreeMap<(String, String), Vec<FacingSample>> = BTreeMap::new();
    let mut beyond: BTreeMap<usize, f64> = BTreeMap::new();

    let mut chains: Vec<BoundaryChain> = Vec::with_capacity(groups.len());
    for (id, group) in groups.iter().enumerate() {
        let mut best: Option<(f64, usize)> = None;
        let mut total = 0.0_f64;
        let first_e = &free[group[0]];
        let mut lo = first_e.from;
        let mut hi = lo;
        for &own in group {
            let e_from = free[own].from;
            let e_to = free[own].to;
            let e_start = free[own].start;
            let e_loop = free[own].loop_id;
            let d = sub(e_to, e_from);
            let len = length(d);
            total += len;
            for p in [e_from, e_to] {
                for j in 0..3 {
                    lo[j] = lo[j].min(p[j]);
                    hi[j] = hi[j].max(p[j]);
                }
            }
            if !(len > 0.0) {
                continue;
            }
            let t = [d[0] / len, d[1] / len, d[2] / len];
            let pieces = (len / SAMPLE).ceil().max(1.0) as usize;
            let closed = walked[e_loop].closed;
            let around = loop_length[e_loop];
            let samples_2p = 2 * pieces;
            let weight = len / ((samples_2p + 1) as f64);

            for s in 0..=samples_2p {
                let u = (s as f64) / (samples_2p as f64);
                let p = lerp(e_from, d, u);
                let arc = e_start + u * len;
                let mut nearest: Option<(f64, usize)> = None;
                grid.near(p, |i, seg| {
                    if i == own {
                        return;
                    }
                    let v = closest_on(seg, p);
                    let q = lerp(seg.a, sub(seg.b, seg.a), v);
                    let gap = length(sub(q, p));
                    if gap > BEYOND * radius || nearest.is_some_and(|(ng, _)| gap >= ng) {
                        return;
                    }
                    if gap > tolerance {
                        let across = sub(q, p);
                        let along = sub(seg.b, seg.a);
                        if dot(across, t).abs() > FACING * gap
                            || dot(across, along).abs() > FACING * gap * length(along)
                        {
                            return;
                        }
                    }
                    let o = &free[i];
                    if o.loop_id == e_loop {
                        let along = (o.start + v * length(sub(o.to, o.from)) - arc).abs();
                        let dist_along = if closed {
                            along.min(around - along)
                        } else {
                            along
                        };
                        if dist_along <= ALONG * gap + tolerance {
                            return;
                        }
                    }
                    nearest = Some((gap, i));
                });
                let Some((ngap, nidx)) = nearest else {
                    continue;
                };
                if ngap > radius {
                    let prev = beyond.get(&id).copied().unwrap_or(ngap);
                    beyond.insert(id, prev.min(ngap));
                    continue;
                }
                if best.map_or(true, |(bg, _)| ngap > bg) {
                    best = Some((ngap, nidx));
                }
                let e_part = &free[own].part;
                let other_part = &free[nidx].part;
                if other_part == e_part {
                    continue;
                }
                let key = canonical_pair(e_part, other_part);
                facing.entry(key).or_default().push(FacingSample {
                    gap: ngap,
                    at: p,
                    first: e_part < other_part,
                    weight,
                });
            }
        }
        let first = &free[group[0]];
        let chain_closed =
            walked[first.loop_id].closed && group.len() == walked[first.loop_id].members.len();
        chains.push(BoundaryChain {
            id,
            kind: first.kind,
            part: first.part.clone(),
            edges: group.len(),
            length: total,
            closed: chain_closed,
            designed: first.designed,
            gap: best.map(|(g, _)| g),
            partner: best.map(|(_, idx)| ChainPartner {
                part: free[idx].part.clone(),
                chain: free[idx].chain,
            }),
            at: halfway(group, &free, total),
            bounds: [lo, hi],
        });
    }

    let reasons = pair_reasons(mesh, &declared, &part_of);
    let mut cross_part: Vec<CrossPart> = Vec::with_capacity(facing.len());
    for ((pa, pb), samples) in facing {
        let mut gaps: Vec<f64> = samples.iter().map(|s| s.gap).collect();
        gaps.sort_by(|a, b| a.total_cmp(b));
        let mut worst = &samples[0];
        for s in &samples[1..] {
            if s.gap > worst.gap {
                worst = s;
            }
        }
        let len_a: f64 = samples
            .iter()
            .filter(|s| s.first)
            .map(|s| s.weight)
            .sum();
        let len_b: f64 = samples
            .iter()
            .filter(|s| !s.first)
            .map(|s| s.weight)
            .sum();
        let designed = reasons.get(&(pa.clone(), pb.clone())).map(|&(d, _)| d);
        cross_part.push(CrossPart {
            parts: [pa, pb],
            designed,
            gap: CrossPartGap {
                min: gaps[0],
                median: gaps[(gaps.len() - 1) >> 1],
                max: *gaps.last().unwrap(),
            },
            lengths: [len_a, len_b],
            worst: worst.at,
        });
    }

    // Build issues matching `watertight.ts` lines 586-639.
    let mut issues: Vec<ValidationIssue> = Vec::new();
    for c in &chains {
        let check = match c.kind {
            ChainKind::Free => "free-chain",
            ChainKind::Rim => "rim-chain",
        };
        if c.designed.is_some() {
            issues.push(ValidationIssue {
                code: "mesh-open",
                severity: Severity::Info,
                detail_json: fmt_chain_issue_detail(c, check, None, None),
            });
        } else {
            let repair = if c.partner.is_none() { "fill" } else { "sew" };
            let pair_info = c.partner.as_ref().and_then(|p| {
                if p.part == c.part {
                    None
                } else {
                    let key = canonical_pair(&c.part, &p.part);
                    let reason = reasons.get(&key).map(|&(d, _)| d);
                    Some((key, reason))
                }
            });
            issues.push(ValidationIssue {
                code: "mesh-open",
                severity: Severity::Error,
                detail_json: fmt_chain_issue_detail(c, check, Some(repair), pair_info.as_ref()),
            });
        }
    }

    for x in &cross_part {
        let key = canonical_pair(&x.parts[0], &x.parts[1]);
        let min = reasons.get(&key).map_or(0.0, |&(_, m)| m);
        let clear = x.designed != Some(CrossPartDesigned::Clearance) || x.gap.min >= min;
        let severity = if x.designed.is_none() || !clear {
            Severity::Error
        } else {
            Severity::Info
        };
        issues.push(ValidationIssue {
            code: "mesh-open",
            severity,
            detail_json: fmt_cross_part_issue_detail(
                x,
                if x.designed == Some(CrossPartDesigned::Clearance) {
                    Some(min)
                } else {
                    None
                },
            ),
        });
    }

    for (&chain_id, &distance) in &beyond {
        if chains[chain_id].partner.is_none() {
            let detail = format!(
                "{{\"check\":\"beyond-radius\",\"chain\":{chain_id},\"part\":{},\"distance\":{},\"radius\":{}}}",
                json_escape(&chains[chain_id].part),
                fmt_f64(distance),
                fmt_f64(radius),
            );
            issues.push(ValidationIssue {
                code: "mesh-open",
                severity: Severity::Info,
                detail_json: detail,
            });
        }
    }

    // T-junction attribution per part.
    let computed_tj: Vec<i32>;
    let t_junctions: &[i32] = match &options.t_junctions {
        Some(list) => list.as_slice(),
        None => {
            computed_tj = find_t_junction_vertices(mesh, tolerance);
            &computed_tj
        }
    };
    let mut vertex_part: BTreeMap<i32, String> = BTreeMap::new();
    for e in &free {
        if e.kind == ChainKind::Free {
            for v in mesh.edge_vertices(e.edge) {
                vertex_part.entry(v).or_insert_with(|| e.part.clone());
            }
        }
    }
    let mut t_part: BTreeMap<String, Vec<i32>> = BTreeMap::new();
    for &v in t_junctions {
        if let Some(part) = vertex_part.get(&v) {
            t_part.entry(part.clone()).or_default().push(v);
        }
    }
    for (part, verts) in &t_part {
        let listed: Vec<String> = verts
            .iter()
            .take(MAX_LISTED)
            .map(|v| v.to_string())
            .collect();
        let detail = format!(
            "{{\"part\":{},\"count\":{},\"vertices\":[{}]}}",
            json_escape(part),
            verts.len(),
            listed.join(","),
        );
        issues.push(ValidationIssue {
            code: "t-junction",
            severity: Severity::Error,
            detail_json: detail,
        });
    }

    let mut part_names: BTreeSet<String> = BTreeSet::new();
    for c in &chains {
        part_names.insert(c.part.clone());
    }
    for p in t_part.keys() {
        part_names.insert(p.clone());
    }
    let parts: Vec<WatertightPart> = part_names
        .into_iter()
        .map(|part| {
            let free_chains: Vec<&BoundaryChain> = chains
                .iter()
                .filter(|c| c.part == part && c.kind == ChainKind::Free)
                .collect();
            let rim_chains: Vec<&BoundaryChain> = chains
                .iter()
                .filter(|c| c.part == part && c.kind == ChainKind::Rim)
                .collect();
            WatertightPart {
                free: compute_chain_counts(&free_chains),
                rim: compute_chain_counts(&rim_chains),
                t_junctions: t_part.get(&part).map_or(0, Vec::len),
                part,
            }
        })
        .collect();

    let Some(ref_opts) = options.reference else {
        return Ok(WatertightOutcome {
            report: WatertightReport {
                radius,
                chains,
                parts,
                cross_part,
                coverage: None,
            },
            issues,
        });
    };

    let skin: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|&f| !is_wall(f))
        .collect();
    let cov = check_coverage_inner(
        mesh,
        &skin,
        &part_of,
        &free,
        &options.table,
        &chains,
        radius,
        ref_opts,
        ref_mesh,
    )?;
    issues.extend(cov.issues);
    Ok(WatertightOutcome {
        report: WatertightReport {
            radius,
            chains,
            parts,
            cross_part,
            coverage: Some(cov.report),
        },
        issues,
    })
}

// ---- Reference Coverage (watertight-coverage.ts) ------------------------------------------

struct CoverageOutcome {
    report: CoverageReport,
    issues: Vec<ValidationIssue>,
}

fn gap_top(row: &DtsRow) -> f64 {
    let zone_hi = row.zone.unwrap_or(ShutLineZone::A).limits().gap[1];
    let lim_hi = row
        .limits
        .as_ref()
        .and_then(|l| l.gap)
        .map_or(0.0, |g| g[1]);
    let exc_hi = row
        .exception
        .as_ref()
        .and_then(|e| e.limits.gap)
        .map_or(0.0, |g| g[1]);
    zone_hi.max(lim_hi).max(exc_hi)
}

struct BoundaryIndex<'a> {
    cells: HashMap<(i64, i64, i64), Vec<usize>, FxBuildHasher>,
    normals: BTreeMap<usize, Vec3>,
    stamp: Vec<u32>,
    round: u32,
    edges: &'a [BoundaryEdge],
    cell: f64,
}

impl<'a> BoundaryIndex<'a> {
    fn new(edges: &'a [BoundaryEdge], cell: f64) -> Self {
        let mut cells: HashMap<(i64, i64, i64), Vec<usize>, FxBuildHasher> =
            HashMap::with_hasher(FxBuildHasher);
        for (i, e) in edges.iter().enumerate() {
            let d = sub(e.to, e.from);
            let pieces = (length(d) / cell).ceil().max(1.0) as usize;
            let pf = pieces as f64;
            let mut seen: BTreeSet<(i64, i64, i64)> = BTreeSet::new();
            for k in 0..=pieces {
                let p = lerp(e.from, d, (k as f64) / pf);
                let key = (
                    cell_coord(p[0], cell),
                    cell_coord(p[1], cell),
                    cell_coord(p[2], cell),
                );
                if seen.insert(key) {
                    cells.entry(key).or_default().push(i);
                }
            }
        }
        Self {
            cells,
            normals: BTreeMap::new(),
            stamp: vec![0u32; edges.len()],
            round: 0,
            edges,
            cell,
        }
    }

    fn nearest(&mut self, p: Vec3, within: f64) -> Option<(usize, Vec3, f64)> {
        self.round = self.round.wrapping_add(1);
        if self.round == 0 {
            self.stamp.fill(0);
            self.round = 1;
        }
        let cx = cell_coord(p[0], self.cell);
        let cy = cell_coord(p[1], self.cell);
        let cz = cell_coord(p[2], self.cell);
        let mut best: Option<(usize, Vec3, f64)> = None;
        for x in (cx - 1)..=(cx + 1) {
            for y in (cy - 1)..=(cy + 1) {
                for z in (cz - 1)..=(cz + 1) {
                    let Some(list) = self.cells.get(&(x, y, z)) else {
                        continue;
                    };
                    for &i in list {
                        if self.stamp[i] == self.round {
                            continue;
                        }
                        self.stamp[i] = self.round;
                        let e = &self.edges[i];
                        let d = sub(e.to, e.from);
                        let span = dot(d, d);
                        let t = if span > 0.0 {
                            (dot(sub(p, e.from), d) / span).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let at = lerp(e.from, d, t);
                        let dist = length(sub(p, at));
                        if dist > within {
                            continue;
                        }
                        let better = match best {
                            None => true,
                            Some((bi, _, bd)) => dist < bd || (dist == bd && i < bi),
                        };
                        if better {
                            best = Some((i, at, dist));
                        }
                    }
                }
            }
        }
        best
    }

    fn outward(&mut self, mesh: &EditMesh, i: usize) -> Vec3 {
        if let Some(&n) = self.normals.get(&i) {
            return n;
        }
        let e = &self.edges[i];
        let ring: Vec<Vec3> = mesh
            .face_vertices(e.face)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let across = cross(sub(e.to, e.from), newell(&ring));
        let inv_len = if ring.is_empty() {
            0.0
        } else {
            1.0 / (ring.len() as f64)
        };
        let mut centre = [0.0; 3];
        for p in &ring {
            centre[0] += p[0];
            centre[1] += p[1];
            centre[2] += p[2];
        }
        centre = scale(centre, inv_len);
        let mid = [
            (e.from[0] + e.to[0]) * 0.5,
            (e.from[1] + e.to[1]) * 0.5,
            (e.from[2] + e.to[2]) * 0.5,
        ];
        let len = length(across);
        let sign = if dot(across, sub(mid, centre)) < 0.0 {
            -1.0
        } else {
            1.0
        };
        let out = if len > 0.0 {
            scale(across, sign / len)
        } else {
            [0.0; 3]
        };
        self.normals.insert(i, out);
        out
    }
}

struct RoundWidths<'a> {
    width: BTreeMap<i32, f64>,
    mesh: &'a EditMesh,
    part_of: &'a BTreeMap<i32, String>,
    radius: f64,
}

impl<'a> RoundWidths<'a> {
    fn new(mesh: &'a EditMesh, part_of: &'a BTreeMap<i32, String>, radius: f64) -> Self {
        Self {
            width: BTreeMap::new(),
            mesh,
            part_of,
            radius,
        }
    }

    #[inline]
    fn is_round(&self, f: i32) -> bool {
        (self.mesh.f_flags[f as usize] & FACE_EDGE_ROUND) != 0
    }

    fn of(&mut self, f: i32, boundary: &mut BoundaryIndex<'_>) -> f64 {
        if !self.is_round(f) {
            return 0.0;
        }
        if let Some(&known) = self.width.get(&f) {
            return known;
        }
        let part = self.part_of.get(&f);
        let mut region = vec![f];
        let mut inside: BTreeSet<i32> = BTreeSet::new();
        inside.insert(f);
        let mut k = 0usize;
        while k < region.len() {
            let cur = region[k];
            k += 1;
            for h in self.mesh.face_halves(cur) {
                let g = self.mesh.h_face[(h ^ 1) as usize];
                if g < 0
                    || inside.contains(&g)
                    || !self.is_round(g)
                    || self.part_of.get(&g) != part
                {
                    continue;
                }
                inside.insert(g);
                region.push(g);
            }
        }
        let mut verts: BTreeSet<i32> = BTreeSet::new();
        for &rf in &region {
            for v in self.mesh.face_vertices(rf) {
                verts.insert(v);
            }
        }
        let mut w = 0.0_f64;
        for v in verts {
            if let Some((_, _, dist)) = boundary.nearest(self.mesh.position(v), self.radius) {
                if dist > w {
                    w = dist;
                }
            }
        }
        for &g in &region {
            self.width.insert(g, w);
        }
        w
    }
}

/// Link over-tolerance samples within `LINK * spacing` into connected regions, sorted with
/// uncovered regions first, then largest area first, then lowest first sample index.
fn coverage_regions(
    samples_flat: &[f64],
    distance: &[f64],
    weight: &[f64],
    excluded: &[i32],
    tolerance: f64,
    spacing: f64,
) -> Vec<Vec<usize>> {
    let n = distance.len();
    let mut over: Vec<usize> = Vec::new();
    for i in 0..n {
        if distance[i] > tolerance {
            over.push(i);
        }
    }
    if over.is_empty() {
        return Vec::new();
    }
    let mut parent: Vec<usize> = (0..over.len()).collect();
    let find = |mut k: usize, parent: &mut [usize]| -> usize {
        while parent[k] != k {
            parent[k] = parent[parent[k]];
            k = parent[k];
        }
        k
    };
    let link = LINK * spacing;
    let mut cells: HashMap<(i64, i64, i64), Vec<Vec<usize>>, FxBuildHasher> =
        HashMap::with_hasher(FxBuildHasher);

    let pt = |i: usize| -> Vec3 {
        let o = i * 3;
        [samples_flat[o], samples_flat[o + 1], samples_flat[o + 2]]
    };

    for (k, &i) in over.iter().enumerate() {
        let p = pt(i);
        let cx = cell_coord(p[0], link);
        let cy = cell_coord(p[1], link);
        let cz = cell_coord(p[2], link);
        let mut root = k;
        for dx in NEIGHBORS {
            for dy in NEIGHBORS {
                for dz in NEIGHBORS {
                    let Some(bucket) = cells.get(&(cx + dx, cy + dy, cz + dz)) else {
                        continue;
                    };
                    for members in bucket {
                        let other = find(members[0], &mut parent);
                        if root == other {
                            continue;
                        }
                        for &m in members {
                            if !(length(sub(pt(over[m]), p)) <= link) {
                                continue;
                            }
                            let prev = root;
                            root = root.min(other);
                            parent[prev.max(other)] = root;
                            break;
                        }
                    }
                }
            }
        }
        let bucket = cells.entry((cx, cy, cz)).or_default();
        let mut found_slot = None;
        for (slot, list) in bucket.iter().enumerate() {
            if find(list[0], &mut parent) == root {
                found_slot = Some(slot);
                break;
            }
        }
        if let Some(slot) = found_slot {
            bucket[slot].push(k);
        } else {
            bucket.push(vec![k]);
        }
    }

    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (k, &i) in over.iter().enumerate() {
        let r = find(k, &mut parent);
        groups.entry(r).or_default().push(i);
    }

    let mut regions: Vec<(bool, f64, usize, Vec<usize>)> = groups
        .into_values()
        .map(|g| {
            let is_open = g.iter().any(|&i| excluded[i] < 0);
            let sz: f64 = g.iter().map(|&i| weight[i]).sum();
            let first = g[0];
            (is_open, sz, first, g)
        })
        .collect();
    regions.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.total_cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    regions.into_iter().map(|(_, _, _, g)| g).collect()
}

#[allow(clippy::too_many_arguments)]
fn check_coverage_inner(
    mesh: &EditMesh,
    skin: &[i32],
    part_of: &BTreeMap<i32, String>,
    edges: &[BoundaryEdge],
    table: &[DtsRow],
    chains: &[BoundaryChain],
    radius: f64,
    reference: CoverageReferenceOptions,
    ref_mesh: Option<&EditMesh>,
) -> Result<CoverageOutcome, BevelError> {
    let tolerance = reference.tolerance;
    let spacing = reference.spacing.unwrap_or(COVERAGE_SPACING);
    for (name, value) in [("tolerance", tolerance), ("spacing", spacing)] {
        if !(value.is_finite() && value > 0.0) {
            return Err(invalid(
                format!("watertight.reference.{name} is a positive number of meters"),
                format!("{{\"{name}\":{}}}", fmt_f64(value)),
            ));
        }
    }
    let Some(ref_mesh) = ref_mesh else {
        return Err(invalid(
            "watertight.reference.surface is required",
            "{}".to_string(),
        ));
    };

    // 1. Extract and budget-check reference soup, then refine.
    let ref_soup = extract_tri_soup(ref_mesh, None);
    let mut refined_tris: f64 = 0.0;
    for t in 0..(ref_soup.tris.len() / 3) {
        let mut longest = 0.0_f64;
        for k in 0..3 {
            let ia = (ref_soup.tris[t * 3 + k] as usize) * 3;
            let ib = (ref_soup.tris[t * 3 + ((k + 1) % 3)] as usize) * 3;
            let a = [ref_soup.pos[ia], ref_soup.pos[ia + 1], ref_soup.pos[ia + 2]];
            let b = [ref_soup.pos[ib], ref_soup.pos[ib + 1], ref_soup.pos[ib + 2]];
            longest = longest.max(length(sub(b, a)));
        }
        let n = (longest / spacing).ceil().max(1.0);
        refined_tris += n * n;
    }
    if refined_tris * 4.5 > (MAX_SAMPLES as f64) {
        return Err(BevelError {
            code: "model-work-budget",
            message: format!("at most {MAX_SAMPLES} reference samples"),
            detail_json: format!("{{\"spacing\":{}}}", fmt_f64(spacing)),
            hint: Some("raise watertight.reference.spacing".to_string()),
        });
    }
    let (ref_pos, ref_tris) = refine_soup(&ref_soup.pos, &ref_soup.tris, spacing);

    // 2. Build model skin soup + BVH and sample distances.
    let model = extract_tri_soup(mesh, Some(skin));
    let model_bvh = TriSoupBvh::build(&model.pos, &model.tris, None);
    let (samples_flat, weights) = surface_sample_areas(&ref_pos, &ref_tris);
    let sampled = sample_distances(&samples_flat, &model.pos, &model.tris, &model_bvh);
    let n = weights.len();
    let distance: Vec<f64> = sampled
        .iter()
        .map(|s| {
            if s.dist.is_nan() {
                f64::INFINITY
            } else {
                s.dist
            }
        })
        .collect();

    // 3. Classify exclusion bands per sample.
    let mut boundary = BoundaryIndex::new(edges, radius);
    let mut widths = RoundWidths::new(mesh, part_of, radius);
    let mut bands: Vec<(DesignedBoundary, Option<String>)> = Vec::new();
    let mut band_of: BTreeMap<(u8, String), usize> = BTreeMap::new();
    let mut get_band = |reason: DesignedBoundary, row: Option<&str>| -> usize {
        let key = (reason as u8, row.unwrap_or("").to_string());
        if let Some(&b) = band_of.get(&key) {
            return b;
        }
        let b = bands.len();
        bands.push((reason, row.map(String::from)));
        band_of.insert(key, b);
        b
    };

    let mut excluded = vec![-1i32; n];
    for i in 0..n {
        let tri = sampled[i].tri;
        if tri == u32::MAX {
            continue;
        }
        let f = model.face_of_tri[tri as usize];
        let q = sampled[i].point;
        let w = widths.of(f, &mut boundary);
        let Some((edge_idx, hit_at, _)) = boundary.nearest(q, w + ON_EDGE) else {
            continue;
        };
        let e = &edges[edge_idx];
        let Some(designed) = e.designed else {
            continue;
        };
        let s = [
            samples_flat[i * 3],
            samples_flat[i * 3 + 1],
            samples_flat[i * 3 + 2],
        ];
        let excused = match designed {
            DesignedBoundary::ShutLine => {
                let top = e.row_idx.map_or(0.0, |ri| gap_top(&table[ri]));
                length(sub(s, hit_at)) <= top + w
            }
            DesignedBoundary::Clearance => length(sub(s, hit_at)) <= radius + w,
            DesignedBoundary::Trim | DesignedBoundary::Open => {
                let [lo, hi] = chains[e.chain].bounds;
                let center = scale(add(lo, hi), 0.5);
                let d = sub(s, hit_at);
                let run = sub(e.to, e.from);
                let run_len = length(run);
                let along = if run_len > 0.0 {
                    dot(d, run) / run_len
                } else {
                    0.0
                };
                let across = dot(d, boundary.outward(mesh, edge_idx));
                let off = (dot(d, d) - across * across - along * along)
                    .max(0.0)
                    .sqrt();
                across >= -w
                    && (across >= off || off <= tolerance + w)
                    && length(sub(s, center)) <= length(sub(hi, center)) + tolerance + w
            }
        };
        if excused {
            let row_id = e.row_idx.map(|ri| table[ri].id.as_str());
            excluded[i] = get_band(designed, row_id) as i32;
        }
    }

    // 4. Accumulate areas and interior/covered/uncovered statistics.
    let mut area = 0.0_f64;
    let mut uncovered = 0.0_f64;
    let mut band_area = vec![0.0_f64; bands.len()];
    let mut interior: Vec<usize> = Vec::new();
    for i in 0..n {
        let w = weights[i];
        area += w;
        let b = excluded[i];
        if b >= 0 {
            band_area[b as usize] += w;
        } else {
            if w > 0.0 {
                interior.push(i);
            }
            if distance[i] > tolerance {
                uncovered += w;
            }
        }
    }
    interior.sort_by(|&a, &b| distance[a].total_cmp(&distance[b]).then_with(|| a.cmp(&b)));

    // 5. Cluster over-tolerance samples into uncovered regions -> `mesh-open` issues.
    let regions = coverage_regions(&samples_flat, &distance, &weights, &excluded, tolerance, spacing);
    let mut issues: Vec<ValidationIssue> = Vec::new();
    for members in regions.into_iter().take(MAX_LISTED) {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        let mut at_sum = [0.0; 3];
        let mut total = 0.0_f64;
        let mut open = 0.0_f64;
        let mut worst = members[0];
        let mut share: BTreeMap<usize, f64> = BTreeMap::new();

        for &i in &members {
            let p = [
                samples_flat[i * 3],
                samples_flat[i * 3 + 1],
                samples_flat[i * 3 + 2],
            ];
            let w = weights[i];
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
                at_sum[k] += p[k] * w;
            }
            total += w;
            let b = excluded[i];
            if b < 0 {
                open += w;
                if distance[i] > distance[worst] || excluded[worst] >= 0 {
                    worst = i;
                }
            } else {
                *share.entry(b as usize).or_insert(0.0) += w;
            }
        }
        let centroid = if total > 0.0 {
            [at_sum[0] / total, at_sum[1] / total, at_sum[2] / total]
        } else {
            [
                samples_flat[worst * 3],
                samples_flat[worst * 3 + 1],
                samples_flat[worst * 3 + 2],
            ]
        };
        let worst_tri = sampled[worst].tri;
        let part_opt: Option<&str> = if worst_tri == u32::MAX {
            None
        } else {
            part_of
                .get(&model.face_of_tri[worst_tri as usize])
                .map(String::as_str)
        };
        let excluded_json: Vec<String> = share
            .iter()
            .map(|(&b, &a)| {
                let (reason, ref row) = bands[b];
                let sh = if total > 0.0 { a / total } else { 0.0 };
                fmt_excluded_band(reason, row.as_deref(), a, sh)
            })
            .collect();

        let mut detail = format!(
            "{{\"check\":\"uncovered\",\"area\":{},\"maxDistance\":{},\"at\":{},\"bounds\":[{},{}],\"part\":{},\"excluded\":[{}]",
            fmt_f64(total),
            if distance[worst].is_finite() {
                fmt_f64(distance[worst])
            } else {
                "null".to_string()
            },
            fmt_vec3(centroid),
            fmt_vec3(lo),
            fmt_vec3(hi),
            match part_opt {
                Some(p) => json_escape(p),
                None => "null".to_string(),
            },
            excluded_json.join(","),
        );
        let severity = if open > 0.0 {
            detail.push_str(&format!(",\"uncovered\":{}", fmt_f64(open)));
            Severity::Error
        } else {
            Severity::Info
        };
        detail.push('}');
        issues.push(ValidationIssue {
            code: "mesh-open",
            severity,
            detail_json: detail,
        });
    }

    // 6. Quantiles over interior and covered samples (reusing `deviation::weighted_quantile`).
    let quantile_of = |indices: &[usize], q: f64| -> f64 {
        if indices.is_empty() {
            return 0.0;
        }
        let vals: Vec<f64> = indices.iter().map(|&i| distance[i]).collect();
        let wts: Vec<f64> = indices.iter().map(|&i| weights[i]).collect();
        weighted_quantile(&vals, &wts, q)
    };
    let max_of = |indices: &[usize]| -> f64 {
        indices.last().map_or(0.0, |&i| distance[i])
    };

    let within: Vec<usize> = interior
        .iter()
        .copied()
        .filter(|&i| distance[i] <= tolerance)
        .collect();
    let mut by_part: BTreeMap<Option<String>, Vec<usize>> = BTreeMap::new();
    for &i in &within {
        let tri = sampled[i].tri;
        let part = if tri == u32::MAX {
            None
        } else {
            part_of.get(&model.face_of_tri[tri as usize]).cloned()
        };
        by_part.entry(part).or_default().push(i);
    }
    let mut covered_parts: Vec<PartCoveredDistances> = by_part
        .into_iter()
        .map(|(part, order)| PartCoveredDistances {
            part,
            p95: quantile_of(&order, 0.95),
            max: max_of(&order),
        })
        .collect();
    covered_parts.sort_by(|a, b| {
        a.part
            .as_deref()
            .unwrap_or("null")
            .cmp(b.part.as_deref().unwrap_or("null"))
    });

    let excluded_summary: Vec<ExcludedBandSummary> = bands
        .into_iter()
        .enumerate()
        .map(|(k, (reason, row))| ExcludedBandSummary {
            reason,
            row,
            area: band_area[k],
            share: if area > 0.0 { band_area[k] / area } else { 0.0 },
        })
        .collect();

    Ok(CoverageOutcome {
        report: CoverageReport {
            tolerance,
            spacing,
            samples: n,
            area,
            interior: InteriorDistances {
                p50: quantile_of(&interior, 0.5),
                p95: quantile_of(&interior, 0.95),
                max: max_of(&interior),
            },
            covered: CoveredSummary {
                p95: quantile_of(&within, 0.95),
                max: max_of(&within),
                parts: covered_parts,
            },
            uncovered,
            excluded: excluded_summary,
        },
        issues,
    })
}

// ---- JSON Serialization & Parsing ---------------------------------------------------------

fn fmt_vec3(v: Vec3) -> String {
    format!("[{},{},{}]", fmt_f64(v[0]), fmt_f64(v[1]), fmt_f64(v[2]))
}

fn fmt_chain_fields(c: &BoundaryChain) -> Vec<String> {
    let mut fields = Vec::with_capacity(12);
    fields.push(format!("\"id\":{}", c.id));
    fields.push(format!("\"kind\":{}", json_escape(c.kind.as_str())));
    fields.push(format!("\"part\":{}", json_escape(&c.part)));
    fields.push(format!("\"edges\":{}", c.edges));
    fields.push(format!("\"length\":{}", fmt_f64(c.length)));
    fields.push(format!(
        "\"closed\":{}",
        if c.closed { "true" } else { "false" }
    ));
    if let Some(d) = c.designed {
        fields.push(format!("\"designed\":{}", json_escape(d.as_str())));
    }
    fields.push(format!(
        "\"gap\":{}",
        match c.gap {
            Some(g) => fmt_f64(g),
            None => "null".to_string(),
        }
    ));
    fields.push(format!(
        "\"partner\":{}",
        match &c.partner {
            Some(p) => format!("{{\"part\":{},\"chain\":{}}}", json_escape(&p.part), p.chain),
            None => "null".to_string(),
        }
    ));
    fields.push(format!("\"at\":{}", fmt_vec3(c.at)));
    fields.push(format!(
        "\"bounds\":[{},{}]",
        fmt_vec3(c.bounds[0]),
        fmt_vec3(c.bounds[1]),
    ));
    fields
}

fn fmt_chain_json(c: &BoundaryChain) -> String {
    format!("{{{}}}", fmt_chain_fields(c).join(","))
}

fn fmt_chain_issue_detail(
    c: &BoundaryChain,
    check: &str,
    repair: Option<&str>,
    pair: Option<&((String, String), Option<CrossPartDesigned>)>,
) -> String {
    let mut fields = Vec::with_capacity(15);
    fields.push(format!("\"check\":{}", json_escape(check)));
    fields.extend(fmt_chain_fields(c));
    if let Some(r) = repair {
        fields.push(format!("\"repair\":{}", json_escape(r)));
    }
    if let Some(((pa, pb), reason)) = pair {
        let mut pfields = vec![format!(
            "\"parts\":[{},{}]",
            json_escape(pa),
            json_escape(pb)
        )];
        if let Some(d) = reason {
            pfields.push(format!("\"designed\":{}", json_escape(d.as_str())));
        }
        fields.push(format!("\"pair\":{{{}}}", pfields.join(",")));
    }
    format!("{{{}}}", fields.join(","))
}

fn fmt_cross_part_fields(x: &CrossPart) -> Vec<String> {
    let mut fields = Vec::with_capacity(6);
    fields.push(format!(
        "\"parts\":[{},{}]",
        json_escape(&x.parts[0]),
        json_escape(&x.parts[1]),
    ));
    if let Some(d) = x.designed {
        fields.push(format!("\"designed\":{}", json_escape(d.as_str())));
    }
    fields.push(format!(
        "\"gap\":{{\"min\":{},\"median\":{},\"max\":{}}}",
        fmt_f64(x.gap.min),
        fmt_f64(x.gap.median),
        fmt_f64(x.gap.max),
    ));
    fields.push(format!(
        "\"lengths\":[{},{}]",
        fmt_f64(x.lengths[0]),
        fmt_f64(x.lengths[1]),
    ));
    fields.push(format!("\"worst\":{}", fmt_vec3(x.worst)));
    fields
}

fn fmt_cross_part_json(x: &CrossPart) -> String {
    format!("{{{}}}", fmt_cross_part_fields(x).join(","))
}

fn fmt_cross_part_issue_detail(x: &CrossPart, clearance_min: Option<f64>) -> String {
    let mut fields = vec!["\"check\":\"cross-part\"".to_string()];
    fields.extend(fmt_cross_part_fields(x));
    if let Some(m) = clearance_min {
        fields.push(format!("\"min\":{}", fmt_f64(m)));
    }
    format!("{{{}}}", fields.join(","))
}

fn fmt_chain_counts(c: &ChainCounts) -> String {
    let opt_usize = |v: Option<usize>| match v {
        Some(n) => n.to_string(),
        None => "null".to_string(),
    };
    format!(
        "{{\"designed\":{{\"trim\":{},\"shut-line\":{},\"clearance\":{},\"open\":{}}},\"undesigned\":{},\"undesignedLength\":{},\"seams\":{},\"holes\":{},\"longest\":{},\"widest\":{}}}",
        c.designed.trim,
        c.designed.shut_line,
        c.designed.clearance,
        c.designed.open,
        c.undesigned,
        fmt_f64(c.undesigned_length),
        c.seams,
        c.holes,
        opt_usize(c.longest),
        opt_usize(c.widest),
    )
}

fn fmt_excluded_band(reason: DesignedBoundary, row: Option<&str>, area: f64, share: f64) -> String {
    let mut fields = vec![format!("\"reason\":{}", json_escape(reason.as_str()))];
    if let Some(r) = row {
        fields.push(format!("\"row\":{}", json_escape(r)));
    }
    fields.push(format!("\"area\":{}", fmt_f64(area)));
    fields.push(format!("\"share\":{}", fmt_f64(share)));
    format!("{{{}}}", fields.join(","))
}

impl CoverageReport {
    pub fn to_json(&self) -> String {
        let parts_json: Vec<String> = self
            .covered
            .parts
            .iter()
            .map(|p| {
                format!(
                    "{{\"part\":{},\"p95\":{},\"max\":{}}}",
                    match &p.part {
                        Some(s) => json_escape(s),
                        None => "null".to_string(),
                    },
                    fmt_f64(p.p95),
                    fmt_f64(p.max),
                )
            })
            .collect();
        let excluded_json: Vec<String> = self
            .excluded
            .iter()
            .map(|e| fmt_excluded_band(e.reason, e.row.as_deref(), e.area, e.share))
            .collect();
        format!(
            "{{\"tolerance\":{},\"spacing\":{},\"samples\":{},\"area\":{},\"interior\":{{\"p50\":{},\"p95\":{},\"max\":{}}},\"covered\":{{\"p95\":{},\"max\":{},\"parts\":[{}]}},\"uncovered\":{},\"excluded\":[{}]}}",
            fmt_f64(self.tolerance),
            fmt_f64(self.spacing),
            self.samples,
            fmt_f64(self.area),
            fmt_f64(self.interior.p50),
            fmt_f64(self.interior.p95),
            fmt_f64(self.interior.max),
            fmt_f64(self.covered.p95),
            fmt_f64(self.covered.max),
            parts_json.join(","),
            fmt_f64(self.uncovered),
            excluded_json.join(","),
        )
    }
}

impl WatertightReport {
    /// Serialize to the exact TS `WatertightReport` JSON schema.
    pub fn to_json(&self) -> String {
        let chains: Vec<String> = self.chains.iter().map(fmt_chain_json).collect();
        let parts: Vec<String> = self
            .parts
            .iter()
            .map(|p| {
                format!(
                    "{{\"part\":{},\"free\":{},\"rim\":{},\"tJunctions\":{}}}",
                    json_escape(&p.part),
                    fmt_chain_counts(&p.free),
                    fmt_chain_counts(&p.rim),
                    p.t_junctions,
                )
            })
            .collect();
        let cross: Vec<String> = self.cross_part.iter().map(fmt_cross_part_json).collect();
        let mut out = format!(
            "{{\"radius\":{},\"chains\":[{}],\"parts\":[{}],\"crossPart\":[{}]",
            fmt_f64(self.radius),
            chains.join(","),
            parts.join(","),
            cross.join(","),
        );
        if let Some(cov) = &self.coverage {
            out.push_str(&format!(",\"coverage\":{}", cov.to_json()));
        }
        out.push('}');
        out
    }
}

impl WatertightOutcome {
    /// Serialize `{ report, issues }` matching the exact TS `WatertightReport` + `ValidationIssue[]` schemas.
    pub fn to_json(&self) -> String {
        let issues: Vec<String> = self
            .issues
            .iter()
            .map(|i| {
                format!(
                    "{{\"code\":{},\"severity\":{},\"detail\":{}}}",
                    json_escape(i.code),
                    json_escape(i.severity.as_str()),
                    i.detail_json,
                )
            })
            .collect();
        format!(
            "{{\"report\":{},\"issues\":[{}]}}",
            self.report.to_json(),
            issues.join(","),
        )
    }
}

impl WatertightOptions {
    /// Decode `WatertightOptions` from JSON for C-ABI / WASM wiring.
    pub fn from_json(input: &str) -> Result<Self, BevelError> {
        let trimmed = input.trim();
        if trimmed.is_empty() {
            return Ok(Self::default());
        }
        let root = parse_json(trimmed).map_err(|e| invalid(e, "{}".to_string()))?;
        let mut opts = Self::default();
        if let Some(v) = root.get("tolerance").and_then(JsonValue::as_f64) {
            opts.tolerance = v;
        }
        if let Some(v) = root.get("radius") {
            if !matches!(v, JsonValue::Null) {
                opts.radius = Some(v.as_f64().unwrap_or(f64::NAN));
            }
        }
        if let Some(v) = root.get("shutReach").or_else(|| root.get("shut_reach")) {
            if !matches!(v, JsonValue::Null) {
                opts.shut_reach = v.as_f64();
            }
        }
        if let Some(JsonValue::Array(items)) = root.get("table") {
            let mut rows = Vec::with_capacity(items.len());
            for item in items {
                rows.push(parse_dts_row_json(item)?);
            }
            opts.table = rows;
        }
        if let Some(JsonValue::Array(items)) = root
            .get("tJunctions")
            .or_else(|| root.get("t_junctions"))
        {
            let mut verts = Vec::with_capacity(items.len());
            for item in items {
                if let Some(v) = item.as_f64() {
                    verts.push(v as i32);
                }
            }
            opts.t_junctions = Some(verts);
        }
        if let Some(ref_val) = root.get("reference") {
            if !matches!(ref_val, JsonValue::Null) {
                let tol = ref_val
                    .get("tolerance")
                    .and_then(JsonValue::as_f64)
                    .unwrap_or(f64::NAN);
                let spacing = ref_val
                    .get("spacing")
                    .and_then(|v| {
                        if matches!(v, JsonValue::Null) {
                            None
                        } else {
                            Some(v.as_f64().unwrap_or(f64::NAN))
                        }
                    });
                opts.reference = Some(CoverageReferenceOptions {
                    tolerance: tol,
                    spacing,
                });
            }
        }
        Ok(opts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::query::shut_lines::DtsClearance;

    fn make_box(lo: Vec3, hi: Vec3, skip_top: bool) -> EditMesh {
        let mut mesh = EditMesh::new();
        let mut v = [0i32; 8];
        for i in 0..8 {
            v[i] = mesh
                .add_vertex(
                    if (i & 1) != 0 { hi[0] } else { lo[0] },
                    if (i & 2) != 0 { hi[1] } else { lo[1] },
                    if (i & 4) != 0 { hi[2] } else { lo[2] },
                )
                .unwrap();
        }
        let quads: [[usize; 4]; 6] = [
            [0, 2, 3, 1], // -z
            [4, 5, 7, 6], // +z (top)
            [0, 1, 5, 4], // -y
            [2, 6, 7, 3], // +y
            [0, 4, 6, 2], // -x
            [1, 3, 7, 5], // +x
        ];
        for (idx, [a, b, c, d]) in quads.into_iter().enumerate() {
            if skip_top && idx == 1 {
                continue;
            }
            mesh.add_face(&[v[a], v[b], v[c], v[d]], 0).unwrap();
        }
        mesh
    }

    fn add_grid_plane(
        mesh: &mut EditMesh,
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        z: f64,
        nx: usize,
        ny: usize,
        tags: &[&str],
    ) -> Vec<i32> {
        let tag_ids: Vec<i32> = tags.iter().map(|t| mesh.tag_index(t, true)).collect();
        let mut grid = vec![vec![0i32; ny + 1]; nx + 1];
        for i in 0..=nx {
            let x = x0 + (x1 - x0) * (i as f64) / (nx as f64);
            for j in 0..=ny {
                let y = y0 + (y1 - y0) * (j as f64) / (ny as f64);
                grid[i][j] = mesh.add_vertex(x, y, z).unwrap();
            }
        }
        let mut faces = Vec::with_capacity(nx * ny);
        for i in 0..nx {
            for j in 0..ny {
                let f = mesh
                    .add_face(
                        &[grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]],
                        0,
                    )
                    .unwrap();
                for &tid in &tag_ids {
                    mesh.add_tag(f, tid);
                }
                faces.push(f);
            }
        }
        faces
    }

    #[test]
    fn closed_box_passes_with_no_chains_or_issues() {
        let mesh = make_box([0.0, 0.0, 0.0], [0.2, 0.2, 0.2], false);
        let out = check_watertight(&mesh, &[], &WatertightOptions::default(), None).unwrap();
        assert!(out.report.chains.is_empty());
        assert!(out.report.parts.is_empty());
        assert!(out.report.cross_part.is_empty());
        assert!(out.issues.is_empty());
    }

    #[test]
    fn open_box_and_lifted_lid_report_open_loop_and_partner_gap() {
        // Open box without lid: single hole chain, partner = None, repair = "fill".
        let open_box = make_box([0.0, 0.0, 0.0], [0.2, 0.2, 0.2], true);
        let out_open =
            check_watertight(&open_box, &[], &WatertightOptions::default(), None).unwrap();
        assert_eq!(out_open.report.chains.len(), 1);
        let c = &out_open.report.chains[0];
        assert_eq!(c.kind, ChainKind::Free);
        assert!(c.closed);
        assert!((c.length - 0.8).abs() < 1e-6);
        assert!(c.designed.is_none());
        assert!(c.partner.is_none());
        assert!(c.gap.is_none());
        assert_eq!(out_open.issues.len(), 1);
        assert_eq!(out_open.issues[0].severity, Severity::Error);
        assert!(out_open.issues[0].detail_json.contains("\"repair\":\"fill\""));

        // Add lifted lid 50 um above the open box: 2 chains facing each other across 50 um gap.
        let mut with_lid = make_box([0.0, 0.0, 0.0], [0.2, 0.2, 0.2], true);
        let lift = 50e-6;
        let l0 = with_lid.add_vertex(0.0, 0.0, 0.2 + lift).unwrap();
        let l1 = with_lid.add_vertex(0.2, 0.0, 0.2 + lift).unwrap();
        let l2 = with_lid.add_vertex(0.2, 0.2, 0.2 + lift).unwrap();
        let l3 = with_lid.add_vertex(0.0, 0.2, 0.2 + lift).unwrap();
        with_lid.add_face(&[l0, l1, l2, l3], 0).unwrap();

        let out_lid =
            check_watertight(&with_lid, &[], &WatertightOptions::default(), None).unwrap();
        assert_eq!(out_lid.report.chains.len(), 2);
        for ch in &out_lid.report.chains {
            let g = ch.gap.expect("partner gap");
            assert!(g > 45e-6 && g < 55e-6);
            assert!(ch.partner.is_some());
        }
        assert_eq!(out_lid.report.cross_part.len(), 1);
        let errors: Vec<&ValidationIssue> = out_lid
            .issues
            .iter()
            .filter(|i| i.code == "mesh-open" && i.severity == Severity::Error)
            .collect();
        assert_eq!(errors.len(), 3); // 2 free-chains + 1 cross-part
        let json = out_lid.to_json();
        assert!(json.contains("\"crossPart\""));
        assert!(json.contains("\"repair\":\"sew\""));
    }

    #[test]
    fn trim_flag_and_shut_line_classify_designed_chains() {
        // Trim-flagged open box rim becomes designed: "trim" (info, not error).
        let mut trimmed = make_box([0.0, 0.0, 0.0], [0.2, 0.2, 0.2], true);
        for f in trimmed.faces() {
            trimmed.f_flags[f as usize] |= FACE_SURFACE_TRIM;
        }
        let out_trim =
            check_watertight(&trimmed, &[], &WatertightOptions::default(), None).unwrap();
        assert_eq!(out_trim.report.chains.len(), 1);
        assert_eq!(
            out_trim.report.chains[0].designed,
            Some(DesignedBoundary::Trim)
        );
        assert!(out_trim.issues.iter().all(|i| i.severity == Severity::Info));

        // Two separated panels with DTS shut-line row classify facing edges as "shut-line".
        let mut panels = EditMesh::new();
        let gap = 0.0035;
        add_grid_plane(
            &mut panels,
            -0.1,
            -gap * 0.5,
            -0.05,
            0.05,
            0.0,
            4,
            4,
            &["part:a", "skin:a"],
        );
        add_grid_plane(
            &mut panels,
            gap * 0.5,
            0.1,
            -0.05,
            0.05,
            0.0,
            4,
            4,
            &["part:b", "skin:b"],
        );
        // Mark outer perimeter edges (not the x = +-gap/2 seam) as open.
        let open_edges: Vec<i32> = panels
            .edges()
            .into_iter()
            .filter(|&e| {
                if !panels.is_boundary_edge(e) {
                    return false;
                }
                let [va, vb] = panels.edge_vertices(e);
                let pa = panels.position(va);
                let pb = panels.position(vb);
                let mx = (pa[0] + pb[0]) * 0.5;
                mx.abs() > 0.01
            })
            .collect();
        let dts_row = DtsRow {
            id: "D01".to_string(),
            parts: ["skin:a".to_string(), "skin:b".to_string()],
            zone: None,
            limits: None,
            mirror: None,
            break_ref: None,
            exception: None,
            clearance: None,
        };
        let opts = WatertightOptions {
            table: vec![dts_row],
            ..Default::default()
        };
        let out = check_watertight(&panels, &open_edges, &opts, None).unwrap();
        let shut: Vec<&BoundaryChain> = out
            .report
            .chains
            .iter()
            .filter(|c| c.designed == Some(DesignedBoundary::ShutLine))
            .collect();
        assert_eq!(shut.len(), 2);
        assert!(out.report.chains.iter().all(|c| c.designed.is_some()));
        assert_eq!(out.report.cross_part.len(), 1);
        assert_eq!(
            out.report.cross_part[0].designed,
            Some(CrossPartDesigned::ShutLine)
        );
        assert!(out.issues.iter().all(|i| i.severity == Severity::Info));

        // Clearance row that violates min distance produces error on cross-part.
        let tight_row = DtsRow {
            id: "C01".to_string(),
            parts: ["skin:a".to_string(), "skin:b".to_string()],
            zone: None,
            limits: None,
            mirror: None,
            break_ref: None,
            exception: None,
            clearance: Some(DtsClearance { min: 0.01 }),
        };
        let out_tight = check_watertight(
            &panels,
            &open_edges,
            &WatertightOptions {
                table: vec![tight_row],
                ..Default::default()
            },
            None,
        )
        .unwrap();
        let cross_err = out_tight
            .issues
            .iter()
            .find(|i| i.detail_json.contains("\"check\":\"cross-part\""))
            .unwrap();
        assert_eq!(cross_err.severity, Severity::Error);
    }

    #[test]
    fn reference_coverage_passes_covered_skin_and_flags_deleted_hole() {
        let mut reference = EditMesh::new();
        add_grid_plane(&mut reference, -0.1, 0.1, -0.05, 0.05, 0.0, 2, 2, &[]);

        let build_skin = |delete_hole: bool| -> (EditMesh, Vec<i32>) {
            let mut m = EditMesh::new();
            let gap = 0.0035;
            let fa = add_grid_plane(
                &mut m,
                -0.1,
                -gap * 0.5,
                -0.05,
                0.05,
                0.0,
                10,
                10,
                &["part:a", "skin:a"],
            );
            add_grid_plane(
                &mut m,
                gap * 0.5,
                0.1,
                -0.05,
                0.05,
                0.0,
                10,
                10,
                &["part:b", "skin:b"],
            );
            if delete_hole {
                // Delete a 40 x 20 mm patch inside part:a.
                for f in fa {
                    let verts = m.face_vertices(f);
                    let mut cx = 0.0;
                    let mut cy = 0.0;
                    for &v in &verts {
                        let p = m.position(v);
                        cx += p[0];
                        cy += p[1];
                    }
                    cx /= verts.len() as f64;
                    cy /= verts.len() as f64;
                    if cx >= -0.07 && cx <= -0.03 && cy >= -0.01 && cy <= 0.01 {
                        m.remove_face(f);
                    }
                }
            }
            let outer_edges: Vec<i32> = m
                .edges()
                .into_iter()
                .filter(|&e| {
                    if !m.is_boundary_edge(e) {
                        return false;
                    }
                    let [va, vb] = m.edge_vertices(e);
                    let pa = m.position(va);
                    let pb = m.position(vb);
                    let mx = (pa[0] + pb[0]) * 0.5;
                    let my = (pa[1] + pb[1]) * 0.5;
                    mx < -0.099 || mx > 0.099 || my < -0.049 || my > 0.049
                })
                .collect();
            (m, outer_edges)
        };

        let table = vec![DtsRow {
            id: "D01".to_string(),
            parts: ["skin:a".to_string(), "skin:b".to_string()],
            zone: None,
            limits: None,
            mirror: None,
            break_ref: None,
            exception: None,
            clearance: None,
        }];
        let opts = WatertightOptions {
            table,
            reference: Some(CoverageReferenceOptions {
                tolerance: 0.003,
                spacing: None,
            }),
            ..Default::default()
        };

        // Complete skin passes with 0 uncovered area.
        let (skin_ok, outer_ok) = build_skin(false);
        let res_ok = check_watertight(&skin_ok, &outer_ok, &opts, Some(&reference)).unwrap();
        let cov_ok = res_ok.report.coverage.as_ref().unwrap();
        assert!((cov_ok.area - 0.02).abs() < 1e-6);
        assert_eq!(cov_ok.uncovered, 0.0);
        assert!(cov_ok.interior.max < 1e-9);
        assert!(res_ok
            .issues
            .iter()
            .all(|i| i.severity != Severity::Error));

        // Skin with deleted 40 x 20 mm hole reports one uncovered error region on part:a.
        let (skin_hole, outer_hole) = build_skin(true);
        let res_hole = check_watertight(&skin_hole, &outer_hole, &opts, Some(&reference)).unwrap();
        let cov_hole = res_hole.report.coverage.as_ref().unwrap();
        assert!(cov_hole.uncovered > 0.0002);
        let uncov_errors: Vec<&ValidationIssue> = res_hole
            .issues
            .iter()
            .filter(|i| {
                i.code == "mesh-open"
                    && i.severity == Severity::Error
                    && i.detail_json.contains("\"check\":\"uncovered\"")
            })
            .collect();
        assert_eq!(uncov_errors.len(), 1);
        assert!(uncov_errors[0].detail_json.contains("\"part\":\"part:a\""));
        let json = res_hole.to_json();
        assert!(json.contains("\"coverage\""));
        assert!(json.contains("\"uncovered\""));
    }

    #[test]
    fn invalid_radius_or_reference_tolerance_returns_error() {
        let mesh = make_box([0.0, 0.0, 0.0], [0.2, 0.2, 0.2], false);
        let err_r = check_watertight(
            &mesh,
            &[],
            &WatertightOptions {
                radius: Some(0.0),
                ..Default::default()
            },
            None,
        )
        .unwrap_err();
        assert_eq!(err_r.code, "model-invalid-argument");

        for tol in [0.0, -0.001, f64::NAN] {
            let err_t = check_watertight(
                &mesh,
                &[],
                &WatertightOptions {
                    reference: Some(CoverageReferenceOptions {
                        tolerance: tol,
                        spacing: None,
                    }),
                    ..Default::default()
                },
                Some(&mesh),
            )
            .unwrap_err();
            assert_eq!(err_t.code, "model-invalid-argument");
        }
    }

    #[test]
    fn t_junction_attribution_beyond_radius_and_rim_chains() {
        // 1. T-junction attribution per part.
        let mut tj_mesh = EditMesh::new();
        let tb = tj_mesh.tag_index("part:base", true);
        let tt = tj_mesh.tag_index("part:top", true);
        let b0 = tj_mesh.add_vertex(0.0, 0.0, 0.0).unwrap();
        let b1 = tj_mesh.add_vertex(2.0, 0.0, 0.0).unwrap();
        let b2 = tj_mesh.add_vertex(2.0, 1.0, 0.0).unwrap();
        let b3 = tj_mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let fb = tj_mesh.add_face(&[b0, b1, b2, b3], 0).unwrap();
        tj_mesh.add_tag(fb, tb);
        let t0 = tj_mesh.add_vertex(0.0, 1.0, 0.0).unwrap();
        let t1 = tj_mesh.add_vertex(1.0, 1.0, 0.0).unwrap();
        let t2 = tj_mesh.add_vertex(2.0, 1.0, 0.0).unwrap();
        let t3 = tj_mesh.add_vertex(2.0, 2.0, 0.0).unwrap();
        let t4 = tj_mesh.add_vertex(0.0, 2.0, 0.0).unwrap();
        let ft = tj_mesh.add_face(&[t0, t1, t2, t3, t4], 0).unwrap();
        tj_mesh.add_tag(ft, tt);
        let all_boundary: Vec<i32> = tj_mesh
            .edges()
            .into_iter()
            .filter(|&e| tj_mesh.is_boundary_edge(e))
            .collect();
        let out_tj = check_watertight(
            &tj_mesh,
            &all_boundary,
            &WatertightOptions::default(),
            None,
        )
        .unwrap();
        let tj_issues: Vec<&ValidationIssue> = out_tj
            .issues
            .iter()
            .filter(|i| i.code == "t-junction")
            .collect();
        assert_eq!(tj_issues.len(), 1);
        assert_eq!(tj_issues[0].severity, Severity::Error);
        assert!(tj_issues[0].detail_json.contains("\"part\":\"part:top\""));
        assert_eq!(
            out_tj
                .report
                .parts
                .iter()
                .find(|p| p.part == "part:top")
                .unwrap()
                .t_junctions,
            1
        );

        // 2. Beyond-radius info at 45 mm gap (default radius 40 mm, BEYOND = 1.5 => 60 mm).
        let mut far_panels = EditMesh::new();
        let gap = 0.045;
        add_grid_plane(
            &mut far_panels,
            -0.1 - gap * 0.5,
            -gap * 0.5,
            -0.05,
            0.05,
            0.0,
            2,
            2,
            &["part:a"],
        );
        add_grid_plane(
            &mut far_panels,
            gap * 0.5,
            0.1 + gap * 0.5,
            -0.05,
            0.05,
            0.0,
            2,
            2,
            &["part:b"],
        );
        let open_far: Vec<i32> = far_panels
            .edges()
            .into_iter()
            .filter(|&e| {
                if !far_panels.is_boundary_edge(e) {
                    return false;
                }
                let [va, vb] = far_panels.edge_vertices(e);
                let mx = (far_panels.position(va)[0] + far_panels.position(vb)[0]) * 0.5;
                mx.abs() > 0.03
            })
            .collect();
        let out_near =
            check_watertight(&far_panels, &open_far, &WatertightOptions::default(), None).unwrap();
        assert!(out_near.report.cross_part.is_empty());
        let beyond: Vec<&ValidationIssue> = out_near
            .issues
            .iter()
            .filter(|i| i.detail_json.contains("\"check\":\"beyond-radius\""))
            .collect();
        assert_eq!(beyond.len(), 2);
        assert!(beyond.iter().all(|i| i.severity == Severity::Info));

        // 3. Shelled panel rim chains (`ChainKind::Rim`).
        let mut shelled = make_box([0.0, 0.0, 0.0], [0.1, 0.1, 0.003], false);
        let rim_role = shelled.name_index_role("rim");
        let inner_role = shelled.name_index_role("inner");
        let tp = shelled.tag_index("part:panel", true);
        for f in shelled.faces() {
            shelled.add_tag(f, tp);
            let n = face_normal(&shelled, f);
            if n[2] < -0.5 {
                shelled.f_role[f as usize] = inner_role;
            } else if n[2].abs() < 0.5 {
                shelled.f_role[f as usize] = rim_role;
            }
        }
        let out_rim =
            check_watertight(&shelled, &[], &WatertightOptions::default(), None).unwrap();
        assert_eq!(out_rim.report.chains.len(), 1);
        assert_eq!(out_rim.report.chains[0].kind, ChainKind::Rim);
        assert_eq!(out_rim.report.parts[0].rim.undesigned, 1);

        // 4. JSON options decoder round-trip.
        let parsed = WatertightOptions::from_json(
            r#"{"tolerance":1e-5,"radius":0.05,"reference":{"tolerance":0.003,"spacing":0.01}}"#,
        )
        .unwrap();
        assert_eq!(parsed.radius, Some(0.05));
        assert_eq!(parsed.reference.unwrap().tolerance, 0.003);
    }
}
