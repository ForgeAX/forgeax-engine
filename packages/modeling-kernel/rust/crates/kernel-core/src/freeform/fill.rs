//! N-sided hole filling by the midpoint scheme, solved as one coupled faired plate with
//! penalty continuity rows, matching `packages/modeling/src/surface-fill.ts`.

use std::f64::consts::PI;

use crate::dmath::{atan2, cos, sin};
use crate::nurbs::algebra::side_parameters;
use crate::nurbs::basis::{
    basis_derivatives, basis_functions, check_curve, check_surface, domain, find_span,
};
use crate::nurbs::construct::solve_multi;
use crate::nurbs::eval::{
    curve_point, normal_curvature, surface_curvature, surface_derivatives, surface_point,
};
use crate::nurbs::fit::{for_each_fairing, Fairing};
use crate::nurbs::types::degenerate_geometry;

use super::quality_edge::{measure_edge, measure_edge_to, EdgeTarget};
use super::types::{
    cross3, dot3, failed_precondition, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg,
    norm3, sub3, unit3, BevelError, Continuity, EdgeResidual, NurbsCurve, NurbsSurface, PatchSide,
    SurfaceCurvature, P3,
};

const DEGREES: f64 = 180.0 / PI;
const PIECE_SAMPLES: usize = 128;
const G1_TARGET: f64 = 0.1;
const FAIR: Fairing = Fairing {
    stretch: 1e-2,
    bend: 1.0,
    rate: 0.0,
};
const PULL: f64 = 1e-5;
const PENALTY: f64 = 1e6;
const ORIENT_GRID: usize = 40;

/// One boundary piece of an N-sided hole: either a surface side (with optional sub-range)
/// or a bare curve (which constrains G0 position only).
#[derive(Debug, Clone, PartialEq)]
pub enum FillBoundary {
    Surface {
        surface: NurbsSurface,
        side: PatchSide,
        /// Normalized sub-range of the side (default `[0.0, 1.0]`).
        range: Option<[f64; 2]>,
    },
    /// A bare curve bounds the fill with G0 only.
    Curve { curve: NurbsCurve },
}

/// Options for [`fill_quads`] and [`fill_n`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FillOptions {
    /// The hole sides in loop order (`3..=8`). Each side is one or more consecutive
    /// boundary pieces joined G1; pieces may run in either direction.
    pub boundaries: Vec<Vec<FillBoundary>>,
    /// `G1` (default) everywhere; `G2` to the neighbours along outer sides (spokes stay `G1`);
    /// `G0` for position-only fill.
    pub continuity: Option<Continuity>,
    /// Loop closure tolerance, meters (default `1e-6`).
    pub tolerance: Option<f64>,
}

impl FillOptions {
    /// Convenience constructor when each hole side is a single [`FillBoundary`].
    pub fn from_sides(sides: Vec<FillBoundary>) -> Self {
        Self {
            boundaries: sides.into_iter().map(|b| vec![b]).collect(),
            continuity: None,
            tolerance: None,
        }
    }
}

/// Whether a [`FillResidual`] belongs to an outer hole side or an interior spoke.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FillEdgeKind {
    Side,
    Spoke,
}

impl FillEdgeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Side => "side",
            Self::Spoke => "spoke",
        }
    }
}

/// Residual of one outer side (against its neighbours) or spoke (between two quads).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FillResidual {
    pub edge: FillEdgeKind,
    /// Index of the side in `boundaries`; spoke `k` ends at the midpoint of side `k`.
    pub index: usize,
    pub gap: f64,
    pub angle: f64,
    pub curvature: f64,
    pub curvature_ratio: f64,
    pub rate: f64,
    pub rate_ratio: f64,
    pub samples: usize,
}

impl FillResidual {
    fn from_edge(edge: FillEdgeKind, index: usize, r: EdgeResidual) -> Self {
        Self {
            edge,
            index,
            gap: r.gap,
            angle: r.angle,
            curvature: r.curvature,
            curvature_ratio: r.curvature_ratio,
            rate: r.rate,
            rate_ratio: r.rate_ratio,
            samples: r.samples,
        }
    }
}

/// Output of [`fill_quads`] / [`fill_n`]: one quad per hole corner, per-edge residuals,
/// and worst orientation spread against the boundary reference.
#[derive(Debug, Clone, PartialEq)]
pub struct FillResult {
    /// One quad per hole corner, normals oriented with the neighbour surfaces.
    pub patches: Vec<NurbsSurface>,
    pub residual: Vec<FillResidual>,
    /// Largest angle (degrees) between a quad normal and the boundary-oriented reference
    /// over a `41 x 41` grid per quad; a fold exceeds `90.0` and fails with `model-degenerate`.
    pub normal_spread: f64,
}

#[inline]
fn add3(a: P3, b: P3) -> P3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn scale3(a: P3, s: f64) -> P3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn flat(a: P3, n: P3) -> P3 {
    sub3(a, scale3(n, dot3(a, n)))
}

#[inline]
fn angle_deg(a: P3, b: P3) -> f64 {
    atan2(norm3(cross3(a, b)), dot3(a, b)) * DEGREES
}

struct Piece<'a> {
    boundary: &'a FillBoundary,
    reversed: bool,
}

struct Sample {
    point: P3,
    curvature: Option<SurfaceCurvature>,
    inward: Option<P3>,
}

fn eval_piece(piece: &Piece<'_>, t: f64) -> Sample {
    let x = if piece.reversed { 1.0 - t } else { t };
    match piece.boundary {
        FillBoundary::Curve { curve } => {
            let (t0, t1) = domain(curve);
            Sample {
                point: curve_point(curve, t0 + (t1 - t0) * x),
                curvature: None,
                inward: None,
            }
        }
        FillBoundary::Surface {
            surface,
            side,
            range,
        } => {
            let [a0, a1] = range.unwrap_or([0.0, 1.0]);
            let (u, v) = side_parameters(surface, *side, a0 + (a1 - a0) * x);
            let Some(c) = surface_curvature(surface, u, v) else {
                return Sample {
                    point: surface_point(surface, u, v),
                    curvature: None,
                    inward: None,
                };
            };
            let along = match side {
                PatchSide::U0 | PatchSide::U1 => c.sv,
                PatchSide::V0 | PatchSide::V1 => c.su,
            };
            let toward = match side {
                PatchSide::U0 => c.su,
                PatchSide::U1 => scale3(c.su, -1.0),
                PatchSide::V0 => c.sv,
                PatchSide::V1 => scale3(c.sv, -1.0),
            };
            let t_hat = unit3(along);
            Sample {
                point: c.point,
                curvature: Some(c),
                inward: Some(scale3(unit3(flat(toward, t_hat)), -1.0)),
            }
        }
    }
}

/// One hole side: consecutive pieces under one parameter from `0` to `1`, affine in each
/// piece's own parameter with piece intervals sized so speed is continuous at joins.
struct Side<'a> {
    pieces: Vec<Piece<'a>>,
    starts: Vec<f64>,
    mid: f64,
    points: Vec<P3>,
    length: f64,
    index: usize,
    bare: bool,
}

