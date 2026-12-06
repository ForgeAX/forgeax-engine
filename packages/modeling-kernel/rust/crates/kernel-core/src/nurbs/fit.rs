//! Least-squares NURBS surface fitting with variational fairing terms and
//! sparse Jacobi-PCG in-place surface fairing, matching `packages/modeling/src/nurbs-fit.ts`.

use crate::dmath::cos;
use crate::ops::bevel_full::BevelError;
use crate::solve::sparse_full::{
    solve_sparse_full, SolveMethod, SolveParams, TripletBuilder, WorkBudget,
};

use super::algebra::{elevate_curve, merge_knots, normalize_curve, refine_curve};
use super::basis::{basis_derivatives, basis_functions, check_curve, check_surface, find_span};
use super::construct::{parameters_of, solve_multi};
use super::eval::surface_point;
use super::types::{
    failed_precondition, fmt_json_f64, fmt_json_slice, invalid_arg, NurbsCurve, NurbsSurface, P3,
    Parametrization, PatchSide, PATCH_SIDES,
};

/// Fairing weights: integrated squared first (`stretch`), second (`bend`),
/// and third (`rate`) derivatives over the unit parameter square.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Fairing {
    pub stretch: f64,
    pub bend: f64,
    pub rate: f64,
}

/// Control-net sizing strategy for `fit_surface`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FitNet {
    Fixed([usize; 2]),
    Auto,
}

/// Fixed boundary curves keyed by patch side (`u0` and `u1` run along `v`; `v0` and `v1` run along `u`).
#[derive(Debug, Clone, Default)]
pub struct FitBoundaries {
    pub u0: Option<NurbsCurve>,
    pub u1: Option<NurbsCurve>,
    pub v0: Option<NurbsCurve>,
    pub v1: Option<NurbsCurve>,
}

impl FitBoundaries {
    pub fn get(&self, side: PatchSide) -> Option<&NurbsCurve> {
        match side {
            PatchSide::U0 => self.u0.as_ref(),
            PatchSide::U1 => self.u1.as_ref(),
            PatchSide::V0 => self.v0.as_ref(),
            PatchSide::V1 => self.v1.as_ref(),
        }
    }
}

/// Explicit strictly increasing grid parameters from `0.0` to `1.0` per direction.
#[derive(Debug, Clone)]
pub struct FitParameters {
    pub u: Vec<f64>,
    pub v: Vec<f64>,
}

/// Options for `fit_surface`.
#[derive(Debug, Clone)]
pub struct FitSurfaceOptions {
    /// Degrees along `u` and `v` (default `[3, 3]`).
    pub degree: Option<[usize; 2]>,
    /// Fixed control net `[nu, nv]` or `FitNet::Auto`.
    pub net: FitNet,
    /// Largest point error for `FitNet::Auto`, meters.
    pub max_error: Option<f64>,
    /// Net limit for `FitNet::Auto` (default `[8, 8]`).
    pub max_net: Option<[usize; 2]>,
    /// Optional fairing weights.
    pub fair: Option<Fairing>,
    /// Optional fixed non-rational boundary curves.
    pub boundaries: FitBoundaries,
    /// Grid parametrization (default `Parametrization::Chord`).
    pub parametrization: Option<Parametrization>,
    /// Explicit increasing grid parameters from `0.0` to `1.0` per direction.
    pub parameters: Option<FitParameters>,
}

/// Grid index and point where maximum fitting error occurred.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FitMaxAt {
    pub i: usize,
    pub j: usize,
    pub point: P3,
}

/// Result of `fit_surface`.
#[derive(Debug, Clone, PartialEq)]
pub struct FitSurfaceResult {
    pub surface: NurbsSurface,
    pub rms: f64,
    pub max: f64,
    pub at: FitMaxAt,
    pub net: [usize; 2],
    pub converged: bool,
}

/// Which control rows remain fixed during `fair_surface`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FairKeep {
    #[default]
    Boundary,
    None,
}

/// Options for `fair_surface`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FairSurfaceOptions {
    pub fair: Fairing,
    pub keep: FairKeep,
}

impl FairSurfaceOptions {
    pub fn new(fair: Fairing) -> Self {
        Self {
            fair,
            keep: FairKeep::Boundary,
        }
    }
}

#[inline]
fn len3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

/// Gauss-Legendre quadrature nodes and weights on `[-1, 1]` using `crate::dmath::cos`
/// and 100-iteration Newton refinement on the Legendre recurrence.
pub fn gauss_legendre(order: usize) -> (Vec<f64>, Vec<f64>) {
    let mut x = Vec::with_capacity(order);
    let mut w = Vec::with_capacity(order);
    let nf = order as f64;
    for i in 1..=order {
        let mut z = cos((std::f64::consts::PI * ((i as f64) - 0.25)) / (nf + 0.5));
        let mut dp = 1.0;
        for _ in 0..100 {
            let mut p0 = 1.0;
            let mut p1 = z;
            for k in 2..=order {
                let kf = k as f64;
                let p2 = ((2.0 * kf - 1.0) * z * p1 - (kf - 1.0) * p0) / kf;
                p0 = p1;
                p1 = p2;
            }
            let pn = if order == 1 { z } else { p1 };
            let pm = if order == 1 { 1.0 } else { p0 };
            dp = (nf * (z * pn - pm)) / (z * z - 1.0);
            let step = pn / dp;
            z -= step;
            if step.abs() < 1e-16 {
                break;
            }
        }
        x.push(z);
        w.push(2.0 / ((1.0 - z * z) * dp * dp));
    }
    (x, w)
}

/// Exact Gram matrix of the `order`-th derivatives of a B-spline basis on its domain, row-major.
pub fn gram(p: usize, knots: &[f64], count: usize, order: usize) -> Vec<f64> {
    let mut g = vec![0.0; count * count];
    if order > p {
        return g;
    }
    let (x, w) = gauss_legendre(p + 1);
    for s in p..count {
        let a = knots[s];
        let b = knots[s + 1];
        if !(b > a) {
            continue;
        }
        for (q, &xi) in x.iter().enumerate() {
            let t = a + ((b - a) * (xi + 1.0)) / 2.0;
            let ders = basis_derivatives(s, t, p, order, knots);
            let d = &ders[order];
            let wq = (w[q] * (b - a)) / 2.0;
            for r in 0..=p {
                let row = (s - p + r) * count;
                let dr = wq * d[r];
                for c in 0..=p {
                    g[row + (s - p + c)] += dr * d[c];
                }
            }
        }
    }
    g
}

