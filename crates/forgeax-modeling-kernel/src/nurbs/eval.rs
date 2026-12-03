//! NURBS curve and surface evaluation, rational derivatives (A4.2, A3.6 + Eq. 4.20),
//! differential geometry curvatures, and point inversion (`SurfaceLocator`, `surface_closest`).

use super::basis::{basis_derivatives, basis_functions, binomial, find_span, surface_domain};
use super::types::{
    CurveCurvature, H4, NurbsCurve, NurbsSurface, P3, SurfaceCurvature, SurfaceFoot,
};

/// Default sample count per axis for `SurfaceLocator` (builds a `(24 + 1) x (24 + 1) = 25 x 25` grid).
pub const DEFAULT_LOCATOR_SAMPLES: usize = 24;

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

#[inline]
fn rational_point(h: H4) -> P3 {
    let w = h[3];
    [h[0] / w, h[1] / w, h[2] / w]
}

#[inline]
fn curve_control_h(curve: &NurbsCurve, idx: usize) -> H4 {
    let p = curve.points[idx];
    let w = curve.weights.as_ref().map_or(1.0, |ws| ws[idx]);
    [p[0] * w, p[1] * w, p[2] * w, w]
}

#[inline]
fn surface_control_h(s: &NurbsSurface, i: usize, j: usize) -> H4 {
    let idx = i * s.nv + j;
    let p = s.points[idx];
    let w = s.weights.as_ref().map_or(1.0, |ws| ws[idx]);
    [p[0] * w, p[1] * w, p[2] * w, w]
}

fn curve_homogeneous(curve: &NurbsCurve, t: f64, n: usize) -> Vec<H4> {
    let p = curve.degree;
    let span = find_span(curve.points.len(), p, t, &curve.knots);
    let ders = basis_derivatives(span, t, p, n.min(p), &curve.knots);
    let mut out = vec![[0.0; 4]; n + 1];
    let start = span - p;
    for (k, basis) in ders.iter().enumerate() {
        let mut x = 0.0;
        let mut y = 0.0;
        let mut z = 0.0;
        let mut w = 0.0;
        for (j, &b) in basis.iter().enumerate() {
            let cp = curve_control_h(curve, start + j);
            x += b * cp[0];
            y += b * cp[1];
            z += b * cp[2];
            w += b * cp[3];
        }
        out[k] = [x, y, z, w];
    }
    out
}

/// Evaluate a point on a NURBS curve at parameter `t`.
pub fn curve_point(curve: &NurbsCurve, t: f64) -> P3 {
    let p = curve.degree;
    let span = find_span(curve.points.len(), p, t, &curve.knots);
    let basis = basis_functions(span, t, p, &curve.knots);
    let start = span - p;
    let mut x = 0.0;
    let mut y = 0.0;
    let mut z = 0.0;
    let mut w = 0.0;
    for (j, &b) in basis.iter().enumerate() {
        let cp = curve_control_h(curve, start + j);
        x += b * cp[0];
        y += b * cp[1];
        z += b * cp[2];
        w += b * cp[3];
    }
    [x / w, y / w, z / w]
}

/// Evaluate a NURBS curve point and derivatives up to order `n` (Piegl & Tiller A4.2).
pub fn curve_derivatives(curve: &NurbsCurve, t: f64, n: usize) -> Vec<P3> {
    let h = curve_homogeneous(curve, t, n);
    let mut out = Vec::with_capacity(n + 1);
    out.push(rational_point(h[0]));
    let w0 = h[0][3];
    for k in 1..=n {
        let mut v = [h[k][0], h[k][1], h[k][2]];
        for i in 1..=k {
            let b = binomial(k, i) * h[i][3];
            let c = out[k - i];
            v[0] -= b * c[0];
            v[1] -= b * c[1];
            v[2] -= b * c[2];
        }
        out.push([v[0] / w0, v[1] / w0, v[2] / w0]);
    }
    out
}