fn make_side<'a>(pieces: Vec<Piece<'a>>, index: usize) -> Side<'a> {
    let step = 1e-4;
    let speed = |piece: &Piece<'a>, t: f64| -> f64 {
        norm3(sub3(eval_piece(piece, t + step).point, eval_piece(piece, t).point)) / step
    };
    let mut spans = Vec::with_capacity(pieces.len());
    spans.push(1.0);
    for j in 1..pieces.len() {
        let before = speed(&pieces[j - 1], 1.0 - step);
        let after = speed(&pieces[j], 0.0);
        let ratio = if before > 0.0 && after > 0.0 {
            after / before
        } else {
            1.0
        };
        spans.push(spans[j - 1] * ratio.clamp(1e-3, 1e3));
    }
    let total: f64 = spans.iter().sum();
    let mut starts = Vec::with_capacity(pieces.len() + 1);
    starts.push(0.0);
    for &span in &spans {
        let prev = *starts.last().unwrap();
        starts.push(prev + span / total);
    }
    starts[pieces.len()] = 1.0;

    let mut table: Vec<(f64, f64)> = Vec::with_capacity(pieces.len() * (PIECE_SAMPLES + 1));
    let mut points: Vec<P3> = Vec::with_capacity(pieces.len() * (PIECE_SAMPLES + 1));
    let mut s = 0.0;
    for (j, piece) in pieces.iter().enumerate() {
        let g0 = starts[j];
        let g1 = starts[j + 1];
        for i in 0..=PIECE_SAMPLES {
            let t = (i as f64) / (PIECE_SAMPLES as f64);
            let p = eval_piece(piece, t).point;
            if let Some(&prev) = points.last() {
                s += norm3(sub3(p, prev));
            }
            table.push((s, g0 + (g1 - g0) * t));
            points.push(p);
        }
    }
    let mut k = 1usize;
    while k < table.len() - 1 && table[k].0 < s * 0.5 {
        k += 1;
    }
    let a = table[k - 1];
    let b = table[k];
    let mid = if b.0 > a.0 {
        a.1 + ((b.1 - a.1) * (s * 0.5 - a.0)) / (b.0 - a.0)
    } else {
        a.1
    };
    let bare = pieces
        .iter()
        .any(|p| matches!(p.boundary, FillBoundary::Curve { .. }));
    Side {
        pieces,
        starts,
        mid,
        points,
        length: s,
        index,
        bare,
    }
}

fn side_at(side: &Side<'_>, g: f64) -> Sample {
    let x = g.clamp(0.0, 1.0);
    let mut j = 0usize;
    while j + 1 < side.pieces.len() && x > side.starts[j + 1] {
        j += 1;
    }
    let g0 = side.starts[j];
    let g1 = side.starts[j + 1];
    let local = ((x - g0) / (g1 - g0)).clamp(0.0, 1.0);
    eval_piece(&side.pieces[j], local)
}

fn reverse_side<'a>(side: Side<'a>) -> Side<'a> {
    let reversed_pieces: Vec<Piece<'a>> = side
        .pieces
        .into_iter()
        .rev()
        .map(|p| Piece {
            boundary: p.boundary,
            reversed: !p.reversed,
        })
        .collect();
    make_side(reversed_pieces, side.index)
}

/// Least-squares control row of `f` over knots `k_knots`, interpolating both ends.
fn fit_row<F>(f: F, k_knots: &[f64], p: usize) -> Result<Vec<P3>, BevelError>
where
    F: Fn(f64) -> P3,
{
    let n = k_knots.len() - p - 1;
    let first = f(0.0);
    let last = f(1.0);
    let free = n - 2;
    let mut a_mat = vec![0.0; free * free];
    let mut b_mat = vec![0.0; free * 3];
    let mut params = Vec::new();
    for k in p..n {
        let a = k_knots[k];
        let b = k_knots[k + 1];
        if b > a {
            for q in 0..=(p + 2) {
                params.push(a + ((b - a) * (q as f64)) / ((p + 2) as f64));
            }
        }
    }
    for t in params {
        let span = find_span(n, p, t, k_knots);
        let basis = basis_functions(span, t, p, k_knots);
        let mut rhs = f(t);
        for (r, &w) in basis.iter().enumerate() {
            let i = span - p + r;
            if i == 0 {
                for c in 0..3 {
                    rhs[c] -= w * first[c];
                }
            }
            if i == n - 1 {
                for c in 0..3 {
                    rhs[c] -= w * last[c];
                }
            }
        }
        for (r, &wi) in basis.iter().enumerate() {
            let idx = (span - p + r) as isize - 1;
            if idx < 0 || (idx as usize) >= free {
                continue;
            }
            let i = idx as usize;
            for c in 0..3 {
                b_mat[3 * i + c] += wi * rhs[c];
            }
            for (r2, &wj) in basis.iter().enumerate() {
                let jdx = (span - p + r2) as isize - 1;
                if jdx >= 0 && (jdx as usize) < free {
                    let j = jdx as usize;
                    a_mat[i * free + j] += wi * wj;
                }
            }
        }
    }
    let x = solve_multi(&a_mat, &b_mat, free, 3)?;
    let mut row = Vec::with_capacity(n);
    row.push(first);
    for i in 0..free {
        row.push([x[3 * i], x[3 * i + 1], x[3 * i + 2]]);
    }
    row.push(last);
    Ok(row)
}

/// Order the pieces into a closed loop, reversing any piece whose far end meets its neighbour.
fn orient<'a>(
    sides: &'a [Vec<FillBoundary>],
    tolerance: f64,
) -> Result<Vec<Vec<Piece<'a>>>, BevelError> {
    let mut flat_list: Vec<(&'a FillBoundary, usize, usize)> = Vec::new();
    for (si, s) in sides.iter().enumerate() {
        for (pi, b) in s.iter().enumerate() {
            flat_list.push((b, si, pi));
        }
    }
    let ends: Vec<[P3; 2]> = flat_list
        .iter()
        .map(|&(b, _, _)| {
            let p = Piece {
                boundary: b,
                reversed: false,
            };
            [eval_piece(&p, 0.0).point, eval_piece(&p, 1.0).point]
        })
        .collect();
    let near = |a: P3, b: P3| norm3(sub3(a, b)) <= tolerance;
    let [s0, e0] = ends[0];
    let [s1, e1] = ends[1];
    let first_reversed = !(near(e0, s1) || near(e0, e1)) && (near(s0, s1) || near(s0, e1));
    let mut reversed = Vec::with_capacity(flat_list.len());
    reversed.push(first_reversed);
    let mut tail = if first_reversed { s0 } else { e0 };
    for k in 1..flat_list.len() {
        let [s, e] = ends[k];
        if near(s, tail) {
            reversed.push(false);
            tail = e;
        } else if near(e, tail) {
            reversed.push(true);
            tail = s;
        } else {
            let (_, side_idx, piece_idx) = flat_list[k];
            let gap = norm3(sub3(s, tail)).min(norm3(sub3(e, tail)));
            return Err(failed_precondition(
                "each boundary piece starts where the previous one ends",
                format!(
                    "{{\"side\":{side_idx},\"piece\":{piece_idx},\"gap\":{},\"tolerance\":{}}}",
                    fmt_json_f64(gap),
                    fmt_json_f64(tolerance)
                ),
                Some("list the boundaries in loop order around the hole, or raise tolerance"),
            ));
        }
    }
    let head = if first_reversed { e0 } else { s0 };
    if !near(tail, head) {
        let gap = norm3(sub3(tail, head));
        return Err(failed_precondition(
            "the boundary loop closes",
            format!(
                "{{\"gap\":{},\"tolerance\":{}}}",
                fmt_json_f64(gap),
                fmt_json_f64(tolerance)
            ),
            Some("the last boundary piece must end where the first one begins"),
        ));
    }
    let mut k = 0usize;
    let mut out = Vec::with_capacity(sides.len());
    for s in sides {
        let mut side_pieces = Vec::with_capacity(s.len());
        for boundary in s {
            side_pieces.push(Piece {
                boundary,
                reversed: reversed[k],
            });
            k += 1;
        }
        out.push(side_pieces);
    }
    Ok(out)
}

fn check_boundary(b: &FillBoundary, side: usize) -> Result<(), BevelError> {
    match b {
        FillBoundary::Curve { curve } => check_curve(curve),
        FillBoundary::Surface {
            surface,
            side: _,
            range,
        } => {
            check_surface(surface)?;
            if let Some([a0, a1]) = *range {
                if !(a0.is_finite() && a1.is_finite() && a0 >= 0.0 && a1 <= 1.0 && a0 < a1) {
                    return Err(invalid_arg(
                        "range is [a, b] with 0 <= a < b <= 1",
                        format!(
                            "{{\"side\":{side},\"range\":{}}}",
                            fmt_json_slice(&[a0, a1])
                        ),
                    ));
                }
            }
            Ok(())
        }
    }
}

