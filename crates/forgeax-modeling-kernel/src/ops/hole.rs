//! Round hole cutting operator (`simple`, `counterbore`, `countersink`, `tapped`
//! cosmetic & modeled) over `EditMesh`, reusing `boolean_job::run_boolean_job` with
//! full-contract provenance, corner channel interpolation, planar merging, sliver
//! collapse, and exact hole role assignment (`hole-wall`, `hole-floor`, `counterbore`,
//! `countersink`, `hole-thread`).

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::bake::full_cage::json_escape;
use crate::dmath::{atan2, cos, hypot3, sin};
use crate::error::{KernelError, KernelErrorCode};
use crate::mesh::geom::{
    add, cross, dot, face_area, face_centroid, face_normal, faces_volume_about, length, newell,
    normalize, scale, sub, Vec3,
};
use crate::mesh::rewrite::{
    merge_flags, rewrite_faces, rewrite_faces_with_parent, triangulate_loop, CornerSource,
    FaceRewrite,
};
use crate::mesh::{
    CornerChannelKind, EditMesh, CHANNEL_COUNT, EDGE_SEAM, EDGE_SHARP, FACE_FLOAT, NONE,
};
use crate::ops::boolean_job::{cavity_fault, run_boolean_job, BooleanJobOp, CavityFaultKind};
use crate::ops::intersect::{
    edge_components, face_contacts, point_triangle_distance, triangle_contact_exact, Contact,
};
use crate::ops::packet::{
    json_f64, json_vec3, BinReader, OpDiagnosticMsg, OpError, OpPacketResult, OpReportPacket,
};
use crate::ops::primitives::{append_revolve, Attribution};
use crate::ops::remesh_query::orient2d;

const DEFAULT_SEGMENTS: u32 = 24;
const DEFAULT_WORK_BUDGET: f64 = 200_000_000.0;
const FLAT: f64 = 1.0 - 1e-6;
const SIDE: f64 = 0.05;
const IN_PLANE: f64 = 1e-12;
const CREASE_COS: f64 = 0.9999;
const SLIVER_SHARE: f64 = 0.1;
const SLIVER_SIZE: f64 = 1e-3;
const STRAY_REACH: f64 = 1e-2;
const CROSS_SCAN: usize = 256;
const VALUE_TOLERANCE: f32 = 1e-5;
const OVERLAP_POINTS: usize = 16;

// ---- Thread catalogue (`threads.ts`) ------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThreadFamily {
    Metric,
    Unc,
    Unf,
    G,
    Rp,
}

#[derive(Debug, Clone)]
pub struct ThreadSpec {
    pub family: ThreadFamily,
    pub designation: String,
    /// Major diameter in meters.
    pub major: f64,
    /// Pitch in meters.
    pub pitch: f64,
    /// Tap drill diameter in meters.
    pub tap_drill: f64,
    /// Flank angle in degrees (60 for metric/unified, 55 for G/Rp).
    pub flank_angle: f64,
}

const METRIC_COARSE: &[(&str, f64, f64, f64)] = &[
    ("M1.6", 1.6, 0.35, 1.25),
    ("M2", 2.0, 0.4, 1.6),
    ("M2.5", 2.5, 0.45, 2.05),
    ("M3", 3.0, 0.5, 2.5),
    ("M3.5", 3.5, 0.6, 2.9),
    ("M4", 4.0, 0.7, 3.3),
    ("M5", 5.0, 0.8, 4.2),
    ("M6", 6.0, 1.0, 5.0),
    ("M8", 8.0, 1.25, 6.75),
    ("M10", 10.0, 1.5, 8.5),
    ("M12", 12.0, 1.75, 10.25),
    ("M14", 14.0, 2.0, 12.0),
    ("M16", 16.0, 2.0, 14.0),
    ("M18", 18.0, 2.5, 15.5),
    ("M20", 20.0, 2.5, 17.5),
    ("M22", 22.0, 2.5, 19.5),
    ("M24", 24.0, 3.0, 21.0),
    ("M27", 27.0, 3.0, 24.0),
    ("M30", 30.0, 3.5, 26.5),
    ("M33", 33.0, 3.5, 29.5),
    ("M36", 36.0, 4.0, 32.0),
    ("M39", 39.0, 4.0, 35.0),
    ("M42", 42.0, 4.5, 37.5),
    ("M45", 45.0, 4.5, 40.5),
    ("M48", 48.0, 5.0, 43.0),
    ("M52", 52.0, 5.0, 47.0),
    ("M56", 56.0, 5.5, 50.5),
    ("M60", 60.0, 5.5, 54.5),
    ("M64", 64.0, 6.0, 58.0),
];

const UNC_ROWS: &[(&str, f64, f64, f64)] = &[
    ("#2-56", 2.1844, 0.453571, 1.742),
    ("#3-48", 2.5146, 0.529167, 1.999),
    ("#4-40", 2.8448, 0.635, 2.226),
    ("#5-40", 3.175, 0.635, 2.556),
    ("#6-32", 3.5052, 0.79375, 2.732),
    ("#8-32", 4.1656, 0.79375, 3.392),
    ("#10-24", 4.826, 1.058333, 3.795),
    ("#12-24", 5.4864, 1.058333, 4.455),
    ("1/4-20", 6.35, 1.27, 5.113),
    ("5/16-18", 7.9375, 1.411111, 6.563),
    ("3/8-16", 9.525, 1.5875, 7.978),
    ("7/16-14", 11.1125, 1.814286, 9.345),
    ("1/2-13", 12.7, 1.953846, 10.796),
    ("9/16-12", 14.2875, 2.116667, 12.225),
    ("5/8-11", 15.875, 2.309091, 13.625),
    ("3/4-10", 19.05, 2.54, 16.575),
    ("7/8-9", 22.225, 2.822222, 19.475),
    ("1-8", 25.4, 3.175, 22.307),
    ("1-1/8-7", 28.575, 3.628571, 25.04),
    ("1-1/4-7", 31.75, 3.628571, 28.215),
    ("1-3/8-6", 34.925, 4.233333, 30.8),
    ("1-1/2-6", 38.1, 4.233333, 33.975),
];

const UNF_ROWS: &[(&str, f64, f64, f64)] = &[
    ("#2-64", 2.1844, 0.396875, 1.798),
    ("#3-56", 2.5146, 0.453571, 2.073),
    ("#4-48", 2.8448, 0.529167, 2.329),
    ("#5-44", 3.175, 0.577273, 2.613),
    ("#6-40", 3.5052, 0.635, 2.887),
    ("#8-36", 4.1656, 0.705556, 3.478),
    ("#10-32", 4.826, 0.79375, 4.053),
    ("#12-28", 5.4864, 0.907143, 4.603),
    ("1/4-28", 6.35, 0.907143, 5.466),
    ("5/16-24", 7.9375, 1.058333, 6.906),
    ("3/8-24", 9.525, 1.058333, 8.494),
    ("7/16-20", 11.1125, 1.27, 9.875),
    ("1/2-20", 12.7, 1.27, 11.463),
    ("9/16-18", 14.2875, 1.411111, 12.913),
    ("5/8-18", 15.875, 1.411111, 14.5),
    ("3/4-16", 19.05, 1.5875, 17.503),
    ("7/8-14", 22.225, 1.814286, 20.457),
    ("1-12", 25.4, 2.116667, 23.338),
    ("1-1/8-12", 28.575, 2.116667, 26.513),
    ("1-1/4-12", 31.75, 2.116667, 29.688),
    ("1-3/8-12", 34.925, 2.116667, 32.863),
    ("1-1/2-12", 38.1, 2.116667, 36.038),
];

const PIPE_ROWS: &[(&str, f64, f64, f64)] = &[
    ("1/16", 7.723, 0.907143, 6.561),
    ("1/8", 9.728, 0.907143, 8.566),
    ("1/4", 13.157, 1.336842, 11.445),
    ("3/8", 16.662, 1.336842, 14.95),
    ("1/2", 20.955, 1.814286, 18.632),
    ("5/8", 22.911, 1.814286, 20.588),
    ("3/4", 26.441, 1.814286, 24.118),
    ("7/8", 30.201, 1.814286, 27.878),
    ("1", 33.249, 2.309091, 30.292),
    ("1-1/8", 37.897, 2.309091, 34.94),
    ("1-1/4", 41.91, 2.309091, 38.953),
    ("1-3/8", 44.323, 2.309091, 41.366),
    ("1-1/2", 47.803, 2.309091, 44.846),
    ("1-3/4", 53.746, 2.309091, 50.789),
    ("2", 59.614, 2.309091, 56.657),
    ("2-1/4", 65.71, 2.309091, 62.753),
    ("2-1/2", 75.184, 2.309091, 72.227),
    ("2-3/4", 81.534, 2.309091, 78.577),
    ("3", 87.884, 2.309091, 84.927),
    ("3-1/2", 100.33, 2.309091, 97.373),
    ("4", 113.03, 2.309091, 110.073),
];

fn make_spec(family: ThreadFamily, designation: &str, row: (f64, f64, f64)) -> ThreadSpec {
    let flank_angle = match family {
        ThreadFamily::G | ThreadFamily::Rp => 55.0,
        _ => 60.0,
    };
    ThreadSpec {
        family,
        designation: designation.to_string(),
        major: row.0 / 1000.0,
        pitch: row.1 / 1000.0,
        tap_drill: row.2 / 1000.0,
        flank_angle,
    }
}

pub fn lookup_thread(designation: &str) -> Result<ThreadSpec, OpError> {
    if let Some(&(_, maj, pit, tap)) = METRIC_COARSE.iter().find(|&&(k, _, _, _)| k == designation) {
        return Ok(make_spec(ThreadFamily::Metric, designation, (maj, pit, tap)));
    }
    if let Some(&(_, maj, pit, tap)) = UNC_ROWS.iter().find(|&&(k, _, _, _)| k == designation) {
        return Ok(make_spec(ThreadFamily::Unc, designation, (maj, pit, tap)));
    }
    if let Some(&(_, maj, pit, tap)) = UNF_ROWS.iter().find(|&&(k, _, _, _)| k == designation) {
        return Ok(make_spec(ThreadFamily::Unf, designation, (maj, pit, tap)));
    }
    for (prefix, family) in [("Rp", ThreadFamily::Rp), ("G", ThreadFamily::G)] {
        if let Some(rest) = designation.strip_prefix(prefix) {
            if let Some(&(_, maj, pit, tap)) = PIPE_ROWS.iter().find(|&&(k, _, _, _)| k == rest) {
                return Ok(make_spec(family, designation, (maj, pit, tap)));
            }
        }
    }
    Err(
        OpError::invalid_argument("thread is a catalogue designation")
            .with_detail(format!(
                "{{\"option\":\"thread\",\"value\":{},\"expected\":\"a ThreadDesignation, see threads.all()\"}}",
                json_escape(designation)
            ))
            .with_hint("use threads.all() to list the designations"),
    )
}

// ---- Error & geometry helpers -------------------------------------------------------------

fn map_kernel_err(err: KernelError) -> OpError {
    let code = match err.code {
        KernelErrorCode::InvalidArgument | KernelErrorCode::InvalidValue => {
            "model-invalid-argument"
        }
        KernelErrorCode::Precondition => "model-precondition",
        KernelErrorCode::Degenerate => "model-degenerate",
        KernelErrorCode::OpNoEffect => "model-op-no-effect",
        KernelErrorCode::WorkBudget => "model-work-budget",
        KernelErrorCode::CapabilityUnavailable => "model-capability-unavailable",
        KernelErrorCode::Cancelled => "model-cancelled",
        KernelErrorCode::SelectionEmpty => "model-selection-empty",
        KernelErrorCode::SelectionCardinality => "model-selection-cardinality",
        _ => "model-internal",
    };
    OpError::new(code, err.reason).with_detail(format!("{{\"field\":{}}}", json_escape(&err.field)))
}

fn invalid_opt(option: &str, value_json: &str, expected: &str) -> OpError {
    OpError::invalid_argument(format!("{option} is {expected}"))
        .with_detail(format!(
            "{{\"option\":{},\"value\":{},\"expected\":{}}}",
            json_escape(option),
            value_json,
            json_escape(expected)
        ))
        .with_hint(format!("pass {option} as {expected}"))
}

#[inline]
fn finite_positive(x: f64) -> bool {
    x.is_finite() && x > 0.0
}

fn faces_volume(mesh: &EditMesh, faces: &[i32]) -> f64 {
    let Some(&first) = faces.first() else {
        return 0.0;
    };
    let anchor = mesh.f_half[first as usize];
    if anchor == NONE {
        return 0.0;
    }
    let pivot = mesh.position(mesh.h_vert[anchor as usize]);
    faces_volume_about(mesh, faces.iter().copied(), pivot)
}

fn faces_area(mesh: &EditMesh, faces: &[i32]) -> f64 {
    faces.iter().map(|&f| face_area(mesh, f)).sum()
}

/// Generalized winding number (Van Oosterom & Strackee solid angles), matching `geom.ts`.
fn winding_number(mesh: &EditMesh, faces: &[i32], p: Vec3) -> f64 {
    let [px, py, pz] = p;
    let mut total = 0.0f64;
    for &face in faces {
        let first = mesh.f_half[face as usize];
        if first == NONE {
            continue;
        }
        let anchor = (mesh.h_vert[first as usize] as usize) * 3;
        let ax = mesh.pos[anchor] - px;
        let ay = mesh.pos[anchor + 1] - py;
        let az = mesh.pos[anchor + 2] - pz;
        let la = hypot3(ax, ay, az);

        let second = mesh.h_next[first as usize];
        let next = (mesh.h_vert[second as usize] as usize) * 3;
        let mut bx = mesh.pos[next] - px;
        let mut by = mesh.pos[next + 1] - py;
        let mut bz = mesh.pos[next + 2] - pz;
        let mut lb = hypot3(bx, by, bz);

        let mut half = mesh.h_next[second as usize];
        while half != first && half != NONE {
            let corner = (mesh.h_vert[half as usize] as usize) * 3;
            let cx = mesh.pos[corner] - px;
            let cy = mesh.pos[corner + 1] - py;
            let cz = mesh.pos[corner + 2] - pz;
            let lc = hypot3(cx, cy, cz);
            let num = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
            if !(num.abs() <= IN_PLANE * la * lb * lc) {
                let den = la * lb * lc
                    + (ax * bx + ay * by + az * bz) * lc
                    + (ax * cx + ay * cy + az * cz) * lb
                    + (bx * cx + by * cy + bz * cz) * la;
                total += 2.0 * atan2(num, den);
            }
            bx = cx;
            by = cy;
            bz = cz;
            lb = lc;
            half = mesh.h_next[half as usize];
        }
    }
    total / (4.0 * std::f64::consts::PI)
}

fn resolve_segments(
    explicit: Option<f64>,
    chord_tolerance: Option<f64>,
    radius: f64,
    minimum: u32,
) -> Result<u32, OpError> {
    if explicit.is_some() == chord_tolerance.is_some() {
        let exp_s = explicit.map_or_else(|| "null".to_string(), json_f64);
        let tol_s = chord_tolerance.map_or_else(|| "null".to_string(), json_f64);
        return Err(
            OpError::invalid_argument("exactly one of segments and tolerance is given")
                .with_detail(format!("{{\"segments\":{exp_s},\"tolerance\":{tol_s}}}"))
                .with_hint("tolerance couples the resolution to the size; the segment count stays explicit"),
        );
    }
    if let Some(tol) = chord_tolerance {
        if !radius.is_finite() || radius <= 0.0 {
            return Err(OpError::invalid_argument("radius is greater than 0")
                .with_detail(format!("{{\"radius\":{}}}", json_f64(radius))));
        }
        if !tol.is_finite() || tol <= 0.0 || tol >= 2.0 * radius {
            return Err(
                OpError::invalid_argument("tolerance is greater than 0 and less than the diameter")
                    .with_detail(format!(
                        "{{\"tolerance\":{},\"radius\":{}}}",
                        json_f64(tol),
                        json_f64(radius)
                    ))
                    .with_hint(
                        "tolerance is the largest chord sagitta in meters; use a value well below the radius",
                    ),
            );
        }
        let e = tol / radius;
        let segs = (std::f64::consts::PI / atan2((e * (2.0 - e)).sqrt(), 1.0 - e)).ceil() as u32;
        Ok(segs.max(minimum))
    } else {
        let v = explicit.unwrap();
        if !v.is_finite() || v.fract() != 0.0 || v < (minimum as f64) {
            return Err(
                OpError::invalid_argument(format!("segments is an integer >= {minimum}"))
                    .with_detail(format!("{{\"segments\":{}}}", json_f64(v))),
            );
        }
        if v > (u32::MAX as f64) {
            return Err(
                OpError::invalid_argument("segments fits in an unsigned 32-bit count")
                    .with_detail(format!("{{\"segments\":{}}}", json_f64(v))),
            );
        }
        Ok(v as u32)
    }
}