/// Visit every non-zero quadratic-form entry `(ki, kj, g)` of the fairing energy of a
/// tensor net `(p, u_knots) x (q, v_knots)` in a fixed deterministic order.
///
/// Keys are flat row-major control indices `i * nv + j`. Single authority shared by
/// `fit_surface` and `fair_surface`.
pub fn for_each_fairing<F>(
    p: usize,
    u_knots: &[f64],
    q: usize,
    v_knots: &[f64],
    fair: Fairing,
    mut visit: F,
) where
    F: FnMut(usize, usize, f64),
{
    let nu = u_knots.len() - p - 1;
    let nv = v_knots.len() - q - 1;
    let mut terms: Vec<(usize, usize, f64)> = Vec::with_capacity(9);
    if fair.stretch > 0.0 {
        terms.push((1, 0, fair.stretch));
        terms.push((0, 1, fair.stretch));
    }
    if fair.bend > 0.0 {
        terms.push((2, 0, fair.bend));
        terms.push((1, 1, 2.0 * fair.bend));
        terms.push((0, 2, fair.bend));
    }
    if fair.rate > 0.0 {
        terms.push((3, 0, fair.rate));
        terms.push((2, 1, 3.0 * fair.rate));
        terms.push((1, 2, 3.0 * fair.rate));
        terms.push((0, 3, fair.rate));
    }
    for (a, b, weight) in terms {
        let gu_mat = gram(p, u_knots, nu, a);
        let gv_mat = gram(q, v_knots, nv, b);
        for i in 0..nu {
            for k in 0..nu {
                let gu = gu_mat[i * nu + k];
                if gu == 0.0 {
                    continue;
                }
                for j in 0..nv {
                    for l in 0..nv {
                        let g = weight * gu * gv_mat[j * nv + l];
                        if g != 0.0 {
                            visit(i * nv + j, k * nv + l, g);
                        }
                    }
                }
            }
        }
    }
}

/// Knots for `count` control points over `params` (Piegl & Tiller Eq. 9.68; averaged when interpolating).
fn placed_knots(params: &[f64], p: usize, count: usize) -> Vec<f64> {
    let m = params.len() - 1;
    let n = count - 1;
    let mut knots = vec![0.0; p + 1];
    if count == params.len() {
        for j in 1..=(n - p) {
            let mut s = 0.0;
            for &t in &params[j..(j + p)] {
                s += t;
            }
            knots.push(s / (p as f64));
        }
    } else {
        let d = ((m + 1) as f64) / ((n - p + 1) as f64);
        for j in 1..=(n - p) {
            let jd = (j as f64) * d;
            let i = jd.floor() as usize;
            let alpha = jd - (i as f64);
            knots.push((1.0 - alpha) * params[i - 1] + alpha * params[i]);
        }
    }
    knots.resize(knots.len() + p + 1, 1.0);
    knots
}

/// Insert the midpoint of the longest span until the knot vector holds `count` control points.
fn grow_knots(knots: &[f64], p: usize, count: usize) -> Vec<f64> {
    let mut out = knots.to_vec();
    while out.len() - p - 1 < count {
        let mut best = p;
        for s in p..(out.len() - p - 1) {
            if out[s + 1] - out[s] > out[best + 1] - out[best] {
                best = s;
            }
        }
        let mid = (out[best] + out[best + 1]) / 2.0;
        out.insert(best + 1, mid);
    }
    out
}

/// Interior knots of `b` (with multiplicity) all present in `a`.
fn contains_knots(a: &[f64], b: &[f64], p: usize) -> bool {
    let interior = &b[(p + 1)..(b.len() - p - 1)];
    interior.iter().all(|&t| {
        let count_a = a.iter().filter(|&&k| k == t).count();
        let count_b = interior.iter().filter(|&&k| k == t).count();
        count_a >= count_b
    })
}

struct FitProblem<'a> {
    rows: &'a [Vec<P3>],
    pu: &'a [f64],
    pv: &'a [f64],
    p: usize,
    q: usize,
    fair: Fairing,
    sides: FitBoundaries,
}

fn fixed_rows(
    problem: &FitProblem<'_>,
    u_knots: &[f64],
    v_knots: &[f64],
) -> Result<Vec<Option<P3>>, BevelError> {
    let nu = u_knots.len() - problem.p - 1;
    let nv = v_knots.len() - problem.q - 1;
    let mut fixed: Vec<Option<P3>> = vec![None; nu * nv];
    for side in PATCH_SIDES {
        let Some(curve) = problem.sides.get(side) else {
            continue;
        };
        let along_v = matches!(side, PatchSide::U0 | PatchSide::U1);
        let target = if along_v { v_knots } else { u_knots };
        let degree = if along_v { problem.q } else { problem.p };
        if !contains_knots(target, &curve.knots, degree) {
            return Err(failed_precondition(
                "the fit knots contain the boundary curve knots",
                format!("{{\"side\":\"{}\"}}", side.as_str()),
                Some(
                    "use net: 'auto' (it starts from the boundary knots) or a single-span boundary curve",
                ),
            ));
        }
        let refined = refine_curve(curve, target);
        for (k, &point) in refined.points.iter().enumerate() {
            let i = if along_v {
                if side == PatchSide::U0 {
                    0
                } else {
                    nu - 1
                }
            } else {
                k
            };
            let j = if along_v {
                k
            } else if side == PatchSide::V0 {
                0
            } else {
                nv - 1
            };
            let key = i * nv + j;
            if let Some(prev) = fixed[key] {
                if len3(prev[0] - point[0], prev[1] - point[1], prev[2] - point[2])
                    > 1e-9 * (1.0 + len3(point[0], point[1], point[2]))
                {
                    return Err(failed_precondition(
                        "boundary curves meet at the shared corner",
                        format!("{{\"side\":\"{}\",\"corner\":[{i},{j}]}}", side.as_str()),
                        Some("make the end points of the boundary curves coincide"),
                    ));
                }
            }
            fixed[key] = Some(point);
        }
    }
    Ok(fixed)
}