/// Linear combination of control points: `(point_id, weight)`.
type Terms = Vec<(usize, f64)>;

struct Net {
    n: usize,
    p: usize,
    knots: Vec<Vec<f64>>,
    spoke_base: Vec<usize>,
    quad_base: Vec<usize>,
    values: Vec<P3>,
    fixed: Vec<bool>,
}

impl Net {
    #[inline]
    fn wrap(&self, k: isize) -> usize {
        let n = self.n as isize;
        (((k % n) + n) % n) as usize
    }

    #[inline]
    fn knots_u(&self, k: usize) -> &[f64] {
        &self.knots[self.wrap(k as isize - 1)]
    }

    #[inline]
    fn knots_v(&self, k: usize) -> &[f64] {
        &self.knots[self.wrap(k as isize)]
    }

    #[inline]
    fn count_of(&self, k_knots: &[f64]) -> usize {
        k_knots.len() - self.p - 1
    }

    /// Point id of quad `k`'s control point `(i, j)`; quads share the center and spoke rows.
    fn point_of(&self, k: usize, i: usize, j: usize) -> usize {
        let kk = self.wrap(k as isize);
        if i == 0 && j == 0 {
            return 0;
        }
        if i == 0 {
            return self.spoke_base[kk] + j - 1;
        }
        if j == 0 {
            return self.spoke_base[self.wrap(kk as isize - 1)] + i - 1;
        }
        let nv = self.count_of(self.knots_v(kk));
        self.quad_base[kk] + (i - 1) * (nv - 1) + (j - 1)
    }

    fn terms(&self, k: usize, u: f64, v: f64, du: usize, dv: usize) -> Terms {
        let p = self.p;
        let u_knots = self.knots_u(k);
        let v_knots = self.knots_v(k);
        let su = find_span(self.count_of(u_knots), p, u, u_knots);
        let sv = find_span(self.count_of(v_knots), p, v, v_knots);
        let nu = &basis_derivatives(su, u, p, du, u_knots)[du];
        let nv = &basis_derivatives(sv, v, p, dv, v_knots)[dv];
        let mut out = Vec::with_capacity((p + 1) * (p + 1));
        for (r, &bu) in nu.iter().enumerate() {
            for (c, &bv) in nv.iter().enumerate() {
                let w = bu * bv;
                if w != 0.0 {
                    out.push((self.point_of(k, su - p + r, sv - p + c), w));
                }
            }
        }
        out
    }

    fn combine(&self, t: &[(usize, f64)]) -> P3 {
        let mut acc = [0.0, 0.0, 0.0];
        for &(id, w) in t {
            acc = add3(acc, scale3(self.values[id], w));
        }
        acc
    }

    fn quad(&self, k: usize) -> NurbsSurface {
        let u_knots = self.knots_u(k);
        let v_knots = self.knots_v(k);
        let nu = self.count_of(u_knots);
        let nv = self.count_of(v_knots);
        let mut points = Vec::with_capacity(nu * nv);
        for i in 0..nu {
            for j in 0..nv {
                points.push(self.values[self.point_of(k, i, j)]);
            }
        }
        NurbsSurface {
            degree_u: self.p,
            degree_v: self.p,
            nu,
            nv,
            points,
            weights: None,
            knots_u: u_knots.to_vec(),
            knots_v: v_knots.to_vec(),
        }
    }
}

/// Collocation parameters along a row: `2 * (p + 1)` interior points per non-empty span.
fn collocation(k_knots: &[f64], p: usize) -> Vec<f64> {
    let mut out = Vec::new();
    let count = 2 * (p + 1);
    for k in p..(k_knots.len() - p - 1) {
        let a = k_knots[k];
        let b = k_knots[k + 1];
        if b > a {
            for q in 0..count {
                out.push(a + ((b - a) * (q as f64 + 0.5)) / (count as f64));
            }
        }
    }
    out
}

struct Hole<'a> {
    sides: Vec<Side<'a>>,
    center: P3,
    spokes: Vec<P3>,
    spoke_length: f64,
    mids: Vec<P3>,
}

/// Outer side samples of quad `k`: side `u = 1` runs along `S(k-1)`, side `v = 1` along `S(k)`.
fn outer_sample(hole: &Hole<'_>, k: usize, on_u: bool, t: f64) -> Sample {
    let n = hole.sides.len();
    let before = &hole.sides[(k + n - 1) % n];
    let after = &hole.sides[k % n];
    if on_u {
        side_at(before, before.mid + (1.0 - before.mid) * t)
    } else {
        side_at(after, after.mid * (1.0 - t))
    }
}

/// Knots of spoke `k`: `m` uniform spans plus, at multiplicity `p - 1` (C1), the piece joins
/// of the two half sides it parametrizes so polynomial pieces stay exact.
fn spoke_knots(hole: &Hole<'_>, k: usize, m: usize, p: usize) -> Vec<f64> {
    let n = hole.sides.len();
    let before = &hole.sides[(k + n - 1) % n];
    let after = &hole.sides[(k + 1) % n];
    let mut breaks = Vec::new();
    for &g in &before.starts[1..(before.starts.len() - 1)] {
        if g > before.mid {
            breaks.push((g - before.mid) / (1.0 - before.mid));
        }
    }
    for &g in &after.starts[1..(after.starts.len() - 1)] {
        if g < after.mid {
            breaks.push(1.0 - g / after.mid);
        }
    }
    breaks.retain(|&t| t > 1e-6 && t < 1.0 - 1e-6);
    breaks.sort_by(|a, b| a.total_cmp(b));
    let mut joins: Vec<f64> = Vec::new();
    for t in breaks {
        if joins.last().map_or(true, |&prev| t - prev > 1e-6) {
            joins.push(t);
        }
    }
    let mut middle = Vec::new();
    for j in 0..(m - 1) {
        let t = ((j + 1) as f64) / (m as f64);
        if joins.iter().all(|&b| (t - b).abs() > 0.3 / (m as f64)) {
            middle.push(t);
        }
    }
    for &b in &joins {
        for _ in 0..(p - 1) {
            middle.push(b);
        }
    }
    middle.sort_by(|a, b| a.total_cmp(b));
    let mut knots = Vec::with_capacity(2 * (p + 1) + middle.len());
    knots.resize(p + 1, 0.0);
    knots.extend(middle);
    knots.resize(knots.len() + p + 1, 1.0);
    knots
}

fn greville(k_knots: &[f64], p: usize) -> Vec<f64> {
    let count = k_knots.len() - p - 1;
    (0..count)
        .map(|i| {
            let mut s = 0.0;
            for r in 1..=p {
                s += k_knots[i + r];
            }
            s / (p as f64)
        })
        .collect()
}