// ---- Modeled thread groove sweep (`thread-sweep.ts` + `curve.ts` + `sweep.ts`) ------------

fn apothem(radius: f64, segments: u32) -> f64 {
    radius * cos(std::f64::consts::PI / (segments as f64))
}

fn thread_groove_profile(spec: &ThreadSpec, segments: u32) -> Vec<[f64; 2]> {
    let bore = spec.tap_drill * 0.5;
    let major = spec.major * 0.5;
    let slope = sin((spec.flank_angle * std::f64::consts::PI) / 360.0)
        / cos((spec.flank_angle * std::f64::consts::PI) / 360.0);
    let flat = spec.pitch / 16.0;
    let sag = bore - apothem(bore, segments);
    let inner = bore - (0.15 * (major - bore)).max(2.0 * sag);
    let wide = flat + (major - inner) * slope;
    vec![
        [bore - inner, -wide],
        [bore - major, -flat],
        [bore - major, flat],
        [bore - inner, wide],
    ]
}

fn thread_groove_reach(spec: &ThreadSpec, segments: u32) -> f64 {
    thread_groove_profile(spec, segments)
        .iter()
        .map(|p| p[1].abs())
        .fold(0.0f64, f64::max)
}

fn shoelace_2d(pts: &[[f64; 2]]) -> f64 {
    let mut area = 0.0;
    for i in 0..pts.len() {
        let a = pts[i];
        let b = pts[(i + 1) % pts.len()];
        area += a[0] * b[1] - b[0] * a[1];
    }
    area * 0.5
}

fn ensure_ccw_profile(pts: &[[f64; 2]]) -> Vec<[f64; 2]> {
    if shoelace_2d(pts) < 0.0 {
        let mut out = Vec::with_capacity(pts.len());
        out.push(pts[0]);
        for &p in pts[1..].iter().rev() {
            out.push(p);
        }
        out
    } else {
        pts.to_vec()
    }
}

fn side_split(points: &[Vec3; 4], tolerance: f64) -> Option<[[usize; 3]; 2]> {
    let normal = normalize(newell(points));
    let origin = points[0];
    let deviation = points
        .iter()
        .map(|&p| dot(sub(p, origin), normal).abs())
        .fold(0.0f64, f64::max);
    if deviation <= tolerance * 10.0 {
        return None;
    }
    let ac = length(sub(points[2], points[0]));
    let bd = length(sub(points[3], points[1]));
    if bd < ac {
        Some([[0, 1, 3], [1, 2, 3]])
    } else {
        Some([[0, 1, 2], [0, 2, 3]])
    }
}

fn flag_edge_between(mesh: &mut EditMesh, a: i32, b: i32, flag: u8) {
    let h = mesh.find_half(a, b);
    if h != NONE {
        let e = (h >> 1) as usize;
        mesh.e_flags[e] = merge_flags(mesh.e_flags[e], flag);
    }
}

/// Emit a helical groove tube matching `threadSweep` + `prepareSweep` + `emitTube` (`frame: 'up'`, `up: [0, 1, 0]`).
fn emit_thread_groove(
    mesh: &mut EditMesh,
    spec: &ThreadSpec,
    from: f64,
    to: f64,
    segments: u32,
    tolerance: f64,
    diagnostics: &mut Vec<OpDiagnosticMsg>,
) -> Result<(), OpError> {
    let raw_profile = thread_groove_profile(spec, segments);
    let section = ensure_ccw_profile(&raw_profile);
    let n = section.len();
    let bore = spec.tap_drill * 0.5;
    let turns = (to - from) / spec.pitch;
    if !(turns.is_finite() && turns > 0.0) {
        return Err(OpError::invalid_argument("path.turns is greater than 0"));
    }
    let start_deg = ((360.0 * from) / spec.pitch).rem_euclid(360.0);
    let steps = ((turns * (segments as f64) - 1e-9).ceil() as usize).max(1);

    let mut path_pts: Vec<Vec3> = Vec::with_capacity(steps + 1);
    for k in 0..=steps {
        let t = (turns * (k as f64)) / (steps as f64);
        let phi = (start_deg * std::f64::consts::PI) / 180.0 + 2.0 * std::f64::consts::PI * t;
        // planeAxes('y'): u = +Z, w = +X, a = +Y
        path_pts.push([bore * sin(phi), from + spec.pitch * t, bore * cos(phi)]);
    }

    let station_count = path_pts.len();
    let mut s_vals = Vec::with_capacity(station_count);
    s_vals.push(0.0f64);
    for i in 1..station_count {
        let d = length(sub(path_pts[i], path_pts[i - 1]));
        if d <= tolerance {
            return Err(OpError::degenerate(
                "consecutive path points are farther apart than the tolerance",
            ));
        }
        s_vals.push(s_vals[i - 1] + d);
    }

    struct StationFrame {
        point: Vec3,
        x: Vec3,
        y: Vec3,
        s: f64,
        turn: f64,
        miter_axis: Vec3,
        miter: f64,
    }

    let up = [0.0, 1.0, 0.0];
    let mut frames: Vec<StationFrame> = Vec::with_capacity(station_count);
    for i in 0..station_count {
        let d_in = if i > 0 {
            Some(normalize(sub(path_pts[i], path_pts[i - 1])))
        } else {
            None
        };
        let d_out = if i + 1 < station_count {
            Some(normalize(sub(path_pts[i + 1], path_pts[i])))
        } else {
            None
        };
        let (tangent, turn, miter_axis, miter) = match (d_in, d_out) {
            (Some(di), Some(do_)) => {
                let sum = add(di, do_);
                let half = length(sum) * 0.5;
                if half <= 1e-9 {
                    return Err(OpError::degenerate("the path does not reverse on itself"));
                }
                let t = scale(sum, 1.0 / (2.0 * half));
                let tr = atan2(length(cross(di, do_)), dot(di, do_));
                let bend = sub(do_, di);
                let ma = if length(bend) <= 1e-12 {
                    [0.0, 0.0, 0.0]
                } else {
                    normalize(bend)
                };
                (t, tr, ma, 1.0 / half)
            }
            (Some(d), None) | (None, Some(d)) => (d, 0.0, [0.0, 0.0, 0.0], 1.0),
            (None, None) => unreachable!(),
        };
        let y_raw = sub(up, scale(tangent, dot(up, tangent)));
        if length(y_raw) <= 1e-6 {
            return Err(OpError::degenerate(
                "the path never runs parallel to 'up' in frame mode 'up'",
            ));
        }
        let y = normalize(y_raw);
        let x = cross(y, tangent);
        frames.push(StationFrame {
            point: path_pts[i],
            x,
            y,
            s: s_vals[i],
            turn,
            miter_axis,
            miter,
        });
    }

    let rows: Vec<Vec<Vec3>> = frames
        .iter()
        .map(|fr| {
            section
                .iter()
                .map(|&p| {
                    let o = add(scale(fr.x, p[0]), scale(fr.y, p[1]));
                    let stretched = add(
                        o,
                        scale(fr.miter_axis, (fr.miter - 1.0) * dot(o, fr.miter_axis)),
                    );
                    add(fr.point, stretched)
                })
                .collect()
        })
        .collect();

    let spans = station_count - 1;
    for i in 0..spans {
        let dir = normalize(sub(frames[i + 1].point, frames[i].point));
        for j in 0..n {
            let advance = dot(sub(rows[i + 1][j], rows[i][j]), dir);
            if advance <= tolerance {
                return Err(OpError::precondition(
                    "every section point advances along each path span (the tube does not fold over itself)",
                )
                .with_detail(format!(
                    "{{\"span\":{i},\"profileVertex\":{j},\"advance\":{},\"at\":{}}}",
                    json_f64(advance),
                    json_vec3(frames[i].point)
                ))
                .with_hint(
                    "widen the path bends (bend radius larger than the section) or shrink the section",
                ));
            }
        }
    }

    // Distant overlap check (matches sweep.ts overlapError)
    let radius = section
        .iter()
        .map(|p| (p[0] * p[0] + p[1] * p[1]).sqrt())
        .fold(0.0f64, f64::max);
    let reach = std::f64::consts::PI * radius;
    let span_boxes: Vec<([f64; 3], [f64; 3])> = (0..spans)
        .map(|i| {
            let mut lo = [f64::INFINITY; 3];
            let mut hi = [f64::NEG_INFINITY; 3];
            for &p in rows[i].iter().chain(rows[i + 1].iter()) {
                for a in 0..3 {
                    lo[a] = lo[a].min(p[a]);
                    hi[a] = hi[a].max(p[a]);
                }
            }
            (lo, hi)
        })
        .collect();
    let mut extent_lo = [f64::INFINITY; 3];
    let mut extent_hi = [f64::NEG_INFINITY; 3];
    for &(lo, hi) in &span_boxes {
        for a in 0..3 {
            extent_lo[a] = extent_lo[a].min(lo[a]);
            extent_hi[a] = extent_hi[a].max(hi[a]);
        }
    }
    let axis = (0..3)
        .max_by(|&a, &b| (extent_hi[a] - extent_lo[a]).total_cmp(&(extent_hi[b] - extent_lo[b])))
        .unwrap_or(0);
    let mut order: Vec<usize> = (0..spans).collect();
    order.sort_by(|&a, &b| {
        span_boxes[a].0[axis]
            .total_cmp(&span_boxes[b].0[axis])
            .then_with(|| a.cmp(&b))
    });
    let apart = |a: ([f64; 3], [f64; 3]), b: ([f64; 3], [f64; 3])| -> bool {
        (0..3).any(|k| a.0[k] > b.1[k] + tolerance || b.0[k] > a.1[k] + tolerance)
    };
    let quad_of = |i: usize, j: usize| -> [Vec3; 4] {
        [
            rows[i][j],
            rows[i][(j + 1) % n],
            rows[i + 1][(j + 1) % n],
            rows[i + 1][j],
        ]
    };
    let quad_box = |q: &[Vec3; 4]| -> ([f64; 3], [f64; 3]) {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for &p in q {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
        (lo, hi)
    };
    let quad_tris = |q: &[Vec3; 4]| -> [[Vec3; 3]; 2] {
        let idx = side_split(q, tolerance).unwrap_or([[0, 1, 2], [0, 2, 3]]);
        [
            [q[idx[0][0]], q[idx[0][1]], q[idx[0][2]]],
            [q[idx[1][0]], q[idx[1][1]], q[idx[1][2]]],
        ]
    };
    let mut crossings: Vec<[usize; 2]> = Vec::new();
    let mut at_pts: Vec<Vec3> = Vec::new();
    for x in 0..order.len() {
        if crossings.len() >= OVERLAP_POINTS {
            break;
        }
        let i = order[x];
        let bi = span_boxes[i];
        for &k in &order[(x + 1)..] {
            if crossings.len() >= OVERLAP_POINTS {
                break;
            }
            let bk = span_boxes[k];
            if bk.0[axis] > bi.1[axis] + tolerance {
                break;
            }
            if apart(bi, bk) {
                continue;
            }
            let (a, b) = if i < k { (i, k) } else { (k, i) };
            let gap = frames[b].s - frames[a + 1].s;
            if gap <= reach {
                continue;
            }
            let mut hit: Option<Vec3> = None;
            'outer: for j in 0..n {
                let qa = quad_of(a, j);
                let ba = quad_box(&qa);
                if apart(ba, bk) {
                    continue;
                }
                let tris_a = quad_tris(&qa);
                for m in 0..n {
                    let qb = quad_of(b, m);
                    if apart(ba, quad_box(&qb)) {
                        continue;
                    }
                    let tris_b = quad_tris(&qb);
                    for ta in &tris_a {
                        if tris_b
                            .iter()
                            .any(|tb| triangle_contact_exact(ta, tb, tolerance) == Contact::Cross)
                        {
                            hit = Some(scale(add(add(qa[0], qa[2]), add(qb[0], qb[2])), 0.25));
                            break 'outer;
                        }
                    }
                }
            }
            if let Some(pt) = hit {
                crossings.push([a, b]);
                at_pts.push(pt);
            }
        }
    }
    if !crossings.is_empty() {
        let spans_s: Vec<String> = crossings
            .iter()
            .map(|&[a, b]| format!("[{a},{b}]"))
            .collect();
        let at_s: Vec<String> = at_pts.iter().map(|&p| json_vec3(p)).collect();
        return Err(
            OpError::precondition("distant parts of the tube do not cross each other")
                .with_detail(format!(
                    "{{\"spans\":[{}],\"at\":[{}]}}",
                    spans_s.join(","),
                    at_s.join(",")
                ))
                .with_hint(
                    "the path comes back within the section near detail.at (detail.spans pairs the path spans, the first 16 found); space the path out (a helix pitch above the section diameter) or shrink the section",
                ),
        );
    }

    // Build tube mesh
    let mut ids: Vec<Vec<i32>> = Vec::with_capacity(station_count);
    for row in &rows {
        let mut r = Vec::with_capacity(n);
        for &p in row {
            r.push(mesh.add_vertex(p[0], p[1], p[2]).map_err(map_kernel_err)?);
        }
        ids.push(r);
    }
    let mut u_coords = Vec::with_capacity(n + 1);
    u_coords.push(0.0f64);
    let mut col_sharp = vec![false; n];
    let sharp_rad = (40.0 * std::f64::consts::PI) / 180.0;
    for j in 0..n {
        let p_prev = section[(j + n - 1) % n];
        let p = section[j];
        let p_next = section[(j + 1) % n];
        let d1 = [p[0] - p_prev[0], p[1] - p_prev[1], 0.0];
        let d2 = [p_next[0] - p[0], p_next[1] - p[1], 0.0];
        if atan2(length(cross(d1, d2)), dot(d1, d2)) > sharp_rad {
            col_sharp[j] = true;
        }
        let seg_len = ((p_next[0] - p[0]).powi(2) + (p_next[1] - p[1]).powi(2)).sqrt();
        u_coords.push(*u_coords.last().unwrap() + seg_len);
    }

    let mut created_faces: Vec<i32> = Vec::new();
    let mut split_count = 0usize;
    for i in 0..spans {
        let v0 = frames[i].s as f32;
        let v1 = frames[i + 1].s as f32;
        for j in 0..n {
            let jn = (j + 1) % n;
            let quad = [ids[i][j], ids[i][jn], ids[i + 1][jn], ids[i + 1][j]];
            let q_pts = [
                mesh.position(quad[0]),
                mesh.position(quad[1]),
                mesh.position(quad[2]),
                mesh.position(quad[3]),
            ];
            let u0 = u_coords[j] as f32;
            let u1 = u_coords[j + 1] as f32;
            let uv = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
            if let Some(tris) = side_split(&q_pts, tolerance) {
                split_count += 1;
                for tri in tris {
                    let t_loop = [quad[tri[0]], quad[tri[1]], quad[tri[2]]];
                    let f = mesh.add_face(&t_loop, 0).map_err(map_kernel_err)?;
                    for (ci, h) in mesh.face_halves(f).into_iter().enumerate() {
                        mesh.set_corner(CornerChannelKind::Uv0, h, &uv[tri[ci]]);
                    }
                    created_faces.push(f);
                }
            } else {
                let f = mesh.add_face(&quad, 0).map_err(map_kernel_err)?;
                for (ci, h) in mesh.face_halves(f).into_iter().enumerate() {
                    mesh.set_corner(CornerChannelKind::Uv0, h, &uv[ci]);
                }
                created_faces.push(f);
            }
        }
    }
    if split_count > 0 {
        diagnostics.push(
            OpDiagnosticMsg::info(format!(
                "{split_count} non-planar side quad(s) were split into triangles along their shorter diagonal"
            ))
            .with_detail(format!("{{\"quads\":{split_count}}}")),
        );
    }

    // Start & end caps
    let mut start_cols = Vec::with_capacity(n);
    start_cols.push(0usize);
    for j in (1..n).rev() {
        start_cols.push(j);
    }
    let start_loop: Vec<i32> = start_cols.iter().map(|&j| ids[0][j]).collect();
    let sf = mesh.add_face(&start_loop, 0).map_err(map_kernel_err)?;
    for (ci, h) in mesh.face_halves(sf).into_iter().enumerate() {
        let p = section[start_cols[ci]];
        mesh.set_corner(CornerChannelKind::Uv0, h, &[-p[0] as f32, p[1] as f32]);
    }
    created_faces.push(sf);

    let end_loop: Vec<i32> = (0..n).map(|j| ids[station_count - 1][j]).collect();
    let ef = mesh.add_face(&end_loop, 0).map_err(map_kernel_err)?;
    for (ci, h) in mesh.face_halves(ef).into_iter().enumerate() {
        let p = section[ci];
        mesh.set_corner(CornerChannelKind::Uv0, h, &[p[0] as f32, p[1] as f32]);
    }
    created_faces.push(ef);

    for j in 0..n {
        let jn = (j + 1) % n;
        flag_edge_between(mesh, ids[0][j], ids[0][jn], EDGE_SHARP);
        flag_edge_between(
            mesh,
            ids[station_count - 1][j],
            ids[station_count - 1][jn],
            EDGE_SHARP,
        );
    }
    for i in 0..station_count {
        for j in 0..n {
            if i < spans {
                if col_sharp[j] {
                    flag_edge_between(mesh, ids[i][j], ids[i + 1][j], EDGE_SHARP);
                }
                if j == 0 {
                    flag_edge_between(mesh, ids[i][j], ids[i + 1][j], EDGE_SEAM);
                }
            }
            if frames[i].turn > sharp_rad {
                flag_edge_between(mesh, ids[i][j], ids[i][(j + 1) % n], EDGE_SHARP);
            }
        }
    }

    if !(faces_volume(mesh, &created_faces) > 0.0) {
        return Err(
            OpError::degenerate("the closed surface faces outward (positive volume)")
                .with_hint("list profiles counter-clockwise or keep them free of self-crossings"),
        );
    }
    Ok(())
}

