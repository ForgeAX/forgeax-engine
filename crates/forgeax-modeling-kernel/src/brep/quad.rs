//! Exact B-Rep quadrangulator (`quadrangulate`), matching `@forgeax/engine-modeling`'s
//! `src/brep/quad.ts` verbatim.
//!
//! Dispatches each B-Rep face across structured quad patches (bilinear 4-line planes, circular
//! disks, parametric grid patches with cone pole collapse), iso-quadric O-grid layouts
//! (`quad_iso_quadric`), rectilinear tensor lattices (`quad_rect`), structured triangle/hexagon/
//! rounded-rectangle patches (`quad_tri`), and trimmed Blossom-Quad / row-front / split-3 layouts
//! (`quad_trimmed`), emitting directly into an [`EditMesh`] with shared edge sampling, crease
//! flagging, face labels/roles, and fail-closed Laplacian vertex relaxation.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::curves::curve_span_length;
use crate::brep::faces::{face_loops, grid_of, GridFace, GridSide};
use crate::brep::quad_counts::{
    opposing_edge_pairs, solve_row_counts, thin_wall_edges, CountSolveOptions, CountSolveResult,
    RingConstraint, THIN_MIN_ROWS,
};
use crate::brep::quad_iso_quadric::{
    iso_far_edges, iso_hole_raises, iso_opposing_edge_pairs, iso_outer_balance, iso_quadric_face,
    IsoHost, IsoLimits, IsoStep,
};
use crate::brep::quad_rect::{
    analyze_rect, plan_rects, rect_quads, settle_rect, ParityRing, RectFace, RectHost, RectPlan,
    RectPlans, SettleHost,
};
use crate::brep::quad_tri::{
    hex_quads, quad_lattice, round_rect_arc_edges, round_rect_pairs, round_rect_quads, tri_quads,
    tri_raises, PatchHost, RoundHost, TriHost,
};
use crate::brep::quad_trimmed::{
    quadrangulate_trimmed, TrimmedQuadFallback, TrimmedQuadOptions,
};
use crate::brep::structure::structure_error;
use crate::brep::surfaces::surface_point;
use crate::brep::tessellate::{
    append_edge_samples, flag_creases, mesh_vertex, sample_mesh_edge, stamp_face_names,
    EdgeSampleMesh,
};
use crate::brep::tessellate_trimmed::TrimRing;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Edge, Frame, Surface,
};
use crate::brep::vec::{add3, cross3, dist3, dot3, len3, scale3, sub3, P2, P3, PI, TWO_PI};
use crate::mesh::EditMesh;
use crate::ops::bevel_full::BevelError;
use crate::quad::quality::{
    diagonal_jacobian as scaled_jacobian_fn, mesh_diagonal, quad_topology, ScaledJacobianSummary,
};

pub use crate::quad::quality::diagonal_jacobian as scaled_jacobian;

/// Provenance tag of an input [`BrepShape`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QuadSource {
    #[default]
    Analytic,
    Boolean,
    Cut,
    Trim,
    Merge,
}

impl QuadSource {
    /// Exact kebab-case provenance tag matching `QuadSource` in `src/brep/quad.ts`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Analytic => "analytic",
            Self::Boolean => "boolean",
            Self::Cut => "cut",
            Self::Trim => "trim",
            Self::Merge => "merge",
        }
    }
}

/// Strategy for trimmed planar faces (faces with holes or non-grid outer loops).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TrimmedMode {
    /// Strict Blossom-Quad pairing (default).
    #[default]
    Blossom,
    /// Opt-in best effort: folded quads are split where possible and the rest kept.
    BlossomPenalty,
    /// Opt-in: pair as many convex triangles as possible and emit leftover triangles as triangles.
    QuadDominant,
    /// Opt-in: peel one boundary row before matching, then relax single-face owned vertices.
    BlossomRow,
    /// Fail trimmed faces closed with `trimmed-loop`.
    Reject,
}

impl TrimmedMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blossom => "blossom",
            Self::BlossomPenalty => "blossom-penalty",
            Self::QuadDominant => "quad-dominant",
            Self::BlossomRow => "blossom-row",
            Self::Reject => "reject",
        }
    }
}

/// Options controlling [`quadrangulate`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QuadOptions {
    /// Target quad edge length, in metres.
    pub size: f64,
    /// Edges whose adjacent face normals differ by more than this, in radians, are `EDGE_SHARP`
    /// (default `pi / 6`).
    pub crease: Option<f64>,
    /// Provenance of the shape (default `QuadSource::Analytic`).
    pub source: QuadSource,
    /// Trimmed planar face strategy (default `TrimmedMode::Blossom`).
    pub trimmed: TrimmedMode,
    /// Opt-in: trimmed faces on a developable quadric or holed plane are meshed in the developed
    /// plane with boundary rows and structured blocks. Off by default.
    pub iso_quadric: bool,
    /// Opt-in, trimmed faces only: fallback when a face has no perfect matching (`Split3`).
    pub fallback: Option<TrimmedQuadFallback>,
    /// Opt-in, `TrimmedMode::QuadDominant` only: pairs below scaled Jacobian 0.3 stay two triangles.
    pub dominant_sj_floor: bool,
}

impl QuadOptions {
    /// Create default options targeting quad edge length `size`.
    pub const fn new(size: f64) -> Self {
        Self {
            size,
            crease: None,
            source: QuadSource::Analytic,
            trimmed: TrimmedMode::Blossom,
            iso_quadric: false,
            fallback: None,
            dominant_sj_floor: false,
        }
    }
}

impl Default for QuadOptions {
    fn default() -> Self {
        Self::new(1.0)
    }
}

/// Quality of one trimmed planar or iso-quadric face.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FaceQuality {
    pub face: usize,
    pub min_sj: f64,
    pub folded_pairs: usize,
    pub unresolved: usize,
    pub quads: usize,
    pub triangles: usize,
    /// Row-front mode only: rings kept as boundary (thin web).
    pub row_skipped: usize,
    /// Row-front mode only: whether the interior fell back to quad-dominant.
    pub fallback: bool,
    /// Boundary-row quads (the first `row_quads` quads of the face).
    pub row_quads: usize,
    /// True when the split-3 fallback produced this face's interior quads.
    pub split3: bool,
}

/// Whole-mesh quality and topology report produced by [`quadrangulate`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct QuadReport {
    pub faces: usize,
    pub quads: usize,
    /// Triangle faces (quad-dominant leftovers or pole/apex fans); not included in `scaled_jacobian`.
    pub triangles: usize,
    pub degenerate: usize,
    pub scaled_jacobian: ScaledJacobianSummary,
    pub open_edges: usize,
    pub non_manifold_edges: usize,
    pub singularities: usize,
}

/// Successful output of [`quadrangulate`].
#[derive(Clone)]
pub struct QuadResult {
    pub mesh: EditMesh,
    /// Mesh face id ranges emitted by each source B-Rep face, in face order (`[lo, hi)`).
    pub face_ranges: Vec<[i32; 2]>,
    pub report: QuadReport,
    /// Per trimmed / iso-quadric face quality rows; empty when none were emitted.
    pub face_quality: Vec<FaceQuality>,
    /// Curved-edge count multiplier that produced this layout: `1`, or the split-3 retry density (`4`).
    pub curved_density: usize,
}

impl std::fmt::Debug for QuadResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QuadResult")
            .field("vertices", &self.mesh.vertex_count())
            .field("faces", &self.mesh.face_count())
            .field("face_ranges", &self.face_ranges)
            .field("report", &self.report)
            .field("face_quality", &self.face_quality)
            .field("curved_density", &self.curved_density)
            .finish()
    }
}

/// Least scaled Jacobian of a hexagon patch quad for the centre split to stand.
const HEX_SJ_FLOOR: f64 = 0.15;
const DEFAULT_CREASE: f64 = PI / 6.0;
const FULL_TURN_TOL: f64 = 1e-9;
const DEGENERATE_REL: f64 = 1e-12;
const SQRT1_2: f64 = std::f64::consts::FRAC_1_SQRT_2;

/// Outer-edge coarsening ratios tried in order for holed iso-quadric plates.
const ISO_FAR_RATIOS: [f64; 5] = [2.0, 1.5, 1.0, 0.75, 0.5];

/// Curved-ring density for the split-3 retry on fold failure.
const SPLIT3_CURVED_DENSITY: usize = 4;

/// Re-solves of edge counts after hole blocks ask for more samples.
const ISO_HOLE_PASSES: usize = 4;
const TRIM_ANGLE: f64 = PI / 6.0;
const TRIM_MAX_POINTS: usize = 4096;
const TRIM_MAX_TRIANGLES: usize = 1500;

/// Damping and sweeps for the owned-vertex Laplacian; fixed so the result is deterministic.
pub const RELAX_WEIGHT: f64 = 0.5;
pub const RELAX_SWEEPS: usize = 40;

type Step<T> = Result<T, String>;
type FaceLoops = Vec<Vec<i32>>;

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

