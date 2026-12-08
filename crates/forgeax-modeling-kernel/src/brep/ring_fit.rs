//! Rational quadratic circle reparameterization and Chebyshev-Lobatto spline trim fitting
//! (`fit_ring_u_curve`, `measure_ring_fit`, `ring_trim_curve`), matching
//! `@forgeax/engine-modeling`'s `src/brep/ring-fit.ts` verbatim.

use std::collections::BTreeMap;
use std::f64::consts::{FRAC_1_SQRT_2, FRAC_PI_2, FRAC_PI_4, PI, SQRT_2};
use std::sync::{Mutex, OnceLock};

use crate::brep::types::{brep_fail, BrepDetailCode};
use crate::brep::vec::P3;
use crate::dmath::{cos, hypot2, sin};
use crate::nurbs::basis::{basis_functions, find_span};
use crate::nurbs::construct::solve_multi;
use crate::nurbs::eval::curve_point;
use crate::nurbs::types::NurbsCurve;
use crate::ops::bevel_full::BevelError;

const TWO_PI: f64 = 2.0 * PI;
const QUARTER: f64 = FRAC_PI_2;
const TAN_PI_8: f64 = SQRT_2 - 1.0;

/// Rational quadratic circle weights: `1` at the nine-point corners-and-midpoints, `sqrt(2)/2` between.
pub const RING_CIRCLE_WEIGHTS: [f64; 9] = [
    1.0,
    FRAC_1_SQRT_2,
    1.0,
    FRAC_1_SQRT_2,
    1.0,
    FRAC_1_SQRT_2,
    1.0,
    FRAC_1_SQRT_2,
    1.0,
];

/// Control points of the nine-point rational quadratic unit circle over `u` in `[0, 1]`.
pub const RING_CIRCLE_POINTS: [P3; 9] = [
    [1.0, 0.0, 0.0],
    [1.0, 1.0, 0.0],
    [0.0, 1.0, 0.0],
    [-1.0, 1.0, 0.0],
    [-1.0, 0.0, 0.0],
    [-1.0, -1.0, 0.0],
    [0.0, -1.0, 0.0],
    [1.0, -1.0, 0.0],
    [1.0, 0.0, 0.0],
];

/// Clamped knot vector of the nine-point rational quadratic unit circle over `u` in `[0, 1]`.
pub const RING_CIRCLE_KNOTS: [f64; 12] = [
    0.0, 0.0, 0.0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1.0, 1.0, 1.0,
];

/// Degree of the `theta -> u` fit. Raising it converges too slowly; sub-intervals are refined instead.
pub const RING_FIT_DEGREE: usize = 7;

/// Sub-intervals per quarter tried in order; the first rung meeting the 3D margin is used.
pub const RING_FIT_SUBDIVISIONS: [usize; 4] = [1, 2, 4, 8];

/// Accepted 3D fit error as a fraction of the kernel tolerance.
///
/// The validator checks `dist3(surface(pcurve(t)), curve(t)) <= tol`, so a quarter leaves room
/// for its sampling and rounding.
pub const RING_FIT_SAFETY: f64 = 0.25;

/// Measured parameter and unit-circle chord errors for one subdivision rung.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RingFitError {
    pub u_error: f64,
    pub chord_error: f64,
}

/// The nine-point rational quadratic circle over `u` in `[0, 1]`: exact unit circle, quarter `q`
/// at `[q/4, (q+1)/4]`.
pub fn ring_circle() -> &'static NurbsCurve {
    static CIRCLE: OnceLock<NurbsCurve> = OnceLock::new();
    CIRCLE.get_or_init(|| NurbsCurve {
        degree: 2,
        points: RING_CIRCLE_POINTS.to_vec(),
        weights: Some(RING_CIRCLE_WEIGHTS.to_vec()),
        knots: RING_CIRCLE_KNOTS.to_vec(),
    })
}

