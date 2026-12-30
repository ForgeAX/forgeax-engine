//! Polyline sweep (`sweep_polyline`) and planar panel-line groove (`panel_line_plane`).

use std::collections::{HashMap, HashSet};

use crate::error::KernelError;
use crate::mesh::geom::{add, cross, dot, face_normal, length, newell, normalize, scale, sub, Vec3};
use crate::mesh::{dmath, CornerChannelKind, EditMesh, EDGE_SEAM, EDGE_SHARP, NONE};

use super::primitives::{mark_edge_flags, Attribution};
use super::region::{extrude, RegionMode};
use super::shapes::{append_tube, TubePlan};
use super::sweep_prep::{check_tube_overlap, match_profiles_2d, turn_angles_3d};

fn shoelace_2d(pts: &[[f64; 2]]) -> f64 {
    let mut a = 0.0;
    for i in 0..pts.len() {
        let p = pts[i];
        let q = pts[(i + 1) % pts.len()];
        a += p[0] * q[1] - q[0] * p[1];
    }
    0.5 * a
}

fn ensure_ccw_2d(pts: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut clean: Vec<[f64; 2]> = pts.to_vec();
    if clean.len() > 2 {
        let first = clean[0];
        let last = *clean.last().unwrap();
        if dmath::hypot2(first[0] - last[0], first[1] - last[1]) < 1e-12 {
            clean.pop();
        }
    }
    if shoelace_2d(&clean) < 0.0 {
        let first = clean[0];
        let mut out = Vec::with_capacity(clean.len());
        out.push(first);
        for &p in clean[1..].iter().rev() {
            out.push(p);
        }
        out
    } else {
        clean
    }
}

struct PathFrame {
    point: Vec3,
    x: Vec3,
    y: Vec3,
    s: f64,
    miter: f64,
    miter_axis: Vec3,
    sharp: bool,
}

fn rotate_around(v: Vec3, axis: Vec3, cos_a: f64, sin_a: f64) -> Vec3 {
    add(
        add(scale(v, cos_a), scale(cross(axis, v), sin_a)),
        scale(axis, dot(axis, v) * (1.0 - cos_a)),
    )
}

fn transport_frame(cur_x: Vec3, from_t: Vec3, to_t: Vec3) -> (Vec3, Vec3) {
    let axis = cross(from_t, to_t);
    let sin_a = length(axis);
    let cos_a = dot(from_t, to_t).clamp(-1.0, 1.0);
    let next_x = if sin_a > 1e-12 {
        normalize(rotate_around(cur_x, scale(axis, 1.0 / sin_a), cos_a, sin_a))
    } else if cos_a < 0.0 {
        scale(cur_x, -1.0)
    } else {
        cur_x
    };
    let next_y = normalize(cross(to_t, next_x));
    (next_x, next_y)
}

fn compute_polyline_frames(
    path: &[Vec3],
    closed: bool,
    up: Vec3,
    sharp_angle_rad: f64,
) -> Result<(Vec<PathFrame>, f64), KernelError> {
    let n = path.len();
    let min_pts = if closed { 3 } else { 2 };
    if n < min_pts {
        return Err(KernelError::invalid_value(
            "path",
            if closed {
                "closed sweep path needs at least 3 points"
            } else {
                "sweep path needs at least 2 points"
            },
        ));
    }
    let seg_count = if closed { n } else { n - 1 };
    let mut tangents: Vec<Vec3> = Vec::with_capacity(seg_count);
    let mut arc_s: Vec<f64> = Vec::with_capacity(n);
    arc_s.push(0.0);
    let mut total = 0.0;
    for i in 0..seg_count {
        let next = (i + 1) % n;
        let d = sub(path[next], path[i]);
        let l = length(d);
        if l <= 1e-12 {
            return Err(KernelError::degenerate(
                "path",
                "consecutive sweep path points coincide",
            ));
        }
        tangents.push(scale(d, 1.0 / l));
        total += l;
        if i + 1 < n {
            arc_s.push(total);
        }
    }

    let station_tangent = |i: usize| -> Vec3 {
        if !closed && i == 0 {
            tangents[0]
        } else if !closed && i == n - 1 {
            tangents[n - 2]
        } else {
            let ta = tangents[(i + seg_count - 1) % seg_count];
            let tb = tangents[i % seg_count];
            let bis = add(ta, tb);
            let bl = length(bis);
            if bl > 1e-12 {
                scale(bis, 1.0 / bl)
            } else {
                ta
            }
        }
    };

    let t0 = station_tangent(0);
    let mut up_ref = normalize(up);
    if dot(t0, up_ref).abs() > 0.999 {
        up_ref = if t0[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 0.0, 1.0]
        };
    }
    let x0 = normalize(cross(up_ref, t0));
    let y0 = cross(t0, x0);

    let mut frames = Vec::with_capacity(n);
    let mut seg_ts = Vec::with_capacity(n);
    let mut cur_x = x0;
    let mut cur_y = y0;
    let mut prev_t = t0;

    for i in 0..n {
        let seg_t = station_tangent(i);
        if i > 0 {
            let (nx, ny) = transport_frame(cur_x, prev_t, seg_t);
            cur_x = nx;
            cur_y = ny;
        }
        let (miter, miter_axis, sharp) = if closed || (i > 0 && i < n - 1) {
            let ta = tangents[(i + seg_count - 1) % seg_count];
            let tb = tangents[i % seg_count];
            let turn = dmath::atan2(length(cross(ta, tb)), dot(ta, tb));
            let c_half = dot(ta, seg_t).max(0.2);
            let m_dir = sub(tb, ta);
            let ml = length(m_dir);
            let ma = if ml > 1e-12 {
                scale(m_dir, 1.0 / ml)
            } else {
                cur_x
            };
            (1.0 / c_half, ma, turn >= sharp_angle_rad)
        } else {
            (1.0, cur_x, false)
        };
        frames.push(PathFrame {
            point: path[i],
            x: cur_x,
            y: cur_y,
            s: arc_s[i],
            miter,
            miter_axis,
            sharp,
        });
        seg_ts.push(seg_t);
        prev_t = seg_t;
    }

    // Cancel RMF holonomy twist around closed 3D loops so the welded seam stays twist-free.
    if closed && total > 0.0 {
        let (x_end, _) = transport_frame(cur_x, prev_t, t0);
        let holonomy = dmath::atan2(dot(cross(x_end, x0), t0), dot(x_end, x0));
        if holonomy.abs() > 1e-12 {
            for (i, frame) in frames.iter_mut().enumerate() {
                let ang = holonomy * (frame.s / total);
                let (sa, ca) = ang.sin_cos();
                frame.x = normalize(rotate_around(frame.x, seg_ts[i], ca, sa));
                frame.y = normalize(cross(seg_ts[i], frame.x));
            }
        }
    }

    Ok((frames, total))
}

