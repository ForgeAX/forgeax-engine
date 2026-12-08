//! Adaptive normal offset of a NURBS surface with focal-radius fold rejection
//! and independent midpoint + closest-point error validation,
//! matching `packages/modeling/src/nurbs-offset.ts`.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use crate::ops::bevel_full::BevelError;

use super::basis::{check_surface, surface_domain};
use super::eval::{surface_curvature, surface_point, SurfaceLocator};
use super::fit::{fit_surface, FitBoundaries, FitNet, FitParameters, FitSurfaceOptions};
use super::types::{
    degenerate_geometry, failed_precondition, fmt_json_f64, fmt_json_slice, invalid_arg,
    NurbsSurface, P3,
};

/// Approximation controls for `offset_surface`.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct OffsetSurfaceOptions {
    /// Largest independently measured offset error in meters (default `1e-5`).
    pub tolerance: Option<f64>,
    /// Maximum fitted control points in `u` and `v` (default `[32, 32]`).
    pub max_net: Option<[usize; 2]>,
}

/// Fitted normal offset surface and independently measured geometric error.
#[derive(Debug, Clone, PartialEq)]
pub struct OffsetSurfaceResult {
    /// Output surface with knot domains affinely mapped back to the input domains.
    pub surface: NurbsSurface,
    /// Largest of the off-grid pointwise and true-distance errors, in meters.
    pub max: f64,
    /// RMS of off-grid pointwise errors, including true-distance checks on the 3x3 subset.
    pub rms: f64,
    pub net: [usize; 2],
    /// True when `max <= tolerance`.
    pub converged: bool,
    /// Smallest sampled radius on the side toward which the offset moves (`f64::INFINITY` when none).
    pub min_radius: f64,
}

#[derive(Debug, Clone, Copy)]
struct OrderedF64(f64);

impl OrderedF64 {
    #[inline]
    fn new(v: f64) -> Self {
        Self(if v == 0.0 { 0.0 } else { v })
    }
}

impl PartialEq for OrderedF64 {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for OrderedF64 {}

impl PartialOrd for OrderedF64 {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for OrderedF64 {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0)
    }
}

#[inline]
fn distance3(a: P3, b: P3) -> f64 {
    let x = a[0] - b[0];
    let y = a[1] - b[1];
    let z = a[2] - b[2];
    (x * x + y * y + z * z).sqrt()
}

fn sample_parameters(knots: &[f64], degree: usize, count: usize, max_net: usize) -> Vec<f64> {
    let mut values = BTreeSet::new();
    values.insert(OrderedF64::new(0.0));
    values.insert(OrderedF64::new(1.0));
    let k0 = knots[degree];
    let k1 = knots[count];
    let span_total = k1 - k0;
    for span in degree..count {
        let lo = knots[span];
        let hi = knots[span + 1];
        if !(hi > lo) {
            continue;
        }
        let a = (lo - k0) / span_total;
        let b = (hi - k0) / span_total;
        for step in 0..=4 {
            values.insert(OrderedF64::new(a + ((b - a) * (step as f64)) / 4.0));
        }
    }
    let fit_spans = max_net.saturating_sub(degree).max(1);
    let intervals = 4 * fit_spans;
    for i in 0..=intervals {
        values.insert(OrderedF64::new((i as f64) / (intervals as f64)));
    }
    for i in 0..=32 {
        values.insert(OrderedF64::new((i as f64) / 32.0));
    }
    values.into_iter().map(|v| v.0).collect()
}

fn map_knot_domain(knots: &[f64], start: f64, end: f64) -> Vec<f64> {
    let span = end - start;
    knots.iter().map(|&t| start + span * t).collect()
}

fn pick_interior_indices(count: usize) -> Vec<usize> {
    let mut out = Vec::with_capacity(3);
    for idx in [(count - 1) / 4, (count - 1) / 2, (3 * (count - 1)) / 4] {
        if !out.contains(&idx) {
            out.push(idx);
        }
    }
    out
}

