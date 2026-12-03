//! Boundary patch matching (G0 to G3 continuity across a shared edge),
//! matching `packages/modeling/src/nurbs-match.ts`.

use crate::ops::bevel_full::BevelError;

use super::algebra::{clamp_h, frame_surface, map_lines, surface_compatible, surface_reverse};
use super::basis::{check_surface, surface_domain};
use super::eval::surface_point;
use super::types::{
    failed_precondition, fmt_json_f64, invalid_arg, Continuity, NurbsSurface, P3, PatchSide,
    SurfaceDirection,
};

/// Which patch(es) `match_surfaces` may modify.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MatchModify {
    #[default]
    A,
    Both,
}

/// Where the constant cross-edge reparametrization scalars are fit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MatchScale {
    #[default]
    Fit,
    Ends,
}

/// Options for `match_surfaces`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MatchOptions {
    pub level: Continuity,
    /// `MatchModify::A` (default) moves only `a`; `MatchModify::Both` moves both patches.
    pub modify: MatchModify,
    /// Keep `a`'s edge row (and `b`'s, with `Both`) where it is; match only the derivatives.
    pub lock_position: bool,
    /// Continuity `a`'s opposite side must keep (default `Some(Continuity::G0)`; `None` lets it move).
    pub opposite: Option<Continuity>,
    /// Linear displacement falloff behind the last matched row (`0.0..=1.0`, default `0.0`).
    pub influence: f64,
    /// Reparametrization fit mode (`MatchScale::Fit` default or `MatchScale::Ends`).
    pub scale: MatchScale,
}

impl MatchOptions {
    pub fn new(level: Continuity) -> Self {
        Self {
            level,
            modify: MatchModify::A,
            lock_position: false,
            opposite: Some(Continuity::G0),
            influence: 0.0,
            scale: MatchScale::Fit,
        }
    }
}

/// Result of `match_surfaces` (without `measureEdge` residual, which is computed by caller).
#[derive(Debug, Clone, PartialEq)]
pub struct MatchResult {
    pub a: NurbsSurface,
    pub b: NurbsSurface,
    /// Control rows of `a` that changed, counted from the edge.
    pub rows: usize,
}