/// Frame transport mode for [`sweep_with_spec`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SweepFrameMode {
    /// Rotation-minimizing frames with closed-loop holonomy twist compensation.
    Rmf,
    /// Fixed `up` reference vector steering section Y at every station.
    Up,
}

/// Composable sweep specification supporting multi-profile morphing, guide rails,
/// independent start/end twist and scale, pre-sampled modulation tables, metric/normalized UV,
/// and optional self-overlap rejection.
#[derive(Debug, Clone, Copy)]
pub struct SweepSpec<'a> {
    /// One or more closed 2D cross-sections (morphed linearly along arc length).
    pub profiles: &'a [Vec<[f64; 2]>],
    pub path: &'a [Vec3],
    /// Optional guide rail steering each station's local +X toward the matching arc-length point.
    pub rail: Option<&'a [Vec3]>,
    pub frame_mode: SweepFrameMode,
    pub up: Vec3,
    pub closed: bool,
    pub caps: bool,
    pub sharp_angle_deg: f64,
    pub scale_start: f64,
    pub scale_end: f64,
    pub twist_start_deg: f64,
    pub twist_end_deg: f64,
    pub uv_scale: [f64; 2],
    /// When `true`, normalize `u` and `v` to `[0, 1]` before applying `uv_scale`.
    pub normalized_uv: bool,
    /// Optional per-station uniform scale table (length == cleaned `path.len()`).
    pub station_scale: Option<&'a [f64]>,
    /// Optional per-station `[sx, sy]` cross-section scale table (length == cleaned `path.len()`).
    pub station_cross_scale: Option<&'a [[f64; 2]]>,
    /// Optional row-major per-vertex radial multiplier (`rows * matched_cols`).
    pub radial_modulation: Option<&'a [f64]>,
    /// When `true`, run broadphase + exact triangle crossing check via `sweep_prep::check_tube_overlap`.
    pub check_overlap: bool,
}

/// Summary returned by [`sweep_with_spec`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SweepReport {
    pub split_quads: usize,
    pub rows: usize,
    pub columns: usize,
    pub start_x: Vec3,
    pub end_x: Vec3,
    /// Raw RMF holonomy twist (radians) compensated around a closed loop (`0.0` when open or railed).
    pub holonomy_rad: f64,
    pub total_length: f64,
}

fn clean_sweep_path(raw: &[Vec3], closed: bool, name: &str) -> Result<Vec<Vec3>, KernelError> {
    if raw.iter().flatten().any(|c| !c.is_finite()) {
        return Err(KernelError::invalid_value(name, "path points must be finite"));
    }
    let mut path = raw.to_vec();
    if closed && path.len() >= 3 && length(sub(path[0], *path.last().unwrap())) <= 1e-9 {
        path.pop();
    }
    let min_pts = if closed { 3 } else { 2 };
    if path.len() < min_pts {
        return Err(KernelError::invalid_value(
            name,
            if closed {
                "closed path needs at least 3 distinct points"
            } else {
                "path needs at least 2 points"
            },
        ));
    }
    Ok(path)
}

fn sample_arc_table(path: &[Vec3], closed: bool) -> Result<(Vec<f64>, f64), KernelError> {
    let n = path.len();
    let seg_count = if closed { n } else { n - 1 };
    let mut arc_s = Vec::with_capacity(n);
    arc_s.push(0.0);
    let mut total = 0.0;
    for i in 0..seg_count {
        let len = length(sub(path[(i + 1) % n], path[i]));
        if len <= 1e-12 {
            return Err(KernelError::degenerate(
                "path",
                "consecutive path points coincide",
            ));
        }
        total += len;
        if i + 1 < n {
            arc_s.push(total);
        }
    }
    Ok((arc_s, total))
}

fn point_on_polyline(path: &[Vec3], arc_s: &[f64], total: f64, closed: bool, dist: f64) -> Vec3 {
    let n = path.len();
    let seg_count = if closed { n } else { n - 1 };
    let d = dist.clamp(0.0, total);
    let mut k = arc_s.partition_point(|&s| s <= d).saturating_sub(1);
    if k >= seg_count {
        k = seg_count - 1;
    }
    let s0 = arc_s[k];
    let s1 = if k + 1 < n { arc_s[k + 1] } else { total };
    let span = (s1 - s0).max(1e-12);
    let t = ((d - s0) / span).clamp(0.0, 1.0);
    let a = path[k];
    let b = path[(k + 1) % n];
    add(a, scale(sub(b, a), t))
}