fn build_net(hole: &Hole<'_>, m: usize, p: usize) -> Result<Net, BevelError> {
    let n = hole.sides.len();
    let knots: Vec<Vec<f64>> = (0..n).map(|k| spoke_knots(hole, k, m, p)).collect();
    let sizes: Vec<usize> = knots.iter().map(|k_vec| k_vec.len() - p - 1).collect();
    let mut spoke_base = Vec::with_capacity(n);
    let mut next = 1usize;
    for &size in &sizes {
        spoke_base.push(next);
        next += size - 1;
    }
    let mut quad_base = Vec::with_capacity(n);
    for k in 0..n {
        quad_base.push(next);
        next += (sizes[(k + n - 1) % n] - 1) * (sizes[k] - 1);
    }
    let mut net = Net {
        n,
        p,
        knots,
        spoke_base,
        quad_base,
        values: vec![[0.0, 0.0, 0.0]; next],
        fixed: vec![false; next],
    };

    let o = hole.center;
    let mut spoke_rows: Vec<Vec<P3>> = Vec::with_capacity(n);
    for k in 0..n {
        let k_vec = &net.knots[k];
        let size = sizes[k];
        let e = hole.mids[k];
        let d = side_at(&hole.sides[k], hole.sides[k].mid).inward;
        let len = norm3(sub3(e, o));
        let m0 = scale3(hole.spokes[k], hole.spoke_length);
        let m1 = match d {
            None => scale3(unit3(sub3(e, o)), len),
            Some(dv) => scale3(dv, -len),
        };
        let mut row = fit_row(
            |t| {
                let t2 = t * t;
                let t3 = t2 * t;
                add3(
                    add3(
                        scale3(o, 2.0 * t3 - 3.0 * t2 + 1.0),
                        scale3(m0, t3 - 2.0 * t2 + t),
                    ),
                    add3(scale3(e, -2.0 * t3 + 3.0 * t2), scale3(m1, t3 - t2)),
                )
            },
            k_vec,
            p,
        )?;
        row[0] = o;
        row[1] = add3(
            o,
            scale3(hole.spokes[k], (hole.spoke_length * k_vec[p + 1]) / (p as f64)),
        );
        row[size - 1] = e;
        spoke_rows.push(row);
    }

    let mut rows_u: Vec<Vec<P3>> = Vec::with_capacity(n);
    let mut rows_v: Vec<Vec<P3>> = Vec::with_capacity(n);
    for k in 0..n {
        let mut u = fit_row(|t| outer_sample(hole, k, true, t).point, net.knots_v(k), p)?;
        let mut v = fit_row(|t| outer_sample(hole, k, false, t).point, net.knots_u(k), p)?;
        let corner = scale3(add3(*u.last().unwrap(), *v.last().unwrap()), 0.5);
        *u.last_mut().unwrap() = corner;
        *v.last_mut().unwrap() = corner;
        rows_u.push(u);
        rows_v.push(v);
    }
    // For multi-piece sides, align the two half-side first tangents at each midpoint `e_k`
    // when they are already nearly opposite: any tiny least-squares residual from a piece-join
    // jump further along the side would otherwise be divided by `(1 - t)` in the spoke rows.
    for k in 0..n {
        if hole.sides[k].pieces.len() <= 1 {
            continue;
        }
        let next_k = (k + 1) % n;
        let e = hole.mids[k];
        let da = sub3(rows_v[k][1], e);
        let db = sub3(rows_u[next_k][1], e);
        let la = norm3(da);
        let lb = norm3(db);
        if la > 0.0 && lb > 0.0 {
            let ua = scale3(da, 1.0 / la);
            let ub = scale3(db, 1.0 / lb);
            if dot3(ua, ub) < -0.999 {
                let axis = unit3(sub3(ua, ub));
                rows_v[k][1] = add3(e, scale3(axis, la));
                rows_u[next_k][1] = sub3(e, scale3(axis, lb));
            }
        }
    }

    net.values[0] = o;
    net.fixed[0] = true;
    for k in 0..n {
        let size = sizes[k];
        for j in 1..size {
            let id = net.point_of(k, 0, j);
            net.values[id] = spoke_rows[k][j];
            net.fixed[id] = j == 1 || j == size - 1;
        }
    }

    for k in 0..n {
        let gu = greville(net.knots_u(k), p);
        let gv = greville(net.knots_v(k), p);
        let nu = gu.len();
        let nv = gv.len();
        let left = &spoke_rows[k];
        let bottom = &spoke_rows[(k + n - 1) % n];
        let right = &rows_u[k];
        let top = &rows_v[k];
        let c10 = bottom[nu - 1];
        let c01 = left[nv - 1];
        let c11 = right[nv - 1];
        for i in 1..nu {
            for j in 1..nv {
                let id = net.point_of(k, i, j);
                if i == nu - 1 || j == nv - 1 {
                    net.values[id] = if i == nu - 1 { right[j] } else { top[i] };
                    net.fixed[id] = true;
                    continue;
                }
                let a = gu[i];
                let b = gv[j];
                net.values[id] = sub3(
                    add3(
                        add3(scale3(left[j], 1.0 - a), scale3(right[j], a)),
                        add3(scale3(bottom[i], 1.0 - b), scale3(top[i], b)),
                    ),
                    add3(
                        add3(scale3(o, (1.0 - a) * (1.0 - b)), scale3(c10, a * (1.0 - b))),
                        add3(scale3(c01, (1.0 - a) * b), scale3(c11, a * b)),
                    ),
                );
            }
        }
    }
    Ok(net)
}

/// One penalty row: `(point_id, coord, weight)` terms and right-hand side.
struct Row {
    terms: Vec<(usize, usize, f64)>,
    rhs: f64,
}

/// Minimize the shared fairing energy of all quads plus a weak pull toward `target` and
/// the penalty rows, over the free control points (xyz coupled by the rows).
fn solve_plate(net: &mut Net, target: &[P3], rows: &[Row]) -> Result<(), BevelError> {
    let origin = net.values[0];
    let local = |p: P3| -> P3 { sub3(p, origin) };
    let mut index = vec![-1i32; net.values.len()];
    let mut free = 0usize;
    for (id, &is_fixed) in net.fixed.iter().enumerate() {
        if !is_fixed {
            index[id] = free as i32;
            free += 1;
        }
    }
    let size = 3 * free;
    if size == 0 {
        return Ok(());
    }
    let mut a_mat = vec![0.0; size * size];
    let mut b_vec = vec![0.0; size];
    for k in 0..net.n {
        let ku = net.knots_u(k).to_vec();
        let kv = net.knots_v(k).to_vec();
        let s = net.count_of(&kv);
        for_each_fairing(net.p, &ku, net.p, &kv, FAIR, |ki, kj, g| {
            let fi = index[net.point_of(k, ki / s, ki % s)];
            if fi < 0 {
                return;
            }
            let id_j = net.point_of(k, kj / s, kj % s);
            let fj = index[id_j];
            let fiu = fi as usize;
            let loc_j = local(net.values[id_j]);
            for c in 0..3 {
                let r = 3 * fiu + c;
                if fj >= 0 {
                    a_mat[r * size + 3 * (fj as usize) + c] += g;
                } else {
                    b_vec[r] -= g * loc_j[c];
                }
            }
        });
    }
    let mut diagonal = 0.0;
    for r in 0..size {
        diagonal += a_mat[r * size + r];
    }
    diagonal /= size as f64;
    for (id, &f) in index.iter().enumerate() {
        if f < 0 {
            continue;
        }
        let fu = f as usize;
        let loc_t = local(target[id]);
        for c in 0..3 {
            let r = 3 * fu + c;
            a_mat[r * size + r] += PULL * diagonal;
            b_vec[r] += PULL * diagonal * loc_t[c];
        }
    }
    let weight = PENALTY * diagonal;
    let mut vars: Vec<usize> = Vec::new();
    let mut coefs: Vec<f64> = Vec::new();
    for row in rows {
        vars.clear();
        coefs.clear();
        let mut rhs = row.rhs;
        let mut length = 0.0;
        for &(id, c, w) in &row.terms {
            length += w * w;
            let f = index[id];
            if f < 0 {
                rhs -= w * local(net.values[id])[c];
            } else {
                vars.push(3 * (f as usize) + c);
                coefs.push(w);
            }
        }
        if vars.is_empty() || !(length > 0.0) {
            continue;
        }
        let wr = weight / length;
        for (a, &va) in vars.iter().enumerate() {
            let ca = coefs[a] * wr;
            b_vec[va] += ca * rhs;
            for (b, &vb) in vars.iter().enumerate() {
                a_mat[va * size + vb] += ca * coefs[b];
            }
        }
    }
    // Symmetric diagonal scaling keeps the penalty rows from swamping the pivots.
    let mut d = vec![0.0; size];
    for r in 0..size {
        d[r] = 1.0 / a_mat[r * size + r].sqrt();
    }
    for r in 0..size {
        b_vec[r] *= d[r];
        let dr = d[r];
        for c in 0..size {
            a_mat[r * size + c] *= dr * d[c];
        }
    }
    let y = solve_multi(&a_mat, &b_vec, size, 1)?;
    for (id, &f) in index.iter().enumerate() {
        if f >= 0 {
            let fu = f as usize;
            let x0 = y[3 * fu] * d[3 * fu];
            let x1 = y[3 * fu + 1] * d[3 * fu + 1];
            let x2 = y[3 * fu + 2] * d[3 * fu + 2];
            net.values[id] = add3(origin, [x0, x1, x2]);
        }
    }
    Ok(())
}