#[inline]
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b {
        a
    } else {
        b
    }
}

/// ECMAScript `Math.round(x)`: half-way ties round toward `+Infinity`.
#[inline]
fn js_round(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 || x.abs() >= 4_503_599_627_370_496.0 {
        return x;
    }
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

struct Cx<'a> {
    edge_mesh: EdgeSampleMesh<'a>,
    size: f64,
    trimmed: bool,
    penalty: bool,
    dominant: bool,
    row_front: bool,
    iso: bool,
    fallback: Option<TrimmedQuadFallback>,
    dominant_sj_floor: bool,
    face_quality: Vec<FaceQuality>,
    counts: BTreeMap<usize, usize>,
    rects: BTreeMap<usize, RectPlan>,
    fractions: BTreeMap<usize, Vec<f64>>,
}

impl Cx<'_> {
    fn edge_samples_inner(&mut self, ei: usize) -> Step<Vec<i32>> {
        if let Some(known) = self.edge_mesh.samples.get(&ei) {
            return Ok(known.clone());
        }
        let e = self.edge_mesh.shape.edges[ei];
        if e.curve < 0 {
            return Err("degenerate-edge".to_string());
        }
        let curve = &self.edge_mesh.shape.curves[e.curve as usize];
        if !supports_quad_curve(curve) {
            return Err("curve-kind".to_string());
        }
        let count = self.counts.get(&ei).copied().unwrap_or(0);
        let fracs = self.fractions.get(&ei).map(|v| v.as_slice());
        Ok(sample_mesh_edge(&mut self.edge_mesh, ei, count, fracs))
    }
}

impl PatchHost for Cx<'_> {
    fn position(&self, id: i32) -> P3 {
        self.edge_mesh.mesh.position(id)
    }

    fn vertex(&mut self, p: P3) -> i32 {
        self.edge_mesh
            .mesh
            .add_vertex(p[0], p[1], p[2])
            .expect("EditMesh vertex capacity exceeded")
    }
}

impl RectHost for Cx<'_> {
    fn shape(&self) -> &BrepShape {
        self.edge_mesh.shape
    }

    fn edge_samples(&mut self, edge: usize) -> Result<Vec<i32>, String> {
        self.edge_samples_inner(edge)
    }

    fn vertex(&mut self, p: P3) -> i32 {
        PatchHost::vertex(self, p)
    }
}

impl TriHost for Cx<'_> {
    fn shape(&self) -> &BrepShape {
        self.edge_mesh.shape
    }

    fn edge_samples(&mut self, edge: usize) -> Result<Vec<i32>, String> {
        self.edge_samples_inner(edge)
    }
}

impl RoundHost for Cx<'_> {
    fn size(&self) -> f64 {
        self.size
    }
}

impl IsoHost for Cx<'_> {
    fn shape(&self) -> &BrepShape {
        self.edge_mesh.shape
    }

    fn edge_samples(&mut self, edge: usize) -> IsoStep<Vec<i32>> {
        self.edge_samples_inner(edge)
    }

    fn position(&self, id: i32) -> P3 {
        self.edge_mesh.mesh.position(id)
    }

    fn vertex(&mut self, v: usize) -> i32 {
        mesh_vertex(&mut self.edge_mesh, v)
    }

    fn add_vertex(&mut self, p: P3) -> i32 {
        PatchHost::vertex(self, p)
    }

    fn limits(&self) -> IsoLimits {
        IsoLimits {
            angle: TRIM_ANGLE,
            max_points: TRIM_MAX_POINTS,
            max_triangles: TRIM_MAX_TRIANGLES,
        }
    }
}

struct QuadSettleHost<'a> {
    pairs: &'a [(usize, usize)],
    even_edges: &'a BTreeSet<usize>,
    rects: &'a [RectFace],
    size: f64,
    rings: &'a [ParityRing],
}

impl SettleHost for QuadSettleHost<'_> {
    fn solve(&mut self, floor: &[usize]) -> Option<BTreeMap<usize, usize>> {
        let opts = CountSolveOptions {
            max_raises: None,
            even_edges: Some(self.even_edges),
        };
        solve_row_counts(floor, self.pairs, &[], &opts)
            .ok()
            .map(|r| r.row_counts)
    }

    fn rects(&self) -> &[RectFace] {
        self.rects
    }

    fn size(&self) -> f64 {
        self.size
    }

    fn rings(&self) -> &[ParityRing] {
        self.rings
    }
}

struct Sides {
    bottom: Vec<i32>,
    right: Vec<i32>,
    top: Vec<i32>,
    left: Vec<i32>,
}

/// Quadrangulate an exact [`BrepShape`] into a conforming [`EditMesh`] with full topology and
/// scaled-Jacobian reporting.
pub fn quadrangulate(
    shape: &BrepShape,
    options: &QuadOptions,
) -> Result<QuadResult, BevelError> {
    let size = options.size;
    let crease = options.crease.unwrap_or(DEFAULT_CREASE);
    if !size.is_finite() || size <= 0.0 {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "size is a finite number greater than 0",
            Some(&format!("\"size\":{}", fmt_json_f64(size))),
        );
    }
    if !crease.is_finite() || crease < 0.0 || crease > PI {
        return brep_fail(
            BrepDetailCode::BadArgument,
            "crease in [0, pi]",
            Some(&format!("\"crease\":{}", fmt_json_f64(crease))),
        );
    }
    if !matches!(options.source, QuadSource::Analytic | QuadSource::Boolean) {
        return brep_fail(
            BrepDetailCode::QuadUnsupportedSource,
            "an analytic or boolean Shape (cuts, trims and merges are not wired yet)",
            Some(&format!("\"source\":{}", json_quote(options.source.as_str()))),
        );
    }
    if let Some(broken) = structure_error(shape) {
        return Err(broken);
    }

    let trimmed = options.trimmed != TrimmedMode::Reject;
    let iso = options.iso_quadric;
    let split3 = options.fallback == Some(TrimmedQuadFallback::Split3);
    let no_thin = BTreeSet::new();
    let thin = if iso {
        thin_wall_edges(shape, size)
    } else {
        BTreeSet::new()
    };

    let lay = |density: usize| -> Result<QuadResult, BevelError> {
        let holed = iso && !iso_far_edges(shape).is_empty();
        let ratios: &[f64] = if holed { &ISO_FAR_RATIOS } else { &[1.0] };
        let mut attempts: Vec<(f64, bool)> = ratios.iter().map(|&r| (r, false)).collect();
        if holed {
            attempts.extend(ratios.iter().map(|&r| (r, true)));
        }
        let floors: Vec<&BTreeSet<usize>> = if !thin.is_empty() {
            vec![&thin, &no_thin]
        } else {
            vec![&no_thin]
        };

        let run = |short_first: bool| -> Result<QuadResult, BevelError> {
            let mut last_err: Option<BevelError> = None;
            for &floor in &floors {
                for &(ratio, balanced) in &attempts {
                    match lay_surface(
                        shape,
                        size,
                        trimmed,
                        iso,
                        options,
                        split3,
                        density,
                        crease,
                        ratio,
                        balanced,
                        floor,
                        short_first,
                    ) {
                        Ok(res) => return Ok(res),
                        Err(e) => last_err = Some(e),
                    }
                }
            }
            Err(last_err.expect("at least one attempt runs"))
        };

        let last = run(false);
        // Lattice intervals are raised in edge order; a notched rectilinear face can chase its own
        // counts that way and keep its triangles, so a result with triangles is retried with the
        // short edges raised first and the cleaner one stands.
        if iso {
            if let Ok(ref res) = last {
                if res.report.triangles > 0 {
                    if let Ok(again) = run(true) {
                        if again.report.triangles < res.report.triangles {
                            return Ok(again);
                        }
                    }
                }
            }
        }
        last
    };

    let first = lay(1);
    if first.is_ok()
        || !split3
        || !first
            .as_ref()
            .err()
            .is_some_and(|e| e.detail_json.contains("\"reason\":\"split-3-fold\""))
    {
        return first;
    }
    lay(SPLIT3_CURVED_DENSITY)
}