/// Frenet curvature quantities of a curve at parameter `t`.
pub fn curve_curvature(curve: &NurbsCurve, t: f64) -> CurveCurvature {
    let ders = curve_derivatives(curve, t, 2);
    let point = ders[0];
    let d1 = ders[1];
    let d2 = ders[2];
    let speed = (d1[0] * d1[0] + d1[1] * d1[1] + d1[2] * d1[2]).sqrt();
    let b = [
        d1[1] * d2[2] - d1[2] * d2[1],
        d1[2] * d2[0] - d1[0] * d2[2],
        d1[0] * d2[1] - d1[1] * d2[0],
    ];
    let bl = (b[0] * b[0] + b[1] * b[1] + b[2] * b[2]).sqrt();
    let tangent = if speed > 0.0 {
        [d1[0] / speed, d1[1] / speed, d1[2] / speed]
    } else {
        [0.0, 0.0, 0.0]
    };
    if !(speed > 0.0) || !(bl > 0.0) {
        return CurveCurvature {
            point,
            tangent,
            speed,
            curvature: 0.0,
            binormal: [0.0, 0.0, 0.0],
            normal: [0.0, 0.0, 0.0],
        };
    }
    let binormal = [b[0] / bl, b[1] / bl, b[2] / bl];
    CurveCurvature {
        point,
        tangent,
        speed,
        curvature: bl / (speed * speed * speed),
        binormal,
        normal: [
            binormal[1] * tangent[2] - binormal[2] * tangent[1],
            binormal[2] * tangent[0] - binormal[0] * tangent[2],
            binormal[0] * tangent[1] - binormal[1] * tangent[0],
        ],
    }
}

fn surface_homogeneous(s: &NurbsSurface, u: f64, v: f64, n: usize) -> Vec<H4> {
    let p = s.degree_u;
    let q = s.degree_v;
    let su = find_span(s.nu, p, u, &s.knots_u);
    let sv = find_span(s.nv, q, v, &s.knots_v);
    let nu_ders = basis_derivatives(su, u, p, n.min(p), &s.knots_u);
    let nv_ders = basis_derivatives(sv, v, q, n.min(q), &s.knots_v);
    let orders = n + 1;
    let mut row = vec![[0.0; 4]; q + 1];
    let mut out = vec![[0.0; 4]; orders * orders];
    let u_start = su - p;
    let v_start = sv - q;
    for (k, u_basis) in nu_ders.iter().enumerate() {
        for j in 0..=q {
            let mut x = 0.0;
            let mut y = 0.0;
            let mut z = 0.0;
            let mut w = 0.0;
            for (i, &bu) in u_basis.iter().enumerate() {
                let cp = surface_control_h(s, u_start + i, v_start + j);
                x += bu * cp[0];
                y += bu * cp[1];
                z += bu * cp[2];
                w += bu * cp[3];
            }
            row[j] = [x, y, z, w];
        }
        let l_max = (n - k).min(q);
        for l in 0..=l_max {
            let mut x = 0.0;
            let mut y = 0.0;
            let mut z = 0.0;
            let mut w = 0.0;
            for (j, &bv) in nv_ders[l].iter().enumerate() {
                let r = row[j];
                x += bv * r[0];
                y += bv * r[1];
                z += bv * r[2];
                w += bv * r[3];
            }
            out[k * orders + l] = [x, y, z, w];
        }
    }
    out
}

/// Evaluate a point on a NURBS surface at parameters `(u, v)`.
pub fn surface_point(s: &NurbsSurface, u: f64, v: f64) -> P3 {
    let p = s.degree_u;
    let q = s.degree_v;
    let su = find_span(s.nu, p, u, &s.knots_u);
    let sv = find_span(s.nv, q, v, &s.knots_v);
    let nu_basis = basis_functions(su, u, p, &s.knots_u);
    let nv_basis = basis_functions(sv, v, q, &s.knots_v);
    let u_start = su - p;
    let v_start = sv - q;
    let mut x = 0.0;
    let mut y = 0.0;
    let mut z = 0.0;
    let mut w = 0.0;
    for (j, &bv) in nv_basis.iter().enumerate() {
        let mut rx = 0.0;
        let mut ry = 0.0;
        let mut rz = 0.0;
        let mut rw = 0.0;
        for (i, &bu) in nu_basis.iter().enumerate() {
            let cp = surface_control_h(s, u_start + i, v_start + j);
            rx += bu * cp[0];
            ry += bu * cp[1];
            rz += bu * cp[2];
            rw += bu * cp[3];
        }
        x += bv * rx;
        y += bv * ry;
        z += bv * rz;
        w += bv * rw;
    }
    [x / w, y / w, z / w]
}

