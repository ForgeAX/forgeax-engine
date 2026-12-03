//! Reflection, isophote, and plane-section highlight line extraction and cross-patch
//! chaining, matching `packages/modeling/src/highlight-lines.ts`.

use std::collections::BTreeMap;
use std::f64::consts::PI;

use crate::dmath::{atan2, cos};
use crate::nurbs::basis::{check_surface, surface_domain};
use crate::nurbs::construct::{approximate, parameters_of};
use crate::nurbs::eval::{surface_derivatives, surface_point};
use crate::nurbs::types::{ApproximateOptions, Parametrization};

use super::analysis::{reflection_phase, ReflectionPhase, ZebraOptions};
use super::types::{
    cross3, dist3, dot3, fmt_json_f64, fmt_json_slice, invalid_arg, norm3, with_detail_kv,
    BevelError, NurbsCurve, NurbsSurface, P3,
};

/// Grid cells per patch direction for marching squares.
const CELLS: usize = 64;
const BISECTIONS: usize = 30;
/// Fitted control points per traced point, and their cap.
const POINTS_PER_CONTROL: usize = 3;
const MAX_CONTROL: usize = 48;
/// Chains shorter than this fraction of the scene diagonal, or with fewer points, are skipped.
const MIN_LENGTH: f64 = 0.01;
const MIN_POINTS: usize = 8;
/// Traced points closer than this share of the median spacing to the last kept one are dropped.
const SPACING: f64 = 0.5;
/// Reflected rays within this angle (degrees) of the stripe axis are not sampled.
const POLE_DEG: f64 = 5.0;

/// Corners of a cell's edges: e0 c0-c1, e1 c1-c2, e2 c3-c2, e3 c0-c3.
const EDGE_CORNERS: [(usize, usize); 4] = [(0, 1), (1, 2), (3, 2), (0, 3)];
/// The two edges around each corner.
const CORNER_EDGES: [(usize, usize); 4] = [(3, 0), (0, 1), (1, 2), (2, 3)];

/// Highlight-line field specification: reflection (zebra borders), view-independent isophotes,
/// or parallel plane sections.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum HighlightFieldOptions {
    Reflection(ZebraOptions),
    Isophote {
        direction: P3,
        /// Angle between neighbouring isophotes in degrees, in `(0, 90]`.
        step: f64,
    },
    Section {
        normal: P3,
        /// Distance between neighbouring planes in meters (`> 0`).
        step: f64,
        /// Plane offset of level 0 along `normal` in meters (default `0.0`).
        origin: Option<f64>,
    },
}

/// Options for [`field_of`], [`trace_highlights`], and [`highlight_lines`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HighlightOptions {
    pub field: HighlightFieldOptions,
    /// Largest distance between line ends chained across patch boundaries, meters
    /// (default `1e-6 * diagonal`).
    pub weld: Option<f64>,
}

impl HighlightOptions {
    pub fn reflection(options: ZebraOptions) -> Self {
        Self {
            field: HighlightFieldOptions::Reflection(options),
            weld: None,
        }
    }

    pub fn isophote(direction: P3, step: f64) -> Self {
        Self {
            field: HighlightFieldOptions::Isophote { direction, step },
            weld: None,
        }
    }

    pub fn section(normal: P3, step: f64, origin: Option<f64>) -> Self {
        Self {
            field: HighlightFieldOptions::Section {
                normal,
                step,
                origin,
            },
            weld: None,
        }
    }
}

/// Fitted highlight curve, its reported level, and the patch indices crossed in order.
#[derive(Debug, Clone, PartialEq)]
pub struct HighlightLine {
    /// Cubic least-squares fit of the traced points.
    pub curve: NurbsCurve,
    /// Level value: degrees for reflection/isophote, plane offset in meters for section.
    pub level: f64,
    /// Indices of the patches the line crosses, in crossing order.
    pub patches: Vec<usize>,
}

/// A traced point lying on an exact level of a patch.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HighlightPoint {
    pub p: P3,
    pub n: P3,
    pub patch: usize,
    pub u: f64,
    pub v: f64,
    /// Whether the point lies on a boundary side of its patch.
    pub side: bool,
}

/// A traced highlight polyline, chained across patch boundaries.
#[derive(Debug, Clone, PartialEq)]
pub struct HighlightTrace {
    pub level: i64,
    pub points: Vec<HighlightPoint>,
}

