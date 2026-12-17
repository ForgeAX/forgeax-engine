//! Field-aligned trimmed B-Rep face quadrangulation, matching `@forgeax/engine-modeling`'s
//! `src/quad/field-quads.ts` verbatim.
//!
//! 1. Computes the 4-RoSy constrained cross field of the chosen face via [`constrained_face_field`].
//! 2. Resamples every trim loop to an even sample count preserving corners, then peels `rows`
//!    boundary quad layers via [`row_front_inner`].
//! 3. Triangulates and pairs the interior via [`quadrangulate_trimmed`] using a native Rust
//!    `pair_cost` closure measuring field misalignment (zero callback FFI), building an
//!    [`EditMesh`] together with scaled-Jacobian, irregular-vertex, and field-alignment reports.

use std::collections::{BTreeMap, BTreeSet};

use crate::brep::curves::pcurve_point;
use crate::brep::faces::face_loops;
use crate::brep::quad_tri::PatchHost;
use crate::brep::quad_trimmed::{
    quadrangulate_trimmed, row_front_inner, PairCostFn, TrimmedQuadFailure, TrimmedQuadFallback,
    TrimmedQuadOptions,
};
use crate::brep::surfaces::surface_point;
use crate::brep::tessellate_trimmed::TrimRing;
use crate::brep::types::{json_quote, BrepShape, Surface};
use crate::brep::vec::{dist3, P2, P3, PI};
use crate::dmath::{atan2, cos as dcos, hypot3};
use crate::mesh::EditMesh;
use crate::ops::bevel_full::BevelError;
use crate::quad::constrained_field::{
    constrained_face_field, ConstrainedField, ConstrainedFieldOptions, ConstrainedFieldReport,
};
use crate::quad::field::CrossField;
use crate::quad::quality::diagonal_jacobian as scaled_jacobian;
use crate::quad::trimesh::{fmt_f64_json, js_round, quad_err};

/// Interior fallback strategy when strict matching has no perfect matching (or falls below `sj_floor`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldQuadsFallback {
    /// Keep a maximum-cardinality set of pairs above the scaled-Jacobian floor and leave leftover triangles.
    Triangles,
    /// Exact all-quad fallback: split every interior triangle into three quads.
    Split3,
}

/// Options controlling [`field_quads`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FieldQuadsOptions {
    /// Forwarded to [`constrained_face_field`] (`faces` is overridden to `Some(vec![face])`).
    pub field: ConstrainedFieldOptions,
    /// Target boundary sample spacing in model units (`None` = median trim-edge length).
    pub spacing: Option<f64>,
    /// Cap on the interior triangle edge length (`None` = `1.5 * spacing`; `Some(f64::INFINITY)` leaves the coarse default).
    pub interior_spacing: Option<f64>,
    /// Boundary quad layers peeled from every loop (default `2`, at least `1`).
    pub rows: Option<usize>,
    /// Weight of the field misalignment in the interior pair cost (default `1.0`; `0.0` is the unguided baseline).
    pub alignment_weight: Option<f64>,
    /// `FieldQuadsFallback::Triangles` also takes over when the strict interior has a quad below this SJ (default `0.3`).
    pub sj_floor: Option<f64>,
    /// Cap on triangles entering the interior matching (default `1500`).
    pub max_triangles: Option<usize>,
    /// Behaviour when the interior has no perfect matching (`None` = fail closed).
    pub fallback: Option<FieldQuadsFallback>,
}

/// Summary statistics of edge misalignment in degrees mod 90 (0 = along a field axis).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AlignmentStats {
    pub edges: usize,
    pub mean: f64,
    pub p95: f64,
    pub max: f64,
}

/// Per-category edge misalignment breakdown.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AlignmentBreakdown {
    pub all: AlignmentStats,
    pub rows: AlignmentStats,
    /// Boundary-row edges lying on the trim loop.
    pub loop_edges: AlignmentStats,
    /// Rungs running across the boundary rows.
    pub rungs: AlignmentStats,
    pub interior: AlignmentStats,
}

/// Quality and field-alignment report produced by [`field_quads`].
#[derive(Debug, Clone, PartialEq)]
pub struct FieldQuadsReport {
    pub quads: usize,
    pub triangles: usize,
    pub row_quads: usize,
    pub interior_quads: usize,
    pub rows_peeled: usize,
    /// True when the interior used the quad-dominant (`Triangles`) fallback.
    pub dominant_fallback: bool,
    pub boundary_samples: usize,
    pub min_sj: f64,
    pub mean_sj: f64,
    /// Interior mesh vertices whose edge valence is not 4.
    pub irregular_vertices: usize,
    /// Field misalignment of the network's edges, in degrees mod 90.
    pub alignment: AlignmentBreakdown,
    pub field: ConstrainedFieldReport,
}

/// Successful output of [`field_quads`].
#[derive(Clone)]
pub struct FieldQuadsResult {
    pub mesh: EditMesh,
    pub field: ConstrainedField,
    pub report: FieldQuadsReport,
    /// The first `row_quad_count` mesh faces (in `mesh.faces()` order) are boundary-row quads.
    pub row_quad_count: usize,
}