fn parameter_error(
    source: &NurbsSurface,
    locator: &SurfaceLocator<'_>,
    fitted: &NurbsSurface,
    distance: f64,
    us: &[f64],
    vs: &[f64],
) -> Result<(f64, f64), BevelError> {
    let ((u0, u1), (v0, v1)) = surface_domain(source);
    let u_mid: Vec<f64> = us.windows(2).map(|w| (w[0] + w[1]) / 2.0).collect();
    let v_mid: Vec<f64> = vs.windows(2).map(|w| (w[0] + w[1]) / 2.0).collect();
    let mut errors = vec![vec![0.0; v_mid.len()]; u_mid.len()];
    let mut max = 0.0_f64;
    let mut sum = 0.0_f64;

    for (i, &tu) in u_mid.iter().enumerate() {
        let u = u0 + (u1 - u0) * tu;
        for (j, &tv) in v_mid.iter().enumerate() {
            let v = v0 + (v1 - v0) * tv;
            let Some(curvature) = surface_curvature(source, u, v) else {
                return Err(degenerate_geometry(
                    "the surface normal is defined at every offset sample",
                    format!("{{\"u\":{},\"v\":{}}}", fmt_json_f64(u), fmt_json_f64(v)),
                    None,
                ));
            };
            let exact = [
                curvature.point[0] + distance * curvature.normal[0],
                curvature.point[1] + distance * curvature.normal[1],
                curvature.point[2] + distance * curvature.normal[2],
            ];
            let fitted_point = surface_point(fitted, tu, tv);
            let point_error = distance3(fitted_point, exact);
            errors[i][j] = point_error;
            max = max.max(point_error);
            sum += point_error * point_error;
        }
    }

    let picks_u = pick_interior_indices(u_mid.len());
    let picks_v = pick_interior_indices(v_mid.len());
    let abs_dist = distance.abs();
    for &i in &picks_u {
        let tu = u_mid[i];
        for &j in &picks_v {
            let tv = v_mid[j];
            let fitted_point = surface_point(fitted, tu, tv);
            let closest = locator.locate(fitted_point);
            let distance_error = (closest.distance - abs_dist).abs();
            let previous = errors[i][j];
            if distance_error > previous {
                sum += distance_error * distance_error - previous * previous;
                errors[i][j] = distance_error;
            }
            max = max.max(distance_error);
        }
    }
    let rms = (sum / ((u_mid.len() * v_mid.len()) as f64)).sqrt();
    Ok((max, rms))
}

