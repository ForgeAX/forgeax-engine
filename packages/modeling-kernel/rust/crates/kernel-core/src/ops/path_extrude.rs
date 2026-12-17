//! Region extrude along a 3D path (`path_extrude`) with exact semantic parity to
//! `@forgeax/engine-modeling`'s `path-extrude.ts` and `curve.ts` (`samplePath`, `pathFrames`).
//!
//! Places the region's boundary ring at every sampled path station in its double-reflection
//! rotation-minimizing (or fixed-up) frame with optional arc-length-ramped or per-station
//! `scale` and `twist`, stitching one wall strip per span (`side`, tagged `<label>:ring:<k>`)
//! and ending with the moved region (`top`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::f64::consts::PI;

use crate::error::KernelError;
use crate::mesh::dmath::{atan2, cos, hypot2, sin};
use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_newell, length, newell, normalize, scale, sub,
    Vec3,
};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{edge_key, CornerChannelKind, EditMesh, CHANNEL_COUNT, NONE};
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::primitives::{mark_role, set_edge_flags_between};

const MAX_REPORTED: usize = 32;

// ---- Formatting & error helpers -------------------------------------------------------------

fn fmt_i32_list(items: &[i32]) -> String {
    let mut s = String::from("[");
    for (i, &v) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&v.to_string());
    }
    s.push(']');
    s
}

fn fmt_f64_list(items: &[f64]) -> String {
    let mut s = String::from("[");
    for (i, &v) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&json_f64(v));
    }
    s.push(']');
    s
}

fn js_to_precision(v: f64, prec: usize) -> String {
    if !v.is_finite() {
        return format!("{v}");
    }
    let p = prec.max(1);
    if v == 0.0 {
        return if p == 1 {
            "0".to_string()
        } else {
            format!("0.{}", "0".repeat(p - 1))
        };
    }
    let sign = if v < 0.0 { "-" } else { "" };
    let abs = v.abs();
    let sci = format!("{abs:.*}e", p - 1);
    let Some((mant, exp_str)) = sci.split_once('e') else {
        return format!("{v}");
    };
    let Ok(exp) = exp_str.parse::<i32>() else {
        return format!("{v}");
    };
    if exp < -6 || exp >= p as i32 {
        let exp_sign = if exp >= 0 { "+" } else { "" };
        format!("{sign}{mant}e{exp_sign}{exp}")
    } else {
        let digits: String = mant.chars().filter(|&c| c != '.').collect();
        if exp < 0 {
            let zeros = (-exp - 1) as usize;
            format!("{sign}0.{}{digits}", "0".repeat(zeros))
        } else {
            let int_len = (exp + 1) as usize;
            if int_len >= digits.len() {
                format!("{sign}{digits}{}", "0".repeat(int_len - digits.len()))
            } else {
                format!("{sign}{}.{}", &digits[..int_len], &digits[int_len..])
            }
        }
    }
}

fn kernel_err_to_op_error(err: KernelError) -> OpError {
    let code = match err.code {
        crate::error::KernelErrorCode::InvalidArgument
        | crate::error::KernelErrorCode::InvalidValue => "model-invalid-argument",
        crate::error::KernelErrorCode::Precondition => "model-precondition",
        crate::error::KernelErrorCode::OpNoEffect => "model-op-no-effect",
        crate::error::KernelErrorCode::Degenerate => "model-degenerate",
        crate::error::KernelErrorCode::WorkBudget => "model-work-budget",
        _ => "model-topology",
    };
    OpError::new(code, err.reason)
}

// ---- Curve / Path sampling and double-reflection RMF frames (curve.ts) ----------------------

#[derive(Debug, Clone)]
pub struct PathBend {
    pub radius: f64,
    pub segments: f64,
}