fn normal_row(t: &[(usize, f64)], n: P3, rhs: f64) -> Row {
    let mut terms = Vec::with_capacity(t.len() * 3);
    for &(id, w) in t {
        for c in 0..3 {
            terms.push((id, c, w * n[c]));
        }
    }
    Row { terms, rhs }
}

/// Continuity rows: outer G1 (and G2 from the current net), spoke G1 when `spokes`.
fn plate_rows(
    hole: &Hole<'_>,
    net: &Net,
    continuity: Continuity,
    spokes: bool,
    g2: bool,
) -> Vec<Row> {
    let mut rows = Vec::new();
    if continuity == Continuity::G0 {
        return rows;
    }
    let n = net.n;
    for k in 0..n {
        for on_u in [true, false] {
            let k_vec = if on_u { net.knots_v(k) } else { net.knots_u(k) };
            for t in collocation(k_vec, net.p) {
                let sample = outer_sample(hole, k, on_u, t);
                let Some(c) = sample.curvature else {
                    continue;
                };
                let (u, v) = if on_u { (1.0, t) } else { (t, 1.0) };
                let (du, dv) = if on_u { (1, 0) } else { (0, 1) };
                let d1 = net.terms(k, u, v, du, dv);
                rows.push(normal_row(&d1, c.normal, 0.0));
                if !g2 {
                    continue;
                }
                let x_vec = net.combine(&d1);
                let x_dot_n = dot3(x_vec, c.normal);
                let x2 = dot3(x_vec, x_vec) - x_dot_n * x_dot_n;
                let d2 = net.terms(k, u, v, 2 * du, 2 * dv);
                rows.push(normal_row(&d2, c.normal, normal_curvature(&c, x_vec) * x2));
            }
        }
    }
    if !spokes {
        return rows;
    }
    let factor = 2.0 * cos((2.0 * PI) / (n as f64));
    for k in 0..n {
        let a = norm3(net.combine(&net.terms(k, 0.0, 1.0, 1, 0)));
        let b = norm3(net.combine(&net.terms(k + 1, 1.0, 0.0, 0, 1)));
        let end = if a > 0.0 && b > 0.0 { b / a } else { 1.0 };
        for t in collocation(net.knots_v(k), net.p) {
            let h = factor * (1.0 - t);
            let mu = 1.0 + (end - 1.0) * t;
            let left = net.terms(k, 0.0, t, 1, 0);
            let right = net.terms(k + 1, t, 0.0, 0, 1);
            let along = net.terms(k, 0.0, t, 0, 1);
            for c in 0..3 {
                let mut terms = Vec::with_capacity(left.len() + right.len() + along.len());
                for &(id, w) in &left {
                    terms.push((id, c, mu * w));
                }
                for &(id, w) in &right {
                    terms.push((id, c, w));
                }
                for &(id, w) in &along {
                    terms.push((id, c, -h * w));
                }
                rows.push(Row { terms, rhs: 0.0 });
            }
        }
    }
    rows
}

fn max_residual(a: EdgeResidual, b: EdgeResidual) -> EdgeResidual {
    EdgeResidual {
        gap: a.gap.max(b.gap),
        angle: a.angle.max(b.angle),
        curvature: a.curvature.max(b.curvature),
        curvature_ratio: a.curvature_ratio.max(b.curvature_ratio),
        rate: a.rate.max(b.rate),
        rate_ratio: a.rate_ratio.max(b.rate_ratio),
        samples: a.samples + b.samples,
    }
}

/// Gap of a quad side to a bare-curve hole side (no ribbon to compare with).
fn gap_to(q: &NurbsSurface, side: PatchSide, polyline: &[P3]) -> EdgeResidual {
    let mut gap = 0.0_f64;
    let samples = 32usize;
    for k in 0..samples {
        let (u, v) = side_parameters(q, side, (k as f64 + 0.5) / (samples as f64));
        let p = surface_point(q, u, v);
        let mut best = f64::INFINITY;
        for i in 1..polyline.len() {
            let a = polyline[i - 1];
            let ab = sub3(polyline[i], a);
            let l2 = dot3(ab, ab);
            let f = if l2 == 0.0 {
                0.0
            } else {
                (dot3(sub3(p, a), ab) / l2).clamp(0.0, 1.0)
            };
            best = best.min(norm3(sub3(p, add3(a, scale3(ab, f)))));
        }
        gap = gap.max(best);
    }
    EdgeResidual {
        gap,
        angle: 0.0,
        curvature: 0.0,
        curvature_ratio: 0.0,
        rate: 0.0,
        rate_ratio: 0.0,
        samples,
    }
}

fn measure(hole: &Hole<'_>, patches: &[NurbsSurface]) -> Result<(Vec<FillResidual>, f64), BevelError> {
    let n = patches.len();
    let mut residual = Vec::with_capacity(2 * n);
    let mut worst = 0.0_f64;
    for i in 0..n {
        let side = &hole.sides[i];
        let a = &patches[i];
        let b = &patches[(i + 1) % n];
        let r = if side.bare {
            max_residual(
                gap_to(a, PatchSide::V1, &side.points),
                gap_to(b, PatchSide::U1, &side.points),
            )
        } else {
            let targets: Vec<EdgeTarget<'_>> = side
                .pieces
                .iter()
                .map(|p| match p.boundary {
                    FillBoundary::Surface { surface, side, .. } => EdgeTarget {
                        surface,
                        side: *side,
                    },
                    FillBoundary::Curve { .. } => unreachable!("non-bare side only has surfaces"),
                })
                .collect();
            let ra = measure_edge_to(a, PatchSide::V1, &targets, None)?;
            let rb = measure_edge_to(b, PatchSide::U1, &targets, None)?;
            max_residual(ra, rb)
        };
        worst = worst.max(r.angle);
        residual.push(FillResidual::from_edge(FillEdgeKind::Side, side.index, r));
    }
    for k in 0..n {
        let r = measure_edge(
            &patches[k],
            PatchSide::U0,
            &patches[(k + 1) % n],
            PatchSide::V0,
            None,
        )?;
        worst = worst.max(r.angle);
        residual.push(FillResidual::from_edge(
            FillEdgeKind::Spoke,
            hole.sides[k].index,
            r,
        ));
    }
    Ok((residual, worst))
}

fn loop_tangent(side: &Side<'_>, g: f64) -> P3 {
    let h = 1e-4;
    let a = (g - h).max(0.0);
    let b = (g + h).min(1.0);
    unit3(sub3(side_at(side, b).point, side_at(side, a).point))
}

fn boundary_normal(side: &Side<'_>, g: f64) -> Option<P3> {
    let s = side_at(side, g);
    let (_, inward) = (s.curvature?, s.inward?);
    let r = unit3(cross3(loop_tangent(side, g), inward));
    if norm3(r) > 0.0 {
        Some(r)
    } else {
        None
    }
}

struct Orientation {
    angle: f64,
    quad: usize,
    u: f64,
    v: f64,
    point: P3,
}

