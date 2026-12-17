//! Adaptive predictor-corrector SSI curve marcher and joint cubic B-spline curve/pcurve fitter,
//! matching `src/brep/ssi/march.ts` and `src/brep/ssi/fit.ts`.

use std::collections::BTreeSet;

use crate::brep::ssi::linalg::solve_band;
use crate::brep::ssi::types::{Constraint, Local, Problem, SsiEnd};
use crate::brep::vec::{cross3, dist3, dot3, len3, madd3, sub3, P2, P3, PI};
use crate::dmath::atan2;
use crate::nurbs::basis::{basis_functions, find_span};
use crate::nurbs::eval::curve_point;
use crate::nurbs::types::NurbsCurve;

// ---- Marching (march.ts) -------------------------------------------------------------------

const BISECT: usize = 48;
const GROW: f64 = 1.5;

/// Step-size policy of one march, in model units.
#[derive(Debug, Clone)]
pub struct MarchControl {
    pub h_max: f64,
    pub h_min: f64,
    /// Largest chord sag between consecutive points.
    pub sag: f64,
    pub min_angle: f64,
    /// Shared step budget; decremented by every accepted step.
    pub budget_left: usize,
}

/// Raw traced state sequence from marching both directions from a seed.
#[derive(Debug, Clone)]
pub struct Traced {
    pub xs: Vec<Vec<f64>>,
    pub points: Vec<P3>,
    pub closed: bool,
    /// Indices of points that lie exactly on a crease (C0 knot line) of a face.
    pub kinks: Vec<usize>,
    pub ends: [SsiEnd; 2],
    /// Where each open end stopped for a reason other than a boundary.
    pub stops: Vec<P3>,
}

struct Run {
    xs: Vec<Vec<f64>>,
    points: Vec<P3>,
    kinks: Vec<usize>,
    end: SsiEnd,
    closed: bool,
}

fn nudged<P: Problem>(problem: &P, x: &[f64], from: Option<&[f64]>) -> Vec<f64> {
    let Some(from) = from else {
        return x.to_vec();
    };
    for k in problem.kinks() {
        let scale = 1.0_f64.max(k.value.abs());
        if (x[k.index] - k.value).abs() <= 1e-12 * scale {
            let diff = x[k.index] - from[k.index];
            // Matches JS `Math.sign(diff) || 1` for all finite/zero/NaN values.
            let dir = if diff < 0.0 { -1.0 } else { 1.0 };
            let mut y = x.to_vec();
            y[k.index] = k.value + dir * 1e-9 * scale;
            return y;
        }
    }
    x.to_vec()
}

/// Local frame at `x`, evaluated on the side of any crease that `prev` did not come from.
fn local_at<P: Problem>(problem: &P, x: &[f64], prev: Option<&[f64]>) -> Option<Local> {
    let query = nudged(problem, x, prev);
    let mut l = problem.local(&query)?;
    l.p = problem.point(x);
    Some(l)
}

#[inline]
fn turn(a: P3, b: P3) -> f64 {
    atan2(len3(cross3(a, b)), dot3(a, b))
}

struct CreaseHit {
    index: usize,
    value: f64,
    f: f64,
}

/// Crease crossed between `x` and `y`: the first by fraction along the segment.
fn crease_between<P: Problem>(problem: &P, x: &[f64], y: &[f64]) -> Option<CreaseHit> {
    let mut best: Option<CreaseHit> = None;
    for k in problem.kinks() {
        let a = x[k.index] - k.value;
        let b = y[k.index] - k.value;
        let scale = 1e-12 * 1.0_f64.max(k.value.abs());
        if (a > scale && b < -scale) || (a < -scale && b > scale) {
            let f = a / (a - b);
            if best.as_ref().is_none_or(|cur| f < cur.f) {
                best = Some(CreaseHit {
                    index: k.index,
                    value: k.value,
                    f,
                });
            }
        }
    }
    best
}