#[derive(Debug, Clone)]
pub enum PathSpec {
    Polyline {
        points: Vec<Vec3>,
        bend: Option<PathBend>,
    },
    CatmullRom {
        points: Vec<Vec3>,
        segments: f64,
    },
    Arc {
        radius: f64,
        angle: f64,
        segments: f64,
        axis: u8,
        center: Vec3,
        start_angle: f64,
    },
    Helix {
        radius: f64,
        pitch: f64,
        turns: f64,
        axis: u8,
        center: Vec3,
        start_angle: f64,
        left_handed: bool,
        segments: Option<f64>,
        chord_tolerance: Option<f64>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameMode {
    Rmf,
    Up,
}

#[derive(Debug, Clone)]
pub enum RampSpec {
    None,
    Single(f64),
    List(Vec<f64>),
}

#[derive(Debug, Clone, Copy)]
pub struct PathFrame {
    pub point: Vec3,
    pub tangent: Vec3,
    pub x: Vec3,
    pub y: Vec3,
    pub s: f64,
    pub turn: f64,
    pub miter_axis: Vec3,
    pub miter: f64,
}

fn require_finite(name: &str, value: f64) -> Result<f64, OpError> {
    if !value.is_finite() {
        return Err(
            OpError::invalid_argument(format!("{name} is a finite number"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    Ok(value)
}

fn require_positive(name: &str, value: f64) -> Result<f64, OpError> {
    require_finite(name, value)?;
    if value <= 0.0 {
        return Err(
            OpError::invalid_argument(format!("{name} is greater than 0"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    Ok(value)
}

fn require_segments(name: &str, value: f64, minimum: u32) -> Result<usize, OpError> {
    if !value.is_finite() || value.fract() != 0.0 || value < (minimum as f64) {
        return Err(
            OpError::invalid_argument(format!("{name} is an integer >= {minimum}"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    if value > (u32::MAX as f64) {
        return Err(
            OpError::invalid_argument(format!("{name} fits in an unsigned 32-bit count"))
                .with_detail(format!("{{\"{name}\":{}}}", json_f64(value))),
        );
    }
    Ok(value as usize)
}

fn require_point(name: &str, p: Vec3) -> Result<(), OpError> {
    for c in p {
        require_finite(name, c)?;
    }
    Ok(())
}

fn require_points(name: &str, points: &[Vec3], minimum: usize) -> Result<(), OpError> {
    if points.len() < minimum {
        return Err(
            OpError::invalid_argument(format!("{name} has at least {minimum} points"))
                .with_detail(format!("{{\"count\":{}}}", points.len())),
        );
    }
    for &p in points {
        require_point(name, p)?;
    }
    Ok(())
}

fn segments_for(radius: f64, tolerance: f64, minimum: usize) -> Result<f64, OpError> {
    if !radius.is_finite() || radius <= 0.0 {
        return Err(
            OpError::invalid_argument("radius is greater than 0")
                .with_detail(format!("{{\"radius\":{}}}", json_f64(radius))),
        );
    }
    if !tolerance.is_finite() || tolerance <= 0.0 || tolerance >= 2.0 * radius {
        return Err(
            OpError::invalid_argument("tolerance is greater than 0 and less than the diameter")
                .with_detail(format!(
                    "{{\"tolerance\":{},\"radius\":{}}}",
                    json_f64(tolerance),
                    json_f64(radius)
                ))
                .with_hint(
                    "tolerance is the largest chord sagitta in meters; use a value well below the radius",
                ),
        );
    }
    let e = tolerance / radius;
    let count = (PI / atan2((e * (2.0 - e)).sqrt(), 1.0 - e)).ceil();
    Ok(count.max(minimum as f64))
}

fn resolve_segments(
    name: &str,
    explicit: Option<f64>,
    tolerance: Option<f64>,
    radius: f64,
    minimum: usize,
) -> Result<f64, OpError> {
    if explicit.is_some() == tolerance.is_some() {
        let exp_json = explicit.map(json_f64).unwrap_or_else(|| "null".to_string());
        let tol_json = tolerance.map(json_f64).unwrap_or_else(|| "null".to_string());
        return Err(
            OpError::invalid_argument(format!("exactly one of {name} and tolerance is given"))
                .with_detail(format!("{{\"{name}\":{exp_json},\"tolerance\":{tol_json}}}"))
                .with_hint(
                    "tolerance couples the resolution to the size; the segment count stays explicit",
                ),
        );
    }
    match tolerance {
        None => Ok(explicit.unwrap()),
        Some(tol) => segments_for(radius, tol, minimum),
    }
}

fn plane_axes(axis: u8) -> [Vec3; 3] {
    let k = (axis as usize).min(2);
    let e = |i: usize| -> Vec3 {
        [
            if i == 0 { 1.0 } else { 0.0 },
            if i == 1 { 1.0 } else { 0.0 },
            if i == 2 { 1.0 } else { 0.0 },
        ]
    };
    [e((k + 1) % 3), e((k + 2) % 3), e(k)]
}

fn fillet_corners(points: &[Vec3], closed: bool, bend: &PathBend) -> Result<Vec<Vec3>, OpError> {
    let radius = require_positive("bend.radius", bend.radius)?;
    let segs = require_segments("bend.segments", bend.segments, 1)?;
    let n = points.len();
    let at = |i: isize| -> Vec3 { points[(((i % (n as isize)) + (n as isize)) % (n as isize)) as usize] };

    let mut reach = Vec::with_capacity(n);
    for i in 0..n {
        if !closed && (i == 0 || i == n - 1) {
            reach.push(0.0);
            continue;
        }
        let d1 = normalize(sub(at(i as isize), at(i as isize - 1)));
        let d2 = normalize(sub(at(i as isize + 1), at(i as isize)));
        let turn = atan2(length(cross(d1, d2)), dot(d1, d2));
        if turn <= 1e-9 {
            reach.push(0.0);
        } else {
            reach.push((radius * sin(turn / 2.0)) / cos(turn / 2.0));
        }
    }

    let spans = if closed { n } else { n - 1 };
    for i in 0..spans {
        let span = length(sub(at(i as isize + 1), at(i as isize)));
        let needed = reach[i] + reach[(i + 1) % n];
        if needed > span {
            return Err(
                OpError::invalid_argument("neighbouring corner bends fit on the span between them")
                    .with_detail(format!(
                        "{{\"span\":{i},\"length\":{},\"needed\":{}}}",
                        json_f64(span),
                        json_f64(needed)
                    ))
                    .with_hint("reduce bend.radius or move the corners apart"),
            );
        }
    }

    let mut out = Vec::new();
    for i in 0..n {
        let t = reach[i];
        if t == 0.0 {
            out.push(at(i as isize));
            continue;
        }
        let d1 = normalize(sub(at(i as isize), at(i as isize - 1)));
        let d2 = normalize(sub(at(i as isize + 1), at(i as isize)));
        let turn = atan2(length(cross(d1, d2)), dot(d1, d2));
        let start = sub(at(i as isize), scale(d1, t));
        let center = add(
            at(i as isize),
            scale(normalize(sub(d2, d1)), radius / cos(turn / 2.0)),
        );
        let u0 = sub(start, center);
        let normal = normalize(cross(d1, d2));
        let v0 = cross(normal, u0);
        for k in 0..=segs {
            let phi = (turn * (k as f64)) / (segs as f64);
            out.push(add(center, add(scale(u0, cos(phi)), scale(v0, sin(phi)))));
        }
    }
    Ok(out)
}

fn catmull_rom(points: &[Vec3], closed: bool, segments: usize) -> Result<Vec<Vec3>, OpError> {
    let n = points.len();
    let control = |i: isize| -> Vec3 {
        if closed {
            let idx = (((i % (n as isize)) + (n as isize)) % (n as isize)) as usize;
            return points[idx];
        }
        if i < 0 {
            return sub(scale(points[0], 2.0), points[1]);
        }
        if i >= n as isize {
            return sub(scale(points[n - 1], 2.0), points[n - 2]);
        }
        points[i as usize]
    };
    let lerp = |a: Vec3, b: Vec3, ta: f64, tb: f64, t: f64| -> Vec3 {
        add(
            scale(a, (tb - t) / (tb - ta)),
            scale(b, (t - ta) / (tb - ta)),
        )
    };

    let mut out = Vec::new();
    let spans = if closed { n } else { n - 1 };
    for i in 0..spans {
        let p0 = control(i as isize - 1);
        let p1 = control(i as isize);
        let p2 = control(i as isize + 1);
        let p3 = control(i as isize + 2);
        let t0 = 0.0;
        let t1 = t0 + length(sub(p1, p0)).sqrt();
        let t2 = t1 + length(sub(p2, p1)).sqrt();
        let t3 = t2 + length(sub(p3, p2)).sqrt();
        if t1 == t0 || t2 == t1 || t3 == t2 {
            return Err(
                OpError::degenerate("consecutive path points differ")
                    .with_detail(format!("{{\"span\":{i}}}")),
            );
        }
        let last = if !closed && i == spans - 1 {
            segments
        } else {
            segments - 1
        };
        for k in 0..=last {
            if k == 0 {
                out.push(p1);
                continue;
            }
            if k == segments {
                out.push(p2);
                continue;
            }
            let t = t1 + ((t2 - t1) * (k as f64)) / (segments as f64);
            let a1 = lerp(p0, p1, t0, t1, t);
            let a2 = lerp(p1, p2, t1, t2, t);
            let a3 = lerp(p2, p3, t2, t3, t);
            let b1 = lerp(a1, a2, t0, t2, t);
            let b2 = lerp(a2, a3, t1, t3, t);
            out.push(lerp(b1, b2, t1, t2, t));
        }
    }
    Ok(out)
}

fn sample_spec(spec: &PathSpec, closed: bool) -> Result<Vec<Vec3>, OpError> {
    match spec {
        PathSpec::Polyline { points, bend } => {
            require_points("path.points", points, if closed { 3 } else { 2 })?;
            let mut pts = points.clone();
            if closed && pts.len() > 3 && pts[0] == *pts.last().unwrap() {
                pts.pop();
            }
            match bend {
                None => Ok(pts),
                Some(b) => fillet_corners(&pts, closed, b),
            }
        }
        PathSpec::CatmullRom { points, segments } => {
            require_points("path.points", points, if closed { 3 } else { 2 })?;
            let segs = require_segments("path.segments", *segments, 1)?;
            catmull_rom(points, closed, segs)
        }
        PathSpec::Arc {
            radius,
            angle,
            segments,
            axis,
            center,
            start_angle,
        } => {
            let rad = require_positive("path.radius", *radius)?;
            require_finite("path.angle", *angle)?;
            if *angle <= 0.0 || *angle > 360.0 {
                return Err(
                    OpError::invalid_argument("path.angle is in degrees, within (0, 360]")
                        .with_detail(format!("{{\"angle\":{}}}", json_f64(*angle))),
                );
            }
            let segs = require_segments("path.segments", *segments, 1)?;
            require_point("path.center", *center)?;
            let [u, w, _] = plane_axes(*axis);
            let full = *angle == 360.0 && closed;
            let count = if full { segs } else { segs + 1 };
            let mut out = Vec::with_capacity(count);
            for k in 0..count {
                let phi = ((*start_angle + (*angle * (k as f64)) / (segs as f64)) * PI) / 180.0;
                out.push(add(
                    *center,
                    add(scale(u, rad * cos(phi)), scale(w, rad * sin(phi))),
                ));
            }
            Ok(out)
        }
        PathSpec::Helix {
            radius,
            pitch,
            turns,
            axis,
            center,
            start_angle,
            left_handed,
            segments,
            chord_tolerance,
        } => {
            if closed {
                return Err(OpError::invalid_argument(
                    "a helix path is open (closed: false)",
                ));
            }
            let rad = require_positive("path.radius", *radius)?;
            let pit = require_positive("path.pitch", *pitch)?;
            let trn = require_positive("path.turns", *turns)?;
            let per_turn_f = resolve_segments("segments", *segments, *chord_tolerance, rad, 3)?;
            let per_turn = require_segments("path.segments", per_turn_f, 3)?;
            require_point("path.center", *center)?;
            let [u, w, a] = plane_axes(*axis);
            let steps = ((trn * (per_turn as f64) - 1e-9).ceil() as usize).max(1);
            let sign = if *left_handed { -1.0 } else { 1.0 };
            let mut out = Vec::with_capacity(steps + 1);
            for k in 0..=steps {
                let t = (trn * (k as f64)) / (steps as f64);
                let phi = (*start_angle * PI) / 180.0 + sign * 2.0 * PI * t;
                let ring = add(scale(u, rad * cos(phi)), scale(w, rad * sin(phi)));
                out.push(add(*center, add(ring, scale(a, pit * t))));
            }
            Ok(out)
        }
    }
}

pub fn sample_path(spec: &PathSpec, closed: bool, tolerance: f64) -> Result<Vec<Vec3>, OpError> {
    let points = sample_spec(spec, closed)?;
    let n = points.len();
    let mut total = 0.0;
    let spans = if closed { n } else { n - 1 };
    for i in 0..spans {
        let d = length(sub(points[(i + 1) % n], points[i]));
        total += d;
        if d <= tolerance {
            return Err(
                OpError::degenerate("consecutive path points are farther apart than the tolerance")
                    .with_detail(format!(
                        "{{\"span\":{i},\"distance\":{},\"tolerance\":{}}}",
                        json_f64(d),
                        json_f64(tolerance)
                    ))
                    .with_hint("remove repeated path points"),
            );
        }
    }
    if total <= tolerance {
        return Err(
            OpError::degenerate("the path has non-zero length")
                .with_detail(format!("{{\"length\":{}}}", json_f64(total))),
        );
    }
    Ok(points)
}

fn perpendicular(v: Vec3, t: Vec3) -> Vec3 {
    sub(v, scale(t, dot(v, t)))
}

fn rotate_about(v: Vec3, axis: Vec3, angle: f64) -> Vec3 {
    let c = cos(angle);
    let s = sin(angle);
    add(
        add(scale(v, c), scale(cross(axis, v), s)),
        scale(axis, dot(axis, v) * (1.0 - c)),
    )
}

pub fn path_frames(
    points: &[Vec3],
    closed: bool,
    mode: FrameMode,
    up: Vec3,
) -> Result<Vec<PathFrame>, OpError> {
    let n = points.len();
    let at = |i: isize| -> Vec3 { points[(((i % (n as isize)) + (n as isize)) % (n as isize)) as usize] };

    let mut tangents: Vec<Vec3> = Vec::with_capacity(n);
    let mut turns: Vec<f64> = Vec::with_capacity(n);
    let mut miter_axes: Vec<Vec3> = Vec::with_capacity(n);
    let mut miters: Vec<f64> = Vec::with_capacity(n);
    let mut s: Vec<f64> = Vec::with_capacity(n);
    s.push(0.0);
    for i in 1..n {
        s.push(s[i - 1] + length(sub(at(i as isize), at(i as isize - 1))));
    }

    for i in 0..n {
        let has_prev = closed || i > 0;
        let has_next = closed || i < n - 1;
        let d_in = if has_prev {
            Some(normalize(sub(at(i as isize), at(i as isize - 1))))
        } else {
            None
        };
        let d_out = if has_next {
            Some(normalize(sub(at(i as isize + 1), at(i as isize))))
        } else {
            None
        };
        match (d_in, d_out) {
            (Some(di), Some(do_)) => {
                let sum = add(di, do_);
                let half = length(sum) * 0.5;
                if half <= 1e-9 {
                    return Err(
                        OpError::degenerate("the path does not reverse on itself")
                            .with_detail(format!("{{\"station\":{i}}}")),
                    );
                }
                tangents.push(scale(sum, 1.0 / (2.0 * half)));
                turns.push(atan2(length(cross(di, do_)), dot(di, do_)));
                let bend = sub(do_, di);
                miter_axes.push(if length(bend) <= 1e-12 {
                    [0.0, 0.0, 0.0]
                } else {
                    normalize(bend)
                });
                miters.push(1.0 / half);
            }
            (Some(d), None) | (None, Some(d)) => {
                tangents.push(d);
                turns.push(0.0);
                miter_axes.push([0.0, 0.0, 0.0]);
                miters.push(1.0);
            }
            (None, None) => unreachable!(),
        }
    }

    let mut ys: Vec<Vec3> = Vec::with_capacity(n + 1);
    let t0 = tangents[0];
    match mode {
        FrameMode::Up => {
            let up_len = length(up);
            for i in 0..n {
                let y = perpendicular(up, tangents[i]);
                if length(y) <= 1e-6 * up_len {
                    return Err(OpError::degenerate(
                        "the path never runs parallel to 'up' in frame mode 'up'",
                    )
                    .with_detail(format!("{{\"station\":{i},\"up\":{}}}", json_vec3(up)))
                    .with_hint("use frame: 'rmf' for paths that run along the up direction"));
                }
                ys.push(normalize(y));
            }
        }
        FrameMode::Rmf => {
            let mut y0 = perpendicular(up, t0);
            for fallback in [[0.0, 0.0, 1.0], [1.0, 0.0, 0.0]] {
                if length(y0) > 1e-6 {
                    break;
                }
                y0 = perpendicular(fallback, t0);
            }
            ys.push(normalize(y0));
            let steps = if closed { n } else { n - 1 };
            for i in 0..steps {
                let r = ys[i];
                let t = tangents[i];
                let next_t = tangents[(i + 1) % n];
                let v1 = sub(at(i as isize + 1), at(i as isize));
                let c1 = dot(v1, v1);
                let r_l = sub(r, scale(v1, (2.0 / c1) * dot(v1, r)));
                let t_l = sub(t, scale(v1, (2.0 / c1) * dot(v1, t)));
                let v2 = sub(next_t, t_l);
                let c2 = dot(v2, v2);
                let next = if c2 <= 1e-24 {
                    r_l
                } else {
                    sub(r_l, scale(v2, (2.0 / c2) * dot(v2, r_l)))
                };
                ys.push(normalize(perpendicular(next, next_t)));
            }
            if closed {
                let end = ys.pop().unwrap();
                let start = ys[0];
                let total = s[n - 1] + length(sub(at(0), at(n as isize - 1)));
                let mismatch = atan2(dot(cross(end, start), t0), dot(end, start));
                for i in 1..n {
                    let angle = (mismatch * s[i]) / total;
                    ys[i] = normalize(rotate_about(ys[i], tangents[i], angle));
                }
            }
        }
    }

    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let tangent = tangents[i];
        let y = ys[i];
        out.push(PathFrame {
            point: points[i],
            tangent,
            x: cross(y, tangent),
            y,
            s: s[i],
            turn: turns[i],
            miter_axis: miter_axes[i],
            miter: miters[i],
        });
    }
    Ok(out)
}

// ---- Region detach & extrude with caller-supplied shared vertices (ops.ts) ------------------

pub enum SharedVerticesMode<'a> {
    Scan,
    Boundary,
    Explicit(&'a HashSet<i32>),
}

struct SavedFace {
    face: i32,
    loop_verts: Vec<i32>,
    corners: Vec<i32>,
}

struct SavedFaceAttr {
    material: i32,
    label: i32,
    role: i32,
    flags: u8,
    tags: Vec<u32>,
}

struct RegionSnapshot {
    attrs: HashMap<i32, SavedFaceAttr>,
    edge_flags: HashMap<u64, u8>,
    corners: HashMap<i32, [Option<Vec<f32>>; CHANNEL_COUNT]>,
}

impl RegionSnapshot {
    fn capture(mesh: &EditMesh, faces: &[i32]) -> Self {
        let mut attrs = HashMap::with_capacity(faces.len());
        let mut edge_flags = HashMap::new();
        let mut corners = HashMap::new();
        for &f in faces {
            let fu = f as usize;
            let t_start = fu * mesh.tag_words;
            attrs.insert(
                f,
                SavedFaceAttr {
                    material: mesh.f_material[fu],
                    label: mesh.f_label[fu],
                    role: mesh.f_role[fu],
                    flags: mesh.f_flags[fu],
                    tags: mesh.f_tags[t_start..t_start + mesh.tag_words].to_vec(),
                },
            );
            for h in mesh.face_halves(f) {
                let v = mesh.h_vert[h as usize];
                let w = mesh.h_vert[mesh.h_next[h as usize] as usize];
                let ef = mesh.e_flags[(h >> 1) as usize];
                if ef != 0 {
                    edge_flags.insert(edge_key(v, w), ef);
                }
                let mut ch_vals: [Option<Vec<f32>>; CHANNEL_COUNT] = Default::default();
                for kind in CornerChannelKind::ALL {
                    if let Some(val) = mesh.corner(kind, h) {
                        ch_vals[kind as usize] = Some(val.to_vec());
                    }
                }
                corners.insert(h, ch_vals);
            }
        }
        Self {
            attrs,
            edge_flags,
            corners,
        }
    }

    fn copy_attrs_to(&self, from: i32, mesh: &mut EditMesh, to: i32) {
        let Some(a) = self.attrs.get(&from) else {
            return;
        };
        let tu = to as usize;
        mesh.f_material[tu] = a.material;
        mesh.f_label[tu] = a.label;
        mesh.f_role[tu] = a.role;
        mesh.f_flags[tu] = a.flags;
        let words = a.tags.len().min(mesh.tag_words);
        for w in 0..words {
            mesh.f_tags[tu * mesh.tag_words + w] = a.tags[w];
        }
    }
}

fn region_boundary_halves(mesh: &EditMesh, faces: &[i32]) -> Vec<i32> {
    let set: HashSet<i32> = faces.iter().copied().collect();
    let mut boundary = Vec::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            let other = mesh.h_face[(h ^ 1) as usize];
            if other == NONE || !set.contains(&other) {
                boundary.push(h);
            }
        }
    }
    boundary
}

fn scan_shared_vertices(mesh: &EditMesh, faces: &[i32], outline: &[i32]) -> HashSet<i32> {
    let mut inside = vec![0u8; mesh.face_high_water.max(0) as usize];
    for &f in faces {
        inside[f as usize] = 1;
    }
    let mut region_vert = vec![0u8; mesh.vertex_high_water.max(0) as usize];
    for &f in faces {
        for v in mesh.face_vertices(f) {
            region_vert[v as usize] = 1;
        }
    }
    let mut shared = HashSet::new();
    for h in 0..mesh.half_high_water {
        let f = mesh.h_face[h as usize];
        if f == NONE || inside[f as usize] == 1 {
            continue;
        }
        let v = mesh.h_vert[h as usize];
        if region_vert[v as usize] == 1 {
            shared.insert(v);
        }
    }
    for &h in outline {
        shared.insert(mesh.h_vert[h as usize]);
        shared.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
    }
    shared
}

fn region_fans(saved: &[SavedFace], shared: &HashSet<i32>) -> HashMap<(i32, i32), usize> {
    let mut around: HashMap<i32, Vec<usize>> = HashMap::new();
    for (i, s) in saved.iter().enumerate() {
        for &v in &s.loop_verts {
            if shared.contains(&v) {
                around.entry(v).or_default().push(i);
            }
        }
    }
    let mut out = HashMap::new();
    for (v, list) in around {
        if list.len() < 2 {
            continue;
        }
        let mut parent: Vec<usize> = (0..list.len()).collect();
        let find = |parent: &[usize], mut k: usize| -> usize {
            while parent[k] != k {
                k = parent[k];
            }
            k
        };
        let neighbors = |idx: usize| -> [i32; 2] {
            let lp = &saved[idx].loop_verts;
            let at = lp.iter().position(|&x| x == v).unwrap();
            [lp[(at + 1) % lp.len()], lp[(at + lp.len() - 1) % lp.len()]]
        };
        for x in 0..list.len() {
            let nx = neighbors(list[x]);
            for y in (x + 1)..list.len() {
                let ny = neighbors(list[y]);
                if ny.iter().any(|w| nx.contains(w)) {
                    let rx = find(&parent, x);
                    let ry = find(&parent, y);
                    if rx != ry {
                        parent[rx.max(ry)] = rx.min(ry);
                    }
                }
            }
        }
        let mut roots: Vec<usize> = (0..list.len()).map(|k| find(&parent, k)).collect();
        roots.sort_unstable();
        roots.dedup();
        if roots.len() < 2 {
            continue;
        }
        for (k, &i) in list.iter().enumerate() {
            let r = find(&parent, k);
            let fan_idx = roots.iter().position(|&x| x == r).unwrap();
            out.insert((saved[i].face, v), fan_idx);
        }
    }
    out
}

fn extrude_region_with_shared(
    mesh: &mut EditMesh,
    faces: &[i32],
    position_fn: impl Fn(i32) -> Vec3,
    shared: SharedVerticesMode<'_>,
) -> Result<(Vec<i32>, Vec<i32>), OpError> {
    struct BoundaryEdge {
        a: i32,
        b: i32,
        flags: u8,
        face: i32,
    }
    let outline = region_boundary_halves(mesh, faces);
    let owned_shared: HashSet<i32>;
    let shared_set: &HashSet<i32> = match shared {
        SharedVerticesMode::Explicit(set) => set,
        SharedVerticesMode::Boundary => {
            let mut s = HashSet::with_capacity(outline.len() * 2);
            for &h in &outline {
                s.insert(mesh.h_vert[h as usize]);
                s.insert(mesh.h_vert[mesh.h_next[h as usize] as usize]);
            }
            owned_shared = s;
            &owned_shared
        }
        SharedVerticesMode::Scan => {
            owned_shared = scan_shared_vertices(mesh, faces, &outline);
            &owned_shared
        }
    };

    let boundary: Vec<BoundaryEdge> = outline
        .iter()
        .map(|&h| BoundaryEdge {
            a: mesh.h_vert[h as usize],
            b: mesh.h_vert[mesh.h_next[h as usize] as usize],
            flags: mesh.e_flags[(h >> 1) as usize],
            face: mesh.h_face[h as usize],
        })
        .collect();

    let snap = RegionSnapshot::capture(mesh, faces);
    let saved: Vec<SavedFace> = faces
        .iter()
        .map(|&f| SavedFace {
            face: f,
            loop_verts: mesh.face_vertices(f),
            corners: mesh.face_halves(f),
        })
        .collect();
    let fan_of = region_fans(&saved, shared_set);

    for &f in faces {
        mesh.remove_face(f);
    }

    let mut copies: HashMap<(i32, usize), i32> = HashMap::new();
    let mut unmoved: HashSet<i32> = HashSet::new();

    for s in &saved {
        for &v in &s.loop_verts {
            if unmoved.contains(&v) {
                continue;
            }
            let fan = fan_of.get(&(s.face, v)).copied().unwrap_or(0);
            if copies.contains_key(&(v, fan)) {
                continue;
            }
            let q = position_fn(v);
            if !shared_set.contains(&v) {
                mesh.set_position(v, q[0], q[1], q[2]);
                unmoved.insert(v);
            } else {
                let c = mesh
                    .add_vertex(q[0], q[1], q[2])
                    .map_err(kernel_err_to_op_error)?;
                copies.insert((v, fan), c);
            }
        }
    }

    let resolve_target = |face: i32, v: i32| -> i32 {
        if unmoved.contains(&v) {
            return v;
        }
        let fan = fan_of.get(&(face, v)).copied().unwrap_or(0);
        copies[&(v, fan)]
    };

    let mut moved = Vec::with_capacity(saved.len());
    for s in &saved {
        let remapped: Vec<i32> = s
            .loop_verts
            .iter()
            .map(|&v| resolve_target(s.face, v))
            .collect();
        let f = mesh.add_face(&remapped, 0).map_err(kernel_err_to_op_error)?;
        snap.copy_attrs_to(s.face, mesh, f);
        let new_halves = mesh.face_halves(f);
        for (i, &nh) in new_halves.iter().enumerate() {
            if let Some(ch_vals) = snap.corners.get(&s.corners[i]) {
                for kind in CornerChannelKind::ALL {
                    if let Some(val) = &ch_vals[kind as usize] {
                        mesh.set_corner(kind, nh, val);
                    }
                }
            }
        }
        moved.push(f);
    }

    for s in &saved {
        let n = s.loop_verts.len();
        for i in 0..n {
            let a = s.loop_verts[i];
            let b = s.loop_verts[(i + 1) % n];
            if let Some(&ef) = snap.edge_flags.get(&edge_key(a, b)) {
                set_edge_flags_between(
                    mesh,
                    resolve_target(s.face, a),
                    resolve_target(s.face, b),
                    ef,
                );
            }
        }
    }

    let mut walls = Vec::with_capacity(boundary.len());
    for be in boundary {
        let a2 = resolve_target(be.face, be.a);
        let b2 = resolve_target(be.face, be.b);
        let w = mesh
            .add_face(&[be.a, be.b, b2, a2], 0)
            .map_err(kernel_err_to_op_error)?;
        snap.copy_attrs_to(be.face, mesh, w);
        mesh.f_label[w as usize] = 0;
        mesh.f_role[w as usize] = 0;
        walls.push(w);
        if be.flags != 0 {
            set_edge_flags_between(mesh, be.a, be.b, be.flags);
        }
    }

    Ok((moved, walls))
}

// ---- Ramp evaluator & faceFolded ------------------------------------------------------------

enum RampEval {
    Const(f64),
    Linear(f64, f64),
    PerStation(Vec<f64>),
}

impl RampEval {
    fn build(name: &str, spec: &RampSpec, rest: f64, n: usize) -> Result<Self, OpError> {
        match spec {
            RampSpec::None => Ok(Self::Const(rest)),
            RampSpec::Single(v) => {
                if !v.is_finite() {
                    return Err(OpError::invalid_argument(format!(
                        "{name} is a finite number or a list of them"
                    ))
                    .with_detail(format!("{{\"{name}\":{}}}", json_f64(*v))));
                }
                Ok(Self::Linear(rest, *v))
            }
            RampSpec::List(values) => {
                if !values.iter().all(|v| v.is_finite()) {
                    return Err(OpError::invalid_argument(format!(
                        "{name} is a finite number or a list of them"
                    ))
                    .with_detail(format!("{{\"{name}\":{}}}", fmt_f64_list(values))));
                }
                if values.len() == 2 {
                    Ok(Self::Linear(values[0], values[1]))
                } else if values.len() == n {
                    Ok(Self::PerStation(values.clone()))
                } else {
                    Err(OpError::invalid_argument(format!(
                        "{name} has 1, 2 or one value per path station ({n})"
                    ))
                    .with_detail(format!(
                        "{{\"{name}\":{},\"stations\":{n}}}",
                        fmt_f64_list(values)
                    )))
                }
            }
        }
    }

    #[inline]
    fn eval(&self, i: usize, u: f64) -> f64 {
        match self {
            Self::Const(v) => *v,
            Self::Linear(a, b) => a + (b - a) * u,
            Self::PerStation(vals) => vals[i],
        }
    }
}

fn face_folded(mesh: &EditMesh, f: i32) -> bool {
    let pts: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    let n = newell(&pts);
    let Some(tris) = triangulate_loop(&pts) else {
        return true;
    };
    for chunk in tris.chunks_exact(3) {
        let a = pts[chunk[0]];
        let b = pts[chunk[1]];
        let c = pts[chunk[2]];
        if dot(cross(sub(b, a), sub(c, a)), n) <= 0.0 {
            return true;
        }
    }
    false
}

// ---- Core pathExtrude operator --------------------------------------------------------------

pub struct PathExtrudeOptions {
    pub path: PathSpec,
    pub frame: FrameMode,
    pub up: Vec3,
    pub scale: RampSpec,
    pub twist: RampSpec,
}

pub struct PathExtrudeOutput {
    pub walls: Vec<i32>,
    pub top: Vec<i32>,
}

pub fn path_extrude_faces(
    mesh: &mut EditMesh,
    faces: &[i32],
    options: &PathExtrudeOptions,
    label: i32,
    tolerance: f64,
    diagnostics: &mut Vec<OpDiagnosticMsg>,
    shared: SharedVerticesMode<'_>,
) -> Result<PathExtrudeOutput, OpError> {
    if faces.is_empty() {
        return Err(OpError::new(
            "model-selection-empty",
            "extrude along a path requires at least one selected face",
        ));
    }

    let sampled = sample_path(&options.path, false, tolerance)?;

    let mut area = [0.0f64; 3];
    for &f in faces {
        area = add(area, face_newell(mesh, f));
    }
    let normal = normalize(area);
    let mut weight = 0.0;
    let mut center = [0.0f64; 3];
    for &f in faces {
        let a = dot(face_newell(mesh, f), normal);
        weight += a;
        center = add(center, scale(face_centroid(mesh, f), a));
    }
    if !(weight > 0.0) {
        return Err(
            OpError::degenerate("the region has a non-zero area along its normal")
                .with_detail(format!("{{\"faces\":{}}}", faces.len())),
        );
    }
    center = scale(center, 1.0 / weight);
    let shift = sub(center, sampled[0]);
    let points: Vec<Vec3> = sampled.iter().map(|&p| add(p, shift)).collect();
    let frames = path_frames(&points, false, options.frame, options.up)?;

    let n = frames.len();
    let total = frames[n - 1].s;
    let scale_at = RampEval::build("scale", &options.scale, 1.0, n)?;
    let twist_at = RampEval::build("twist", &options.twist, 0.0, n)?;

    // Validate scale > 0 at every station before mutating the mesh.
    for k in 1..n {
        let u = if total > 0.0 { frames[k].s / total } else { 1.0 };
        let s = scale_at.eval(k, u);
        if !(s > 0.0) {
            return Err(
                OpError::invalid_argument("scale stays > 0 at every station")
                    .with_detail(format!("{{\"station\":{k},\"scale\":{}}}", json_f64(s))),
            );
        }
    }

    let first = frames[0];
    if dot(first.tangent, normal) < 0.0 {
        diagnostics.push(
            OpDiagnosticMsg::warn(
                "the path starts against the region normal; the first walls fold back into the part",
            )
            .with_detail(format!(
                "{{\"normal\":{},\"tangent\":{}}}",
                json_vec3(normal),
                json_vec3(first.tangent)
            )),
        );
    }

    let mut steep: Vec<(usize, f64)> = Vec::new();
    for k in 1..n {
        let u0 = if total > 0.0 {
            frames[k - 1].s / total
        } else {
            0.0
        };
        let u1 = if total > 0.0 { frames[k].s / total } else { 1.0 };
        let degrees = (twist_at.eval(k, u1) - twist_at.eval(k - 1, u0)).abs();
        if degrees >= 180.0 {
            steep.push((k - 1, degrees));
        }
    }
    if !steep.is_empty() {
        let spans_json: Vec<String> = steep
            .iter()
            .take(MAX_REPORTED)
            .map(|&(span, degrees)| {
                format!("{{\"span\":{span},\"degrees\":{}}}", json_f64(degrees))
            })
            .collect();
        diagnostics.push(
            OpDiagnosticMsg::warn(format!(
                "{} path span(s) twist by 180 degrees or more, which the walls cannot show: add path points so each span twists less",
                steep.len()
            ))
            .with_detail(format!("{{\"spans\":[{}]}}", spans_json.join(","))),
        );
    }

    let mut local: HashMap<i32, Vec3> = HashMap::new();
    let mut section_reach = 0.0f64;
    for &f in faces {
        for v in mesh.face_vertices(f) {
            if local.contains_key(&v) {
                continue;
            }
            let d = sub(mesh.position(v), center);
            let loc = [dot(d, first.x), dot(d, first.y), dot(d, first.tangent)];
            section_reach = section_reach.max(hypot2(loc[0], loc[1]));
            local.insert(v, loc);
        }
    }

    let mut region: Vec<i32> = faces.to_vec();
    let mut origin: HashMap<i32, i32> = local.keys().map(|&v| (v, v)).collect();
    let mut span_of: HashMap<i32, usize> = HashMap::new();
    let mut walls: Vec<i32> = Vec::new();

    for k in 1..n {
        let f = frames[k];
        let u = if total > 0.0 { f.s / total } else { 1.0 };
        let s = scale_at.eval(k, u);
        let angle = (twist_at.eval(k, u) * PI) / 180.0;
        let c = cos(angle);
        let sn = sin(angle);
        let before: Vec<Vec<i32>> = region.iter().map(|&g| mesh.face_vertices(g)).collect();

        let mode = if k > 1 {
            SharedVerticesMode::Boundary
        } else {
            match shared {
                SharedVerticesMode::Scan => SharedVerticesMode::Scan,
                SharedVerticesMode::Boundary => SharedVerticesMode::Boundary,
                SharedVerticesMode::Explicit(set) => SharedVerticesMode::Explicit(set),
            }
        };

        let (moved, new_walls) = extrude_region_with_shared(
            mesh,
            &region,
            |v| {
                let [x, y, z] = local[&origin[&v]];
                let rx = (x * c - y * sn) * s;
                let ry = (x * sn + y * c) * s;
                add(
                    add(add(f.point, scale(f.x, rx)), scale(f.y, ry)),
                    scale(f.tangent, z * s),
                )
            },
            mode,
        )?;

        let mut next: HashMap<i32, i32> = HashMap::new();
        for (i, &g) in moved.iter().enumerate() {
            let old = &before[i];
            for (j, v) in mesh.face_vertices(g).into_iter().enumerate() {
                next.insert(v, origin[&old[j]]);
            }
        }
        origin = next;
        region = moved;
        for &g in &new_walls {
            span_of.insert(g, k);
        }
        if label != 0 {
            let ring_name = format!("{}:ring:{}", mesh.label_names[label as usize], k - 1);
            let ring_tag = mesh.tag_index(&ring_name, true);
            for &wf in &new_walls {
                mesh.add_tag(wf, ring_tag);
            }
        }
        walls.extend(new_walls);
    }

    mark_role(mesh, &region, label, "top");
    mark_role(mesh, &walls, label, "side");

    let folded: Vec<i32> = walls
        .iter()
        .copied()
        .filter(|&g| face_folded(mesh, g))
        .collect();

    let collapsed: Vec<i32> = region
        .iter()
        .chain(walls.iter())
        .copied()
        .filter(|&g| {
            let pts: Vec<Vec3> = mesh
                .face_vertices(g)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            face_area(mesh, g) <= tolerance * tolerance || triangulate_loop(&pts).is_none()
        })
        .collect();

    diagnostics.push(
        OpDiagnosticMsg::info(format!(
            "extruded along {} path spans ({} m)",
            n - 1,
            js_to_precision(total, 4)
        ))
        .with_detail(format!(
            "{{\"stations\":{n},\"length\":{},\"walls\":{}}}",
            json_f64(total),
            walls.len()
        )),
    );

    if !folded.is_empty() {
        let mut unique_spans: BTreeSet<usize> = BTreeSet::new();
        for &g in &folded {
            if let Some(&k) = span_of.get(&g) {
                unique_spans.insert(k);
            }
        }
        let spans_json: Vec<String> = unique_spans
            .into_iter()
            .take(MAX_REPORTED)
            .map(|k| {
                let a = frames[k - 1];
                let b = frames[k];
                let u = if total > 0.0 { b.s / total } else { 1.0 };
                let turn_deg =
                    (atan2(length(cross(a.tangent, b.tangent)), dot(a.tangent, b.tangent)) * 180.0)
                        / PI;
                let span_len = length(sub(b.point, a.point));
                let reach = section_reach * scale_at.eval(k, u);
                format!(
                    "{{\"span\":{},\"turnDegrees\":{},\"length\":{},\"reach\":{}}}",
                    k - 1,
                    json_f64(turn_deg),
                    json_f64(span_len),
                    json_f64(reach)
                )
            })
            .collect();
        let shown = &folded[..folded.len().min(MAX_REPORTED)];
        diagnostics.push(
            OpDiagnosticMsg::warn(format!(
                "{} wall face(s) fold over: a bend tighter than the section (detail.spans: turn, span length and section reach; lengthen the span before the turn, turn less or narrow the section), or a twist over half a turn per span",
                folded.len()
            ))
            .with_detail(format!(
                "{{\"faces\":{},\"count\":{},\"spans\":[{}]}}",
                fmt_i32_list(shown),
                folded.len(),
                spans_json.join(",")
            )),
        );
    }

    if !collapsed.is_empty() {
        let shown = &collapsed[..collapsed.len().min(MAX_REPORTED)];
        diagnostics.push(
            OpDiagnosticMsg::warn(format!(
                "{} face(s) collapse below the tolerance: a scale near 0 shrinks the section to a point (end on a small scale and close the tip separately), or a twist turns a wall edge onto its partner (add path points)",
                collapsed.len()
            ))
            .with_detail(format!(
                "{{\"faces\":{},\"count\":{}}}",
                fmt_i32_list(shown),
                collapsed.len()
            )),
        );
    }

    Ok(PathExtrudeOutput {
        walls,
        top: region,
    })
}

// ---- Packet decoding helpers ----------------------------------------------------------------

pub(crate) fn read_ramp(reader: &mut BinReader<'_>) -> Result<RampSpec, OpError> {
    match reader.u8()? {
        0 => Ok(RampSpec::None),
        1 => Ok(RampSpec::Single(reader.f64()?)),
        2 => Ok(RampSpec::List(reader.vec_f64()?)),
        other => Err(OpError::internal(format!("invalid ramp kind {other}"))),
    }
}

pub(crate) fn read_path_spec(reader: &mut BinReader<'_>) -> Result<PathSpec, OpError> {
    match reader.u8()? {
        0 => {
            let count = reader.u32()? as usize;
            let mut points = Vec::with_capacity(count);
            for _ in 0..count {
                points.push(reader.vec3()?);
            }
            let has_bend = reader.bool()?;
            let bend = if has_bend {
                Some(PathBend {
                    radius: reader.f64()?,
                    segments: reader.f64()?,
                })
            } else {
                None
            };
            Ok(PathSpec::Polyline { points, bend })
        }
        1 => {
            let count = reader.u32()? as usize;
            let mut points = Vec::with_capacity(count);
            for _ in 0..count {
                points.push(reader.vec3()?);
            }
            let segments = reader.f64()?;
            Ok(PathSpec::CatmullRom { points, segments })
        }
        2 => {
            let radius = reader.f64()?;
            let angle = reader.f64()?;
            let segments = reader.f64()?;
            let axis = reader.u8()?;
            let center = reader.vec3()?;
            let start_angle = reader.f64()?;
            Ok(PathSpec::Arc {
                radius,
                angle,
                segments,
                axis,
                center,
                start_angle,
            })
        }
        3 => {
            let radius = reader.f64()?;
            let pitch = reader.f64()?;
            let turns = reader.f64()?;
            let axis = reader.u8()?;
            let center = reader.vec3()?;
            let start_angle = reader.f64()?;
            let left_handed = reader.u8()? != 0;
            let segments = reader.opt_f64()?;
            let chord_tolerance = reader.opt_f64()?;
            Ok(PathSpec::Helix {
                radius,
                pitch,
                turns,
                axis,
                center,
                start_angle,
                left_handed,
                segments,
                chord_tolerance,
            })
        }
        other => Err(OpError::internal(format!("invalid path spec kind {other}"))),
    }
}

/// Binary packet entrypoint for `path_extrude`:
/// 1. `faces`: `vec_i32`
/// 2. `path`: tagged `PathSpec` (`u8 kind`: `0=polyline`, `1=catmullRom`, `2=arc`, `3=helix`)
/// 3. `frame_mode`: `u8` (`0=rmf`, `1=up`)
/// 4. `up`: `vec3` (default `[0, 1, 0]`)
/// 5. `scale`: tagged `RampSpec` (`u8 kind`: `0=none`, `1=single f64`, `2=vec_f64`)
/// 6. `twist`: tagged `RampSpec` (`u8 kind`: `0=none`, `1=single f64`, `2=vec_f64`)
/// 7. `label`: `i32` (0 if unlabeled)
/// 8. `tolerance`: `f64`
pub fn exec_path_extrude_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let faces = reader.vec_i32()?;
    let path = read_path_spec(reader)?;
    let frame = match reader.u8()? {
        0 => FrameMode::Rmf,
        1 => FrameMode::Up,
        other => return Err(OpError::internal(format!("invalid frame mode {other}"))),
    };
    let up = reader.vec3()?;
    let scale = read_ramp(reader)?;
    let twist = read_ramp(reader)?;
    let label = reader.i32()?;
    let tolerance = reader.f64()?;

    let mut report = OpReportPacket::new();
    let out = path_extrude_faces(
        mesh,
        &faces,
        &PathExtrudeOptions {
            path,
            frame,
            up,
            scale,
            twist,
        },
        label,
        tolerance,
        &mut report.diagnostics,
        SharedVerticesMode::Scan,
    )?;
    report.add_role("top", out.top.len() as u32);
    report.add_role("side", out.walls.len() as u32);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::{face_normal, is_closed};
    use crate::ops::primitives::{append_box, Attribution};

    fn make_box_with_top() -> (EditMesh, Vec<i32>) {
        let mut mesh = EditMesh::new();
        append_box(
            &mut mesh,
            [0.2, 0.2, 0.2],
            [1, 1, 1],
            [0.0, 0.0, 0.0],
            Attribution::default(),
        )
        .unwrap();
        let top: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|&f| face_normal(&mesh, f)[1] > 0.9)
            .collect();
        (mesh, top)
    }

    #[test]
    fn straight_and_curved_path_extrude_with_rings_and_scale() {
        let (mut mesh, top) = make_box_with_top();
        let label = mesh.name_index_label("arm");
        let mut diags = Vec::new();
        let out = path_extrude_faces(
            &mut mesh,
            &top,
            &PathExtrudeOptions {
                path: PathSpec::Polyline {
                    points: vec![
                        [0.0, 0.1, 0.0],
                        [0.0, 0.2, 0.0],
                        [0.0, 0.3, 0.0],
                        [0.0, 0.4, 0.0],
                    ],
                    bend: None,
                },
                frame: FrameMode::Rmf,
                up: [0.0, 1.0, 0.0],
                scale: RampSpec::List(vec![1.0, 0.25]),
                twist: RampSpec::Single(90.0),
            },
            label,
            1e-6,
            &mut diags,
            SharedVerticesMode::Scan,
        )
        .unwrap();
        assert_eq!(out.top.len(), 1);
        assert_eq!(out.walls.len(), 12);
        assert!(is_closed(&mesh));
        for k in 0..3 {
            let t = mesh.find_tag_index(&format!("arm:ring:{k}"));
            assert!(t >= 0);
            let cnt = mesh.faces().into_iter().filter(|&f| mesh.has_tag(f, t)).count();
            assert_eq!(cnt, 4);
        }
        assert!((face_area(&mesh, out.top[0]) - 0.04 * 0.0625).abs() < 1e-12);
    }

    #[test]
    fn catmull_rom_and_error_cases() {
        let (mut mesh, top) = make_box_with_top();
        let mut diags = Vec::new();
        let out = path_extrude_faces(
            &mut mesh,
            &top,
            &PathExtrudeOptions {
                path: PathSpec::CatmullRom {
                    points: vec![
                        [0.0, 0.1, 0.0],
                        [0.0, 0.3, 0.02],
                        [0.1, 0.45, 0.05],
                        [0.3, 0.5, 0.05],
                    ],
                    segments: 4.0,
                },
                frame: FrameMode::Rmf,
                up: [0.0, 1.0, 0.0],
                scale: RampSpec::None,
                twist: RampSpec::None,
            },
            0,
            1e-6,
            &mut diags,
            SharedVerticesMode::Scan,
        )
        .unwrap();
        assert!(is_closed(&mesh));
        let c = face_centroid(&mesh, out.top[0]);
        assert!(length(sub(c, [0.3, 0.5, 0.05])) < 1e-9);
        assert!((face_area(&mesh, out.top[0]) - 0.04).abs() < 1e-9);

        // Zero scale rejected
        let (mut mesh2, top2) = make_box_with_top();
        let err = path_extrude_faces(
            &mut mesh2,
            &top2,
            &PathExtrudeOptions {
                path: PathSpec::Polyline {
                    points: vec![[0.0, 0.1, 0.0], [0.0, 0.2, 0.0]],
                    bend: None,
                },
                frame: FrameMode::Rmf,
                up: [0.0, 1.0, 0.0],
                scale: RampSpec::List(vec![1.0, 0.0]),
                twist: RampSpec::None,
            },
            0,
            1e-6,
            &mut Vec::new(),
            SharedVerticesMode::Scan,
        );
        assert!(err.is_err());
        assert_eq!(err.err().unwrap().code, "model-invalid-argument");
    }
}