// ---- Full-contract boolean pipeline over `run_boolean_job` (`boolean.ts`) -----------------

fn extract_faces(mesh: &EditMesh, faces: &[i32]) -> Result<EditMesh, OpError> {
    let mut out = EditMesh::new();
    out.tag_names = mesh.tag_names.clone();
    out.label_names = mesh.label_names.clone();
    out.role_names = mesh.role_names.clone();
    out.material_names = mesh.material_names.clone();
    out.reserve_tag_words(mesh.tag_words);
    let mut vmap: BTreeMap<i32, i32> = BTreeMap::new();
    for &f in faces {
        let mut lp = Vec::new();
        for v in mesh.face_vertices(f) {
            let mapped = match vmap.get(&v) {
                Some(&m) => m,
                None => {
                    let p = mesh.position(v);
                    let nv = out.add_vertex(p[0], p[1], p[2]).map_err(map_kernel_err)?;
                    vmap.insert(v, nv);
                    nv
                }
            };
            lp.push(mapped);
        }
        let Ok(g) = out.add_face(&lp, 0) else {
            continue;
        };
        mesh.copy_face_attributes_to(f, &mut out, g);
        let from_h = mesh.face_halves(f);
        let to_h = out.face_halves(g);
        for (i, &h) in from_h.iter().enumerate() {
            for kind in CornerChannelKind::ALL {
                if let Some(val) = mesh.corner(kind, h) {
                    out.set_corner(kind, to_h[i], val);
                }
            }
            let fl = mesh.e_flags[(h >> 1) as usize];
            if fl != 0 {
                out.e_flags[(to_h[i] >> 1) as usize] = fl;
            }
        }
    }
    Ok(out)
}

fn append_mesh_into(target: &mut EditMesh, src: &EditMesh) -> Result<(), OpError> {
    for name in &src.material_names {
        target.name_index_material(name);
    }
    for name in &src.tag_names {
        target.tag_index(name, true);
    }
    for name in src.label_names.iter().skip(1) {
        target.name_index_label(name);
    }
    for name in src.role_names.iter().skip(1) {
        target.name_index_role(name);
    }
    let mut vmap: BTreeMap<i32, i32> = BTreeMap::new();
    for v in src.vertices() {
        let p = src.position(v);
        let nv = target.add_vertex(p[0], p[1], p[2]).map_err(map_kernel_err)?;
        vmap.insert(v, nv);
    }
    for f in src.faces() {
        let lp: Vec<i32> = src.face_vertices(f).into_iter().map(|v| vmap[&v]).collect();
        let mat_name = src
            .material_names
            .get(src.f_material[f as usize] as usize)
            .map(String::as_str)
            .unwrap_or("Default");
        let mat = target.name_index_material(mat_name);
        let g = target.add_face(&lp, mat).map_err(map_kernel_err)?;
        let lbl = src.f_label[f as usize];
        if lbl != 0 {
            let ln = &src.label_names[lbl as usize];
            let rn = &src.role_names[src.f_role[f as usize] as usize];
            target.f_label[g as usize] = target.name_index_label(ln);
            target.f_role[g as usize] = target.name_index_role(rn);
        }
        target.f_flags[g as usize] = src.f_flags[f as usize];
        for (ti, tname) in src.tag_names.iter().enumerate() {
            if src.has_tag(f, ti as i32) {
                let nt = target.tag_index(tname, true);
                target.add_tag(g, nt);
            }
        }
        let from_h = src.face_halves(f);
        let to_h = target.face_halves(g);
        for (i, &h) in from_h.iter().enumerate() {
            for kind in CornerChannelKind::ALL {
                if let Some(val) = src.corner(kind, h) {
                    target.set_corner(kind, to_h[i], val);
                }
            }
            let fl = src.e_flags[(h >> 1) as usize];
            if fl != 0 {
                let te = (to_h[i] >> 1) as usize;
                target.e_flags[te] = merge_flags(target.e_flags[te], fl);
            }
        }
    }
    Ok(())
}

fn closed_check(mesh: &EditMesh, which: &str) -> Result<(), OpError> {
    if mesh.face_count() == 0 {
        return Err(
            OpError::precondition(format!("the {which} has faces"))
                .with_detail(format!("{{\"operand\":{}}}", json_escape(which))),
        );
    }
    for e in mesh.edges() {
        if !mesh.is_boundary_edge(e) {
            continue;
        }
        let [a, b] = mesh.edge_vertices(e);
        return Err(OpError::precondition(format!(
            "the {which} is a closed manifold (every edge has two faces)"
        ))
        .with_detail(format!(
            "{{\"operand\":{},\"openEdge\":[{},{}]}}",
            json_escape(which),
            json_vec3(mesh.position(a)),
            json_vec3(mesh.position(b))
        ))
        .with_hint(
            "close the openings first with m.fillHoles(sel.edges.meshBoundary()), then rerun the boolean",
        ));
    }
    let vol = faces_volume(mesh, &mesh.faces());
    if vol <= 0.0 {
        return Err(OpError::precondition(format!(
            "the {which} encloses a positive volume (outward-facing)"
        ))
        .with_detail(format!(
            "{{\"operand\":{},\"volume\":{}}}",
            json_escape(which),
            json_f64(vol)
        ))
        .with_hint("flip inside-out components with m.orient(sel.all())"));
    }
    Ok(())
}

fn component_check(
    mesh: &EditMesh,
    which: &str,
    tolerance: f64,
    budget: f64,
) -> Result<(), OpError> {
    let parts = edge_components(mesh);
    if parts.faces.len() < 2 {
        return Ok(());
    }
    if which == "operand" {
        let fault = cavity_fault(mesh, tolerance, budget).map_err(map_kernel_err)?;
        if let Some(f) = fault {
            let (kind_str, hint) = match f.kind {
                CavityFaultKind::Flat => (
                    "flat",
                    "a component without volume cannot be a tool: remove it or give it thickness",
                ),
                CavityFaultKind::Nested => (
                    "nested",
                    "a cavity inside another cavity is a cavity the tool cannot carry: build the inner solid separately and union it after the cut",
                ),
                CavityFaultKind::Orphan => (
                    "orphan",
                    "a cavity that no solid of the tool contains is not a solid: remove it, or enlarge the solid so it surrounds the cavity",
                ),
                CavityFaultKind::Touching => (
                    "touching",
                    "a cavity that touches the wall of its solid cannot be told apart from the outside: leave a wall of at least the tolerance around it",
                ),
                CavityFaultKind::Crossing => (
                    "crossing",
                    "a cavity that pokes through the wall of its solid, or into another cavity, is not a void inside a solid: keep each cavity wholly inside one solid and apart from the others",
                ),
            };
            let comp_faces = &parts.faces[f.component];
            return Err(OpError::precondition(
                "every component of the operand is a solid or a cavity strictly inside exactly one solid (no nested, flat, orphan, touching or crossing shells)",
            )
            .with_detail(format!(
                "{{\"operand\":{},\"fault\":{},\"component\":{},\"faces\":{},\"volume\":{}}}",
                json_escape(which),
                json_escape(kind_str),
                f.component,
                comp_faces.len(),
                json_f64(faces_volume(mesh, comp_faces))
            ))
            .with_hint(hint));
        }
        return Ok(());
    }
    let (contacts, _) = face_contacts(mesh, CROSS_SCAN, tolerance, None);
    for c in contacts {
        if c.contact != Contact::Cross {
            continue;
        }
        let [fa, fb] = c.faces;
        let ca = parts.of.get(&fa).copied();
        let cb = parts.of.get(&fb).copied();
        if ca == cb {
            continue;
        }
        return Err(OpError::precondition(
            "the target components do not overlap each other (one boolean needs one solid)",
        )
        .with_detail(format!(
            "{{\"operand\":{},\"components\":[{},{}],\"faces\":[{},{}]}}",
            json_escape(which),
            ca.unwrap_or(0),
            cb.unwrap_or(0),
            fa,
            fb
        ))
        .with_hint("union the overlapping target bodies first with m.union(...), then rerun the boolean"));
    }
    Ok(())
}

fn barycentric(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Vec3 {
    let v0 = sub(b, a);
    let v1 = sub(c, a);
    let v2 = sub(p, a);
    let d00 = dot(v0, v0);
    let d01 = dot(v0, v1);
    let d11 = dot(v1, v1);
    let d20 = dot(v2, v0);
    let d21 = dot(v2, v1);
    let denom = d00 * d11 - d01 * d01;
    if denom == 0.0 {
        return [1.0, 0.0, 0.0];
    }
    let v = (d11 * d20 - d01 * d21) / denom;
    let w = (d00 * d21 - d01 * d20) / denom;
    [1.0 - v - w, v, w]
}

fn on_segment(p: Vec3, a: Vec3, b: Vec3, eps: f64) -> bool {
    let d = sub(b, a);
    let len2 = dot(d, d);
    if len2 == 0.0 {
        return false;
    }
    let t = dot(sub(p, a), d) / len2;
    if t < -1e-9 || t > 1.0 + 1e-9 {
        return false;
    }
    let off = sub(sub(p, a), [d[0] * t, d[1] * t, d[2] * t]);
    dot(off, off) <= eps * eps
}

fn inside_face(mesh: &EditMesh, f: i32, p: Vec3, eps: f64) -> bool {
    let points: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    let n = newell(&points);
    let drop_axis = if n[0].abs() >= n[1].abs() && n[0].abs() >= n[2].abs() {
        0
    } else if n[1].abs() >= n[2].abs() {
        1
    } else {
        2
    };
    let u = (drop_axis + 1) % 3;
    let w = (drop_axis + 2) % 3;
    let mut inside = false;
    let m = points.len();
    for i in 0..m {
        let j = if i == 0 { m - 1 } else { i - 1 };
        let a = points[j];
        let b = points[i];
        if on_segment(p, a, b, eps) {
            return true;
        }
        let ya = a[w];
        let yb = b[w];
        let py = p[w];
        if (ya > py) != (yb > py) {
            let turn = orient2d(a[u], ya, b[u], yb, p[u], py);
            if (turn > 0.0) == (yb > ya) {
                inside = !inside;
            }
        }
    }
    inside
}

fn interior_point(mesh: &EditMesh, f: i32) -> Vec3 {
    let points: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    let Some(indices) = triangulate_loop(&points) else {
        return face_centroid(mesh, f);
    };
    let mut best = face_centroid(mesh, f);
    let mut best_area = -1.0f64;
    for tri in indices.chunks_exact(3) {
        let a = points[tri[0]];
        let b = points[tri[1]];
        let c = points[tri[2]];
        let n = newell(&[a, b, c]);
        let size = dot(n, n);
        if size > best_area {
            best_area = size;
            best = [
                (a[0] + b[0] + c[0]) / 3.0,
                (a[1] + b[1] + c[1]) / 3.0,
                (a[2] + b[2] + c[2]) / 3.0,
            ];
        }
    }
    best
}

fn on_source_face(
    result: &EditMesh,
    face: i32,
    source: &EditMesh,
    source_face: i32,
    source_tris: Option<&[[i32; 3]]>,
    tolerance: f64,
) -> bool {
    let outline: Vec<Vec3> = source
        .face_vertices(source_face)
        .into_iter()
        .map(|v| source.position(v))
        .collect();
    let normal = normalize(newell(&outline));
    let origin = outline[0];
    let in_plane = |p: Vec3| dot(sub(p, origin), normal).abs() <= tolerance;
    let verts: Vec<Vec3> = result
        .face_vertices(face)
        .into_iter()
        .map(|v| result.position(v))
        .collect();
    if outline.iter().all(|&p| in_plane(p)) {
        return verts.iter().all(|&p| in_plane(p))
            && inside_face(source, source_face, interior_point(result, face), tolerance);
    }
    let Some(tris) = source_tris else {
        return false;
    };
    let surface: Vec<[Vec3; 3]> = tris
        .iter()
        .map(|tri| {
            [
                source.position(source.h_vert[tri[0] as usize]),
                source.position(source.h_vert[tri[1] as usize]),
                source.position(source.h_vert[tri[2] as usize]),
            ]
        })
        .collect();
    let on_surf = |p: Vec3| {
        surface
            .iter()
            .any(|t| point_triangle_distance(p, t) <= tolerance)
    };
    verts.iter().all(|&p| on_surf(p)) && on_surf(interior_point(result, face))
}

fn job_triangles(mesh: &EditMesh) -> Vec<Option<Vec<[i32; 3]>>> {
    let mut out: Vec<Option<Vec<[i32; 3]>>> = vec![None; mesh.face_high_water.max(0) as usize];
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let pts: Vec<Vec3> = halves
            .iter()
            .map(|&h| mesh.position(mesh.h_vert[h as usize]))
            .collect();
        let Some(indices) = triangulate_loop(&pts) else {
            continue;
        };
        let mut tris = Vec::with_capacity(indices.len() / 3);
        for tri in indices.chunks_exact(3) {
            tris.push([halves[tri[0]], halves[tri[1]], halves[tri[2]]]);
        }
        out[f as usize] = Some(tris);
    }
    out
}