#[allow(clippy::too_many_arguments)]
fn lay_surface(
    shape: &BrepShape,
    size: f64,
    trimmed: bool,
    iso: bool,
    options: &QuadOptions,
    split_even: bool,
    curved_density: usize,
    crease: f64,
    far_ratio: f64,
    balanced: bool,
    thin: &BTreeSet<usize>,
    short_first: bool,
) -> Result<QuadResult, BevelError> {
    let counts = match edge_counts(
        shape,
        size,
        trimmed,
        iso,
        split_even,
        curved_density,
        far_ratio,
        balanced,
        thin,
        short_first,
    ) {
        Ok(c) => c,
        Err(err) => {
            return brep_fail(
                BrepDetailCode::FaceUnsupported,
                "a quad layout for this face",
                Some(&format!(
                    "\"reason\":{},\"constraint\":{}",
                    json_quote(err.reason.as_str()),
                    json_quote(&err.constraint)
                )),
            );
        }
    };

    let planned = if iso {
        plan_rects(shape, size, &counts.row_counts, short_first)
    } else {
        RectPlans {
            plans: BTreeMap::new(),
            fractions: BTreeMap::new(),
        }
    };

    let mode = options.trimmed;
    let mut cx = Cx {
        edge_mesh: EdgeSampleMesh {
            shape,
            mesh: EditMesh::new(),
            vertex_ids: BTreeMap::new(),
            samples: BTreeMap::new(),
        },
        size,
        trimmed,
        penalty: mode == TrimmedMode::BlossomPenalty,
        dominant: mode == TrimmedMode::QuadDominant,
        row_front: mode == TrimmedMode::BlossomRow,
        iso,
        fallback: options.fallback,
        dominant_sj_floor: options.dominant_sj_floor,
        face_quality: Vec::new(),
        counts: counts.row_counts,
        rects: planned.plans,
        fractions: planned.fractions,
    };

    let mut face_ranges: Vec<[i32; 2]> = Vec::with_capacity(shape.faces.len());
    for f in 0..shape.faces.len() {
        let laid = layout_face(&mut cx, f)?;
        let first = cx.edge_mesh.mesh.face_high_water;
        emit_face(&mut cx, f, &laid)?;
        face_ranges.push([first, cx.edge_mesh.mesh.face_high_water]);
    }

    // The iso layouts are exact O-grids: relaxing them moves the rows off the hole boundary normals.
    if cx.row_front && !cx.iso {
        relax_single_face_vertices(&mut cx.edge_mesh.mesh, &face_ranges, scaled_jacobian_fn);
    }
    // Quality rows were measured before the pass; rebuild each source face's row from the final mesh.
    if cx.row_front {
        for row in &mut cx.face_quality {
            let [lo, hi] = face_ranges.get(row.face).copied().unwrap_or([0, 0]);
            let mut min = f64::INFINITY;
            for f in lo..hi {
                if !cx.edge_mesh.mesh.is_face_alive(f) {
                    continue;
                }
                let v = cx.edge_mesh.mesh.face_vertices(f);
                if v.len() == 4 {
                    let pts = [
                        cx.edge_mesh.mesh.position(v[0]),
                        cx.edge_mesh.mesh.position(v[1]),
                        cx.edge_mesh.mesh.position(v[2]),
                        cx.edge_mesh.mesh.position(v[3]),
                    ];
                    min = js_min(min, scaled_jacobian_fn(&pts));
                }
            }
            if min != f64::INFINITY {
                row.min_sj = min;
            }
        }
    }

    flag_creases(shape, &mut cx.edge_mesh.mesh, &cx.edge_mesh.samples, crease);
    let report = measure(&cx.edge_mesh.mesh, shape.faces.len());
    Ok(QuadResult {
        mesh: cx.edge_mesh.mesh,
        face_ranges,
        report,
        face_quality: cx.face_quality,
        curved_density,
    })
}

fn layout_face(cx: &mut Cx<'_>, f: usize) -> Result<FaceLoops, BevelError> {
    match layout_steps(cx, f) {
        Ok(loops) => Ok(loops),
        Err(reason) => {
            let face = &cx.edge_mesh.shape.faces[f];
            let surface = &cx.edge_mesh.shape.surfaces[face.surface];
            brep_fail(
                BrepDetailCode::FaceUnsupported,
                "a quad layout for this face",
                Some(&format!(
                    "\"face\":{f},\"surface\":{},\"reason\":{}",
                    json_quote(surface.kind_str()),
                    json_quote(&reason)
                )),
            )
        }
    }
}

fn layout_steps(cx: &mut Cx<'_>, f: usize) -> Step<FaceLoops> {
    let shape = cx.edge_mesh.shape;
    let face = &shape.faces[f];
    let surface = &shape.surfaces[face.surface];
    let loops = face_loops(shape, f);
    let outer = loops.outer;
    let holes = loops.holes;

    if cx.iso
        && (!holes.is_empty() || (!matches!(surface, Surface::Plane { .. }) && grid_of(shape, f).is_err()))
    {
        let iso = iso_quadric(cx, f);
        // A holed plane whose outer loop is not a rectangle or one circle has no iso lattice; its
        // generic trimmed layout stands.
        let fall_through = match &iso {
            Err(reason) => {
                reason == "iso-outer-not-rectangle"
                    && cx.trimmed
                    && matches!(surface, Surface::Plane { .. })
            }
            Ok(_) => false,
        };
        if !fall_through {
            return iso;
        }
    }

    if !holes.is_empty() {
        if !cx.trimmed {
            return Err("trimmed-loop".to_string());
        }
        let Surface::Plane { frame } = surface else {
            return Err("trimmed-loop".to_string());
        };
        return trimmed_plane(cx, f, *frame, &outer, &holes);
    }

    if outer.is_empty() {
        return Err("no-outer-loop".to_string());
    }

    if let Surface::Plane { frame } = surface {
        if outer.len() == 4 && outer.iter().all(|&c| is_line(shape, c)) {
            return quad4(cx, &outer);
        }
        if outer.len() == 1 && is_full_circle(shape, outer[0]) {
            return disk(cx, outer[0]);
        }
        if cx.iso && outer.len() == 3 {
            if let Ok(tri) = tri_quads(cx, f) {
                return Ok(tri.into_iter().map(|q| q.to_vec()).collect());
            }
        }
        if let Some(plan) = cx.rects.get(&f).cloned() {
            if let Ok(quads) = rect_quads(&plan, cx) {
                return Ok(quads.into_iter().map(|q| q.to_vec()).collect());
            }
        }
        if cx.iso {
            if let Ok(hex) = hex_quads(
                cx,
                f,
                |h, ids| scaled_jacobian_fn(&ids.map(|id| PatchHost::position(h, id))),
                HEX_SJ_FLOOR,
            ) {
                return Ok(hex.into_iter().map(|q| q.to_vec()).collect());
            }
            if let Ok(rounded) = round_rect_quads(cx, f) {
                return Ok(rounded.into_iter().map(|q| q.to_vec()).collect());
            }
        }
        if cx.trimmed && outer_only_trimmed(shape, f) {
            return trimmed_plane(cx, f, *frame, &outer, &[]);
        }
    }

    let grid = grid_of(shape, f).map_err(|_| "trimmed-loop".to_string())?;
    grid_patch(cx, &grid, surface)
}

#[inline]
fn edge_of(shape: &BrepShape, c: usize) -> Option<&Edge> {
    let co = shape.coedges.get(c)?;
    shape.edges.get(co.edge)
}

#[inline]
fn is_line(shape: &BrepShape, c: usize) -> bool {
    edge_of(shape, c)
        .and_then(|e| e.curve_index())
        .and_then(|ci| shape.curves.get(ci))
        .is_some_and(|curve| matches!(curve, Curve::Line { .. }))
}

#[inline]
fn is_full_circle(shape: &BrepShape, c: usize) -> bool {
    let Some(e) = edge_of(shape, c) else {
        return false;
    };
    let Some(ci) = e.curve_index() else {
        return false;
    };
    matches!(shape.curves.get(ci), Some(Curve::Circle { .. }))
        && ((e.t1 - e.t0).abs() - TWO_PI).abs() <= FULL_TURN_TOL
}

#[inline]
fn supports_quad_curve(curve: &Curve) -> bool {
    matches!(curve, Curve::Line { .. } | Curve::Nurbs(_) | Curve::Circle { .. })
}

/// Sample count of an edge, from the edge alone so both faces agree: lines by length, full circles
/// in multiples of 4.
fn edge_count(size: f64, e: &Edge, curve: &Curve) -> usize {
    let span = (e.t1 - e.t0).abs();
    match curve {
        Curve::Line { d, .. } => (js_round((span * len3(*d)) / size) as usize).max(1),
        Curve::Nurbs(_) => (js_round(curve_span_length(curve, e.t0, e.t1) / size) as usize).max(1),
        Curve::Circle { radius, .. } => {
            if (span - TWO_PI).abs() > FULL_TURN_TOL {
                (js_round((span * radius) / size) as usize).max(1)
            } else {
                4 * (js_round((TWO_PI * radius) / (4.0 * size)) as usize).max(1)
            }
        }
        Curve::Ellipse { .. } => 0,
    }
}