/// Output of [`trace_highlights`] / [`trace_highlights_with_skip`].
#[derive(Debug, Clone, PartialEq)]
pub struct TracedHighlights {
    pub traces: Vec<HighlightTrace>,
    pub step: f64,
    pub origin: f64,
    pub diagonal: f64,
}

/// Compiled scalar field for highlight tracing and joint-jump evaluation.
#[derive(Debug, Clone)]
pub enum HighlightField {
    Reflection {
        reflection: ReflectionPhase,
        pole_cos: f64,
        step: f64,
    },
    Isophote {
        direction: P3,
        table: Vec<(i64, f64)>,
        step: f64,
    },
    Section {
        normal: P3,
        step: f64,
        origin: f64,
    },
}

impl HighlightField {
    /// Scalar field value at point `p` with unit normal `n` (`NaN` where undefined, e.g. reflection pole).
    #[inline]
    pub fn value(&self, p: P3, n: P3) -> f64 {
        match self {
            Self::Reflection {
                reflection,
                pole_cos,
                ..
            } => {
                if reflection.axial(p, n) > *pole_cos {
                    f64::NAN
                } else {
                    reflection.phase(p, n)
                }
            }
            Self::Isophote { direction, .. } => dot3(n, *direction),
            Self::Section { normal, .. } => dot3(p, *normal),
        }
    }

    /// Field expressed in line spacings, used to measure joint jumps.
    #[inline]
    pub fn coordinate(&self, p: P3, n: P3) -> f64 {
        match self {
            Self::Reflection { .. } => self.value(p, n),
            Self::Isophote {
                direction, step, ..
            } => (atan2(norm3(cross3(n, *direction)), dot3(n, *direction)) * 180.0) / PI / *step,
            Self::Section {
                normal,
                step,
                origin,
            } => (dot3(p, *normal) - *origin) / *step,
        }
    }

    /// Level indices and target scalar values crossing `(lo, hi]`.
    pub fn levels(&self, lo: f64, hi: f64) -> Vec<(i64, f64)> {
        match self {
            Self::Reflection { .. } => {
                let first_f = lo.floor() + 1.0;
                if !first_f.is_finite() || !hi.is_finite() {
                    return Vec::new();
                }
                let mut out = Vec::new();
                let mut k = first_f as i64;
                while (k as f64) <= hi {
                    out.push((k, k as f64));
                    k += 1;
                }
                out
            }
            Self::Isophote { table, .. } => table
                .iter()
                .copied()
                .filter(|&(_, c)| lo < c && c <= hi)
                .collect(),
            Self::Section { step, origin, .. } => {
                let first_f = ((lo - *origin) / *step).floor() + 1.0;
                let last_f = ((hi - *origin) / *step).floor();
                if !first_f.is_finite() || !last_f.is_finite() {
                    return Vec::new();
                }
                let first = first_f as i64;
                let last = last_f as i64;
                let mut out = Vec::new();
                for k in first..=last {
                    out.push((k, *origin + (k as f64) * *step));
                }
                out
            }
        }
    }

    /// Reported value per level index (degrees for reflection/isophote, meters for section).
    #[inline]
    pub fn step(&self) -> f64 {
        match self {
            Self::Reflection { step, .. }
            | Self::Isophote { step, .. }
            | Self::Section { step, .. } => *step,
        }
    }

    /// Reported value at level index 0 (`0.0` for reflection/isophote, `origin` for section).
    #[inline]
    pub fn origin(&self) -> f64 {
        match self {
            Self::Reflection { .. } | Self::Isophote { .. } => 0.0,
            Self::Section { origin, .. } => *origin,
        }
    }

    /// Value range of a branch cut (`f64::INFINITY` when single-valued).
    #[inline]
    pub fn period(&self) -> f64 {
        match self {
            Self::Reflection { reflection, .. } => reflection.period,
            Self::Isophote { .. } | Self::Section { .. } => f64::INFINITY,
        }
    }
}