/// Evaluate surface point and partial derivatives `out[k][l]` for `k + l <= n`
/// (Piegl & Tiller A3.6 with Eq. 4.20).
pub fn surface_derivatives(s: &NurbsSurface, u: f64, v: f64, n: usize) -> Vec<Vec<P3>> {
    let h = surface_homogeneous(s, u, v, n);
    let orders = n + 1;
    let mut skl: Vec<Vec<P3>> = (0..orders)
        .map(|k| vec![[0.0; 3]; orders - k])
        .collect();
    let w00 = h[0][3];
    let w_of = |k: usize, l: usize| h[k * orders + l][3];
    for k in 0..=n {
        for l in 0..=(n - k) {
            let hh = h[k * orders + l];
            let mut v3 = [hh[0], hh[1], hh[2]];
            for j in 1..=l {
                let s_val = binomial(l, j) * w_of(0, j);
                let p3 = skl[k][l - j];
                v3[0] -= s_val * p3[0];
                v3[1] -= s_val * p3[1];
                v3[2] -= s_val * p3[2];
            }
            for i in 1..=k {
                let s_val = binomial(k, i) * w_of(i, 0);
                let p3 = skl[k - i][l];
                v3[0] -= s_val * p3[0];
                v3[1] -= s_val * p3[1];
                v3[2] -= s_val * p3[2];
                for j in 1..=l {
                    let s_ij = binomial(k, i) * binomial(l, j) * w_of(i, j);
                    let p_ij = skl[k - i][l - j];
                    v3[0] -= s_ij * p_ij[0];
                    v3[1] -= s_ij * p_ij[1];
                    v3[2] -= s_ij * p_ij[2];
                }
            }
            skl[k][l] = [v3[0] / w00, v3[1] / w00, v3[2] / w00];
        }
    }
    skl
}

/// First/second fundamental forms and curvatures at `(u, v)`, or `None` at a singular parametrization.
pub fn surface_curvature(s: &NurbsSurface, u: f64, v: f64) -> Option<SurfaceCurvature> {
    let d = surface_derivatives(s, u, v, 2);
    let point = d[0][0];
    let su = d[1][0];
    let sv = d[0][1];
    let suu = d[2][0];
    let suv = d[1][1];
    let svv = d[0][2];
    let c = [
        su[1] * sv[2] - su[2] * sv[1],
        su[2] * sv[0] - su[0] * sv[2],
        su[0] * sv[1] - su[1] * sv[0],
    ];
    let e = dot3(su, su);
    let f = dot3(su, sv);
    let g = dot3(sv, sv);
    let area = dot3(c, c).sqrt();
    if !(area > 1e-12 * (e + g)) || !(area > 0.0) {
        return None;
    }
    let normal = [c[0] / area, c[1] / area, c[2] / area];
    let l = dot3(suu, normal);
    let m = dot3(suv, normal);
    let n = dot3(svv, normal);
    let det = e * g - f * f;
    let gaussian = (l * n - m * m) / det;
    let mean = (e * n - 2.0 * f * m + g * l) / (2.0 * det);
    let root = (mean * mean - gaussian).max(0.0).sqrt();
    Some(SurfaceCurvature {
        point,
        su,
        sv,
        normal,
        first: [e, f, g],
        second: [l, m, n],
        gaussian,
        mean,
        k1: mean + root,
        k2: mean - root,
    })
}

/// Normal curvature of `c` along tangent direction `w` (projected onto the tangent plane).
pub fn normal_curvature(c: &SurfaceCurvature, w: P3) -> f64 {
    let [e, f, g] = c.first;
    let [l, m, n] = c.second;
    let p = dot3(c.su, w);
    let q = dot3(c.sv, w);
    let det = e * g - f * f;
    let a = (g * p - f * q) / det;
    let b = (e * q - f * p) / det;
    let length2 = e * a * a + 2.0 * f * a * b + g * b * b;
    if length2 > 0.0 {
        (l * a * a + 2.0 * m * a * b + n * b * b) / length2
    } else {
        0.0
    }
}

/// Pre-sampled surface point-inversion accelerator (Piegl & Tiller §6.1).
///
/// Builds the `(samples + 1) x (samples + 1)` start grid (default 25x25 for `samples = 24`)
/// and detects closed U/V seams once, then runs 30-iteration 2D Newton refinement per query.
#[derive(Debug, Clone)]
pub struct SurfaceLocator<'a> {
    surface: &'a NurbsSurface,
    samples: usize,
    u0: f64,
    u1: f64,
    v0: f64,
    v1: f64,
    grid: Vec<P3>,
    seam_u: bool,
    seam_v: bool,
}