#[allow(clippy::too_many_arguments)]
fn edge_counts(
    shape: &BrepShape,
    size: f64,
    trimmed: bool,
    iso: bool,
    split_even: bool,
    curved_density: usize,
    far_ratio: f64,
    balanced: bool,
    thin: &BTreeSet<usize>,
    short_first: bool,
) -> CountSolveResult {
    let refined = if curved_density != 1 {
        trimmed_plane_edges(shape)
    } else {
        BTreeSet::new()
    };
    let mut forced: Vec<usize> = shape
        .edges
        .iter()
        .enumerate()
        .map(|(i, e)| {
            let Some(ci) = e.curve_index() else {
                return 0;
            };
            let curve = &shape.curves[ci];
            let base = if supports_quad_curve(curve) {
                edge_count(size, e, curve)
            } else {
                0
            };
            if refined.contains(&i) && base > 0 {
                base * curved_density
            } else {
                base
            }
        })
        .collect();

    if iso {
        for e in iso_far_edges(shape) {
            let edge = &shape.edges[e];
            if let Some(ci) = edge.curve_index() {
                let curve = &shape.curves[ci];
                if supports_quad_curve(curve) {
                    forced[e] = edge_count(size * far_ratio, edge, curve);
                }
            }
        }
        for e in round_rect_arc_edges(shape) {
            if forced[e] < 2 {
                forced[e] = 2;
            }
        }
    }
    for &e in thin {
        if forced[e] < THIN_MIN_ROWS {
            forced[e] = THIN_MIN_ROWS;
        }
    }

    let rings = if trimmed {
        ring_constraints(shape, iso)
    } else {
        Vec::new()
    };
    let even_edges = if split_even {
        trimmed_plane_edges(shape)
    } else if trimmed {
        holed_face_edges(shape)
    } else {
        BTreeSet::new()
    };
    let mut pairs = opposing_edge_pairs(shape);
    if iso {
        pairs.extend(iso_opposing_edge_pairs(shape));
        pairs.extend(round_rect_pairs(shape));
    }

    let rect_faces: Vec<RectFace> = if iso {
        (0..shape.faces.len())
            .filter_map(|f| analyze_rect(shape, f))
            .collect()
    } else {
        Vec::new()
    };
    let lattice: BTreeSet<usize> = rect_faces.iter().map(|r| r.face).collect();
    let lattice_rings: Vec<ParityRing> = rings
        .iter()
        .filter(|r| !lattice.contains(&r.face))
        .map(|r| ParityRing {
            edges: r.edges.clone(),
        })
        .collect();

    let solve_all = |floor: &[usize]| -> CountSolveResult {
        let opts = CountSolveOptions {
            max_raises: None,
            even_edges: Some(&even_edges),
        };
        let plain = solve_row_counts(floor, &pairs, &rings, &opts);
        if plain.is_err() || rect_faces.is_empty() {
            return plain;
        }
        let mut host = QuadSettleHost {
            pairs: &pairs,
            even_edges: &even_edges,
            rects: &rect_faces,
            size,
            rings: &lattice_rings,
        };
        let Some(found) = settle_rect(&mut host, floor, short_first) else {
            return plain;
        };
        let final_res = solve_row_counts(&found.floor, &pairs, &rings, &opts);
        if final_res.is_ok() {
            final_res
        } else {
            plain
        }
    };

    let mut settled = solve_all(&forced);
    if iso {
        for _pass in 0..ISO_HOLE_PASSES {
            let Ok(ref row_counts) = settled else {
                break;
            };
            let mut raises = if balanced {
                iso_outer_balance(shape, &row_counts.row_counts)
            } else {
                BTreeMap::new()
            };
            for (e, n) in iso_hole_raises(shape, &row_counts.row_counts) {
                raises.insert(e, n);
            }
            for (e, n) in tri_raises(shape, &row_counts.row_counts) {
                raises.insert(e, n);
            }
            if raises.is_empty() {
                break;
            }
            for (e, n) in raises {
                forced[e] = n;
            }
            settled = solve_all(&forced);
        }
    }
    settled
}

/// Every planar (or iso-quadric) face whose boundary total must be even: one constraint per face.
fn ring_constraints(shape: &BrepShape, iso: bool) -> Vec<RingConstraint> {
    let mut out = Vec::new();
    for f in 0..shape.faces.len() {
        if grid_of(shape, f).is_ok() {
            continue;
        }
        let loops = face_loops(shape, f);
        if loops.outer.is_empty() {
            continue;
        }
        let surface = &shape.surfaces[shape.faces[f].surface];
        if !matches!(surface, Surface::Plane { .. }) && !iso {
            continue;
        }
        let mut edges = Vec::new();
        for &c in &loops.outer {
            edges.push(shape.coedges[c].edge);
        }
        for hole in &loops.holes {
            for &c in hole {
                edges.push(shape.coedges[c].edge);
            }
        }
        out.push(RingConstraint {
            id: format!("face:{f}"),
            face: f,
            edges,
        });
    }
    out
}

/// Mesh vertex ids of one side in traversal order; a multi-coedge side joins at shared vertices.
fn side_ids(cx: &mut Cx<'_>, side: &GridSide) -> Step<Vec<i32>> {
    if side.degenerate {
        return Err("degenerate-side".to_string());
    }
    if side.coedges.is_empty() {
        return Err("empty-side".to_string());
    }
    let mut out: Vec<i32> = Vec::new();
    for &c in &side.coedges {
        let (edge, reversed) = {
            let co = &cx.edge_mesh.shape.coedges[c];
            (co.edge, co.reversed)
        };
        let ids = cx.edge_samples_inner(edge)?;
        let joined = !out.is_empty();
        if joined {
            let expected = if reversed {
                *ids.last().expect("edge samples non-empty")
            } else {
                ids[0]
            };
            if *out.last().expect("out non-empty") != expected {
                return Err("side-discontinuous".to_string());
            }
        }
        append_edge_samples(&mut out, &ids, reversed, joined, false);
    }
    Ok(out)
}

/// Fills the lattice bounded by four increasing-parameter sides.
fn patch<F>(s: &Sides, mut interior: F) -> Step<FaceLoops>
where
    F: FnMut(usize, usize) -> i32,
{
    if s.bottom.is_empty() || s.right.is_empty() || s.top.is_empty() || s.left.is_empty() {
        return Err("uneven-opposite-sides".to_string());
    }
    let nu = s.bottom.len() - 1;
    let nv = s.right.len() - 1;
    if s.top.len() - 1 != nu || s.left.len() - 1 != nv {
        return Err("uneven-opposite-sides".to_string());
    }
    let b0 = s.bottom[0];
    let bu = s.bottom[nu];
    let rv = s.right[nv];
    let tu = s.top[nu];
    let t0 = s.top[0];
    let lv = s.left[nv];
    if b0 != s.left[0] || bu != s.right[0] || rv != tu || t0 != lv {
        return Err("side-discontinuous".to_string());
    }
    let quads = quad_lattice(nu, nv, |i, j| {
        if j == 0 {
            s.bottom[i]
        } else if j == nv {
            s.top[i]
        } else if i == 0 {
            s.left[j]
        } else if i == nu {
            s.right[j]
        } else {
            interior(i, j)
        }
    });
    Ok(quads.into_iter().map(|q| q.to_vec()).collect())
}

fn grid_patch(cx: &mut Cx<'_>, g: &GridFace, surface: &Surface) -> Step<FaceLoops> {
    let bottom = side_ids(cx, &g.bottom)?;
    let right = side_ids(cx, &g.right)?;
    let pole =
        g.top.degenerate && !g.bottom.degenerate && !g.left.degenerate && !g.right.degenerate;
    let mut top = if pole {
        pole_side(cx, &g.top, bottom.len())?
    } else {
        side_ids(cx, &g.top)?
    };
    let mut left = side_ids(cx, &g.left)?;
    let nu = bottom.len() - 1;
    let nv = right.len() - 1;
    top.reverse();
    left.reverse();
    let sides = Sides {
        bottom,
        right,
        top,
        left,
    };
    let quads = patch(&sides, |i, j| {
        let u = g.u0 + ((g.u1 - g.u0) * (i as f64)) / (nu as f64);
        let v = g.v0 + ((g.v1 - g.v0) * (j as f64)) / (nv as f64);
        PatchHost::vertex(cx, surface_point(surface, u, v))
    })?;
    if !pole {
        return Ok(quads);
    }
    Ok(quads
        .into_iter()
        .map(|q| {
            if q.len() == 4 && distinct_count(&q) < 4 {
                collapse_pole(&q)
            } else {
                q
            }
        })
        .collect())
}

#[inline]
fn distinct_count(ids: &[i32]) -> usize {
    let mut seen = BTreeSet::new();
    for &id in ids {
        seen.insert(id);
    }
    seen.len()
}

/// A pole side is one vertex at the degenerate end: `count` copies of it.
fn pole_side(cx: &mut Cx<'_>, side: &GridSide, count: usize) -> Step<Vec<i32>> {
    let co = &cx.edge_mesh.shape.coedges[side.coedges[0]];
    let e = cx.edge_mesh.shape.edges[co.edge];
    let v = if co.reversed { e.v0 } else { e.v1 };
    let pole = mesh_vertex(&mut cx.edge_mesh, v);
    Ok(vec![pole; count])
}

/// A quad with a repeated corner at the pole becomes the triangle of its three distinct corners.
fn collapse_pole(q: &[i32]) -> Vec<i32> {
    let mut out: Vec<i32> = Vec::with_capacity(q.len());
    for &v in q {
        if out.last().copied() != Some(v) {
            out.push(v);
        }
    }
    if out.len() > 1 && out[0] == *out.last().expect("out non-empty") {
        out.pop();
    }
    out
}