/// Start point inside the chord `p -> q`: a closed loop came back to its seed.
fn closes(start: P3, p: P3, q: P3, tol: f64) -> bool {
    let d = sub3(q, p);
    let l2 = dot3(d, d);
    if !(l2 > 0.0) {
        return false;
    }
    let s = dot3(sub3(start, p), d) / l2;
    if !(0.0..=1.0).contains(&s) {
        return dist3(start, q) <= tol;
    }
    dist3(start, madd3(p, d, s)) <= tol
}

fn march_step<P: Problem>(
    problem: &P,
    x: &[f64],
    l: &Local,
    sign: f64,
    h: f64,
) -> Option<(Vec<f64>, P3)> {
    let t: P3 = if sign > 0.0 {
        l.t
    } else {
        [-l.t[0], -l.t[1], -l.t[2]]
    };
    let guess: Vec<f64> = x
        .iter()
        .enumerate()
        .map(|(i, &xi)| xi + sign * h * l.dxds[i])
        .collect();
    let y = problem.correct(
        &guess,
        Constraint::Plane {
            anchor: madd3(l.p, t, h),
            t,
        },
    )?;
    let p = problem.point(&y);
    Some((y, p))
}

/// Last inside point toward an exit between step lengths 0 (inside) and `h` (outside).
fn exit_point<P: Problem>(
    problem: &P,
    x: &[f64],
    l: &Local,
    sign: f64,
    h: f64,
) -> Option<(Vec<f64>, P3)> {
    let mut lo = 0.0;
    let mut hi = h;
    let mut best: Option<(Vec<f64>, P3)> = None;
    let mut outside: Option<Vec<f64>> = None;
    for _ in 0..BISECT {
        if !(hi - lo > 1e-3 * problem.pt_tol()) {
            break;
        }
        let mid = 0.5 * (lo + hi);
        match march_step(problem, x, l, sign, mid) {
            Some(s) if problem.inside(&s.0) => {
                lo = mid;
                best = Some(s);
            }
            Some(s) => {
                hi = mid;
                outside = Some(s.0);
            }
            None => {
                hi = mid;
            }
        }
    }
    let pin = outside.as_deref().and_then(|o| problem.exit_pin(o));
    if let Some(pin) = pin {
        let from: &[f64] = best.as_ref().map_or(x, |b| b.0.as_slice());
        let mut guess = from.to_vec();
        guess[pin.index] = pin.value;
        if let Some(y) = problem.correct(
            &guess,
            Constraint::Param {
                index: pin.index,
                value: pin.value,
            },
        ) {
            let py = problem.point(&y);
            let ref_p = best.as_ref().map_or(l.p, |b| b.1);
            if problem.inside(&y)
                && dist3(py, ref_p) <= 2.0 * (hi - lo) + 10.0 * problem.pt_tol() + 1e-3 * h
            {
                return Some((y, py));
            }
        }
    }
    best
}

