//! Mesh deformers: bend, twist, lattice (FFD), cage (MVC), draft, curve deform,
//! spherize, soft falloff transforms, Taubin smooth, implicit cotangent smoothing,
//! ARAP deformation, and BVH shrinkwrap.

use std::collections::{HashMap, HashSet};

use crate::dmath::{atan2, cos, sin};
use crate::error::KernelError;
use crate::mesh::bvh::TriSoupBvh;
use crate::mesh::geom::{
    add, cross, dot, face_normal, length, newell, normalize, scale, sub, volume_about, Vec3,
};
use crate::mesh::rewrite::triangulate_loop;
use crate::mesh::{edge_key, EditMesh, EDGE_SHARP, NONE};
use crate::ops::soft::{
    apply_field_positions, apply_vertex_positions, apply_vertex_positions_oriented,
    compute_falloff_weights, run_non_destructive, DeformReport, FalloffSpec, OpBudget,
};
use crate::solve::{build_cotangent_laplacian, solve_pcg, solve_pcg_warm, CsrMatrix, TripletList};

fn bounds_of(mesh: &EditMesh, verts: &[i32]) -> (Vec3, Vec3) {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for &v in verts {
        let p = mesh.position(v);
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    if !lo[0].is_finite() {
        return ([0.0; 3], [0.0; 3]);
    }
    (lo, hi)
}

#[inline]
fn signed_axis(a: u8) -> Vec3 {
    match a {
        0 => [1.0, 0.0, 0.0],
        1 => [-1.0, 0.0, 0.0],
        2 => [0.0, 1.0, 0.0],
        3 => [0.0, -1.0, 0.0],
        4 => [0.0, 0.0, 1.0],
        _ => [0.0, 0.0, -1.0],
    }
}

pub fn bend_vertices(
    mesh: &mut EditMesh,
    verts: &[i32],
    axis: usize,
    toward: u8,
    angle_deg: f64,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
) -> Result<usize, KernelError> {
    if verts.is_empty() {
        return Ok(0);
    }
    if !angle_deg.is_finite() || angle_deg == 0.0 || angle_deg.abs() > 360.0 {
        return Err(KernelError::invalid_value(
            "angle",
            "must be non-zero in [-360, 360]",
        ));
    }
    let ax = axis.min(2);
    let (lo, hi) = bounds_of(mesh, verts);
    let (r0, r1) = range.map_or((lo[ax], hi[ax]), |r| (r[0], r[1]));
    let span = r1 - r0;
    if !(span > 1e-12) {
        return Err(KernelError::invalid_value(
            "range",
            "bend range is degenerate",
        ));
    }
    let orig = origin.unwrap_or([
        0.5 * (lo[0] + hi[0]),
        0.5 * (lo[1] + hi[1]),
        0.5 * (lo[2] + hi[2]),
    ]);
    let mut e_ax = [0.0; 3];
    e_ax[ax] = 1.0;
    let e_tow = signed_axis(toward);
    if dot(e_ax, e_tow).abs() > 1e-6 {
        return Err(KernelError::invalid_value(
            "toward",
            "must be perpendicular to axis",
        ));
    }
    let e_perp = cross(e_ax, e_tow);
    let theta_total = angle_deg.to_radians();
    let radius = span / theta_total;

    for &v in verts {
        let p = mesh.position(v);
        let d = sub(p, orig);
        let u = (p[ax] - r0).clamp(0.0, span);
        let over = (p[ax] - r0) - u;
        let t_ang = u / radius;
        let w_tow = dot(d, e_tow);
        let w_perp = dot(d, e_perp);

        let r_local = radius - w_tow;
        let s = t_ang.sin();
        let c = t_ang.cos();
        let new_along = r0 + r_local * s + over * c;
        let new_tow = radius - r_local * c + over * s;

        let mut base = orig;
        base[ax] = 0.0;
        let mut out = [
            base[0] + e_ax[0] * new_along + e_tow[0] * new_tow + e_perp[0] * w_perp,
            base[1] + e_ax[1] * new_along + e_tow[1] * new_tow + e_perp[1] * w_perp,
            base[2] + e_ax[2] * new_along + e_tow[2] * new_tow + e_perp[2] * w_perp,
        ];
        if (orig[ax]).abs() > 0.0 {
            // orig already incorporated in d; keep exact world coord
            let off_t = dot(orig, e_tow);
            let off_p = dot(orig, e_perp);
            out = [
                e_ax[0] * new_along + e_tow[0] * (off_t + new_tow) + e_perp[0] * (off_p + w_perp),
                e_ax[1] * new_along + e_tow[1] * (off_t + new_tow) + e_perp[1] * (off_p + w_perp),
                e_ax[2] * new_along + e_tow[2] * (off_t + new_tow) + e_perp[2] * (off_p + w_perp),
            ];
        }
        mesh.set_position(v, out[0], out[1], out[2]);
    }
    Ok(verts.len())
}

pub fn twist_vertices(
    mesh: &mut EditMesh,
    verts: &[i32],
    axis: usize,
    angle_deg: f64,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
) -> Result<usize, KernelError> {
    if verts.is_empty() {
        return Ok(0);
    }
    if !angle_deg.is_finite() || angle_deg == 0.0 {
        return Err(KernelError::invalid_value(
            "angle",
            "must be finite and non-zero",
        ));
    }
    let ax = axis.min(2);
    let (lo, hi) = bounds_of(mesh, verts);
    let (r0, r1) = range.map_or((lo[ax], hi[ax]), |r| (r[0], r[1]));
    let span = r1 - r0;
    if !(span > 1e-12) {
        return Err(KernelError::invalid_value(
            "range",
            "twist range is degenerate",
        ));
    }
    let orig = origin.unwrap_or([
        0.5 * (lo[0] + hi[0]),
        0.5 * (lo[1] + hi[1]),
        0.5 * (lo[2] + hi[2]),
    ]);
    let u_ax = (ax + 1) % 3;
    let v_ax = (ax + 2) % 3;
    let total = angle_deg.to_radians();

    for &v in verts {
        let p = mesh.position(v);
        let t = ((p[ax] - r0) / span).clamp(0.0, 1.0);
        let ang = t * total;
        let c = cos(ang);
        let s = sin(ang);
        let du = p[u_ax] - orig[u_ax];
        let dv = p[v_ax] - orig[v_ax];
        let mut out = p;
        out[u_ax] = orig[u_ax] + du * c - dv * s;
        out[v_ax] = orig[v_ax] + du * s + dv * c;
        mesh.set_position(v, out[0], out[1], out[2]);
    }
    Ok(verts.len())
}

fn bernstein(n: usize, t: f64, out: &mut Vec<f64>) {
    out.clear();
    out.resize(n + 1, 0.0);
    out[0] = 1.0;
    let omt = 1.0 - t;
    for k in 1..=n {
        for j in (1..=k).rev() {
            out[j] = omt * out[j] + t * out[j - 1];
        }
        out[0] *= omt;
    }
}

pub fn lattice_deform(
    mesh: &mut EditMesh,
    verts: &[i32],
    resolution: [usize; 3],
    bounds: Option<(Vec3, Vec3)>,
    offsets: &[([usize; 3], Vec3)],
) -> Result<usize, KernelError> {
    if resolution.iter().any(|&r| !(2..=16).contains(&r)) {
        return Err(KernelError::invalid_value(
            "resolution",
            "each axis must be in 2..=16",
        ));
    }
    let [nx, ny, nz] = resolution;
    let (lo, hi) = bounds.unwrap_or_else(|| bounds_of(mesh, verts));
    let mut grid_off = vec![[0.0f64; 3]; nx * ny * nz];
    for &(idx, off) in offsets {
        if idx[0] < nx && idx[1] < ny && idx[2] < nz {
            grid_off[(idx[0] * ny + idx[1]) * nz + idx[2]] = off;
        }
    }
    let mut bx = Vec::new();
    let mut by = Vec::new();
    let mut bz = Vec::new();
    for &v in verts {
        let p = mesh.position(v);
        let tx = if hi[0] > lo[0] {
            ((p[0] - lo[0]) / (hi[0] - lo[0])).clamp(0.0, 1.0)
        } else {
            0.5
        };
        let ty = if hi[1] > lo[1] {
            ((p[1] - lo[1]) / (hi[1] - lo[1])).clamp(0.0, 1.0)
        } else {
            0.5
        };
        let tz = if hi[2] > lo[2] {
            ((p[2] - lo[2]) / (hi[2] - lo[2])).clamp(0.0, 1.0)
        } else {
            0.5
        };
        bernstein(nx - 1, tx, &mut bx);
        bernstein(ny - 1, ty, &mut by);
        bernstein(nz - 1, tz, &mut bz);
        let mut disp = [0.0f64; 3];
        for i in 0..nx {
            for j in 0..ny {
                let wxy = bx[i] * by[j];
                if wxy == 0.0 {
                    continue;
                }
                for k in 0..nz {
                    let w = wxy * bz[k];
                    let g = grid_off[(i * ny + j) * nz + k];
                    disp[0] += w * g[0];
                    disp[1] += w * g[1];
                    disp[2] += w * g[2];
                }
            }
        }
        mesh.set_position(v, p[0] + disp[0], p[1] + disp[1], p[2] + disp[2]);
    }
    Ok(verts.len())
}

/// Mean Value Coordinates (Ju-Schaefer-Warren) cage deformation over closed triangulated rest cage.
pub fn cage_deform(
    mesh: &mut EditMesh,
    verts: &[i32],
    rest_points: &[Vec3],
    deformed_points: &[Vec3],
    cage_faces: &[Vec<usize>],
) -> Result<usize, KernelError> {
    if rest_points.len() != deformed_points.len() || rest_points.is_empty() {
        return Err(KernelError::invalid_value(
            "deformed",
            "must match cage points length",
        ));
    }
    let mut tris = Vec::new();
    for f in cage_faces {
        if f.len() == 3 {
            tris.push([f[0], f[1], f[2]]);
        } else if f.len() > 3 {
            let pts: Vec<Vec3> = f.iter().map(|&i| rest_points[i]).collect();
            if let Some(ind) = triangulate_loop(&pts) {
                for c in ind.chunks_exact(3) {
                    tris.push([f[c[0]], f[c[1]], f[c[2]]]);
                }
            }
        }
    }
    let deltas: Vec<Vec3> = rest_points
        .iter()
        .zip(deformed_points)
        .map(|(&r, &d)| sub(d, r))
        .collect();
    let n_pts = rest_points.len();

    for &v in verts {
        let p = mesh.position(v);
        let mut weights = vec![0.0f64; n_pts];
        let mut total_w = 0.0f64;
        let mut snap = None;

        let mut dists = vec![0.0f64; n_pts];
        let mut dirs = vec![[0.0; 3]; n_pts];
        for (i, &c) in rest_points.iter().enumerate() {
            let d = sub(c, p);
            let len = length(d);
            if len < 1e-10 {
                snap = Some(deformed_points[i]);
                break;
            }
            dists[i] = len;
            dirs[i] = scale(d, 1.0 / len);
        }
        if let Some(sp) = snap {
            mesh.set_position(v, sp[0], sp[1], sp[2]);
            continue;
        }

        for &[i0, i1, i2] in &tris {
            let u0 = dirs[i0];
            let u1 = dirs[i1];
            let u2 = dirs[i2];
            let l0 = length(sub(u1, u2));
            let l1 = length(sub(u2, u0));
            let l2 = length(sub(u0, u1));
            let theta = [
                2.0 * (l0 * 0.5).clamp(-1.0, 1.0).asin(),
                2.0 * (l1 * 0.5).clamp(-1.0, 1.0).asin(),
                2.0 * (l2 * 0.5).clamp(-1.0, 1.0).asin(),
            ];
            let h = 0.5 * (theta[0] + theta[1] + theta[2]);
            if (std::f64::consts::PI - h).abs() < 1e-10 {
                // point lies in triangle plane
                continue;
            }
            let sin_h = h.sin();
            let det = dot(u0, cross(u1, u2));
            let mut c_val = [0.0f64; 3];
            let mut s_val = [0.0f64; 3];
            let mut inside = true;
            for k in 0..3 {
                let s0 = (theta[k] * 0.5).sin();
                let s1 = (theta[(k + 1) % 3]).sin();
                let s2 = (theta[(k + 2) % 3]).sin();
                if s1.abs() < 1e-12 || s2.abs() < 1e-12 || s0.abs() < 1e-12 {
                    inside = false;
                    break;
                }
                c_val[k] = 2.0 * sin_h * ((h - theta[k]).sin()) / (s1 * s2) - 1.0;
                let s_sq = (1.0 - c_val[k] * c_val[k]).max(0.0);
                s_val[k] = det.signum() * s_sq.sqrt();
                if s_val[k].abs() < 1e-10 {
                    inside = false;
                    break;
                }
            }
            if !inside {
                continue;
            }
            let w0 = (theta[0] - c_val[1] * theta[2] - c_val[2] * theta[1])
                / (dists[i0] * theta[0].sin() * s_val[1]);
            let w1 = (theta[1] - c_val[2] * theta[0] - c_val[0] * theta[2])
                / (dists[i1] * theta[1].sin() * s_val[2]);
            let w2 = (theta[2] - c_val[0] * theta[1] - c_val[1] * theta[0])
                / (dists[i2] * theta[2].sin() * s_val[0]);
            if w0.is_finite() && w1.is_finite() && w2.is_finite() {
                weights[i0] += w0;
                weights[i1] += w1;
                weights[i2] += w2;
                total_w += w0 + w1 + w2;
            }
        }
        if total_w.abs() > 1e-12 {
            let mut disp = [0.0; 3];
            for i in 0..n_pts {
                let w = weights[i] / total_w;
                disp[0] += w * deltas[i][0];
                disp[1] += w * deltas[i][1];
                disp[2] += w * deltas[i][2];
            }
            mesh.set_position(v, p[0] + disp[0], p[1] + disp[1], p[2] + disp[2]);
        }
    }
    Ok(verts.len())
}

pub fn apply_draft(
    mesh: &mut EditMesh,
    faces: &[i32],
    pull_dir: Vec3,
    neutral_point: Vec3,
    angle_deg: f64,
) -> Result<usize, KernelError> {
    if !angle_deg.is_finite() || angle_deg <= 0.0 || angle_deg >= 89.0 {
        return Err(KernelError::invalid_value(
            "angle",
            "draft angle must be in (0, 89)",
        ));
    }
    let pull = normalize(pull_dir);
    let tan_a = angle_deg.to_radians().tan();
    let mut moved = HashSet::new();
    let mut verts = Vec::new();
    let mut v_normals: HashMap<i32, Vec3> = HashMap::new();
    for &f in faces {
        if !mesh.is_face_alive(f) {
            continue;
        }
        let fn_v = face_normal(mesh, f);
        for v in mesh.face_vertices(f) {
            if moved.insert(v) {
                verts.push(v);
            }
            let e = v_normals.entry(v).or_insert([0.0; 3]);
            e[0] += fn_v[0];
            e[1] += fn_v[1];
            e[2] += fn_v[2];
        }
    }
    for v in &verts {
        let p = mesh.position(*v);
        let h = dot(sub(p, neutral_point), pull);
        let raw_n = v_normals[v];
        let perp = sub(raw_n, scale(pull, dot(raw_n, pull)));
        let out_dir = normalize(perp);
        if length(out_dir) > 1e-12 {
            let delta = scale(out_dir, -h * tan_a);
            mesh.set_position(*v, p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]);
        }
    }
    Ok(verts.len())
}

