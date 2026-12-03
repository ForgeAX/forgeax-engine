//! NURBS curve and surface construction (Piegl & Tiller Ch. 9-10):
//! dense linear solver, parametrization, knot averaging (Eq. 9.8), global interpolation (A9.1),
//! least-squares approximation (A9.7), skinning/lofting (A10.3), grid interpolation (A9.4),
//! and Gordon curve networks (§10.5).

use crate::ops::bevel_full::BevelError;

use super::algebra::{
    compatible_curves, conform_surface, merge_knots, normalize_curve, transpose_surface,
};
use super::basis::{basis_functions, check_curve, find_span};
use super::eval::{curve_derivatives, curve_point};
use super::types::{
    degenerate_geometry, failed_precondition, fmt_json_f64, fmt_json_slice, invalid_arg,
    ApproximateOptions, H4, InterpolateGridOptions, InterpolateOptions, LoftSurfaceOptions,
    NetworkOptions, NurbsCurve, NurbsSurface, P3, Parametrization,
};

/// Solve `A X = B` (`A` is `n x n` row-major, `B` is `n x m` row-major) by Gaussian elimination
/// with partial pivoting. Returns `model-degenerate` (`{column}`) if a pivot is `< 1e-14`.
pub fn solve_multi(
    a_in: &[f64],
    b_in: &[f64],
    n: usize,
    m: usize,
) -> Result<Vec<f64>, BevelError> {
    if n == 0 || m == 0 {
        return Ok(Vec::new());
    }
    let mut a = a_in[..(n * n)].to_vec();
    let mut b = b_in[..(n * m)].to_vec();
    for col in 0..n {
        let mut pivot = col;
        let mut best = a[col * n + col].abs();
        for r in (col + 1)..n {
            let v = a[r * n + col].abs();
            if v > best {
                best = v;
                pivot = r;
            }
        }
        if !(best >= 1e-14) {
            return Err(degenerate_geometry(
                "the fitting system is non-singular",
                format!("{{\"column\":{col}}}"),
                Some("remove duplicate points or lower the degree"),
            ));
        }
        if pivot != col {
            for c in 0..n {
                a.swap(col * n + c, pivot * n + c);
            }
            for c in 0..m {
                b.swap(col * m + c, pivot * m + c);
            }
        }
        let diag = a[col * n + col];
        for r in (col + 1)..n {
            let f = a[r * n + col] / diag;
            if f == 0.0 {
                continue;
            }
            for c in col..n {
                a[r * n + c] -= f * a[col * n + c];
            }
            for c in 0..m {
                b[r * m + c] -= f * b[col * m + c];
            }
        }
    }
    let mut x = vec![0.0; n * m];
    for r in (0..n).rev() {
        let diag = a[r * n + r];
        for c in 0..m {
            let mut s = b[r * m + c];
            for k in (r + 1)..n {
                s -= a[r * n + k] * x[k * m + c];
            }
            x[r * m + c] = s / diag;
        }
    }
    Ok(x)
}

/// Solve `A X = B` (`A` is `n x n` row-major, `B` is `n x m` row-major with `m = b.len() / n`).
pub fn solve_dense(a: &[f64], b: &[f64], n: usize) -> Result<Vec<f64>, BevelError> {
    if n == 0 {
        return Ok(Vec::new());
    }
    let m = b.len() / n;
    solve_multi(a, b, n, m)
}

fn dist_slice(a: &[f64], b: &[f64]) -> f64 {
    let mut s = 0.0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        let d = x - y;
        s += d * d;
    }
    s.sqrt()
}

/// Parameters in `[0, 1]` for rows of data (each row a point of any dimension).
pub fn parameters_of<T: AsRef<[f64]>>(
    rows: &[T],
    kind: Parametrization,
) -> Result<Vec<f64>, BevelError> {
    let n = rows.len();
    if kind == Parametrization::Uniform {
        return Ok((0..n).map(|i| (i as f64) / ((n - 1) as f64)).collect());
    }
    let mut steps = Vec::with_capacity(n.saturating_sub(1));
    for i in 1..n {
        let d = dist_slice(rows[i].as_ref(), rows[i - 1].as_ref());
        steps.push(match kind {
            Parametrization::Chord => d,
            Parametrization::Centripetal => d.sqrt(),
            Parametrization::Uniform => unreachable!(),
        });
    }
    let total: f64 = steps.iter().sum();
    if !(total > 0.0) {
        return Err(degenerate_geometry(
            "the points are not all coincident",
            "{}".to_string(),
            None,
        ));
    }
    if let Some(pos) = steps.iter().position(|&d| d == 0.0) {
        return Err(degenerate_geometry(
            "consecutive points are distinct",
            format!("{{\"at\":{}}}", pos + 1),
            None,
        ));
    }
    let mut out = Vec::with_capacity(n);
    out.push(0.0);
    let mut acc = 0.0;
    for &step in steps.iter().take(n.saturating_sub(2)) {
        acc += step;
        out.push(acc / total);
    }
    out.push(1.0);
    Ok(out)
}