fn run<P: Problem>(
    problem: &P,
    x0: &[f64],
    sign: f64,
    c: &mut MarchControl,
    start: P3,
) -> Run {
    let mut out = Run {
        xs: Vec::new(),
        points: Vec::new(),
        kinks: Vec::new(),
        end: SsiEnd::Boundary,
        closed: false,
    };
    let mut x = x0.to_vec();
    let mut prev: Option<Vec<f64>> = None;
    let mut p = problem.point(&x);
    let mut h = c.h_max / 8.0;
    let mut travelled = 0.0;
    let close_tol = 4.0 * c.sag + 10.0 * problem.pt_tol();

    loop {
        if c.budget_left == 0 {
            out.end = SsiEnd::StepLimit;
            return out;
        }
        let Some(l) = local_at(problem, &x, prev.as_deref()) else {
            out.end = SsiEnd::Singular;
            return out;
        };
        if l.sin < c.min_angle {
            out.end = SsiEnd::NearTangent;
            return out;
        }
        let t: P3 = if sign > 0.0 {
            l.t
        } else {
            [-l.t[0], -l.t[1], -l.t[2]]
        };
        let mut accepted: Option<(Vec<f64>, P3, bool)> = None;
        while accepted.is_none() {
            let Some(s) = march_step(problem, &x, &l, sign, h) else {
                if h <= c.h_min {
                    break;
                }
                h = c.h_min.max(0.5 * h);
                continue;
            };
            if !problem.inside(&s.0) {
                if let Some((ex, ep)) = exit_point(problem, &x, &l, sign, h) {
                    if dist3(ep, p) > problem.pt_tol() {
                        out.xs.push(ex);
                        out.points.push(ep);
                    }
                }
                out.end = SsiEnd::Boundary;
                return out;
            }
            let chord = dist3(s.1, p);
            if let Some(crease) = crease_between(problem, &x, &s.0) {
                let guess: Vec<f64> = x
                    .iter()
                    .enumerate()
                    .map(|(i, &xi)| xi + crease.f * (s.0[i] - xi))
                    .collect();
                if let Some(y) = problem.correct(
                    &guess,
                    Constraint::Param {
                        index: crease.index,
                        value: crease.value,
                    },
                ) {
                    let py = problem.point(&y);
                    if dist3(py, p) <= chord + c.sag {
                        accepted = Some((y, py, true));
                        break;
                    }
                }
            }
            let l2 = local_at(problem, &s.0, Some(&x));
            let theta = match l2 {
                None => PI,
                Some(l2) => {
                    let t2: P3 = if sign > 0.0 {
                        l2.t
                    } else {
                        [-l2.t[0], -l2.t[1], -l2.t[2]]
                    };
                    turn(t, t2)
                }
            };
            let jump = chord > 1.5 * h || chord < 0.5 * h;
            let sag = (h * theta) / 8.0;
            if (jump || sag > c.sag || theta > 0.5) && h > c.h_min {
                h = c.h_min.max(0.5 * h);
                continue;
            }
            accepted = Some((s.0, s.1, false));
            if sag < 0.25 * c.sag && !jump {
                h = c.h_max.min(GROW * h);
            }
        }
        let Some((acc_x, acc_p, acc_kink)) = accepted else {
            out.end = SsiEnd::Singular;
            return out;
        };
        c.budget_left -= 1;
        if travelled > 2.0 * c.h_min + 3.0 * problem.pt_tol()
            && out.points.len() > 2
            && closes(start, p, acc_p, close_tol)
        {
            out.closed = true;
            out.end = SsiEnd::Closed;
            while out.points.len() > 2 && dist3(*out.points.last().unwrap(), start) < 0.25 * h {
                out.points.pop();
                out.xs.pop();
                if out.kinks.last().copied() == Some(out.points.len()) {
                    out.kinks.pop();
                }
            }
            return out;
        }
        travelled += dist3(acc_p, p);
        prev = Some(x);
        x = acc_x;
        p = acc_p;
        if acc_kink {
            out.kinks.push(out.points.len());
        }
        out.xs.push(x.clone());
        out.points.push(p);
    }
}