fn resolve_axis_range(
    mesh: &EditMesh,
    verts: &[i32],
    axis: usize,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
    tolerance: f64,
) -> Result<(usize, f64, f64, Vec3), KernelError> {
    if axis > 2 {
        return Err(KernelError::invalid_value("axis", "axis is 'x', 'y' or 'z'"));
    }
    let (lo_box, hi_box) = bounds_of(mesh, verts);
    let orig = origin.unwrap_or([
        0.5 * (lo_box[0] + hi_box[0]),
        0.5 * (lo_box[1] + hi_box[1]),
        0.5 * (lo_box[2] + hi_box[2]),
    ]);
    if !orig.iter().all(|c| c.is_finite()) {
        return Err(KernelError::invalid_value(
            "origin",
            "origin is three finite numbers",
        ));
    }
    let (lo, hi) = range.map_or((lo_box[axis], hi_box[axis]), |r| (r[0], r[1]));
    if !lo.is_finite() || !hi.is_finite() || hi - lo <= tolerance {
        return Err(KernelError::invalid_value(
            "range",
            "range is [start, end] with start < end",
        ));
    }
    Ok((axis, lo, hi, orig))
}

pub fn bend_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    axis: usize,
    toward: u8,
    angle_deg: f64,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
    tolerance: f64,
) -> Result<(DeformReport, f64), KernelError> {
    let (a, lo, hi, orig) = resolve_axis_range(mesh, verts, axis, range, origin, tolerance)?;
    if !angle_deg.is_finite() || angle_deg == 0.0 || angle_deg.abs() > 360.0 {
        return Err(KernelError::invalid_value(
            "angle",
            "angle is non-zero and within [-360, 360] degrees",
        ));
    }
    let dir = signed_axis(toward);
    let b = if dir[0] != 0.0 {
        0
    } else if dir[1] != 0.0 {
        1
    } else {
        2
    };
    if b == a {
        return Err(KernelError::invalid_value(
            "toward",
            "toward is perpendicular to axis",
        ));
    }
    let sign = dir[b];
    let theta = angle_deg.to_radians();
    let radius = (hi - lo) / theta;
    let span = hi - lo;
    let report = apply_field_positions(mesh, verts, tolerance, |p| {
        let s = p[a];
        if s <= lo {
            return p;
        }
        let d = sign * (p[b] - orig[b]);
        let t = ((s - lo) / span).clamp(0.0, 1.0);
        let phi = theta * t;
        let beyond = (s - hi).max(0.0);
        let r = radius - d;
        let mut q = p;
        q[a] = lo + r * sin(phi) + beyond * cos(phi);
        q[b] = orig[b] + sign * (radius - r * cos(phi) + beyond * sin(phi));
        q
    })?;
    Ok((report, radius))
}

pub fn twist_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    axis: usize,
    angle_deg: f64,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
    tolerance: f64,
) -> Result<DeformReport, KernelError> {
    let (a, lo, hi, orig) = resolve_axis_range(mesh, verts, axis, range, origin, tolerance)?;
    if !angle_deg.is_finite() || angle_deg == 0.0 {
        return Err(KernelError::invalid_value("angle", "angle is non-zero degrees"));
    }
    let theta = angle_deg.to_radians();
    let span = hi - lo;
    let u = (a + 1) % 3;
    let w = (a + 2) % 3;
    apply_field_positions(mesh, verts, tolerance, |p| {
        let t = ((p[a] - lo) / span).clamp(0.0, 1.0);
        let ang = theta * t;
        let c = cos(ang);
        let s = sin(ang);
        let x = p[u] - orig[u];
        let y = p[w] - orig[w];
        let mut q = p;
        q[u] = orig[u] + c * x - s * y;
        q[w] = orig[w] + s * x + c * y;
        q
    })
}

pub fn taper_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    axis: usize,
    factor: f64,
    axes_mask: u8,
    range: Option<[f64; 2]>,
    origin: Option<Vec3>,
    tolerance: f64,
) -> Result<DeformReport, KernelError> {
    let (a, lo, hi, orig) = resolve_axis_range(mesh, verts, axis, range, origin, tolerance)?;
    if !factor.is_finite() || factor <= 0.0 || factor == 1.0 {
        return Err(KernelError::invalid_value(
            "factor",
            "factor is > 0 and differs from 1",
        ));
    }
    let mask = if axes_mask == 0 {
        0b111u8 & !(1u8 << a)
    } else {
        axes_mask
    };
    if mask == 0 || (mask & (1u8 << a)) != 0 {
        return Err(KernelError::invalid_value(
            "axes",
            "axes lists perpendicular axes only",
        ));
    }
    let span = hi - lo;
    apply_field_positions(mesh, verts, tolerance, |p| {
        let t = ((p[a] - lo) / span).clamp(0.0, 1.0);
        let k = 1.0 + (factor - 1.0) * t;
        let mut q = p;
        for c in 0..3 {
            if (mask & (1u8 << c)) != 0 {
                q[c] = orig[c] + k * (p[c] - orig[c]);
            }
        }
        q
    })
}

pub fn lattice_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    resolution: [usize; 3],
    bounds: Option<(Vec3, Vec3)>,
    offsets: &[([usize; 3], Vec3)],
    tolerance: f64,
) -> Result<(DeformReport, usize), KernelError> {
    if resolution.iter().any(|&r| !(2..=16).contains(&r)) {
        return Err(KernelError::invalid_value(
            "resolution",
            "each resolution entry is an integer from 2 to 16",
        ));
    }
    if offsets.is_empty() {
        return Err(KernelError::invalid_value(
            "offsets",
            "offsets lists at least one moved control point",
        ));
    }
    let [nx, ny, nz] = resolution;
    let (lo, hi) = bounds.unwrap_or_else(|| bounds_of(mesh, verts));
    if !lo.iter().all(|c| c.is_finite()) || !hi.iter().all(|c| c.is_finite()) {
        return Err(KernelError::invalid_value("bounds", "bounds must be finite"));
    }
    let extent = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    if extent.iter().any(|&e| e < 0.0) {
        return Err(KernelError::invalid_value("bounds", "bounds.min <= bounds.max"));
    }
    let mut seen: HashSet<[usize; 3]> = HashSet::with_capacity(offsets.len());
    for &(idx, off) in offsets {
        if idx[0] >= nx || idx[1] >= ny || idx[2] >= nz {
            return Err(KernelError::invalid_value(
                "index",
                "offset indices lie within the resolution",
            ));
        }
        if !off.iter().all(|c| c.is_finite()) {
            return Err(KernelError::invalid_value(
                "offset",
                "offset is three finite numbers",
            ));
        }
        if !seen.insert(idx) {
            return Err(KernelError::invalid_value(
                "index",
                "each control point is offset once",
            ));
        }
    }
    let local = |p: Vec3| -> [f64; 3] {
        [
            if extent[0] <= tolerance { 0.5 } else { (p[0] - lo[0]) / extent[0] },
            if extent[1] <= tolerance { 0.5 } else { (p[1] - lo[1]) / extent[1] },
            if extent[2] <= tolerance { 0.5 } else { (p[2] - lo[2]) / extent[2] },
        ]
    };
    let mut outside_count = 0usize;
    for &v in verts {
        if !mesh.is_vertex_alive(v) {
            continue;
        }
        let t = local(mesh.position(v));
        if t.iter().any(|&x| x < -1e-12 || x > 1.0 + 1e-12) {
            outside_count += 1;
        }
    }
    let report = apply_field_positions(mesh, verts, tolerance, |p| {
        let t = local(p);
        let mut bx = Vec::new();
        let mut by = Vec::new();
        let mut bz = Vec::new();
        bernstein(nx - 1, t[0].clamp(0.0, 1.0), &mut bx);
        bernstein(ny - 1, t[1].clamp(0.0, 1.0), &mut by);
        bernstein(nz - 1, t[2].clamp(0.0, 1.0), &mut bz);
        let mut d = [0.0f64; 3];
        for &(idx, off) in offsets {
            let w = bx[idx[0]] * by[idx[1]] * bz[idx[2]];
            d[0] += w * off[0];
            d[1] += w * off[1];
            d[2] += w * off[2];
        }
        add(p, d)
    })?;
    Ok((report, outside_count))
}