/// Validate highlight options and construct the scalar [`HighlightField`].
pub fn field_of(options: &HighlightOptions) -> Result<HighlightField, BevelError> {
    match options.field {
        HighlightFieldOptions::Reflection(zebra) => {
            let reflection = reflection_phase(&zebra)?;
            let pole_cos = cos((POLE_DEG * PI) / 180.0);
            Ok(HighlightField::Reflection {
                reflection,
                pole_cos,
                step: zebra.width.unwrap_or(4.0),
            })
        }
        HighlightFieldOptions::Isophote { direction: d, step } => {
            if !(step.is_finite() && step > 0.0 && step <= 90.0) {
                return Err(invalid_arg(
                    "isophote step is in (0, 90] degrees",
                    format!("{{\"step\":{}}}", fmt_json_f64(step)),
                ));
            }
            let len = if d.iter().all(|v| v.is_finite()) {
                norm3(d)
            } else {
                0.0
            };
            if !(len > 0.0) {
                return Err(invalid_arg(
                    "isophote direction is a nonzero vector",
                    format!("{{\"direction\":{}}}", fmt_json_slice(&d)),
                ));
            }
            let direction = [d[0] / len, d[1] / len, d[2] / len];
            // n . direction = 1 and = -1 are single points, not lines.
            let mut table = Vec::new();
            let mut k = 1i64;
            while (k as f64) * step < 180.0 {
                table.push((k, cos(((k as f64) * step * PI) / 180.0)));
                k += 1;
            }
            Ok(HighlightField::Isophote {
                direction,
                table,
                step,
            })
        }
        HighlightFieldOptions::Section {
            normal: n,
            step,
            origin,
        } => {
            if !(step.is_finite() && step > 0.0) {
                return Err(invalid_arg(
                    "section step is a positive finite distance in meters",
                    format!("{{\"step\":{}}}", fmt_json_f64(step)),
                ));
            }
            let scale = if n.iter().all(|v| v.is_finite()) {
                n[0].abs().max(n[1].abs()).max(n[2].abs())
            } else {
                0.0
            };
            if !(scale > 0.0) {
                return Err(invalid_arg(
                    "section normal is a nonzero finite vector",
                    format!("{{\"normal\":{}}}", fmt_json_slice(&n)),
                ));
            }
            let scaled = [n[0] / scale, n[1] / scale, n[2] / scale];
            let len = norm3(scaled);
            let normal = [scaled[0] / len, scaled[1] / len, scaled[2] / len];
            let origin = origin.unwrap_or(0.0);
            if !origin.is_finite() {
                return Err(invalid_arg(
                    "section origin is a finite plane offset in meters",
                    format!("{{\"origin\":{}}}", fmt_json_f64(origin)),
                ));
            }
            Ok(HighlightField::Section {
                normal,
                step,
                origin,
            })
        }
    }
}

fn evaluate(s: &NurbsSurface, u: f64, v: f64) -> Option<(P3, P3)> {
    let d = surface_derivatives(s, u, v, 1);
    let c = cross3(d[1][0], d[0][1]);
    let l = norm3(c);
    if !(l > 1e-14) {
        return None;
    }
    Some((d[0][0], [c[0] / l, c[1] / l, c[2] / l]))
}

fn bounds_diagonal(surfaces: &[NurbsSurface]) -> f64 {
    if surfaces.is_empty() {
        return 0.0;
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for s in surfaces {
        for &p in &s.points {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
                hi[k] = hi[k].max(p[k]);
            }
        }
    }
    dist3(lo, hi)
}

struct RawPiece {
    level: i64,
    points: Vec<HighlightPoint>,
}