/// March both ways from a corrected seed; a loop that returns to its seed is closed.
pub fn march<P: Problem>(problem: &P, seed: &[f64], c: &mut MarchControl) -> Traced {
    let start = problem.point(seed);
    let fwd = run(problem, seed, 1.0, c, start);
    if fwd.closed {
        let mut xs = Vec::with_capacity(1 + fwd.xs.len());
        xs.push(seed.to_vec());
        xs.extend(fwd.xs);
        let mut points = Vec::with_capacity(1 + fwd.points.len());
        points.push(start);
        points.extend(fwd.points);
        let kinks = fwd.kinks.into_iter().map(|i| i + 1).collect();
        return Traced {
            xs,
            points,
            closed: true,
            kinks,
            ends: [SsiEnd::Closed, SsiEnd::Closed],
            stops: Vec::new(),
        };
    }
    let back = run(problem, seed, -1.0, c, start);
    let nb = back.points.len();
    let mut stops = Vec::new();
    if back.end != SsiEnd::Boundary {
        stops.push(back.points.last().copied().unwrap_or(start));
    }
    if fwd.end != SsiEnd::Boundary {
        stops.push(fwd.points.last().copied().unwrap_or(start));
    }
    let mut xs = Vec::with_capacity(nb + 1 + fwd.xs.len());
    xs.extend(back.xs.into_iter().rev());
    xs.push(seed.to_vec());
    xs.extend(fwd.xs);

    let mut points = Vec::with_capacity(nb + 1 + fwd.points.len());
    points.extend(back.points.into_iter().rev());
    points.push(start);
    points.extend(fwd.points);

    let mut kinks = Vec::with_capacity(back.kinks.len() + fwd.kinks.len());
    for &i in back.kinks.iter().rev() {
        kinks.push(nb - 1 - i);
    }
    for &i in &fwd.kinks {
        kinks.push(nb + 1 + i);
    }
    Traced {
        xs,
        points,
        closed: false,
        kinks,
        ends: [back.end, fwd.end],
        stops,
    }
}

// ---- Joint cubic B-spline fitting (fit.ts) -------------------------------------------------

const DEGREE: usize = 3;

/// Receipt widening for sampling between checked parameters (matches the analytic route).
pub const SSI_BOUND_SAFETY: f64 = 1.25;

const ROUNDS: usize = 6;

/// One marched branch with both pcurves sampled at the same points.
#[derive(Debug, Clone)]
pub struct Samples {
    pub xs: Vec<Vec<f64>>,
    pub points: Vec<P3>,
    pub uv_a: Vec<P2>,
    pub uv_b: Vec<P2>,
    pub closed: bool,
    pub kinks: Vec<usize>,
}

/// Fitted 3D intersection curve, both 2D `(u, v)` pcurves, and measured error receipt.
#[derive(Debug, Clone)]
pub struct Fitted {
    pub curve: NurbsCurve,
    pub on_a: NurbsCurve,
    pub on_b: NurbsCurve,
    pub bound: f64,
}

/// Outcome of [`fit_branch`]: the best fit found and whether `fit.bound <= tol`.
#[derive(Debug, Clone)]
pub struct FitOutcome {
    pub fit: Fitted,
    pub ok: bool,
}

/// ECMAScript `Math.round` (ties toward +infinity) for exact parity with TS period unwrapping.
#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Normalized chord-length parameters; a closed branch gets its closing chord.
fn chord_params(points: &[P3]) -> Vec<f64> {
    let mut t = Vec::with_capacity(points.len());
    t.push(0.0);
    for i in 1..points.len() {
        let prev = t[i - 1];
        t.push(prev + dist3(points[i], points[i - 1]));
    }
    let total = *t.last().unwrap_or(&0.0);
    t.into_iter().map(|x| x / total).collect()
}

/// Clamped cubic knots: triple knots at crease rows, and in each smooth run about one interior knot
/// per `stride` data points (every span keeps at least two data points).
fn knots_for(params: &[f64], kinks: &[usize], stride: usize) -> Vec<f64> {
    let last_idx = params.len() - 1;
    let mut breaks = Vec::with_capacity(kinks.len() + 2);
    breaks.push(0usize);
    for &k in kinks {
        if k > 0 && k < last_idx && *breaks.last().unwrap() < k {
            breaks.push(k);
        }
    }
    breaks.push(last_idx);

    let mut knots = vec![0.0; DEGREE + 1];
    for s in 0..(breaks.len() - 1) {
        let i0 = breaks[s];
        let i1 = breaks[s + 1];
        let span = i1 - i0;
        let inner_half = (span / 2).saturating_sub(1);
        let inner_stride = (js_round((span as f64) / (stride as f64)) as isize - 1).max(0) as usize;
        let inner = inner_half.min(inner_stride);
        for j in 1..=inner {
            let f = (i0 as f64) + ((j * span) as f64) / ((inner + 1) as f64);
            let i = f.floor() as usize;
            let a = f - (i as f64);
            knots.push((1.0 - a) * params[i] + a * params[(i + 1).min(i1)]);
        }
        if s + 2 < breaks.len() {
            for _ in 0..DEGREE {
                knots.push(params[i1]);
            }
        }
    }
    for _ in 0..=DEGREE {
        knots.push(1.0);
    }
    knots
}