/// Curve deform using pre-sampled stations `(s, point, x, y, tangent)` (13 f64 per station).
pub fn curve_deform_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    stations_flat: &[f64],
    axis: usize,
    origin: Option<Vec3>,
    do_stretch: bool,
    tolerance: f64,
) -> Result<(DeformReport, f64, f64), KernelError> {
    if axis > 2 {
        return Err(KernelError::invalid_value("axis", "axis is 'x', 'y' or 'z'"));
    }
    if stations_flat.len() < 26 || stations_flat.len() % 13 != 0 {
        return Err(KernelError::invalid_value(
            "stations",
            "expected at least two sampled path stations",
        ));
    }
    let n_st = stations_flat.len() / 13;
    let total = stations_flat[(n_st - 1) * 13];
    let (lo_box, hi_box) = bounds_of(mesh, verts);
    let fallback = [
        if axis == 0 { lo_box[0] } else { 0.5 * (lo_box[0] + hi_box[0]) },
        if axis == 1 { lo_box[1] } else { 0.5 * (lo_box[1] + hi_box[1]) },
        if axis == 2 { lo_box[2] } else { 0.5 * (lo_box[2] + hi_box[2]) },
    ];
    let orig = origin.unwrap_or(fallback);
    if !orig.iter().all(|c| c.is_finite()) {
        return Err(KernelError::invalid_value(
            "origin",
            "origin is three finite numbers",
        ));
    }
    let extent = hi_box[axis] - orig[axis];
    let stretch = if do_stretch && extent > tolerance {
        total / extent
    } else {
        1.0
    };
    let u = (axis + 1) % 3;
    let w = (axis + 2) % 3;

    let report = apply_field_positions(mesh, verts, tolerance, |p| {
        let s = (p[axis] - orig[axis]) * stretch;
        let x = p[u] - orig[u];
        let y = p[w] - orig[w];
        let mut lo = 0usize;
        let mut hi = n_st - 1;
        while hi - lo > 1 {
            let mid = (lo + hi) >> 1;
            if stations_flat[mid * 13] <= s {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let b0 = lo * 13;
        let b1 = hi * 13;
        let s0 = stations_flat[b0];
        let s1 = stations_flat[b1];
        let span = s1 - s0;
        let t = if span > 0.0 {
            ((s - s0) / span).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let p0 = [stations_flat[b0 + 1], stations_flat[b0 + 2], stations_flat[b0 + 3]];
        let p1 = [stations_flat[b1 + 1], stations_flat[b1 + 2], stations_flat[b1 + 3]];
        let x0 = [stations_flat[b0 + 4], stations_flat[b0 + 5], stations_flat[b0 + 6]];
        let x1 = [stations_flat[b1 + 4], stations_flat[b1 + 5], stations_flat[b1 + 6]];
        let y0 = [stations_flat[b0 + 7], stations_flat[b0 + 8], stations_flat[b0 + 9]];
        let y1 = [stations_flat[b1 + 7], stations_flat[b1 + 8], stations_flat[b1 + 9]];
        let t0 = [stations_flat[b0 + 10], stations_flat[b0 + 11], stations_flat[b0 + 12]];
        let t1 = [stations_flat[b1 + 10], stations_flat[b1 + 11], stations_flat[b1 + 12]];

        let point = add(scale(p0, 1.0 - t), scale(p1, t));
        let fy = normalize(add(scale(y0, 1.0 - t), scale(y1, t)));
        let fx = normalize(add(scale(x0, 1.0 - t), scale(x1, t)));
        let beyond = if s < 0.0 {
            s
        } else if s > total {
            s - total
        } else {
            0.0
        };
        let tangent = if s < 0.0 { t0 } else { t1 };
        add(add(add(point, scale(fx, x)), scale(fy, y)), scale(tangent, beyond))
    })?;
    Ok((report, total, stretch))
}

pub fn taubin_smooth_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    iterations: usize,
    lambda: f64,
    mu: f64,
    pin_boundary: bool,
    pin_sharp: bool,
    tolerance: f64,
) -> Result<(DeformReport, usize, f64, f64), KernelError> {
    taubin_smooth_report_with_budget(
        mesh,
        verts,
        iterations,
        lambda,
        mu,
        pin_boundary,
        pin_sharp,
        tolerance,
        &OpBudget::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn taubin_smooth_report_with_budget(
    mesh: &mut EditMesh,
    verts: &[i32],
    iterations: usize,
    lambda: f64,
    mu: f64,
    pin_boundary: bool,
    pin_sharp: bool,
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<(DeformReport, usize, f64, f64), KernelError> {
    budget.validate("smooth")?;
    budget.check_cancel("smooth")?;
    budget.check_faces("smooth", mesh.face_count())?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if iterations < 1 || iterations > 1000 {
        return Err(KernelError::invalid_value(
            "iterations",
            "iterations is an integer in 1..=1000",
        ));
    }
    if !(lambda > 0.0 && lambda <= 1.0) {
        return Err(KernelError::invalid_value("lambda", "lambda is within (0, 1]"));
    }
    if !mu.is_finite() || mu >= -lambda {
        return Err(KernelError::invalid_value("mu", "mu is below -lambda"));
    }
    let mut neighbours: HashMap<i32, Vec<i32>> = HashMap::new();
    let mut pinned: HashSet<i32> = HashSet::new();
    for e in mesh.edges() {
        let [p, q] = mesh.edge_vertices(e);
        neighbours.entry(p).or_default().push(q);
        neighbours.entry(q).or_default().push(p);
        let pin = (pin_boundary && mesh.is_boundary_edge(e))
            || (pin_sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0);
        if pin {
            pinned.insert(p);
            pinned.insert(q);
        }
    }
    let free: Vec<i32> = verts
        .iter()
        .copied()
        .filter(|v| !pinned.contains(v) && neighbours.contains_key(v))
        .collect();
    let mut current: HashMap<i32, Vec3> = mesh
        .vertices()
        .into_iter()
        .map(|v| (v, mesh.position(v)))
        .collect();
    let laplacian = |v: i32, cur: &HashMap<i32, Vec3>| -> Vec3 {
        let list = &neighbours[&v];
        let mut c = [0.0f64; 3];
        for &n in list {
            let q = cur[&n];
            c[0] += q[0];
            c[1] += q[1];
            c[2] += q[2];
        }
        sub(scale(c, 1.0 / (list.len() as f64)), cur[&v])
    };
    let roughness = |cur: &HashMap<i32, Vec3>| -> f64 {
        let sum: f64 = free.iter().map(|&v| length(laplacian(v, cur))).sum();
        sum / (free.len().max(1) as f64)
    };
    let rough_before = roughness(&current);
    for _ in 0..iterations {
        budget.check_cancel("smooth")?;
        for factor in [lambda, mu] {
            let step: Vec<(i32, Vec3)> = free.iter().map(|&v| (v, laplacian(v, &current))).collect();
            for (v, d) in step {
                let p = current[&v];
                current.insert(v, add(p, scale(d, factor)));
            }
        }
    }
    let rough_after = roughness(&current);
    let proposed: Vec<(i32, Vec3)> = free.iter().map(|&v| (v, current[&v])).collect();
    let report = apply_vertex_positions(mesh, &proposed, tolerance)?;
    Ok((report, verts.len().saturating_sub(free.len()), rough_before, rough_after))
}

#[derive(Clone, Copy)]
struct DraftPlane {
    n: Vec3,
    d: f64,
}

fn draft_plane_of_face(mesh: &EditMesh, f: i32, tolerance: f64) -> Option<DraftPlane> {
    let pts: Vec<Vec3> = mesh
        .face_vertices(f)
        .into_iter()
        .map(|v| mesh.position(v))
        .collect();
    let n = normalize(newell(&pts));
    if !(length(n) > 0.0) {
        return None;
    }
    let d = dot(n, pts[0]);
    if pts.iter().all(|&p| (dot(n, p) - d).abs() <= tolerance) {
        Some(DraftPlane { n, d })
    } else {
        None
    }
}

fn draft_settle(p: Vec3, planes: &[DraftPlane]) -> Option<Vec3> {
    let mut basis: Vec<DraftPlane> = Vec::with_capacity(3);
    for &plane in planes {
        if basis.len() == 3 {
            break;
        }
        let independent = match basis.len() {
            0 => true,
            1 => length(cross(basis[0].n, plane.n)) > 1e-6,
            _ => dot(basis[0].n, cross(basis[1].n, plane.n)).abs() > 1e-6,
        };
        if independent {
            basis.push(plane);
        }
    }
    if basis.is_empty() {
        return None;
    }
    let k = basis.len();
    let mut g = [[0.0f64; 3]; 3];
    let mut r = [0.0f64; 3];
    for i in 0..k {
        for j in 0..k {
            g[i][j] = dot(basis[i].n, basis[j].n);
        }
        r[i] = basis[i].d - dot(basis[i].n, p);
    }
    for c in 0..k {
        let pivot = g[c][c];
        if pivot.abs() < 1e-18 {
            return None;
        }
        for row in (c + 1)..k {
            let f = g[row][c] / pivot;
            for col in c..k {
                g[row][col] -= f * g[c][col];
            }
            r[row] -= f * r[c];
        }
    }
    let mut l = [0.0f64; 3];
    for row in (0..k).rev() {
        let mut sum = r[row];
        for col in (row + 1)..k {
            sum -= g[row][col] * l[col];
        }
        l[row] = sum / g[row][row];
    }
    let mut out = p;
    for j in 0..k {
        out = add(out, scale(basis[j].n, l[j]));
    }
    Some(out)
}

/// Structured report for `apply_draft_prism_report`.
#[derive(Debug, Clone, Copy)]
pub struct DraftReport {
    pub drafted_faces: usize,
    pub moved_vertices: usize,
    pub angle_deg: f64,
    pub direction: Vec3,
    pub neutral_height: f64,
}

/// Draft planar prism walls about a perpendicular neutral plane with exact plane-intersection
/// vertex settling and inversion rollback.
pub fn apply_draft_prism(
    mesh: &mut EditMesh,
    faces: &[i32],
    neutral: &[i32],
    direction: Vec3,
    angle_deg: f64,
    tolerance: f64,
) -> Result<usize, KernelError> {
    Ok(apply_draft_prism_report(mesh, faces, neutral, direction, angle_deg, tolerance)?.drafted_faces)
}

/// Draft planar prism walls about a perpendicular neutral plane and return structured report.
pub fn apply_draft_prism_report(
    mesh: &mut EditMesh,
    faces: &[i32],
    neutral: &[i32],
    direction: Vec3,
    angle_deg: f64,
    tolerance: f64,
) -> Result<DraftReport, KernelError> {
    const PARALLEL: f64 = 1e-9;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    let n_len = length(direction);
    if !(n_len > 0.0) || !n_len.is_finite() || !(angle_deg > 0.0 && angle_deg < 45.0) {
        return Err(KernelError::invalid_value(
            "direction",
            "a non-zero direction and angle in (0, 45) degrees",
        ));
    }
    let dir = scale(direction, 1.0 / n_len);
    let mut height: Option<f64> = None;
    for &f in neutral {
        let Some(plane) = draft_plane_of_face(mesh, f, tolerance) else {
            return Err(KernelError::precondition(
                "draft-non-prism",
                "applyDraft needs a planar neutral face perpendicular to the direction",
            ));
        };
        if (dot(plane.n, dir).abs() - 1.0).abs() > PARALLEL {
            return Err(KernelError::precondition(
                "draft-non-prism",
                "applyDraft needs a planar neutral face perpendicular to the direction",
            ));
        }
        let verts = mesh.face_vertices(f);
        let h = dot(dir, mesh.position(verts[0]));
        if let Some(prev_h) = height {
            if (h - prev_h).abs() > tolerance {
                return Err(KernelError::precondition(
                    "draft-non-prism",
                    "applyDraft needs coplanar neutral faces",
                ));
            }
        } else {
            height = Some(h);
        }
    }
    let Some(height) = height else {
        return Err(KernelError::precondition(
            "draft-non-prism",
            "applyDraft needs a neutral face",
        ));
    };
    let rad = angle_deg.to_radians();
    let (ca, sa) = (cos(rad), sin(rad));
    let mut planes: HashMap<i32, DraftPlane> = HashMap::new();
    let mut drafted: HashMap<i32, DraftPlane> = HashMap::new();
    for &f in faces {
        let Some(plane) = draft_plane_of_face(mesh, f, tolerance) else {
            return Err(KernelError::precondition(
                "draft-non-prism",
                "applyDraft drafts planar faces",
            ));
        };
        if dot(plane.n, dir).abs() > PARALLEL {
            return Err(KernelError::precondition(
                "draft-non-prism",
                "applyDraft drafts walls parallel to the direction",
            ));
        }
        let pivot = add(scale(plane.n, plane.d), scale(dir, height));
        let turned = normalize(add(scale(plane.n, ca), scale(dir, sa)));
        drafted.insert(
            f,
            DraftPlane {
                n: turned,
                d: dot(turned, pivot),
            },
        );
    }

    let mut around: HashMap<i32, Vec<i32>> = HashMap::new();
    for f in mesh.faces() {
        for v in mesh.face_vertices(f) {
            around.entry(v).or_default().push(f);
        }
    }

    let mut moved: HashMap<i32, Vec3> = HashMap::new();
    for &f in faces {
        for v in mesh.face_vertices(f) {
            if moved.contains_key(&v) {
                continue;
            }
            let p = mesh.position(v);
            let t = dot(dir, p) - height;
            if t.abs() <= tolerance {
                continue;
            }
            let mut incident: Vec<DraftPlane> = Vec::new();
            for &g in &around[&v] {
                let plane = if let Some(&pl) = drafted.get(&g).or_else(|| planes.get(&g)) {
                    pl
                } else {
                    let Some(pl) = draft_plane_of_face(mesh, g, tolerance) else {
                        return Err(KernelError::precondition(
                            "draft-non-prism",
                            "applyDraft needs planar faces around drafted walls",
                        ));
                    };
                    planes.insert(g, pl);
                    pl
                };
                if !incident
                    .iter()
                    .any(|q| dot(q.n, plane.n) > 1.0 - PARALLEL && (q.d - plane.d).abs() <= tolerance)
                {
                    incident.push(plane);
                }
            }
            let mut with_cap = incident.clone();
            with_cap.push(DraftPlane {
                n: dir,
                d: dot(dir, p),
            });
            let Some(q) = draft_settle(p, &with_cap) else {
                return Err(KernelError::precondition(
                    "draft-non-prism",
                    "applyDraft meets each moved vertex in one point",
                ));
            };
            if incident
                .iter()
                .any(|pl| (dot(pl.n, q) - pl.d).abs() > tolerance)
            {
                return Err(KernelError::precondition(
                    "draft-non-prism",
                    "applyDraft moves vertices with at most three distinct planes",
                ));
            }
            moved.insert(v, q);
        }
    }

    let before: Vec<(i32, Vec3)> = moved.keys().map(|&v| (v, mesh.position(v))).collect();
    let mut touched: HashSet<i32> = HashSet::new();
    for &v in moved.keys() {
        for &g in &around[&v] {
            touched.insert(g);
        }
    }
    let normals: HashMap<i32, Vec3> = touched
        .iter()
        .map(|&g| {
            let pts: Vec<Vec3> = mesh
                .face_vertices(g)
                .into_iter()
                .map(|v| mesh.position(v))
                .collect();
            (g, newell(&pts))
        })
        .collect();

    for (&v, &q) in &moved {
        mesh.set_position(v, q[0], q[1], q[2]);
    }
    for &g in &touched {
        let pts: Vec<Vec3> = mesh
            .face_vertices(g)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let now = newell(&pts);
        let was = normals[&g];
        if !(length(now) > tolerance * tolerance) || !(dot(now, was) > 0.0) {
            for &(v, p) in &before {
                mesh.set_position(v, p[0], p[1], p[2]);
            }
            return Err(KernelError::degenerate(
                "draft",
                "drafted walls stay apart up to the far cap",
            ));
        }
    }

    Ok(DraftReport {
        drafted_faces: faces.len(),
        moved_vertices: moved.len(),
        angle_deg,
        direction: dir,
        neutral_height: height,
    })
}

pub fn spherize_vertices(
    mesh: &mut EditMesh,
    verts: &[i32],
    factor: f64,
    radius: Option<f64>,
    center: Option<Vec3>,
) -> Result<usize, KernelError> {
    if verts.is_empty() {
        return Ok(0);
    }
    let f = factor.clamp(0.0, 1.0);
    let c = center.unwrap_or_else(|| {
        let mut s = [0.0; 3];
        for &v in verts {
            let p = mesh.position(v);
            s[0] += p[0];
            s[1] += p[1];
            s[2] += p[2];
        }
        scale(s, 1.0 / (verts.len() as f64))
    });
    let r = radius.unwrap_or_else(|| {
        let mut sum_d = 0.0;
        for &v in verts {
            sum_d += length(sub(mesh.position(v), c));
        }
        sum_d / (verts.len() as f64)
    });
    for &v in verts {
        let p = mesh.position(v);
        let d = sub(p, c);
        let l = length(d);
        if l > 1e-15 {
            let target = add(c, scale(d, r / l));
            let next = [
                p[0] + (target[0] - p[0]) * f,
                p[1] + (target[1] - p[1]) * f,
                p[2] + (target[2] - p[2]) * f,
            ];
            mesh.set_position(v, next[0], next[1], next[2]);
        }
    }
    Ok(verts.len())
}

pub fn curve_deform_vertices(
    mesh: &mut EditMesh,
    verts: &[i32],
    path: &[Vec3],
    axis: usize,
    origin: Option<Vec3>,
) -> Result<usize, KernelError> {
    if path.len() < 2 || path.iter().flatten().any(|value| !value.is_finite()) {
        return Err(KernelError::invalid_value(
            "path",
            "expected at least two finite points",
        ));
    }
    if axis > 2 {
        return Err(KernelError::invalid_value(
            "axis",
            "expected a coordinate axis",
        ));
    }
    if origin.is_some_and(|p| p.iter().any(|value| !value.is_finite())) {
        return Err(KernelError::invalid_value(
            "origin",
            "expected three finite numbers",
        ));
    }

    let mut arc = Vec::with_capacity(path.len());
    let mut directions = Vec::with_capacity(path.len() - 1);
    arc.push(0.0);
    for span in path.windows(2) {
        let delta = sub(span[1], span[0]);
        let span_length = length(delta);
        if span_length == 0.0 || !span_length.is_finite() {
            return Err(KernelError::degenerate(
                "path",
                "expected distinct consecutive points",
            ));
        }
        arc.push(arc.last().unwrap() + span_length);
        directions.push(scale(delta, 1.0 / span_length));
    }
    let mut tangents = Vec::with_capacity(path.len());
    tangents.push(directions[0]);
    for pair in directions.windows(2) {
        let sum = add(pair[0], pair[1]);
        if length(sum) <= 2e-9 {
            return Err(KernelError::degenerate(
                "path",
                "the path reverses on itself",
            ));
        }
        tangents.push(normalize(sum));
    }
    tangents.push(*directions.last().unwrap());

    // Double-reflection transport minimizes section twist on a spatial polyline. Treat the
    // projected up vector as section Y so X, Y and the tangent form a right-handed basis.
    let perpendicular = |p, t| sub(p, scale(t, dot(t, p)));
    let t0 = tangents[0];
    let mut y = perpendicular([0.0, 1.0, 0.0], t0);
    for up in [[0.0, 0.0, 1.0], [1.0, 0.0, 0.0]] {
        if length(y) > 1e-6 {
            break;
        }
        y = perpendicular(up, t0);
    }
    y = normalize(y);
    let mut frames = Vec::with_capacity(path.len());
    frames.push([cross(y, t0), y]);
    for i in 0..path.len() - 1 {
        let v = sub(path[i + 1], path[i]);
        let reflect = |p| sub(p, scale(v, 2.0 * dot(v, p) / dot(v, v)));
        let reflected_y = reflect(y);
        let next_tangent = tangents[i + 1];
        let u = sub(next_tangent, reflect(tangents[i]));
        let u_sq = dot(u, u);
        let transported = if u_sq <= 1e-24 {
            reflected_y
        } else {
            sub(reflected_y, scale(u, 2.0 * dot(u, reflected_y) / u_sq))
        };
        y = normalize(perpendicular(transported, next_tangent));
        frames.push([cross(y, next_tangent), y]);
    }

    let (lo, hi) = bounds_of(mesh, verts);
    let origin = origin.unwrap_or_else(|| {
        std::array::from_fn(|i| {
            if i == axis {
                lo[i]
            } else {
                0.5 * (lo[i] + hi[i])
            }
        })
    });
    let total = *arc.last().unwrap();
    let u = (axis + 1) % 3;
    let v = (axis + 2) % 3;
    let mut changes = Vec::with_capacity(verts.len());
    for &vertex in verts {
        let p = mesh.position(vertex);
        let s = p[axis] - origin[axis];
        let i = arc
            .partition_point(|&value| value <= s)
            .saturating_sub(1)
            .min(path.len() - 2);
        let t = ((s - arc[i]) / (arc[i + 1] - arc[i])).clamp(0.0, 1.0);
        let lerp = |a, b| add(scale(a, 1.0 - t), scale(b, t));
        let point = lerp(path[i], path[i + 1]);
        let x = normalize(lerp(frames[i][0], frames[i + 1][0]));
        let y = normalize(lerp(frames[i][1], frames[i + 1][1]));
        let offset = add(scale(x, p[u] - origin[u]), scale(y, p[v] - origin[v]));
        let extension = add(
            scale(tangents[i], s.min(0.0)),
            scale(tangents[i + 1], (s - total).max(0.0)),
        );
        let out = add(add(point, offset), extension);
        if out.iter().any(|value| !value.is_finite()) {
            return Err(KernelError::degenerate(
                "curveDeform",
                "expected finite positions",
            ));
        }
        if out != p {
            changes.push((vertex, out));
        }
    }
    if changes.is_empty() {
        return Err(KernelError::no_effect("curveDeform", "no vertices moved"));
    }
    let moved = changes.len();
    for (vertex, [x, y, z]) in changes {
        mesh.set_position(vertex, x, y, z);
    }
    Ok(moved)
}

/// Taubin lambda/mu explicit smoothing preserving boundary & sharp vertices by default.
pub fn taubin_smooth(
    mesh: &mut EditMesh,
    verts: &[i32],
    lambda: f64,
    mu: f64,
    iterations: usize,
    pin_boundary: bool,
    pin_sharp: bool,
) -> Result<usize, KernelError> {
    let mut adj: HashMap<i32, Vec<i32>> = HashMap::new();
    let mut pinned = HashSet::new();
    for &v in verts {
        adj.entry(v).or_default();
    }
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        if pin_boundary && mesh.is_boundary_edge(e) {
            pinned.insert(a);
            pinned.insert(b);
        }
        if pin_sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0 {
            pinned.insert(a);
            pinned.insert(b);
        }
        if adj.contains_key(&a) {
            adj.get_mut(&a).unwrap().push(b);
        }
        if adj.contains_key(&b) {
            adj.get_mut(&b).unwrap().push(a);
        }
    }
    let free: Vec<_> = verts
        .iter()
        .copied()
        .filter(|v| !pinned.contains(v) && !adj[v].is_empty())
        .collect();
    let mut next = Vec::with_capacity(free.len());
    for _ in 0..iterations {
        for step in [lambda, mu] {
            if step == 0.0 {
                continue;
            }
            next.clear();
            for &v in &free {
                let p = mesh.position(v);
                let neighbors = &adj[&v];
                let sum = neighbors
                    .iter()
                    .fold([0.0; 3], |sum, &u| add(sum, mesh.position(u)));
                let avg = scale(sum, 1.0 / neighbors.len() as f64);
                next.push(add(p, scale(sub(avg, p), step)));
            }
            for (&v, &[x, y, z]) in free.iter().zip(&next) {
                mesh.set_position(v, x, y, z);
            }
        }
    }
    Ok(verts.len())
}

/// Backward-Euler cotangent-Laplacian implicit fairing `(M - dt * L) x_next = M x` solved via Jacobi-PCG.
pub fn implicit_smooth(
    mesh: &mut EditMesh,
    verts: &[i32],
    lambda: f64,
    iterations: usize,
    extra_pins: &HashSet<i32>,
    pin_boundary: bool,
    pin_sharp: bool,
    preserve_volume: bool,
) -> Result<usize, KernelError> {
    if !lambda.is_finite() || lambda <= 0.0 {
        return Err(KernelError::invalid_value("lambda", "must be > 0"));
    }
    let mut pinned = extra_pins.clone();
    for e in mesh.edges() {
        let [a, b] = mesh.edge_vertices(e);
        if (pin_boundary && mesh.is_boundary_edge(e))
            || (pin_sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
        {
            pinned.insert(a);
            pinned.insert(b);
        }
    }
    let mut free_map: HashMap<i32, usize> = HashMap::new();
    let mut free_verts = Vec::new();
    for &v in verts {
        if !pinned.contains(&v) {
            free_map.insert(v, free_verts.len());
            free_verts.push(v);
        }
    }
    if free_verts.is_empty() {
        return Ok(0);
    }

    let n = free_verts.len();
    let vol_before = if preserve_volume {
        Some(volume_about(mesh, [0.0; 3]))
    } else {
        None
    };
    for _ in 0..iterations.clamp(1, 100) {
        let (cot_w, areas) = build_cotangent_laplacian(mesh, verts);
        let mean_area = if areas.is_empty() {
            1.0
        } else {
            areas.values().sum::<f64>() / (areas.len() as f64)
        };
        let dt = lambda * mean_area;

        let mut triplets = TripletList::new();
        let mut bx = vec![0.0; n];
        let mut by = vec![0.0; n];
        let mut bz = vec![0.0; n];
        let mut diag_w = vec![0.0; n];

        for &(a, b) in cot_w.keys() {
            let w = cot_w[&(a, b)];
            let ia = free_map.get(&a).copied();
            let ib = free_map.get(&b).copied();
            if let Some(ia_i) = ia {
                diag_w[ia_i] += dt * w;
                if let Some(ib_i) = ib {
                    triplets.push(ia_i, ib_i, -dt * w);
                    triplets.push(ib_i, ia_i, -dt * w);
                    diag_w[ib_i] += dt * w;
                } else {
                    let pb = mesh.position(b);
                    bx[ia_i] += dt * w * pb[0];
                    by[ia_i] += dt * w * pb[1];
                    bz[ia_i] += dt * w * pb[2];
                }
            } else if let Some(ib_i) = ib {
                diag_w[ib_i] += dt * w;
                let pa = mesh.position(a);
                bx[ib_i] += dt * w * pa[0];
                by[ib_i] += dt * w * pa[1];
                bz[ib_i] += dt * w * pa[2];
            }
        }
        for (i, &v) in free_verts.iter().enumerate() {
            let m_i = areas.get(&v).copied().unwrap_or(mean_area).max(1e-12);
            let p = mesh.position(v);
            triplets.push(i, i, m_i + diag_w[i]);
            bx[i] += m_i * p[0];
            by[i] += m_i * p[1];
            bz[i] += m_i * p[2];
        }
        let mat = CsrMatrix::from_triplets(n, &triplets);
        let nx = solve_pcg(&mat, &bx, 1e-10, (n * 4).max(100));
        let ny = solve_pcg(&mat, &by, 1e-10, (n * 4).max(100));
        let nz = solve_pcg(&mat, &bz, 1e-10, (n * 4).max(100));
        for (i, &v) in free_verts.iter().enumerate() {
            mesh.set_position(v, nx[i], ny[i], nz[i]);
        }
    }
    if let Some(v0) = vol_before {
        let v1 = volume_about(mesh, [0.0; 3]);
        if v0.abs() > 1e-12 && v1.abs() > 1e-12 {
            let s = (v0 / v1).abs().cbrt();
            let c = [0.0; 3];
            for &v in &free_verts {
                let p = mesh.position(v);
                mesh.set_position(v, c[0] + p[0] * s, c[1] + p[1] * s, c[2] + p[2] * s);
            }
        }
    }
    Ok(free_verts.len())
}

/// BVH-accelerated surface shrinkwrap along vertex nearest point or bidirectional ray projection.
pub fn shrinkwrap_vertices(
    mesh: &mut EditMesh,
    verts: &[i32],
    target_pos: &[f64],
    target_indices: &[u32],
    project_dir: Option<Vec3>,
    offset: f64,
    max_distance: Option<f64>,
) -> Result<usize, KernelError> {
    if target_indices.is_empty() {
        return Err(KernelError::invalid_value(
            "onto",
            "target surface is empty",
        ));
    }
    let bvh = TriSoupBvh::build(target_pos, target_indices, None);
    let limit = max_distance.unwrap_or(f64::INFINITY);
    let read = |id: u32| {
        let p = id as usize * 3;
        [target_pos[p], target_pos[p + 1], target_pos[p + 2]]
    };
    let mut vert_normals = vec![[0.0; 3]; target_pos.len() / 3];
    let mut tri_normals = Vec::with_capacity(target_indices.len() / 3);
    for ids in target_indices.chunks_exact(3) {
        let points = [read(ids[0]), read(ids[1]), read(ids[2])];
        let normal = normalize(cross(sub(points[1], points[0]), sub(points[2], points[0])));
        tri_normals.push(normal);
        for i in 0..3 {
            let a = sub(points[(i + 1) % 3], points[i]);
            let b = sub(points[(i + 2) % 3], points[i]);
            let angle = crate::dmath::atan2(length(cross(a, b)), dot(a, b));
            let dst = &mut vert_normals[ids[i] as usize];
            *dst = add(*dst, scale(normal, angle));
        }
    }
    let evaluate = |triangle: usize, u: f64, v: f64| {
        let start = triangle * 3;
        let [a, b, c] = [
            target_indices[start],
            target_indices[start + 1],
            target_indices[start + 2],
        ];
        let weights = [1.0 - u - v, u, v];
        let mut point = [0.0; 3];
        let mut normal = [0.0; 3];
        for (i, id) in [a, b, c].into_iter().enumerate() {
            point = add(point, scale(read(id), weights[i]));
            normal = add(normal, scale(vert_normals[id as usize], weights[i]));
        }
        let normal = normalize(normal);
        (
            point,
            if normal == [0.0; 3] {
                tri_normals[triangle]
            } else {
                normal
            },
        )
    };
    let cast = |p, direction, limit| {
        let forward = bvh.raycast_filtered(p, direction, 0.0, limit, |_| true);
        let backward = bvh.raycast_filtered(p, scale(direction, -1.0), 0.0, limit, |_| true);
        match (forward, backward) {
            (Some(a), Some(b)) => Some(if a.t <= b.t { a } else { b }),
            (a, b) => a.or(b),
        }
    };
    let direction = project_dir.map(normalize);
    let mut moved = 0usize;
    for &v in verts {
        let p = mesh.position(v);
        let sample = if let Some(d) = direction {
            cast(p, d, limit).map(|hit| evaluate(hit.triangle, hit.u, hit.v))
        } else {
            bvh.nearest_filtered(p, limit * limit, |_| true).map(|hit| {
                let closest = evaluate(hit.triangle, hit.u, hit.v);
                // Following the interpolated normal keeps vertices spread out at convex corners.
                let distance = hit.distance_squared.sqrt();
                let clipped = limit.min(distance * 4.0 + 1e-9);
                cast(p, closest.1, clipped)
                    .map_or(closest, |ray| evaluate(ray.triangle, ray.u, ray.v))
            })
        };
        if let Some((point, normal)) = sample {
            let dst = add(point, scale(normal, offset));
            if dst != p {
                mesh.set_position(v, dst[0], dst[1], dst[2]);
                moved += 1;
            }
        }
    }
    let _ = NONE;
    Ok(moved)
}

/// Nearest-rotation polar fit (3x3 Jacobi eigendecomposition of S^T S or iterative orthogonalization) for ARAP.
fn closest_rotation_3x3(s: [[f64; 3]; 3]) -> [[f64; 3]; 3] {
    // Higham polar decomposition iteration R_{k+1} = 0.5 * (R_k + R_k^{-T}) - converges in ~8 steps
    let mut r = s;
    for _ in 0..12 {
        let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
            - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
            + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
        if det.abs() < 1e-18 {
            return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
        }
        let inv_det = 1.0 / det;
        // Inverse-transpose entries of r
        let it = [
            [
                (r[1][1] * r[2][2] - r[1][2] * r[2][1]) * inv_det,
                (r[1][2] * r[2][0] - r[1][0] * r[2][2]) * inv_det,
                (r[1][0] * r[2][1] - r[1][1] * r[2][0]) * inv_det,
            ],
            [
                (r[0][2] * r[2][1] - r[0][1] * r[2][2]) * inv_det,
                (r[0][0] * r[2][2] - r[0][2] * r[2][0]) * inv_det,
                (r[0][1] * r[2][0] - r[0][0] * r[2][1]) * inv_det,
            ],
            [
                (r[0][1] * r[1][2] - r[0][2] * r[1][1]) * inv_det,
                (r[0][2] * r[1][0] - r[0][0] * r[1][2]) * inv_det,
                (r[0][0] * r[1][1] - r[0][1] * r[1][0]) * inv_det,
            ],
        ];
        let mut diff = 0.0;
        for i in 0..3 {
            for j in 0..3 {
                let next = 0.5 * (r[i][j] + it[i][j]);
                diff += (next - r[i][j]).abs();
                r[i][j] = next;
            }
        }
        if diff < 1e-12 {
            break;
        }
    }
    r
}

/// As-Rigid-As-Possible local-global surface deformation over `verts`, fixed `constraints` -> target positions.
pub fn arap_deform(
    mesh: &mut EditMesh,
    verts: &[i32],
    constraints: &HashMap<i32, Vec3>,
    iterations: usize,
) -> Result<usize, KernelError> {
    let mut free_map = HashMap::new();
    let mut free_verts = Vec::new();
    for &v in verts {
        if !constraints.contains_key(&v) {
            free_map.insert(v, free_verts.len());
            free_verts.push(v);
        }
    }
    if free_verts.is_empty() {
        for (&v, &p) in constraints {
            mesh.set_position(v, p[0], p[1], p[2]);
        }
        return Ok(0);
    }

    let rest_pos: HashMap<i32, Vec3> = verts.iter().map(|&v| (v, mesh.position(v))).collect();
    let (cot_w, _) = build_cotangent_laplacian(mesh, verts);
    let mut adj: HashMap<i32, Vec<(i32, f64)>> = HashMap::new();
    for &v in verts {
        adj.entry(v).or_default();
    }
    for (&(a, b), &w) in &cot_w {
        if adj.contains_key(&a) && adj.contains_key(&b) {
            adj.get_mut(&a).unwrap().push((b, w));
            adj.get_mut(&b).unwrap().push((a, w));
        }
    }

    // Apply handle/pin positions
    for (&v, &p) in constraints {
        mesh.set_position(v, p[0], p[1], p[2]);
    }

    // Assemble fixed sparse system matrix once
    let n = free_verts.len();
    let mut triplets = TripletList::new();
    let mut diag = vec![0.0f64; n];
    for (i, &vi) in free_verts.iter().enumerate() {
        for &(vj, w) in &adj[&vi] {
            diag[i] += w;
            if let Some(&j) = free_map.get(&vj) {
                triplets.push(i, j, -w);
            }
        }
        triplets.push(i, i, diag[i].max(1e-12));
    }
    let sys = CsrMatrix::from_triplets(n, &triplets);
    let mut rotations: HashMap<i32, [[f64; 3]; 3]> = HashMap::new();

    for _ in 0..iterations.clamp(1, 200) {
        // Local step: fit rotation R_i per vertex cell
        for &v in verts {
            let pi_0 = rest_pos[&v];
            let pi_c = mesh.position(v);
            let mut s = [[0.0f64; 3]; 3];
            for &(u, w) in &adj[&v] {
                let d0 = sub(rest_pos[&u], pi_0);
                let dc = sub(mesh.position(u), pi_c);
                for a in 0..3 {
                    for b in 0..3 {
                        s[a][b] += w * dc[a] * d0[b];
                    }
                }
            }
            rotations.insert(v, closest_rotation_3x3(s));
        }

        // Global step: solve L p' = rhs
        let mut bx = vec![0.0; n];
        let mut by = vec![0.0; n];
        let mut bz = vec![0.0; n];
        for (i, &vi) in free_verts.iter().enumerate() {
            let ri = rotations[&vi];
            let p0_i = rest_pos[&vi];
            for &(vj, w) in &adj[&vi] {
                let rj = rotations[&vj];
                let d0 = sub(p0_i, rest_pos[&vj]);
                let avg_r = [
                    0.5 * ((ri[0][0] + rj[0][0]) * d0[0]
                        + (ri[0][1] + rj[0][1]) * d0[1]
                        + (ri[0][2] + rj[0][2]) * d0[2]),
                    0.5 * ((ri[1][0] + rj[1][0]) * d0[0]
                        + (ri[1][1] + rj[1][1]) * d0[1]
                        + (ri[1][2] + rj[1][2]) * d0[2]),
                    0.5 * ((ri[2][0] + rj[2][0]) * d0[0]
                        + (ri[2][1] + rj[2][1]) * d0[1]
                        + (ri[2][2] + rj[2][2]) * d0[2]),
                ];
                bx[i] += w * avg_r[0];
                by[i] += w * avg_r[1];
                bz[i] += w * avg_r[2];
                if !free_map.contains_key(&vj) {
                    let pv = mesh.position(vj);
                    bx[i] += w * pv[0];
                    by[i] += w * pv[1];
                    bz[i] += w * pv[2];
                }
            }
        }
        let nx = solve_pcg(&sys, &bx, 1e-10, (n * 4).max(100));
        let ny = solve_pcg(&sys, &by, 1e-10, (n * 4).max(100));
        let nz = solve_pcg(&sys, &bz, 1e-10, (n * 4).max(100));
        for (i, &v) in free_verts.iter().enumerate() {
            mesh.set_position(v, nx[i], ny[i], nz[i]);
        }
    }
    Ok(free_verts.len())
}

// ---- Full-contract shrinkwrap, implicit smooth, and ARAP -----------------------------------

pub struct ShrinkwrapReport {
    pub deform: DeformReport,
    pub wrapped: usize,
    pub missed_count: usize,
    pub missed_verts: Vec<i32>,
    pub missed_at: Vec<Vec3>,
    pub farthest: f64,
    pub max_residual: f64,
    pub mean_residual: f64,
    pub blended: usize,
}

fn angle_weighted_vertex_normals(mesh: &EditMesh, verts: &HashSet<i32>) -> HashMap<i32, Vec3> {
    let mut sums: HashMap<i32, Vec3> = HashMap::new();
    for f in mesh.faces() {
        let halves = mesh.face_halves(f);
        if !halves.iter().any(|&h| verts.contains(&mesh.h_vert[h as usize])) {
            continue;
        }
        let pts: Vec<Vec3> = mesh
            .face_vertices(f)
            .into_iter()
            .map(|v| mesh.position(v))
            .collect();
        let n = normalize(newell(&pts));
        for &h in &halves {
            let v = mesh.h_vert[h as usize];
            if !verts.contains(&v) {
                continue;
            }
            let here = mesh.position(v);
            let prev = sub(mesh.position(mesh.h_vert[mesh.h_prev[h as usize] as usize]), here);
            let next = sub(mesh.position(mesh.h_vert[mesh.h_next[h as usize] as usize]), here);
            let angle = atan2(length(cross(next, prev)), dot(next, prev));
            let entry = sums.entry(v).or_insert([0.0; 3]);
            *entry = add(*entry, scale(n, angle));
        }
    }
    sums.into_iter().map(|(v, s)| (v, normalize(s))).collect()
}

/// Full-contract shrinkwrap supporting `nearest`, `project` (direction or vertex normals),
/// `falloff` blending, self-target touch rejection, and missed-vertex diagnostics.
#[allow(clippy::too_many_arguments)]
pub fn shrinkwrap_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    target_pos: &[f64],
    target_indices: &[u32],
    same_mesh_target_faces: Option<&[i32]>,
    mode: u8, // 0 = nearest, 1 = project_dir, 2 = project_normal
    project_dir: Vec3,
    offset: f64,
    max_distance: f64,
    falloff: Option<FalloffSpec>,
    tolerance: f64,
) -> Result<ShrinkwrapReport, KernelError> {
    shrinkwrap_report_with_budget(
        mesh,
        verts,
        target_pos,
        target_indices,
        same_mesh_target_faces,
        mode,
        project_dir,
        offset,
        max_distance,
        falloff,
        tolerance,
        &OpBudget::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn shrinkwrap_report_with_budget(
    mesh: &mut EditMesh,
    verts: &[i32],
    target_pos: &[f64],
    target_indices: &[u32],
    same_mesh_target_faces: Option<&[i32]>,
    mode: u8, // 0 = nearest, 1 = project_dir, 2 = project_normal
    project_dir: Vec3,
    offset: f64,
    max_distance: f64,
    falloff: Option<FalloffSpec>,
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<ShrinkwrapReport, KernelError> {
    budget.validate("shrinkwrap")?;
    budget.check_cancel("shrinkwrap")?;
    budget.check_faces("shrinkwrap", mesh.face_count())?;
    if target_indices.is_empty() {
        return Err(KernelError::invalid_value("onto", "target surface is empty"));
    }
    if mode > 2 {
        return Err(KernelError::invalid_value(
            "mode",
            "mode must be 0 (nearest), 1 (project_dir), or 2 (project_normal)",
        ));
    }
    if !offset.is_finite() {
        return Err(KernelError::invalid_value("offset", "offset must be finite"));
    }
    if max_distance.is_nan() || max_distance < 0.0 {
        return Err(KernelError::invalid_value(
            "maxDistance",
            "maxDistance must be >= 0 (or Infinity)",
        ));
    }
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if mode == 1 && (!project_dir.iter().all(|c| c.is_finite()) || length(project_dir) == 0.0) {
        return Err(KernelError::invalid_value(
            "direction",
            "project direction must be finite and non-zero",
        ));
    }
    if let Some(f) = falloff {
        if !f.radius.is_finite() || f.radius <= 0.0 {
            return Err(KernelError::invalid_value(
                "falloff.radius",
                "falloff.radius is a finite length > 0",
            ));
        }
    }
    let weights = compute_falloff_weights(mesh, verts, falloff);
    if let Some(t_faces) = same_mesh_target_faces {
        for &f in t_faces {
            if mesh.face_vertices(f).iter().any(|v| weights.contains_key(v)) {
                return Err(KernelError::invalid_value(
                    "onto",
                    "the wrapped vertices (with their falloff) touch no target face",
                ));
            }
        }
    }
    let mut moving: Vec<i32> = weights.keys().copied().collect();
    moving.sort_unstable();
    let blended = moving.len().saturating_sub(verts.len());

    let bvh = TriSoupBvh::build(target_pos, target_indices, None);
    let read = |id: u32| {
        let p = id as usize * 3;
        [target_pos[p], target_pos[p + 1], target_pos[p + 2]]
    };
    let mut vert_normals = vec![[0.0; 3]; target_pos.len() / 3];
    let mut tri_normals = Vec::with_capacity(target_indices.len() / 3);
    for ids in target_indices.chunks_exact(3) {
        let points = [read(ids[0]), read(ids[1]), read(ids[2])];
        let normal = normalize(cross(sub(points[1], points[0]), sub(points[2], points[0])));
        tri_normals.push(normal);
        for i in 0..3 {
            let a = sub(points[(i + 1) % 3], points[i]);
            let b = sub(points[(i + 2) % 3], points[i]);
            let angle = crate::dmath::atan2(length(cross(a, b)), dot(a, b));
            let dst = &mut vert_normals[ids[i] as usize];
            *dst = add(*dst, scale(normal, angle));
        }
    }
    let evaluate = |triangle: usize, u: f64, v: f64| {
        let start = triangle * 3;
        let ids = [
            target_indices[start],
            target_indices[start + 1],
            target_indices[start + 2],
        ];
        let ws = [1.0 - u - v, u, v];
        let mut point = [0.0; 3];
        let mut normal = [0.0; 3];
        for (i, id) in ids.into_iter().enumerate() {
            point = add(point, scale(read(id), ws[i]));
            normal = add(normal, scale(vert_normals[id as usize], ws[i]));
        }
        let normal = normalize(normal);
        (
            point,
            if normal == [0.0; 3] {
                tri_normals[triangle]
            } else {
                normal
            },
        )
    };
    let cast = |p: Vec3, dir: Vec3, limit: f64| {
        let forward = bvh.raycast_filtered(p, dir, 0.0, limit, |_| true);
        let backward = bvh.raycast_filtered(p, scale(dir, -1.0), 0.0, limit, |_| true);
        match (forward, backward) {
            (Some(a), Some(b)) => Some(if a.t <= b.t { a } else { b }),
            (a, b) => a.or(b),
        }
    };

    let moving_set: HashSet<i32> = moving.iter().copied().collect();
    let v_normals = if mode == 2 {
        Some(angle_weighted_vertex_normals(mesh, &moving_set))
    } else {
        None
    };
    let unit_dir = if mode == 1 {
        normalize(project_dir)
    } else {
        [0.0; 3]
    };

    let mut proposed: Vec<(i32, Vec3)> = Vec::with_capacity(moving.len());
    let mut missed_verts: Vec<i32> = Vec::new();
    let mut missed_at: Vec<Vec3> = Vec::new();
    let mut missed_count = 0usize;
    let mut wrapped = 0usize;
    let mut farthest = 0.0f64;
    let mut max_residual = 0.0f64;
    let mut sum_residual = 0.0f64;

    for (idx, &v) in moving.iter().enumerate() {
        if (idx & 63) == 0 {
            budget.check_cancel("shrinkwrap")?;
        }
        let p = mesh.position(v);
        let hit_opt: Option<(Vec3, Vec3, f64)> = if mode == 0 {
            bvh.nearest_filtered(p, f64::INFINITY, |_| true).and_then(|hit| {
                let closest = evaluate(hit.triangle, hit.u, hit.v);
                let dist = hit.distance_squared.sqrt();
                let along = cast(p, closest.1, f64::INFINITY);
                let (pt, nrm, d) = match along {
                    Some(ray) if ray.t <= dist * 4.0 + 1e-9 => {
                        let (rp, rn) = evaluate(ray.triangle, ray.u, ray.v);
                        (rp, rn, ray.t)
                    }
                    _ => (closest.0, closest.1, dist),
                };
                if d <= max_distance {
                    Some((pt, nrm, d))
                } else {
                    None
                }
            })
        } else {
            let d = if mode == 2 {
                v_normals.as_ref().and_then(|m| m.get(&v).copied()).unwrap_or([0.0; 3])
            } else {
                unit_dir
            };
            if length(d) == 0.0 {
                None
            } else {
                cast(p, d, max_distance).map(|ray| {
                    let (rp, rn) = evaluate(ray.triangle, ray.u, ray.v);
                    (rp, rn, ray.t)
                })
            }
        };

        let Some((pt, nrm, dist)) = hit_opt else {
            missed_count += 1;
            if missed_verts.len() < 32 {
                missed_verts.push(v);
                missed_at.push(p);
            }
            proposed.push((v, p));
            continue;
        };
        wrapped += 1;
        farthest = farthest.max(dist);
        let goal = add(pt, scale(nrm, offset));
        let w = weights[&v];
        let moved_to = add(p, scale(sub(goal, p), w));
        let residual = length(sub(moved_to, goal));
        max_residual = max_residual.max(residual);
        sum_residual += residual;
        proposed.push((v, moved_to));
    }

    let deform = match apply_vertex_positions(mesh, &proposed, tolerance) {
        Ok(rep) => rep,
        Err(err) if err.code == crate::error::KernelErrorCode::OpNoEffect => {
            return Err(KernelError::no_effect(
                "shrinkwrap",
                format!("missed:{missed_count}"),
            ));
        }
        Err(err) => return Err(err),
    };
    let mean_residual = if wrapped > 0 {
        sum_residual / (wrapped as f64)
    } else {
        0.0
    };
    Ok(ShrinkwrapReport {
        deform,
        wrapped,
        missed_count,
        missed_verts,
        missed_at,
        farthest,
        max_residual,
        mean_residual,
        blended,
    })
}

struct CotanStencil {
    edges: Vec<(i32, i32, f64)>,
    neighbours: HashMap<i32, Vec<(i32, f64)>>,
    area: HashMap<i32, f64>,
    clamped: usize,
}

fn lowest_point_idx(pts: &[Vec3]) -> usize {
    let mut best = 0usize;
    for i in 1..pts.len() {
        let p = pts[i];
        let q = pts[best];
        if p[0] < q[0] || (p[0] == q[0] && (p[1] < q[1] || (p[1] == q[1] && p[2] < q[2]))) {
            best = i;
        }
    }
    best
}

fn build_canonical_cotan_stencil(
    mesh: &EditMesh,
    free: &HashSet<i32>,
    pos: &HashMap<i32, Vec3>,
    op: &str,
) -> Result<CotanStencil, KernelError> {
    const W_MIN: f64 = 1e-3;
    const W_MAX: f64 = 1e3;
    let mut weight: HashMap<u64, (i32, i32, f64)> = HashMap::new();
    let mut area: HashMap<i32, f64> = HashMap::new();

    for f in mesh.faces() {
        let lp = mesh.face_vertices(f);
        if !lp.iter().any(|v| free.contains(v)) {
            continue;
        }
        let raw_pts: Vec<Vec3> = lp.iter().map(|v| pos[v]).collect();
        let start = lowest_point_idx(&raw_pts);
        let mut vs = Vec::with_capacity(lp.len());
        vs.extend_from_slice(&lp[start..]);
        vs.extend_from_slice(&lp[..start]);
        let pts: Vec<Vec3> = vs.iter().map(|v| pos[v]).collect();
        let Some(tris) = triangulate_loop(&pts) else {
            return Err(KernelError::degenerate(
                op,
                "every face around the solved vertices can be triangulated",
            ));
        };
        for tri in tris.chunks_exact(3) {
            let p0 = pts[tri[0]];
            let p1 = pts[tri[1]];
            let p2 = pts[tri[2]];
            let doubled = length(cross(sub(p1, p0), sub(p2, p0)));
            if !(doubled > 0.0) {
                return Err(KernelError::degenerate(
                    op,
                    "the faces around the solved vertices have no zero-area triangles",
                ));
            }
            let p = [p0, p1, p2];
            for k in 0..3 {
                let vk = vs[tri[k]];
                *area.entry(vk).or_insert(0.0) += doubled / 6.0;
                let pk = p[k];
                let u = sub(p[(k + 1) % 3], pk);
                let w = sub(p[(k + 2) % 3], pk);
                let cot = dot(u, w) / doubled;
                let a = vs[tri[(k + 1) % 3]];
                let b = vs[tri[(k + 2) % 3]];
                let key = edge_key(a, b);
                let entry = weight.entry(key).or_insert((a.min(b), a.max(b), 0.0));
                entry.2 += cot * 0.5;
            }
        }
    }

    let mut clamped = 0usize;
    let mut keys: Vec<u64> = weight.keys().copied().collect();
    keys.sort_unstable();
    let mut edges = Vec::new();
    let mut neighbours: HashMap<i32, Vec<(i32, f64)>> = HashMap::new();
    for k in keys {
        let (a, b, raw_w) = weight[&k];
        if !free.contains(&a) && !free.contains(&b) {
            continue;
        }
        let w = raw_w.clamp(W_MIN, W_MAX);
        if raw_w < 0.0 || raw_w > W_MAX {
            clamped += 1;
        }
        edges.push((a, b, w));
        neighbours.entry(a).or_default().push((b, w));
        neighbours.entry(b).or_default().push((a, w));
    }
    Ok(CotanStencil {
        edges,
        neighbours,
        area,
        clamped,
    })
}

fn mean_curvature_variance(
    stencil: &CotanStencil,
    free: &[i32],
    pos: &HashMap<i32, Vec3>,
) -> f64 {
    if free.is_empty() {
        return 0.0;
    }
    let mut hs = Vec::with_capacity(free.len());
    for &v in free {
        let p = pos[&v];
        let mut s = [0.0; 3];
        if let Some(list) = stencil.neighbours.get(&v) {
            for &(j, w) in list {
                let q = pos[&j];
                s[0] += w * (p[0] - q[0]);
                s[1] += w * (p[1] - q[1]);
                s[2] += w * (p[2] - q[2]);
            }
        }
        let a = stencil.area.get(&v).copied().unwrap_or(1.0);
        hs.push(length(s) / (2.0 * a));
    }
    let mean = hs.iter().sum::<f64>() / (hs.len() as f64);
    hs.iter().map(|h| (h - mean) * (h - mean)).sum::<f64>() / (hs.len() as f64)
}

fn mesh_volume_from_pos(mesh: &EditMesh, pos: &HashMap<i32, Vec3>) -> f64 {
    let mut vol = 0.0;
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        let o = pos[&vs[0]];
        for i in 1..vs.len().saturating_sub(1) {
            vol += dot(o, cross(pos[&vs[i]], pos[&vs[i + 1]])) / 6.0;
        }
    }
    vol
}

fn mesh_volume_gradient(
    mesh: &EditMesh,
    free: &HashSet<i32>,
    pos: &HashMap<i32, Vec3>,
) -> HashMap<i32, Vec3> {
    let mut grad: HashMap<i32, Vec3> = HashMap::new();
    let mut add_to = |v: i32, g: Vec3| {
        if !free.contains(&v) {
            return;
        }
        let e = grad.entry(v).or_insert([0.0; 3]);
        e[0] += g[0] / 6.0;
        e[1] += g[1] / 6.0;
        e[2] += g[2] / 6.0;
    };
    for f in mesh.faces() {
        let vs = mesh.face_vertices(f);
        if vs.len() < 3 {
            continue;
        }
        let o = vs[0];
        for i in 1..vs.len().saturating_sub(1) {
            let a = vs[i];
            let b = vs[i + 1];
            add_to(o, cross(pos[&a], pos[&b]));
            add_to(a, cross(pos[&b], pos[&o]));
            add_to(b, cross(pos[&o], pos[&a]));
        }
    }
    grad
}

pub struct ImplicitSmoothReport {
    pub deform: DeformReport,
    pub pinned: usize,
    pub solves: usize,
    pub solver_iterations: usize,
    pub max_residual: f64,
    pub clamped_weights: usize,
    pub curv_var_before: f64,
    pub curv_var_after: f64,
    pub volume_target: f64,
    pub preserve_volume: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn implicit_smooth_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    lambda: f64,
    iterations: usize,
    extra_pins: &HashSet<i32>,
    pin_boundary: bool,
    pin_sharp: bool,
    preserve_volume: bool,
    solver_tol: f64,
    solver_max_iter: Option<usize>,
    tolerance: f64,
) -> Result<ImplicitSmoothReport, KernelError> {
    implicit_smooth_report_with_budget(
        mesh,
        verts,
        lambda,
        iterations,
        extra_pins,
        pin_boundary,
        pin_sharp,
        preserve_volume,
        solver_tol,
        solver_max_iter,
        tolerance,
        &OpBudget::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn implicit_smooth_report_with_budget(
    mesh: &mut EditMesh,
    verts: &[i32],
    lambda: f64,
    iterations: usize,
    extra_pins: &HashSet<i32>,
    pin_boundary: bool,
    pin_sharp: bool,
    preserve_volume: bool,
    solver_tol: f64,
    solver_max_iter: Option<usize>,
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<ImplicitSmoothReport, KernelError> {
    budget.validate("smooth.implicit")?;
    budget.check_cancel("smooth.implicit")?;
    budget.check_faces("smooth.implicit", mesh.face_count())?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if !lambda.is_finite() || !(lambda > 0.0) || lambda > 1e6 {
        return Err(KernelError::invalid_value(
            "lambda",
            "lambda is within (0, 1e6]",
        ));
    }
    if iterations < 1 || iterations > 100 {
        return Err(KernelError::invalid_value(
            "iterations",
            "iterations is in 1..=100",
        ));
    }
    let edges_all = mesh.edges();
    let closed = !edges_all.is_empty() && edges_all.iter().all(|&e| !mesh.is_boundary_edge(e));
    if preserve_volume && !closed {
        return Err(KernelError::precondition(
            "preserveVolume",
            "preserveVolume needs a closed mesh",
        ));
    }
    let mut pinned = extra_pins.clone();
    for &e in &edges_all {
        if (pin_boundary && mesh.is_boundary_edge(e))
            || (pin_sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
        {
            let [a, b] = mesh.edge_vertices(e);
            pinned.insert(a);
            pinned.insert(b);
        }
    }
    let free: Vec<i32> = verts
        .iter()
        .copied()
        .filter(|v| !pinned.contains(v))
        .collect();
    if free.is_empty() {
        return Err(KernelError::precondition(
            "pin",
            "smooth.implicit has at least one selected vertex that is not pinned",
        ));
    }
    let free_set: HashSet<i32> = free.iter().copied().collect();
    let row: HashMap<i32, usize> = free.iter().enumerate().map(|(i, &v)| (v, i)).collect();
    let mut current: HashMap<i32, Vec3> = mesh
        .vertices()
        .into_iter()
        .map(|v| (v, mesh.position(v)))
        .collect();
    let volume_before = if preserve_volume {
        mesh_volume_from_pos(mesh, &current)
    } else {
        0.0
    };
    let n = free.len();
    let max_iter = solver_max_iter.unwrap_or_else(|| (n * 4).max(100));
    let mut solves = 0usize;
    let mut solver_iterations = 0usize;
    let mut max_residual = 0.0f64;
    let mut clamped_weights = 0usize;
    let mut curv_var_before = 0.0f64;

    let coords = ['x', 'y', 'z'];
    let mut work_spent = 0.0f64;
    for step in 0..iterations {
        budget.spend_work(&mut work_spent, "smooth.implicit", n)?;
        let stencil = build_canonical_cotan_stencil(mesh, &free_set, &current, "smooth.implicit")?;
        if step == 0 {
            curv_var_before = mean_curvature_variance(&stencil, &free, &current);
        }
        clamped_weights = clamped_weights.max(stencil.clamped);
        let mean_area: f64 = free
            .iter()
            .map(|v| stencil.area.get(v).copied().unwrap_or(0.0))
            .sum::<f64>()
            / (n as f64);
        let mut triplets = TripletList::new();
        let mut rhs = [vec![0.0; n], vec![0.0; n], vec![0.0; n]];
        for (i, &v) in free.iter().enumerate() {
            let mass = stencil.area.get(&v).copied().unwrap_or(0.0) / mean_area.max(1e-30);
            let p = current[&v];
            let mut diag = mass;
            if let Some(list) = stencil.neighbours.get(&v) {
                for &(j, w) in list {
                    diag += lambda * w;
                    if let Some(&c) = row.get(&j) {
                        triplets.push(i, c, -lambda * w);
                    } else {
                        let q = current[&j];
                        for k in 0..3 {
                            rhs[k][i] += lambda * w * q[k];
                        }
                    }
                }
            }
            triplets.push(i, i, diag);
            for k in 0..3 {
                rhs[k][i] += mass * p[k];
            }
        }
        let mat = CsrMatrix::from_triplets(n, &triplets);
        let mut next: Vec<Vec3> = free.iter().map(|v| current[v]).collect();
        for k in 0..3 {
            let init: Vec<f64> = free.iter().map(|v| current[v][k]).collect();
            match solve_pcg_warm(&mat, &rhs[k], &init, solver_tol, max_iter) {
                Ok((sol, iters, res)) => {
                    solves += 1;
                    solver_iterations += iters;
                    max_residual = max_residual.max(res);
                    for i in 0..n {
                        next[i][k] = sol[i];
                    }
                }
                Err((iter, res)) => {
                    return Err(KernelError::degenerate(
                        "solver-diverged",
                        format!("step:{}:coord:{}:iter:{iter}:residual:{res}", step + 1, coords[k]),
                    ));
                }
            }
        }
        for (i, &v) in free.iter().enumerate() {
            current.insert(v, next[i]);
        }
        if preserve_volume {
            for _ in 0..8 {
                let deficit = volume_before - mesh_volume_from_pos(mesh, &current);
                if deficit.abs() <= volume_before.abs() * 1e-12 {
                    break;
                }
                let grad = mesh_volume_gradient(mesh, &free_set, &current);
                let norm: f64 = free
                    .iter()
                    .filter_map(|v| grad.get(v))
                    .map(|&g| dot(g, g))
                    .sum();
                if !(norm > 0.0) {
                    break;
                }
                let delta = deficit / norm;
                for &v in &free {
                    if let Some(&g) = grad.get(&v) {
                        let p = current[&v];
                        current.insert(
                            v,
                            [p[0] + delta * g[0], p[1] + delta * g[1], p[2] + delta * g[2]],
                        );
                    }
                }
            }
        }
    }

    let after_stencil = build_canonical_cotan_stencil(mesh, &free_set, &current, "smooth.implicit")?;
    let curv_var_after = mean_curvature_variance(&after_stencil, &free, &current);
    let proposed: Vec<(i32, Vec3)> = free.iter().map(|&v| (v, current[&v])).collect();
    let deform = apply_vertex_positions(mesh, &proposed, tolerance)?;

    Ok(ImplicitSmoothReport {
        deform,
        pinned: verts.len().saturating_sub(free.len()),
        solves,
        solver_iterations,
        max_residual,
        clamped_weights,
        curv_var_before,
        curv_var_after,
        volume_target: volume_before,
        preserve_volume,
    })
}

#[inline]
fn rot_from_quat(q: [f64; 4]) -> [f64; 9] {
    let [w, x, y, z] = q;
    [
        1.0 - 2.0 * (y * y + z * z),
        2.0 * (x * y - w * z),
        2.0 * (x * z + w * y),
        2.0 * (x * y + w * z),
        1.0 - 2.0 * (x * x + z * z),
        2.0 * (y * z - w * x),
        2.0 * (x * z - w * y),
        2.0 * (y * z + w * x),
        1.0 - 2.0 * (x * x + y * y),
    ]
}

#[inline]
fn apply_rot9(r: &[f64; 9], v: Vec3) -> Vec3 {
    [
        r[0] * v[0] + r[1] * v[1] + r[2] * v[2],
        r[3] * v[0] + r[4] * v[1] + r[5] * v[2],
        r[6] * v[0] + r[7] * v[1] + r[8] * v[2],
    ]
}

fn extract_rotation_muller(a: &[f64; 9], q: &mut [f64; 4]) -> [f64; 9] {
    let cols = [
        [a[0], a[3], a[6]],
        [a[1], a[4], a[7]],
        [a[2], a[5], a[8]],
    ];
    let scale_of = length(cols[0]) + length(cols[1]) + length(cols[2]);
    if !(scale_of > 0.0) {
        return rot_from_quat(*q);
    }
    for _ in 0..32 {
        let r = rot_from_quat(*q);
        let rc = [
            [r[0], r[3], r[6]],
            [r[1], r[4], r[7]],
            [r[2], r[5], r[8]],
        ];
        let mut omega = [0.0; 3];
        let mut along = 0.0;
        for c in 0..3 {
            let x = cross(rc[c], cols[c]);
            omega[0] += x[0];
            omega[1] += x[1];
            omega[2] += x[2];
            along += dot(rc[c], cols[c]);
        }
        let s = 1.0 / (along.abs() + scale_of * 1e-12);
        let w = length(omega) * s;
        if w < 1e-13 {
            break;
        }
        let half = w * 0.5;
        let sh = sin(half);
        let turn = [
            cos(half),
            (omega[0] * s / w) * sh,
            (omega[1] * s / w) * sh,
            (omega[2] * s / w) * sh,
        ];
        let [aw, ax, ay, az] = turn;
        let [bw, bx, by, bz] = *q;
        let next = [
            aw * bw - ax * bx - ay * by - az * bz,
            aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
        ];
        let n = (next[0] * next[0] + next[1] * next[1] + next[2] * next[2] + next[3] * next[3]).sqrt();
        *q = [next[0] / n, next[1] / n, next[2] / n, next[3] / n];
    }
    rot_from_quat(*q)
}

pub struct ArapReport {
    pub deform: DeformReport,
    pub free_count: usize,
    pub pinned_count: usize,
    pub rows: usize,
    pub nnz: usize,
    pub solves: usize,
    pub solver_iterations: usize,
    pub max_residual: f64,
    pub clamped_weights: usize,
    pub max_edge_strain: f64,
    pub mean_edge_strain: f64,
    pub energies: Vec<f64>,
}

#[allow(clippy::too_many_arguments)]
pub fn arap_report(
    mesh: &mut EditMesh,
    verts: &[i32],
    handle_targets: &[(i32, Vec3, [f64; 9])],
    extra_pins: &HashSet<i32>,
    pin_boundary: bool,
    pin_sharp: bool,
    iterations: usize,
    solver_tol: f64,
    solver_max_iter: Option<usize>,
    tolerance: f64,
) -> Result<ArapReport, KernelError> {
    arap_report_with_budget(
        mesh,
        verts,
        handle_targets,
        extra_pins,
        pin_boundary,
        pin_sharp,
        iterations,
        solver_tol,
        solver_max_iter,
        tolerance,
        &OpBudget::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn arap_report_with_budget(
    mesh: &mut EditMesh,
    verts: &[i32],
    handle_targets: &[(i32, Vec3, [f64; 9])],
    extra_pins: &HashSet<i32>,
    pin_boundary: bool,
    pin_sharp: bool,
    iterations: usize,
    solver_tol: f64,
    solver_max_iter: Option<usize>,
    tolerance: f64,
    budget: &OpBudget<'_>,
) -> Result<ArapReport, KernelError> {
    budget.validate("arap")?;
    budget.check_cancel("arap")?;
    budget.check_faces("arap", mesh.face_count())?;
    if !tolerance.is_finite() || tolerance < 0.0 {
        return Err(KernelError::invalid_value(
            "tolerance",
            "tolerance is finite and >= 0",
        ));
    }
    if iterations < 1 || iterations > 200 {
        return Err(KernelError::invalid_value(
            "iterations",
            "iterations is in 1..=200",
        ));
    }
    let mut handle_pos: HashMap<i32, Vec3> = HashMap::with_capacity(handle_targets.len());
    let mut handle_rot: HashMap<i32, [f64; 9]> = HashMap::with_capacity(handle_targets.len());
    for &(v, p, r) in handle_targets {
        handle_pos.insert(v, p);
        handle_rot.insert(v, r);
    }

    let mut rule_pins = extra_pins.clone();
    if pin_boundary || pin_sharp {
        for e in mesh.edges() {
            if (pin_boundary && mesh.is_boundary_edge(e))
                || (pin_sharp && (mesh.e_flags[e as usize] & EDGE_SHARP) != 0)
            {
                let [a, b] = mesh.edge_vertices(e);
                rule_pins.insert(a);
                rule_pins.insert(b);
            }
        }
    }

    let free: Vec<i32> = verts
        .iter()
        .copied()
        .filter(|v| !handle_pos.contains_key(v) && !rule_pins.contains(v))
        .collect();
    if free.is_empty() {
        return Err(KernelError::precondition(
            "free",
            "arap has at least one free vertex (selected, not a handle, not pinned)",
        ));
    }

    let free_set: HashSet<i32> = free.iter().copied().collect();
    let row: HashMap<i32, usize> = free.iter().enumerate().map(|(i, &v)| (v, i)).collect();
    let rest: HashMap<i32, Vec3> = mesh
        .vertices()
        .into_iter()
        .map(|v| (v, mesh.position(v)))
        .collect();
    let stencil = build_canonical_cotan_stencil(mesh, &free_set, &rest, "arap")?;

    // Every connected component of free vertices must touch at least one fixed vertex.
    let mut seen: HashSet<i32> = HashSet::with_capacity(free.len());
    for &start in &free {
        if !seen.insert(start) {
            continue;
        }
        let mut anchored = false;
        let mut stack = vec![start];
        while let Some(v) = stack.pop() {
            if let Some(list) = stencil.neighbours.get(&v) {
                for &(j, _) in list {
                    if !free_set.contains(&j) {
                        anchored = true;
                    } else if seen.insert(j) {
                        stack.push(j);
                    }
                }
            }
        }
        if !anchored {
            return Err(KernelError::precondition(
                "connected",
                "every connected part of the deformed region touches a handle, a pin or an unselected vertex",
            ));
        }
    }

    let mut current = rest.clone();
    for (&v, &p) in &handle_pos {
        current.insert(v, p);
    }

    let n = free.len();
    let mut triplets = TripletList::new();
    for (i, &v) in free.iter().enumerate() {
        let mut diag = 0.0;
        if let Some(list) = stencil.neighbours.get(&v) {
            for &(j, w) in list {
                diag += w;
                if let Some(&c) = row.get(&j) {
                    triplets.push(i, c, -w);
                }
            }
        }
        triplets.push(i, i, diag);
    }
    let sys = CsrMatrix::from_triplets(n, &triplets);
    let nnz = sys.values.len();
    let max_iter = solver_max_iter.unwrap_or_else(|| (n * 4).max(100));

    let mut quats: HashMap<i32, [f64; 4]> = HashMap::new();
    let mut rots: HashMap<i32, [f64; 9]> = HashMap::new();
    let mut neighbour_keys: Vec<i32> = stencil.neighbours.keys().copied().collect();
    neighbour_keys.sort_unstable();

    let local_step = |cur: &HashMap<i32, Vec3>,
                      qs: &mut HashMap<i32, [f64; 4]>,
                      rs: &mut HashMap<i32, [f64; 9]>|
     -> f64 {
        for &v in &neighbour_keys {
            let mut a = [0.0f64; 9];
            let p = rest[&v];
            let x = cur[&v];
            for &(j, w) in &stencil.neighbours[&v] {
                let e = sub(p, rest[&j]);
                let d = sub(x, cur[&j]);
                for r in 0..3 {
                    for c in 0..3 {
                        a[3 * r + c] += w * d[r] * e[c];
                    }
                }
            }
            let q = qs.entry(v).or_insert([1.0, 0.0, 0.0, 0.0]);
            rs.insert(v, extract_rotation_muller(&a, q));
        }
        let mut energy = 0.0;
        for &(a, b, w) in &stencil.edges {
            let e = sub(rest[&a], rest[&b]);
            let d = sub(cur[&a], cur[&b]);
            for r in [&rs[&a], &rs[&b]] {
                let diff = sub(d, apply_rot9(r, e));
                energy += w * dot(diff, diff);
            }
        }
        energy
    };

    let mut energies = Vec::with_capacity(iterations + 1);
    energies.push(local_step(&current, &mut quats, &mut rots));
    let mut solver_iterations = 0usize;
    let mut max_residual = 0.0f64;
    let coords = ['x', 'y', 'z'];

    let mut work_spent = 0.0f64;
    for it in 0..iterations {
        budget.spend_work(&mut work_spent, "arap", n)?;
        let mut rhs = [vec![0.0; n], vec![0.0; n], vec![0.0; n]];
        for (i, &v) in free.iter().enumerate() {
            let p = rest[&v];
            let ri = rots[&v];
            if let Some(list) = stencil.neighbours.get(&v) {
                for &(j, w) in list {
                    let rj = rots[&j];
                    let e = sub(p, rest[&j]);
                    let a = apply_rot9(&ri, e);
                    let b = apply_rot9(&rj, e);
                    let fixed = if row.contains_key(&j) {
                        None
                    } else {
                        Some(current[&j])
                    };
                    for k in 0..3 {
                        rhs[k][i] += (w * 0.5) * (a[k] + b[k])
                            + fixed.map_or(0.0, |q| w * q[k]);
                    }
                }
            }
        }
        let mut next: Vec<Vec3> = free.iter().map(|v| current[v]).collect();
        for k in 0..3 {
            let init: Vec<f64> = free.iter().map(|v| current[v][k]).collect();
            match solve_pcg_warm(&sys, &rhs[k], &init, solver_tol, max_iter) {
                Ok((sol, iters, res)) => {
                    solver_iterations += iters;
                    max_residual = max_residual.max(res);
                    for i in 0..n {
                        next[i][k] = sol[i];
                    }
                }
                Err((_iter, res)) => {
                    return Err(KernelError::degenerate(
                        "solver-diverged",
                        format!("iter:{}:coord:{}:residual:{res}", it + 1, coords[k]),
                    ));
                }
            }
        }
        for (i, &v) in free.iter().enumerate() {
            current.insert(v, next[i]);
        }
        energies.push(local_step(&current, &mut quats, &mut rots));
    }

    let mut max_edge_strain = 0.0f64;
    let mut sum_edge_strain = 0.0f64;
    for &(a, b, _) in &stencil.edges {
        let l0 = length(sub(rest[&a], rest[&b]));
        let l1 = length(sub(current[&a], current[&b]));
        if l0 > 0.0 {
            let s = (l1 - l0).abs() / l0;
            sum_edge_strain += s;
            max_edge_strain = max_edge_strain.max(s);
        }
    }
    let mean_edge_strain = sum_edge_strain / (stencil.edges.len().max(1) as f64);

    let mut moved_verts: Vec<i32> = free.clone();
    moved_verts.extend(handle_pos.keys().copied());
    moved_verts.sort_unstable();
    let proposed: Vec<(i32, Vec3)> = moved_verts.iter().map(|&v| (v, current[&v])).collect();

    // Precompute face vertex lists before mutation for orient callback.
    let face_rot: HashMap<i32, [f64; 9]> = mesh
        .faces()
        .into_iter()
        .filter_map(|f| {
            for v in mesh.face_vertices(f) {
                if let Some(&r) = rots.get(&v).or_else(|| handle_rot.get(&v)) {
                    return Some((f, r));
                }
            }
            None
        })
        .collect();

    let deform = apply_vertex_positions_oriented(mesh, &proposed, tolerance, |f, normal| {
        face_rot.get(&f).map_or(normal, |r| apply_rot9(r, normal))
    })?;

    Ok(ArapReport {
        deform,
        free_count: free.len(),
        pinned_count: verts.len().saturating_sub(free.len() + handle_pos.len()),
        rows: n,
        nnz,
        solves: 3 * iterations,
        solver_iterations,
        max_residual,
        clamped_weights: stencil.clamped,
        max_edge_strain,
        mean_edge_strain,
        energies,
    })
}

// ---- Unified structured options & non-destructive copy entrypoints -------------------------

#[derive(Debug, Clone, Copy)]
pub struct BendOptions {
    pub axis: usize,
    pub toward: u8,
    pub angle_deg: f64,
    pub range: Option<[f64; 2]>,
    pub origin: Option<Vec3>,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct TwistOptions {
    pub axis: usize,
    pub angle_deg: f64,
    pub range: Option<[f64; 2]>,
    pub origin: Option<Vec3>,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct TaperOptions {
    pub axis: usize,
    pub factor: f64,
    pub axes_mask: u8,
    pub range: Option<[f64; 2]>,
    pub origin: Option<Vec3>,
    pub tolerance: f64,
}

#[derive(Debug, Clone)]
pub struct LatticeOptions {
    pub resolution: [usize; 3],
    pub bounds: Option<(Vec3, Vec3)>,
    pub offsets: Vec<([usize; 3], Vec3)>,
    pub tolerance: f64,
}

#[derive(Debug, Clone)]
pub struct CurveDeformOptions {
    pub stations_flat: Vec<f64>,
    pub axis: usize,
    pub origin: Option<Vec3>,
    pub stretch: bool,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct DraftOptions {
    pub direction: Vec3,
    pub angle_deg: f64,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct TaubinSmoothOptions {
    pub iterations: usize,
    pub lambda: f64,
    pub mu: f64,
    pub pin_boundary: bool,
    pub pin_sharp: bool,
    pub tolerance: f64,
}

#[derive(Debug, Clone)]
pub struct ImplicitSmoothOptions {
    pub lambda: f64,
    pub iterations: usize,
    pub extra_pins: HashSet<i32>,
    pub pin_boundary: bool,
    pub pin_sharp: bool,
    pub preserve_volume: bool,
    pub solver_tol: f64,
    pub solver_max_iter: Option<usize>,
    pub tolerance: f64,
}

#[derive(Debug, Clone)]
pub struct ArapOptions {
    pub handle_targets: Vec<(i32, Vec3, [f64; 9])>,
    pub extra_pins: HashSet<i32>,
    pub pin_boundary: bool,
    pub pin_sharp: bool,
    pub iterations: usize,
    pub solver_tol: f64,
    pub solver_max_iter: Option<usize>,
    pub tolerance: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct ShrinkwrapOptions<'a> {
    pub target_pos: &'a [f64],
    pub target_indices: &'a [u32],
    pub same_mesh_target_faces: Option<&'a [i32]>,
    pub mode: u8,
    pub project_dir: Vec3,
    pub offset: f64,
    pub max_distance: f64,
    pub falloff: Option<FalloffSpec>,
    pub tolerance: f64,
}

pub fn bend_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &BendOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport, f64), KernelError> {
    budget.validate("bend")?;
    budget.check_cancel("bend")?;
    budget.check_faces("bend", mesh.face_count())?;
    let (out, (report, radius)) = run_non_destructive(mesh, |work| {
        bend_report(
            work,
            verts,
            opts.axis,
            opts.toward,
            opts.angle_deg,
            opts.range,
            opts.origin,
            opts.tolerance,
        )
    })?;
    budget.check_cancel("bend")?;
    Ok((out, report, radius))
}

pub fn twist_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &TwistOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport), KernelError> {
    budget.validate("twist")?;
    budget.check_cancel("twist")?;
    budget.check_faces("twist", mesh.face_count())?;
    run_non_destructive(mesh, |work| {
        twist_report(
            work,
            verts,
            opts.axis,
            opts.angle_deg,
            opts.range,
            opts.origin,
            opts.tolerance,
        )
    })
}

pub fn taper_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &TaperOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport), KernelError> {
    budget.validate("taper")?;
    budget.check_cancel("taper")?;
    budget.check_faces("taper", mesh.face_count())?;
    run_non_destructive(mesh, |work| {
        taper_report(
            work,
            verts,
            opts.axis,
            opts.factor,
            opts.axes_mask,
            opts.range,
            opts.origin,
            opts.tolerance,
        )
    })
}

pub fn lattice_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &LatticeOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport, usize), KernelError> {
    budget.validate("lattice")?;
    budget.check_cancel("lattice")?;
    budget.check_faces("lattice", mesh.face_count())?;
    let (out, (report, outside)) = run_non_destructive(mesh, |work| {
        lattice_report(
            work,
            verts,
            opts.resolution,
            opts.bounds,
            &opts.offsets,
            opts.tolerance,
        )
    })?;
    Ok((out, report, outside))
}

pub fn curve_deform_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &CurveDeformOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport, f64, f64), KernelError> {
    budget.validate("curve_deform")?;
    budget.check_cancel("curve_deform")?;
    budget.check_faces("curve_deform", mesh.face_count())?;
    let (out, (report, total, stretch)) = run_non_destructive(mesh, |work| {
        curve_deform_report(
            work,
            verts,
            &opts.stations_flat,
            opts.axis,
            opts.origin,
            opts.stretch,
            opts.tolerance,
        )
    })?;
    Ok((out, report, total, stretch))
}

pub fn apply_draft_copy(
    mesh: &EditMesh,
    faces: &[i32],
    neutral: &[i32],
    opts: &DraftOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DraftReport), KernelError> {
    budget.validate("apply_draft")?;
    budget.check_cancel("apply_draft")?;
    budget.check_faces("apply_draft", mesh.face_count())?;
    run_non_destructive(mesh, |work| {
        apply_draft_prism_report(work, faces, neutral, opts.direction, opts.angle_deg, opts.tolerance)
    })
}

pub fn taubin_smooth_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &TaubinSmoothOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, DeformReport, usize, f64, f64), KernelError> {
    let (out, (report, pinned, before, after)) = run_non_destructive(mesh, |work| {
        taubin_smooth_report_with_budget(
            work,
            verts,
            opts.iterations,
            opts.lambda,
            opts.mu,
            opts.pin_boundary,
            opts.pin_sharp,
            opts.tolerance,
            budget,
        )
    })?;
    Ok((out, report, pinned, before, after))
}

pub fn implicit_smooth_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &ImplicitSmoothOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, ImplicitSmoothReport), KernelError> {
    run_non_destructive(mesh, |work| {
        implicit_smooth_report_with_budget(
            work,
            verts,
            opts.lambda,
            opts.iterations,
            &opts.extra_pins,
            opts.pin_boundary,
            opts.pin_sharp,
            opts.preserve_volume,
            opts.solver_tol,
            opts.solver_max_iter,
            opts.tolerance,
            budget,
        )
    })
}

pub fn arap_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &ArapOptions,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, ArapReport), KernelError> {
    run_non_destructive(mesh, |work| {
        arap_report_with_budget(
            work,
            verts,
            &opts.handle_targets,
            &opts.extra_pins,
            opts.pin_boundary,
            opts.pin_sharp,
            opts.iterations,
            opts.solver_tol,
            opts.solver_max_iter,
            opts.tolerance,
            budget,
        )
    })
}

pub fn shrinkwrap_copy(
    mesh: &EditMesh,
    verts: &[i32],
    opts: &ShrinkwrapOptions<'_>,
    budget: &OpBudget<'_>,
) -> Result<(EditMesh, ShrinkwrapReport), KernelError> {
    run_non_destructive(mesh, |work| {
        shrinkwrap_report_with_budget(
            work,
            verts,
            opts.target_pos,
            opts.target_indices,
            opts.same_mesh_target_faces,
            opts.mode,
            opts.project_dir,
            opts.offset,
            opts.max_distance,
            opts.falloff,
            opts.tolerance,
            budget,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn curve_deform_keeps_cross_section_axes_and_extends_past_endpoints() {
        let mut mesh = EditMesh::new();
        let a = mesh.add_vertex(0.25, 0.5, -1.0).unwrap();
        let b = mesh.add_vertex(-0.25, -0.5, 2.0).unwrap();
        curve_deform_vertices(
            &mut mesh,
            &[a, b],
            &[[3.0, 4.0, 5.0], [3.0, 4.0, 6.0]],
            2,
            Some([0.0; 3]),
        )
        .unwrap();
        assert_eq!(mesh.position(a), [3.25, 4.5, 4.0]);
        assert_eq!(mesh.position(b), [2.75, 3.5, 7.0]);
    }

    #[test]
    fn taubin_half_steps_are_independent_of_vertex_order() {
        let mut mesh = EditMesh::new();
        for [x, y, z] in [[0.0, 0.0, 0.0], [2.0, 0.0, 0.0], [0.0, 1.0, 0.0]] {
            mesh.add_vertex(x, y, z).unwrap();
        }
        mesh.add_face(&[0, 1, 2], 0).unwrap();
        let mut reversed = mesh.clone();
        taubin_smooth(&mut mesh, &[0, 1, 2], 0.5, 0.0, 1, false, false).unwrap();
        taubin_smooth(&mut reversed, &[2, 1, 0], 0.5, 0.0, 1, false, false).unwrap();
        assert_eq!(mesh.position(0), [0.5, 0.25, 0.0]);
        assert_eq!(mesh.position(1), [1.0, 0.25, 0.0]);
        assert_eq!(mesh.position(2), [0.5, 0.5, 0.0]);
        for v in 0..3 {
            assert_eq!(mesh.position(v), reversed.position(v));
        }
    }
}