/// Marching squares on one patch: polylines of exact bisected level crossings.
fn trace_patch<F>(
    surfaces: &[NurbsSurface],
    index: usize,
    field: &HighlightField,
    skip: &mut F,
) -> Vec<RawPiece>
where
    F: FnMut(usize, f64, f64) -> bool,
{
    let surface = &surfaces[index];
    let ((u0, u1), (v0, v1)) = surface_domain(surface);
    let n = CELLS + 1;
    let us: Vec<f64> = (0..n)
        .map(|i| u0 + ((u1 - u0) * (i as f64)) / (CELLS as f64))
        .collect();
    let vs: Vec<f64> = (0..n)
        .map(|j| v0 + ((v1 - v0) * (j as f64)) / (CELLS as f64))
        .collect();
    let mut values = vec![f64::NAN; n * n];
    for i in 0..n {
        for j in 0..n {
            if skip(index, (i as f64) / (CELLS as f64), (j as f64) / (CELLS as f64)) {
                continue;
            }
            if let Some((p, nrm)) = evaluate(surface, us[i], vs[j]) {
                values[i * n + j] = field.value(p, nrm);
            }
        }
    }

    let mut crossings: Vec<HighlightPoint> = Vec::new();
    let mut keys: BTreeMap<(i64, usize, usize, usize, usize), usize> = BTreeMap::new();
    let mut segments: Vec<(i64, usize, usize)> = Vec::new();

    let mut crossing = |key: (i64, usize, usize, usize, usize),
                        a: (usize, usize),
                        b: (usize, usize),
                        level: f64|
     -> usize {
        if let Some(&known) = keys.get(&key) {
            return known;
        }
        let (ua, va, ub, vb) = (us[a.0], vs[a.1], us[b.0], vs[b.1]);
        let above = values[a.0 * n + a.1] >= level;
        let mut lo = 0.0;
        let mut hi = 1.0;
        for _ in 0..BISECTIONS {
            let mid = (lo + hi) * 0.5;
            let u = ua + (ub - ua) * mid;
            let v = va + (vb - va) * mid;
            let x = match evaluate(surface, u, v) {
                Some((p, nrm)) => field.value(p, nrm),
                None => f64::NAN,
            };
            if x.is_nan() {
                break;
            }
            if (x >= level) == above {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let mid = (lo + hi) * 0.5;
        let u = ua + (ub - ua) * mid;
        let v = va + (vb - va) * mid;
        let (p, nrm) = evaluate(surface, u, v)
            .unwrap_or_else(|| (surface_point(surface, u, v), [0.0, 0.0, 0.0]));
        let rim_u = a.0 == b.0 && (a.0 == 0 || a.0 == CELLS);
        let rim_v = a.1 == b.1 && (a.1 == 0 || a.1 == CELLS);
        let idx = crossings.len();
        crossings.push(HighlightPoint {
            p,
            n: nrm,
            patch: index,
            u,
            v,
            side: rim_u || rim_v,
        });
        keys.insert(key, idx);
        idx
    };

    let half_period = field.period() * 0.5;
    for i in 0..CELLS {
        for j in 0..CELLS {
            let corners = [(i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1)];
            let f = [
                values[corners[0].0 * n + corners[0].1],
                values[corners[1].0 * n + corners[1].1],
                values[corners[2].0 * n + corners[2].1],
                values[corners[3].0 * n + corners[3].1],
            ];
            if f.iter().any(|x| x.is_nan()) {
                continue;
            }
            let lo = f[0].min(f[1]).min(f[2]).min(f[3]);
            let hi = f[0].max(f[1]).max(f[2]).max(f[3]);
            if hi - lo > half_period {
                continue;
            }
            for (k, level) in field.levels(lo, hi) {
                let above = [
                    f[0] >= level,
                    f[1] >= level,
                    f[2] >= level,
                    f[3] >= level,
                ];
                let mut crossed = [0usize; 4];
                let mut crossed_len = 0usize;
                for (e, &(ca, cb)) in EDGE_CORNERS.iter().enumerate() {
                    if above[ca] != above[cb] {
                        crossed[crossed_len] = e;
                        crossed_len += 1;
                    }
                }
                let mut edge_pt = |e: usize| -> usize {
                    let (ca, cb) = EDGE_CORNERS[e];
                    let a = corners[ca];
                    let b = corners[cb];
                    crossing((k, a.0, a.1, b.0, b.1), a, b, level)
                };
                if crossed_len == 2 {
                    let pa = edge_pt(crossed[0]);
                    let pb = edge_pt(crossed[1]);
                    segments.push((k, pa, pb));
                    continue;
                }
                if crossed_len != 4 {
                    continue;
                }
                // Saddle: corners on the opposite side from the cell center are cut off.
                let center = (f[0] + f[1] + f[2] + f[3]) * 0.25 >= level;
                for c in 0..4 {
                    if above[c] == center {
                        continue;
                    }
                    let (ea, eb) = CORNER_EDGES[c];
                    let pa = edge_pt(ea);
                    let pb = edge_pt(eb);
                    segments.push((k, pa, pb));
                }
            }
        }
    }

    polylines(&crossings, &segments)
}

/// Walk segments into polylines: open ones from their degree-1 ends first, then closed loops.
fn polylines(crossings: &[HighlightPoint], segments: &[(i64, usize, usize)]) -> Vec<RawPiece> {
    let mut links: Vec<Vec<usize>> = vec![Vec::new(); crossings.len()];
    let mut level: BTreeMap<usize, i64> = BTreeMap::new();
    for &(k, a, b) in segments {
        if a == b {
            continue;
        }
        links[a].push(b);
        links[b].push(a);
        level.insert(a, k);
        level.insert(b, k);
    }
    let mut used = vec![false; crossings.len()];
    let mut out = Vec::new();
    let walk = |start: usize, used: &mut [bool], out: &mut Vec<RawPiece>| {
        let mut path = vec![start];
        used[start] = true;
        let mut at = start;
        loop {
            let next = links[at].iter().copied().find(|&x| !used[x]);
            let Some(nx) = next else {
                break;
            };
            used[nx] = true;
            path.push(nx);
            at = nx;
        }
        out.push(RawPiece {
            level: level[&start],
            points: path.into_iter().map(|i| crossings[i]).collect(),
        });
    };
    for i in 0..crossings.len() {
        if !used[i] && links[i].len() == 1 {
            walk(i, &mut used, &mut out);
        }
    }
    for i in 0..crossings.len() {
        if !used[i] && !links[i].is_empty() {
            walk(i, &mut used, &mut out);
        }
    }
    out
}

struct PieceEnd {
    piece: usize,
    tail: bool,
    p: P3,
    patch: usize,
    side: bool,
    spacing: f64,
    level: i64,
}

/// Chain per-patch polylines whose ends meet within `weld` (or across a shared side within
/// half a point spacing), greedily by ascending distance.
fn chain(pieces: &[RawPiece], weld: f64) -> Vec<HighlightTrace> {
    let mut ends: Vec<PieceEnd> = Vec::new();
    for (i, piece) in pieces.iter().enumerate() {
        if piece.points.len() < 2 {
            continue;
        }
        for tail in [false, true] {
            let q = if tail {
                piece.points[piece.points.len() - 1]
            } else {
                piece.points[0]
            };
            let next = if tail {
                piece.points[piece.points.len() - 2]
            } else {
                piece.points[1]
            };
            ends.push(PieceEnd {
                piece: i,
                tail,
                p: q.p,
                patch: q.patch,
                side: q.side,
                spacing: dist3(q.p, next.p),
                level: piece.level,
            });
        }
    }

    let mut candidates: Vec<(f64, usize, usize)> = Vec::new();
    for a in 0..ends.len() {
        for b in (a + 1)..ends.len() {
            let ea = &ends[a];
            let eb = &ends[b];
            if ea.piece == eb.piece || ea.level != eb.level {
                continue;
            }
            let d = dist3(ea.p, eb.p);
            let joint = ea.side
                && eb.side
                && ea.patch != eb.patch
                && d <= ea.spacing.min(eb.spacing) * 0.5;
            if d <= weld || joint {
                candidates.push((d, a, b));
            }
        }
    }
    candidates.sort_by(|x, y| {
        x.0.total_cmp(&y.0)
            .then_with(|| x.1.cmp(&y.1))
            .then_with(|| x.2.cmp(&y.2))
    });

    let mut partner = vec![-1i32; ends.len()];
    for &(_, a, b) in &candidates {
        if partner[a] != -1 || partner[b] != -1 {
            continue;
        }
        partner[a] = b as i32;
        partner[b] = a as i32;
    }

    let end_index = |piece: usize, tail: bool| -> usize { 2 * piece + usize::from(tail) };
    let mut end_of: BTreeMap<usize, usize> = BTreeMap::new();
    for (k, e) in ends.iter().enumerate() {
        end_of.insert(end_index(e.piece, e.tail), k);
    }

    let mut used = vec![false; pieces.len()];
    let mut out = Vec::new();
    let follow = |start: usize, from_tail: bool, used: &mut [bool], out: &mut Vec<HighlightTrace>| {
        let mut points: Vec<HighlightPoint> = Vec::new();
        let mut piece = start;
        let mut reversed = from_tail;
        loop {
            used[piece] = true;
            let own = &pieces[piece].points;
            if reversed {
                points.extend(own.iter().rev().copied());
            } else {
                points.extend(own.iter().copied());
            }
            let other = end_of
                .get(&end_index(piece, !reversed))
                .map_or(-1, |&exit| partner[exit]);
            if other < 0 {
                break;
            }
            let next = &ends[other as usize];
            if used[next.piece] {
                break;
            }
            piece = next.piece;
            reversed = next.tail;
        }
        out.push(HighlightTrace {
            level: pieces[start].level,
            points,
        });
    };

    let free = |piece: usize, tail: bool| -> bool {
        match end_of.get(&end_index(piece, tail)) {
            None => true,
            Some(&k) => partner[k] == -1,
        }
    };

    for i in 0..pieces.len() {
        if used[i] {
            continue;
        }
        if free(i, false) {
            follow(i, false, &mut used, &mut out);
        } else if free(i, true) {
            follow(i, true, &mut used, &mut out);
        }
    }
    for i in 0..pieces.len() {
        if !used[i] {
            follow(i, false, &mut used, &mut out);
        }
    }
    out
}

/// Whether traced points make a line worth keeping (enough points and non-tiny arc length).
pub fn long_enough(points: &[HighlightPoint], diagonal: f64) -> bool {
    if points.len() < MIN_POINTS {
        return false;
    }
    let mut length = 0.0;
    for k in 1..points.len() {
        length += dist3(points[k].p, points[k - 1].p);
    }
    length >= MIN_LENGTH * diagonal
}

/// Trace highlight lines over `surfaces`, skipping normalized `(s, t)` grid samples where
/// `skip(patch, s, t)` returns `true` (e.g. trimmed regions or run-out tips).
pub fn trace_highlights_with_skip<F>(
    surfaces: &[NurbsSurface],
    options: &HighlightOptions,
    mut skip: F,
) -> Result<TracedHighlights, BevelError>
where
    F: FnMut(usize, f64, f64) -> bool,
{
    let field = field_of(options)?;
    for (index, surface) in surfaces.iter().enumerate() {
        check_surface(surface).map_err(|e| with_detail_kv(e, &format!("\"surface\":{index}")))?;
    }
    let diagonal = bounds_diagonal(surfaces);
    let weld = options.weld.unwrap_or(1e-6 * diagonal);
    if !(weld.is_finite() && weld >= 0.0) {
        return Err(invalid_arg(
            "weld is a non-negative distance",
            format!("{{\"weld\":{}}}", fmt_json_f64(weld)),
        ));
    }

    let mut pieces = Vec::new();
    for index in 0..surfaces.len() {
        pieces.extend(trace_patch(surfaces, index, &field, &mut skip));
    }
    let drop = weld.max(1e-4 * diagonal);
    let traces: Vec<HighlightTrace> = chain(&pieces, weld)
        .into_iter()
        .map(|trace| {
            let mut gaps: Vec<f64> = trace
                .points
                .windows(2)
                .map(|w| dist3(w[1].p, w[0].p))
                .collect();
            gaps.sort_by(|x, y| x.total_cmp(y));
            let spacing = SPACING * gaps.get(gaps.len() >> 1).copied().unwrap_or(0.0);
            let mut points: Vec<HighlightPoint> = Vec::with_capacity(trace.points.len());
            let total = trace.points.len();
            for (k, q) in trace.points.into_iter().enumerate() {
                let last = k + 1 == total;
                let d = points
                    .last()
                    .map_or(f64::INFINITY, |prev| dist3(q.p, prev.p));
                if d > drop && (d > spacing || last) {
                    points.push(q);
                } else if last && points.len() > 1 {
                    *points.last_mut().unwrap() = q;
                }
            }
            HighlightTrace {
                level: trace.level,
                points,
            }
        })
        .filter(|t| long_enough(&t.points, diagonal))
        .collect();

    Ok(TracedHighlights {
        traces,
        step: field.step(),
        origin: field.origin(),
        diagonal,
    })
}

/// Trace highlight lines over `surfaces` with no skipped samples.
pub fn trace_highlights(
    surfaces: &[NurbsSurface],
    options: &HighlightOptions,
) -> Result<TracedHighlights, BevelError> {
    trace_highlights_with_skip(surfaces, options, |_, _, _| false)
}

/// Fit traced 3D points with a cubic least-squares NURBS curve using chord-length parameters.
fn fit_trace(points: &[P3]) -> Result<NurbsCurve, BevelError> {
    let parameters = parameters_of(points, Parametrization::Chord)?;
    let control_points = (points.len() / POINTS_PER_CONTROL)
        .max(4)
        .min(MAX_CONTROL)
        .min(points.len());
    approximate(
        points,
        &ApproximateOptions {
            degree: Some(3),
            parametrization: None,
            parameters: Some(parameters),
            control_points,
        },
    )
}

/// Extract the highlight lines of `surfaces` as fitted cubic NURBS curves.
pub fn highlight_lines(
    surfaces: &[NurbsSurface],
    options: &HighlightOptions,
) -> Result<Vec<HighlightLine>, BevelError> {
    let traced = trace_highlights(surfaces, options)?;
    let mut lines = Vec::with_capacity(traced.traces.len());
    for trace in &traced.traces {
        let pts: Vec<P3> = trace.points.iter().map(|q| q.p).collect();
        let curve = fit_trace(&pts)?;
        let mut patches: Vec<usize> = Vec::new();
        for q in &trace.points {
            if !patches.contains(&q.patch) {
                patches.push(q.patch);
            }
        }
        lines.push(HighlightLine {
            curve,
            level: traced.origin + (trace.level as f64) * traced.step,
            patches,
        });
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::construct::interpolate_grid;
    use crate::nurbs::eval::{curve_curvature, curve_point};
    use crate::nurbs::types::InterpolateGridOptions;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn quarter_cylinder(x0: f64, x1: f64, radius: f64) -> NurbsSurface {
        let h = FRAC_1_SQRT_2;
        let arc = [(radius, 0.0), (radius, radius), (0.0, radius)];
        let mut points = Vec::with_capacity(6);
        let mut weights = Vec::with_capacity(6);
        for (&(y, z), &w) in arc.iter().zip([1.0, h, 1.0].iter()) {
            points.push([x0, y, z]);
            points.push([x1, y, z]);
            weights.push(w);
            weights.push(w);
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points,
            weights: Some(weights),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn grid_surface(nu: usize, nv: usize, f: impl Fn(f64, f64) -> P3) -> NurbsSurface {
        let mut pts = Vec::with_capacity(nu);
        for i in 0..nu {
            let s = (i as f64) / ((nu - 1) as f64);
            let mut row = Vec::with_capacity(nv);
            for j in 0..nv {
                let t = (j as f64) / ((nv - 1) as f64);
                row.push(f(s, t));
            }
            pts.push(row);
        }
        interpolate_grid(&pts, &InterpolateGridOptions::default()).unwrap()
    }

    #[test]
    fn field_of_validates_and_evaluates_all_three_modes() {
        // Reflection
        let refl = field_of(&HighlightOptions::reflection(ZebraOptions {
            eye: None,
            direction: Some([0.0, 0.0, 1.0]),
            right: [1.0, 0.0, 0.0],
            up: [0.0, 1.0, 0.0],
            width: Some(4.0),
            orientation: None,
            refine: None,
        }))
        .unwrap();
        assert_eq!(refl.step(), 4.0);
        assert_eq!(refl.origin(), 0.0);
        assert!((refl.period() - 90.0).abs() < 1e-12);
        // Reflected ray along stripe axis (+X) is within 5 deg pole -> NaN
        let n_45 = [FRAC_1_SQRT_2, 0.0, FRAC_1_SQRT_2];
        assert!(refl.value([0.0, 0.0, 0.0], n_45).is_nan());

        // Isophote
        let iso = field_of(&HighlightOptions::isophote([1.0, 0.0, 0.0], 30.0)).unwrap();
        assert_eq!(iso.step(), 30.0);
        assert!(iso.period().is_infinite());
        assert!((iso.coordinate([0.0, 0.0, 0.0], [0.0, 1.0, 0.0]) - 3.0).abs() < 1e-12);

        // Section
        let sec = field_of(&HighlightOptions::section([0.0, 0.0, 2.0], 0.1, Some(0.05))).unwrap();
        assert_eq!(sec.step(), 0.1);
        assert_eq!(sec.origin(), 0.05);
        assert!((sec.value([0.0, 0.0, 0.25], [0.0, 0.0, 1.0]) - 0.25).abs() < 1e-12);
        assert!((sec.coordinate([0.0, 0.0, 0.25], [0.0, 0.0, 1.0]) - 2.0).abs() < 1e-12);

        // Reject invalid inputs
        let bad = [
            HighlightOptions::section([0.0, 0.0, 0.0], 0.1, None),
            HighlightOptions::section([f64::NAN, 0.0, 1.0], 0.1, None),
            HighlightOptions::section([1.0, 0.0, 0.0], 0.0, None),
            HighlightOptions::section([1.0, 0.0, 0.0], -0.1, None),
            HighlightOptions::section([1.0, 0.0, 0.0], 0.1, Some(f64::INFINITY)),
            HighlightOptions::isophote([0.0, 0.0, 0.0], 30.0),
            HighlightOptions::isophote([1.0, 0.0, 0.0], 95.0),
        ];
        for opt in &bad {
            let err = field_of(opt).unwrap_err();
            assert_eq!(err.code, "model-invalid-argument");
        }
    }

    #[test]
    fn reflection_highlight_lines_match_crowned_panel_count() {
        let panel = grid_surface(31, 21, |s, t| {
            let x = 0.6 * s;
            let y = 0.4 * t;
            let crown =
                0.02 * (1.0 - ((x - 0.3) / 0.3).powi(2)) + 0.012 * (1.0 - ((y - 0.2) / 0.2).powi(2));
            [x, y, crown]
        });
        let view = HighlightOptions::reflection(ZebraOptions {
            eye: Some([0.3, -0.9, 1.1]),
            direction: None,
            right: [1.0, 0.0, 0.0],
            up: [0.0, 0.77, 0.63],
            width: Some(3.0),
            orientation: None,
            refine: None,
        });
        let lines = highlight_lines(&[panel], &view).unwrap();
        // Matches TS highlight-lines.unit.test.ts smooth crowned panel expectation (14 lines)
        assert_eq!(lines.len(), 14);
        assert!(lines.iter().all(|l| l.patches == vec![0]));
    }

    #[test]
    fn isophotes_of_half_cylinder_are_rulings_at_step_multiples() {
        let r = 0.2;
        let h = FRAC_1_SQRT_2;
        let arc = [
            [r, 0.0, 0.0],
            [r, r, 0.0],
            [0.0, r, 0.0],
            [-r, r, 0.0],
            [-r, 0.0, 0.0],
        ];
        let mut points = Vec::with_capacity(10);
        let mut weights = Vec::with_capacity(10);
        for (&p, &w) in arc.iter().zip([1.0, h, 1.0, h, 1.0].iter()) {
            points.push(p);
            points.push([p[0], p[1], 0.3]);
            weights.push(w);
            weights.push(w);
        }
        let cylinder = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 5,
            nv: 2,
            points,
            weights: Some(weights),
            knots_u: vec![0.0, 0.0, 0.0, 0.5, 0.5, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        let lines = highlight_lines(&[cylinder], &HighlightOptions::isophote([1.0, 0.0, 0.0], 30.0))
            .unwrap();
        let levels: Vec<f64> = lines.iter().map(|l| l.level).collect();
        assert_eq!(levels, vec![30.0, 60.0, 90.0, 120.0, 150.0]);
    }

    #[test]
    fn section_lines_single_and_multi_patch_chaining() {
        let length = 0.5;
        let radius = 0.2;
        let cyl = quarter_cylinder(0.0, length, radius);

        // Transverse stations along X: circular arcs of curvature 1/radius
        let stations = highlight_lines(
            &[cyl.clone()],
            &HighlightOptions::section([1.0, 0.0, 0.0], length / 5.0, None),
        )
        .unwrap();
        assert_eq!(stations.len(), 5);
        for line in &stations {
            assert!(line.level > 0.0 && line.level <= length);
            for t in [0.0, 0.25, 0.5, 0.75, 1.0] {
                let p = curve_point(&line.curve, t);
                assert!((p[0] - line.level).abs() < 1e-6);
                assert!(((p[1] * p[1] + p[2] * p[2]).sqrt() - radius).abs() < 1e-5);
                assert!((curve_curvature(&line.curve, t).curvature - 1.0 / radius).abs() < 0.01 / radius);
            }
        }

        // Origin shift
        let step = length / 5.0;
        let shifted = highlight_lines(
            &[cyl],
            &HighlightOptions::section([1.0, 0.0, 0.0], step, Some(step * 0.5)),
        )
        .unwrap();
        assert_eq!(shifted.len(), 5);
        for (i, line) in shifted.iter().enumerate() {
            assert!((line.level - ((i as f64) + 0.5) * step).abs() < 1e-12);
        }

        // Multi-patch chaining across two adjacent quarter-cylinders
        let chained = highlight_lines(
            &[
                quarter_cylinder(0.0, 0.25, radius),
                quarter_cylinder(0.25, 0.5, radius),
            ],
            &HighlightOptions::section([0.0, 0.0, 1.0], radius / 4.0, None),
        )
        .unwrap();
        let crossing = chained
            .iter()
            .find(|l| (l.level - radius * 0.5).abs() < 1e-12)
            .expect("mid-level section line");
        assert_eq!(crossing.patches, vec![0, 1]);
        assert!((curve_point(&crossing.curve, 0.0)[0] - 0.0).abs() < 1e-5);
        assert!((curve_point(&crossing.curve, 1.0)[0] - 0.5).abs() < 1e-5);
    }

    #[test]
    fn trace_highlights_with_skip_respects_trimmed_region() {
        let cyl = quarter_cylinder(0.0, 0.5, 0.2);
        let opt = HighlightOptions::section([1.0, 0.0, 0.0], 0.1, None);
        let full = trace_highlights(&[cyl.clone()], &opt).unwrap();
        let trimmed = trace_highlights_with_skip(&[cyl], &opt, |_patch, _s, t| t > 0.5).unwrap();
        assert_eq!(full.traces.len(), 5);
        assert!(trimmed.traces.len() < full.traces.len());
    }
}
