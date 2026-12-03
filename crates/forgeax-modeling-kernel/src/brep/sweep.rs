//! Rotation-minimizing frame profile sweep builder (`sweep`), matching
//! `@forgeax/engine-modeling`'s `src/brep/sweep.ts` verbatim.

use crate::brep::assembler::ShapeAssembler;
use crate::brep::build::{build_extrude, ExtrudeOptions};
use crate::brep::curves::{curve_point, curve_tangent};
use crate::brep::profile::{area2, is_point_list, ring_defect, wind_polygon};
use crate::brep::rail_shell::{build_rail_shell, place_on_frame, RailShellInput};
use crate::brep::surfaces::{frame_defect, make_frame};
use crate::brep::tolerance::ToleranceOptions;
use crate::brep::types::{
    brep_fail, json_quote, BrepDetailCode, BrepShape, Curve, Frame, BREP_LIMITS_FACES,
};
use crate::brep::vec::{cross3, dist3, dot3, scale3, sub3, unit3, P2, P3, TWO_PI};
use crate::dmath::{atan2, cos, hypot2, hypot3, sin};
use crate::nurbs::basis::check_curve;
use crate::ops::bevel_full::BevelError;

const DEFAULT_HINT: P3 = [1.0, 0.0, 0.0];
const FRAME_EPS: f64 = 1e-10;