/// Closed-form inverse of the rational circle: the parameter `u` with `circle(u)` at angle `theta`.
///
/// Within quarter `q`, `s = (1 + tan(psi/2) / tan(pi/8)) / 2` with `psi` the offset from the
/// quarter bisector, and `u = (q + s) / 4`. Exact up to rounding; no iteration.
pub fn ring_circle_param(theta: f64) -> f64 {
    let wrapped = theta - (theta / TWO_PI).floor() * TWO_PI;
    let q = (wrapped / QUARTER).floor().min(3.0);
    let psi = wrapped - q * QUARTER - FRAC_PI_4;
    let t = sin(psi / 2.0) / cos(psi / 2.0);
    let s = (1.0 + t / TAN_PI_8) / 2.0;
    (q + s) / 4.0
}

/// Target `u` at edge angle `theta` in `[0, 2*pi]`; the end angle `2*pi` maps to `u = 1`, not the
/// wrap to `0`.
pub fn unwrapped_circle_param(theta: f64) -> f64 {
    if theta >= TWO_PI - 1e-12 {
        return 1.0;
    }
    ring_circle_param(theta)
}

#[inline]
const fn node_count(subdivisions: usize) -> usize {
    4 * subdivisions * RING_FIT_DEGREE + 1
}

/// Clamped degree-`RING_FIT_DEGREE` knot vector on `[0, 2*pi]` with interior multiplicity `p` at
/// every sub-interval break.
pub fn ring_fit_knots(subdivisions: usize) -> Vec<f64> {
    let p = RING_FIT_DEGREE;
    let mut knots = vec![0.0; p + 1];
    for i in 1..(4 * subdivisions) {
        let t = ((i as f64) / (subdivisions as f64)) * QUARTER;
        for _ in 0..p {
            knots.push(t);
        }
    }
    for _ in 0..=p {
        knots.push(TWO_PI);
    }
    knots
}

#[inline]
fn span_start(subdivisions: usize, s: usize) -> f64 {
    ((s as f64) / (subdivisions as f64)) * QUARTER
}

fn fit_cache() -> &'static Mutex<BTreeMap<usize, Option<NurbsCurve>>> {
    static CACHE: OnceLock<Mutex<BTreeMap<usize, Option<NurbsCurve>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn measure_cache() -> &'static Mutex<BTreeMap<usize, RingFitError>> {
    static CACHE: OnceLock<Mutex<BTreeMap<usize, RingFitError>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// Collocation fit of `theta -> u` as one clamped spline over `[0, 2*pi]`: each sub-interval is a
/// degree-`RING_FIT_DEGREE` piece interpolated at its own Chebyshev-Lobatto nodes, end nodes
/// shared (`C0` joins). The square system `N P = U` is solved directly.
pub fn fit_ring_u_curve(subdivisions: usize) -> Option<NurbsCurve> {
    if subdivisions == 0 {
        return None;
    }
    if let Ok(guard) = fit_cache().lock() {
        if let Some(cached) = guard.get(&subdivisions) {
            return cached.clone();
        }
    }

    let p = RING_FIT_DEGREE;
    let knots = ring_fit_knots(subdivisions);
    let count = knots.len() - p - 1;
    let mut params: Vec<f64> = Vec::with_capacity(count);
    for s in 0..(4 * subdivisions) {
        let a = span_start(subdivisions, s);
        let b = span_start(subdivisions, s + 1);
        let j_start = if s == 0 { 0 } else { 1 };
        for j in j_start..=p {
            if j == 0 {
                params.push(a);
            } else if j == p {
                params.push(b);
            } else {
                params.push(a + ((b - a) * (1.0 - cos((PI * (j as f64)) / (p as f64)))) / 2.0);
            }
        }
    }
    if params.len() != count || count != node_count(subdivisions) {
        if let Ok(mut guard) = fit_cache().lock() {
            guard.insert(subdivisions, None);
        }
        return None;
    }

    let mut a_mat = vec![0.0; count * count];
    let mut b_vec = vec![0.0; count];
    for r in 0..count {
        let t = params[r];
        let span = find_span(count, p, t, &knots);
        let n_vals = basis_functions(span, t, p, &knots);
        for j in 0..=p {
            a_mat[r * count + span - p + j] = n_vals[j];
        }
        b_vec[r] = unwrapped_circle_param(t);
    }

    let fit = match solve_multi(&a_mat, &b_vec, count, 1) {
        Ok(x) => Some(NurbsCurve {
            degree: p,
            points: x.into_iter().map(|v| [v, 0.0, 0.0]).collect(),
            weights: None,
            knots,
        }),
        Err(_) => None,
    };
    if let Ok(mut guard) = fit_cache().lock() {
        guard.insert(subdivisions, fit.clone());
    }
    fit
}