/// Least-squares fit of 9-column rows on `knots`, end rows interpolated; banded normal equations.
fn fit_rows(rows: &[[f64; 9]], params: &[f64], knots: &[f64]) -> Option<Vec<[f64; 9]>> {
    if knots.len() <= DEGREE + 1 {
        return None;
    }
    let count = knots.len() - DEGREE - 1;
    if count < 2 {
        return None;
    }
    let n = count - 1;
    let m = rows.len() - 1;
    let first = rows[0];
    let last = rows[m];
    if n == 1 {
        return Some(vec![first, last]);
    }
    let inner = n - 1;
    let mut band = vec![vec![0.0; DEGREE + 1]; inner];
    let mut rhs = vec![vec![0.0; 9]; inner];

    for k in 1..m {
        let t = params[k];
        let span = find_span(count, DEGREE, t, knots);
        let nb = basis_functions(span, t, DEGREE, knots);
        let base = span - DEGREE;
        let mut r = rows[k];
        for j in 0..=DEGREE {
            let idx = base + j;
            let nj = nb[j];
            if idx == 0 {
                for c in 0..9 {
                    r[c] -= nj * first[c];
                }
            }
            if idx == n {
                for c in 0..9 {
                    r[c] -= nj * last[c];
                }
            }
        }
        for j in 0..=DEGREE {
            let i = base + j;
            if i < 1 || i > inner {
                continue;
            }
            let ni = nb[j];
            let row = &mut rhs[i - 1];
            for c in 0..9 {
                row[c] += ni * r[c];
            }
            let b = &mut band[i - 1];
            for l in 0..=j {
                let q = base + l;
                if q < 1 {
                    continue;
                }
                b[i - q] += ni * nb[l];
            }
        }
    }

    let x = solve_band(&band, &rhs, DEGREE)?;
    let mut out = Vec::with_capacity(count);
    out.push(first);
    for row in x {
        out.push([
            row[0], row[1], row[2], row[3], row[4], row[5], row[6], row[7], row[8],
        ]);
    }
    out.push(last);
    Some(out)
}

fn curve_of(ctrl: &[[f64; 9]], offset: usize, knots: &[f64]) -> NurbsCurve {
    NurbsCurve {
        degree: DEGREE,
        points: ctrl
            .iter()
            .map(|r| [r[offset], r[offset + 1], r[offset + 2]])
            .collect(),
        weights: None,
        knots: knots.to_vec(),
    }
}

/// The first `(u, v)` of a closed branch continued past its last point (shifted by whole periods).
fn close_uv(uv: &[P2], period: [f64; 2]) -> P2 {
    let a = uv[0];
    let z = uv[uv.len() - 1];
    let shift = |x: f64, r: f64, p: f64| {
        if p > 0.0 {
            x + p * js_round((r - x) / p)
        } else {
            x
        }
    };
    [shift(a[0], z[0], period[0]), shift(a[1], z[1], period[1])]
}

/// Rows `[x, y, z, uA, vA, 0, uB, vB, 0]` of a branch; a closed branch repeats its first row.
fn rows_of<P: Problem>(s: &Samples, problem: &P) -> Vec<[f64; 9]> {
    let mut rows = Vec::with_capacity(s.points.len() + usize::from(s.closed));
    for i in 0..s.points.len() {
        let p = s.points[i];
        let a = s.uv_a[i];
        let b = s.uv_b[i];
        rows.push([p[0], p[1], p[2], a[0], a[1], 0.0, b[0], b[1], 0.0]);
    }
    if s.closed {
        let p = s.points[0];
        let uv_period = problem.uv_period();
        let ua = close_uv(&s.uv_a, uv_period[0]);
        let ub = close_uv(&s.uv_b, uv_period[1]);
        rows.push([p[0], p[1], p[2], ua[0], ua[1], 0.0, ub[0], ub[1], 0.0]);
    }
    rows
}