/// Four straight line coedges of a plane: bilinear (or Coons-blended if graded) interior.
fn quad4(cx: &mut Cx<'_>, outer: &[usize]) -> Step<FaceLoops> {
    let mut sides: Vec<Vec<i32>> = Vec::with_capacity(4);
    for &c in outer {
        let s = side_ids(
            cx,
            &GridSide {
                coedges: vec![c],
                degenerate: false,
            },
        )?;
        sides.push(s);
    }
    let s0 = sides.remove(0);
    let s1 = sides.remove(0);
    let mut s2 = sides.remove(0);
    let mut s3 = sides.remove(0);
    let nu = s0.len() - 1;
    let nv = s1.len() - 1;
    if s2.len() - 1 != nu || s3.len() - 1 != nv {
        return Err("uneven-opposite-sides".to_string());
    }
    let corners: [P3; 4] = [
        cx.edge_mesh.mesh.position(s0[0]),
        cx.edge_mesh.mesh.position(s0[nu]),
        cx.edge_mesh.mesh.position(s1[nv]),
        cx.edge_mesh.mesh.position(s3[0]),
    ];
    s2.reverse();
    s3.reverse();
    let lat = Sides {
        bottom: s0,
        right: s1,
        top: s2,
        left: s3,
    };

    let has_graded = outer
        .iter()
        .any(|&c| cx.fractions.contains_key(&cx.edge_mesh.shape.coedges[c].edge));
    if has_graded {
        return patch(&lat, |i, j| {
            let u = (i as f64) / (nu as f64);
            let v = (j as f64) / (nv as f64);
            let pb = cx.edge_mesh.mesh.position(lat.bottom[i]);
            let pt = cx.edge_mesh.mesh.position(lat.top[i]);
            let pl = cx.edge_mesh.mesh.position(lat.left[j]);
            let pr = cx.edge_mesh.mesh.position(lat.right[j]);
            let blend = add3(
                add3(scale3(pb, 1.0 - v), scale3(pt, v)),
                add3(scale3(pl, 1.0 - u), scale3(pr, u)),
            );
            PatchHost::vertex(cx, sub3(blend, bilinear(&corners, u, v)))
        });
    }
    patch(&lat, |i, j| {
        PatchHost::vertex(
            cx,
            bilinear(&corners, (i as f64) / (nu as f64), (j as f64) / (nv as f64)),
        )
    })
}

/// A planar disk bounded by one full circle: an `m x m` inner block joined to the `4m` ring by
/// `4m` annulus quads. Ring samples are never moved.
fn disk(cx: &mut Cx<'_>, c: usize) -> Step<FaceLoops> {
    let ring = side_ids(
        cx,
        &GridSide {
            coedges: vec![c],
            degenerate: false,
        },
    )?;
    let e = edge_of(cx.edge_mesh.shape, c).ok_or_else(|| "curve-kind".to_string())?;
    let ci = e.curve_index().ok_or_else(|| "curve-kind".to_string())?;
    let Curve::Circle { frame, .. } = &cx.edge_mesh.shape.curves[ci] else {
        return Err("curve-kind".to_string());
    };
    let n = ring.len() - 1;
    if n < 4 || n % 4 != 0 {
        return Err("ring-count".to_string());
    }
    let m = n / 4;
    let centre = frame.o;
    let mut corners = [0i32; 4];
    for q in 0..4 {
        let rp = cx.edge_mesh.mesh.position(ring[q * m]);
        corners[q] = PatchHost::vertex(cx, add3(centre, scale3(sub3(rp, centre), SQRT1_2)));
    }
    let corner_points: [P3; 4] = [
        cx.edge_mesh.mesh.position(corners[0]),
        cx.edge_mesh.mesh.position(corners[1]),
        cx.edge_mesh.mesh.position(corners[2]),
        cx.edge_mesh.mesh.position(corners[3]),
    ];

    let mut inner = vec![0i32; n];
    let block = quad_lattice(m, m, |i, j| {
        let k: isize = if j == 0 {
            i as isize
        } else if i == m {
            (m + j) as isize
        } else if j == m {
            (3 * m - i) as isize
        } else if i == 0 {
            (n - j) as isize
        } else {
            -1
        };
        let vertex = if k >= 0 && (k as usize) % m == 0 {
            corners[(k as usize) / m]
        } else {
            PatchHost::vertex(
                cx,
                bilinear(&corner_points, (i as f64) / (m as f64), (j as f64) / (m as f64)),
            )
        };
        if k >= 0 {
            inner[k as usize] = vertex;
        }
        vertex
    });

    let mut quads: FaceLoops = Vec::with_capacity(block.len() + n);
    for q in block {
        quads.push(q.to_vec());
    }
    for k in 0..n {
        quads.push(vec![
            ring[k],
            ring[k + 1],
            inner[(k + 1) % n],
            inner[k],
        ]);
    }
    Ok(quads)
}

#[inline]
fn bilinear(c: &[P3; 4], s: f64, t: f64) -> P3 {
    let w0 = (1.0 - s) * (1.0 - t);
    let w1 = s * (1.0 - t);
    let w2 = s * t;
    let w3 = (1.0 - s) * t;
    [
        w0 * c[0][0] + w1 * c[1][0] + w2 * c[2][0] + w3 * c[3][0],
        w0 * c[0][1] + w1 * c[1][1] + w2 * c[2][1] + w3 * c[3][1],
        w0 * c[0][2] + w1 * c[1][2] + w2 * c[2][2] + w3 * c[3][2],
    ]
}

/// A planar outer-only face that is neither four lines, a disk, nor gridded takes the trimmed route
/// with no holes.
fn outer_only_trimmed(shape: &BrepShape, f: usize) -> bool {
    let surface = &shape.surfaces[shape.faces[f].surface];
    let loops = face_loops(shape, f);
    if !matches!(surface, Surface::Plane { .. }) || !loops.holes.is_empty() || loops.outer.is_empty()
    {
        return false;
    }
    if loops.outer.len() == 4 && loops.outer.iter().all(|&c| is_line(shape, c)) {
        return false;
    }
    if loops.outer.len() == 1 && is_full_circle(shape, loops.outer[0]) {
        return false;
    }
    grid_of(shape, f).is_err()
}

/// Edges of every non-gridded face: the trimmed faces that split-3 halves.
pub fn trimmed_plane_edges(shape: &BrepShape) -> BTreeSet<usize> {
    let mut out = BTreeSet::new();
    for f in 0..shape.faces.len() {
        if grid_of(shape, f).is_ok() {
            continue;
        }
        let loops = face_loops(shape, f);
        for &c in &loops.outer {
            out.insert(shape.coedges[c].edge);
        }
        for hole in &loops.holes {
            for &c in hole {
                out.insert(shape.coedges[c].edge);
            }
        }
    }
    out
}

fn holed_face_edges(shape: &BrepShape) -> BTreeSet<usize> {
    let mut out = BTreeSet::new();
    for f in 0..shape.faces.len() {
        let loops = face_loops(shape, f);
        if loops.holes.is_empty() {
            continue;
        }
        for &c in &loops.outer {
            out.insert(shape.coedges[c].edge);
        }
        for hole in &loops.holes {
            for &c in hole {
                out.insert(shape.coedges[c].edge);
            }
        }
    }
    out
}

/// UV of a point on a plane frame, solved through the frame's Gram matrix so non-orthonormal axes
/// are exact.
#[inline]
fn plane_uv(frame: &Frame, p: P3) -> P2 {
    let d = sub3(p, frame.o);
    let xx = dot3(frame.x, frame.x);
    let xy = dot3(frame.x, frame.y);
    let yy = dot3(frame.y, frame.y);
    let bx = dot3(d, frame.x);
    let by = dot3(d, frame.y);
    let det = xx * yy - xy * xy;
    [(bx * yy - by * xy) / det, (by * xx - bx * xy) / det]
}

fn ring_of(cx: &mut Cx<'_>, lp: &[usize], frame: &Frame) -> Step<TrimRing> {
    let mut ids: Vec<i32> = Vec::new();
    for &c in lp {
        let (edge, reversed) = {
            let co = &cx.edge_mesh.shape.coedges[c];
            (co.edge, co.reversed)
        };
        let samples = cx.edge_samples_inner(edge)?;
        append_edge_samples(&mut ids, &samples, reversed, false, true);
    }
    let uv: Vec<P2> = ids
        .iter()
        .map(|&id| plane_uv(frame, cx.edge_mesh.mesh.position(id)))
        .collect();
    Ok(TrimRing { ids, uv })
}

