//! Bidirectional sampled deviation between NURBS patches and point clouds, triangle meshes,
//! or target NURBS patches, matching `packages/modeling/src/surface-deviation.ts`.

use crate::mesh::bvh::TriSoupBvh;
use crate::nurbs::basis::{check_surface, surface_domain};
use crate::nurbs::eval::{surface_derivatives, surface_point, SurfaceLocator};

use super::types::{
    cross3, dot3, fmt_json_f64, fmt_json_slice, fmt_json_str, invalid_arg, norm3, sub3,
    with_detail_kv, BevelError, Issue, NurbsSurface, Severity, P3,
};

/// Target geometry compared against the measured NURBS patches.
#[derive(Debug, Clone, Copy)]
pub enum DeviationTarget<'a> {
    Points(&'a [P3]),
    Mesh {
        positions: &'a [f64],
        indices: &'a [u32],
    },
    Surfaces(&'a [NurbsSurface]),
}

/// Sampling density, pass tolerance, and absolute-distance bands for a deviation report.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct DeviationOptions {
    /// Optional explicit maximum permitted deviation in meters; omitted means measure-only (no pass verdict or deviation-exceeded warning).
    pub tolerance: Option<f64>,
    /// Samples per surface parameter direction (default `24`, integer `>= 2`).
    pub samples: Option<usize>,
    /// Increasing non-negative absolute-distance limits in meters for statistical banding only.
    pub bands: Option<Vec<f64>>,
}

/// Closed finding codes emitted by [`DeviationReport`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DeviationCode {
    DeviationExceeded,
    NothingChecked,
}

impl DeviationCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeviationExceeded => "deviation-exceeded",
            Self::NothingChecked => "nothing-checked",
        }
    }
}

/// Location and signed distance of a worst deviation sample.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DeviationPlace {
    pub point: P3,
    pub on_surface: P3,
    pub patch: i32,
    pub u: f64,
    pub v: f64,
    pub distance: f64,
}

/// Share of samples whose unsigned deviation is at or below `limit`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DeviationBand {
    pub limit: f64,
    pub share: f64,
}

/// Summary statistics for one direction of a deviation measurement.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviationSide {
    pub count: usize,
    /// Largest unsigned deviation in meters.
    pub max: f64,
    /// Mean unsigned deviation in meters.
    pub mean: f64,
    /// Root-mean-square unsigned deviation in meters.
    pub rms: f64,
    /// 95th percentile unsigned deviation in meters.
    pub p95: f64,
    /// Smallest and largest signed distances along the measured patch normal.
    pub signed: [f64; 2],
    pub worst: DeviationPlace,
    /// Fractions of samples at or below each absolute-distance limit.
    pub bands: Vec<DeviationBand>,
}

/// Bidirectional sampled deviation and optional caller-requested tolerance findings.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviationReport {
    pub pass: Option<bool>,
    pub tolerance: Option<f64>,
    pub to_surfaces: DeviationSide,
    pub to_target: Option<DeviationSide>,
    pub issues: Vec<Issue<DeviationCode>>,
}

struct Measurement {
    magnitude: f64,
    signed: f64,
    place: DeviationPlace,
}

struct ClosestSurface {
    point: P3,
    normal: Option<P3>,
    distance: f64,
    patch: usize,
    u: f64,
    v: f64,
}

struct PreparedPatch<'a> {
    surface: &'a NurbsSurface,
    locator: SurfaceLocator<'a>,
    min: P3,
    max: P3,
}

struct SurfaceSample {
    point: P3,
    patch: usize,
    u: f64,
    v: f64,
    normal: Option<P3>,
}

#[inline]
fn squared_distance(a: P3, b: P3) -> f64 {
    let x = a[0] - b[0];
    let y = a[1] - b[1];
    let z = a[2] - b[2];
    x * x + y * y + z * z
}