/// Geometric distance of `q` from the intersection curve: correct a state near `guess` onto the curve
/// in the plane through `q` normal to the local tangent.
fn off_curve<P: Problem>(problem: &P, q: P3, guess: &[f64]) -> f64 {
    let Some(l) = problem.local(guess) else {
        return f64::INFINITY;
    };
    match problem.correct(guess, Constraint::Plane { anchor: q, t: l.t }) {
        Some(x) => dist3(problem.point(&x), q),
        None => f64::INFINITY,
    }
}

/// `x` shifted by whole periods of the state to lie next to `ref_x`.
fn toward<P: Problem>(problem: &P, x: &[f64], ref_x: &[f64]) -> Vec<f64> {
    let periods = problem.period();
    x.iter()
        .enumerate()
        .map(|(k, &v)| {
            let p = periods[k];
            if p > 0.0 {
                v - p * js_round((v - ref_x[k]) / p)
            } else {
                v
            }
        })
        .collect()
}

/// Largest geometric deviation of the fitted curve and both pcurve images from the intersection,
/// checked at the data parameters and their midpoints.
fn measure<P: Problem>(
    problem: &P,
    s: &Samples,
    params: &[f64],
    curve: &NurbsCurve,
    on_a: &NurbsCurve,
    on_b: &NurbsCurve,
) -> f64 {
    let mut worst = 0.0_f64;
    let closing_x = if s.closed {
        Some(toward(problem, &s.xs[0], s.xs.last().unwrap()))
    } else {
        None
    };
    let get_x = |idx: usize| -> &[f64] {
        if idx < s.xs.len() {
            &s.xs[idx]
        } else {
            closing_x.as_deref().unwrap()
        }
    };
    let check = |t: f64, guess: &[f64]| -> f64 {
        let c = curve_point(curve, t);
        let a = curve_point(on_a, t);
        let b = curve_point(on_b, t);
        let d0 = off_curve(problem, c, guess);
        let d1 = off_curve(problem, problem.image_a([a[0], a[1]]), guess);
        let d2 = off_curve(problem, problem.image_b([b[0], b[1]]), guess);
        d0.max(d1).max(d2)
    };
    let mut mid_buf = vec![0.0; problem.dim()];
    for i in 0..params.len() {
        if worst == f64::INFINITY {
            break;
        }
        let x0 = get_x(i);
        worst = worst.max(check(params[i], x0));
        if i + 1 < params.len() {
            let x1 = get_x(i + 1);
            for k in 0..mid_buf.len() {
                mid_buf[k] = 0.5 * (x0[k] + x1[k]);
            }
            worst = worst.max(check(0.5 * (params[i] + params[i + 1]), &mid_buf));
        }
    }
    worst
}

/// Insert a corrected point between every pair of consecutive samples.
fn densify<P: Problem>(problem: &P, s: &Samples) -> Option<Samples> {
    let n = s.points.len();
    let mut xs: Vec<Vec<f64>> = Vec::with_capacity(n * 2);
    let mut kinks: Vec<usize> = Vec::with_capacity(s.kinks.len());
    let kink_set: BTreeSet<usize> = s.kinks.iter().copied().collect();
    let segs = if s.closed { n } else { n - 1 };
    for i in 0..n {
        if kink_set.contains(&i) {
            kinks.push(xs.len());
        }
        let x0 = &s.xs[i];
        xs.push(x0.clone());
        if i >= segs {
            continue;
        }
        let next_idx = (i + 1) % n;
        let unwrapped = toward(problem, &s.xs[next_idx], x0);
        let mid: Vec<f64> = x0
            .iter()
            .enumerate()
            .map(|(k, &v)| 0.5 * (v + unwrapped[k]))
            .collect();
        let l = problem.local(&mid);
        let p0 = s.points[i];
        let p1 = s.points[next_idx];
        let anchor: P3 = [
            0.5 * (p0[0] + p1[0]),
            0.5 * (p0[1] + p1[1]),
            0.5 * (p0[2] + p1[2]),
        ];
        let chord = sub3(p1, p0);
        let q = l.and_then(|_| {
            problem.correct(
                &mid,
                Constraint::Plane {
                    anchor,
                    t: chord,
                },
            )
        })?;
        xs.push(q);
    }
    Some(with_samples(problem, xs, s.closed, kinks))
}

