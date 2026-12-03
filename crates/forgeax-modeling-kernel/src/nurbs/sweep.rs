//! Single-rail (RMF / fixed-up) and two-rail (birail) arc-length NURBS surface sweeps,
//! matching `packages/modeling/src/nurbs-sweep.ts`.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use crate::ops::bevel_full::BevelError;

use super::algebra::compatible_curves;
use super::basis::{check_curve, domain};
use super::construct::loft_surface;
use super::eval::{curve_derivatives, curve_point, surface_point};
use super::types::{
    degenerate_geometry, failed_precondition, fmt_json_f64, fmt_json_slice, invalid_arg,
    LoftSurfaceOptions, NurbsCurve, NurbsSurface, P3,
};

const ARC_SAMPLES: usize = 256;
const GAP_SAMPLES: usize = 512;
const PROFILE_SAMPLES: usize = 8;

/// Frame selection along a single-rail sweep.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum SweepFrameMode {
    /// Rotation-minimizing frame via Wang et al. double reflection (default).
    #[default]
    Rmf,
    /// Frame aligned to a fixed up direction.
    Up(P3),
}

/// Options for `sweep_surface`.
#[derive(Debug, Clone, Default)]
pub struct RailSweepOptions {
    /// Normalized arc-length station of each section, strictly increasing in `[0, 1]`.
    pub parameters: Option<Vec<f64>>,
    /// Rotation-minimizing frame (default) or a frame aligned to a fixed up vector.
    pub frame: SweepFrameMode,
    /// Maximum measured between-station deviation in meters (default `1e-5`).
    pub tolerance: Option<f64>,
    /// Maximum loft stations (default `65`).
    pub max_stations: Option<usize>,
    /// Degree along the rail (default `3`).
    pub degree: Option<usize>,
}

/// Result of `sweep_surface`.
#[derive(Debug, Clone, PartialEq)]
pub struct RailSweepResult {
    pub surface: NurbsSurface,
    pub stations: usize,
    pub deviation: f64,
    pub converged: bool,
}

/// Section scaling policy for `birail_surface`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BirailScale {
    /// Scale the section uniformly by the chord ratio (default).
    #[default]
    Uniform,
    /// Scale only along the rail-to-rail chord width.
    Width,
}

/// Options for `birail_surface`.
#[derive(Debug, Clone, Default)]
pub struct BirailOptions {
    /// Normalized arc-length station of each section, strictly increasing in `[0, 1]`.
    pub parameters: Option<Vec<f64>>,
    /// Maximum measured between-station deviation and rail gap in meters (default `1e-5`).
    pub tolerance: Option<f64>,
    /// Maximum loft stations (default `65`).
    pub max_stations: Option<usize>,
    /// Degree along the rails (default `3`).
    pub degree: Option<usize>,
    /// Scaling mode (default `BirailScale::Uniform`).
    pub scale: BirailScale,
}

/// Result of `birail_surface`.
#[derive(Debug, Clone, PartialEq)]
pub struct BirailResult {
    pub surface: NurbsSurface,
    pub stations: usize,
    pub deviation: f64,
    pub converged: bool,
    pub rail_gap: [f64; 2],
}

#[derive(Debug, Clone, Copy)]
struct Frame {
    origin: P3,
    x: P3,
    y: P3,
    z: P3,
    chord_length: Option<f64>,
}

struct RailTable<'a> {
    curve: &'a NurbsCurve,
    parameters: Vec<f64>,
    points: Vec<P3>,
    lengths: Vec<f64>,
    tangents: Vec<P3>,
    total_length: f64,
}

struct LocalSection {
    degree: usize,
    knots: Vec<f64>,
    points: Vec<P3>,
    weights: Vec<f64>,
    rational: bool,
    chord_length: f64,
}

struct Profile {
    points: Vec<P3>,
    weights: Vec<f64>,
    rational: bool,
    degree: usize,
    knots: Vec<f64>,
    reference_length: f64,
}