/// Clamped knot vector by parameter averaging (Piegl & Tiller Eq. 9.8).
pub fn averaged_knots(params: &[f64], p: usize) -> Vec<f64> {
    let n = params.len() - 1;
    let mut knots = vec![0.0; p + 1];
    if n > p {
        for j in 1..=(n - p) {
            let mut s = 0.0;
            for &t in &params[j..(j + p)] {
                s += t;
            }
            knots.push(s / (p as f64));
        }
    }
    knots.resize(knots.len() + p + 1, 1.0);
    knots
}

fn check_parameters(params: &[f64], count: usize) -> Result<(), BevelError> {
    if params.len() != count
        || !params.iter().all(|v| v.is_finite())
        || params[0] != 0.0
        || params[count - 1] != 1.0
    {
        return Err(invalid_arg(
            "parameters has one value per point, from 0 to 1",
            format!("{{\"parameters\":{}}}", params.len()),
        ));
    }
    for i in 1..count {
        if params[i] <= params[i - 1] {
            return Err(invalid_arg(
                "parameters increase strictly",
                format!("{{\"at\":{i}}}"),
            ));
        }
    }
    Ok(())
}

fn interpolate_rows<T: AsRef<[f64]>>(
    rows: &[T],
    p: usize,
    params: &[f64],
    knots: &[f64],
) -> Result<Vec<f64>, BevelError> {
    let n = rows.len();
    let dim = rows[0].as_ref().len();
    let mut a = vec![0.0; n * n];
    let mut b = vec![0.0; n * dim];
    for (k, row) in rows.iter().enumerate() {
        let t = params[k];
        let span = find_span(n, p, t, knots);
        let bf = basis_functions(span, t, p, knots);
        let start = span - p;
        for (j, &val) in bf.iter().enumerate() {
            a[k * n + start + j] = val;
        }
        let r_slice = row.as_ref();
        b[(k * dim)..((k + 1) * dim)].copy_from_slice(&r_slice[..dim]);
    }
    solve_multi(&a, &b, n, dim)
}

fn resolve_fit(
    points: &[P3],
    degree_opt: Option<usize>,
    parametrization: Option<Parametrization>,
    parameters: Option<&[f64]>,
) -> Result<(usize, Vec<f64>), BevelError> {
    if points.len() < 2 {
        return Err(invalid_arg(
            "a fit has at least 2 points",
            format!("{{\"count\":{}}}", points.len()),
        ));
    }
    for &p in points {
        if !p.iter().all(|v| v.is_finite()) {
            return Err(invalid_arg(
                "fit points are finite",
                format!("{{\"point\":{}}}", fmt_json_slice(&p)),
            ));
        }
    }
    let degree = degree_opt.unwrap_or(3);
    if degree < 1 {
        return Err(invalid_arg(
            "degree is an integer >= 1",
            format!("{{\"degree\":{degree}}}"),
        ));
    }
    let p = degree.min(points.len() - 1);
    if let Some(params) = parameters {
        check_parameters(params, points.len())?;
        return Ok((p, params.to_vec()));
    }
    let params = parameters_of(points, parametrization.unwrap_or(Parametrization::Centripetal))?;
    Ok((p, params))
}

/// Global B-spline curve interpolation through `points` (Piegl & Tiller A9.1), domain `[0, 1]`.
pub fn interpolate(points: &[P3], options: &InterpolateOptions) -> Result<NurbsCurve, BevelError> {
    let (p, params) = resolve_fit(
        points,
        options.degree,
        options.parametrization,
        options.parameters.as_deref(),
    )?;
    let knots = averaged_knots(&params, p);
    let c = interpolate_rows(points, p, &params, &knots)?;
    let mut ctrl = Vec::with_capacity(points.len());
    for i in 0..points.len() {
        ctrl.push([c[3 * i], c[3 * i + 1], c[3 * i + 2]]);
    }
    Ok(NurbsCurve {
        degree: p,
        points: ctrl,
        weights: None,
        knots,
    })
}