struct PartialFit {
    surface: NurbsSurface,
    rms: f64,
    max: f64,
    at: FitMaxAt,
    net: [usize; 2],
}

fn solve_fit(
    problem: &FitProblem<'_>,
    u_knots: &[f64],
    v_knots: &[f64],
) -> Result<PartialFit, BevelError> {
    let p = problem.p;
    let q = problem.q;
    let nu = u_knots.len() - p - 1;
    let nv = v_knots.len() - q - 1;
    let fixed = fixed_rows(problem, u_knots, v_knots)?;

    let mut index = vec![-1isize; nu * nv];
    let mut unknowns = 0usize;
    for k in 0..(nu * nv) {
        if fixed[k].is_none() {
            index[k] = unknowns as isize;
            unknowns += 1;
        }
    }

    let mut a_mat = vec![0.0; unknowns * unknowns];
    let mut b_mat = vec![0.0; unknowns * 3];
    let total = (problem.rows.len() * problem.rows[0].len()) as f64;

    let basis_u: Vec<(usize, Vec<f64>)> = problem
        .pu
        .iter()
        .map(|&t| {
            let s = find_span(nu, p, t, u_knots);
            (s, basis_functions(s, t, p, u_knots))
        })
        .collect();
    let basis_v: Vec<(usize, Vec<f64>)> = problem
        .pv
        .iter()
        .map(|&t| {
            let s = find_span(nv, q, t, v_knots);
            (s, basis_functions(s, t, q, v_knots))
        })
        .collect();

    let mut local: Vec<(usize, f64)> = Vec::with_capacity((p + 1) * (q + 1));
    for (k, (su, nu_b)) in basis_u.iter().enumerate() {
        for (l, (sv, nv_b)) in basis_v.iter().enumerate() {
            local.clear();
            for (r, &br) in nu_b.iter().enumerate() {
                let row_off = (su - p + r) * nv;
                for (c, &bc) in nv_b.iter().enumerate() {
                    local.push((row_off + (sv - q + c), br * bc));
                }
            }
            let q_pt = problem.rows[k][l];
            let mut rhs = q_pt;
            for &(key, b_val) in &local {
                if let Some(x) = fixed[key] {
                    rhs[0] -= b_val * x[0];
                    rhs[1] -= b_val * x[1];
                    rhs[2] -= b_val * x[2];
                }
            }
            for &(ki, bi) in &local {
                let fi_s = index[ki];
                if fi_s < 0 {
                    continue;
                }
                let fi = fi_s as usize;
                for c in 0..3 {
                    b_mat[3 * fi + c] += (bi * rhs[c]) / total;
                }
                for &(kj, bj) in &local {
                    let fj_s = index[kj];
                    if fj_s >= 0 {
                        a_mat[fi * unknowns + (fj_s as usize)] += (bi * bj) / total;
                    }
                }
            }
        }
    }

    for_each_fairing(p, u_knots, q, v_knots, problem.fair, |ki, kj, g| {
        let fi_s = index[ki];
        if fi_s < 0 {
            return;
        }
        let fi = fi_s as usize;
        let fj_s = index[kj];
        if fj_s >= 0 {
            a_mat[fi * unknowns + (fj_s as usize)] += g;
        } else {
            let x = fixed[kj].unwrap();
            for c in 0..3 {
                b_mat[3 * fi + c] -= g * x[c];
            }
        }
    });

    let x = if unknowns == 0 {
        Vec::new()
    } else {
        solve_multi(&a_mat, &b_mat, unknowns, 3)?
    };

    let mut points = Vec::with_capacity(nu * nv);
    for key in 0..(nu * nv) {
        let f_s = index[key];
        if f_s < 0 {
            points.push(fixed[key].unwrap());
        } else {
            let f = f_s as usize;
            points.push([x[3 * f], x[3 * f + 1], x[3 * f + 2]]);
        }
    }
    let surface = NurbsSurface {
        degree_u: p,
        degree_v: q,
        nu,
        nv,
        points,
        weights: None,
        knots_u: u_knots.to_vec(),
        knots_v: v_knots.to_vec(),
    };

    let mut sum = 0.0;
    let mut max = -1.0;
    let mut at = FitMaxAt {
        i: 0,
        j: 0,
        point: problem.rows[0][0],
    };
    for (i, &u) in problem.pu.iter().enumerate() {
        for (j, &v) in problem.pv.iter().enumerate() {
            let q_pt = problem.rows[i][j];
            let s_pt = surface_point(&surface, u, v);
            let d = len3(s_pt[0] - q_pt[0], s_pt[1] - q_pt[1], s_pt[2] - q_pt[2]);
            sum += d * d;
            if d > max {
                max = d;
                at = FitMaxAt { i, j, point: q_pt };
            }
        }
    }
    Ok(PartialFit {
        surface,
        rms: (sum / total).sqrt(),
        max,
        at,
        net: [nu, nv],
    })
}

fn grid_parameters(lines: &[Vec<P3>], kind: Parametrization) -> Result<Vec<f64>, BevelError> {
    let n = lines[0].len();
    let mut sums = vec![0.0; n];
    for line in lines {
        let local = parameters_of(line, kind)?;
        for k in 0..n {
            sums[k] += local[k];
        }
    }
    let count = lines.len() as f64;
    let mut out: Vec<f64> = sums.into_iter().map(|s| s / count).collect();
    out[0] = 0.0;
    out[n - 1] = 1.0;
    Ok(out)
}

fn check_params(params: &[f64], count: usize) -> bool {
    params.len() == count
        && params[0] == 0.0
        && params[count - 1] == 1.0
        && params
            .iter()
            .enumerate()
            .all(|(i, &t)| t.is_finite() && (i == 0 || t > params[i - 1]))
}