fn trimmed_plane(
    cx: &mut Cx<'_>,
    f: usize,
    frame: Frame,
    outer: &[usize],
    holes: &[Vec<usize>],
) -> Step<FaceLoops> {
    let mut rings: Vec<TrimRing> = Vec::with_capacity(1 + holes.len());
    rings.push(ring_of(cx, outer, &frame)?);
    for hole in holes {
        rings.push(ring_of(cx, hole, &frame)?);
    }
    let row_front = cx.row_front || (!cx.penalty && !cx.dominant && !holes.is_empty());
    let surface = Surface::Plane { frame };
    let opts = TrimmedQuadOptions {
        angle: TRIM_ANGLE,
        max_points: TRIM_MAX_POINTS,
        max_triangles: TRIM_MAX_TRIANGLES,
        penalty: cx.penalty,
        dominant: cx.dominant,
        dominant_sj_floor: cx.dominant_sj_floor,
        row_front,
        sj_floor: false,
        global_match: false,
        fallback: cx.fallback,
        pair_cost: None,
        spacing: None,
    };
    let built = quadrangulate_trimmed(&surface, &rings, cx, &opts)
        .map_err(|e| e.reason_str().to_string())?;
    if row_front && !cx.dominant && !built.singles.is_empty() {
        return Err("row-front-odd-count".to_string());
    }
    if cx.penalty || cx.dominant || row_front {
        let mut min_sj = f64::INFINITY;
        for q in &built.quads {
            let pts = q.map(|id| cx.edge_mesh.mesh.position(id));
            min_sj = js_min(min_sj, scaled_jacobian_fn(&pts));
        }
        cx.face_quality.push(FaceQuality {
            face: f,
            min_sj: if built.quads.is_empty() { 0.0 } else { min_sj },
            folded_pairs: built.folded,
            unresolved: built.unresolved,
            quads: built.quads.len(),
            triangles: built.singles.len(),
            row_skipped: built.row_skipped,
            fallback: built.fallback,
            row_quads: built.row_quad_count,
            split3: built.split3,
        });
    }
    let mut out: FaceLoops = Vec::with_capacity(built.quads.len() + built.singles.len());
    for q in built.quads {
        out.push(q.to_vec());
    }
    for t in built.singles {
        out.push(t.to_vec());
    }
    Ok(out)
}

fn iso_quadric(cx: &mut Cx<'_>, f: usize) -> Step<FaceLoops> {
    let iso = iso_quadric_face(cx, f)?;
    let mut min_sj = f64::INFINITY;
    for q in &iso.quads {
        let pts = q.map(|id| cx.edge_mesh.mesh.position(id));
        min_sj = js_min(min_sj, scaled_jacobian_fn(&pts));
    }
    cx.face_quality.push(FaceQuality {
        face: f,
        min_sj: if iso.quads.is_empty() { 0.0 } else { min_sj },
        folded_pairs: 0,
        unresolved: 0,
        quads: iso.quads.len(),
        triangles: iso.triangles.len(),
        row_skipped: 0,
        fallback: false,
        row_quads: iso.row_quads,
        split3: false,
    });
    let mut out: FaceLoops = Vec::with_capacity(iso.quads.len() + iso.triangles.len());
    for q in iso.quads {
        out.push(q.to_vec());
    }
    for t in iso.triangles {
        out.push(t.to_vec());
    }
    Ok(out)
}

fn emit_face(cx: &mut Cx<'_>, f: usize, quads: &[Vec<i32>]) -> Result<(), BevelError> {
    let face = &cx.edge_mesh.shape.faces[f];
    let surface = &cx.edge_mesh.shape.surfaces[face.surface];
    let mut previous: Option<i32> = None;
    for quad in quads {
        let ordered: Vec<i32> = if face.reversed {
            quad.iter().copied().rev().collect()
        } else {
            quad.clone()
        };
        let added = match cx.edge_mesh.mesh.add_face(&ordered, 0) {
            Ok(id) => id,
            Err(_) => {
                return brep_fail(
                    BrepDetailCode::FaceUnsupported,
                    "a quad the mesh accepts",
                    Some(&format!(
                        "\"face\":{f},\"surface\":{},\"reason\":\"mesh-rejected\"",
                        json_quote(surface.kind_str())
                    )),
                );
            }
        };
        stamp_face_names(&mut cx.edge_mesh.mesh, added, face, f, previous)?;
        previous = Some(added);
    }
    Ok(())
}

fn measure(mesh: &EditMesh, faces: usize) -> QuadReport {
    let diag = mesh_diagonal(mesh, false);
    let min_edge = DEGENERATE_REL * diag;
    let area_floor = DEGENERATE_REL * diag * diag;

    let mut degenerate = 0usize;
    let mut sj_min = f64::INFINITY;
    let mut sj_sum = 0.0_f64;
    let mut quads = 0usize;

    for f in 0..mesh.face_high_water {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let loop_verts = mesh.face_vertices(f);
        let n = loop_verts.len();
        let p: Vec<P3> = loop_verts.iter().map(|&v| mesh.position(v)).collect();
        let area = if n == 4 {
            0.5 * len3(cross3(sub3(p[2], p[0]), sub3(p[3], p[1])))
        } else {
            0.5 * len3(cross3(sub3(p[1], p[0]), sub3(p[2], p[0])))
        };
        let mut bad = area < area_floor || distinct_count(&loop_verts) != n;
        for k in 0..n {
            if dist3(p[k], p[(k + 1) % n]) < min_edge {
                bad = true;
            }
        }
        if bad {
            degenerate += 1;
        }
        if n != 4 {
            continue;
        }
        quads += 1;
        let sj = scaled_jacobian_fn(&p);
        sj_min = js_min(sj_min, sj);
        sj_sum += sj;
    }

    let topo = quad_topology(mesh, None);
    QuadReport {
        faces,
        quads,
        triangles: mesh.face_count() - quads,
        degenerate,
        scaled_jacobian: ScaledJacobianSummary {
            min: if quads == 0 { 0.0 } else { sj_min },
            mean: if quads == 0 {
                0.0
            } else {
                sj_sum / (quads as f64)
            },
        },
        open_edges: topo.boundary_edges,
        non_manifold_edges: topo.non_manifold_edges,
        singularities: topo.interior_non4_valence,
    }
}

/// Fail-closed Laplacian relaxation of interior vertices owned by a single source face.
pub fn relax_owned<P, S>(
    quads: &[[i32; 4]],
    owned: &[i32],
    position: P,
    sj: S,
) -> BTreeMap<i32, P3>
where
    P: Fn(i32) -> P3,
    S: Fn(&[P3]) -> f64,
{
    let owned_set: BTreeSet<i32> = owned.iter().copied().collect();
    let mut neighbours: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
    for q in quads {
        for i in 0..4 {
            let a = q[i];
            let b = q[(i + 1) % 4];
            neighbours.entry(a).or_default().insert(b);
            neighbours.entry(b).or_default().insert(a);
        }
    }
    let mut original: BTreeMap<i32, P3> = BTreeMap::new();
    for &v in neighbours.keys() {
        original.insert(v, position(v));
    }
    let mut current = original.clone();
    for _sweep in 0..RELAX_SWEEPS {
        let mut next = current.clone();
        for &v in &owned_set {
            let Some(ns) = neighbours.get(&v) else {
                continue;
            };
            if ns.is_empty() {
                continue;
            }
            let mut sx = 0.0;
            let mut sy = 0.0;
            let mut sz = 0.0;
            for &n in ns {
                let p = current[&n];
                sx += p[0];
                sy += p[1];
                sz += p[2];
            }
            let c = current[&v];
            let k = ns.len() as f64;
            next.insert(
                v,
                [
                    RELAX_WEIGHT * c[0] + (1.0 - RELAX_WEIGHT) * (sx / k),
                    RELAX_WEIGHT * c[1] + (1.0 - RELAX_WEIGHT) * (sy / k),
                    RELAX_WEIGHT * c[2] + (1.0 - RELAX_WEIGHT) * (sz / k),
                ],
            );
        }
        current = next;
    }

    let min_sj = |pos: &BTreeMap<i32, P3>| -> f64 {
        let mut m = f64::INFINITY;
        for q in quads {
            let pts = [pos[&q[0]], pos[&q[1]], pos[&q[2]], pos[&q[3]]];
            m = js_min(m, sj(&pts));
        }
        m
    };
    let before = min_sj(&original);
    let after = min_sj(&current);
    if !(after > 0.0) || after < before {
        return BTreeMap::new();
    }
    let mut moved = BTreeMap::new();
    for &v in &owned_set {
        if let Some(&p) = current.get(&v) {
            moved.insert(v, p);
        }
    }
    moved
}