struct SweepConfiguration {
    parameters: Vec<f64>,
    tolerance: f64,
    max_stations: usize,
    degree: usize,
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
fn cross3(a: P3, b: P3) -> P3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn length3(v: P3) -> f64 {
    dot3(v, v).sqrt()
}

#[inline]
fn unit3(v: P3) -> Option<P3> {
    let mag = length3(v);
    if !(mag > 0.0) || !mag.is_finite() {
        return None;
    }
    Some(scale3(v, 1.0 / mag))
}

#[inline]
fn distance3(a: P3, b: P3) -> f64 {
    length3(sub3(a, b))
}

#[inline]
fn mix(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

#[inline]
fn mix_point(a: P3, b: P3, t: f64) -> P3 {
    [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
}

fn stable_perpendicular(tangent: P3) -> P3 {
    let ax = tangent[0].abs();
    let ay = tangent[1].abs();
    let az = tangent[2].abs();
    let axis = if ax <= ay && ax <= az {
        [1.0, 0.0, 0.0]
    } else if ay <= az {
        [0.0, 1.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    unit3(sub3(axis, scale3(tangent, dot3(axis, tangent)))).unwrap()
}

fn projected_unit(v: P3, normal: P3) -> Option<P3> {
    unit3(sub3(v, scale3(normal, dot3(v, normal))))
}

fn tangent_from_difference(points: &[P3], index: usize) -> Option<P3> {
    let last = points.len() - 1;
    if index > 0 && index < last {
        if let Some(c) = unit3(sub3(points[index + 1], points[index - 1])) {
            return Some(c);
        }
    }
    if index < last {
        if let Some(f) = unit3(sub3(points[index + 1], points[index])) {
            return Some(f);
        }
    }
    if index > 0 {
        if let Some(b) = unit3(sub3(points[index], points[index - 1])) {
            return Some(b);
        }
    }
    for offset in 1..=last {
        let lo = index.saturating_sub(offset);
        let hi = (index + offset).min(last);
        if let Some(n) = unit3(sub3(points[hi], points[lo])) {
            return Some(n);
        }
    }
    None
}

fn speed(curve: &NurbsCurve, parameter: f64) -> f64 {
    length3(curve_derivatives(curve, parameter, 1)[1])
}

fn integrate_speed(curve: &NurbsCurve, from: f64, to: f64) -> f64 {
    if to == from {
        return 0.0;
    }
    let middle = (from + to) / 2.0;
    ((to - from) * (speed(curve, from) + 4.0 * speed(curve, middle) + speed(curve, to))) / 6.0
}

fn make_rail_table(curve: &NurbsCurve) -> Result<RailTable<'_>, BevelError> {
    let (start, end) = domain(curve);
    let mut parameters = vec![0.0; ARC_SAMPLES + 1];
    let mut points = vec![[0.0; 3]; ARC_SAMPLES + 1];
    let mut lengths = vec![0.0; ARC_SAMPLES + 1];
    let mut tangents = vec![[0.0; 3]; ARC_SAMPLES + 1];
    for i in 0..=ARC_SAMPLES {
        let t = mix(start, end, (i as f64) / (ARC_SAMPLES as f64));
        parameters[i] = t;
        points[i] = curve_point(curve, t);
        if i > 0 {
            lengths[i] = lengths[i - 1] + integrate_speed(curve, parameters[i - 1], t);
        }
    }
    let total_length = lengths[ARC_SAMPLES];
    if !(total_length > 0.0) || !total_length.is_finite() {
        return Err(degenerate_geometry(
            "the rail has positive finite arc length",
            format!("{{\"length\":{}}}", fmt_json_f64(total_length)),
            None,
        ));
    }
    for i in 0..=ARC_SAMPLES {
        let derivative = curve_derivatives(curve, parameters[i], 1)[1];
        let Some(t) = unit3(derivative).or_else(|| tangent_from_difference(&points, i)) else {
            return Err(degenerate_geometry(
                "the rail has a defined tangent",
                format!("{{\"sample\":{i}}}"),
                None,
            ));
        };
        tangents[i] = t;
    }
    Ok(RailTable {
        curve,
        parameters,
        points,
        lengths,
        tangents,
        total_length,
    })
}

fn locate(table: &RailTable<'_>, station: f64) -> (usize, f64, f64) {
    let target = station * table.total_length;
    if station <= 0.0 {
        return (0, 0.0, table.parameters[0]);
    }
    if station >= 1.0 {
        return (ARC_SAMPLES - 1, 1.0, table.parameters[ARC_SAMPLES]);
    }
    let mut lo = 0usize;
    let mut hi = ARC_SAMPLES;
    while lo + 1 < hi {
        let mid = (lo + hi) >> 1;
        if table.lengths[mid] < target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let low_parameter = table.parameters[lo];
    let high_parameter = table.parameters[hi];
    let span = table.lengths[hi] - table.lengths[lo];
    let alpha = if span > 0.0 {
        (target - table.lengths[lo]) / span
    } else {
        0.0
    };
    let mut lower = low_parameter;
    let mut upper = high_parameter;
    let mut parameter = mix(low_parameter, high_parameter, alpha);
    for _ in 0..48 {
        let length_at_parameter = table.lengths[lo] + integrate_speed(table.curve, low_parameter, parameter);
        if length_at_parameter < target {
            lower = parameter;
        } else {
            upper = parameter;
        }
        parameter = (lower + upper) / 2.0;
    }
    (lo, alpha, parameter)
}

fn point_and_tangent(table: &RailTable<'_>, station: f64) -> (P3, P3, usize) {
    let (index, alpha, parameter) = locate(table, station);
    let point = curve_point(table.curve, parameter);
    let derivative = curve_derivatives(table.curve, parameter, 1)[1];
    let tangent = unit3(derivative)
        .or_else(|| unit3(mix_point(table.tangents[index], table.tangents[index + 1], alpha)))
        .unwrap_or(table.tangents[index]);
    (point, tangent, index)
}

fn double_reflect(
    x: P3,
    from_point: P3,
    from_tangent: P3,
    to_point: P3,
    to_tangent: P3,
) -> P3 {
    let chord = sub3(to_point, from_point);
    let chord_sq = dot3(chord, chord);
    let mut reflected_x = x;
    let mut reflected_tangent = from_tangent;
    if chord_sq > 0.0 {
        reflected_x = sub3(x, scale3(chord, (2.0 * dot3(chord, x)) / chord_sq));
        reflected_tangent = sub3(
            from_tangent,
            scale3(chord, (2.0 * dot3(chord, from_tangent)) / chord_sq),
        );
    }
    let correction = sub3(to_tangent, reflected_tangent);
    let correction_sq = dot3(correction, correction);
    if correction_sq > 0.0 {
        reflected_x = sub3(
            reflected_x,
            scale3(correction, (2.0 * dot3(correction, reflected_x)) / correction_sq),
        );
    }
    projected_unit(reflected_x, to_tangent).unwrap_or_else(|| stable_perpendicular(to_tangent))
}

fn rmf_axes(table: &RailTable<'_>) -> Vec<P3> {
    let mut axes = vec![[0.0; 3]; ARC_SAMPLES + 1];
    axes[0] = stable_perpendicular(table.tangents[0]);
    for i in 1..=ARC_SAMPLES {
        axes[i] = double_reflect(
            axes[i - 1],
            table.points[i - 1],
            table.tangents[i - 1],
            table.points[i],
            table.tangents[i],
        );
    }
    axes
}

fn sweep_frame(
    table: &RailTable<'_>,
    station: f64,
    axes: &[P3],
    up: Option<P3>,
) -> Result<Frame, BevelError> {
    let (point, tangent, index) = point_and_tangent(table, station);
    let (x, y) = if let Some(up_vec) = up {
        let Some(up_axis) = projected_unit(up_vec, tangent) else {
            return Err(degenerate_geometry(
                "the fixed up direction is not parallel to the rail tangent",
                format!("{{\"station\":{}}}", fmt_json_f64(station)),
                None,
            ));
        };
        let x_axis = unit3(cross3(up_axis, tangent)).unwrap_or_else(|| stable_perpendicular(tangent));
        (x_axis, up_axis)
    } else {
        let x_axis = double_reflect(
            axes[index],
            table.points[index],
            table.tangents[index],
            point,
            tangent,
        );
        let y_axis = unit3(cross3(tangent, x_axis)).unwrap_or_else(|| stable_perpendicular(tangent));
        (x_axis, y_axis)
    };
    Ok(Frame {
        origin: point,
        x,
        y,
        z: tangent,
        chord_length: None,
    })
}

fn birail_frame(
    rail_a: &RailTable<'_>,
    rail_b: &RailTable<'_>,
    station: f64,
) -> Result<Frame, BevelError> {
    let (a_pt, a_tan, _) = point_and_tangent(rail_a, station);
    let (b_pt, b_tan, _) = point_and_tangent(rail_b, station);
    let chord = sub3(b_pt, a_pt);
    let chord_length = length3(chord);
    if !(chord_length > 0.0) || !chord_length.is_finite() {
        return Err(degenerate_geometry(
            "the rails have positive separation at every station",
            format!(
                "{{\"station\":{},\"chordLength\":{}}}",
                fmt_json_f64(station),
                fmt_json_f64(chord_length)
            ),
            None,
        ));
    }
    let x = scale3(chord, 1.0 / chord_length);
    let z = projected_unit(add3(a_tan, b_tan), x)
        .or_else(|| projected_unit(a_tan, x))
        .or_else(|| projected_unit(b_tan, x));
    let Some(z_axis) = z else {
        return Err(degenerate_geometry(
            "the mean rail tangent defines the birail frame",
            format!("{{\"station\":{}}}", fmt_json_f64(station)),
            None,
        ));
    };
    let y = unit3(cross3(z_axis, x)).unwrap_or_else(|| stable_perpendicular(x));
    Ok(Frame {
        origin: a_pt,
        x,
        y,
        z: z_axis,
        chord_length: Some(chord_length),
    })
}

fn section_parameters(count: usize, supplied: Option<&[f64]>) -> Result<Vec<f64>, BevelError> {
    if let Some(s) = supplied {
        if s.len() != count {
            return Err(invalid_arg(
                "parameters has one station per section",
                format!("{{\"expected\":{count},\"actual\":{}}}", s.len()),
            ));
        }
    }
    let parameters: Vec<f64> = match supplied {
        Some(s) => s.to_vec(),
        None => {
            if count == 1 {
                vec![0.0]
            } else {
                (0..count)
                    .map(|i| (i as f64) / ((count - 1) as f64))
                    .collect()
            }
        }
    };
    if parameters.iter().any(|&v| !v.is_finite() || v < 0.0 || v > 1.0) {
        return Err(invalid_arg(
            "section parameters are finite and in [0, 1]",
            format!("{{\"parameters\":{}}}", fmt_json_slice(&parameters)),
        ));
    }
    for i in 1..parameters.len() {
        if parameters[i] <= parameters[i - 1] {
            return Err(invalid_arg(
                "section parameters increase strictly",
                format!("{{\"at\":{i}}}"),
            ));
        }
    }
    if count == 1 && parameters[0] != 0.0 {
        return Err(invalid_arg(
            "a single section is authored at station 0",
            format!("{{\"parameter\":{}}}", fmt_json_f64(parameters[0])),
        ));
    }
    Ok(parameters)
}

fn configuration(
    sections: &[NurbsCurve],
    parameters: Option<&[f64]>,
    tolerance: Option<f64>,
    max_stations: Option<usize>,
    degree: Option<usize>,
) -> Result<SweepConfiguration, BevelError> {
    if sections.is_empty() {
        return Err(invalid_arg(
            "at least one section curve is required",
            "{}".to_string(),
        ));
    }
    let params = section_parameters(sections.len(), parameters)?;
    let tol = tolerance.unwrap_or(1e-5);
    if !tol.is_finite() || tol <= 0.0 {
        return Err(invalid_arg(
            "tolerance is finite and > 0",
            format!("{{\"tolerance\":{}}}", fmt_json_f64(tol)),
        ));
    }
    let deg = degree.unwrap_or(3);
    if deg < 1 {
        return Err(invalid_arg(
            "degree is an integer >= 1",
            format!("{{\"degree\":{deg}}}"),
        ));
    }
    let max_st = max_stations.unwrap_or(65);
    if max_st < 2 {
        return Err(invalid_arg(
            "maxStations is an integer >= 2",
            format!("{{\"maxStations\":{max_st}}}"),
        ));
    }
    Ok(SweepConfiguration {
        parameters: params,
        tolerance: tol,
        max_stations: max_st,
        degree: deg,
    })
}

fn initial_stations(parameters: &[f64], degree: usize) -> Vec<f64> {
    let mut set = BTreeSet::new();
    set.insert(OrderedF64::new(0.0));
    set.insert(OrderedF64::new(1.0));
    for &p in parameters {
        set.insert(OrderedF64::new(p));
    }
    let mut stations: Vec<f64> = set.into_iter().map(|v| v.0).collect();
    let target = (degree + 1).max(stations.len()).max(2);
    while stations.len() < target {
        let mut best = 0usize;
        let mut gap = -1.0_f64;
        for i in 0..(stations.len() - 1) {
            let width = stations[i + 1] - stations[i];
            if width > gap {
                best = i;
                gap = width;
            }
        }
        let mid = (stations[best] + stations[best + 1]) / 2.0;
        stations.insert(best + 1, mid);
    }
    stations
}

fn refine_stations(stations: &[f64]) -> Vec<f64> {
    let mut refined = vec![0.0; 2 * stations.len() - 1];
    for i in 0..(stations.len() - 1) {
        refined[2 * i] = stations[i];
        refined[2 * i + 1] = (stations[i] + stations[i + 1]) / 2.0;
    }
    let last = refined.len() - 1;
    refined[last] = stations[stations.len() - 1];
    refined
}

fn local_sections<F, C>(
    sections: &[NurbsCurve],
    parameters: &[f64],
    frame_at: &F,
    normalize_chord: bool,
    mut check_endpoints: Option<C>,
) -> Result<Vec<LocalSection>, BevelError>
where
    F: Fn(f64) -> Result<Frame, BevelError>,
    C: FnMut(&NurbsCurve, usize, f64) -> Result<f64, BevelError>,
{
    for section in sections {
        check_curve(section)?;
    }
    if let Some(ref mut checker) = check_endpoints {
        for (i, section) in sections.iter().enumerate() {
            checker(section, i, parameters[i])?;
        }
    }
    let compatible = compatible_curves(sections);
    let reference_knots = compatible[0].knots.clone();
    let reference_degree = compatible[0].degree;
    let rational = compatible.iter().any(|s| s.weights.is_some());

    let mut local = Vec::with_capacity(compatible.len());
    for (k, source) in compatible.iter().enumerate() {
        let frame = frame_at(parameters[k])?;
        let chord_length = frame.chord_length.unwrap_or(1.0);
        let x_div = if normalize_chord { chord_length } else { 1.0 };
        let mut points = Vec::with_capacity(source.points.len());
        let mut weights = Vec::with_capacity(source.points.len());
        for (i, &pt) in source.points.iter().enumerate() {
            let delta = sub3(pt, frame.origin);
            points.push([
                dot3(delta, frame.x) / x_div,
                dot3(delta, frame.y),
                dot3(delta, frame.z),
            ]);
            weights.push(source.weights.as_ref().map_or(1.0, |ws| ws[i]));
        }
        local.push(LocalSection {
            degree: reference_degree,
            knots: reference_knots.clone(),
            points,
            weights,
            rational,
            chord_length,
        });
    }
    Ok(local)
}

fn blend_profile(sections: &[LocalSection], parameters: &[f64], station: f64) -> Profile {
    if sections.len() == 1 {
        let s = &sections[0];
        return Profile {
            points: s.points.clone(),
            weights: s.weights.clone(),
            rational: s.rational,
            degree: s.degree,
            knots: s.knots.clone(),
            reference_length: s.chord_length,
        };
    }
    let mut hi = 1usize;
    while hi < parameters.len() - 1 && station > parameters[hi] {
        hi += 1;
    }
    let lo = hi - 1;
    let a = &sections[lo];
    let b = &sections[hi];
    let t0 = parameters[lo];
    let t1 = parameters[hi];
    let alpha = if station <= t0 {
        0.0
    } else if station >= t1 {
        1.0
    } else {
        (station - t0) / (t1 - t0)
    };
    let points = a
        .points
        .iter()
        .zip(&b.points)
        .map(|(&pa, &pb)| mix_point(pa, pb, alpha))
        .collect();
    let weights = a
        .weights
        .iter()
        .zip(&b.weights)
        .map(|(&wa, &wb)| mix(wa, wb, alpha))
        .collect();
    Profile {
        points,
        weights,
        rational: a.rational || b.rational,
        degree: a.degree,
        knots: a.knots.clone(),
        reference_length: mix(a.chord_length, b.chord_length, alpha),
    }
}

fn map_local_to_world(
    local_pt: P3,
    frame: &Frame,
    reference_length: f64,
    normalize_chord: bool,
    uniform_scale: bool,
) -> P3 {
    let x = match frame.chord_length {
        Some(cl) if normalize_chord => local_pt[0] * cl,
        _ => local_pt[0],
    };
    let side_scale = match frame.chord_length {
        Some(cl) if uniform_scale => cl / reference_length,
        _ => 1.0,
    };
    add3(
        frame.origin,
        add3(
            scale3(frame.x, x),
            add3(
                scale3(frame.y, local_pt[1] * side_scale),
                scale3(frame.z, local_pt[2] * side_scale),
            ),
        ),
    )
}

fn place_profiles<F>(
    local: &[LocalSection],
    section_params: &[f64],
    stations: &[f64],
    frame_at: &F,
    normalize_chord: bool,
    uniform_scale: bool,
) -> Result<Vec<NurbsCurve>, BevelError>
where
    F: Fn(f64) -> Result<Frame, BevelError>,
{
    let mut curves = Vec::with_capacity(stations.len());
    for &station in stations {
        let frame = frame_at(station)?;
        let profile = blend_profile(local, section_params, station);
        let points: Vec<P3> = profile
            .points
            .iter()
            .map(|&lp| {
                map_local_to_world(
                    lp,
                    &frame,
                    profile.reference_length,
                    normalize_chord,
                    uniform_scale,
                )
            })
            .collect();
        curves.push(NurbsCurve {
            degree: profile.degree,
            points,
            weights: if profile.rational {
                Some(profile.weights)
            } else {
                None
            },
            knots: profile.knots,
        });
    }
    Ok(curves)
}

fn measure_deviation<F>(
    surface: &NurbsSurface,
    stations: &[f64],
    local: &[LocalSection],
    section_params: &[f64],
    frame_at: &F,
    normalize_chord: bool,
    uniform_scale: bool,
) -> Result<f64, BevelError>
where
    F: Fn(f64) -> Result<Frame, BevelError>,
{
    let mut deviation = 0.0_f64;
    let v_start = surface.knots_v[surface.degree_v];
    let v_end = surface.knots_v[surface.nv];
    for i in 0..(stations.len() - 1) {
        let station = (stations[i] + stations[i + 1]) / 2.0;
        let frame = frame_at(station)?;
        let profile = blend_profile(local, section_params, station);
        let local_curve = NurbsCurve {
            degree: profile.degree,
            points: profile.points,
            weights: if profile.rational {
                Some(profile.weights)
            } else {
                None
            },
            knots: profile.knots,
        };
        let v_param = mix(v_start, v_end, station);
        for j in 0..=PROFILE_SAMPLES {
            let u = (j as f64) / (PROFILE_SAMPLES as f64);
            let local_pt = curve_point(&local_curve, u);
            let exact = map_local_to_world(
                local_pt,
                &frame,
                profile.reference_length,
                normalize_chord,
                uniform_scale,
            );
            let actual = surface_point(surface, u, v_param);
            deviation = deviation.max(distance3(exact, actual));
        }
    }
    Ok(deviation)
}

fn build_surface<F, A>(
    local: &[LocalSection],
    section_params: &[f64],
    config: &SweepConfiguration,
    frame_at: &F,
    normalize_chord: bool,
    uniform_scale: bool,
    acceptable: Option<A>,
) -> Result<RailSweepResult, BevelError>
where
    F: Fn(f64) -> Result<Frame, BevelError>,
    A: Fn(&NurbsSurface) -> bool,
{
    let mut stations = initial_stations(section_params, config.degree);
    if stations.len() > config.max_stations {
        return Err(invalid_arg(
            "maxStations accommodates the degree and section stations",
            format!(
                "{{\"required\":{},\"maxStations\":{}}}",
                stations.len(),
                config.max_stations
            ),
        ));
    }
    loop {
        let curves = place_profiles(
            local,
            section_params,
            &stations,
            frame_at,
            normalize_chord,
            uniform_scale,
        )?;
        let surface = loft_surface(
            &curves,
            &LoftSurfaceOptions {
                degree: Some(config.degree),
                parametrization: None,
                parameters: Some(stations.clone()),
            },
        )?;
        let deviation = measure_deviation(
            &surface,
            &stations,
            local,
            section_params,
            frame_at,
            normalize_chord,
            uniform_scale,
        )?;
        let boundary_passed = acceptable.as_ref().map_or(true, |check| check(&surface));
        if deviation <= config.tolerance && boundary_passed {
            return Ok(RailSweepResult {
                surface,
                stations: stations.len(),
                deviation,
                converged: true,
            });
        }
        if 2 * stations.len() - 1 > config.max_stations {
            return Ok(RailSweepResult {
                surface,
                stations: stations.len(),
                deviation,
                converged: false,
            });
        }
        stations = refine_stations(&stations);
    }
}

fn validate_rail(curve: &NurbsCurve) -> Result<RailTable<'_>, BevelError> {
    check_curve(curve)?;
    make_rail_table(curve)
}

fn sweep_up(frame: SweepFrameMode) -> Result<Option<P3>, BevelError> {
    match frame {
        SweepFrameMode::Rmf => Ok(None),
        SweepFrameMode::Up(up) => {
            if !up.iter().all(|v| v.is_finite()) {
                return Err(invalid_arg(
                    "frame up vector is finite",
                    format!("{{\"up\":{}}}", fmt_json_slice(&up)),
                ));
            }
            let Some(normalized) = unit3(up) else {
                return Err(invalid_arg(
                    "frame up vector is non-zero",
                    format!("{{\"up\":{}}}", fmt_json_slice(&up)),
                ));
            };
            Ok(Some(normalized))
        }
    }
}

/// Sweep compatible sections along a single rail using a rotation-minimizing or fixed-up frame.
pub fn sweep_surface(
    rail: &NurbsCurve,
    sections: &[NurbsCurve],
    options: &RailSweepOptions,
) -> Result<RailSweepResult, BevelError> {
    let config = configuration(
        sections,
        options.parameters.as_deref(),
        options.tolerance,
        options.max_stations,
        options.degree,
    )?;
    let up = sweep_up(options.frame)?;
    let table = validate_rail(rail)?;
    let axes = rmf_axes(&table);
    let frame_at = |station: f64| sweep_frame(&table, station, &axes, up);
    let local = local_sections::<_, fn(&NurbsCurve, usize, f64) -> Result<f64, BevelError>>(
        sections,
        &config.parameters,
        &frame_at,
        false,
        None,
    )?;
    build_surface::<_, fn(&NurbsSurface) -> bool>(
        &local,
        &config.parameters,
        &config,
        &frame_at,
        false,
        false,
        None,
    )
}

fn check_birail_section(
    section: &NurbsCurve,
    index: usize,
    station: f64,
    rail_a: &RailTable<'_>,
    rail_b: &RailTable<'_>,
    tolerance: f64,
) -> Result<f64, BevelError> {
    let frame = birail_frame(rail_a, rail_b, station)?;
    let (start, end) = domain(section);
    let section_start = curve_point(section, start);
    let section_end = curve_point(section, end);
    let rail_start = frame.origin;
    let rail_end = curve_point(rail_b.curve, locate(rail_b, station).2);
    let gap_a = distance3(section_start, rail_start);
    if gap_a > tolerance {
        return Err(failed_precondition(
            "section starts on rail A within tolerance",
            format!(
                "{{\"section\":{index},\"rail\":\"A\",\"gap\":{}}}",
                fmt_json_f64(gap_a)
            ),
            None,
        ));
    }
    let gap_b = distance3(section_end, rail_end);
    if gap_b > tolerance {
        return Err(failed_precondition(
            "section ends on rail B within tolerance",
            format!(
                "{{\"section\":{index},\"rail\":\"B\",\"gap\":{}}}",
                fmt_json_f64(gap_b)
            ),
            None,
        ));
    }
    Ok(gap_a.max(gap_b))
}

fn measure_rail_gaps(
    surface: &NurbsSurface,
    rail_a: &RailTable<'_>,
    rail_b: &RailTable<'_>,
) -> [f64; 2] {
    let mut gap_a = 0.0_f64;
    let mut gap_b = 0.0_f64;
    let v_start = surface.knots_v[surface.degree_v];
    let v_end = surface.knots_v[surface.nv];
    for i in 0..=GAP_SAMPLES {
        let station = (i as f64) / (GAP_SAMPLES as f64);
        let surface_station = mix(v_start, v_end, station);
        let point_a = curve_point(rail_a.curve, locate(rail_a, station).2);
        let point_b = curve_point(rail_b.curve, locate(rail_b, station).2);
        gap_a = gap_a.max(distance3(surface_point(surface, 0.0, surface_station), point_a));
        gap_b = gap_b.max(distance3(surface_point(surface, 1.0, surface_station), point_b));
    }
    [gap_a, gap_b]
}

/// Build a surface swept between two rails, with sections constrained to start on `rail_a`
/// and end on `rail_b`.
pub fn birail_surface(
    rail_a: &NurbsCurve,
    rail_b: &NurbsCurve,
    sections: &[NurbsCurve],
    options: &BirailOptions,
) -> Result<BirailResult, BevelError> {
    let config = configuration(
        sections,
        options.parameters.as_deref(),
        options.tolerance,
        options.max_stations,
        options.degree,
    )?;
    let table_a = validate_rail(rail_a)?;
    let table_b = validate_rail(rail_b)?;
    for i in 0..=ARC_SAMPLES {
        let station = (i as f64) / (ARC_SAMPLES as f64);
        let (a, _, _) = point_and_tangent(&table_a, station);
        let (b, _, _) = point_and_tangent(&table_b, station);
        if !(distance3(a, b) > 0.0) {
            return Err(degenerate_geometry(
                "the birail curves do not touch",
                format!("{{\"station\":{}}}", fmt_json_f64(station)),
                None,
            ));
        }
    }
    let frame_at = |station: f64| birail_frame(&table_a, &table_b, station);
    let check_endpoints = |section: &NurbsCurve, index: usize, station: f64| {
        check_birail_section(section, index, station, &table_a, &table_b, config.tolerance)
    };
    let local = local_sections(
        sections,
        &config.parameters,
        &frame_at,
        true,
        Some(check_endpoints),
    )?;
    let tol = config.tolerance;
    let built = build_surface(
        &local,
        &config.parameters,
        &config,
        &frame_at,
        true,
        options.scale == BirailScale::Uniform,
        Some(|surface: &NurbsSurface| {
            let gaps = measure_rail_gaps(surface, &table_a, &table_b);
            gaps[0] <= tol && gaps[1] <= tol
        }),
    )?;
    let rail_gap = measure_rail_gaps(&built.surface, &table_a, &table_b);
    Ok(BirailResult {
        surface: built.surface,
        stations: built.stations,
        deviation: built.deviation,
        converged: built.converged,
        rail_gap,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nurbs::basis::check_surface;
    use std::f64::consts::{FRAC_1_SQRT_2, SQRT_2};

    fn line(a: P3, b: P3) -> NurbsCurve {
        NurbsCurve {
            degree: 1,
            points: vec![a, b],
            weights: None,
            knots: vec![0.0, 0.0, 1.0, 1.0],
        }
    }

    fn quarter_arc(radius: f64, z: f64) -> NurbsCurve {
        NurbsCurve {
            degree: 2,
            points: vec![[radius, 0.0, z], [radius, radius, z], [0.0, radius, z]],
            weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    fn control_arc(start: P3, end: P3, middle: P3) -> NurbsCurve {
        NurbsCurve {
            degree: 2,
            points: vec![start, middle, end],
            weights: Some(vec![1.0, FRAC_1_SQRT_2, 1.0]),
            knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
        }
    }

    #[test]
    fn sweeps_rational_quarter_circle_into_exact_cylinder() {
        let radius = 2.75;
        let rail = line([0.0, 0.0, 0.0], [0.0, 0.0, 4.0]);
        let res = sweep_surface(
            &rail,
            &[quarter_arc(radius, 0.0)],
            &RailSweepOptions {
                tolerance: Some(1e-5),
                ..RailSweepOptions::default()
            },
        )
        .unwrap();
        assert!(check_surface(&res.surface).is_ok());
        assert_eq!(res.stations, 4);
        assert!(res.deviation <= 1e-9);
        assert!(res.converged);
        for i in 0..=24 {
            let u = (i as f64) / 24.0;
            for j in 0..=12 {
                let v = (j as f64) / 12.0;
                let p = surface_point(&res.surface, u, v);
                assert!(((p[0] * p[0] + p[1] * p[1]).sqrt() - radius).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn transports_radial_section_around_quarter_circle_rail_and_fixed_up() {
        let rail_radius = 5.0;
        let rail = quarter_arc(rail_radius, 0.0);
        let section = line([rail_radius + 1.0, 0.0, 0.0], [rail_radius + 2.0, 0.0, 0.0]);
        let res = sweep_surface(
            &rail,
            &[section.clone()],
            &RailSweepOptions {
                tolerance: Some(2e-3),
                ..RailSweepOptions::default()
            },
        )
        .unwrap();
        assert!(check_surface(&res.surface).is_ok());
        assert!(res.converged);
        assert!(res.deviation <= 2e-3);
        let mut worst = 0.0_f64;
        for i in 0..=20 {
            let u = (i as f64) / 20.0;
            for j in 0..=100 {
                let v = (j as f64) / 100.0;
                let p = surface_point(&res.surface, u, v);
                worst = worst.max(((p[0] * p[0] + p[1] * p[1]).sqrt() - (rail_radius + 1.0 + u)).abs());
            }
        }
        assert!(worst <= 3e-4);

        // Fixed-up mode along the same planar rail with up = +Z
        let up_res = sweep_surface(
            &rail,
            &[section],
            &RailSweepOptions {
                frame: SweepFrameMode::Up([0.0, 0.0, 1.0]),
                tolerance: Some(2e-3),
                ..RailSweepOptions::default()
            },
        )
        .unwrap();
        assert!(up_res.converged);
    }

    #[test]
    fn birail_parallel_annulus_uniform_and_width_scaling() {
        let a = line([0.0, 0.0, 0.0], [0.0, 0.0, 3.0]);
        let b = line([2.0, 0.0, 0.0], [2.0, 0.0, 3.0]);
        let section = control_arc([0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let res = birail_surface(
            &a,
            &b,
            &[section.clone()],
            &BirailOptions {
                tolerance: Some(1e-9),
                ..BirailOptions::default()
            },
        )
        .unwrap();
        assert!(check_surface(&res.surface).is_ok());
        assert!(res.converged);
        assert!(res.deviation <= 1e-9);
        assert!(res.rail_gap[0] <= 1e-9);
        assert!(res.rail_gap[1] <= 1e-9);
        for i in 0..=18 {
            let u = (i as f64) / 18.0;
            let c = curve_point(&section, u);
            for j in 0..=11 {
                let v = (j as f64) / 11.0;
                assert!(distance3(surface_point(&res.surface, u, v), [c[0], c[1], 3.0 * v]) < 1e-9);
            }
        }

        // Planar annulus between concentric quarter-circle rails
        let r1 = 3.0;
        let r2 = 6.0;
        let ann = birail_surface(
            &quarter_arc(r1, 0.0),
            &quarter_arc(r2, 0.0),
            &[line([r1, 0.0, 0.0], [r2, 0.0, 0.0])],
            &BirailOptions {
                tolerance: Some(1e-9),
                scale: BirailScale::Width,
                ..BirailOptions::default()
            },
        )
        .unwrap();
        assert!(check_surface(&ann.surface).is_ok());
        assert!(ann.rail_gap[0] <= 1e-6);
        assert!(ann.rail_gap[1] <= 2e-6);
        for i in 0..=12 {
            let u = (i as f64) / 12.0;
            for j in 0..=16 {
                let v = (j as f64) / 16.0;
                let p = surface_point(&ann.surface, u, v);
                assert!(p[2].abs() < 1e-12);
                assert!(((p[0] * p[0] + p[1] * p[1]).sqrt() - (r1 + (r2 - r1) * u)).abs() < 1e-9);
            }
        }

        // Uniform vs width-only scaling
        let ra = line([0.0, 0.0, 0.0], [0.0, 0.0, 2.0]);
        let rb = line([2.0, 0.0, 0.0], [2.0 * SQRT_2, 0.0, 2.0]);
        let sec = control_arc([0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let uniform = birail_surface(
            &ra,
            &rb,
            &[sec.clone()],
            &BirailOptions {
                scale: BirailScale::Uniform,
                tolerance: Some(1e-9),
                ..BirailOptions::default()
            },
        )
        .unwrap();
        let width = birail_surface(
            &ra,
            &rb,
            &[sec],
            &BirailOptions {
                scale: BirailScale::Width,
                tolerance: Some(1e-9),
                ..BirailOptions::default()
            },
        )
        .unwrap();
        let height_at = |s: &NurbsSurface, v: f64| {
            let pt = surface_point(s, 0.5, v);
            let c0 = surface_point(s, 0.0, v);
            let c1 = surface_point(s, 1.0, v);
            let chord = sub3(c1, c0);
            let off = sub3(pt, c0);
            let cl = length3(chord);
            let proj = dot3(off, chord) / cl;
            let ol = length3(off);
            (ol * ol - proj * proj).max(0.0).sqrt()
        };
        let h0 = height_at(&width.surface, 0.0);
        assert!((height_at(&uniform.surface, 1.0) - h0 * SQRT_2).abs() < 1e-9);
        assert!((height_at(&width.surface, 1.0) - h0).abs() < 1e-9);
    }

    #[test]
    fn multi_section_non_convergence_and_error_codes() {
        let rail = line([0.0, 0.0, 0.0], [0.0, 0.0, 2.0]);
        let first = control_arc([0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [1.0, 1.0, 0.0]);
        let second = control_arc([0.0, 0.0, 2.0], [2.0, 0.0, 2.0], [1.0, 0.5, 2.0]);
        let multi = sweep_surface(
            &rail,
            &[first.clone(), second.clone()],
            &RailSweepOptions {
                tolerance: Some(1e-9),
                ..RailSweepOptions::default()
            },
        )
        .unwrap();
        for (st, sec) in [(0.0, &first), (1.0, &second)] {
            for i in 0..=20 {
                let u = (i as f64) / 20.0;
                assert!(distance3(surface_point(&multi.surface, u, st), curve_point(sec, u)) < 1e-9);
            }
        }

        // Non-convergence when station budget exhausted
        let unconv = sweep_surface(
            &quarter_arc(4.0, 0.0),
            &[line([4.0, 0.0, 0.0], [5.0, 0.0, 0.0])],
            &RailSweepOptions {
                tolerance: Some(1e-12),
                max_stations: Some(4),
                ..RailSweepOptions::default()
            },
        )
        .unwrap();
        assert_eq!(unconv.stations, 4);
        assert!(unconv.deviation > 1e-12);
        assert!(!unconv.converged);

        // Structured error checks
        let valid_rail = line([0.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let valid_sec = line([1.0, 0.0, 0.0], [2.0, 0.0, 0.0]);
        let mut bad_rail = valid_rail.clone();
        bad_rail.knots = vec![0.0, 0.0, 1.0];
        assert_eq!(
            sweep_surface(&bad_rail, &[valid_sec.clone()], &RailSweepOptions::default())
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            sweep_surface(&valid_rail, &[], &RailSweepOptions::default())
                .unwrap_err()
                .code,
            "model-invalid-argument"
        );
        assert_eq!(
            sweep_surface(
                &valid_rail,
                &[valid_sec.clone(), valid_sec.clone()],
                &RailSweepOptions {
                    parameters: Some(vec![0.0, 0.0]),
                    ..RailSweepOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            sweep_surface(
                &valid_rail,
                &[valid_sec.clone()],
                &RailSweepOptions {
                    parameters: Some(vec![1.1]),
                    ..RailSweepOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            sweep_surface(
                &valid_rail,
                &[valid_sec.clone()],
                &RailSweepOptions {
                    tolerance: Some(0.0),
                    ..RailSweepOptions::default()
                }
            )
            .unwrap_err()
            .code,
            "model-invalid-argument"
        );
        assert_eq!(
            sweep_surface(
                &line([1.0, 1.0, 1.0], [1.0, 1.0, 1.0]),
                &[valid_sec],
                &RailSweepOptions::default()
            )
            .unwrap_err()
            .code,
            "model-degenerate"
        );

        let ra = line([0.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let rb = line([2.0, 0.0, 0.0], [2.0, 0.0, 1.0]);
        let err_a = birail_surface(
            &ra,
            &rb,
            &[line([0.1, 0.0, 0.0], [2.0, 0.0, 0.0])],
            &BirailOptions {
                tolerance: Some(0.01),
                ..BirailOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(err_a.code, "model-precondition");
        assert!(err_a.detail_json.contains("\"rail\":\"A\""));

        let err_b = birail_surface(
            &ra,
            &rb,
            &[line([0.0, 0.0, 0.0], [1.9, 0.0, 0.0])],
            &BirailOptions {
                tolerance: Some(0.01),
                ..BirailOptions::default()
            },
        )
        .unwrap_err();
        assert_eq!(err_b.code, "model-precondition");
        assert!(err_b.detail_json.contains("\"rail\":\"B\""));

        let touch_a = line([0.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let touch_b = line([0.0, 0.0, 0.0], [1.0, 0.0, 1.0]);
        assert_eq!(
            birail_surface(
                &touch_a,
                &touch_b,
                &[line([0.0, 0.0, 0.0], [0.0, 1.0, 0.0])],
                &BirailOptions::default()
            )
            .unwrap_err()
            .code,
            "model-degenerate"
        );
    }
}