fn orientation(hole: &Hole<'_>, patches: &[NurbsSurface]) -> Orientation {
    let n = patches.len();
    let sides = &hole.sides;
    let mids: Vec<Option<P3>> = sides.iter().map(|s| boundary_normal(s, s.mid)).collect();
    let mut up = [0.0, 0.0, 0.0];
    for r in mids.iter().flatten() {
        up = add3(up, *r);
    }
    if !(norm3(up) > 0.0) {
        let d = surface_derivatives(&patches[0], 0.0, 0.0, 1);
        up = cross3(d[1][0], d[0][1]);
    }
    let center = unit3(up);
    let corners: Vec<Option<P3>> = sides.iter().map(|s| boundary_normal(s, 0.0)).collect();
    let mut samples: Vec<(usize, f64, f64, P3, P3, P3)> = Vec::new();
    let mut sign = 0.0;
    for (k, q) in patches.iter().enumerate() {
        let r00 = center;
        let r10 = mids[(k + n - 1) % n].unwrap_or(center);
        let r11 = corners[k].unwrap_or(center);
        let r01 = mids[k].unwrap_or(center);
        for i in 0..=ORIENT_GRID {
            for j in 0..=ORIENT_GRID {
                let u = (i as f64) / (ORIENT_GRID as f64);
                let v = (j as f64) / (ORIENT_GRID as f64);
                let d = surface_derivatives(q, u, v, 1);
                let normal = unit3(cross3(d[1][0], d[0][1]));
                if !(norm3(normal) > 0.0) {
                    continue;
                }
                let ref_n = add3(
                    add3(
                        scale3(r00, (1.0 - u) * (1.0 - v)),
                        scale3(r10, u * (1.0 - v)),
                    ),
                    add3(scale3(r11, u * v), scale3(r01, (1.0 - u) * v)),
                );
                sign += dot3(normal, ref_n);
                samples.push((k, u, v, d[0][0], normal, ref_n));
            }
        }
    }
    let s = if sign < 0.0 { -1.0 } else { 1.0 };
    let mut worst = Orientation {
        angle: 0.0,
        quad: 0,
        u: 0.0,
        v: 0.0,
        point: hole.center,
    };
    for (k, u, v, point, normal, ref_n) in samples {
        let a = angle_deg(scale3(normal, s), ref_n);
        if a > worst.angle {
            worst = Orientation {
                angle: a,
                quad: k,
                u,
                v,
                point,
            };
        }
    }
    worst
}

fn corner_mismatch(hole: &Hole<'_>) -> Vec<f64> {
    let n = hole.sides.len();
    hole.sides
        .iter()
        .enumerate()
        .map(|(k, s)| {
            let a = boundary_normal(&hole.sides[(k + n - 1) % n], 1.0);
            let b = boundary_normal(s, 0.0);
            match (a, b) {
                (Some(na), Some(nb)) => angle_deg(na, nb),
                _ => 0.0,
            }
        })
        .collect()
}

fn make_hole<'a>(sides: Vec<Side<'a>>) -> Result<Hole<'a>, BevelError> {
    let n = sides.len();
    let mut newell = [0.0, 0.0, 0.0];
    let lp: Vec<P3> = sides.iter().flat_map(|s| s.points.iter().copied()).collect();
    for (i, &a) in lp.iter().enumerate() {
        let b = lp[(i + 1) % lp.len()];
        newell = add3(newell, cross3(a, b));
    }
    let perimeter: f64 = sides.iter().map(|s| s.length).sum();
    if !(norm3(newell) > 1e-9 * perimeter * perimeter) {
        return Err(degenerate_geometry(
            "the boundary loop encloses an area",
            format!("{{\"area\":{}}}", fmt_json_f64(norm3(newell) * 0.5)),
            Some("the hole sides must not fold back onto each other"),
        ));
    }
    let n_hat = unit3(newell);
    let mids: Vec<P3> = sides.iter().map(|s| side_at(s, s.mid).point).collect();
    let mut g_sum = [0.0, 0.0, 0.0];
    for &m in &mids {
        g_sum = add3(g_sum, m);
    }
    let g_center = scale3(g_sum, 1.0 / (n as f64));
    let mut lambda = 0.0;
    for (i, &e) in mids.iter().enumerate() {
        let d = side_at(&sides[i], sides[i].mid).inward;
        let big_d = flat(sub3(g_center, e), n_hat);
        let rise = if let Some(dv) = d {
            let big_d_len = norm3(big_d);
            if big_d_len > 0.0 {
                let den = norm3(add3(flat(dv, n_hat), unit3(big_d)));
                if den > 1e-9 {
                    (dot3(dv, n_hat) * big_d_len) / den
                } else {
                    0.0
                }
            } else {
                0.0
            }
        } else {
            0.0
        };
        lambda += rise + dot3(sub3(e, g_center), n_hat);
    }
    let center = add3(g_center, scale3(n_hat, lambda / (n as f64)));
    let r0 = flat(sub3(mids[0], center), n_hat);
    let e1 = if norm3(r0) > 0.0 {
        unit3(r0)
    } else {
        let helper = if n_hat[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 1.0, 0.0]
        };
        unit3(flat(helper, n_hat))
    };
    let e2 = cross3(n_hat, e1);
    let mut sx = 0.0;
    let mut sy = 0.0;
    for (k, &e) in mids.iter().enumerate() {
        let r = sub3(e, center);
        let a = atan2(dot3(r, e2), dot3(r, e1)) - (2.0 * PI * (k as f64)) / (n as f64);
        sx += cos(a);
        sy += sin(a);
    }
    let phi = atan2(sy, sx);
    let spokes: Vec<P3> = (0..n)
        .map(|k| {
            let a = phi + (2.0 * PI * (k as f64)) / (n as f64);
            add3(scale3(e1, cos(a)), scale3(e2, sin(a)))
        })
        .collect();
    let spoke_length = mids
        .iter()
        .map(|&e| norm3(sub3(e, center)))
        .sum::<f64>()
        / (n as f64);
    Ok(Hole {
        sides,
        center,
        spokes,
        spoke_length,
        mids,
    })
}