fn ring_fit_samples() -> &'static [f64] {
    static SAMPLES: OnceLock<Vec<f64>> = OnceLock::new();
    SAMPLES.get_or_init(|| {
        let finest = RING_FIT_SUBDIVISIONS[RING_FIT_SUBDIVISIONS.len() - 1];
        let sample_grid = 4 * node_count(finest);
        let mut samples = Vec::with_capacity(sample_grid + 1 + 4 * finest);
        for j in 0..=sample_grid {
            samples.push((TWO_PI * (j as f64)) / (sample_grid as f64));
        }
        for s in 0..(4 * finest) {
            samples.push((span_start(finest, s) + span_start(finest, s + 1)) / 2.0);
        }
        samples
    })
}

#[inline]
fn clamp_unit(u: f64) -> f64 {
    u.clamp(0.0, 1.0)
}

fn measure_ring_fit_uncached(subdivisions: usize) -> RingFitError {
    let Some(fit) = fit_ring_u_curve(subdivisions) else {
        return RingFitError {
            u_error: f64::INFINITY,
            chord_error: f64::INFINITY,
        };
    };
    let circle = ring_circle();
    let mut u_error = 0.0_f64;
    let mut chord_error = 0.0_f64;
    for &theta in ring_fit_samples() {
        let u = curve_point(&fit, theta)[0];
        let target = unwrapped_circle_param(theta);
        u_error = u_error.max((u - target).abs());
        let p = curve_point(circle, clamp_unit(u));
        let q = curve_point(circle, clamp_unit(target));
        chord_error = chord_error.max(hypot2(p[0] - q[0], p[1] - q[1]));
    }
    RingFitError {
        u_error,
        chord_error,
    }
}