impl std::fmt::Debug for FieldQuadsResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FieldQuadsResult")
            .field("vertices", &self.mesh.vertex_count())
            .field("faces", &self.mesh.face_count())
            .field("report", &self.report)
            .field("row_quad_count", &self.row_quad_count)
            .finish()
    }
}

/// Trim-ring tolerance for a loop that must close in `(u, v)`.
const CLOSE: f64 = 1e-6;
const BUDGET_POINTS: usize = 4096;
const SJ_FLOOR: f64 = 0.3;
/// Interior edge length as a multiple of the boundary spacing.
const INTERIOR_FACTOR: f64 = 1.5;
/// Substeps per trim edge when a loop is read as a dense `(u, v)` polyline.
const DENSE: usize = 6;
/// A loop vertex whose polyline turns by more than this (3D, degrees) stays a sample.
const CORNER_DEGREES: f64 = 35.0;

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

fn fail(reason: &str, extra_json: Option<&str>) -> BevelError {
    let code = match reason {
        "unknown-face" | "bad-spacing" | "bad-rows" | "bad-weight" => "model-invalid-argument",
        _ => "model-partial",
    };
    let detail_json = match extra_json {
        Some(extra) if !extra.is_empty() => format!("{{{extra},\"reason\":{}}}", json_quote(reason)),
        _ => format!("{{\"reason\":{}}}", json_quote(reason)),
    };
    quad_err(code, "a field-guided quad network on a trimmed face", detail_json)
}

struct Dense {
    uv: Vec<P2>,
    xyz: Vec<P3>,
}

/// The loop as a closed `(u, v)` polyline (last point not repeated) and its 3D surface points.
fn dense_loop(shape: &BrepShape, lp: &[usize], surface: &Surface) -> Result<Dense, ()> {
    if lp.is_empty() {
        return Err(());
    }
    let mut uv: Vec<P2> = Vec::with_capacity(lp.len() * DENSE);
    for &c in lp {
        let co = &shape.coedges[c];
        let e = shape.edges[co.edge];
        for k in 0..DENSE {
            let frac = (k as f64) / (DENSE as f64);
            let t = if co.reversed {
                e.t1 - (e.t1 - e.t0) * frac
            } else {
                e.t0 + (e.t1 - e.t0) * frac
            };
            uv.push(pcurve_point(&co.pcurve, t));
        }
    }
    let last = &shape.coedges[*lp.last().expect("loop non-empty")];
    let le = shape.edges[last.edge];
    let end = pcurve_point(&last.pcurve, if last.reversed { le.t0 } else { le.t1 });
    let first = uv[0];
    if (end[0] - first[0]).abs() > CLOSE || (end[1] - first[1]).abs() > CLOSE {
        return Err(());
    }
    let xyz: Vec<P3> = uv.iter().map(|&q| surface_point(surface, q[0], q[1])).collect();
    Ok(Dense { uv, xyz })
}

/// Even number of samples at about `spacing` apart in 3D arc length, keeping every corner.
fn resample_loop(d: &Dense, spacing: f64) -> Vec<P2> {
    let n = d.uv.len();
    let corner_cos = dcos((CORNER_DEGREES * PI) / 180.0);
    let corner_at = |i: usize| -> bool {
        let a = d.xyz[(i + n - DENSE) % n];
        let b = d.xyz[i];
        let c = d.xyz[(i + DENSE) % n];
        let u: P3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let v: P3 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
        let lu = hypot3(u[0], u[1], u[2]);
        let lv = hypot3(v[0], v[1], v[2]);
        if lu == 0.0 || lv == 0.0 {
            return false;
        }
        let cosine = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (lu * lv);
        cosine < corner_cos
    };

    let mut corners: Vec<usize> = Vec::new();
    for i in (0..n).step_by(DENSE) {
        if corner_at(i) {
            corners.push(i);
        }
    }
    let cuts: Vec<usize> = if corners.is_empty() { vec![0] } else { corners };

    let mut runs: Vec<Vec<usize>> = Vec::with_capacity(cuts.len());
    for (k, &from) in cuts.iter().enumerate() {
        let to = cuts[(k + 1) % cuts.len()];
        let mut pts: Vec<usize> = vec![from];
        let mut i = (from + 1) % n;
        while i != to || pts.len() == 1 {
            pts.push(i);
            if i == to {
                break;
            }
            i = (i + 1) % n;
        }
        if *pts.last().expect("pts non-empty") != to {
            pts.push(to);
        }
        runs.push(pts);
    }

    let lengths: Vec<f64> = runs
        .iter()
        .map(|idx| {
            let mut sum = 0.0;
            for k in 1..idx.len() {
                sum += dist3(d.xyz[idx[k - 1]], d.xyz[idx[k]]);
            }
            sum
        })
        .collect();

    let mut counts: Vec<usize> = lengths
        .iter()
        .map(|&l| (js_round(l / spacing) as usize).max(1))
        .collect();

    let total_count: usize = counts.iter().copied().sum();
    if total_count % 2 != 0 {
        let mut widest = 0usize;
        let mut gap = -1.0_f64;
        for (k, &c) in counts.iter().enumerate() {
            let g = lengths[k] / (c as f64);
            if g > gap {
                gap = g;
                widest = k;
            }
        }
        counts[widest] += 1;
    }

    let mut out: Vec<P2> = Vec::new();
    for (r, idx) in runs.iter().enumerate() {
        let mut cum: Vec<f64> = Vec::with_capacity(idx.len());
        cum.push(0.0);
        for k in 1..idx.len() {
            let prev = *cum.last().expect("cum non-empty");
            cum.push(prev + dist3(d.xyz[idx[k - 1]], d.xyz[idx[k]]));
        }
        let total = *cum.last().expect("cum non-empty");
        let m = counts[r];
        let mut seg = 0usize;
        for j in 0..m {
            let target = (total * (j as f64)) / (m as f64);
            while seg + 2 < idx.len() && cum[seg + 1] < target {
                seg += 1;
            }
            let span = cum[seg + 1] - cum[seg];
            let w = if span == 0.0 {
                0.0
            } else {
                (target - cum[seg]) / span
            };
            let a = d.uv[idx[seg]];
            let b = d.uv[idx[seg + 1]];
            out.push([a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w]);
        }
    }
    out
}