fn compute_spec_frames(
    path: &[Vec3],
    rail: Option<&[Vec3]>,
    closed: bool,
    mode: SweepFrameMode,
    up: Vec3,
    sharp_angle_rad: f64,
) -> Result<(Vec<PathFrame>, f64, f64), KernelError> {
    let n = path.len();
    let seg_count = if closed { n } else { n - 1 };
    let (arc_s, total) = sample_arc_table(path, closed)?;
    let mut tangents = Vec::with_capacity(seg_count);
    for i in 0..seg_count {
        let d = sub(path[(i + 1) % n], path[i]);
        let l = length(d);
        tangents.push(scale(d, 1.0 / l));
    }
    let station_tangent = |i: usize| -> Vec3 {
        if !closed && i == 0 {
            tangents[0]
        } else if !closed && i == n - 1 {
            tangents[n - 2]
        } else {
            let ta = tangents[(i + seg_count - 1) % seg_count];
            let tb = tangents[i % seg_count];
            let bis = add(ta, tb);
            let bl = length(bis);
            if bl > 1e-12 {
                scale(bis, 1.0 / bl)
            } else {
                ta
            }
        }
    };
    let rail_data = if let Some(raw_rail) = rail {
        let clean_rail = clean_sweep_path(raw_rail, closed, "rail")?;
        let (rs, rt) = sample_arc_table(&clean_rail, closed)?;
        Some((clean_rail, rs, rt))
    } else {
        None
    };

    let up_len = length(up);
    if !up_len.is_finite() || up_len <= 1e-12 {
        return Err(KernelError::invalid_value("up", "up must be non-zero and finite"));
    }
    let mut up_ref = scale(up, 1.0 / up_len);
    let t0 = station_tangent(0);
    if dot(t0, up_ref).abs() > 0.999 && rail_data.is_none() {
        up_ref = if t0[0].abs() < 0.9 {
            [1.0, 0.0, 0.0]
        } else {
            [0.0, 0.0, 1.0]
        };
    }

    let mut frames = Vec::with_capacity(n);
    let mut seg_ts = Vec::with_capacity(n);
    let mut cur_x = [1.0, 0.0, 0.0];
    let mut prev_t = t0;
    for i in 0..n {
        let seg_t = station_tangent(i);
        let (nx, ny) = if let Some((ref r_pts, ref r_s, r_total)) = rail_data {
            let frac = if total > 0.0 { arc_s[i] / total } else { 0.0 };
            let r_pt = point_on_polyline(r_pts, r_s, r_total, closed, frac * r_total);
            let dir = sub(r_pt, path[i]);
            let perp = sub(dir, scale(seg_t, dot(dir, seg_t)));
            let plen = length(perp);
            if plen <= 1e-9 {
                return Err(KernelError::invalid_value(
                    "rail",
                    "rail lies on or collinear with the sweep path",
                ));
            }
            let x = scale(perp, 1.0 / plen);
            let y = normalize(cross(seg_t, x));
            (x, y)
        } else if matches!(mode, SweepFrameMode::Up) {
            let perp_up = sub(up_ref, scale(seg_t, dot(up_ref, seg_t)));
            let ulen = length(perp_up);
            if ulen <= 1e-6 {
                return Err(KernelError::invalid_value(
                    "up",
                    "path tangent aligns with fixed up vector",
                ));
            }
            let y = scale(perp_up, 1.0 / ulen);
            let x = normalize(cross(y, seg_t));
            (x, y)
        } else if i == 0 {
            let x0 = normalize(cross(up_ref, seg_t));
            let y0 = cross(seg_t, x0);
            (x0, y0)
        } else {
            transport_frame(cur_x, prev_t, seg_t)
        };
        cur_x = nx;
        let (miter, miter_axis, sharp) = if closed || (i > 0 && i < n - 1) {
            let ta = tangents[(i + seg_count - 1) % seg_count];
            let tb = tangents[i % seg_count];
            let turn = dmath::atan2(length(cross(ta, tb)), dot(ta, tb));
            let c_half = dot(ta, seg_t).max(0.2);
            let m_dir = sub(tb, ta);
            let ml = length(m_dir);
            let ma = if ml > 1e-12 {
                scale(m_dir, 1.0 / ml)
            } else {
                nx
            };
            (1.0 / c_half, ma, turn >= sharp_angle_rad)
        } else {
            (1.0, nx, false)
        };
        frames.push(PathFrame {
            point: path[i],
            x: nx,
            y: ny,
            s: arc_s[i],
            miter,
            miter_axis,
            sharp,
        });
        seg_ts.push(seg_t);
        prev_t = seg_t;
    }

    let mut holonomy = 0.0;
    if closed && total > 0.0 && rail_data.is_none() && matches!(mode, SweepFrameMode::Rmf) {
        let x0 = frames[0].x;
        let (x_end, _) = transport_frame(cur_x, prev_t, t0);
        holonomy = dmath::atan2(dot(cross(x_end, x0), t0), dot(x_end, x0));
        if holonomy.abs() > 1e-12 {
            for (i, frame) in frames.iter_mut().enumerate() {
                let ang = holonomy * (frame.s / total);
                let (sa, ca) = ang.sin_cos();
                frame.x = normalize(rotate_around(frame.x, seg_ts[i], ca, sa));
                frame.y = normalize(cross(seg_ts[i], frame.x));
            }
        }
    }
    Ok((frames, total, holonomy))
}