/// Least-squares curve approximation with `options.control_points` control points and pinned
/// endpoints (Piegl & Tiller A9.7), domain `[0, 1]`.
pub fn approximate(points: &[P3], options: &ApproximateOptions) -> Result<NurbsCurve, BevelError> {
    let (p, params) = resolve_fit(
        points,
        options.degree,
        options.parametrization,
        options.parameters.as_deref(),
    )?;
    let m = points.len() - 1;
    let count = options.control_points;
    if count < p + 1 || count > points.len() {
        return Err(invalid_arg(
            "controlPoints is an integer in [degree + 1, point count]",
            format!("{{\"controlPoints\":{count}}}"),
        ));
    }
    if count == points.len() {
        return interpolate(
            points,
            &InterpolateOptions {
                degree: options.degree,
                parametrization: options.parametrization,
                parameters: Some(params),
            },
        );
    }
    let n = count - 1;
    let d = ((m + 1) as f64) / ((n - p + 1) as f64);
    let mut knots = vec![0.0; p + 1];
    for j in 1..=(n - p) {
        let jd = (j as f64) * d;
        let i = jd.floor() as usize;
        let alpha = jd - (i as f64);
        knots.push((1.0 - alpha) * params[i - 1] + alpha * params[i]);
    }
    knots.resize(knots.len() + p + 1, 1.0);
    fit_knots(points, &params, p, &knots)
}

/// Least-squares fit on a caller-provided clamped knot vector with endpoints interpolated.
pub fn fit_knots(
    points: &[P3],
    params: &[f64],
    p: usize,
    knots: &[f64],
) -> Result<NurbsCurve, BevelError> {
    let m = points.len() - 1;
    let count = knots.len() - p - 1;
    let n = count - 1;
    let inner = n - 1;
    let p0 = points[0];
    let pn = points[m];

    let mut nrows: Vec<Vec<f64>> = Vec::with_capacity(m.saturating_sub(1));
    let mut rhs: Vec<P3> = Vec::with_capacity(m.saturating_sub(1));
    for k in 1..m {
        let t = params[k];
        let span = find_span(count, p, t, knots);
        let bf = basis_functions(span, t, p, knots);
        let mut row = vec![0.0; count];
        let start = span - p;
        for (j, &val) in bf.iter().enumerate() {
            row[start + j] = val;
        }
        let q = points[k];
        rhs.push([
            q[0] - row[0] * p0[0] - row[n] * pn[0],
            q[1] - row[0] * p0[1] - row[n] * pn[1],
            q[2] - row[0] * p0[2] - row[n] * pn[2],
        ]);
        nrows.push(row);
    }

    let mut a = vec![0.0; inner * inner];
    let mut b = vec![0.0; inner * 3];
    for (k, row) in nrows.iter().enumerate() {
        let rk = rhs[k];
        for i in 1..n {
            let ni = row[i];
            if ni == 0.0 {
                continue;
            }
            for j in 1..n {
                a[(i - 1) * inner + (j - 1)] += ni * row[j];
            }
            for c in 0..3 {
                b[(i - 1) * 3 + c] += ni * rk[c];
            }
        }
    }
    let x = if inner == 0 {
        Vec::new()
    } else {
        solve_multi(&a, &b, inner, 3)?
    };
    let mut control = Vec::with_capacity(count);
    control.push(p0);
    for i in 0..inner {
        control.push([x[3 * i], x[3 * i + 1], x[3 * i + 2]]);
    }
    control.push(pn);
    Ok(NurbsCurve {
        degree: p,
        points: control,
        weights: None,
        knots: knots.to_vec(),
    })
}