/// Samples of a state sequence: points and both `(u, v)` unwrapped along the branch.
pub fn with_samples<P: Problem>(
    problem: &P,
    xs: Vec<Vec<f64>>,
    closed: bool,
    kinks: Vec<usize>,
) -> Samples {
    let mut uv_a: Vec<P2> = Vec::with_capacity(xs.len());
    let mut uv_b: Vec<P2> = Vec::with_capacity(xs.len());
    let uv_period = problem.uv_period();
    let unwrap = |prev: Option<P2>, uv: P2, period: [f64; 2]| -> P2 {
        let Some(prev) = prev else {
            return uv;
        };
        let shift = |x: f64, r: f64, p: f64| {
            if p > 0.0 {
                x + p * js_round((r - x) / p)
            } else {
                x
            }
        };
        [
            shift(uv[0], prev[0], period[0]),
            shift(uv[1], prev[1], period[1]),
        ]
    };
    let mut points = Vec::with_capacity(xs.len());
    for x in &xs {
        let (a, b) = problem.uv(x);
        uv_a.push(unwrap(uv_a.last().copied(), a, uv_period[0]));
        uv_b.push(unwrap(uv_b.last().copied(), b, uv_period[1]));
        points.push(problem.point(x));
    }
    Samples {
        xs,
        points,
        uv_a,
        uv_b,
        closed,
        kinks,
    }
}

/// Cubic fit of a branch and its two pcurves on one parameter and knot vector, refined (more
/// control points, then denser samples) until the measured deviation is within `tol`.
pub fn fit_branch<P: Problem>(problem: &P, samples: &Samples, tol: f64) -> Option<FitOutcome> {
    let mut owned_s: Option<Samples> = None;
    let mut best: Option<Fitted> = None;
    for _round in 0..ROUNDS {
        let s = owned_s.as_ref().unwrap_or(samples);
        let rows = rows_of(s, problem);
        let pts: Vec<P3> = rows.iter().map(|r| [r[0], r[1], r[2]]).collect();
        let params = chord_params(&pts);
        if !params.iter().all(|v| v.is_finite()) {
            return None;
        }
        for stride in [8usize, 4, 2] {
            let knots = knots_for(&params, &s.kinks, stride);
            let Some(ctrl) = fit_rows(&rows, &params, &knots) else {
                continue;
            };
            let curve = curve_of(&ctrl, 0, &knots);
            let on_a = curve_of(&ctrl, 3, &knots);
            let on_b = curve_of(&ctrl, 6, &knots);
            let bound = (measure(problem, s, &params, &curve, &on_a, &on_b) * SSI_BOUND_SAFETY)
                .max(1e-15);
            let fitted = Fitted {
                curve,
                on_a,
                on_b,
                bound,
            };
            if bound <= tol {
                return Some(FitOutcome {
                    fit: fitted,
                    ok: true,
                });
            }
            if best.as_ref().is_none_or(|b| bound < b.bound) {
                best = Some(fitted);
            }
        }
        let Some(denser) = densify(problem, s) else {
            break;
        };
        owned_s = Some(denser);
    }
    best.map(|fit| FitOutcome { fit, ok: false })
}