#[derive(Clone, Copy)]
struct FlaggedEdge {
    a: Vec3,
    b: Vec3,
    flags: u8,
    lo: Vec3,
    hi: Vec3,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct SourceKey {
    operand: u8,
    face: i32,
}

fn flagged_near(
    cache: &mut BTreeMap<(u8, i32), Vec<FlaggedEdge>>,
    operand: u8,
    mesh: &EditMesh,
    sf: i32,
    target: &EditMesh,
    halves: &[i32],
    tolerance: f64,
) -> Vec<FlaggedEdge> {
    let all = cache.entry((operand, sf)).or_insert_with(|| {
        let mut list = Vec::new();
        for h in mesh.face_halves(sf) {
            let flags = mesh.e_flags[(h >> 1) as usize];
            if flags == 0 {
                continue;
            }
            let a = mesh.position(mesh.h_vert[h as usize]);
            let b = mesh.position(mesh.h_vert[mesh.h_next[h as usize] as usize]);
            let pad = 2.0
                * (tolerance
                    + 1e-9 * ((b[0] - a[0]).abs() + (b[1] - a[1]).abs() + (b[2] - a[2]).abs()));
            list.push(FlaggedEdge {
                a,
                b,
                flags,
                lo: [a[0].min(b[0]) - pad, a[1].min(b[1]) - pad, a[2].min(b[2]) - pad],
                hi: [a[0].max(b[0]) + pad, a[1].max(b[1]) + pad, a[2].max(b[2]) + pad],
            });
        }
        list
    });
    if all.is_empty() {
        return Vec::new();
    }
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &h in halves {
        let p = target.position(target.h_vert[h as usize]);
        for i in 0..3 {
            lo[i] = lo[i].min(p[i]);
            hi[i] = hi[i].max(p[i]);
        }
    }
    all.iter()
        .copied()
        .filter(|e| {
            e.lo[0] <= hi[0]
                && e.hi[0] >= lo[0]
                && e.lo[1] <= hi[1]
                && e.hi[1] >= lo[1]
                && e.lo[2] <= hi[2]
                && e.hi[2] >= lo[2]
        })
        .collect()
}

fn mark_cut_curve(target: &mut EditMesh, faces: &[i32], source: &BTreeMap<i32, SourceKey>) {
    for &g in faces {
        let Some(&sg) = source.get(&g) else {
            continue;
        };
        for h in target.face_halves(g) {
            let twin = target.h_face[(h ^ 1) as usize];
            let Some(&other) = source.get(&twin) else {
                continue;
            };
            if other.operand == sg.operand {
                continue;
            }
            if dot(face_normal(target, g), face_normal(target, twin)) > CREASE_COS {
                continue;
            }
            let e = (h >> 1) as usize;
            target.e_flags[e] = merge_flags(target.e_flags[e], EDGE_SHARP);
        }
    }
}

fn write_output(
    target: &mut EditMesh,
    output: &EditMesh,
    provenance: &[(u8, i32, i32)],
    inputs: &[&EditMesh; 2],
    triangles: &[Vec<Option<Vec<[i32; 3]>>>; 2],
    tolerance: f64,
    relabeled: bool,
) -> Result<(Vec<i32>, BTreeMap<i32, SourceKey>), OpError> {
    for (operand, &mesh) in inputs.iter().enumerate() {
        for name in &mesh.material_names {
            target.name_index_material(name);
        }
        for name in &mesh.tag_names {
            target.tag_index(name, true);
        }
        if operand == 1 && relabeled {
            continue;
        }
        for name in mesh.label_names.iter().skip(1) {
            target.name_index_label(name);
        }
        for name in mesh.role_names.iter().skip(1) {
            target.name_index_role(name);
        }
    }
    let mut vmap: BTreeMap<i32, i32> = BTreeMap::new();
    for v in output.vertices() {
        let p = output.position(v);
        let nv = target.add_vertex(p[0], p[1], p[2]).map_err(map_kernel_err)?;
        vmap.insert(v, nv);
    }
    let mut flagged_cache: BTreeMap<(u8, i32), Vec<FlaggedEdge>> = BTreeMap::new();
    let mut faces = Vec::new();
    let mut source: BTreeMap<i32, SourceKey> = BTreeMap::new();

    for (idx, r) in output.faces().into_iter().enumerate() {
        let (operand, sf, tri_idx) = provenance[idx];
        let src_mesh = inputs[operand as usize];
        let lp: Vec<i32> = output.face_vertices(r).into_iter().map(|v| vmap[&v]).collect();
        let Ok(g) = target.add_face(&lp, 0) else {
            continue;
        };
        faces.push(g);
        source.insert(g, SourceKey { operand, face: sf });
        let mat_name = src_mesh
            .material_names
            .get(src_mesh.f_material[sf as usize] as usize)
            .map(String::as_str)
            .unwrap_or("Default");
        target.f_material[g as usize] = target.name_index_material(mat_name);
        let label = src_mesh.f_label[sf as usize];
        if label != 0 && !(operand == 1 && relabeled) {
            target.f_label[g as usize] = target.name_index_label(&src_mesh.label_names[label as usize]);
            target.f_role[g as usize] =
                target.name_index_role(&src_mesh.role_names[src_mesh.f_role[sf as usize] as usize]);
        }
        target.f_flags[g as usize] = src_mesh.f_flags[sf as usize];
        for (ti, tname) in src_mesh.tag_names.iter().enumerate() {
            if src_mesh.has_tag(sf, ti as i32) {
                let nt = target.tag_index(tname, true);
                target.add_tag(g, nt);
            }
        }
        let tri = triangles[operand as usize][sf as usize]
            .as_ref()
            .and_then(|list| list.get(tri_idx as usize))
            .copied();
        let halves = target.face_halves(g);
        let flagged = flagged_near(
            &mut flagged_cache,
            operand,
            src_mesh,
            sf,
            target,
            &halves,
            tolerance,
        );
        let active_channels: Vec<CornerChannelKind> = CornerChannelKind::ALL
            .into_iter()
            .filter(|&k| src_mesh.channels[k as usize].is_some())
            .collect();
        for &h in &halves {
            let p = target.position(target.h_vert[h as usize]);
            let q = target.position(target.h_vert[target.h_next[h as usize] as usize]);
            if let Some(tri_h) = tri {
                if !active_channels.is_empty() {
                    let c0 = src_mesh.position(src_mesh.h_vert[tri_h[0] as usize]);
                    let c1 = src_mesh.position(src_mesh.h_vert[tri_h[1] as usize]);
                    let c2 = src_mesh.position(src_mesh.h_vert[tri_h[2] as usize]);
                    let w = barycentric(p, c0, c1, c2);
                    for &kind in &active_channels {
                        let (Some(v0), Some(v1), Some(v2)) = (
                            src_mesh.corner(kind, tri_h[0]),
                            src_mesh.corner(kind, tri_h[1]),
                            src_mesh.corner(kind, tri_h[2]),
                        ) else {
                            continue;
                        };
                        let dim = kind.dim();
                        let mut val = [0.0f32; 4];
                        for d in 0..dim {
                            val[d] = ((v0[d] as f64) * w[0]
                                + (v1[d] as f64) * w[1]
                                + (v2[d] as f64) * w[2]) as f32;
                        }
                        target.set_corner(kind, h, &val[..dim]);
                    }
                }
            }
            for edge in &flagged {
                if on_segment(p, edge.a, edge.b, tolerance) && on_segment(q, edge.a, edge.b, tolerance)
                {
                    let e = (h >> 1) as usize;
                    target.e_flags[e] = merge_flags(target.e_flags[e], edge.flags);
                }
            }
        }
    }
    mark_cut_curve(target, &faces, &source);
    Ok((faces, source))
}

fn region_loops(mesh: &EditMesh, faces: &BTreeSet<i32>) -> Option<Vec<Vec<i32>>> {
    let mut boundary: Vec<i32> = Vec::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            if !faces.contains(&mesh.h_face[(h ^ 1) as usize]) {
                boundary.push(h);
            }
        }
    }
    boundary.sort_unstable();
    let is_boundary: BTreeSet<i32> = boundary.iter().copied().collect();
    let mut seen: BTreeSet<i32> = BTreeSet::new();
    let mut loops: Vec<Vec<i32>> = Vec::new();
    let guard_limit = boundary.len() + faces.len() * 8;
    for &first in &boundary {
        if seen.contains(&first) {
            continue;
        }
        let mut path: Vec<i32> = Vec::new();
        let mut at: BTreeMap<i32, usize> = BTreeMap::new();
        let mut h = first;
        while !seen.contains(&h) {
            seen.insert(h);
            let v = mesh.h_vert[h as usize];
            if let Some(earlier) = at.get(&v).copied() {
                let lp: Vec<i32> = path.drain(earlier..).collect();
                for &g in &lp {
                    at.remove(&mesh.h_vert[g as usize]);
                }
                loops.push(lp);
            }
            at.insert(v, path.len());
            path.push(h);
            let mut g = mesh.h_next[h as usize];
            let mut guard = 0usize;
            while !is_boundary.contains(&g) {
                if guard > guard_limit {
                    return None;
                }
                guard += 1;
                g = mesh.h_next[(g ^ 1) as usize];
            }
            h = g;
        }
        if h != first {
            return None;
        }
        loops.push(path);
    }
    Some(loops)
}

fn plane_axes(n: Vec3) -> [Vec3; 2] {
    let axes: [Vec3; 3] = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut ranked: Vec<(usize, f64)> = axes
        .iter()
        .enumerate()
        .map(|(i, &a)| (i, dot(a, n).abs()))
        .collect();
    ranked.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let a0 = axes[ranked[0].0];
    let d0 = dot(a0, n);
    let e1 = normalize(sub(a0, scale(n, d0)));
    let e2 = normalize(cross(n, e1));
    [e1, e2]
}

fn bisect_subset(
    mesh: &mut EditMesh,
    plane_point: Vec3,
    plane_normal: Vec3,
    tolerance: f64,
    only: &BTreeSet<i32>,
) -> Result<Vec<(i32, Vec<i32>)>, OpError> {
    let mut dist: BTreeMap<i32, f64> = BTreeMap::new();
    for v in mesh.vertices() {
        let d = dot(sub(mesh.position(v), plane_point), plane_normal);
        dist.insert(v, if d.abs() <= tolerance { 0.0 } else { d });
    }
    let mut parent: BTreeMap<i32, (i32, i32)> = BTreeMap::new();
    let mut splits: BTreeMap<i32, (i32, i32, f64)> = BTreeMap::new();
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        let da = dist[&a];
        let db = dist[&b];
        if da * db >= 0.0 {
            continue;
        }
        let fa = mesh.h_face[(e * 2) as usize];
        let fb = mesh.h_face[(e * 2 + 1) as usize];
        if !only.contains(&fa) && !only.contains(&fb) {
            continue;
        }
        let t = da / (da - db);
        let pa = mesh.position(a);
        let pb = mesh.position(b);
        let nv = mesh
            .add_vertex(
                pa[0] + (pb[0] - pa[0]) * t,
                pa[1] + (pb[1] - pa[1]) * t,
                pa[2] + (pb[2] - pa[2]) * t,
            )
            .map_err(map_kernel_err)?;
        dist.insert(nv, 0.0);
        parent.insert(nv, (a, b));
        splits.insert(e, (nv, a, t));
    }
    let sign_of = |v: i32| -> i8 {
        let d = dist[&v];
        if d > 0.0 {
            1
        } else if d < 0.0 {
            -1
        } else {
            0
        }
    };

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        let mut lp: Vec<CornerSource> = Vec::with_capacity(halves.len() + 2);
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            lp.push(CornerSource::from_corner(v, h));
            let e = h >> 1;
            if let Some(&(nv, from_a, t)) = splits.get(&e) {
                let next_h = mesh.h_next[h as usize];
                let frac = if v == from_a { t } else { 1.0 - t };
                lp.push(CornerSource::from_interp(nv, h, next_h, frac));
            }
        }
        let signs: Vec<i8> = lp.iter().map(|c| sign_of(c.v)).collect();
        let has_pos = signs.contains(&1);
        let has_neg = signs.contains(&-1);
        if !(has_pos && has_neg) || !only.contains(&f) {
            if lp.len() != (mesh.f_len[f as usize] as usize) {
                rewrites.push(FaceRewrite {
                    face: f,
                    loops: vec![lp],
                });
            }
            continue;
        }
        let n = lp.len();
        let crossing = |i: usize| -> bool {
            let mut before = 0i8;
            let mut after = 0i8;
            for k in 1..n {
                if before == 0 {
                    before = signs[(i + n - k) % n];
                }
                if after == 0 {
                    after = signs[(i + k) % n];
                }
                if before != 0 && after != 0 {
                    break;
                }
            }
            before != after
        };
        let direction = cross(plane_normal, face_normal(mesh, f));
        let mut ons: Vec<(usize, f64)> = (0..n)
            .filter(|&i| signs[i] == 0 && crossing(i))
            .map(|i| (i, dot(mesh.position(lp[i].v), direction)))
            .collect();
        ons.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        let mut pieces: Vec<Vec<usize>> = vec![(0..n).collect()];
        let mut k = 0usize;
        while k + 1 < ons.len() {
            let p = ons[k].0;
            let q = ons[k + 1].0;
            let mut next_pieces = Vec::with_capacity(pieces.len() + 1);
            for piece in pieces {
                let m = piece.len();
                let ip = piece.iter().position(|&x| x == p);
                let iq = piece.iter().position(|&x| x == q);
                match (ip, iq) {
                    (Some(ip), Some(iq))
                        if (ip + m - iq) % m != 1 && (iq + m - ip) % m != 1 =>
                    {
                        let mut first = Vec::new();
                        let mut idx = ip;
                        loop {
                            first.push(piece[idx]);
                            if idx == iq {
                                break;
                            }
                            idx = (idx + 1) % m;
                        }
                        let mut second = Vec::new();
                        let mut idx2 = iq;
                        loop {
                            second.push(piece[idx2]);
                            if idx2 == ip {
                                break;
                            }
                            idx2 = (idx2 + 1) % m;
                        }
                        next_pieces.push(first);
                        next_pieces.push(second);
                    }
                    _ => next_pieces.push(piece),
                }
            }
            pieces = next_pieces;
            k += 2;
        }
        let loops: Vec<Vec<CornerSource>> = pieces
            .into_iter()
            .map(|piece| piece.into_iter().map(|i| lp[i].clone()).collect())
            .collect();
        rewrites.push(FaceRewrite { face: f, loops });
    }
    let parent_hm: std::collections::HashMap<i32, (i32, i32)> =
        parent.iter().map(|(&k, &v)| (k, v)).collect();
    let done = rewrite_faces_with_parent(mesh, &rewrites, &parent_hm).map_err(map_kernel_err)?;
    Ok(rewrites
        .into_iter()
        .zip(done)
        .map(|(r, created)| (r.face, created))
        .collect())
}

fn cut_holes(
    mesh: &mut EditMesh,
    faces: &[i32],
    source: &BTreeMap<i32, SourceKey>,
    sources: &[&EditMesh; 2],
    tolerance: f64,
) -> Result<BTreeMap<i32, String>, OpError> {
    let mut keys: BTreeMap<i32, String> = BTreeMap::new();
    let mut bucket: BTreeMap<String, BTreeSet<i32>> = BTreeMap::new();
    for &f in faces {
        let s = source[&f];
        let k = format!("{}:{}", s.operand, s.face);
        bucket.entry(k.clone()).or_default().insert(f);
        keys.insert(f, k);
    }
    let names: Vec<String> = bucket.keys().cloned().collect();
    for k in names {
        let mut group: BTreeSet<i32> = bucket.get(&k).cloned().unwrap_or_default();
        let Some(loops) = region_loops(mesh, &group) else {
            continue;
        };
        if loops.len() < 2 {
            continue;
        }
        let mut parts_it = k.split(':');
        let operand: usize = parts_it.next().unwrap().parse().unwrap();
        let src_face: i32 = parts_it.next().unwrap().parse().unwrap();
        let src = sources[operand];
        let src_pts: Vec<Vec3> = src
            .face_vertices(src_face)
            .into_iter()
            .map(|v| src.position(v))
            .collect();
        let n = normalize(newell(&src_pts));
        let [e1, e2] = plane_axes(n);
        let span = |axis: Vec3, halves: &[i32]| -> (f64, f64) {
            let mut lo = f64::INFINITY;
            let mut hi = f64::NEG_INFINITY;
            for &h in halves {
                let t = dot(mesh.position(mesh.h_vert[h as usize]), axis);
                lo = lo.min(t);
                hi = hi.max(t);
            }
            (lo, hi)
        };
        let all: Vec<i32> = loops.iter().flatten().copied().collect();
        let (a1, b1) = span(e1, &all);
        let (a2, b2) = span(e2, &all);
        let across = if b1 - a1 >= b2 - a2 { e2 } else { e1 };
        let mut holes: Vec<(f64, f64)> = loops
            .iter()
            .filter(|lp| {
                let pts: Vec<Vec3> = lp
                    .iter()
                    .map(|&h| mesh.position(mesh.h_vert[h as usize]))
                    .collect();
                dot(newell(&pts), n) < 0.0
            })
            .map(|lp| span(across, lp))
            .collect();
        holes.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.total_cmp(&y.1)));
        let mut cuts: Vec<f64> = Vec::new();
        for (lo, hi) in holes {
            if cuts.iter().any(|&c| c > lo + tolerance && c < hi - tolerance) {
                continue;
            }
            cuts.push((lo + hi) * 0.5);
        }
        for &offset in &cuts {
            let point = scale(across, offset);
            let rewritten = bisect_subset(mesh, point, across, tolerance, &group)?;
            let moved: Vec<(i32, String, bool, Vec<i32>)> = rewritten
                .into_iter()
                .map(|(f, created)| {
                    let from = keys.get(&f).cloned().unwrap_or_default();
                    let in_group = group.contains(&f);
                    (f, from, in_group, created)
                })
                .collect();
            let mut next_group = group.clone();
            for (f, from, _, _) in &moved {
                keys.remove(f);
                if let Some(b) = bucket.get_mut(from) {
                    b.remove(f);
                }
                next_group.remove(f);
            }
            for (_, from, in_group, created) in moved {
                for g in created {
                    keys.insert(g, from.clone());
                    if let Some(b) = bucket.get_mut(&from) {
                        b.insert(g);
                    }
                    if in_group {
                        next_group.insert(g);
                    }
                }
            }
            group = next_group;
        }
        for &f in &group {
            let c = face_centroid(mesh, f);
            let mut sig = String::with_capacity(cuts.len());
            for &offset in &cuts {
                sig.push(if dot(c, across) > offset { '+' } else { '-' });
            }
            keys.insert(f, format!("{k}:{sig}"));
        }
    }
    Ok(keys)
}

