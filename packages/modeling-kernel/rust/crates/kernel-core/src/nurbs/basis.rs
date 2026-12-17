//! NURBS validation, parameter domains, and B-spline basis algorithms (Piegl & Tiller A2.1-A2.3).

use crate::ops::bevel_full::BevelError;

use super::types::{fmt_json_f64, fmt_json_slice, invalid_arg, NurbsCurve, NurbsSurface, P3};

/// Validate a knot vector against control-point `count` and `degree`.
pub fn check_knots(
    name: &str,
    knots: &[f64],
    count: usize,
    degree: usize,
) -> Result<(), BevelError> {
    if degree < 1 {
        return Err(invalid_arg(
            format!("{name} degree is an integer >= 1"),
            format!("{{\"degree\":{degree}}}"),
        ));
    }
    if count < degree + 1 {
        return Err(invalid_arg(
            format!("{name} has at least degree + 1 control points"),
            format!("{{\"count\":{count},\"degree\":{degree}}}"),
        ));
    }
    if knots.len() != count + degree + 1 || !knots.iter().all(|v| v.is_finite()) {
        return Err(invalid_arg(
            format!("{name} has {} finite knots", count + degree + 1),
            format!("{{\"knots\":{}}}", knots.len()),
        ));
    }
    for i in 1..knots.len() {
        if knots[i] < knots[i - 1] {
            return Err(invalid_arg(
                format!("{name} knots are non-decreasing"),
                format!("{{\"at\":{i}}}"),
            ));
        }
    }
    if knots[count] <= knots[degree] {
        return Err(invalid_arg(
            format!("{name} has a non-empty parameter domain"),
            "{}".to_string(),
        ));
    }
    for i in (degree + 1)..count {
        let mut m = 1;
        while i + m < count && knots[i + m] == knots[i] {
            m += 1;
        }
        if m > degree {
            return Err(invalid_arg(
                format!("{name} interior knots have multiplicity <= degree"),
                format!("{{\"at\":{i}}}"),
            ));
        }
    }
    Ok(())
}

fn check_point(name: &str, p: P3, w: f64) -> Result<(), BevelError> {
    if !p.iter().all(|v| v.is_finite()) {
        return Err(invalid_arg(
            format!("{name} points are finite [x, y, z]"),
            format!("{{\"point\":{}}}", fmt_json_slice(&p)),
        ));
    }
    if !w.is_finite() || w <= 0.0 {
        return Err(invalid_arg(
            format!("{name} weights are finite and > 0"),
            format!("{{\"weight\":{}}}", fmt_json_f64(w)),
        ));
    }
    Ok(())
}

/// Validate a NURBS curve's degree, knots, control points, and optional weights.
pub fn check_curve(curve: &NurbsCurve) -> Result<(), BevelError> {
    let n = curve.points.len();
    check_knots("curve", &curve.knots, n, curve.degree)?;
    if let Some(ws) = &curve.weights {
        if ws.len() != n {
            return Err(invalid_arg(
                "curve has one weight per point",
                format!("{{\"weights\":{}}}", ws.len()),
            ));
        }
    }
    for (i, &p) in curve.points.iter().enumerate() {
        let w = curve.weights.as_ref().map_or(1.0, |ws| ws[i]);
        check_point("curve", p, w)?;
    }
    Ok(())
}

/// Validate a NURBS surface's dimensions, degrees, knots, control points, and optional weights.
pub fn check_surface(s: &NurbsSurface) -> Result<(), BevelError> {
    if s.points.len() != s.nu.saturating_mul(s.nv) {
        return Err(invalid_arg(
            "surface control rows have equal length",
            "{}".to_string(),
        ));
    }
    check_knots("surface u", &s.knots_u, s.nu, s.degree_u)?;
    check_knots("surface v", &s.knots_v, s.nv, s.degree_v)?;
    if let Some(ws) = &s.weights {
        if ws.len() != s.nu * s.nv {
            return Err(invalid_arg(
                "surface has one weight per control point",
                "{}".to_string(),
            ));
        }
    }
    for i in 0..s.nu {
        for j in 0..s.nv {
            let idx = i * s.nv + j;
            let w = s.weights.as_ref().map_or(1.0, |ws| ws[idx]);
            check_point("surface", s.points[idx], w)?;
        }
    }
    Ok(())
}

/// Parameter domain `[knots[degree], knots[points.len()]]` of a curve.
#[inline]
pub fn domain(curve: &NurbsCurve) -> (f64, f64) {
    (curve.knots[curve.degree], curve.knots[curve.points.len()])
}

/// Parameter domain `((u0, u1), (v0, v1))` of a surface.
#[inline]
pub fn surface_domain(s: &NurbsSurface) -> ((f64, f64), (f64, f64)) {
    (
        (s.knots_u[s.degree_u], s.knots_u[s.nu]),
        (s.knots_v[s.degree_v], s.knots_v[s.nv]),
    )
}

/// Knot span index of `u` (Piegl & Tiller A2.1); `n` is the control point count.
pub fn find_span(n: usize, p: usize, u: f64, knots: &[f64]) -> usize {
    if u >= knots[n] {
        let mut span = n - 1;
        while span > p && knots[span] == knots[span + 1] {
            span -= 1;
        }
        return span;
    }
    if u <= knots[p] {
        return p;
    }
    let mut low = p;
    let mut high = n;
    let mut mid = (low + high) >> 1;
    while u < knots[mid] || u >= knots[mid + 1] {
        if u < knots[mid] {
            high = mid;
        } else {
            low = mid;
        }
        mid = (low + high) >> 1;
    }
    mid
}