#[inline]
fn point_box_distance_squared(point: P3, min: P3, max: P3) -> f64 {
    let mut d2 = 0.0;
    for axis in 0..3 {
        let c = point[axis];
        let delta = if c < min[axis] {
            min[axis] - c
        } else if c > max[axis] {
            c - max[axis]
        } else {
            0.0
        };
        d2 += delta * delta;
    }
    d2
}

#[inline]
fn point_at(positions: &[f64], index: usize) -> P3 {
    let o = 3 * index;
    [positions[o], positions[o + 1], positions[o + 2]]
}

fn normal_from_derivatives(derivatives: &[Vec<P3>]) -> Option<P3> {
    let su = derivatives[1][0];
    let sv = derivatives[0][1];
    let product = cross3(su, sv);
    let magnitude = norm3(product);
    if magnitude > 0.0 && magnitude.is_finite() {
        Some([
            product[0] / magnitude,
            product[1] / magnitude,
            product[2] / magnitude,
        ])
    } else {
        None
    }
}

#[inline]
fn signed_distance(point: P3, foot: P3, distance: f64, normal: Option<P3>) -> f64 {
    if distance == 0.0 {
        return distance;
    }
    let Some(n) = normal else {
        return distance;
    };
    if dot3(sub3(point, foot), n) < 0.0 {
        -distance
    } else {
        distance
    }
}

fn prepare_patch(surface: &NurbsSurface) -> PreparedPatch<'_> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for &p in &surface.points {
        for axis in 0..3 {
            min[axis] = min[axis].min(p[axis]);
            max[axis] = max[axis].max(p[axis]);
        }
    }
    PreparedPatch {
        surface,
        locator: SurfaceLocator::with_default_samples(surface),
        min,
        max,
    }
}

/// Refine the locator's foot point with damped Gauss-Newton steps that strictly shorten distance.
fn closest_on_patch(patch: &PreparedPatch<'_>, point: P3) -> (P3, Option<P3>, f64, f64, f64) {
    let surface = patch.surface;
    let initial = patch.locator.locate(point);
    let ((u0, u1), (v0, v1)) = surface_domain(surface);
    let mut u = initial.u;
    let mut v = initial.v;
    let mut foot = initial.point;
    let mut best_sq = squared_distance(point, foot);

    for _ in 0..40 {
        let derivatives = surface_derivatives(surface, u, v, 1);
        let su = derivatives[1][0];
        let sv = derivatives[0][1];
        let residual = sub3(foot, point);
        let a = dot3(su, su);
        let b = dot3(su, sv);
        let c = dot3(sv, sv);
        let det = a * c - b * b;
        if !(det > 0.0) || !det.is_finite() {
            break;
        }
        let ru = dot3(su, residual);
        let rv = dot3(sv, residual);
        let du = (c * ru - b * rv) / det;
        let dv = (a * rv - b * ru) / det;
        if du.abs() <= 1e-13 * (u1 - u0) && dv.abs() <= 1e-13 * (v1 - v0) {
            break;
        }
        let mut accepted = false;
        for shift in 0..=10 {
            let scale = 1.0 / ((1u32 << shift) as f64);
            let cand_u = (u - scale * du).clamp(u0, u1);
            let cand_v = (v - scale * dv).clamp(v0, v1);
            if cand_u == u && cand_v == v {
                continue;
            }
            let cand = surface_point(surface, cand_u, cand_v);
            let cand_sq = squared_distance(point, cand);
            if cand_sq < best_sq {
                u = cand_u;
                v = cand_v;
                foot = cand;
                best_sq = cand_sq;
                accepted = true;
                break;
            }
        }
        if !accepted {
            break;
        }
    }

    let derivatives = surface_derivatives(surface, u, v, 1);
    (
        foot,
        normal_from_derivatives(&derivatives),
        best_sq.sqrt(),
        u,
        v,
    )
}