fn corners_equal(mesh: &EditMesh, h: i32, k: i32) -> bool {
    for kind in CornerChannelKind::ALL {
        match (mesh.corner(kind, h), mesh.corner(kind, k)) {
            (None, None) => {}
            (Some(a), Some(b)) => {
                for i in 0..a.len() {
                    if (a[i] - b[i]).abs() > VALUE_TOLERANCE {
                        return false;
                    }
                }
            }
            _ => return false,
        }
    }
    true
}

fn corners_linear(mesh: &EditMesh, prev: i32, at: i32, next: i32, t: f64) -> bool {
    for kind in CornerChannelKind::ALL {
        match (
            mesh.corner(kind, prev),
            mesh.corner(kind, at),
            mesh.corner(kind, next),
        ) {
            (Some(a), Some(m), Some(b)) => {
                for i in 0..m.len() {
                    let expected = (a[i] as f64) + ((b[i] as f64) - (a[i] as f64)) * t;
                    if ((m[i] as f64) - expected).abs() > (VALUE_TOLERANCE as f64) {
                        return false;
                    }
                }
            }
            (_, Some(_), _) => return false,
            _ => {}
        }
    }
    true
}

fn joinable_planar(
    mesh: &EditMesh,
    g: i32,
    group: &BTreeSet<i32>,
    group_verts: &BTreeSet<i32>,
    plane_n: Vec3,
    plane_c: Vec3,
    distance: f64,
) -> bool {
    if dot(face_normal(mesh, g), plane_n) <= 0.0 {
        return false;
    }
    let halves = mesh.face_halves(g);
    for &h in &halves {
        if dot(sub(mesh.position(mesh.h_vert[h as usize]), plane_c), plane_n).abs() > distance {
            return false;
        }
    }
    let shared: Vec<bool> = halves
        .iter()
        .map(|&h| group.contains(&mesh.h_face[(h ^ 1) as usize]))
        .collect();
    let runs = (0..shared.len())
        .filter(|&i| shared[i] && !shared[(i + shared.len() - 1) % shared.len()])
        .count();
    if runs != 1 || shared.iter().all(|&s| s) {
        return false;
    }
    let mut on_path: BTreeSet<i32> = BTreeSet::new();
    for (i, &h) in halves.iter().enumerate() {
        if !shared[i] {
            continue;
        }
        if mesh.e_flags[(h >> 1) as usize] != 0 {
            return false;
        }
        let twin = h ^ 1;
        if !corners_equal(mesh, h, mesh.h_next[twin as usize]) {
            return false;
        }
        if !corners_equal(mesh, mesh.h_next[h as usize], twin) {
            return false;
        }
        on_path.insert(mesh.h_vert[h as usize]);
        on_path.insert(mesh.h_vert[twin as usize]);
    }
    for &h in &halves {
        let v = mesh.h_vert[h as usize];
        if !on_path.contains(&v) && group_verts.contains(&v) {
            return false;
        }
    }
    true
}

fn planar_boundary_loop(mesh: &EditMesh, faces: &[i32]) -> Option<Vec<CornerSource>> {
    let inside: BTreeSet<i32> = faces.iter().copied().collect();
    let mut start_of: BTreeMap<i32, i32> = BTreeMap::new();
    for &f in faces {
        for h in mesh.face_halves(f) {
            if inside.contains(&mesh.h_face[(h ^ 1) as usize]) {
                continue;
            }
            let v = mesh.h_vert[h as usize];
            if start_of.insert(v, h).is_some() {
                return None;
            }
        }
    }
    let first = *start_of.values().min()?;
    let mut lp = Vec::with_capacity(start_of.len());
    let mut h = first;
    loop {
        lp.push(CornerSource::from_corner(mesh.h_vert[h as usize], h));
        let next_v = mesh.h_vert[mesh.h_next[h as usize] as usize];
        let Some(&nh) = start_of.get(&next_v) else {
            return None;
        };
        h = nh;
        if h == first || lp.len() > start_of.len() {
            break;
        }
    }
    if lp.len() == start_of.len() {
        Some(lp)
    } else {
        None
    }
}

fn remove_collinear_keyed(
    mesh: &mut EditMesh,
    faces: &[i32],
    distance: f64,
    origin: &mut BTreeMap<i32, i32>,
) -> Result<usize, OpError> {
    let mut removed = 0usize;
    let mut current: BTreeSet<i32> = faces.iter().copied().collect();
    for _pass in 0..64 {
        let mut around: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
        for f in mesh.faces() {
            for h in mesh.face_halves(f) {
                around.entry(mesh.h_vert[h as usize]).or_default().push(h);
            }
        }
        let mut touched: BTreeSet<i32> = BTreeSet::new();
        let mut drops: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
        let mut joined: Vec<(i32, i32, u8)> = Vec::new();
        let mut cand_set: BTreeSet<i32> = BTreeSet::new();
        for &f in &current {
            for v in mesh.face_vertices(f) {
                cand_set.insert(v);
            }
        }
        for v in cand_set {
            if touched.contains(&v) {
                continue;
            }
            let Some(corners) = around.get(&v) else {
                continue;
            };
            if corners.is_empty() || corners.len() > 2 {
                continue;
            }
            if !corners
                .iter()
                .all(|&h| current.contains(&mesh.h_face[h as usize]))
            {
                continue;
            }
            let mut neighbors: Vec<i32> = Vec::with_capacity(2);
            for &h in corners {
                let n1 = mesh.h_vert[mesh.h_next[h as usize] as usize];
                let n2 = mesh.h_vert[mesh.h_prev[h as usize] as usize];
                if !neighbors.contains(&n1) {
                    neighbors.push(n1);
                }
                if !neighbors.contains(&n2) {
                    neighbors.push(n2);
                }
            }
            if neighbors.len() != 2 {
                continue;
            }
            let (a, b) = (neighbors[0], neighbors[1]);
            if touched.contains(&a) || touched.contains(&b) || mesh.find_half(a, b) != NONE {
                continue;
            }
            let pa = mesh.position(a);
            let pb = mesh.position(b);
            let pv = mesh.position(v);
            let d = sub(pb, pa);
            let len2 = dot(d, d);
            if len2 == 0.0 {
                continue;
            }
            let t = dot(sub(pv, pa), d) / len2;
            if t <= 0.0 || t >= 1.0 {
                continue;
            }
            let off = sub(sub(pv, pa), scale(d, t));
            if dot(off, off) > distance * distance {
                continue;
            }
            let ha = mesh.find_half(a, v);
            let hb = mesh.find_half(v, b);
            if ha == NONE || hb == NONE {
                continue;
            }
            let fl = mesh.e_flags[(ha >> 1) as usize];
            if fl != mesh.e_flags[(hb >> 1) as usize] {
                continue;
            }
            let fits = corners.iter().all(|&h| {
                let f = mesh.h_face[h as usize];
                let len = mesh.f_len[f as usize] as usize;
                let dropping = drops.get(&f).map_or(0, BTreeSet::len);
                if len.saturating_sub(dropping) <= 3 {
                    return false;
                }
                let prev = mesh.h_prev[h as usize];
                let next = mesh.h_next[h as usize];
                let along = mesh.h_vert[prev as usize];
                corners_linear(mesh, prev, h, next, if along == a { t } else { 1.0 - t })
            });
            if !fits {
                continue;
            }
            for &h in corners {
                let f = mesh.h_face[h as usize];
                drops.entry(f).or_default().insert(v);
            }
            joined.push((a, b, fl));
            touched.insert(v);
            touched.insert(a);
            touched.insert(b);
        }
        if drops.is_empty() {
            break;
        }
        let rewrites: Vec<FaceRewrite> = drops
            .iter()
            .map(|(&face, verts)| {
                let lp: Vec<CornerSource> = mesh
                    .face_halves(face)
                    .into_iter()
                    .filter(|&h| !verts.contains(&mesh.h_vert[h as usize]))
                    .map(|h| CornerSource::from_corner(mesh.h_vert[h as usize], h))
                    .collect();
                FaceRewrite {
                    face,
                    loops: vec![lp],
                }
            })
            .collect();
        let done = rewrite_faces(mesh, &rewrites).map_err(map_kernel_err)?;
        for (a, b, fl) in joined {
            let h = mesh.find_half(a, b);
            if h != NONE {
                mesh.e_flags[(h >> 1) as usize] = fl;
            }
        }
        let mut next = current.clone();
        let from: Vec<i32> = rewrites
            .iter()
            .map(|r| origin.get(&r.face).copied().unwrap_or(r.face))
            .collect();
        for r in &rewrites {
            next.remove(&r.face);
            origin.remove(&r.face);
        }
        for (i, created) in done.iter().enumerate() {
            if let Some(&g) = created.first() {
                next.insert(g);
                origin.insert(g, from[i]);
            }
        }
        current = next;
        let mut dropped: BTreeSet<i32> = BTreeSet::new();
        for verts in drops.values() {
            dropped.extend(verts.iter().copied());
        }
        for v in &dropped {
            mesh.remove_vertex(*v);
        }
        removed += dropped.len();
    }
    Ok(removed)
}

fn merge_planar_keyed(
    mesh: &mut EditMesh,
    faces: &[i32],
    keys: &BTreeMap<i32, String>,
    distance: f64,
) -> Result<(Vec<i32>, BTreeMap<i32, i32>, usize, usize), OpError> {
    let candidates: BTreeSet<i32> = faces.iter().copied().collect();
    let mut order: Vec<(i32, f64)> = faces
        .iter()
        .copied()
        .map(|f| (f, face_area(mesh, f)))
        .collect();
    order.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    let mut assigned: BTreeSet<i32> = BTreeSet::new();
    let mut groups: Vec<Vec<i32>> = Vec::new();
    for (seed, _) in order {
        if assigned.contains(&seed) {
            continue;
        }
        let plane_n = face_normal(mesh, seed);
        let plane_c = face_centroid(mesh, seed);
        let k = &keys[&seed];
        let mut group: BTreeSet<i32> = BTreeSet::from([seed]);
        let mut group_verts: BTreeSet<i32> = mesh.face_vertices(seed).into_iter().collect();
        assigned.insert(seed);
        let mut queue: VecDeque<i32> = VecDeque::new();
        for h in mesh.face_halves(seed) {
            let g = mesh.h_face[(h ^ 1) as usize];
            if g != NONE && !assigned.contains(&g) && candidates.contains(&g) && &keys[&g] == k {
                queue.push_back(g);
            }
        }
        while let Some(g) = queue.pop_front() {
            if assigned.contains(&g) {
                continue;
            }
            if !joinable_planar(mesh, g, &group, &group_verts, plane_n, plane_c, distance) {
                continue;
            }
            group.insert(g);
            assigned.insert(g);
            for v in mesh.face_vertices(g) {
                group_verts.insert(v);
            }
            for h in mesh.face_halves(g) {
                let nb = mesh.h_face[(h ^ 1) as usize];
                if nb != NONE
                    && !assigned.contains(&nb)
                    && candidates.contains(&nb)
                    && &keys[&nb] == k
                {
                    queue.push_back(nb);
                }
            }
        }
        let mut sorted: Vec<i32> = group.into_iter().collect();
        sorted.sort_unstable();
        groups.push(sorted);
    }

    let mut rewrites: Vec<FaceRewrite> = Vec::new();
    let mut merged_groups = 0usize;
    let mut kept: Vec<i32> = Vec::new();
    let mut interior: BTreeSet<i32> = BTreeSet::new();
    for group in groups {
        if group.len() == 1 {
            kept.push(group[0]);
            continue;
        }
        let Some(lp) = planar_boundary_loop(mesh, &group) else {
            return Err(
                OpError::degenerate("every merged planar group has one boundary loop")
                    .with_detail(format!("{{\"faces\":{}}}", group.len())),
            );
        };
        for &f in &group {
            for v in mesh.face_vertices(f) {
                interior.insert(v);
            }
        }
        rewrites.push(FaceRewrite {
            face: group[0],
            loops: vec![lp],
        });
        merged_groups += 1;
        for &f in &group[1..] {
            rewrites.push(FaceRewrite {
                face: f,
                loops: Vec::new(),
            });
        }
    }

    let mut origin: BTreeMap<i32, i32> = BTreeMap::new();
    for f in kept {
        origin.insert(f, f);
    }
    if !rewrites.is_empty() {
        let done = rewrite_faces(mesh, &rewrites).map_err(map_kernel_err)?;
        for (i, rw) in rewrites.iter().enumerate() {
            if let Some(&g) = done[i].first() {
                origin.insert(g, rw.face);
            }
        }
        let mut used: BTreeSet<i32> = BTreeSet::new();
        for f in mesh.faces() {
            for v in mesh.face_vertices(f) {
                used.insert(v);
            }
        }
        for v in interior {
            if !used.contains(&v) {
                mesh.remove_vertex(v);
            }
        }
    }
    let current_faces: Vec<i32> = origin.keys().copied().collect();
    let removed_verts = remove_collinear_keyed(mesh, &current_faces, distance, &mut origin)?;
    let mut out_faces: Vec<i32> = origin.keys().copied().collect();
    out_faces.sort_unstable();
    Ok((out_faces, origin, merged_groups, removed_verts))
}

fn loop_width(points: &[Vec3]) -> f64 {
    let mut longest = -1.0f64;
    let mut from = 0usize;
    let n = points.len();
    for i in 0..n {
        let d = sub(points[(i + 1) % n], points[i]);
        let l = dot(d, d);
        if l > longest {
            longest = l;
            from = i;
        }
    }
    let a = points[from];
    let d = sub(points[(from + 1) % n], a);
    let len2 = dot(d, d);
    let mut width = 0.0f64;
    for &p in points {
        let r = sub(p, a);
        let t = if len2 > 0.0 { dot(r, d) / len2 } else { 0.0 };
        width = width.max(length(sub(r, scale(d, t))));
    }
    width
}

fn planes_point(planes: &[(Vec3, f64)], near: Vec3) -> Vec3 {
    let mu = 1e-9;
    let mut a = [mu, 0.0, 0.0, 0.0, mu, 0.0, 0.0, 0.0, mu];
    let mut b = [near[0] * mu, near[1] * mu, near[2] * mu];
    for &(n, w) in planes {
        for i in 0..3 {
            b[i] += n[i] * w;
            for j in 0..3 {
                a[i * 3 + j] += n[i] * n[j];
            }
        }
    }
    for c in 0..3 {
        let mut pivot = c;
        for r in (c + 1)..3 {
            if a[r * 3 + c].abs() > a[pivot * 3 + c].abs() {
                pivot = r;
            }
        }
        if pivot != c {
            for k in 0..3 {
                a.swap(c * 3 + k, pivot * 3 + k);
            }
            b.swap(c, pivot);
        }
        let diag = a[c * 3 + c];
        for r in (c + 1)..3 {
            let factor = a[r * 3 + c] / diag;
            for k in c..3 {
                a[r * 3 + k] -= factor * a[c * 3 + k];
            }
            b[r] -= factor * b[c];
        }
    }
    let mut x = [0.0f64; 3];
    for r in (0..3).rev() {
        let mut sum = b[r];
        for k in (r + 1)..3 {
            sum -= a[r * 3 + k] * x[k];
        }
        x[r] = sum / a[r * 3 + r];
    }
    x
}

struct SliverPlan {
    loops: BTreeMap<i32, Vec<CornerSource>>,
    moved: BTreeMap<i32, Vec3>,
    removed: Vec<i32>,
}