/// Skinned/lofted surface through section curves (Piegl & Tiller A10.3).
///
/// `u` runs along the sections and `v` runs across them; section `k` is the isoparm `v = params[k]`.
pub fn loft_surface(
    curves: &[NurbsCurve],
    options: &LoftSurfaceOptions,
) -> Result<NurbsSurface, BevelError> {
    if curves.len() < 2 {
        return Err(invalid_arg(
            "a loft has at least 2 sections",
            format!("{{\"count\":{}}}", curves.len()),
        ));
    }
    for curve in curves {
        check_curve(curve)?;
    }
    let sections = compatible_curves(curves);
    let first = &sections[0];
    let nu = first.points.len();
    let hs: Vec<Vec<H4>> = sections.iter().map(NurbsCurve::to_homogeneous).collect();

    let requested_deg = options.degree.unwrap_or(3);
    let q = requested_deg.min(curves.len() - 1);
    if q < 1 {
        let detail = match options.degree {
            Some(d) => format!("{{\"degree\":{d}}}"),
            None => "{}".to_string(),
        };
        return Err(invalid_arg("degree is an integer >= 1", detail));
    }

    let params = if let Some(explicit) = options.parameters.as_deref() {
        check_parameters(explicit, curves.len())?;
        explicit.to_vec()
    } else {
        let mut sums = vec![0.0; curves.len()];
        let mut columns = 0usize;
        let kind = options.parametrization.unwrap_or(Parametrization::Chord);
        for i in 0..nu {
            let column: Vec<P3> = hs
                .iter()
                .map(|h| {
                    let pt = h[i];
                    [pt[0] / pt[3], pt[1] / pt[3], pt[2] / pt[3]]
                })
                .collect();
            let Ok(local) = parameters_of(&column, kind) else {
                continue;
            };
            columns += 1;
            for (k, &v) in local.iter().enumerate() {
                sums[k] += v;
            }
        }
        if columns == 0 {
            return Err(degenerate_geometry(
                "the sections are distinct",
                "{}".to_string(),
                None,
            ));
        }
        let mut p_vec: Vec<f64> = sums.into_iter().map(|s| s / (columns as f64)).collect();
        p_vec[0] = 0.0;
        let last = p_vec.len() - 1;
        p_vec[last] = 1.0;
        p_vec
    };

    let knots_v = averaged_knots(&params, q);
    let nv = curves.len();
    let mut out = vec![[0.0; 4]; nu * nv];
    for i in 0..nu {
        let rows: Vec<H4> = hs.iter().map(|h| h[i]).collect();
        let control = interpolate_rows(&rows, q, &params, &knots_v)?;
        for j in 0..nv {
            out[i * nv + j] = [
                control[4 * j],
                control[4 * j + 1],
                control[4 * j + 2],
                control[4 * j + 3],
            ];
        }
    }
    Ok(NurbsSurface::from_homogeneous(
        first.degree,
        q,
        nu,
        nv,
        &out,
        first.knots.clone(),
        knots_v,
    ))
}

/// Global surface interpolation through a rectangular point grid `rows[i][j]` (Piegl & Tiller A9.4).
pub fn interpolate_grid<T: AsRef<[P3]>>(
    rows: &[T],
    options: &InterpolateGridOptions,
) -> Result<NurbsSurface, BevelError> {
    let nv = rows.first().map_or(0, |r| r.as_ref().len());
    if rows.len() < 2 || nv < 2 || rows.iter().any(|r| r.as_ref().len() != nv) {
        return Err(invalid_arg(
            "a grid has at least 2 x 2 points in equal rows",
            format!("{{\"rows\":{}}}", rows.len()),
        ));
    }
    let kind = options.parametrization.unwrap_or(Parametrization::Centripetal);
    let mut sums = vec![0.0; nv];
    for row in rows {
        let local = parameters_of(row.as_ref(), kind)?;
        for (j, &v) in local.iter().enumerate() {
            sums[j] += v;
        }
    }
    let mut params: Vec<f64> = sums
        .into_iter()
        .map(|s| s / (rows.len() as f64))
        .collect();
    params[0] = 0.0;
    params[nv - 1] = 1.0;

    let mut curves = Vec::with_capacity(rows.len());
    for row in rows {
        let c = interpolate(
            row.as_ref(),
            &InterpolateOptions {
                degree: Some(options.degree_v.unwrap_or(3)),
                parametrization: None,
                parameters: Some(params.clone()),
            },
        )?;
        curves.push(c);
    }
    let lofted = loft_surface(
        &curves,
        &LoftSurfaceOptions {
            degree: Some(options.degree_u.unwrap_or(3)),
            parametrization: Some(kind),
            parameters: None,
        },
    )?;
    Ok(transpose_surface(&lofted))
}