impl<'a> SurfaceLocator<'a> {
    /// Build a locator with `samples` intervals per parametric direction (`(samples + 1)^2` grid points).
    pub fn new(surface: &'a NurbsSurface, samples: usize) -> Self {
        let samples = samples.max(1);
        let ((u0, u1), (v0, v1)) = surface_domain(surface);
        let stride = samples + 1;
        let mut grid = Vec::with_capacity(stride * stride);
        for i in 0..=samples {
            let u = u0 + ((u1 - u0) * (i as f64)) / (samples as f64);
            for j in 0..=samples {
                let v = v0 + ((v1 - v0) * (j as f64)) / (samples as f64);
                grid.push(surface_point(surface, u, v));
            }
        }
        let origin_scale = dist3(surface_point(surface, u0, v0), [0.0, 0.0, 0.0]);
        let tol = 1e-9 * (1.0 + origin_scale);
        let seam_u = [0.0, 0.5, 1.0].iter().all(|&f| {
            let v = v0 + (v1 - v0) * f;
            dist3(surface_point(surface, u0, v), surface_point(surface, u1, v)) <= tol
        });
        let seam_v = [0.0, 0.5, 1.0].iter().all(|&f| {
            let u = u0 + (u1 - u0) * f;
            dist3(surface_point(surface, u, v0), surface_point(surface, u, v1)) <= tol
        });
        Self {
            surface,
            samples,
            u0,
            u1,
            v0,
            v1,
            grid,
            seam_u,
            seam_v,
        }
    }

    /// Build a locator with the default 25x25 grid (`samples = 24`).
    pub fn with_default_samples(surface: &'a NurbsSurface) -> Self {
        Self::new(surface, DEFAULT_LOCATOR_SAMPLES)
    }

    fn newton(&self, p: P3, mut u: f64, mut v: f64) -> SurfaceFoot {
        let u_span = self.u1 - self.u0;
        let v_span = self.v1 - self.v0;
        for _ in 0..30 {
            let d = surface_derivatives(self.surface, u, v, 2);
            let s_pt = d[0][0];
            let su = d[1][0];
            let sv = d[0][1];
            let suu = d[2][0];
            let suv = d[1][1];
            let svv = d[0][2];
            let r = [s_pt[0] - p[0], s_pt[1] - p[1], s_pt[2] - p[2]];
            let f = dot3(su, r);
            let g = dot3(sv, r);
            let a = dot3(su, su) + dot3(suu, r);
            let b = dot3(su, sv) + dot3(suv, r);
            let c = dot3(sv, sv) + dot3(svv, r);
            let det = a * c - b * b;
            if det == 0.0 || !det.is_finite() {
                break;
            }
            let nu = (u - (c * f - b * g) / det).clamp(self.u0, self.u1);
            let nv = (v - (a * g - b * f) / det).clamp(self.v0, self.v1);
            let done = (nu - u).abs() <= 1e-15 * u_span && (nv - v).abs() <= 1e-15 * v_span;
            u = nu;
            v = nv;
            if done {
                break;
            }
        }
        let point = surface_point(self.surface, u, v);
        SurfaceFoot {
            u,
            v,
            point,
            distance: dist3(point, p),
        }
    }

    /// Find the closest point on the surface to `p`.
    pub fn locate(&self, p: P3) -> SurfaceFoot {
        let mut k = 0usize;
        let mut d = f64::INFINITY;
        for (index, &gp) in self.grid.iter().enumerate() {
            let candidate = dist3(gp, p);
            if candidate < d {
                k = index;
                d = candidate;
            }
        }
        let stride = self.samples + 1;
        let u = self.u0 + ((self.u1 - self.u0) * ((k / stride) as f64)) / (self.samples as f64);
        let v = self.v0 + ((self.v1 - self.v0) * ((k % stride) as f64)) / (self.samples as f64);
        let mut starts = Vec::with_capacity(3);
        starts.push((u, v));
        if self.seam_u && (u == self.u0 || u == self.u1) {
            starts.push((if u == self.u0 { self.u1 } else { self.u0 }, v));
        }
        if self.seam_v && (v == self.v0 || v == self.v1) {
            starts.push((u, if v == self.v0 { self.v1 } else { self.v0 }));
        }
        let mut result = SurfaceFoot {
            u,
            v,
            point: self.grid[k],
            distance: d,
        };
        for (start_u, start_v) in starts {
            let hit = self.newton(p, start_u, start_v);
            if hit.distance < result.distance {
                result = hit;
            }
        }
        result
    }
}