fn plan_sliver(
    mesh: &EditMesh,
    f: i32,
    max_move: f64,
    tolerance: f64,
    around: &BTreeMap<i32, BTreeSet<i32>>,
) -> Option<SliverPlan> {
    let own = mesh.face_vertices(f);
    let own_set: BTreeSet<i32> = own.iter().copied().collect();
    let mut patch: BTreeSet<i32> = BTreeSet::new();
    for &v in &own {
        if let Some(set) = around.get(&v) {
            for &g in set {
                patch.insert(g);
            }
        }
    }
    let mut planes: BTreeMap<i32, (Vec3, f64, f64)> = BTreeMap::new();
    let mut corners: BTreeMap<i32, Vec<i32>> = BTreeMap::new();
    for &g in &patch {
        let halves = mesh.face_halves(g);
        if g != f {
            let pts: Vec<Vec3> = halves
                .iter()
                .map(|&h| mesh.position(mesh.h_vert[h as usize]))
                .collect();
            let normal = newell(&pts);
            let n = normalize(normal);
            if n == [0.0, 0.0, 0.0] {
                return None;
            }
            let mut w = 0.0;
            for &p in &pts {
                w += dot(n, p) / (pts.len() as f64);
            }
            planes.insert(g, (n, w, length(normal) * 0.5));
        }
        corners.insert(g, halves);
    }
    let mut parent: BTreeMap<i32, i32> = BTreeMap::new();
    let find = |parent: &BTreeMap<i32, i32>, mut v: i32| -> i32 {
        while let Some(&p) = parent.get(&v) {
            v = p;
        }
        v
    };
    let mut position: BTreeMap<i32, Vec3> = BTreeMap::new();
    let at = |position: &BTreeMap<i32, Vec3>, v: i32| -> Vec3 {
        position.get(&v).copied().unwrap_or_else(|| mesh.position(v))
    };
    let loop_of = |parent: &BTreeMap<i32, i32>, g: i32| -> Vec<i32> {
        let mut out: Vec<i32> = Vec::new();
        for &h in &corners[&g] {
            let v = find(parent, mesh.h_vert[h as usize]);
            if out.last().copied() != Some(v) {
                out.push(v);
            }
        }
        while out.len() > 1 && out.first() == out.last() {
            out.pop();
        }
        out
    };
    for _step in 0..own.len() {
        let lp = loop_of(&parent, f);
        let uniq: BTreeSet<i32> = lp.iter().copied().collect();
        if lp.len() < 3 || uniq.len() < lp.len() {
            break;
        }
        let mut best = 0usize;
        let mut shortest = f64::INFINITY;
        for i in 0..lp.len() {
            let d = length(sub(
                at(&position, lp[(i + 1) % lp.len()]),
                at(&position, lp[i]),
            ));
            if d < shortest {
                shortest = d;
                best = i;
            }
        }
        if shortest > max_move {
            return None;
        }
        let a = lp[best];
        let b = lp[(best + 1) % lp.len()];
        let pa = at(&position, a);
        let pb = at(&position, b);
        let near = [
            (pa[0] + pb[0]) * 0.5,
            (pa[1] + pb[1]) * 0.5,
            (pa[2] + pb[2]) * 0.5,
        ];
        parent.insert(b, a);
        let mut constraints: Vec<(Vec3, f64)> = Vec::new();
        for (&g, &(n, w, _)) in &planes {
            let after = loop_of(&parent, g);
            if after.len() >= 3 && after.contains(&a) {
                constraints.push((n, w));
            }
        }
        let p = planes_point(&constraints, near);
        for &v in &own_set {
            if find(&parent, v) == a && length(sub(p, mesh.position(v))) > max_move {
                return None;
            }
        }
        position.insert(a, p);
    }
    if loop_of(&parent, f).len() >= 3 {
        return None;
    }
    let mut loops: BTreeMap<i32, Vec<CornerSource>> = BTreeMap::new();
    let mut edges: BTreeSet<(i32, i32)> = BTreeSet::new();
    for &g in &patch {
        let mut lp: Vec<CornerSource> = Vec::new();
        for &h in &corners[&g] {
            let v = find(&parent, mesh.h_vert[h as usize]);
            if lp.last().map(|c| c.v) != Some(v) {
                lp.push(CornerSource::from_corner(v, h));
            }
        }
        while lp.len() > 1 && lp.first().map(|c| c.v) == lp.last().map(|c| c.v) {
            lp.pop();
        }
        if g == f || lp.len() < 3 {
            loops.insert(g, Vec::new());
            continue;
        }
        let vs: Vec<i32> = lp.iter().map(|c| c.v).collect();
        let uniq: BTreeSet<i32> = vs.iter().copied().collect();
        if uniq.len() != vs.len() {
            return None;
        }
        let (pn, pw, p_area) = planes[&g];
        let pts: Vec<Vec3> = vs.iter().map(|&v| at(&position, v)).collect();
        for &q in &pts {
            if (dot(pn, q) - pw).abs() > tolerance {
                return None;
            }
        }
        let area = dot(newell(&pts), pn) * 0.5;
        if area <= 0.0 || (area <= tolerance * tolerance && p_area > tolerance * tolerance) {
            return None;
        }
        if triangulate_loop(&pts).is_none() {
            return None;
        }
        for i in 0..vs.len() {
            let x = vs[i];
            let y = vs[(i + 1) % vs.len()];
            if !edges.insert((x, y)) {
                return None;
            }
            let h = mesh.find_half(x, y);
            if h != NONE && !patch.contains(&mesh.h_face[h as usize]) {
                return None;
            }
        }
        loops.insert(g, lp);
    }
    let mut moved: BTreeMap<i32, Vec3> = BTreeMap::new();
    for (v, p) in position {
        if find(&parent, v) == v {
            moved.insert(v, p);
        }
    }
    let removed: Vec<i32> = own.into_iter().filter(|&v| find(&parent, v) != v).collect();
    Some(SliverPlan {
        loops,
        moved,
        removed,
    })
}

fn collapse_slivers_keyed(
    mesh: &mut EditMesh,
    faces: &[i32],
    limit_fn: impl Fn(i32) -> f64,
    tolerance: f64,
) -> Result<(Vec<i32>, BTreeMap<i32, i32>, usize), OpError> {
    let mut origin: BTreeMap<i32, i32> = faces.iter().copied().map(|f| (f, f)).collect();
    let mut collapsed = 0usize;
    for _pass in 0..4 {
        let mut around: BTreeMap<i32, BTreeSet<i32>> = BTreeMap::new();
        for g in mesh.faces() {
            for v in mesh.face_vertices(g) {
                around.entry(v).or_default().insert(g);
            }
        }
        let mut candidates: Vec<(i32, f64)> = origin
            .keys()
            .copied()
            .filter(|&f| mesh.is_face_alive(f))
            .map(|f| {
                let pts: Vec<Vec3> = mesh
                    .face_vertices(f)
                    .into_iter()
                    .map(|v| mesh.position(v))
                    .collect();
                (f, loop_width(&pts))
            })
            .filter(|&(f, w)| w <= limit_fn(origin[&f]))
            .collect();
        candidates.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        let mut changed = false;
        for (f, _) in candidates {
            if !origin.contains_key(&f) || !mesh.is_face_alive(f) {
                continue;
            }
            let max_move = 2.0 * limit_fn(origin[&f]).max(tolerance);
            let Some(plan) = plan_sliver(mesh, f, max_move, tolerance, &around) else {
                continue;
            };
            let rewrites: Vec<FaceRewrite> = plan
                .loops
                .into_iter()
                .map(|(face, lp)| FaceRewrite {
                    face,
                    loops: if lp.len() >= 3 { vec![lp] } else { Vec::new() },
                })
                .collect();
            for r in &rewrites {
                for v in mesh.face_vertices(r.face) {
                    if let Some(set) = around.get_mut(&v) {
                        set.remove(&r.face);
                    }
                }
            }
            for (v, p) in plan.moved {
                mesh.set_position(v, p[0], p[1], p[2]);
            }
            let done = rewrite_faces(mesh, &rewrites).map_err(map_kernel_err)?;
            for created in &done {
                for &g in created {
                    for v in mesh.face_vertices(g) {
                        around.entry(v).or_default().insert(g);
                    }
                }
            }
            let from: Vec<Option<i32>> = rewrites.iter().map(|r| origin.get(&r.face).copied()).collect();
            for r in &rewrites {
                origin.remove(&r.face);
            }
            for (i, created) in done.into_iter().enumerate() {
                if let Some(src) = from[i] {
                    for g in created {
                        origin.insert(g, src);
                    }
                }
            }
            for v in plan.removed {
                mesh.remove_vertex(v);
                around.remove(&v);
            }
            collapsed += 1;
            changed = true;
        }
        if !changed {
            break;
        }
    }
    let mut out_faces: Vec<i32> = origin.keys().copied().collect();
    out_faces.sort_unstable();
    Ok((out_faces, origin, collapsed))
}

fn bounds_of_mesh(m: &EditMesh, min: &mut Vec3, max: &mut Vec3) {
    for v in m.vertices() {
        let p = m.position(v);
        for k in 0..3 {
            min[k] = min[k].min(p[k]);
            max[k] = max[k].max(p[k]);
        }
    }
}

fn diagonal_of(meshes: &[&EditMesh; 2]) -> f64 {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for &m in meshes {
        bounds_of_mesh(m, &mut min, &mut max);
    }
    length(sub(max, min))
}

fn stray_vertex(result: &EditMesh, sources: &[&EditMesh; 2], op: BooleanJobOp) -> Option<Vec3> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    bounds_of_mesh(sources[0], &mut min, &mut max);
    if op == BooleanJobOp::Union {
        bounds_of_mesh(sources[1], &mut min, &mut max);
    }
    let slack = STRAY_REACH * length(sub(max, min));
    for v in result.vertices() {
        let p = result.position(v);
        for k in 0..3 {
            if p[k] < min[k] - slack || p[k] > max[k] + slack {
                return Some(p);
            }
        }
    }
    None
}