fn relax_single_face_vertices<S>(mesh: &mut EditMesh, face_ranges: &[[i32; 2]], sj: S)
where
    S: Fn(&[P3]) -> f64,
{
    let mut boundary_verts = BTreeSet::new();
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        boundary_verts.insert(a);
        boundary_verts.insert(b);
    }
    let mut owner_of: BTreeMap<i32, usize> = BTreeMap::new();
    let mut shared = BTreeSet::new();
    for (k, &[lo, hi]) in face_ranges.iter().enumerate() {
        for f in lo..hi {
            if !mesh.is_face_alive(f) {
                continue;
            }
            for v in mesh.face_vertices(f) {
                match owner_of.get(&v) {
                    None => {
                        owner_of.insert(v, k);
                    }
                    Some(&prev) if prev != k => {
                        shared.insert(v);
                    }
                    _ => {}
                }
            }
        }
    }
    for &[lo, hi] in face_ranges {
        let mut quads: Vec<[i32; 4]> = Vec::new();
        let mut verts = BTreeSet::new();
        for f in lo..hi {
            if !mesh.is_face_alive(f) {
                continue;
            }
            let v = mesh.face_vertices(f);
            if v.len() == 4 {
                quads.push([v[0], v[1], v[2], v[3]]);
                for &vid in &v {
                    verts.insert(vid);
                }
            }
        }
        let owned: Vec<i32> = verts
            .into_iter()
            .filter(|v| !shared.contains(v) && !boundary_verts.contains(v) && owner_of.contains_key(v))
            .collect();
        if quads.is_empty() || owned.is_empty() {
            continue;
        }
        let moved = relax_owned(&quads, &owned, |v| mesh.position(v), &sj);
        for (id, p) in moved {
            mesh.set_position(id, p[0], p[1], p[2]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::boolean::{boolean_solids, BooleanOp};
    use crate::brep::build::{
        build_box, build_cone, build_cylinder, build_extrude, build_revolve, build_sphere,
        build_torus, BoxOptions, ConeOptions, CylinderOptions, ExtrudeOptions, RevolveOptions,
        SphereOptions, TorusOptions,
    };
    use crate::brep::fillet::{fillet_box, fillet_prism, FilletBoxOptions, FilletPrismOptions};
    use crate::dmath::{cos, sin};

    fn all_quads(m: &EditMesh) -> bool {
        m.faces().into_iter().all(|f| m.face_vertices(f).len() == 4)
    }

    fn max_edge_ratio(m: &EditMesh) -> f64 {
        let mut worst = 0.0_f64;
        for f in m.faces() {
            let vs = m.face_vertices(f);
            let mut lo = f64::INFINITY;
            let mut hi = 0.0_f64;
            for i in 0..vs.len() {
                let l = dist3(m.position(vs[i]), m.position(vs[(i + 1) % vs.len()]));
                if l < lo {
                    lo = l;
                }
                if l > hi {
                    hi = l;
                }
            }
            let r = hi / lo;
            if r > worst {
                worst = r;
            }
        }
        worst
    }

    #[test]
    fn quadrangulate_box_cylinder_cone_torus_and_sphere_parity() {
        // 1. Box: exact parity with quad.unit.test.ts (96 quads, 8 singularities, sJ >= 0.3)
        let bx = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            label: Some("cube".into()),
            role: Some("body".into()),
            ..Default::default()
        })
        .unwrap();
        let res = quadrangulate(&bx, &QuadOptions::new(0.25)).unwrap();
        assert!(all_quads(&res.mesh));
        assert_eq!(res.report.quads, 96);
        assert_eq!(res.report.triangles, 0);
        assert_eq!(res.report.degenerate, 0);
        assert_eq!(res.report.open_edges, 0);
        assert_eq!(res.report.non_manifold_edges, 0);
        assert_eq!(res.report.singularities, 8);
        assert!(res.report.scaled_jacobian.min >= 0.3);
        assert_eq!(res.face_ranges.len(), 6);

        // 2. Cylinder: exact parity with quad.unit.test.ts (1920 quads, 8 singularities)
        let cyl = build_cylinder(&CylinderOptions {
            radius: 0.5,
            height: 1.0,
            ..Default::default()
        })
        .unwrap();
        let cres = quadrangulate(&cyl, &QuadOptions::new(0.05)).unwrap();
        assert!(all_quads(&cres.mesh));
        assert_eq!(cres.report.quads, 1920);
        assert_eq!(cres.report.degenerate, 0);
        assert_eq!(cres.report.open_edges, 0);
        assert_eq!(cres.report.non_manifold_edges, 0);
        assert_eq!(cres.report.singularities, 8);
        assert!(cres.report.scaled_jacobian.min >= 0.3);

        // Determinism on cylinder
        let c1 = quadrangulate(&cyl, &QuadOptions::new(0.2)).unwrap();
        let c2 = quadrangulate(&cyl, &QuadOptions::new(0.2)).unwrap();
        assert_eq!(c1.mesh.pos[..c1.mesh.vertex_high_water as usize * 3], c2.mesh.pos[..c2.mesh.vertex_high_water as usize * 3]);
        assert_eq!(c1.report, c2.report);

        // 3. Cone: pole fan closes apex, watertight manifold
        let cone = build_cone(&ConeOptions {
            radius: 0.5,
            height: 1.0,
            ..Default::default()
        })
        .unwrap();
        let k_res = quadrangulate(&cone, &QuadOptions::new(0.2)).unwrap();
        assert_eq!(k_res.report.open_edges, 0);
        assert_eq!(k_res.report.non_manifold_edges, 0);
        assert!(k_res.report.triangles > 0);
        assert!(k_res.report.quads > 0);

        // 4. Torus: exact parity (5904 quads, 0 singularities, max edge ratio <= 2)
        let tor = build_torus(&TorusOptions {
            major: 1.0,
            minor: 0.3,
            ..Default::default()
        })
        .unwrap();
        let tres = quadrangulate(&tor, &QuadOptions::new(0.05)).unwrap();
        assert!(all_quads(&tres.mesh));
        assert_eq!(tres.report.quads, 5904);
        assert_eq!(tres.report.degenerate, 0);
        assert_eq!(tres.report.open_edges, 0);
        assert_eq!(tres.report.non_manifold_edges, 0);
        assert_eq!(tres.report.singularities, 0);
        assert!(tres.report.scaled_jacobian.min >= 0.3);
        assert!(max_edge_ratio(&tres.mesh) <= 2.0);

        // 5. Sphere: double-pole fails closed with degenerate-side
        let sph = build_sphere(&SphereOptions {
            radius: 1.0,
            ..Default::default()
        })
        .unwrap();
        let serr = quadrangulate(&sph, &QuadOptions::new(0.3)).unwrap_err();
        assert_eq!(serr.code, "model-partial");
        assert!(serr.detail_json.contains("\"brep\":\"brep-face-unsupported\""));
        assert!(serr.detail_json.contains("\"reason\":\"degenerate-side\""));
    }

    #[test]
    fn quadrangulate_boolean_holed_plate_modes_and_iso_quadric() {
        let bx = build_box(&BoxOptions {
            size: [2.6, 1.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let cyl = build_cylinder(&CylinderOptions {
            radius: 0.3,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let minus = boolean_solids(&bx, &cyl, BooleanOp::Difference).unwrap();
        assert!(!trimmed_plane_edges(&minus).is_empty());

        // Reject mode fails closed with trimmed-loop
        let rej = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::Reject,
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap_err();
        assert_eq!(rej.code, "model-partial");
        assert!(rej.detail_json.contains("\"reason\":\"trimmed-loop\""));

        // Blossom-penalty succeeds watertight
        let pen = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::BlossomPenalty,
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap();
        assert!(pen.report.quads > 0);
        assert_eq!(pen.report.open_edges, 0);
        assert_eq!(pen.report.non_manifold_edges, 0);
        assert!(!pen.face_quality.is_empty());

        // Blossom-row without fallback on narrow web fails closed with no-perfect-matching
        let row_strict = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::BlossomRow,
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap_err();
        assert_eq!(row_strict.code, "model-partial");
        assert!(row_strict.detail_json.contains("\"reason\":\"no-perfect-matching\""));

        // Blossom-row + split-3 fallback closes the narrow-web holed plate all-quad watertight
        // and runs relax_single_face_vertices (matches trimface-split3.unit.test.ts)
        let row_s3 = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::BlossomRow,
                fallback: Some(TrimmedQuadFallback::Split3),
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap();
        assert!(all_quads(&row_s3.mesh));
        assert!(row_s3.report.quads > 0);
        assert_eq!(row_s3.report.open_edges, 0);
        assert_eq!(row_s3.report.non_manifold_edges, 0);
        assert!(row_s3.face_quality.iter().any(|fq| fq.split3));

        // Concentric washer succeeds directly under BlossomRow (no split-3) and exercises
        // relax_single_face_vertices, plus QuadDominant mode on the narrow-web plate
        let outer_cyl = build_cylinder(&CylinderOptions {
            radius: 4.0,
            height: 1.0,
            ..Default::default()
        })
        .unwrap();
        let inner_cyl = build_cylinder(&CylinderOptions {
            radius: 1.0,
            height: 3.0,
            ..Default::default()
        })
        .unwrap();
        let washer = boolean_solids(&outer_cyl, &inner_cyl, BooleanOp::Difference).unwrap();
        let row_washer = quadrangulate(
            &washer,
            &QuadOptions {
                size: 0.8,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::BlossomRow,
                ..QuadOptions::new(0.8)
            },
        )
        .unwrap();
        assert!(all_quads(&row_washer.mesh));
        assert!(row_washer.report.quads > 0);
        assert_eq!(row_washer.report.open_edges, 0);
        assert_eq!(row_washer.report.non_manifold_edges, 0);
        assert!(row_washer.face_quality.iter().all(|fq| !fq.split3 && fq.row_quads > 0));

        let dom_sq = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                trimmed: TrimmedMode::QuadDominant,
                dominant_sj_floor: true,
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap();
        assert!(dom_sq.report.quads > 0);
        assert_eq!(dom_sq.report.open_edges, 0);
        assert_eq!(dom_sq.report.non_manifold_edges, 0);

        // Iso-quadric O-grid on holed plate succeeds all-quad watertight
        let iso = quadrangulate(
            &minus,
            &QuadOptions {
                size: 0.25,
                source: QuadSource::Boolean,
                iso_quadric: true,
                ..QuadOptions::new(0.25)
            },
        )
        .unwrap();
        assert!(all_quads(&iso.mesh));
        assert_eq!(iso.report.open_edges, 0);
        assert_eq!(iso.report.non_manifold_edges, 0);
        assert!(iso.report.scaled_jacobian.min >= 0.3);
    }

    #[test]
    fn quadrangulate_fillet_prism_fillet_box_rectilinear_and_hex_iso() {
        // 1. Filleted prism (rounded rectangle caps via RoundHost + iso_quadric)
        let fprism = fillet_prism(&FilletPrismOptions {
            profile: vec![[0.0, 0.0], [4.0, 0.0], [4.0, 3.0], [0.0, 3.0]],
            height: 1.0,
            radii: vec![0.5, 0.5, 0.5, 0.5],
            ..Default::default()
        })
        .unwrap();
        let fp_res = quadrangulate(
            &fprism,
            &QuadOptions {
                size: 0.5,
                iso_quadric: true,
                ..QuadOptions::new(0.5)
            },
        )
        .unwrap();
        assert!(all_quads(&fp_res.mesh));
        assert_eq!(fp_res.report.open_edges, 0);
        assert_eq!(fp_res.report.non_manifold_edges, 0);
        assert!(fp_res.report.scaled_jacobian.min >= 0.25);

        // 2. Filleted box (6 planes, 12 quarter cylinders, 8 octant spheres)
        let fbox = fillet_box(&FilletBoxOptions {
            size: [2.0, 2.0, 2.0],
            radius: 0.3,
            ..Default::default()
        })
        .unwrap();
        let fb_res = quadrangulate(&fbox, &QuadOptions::new(0.35)).unwrap();
        assert_eq!(fb_res.report.open_edges, 0);
        assert_eq!(fb_res.report.non_manifold_edges, 0);
        assert!(fb_res.report.quads > 0);

        // 3. L-shaped rectilinear prism via settle_rect + plan_rects + rect_quads
        let l_prism = build_extrude(&ExtrudeOptions {
            profile: vec![
                [0.0, 0.0],
                [4.0, 0.0],
                [4.0, 2.0],
                [2.0, 2.0],
                [2.0, 4.0],
                [0.0, 4.0],
            ],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap();
        let l_res = quadrangulate(
            &l_prism,
            &QuadOptions {
                size: 0.5,
                iso_quadric: true,
                ..QuadOptions::new(0.5)
            },
        )
        .unwrap();
        assert!(all_quads(&l_res.mesh));
        assert_eq!(l_res.report.open_edges, 0);
        assert_eq!(l_res.report.non_manifold_edges, 0);
        assert!(l_res.report.scaled_jacobian.min > 0.99);

        // 4. Triangular and hexagonal prisms under iso_quadric
        let tri_prism = build_extrude(&ExtrudeOptions {
            profile: vec![[0.0, 0.0], [2.0, 0.0], [1.0, 1.8]],
            depth: 1.0,
            ..Default::default()
        })
        .unwrap();
        let tri_res = quadrangulate(
            &tri_prism,
            &QuadOptions {
                size: 0.5,
                iso_quadric: true,
                ..QuadOptions::new(0.5)
            },
        )
        .unwrap();
        assert!(all_quads(&tri_res.mesh));
        assert_eq!(tri_res.report.open_edges, 0);

        let hex_profile: Vec<P2> = (0..6)
            .map(|k| [cos((k as f64) * PI / 3.0), sin((k as f64) * PI / 3.0)])
            .collect();
        let hex_prism = build_extrude(&ExtrudeOptions {
            profile: hex_profile,
            depth: 1.0,
            ..Default::default()
        })
        .unwrap();
        let hex_res = quadrangulate(
            &hex_prism,
            &QuadOptions {
                size: 0.5,
                iso_quadric: true,
                ..QuadOptions::new(0.5)
            },
        )
        .unwrap();
        assert!(all_quads(&hex_res.mesh));
        assert_eq!(hex_res.report.open_edges, 0);

        // 5. Frustum (unequal circles equalised by opposing_edge_pairs)
        let frustum = build_revolve(&RevolveOptions {
            profile: vec![[0.0, -0.5], [0.5, -0.5], [0.25, 0.5], [0.0, 0.5]],
            ..Default::default()
        })
        .unwrap();
        let fr_res = quadrangulate(&frustum, &QuadOptions::new(0.2)).unwrap();
        assert_eq!(fr_res.report.open_edges, 0);
        assert_eq!(fr_res.report.non_manifold_edges, 0);
    }

    #[test]
    fn quadrangulate_argument_and_source_validation() {
        let bx = build_box(&BoxOptions {
            size: [1.0, 1.0, 1.0],
            ..Default::default()
        })
        .unwrap();

        for bad_size in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let err = quadrangulate(&bx, &QuadOptions::new(bad_size)).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
            assert!(err.detail_json.contains("\"brep\":\"brep-bad-argument\""));
        }

        let bad_crease = quadrangulate(
            &bx,
            &QuadOptions {
                crease: Some(4.0),
                ..QuadOptions::new(0.5)
            },
        )
        .unwrap_err();
        assert_eq!(bad_crease.code, "model-invalid-argument");
        assert!(bad_crease.detail_json.contains("\"brep\":\"brep-bad-argument\""));

        for src in [QuadSource::Cut, QuadSource::Trim, QuadSource::Merge] {
            let err = quadrangulate(
                &bx,
                &QuadOptions {
                    source: src,
                    ..QuadOptions::new(0.5)
                },
            )
            .unwrap_err();
            assert_eq!(err.code, "model-partial");
            assert!(err
                .detail_json
                .contains("\"brep\":\"brep-quad-unsupported-source\""));
        }
    }

    #[test]
    fn relax_owned_improves_skewed_center_and_rejects_degrading_move() {
        // 2x2 unit square grid with off-center interior vertex 4 at (0.2, 0.2, 0)
        let pts: Vec<P3> = vec![
            [0.0, 0.0, 0.0], // 0
            [1.0, 0.0, 0.0], // 1
            [2.0, 0.0, 0.0], // 2
            [0.0, 1.0, 0.0], // 3
            [0.2, 0.2, 0.0], // 4 (owned interior vertex)
            [2.0, 1.0, 0.0], // 5
            [0.0, 2.0, 0.0], // 6
            [1.0, 2.0, 0.0], // 7
            [2.0, 2.0, 0.0], // 8
        ];
        let quads: Vec<[i32; 4]> = vec![
            [0, 1, 4, 3],
            [1, 2, 5, 4],
            [3, 4, 7, 6],
            [4, 5, 8, 7],
        ];
        let moved = relax_owned(&quads, &[4], |id| pts[id as usize], scaled_jacobian_fn);
        let p4 = moved.get(&4).expect("vertex 4 should move toward center");
        assert!((p4[0] - 1.0).abs() < 1e-4, "expected x ~ 1.0, got {}", p4[0]);
        assert!((p4[1] - 1.0).abs() < 1e-4, "expected y ~ 1.0, got {}", p4[1]);
        assert_eq!(p4[2], 0.0);

        // Concave L-boundary where moving an owned interior vertex to the average would fold -> fail closed (empty map)
        let concave_pts: Vec<P3> = vec![
            [0.0, 0.0, 0.0],   // 0
            [2.0, 0.0, 0.0],   // 1
            [0.3, 0.3, 0.0],   // 2 (reflex corner pulled deep inward)
            [0.0, 2.0, 0.0],   // 3
            [0.15, 0.15, 0.0], // 4 (interior vertex)
        ];
        // Two quads sharing interior vertex 4 such that average of its 2 neighbors (1 and 3) is (1,1),
        // which crosses behind reflex vertex 2 at (0.3, 0.3) and folds!
        let bad_quads: Vec<[i32; 4]> = vec![[0, 1, 2, 4], [0, 4, 2, 3]];
        let rejected = relax_owned(
            &bad_quads,
            &[4],
            |id| concave_pts[id as usize],
            scaled_jacobian_fn,
        );
        assert!(rejected.is_empty(), "folding relaxation must fail closed");
    }
}