/// Nearest point across `patches`, pruning patches whose control-net AABB is no closer than best.
fn closest_on_patches(patches: &[PreparedPatch<'_>], point: P3) -> Option<ClosestSurface> {
    let mut best: Option<ClosestSurface> = None;
    for (index, patch) in patches.iter().enumerate() {
        if let Some(ref current) = best {
            if point_box_distance_squared(point, patch.min, patch.max)
                >= current.distance * current.distance
            {
                continue;
            }
        }
        let (pt, normal, distance, u, v) = closest_on_patch(patch, point);
        if best.as_ref().map_or(true, |b| distance < b.distance) {
            best = Some(ClosestSurface {
                point: pt,
                normal,
                distance,
                patch: index,
                u,
                v,
            });
        }
    }
    best
}

fn closest_on_mesh(
    p: P3,
    positions: &[f64],
    indices: &[u32],
    bvh: &TriSoupBvh,
) -> Option<(P3, f64)> {
    let hit = bvh.nearest_filtered(p, f64::INFINITY, |_| true)?;
    let t = hit.triangle;
    let a = point_at(positions, indices[3 * t] as usize);
    let b = point_at(positions, indices[3 * t + 1] as usize);
    let c = point_at(positions, indices[3 * t + 2] as usize);
    let w0 = 1.0 - hit.u - hit.v;
    let w1 = hit.u;
    let w2 = hit.v;
    let point = [
        a[0] * w0 + b[0] * w1 + c[0] * w2,
        a[1] * w0 + b[1] * w1 + c[1] * w2,
        a[2] * w0 + b[2] * w1 + c[2] * w2,
    ];
    Some((point, hit.distance_squared.max(0.0).sqrt()))
}

fn surface_samples(surfaces: &[NurbsSurface], samples: usize) -> Vec<SurfaceSample> {
    let mut out = Vec::with_capacity(surfaces.len() * samples * samples);
    let denom = (samples - 1) as f64;
    for (patch, surface) in surfaces.iter().enumerate() {
        let ((u0, u1), (v0, v1)) = surface_domain(surface);
        for i in 0..samples {
            let u = u0 + ((u1 - u0) * (i as f64)) / denom;
            for j in 0..samples {
                let v = v0 + ((v1 - v0) * (j as f64)) / denom;
                let derivatives = surface_derivatives(surface, u, v, 1);
                out.push(SurfaceSample {
                    point: derivatives[0][0],
                    patch,
                    u,
                    v,
                    normal: normal_from_derivatives(&derivatives),
                });
            }
        }
    }
    out
}

fn record(
    point: P3,
    foot: P3,
    normal: Option<P3>,
    distance: f64,
    patch: usize,
    u: f64,
    v: f64,
) -> Measurement {
    let signed = signed_distance(point, foot, distance, normal);
    Measurement {
        magnitude: distance,
        signed,
        place: DeviationPlace {
            point,
            on_surface: foot,
            patch: patch as i32,
            u,
            v,
            distance: signed,
        },
    }
}

fn side_of(measurements: &[Measurement], band_limits: &[f64]) -> DeviationSide {
    if measurements.is_empty() {
        return DeviationSide {
            count: 0,
            max: 0.0,
            mean: 0.0,
            rms: 0.0,
            p95: 0.0,
            signed: [0.0, 0.0],
            worst: DeviationPlace {
                point: [0.0, 0.0, 0.0],
                on_surface: [0.0, 0.0, 0.0],
                patch: -1,
                u: 0.0,
                v: 0.0,
                distance: 0.0,
            },
            bands: band_limits
                .iter()
                .map(|&limit| DeviationBand { limit, share: 0.0 })
                .collect(),
        };
    }

    let mut sum = 0.0;
    let mut squares = 0.0;
    let mut low = f64::INFINITY;
    let mut high = f64::NEG_INFINITY;
    let mut worst_idx = 0usize;
    for (i, m) in measurements.iter().enumerate() {
        sum += m.magnitude;
        squares += m.magnitude * m.magnitude;
        low = low.min(m.signed);
        high = high.max(m.signed);
        if m.magnitude > measurements[worst_idx].magnitude {
            worst_idx = i;
        }
    }
    let mut sorted: Vec<f64> = measurements.iter().map(|m| m.magnitude).collect();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let n = measurements.len();
    let max = sorted[n - 1];
    let p95_idx = ((0.95 * (n as f64)).ceil() as usize).saturating_sub(1);
    let p95 = sorted[p95_idx];
    let bands = band_limits
        .iter()
        .map(|&limit| {
            let within = measurements.iter().filter(|m| m.magnitude <= limit).count();
            DeviationBand {
                limit,
                share: (within as f64) / (n as f64),
            }
        })
        .collect();

    DeviationSide {
        count: n,
        max,
        mean: sum / (n as f64),
        rms: (squares / (n as f64)).sqrt(),
        p95,
        signed: [low, high],
        worst: measurements[worst_idx].place,
        bands,
    }
}

fn check_surfaces(surfaces: &[NurbsSurface], name: &str) -> Result<(), BevelError> {
    for (index, surface) in surfaces.iter().enumerate() {
        check_surface(surface).map_err(|e| {
            with_detail_kv(
                e,
                &format!("\"surface\":{},\"index\":{index}", fmt_json_str(name)),
            )
        })?;
    }
    Ok(())
}

/// Compare target samples with NURBS patches and, for meshes or target surfaces, sample the
/// reverse direction too.
pub fn surface_deviation(
    surfaces: &[NurbsSurface],
    target: DeviationTarget<'_>,
    options: &DeviationOptions,
) -> Result<DeviationReport, BevelError> {
    check_surfaces(surfaces, "surfaces")?;

    if let Some(tolerance) = options.tolerance {
        if !(tolerance.is_finite() && tolerance > 0.0) {
            return Err(invalid_arg(
                "tolerance is finite and positive",
                format!("{{\"tolerance\":{}}}", fmt_json_f64(tolerance)),
            ));
        }
    }
    let samples = options.samples.unwrap_or(24);
    if samples < 2 {
        return Err(invalid_arg(
            "samples is an integer >= 2",
            format!("{{\"samples\":{samples}}}"),
        ));
    }
    let band_ref = options.tolerance.unwrap_or(1e-4);
    let band_limits: Vec<f64> = match &options.bands {
        Some(b) => b.clone(),
        None => vec![
            band_ref / 4.0,
            band_ref / 2.0,
            band_ref,
            2.0 * band_ref,
        ],
    };
    let bands_bad = band_limits.iter().any(|&b| !b.is_finite() || b < 0.0)
        || band_limits.windows(2).any(|w| w[1] < w[0]);
    if bands_bad {
        return Err(invalid_arg(
            "bands are finite, non-negative and increasing",
            format!("{{\"bands\":{}}}", fmt_json_slice(&band_limits)),
        ));
    }

    // Validate target
    match target {
        DeviationTarget::Points(pts) => {
            for (index, &p) in pts.iter().enumerate() {
                if !p.iter().all(|c| c.is_finite()) {
                    return Err(invalid_arg(
                        "target points are finite [x, y, z] tuples",
                        format!("{{\"index\":{index},\"point\":{}}}", fmt_json_slice(&p)),
                    ));
                }
            }
        }
        DeviationTarget::Surfaces(target_surfaces) => {
            check_surfaces(target_surfaces, "target surfaces")?;
        }
        DeviationTarget::Mesh { positions, indices } => {
            if positions.len() % 3 != 0 {
                return Err(invalid_arg(
                    "mesh positions are finite triples",
                    format!("{{\"length\":{}}}", positions.len()),
                ));
            }
            if indices.len() % 3 != 0 {
                return Err(invalid_arg(
                    "mesh indices contain complete triangles",
                    format!("{{\"length\":{}}}", indices.len()),
                ));
            }
            if !positions.iter().all(|v| v.is_finite()) {
                return Err(invalid_arg(
                    "mesh positions are finite triples",
                    "{}".to_string(),
                ));
            }
            let vertex_count = positions.len() / 3;
            for (at, &idx) in indices.iter().enumerate() {
                if (idx as usize) >= vertex_count {
                    return Err(invalid_arg(
                        "mesh indices are integers within the position array",
                        format!("{{\"at\":{at},\"index\":{idx},\"vertexCount\":{vertex_count}}}"),
                    ));
                }
            }
        }
    }

    let input_patches: Vec<PreparedPatch<'_>> = surfaces.iter().map(prepare_patch).collect();
    let mut to_surfaces_measurements: Vec<Measurement> = Vec::new();
    let mut measure = |point: P3| {
        if let Some(hit) = closest_on_patches(&input_patches, point) {
            to_surfaces_measurements.push(record(
                point,
                hit.point,
                hit.normal,
                hit.distance,
                hit.patch,
                hit.u,
                hit.v,
            ));
        }
    };

    match target {
        DeviationTarget::Mesh { positions, indices } => {
            let vert_count = positions.len() / 3;
            for i in 0..vert_count {
                measure(point_at(positions, i));
            }
            for tri in indices.chunks_exact(3) {
                let a = point_at(positions, tri[0] as usize);
                let b = point_at(positions, tri[1] as usize);
                let c = point_at(positions, tri[2] as usize);
                measure([
                    (a[0] + b[0] + c[0]) / 3.0,
                    (a[1] + b[1] + c[1]) / 3.0,
                    (a[2] + b[2] + c[2]) / 3.0,
                ]);
            }
        }
        DeviationTarget::Surfaces(target_surfaces) => {
            for sample in surface_samples(target_surfaces, samples) {
                measure(sample.point);
            }
        }
        DeviationTarget::Points(pts) => {
            for &point in pts {
                measure(point);
            }
        }
    }

    let to_target_measurements: Option<Vec<Measurement>> = match target {
        DeviationTarget::Mesh { positions, indices } if !indices.is_empty() => {
            let bvh = TriSoupBvh::build(positions, indices, None);
            let mut rev = Vec::new();
            for sample in surface_samples(surfaces, samples) {
                if let Some((hit_pt, hit_dist)) =
                    closest_on_mesh(sample.point, positions, indices, &bvh)
                {
                    rev.push(record(
                        sample.point,
                        hit_pt,
                        sample.normal,
                        hit_dist,
                        sample.patch,
                        sample.u,
                        sample.v,
                    ));
                }
            }
            Some(rev)
        }
        DeviationTarget::Surfaces(target_surfaces) if !target_surfaces.is_empty() => {
            let target_patches: Vec<PreparedPatch<'_>> =
                target_surfaces.iter().map(prepare_patch).collect();
            let mut rev = Vec::new();
            for sample in surface_samples(surfaces, samples) {
                if let Some(hit) = closest_on_patches(&target_patches, sample.point) {
                    rev.push(record(
                        sample.point,
                        hit.point,
                        hit.normal,
                        hit.distance,
                        hit.patch,
                        hit.u,
                        hit.v,
                    ));
                }
            }
            Some(rev)
        }
        _ => None,
    };

    let forward = side_of(&to_surfaces_measurements, &band_limits);
    let reverse = to_target_measurements
        .as_deref()
        .map(|m| side_of(m, &band_limits));

    let mut measured_count = 0usize;
    if forward.count > 0 {
        measured_count += 1;
    }
    if let Some(ref rev) = reverse {
        if rev.count > 0 {
            measured_count += 1;
        }
    }

    let mut issues: Vec<Issue<DeviationCode>> = Vec::new();
    let pass = if measured_count == 0 {
        issues.push(Issue {
            code: DeviationCode::NothingChecked,
            severity: Severity::Warn,
            detail_json: "{\"subject\":\"\",\"reason\":\"no NURBS patches or target samples to compare\"}"
                .to_string(),
        });
        Some(false)
    } else if let Some(tolerance) = options.tolerance {
        let mut all_pass = true;
        let mut add_exceeded = |side_name: &str, value: &DeviationSide| {
            if value.count > 0 && value.max > tolerance {
                all_pass = false;
                let detail_json = format!(
                    "{{\"side\":{},\"max\":{},\"tolerance\":{},\"point\":{},\"patch\":{},\"u\":{},\"v\":{}}}",
                    fmt_json_str(side_name),
                    fmt_json_f64(value.max),
                    fmt_json_f64(tolerance),
                    fmt_json_slice(&value.worst.point),
                    value.worst.patch,
                    fmt_json_f64(value.worst.u),
                    fmt_json_f64(value.worst.v),
                );
                issues.push(Issue {
                    code: DeviationCode::DeviationExceeded,
                    severity: Severity::Warn,
                    detail_json,
                });
            }
        };
        add_exceeded("toSurfaces", &forward);
        if let Some(ref rev) = reverse {
            add_exceeded("toTarget", rev);
        }
        Some(all_pass)
    } else {
        None
    };

    Ok(DeviationReport {
        pass,
        tolerance: options.tolerance,
        to_surfaces: forward,
        to_target: reverse,
        issues,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::FRAC_1_SQRT_2;

    fn unit_plane() -> NurbsSurface {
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

    fn curved_patch() -> NurbsSurface {
        NurbsSurface {
            degree_u: 2,
            degree_v: 2,
            nu: 3,
            nv: 3,
            points: vec![
                [0.0, 0.0, 0.0],
                [0.0, 0.5, 0.15],
                [0.0, 1.0, 0.0],
                [0.5, 0.0, 0.1],
                [0.5, 0.5, 0.45],
                [0.5, 1.0, 0.2],
                [1.0, 0.0, 0.0],
                [1.0, 0.5, 0.1],
                [1.0, 1.0, 0.0],
            ],
            weights: None,
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    fn quarter_cylinder_z(radius: f64, z0: f64, z1: f64) -> NurbsSurface {
        let w = FRAC_1_SQRT_2;
        NurbsSurface {
            degree_u: 2,
            degree_v: 1,
            nu: 3,
            nv: 2,
            points: vec![
                [radius, 0.0, z0],
                [radius, 0.0, z1],
                [radius, radius, z0],
                [radius, radius, z1],
                [0.0, radius, z0],
                [0.0, radius, z1],
            ],
            weights: Some(vec![1.0, 1.0, w, w, 1.0, 1.0]),
            knots_u: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
            knots_v: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn translate(s: &NurbsSurface, offset: P3) -> NurbsSurface {
        let mut out = s.clone();
        for p in &mut out.points {
            p[0] += offset[0];
            p[1] += offset[1];
            p[2] += offset[2];
        }
        out
    }

    #[test]
    fn zero_deviation_and_signed_offsets_on_curved_patch() {
        let curved = curved_patch();
        let mut pts = Vec::new();
        for u in [0.0, 0.25, 0.5, 0.75, 1.0] {
            for v in [0.0, 0.3, 0.7, 1.0] {
                pts.push(surface_point(&curved, u, v));
            }
        }
        let report = surface_deviation(
            &[curved.clone()],
            DeviationTarget::Points(&pts),
            &DeviationOptions::default(),
        )
        .unwrap();
        assert_eq!(report.pass, None);
        assert_eq!(report.tolerance, None);
        assert_eq!(report.to_surfaces.count, pts.len());
        assert!(report.to_surfaces.max < 1e-9);
        assert!(report.to_surfaces.signed[0].abs() < 1e-14);
        assert!(report.to_surfaces.signed[1].abs() < 1e-14);
        assert_eq!(
            report
                .to_surfaces
                .bands
                .iter()
                .map(|b| b.limit)
                .collect::<Vec<_>>(),
            vec![2.5e-5, 5e-5, 1e-4, 2e-4]
        );
        assert!(report.to_target.is_none());
        assert!(report.issues.is_empty());

        // Known signed normal offsets
        let dist = 0.003;
        let mut offset_pts = Vec::new();
        for (u, v) in [(0.2, 0.3), (0.5, 0.5), (0.8, 0.7)] {
            let d = surface_derivatives(&curved, u, v, 1);
            let p = d[0][0];
            let n = normal_from_derivatives(&d).unwrap();
            for sign in [-dist, dist] {
                offset_pts.push([
                    p[0] + sign * n[0],
                    p[1] + sign * n[1],
                    p[2] + sign * n[2],
                ]);
            }
        }
        // Without tolerance (even with custom bands), no pass verdict or deviation-exceeded issue is emitted.
        let unjudged_offset = surface_deviation(
            &[curved.clone()],
            DeviationTarget::Points(&offset_pts),
            &DeviationOptions {
                bands: Some(vec![1e-4, 1e-3, 1e-2]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(unjudged_offset.pass, None);
        assert_eq!(unjudged_offset.tolerance, None);
        assert!(unjudged_offset.issues.is_empty());
        assert!((unjudged_offset.to_surfaces.max - dist).abs() < 1e-8);

        let signed_report = surface_deviation(
            &[curved],
            DeviationTarget::Points(&offset_pts),
            &DeviationOptions {
                tolerance: Some(0.01),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(signed_report.pass, Some(true));
        assert_eq!(signed_report.tolerance, Some(0.01));
        assert!((signed_report.to_surfaces.signed[0] - (-dist)).abs() < 1e-8);
        assert!((signed_report.to_surfaces.signed[1] - dist).abs() < 1e-8);
        assert!((signed_report.to_surfaces.max - dist).abs() < 1e-8);
        assert_eq!(signed_report.to_surfaces.worst.patch, 0);
    }

    #[test]
    fn nurbs_vs_nurbs_zero_offset_and_partial_coverage() {
        let plane = unit_plane();
        // Zero deviation (measure-only when tolerance omitted)
        let zero = surface_deviation(
            &[plane.clone()],
            DeviationTarget::Surfaces(&[plane.clone()]),
            &DeviationOptions {
                samples: Some(5),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(zero.pass, None);
        assert!(zero.to_surfaces.max < 1e-12);
        assert!(zero.to_target.as_ref().unwrap().max < 1e-12);

        // Known Z offset: measure-only omits pass & issues; explicit tolerance flags both sides.
        let offset = 0.002;
        let shifted = translate(&plane, [0.0, 0.0, offset]);
        let shifted_unjudged = surface_deviation(
            &[plane.clone()],
            DeviationTarget::Surfaces(&[shifted.clone()]),
            &DeviationOptions {
                samples: Some(5),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(shifted_unjudged.pass, None);
        assert!(shifted_unjudged.issues.is_empty());
        assert!((shifted_unjudged.to_surfaces.max - offset).abs() < 1e-10);

        let shifted_report = surface_deviation(
            &[plane.clone()],
            DeviationTarget::Surfaces(&[shifted]),
            &DeviationOptions {
                samples: Some(5),
                tolerance: Some(1e-4),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(shifted_report.pass, Some(false));
        assert!((shifted_report.to_surfaces.max - offset).abs() < 1e-10);
        assert!((shifted_report.to_target.as_ref().unwrap().max - offset).abs() < 1e-10);
        assert_eq!(shifted_report.issues.len(), 2);
        assert!(shifted_report
            .issues
            .iter()
            .all(|i| i.code == DeviationCode::DeviationExceeded));

        // Partial coverage: forward is 0, reverse sees missing half (0.5)
        let mut half = plane.clone();
        half.points[2][0] = 0.5;
        half.points[3][0] = 0.5;
        let half_report = surface_deviation(
            &[plane],
            DeviationTarget::Surfaces(&[half]),
            &DeviationOptions {
                samples: Some(5),
                tolerance: Some(1e-4),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(half_report.to_surfaces.max < 1e-9);
        assert!((half_report.to_target.as_ref().unwrap().max - 0.5).abs() < 1e-10);
        assert_eq!(half_report.pass, Some(false));
        assert!(half_report
            .issues
            .iter()
            .any(|i| i.detail_json.contains("\"side\":\"toTarget\"")));
    }

    #[test]
    fn nurbs_vs_triangle_soup_zero_and_cylinder_sagitta() {
        // Zero deviation: unit plane vs exact two-triangle quad
        let plane = unit_plane();
        let quad_pos = vec![
            0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0,
        ];
        let quad_idx = vec![0u32, 1, 2, 0, 2, 3];
        let flat = surface_deviation(
            &[plane],
            DeviationTarget::Mesh {
                positions: &quad_pos,
                indices: &quad_idx,
            },
            &DeviationOptions {
                samples: Some(5),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(flat.pass, None);
        assert!(flat.to_surfaces.max < 1e-12);
        assert!(flat.to_target.as_ref().unwrap().max < 1e-12);

        // Coarse quarter-cylinder triangle soup: centroids sit radially inside cylinder
        let radius = 0.4;
        let cyl = quarter_cylinder_z(radius, 0.0, 1.0);
        let verts = [
            surface_point(&cyl, 0.0, 0.0),
            surface_point(&cyl, 1.0, 0.0),
            surface_point(&cyl, 1.0, 1.0),
            surface_point(&cyl, 0.0, 1.0),
        ];
        let pos: Vec<f64> = verts.iter().flat_map(|v| v.iter().copied()).collect();
        let idx = vec![0u32, 1, 2, 0, 2, 3];
        let mut expected = 0.0f64;
        for tri in idx.chunks_exact(3) {
            let a = verts[tri[0] as usize];
            let b = verts[tri[1] as usize];
            let c = verts[tri[2] as usize];
            let cx = (a[0] + b[0] + c[0]) / 3.0;
            let cy = (a[1] + b[1] + c[1]) / 3.0;
            expected = expected.max(radius - (cx * cx + cy * cy).sqrt());
        }
        let report = surface_deviation(
            &[cyl],
            DeviationTarget::Mesh {
                positions: &pos,
                indices: &idx,
            },
            &DeviationOptions {
                samples: Some(2),
                tolerance: Some(1.0),
                bands: Some(vec![0.001, 0.05, 0.2]),
            },
        )
        .unwrap();
        assert_eq!(report.pass, Some(true));
        assert_eq!(report.to_surfaces.count, 6);
        assert!((report.to_surfaces.max - expected).abs() < 1e-12);
        assert!((report.to_surfaces.bands[0].share - 4.0 / 6.0).abs() < 1e-12);
        assert!((report.to_surfaces.bands[1].share - 4.0 / 6.0).abs() < 1e-12);
        assert!((report.to_surfaces.bands[2].share - 1.0).abs() < 1e-12);
        assert_eq!(report.to_target.as_ref().unwrap().max, 0.0);
    }

    #[test]
    fn empty_input_reports_nothing_checked_and_invalid_options_fail() {
        let plane = unit_plane();
        let empty = surface_deviation(
            &[plane.clone()],
            DeviationTarget::Points(&[]),
            &DeviationOptions::default(),
        )
        .unwrap();
        assert_eq!(empty.pass, Some(false));
        assert_eq!(empty.tolerance, None);
        assert_eq!(empty.issues.len(), 1);
        assert_eq!(empty.issues[0].code, DeviationCode::NothingChecked);

        // Invalid options
        assert!(surface_deviation(
            &[plane.clone()],
            DeviationTarget::Points(&[]),
            &DeviationOptions {
                tolerance: Some(0.0),
                ..Default::default()
            },
        )
        .is_err());
        assert!(surface_deviation(
            &[plane.clone()],
            DeviationTarget::Points(&[]),
            &DeviationOptions {
                samples: Some(1),
                ..Default::default()
            },
        )
        .is_err());
        assert!(surface_deviation(
            &[plane],
            DeviationTarget::Points(&[]),
            &DeviationOptions {
                bands: Some(vec![0.2, 0.1]),
                ..Default::default()
            },
        )
        .is_err());
    }
}