/// Full-contract boolean (`Union` or `Difference`) over `run_boolean_job`, matching `boolean.ts`.
pub(crate) fn boolean_op_full(
    mesh: &mut EditMesh,
    op: BooleanJobOp,
    operand: &EditMesh,
    operand_material: Option<&str>,
    attribution: Attribution,
    tolerance: f64,
    work_budget: f64,
    diagnostics: &mut Vec<OpDiagnosticMsg>,
) -> Result<(), OpError> {
    let op_name = match op {
        BooleanJobOp::Union => "union",
        BooleanJobOp::Difference => "difference",
        BooleanJobOp::Intersection => "intersection",
        BooleanJobOp::Split => "split",
    };

    let floats_a: Vec<i32> = mesh
        .faces()
        .into_iter()
        .filter(|&f| (mesh.f_flags[f as usize] & FACE_FLOAT) != 0)
        .collect();
    let floats_b: Vec<i32> = operand
        .faces()
        .into_iter()
        .filter(|&f| (operand.f_flags[f as usize] & FACE_FLOAT) != 0)
        .collect();

    let mut passengers: Vec<EditMesh> = Vec::new();
    let a_owned: EditMesh;
    let a_ref: &EditMesh = if !floats_a.is_empty() {
        passengers.push(extract_faces(mesh, &floats_a)?);
        let drop: BTreeSet<i32> = floats_a.iter().copied().collect();
        let keep: Vec<i32> = mesh
            .faces()
            .into_iter()
            .filter(|f| !drop.contains(f))
            .collect();
        a_owned = extract_faces(mesh, &keep)?;
        &a_owned
    } else {
        mesh
    };
    let b_owned: EditMesh;
    let b_ref: &EditMesh = if !floats_b.is_empty() {
        if op == BooleanJobOp::Union {
            passengers.push(extract_faces(operand, &floats_b)?);
        }
        let drop: BTreeSet<i32> = floats_b.iter().copied().collect();
        let keep: Vec<i32> = operand
            .faces()
            .into_iter()
            .filter(|f| !drop.contains(f))
            .collect();
        b_owned = extract_faces(operand, &keep)?;
        &b_owned
    } else {
        operand
    };

    for (which, solid, floats) in [
        ("target", a_ref, &floats_a),
        ("operand", b_ref, &floats_b),
    ] {
        if solid.face_count() == 0 && !floats.is_empty() {
            return Err(OpError::precondition(format!(
                "the {which} has a solid (non-floating) part to {op_name}"
            ))
            .with_detail(format!(
                "{{\"operand\":{},\"floatingFaces\":{}}}",
                json_escape(which),
                floats.len()
            ))
            .with_hint(
                "only floating detail shells remain: unfloat them with m.markFloat(sel.all(), false), or join a solid first",
            ));
        }
    }

    closed_check(a_ref, "target")?;
    component_check(a_ref, "target", tolerance, work_budget)?;
    closed_check(b_ref, "operand")?;
    component_check(b_ref, "operand", tolerance, work_budget)?;

    let job = run_boolean_job(a_ref, b_ref, op, tolerance, work_budget).map_err(map_kernel_err)?;
    let sources = [a_ref, b_ref];
    let triangles = [job_triangles(a_ref), job_triangles(b_ref)];

    let mut next = mesh.clone();
    for f in next.faces() {
        next.remove_face(f);
    }
    for v in next.vertices() {
        next.remove_vertex(v);
    }

    let mut locations: Vec<(&'static str, Vec3)> = Vec::new();
    let sliver_width = SLIVER_SIZE * diagonal_of(&sources);
    let mut merged_groups = 0usize;
    let mut removed_vertices = 0usize;
    let mut collapsed_slivers = 0usize;

    let out0 = &job.outputs[0];
    for loc in &out0.locations {
        let reason = if loc.reason == 0 {
            "open-edge"
        } else {
            "non-manifold-edge"
        };
        locations.push((reason, loc.position));
    }

    let (written_faces, written_source) = write_output(
        &mut next,
        &out0.mesh,
        &out0.provenance,
        &sources,
        &triangles,
        tolerance,
        attribution.label != 0,
    )?;

    let mut keys = cut_holes(&mut next, &written_faces, &written_source, &sources, tolerance)?;
    let mut current: Vec<i32> = keys.keys().copied().collect();
    current.sort_unstable();
    for _pass in 0..4 {
        let (next_faces, origin, merged, rem_v) =
            merge_planar_keyed(&mut next, &current, &keys, tolerance * 10.0)?;
        merged_groups += merged;
        removed_vertices += rem_v;
        let mut rekeyed = BTreeMap::new();
        for (f, from) in origin {
            rekeyed.insert(f, keys[&from].clone());
        }
        keys = rekeyed;
        current = next_faces;
        if merged == 0 {
            break;
        }
    }

    let keys_ref = &keys;
    let (sliver_faces, sliver_origin, collapsed) = collapse_slivers_keyed(
        &mut next,
        &current,
        |f| {
            let mut it = keys_ref[&f].split(':');
            let operand_i: usize = it.next().unwrap().parse().unwrap();
            let sf: i32 = it.next().unwrap().parse().unwrap();
            let src = sources[operand_i];
            let pts: Vec<Vec3> = src
                .face_vertices(sf)
                .into_iter()
                .map(|v| src.position(v))
                .collect();
            let across = loop_width(&pts);
            (4.0 * tolerance).max(sliver_width.min(SLIVER_SHARE * across))
        },
        tolerance,
    )?;
    collapsed_slivers += collapsed;
    let mut final_source: BTreeMap<i32, SourceKey> = BTreeMap::new();
    for (f, from) in sliver_origin {
        let mut it = keys[&from].split(':');
        let operand_u8: u8 = it.next().unwrap().parse().unwrap();
        let sf: i32 = it.next().unwrap().parse().unwrap();
        final_source.insert(
            f,
            SourceKey {
                operand: operand_u8,
                face: sf,
            },
        );
    }
    if collapsed > 0 {
        mark_cut_curve(&mut next, &sliver_faces, &final_source);
    }

    let mut mapped = 0usize;
    let mut cut_b_count = 0usize;
    let cut_b_role = if attribution.label == 0 {
        0
    } else {
        next.name_index_role("cutB")
    };
    let op_mat_idx = operand_material.map(|m| next.name_index_material(m));

    for &f in &sliver_faces {
        let s = final_source[&f];
        let src = sources[s.operand as usize];
        let src_tris = triangles[s.operand as usize][s.face as usize].as_deref();
        if on_source_face(&next, f, src, s.face, src_tris, tolerance * 10.0) {
            mapped += 1;
        } else if locations.len() < 32 {
            locations.push(("unmapped-face", face_centroid(&next, f)));
        }
        if s.operand == 1 {
            if let Some(mi) = op_mat_idx {
                next.f_material[f as usize] = mi;
            }
            cut_b_count += 1;
            if attribution.label != 0 {
                next.f_label[f as usize] = attribution.label;
                next.f_role[f as usize] = cut_b_role;
            }
            if attribution.tag >= 0 {
                next.add_tag(f, attribution.tag);
            }
        }
    }

    let volume_a = faces_volume(a_ref, &a_ref.faces());
    let volume_b = faces_volume(b_ref, &b_ref.faces());
    let slack = tolerance * (faces_area(a_ref, &a_ref.faces()) + faces_area(b_ref, &b_ref.faces()));
    let result_volume = faces_volume(&next, &sliver_faces);

    if op == BooleanJobOp::Difference && sliver_faces.is_empty() {
        return Err(OpError::degenerate(format!(
            "the {op_name} leaves part of the target outside the operand"
        ))
        .with_detail(format!(
            "{{\"volume\":{{\"target\":{},\"operand\":{}}}}}",
            json_f64(volume_a),
            json_f64(volume_b)
        ))
        .with_hint("the operand covers the whole target; shrink or move it, or delete the target instead"));
    }
    match op {
        BooleanJobOp::Difference => {
            if cut_b_count == 0 {
                return Err(
                    OpError::no_effect("the operand removes material from the target")
                        .with_detail(format!(
                            "{{\"volume\":{{\"target\":{},\"operand\":{}}}}}",
                            json_f64(volume_a),
                            json_f64(volume_b)
                        ))
                        .with_hint("move or resize the operand so it overlaps the target"),
                );
            }
            if result_volume < (volume_a - volume_b) - slack || result_volume > volume_a + slack {
                let mut lo = [f64::INFINITY; 3];
                let mut hi = [f64::NEG_INFINITY; 3];
                bounds_of_mesh(&next, &mut lo, &mut hi);
                let ctr = [
                    (lo[0] + hi[0]) * 0.5,
                    (lo[1] + hi[1]) * 0.5,
                    (lo[2] + hi[2]) * 0.5,
                ];
                locations.push(("volume", ctr));
            }
        }
        BooleanJobOp::Union => {
            if result_volume < volume_a.max(volume_b) - slack
                || result_volume > (volume_a + volume_b) + slack
            {
                let mut lo = [f64::INFINITY; 3];
                let mut hi = [f64::NEG_INFINITY; 3];
                bounds_of_mesh(&next, &mut lo, &mut hi);
                let ctr = [
                    (lo[0] + hi[0]) * 0.5,
                    (lo[1] + hi[1]) * 0.5,
                    (lo[2] + hi[2]) * 0.5,
                ];
                locations.push(("volume", ctr));
            }
        }
        _ => {}
    }

    if !locations.iter().any(|&(r, _)| r == "volume") {
        if let Some(stray) = stray_vertex(&next, &sources, op) {
            return Err(
                OpError::internal("every result vertex lies within the operand bounds")
                    .with_detail(format!(
                        "{{\"guard\":\"locality\",\"operation\":{},\"vertex\":{}}}",
                        json_escape(op_name),
                        json_vec3(stray)
                    )),
            );
        }
    }

    for e in next.edges() {
        if !next.is_boundary_edge(e) || locations.iter().any(|&(r, _)| r == "open-edge") {
            continue;
        }
        let [p, q] = next.edge_vertices(e);
        let pa = next.position(p);
        let pb = next.position(q);
        locations.push((
            "open-edge",
            [
                (pa[0] + pb[0]) * 0.5,
                (pa[1] + pb[1]) * 0.5,
                (pa[2] + pb[2]) * 0.5,
            ],
        ));
    }

    let partial = out0.metrics.open_edges > 0
        || out0.metrics.non_manifold > 0
        || !locations.is_empty();
    if partial {
        let broken = locations.is_empty()
            || locations.iter().any(|&(r, _)| r != "unmapped-face")
            || next.edges().iter().any(|&e| next.is_boundary_edge(e));
        let locs_json: Vec<String> = locations
            .iter()
            .take(32)
            .map(|&(reason, pos)| {
                format!(
                    "{{\"reason\":{},\"position\":{}}}",
                    json_escape(reason),
                    json_vec3(pos)
                )
            })
            .collect();
        return Err(OpError::new(
            "model-partial",
            if broken {
                format!("the {op_name} result is a closed manifold within the operands' volume bounds")
            } else {
                format!("the {op_name} result is a closed manifold whose faces all map to their sources")
            },
        )
        .with_detail(format!(
            "{{\"operation\":{},\"status\":\"partial\",\"locations\":[{}]}}",
            json_escape(op_name),
            locs_json.join(",")
        ))
        .with_hint(if broken {
            "inspect detail.locations; the result is open, non-manifold or outside the volume bounds, which onPartial: 'accept' does not keep; adjust the operands (coplanar or touching geometry is the usual cause)"
        } else {
            "inspect detail.locations; adjust the operands (coplanar or touching geometry is the usual cause), or pass onPartial: 'accept' to keep the partial result"
        }));
    }

    // Warn on unset corner channels (matches boolean.ts lines 1184-1195)
    let unset: Vec<&'static str> = CornerChannelKind::ALL
        .into_iter()
        .filter(|&kind| {
            next.channels[kind as usize].is_some()
                && sliver_faces.iter().any(|&f| {
                    next.face_halves(f)
                        .into_iter()
                        .any(|h| next.corner(kind, h).is_none())
                })
        })
        .map(CornerChannelKind::name)
        .collect();
    if !unset.is_empty() {
        let ch_json: Vec<String> = unset.iter().map(|&c| json_escape(c)).collect();
        diagnostics.push(
            OpDiagnosticMsg::warn(format!(
                "faces without a source value have no {} values; re-project before export",
                unset.join(", ")
            ))
            .with_detail(format!("{{\"channels\":[{}]}}", ch_json.join(","))),
        );
    }

    diagnostics.push(
        OpDiagnosticMsg::info(format!("{op_name} ran on the rust backend (exact)")).with_detail(
            format!(
                "{{\"operation\":{},\"status\":\"ok\",\"backend\":\"rust\",\"metrics\":{{\"resultFaces\":{},\"mergedGroups\":{},\"removedVertices\":{},\"slivers\":{},\"provenanceMapped\":{},\"provenanceFaces\":{}}}}}",
                json_escape(op_name),
                sliver_faces.len(),
                merged_groups,
                removed_vertices,
                collapsed_slivers,
                mapped,
                sliver_faces.len()
            ),
        ),
    );

    for shells in &passengers {
        append_mesh_into(&mut next, shells)?;
    }

    *mesh = next;
    Ok(())
}

// ---- Hole operator core (`hole.ts`) -------------------------------------------------------

struct Frame {
    normal: Vec3,
    u: Vec3,
    v: Vec3,
    origin: Vec3,
}

fn frame_of(normal: Vec3, point: Vec3) -> Frame {
    let mut axis = 0usize;
    for k in 1..3 {
        if normal[k].abs() > normal[axis].abs() {
            axis = k;
        }
    }
    let mut reference = [0.0; 3];
    reference[(axis + 1) % 3] = 1.0;
    let u = normalize(sub(reference, scale(normal, dot(reference, normal))));
    Frame {
        normal,
        u,
        v: cross(normal, u),
        origin: scale(normal, dot(point, normal)),
    }
}

fn plane_of_faces(
    mesh: &EditMesh,
    faces: &[i32],
    tolerance: f64,
) -> Result<(Vec3, Vec3), OpError> {
    let Some(&first) = faces.first() else {
        return Err(
            OpError::precondition("the selection holds at least one face")
                .with_detail("{\"reason\":\"hole-face\",\"faces\":0}")
                .with_hint("select the planar face the holes open into"),
        );
    };
    if !mesh.is_face_alive(first) {
        return Err(
            OpError::precondition("the selected faces are planar and coplanar")
                .with_detail(format!("{{\"reason\":\"hole-face\",\"face\":{first}}}"))
                .with_hint("select faces of one flat region, for example one top face"),
        );
    }
    let normal = face_normal(mesh, first);
    let first_verts = mesh.face_vertices(first);
    if first_verts.is_empty() {
        return Err(
            OpError::precondition("the selected faces are planar and coplanar")
                .with_detail(format!("{{\"reason\":\"hole-face\",\"face\":{first}}}"))
                .with_hint("select faces of one flat region, for example one top face"),
        );
    }
    let point = mesh.position(first_verts[0]);
    for &f in faces {
        let flat = mesh.is_face_alive(f)
            && dot(face_normal(mesh, f), normal) > 1.0 - 1e-9
            && mesh
                .face_vertices(f)
                .into_iter()
                .all(|v| dot(sub(mesh.position(v), point), normal).abs() <= tolerance * 10.0);
        if !flat {
            return Err(
                OpError::precondition("the selected faces are planar and coplanar")
                    .with_detail(format!("{{\"reason\":\"hole-face\",\"face\":{f}}}"))
                    .with_hint("select faces of one flat region, for example one top face"),
            );
        }
    }
    Ok((normal, point))
}

#[derive(Debug, Clone)]
pub enum HoleShape {
    Simple {
        diameter: f64,
    },
    Counterbore {
        diameter: f64,
        cb_diameter: f64,
        cb_depth: f64,
    },
    Countersink {
        diameter: f64,
        cs_diameter: f64,
        cs_angle: Option<f64>,
    },
    Tapped {
        thread: String,
        modeled: bool,
    },
}

struct Cutter {
    profile: Vec<[f64; 2]>,
    rim: f64,
    step_depth: Option<f64>,
}

fn cutter_of(
    shape: &HoleShape,
    through: bool,
    raw_depth: f64,
    bore: f64,
    depth: f64,
    margin: f64,
) -> Result<Cutter, OpError> {
    let r = bore * 0.5;
    let floor = [[0.0, -depth], [r, -depth]];
    let axis = [0.0, margin];
    match shape {
        HoleShape::Simple { .. } | HoleShape::Tapped { .. } => Ok(Cutter {
            profile: vec![floor[0], floor[1], [r, margin], axis],
            rim: r,
            step_depth: None,
        }),
        HoleShape::Counterbore {
            cb_diameter,
            cb_depth,
            ..
        } => {
            if !finite_positive(*cb_diameter) || *cb_diameter <= bore {
                return Err(invalid_opt(
                    "counterbore.diameter",
                    &json_f64(*cb_diameter),
                    "a finite diameter wider than the bore",
                ));
            }
            if !finite_positive(*cb_depth) || (!through && *cb_depth >= depth) {
                return Err(invalid_opt(
                    "counterbore.depth",
                    &json_f64(*cb_depth),
                    "a finite depth greater than 0 and less than depth",
                ));
            }
            let wide = cb_diameter * 0.5;
            Ok(Cutter {
                profile: vec![
                    floor[0],
                    floor[1],
                    [r, -cb_depth],
                    [wide, -cb_depth],
                    [wide, margin],
                    axis,
                ],
                rim: wide,
                step_depth: Some(*cb_depth),
            })
        }
        HoleShape::Countersink {
            cs_diameter,
            cs_angle,
            ..
        } => {
            let angle = cs_angle.unwrap_or(90.0);
            if !finite_positive(*cs_diameter) || *cs_diameter <= bore {
                return Err(invalid_opt(
                    "countersink.diameter",
                    &json_f64(*cs_diameter),
                    "a finite diameter wider than the bore",
                ));
            }
            if !(angle.is_finite() && angle > 0.0 && angle < 180.0) {
                return Err(invalid_opt(
                    "countersink.angle",
                    &json_f64(angle),
                    "degrees within (0, 180)",
                ));
            }
            let half = (angle * std::f64::consts::PI) / 360.0;
            let slope = sin(half) / cos(half);
            let wide = cs_diameter * 0.5;
            let cone = (wide - r) / slope;
            if !through && cone >= depth {
                return Err(invalid_opt(
                    "depth",
                    &json_f64(raw_depth),
                    "deeper than the countersink cone",
                ));
            }
            let lip = (0.1 * cone).max(margin);
            let flare = wide + 0.1 * (wide - r);
            let top = margin.max(lip);
            let mut profile = vec![floor[0], floor[1], [r, -cone], [flare, 0.1 * cone]];
            if top > 0.1 * cone {
                profile.push([flare, top]);
            }
            profile.push([0.0, top]);
            Ok(Cutter {
                profile,
                rim: wide,
                step_depth: None,
            })
        }
    }
}

fn distinct_centers(centers: &[[f64; 2]], gap: f64) -> bool {
    let gap2 = gap * gap;
    for i in 0..centers.len() {
        for j in (i + 1)..centers.len() {
            let du = centers[i][0] - centers[j][0];
            let dv = centers[i][1] - centers[j][1];
            if du * du + dv * dv < gap2 {
                return false;
            }
        }
    }
    true
}

struct ThreadWall<'a> {
    places: &'a [Vec3],
    radius: f64,
}

fn outside_bore(mesh: &EditMesh, face: i32, normal: Vec3, wall: &ThreadWall<'_>) -> bool {
    let c = face_centroid(mesh, face);
    let mut nearest = f64::INFINITY;
    for &place in wall.places {
        let d = sub(c, place);
        let r = sub(d, scale(normal, dot(d, normal)));
        nearest = nearest.min(dot(r, r));
    }
    nearest > wall.radius * wall.radius
}

fn rerole_cutter(
    mesh: &mut EditMesh,
    label: i32,
    normal: Vec3,
    face_distance: f64,
    step_depth: Option<f64>,
    eps: f64,
    wall: Option<&ThreadWall<'_>>,
) -> BTreeMap<&'static str, u32> {
    let mut counts: BTreeMap<&'static str, u32> = BTreeMap::new();
    let cut_b = mesh.name_index_role("cutB");
    for f in mesh.faces() {
        if mesh.f_label[f as usize] != label || mesh.f_role[f as usize] != cut_b {
            continue;
        }
        let depth = face_distance - dot(face_centroid(mesh, f), normal);
        let along = dot(face_normal(mesh, f), normal).abs();
        let is_thread = wall.is_some_and(|w| {
            outside_bore(mesh, f, normal, w) || (along > SIDE && along < FLAT)
        });
        let on_step = step_depth.is_some_and(|sd| (depth - sd).abs() <= eps);
        let role: &'static str = if is_thread {
            "hole-thread"
        } else if along >= FLAT {
            if on_step {
                "counterbore"
            } else {
                "hole-floor"
            }
        } else if along <= SIDE {
            if step_depth.is_some_and(|sd| depth < sd) {
                "counterbore"
            } else {
                "hole-wall"
            }
        } else {
            "countersink"
        };
        mesh.f_role[f as usize] = mesh.name_index_role(role);
        *counts.entry(role).or_insert(0) += 1;
    }
    counts
}

fn place_new_vertices(
    target: &mut EditMesh,
    before: &BTreeSet<i32>,
    frame: &Frame,
    at: Vec3,
    turn: [f64; 2],
) {
    for v in target.vertices() {
        if before.contains(&v) {
            continue;
        }
        let p = target.position(v);
        let q = add(
            add(at, scale(frame.v, p[0] * turn[0] - p[2] * turn[1])),
            add(
                scale(frame.normal, p[1]),
                scale(frame.u, p[0] * turn[1] + p[2] * turn[0]),
            ),
        );
        target.set_position(v, q[0], q[1], q[2]);
    }
}