/// Unified composable sweep reusing `sweep_prep::match_profiles_2d`, `check_tube_overlap`,
/// and `shapes::append_tube` (one shared tube face emitter, zero per-vertex ABI chatter).
pub fn sweep_with_spec(
    mesh: &mut EditMesh,
    spec: &SweepSpec<'_>,
    tolerance: f64,
    attr: Attribution,
) -> Result<SweepReport, KernelError> {
    if spec.profiles.is_empty() {
        return Err(KernelError::invalid_value(
            "profiles",
            "at least one 2D profile is required",
        ));
    }
    if spec.closed && spec.caps {
        return Err(KernelError::invalid_value(
            "caps",
            "a closed sweep has no caps",
        ));
    }
    if !spec.scale_start.is_finite()
        || spec.scale_start <= 0.0
        || !spec.scale_end.is_finite()
        || spec.scale_end <= 0.0
        || !spec.twist_start_deg.is_finite()
        || !spec.twist_end_deg.is_finite()
        || !spec.sharp_angle_deg.is_finite()
        || !(0.0..=180.0).contains(&spec.sharp_angle_deg)
        || spec.uv_scale.iter().any(|s| !s.is_finite() || *s <= 0.0)
    {
        return Err(KernelError::invalid_value(
            "sweep",
            "sweep scales, twist angles, sharpAngleDeg, and uvScale must be finite and in range",
        ));
    }

    let path = clean_sweep_path(spec.path, spec.closed, "path")?;
    let mut cleaned_profiles = Vec::with_capacity(spec.profiles.len());
    for raw in spec.profiles {
        if raw.len() < 3 || raw.iter().flatten().any(|c| !c.is_finite()) {
            return Err(KernelError::invalid_value(
                "profiles",
                "every profile requires >= 3 finite 2D points",
            ));
        }
        cleaned_profiles.push(ensure_ccw_2d(raw));
    }
    let matched = if cleaned_profiles.len() == 1 {
        cleaned_profiles
    } else {
        match_profiles_2d(&cleaned_profiles)
    };
    let cols = matched[0].len();
    let rows = path.len();

    if spec.closed {
        if matched.len() > 1 {
            return Err(KernelError::invalid_value(
                "profiles",
                "closed sweep requires a single profile",
            ));
        }
        if (spec.scale_end - spec.scale_start).abs() > 1e-9 {
            return Err(KernelError::invalid_value(
                "scale",
                "closed sweep requires scale_start == scale_end",
            ));
        }
        let turns = ((spec.twist_end_deg - spec.twist_start_deg) / 360.0)
            .fract()
            .abs();
        if turns > 1e-6 && (1.0 - turns) > 1e-6 {
            return Err(KernelError::invalid_value(
                "twistDeg",
                "closed sweep twist delta must be a multiple of 360 degrees",
            ));
        }
    }
    if let Some(table) = spec.station_scale {
        if table.len() != rows || table.iter().any(|v| !v.is_finite() || *v <= 0.0) {
            return Err(KernelError::invalid_value(
                "stationScale",
                format!("expected {rows} finite positive stationScale entries"),
            ));
        }
    }
    if let Some(table) = spec.station_cross_scale {
        if table.len() != rows
            || table
                .iter()
                .flatten()
                .any(|v| !v.is_finite() || *v <= 0.0)
        {
            return Err(KernelError::invalid_value(
                "stationCrossScale",
                format!("expected {rows} finite positive [sx, sy] entries"),
            ));
        }
    }
    if let Some(table) = spec.radial_modulation {
        let expected = rows.checked_mul(cols).ok_or_else(|| {
            KernelError::work_budget("radialModulation", "modulation table dimensions overflow")
        })?;
        if table.len() != expected || table.iter().any(|v| !v.is_finite() || *v <= 0.0) {
            return Err(KernelError::invalid_value(
                "radialModulation",
                format!("expected {expected} finite positive radialModulation entries"),
            ));
        }
    }

    let sharp_rad = dmath::radians(spec.sharp_angle_deg);
    let (frames, total_len, holonomy) = compute_spec_frames(
        &path,
        spec.rail,
        spec.closed,
        spec.frame_mode,
        spec.up,
        sharp_rad,
    )?;

    let section_at = |frac: f64| -> Vec<[f64; 2]> {
        if matched.len() == 1 {
            return matched[0].clone();
        }
        let x = frac * ((matched.len() - 1) as f64);
        let k = (x.floor() as usize).min(matched.len() - 2);
        let w = x - (k as f64);
        matched[k]
            .iter()
            .zip(matched[k + 1].iter())
            .map(|(a, b)| [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w])
            .collect()
    };

    let mut tube_rows = Vec::with_capacity(rows * cols);
    let mut nested_rows = if spec.check_overlap {
        Vec::with_capacity(rows)
    } else {
        Vec::new()
    };
    let mut cap_uvs: Vec<[f64; 2]> = if spec.caps && !spec.closed {
        Vec::with_capacity(cols * 2)
    } else {
        Vec::new()
    };
    let [su, sv] = spec.uv_scale;
    for (i, frame) in frames.iter().enumerate() {
        let f = if total_len > 0.0 {
            (frame.s / total_len).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let sc = spec
            .station_scale
            .map_or(spec.scale_start + (spec.scale_end - spec.scale_start) * f, |t| t[i]);
        let [csx, csy] = spec.station_cross_scale.map_or([1.0, 1.0], |t| t[i]);
        let twist_deg = spec.twist_start_deg + (spec.twist_end_deg - spec.twist_start_deg) * f;
        let (st, ct) = dmath::radians(twist_deg).sin_cos();
        let x_ax = add(scale(frame.x, ct), scale(frame.y, st));
        let y_ax = sub(scale(frame.y, ct), scale(frame.x, st));
        let sec = section_at(f);
        let mut row_pts = if spec.check_overlap {
            Vec::with_capacity(cols)
        } else {
            Vec::new()
        };
        for (j, p) in sec.iter().enumerate() {
            let rm = spec.radial_modulation.map_or(1.0, |t| t[i * cols + j]);
            let px = p[0] * sc * csx * rm;
            let py = p[1] * sc * csy * rm;
            let o = add(scale(x_ax, px), scale(y_ax, py));
            let stretched = add(
                o,
                scale(frame.miter_axis, (frame.miter - 1.0) * dot(o, frame.miter_axis)),
            );
            let world = add(frame.point, stretched);
            tube_rows.push(world);
            if spec.check_overlap {
                row_pts.push(world);
            }
            if spec.caps && !spec.closed && (i == 0 || i + 1 == rows) {
                let u_cap = if i == 0 { -px } else { px };
                cap_uvs.push([u_cap * su, py * sv]);
            }
        }
        if spec.check_overlap {
            nested_rows.push(row_pts);
        }
    }

    if spec.check_overlap {
        let station_s: Vec<f64> = frames.iter().map(|fr| fr.s).collect();
        if let Some(hit) = check_tube_overlap(
            &nested_rows,
            spec.closed,
            tolerance,
            Some(&station_s),
            Some(total_len),
            None,
        ) {
            return Err(KernelError::precondition(
                "sweep",
                format!(
                    "sweep tube overlaps itself between spans {} and {}",
                    hit.span_a, hit.span_b
                ),
            ));
        }
    }

    let base = &matched[0];
    let mut u = Vec::with_capacity(cols + 1);
    let mut perim = 0.0;
    u.push(0.0);
    for j in 0..cols {
        let a = base[j];
        let b = base[(j + 1) % cols];
        perim += dmath::hypot2(b[0] - a[0], b[1] - a[1]);
        u.push(perim);
    }
    let u_norm = if spec.normalized_uv && perim > 0.0 {
        perim
    } else {
        1.0
    };
    for val in &mut u {
        *val = (*val / u_norm) * su;
    }

    let v_norm = if spec.normalized_uv && total_len > 0.0 {
        total_len
    } else {
        1.0
    };
    let mut v: Vec<f64> = frames.iter().map(|fr| (fr.s / v_norm) * sv).collect();
    if spec.closed {
        v.push((total_len / v_norm) * sv);
    }

    let spans = if spec.closed { rows } else { rows - 1 };
    let sec_turns: Vec<Vec<f64>> = matched
        .iter()
        .map(|s| {
            let lifted: Vec<Vec3> = s.iter().map(|&[x, y]| [x, y, 0.0]).collect();
            turn_angles_3d(&lifted)
        })
        .collect();
    let col_sharp: Vec<u8> = (0..cols)
        .map(|j| u8::from(sec_turns.iter().any(|t| t[j] >= sharp_rad)))
        .collect();
    let mut sharp_columns = Vec::with_capacity(spans * cols);
    for _ in 0..spans {
        sharp_columns.extend_from_slice(&col_sharp);
    }
    let sharp_rows: Vec<u8> = frames.iter().map(|fr| u8::from(fr.sharp)).collect();

    let split_quads = append_tube(
        mesh,
        TubePlan {
            rows: &tube_rows,
            columns: cols,
            u: &u,
            v: &v,
            sharp_columns: &sharp_columns,
            sharp_rows: &sharp_rows,
            caps: if spec.caps && !spec.closed {
                Some(&cap_uvs)
            } else {
                None
            },
            closed: spec.closed,
        },
        tolerance,
        attr,
    )?;

    Ok(SweepReport {
        split_quads,
        rows,
        columns: cols,
        start_x: frames[0].x,
        end_x: frames[rows - 1].x,
        holonomy_rad: holonomy,
        total_length: total_len,
    })
}

/// Sweep a closed 2D `[x, y]` section along an open or closed 3D polyline path with optional
/// end caps (open only), linear profile scaling, axial twist, RMF frames, `uv0`, and sharp/seam flags.
#[allow(clippy::too_many_arguments)]
pub fn sweep_polyline_ext(
    mesh: &mut EditMesh,
    profile_raw: &[[f64; 2]],
    path_raw: &[Vec3],
    closed: bool,
    caps: bool,
    sharp_angle_deg: f64,
    up: Vec3,
    scale_start: f64,
    scale_end: f64,
    twist_deg: f64,
    attribution: Attribution,
) -> Result<usize, KernelError> {
    if profile_raw.len() < 3 {
        return Err(KernelError::invalid_value(
            "profile",
            "profile needs at least 3 points",
        ));
    }
    if !scale_start.is_finite() || scale_start <= 0.0 {
        return Err(KernelError::invalid_value(
            "scaleStart",
            "sweep scaleStart must be finite and > 0",
        ));
    }
    if !scale_end.is_finite() || scale_end <= 0.0 {
        return Err(KernelError::invalid_value(
            "scaleEnd",
            "sweep scaleEnd must be finite and > 0",
        ));
    }
    if !twist_deg.is_finite() {
        return Err(KernelError::invalid_value(
            "twistDeg",
            "sweep twistDeg must be finite",
        ));
    }
    let mut path: Vec<Vec3> = path_raw.to_vec();
    if closed && path.len() >= 3 {
        let a = path[0];
        let b = path[path.len() - 1];
        if length(sub(a, b)) <= 1e-9 {
            path.pop();
        }
    }
    if closed {
        if (scale_end - scale_start).abs() > 1e-9 {
            return Err(KernelError::invalid_value(
                "scale",
                "closed sweep requires scaleStart == scaleEnd",
            ));
        }
        let turns = (twist_deg / 360.0).fract().abs();
        if turns > 1e-6 && (1.0 - turns) > 1e-6 {
            return Err(KernelError::invalid_value(
                "twistDeg",
                "closed sweep twistDeg must be a multiple of 360 degrees",
            ));
        }
    }

    let profile = ensure_ccw_2d(profile_raw);
    let n = profile.len();
    let sharp_rad = dmath::radians(sharp_angle_deg);
    let (frames, total_len) = compute_polyline_frames(&path, closed, up, sharp_rad)?;
    let rows = frames.len();
    let emit_caps = caps && !closed;

    // Compute profile perimeter u-coordinates and sharp corner flags
    let mut u_coords = Vec::with_capacity(n + 1);
    let mut run = 0.0;
    u_coords.push(0.0);
    let mut col_sharp = vec![false; n];
    for j in 0..n {
        let p_prev = profile[(j + n - 1) % n];
        let p = profile[j];
        let p_next = profile[(j + 1) % n];
        let d1 = [p[0] - p_prev[0], p[1] - p_prev[1]];
        let d2 = [p_next[0] - p[0], p_next[1] - p[1]];
        let cross2 = (d1[0] * d2[1] - d1[1] * d2[0]).abs();
        let dot2 = d1[0] * d2[0] + d1[1] * d2[1];
        if dmath::atan2(cross2, dot2) >= sharp_rad {
            col_sharp[j] = true;
        }
        run += dmath::hypot2(d2[0], d2[1]);
        u_coords.push(run);
    }

    // Create grid vertices
    let mut ids: Vec<Vec<i32>> = Vec::with_capacity(rows);
    for frame in &frames {
        let t = if total_len > 0.0 {
            (frame.s / total_len).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let sc = scale_start + (scale_end - scale_start) * t;
        let twist_rad = dmath::radians(twist_deg * t);
        let (st, ct) = twist_rad.sin_cos();
        let mut row = Vec::with_capacity(n);
        for &p in &profile {
            let px = (p[0] * ct - p[1] * st) * sc;
            let py = (p[0] * st + p[1] * ct) * sc;
            let o = add(scale(frame.x, px), scale(frame.y, py));
            let stretched = add(
                o,
                scale(frame.miter_axis, (frame.miter - 1.0) * dot(o, frame.miter_axis)),
            );
            let pos = add(frame.point, stretched);
            row.push(mesh.add_vertex(pos[0], pos[1], pos[2])?);
        }
        ids.push(row);
    }

    let side_role = if attribution.label != 0 {
        mesh.name_index_role("side")
    } else {
        0
    };
    let mut created_faces = Vec::new();
    let mut sharp_edges = Vec::new();
    let mut seam_edges = Vec::new();
    let seg_rows = if closed { rows } else { rows - 1 };

    for i in 0..seg_rows {
        let inx = (i + 1) % rows;
        let v0 = frames[i].s as f32;
        let v1 = (if closed && i + 1 == rows {
            total_len
        } else {
            frames[inx].s
        }) as f32;
        for j in 0..n {
            let jn = (j + 1) % n;
            let quad = [ids[i][j], ids[i][jn], ids[inx][jn], ids[inx][j]];
            let u0 = u_coords[j] as f32;
            let u1 = u_coords[j + 1] as f32;
            let f = mesh.add_face(&quad, attribution.material)?;
            if attribution.label != 0 {
                mesh.f_label[f as usize] = attribution.label;
                mesh.f_role[f as usize] = side_role;
            }
            if attribution.tag >= 0 {
                mesh.add_tag(f, attribution.tag);
            }
            let uvs = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
            for (ci, h) in mesh.face_halves(f).into_iter().enumerate() {
                mesh.set_corner(CornerChannelKind::Uv0, h, &uvs[ci]);
            }
            created_faces.push(f);
        }
    }

    if emit_caps {
        let start_role = if attribution.label != 0 {
            mesh.name_index_role("start")
        } else {
            0
        };
        let end_role = if attribution.label != 0 {
            mesh.name_index_role("end")
        } else {
            0
        };
        let mut start_cols: Vec<usize> = Vec::with_capacity(n);
        start_cols.push(0);
        for j in (1..n).rev() {
            start_cols.push(j);
        }
        let start_loop: Vec<i32> = start_cols.iter().map(|&j| ids[0][j]).collect();
        let sf = mesh.add_face(&start_loop, attribution.material)?;
        if attribution.label != 0 {
            mesh.f_label[sf as usize] = attribution.label;
            mesh.f_role[sf as usize] = start_role;
        }
        if attribution.tag >= 0 {
            mesh.add_tag(sf, attribution.tag);
        }
        for (ci, h) in mesh.face_halves(sf).into_iter().enumerate() {
            // The start cap faces back along the path: mirror u so its texture reads unmirrored.
            let p = profile[start_cols[ci]];
            mesh.set_corner(
                CornerChannelKind::Uv0,
                h,
                &[(-p[0] * scale_start) as f32, (p[1] * scale_start) as f32],
            );
        }
        created_faces.push(sf);

        let end_loop: Vec<i32> = (0..n).map(|j| ids[rows - 1][j]).collect();
        let ef = mesh.add_face(&end_loop, attribution.material)?;
        if attribution.label != 0 {
            mesh.f_label[ef as usize] = attribution.label;
            mesh.f_role[ef as usize] = end_role;
        }
        if attribution.tag >= 0 {
            mesh.add_tag(ef, attribution.tag);
        }
        let (st_e, ct_e) = dmath::radians(twist_deg).sin_cos();
        for (ci, h) in mesh.face_halves(ef).into_iter().enumerate() {
            let p = profile[ci];
            let px = (p[0] * ct_e - p[1] * st_e) * scale_end;
            let py = (p[0] * st_e + p[1] * ct_e) * scale_end;
            mesh.set_corner(CornerChannelKind::Uv0, h, &[px as f32, py as f32]);
        }
        created_faces.push(ef);

        for j in 0..n {
            let jn = (j + 1) % n;
            let h0 = mesh.find_half(ids[0][j], ids[0][jn]);
            if h0 != NONE {
                sharp_edges.push(h0 >> 1);
            }
            let h1 = mesh.find_half(ids[rows - 1][j], ids[rows - 1][jn]);
            if h1 != NONE {
                sharp_edges.push(h1 >> 1);
            }
        }
    }

    for i in 0..rows {
        let inx = (i + 1) % rows;
        for j in 0..n {
            if closed || i + 1 < rows {
                let h = mesh.find_half(ids[i][j], ids[inx][j]);
                if h != NONE {
                    if col_sharp[j] {
                        sharp_edges.push(h >> 1);
                    }
                    if j == 0 {
                        seam_edges.push(h >> 1);
                    }
                }
            }
            if frames[i].sharp {
                let h = mesh.find_half(ids[i][j], ids[i][(j + 1) % n]);
                if h != NONE {
                    sharp_edges.push(h >> 1);
                }
            }
        }
    }
    mark_edge_flags(mesh, &sharp_edges, EDGE_SHARP, true);
    mark_edge_flags(mesh, &seam_edges, EDGE_SEAM, true);

    Ok(created_faces.len())
}

/// Sweep a closed 2D `[x, y]` section along an open 3D polyline path with optional end caps,
/// RMF frames, `uv0`, and sharp/seam edge flags.
pub fn sweep_polyline(
    mesh: &mut EditMesh,
    profile_raw: &[[f64; 2]],
    path: &[Vec3],
    caps: bool,
    sharp_angle_deg: f64,
    up: Vec3,
    attribution: Attribution,
) -> Result<usize, KernelError> {
    sweep_polyline_ext(
        mesh,
        profile_raw,
        path,
        false,
        caps,
        sharp_angle_deg,
        up,
        1.0,
        1.0,
        0.0,
        attribution,
    )
}

/// Split selected faces along a plane `{ point, normal }`, returning newly created face IDs
/// belonging to the split subset (preserving connectivity on adjacent unselected faces if needed).
fn bisect_face_set(
    mesh: &mut EditMesh,
    within: &mut HashSet<i32>,
    point: Vec3,
    normal: Vec3,
    eps: f64,
) -> Result<(), KernelError> {
    // Find every live face in `within` strictly straddling the plane
    let candidates: Vec<i32> = within.iter().copied().filter(|&f| mesh.is_face_alive(f)).collect();
    let mut split_edges: HashMap<(i32, i32), i32> = HashMap::new();
    let mut to_split: Vec<i32> = Vec::new();
    let mut touched_neighbors: HashSet<i32> = HashSet::new();

    for &f in &candidates {
        let lp = mesh.face_vertices(f);
        let mut has_pos = false;
        let mut has_neg = false;
        for &v in &lp {
            let d = dot(sub(mesh.position(v), point), normal);
            if d > eps {
                has_pos = true;
            } else if d < -eps {
                has_neg = true;
            }
        }
        if has_pos && has_neg {
            to_split.push(f);
        }
    }
    if to_split.is_empty() {
        return Ok(());
    }

    // Create intersection vertices on every straddling edge of `to_split`
    for &f in &to_split {
        let lp = mesh.face_vertices(f);
        let halves = mesh.face_halves(f);
        for i in 0..lp.len() {
            let a = lp[i];
            let b = lp[(i + 1) % lp.len()];
            let da = dot(sub(mesh.position(a), point), normal);
            let db = dot(sub(mesh.position(b), point), normal);
            if (da > eps && db < -eps) || (da < -eps && db > eps) {
                let key = if a < b { (a, b) } else { (b, a) };
                if !split_edges.contains_key(&key) {
                    let t = da / (da - db);
                    let pa = mesh.position(a);
                    let pb = mesh.position(b);
                    let p = add(pa, scale(sub(pb, pa), t));
                    let nv = mesh.add_vertex(p[0], p[1], p[2])?;
                    split_edges.insert(key, nv);
                }
                let twin_f = mesh.h_face[(halves[i] ^ 1) as usize];
                if twin_f != NONE && !within.contains(&twin_f) {
                    touched_neighbors.insert(twin_f);
                }
            }
        }
    }

    // Collect metadata for all faces being rewritten (`to_split` + `touched_neighbors`)
    struct FaceMeta {
        f: i32,
        loop_v: Vec<i32>,
        mat: i32,
        label: i32,
        role: i32,
        flags: u8,
        tags: Vec<u32>,
        in_within: bool,
    }
    let mut rewrite_list: Vec<FaceMeta> = Vec::new();
    let tw = mesh.tag_words;
    for &f in to_split.iter().chain(touched_neighbors.iter()) {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let tags = if tw > 0 {
            mesh.f_tags[(f as usize) * tw..(f as usize + 1) * tw].to_vec()
        } else {
            Vec::new()
        };
        rewrite_list.push(FaceMeta {
            f,
            loop_v: mesh.face_vertices(f),
            mat: mesh.f_material[f as usize],
            label: mesh.f_label[f as usize],
            role: mesh.f_role[f as usize],
            flags: mesh.f_flags[f as usize],
            tags,
            in_within: within.contains(&f),
        });
    }

    for meta in &rewrite_list {
        mesh.remove_face(meta.f);
        within.remove(&meta.f);
    }

    for meta in &rewrite_list {
        if !meta.in_within {
            // Unselected neighbor: just insert split vertices along its shared edges (preserve manifoldness!)
            let mut new_lp = Vec::with_capacity(meta.loop_v.len() + 2);
            for i in 0..meta.loop_v.len() {
                let a = meta.loop_v[i];
                let b = meta.loop_v[(i + 1) % meta.loop_v.len()];
                new_lp.push(a);
                let key = if a < b { (a, b) } else { (b, a) };
                if let Some(&mv) = split_edges.get(&key) {
                    new_lp.push(mv);
                }
            }
            let nf = mesh.add_face(&new_lp, meta.mat)?;
            mesh.f_label[nf as usize] = meta.label;
            mesh.f_role[nf as usize] = meta.role;
            mesh.f_flags[nf as usize] = meta.flags;
            for w in 0..meta.tags.len().min(tw) {
                mesh.f_tags[(nf as usize) * tw + w] = meta.tags[w];
            }
            continue;
        }

        // Split face into front (>= 0) and back (<= 0) polygons
        let mut front = Vec::new();
        let mut back = Vec::new();
        for i in 0..meta.loop_v.len() {
            let a = meta.loop_v[i];
            let b = meta.loop_v[(i + 1) % meta.loop_v.len()];
            let da = dot(sub(mesh.position(a), point), normal);
            if da >= -eps {
                front.push(a);
            }
            if da <= eps {
                back.push(a);
            }
            let key = if a < b { (a, b) } else { (b, a) };
            if let Some(&mv) = split_edges.get(&key) {
                front.push(mv);
                back.push(mv);
            }
        }
        for poly in [front, back] {
            if poly.len() >= 3 {
                let nf = mesh.add_face(&poly, meta.mat)?;
                mesh.f_label[nf as usize] = meta.label;
                mesh.f_role[nf as usize] = meta.role;
                mesh.f_flags[nf as usize] = meta.flags;
                for w in 0..meta.tags.len().min(tw) {
                    mesh.f_tags[(nf as usize) * tw + w] = meta.tags[w];
                }
                within.insert(nf);
            }
        }
    }
    Ok(())
}

/// Cut a square-profile panel-line groove into `faces` crossed by `{ point, normal }`.
pub fn panel_line_plane(
    mesh: &mut EditMesh,
    faces: &[i32],
    point: Vec3,
    normal_raw: Vec3,
    width: f64,
    depth: f64,
    material: Option<i32>,
    attribution: Attribution,
    tolerance: f64,
) -> Result<usize, KernelError> {
    if faces.is_empty() {
        return Err(KernelError::selection_empty("faces", "no faces selected"));
    }
    if !(width > 0.0) || !(depth > 0.0) {
        return Err(KernelError::invalid_value("width/depth", "panelLine width and depth must be > 0"));
    }
    let n_len = length(normal_raw);
    if n_len <= 1e-12 {
        return Err(KernelError::invalid_value("normal", "panelLine normal must be non-zero"));
    }
    let normal = scale(normal_raw, 1.0 / n_len);
    let half = 0.5 * width;

    let mut within: HashSet<i32> = faces.iter().copied().collect();
    for frac in [-1.0f64, 1.0f64] {
        let p = add(point, scale(normal, frac * half));
        bisect_face_set(mesh, &mut within, p, normal, tolerance)?;
    }

    let mut strip: Vec<i32> = within
        .into_iter()
        .filter(|&f| {
            mesh.is_face_alive(f)
                && mesh
                    .face_vertices(f)
                    .iter()
                    .all(|&v| dot(sub(mesh.position(v), point), normal).abs() <= half + tolerance)
        })
        .collect();
    strip.sort_unstable();
    if strip.is_empty() {
        return Err(KernelError::precondition("panelLine", "panel plane does not cross selected faces"));
    }

    // Extrude strip inward by `-depth`
    let before: HashSet<i32> = mesh.faces().into_iter().collect();
    let (moved, walls) = extrude(mesh, &strip, -depth, RegionMode::Merged, attribution.label)?;
    let _ = (moved, walls, newell, face_normal);

    // Assign groove material and mark rim sharp
    let floor_set: HashSet<i32> = strip.iter().copied().collect();
    let mut groove_faces: Vec<i32> = strip.clone();
    for f in mesh.faces() {
        if !before.contains(&f) {
            groove_faces.push(f);
        }
    }
    if let Some(mat) = material {
        for &f in &groove_faces {
            if mesh.is_face_alive(f) {
                mesh.f_material[f as usize] = mat;
            }
        }
    }
    if attribution.tag >= 0 {
        for &f in &groove_faces {
            if mesh.is_face_alive(f) {
                mesh.add_tag(f, attribution.tag);
            }
        }
    }

    let groove_set: HashSet<i32> = groove_faces.iter().copied().collect();
    let mut sharp_edges = Vec::new();
    for &f in &groove_faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        for h in mesh.face_halves(f) {
            let tf = mesh.h_face[(h ^ 1) as usize];
            if tf == NONE || !groove_set.contains(&tf) || floor_set.contains(&f) != floor_set.contains(&tf) {
                sharp_edges.push(h >> 1);
            }
        }
    }
    mark_edge_flags(mesh, &sharp_edges, EDGE_SHARP, true);
    Ok(groove_faces.len())
}