struct VecHost {
    store: Vec<P3>,
}

impl PatchHost for VecHost {
    fn position(&self, id: i32) -> P3 {
        self.store[id as usize]
    }

    fn vertex(&mut self, p: P3) -> i32 {
        let id = self.store.len() as i32;
        self.store.push(p);
        id
    }
}

struct RingsBuilt {
    rings: Vec<TrimRing>,
    spacing: f64,
}

fn rings_of(
    shape: &BrepShape,
    f: usize,
    surface: &Surface,
    spacing_option: Option<f64>,
    host: &mut VecHost,
) -> Result<RingsBuilt, BevelError> {
    let mut uses: BTreeMap<usize, usize> = BTreeMap::new();
    for c in &shape.coedges {
        *uses.entry(c.edge).or_insert(0) += 1;
    }
    let fl = face_loops(shape, f);
    let mut loops: Vec<Vec<usize>> = Vec::with_capacity(1 + fl.holes.len());
    loops.push(fl.outer);
    loops.extend(fl.holes);

    let length_of = |c: usize| -> f64 {
        let co = &shape.coedges[c];
        let e = shape.edges[co.edge];
        let mut sum = 0.0;
        let mut prev: Option<P3> = None;
        for k in 0..=8 {
            let t = e.t0 + ((e.t1 - e.t0) * (k as f64)) / 8.0;
            let uv = pcurve_point(&co.pcurve, t);
            let p = surface_point(surface, uv[0], uv[1]);
            if let Some(pr) = prev {
                sum += dist3(pr, p);
            }
            prev = Some(p);
        }
        sum
    };

    let mut lengths: Vec<f64> = Vec::new();
    for lp in &loops {
        for &c in lp {
            let co = &shape.coedges[c];
            if shape.edges[co.edge].curve < 0 {
                return Err(fail("degenerate-edge", Some(&format!("\"coedge\":{c}"))));
            }
            if uses.get(&co.edge).copied().unwrap_or(0) != 1 {
                return Err(fail("shared-edge", Some(&format!("\"edge\":{}", co.edge))));
            }
            lengths.push(length_of(c));
        }
    }
    lengths.sort_by(f64::total_cmp);
    let spacing = match spacing_option {
        Some(s) => s,
        None => lengths.get(lengths.len() / 2).copied().unwrap_or(0.0),
    };
    if !(spacing > 0.0) || !spacing.is_finite() {
        return Err(fail(
            "bad-spacing",
            Some(&format!("\"spacing\":{}", fmt_f64_json(spacing))),
        ));
    }

    let mut rings: Vec<TrimRing> = Vec::with_capacity(loops.len());
    for lp in &loops {
        let dense = dense_loop(shape, lp, surface)
            .map_err(|()| fail("loop-not-closed", Some(&format!("\"face\":{f}"))))?;
        let uv = resample_loop(&dense, spacing);
        let mut ids: Vec<i32> = Vec::with_capacity(uv.len());
        for &q in &uv {
            ids.push(host.vertex(surface_point(surface, q[0], q[1])));
        }
        rings.push(TrimRing { uv, ids });
    }
    Ok(RingsBuilt { rings, spacing })
}

/// Nearest-centroid field lookup returning the orthogonal in-plane axes `{q, s = n x q}`.
struct FieldProbe<'a> {
    field: &'a CrossField,
    centroids: Vec<f64>,
    count: usize,
}

impl<'a> FieldProbe<'a> {
    fn new(field: &'a CrossField) -> Self {
        let m = &field.mesh;
        let count = m.triangles.len() / 3;
        let mut centroids = vec![0.0; 3 * count];
        for t in 0..count {
            for k in 0..3 {
                let v = m.triangles[3 * t + k] as usize;
                for a in 0..3 {
                    centroids[3 * t + a] += m.positions[3 * v + a] / 3.0;
                }
            }
        }
        Self {
            field,
            centroids,
            count,
        }
    }