#[inline]
fn add3(a: P3, b: P3) -> P3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn sub3(a: P3, b: P3) -> P3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn scale3(a: P3, s: f64) -> P3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
fn dot3(a: P3, b: P3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn dist3(a: P3, b: P3) -> f64 {
    let d = sub3(a, b);
    dot3(d, d).sqrt()
}

/// Coefficients of the derivatives at the start of a clamped curve: row `k` holds the
/// weights of control points `0..=k` in `C^(k)(start)` (Piegl & Tiller A3.3).
pub fn start_derivatives(p: usize, knots: &[f64], order: usize) -> Vec<Vec<f64>> {
    let mut level: Vec<Vec<f64>> = (0..=order)
        .map(|i| {
            let mut row = vec![0.0; order + 1];
            row[i] = 1.0;
            row
        })
        .collect();
    let mut out = Vec::with_capacity(order + 1);
    out.push(level[0].clone());
    for k in 1..=order {
        let mut next = Vec::with_capacity(level.len().saturating_sub(1));
        for i in 0..(level.len() - 1) {
            let den = knots[i + p + 1] - knots[i + k];
            let f = if den > 0.0 {
                ((p - k + 1) as f64) / den
            } else {
                0.0
            };
            let row: Vec<f64> = level[i + 1]
                .iter()
                .zip(&level[i])
                .map(|(&x, &y)| f * (x - y))
                .collect();
            next.push(row);
        }
        level = next;
        out.push(level[0].clone());
    }
    out
}

/// `C^(k)` at the edge for each column, from rows `0..=k`.
fn derivative(rows: &[Vec<P3>], w: &[f64]) -> Vec<P3> {
    let nv = rows[0].len();
    (0..nv)
        .map(|j| {
            let mut acc = [0.0; 3];
            for (i, &c) in w.iter().enumerate() {
                if c != 0.0 {
                    acc = add3(acc, scale3(rows[i][j], c));
                }
            }
            acc
        })
        .collect()
}

/// Scalar `s` minimizing `sum |base + s * dir - goal|^2` over columns (`0.0` when `dir` vanishes).
fn least_scalar(base: &[P3], dir: &[P3], goal: &[P3], ends: bool) -> f64 {
    let mut num = 0.0;
    let mut den = 0.0;
    let last = dir.len().saturating_sub(1);
    for (j, &d) in dir.iter().enumerate() {
        if ends && j != 0 && j != last {
            continue;
        }
        num += dot3(d, sub3(goal[j], base[j]));
        den += dot3(d, d);
    }
    if den > 0.0 {
        num / den
    } else {
        0.0
    }
}

/// Solve `C^(k) = sum_{i=0..=k} w[i] P_i` for row `k`.
fn row_from(rows: &[Vec<P3>], w: &[f64], k: usize, target: &[P3]) -> Vec<P3> {
    let inv = 1.0 / w[k];
    target
        .iter()
        .enumerate()
        .map(|(j, &t)| {
            let mut rest = [0.0; 3];
            for i in 0..k {
                rest = add3(rest, scale3(rows[i][j], w[i]));
            }
            scale3(sub3(t, rest), inv)
        })
        .collect()
}

fn clamp_u(s: &NurbsSurface) -> NurbsSurface {
    map_lines(s, SurfaceDirection::U, s.degree_u, |p, knots, h| {
        clamp_h(p, knots, h)
    })
}

fn strip_unit_weights(s: &NurbsSurface) -> NurbsSurface {
    if let Some(ws) = &s.weights {
        if ws.iter().all(|&w| (w - 1.0).abs() <= 1e-12) {
            return NurbsSurface {
                degree_u: s.degree_u,
                degree_v: s.degree_v,
                nu: s.nu,
                nv: s.nv,
                points: s.points.clone(),
                weights: None,
                knots_u: s.knots_u.clone(),
                knots_v: s.knots_v.clone(),
            };
        }
    }
    s.clone()
}

fn surface_rows(s: &NurbsSurface) -> Vec<Vec<P3>> {
    (0..s.nu)
        .map(|i| s.points[(i * s.nv)..((i + 1) * s.nv)].to_vec())
        .collect()
}

fn surface_with_rows(template: &NurbsSurface, rows: &[Vec<P3>]) -> NurbsSurface {
    let nu = rows.len();
    let nv = rows[0].len();
    let mut points = Vec::with_capacity(nu * nv);
    for row in rows {
        points.extend_from_slice(row);
    }
    NurbsSurface {
        degree_u: template.degree_u,
        degree_v: template.degree_v,
        nu,
        nv,
        points,
        weights: None,
        knots_u: template.knots_u.clone(),
        knots_v: template.knots_v.clone(),
    }
}

/// Match `a`'s `side_a` to `b`'s `side_b` with `G0..G3` continuity.
///
/// Fails with `model-precondition` when `a` (or `b` for `MatchModify::Both`) lacks the rows or
/// degree required, when the patches fold over at the edge (`mu <= 0`), or for rational patches.
pub fn match_surfaces(
    a_in: &NurbsSurface,
    side_a: PatchSide,
    b_in: &NurbsSurface,
    side_b: PatchSide,
    options: &MatchOptions,
) -> Result<MatchResult, BevelError> {
    let a = strip_unit_weights(a_in);
    let b = strip_unit_weights(b_in);
    for s in [&a, &b] {
        check_surface(s)?;
        if s.weights.is_some() {
            return Err(failed_precondition(
                "matched patches are non-rational",
                "{}".to_string(),
                Some("refit the patch with nurbs.fitSurface"),
            ));
        }
    }
    let level = options.level.order();
    let modify = options.modify;
    let held: isize = match options.opposite {
        None => -1,
        Some(c) => c.order() as isize,
    };
    let opposite_label = match options.opposite {
        None => "none",
        Some(c) => c.as_str(),
    };
    let influence = options.influence;
    if !(influence.is_finite() && influence >= 0.0 && influence <= 1.0) {
        return Err(invalid_arg(
            "influence is a number from 0 to 1",
            format!("{{\"influence\":{}}}", fmt_json_f64(influence)),
        ));
    }
    let lock = options.lock_position;
    let ends = options.scale == MatchScale::Ends;

    // Canonical frames: each edge is row 0 (u = u-min), running along v.
    let a_can = clamp_u(&frame_surface(&a, side_a, SurfaceDirection::U, false));
    let mut b_can = clamp_u(&frame_surface(&b, side_b, SurfaceDirection::U, false));
    let ((ua0, _), (va0, _)) = surface_domain(&a_can);
    let ((ub0, _), (vb0, vb1)) = surface_domain(&b_can);
    let start_a = surface_point(&a_can, ua0, va0);
    let reversed_b = dist3(start_a, surface_point(&b_can, ub0, vb1))
        < dist3(start_a, surface_point(&b_can, ub0, vb0));
    if reversed_b {
        b_can = surface_reverse(&b_can, SurfaceDirection::V);
    }
    let compat = surface_compatible(&[a_can, b_can], SurfaceDirection::V)?;
    let a_can = compat[0].clone();
    let b_can = compat[1].clone();

    let na = a_can.nu;
    let nb = b_can.nu;
    let nv = a_can.nv;
    let needed = level + 1;
    let keep = (held + 1) as usize;
    if a_can.degree_u < level || needed + keep > na {
        return Err(failed_precondition(
            format!(
                "patch a has {needed} free control rows (degree >= {level}) at the edge, besides the {keep} the opposite side keeps"
            ),
            format!(
                "{{\"level\":\"{}\",\"rows\":{na},\"degree\":{},\"opposite\":\"{opposite_label}\"}}",
                options.level.as_str(),
                a_can.degree_u
            ),
            Some(
                "add spans across the edge (nurbs.surface.insertKnot) or raise the degree (nurbs.surface.elevate)",
            ),
        ));
    }
    if modify == MatchModify::Both && (b_can.degree_u < level || needed > nb) {
        return Err(failed_precondition(
            format!("patch b has {needed} control rows (degree >= {level}) at the edge"),
            format!(
                "{{\"level\":\"{}\",\"rows\":{nb},\"degree\":{}}}",
                options.level.as_str(),
                b_can.degree_u
            ),
            Some("add spans across the edge or raise the degree of b"),
        ));
    }

    let w_a = start_derivatives(a_can.degree_u, &a_can.knots_u, level);
    let w_b = start_derivatives(b_can.degree_u, &b_can.knots_u, level.min(b_can.degree_u));
    let mut rows_a = surface_rows(&a_can);
    let mut rows_b = surface_rows(&b_can);
    let zero_row = || vec![[0.0; 3]; nv];
    let d_b = |rows_b_ref: &[Vec<P3>], k: usize| -> Vec<P3> {
        if k < w_b.len() {
            derivative(rows_b_ref, &w_b[k])
        } else {
            zero_row()
        }
    };
    let old_a: Vec<Vec<P3>> = (0..needed).map(|k| derivative(&rows_a, &w_a[k])).collect();

    // Position.
    if !lock {
        let edge = match modify {
            MatchModify::A => d_b(&rows_b, 0),
            MatchModify::Both => d_b(&rows_b, 0)
                .into_iter()
                .enumerate()
                .map(|(j, p)| scale3(add3(p, old_a[0][j]), 0.5))
                .collect(),
        };
        rows_a[0] = edge.clone();
        if modify == MatchModify::Both {
            rows_b[0] = edge;
        }
    }

    // Derivatives: C_a^(k) = alpha_k C_b^(k) + beta_k with scalars mu, eta, zeta fit to a.
    let mut mu = 1.0;
    let mut eta = 0.0;
    let mut targets: Vec<Vec<P3>> = Vec::with_capacity(level);
    for k in 1..=level {
        let db = d_b(&rows_b, k);
        let db1 = d_b(&rows_b, 1);
        let goal = &old_a[k];
        let (alpha, beta): (f64, Vec<P3>) = if k == 1 {
            let z = zero_row();
            mu = -least_scalar(&z, &db1, goal, ends);
            if !(mu > 0.0) {
                return Err(failed_precondition(
                    "a's cross-edge tangent points away from b (the patches fold over at the edge)",
                    format!("{{\"mu\":{}}}", fmt_json_f64(mu)),
                    Some("flip or reorder the patches so they lie on opposite sides of the edge"),
                ));
            }
            (-mu, z)
        } else if k == 2 {
            let a_val = mu * mu;
            let base: Vec<P3> = db.iter().map(|&d| scale3(d, a_val)).collect();
            eta = least_scalar(&base, &db1, goal, ends);
            let b_vec = db1.iter().map(|&d| scale3(d, eta)).collect();
            (a_val, b_vec)
        } else {
            let a_val = -mu * mu * mu;
            let factor = (3.0 * eta) / mu;
            let base: Vec<P3> = db
                .iter()
                .enumerate()
                .map(|(j, &d)| sub3(scale3(d, a_val), scale3(targets[1][j], factor)))
                .collect();
            let zeta = least_scalar(&base, &db1, goal, ends);
            let b_vec = base
                .iter()
                .enumerate()
                .map(|(j, &x)| sub3(add3(x, scale3(db1[j], zeta)), scale3(db[j], a_val)))
                .collect();
            (a_val, b_vec)
        };

        let mut target: Vec<P3> = db
            .iter()
            .enumerate()
            .map(|(j, &d)| add3(scale3(d, alpha), beta[j]))
            .collect();
        if modify == MatchModify::Both {
            let denom = 1.0 / (1.0 + alpha * alpha);
            let new_b: Vec<P3> = db
                .iter()
                .enumerate()
                .map(|(j, &d)| scale3(add3(d, scale3(sub3(goal[j], beta[j]), alpha)), denom))
                .collect();
            target = new_b
                .iter()
                .enumerate()
                .map(|(j, &d)| add3(scale3(d, alpha), beta[j]))
                .collect();
            rows_b[k] = row_from(&rows_b, &w_b[k], k, &new_b);
        }
        rows_a[k] = row_from(&rows_a, &w_a[k], k, &target);
        targets.push(target);
    }

    if influence > 0.0 {
        let last = level;
        let free = na - keep - 1;
        let reach = influence * ((free - last) as f64);
        let delta: Vec<P3> = (0..nv)
            .map(|j| sub3(rows_a[last][j], a_can.point_at(last, j)))
            .collect();
        for r in (last + 1)..=free {
            let f = if reach > 0.0 {
                (1.0 - ((r - last) as f64) / (reach + 1.0)).max(0.0)
            } else {
                0.0
            };
            if f > 0.0 {
                for j in 0..nv {
                    rows_a[r][j] = add3(rows_a[r][j], scale3(delta[j], f));
                }
            }
        }
    }

    let mut out_a = surface_with_rows(&a_can, &rows_a);
    let mut out_b = if modify == MatchModify::Both {
        surface_with_rows(&b_can, &rows_b)
    } else {
        b_can
    };
    if reversed_b && modify == MatchModify::Both {
        out_b = surface_reverse(&out_b, SurfaceDirection::V);
    }
    out_a = frame_surface(&out_a, side_a, SurfaceDirection::U, true);
    out_b = if modify == MatchModify::Both {
        frame_surface(&out_b, side_b, SurfaceDirection::U, true)
    } else {
        b
    };

    Ok(MatchResult {
        a: out_a,
        b: out_b,
        rows: if lock { level } else { level + 1 },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::algebra::{side_parameters, surface_refine, transpose_surface};
    use crate::nurbs::eval::{normal_curvature, surface_curvature, surface_derivatives};

    fn bezier_knots(n: usize) -> Vec<f64> {
        let mut out = vec![0.0; n + 1];
        out.resize(2 * (n + 1), 1.0);
        out
    }

    fn patch_b() -> NurbsSurface {
        let mut points = Vec::with_capacity(16);
        for i in 0..4 {
            for j in 0..4 {
                let fi = i as f64;
                let fj = j as f64;
                points.push([
                    fi / 3.0,
                    fj / 3.0,
                    0.08 * (fi * 0.9 + 0.3).sin() + 0.03 * fj * fj * 0.1 - 0.02 * fi * fj * 0.1,
                ]);
            }
        }
        NurbsSurface {
            degree_u: 3,
            degree_v: 3,
            nu: 4,
            nv: 4,
            points,
            weights: None,
            knots_u: bezier_knots(3),
            knots_v: bezier_knots(3),
        }
    }

    fn patch_a(rows: usize, degree_v: usize, columns: usize) -> NurbsSurface {
        let p = rows - 1;
        let mut points = Vec::with_capacity(rows * columns);
        for i in 0..rows {
            for j in 0..columns {
                let fi = i as f64;
                let fj = j as f64;
                points.push([
                    1.02 + fi / (p as f64),
                    fj / ((columns - 1) as f64),
                    0.05 + 0.04 * (fi * 0.7).cos() - (0.01 * fj) / ((columns - 1) as f64),
                ]);
            }
        }
        let knots_v = if degree_v + 1 == columns {
            bezier_knots(degree_v)
        } else {
            let mut k = vec![0.0; degree_v + 1];
            let inner = columns - degree_v - 1;
            for idx in 0..inner {
                k.push(((idx + 1) as f64) / ((inner + 1) as f64));
            }
            k.resize(k.len() + degree_v + 1, 1.0);
            k
        };
        NurbsSurface {
            degree_u: p,
            degree_v,
            nu: rows,
            nv: columns,
            points,
            weights: None,
            knots_u: bezier_knots(p),
            knots_v,
        }
    }

    /// Lightweight edge-continuity check (position gap, normal angle in deg, cross-edge curvature ratio).
    fn edge_metrics(
        a: &NurbsSurface,
        side_a: PatchSide,
        b: &NurbsSurface,
        side_b: PatchSide,
        samples: usize,
    ) -> (f64, f64, f64) {
        let (ua0, va0) = side_parameters(a, side_a, 0.0);
        let pa0 = surface_point(a, ua0, va0);
        let (ub0, vb0) = side_parameters(b, side_b, 0.0);
        let (ub1, vb1) = side_parameters(b, side_b, 1.0);
        let rev = dist3(pa0, surface_point(b, ub1, vb1)) < dist3(pa0, surface_point(b, ub0, vb0));

        let mut max_gap = 0.0_f64;
        let mut max_angle = 0.0_f64;
        let mut max_curv_ratio = 0.0_f64;
        for k in 0..=samples {
            let f = (k as f64) / (samples as f64);
            let fb = if rev { 1.0 - f } else { f };
            let (ua, va) = side_parameters(a, side_a, f);
            let (ub, vb) = side_parameters(b, side_b, fb);
            let ca = surface_curvature(a, ua, va).unwrap();
            let cb = surface_curvature(b, ub, vb).unwrap();
            max_gap = max_gap.max(dist3(ca.point, cb.point));
            let cos_n = dot3(ca.normal, cb.normal).abs().min(1.0);
            let angle = cos_n.acos().to_degrees();
            max_angle = max_angle.max(angle);
            let sign = if dot3(ca.normal, cb.normal) < 0.0 {
                -1.0
            } else {
                1.0
            };
            let cross_a = match side_a.axis() {
                SurfaceDirection::U => ca.su,
                SurfaceDirection::V => ca.sv,
            };
            let ka = normal_curvature(&ca, cross_a);
            let kb = sign * normal_curvature(&cb, cross_a);
            let denom = ka.abs().max(kb.abs()).max(1e-6);
            max_curv_ratio = max_curv_ratio.max((ka - kb).abs() / denom);
        }
        (max_gap, max_angle, max_curv_ratio)
    }

    #[test]
    fn matches_g0_through_g3_and_leaves_deeper_rows_untouched() {
        let b = patch_b();
        let a0 = patch_a(6, 3, 4);
        let (gap0, angle0, _) = edge_metrics(&a0, PatchSide::U0, &b, PatchSide::U1, 32);
        assert!(gap0 > 0.01);
        assert!(angle0 > 1.0);

        for level in [Continuity::G0, Continuity::G1, Continuity::G2, Continuity::G3] {
            let a = patch_a(6, 3, 4);
            let out = match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &MatchOptions::new(level))
                .unwrap();
            let k = level.order();
            assert_eq!(out.rows, k + 1);
            let (gap, angle, curv) = edge_metrics(&out.a, PatchSide::U0, &out.b, PatchSide::U1, 32);
            assert!(gap <= 1e-5, "{level:?} gap={gap}");
            if k >= 1 {
                assert!(angle <= 0.1, "{level:?} angle={angle}");
            }
            if k >= 2 {
                assert!(curv <= 0.02, "{level:?} curv={curv}");
            }
            // Rows beyond k are bitwise unchanged; rows 0..=k changed.
            for i in 0..out.a.nu {
                let out_row = &out.a.points[(i * out.a.nv)..((i + 1) * out.a.nv)];
                let orig_row = &a.points[(i * a.nv)..((i + 1) * a.nv)];
                if i > k {
                    assert_eq!(out_row, orig_row);
                } else {
                    assert_ne!(out_row, orig_row);
                }
            }
            assert_eq!(out.b, b);

            // For G3, verify cross-edge tangents align and curvature rate dk/ds matches across the seam.
            if k == 3 {
                let eps = 1e-5;
                for s_idx in 0..=8 {
                    let v = (s_idx as f64) / 8.0;
                    let da = surface_derivatives(&out.a, 0.0, v, 3);
                    let db = surface_derivatives(&out.b, 1.0, v, 3);
                    let sa1 = da[1][0];
                    let sb1 = db[1][0];
                    let speed_a = dot3(sa1, sa1).sqrt();
                    let speed_b = dot3(sb1, sb1).sqrt();
                    let cos_t = dot3(sa1, sb1) / (speed_a * speed_b);
                    assert!((cos_t - 1.0).abs() < 1e-10, "v={v} cos_t={cos_t}");

                    let ca0 = surface_curvature(&out.a, 0.0, v).unwrap();
                    let ca1 = surface_curvature(&out.a, eps, v).unwrap();
                    let cb0 = surface_curvature(&out.b, 1.0, v).unwrap();
                    let cb1 = surface_curvature(&out.b, 1.0 - eps, v).unwrap();
                    let ka0 = normal_curvature(&ca0, ca0.su);
                    let ka1 = normal_curvature(&ca1, ca1.su);
                    let kb0 = normal_curvature(&cb0, cb0.su);
                    let kb1 = normal_curvature(&cb1, cb1.su);
                    let rate_a = (ka1 - ka0) / (eps * speed_a);
                    let rate_b = (kb0 - kb1) / (eps * speed_b);
                    let denom = rate_a.abs().max(rate_b.abs()).max(1e-2);
                    assert!(
                        (rate_a - rate_b).abs() / denom <= 0.05,
                        "v={v} rate_a={rate_a} rate_b={rate_b}"
                    );
                }
            }
        }
    }

    #[test]
    fn falsifier_thin_net_row_budget_and_refinement() {
        let b = patch_b();
        let thin = patch_a(3, 3, 4);
        let mut opt_both = MatchOptions::new(Continuity::G2);
        opt_both.opposite = Some(Continuity::G2);
        let err = match_surfaces(&thin, PatchSide::U0, &b, PatchSide::U1, &opt_both).unwrap_err();
        assert_eq!(err.code, "model-precondition");
        assert!(err.hint.as_deref().unwrap().contains("insertKnot"));

        assert!(match_surfaces(&thin, PatchSide::U0, &b, PatchSide::U1, &MatchOptions::new(Continuity::G2)).is_err());

        let mut opt_free = MatchOptions::new(Continuity::G2);
        opt_free.opposite = None;
        assert!(match_surfaces(&thin, PatchSide::U0, &b, PatchSide::U1, &opt_free).is_ok());

        let split = surface_refine(&thin, SurfaceDirection::U, &[0.3, 0.5, 0.7]).unwrap();
        assert_eq!(split.nu, 6);
        let ok = match_surfaces(&split, PatchSide::U0, &b, PatchSide::U1, &opt_both).unwrap();
        let (_, _, curv) = edge_metrics(&ok.a, PatchSide::U0, &ok.b, PatchSide::U1, 32);
        assert!(curv <= 0.02);
    }

    #[test]
    fn compatibility_different_side_direction_and_both_lock_influence() {
        let b = patch_b();
        let raw = patch_a(6, 4, 6);
        let rev = surface_reverse(&raw, SurfaceDirection::V);
        let a_v0 = transpose_surface(&rev);
        let out = match_surfaces(
            &a_v0,
            PatchSide::V0,
            &b,
            PatchSide::U1,
            &MatchOptions::new(Continuity::G2),
        )
        .unwrap();
        let (gap, angle, curv) = edge_metrics(&out.a, PatchSide::V0, &out.b, PatchSide::U1, 32);
        assert!(gap <= 1e-5);
        assert!(angle <= 0.1);
        assert!(curv <= 0.02);
        assert_eq!(out.a.degree_u, 4);
        assert!(out.a.nu >= 6);

        // modify: Both
        let a = patch_a(6, 3, 4);
        let mut both_opt = MatchOptions::new(Continuity::G2);
        both_opt.modify = MatchModify::Both;
        let both = match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &both_opt).unwrap();
        let (bg, ba, bc) = edge_metrics(&both.a, PatchSide::U0, &both.b, PatchSide::U1, 32);
        assert!(bg <= 1e-5 && ba <= 0.1 && bc <= 0.02);
        let ex = both.a.point_at(0, 1)[0];
        assert!(ex > 1.0 && ex < 1.02);
        assert_ne!(
            &both.b.points[(3 * both.b.nv)..(4 * both.b.nv)],
            &b.points[(3 * b.nv)..(4 * b.nv)]
        );
        assert_eq!(&both.b.points[0..both.b.nv], &b.points[0..b.nv]);

        // lockPosition and influence
        let touching = match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &MatchOptions::new(Continuity::G0))
            .unwrap()
            .a;
        let mut lock_opt = MatchOptions::new(Continuity::G2);
        lock_opt.lock_position = true;
        let locked = match_surfaces(&touching, PatchSide::U0, &b, PatchSide::U1, &lock_opt).unwrap();
        assert_eq!(&locked.a.points[0..locked.a.nv], &touching.points[0..touching.nv]);
        assert_eq!(locked.rows, 2);

        let mut inf_opt = MatchOptions::new(Continuity::G1);
        inf_opt.influence = 1.0;
        let spread = match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &inf_opt).unwrap();
        assert_ne!(
            &spread.a.points[(2 * spread.a.nv)..(3 * spread.a.nv)],
            &a.points[(2 * a.nv)..(3 * a.nv)]
        );
        assert_eq!(
            &spread.a.points[(5 * spread.a.nv)..(6 * spread.a.nv)],
            &a.points[(5 * a.nv)..(6 * a.nv)]
        );

        // scale: Ends fits reparametrization scalars on the two end columns only
        let mut ends_opt = MatchOptions::new(Continuity::G2);
        ends_opt.scale = MatchScale::Ends;
        let ends_out = match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &ends_opt).unwrap();
        let (eg, ea, ec) = edge_metrics(&ends_out.a, PatchSide::U0, &ends_out.b, PatchSide::U1, 32);
        assert!(eg <= 1e-5 && ea <= 0.1 && ec <= 0.02);
    }

    #[test]
    fn rejects_rational_folded_and_bad_influence_and_strips_unit_weights() {
        let b = patch_b();
        let a = patch_a(6, 3, 4);

        // Unit weights within 1e-12 are treated as polynomial and stripped.
        let mut unit_w = a.clone();
        unit_w.weights = Some(vec![1.0 + 1e-14; a.nu * a.nv]);
        let stripped = match_surfaces(
            &unit_w,
            PatchSide::U0,
            &b,
            PatchSide::U1,
            &MatchOptions::new(Continuity::G1),
        )
        .unwrap();
        assert!(stripped.a.weights.is_none());

        // Rational rejected
        let mut rational = a.clone();
        let mut ws = vec![1.5; a.nu * a.nv];
        ws[2 * a.nv] = 2.0;
        rational.weights = Some(ws);
        assert_eq!(
            match_surfaces(
                &rational,
                PatchSide::U0,
                &b,
                PatchSide::U1,
                &MatchOptions::new(Continuity::G1)
            )
            .unwrap_err()
            .code,
            "model-precondition"
        );

        // Folded patches rejected
        assert_eq!(
            match_surfaces(
                &a,
                PatchSide::U0,
                &b,
                PatchSide::U0,
                &MatchOptions::new(Continuity::G1)
            )
            .unwrap_err()
            .code,
            "model-precondition"
        );

        // Bad influence rejected
        let mut bad = MatchOptions::new(Continuity::G1);
        bad.influence = 1.5;
        assert_eq!(
            match_surfaces(&a, PatchSide::U0, &b, PatchSide::U1, &bad)
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
    }
}