/// Fill an N-sided hole with `spokes` controlling whether spoke G1 continuity rows and the
/// 0.1 degree G1 budget gate are active (`false` is the falsifier of the simultaneous solve).
pub fn fill_quads(options: &FillOptions, spokes: bool) -> Result<FillResult, BevelError> {
    let given = &options.boundaries;
    let n = given.len();
    if !(3..=8).contains(&n) {
        return Err(invalid_arg(
            "a fill has 3 to 8 sides",
            format!("{{\"sides\":{n}}}"),
        ));
    }
    for (i, side) in given.iter().enumerate() {
        if side.is_empty() {
            return Err(invalid_arg(
                "a side holds at least one boundary",
                format!("{{\"side\":{i}}}"),
            ));
        }
        for b in side {
            check_boundary(b, i)?;
        }
    }
    let continuity = options.continuity.unwrap_or(Continuity::G1);
    if !matches!(continuity, Continuity::G0 | Continuity::G1 | Continuity::G2) {
        return Err(invalid_arg(
            "continuity is 'G0', 'G1' or 'G2'",
            format!("{{\"continuity\":{}}}", fmt_json_str(continuity.as_str())),
        ));
    }
    let tolerance = options.tolerance.unwrap_or(1e-6);
    if !(tolerance.is_finite() && tolerance > 0.0) {
        return Err(invalid_arg(
            "tolerance is a positive number of meters",
            format!("{{\"tolerance\":{}}}", fmt_json_f64(tolerance)),
        ));
    }
    let oriented = orient(given, tolerance)?;
    let mut sides: Vec<Side<'_>> = oriented
        .into_iter()
        .enumerate()
        .map(|(i, pieces)| make_side(pieces, i))
        .collect();
    for s in &sides {
        if !(s.length > tolerance) {
            return Err(degenerate_geometry(
                "every hole side has a length above tolerance",
                format!(
                    "{{\"side\":{},\"length\":{},\"tolerance\":{}}}",
                    s.index,
                    fmt_json_f64(s.length),
                    fmt_json_f64(tolerance)
                ),
                Some("merge a zero-length side into its neighbour"),
            ));
        }
    }
    // Orient the loop so the quads face the way the neighbour surfaces do.
    let mut vote = 0.0;
    for s in &sides {
        for q in 1..16 {
            let a = side_at(s, (q as f64 - 0.5) / 16.0);
            let b = side_at(s, (q as f64 + 0.5) / 16.0);
            let m = side_at(s, (q as f64) / 16.0);
            if let (Some(c), Some(inward)) = (m.curvature, m.inward) {
                vote += dot3(c.normal, cross3(sub3(b.point, a.point), inward));
            }
        }
    }
    if vote < 0.0 {
        sides = sides.into_iter().rev().map(reverse_side).collect();
    }
    let hole = make_hole(sides)?;
    let p = if continuity == Continuity::G2 { 5 } else { 3 };
    let spans: &[usize] = if continuity == Continuity::G0 {
        &[2]
    } else {
        &[2, 3, 4, 6]
    };
    let mut best: Option<FillResult> = None;
    let mut fold: Option<Orientation> = None;
    let mut worst = 0.0_f64;
    for &m in spans {
        let mut net = build_net(&hole, m, p)?;
        let coons = net.values.clone();
        let rows = plate_rows(&hole, &net, continuity, spokes, false);
        solve_plate(&mut net, &coons, &rows)?;
        if continuity == Continuity::G2 {
            for _ in 0..3 {
                let target = net.values.clone();
                let g2_rows = plate_rows(&hole, &net, continuity, spokes, true);
                solve_plate(&mut net, &target, &g2_rows)?;
            }
        }
        let patches: Vec<NurbsSurface> = (0..n).map(|k| net.quad(k)).collect();
        let (residual, measured_worst) = measure(&hole, &patches)?;
        let turn = orientation(&hole, &patches);
        let spread = turn.angle;
        fold = if spread > 90.0 { Some(turn) } else { None };
        worst = measured_worst;
        best = Some(FillResult {
            patches,
            residual,
            normal_spread: spread,
        });
        if fold.is_none() && (continuity == Continuity::G0 || worst <= G1_TARGET) {
            break;
        }
    }
    if let Some(f) = fold {
        let side_lens: Vec<f64> = hole.sides.iter().map(|s| s.length).collect();
        return Err(degenerate_geometry(
            "the fill quads keep the orientation of the boundary (no fold)",
            format!(
                "{{\"quad\":{},\"angle\":{},\"point\":{},\"u\":{},\"v\":{},\"sides\":{}}}",
                f.quad,
                fmt_json_f64(f.angle),
                fmt_json_slice(&f.point),
                fmt_json_f64(f.u),
                fmt_json_f64(f.v),
                fmt_json_slice(&side_lens)
            ),
            Some("the hole is too thin for the midpoint quads: split it into better-proportioned holes or widen its short side"),
        ));
    }
    let result = best.expect("spans is always non-empty");
    if spokes && continuity != Continuity::G0 && worst > G1_TARGET {
        let corners = corner_mismatch(&hole);
        let inconsistent = corners.iter().any(|&a| a > G1_TARGET);
        let worst_of = |edge: FillEdgeKind| -> f64 {
            result
                .residual
                .iter()
                .filter(|r| r.edge == edge)
                .map(|r| r.angle)
                .fold(0.0_f64, f64::max)
        };
        let hint = if inconsistent {
            "the neighbour normals are inconsistent at the hole corners (cornerMismatch, degrees): make neighbouring boundaries meet G1 at each corner"
        } else {
            "the solve did not reach the G1 budget: request G1 instead of G2, or split the hole"
        };
        return Err(failed_precondition(
            format!("the fill meets its neighbours and itself G1 within {G1_TARGET} degree"),
            format!(
                "{{\"sideAngle\":{},\"spokeAngle\":{},\"target\":{},\"cornerMismatch\":{}}}",
                fmt_json_f64(worst_of(FillEdgeKind::Side)),
                fmt_json_f64(worst_of(FillEdgeKind::Spoke)),
                fmt_json_f64(G1_TARGET),
                fmt_json_slice(&corners)
            ),
            Some(hint),
        ));
    }
    Ok(result)
}