/// Fit a rectangular grid of points `rows[i][j]` (`i` along `u`, `j` along `v`) with a
/// smaller control net via least squares plus optional variational fairing and fixed
/// non-rational boundary curves.
pub fn fit_surface<T: AsRef<[P3]>>(
    rows_in: &[T],
    options: &FitSurfaceOptions,
) -> Result<FitSurfaceResult, BevelError> {
    let nv_grid = rows_in.first().map_or(0, |r| r.as_ref().len());
    if rows_in.len() < 2
        || nv_grid < 2
        || rows_in.iter().any(|r| r.as_ref().len() != nv_grid)
    {
        return Err(invalid_arg(
            "a fit grid has at least 2 x 2 points in equal rows",
            format!("{{\"rows\":{}}}", rows_in.len()),
        ));
    }
    let mut rows: Vec<Vec<P3>> = Vec::with_capacity(rows_in.len());
    for row in rows_in {
        let slice = row.as_ref();
        for &point in slice {
            if !point.iter().all(|v| v.is_finite()) {
                return Err(invalid_arg(
                    "grid points are finite [x, y, z]",
                    format!("{{\"point\":{}}}", fmt_json_slice(&point)),
                ));
            }
        }
        rows.push(slice.to_vec());
    }
    let [p, q] = options.degree.unwrap_or([3, 3]);
    if p < 1 || q < 1 {
        return Err(invalid_arg(
            "degree holds two integers >= 1",
            format!("{{\"degree\":[{p},{q}]}}"),
        ));
    }
    let fair = options.fair.unwrap_or_default();
    if !(fair.stretch.is_finite()
        && fair.stretch >= 0.0
        && fair.bend.is_finite()
        && fair.bend >= 0.0
        && fair.rate.is_finite()
        && fair.rate >= 0.0)
    {
        return Err(invalid_arg(
            "fair weights are finite and >= 0",
            format!(
                "{{\"fair\":{{\"stretch\":{},\"bend\":{},\"rate\":{}}}}}",
                fmt_json_f64(fair.stretch),
                fmt_json_f64(fair.bend),
                fmt_json_f64(fair.rate)
            ),
        ));
    }
    let smooth = fair.stretch + fair.bend + fair.rate > 0.0;

    let (pu, pv) = if let Some(params) = &options.parameters {
        if !check_params(&params.u, rows.len()) || !check_params(&params.v, nv_grid) {
            return Err(invalid_arg(
                "parameters.u / .v increase strictly from 0 to 1, one per grid line",
                "{}".to_string(),
            ));
        }
        (params.u.clone(), params.v.clone())
    } else {
        let kind = options.parametrization.unwrap_or(Parametrization::Chord);
        let columns: Vec<Vec<P3>> = (0..nv_grid)
            .map(|j| rows.iter().map(|r| r[j]).collect())
            .collect();
        let u_params = grid_parameters(&columns, kind)?;
        let v_params = grid_parameters(&rows, kind)?;
        (u_params, v_params)
    };

    let mut sides = FitBoundaries::default();
    for side in PATCH_SIDES {
        let Some(curve) = options.boundaries.get(side) else {
            continue;
        };
        check_curve(curve)?;
        if curve.weights.is_some() {
            return Err(failed_precondition(
                "boundary curves are non-rational",
                format!("{{\"side\":\"{}\"}}", side.as_str()),
                Some("refit the curve with nurbs.approximate"),
            ));
        }
        let degree = match side {
            PatchSide::U0 | PatchSide::U1 => q,
            PatchSide::V0 | PatchSide::V1 => p,
        };
        if curve.degree > degree {
            return Err(failed_precondition(
                "a boundary curve degree is at most the fit degree along it",
                format!(
                    "{{\"side\":\"{}\",\"curve\":{},\"fit\":{}}}",
                    side.as_str(),
                    curve.degree,
                    degree
                ),
                Some("raise the fit degree"),
            ));
        }
        let norm = normalize_curve(curve);
        let lifted = if norm.degree < degree {
            elevate_curve(&norm, degree - norm.degree)
        } else {
            norm
        };
        match side {
            PatchSide::U0 => sides.u0 = Some(lifted),
            PatchSide::U1 => sides.u1 = Some(lifted),
            PatchSide::V0 => sides.v0 = Some(lifted),
            PatchSide::V1 => sides.v1 = Some(lifted),
        }
    }

    let problem = FitProblem {
        rows: &rows,
        pu: &pu,
        pv: &pv,
        p,
        q,
        fair,
        sides,
    };

    let boundary_knots = |along_u: bool| -> Option<Vec<f64>> {
        let degree = if along_u { p } else { q };
        let candidate_sides = if along_u {
            [PatchSide::V0, PatchSide::V1]
        } else {
            [PatchSide::U0, PatchSide::U1]
        };
        let mut knot_vecs: Vec<Vec<f64>> = Vec::new();
        for side in candidate_sides {
            if let Some(c) = problem.sides.get(side) {
                knot_vecs.push(c.knots.clone());
            }
        }
        if knot_vecs.is_empty() {
            return None;
        }
        let mut single = vec![0.0; degree + 1];
        single.resize(2 * (degree + 1), 1.0);
        let mut all = Vec::with_capacity(knot_vecs.len() + 1);
        all.push(single);
        all.extend(knot_vecs);
        Some(merge_knots(&all))
    };

    let points_dim = [rows.len(), nv_grid];
    let degrees = [p, q];

    match options.net {
        FitNet::Auto => {
            let max_error = match options.max_error {
                Some(e) if e.is_finite() && e > 0.0 => e,
                other => {
                    let detail = match other {
                        Some(v) => format!("{{\"maxError\":{}}}", fmt_json_f64(v)),
                        None => "{}".to_string(),
                    };
                    return Err(invalid_arg(
                        "net 'auto' needs maxError, a positive number of meters",
                        detail,
                    ));
                }
            };
            let max_net = options.max_net.unwrap_or([8, 8]);
            if max_net[0] < p + 1 || max_net[1] < q + 1 {
                return Err(invalid_arg(
                    "maxNet holds two integers >= degree + 1",
                    format!("{{\"maxNet\":[{},{}]}}", max_net[0], max_net[1]),
                ));
            }
            let start = |d: usize| -> Vec<f64> {
                let degree = degrees[d];
                boundary_knots(d == 0).unwrap_or_else(|| {
                    let mut single = vec![0.0; degree + 1];
                    single.resize(2 * (degree + 1), 1.0);
                    single
                })
            };
            let mut u_knots = start(0);
            let mut v_knots = start(1);
            let mut current = solve_fit(&problem, &u_knots, &v_knots)?;
            loop {
                if current.max <= max_error {
                    return Ok(FitSurfaceResult {
                        surface: current.surface,
                        rms: current.rms,
                        max: current.max,
                        at: current.at,
                        net: current.net,
                        converged: true,
                    });
                }
                let mut candidates: Vec<(Vec<f64>, Vec<f64>)> = Vec::with_capacity(2);
                for d in 0..2 {
                    let knots = if d == 0 { &u_knots } else { &v_knots };
                    let degree = degrees[d];
                    let count = knots.len() - degree - 1;
                    if count >= max_net[d] || (!smooth && count >= points_dim[d]) {
                        continue;
                    }
                    let params = if d == 0 { &pu } else { &pv };
                    let t = params[if d == 0 { current.at.i } else { current.at.j }];
                    let s = find_span(count, degree, t, knots);
                    let lo = knots[s];
                    let hi = knots[s + 1];
                    let inside: Vec<f64> = params
                        .iter()
                        .copied()
                        .filter(|&x| x > lo && x < hi)
                        .collect();
                    if inside.len() < 2 {
                        continue;
                    }
                    let mid = inside[inside.len() >> 1];
                    let mut grown = Vec::with_capacity(knots.len() + 1);
                    grown.extend_from_slice(&knots[..=s]);
                    grown.push(mid);
                    grown.extend_from_slice(&knots[(s + 1)..]);
                    if d == 0 {
                        candidates.push((grown, v_knots.clone()));
                    } else {
                        candidates.push((u_knots.clone(), grown));
                    }
                }
                if candidates.is_empty() {
                    return Ok(FitSurfaceResult {
                        surface: current.surface,
                        rms: current.rms,
                        max: current.max,
                        at: current.at,
                        net: current.net,
                        converged: false,
                    });
                }
                let mut chosen: Option<(Vec<f64>, Vec<f64>, PartialFit)> = None;
                for (cu, cv) in candidates {
                    match solve_fit(&problem, &cu, &cv) {
                        Ok(fit) => {
                            let better = match &chosen {
                                None => true,
                                Some((_, _, prev)) => fit.max < prev.max,
                            };
                            if better {
                                chosen = Some((cu, cv, fit));
                            }
                        }
                        Err(err) if err.code == "model-degenerate" => continue,
                        Err(err) => return Err(err),
                    }
                }
                match chosen {
                    None => {
                        return Ok(FitSurfaceResult {
                            surface: current.surface,
                            rms: current.rms,
                            max: current.max,
                            at: current.at,
                            net: current.net,
                            converged: false,
                        });
                    }
                    Some((nu_k, nv_k, fit)) => {
                        u_knots = nu_k;
                        v_knots = nv_k;
                        current = fit;
                    }
                }
            }
        }
        FitNet::Fixed(net) => {
            let valid = (0..2).all(|d| net[d] >= degrees[d] + 1 && (smooth || net[d] <= points_dim[d]));
            if !valid {
                return Err(invalid_arg(
                    "net holds two integers from degree + 1 to the grid size (larger nets need fair weights)",
                    format!(
                        "{{\"net\":[{},{}],\"grid\":[{},{}]}}",
                        net[0], net[1], points_dim[0], points_dim[1]
                    ),
                ));
            }
            let knots_for = |d: usize| -> Vec<f64> {
                let degree = degrees[d];
                let count = net[d];
                if let Some(from_boundary) = boundary_knots(d == 0) {
                    return grow_knots(&from_boundary, degree, count);
                }
                let params = if d == 0 { &pu } else { &pv };
                if count <= params.len() {
                    placed_knots(params, degree, count)
                } else {
                    grow_knots(&placed_knots(params, degree, params.len()), degree, count)
                }
            };
            let u_knots = knots_for(0);
            let v_knots = knots_for(1);
            let b_nu = u_knots.len() - p - 1;
            let b_nv = v_knots.len() - q - 1;
            if b_nu != net[0] || b_nv != net[1] {
                return Err(failed_precondition(
                    "the boundary curves fit in the requested net",
                    format!(
                        "{{\"net\":[{},{}],\"boundary\":[{},{}]}}",
                        net[0], net[1], b_nu, b_nv
                    ),
                    Some("raise net or use net: 'auto'"),
                ));
            }
            let fit = solve_fit(&problem, &u_knots, &v_knots)?;
            Ok(FitSurfaceResult {
                surface: fit.surface,
                rms: fit.rms,
                max: fit.max,
                at: fit.at,
                net: fit.net,
                converged: true,
            })
        }
    }
}