/// Closest surface point to `p` (Piegl & Tiller §6.1).
pub fn surface_closest(s: &NurbsSurface, p: P3, samples: usize) -> SurfaceFoot {
    SurfaceLocator::new(s, samples).locate(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::basis::check_curve;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn unit_circle() -> NurbsCurve {
        let h = FRAC_1_SQRT_2;
        NurbsCurve {
            degree: 2,
            points: vec![
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
                [0.0, 1.0, 0.0],
                [-1.0, 1.0, 0.0],
                [-1.0, 0.0, 0.0],
                [-1.0, -1.0, 0.0],
                [0.0, -1.0, 0.0],
                [1.0, -1.0, 0.0],
                [1.0, 0.0, 0.0],
            ],
            weights: Some(vec![1.0, h, 1.0, h, 1.0, h, 1.0, h, 1.0]),
            knots: vec![
                0.0, 0.0, 0.0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1.0, 1.0, 1.0,
            ],
        }
    }

    #[test]
    fn evaluates_rational_circle_exact_with_tangent_and_curvature() {
        let circle = unit_circle();
        assert!(check_curve(&circle).is_ok());
        for i in 0..=37 {
            let t = i as f64 / 37.0;
            let ders = curve_derivatives(&circle, t, 1);
            let p = ders[0];
            let d = ders[1];
            assert!(((p[0] * p[0] + p[1] * p[1]).sqrt() - 1.0).abs() < 1e-12);
            assert!((p[0] * d[0] + p[1] * d[1]).abs() < 1e-9);

            let curv = curve_curvature(&circle, t);
            assert!((curv.curvature - 1.0).abs() < 1e-10);
            assert!((curv.binormal[2] - 1.0).abs() < 1e-10);
        }
    }

    #[test]
    fn evaluates_rational_cylinder_surface_and_curvature() {
        let circle = unit_circle();
        let nu = circle.points.len();
        let nv = 2;
        let mut points = Vec::with_capacity(nu * nv);
        let mut weights = Vec::with_capacity(nu * nv);
        for (i, &p) in circle.points.iter().enumerate() {
            points.push(p);
            points.push([p[0], p[1], 2.0]);
            let w = circle.weights.as_ref().unwrap()[i];
            weights.push(w);
            weights.push(w);
        }
        let cylinder = NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu,
            nv,
            points,
            weights: Some(weights),
            knots_u: circle.knots.clone(),
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        for i in 0..=11 {
            let u = i as f64 / 11.0;
            let d = surface_derivatives(&cylinder, u, 0.3, 1);
            let p = d[0][0];
            let sv = d[0][1];
            let su = d[1][0];
            assert!(((p[0] * p[0] + p[1] * p[1]).sqrt() - 1.0).abs() < 1e-12);
            assert!((p[2] - 0.6).abs() < 1e-12);
            assert!(sv[0].abs() < 1e-12 && sv[1].abs() < 1e-12 && (sv[2] - 2.0).abs() < 1e-12);
            assert!(su[2].abs() < 1e-12);
        }

        let sc = surface_curvature(&cylinder, 0.125, 0.5).unwrap();
        assert!(sc.gaussian.abs() < 1e-10);
        assert!((sc.k1.abs() - 0.0).abs() < 1e-10 || (sc.k2.abs() - 0.0).abs() < 1e-10);
        assert!((sc.k1.abs().max(sc.k2.abs()) - 1.0).abs() < 1e-10);
        assert!(normal_curvature(&sc, [0.0, 0.0, 1.0]).abs() < 1e-10);

        // Seam locator on closed cylinder near seam u = 0 / u = 1
        let locator = SurfaceLocator::with_default_samples(&cylinder);
        assert!(locator.seam_u);
        assert!(!locator.seam_v);
        let foot = locator.locate([1.1, -0.05, 1.0]);
        assert!((foot.point[2] - 1.0).abs() < 1e-10);
        assert!(((foot.point[0] * foot.point[0] + foot.point[1] * foot.point[1]).sqrt() - 1.0).abs() < 1e-10);
        let r_q = (1.1_f64 * 1.1 + 0.05 * 0.05).sqrt();
        assert!((foot.distance - (r_q - 1.0)).abs() < 1e-10);
    }

    #[test]
    fn surface_curvature_returns_none_at_degenerate_pole_and_curve_curvature_on_line() {
        let pole = NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 0.0, 0.0],
                [1.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        };
        assert!(surface_curvature(&pole, 0.0, 0.5).is_none());
        assert!(surface_curvature(&pole, 0.5, 0.5).is_some());

        let line = NurbsCurve {
            degree: 1,
            points: vec![[0.0, 0.0, 0.0], [2.0, 0.0, 0.0]],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        };
        let cc = curve_curvature(&line, 0.5);
        assert_eq!(cc.curvature, 0.0);
        assert_eq!(cc.normal, [0.0, 0.0, 0.0]);
        assert!((cc.speed - 2.0).abs() < 1e-12);
        assert!((cc.tangent[0] - 1.0).abs() < 1e-12);
    }
}