/// Options for [`sweep`].
#[derive(Debug, Clone, PartialEq)]
pub struct SweepOptions {
    /// Closed polygonal outline in the start frame's xy plane.
    pub profile: Vec<P2>,
    /// Through holes in the profile plane.
    pub holes: Vec<Vec<P2>>,
    /// Centerline; supported kinds are line, circle, ellipse, and NURBS.
    pub path: Curve,
    /// Path interval; defaults to `[0, 1]` for line, `[0, 2*pi]` for circle/ellipse, and knot
    /// domain for NURBS.
    pub range: Option<[f64; 2]>,
    /// Number of interpolation stations for a curved path (`2` through `128`; default `17`).
    pub stations: Option<usize>,
    /// Maximum allowed station-fit error relative to the profile/path extent (default `0.06`).
    pub fit_tolerance: Option<f64>,
    /// Total rotation of the profile about the moving tangent, in radians (default `0.0`).
    pub twist: Option<f64>,
    /// Preferred x direction for the start frame (default `[1, 0, 0]`).
    pub x_hint: Option<P3>,
    pub tol: Option<f64>,
    pub max_tol: Option<f64>,
    pub label: Option<String>,
    pub role: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct Station {
    t: f64,
    point: P3,
    frame: Frame,
}

#[inline]
fn fmt_json_f64(v: f64) -> String {
    if v.is_finite() {
        format!("{v}")
    } else {
        "null".to_string()
    }
}

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn bad<T>(expected: impl Into<String>, extra_detail_json: Option<&str>) -> Result<T, BevelError> {
    brep_fail(BrepDetailCode::BadArgument, expected, extra_detail_json)
}

#[inline]
fn finite_point(p: P3) -> bool {
    p[0].is_finite() && p[1].is_finite() && p[2].is_finite()
}

fn rotate_around(v: P3, axis: P3, angle: f64) -> P3 {
    let c = cos(angle);
    let s = sin(angle);
    let k_cross_v = cross3(axis, v);
    let k_dot_v = dot3(axis, v) * (1.0 - c);
    [
        v[0] * c + k_cross_v[0] * s + axis[0] * k_dot_v,
        v[1] * c + k_cross_v[1] * s + axis[1] * k_dot_v,
        v[2] * c + k_cross_v[2] * s + axis[2] * k_dot_v,
    ]
}

fn transported(previous: &Frame, tangent: P3) -> Option<Frame> {
    let axis_raw = cross3(previous.z, tangent);
    let sine = dot3(axis_raw, axis_raw).sqrt();
    let cosine = dot3(previous.z, tangent);
    if cosine < -1.0 + FRAME_EPS {
        return None;
    }
    let mut x = previous.x;
    if sine > FRAME_EPS {
        x = rotate_around(x, scale3(axis_raw, 1.0 / sine), atan2(sine, cosine));
    }
    x = unit3(sub3(x, scale3(tangent, dot3(x, tangent))));
    if dot3(x, x).sqrt() < FRAME_EPS {
        return None;
    }
    Some(Frame {
        o: previous.o,
        x,
        y: cross3(tangent, x),
        z: tangent,
    })
}

fn frame_at(point: P3, tangent: P3, x_hint: P3) -> Frame {
    let base = make_frame(point, tangent, Some(x_hint));
    Frame { o: point, ..base }
}

fn curve_range(path: &Curve, range: Option<[f64; 2]>) -> [f64; 2] {
    if let Some(r) = range {
        return r;
    }
    match path {
        Curve::Line { .. } => [0.0, 1.0],
        Curve::Circle { .. } | Curve::Ellipse { .. } => [0.0, TWO_PI],
        Curve::Nurbs(nc) => [nc.knots[nc.degree], nc.knots[nc.points.len()]],
    }
}

fn profile_diameter(rings: &[Vec<P2>]) -> f64 {
    let mut diameter = 0.0_f64;
    for ring in rings {
        for &p in ring {
            for &q in ring {
                diameter = diameter.max(hypot2(p[0] - q[0], p[1] - q[1]));
            }
        }
    }
    diameter
}

fn box_diagonal(points: &[P3]) -> f64 {
    let mut lo = points[0];
    let mut hi = lo;
    for &p in points {
        lo = [lo[0].min(p[0]), lo[1].min(p[1]), lo[2].min(p[2])];
        hi = [hi[0].max(p[0]), hi[1].max(p[1]), hi[2].max(p[2])];
    }
    hypot3(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
}

fn path_stations(
    path: &Curve,
    t0: f64,
    t1: f64,
    count: usize,
    hint: P3,
) -> Result<Vec<Station>, BevelError> {
    let mut stations = Vec::with_capacity(count);
    let mut previous: Option<Frame> = None;
    for i in 0..count {
        let u = (i as f64) / ((count - 1) as f64);
        let t = t0 + (t1 - t0) * u;
        let point = curve_point(path, t);
        let derivative = curve_tangent(path, t);
        if !finite_point(point)
            || !finite_point(derivative)
            || dot3(derivative, derivative).sqrt() <= FRAME_EPS
        {
            return bad(
                "a finite path with a non-zero tangent at every station",
                Some(&format!("\"reason\":\"singular-path\",\"station\":{i}")),
            );
        }
        let tangent = unit3(derivative);
        let base = match previous {
            None => make_frame(point, tangent, Some(hint)),
            Some(prev) => {
                let Some(moved) = transported(&prev, tangent) else {
                    return bad(
                        "a path without a 180-degree tangent reversal between stations",
                        Some(&format!(
                            "\"reason\":\"frame-antiparallel\",\"station\":{i}"
                        )),
                    );
                };
                Frame { o: point, ..moved }
            }
        };
        let frame = frame_at(point, tangent, base.x);
        if let Some(defect) = frame_defect(&frame) {
            return bad(
                "a non-degenerate rotation-minimizing frame",
                Some(&format!(
                    "\"reason\":{},\"station\":{i}",
                    json_quote(defect)
                )),
            );
        }
        stations.push(Station { t, point, frame });
        previous = Some(base);
    }
    Ok(stations)
}

fn balance_closed_frames(stations: &[Station]) -> Result<Vec<Station>, BevelError> {
    if stations.len() > 2 {
        let first = stations[0];
        let last = stations[stations.len() - 1];
        let axis_raw = cross3(last.frame.z, first.frame.z);
        let sine = dot3(axis_raw, axis_raw).sqrt();
        let cosine = dot3(last.frame.z, first.frame.z);
        if (cosine - 1.0).abs() > 1e-8 || sine > 1e-8 {
            return bad(
                "a closed sweep path with matching end tangents",
                Some("\"reason\":\"closed-tangent-mismatch\""),
            );
        }
        let roll = atan2(
            dot3(cross3(last.frame.x, first.frame.x), first.frame.z),
            dot3(last.frame.x, first.frame.x),
        );
        let mut corrected = Vec::with_capacity(stations.len());
        for (i, &station) in stations.iter().enumerate() {
            let u = (i as f64) / ((stations.len() - 1) as f64);
            let x = rotate_around(station.frame.x, station.frame.z, roll * u);
            let frame = Frame {
                x,
                y: cross3(station.frame.z, x),
                ..station.frame
            };
            if let Some(defect) = frame_defect(&frame) {
                return bad(
                    "a non-degenerate closed-path frame correction",
                    Some(&format!(
                        "\"reason\":{},\"station\":{i}",
                        json_quote(defect)
                    )),
                );
            }
            corrected.push(Station { frame, ..station });
        }
        return Ok(corrected);
    }
    Ok(stations.to_vec())
}

fn line_sweep(
    options: &SweepOptions,
    profile: &[P2],
    holes: &[Vec<P2>],
    interval: [f64; 2],
) -> Option<Result<BrepShape, BevelError>> {
    if !matches!(options.path, Curve::Line { .. }) || options.twist.unwrap_or(0.0) != 0.0 {
        return None;
    }
    let start = curve_point(&options.path, interval[0]);
    let end = curve_point(&options.path, interval[1]);
    let delta = sub3(end, start);
    let length = dot3(delta, delta).sqrt();
    if !(length > 0.0) {
        return None;
    }
    let frame = make_frame(
        start,
        scale3(delta, 1.0 / length),
        Some(options.x_hint.unwrap_or(DEFAULT_HINT)),
    );
    if let Some(defect) = frame_defect(&frame) {
        return Some(bad(
            "an orthonormal right-handed path frame",
            Some(&format!("\"reason\":{}", json_quote(defect))),
        ));
    }
    Some(build_extrude(&ExtrudeOptions {
        profile: profile.to_vec(),
        holes: holes.to_vec(),
        depth: length,
        tol: options.tol,
        max_tol: options.max_tol,
        frame: Some(frame),
        label: Some(
            options
                .label
                .clone()
                .unwrap_or_else(|| "sweep".to_string()),
        ),
        role: options.role.clone(),
    }))
}

/// Sweeps a polygonal profile on rotation-minimizing frames.
///
/// Curved paths are represented by a NURBS loft through the requested stations; the station count
/// is an explicit approximation control, not a certified Hausdorff bound. A straight untwisted
/// path uses exact planar faces via [`build_extrude`].
pub fn sweep(options: &SweepOptions) -> Result<BrepShape, BevelError> {
    if !is_point_list(&options.profile, 3) || area2(&options.profile) == 0.0 {
        return bad(
            "a non-degenerate polygonal profile with at least 3 finite points",
            None,
        );
    }
    if options
        .holes
        .iter()
        .any(|ring| !is_point_list(ring, 3) || area2(ring) == 0.0)
    {
        return bad("holes that are non-degenerate polygonal rings", None);
    }
    if let Curve::Nurbs(ref nc) = options.path {
        check_curve(nc)?;
    }
    let range = curve_range(&options.path, options.range);
    let [t0, t1] = range;
    if !t0.is_finite() || !t1.is_finite() || !(t1 > t0) {
        return bad("a finite, increasing path parameter range", None);
    }
    let fit_tolerance = options.fit_tolerance.unwrap_or(0.06);
    if !fit_tolerance.is_finite() || !(0.0..=0.25).contains(&fit_tolerance) {
        return bad(
            "a finite fitTolerance from 0 through 0.25",
            Some(&format!("\"fitTolerance\":{}", fmt_json_f64(fit_tolerance))),
        );
    }
    let twist = options.twist.unwrap_or(0.0);
    if !twist.is_finite() {
        return bad(
            "a finite twist angle",
            Some(&format!("\"twist\":{}", fmt_json_f64(twist))),
        );
    }
    let stations_count = options.stations.unwrap_or(17);
    if !(2..=128).contains(&stations_count) {
        return bad(
            "an integer station count from 2 through 128",
            Some(&format!("\"stations\":{stations_count}")),
        );
    }

    let profile = wind_polygon(&options.profile, true);
    let mut rings: Vec<Vec<P2>> = Vec::with_capacity(1 + options.holes.len());
    rings.push(profile.clone());
    for h in &options.holes {
        rings.push(wind_polygon(h, false));
    }
    let hint = options.x_hint.unwrap_or(DEFAULT_HINT);
    if !finite_point(hint) || dot3(hint, hint).sqrt() <= FRAME_EPS {
        return bad("a finite non-zero xHint", None);
    }

    if let Some(exact_line) = line_sweep(options, &profile, &rings[1..], range) {
        return exact_line;
    }

    let path_start = curve_point(&options.path, t0);
    let path_end = curve_point(&options.path, t1);
    let path_closed = dist3(path_start, path_end) <= 1e-9;
    let sampled = path_stations(&options.path, t0, t1, stations_count, hint)?;
    let framed = if path_closed {
        balance_closed_frames(&sampled)
    } else {
        Ok(sampled)
    };
    if path_closed {
        let turns = twist / TWO_PI;
        if (turns - js_round(turns)).abs() > 1e-8 {
            return bad(
                "a closed sweep twist that is an integer number of turns",
                Some(&format!(
                    "\"reason\":\"closed-twist-mismatch\",\"twist\":{}",
                    fmt_json_f64(twist)
                )),
            );
        }
    }
    let framed_stations = framed?;
    let n_st = framed_stations.len();
    let stations: Vec<Station> = framed_stations
        .into_iter()
        .enumerate()
        .map(|(i, station)| {
            let fraction = (i as f64) / ((n_st - 1) as f64);
            let x = rotate_around(station.frame.x, station.frame.z, twist * fraction);
            Station {
                frame: Frame {
                    x,
                    y: cross3(station.frame.z, x),
                    ..station.frame
                },
                ..station
            }
        })
        .collect();

    let station_profiles: Vec<Vec<Vec<P3>>> = stations
        .iter()
        .map(|s| {
            rings
                .iter()
                .map(|ring| ring.iter().map(|&p| place_on_frame(&s.frame, p)).collect())
                .collect()
        })
        .collect();

    let extent_points: Vec<P3> = station_profiles
        .iter()
        .flat_map(|station| station.iter().flat_map(|ring| ring.iter().copied()))
        .collect();
    let path_samples: Vec<P3> = stations.iter().map(|s| s.point).collect();
    if path_samples.is_empty() || extent_points.is_empty() {
        return bad("a non-empty swept profile and path", None);
    }
    let path_extent = box_diagonal(&path_samples);
    let prof_diam = profile_diameter(&rings);

    let mut i = 0usize;
    while i + 2 < stations.len() {
        let t = (stations[i].t + stations[i + 2].t) / 2.0;
        let exact = curve_point(&options.path, t);
        let a = stations[i].point;
        let b = stations[i + 1].point;
        let c = stations[i + 2].point;
        let predicted: P3 = [
            (a[0] + 2.0 * b[0] + c[0]) / 4.0,
            (a[1] + 2.0 * b[1] + c[1]) / 4.0,
            (a[2] + 2.0 * b[2] + c[2]) / 4.0,
        ];
        let residual = dist3(exact, predicted);
        let local_chord = dist3(a, c);
        let local_limit = fit_tolerance * 1.0_f64.max(path_extent).max(local_chord).max(prof_diam);
        if residual > local_limit {
            return Err(BevelError {
                code: "model-partial",
                message: "a path approximation within fitTolerance; increase stations".to_string(),
                detail_json: format!(
                    "{{\"reason\":\"station-fit-error\",\"error\":{},\"limit\":{},\"interval\":{}}}",
                    fmt_json_f64(residual),
                    fmt_json_f64(local_limit),
                    i / 2
                ),
                hint: None,
            });
        }
        i += 2;
    }

    let diagonal = box_diagonal(&extent_points);
    let asm = ShapeAssembler::create(
        diagonal,
        ToleranceOptions {
            tol: options.tol,
            max_tol: options.max_tol,
        },
    )?;
    if let Some(defect) = ring_defect(&rings, asm.tol, "profile") {
        let ids = defect.ids_json_fields();
        let extra = if ids.is_empty() {
            format!("\"reason\":{}", json_quote(&defect.reason))
        } else {
            format!("\"reason\":{},{ids}", json_quote(&defect.reason))
        };
        return bad(defect.expected, Some(&extra));
    }

    let ring_edges: usize = rings.iter().map(Vec::len).sum();
    if ring_edges > BREP_LIMITS_FACES || ring_edges * (stations_count + 2) > BREP_LIMITS_FACES {
        return bad(
            "a sweep below the B-rep face and edge limits",
            Some("\"reason\":\"brep-limit\""),
        );
    }

    let station_params: Vec<f64> = (0..n_st)
        .map(|idx| (idx as f64) / ((n_st - 1) as f64))
        .collect();
    let path_degree = 3.min(n_st - 1);
    let first_station = &station_profiles[0];
    let last_station = &station_profiles[n_st - 1];
    let same_path_ends = dist3(stations[0].point, stations[n_st - 1].point) <= asm.tol;
    let closed = same_path_ends
        && first_station
            .iter()
            .zip(last_station.iter())
            .all(|(r0, r1)| {
                r0.iter()
                    .zip(r1.iter())
                    .all(|(&p0, &p1)| dist3(p0, p1) <= asm.tol)
            });
    if same_path_ends && !closed {
        return bad(
            "matching start and end profiles for a closed path",
            Some("\"reason\":\"closed-path-profile-mismatch\""),
        );
    }

    build_rail_shell(RailShellInput {
        asm,
        station_profiles,
        start_frame: stations[0].frame,
        end_frame: stations[n_st - 1].frame,
        station_params,
        path_degree,
        closed,
        label: options
            .label
            .clone()
            .unwrap_or_else(|| "sweep".to_string()),
        role: options.role.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brep::measure::measure;
    use crate::brep::validate::validate;
    use crate::brep::vec::{HALF_PI, PI};

    fn rect(w: f64, h: f64) -> Vec<P2> {
        vec![
            [-w / 2.0, -h / 2.0],
            [w / 2.0, -h / 2.0],
            [w / 2.0, h / 2.0],
            [-w / 2.0, h / 2.0],
        ]
    }

    #[test]
    fn straight_untwisted_sweep_produces_exact_extruded_solid() {
        let shape = sweep(&SweepOptions {
            profile: rect(2.0, 3.0),
            holes: vec![],
            path: Curve::Line {
                o: [0.0, 0.0, 0.0],
                d: [0.0, 0.0, 1.0],
            },
            range: Some([0.0, 5.0]),
            stations: None,
            fit_tolerance: None,
            twist: None,
            x_hint: None,
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap();
        assert!(validate(&shape).ok);
        let m = measure(&shape).unwrap();
        assert!((m.volume - 30.0).abs() < 1e-11);
        assert_eq!(shape.faces[0].label, "sweep.bottom");
    }

    #[test]
    fn quarter_arc_and_closed_circle_sweeps_validate_and_approximate_pappus() {
        let circle = Curve::Circle {
            frame: Frame {
                o: [0.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
            radius: 5.0,
        };
        // Open quarter arc
        let arc_shape = sweep(&SweepOptions {
            profile: rect(1.0, 1.0),
            holes: vec![],
            path: circle.clone(),
            range: Some([0.0, HALF_PI]),
            stations: Some(17),
            fit_tolerance: None,
            twist: None,
            x_hint: Some([0.0, 0.0, 1.0]),
            tol: None,
            max_tol: None,
            label: Some("arc".into()),
            role: None,
        })
        .unwrap();
        let r = validate(&arc_shape);
        assert!(r.ok, "issues: {:?}", r.issues);
        let m = measure(&arc_shape).unwrap();
        let expected_arc_vol = 1.0 * (5.0 * HALF_PI);
        assert!((m.volume - expected_arc_vol).abs() < 0.05);

        // Closed full circle (no caps, 4 wall faces)
        let ring_shape = sweep(&SweepOptions {
            profile: rect(1.0, 1.0),
            holes: vec![],
            path: circle,
            range: None,
            stations: Some(33),
            fit_tolerance: None,
            twist: Some(0.0),
            x_hint: Some([0.0, 0.0, 1.0]),
            tol: None,
            max_tol: None,
            label: Some("ring".into()),
            role: None,
        })
        .unwrap();
        let r = validate(&ring_shape);
        assert!(r.ok, "issues: {:?}", r.issues);
        assert_eq!(ring_shape.faces.len(), 4);
        let m = measure(&ring_shape).unwrap();
        let expected_ring_vol = 1.0 * (5.0 * TWO_PI);
        assert!((m.volume - expected_ring_vol).abs() < 0.1);
    }

    #[test]
    fn closed_sweep_rejects_fractional_twist() {
        let circle = Curve::Circle {
            frame: Frame {
                o: [0.0, 0.0, 0.0],
                x: [1.0, 0.0, 0.0],
                y: [0.0, 1.0, 0.0],
                z: [0.0, 0.0, 1.0],
            },
            radius: 5.0,
        };
        let err = sweep(&SweepOptions {
            profile: rect(1.0, 1.0),
            holes: vec![],
            path: circle,
            range: None,
            stations: Some(17),
            fit_tolerance: None,
            twist: Some(PI),
            x_hint: Some([0.0, 0.0, 1.0]),
            tol: None,
            max_tol: None,
            label: None,
            role: None,
        })
        .unwrap_err();
        assert_eq!(err.code, "model-invalid-argument");
        assert!(err.detail_json.contains("\"reason\":\"closed-twist-mismatch\""));
    }
}