/// Fit the exact normal offset of a NURBS patch, rejecting sampled focal-distance folds.
pub fn offset_surface(
    s: &NurbsSurface,
    distance: f64,
    options: &OffsetSurfaceOptions,
) -> Result<OffsetSurfaceResult, BevelError> {
    check_surface(s)?;
    if !distance.is_finite() {
        return Err(invalid_arg(
            "offset distance is finite",
            format!("{{\"distance\":{}}}", fmt_json_f64(distance)),
        ));
    }
    let tolerance = options.tolerance.unwrap_or(1e-5);
    if !(tolerance.is_finite() && tolerance > 0.0) {
        return Err(invalid_arg(
            "tolerance is finite and > 0",
            format!("{{\"tolerance\":{}}}", fmt_json_f64(tolerance)),
        ));
    }
    let max_net = options.max_net.unwrap_or([32, 32]);
    let degrees = [s.degree_u, s.degree_v];
    if max_net[0] < degrees[0] + 1 || max_net[1] < degrees[1] + 1 {
        return Err(invalid_arg(
            "maxNet holds two integers >= the surface degrees + 1",
            format!("{{\"maxNet\":[{},{}]}}", max_net[0], max_net[1]),
        ));
    }

    if distance == 0.0 {
        return Ok(OffsetSurfaceResult {
            surface: s.clone(),
            max: 0.0,
            rms: 0.0,
            net: [s.nu, s.nv],
            converged: true,
            min_radius: f64::INFINITY,
        });
    }

    let ((u0, u1), (v0, v1)) = surface_domain(s);
    let us = sample_parameters(&s.knots_u, s.degree_u, s.nu, max_net[0]);
    let vs = sample_parameters(&s.knots_v, s.degree_v, s.nv, max_net[1]);
    let mut rows = vec![vec![[0.0; 3]; vs.len()]; us.len()];
    let mut min_radius = f64::INFINITY;
    let mut limiting: Option<(f64, f64, f64, P3)> = None;

    for (i, &tu) in us.iter().enumerate() {
        let u = u0 + (u1 - u0) * tu;
        for (j, &tv) in vs.iter().enumerate() {
            let v = v0 + (v1 - v0) * tv;
            let Some(curvature) = surface_curvature(s, u, v) else {
                return Err(degenerate_geometry(
                    "the surface normal is defined at every offset sample",
                    format!("{{\"u\":{},\"v\":{}}}", fmt_json_f64(u), fmt_json_f64(v)),
                    None,
                ));
            };
            for k in [curvature.k1, curvature.k2] {
                if k == 0.0 || distance * k <= 0.0 {
                    continue;
                }
                let radius = 1.0 / k.abs();
                if radius < min_radius {
                    min_radius = radius;
                    limiting = Some((radius, u, v, curvature.point));
                }
            }
            rows[i][j] = [
                curvature.point[0] + distance * curvature.normal[0],
                curvature.point[1] + distance * curvature.normal[1],
                curvature.point[2] + distance * curvature.normal[2],
            ];
        }
    }

    if let Some((radius, u, v, point)) = limiting {
        if distance.abs() >= radius {
            return Err(failed_precondition(
                "offset distance is smaller than every sampled radius on the side of motion",
                format!(
                    "{{\"radius\":{},\"u\":{},\"v\":{},\"point\":{}}}",
                    fmt_json_f64(radius),
                    fmt_json_f64(u),
                    fmt_json_f64(v),
                    fmt_json_slice(&point)
                ),
                None,
            ));
        }
    }

    let parameters = FitParameters {
        u: us.clone(),
        v: vs.clone(),
    };
    let fit = fit_surface(
        &rows,
        &FitSurfaceOptions {
            degree: Some(degrees),
            net: FitNet::Auto,
            max_error: Some(tolerance),
            max_net: Some(max_net),
            fair: None,
            boundaries: FitBoundaries::default(),
            parametrization: None,
            parameters: Some(parameters.clone()),
        },
    )?;

    let locator = SurfaceLocator::with_default_samples(s);
    let mut fitted = fit.surface;
    let mut measured = parameter_error(s, &locator, &fitted, distance, &us, &vs)?;
    let mut net = fit.net;

    while measured.0 > tolerance && (net[0] < max_net[0] || net[1] < max_net[1]) {
        let grow_u = net[0] < max_net[0]
            && (net[1] >= max_net[1]
                || (net[0] as f64) / (max_net[0] as f64) <= (net[1] as f64) / (max_net[1] as f64));
        let next_net = if grow_u {
            [net[0] + 1, net[1]]
        } else {
            [net[0], net[1] + 1]
        };
        let next = fit_surface(
            &rows,
            &FitSurfaceOptions {
                degree: Some(degrees),
                net: FitNet::Fixed(next_net),
                max_error: None,
                max_net: None,
                fair: None,
                boundaries: FitBoundaries::default(),
                parametrization: None,
                parameters: Some(parameters.clone()),
            },
        )?;
        fitted = next.surface;
        net = next.net;
        measured = parameter_error(s, &locator, &fitted, distance, &us, &vs)?;
    }

    let surface = NurbsSurface {
        knots_u: map_knot_domain(&fitted.knots_u, u0, u1),
        knots_v: map_knot_domain(&fitted.knots_v, v0, v1),
        ..fitted
    };
    Ok(OffsetSurfaceResult {
        surface,
        max: measured.0,
        rms: measured.1,
        net,
        converged: measured.0 <= tolerance,
        min_radius,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::construct::interpolate_grid;
    use crate::nurbs::eval::{surface_closest, DEFAULT_LOCATOR_SAMPLES};
    use crate::nurbs::types::InterpolateGridOptions;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn plane() -> NurbsSurface {
        NurbsSurface {
            degree_u: 1,
            degree_v: 1,
            nu: 2,
            nv: 2,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0],
                [1.0, 0.0, 0.0],
                [1.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn cylinder(radius: f64) -> NurbsSurface {
        let w = FRAC_1_SQRT_2;
        let section = [[radius, 0.0, 0.0], [radius, radius, 0.0], [0.0, radius, 0.0]];
        let mut points = Vec::with_capacity(6);
        for p in section {
            points.push(p);
            points.push([p[0], p[1], 1.0]);
        }
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points,
            weights: Some(vec![1.0, 1.0, w, w, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn paraboloid() -> NurbsSurface {
        let rows: Vec<Vec<P3>> = (0..9)
            .map(|i| {
                (0..8)
                    .map(|j| {
                        let x = -0.3 + (0.6 * (i as f64)) / 8.0;
                        let y = -0.25 + (0.5 * (j as f64)) / 7.0;
                        [x, y, 0.08 * x * x + 0.05 * y * y]
                    })
                    .collect()
            })
            .collect();
        interpolate_grid(&rows, &InterpolateGridOptions::default()).unwrap()
    }

    #[test]
    fn offsets_plane_exact_and_reports_infinite_radius() {
        let p = plane();
        let d = 0.137;
        let out = offset_surface(
            &p,
            d,
            &OffsetSurfaceOptions {
                tolerance: Some(1e-12),
                max_net: None,
            },
        )
        .unwrap();
        assert!(out.min_radius.is_infinite());
        assert!(out.converged);
        assert!(out.max <= 1e-12);
        for i in 0..=12 {
            for j in 0..=12 {
                let u = (i as f64) / 12.0;
                let v = (j as f64) / 12.0;
                let src = surface_point(&p, u, v);
                let dst = surface_point(&out.surface, u, v);
                assert!(distance3(dst, [src[0], src[1], src[2] + d]) <= 1e-12);
            }
        }
    }

    #[test]
    fn offsets_quarter_cylinder_outward_inward_and_rejects_focal_folds() {
        let radius = 1.25;
        let src = cylinder(radius);
        let tol = 2e-5;
        let outward = offset_surface(
            &src,
            0.2,
            &OffsetSurfaceOptions {
                tolerance: Some(tol),
                max_net: Some([32, 8]),
            },
        )
        .unwrap();
        let inward = offset_surface(
            &src,
            -0.2,
            &OffsetSurfaceOptions {
                tolerance: Some(tol),
                max_net: Some([32, 8]),
            },
        )
        .unwrap();
        assert!(outward.converged);
        assert!(inward.converged);
        assert!(outward.min_radius.is_infinite());
        assert!((inward.min_radius - radius).abs() < 1e-6);

        let mut state: u64 = 641;
        let mut next = || {
            state = (state * 16807) % 2147483647;
            (state as f64) / 2147483647.0
        };
        for _ in 0..200 {
            let u = next();
            let v = next();
            let p_out = surface_point(&outward.surface, u, v);
            let p_in = surface_point(&inward.surface, u, v);
            assert!(((p_out[0] * p_out[0] + p_out[1] * p_out[1]).sqrt() - (radius + 0.2)).abs() <= tol);
            assert!(((p_in[0] * p_in[0] + p_in[1] * p_in[1]).sqrt() - (radius - 0.2)).abs() <= tol);
        }

        let far_out = offset_surface(
            &src,
            4.0 * radius,
            &OffsetSurfaceOptions {
                tolerance: Some(1e-3),
                max_net: Some([32, 8]),
            },
        )
        .unwrap();
        assert!(far_out.min_radius.is_infinite());

        for d in [-radius, -radius - 0.4] {
            let err = offset_surface(
                &src,
                d,
                &OffsetSurfaceOptions {
                    tolerance: Some(tol),
                    max_net: Some([16, 4]),
                },
            )
            .unwrap_err();
            assert_eq!(err.code, "model-precondition");
            assert!(err.detail_json.contains("\"radius\":"));
        }
    }

    #[test]
    fn offsets_paraboloid_reverses_and_validates_errors() {
        let src = paraboloid();
        let tol = 2e-4;
        let out = offset_surface(
            &src,
            0.035,
            &OffsetSurfaceOptions {
                tolerance: Some(tol),
                max_net: Some([12, 12]),
            },
        )
        .unwrap();
        assert!(out.converged);
        assert!(out.max <= tol);
        for i in 1..6 {
            for j in 1..5 {
                let u = (i as f64) / 6.0;
                let v = (j as f64) / 6.0;
                let c = surface_curvature(&src, u, v).unwrap();
                let exp = [
                    c.point[0] + 0.035 * c.normal[0],
                    c.point[1] + 0.035 * c.normal[1],
                    c.point[2] + 0.035 * c.normal[2],
                ];
                let got = surface_point(&out.surface, u, v);
                assert!(distance3(got, exp) <= tol);
                assert!((surface_closest(&src, got, DEFAULT_LOCATOR_SAMPLES).distance - 0.035).abs() <= tol);
            }
        }

        // Unconverged at tiny net, exact zero offset, invalid args, singular normal.
        let capped = offset_surface(
            &src,
            0.06,
            &OffsetSurfaceOptions {
                tolerance: Some(1e-12),
                max_net: Some([4, 4]),
            },
        )
        .unwrap();
        assert!(!capped.converged);
        assert_eq!(capped.net, [4, 4]);

        let zero = offset_surface(&src, 0.0, &OffsetSurfaceOptions::default()).unwrap();
        assert_eq!(zero.surface, src);
        assert_eq!(zero.max, 0.0);
        assert!(zero.converged);

        let p = plane();
        assert_eq!(
            offset_surface(&p, f64::NAN, &OffsetSurfaceOptions::default())
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            offset_surface(
                &p,
                0.1,
                &OffsetSurfaceOptions {
                    tolerance: Some(0.0),
                    max_net: None
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            offset_surface(
                &p,
                0.0,
                &OffsetSurfaceOptions {
                    tolerance: None,
                    max_net: Some([1, 2])
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );

        let mut singular = plane();
        singular.points[2] = singular.points[0];
        singular.points[3] = singular.points[1];
        let serr = offset_surface(&singular, 0.1, &OffsetSurfaceOptions::default()).unwrap_err();
        assert_eq!(serr.code, "model-degenerate");
        assert!(serr.detail_json.contains("\"u\":"));
        assert!(serr.detail_json.contains("\"v\":"));

        // Concave wavy fold rejection
        let wavy_rows: Vec<Vec<P3>> = (0..17)
            .map(|i| {
                (0..7)
                    .map(|j| {
                        let x = (i as f64) / 16.0;
                        let y = (j as f64) / 6.0;
                        [x, y, 0.1 * (2.0 * std::f64::consts::PI * x).sin()]
                    })
                    .collect()
            })
            .collect();
        let wavy = interpolate_grid(&wavy_rows, &InterpolateGridOptions::default()).unwrap();
        let werr = offset_surface(
            &wavy,
            -0.32,
            &OffsetSurfaceOptions {
                tolerance: None,
                max_net: Some([12, 8]),
            },
        )
        .unwrap_err();
        assert_eq!(werr.code, "model-precondition");

        // Approximately reverses a small curved offset after flipping its sign.
        let rev_tol = 3e-4;
        let first = offset_surface(
            &src,
            0.018,
            &OffsetSurfaceOptions {
                tolerance: Some(rev_tol),
                max_net: Some([16, 16]),
            },
        )
        .unwrap();
        let back = offset_surface(
            &first.surface,
            -0.018,
            &OffsetSurfaceOptions {
                tolerance: Some(rev_tol),
                max_net: Some([16, 16]),
            },
        )
        .unwrap();
        for i in 0..=8 {
            for j in 0..=8 {
                let u = (i as f64) / 8.0;
                let v = (j as f64) / 8.0;
                assert!(
                    distance3(surface_point(&back.surface, u, v), surface_point(&src, u, v))
                        <= 2.0 * rev_tol
                );
            }
        }
    }
}