    fn axes(&self, p: P3) -> (P3, P3) {
        let mut best = 0usize;
        let mut best_d = f64::INFINITY;
        for t in 0..self.count {
            let dx = self.centroids[3 * t] - p[0];
            let dy = self.centroids[3 * t + 1] - p[1];
            let dz = self.centroids[3 * t + 2] - p[2];
            let d = dx * dx + dy * dy + dz * dz;
            if d < best_d {
                best_d = d;
                best = t;
            }
        }
        let q: P3 = [
            self.field.direction[3 * best],
            self.field.direction[3 * best + 1],
            self.field.direction[3 * best + 2],
        ];
        let n: P3 = [
            self.field.normal[3 * best],
            self.field.normal[3 * best + 1],
            self.field.normal[3 * best + 2],
        ];
        let s: P3 = [
            n[1] * q[2] - n[2] * q[1],
            n[2] * q[0] - n[0] * q[2],
            n[0] * q[1] - n[1] * q[0],
        ];
        (q, s)
    }
}

/// Angle in degrees, folded into `[0, 45]`, between segment `a -> b` and the nearest field axis at its midpoint.
#[inline]
fn misalignment(probe: &FieldProbe<'_>, a: P3, b: P3) -> f64 {
    let e: P3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let mid: P3 = [
        (a[0] + b[0]) * 0.5,
        (a[1] + b[1]) * 0.5,
        (a[2] + b[2]) * 0.5,
    ];
    let (q, s) = probe.axes(mid);
    let x = e[0] * q[0] + e[1] * q[1] + e[2] * q[2];
    let y = e[0] * s[0] + e[1] * s[1] + e[2] * s[2];
    let r = atan2(y, x).abs() % (PI / 2.0);
    let fold = if r > PI / 4.0 { PI / 2.0 - r } else { r };
    (fold * 180.0) / PI
}