#[inline]
fn dot3(a: P3, b: P3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn dist3(a: P3, b: P3) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

/// Closest approach of two normalized `[0, 1]` curves (64x64 grid + 50-iteration Newton).
fn intersect_curves(a: &NurbsCurve, b: &NurbsCurve) -> (f64, f64, f64) {
    const N: usize = 64;
    let pa: Vec<P3> = (0..=N)
        .map(|i| curve_point(a, (i as f64) / (N as f64)))
        .collect();
    let pb: Vec<P3> = (0..=N)
        .map(|j| curve_point(b, (j as f64) / (N as f64)))
        .collect();
    let mut s = 0.0;
    let mut t = 0.0;
    let mut best_d = f64::INFINITY;
    for (i, &pi) in pa.iter().enumerate() {
        for (j, &pj) in pb.iter().enumerate() {
            let d = dist3(pi, pj);
            if d < best_d {
                best_d = d;
                s = (i as f64) / (N as f64);
                t = (j as f64) / (N as f64);
            }
        }
    }
    for _ in 0..50 {
        let da = curve_derivatives(a, s, 2);
        let db = curve_derivatives(b, t, 2);
        let r = [
            da[0][0] - db[0][0],
            da[0][1] - db[0][1],
            da[0][2] - db[0][2],
        ];
        let g0 = dot3(r, da[1]);
        let g1 = -dot3(r, db[1]);
        let h00 = dot3(da[1], da[1]) + dot3(r, da[2]);
        let h11 = dot3(db[1], db[1]) - dot3(r, db[2]);
        let h01 = -dot3(da[1], db[1]);
        let det = h00 * h11 - h01 * h01;
        if det == 0.0 || !det.is_finite() {
            break;
        }
        let ds = (h11 * g0 - h01 * g1) / det;
        let dt = (h00 * g1 - h01 * g0) / det;
        let ns = (s - ds).clamp(0.0, 1.0);
        let nt = (t - dt).clamp(0.0, 1.0);
        let done = (ns - s).abs() < 1e-15 && (nt - t).abs() < 1e-15;
        s = ns;
        t = nt;
        if done {
            break;
        }
    }
    (s, t, dist3(curve_point(a, s), curve_point(b, t)))
}

/// Gordon surface through a curve network (Piegl & Tiller §10.5):
/// `skin(u) + skin(v) - tensor_grid`.
pub fn network_surface(
    u_curves: &[NurbsCurve],
    v_curves: &[NurbsCurve],
    options: &NetworkOptions,
) -> Result<NurbsSurface, BevelError> {
    if u_curves.len() < 2 || v_curves.len() < 2 {
        return Err(invalid_arg(
            "a network has at least 2 curves in each direction",
            format!("{{\"u\":{},\"v\":{}}}", u_curves.len(), v_curves.len()),
        ));
    }
    for curve in u_curves.iter().chain(v_curves.iter()) {
        check_curve(curve)?;
    }
    let us: Vec<NurbsCurve> = u_curves.iter().map(normalize_curve).collect();
    let vs: Vec<NurbsCurve> = v_curves.iter().map(normalize_curve).collect();

    let tol = options.tolerance.unwrap_or(1e-6);
    let mut on_u = vec![vec![0.0; vs.len()]; us.len()];
    let mut on_v = vec![vec![0.0; us.len()]; vs.len()];
    let mut grid = vec![vec![[0.0; 3]; us.len()]; vs.len()];

    let snap = |t: f64| {
        if t < 1e-7 {
            0.0
        } else if t > 1.0 - 1e-7 {
            1.0
        } else {
            t
        }
    };

    for (k, cu) in us.iter().enumerate() {
        for (l, cv) in vs.iter().enumerate() {
            let (s, t, d) = intersect_curves(cu, cv);
            if d > tol {
                return Err(failed_precondition(
                    "every u-curve meets every v-curve",
                    format!(
                        "{{\"u\":{k},\"v\":{l},\"distance\":{}}}",
                        fmt_json_f64(d)
                    ),
                    Some("adjust the curves so they cross, or raise tolerance"),
                ));
            }
            on_u[k][l] = snap(s);
            on_v[l][k] = snap(t);
            grid[l][k] = curve_point(cu, s);
        }
    }

    let sorted_check = |rows: &[Vec<f64>]| -> bool {
        rows.iter()
            .all(|r| r.windows(2).all(|w| w[1] > w[0] + 1e-6))
    };
    if !sorted_check(&on_u) || !sorted_check(&on_v) {
        return Err(failed_precondition(
            "network curves cross in a consistent order",
            "{}".to_string(),
            Some("order uCurves and vCurves along the directions they span"),
        ));
    }

    let average = |rows: &[Vec<f64>]| -> Vec<f64> {
        let len = rows[0].len();
        let count = rows.len() as f64;
        let mean: Vec<f64> = (0..len)
            .map(|i| rows.iter().map(|r| r[i]).sum::<f64>() / count)
            .collect();
        let a = mean[0];
        let b = mean[len - 1];
        mean.iter()
            .enumerate()
            .map(|(i, &t)| {
                if i == 0 {
                    0.0
                } else if i == len - 1 {
                    1.0
                } else {
                    (t - a) / (b - a)
                }
            })
            .collect()
    };

    let u_bar = average(&on_u);
    let v_bar = average(&on_v);
    let degree = options.degree.unwrap_or(3);
    let per = options.samples.unwrap_or(32).max(1);

    let refit =
        |curve: &NurbsCurve, local: &[f64], common: &[f64]| -> Result<NurbsCurve, BevelError> {
            let mut params = Vec::new();
            let mut samples = Vec::new();
            for a in 0..(common.len() - 1) {
                let c0 = common[a];
                let c1 = common[a + 1];
                let l0 = local[a];
                let l1 = local[a + 1];
                for s_idx in 0..per {
                    let f = (s_idx as f64) / (per as f64);
                    params.push(c0 + (c1 - c0) * f);
                    samples.push(curve_point(curve, l0 + (l1 - l0) * f));
                }
            }
            params.push(1.0);
            samples.push(curve_point(curve, local[local.len() - 1]));
            interpolate(
                &samples,
                &InterpolateOptions {
                    degree: Some(degree),
                    parametrization: None,
                    parameters: Some(params),
                },
            )
        };

    let mut fit_u = Vec::with_capacity(us.len());
    for (k, c) in us.iter().enumerate() {
        fit_u.push(refit(c, &on_u[k], &u_bar)?);
    }
    let mut fit_v = Vec::with_capacity(vs.len());
    for (l, c) in vs.iter().enumerate() {
        fit_v.push(refit(c, &on_v[l], &v_bar)?);
    }

    let skin_u = loft_surface(
        &fit_u,
        &LoftSurfaceOptions {
            degree: Some(degree),
            parametrization: None,
            parameters: Some(v_bar.clone()),
        },
    )?;
    let skin_v_t = loft_surface(
        &fit_v,
        &LoftSurfaceOptions {
            degree: Some(degree),
            parametrization: None,
            parameters: Some(u_bar.clone()),
        },
    )?;
    let skin_v = transpose_surface(&skin_v_t);

    let mut columns = Vec::with_capacity(u_bar.len());
    for row in &grid {
        columns.push(interpolate(
            row,
            &InterpolateOptions {
                degree: Some(degree),
                parametrization: None,
                parameters: Some(v_bar.clone()),
            },
        )?);
    }
    let tensor_t = loft_surface(
        &columns,
        &LoftSurfaceOptions {
            degree: Some(degree),
            parametrization: None,
            parameters: Some(u_bar),
        },
    )?;
    let tensor = transpose_surface(&tensor_t);

    let p = skin_u
        .degree_u
        .max(skin_v.degree_u)
        .max(tensor.degree_u);
    let q = skin_u
        .degree_v
        .max(skin_v.degree_v)
        .max(tensor.degree_v);

    let lifted = [
        conform_surface(&skin_u, p, q, None, None),
        conform_surface(&skin_v, p, q, None, None),
        conform_surface(&tensor, p, q, None, None),
    ];
    let u_knots = merge_knots(&[
        lifted[0].knots_u.as_slice(),
        lifted[1].knots_u.as_slice(),
        lifted[2].knots_u.as_slice(),
    ]);
    let v_knots = merge_knots(&[
        lifted[0].knots_v.as_slice(),
        lifted[1].knots_v.as_slice(),
        lifted[2].knots_v.as_slice(),
    ]);

    let a_h = conform_surface(&lifted[0], p, q, Some(&u_knots), Some(&v_knots)).to_homogeneous();
    let b_h = conform_surface(&lifted[1], p, q, Some(&u_knots), Some(&v_knots)).to_homogeneous();
    let c_h = conform_surface(&lifted[2], p, q, Some(&u_knots), Some(&v_knots)).to_homogeneous();

    let mut out = Vec::with_capacity(a_h.len());
    for i in 0..a_h.len() {
        out.push([
            a_h[i][0] + b_h[i][0] - c_h[i][0],
            a_h[i][1] + b_h[i][1] - c_h[i][1],
            a_h[i][2] + b_h[i][2] - c_h[i][2],
            a_h[i][3] + b_h[i][3] - c_h[i][3],
        ]);
    }
    let nu = u_knots.len() - p - 1;
    let nv = v_knots.len() - q - 1;
    Ok(NurbsSurface::from_homogeneous(
        p, q, nu, nv, &out, u_knots, v_knots,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dmath::sin;
    use crate::nurbs::algebra::elevate_curve;
    use crate::nurbs::basis::check_surface;
    use crate::nurbs::eval::{
        surface_closest, surface_derivatives, surface_point, DEFAULT_LOCATOR_SAMPLES,
    };

    fn sample_ts(n: usize) -> Vec<f64> {
        (0..=n).map(|i| (i as f64) / (n as f64)).collect()
    }

    fn paraboloid(x: f64, y: f64) -> P3 {
        [x, y, 0.5 * (x * x + y * y)]
    }

    #[test]
    fn solve_dense_handles_regular_and_singular_systems() {
        let a = [2.0, 1.0, 1.0, 3.0];
        let b = [5.0, 10.0];
        let x = solve_dense(&a, &b, 2).unwrap();
        assert!((x[0] - 1.0).abs() < 1e-13);
        assert!((x[1] - 3.0).abs() < 1e-13);

        let singular = [1.0, 2.0, 2.0, 4.0];
        let err = solve_dense(&singular, &[3.0, 6.0], 2).unwrap_err();
        assert_eq!(err.code, "model-degenerate");
        assert!(err.detail_json.contains("\"column\":1"));
    }

    #[test]
    fn interpolate_derivatives_match_central_differences() {
        let curve = interpolate(
            &[
                [0.0, 0.0, 0.0],
                [1.0, 2.0, 0.0],
                [3.0, 3.0, 1.0],
                [4.0, 1.0, 2.0],
                [6.0, 0.0, 1.0],
            ],
            &InterpolateOptions::default(),
        )
        .unwrap();
        let h = 1e-5;
        for t in [0.13, 0.5, 0.77] {
            let ders = curve_derivatives(&curve, t, 2);
            let a = curve_point(&curve, t - h);
            let b = curve_point(&curve, t + h);
            let c = curve_point(&curve, t);
            for k in 0..3 {
                let fd1 = (b[k] - a[k]) / (2.0 * h);
                let fd2 = (b[k] - 2.0 * c[k] + a[k]) / (h * h);
                assert!((ders[1][k] - fd1).abs() < 1e-4);
                assert!((ders[2][k] - fd2).abs() < 1e-1);
            }
        }
    }

    #[test]
    fn interpolate_and_approximate_with_fixed_ends_and_duplicate_rejection() {
        let points: Vec<P3> = sample_ts(20)
            .into_iter()
            .map(|t| [t * 4.0, sin(t * 3.0), t * t])
            .collect();
        let exact = interpolate(
            &points,
            &InterpolateOptions {
                parametrization: Some(Parametrization::Chord),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(exact.points.len(), 21);

        let fit = approximate(
            &points,
            &ApproximateOptions {
                degree: None,
                parametrization: None,
                parameters: None,
                control_points: 8,
            },
        )
        .unwrap();
        assert_eq!(fit.points[0], points[0]);
        assert_eq!(fit.points[7], points[20]);

        let ts = sample_ts(400);
        let mut worst = 0.0_f64;
        for &p in &points {
            let mut best = f64::INFINITY;
            for &t in &ts {
                best = best.min(dist3(curve_point(&fit, t), p));
            }
            worst = worst.max(best);
        }
        assert!(worst < 0.01);

        let dup = interpolate(
            &[[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
            &InterpolateOptions::default(),
        );
        assert_eq!(dup.unwrap_err().code, "model-degenerate");
    }

    #[test]
    fn interpolate_grid_and_partial_derivatives() {
        let xs = sample_ts(6);
        let ys = sample_ts(6);
        let grid: Vec<Vec<P3>> = xs
            .iter()
            .map(|&x| ys.iter().map(|&y| paraboloid(x, y)).collect())
            .collect();
        let s = interpolate_grid(&grid, &InterpolateGridOptions::default()).unwrap();
        assert!(check_surface(&s).is_ok());
        assert!(dist3(surface_point(&s, 0.0, 0.0), [0.0, 0.0, 0.0]) < 1e-12);
        assert!(dist3(surface_point(&s, 1.0, 1.0), [1.0, 1.0, 1.0]) < 1e-12);

        let h = 1e-5;
        let d = surface_derivatives(&s, 0.4, 0.6, 2);
        let su = d[1][0];
        let a = surface_point(&s, 0.4 - h, 0.6);
        let b = surface_point(&s, 0.4 + h, 0.6);
        for k in 0..3 {
            assert!((su[k] - (b[k] - a[k]) / (2.0 * h)).abs() < 1e-4);
        }
    }

    #[test]
    fn loft_sections_are_exact_isoparms() {
        let mut sections = Vec::new();
        for z in [0.0, 0.4, 1.0, 1.5] {
            let pts: Vec<P3> = sample_ts(5)
                .into_iter()
                .map(|t| [t, 0.3 * sin(3.0 * t + z), z])
                .collect();
            sections.push(
                interpolate(
                    &pts,
                    &InterpolateOptions {
                        degree: Some(3),
                        ..Default::default()
                    },
                )
                .unwrap(),
            );
        }
        sections[1] = elevate_curve(&sections[1], 1);
        let vs = [0.0, 0.3, 0.7, 1.0];
        let s = loft_surface(
            &sections,
            &LoftSurfaceOptions {
                parameters: Some(vs.to_vec()),
                ..Default::default()
            },
        )
        .unwrap();
        for (k, &v) in vs.iter().enumerate() {
            for u in sample_ts(9) {
                assert!(dist3(surface_point(&s, u, v), curve_point(&sections[k], u)) < 1e-9);
            }
        }
    }

    #[test]
    fn gordon_network_surface_and_non_crossing_precondition() {
        let along = |fixed: f64, is_u: bool| -> NurbsCurve {
            let pts: Vec<P3> = sample_ts(8)
                .into_iter()
                .map(|t| {
                    if is_u {
                        paraboloid(t, fixed)
                    } else {
                        paraboloid(fixed, t)
                    }
                })
                .collect();
            interpolate(&pts, &InterpolateOptions::default()).unwrap()
        };
        let u_curves: Vec<NurbsCurve> = [0.0, 0.5, 1.0].iter().map(|&y| along(y, true)).collect();
        let v_curves: Vec<NurbsCurve> = [0.0, 0.3, 1.0].iter().map(|&x| along(x, false)).collect();
        let s = network_surface(&u_curves, &v_curves, &NetworkOptions::default()).unwrap();

        for curve in u_curves.iter().chain(v_curves.iter()) {
            for t in sample_ts(10) {
                let target = curve_point(curve, t);
                assert!(surface_closest(&s, target, DEFAULT_LOCATOR_SAMPLES).distance < 1e-6);
            }
        }
        let mid = surface_point(&s, 0.5, 0.25);
        assert!((mid[2] - 0.5 * (mid[0] * mid[0] + mid[1] * mid[1])).abs() < 5e-3);

        let disjoint = interpolate(
            &[[5.0, 5.0, 5.0], [6.0, 6.0, 6.0]],
            &InterpolateOptions::default(),
        )
        .unwrap();
        let err = network_surface(
            &[u_curves[0].clone(), u_curves[1].clone()],
            &[disjoint, v_curves[0].clone()],
            &NetworkOptions::default(),
        )
        .unwrap_err();
        assert_eq!(err.code, "model-precondition");

        // Reversed v_curves order violates monotonic crossing order -> model-precondition
        let reversed_v = vec![v_curves[2].clone(), v_curves[1].clone(), v_curves[0].clone()];
        let order_err =
            network_surface(&u_curves, &reversed_v, &NetworkOptions::default()).unwrap_err();
        assert_eq!(order_err.code, "model-precondition");
    }
}