/// Core hole-cutting operator matching `packages/modeling/src/hole.ts`.
#[allow(clippy::too_many_arguments)]
pub fn hole_op(
    mesh: &mut EditMesh,
    faces: &[i32],
    shape: HoleShape,
    through: bool,
    depth_value: f64,
    centers: &[[f64; 2]],
    segments_opt: Option<f64>,
    chord_tolerance_opt: Option<f64>,
    label: Option<&str>,
    tag: Option<&str>,
    material: Option<&str>,
    context_tolerance: f64,
    work_budget: f64,
) -> OpPacketResult {
    if !through && !finite_positive(depth_value) {
        return Err(invalid_opt(
            "depth",
            &json_f64(depth_value),
            "a finite number greater than 0 or 'through'",
        ));
    }
    if centers.is_empty()
        || centers
            .iter()
            .any(|c| !c[0].is_finite() || !c[1].is_finite())
    {
        return Err(invalid_opt(
            "centers",
            "[]",
            "a non-empty list of finite [u, v] pairs",
        ));
    }

    let (bore, thread_spec, modeled) = match &shape {
        HoleShape::Tapped { thread, modeled } => {
            let spec = lookup_thread(thread)?;
            let tap = spec.tap_drill;
            (tap, Some(spec), *modeled)
        }
        HoleShape::Simple { diameter }
        | HoleShape::Counterbore { diameter, .. }
        | HoleShape::Countersink { diameter, .. } => {
            if !finite_positive(*diameter) {
                return Err(invalid_opt(
                    "diameter",
                    &json_f64(*diameter),
                    "a finite number greater than 0",
                ));
            }
            (*diameter, None, false)
        }
    };

    let (normal_v, plane_pt) = plane_of_faces(mesh, faces, context_tolerance)?;
    let frame = frame_of(normal_v, plane_pt);
    let normal = frame.normal;
    let face_distance = dot(plane_pt, normal);
    let mut reach = 0.0f64;
    for v in mesh.vertices() {
        reach = reach.max(face_distance - dot(mesh.position(v), normal));
    }
    let margin = (0.1 * reach).max(
        if modeled {
            thread_spec.as_ref().map_or(0.0, |t| 2.0 * t.pitch)
        } else {
            0.0
        },
    );
    let depth = if through { reach + margin } else { depth_value };

    let cutter = cutter_of(&shape, through, depth_value, bore, depth, margin)?;
    if !distinct_centers(centers, 2.0 * cutter.rim) {
        let c_json: Vec<String> = centers
            .iter()
            .map(|c| format!("[{},{}]", json_f64(c[0]), json_f64(c[1])))
            .collect();
        return Err(invalid_opt(
            "centers",
            &format!("[{}]", c_json.join(",")),
            "at least one rim diameter apart",
        ));
    }

    let explicit_segs = match (segments_opt, chord_tolerance_opt) {
        (None, None) => Some(DEFAULT_SEGMENTS as f64),
        (s, _) => s,
    };
    let segments = resolve_segments(explicit_segs, chord_tolerance_opt, cutter.rim, 3)?;

    let places: Vec<Vec3> = centers
        .iter()
        .map(|c| add(add(frame.origin, scale(frame.u, c[0])), scale(frame.v, c[1])))
        .collect();
    let eps = (10.0 * context_tolerance).max(1e-3 * depth);
    let solid = mesh.faces();
    let inside = |p: Vec3| -> bool { winding_number(mesh, &solid, p) >= 0.5 };

    for &place in &places {
        if !through && !inside(sub(place, scale(normal, depth + eps))) {
            return Err(
                OpError::precondition("the solid is deeper than the hole")
                    .with_detail(format!(
                        "{{\"reason\":\"hole-through\",\"depth\":{},\"center\":{}}}",
                        json_f64(depth),
                        json_vec3(place)
                    ))
                    .with_hint("pass a smaller depth, or 'through'"),
            );
        }
        if let Some(ref t) = thread_spec {
            let radius = t.major * 0.5;
            let down = sub(place, scale(normal, eps));
            for k in 0..segments {
                let a = (2.0 * std::f64::consts::PI * ((k as f64) + 0.5)) / (segments as f64);
                let p = add(
                    down,
                    add(scale(frame.u, radius * cos(a)), scale(frame.v, radius * sin(a))),
                );
                if !inside(p) {
                    return Err(OpError::precondition(
                        "the face leaves material around the thread major diameter",
                    )
                    .with_detail(format!(
                        "{{\"reason\":\"tap-wall\",\"designation\":{},\"major\":{}}}",
                        json_escape(&t.designation),
                        json_f64(t.major)
                    ))
                    .with_hint("move the center inward or pick a smaller thread"));
                }
            }
        }
    }

    if let Some(ref t) = thread_spec {
        if modeled && depth < t.pitch {
            return Err(
                OpError::precondition("the hole is at least one thread pitch long")
                    .with_detail(format!(
                        "{{\"reason\":\"thread-length\",\"designation\":{},\"depth\":{},\"pitch\":{}}}",
                        json_escape(&t.designation),
                        json_f64(depth),
                        json_f64(t.pitch)
                    ))
                    .with_hint("pass a larger depth, or threadGeometry cosmetic"),
            );
        }
    }

    let none_attr = Attribution::default();
    let half = std::f64::consts::PI / (segments as f64);
    let mut tool = EditMesh::new();
    for &at in &places {
        let before: BTreeSet<i32> = tool.vertices().into_iter().collect();
        append_revolve(&mut tool, &cutter.profile, segments, 360.0, none_attr)
            .map_err(map_kernel_err)?;
        place_new_vertices(&mut tool, &before, &frame, at, [cos(half), sin(half)]);
    }

    let mut diagnostics: Vec<OpDiagnosticMsg> = Vec::new();
    let fine_tol = match (&thread_spec, modeled) {
        (Some(t), true) => context_tolerance.min(t.pitch * 1e-6),
        _ => context_tolerance,
    };

    let wall: Option<ThreadWall<'_>> = if let (Some(t), true) = (&thread_spec, modeled) {
        let mut grooves = EditMesh::new();
        let lip = thread_groove_reach(t, segments);
        let from = -depth + lip + 0.1 * t.pitch;
        for &at in &places {
            let before: BTreeSet<i32> = grooves.vertices().into_iter().collect();
            emit_thread_groove(
                &mut grooves,
                t,
                from,
                0.5 * margin,
                segments,
                fine_tol,
                &mut diagnostics,
            )?;
            place_new_vertices(&mut grooves, &before, &frame, at, [1.0, 0.0]);
        }
        boolean_op_full(
            &mut tool,
            BooleanJobOp::Union,
            &grooves,
            None,
            none_attr,
            fine_tol,
            work_budget,
            &mut diagnostics,
        )?;
        Some(ThreadWall {
            places: &places,
            radius: t.tap_drill * 0.5,
        })
    } else {
        None
    };

    let label_idx = label
        .filter(|s| !s.is_empty())
        .map_or(0, |s| mesh.name_index_label(s));
    let tag_idx = tag
        .filter(|s| !s.is_empty())
        .map_or(-1, |s| mesh.tag_index(s, true));
    let attribution = Attribution {
        label: label_idx,
        material: 0,
        tag: tag_idx,
    };

    boolean_op_full(
        mesh,
        BooleanJobOp::Difference,
        &tool,
        material.filter(|s| !s.is_empty()),
        attribution,
        fine_tol,
        work_budget,
        &mut diagnostics,
    )?;

    let role_counts = rerole_cutter(
        mesh,
        attribution.label,
        normal,
        face_distance,
        cutter.step_depth,
        eps,
        wall.as_ref(),
    );

    let mut report = OpReportPacket::new();
    for (role, count) in role_counts {
        report.add_role(role, count);
    }
    report.diagnostics = diagnostics;
    let _ = CHANNEL_COUNT;
    Ok(report)
}

/// Packet entrypoint for `Model.hole` / `hole()`.
///
/// Binary schema (`BinReader` order):
/// 1. `faces`: `vec_i32` — resolved planar face IDs.
/// 2. `kind`: `string` — `"simple"`, `"counterbore"`, `"countersink"`, `"tapped"`.
/// 3. `diameter`: `f64` — bore diameter (used by `simple`, `counterbore`, `countersink`).
/// 4. `cb_diameter`: `f64` — `counterbore.diameter` (used by `counterbore`).
/// 5. `cb_depth`: `f64` — `counterbore.depth` (used by `counterbore`).
/// 6. `cs_diameter`: `f64` — `countersink.diameter` (used by `countersink`).
/// 7. `cs_angle`: `opt_f64` — `countersink.angle` in degrees (`None` => `90.0`).
/// 8. `thread`: `string` — `ThreadDesignation` (used by `tapped`, e.g. `"M8"`).
/// 9. `thread_geometry`: `u8` — `0` = `"cosmetic"` (default), `1` = `"modeled"`.
/// 10. `depth_is_through`: `bool` — `true` if `depth === 'through'`.
/// 11. `depth_value`: `f64` — blind depth in meters (ignored when `depth_is_through == true`).
/// 12. `centers_flat`: `vec_f64` — flat `[u0, v0, u1, v1, ...]` pairs.
/// 13. `segments`: `opt_f64` — explicit segment count (`None` if omitted).
/// 14. `chord_tolerance`: `opt_f64` — explicit chord sagitta tolerance (`None` if omitted).
/// 15. `label`: `opt_string` — face label (`Model.hole` defaults to `Some("hole")`).
/// 16. `tag`: `opt_string` — optional face tag.
/// 17. `material`: `opt_string` — optional material slot for hole cutter faces.
/// 18. `context_tolerance`: `f64` — session geometric tolerance.
/// 19. `work_budget`: `opt_f64` — optional work budget (`None` => `200_000_000.0`).
pub fn exec_hole_packet(mesh: &mut EditMesh, reader: &mut BinReader<'_>) -> OpPacketResult {
    let faces = reader.vec_i32()?;
    let kind_str = reader.string()?;
    let diameter = reader.f64()?;
    let cb_diameter = reader.f64()?;
    let cb_depth = reader.f64()?;
    let cs_diameter = reader.f64()?;
    let cs_angle = reader.opt_f64()?;
    let thread = reader.string()?;
    let thread_geometry = reader.u8()?;
    let depth_is_through = reader.bool()?;
    let depth_value = reader.f64()?;
    let centers_flat = reader.vec_f64()?;
    let segments = reader.opt_f64()?;
    let chord_tolerance = reader.opt_f64()?;
    let label = reader.opt_string()?;
    let tag = reader.opt_string()?;
    let material = reader.opt_string()?;
    let context_tolerance = reader.f64()?;
    let work_budget = reader.opt_f64()?.unwrap_or(DEFAULT_WORK_BUDGET);

    let shape = match kind_str.as_str() {
        "simple" => HoleShape::Simple { diameter },
        "counterbore" => HoleShape::Counterbore {
            diameter,
            cb_diameter,
            cb_depth,
        },
        "countersink" => HoleShape::Countersink {
            diameter,
            cs_diameter,
            cs_angle,
        },
        "tapped" => {
            if thread_geometry > 1 {
                return Err(invalid_opt(
                    "threadGeometry",
                    &thread_geometry.to_string(),
                    "'cosmetic' or 'modeled'",
                ));
            }
            HoleShape::Tapped {
                thread,
                modeled: thread_geometry == 1,
            }
        }
        other => {
            return Err(invalid_opt(
                "kind",
                &json_escape(other),
                "simple, counterbore, countersink, tapped",
            ));
        }
    };

    if centers_flat.is_empty() || centers_flat.len() % 2 != 0 {
        return Err(invalid_opt(
            "centers",
            "[]",
            "a non-empty list of finite [u, v] pairs",
        ));
    }
    let centers: Vec<[f64; 2]> = centers_flat
        .chunks_exact(2)
        .map(|c| [c[0], c[1]])
        .collect();

    hole_op(
        mesh,
        &faces,
        shape,
        depth_is_through,
        depth_value,
        &centers,
        segments,
        chord_tolerance,
        label.as_deref(),
        tag.as_deref(),
        material.as_deref(),
        context_tolerance,
        work_budget,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::geom::is_closed;
    use crate::ops::primitives::append_box;

    fn make_plate(size: Vec3) -> (EditMesh, i32) {
        let mut mesh = EditMesh::new();
        let attr = Attribution {
            label: mesh.name_index_label("plate"),
            material: 0,
            tag: -1,
        };
        append_box(&mut mesh, size, [1, 1, 1], [0.0; 3], attr).unwrap();
        let top = mesh
            .faces()
            .into_iter()
            .find(|&f| face_normal(&mesh, f)[1] > 0.99)
            .unwrap();
        (mesh, top)
    }

    fn prism_vol(r: f64, n: u32, h: f64) -> f64 {
        0.5 * (n as f64) * r * r * sin((2.0 * std::f64::consts::PI) / (n as f64)) * h
    }

    fn frustum_vol(r0: f64, r1: f64, n: u32, h: f64) -> f64 {
        let a0 = prism_vol(r0, n, 1.0);
        let a1 = prism_vol(r1, n, 1.0);
        (h / 3.0) * (a0 + a1 + (a0 * a1).sqrt())
    }

    fn roles_map(report: &OpReportPacket) -> BTreeMap<String, u32> {
        report.roles.iter().cloned().collect()
    }

    #[test]
    fn simple_blind_and_through_holes_match_analytic_volumes_and_roles() {
        let size = [0.1, 0.02, 0.1];
        let v0 = size[0] * size[1] * size[2];

        let (mut m, top) = make_plate(size);
        let r = hole_op(
            &mut m,
            &[top],
            HoleShape::Simple { diameter: 0.01 },
            false,
            0.008,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        assert!(is_closed(&m));
        let vol = faces_volume(&m, &m.faces());
        assert!((vol - (v0 - prism_vol(0.005, 24, 0.008))).abs() < 1e-11);
        let roles = roles_map(&r);
        assert_eq!(roles.get("hole-wall"), Some(&24));
        assert_eq!(roles.get("hole-floor"), Some(&1));

        let (mut m2, top2) = make_plate(size);
        let r2 = hole_op(
            &mut m2,
            &[top2],
            HoleShape::Simple { diameter: 0.01 },
            true,
            0.0,
            &[[0.02, -0.01]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        assert!(is_closed(&m2));
        let vol2 = faces_volume(&m2, &m2.faces());
        assert!((vol2 - (v0 - prism_vol(0.005, 24, size[1]))).abs() < 1e-11);
        assert!(!roles_map(&r2).contains_key("hole-floor"));
    }

    #[test]
    fn counterbore_countersink_and_tapped_holes() {
        let size = [0.1, 0.02, 0.1];
        let v0 = size[0] * size[1] * size[2];

        // Counterbore through
        let (mut m, top) = make_plate(size);
        let r = hole_op(
            &mut m,
            &[top],
            HoleShape::Counterbore {
                diameter: 0.006,
                cb_diameter: 0.012,
                cb_depth: 0.005,
            },
            true,
            0.0,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        let expected_cb = v0 - prism_vol(0.006, 24, 0.005) - prism_vol(0.003, 24, size[1] - 0.005);
        assert!((faces_volume(&m, &m.faces()) - expected_cb).abs() < 1e-11);
        let roles = roles_map(&r);
        assert_eq!(roles.get("counterbore"), Some(&48));
        assert_eq!(roles.get("hole-wall"), Some(&24));

        // Countersink blind
        let (mut m2, top2) = make_plate(size);
        let r2 = hole_op(
            &mut m2,
            &[top2],
            HoleShape::Countersink {
                diameter: 0.006,
                cs_diameter: 0.012,
                cs_angle: None,
            },
            false,
            0.01,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        let cone = 0.003;
        let expected_cs = v0 - frustum_vol(0.003, 0.006, 24, cone) - prism_vol(0.003, 24, 0.01 - cone);
        assert!((faces_volume(&m2, &m2.faces()) - expected_cs).abs() < 1e-11);
        let roles2 = roles_map(&r2);
        assert_eq!(roles2.get("countersink"), Some(&24));
        assert_eq!(roles2.get("hole-wall"), Some(&24));
        assert_eq!(roles2.get("hole-floor"), Some(&1));

        // Tapped cosmetic M8
        let (mut m3, top3) = make_plate(size);
        let m8 = lookup_thread("M8").unwrap();
        let r3 = hole_op(
            &mut m3,
            &[top3],
            HoleShape::Tapped {
                thread: "M8".into(),
                modeled: false,
            },
            false,
            0.012,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        assert!((faces_volume(&m3, &m3.faces()) - (v0 - prism_vol(m8.tap_drill * 0.5, 24, 0.012))).abs() < 1e-11);
        assert!(!roles_map(&r3).contains_key("hole-thread"));
    }

    #[test]
    fn error_codes_and_uv_preservation() {
        let size = [0.1, 0.02, 0.1];
        let (mut m, top) = make_plate(size);
        // Unknown thread
        let e1 = hole_op(
            &mut m,
            &[top],
            HoleShape::Tapped {
                thread: "M7".into(),
                modeled: false,
            },
            false,
            0.01,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap_err();
        assert_eq!(e1.code, "model-invalid-argument");

        // Blind deeper than solid
        let e2 = hole_op(
            &mut m,
            &[top],
            HoleShape::Simple { diameter: 0.01 },
            false,
            0.05,
            &[[0.0, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap_err();
        assert_eq!(e2.code, "model-precondition");

        // Tap wall too close to edge
        let e3 = hole_op(
            &mut m,
            &[top],
            HoleShape::Tapped {
                thread: "M8".into(),
                modeled: false,
            },
            false,
            0.01,
            &[[0.048, 0.0]],
            None,
            None,
            Some("hole"),
            None,
            None,
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap_err();
        assert_eq!(e3.code, "model-precondition");

        // UV0 preservation on untouched faces
        for f in m.faces() {
            for h in m.face_halves(f) {
                m.set_corner(CornerChannelKind::Uv0, h, &[0.5, 0.5]);
            }
        }
        let r = hole_op(
            &mut m,
            &[top],
            HoleShape::Simple { diameter: 0.01 },
            false,
            0.008,
            &[[0.0, 0.0]],
            Some(12.0),
            None,
            Some("bolt-seat"),
            Some("fastener"),
            Some("bare-metal"),
            1e-7,
            DEFAULT_WORK_BUDGET,
        )
        .unwrap();
        assert_eq!(roles_map(&r).get("hole-wall"), Some(&12));
        let bottom = m
            .faces()
            .into_iter()
            .find(|&f| face_normal(&m, f)[1] < -0.99)
            .unwrap();
        for h in m.face_halves(bottom) {
            assert!(m.corner(CornerChannelKind::Uv0, h).is_some());
        }
    }
}