fn stats(values: &[f64]) -> AlignmentStats {
    if values.is_empty() {
        return AlignmentStats {
            edges: 0,
            mean: 0.0,
            p95: 0.0,
            max: 0.0,
        };
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let sum: f64 = sorted.iter().copied().sum();
    let mean = sum / (sorted.len() as f64);
    let p95_idx = ((0.95 * (sorted.len() as f64)).floor() as usize).min(sorted.len() - 1);
    AlignmentStats {
        edges: sorted.len(),
        mean,
        p95: sorted[p95_idx],
        max: *sorted.last().expect("sorted non-empty"),
    }
}

fn format_trimmed_failure(err: &TrimmedQuadFailure) -> (String, String) {
    let reason = format!("quad-{}", err.reason_str());
    let extra = match err {
        TrimmedQuadFailure::OddRingCount { count } => format!("\"count\":{count}"),
        TrimmedQuadFailure::TrimTriangulation { detail } => {
            format!("\"detail\":{}", json_quote(detail))
        }
        TrimmedQuadFailure::MatchingTooLarge { triangles } => {
            format!("\"triangles\":{triangles}")
        }
        _ => String::new(),
    };
    (reason, extra)
}

/// Build a field-guided quad network on one trimmed NURBS or planar face of `shape`.
pub fn field_quads(
    shape: &BrepShape,
    face: usize,
    options: &FieldQuadsOptions,
) -> Result<FieldQuadsResult, BevelError> {
    let rows = options.rows.unwrap_or(2);
    let weight = options.alignment_weight.unwrap_or(1.0);
    if rows < 1 {
        return Err(fail("bad-rows", Some(&format!("\"rows\":{rows}"))));
    }
    if !weight.is_finite() || weight < 0.0 {
        return Err(fail(
            "bad-weight",
            Some(&format!("\"weight\":{}", fmt_f64_json(weight))),
        ));
    }
    let Some(f) = shape.faces.get(face) else {
        return Err(fail("unknown-face", Some(&format!("\"face\":{face}"))));
    };
    let surface = &shape.surfaces[f.surface];
    if !matches!(surface, Surface::Nurbs(_) | Surface::Plane { .. }) {
        return Err(fail(
            "surface-kind",
            Some(&format!("\"kind\":{}", json_quote(surface.kind_str()))),
        ));
    }

    let mut field_opts = options.field.clone();
    field_opts.faces = Some(vec![face]);
    let field = constrained_face_field(shape, &field_opts)?;
    let probe = FieldProbe::new(&field.field);

    let mut host = VecHost { store: Vec::new() };
    let base = rings_of(shape, face, surface, options.spacing, &mut host)?;
    let mut rings = base.rings;
    let boundary_samples: usize = rings.iter().map(|r| r.uv.len()).sum();
    if boundary_samples > BUDGET_POINTS {
        return Err(fail(
            "quad-matching-too-large",
            Some(&format!("\"boundarySamples\":{boundary_samples}")),
        ));
    }

    let mut row_quads: Vec<[i32; 4]> = Vec::new();
    let mut peeled = 0usize;
    for layer in 0..rows {
        let Ok(row) = row_front_inner(&rings) else {
            if layer == 0 {
                return Err(fail(
                    "row-front-collision",
                    Some(&format!("\"layer\":{layer}")),
                ));
            }
            break;
        };
        if row.skipped.iter().all(|&s| s) {
            break;
        }
        let mut next: Vec<TrimRing> = Vec::with_capacity(rings.len());
        for (r, ring) in rings.iter().enumerate() {
            if row.skipped[r] {
                next.push(ring.clone());
                continue;
            }
            let inner = &row.inner[r];
            let n = ring.uv.len();
            let mut inner_ids: Vec<i32> = Vec::with_capacity(n);
            for &p in inner {
                inner_ids.push(host.vertex(surface_point(surface, p[0], p[1])));
            }
            for k in 0..n {
                let a = ring.uv[k];
                let b = ring.uv[(k + 1) % n];
                let c = inner[(k + 1) % n];
                let quad = [
                    ring.ids[k],
                    ring.ids[(k + 1) % n],
                    inner_ids[(k + 1) % n],
                    inner_ids[k],
                ];
                let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
                row_quads.push(if area >= 0.0 {
                    quad
                } else {
                    [quad[3], quad[2], quad[1], quad[0]]
                });
            }
            next.push(TrimRing {
                uv: inner.clone(),
                ids: inner_ids,
            });
        }
        rings = next;
        peeled += 1;
    }

    let pair_cost_closure = |corners: &[P3; 4]| -> f64 {
        let mut sum = 0.0;
        for k in 0..4 {
            sum += misalignment(&probe, corners[k], corners[(k + 1) % 4]) / 45.0;
        }
        (weight * sum) / 4.0
    };
    let pair_cost: Option<PairCostFn<'_>> = if weight == 0.0 {
        None
    } else {
        Some(&pair_cost_closure)
    };
    let interior_spacing = options
        .interior_spacing
        .unwrap_or(INTERIOR_FACTOR * base.spacing);
    let max_triangles = options.max_triangles.unwrap_or(1500);

    let first_opts = TrimmedQuadOptions {
        angle: PI / 6.0,
        max_points: BUDGET_POINTS,
        max_triangles,
        penalty: false,
        dominant: false,
        dominant_sj_floor: false,
        row_front: false,
        sj_floor: false,
        global_match: true,
        fallback: if options.fallback == Some(FieldQuadsFallback::Split3) {
            Some(TrimmedQuadFallback::Split3)
        } else {
            None
        },
        pair_cost,
        spacing: Some(interior_spacing),
    };

    let mut built = quadrangulate_trimmed(surface, &rings, &mut host, &first_opts);
    let mut used_fallback = false;
    let floor = options.sj_floor.unwrap_or(SJ_FLOOR);
    if options.fallback == Some(FieldQuadsFallback::Triangles) {
        let trigger = match &built {
            Ok(v) => {
                let mut min_sj = 1.0_f64;
                if !v.quads.is_empty() {
                    min_sj = f64::INFINITY;
                    for q in &v.quads {
                        let pts = q.map(|id| host.position(id));
                        min_sj = js_min(min_sj, scaled_jacobian(&pts));
                    }
                }
                min_sj < floor
            }
            Err(TrimmedQuadFailure::NoPerfectMatching) => true,
            Err(_) => false,
        };
        if trigger {
            let dom_opts = TrimmedQuadOptions {
                angle: PI / 6.0,
                max_points: BUDGET_POINTS,
                max_triangles,
                penalty: false,
                dominant: true,
                dominant_sj_floor: true,
                row_front: false,
                sj_floor: false,
                global_match: false,
                fallback: None,
                pair_cost,
                spacing: Some(interior_spacing),
            };
            built = quadrangulate_trimmed(surface, &rings, &mut host, &dom_opts);
            used_fallback = true;
        }
    }

    let built = match built {
        Ok(b) => b,
        Err(e) => {
            let (reason, extra) = format_trimmed_failure(&e);
            return Err(fail(&reason, if extra.is_empty() { None } else { Some(&extra) }));
        }
    };

    let flip = f.reversed;
    let mut mesh = EditMesh::new();
    let mut mesh_of: BTreeMap<i32, i32> = BTreeMap::new();
    let mut vertex_of = |mesh: &mut EditMesh, id: i32| -> i32 {
        if let Some(&m) = mesh_of.get(&id) {
            return m;
        }
        let p = host.position(id);
        let m = mesh
            .add_vertex(p[0], p[1], p[2])
            .expect("EditMesh vertex capacity exceeded");
        mesh_of.insert(id, m);
        m
    };

    let mut all_quads: Vec<[i32; 4]> = Vec::with_capacity(row_quads.len() + built.quads.len());
    all_quads.extend_from_slice(&row_quads);
    all_quads.extend_from_slice(&built.quads);

    let mut polygons: Vec<Vec<i32>> = Vec::with_capacity(all_quads.len() + built.singles.len());
    for q in &all_quads {
        polygons.push(q.to_vec());
    }
    for t in &built.singles {
        polygons.push(t.to_vec());
    }

    for poly in &polygons {
        let oriented: Vec<i32> = if flip {
            poly.iter()
                .rev()
                .map(|&id| vertex_of(&mut mesh, id))
                .collect()
        } else {
            poly.iter().map(|&id| vertex_of(&mut mesh, id)).collect()
        };
        if let Err(err) = mesh.add_face(&oriented, 0) {
            let cause = match err.code {
                crate::error::KernelErrorCode::InvalidArgument => "model-invalid-argument",
                crate::error::KernelErrorCode::InvalidHandle => "model-invalid-handle",
                crate::error::KernelErrorCode::InvalidValue => "model-invalid-argument",
                crate::error::KernelErrorCode::Precondition => "model-precondition",
                crate::error::KernelErrorCode::Degenerate => "model-degenerate",
                crate::error::KernelErrorCode::SelectionEmpty => "model-selection-empty",
                crate::error::KernelErrorCode::SelectionCardinality => {
                    "model-selection-cardinality"
                }
                crate::error::KernelErrorCode::WorkBudget => "model-work-budget",
                crate::error::KernelErrorCode::Cancelled => "model-cancelled",
                crate::error::KernelErrorCode::CapabilityUnavailable => "model-partial",
                crate::error::KernelErrorCode::Internal => "model-internal",
                crate::error::KernelErrorCode::OpNoEffect => "model-no-effect",
            };
            return Err(fail(
                "mesh-not-manifold",
                Some(&format!("\"cause\":{}", json_quote(cause))),
            ));
        }
    }

    let mut sj_min = f64::INFINITY;
    let mut sj_sum = 0.0_f64;
    for q in &all_quads {
        let pts = q.map(|id| host.position(id));
        let s = scaled_jacobian(&pts);
        sj_min = js_min(sj_min, s);
        sj_sum += s;
    }

    let mut row_edges: Vec<f64> = Vec::with_capacity(row_quads.len() * 4);
    let mut along_loop: Vec<f64> = Vec::with_capacity(row_quads.len());
    let mut rungs: Vec<f64> = Vec::with_capacity(row_quads.len());
    for q in &row_quads {
        for k in 0..4 {
            row_edges.push(misalignment(
                &probe,
                host.position(q[k]),
                host.position(q[(k + 1) % 4]),
            ));
        }
        along_loop.push(misalignment(&probe, host.position(q[0]), host.position(q[1])));
        rungs.push(misalignment(&probe, host.position(q[1]), host.position(q[2])));
    }

    let mut interior_edges: Vec<f64> =
        Vec::with_capacity(built.quads.len() * 4 + built.singles.len() * 3);
    for q in &built.quads {
        for k in 0..4 {
            interior_edges.push(misalignment(
                &probe,
                host.position(q[k]),
                host.position(q[(k + 1) % 4]),
            ));
        }
    }
    for t in &built.singles {
        for k in 0..3 {
            interior_edges.push(misalignment(
                &probe,
                host.position(t[k]),
                host.position(t[(k + 1) % 3]),
            ));
        }
    }

    let mut all_edges: Vec<f64> = Vec::with_capacity(row_edges.len() + interior_edges.len());
    all_edges.extend_from_slice(&row_edges);
    all_edges.extend_from_slice(&interior_edges);

    let mut valence: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
    let mut boundary_edge: BTreeMap<(i32, i32), usize> = BTreeMap::new();
    for poly in &polygons {
        let len = poly.len();
        for k in 0..len {
            let v = poly[k];
            let w = poly[(k + 1) % len];
            valence.entry(v).or_default().insert(w);
            valence.entry(w).or_default().insert(v);
            let key = if v < w { (v, w) } else { (w, v) };
            *boundary_edge.entry(key).or_insert(0) += 1;
        }
    }
    let mut on_boundary: BTreeSet<i32> = BTreeSet::new();
    for ((a, b), count) in boundary_edge {
        if count == 1 {
            on_boundary.insert(a);
            on_boundary.insert(b);
        }
    }
    let mut irregular = 0usize;
    for (v, ns) in &valence {
        if !on_boundary.contains(v) && ns.len() != 4 {
            irregular += 1;
        }
    }

    let row_quad_count = row_quads.len();
    let quads = all_quads.len();
    let field_report = field.report.clone();
    Ok(FieldQuadsResult {
        mesh,
        field,
        row_quad_count,
        report: FieldQuadsReport {
            quads,
            triangles: built.singles.len(),
            row_quads: row_quad_count,
            interior_quads: built.quads.len(),
            rows_peeled: peeled,
            dominant_fallback: used_fallback,
            boundary_samples,
            min_sj: if quads == 0 { 0.0 } else { sj_min },
            mean_sj: if quads == 0 {
                0.0
            } else {
                sj_sum / (quads as f64)
            },
            irregular_vertices: irregular,
            alignment: AlignmentBreakdown {
                all: stats(&all_edges),
                rows: stats(&row_edges),
                loop_edges: stats(&along_loop),
                rungs: stats(&rungs),
                interior: stats(&interior_edges),
            },
            field: field_report,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::surfaces::{make_frame, surface_point};
    use crate::brep::types::{Coedge, Curve, Edge, Face, Loop, PCurve, Shell, Surface, Vertex};
    use crate::brep::vec::TWO_PI;
    use crate::dmath::{cos, sin};
    use crate::nurbs::types::{NurbsCurve, NurbsSurface};

    /// Build a single planar [0, 30] x [0, 20] plate face with two circular holes (no shared edges).
    fn single_holed_plate() -> BrepShape {
        let frame = make_frame([0.0; 3], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0]));
        let plane = Surface::Plane { frame };

        let mut vertices = Vec::new();
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        let mut coedges = Vec::new();

        let outer_pts: [P2; 4] = [[0.0, 0.0], [30.0, 0.0], [30.0, 20.0], [0.0, 20.0]];
        for &[u, v] in &outer_pts {
            vertices.push(Vertex {
                p: [u, v, 0.0],
                tol: 1e-6,
            });
        }
        for k in 0..4 {
            let a = outer_pts[k];
            let b = outer_pts[(k + 1) % 4];
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let len = hypot3(dx, dy, 0.0);
            let ci = curves.len() as i32;
            curves.push(Curve::Line {
                o: [a[0], a[1], 0.0],
                d: [dx / len, dy / len, 0.0],
            });
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: len,
                v0: k,
                v1: (k + 1) % 4,
                tol: 1e-6,
            });
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [dx / len, dy / len],
                },
            });
        }

        let mut loops = vec![Loop {
            coedges: vec![0, 1, 2, 3],
            outer: true,
        }];

        for &(cx, cy, r) in &[(10.0, 10.0, 2.5), (20.0, 10.0, 2.5)] {
            let v_idx = vertices.len();
            vertices.push(Vertex {
                p: [cx + r, cy, 0.0],
                tol: 1e-6,
            });
            let ci = curves.len() as i32;
            curves.push(Curve::Circle {
                frame: make_frame([cx, cy, 0.0], [0.0, 0.0, 1.0], Some([1.0, 0.0, 0.0])),
                radius: r,
            });
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: TWO_PI,
                v0: v_idx,
                v1: v_idx,
                tol: 1e-6,
            });
            let co_idx = coedges.len();
            coedges.push(Coedge {
                edge: ei,
                reversed: true,
                pcurve: PCurve::Circle {
                    c: [cx, cy],
                    r,
                    phase: 0.0,
                    dir: 1,
                },
            });
            loops.push(Loop {
                coedges: vec![co_idx],
                outer: false,
            });
        }

        let loop_ids: Vec<usize> = (0..loops.len()).collect();
        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![plane],
            edges,
            coedges,
            loops,
            faces: vec![Face {
                surface: 0,
                loops: loop_ids,
                reversed: false,
                label: "plate".to_string(),
                role: "body".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    /// Build a single domed NURBS patch [0, 30] x [0, 30] with a centred hole.
    fn single_domed_nurbs_patch() -> BrepShape {
        let mut points: Vec<P3> = Vec::with_capacity(9);
        for i in 0..3 {
            let x = (i as f64) * 15.0;
            for j in 0..3 {
                let y = (j as f64) * 15.0;
                let z = if i == 1 && j == 1 {
                    3.0
                } else if i == 1 || j == 1 {
                    1.2
                } else {
                    0.0
                };
                points.push([x, y, z]);
            }
        }
        let surf = Surface::Nurbs(NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points,
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        });

        let make_nurbs_edge = |a_uv: P2, b_uv: P2| -> Curve {
            let p0 = surface_point(&surf, a_uv[0], a_uv[1]);
            let pm = surface_point(&surf, (a_uv[0] + b_uv[0]) * 0.5, (a_uv[1] + b_uv[1]) * 0.5);
            let p1 = surface_point(&surf, b_uv[0], b_uv[1]);
            let ctrl = [
                2.0 * pm[0] - 0.5 * (p0[0] + p1[0]),
                2.0 * pm[1] - 0.5 * (p0[1] + p1[1]),
                2.0 * pm[2] - 0.5 * (p0[2] + p1[2]),
            ];
            Curve::Nurbs(NurbsCurve {
                degree: 2,
                points: vec![p0, ctrl, p1],
                weights: None,
                knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            })
        };

        let mut vertices = Vec::new();
        let mut curves = Vec::new();
        let mut edges = Vec::new();
        let mut coedges = Vec::new();

        let corners: [P2; 4] = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        for &[u, v] in &corners {
            vertices.push(Vertex {
                p: surface_point(&surf, u, v),
                tol: 1e-6,
            });
        }
        for k in 0..4 {
            let a = corners[k];
            let b = corners[(k + 1) % 4];
            let ci = curves.len() as i32;
            curves.push(make_nurbs_edge(a, b));
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: k,
                v1: (k + 1) % 4,
                tol: 1e-6,
            });
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
        }

        // Smooth circular hole in UV around (0.5, 0.5) r=0.14 as 12-gon
        let h_n = 12usize;
        let h_base = vertices.len();
        let h_uv: Vec<P2> = (0..h_n)
            .map(|k| {
                let ang = -((k as f64) * TWO_PI / (h_n as f64));
                [0.5 + 0.14 * cos(ang), 0.5 + 0.14 * sin(ang)]
            })
            .collect();
        for &[u, v] in &h_uv {
            vertices.push(Vertex {
                p: surface_point(&surf, u, v),
                tol: 1e-6,
            });
        }
        let mut h_coedges = Vec::with_capacity(h_n);
        for k in 0..h_n {
            let a = h_uv[k];
            let b = h_uv[(k + 1) % h_n];
            let ci = curves.len() as i32;
            curves.push(make_nurbs_edge(a, b));
            let ei = edges.len();
            edges.push(Edge {
                curve: ci,
                t0: 0.0,
                t1: 1.0,
                v0: h_base + k,
                v1: h_base + (k + 1) % h_n,
                tol: 1e-6,
            });
            let co_idx = coedges.len();
            coedges.push(Coedge {
                edge: ei,
                reversed: false,
                pcurve: PCurve::Line {
                    o: a,
                    d: [b[0] - a[0], b[1] - a[1]],
                },
            });
            h_coedges.push(co_idx);
        }

        BrepShape {
            tol: 1e-6,
            max_tol: 1e-4,
            vertices,
            curves,
            surfaces: vec![surf],
            edges,
            coedges,
            loops: vec![
                Loop {
                    coedges: vec![0, 1, 2, 3],
                    outer: true,
                },
                Loop {
                    coedges: h_coedges,
                    outer: false,
                },
            ],
            faces: vec![Face {
                surface: 0,
                loops: vec![0, 1],
                reversed: false,
                label: "dome".to_string(),
                role: "skin".to_string(),
            }],
            shells: vec![Shell { faces: vec![0] }],
        }
    }

    #[test]
    fn field_quads_on_holed_plate_and_curved_nurbs_dome() {
        let plate = single_holed_plate();
        let res = field_quads(
            &plate,
            0,
            &FieldQuadsOptions {
                spacing: Some(2.5),
                fallback: Some(FieldQuadsFallback::Triangles),
                ..Default::default()
            },
        )
        .expect("field_quads on holed plate");
        assert_eq!(res.report.rows_peeled, 2);
        assert_eq!(res.report.row_quads, res.row_quad_count);
        assert!(res.report.quads > 0);
        assert!(res.report.min_sj >= 0.3);
        assert_eq!(res.mesh.face_count(), res.report.quads + res.report.triangles);
        assert_eq!(res.report.field.singularities_in_zone, 0);
        assert!(res.report.field.hard_segments > 0);
        assert!(res.report.alignment.rows.mean < 15.0);

        // Curved NURBS dome with hole + determinism check
        let dome = single_domed_nurbs_patch();
        let a = field_quads(
            &dome,
            0,
            &FieldQuadsOptions {
                spacing: Some(3.0),
                fallback: Some(FieldQuadsFallback::Triangles),
                ..Default::default()
            },
        )
        .expect("field_quads on domed NURBS patch");
        assert!(a.report.row_quads > 0);
        assert!(a.report.min_sj >= 0.3);
        assert!(a.report.alignment.rows.mean < 15.0);
        assert!(a.report.alignment.loop_edges.max < 25.0);

        let b = field_quads(
            &dome,
            0,
            &FieldQuadsOptions {
                spacing: Some(3.0),
                fallback: Some(FieldQuadsFallback::Triangles),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(a.report, b.report);
    }

    #[test]
    fn field_quads_rejects_bad_arguments_and_shared_edges() {
        let plate = single_holed_plate();

        let bad_face = field_quads(&plate, 9, &FieldQuadsOptions::default()).unwrap_err();
        assert_eq!(bad_face.code, "model-invalid-argument");
        assert!(bad_face.detail_json.contains("\"unknown-face\""));

        let bad_rows = field_quads(
            &plate,
            0,
            &FieldQuadsOptions {
                rows: Some(0),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_rows.code, "model-invalid-argument");
        assert!(bad_rows.detail_json.contains("\"bad-rows\""));

        let bad_spacing = field_quads(
            &plate,
            0,
            &FieldQuadsOptions {
                spacing: Some(-1.0),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_spacing.code, "model-invalid-argument");
        assert!(bad_spacing.detail_json.contains("\"bad-spacing\""));

        let bad_weight = field_quads(
            &plate,
            0,
            &FieldQuadsOptions {
                alignment_weight: Some(-1.0),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(bad_weight.code, "model-invalid-argument");
        assert!(bad_weight.detail_json.contains("\"bad-weight\""));

        // Closed solid face has shared edges -> fails closed with shared-edge
        let bx = crate::brep::build::build_box(&crate::brep::build::BoxOptions {
            size: [4.0, 4.0, 1.0],
            ..Default::default()
        })
        .unwrap();
        let shared = field_quads(&bx, 0, &FieldQuadsOptions::default()).unwrap_err();
        assert_eq!(shared.code, "model-partial");
        assert!(shared.detail_json.contains("\"shared-edge\""));
    }
}