/// Non-zero B-spline basis functions `N[span-p..=span]` at `u` (Piegl & Tiller A2.2).
pub fn basis_functions(span: usize, u: f64, p: usize, knots: &[f64]) -> Vec<f64> {
    let mut n = vec![0.0; p + 1];
    let mut left = vec![0.0; p + 1];
    let mut right = vec![0.0; p + 1];
    n[0] = 1.0;
    for j in 1..=p {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
        let mut saved = 0.0;
        for r in 0..j {
            let temp = n[r] / (right[r + 1] + left[j - r]);
            n[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        n[j] = saved;
    }
    n
}

/// B-spline basis functions and their derivatives up to order `k`: `ders[d][j]` (Piegl & Tiller A2.3).
pub fn basis_derivatives(
    span: usize,
    u: f64,
    p: usize,
    k: usize,
    knots: &[f64],
) -> Vec<Vec<f64>> {
    if k == 0 {
        return vec![basis_functions(span, u, p, knots)];
    }
    let mut ndu = vec![vec![0.0; p + 1]; p + 1];
    let mut left = vec![0.0; p + 1];
    let mut right = vec![0.0; p + 1];
    ndu[0][0] = 1.0;
    for j in 1..=p {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
        let mut saved = 0.0;
        for r in 0..j {
            ndu[j][r] = right[r + 1] + left[j - r];
            let temp = ndu[r][j - 1] / ndu[j][r];
            ndu[r][j] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        ndu[j][j] = saved;
    }
    let mut ders = vec![vec![0.0; p + 1]; k + 1];
    for j in 0..=p {
        ders[0][j] = ndu[j][p];
    }
    let k_max = k.min(p);
    let mut a = [vec![0.0; p + 1], vec![0.0; p + 1]];
    for r in 0..=p {
        let mut s1 = 0usize;
        let mut s2 = 1usize;
        a[0][0] = 1.0;
        for ord in 1..=k_max {
            let mut d = 0.0;
            let rk = r as isize - ord as isize;
            let pk = p - ord;
            if r >= ord {
                let rku = rk as usize;
                a[s2][0] = a[s1][0] / ndu[pk + 1][rku];
                d = a[s2][0] * ndu[rku][pk];
            }
            let j1: isize = if rk >= -1 { 1 } else { -rk };
            let j2: isize = if (r as isize) - 1 <= pk as isize {
                ord as isize - 1
            } else {
                p as isize - r as isize
            };
            let mut j = j1;
            while j <= j2 {
                let ju = j as usize;
                let idx = (rk + j) as usize;
                a[s2][ju] = (a[s1][ju] - a[s1][ju - 1]) / ndu[pk + 1][idx];
                d += a[s2][ju] * ndu[idx][pk];
                j += 1;
            }
            if r <= pk {
                a[s2][ord] = -a[s1][ord - 1] / ndu[pk + 1][r];
                d += a[s2][ord] * ndu[r][pk];
            }
            ders[ord][r] = d;
            std::mem::swap(&mut s1, &mut s2);
        }
    }
    let mut factor = p as f64;
    for ord in 1..=k_max {
        for j in 0..=p {
            ders[ord][j] *= factor;
        }
        factor *= (p - ord) as f64;
    }
    ders
}

/// Binomial coefficient `C(n, k)` in `f64`.
pub fn binomial(n: usize, k: usize) -> f64 {
    if k > n {
        return 0.0;
    }
    let mut out = 1.0;
    for i in 1..=k {
        out = (out * (n - k + i) as f64) / (i as f64);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basis_partition_of_unity_and_derivatives_sum_to_zero() {
        let knots = [0.0, 0.0, 0.0, 0.0, 0.3, 0.7, 1.0, 1.0, 1.0, 1.0];
        let p = 3;
        let n = knots.len() - p - 1;
        for step in 0..=20 {
            let u = step as f64 / 20.0;
            let span = find_span(n, p, u, &knots);
            let bf = basis_functions(span, u, p, &knots);
            let sum: f64 = bf.iter().sum();
            assert!((sum - 1.0).abs() < 1e-14, "u={u} sum={sum}");

            let ders = basis_derivatives(span, u, p, 3, &knots);
            for j in 0..=p {
                assert!((ders[0][j] - bf[j]).abs() < 1e-14);
            }
            for ord in 1..=3 {
                let dsum: f64 = ders[ord].iter().sum();
                assert!(dsum.abs() < 1e-11, "u={u} ord={ord} dsum={dsum}");
            }
        }
    }

    #[test]
    fn basis_derivatives_above_degree_are_zero() {
        let knots = [0.0, 0.0, 0.0, 1.0, 1.0, 1.0];
        let ders = basis_derivatives(2, 0.4, 2, 4, &knots);
        assert_eq!(ders.len(), 5);
        assert!(ders[3].iter().all(|&v| v == 0.0));
        assert!(ders[4].iter().all(|&v| v == 0.0));
    }

    #[test]
    fn check_curve_and_surface_error_codes() {
        let bad_knots = NurbsCurve {
            degree: 2,
            points: vec![[0.0; 3]; 3],
            weights: None,
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0],
        };
        let err = check_curve(&bad_knots).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");

        let bad_weight = NurbsCurve {
            degree: 2,
            points: vec![[0.0; 3]; 3],
            weights: Some(vec![1.0, -1.0, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        };
        let err = check_curve(&bad_weight).unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("-1"));

        let bad_mult = check_knots("curve", &[0.0, 0.0, 0.0, 0.5, 0.5, 0.5, 1.0, 1.0, 1.0], 6, 2);
        assert_eq!(bad_mult.unwrap_err().code, "model-invalid-argument");
    }
}