/// Fill an N-sided hole (`3..=8` sides) bounded by patch sides or curves with `n` quads
/// meeting neighbours G1 (or G2 along outer sides) and each other G1 across spokes.
pub fn fill_n(options: &FillOptions) -> Result<FillResult, BevelError> {
    fill_quads(options, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn bezier(n: usize) -> Vec<f64> {
        let mut k = vec![0.0; n + 1];
        k.resize(2 * (n + 1), 1.0);
        k
    }

    fn biquadratic<F: Fn(f64, f64) -> P3>(f: F) -> NurbsSurface {
        let ts = [0.0, 0.5, 1.0];
        let solve1 = |vals: [P3; 3]| -> [P3; 3] {
            let [a, m, b] = vals;
            [
                a,
                [
                    2.0 * m[0] - (a[0] + b[0]) * 0.5,
                    2.0 * m[1] - (a[1] + b[1]) * 0.5,
                    2.0 * m[2] - (a[2] + b[2]) * 0.5,
                ],
                b,
            ]
        };
        let mut along_v = [[ [0.0; 3]; 3 ]; 3];
        for i in 0..3 {
            let row = [f(ts[i], ts[0]), f(ts[i], ts[1]), f(ts[i], ts[2])];
            along_v[i] = solve1(row);
        }
        let mut points = vec![[0.0; 3]; 9];
        for j in 0..3 {
            let col = solve1([along_v[0][j], along_v[1][j], along_v[2][j]]);
            for i in 0..3 {
                points[i * 3 + j] = col[i];
            }
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points,
            weights: None,
            knots_u: bezier(2),
            knots_v: bezier(2),
        }
    }

    fn tilt(p: P3) -> P3 {
        let [x, y, z] = p;
        let c = 0.4_f64.cos();
        let s = 0.4_f64.sin();
        let y1 = c * y - s * z;
        let z1 = s * y + c * z;
        let c2 = 0.7_f64.cos();
        let s2 = 0.7_f64.sin();
        [c2 * x + s2 * z1 + 0.3, y1 - 0.2, -s2 * x + c2 * z1 + 1.1]
    }

    fn regular(n: usize, r: f64) -> Vec<[f64; 2]> {
        (0..n)
            .map(|k| {
                let a = (2.0 * PI * (k as f64)) / (n as f64);
                [r * a.cos(), r * a.sin()]
            })
            .collect()
    }

    fn ring<M: Fn(P3) -> P3>(polygon: &[[f64; 2]], a: f64, map: M) -> Vec<FillBoundary> {
        let n = polygon.len();
        (0..n)
            .map(|k| {
                let pa = polygon[k];
                let pb = polygon[(k + 1) % n];
                let surface = biquadratic(|u, v| {
                    let s = 1.0 + 0.5 * v;
                    let x = s * ((1.0 - u) * pa[0] + u * pb[0]);
                    let y = s * ((1.0 - u) * pa[1] + u * pb[1]);
                    map([x, y, a * (x * x + y * y)])
                });
                FillBoundary::Surface {
                    surface,
                    side: PatchSide::V0,
                    range: None,
                }
            })
            .collect()
    }

    fn cylinder(axis: usize) -> NurbsSurface {
        let b = (axis + 1) % 3;
        let c = (axis + 2) % 3;
        let at = |pb: f64, pc: f64, pa: f64| -> P3 {
            let mut p = [0.0; 3];
            p[b] = pb;
            p[c] = pc;
            p[axis] = pa;
            p
        };
        let arc = [[1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];
        let w = FRAC_1_SQRT_2;
        let mut points = Vec::with_capacity(6);
        let mut weights = Vec::with_capacity(6);
        for (i, &[pb, pc]) in arc.iter().enumerate() {
            points.push(at(pb, pc, -0.6));
            points.push(at(pb, pc, 0.0));
            let wi = if i == 1 { w } else { 1.0 };
            weights.push(wi);
            weights.push(wi);
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points,
            weights: Some(weights),
            knots_u: bezier(2),
            knots_v: bezier(1),
        }
    }

    fn octant() -> Vec<FillBoundary> {
        (0..3)
            .map(|a| FillBoundary::Surface {
                surface: cylinder(a),
                side: PatchSide::V1,
                range: None,
            })
            .collect()
    }

    fn worst_angle(r: &[FillResidual], edge: FillEdgeKind) -> f64 {
        r.iter()
            .filter(|x| x.edge == edge)
            .map(|x| x.angle)
            .fold(0.0_f64, f64::max)
    }

    fn worst_gap(r: &[FillResidual], edge: FillEdgeKind) -> f64 {
        r.iter()
            .filter(|x| x.edge == edge)
            .map(|x| x.gap)
            .fold(0.0_f64, f64::max)
    }

    #[test]
    fn fills_6_sided_tilted_planar_hexagon_in_plane() {
        let r = fill_n(&FillOptions::from_sides(ring(&regular(6, 1.0), 0.0, tilt))).unwrap();
        assert_eq!(r.patches.len(), 6);
        assert_eq!(r.residual.len(), 12);
        let o = tilt([0.0, 0.0, 0.0]);
        let z = tilt([0.0, 0.0, 1.0]);
        let tn = sub3(z, o);
        let mut off = 0.0_f64;
        for q in &r.patches {
            for &p in &q.points {
                off = off.max(dot3(sub3(p, o), tn).abs());
            }
        }
        assert!(off < 1e-9, "off-plane drift: {off}");
        assert!(worst_gap(&r.residual, FillEdgeKind::Side) < 1e-12);
        assert!(worst_angle(&r.residual, FillEdgeKind::Side) < 1e-6);
        assert!(worst_angle(&r.residual, FillEdgeKind::Spoke) < 1e-6);
    }

    #[test]
    fn fills_3_sided_sphere_octant_with_g1_residuals() {
        let r = fill_n(&FillOptions::from_sides(octant())).unwrap();
        assert_eq!(r.patches.len(), 3);
        let mut radial = 0.0_f64;
        for q in &r.patches {
            for i in 0..=10 {
                for j in 0..=10 {
                    let p = surface_point(q, (i as f64) / 10.0, (j as f64) / 10.0);
                    radial = radial.max((norm3(p) - 1.0).abs());
                }
            }
        }
        assert!(radial < 0.005, "radial error: {radial}");
        assert!(worst_angle(&r.residual, FillEdgeKind::Side) <= 0.1);
        assert!(worst_angle(&r.residual, FillEdgeKind::Spoke) <= 0.1);
        assert!(r.normal_spread < 90.0);
    }

    #[test]
    fn fills_4_sided_and_5_sided_planar_and_curved_holes() {
        for &(n, a) in &[(4, 0.0), (5, 0.0), (4, 0.3), (5, 0.3)] {
            let r = fill_n(&FillOptions::from_sides(ring(&regular(n, 1.0), a, |p| p))).unwrap();
            assert_eq!(r.patches.len(), n);
            assert!(worst_angle(&r.residual, FillEdgeKind::Side) <= 0.1);
            assert!(worst_angle(&r.residual, FillEdgeKind::Spoke) <= 0.1);
            assert!(worst_gap(&r.residual, FillEdgeKind::Side) < 1e-6);
        }
    }

    #[test]
    fn fills_g0_and_multi_piece_reversed_and_bare_curves_and_falsifies_without_spokes() {
        let hex = ring(&regular(6, 1.0), 0.2, |p| p);
        let split_surf = match &hex[2] {
            FillBoundary::Surface { surface, .. } => surface.clone(),
            _ => unreachable!(),
        };
        let mut boundaries: Vec<Vec<FillBoundary>> = Vec::new();
        boundaries.push(vec![hex[0].clone()]);
        boundaries.push(vec![hex[1].clone()]);
        boundaries.push(vec![
            FillBoundary::Surface {
                surface: split_surf.clone(),
                side: PatchSide::V0,
                range: Some([0.0, 0.4]),
            },
            FillBoundary::Surface {
                surface: split_surf,
                side: PatchSide::V0,
                range: Some([0.4, 1.0]),
            },
        ]);
        boundaries.push(vec![hex[3].clone()]);
        boundaries.push(vec![hex[4].clone()]);
        boundaries.push(vec![hex[5].clone()]);

        let multi = fill_n(&FillOptions {
            boundaries,
            continuity: Some(Continuity::G1),
            tolerance: None,
        })
        .unwrap();
        assert!(worst_angle(&multi.residual, FillEdgeKind::Side) <= 0.1);
        assert!(worst_angle(&multi.residual, FillEdgeKind::Spoke) <= 0.1);

        // G0 fill on curved pentagon.
        let g0 = fill_n(&FillOptions {
            boundaries: ring(&regular(5, 1.0), 0.25, |p| p)
                .into_iter()
                .map(|b| vec![b])
                .collect(),
            continuity: Some(Continuity::G0),
            tolerance: None,
        })
        .unwrap();
        assert_eq!(g0.patches.len(), 5);
        assert!(worst_gap(&g0.residual, FillEdgeKind::Side) < 1e-6);

        // Bare rational curves (3-sided octant boundary curves).
        let bare_curves: Vec<FillBoundary> = (0..3)
            .map(|a| {
                let s = cylinder(a);
                let pts: Vec<P3> = (0..s.nu).map(|i| s.point_at(i, 1)).collect();
                FillBoundary::Curve {
                    curve: NurbsCurve {
                        degree: 2,
                        points: pts,
                        weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
                        knots: bezier(2),
                    },
                }
            })
            .collect();
        let bare = fill_n(&FillOptions::from_sides(bare_curves)).unwrap();
        assert!(worst_gap(&bare.residual, FillEdgeKind::Side) < 1e-4);
        assert!(worst_angle(&bare.residual, FillEdgeKind::Spoke) <= 0.1);

        // Falsifier: `fill_quads(..., false)` omits spoke G1 rows on curved octant, creating spoke kink > 0.1 deg.
        let no_spokes = fill_quads(&FillOptions::from_sides(octant()), false).unwrap();
        assert!(worst_angle(&no_spokes.residual, FillEdgeKind::Spoke) > 0.1);
    }

    #[test]
    fn rejects_invalid_side_counts_ranges_continuity_and_open_loops() {
        let hex = ring(&regular(6, 1.0), 0.0, |p| p);
        assert_eq!(
            fill_n(&FillOptions::from_sides(hex[..2].to_vec()))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fill_n(&FillOptions::from_sides(ring(&regular(9, 1.0), 0.0, |p| p)))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fill_n(&FillOptions {
                boundaries: hex.iter().cloned().map(|b| vec![b]).collect(),
                continuity: Some(Continuity::G3),
                tolerance: None,
            })
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );

        // Open loop: lift one side by 1 mm.
        let mut broken = hex;
        if let FillBoundary::Surface { surface, .. } = &mut broken[3] {
            for p in &mut surface.points {
                p[2] += 1e-3;
            }
        }
        let err = fill_n(&FillOptions::from_sides(broken)).unwrap_err();
        assert_eq!(err.code, "model-precondition");
    }

    #[test]
    fn fills_g2_curved_hexagon_and_reversed_loop_keeps_consistent_orientation() {
        let hex = ring(&regular(6, 1.0), 0.2, |p| p);
        let g2 = fill_n(&FillOptions {
            boundaries: hex.iter().cloned().map(|b| vec![b]).collect(),
            continuity: Some(Continuity::G2),
            tolerance: None,
        })
        .unwrap();
        assert_eq!(g2.patches.len(), 6);
        assert!(worst_angle(&g2.residual, FillEdgeKind::Side) <= 0.1);
        assert!(worst_angle(&g2.residual, FillEdgeKind::Spoke) <= 0.1);
        let worst_curv_ratio = g2
            .residual
            .iter()
            .filter(|r| r.edge == FillEdgeKind::Side)
            .map(|r| r.curvature_ratio)
            .fold(0.0_f64, f64::max);
        assert!(worst_curv_ratio < 0.05, "G2 curvature ratio: {worst_curv_ratio}");

        // Reversed loop order yields same center normal orientation.
        let forward = fill_n(&FillOptions::from_sides(hex.clone())).unwrap();
        let reversed_sides: Vec<FillBoundary> = hex.into_iter().rev().collect();
        let backward = fill_n(&FillOptions::from_sides(reversed_sides)).unwrap();
        let n_at = |q: &NurbsSurface| {
            let d = surface_derivatives(q, 0.0, 0.0, 1);
            unit3(cross3(d[1][0], d[0][1]))
        };
        assert!(angle_deg(n_at(&forward.patches[0]), n_at(&backward.patches[0])) < 0.05);
    }
}