/// Largest parameter error and largest unit-circle chord error of one rung, over the sample set.
pub fn measure_ring_fit(subdivisions: usize) -> RingFitError {
    if let Ok(guard) = measure_cache().lock() {
        if let Some(&cached) = guard.get(&subdivisions) {
            return cached;
        }
    }
    let result = measure_ring_fit_uncached(subdivisions);
    if let Ok(mut guard) = measure_cache().lock() {
        guard.insert(subdivisions, result);
    }
    result
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

/// Ring trim at profile radius `radius` and profile parameter `v`: the degree-`RING_FIT_DEGREE`
/// fit of `u` with control points `[u, v, 0]` over the edge domain `[0, 2*pi]`.
///
/// The first rung whose 3D error `radius * chord_error` is within `tol * RING_FIT_SAFETY` is
/// taken; otherwise the closed `brep-tol-exceeded` error carries the measured error.
pub fn ring_trim_curve(radius: f64, tol: f64, v: f64) -> Result<NurbsCurve, BevelError> {
    let mut last = f64::INFINITY;
    let mut last_rung: usize = 1;
    for &subdivisions in &RING_FIT_SUBDIVISIONS {
        let fit = fit_ring_u_curve(subdivisions);
        let err_metrics = measure_ring_fit(subdivisions);
        last = radius * err_metrics.chord_error;
        last_rung = subdivisions;
        if let Some(curve) = fit {
            if last <= tol * RING_FIT_SAFETY {
                return Ok(NurbsCurve {
                    degree: curve.degree,
                    knots: curve.knots,
                    weights: None,
                    points: curve.points.into_iter().map(|c| [c[0], v, 0.0]).collect(),
                });
            }
        }
    }
    brep_fail(
        BrepDetailCode::TolExceeded,
        "a ring trim fit within tol * RING_FIT_SAFETY",
        Some(&format!(
            "\"measured\":{},\"tol\":{},\"radius\":{},\"subdivisions\":{}",
            fmt_json_f64(last),
            fmt_json_f64(tol),
            fmt_json_f64(radius),
            last_rung
        )),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_circle_param_inverts_rational_unit_circle() {
        let circle = ring_circle();
        for k in 0..=64 {
            let theta = (TWO_PI * (k as f64)) / 64.0;
            let u = unwrapped_circle_param(theta);
            let p = curve_point(circle, u);
            let expected = [cos(theta), sin(theta), 0.0];
            assert!(
                hypot2(p[0] - expected[0], p[1] - expected[1]) < 1e-13,
                "theta={theta} u={u} p={p:?} expected={expected:?}"
            );
        }
        assert!(unwrapped_circle_param(0.0).abs() < 1e-15);
        assert_eq!(unwrapped_circle_param(TWO_PI), 1.0);
        for q in 0..4 {
            assert!((ring_circle_param((q as f64) * QUARTER) - (q as f64) / 4.0).abs() < 1e-15);
        }
    }

    #[test]
    fn fit_ring_u_curve_and_measure_ring_fit_converge_monotonically() {
        let u_bounds = [(1usize, 1e-7), (2, 1e-9), (4, 1e-11), (8, 1e-13)];
        let mut prev_chord = f64::INFINITY;
        for &(sub, u_bound) in &u_bounds {
            let fit = fit_ring_u_curve(sub).expect("collocation fit succeeds");
            assert_eq!(fit.degree, RING_FIT_DEGREE);
            assert_eq!(fit.points.len(), 4 * sub * RING_FIT_DEGREE + 1);
            let m = measure_ring_fit(sub);
            assert!(m.u_error.is_finite() && m.chord_error.is_finite());
            assert!(
                m.u_error < u_bound,
                "sub={sub}: u_error={} not < {u_bound}",
                m.u_error
            );
            assert!(
                m.chord_error < prev_chord,
                "sub={sub}: {} not < {}",
                m.chord_error,
                prev_chord
            );
            prev_chord = m.chord_error;
        }
        assert!(measure_ring_fit(8).chord_error < 1e-12);
    }

    #[test]
    fn ring_trim_curve_selects_fitting_rung_and_rejects_impossible_tol() {
        let trim = ring_trim_curve(2.5, 1e-6, 0.35).expect("trim within 1e-6");
        assert_eq!(trim.degree, RING_FIT_DEGREE);
        for k in 0..=32 {
            let theta = (TWO_PI * (k as f64)) / 32.0;
            let uv = curve_point(&trim, theta);
            assert!((uv[1] - 0.35).abs() < 1e-14);
            let c = curve_point(ring_circle(), uv[0].clamp(0.0, 1.0));
            let err = 2.5 * hypot2(c[0] - cos(theta), c[1] - sin(theta));
            assert!(err <= 1e-6 * RING_FIT_SAFETY + 1e-12);
        }

        // Impossibly huge radius / tiny tolerance fails closed with brep-tol-exceeded
        let err = ring_trim_curve(1e12, 1e-9, 0.0).unwrap_err();
        assert_eq!(err.code, "model-partial");
        assert!(err.detail_json.contains("\"brep\":\"brep-tol-exceeded\""));
        assert!(err.detail_json.contains("\"subdivisions\":8"));
    }
}