/// Fair a non-rational surface (equal weights within `|w - w0| <= |w0| * 1e-12` count as
/// non-rational; weights are stripped on output) in place on its knots via sparse
/// Jacobi-preconditioned CG started at the input control net.
pub fn fair_surface(
    s: &NurbsSurface,
    options: &FairSurfaceOptions,
) -> Result<NurbsSurface, BevelError> {
    check_surface(s)?;
    if let Some(ws) = &s.weights {
        let w0 = ws[0];
        if ws.iter().any(|&w| (w - w0).abs() > w0.abs() * 1e-12) {
            return Err(failed_precondition(
                "a faired surface is non-rational",
                "{}".to_string(),
                Some("refit the surface with nurbs.fitSurface first"),
            ));
        }
    }
    let fair = options.fair;
    if !(fair.stretch.is_finite()
        && fair.stretch >= 0.0
        && fair.bend.is_finite()
        && fair.bend >= 0.0
        && fair.rate.is_finite()
        && fair.rate >= 0.0)
    {
        return Err(invalid_arg(
            "fair weights are finite and >= 0",
            format!(
                "{{\"fair\":{{\"stretch\":{},\"bend\":{},\"rate\":{}}}}}",
                fmt_json_f64(fair.stretch),
                fmt_json_f64(fair.bend),
                fmt_json_f64(fair.rate)
            ),
        ));
    }
    let p = s.degree_u;
    let q = s.degree_v;
    let nu = s.nu;
    let nv = s.nv;
    let mut index = vec![-1isize; nu * nv];
    let mut unknowns = 0usize;
    for i in 0..nu {
        for j in 0..nv {
            let outer = i == 0 || j == 0 || i == nu - 1 || j == nv - 1;
            if options.keep == FairKeep::None || !outer {
                index[i * nv + j] = unknowns as isize;
                unknowns += 1;
            }
        }
    }
    if unknowns == 0 {
        return Ok(NurbsSurface {
            degree_u: p,
            degree_v: q,
            nu,
            nv,
            points: s.points.clone(),
            weights: None,
            knots_u: s.knots_u.clone(),
            knots_v: s.knots_v.clone(),
        });
    }

    let mut a = TripletBuilder::new(unknowns, unknowns);
    let mut b = [vec![0.0; unknowns], vec![0.0; unknowns], vec![0.0; unknowns]];
    let move_w = 1.0 / (unknowns as f64);
    for k in 0..(nu * nv) {
        let f_s = index[k];
        if f_s < 0 {
            continue;
        }
        let f = f_s as usize;
        a.add(f, f, move_w);
        let pt = s.points[k];
        for c in 0..3 {
            b[c][f] = move_w * pt[c];
        }
    }
    for_each_fairing(p, &s.knots_u, q, &s.knots_v, fair, |ki, kj, g| {
        let fi_s = index[ki];
        if fi_s < 0 {
            return;
        }
        let fi = fi_s as usize;
        let fj_s = index[kj];
        if fj_s >= 0 {
            a.add(fi, fj_s as usize, g);
        } else {
            let pt = s.points[kj];
            for c in 0..3 {
                b[c][fi] -= g * pt[c];
            }
        }
    });

    let matrix = a.to_csr();
    let solve_params = SolveParams {
        method: SolveMethod::PcgJacobi,
        tolerance: Some(1e-13),
        max_iterations: None,
        jacobi_precondition: false,
    };
    let mut solved: Vec<Vec<f64>> = Vec::with_capacity(3);
    for rhs in &b {
        let mut initial = vec![0.0; unknowns];
        let coord = solved.len();
        for k in 0..(nu * nv) {
            let f_s = index[k];
            if f_s >= 0 {
                initial[f_s as usize] = s.points[k][coord];
            }
        }
        let mut work = WorkBudget::unlimited();
        let outcome = solve_sparse_full(&matrix, rhs, &solve_params, &mut work, Some(&initial))?;
        solved.push(outcome.x);
    }

    let mut points = Vec::with_capacity(nu * nv);
    for k in 0..(nu * nv) {
        let f_s = index[k];
        if f_s < 0 {
            points.push(s.points[k]);
        } else {
            let f = f_s as usize;
            points.push([solved[0][f], solved[1][f], solved[2][f]]);
        }
    }

    Ok(NurbsSurface {
        degree_u: p,
        degree_v: q,
        nu,
        nv,
        points,
        weights: None,
        knots_u: s.knots_u.clone(),
        knots_v: s.knots_v.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::basis::{domain, surface_domain};
    use crate::nurbs::construct::{approximate, interpolate};
    use crate::nurbs::eval::{curve_point, surface_derivatives};
    use crate::nurbs::types::{ApproximateOptions, InterpolateOptions};

    fn dist(a: P3, b: P3) -> f64 {
        len3(a[0] - b[0], a[1] - b[1], a[2] - b[2])
    }

    fn panel(s: f64, t: f64) -> P3 {
        [
            1.2 * s,
            0.5 * t,
            0.06 * (std::f64::consts::PI * s).sin() + 0.03 * t * t - 0.01 * s * t,
        ]
    }

    fn noise(i: usize, j: usize) -> f64 {
        let fi = i as f64;
        let fj = j as f64;
        (fi * 2.3 + fj * 1.7).sin() * (fi * 0.7 - fj * 2.9).cos()
    }

    fn grid(nx: usize, ny: usize, amplitude: f64) -> Vec<Vec<P3>> {
        (0..nx)
            .map(|i| {
                (0..ny)
                    .map(|j| {
                        let p = panel((i as f64) / ((nx - 1) as f64), (j as f64) / ((ny - 1) as f64));
                        [p[0], p[1], p[2] + amplitude * noise(i, j)]
                    })
                    .collect()
            })
            .collect()
    }

    fn clamped(p: usize, count: usize) -> Vec<f64> {
        let inner = count - p - 1;
        let mut out = vec![0.0; p + 1];
        for i in 0..inner {
            out.push(((i + 1) as f64) / ((inner + 1) as f64));
        }
        out.resize(out.len() + p + 1, 1.0);
        out
    }

    fn greville(knots: &[f64], p: usize, count: usize) -> Vec<f64> {
        (0..count)
            .map(|i| {
                let mut s = 0.0;
                for k in 1..=p {
                    s += knots[i + k];
                }
                s / (p as f64)
            })
            .collect()
    }

    fn make_surface(n: usize, z: impl Fn(f64, f64, usize, usize) -> f64) -> NurbsSurface {
        let u_knots = clamped(3, n);
        let g = greville(&u_knots, 3, n);
        let mut points = Vec::with_capacity(n * n);
        for (i, &u) in g.iter().enumerate() {
            for (j, &v) in g.iter().enumerate() {
                points.push([u, v, z(u, v, i, j)]);
            }
        }
        NurbsSurface {
            degree_u: 3,
            degree_v: 3,
            nu: n,
            nv: n,
            points,
            weights: None,
            knots_u: u_knots.clone(),
            knots_v: u_knots,
        }
    }

    fn crumpled(n: usize) -> NurbsSurface {
        make_surface(n, |u, v, i, j| {
            let inside = i > 0 && j > 0 && i < n - 1 && j < n - 1;
            let ripple = if inside {
                0.01 * ((((i * 7 + j * 3) % 5) as f64) - 2.0)
            } else {
                0.0
            };
            0.2 * u * (1.0 - u) * v * (1.0 - v) + ripple
        })
    }

    fn energy(s: &NurbsSurface, fair: Fairing) -> f64 {
        let mut e = 0.0;
        for_each_fairing(s.degree_u, &s.knots_u, s.degree_v, &s.knots_v, fair, |ki, kj, g| {
            let a = s.points[ki];
            let b = s.points[kj];
            e += g * (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
        });
        e
    }

    fn bend_measure(s: &NurbsSurface) -> f64 {
        let mut sum = 0.0;
        for i in 0..=20 {
            for j in 0..=20 {
                let d = surface_derivatives(s, (i as f64) / 20.0, (j as f64) / 20.0, 2);
                for (a, b) in [(2, 0), (1, 1), (0, 2)] {
                    let x = d[a][b];
                    sum += x[0] * x[0] + x[1] * x[1] + x[2] * x[2];
                }
            }
        }
        sum
    }

    #[test]
    fn gauss_legendre_integrates_polynomials_exactly() {
        let (x, w) = gauss_legendre(4);
        assert_eq!(x.len(), 4);
        assert_eq!(w.len(), 4);
        // Integral of x^6 on [-1, 1] is 2/7.
        let val: f64 = x.iter().zip(&w).map(|(&xi, &wi)| wi * xi.powi(6)).sum();
        assert!((val - 2.0 / 7.0).abs() < 1e-14);
    }

    #[test]
    fn fit_noisy_dense_grid_and_interpolation_limit() {
        let rows = grid(24, 18, 0.0004);
        let fit = fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some([5, 5]),
                net: FitNet::Fixed([8, 6]),
                max_error: None,
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        assert_eq!(fit.net, [8, 6]);
        assert_eq!(fit.surface.nu, 8);
        assert_eq!(fit.surface.nv, 6);
        assert!(fit.max < 0.0012);
        assert!(fit.rms < 0.0005);

        // Falsifier: no fairing and net == grid size degenerates to interpolation.
        let small = grid(10, 7, 0.0004);
        let interp = fit_surface(
            &small,
            &FitSurfaceOptions {
                degree: Some([3, 3]),
                net: FitNet::Fixed([10, 7]),
                max_error: None,
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        assert!(interp.max < 1e-9);
    }

    #[test]
    fn fairing_reduces_bending_monotonically() {
        let rows = grid(16, 12, 0.0004);
        let weights = [0.0, 1e-6, 1e-4];
        let results: Vec<FitSurfaceResult> = weights
            .iter()
            .map(|&w| {
                fit_surface(
                    &rows,
                    &FitSurfaceOptions {
                        degree: Some([5, 5]),
                        net: FitNet::Fixed([8, 8]),
                        max_error: None,
                        max_net: None,
                        fair: Some(Fairing {
                            stretch: 0.0,
                            bend: w,
                            rate: 0.0,
                        }),
                        boundaries: FitBoundaries::default(),
                        parametrization: None,
                        parameters: None,
                    },
                )
                .unwrap()
            })
            .collect();
        let bends: Vec<f64> = results.iter().map(|r| bend_measure(&r.surface)).collect();
        assert!(bends[1] < bends[0]);
        assert!(bends[2] < bends[1]);
        assert!(results[2].rms > results[0].rms);

        for f in [
            Fairing {
                stretch: 1e-5,
                bend: 0.0,
                rate: 0.0,
            },
            Fairing {
                stretch: 0.0,
                bend: 0.0,
                rate: 1e-7,
            },
        ] {
            let r = fit_surface(
                &rows,
                &FitSurfaceOptions {
                    degree: Some([5, 5]),
                    net: FitNet::Fixed([8, 8]),
                    max_error: None,
                    max_net: None,
                    fair: Some(f),
                    boundaries: FitBoundaries::default(),
                    parametrization: None,
                    parameters: None,
                },
            )
            .unwrap();
            assert!(r.rms < 0.002);
        }
    }

    #[test]
    fn keeps_fixed_boundary_curves_exact_for_fixed_and_auto_nets() {
        let rows = grid(16, 12, 0.0004);
        let u0_pts: Vec<P3> = (0..9).map(|k| panel(0.0, (k as f64) / 8.0)).collect();
        let u0 = approximate(
            &u0_pts,
            &ApproximateOptions {
                degree: Some(4),
                parametrization: None,
                parameters: None,
                control_points: 5,
            },
        )
        .unwrap();
        let v1_pts: Vec<P3> = (0..9).map(|k| panel((k as f64) / 8.0, 1.0)).collect();
        let v1 = approximate(
            &v1_pts,
            &ApproximateOptions {
                degree: Some(5),
                parametrization: None,
                parameters: None,
                control_points: 6,
            },
        )
        .unwrap();

        for net in [FitNet::Fixed([8, 6]), FitNet::Auto] {
            let fit = fit_surface(
                &rows,
                &FitSurfaceOptions {
                    degree: Some([5, 5]),
                    net,
                    max_error: Some(0.002),
                    max_net: None,
                    fair: None,
                    boundaries: FitBoundaries {
                        u0: Some(u0.clone()),
                        u1: None,
                        v0: None,
                        v1: Some(v1.clone()),
                    },
                    parametrization: None,
                    parameters: None,
                },
            )
            .unwrap();
            let ((a0, a1), (b0, b1)) = surface_domain(&fit.surface);
            let (c0, c1) = domain(&u0);
            let (d0, d1) = domain(&v1);
            for k in 0..=64 {
                let f = (k as f64) / 64.0;
                assert!(
                    dist(
                        surface_point(&fit.surface, a0, b0 + (b1 - b0) * f),
                        curve_point(&u0, c0 + (c1 - c0) * f)
                    ) < 1e-9
                );
                assert!(
                    dist(
                        surface_point(&fit.surface, a0 + (a1 - a0) * f, b1),
                        curve_point(&v1, d0 + (d1 - d0) * f)
                    ) < 1e-9
                );
            }
        }
    }

    #[test]
    fn auto_starts_with_one_span_and_adds_spans_until_max_error() {
        let rows = grid(30, 20, 0.0);
        let coarse = fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some([3, 3]),
                net: FitNet::Auto,
                max_error: Some(0.01),
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        assert_eq!(coarse.net, [4, 4]);
        assert!(coarse.converged);

        let fine = fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some([3, 3]),
                net: FitNet::Auto,
                max_error: Some(1e-5),
                max_net: Some([12, 12]),
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        assert!(fine.max <= 1e-5);
        assert!(fine.net[0] > 4);

        let noisy = grid(30, 20, 0.001);
        let capped = fit_surface(
            &noisy,
            &FitSurfaceOptions {
                degree: Some([3, 3]),
                net: FitNet::Auto,
                max_error: Some(1e-6),
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        assert!(!capped.converged);
        assert_eq!(capped.net, [8, 8]);
    }

    #[test]
    fn fit_rejects_malformed_inputs() {
        let rows = grid(6, 5, 0.0);
        let base = |net, max_error, fair, degree| FitSurfaceOptions {
            degree,
            net,
            max_error,
            max_net: None,
            fair,
            boundaries: FitBoundaries::default(),
            parametrization: None,
            parameters: None,
        };
        assert_eq!(
            fit_surface(&[vec![[0.0, 0.0, 0.0]]], &base(FitNet::Fixed([2, 2]), None, None, None))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fit_surface(&rows, &base(FitNet::Fixed([9, 4]), None, None, None))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fit_surface(&rows, &base(FitNet::Auto, None, None, None))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fit_surface(
                &rows,
                &base(
                    FitNet::Fixed([4, 4]),
                    None,
                    Some(Fairing {
                        stretch: 0.0,
                        bend: -1.0,
                        rate: 0.0
                    }),
                    None
                )
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            fit_surface(&rows, &base(FitNet::Fixed([4, 4]), None, None, Some([0, 3])))
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );

        let wiggly_pts: Vec<P3> = (0..7).map(|k| panel(0.0, (k as f64) / 6.0)).collect();
        let wiggly = interpolate(
            &wiggly_pts,
            &InterpolateOptions {
                degree: Some(3),
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap();
        let err = fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some([3, 3]),
                net: FitNet::Fixed([4, 4]),
                max_error: None,
                max_net: None,
                fair: None,
                boundaries: FitBoundaries {
                    u0: Some(wiggly),
                    u1: None,
                    v0: None,
                    v1: None,
                },
                parametrization: None,
                parameters: None,
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "model-precondition");
    }

    #[test]
    fn fair_surface_preserves_planar_net_and_boundaries_and_matches_dense() {
        let flat = make_surface(7, |u, v, _, _| 0.3 * u - 0.2 * v + 0.05);
        let out = fair_surface(
            &flat,
            &FairSurfaceOptions::new(Fairing {
                stretch: 0.0,
                bend: 1.0,
                rate: 0.5,
            }),
        )
        .unwrap();
        for (p, q) in out.points.iter().zip(&flat.points) {
            for c in 0..3 {
                assert!((p[c] - q[c]).abs() < 1e-12);
            }
        }

        // Monotonic energy decrease with growing bend weight.
        let bend_only = Fairing {
            stretch: 0.0,
            bend: 1.0,
            rate: 0.0,
        };
        let input9 = crumpled(9);
        let mut prev_e = energy(&input9, bend_only);
        for w in [1e-4, 1e-3, 1e-2, 1e-1, 1.0] {
            let faired = fair_surface(
                &input9,
                &FairSurfaceOptions::new(Fairing {
                    stretch: 0.0,
                    bend: w,
                    rate: 0.0,
                }),
            )
            .unwrap();
            let e = energy(&faired, bend_only);
            assert!(e < prev_e);
            prev_e = e;
        }

        // Byte-identical boundaries by default; free when keep == None.
        let input8 = crumpled(8);
        let kept = fair_surface(
            &input8,
            &FairSurfaceOptions::new(Fairing {
                stretch: 0.0,
                bend: 0.1,
                rate: 0.0,
            }),
        )
        .unwrap();
        for i in 0..8 {
            for j in 0..8 {
                if i == 0 || j == 0 || i == 7 || j == 7 {
                    assert_eq!(kept.point_at(i, j), input8.point_at(i, j));
                }
            }
        }
        let free = fair_surface(
            &input8,
            &FairSurfaceOptions {
                fair: Fairing {
                    stretch: 0.0,
                    bend: 0.1,
                    rate: 0.0,
                },
                keep: FairKeep::None,
            },
        )
        .unwrap();
        assert_ne!(free.point_at(0, 0), input8.point_at(0, 0));

        // Agrees with dense normal equations on a 6x6 net.
        let input6 = crumpled(6);
        let fair_cfg = Fairing {
            stretch: 0.01,
            bend: 0.05,
            rate: 0.002,
        };
        let sparse = fair_surface(&input6, &FairSurfaceOptions::new(fair_cfg)).unwrap();
        let n = 6usize;
        let mut idx = vec![-1isize; n * n];
        let mut unk = 0usize;
        for i in 1..(n - 1) {
            for j in 1..(n - 1) {
                idx[i * n + j] = unk as isize;
                unk += 1;
            }
        }
        let mut a = vec![0.0; unk * unk];
        let mut b = vec![0.0; unk * 3];
        for k in 0..(n * n) {
            let f = idx[k];
            if f < 0 {
                continue;
            }
            let fu = f as usize;
            a[fu * unk + fu] = 1.0 / (unk as f64);
            for c in 0..3 {
                b[3 * fu + c] = input6.points[k][c] / (unk as f64);
            }
        }
        for_each_fairing(3, &input6.knots_u, 3, &input6.knots_v, fair_cfg, |ki, kj, g| {
            let fi = idx[ki];
            if fi < 0 {
                return;
            }
            let fiu = fi as usize;
            let fj = idx[kj];
            if fj >= 0 {
                a[fiu * unk + (fj as usize)] += g;
            } else {
                for c in 0..3 {
                    b[3 * fiu + c] -= g * input6.points[kj][c];
                }
            }
        });
        let dense = solve_multi(&a, &b, unk, 3).unwrap();
        for k in 0..(n * n) {
            let f = idx[k];
            if f < 0 {
                continue;
            }
            let fu = f as usize;
            for c in 0..3 {
                assert!((sparse.points[k][c] - dense[3 * fu + c]).abs() < 1e-10);
            }
        }

        // Equal weights accepted and stripped; varying weights and negative fair rejected.
        let mut equal_w = crumpled(5);
        equal_w.weights = Some(vec![2.5; 25]);
        let eq_out = fair_surface(
            &equal_w,
            &FairSurfaceOptions::new(Fairing {
                stretch: 0.0,
                bend: 0.1,
                rate: 0.0,
            }),
        )
        .unwrap();
        assert!(eq_out.weights.is_none());

        let mut rational = crumpled(5);
        let mut ws = vec![1.0; 25];
        ws[12] = 2.0;
        rational.weights = Some(ws);
        assert_eq!(
            fair_surface(
                &rational,
                &FairSurfaceOptions::new(Fairing {
                    stretch: 0.0,
                    bend: 1.0,
                    rate: 0.0
                })
            )
            .unwrap_err()
            .code,
            "model-precondition"
        );
        assert_eq!(
            fair_surface(
                &crumpled(5),
                &FairSurfaceOptions::new(Fairing {
                    stretch: 0.0,
                    bend: -1.0,
                    rate: 0.0
                })
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
    }
}
